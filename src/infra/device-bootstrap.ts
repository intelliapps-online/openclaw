import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { createAsyncLock, readJsonFile, writeJsonAtomic } from "./json-files.js";
import { generatePairingToken, verifyPairingToken } from "./pairing-token.js";

/**
 * Short-lived bootstrap tokens for device setup codes.
 *
 * A bootstrap token lets exactly one device (bound on first use) authenticate to the
 * gateway so it can file a device pairing request and, once an operator approves that
 * request, receive its own device token. It never grants access on its own: an unpaired
 * device that presents it still has to be approved.
 */
export const DEVICE_BOOTSTRAP_TOKEN_TTL_MS = 10 * 60 * 1000;
const MAX_OUTSTANDING_BOOTSTRAP_TOKENS = 20;

export type DeviceBootstrapTokenRecord = {
  token: string;
  issuedAtMs: number;
  expiresAtMs: number;
  deviceId?: string;
  publicKey?: string;
  boundAtMs?: number;
};

type DeviceBootstrapStateFile = Record<string, DeviceBootstrapTokenRecord>;

const withLock = createAsyncLock();

function resolveBootstrapPath(baseDir?: string): string {
  return path.join(baseDir ?? resolveStateDir(), "devices", "bootstrap.json");
}

async function loadState(baseDir?: string): Promise<DeviceBootstrapStateFile> {
  const raw = await readJsonFile<DeviceBootstrapStateFile>(resolveBootstrapPath(baseDir));
  const state: DeviceBootstrapStateFile = {};
  if (!raw || typeof raw !== "object") {
    return state;
  }
  const now = Date.now();
  for (const [id, entry] of Object.entries(raw)) {
    if (
      entry &&
      typeof entry.token === "string" &&
      typeof entry.expiresAtMs === "number" &&
      entry.expiresAtMs > now
    ) {
      state[id] = entry;
    }
  }
  return state;
}

async function persistState(state: DeviceBootstrapStateFile, baseDir?: string): Promise<void> {
  await writeJsonAtomic(resolveBootstrapPath(baseDir), state);
}

export async function issueDeviceBootstrapToken(
  params: { baseDir?: string; ttlMs?: number } = {},
): Promise<{ token: string; expiresAtMs: number }> {
  return await withLock(async () => {
    const state = await loadState(params.baseDir);
    const issuedAtMs = Date.now();
    const ttlMs =
      typeof params.ttlMs === "number" && params.ttlMs > 0
        ? Math.min(params.ttlMs, DEVICE_BOOTSTRAP_TOKEN_TTL_MS)
        : DEVICE_BOOTSTRAP_TOKEN_TTL_MS;
    const record: DeviceBootstrapTokenRecord = {
      token: generatePairingToken(),
      issuedAtMs,
      expiresAtMs: issuedAtMs + ttlMs,
    };
    state[generatePairingToken()] = record;
    const ids = Object.keys(state).toSorted(
      (a, b) => (state[b]?.issuedAtMs ?? 0) - (state[a]?.issuedAtMs ?? 0),
    );
    for (const id of ids.slice(MAX_OUTSTANDING_BOOTSTRAP_TOKENS)) {
      delete state[id];
    }
    await persistState(state, params.baseDir);
    return { token: record.token, expiresAtMs: record.expiresAtMs };
  });
}

/**
 * Accepts a bootstrap token for one device identity. The first device to present an
 * unexpired token binds it; any other device presenting the same token is refused.
 */
export async function verifyDeviceBootstrapToken(params: {
  token: string;
  deviceId: string;
  publicKey: string;
  baseDir?: string;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const provided = params.token.trim();
  const deviceId = params.deviceId.trim();
  const publicKey = params.publicKey.trim();
  if (!provided || !deviceId || !publicKey) {
    return { ok: false, reason: "bootstrap-token-invalid" };
  }
  return await withLock(async () => {
    const state = await loadState(params.baseDir);
    const match = Object.entries(state).find(([, entry]) =>
      verifyPairingToken(provided, entry.token),
    );
    if (!match) {
      return { ok: false, reason: "bootstrap-token-invalid" };
    }
    const [id, entry] = match;
    if (entry.deviceId || entry.publicKey) {
      if (entry.deviceId !== deviceId || entry.publicKey !== publicKey) {
        return { ok: false, reason: "bootstrap-token-bound" };
      }
      return { ok: true };
    }
    state[id] = { ...entry, deviceId, publicKey, boundAtMs: Date.now() };
    await persistState(state, params.baseDir);
    return { ok: true };
  });
}
