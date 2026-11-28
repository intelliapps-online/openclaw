import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveCommandAuthorization } from "../../auto-reply/command-auth.js";
import type { HistoryEntry } from "../../auto-reply/reply/history.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  approveChannelPairingCode,
  listChannelPairingRequests,
  readChannelAllowFromStore,
} from "../../pairing/pairing-store.js";
import { resolveAgentRoute } from "../../routing/resolve-route.js";
import { formatSignalSenderId, resolveSignalSender } from "../identity.js";
import {
  createBaseSignalEventHandlerDeps,
  createSignalReceiveEvent,
} from "./event-handler.test-harness.js";

type DispatchCall = { ctx: MsgContext; cfg: OpenClawConfig };

const capture = vi.hoisted(() => ({
  calls: [] as DispatchCall[],
}));

vi.mock("../../auto-reply/dispatch.js", () => ({
  dispatchInboundMessage: (params: DispatchCall) => {
    capture.calls.push({ ctx: params.ctx, cfg: params.cfg });
    return Promise.resolve({ queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } });
  },
}));

vi.mock("../send.js", () => ({
  sendMessageSignal: vi.fn(async () => ({ messageId: "local-test" })),
  sendReadReceiptSignal: vi.fn(async () => undefined),
  sendTypingSignal: vi.fn(async () => undefined),
}));

const { createSignalEventHandler } = await import("./event-handler.js");

const PAIRED_PHONE = "+15550001111";
const OTHER_PHONE = "+15551112222";
const UNPAIRED_PHONE = "+15552223333";
const PAIRED_UUID = "123e4567-e89b-12d3-a456-426614174000";
const RESTRICTED_GROUP = "group-restricted";

let stateDir = "";

beforeEach(async () => {
  capture.calls.length = 0;
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-signal-group-allow-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  if (!stateDir) {
    return;
  }
  // recordInboundSession writes the session store without awaiting, so the
  // directory can still be changing when the test ends.
  await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function signalSenderId(source: { sourceNumber?: string | null; sourceUuid?: string | null }) {
  const sender = resolveSignalSender(source);
  if (!sender) {
    throw new Error("expected a signal sender");
  }
  return formatSignalSenderId(sender);
}

function signalConfig(mentionPatterns?: string[]): OpenClawConfig {
  return {
    messages: {
      inbound: { debounceMs: 0 },
      ...(mentionPatterns ? { groupChat: { mentionPatterns } } : {}),
    },
  } as OpenClawConfig;
}

function createHandler(params: { groupAllowFrom: string[]; mentionPatterns?: string[] }) {
  const groupHistories = new Map<string, HistoryEntry[]>();
  const cfg = signalConfig(params.mentionPatterns);
  const handler = createSignalEventHandler(
    createBaseSignalEventHandlerDeps({
      cfg,
      accountId: "default",
      dmPolicy: "pairing",
      allowFrom: [],
      groupAllowFrom: params.groupAllowFrom,
      groupPolicy: "allowlist",
      historyLimit: 5,
      groupHistories,
    }),
  );
  return { handler, groupHistories, cfg };
}

function receive(params: {
  sourceNumber?: string | null;
  sourceUuid?: string | null;
  message: string;
  groupId?: string;
  edit?: boolean;
}) {
  const dataMessage = {
    message: params.message,
    attachments: [],
    ...(params.groupId ? { groupInfo: { groupId: params.groupId, groupName: "Restricted" } } : {}),
  };
  return createSignalReceiveEvent({
    sourceNumber: params.sourceNumber ?? null,
    sourceUuid: params.sourceUuid ?? null,
    sourceName: "Mallory",
    timestamp: 1700000000000,
    ...(params.edit ? { dataMessage: null, editMessage: { dataMessage } } : { dataMessage }),
  });
}

function dispatchedSummaries() {
  return capture.calls.map(({ ctx }) => ({
    chatType: ctx.ChatType,
    from: ctx.From,
    to: ctx.To,
    senderId: ctx.SenderId,
    sessionKey: ctx.SessionKey,
    commandAuthorized: ctx.CommandAuthorized,
    commandBody: ctx.CommandBody,
  }));
}

async function approveDirectSender(
  handler: ReturnType<typeof createSignalEventHandler>,
  source: { sourceNumber?: string | null; sourceUuid?: string | null },
) {
  capture.calls.length = 0;
  await handler(receive({ ...source, message: "hello from dm" }));
  expect(dispatchedSummaries()).toEqual([]);
  const requests = await listChannelPairingRequests("signal");
  const senderId = signalSenderId(source);
  expect(requests.map((request) => request.id)).toEqual([senderId]);
  const approved = await approveChannelPairingCode({
    channel: "signal",
    code: requests[0]?.code ?? "",
  });
  expect(approved?.id).toBe(senderId);
  expect(await readChannelAllowFromStore("signal")).toContain(senderId);
  capture.calls.length = 0;
  return senderId;
}

function expectNoGroupDelivery(groupHistories: Map<string, HistoryEntry[]>, groupId: string) {
  expect(dispatchedSummaries()).toEqual([]);
  expect(groupHistories.get(groupId) ?? []).toEqual([]);
}

describe("signal group allowlist ignores DM pairing approvals", () => {
  it("blocks a DM-approved phone sender when groupAllowFrom lists only other members", async () => {
    const { handler, groupHistories } = createHandler({ groupAllowFrom: [OTHER_PHONE] });
    const senderId = await approveDirectSender(handler, { sourceNumber: PAIRED_PHONE });

    await handler(
      receive({
        sourceNumber: PAIRED_PHONE,
        message: "hello from the restricted group",
        groupId: RESTRICTED_GROUP,
      }),
    );

    expect(senderId).toBe(PAIRED_PHONE);
    expectNoGroupDelivery(groupHistories, RESTRICTED_GROUP);
  });

  it("blocks a DM-approved phone sender when groupAllowFrom is empty", async () => {
    const { handler, groupHistories } = createHandler({ groupAllowFrom: [] });
    await approveDirectSender(handler, { sourceNumber: PAIRED_PHONE });

    await handler(
      receive({
        sourceNumber: PAIRED_PHONE,
        message: "hello from the empty allowlist group",
        groupId: RESTRICTED_GROUP,
      }),
    );

    expectNoGroupDelivery(groupHistories, RESTRICTED_GROUP);
  });

  it("blocks a DM-approved sender control command in an allowlisted group", async () => {
    const { handler, groupHistories } = createHandler({
      groupAllowFrom: [OTHER_PHONE],
      mentionPatterns: ["@bot"],
    });
    await approveDirectSender(handler, { sourceNumber: PAIRED_PHONE });

    await handler(
      receive({
        sourceNumber: PAIRED_PHONE,
        message: "/status",
        groupId: RESTRICTED_GROUP,
      }),
    );

    expectNoGroupDelivery(groupHistories, RESTRICTED_GROUP);
  });

  it("blocks a DM-approved uuid sender control command when groupAllowFrom is empty", async () => {
    const { handler, groupHistories } = createHandler({
      groupAllowFrom: [],
      mentionPatterns: ["@bot"],
    });
    const senderId = await approveDirectSender(handler, { sourceUuid: PAIRED_UUID });

    await handler(
      receive({
        sourceUuid: PAIRED_UUID,
        message: "/status",
        groupId: RESTRICTED_GROUP,
      }),
    );

    expect(senderId).toBe(`uuid:${PAIRED_UUID}`);
    expectNoGroupDelivery(groupHistories, RESTRICTED_GROUP);
  });

  it("blocks an edited group message from a DM-approved sender", async () => {
    const { handler, groupHistories } = createHandler({ groupAllowFrom: [OTHER_PHONE] });
    await approveDirectSender(handler, { sourceNumber: PAIRED_PHONE });

    await handler(
      receive({
        sourceNumber: PAIRED_PHONE,
        message: "/status",
        groupId: RESTRICTED_GROUP,
        edit: true,
      }),
    );

    expectNoGroupDelivery(groupHistories, RESTRICTED_GROUP);
  });

  it("does not record a DM-approved sender in pending group history", async () => {
    const { handler, groupHistories } = createHandler({
      groupAllowFrom: [OTHER_PHONE],
      mentionPatterns: ["@bot"],
    });
    await approveDirectSender(handler, { sourceNumber: PAIRED_PHONE });

    await handler(
      receive({
        sourceNumber: PAIRED_PHONE,
        message: "hello everyone",
        groupId: RESTRICTED_GROUP,
      }),
    );

    expectNoGroupDelivery(groupHistories, RESTRICTED_GROUP);
  });

  it("does not let one DM approval admit a different group sender", async () => {
    const { handler, groupHistories } = createHandler({ groupAllowFrom: [] });
    await approveDirectSender(handler, { sourceNumber: PAIRED_PHONE });

    await handler(
      receive({
        sourceNumber: UNPAIRED_PHONE,
        message: "/status",
        groupId: RESTRICTED_GROUP,
      }),
    );

    expectNoGroupDelivery(groupHistories, RESTRICTED_GROUP);
  });

  it("still admits an explicit groupAllowFrom sender into that group's session", async () => {
    const { handler, cfg } = createHandler({
      groupAllowFrom: [OTHER_PHONE],
      mentionPatterns: ["@bot"],
    });
    await approveDirectSender(handler, { sourceNumber: PAIRED_PHONE });
    const groupId = "group-allowed";

    await handler(
      receive({
        sourceNumber: OTHER_PHONE,
        message: "/status",
        groupId,
      }),
    );

    expect(dispatchedSummaries()).toEqual([
      {
        chatType: "group",
        from: `group:${groupId}`,
        to: `group:${groupId}`,
        senderId: OTHER_PHONE,
        sessionKey: resolveAgentRoute({
          cfg,
          channel: "signal",
          accountId: "default",
          peer: { kind: "group", id: groupId },
        }).sessionKey,
        commandAuthorized: true,
        commandBody: "/status",
      },
    ]);
    const call = capture.calls[0];
    if (!call) {
      throw new Error("expected the allowlisted group sender to be dispatched");
    }
    expect(
      resolveCommandAuthorization({
        ctx: call.ctx,
        cfg: call.cfg,
        commandAuthorized: call.ctx.CommandAuthorized === true,
      }).isAuthorizedSender,
    ).toBe(true);
  });

  it("still admits a sender who is both DM-approved and explicitly group-allowlisted", async () => {
    const { handler, cfg } = createHandler({ groupAllowFrom: [PAIRED_PHONE] });
    await approveDirectSender(handler, { sourceNumber: PAIRED_PHONE });
    const groupId = "group-listed";

    await handler(
      receive({
        sourceNumber: PAIRED_PHONE,
        message: "hello from an allowlisted member",
        groupId,
      }),
    );

    const route = resolveAgentRoute({
      cfg,
      channel: "signal",
      accountId: "default",
      peer: { kind: "group", id: groupId },
    });
    expect(dispatchedSummaries()).toEqual([
      {
        chatType: "group",
        from: `group:${groupId}`,
        to: `group:${groupId}`,
        senderId: PAIRED_PHONE,
        sessionKey: route.sessionKey,
        commandAuthorized: true,
        commandBody: "hello from an allowlisted member",
      },
    ]);
  });

  it("still admits the DM-approved sender in a direct chat", async () => {
    const { handler, cfg } = createHandler({ groupAllowFrom: [] });
    const senderId = await approveDirectSender(handler, { sourceNumber: PAIRED_PHONE });

    await handler(receive({ sourceNumber: PAIRED_PHONE, message: "/status" }));

    const route = resolveAgentRoute({
      cfg,
      channel: "signal",
      accountId: "default",
      peer: { kind: "direct", id: senderId },
    });
    expect(dispatchedSummaries()).toEqual([
      {
        chatType: "direct",
        from: `signal:${PAIRED_PHONE}`,
        to: PAIRED_PHONE,
        senderId: PAIRED_PHONE,
        sessionKey: route.sessionKey,
        commandAuthorized: true,
        commandBody: "/status",
      },
    ]);
    const call = capture.calls[0];
    if (!call) {
      throw new Error("expected the paired DM sender to be dispatched");
    }
    expect(
      resolveCommandAuthorization({
        ctx: call.ctx,
        cfg: call.cfg,
        commandAuthorized: call.ctx.CommandAuthorized === true,
      }).isAuthorizedSender,
    ).toBe(true);
  });
});
