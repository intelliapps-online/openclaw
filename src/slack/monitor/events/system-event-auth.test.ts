import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { App, LogLevel, type ReceiverEvent } from "@slack/bolt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prependSystemEvents } from "../../../auto-reply/reply/session-updates.js";
import type { OpenClawConfig } from "../../../config/config.js";
import { peekSystemEvents, resetSystemEventsForTest } from "../../../infra/system-events.js";
import * as systemEvents from "../../../infra/system-events.js";
import {
  addChannelAllowFromStoreEntry,
  upsertChannelPairingRequest,
} from "../../../pairing/pairing-store.js";
import { resolveAgentRoute } from "../../../routing/resolve-route.js";
import type { SlackMonitorContext } from "../context.js";
import { createSlackMonitorContext } from "../context.js";
import { registerSlackInteractionEvents } from "./interactions.js";
import { registerSlackMemberEvents } from "./members.js";
import { registerSlackPinEvents } from "./pins.js";
import { registerSlackReactionEvents } from "./reactions.js";

const OWNER_ID = "U_OWNER";
const ATTACKER_ID = "U_ATTACKER";
const BOT_USER_ID = "UBOT";
const BOT_ID = "BBOT";
const TEAM_ID = "T1";
const API_APP_ID = "A1";
const DM_CHANNEL = "D0PAIRING";
const OPS_CHANNEL = "COPSCHAN";
const SECRET_CHANNEL = "CSECRET1";
const ATTACKER_DISPLAY_NAME = "attacker-controlled-display-name";
const OWNER_DISPLAY_NAME = "owner-display-name";
const ATTACKER_INPUT = "attacker-typed-input-value";
const OWNER_PROMPT = "owner ping";

const cfg = {} as OpenClawConfig;

const displayNames = new Map<string, string>([
  [ATTACKER_ID, ATTACKER_DISPLAY_NAME],
  [OWNER_ID, OWNER_DISPLAY_NAME],
  [BOT_USER_ID, "pairing-bot"],
]);

type HarnessOptions = {
  dmPolicy?: "pairing" | "allowlist" | "open" | "disabled";
  allowFrom?: string[];
  groupPolicy?: "open" | "disabled" | "allowlist";
  channelsConfig?: SlackMonitorContext["channelsConfig"];
  reactionMode?: "off" | "own" | "all" | "allowlist";
};

type Harness = {
  ctx: SlackMonitorContext;
  app: App;
  chatUpdate: ReturnType<typeof vi.spyOn>;
  dispatch: (body: ReceiverEvent["body"]) => Promise<void>;
};

async function listFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (current: string, prefix: string) => {
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw err;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(path.join(current, entry.name), rel);
      } else {
        found.push(rel);
      }
    }
  };
  await walk(dir, "");
  return found.toSorted();
}

function createHarness(options: HarnessOptions = {}): Harness {
  const app = new App({
    token: "xoxb-placeholder",
    signingSecret: "signing-secret-placeholder",
    botId: BOT_ID,
    botUserId: BOT_USER_ID,
    tokenVerificationEnabled: false,
    logLevel: LogLevel.ERROR,
  });
  vi.spyOn(app.client.auth, "test").mockResolvedValue({
    ok: true,
    user_id: BOT_USER_ID,
    bot_id: BOT_ID,
  } as Awaited<ReturnType<typeof app.client.auth.test>>);
  vi.spyOn(app.client.users, "info").mockImplementation(async (args) => {
    const userId = typeof args?.user === "string" ? args.user : "";
    return {
      ok: true,
      user: {
        id: userId,
        name: userId,
        profile: { display_name: displayNames.get(userId) },
      },
    } as Awaited<ReturnType<typeof app.client.users.info>>;
  });
  vi.spyOn(app.client.conversations, "info").mockImplementation(async (args) => {
    const channel = typeof args?.channel === "string" ? args.channel : "";
    if (channel.startsWith("D")) {
      return { ok: true, channel: { id: channel, is_im: true } } as Awaited<
        ReturnType<typeof app.client.conversations.info>
      >;
    }
    if (channel.startsWith("G")) {
      return {
        ok: true,
        channel: { id: channel, is_group: true, name: "private-group" },
      } as Awaited<ReturnType<typeof app.client.conversations.info>>;
    }
    return {
      ok: true,
      channel: { id: channel, is_channel: true, name: "ops" },
    } as Awaited<ReturnType<typeof app.client.conversations.info>>;
  });
  const chatUpdate = vi
    .spyOn(app.client.chat, "update")
    .mockResolvedValue({ ok: true } as Awaited<ReturnType<typeof app.client.chat.update>>);

  const ctx = createSlackMonitorContext({
    cfg,
    accountId: "default",
    botToken: "xoxb-placeholder",
    app,
    runtime: { log: () => {}, error: () => {} },
    botUserId: BOT_USER_ID,
    teamId: TEAM_ID,
    apiAppId: API_APP_ID,
    historyLimit: 0,
    sessionScope: "per-sender",
    mainKey: "main",
    dmEnabled: true,
    dmPolicy: options.dmPolicy ?? "pairing",
    allowFrom: options.allowFrom ?? [OWNER_ID],
    groupDmEnabled: false,
    groupDmChannels: [],
    defaultRequireMention: true,
    channelsConfig: options.channelsConfig,
    groupPolicy: options.groupPolicy ?? "open",
    useAccessGroups: true,
    reactionMode: options.reactionMode ?? "own",
    reactionAllowlist: [],
    replyToMode: "off",
    threadHistoryScope: "thread",
    threadInheritParent: false,
    slashCommand: {
      enabled: false,
      name: "openclaw",
      sessionPrefix: "slack:slash",
      ephemeral: true,
    },
    textLimit: 4000,
    ackReactionScope: "group-mentions",
    mediaMaxBytes: 1024,
    removeAckAfterReply: false,
  });

  registerSlackReactionEvents({ ctx });
  registerSlackPinEvents({ ctx });
  registerSlackMemberEvents({ ctx });
  registerSlackInteractionEvents({ ctx });

  return {
    ctx,
    app,
    chatUpdate,
    dispatch: async (body) => {
      await app.processEvent({
        body,
        ack: async () => {},
      });
    },
  };
}

function eventBody(event: Record<string, unknown>): ReceiverEvent["body"] {
  return {
    type: "event_callback",
    team_id: TEAM_ID,
    api_app_id: API_APP_ID,
    event,
  };
}

function ownerDirectSessionKey(): string {
  return resolveAgentRoute({
    cfg,
    channel: "slack",
    accountId: "default",
    peer: { kind: "direct", id: OWNER_ID },
  }).sessionKey;
}

function channelSessionKey(channelId: string): string {
  return resolveAgentRoute({
    cfg,
    channel: "slack",
    accountId: "default",
    peer: { kind: "channel", id: channelId },
  }).sessionKey;
}

async function promptFor(sessionKey: string): Promise<string> {
  return await prependSystemEvents({
    cfg,
    sessionKey,
    isMainSession: sessionKey === ownerDirectSessionKey(),
    isNewSession: false,
    prefixedBodyBase: OWNER_PROMPT,
  });
}

describe("slack system events require the same sender authorization as messages", () => {
  let stateDir = "";
  let priorStateDir: string | undefined;
  let enqueueSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    resetSystemEventsForTest();
    priorStateDir = process.env.OPENCLAW_STATE_DIR;
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-slack-auth-"));
    process.env.OPENCLAW_STATE_DIR = stateDir;
    enqueueSpy = vi.spyOn(systemEvents, "enqueueSystemEvent");
  });

  afterEach(() => {
    enqueueSpy.mockRestore();
    resetSystemEventsForTest();
    if (priorStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = priorStateDir;
    }
  });

  async function expectRejected(params: {
    harness: Harness;
    sessionKey: string;
    filesBefore?: string[];
  }) {
    const prompt = await promptFor(params.sessionKey);
    const enqueued = enqueueSpy.mock.calls.map((call) => String(call[0]));
    const filesAfter = params.filesBefore ? await listFiles(stateDir) : undefined;
    expect({
      prompt,
      enqueued,
      chatUpdates: params.harness.chatUpdate.mock.calls.length,
      filesAfter,
    }).toEqual({
      prompt: OWNER_PROMPT,
      enqueued: [],
      chatUpdates: 0,
      filesAfter: params.filesBefore,
    });
    expect(peekSystemEvents(params.sessionKey)).toEqual([]);
  }

  it("keeps an unapproved DM reaction off the owner's main session prompt", async () => {
    const harness = createHarness();
    const sessionKey = ownerDirectSessionKey();
    expect(
      harness.ctx.resolveSlackSystemEventSessionKey({
        channelId: DM_CHANNEL,
        channelType: "im",
      }),
    ).toBe(sessionKey);
    const filesBefore = await listFiles(stateDir);
    await harness.dispatch(
      eventBody({
        type: "reaction_added",
        user: ATTACKER_ID,
        reaction: "thumbsup",
        item: { type: "message", channel: DM_CHANNEL, ts: "1710000000.000100" },
        item_user: BOT_USER_ID,
      }),
    );
    await expectRejected({ harness, sessionKey, filesBefore });
  });

  it("does not authorize a reaction by the message author instead of the actor", async () => {
    const harness = createHarness();
    await harness.dispatch(
      eventBody({
        type: "reaction_added",
        user: ATTACKER_ID,
        reaction: "thumbsup",
        item: { type: "message", channel: DM_CHANNEL, ts: "1710000000.000200" },
        item_user: OWNER_ID,
      }),
    );
    await expectRejected({ harness, sessionKey: ownerDirectSessionKey() });
  });

  it.each([
    "reaction_removed",
    "pin_added",
    "pin_removed",
    "member_joined_channel",
    "member_left_channel",
  ] as const)("drops an unapproved DM %s before it becomes a system event", async (kind) => {
    const harness = createHarness();
    const event =
      kind === "reaction_removed"
        ? {
            type: kind,
            user: ATTACKER_ID,
            reaction: "thumbsup",
            item: { type: "message", channel: DM_CHANNEL, ts: "1710000000.000300" },
            item_user: BOT_USER_ID,
          }
        : kind === "pin_added" || kind === "pin_removed"
          ? {
              type: kind,
              user: ATTACKER_ID,
              channel_id: DM_CHANNEL,
              item: { type: "message", message: { ts: "1710000000.000300" } },
              event_ts: "1710000000.000301",
            }
          : {
              type: kind,
              user: ATTACKER_ID,
              channel: DM_CHANNEL,
              channel_type: "im",
              event_ts: "1710000000.000302",
            };
    await harness.dispatch(eventBody(event));
    await expectRejected({ harness, sessionKey: ownerDirectSessionKey() });
  });

  it("drops an unapproved sender in a channel whose user list excludes them", async () => {
    const harness = createHarness({
      groupPolicy: "open",
      channelsConfig: { [OPS_CHANNEL]: { allow: true, users: [OWNER_ID] } },
    });
    const sessionKey = channelSessionKey(OPS_CHANNEL);
    expect(
      harness.ctx.resolveSlackSystemEventSessionKey({
        channelId: OPS_CHANNEL,
        channelType: "channel",
      }),
    ).toBe(sessionKey);
    await harness.dispatch(
      eventBody({
        type: "reaction_added",
        user: ATTACKER_ID,
        reaction: "thumbsup",
        item: { type: "message", channel: OPS_CHANNEL, ts: "1710000000.000400" },
        item_user: BOT_USER_ID,
      }),
    );
    await harness.dispatch(
      eventBody({
        type: "pin_added",
        user: ATTACKER_ID,
        channel_id: OPS_CHANNEL,
        item: { type: "message", message: { ts: "1710000000.000401" } },
      }),
    );
    await harness.dispatch(
      eventBody({
        type: "member_joined_channel",
        user: ATTACKER_ID,
        channel: OPS_CHANNEL,
        channel_type: "channel",
      }),
    );
    await expectRejected({ harness, sessionKey });
    expect(peekSystemEvents(ownerDirectSessionKey())).toEqual([]);
  });

  it("drops block kit input and button actions from an unapproved DM user", async () => {
    const harness = createHarness();
    const sessionKey = ownerDirectSessionKey();
    await harness.dispatch({
      type: "block_actions",
      team: { id: TEAM_ID },
      user: { id: ATTACKER_ID },
      channel: { id: DM_CHANNEL },
      trigger_id: "trigger-placeholder",
      container: { channel_id: DM_CHANNEL, message_ts: "1710000000.000500" },
      message: {
        ts: "1710000000.000500",
        text: "pairing reply",
        blocks: [
          {
            type: "actions",
            block_id: "note_block",
            elements: [{ type: "button", action_id: "openclaw:note" }],
          },
        ],
      },
      actions: [
        {
          type: "plain_text_input",
          action_id: "openclaw:note",
          block_id: "note_block",
          value: ATTACKER_INPUT,
          selected_user: OWNER_ID,
        },
      ],
    });
    await harness.dispatch({
      type: "block_actions",
      team: { id: TEAM_ID },
      user: { id: ATTACKER_ID },
      channel: { id: DM_CHANNEL },
      message: {
        ts: "1710000000.000501",
        text: "pairing reply",
        blocks: [
          {
            type: "actions",
            block_id: "approve_block",
            elements: [{ type: "button", action_id: "openclaw:approve" }],
          },
        ],
      },
      actions: [
        {
          type: "button",
          action_id: "openclaw:approve",
          block_id: "approve_block",
          value: "approve",
          text: { type: "plain_text", text: "Approve" },
        },
      ],
    });
    await expectRejected({ harness, sessionKey });
  });

  it("drops a channel button click from a user outside the channel user list", async () => {
    const harness = createHarness({
      groupPolicy: "open",
      channelsConfig: { [OPS_CHANNEL]: { allow: true, users: [OWNER_ID] } },
    });
    await harness.dispatch({
      type: "block_actions",
      user: { id: ATTACKER_ID },
      channel: { id: OPS_CHANNEL },
      message: { ts: "1710000000.000600", text: "choose", blocks: [] },
      actions: [
        {
          type: "button",
          action_id: "openclaw:choose",
          block_id: "choose_block",
          value: ATTACKER_INPUT,
        },
      ],
    });
    await expectRejected({ harness, sessionKey: channelSessionKey(OPS_CHANNEL) });
  });

  it("drops a button click in a channel that groupPolicy allowlist does not allow", async () => {
    const harness = createHarness({
      groupPolicy: "allowlist",
      channelsConfig: { [OPS_CHANNEL]: { allow: true, users: [OWNER_ID] } },
    });
    await harness.dispatch({
      type: "block_actions",
      user: { id: ATTACKER_ID },
      channel: { id: SECRET_CHANNEL },
      actions: [
        {
          type: "button",
          action_id: "openclaw:choose",
          value: ATTACKER_INPUT,
        },
      ],
    });
    await expectRejected({
      harness,
      sessionKey: channelSessionKey(SECRET_CHANNEL),
    });
    expect(peekSystemEvents(ownerDirectSessionKey())).toEqual([]);
  });

  it("drops a modal submission whose typed input comes from an unapproved user", async () => {
    const harness = createHarness();
    await harness.dispatch({
      type: "view_submission",
      team: { id: TEAM_ID },
      user: { id: ATTACKER_ID },
      view: {
        id: "V1",
        callback_id: "openclaw:form",
        private_metadata: JSON.stringify({ channelId: DM_CHANNEL, channelType: "im" }),
        state: {
          values: {
            notes_block: {
              notes_input: {
                type: "plain_text_input",
                action_id: "notes_input",
                value: ATTACKER_INPUT,
              },
            },
          },
        },
      },
    });
    await expectRejected({ harness, sessionKey: ownerDirectSessionKey() });
  });

  it("drops DM reactions when dmPolicy is disabled, including the owner's", async () => {
    const harness = createHarness({ dmPolicy: "disabled", allowFrom: [OWNER_ID] });
    await harness.dispatch(
      eventBody({
        type: "reaction_added",
        user: OWNER_ID,
        reaction: "thumbsup",
        item: { type: "message", channel: DM_CHANNEL, ts: "1710000000.000700" },
        item_user: BOT_USER_ID,
      }),
    );
    await expectRejected({ harness, sessionKey: ownerDirectSessionKey() });
  });

  it("drops an unapproved DM reaction when dmPolicy is allowlist", async () => {
    const harness = createHarness({ dmPolicy: "allowlist", allowFrom: [OWNER_ID] });
    await harness.dispatch(
      eventBody({
        type: "reaction_added",
        user: ATTACKER_ID,
        reaction: "thumbsup",
        item: { type: "message", channel: DM_CHANNEL, ts: "1710000000.000800" },
        item_user: BOT_USER_ID,
      }),
    );
    await expectRejected({ harness, sessionKey: ownerDirectSessionKey() });
  });

  it("drops a DM reaction from a sender who only has a pending pairing request", async () => {
    await upsertChannelPairingRequest({ channel: "slack", id: ATTACKER_ID });
    const harness = createHarness({ dmPolicy: "pairing", allowFrom: [OWNER_ID] });
    await harness.dispatch(
      eventBody({
        type: "reaction_added",
        user: ATTACKER_ID,
        reaction: "thumbsup",
        item: { type: "message", channel: DM_CHANNEL, ts: "1710000000.000900" },
        item_user: BOT_USER_ID,
      }),
    );
    await expectRejected({ harness, sessionKey: ownerDirectSessionKey() });
  });

  it("still records an approved owner's DM reaction on the main session as a system line", async () => {
    const harness = createHarness();
    const sessionKey = ownerDirectSessionKey();
    await harness.dispatch(
      eventBody({
        type: "reaction_added",
        user: OWNER_ID,
        reaction: "thumbsup",
        item: { type: "message", channel: DM_CHANNEL, ts: "1710000001.000100" },
        item_user: BOT_USER_ID,
      }),
    );
    const prompt = await promptFor(sessionKey);
    expect(prompt).toContain("System:");
    expect(prompt).toContain(OWNER_DISPLAY_NAME);
    expect(prompt).toContain(OWNER_PROMPT);
    expect(enqueueSpy.mock.calls.map((call) => String(call[0])).join("\n")).toContain(
      OWNER_DISPLAY_NAME,
    );
  });

  it("still records an approved channel user's reaction on that channel session", async () => {
    const harness = createHarness({
      groupPolicy: "open",
      channelsConfig: { [OPS_CHANNEL]: { allow: true, users: [OWNER_ID] } },
    });
    const sessionKey = channelSessionKey(OPS_CHANNEL);
    await harness.dispatch(
      eventBody({
        type: "reaction_added",
        user: OWNER_ID,
        reaction: "thumbsup",
        item: { type: "message", channel: OPS_CHANNEL, ts: "1710000001.000200" },
        item_user: BOT_USER_ID,
      }),
    );
    const prompt = await promptFor(sessionKey);
    expect(prompt).toContain("System:");
    expect(prompt).toContain(OWNER_DISPLAY_NAME);
    expect(peekSystemEvents(ownerDirectSessionKey())).toEqual([]);
  });

  it("still records a DM reaction from a sender stored in the slack pairing allowFrom file", async () => {
    await addChannelAllowFromStoreEntry({ channel: "slack", entry: ATTACKER_ID });
    const harness = createHarness({ dmPolicy: "pairing", allowFrom: [OWNER_ID] });
    await harness.dispatch(
      eventBody({
        type: "reaction_added",
        user: ATTACKER_ID,
        reaction: "thumbsup",
        item: { type: "message", channel: DM_CHANNEL, ts: "1710000001.000300" },
        item_user: BOT_USER_ID,
      }),
    );
    const prompt = await promptFor(ownerDirectSessionKey());
    expect(prompt).toContain(ATTACKER_DISPLAY_NAME);
    expect(prompt).toContain("System:");
  });
});
