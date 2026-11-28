import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { MessageEvent, PostbackEvent, WebhookRequestBody } from "@line/bot-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { loadSessionStore } from "../config/sessions.js";
import {
  approveChannelPairingCode,
  listChannelPairingRequests,
  readChannelAllowFromStore,
} from "../pairing/pairing-store.js";
import { captureEnv } from "../test-utils/env.js";
import { createLineBot, type LineBot } from "./bot.js";
import type { LineConfig } from "./types.js";

// Outbound LINE HTTP is not part of sender authorization. Keep the real
// pairing-store and webhook handler, and only replace the network send.
vi.mock("./send.js", () => ({
  pushMessageLine: vi.fn(async () => ({ messageId: "test-message", chatId: "test-chat" })),
  replyMessageLine: vi.fn(async () => ({ messageId: "test-message", chatId: "test-chat" })),
}));

const ATTACKER_ID = "upaired0001";
const MEMBER_ID = "ugroupmember0001";
const GROUP_ID = "crestrictedgroup0001";
const ROOM_ID = "rrestrictedroom0001";
const PLACEHOLDER_TOKEN = "test-channel-token";
const PLACEHOLDER_SECRET = "test-channel-secret";

type OnMessage = LineBot extends { handleWebhook: unknown }
  ? Parameters<typeof createLineBot>[0]["onMessage"]
  : never;

function textMessage(source: MessageEvent["source"], id: string): MessageEvent {
  return {
    type: "message",
    message: { id, type: "text", text: "hello from the group" },
    replyToken: `reply-${id}`,
    timestamp: Date.now(),
    source,
    mode: "active",
    webhookEventId: `evt-${id}`,
    deliveryContext: { isRedelivery: false },
  } as MessageEvent;
}

function groupMessage(userId: string, groupId = GROUP_ID): MessageEvent {
  return textMessage({ type: "group", groupId, userId }, `group-${groupId}-${userId}`);
}

function roomMessage(userId: string, roomId = ROOM_ID): MessageEvent {
  return textMessage({ type: "room", roomId, userId }, `room-${roomId}-${userId}`);
}

function dmMessage(userId: string): MessageEvent {
  return textMessage({ type: "user", userId }, `dm-${userId}`);
}

function groupPostback(userId: string, groupId = GROUP_ID): PostbackEvent {
  return {
    type: "postback",
    postback: { data: "action=select" },
    replyToken: `reply-postback-${userId}`,
    timestamp: Date.now(),
    source: { type: "group", groupId, userId },
    mode: "active",
    webhookEventId: `evt-postback-${userId}`,
    deliveryContext: { isRedelivery: false },
  } as PostbackEvent;
}

function roomPostback(userId: string, roomId = ROOM_ID): PostbackEvent {
  return {
    type: "postback",
    postback: { data: "action=select" },
    replyToken: `reply-room-postback-${userId}`,
    timestamp: Date.now(),
    source: { type: "room", roomId, userId },
    mode: "active",
    webhookEventId: `evt-room-postback-${userId}`,
    deliveryContext: { isRedelivery: false },
  } as PostbackEvent;
}

async function sessionMentions(storePath: string, needle: string): Promise<boolean> {
  const deadline = Date.now() + 400;
  while (Date.now() < deadline) {
    try {
      const raw = await fs.readFile(storePath, "utf-8");
      if (raw.toLowerCase().includes(needle.toLowerCase())) {
        return true;
      }
    } catch {
      // Store is created only after an authorized inbound is accepted.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

describe("LINE group sender allowlist ignores DM pairing approvals", () => {
  let envSnapshot: ReturnType<typeof captureEnv>;
  let stateDir: string;
  let storePath: string;
  let onMessage: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    envSnapshot = captureEnv(["OPENCLAW_STATE_DIR", "OPENCLAW_OAUTH_DIR"]);
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-line-group-allow-"));
    storePath = path.join(stateDir, "sessions.json");
    process.env.OPENCLAW_STATE_DIR = stateDir;
    delete process.env.OPENCLAW_OAUTH_DIR;
    onMessage = vi.fn(async () => {});
  });

  afterEach(async () => {
    envSnapshot.restore();
    // Session meta is written without awaiting the handler, so the directory
    // can still be busy when the test ends.
    await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  function createBot(line: LineConfig): LineBot {
    const cfg: OpenClawConfig = {
      channels: { line },
      session: { store: storePath },
    };
    return createLineBot({
      channelAccessToken: PLACEHOLDER_TOKEN,
      channelSecret: PLACEHOLDER_SECRET,
      config: cfg,
      onMessage: onMessage as OnMessage,
    });
  }

  async function deliver(bot: LineBot, events: WebhookRequestBody["events"]) {
    await bot.handleWebhook({ events } as WebhookRequestBody);
  }

  async function approveDmSender(bot: LineBot, userId: string) {
    await deliver(bot, [dmMessage(userId)]);
    expect(onMessage).not.toHaveBeenCalled();
    const pending = (await listChannelPairingRequests("line")).find((entry) => entry.id === userId);
    expect(pending?.code).toBeTruthy();
    const approved = await approveChannelPairingCode({
      channel: "line",
      code: pending?.code ?? "",
    });
    expect(approved?.id).toBe(userId);
    const stored = await readChannelAllowFromStore("line");
    expect(stored).toContain(userId);
    onMessage.mockClear();
  }

  async function expectSenderDropped(params: {
    bot: LineBot;
    events: WebhookRequestBody["events"];
    contextId: string;
  }) {
    await deliver(params.bot, params.events);
    expect(onMessage).not.toHaveBeenCalled();
    expect(await sessionMentions(storePath, params.contextId)).toBe(false);
    const store = loadSessionStore(storePath);
    expect(Object.keys(store).some((key) => key.includes(params.contextId))).toBe(false);
  }

  it("does not let a DM-approved sender trigger the default group allowlist", async () => {
    const bot = createBot({
      channelAccessToken: PLACEHOLDER_TOKEN,
      channelSecret: PLACEHOLDER_SECRET,
      dmPolicy: "pairing",
    });
    await approveDmSender(bot, ATTACKER_ID);

    await expectSenderDropped({
      bot,
      events: [groupMessage(ATTACKER_ID)],
      contextId: GROUP_ID,
    });
  });

  it("does not let a DM-approved sender trigger a group with an explicit allowFrom override", async () => {
    const bot = createBot({
      channelAccessToken: PLACEHOLDER_TOKEN,
      channelSecret: PLACEHOLDER_SECRET,
      dmPolicy: "pairing",
      groupPolicy: "open",
      groups: {
        [GROUP_ID]: { allowFrom: [MEMBER_ID] },
      },
    });
    await approveDmSender(bot, ATTACKER_ID);

    await expectSenderDropped({
      bot,
      events: [groupMessage(ATTACKER_ID)],
      contextId: GROUP_ID,
    });
  });

  it("does not let a DM-approved sender pass an empty per-group allowFrom override", async () => {
    const bot = createBot({
      channelAccessToken: PLACEHOLDER_TOKEN,
      channelSecret: PLACEHOLDER_SECRET,
      dmPolicy: "pairing",
      groupPolicy: "open",
      groups: {
        [`group:${GROUP_ID}`]: { allowFrom: [] },
      },
    });
    await approveDmSender(bot, ATTACKER_ID);

    await expectSenderDropped({
      bot,
      events: [groupMessage(ATTACKER_ID)],
      contextId: GROUP_ID,
    });
  });

  it("does not let a DM-approved sender pass a wildcard group allowFrom override", async () => {
    const bot = createBot({
      channelAccessToken: PLACEHOLDER_TOKEN,
      channelSecret: PLACEHOLDER_SECRET,
      dmPolicy: "pairing",
      groupPolicy: "open",
      groups: {
        "*": { allowFrom: [MEMBER_ID] },
      },
    });
    await approveDmSender(bot, ATTACKER_ID);

    await expectSenderDropped({
      bot,
      events: [groupMessage(ATTACKER_ID, "cothergroup0002")],
      contextId: "cothergroup0002",
    });
  });

  it("does not let a DM-approved sender trigger a room with an explicit allowFrom override", async () => {
    const bot = createBot({
      channelAccessToken: PLACEHOLDER_TOKEN,
      channelSecret: PLACEHOLDER_SECRET,
      dmPolicy: "pairing",
      groupPolicy: "open",
      groups: {
        [ROOM_ID]: { allowFrom: [MEMBER_ID] },
      },
    });
    await approveDmSender(bot, ATTACKER_ID);

    await expectSenderDropped({
      bot,
      events: [roomMessage(ATTACKER_ID)],
      contextId: ROOM_ID,
    });
  });

  it("does not let a DM-approved sender trigger the default room allowlist", async () => {
    const bot = createBot({
      channelAccessToken: PLACEHOLDER_TOKEN,
      channelSecret: PLACEHOLDER_SECRET,
      dmPolicy: "pairing",
    });
    await approveDmSender(bot, ATTACKER_ID);

    await expectSenderDropped({
      bot,
      events: [roomMessage(ATTACKER_ID)],
      contextId: ROOM_ID,
    });
  });

  it("does not let a DM-approved sender trigger a restricted group postback", async () => {
    const bot = createBot({
      channelAccessToken: PLACEHOLDER_TOKEN,
      channelSecret: PLACEHOLDER_SECRET,
      dmPolicy: "pairing",
      groupPolicy: "open",
      groups: {
        [GROUP_ID]: { allowFrom: [MEMBER_ID] },
      },
    });
    await approveDmSender(bot, ATTACKER_ID);

    await expectSenderDropped({
      bot,
      events: [groupPostback(ATTACKER_ID)],
      contextId: GROUP_ID,
    });
  });

  it("does not let a DM-approved sender trigger a default-allowlist room postback", async () => {
    const bot = createBot({
      channelAccessToken: PLACEHOLDER_TOKEN,
      channelSecret: PLACEHOLDER_SECRET,
      dmPolicy: "pairing",
    });
    await approveDmSender(bot, ATTACKER_ID);

    await expectSenderDropped({
      bot,
      events: [roomPostback(ATTACKER_ID)],
      contextId: ROOM_ID,
    });
  });

  it("does not merge DM pairing approvals into groupAllowFrom", async () => {
    const bot = createBot({
      channelAccessToken: PLACEHOLDER_TOKEN,
      channelSecret: PLACEHOLDER_SECRET,
      dmPolicy: "pairing",
      groupPolicy: "allowlist",
      groupAllowFrom: [MEMBER_ID],
    });
    await approveDmSender(bot, ATTACKER_ID);

    await expectSenderDropped({
      bot,
      events: [groupMessage(ATTACKER_ID)],
      contextId: GROUP_ID,
    });
  });

  it("does not merge DM pairing approvals into the DM allowFrom group fallback", async () => {
    const bot = createBot({
      channelAccessToken: PLACEHOLDER_TOKEN,
      channelSecret: PLACEHOLDER_SECRET,
      dmPolicy: "pairing",
      groupPolicy: "allowlist",
      allowFrom: [MEMBER_ID],
    });
    await approveDmSender(bot, ATTACKER_ID);

    await expectSenderDropped({
      bot,
      events: [groupMessage(ATTACKER_ID)],
      contextId: GROUP_ID,
    });
  });

  it("still accepts the configured group member and rejects the DM-approved sender in the same group", async () => {
    const bot = createBot({
      channelAccessToken: PLACEHOLDER_TOKEN,
      channelSecret: PLACEHOLDER_SECRET,
      dmPolicy: "pairing",
      groupPolicy: "allowlist",
      groupAllowFrom: [MEMBER_ID],
    });
    await approveDmSender(bot, ATTACKER_ID);

    await deliver(bot, [groupMessage(MEMBER_ID), groupMessage(ATTACKER_ID)]);

    expect(onMessage).toHaveBeenCalledTimes(1);
    const delivered = onMessage.mock.calls[0]?.[0] as {
      ctxPayload?: { SenderId?: string; ChatType?: string; From?: string; SessionKey?: string };
      isGroup?: boolean;
      groupId?: string;
    };
    expect(delivered.isGroup).toBe(true);
    expect(delivered.groupId).toBe(GROUP_ID);
    expect(delivered.ctxPayload?.ChatType).toBe("group");
    expect(delivered.ctxPayload?.From).toBe(`line:group:${GROUP_ID}`);
    expect(delivered.ctxPayload?.SenderId).toBe(MEMBER_ID);
    expect(delivered.ctxPayload?.SessionKey).toContain(GROUP_ID);
    expect(await sessionMentions(storePath, GROUP_ID)).toBe(true);
    expect(await sessionMentions(storePath, ATTACKER_ID)).toBe(false);
  });

  it("still accepts a DM from the approved sender", async () => {
    const bot = createBot({
      channelAccessToken: PLACEHOLDER_TOKEN,
      channelSecret: PLACEHOLDER_SECRET,
      dmPolicy: "pairing",
      groupPolicy: "allowlist",
    });
    await approveDmSender(bot, ATTACKER_ID);

    await deliver(bot, [dmMessage(ATTACKER_ID)]);

    expect(onMessage).toHaveBeenCalledTimes(1);
    const delivered = onMessage.mock.calls[0]?.[0] as {
      ctxPayload?: { SenderId?: string; ChatType?: string; From?: string };
      isGroup?: boolean;
    };
    expect(delivered.isGroup).toBe(false);
    expect(delivered.ctxPayload?.ChatType).toBe("direct");
    expect(delivered.ctxPayload?.SenderId).toBe(ATTACKER_ID);
    expect(delivered.ctxPayload?.From).toBe(`line:${ATTACKER_ID}`);
  });

  it("still blocks an unpaired group sender when the allowlist is empty", async () => {
    const bot = createBot({
      channelAccessToken: PLACEHOLDER_TOKEN,
      channelSecret: PLACEHOLDER_SECRET,
      dmPolicy: "pairing",
    });

    await expectSenderDropped({
      bot,
      events: [groupMessage(ATTACKER_ID)],
      contextId: GROUP_ID,
    });
  });

  it("still blocks a DM-approved sender when groupPolicy is disabled", async () => {
    const bot = createBot({
      channelAccessToken: PLACEHOLDER_TOKEN,
      channelSecret: PLACEHOLDER_SECRET,
      dmPolicy: "pairing",
      groupPolicy: "disabled",
      groups: {
        [GROUP_ID]: { allowFrom: [ATTACKER_ID] },
      },
    });
    await approveDmSender(bot, ATTACKER_ID);

    await expectSenderDropped({
      bot,
      events: [groupMessage(ATTACKER_ID)],
      contextId: GROUP_ID,
    });
  });
});
