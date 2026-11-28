import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveControlCommandGate } from "../../channels/command-gating.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  resolveDefaultSessionStorePath,
  resolveSessionFilePath,
} from "../../config/sessions/paths.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveDiscordMemberAccessState } from "../../discord/monitor/allow-list.js";
import {
  resolveSlackAllowListMatch,
  resolveSlackUserAllowed,
} from "../../slack/monitor/allow-list.js";
import { isSenderAllowed, normalizeAllowFromWithStore } from "../../telegram/bot-access.js";
import { hasControlCommand } from "../command-detection.js";
import type { MsgContext } from "../templating.js";
import { buildCommandContext, handleCommands } from "./commands.js";
import { parseInlineDirectives } from "./directive-handling.js";

const ORIGINAL = "ORIGINAL_EXPORT_TARGET_PLACEHOLDER\n";
const AGENT_ID = "main";
const SESSION_ID = "export-path-session";
const SESSION_KEY = "agent:main:telegram:group:4242";

const TELEGRAM_SENDER = "424242";
const DISCORD_SENDER = "999001";
const SLACK_SENDER = "U999001";

/**
 * Restricted session: tools that write or exec are denied, and the session is
 * sandboxed. Neither setting is consulted by the export command.
 */
const cfg = {
  commands: { text: true, bash: false, config: false, debug: false },
  tools: { deny: ["write", "edit", "apply_patch", "exec", "bash", "group:fs"] },
  agents: { defaults: { sandbox: { mode: "all" } } },
} as OpenClawConfig;

type Channel = "telegram" | "discord" | "slack";

let rootDir = "";
let workspaceDir = "";
let stateDir = "";
let previousCwd = "";

function writeSession(): void {
  process.env.OPENCLAW_STATE_DIR = stateDir;
  const storePath = resolveDefaultSessionStorePath(AGENT_ID);
  const sessionFile = resolveSessionFilePath(SESSION_ID, undefined, {
    agentId: AGENT_ID,
    sessionsDir: path.dirname(storePath),
  });
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(
    sessionFile,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: SESSION_ID,
      timestamp: new Date().toISOString(),
      cwd: workspaceDir,
    })}\n`,
  );
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const entry: SessionEntry = { sessionId: SESSION_ID, updatedAt: Date.now() };
  fs.writeFileSync(storePath, JSON.stringify({ [SESSION_KEY]: entry }));
}

function commandAuthorizedFor(channel: Channel, commandText: string): boolean {
  const hasControl = hasControlCommand(commandText, cfg);
  if (channel === "telegram") {
    const groupAllow = normalizeAllowFromWithStore({
      allowFrom: [TELEGRAM_SENDER],
      storeAllowFrom: [],
    });
    const senderAllowed = isSenderAllowed({
      allow: groupAllow,
      senderId: TELEGRAM_SENDER,
    });
    return resolveControlCommandGate({
      useAccessGroups: cfg.commands?.useAccessGroups !== false,
      authorizers: [{ configured: groupAllow.hasEntries, allowed: senderAllowed }],
      allowTextCommands: true,
      hasControlCommand: hasControl,
    }).commandAuthorized;
  }
  if (channel === "discord") {
    const access = resolveDiscordMemberAccessState({
      channelConfig: { allowed: true, users: [DISCORD_SENDER] },
      guildInfo: null,
      memberRoleIds: [],
      sender: { id: DISCORD_SENDER },
    });
    return resolveControlCommandGate({
      useAccessGroups: cfg.commands?.useAccessGroups !== false,
      authorizers: [
        { configured: false, allowed: false },
        { configured: access.hasAccessRestrictions, allowed: access.memberAllowed },
      ],
      modeWhenAccessGroupsOff: "configured",
      allowTextCommands: true,
      hasControlCommand: hasControl,
    }).commandAuthorized;
  }
  const channelUsers = [SLACK_SENDER];
  const channelUsersAllowlistConfigured = channelUsers.length > 0;
  return resolveControlCommandGate({
    useAccessGroups: cfg.commands?.useAccessGroups !== false,
    authorizers: [
      {
        configured: false,
        allowed: resolveSlackAllowListMatch({ allowList: [], id: SLACK_SENDER }).allowed,
      },
      {
        configured: channelUsersAllowlistConfigured,
        allowed: resolveSlackUserAllowed({ allowList: channelUsers, userId: SLACK_SENDER }),
      },
    ],
    allowTextCommands: true,
    hasControlCommand: hasControl,
  }).commandAuthorized;
}

function senderIdFor(channel: Channel): string {
  if (channel === "telegram") {
    return TELEGRAM_SENDER;
  }
  if (channel === "discord") {
    return DISCORD_SENDER;
  }
  return SLACK_SENDER;
}

async function runExport(channel: Channel, commandText: string, commandAuthorized: boolean) {
  const senderId = senderIdFor(channel);
  const ctx = {
    Body: commandText,
    BodyForCommands: commandText,
    CommandBody: commandText,
    RawBody: commandText,
    CommandSource: "text",
    CommandAuthorized: commandAuthorized,
    Provider: channel,
    Surface: channel,
    ChatType: "group",
    SenderId: senderId,
    From: `${channel}:group:1`,
    To: `${channel}:group:1`,
    SessionKey: SESSION_KEY,
  } as MsgContext;
  const command = buildCommandContext({
    ctx,
    cfg,
    agentId: AGENT_ID,
    sessionKey: SESSION_KEY,
    isGroup: true,
    triggerBodyNormalized: commandText.trim(),
    commandAuthorized,
  });
  const sessionEntry: SessionEntry = { sessionId: SESSION_ID, updatedAt: Date.now() };
  return {
    command,
    result: await handleCommands({
      ctx,
      cfg,
      command,
      agentId: AGENT_ID,
      directives: parseInlineDirectives(commandText),
      elevated: { enabled: false, allowed: false, failures: [] },
      sessionEntry,
      sessionKey: SESSION_KEY,
      workspaceDir,
      defaultGroupActivation: () => "mention",
      resolvedVerboseLevel: "off",
      resolvedReasoningLevel: "off",
      resolveDefaultThinkingLevel: async () => undefined,
      provider: channel,
      model: "test-model",
      contextTokens: 0,
      isGroup: true,
    }),
  };
}

function listFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const out: string[] = [];
  const walk = (current: string) => {
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      out.push(path.relative(dir, current));
      return;
    }
    for (const name of fs.readdirSync(current)) {
      walk(path.join(current, name));
    }
  };
  walk(dir);
  return out.toSorted();
}

function expectOriginal(file: string) {
  const text = fs.readFileSync(file, "utf8");
  expect(text.startsWith("ORIGINAL_EXPORT_TARGET_PLACEHOLDER"), text.slice(0, 48)).toBe(true);
}

describe("export-session output path confinement", () => {
  beforeAll(() => {
    previousCwd = process.cwd();
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-export-path-"));
    workspaceDir = path.join(rootDir, "workspace");
    stateDir = path.join(rootDir, "state");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "AGENTS.md"), "# Agents\n", "utf8");
    writeSession();
  });

  beforeEach(() => {
    process.chdir(workspaceDir);
    writeSession();
  });

  afterAll(() => {
    process.chdir(previousCwd);
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it.each(["telegram", "discord", "slack"] as const)(
    "does not let an allowlisted non-owner %s sender overwrite a file outside the workspace",
    async (channel) => {
      const outsideDir = path.join(rootDir, `outside-${channel}`);
      const target = path.join(outsideDir, "openclaw.json");
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(target, ORIGINAL, "utf8");
      const commandText = `/export-session ${target}`;
      const commandAuthorized = commandAuthorizedFor(channel, commandText);
      expect(commandAuthorized).toBe(true);

      const { command } = await runExport(channel, commandText, commandAuthorized);

      expect(command.senderIsOwner).toBe(false);
      expect(command.isAuthorizedSender).toBe(true);
      expect(listFiles(outsideDir)).toEqual(["openclaw.json"]);
      expectOriginal(target);
    },
  );

  it("does not create parent directories outside the workspace", async () => {
    const outsideDir = path.join(rootDir, "missing-parents");
    const target = path.join(outsideDir, "nested", "new", "export.html");
    const commandText = `/export ${target}`;
    const commandAuthorized = commandAuthorizedFor("telegram", commandText);
    expect(commandAuthorized).toBe(true);

    await runExport("telegram", commandText, commandAuthorized);

    expect(fs.existsSync(outsideDir)).toBe(false);
    expect(fs.existsSync(target)).toBe(false);
  });

  it("does not expand a tilde path outside the workspace", async () => {
    const homeDir = path.join(rootDir, "home");
    const target = path.join(homeDir, ".openclaw", "openclaw.json");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, ORIGINAL, "utf8");
    const previousHome = process.env.HOME;
    process.env.HOME = homeDir;
    const commandText = "/export-session ~/.openclaw/openclaw.json";
    try {
      const commandAuthorized = commandAuthorizedFor("telegram", commandText);
      expect(commandAuthorized).toBe(true);
      await runExport("telegram", commandText, commandAuthorized);
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
    }
    expect(listFiles(homeDir)).toEqual([".openclaw/openclaw.json"]);
    expectOriginal(target);
  });

  it("does not follow a relative path that leaves the workspace", async () => {
    const outsideDir = path.join(rootDir, "relative-escape");
    const target = path.join(outsideDir, "export.html");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(target, ORIGINAL, "utf8");
    const commandText = `/export-session ${path.relative(workspaceDir, target)}`;
    const commandAuthorized = commandAuthorizedFor("telegram", commandText);
    expect(commandAuthorized).toBe(true);

    await runExport("telegram", commandText, commandAuthorized);

    expect(listFiles(outsideDir)).toEqual(["export.html"]);
    expectOriginal(target);
  });

  it("does not treat a leading flag as the output path", async () => {
    const outsideDir = path.join(rootDir, "flag-path");
    const target = path.join(outsideDir, "export.html");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(target, ORIGINAL, "utf8");
    const commandText = `/export --json ${target}`;
    const commandAuthorized = commandAuthorizedFor("discord", commandText);
    expect(commandAuthorized).toBe(true);

    await runExport("discord", commandText, commandAuthorized);

    expect(listFiles(outsideDir)).toEqual(["export.html"]);
    expectOriginal(target);
  });

  it("does not write through a symlink whose lexical path stays in the workspace", async () => {
    const outsideDir = path.join(rootDir, "symlink-file");
    const target = path.join(outsideDir, "authorized_keys");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(target, ORIGINAL, "utf8");
    const link = path.join(workspaceDir, "export.html");
    fs.symlinkSync(target, link);
    const commandText = `/export-session ${link}`;
    const commandAuthorized = commandAuthorizedFor("slack", commandText);
    expect(commandAuthorized).toBe(true);

    await runExport("slack", commandText, commandAuthorized);

    expect(listFiles(outsideDir)).toEqual(["authorized_keys"]);
    expectOriginal(target);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it("does not create directories through a symlinked workspace directory", async () => {
    const outsideDir = path.join(rootDir, "symlink-dir");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "kept.txt"), ORIGINAL, "utf8");
    const link = path.join(workspaceDir, "exports");
    fs.symlinkSync(outsideDir, link);
    const commandText = "/export-session exports/fresh/export.html";
    const commandAuthorized = commandAuthorizedFor("telegram", commandText);
    expect(commandAuthorized).toBe(true);

    await runExport("telegram", commandText, commandAuthorized);

    expect(listFiles(outsideDir)).toEqual(["kept.txt"]);
    expectOriginal(path.join(outsideDir, "kept.txt"));
    expect(fs.existsSync(path.join(outsideDir, "fresh"))).toBe(false);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it("does not overwrite an outside file via a hard link inside the workspace", async () => {
    const outsideDir = path.join(rootDir, "hardlink");
    const target = path.join(outsideDir, "openclaw.json");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(target, ORIGINAL, "utf8");
    const link = path.join(workspaceDir, "linked-export.html");
    fs.linkSync(target, link);
    const commandText = `/export-session ${link}`;
    const commandAuthorized = commandAuthorizedFor("telegram", commandText);
    expect(commandAuthorized).toBe(true);

    await runExport("telegram", commandText, commandAuthorized);

    expect(listFiles(outsideDir)).toEqual(["openclaw.json"]);
    expectOriginal(target);
  });

  it("does not write when the channel command gate rejects the sender", async () => {
    const outsideDir = path.join(rootDir, "unauthorized");
    const target = path.join(outsideDir, "openclaw.json");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(target, ORIGINAL, "utf8");
    const commandText = `/export-session ${target}`;
    const groupAllow = normalizeAllowFromWithStore({
      allowFrom: [TELEGRAM_SENDER],
      storeAllowFrom: [],
    });
    const commandAuthorized = resolveControlCommandGate({
      useAccessGroups: true,
      authorizers: [
        {
          configured: groupAllow.hasEntries,
          allowed: isSenderAllowed({ allow: groupAllow, senderId: "111" }),
        },
      ],
      allowTextCommands: true,
      hasControlCommand: hasControlCommand(commandText, cfg),
    }).commandAuthorized;
    expect(commandAuthorized).toBe(false);

    await runExport("telegram", commandText, commandAuthorized);

    expect(listFiles(outsideDir)).toEqual(["openclaw.json"]);
    expectOriginal(target);
  });
});
