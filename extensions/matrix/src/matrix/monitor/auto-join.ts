import type { MatrixClient } from "@vector-im/matrix-bot-sdk";
import { AutojoinRoomsMixin } from "@vector-im/matrix-bot-sdk";
import type { RuntimeEnv } from "openclaw/plugin-sdk";
import { getMatrixRuntime } from "../../runtime.js";
import type { CoreConfig } from "../../types.js";
import {
  isMatrixRoomAlias,
  isMatrixRoomId,
  normalizeMatrixRoomEntry,
  resolveMatrixRoomAliasFromDirectory,
} from "./rooms.js";

export async function registerMatrixAutoJoin(params: {
  client: MatrixClient;
  cfg: CoreConfig;
  runtime: RuntimeEnv;
}) {
  const { client, cfg, runtime } = params;
  const core = getMatrixRuntime();
  const logVerbose = (message: string) => {
    if (!core.logging.shouldLogVerbose()) {
      return;
    }
    runtime.log?.(message);
  };
  const autoJoin = cfg.channels?.matrix?.autoJoin ?? "always";
  const autoJoinAllowlist = (cfg.channels?.matrix?.autoJoinAllowlist ?? []).map((entry) =>
    normalizeMatrixRoomEntry(String(entry)),
  );

  if (autoJoin === "off") {
    return;
  }

  if (autoJoin === "always") {
    // Use the built-in autojoin mixin for "always" mode
    AutojoinRoomsMixin.setupOnClient(client);
    logVerbose("matrix: auto-join enabled for all invites");
    return;
  }

  // Aliases are bound to room IDs through the homeserver directory here, once; invites are then
  // matched by room ID only, never by the invited room's own canonical_alias state.
  const allowAll = autoJoinAllowlist.includes("*");
  const allowedRoomIds = new Set<string>();
  const unresolved: string[] = [];
  for (const entry of autoJoinAllowlist) {
    if (!entry || entry === "*") {
      continue;
    }
    if (isMatrixRoomId(entry)) {
      allowedRoomIds.add(entry);
      continue;
    }
    const roomId = isMatrixRoomAlias(entry)
      ? await resolveMatrixRoomAliasFromDirectory(client, entry)
      : null;
    if (roomId) {
      allowedRoomIds.add(roomId);
    } else {
      unresolved.push(entry);
    }
  }
  if (unresolved.length > 0) {
    runtime.log?.(
      `matrix auto-join allowlist entries must be room IDs or resolvable aliases; ignoring: ${unresolved.join(", ")}`,
    );
  }

  client.on("room.invite", async (roomId: string, _inviteEvent: unknown) => {
    if (!allowAll && !allowedRoomIds.has(roomId)) {
      logVerbose(`matrix: invite ignored (not in allowlist) room=${roomId}`);
      return;
    }

    try {
      await client.joinRoom(roomId);
      logVerbose(`matrix: joined room ${roomId}`);
    } catch (err) {
      runtime.error?.(`matrix: failed to join room ${roomId}: ${String(err)}`);
    }
  });
}
