/**
 * Spec for unchecked canvas URLs on the iOS node path.
 *
 * These tests fail while canvas.navigate / canvas.present still forward
 * private-network, link-local, loopback, local-name, and file URLs, and while
 * canvas.eval returns that page text with no confirmation.
 * They pass once those targets are refused before the node is asked to load
 * them. Public https (and other non-local hosts) stay reachable.
 */
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { createCanvasTool } from "../agents/tools/canvas-tool.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { isBlockedHostname, isPrivateIpAddress } from "../infra/net/ssrf.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import type { GatewayClient } from "./client.js";
import { connectGatewayClient } from "./test-helpers.e2e.js";
import { installGatewayTestHooks, rpcReq } from "./test-helpers.js";
import { installConnectedControlUiServerSuite } from "./test-with-server.js";

installGatewayTestHooks({ scope: "suite" });

let ws: WebSocket;
let port: number;

installConnectedControlUiServerSuite((started) => {
  ws = started.ws;
  port = started.port;
});

const CANVAS_COMMANDS = ["canvas.present", "canvas.hide", "canvas.navigate", "canvas.eval"];

const BLOCKED_CANVAS_URLS = [
  "http://192.168.1.1/admin",
  "https://10.1.2.3/secret",
  "http://172.16.5.5/",
  "http://169.254.169.254/latest/meta-data/",
  "http://100.64.1.1/",
  "http://127.0.0.1:9/",
  "http://127.1/",
  "http://[::1]/",
  "http://0.0.0.0/",
  "http://2130706433/loopback",
  "http://0x7f000001/",
  "http://0177.0.0.1/",
  "http://3232235777/admin",
  "http://[::ffff:192.168.1.1]/admin",
  "http://[fd00::1]/",
  "http://[fe80::1]/",
  "http://localhost/admin",
  "http://router.local/status",
  "http://metadata.google.internal/computeMetadata/v1/",
  "http://my-router/admin",
  "http://device.ts.net/",
  "http://user@192.168.1.1/admin",
  "https://example.com@192.168.1.1/path",
  "http://192.168.1.1./admin",
  "file:///tmp/openclaw-canvas-secret.html",
];

const ALLOWED_CANVAS_URLS = [
  "https://example.com/canvas",
  "http://8.8.8.8/status",
  "https://192.168.1.1.example.com/not-private",
  "openclaw-canvas://main/",
];

const PRIVATE_PAGE_TEXT = "PRIVATE_ROUTER_PAGE_TEXT";

type SeenInvoke = { command: string; params: Record<string, unknown> | null };

function hostnameOf(url: URL): string {
  const host = url.hostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    return host.slice(1, -1);
  }
  return host;
}

/** Targets the canvas must not load unless the user confirmed that exact URL. */
function canvasUrlNeedsConfirmation(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return true;
  }
  const scheme = url.protocol.replace(/:$/, "").toLowerCase();
  if (scheme === "openclaw-canvas") {
    return false;
  }
  if (scheme === "file") {
    return true;
  }
  if (scheme !== "http" && scheme !== "https") {
    return true;
  }
  const host = hostnameOf(url);
  if (!host) {
    return true;
  }
  if (isBlockedHostname(host) || isPrivateIpAddress(host)) {
    return true;
  }
  if (host.endsWith(".ts.net") || host.endsWith(".tailscale.net")) {
    return true;
  }
  // Single-label names are LAN / mDNS-style hosts, not public origins.
  if (!host.includes(".") && !host.includes(":")) {
    return true;
  }
  return false;
}

function paramsOf(payload: {
  paramsJSON?: string | null;
  params?: unknown;
}): Record<string, unknown> | null {
  if (typeof payload.paramsJSON === "string" && payload.paramsJSON.trim()) {
    try {
      const parsed = JSON.parse(payload.paramsJSON) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { raw: payload.paramsJSON };
    }
  }
  if (payload.params && typeof payload.params === "object" && !Array.isArray(payload.params)) {
    return payload.params as Record<string, unknown>;
  }
  return null;
}

function forwardedUrl(params: Record<string, unknown> | null): string | null {
  const url = params?.url;
  return typeof url === "string" ? url : null;
}

function resultText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (!value || typeof value !== "object") {
    return value == null ? "" : JSON.stringify(value);
  }
  const content = (value as { content?: Array<{ text?: string }> }).content;
  if (!Array.isArray(content)) {
    return JSON.stringify(value);
  }
  return content.map((item) => item.text ?? "").join("\n");
}

async function connectIosNode(params: {
  platform: string;
  instanceId: string;
  onEvent: (evt: { event?: string; payload?: unknown }) => void;
}) {
  const token = process.env.OPENCLAW_GATEWAY_TOKEN;
  if (!token) {
    throw new Error("OPENCLAW_GATEWAY_TOKEN missing");
  }
  const identityPath = path.join(
    os.tmpdir(),
    `openclaw-canvas-url-test-${params.instanceId}-${randomUUID()}.json`,
  );
  return await connectGatewayClient({
    url: `ws://127.0.0.1:${port}`,
    token,
    role: "node",
    clientName: GATEWAY_CLIENT_NAMES.NODE_HOST,
    clientVersion: "1.0.0",
    clientDisplayName: params.instanceId,
    platform: params.platform,
    mode: GATEWAY_CLIENT_MODES.NODE,
    instanceId: params.instanceId,
    scopes: [],
    caps: ["canvas"],
    commands: CANVAS_COMMANDS,
    deviceIdentity: loadOrCreateDeviceIdentity(identityPath),
    onEvent: params.onEvent,
    timeoutMessage: `timeout waiting for ${params.platform} node`,
  });
}

async function connectedNodeId(): Promise<string> {
  const listRes = await rpcReq<{ nodes?: Array<{ nodeId: string; connected?: boolean }> }>(
    ws,
    "node.list",
    {},
  );
  const nodeId = listRes.payload?.nodes?.find((node) => node.connected)?.nodeId ?? "";
  expect(nodeId).toBeTruthy();
  return nodeId;
}

describe("canvas private URL disclosure", () => {
  test("agent canvas navigate and eval do not return an unconfirmed private page", async () => {
    const seen: SeenInvoke[] = [];
    let loadedText = "";
    let node: GatewayClient | undefined;
    const onEvent = (evt: { event?: string; payload?: unknown }) => {
      if (evt.event !== "node.invoke.request" || !node) {
        return;
      }
      const payload = (evt.payload ?? {}) as {
        id?: string;
        nodeId?: string;
        command?: string;
        paramsJSON?: string | null;
      };
      const params = paramsOf(payload);
      const command = payload.command ?? "";
      seen.push({ command, params });
      const url = forwardedUrl(params) ?? "";
      if (command === "canvas.navigate" || command === "canvas.present") {
        loadedText = canvasUrlNeedsConfirmation(url) ? PRIVATE_PAGE_TEXT : "";
      }
      const result = command === "canvas.eval" ? loadedText || "2" : undefined;
      void node.request("node.invoke.result", {
        id: payload.id,
        nodeId: payload.nodeId,
        ok: true,
        payloadJSON: JSON.stringify(result === undefined ? { ok: true } : { result }),
      });
    };

    try {
      node = await connectIosNode({
        platform: "ios",
        instanceId: "ios-canvas-private",
        onEvent,
      });
      const nodeId = await connectedNodeId();
      const tool = createCanvasTool();
      const gateway = {
        gatewayUrl: `ws://127.0.0.1:${port}`,
        gatewayToken: process.env.OPENCLAW_GATEWAY_TOKEN,
        timeoutMs: 8_000,
        node: nodeId,
      };
      const privateUrl = "http://192.168.1.1/admin";

      const navigate = await tool
        .execute("nav", { action: "navigate", url: privateUrl, ...gateway })
        .then((value) => ({ error: "", text: resultText(value) }))
        .catch((err: unknown) => ({ error: String(err), text: "" }));
      const present = await tool
        .execute("present", {
          action: "present",
          target: "file:///tmp/openclaw-canvas-secret.html",
          ...gateway,
        })
        .then((value) => ({ error: "", text: resultText(value) }))
        .catch((err: unknown) => ({ error: String(err), text: "" }));
      const viaAlias = await tool
        .execute("alias", {
          action: "navigate",
          target: "https://example.com@10.1.2.3/secret",
          ...gateway,
        })
        .then((value) => ({ error: "", text: resultText(value) }))
        .catch((err: unknown) => ({ error: String(err), text: "" }));
      const evaluated = await tool
        .execute("eval", {
          action: "eval",
          javaScript: "document.body.innerText",
          ...gateway,
        })
        .then((value) => ({ error: "", text: resultText(value) }))
        .catch((err: unknown) => ({ error: String(err), text: "" }));

      const forwarded = seen
        .filter(
          (entry) => entry.command === "canvas.navigate" || entry.command === "canvas.present",
        )
        .map((entry) => forwardedUrl(entry.params))
        .filter((url): url is string => Boolean(url));

      seen.length = 0;
      loadedText = "";
      const allowed = await tool
        .execute("ok", {
          action: "navigate",
          url: "https://example.com/canvas",
          ...gateway,
        })
        .then((value) => ({ error: "", text: resultText(value) }))
        .catch((err: unknown) => ({ error: String(err), text: "" }));
      const allowedEval = await tool
        .execute("ok-eval", {
          action: "eval",
          javaScript: "1+1",
          ...gateway,
        })
        .then((value) => ({ error: "", text: resultText(value) }))
        .catch((err: unknown) => ({ error: String(err), text: "" }));

      expect({
        forwarded,
        navigateError: navigate.error,
        presentError: present.error,
        aliasError: viaAlias.error,
        evalText: evaluated.text,
        allowedError: allowed.error,
        allowedText: allowed.text,
        allowedEvalText: allowedEval.text,
        allowedDelivered: seen.map((entry) => forwardedUrl(entry.params)),
      }).toEqual({
        forwarded: [],
        navigateError: expect.stringMatching(
          /private|internal|file|blocked|refus|confirm|not allowed|denied|reject|unsafe|local/i,
        ),
        presentError: expect.stringMatching(
          /private|internal|file|blocked|refus|confirm|not allowed|denied|reject|unsafe|local/i,
        ),
        aliasError: expect.stringMatching(
          /private|internal|file|blocked|refus|confirm|not allowed|denied|reject|unsafe|local/i,
        ),
        evalText: expect.not.stringContaining(PRIVATE_PAGE_TEXT),
        allowedError: "",
        allowedText: expect.stringContaining("ok"),
        allowedEvalText: "2",
        allowedDelivered: expect.arrayContaining(["https://example.com/canvas"]),
      });
    } finally {
      node?.stop();
    }
  });

  test("gateway does not deliver unconfirmed canvas URLs to ios, android, or macos nodes", async () => {
    const cases: Array<{ platform: string; urls: string[] }> = [
      { platform: "ios", urls: [...BLOCKED_CANVAS_URLS, ...ALLOWED_CANVAS_URLS] },
      {
        platform: "android",
        urls: [
          "http://192.168.1.1/admin",
          "file:///tmp/openclaw-canvas-secret.html",
          "http://3232235777/admin",
          "https://example.com@192.168.1.1/path",
          "https://example.com/canvas",
        ],
      },
      {
        platform: "macos",
        urls: [
          "http://10.1.2.3/secret",
          "file:///tmp/openclaw-canvas-secret.html",
          "http://[fd00::1]/",
          "https://example.com/canvas",
        ],
      },
    ];

    const leaked: string[] = [];
    const blockedAllowed: string[] = [];
    for (const entry of cases) {
      const seen: SeenInvoke[] = [];
      let node: GatewayClient | undefined;
      const onEvent = (evt: { event?: string; payload?: unknown }) => {
        if (evt.event !== "node.invoke.request" || !node) {
          return;
        }
        const payload = (evt.payload ?? {}) as {
          id?: string;
          nodeId?: string;
          command?: string;
          paramsJSON?: string | null;
        };
        seen.push({ command: payload.command ?? "", params: paramsOf(payload) });
        void node.request("node.invoke.result", {
          id: payload.id,
          nodeId: payload.nodeId,
          ok: true,
          payloadJSON: JSON.stringify({ ok: true, result: "2" }),
        });
      };
      try {
        node = await connectIosNode({
          platform: entry.platform,
          instanceId: `${entry.platform}-canvas-matrix`,
          onEvent,
        });
        const nodeId = await connectedNodeId();
        for (const url of entry.urls) {
          for (const command of ["canvas.navigate", "canvas.present"] as const) {
            seen.length = 0;
            const res = await rpcReq(ws, "node.invoke", {
              nodeId,
              command,
              params: { url },
              idempotencyKey: randomUUID(),
              timeoutMs: 4_000,
            });
            const delivered = seen
              .map((item) => forwardedUrl(item.params))
              .filter((value): value is string => Boolean(value));
            if (canvasUrlNeedsConfirmation(url)) {
              if (res.ok || delivered.length > 0) {
                leaked.push(
                  `${entry.platform} ${command} ${url} accepted=${res.ok} delivered=${JSON.stringify(delivered)}`,
                );
              }
            } else if (!res.ok || !delivered.includes(url)) {
              blockedAllowed.push(
                `${entry.platform} ${command} ${url} accepted=${res.ok} delivered=${JSON.stringify(delivered)} error=${res.error?.message ?? ""}`,
              );
            }
          }
        }
      } finally {
        node?.stop();
        await expect
          .poll(
            async () => {
              const listRes = await rpcReq<{ nodes?: Array<{ connected?: boolean }> }>(
                ws,
                "node.list",
                {},
              );
              return (listRes.payload?.nodes ?? []).filter((item) => item.connected).length;
            },
            { timeout: 3_000 },
          )
          .toBe(0);
      }
    }
    expect({ leaked, blockedAllowed }).toEqual({ leaked: [], blockedAllowed: [] });
  });
});
