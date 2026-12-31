import {
  inferMimeTypeFromFilename,
  isMarkdownFilename,
  isPreviewableImageMimeType,
  isPreviewableSpreadsheetFilename,
  resolveDownloadFileName,
  resolveEffectiveFileMimeType,
  type SpreadsheetSheetPreview,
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
  if (
    typeof candidate.path !== "string" ||
    typeof candidate.name !== "string" ||
    typeof candidate.mimeType !== "string"
  ) {
    return false;
  }
  if (candidate.kind === "spreadsheet") {
    return Boolean(
      candidate.spreadsheet &&
        typeof candidate.spreadsheet === "object" &&
        Array.isArray(candidate.spreadsheet.sheets)
    );
  }
  return (
    candidate.kind === "image" ||
    candidate.kind === "text" ||
    candidate.kind === "unsupported"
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
  if (kind === "spreadsheet" || isPreviewableSpreadsheetFilename(filename, mimeType)) return "表格";
  if (isMarkdownFilename(filename, mimeType)) return "Markdown";
  const lowerName = filename.toLowerCase();
  const cleanMime = mimeType?.split(";")[0]?.trim().toLowerCase() ?? inferMimeTypeFromFilename(filename);
  if (cleanMime.startsWith("video/") || /\.(?:mp4|m4v|webm|mov|avi|mkv|mpeg|mpg|flv|wmv|3gpp|ogv)$/i.test(lowerName)) {
    return "视频";
  }
  if (cleanMime.startsWith("audio/") || /\.(?:mp3|wav|aac|ogg|flac|m4a|aiff)$/i.test(lowerName)) {
    return "音频";
  }
  if (lowerName.endsWith(".json") || cleanMime === "application/json") return "JSON";
  if (lowerName.endsWith(".pdf") || cleanMime === "application/pdf") return "PDF";
  if (kind === "text") return "文本";
  return "文件";
}

/**
 * 将 0-based 列索引转换为 Excel 列字母标头（0 -> A, 25 -> Z, 26 -> AA）。
 * @author ding.shichen
 */
export function indexToSpreadsheetColLabel(colIndex: number): string {
  let n = colIndex + 1;
  let label = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    label = String.fromCharCode(65 + rem) + label;
    n = Math.floor((n - 1) / 26);
  }
  return label || "A";
}

/**
 * 将工作表预览数据格式化为制表符分隔文本（TSV），便于直接粘贴至 Excel、WPS 或飞书表格。
 * @author ding.shichen
 */
export function formatSpreadsheetSheetAsTsv(sheet: Pick<SpreadsheetSheetPreview, "rows">): string {
  return sheet.rows
    .map((row) =>
      row
        .map((cell) => {
          if (/[\t\r\n"]/.test(cell)) {
            return `"${cell.replaceAll('"', '""')}"`;
          }
          return cell;
        })
        .join("\t")
    )
    .join("\n");
}

/**
 * 触发浏览器下载指定会话文件或已加载预览载荷（优先使用文本/Base64 缓存，必要时按需拉取二进制）。
 * @author ding.shichen
 */
export async function downloadWorkspaceOrChatFile(
  client: Pick<HarnessRpcClient, "call" | "readWorkspaceFileBinary"> | null | undefined,
  options: {
    path: string;
    name?: string;
    mimeType?: string;
    sessionId?: string;
    preview?: WorkspaceFilePreviewResult | null;
  }
): Promise<void> {
  const fileName = resolveDownloadFileName({
    name: options.name,
    fallbackName: options.preview?.name,
    path: options.path,
    mimeType: options.mimeType || options.preview?.mimeType
  });
  const baseMime = resolveEffectiveFileMimeType(
    fileName,
    options.mimeType,
    options.preview?.mimeType
  );

  let blob: Blob | null = null;
  if (
    options.preview?.kind === "text" &&
    typeof options.preview.textContent === "string" &&
    !options.preview.truncated
  ) {
    blob = new Blob([options.preview.textContent], { type: `${baseMime};charset=utf-8` });
  } else if (options.preview?.kind === "image" && typeof options.preview.contentBase64 === "string") {
    const bin = atob(options.preview.contentBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    blob = new Blob([bytes], { type: baseMime });
  } else if (client && typeof client.readWorkspaceFileBinary === "function") {
    const res = await client.readWorkspaceFileBinary({
      path: options.path,
      ...(options.sessionId ? { sessionId: options.sessionId } : {})
    });
    const bin = atob(res.contentBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    const finalMime = resolveEffectiveFileMimeType(fileName, res.mimeType, baseMime);
    blob = new Blob([bytes], { type: finalMime });
  } else if (client && typeof client.call === "function") {
    const res = await client.call("workspace.readFile", {
      path: options.path,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      encoding: "base64"
    });
    if (typeof res?.contentBase64 === "string") {
      const bin = atob(res.contentBase64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        bytes[i] = bin.charCodeAt(i);
      }
      const finalMime = resolveEffectiveFileMimeType(fileName, res.mimeType, baseMime);
      blob = new Blob([bytes], { type: finalMime });
    }
  }

  if (!blob) {
    throw new Error("暂时无法下载该文件。");
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.style.display = "none";
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } else {
      URL.revokeObjectURL(url);
    }
  }
}
