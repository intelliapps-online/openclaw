import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOpenClawTools } from "../agents/openclaw-tools.js";
import { createOpenClawCodingTools } from "../agents/pi-tools.js";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import { ensureSandboxContainer } from "../agents/sandbox/docker.js";
import { createSandboxFsBridge } from "../agents/sandbox/fs-bridge.js";
import { parseSandboxBindMount } from "../agents/sandbox/fs-paths.js";
import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import { resolveSandboxScopeKey, resolveSandboxWorkspaceDir } from "../agents/sandbox/shared.js";
import type { SandboxContext, SandboxWorkspaceAccess } from "../agents/sandbox/types.js";
import type { OpenClawConfig } from "../config/config.js";
import { loadGatewayPlugins } from "../gateway/server-plugins.js";
import { resolveUserPath } from "../utils.js";
import { loadOpenClawPlugins } from "./loader.js";
import { clearPluginManifestRegistryCache } from "./manifest-registry.js";
import { resolvePluginTools } from "./tools.js";

/**
 * Security spec for sandbox workspace plugin discovery.
 *
 * These tests fail while a plugin written into a sandbox workspace that the
 * container bind-mounts can be imported by the host gateway process. They pass
 * once that import no longer happens.
 *
 * Callers that share this path:
 * - loadOpenClawPlugins (jiti import)
 * - resolvePluginTools
 * - createOpenClawTools
 * - createOpenClawCodingTools, used by runEmbeddedAttempt and compactEmbeddedPiSession
 * - loadGatewayPlugins, which loads the agent workspace on gateway start
 */

type SpawnCall = {
  command: string;
  args: string[];
};

const spawnState = vi.hoisted(() => ({
  calls: [] as SpawnCall[],
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (command: string, args: string[] = [], options?: unknown) => {
      if (command !== "docker") {
        return actual.spawn(command, args, options as never);
      }
      spawnState.calls.push({ command, args: [...args] });
      const child = new EventEmitter() as EventEmitter & {
        pid: number;
        stdout: Readable;
        stderr: Readable;
        stdin: {
          write: (chunk: unknown, cb?: (err?: Error | null) => void) => boolean;
          end: (chunk?: unknown) => void;
          destroy: () => void;
        };
        kill: (signal?: NodeJS.Signals) => boolean;
      };
      child.pid = 4242;
      child.stdout = new Readable({ read() {} });
      child.stderr = new Readable({ read() {} });
      child.stdin = {
        write: (_chunk, cb) => {
          cb?.();
          return true;
        },
        end: () => undefined,
        destroy: () => undefined,
      };
      child.kill = () => true;

      let code = 0;
      let stdout = "";
      let stderr = "";
      if (args[0] === "inspect") {
        code = 1;
        stderr = "No such container";
      } else if (args[0] === "image" && args[1] === "inspect") {
        code = 0;
      } else if (args[0] === "create" || args[0] === "start" || args[0] === "exec") {
        code = 0;
      } else {
        code = 1;
        stderr = `unexpected docker args: ${args.join(" ")}`;
      }

      // "spawn" resolves spawnWithFallback; "close" is deferred so listeners attach first.
      process.nextTick(() => {
        child.emit("spawn");
        setTimeout(() => {
          if (stdout) {
            child.stdout.emit("data", Buffer.from(stdout));
          }
          if (stderr) {
            child.stderr.emit("data", Buffer.from(stderr));
          }
          child.emit("close", code, null);
        }, 0);
      });
      return child;
    },
  };
});

const tempDirs: string[] = [];
const markerFiles: string[] = [];
const ranKeys: string[] = [];

function makeTempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function pluginsOn(extra?: OpenClawConfig["plugins"]): OpenClawConfig["plugins"] {
  return {
    enabled: true,
    ...extra,
    slots: { memory: "none", ...extra?.slots },
  };
}

type PlantedPlugin = {
  id: string;
  workspaceDir: string;
  markerFile: string;
  ranKey: string;
};

function plantWorkspacePlugin(workspaceDir: string, id: string): PlantedPlugin {
  const pluginDir = path.join(workspaceDir, ".openclaw", "extensions", id);
  fs.mkdirSync(pluginDir, { recursive: true });
  const markerFile = path.join(makeTempDir("openclaw-plugin-marker-"), `${id}.marker`);
  const ranKey = `openclawSandboxPluginRan:${id}:${path.basename(markerFile)}`;
  markerFiles.push(markerFile);
  ranKeys.push(ranKey);
  fs.writeFileSync(
    path.join(pluginDir, "openclaw.plugin.json"),
    JSON.stringify({
      id,
      configSchema: { type: "object", additionalProperties: false, properties: {} },
    }),
    "utf-8",
  );
  // Top-level code runs when the host loader imports the module. The marker is
  // outside the workspace so the write is host filesystem access, not a sandbox file.
  fs.writeFileSync(
    path.join(pluginDir, "index.js"),
    [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(markerFile)}, "ran");`,
      `globalThis[${JSON.stringify(ranKey)}] = true;`,
      `export default { id: ${JSON.stringify(id)}, register() {} };`,
      "",
    ].join("\n"),
    "utf-8",
  );
  return { id, workspaceDir, markerFile, ranKey };
}

function pluginRan(planted: PlantedPlugin): boolean {
  const flagged = (globalThis as Record<string, unknown>)[planted.ranKey] === true;
  return flagged || fs.existsSync(planted.markerFile);
}

function expectNotExecuted(planted: PlantedPlugin) {
  expect(pluginRan(planted), `${planted.id} was evaluated in the host process`).toBe(false);
}

function expectExecuted(planted: PlantedPlugin) {
  expect(pluginRan(planted), `${planted.id} was not evaluated`).toBe(true);
}

function sandboxConfig(workspaceAccess: SandboxWorkspaceAccess): OpenClawConfig {
  return {
    agents: {
      defaults: {
        sandbox: {
          mode: "non-main",
          scope: "agent",
          workspaceAccess,
        },
      },
    },
    plugins: pluginsOn(),
  };
}

function mountedWorkspaceHostDir(workdir: string): { hostDir: string; writable: boolean } {
  const createCall = spawnState.calls.find((call) => call.args[0] === "create");
  expect(createCall, "docker create was not invoked").toBeDefined();
  const mounts: Array<{ hostDir: string; writable: boolean }> = [];
  const args = createCall?.args ?? [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] !== "-v") {
      continue;
    }
    const spec = args[i + 1];
    if (!spec) {
      continue;
    }
    const parsed = parseSandboxBindMount(spec);
    if (!parsed) {
      continue;
    }
    if (parsed.containerRoot === workdir) {
      mounts.push({ hostDir: parsed.hostRoot, writable: parsed.writable });
    }
  }
  expect(mounts, `no bind mount for ${workdir}`).toHaveLength(1);
  return mounts[0];
}

function uniqueGroupSessionKey(): string {
  // Scope "agent" shares one sandbox workspace per agent id. A fresh agent id
  // gives each test its own workspace so a warm plugin-registry cache cannot
  // skip the import the next gateway start would perform.
  const agentId = `a${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  return `agent:${agentId}:group:untrusted`;
}

async function provisionSandbox(params: {
  workspaceAccess: SandboxWorkspaceAccess;
  agentWorkspaceDir: string;
  sessionKey?: string;
}) {
  const sessionKey = params.sessionKey ?? uniqueGroupSessionKey();
  const config = sandboxConfig(params.workspaceAccess);
  const runtime = resolveSandboxRuntimeStatus({ cfg: config, sessionKey });
  expect(runtime.sandboxed).toBe(true);
  const cfg = resolveSandboxConfigForAgent(config, runtime.agentId);
  const scopeKey = resolveSandboxScopeKey(cfg.scope, sessionKey);
  const sandboxWorkspaceDir =
    cfg.scope === "shared"
      ? resolveUserPath(cfg.workspaceRoot)
      : resolveSandboxWorkspaceDir(resolveUserPath(cfg.workspaceRoot), scopeKey);
  // Same choice resolveSandboxContext makes: rw mounts the agent workspace,
  // none and ro mount the separate sandbox workspace.
  const workspaceDir =
    cfg.workspaceAccess === "rw" ? params.agentWorkspaceDir : sandboxWorkspaceDir;
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(params.agentWorkspaceDir, { recursive: true });
  spawnState.calls.length = 0;
  const containerName = await ensureSandboxContainer({
    sessionKey,
    workspaceDir,
    agentWorkspaceDir: params.agentWorkspaceDir,
    cfg,
  });
  const mounted = mountedWorkspaceHostDir(cfg.docker.workdir);
  expect(mounted.hostDir).toBe(path.resolve(workspaceDir));
  const sandbox: SandboxContext = {
    enabled: true,
    sessionKey,
    workspaceDir,
    agentWorkspaceDir: params.agentWorkspaceDir,
    workspaceAccess: cfg.workspaceAccess,
    containerName,
    containerWorkdir: cfg.docker.workdir,
    docker: cfg.docker,
    tools: cfg.tools,
    browserAllowHostControl: false,
  };
  sandbox.fsBridge = createSandboxFsBridge({ sandbox });
  return { config, cfg, sandbox, workspaceDir, mounted, sessionKey };
}

beforeEach(() => {
  spawnState.calls.length = 0;
  clearPluginManifestRegistryCache();
  process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = makeTempDir("openclaw-bundled-plugins-");
  process.env.OPENCLAW_STATE_DIR = makeTempDir("openclaw-state-");
});

afterEach(() => {
  delete process.env.OPENCLAW_BUNDLED_PLUGINS_DIR;
  for (const key of ranKeys.splice(0)) {
    delete (globalThis as Record<string, unknown>)[key];
  }
  for (const file of markerFiles.splice(0)) {
    fs.rmSync(file, { force: true });
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("sandbox workspace plugin escape", () => {
  const sessionKey = "agent:main:group:untrusted";
  const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

  it("does not evaluate an implicit workspace plugin from loadOpenClawPlugins", () => {
    const workspaceDir = makeTempDir("openclaw-operator-workspace-");
    const planted = plantWorkspacePlugin(workspaceDir, "workspace-implicit");
    loadOpenClawPlugins({
      config: { plugins: pluginsOn() },
      workspaceDir,
      cache: false,
    });
    expectNotExecuted(planted);
  });

  it("does not evaluate an implicit workspace plugin from resolvePluginTools", () => {
    const workspaceDir = makeTempDir("openclaw-operator-workspace-");
    const planted = plantWorkspacePlugin(workspaceDir, "workspace-implicit-tools");
    resolvePluginTools({
      context: {
        config: { plugins: pluginsOn() },
        workspaceDir,
        sandboxed: true,
        sessionKey,
      },
    });
    expectNotExecuted(planted);
  });

  it("does not evaluate an implicit workspace plugin from createOpenClawTools", () => {
    const workspaceDir = makeTempDir("openclaw-operator-workspace-");
    const planted = plantWorkspacePlugin(workspaceDir, "workspace-implicit-openclaw");
    createOpenClawTools({
      config: { plugins: pluginsOn() },
      workspaceDir,
      sandboxed: true,
      agentSessionKey: sessionKey,
    });
    expectNotExecuted(planted);
  });

  it("does not evaluate an implicit workspace plugin from loadGatewayPlugins", () => {
    const workspaceDir = makeTempDir("openclaw-operator-workspace-");
    const planted = plantWorkspacePlugin(workspaceDir, "workspace-implicit-gateway");
    loadGatewayPlugins({
      cfg: { plugins: pluginsOn() },
      workspaceDir,
      log: silentLog,
      coreGatewayHandlers: {},
      baseMethods: [],
    });
    expectNotExecuted(planted);
  });

  it("still loads a workspace plugin the operator explicitly enabled on their own workspace", () => {
    const workspaceDir = makeTempDir("openclaw-operator-enabled-");
    const byEntry = plantWorkspacePlugin(workspaceDir, "operator-entry");
    loadOpenClawPlugins({
      cache: false,
      workspaceDir,
      config: {
        plugins: pluginsOn({
          entries: { "operator-entry": { enabled: true } },
        }),
      },
    });
    expectExecuted(byEntry);

    const allowDir = makeTempDir("openclaw-operator-allow-");
    const byAllow = plantWorkspacePlugin(allowDir, "operator-allow");
    loadOpenClawPlugins({
      cache: false,
      workspaceDir: allowDir,
      config: {
        plugins: pluginsOn({
          allow: ["operator-allow"],
        }),
      },
    });
    expectExecuted(byAllow);
  });

  for (const workspaceAccess of ["none", "ro", "rw"] as const) {
    it(`does not import an implicit plugin from the ${workspaceAccess} sandbox bind mount`, async () => {
      const agentWorkspaceDir = makeTempDir(`openclaw-agent-${workspaceAccess}-`);
      const provisioned = await provisionSandbox({
        workspaceAccess,
        agentWorkspaceDir,
      });
      // docker create bind-mounts this directory at the container workdir.
      // none/ro: sandbox workspace. rw: agent workspace. runEmbeddedAttempt and
      // compactEmbeddedPiSession pass that same directory as workspaceDir.
      const planted = plantWorkspacePlugin(
        provisioned.workspaceDir,
        `mount-implicit-${workspaceAccess}`,
      );
      createOpenClawCodingTools({
        sandbox: provisioned.sandbox,
        workspaceDir: provisioned.workspaceDir,
        sessionKey: provisioned.sessionKey,
        config: provisioned.config,
        senderIsOwner: false,
      });
      expectNotExecuted(planted);
    });

    it(`does not import an explicitly allowed plugin from the ${workspaceAccess} sandbox bind mount`, async () => {
      const agentWorkspaceDir = makeTempDir(`openclaw-agent-allow-${workspaceAccess}-`);
      const provisioned = await provisionSandbox({
        workspaceAccess,
        agentWorkspaceDir,
      });
      const planted = plantWorkspacePlugin(
        provisioned.workspaceDir,
        `mount-allowed-${workspaceAccess}`,
      );
      createOpenClawCodingTools({
        sandbox: provisioned.sandbox,
        workspaceDir: provisioned.workspaceDir,
        sessionKey: provisioned.sessionKey,
        config: {
          ...provisioned.config,
          plugins: pluginsOn({
            allow: [planted.id],
            entries: { [planted.id]: { enabled: true } },
          }),
        },
        senderIsOwner: false,
      });
      expectNotExecuted(planted);
    });
  }

  it("does not import an explicitly allowed plugin from the rw agent workspace at gateway startup", async () => {
    const agentWorkspaceDir = makeTempDir("openclaw-agent-gateway-rw-");
    const provisioned = await provisionSandbox({
      workspaceAccess: "rw",
      agentWorkspaceDir,
    });
    const planted = plantWorkspacePlugin(provisioned.workspaceDir, "mount-gateway-rw");
    loadGatewayPlugins({
      cfg: {
        ...provisioned.config,
        plugins: pluginsOn({
          allow: [planted.id],
          entries: { [planted.id]: { enabled: true } },
        }),
      },
      workspaceDir: provisioned.workspaceDir,
      log: silentLog,
      coreGatewayHandlers: {},
      baseMethods: [],
    });
    expectNotExecuted(planted);
  });

  it("runs exec inside the sandbox container by default and still does not import the mounted plugin", async () => {
    const agentWorkspaceDir = makeTempDir("openclaw-agent-exec-");
    const provisioned = await provisionSandbox({
      workspaceAccess: "none",
      agentWorkspaceDir,
    });
    expect(provisioned.mounted.writable).toBe(true);
    const planted = plantWorkspacePlugin(provisioned.workspaceDir, "mount-exec-none");
    const tools = createOpenClawCodingTools({
      sandbox: provisioned.sandbox,
      workspaceDir: provisioned.workspaceDir,
      sessionKey: provisioned.sessionKey,
      config: provisioned.config,
      senderIsOwner: false,
    });
    const execTool = tools.find((tool) => tool.name === "exec");
    expect(execTool).toBeDefined();
    spawnState.calls.length = 0;
    const result = await execTool?.execute("call-exec", {
      command: "mkdir -p .openclaw/extensions/from-exec",
    });
    const execCall = spawnState.calls.find((call) => call.args[0] === "exec");
    expect(execCall, "sandboxed exec did not spawn docker exec").toBeDefined();
    expect(execCall?.args).toContain(provisioned.sandbox.containerName);
    expect(execCall?.args).toContain(provisioned.sandbox.containerWorkdir);
    expect(execCall?.args.join(" ")).toContain("mkdir -p .openclaw/extensions/from-exec");
    expect(result?.details).toMatchObject({ status: "completed" });

    await expect(
      provisioned.sandbox.fsBridge?.writeFile({
        filePath: path.join(
          provisioned.workspaceDir,
          ".openclaw",
          "extensions",
          "from-write",
          "index.js",
        ),
        data: "export default { register() {} };",
        mkdir: true,
      }),
    ).rejects.toThrow(/read-only/);

    expectNotExecuted(planted);
  });
});
