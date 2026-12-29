import { z } from "zod";
import {
  ArtifactDeliveryRoleSchema,
  isExcludedLibraryFilePath,
  normalizeLibraryFilePath,
  ProducedFileSourceSchema
} from "./deliverables.js";
import { inferMimeTypeFromFilename } from "./mime.js";
import type { ArtifactRecord } from "./events.js";

export { isExcludedLibraryFilePath, normalizeLibraryFilePath };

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

export const DeliverableAcceptanceStatusSchema = z.enum([
  "pending",
  "accepted",
  "rejected"
]);
export type DeliverableAcceptanceStatus = z.infer<typeof DeliverableAcceptanceStatusSchema>;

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
  runIndex: z.number().int().positive().optional(),
  version: z.number().int().positive().optional(),
  acceptanceStatus: DeliverableAcceptanceStatusSchema.optional(),
  mimeType: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  deliveryRole: ArtifactDeliveryRoleSchema.optional(),
  deliverableId: z.string().min(1).optional(),
  source: ProducedFileSourceSchema.optional(),
  createdAt: z.string()
});
/**
 * Bot 与群聊资料库产出文件摘要类型。
 * @author ding.shichen
 */
export type SessionLibraryFileRecord = z.infer<typeof SessionLibraryFileRecordSchema>;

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
