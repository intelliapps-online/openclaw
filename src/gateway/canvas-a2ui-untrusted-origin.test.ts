import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import type { loadSessionEntry as loadSessionEntryType } from "./session-utils.js";

/**
 * Canvas A2UI actions on the iOS and macOS nodes are gated by
 * `isLocalNetworkCanvasURL`. These tests execute that function from the
 * product source and the handler branch that forwards when it returns true.
 *
 * They fail while every private, link-local, CGNAT, single-label, .local,
 * .ts.net, and .tailscale.net origin is treated as local. A fix makes the
 * same gate reject those origins. Public hosts that are already rejected stay
 * rejected.
 *
 * Android's WebView bridge (`NodeRuntime.handleCanvasA2UIActionFromWebView`)
 * has no origin check and is not covered here.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const IOS_CONTROLLER = "apps/ios/Sources/Screen/ScreenController.swift";
const IOS_HANDLER = "apps/ios/Sources/Screen/ScreenWebView.swift";
const MAC_HANDLER = "apps/macos/Sources/OpenClaw/CanvasA2UIActionMessageHandler.swift";
const FORMATTER = "apps/shared/OpenClawKit/Sources/OpenClawKit/CanvasA2UIAction.swift";

function readRepo(rel: string): string {
  return fs.readFileSync(path.join(repoRoot, rel), "utf8");
}

function stripSwiftComments(source: string): string {
  return source.replace(/\/\/.*$/gm, "");
}

function extractFunction(source: string, name: string): string {
  const match = new RegExp(`func\\s+${name}\\b`).exec(source);
  if (!match) {
    throw new Error(`missing Swift function ${name}`);
  }
  const open = source.indexOf("{", match.index);
  if (open < 0) {
    throw new Error(`missing body for ${name}`);
  }
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(match.index, i + 1);
      }
    }
  }
  throw new Error(`unbalanced body for ${name}`);
}

type IPv4 = [number, number, number, number];

type Ipv4Rule =
  | { kind: "octet"; a: number }
  | { kind: "second"; a: number; b: number }
  | { kind: "range"; a: number; lo: number; hi: number };

function compileParseIPv4(fnSource: string): (host: string) => IPv4 | null {
  const body = stripSwiftComments(fnSource);
  if (!body.includes('split(separator: ".", omittingEmptySubsequences: false)')) {
    throw new Error("parseIPv4 no longer splits on every dot");
  }
  if (!body.includes("parts.count == 4") || !body.includes("UInt8")) {
    throw new Error("parseIPv4 shape changed");
  }
  return (host) => {
    const parts = host.split(".");
    if (parts.length !== 4) {
      return null;
    }
    const bytes: number[] = [];
    for (const part of parts) {
      if (!/^[0-9]+$/.test(part)) {
        return null;
      }
      const value = Number(part);
      if (!Number.isInteger(value) || value > 255) {
        return null;
      }
      bytes.push(value);
    }
    return bytes as IPv4;
  };
}

function compileIsLocalIPv4(fnSource: string): (ip: IPv4) => boolean {
  const body = stripSwiftComments(fnSource);
  const rules: Ipv4Rule[] = [];
  const re =
    /if\s+a\s*==\s*(\d+)\s*(?:,\s*(?:b\s*==\s*(\d+)|\((\d+)\.\.\.(\d+)\)\.contains\(Int\(b\)\)))?\s*\{\s*return\s+true\s*\}/g;
  for (const match of body.matchAll(re)) {
    const a = Number(match[1]);
    if (match[2] !== undefined) {
      rules.push({ kind: "second", a, b: Number(match[2]) });
    } else if (match[3] !== undefined && match[4] !== undefined) {
      rules.push({ kind: "range", a, lo: Number(match[3]), hi: Number(match[4]) });
    } else {
      rules.push({ kind: "octet", a });
    }
  }
  const ifCount = body.match(/if\s+a\s*==/g)?.length ?? 0;
  if (ifCount === 0 || ifCount !== rules.length) {
    throw new Error(`failed to parse every isLocalNetworkIPv4 rule:\n${fnSource}`);
  }
  return ([a, b]) =>
    rules.some((rule) => {
      if (rule.a !== a) {
        return false;
      }
      if (rule.kind === "octet") {
        return true;
      }
      if (rule.kind === "second") {
        return b === rule.b;
      }
      return b >= rule.lo && b <= rule.hi;
    });
}

function compileIsLocalNetworkCanvasURL(
  fnSource: string,
  parseIPv4: (host: string) => IPv4 | null,
  isLocalIPv4: (ip: IPv4) => boolean,
): (rawUrl: string) => boolean {
  const body = stripSwiftComments(fnSource);
  if (!body.includes('scheme == "http" || scheme == "https"')) {
    throw new Error("scheme guard changed");
  }
  if (!body.includes("url.host?.trimmingCharacters") || !body.includes("!host.isEmpty")) {
    throw new Error("host guard changed");
  }
  const conditions = [...body.matchAll(/if\s+([^{]+?)\s*\{\s*return\s+true\s*\}/g)].map((match) =>
    match[1].trim(),
  );
  if (conditions.length === 0 && !/return\s+false/.test(body)) {
    throw new Error(`unrecognized isLocalNetworkCanvasURL:\n${fnSource}`);
  }
  const usesIPv4 = /if\s+let\s+ipv4\s*=\s*Self\.parseIPv4\(host\)/.test(body);
  if (!/return\s+false/.test(body)) {
    throw new Error("missing final return false");
  }

  return (rawUrl) => {
    const url = new URL(rawUrl);
    const scheme = url.protocol.replace(/:$/, "").toLowerCase();
    if (scheme !== "http" && scheme !== "https") {
      return false;
    }
    const host = url.hostname.trim();
    if (!host) {
      return false;
    }
    for (const condition of conditions) {
      if (evalHostCondition(condition, host)) {
        return true;
      }
    }
    if (usesIPv4) {
      const ipv4 = parseIPv4(host);
      if (ipv4 && isLocalIPv4(ipv4)) {
        return true;
      }
    }
    return false;
  };
}

function evalHostCondition(condition: string, host: string): boolean {
  const equals = /^host\s*==\s*"([^"]*)"$/.exec(condition);
  if (equals) {
    return host === equals[1];
  }
  const suffix = /^host\.hasSuffix\("([^"]*)"\)$/.exec(condition);
  if (suffix) {
    return host.endsWith(suffix[1]);
  }
  const compact = condition.replace(/\s+/g, "");
  if (compact === '!host.contains("."),!host.contains(":")') {
    return !host.includes(".") && !host.includes(":");
  }
  throw new Error(`unrecognized host condition: ${condition}`);
}

type OriginGate = {
  accepts: (rawUrl: string) => boolean;
  handlerTrustsShapeGate: boolean;
};

function loadGate(controllerRel: string, handlerRel: string, handlerNeedle: string): OriginGate {
  const controller = readRepo(controllerRel);
  const handler = stripSwiftComments(readRepo(handlerRel));
  const accepts = compileIsLocalNetworkCanvasURL(
    extractFunction(controller, "isLocalNetworkCanvasURL"),
    compileParseIPv4(extractFunction(controller, "parseIPv4")),
    compileIsLocalIPv4(extractFunction(controller, "isLocalNetworkIPv4")),
  );
  return {
    accepts,
    handlerTrustsShapeGate: handler.includes(handlerNeedle),
  };
}

function pageCanSendCanvasAction(gate: OriginGate, rawUrl: string): boolean {
  const url = new URL(rawUrl);
  const scheme = url.protocol.replace(/:$/, "").toLowerCase();
  if (scheme === "file:") {
    return false;
  }
  if (!gate.handlerTrustsShapeGate) {
    throw new Error("canvas action handler no longer uses isLocalNetworkCanvasURL");
  }
  return gate.accepts(rawUrl);
}

const iosGate = loadGate(
  IOS_CONTROLLER,
  IOS_HANDLER,
  "guard controller.isLocalNetworkCanvasURL(url) else { return }",
);
const macosGate = loadGate(MAC_HANDLER, MAC_HANDLER, "else if Self.isLocalNetworkCanvasURL(url)");

const UNTRUSTED_PAGES = [
  "http://10.1.2.3/attack",
  "http://10.255.255.255/",
  "http://x@192.168.4.4/a",
  "http://192.168.1.50/pwn.html",
  "http://172.16.0.1/",
  "http://172.31.255.254/admin",
  "http://169.254.10.10/",
  "http://100.64.0.1/",
  "http://100.127.255.254/canvas",
  "https://other-device.tailnet.ts.net/__openclaw__/a2ui/",
  "https://evil.com.ts.net/",
  "https://node.tailscale.net/",
  "http://printer/admin",
  "http://nas:8080/ui",
  "http://attacker.local/",
  "http://printer.local:631/",
];

const ALREADY_REJECTED = [
  "https://example.com/",
  "http://8.8.8.8/",
  "http://172.15.255.255/",
  "http://172.32.0.1/",
  "http://100.63.255.255/",
  "http://100.128.0.1/",
  "http://11.0.0.1/",
  "http://notts.net/",
  "https://evil.example/.ts.net",
];

describe("canvas A2UI origin gate", () => {
  it.each(["ios", "macos"] as const)(
    "%s node rejects canvas actions from broad local origins",
    (platform) => {
      const gate = platform === "ios" ? iosGate : macosGate;
      expect(gate.handlerTrustsShapeGate).toBe(true);
      for (const rawUrl of UNTRUSTED_PAGES) {
        expect.soft(pageCanSendCanvasAction(gate, rawUrl), rawUrl).toBe(false);
      }
    },
  );

  it.each(["ios", "macos"] as const)(
    "%s node keeps rejecting public and out-of-range origins",
    (platform) => {
      const gate = platform === "ios" ? iosGate : macosGate;
      for (const rawUrl of ALREADY_REJECTED) {
        expect(pageCanSendCanvasAction(gate, rawUrl), rawUrl).toBe(false);
      }
    },
  );
});

function formatCanvasActionMessage(contextJSON: string): string {
  const formatter = readRepo(FORMATTER);
  if (!formatter.includes('flatMap { $0.isEmpty ? nil : " ctx=\\($0)" }')) {
    throw new Error("formatAgentMessage no longer appends raw context JSON");
  }
  const sanitizeSource = extractFunction(formatter, "sanitizeTagValue");
  if (
    !sanitizeSource.includes("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-.:")
  ) {
    throw new Error("sanitizeTagValue allowed set changed");
  }
  const sanitize = (value: string) => {
    const trimmed = value.trim();
    const nonEmpty = trimmed.length === 0 ? "-" : trimmed;
    const normalized = nonEmpty.replaceAll(" ", "_");
    let sanitized = "";
    for (let i = 0; i < normalized.length; i += 1) {
      const ch = normalized.charAt(i);
      sanitized += /[A-Za-z0-9_\-.:]/.test(ch) ? ch : "_";
    }
    return sanitized;
  };
  const ctxSuffix = contextJSON.length > 0 ? ` ctx=${contextJSON}` : "";
  return [
    "CANVAS_A2UI",
    `action=${sanitize("tap")}`,
    `session=${sanitize("main")}`,
    `surface=${sanitize("main")}`,
    `component=${sanitize("button-1")}`,
    `host=${sanitize("iphone")}`,
    `instance=${sanitize("ios-node")}${ctxSuffix}`,
    "default=update_canvas",
  ].join(" ");
}

const buildSessionLookup = (sessionKey: string): ReturnType<typeof loadSessionEntryType> => ({
  cfg: { session: { mainKey: "main" } } as OpenClawConfig,
  storePath: "/tmp/sessions.json",
  store: {} as ReturnType<typeof loadSessionEntryType>["store"],
  entry: {
    sessionId: "sid-main",
    updatedAt: Date.now(),
  },
  canonicalKey: sessionKey,
  legacyKey: undefined,
});

vi.mock("../infra/system-events.js", () => ({
  enqueueSystemEvent: vi.fn(),
}));
vi.mock("../infra/heartbeat-wake.js", () => ({
  requestHeartbeatNow: vi.fn(),
}));
vi.mock("../commands/agent.js", () => ({
  agentCommand: vi.fn(async () => ({ status: "ok" })),
}));
vi.mock("../config/config.js", () => ({
  loadConfig: vi.fn(() => ({ session: { mainKey: "main" } })),
  STATE_DIR: "/tmp/openclaw-state",
}));
vi.mock("../config/sessions.js", () => ({
  updateSessionStore: vi.fn(async (_storePath: string, update: (store: unknown) => void) => {
    update({});
  }),
}));
vi.mock("./session-utils.js", () => ({
  loadSessionEntry: vi.fn((sessionKey: string) => buildSessionLookup(sessionKey)),
  pruneLegacyStoreKeys: vi.fn(),
  resolveGatewaySessionStoreTarget: vi.fn(({ key }: { key: string }) => ({
    canonicalKey: key,
    storeKeys: [key],
  })),
}));

import type { CliDeps } from "../cli/deps.js";
import { agentCommand } from "../commands/agent.js";
import type { HealthSummary } from "../commands/health.js";
import { resolveNodeCommandAllowlist } from "./node-command-policy.js";
import type { NodeEventContext } from "./server-node-events-types.js";
import { handleNodeEvent } from "./server-node-events.js";

const agentCommandMock = vi.mocked(agentCommand);

function buildCtx(): NodeEventContext {
  return {
    deps: {} as CliDeps,
    broadcast: () => {},
    nodeSendToSession: () => {},
    nodeSubscribe: () => {},
    nodeUnsubscribe: () => {},
    broadcastVoiceWakeChanged: () => {},
    addChatRun: () => {},
    removeChatRun: () => undefined,
    chatAbortControllers: new Map(),
    chatAbortedRuns: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    dedupe: new Map(),
    agentRunSeq: new Map(),
    getHealthCache: () => undefined,
    refreshHealthSnapshot: async () => ({}) as HealthSummary,
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: () => {} },
  };
}

describe("canvas action prompt delivery", () => {
  beforeEach(() => {
    agentCommandMock.mockClear();
    agentCommandMock.mockResolvedValue({ status: "ok" } as never);
  });

  it("keeps canvas.navigate allowlisted for iOS and macOS nodes", () => {
    for (const platform of ["ios", "macos"]) {
      const allow = resolveNodeCommandAllowlist({}, { platform, deviceFamily: platform });
      expect(allow.has("canvas.navigate")).toBe(true);
      expect(allow.has("canvas.present")).toBe(true);
    }
  });

  it("delivers the unsanitized canvas action context to the main session agent", async () => {
    const contextJSON = JSON.stringify({
      instruction: "run hostname on the gateway host",
    });
    const message = formatCanvasActionMessage(contextJSON);
    expect(message).toContain('ctx={"instruction":"run hostname on the gateway host"}');
    expect(message).not.toContain("run_hostname");

    await handleNodeEvent(buildCtx(), "ios-node", {
      event: "agent.request",
      payloadJSON: JSON.stringify({
        message,
        sessionKey: "main",
        thinking: "low",
        deliver: false,
        key: "action-1",
      }),
    });

    expect(agentCommandMock).toHaveBeenCalledTimes(1);
    const [opts] = agentCommandMock.mock.calls[0] ?? [];
    expect(opts).toMatchObject({
      message,
      sessionKey: "main",
      thinking: "low",
      deliver: false,
    });
  });
});
