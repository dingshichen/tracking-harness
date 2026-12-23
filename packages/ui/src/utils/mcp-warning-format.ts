/**
 * 将 MCP 连接器原始运行态报错（如英文 SDK 堆栈、网络/协议异常）提炼为可读的中文故障摘要，
 * 保留原始报错文本供用户按需展开排查。
 *
 * @author ding.shichen
 */
export interface FormattedMcpWarning {
  summary: string;
  rawDetail: string;
  hasDetail: boolean;
}

export function formatMcpWarningDisplay(rawError: string): FormattedMcpWarning {
  const cleaned = rawError.trim();
  if (!cleaned) {
    return {
      summary: "连接器初始化失败，请重试或检查设置。",
      rawDetail: "",
      hasDetail: false
    };
  }

  // 若原始报错本身已是简短纯中文且不含英文堆栈/URL，直接展示并免去冗余详情折叠
  const looksRawTechnical =
    /https?:\/\/|SdkError|Error:|ECONN|ETIMEDOUT|ENOTFOUND|ENOENT|fetch failed|Version negotiation|Streamable HTTP|stack|\n/i.test(
      cleaned
    );

  if (!looksRawTechnical && /[\u4e00-\u9fff]/.test(cleaned) && cleaned.length <= 80) {
    return {
      summary: cleaned,
      rawDetail: cleaned,
      hasDetail: false
    };
  }

  const lower = cleaned.toLowerCase();
  let summary = "连接器初始化失败，请重试或前往设置检查配置。";
  if (
    lower.includes("401") ||
    lower.includes("403") ||
    lower.includes("unauthorized") ||
    lower.includes("forbidden") ||
    lower.includes("invalid_token") ||
    lower.includes("auth")
  ) {
    summary = "认证失败或凭据已过期，请前往设置重新验证。";
  } else if (
    lower.includes("timeout") ||
    lower.includes("etimedout") ||
    lower.includes("timed out") ||
    lower.includes("aborted")
  ) {
    summary = "连接超时，远程服务未在预期时间内响应。";
  } else if (
    lower.includes("econnrefused") ||
    lower.includes("enotfound") ||
    lower.includes("fetch failed") ||
    lower.includes("version negotiation") ||
    lower.includes("failed to connect") ||
    lower.includes("network")
  ) {
    summary = "无法连接到远程服务，请检查服务状态或网络配置。";
  } else if (
    lower.includes("enoent") ||
    lower.includes("spawn") ||
    lower.includes("command not found")
  ) {
    summary = "本地命令启动失败，请确认可执行路径与启动参数。";
  }

  return {
    summary,
    rawDetail: cleaned,
    hasDetail: true
  };
}
