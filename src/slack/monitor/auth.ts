import { readChannelAllowFromStore } from "../../pairing/pairing-store.js";
import type { SlackMessageEvent } from "../types.js";
import {
  allowListMatches,
  normalizeAllowList,
  normalizeAllowListLower,
  resolveSlackUserAllowed,
} from "./allow-list.js";
import { resolveSlackChannelConfig } from "./channel-config.js";
import { normalizeSlackChannelType, type SlackMonitorContext } from "./context.js";

export async function resolveSlackEffectiveAllowFrom(ctx: SlackMonitorContext) {
  const storeAllowFrom = await readChannelAllowFromStore("slack").catch(() => []);
  const allowFrom = normalizeAllowList([...ctx.allowFrom, ...storeAllowFrom]);
  const allowFromLower = normalizeAllowListLower(allowFrom);
  return { allowFrom, allowFromLower };
}

export function isSlackSenderAllowListed(params: {
  allowListLower: string[];
  senderId: string;
  senderName?: string;
}) {
  const { allowListLower, senderId, senderName } = params;
  return (
    allowListLower.length === 0 ||
    allowListMatches({
      allowList: allowListLower,
      id: senderId,
      name: senderName,
    })
  );
}

export type SlackAuthorizedSystemEventTarget = {
  channelId?: string;
  channelName?: string;
  /** Undefined only when the event has no channel and is routed to the main session. */
  channelType?: SlackMessageEvent["channel_type"];
};

/**
 * Sender authorization for non-message Slack events (reactions, pins, membership,
 * edits, Block Kit interactions) that become agent system events. Mirrors the
 * message path in message-handler/prepare.ts but never creates pairing requests.
 *
 * Callers must route with the returned target so the session key is derived from
 * the same channel identity that was authorized.
 */
export async function authorizeSlackSystemEventSender(params: {
  ctx: SlackMonitorContext;
  senderId?: string | null;
  channelId?: string | null;
  channelType?: string | null;
}): Promise<SlackAuthorizedSystemEventTarget | null> {
  const { ctx } = params;
  const senderId = params.senderId?.trim() || undefined;
  if (!senderId) {
    return null;
  }
  const channelId = params.channelId?.trim() || undefined;

  // Channel-less events (e.g. modal or App Home actions) route to the main session,
  // so they require the same authorization as a direct message.
  if (!channelId) {
    return (await isSlackDirectSenderAllowed(ctx, senderId)) ? {} : null;
  }

  const channelInfo = await ctx.resolveChannelName(channelId);
  const channelName = channelInfo?.name;
  const channelType = normalizeSlackChannelType(params.channelType ?? channelInfo?.type, channelId);
  if (!ctx.isChannelAllowed({ channelId, channelName, channelType })) {
    return null;
  }

  if (channelType === "im") {
    if (!(await isSlackDirectSenderAllowed(ctx, senderId))) {
      return null;
    }
  } else if (channelType === "channel" || channelType === "group") {
    const channelConfig = resolveSlackChannelConfig({
      channelId,
      channelName,
      channels: ctx.channelsConfig,
      defaultRequireMention: ctx.defaultRequireMention,
    });
    const sender = await ctx.resolveUserName(senderId);
    if (
      !resolveSlackUserAllowed({
        allowList: channelConfig?.users,
        userId: senderId,
        userName: sender?.name,
      })
    ) {
      return null;
    }
  }

  return { channelId, channelName, channelType };
}

async function isSlackDirectSenderAllowed(
  ctx: SlackMonitorContext,
  senderId: string,
): Promise<boolean> {
  if (!ctx.dmEnabled || ctx.dmPolicy === "disabled") {
    return false;
  }
  if (ctx.dmPolicy === "open") {
    return true;
  }
  const { allowFromLower } = await resolveSlackEffectiveAllowFrom(ctx);
  return allowListMatches({ allowList: allowFromLower, id: senderId });
}
