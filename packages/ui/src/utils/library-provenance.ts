import {
  classifyLibraryCategoryFromArtifactKind,
  filterFinalArtifacts,
  isExcludedLibraryFilePath,
  isFinalProducedFile,
  normalizeLibraryFilePath,
  resolveArtifactDeliverableKey,
  resolveFileDeliverableKey,
  type ArtifactRecord,
  type BotSummary,
  type BotTicketCard,
  type BotTicketState,
  type DeliverableAcceptanceStatus,
  type SessionLibraryCategory,
  type SessionLibraryFileRecord
} from "@tracking-harness/protocol";
import type { UiChatMessage } from "../store/types.js";
import { buildArtifactExportFileName } from "./artifact-export.js";

export interface SanitizedPathInfo {
  /** 面向用户展示、复制与导出的项目相对路径（已剥离沙箱内部挂载前缀） */
  relativePath: string;
  /** 纯文件名 */
  fileName: string;
  /** 原始路径（仅管理员调试详情可见） */
  internalPath: string;
  /** 原始路径是否包含已脱敏的内部沙箱/运行目录前缀 */
  isInternalPath: boolean;
}

export interface LibraryVersionSourceTask {
  ticketId: string;
  title: string;
  botId: string;
  botName: string;
  state?: BotTicketState;
}

export interface LibraryVersionItem {
  id: string;
  kind: "artifact" | "file";
  title: string;
  fileName: string;
  iconName: string;
  mimeType?: string;
  category: SessionLibraryCategory;
  version: number;
  runIndex: number;
  createdAt: string;
  createdAtMs: number;
  projectName?: string;
  sourceTask?: LibraryVersionSourceTask;
  sourceBotId?: string;
  sourceBotName?: string;
  sourceMessageId?: string;
  sanitizedPath: SanitizedPathInfo;
  contextLabel: string;
  isLatest: boolean;
  acceptanceStatus: DeliverableAcceptanceStatus;
  artifact?: ArtifactRecord;
  file?: SessionLibraryFileRecord;
}

export interface LibraryVersionChain {
  chainKey: string;
  title: string;
  fileName: string;
  iconName: string;
  mimeType?: string;
  category: SessionLibraryCategory;
  latest: LibraryVersionItem;
  acceptedVersion?: LibraryVersionItem;
  versions: LibraryVersionItem[];
}

export interface LibraryFilterState {
  taskId: string;
  botId: string;
  category: "all" | SessionLibraryCategory;
  acceptance: "all" | "accepted" | "pending";
}

export interface LineDiffRow {
  kind: "same" | "add" | "del";
  text: string;
  oldLine?: number;
  newLine?: number;
}

const INTERNAL_PATH_PATTERNS: readonly RegExp[] = [
  /^\/work\/task-[^/]+(?:\/(.*))?$/i,
  /^\/work\/[^/]+(?:\/(.*))?$/i,
  /^\/data\/sandbox\/[^/]+(?:\/(.*))?$/i,
  /^\/data\/work\/[^/]+(?:\/(.*))?$/i,
  /^\/data\/sessions\/[^/]+(?:\/(.*))?$/i,
  /^\/workspace(?:\/(.*))?$/i,
  /^\/chat-attachments\/(?:[^/]+\/)?(.*)$/i,
  /^\/\.tracking-harness\/uploads\/(?:[^/]+\/)?(.*)$/i,
  /^\/(?:var\/)?tmp\/[^/]+(?:\/(.*))?$/i
];

function extractBaseFileName(pathLike: string): string {
  const cleaned = pathLike.replaceAll("\\", "/").replace(/\/+$/, "");
  const parts = cleaned.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

/**
 * 脱敏沙箱内部路径（如 `/work/task-xxx/reports/a.md`、`/work/bot-1/a.md`、`/data/sandbox/...`、
 * `/.tracking-harness/uploads/...`），返回用户友好的项目相对路径，绝不泄露沙箱挂载结构。
 * @author ding.shichen
 */
export function sanitizeUserVisiblePath(
  rawPath?: string,
  fallbackName?: string
): SanitizedPathInfo {
  const internalPath = String(rawPath ?? "").trim();
  if (!internalPath) {
    const safeName = fallbackName?.trim() || "未命名文件";
    return {
      relativePath: safeName,
      fileName: safeName,
      internalPath: "",
      isInternalPath: false
    };
  }

  const normalized = normalizeLibraryFilePath(internalPath);
  const fileName = fallbackName?.trim() || extractBaseFileName(normalized) || "未命名文件";

  for (const re of INTERNAL_PATH_PATTERNS) {
    const match = normalized.match(re);
    if (match) {
      const rest = (match[1] ?? "").replace(/^\/+/, "").trim();
      return {
        relativePath: rest || fileName,
        fileName: extractBaseFileName(rest || fileName),
        internalPath,
        isInternalPath: true
      };
    }
  }

  // 处理 Windows/macOS/Linux 宿主机绝对路径前缀，仅保留最后 2 段可读项目路径
  if (/^(?:\/(?:Users|home|root|opt|srv|mnt)\/|\/?[a-z]:\/)/i.test(internalPath.replaceAll("\\", "/"))) {
    const segs = internalPath.replaceAll("\\", "/").split("/").filter(Boolean);
    const tail = segs.slice(-2).join("/") || fileName;
    return {
      relativePath: tail,
      fileName: extractBaseFileName(tail),
      internalPath,
      isInternalPath: true
    };
  }

  const cleanRel = normalized.replace(/^\/+/, "").trim() || fileName;
  return {
    relativePath: cleanRel,
    fileName: extractBaseFileName(cleanRel),
    internalPath,
    isInternalPath: false
  };
}

/**
 * 判断当前登录用户是否为管理员（仅管理员可展开查看原始内部调试路径）。
 * @author ding.shichen
 */
export function isAdminUserRole(role?: string | null): boolean {
  return role === "platform_admin" || role === "org_admin";
}

/**
 * 构造面向用户的友好文件上下文（项目名 / 任务名 / 版本），隐藏内部沙箱目录。
 * @author ding.shichen
 */
export function buildUserFriendlyFileContext(input: {
  projectName?: string;
  taskTitle?: string;
  fileName: string;
  version?: number;
  relativePath?: string;
}): string {
  const parts: string[] = [];
  const proj = input.projectName?.trim();
  const task = input.taskTitle?.trim();
  if (proj) parts.push(proj);
  if (task) parts.push(task);
  if (input.relativePath && input.relativePath !== input.fileName) {
    parts.push(input.relativePath);
  }
  if (typeof input.version === "number" && input.version > 0) {
    parts.push(`v${input.version}`);
  }
  return parts.join(" · ") || input.fileName;
}

/**
 * 将资料库分类枚举映射为简体中文筛选标签。
 * @author ding.shichen
 */
export function formatLibraryCategoryLabel(category: SessionLibraryCategory): string {
  switch (category) {
    case "page":
      return "文档/页面";
    case "app":
      return "应用/图表";
    default:
      return "文件";
  }
}

/**
 * 将产物验收状态映射为简体中文标签。
 * @author ding.shichen
 */
export function formatAcceptanceStatusLabel(status: DeliverableAcceptanceStatus): string {
  switch (status) {
    case "accepted":
      return "已验收";
    case "rejected":
      return "待修订";
    default:
      return "待验收";
  }
}

function normalizeDeliverableNameKey(titleOrName: string): string {
  return titleOrName
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function resolveVersionChainKeyForArtifact(art: ArtifactRecord): string {
  if (art.deliverableId?.trim()) {
    return `deliv:${art.deliverableId.trim()}`;
  }
  if (art.filePath?.trim()) {
    const sanitized = sanitizeUserVisiblePath(art.filePath, art.title);
    return `name:${normalizeDeliverableNameKey(sanitized.fileName)}`;
  }
  return `title:${normalizeDeliverableNameKey(art.title)}`;
}

function resolveVersionChainKeyForFile(file: SessionLibraryFileRecord): string {
  if (file.source === "user_upload") {
    return `upload:${resolveFileDeliverableKey(file)}`;
  }
  if (file.deliverableId?.trim()) {
    return `deliv:${file.deliverableId.trim()}`;
  }
  const sanitized = sanitizeUserVisiblePath(file.path, file.name);
  return `name:${normalizeDeliverableNameKey(sanitized.fileName)}`;
}

function findBestMatchingTicket(
  tickets: readonly BotTicketCard[],
  opts: { ticketId?: string; botId?: string; createdAtMs: number }
): BotTicketCard | undefined {
  if (opts.ticketId) {
    const direct = tickets.find((t) => t.ticketId === opts.ticketId);
    if (direct) return direct;
  }
  if (tickets.length === 0) return undefined;
  const pool = opts.botId ? tickets.filter((t) => t.botId === opts.botId) : tickets;
  const targetPool = pool.length > 0 ? pool : tickets;
  if (opts.createdAtMs <= 0) return targetPool[0];
  let best = targetPool[0]!;
  let bestDist = Infinity;
  for (const t of targetPool) {
    const ts = Date.parse(t.updatedAt) || Date.parse(t.createdAt) || 0;
    const dist = Math.abs(ts - opts.createdAtMs);
    if (dist < bestDist) {
      bestDist = dist;
      best = t;
    }
  }
  return best;
}

function resolveSourceMessageId(
  messages: readonly UiChatMessage[],
  opts: { artifactId?: string; filePath?: string; ticketId?: string }
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (opts.artifactId && msg.artifacts.some((a) => a.artifactId === opts.artifactId)) {
      return msg.id;
    }
    if (opts.filePath) {
      const targetNorm = normalizeLibraryFilePath(opts.filePath);
      if (
        msg.producedFiles?.some((f) => normalizeLibraryFilePath(f.path) === targetNorm) ||
        msg.attachments?.some((a) => normalizeLibraryFilePath(a.path) === targetNorm)
      ) {
        return msg.id;
      }
    }
  }
  if (opts.ticketId) {
    const byTicket = messages.find((m) => m.ticketId === opts.ticketId);
    if (byTicket) return byTicket.id;
  }
  return undefined;
}

/**
 * 构建会话资料库的产物版本链：保留同名/同交付身份的全部终稿历史版本，
 * 补齐来源任务、执行轮次、Bot、创建时间、最新版本与验收状态，并完成路径脱敏。
 * @author ding.shichen
 */
export function buildLibraryVersionChains(input: {
  artifacts: readonly ArtifactRecord[];
  files: readonly SessionLibraryFileRecord[];
  tickets: readonly BotTicketCard[];
  bots: readonly BotSummary[];
  messages: readonly UiChatMessage[];
  projectName?: string;
  defaultBotId?: string;
  acceptanceById?: Readonly<Record<string, DeliverableAcceptanceStatus>>;
}): LibraryVersionChain[] {
  const botsById = new Map(input.bots.map((b) => [b.id, b]));
  const acceptanceMap = input.acceptanceById ?? {};

  const finalArtifacts = filterFinalArtifacts(input.artifacts);
  const artifactCoveredPaths = new Set<string>();
  const buckets = new Map<string, Omit<LibraryVersionItem, "isLatest" | "contextLabel">[]>();

  for (const art of finalArtifacts) {
    if (art.filePath) {
      const norm = normalizeLibraryFilePath(art.filePath);
      if (norm) artifactCoveredPaths.add(norm);
    }
    const createdAtMs = Date.parse(art.createdAt) || 0;
    const matchedTicket = findBestMatchingTicket(input.tickets, {
      ticketId: art.ticketId,
      botId: art.botId ?? input.defaultBotId,
      createdAtMs
    });
    const resolvedBotId = art.botId ?? matchedTicket?.botId ?? input.defaultBotId;
    const resolvedBotName =
      matchedTicket?.botName || (resolvedBotId ? botsById.get(resolvedBotId)?.name : undefined);
    const exportName = buildArtifactExportFileName(art);
    const sanitizedPath = sanitizeUserVisiblePath(art.filePath, exportName);
    const itemId = `artifact:${art.artifactId}`;
    const rawAcceptance =
      acceptanceMap[itemId] ??
      art.acceptanceStatus ??
      (matchedTicket?.state === "completed" || matchedTicket?.state === "merged"
        ? "accepted"
        : "pending");
    const chainKey = resolveVersionChainKeyForArtifact(art);
    const list = buckets.get(chainKey) ?? [];
    list.push({
      id: itemId,
      kind: "artifact",
      title: art.title,
      fileName: sanitizedPath.fileName,
      iconName: exportName,
      category: classifyLibraryCategoryFromArtifactKind(art.kind),
      version: art.version || 1,
      runIndex: art.runIndex ?? (art.version || list.length + 1),
      createdAt: art.createdAt,
      createdAtMs,
      projectName: input.projectName,
      ...(matchedTicket
        ? {
            sourceTask: {
              ticketId: matchedTicket.ticketId,
              title: matchedTicket.title,
              botId: matchedTicket.botId,
              botName: matchedTicket.botName,
              state: matchedTicket.state
            }
          }
        : {}),
      ...(resolvedBotId ? { sourceBotId: resolvedBotId } : {}),
      ...(resolvedBotName ? { sourceBotName: resolvedBotName } : {}),
      sourceMessageId: resolveSourceMessageId(input.messages, {
        artifactId: art.artifactId,
        filePath: art.filePath,
        ticketId: matchedTicket?.ticketId
      }),
      sanitizedPath,
      acceptanceStatus: rawAcceptance,
      artifact: art
    });
    buckets.set(chainKey, list);
  }

  for (const file of input.files) {
    if (!isFinalProducedFile(file)) continue;
    const normPath = normalizeLibraryFilePath(file.path);
    if (!normPath || isExcludedLibraryFilePath(normPath)) continue;
    if (artifactCoveredPaths.has(normPath)) continue;
    const createdAtMs = Date.parse(file.createdAt) || 0;
    const matchedTicket = findBestMatchingTicket(input.tickets, {
      ticketId: file.ticketId,
      botId: file.botId ?? input.defaultBotId,
      createdAtMs
    });
    const resolvedBotId = file.botId ?? matchedTicket?.botId ?? input.defaultBotId;
    const resolvedBotName =
      matchedTicket?.botName || (resolvedBotId ? botsById.get(resolvedBotId)?.name : undefined);
    const sanitizedPath = sanitizeUserVisiblePath(normPath, file.name);
    const itemId = `file:${file.fileId}`;
    const rawAcceptance =
      acceptanceMap[itemId] ??
      file.acceptanceStatus ??
      (matchedTicket?.state === "completed" || matchedTicket?.state === "merged"
        ? "accepted"
        : "pending");
    const chainKey = resolveVersionChainKeyForFile(file);
    const list = buckets.get(chainKey) ?? [];
    list.push({
      id: itemId,
      kind: "file",
      title: file.name,
      fileName: sanitizedPath.fileName,
      iconName: file.name,
      mimeType: file.mimeType,
      category: file.category,
      version: file.version ?? list.length + 1,
      runIndex: file.runIndex ?? (file.version ?? list.length + 1),
      createdAt: file.createdAt,
      createdAtMs,
      projectName: input.projectName,
      ...(matchedTicket
        ? {
            sourceTask: {
              ticketId: matchedTicket.ticketId,
              title: matchedTicket.title,
              botId: matchedTicket.botId,
              botName: matchedTicket.botName,
              state: matchedTicket.state
            }
          }
        : {}),
      ...(resolvedBotId ? { sourceBotId: resolvedBotId } : {}),
      ...(resolvedBotName ? { sourceBotName: resolvedBotName } : {}),
      sourceMessageId: resolveSourceMessageId(input.messages, {
        filePath: normPath,
        ticketId: matchedTicket?.ticketId
      }),
      sanitizedPath,
      acceptanceStatus: rawAcceptance,
      file: { ...file, path: normPath }
    });
    buckets.set(chainKey, list);
  }

  const chains: LibraryVersionChain[] = [];
  for (const [chainKey, rawList] of buckets.entries()) {
    const sorted = [...rawList].sort((a, b) => {
      if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
      return a.version - b.version;
    });
    const versions: LibraryVersionItem[] = sorted.map((entry, idx) => {
      const normalizedVersion = entry.kind === "artifact" && entry.version > 0 ? entry.version : idx + 1;
      const runIndex = entry.runIndex > 0 ? entry.runIndex : idx + 1;
      const isLatest = idx === sorted.length - 1;
      const contextLabel = buildUserFriendlyFileContext({
        projectName: entry.projectName,
        taskTitle: entry.sourceTask?.title,
        fileName: entry.fileName,
        version: normalizedVersion,
        relativePath: entry.sanitizedPath.relativePath
      });
      return {
        ...entry,
        version: normalizedVersion,
        runIndex,
        isLatest,
        contextLabel
      };
    });

    const latest = versions[versions.length - 1]!;
    const acceptedVersion = [...versions]
      .reverse()
      .find((v) => v.acceptanceStatus === "accepted");

    chains.push({
      chainKey,
      title: latest.title,
      fileName: latest.fileName,
      iconName: latest.iconName,
      mimeType: latest.mimeType,
      category: latest.category,
      latest,
      ...(acceptedVersion ? { acceptedVersion } : {}),
      versions
    });
  }

  chains.sort((a, b) => b.latest.createdAtMs - a.latest.createdAtMs);
  return chains;
}

/**
 * 按任务、Bot、文件类型与验收状态筛选资料库版本链。
 * @author ding.shichen
 */
export function filterLibraryVersionChains(
  chains: readonly LibraryVersionChain[],
  filter: LibraryFilterState
): LibraryVersionChain[] {
  return chains.filter((chain) => {
    if (filter.category !== "all" && chain.category !== filter.category) {
      return false;
    }
    if (
      filter.taskId !== "all" &&
      !chain.versions.some((v) => v.sourceTask?.ticketId === filter.taskId)
    ) {
      return false;
    }
    if (
      filter.botId !== "all" &&
      !chain.versions.some((v) => v.sourceBotId === filter.botId)
    ) {
      return false;
    }
    if (filter.acceptance === "accepted") {
      return Boolean(chain.acceptedVersion);
    }
    if (filter.acceptance === "pending") {
      return !chain.acceptedVersion;
    }
    return true;
  });
}

/**
 * 计算两版文本内容的逐行差异（用于资料库产物版本比较）。
 * @author ding.shichen
 */
export function computeSimpleLineDiff(beforeText: string, afterText: string): LineDiffRow[] {
  const a = beforeText.replace(/\r\n/g, "\n").split("\n");
  const b = afterText.replace(/\r\n/g, "\n").split("\n");

  // 对超长文件回退分段对比，防止 O(M*N) 卡顿
  if (a.length * b.length > 120_000) {
    const rows: LineDiffRow[] = [];
    const maxLen = Math.max(a.length, b.length);
    for (let i = 0; i < maxLen; i += 1) {
      const left = a[i];
      const right = b[i];
      if (left === right && left !== undefined) {
        rows.push({ kind: "same", text: left, oldLine: i + 1, newLine: i + 1 });
      } else {
        if (left !== undefined) rows.push({ kind: "del", text: left, oldLine: i + 1 });
        if (right !== undefined) rows.push({ kind: "add", text: right, newLine: i + 1 });
      }
    }
    return rows;
  }

  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }

  const rows: LineDiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      rows.push({ kind: "same", text: a[i]!, oldLine: i + 1, newLine: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      rows.push({ kind: "del", text: a[i]!, oldLine: i + 1 });
      i += 1;
    } else {
      rows.push({ kind: "add", text: b[j]!, newLine: j + 1 });
      j += 1;
    }
  }
  while (i < m) {
    rows.push({ kind: "del", text: a[i]!, oldLine: i + 1 });
    i += 1;
  }
  while (j < n) {
    rows.push({ kind: "add", text: b[j]!, newLine: j + 1 });
    j += 1;
  }
  return rows;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 零依赖生成标准无压缩 ZIP（Store 模式）字节流，用于资料库产物批量打包导出。
 * @author ding.shichen
 */
export function buildStoreZipBytes(
  entries: ReadonlyArray<{ name: string; data: Uint8Array | string }>
): Uint8Array {
  const encoder = new TextEncoder();
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const safeName = entry.name.replaceAll("\\", "/").replace(/^\/+/, "") || "file.txt";
    const nameBytes = encoder.encode(safeName);
    const dataBytes =
      typeof entry.data === "string" ? encoder.encode(entry.data) : entry.data;
    const checksum = crc32(dataBytes);
    const size = dataBytes.length;

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // store (no compression)
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localChunks.push(localHeader, dataBytes);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);
    centralChunks.push(centralHeader);

    offset += localHeader.length + dataBytes.length;
  }

  const centralSize = centralChunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalSize = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalSize);
  let cursor = 0;
  for (const chunk of localChunks) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  for (const chunk of centralChunks) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  out.set(eocd, cursor);
  return out;
}

const ACCEPTANCE_STORAGE_PREFIX = "th.library.acceptance.v1.";

export function readLibraryAcceptanceMap(
  sessionId?: string | null
): Record<string, DeliverableAcceptanceStatus> {
  if (!sessionId || typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(`${ACCEPTANCE_STORAGE_PREFIX}${sessionId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, DeliverableAcceptanceStatus> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (val === "accepted" || val === "pending" || val === "rejected") {
        out[key] = val;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function writeLibraryAcceptanceMap(
  sessionId: string,
  map: Readonly<Record<string, DeliverableAcceptanceStatus>>
): void {
  if (!sessionId || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(`${ACCEPTANCE_STORAGE_PREFIX}${sessionId}`, JSON.stringify(map));
  } catch {
    // 忽略隐私模式或配额限制
  }
}
