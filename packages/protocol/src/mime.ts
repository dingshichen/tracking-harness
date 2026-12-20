const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  avif: "image/avif"
};

const PREVIEWABLE_IMAGE_MIME_BY_EXT: Record<string, string> = {
  ...IMAGE_MIME_BY_EXT,
  ico: "image/x-icon",
  svg: "image/svg+xml"
};

const PREVIEWABLE_IMAGE_MIME_SET = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/avif",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/svg+xml"
]);

const BINARY_MIME_BY_EXT: Record<string, string> = {
  ...IMAGE_MIME_BY_EXT,
  heic: "image/heic",
  heif: "image/heif",
  ico: "image/x-icon",
  tif: "image/tiff",
  tiff: "image/tiff",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  aiff: "audio/aiff",
  aac: "audio/aac",
  ogg: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  webm: "video/webm",
  mpeg: "video/mpeg",
  mpg: "video/mpeg",
  mov: "video/quicktime",
  avi: "video/x-msvideo",
  flv: "video/x-flv",
  wmv: "video/x-ms-wmv",
  "3gpp": "video/3gpp",
  mkv: "video/x-matroska",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  epub: "application/epub+zip",
  zip: "application/zip",
  gz: "application/gzip",
  tgz: "application/gzip",
  tar: "application/x-tar",
  bz2: "application/x-bzip2",
  xz: "application/x-xz",
  "7z": "application/x-7z-compressed",
  rar: "application/vnd.rar",
  jar: "application/java-archive",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
  bin: "application/octet-stream",
  exe: "application/octet-stream",
  dll: "application/octet-stream",
  so: "application/octet-stream",
  dylib: "application/octet-stream",
  db: "application/octet-stream",
  sqlite: "application/octet-stream",
  sqlite3: "application/octet-stream"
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

const TEXT_READ_SAFE_MIMES = new Set([
  "application/json",
  "application/javascript",
  "image/svg+xml"
]);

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
 * 仅对已知二进制扩展名返回 MIME 类型，文本与未知扩展名返回 undefined。
 *
 * @author ding.shichen
 */
export function inferBinaryMimeTypeFromFilename(filename: string): string | undefined {
  const ext = extractFileExtension(filename);
  return ext ? BINARY_MIME_BY_EXT[ext] : undefined;
}

/**
 * 为 Deep Agents 文件读取返回安全的 MIME 类型：
 * 已知二进制文件返回精确二进制 MIME（触发原始字节返回），
 * 其余文本或未知扩展名返回 Deep Agents 认可的文本 MIME（避免源码被误判为二进制）。
 *
 * @author ding.shichen
 */
export function inferWorkspaceReadMimeType(filename: string): string {
  const binaryMime = inferBinaryMimeTypeFromFilename(filename);
  if (binaryMime) return binaryMime;
  const ext = extractFileExtension(filename);
  const candidate = ext ? FILE_MIME_BY_EXT[ext] : undefined;
  if (candidate && (candidate.startsWith("text/") || TEXT_READ_SAFE_MIMES.has(candidate))) {
    return candidate;
  }
  return "text/plain";
}

/**
 * 根据文件名扩展名推断 MIME 类型（兼容图片、文档、文本与通用二进制兜底）。
 *
 * @author ding.shichen
 */
export function inferMimeTypeFromFilename(filename: string): string {
  const ext = extractFileExtension(filename);
  if (ext) {
    if (BINARY_MIME_BY_EXT[ext]) return BINARY_MIME_BY_EXT[ext]!;
    if (FILE_MIME_BY_EXT[ext]) return FILE_MIME_BY_EXT[ext]!;
  }
  return "application/octet-stream";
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

/**
 * 工作区文件在线预览分类结果。
 * @author ding.shichen
 */
export type WorkspacePreviewFileKind = "image" | "text" | "spreadsheet" | "unsupported";

/**
 * 标准 OOXML Excel 工作簿（.xlsx）MIME 类型常量。
 * @author ding.shichen
 */
export const XLSX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const PREVIEWABLE_SPREADSHEET_MIME_BY_EXT: Record<string, string> = {
  xlsx: XLSX_MIME_TYPE
};

const PREVIEWABLE_SPREADSHEET_MIME_SET = new Set([XLSX_MIME_TYPE]);

const UNSUPPORTED_PREVIEW_EXACT_MIMES = new Set([
  "application/pdf",
  "application/zip",
  "application/x-zip-compressed",
  "application/gzip",
  "application/x-tar",
  "application/x-bzip2",
  "application/x-xz",
  "application/x-7z-compressed",
  "application/vnd.rar",
  "application/java-archive",
  "application/msword",
  "application/epub+zip",
  "application/wasm",
  "application/octet-stream"
]);

/**
 * 推断前端安全可预览图片（含 PNG/JPEG/GIF/WebP/BMP/AVIF/ICO/SVG）的 MIME 类型。
 * @author ding.shichen
 */
export function inferPreviewableImageMimeTypeFromFilename(filename: string): string | undefined {
  const ext = extractFileExtension(filename);
  return ext ? PREVIEWABLE_IMAGE_MIME_BY_EXT[ext] : undefined;
}

/**
 * 判断指定 MIME 类型是否属于前端 `<img src="data:...">` 可安全直接预览的图片白名单。
 * @author ding.shichen
 */
export function isPreviewableImageMimeType(mimeType?: string): boolean {
  if (!mimeType) return false;
  const clean = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return PREVIEWABLE_IMAGE_MIME_SET.has(clean);
}

/**
 * 判断文件是否为 Markdown 文档，用于前端在预览模式与源码模式之间切换。
 * @author ding.shichen
 */
export function isMarkdownFilename(filename: string, mimeType?: string): boolean {
  const ext = extractFileExtension(filename);
  if (ext === "md" || ext === "markdown" || ext === "mdx") return true;
  const cleanMime = mimeType?.split(";")[0]?.trim().toLowerCase();
  return cleanMime === "text/markdown";
}

/**
 * 推断支持在线表格预览的文件（当前为 .xlsx）的 MIME 类型。
 * @author ding.shichen
 */
export function inferPreviewableSpreadsheetMimeTypeFromFilename(
  filename: string
): string | undefined {
  const ext = extractFileExtension(filename);
  return ext ? PREVIEWABLE_SPREADSHEET_MIME_BY_EXT[ext] : undefined;
}

/**
 * 判断指定 MIME 类型是否属于支持在线表格预览的白名单。
 * @author ding.shichen
 */
export function isPreviewableSpreadsheetMimeType(mimeType?: string): boolean {
  if (!mimeType) return false;
  const clean = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return PREVIEWABLE_SPREADSHEET_MIME_SET.has(clean);
}

/**
 * 判断文件是否为可在线预览的电子表格（.xlsx）。
 * @author ding.shichen
 */
export function isPreviewableSpreadsheetFilename(
  filename: string,
  mimeType?: string
): boolean {
  if (inferPreviewableSpreadsheetMimeTypeFromFilename(filename)) return true;
  return isPreviewableSpreadsheetMimeType(mimeType);
}

/**
 * 按文件名与可选 MIME 类型预判文件预览类别（image / text / spreadsheet / unsupported）；
 * 对未知扩展名保守归为 text，由服务端读取真实字节再进一步嗅探二进制魔数与 UTF-8 合法性。
 * @author ding.shichen
 */
export function inferPreviewFileKindFromFilename(
  filename: string,
  rawMimeType?: string
): WorkspacePreviewFileKind {
  if (inferPreviewableImageMimeTypeFromFilename(filename)) {
    return "image";
  }
  if (inferPreviewableSpreadsheetMimeTypeFromFilename(filename)) {
    return "spreadsheet";
  }
  if (inferBinaryMimeTypeFromFilename(filename)) {
    return "unsupported";
  }
  const cleanMime = rawMimeType?.split(";")[0]?.trim().toLowerCase();
  if (cleanMime) {
    if (isPreviewableImageMimeType(cleanMime)) {
      return "image";
    }
    if (isPreviewableSpreadsheetMimeType(cleanMime)) {
      return "spreadsheet";
    }
    if (
      cleanMime.startsWith("image/") ||
      cleanMime.startsWith("audio/") ||
      cleanMime.startsWith("video/") ||
      cleanMime.startsWith("font/") ||
      cleanMime.startsWith("application/vnd.ms-") ||
      cleanMime.startsWith("application/vnd.openxmlformats-") ||
      cleanMime.startsWith("application/vnd.oasis.opendocument.") ||
      UNSUPPORTED_PREVIEW_EXACT_MIMES.has(cleanMime)
    ) {
      return "unsupported";
    }
  }
  return "text";
}
