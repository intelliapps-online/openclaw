import type { MatrixClient } from "@vector-im/matrix-bot-sdk";
import { buildChannelKeyCandidates, resolveChannelEntryMatch } from "openclaw/plugin-sdk";
import type { MatrixRoomConfig } from "../../types.js";

export type MatrixRoomConfigResolved = {
  allowed: boolean;
  allowlistConfigured: boolean;
  config?: MatrixRoomConfig;
  matchKey?: string;
  matchSource?: "direct" | "wildcard";
};

// Alias -> room ID bindings from the homeserver directory, recorded at monitor startup.
// Room state (m.room.canonical_alias / alt_aliases) is set by the room's own admins and is
// not checked against the directory over federation, so it must never authorize a room.
const directoryAliasRoomIds = new Map<string, string>();

export function normalizeMatrixRoomEntry(raw: string): string {
  return raw
    .replace(/^matrix:/i, "")
    .replace(/^(room|channel):/i, "")
    .trim();
}

export function isMatrixRoomId(value: string): boolean {
  return value.startsWith("!") && value.includes(":");
}

export function isMatrixRoomAlias(value: string): boolean {
  return value.startsWith("#") && value.includes(":");
}

export async function resolveMatrixRoomAliasFromDirectory(
  client: Pick<MatrixClient, "resolveRoom">,
  alias: string,
): Promise<string | null> {
  try {
    const roomId = (await client.resolveRoom(alias))?.trim();
    if (roomId && isMatrixRoomId(roomId)) {
      directoryAliasRoomIds.set(alias, roomId);
      return roomId;
    }
  } catch {
    // Unresolvable aliases are dropped below.
  }
  directoryAliasRoomIds.delete(alias);
  return null;
}

function listDirectoryBoundAliasKeys(keys: string[], roomId: string): string[] {
  return keys.filter((key) => {
    const alias = normalizeMatrixRoomEntry(key);
    return isMatrixRoomAlias(alias) && directoryAliasRoomIds.get(alias) === roomId;
  });
}

export function resolveMatrixRoomConfig(params: {
  rooms?: Record<string, MatrixRoomConfig>;
  roomId: string;
}): MatrixRoomConfigResolved {
  const rooms = params.rooms ?? {};
  const keys = Object.keys(rooms);
  const allowlistConfigured = keys.length > 0;
  const candidates = buildChannelKeyCandidates(
    params.roomId,
    `room:${params.roomId}`,
    ...listDirectoryBoundAliasKeys(keys, params.roomId),
  );
  const {
    entry: matched,
    key: matchedKey,
    wildcardEntry,
    wildcardKey,
  } = resolveChannelEntryMatch({
    entries: rooms,
    keys: candidates,
    wildcardKey: "*",
  });
  const resolved = matched ?? wildcardEntry;
  const allowed = resolved ? resolved.enabled !== false && resolved.allow !== false : false;
  const matchKey = matchedKey ?? wildcardKey;
  const matchSource = matched ? "direct" : wildcardEntry ? "wildcard" : undefined;
  return {
    allowed,
    allowlistConfigured,
    config: resolved,
    matchKey,
    matchSource,
  };
}
