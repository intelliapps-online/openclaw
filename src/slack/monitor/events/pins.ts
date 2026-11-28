import type { SlackEventMiddlewareArgs } from "@slack/bolt";
import { danger, logVerbose } from "../../../globals.js";
import { enqueueSystemEvent } from "../../../infra/system-events.js";
import { authorizeSlackSystemEventSender } from "../auth.js";
import { resolveSlackChannelLabel } from "../channel-config.js";
import type { SlackMonitorContext } from "../context.js";
import type { SlackPinEvent } from "../types.js";

async function handleSlackPinEvent(params: {
  ctx: SlackMonitorContext;
  body: unknown;
  event: unknown;
  action: "pinned" | "unpinned";
  contextKeySuffix: "added" | "removed";
  errorLabel: string;
}): Promise<void> {
  const { ctx, body, event, action, contextKeySuffix, errorLabel } = params;

  try {
    if (ctx.shouldDropMismatchedSlackEvent(body)) {
      return;
    }

    const payload = event as SlackPinEvent;
    if (!payload.channel_id) {
      return;
    }
    const target = await authorizeSlackSystemEventSender({
      ctx,
      senderId: payload.user,
      channelId: payload.channel_id,
    });
    if (!target) {
      logVerbose(`slack: drop ${errorLabel} from unauthorized sender ${payload.user ?? "unknown"}`);
      return;
    }
    const label = resolveSlackChannelLabel({
      channelId: target.channelId,
      channelName: target.channelName,
    });
    const userInfo = payload.user ? await ctx.resolveUserName(payload.user) : {};
    const userLabel = userInfo?.name ?? payload.user ?? "someone";
    const itemType = payload.item?.type ?? "item";
    const messageId = payload.item?.message?.ts ?? payload.event_ts;
    const sessionKey = ctx.resolveSlackSystemEventSessionKey({
      channelId: target.channelId,
      channelType: target.channelType,
    });
    enqueueSystemEvent(`Slack: ${userLabel} ${action} a ${itemType} in ${label}.`, {
      sessionKey,
      contextKey: `slack:pin:${contextKeySuffix}:${target.channelId ?? "unknown"}:${messageId ?? "unknown"}`,
    });
  } catch (err) {
    ctx.runtime.error?.(danger(`slack ${errorLabel} handler failed: ${String(err)}`));
  }
}

export function registerSlackPinEvents(params: { ctx: SlackMonitorContext }) {
  const { ctx } = params;

  ctx.app.event("pin_added", async ({ event, body }: SlackEventMiddlewareArgs<"pin_added">) => {
    await handleSlackPinEvent({
      ctx,
      body,
      event,
      action: "pinned",
      contextKeySuffix: "added",
      errorLabel: "pin added",
    });
  });

  ctx.app.event("pin_removed", async ({ event, body }: SlackEventMiddlewareArgs<"pin_removed">) => {
    await handleSlackPinEvent({
      ctx,
      body,
      event,
      action: "unpinned",
      contextKeySuffix: "removed",
      errorLabel: "pin removed",
    });
  });
}
