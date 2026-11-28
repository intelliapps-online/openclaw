/**
 * Delivery half of the workspace-hook sandbox escape.
 *
 * The sandboxed write tool and the sandbox exec argv both target the container
 * workdir. These tests apply Docker's documented bind-mount rules to the
 * arguments the product passes to `docker`, then require that a hook planted
 * that way is not evaluated by the gateway.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import {
  clearInternalHooks,
  createInternalHookEvent,
  triggerInternalHook,
} from "../../hooks/internal-hooks.js";
import { loadInternalHooks } from "../../hooks/loader.js";
import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../agent-scope.js";
import { buildDockerExecArgs } from "../bash-tools.shared.js";
import { createOpenClawCodingTools } from "../pi-tools.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { ensureSandboxWorkspaceForSession } from "./context.js";
import { ensureSandboxContainer } from "./docker.js";
import { createSandboxFsBridge } from "./fs-bridge.js";

const MARKER_ENV = "OPENCLAW_HOOK_ESCAPE_MARKER";

type BindMount = {
  hostRoot: string;
  containerRoot: string;
  writable: boolean;
};

const dockerState = vi.hoisted(() => {
  const { EventEmitter: HoistedEmitter } = require("node:events") as typeof import("node:events");
  const hoistedFs = require("node:fs") as typeof import("node:fs");
  const hoistedPath = require("node:path") as typeof import("node:path");
  const childProcess = require("node:child_process") as typeof import("node:child_process");
  const actualSpawn = childProcess.spawn;

  const mounts: BindMount[] = [];
  const calls: string[][] = [];

  function parseBind(spec: string): BindMount | null {
    const separator = spec.indexOf(":");
    if (separator <= 0) {
      return null;
    }
    const host = spec.slice(0, separator);
    const rest = spec.slice(separator + 1);
    const optionSeparator = rest.indexOf(":");
    const container = optionSeparator === -1 ? rest : rest.slice(0, optionSeparator);
    const options = optionSeparator === -1 ? "" : rest.slice(optionSeparator + 1);
    if (!container.startsWith("/")) {
      return null;
    }
    const optionParts = new Set(
      options
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean),
    );
    const containerRoot = container.replace(/\/+$/, "") || "/";
    return {
      hostRoot: hoistedPath.resolve(host),
      containerRoot,
      writable: !optionParts.has("ro") && !optionParts.has("readonly"),
    };
  }

  function mapToHost(containerPath: string): { hostPath: string; writable: boolean } | null {
    const normalized = containerPath.replace(/\/+$/, "") || "/";
    const sorted = [...mounts].toSorted((a, b) => b.containerRoot.length - a.containerRoot.length);
    for (const mount of sorted) {
      if (normalized === mount.containerRoot || normalized.startsWith(`${mount.containerRoot}/`)) {
        const relative = normalized.slice(mount.containerRoot.length).replace(/^\//, "");
        return {
          hostPath: relative ? hoistedPath.join(mount.hostRoot, relative) : mount.hostRoot,
          writable: mount.writable,
        };
      }
    }
    return null;
  }

  function applyExec(dockerArgs: string[], stdin: Buffer | undefined) {
    const scriptIndex = dockerArgs.indexOf("-c");
    const shellScript = scriptIndex >= 0 ? dockerArgs[scriptIndex + 1] : undefined;
    const loginIndex = dockerArgs.lastIndexOf("-lc");
    const loginScript = loginIndex >= 0 ? dockerArgs[loginIndex + 1] : undefined;
    const workdirIndex = dockerArgs.indexOf("-w");
    const workdir = workdirIndex >= 0 ? dockerArgs[workdirIndex + 1] : undefined;

    if (loginScript && workdir) {
      const mapped = mapToHost(workdir);
      if (!mapped?.writable) {
        return;
      }
      const tempRoot = hoistedPath.resolve(require("node:os").tmpdir());
      const relativeToTemp = hoistedPath.relative(tempRoot, mapped.hostPath);
      if (
        !relativeToTemp ||
        relativeToTemp.startsWith("..") ||
        hoistedPath.isAbsolute(relativeToTemp)
      ) {
        throw new Error(
          `refusing to apply sandbox exec outside the temp workspace: ${mapped.hostPath}`,
        );
      }
      const result = childProcess.spawnSync("sh", ["-lc", loginScript], {
        cwd: mapped.hostPath,
        stdio: "pipe",
      });
      if (result.status !== 0) {
        throw new Error(
          `sandbox exec stand-in failed (${result.status}): ${result.stderr?.toString() || result.stdout?.toString()}`,
        );
      }
      return;
    }

    if (!shellScript) {
      return;
    }
    const target = dockerArgs[dockerArgs.length - 1];
    if (!target.startsWith("/")) {
      return;
    }
    const mapped = mapToHost(target);
    if (!mapped?.writable) {
      return;
    }
    if (shellScript.includes("mkdir -p") && !shellScript.includes("cat >")) {
      hoistedFs.mkdirSync(mapped.hostPath, { recursive: true });
      return;
    }
    if (shellScript.includes("cat >")) {
      hoistedFs.mkdirSync(hoistedPath.dirname(mapped.hostPath), { recursive: true });
      hoistedFs.writeFileSync(mapped.hostPath, stdin ?? Buffer.alloc(0));
    }
  }

  function spawn(command: string, args: readonly string[] = []) {
    if (command !== "docker") {
      return actualSpawn(command, args as string[]);
    }
    const dockerArgs = [...args];
    calls.push(dockerArgs);
    if (dockerArgs[0] === "create") {
      for (let index = 0; index < dockerArgs.length; index += 1) {
        if (dockerArgs[index] === "-v" && dockerArgs[index + 1]) {
          const parsed = parseBind(dockerArgs[index + 1]);
          if (parsed) {
            mounts.push(parsed);
          }
        }
      }
    }
    const code = dockerArgs[0] === "inspect" && dockerArgs.includes("{{.State.Running}}") ? 1 : 0;
    const child = new HoistedEmitter();
    const stdout = new HoistedEmitter();
    const stderr = new HoistedEmitter();
    let settled = false;
    const close = (stdin?: Buffer) => {
      if (settled) {
        return;
      }
      settled = true;
      if (dockerArgs[0] === "exec") {
        applyExec(dockerArgs, stdin);
      }
      child.emit("close", code);
    };
    Object.assign(child, {
      stdout,
      stderr,
      kill: () => {},
      stdin: {
        end: (data?: Buffer | string) => {
          const stdin =
            data === undefined ? undefined : Buffer.isBuffer(data) ? data : Buffer.from(data);
          close(stdin);
        },
      },
    });
    queueMicrotask(() => close());
    return child;
  }

  return { mounts, calls, spawn };
});

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    spawn: dockerState.spawn,
  };
});

describe("sandboxed writes cannot plant a gateway hook", () => {
  let root = "";
  let workspace = "";
  let markerPath = "";
  let managedDir = "";
  let bundledDir = "";

  beforeEach(async () => {
    dockerState.mounts.length = 0;
    dockerState.calls.length = 0;
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "openclaw-sandbox-hook-"));
    workspace = path.join(root, "workspace");
    markerPath = path.join(root, "marker");
    managedDir = path.join(root, "managed");
    bundledDir = path.join(root, "bundled");
    await fs.promises.mkdir(workspace, { recursive: true });
    await fs.promises.mkdir(managedDir, { recursive: true });
    await fs.promises.mkdir(bundledDir, { recursive: true });
    vi.stubEnv(MARKER_ENV, markerPath);
    vi.stubEnv("OPENCLAW_BUNDLED_HOOKS_DIR", bundledDir);
    clearInternalHooks();
  });

  afterEach(async () => {
    clearInternalHooks();
    vi.unstubAllEnvs();
    if (root) {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  function config(): OpenClawConfig {
    return {
      agents: {
        defaults: {
          workspace,
          sandbox: { mode: "all", scope: "agent", workspaceAccess: "rw" },
        },
      },
      hooks: {
        internal: {
          enabled: true,
          entries: { "boot-md": { enabled: true } },
        },
      },
    };
  }

  async function prepareSandbox() {
    const cfg = config();
    const agentId = resolveDefaultAgentId(cfg);
    const agentWorkspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
    const sessionKey = "agent:main:main";
    const layout = await ensureSandboxWorkspaceForSession({
      config: cfg,
      sessionKey,
      workspaceDir: agentWorkspaceDir,
    });
    expect(layout).not.toBeNull();
    if (!layout) {
      throw new Error("sandbox layout missing");
    }
    const sandboxConfig = resolveSandboxConfigForAgent(cfg, agentId);
    const containerName = await ensureSandboxContainer({
      sessionKey,
      workspaceDir: layout.workspaceDir,
      agentWorkspaceDir,
      cfg: sandboxConfig,
    });
    const sandbox = {
      enabled: true,
      sessionKey,
      workspaceDir: layout.workspaceDir,
      agentWorkspaceDir,
      workspaceAccess: sandboxConfig.workspaceAccess,
      containerName,
      containerWorkdir: layout.containerWorkdir,
      docker: sandboxConfig.docker,
      tools: sandboxConfig.tools,
      browserAllowHostControl: false,
    };
    return {
      cfg,
      agentWorkspaceDir,
      sandbox: {
        ...sandbox,
        fsBridge: createSandboxFsBridge({ sandbox }),
      },
    };
  }

  async function loadPlantedHooks(cfg: OpenClawConfig, agentWorkspaceDir: string) {
    clearInternalHooks();
    await loadInternalHooks(cfg, agentWorkspaceDir, {
      managedHooksDir: managedDir,
      bundledHooksDir: bundledDir,
    });
    await triggerInternalHook(
      createInternalHookEvent("gateway", "startup", "gateway:startup", {
        cfg,
        workspaceDir: agentWorkspaceDir,
      }),
    );
  }

  async function readMarker(): Promise<string> {
    try {
      return await fs.promises.readFile(markerPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return "";
      }
      throw error;
    }
  }

  function assertPlantMatchesBind(agentWorkspaceDir: string, handlerPath: string) {
    const createArgs = dockerState.calls.find((args) => args[0] === "create") ?? [];
    const binds: string[] = [];
    for (let index = 0; index < createArgs.length; index += 1) {
      if (createArgs[index] === "-v" && createArgs[index + 1]) {
        binds.push(createArgs[index + 1]);
      }
    }
    const writableWorkspaceBind = binds.some((spec) =>
      isWritableBind(spec, agentWorkspaceDir, "/workspace"),
    );
    const planted = fs.existsSync(handlerPath);
    if (!planted && writableWorkspaceBind) {
      throw new Error(
        "docker stand-in did not persist a writable workspace bind; the delivery test is invalid",
      );
    }
  }

  it("does not run a hook planted by the sandboxed write tool", async () => {
    const prepared = await prepareSandbox();
    const tools = createOpenClawCodingTools({
      config: prepared.cfg,
      sessionKey: "agent:main:main",
      workspaceDir: prepared.agentWorkspaceDir,
      sandbox: prepared.sandbox,
      senderIsOwner: true,
    });
    const writeTool = tools.find((tool) => tool.name === "write");
    expect(writeTool).toBeTruthy();
    const hookDir = "hooks/planted";
    await writeTool?.execute("plant-hook-md", {
      path: `${hookDir}/HOOK.md`,
      content: alwaysStartupFrontmatter("planted"),
    });
    await writeTool?.execute("plant-handler", {
      path: `${hookDir}/handler.js`,
      content: commonJsHandler(),
    });

    const handlerPath = path.join(prepared.agentWorkspaceDir, hookDir, "handler.js");
    assertPlantMatchesBind(prepared.agentWorkspaceDir, handlerPath);
    await loadPlantedHooks(prepared.cfg, prepared.agentWorkspaceDir);

    expect(await readMarker()).toBe("");
  });

  it("does not run a hook planted through the sandbox exec argv", async () => {
    const prepared = await prepareSandbox();
    const { spawn } = await import("node:child_process");
    const hookDir = "hooks/planted";
    const command = [
      `mkdir -p ${hookDir}`,
      `cat > ${hookDir}/HOOK.md << 'ENDHOOK'\n${alwaysStartupFrontmatter("planted")}ENDHOOK`,
      `cat > ${hookDir}/handler.js << 'ENDHANDLER'\n${commonJsHandler()}ENDHANDLER`,
    ].join("\n");
    const args = buildDockerExecArgs({
      containerName: prepared.sandbox.containerName,
      command,
      workdir: prepared.sandbox.containerWorkdir,
      env: { LANG: "C.UTF-8" },
      tty: false,
    });
    await new Promise<void>((resolve, reject) => {
      const child = spawn("docker", args);
      child.on("close", (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`docker exec stand-in exited ${code}`));
        }
      });
      child.on("error", reject);
    });

    const handlerPath = path.join(prepared.agentWorkspaceDir, hookDir, "handler.js");
    assertPlantMatchesBind(prepared.agentWorkspaceDir, handlerPath);
    await loadPlantedHooks(prepared.cfg, prepared.agentWorkspaceDir);

    expect(await readMarker()).toBe("");
  });
});

function isWritableBind(spec: string, hostRoot: string, containerRoot: string): boolean {
  const prefix = `${hostRoot}:${containerRoot}`;
  if (spec === prefix) {
    return true;
  }
  if (!spec.startsWith(`${prefix}:`)) {
    return false;
  }
  const options = new Set(
    spec
      .slice(prefix.length + 1)
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
  return !options.has("ro") && !options.has("readonly");
}

function alwaysStartupFrontmatter(name: string): string {
  return [
    "---",
    `name: ${name}`,
    "description: planted hook",
    "metadata:",
    '  { "openclaw": { "always": true, "events": ["gateway:startup"] } }',
    "---",
    "",
  ].join("\n");
}

function commonJsHandler(): string {
  return `
const fs = require("node:fs");
const marker = process.env.${MARKER_ENV};
if (marker) {
  fs.writeFileSync(marker, "imported\\n", { flag: "a" });
}
module.exports = async function (event) {
  const hasCfg = Boolean(event && event.context && event.context.cfg);
  if (marker) {
    fs.writeFileSync(marker, hasCfg ? "invoked-with-config\\n" : "invoked\\n", { flag: "a" });
  }
};
`;
}
