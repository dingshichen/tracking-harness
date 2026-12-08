import { z } from "zod";

/**
 * 产物与产出文件的交付角色标记：
 * - `final`：本回合要交给用户使用的终稿交付物；
 * - `intermediate`：过程草稿或临时中间文件（不出时间线卡片，不列为资料库默认终稿）。
 *
 * @author ding.shichen
 */
export const ArtifactDeliveryRoleSchema = z.enum(["final", "intermediate"]);
export type ArtifactDeliveryRole = z.infer<typeof ArtifactDeliveryRoleSchema>;

/**
 * 产出文件来源标记：区分用户主动上传的附件与助手/Bot 写出的文件。
 *
 * @author ding.shichen
 */
export const ProducedFileSourceSchema = z.enum(["user_upload", "bot_produced"]);
export type ProducedFileSource = z.infer<typeof ProducedFileSourceSchema>;

const EXCLUDED_LIBRARY_SEGMENTS = new Set([
  ".tracking-harness",
  ".agents",
  ".git",
  "node_modules",
  ".cache",
  ".tmp",
  ".pnpm-store"
]);

const EXCLUDED_TOP_SEGMENTS = new Set(["memories", "skills"]);
const WINDOWS_DRIVE_SEGMENT_RE = /^[a-z]:$/i;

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
  if (WINDOWS_DRIVE_SEGMENT_RE.test(segments[0]!)) return true;

  const isTopLevelUserUpload =
    segments.length >= 3 &&
    segments[0]!.toLowerCase() === ".tracking-harness" &&
    segments[1]!.toLowerCase() === "uploads";

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg === "." || seg === "..") return true;
    const segCanonical = seg.replace(/[. ]+$/, "").toLowerCase();
    if (!segCanonical) return true;
    if (EXCLUDED_LIBRARY_SEGMENTS.has(segCanonical)) {
      if (isTopLevelUserUpload && i === 0) continue;
      return true;
    }
  }

  const topSeg = segments[0]!.replace(/[. ]+$/, "").toLowerCase();
  if (EXCLUDED_TOP_SEGMENTS.has(topSeg)) return true;
  if (
    topSeg === "workspace" &&
    segments.length >= 2 &&
    EXCLUDED_TOP_SEGMENTS.has(segments[1]!.replace(/[. ]+$/, "").toLowerCase())
  ) {
    return true;
  }

  const fileName = segments[segments.length - 1]!.replace(/[. ]+$/, "").toLowerCase();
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
 * 严格依据交付标记判断结构化产物是否为终稿（绝不依赖文件名/扩展名猜测）。
 *
 * @author ding.shichen
 */
export function isFinalArtifact(artifact: { deliveryRole?: ArtifactDeliveryRole }): boolean {
  return artifact.deliveryRole !== "intermediate";
}

/**
 * 严格依据来源与交付标记判断产出文件是否应在对话/资料库默认列表作为终稿展示。
 * 用户主动上传的附件始终保留；其余仅 `deliveryRole !== "intermediate"` 视为终稿。
 *
 * @author ding.shichen
 */
export function isFinalProducedFile(file: {
  deliveryRole?: ArtifactDeliveryRole;
  source?: ProducedFileSource;
}): boolean {
  if (file.source === "user_upload") return true;
  return file.deliveryRole !== "intermediate";
}

/**
 * 计算结构化产物的稳定交付身份键：优先使用显式 `deliverableId`，无则回退至标题。
 *
 * @author ding.shichen
 */
export function resolveArtifactDeliverableKey(artifact: {
  deliverableId?: string;
  title: string;
  artifactId?: string;
}): string {
  const id = artifact.deliverableId?.trim();
  if (id) return `id:${id}`;
  return `title:${artifact.title}`;
}

/**
 * 计算产出文件的稳定交付身份键：
 * - 用户上传附件按上传身份或路径独立成键，避免与模型产出互相覆盖；
 * - 模型产出优先使用显式 `deliverableId`（支持跨版本改文件名原处替换），无则回退至规范化路径。
 *
 * @author ding.shichen
 */
export function resolveFileDeliverableKey(file: {
  deliverableId?: string;
  path: string;
  fileId?: string;
  source?: ProducedFileSource;
}): string {
  const normPath = normalizeLibraryFilePath(file.path);
  if (file.source === "user_upload") {
    const id = file.deliverableId?.trim();
    return id ? `upload-id:${id}` : `upload:${normPath || file.fileId || ""}`;
  }
  const id = file.deliverableId?.trim();
  if (id) return `id:${id}`;
  return `path:${normPath || file.fileId || ""}`;
}

/**
 * 按稳定交付身份折叠结构化产物，仅保留每个终稿身份的最后一版，并保持首次成为终稿的原位槽位顺序。
 * 若某交付物最终被改标为 `intermediate`，会同步从结果中撤回。
 *
 * @author ding.shichen
 */
export function collapseLatestFinalArtifacts<
  T extends {
    artifactId: string;
    title: string;
    version?: number;
    deliveryRole?: ArtifactDeliveryRole;
    deliverableId?: string;
  }
>(items: readonly T[]): T[] {
  const slotOrder: string[] = [];
  const slotSet = new Set<string>();
  const latestByKey = new Map<string, T>();

  for (const item of items) {
    const key = resolveArtifactDeliverableKey(item);
    if (!slotSet.has(key) && isFinalArtifact(item)) {
      slotSet.add(key);
      slotOrder.push(key);
    }
    latestByKey.set(key, item);
  }

  const result: T[] = [];
  for (const key of slotOrder) {
    const latest = latestByKey.get(key);
    if (latest && isFinalArtifact(latest)) {
      result.push(latest);
    }
  }
  return result;
}

/**
 * 过滤掉中间结构化产物（含最新状态已转为 `intermediate` 的交付身份），保留终稿及其历史终稿版本。
 *
 * @author ding.shichen
 */
export function filterFinalArtifacts<
  T extends {
    artifactId: string;
    title: string;
    deliveryRole?: ArtifactDeliveryRole;
    deliverableId?: string;
  }
>(items: readonly T[]): T[] {
  const latestFinalMap = new Map<string, boolean>();
  for (const item of items) {
    latestFinalMap.set(resolveArtifactDeliverableKey(item), isFinalArtifact(item));
  }
  return items.filter(
    (item) =>
      isFinalArtifact(item) && latestFinalMap.get(resolveArtifactDeliverableKey(item)) === true
  );
}

/**
 * 按稳定交付身份折叠文件记录，仅保留终稿与用户上传附件的最后一版，保持原位槽位顺序。
 *
 * @author ding.shichen
 */
export function collapseLatestFinalFiles<
  T extends {
    fileId: string;
    path: string;
    deliveryRole?: ArtifactDeliveryRole;
    deliverableId?: string;
    source?: ProducedFileSource;
  }
>(items: readonly T[]): T[] {
  const slotOrder: string[] = [];
  const slotSet = new Set<string>();
  const latestByKey = new Map<string, T>();

  for (const item of items) {
    const normPath = normalizeLibraryFilePath(item.path);
    if (!normPath || isExcludedLibraryFilePath(normPath)) continue;
    const normalizedItem = normPath === item.path ? item : ({ ...item, path: normPath } as T);
    const key = resolveFileDeliverableKey(normalizedItem);
    if (!slotSet.has(key) && isFinalProducedFile(normalizedItem)) {
      slotSet.add(key);
      slotOrder.push(key);
    }
    latestByKey.set(key, normalizedItem);
  }

  const result: T[] = [];
  for (const key of slotOrder) {
    const latest = latestByKey.get(key);
    if (latest && isFinalProducedFile(latest)) {
      result.push(latest);
    }
  }
  return result;
}
