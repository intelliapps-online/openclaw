import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { REDACTED_SENTINEL } from "../config/redact-snapshot.js";
import {
  connectOk,
  installGatewayTestHooks,
  rpcReq,
  startServerWithClient,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const OPENROUTER_ENV_VALUE = "placeholder-openrouter-env";
const GROQ_VARS_VALUE = "placeholder-groq-vars";
const PLAIN_ENV_VALUE = "placeholder-plain-env";
const SKILL_ENV_VALUE = "placeholder-skill-env";
const PROVIDER_HEADER_VALUE = "placeholder-provider-header";
const MODEL_HEADER_VALUE = "placeholder-model-header";
const WEBHOOK_TOKEN_VALUE = "placeholder-webhook-token";
const SEAM_COLOR = "#336699";

const SECRET_VALUES = [
  OPENROUTER_ENV_VALUE,
  GROQ_VARS_VALUE,
  PLAIN_ENV_VALUE,
  SKILL_ENV_VALUE,
  PROVIDER_HEADER_VALUE,
  MODEL_HEADER_VALUE,
  WEBHOOK_TOKEN_VALUE,
];

type ConfigGetPayload = {
  raw?: string | null;
  config?: {
    ui?: { seamColor?: string };
    env?: {
      OPENROUTER_API_KEY?: string;
      CUSTOM_ENV_ENTRY?: string;
      shellEnv?: { enabled?: boolean };
      vars?: Record<string, string>;
    };
    skills?: { entries?: Record<string, { env?: Record<string, string> }> };
    models?: {
      providers?: Record<
        string,
        { headers?: Record<string, string>; models?: Array<{ headers?: Record<string, string> }> }
      >;
    };
    cron?: { webhookToken?: string };
  };
};

function expectPayloadRedacted(payload: ConfigGetPayload | null | undefined): void {
  expect(payload?.config?.ui?.seamColor).toBe(SEAM_COLOR);
  expect(payload?.config?.env?.shellEnv?.enabled).toBe(true);
  expect(payload?.config?.env?.OPENROUTER_API_KEY).toBe(REDACTED_SENTINEL);
  expect(payload?.config?.env?.CUSTOM_ENV_ENTRY).toBe(REDACTED_SENTINEL);
  expect(payload?.config?.env?.vars?.GROQ_API_KEY).toBe(REDACTED_SENTINEL);
  expect(payload?.config?.env?.vars?.CUSTOM_ENV_ENTRY).toBe(REDACTED_SENTINEL);
  expect(payload?.config?.skills?.entries?.demo?.env?.CUSTOM_SETTING).toBe(REDACTED_SENTINEL);
  expect(payload?.config?.models?.providers?.demo?.headers?.Authorization).toBe(REDACTED_SENTINEL);
  expect(payload?.config?.models?.providers?.demo?.models?.[0]?.headers?.Authorization).toBe(
    REDACTED_SENTINEL,
  );
  expect(payload?.config?.cron?.webhookToken).toBe(REDACTED_SENTINEL);
  const serialized = JSON.stringify(payload ?? {});
  for (const secret of SECRET_VALUES) {
    expect(serialized).not.toContain(secret);
  }
  expect(payload?.raw ?? "").toContain(REDACTED_SENTINEL);
  expect(payload?.raw ?? "").not.toContain(OPENROUTER_ENV_VALUE);
}

describe("gateway config.get secret redaction", () => {
  it("hides env and header secrets from paired read, write, and mobile operator scopes", async () => {
    const { writeConfigFile } = await import("../config/config.js");
    await writeConfigFile({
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
      skills: { entries: { demo: { env: { CUSTOM_SETTING: SKILL_ENV_VALUE } } } },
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
      cron: { webhookToken: WEBHOOK_TOKEN_VALUE },
    });

    const started = await startServerWithClient("secret");
    try {
      const scopesList = [
        ["operator.read"],
        ["operator.write"],
        ["operator.read", "operator.write", "operator.talk.secrets"],
      ];
      const sockets = [started.ws];
      const responses: Array<Awaited<ReturnType<typeof rpcReq<ConfigGetPayload>>>> = [];
      for (let index = 0; index < scopesList.length; index += 1) {
        const ws = index === 0 ? started.ws : new WebSocket(`ws://127.0.0.1:${started.port}`);
        if (index > 0) {
          sockets.push(ws);
          await new Promise<void>((resolve, reject) => {
            ws.once("open", () => resolve());
            ws.once("error", reject);
          });
        }
        const hello = await connectOk(ws, { token: "secret", scopes: scopesList[index] });
        expect(hello.type).toBe("hello-ok");
        responses.push(await rpcReq<ConfigGetPayload>(ws, "config.get", {}));
      }
      for (const res of responses) {
        expect(res.ok, res.error?.message).toBe(true);
        expectPayloadRedacted(res.payload);
      }
      for (const ws of sockets.slice(1)) {
        ws.close();
      }
    } finally {
      started.ws.close();
      await started.server.close();
      started.envSnapshot.restore();
    }
  });
});
