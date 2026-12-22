/**
 * 会话执行/发送错误卡的人类可读中文文案映射工具：
 * 解析常见上游 HTTP 协议报文与内部错误码，生成简洁可读的中文原因，
 * 并将原始错误码与原始报文收敛至按需展开的「详情」面板。
 *
 * @author ding.shichen
 */
export type SessionErrorPrimaryAction = "retry" | "compact" | "settings";

export interface FormattedSessionError {
  title: string;
  summary: string;
  guidance: string;
  primaryAction: SessionErrorPrimaryAction;
  detailCode: string | null;
  detailMessage: string;
  hasDetail: boolean;
}

interface ParsedRawError {
  httpStatus: number | null;
  nestedCode: string | null;
  nestedMessage: string | null;
  hasJsonPayload: boolean;
}

function tryExtractNestedError(raw: string): ParsedRawError {
  const trimmed = raw.trim();
  const statusMatch = /^(\d{3})\s+([\s\S]+)$/.exec(trimmed);
  const httpStatus = statusMatch ? Number.parseInt(statusMatch[1]!, 10) : null;
  const bodyCandidate = (statusMatch ? statusMatch[2]! : trimmed).trim();

  const jsonStart = bodyCandidate.indexOf("{");
  const jsonEnd = bodyCandidate.lastIndexOf("}");
  if (jsonStart !== -1 && jsonEnd > jsonStart) {
    const slice = bodyCandidate.slice(jsonStart, jsonEnd + 1);
    try {
      const parsed = JSON.parse(slice) as Record<string, unknown>;
      const nestedObj =
        parsed.error && typeof parsed.error === "object"
          ? (parsed.error as Record<string, unknown>)
          : parsed;
      const nestedCode =
        typeof nestedObj.code === "string"
          ? nestedObj.code.trim()
          : typeof nestedObj.type === "string"
            ? nestedObj.type.trim()
            : null;
      const nestedMessage =
        typeof nestedObj.message === "string"
          ? nestedObj.message.trim()
          : typeof parsed.message === "string"
            ? parsed.message.trim()
            : null;
      return {
        httpStatus,
        nestedCode: nestedCode || null,
        nestedMessage: nestedMessage || null,
        hasJsonPayload: true
      };
    } catch {
      // 忽略畸形 JSON，继续回退到正则匹配
    }
  }

  return {
    httpStatus,
    nestedCode: null,
    nestedMessage: null,
    hasJsonPayload: false
  };
}

function isReadableChineseMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 160) return false;
  if (!/[\u4e00-\u9fff]/.test(trimmed)) return false;
  if (/[{}]/.test(trimmed)) return false;
  if (/\b(?:ENGINE_EXECUTION_ERROR|SEND_MESSAGE_ERROR|MISSING_UPSTREAM_KEY|QUOTA_EXCEEDED|HTTP\s*[45]\d{2})\b/.test(trimmed)) {
    return false;
  }
  if (/Provider\s*"/i.test(trimmed)) return false;
  return true;
}

export function formatSessionErrorDisplay(sessionError: {
  code?: string;
  message: string;
}): FormattedSessionError {
  const rawCode = sessionError.code?.trim() || null;
  const rawMessage = (sessionError.message ?? "").trim();
  const isSendFailure = rawCode === "SEND_MESSAGE_ERROR";
  const title = isSendFailure ? "发送消息失败" : "执行失败";

  const parsed = tryExtractNestedError(rawMessage);
  const combinedCode = (parsed.nestedCode || rawCode || "").toUpperCase();
  const searchSource = [rawCode ?? "", parsed.nestedCode ?? "", parsed.nestedMessage ?? "", rawMessage]
    .filter(Boolean)
    .join(" ");

  let summary: string | null = null;
  let primaryAction: SessionErrorPrimaryAction = "retry";
  let guidance = isSendFailure
    ? "请检查网关连接或模型设置后重新发送。"
    : "可点击下方重试，或核对供应商凭据与模型设置。";

  if (
    combinedCode === "MISSING_UPSTREAM_KEY" ||
    /MISSING_UPSTREAM_KEY|no configured API key|missing api key|api key.*missing/i.test(searchSource)
  ) {
    summary = "模型供应商未配置 API Key";
    guidance = "请在设置中补充供应商 API Key，或切换至其他可用模型后重试。";
    primaryAction = "settings";
  } else if (
    combinedCode === "QUOTA_EXCEEDED" ||
    parsed.httpStatus === 402 ||
    /QUOTA_EXCEEDED|quota exceeded|insufficient_quota|402 Payment Required/i.test(searchSource)
  ) {
    summary = "已超出当前模型配额上限";
    guidance = "请查看用量与配额限制，或联系管理员调整配额后重试。";
    primaryAction = "settings";
  } else if (
    combinedCode === "INVALID_API_KEY" ||
    combinedCode === "AUTHENTICATION_ERROR" ||
    parsed.httpStatus === 401 ||
    parsed.httpStatus === 403 ||
    /invalid[_\s-]?api[_\s-]?key|incorrect api key|unauthorized|authentication failed|permission denied|forbidden/i.test(
      searchSource
    )
  ) {
    summary = "模型鉴权失败，请检查 API Key 或访问权限";
    guidance = "请在设置中确认 API Key 有效且具备所选模型的访问权限。";
    primaryAction = "settings";
  } else if (
    combinedCode === "RATE_LIMIT_EXCEEDED" ||
    parsed.httpStatus === 429 ||
    /rate[_\s-]?limit|too many requests|429/i.test(searchSource)
  ) {
    summary = "模型服务请求过于频繁，请稍后重试";
    guidance = "当前请求触发频率限制，可稍等片刻后重新发送消息。";
    primaryAction = "retry";
  } else if (
    combinedCode === "CONTEXT_LENGTH_EXCEEDED" ||
    /context[_\s-]?length|maximum context|too many tokens|prompt is too long/i.test(searchSource)
  ) {
    summary = "对话内容超出模型上下文长度限制";
    guidance = "建议执行上下文压缩或开启新对话后重试。";
    primaryAction = "compact";
  } else if (
    combinedCode === "MODEL_NOT_FOUND" ||
    (parsed.httpStatus === 404 && /model/i.test(searchSource)) ||
    /model\s+["'`]?[^"'`\s]+["'`]?\s+(?:not found|does not exist)|model_not_found/i.test(searchSource)
  ) {
    summary = "所选模型不可用或不存在";
    guidance = "请在设置或模型选择器中确认模型标识是否正确后重试。";
    primaryAction = "settings";
  } else if (
    parsed.httpStatus === 408 ||
    parsed.httpStatus === 504 ||
    /gateway timeout|timed?\s*out|ETIMEDOUT|timeout|504/i.test(searchSource)
  ) {
    summary = "模型服务响应超时，请稍后重试";
    guidance = "上游模型响应时间过长，请稍后重新发送消息。";
    primaryAction = "retry";
  } else if (
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|network error|failed to fetch|connection refused|socket hang up/i.test(
      searchSource
    )
  ) {
    summary = "无法连接到模型服务，请检查网络或服务地址";
    guidance = "请检查网关连接状态、Base URL 与网络代理配置后重试。";
    primaryAction = "retry";
  } else if (
    parsed.httpStatus === 500 ||
    parsed.httpStatus === 502 ||
    parsed.httpStatus === 503 ||
    /bad gateway|service unavailable|internal server error|overloaded/i.test(searchSource)
  ) {
    summary = "模型服务暂时不可用，请稍后重试";
    guidance = "上游模型服务返回异常，可稍后重试或切换备用模型。";
    primaryAction = "retry";
  } else if (isReadableChineseMessage(parsed.nestedMessage || rawMessage)) {
    summary = (parsed.nestedMessage || rawMessage).trim();
    primaryAction = "retry";
  } else {
    summary = isSendFailure
      ? "消息发送失败，请检查连接后重试"
      : "模型调用失败，请检查模型配置或稍后重试";
    primaryAction = "retry";
  }

  const detailCode = parsed.nestedCode && rawCode && parsed.nestedCode !== rawCode
    ? `${rawCode} / ${parsed.nestedCode}`
    : (parsed.nestedCode || rawCode);
  const hasDetail = Boolean(
    detailCode || (rawMessage && (rawMessage !== summary || parsed.hasJsonPayload))
  );

  return {
    title,
    summary,
    guidance,
    primaryAction,
    detailCode,
    detailMessage: rawMessage,
    hasDetail
  };
}
