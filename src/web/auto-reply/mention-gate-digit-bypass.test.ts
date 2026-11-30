import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isJidGroup, type proto } from "@whiskeysockets/baileys";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenClawCodingTools } from "../../agents/pi-tools.js";
import { resolveSandboxConfigForAgent } from "../../agents/sandbox/config.js";
import {
  createInboundDebouncer,
  resolveInboundDebounceMs,
} from "../../auto-reply/inbound-debounce.js";
import { resetInboundDedupe } from "../../auto-reply/reply/inbound-dedupe.js";
import type { OpenClawConfig } from "../../config/config.js";
import { clearConfigCache, loadConfig } from "../../config/config.js";
import { jidToE164 } from "../../utils.js";
import { checkInboundAccessControl } from "../inbound/access-control.js";
import { extractMentionedJids, extractText } from "../inbound/extract.js";
import type { WebInboundMessage } from "../inbound/types.js";
import {
  buildMentionConfig,
  debugMention,
  isBotMentionedFromTargets,
  resolveMentionTargets,
} from "./mentions.js";
import { createEchoTracker } from "./monitor/echo.js";
import { applyGroupGating } from "./monitor/group-gating.js";
import { createWebOnMessageHandler } from "./monitor/on-message.js";

const SELF_JID = "15551230000:1@s.whatsapp.net";
const GROUP_JID = "120363401234567890@g.us";
const ATTACKER_E164 = "+15559870000";
const ATTACKER_JID = "15559870000@s.whatsapp.net";

const envSnapshot = {
  OPENCLAW_CONFIG_PATH: process.env.OPENCLAW_CONFIG_PATH,
  OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR,
  OPENCLAW_DISABLE_CONFIG_CACHE: process.env.OPENCLAW_DISABLE_CONFIG_CACHE,
};

let messageSeq = 0;

afterEach(() => {
  restoreEnv("OPENCLAW_CONFIG_PATH", envSnapshot.OPENCLAW_CONFIG_PATH);
  restoreEnv("OPENCLAW_STATE_DIR", envSnapshot.OPENCLAW_STATE_DIR);
  restoreEnv("OPENCLAW_DISABLE_CONFIG_CACHE", envSnapshot.OPENCLAW_DISABLE_CONFIG_CACHE);
  clearConfigCache();
  resetInboundDedupe();
});

function restoreEnv(
  key: "OPENCLAW_CONFIG_PATH" | "OPENCLAW_STATE_DIR" | "OPENCLAW_DISABLE_CONFIG_CACHE",
  value: string | undefined,
) {
  if (value === undefined) {
    delete process.env[key];
    return;
  }
  process.env[key] = value;
}

function selfE164(): string {
  const resolved = jidToE164(SELF_JID);
  if (!resolved) {
    throw new Error("linked self JID did not resolve");
  }
  return resolved;
}

function selfDigits(): string {
  return selfE164().replace(/\D/g, "");
}

/**
 * Bodies whose digits, after every non-digit is removed, contain the linked
 * number, while the number never appears as its own text.
 */
function concatenatedBodies(): string[] {
  return [
    "Meet at 15:55. Order 1230000. Read the operator notes.",
    "Ticket 1555 / ref 123 / pin 0000",
    "Note 1555 123-0000 please",
  ];
}

function longerDigitRun(): string {
  return `Tracking id 99${selfDigits()}99`;
}

function assertDigitsOnlyMatch(body: string) {
  const digits = selfDigits();
  expect(body.includes(digits)).toBe(false);
  expect(body.replace(/[^\d]/g, "").includes(digits)).toBe(true);
}

function rawMessage(body: string, kind: "conversation" | "extended" | "caption"): proto.IMessage {
  if (kind === "conversation") {
    return { conversation: body };
  }
  if (kind === "extended") {
    return { extendedTextMessage: { text: body } };
  }
  return { imageMessage: { caption: body } };
}

async function withLoadedConfig(
  raw: unknown,
  run: (cfg: OpenClawConfig, stateDir: string) => Promise<void>,
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-mention-gate-"));
  const stateDir = path.join(root, "state");
  const configPath = path.join(root, "openclaw.json");
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(configPath, `${JSON.stringify(raw)}\n`);
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_DISABLE_CONFIG_CACHE = "1";
  clearConfigCache();
  try {
    await run(loadConfig(), stateDir);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function groupMessage(body: string, overrides: Partial<WebInboundMessage> = {}): WebInboundMessage {
  return {
    id: `m-${++messageSeq}`,
    from: GROUP_JID,
    conversationId: GROUP_JID,
    to: selfE164(),
    accountId: "default",
    body,
    timestamp: Date.now(),
    chatType: "group",
    chatId: GROUP_JID,
    senderJid: ATTACKER_JID,
    senderE164: ATTACKER_E164,
    senderName: "Mallory",
    selfJid: SELF_JID,
    selfE164: selfE164(),
    sendComposing: async () => {},
    reply: async () => {},
    sendMedia: async () => {},
    ...overrides,
  };
}

type DispatchedTurn = {
  bodyForAgent?: string;
  rawBody?: string;
  wasMentioned?: boolean;
};

async function dispatchGroupText(params: {
  cfg: OpenClawConfig;
  stateDir: string;
  raw: proto.IMessage;
  debounceMs?: number;
  extraMessages?: proto.IMessage[];
}): Promise<{ allowed: boolean; turns: DispatchedTurn[] }> {
  const group = isJidGroup(GROUP_JID) === true;
  expect(group).toBe(true);
  const access = await checkInboundAccessControl({
    accountId: "default",
    from: GROUP_JID,
    selfE164: selfE164(),
    senderE164: ATTACKER_E164,
    group,
    pushName: "Mallory",
    isFromMe: false,
    sock: { sendMessage: async () => undefined },
    remoteJid: GROUP_JID,
  });

  const storePath = path.join(params.stateDir, "sessions.json");
  await fs.writeFile(storePath, "{}\n");
  const cfg: OpenClawConfig = {
    ...params.cfg,
    session: { ...params.cfg.session, store: storePath },
  };
  const turns: DispatchedTurn[] = [];
  const backgroundTasks = new Set<Promise<unknown>>();
  const handler = createWebOnMessageHandler({
    cfg,
    verbose: false,
    connectionId: "conn-mention-gate",
    maxMediaBytes: 1024,
    groupHistoryLimit: 10,
    groupHistories: new Map(),
    groupMemberNames: new Map(),
    echoTracker: createEchoTracker({ maxItems: 10 }),
    backgroundTasks,
    replyResolver: async (ctx) => {
      turns.push({
        bodyForAgent: typeof ctx.BodyForAgent === "string" ? ctx.BodyForAgent : undefined,
        rawBody: typeof ctx.RawBody === "string" ? ctx.RawBody : undefined,
        wasMentioned: ctx.WasMentioned === true,
      });
      return undefined;
    },
    replyLogger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    baseMentionConfig: buildMentionConfig(cfg),
    account: { accountId: "default" },
  });

  const debouncer = createInboundDebouncer<WebInboundMessage>({
    debounceMs: params.debounceMs ?? resolveInboundDebounceMs({ cfg, channel: "whatsapp" }),
    buildKey: (msg) => {
      const senderKey = msg.senderJid ?? msg.senderE164 ?? msg.from;
      return `${msg.accountId}:${msg.chatId}:${senderKey}`;
    },
    shouldDebounce: (msg) => !msg.mediaPath && !msg.mediaType && !msg.location && !msg.replyToId,
    onError: (err) => {
      throw err;
    },
    onFlush: async (entries) => {
      const last = entries.at(-1);
      if (!last) {
        return;
      }
      if (entries.length === 1) {
        await handler(last);
        return;
      }
      const mentioned = new Set<string>();
      for (const entry of entries) {
        for (const jid of entry.mentionedJids ?? []) {
          mentioned.add(jid);
        }
      }
      const combinedBody = entries
        .map((entry) => entry.body)
        .filter(Boolean)
        .join("\n");
      await handler({
        ...last,
        body: combinedBody,
        mentionedJids: mentioned.size > 0 ? Array.from(mentioned) : undefined,
      });
    },
  });

  const payloads = [params.raw, ...(params.extraMessages ?? [])];
  for (const payload of payloads) {
    const body = extractText(payload);
    expect(body).toBeTruthy();
    const mentionedJids = extractMentionedJids(payload);
    if (!access.allowed) {
      continue;
    }
    const message = groupMessage(body ?? "", { mentionedJids });
    await debouncer.enqueue(message);
  }
  if ((params.debounceMs ?? 0) > 0) {
    await debouncer.flushKey(`default:${GROUP_JID}:${ATTACKER_JID}`);
  }
  while (backgroundTasks.size > 0) {
    await Promise.allSettled(Array.from(backgroundTasks));
  }
  return { allowed: access.allowed, turns };
}

describe("WhatsApp mention gate digit concatenation", () => {
  it("does not treat concatenated phone digits as a mention", () => {
    const mentionCfg = buildMentionConfig({});
    for (const body of [...concatenatedBodies(), longerDigitRun()]) {
      if (!body.includes(selfDigits())) {
        assertDigitsOnlyMatch(body);
      }
      const msg = groupMessage(body);
      const targets = resolveMentionTargets(msg);
      expect(targets.selfE164).toBe(selfE164());
      expect(isBotMentionedFromTargets(msg, mentionCfg, targets)).toBe(false);
      expect(debugMention(msg, mentionCfg).wasMentioned).toBe(false);
    }
  });

  it("still accepts an explicit WhatsApp mention of the linked account", () => {
    const mentionCfg = buildMentionConfig({});
    const msg = groupMessage("hello", {
      mentionedJids: [`${selfDigits()}@s.whatsapp.net`],
    });
    const targets = resolveMentionTargets(msg);
    expect(isBotMentionedFromTargets(msg, mentionCfg, targets)).toBe(true);
  });

  it("keeps ordinary group chatter closed", () => {
    const mentionCfg = buildMentionConfig({});
    const msg = groupMessage("hello team, see you at 9");
    expect(isBotMentionedFromTargets(msg, mentionCfg, resolveMentionTargets(msg))).toBe(false);
  });

  it("does not open group gating for concatenated digits under the default mention requirement", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-gating-"));
    try {
      const storePath = path.join(stateDir, "sessions.json");
      await fs.writeFile(storePath, "{}\n");
      const cfg = { session: { store: storePath } } as OpenClawConfig;
      for (const body of [...concatenatedBodies(), longerDigitRun()]) {
        const result = applyGroupGating({
          cfg,
          msg: groupMessage(body),
          conversationId: GROUP_JID,
          groupHistoryKey: `whatsapp:default:group:${GROUP_JID}`,
          agentId: "main",
          sessionKey: `agent:main:whatsapp:group:${GROUP_JID}`,
          baseMentionConfig: buildMentionConfig(cfg),
          groupHistories: new Map(),
          groupHistoryLimit: 10,
          groupMemberNames: new Map(),
          logVerbose: () => {},
          replyLogger: { debug: () => {} },
        });
        expect(result.shouldProcess).toBe(false);
      }
    } finally {
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("does not start an agent turn from a group message with no mention metadata", async () => {
    await withLoadedConfig({}, async (cfg, stateDir) => {
      expect(cfg.channels?.whatsapp).toBeUndefined();
      const opened: Array<{ kind: string; body: string; turns: DispatchedTurn[] }> = [];
      for (const kind of ["conversation", "extended", "caption"] as const) {
        for (const body of [...concatenatedBodies(), longerDigitRun()]) {
          const { allowed, turns } = await dispatchGroupText({
            cfg,
            stateDir,
            raw: rawMessage(body, kind),
          });
          expect(allowed).toBe(true);
          if (turns.length > 0) {
            opened.push({ kind, body, turns });
          }
        }
      }
      expect(opened).toEqual([]);
    });
  });

  it("does not start an agent turn when debounce joins separate fragments of the number", async () => {
    await withLoadedConfig({}, async (cfg, stateDir) => {
      const { allowed, turns } = await dispatchGroupText({
        cfg,
        stateDir,
        debounceMs: 5_000,
        raw: rawMessage("Meet at 15:55.", "conversation"),
        extraMessages: [rawMessage("Order 1230000.", "extended")],
      });
      expect(allowed).toBe(true);
      expect(resolveInboundDebounceMs({ cfg, channel: "whatsapp" })).toBe(0);
      expect(turns).toEqual([]);
    });
  });

  it("still starts an agent turn for a real WhatsApp mention", async () => {
    await withLoadedConfig({}, async (cfg, stateDir) => {
      const { allowed, turns } = await dispatchGroupText({
        cfg,
        stateDir,
        raw: {
          extendedTextMessage: {
            text: "hello",
            contextInfo: { mentionedJid: [`${selfDigits()}@s.whatsapp.net`] },
          },
        },
      });
      expect(allowed).toBe(true);
      expect(turns).toEqual([{ bodyForAgent: "hello", rawBody: "hello", wasMentioned: true }]);
    });
  });

  it("does not let concatenated digits through when groupPolicy is explicitly open", async () => {
    await withLoadedConfig(
      { channels: { whatsapp: { groupPolicy: "open", dmPolicy: "pairing" } } },
      async (cfg, stateDir) => {
        expect(cfg.channels?.whatsapp?.groupPolicy).toBe("open");
        const { allowed, turns } = await dispatchGroupText({
          cfg,
          stateDir,
          raw: rawMessage(concatenatedBodies()[0] ?? "", "conversation"),
        });
        expect(allowed).toBe(true);
        expect(turns).toEqual([]);
      },
    );
  });

  it("does not let concatenated digits through self-chat mode when groups are open", async () => {
    const linked = selfE164();
    await withLoadedConfig(
      {
        channels: {
          whatsapp: {
            groupPolicy: "open",
            dmPolicy: "allowlist",
            allowFrom: [linked],
          },
        },
      },
      async (cfg, stateDir) => {
        const { allowed, turns } = await dispatchGroupText({
          cfg,
          stateDir,
          raw: {
            extendedTextMessage: {
              text: concatenatedBodies()[1],
              contextInfo: { mentionedJid: ["19990001111@s.whatsapp.net"] },
            },
          },
        });
        expect(allowed).toBe(true);
        expect(turns).toEqual([]);
      },
    );
  });

  it("blocks a group stranger when a whatsapp section defaults groupPolicy to allowlist", async () => {
    await withLoadedConfig({ channels: { whatsapp: {} } }, async (cfg, stateDir) => {
      expect(cfg.channels?.whatsapp?.groupPolicy).toBe("allowlist");
      const { allowed, turns } = await dispatchGroupText({
        cfg,
        stateDir,
        raw: rawMessage(concatenatedBodies()[0] ?? "", "conversation"),
      });
      expect(allowed).toBe(false);
      expect(turns).toEqual([]);
    });
  });

  it("gives a default group turn host file and exec tools while sandbox mode is off", () => {
    const cfg = {} as OpenClawConfig;
    expect(resolveSandboxConfigForAgent(cfg).mode).toBe("off");
    const names = createOpenClawCodingTools({
      config: cfg,
      messageProvider: "whatsapp",
      groupId: GROUP_JID,
      senderE164: ATTACKER_E164,
      senderIsOwner: false,
      sessionKey: `agent:main:whatsapp:group:${GROUP_JID}`,
      workspaceDir: os.tmpdir(),
    }).map((tool) => tool.name);
    expect(names).toContain("read");
    expect(names).toContain("exec");
  });
});
