import { tool } from "@langchain/core/tools";
import { createMiddleware } from "langchain";
import { z } from "zod";
import type { ManagedWebToolsRuntimeConfig } from "@tracking-harness/protocol";
import type { GatewayTokenResolver } from "../utils/gateway-token.js";
import { createResilientGatewayFetch } from "../utils/resilient-gateway-fetch.js";

/** 网页工具走中控代理所需的开关、会话信息和短期令牌。 */
export interface WebToolsMiddlewareOptions {
  webTools?: ManagedWebToolsRuntimeConfig;
  llmToken?: string;
  /** 动态获取最新短期执行令牌（长回合自动续期 + 401 无感刷新重试）。 */
  resolveLlmToken?: GatewayTokenResolver;
  sessionId: string;
  callSource: "interactive" | "routine";
  fetchImpl?: typeof fetch;
}

async function readGatewayErrorText(res: Response): Promise<{ code?: string; message: string }> {
  try {
    const raw = await res.text();
    if (!raw) {
      return { message: `HTTP ${res.status}` };
    }
    try {
      const parsed = JSON.parse(raw) as { code?: string; error?: string; message?: string };
      return {
        code: typeof parsed.code === "string" ? parsed.code : undefined,
        message:
          (typeof parsed.error === "string" && parsed.error) ||
          (typeof parsed.message === "string" && parsed.message) ||
          `HTTP ${res.status}`
      };
    } catch {
      return { message: raw.slice(0, 300) };
    }
  } catch {
    return { message: `HTTP ${res.status}` };
  }
}

/**
 * 联网搜索与网页抓取内置工具中间件：
 * 根据中控下发的非敏感 `ManagedWebToolsRuntimeConfig` 动态挂载 `web_search` 与 `web_fetch`，
 * 统一通过中控代理路由（携带短时执行令牌 `llmToken`）执行检索与抓取，不在运行时持有任何明文密钥。
 *
 * @author ding.shichen
 */
export function createWebToolsMiddleware(options: WebToolsMiddlewareOptions) {
  const { webTools, llmToken, resolveLlmToken, sessionId, callSource } = options;
  const baseFetch = options.fetchImpl ?? globalThis.fetch;
  const gatewayBase = webTools?.gatewayBaseUrl?.trim().replace(/\/+$/, "");
  const fallbackToken = llmToken?.trim();

  if (!webTools?.enabled || !gatewayBase || (!fallbackToken && !resolveLlmToken)) {
    return createMiddleware({
      name: "WebToolsMiddleware",
      tools: []
    });
  }

  const effectiveTokenResolver: GatewayTokenResolver | undefined = resolveLlmToken
    ? async (opts) => (await resolveLlmToken(opts))?.trim() || fallbackToken
    : undefined;
  const fetchImpl = effectiveTokenResolver
    ? createResilientGatewayFetch(baseFetch, {
        maxRetries: 0,
        resolveAuthToken: effectiveTokenResolver,
        authHeaderMode: "bearer"
      })
    : baseFetch;

  const resolveBearerHeader = async (): Promise<string | undefined> => {
    const t = effectiveTokenResolver
      ? (await effectiveTokenResolver({ forceRefresh: false }))?.trim()
      : fallbackToken;
    return t ? `Bearer ${t}` : undefined;
  };

  const tools = [];

  if (webTools.searchEnabled) {
    const webSearchTool = tool(
      async (input) => {
        try {
          const authHeader = await resolveBearerHeader();
          if (!authHeader) {
            return JSON.stringify({
              ok: false,
              error: "Missing LLM gateway execution token.",
              code: "MISSING_LLM_TOKEN"
            });
          }
          const res = await fetchImpl(`${gatewayBase}/search`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: authHeader,
              "x-harness-session-id": sessionId,
              "x-harness-call-source": callSource
            },
            body: JSON.stringify({
              query: input.query,
              ...(input.count !== undefined ? { count: input.count } : {}),
              ...(input.ori_question !== undefined ? { oriQuestion: input.ori_question } : {}),
              ...(input.need_content !== undefined ? { needContent: input.need_content } : {})
            })
          });
          if (!res.ok) {
            const err = await readGatewayErrorText(res);
            return JSON.stringify({
              ok: false,
              error: err.message,
              code: err.code ?? `HTTP_${res.status}`
            });
          }
          const data = await res.json();
          return JSON.stringify(data);
        } catch (err) {
          return JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            code: "NETWORK_ERROR"
          });
        }
      },
      {
        name: "web_search",
        description:
          "Search the live web for up-to-date facts, documentation, news, or references. Supports search operators like site:, -site:, and quoted phrases. Returns ranked results with title, url, snippet, and summary.",
        schema: z.object({
          query: z
            .string()
            .trim()
            .min(1)
            .max(128)
            .describe("Search query string (1-128 chars). Supports site:, -site:, and quotes."),
          count: z
            .number()
            .int()
            .min(1)
            .max(50)
            .optional()
            .describe("Number of results to return (1-50). Defaults to organization policy."),
          ori_question: z
            .string()
            .trim()
            .max(128)
            .optional()
            .describe("Optional original user question (up to 128 chars) to improve search ranking."),
          need_content: z
            .boolean()
            .optional()
            .describe("Whether to include full page text content when available (default false).")
        })
      }
    );
    tools.push(webSearchTool);
  }

  if (webTools.fetchEnabled) {
    const webFetchTool = tool(
      async (input) => {
        try {
          const authHeader = await resolveBearerHeader();
          if (!authHeader) {
            return JSON.stringify({
              ok: false,
              url: input.url,
              error: "Missing LLM gateway execution token.",
              code: "MISSING_LLM_TOKEN"
            });
          }
          const res = await fetchImpl(`${gatewayBase}/fetch`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: authHeader,
              "x-harness-session-id": sessionId,
              "x-harness-call-source": callSource
            },
            body: JSON.stringify({
              url: input.url,
              ...(input.max_chars !== undefined ? { maxChars: input.max_chars } : {})
            })
          });
          if (!res.ok) {
            const err = await readGatewayErrorText(res);
            return JSON.stringify({
              ok: false,
              url: input.url,
              error: err.message,
              code: err.code ?? `HTTP_${res.status}`
            });
          }
          const data = await res.json();
          return JSON.stringify(data);
        } catch (err) {
          return JSON.stringify({
            ok: false,
            url: input.url,
            error: err instanceof Error ? err.message : String(err),
            code: "NETWORK_ERROR"
          });
        }
      },
      {
        name: "web_fetch",
        description:
          "Fetch a specific public HTTP/HTTPS web page and extract its main content as clean Markdown.",
        schema: z.object({
          url: z
            .string()
            .trim()
            .url()
            .max(8192)
            .describe("Target public http:// or https:// URL to fetch."),
          max_chars: z
            .number()
            .int()
            .min(500)
            .max(200000)
            .optional()
            .describe("Optional maximum number of content characters to return.")
        })
      }
    );
    tools.push(webFetchTool);
  }

  return createMiddleware({
    name: "WebToolsMiddleware",
    tools
  });
}
