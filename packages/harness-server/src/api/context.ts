import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import {
  ManagedRuntimeContextSchema,
  type IHarnessDriver,
  type ManagedRuntimeContext,
  type SandboxRuntimeStatus
} from "@tracking-harness/protocol";
import type { HarnessEngine } from "@tracking-harness/harness-core";
import type { PtyManager } from "../pty-manager.js";
import type { SandboxDrainOptions } from "../server.js";

export const DRAIN_BLOCKED_RPC_METHODS = new Set([
  "session.create",
  "session.send",
  "session.editAndResend",
  "session.regenerate",
  "session.steer",
  "session.resumeApproval",
  "session.resumeClarification",
  "session.resumeTakeover",
  "session.submitDiffComments",
  "session.sideChat",
  "session.fork",
  "session.rewind",
  "session.compact",
  "routine.trigger",
  "terminal.create",
  "workspace.writeFile",
  "workspace.deleteFile",
  "workspace.checkoutBranch",
  "skills.write",
  "skills.import",
  "skills.delete",
  "memories.write",
  "memories.delete"
]);

/** 仅由中控后台列表或探测发出的轻量只读 RPC，不刷新沙箱业务活跃时间戳。 */
export const NON_ACTIVITY_RPC_METHODS = new Set([
  "session.list",
  "session.getSummary",
  "session.search",
  "routine.list"
]);

export interface HarnessApiContext {
  driver: IHarnessDriver;
  engine: HarnessEngine;
  ptyManager: PtyManager;
  expectedInternalToken: string;
  buildVersion?: string;
  getRuntimeStatus: () => SandboxRuntimeStatus;
  isDraining: () => boolean;
  setDraining: (value: boolean) => void;
  drainServer: (options?: SandboxDrainOptions) => Promise<{
    drained: boolean;
    status: SandboxRuntimeStatus;
  }>;
  requestShutdown?: (options?: { drainTimeoutMs?: number }) => void;
  touchServerActivity: () => void;
  incrementSseStreams: () => void;
  decrementSseStreams: () => void;
  incrementWsConnections: () => void;
  decrementWsConnections: () => void;
  trackBotHttpRequest: <T>(fn: () => Promise<T>) => Promise<T>;
}

export function verifyInternalToken(provided: unknown, expected: string): boolean {
  if (typeof provided !== "string" || !provided) return false;
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function parseClientContext(headers: Record<string, unknown>): {
  clientId?: string;
  deviceLabel?: string;
} {
  const rawClientId =
    typeof headers["x-harness-client-id"] === "string"
      ? headers["x-harness-client-id"].trim()
      : "";
  const rawDeviceLabel =
    typeof headers["x-harness-device-label"] === "string"
      ? headers["x-harness-device-label"].trim()
      : "";
  let deviceLabel: string | undefined;
  if (rawDeviceLabel) {
    try {
      deviceLabel = decodeURIComponent(rawDeviceLabel).slice(0, 120);
    } catch {
      deviceLabel = rawDeviceLabel.slice(0, 120);
    }
  }
  return {
    ...(rawClientId ? { clientId: rawClientId.slice(0, 120) } : {}),
    ...(deviceLabel ? { deviceLabel } : {})
  };
}

export function parseRuntimeContextHeader(
  request: FastifyRequest
): ManagedRuntimeContext | undefined {
  const ctxHeader = request.headers["x-harness-runtime-context"];
  if (typeof ctxHeader === "string" && ctxHeader.trim()) {
    try {
      const decoded = JSON.parse(Buffer.from(ctxHeader, "base64url").toString("utf8"));
      const parsed = ManagedRuntimeContextSchema.safeParse(decoded);
      if (parsed.success) {
        return parsed.data;
      }
    } catch {
      // 忽略格式错误的运行时上下文头
    }
  }
  return undefined;
}

export function applyRuntimeContextHeader(
  request: FastifyRequest,
  engine: HarnessEngine
): void {
  const ctx = parseRuntimeContextHeader(request);
  if (ctx) {
    engine.setManagedContext(ctx);
  }
}
