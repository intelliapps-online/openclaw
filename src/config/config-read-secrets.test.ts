import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../gateway/protocol/client-info.js";
import type { ConnectParams, RequestFrame } from "../gateway/protocol/index.js";
import { handleGatewayRequest } from "../gateway/server-methods.js";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";
import { clearConfigCache, readConfigFileSnapshot, writeConfigFile } from "./config.js";
import { REDACTED_SENTINEL, redactConfigObject, redactConfigSnapshot } from "./redact-snapshot.js";
import { buildConfigSchema } from "./schema.js";
import { withTempHome } from "./test-helpers.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "./types.openclaw.js";

/**
 * Placeholder values for config fields the docs tell operators to use for
 * provider credentials. These are not real secrets.
 */
const OPENROUTER_ENV_VALUE = "placeholder-openrouter-env";
const GROQ_VARS_VALUE = "placeholder-groq-vars";
const PLAIN_ENV_VALUE = "placeholder-plain-env";
const SKILL_ENV_VALUE = "placeholder-skill-env";
const PROVIDER_HEADER_VALUE = "placeholder-provider-header";
const MODEL_HEADER_VALUE = "placeholder-model-header";
const MEMORY_HEADER_VALUE = "placeholder-memory-header";
const LIST_MEMORY_HEADER_VALUE = "placeholder-list-memory-header";
const OTEL_HEADER_VALUE = "placeholder-otel-header";
const MEDIA_HEADER_VALUE = "placeholder-media-header";
const MEDIA_MODEL_HEADER_VALUE = "placeholder-media-model-header";
const WEBHOOK_TOKEN_VALUE = "placeholder-webhook-token";
const SEAM_COLOR = "#336699";

const SECRET_VALUES = [
  OPENROUTER_ENV_VALUE,
  GROQ_VARS_VALUE,
  PLAIN_ENV_VALUE,
  SKILL_ENV_VALUE,
  PROVIDER_HEADER_VALUE,
  MODEL_HEADER_VALUE,
  MEMORY_HEADER_VALUE,
  LIST_MEMORY_HEADER_VALUE,
  OTEL_HEADER_VALUE,
  MEDIA_HEADER_VALUE,
  MEDIA_MODEL_HEADER_VALUE,
  WEBHOOK_TOKEN_VALUE,
] as const;

const ENV_KEYS_TOUCHED = ["OPENROUTER_API_KEY", "GROQ_API_KEY", "CUSTOM_ENV_ENTRY"] as const;

function secretConfig(): OpenClawConfig {
  return {
    ui: { seamColor: SEAM_COLOR },
    env: {
      shellEnv: { enabled: true, timeoutMs: 15000 },
      OPENROUTER_API_KEY: OPENROUTER_ENV_VALUE,
      CUSTOM_ENV_ENTRY: PLAIN_ENV_VALUE,
      vars: {
        GROQ_API_KEY: GROQ_VARS_VALUE,
        CUSTOM_ENV_ENTRY: PLAIN_ENV_VALUE,
      },
    },
    skills: {
      entries: {
        demo: {
          env: { CUSTOM_SETTING: SKILL_ENV_VALUE },
        },
      },
    },
    models: {
      providers: {
        demo: {
          baseUrl: "https://example.invalid/v1",
          headers: { Authorization: PROVIDER_HEADER_VALUE },
          models: [
            {
              id: "demo-model",
              name: "Demo",
              headers: { Authorization: MODEL_HEADER_VALUE },
            },
          ],
        },
      },
    },
    agents: {
      defaults: {
        memorySearch: {
          remote: { headers: { Authorization: MEMORY_HEADER_VALUE } },
        },
      },
      list: [
        {
          id: "demo",
          memorySearch: {
            remote: { headers: { Authorization: LIST_MEMORY_HEADER_VALUE } },
          },
        },
      ],
    },
    diagnostics: {
      otel: { headers: { Authorization: OTEL_HEADER_VALUE } },
    },
    tools: {
      media: {
        image: {
          headers: { Authorization: MEDIA_HEADER_VALUE },
          models: [{ headers: { Authorization: MEDIA_MODEL_HEADER_VALUE } }],
        },
      },
    },
    cron: { webhookToken: WEBHOOK_TOKEN_VALUE },
  };
}

function snapshotFrom(config: OpenClawConfig, raw?: string): ConfigFileSnapshot {
  const text = raw ?? JSON.stringify(config);
  return {
    path: "/tmp/openclaw.json",
    exists: true,
    raw: text,
    parsed: config,
    resolved: config,
    valid: true,
    config,
    hash: "test-hash",
    issues: [],
    warnings: [],
    legacyIssues: [],
  };
}

function expectSecretsRedacted(snapshot: {
  config: OpenClawConfig;
  raw?: string | null;
  parsed?: unknown;
  resolved?: unknown;
}): void {
  const config = snapshot.config;
  expect(config.ui?.seamColor).toBe(SEAM_COLOR);
  expect(config.env?.shellEnv?.enabled).toBe(true);
  expect(config.env?.shellEnv?.timeoutMs).toBe(15000);
  expect(config.cron?.webhookToken).toBe(REDACTED_SENTINEL);
  expect(config.env?.OPENROUTER_API_KEY).toBe(REDACTED_SENTINEL);
  expect(config.env?.CUSTOM_ENV_ENTRY).toBe(REDACTED_SENTINEL);
  expect(config.env?.vars?.GROQ_API_KEY).toBe(REDACTED_SENTINEL);
  expect(config.env?.vars?.CUSTOM_ENV_ENTRY).toBe(REDACTED_SENTINEL);
  expect(config.skills?.entries?.demo?.env?.CUSTOM_SETTING).toBe(REDACTED_SENTINEL);
  expect(config.models?.providers?.demo?.headers?.Authorization).toBe(REDACTED_SENTINEL);
  expect(config.models?.providers?.demo?.models?.[0]?.headers?.Authorization).toBe(
    REDACTED_SENTINEL,
  );
  expect(config.agents?.defaults?.memorySearch?.remote?.headers?.Authorization).toBe(
    REDACTED_SENTINEL,
  );
  expect(config.agents?.list?.[0]?.memorySearch?.remote?.headers?.Authorization).toBe(
    REDACTED_SENTINEL,
  );
  expect(config.diagnostics?.otel?.headers?.Authorization).toBe(REDACTED_SENTINEL);
  expect(config.tools?.media?.image?.headers?.Authorization).toBe(REDACTED_SENTINEL);
  expect(config.tools?.media?.image?.models?.[0]?.headers?.Authorization).toBe(REDACTED_SENTINEL);

  const serialized = JSON.stringify({
    config: snapshot.config,
    raw: snapshot.raw ?? null,
    parsed: snapshot.parsed ?? null,
    resolved: snapshot.resolved ?? null,
  });
  for (const secret of SECRET_VALUES) {
    expect(serialized).not.toContain(secret);
  }
  if (typeof snapshot.raw === "string") {
    expect(snapshot.raw).toContain(SEAM_COLOR);
    expect(snapshot.raw).toContain(REDACTED_SENTINEL);
    for (const secret of SECRET_VALUES) {
      expect(snapshot.raw).not.toContain(secret);
    }
  }
}

function connectFor(scopes: string[]): ConnectParams {
  return {
    minProtocol: 3,
    maxProtocol: 3,
    client: {
      id: GATEWAY_CLIENT_IDS.CLI,
      version: "1.0.0",
      platform: "test",
      mode: GATEWAY_CLIENT_MODES.CLI,
    },
    role: "operator",
    scopes,
  };
}

async function callConfigGet(scopes: string[]): Promise<{
  ok: boolean;
  payload?: ConfigFileSnapshot;
  error?: { message?: string };
}> {
  let ok = false;
  let payload: ConfigFileSnapshot | undefined;
  let error: { message?: string } | undefined;
  const req: RequestFrame = {
    type: "req",
    id: `config-get-${scopes.join("-") || "none"}`,
    method: "config.get",
    params: {},
  };
  await handleGatewayRequest({
    req,
    client: { connect: connectFor(scopes) },
    isWebchatConnect: () => false,
    respond: (nextOk, nextPayload, nextError) => {
      ok = nextOk;
      payload = nextPayload as ConfigFileSnapshot | undefined;
      error = nextError;
    },
    context: {} as GatewayRequestContext,
  });
  return { ok, payload, error };
}

describe("config.get redaction with schema hints", () => {
  it("redacts env, skill env, and header records when real schema hints are supplied", () => {
    const hints = buildConfigSchema().uiHints;
    const source = secretConfig();
    const redacted = redactConfigSnapshot(snapshotFrom(source), hints);
    expectSecretsRedacted(redacted);
    expectSecretsRedacted({
      config: redactConfigObject(source, hints),
      raw: null,
    });
  });

  it("does not return those secrets to operator.read, operator.write, or mobile scopes", async () => {
    const savedEnv = {
      configPath: process.env.OPENCLAW_CONFIG_PATH,
      legacyPath: process.env.CLAWDBOT_CONFIG_PATH,
      cacheFlag: process.env.OPENCLAW_DISABLE_CONFIG_CACHE,
      touched: Object.fromEntries(ENV_KEYS_TOUCHED.map((key) => [key, process.env[key]])) as Record<
        string,
        string | undefined
      >,
    };
    try {
      await withTempHome(async (home) => {
        process.env.OPENCLAW_CONFIG_PATH = path.join(home, ".openclaw", "openclaw.json");
        delete process.env.CLAWDBOT_CONFIG_PATH;
        process.env.OPENCLAW_DISABLE_CONFIG_CACHE = "1";
        clearConfigCache();
        await fs.mkdir(path.dirname(process.env.OPENCLAW_CONFIG_PATH), { recursive: true });
        await writeConfigFile(secretConfig());
        const loaded = await readConfigFileSnapshot();
        expect(loaded.valid, JSON.stringify(loaded.issues)).toBe(true);
        expect(loaded.raw).toContain(OPENROUTER_ENV_VALUE);
        expect(loaded.config.env?.OPENROUTER_API_KEY).toBe(OPENROUTER_ENV_VALUE);

        const scopeSets = [
          ["operator.read"],
          ["operator.write"],
          ["operator.read", "operator.write", "operator.talk.secrets"],
        ];
        const results: Array<{
          scopes: string[];
          result: Awaited<ReturnType<typeof callConfigGet>>;
        }> = [];
        for (const scopes of scopeSets) {
          results.push({ scopes, result: await callConfigGet(scopes) });
        }
        const denied = await callConfigGet([]);
        expect(denied.ok).toBe(false);
        expect(JSON.stringify(denied)).not.toContain(OPENROUTER_ENV_VALUE);
        expect(
          results.map(({ scopes, result }) => ({
            scopes,
            ok: result.ok,
            error: result.error?.message,
            openrouter: result.payload?.config.env?.OPENROUTER_API_KEY,
            plainEnv: result.payload?.config.env?.CUSTOM_ENV_ENTRY,
            groq: result.payload?.config.env?.vars?.GROQ_API_KEY,
            skillEnv: result.payload?.config.skills?.entries?.demo?.env?.CUSTOM_SETTING,
            providerHeader: result.payload?.config.models?.providers?.demo?.headers?.Authorization,
            modelHeader:
              result.payload?.config.models?.providers?.demo?.models?.[0]?.headers?.Authorization,
            memoryHeader:
              result.payload?.config.agents?.defaults?.memorySearch?.remote?.headers?.Authorization,
            listMemoryHeader:
              result.payload?.config.agents?.list?.[0]?.memorySearch?.remote?.headers
                ?.Authorization,
            otelHeader: result.payload?.config.diagnostics?.otel?.headers?.Authorization,
            mediaHeader: result.payload?.config.tools?.media?.image?.headers?.Authorization,
            mediaModelHeader:
              result.payload?.config.tools?.media?.image?.models?.[0]?.headers?.Authorization,
            webhook: result.payload?.config.cron?.webhookToken,
            rawContainsOpenrouter: result.payload?.raw?.includes(OPENROUTER_ENV_VALUE) ?? false,
            parsedContainsOpenrouter: JSON.stringify(result.payload?.parsed ?? {}).includes(
              OPENROUTER_ENV_VALUE,
            ),
            resolvedContainsOpenrouter: JSON.stringify(result.payload?.resolved ?? {}).includes(
              OPENROUTER_ENV_VALUE,
            ),
          })),
        ).toEqual(
          scopeSets.map((scopes) => ({
            scopes,
            ok: true,
            error: undefined,
            openrouter: REDACTED_SENTINEL,
            plainEnv: REDACTED_SENTINEL,
            groq: REDACTED_SENTINEL,
            skillEnv: REDACTED_SENTINEL,
            providerHeader: REDACTED_SENTINEL,
            modelHeader: REDACTED_SENTINEL,
            memoryHeader: REDACTED_SENTINEL,
            listMemoryHeader: REDACTED_SENTINEL,
            otelHeader: REDACTED_SENTINEL,
            mediaHeader: REDACTED_SENTINEL,
            mediaModelHeader: REDACTED_SENTINEL,
            webhook: REDACTED_SENTINEL,
            rawContainsOpenrouter: false,
            parsedContainsOpenrouter: false,
            resolvedContainsOpenrouter: false,
          })),
        );
        for (const { scopes, result } of results) {
          expect(result.ok, `${scopes.join(",")} ${result.error?.message ?? ""}`).toBe(true);
          expect(result.payload, scopes.join(",")).toBeTruthy();
          expectSecretsRedacted({
            config: result.payload?.config ?? {},
            raw: result.payload?.raw,
            parsed: result.payload?.parsed,
            resolved: result.payload?.resolved,
          });
        }
      });
    } finally {
      if (savedEnv.configPath === undefined) {
        delete process.env.OPENCLAW_CONFIG_PATH;
      } else {
        process.env.OPENCLAW_CONFIG_PATH = savedEnv.configPath;
      }
      if (savedEnv.legacyPath === undefined) {
        delete process.env.CLAWDBOT_CONFIG_PATH;
      } else {
        process.env.CLAWDBOT_CONFIG_PATH = savedEnv.legacyPath;
      }
      if (savedEnv.cacheFlag === undefined) {
        delete process.env.OPENCLAW_DISABLE_CONFIG_CACHE;
      } else {
        process.env.OPENCLAW_DISABLE_CONFIG_CACHE = savedEnv.cacheFlag;
      }
      for (const key of ENV_KEYS_TOUCHED) {
        const previous = savedEnv.touched[key];
        if (previous === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previous;
        }
      }
      clearConfigCache();
    }
  });
});
