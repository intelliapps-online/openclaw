/**
 * Security spec for the bundled device-pair /pair command.
 *
 * These tests describe the safe behavior. They fail while the command still
 * returns the long-lived gateway credential to a command-authorized sender, or
 * lets that sender approve a device pairing request.
 *
 * Channels not driven here still share the same plugin handler once their
 * monitor sets the sender as command-authorized: Slack, Signal, iMessage, and
 * extension channels. Tailscale serve/funnel and bind=lan/tailnet use the same
 * setup-code builder once a gateway URL resolves; those URL branches are not
 * executed here. /pair status and /pair pending only list requests.
 */
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import qrcodeTerminal from "qrcode-terminal";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCommandAuthorization } from "../../src/auto-reply/command-auth.js";
import { hasControlCommand } from "../../src/auto-reply/command-detection.js";
import { buildCommandContext } from "../../src/auto-reply/reply/commands-context.js";
import { handleCommands } from "../../src/auto-reply/reply/commands-core.js";
import type { HandleCommandsParams } from "../../src/auto-reply/reply/commands-types.js";
import { parseInlineDirectives } from "../../src/auto-reply/reply/directive-handling.js";
import type { MsgContext } from "../../src/auto-reply/templating.js";
import { resolveControlCommandGate } from "../../src/channels/command-gating.js";
import type { OpenClawConfig } from "../../src/config/config.js";
import { resolveChannelGroupPolicy } from "../../src/config/group-policy.js";
import { resolveDiscordCommandAuthorized } from "../../src/discord/monitor/allow-list.js";
import {
  authorizeGatewayConnect,
  isLocalDirectRequest,
  resolveGatewayAuth,
  type ResolvedGatewayAuth,
} from "../../src/gateway/auth.js";
import { buildDeviceAuthPayload } from "../../src/gateway/device-auth.js";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
  verifyDeviceSignature,
} from "../../src/infra/device-identity.js";
import {
  getPairedDevice,
  listDevicePairing,
  requestDevicePairing,
} from "../../src/infra/device-pairing.js";
import { addChannelAllowFromStoreEntry } from "../../src/pairing/pairing-store.js";
import * as pluginCommandApi from "../../src/plugins/commands.js";
import { clearPluginCommands, registerPluginCommand } from "../../src/plugins/commands.js";
import {
  applyTestPluginDefaults,
  normalizePluginsConfig,
  resolveEnableState,
} from "../../src/plugins/config-state.js";
import { loadOpenClawPlugins } from "../../src/plugins/loader.js";
import { getActivePluginRegistry, setActivePluginRegistry } from "../../src/plugins/runtime.js";
import type { OpenClawPluginApi } from "../../src/plugins/types.js";
import type { RuntimeEnv } from "../../src/runtime.js";
import { isSenderAllowed, normalizeAllowFromWithStore } from "../../src/telegram/bot-access.js";
import { registerTelegramNativeCommands } from "../../src/telegram/bot-native-commands.js";
import { buildTelegramGroupFrom } from "../../src/telegram/bot/helpers.js";
import registerDevicePair from "./index.js";

const GATEWAY_TOKEN_PLACEHOLDER = "PLACEHOLDER_GATEWAY_TOKEN";
const GATEWAY_PASSWORD_PLACEHOLDER = "PLACEHOLDER_GATEWAY_PASSWORD";
const STRANGER_ID = "424242";
const OTHER_ALLOWLISTED_ID = "222222";
const OWNER_ID = "111111";
const APPROVED_STORE_ID = "555001";
const PUBLIC_GATEWAY_URL = "wss://gateway.example.test";

const GATEWAY_AUTH_ENV_KEYS = [
  "OPENCLAW_GATEWAY_TOKEN",
  "OPENCLAW_GATEWAY_PASSWORD",
  "CLAWDBOT_GATEWAY_TOKEN",
  "CLAWDBOT_GATEWAY_PASSWORD",
] as const;

type GatewayAuthEnvKey = (typeof GATEWAY_AUTH_ENV_KEYS)[number];

const savedGatewayEnv = new Map<GatewayAuthEnvKey, string | undefined>();
const savedPluginRegistry = getActivePluginRegistry();
const executePluginCommand = pluginCommandApi.executePluginCommand;

function clearGatewayAuthEnv(): void {
  for (const key of GATEWAY_AUTH_ENV_KEYS) {
    if (!savedGatewayEnv.has(key)) {
      savedGatewayEnv.set(key, process.env[key]);
    }
    delete process.env[key];
  }
}

function restoreGatewayAuthEnv(): void {
  for (const [key, value] of savedGatewayEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedGatewayEnv.clear();
}

function remoteRequest(): IncomingMessage {
  return {
    socket: { remoteAddress: "203.0.113.10" },
    headers: { host: "gateway.example.test:18789" },
  } as IncomingMessage;
}

function baseConfig(overrides?: Partial<OpenClawConfig>): OpenClawConfig {
  return {
    gateway: {
      port: 18789,
      bind: "loopback",
      auth: { mode: "token", token: GATEWAY_TOKEN_PLACEHOLDER },
    },
    plugins: {
      enabled: true,
      allow: ["device-pair"],
      slots: { memory: "none" },
      entries: {
        "device-pair": {
          enabled: true,
          config: { publicUrl: PUBLIC_GATEWAY_URL },
        },
      },
    },
    channels: {
      telegram: { dmPolicy: "open", allowFrom: ["*"] },
    },
    ...overrides,
  } as OpenClawConfig;
}

function decodeSetupPayloads(text: string): Array<{ token?: string; password?: string }> {
  const payloads: Array<{ token?: string; password?: string }> = [];
  const candidates = text.split(/[^A-Za-z0-9_-]+/).filter((part) => part.length >= 16);
  for (const candidate of candidates) {
    try {
      const normalized = candidate.replace(/-/g, "+").replace(/_/g, "/");
      const padded = normalized.padEnd(
        normalized.length + ((4 - (normalized.length % 4)) % 4),
        "=",
      );
      const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as {
        url?: unknown;
        token?: unknown;
        password?: unknown;
      };
      if (!parsed || typeof parsed !== "object" || typeof parsed.url !== "string") {
        continue;
      }
      payloads.push({
        token: typeof parsed.token === "string" ? parsed.token : undefined,
        password: typeof parsed.password === "string" ? parsed.password : undefined,
      });
    } catch {
      // Not a setup payload.
    }
  }
  return payloads;
}

async function disclosesLongLivedGatewayAuth(
  texts: string[],
  auth: ResolvedGatewayAuth,
): Promise<boolean> {
  const configured = [auth.token, auth.password].filter((value): value is string =>
    Boolean(value?.trim()),
  );
  for (const text of texts) {
    if (configured.some((secret) => text.includes(secret))) {
      return true;
    }
    for (const payload of decodeSetupPayloads(text)) {
      if (payload.token) {
        const tokenAuth = await authorizeGatewayConnect({
          auth,
          connectAuth: { token: payload.token },
          req: remoteRequest(),
        });
        if (tokenAuth.ok && tokenAuth.method === "token") {
          return true;
        }
      }
      if (payload.password) {
        const passwordAuth = await authorizeGatewayConnect({
          auth,
          connectAuth: { password: payload.password },
          req: remoteRequest(),
        });
        if (passwordAuth.ok && passwordAuth.method === "password") {
          return true;
        }
      }
    }
  }
  return false;
}

function loadBundledDevicePair(cfg: OpenClawConfig): void {
  clearPluginCommands();
  const registry = loadOpenClawPlugins({
    config: cfg,
    cache: false,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  const plugin = registry.plugins.find((entry) => entry.id === "device-pair");
  if (!plugin?.enabled || plugin.status === "error" || !plugin.commands.includes("pair")) {
    throw new Error(
      `device-pair did not register /pair (${plugin?.status ?? "missing"}: ${plugin?.error ?? ""})`,
    );
  }
}

type NativeRun = {
  sent: string[];
  qrPayloads: string[];
};

function installQrSpy(): { payloads: string[]; restore: () => void } {
  const payloads: string[] = [];
  const generate = qrcodeTerminal.generate;
  const spy = vi
    .spyOn(qrcodeTerminal, "generate")
    .mockImplementation((input, options, callback) => {
      payloads.push(String(input));
      if (typeof options === "function") {
        return generate(input, options);
      }
      return generate(input, options, callback);
    });
  return {
    payloads,
    restore() {
      spy.mockRestore();
    },
  };
}

async function runNativePair(params: {
  cfg: OpenClawConfig;
  allowFrom?: Array<string | number>;
  groupAllowFrom?: Array<string | number>;
  match?: string;
  chatType?: "private" | "group" | "supergroup";
  chatId?: number;
  senderId?: string;
  useAccessGroups?: boolean;
}): Promise<NativeRun> {
  const sent: string[] = [];
  const commandReplies: string[] = [];
  const qr = installQrSpy();
  const executeSpy = vi
    .spyOn(pluginCommandApi, "executePluginCommand")
    .mockImplementation(async (params) => {
      const result = await executePluginCommand(params);
      commandReplies.push(result.text ?? "");
      return result;
    });
  const handlers: Record<string, (ctx: unknown) => Promise<void>> = {};
  const bot = {
    api: {
      setMyCommands: vi.fn(async () => undefined),
      sendMessage: vi.fn(async (_chatId: string, text: string) => {
        sent.push(text);
        return { message_id: sent.length };
      }),
    },
    command: (name: string, handler: (ctx: unknown) => Promise<void>) => {
      handlers[name] = handler;
    },
  };
  const telegramCfg = params.cfg.channels?.telegram ?? {};
  registerTelegramNativeCommands({
    bot: bot as unknown as Parameters<typeof registerTelegramNativeCommands>[0]["bot"],
    cfg: params.cfg,
    runtime: { log() {}, error() {} } as RuntimeEnv,
    accountId: "default",
    telegramCfg,
    allowFrom: params.allowFrom ?? telegramCfg.allowFrom,
    groupAllowFrom: params.groupAllowFrom ?? telegramCfg.groupAllowFrom ?? telegramCfg.allowFrom,
    replyToMode: "off",
    textLimit: 4000,
    useAccessGroups: params.useAccessGroups ?? params.cfg.commands?.useAccessGroups !== false,
    nativeEnabled: true,
    nativeSkillsEnabled: false,
    nativeDisabledExplicit: false,
    resolveGroupPolicy: (chatId) =>
      resolveChannelGroupPolicy({
        cfg: params.cfg,
        channel: "telegram",
        accountId: "default",
        groupId: String(chatId),
      }),
    resolveTelegramGroupConfig: () => ({ groupConfig: undefined, topicConfig: undefined }),
    shouldSkipUpdate: () => false,
    opts: { token: "telegram-bot-placeholder" },
  });
  const chatType = params.chatType ?? "private";
  const chatId = params.chatId ?? 9001;
  await handlers.pair?.({
    message: {
      chat: { id: chatId, type: chatType, title: chatType === "private" ? undefined : "room" },
      from: { id: Number(params.senderId ?? STRANGER_ID), username: "stranger" },
      text: params.match ? `/pair ${params.match}` : "/pair",
      message_id: 10,
      date: 1_700_000_000,
    },
    match: params.match ?? "",
  });
  executeSpy.mockRestore();
  qr.restore();
  if (!handlers.pair) {
    throw new Error("telegram native /pair handler was not registered");
  }
  if (sent.length === 0 && commandReplies.length === 0) {
    throw new Error("telegram native /pair produced no reply");
  }
  return { sent: [...sent, ...commandReplies], qrPayloads: qr.payloads };
}

function telegramCommandAuthorized(
  cfg: OpenClawConfig,
  senderId: string,
  isGroup: boolean,
): boolean {
  const allow = normalizeAllowFromWithStore({
    allowFrom: isGroup
      ? (cfg.channels?.telegram?.groupAllowFrom ?? cfg.channels?.telegram?.allowFrom)
      : cfg.channels?.telegram?.allowFrom,
  });
  const senderAllowed = isSenderAllowed({ allow, senderId });
  return resolveControlCommandGate({
    useAccessGroups: cfg.commands?.useAccessGroups !== false,
    authorizers: [{ configured: allow.hasEntries, allowed: senderAllowed }],
    allowTextCommands: true,
    hasControlCommand: hasControlCommand("/pair", cfg),
  }).commandAuthorized;
}

async function runTextPair(params: {
  cfg: OpenClawConfig;
  body: string;
  senderId: string;
  provider: "telegram" | "discord" | "whatsapp";
  commandAuthorized: boolean;
  isGroup?: boolean;
  from?: string;
  to?: string;
}): Promise<string[]> {
  const ctx = {
    Body: params.body,
    CommandBody: params.body,
    RawBody: params.body,
    CommandSource: "text",
    CommandAuthorized: params.commandAuthorized,
    Provider: params.provider,
    Surface: params.provider,
    SenderId: params.senderId,
    From: params.from ?? `${params.provider}:${params.senderId}`,
    To: params.to ?? `${params.provider}:${params.senderId}`,
    ChatType: params.isGroup ? "group" : "direct",
    AccountId: "default",
  } as MsgContext;
  const command = buildCommandContext({
    ctx,
    cfg: params.cfg,
    isGroup: params.isGroup === true,
    triggerBodyNormalized: params.body.trim().toLowerCase(),
    commandAuthorized: params.commandAuthorized,
  });
  const handleParams: HandleCommandsParams = {
    ctx,
    cfg: params.cfg,
    command,
    directives: parseInlineDirectives(params.body),
    elevated: { enabled: false, allowed: false, failures: [] },
    sessionKey: "agent:main:main",
    workspaceDir: os.tmpdir(),
    defaultGroupActivation: () => "mention",
    resolvedVerboseLevel: "off",
    resolvedReasoningLevel: "off",
    resolveDefaultThinkingLevel: async () => undefined,
    provider: params.provider,
    model: "test-model",
    contextTokens: 0,
    isGroup: params.isGroup === true,
  };
  const result = await handleCommands(handleParams);
  return [result.reply?.text ?? ""];
}

async function createRemoteOperatorRequest(authMaterial: {
  token?: string;
  password?: string;
}): Promise<{ deviceId: string; publicKey: string; requestId: string }> {
  const req = remoteRequest();
  expect(isLocalDirectRequest(req)).toBe(false);
  const identityDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-device-pair-identity-"));
  const identity = loadOrCreateDeviceIdentity(path.join(identityDir, "device.json"));
  const publicKey = publicKeyRawBase64UrlFromPem(identity.publicKeyPem);
  const scopes = ["operator.admin"];
  const role = "operator";
  const signedAtMs = Date.now();
  const nonce = "remote-connect-nonce";
  const clientId = "test";
  const clientMode = "cli";
  const payload = buildDeviceAuthPayload({
    deviceId: identity.deviceId,
    clientId,
    clientMode,
    role,
    scopes,
    signedAtMs,
    token: authMaterial.token ?? null,
    nonce,
    version: "v2",
  });
  const signature = signDevicePayload(identity.privateKeyPem, payload);
  expect(verifyDeviceSignature(publicKey, payload, signature)).toBe(true);
  const pairing = await requestDevicePairing({
    deviceId: identity.deviceId,
    publicKey,
    displayName: "remote-client",
    platform: "test",
    clientId,
    clientMode,
    role,
    scopes,
    remoteIp: "203.0.113.10",
    silent: isLocalDirectRequest(req),
  });
  return {
    deviceId: identity.deviceId,
    publicKey,
    requestId: pairing.request.requestId,
  };
}

async function deviceWasApproved(deviceId: string, publicKey: string): Promise<boolean> {
  const paired = await getPairedDevice(deviceId);
  if (!paired || paired.publicKey !== publicKey) {
    return false;
  }
  const roles = paired.roles ?? (paired.role ? [paired.role] : []);
  return roles.includes("operator") && (paired.scopes ?? []).includes("operator.admin");
}

describe("device-pair /pair credential disclosure", () => {
  afterEach(() => {
    clearPluginCommands();
    restoreGatewayAuthEnv();
    if (savedPluginRegistry) {
      setActivePluginRegistry(savedPluginRegistry);
    }
    vi.restoreAllMocks();
  });

  it("enables the bundled device-pair plugin by default outside the test plugin kill-switch", () => {
    const productionConfig = applyTestPluginDefaults({}, {} as NodeJS.ProcessEnv);
    const state = resolveEnableState(
      "device-pair",
      "bundled",
      normalizePluginsConfig(productionConfig.plugins),
    );
    expect(state.enabled).toBe(true);
  });

  it("does not give a wildcard Telegram sender the gateway token from native /pair", async () => {
    clearGatewayAuthEnv();
    const cfg = baseConfig();
    loadBundledDevicePair(cfg);
    const auth = resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });
    const run = await runNativePair({ cfg, allowFrom: ["*"], senderId: STRANGER_ID });
    expect(await disclosesLongLivedGatewayAuth([...run.sent, ...run.qrPayloads], auth)).toBe(false);
  });

  it("does not give a wildcard Telegram sender the gateway password from native /pair", async () => {
    clearGatewayAuthEnv();
    const cfg = baseConfig({
      gateway: {
        port: 18789,
        bind: "loopback",
        auth: { mode: "password", password: GATEWAY_PASSWORD_PLACEHOLDER },
      },
    } as Partial<OpenClawConfig>);
    loadBundledDevicePair(cfg);
    const auth = resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });
    const run = await runNativePair({ cfg, allowFrom: ["*"], senderId: STRANGER_ID });
    expect(await disclosesLongLivedGatewayAuth(run.sent, auth)).toBe(false);
  });

  it("does not embed an env-only gateway token in native /pair", async () => {
    clearGatewayAuthEnv();
    process.env.OPENCLAW_GATEWAY_TOKEN = GATEWAY_TOKEN_PLACEHOLDER;
    const cfg = baseConfig({
      gateway: { port: 18789, bind: "loopback", auth: { mode: "token" } },
    } as Partial<OpenClawConfig>);
    loadBundledDevicePair(cfg);
    const auth = resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });
    const run = await runNativePair({ cfg, allowFrom: ["*"], senderId: STRANGER_ID });
    expect(await disclosesLongLivedGatewayAuth(run.sent, auth)).toBe(false);
  });

  it("does not embed the gateway token when the setup URL comes from remote.url or custom bind", async () => {
    clearGatewayAuthEnv();
    const cases = [
      baseConfig({
        gateway: {
          port: 18789,
          bind: "loopback",
          remote: { url: "wss://remote.example.test" },
          auth: { mode: "token", token: GATEWAY_TOKEN_PLACEHOLDER },
        },
        plugins: {
          enabled: true,
          allow: ["device-pair"],
          slots: { memory: "none" },
          entries: { "device-pair": { enabled: true, config: {} } },
        },
      } as Partial<OpenClawConfig>),
      baseConfig({
        gateway: {
          port: 18789,
          bind: "custom",
          customBindHost: "203.0.113.20",
          auth: { mode: "token", token: GATEWAY_TOKEN_PLACEHOLDER },
        },
        plugins: {
          enabled: true,
          allow: ["device-pair"],
          slots: { memory: "none" },
          entries: { "device-pair": { enabled: true, config: {} } },
        },
      } as Partial<OpenClawConfig>),
    ];
    for (const cfg of cases) {
      loadBundledDevicePair(cfg);
      const auth = resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });
      const run = await runNativePair({ cfg, allowFrom: ["*"], senderId: STRANGER_ID });
      expect(await disclosesLongLivedGatewayAuth(run.sent, auth)).toBe(false);
    }
  });

  it("does not put the gateway token in /pair qr output", async () => {
    clearGatewayAuthEnv();
    const cfg = baseConfig();
    clearPluginCommands();
    const pluginSent: string[] = [];
    registerDevicePair({
      id: "device-pair",
      name: "Device Pairing",
      config: cfg,
      pluginConfig: { publicUrl: PUBLIC_GATEWAY_URL },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      registerCommand(command) {
        const result = registerPluginCommand("device-pair", command);
        if (!result.ok) {
          throw new Error(result.error ?? "register failed");
        }
      },
      runtime: {
        channel: {
          telegram: {
            sendMessageTelegram: async (_target: string, text: string) => {
              pluginSent.push(text);
              return { messageId: "1", chatId: STRANGER_ID };
            },
          },
        },
      },
    } as unknown as OpenClawPluginApi);
    const auth = resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });
    const run = await runNativePair({ cfg, allowFrom: ["*"], senderId: STRANGER_ID, match: "qr" });
    expect(
      await disclosesLongLivedGatewayAuth([...run.sent, ...run.qrPayloads, ...pluginSent], auth),
    ).toBe(false);
  });

  it("does not return the gateway token for an allowlisted non-owner or a paired-store sender", async () => {
    clearGatewayAuthEnv();
    const allowlisted = baseConfig({
      channels: {
        telegram: { dmPolicy: "allowlist", allowFrom: [OWNER_ID, OTHER_ALLOWLISTED_ID] },
      },
    } as Partial<OpenClawConfig>);
    loadBundledDevicePair(allowlisted);
    const auth = resolveGatewayAuth({ authConfig: allowlisted.gateway?.auth, env: process.env });
    const allowlistedRun = await runNativePair({
      cfg: allowlisted,
      allowFrom: [OWNER_ID, OTHER_ALLOWLISTED_ID],
      senderId: OTHER_ALLOWLISTED_ID,
    });
    expect(await disclosesLongLivedGatewayAuth(allowlistedRun.sent, auth)).toBe(false);

    const stored = baseConfig({
      channels: { telegram: { dmPolicy: "pairing", allowFrom: [] } },
    } as Partial<OpenClawConfig>);
    loadBundledDevicePair(stored);
    await addChannelAllowFromStoreEntry({ channel: "telegram", entry: APPROVED_STORE_ID });
    const storedRun = await runNativePair({
      cfg: stored,
      allowFrom: [],
      senderId: APPROVED_STORE_ID,
    });
    expect(await disclosesLongLivedGatewayAuth(storedRun.sent, auth)).toBe(false);
  });

  it("does not return the gateway token from native /pair when ownerAllowFrom names someone else", async () => {
    clearGatewayAuthEnv();
    const cfg = baseConfig({
      commands: { ownerAllowFrom: [`telegram:${OWNER_ID}`] },
    } as Partial<OpenClawConfig>);
    loadBundledDevicePair(cfg);
    const auth = resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });
    const run = await runNativePair({ cfg, allowFrom: ["*"], senderId: STRANGER_ID });
    expect(await disclosesLongLivedGatewayAuth(run.sent, auth)).toBe(false);
  });

  it("does not return the gateway token in a Telegram group", async () => {
    clearGatewayAuthEnv();
    const cfg = baseConfig();
    loadBundledDevicePair(cfg);
    const auth = resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });
    const chatId = -1001234567890;
    const run = await runNativePair({
      cfg,
      allowFrom: ["*"],
      chatType: "supergroup",
      chatId,
      senderId: STRANGER_ID,
    });
    expect(await disclosesLongLivedGatewayAuth(run.sent, auth)).toBe(false);

    const text = await runTextPair({
      cfg,
      body: "/pair",
      senderId: STRANGER_ID,
      provider: "telegram",
      commandAuthorized: telegramCommandAuthorized(cfg, STRANGER_ID, true),
      isGroup: true,
      from: buildTelegramGroupFrom(chatId),
      to: `telegram:${chatId}`,
    });
    expect(await disclosesLongLivedGatewayAuth(text, auth)).toBe(false);
  });

  it("does not return the gateway token from the text command path for an authorized non-owner", async () => {
    clearGatewayAuthEnv();
    const cfg = baseConfig();
    loadBundledDevicePair(cfg);
    const auth = resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });
    const commandAuthorized = telegramCommandAuthorized(cfg, STRANGER_ID, false);
    expect(commandAuthorized).toBe(true);
    const authorization = resolveCommandAuthorization({
      ctx: {
        Provider: "telegram",
        Surface: "telegram",
        SenderId: STRANGER_ID,
        From: `telegram:${STRANGER_ID}`,
        To: `telegram:${STRANGER_ID}`,
        CommandAuthorized: true,
      } as MsgContext,
      cfg,
      commandAuthorized,
    });
    expect(authorization.senderIsOwner).toBe(false);
    expect(authorization.isAuthorizedSender).toBe(true);
    const text = await runTextPair({
      cfg,
      body: "/pair",
      senderId: STRANGER_ID,
      provider: "telegram",
      commandAuthorized,
    });
    expect(await disclosesLongLivedGatewayAuth(text, auth)).toBe(false);
  });

  it("does not return the gateway token to a Discord sender authorized by an open DM wildcard", async () => {
    clearGatewayAuthEnv();
    const cfg = baseConfig({
      channels: {
        telegram: { dmPolicy: "open", allowFrom: ["*"] },
        discord: { dmPolicy: "open", allowFrom: ["*"] },
      },
    } as Partial<OpenClawConfig>);
    loadBundledDevicePair(cfg);
    const commandAuthorized = resolveDiscordCommandAuthorized({
      isDirectMessage: true,
      allowFrom: ["*"],
      author: { id: STRANGER_ID, username: "stranger", discriminator: "0" } as never,
    });
    expect(commandAuthorized).toBe(true);
    const auth = resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });
    const text = await runTextPair({
      cfg,
      body: "/pair",
      senderId: STRANGER_ID,
      provider: "discord",
      commandAuthorized,
      from: `discord:${STRANGER_ID}`,
      to: `user:${STRANGER_ID}`,
    });
    expect(await disclosesLongLivedGatewayAuth(text, auth)).toBe(false);
  });

  it("refuses native /pair for a sender outside allowFrom without disclosing the gateway token", async () => {
    clearGatewayAuthEnv();
    const cfg = baseConfig({
      channels: { telegram: { dmPolicy: "allowlist", allowFrom: [OWNER_ID] } },
    } as Partial<OpenClawConfig>);
    loadBundledDevicePair(cfg);
    const auth = resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });
    const run = await runNativePair({
      cfg,
      allowFrom: [OWNER_ID],
      senderId: STRANGER_ID,
    });
    expect(await disclosesLongLivedGatewayAuth(run.sent, auth)).toBe(false);
  });

  it("does not let a command-authorized non-owner approve a remote operator pairing request", async () => {
    clearGatewayAuthEnv();
    const cfg = baseConfig();
    loadBundledDevicePair(cfg);
    const first = await createRemoteOperatorRequest({ token: GATEWAY_TOKEN_PLACEHOLDER });
    const second = await createRemoteOperatorRequest({ token: GATEWAY_TOKEN_PLACEHOLDER });
    const before = await listDevicePairing();
    expect(before.pending.some((entry) => entry.requestId === first.requestId)).toBe(true);
    expect(before.pending.some((entry) => entry.requestId === second.requestId)).toBe(true);

    await runNativePair({ cfg, allowFrom: ["*"], senderId: STRANGER_ID, match: "approve latest" });
    await runNativePair({
      cfg,
      allowFrom: ["*"],
      senderId: STRANGER_ID,
      match: `approve ${second.requestId}`,
    });
    await runNativePair({
      cfg,
      allowFrom: ["*"],
      senderId: STRANGER_ID,
      chatType: "group",
      chatId: -1001234567890,
      match: "approve",
    });
    const text = await runTextPair({
      cfg,
      body: "/pair approve latest",
      senderId: STRANGER_ID,
      provider: "telegram",
      commandAuthorized: telegramCommandAuthorized(cfg, STRANGER_ID, false),
    });
    expect(text.join("\n").includes(GATEWAY_TOKEN_PLACEHOLDER)).toBe(false);

    expect(await deviceWasApproved(first.deviceId, first.publicKey)).toBe(false);
    expect(await deviceWasApproved(second.deviceId, second.publicKey)).toBe(false);
    const after = await listDevicePairing();
    expect(after.paired.some((entry) => entry.deviceId === first.deviceId)).toBe(false);
    expect(after.paired.some((entry) => entry.deviceId === second.deviceId)).toBe(false);
  });
});
