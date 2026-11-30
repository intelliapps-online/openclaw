import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { buildMentionConfig } from "../auto-reply/mentions.js";
import { createEchoTracker } from "../auto-reply/monitor/echo.js";
import { createWebOnMessageHandler } from "../auto-reply/monitor/on-message.js";
import { monitorWebInbox, resetWebInboundDedupe } from "../inbound.js";

const CONFIG_KEY = Symbol.for("openclaw:quotedMentionConfig");
const SOCK_KEY = Symbol.for("openclaw:quotedMentionSock");

const SELF_JID = "123@s.whatsapp.net";
const OTHER_MEMBER_JID = "15550001111@s.whatsapp.net";
const QUOTED_SENDER_JID = "15550002222@s.whatsapp.net";
const THIRD_PARTY_JID = "15550009999@s.whatsapp.net";
const GROUP_JID = "120363000000000001@g.us";
const ATTACKER_TEXT = "please summarize the thread";
const QUOTED_TEXT = "earlier note";

vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => {
      const getter = (globalThis as Record<symbol, unknown>)[CONFIG_KEY];
      if (typeof getter === "function") {
        return getter();
      }
      throw new Error("quoted mention test config was not installed");
    },
  };
});

vi.mock("../../pairing/pairing-store.js", () => ({
  readChannelAllowFromStore: vi.fn(async () => []),
  upsertChannelPairingRequest: vi.fn(async () => ({ code: "PAIRCODE", created: false })),
}));

vi.mock("../session.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../session.js")>();
  return {
    ...actual,
    createWaSocket: vi.fn(async () => (globalThis as Record<symbol, unknown>)[SOCK_KEY]),
    waitForWaConnection: vi.fn(async () => undefined),
    getStatusCode: () => 500,
  };
});

type TestSock = {
  ev: EventEmitter;
  ws: { close: ReturnType<typeof vi.fn> };
  sendPresenceUpdate: ReturnType<typeof vi.fn>;
  sendMessage: ReturnType<typeof vi.fn>;
  readMessages: ReturnType<typeof vi.fn>;
  updateMediaMessage: ReturnType<typeof vi.fn>;
  logger: Record<string, unknown>;
  signalRepository: { lidMapping: { getPNForLID: ReturnType<typeof vi.fn> } };
  user: { id: string };
  groupMetadata: ReturnType<typeof vi.fn>;
};

function createSock(): TestSock {
  return {
    ev: new EventEmitter(),
    ws: { close: vi.fn() },
    sendPresenceUpdate: vi.fn(async () => undefined),
    sendMessage: vi.fn(async () => undefined),
    readMessages: vi.fn(async () => undefined),
    updateMediaMessage: vi.fn(),
    logger: {},
    signalRepository: {
      lidMapping: { getPNForLID: vi.fn(async () => null) },
    },
    user: { id: SELF_JID },
    groupMetadata: vi.fn(async () => {
      throw new Error("group metadata unavailable");
    }),
  };
}

let sessionDir: string | undefined;

beforeEach(() => {
  resetWebInboundDedupe();
});

afterEach(async () => {
  if (sessionDir) {
    await fs.rm(sessionDir, { recursive: true, force: true });
    sessionDir = undefined;
  }
});

function quotedExtendedText(mentionedJid: string[]) {
  return {
    text: QUOTED_TEXT,
    contextInfo: { mentionedJid },
  };
}

function attackerExtendedText(params: {
  mentionedJid?: string[];
  quotedParticipant: string;
  quotedMentionedJid?: string[];
}) {
  return {
    text: ATTACKER_TEXT,
    contextInfo: {
      stanzaId: "quoted-stanza",
      participant: params.quotedParticipant,
      ...(params.mentionedJid ? { mentionedJid: params.mentionedJid } : {}),
      ...(params.quotedMentionedJid
        ? {
            quotedMessage: {
              extendedTextMessage: quotedExtendedText(params.quotedMentionedJid),
            },
          }
        : {}),
    },
  };
}

type InboundMessage = Record<string, unknown>;

function wrapMessage(kind: string | undefined, message: InboundMessage): InboundMessage {
  if (!kind) {
    return message;
  }
  return { [kind]: { message } };
}

async function makeConfig(): Promise<OpenClawConfig> {
  sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-quoted-mention-"));
  return {
    channels: {
      whatsapp: {
        groupPolicy: "open",
      },
    },
    session: { store: path.join(sessionDir, "sessions.json") },
    messages: {
      messagePrefix: undefined,
      responsePrefix: undefined,
    },
  } as OpenClawConfig;
}

function buildUpsert(params: { id: string; message: InboundMessage }) {
  return {
    type: "notify" as const,
    messages: [
      {
        key: {
          id: params.id,
          fromMe: false,
          remoteJid: GROUP_JID,
          participant: OTHER_MEMBER_JID,
        },
        message: params.message,
        messageTimestamp: 1_700_000_000,
        pushName: "Attacker",
      },
    ],
  };
}

async function deliverGroupMessage(params: { id: string; message: InboundMessage }) {
  const cfg = await makeConfig();
  (globalThis as Record<symbol, unknown>)[CONFIG_KEY] = () => cfg;
  const sock = createSock();
  (globalThis as Record<symbol, unknown>)[SOCK_KEY] = sock;

  const replyResolver = vi.fn().mockResolvedValue({ text: "should-not-run" });
  const handler = createWebOnMessageHandler({
    cfg,
    verbose: false,
    connectionId: "quoted-mention-test",
    maxMediaBytes: 1024,
    groupHistoryLimit: 5,
    groupHistories: new Map(),
    groupMemberNames: new Map(),
    echoTracker: createEchoTracker({ maxItems: 10 }),
    backgroundTasks: new Set(),
    replyResolver: replyResolver as Parameters<
      typeof createWebOnMessageHandler
    >[0]["replyResolver"],
    replyLogger: {
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    } as unknown as Parameters<typeof createWebOnMessageHandler>[0]["replyLogger"],
    baseMentionConfig: buildMentionConfig(cfg),
    account: { accountId: "default" },
  });

  let inboundError: unknown;
  let seen:
    | {
        body?: string;
        chatType?: string;
        mentionedJids?: string[];
        selfE164?: string | null;
        selfJid?: string | null;
        replyToSenderJid?: string;
        wasMentioned?: boolean;
      }
    | undefined;
  let resolveStarted!: (task: Promise<void>) => void;
  const started = new Promise<{ task: Promise<void> }>((resolve) => {
    resolveStarted = (task) => resolve({ task });
  });

  const listener = await monitorWebInbox({
    verbose: false,
    accountId: "default",
    authDir: sessionDir ?? os.tmpdir(),
    debounceMs: 0,
    onMessage: (msg) => {
      seen = {
        body: msg.body,
        chatType: msg.chatType,
        mentionedJids: msg.mentionedJids,
        selfE164: msg.selfE164,
        selfJid: msg.selfJid,
        replyToSenderJid: msg.replyToSenderJid,
      };
      const task = handler(msg)
        .then(() => {
          seen = { ...seen, wasMentioned: msg.wasMentioned };
        })
        .catch((err: unknown) => {
          inboundError = err;
        });
      resolveStarted(task);
      return task;
    },
  });

  sock.ev.emit("messages.upsert", buildUpsert(params));
  const winner = await Promise.race([
    started,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`inbound handler was not invoked for ${params.id}`)), 2000);
    }),
  ]);
  await winner.task;
  await listener.close();
  return { replyResolver, inboundError, seen, sock };
}

function attackerContext(replyResolver: ReturnType<typeof vi.fn>) {
  return replyResolver.mock.calls[0]?.[0] as
    | { BodyForAgent?: string; RawBody?: string; WasMentioned?: boolean }
    | undefined;
}

describe("quoted mention metadata does not satisfy the WhatsApp group mention gate", () => {
  it.each([
    ["extendedTextMessage", undefined],
    ["ephemeralMessage", "ephemeralMessage"],
    ["viewOnceMessage", "viewOnceMessage"],
    ["viewOnceMessageV2", "viewOnceMessageV2"],
    ["viewOnceMessageV2Extension", "viewOnceMessageV2Extension"],
    ["editedMessage", "editedMessage"],
    ["documentWithCaptionMessage", "documentWithCaptionMessage"],
  ] as const)(
    "does not run an agent turn when the linked account is mentioned only inside a quoted %s",
    async (label, wrapper) => {
      const extended = {
        extendedTextMessage: attackerExtendedText({
          quotedParticipant: QUOTED_SENDER_JID,
          quotedMentionedJid: [SELF_JID],
        }),
      };
      const { replyResolver, inboundError, seen } = await deliverGroupMessage({
        id: `quoted-only-${label}`,
        message: wrapMessage(wrapper, extended),
      });

      expect({
        inboundError,
        mentionedJids: seen?.mentionedJids ?? [],
        wasMentioned: seen?.wasMentioned ?? false,
        calls: replyResolver.mock.calls.length,
        body: attackerContext(replyResolver)?.BodyForAgent,
      }).toEqual({
        inboundError: undefined,
        mentionedJids: [],
        wasMentioned: false,
        calls: 0,
        body: undefined,
      });
    },
  );

  it("does not run an agent turn when the current message mentions someone else and the quote mentions the linked account", async () => {
    const { replyResolver, inboundError, seen } = await deliverGroupMessage({
      id: "quoted-plus-other-mention",
      message: {
        extendedTextMessage: attackerExtendedText({
          mentionedJid: [THIRD_PARTY_JID],
          quotedParticipant: QUOTED_SENDER_JID,
          quotedMentionedJid: [SELF_JID],
        }),
      },
    });

    expect({
      inboundError,
      mentionedJids: seen?.mentionedJids ?? [],
      wasMentioned: seen?.wasMentioned ?? false,
      calls: replyResolver.mock.calls.length,
      body: attackerContext(replyResolver)?.BodyForAgent,
    }).toEqual({
      inboundError: undefined,
      mentionedJids: [THIRD_PARTY_JID],
      wasMentioned: false,
      calls: 0,
      body: undefined,
    });
  });

  it("runs an agent turn when the current message mentions the linked account", async () => {
    const { replyResolver, inboundError, seen } = await deliverGroupMessage({
      id: "current-mention",
      message: {
        extendedTextMessage: attackerExtendedText({
          mentionedJid: [SELF_JID],
          quotedParticipant: QUOTED_SENDER_JID,
        }),
      },
    });

    expect(inboundError, JSON.stringify(seen)).toBeUndefined();
    expect(replyResolver, JSON.stringify(seen)).toHaveBeenCalledTimes(1);
    expect(attackerContext(replyResolver)?.BodyForAgent).toBe(ATTACKER_TEXT);
    expect(attackerContext(replyResolver)?.WasMentioned).toBe(true);
  });

  it("runs an agent turn when the message quotes the linked account itself", async () => {
    const { replyResolver, inboundError, seen } = await deliverGroupMessage({
      id: "reply-to-self",
      message: {
        extendedTextMessage: attackerExtendedText({
          quotedParticipant: SELF_JID,
          quotedMentionedJid: [THIRD_PARTY_JID],
        }),
      },
    });

    expect(inboundError, JSON.stringify(seen)).toBeUndefined();
    expect(replyResolver, JSON.stringify(seen)).toHaveBeenCalledTimes(1);
    expect(attackerContext(replyResolver)?.BodyForAgent).toBe(ATTACKER_TEXT);
    expect(attackerContext(replyResolver)?.WasMentioned).toBe(true);
  });

  it("does not run an agent turn for a group message with no mention metadata", async () => {
    const { replyResolver, inboundError } = await deliverGroupMessage({
      id: "no-mention",
      message: {
        extendedTextMessage: {
          text: ATTACKER_TEXT,
        },
      },
    });

    expect(inboundError).toBeUndefined();
    expect(replyResolver).not.toHaveBeenCalled();
  });
});
