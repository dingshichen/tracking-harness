import { z } from "zod";

/**
 * 项目关联的单个本地工作目录数据结构 Schema。
 * @author ding.shichen
 */
export const ProjectDirectorySchema = z.object({
  id: z.string().min(1),
  path: z.string().trim().min(1),
  isPrimary: z.boolean().default(false),
  sortOrder: z.number().int().default(0),
  addedAt: z.string()
});
/**
 * 项目关联的单个本地工作目录类型。
 * @author ding.shichen
 */
export type ProjectDirectory = z.infer<typeof ProjectDirectorySchema>;

/**
 * 本地项目（Project）数据结构 Schema，可关联 0~N 个本地工作目录。
 * @author ding.shichen
 */
export const ProjectSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(120),
  directories: z.array(ProjectDirectorySchema).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastUsedAt: z.string().optional()
});
/**
 * 本地项目（Project）类型。
 * @author ding.shichen
 */
export type Project = z.infer<typeof ProjectSchema>;

/**
 * 规范化项目工作目录路径用于去重比较（统一斜杠、去尾斜杠、Windows 盘符小写化）。
 * @author ding.shichen
 */
export function normalizeProjectPathKey(rawPath: string): string {
  let normalized = rawPath.trim().replaceAll("\\", "/");
  if (!normalized) return "";
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, "");
  }
  if (/^[A-Za-z]:/.test(normalized)) {
    normalized = normalized[0]!.toLowerCase() + normalized.slice(1);
  }
  return normalized;
}

/**
 * 从本地目录路径提取默认的末级目录名称作为初始项目名。
 * @author ding.shichen
 */
export function deriveProjectNameFromPath(rawPath: string): string {
  const trimmed = rawPath.trim().replaceAll("\\", "/");
  if (!trimmed) return "未命名项目";
  const segments = trimmed.split("/").filter(Boolean);
  if (segments.length === 0) {
    return trimmed === "/" ? "根目录" : "未命名项目";
  }
  const last = segments[segments.length - 1]!;
  if (/^[A-Za-z]:$/.test(last)) {
    return last;
  }
  return last;
}

/**
 * 获取项目的主工作目录（优先标记 `isPrimary` 的条目，否则回退首个关联目录；无目录时返回 `null`）。
 * @author ding.shichen
 */
export function getProjectPrimaryDirectory(
  project: Pick<Project, "directories"> | null | undefined
): ProjectDirectory | null {
  if (!project || !Array.isArray(project.directories) || project.directories.length === 0) {
    return null;
  }
  return project.directories.find((dir) => dir.isPrimary) ?? project.directories[0] ?? null;
}

/**
 * 获取项目的附加工作目录列表（除主目录之外的其余关联目录）。
 * @author ding.shichen
 */
export function getProjectAdditionalDirectories(
  project: Pick<Project, "directories"> | null | undefined
): ProjectDirectory[] {
  if (!project || !Array.isArray(project.directories) || project.directories.length <= 1) {
    return [];
  }
  const primary = getProjectPrimaryDirectory(project);
  if (!primary) return [];
  return project.directories.filter((dir) => dir.id !== primary.id);
}
