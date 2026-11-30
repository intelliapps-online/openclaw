import { A2UI_PATH, CANVAS_HOST_PATH } from "../canvas-host/a2ui.js";
import { normalizeHostname } from "../infra/net/hostname.js";
import { isBlockedHostname, isPrivateIpAddress } from "../infra/net/ssrf.js";

const CANVAS_URL_COMMANDS = new Set(["canvas.navigate", "canvas.present"]);

const LOCAL_HOSTNAME_SUFFIXES = [
  ".lan",
  ".home",
  ".home.arpa",
  ".localdomain",
  ".intranet",
  ".ts.net",
  ".tailscale.net",
];

export type CanvasUrlDecision =
  | { ok: true; url: string }
  | { ok: false; reason: "invalid" | "scheme" | "file" | "credentials" | "local" | "path" };

function isReservedIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) {
    return false;
  }
  const [a, b, c] = parts.map((part) => Number.parseInt(part, 10));
  // Multicast/reserved (224.0.0.0/4, 240.0.0.0/4), benchmarking (198.18.0.0/15),
  // and IETF protocol assignments (192.0.0.0/24) are never public web origins.
  return a >= 224 || (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0 && c === 0);
}

function isLocalCanvasHost(rawHostname: string): boolean {
  const host = normalizeHostname(rawHostname);
  if (!host || host.includes("%")) {
    return true;
  }
  if (isBlockedHostname(host) || isPrivateIpAddress(host) || isReservedIpv4(host)) {
    return true;
  }
  if (host.includes(":")) {
    // Multicast IPv6 (ff00::/8).
    return host.startsWith("ff");
  }
  if (LOCAL_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return true;
  }
  // Single-label names resolve via LAN DNS / mDNS / MagicDNS, not the public web.
  return !host.includes(".");
}

function isGatewayCanvasHostUrl(url: URL, canvasHostUrl?: string): boolean {
  if (!canvasHostUrl) {
    return false;
  }
  let base: URL;
  try {
    base = new URL(canvasHostUrl);
  } catch {
    return false;
  }
  if (url.origin !== base.origin) {
    return false;
  }
  return [CANVAS_HOST_PATH, A2UI_PATH].some(
    (prefix) => url.pathname === prefix || url.pathname.startsWith(`${prefix}/`),
  );
}

/**
 * Decide whether a canvas target may be forwarded to a node.
 *
 * Nodes load these targets inside a web view whose text `canvas.eval` returns to the agent, so
 * only public web origins, the node's own gateway canvas host, and canvas-relative paths pass.
 * Approved http(s) targets are re-serialized from the parsed URL so the node never receives a
 * spelling (numeric/octal/hex hosts, trailing dots, userinfo) that it could parse differently.
 */
export function evaluateCanvasTargetUrl(raw: string, canvasHostUrl?: string): CanvasUrlDecision {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "/") {
    return { ok: true, url: trimmed };
  }
  let parsed: URL | null = null;
  try {
    parsed = new URL(trimmed);
  } catch {
    parsed = null;
  }
  if (!parsed) {
    // Only plain canvas-relative paths may skip URL parsing. Anything with a colon is a URL the
    // gateway could not parse and a node might still load. Absolute paths are refused because the
    // macOS node loads existing absolute filesystem paths as file URLs.
    if (trimmed.includes(":")) {
      return { ok: false, reason: "invalid" };
    }
    if (/^[/\\]/.test(trimmed) || trimmed.includes("\\") || trimmed.startsWith("~")) {
      return { ok: false, reason: "path" };
    }
    return { ok: true, url: trimmed };
  }
  const scheme = parsed.protocol.toLowerCase();
  if (scheme === "openclaw-canvas:") {
    return { ok: true, url: parsed.href };
  }
  if (scheme === "file:") {
    return { ok: false, reason: "file" };
  }
  if (scheme !== "http:" && scheme !== "https:") {
    return { ok: false, reason: "scheme" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "credentials" };
  }
  if (isGatewayCanvasHostUrl(parsed, canvasHostUrl)) {
    return { ok: true, url: parsed.href };
  }
  if (isLocalCanvasHost(parsed.hostname)) {
    return { ok: false, reason: "local" };
  }
  return { ok: true, url: parsed.href };
}

const REFUSAL_MESSAGES: Record<Exclude<CanvasUrlDecision, { ok: true }>["reason"], string> = {
  invalid: "canvas URL blocked: not a valid URL or canvas path",
  scheme: "canvas URL blocked: only http(s) and canvas URLs are allowed",
  file: "canvas URL blocked: file URLs are not allowed",
  credentials: "canvas URL blocked: URLs with embedded credentials are not allowed",
  local:
    "canvas URL blocked: private, loopback, link-local, and local-network hosts are not allowed (only the gateway canvas host and public hosts)",
  path: "canvas URL blocked: absolute file paths are not allowed; use a canvas-relative path",
};

export function sanitizeCanvasUrlParamsForForwarding(opts: {
  command: string;
  rawParams: unknown;
  canvasHostUrl?: string;
}):
  | { ok: true; params: unknown }
  | { ok: false; message: string; details?: Record<string, unknown> } {
  if (!CANVAS_URL_COMMANDS.has(opts.command)) {
    return { ok: true, params: opts.rawParams };
  }
  if (!opts.rawParams || typeof opts.rawParams !== "object" || Array.isArray(opts.rawParams)) {
    return { ok: true, params: opts.rawParams };
  }
  const params = opts.rawParams as Record<string, unknown>;
  if (params.url === undefined || params.url === null) {
    return { ok: true, params };
  }
  const decision =
    typeof params.url === "string"
      ? evaluateCanvasTargetUrl(params.url, opts.canvasHostUrl)
      : ({ ok: false, reason: "invalid" } as const);
  if (!decision.ok) {
    return {
      ok: false,
      message: REFUSAL_MESSAGES[decision.reason],
      details: { code: "CANVAS_URL_BLOCKED", reason: decision.reason },
    };
  }
  return { ok: true, params: { ...params, url: decision.url } };
}
