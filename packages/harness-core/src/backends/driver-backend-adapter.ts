import { createHash } from "node:crypto";
import {
  CompositeBackend,
  StateBackend,
  StoreBackend,
  type BackendProtocolV2,
  type EditResult,
  type ExecuteResponse,
  type FileData,
  type FileDownloadResponse,
  type FileInfo,
  type FileUploadResponse,
  type GlobResult,
  type GrepMatch,
  type GrepResult,
  type LsResult,
  type ReadRawResult,
  type ReadResult,
  type SandboxBackendProtocolV2,
  type WriteResult
} from "deepagents/browser";
import type { BaseStore } from "@langchain/langgraph-checkpoint";
import {
  inferBinaryMimeTypeFromFilename,
  inferWorkspaceReadMimeType,
  type FileEntryInfo,
  type GlobSearchOptions,
  type GlobSearchResult,
  type GrepSearchOptions,
  type GrepSearchResult,
  type IFileSystemDriver,
  type IShellDriver,
  type MemoryFileSummary,
  type PrepareTextFileMutation,
  type ReadTextWindowOptions,
  type ReadTextWindowResult,
  type ResolvedSkillRoot,
  type ShellExecuteOptions,
  type SkillSummary
} from "@tracking-harness/protocol";
import { normalizePosixPath } from "../utils/id.js";

/** 用内容哈希标记文本版本，文件变了就能发现按旧行号修改已经失效。 */
export function textContentRevision(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** 对没有流式读取能力的虚拟后端，直接在同一快照上切页。 */
export function windowFromText(text: string, options: ReadTextWindowOptions): ReadTextWindowResult {
  const offset = options.offset ?? 0;
  const limit = options.allowLarge ? Math.min(options.limit ?? 20_000, 20_000) : options.limit ?? 500;
  const maxBytes = options.allowLarge ? 8 * 1024 * 1024 : 256 * 1024;
  const maxChars = options.allowLarge ? 800_000 : 100_000;
  const lines = text === "" ? [] : text.split("\n");
  const kept: string[] = [];
  let bytes = 0;
  let chars = 0;
  let truncatedByBudget = false;
  let incompleteLastLine = false;
  for (const line of lines.slice(offset, offset + limit)) {
    const sep = kept.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (bytes + lineBytes + sep > maxBytes || chars + line.length + sep > maxChars) {
      truncatedByBudget = true;
      if (kept.length === 0) {
        const prefix = Buffer.from(line, "utf8").subarray(0, maxBytes).toString("utf8").slice(0, maxChars);
        kept.push(prefix);
        incompleteLastLine = true;
      }
      break;
    }
    kept.push(line);
    bytes += lineBytes + sep;
    chars += line.length + sep;
  }
  const endLine = offset + kept.length;
  const hasMore = endLine < lines.length || incompleteLastLine;
  return {
    content: kept.join("\n"), startLine: offset + 1, endLine, totalLines: lines.length,
    partial: offset > 0 || hasMore, hasMore, truncatedByBudget, incompleteLastLine,
    ...(hasMore ? { nextOffset: endLine } : {}),
    fileSizeBytes: Buffer.byteLength(text, "utf8"), revision: textContentRevision(text)
  };
}

function escapesRootViaDotDot(relPath: string): boolean {
  let depth = 0;
  for (const segment of relPath.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (depth === 0) return true;
      depth -= 1;
    } else {
      depth += 1;
    }
  }
  return false;
}

/**
 * 将工具传入的虚拟路径、工作区内绝对路径、Worker 隔离目录重复前缀或 `/workspace` 沙箱别名统一归一化为以 `/` 为工作区根的规范路径。
 * 若工作区根下确实存在真实 `workspace` 文件或目录，或调用显式关闭别名（如 `write`/`delete`），则保留 `/workspace`。
 * 当配置了 `stripVirtualPrefix`（如 Worker `/work/<shortName>`）时：
 * - 写入类调用（`allowWorkspaceAlias === false`）强制剥离该前缀，避免在隔离目录内重复创建嵌套目录；
 * - 读取/编辑类调用优先命中剥离后的规范路径，仅在剥离后不存在且历史嵌套路径真实存在时保留原路径以兼容读取。
 *
 * @author ding.shichen
 */
export async function normalizeWorkspaceVirtualPath(
  rawPath: string,
  fsDriver: Pick<IFileSystemDriver, "getRootPath" | "exists">,
  options?: { allowWorkspaceAlias?: boolean; stripVirtualPrefix?: string }
): Promise<string> {
  const trimmed = rawPath.trim();
  if (!trimmed) return "/";

  const rawSlashed = trimmed.replaceAll("\\", "/");
  const unprefixed = /^\/+[A-Za-z]:(?:\/|$)/.test(rawSlashed)
    ? rawSlashed.replace(/^\/+/, "")
    : rawSlashed;

  const rootPosix = fsDriver.getRootPath().replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  const isWinRoot = /^[A-Za-z]:(?:\/|$)/.test(rootPosix);
  const isWinInput = /^[A-Za-z]:(?:\/|$)/.test(unprefixed);

  const rootCmp = isWinRoot ? rootPosix.toLowerCase() : rootPosix;
  const inputCmp = isWinRoot ? unprefixed.toLowerCase() : unprefixed;

  if (rootPosix !== "/" && (inputCmp === rootCmp || inputCmp.startsWith(`${rootCmp}/`))) {
    const tail = unprefixed.slice(rootPosix.length);
    if (!escapesRootViaDotDot(tail)) {
      return normalizePosixPath(tail || "/");
    }
    return unprefixed.startsWith("/") ? unprefixed : `/${unprefixed}`;
  }

  if (isWinInput) {
    return unprefixed.startsWith("/") ? unprefixed : `/${unprefixed}`;
  }

  const hasLeadingSlash = rawSlashed.startsWith("/");
  const normalized = normalizePosixPath(rawSlashed);

  const rawStripPrefix = options?.stripVirtualPrefix?.trim();
  if (rawStripPrefix) {
    const prefix = normalizePosixPath(rawStripPrefix).replace(/\/+$/, "");
    if (prefix && prefix !== "/") {
      const workspacePrefixed = `/workspace${prefix}`;
      const stripCandidate =
        normalized === workspacePrefixed || normalized.startsWith(`${workspacePrefixed}/`)
          ? normalizePosixPath(normalized.slice("/workspace".length) || "/")
          : normalized;
      if (stripCandidate === prefix || stripCandidate.startsWith(`${prefix}/`)) {
        const stripped = normalizePosixPath(stripCandidate.slice(prefix.length) || "/");
        if (options?.allowWorkspaceAlias === false) {
          return stripped;
        }
        const strippedExists = await fsDriver.exists(stripped).catch(() => false);
        if (strippedExists) {
          return stripped;
        }
        if (
          stripCandidate === normalized &&
          (await fsDriver.exists(normalized).catch(() => false))
        ) {
          return normalized;
        }
        return stripped;
      }
    }
  }

  if (
    options?.allowWorkspaceAlias !== false &&
    hasLeadingSlash &&
    (normalized === "/workspace" || normalized.startsWith("/workspace/"))
  ) {
    const hasRealWorkspace =
      (await fsDriver.exists("/workspace").catch(() => false)) ||
      (normalized !== "/workspace" && (await fsDriver.exists(normalized).catch(() => false)));
    if (!hasRealWorkspace) {
      return normalized.slice("/workspace".length) || "/";
    }
  }

  return normalized;
}

/** 工作区后端的可选路径修正，主要用来去掉模型重复拼上的虚拟前缀或识别已启用 Skill 的混用磁盘路径。 */
export interface DriverSandboxBackendOptions {
  /** 当 fsDriver 根已隔离在子目录（如 Worker `/work/<shortName>`）时，自动剥离模型重复拼接的前缀。 */
  stripVirtualPrefix?: string;
  /** 当前会话已启用且按优先级胜出的技能真实根目录列表，仅用于识别文件工具收到的混用磁盘路径，不放开任意宿主路径。 */
  enabledSkillRoots?: readonly ResolvedSkillRoot[];
}

function normalizeSkillDiskComparePath(raw: string): { posix: string; cmp: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const slashed = trimmed.replaceAll("\\", "/");
  const unprefixed = /^\/+[A-Za-z]:(?:\/|$)/.test(slashed)
    ? slashed.replace(/^\/+/, "")
    : slashed;
  const isWin = /^[A-Za-z]:(?:\/|$)/.test(unprefixed);
  if (!isWin && !unprefixed.startsWith("/")) {
    return null;
  }
  const segments = unprefixed.split("/").filter(Boolean);
  if (segments.some((seg) => seg === "." || seg === "..")) {
    return null;
  }
  const posix = isWin
    ? segments.join("/")
    : `/${segments.join("/")}`;
  const cleaned = posix.length > 1 ? posix.replace(/\/+$/, "") : posix;
  return {
    posix: cleaned,
    cmp: isWin || process.platform === "win32" ? cleaned.toLowerCase() : cleaned
  };
}

/**
 * 判断一条绝对磁盘路径是否精确落在当前会话已启用（且优先级胜出）的 Skill 根目录内。
 * - 严格按 `/` 路径分隔边界匹配，防止同前缀目录名（如 `demo` vs `demo2`）误命中；
 * - 拒绝 `..`、`.` 与 NUL 字节，绝不匹配禁用 Skill 或任意非 Skill 宿主路径。
 *
 * @author ding.shichen
 */
export function matchEnabledSkillDiskPath(
  rawPath: string,
  enabledSkillRoots: readonly ResolvedSkillRoot[] | undefined
): { skillId: string; virtualPath: string; matchedRootPosix: string } | null {
  if (!enabledSkillRoots || enabledSkillRoots.length === 0) return null;
  const candidate = normalizeSkillDiskComparePath(rawPath);
  if (!candidate) return null;

  for (const root of enabledSkillRoots) {
    const rootCandidates = [root.skillRootAbs, root.realSkillRootAbs];
    for (const rawRoot of rootCandidates) {
      const normRoot = normalizeSkillDiskComparePath(rawRoot);
      if (!normRoot || normRoot.posix === "/") continue;
      if (candidate.cmp === normRoot.cmp) {
        return {
          skillId: root.skillId,
          virtualPath: `/skills/${root.skillId}`,
          matchedRootPosix: normRoot.posix
        };
      }
      if (candidate.cmp.startsWith(`${normRoot.cmp}/`)) {
        const tail = candidate.posix.slice(normRoot.posix.length + 1);
        const tailSegments = tail.split("/").filter(Boolean);
        if (tailSegments.some((seg) => seg === "." || seg === "..")) {
          return null;
        }
        return {
          skillId: root.skillId,
          virtualPath:
            tailSegments.length > 0
              ? `/skills/${root.skillId}/${tailSegments.join("/")}`
              : `/skills/${root.skillId}`,
          matchedRootPosix: normRoot.posix
        };
      }
    }
  }
  return null;
}

const MISSING_PATH_ERROR_RE = /ENOENT|ENOTDIR|no such file|not found|does not exist/i;
const TRAVERSAL_PATH_ERROR_RE = /traversal denied|outside/i;
const SYSTEM_TEMP_PATH_RE = /^\/(?:tmp|var\/tmp|dev\/shm)(?:\/|$)/;
const WORK_DIR_SEGMENT_RE = /^\/work\/([^/]+)(?:\/|$)/;

/**
 * 在 Worker 隔离目录环境下，对疑似工单外物理路径（如容器 `/tmp`、其他工单 `/work/<other>` 或沙箱根 `/workspace/...`）的
 * 不存在错误生成精准诊断提示，帮助模型理解文件工具根与 Shell 根的边界，同时严格不扩大读取范围。
 *
 * @author ding.shichen
 */
export function buildWorkerOutOfScopePathHint(params: {
  rawPath: string;
  normalizedPath: string;
  rootPath: string;
  stripVirtualPrefix?: string;
  errorMessage: string;
}): string | null {
  const { rawPath, normalizedPath, rootPath, stripVirtualPrefix, errorMessage } = params;
  if (!stripVirtualPrefix || !errorMessage || errorMessage.includes("[路径提示]")) {
    return null;
  }
  const isMissingErr = MISSING_PATH_ERROR_RE.test(errorMessage);
  const isTraversalErr = TRAVERSAL_PATH_ERROR_RE.test(errorMessage);
  if (!isMissingErr && !isTraversalErr) {
    return null;
  }

  const trimmed = rawPath.trim().replaceAll("\\", "/");
  const isAbsLike = trimmed.startsWith("/") || /^[A-Za-z]:\//.test(trimmed);
  if (!trimmed || !isAbsLike) {
    return null;
  }

  const rootPosix = rootPath.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  const currentPrefix = normalizePosixPath(stripVirtualPrefix).replace(/\/+$/, "");
  if (!currentPrefix || currentPrefix === "/") {
    return null;
  }

  const isWinRoot = /^[A-Za-z]:(?:\/|$)/.test(rootPosix);
  const rootCmp = isWinRoot ? rootPosix.toLowerCase() : rootPosix;
  const trimmedUnprefixed = /^\/+[A-Za-z]:(?:\/|$)/.test(trimmed)
    ? trimmed.replace(/^\/+/, "")
    : trimmed;
  const trimmedCmp = isWinRoot ? trimmedUnprefixed.toLowerCase() : trimmedUnprefixed;

  // 若输入本身已指向当前工单真实物理根目录内部，则属于当前工单合法文件缺失，不误报越界
  if (rootPosix !== "/" && (trimmedCmp === rootCmp || trimmedCmp.startsWith(`${rootCmp}/`))) {
    return null;
  }

  // 1) 识别同一沙箱下其他工单的物理路径（兼容 /workspace/work/<other> 及自定义隔离根 <base>/work/<other>）
  const currentShortName = currentPrefix.startsWith("/work/")
    ? currentPrefix.slice("/work/".length).split("/")[0] ?? ""
    : "";
  let otherWorkName: string | null = null;
  if (currentShortName) {
    const workParentSuffix = `/work/${currentShortName}`;
    const rootLower = rootPosix.toLowerCase();
    const suffixLower = workParentSuffix.toLowerCase();
    if (rootLower.endsWith(suffixLower)) {
      const workParent = rootPosix.slice(0, rootPosix.length - currentShortName.length - 1);
      const workParentCmp = isWinRoot ? workParent.toLowerCase() : workParent;
      if (workParent && trimmedCmp.startsWith(`${workParentCmp}/`)) {
        const rest = trimmedUnprefixed.slice(workParent.length + 1);
        const firstSeg = rest.split("/").filter(Boolean)[0];
        if (firstSeg && firstSeg !== "." && firstSeg !== ".." && firstSeg !== currentShortName) {
          otherWorkName = firstSeg;
        }
      }
    }
    if (!otherWorkName) {
      const strippedWs = trimmed.startsWith("/workspace/")
        ? trimmed.slice("/workspace".length)
        : trimmed;
      const m = WORK_DIR_SEGMENT_RE.exec(strippedWs);
      if (m?.[1] && m[1] !== currentShortName) {
        otherWorkName = m[1];
      }
    }
  }
  if (otherWorkName) {
    return `[路径提示] 当前 Worker 仅隔离访问本工单目录（${currentPrefix}，Shell 工作目录 ${rootPosix}），无法直接访问其他工单目录（/work/${otherWorkName}）；传入的 '${rawPath}' 被按当前工单内路径 '${normalizedPath}' 查找而失败。如需历史工单资料，请通过授权交接或由用户/Router 提供。`;
  }

  // 2) 识别容器系统临时目录（如 /tmp、/var/tmp、/dev/shm）
  if (SYSTEM_TEMP_PATH_RE.test(trimmed)) {
    return `[路径提示] 文件工具的根目录 '/' 对应当前任务目录（${rootPosix}），并非容器文件系统根目录；传入的 '${rawPath}' 被按当前任务目录内路径 '${normalizedPath}' 查找而失败。Shell 写入容器临时目录（如 /tmp）的文件无法通过文件工具直接读取，请改将临时结果写入当前任务目录（Shell 中使用相对路径如 ./tmp/...，文件工具中使用 /tmp/...）。`;
  }

  // 3) 识别指向沙箱根 /workspace/... 且不在当前工单内的路径
  if (trimmed === "/workspace" || trimmed.startsWith("/workspace/")) {
    const wsTail = trimmed.slice("/workspace".length) || "/";
    if (wsTail !== currentPrefix && !wsTail.startsWith(`${currentPrefix}/`)) {
      return `[路径提示] 文件工具的根目录 '/' 对应当前任务目录（${rootPosix}），不能跨出当前工单直接访问沙箱根目录路径 '${rawPath}'（查找位置为当前工单内 '${normalizedPath}'）。请仅读写当前任务目录内文件，或从已投递的 /attachments/ 目录读取工单附件。`;
    }
  }

  return null;
}

/**
 * 将平台无关的 IFileSystemDriver 和 IShellDriver 接入 Deep Agents SandboxBackendProtocolV2。
 */
export class DriverSandboxBackend implements SandboxBackendProtocolV2 {
  readonly id: string;
  private readonly textEncoder = new TextEncoder();
  private readonly textDecoder = new TextDecoder();
  private readonly stripVirtualPrefix?: string;
  private readonly enabledSkillRoots: readonly ResolvedSkillRoot[];

  constructor(
    readonly fsDriver: IFileSystemDriver,
    private readonly shellDriver: IShellDriver,
    options?: DriverSandboxBackendOptions
  ) {
    this.id = `${fsDriver.id}:${shellDriver.id}`;
    this.stripVirtualPrefix = options?.stripVirtualPrefix;
    this.enabledSkillRoots = options?.enabledSkillRoots ? [...options.enabledSkillRoots] : [];
  }

  /**
   * 为 Worker 隔离目录下的越界/容器绝对路径失败附加针对性路径提示（不影响正常虚拟路径，也不扩大读取范围）。
   *
   * @author ding.shichen
   */
  appendOutOfScopePathDiagnostic(
    rawPath: string,
    normalizedPath: string,
    errorMessage: string
  ): string {
    const hint = buildWorkerOutOfScopePathHint({
      rawPath,
      normalizedPath,
      rootPath: this.fsDriver.getRootPath(),
      stripVirtualPrefix: this.stripVirtualPrefix,
      errorMessage
    });
    return hint ? `${errorMessage}\n${hint}` : errorMessage;
  }

  /**
   * 检测文件工具收到的路径是否对应当前已启用 Skill 的真实磁盘路径：
   * - 若当前工作区中真实存在同名文件/目录（或其同名根路径），优先保留工作区语义、绝不劫持；
   * - 仅对当前会话已启用且按优先级胜出的 Skill 返回规范 `/skills/<skillId>/...` 虚拟路径。
   *
   * @author ding.shichen
   */
  async resolveEnabledSkillVirtualPath(
    rawPath: string
  ): Promise<{ skillId: string; virtualPath: string } | null> {
    if (this.enabledSkillRoots.length === 0) return null;
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes("\0")) return null;
    const slashed = trimmed.replaceAll("\\", "/");
    if (slashed === "/skills" || slashed.startsWith("/skills/")) {
      return null;
    }

    let matched = matchEnabledSkillDiskPath(trimmed, this.enabledSkillRoots);
    if (!matched && slashed.startsWith("/workspace/")) {
      const hasRealWorkspace = await this.fsDriver.exists("/workspace").catch(() => false);
      if (!hasRealWorkspace) {
        matched = matchEnabledSkillDiskPath(
          slashed.slice("/workspace".length),
          this.enabledSkillRoots
        );
      }
    }
    if (!matched) return null;

    // 保护真实同名工作区目录与项目内真实路径：只要工作区下真实存在对应条目或其同名目录，绝不劫持
    const wsCandidate = await this.normalizePath(rawPath, { allowWorkspaceAlias: true });
    if (wsCandidate && wsCandidate !== "/") {
      const targetExistsInWorkspace = await this.fsDriver.exists(wsCandidate).catch(() => false);
      if (targetExistsInWorkspace) {
        return null;
      }
    }
    const matchedRootInWs = await this.normalizePath(matched.matchedRootPosix, {
      allowWorkspaceAlias: true
    });
    if (matchedRootInWs && matchedRootInWs !== "/") {
      const rootExistsInWorkspace = await this.fsDriver.exists(matchedRootInWs).catch(() => false);
      if (rootExistsInWorkspace) {
        return null;
      }
    }

    return {
      skillId: matched.skillId,
      virtualPath: matched.virtualPath
    };
  }

  /**
   * 结合底层文件系统驱动的工作区根目录与真实文件探测，归一化虚拟路径。
   *
   * @author ding.shichen
   */
  async normalizePath(
    rawPath: string,
    options?: { allowWorkspaceAlias?: boolean }
  ): Promise<string> {
    return normalizeWorkspaceVirtualPath(rawPath, this.fsDriver, {
      ...options,
      ...(this.stripVirtualPrefix ? { stripVirtualPrefix: this.stripVirtualPrefix } : {})
    });
  }

  /** 列出工作区目录，路径会先收成虚拟根下的安全路径。 */
  async ls(dirPath: string): Promise<LsResult> {
    let normalized = dirPath;
    try {
      normalized = await this.normalizePath(dirPath, { allowWorkspaceAlias: true });
      const entries = await this.fsDriver.lsInfo(normalized);
      const files: FileInfo[] = entries.map((e) => ({
        path: e.path,
        is_dir: e.isDir,
        size: e.size,
        modified_at: e.modifiedAt
      }));
      return { files };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: this.appendOutOfScopePathDiagnostic(dirPath, normalized, msg) };
    }
  }

  /** 按行窗口读取文本；图片和 PDF 等二进制文件改走原始字节。 */
  async read(filePath: string, offset = 0, limit = 500): Promise<ReadResult> {
    let normalized = filePath;
    try {
      normalized = await this.normalizePath(filePath, { allowWorkspaceAlias: true });
      const binaryMime = inferBinaryMimeTypeFromFilename(normalized);
      if (binaryMime && this.fsDriver.readBinary) {
        const bytes = await this.fsDriver.readBinary(normalized);
        return {
          content: bytes,
          mimeType: binaryMime
        };
      }
      if (this.fsDriver.readWindow) {
        const windowRes = await this.fsDriver.readWindow(normalized, { offset, limit });
        return {
          content: windowRes.content,
          mimeType: inferWorkspaceReadMimeType(normalized),
          startLine: windowRes.startLine,
          endLine: windowRes.endLine,
          ...(windowRes.totalLines !== undefined ? { totalLines: windowRes.totalLines } : {}),
          ...(windowRes.nextOffset !== undefined ? { nextOffset: windowRes.nextOffset } : {})
        };
      }
      const text = await this.fsDriver.read(normalized, offset, limit);
      const lines = text.split("\n");
      return {
        content: text,
        mimeType: inferWorkspaceReadMimeType(normalized),
        startLine: offset + 1,
        endLine: offset + lines.length
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: this.appendOutOfScopePathDiagnostic(filePath, normalized, msg) };
    }
  }

  /**
   * 按护栏窗口流式读取工作区文本文件，返回完整的部分视图与预算截断元数据。
   * @author ding.shichen
   */
  async readWindow(
    filePath: string,
    options: ReadTextWindowOptions = {}
  ): Promise<ReadTextWindowResult> {
    const normalized = await this.normalizePath(filePath, { allowWorkspaceAlias: true });
    try {
      if (this.fsDriver.readWindow) {
        return await this.fsDriver.readWindow(normalized, options);
      }
      const raw = await this.fsDriver.readRaw(normalized);
      return windowFromText(raw.content.join("\n"), options);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const decorated = this.appendOutOfScopePathDiagnostic(filePath, normalized, msg);
      if (decorated !== msg) {
        throw new Error(decorated);
      }
      throw err;
    }
  }

  /**
   * 透传底层驱动的二进制字节读取能力。
   * @author ding.shichen
   */
  async readBinaryBytes(filePath: string): Promise<Uint8Array | null> {
    const normalized = await this.normalizePath(filePath, { allowWorkspaceAlias: true });
    if (this.fsDriver.readBinary) {
      try {
        return await this.fsDriver.readBinary(normalized);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const decorated = this.appendOutOfScopePathDiagnostic(filePath, normalized, msg);
        if (decorated !== msg) {
          throw new Error(decorated);
        }
        throw err;
      }
    }
    return null;
  }

  /** 读取完整文件数据和修改时间，二进制文件不会被当成文本拆行。 */
  async readRaw(filePath: string): Promise<ReadRawResult> {
    let normalized = filePath;
    try {
      normalized = await this.normalizePath(filePath, { allowWorkspaceAlias: true });
      const binaryMime = inferBinaryMimeTypeFromFilename(normalized);
      if (binaryMime && this.fsDriver.readBinary) {
        const bytes = await this.fsDriver.readBinary(normalized);
        const now = new Date().toISOString();
        const data: FileData = {
          content: bytes,
          mimeType: binaryMime,
          created_at: now,
          modified_at: now
        };
        return { data };
      }
      const raw = await this.fsDriver.readRaw(normalized);
      const data: FileData = {
        content: raw.content.join("\n"),
        mimeType: inferWorkspaceReadMimeType(normalized),
        created_at: raw.createdAt,
        modified_at: raw.modifiedAt
      };
      return { data };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: this.appendOutOfScopePathDiagnostic(filePath, normalized, msg) };
    }
  }

  /**
   * 批量读取工作区文件原始字节供 Deep Agents 工具或上传/下载接口使用。
   * @author ding.shichen
   */
  async downloadFiles(paths: string[]): Promise<FileDownloadResponse[]> {
    return Promise.all(
      paths.map(async (rawPath): Promise<FileDownloadResponse> => {
        try {
          const normalized = await this.normalizePath(rawPath, { allowWorkspaceAlias: true });
          if (this.fsDriver.readBinary) {
            const bytes = await this.fsDriver.readBinary(normalized);
            return { path: rawPath, content: bytes, error: null };
          }
          const raw = await this.fsDriver.readRaw(normalized);
          return {
            path: rawPath,
            content: this.textEncoder.encode(raw.content.join("\n")),
            error: null
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const errorCode =
            msg.includes("traversal denied") || msg.includes("outside")
              ? "invalid_path"
              : "file_not_found";
          return { path: rawPath, content: null, error: errorCode };
        }
      })
    );
  }

  /**
   * 批量写入工作区文件原始字节（无 `writeBinary` 实现时回退 UTF-8 字符串写入）。
   * @author ding.shichen
   */
  async uploadFiles(files: Array<[string, Uint8Array]>): Promise<FileUploadResponse[]> {
    return Promise.all(
      files.map(async ([rawPath, bytes]): Promise<FileUploadResponse> => {
        try {
          const normalized = await this.normalizePath(rawPath, { allowWorkspaceAlias: false });
          const res = this.fsDriver.writeBinary
            ? await this.fsDriver.writeBinary(normalized, bytes)
            : await this.fsDriver.write(normalized, this.textDecoder.decode(bytes));
          if (res.error) {
            const errorCode =
              res.error.includes("traversal denied") || res.error.includes("outside")
                ? "invalid_path"
                : "permission_denied";
            return { path: rawPath, error: errorCode };
          }
          return { path: rawPath, error: null };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const errorCode =
            msg.includes("traversal denied") || msg.includes("outside")
              ? "invalid_path"
              : "permission_denied";
          return { path: rawPath, error: errorCode };
        }
      })
    );
  }

  /** 覆盖写入文本；这里不再接受 `/workspace` 别名，避免写到错误根目录。 */
  async write(filePath: string, content: string): Promise<WriteResult> {
    const normalized = await this.normalizePath(filePath, { allowWorkspaceAlias: false });
    const res = await this.fsDriver.write(normalized, content);
    return {
      error: res.error,
      path: res.path ?? normalized,
      filesUpdate: null
    };
  }

  /** 在驱动支持时做一次读改写；不支持的驱动会明确返回错误。 */
  async mutateText(filePath: string, prepare: PrepareTextFileMutation): Promise<WriteResult> {
    const mutate = this.fsDriver.mutateText;
    if (!mutate) return { error: "Text mutation is not supported by this driver." };
    const res = await mutate.call(this.fsDriver, filePath, prepare);
    return { ...res, filesUpdate: null };
  }

  /** 按唯一文本片段替换工作区文件，重复片段默认要求显式全部替换。 */
  async edit(
    filePath: string,
    oldString: string,
    newString: string,
    replaceAll = false
  ): Promise<EditResult> {
    const normalized = await this.normalizePath(filePath, { allowWorkspaceAlias: true });
    const res = await this.fsDriver.edit(normalized, oldString, newString, replaceAll);
    return {
      error: res.error,
      path: res.path ?? normalized,
      occurrences: res.occurrences,
      filesUpdate: null
    };
  }

  /** 在工作区里按正则搜索，优先使用带截断信息的驱动实现。 */
  async grep(
    pattern: string,
    path?: string | null,
    glob?: string | null,
    maxCount?: number | null
  ): Promise<GrepResult> {
    const rawTarget = path ?? "/";
    let targetPath = rawTarget;
    try {
      targetPath = await this.normalizePath(rawTarget, { allowWorkspaceAlias: true });
      if (this.fsDriver.grepDetailed) {
        const res = await this.fsDriver.grepDetailed(pattern, targetPath, glob ?? null, {
          maxMatches: maxCount ?? undefined
        });
        if (res.error) {
          return { error: this.appendOutOfScopePathDiagnostic(rawTarget, targetPath, res.error) };
        }
        return {
          matches: res.matches.map((m) => ({
            path: m.path,
            line: m.line,
            text: m.text
          })),
          ...(res.truncated ? { truncated: true } : {})
        };
      }
      const res = await this.fsDriver.grepRaw(pattern, targetPath, glob ?? null);
      if (typeof res === "string") {
        return { error: this.appendOutOfScopePathDiagnostic(rawTarget, targetPath, res) };
      }
      const mapped: GrepMatch[] = res.map((m) => ({
        path: m.path,
        line: m.line,
        text: m.text
      }));
      if (maxCount && mapped.length > maxCount) {
        return { matches: mapped.slice(0, maxCount), truncated: true };
      }
      return { matches: mapped };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: this.appendOutOfScopePathDiagnostic(rawTarget, targetPath, msg) };
    }
  }

  /**
   * 暴露包含截断标记与正则诊断的结构化 grep 结果。
   * @author ding.shichen
   */
  async grepDetailed(
    pattern: string,
    path?: string | null,
    glob?: string | null,
    options?: GrepSearchOptions
  ): Promise<GrepSearchResult> {
    const rawTarget = path ?? "/";
    const targetPath = await this.normalizePath(rawTarget, { allowWorkspaceAlias: true });
    if (this.fsDriver.grepDetailed) {
      const res = await this.fsDriver.grepDetailed(pattern, targetPath, glob ?? null, options);
      if (res.error) {
        return {
          ...res,
          error: this.appendOutOfScopePathDiagnostic(rawTarget, targetPath, res.error)
        };
      }
      return res;
    }
    const fallback = await this.grep(pattern, rawTarget, glob, options?.maxMatches);
    return {
      matches: fallback.matches ?? [],
      truncated: Boolean(fallback.truncated),
      error: fallback.error
    };
  }

  /** 按 glob 查找工作区文件，结果保持虚拟路径。 */
  async glob(pattern: string, path = "/"): Promise<GlobResult> {
    let normalized = path;
    try {
      normalized = await this.normalizePath(path, { allowWorkspaceAlias: true });
      const entries = await this.fsDriver.globInfo(pattern, normalized);
      const files: FileInfo[] = entries.map((e) => ({
        path: e.path,
        is_dir: e.isDir,
        size: e.size,
        modified_at: e.modifiedAt
      }));
      return { files };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: this.appendOutOfScopePathDiagnostic(path, normalized, msg) };
    }
  }

  /**
   * 暴露带截断标记与总数的 glob 详细结果。
   * @author ding.shichen
   */
  async globDetailed(
    pattern: string,
    path = "/",
    options?: GlobSearchOptions
  ): Promise<GlobSearchResult> {
    const normalized = await this.normalizePath(path, { allowWorkspaceAlias: true });
    try {
      if (this.fsDriver.globDetailed) {
        return await this.fsDriver.globDetailed(pattern, normalized, options);
      }
      const entries = await this.fsDriver.globInfo(pattern, normalized);
      return {
        entries,
        truncated: false,
        totalCount: entries.length
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const decorated = this.appendOutOfScopePathDiagnostic(path, normalized, msg);
      if (decorated !== msg) {
        throw new Error(decorated);
      }
      throw err;
    }
  }

  /** 在当前工作区根目录执行命令，并带回退出码和截断标记。 */
  async execute(
    command: string,
    options?: Pick<ShellExecuteOptions, "argv" | "env" | "timeoutMs" | "signal">
  ): Promise<ExecuteResponse> {
    const result = await this.shellDriver.execute(command, {
      cwd: this.fsDriver.getRootPath(),
      ...(options?.argv ? { argv: options.argv } : {}),
      ...(options?.env ? { env: options.env } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.signal ? { signal: options.signal } : {})
    });
    return {
      output: result.output,
      exitCode: result.exitCode,
      truncated: result.truncated
    };
  }
}

/** 技能虚拟目录需要的列举和读取能力，写入不经过这里。 */
export interface SkillsBackendSource {
  listSkills: () => Promise<SkillSummary[]>;
  listSkillEntries?: (relativePath: string) => Promise<FileEntryInfo[] | null>;
  readSkillFile: (relativePath: string) => Promise<string | null>;
}

/**
 * 归一化技能文件内容，剥离 UTF-8 BOM 并将 CRLF / CR 统一转换为 LF，避免 YAML frontmatter 解析异常。
 *
 * @author ding.shichen
 */
function normalizeSkillContent(content: string): string {
  return content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

function extractSkillManifestId(normalizedPath: string): string | null {
  const trimmed = normalizedPath.replace(/^\/+/, "");
  const withoutPrefix = trimmed.startsWith("skills/") ? trimmed.slice("skills/".length) : trimmed;
  const segments = withoutPrefix.split("/").filter(Boolean);
  if (segments.length === 2 && segments[1] === "SKILL.md") {
    return segments[0] ?? null;
  }
  return null;
}

function inspectFrontmatterForDeepAgents(frontmatterBody: string): {
  validMapping: boolean;
  hasName: boolean;
  hasDescription: boolean;
} {
  const lines = frontmatterBody.split("\n");
  let seenTopKey = false;
  let hasName = false;
  let hasDescription = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!line.trim() || /^\s*#/.test(line)) {
      continue;
    }
    if (/^\s+/.test(line)) {
      if (!seenTopKey) {
        return { validMapping: false, hasName: false, hasDescription: false };
      }
      continue;
    }
    const keyMatch = line.match(/^([A-Za-z0-9_.-]+|"[^"\n]+"|'[^'\n]+'):[ \t]*(.*)$/);
    if (!keyMatch) {
      return { validMapping: false, hasName: false, hasDescription: false };
    }
    seenTopKey = true;
    const rawKey = (keyMatch[1] ?? "").replace(/^["']|["']$/g, "").toLowerCase();
    const rawValue = (keyMatch[2] ?? "").trim();

    // YAML 块标量（> / >- / | / |-）读取缩进正文
    if (/^[>|](?:[+-]?\d*|\d*[+-]?)$/.test(rawValue)) {
      const blockLines: string[] = [];
      let baseIndent: number | null = null;
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        const sub = lines[j] ?? "";
        if (!sub.trim()) {
          blockLines.push("");
          continue;
        }
        const indentMatch = sub.match(/^(\s+)/);
        if (!indentMatch) break;
        const indent = (indentMatch[1] ?? "").length;
        if (baseIndent === null) baseIndent = indent;
        if (indent < baseIndent) break;
        blockLines.push(sub.slice(baseIndent));
      }
      i = j - 1;
      const blockText = blockLines.join("\n").trim();
      if (rawKey === "name" && blockText) hasName = true;
      if (rawKey === "description" && blockText) hasDescription = true;
      continue;
    }

    // 未加引号的单行标量若包含 `: ` 或以 `:` 结尾会触发 YAML 解析错误
    const isQuoted =
      (rawValue.startsWith('"') && rawValue.endsWith('"') && rawValue.length >= 2) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'") && rawValue.length >= 2);
    const isFlowCollection =
      (rawValue.startsWith("[") && rawValue.endsWith("]")) ||
      (rawValue.startsWith("{") && rawValue.endsWith("}"));
    if (
      rawValue &&
      !isQuoted &&
      !isFlowCollection &&
      (/(?:^|\s)[^#\s]*:\s/.test(rawValue) || /:$/.test(rawValue))
    ) {
      return { validMapping: false, hasName: false, hasDescription: false };
    }

    if (rawKey === "name" || rawKey === "description") {
      const cleaned = isQuoted ? rawValue.slice(1, -1).trim() : rawValue.replace(/\s+#.*$/, "").trim();
      if (cleaned && !/^(?:null|~)$/i.test(cleaned)) {
        if (rawKey === "name") hasName = true;
        if (rawKey === "description") hasDescription = true;
      }
    }
  }

  return { validMapping: true, hasName, hasDescription };
}

/**
 * 为虚拟挂载到 Deep Agents 的 `/skills/<id>/SKILL.md` 补齐缺失的 YAML Frontmatter 元数据：
 * - 已有合法 YAML Frontmatter 且含非空 `name` 与 `description` 时原样保留（仅补全闭合 `---` 后缺失换行）；
 * - 仅缺失 `name` 或 `description` 时在原 Frontmatter 内按已发现的 `SkillSummary` 元数据就地补齐，保留其余字段；
 * - 无 Frontmatter 的纯 Markdown 文件或畸形 Frontmatter 时在顶部合成标准 Frontmatter，完整保留原始正文。
 *
 * @author ding.shichen
 */
export function ensureDeepAgentsSkillFrontmatter(
  rawContent: string,
  skillId: string,
  skill?: Pick<SkillSummary, "id" | "name" | "description" | "allowedTools">
): string {
  const normalized = normalizeSkillContent(rawContent);
  const fallbackName = (skill?.name?.trim() || skill?.id?.trim() || skillId)
    .replace(/\s+/g, " ")
    .trim();
  const fallbackDescription = (skill?.description?.trim() || "Local workspace skill")
    .replace(/\s+/g, " ")
    .trim();

  const fmMatch = normalized.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
  if (fmMatch) {
    const fmBody = fmMatch[1] ?? "";
    const restBody = normalized.slice(fmMatch[0].length);
    const inspected = inspectFrontmatterForDeepAgents(fmBody);
    if (inspected.validMapping) {
      if (inspected.hasName && inspected.hasDescription) {
        return fmMatch[0].endsWith("\n") ? normalized : `${normalized}\n`;
      }
      const injected: string[] = [];
      if (!inspected.hasName) {
        injected.push(`name: ${JSON.stringify(fallbackName)}`);
      }
      if (!inspected.hasDescription) {
        injected.push(`description: ${JSON.stringify(fallbackDescription)}`);
      }
      const nextFmBody = fmBody.trim() ? `${injected.join("\n")}\n${fmBody}` : injected.join("\n");
      return `---\n${nextFmBody}\n---\n${restBody}`;
    }
  }

  const headerLines = [
    "---",
    `name: ${JSON.stringify(fallbackName)}`,
    `description: ${JSON.stringify(fallbackDescription)}`,
    ...(skill?.allowedTools && skill.allowedTools.length > 0
      ? [`allowed-tools: ${JSON.stringify(skill.allowedTools.join(" "))}`]
      : []),
    "---",
    ""
  ];
  return `${headerLines.join("\n")}${normalized}`;
}

function hasUnsafeVirtualPath(rawPath: string): boolean {
  if (rawPath.includes("\0") || rawPath.includes("\\")) {
    return true;
  }
  return rawPath.split("/").some((segment) => segment === "..");
}

function inferSkillMimeType(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown";
  if (lower.endsWith(".json")) return "application/json";
  return "text/plain";
}

function compileVirtualGrepRegex(pattern: string): RegExp {
  try {
    return new RegExp(pattern, "i");
  } catch (err) {
    const inlineFlagMatch = pattern.match(/^\(\?[imsux-]+\)(.*)$/i);
    if (inlineFlagMatch) {
      return new RegExp(inlineFlagMatch[1] ?? "", "i");
    }
    throw err;
  }
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "__DOUBLE_STAR_SLASH__")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/__DOUBLE_STAR_SLASH__/g, "(?:.*/)?")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^/?${escaped.replace(/^\/+/, "")}$`);
}

/**
 * 虚拟只读 /skills/ 后端，将工作区与用户目录中聚合发现的技能及附属目录以虚拟路径暴露给 Deep Agents。
 *
 * @author ding.shichen
 */
export class SkillVirtualBackend implements BackendProtocolV2 {
  private readonly encoder = new TextEncoder();

  constructor(private readonly source: SkillsBackendSource) {}

  /** 展开目标技能目录（或单文件）里的文件，从指定子路径起步并限制深度和数量，触达上限时明确回报截断状态。 */
  private async collectSkillFiles(
    skills: readonly SkillSummary[],
    targetPath = "/"
  ): Promise<{ files: FileInfo[]; truncated: boolean }> {
    const collected: FileInfo[] = [];
    const maxFiles = 1000;
    const maxDepth = 12;
    const maxDirs = 5000;
    let truncated = false;
    let scannedDirs = 0;

    const normalizedTarget = normalizePosixPath(targetPath).replace(/\/+$/, "") || "/";
    const targetSegments = normalizedTarget.split("/").filter(Boolean);
    const targetSkillId = targetSegments[0];

    const scanQueueFrom = async (
      initialQueue: Array<{ dirPath: string; depth: number; preloadedEntries?: FileEntryInfo[] }>,
      fallbackSingleFile?: FileInfo
    ): Promise<void> => {
      const visited = new Set<string>();
      const queue = [...initialQueue];

      while (queue.length > 0) {
        if (scannedDirs >= maxDirs) {
          truncated = true;
          return;
        }
        const current = queue.shift()!;
        if (visited.has(current.dirPath)) continue;
        visited.add(current.dirPath);
        scannedDirs += 1;

        const entries =
          current.preloadedEntries !== undefined
            ? current.preloadedEntries
            : await this.source.listSkillEntries!(current.dirPath);
        if (!entries) {
          if (current.depth === 0 && fallbackSingleFile) {
            if (collected.length < maxFiles) {
              collected.push(fallbackSingleFile);
            } else {
              truncated = true;
              return;
            }
          }
          continue;
        }

        for (const entry of entries) {
          if (entry.isDir) {
            if (current.depth + 1 <= maxDepth) {
              queue.push({ dirPath: entry.path.replace(/\/+$/, ""), depth: current.depth + 1 });
            } else {
              truncated = true;
            }
          } else {
            if (collected.length < maxFiles) {
              collected.push({
                path: entry.path,
                is_dir: false,
                size: entry.size,
                modified_at: entry.modifiedAt
              });
            } else {
              truncated = true;
              return;
            }
          }
        }
      }
    };

    // 明确指定子目录或具体文件时，直接从目标起步，避免先枚举整个 Skill 根消耗文件配额。
    if (targetSegments.length >= 2 && targetSkillId) {
      const skill = skills.find((s) => s.id === targetSkillId);
      if (!skill) {
        return { files: [], truncated: false };
      }
      if (this.source.listSkillEntries) {
        const initialEntries = await this.source.listSkillEntries(normalizedTarget);
        if (initialEntries !== null) {
          await scanQueueFrom([{ dirPath: normalizedTarget, depth: 0, preloadedEntries: initialEntries }]);
          return { files: collected, truncated };
        }
      }
      const rawFile = await this.source.readSkillFile(normalizedTarget);
      if (rawFile !== null) {
        return {
          files: [
            {
              path: normalizedTarget,
              is_dir: false,
              size: Buffer.byteLength(rawFile, "utf8")
            }
          ],
          truncated: false
        };
      }
      return { files: [], truncated: false };
    }

    for (const skill of skills) {
      if (targetSkillId && skill.id !== targetSkillId) continue;
      if (!this.source.listSkillEntries) {
        if (collected.length < maxFiles) {
          collected.push({
            path: `/${skill.id}/SKILL.md`,
            is_dir: false,
            size: Math.max(1, skill.tokensEstimate * 4)
          });
        } else {
          truncated = true;
          break;
        }
        continue;
      }

      await scanQueueFrom(
        [{ dirPath: `/${skill.id}`, depth: 0 }],
        {
          path: `/${skill.id}/SKILL.md`,
          is_dir: false,
          size: Math.max(1, skill.tokensEstimate * 4)
        }
      );
      if (truncated) break;
    }

    return { files: collected, truncated };
  }

  /** 列出技能根目录或某个技能下的文件，越界路径直接拒绝。 */
  async ls(dirPath: string): Promise<LsResult> {
    try {
      if (hasUnsafeVirtualPath(dirPath)) {
        return { error: `Invalid skill path: ${dirPath}` };
      }
      const normalized = normalizePosixPath(dirPath);
      const skills = await this.source.listSkills();

      if (normalized === "/" || normalized === "") {
        const files: FileInfo[] = skills.map((s) => ({
          path: `/${s.id}/`,
          is_dir: true
        }));
        return { files };
      }

      const segments = normalized.split("/").filter(Boolean);
      const skill = skills.find((s) => s.id === segments[0]);
      if (!skill) {
        return { error: `Skill directory not found: ${normalized}` };
      }

      if (this.source.listSkillEntries) {
        const entries = await this.source.listSkillEntries(normalized);
        if (!entries) {
          return { error: `Skill directory not found: ${normalized}` };
        }
        return {
          files: entries.map((e) => ({
            path: e.path,
            is_dir: e.isDir,
            size: e.size,
            modified_at: e.modifiedAt
          }))
        };
      }

      if (segments.length === 1) {
        return {
          files: [
            {
              path: `/${skill.id}/SKILL.md`,
              is_dir: false,
              size: Math.max(1, skill.tokensEstimate * 4)
            }
          ]
        };
      }

      return { files: [] };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async formatSkillFileContent(
    normalizedPath: string,
    rawText: string,
    prefetchedSkills?: readonly SkillSummary[]
  ): Promise<string> {
    const manifestSkillId = extractSkillManifestId(normalizedPath);
    if (!manifestSkillId) {
      return normalizeSkillContent(rawText);
    }
    const skills = prefetchedSkills ?? (await this.source.listSkills().catch(() => []));
    const skill = skills.find((s) => s.id === manifestSkillId);
    return ensureDeepAgentsSkillFrontmatter(rawText, manifestSkillId, skill);
  }

  /** 分页读取技能文件，并先把换行和 BOM 收成稳定文本。 */
  async read(filePath: string, offset = 0, limit = 500): Promise<ReadResult> {
    try {
      if (hasUnsafeVirtualPath(filePath)) {
        return { error: `Invalid skill path: ${filePath}` };
      }
      const normalized = normalizePosixPath(filePath);
      const rawText = await this.source.readSkillFile(normalized);
      if (rawText === null) {
        return { error: `Skill file not found: ${normalized}` };
      }
      const text = await this.formatSkillFileContent(normalized, rawText);
      const allLines = text.split("\n");
      const sliced = allLines.slice(offset, offset + limit);
      return {
        content: sliced.join("\n"),
        mimeType: inferSkillMimeType(normalized),
        startLine: offset + 1,
        endLine: offset + sliced.length
      };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 读取一份完整技能文件；找不到时返回错误而不是空内容。 */
  async readRaw(filePath: string): Promise<ReadRawResult> {
    try {
      if (hasUnsafeVirtualPath(filePath)) {
        return { error: `Invalid skill path: ${filePath}` };
      }
      const normalized = normalizePosixPath(filePath);
      const rawText = await this.source.readSkillFile(normalized);
      if (rawText === null) {
        return { error: `Skill file not found: ${normalized}` };
      }
      const text = await this.formatSkillFileContent(normalized, rawText);
      const now = new Date().toISOString();
      const data: FileData = {
        content: text,
        mimeType: inferSkillMimeType(normalized),
        created_at: now,
        modified_at: now
      };
      return { data };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 批量导出技能文件字节，单个失败不会影响其余文件。 */
  async downloadFiles(paths: string[]): Promise<FileDownloadResponse[]> {
    const needsSkillSummaries = paths.some(
      (rawPath) =>
        !hasUnsafeVirtualPath(rawPath) &&
        extractSkillManifestId(normalizePosixPath(rawPath)) !== null
    );
    const prefetchedSkills = needsSkillSummaries
      ? await this.source.listSkills().catch(() => [])
      : undefined;

    return Promise.all(
      paths.map(async (rawPath): Promise<FileDownloadResponse> => {
        try {
          if (hasUnsafeVirtualPath(rawPath)) {
            return { path: rawPath, content: null, error: "invalid_path" };
          }
          const normalized = normalizePosixPath(rawPath);
          const rawText = await this.source.readSkillFile(normalized);
          if (rawText === null) {
            return { path: rawPath, content: null, error: "file_not_found" };
          }
          const text = await this.formatSkillFileContent(normalized, rawText, prefetchedSkills);
          return {
            path: rawPath,
            content: this.encoder.encode(text),
            error: null
          };
        } catch {
          return { path: rawPath, content: null, error: "invalid_path" };
        }
      })
    );
  }

  /** 技能目录只读，写入请求一律拒绝。 */
  async write(filePath: string): Promise<WriteResult> {
    return {
      error: "Skills directory is read-only",
      path: normalizePosixPath(filePath),
      filesUpdate: null
    };
  }

  /** 技能目录只读，局部编辑请求一律拒绝。 */
  async edit(filePath: string): Promise<EditResult> {
    return {
      error: "Skills directory is read-only",
      path: normalizePosixPath(filePath),
      occurrences: 0,
      filesUpdate: null
    };
  }

  /** 只在技能文件正文里搜索，不把搜索扩大到工作区；行号视图与 `read`/`readRaw` 保持一致。 */
  async grep(
    pattern: string,
    targetPath?: string | null,
    glob?: string | null,
    maxCount?: number | null
  ): Promise<GrepResult> {
    try {
      if (targetPath && hasUnsafeVirtualPath(targetPath)) {
        return { error: `Invalid skill path: ${targetPath}` };
      }
      const skills = await this.source.listSkills();
      const normalizedTarget = targetPath
        ? normalizePosixPath(targetPath).replace(/\/+$/, "") || "/"
        : "/";
      const targetSeg = normalizedTarget.split("/").filter(Boolean)[0];
      if (targetSeg && !skills.some((s) => s.id === targetSeg)) {
        return { matches: [] };
      }

      const regex = compileVirtualGrepRegex(pattern);
      const globRegex = glob ? globToRegExp(glob) : null;
      const matches: GrepMatch[] = [];
      const scan = await this.collectSkillFiles(skills, normalizedTarget);

      for (const file of scan.files) {
        const virtualPath = file.path;
        if (
          normalizedTarget !== "/" &&
          virtualPath !== normalizedTarget &&
          !virtualPath.startsWith(`${normalizedTarget}/`)
        ) {
          continue;
        }
        const rel = normalizedTarget !== "/" ? virtualPath.slice(normalizedTarget.length) : virtualPath;
        if (globRegex && !globRegex.test(virtualPath) && !globRegex.test(rel)) continue;
        const rawContent = await this.source.readSkillFile(virtualPath);
        if (rawContent === null) continue;
        const content = await this.formatSkillFileContent(virtualPath, rawContent, skills);

        const lines = content.split("\n");
        for (let idx = 0; idx < lines.length; idx++) {
          const lineText = lines[idx] ?? "";
          if (regex.test(lineText)) {
            matches.push({
              path: virtualPath,
              line: idx + 1,
              text: lineText
            });
            if (maxCount && matches.length >= maxCount) {
              return { matches, truncated: true };
            }
          }
        }
      }

      return scan.truncated ? { matches, truncated: true } : { matches };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 在虚拟技能树里按 glob 找文件，并附带扫描截断状态。 */
  async globDetailed(pattern: string, targetPath = "/"): Promise<GlobSearchResult> {
    if (hasUnsafeVirtualPath(targetPath)) {
      throw new Error(`Invalid skill path: ${targetPath}`);
    }
    const skills = await this.source.listSkills();
    const normalizedBase = normalizePosixPath(targetPath).replace(/\/+$/, "");
    const baseSeg = normalizedBase.split("/").filter(Boolean)[0];
    if (baseSeg && !skills.some((s) => s.id === baseSeg)) {
      return { entries: [], truncated: false, totalCount: 0 };
    }

    const regex = globToRegExp(pattern);
    const scan = await this.collectSkillFiles(skills, normalizedBase || "/");
    const entries: FileEntryInfo[] = [];

    for (const file of scan.files) {
      const virtualPath = file.path;
      if (
        normalizedBase &&
        !virtualPath.startsWith(`${normalizedBase}/`) &&
        virtualPath !== normalizedBase
      ) {
        continue;
      }
      const rel = normalizedBase ? virtualPath.slice(normalizedBase.length) : virtualPath;
      if (regex.test(virtualPath) || regex.test(rel)) {
        entries.push({
          path: file.path,
          name: file.path.split("/").pop() || file.path,
          isDir: Boolean(file.is_dir),
          size: file.size ?? 0,
          modifiedAt: file.modified_at ?? ""
        });
      }
    }

    return {
      entries,
      truncated: scan.truncated,
      totalCount: entries.length
    };
  }

  /** 在虚拟技能树里按 glob 找文件。 */
  async glob(pattern: string, targetPath = "/"): Promise<GlobResult> {
    try {
      const detailed = await this.globDetailed(pattern, targetPath);
      const files: FileInfo[] = detailed.entries.map((entry) => ({
        path: entry.path,
        is_dir: entry.isDir,
        size: entry.size,
        ...(entry.modifiedAt ? { modified_at: entry.modifiedAt } : {})
      }));
      return detailed.truncated
        ? ({ files, truncated: true } as GlobResult)
        : { files };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
}

/** 托管记忆文件的列举、读取，以及可选的写回能力。 */
export interface MemoriesBackendSource {
  listMemoryFiles: () => Promise<MemoryFileSummary[]>;
  readMemoryFile: (memoryPath: string) => Promise<string | null>;
  writeMemoryFile?: (memoryPath: string, content: string) => Promise<MemoryFileSummary>;
}

const MANAGED_MEMORY_VIRTUAL_PATHS = new Set([
  "/memories/AGENTS.md",
  "/memories/MEMORY.md",
  "/memories/USER_AGENTS.md",
  "/memories/SANDBOX_AGENTS.md"
]);

function toCanonicalMemoryPath(rawPath: string): string {
  const normalized = normalizePosixPath(rawPath);
  if (normalized === "/" || normalized === "") {
    return "/memories/";
  }
  const stripped = normalized.replace(/^\/+/, "");
  return stripped.startsWith("memories/") ? `/${stripped}` : `/memories/${stripped}`;
}

function toRelativeMemoryRoutePath(canonicalVirtualPath: string): string {
  const stripped = canonicalVirtualPath.replace(/^\/+/, "");
  const withoutPrefix = stripped.startsWith("memories/")
    ? stripped.slice("memories/".length)
    : stripped;
  return `/${withoutPrefix}`;
}

/**
 * 虚拟 /memories/ 后端：对宿主的托管记忆文件（AGENTS.md / MEMORY.md / USER_AGENTS.md 等）
 * 结合启用状态直接从环境驱动按需读写，其余自由记忆文件继续委托给持久化 StoreBackend。
 *
 * @author ding.shichen
 */
export class MemoryVirtualBackend implements BackendProtocolV2 {
  private readonly encoder = new TextEncoder();

  constructor(
    private readonly source: MemoriesBackendSource,
    private readonly fallback: BackendProtocolV2
  ) {}

  /** 这份托管记忆当前是否启用；停用后读写都应当看不到它。 */
  private async isEnabledManagedPath(canonicalPath: string): Promise<boolean> {
    const active = await this.source.listMemoryFiles();
    return active.some((item) => item.path === canonicalPath);
  }

  /** 判断路径属于托管记忆，而不是可以交给普通存储的自由记忆。 */
  private async isManagedMemoryRoute(canonicalPath: string): Promise<boolean> {
    if (MANAGED_MEMORY_VIRTUAL_PATHS.has(canonicalPath)) {
      return true;
    }
    const active = await this.source.listMemoryFiles();
    return active.some((item) => item.path === canonicalPath);
  }

  /** 列出记忆目录，托管文件和普通存储里的记忆会合并去重。 */
  async ls(dirPath: string): Promise<LsResult> {
    try {
      const normalized = normalizePosixPath(dirPath);
      const fallbackRes = await this.fallback.ls(normalized);
      if (normalized !== "/" && normalized !== "") {
        return fallbackRes;
      }

      const active = await this.source.listMemoryFiles();
      const managedFiles: FileInfo[] = active.map((m) => ({
        path: toRelativeMemoryRoutePath(m.path),
        is_dir: false,
        size: Math.max(1, m.tokensEstimate * 4),
        modified_at: m.updatedAt
      }));

      const seen = new Set(managedFiles.map((f) => f.path));
      const fallbackFiles = (fallbackRes.files ?? []).filter((f) => !seen.has(f.path));
      return { files: [...managedFiles, ...fallbackFiles] };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 读取记忆正文；托管文件停用时明确报错，其余交给后备存储。 */
  async read(filePath: string, offset = 0, limit = 500): Promise<ReadResult> {
    try {
      const canonical = toCanonicalMemoryPath(filePath);
      if (await this.isManagedMemoryRoute(canonical)) {
        if (!(await this.isEnabledManagedPath(canonical))) {
          return { error: `Memory file is disabled or not found: ${canonical}` };
        }
        const text = await this.source.readMemoryFile(canonical);
        if (text === null) {
          return { error: `Memory file not found: ${canonical}` };
        }
        const allLines = text.split("\n");
        const sliced = allLines.slice(offset, offset + limit);
        return {
          content: sliced.join("\n"),
          mimeType: "text/markdown",
          startLine: offset + 1,
          endLine: offset + sliced.length
        };
      }
      return this.fallback.read(filePath, offset, limit);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 读取完整记忆文件，托管路径和普通记忆走各自的数据源。 */
  async readRaw(filePath: string): Promise<ReadRawResult> {
    try {
      const canonical = toCanonicalMemoryPath(filePath);
      if (await this.isManagedMemoryRoute(canonical)) {
        if (!(await this.isEnabledManagedPath(canonical))) {
          return { error: `Memory file is disabled or not found: ${canonical}` };
        }
        const text = await this.source.readMemoryFile(canonical);
        if (text === null) {
          return { error: `Memory file not found: ${canonical}` };
        }
        const now = new Date().toISOString();
        return {
          data: {
            content: text,
            mimeType: "text/markdown",
            created_at: now,
            modified_at: now
          }
        };
      }
      return this.fallback.readRaw(filePath);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 批量导出记忆文件，停用或缺失的条目单独返回失败。 */
  async downloadFiles(paths: string[]): Promise<FileDownloadResponse[]> {
    return Promise.all(
      paths.map(async (rawPath): Promise<FileDownloadResponse> => {
        try {
          const canonical = toCanonicalMemoryPath(rawPath);
          if (await this.isManagedMemoryRoute(canonical)) {
            if (!(await this.isEnabledManagedPath(canonical))) {
              return { path: rawPath, content: null, error: "file_not_found" };
            }
            const text = await this.source.readMemoryFile(canonical);
            if (text === null) {
              return { path: rawPath, content: null, error: "file_not_found" };
            }
            return {
              path: rawPath,
              content: this.encoder.encode(text),
              error: null
            };
          }
          if (this.fallback.downloadFiles) {
            const [res] = await this.fallback.downloadFiles([rawPath]);
            return res ?? { path: rawPath, content: null, error: "file_not_found" };
          }
          const raw = await this.fallback.readRaw(rawPath);
          if (raw.error || !raw.data) {
            return { path: rawPath, content: null, error: "file_not_found" };
          }
          const contentStr = Array.isArray(raw.data.content)
            ? raw.data.content.join("\n")
            : String(raw.data.content);
          return { path: rawPath, content: this.encoder.encode(contentStr), error: null };
        } catch {
          return { path: rawPath, content: null, error: "invalid_path" };
        }
      })
    );
  }

  /** 写回记忆；托管文件没有写能力时拒绝，不悄悄落到后备存储。 */
  async write(filePath: string, content: string): Promise<WriteResult> {
    const canonical = toCanonicalMemoryPath(filePath);
    if (await this.isManagedMemoryRoute(canonical)) {
      if (!this.source.writeMemoryFile) {
        return {
          error: "Writing managed memory file is not supported",
          path: normalizePosixPath(filePath),
          filesUpdate: null
        };
      }
      await this.source.writeMemoryFile(canonical, content);
      return { path: normalizePosixPath(filePath), filesUpdate: null };
    }
    return this.fallback.write(filePath, content);
  }

  /** 局部修改记忆，托管文件仍要求片段唯一，避免误改多处。 */
  async edit(
    filePath: string,
    oldString: string,
    newString: string,
    replaceAll = false
  ): Promise<EditResult> {
    const canonical = toCanonicalMemoryPath(filePath);
    if (await this.isManagedMemoryRoute(canonical)) {
      if (!(await this.isEnabledManagedPath(canonical)) || !this.source.writeMemoryFile) {
        return {
          error: `Memory file is disabled or read-only: ${canonical}`,
          path: normalizePosixPath(filePath),
          occurrences: 0,
          filesUpdate: null
        };
      }
      const existing = await this.source.readMemoryFile(canonical);
      if (existing === null) {
        return {
          error: `Error: Memory file not found: ${canonical}`,
          path: normalizePosixPath(filePath),
          occurrences: 0,
          filesUpdate: null
        };
      }
      if (oldString === "" && existing !== "") {
        return {
          error: `Error: old_string cannot be empty when '${canonical}' already has content.`,
          path: normalizePosixPath(filePath),
          occurrences: 0,
          filesUpdate: null
        };
      }
      const parts = existing.split(oldString);
      const occurrences = existing === "" && oldString === "" ? 0 : parts.length - 1;
      if (occurrences === 0 && !(existing === "" && oldString === "")) {
        return {
          error: `Error: String not found in '${canonical}'. Please call read_file to inspect exact text before editing.`,
          path: normalizePosixPath(filePath),
          occurrences: 0,
          filesUpdate: null
        };
      }
      if (occurrences > 1 && !replaceAll) {
        return {
          error: `Error: String has multiple occurrences (appears ${occurrences} times) in '${canonical}'. Use replace_all=true or include more context.`,
          path: normalizePosixPath(filePath),
          occurrences: 0,
          filesUpdate: null
        };
      }
      const updated = existing === "" && oldString === "" ? newString : parts.join(newString);
      await this.source.writeMemoryFile(canonical, updated);
      return { path: normalizePosixPath(filePath), occurrences, filesUpdate: null };
    }
    return this.fallback.edit(filePath, oldString, newString, replaceAll);
  }

  /** 同时搜索托管记忆和后备存储，并在达到数量上限时截断。 */
  async grep(
    pattern: string,
    targetPath?: string | null,
    glob?: string | null,
    maxCount?: number | null
  ): Promise<GrepResult> {
    try {
      const matches: GrepMatch[] = [];
      const active = await this.source.listMemoryFiles();
      const regex = compileVirtualGrepRegex(pattern);
      const globRegex = glob ? globToRegExp(glob) : null;
      const targetNorm = targetPath ? normalizePosixPath(targetPath) : "/";

      for (const item of active) {
        const rel = toRelativeMemoryRoutePath(item.path);
        if (targetNorm !== "/" && rel !== targetNorm) continue;
        if (globRegex && !globRegex.test(rel)) continue;
        const body = await this.source.readMemoryFile(item.path);
        if (!body) continue;
        const lines = body.split("\n");
        for (let i = 0; i < lines.length; i++) {
          const text = lines[i] ?? "";
          if (regex.test(text)) {
            matches.push({ path: rel, line: i + 1, text });
            if (maxCount && matches.length >= maxCount) {
              return { matches, truncated: true };
            }
          }
        }
      }

      const fallbackRes = await this.fallback.grep(pattern, targetPath, glob, maxCount);
      if (fallbackRes.error) {
        return { error: fallbackRes.error };
      }
      const merged = [...matches, ...(fallbackRes.matches ?? [])];
      if (maxCount && merged.length > maxCount) {
        return { matches: merged.slice(0, maxCount), truncated: true };
      }
      return { matches: merged };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 在两类记忆里按 glob 查找，同路径只保留一份。 */
  async glob(pattern: string, targetPath = "/"): Promise<GlobResult> {
    const active = await this.source.listMemoryFiles();
    const regex = globToRegExp(pattern);
    const baseNorm = normalizePosixPath(targetPath).replace(/\/+$/, "");
    const files: FileInfo[] = [];
    for (const item of active) {
      const rel = toRelativeMemoryRoutePath(item.path);
      if (baseNorm && rel !== baseNorm && !rel.startsWith(`${baseNorm}/`)) continue;
      if (regex.test(rel) || regex.test(rel.replace(/^\/+/, ""))) {
        files.push({
          path: rel,
          is_dir: false,
          size: Math.max(1, item.tokensEstimate * 4),
          modified_at: item.updatedAt
        });
      }
    }
    const fallbackRes = await this.fallback.glob(pattern, targetPath);
    const seen = new Set(files.map((f) => f.path));
    return {
      files: [...files, ...(fallbackRes.files ?? []).filter((f) => !seen.has(f.path))]
    };
  }
}

function toRelativePlanRoutePath(rawPath: string): string {
  const normalized = normalizePosixPath(rawPath);
  if (normalized === "/" || normalized === "" || normalized === "/plans") {
    return "/";
  }
  const stripped = normalized.replace(/^\/+/, "");
  const withoutPrefix = stripped.startsWith("plans/")
    ? stripped.slice("plans/".length)
    : stripped;
  const clean = withoutPrefix.replace(/^\/+/, "");
  return clean ? `/${clean}` : "/";
}

/**
 * 纯内存测试或无持久化目录驱动使用的会话级 Plan 文件系统实现，
 * 将 `/plans/**` 隔离在当前会话专属的内存 Map 中，避免写入用户工作区。
 *
 * @author ding.shichen
 */
export class InMemoryPlanFileSystemDriver implements IFileSystemDriver {
  readonly id = "mem-plan-fs";

  constructor(private readonly files: Map<string, string>) {}

  getRootPath(): string {
    return "/plans";
  }

  async setRootPath(): Promise<void> {}

  withRootPath(): IFileSystemDriver {
    return new InMemoryPlanFileSystemDriver(this.files);
  }

  private normalizePath(rawPath: string): string {
    const normalized = normalizePosixPath(rawPath);
    if (escapesRootViaDotDot(normalized)) {
      throw new Error(`Path traversal denied outside plan directory: ${rawPath}`);
    }
    return normalized;
  }

  async lsInfo(dirPath: string): Promise<FileEntryInfo[]> {
    const base = this.normalizePath(dirPath || "/");
    const basePrefix = base === "/" ? "/" : `${base.replace(/\/+$/, "")}/`;
    const dirs = new Set<string>();
    const entries: FileEntryInfo[] = [];

    for (const [filePath, body] of this.files.entries()) {
      if (!filePath.startsWith(basePrefix)) continue;
      const rest = filePath.slice(basePrefix.length);
      if (!rest) continue;
      const slashIdx = rest.indexOf("/");
      if (slashIdx === -1) {
        entries.push({
          path: filePath,
          name: rest,
          isDir: false,
          size: Buffer.byteLength(body, "utf8")
        });
      } else {
        const dirName = rest.slice(0, slashIdx);
        const dirFullPath = `${basePrefix}${dirName}/`;
        if (!dirs.has(dirFullPath)) {
          dirs.add(dirFullPath);
          entries.push({
            path: dirFullPath,
            name: dirName,
            isDir: true,
            size: 0
          });
        }
      }
    }
    return entries;
  }

  async read(filePath: string, offset = 0, limit = 500): Promise<string> {
    const norm = this.normalizePath(filePath);
    const content = this.files.get(norm);
    if (content === undefined) {
      throw new Error(`File '${norm}' not found`);
    }
    return content.split("\n").slice(offset, offset + limit).join("\n");
  }

  async readRaw(
    filePath: string
  ): Promise<{ content: string[]; createdAt: string; modifiedAt: string }> {
    const norm = this.normalizePath(filePath);
    const content = this.files.get(norm);
    if (content === undefined) {
      throw new Error(`File '${norm}' not found`);
    }
    const now = new Date().toISOString();
    return { content: content.split("\n"), createdAt: now, modifiedAt: now };
  }

  async write(filePath: string, content: string) {
    try {
      const norm = this.normalizePath(filePath);
      this.files.set(norm, content);
      return { path: norm };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async edit(filePath: string, oldString: string, newString: string, replaceAll = false) {
    try {
      const norm = this.normalizePath(filePath);
      const prev = this.files.get(norm);
      if (prev === undefined) {
        return { error: `Error: File '${norm}' not found` };
      }
      if (oldString === "" && prev !== "") {
        return { error: `Error: old_string cannot be empty when '${norm}' already has content.` };
      }
      const parts = prev.split(oldString);
      const occurrences = prev === "" && oldString === "" ? 0 : parts.length - 1;
      if (occurrences === 0 && !(prev === "" && oldString === "")) {
        return { error: `Error: String not found in '${norm}'.` };
      }
      if (occurrences > 1 && !replaceAll) {
        return {
          error: `Error: String has multiple occurrences (appears ${occurrences} times) in '${norm}'.`
        };
      }
      const updated = prev === "" && oldString === "" ? newString : parts.join(newString);
      this.files.set(norm, updated);
      return { path: norm, occurrences };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async globInfo(pattern: string, dirPath = "/"): Promise<FileEntryInfo[]> {
    const base = this.normalizePath(dirPath || "/").replace(/\/+$/, "");
    const regex = globToRegExp(pattern);
    const out: FileEntryInfo[] = [];
    for (const [filePath, body] of this.files.entries()) {
      if (base && filePath !== base && !filePath.startsWith(`${base}/`)) continue;
      if (regex.test(filePath) || regex.test(filePath.replace(/^\/+/, ""))) {
        out.push({
          path: filePath,
          name: filePath.split("/").pop() ?? filePath,
          isDir: false,
          size: Buffer.byteLength(body, "utf8")
        });
      }
    }
    return out;
  }

  async grepRaw(pattern: string, dirPath = "/", glob?: string): Promise<GrepMatch[]> {
    const base = this.normalizePath(dirPath || "/").replace(/\/+$/, "");
    const regex = compileVirtualGrepRegex(pattern);
    const globRegex = glob ? globToRegExp(glob) : null;
    const matches: GrepMatch[] = [];
    for (const [filePath, body] of this.files.entries()) {
      if (base && filePath !== base && !filePath.startsWith(`${base}/`)) continue;
      if (globRegex && !globRegex.test(filePath) && !globRegex.test(filePath.replace(/^\/+/, ""))) {
        continue;
      }
      const lines = body.split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        const text = lines[i] ?? "";
        if (regex.test(text)) {
          matches.push({ path: filePath, line: i + 1, text });
        }
      }
    }
    return matches;
  }

  async exists(filePath: string): Promise<boolean> {
    try {
      return this.files.has(this.normalizePath(filePath));
    } catch {
      return false;
    }
  }

  async delete(filePath: string) {
    try {
      const norm = this.normalizePath(filePath);
      this.files.delete(norm);
      return { path: norm };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async tree() {
    return Array.from(this.files.keys()).map((p) => ({
      name: p.split("/").pop() ?? p,
      path: p,
      kind: "file" as const
    }));
  }
}

/**
 * 虚拟 `/plans/` 后端：将模型在规划与执行阶段对 `/plans/**` 的读写、列举与搜索透明映射到
 * 会话专属的外部计划存储目录（本地 `~/.tracking-harness/plans/<sessionId>/` 或沙箱 `/data/plans/<sessionId>/`），
 * 避免在用户当前工作区根目录创建 `plans/` 文件。
 *
 * @author ding.shichen
 */
export class PlanVirtualBackend implements BackendProtocolV2 {
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();

  constructor(private readonly fsDriver: IFileSystemDriver) {}

  async ls(dirPath: string): Promise<LsResult> {
    try {
      const rel = toRelativePlanRoutePath(dirPath);
      const entries = await this.fsDriver.lsInfo(rel);
      const files: FileInfo[] = entries.map((entry) => ({
        path: normalizePosixPath(entry.path),
        is_dir: entry.isDir,
        size: entry.size,
        modified_at: entry.modifiedAt
      }));
      return { files };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async read(filePath: string, offset = 0, limit = 500): Promise<ReadResult> {
    try {
      const rel = toRelativePlanRoutePath(filePath);
      const text = await this.fsDriver.read(rel, offset, limit);
      const lines = text ? text.split("\n") : [];
      return {
        content: text,
        mimeType: inferWorkspaceReadMimeType(rel),
        startLine: offset + 1,
        endLine: offset + lines.length
      };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async readRaw(filePath: string): Promise<ReadRawResult> {
    try {
      const rel = toRelativePlanRoutePath(filePath);
      const raw = await this.fsDriver.readRaw(rel);
      return {
        data: {
          content: raw.content.join("\n"),
          mimeType: inferWorkspaceReadMimeType(rel),
          created_at: raw.createdAt,
          modified_at: raw.modifiedAt
        }
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT" || /ENOENT|not found/i.test(msg)) {
        return { error: `Error: File '${toRelativePlanRoutePath(filePath)}' not found` };
      }
      return { error: msg };
    }
  }

  async write(filePath: string, content: string): Promise<WriteResult> {
    const rel = toRelativePlanRoutePath(filePath);
    const res = await this.fsDriver.write(rel, content);
    if (res.error) {
      return { error: res.error, path: rel, filesUpdate: null };
    }
    return { path: res.path ?? rel, filesUpdate: null };
  }

  async edit(
    filePath: string,
    oldString: string,
    newString: string,
    replaceAll = false
  ): Promise<EditResult> {
    const rel = toRelativePlanRoutePath(filePath);
    const res = await this.fsDriver.edit(rel, oldString, newString, replaceAll);
    if (res.error) {
      return { error: res.error, path: rel, occurrences: 0, filesUpdate: null };
    }
    return { path: res.path ?? rel, occurrences: res.occurrences ?? 1, filesUpdate: null };
  }

  async grep(
    pattern: string,
    targetPath?: string | null,
    glob?: string | null,
    maxCount?: number | null
  ): Promise<GrepResult> {
    try {
      const rel = targetPath ? toRelativePlanRoutePath(targetPath) : "/";
      if (this.fsDriver.grepDetailed) {
        const detailed = await this.fsDriver.grepDetailed(
          pattern,
          rel,
          glob ?? undefined,
          maxCount ? { maxMatches: maxCount } : undefined
        );
        if (detailed.error) {
          return { error: detailed.error };
        }
        return {
          matches: detailed.matches.map((m) => ({
            path: normalizePosixPath(m.path),
            line: m.line,
            text: m.text
          })),
          ...(detailed.truncated ? { truncated: true } : {})
        };
      }
      const matches = await this.fsDriver.grepRaw(pattern, rel, glob ?? undefined);
      if (typeof matches === "string") {
        return { error: matches };
      }
      const sliced = maxCount && matches.length > maxCount ? matches.slice(0, maxCount) : matches;
      return {
        matches: sliced.map((m) => ({
          path: normalizePosixPath(m.path),
          line: m.line,
          text: m.text
        })),
        ...(maxCount && matches.length > maxCount ? { truncated: true } : {})
      };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async glob(pattern: string, targetPath = "/"): Promise<GlobResult> {
    try {
      const rel = toRelativePlanRoutePath(targetPath);
      const entries = await this.fsDriver.globInfo(pattern, rel);
      return {
        files: entries.map((entry) => ({
          path: normalizePosixPath(entry.path),
          is_dir: entry.isDir,
          size: entry.size,
          modified_at: entry.modifiedAt
        }))
      };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async downloadFiles(paths: string[]): Promise<FileDownloadResponse[]> {
    return Promise.all(
      paths.map(async (rawPath): Promise<FileDownloadResponse> => {
        try {
          const raw = await this.readRaw(rawPath);
          if (raw.error || !raw.data) {
            return { path: rawPath, content: null, error: "file_not_found" };
          }
          const contentStr = Array.isArray(raw.data.content)
            ? raw.data.content.join("\n")
            : String(raw.data.content);
          return { path: rawPath, content: this.encoder.encode(contentStr), error: null };
        } catch {
          return { path: rawPath, content: null, error: "invalid_path" };
        }
      })
    );
  }

  async uploadFiles(files: Array<[string, Uint8Array]>): Promise<FileUploadResponse[]> {
    return Promise.all(
      files.map(async ([rawPath, bytes]): Promise<FileUploadResponse> => {
        try {
          const res = await this.write(rawPath, this.decoder.decode(bytes));
          if (res.error) {
            return { path: rawPath, error: "permission_denied" };
          }
          return { path: rawPath, error: null };
        } catch {
          return { path: rawPath, error: "invalid_path" };
        }
      })
    );
  }
}

const DRIVER_SANDBOX_BACKEND_MAP = new WeakMap<object, DriverSandboxBackend>();

/**
 * 关联经过 `CompositeBackend` 适配包装后的对象与底层 `DriverSandboxBackend` 实例，
 * 使增强文件系统中间件可穿透适配器访问 `normalizePath`、`readWindow`、`readBinaryBytes` 与 `globDetailed`。
 *
 * @author ding.shichen
 */
export function resolveDriverSandboxBackend(backend: unknown): DriverSandboxBackend | null {
  if (backend instanceof DriverSandboxBackend) {
    return backend;
  }
  if (typeof backend === "object" && backend !== null) {
    return DRIVER_SANDBOX_BACKEND_MAP.get(backend) ?? null;
  }
  return null;
}

/**
 * 构建组合式 Deep Agents backend：
 * - default：DriverSandboxBackend（工作区文件系统 + shell 执行）
 * - /memories/：托管记忆文件与持久化 LangGraph StoreBackend（跨线程记忆和 AGENTS.md）
 * - /scratch/：线程级临时 StateBackend
 * - /skills/：聚合发现的只读虚拟技能目录（可选）
 * - /plans/：隔离于工作区外的会话级计划方案目录（可选，默认落在 `~/.tracking-harness/plans/<sessionId>/` 或 `/data/plans/<sessionId>/`）
 */
export function createHarnessCompositeBackend(
  fsDriver: IFileSystemDriver,
  shellDriver: IShellDriver,
  store?: BaseStore,
  skillsSource?: SkillsBackendSource,
  memoriesSource?: MemoriesBackendSource,
  options?: DriverSandboxBackendOptions,
  plansBackend?: BackendProtocolV2
): CompositeBackend {
  const workspaceBackend = new DriverSandboxBackend(fsDriver, shellDriver, options);
  const storeBackend = store
    ? new StoreBackend({
        store,
        namespace: ["tracking_harness", "memories"]
      })
    : new StateBackend();

  const memoriesRouteBackend: BackendProtocolV2 = memoriesSource
    ? new MemoryVirtualBackend(memoriesSource, storeBackend)
    : storeBackend;

  const routes: Record<string, BackendProtocolV2> = {
    "/memories/": memoriesRouteBackend,
    "/scratch/": new StateBackend()
  };

  if (skillsSource) {
    routes["/skills/"] = new SkillVirtualBackend(skillsSource);
  }

  if (plansBackend) {
    routes["/plans/"] = plansBackend;
  }

  const composite = new CompositeBackend(workspaceBackend, routes);
  const [adaptedDefault] = composite.resolveBackendForPath("/");
  if (typeof adaptedDefault === "object" && adaptedDefault !== null) {
    DRIVER_SANDBOX_BACKEND_MAP.set(adaptedDefault, workspaceBackend);
  }
  DRIVER_SANDBOX_BACKEND_MAP.set(composite, workspaceBackend);
  return composite;
}
