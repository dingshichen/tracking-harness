import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import type { FastifyInstance } from "fastify";
import { verifyInternalToken, type HarnessApiContext } from "./context.js";
import { registerEventsRoutes } from "./events-routes.js";
import { registerHealthRoutes } from "./health-routes.js";
import { registerInternalRoutes } from "./internal-routes.js";
import { registerRpcRoutes } from "./rpc-routes.js";
import { registerSuperagentRoutes } from "./superagent-routes.js";
import { registerTerminalRoutes } from "./terminal-routes.js";
import { registerUploadRoutes } from "./upload-routes.js";
import { registerWsRoutes } from "./ws-routes.js";

export type { HarnessApiContext } from "./context.js";

export async function registerHarnessApi(
  app: FastifyInstance,
  ctx: HarnessApiContext
): Promise<void> {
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

  if (ctx.expectedInternalToken) {
    app.addHook("onRequest", async (request, reply) => {
      const urlPath = request.url.split("?")[0];
      if (urlPath === "/health" || urlPath === "/health/live" || urlPath === "/health/ready") return;
      const provided = request.headers["x-harness-internal-token"];
      if (!verifyInternalToken(provided, ctx.expectedInternalToken)) {
        return reply.status(401).send({ error: "Unauthorized: invalid internal token" });
      }
    });
  }

  registerHealthRoutes(app, ctx);
  registerInternalRoutes(app, ctx);
  registerSuperagentRoutes(app, ctx);
  registerRpcRoutes(app, ctx);
  registerUploadRoutes(app, ctx);
  registerEventsRoutes(app, ctx);
  registerWsRoutes(app, ctx);
  registerTerminalRoutes(app, ctx);
}
