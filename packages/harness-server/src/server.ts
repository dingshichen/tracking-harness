import crypto from "node:crypto";
import path from "node:path";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { z } from "zod";
import {
  ManagedRuntimeContextSchema,
  isExcludedLibraryFilePath,
  resolveAttachmentMimeAndKind,
  type AttachmentRef,
  type HarnessEventEnvelope,
  type IHarnessDriver,
  type ManagedRuntimeContext,
  type SandboxRuntimeStatus
} from "@tracking-harness/protocol";
import {
  SandboxRouterDeliverRequestSchema,
  SandboxRouterStopRequestSchema,
  SandboxWorkerDeliverRequestSchema,
  SandboxWorkerLaunchRequestSchema,
  SandboxWorkerStopRequestSchema
} from "@tracking-harness/superagent-core";
import {
  createId,
  createResilientGatewayFetch,
  HarnessEngine
} from "@tracking-harness/harness-core";
import { parseSafeTerminalId, PtyManager, type TerminalSocketLike } from "./pty-manager.js";
import { dispatchJsonRpc } from "./rpc-dispatcher.js";

function parseClientContext(headers: Record<string, unknown>): {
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

export interface HarnessServerOptions {
  driver: IHarnessDriver;
  engine?: HarnessEngine;
  envLookup?: (key: string) => string | undefined;
  /** 内部服务鉴权令牌（云端沙箱模式强制开启，防止内网直连或容器绕过中控）。 */
  internalToken?: string;
  /** 是否允许在该守护进程内配置并直连本地自定义供应商（云端沙箱必须为 false）。 */
  allowLocalCustomProviders?: boolean;
}

function verifyInternalToken(provided: unknown, expected: string): boolean {
  if (typeof provided !== "string" || !provided) return false;
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

const MAX_UPLOAD_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const DRAIN_BLOCKED_RPC_METHODS = new Set([
  "session.send",
  "session.editAndResend",
  "session.regenerate",
  "session.steer",
  "session.resumeApproval",
  "session.resumeClarification",
  "session.resumeTakeover",
  "routine.trigger",
  "terminal.create",
  "workspace.writeFile",
  "workspace.deleteFile"
]);

/** 仅由中控后台列表或探测发出的轻量只读 RPC，不刷新沙箱业务活跃时间戳。 */
const NON_ACTIVITY_RPC_METHODS = new Set([
  "session.list",
  "session.search",
  "routine.list"
]);

export interface SandboxDrainOptions {
  waitMs?: number;
  revertIfBusy?: boolean;
  /** 允许对仅有空闲 PTY 的容器执行原子排空（用于闲置停机回收，不影响平滑升级的 PTY 保护）。 */
  allowIdlePty?: boolean;
  /** 允许对存在超期挂起中断的容器执行原子排空（用于闲置停机回收）。 */
  allowPendingInterrupts?: boolean;
}

export interface HarnessServerInstance {
  app: FastifyInstance;
  engine: HarnessEngine;
  driver: IHarnessDriver;
  getRuntimeStatus: () => SandboxRuntimeStatus;
  drain: (options?: SandboxDrainOptions) => Promise<{
    drained: boolean;
    status: SandboxRuntimeStatus;
  }>;
  listen: (port?: number, host?: string) => Promise<string>;
  close: (options?: { drainTimeoutMs?: number }) => Promise<void>;
}

export async function createHarnessServer(
  options: HarnessServerOptions
): Promise<HarnessServerInstance> {
  const { driver } = options;
  const expectedInternalToken = options.internalToken?.trim() || "";
  const canSelfRefreshManagedToken = Boolean(expectedInternalToken || driver.mode === "local");
  const managedTokenRefreshFetch = canSelfRefreshManagedToken
    ? createResilientGatewayFetch((...args) => globalThis.fetch(...args))
    : undefined;
  const engine =
    options.engine ??
    new HarnessEngine({
      driver,
      allowLocalCustomProviders: options.allowLocalCustomProviders,
      modelFactoryOptions: {
        envLookup: options.envLookup ?? ((k) => process.env[k])
      },
      ...(canSelfRefreshManagedToken && managedTokenRefreshFetch
        ? {
            refreshManagedRuntimeToken: async (currentCtx, signal) => {
              const llmBase = currentCtx.llmGatewayBaseUrl?.trim().replace(/\/+$/, "");
              const currentLlmToken = currentCtx.llmToken?.trim();
              if (!llmBase || !currentLlmToken) return null;
              const controlPlaneBase = llmBase.replace(/\/llm$/, "");
              const refreshPath = expectedInternalToken
                ? "/internal/sandbox/token/refresh"
                : "/api/auth/llm-token/refresh";
              const timeoutSignal = AbortSignal.timeout(15_000);
              const mergedSignal = signal
                ? AbortSignal.any([signal, timeoutSignal])
                : timeoutSignal;
              const headers: Record<string, string> = {
                "Content-Type": "application/json",
                ...(expectedInternalToken
                  ? { "x-harness-internal-token": expectedInternalToken }
                  : {})
              };
              const res = await managedTokenRefreshFetch(`${controlPlaneBase}${refreshPath}`, {
                method: "POST",
                headers,
                body: JSON.stringify({ currentLlmToken }),
                signal: mergedSignal
              });
              if (!res.ok) return null;
              const parsed = (await res.json().catch(() => null)) as {
                llmToken?: unknown;
                tokenExpiresAt?: unknown;
              } | null;
              if (!parsed || typeof parsed.llmToken !== "string" || !parsed.llmToken.trim()) {
                return null;
              }
              return {
                llmToken: parsed.llmToken.trim(),
                ...(typeof parsed.tokenExpiresAt === "string" && parsed.tokenExpiresAt.trim()
                  ? { tokenExpiresAt: parsed.tokenExpiresAt.trim() }
                  : {})
              };
            }
          }
        : {})
    });

  const ptyManager = new PtyManager({ driver });
  const startedAtMs = Date.now();
  const startedAtIso = new Date(startedAtMs).toISOString();
  const buildVersion = process.env.SANDBOX_BUILD_VERSION?.trim() || undefined;
  let draining = false;
  let activeSseStreams = 0;
  let activeWsConnections = 0;
  let activeBotHttpRequests = 0;
  let lastHttpActivityAtMs = startedAtMs;

  const touchServerActivity = () => {
    lastHttpActivityAtMs = Date.now();
  };

  const getRuntimeStatus = (): SandboxRuntimeStatus => {
    const nowMs = Date.now();
    const activity = engine.getActivitySnapshot();
    const activePtys = ptyManager.getActiveCount();
    const attachedPtySockets = ptyManager.getAttachedSocketCount();
    const effectiveBotInvocations = Math.max(activity.activeBotInvocations, activeBotHttpRequests);
    const busyReasons = [...activity.busyReasons];
    if (effectiveBotInvocations > 0 && !busyReasons.includes("bot_invoke")) {
      busyReasons.push("bot_invoke");
    }
    if (activePtys > 0 && !busyReasons.includes("pty")) {
      busyReasons.push("pty");
    }
    const engineLastMs = engine.getLastActivityAtMs();
    const ptyLastMs = ptyManager.getLastActivityAtMs();
    const hasHardExecution =
      activity.activeRuns > 0 || activity.startingRuns > 0 || effectiveBotInvocations > 0;
    const effectiveLastActivityMs = hasHardExecution
      ? nowMs
      : Math.max(lastHttpActivityAtMs, engineLastMs, ptyLastMs ?? 0);
    return {
      ok: true,
      mode: driver.mode,
      draining,
      busy: busyReasons.length > 0,
      busyReasons,
      activeRuns: activity.activeRuns,
      startingRuns: activity.startingRuns,
      activeBotInvocations: effectiveBotInvocations,
      pendingInterrupts: activity.pendingInterrupts,
      activePtys,
      attachedPtySockets,
      activeSseStreams,
      activeWsConnections,
      lastActivityAt: new Date(effectiveLastActivityMs).toISOString(),
      lastPtyActivityAt: ptyLastMs !== null ? new Date(ptyLastMs).toISOString() : null,
      idleSec: Math.max(0, Math.round((nowMs - effectiveLastActivityMs) / 1000)),
      ...(buildVersion ? { buildVersion } : {}),
      startedAt: startedAtIso,
      uptimeSec: Math.max(0, Math.round((nowMs - startedAtMs) / 1000))
    };
  };

  const isStatusBlockingDrain = (
    status: SandboxRuntimeStatus,
    drainOpts: SandboxDrainOptions
  ): boolean => {
    if (status.activeRuns > 0 || status.startingRuns > 0 || status.activeBotInvocations > 0) {
      return true;
    }
    if (!drainOpts.allowPendingInterrupts && status.pendingInterrupts > 0) {
      return true;
    }
    if (!drainOpts.allowIdlePty && status.activePtys > 0) {
      return true;
    }
    return false;
  };

  const drainServer = async (
    drainOpts: SandboxDrainOptions = {}
  ): Promise<{ drained: boolean; status: SandboxRuntimeStatus }> => {
    draining = true;
    let status = getRuntimeStatus();
    if (!isStatusBlockingDrain(status, drainOpts)) {
      return { drained: true, status };
    }
    const waitMs = Math.max(0, Math.min(drainOpts.waitMs ?? 0, 600_000));
    const canWaitForRunsOnly =
      (drainOpts.allowPendingInterrupts || status.pendingInterrupts === 0) &&
      (drainOpts.allowIdlePty || status.activePtys === 0);
    if (waitMs > 0 && canWaitForRunsOnly) {
      await engine.waitForIdle(waitMs);
      status = getRuntimeStatus();
      if (!isStatusBlockingDrain(status, drainOpts)) {
        return { drained: true, status };
      }
    }
    if (drainOpts.revertIfBusy) {
      draining = false;
      status = getRuntimeStatus();
    }
    return { drained: false, status };
  };

  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 * 1024 });
  await app.register(cors, { origin: true });
  // 兼容 Chromium/WebView2 Private Network Access 预检（如 https/tauri 源访问 127.0.0.1）
  app.addHook("onSend", async (request, reply) => {
    if (request.headers["access-control-request-private-network"] === "true") {
      reply.header("Access-Control-Allow-Private-Network", "true");
    }
  });
  await app.register(websocket);

  app.setErrorHandler((err, request, reply) => {
    if (
      (err as { code?: string }).code === "FST_ERR_CTP_BODY_TOO_LARGE" &&
      (request.url.split("?")[0] ?? "") === "/upload"
    ) {
      return reply.status(413).send({
        error: "文件体积超过 10 MB 上限。",
        code: "ATTACHMENT_TOO_LARGE"
      });
    }
    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === "number"
        ? (err as { statusCode: number }).statusCode
        : 500;
    const message = err instanceof Error ? err.message : String(err);
    return reply.status(statusCode).send({
      statusCode,
      error: err instanceof Error ? err.name || "Error" : "Error",
      message
    });
  });

  if (expectedInternalToken) {
    app.addHook("onRequest", async (request, reply) => {
      const urlPath = request.url.split("?")[0];
      if (urlPath === "/health" || urlPath === "/health/live" || urlPath === "/health/ready") return;
      const provided = request.headers["x-harness-internal-token"];
      if (!verifyInternalToken(provided, expectedInternalToken)) {
        return reply.status(401).send({ error: "Unauthorized: invalid internal token" });
      }
    });
  }

  app.get("/health", async () => {
    const runtime = getRuntimeStatus();
    return {
      ok: true,
      mode: driver.mode,
      workspaceRoot: driver.fs.getRootPath(),
      takeoverCapable: Boolean(driver.browser?.isGuiCapable),
      vncEndpoint: driver.browser?.getVncEndpoint(),
      managed: Boolean(engine.getManagedContext()?.managed),
      draining: runtime.draining,
      busy: runtime.busy,
      ...(buildVersion ? { buildVersion } : {})
    };
  });

  app.get("/health/live", async () => ({
    ok: true,
    mode: driver.mode
  }));

  app.get("/health/ready", async (_request, reply) => {
    if (draining) {
      return reply.status(503).send({
        ok: false,
        draining: true,
        code: "SANDBOX_DRAINING"
      });
    }
    return { ok: true, mode: driver.mode, draining: false };
  });

  app.get("/internal/status", async () => getRuntimeStatus());

  app.post("/internal/drain", async (request) => {
    const body = (request.body ?? {}) as SandboxDrainOptions;
    return drainServer({
      waitMs: typeof body.waitMs === "number" ? body.waitMs : 0,
      revertIfBusy: Boolean(body.revertIfBusy),
      allowIdlePty: Boolean(body.allowIdlePty),
      allowPendingInterrupts: Boolean(body.allowPendingInterrupts)
    });
  });

  app.post("/internal/drain/cancel", async () => {
    draining = false;
    return { ok: true, status: getRuntimeStatus() };
  });

  app.post("/internal/runtime-context", async (request, reply) => {
    const parsed = ManagedRuntimeContextSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Invalid runtime context", details: parsed.error.flatten() });
    }
    engine.setManagedContext(parsed.data);
    return { ok: true, managed: parsed.data.managed, modelCount: parsed.data.models.length };
  });

  function parseRuntimeContextHeader(request: FastifyRequest): ManagedRuntimeContext | undefined {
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

  function applyRuntimeContextHeader(request: FastifyRequest): void {
    const ctx = parseRuntimeContextHeader(request);
    if (ctx) {
      engine.setManagedContext(ctx);
    }
  }

  app.post("/internal/superagent/router/deliver", async (request, reply) => {
    if (draining) {
      return reply.status(503).send({
        error: "沙箱正在平滑升级，请稍候。",
        code: "SANDBOX_DRAINING"
      });
    }
    const parsed = SandboxRouterDeliverRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: "Invalid superagent router deliver request", details: parsed.error.flatten() });
    }
    const managedCtx = parseRuntimeContextHeader(request);
    activeBotHttpRequests += 1;
    try {
      return await engine.getSuperagentHost().deliverToRouter(parsed.data, managedCtx);
    } finally {
      activeBotHttpRequests = Math.max(0, activeBotHttpRequests - 1);
    }
  });

  app.post("/internal/superagent/router/stop", async (request, reply) => {
    const parsed = SandboxRouterStopRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: "Invalid superagent router stop request", details: parsed.error.flatten() });
    }
    return engine.getSuperagentHost().stopRouter(parsed.data);
  });

  app.post("/internal/superagent/worker/launch", async (request, reply) => {
    if (draining) {
      return reply.status(503).send({
        error: "沙箱正在平滑升级，请稍候。",
        code: "SANDBOX_DRAINING"
      });
    }
    const parsed = SandboxWorkerLaunchRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: "Invalid superagent worker launch request", details: parsed.error.flatten() });
    }
    const managedCtx = parseRuntimeContextHeader(request);
    activeBotHttpRequests += 1;
    try {
      return await engine.getSuperagentHost().launchWorker(parsed.data, managedCtx);
    } finally {
      activeBotHttpRequests = Math.max(0, activeBotHttpRequests - 1);
    }
  });

  app.post("/internal/superagent/worker/deliver", async (request, reply) => {
    if (draining) {
      return reply.status(503).send({
        error: "沙箱正在平滑升级，请稍候。",
        code: "SANDBOX_DRAINING"
      });
    }
    const parsed = SandboxWorkerDeliverRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: "Invalid superagent worker deliver request", details: parsed.error.flatten() });
    }
    const managedCtx = parseRuntimeContextHeader(request);
    activeBotHttpRequests += 1;
    try {
      return await engine.getSuperagentHost().deliverToWorker(parsed.data, managedCtx);
    } catch (err) {
      return reply.status(409).send({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      activeBotHttpRequests = Math.max(0, activeBotHttpRequests - 1);
    }
  });

  app.post("/internal/superagent/worker/stop", async (request, reply) => {
    const parsed = SandboxWorkerStopRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: "Invalid superagent worker stop request", details: parsed.error.flatten() });
    }
    return engine.getSuperagentHost().stopWorker(parsed.data);
  });

  app.post("/internal/superagent/files/check", async (request, reply) => {
    if (!expectedInternalToken) return reply.status(404).send();
    const parsed = z
      .array(z.string().refine((filePath) => !isExcludedLibraryFilePath(filePath)))
      .max(1000)
      .safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: "文件路径无效。" });
    const stat = driver.fs.stat?.bind(driver.fs);
    if (!stat) return reply.status(501).send({ error: "当前环境无法检查文件。" });

    const missingPaths: string[] = [];
    for (const filePath of parsed.data) {
      try {
        if ((await stat(filePath)).isDir) missingPaths.push(filePath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") missingPaths.push(filePath);
      }
    }
    return { missingPaths };
  });

  app.get("/internal/superagent/status", async () => {
    return engine.getSuperagentHost().getStatusSnapshot();
  });

  app.get("/internal/superagent/diagnostics", async (request) => {
    const q = (request.query ?? {}) as { botId?: string };
    const botId = typeof q.botId === "string" && q.botId.trim() ? q.botId.trim() : undefined;
    return {
      mode: driver.mode,
      checkedAt: new Date().toISOString(),
      ...engine.getSuperagentHost().getDiagnosticsSnapshot(botId)
    };
  });

  app.post("/rpc", async (request, reply) => {
    const rawBody = request.body as { id?: unknown; method?: string } | undefined;
    if (draining && typeof rawBody?.method === "string" && DRAIN_BLOCKED_RPC_METHODS.has(rawBody.method)) {
      return reply.status(503).send({
        jsonrpc: "2.0",
        id: rawBody.id ?? null,
        error: {
          code: -32053,
          message: "沙箱正在维护或休眠，请稍候。",
          data: { code: "SANDBOX_DRAINING" }
        }
      });
    }
    if (typeof rawBody?.method === "string" && !NON_ACTIVITY_RPC_METHODS.has(rawBody.method)) {
      touchServerActivity();
    }
    applyRuntimeContextHeader(request);
    const clientContext = parseClientContext(request.headers as Record<string, unknown>);
    return dispatchJsonRpc(request.body, { engine, driver, ptyManager, clientContext });
  });

  app.post("/upload", async (request, reply) => {
    touchServerActivity();
    const body = request.body as
      | { name?: string; contentBase64?: string; mimeType?: string; sessionId?: string }
      | undefined;
    if (!body || typeof body.name !== "string" || !body.name.trim() || typeof body.contentBase64 !== "string") {
      return reply.status(400).send({ error: "上传参数无效，缺少文件名或文件内容。" });
    }
    const rawBaseName = path.basename(body.name.trim());
    if (!rawBaseName || rawBaseName === "." || rawBaseName === "..") {
      return reply.status(400).send({ error: "文件名无效，无法上传附件。" });
    }
    const displayName = rawBaseName.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim() || "attachment";
    const safeName = rawBaseName.replace(/[^a-zA-Z0-9._-]/g, "_");
    if (!safeName || safeName === "." || safeName === "..") {
      return reply.status(400).send({ error: "文件名无效，无法上传附件。" });
    }

    let targetFs = driver.fs;
    const requestedSessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
    if (requestedSessionId) {
      const session = await driver.persistence.sessions.get(requestedSessionId);
      if (!session) {
        return reply.status(404).send({ error: "未找到目标会话，无法上传附件。" });
      }
      if (driver.fs.withRootPath) {
        targetFs = driver.fs.withRootPath(session.workspaceRoot);
      }
    }

    const decoded = Buffer.from(body.contentBase64, "base64");
    if (decoded.byteLength === 0) {
      return reply.status(400).send({
        error: "附件内容不能为空。",
        code: "INVALID_UPLOAD"
      });
    }
    if (decoded.byteLength > MAX_UPLOAD_ATTACHMENT_BYTES) {
      return reply.status(413).send({
        error: "文件体积超过 10 MB 上限。",
        code: "ATTACHMENT_TOO_LARGE"
      });
    }

    const stamp = Date.now();
    let relPath = `/.tracking-harness/uploads/${stamp}_${safeName}`;
    if (await targetFs.exists(relPath)) {
      relPath = `/.tracking-harness/uploads/${stamp}_${createId("u")}_${safeName}`;
    }

    const resolved = resolveAttachmentMimeAndKind(safeName, body.mimeType);
    const effectiveMimeType = resolved.mimeType;
    const writeRes = targetFs.writeBinary
      ? await targetFs.writeBinary(relPath, decoded)
      : await targetFs.write(relPath, decoded.toString("utf8"));
    if (writeRes.error) {
      return reply.status(500).send({ error: `写入附件失败：${writeRes.error}` });
    }

    const attachment: AttachmentRef = {
      id: createId("att"),
      kind: resolved.kind,
      name: displayName,
      path: writeRes.path ?? relPath,
      mimeType: effectiveMimeType,
      sizeBytes: decoded.byteLength
    };
    return attachment;
  });

  app.get("/events/:sessionId", async (request, reply) => {
    const { sessionId } = request.params as { sessionId: string };
    const query = request.query as { afterSeq?: string };
    const lastEventIdHeader = request.headers["last-event-id"];
    const afterSeq = Number(
      query.afterSeq ?? (typeof lastEventIdHeader === "string" ? lastEventIdHeader : "0")
    ) || 0;

    request.raw.socket?.setNoDelay?.(true);
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*"
    });
    reply.raw.flushHeaders?.();

    const writeEnvelope = (env: { seq: number; replay?: boolean }, isReplay = false) => {
      const payload = isReplay ? { ...env, replay: true } : env;
      reply.raw.write(`id: ${env.seq}\n`);
      reply.raw.write(`event: harness\n`);
      reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    let lastSentSeq = afterSeq;
    let replayDone = false;
    let disposed = false;
    const buffered: HarnessEventEnvelope[] = [];
    activeSseStreams += 1;

    const cleanupSse = () => {
      if (disposed) return;
      disposed = true;
      activeSseStreams = Math.max(0, activeSseStreams - 1);
      clearInterval(heartbeat);
      unsubscribe();
    };

    const unsubscribe = engine.subscribeSessionEvents(sessionId, (env) => {
      if (disposed) return;
      if (!replayDone) {
        buffered.push(env);
        return;
      }
      if (env.seq <= lastSentSeq) return;
      lastSentSeq = env.seq;
      writeEnvelope(env, false);
    });

    const heartbeat = setInterval(() => {
      if (!disposed) {
        reply.raw.write(`: heartbeat\n\n`);
      }
    }, 15_000);
    heartbeat.unref?.();

    request.raw.on("close", cleanupSse);

    const missed = await driver.persistence.events.readAfter(sessionId, afterSeq);
    if (disposed) {
      return reply;
    }
    for (const env of missed) {
      if (env.seq <= lastSentSeq) continue;
      writeEnvelope(env, true);
      lastSentSeq = env.seq;
    }
    for (const env of buffered) {
      if (env.seq <= lastSentSeq) continue;
      writeEnvelope(env, false);
      lastSentSeq = env.seq;
    }
    buffered.length = 0;
    replayDone = true;

    return reply;
  });

  app.get("/ws", { websocket: true }, (socket, req) => {
    const subscriptions = new Map<string, () => void>();
    const wsClientContext = parseClientContext(req.headers as Record<string, unknown>);
    let socketClosed = false;
    activeWsConnections += 1;

    socket.on("message", async (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg.type === "subscribe" && typeof msg.sessionId === "string") {
          const sessionId = msg.sessionId;
          const afterSeq = typeof msg.afterSeq === "number" ? msg.afterSeq : 0;

          subscriptions.get(sessionId)?.();

          let lastSentSeq = afterSeq;
          let replayDone = false;
          let subDisposed = false;
          const buffered: HarnessEventEnvelope[] = [];

          const rawUnsub = engine.subscribeSessionEvents(sessionId, (env) => {
            if (subDisposed || socketClosed) return;
            if (!replayDone) {
              buffered.push(env);
              return;
            }
            if (env.seq <= lastSentSeq) return;
            lastSentSeq = env.seq;
            if (socket.readyState === 1) {
              socket.send(JSON.stringify({ type: "event", envelope: env }));
            }
          });
          const cleanupSub = () => {
            subDisposed = true;
            rawUnsub();
          };
          subscriptions.set(sessionId, cleanupSub);

          const missed = await driver.persistence.events.readAfter(sessionId, afterSeq);
          if (subDisposed || socketClosed) {
            cleanupSub();
            return;
          }
          for (const env of missed) {
            if (env.seq <= lastSentSeq) continue;
            lastSentSeq = env.seq;
            if (socket.readyState === 1) {
              socket.send(JSON.stringify({ type: "event", envelope: { ...env, replay: true } }));
            }
          }
          for (const env of buffered) {
            if (env.seq <= lastSentSeq) continue;
            lastSentSeq = env.seq;
            if (socket.readyState === 1) {
              socket.send(JSON.stringify({ type: "event", envelope: env }));
            }
          }
          buffered.length = 0;
          replayDone = true;

          if (socket.readyState === 1) {
            socket.send(JSON.stringify({ type: "subscribed", sessionId, lastSeq: lastSentSeq }));
          }
          return;
        }

        if (msg.type === "unsubscribe" && typeof msg.sessionId === "string") {
          subscriptions.get(msg.sessionId)?.();
          subscriptions.delete(msg.sessionId);
          return;
        }

        // 否则将其视为 JSON-RPC 2.0 帧
        if (
          draining &&
          typeof msg.method === "string" &&
          DRAIN_BLOCKED_RPC_METHODS.has(msg.method)
        ) {
          socket.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id ?? null,
              error: {
                code: -32053,
                message: "沙箱正在平滑升级，请稍候。",
                data: { code: "SANDBOX_DRAINING" }
              }
            })
          );
          return;
        }
        if (typeof msg.method === "string" && !NON_ACTIVITY_RPC_METHODS.has(msg.method)) {
          touchServerActivity();
        }
        const rpcRes = await dispatchJsonRpc(msg, {
          engine,
          driver,
          ptyManager,
          clientContext: wsClientContext
        });
        socket.send(JSON.stringify(rpcRes));
      } catch (err) {
        socket.send(
          JSON.stringify({
            type: "error",
            message: err instanceof Error ? err.message : String(err)
          })
        );
      }
    });

    socket.on("close", () => {
      if (!socketClosed) {
        socketClosed = true;
        activeWsConnections = Math.max(0, activeWsConnections - 1);
      }
      for (const unsub of subscriptions.values()) {
        unsub();
      }
      subscriptions.clear();
    });
  });

  const handleTerminalWs = async (socket: TerminalSocketLike, req: FastifyRequest) => {
    const params = req.params as { sessionId: string; terminalId?: string };
    const query = (req.query ?? {}) as {
      terminalId?: string;
      title?: string;
      cols?: string;
      rows?: string;
    };
    const rawTerminalId = params.terminalId ?? query.terminalId;
    if (rawTerminalId !== undefined && rawTerminalId !== "") {
      const safeTerminalId = parseSafeTerminalId(rawTerminalId);
      if (!safeTerminalId) {
        socket.send("Invalid terminalId.\r\n");
        socket.close(4400, "Invalid terminalId");
        return;
      }
      const cols = Number(query.cols);
      const rows = Number(query.rows);
      await ptyManager.attachSocket(params.sessionId, safeTerminalId, socket, {
        title: query.title,
        cols: Number.isInteger(cols) && cols > 0 ? cols : undefined,
        rows: Number.isInteger(rows) && rows > 0 ? rows : undefined
      });
      return;
    }

    await ptyManager.attachEphemeral(params.sessionId, socket);
  };

  app.get("/ws/terminal/:sessionId", { websocket: true }, handleTerminalWs);
  app.get("/ws/terminal/:sessionId/:terminalId", { websocket: true }, handleTerminalWs);

  // 服务启动时清理上次异常退出遗留的企业合规临时会话
  await engine.purgeEphemeralSessions().catch(() => 0);

  let closePromise: Promise<void> | null = null;

  return {
    app,
    engine,
    driver,
    getRuntimeStatus,
    drain: drainServer,
    listen: async (port = 14310, host = "127.0.0.1") => {
      return app.listen({ port, host });
    },
    close: async (closeOpts?: { drainTimeoutMs?: number }) => {
      if (closePromise) {
        return closePromise;
      }
      closePromise = (async () => {
        draining = true;
        const drainTimeoutMs = Math.max(0, closeOpts?.drainTimeoutMs ?? 0);
        if (drainTimeoutMs > 0) {
          await engine.waitForIdle(drainTimeoutMs);
        }
        await engine.getSuperagentHost().shutdownAll(3_000).catch(() => {});
        ptyManager.closeAll();
        await engine.purgeEphemeralSessions().catch(() => 0);
        app.server.closeIdleConnections?.();
        const forceCloseTimer = setTimeout(() => {
          app.server.closeAllConnections?.();
        }, 300);
        forceCloseTimer.unref?.();
        try {
          await app.close();
        } finally {
          clearTimeout(forceCloseTimer);
        }
        await driver.close();
      })();
      return closePromise;
    }
  };
}
