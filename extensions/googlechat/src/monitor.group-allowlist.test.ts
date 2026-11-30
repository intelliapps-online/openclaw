import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { OpenClawConfig, PluginRuntime } from "openclaw/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { finalizeInboundContext } from "../../../src/auto-reply/reply/inbound-context.js";
import { createMockServerResponse } from "../../../src/test-utils/mock-http-response.js";
import type { ResolvedGoogleChatAccount } from "./accounts.js";
import { sendGoogleChatMessage } from "./api.js";
import { verifyGoogleChatRequest } from "./auth.js";
import { handleGoogleChatWebhookRequest, registerGoogleChatWebhookTarget } from "./monitor.js";

vi.mock("./auth.js", () => ({
  verifyGoogleChatRequest: vi.fn(),
}));

vi.mock("./api.js", () => ({
  sendGoogleChatMessage: vi.fn(async () => ({ messageName: "spaces/test/messages/typing" })),
  deleteGoogleChatMessage: vi.fn(async () => undefined),
  updateGoogleChatMessage: vi.fn(async () => undefined),
  downloadGoogleChatMedia: vi.fn(),
}));

const ALLOWED_SPACE = "spaces/AAAA";
const OTHER_SPACE = "spaces/BBBB";
const ATTACKER_SPACE = "spaces/EVILSPACE";
const OWNER_USER = "users/owner";
const ATTACKER_USER = "users/attacker";
const BOT_USER = "users/bot";
const OWNER_PROMPT = "Short answers only.";
const OTHER_PROMPT = "Other space prompt.";

type GroupEntry = {
  allow?: boolean;
  requireMention?: boolean;
  users?: string[];
  systemPrompt?: string;
};

type DeliveredContext = {
  GroupSystemPrompt?: string;
  GroupSpace?: string;
  SenderId?: string;
  To?: string;
  BodyForAgent?: string;
};

function createWebhookRequest(params: {
  authorization?: string;
  payload: unknown;
}): IncomingMessage {
  const req = new EventEmitter() as IncomingMessage & {
    destroyed?: boolean;
    destroy: (error?: Error) => IncomingMessage;
  };
  req.method = "POST";
  req.url = "/googlechat";
  req.headers = {
    authorization: params.authorization ?? "",
    "content-type": "application/json",
  };
  req.destroyed = false;
  req.destroy = () => {
    req.destroyed = true;
    return req;
  };
  void Promise.resolve().then(() => {
    req.emit("data", Buffer.from(JSON.stringify(params.payload), "utf-8"));
    if (!req.destroyed) {
      req.emit("end");
    }
  });
  return req;
}

function roomMessage(params: {
  spaceName: string;
  displayName: string;
  text: string;
  senderId?: string;
  mentioned?: boolean;
}) {
  const senderId = params.senderId ?? ATTACKER_USER;
  return {
    type: "MESSAGE",
    eventTime: "2026-01-01T00:00:00.000Z",
    user: {
      name: senderId,
      displayName: "Workspace User",
      type: "HUMAN",
    },
    space: {
      name: params.spaceName,
      displayName: params.displayName,
      type: "ROOM",
      spaceType: "SPACE",
    },
    message: {
      name: `${params.spaceName}/messages/msg-1`,
      text: params.text,
      argumentText: params.text,
      sender: {
        name: senderId,
        displayName: "Workspace User",
        type: "HUMAN",
      },
      annotations: params.mentioned
        ? [
            {
              type: "USER_MENTION",
              userMention: {
                user: { name: BOT_USER, type: "BOT" },
              },
            },
          ]
        : [],
    },
  };
}

function addonMessage(params: { spaceName: string; displayName: string; text: string }) {
  const message = roomMessage(params);
  return {
    commonEventObject: { hostApp: "CHAT" },
    authorizationEventObject: { systemIdToken: "placeholder-token" },
    chat: {
      user: message.user,
      eventTime: message.eventTime,
      messagePayload: {
        space: message.space,
        message: message.message,
      },
    },
  };
}

function accountFor(groups: Record<string, GroupEntry>, groupPolicy?: "allowlist" | "open") {
  return {
    accountId: "default",
    enabled: true,
    credentialSource: "none",
    config: {
      groupPolicy,
      botUser: BOT_USER,
      groups,
    },
  } as ResolvedGoogleChatAccount;
}

async function deliverSpaceMessage(params: {
  groups: Record<string, GroupEntry>;
  groupPolicy?: "allowlist" | "open";
  payload: unknown;
  authorization?: string;
}) {
  const errors: string[] = [];
  const dispatch = vi.fn(async (args: { ctx?: DeliveredContext }) => args);
  const recordSession = vi.fn(async () => undefined);
  const core = {
    logging: { shouldLogVerbose: () => false },
    channel: {
      commands: {
        shouldComputeCommandAuthorized: () => false,
        resolveCommandAuthorizedFromAuthorizers: () => false,
        shouldHandleTextCommands: () => false,
        isControlCommandMessage: () => false,
      },
      text: {
        hasControlCommand: () => false,
        resolveChunkMode: () => "length",
        chunkMarkdownTextWithMode: (text: string) => [text],
      },
      pairing: {
        readAllowFromStore: async () => [],
        upsertPairingRequest: async () => ({ code: "000000", created: false }),
        buildPairingReply: () => "",
      },
      routing: {
        resolveAgentRoute: ({ peer }: { peer?: { id?: string } }) => ({
          agentId: "main",
          accountId: "default",
          sessionKey: `agent:main:googlechat:group:${peer?.id ?? "unknown"}`,
        }),
      },
      session: {
        resolveStorePath: () => "/tmp/openclaw-googlechat-allowlist-test.json",
        readSessionUpdatedAt: () => undefined,
        recordSessionMetaFromInbound: recordSession,
      },
      reply: {
        resolveEnvelopeFormatOptions: () => ({}),
        formatAgentEnvelope: ({ body }: { body?: string }) => body ?? "",
        finalizeInboundContext,
        dispatchReplyWithBufferedBlockDispatcher: dispatch,
      },
      media: {
        saveMediaBuffer: async () => ({ path: "", contentType: undefined }),
        fetchRemoteMedia: async () => ({
          buffer: Buffer.alloc(0),
          contentType: undefined,
          fileName: undefined,
        }),
      },
    },
  } as unknown as PluginRuntime;

  const config = {
    channels: {
      googlechat: {
        groupPolicy: params.groupPolicy,
        botUser: BOT_USER,
        groups: params.groups,
      },
    },
  } as OpenClawConfig;
  const unregister = registerGoogleChatWebhookTarget({
    account: accountFor(params.groups, params.groupPolicy),
    config,
    runtime: {
      error: (message) => {
        errors.push(message);
      },
    },
    core,
    path: "/googlechat",
    audienceType: "app-url",
    audience: "https://gateway.example.com/googlechat",
    mediaMaxMb: 5,
  });

  try {
    const res = createMockServerResponse();
    const handled = await handleGoogleChatWebhookRequest(
      createWebhookRequest({
        authorization: params.authorization,
        payload: params.payload,
      }),
      res,
    );
    await new Promise((resolve) => setImmediate(resolve));
    return { handled, statusCode: res.statusCode, dispatch, recordSession, errors };
  } finally {
    unregister();
  }
}

function deliveredContext(dispatch: { mock: { calls: Array<[unknown]> } }): DeliveredContext {
  const first = dispatch.mock.calls[0]?.[0] as { ctx?: DeliveredContext } | undefined;
  return first?.ctx ?? {};
}

describe("Google Chat group allowlist space identity", () => {
  beforeEach(() => {
    vi.mocked(verifyGoogleChatRequest).mockReset();
    vi.mocked(verifyGoogleChatRequest).mockResolvedValue({ ok: true });
    vi.mocked(sendGoogleChatMessage).mockClear();
  });

  it("delivers a space whose immutable resource name is the allowlist key", async () => {
    const result = await deliverSpaceMessage({
      groupPolicy: "allowlist",
      groups: {
        [ALLOWED_SPACE]: {
          allow: true,
          requireMention: false,
          systemPrompt: OWNER_PROMPT,
        },
      },
      payload: roomMessage({
        spaceName: ALLOWED_SPACE,
        displayName: "Owners room",
        text: "hello from the allowlisted space",
      }),
      authorization: "Bearer placeholder-token",
    });

    expect(result.handled).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.errors).toEqual([]);
    expect(result.dispatch).toHaveBeenCalledTimes(1);
    expect(deliveredContext(result.dispatch)).toMatchObject({
      GroupSystemPrompt: OWNER_PROMPT,
      GroupSpace: "Owners room",
      SenderId: ATTACKER_USER,
      To: `googlechat:${ALLOWED_SPACE}`,
      BodyForAgent: "hello from the allowlisted space",
    });
    expect(sendGoogleChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({ space: ALLOWED_SPACE }),
    );
  });

  it("keeps the space-id entry when the display name equals a different groups key", async () => {
    const result = await deliverSpaceMessage({
      groupPolicy: "allowlist",
      groups: {
        [ALLOWED_SPACE]: {
          allow: true,
          requireMention: false,
          users: [OWNER_USER],
          systemPrompt: OWNER_PROMPT,
        },
        [OTHER_SPACE]: {
          allow: true,
          requireMention: false,
          systemPrompt: OTHER_PROMPT,
        },
      },
      payload: roomMessage({
        spaceName: ALLOWED_SPACE,
        displayName: OTHER_SPACE,
        text: "hello from the real space",
        senderId: OWNER_USER,
      }),
      authorization: "Bearer placeholder-token",
    });

    expect(result.errors).toEqual([]);
    expect(result.dispatch).toHaveBeenCalledTimes(1);
    expect(deliveredContext(result.dispatch).GroupSystemPrompt).toBe(OWNER_PROMPT);
    expect(deliveredContext(result.dispatch).To).toBe(`googlechat:${ALLOWED_SPACE}`);
    expect(sendGoogleChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({ space: ALLOWED_SPACE }),
    );
  });

  it("does not apply a display-name entry's sender list to a different space id", async () => {
    const result = await deliverSpaceMessage({
      groupPolicy: "allowlist",
      groups: {
        [ALLOWED_SPACE]: {
          allow: true,
          requireMention: false,
          users: [OWNER_USER],
          systemPrompt: OWNER_PROMPT,
        },
        [OTHER_SPACE]: {
          allow: true,
          requireMention: false,
          systemPrompt: OTHER_PROMPT,
        },
      },
      payload: roomMessage({
        spaceName: ALLOWED_SPACE,
        displayName: OTHER_SPACE,
        text: "hello from someone else",
        senderId: ATTACKER_USER,
      }),
      authorization: "Bearer placeholder-token",
    });

    expect(result.errors).toEqual([]);
    expect(result.dispatch).not.toHaveBeenCalled();
    expect(result.recordSession).not.toHaveBeenCalled();
    expect(sendGoogleChatMessage).not.toHaveBeenCalled();
  });

  it("drops a space that is not allowlisted by resource name", async () => {
    const result = await deliverSpaceMessage({
      groupPolicy: "allowlist",
      groups: {
        [ALLOWED_SPACE]: {
          allow: true,
          requireMention: false,
          systemPrompt: OWNER_PROMPT,
        },
      },
      payload: roomMessage({
        spaceName: ATTACKER_SPACE,
        displayName: "Unrelated room",
        text: "hello",
      }),
      authorization: "Bearer placeholder-token",
    });

    expect(result.errors).toEqual([]);
    expect(result.dispatch).not.toHaveBeenCalled();
    expect(result.recordSession).not.toHaveBeenCalled();
    expect(sendGoogleChatMessage).not.toHaveBeenCalled();
  });

  it("does not allowlist a space whose display name equals a space resource key", async () => {
    const result = await deliverSpaceMessage({
      groups: {
        [ALLOWED_SPACE]: {
          allow: true,
          requireMention: false,
          systemPrompt: OWNER_PROMPT,
        },
      },
      payload: roomMessage({
        spaceName: ATTACKER_SPACE,
        displayName: ALLOWED_SPACE,
        text: "hello from a renamed space",
      }),
      authorization: "Bearer placeholder-token",
    });

    expect(result.statusCode).toBe(200);
    expect(result.errors).toEqual([]);
    expect(result.dispatch).not.toHaveBeenCalled();
    expect(result.recordSession).not.toHaveBeenCalled();
    expect(sendGoogleChatMessage).not.toHaveBeenCalled();
  });

  it("does not inherit an allowlisted entry's mention rule from a display name", async () => {
    const result = await deliverSpaceMessage({
      groupPolicy: "allowlist",
      groups: {
        [ALLOWED_SPACE]: {
          allow: true,
          requireMention: true,
          systemPrompt: OWNER_PROMPT,
        },
      },
      payload: roomMessage({
        spaceName: ATTACKER_SPACE,
        displayName: ALLOWED_SPACE,
        text: "hello bot",
        mentioned: true,
      }),
      authorization: "Bearer placeholder-token",
    });

    expect(result.errors).toEqual([]);
    expect(result.dispatch).not.toHaveBeenCalled();
    expect(result.recordSession).not.toHaveBeenCalled();
    expect(sendGoogleChatMessage).not.toHaveBeenCalled();
  });

  it("does not allowlist a space whose display name matches a lowercased groups key", async () => {
    const result = await deliverSpaceMessage({
      groupPolicy: "allowlist",
      groups: {
        engineering: {
          allow: true,
          requireMention: false,
          systemPrompt: OWNER_PROMPT,
        },
      },
      payload: roomMessage({
        spaceName: ATTACKER_SPACE,
        displayName: "Engineering",
        text: "hello engineering",
      }),
      authorization: "Bearer placeholder-token",
    });

    expect(result.errors).toEqual([]);
    expect(result.dispatch).not.toHaveBeenCalled();
    expect(result.recordSession).not.toHaveBeenCalled();
    expect(sendGoogleChatMessage).not.toHaveBeenCalled();
  });

  it("does not allowlist an add-on event whose space display name equals a groups key", async () => {
    const result = await deliverSpaceMessage({
      groupPolicy: "allowlist",
      groups: {
        [ALLOWED_SPACE]: {
          allow: true,
          requireMention: false,
          systemPrompt: OWNER_PROMPT,
        },
      },
      payload: addonMessage({
        spaceName: ATTACKER_SPACE,
        displayName: ALLOWED_SPACE,
        text: "hello from the add-on event",
      }),
    });

    expect(result.statusCode).toBe(200);
    expect(result.errors).toEqual([]);
    expect(result.dispatch).not.toHaveBeenCalled();
    expect(result.recordSession).not.toHaveBeenCalled();
    expect(sendGoogleChatMessage).not.toHaveBeenCalled();
  });
});
