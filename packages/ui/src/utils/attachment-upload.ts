import { inferImageMimeTypeFromFilename } from "@tracking-harness/protocol";
import type { HarnessRpcClient } from "../client/harness-client.js";
import { arrayBufferToBase64 } from "./file-encoding.js";

/**
 * 浏览器端单文件上传原始字节上限（100 MB；经 Base64 编码后约 133.3 MB，稳妥低于服务端的 140 MB 上传请求体体积限制）。
 *
 * @author ding.shichen
 */
export const MAX_ATTACHMENT_UPLOAD_BYTES = 100 * 1024 * 1024;
const ATTACHMENT_EMPTY_ERROR = "附件内容不能为空";
const ATTACHMENT_TOO_LARGE_ERROR = "文件体积超过 100 MB 上限";

function estimateBase64ByteLength(contentBase64: string): number {
  const cleaned = contentBase64.replace(/\s+/g, "");
  if (!cleaned || /^=+$/.test(cleaned)) {
    return 0;
  }
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

export interface ExtractedAttachmentBatch {
  files: File[];
  failures: string[];
  hasAttachmentPayload: boolean;
}

const MIME_EXTENSION_MAP: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/bmp": "bmp",
  "image/avif": "avif",
  "application/pdf": "pdf",
  "text/plain": "txt"
};

interface WebkitEntryLike {
  isDirectory?: boolean;
  name?: string;
}

function getWebkitEntry(item: DataTransferItem): WebkitEntryLike | null {
  try {
    const candidate = item as DataTransferItem & {
      webkitGetAsEntry?: () => WebkitEntryLike | null;
    };
    return typeof candidate.webkitGetAsEntry === "function"
      ? candidate.webkitGetAsEntry() ?? null
      : null;
  } catch {
    return null;
  }
}

function resolveExtensionFromMime(mimeType: string): string {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalized && MIME_EXTENSION_MAP[normalized]) {
    return MIME_EXTENSION_MAP[normalized]!;
  }
  if (normalized.startsWith("image/")) {
    return "png";
  }
  return "bin";
}

/**
 * 判断拖拽载荷是否包含文件条目，避免页面内选中文本拖拽误触发附件投放提示。
 *
 * @author ding.shichen
 */
export function hasDraggableFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false;
  try {
    const types = Array.from(dataTransfer.types ?? []);
    if (types.includes("Files")) return true;
  } catch {
    // 忽略部分合成事件上不可迭代的 types 访问异常
  }
  const items = Array.from(dataTransfer.items ?? []);
  if (items.some((item) => item.kind === "file")) {
    return true;
  }
  return (dataTransfer.files?.length ?? 0) > 0;
}

/**
 * 为浏览器读取到的 File 规范化上传文件名；无名剪贴板图片或 blob 名称自动补齐可读名与扩展名。
 *
 * @author ding.shichen
 */
export function resolveBrowserUploadFileName(
  file: Pick<File, "name" | "type">,
  options?: { now?: number; index?: number }
): string {
  const now = options?.now ?? Date.now();
  const index = options?.index;
  const suffix = typeof index === "number" && index > 0 ? `-${index}` : "";
  const mime = (file.type ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const ext = resolveExtensionFromMime(mime);
  const trimmed = (file.name ?? "").trim();

  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.toLowerCase() === "blob") {
    const prefix = mime.startsWith("image/") ? "pasted-image" : "pasted-file";
    return `${prefix}-${now}${suffix}.${ext}`;
  }

  if (mime.startsWith("image/") && !trimmed.includes(".")) {
    return `${trimmed}.${ext}`;
  }

  return trimmed;
}

function extractTransferBatch(
  transfer: DataTransfer | null | undefined,
  messages: {
    directoryHint: (dirName: string) => string;
    unreadableItem: string;
  }
): ExtractedAttachmentBatch {
  if (!transfer) {
    return { files: [], failures: [], hasAttachmentPayload: false };
  }

  const files: File[] = [];
  const failures: string[] = [];
  const fileItems = Array.from(transfer.items ?? []).filter((item) => item.kind === "file");

  if (fileItems.length > 0) {
    for (const item of fileItems) {
      const entry = getWebkitEntry(item);
      if (entry?.isDirectory) {
        failures.push(messages.directoryHint(entry.name?.trim() || "文件夹"));
        continue;
      }
      const file = typeof item.getAsFile === "function" ? item.getAsFile() : null;
      if (file) {
        files.push(file);
      } else {
        failures.push(messages.unreadableItem);
      }
    }
  } else if ((transfer.files?.length ?? 0) > 0) {
    files.push(...Array.from(transfer.files));
  }

  return {
    files,
    failures,
    hasAttachmentPayload: files.length > 0 || failures.length > 0
  };
}

/**
 * 从剪贴板 DataTransfer 提取附件文件与异常条目（优先通过 items 读取，防止与 files 重复）。
 *
 * @author ding.shichen
 */
export function extractFilesFromClipboardData(
  clipboardData: DataTransfer | null | undefined
): ExtractedAttachmentBatch {
  return extractTransferBatch(clipboardData, {
    directoryHint: (dirName) =>
      `${dirName}（暂不支持粘贴文件夹作为附件，如需挂载工作目录请使用「+ → 添加文件夹」）`,
    unreadableItem: "剪贴板文件（无法读取剪贴板中的文件内容）"
  });
}

/**
 * 判断粘贴事件是否需要调用 preventDefault，防止浏览器把剪贴板图片占位或系统文件名插入文本框。
 *
 * @author ding.shichen
 */
export function shouldPreventPasteDefault(
  clipboardData: DataTransfer | null | undefined,
  extracted: ExtractedAttachmentBatch,
  isComposerInputTarget: boolean
): boolean {
  if (!extracted.hasAttachmentPayload) return false;
  if (!isComposerInputTarget) return true;

  let plainText = "";
  try {
    plainText = clipboardData?.getData?.("text/plain")?.trim() ?? "";
  } catch {
    plainText = "";
  }
  if (!plainText) return true;

  return extracted.files.some((f) => f.name.trim() === plainText);
}

/**
 * 从拖放 DataTransfer 提取常规附件文件，并识别不支持的文件夹拖入给出明确中文提示。
 *
 * @author ding.shichen
 */
export function extractFilesFromDataTransfer(
  dataTransfer: DataTransfer | null | undefined
): ExtractedAttachmentBatch {
  return extractTransferBatch(dataTransfer, {
    directoryHint: (dirName) =>
      `${dirName}（暂不支持拖放文件夹作为附件，如需挂载工作目录请使用「+ → 添加文件夹」）`,
    unreadableItem: "拖放项目（无法读取该文件内容）"
  });
}

/**
 * 安全读取 File / Blob 二进制内容，兼容不支持 File.prototype.arrayBuffer 的旧运行环境。
 *
 * @author ding.shichen
 */
export function readFileAsArrayBuffer(file: Blob): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === "function") {
    return file.arrayBuffer();
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    if (typeof FileReader === "undefined") {
      reject(new Error("当前环境不支持读取文件内容"));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(reader.result);
      } else {
        reject(new Error("无法读取文件内容"));
      }
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error("无法读取文件内容"));
    };
    reader.readAsArrayBuffer(file);
  });
}

/**
 * 校验并编码浏览器 File 为 `/upload` 接口载荷；超限与不可读错误统一给出中文提示并保留底层原因。
 *
 * @author ding.shichen
 */
export async function prepareBrowserFileForUpload(
  file: File,
  options?: { now?: number; index?: number }
): Promise<{ name: string; contentBase64: string; mimeType?: string }> {
  if (file.size === 0) {
    throw new Error(ATTACHMENT_EMPTY_ERROR);
  }
  if (file.size > MAX_ATTACHMENT_UPLOAD_BYTES) {
    throw new Error(ATTACHMENT_TOO_LARGE_ERROR);
  }

  let buffer: ArrayBuffer;
  try {
    buffer = await readFileAsArrayBuffer(file);
  } catch (err) {
    if (err instanceof Error && err.name === "NotReadableError") {
      throw new Error(
        err.message ? `无法读取文件内容（${err.message}）` : "无法读取文件内容"
      );
    }
    if (err instanceof Error && err.message) {
      throw err;
    }
    throw new Error("无法读取文件内容");
  }

  if (buffer.byteLength === 0) {
    throw new Error(ATTACHMENT_EMPTY_ERROR);
  }
  if (buffer.byteLength > MAX_ATTACHMENT_UPLOAD_BYTES) {
    throw new Error(ATTACHMENT_TOO_LARGE_ERROR);
  }

  const name = resolveBrowserUploadFileName(file, options);
  const mimeType = file.type?.trim() || undefined;
  return {
    name,
    contentBase64: arrayBufferToBase64(buffer),
    ...(mimeType ? { mimeType } : {})
  };
}

/**
 * 校验桌面端原生文件选择器返回的 Base64 附件（空文件与 100 MB 上限），与 Web 端保持一致。
 *
 * @author ding.shichen
 */
export function preparePickedLocalFileForUpload(file: {
  name: string;
  contentBase64: string;
  mimeType?: string;
}): { name: string; contentBase64: string; mimeType?: string } {
  const decodedBytes = estimateBase64ByteLength(file.contentBase64);
  if (decodedBytes === 0) {
    throw new Error(ATTACHMENT_EMPTY_ERROR);
  }
  if (decodedBytes > MAX_ATTACHMENT_UPLOAD_BYTES) {
    throw new Error(ATTACHMENT_TOO_LARGE_ERROR);
  }
  const mimeType = file.mimeType?.trim() || undefined;
  return {
    name: file.name,
    contentBase64: file.contentBase64,
    ...(mimeType ? { mimeType } : {})
  };
}

export interface WorkspaceAttachmentSource {
  path: string;
  name?: string;
}

/**
 * 读取工作区文件的原始字节并校验大小与 MIME 类型，生成 `/upload` 接口载荷。
 * 同时兼容完整 `HarnessRpcClient` 实例与单测中仅实现 `call` 的轻量化 mock 客户端。
 *
 * @author ding.shichen
 */
export async function prepareWorkspaceFileForUpload(
  client: Pick<HarnessRpcClient, "call"> &
    Partial<Pick<HarnessRpcClient, "readWorkspaceFileBinary">>,
  source: WorkspaceAttachmentSource,
  options?: { sessionId?: string }
): Promise<{ name: string; contentBase64: string; mimeType?: string }> {
  const trimmedPath = source.path.trim();
  if (!trimmedPath) {
    throw new Error("文件路径无效，无法读取。");
  }

  const binary =
    typeof client.readWorkspaceFileBinary === "function"
      ? await client.readWorkspaceFileBinary({
          path: trimmedPath,
          sessionId: options?.sessionId
        })
      : await client.call("workspace.readFile", {
          path: trimmedPath,
          ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
          encoding: "base64"
        });

  if (typeof binary.contentBase64 !== "string") {
    throw new Error("无法读取该工作区文件的原始内容");
  }

  const decodedBytes = estimateBase64ByteLength(binary.contentBase64);
  const effectiveBytes =
    typeof binary.sizeBytes === "number" ? binary.sizeBytes : decodedBytes;
  if (effectiveBytes === 0 || decodedBytes === 0) {
    throw new Error(ATTACHMENT_EMPTY_ERROR);
  }
  if (effectiveBytes > MAX_ATTACHMENT_UPLOAD_BYTES || decodedBytes > MAX_ATTACHMENT_UPLOAD_BYTES) {
    throw new Error(ATTACHMENT_TOO_LARGE_ERROR);
  }

  const resolvedPath = binary.path || trimmedPath;
  const fallbackName =
    resolvedPath.split(/[\\/]/).filter(Boolean).pop() ||
    trimmedPath.split(/[\\/]/).filter(Boolean).pop() ||
    "attachment";
  const binaryName =
    "name" in binary && typeof binary.name === "string" ? binary.name.trim() : "";
  const name = source.name?.trim() || binaryName || fallbackName;
  const mimeType =
    binary.mimeType?.trim() || inferImageMimeTypeFromFilename(name) || undefined;

  return {
    name,
    contentBase64: binary.contentBase64,
    ...(mimeType ? { mimeType } : {})
  };
}

/**
 * 将上传过程中捕获的异常规范化为中文可读错误原因，同时保留具体错误细节。
 *
 * @author ding.shichen
 */
export function formatUploadFailureReason(err: unknown): string {
  const raw = err instanceof Error ? err.message.trim() : String(err ?? "").trim();
  if (!raw) return "上传失败";
  if (
    /^(?:TypeError:\s*)?(?:Failed to fetch|NetworkError\b|Load failed\b)/i.test(raw) ||
    /failed to fetch/i.test(raw)
  ) {
    return "网络异常，无法连接上传服务";
  }
  if (/\bENOENT\b/i.test(raw)) {
    return "文件不存在或已被移除";
  }
  if (/\bEISDIR\b/i.test(raw)) {
    return "暂不支持将文件夹直接添加为附件";
  }
  if (/\b(?:EACCES|EPERM)\b/i.test(raw)) {
    return "无权限读取该文件";
  }
  if (/traversal denied/i.test(raw)) {
    return "无权访问工作区之外的文件";
  }
  return raw;
}
