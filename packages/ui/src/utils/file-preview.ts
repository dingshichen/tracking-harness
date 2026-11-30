import {
  isMarkdownFilename,
  isPreviewableImageMimeType,
  type WorkspaceFilePreviewKind,
  type WorkspaceFilePreviewResult
} from "@tracking-harness/protocol";
import type { HarnessRpcClient } from "../client/harness-client.js";

interface ClientPreviewCacheBucket {
  cache: Map<string, WorkspaceFilePreviewResult>;
  inFlight: Map<string, Promise<WorkspaceFilePreviewResult | null>>;
}

const MAX_PREVIEW_CACHE_ENTRIES = 40;
const previewBucketByClient = new WeakMap<object, ClientPreviewCacheBucket>();

function getClientBucket(client: object): ClientPreviewCacheBucket {
  let bucket = previewBucketByClient.get(client);
  if (!bucket) {
    bucket = {
      cache: new Map(),
      inFlight: new Map()
    };
    previewBucketByClient.set(client, bucket);
  }
  return bucket;
}

function buildPreviewCacheKey(options: {
  path: string;
  sessionId?: string;
  maxLines?: number;
  maxBytes?: number;
}): string {
  return JSON.stringify([
    options.sessionId ?? "",
    options.path,
    options.maxLines ?? null,
    options.maxBytes ?? null
  ]);
}

function isValidPreviewResult(raw: unknown): raw is WorkspaceFilePreviewResult {
  if (!raw || typeof raw !== "object") return false;
  const candidate = raw as Partial<WorkspaceFilePreviewResult>;
  return (
    typeof candidate.path === "string" &&
    typeof candidate.name === "string" &&
    typeof candidate.mimeType === "string" &&
    (candidate.kind === "image" ||
      candidate.kind === "text" ||
      candidate.kind === "unsupported")
  );
}

export interface LoadWorkspaceFilePreviewOptions {
  path: string;
  sessionId?: string;
  maxLines?: number;
  maxBytes?: number;
  bypassCache?: boolean;
}

/**
 * 调用 `workspace.previewFile` 获取工作区或会话隔离路径的预览载荷，
 * 按 client 实例做缓存与并发去重，既避免缩略图到弹窗重复拉取，又隔离单测 mock 实例。
 *
 * @author ding.shichen
 */
export async function loadWorkspaceFilePreview(
  client: Pick<HarnessRpcClient, "call"> | null | undefined,
  options: LoadWorkspaceFilePreviewOptions
): Promise<WorkspaceFilePreviewResult | null> {
  if (!client || typeof client !== "object" || typeof client.call !== "function") {
    return null;
  }
  const trimmedPath = options.path.trim();
  if (!trimmedPath) return null;

  const bucket = getClientBucket(client);
  const key = buildPreviewCacheKey({
    path: trimmedPath,
    sessionId: options.sessionId,
    maxLines: options.maxLines,
    maxBytes: options.maxBytes
  });

  if (!options.bypassCache) {
    const cached = bucket.cache.get(key);
    if (cached) {
      return cached;
    }
    const existing = bucket.inFlight.get(key);
    if (existing) {
      return existing;
    }
  }

  const reqPromise = client
    .call("workspace.previewFile", {
      path: trimmedPath,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.maxLines !== undefined ? { maxLines: options.maxLines } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {})
    })
    .then((raw) => {
      if (!isValidPreviewResult(raw)) {
        return null;
      }
      if (bucket.cache.size >= MAX_PREVIEW_CACHE_ENTRIES) {
        const oldestKey = bucket.cache.keys().next().value;
        if (oldestKey !== undefined) {
          bucket.cache.delete(oldestKey);
        }
      }
      bucket.cache.set(key, raw);
      return raw;
    })
    .finally(() => {
      if (bucket.inFlight.get(key) === reqPromise) {
        bucket.inFlight.delete(key);
      }
    });

  bucket.inFlight.set(key, reqPromise);
  return reqPromise;
}

/**
 * 从预览结果构造安全的 `data:<imageMime>;base64,...` 地址；非白名单图片或缺失内容时返回 null。
 * @author ding.shichen
 */
export function buildImagePreviewDataUrl(
  result?: Pick<WorkspaceFilePreviewResult, "kind" | "mimeType" | "contentBase64"> | null
): string | null {
  if (!result || result.kind !== "image") return null;
  if (typeof result.contentBase64 !== "string" || !result.contentBase64.trim()) return null;
  if (!isPreviewableImageMimeType(result.mimeType)) return null;
  const cleanMime = result.mimeType.split(";")[0]!.trim().toLowerCase();
  return `data:${cleanMime};base64,${result.contentBase64}`;
}

/**
 * 将字节数格式化为紧凑的文件体积标签。
 * @author ding.shichen
 */
export function formatPreviewFileSize(sizeBytes?: number): string | null {
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return null;
  }
  if (sizeBytes < 1024) {
    return `${sizeBytes} B`;
  }
  if (sizeBytes < 1024 * 1024) {
    const kb = sizeBytes / 1024;
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 将预览文件类型映射为符合中文化规范的简短徽标文案。
 * @author ding.shichen
 */
export function formatPreviewKindBadge(
  filename: string,
  mimeType?: string,
  kind?: WorkspaceFilePreviewKind
): string {
  if (kind === "image") return "图片";
  if (isMarkdownFilename(filename, mimeType)) return "Markdown";
  const lowerName = filename.toLowerCase();
  const cleanMime = mimeType?.split(";")[0]?.trim().toLowerCase();
  if (lowerName.endsWith(".json") || cleanMime === "application/json") return "JSON";
  if (lowerName.endsWith(".pdf") || cleanMime === "application/pdf") return "PDF";
  if (kind === "text") return "文本";
  return "文件";
}
