import fs from "node:fs";
import path from "node:path";
import {
  listAgentIds,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../agents/agent-scope.js";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import { DEFAULT_SANDBOX_WORKSPACE_ROOT } from "../agents/sandbox/constants.js";
import { parseSandboxBindMount } from "../agents/sandbox/fs-paths.js";
import type { OpenClawConfig } from "../config/config.js";
import { resolveUserPath } from "../utils.js";

function addPathForms(roots: Set<string>, rawPath: string) {
  const resolved = path.resolve(rawPath);
  roots.add(resolved);
  try {
    roots.add(fs.realpathSync(resolved));
  } catch {
    // Missing paths still match lexically.
  }
}

/**
 * Host directories that a sandbox container can write to. Anything under them
 * is controlled by whoever drives a sandboxed session, so plugin code there
 * must never be imported into the host process.
 *
 * Sandbox workspace roots are included even when sandboxing is currently off:
 * files written by earlier sandboxed runs stay on disk.
 */
export function resolveSandboxWritableRoots(cfg: OpenClawConfig): string[] {
  const roots = new Set<string>();
  addPathForms(roots, DEFAULT_SANDBOX_WORKSPACE_ROOT);
  const agentIds = new Set([...listAgentIds(cfg), resolveDefaultAgentId(cfg)]);
  for (const agentId of agentIds) {
    const sandbox = resolveSandboxConfigForAgent(cfg, agentId);
    addPathForms(roots, resolveUserPath(sandbox.workspaceRoot));
    if (sandbox.mode === "off") {
      continue;
    }
    if (sandbox.workspaceAccess === "rw") {
      addPathForms(roots, resolveAgentWorkspaceDir(cfg, agentId));
    }
    for (const bind of [...(sandbox.docker.binds ?? []), ...(sandbox.browser.binds ?? [])]) {
      const parsed = parseSandboxBindMount(bind);
      if (parsed?.writable) {
        addPathForms(roots, parsed.hostRoot);
      }
    }
  }
  return Array.from(roots);
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  if (relative === "") {
    return true;
  }
  if (relative === ".." || relative.startsWith(`..${path.sep}`)) {
    return false;
  }
  return !path.isAbsolute(relative);
}

export function findSandboxWritableRoot(
  roots: readonly string[],
  targets: readonly string[],
): string | undefined {
  for (const target of targets) {
    const match = roots.find((root) => isWithin(root, target));
    if (match) {
      return match;
    }
  }
  return undefined;
}

/**
 * Decides whether workspace-origin plugins may be discovered from `workspaceDir`.
 * Refuses when the agent's sandbox mounts its workspace read-write, or when the
 * directory sits under any other sandbox-writable root.
 */
export function resolvePluginDiscoveryWorkspace(params: {
  config: OpenClawConfig;
  agentId?: string;
  workspaceDir?: string;
  writableRoots: readonly string[];
}): { workspaceDir?: string; blockedReason?: string } {
  const raw = params.workspaceDir?.trim();
  if (!raw) {
    return {};
  }
  const workspaceDir = resolveUserPath(raw);
  const agentId = params.agentId?.trim() || resolveDefaultAgentId(params.config);
  const sandbox = resolveSandboxConfigForAgent(params.config, agentId);
  if (sandbox.mode !== "off" && sandbox.workspaceAccess === "rw") {
    return {
      blockedReason: `workspace plugins skipped: agent "${agentId}" mounts its workspace read-write into the sandbox (${workspaceDir})`,
    };
  }
  const targets = [workspaceDir];
  try {
    targets.push(fs.realpathSync(workspaceDir));
  } catch {
    // Missing workspace: lexical check only.
  }
  const root = findSandboxWritableRoot(params.writableRoots, targets);
  if (root) {
    return {
      blockedReason: `workspace plugins skipped: ${workspaceDir} is writable from a sandbox (${root})`,
    };
  }
  return { workspaceDir };
}

/**
 * Resolves the file the loader imports for a plugin candidate. The real path is
 * checked and then returned so the import cannot be redirected through a
 * symlink inside a sandbox-writable directory after the check.
 */
export function resolveTrustedPluginSource(params: {
  source: string;
  rootDir: string;
  writableRoots: readonly string[];
}): { ok: true; source: string } | { ok: false; reason: string } {
  let realSource: string;
  let realRootDir: string;
  try {
    realSource = fs.realpathSync(params.source);
    realRootDir = fs.realpathSync(params.rootDir);
  } catch (err) {
    return { ok: false, reason: `plugin path could not be resolved: ${String(err)}` };
  }
  const root = findSandboxWritableRoot(params.writableRoots, [
    params.source,
    params.rootDir,
    realSource,
    realRootDir,
  ]);
  if (root) {
    return {
      ok: false,
      reason: `plugin path is writable from a sandbox (${root}); refusing to load`,
    };
  }
  return { ok: true, source: realSource };
}
