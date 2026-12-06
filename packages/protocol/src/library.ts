import { z } from "zod";
import { inferMimeTypeFromFilename } from "./mime.js";
import type { ArtifactRecord } from "./events.js";

/**
 * Bot 与群聊资料库条目分类枚举 Schema（页面 / 文件 / 应用）。
 * @author ding.shichen
 */
export const SessionLibraryCategorySchema = z.enum(["page", "file", "app"]);
/**
 * Bot 与群聊资料库条目分类类型。
 * @author ding.shichen
 */
export type SessionLibraryCategory = z.infer<typeof SessionLibraryCategorySchema>;

/**
 * Bot 与群聊资料库中产出文件的轻量摘要数据结构 Schema（不包含文件内容或长期记忆正文）。
 * @author ding.shichen
 */
export const SessionLibraryFileRecordSchema = z.object({
  fileId: z.string().min(1),
  path: z.string().min(1),
  name: z.string().min(1),
  category: SessionLibraryCategorySchema.default("file"),
  botId: z.string().min(1).optional(),
  ticketId: z.string().min(1).optional(),
  mimeType: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  createdAt: z.string()
});
/**
 * Bot 与群聊资料库产出文件摘要类型。
 * @author ding.shichen
 */
export type SessionLibraryFileRecord = z.infer<typeof SessionLibraryFileRecordSchema>;

const EXCLUDED_LIBRARY_SEGMENTS = new Set([
  ".tracking-harness",
  ".git",
  "node_modules",
  ".cache",
  ".tmp",
  ".pnpm-store"
]);

const EXCLUDED_TOP_SEGMENTS = new Set(["memories", "skills"]);

const EXCLUDED_EXACT_FILENAMES = new Set([
  "memory.md",
  "agents.md",
  "claude.md",
  "skill.md",
  ".ds_store",
  "thumbs.db"
]);

const EXCLUDED_MEMORY_FILE_RE = /^memory_.+\.md$/i;
const EXCLUDED_DB_EXT_RE = /\.(?:db|db-wal|db-shm|sqlite|sqlite3)$/i;

/**
 * 规范化资料库文件虚拟路径：统一分隔符、合并多余斜杠并保证以 `/` 开头。
 * @author ding.shichen
 */
export function normalizeLibraryFilePath(rawPath: string): string {
  const cleaned = String(rawPath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/+/g, "/");
  if (!cleaned) return "";
  const withoutTrailing = cleaned.length > 1 ? cleaned.replace(/\/+$/, "") : cleaned;
  return withoutTrailing.startsWith("/") ? withoutTrailing : `/${withoutTrailing}`;
}

/**
 * 判断路径是否属于应从 Bot/群聊「资料库」彻底屏蔽的内部目录、长期记忆、技能定义或非法穿越路径。
 * @author ding.shichen
 */
export function isExcludedLibraryFilePath(rawPath: string): boolean {
  const raw = String(rawPath ?? "").trim();
  if (!raw || raw.includes("\0")) return true;

  const normalized = normalizeLibraryFilePath(raw);
  if (!normalized || normalized === "/") return true;

  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return true;

  const isTopLevelUserUpload =
    segments.length >= 3 &&
    segments[0]!.toLowerCase() === ".tracking-harness" &&
    segments[1]!.toLowerCase() === "uploads";

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg === "." || seg === "..") return true;
    if (EXCLUDED_LIBRARY_SEGMENTS.has(seg.toLowerCase())) {
      if (isTopLevelUserUpload && i === 0) continue;
      return true;
    }
  }

  const topSeg = segments[0]!.toLowerCase();
  if (EXCLUDED_TOP_SEGMENTS.has(topSeg)) return true;

  const fileName = segments[segments.length - 1]!.toLowerCase();
  if (
    EXCLUDED_EXACT_FILENAMES.has(fileName) ||
    EXCLUDED_MEMORY_FILE_RE.test(fileName) ||
    EXCLUDED_DB_EXT_RE.test(fileName)
  ) {
    return true;
  }

  return false;
}

/**
 * 将会话结构化产物类型映射为资料库三大类目（页面 / 应用 / 文件）。
 * @author ding.shichen
 */
export function classifyLibraryCategoryFromArtifactKind(
  kind: ArtifactRecord["kind"]
): SessionLibraryCategory {
  if (kind === "html" || kind === "markdown" || kind === "svg") {
    return "page";
  }
  if (kind === "react" || kind === "chart") {
    return "app";
  }
  return "file";
}

/**
 * 根据文件路径与可选 MIME 类型判断其在资料库中的展示类目（页面 / 应用 / 文件）。
 * @author ding.shichen
 */
export function classifyLibraryCategoryFromPath(
  filePath: string,
  mimeType?: string
): SessionLibraryCategory {
  const normalized = normalizeLibraryFilePath(filePath);
  const baseName = normalized.split("/").pop() ?? normalized;
  const dotIdx = baseName.lastIndexOf(".");
  const ext = dotIdx > 0 && dotIdx < baseName.length - 1 ? baseName.slice(dotIdx + 1).toLowerCase() : "";
  const effectiveMime = (mimeType || inferMimeTypeFromFilename(baseName)).split(";")[0]?.trim().toLowerCase();

  if (
    ext === "html" ||
    ext === "htm" ||
    ext === "md" ||
    ext === "markdown" ||
    ext === "mdx" ||
    ext === "svg" ||
    effectiveMime === "text/html" ||
    effectiveMime === "text/markdown" ||
    effectiveMime === "image/svg+xml"
  ) {
    return "page";
  }

  if (ext === "tsx" || ext === "jsx" || ext === "vue" || ext === "svelte") {
    return "app";
  }

  return "file";
}
