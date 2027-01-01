import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { isExcludedLibraryFilePath } from "@tracking-harness/protocol";
import { WorkerAttachmentStagingError } from "@tracking-harness/harness-core";
import {
  SandboxRouterDeliverRequestSchema,
  SandboxRouterStopRequestSchema,
  SandboxWorkerDeliverRequestSchema,
  SandboxWorkerLaunchRequestSchema,
  SandboxWorkerStopRequestSchema,
  SandboxWorkerTakeoverResolveRequestSchema
} from "@tracking-harness/superagent-core";
import { parseRuntimeContextHeader, type HarnessApiContext } from "./context.js";
import { MAX_UPLOAD_BODY_LIMIT_BYTES } from "./upload-routes.js";

export function registerSuperagentRoutes(app: FastifyInstance, ctx: HarnessApiContext): void {
  const { driver, engine, expectedInternalToken, isDraining, trackBotHttpRequest } = ctx;

  app.post(
    "/internal/superagent/router/deliver",
    { bodyLimit: MAX_UPLOAD_BODY_LIMIT_BYTES },
    async (request, reply) => {
    if (isDraining()) {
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
    return trackBotHttpRequest(() =>
      engine.getSuperagentHost().deliverToRouter(parsed.data, managedCtx)
    );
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

  app.post(
    "/internal/superagent/worker/launch",
    { bodyLimit: MAX_UPLOAD_BODY_LIMIT_BYTES },
    async (request, reply) => {
    if (isDraining()) {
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
    return trackBotHttpRequest(async () => {
      try {
        return await engine.getSuperagentHost().launchWorker(parsed.data, managedCtx);
      } catch (err) {
        if (err instanceof WorkerAttachmentStagingError) {
          return reply.status(500).send({
            error: err.message,
            code: err.code,
            retryable: err.retryable,
            failedAttachments: err.failedAttachments
          });
        }
        throw err;
      }
    });
  });

  app.post(
    "/internal/superagent/worker/deliver",
    { bodyLimit: MAX_UPLOAD_BODY_LIMIT_BYTES },
    async (request, reply) => {
    if (isDraining()) {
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
    return trackBotHttpRequest(async () => {
      try {
        return await engine.getSuperagentHost().deliverToWorker(parsed.data, managedCtx);
      } catch (err) {
        if (err instanceof WorkerAttachmentStagingError) {
          return reply.status(500).send({
            error: err.message,
            code: err.code,
            retryable: err.retryable,
            failedAttachments: err.failedAttachments
          });
        }
        return reply.status(409).send({ error: err instanceof Error ? err.message : String(err) });
      }
    });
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

  app.post("/internal/superagent/worker/takeover/resolve", async (request, reply) => {
    const parsed = SandboxWorkerTakeoverResolveRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid superagent worker takeover resolve request",
        details: parsed.error.flatten()
      });
    }
    return engine.getSuperagentHost().resolveWorkerTakeover(parsed.data);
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
}
