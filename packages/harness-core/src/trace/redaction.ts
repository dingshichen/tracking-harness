const SECRET_KEY_PATTERN =
  /(api[-_]?key|secret|password|passwd|passphrase|(?:access|refresh|auth|bearer|session|id|csrf|oauth|client|private|api|bot|webhook|internal|llm|gateway|github|gitlab|slack|npm|pypi)[-_]?token|(?:^|[-_])token$|cookie|set[-_]?cookie|private[-_]?key|(?:^|[-_])jwt(?:$|[-_])|credential|(?:^|[-_])dsn(?:$|[-_])|x-api-key|x-goog-api-key|x-auth-token|x-harness-internal-token|x-control-plane-ops-token|x-webhook-secret|authorization|proxy-authorization)/i;

const DATA_IMAGE_BASE64_RE = /data:(image\/[a-zA-Z0-9.+-]+);base64,[A-Za-z0-9+/=]{128,}/g;
const BRACKET_BASE64_RE = /\[base64:([^\]]+)\]\s*[A-Za-z0-9+/=\r\n]{128,}/g;
const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|(?=$))/g;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9\-._~+/]{10,}=*/gi;
const BASIC_AUTH_RE = /\b(Basic)\s+[A-Za-z0-9+/=_-]{8,}/gi;
const URL_USERINFO_RE =
  /\b(https?|wss?|ftp|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|sftp):\/\/([^/\s:@?#]+):([^/\s@?#]+)@/gi;
const URL_SENSITIVE_QUERY_RE =
  /([?&](?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|token|secret|client[-_]?secret|password|passwd|key|sig|signature|jwt|credential|x-amz-signature|x-amz-security-token)=)([^&#\s"'<>]+)/gi;
const HTTP_SENSITIVE_HEADER_RE =
  /(^|[\r\n])([ \t]*(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-goog-api-key|x-auth-token|x-harness-internal-token|x-control-plane-ops-token|x-webhook-secret)[ \t]*:[ \t]*)([^\r\n]+)/gim;
const ENV_ASSIGN_SECRET_RE =
  /\b([A-Z0-9_]*(?:API_KEY|SECRET|PASSWORD|PASSWD|PASSPHRASE|TOKEN|PRIVATE_KEY|JWT|CREDENTIAL|DSN|DATABASE_URL|POSTGRES_URL|REDIS_URL|MONGO_URI)\s*=\s*)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'#;\r\n]+))/g;
const SK_TOKEN_RE = /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}/g;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{8,}/g;
const AWS_ACCESS_KEY_RE = /\b(AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/g;
const SLACK_TOKEN_RE = /\b(xox[baprs])-[0-9A-Za-z-]{10,}/g;
const GITLAB_PAT_RE = /\bglpat-[A-Za-z0-9_-]{10,}/g;
const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const JSON_SECRET_FIELD_RE =
  /("(?:api[-_]?key|secret|password|passwd|passphrase|(?:access|refresh|auth|bearer|session|id|csrf|oauth|client|private|api|bot|webhook|internal|llm|gateway)?[-_]?token|cookie|set[-_]?cookie|private[-_]?key|jwt|credential|dsn|x-api-key|x-goog-api-key|x-auth-token|x-harness-internal-token|x-control-plane-ops-token|x-webhook-secret|authorization|proxy-authorization)"\s*:\s*")([^"]{1,})(")/gi;

/** 脱敏并裁剪后的追踪文本，同时保留原文是否被截断。 */
export interface TruncatedTraceText {
  text: string;
  truncated: boolean;
  originalBytes: number;
}

/**
 * 清理追踪文本中的敏感凭证、私钥、Basic/URL/Header/.env 密钥与大体积 Base64 二进制载荷，
 * 避免明文密钥泄漏或单条文本撑爆存储。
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
    .replace(PEM_PRIVATE_KEY_RE, "[REDACTED PRIVATE KEY]")
    .replace(HTTP_SENSITIVE_HEADER_RE, (_m, lead: string, prefix: string) => {
      return `${lead}${prefix}[REDACTED]`;
    })
    .replace(URL_USERINFO_RE, "$1://$2:[REDACTED]@")
    .replace(URL_SENSITIVE_QUERY_RE, "$1[REDACTED]")
    .replace(
      ENV_ASSIGN_SECRET_RE,
      (_m, prefix: string, dq: string | undefined, sq: string | undefined) => {
        if (dq !== undefined) return `${prefix}"[REDACTED]"`;
        if (sq !== undefined) return `${prefix}'[REDACTED]'`;
        return `${prefix}[REDACTED]`;
      }
    )
    .replace(BEARER_RE, "$1 [REDACTED]")
    .replace(BASIC_AUTH_RE, "$1 [REDACTED]")
    .replace(SK_TOKEN_RE, "sk-[REDACTED]")
    .replace(GOOGLE_API_KEY_RE, "AIza[REDACTED]")
    .replace(GITHUB_TOKEN_RE, (match: string) => {
      if (match.startsWith("github_pat_")) {
        return "github_pat_[REDACTED]";
      }
      const idx = match.indexOf("_");
      return idx > 0 ? `${match.slice(0, idx)}_[REDACTED]` : "[REDACTED]";
    })
    .replace(AWS_ACCESS_KEY_RE, "$1[REDACTED]")
    .replace(SLACK_TOKEN_RE, "$1-[REDACTED]")
    .replace(GITLAB_PAT_RE, "glpat-[REDACTED]")
    .replace(JWT_TOKEN_RE, "[REDACTED_JWT]")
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
 * 强制掩码敏感键下的任意值（包括数组、嵌套对象与原始值），避免非字符串敏感键跳过递归致明文落盘。
 * @author ding.shichen
 */
function maskSensitiveValue(value: unknown, depth: number): unknown {
  if (depth > 8) return "[REDACTED]";
  if (value === null || value === undefined || value === "") return value;
  if (typeof value === "string") return "[REDACTED]";
  if (typeof value !== "object") return "[REDACTED]";
  if (Array.isArray(value)) {
    return value.map((item) => maskSensitiveValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = maskSensitiveValue(v, depth + 1);
  }
  return out;
}

/**
 * 递归脱敏结构化对象（保护嵌套参数里的 apiKey / token / secret / cookie / privateKey / headers 等敏感键）。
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
      out[k] = maskSensitiveValue(v, depth + 1);
    } else {
      out[k] = redactTraceObject(v, depth + 1);
    }
  }
  return out;
}
