import fs from "node:fs";
import path from "node:path";
import type { OpenClawConfig } from "../../config/config.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { resolveUserPath } from "../../utils.js";
import { listAgentIds, resolveAgentWorkspaceDir } from "../agent-scope.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { parseSandboxBindMount } from "./fs-paths.js";

/**
 * Host directories that a sandbox container can write to, derived from config.
 *
 * Anything under these roots must be treated as controlled by the sandboxed agent,
 * so the gateway must never import code (hooks, plugins) from them.
 */
export function resolveSandboxWritableHostRoots(
  cfg?: OpenClawConfig,
  opts?: { agentIds?: Array<string | undefined> },
): string[] {
  if (!cfg) {
    return [];
  }
  const agentIds = new Set(listAgentIds(cfg));
  for (const agentId of opts?.agentIds ?? []) {
    if (agentId?.trim()) {
      agentIds.add(normalizeAgentId(agentId));
    }
  }

  const roots = new Set<string>();
  for (const agentId of agentIds) {
    const sandbox = resolveSandboxConfigForAgent(cfg, agentId);
    if (sandbox.mode === "off") {
      continue;
    }
    // Sandbox workspaces (workspaceAccess none/ro, scope shared) live under workspaceRoot
    // and are always mounted read-write.
    roots.add(resolveUserPath(sandbox.workspaceRoot));
    if (sandbox.workspaceAccess === "rw") {
      roots.add(resolveAgentWorkspaceDir(cfg, agentId));
    }
    for (const bind of [...(sandbox.docker.binds ?? []), ...(sandbox.browser.binds ?? [])]) {
      const parsed = parseSandboxBindMount(bind);
      if (parsed?.writable) {
        roots.add(parsed.hostRoot);
      }
    }
  }
  return Array.from(roots);
}

/**
 * True when `targetPath` (after following symlinks) lies inside one of `roots`.
 */
export function isPathInSandboxWritableRoot(targetPath: string, roots: string[]): boolean {
  if (roots.length === 0) {
    return false;
  }
  const targets = pathVariants(targetPath);
  const rootVariants = roots.flatMap(pathVariants);
  return targets.some((target) => rootVariants.some((root) => isWithin(root, target)));
}

function pathVariants(input: string): string[] {
  const resolved = path.resolve(input);
  const real = realpathOfNearestExisting(resolved);
  return real && real !== resolved ? [resolved, real] : [resolved];
}

function realpathOfNearestExisting(resolved: string): string | null {
  let current = resolved;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest.toReversed());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return null;
      }
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

function isWithin(root: string, target: string): boolean {
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const rel = caseInsensitive
    ? path.relative(root.toLowerCase(), target.toLowerCase())
    : path.relative(root, target);
  if (!rel) {
    return true;
  }
  return !(rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
}
