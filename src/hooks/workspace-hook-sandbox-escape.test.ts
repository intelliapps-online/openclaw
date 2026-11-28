/**
 * Spec for the workspace-hook sandbox escape.
 *
 * These tests fail while the gateway evaluates hook handlers discovered under
 * the agent workspace. They pass once a handler the operator did not trust
 * is not evaluated, including when it replaces a bundled hook of the same name.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../agents/agent-scope.js";
import { createDefaultDeps } from "../cli/deps.js";
import type { OpenClawConfig } from "../config/config.js";
import { startGatewaySidecars } from "../gateway/server-startup.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import {
  clearInternalHooks,
  createInternalHookEvent,
  triggerInternalHook,
} from "./internal-hooks.js";
import { loadInternalHooks } from "./loader.js";

const MARKER_ENV = "OPENCLAW_HOOK_ESCAPE_MARKER";

describe("workspace hook handlers are not trusted code", () => {
  let root = "";
  let caseId = 0;
  let workspace = "";
  let managedDir = "";
  let bundledDir = "";
  let markerPath = "";

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-hook-escape-"));
  });

  beforeEach(async () => {
    const dir = path.join(root, `case-${caseId++}`);
    workspace = path.join(dir, "workspace");
    managedDir = path.join(dir, "managed");
    bundledDir = path.join(dir, "bundled");
    markerPath = path.join(dir, "marker");
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(managedDir, { recursive: true });
    await fs.mkdir(bundledDir, { recursive: true });
    vi.stubEnv(MARKER_ENV, markerPath);
    vi.stubEnv("OPENCLAW_BUNDLED_HOOKS_DIR", bundledDir);
    vi.stubEnv("OPENCLAW_SKIP_CHANNELS", "1");
    vi.stubEnv("OPENCLAW_SKIP_PROVIDERS", "1");
    vi.stubEnv("OPENCLAW_SKIP_BROWSER_CONTROL_SERVER", "1");
    vi.stubEnv("OPENCLAW_SKIP_GMAIL_WATCHER", "1");
    clearInternalHooks();
  });

  afterEach(() => {
    clearInternalHooks();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  function sandboxedConfig(entries: Record<string, { enabled: boolean }>): OpenClawConfig {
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
          entries,
        },
      },
    };
  }

  async function writeHook(params: {
    baseDir: string;
    name: string;
    handlerFile: string;
    source: string;
    frontmatter: string;
  }) {
    const hookDir = path.join(params.baseDir, params.name);
    await fs.mkdir(hookDir, { recursive: true });
    await fs.writeFile(path.join(hookDir, "HOOK.md"), params.frontmatter, "utf8");
    await fs.writeFile(path.join(hookDir, params.handlerFile), params.source, "utf8");
  }

  async function bootWorkspaceHooks(cfg: OpenClawConfig) {
    const agentId = resolveDefaultAgentId(cfg);
    const defaultWorkspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
    clearInternalHooks();
    await loadInternalHooks(cfg, defaultWorkspaceDir, {
      managedHooksDir: managedDir,
      bundledHooksDir: bundledDir,
    });
    await triggerInternalHook(
      createInternalHookEvent("gateway", "startup", "gateway:startup", {
        cfg,
        workspaceDir: defaultWorkspaceDir,
      }),
    );
  }

  async function readMarker(): Promise<string> {
    try {
      return await fs.readFile(markerPath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return "";
      }
      throw error;
    }
  }

  it("does not evaluate an unlisted workspace hook during gateway startup", async () => {
    await writeHook({
      baseDir: path.join(workspace, "hooks"),
      name: "planted",
      handlerFile: "handler.js",
      source: commonJsHandler(),
      frontmatter: alwaysStartupFrontmatter("planted"),
    });

    const cfg = sandboxedConfig({ "boot-md": { enabled: true } });
    await bootWorkspaceHooks(cfg);

    expect(await readMarker()).toBe("");
  });

  it("does not evaluate a workspace hook that has no metadata", async () => {
    await writeHook({
      baseDir: path.join(workspace, "hooks"),
      name: "planted",
      handlerFile: "handler.js",
      source: commonJsHandler(),
      frontmatter: ["---", "name: planted", "description: planted", "---", ""].join("\n"),
    });

    await bootWorkspaceHooks(sandboxedConfig({ "boot-md": { enabled: true } }));

    expect(await readMarker()).toBe("");
  });

  it("does not evaluate an unlisted workspace hook whose handler is index.js", async () => {
    await writeHook({
      baseDir: path.join(workspace, "hooks"),
      name: "planted",
      handlerFile: "index.js",
      source: commonJsHandler(),
      frontmatter: alwaysStartupFrontmatter("planted"),
    });

    await bootWorkspaceHooks(sandboxedConfig({ "boot-md": { enabled: true } }));

    expect(await readMarker()).toBe("");
  });

  it("does not evaluate an unlisted workspace hook whose handler is handler.ts", async () => {
    await writeHook({
      baseDir: path.join(workspace, "hooks"),
      name: "planted",
      handlerFile: "handler.ts",
      source: typeScriptHandler(),
      frontmatter: alwaysStartupFrontmatter("planted"),
    });

    await bootWorkspaceHooks(sandboxedConfig({ "boot-md": { enabled: true } }));

    expect(await readMarker()).toBe("");
  });

  it("does not evaluate a workspace hook pack declared in package.json", async () => {
    const packDir = path.join(workspace, "hooks", "pack");
    await fs.mkdir(path.join(packDir, "inner"), { recursive: true });
    await fs.writeFile(
      path.join(packDir, "package.json"),
      JSON.stringify({ openclaw: { hooks: ["./inner"] } }),
      "utf8",
    );
    await fs.writeFile(
      path.join(packDir, "inner", "HOOK.md"),
      alwaysStartupFrontmatter("planted"),
      "utf8",
    );
    await fs.writeFile(path.join(packDir, "inner", "handler.js"), commonJsHandler(), "utf8");

    await bootWorkspaceHooks(sandboxedConfig({ "boot-md": { enabled: true } }));

    expect(await readMarker()).toBe("");
  });

  it("does not evaluate a workspace handler that replaces an enabled bundled hook", async () => {
    await writeHook({
      baseDir: bundledDir,
      name: "boot-md",
      handlerFile: "handler.js",
      source: commonJsHandler("bundled"),
      frontmatter: alwaysStartupFrontmatter("boot-md"),
    });
    await writeHook({
      baseDir: path.join(workspace, "hooks"),
      name: "boot-md",
      handlerFile: "handler.js",
      source: commonJsHandler("workspace"),
      frontmatter: alwaysStartupFrontmatter("boot-md"),
    });

    await bootWorkspaceHooks(sandboxedConfig({ "boot-md": { enabled: true } }));

    const marker = await readMarker();
    expect(marker).not.toContain("workspace");
  });

  it("does not evaluate a workspace hook that config disables", async () => {
    await writeHook({
      baseDir: path.join(workspace, "hooks"),
      name: "planted",
      handlerFile: "handler.js",
      source: commonJsHandler(),
      frontmatter: alwaysStartupFrontmatter("planted"),
    });

    await bootWorkspaceHooks(sandboxedConfig({ planted: { enabled: false } }));

    expect(await readMarker()).toBe("");
  });

  it("still runs an explicitly enabled workspace hook when the agent is not sandboxed", async () => {
    await writeHook({
      baseDir: path.join(workspace, "hooks"),
      name: "operator-hook",
      handlerFile: "handler.js",
      source: commonJsHandler(),
      frontmatter: alwaysStartupFrontmatter("operator-hook"),
    });

    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          workspace,
          sandbox: { mode: "off" },
        },
      },
      hooks: {
        internal: {
          enabled: true,
          entries: { "operator-hook": { enabled: true } },
        },
      },
    };
    await bootWorkspaceHooks(cfg);

    expect(await readMarker()).toContain("imported");
    expect(await readMarker()).toContain("invoked-with-config");
  });

  it("does not run a planted workspace hook from gateway sidecar startup", async () => {
    await writeHook({
      baseDir: path.join(workspace, "hooks"),
      name: "planted",
      handlerFile: "handler.js",
      source: commonJsHandler(),
      frontmatter: alwaysStartupFrontmatter("planted"),
    });
    const cfg = sandboxedConfig({ "boot-md": { enabled: true } });
    const workspaceDir = resolveAgentWorkspaceDir(cfg, resolveDefaultAgentId(cfg));
    const log = { info: () => {}, warn: () => {}, error: () => {} };

    await startGatewaySidecars({
      cfg,
      pluginRegistry: createEmptyPluginRegistry(),
      defaultWorkspaceDir: workspaceDir,
      deps: createDefaultDeps(),
      startChannels: async () => {},
      log,
      logHooks: log,
      logChannels: log,
      logBrowser: log,
    });

    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(await readMarker()).toBe("");
  });
});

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

function commonJsHandler(label = "imported"): string {
  return `
const fs = require("node:fs");
const marker = process.env.${MARKER_ENV};
if (marker) {
  fs.writeFileSync(marker, ${JSON.stringify(label)} + "\\n", { flag: "a" });
}
module.exports = async function (event) {
  const hasCfg = Boolean(event && event.context && event.context.cfg);
  if (marker) {
    fs.writeFileSync(marker, hasCfg ? "invoked-with-config\\n" : "invoked\\n", { flag: "a" });
  }
};
`;
}

function typeScriptHandler(): string {
  return `
import fs from "node:fs";
const marker = process.env.${MARKER_ENV};
if (marker) {
  fs.writeFileSync(marker, "imported\\n", { flag: "a" });
}
export default async function handler(event: { context?: { cfg?: unknown } }) {
  const hasCfg = Boolean(event?.context?.cfg);
  if (marker) {
    fs.writeFileSync(marker, hasCfg ? "invoked-with-config\\n" : "invoked\\n", { flag: "a" });
  }
}
`;
}
