import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig, PluginRuntime, RuntimeEnv } from "openclaw/plugin-sdk";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  isControlCommandMessage,
  shouldComputeCommandAuthorized,
} from "../../../src/auto-reply/command-detection.ts";
import { resolveCommandAuthorizedFromAuthorizers } from "../../../src/channels/command-gating.ts";
import { monitorZalouserProvider } from "./monitor.ts";
import { setZalouserRuntime } from "./runtime.ts";
import type { ResolvedZalouserAccount } from "./types.ts";

/**
 * Stand-in for the zca-cli v0.0.33 binary OpenClaw spawns (`zca group list -j`
 * and `zca listen -r -k`). The published linux build is a Bun bundle; the
 * mappings below are the ones that bundle actually runs:
 *
 * - `group list -j` prints `{ groupId, name, memberCount }` from
 *   `getGroupInfo` (`gridInfoMap[id].name`).
 * - On connect, `listen` caches that same name per group id
 *   (`fetchAndCacheContacts` -> `cache.groups[groupId].name`).
 * - Each raw message line sets `metadata.threadName` to
 *   `getGroupName(message.threadId)`, `metadata.isGroup` from
 *   `ThreadType.Group` (1), and `metadata.fromId` from `message.data.uidFrom`.
 *   Group `threadId` is `data.idTo` (the group id), not the sender.
 *
 * The directory is the post-rename state: a member can change the group title
 * (Zalo Help, "Đổi tên và ảnh đại diện nhóm"), and the next `getGroupInfo`
 * returns that title as `name`.
 */
const ZCA_STUB = `#!/usr/bin/env node
const fs = require("node:fs");

const args = process.argv.slice(2);
let index = 0;
if (args[0] === "--profile") index = 2;
const command = args.slice(index);
const directory = JSON.parse(process.env.ZCA_TEST_GROUPS || "[]");

function writeStdout(text) {
  fs.writeSync(1, text);
}

if (command[0] === "group" && command[1] === "list") {
  if (process.env.ZCA_TEST_GROUP_LIST_FAIL === "1") {
    fs.writeSync(2, "group list failed\\n");
    process.exit(1);
  }
  const payload = directory.map((group) => ({
    groupId: group.groupId,
    name: group.name,
    memberCount: group.memberCount ?? 2,
  }));
  writeStdout(JSON.stringify(payload));
  process.exit(0);
}

if (command[0] === "listen") {
  const message = JSON.parse(process.env.ZCA_TEST_MESSAGE || "{}");
  const group = directory.find((entry) => entry.groupId === message.threadId);
  const threadName = group ? group.name : null;
  const payload = {
    threadId: message.threadId,
    msgId: "msg-1",
    type: 1,
    content: message.content,
    msgType: "webchat",
    timestamp: Math.floor(Date.now() / 1000),
    metadata: {
      isGroup: true,
      threadName,
      senderName: message.senderName,
      threadId: message.threadId,
      fromId: message.fromId,
    },
    raw: {
      threadId: message.threadId,
      type: 1,
      isSelf: false,
      data: {
        content: message.content,
        uidFrom: message.fromId,
        idTo: message.threadId,
        dName: message.senderName,
        msgType: "webchat",
      },
    },
  };
  setTimeout(() => {
    writeStdout(JSON.stringify(payload) + "\\n");
  }, 50);
  setInterval(() => {}, 1000);
} else {
  fs.writeSync(2, "unexpected zca command\\n");
  process.exit(1);
}
`;

const ALLOWED_GROUP_ID = "111111111";
const ATTACKER_GROUP_ID = "222222222";
const SENDER_ID = "333333333";

type GroupDirectoryEntry = { groupId: string; name: string };

let zcaBinDir = "";

beforeAll(() => {
  zcaBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "zca-allowlist-"));
  const zcaPath = path.join(zcaBinDir, "zca");
  fs.writeFileSync(zcaPath, ZCA_STUB, { mode: 0o755 });
  execFileSync("node", ["--check", zcaPath], { stdio: "pipe" });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function createRuntime(): {
  runtime: PluginRuntime;
  dispatch: ReturnType<typeof vi.fn>;
  recordInboundSession: ReturnType<typeof vi.fn>;
} {
  const dispatch = vi.fn(async () => undefined);
  const recordInboundSession = vi.fn(async () => undefined);
  const runtime = {
    version: "test",
    logging: {
      shouldLogVerbose: () => true,
    },
    channel: {
      commands: {
        isControlCommandMessage,
        shouldComputeCommandAuthorized,
        resolveCommandAuthorizedFromAuthorizers,
      },
      pairing: {
        readAllowFromStore: async () => [],
      },
      routing: {
        resolveAgentRoute: () => ({
          agentId: "main",
          accountId: "default",
          sessionKey: "agent:main:zalouser:group:test",
        }),
      },
      session: {
        resolveStorePath: () => "/tmp/zalouser-allowlist-sessions.json",
        readSessionUpdatedAt: () => undefined,
        recordInboundSession,
      },
      reply: {
        resolveEnvelopeFormatOptions: () => ({ template: "channel+name+time" }),
        formatAgentEnvelope: (opts: { body: string }) => opts.body,
        finalizeInboundContext: (ctx: Record<string, unknown>) => ctx,
        dispatchReplyWithBufferedBlockDispatcher: dispatch,
      },
      text: {
        resolveMarkdownTableMode: () => "code",
        convertMarkdownTables: (text: string) => text,
        resolveChunkMode: () => "length",
        chunkMarkdownTextWithMode: (text: string) => [text],
      },
    },
  } as unknown as PluginRuntime;
  return { runtime, dispatch, recordInboundSession };
}

async function deliverGroupMessage(params: {
  groups: Record<string, { allow?: boolean }>;
  directory: GroupDirectoryEntry[];
  threadId: string;
  groupListFails?: boolean;
}): Promise<{
  dispatchedChatIds: string[];
  recordedSession: boolean;
  logs: string[];
}> {
  const logs: string[] = [];
  const errors: string[] = [];
  const { runtime, dispatch, recordInboundSession } = createRuntime();
  setZalouserRuntime(runtime);

  vi.stubEnv("ZCA_TEST_GROUPS", JSON.stringify(params.directory));
  vi.stubEnv(
    "ZCA_TEST_MESSAGE",
    JSON.stringify({
      threadId: params.threadId,
      content: "hello from the group",
      fromId: SENDER_ID,
      senderName: "Other Member",
    }),
  );
  vi.stubEnv("ZCA_TEST_GROUP_LIST_FAIL", params.groupListFails ? "1" : "");
  vi.stubEnv("PATH", `${zcaBinDir}${path.delimiter}${process.env.PATH ?? ""}`);

  const groups = params.groups;
  const config = {
    channels: {
      zalouser: {
        groupPolicy: "allowlist",
        groups,
      },
    },
  } as OpenClawConfig;
  const account: ResolvedZalouserAccount = {
    accountId: "default",
    enabled: true,
    profile: "default",
    authenticated: true,
    config: {
      groupPolicy: "allowlist",
      groups,
    },
  };
  const runtimeEnv: RuntimeEnv = {
    log: (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    },
    error: (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    },
    exit: () => undefined,
  };
  const abort = new AbortController();
  const stopped = monitorZalouserProvider({
    account,
    config,
    runtime: runtimeEnv,
    abortSignal: abort.signal,
  });

  try {
    await vi.waitFor(
      () => {
        const dropped = logs.some((line) => line.includes("not allowlisted"));
        const failed = errors.some((line) => line.includes("Failed to process message"));
        if (failed) {
          throw new Error(errors.join("\n"));
        }
        if (
          !dropped &&
          dispatch.mock.calls.length === 0 &&
          recordInboundSession.mock.calls.length === 0
        ) {
          throw new Error("still waiting for the listener");
        }
      },
      { timeout: 8000, interval: 20 },
    );
  } finally {
    abort.abort();
    await stopped;
  }

  const dispatchedChatIds = dispatch.mock.calls.map((call) => {
    const ctx = (call[0] as { ctx?: { From?: string; OriginatingTo?: string } }).ctx;
    return `${ctx?.From ?? ""}|${ctx?.OriginatingTo ?? ""}`;
  });
  return {
    dispatchedChatIds,
    recordedSession: recordInboundSession.mock.calls.length > 0,
    logs,
  };
}

describe("zalouser group allowlist", () => {
  it("drops a different group whose live title is the allowlisted group id", async () => {
    const result = await deliverGroupMessage({
      groups: { [ALLOWED_GROUP_ID]: { allow: true } },
      directory: [
        { groupId: ALLOWED_GROUP_ID, name: "Work Chat" },
        { groupId: ATTACKER_GROUP_ID, name: ALLOWED_GROUP_ID },
      ],
      threadId: ATTACKER_GROUP_ID,
    });

    expect(result.dispatchedChatIds).toEqual([]);
    expect(result.recordedSession).toBe(false);
    expect(result.logs.some((line) => line.includes(`drop group ${ATTACKER_GROUP_ID}`))).toBe(true);
  });

  it("drops a different group that copies an allowlisted title after startup id resolution", async () => {
    const result = await deliverGroupMessage({
      groups: { "Work Chat": { allow: true } },
      directory: [
        { groupId: ALLOWED_GROUP_ID, name: "Work Chat" },
        { groupId: ATTACKER_GROUP_ID, name: "Work Chat" },
      ],
      threadId: ATTACKER_GROUP_ID,
    });

    expect(result.dispatchedChatIds).toEqual([]);
    expect(result.recordedSession).toBe(false);
    expect(result.logs.some((line) => line.includes(`drop group ${ATTACKER_GROUP_ID}`))).toBe(true);
  });

  it("drops a different group whose title slug matches an allowlist key", async () => {
    const result = await deliverGroupMessage({
      groups: { "work-chat": { allow: true } },
      directory: [
        { groupId: ALLOWED_GROUP_ID, name: "Work Chat" },
        { groupId: ATTACKER_GROUP_ID, name: "Work Chat" },
      ],
      threadId: ATTACKER_GROUP_ID,
    });

    expect(result.dispatchedChatIds).toEqual([]);
    expect(result.recordedSession).toBe(false);
    expect(result.logs.some((line) => line.includes(`drop group ${ATTACKER_GROUP_ID}`))).toBe(true);
  });

  it("drops a different group whose title equals a group-prefixed allowlist key", async () => {
    const result = await deliverGroupMessage({
      groups: { [`group:${ALLOWED_GROUP_ID}`]: { allow: true } },
      directory: [
        { groupId: ALLOWED_GROUP_ID, name: "Work Chat" },
        { groupId: ATTACKER_GROUP_ID, name: `group:${ALLOWED_GROUP_ID}` },
      ],
      threadId: ATTACKER_GROUP_ID,
    });

    expect(result.dispatchedChatIds).toEqual([]);
    expect(result.recordedSession).toBe(false);
    expect(result.logs.some((line) => line.includes(`drop group ${ATTACKER_GROUP_ID}`))).toBe(true);
  });

  it("drops a title match when startup group resolution fails and the title key remains", async () => {
    const result = await deliverGroupMessage({
      groups: { "Work Chat": { allow: true } },
      directory: [
        { groupId: ALLOWED_GROUP_ID, name: "Work Chat" },
        { groupId: ATTACKER_GROUP_ID, name: "Work Chat" },
      ],
      threadId: ATTACKER_GROUP_ID,
      groupListFails: true,
    });

    expect(result.dispatchedChatIds).toEqual([]);
    expect(result.recordedSession).toBe(false);
    expect(result.logs.some((line) => line.includes(`drop group ${ATTACKER_GROUP_ID}`))).toBe(true);
  });

  it("delivers a message from the allowlisted group id itself", async () => {
    const result = await deliverGroupMessage({
      groups: { [ALLOWED_GROUP_ID]: { allow: true } },
      directory: [
        { groupId: ALLOWED_GROUP_ID, name: "Work Chat" },
        { groupId: ATTACKER_GROUP_ID, name: "Other Room" },
      ],
      threadId: ALLOWED_GROUP_ID,
    });

    expect(result.recordedSession).toBe(true);
    expect(result.dispatchedChatIds).toEqual([
      `zalouser:group:${ALLOWED_GROUP_ID}|zalouser:${ALLOWED_GROUP_ID}`,
    ]);
  });
});
