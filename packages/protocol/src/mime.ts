const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  avif: "image/avif"
};

const FILE_MIME_BY_EXT: Record<string, string> = {
  svg: "image/svg+xml",
  pdf: "application/pdf",
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  log: "text/plain",
  csv: "text/csv",
  json: "application/json",
  html: "text/html",
  htm: "text/html",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  ts: "text/plain",
  tsx: "text/plain",
  js: "text/plain",
  jsx: "text/plain",
  mjs: "text/plain",
  cjs: "text/plain",
  py: "text/plain",
  rs: "text/plain",
  go: "text/plain",
  java: "text/plain",
  css: "text/css",
  scss: "text/plain",
  sh: "text/plain",
  sql: "text/plain",
  toml: "text/plain"
};

function extractFileExtension(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? "";
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return "";
  return base.slice(dotIdx + 1).toLowerCase();
}

/**
 * 根据文件名扩展名推断常见光栅图片 MIME 类型，用于视觉模型与附件分类兜底。
 *
 * @author ding.shichen
 */
export function inferImageMimeTypeFromFilename(filename: string): string | undefined {
  const ext = extractFileExtension(filename);
  return ext ? IMAGE_MIME_BY_EXT[ext] : undefined;
}

/**
 * 根据文件名扩展名推断 MIME 类型（兼容图片、文档、文本与通用二进制兜底）。
 *
 * @author ding.shichen
 */
export function inferMimeTypeFromFilename(filename: string): string {
  const imageMime = inferImageMimeTypeFromFilename(filename);
  if (imageMime) return imageMime;
  const ext = extractFileExtension(filename);
  return (ext && FILE_MIME_BY_EXT[ext]) || "application/octet-stream";
}

/**
 * 解析上传附件的类别（`image` / `file`）与标准 `mimeType`：
 * 保留客户端已提供的有效 `image/*` 类型；缺失或非图片 MIME 时按常见图片扩展名补全。
 *
 * @author ding.shichen
 */
export function resolveAttachmentMimeAndKind(
  filename: string,
  rawMimeType?: string
): { kind: "image" | "file"; mimeType?: string } {
  const trimmedMime = rawMimeType?.trim();
  if (trimmedMime && trimmedMime.toLowerCase().startsWith("image/")) {
    return { kind: "image", mimeType: trimmedMime };
  }
  const inferredImageMime = inferImageMimeTypeFromFilename(filename);
  if (inferredImageMime) {
    return { kind: "image", mimeType: inferredImageMime };
  }
  return {
    kind: "file",
    ...(trimmedMime ? { mimeType: trimmedMime } : {})
  };
}
