/**
 * 会话级 Plan 方案文件磁盘存储：
 * 1) 独立于用户工作区外，按会话隔离存放于 `<dataDir>/plans/<sessionId>/`（本地默认 `~/.tracking-harness/plans/<sessionId>/`，Docker 沙箱落在 `/data/plans/<sessionId>/`）；
 * 2) 惰性建目录：仅在真正写入 Plan 文件时创建 `<dataDir>/plans/<sessionId>/`，普通会话不产生空目录；
 * 3) 安全防线：严格校验 `sessionId`、禁止 `plans` 或 `<sessionId>` 为符号链接及任何指向外部的符号链接逃逸；
 * 4) 脱敏展示路径：自动格式化为 `~/.tracking-harness/plans/<sessionId>/<file>`、`/data/plans/<sessionId>/<file>` 或 `.tracking-harness/plans/<sessionId>/<file>`。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import path from "node:path";
import type {
  EditFileResult,
  FileEntryInfo,
  GlobSearchOptions,
  GlobSearchResult,
  GrepMatch,
  GrepSearchOptions,
  GrepSearchResult,
  IFileSystemDriver,
  PrepareTextFileMutation,
  ReadTextWindowOptions,
  ReadTextWindowResult,
  SessionPlanStorageHandle,
  WorkspacePathSearchOptions,
  WorkspacePathSearchResult,
  WorkspaceTreeNode,
  WriteFileResult
} from "@tracking-harness/protocol";
import { LocalFileSystemDriver } from "./fs-driver.js";
import { isPathSameOrInside } from "./storage-stats.js";

const VALID_PLAN_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * 校验并规范化用于构建 Plan 子目录的 `sessionId`，阻断目录穿越或特殊文件名攻击。
 * @author ding.shichen
 */
export function validatePlanSessionId(sessionId: string): string {
  const trimmed = String(sessionId ?? "").trim();
  if (
    !trimmed ||
    !VALID_PLAN_SESSION_ID_RE.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\")
  ) {
    throw new Error(`Invalid sessionId for plan storage: ${sessionId}`);
  }
  return trimmed;
}

/**
 * 将模型或调用方传入的虚拟计划路径（如 `/plans/auth.md` 或 `auth.md`）剥离为相对会话 Plan 根目录的 POSIX 路径。
 * 若包含非法字符或 `..` 穿越则返回 `null`。
 * @author ding.shichen
 */
export function normalizeRelativePlanFilePath(rawPath: string): string | null {
  const raw = String(rawPath ?? "").trim();
  if (!raw || raw.includes("\0")) return null;
  const cleaned = raw.replaceAll("\\", "/").replace(/\/+/g, "/").replace(/^\/+/, "");
  if (!cleaned) return null;
  const stripped =
    cleaned === "plans"
      ? ""
      : cleaned.startsWith("plans/")
        ? cleaned.slice("plans/".length)
        : cleaned;
  const trimmed = stripped.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!trimmed) return null;
  const segments = trimmed.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    return null;
  }
  return segments.join("/");
}

/**
 * 格式化面向 UI（如计划审批卡）展示的脱敏 Plan 存储路径。
 * - 位于工作区内部（如 `local-process` 沙箱私有数据目录）→ 相对工作区路径（`.tracking-harness/plans/<sessionId>/...`）
 * - 位于用户家目录内部（本地默认 `~/.tracking-harness`）→ `~/.tracking-harness/plans/<sessionId>/...`
 * - 其余路径（如 Docker 持久卷 `/data`）→ `/data/plans/<sessionId>/...`
 *
 * @author ding.shichen
 */
export function formatSessionPlanDisplayPath(options: {
  dataDir: string;
  sessionId: string;
  virtualPlanPath: string;
  homeDir?: string;
  workspaceRoot?: string;
}): string {
  const safeSessionId = validatePlanSessionId(options.sessionId);
  const rel = normalizeRelativePlanFilePath(options.virtualPlanPath);
  if (!rel) {
    const fallback = options.virtualPlanPath.trim().replaceAll("\\", "/");
    return fallback.startsWith("/") ? fallback : `/${fallback}`;
  }

  const resolvedDataDir = path.resolve(options.dataDir);
  const absPlanPath = path.resolve(resolvedDataDir, "plans", safeSessionId, ...rel.split("/"));

  if (options.workspaceRoot) {
    const resolvedWs = path.resolve(options.workspaceRoot);
    if (isPathSameOrInside(resolvedWs, absPlanPath)) {
      const wsRel = path.relative(resolvedWs, absPlanPath).replaceAll("\\", "/");
      if (wsRel) return wsRel;
    }
  }

  if (options.homeDir) {
    const resolvedHome = path.resolve(options.homeDir);
    if (isPathSameOrInside(resolvedHome, absPlanPath)) {
      const homeRel = path.relative(resolvedHome, absPlanPath).replaceAll("\\", "/");
      if (homeRel) return `~/${homeRel}`;
    }
  }

  return absPlanPath.replaceAll("\\", "/");
}

async function assertSafePlanHierarchy(
  dataDir: string,
  sessionId: string,
  options: { createIfMissing: boolean }
): Promise<{ plansRoot: string; sessionDir: string; sessionDirExists: boolean }> {
  const safeSessionId = validatePlanSessionId(sessionId);
  const resolvedDataDir = path.resolve(dataDir);
  const plansRoot = path.join(resolvedDataDir, "plans");
  const sessionDir = path.join(plansRoot, safeSessionId);

  if (options.createIfMissing) {
    await fs.mkdir(resolvedDataDir, { recursive: true });
  }

  const dataLstat = await fs.lstat(resolvedDataDir).catch(() => null);
  if (!dataLstat) {
    return { plansRoot, sessionDir, sessionDirExists: false };
  }
  const realDataDir = await fs.realpath(resolvedDataDir);

  const plansLstat = await fs.lstat(plansRoot).catch(() => null);
  if (plansLstat) {
    if (plansLstat.isSymbolicLink()) {
      throw new Error("Plan storage root cannot be a symbolic link (symlink escape denied).");
    }
    if (!plansLstat.isDirectory()) {
      throw new Error("Plan storage root is not a directory.");
    }
    const realPlansRoot = await fs.realpath(plansRoot);
    if (!isPathSameOrInside(realDataDir, realPlansRoot)) {
      throw new Error("Plan storage root escaped data directory (symlink escape denied).");
    }
  } else if (options.createIfMissing) {
    await fs.mkdir(plansRoot, { recursive: true });
  } else {
    return { plansRoot, sessionDir, sessionDirExists: false };
  }

  const sessionLstat = await fs.lstat(sessionDir).catch(() => null);
  if (sessionLstat) {
    if (sessionLstat.isSymbolicLink()) {
      throw new Error("Session plan directory cannot be a symbolic link (symlink escape denied).");
    }
    if (!sessionLstat.isDirectory()) {
      throw new Error("Session plan path is not a directory.");
    }
    const realSessionDir = await fs.realpath(sessionDir);
    const realPlansRoot = await fs.realpath(plansRoot);
    if (!isPathSameOrInside(realPlansRoot, realSessionDir)) {
      throw new Error("Session plan directory escaped plans root (symlink escape denied).");
    }
    return { plansRoot, sessionDir, sessionDirExists: true };
  }

  if (options.createIfMissing) {
    await fs.mkdir(sessionDir, { recursive: true });
    return { plansRoot, sessionDir, sessionDirExists: true };
  }

  return { plansRoot, sessionDir, sessionDirExists: false };
}

/**
 * 面向单个会话的惰性磁盘 Plan 文件系统驱动：
 * - 未发生写入前不创建磁盘目录，只读列举与搜索安全返回空集；
 * - 写入时按需创建 `<dataDir>/plans/<sessionId>/`，并委托 `LocalFileSystemDriver` 实施全链路符号链接与 UTF-8 护栏。
 *
 * @author ding.shichen
 */
export class LazySessionPlanFileSystemDriver implements IFileSystemDriver {
  readonly id = "session-plan-fs";
  private readonly dataDir: string;
  private readonly sessionId: string;
  private readonly sessionDir: string;
  private readonly delegate: LocalFileSystemDriver;

  constructor(dataDir: string, sessionId: string) {
    this.dataDir = path.resolve(dataDir);
    this.sessionId = validatePlanSessionId(sessionId);
    this.sessionDir = path.join(this.dataDir, "plans", this.sessionId);
    this.delegate = new LocalFileSystemDriver(this.sessionDir);
  }

  getRootPath(): string {
    return this.sessionDir;
  }

  async setRootPath(): Promise<void> {
    throw new Error("Session plan storage root path is fixed and cannot be changed.");
  }

  withRootPath(): IFileSystemDriver {
    return new LazySessionPlanFileSystemDriver(this.dataDir, this.sessionId);
  }

  private async ensureReadable(): Promise<boolean> {
    const check = await assertSafePlanHierarchy(this.dataDir, this.sessionId, {
      createIfMissing: false
    });
    return check.sessionDirExists;
  }

  private async ensureWritable(): Promise<void> {
    await assertSafePlanHierarchy(this.dataDir, this.sessionId, {
      createIfMissing: true
    });
  }

  async lsInfo(dirPath: string): Promise<FileEntryInfo[]> {
    if (!(await this.ensureReadable())) {
      return [];
    }
    try {
      return await this.delegate.lsInfo(dirPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return [];
      }
      throw err;
    }
  }

  async read(filePath: string, offset = 0, limit = 500): Promise<string> {
    if (!(await this.ensureReadable())) {
      throw new Error(`File '${filePath}' not found`);
    }
    return this.delegate.read(filePath, offset, limit);
  }

  async readWindow(
    filePath: string,
    options?: ReadTextWindowOptions
  ): Promise<ReadTextWindowResult> {
    if (!(await this.ensureReadable())) {
      throw new Error(`File '${filePath}' not found`);
    }
    return this.delegate.readWindow(filePath, options);
  }

  async readRaw(
    filePath: string
  ): Promise<{ content: string[]; createdAt: string; modifiedAt: string }> {
    if (!(await this.ensureReadable())) {
      throw new Error(`File '${filePath}' not found`);
    }
    return this.delegate.readRaw(filePath);
  }

  async readBinary(filePath: string): Promise<Uint8Array> {
    if (!(await this.ensureReadable())) {
      throw new Error(`File '${filePath}' not found`);
    }
    return this.delegate.readBinary(filePath);
  }

  async write(filePath: string, content: string): Promise<WriteFileResult> {
    try {
      await this.ensureWritable();
      return await this.delegate.write(filePath, content);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async writeBinary(filePath: string, content: Uint8Array): Promise<WriteFileResult> {
    try {
      await this.ensureWritable();
      return await this.delegate.writeBinary(filePath, content);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async mutateText(filePath: string, prepare: PrepareTextFileMutation): Promise<WriteFileResult> {
    try {
      await this.ensureWritable();
      return await this.delegate.mutateText(filePath, prepare);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async edit(
    filePath: string,
    oldString: string,
    newString: string,
    replaceAll = false
  ): Promise<EditFileResult> {
    try {
      if (!(await this.ensureReadable())) {
        return { error: `Error: File '${filePath}' not found` };
      }
      return await this.delegate.edit(filePath, oldString, newString, replaceAll);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async globInfo(pattern: string, dirPath = "/"): Promise<FileEntryInfo[]> {
    if (!(await this.ensureReadable())) {
      return [];
    }
    return this.delegate.globInfo(pattern, dirPath);
  }

  async globDetailed(
    pattern: string,
    dirPath = "/",
    options?: GlobSearchOptions
  ): Promise<GlobSearchResult> {
    if (!(await this.ensureReadable())) {
      return { entries: [], truncated: false, totalCount: 0 };
    }
    return this.delegate.globDetailed(pattern, dirPath, options);
  }

  async grepRaw(pattern: string, dirPath = "/", glob?: string): Promise<GrepMatch[] | string> {
    if (!(await this.ensureReadable())) {
      return [];
    }
    return this.delegate.grepRaw(pattern, dirPath, glob);
  }

  async grepDetailed(
    pattern: string,
    dirPath = "/",
    glob?: string,
    options?: GrepSearchOptions
  ): Promise<GrepSearchResult> {
    if (!(await this.ensureReadable())) {
      return { matches: [], truncated: false };
    }
    return this.delegate.grepDetailed(pattern, dirPath, glob, options);
  }

  async exists(filePath: string): Promise<boolean> {
    if (!(await this.ensureReadable())) {
      return false;
    }
    return this.delegate.exists(filePath);
  }

  async delete(filePath: string): Promise<WriteFileResult> {
    if (!(await this.ensureReadable())) {
      return { path: filePath };
    }
    return this.delegate.delete(filePath);
  }

  async tree(dirPath = "/", maxDepth = 4): Promise<WorkspaceTreeNode[]> {
    if (!(await this.ensureReadable())) {
      return [];
    }
    return this.delegate.tree(dirPath, maxDepth);
  }

  async searchPaths(
    query: string,
    options?: WorkspacePathSearchOptions
  ): Promise<WorkspacePathSearchResult> {
    if (!(await this.ensureReadable())) {
      return { paths: [], truncated: false };
    }
    return this.delegate.searchPaths(query, options);
  }
}

/**
 * 构建指定会话的磁盘 Plan 存储句柄。
 * @author ding.shichen
 */
export function createDiskSessionPlanStorage(options: {
  dataDir: string;
  sessionId: string;
  homeDir?: string;
  workspaceRoot?: string;
}): SessionPlanStorageHandle {
  const safeSessionId = validatePlanSessionId(options.sessionId);
  const resolvedDataDir = path.resolve(options.dataDir);
  const planFs = new LazySessionPlanFileSystemDriver(resolvedDataDir, safeSessionId);
  return {
    fs: planFs,
    formatDisplayPath: (virtualPlanPath: string) =>
      formatSessionPlanDisplayPath({
        dataDir: resolvedDataDir,
        sessionId: safeSessionId,
        virtualPlanPath,
        homeDir: options.homeDir,
        workspaceRoot: options.workspaceRoot
      })
  };
}

/**
 * 安全删除指定会话在磁盘上的 Plan 目录（`<dataDir>/plans/<sessionId>`），拒绝删除符号链接或越界目录。
 * @author ding.shichen
 */
export async function deleteDiskSessionPlans(dataDir: string, sessionId: string): Promise<boolean> {
  let safeSessionId: string;
  try {
    safeSessionId = validatePlanSessionId(sessionId);
  } catch {
    return false;
  }
  const check = await assertSafePlanHierarchy(dataDir, safeSessionId, {
    createIfMissing: false
  });
  if (!check.sessionDirExists) {
    return false;
  }
  await fs.rm(check.sessionDir, { recursive: true, force: true });
  return true;
}
