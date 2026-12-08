import type { FastifyInstance } from "fastify";
import {
  SuperagentFactEventSchema,
  SuperagentTokenRefreshRequestSchema,
  SuperagentToolCallRequestSchema
} from "@tracking-harness/superagent-core";
import { HttpError } from "../errors.js";
import type { SuperagentOrchestrator } from "./orchestrator.js";
import { verifySuperagentCallbackToken } from "./types.js";

/**
 * 沙箱 → 中控 Super-agent 内部回调路由：
 * - POST /internal/superagent/:botId/tool
 * - POST /internal/superagent/:botId/fact
 * - POST /internal/superagent/:botId/token/refresh
 * 使用每 Bot 沙箱 HMAC 作用域令牌鉴权，所有负载均经 Zod 严格校验。
 * @author ding.shichen
 */
export function registerSuperagentCallbackRoutes(
  app: FastifyInstance,
  orchestrator: SuperagentOrchestrator
): void {
  const assertCallbackToken = (botId: string, headerVal: unknown): string => {
    const provided = typeof headerVal === "string" ? headerVal.trim() : undefined;
    if (!provided || !verifySuperagentCallbackToken(orchestrator.callbackSecret, botId, provided)) {
      throw new HttpError(401, "INVALID_CALLBACK_TOKEN", "Super-agent 内部回调令牌无效。");
    }
    return provided;
  };

  app.post("/internal/superagent/:botId/tool", async (request, reply) => {
    const { botId } = request.params as { botId: string };
    assertCallbackToken(botId, request.headers["x-superagent-callback-token"]);
    const parsed = SuperagentToolCallRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: "Invalid superagent tool call payload", details: parsed.error.flatten() });
    }
    try {
      return await orchestrator.handleToolCall(botId, parsed.data);
    } catch (err) {
      if (err instanceof HttpError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code });
      }
      return reply
        .status(400)
        .send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/internal/superagent/:botId/fact", async (request, reply) => {
    const { botId } = request.params as { botId: string };
    assertCallbackToken(botId, request.headers["x-superagent-callback-token"]);
    const parsed = SuperagentFactEventSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: "Invalid superagent fact payload", details: parsed.error.flatten() });
    }
    await orchestrator.handleFactEvent(botId, parsed.data);
    return { ok: true };
  });

  app.post("/internal/superagent/:botId/token/refresh", async (request, reply) => {
    const { botId } = request.params as { botId: string };
    const providedToken = assertCallbackToken(botId, request.headers["x-superagent-callback-token"]);
    const parsed = SuperagentTokenRefreshRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid superagent token refresh payload",
        details: parsed.error.flatten()
      });
    }
    return orchestrator.handleTokenRefresh(botId, parsed.data, providedToken);
  });
}
