import type { SlackEventMiddlewareArgs } from "@slack/bolt";
import { danger, logVerbose } from "../../../globals.js";
import { enqueueSystemEvent } from "../../../infra/system-events.js";
import { authorizeSlackSystemEventSender } from "../auth.js";
import { resolveSlackChannelLabel } from "../channel-config.js";
import type { SlackMonitorContext } from "../context.js";
import type { SlackMemberChannelEvent } from "../types.js";

export function registerSlackMemberEvents(params: { ctx: SlackMonitorContext }) {
  const { ctx } = params;

  const handleMemberChannelEvent = async (params: {
    verb: "joined" | "left";
    event: SlackMemberChannelEvent;
    body: unknown;
  }) => {
    try {
      if (ctx.shouldDropMismatchedSlackEvent(params.body)) {
        return;
      }
      const payload = params.event;
      if (!payload.channel) {
        return;
      }
      const target = await authorizeSlackSystemEventSender({
        ctx,
        senderId: payload.user,
        channelId: payload.channel,
        channelType: payload.channel_type,
      });
      if (!target) {
        logVerbose(
          `slack: drop member ${params.verb} from unauthorized sender ${payload.user ?? "unknown"}`,
        );
        return;
      }
      const userInfo = payload.user ? await ctx.resolveUserName(payload.user) : {};
      const userLabel = userInfo?.name ?? payload.user ?? "someone";
      const label = resolveSlackChannelLabel({
        channelId: target.channelId,
        channelName: target.channelName,
      });
      const sessionKey = ctx.resolveSlackSystemEventSessionKey({
        channelId: target.channelId,
        channelType: target.channelType,
      });
      enqueueSystemEvent(`Slack: ${userLabel} ${params.verb} ${label}.`, {
        sessionKey,
        contextKey: `slack:member:${params.verb}:${target.channelId ?? "unknown"}:${payload.user ?? "unknown"}`,
      });
    } catch (err) {
      ctx.runtime.error?.(danger(`slack ${params.verb} handler failed: ${String(err)}`));
    }
  };

  ctx.app.event(
    "member_joined_channel",
    async ({ event, body }: SlackEventMiddlewareArgs<"member_joined_channel">) => {
      await handleMemberChannelEvent({
        verb: "joined",
        event: event as SlackMemberChannelEvent,
        body,
      });
    },
  );

  ctx.app.event(
    "member_left_channel",
    async ({ event, body }: SlackEventMiddlewareArgs<"member_left_channel">) => {
      await handleMemberChannelEvent({
        verb: "left",
        event: event as SlackMemberChannelEvent,
        body,
      });
    },
  );
}
