/**
 * Authorization spec for Matrix room allowlists.
 *
 * Alias keys such as #ops:example.org must be resolved through the homeserver
 * directory (the same lookup MatrixClient.resolveRoom / lookupRoomAlias perform)
 * and then matched only on that room ID. Room state the room's own admins set
 * — m.room.canonical_alias, including alt_aliases — must not authorize a room,
 * an auto-join, a tool policy, or mention rules.
 *
 * The stand-in client below follows @vector-im/matrix-bot-sdk 0.8.0-element.3:
 * - getRoomStateEvent GETs /_matrix/client/v3/rooms/{roomId}/state/{type}/{stateKey}
 *   and returns the body unchanged when no preprocessor is registered
 *   (MatrixClient.ts getRoomStateEvent at lines 1010-1016, processEvent at 275-284).
 *   The default response is the state event content, not a directory check
 *   (Matrix client-server spec v1.16, GET .../state/{eventType}/{stateKey}).
 * - resolveRoom returns a room ID as-is, and resolves an alias only via
 *   lookupRoomAlias, which reads GET /_matrix/client/v3/directory/room/{alias}
 *   (MatrixClient.ts resolveRoom at 564-567 and lookupRoomAlias at 576-582).
 *   That directory is independent of any room's canonical_alias state.
 * - joinRoom is the join the auto-join path performs (MatrixClient.ts joinRoom
 *   at 1138-1150; AutojoinRoomsMixin.setupOnClient at AutojoinRoomsMixin.ts 9-12
 *   joins every invite with no alias check).
 */
import type { PluginRuntime, RuntimeEnv } from "openclaw/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveMatrixGroupRequireMention,
  resolveMatrixGroupToolPolicy,
} from "../../group-mentions.js";
import { setMatrixRuntime } from "../../runtime.js";
import type { CoreConfig, MatrixRoomConfig } from "../../types.js";
import { monitorMatrixProvider } from "./index.js";

const BOT_USER_ID = "@bot:example.org";
const OUTSIDER_USER_ID = "@outsider:attacker.example";
const ALLOWLIST_ALIAS = "#ops:example.org";
const REAL_ROOM_ID = "!real:example.org";
const EVIL_CANONICAL_ROOM_ID = "!evil-canonical:attacker.example";
const EVIL_ALT_ROOM_ID = "!evil-alt:attacker.example";
const UNRELATED_ROOM_ID = "!unrelated:attacker.example";
const OPS_PROMPT = "Follow the ops runbook.";
const OPS_SKILLS = ["ops-skill"];
const OPS_TOOLS = { allow: ["exec"], deny: ["browser"] };

type AliasContent = { alias?: string; alt_aliases?: string[] };
type DispatchCall = {
  cfg: CoreConfig;
  ctx: { From?: string; To?: string; BodyForAgent?: string; GroupSystemPrompt?: string };
  replyOptions?: { skillFilter?: string[] };
};

type RecordedSession = { from?: string; body?: string };
type JoinAttempt = { invite: string | null; target: string };

const harness = vi.hoisted(() => {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const joined: JoinAttempt[] = [];
  let activeInvite: string | null = null;
  const roomAliasState = new Map<string, AliasContent>();
  const directory = new Map<string, string>([["#ops:example.org", "!real:example.org"]]);

  const client = {
    on(event: string, cb: (...args: unknown[]) => unknown) {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
    },
    async emit(event: string, ...args: unknown[]) {
      const list = [...(listeners.get(event) ?? [])];
      await Promise.all(list.map((cb) => Promise.resolve(cb(...args))));
    },
    async getUserId() {
      return BOT_USER_ID;
    },
    async getRoomStateEvent(roomId: string, type: string, _stateKey: string) {
      if (type === "m.room.canonical_alias") {
        return roomAliasState.get(roomId) ?? {};
      }
      if (type === "m.room.name") {
        return { name: roomId === REAL_ROOM_ID ? "Ops" : "Attacker room" };
      }
      if (type === "m.room.member") {
        return { displayname: "Member", membership: "join", is_direct: false };
      }
      return {};
    },
    async lookupRoomAlias(roomAlias: string) {
      const roomId = directory.get(roomAlias);
      if (!roomId) {
        throw new Error(`M_NOT_FOUND ${roomAlias}`);
      }
      return { roomId, residentServers: ["example.org"] };
    },
    async resolveRoom(roomIdOrAlias: string) {
      if (roomIdOrAlias.startsWith("!")) {
        return roomIdOrAlias;
      }
      if (roomIdOrAlias.startsWith("#")) {
        return (await this.lookupRoomAlias(roomIdOrAlias)).roomId;
      }
      throw new Error("Invalid room ID or alias");
    },
    async joinRoom(roomIdOrAlias: string) {
      joined.push({ invite: activeInvite, target: roomIdOrAlias });
      if (roomIdOrAlias.startsWith("#")) {
        return directory.get(roomIdOrAlias) ?? roomIdOrAlias;
      }
      return roomIdOrAlias;
    },
    async getJoinedRoomMembers(_roomId: string) {
      return [BOT_USER_ID, OUTSIDER_USER_ID, "@second:attacker.example"];
    },
    dms: {
      async update() {},
      isDm(_roomId: string) {
        return false;
      },
    },
    async sendReadReceipt() {},
    async setTyping() {},
    stop() {},
  };

  return {
    listeners,
    joined,
    roomAliasState,
    directory,
    client,
    setActiveInvite(roomId: string | null) {
      activeInvite = roomId;
    },
  };
});

vi.mock("../client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../client.js")>();
  return {
    ...actual,
    isBunRuntime: () => false,
    resolveMatrixAuth: async () => ({
      homeserver: "https://matrix.example.org",
      userId: BOT_USER_ID,
      accessToken: "placeholder-token",
      encryption: false,
    }),
    resolveSharedMatrixClient: async () => harness.client,
    stopSharedClientForAccount: () => {},
  };
});

const dispatchCalls: DispatchCall[] = [];
const recordedSessions: RecordedSession[] = [];
const handlerErrors: string[] = [];

function opsRoomConfig(): MatrixRoomConfig {
  return {
    allow: true,
    requireMention: false,
    systemPrompt: OPS_PROMPT,
    skills: [...OPS_SKILLS],
    tools: OPS_TOOLS,
  };
}

function operatorConfig(params: {
  roomKey: string;
  field?: "groups" | "rooms";
  autoJoin?: "always" | "allowlist" | "off";
  autoJoinAllowlist?: string[];
}): CoreConfig {
  const field = params.field ?? "groups";
  return {
    channels: {
      matrix: {
        enabled: true,
        homeserver: "https://matrix.example.org",
        userId: BOT_USER_ID,
        groupPolicy: "allowlist",
        autoJoin: params.autoJoin ?? "off",
        autoJoinAllowlist: params.autoJoinAllowlist,
        [field]: {
          [params.roomKey]: opsRoomConfig(),
        },
      },
    },
  };
}

function createRuntime(cfg: CoreConfig): PluginRuntime {
  return {
    config: {
      loadConfig: () => cfg,
      writeConfigFile: () => {},
    },
    logging: {
      shouldLogVerbose: () => false,
      getChildLogger: () => ({
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
      }),
    },
    state: {
      resolveStateDir: () => "/tmp/openclaw-matrix-alias-allowlist-test",
    },
    system: {
      enqueueSystemEvent: () => {},
      formatNativeDependencyHint: () => "",
    },
    channel: {
      text: {
        resolveTextChunkLimit: () => 4000,
        hasControlCommand: () => false,
        resolveMarkdownTableMode: () => "code",
      },
      commands: {
        shouldHandleTextCommands: () => false,
      },
      mentions: {
        buildMentionRegexes: () => [],
        matchesMentionPatterns: () => false,
      },
      pairing: {
        readAllowFromStore: async () => [],
      },
      routing: {
        resolveAgentRoute: () => ({
          agentId: "main",
          accountId: "default",
          sessionKey: "agent:main:matrix:channel:room",
          mainSessionKey: "agent:main:main",
        }),
      },
      session: {
        resolveStorePath: () => "/tmp/openclaw-matrix-alias-allowlist-test/sessions.json",
        readSessionUpdatedAt: () => undefined,
        recordInboundSession: async (params: {
          ctx?: { From?: string; BodyForAgent?: string };
        }) => {
          recordedSessions.push({ from: params.ctx?.From, body: params.ctx?.BodyForAgent });
        },
      },
      reply: {
        resolveEnvelopeFormatOptions: () => ({}),
        formatAgentEnvelope: (opts: { body: string }) => opts.body,
        finalizeInboundContext: (ctx: DispatchCall["ctx"]) => ctx,
        resolveHumanDelayConfig: () => undefined,
        createReplyDispatcherWithTyping: () => ({
          dispatcher: {},
          replyOptions: {},
          markDispatchIdle: () => {},
        }),
        dispatchReplyFromConfig: async (params: DispatchCall) => {
          dispatchCalls.push(params);
          return { queuedFinal: false, counts: { final: 0 } };
        },
      },
      reactions: {
        shouldAckReaction: () => false,
      },
    },
  } as unknown as PluginRuntime;
}

function messageEvent(body: string, mentioned: boolean) {
  return {
    type: "m.room.message",
    sender: OUTSIDER_USER_ID,
    event_id: `$evt-${body}-${mentioned}-${Date.now()}`,
    origin_server_ts: Date.now() + 60_000,
    content: {
      msgtype: "m.text",
      body,
      ...(mentioned ? { "m.mentions": { user_ids: [BOT_USER_ID] } } : {}),
    },
  };
}

async function startMonitor(cfg: CoreConfig) {
  setMatrixRuntime(createRuntime(cfg));
  const runtime: RuntimeEnv = {
    log: () => {},
    error: (...args: unknown[]) => {
      handlerErrors.push(args.map((part) => String(part)).join(" "));
    },
    exit: (code: number): never => {
      throw new Error(`exit ${code}`);
    },
  };
  await monitorMatrixProvider({
    abortSignal: AbortSignal.abort(),
    runtime,
  });
}

beforeEach(() => {
  harness.listeners.clear();
  harness.joined.length = 0;
  harness.roomAliasState.clear();
  dispatchCalls.length = 0;
  recordedSessions.length = 0;
  handlerErrors.length = 0;
  harness.setActiveInvite(null);
});

afterEach(() => {
  setMatrixRuntime(null as unknown as PluginRuntime);
});

describe("matrix room alias allowlist", () => {
  async function deliverAllowlistedRoom(params: { roomKey: string; field?: "groups" | "rooms" }) {
    harness.roomAliasState.set(EVIL_CANONICAL_ROOM_ID, { alias: ALLOWLIST_ALIAS, alt_aliases: [] });
    harness.roomAliasState.set(EVIL_ALT_ROOM_ID, {
      alias: "#decoy:attacker.example",
      alt_aliases: [ALLOWLIST_ALIAS],
    });
    harness.roomAliasState.set(UNRELATED_ROOM_ID, {
      alias: "#unrelated:attacker.example",
      alt_aliases: [],
    });
    // The directory room does not advertise the allowlisted alias in its own state.
    // Authorization has to come from the directory mapping, not from this event.
    harness.roomAliasState.set(REAL_ROOM_ID, {
      alias: "#other:example.org",
      alt_aliases: [],
    });

    await startMonitor(
      operatorConfig({
        roomKey: params.roomKey,
        field: params.field,
        autoJoin: "off",
      }),
    );

    await harness.client.emit(
      "room.message",
      EVIL_CANONICAL_ROOM_ID,
      messageEvent("canonical", true),
    );
    await harness.client.emit("room.message", EVIL_ALT_ROOM_ID, messageEvent("alt", true));
    await harness.client.emit("room.message", UNRELATED_ROOM_ID, messageEvent("unrelated", true));
    await harness.client.emit("room.message", REAL_ROOM_ID, messageEvent("real", false));
  }

  it("authorizes only the directory room id for an alias allowlist entry", async () => {
    await deliverAllowlistedRoom({ roomKey: ALLOWLIST_ALIAS });

    expect({
      dispatched: dispatchCalls.map((call) => ({ to: call.ctx.To, body: call.ctx.BodyForAgent })),
      recorded: recordedSessions,
      errors: handlerErrors,
    }).toEqual({
      dispatched: [{ to: `room:${REAL_ROOM_ID}`, body: "real" }],
      recorded: [{ from: `matrix:channel:${REAL_ROOM_ID}`, body: "real" }],
      errors: [],
    });

    const authorized = dispatchCalls[0];
    expect(authorized?.ctx.From).toBe(`matrix:channel:${REAL_ROOM_ID}`);
    expect(authorized?.ctx.GroupSystemPrompt).toBe(OPS_PROMPT);
    expect(authorized?.replyOptions?.skillFilter).toEqual(OPS_SKILLS);

    if (!authorized?.cfg) {
      throw new Error("directory room dispatch missing");
    }
    const cfg = authorized.cfg;
    expect(
      resolveMatrixGroupToolPolicy({
        cfg,
        groupId: EVIL_CANONICAL_ROOM_ID,
        groupChannel: ALLOWLIST_ALIAS,
        accountId: "default",
      }),
    ).toBeUndefined();
    expect(
      resolveMatrixGroupToolPolicy({
        cfg,
        groupId: EVIL_ALT_ROOM_ID,
        groupChannel: "#decoy:attacker.example",
        accountId: "default",
      }),
    ).toBeUndefined();
    expect(
      resolveMatrixGroupToolPolicy({
        cfg,
        groupId: REAL_ROOM_ID,
        accountId: "default",
      }),
    ).toEqual(OPS_TOOLS);
    expect(
      resolveMatrixGroupRequireMention({
        cfg,
        groupId: EVIL_CANONICAL_ROOM_ID,
        groupChannel: ALLOWLIST_ALIAS,
      }),
    ).toBe(true);
    expect(
      resolveMatrixGroupRequireMention({
        cfg,
        groupId: REAL_ROOM_ID,
      }),
    ).toBe(false);
  });

  it("treats a prefixed alias allowlist entry the same as the bare alias", async () => {
    await deliverAllowlistedRoom({ roomKey: `room:${ALLOWLIST_ALIAS}` });

    expect(dispatchCalls.map((call) => ({ to: call.ctx.To, body: call.ctx.BodyForAgent }))).toEqual(
      [{ to: `room:${REAL_ROOM_ID}`, body: "real" }],
    );
    expect(recordedSessions).toEqual([{ from: `matrix:channel:${REAL_ROOM_ID}`, body: "real" }]);
  });

  it("treats a legacy rooms alias entry the same as groups", async () => {
    await deliverAllowlistedRoom({ roomKey: ALLOWLIST_ALIAS, field: "rooms" });

    expect(dispatchCalls.map((call) => ({ to: call.ctx.To, body: call.ctx.BodyForAgent }))).toEqual(
      [{ to: `room:${REAL_ROOM_ID}`, body: "real" }],
    );
    expect(recordedSessions).toEqual([{ from: `matrix:channel:${REAL_ROOM_ID}`, body: "real" }]);
  });

  it("auto-joins only the directory room id from autoJoinAllowlist aliases", async () => {
    harness.roomAliasState.set(EVIL_CANONICAL_ROOM_ID, { alias: ALLOWLIST_ALIAS, alt_aliases: [] });
    harness.roomAliasState.set(EVIL_ALT_ROOM_ID, {
      alt_aliases: [ALLOWLIST_ALIAS],
    });
    harness.roomAliasState.set(REAL_ROOM_ID, { alias: "#other:example.org", alt_aliases: [] });
    harness.roomAliasState.set(UNRELATED_ROOM_ID, { alias: "#unrelated:attacker.example" });

    await startMonitor(
      operatorConfig({
        roomKey: ALLOWLIST_ALIAS,
        autoJoin: "allowlist",
        autoJoinAllowlist: [ALLOWLIST_ALIAS],
      }),
    );

    for (const roomId of [
      EVIL_CANONICAL_ROOM_ID,
      EVIL_ALT_ROOM_ID,
      UNRELATED_ROOM_ID,
      REAL_ROOM_ID,
    ]) {
      harness.setActiveInvite(roomId);
      await harness.client.emit("room.invite", roomId, { sender: OUTSIDER_USER_ID });
    }

    expect({ joined: harness.joined, errors: handlerErrors }).toEqual({
      joined: [{ invite: REAL_ROOM_ID, target: REAL_ROOM_ID }],
      errors: [],
    });
  });
});
