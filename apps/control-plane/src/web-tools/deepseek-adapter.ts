import type {
  WebFetchRequest,
  WebSearchRequest,
  WebSearchResultItem,
  WebToolProviderCheckResult
} from "@tracking-harness/protocol";
import {
  WebToolsUpstreamError,
  type IWebToolsProviderAdapter,
  type WebToolsAdapterExecutionContext
} from "./web-tools-adapter.js";

const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";
// DeepSeek Search & Fetch API 官方公开参考计费单价：每千次成功请求约 $0.75
const DEEPSEEK_ESTIMATED_COST_PER_CALL_USD = 0.00075;

function buildDeepSeekToolEndpoint(
  baseUrl: string | null | undefined,
  action: "search" | "fetch"
): string {
  const cleanBase = (baseUrl?.trim() || DEFAULT_DEEPSEEK_BASE_URL).replace(/\/+$/, "");
  if (/\/v1$/i.test(cleanBase)) {
    return `${cleanBase}/tools/${action}`;
  }
  return `${cleanBase}/v1/tools/${action}`;
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "TimeoutError" ||
    err.name === "AbortError" ||
    /timeout|aborted/i.test(err.message)
  );
}

async function readUpstreamErrorDetail(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return "";
    try {
      const parsed = JSON.parse(text) as {
        error?: { message?: string } | string;
        message?: string;
        detail?: string;
      };
      if (typeof parsed.error === "string") return parsed.error;
      if (parsed.error && typeof parsed.error === "object" && parsed.error.message) {
        return parsed.error.message;
      }
      if (parsed.message) return parsed.message;
      if (parsed.detail) return parsed.detail;
    } catch {
      // 忽略 JSON 解析失败，返回截断原文
    }
    return text.slice(0, 240);
  } catch {
    return "";
  }
}

function mapDeepSeekHttpError(
  status: number,
  detail: string,
  action: "search" | "fetch"
): WebToolsUpstreamError {
  const suffix = detail ? ` (${detail})` : "";
  if (action === "fetch" && status === 404) {
    return new WebToolsUpstreamError(
      404,
      "PAGE_NOT_FOUND",
      `目标网页无法抓取、受站点访问策略限制或无有效正文内容${suffix}`,
      false
    );
  }
  switch (status) {
    case 400:
      return new WebToolsUpstreamError(400, "BAD_REQUEST", `DeepSeek 请求参数格式错误${suffix}`, false);
    case 401:
      // 单供应商 API Key 失效/未授权时允许故障转移至下一健康备用供应商 (@author ding.shichen)
      return new WebToolsUpstreamError(401, "UPSTREAM_AUTH_ERROR", `DeepSeek API Key 无效或未授权${suffix}`, true);
    case 402:
      return new WebToolsUpstreamError(402, "INSUFFICIENT_BALANCE", `DeepSeek 账户余额不足${suffix}`, true);
    case 403:
      return new WebToolsUpstreamError(403, "UPSTREAM_FORBIDDEN", `DeepSeek 安全策略拒绝了此次请求${suffix}`, true);
    case 422:
      return new WebToolsUpstreamError(422, "INVALID_PARAMETERS", `DeepSeek 参数校验失败${suffix}`, false);
    case 429:
      return new WebToolsUpstreamError(429, "RATE_LIMITED", `DeepSeek 请求频率超出限制${suffix}`, true);
    case 504:
      return new WebToolsUpstreamError(504, "UPSTREAM_TIMEOUT", `DeepSeek 上游网关超时${suffix}`, true);
    default:
      if (status >= 500) {
        return new WebToolsUpstreamError(
          status,
          "UPSTREAM_ERROR",
          `DeepSeek 服务端异常 (HTTP ${status})${suffix}`,
          true
        );
      }
      return new WebToolsUpstreamError(
        status,
        "UPSTREAM_ERROR",
        `DeepSeek 请求失败 (HTTP ${status})${suffix}`,
        false
      );
  }
}

interface DeepSeekSearchRawItem {
  rerank_score?: unknown;
  title?: unknown;
  url?: unknown;
  snippet?: unknown;
  summary?: unknown;
  content?: unknown;
}

/**
 * DeepSeek 独立 Search & Fetch API 适配器。
 * 对接 `POST /v1/tools/search` 与 `POST /v1/tools/fetch`。
 * @author ding.shichen
 */
export class DeepSeekWebToolsAdapter implements IWebToolsProviderAdapter {
  readonly type = "deepseek" as const;
  readonly supportsSearch = true;
  readonly supportsFetch = true;

  async search(
    input: WebSearchRequest,
    ctx: WebToolsAdapterExecutionContext
  ): Promise<{ results: WebSearchResultItem[]; estimatedCostUsd?: number }> {
    const apiKey = ctx.apiKey?.trim();
    if (!apiKey) {
      throw new WebToolsUpstreamError(400, "MISSING_UPSTREAM_KEY", "未配置 DeepSeek API Key。", false);
    }

    const endpoint = buildDeepSeekToolEndpoint(ctx.baseUrl, "search");
    const payload: Record<string, unknown> = {
      query: input.query.trim().slice(0, 128),
      count: input.count ?? 10,
      need_content: Boolean(input.needContent)
    };
    if (input.oriQuestion && input.oriQuestion.trim()) {
      payload.ori_question = input.oriQuestion.trim().slice(0, 128);
    }
    if (input.localization !== undefined) {
      payload.localization = input.localization.trim();
    }

    let res: Response;
    try {
      res = await ctx.fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(ctx.timeoutMs)
      });
    } catch (err) {
      if (isAbortOrTimeoutError(err)) {
        throw new WebToolsUpstreamError(504, "UPSTREAM_TIMEOUT", "DeepSeek 搜索请求超时。", true);
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new WebToolsUpstreamError(502, "UPSTREAM_NETWORK_ERROR", `DeepSeek 搜索网络请求失败: ${msg}`, true);
    }

    if (!res.ok) {
      const detail = await readUpstreamErrorDetail(res);
      throw mapDeepSeekHttpError(res.status, detail, "search");
    }

    const body = (await res.json()) as { results?: DeepSeekSearchRawItem[] };
    const rawResults = Array.isArray(body?.results) ? body.results : [];
    const results: WebSearchResultItem[] = rawResults
      .filter((item) => item && typeof item === "object" && typeof item.url === "string")
      .map((item) => ({
        title: typeof item.title === "string" && item.title.trim() ? item.title : String(item.url),
        url: String(item.url),
        snippet: typeof item.snippet === "string" ? item.snippet : "",
        ...(typeof item.summary === "string" && item.summary ? { summary: item.summary } : {}),
        ...(typeof item.content === "string" && item.content ? { content: item.content } : {}),
        ...(typeof item.rerank_score === "number" && Number.isFinite(item.rerank_score)
          ? { score: item.rerank_score }
          : {})
      }));

    return {
      results,
      estimatedCostUsd: DEEPSEEK_ESTIMATED_COST_PER_CALL_USD
    };
  }

  async fetch(
    input: WebFetchRequest,
    ctx: WebToolsAdapterExecutionContext
  ): Promise<{ title: string; content: string; estimatedCostUsd?: number }> {
    const apiKey = ctx.apiKey?.trim();
    if (!apiKey) {
      throw new WebToolsUpstreamError(400, "MISSING_UPSTREAM_KEY", "未配置 DeepSeek API Key。", false);
    }

    const endpoint = buildDeepSeekToolEndpoint(ctx.baseUrl, "fetch");
    let res: Response;
    try {
      res = await ctx.fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ url: input.url }),
        signal: AbortSignal.timeout(ctx.timeoutMs)
      });
    } catch (err) {
      if (isAbortOrTimeoutError(err)) {
        throw new WebToolsUpstreamError(504, "UPSTREAM_TIMEOUT", "DeepSeek 网页抓取超时。", true);
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new WebToolsUpstreamError(502, "UPSTREAM_NETWORK_ERROR", `DeepSeek 网页抓取网络失败: ${msg}`, true);
    }

    if (!res.ok) {
      const detail = await readUpstreamErrorDetail(res);
      throw mapDeepSeekHttpError(res.status, detail, "fetch");
    }

    const body = (await res.json()) as {
      title?: unknown;
      content?: unknown;
      markdown?: unknown;
    };
    const title = typeof body?.title === "string" ? body.title : "";
    const content =
      typeof body?.content === "string"
        ? body.content
        : typeof body?.markdown === "string"
          ? body.markdown
          : "";

    return {
      title,
      content,
      estimatedCostUsd: DEEPSEEK_ESTIMATED_COST_PER_CALL_USD
    };
  }

  async checkHealth(ctx: WebToolsAdapterExecutionContext): Promise<WebToolProviderCheckResult> {
    const startedAt = Date.now();
    try {
      await this.search(
        {
          query: "deepseek",
          count: 1,
          needContent: false
        },
        ctx
      );
      return {
        ok: true,
        latencyMs: Math.max(1, Date.now() - startedAt),
        searchOk: true,
        fetchOk: true
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - startedAt),
        error: err instanceof Error ? err.message : String(err),
        searchOk: false
      };
    }
  }
}
