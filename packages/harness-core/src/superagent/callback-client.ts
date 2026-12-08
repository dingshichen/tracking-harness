import type {
  SuperagentCallbackConfig,
  SuperagentFactEvent,
  SuperagentTokenRefreshRequest,
  SuperagentTokenRefreshResponse,
  SuperagentToolCallRequest
} from "@tracking-harness/superagent-core";
import { createResilientGatewayFetch } from "../utils/resilient-gateway-fetch.js";

/**
 * 沙箱 → 中控 Super-agent 内部回调客户端：
 * - callTool：将 Router/Worker 领域工具调用转发回中控 Engine（唯一写者）；
 * - emitFact：向中控上报执行事实（assignment.started / inputs.read / turn.ended / turn.failed / router.state / 产物）；
 * - refreshToken：向中控按角色/工单安全续期短时 LLM 执行令牌，消除长任务 15 分钟过期中断。
 * @author ding.shichen
 */
export interface SuperagentCallbackClient {
  callTool(
    config: SuperagentCallbackConfig,
    req: SuperagentToolCallRequest,
    signal?: AbortSignal
  ): Promise<unknown>;
  emitFact(
    config: SuperagentCallbackConfig,
    fact: SuperagentFactEvent,
    signal?: AbortSignal
  ): Promise<void>;
  refreshToken?(
    config: SuperagentCallbackConfig,
    req: SuperagentTokenRefreshRequest,
    signal?: AbortSignal
  ): Promise<SuperagentTokenRefreshResponse>;
}

/** 创建走 HTTP 的中控回调客户端，网络抖动时自动重试，单次请求有超时保护。 */
export function createHttpSuperagentCallbackClient(
  fetchImpl: typeof fetch = fetch
): SuperagentCallbackClient {
  const resilientFetch = createResilientGatewayFetch(fetchImpl);
  const postJson = async (
    baseUrl: string,
    token: string,
    path: string,
    body: unknown,
    signal?: AbortSignal
  ): Promise<unknown> => {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    const timeoutSignal = AbortSignal.timeout(30_000);
    const mergedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await resilientFetch(`${cleanBase}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-superagent-callback-token": token
      },
      body: JSON.stringify(body),
      signal: mergedSignal
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }
    if (!res.ok) {
      const msg =
        parsed && typeof parsed === "object" && "error" in parsed
          ? String((parsed as { error?: unknown }).error ?? `HTTP ${res.status}`)
          : `HTTP ${res.status}: ${text.slice(0, 200)}`;
      throw new Error(msg);
    }
    return parsed;
  };

  return {
    callTool: async (config, req, signal) => {
      return postJson(
        config.baseUrl,
        config.token,
        `/internal/superagent/${encodeURIComponent(config.botId)}/tool`,
        req,
        signal
      );
    },
    emitFact: async (config, fact, signal) => {
      await postJson(
        config.baseUrl,
        config.token,
        `/internal/superagent/${encodeURIComponent(config.botId)}/fact`,
        fact,
        signal
      );
    },
    refreshToken: async (config, req, signal) => {
      const res = (await postJson(
        config.baseUrl,
        config.token,
        `/internal/superagent/${encodeURIComponent(config.botId)}/token/refresh`,
        req,
        signal
      )) as SuperagentTokenRefreshResponse;
      if (!res || typeof res.llmToken !== "string" || !res.llmToken.trim()) {
        throw new Error("Control plane returned an empty llmToken during superagent token refresh.");
      }
      return {
        llmToken: res.llmToken.trim(),
        tokenExpiresAt:
          typeof res.tokenExpiresAt === "string" ? res.tokenExpiresAt : ""
      };
    }
  };
}
