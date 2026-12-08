const SECRET_KEY_PATTERN =
  /(api[-_]?key|secret|password|passwd|access[-_]?token|refresh[-_]?token|auth[-_]?token|webhook[-_]?secret|x-api-key|x-goog-api-key|x-harness-internal-token|authorization)/i;

const DATA_IMAGE_BASE64_RE = /data:(image\/[a-zA-Z0-9.+-]+);base64,[A-Za-z0-9+/=]{128,}/g;
const BRACKET_BASE64_RE = /\[base64:([^\]]+)\]\s*[A-Za-z0-9+/=\r\n]{128,}/g;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9\-._~+/]{10,}=*/gi;
const SK_TOKEN_RE = /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}/g;
const GITHUB_TOKEN_RE = /\b(?:(gh[pousr])_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})/g;
const JSON_SECRET_FIELD_RE =
  /("(?:api[-_]?key|secret|password|passwd|access[-_]?token|refresh[-_]?token|auth[-_]?token|webhook[-_]?secret|x-api-key|x-goog-api-key|x-harness-internal-token|authorization)"\s*:\s*")([^"]{6,})(")/gi;

/** 脱敏并裁剪后的追踪文本，同时保留原文是否被截断。 */
export interface TruncatedTraceText {
  text: string;
  truncated: boolean;
  originalBytes: number;
}

/**
 * 清理追踪文本中的敏感凭证、私钥与大体积 Base64 二进制载荷，避免明文密钥泄漏或单条文本撑爆存储。
 * @author ding.shichen
 */
export function redactSensitiveText(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(DATA_IMAGE_BASE64_RE, (full, mime: string) => {
      const kb = Math.max(1, Math.round(Buffer.byteLength(full, "utf8") / 1024));
      return `[已省略图片载荷 (${mime}), ~${kb} KB]`;
    })
    .replace(BRACKET_BASE64_RE, (full, mime: string) => {
      const kb = Math.max(1, Math.round(Buffer.byteLength(full, "utf8") / 1024));
      return `[已省略二进制载荷 (${mime}), ~${kb} KB]`;
    })
    .replace(BEARER_RE, "$1 [REDACTED]")
    .replace(SK_TOKEN_RE, "sk-[REDACTED]")
    .replace(GOOGLE_API_KEY_RE, "AIza[REDACTED]")
    .replace(GITHUB_TOKEN_RE, "$1_[REDACTED]")
    .replace(JSON_SECRET_FIELD_RE, (_m, prefix: string, _val: string, suffix: string) => {
      return `${prefix}[REDACTED]${suffix}`;
    });
}

/**
 * 对单段追踪文本执行脱敏并按字符上限安全截断（保留头部 85% 与尾部 15% 上下文）。
 * @author ding.shichen
 */
export function sanitizeTraceText(raw: string, maxChars: number): TruncatedTraceText {
  const redacted = redactSensitiveText(raw);
  const originalBytes = Buffer.byteLength(redacted, "utf8");
  const limit = Math.max(256, maxChars);
  if (redacted.length <= limit) {
    return {
      text: redacted,
      truncated: false,
      originalBytes
    };
  }
  const headLen = Math.floor(limit * 0.85);
  const tailLen = Math.max(64, limit - headLen);
  const omitted = redacted.length - headLen - tailLen;
  const text = `${redacted.slice(0, headLen)}\n...[已截断 ${omitted} 字符，原始共 ${originalBytes} 字节]...\n${redacted.slice(-tailLen)}`;
  return {
    text,
    truncated: true,
    originalBytes
  };
}

/**
 * 生成单行紧凑预览文本（移除多余换行，用于轻量摘要和日志输出）。
 * @author ding.shichen
 */
export function sanitizeTracePreview(raw: string, maxChars: number): string {
  const redacted = redactSensitiveText(raw).replace(/\s+/g, " ").trim();
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * 递归脱敏结构化对象（保护嵌套参数里的 apiKey / token / secret / headers 等敏感键）。
 * @author ding.shichen
 */
export function redactTraceObject(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[MaxDepth]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactSensitiveText(value);
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactTraceObject(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_PATTERN.test(k)) {
      out[k] = typeof v === "string" && v.length > 0 ? "[REDACTED]" : v;
    } else {
      out[k] = redactTraceObject(v, depth + 1);
    }
  }
  return out;
}
