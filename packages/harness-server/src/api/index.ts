import crypto from "node:crypto";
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

const LOCAL_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const DESKTOP_SHELL_ORIGINS = new Set([
  "tauri://localhost",
  "https://tauri.localhost",
  "http://tauri.localhost",
  "app://localhost"
]);
const WS_TICKET_TTL_MS = 30_000;

/**
 * 校验请求 Origin 是否为允许访问本地守护进程的可信来源，防止第三方网页跨域探测或 CSWSH 攻击。
 * @author ding.shichen
 */
export function isAllowedHarnessOrigin(origin?: string): boolean {
  if (!origin) return true;
  const normalized = origin.trim().replace(/\/+$/, "");
  if (!normalized) return false;
  if (normalized.toLowerCase() === "null") return false;
  if (LOCAL_ORIGIN_RE.test(normalized) || DESKTOP_SHELL_ORIGINS.has(normalized.toLowerCase())) {
    return true;
  }
  const extra = process.env.HARNESS_ALLOWED_ORIGINS?.split(",") ?? [];
  return extra.some((item) => item.trim().replace(/\/+$/, "") === normalized);
}

export async function registerHarnessApi(
  app: FastifyInstance,
  ctx: HarnessApiContext
): Promise<void> {
  const wsTickets = new Map<string, number>();
  const consumeWsTicket = (rawTicket: unknown): boolean => {
    if (typeof rawTicket !== "string" || !rawTicket.trim()) return false;
    const now = Date.now();
    for (const [k, exp] of wsTickets) {
      if (exp <= now) wsTickets.delete(k);
    }
    const exp = wsTickets.get(rawTicket);
    if (!exp || exp <= now) return false;
    wsTickets.delete(rawTicket);
    return true;
  };

  await app.register(cors, {
    origin: (origin, cb) => cb(null, isAllowedHarnessOrigin(origin))
  });
  // 兼容 Chromium/WebView2 Private Network Access 预检（如 https/tauri 源访问 127.0.0.1）
  app.addHook("onSend", async (request, reply) => {
    const reqOrigin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
    if (
      request.headers["access-control-request-private-network"] === "true" &&
      isAllowedHarnessOrigin(reqOrigin)
    ) {
      reply.header("Access-Control-Allow-Private-Network", "true");
    }
  });
  await app.register(websocket);

  // 全局 Origin 校验（覆盖 /ws 与 /ws/terminal/* 升级握手，防御跨站 WebSocket 劫持 CSWSH）
  app.addHook("onRequest", async (request, reply) => {
    const urlPath = request.url.split("?")[0] ?? "";
    if (urlPath === "/health" || urlPath === "/health/live" || urlPath === "/health/ready") return;
    if (typeof request.headers.origin === "string" && !isAllowedHarnessOrigin(request.headers.origin)) {
      return reply.status(403).send({
        error: "FORBIDDEN_ORIGIN",
        message: "不允许的跨站来源请求。"
      });
    }
  });

  app.setErrorHandler((err, request, reply) => {
    const errCode = (err as { code?: string }).code;
    const urlPath = request.url.split("?")[0] ?? "";
    if (errCode === "FST_ERR_CTP_BODY_TOO_LARGE" && urlPath === "/upload") {
      return reply.status(413).send({
        error: "文件体积超过 100 MB 上限。",
        code: "ATTACHMENT_TOO_LARGE"
      });
    }
    if (errCode === "FST_ERR_CTP_BODY_TOO_LARGE" && urlPath === "/rpc") {
      return reply.status(413).send({
        error: "请求体体积超过上限，请确保导入技能目录不超过 50 MB。",
        code: "RPC_BODY_TOO_LARGE"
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
      if (request.method === "OPTIONS") return;
      const urlPath = request.url.split("?")[0] ?? "";
      if (urlPath === "/health" || urlPath === "/health/live" || urlPath === "/health/ready") return;
      const provided = request.headers["x-harness-internal-token"];
      if (verifyInternalToken(provided, ctx.expectedInternalToken)) {
        return;
      }
      // 允许浏览器原生 WebSocket 与 SSE 通过一次性短时 ticket 完成鉴权
      const isTicketAllowedRoute =
        urlPath === "/ws" ||
        urlPath.startsWith("/ws/terminal/") ||
        urlPath.startsWith("/events/");
      if (isTicketAllowedRoute) {
        const query = (request.query ?? {}) as Record<string, unknown>;
        if (consumeWsTicket(query.ticket)) {
          return;
        }
      }
      return reply.status(401).send({ error: "Unauthorized: invalid internal token" });
    });

    app.post("/internal/ws-ticket", async (_request, reply) => {
      const now = Date.now();
      for (const [k, exp] of wsTickets) {
        if (exp <= now) wsTickets.delete(k);
      }
      const ticket = crypto.randomBytes(24).toString("hex");
      const expiresAt = now + WS_TICKET_TTL_MS;
      wsTickets.set(ticket, expiresAt);
      return reply.send({ ticket, expiresAt });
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
