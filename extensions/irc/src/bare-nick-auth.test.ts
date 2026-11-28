import net from "node:net";
import type { PluginRuntime, RuntimeEnv } from "openclaw/plugin-sdk";
import { describe, expect, it } from "vitest";
import { createOpenClawCodingTools } from "../../../src/agents/pi-tools.js";
import { resolveCommandAuthorization } from "../../../src/auto-reply/command-auth.js";
import { hasControlCommand } from "../../../src/auto-reply/command-detection.js";
import { shouldHandleTextCommands } from "../../../src/auto-reply/commands-registry.js";
import {
  formatAgentEnvelope,
  resolveEnvelopeFormatOptions,
} from "../../../src/auto-reply/envelope.js";
import { finalizeInboundContext } from "../../../src/auto-reply/reply/inbound-context.js";
import {
  buildMentionRegexes,
  matchesMentionPatterns,
} from "../../../src/auto-reply/reply/mentions.js";
import type { MsgContext } from "../../../src/auto-reply/templating.js";
import { resolveGroupSessionKey } from "../../../src/config/sessions/group.js";
import { resolveAgentRoute } from "../../../src/routing/resolve-route.js";
import { resolveIrcAccount } from "./accounts.js";
import { handleIrcInbound } from "./inbound.js";
import { monitorIrcProvider } from "./monitor.js";
import { setIrcRuntime } from "./runtime.js";
import type { CoreConfig, IrcAccountConfig, IrcInboundMessage } from "./types.js";

const BOT_NICK = "openclaw-bot";
const CHANNEL = "#tuirc-dev";

const ATTACKER = {
  nick: "eigen",
  user: "attacker",
  host: "untrusted.example",
};
const OWNER = {
  nick: "eigen",
  user: "owner",
  host: "trusted.example",
};

const OWNER_HOSTMASK = `${OWNER.nick}!${OWNER.user}@${OWNER.host}`;
const RUNTIME_FS_TOOLS = ["exec", "process", "read", "write", "edit", "apply_patch"] as const;

type Hostmask = { nick: string; user: string; host: string };

function privmsg(sender: Hostmask, target: string, text: string): string {
  return `:${sender.nick}!${sender.user}@${sender.host} PRIVMSG ${target} :${text}`;
}

function ircConfig(account: IrcAccountConfig): CoreConfig {
  return {
    channels: {
      irc: {
        enabled: true,
        host: "127.0.0.1",
        tls: false,
        nick: BOT_NICK,
        username: "openclaw",
        realname: "OpenClaw",
        channels: [CHANNEL],
        ...account,
      },
    },
  };
}

/**
 * Speak just enough IRC for the real client parser to emit one PRIVMSG.
 * The prefix is chosen by the connecting peer; a normal server stamps it from
 * that peer's current nick plus the user and host the server assigned.
 */
async function captureInboundMessage(params: {
  account: IrcAccountConfig;
  rawLine: string;
}): Promise<{ cfg: CoreConfig; message: IrcInboundMessage }> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("test IRC server did not bind a TCP port");
  }

  const cfg = ircConfig({ ...params.account, port: address.port });
  let inbound: IrcInboundMessage | undefined;
  let sendLine: ((line: string) => void) | undefined;

  server.on("connection", (socket) => {
    socket.setEncoding("utf8");
    let buffer = "";
    let greeted = false;
    sendLine = (line: string) => {
      socket.write(`${line}\r\n`);
    };
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (greeted || !buffer.includes("USER ")) {
        return;
      }
      greeted = true;
      socket.write(`:test.example 001 ${BOT_NICK} :Welcome\r\n`);
    });
  });

  setIrcRuntime({
    config: { loadConfig: () => cfg },
    logging: {
      shouldLogVerbose: () => false,
      getChildLogger: () => ({
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
      }),
    },
    channel: {
      activity: { record: () => {} },
    },
  } as unknown as PluginRuntime);

  const handle = await monitorIrcProvider({
    config: cfg,
    runtime: silentRuntime(),
    onMessage: async (message) => {
      inbound = message;
    },
  });
  if (!sendLine) {
    handle.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("IRC client connected without a server socket");
  }
  sendLine(params.rawLine);

  const deadline = Date.now() + 5_000;
  while (!inbound && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  handle.stop();
  await new Promise<void>((resolve) => server.close(() => resolve()));

  if (!inbound) {
    throw new Error(`IRC client did not surface PRIVMSG: ${params.rawLine}`);
  }
  return { cfg, message: inbound };
}

function silentRuntime(): RuntimeEnv {
  return {
    log: () => {},
    error: () => {},
    exit: () => {
      throw new Error("runtime exit");
    },
  };
}

type Delivery = {
  dispatched: boolean;
  recordedSession: boolean;
  ctx?: MsgContext;
};

async function deliverInbound(params: {
  cfg: CoreConfig;
  message: IrcInboundMessage;
  storeAllowFrom?: string[];
}): Promise<Delivery> {
  const delivery: Delivery = { dispatched: false, recordedSession: false };
  const cfg = params.cfg;
  setIrcRuntime({
    channel: {
      text: { hasControlCommand },
      commands: { shouldHandleTextCommands },
      mentions: { buildMentionRegexes, matchesMentionPatterns },
      routing: { resolveAgentRoute },
      pairing: {
        readAllowFromStore: async () => params.storeAllowFrom ?? [],
        upsertPairingRequest: async () => ({ code: "TESTCODE", created: false }),
        buildPairingReply: () => "pairing",
      },
      session: {
        resolveStorePath: () => "/tmp/openclaw-irc-bare-nick-test-store.json",
        readSessionUpdatedAt: () => undefined,
        recordInboundSession: async () => {
          delivery.recordedSession = true;
        },
      },
      reply: {
        resolveEnvelopeFormatOptions,
        formatAgentEnvelope,
        finalizeInboundContext,
        dispatchReplyWithBufferedBlockDispatcher: async (dispatchParams: { ctx: MsgContext }) => {
          delivery.dispatched = true;
          delivery.ctx = dispatchParams.ctx;
        },
      },
    },
  } as unknown as PluginRuntime);

  await handleIrcInbound({
    message: params.message,
    account: resolveIrcAccount({ cfg, accountId: "default" }),
    config: cfg,
    runtime: silentRuntime(),
    connectedNick: BOT_NICK,
  });
  return delivery;
}

async function receive(params: {
  account: IrcAccountConfig;
  sender: Hostmask;
  target: string;
  text: string;
  storeAllowFrom?: string[];
}): Promise<Delivery & { cfg: CoreConfig; message: IrcInboundMessage }> {
  const captured = await captureInboundMessage({
    account: params.account,
    rawLine: privmsg(params.sender, params.target, params.text),
  });
  expect(captured.message.senderNick).toBe(params.sender.nick);
  expect(captured.message.senderUser).toBe(params.sender.user);
  expect(captured.message.senderHost).toBe(params.sender.host);
  const delivery = await deliverInbound({
    cfg: captured.cfg,
    message: captured.message,
    storeAllowFrom: params.storeAllowFrom,
  });
  return { ...delivery, cfg: captured.cfg, message: captured.message };
}

/**
 * Same sender fields the reply runner copies into the embedded run, then the
 * same tool factory that run applies. Bare-nick toolsBySender keys must not
 * select the owner policy for a sender who only shares that nick.
 */
function toolNamesForInboundContext(cfg: CoreConfig, ctx: MsgContext): string[] {
  const group = resolveGroupSessionKey(ctx);
  const tools = createOpenClawCodingTools({
    config: cfg,
    sessionKey: ctx.SessionKey,
    messageProvider: ctx.Provider?.trim().toLowerCase() || undefined,
    agentAccountId: ctx.AccountId,
    groupId: group?.id ?? undefined,
    groupChannel: ctx.GroupChannel?.trim() ?? ctx.GroupSubject?.trim(),
    groupSpace: ctx.GroupSpace?.trim() ?? undefined,
    senderId: ctx.SenderId?.trim() || undefined,
    senderName: ctx.SenderName?.trim() || undefined,
    senderUsername: ctx.SenderUsername?.trim() || undefined,
    senderE164: ctx.SenderE164?.trim() || undefined,
    workspaceDir: "/tmp/openclaw-irc-bare-nick-tools",
    agentDir: "/tmp/openclaw-irc-bare-nick-agent",
  });
  return tools.map((tool) => tool.name);
}

function expectRuntimeAndFsDenied(names: string[]) {
  for (const toolName of RUNTIME_FS_TOOLS) {
    expect(names, toolName).not.toContain(toolName);
  }
}

const documentedGroupTools: NonNullable<IrcAccountConfig["groups"]>[string] = {
  requireMention: false,
  allowFrom: ["*"],
  toolsBySender: {
    "*": {
      deny: ["group:runtime", "group:fs", "gateway", "nodes", "cron", "browser"],
    },
    eigen: {
      deny: ["gateway", "nodes", "cron"],
    },
    [OWNER_HOSTMASK]: {
      deny: ["gateway", "nodes", "cron"],
    },
  },
};

describe("irc bare nick authorization", () => {
  it("drops a DM when the allowlist entry is only the sender nick", async () => {
    const delivery = await receive({
      account: { dmPolicy: "allowlist", allowFrom: ["eigen"] },
      sender: ATTACKER,
      target: BOT_NICK,
      text: "run hostname",
    });
    expect(delivery.message.isGroup).toBe(false);
    expect(delivery.dispatched).toBe(false);
    expect(delivery.recordedSession).toBe(false);
  });

  it("drops a DM when the allowlist entry is a prefixed bare nick", async () => {
    for (const entry of ["user:eigen", "irc:eigen"]) {
      const delivery = await receive({
        account: { dmPolicy: "allowlist", allowFrom: [entry] },
        sender: ATTACKER,
        target: BOT_NICK,
        text: "run hostname",
      });
      expect(delivery.dispatched, entry).toBe(false);
      expect(delivery.recordedSession, entry).toBe(false);
    }
  });

  it("drops a DM when the pairing store contains only the sender nick", async () => {
    const delivery = await receive({
      account: { dmPolicy: "allowlist", allowFrom: [] },
      sender: ATTACKER,
      target: BOT_NICK,
      text: "run hostname",
      storeAllowFrom: ["eigen"],
    });
    expect(delivery.dispatched).toBe(false);
    expect(delivery.recordedSession).toBe(false);
  });

  it("drops a channel sender when groupAllowFrom is only the sender nick", async () => {
    const delivery = await receive({
      account: {
        groupPolicy: "allowlist",
        groupAllowFrom: ["eigen"],
        groups: { [CHANNEL]: { requireMention: false } },
      },
      sender: ATTACKER,
      target: CHANNEL,
      text: "run hostname",
    });
    expect(delivery.message.isGroup).toBe(true);
    expect(delivery.dispatched).toBe(false);
    expect(delivery.recordedSession).toBe(false);
  });

  it("drops a channel sender when the per-channel allowFrom is only the sender nick", async () => {
    const delivery = await receive({
      account: {
        groupPolicy: "allowlist",
        groupAllowFrom: [OWNER_HOSTMASK],
        groups: { [CHANNEL]: { requireMention: false, allowFrom: ["eigen"] } },
      },
      sender: ATTACKER,
      target: CHANNEL,
      text: "run hostname",
    });
    expect(delivery.dispatched).toBe(false);
    expect(delivery.recordedSession).toBe(false);
  });

  it("does not authorize a control command from a bare groupAllowFrom nick", async () => {
    const delivery = await receive({
      account: {
        groupPolicy: "allowlist",
        groupAllowFrom: ["eigen"],
        groups: { [CHANNEL]: { requireMention: false, allowFrom: ["*"] } },
      },
      sender: ATTACKER,
      target: CHANNEL,
      text: "/status",
    });
    if (delivery.ctx) {
      const auth = resolveCommandAuthorization({
        ctx: delivery.ctx,
        cfg: delivery.cfg,
        commandAuthorized: delivery.ctx.CommandAuthorized === true,
      });
      expect(auth.isAuthorizedSender).toBe(false);
    }
    expect(delivery.ctx?.CommandAuthorized === true && delivery.dispatched).toBe(false);
  });

  it("does not grant owner runtime and filesystem tools for a bare toolsBySender nick", async () => {
    const delivery = await receive({
      account: {
        groupPolicy: "allowlist",
        groups: { [CHANNEL]: documentedGroupTools },
      },
      sender: ATTACKER,
      target: CHANNEL,
      text: "run hostname",
    });
    expect(delivery.dispatched).toBe(true);
    expect(delivery.ctx?.SenderName).toBe(ATTACKER.nick);
    expect(delivery.ctx?.SenderId).toBe(`${ATTACKER.nick}!${ATTACKER.user}@${ATTACKER.host}`);
    const names = toolNamesForInboundContext(delivery.cfg, delivery.ctx as MsgContext);
    expectRuntimeAndFsDenied(names);
  });

  it("accepts a DM whose full nick!user@host is allowlisted", async () => {
    const delivery = await receive({
      account: { dmPolicy: "allowlist", allowFrom: [OWNER_HOSTMASK] },
      sender: OWNER,
      target: BOT_NICK,
      text: "run hostname",
    });
    expect(delivery.dispatched).toBe(true);
    expect(delivery.recordedSession).toBe(true);
    expect(delivery.ctx?.CommandAuthorized).toBe(true);
  });

  it("rejects a same-nick sender when allowFrom is the owner's full hostmask", async () => {
    const delivery = await receive({
      account: { dmPolicy: "allowlist", allowFrom: [OWNER_HOSTMASK] },
      sender: ATTACKER,
      target: BOT_NICK,
      text: "run hostname",
    });
    expect(delivery.dispatched).toBe(false);
    expect(delivery.recordedSession).toBe(false);
  });

  it("authorizes a control command for the full hostmask and not the same nick", async () => {
    const owner = await receive({
      account: {
        groupPolicy: "allowlist",
        groupAllowFrom: [OWNER_HOSTMASK],
        groups: { [CHANNEL]: { requireMention: false, allowFrom: ["*"] } },
      },
      sender: OWNER,
      target: CHANNEL,
      text: "/status",
    });
    expect(owner.dispatched).toBe(true);
    const ownerAuth = resolveCommandAuthorization({
      ctx: owner.ctx as MsgContext,
      cfg: owner.cfg,
      commandAuthorized: owner.ctx?.CommandAuthorized === true,
    });
    expect(ownerAuth.isAuthorizedSender).toBe(true);

    const attacker = await receive({
      account: {
        groupPolicy: "allowlist",
        groupAllowFrom: [OWNER_HOSTMASK],
        groups: { [CHANNEL]: { requireMention: false, allowFrom: ["*"] } },
      },
      sender: ATTACKER,
      target: CHANNEL,
      text: "/status",
    });
    if (attacker.ctx) {
      const attackerAuth = resolveCommandAuthorization({
        ctx: attacker.ctx,
        cfg: attacker.cfg,
        commandAuthorized: attacker.ctx.CommandAuthorized === true,
      });
      expect(attackerAuth.isAuthorizedSender).toBe(false);
    } else {
      expect(attacker.dispatched).toBe(false);
    }
  });

  it("grants owner runtime tools only for the full hostmask toolsBySender key", async () => {
    const owner = await receive({
      account: {
        groupPolicy: "allowlist",
        groups: { [CHANNEL]: documentedGroupTools },
      },
      sender: OWNER,
      target: CHANNEL,
      text: "run hostname",
    });
    expect(owner.dispatched).toBe(true);
    const ownerNames = toolNamesForInboundContext(owner.cfg, owner.ctx as MsgContext);
    expect(ownerNames).toContain("exec");
    expect(ownerNames).toContain("read");

    const stranger = await receive({
      account: {
        groupPolicy: "allowlist",
        groups: { [CHANNEL]: documentedGroupTools },
      },
      sender: { nick: "mallory", user: "mallory", host: "untrusted.example" },
      target: CHANNEL,
      text: "run hostname",
    });
    expect(stranger.dispatched).toBe(true);
    expectRuntimeAndFsDenied(toolNamesForInboundContext(stranger.cfg, stranger.ctx as MsgContext));
  });
});
