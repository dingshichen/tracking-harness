import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  WebFetchRequestSchema,
  WebSearchRequestSchema
} from "@tracking-harness/protocol";
import type { AuthService } from "../auth/auth-service.js";
import { HttpError } from "../errors.js";
import type { ControlPlaneLifecycleController } from "../lifecycle-controller.js";
import type { WebToolsService } from "../services/web-tools-service.js";

export interface WebToolsProxyDeps {
  authService: AuthService;
  webToolsService: WebToolsService;
  lifecycle?: ControlPlaneLifecycleController;
}

function extractExecutionToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    const val = auth.slice(7).trim();
    if (val) return val;
  }
  return null;
}

/**
 * 注册中控联网工具统一代理路由：
 *   POST /web-tools/search
 *   POST /web-tools/fetch
 * 复用短时执行令牌（llmToken）鉴权，所有上游密钥与安全护栏均在中控服务端完成。
 * @author ding.shichen
 */
export function registerWebToolsProxyRoutes(
  app: FastifyInstance,
  deps: WebToolsProxyDeps
): void {
  app.post("/web-tools/search", async (req) => {
    const token = extractExecutionToken(req);
    if (!token) {
      throw new HttpError(401, "MISSING_LLM_TOKEN", "Missing execution token.");
    }
    const claims = await deps.authService.verifyLlmExecutionToken(token);
    const parsed = WebSearchRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid web_search payload.", parsed.error.flatten());
    }
    const callSourceHeader = req.headers["x-harness-call-source"];
    const callSource: "interactive" | "routine" =
      callSourceHeader === "routine" ? "routine" : "interactive";
    const sessionHeader = req.headers["x-harness-session-id"];
    const sessionId =
      typeof sessionHeader === "string" && sessionHeader.trim() ? sessionHeader.trim() : null;

    const release = deps.lifecycle?.trackWebTool();
    try {
      return await deps.webToolsService.executeSearch(claims, parsed.data, { sessionId, callSource });
    } finally {
      release?.();
    }
  });

  app.post("/web-tools/fetch", async (req) => {
    const token = extractExecutionToken(req);
    if (!token) {
      throw new HttpError(401, "MISSING_LLM_TOKEN", "Missing execution token.");
    }
    const claims = await deps.authService.verifyLlmExecutionToken(token);
    const parsed = WebFetchRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid web_fetch payload.", parsed.error.flatten());
    }
    const callSourceHeader = req.headers["x-harness-call-source"];
    const callSource: "interactive" | "routine" =
      callSourceHeader === "routine" ? "routine" : "interactive";
    const sessionHeader = req.headers["x-harness-session-id"];
    const sessionId =
      typeof sessionHeader === "string" && sessionHeader.trim() ? sessionHeader.trim() : null;

    const release = deps.lifecycle?.trackWebTool();
    try {
      return await deps.webToolsService.executeFetch(claims, parsed.data, { sessionId, callSource });
    } finally {
      release?.();
    }
  });
}
