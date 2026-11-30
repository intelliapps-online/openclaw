import type { ExecApprovalManager } from "./exec-approval-manager.js";
import { sanitizeCanvasUrlParamsForForwarding } from "./node-invoke-canvas-url.js";
import { sanitizeSystemRunParamsForForwarding } from "./node-invoke-system-run-approval.js";
import type { GatewayClient } from "./server-methods/types.js";

export function sanitizeNodeInvokeParamsForForwarding(opts: {
  command: string;
  rawParams: unknown;
  client: GatewayClient | null;
  execApprovalManager?: ExecApprovalManager;
  nodeCanvasHostUrl?: string;
}):
  | { ok: true; params: unknown }
  | { ok: false; message: string; details?: Record<string, unknown> } {
  if (opts.command === "system.run") {
    return sanitizeSystemRunParamsForForwarding({
      rawParams: opts.rawParams,
      client: opts.client,
      execApprovalManager: opts.execApprovalManager,
    });
  }
  return sanitizeCanvasUrlParamsForForwarding({
    command: opts.command,
    rawParams: opts.rawParams,
    canvasHostUrl: opts.nodeCanvasHostUrl,
  });
}
