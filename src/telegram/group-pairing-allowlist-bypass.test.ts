import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Update, UserFromGetMe } from "@grammyjs/types";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetInboundDedupe } from "../auto-reply/reply/inbound-dedupe.js";
import { OpenClawSchema } from "../config/zod-schema.js";
import {
  approveChannelPairingCode,
  readChannelAllowFromStore,
  upsertChannelPairingRequest,
} from "../pairing/pairing-store.js";
import { captureEnv } from "../test-utils/env.js";
import { createTelegramBot } from "./bot.js";

/**
 * DM pairing must not authorize Telegram group senders.
 *
 * These tests drive the live grammY update path (Bot.handleUpdate) into the
 * registered message, native-command, callback, and channel-post handlers.
 * They fail while a sender who exists only in the pairing allowFrom store is
 * admitted or command-authorized in a group.
 */

const PAIRED_SENDER_ID = 424242424;
const GROUP_SENDER_ID = 111111111;
const GROUP_CHAT_ID = -100777001;
const CHANNEL_CHAT_ID = -100777002;
const ACCOUNT_ID = "default";
const BOT_USERNAME = "openclaw_bot";

const replySpy = vi.hoisted(() => vi.fn(async () => undefined));
const loadConfig = vi.hoisted(() => vi.fn(() => ({})));
const pluginMocks = vi.hoisted(() => ({
  getPluginCommandSpecs: vi.fn(() => [] as Array<{ name: string; description: string }>),
  matchPluginCommand: vi.fn(() => null as unknown),
  executePluginCommand: vi.fn(async () => ({ text: "ok" })),
}));

vi.mock("../auto-reply/reply.js", () => ({
  getReplyFromConfig: replySpy,
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig,
  };
});

vi.mock("../plugins/commands.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/commands.js")>();
  return {
    ...actual,
    getPluginCommandSpecs: pluginMocks.getPluginCommandSpecs,
    matchPluginCommand: pluginMocks.matchPluginCommand,
    executePluginCommand: pluginMocks.executePluginCommand,
  };
});

type ReplyContext = {
  SessionKey?: string;
  CommandAuthorized?: boolean;
};

type ApiCall = { method: string; payload: Record<string, unknown> };

let fixtureRoot = "";
let updateId = 1;
let envSnapshot: ReturnType<typeof captureEnv> | undefined;
const apiCalls: ApiCall[] = [];

beforeAll(async () => {
  fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-tg-group-allow-"));
});

afterAll(async () => {
  if (fixtureRoot) {
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  }
});

function telegramConfig(
  telegram: Record<string, unknown> = {},
  commands?: Record<string, unknown>,
) {
  return OpenClawSchema.parse({
    agents: {
      list: [{ id: "main", default: true }, { id: "ops" }],
    },
    bindings: [
      {
        agentId: "ops",
        match: {
          channel: "telegram",
          peer: { kind: "group", id: String(GROUP_CHAT_ID) },
        },
      },
    ],
    ...(commands ? { commands } : {}),
    channels: {
      telegram: {
        dmPolicy: "pairing",
        ...telegram,
      },
    },
  });
}

function botInfo(): UserFromGetMe {
  return {
    id: 9001,
    is_bot: true,
    first_name: "OpenClaw",
    username: BOT_USERNAME,
    can_join_groups: true,
    can_read_all_group_messages: true,
    supports_inline_queries: false,
  };
}

function installApiSink(bot: ReturnType<typeof createTelegramBot>) {
  bot.api.config.use(async (_prev, method, payload) => {
    apiCalls.push({
      method,
      payload: (payload ?? {}) as Record<string, unknown>,
    });
    if (method === "sendMessage") {
      return { ok: true, result: { message_id: 77 } };
    }
    return { ok: true, result: true };
  });
  bot.botInfo = botInfo();
}

async function createBot(cfg: ReturnType<typeof telegramConfig>) {
  loadConfig.mockReturnValue(cfg);
  const bot = createTelegramBot({
    token: "123456:placeholder",
    config: cfg,
    runtime: {
      log: () => {},
      error: () => {},
      exit: (code: number): never => {
        throw new Error(`exit ${code}`);
      },
    },
  });
  installApiSink(bot);
  return bot;
}

function user(id: number) {
  return {
    id,
    is_bot: false as const,
    first_name: id === PAIRED_SENDER_ID ? "Paired" : "Member",
    username: id === PAIRED_SENDER_ID ? "paired_sender" : "group_member",
  };
}

function groupChat(id = GROUP_CHAT_ID, forum = false) {
  return {
    id,
    type: forum ? ("supergroup" as const) : ("group" as const),
    title: forum ? "Ops Forum" : "Ops",
    ...(forum ? { is_forum: true as const } : {}),
  };
}

async function handle(bot: ReturnType<typeof createTelegramBot>, update: Update) {
  await bot.handleUpdate(update);
}

function messageUpdate(params: {
  chat: ReturnType<typeof groupChat> | { id: number; type: "private" | "channel"; title?: string };
  fromId: number;
  text: string;
  messageId?: number;
  threadId?: number;
  entities?: Array<{ type: "bot_command"; offset: number; length: number }>;
}): Update {
  const messageId = params.messageId ?? updateId;
  return {
    update_id: updateId++,
    message: {
      message_id: messageId,
      date: 1736380800,
      chat: params.chat,
      from: user(params.fromId),
      text: params.text,
      ...(params.threadId != null ? { message_thread_id: params.threadId } : {}),
      ...(params.entities ? { entities: params.entities } : {}),
    },
  } as Update;
}

function commandEntities(command: string) {
  return [{ type: "bot_command" as const, offset: 0, length: command.length }];
}

function replyContexts(): ReplyContext[] {
  return replySpy.mock.calls.map((call) => call[0] as ReplyContext);
}

beforeEach(async () => {
  resetInboundDedupe();
  replySpy.mockReset();
  replySpy.mockResolvedValue(undefined);
  pluginMocks.getPluginCommandSpecs.mockReset();
  pluginMocks.getPluginCommandSpecs.mockReturnValue([]);
  pluginMocks.matchPluginCommand.mockReset();
  pluginMocks.matchPluginCommand.mockReturnValue(null);
  pluginMocks.executePluginCommand.mockReset();
  pluginMocks.executePluginCommand.mockResolvedValue({ text: "ok" });
  apiCalls.length = 0;
  updateId = 1;

  envSnapshot = captureEnv(["OPENCLAW_STATE_DIR", "CLAWDBOT_STATE_DIR"]);
  const stateDir = path.join(fixtureRoot, `case-${updateId}-${Date.now()}`);
  await fs.mkdir(stateDir, { recursive: true });
  process.env.OPENCLAW_STATE_DIR = stateDir;
  delete process.env.CLAWDBOT_STATE_DIR;

  const created = await upsertChannelPairingRequest({
    channel: "telegram",
    id: PAIRED_SENDER_ID,
    accountId: ACCOUNT_ID,
    meta: { username: "paired_sender" },
  });
  expect(created.created).toBe(true);
  const approved = await approveChannelPairingCode({
    channel: "telegram",
    code: created.code,
    accountId: ACCOUNT_ID,
  });
  expect(approved?.id).toBe(String(PAIRED_SENDER_ID));
  const stored = await readChannelAllowFromStore("telegram", process.env, ACCOUNT_ID);
  expect(stored).toContain(String(PAIRED_SENDER_ID));
  expect(stored).not.toContain(String(GROUP_SENDER_ID));
});

afterEach(() => {
  envSnapshot?.restore();
  envSnapshot = undefined;
});

describe("telegram group allowlist ignores DM pairing approvals", () => {
  it("does not dispatch a DM-paired sender into an allowlist group with no group entries", async () => {
    const cfg = telegramConfig();
    expect(cfg.channels?.telegram?.groupPolicy).toBe("allowlist");
    expect(cfg.channels?.telegram?.groupAllowFrom).toBeUndefined();
    expect(cfg.channels?.telegram?.groups).toBeUndefined();

    const bot = await createBot(cfg);
    await handle(
      bot,
      messageUpdate({
        chat: groupChat(),
        fromId: PAIRED_SENDER_ID,
        text: `@${BOT_USERNAME} hello`,
      }),
    );

    expect(replyContexts().map((ctx) => ctx.SessionKey)).toEqual([]);
    expect(replySpy).not.toHaveBeenCalled();
  });

  it("keeps a configured groupAllowFrom sender and blocks the DM-paired sender", async () => {
    const cfg = telegramConfig({
      groupAllowFrom: [GROUP_SENDER_ID],
      groups: { "*": { requireMention: false } },
    });
    const bot = await createBot(cfg);

    await handle(
      bot,
      messageUpdate({
        chat: groupChat(),
        fromId: PAIRED_SENDER_ID,
        text: "hello from paired",
      }),
    );
    expect(replySpy).not.toHaveBeenCalled();

    replySpy.mockClear();
    await handle(
      bot,
      messageUpdate({
        chat: groupChat(),
        fromId: GROUP_SENDER_ID,
        text: "hello from member",
      }),
    );
    expect(replySpy).toHaveBeenCalledTimes(1);
    expect(replyContexts()[0]?.SessionKey).toContain("agent:ops:");
  });

  it("does not let a DM pairing approval satisfy a per-group allowFrom override", async () => {
    const cfg = telegramConfig({
      groups: {
        [String(GROUP_CHAT_ID)]: {
          allowFrom: [GROUP_SENDER_ID],
          requireMention: false,
        },
      },
    });
    const bot = await createBot(cfg);

    await handle(
      bot,
      messageUpdate({
        chat: groupChat(),
        fromId: PAIRED_SENDER_ID,
        text: "hello from paired",
      }),
    );
    expect(replySpy).not.toHaveBeenCalled();

    replySpy.mockClear();
    await handle(
      bot,
      messageUpdate({
        chat: groupChat(),
        fromId: GROUP_SENDER_ID,
        text: "hello from member",
      }),
    );
    expect(replySpy).toHaveBeenCalledTimes(1);
  });

  it("does not let a DM pairing approval satisfy a per-topic allowFrom override", async () => {
    const cfg = telegramConfig({
      groups: {
        [String(GROUP_CHAT_ID)]: {
          requireMention: true,
          topics: {
            "99": {
              allowFrom: [GROUP_SENDER_ID],
              requireMention: false,
            },
          },
        },
      },
    });
    const bot = await createBot(cfg);
    const chat = groupChat(GROUP_CHAT_ID, true);

    await handle(
      bot,
      messageUpdate({
        chat,
        fromId: PAIRED_SENDER_ID,
        text: "hello from paired",
        threadId: 99,
      }),
    );
    expect(replySpy).not.toHaveBeenCalled();

    replySpy.mockClear();
    await handle(
      bot,
      messageUpdate({
        chat,
        fromId: GROUP_SENDER_ID,
        text: "hello from member",
        threadId: 99,
      }),
    );
    expect(replySpy).toHaveBeenCalledTimes(1);
    expect(replyContexts()[0]?.SessionKey).toContain("topic:99");
  });

  it("does not authorize group text control commands from a DM-paired sender when groupAllowFrom lists someone else", async () => {
    const cfg = telegramConfig(
      {
        groupPolicy: "open",
        groupAllowFrom: [GROUP_SENDER_ID],
        groups: { "*": { requireMention: true } },
      },
      { native: false },
    );
    const bot = await createBot(cfg);

    await handle(
      bot,
      messageUpdate({
        chat: groupChat(),
        fromId: PAIRED_SENDER_ID,
        text: "/status",
        entities: commandEntities("/status"),
      }),
    );
    expect(replySpy).not.toHaveBeenCalled();

    replySpy.mockClear();
    await handle(
      bot,
      messageUpdate({
        chat: groupChat(),
        fromId: GROUP_SENDER_ID,
        text: "/status",
        entities: commandEntities("/status"),
      }),
    );
    expect(replySpy).toHaveBeenCalledTimes(1);
    expect(replyContexts()[0]?.CommandAuthorized).toBe(true);
  });

  it("does not run native group commands for a DM-paired sender when the group allowlist is empty", async () => {
    const cfg = telegramConfig();
    expect(cfg.channels?.telegram?.groupPolicy).toBe("allowlist");
    const bot = await createBot(cfg);

    await handle(
      bot,
      messageUpdate({
        chat: groupChat(),
        fromId: PAIRED_SENDER_ID,
        text: "/status",
        entities: commandEntities("/status"),
      }),
    );

    expect(replySpy).not.toHaveBeenCalled();
  });

  it("authorizes native group commands from groupAllowFrom and not from the DM pairing store", async () => {
    const cfg = telegramConfig({
      groupAllowFrom: [GROUP_SENDER_ID],
      groups: { "*": { requireMention: true } },
    });
    const bot = await createBot(cfg);

    await handle(
      bot,
      messageUpdate({
        chat: groupChat(),
        fromId: PAIRED_SENDER_ID,
        text: "/status",
        entities: commandEntities("/status"),
      }),
    );
    expect(replySpy).not.toHaveBeenCalled();

    replySpy.mockClear();
    await handle(
      bot,
      messageUpdate({
        chat: groupChat(),
        fromId: GROUP_SENDER_ID,
        text: "/status",
        entities: commandEntities("/status"),
      }),
    );
    expect(replySpy).toHaveBeenCalledTimes(1);
    expect(replyContexts()[0]?.CommandAuthorized).toBe(true);
  });

  it("does not run group plugin commands for a DM-paired sender", async () => {
    const command = {
      name: "pluginops",
      description: "Plugin command",
      requireAuth: true,
    };
    pluginMocks.getPluginCommandSpecs.mockReturnValue([
      { name: "pluginops", description: "Plugin command" },
    ]);
    pluginMocks.matchPluginCommand.mockImplementation((body: unknown) => {
      if (body === "/pluginops") {
        return { command, args: undefined };
      }
      return null;
    });

    const cfg = telegramConfig({
      groupAllowFrom: [GROUP_SENDER_ID],
    });
    const bot = await createBot(cfg);

    await handle(
      bot,
      messageUpdate({
        chat: groupChat(),
        fromId: PAIRED_SENDER_ID,
        text: "/pluginops",
        entities: commandEntities("/pluginops"),
      }),
    );
    expect(pluginMocks.executePluginCommand).not.toHaveBeenCalled();

    await handle(
      bot,
      messageUpdate({
        chat: groupChat(),
        fromId: GROUP_SENDER_ID,
        text: "/pluginops",
        entities: commandEntities("/pluginops"),
      }),
    );
    expect(pluginMocks.executePluginCommand).toHaveBeenCalledTimes(1);
    expect(pluginMocks.executePluginCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        senderId: String(GROUP_SENDER_ID),
        isAuthorizedSender: true,
      }),
    );
  });

  it("does not accept inline button callbacks in a group from a DM-paired sender", async () => {
    const cfg = telegramConfig({
      groupAllowFrom: [GROUP_SENDER_ID],
      capabilities: { inlineButtons: "allowlist" },
    });
    const bot = await createBot(cfg);

    await handle(bot, {
      update_id: updateId++,
      callback_query: {
        id: "cbq-paired",
        from: user(PAIRED_SENDER_ID),
        chat_instance: "ci-paired",
        data: "/status",
        message: {
          message_id: 10,
          date: 1736380800,
          chat: groupChat(),
          text: "menu",
        },
      },
    } as Update);

    expect(replySpy).not.toHaveBeenCalled();
    expect(apiCalls.filter((call) => call.method === "editMessageText")).toEqual([]);

    replySpy.mockClear();
    await handle(bot, {
      update_id: updateId++,
      callback_query: {
        id: "cbq-member",
        from: user(GROUP_SENDER_ID),
        chat_instance: "ci-member",
        data: "commands_page_1",
        message: {
          message_id: 11,
          date: 1736380800,
          chat: groupChat(),
          text: "menu",
        },
      },
    } as Update);

    expect(apiCalls.some((call) => call.method === "editMessageText")).toBe(true);
  });

  it("does not dispatch a channel post from a DM-paired sender when the channel allowFrom is unset", async () => {
    const cfg = telegramConfig({
      groups: {
        [String(CHANNEL_CHAT_ID)]: { requireMention: false },
      },
    });
    const bot = await createBot(cfg);

    await handle(bot, {
      update_id: updateId++,
      channel_post: {
        message_id: 21,
        date: 1736380800,
        chat: { id: CHANNEL_CHAT_ID, type: "channel", title: "Ops Channel" },
        from: user(PAIRED_SENDER_ID),
        text: "hello from channel",
      },
    } as Update);

    expect(replySpy).not.toHaveBeenCalled();
  });

  it("still accepts a direct message from the paired sender", async () => {
    const cfg = telegramConfig();
    const bot = await createBot(cfg);

    await handle(
      bot,
      messageUpdate({
        chat: { id: PAIRED_SENDER_ID, type: "private" },
        fromId: PAIRED_SENDER_ID,
        text: "hello in dm",
      }),
    );

    expect(replySpy).toHaveBeenCalledTimes(1);
  });
});
