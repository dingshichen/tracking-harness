import {
  File, FileArchive, FileAudio, FileBadge, FileBraces, FileCode, FileCog, FileImage, FileScan, FileTerminal,
  FileSpreadsheet, FileText, FileType, FileVideo, PanelTop, Presentation, type LucideIcon
} from "lucide-react";
import { inferMimeTypeFromFilename, isMarkdownFilename } from "@tracking-harness/protocol";

const FILE_ICONS = {
  word: FileBadge,
  markdown: FileType,
  html: PanelTop,
  css: FileCog,
  xml: FileCode,
  data: FileBraces,
  code: FileTerminal,
  image: FileImage,
  spreadsheet: FileSpreadsheet,
  presentation: Presentation,
  pdf: FileScan,
  archive: FileArchive,
  audio: FileAudio,
  video: FileVideo,
  text: FileText,
  unknown: File
} satisfies Record<string, LucideIcon>;

export type FileIconKind = keyof typeof FILE_ICONS;

export function getFileIconKind(name: string, mimeType?: string): FileIconKind {
  const inferredMime = inferMimeTypeFromFilename(name);
  const mime = inferredMime !== "application/octet-stream" && inferredMime !== "text/plain"
    ? inferredMime
    : mimeType?.split(";")[0]?.trim().toLowerCase() || inferredMime;
  if (isMarkdownFilename(name, mime)) return "markdown";
  if (/\.(?:html?|xhtml)$/i.test(name) || mime === "text/html") return "html";
  if (/\.(?:css|scss|sass|less)$/i.test(name) || mime === "text/css") return "css";
  if (/\.xml$/i.test(name) || mime === "application/xml" || mime === "text/xml") return "xml";
  if (/\.(?:jsonl?|ya?ml|toml|ini)$/i.test(name) || /\/(?:json|(?:x-)?yaml)$/.test(mime)) return "data";
  if (/\.(?:docx?|odt|rtf)$/i.test(name) || /msword|wordprocessingml|opendocument\.text|\/rtf$/.test(mime)) return "word";
  if (/\.(?:xlsx?|ods|[ct]sv)$/i.test(name) || /excel|spreadsheet|\/csv$/.test(mime)) return "spreadsheet";
  if (/\.(?:pptx?|odp)$/i.test(name) || /powerpoint|presentation/.test(mime)) return "presentation";
  if (/\.pdf$/i.test(name) || mime === "application/pdf") return "pdf";
  if (/\.(?:zip|rar|7z|tar|gz|tgz|bz2|xz)$/i.test(name) || /zip|rar|compressed|x-tar|x-xz/.test(mime)) return "archive";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  if (/\.(?:[cm]?[jt]sx?|vue|svelte|py|rs|go|java|kt|c|cpp|h|cs|rb|php|sh|ps1|sql)$/i.test(name)) return "code";
  return mime.startsWith("text/") ? "text" : "unknown";
}

// 保留工作台的单色线框语汇；支持通过 inheritColor 在语义彩色小卡片中继承父级色值。
export function FileTypeIcon({
  name,
  mimeType,
  className = "h-4 w-4",
  inheritColor = false
}: {
  name: string;
  mimeType?: string;
  className?: string;
  inheritColor?: boolean;
}) {
  const kind = getFileIconKind(name, mimeType);
  const Icon = FILE_ICONS[kind];
  return (
    <Icon
      aria-hidden="true"
      className={`shrink-0 ${inheritColor ? "text-current" : "text-fg-secondary"} ${className}`}
      data-file-kind={kind}
    />
  );
}
