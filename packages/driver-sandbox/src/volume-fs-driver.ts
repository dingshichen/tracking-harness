import fs from "node:fs/promises";
import path from "node:path";
import {
  editTextFileStrict,
  isRealPathInsideWorkspace,
  mutateTextFile,
  queueFileWrite,
  readTextFileWindow,
  resolveRealSafeWorkspacePath,
  resolveSafeWorkspacePath,
  runRipgrepGlob,
  runRipgrepSearch,
  searchWorkspacePaths,
  validateSafeUtf8Text
} from "@tracking-harness/driver-local";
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
  WorkspacePathSearchOptions,
  WorkspacePathSearchResult,
  WorkspaceTreeNode,
  WriteFileResult
} from "@tracking-harness/protocol";

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", ".vite"]);
const INTERNAL_SQLITE_FILE_RE = /^harness\.db(?:-(?:wal|shm|journal))?$/i;

export class SandboxVolumeFsDriver implements IFileSystemDriver {
  readonly id = "sandbox-volume-fs";
  private readonly allowedBaseRoot: string;
  private rootPath: string;

  constructor(rootPath = "/workspace", allowedBaseRoot?: string) {
    const resolvedRoot = path.resolve(rootPath);
    this.allowedBaseRoot = path.resolve(allowedBaseRoot ?? resolvedRoot);
    this.assertWithinAllowedBaseSync(resolvedRoot);
    this.rootPath = resolvedRoot;
  }

  private assertWithinAllowedBaseSync(candidateAbs: string): void {
    const isWin = process.platform === "win32";
    const baseNorm = isWin ? this.allowedBaseRoot.toLowerCase() : this.allowedBaseRoot;
    const candNorm = isWin ? candidateAbs.toLowerCase() : candidateAbs;
    const basePrefix = baseNorm.endsWith(path.sep) ? baseNorm : `${baseNorm}${path.sep}`;
    if (candNorm !== baseNorm && !candNorm.startsWith(basePrefix)) {
      throw new Error(
        `Sandbox root path escape denied outside allowed base root (${this.allowedBaseRoot}): ${candidateAbs}`
      );
    }
  }

  getRootPath(): string {
    return this.rootPath;
  }

  async setRootPath(nextRoot: string): Promise<void> {
    const resolved = path.resolve(nextRoot);
    this.assertWithinAllowedBaseSync(resolved);
    await resolveRealSafeWorkspacePath(this.allowedBaseRoot, resolved, {
      traversalErrorPrefix: "Sandbox root path escape denied",
      allowWorkspaceAlias: false,
      allowWrite: true
    });
    await fs.mkdir(resolved, { recursive: true });
    this.rootPath = resolved;
  }

  withRootPath(rootPath: string): IFileSystemDriver {
    const resolved = path.resolve(rootPath);
    this.assertWithinAllowedBaseSync(resolved);
    return new SandboxVolumeFsDriver(resolved, this.allowedBaseRoot);
  }

  private resolveSafeReal(
    targetPath: string,
    options?: { allowWorkspaceAlias?: boolean; allowWrite?: boolean }
  ): Promise<{ abs: string; relPosix: string }> {
    return resolveRealSafeWorkspacePath(this.rootPath, targetPath, {
      traversalErrorPrefix: "Sandbox path traversal denied",
      allowWorkspaceAlias: options?.allowWorkspaceAlias,
      allowWrite: options?.allowWrite
    });
  }

  async lsInfo(dirPath: string): Promise<FileEntryInfo[]> {
    const { abs, relPosix } = await this.resolveSafeReal(dirPath || "/");
    const entries = await fs.readdir(abs, { withFileTypes: true });
    const base = relPosix === "/" ? "" : relPosix;
    const out: FileEntryInfo[] = [];
    for (const entry of entries) {
      const childAbs = path.join(abs, entry.name);
      if (entry.isSymbolicLink() && !(await isRealPathInsideWorkspace(this.rootPath, childAbs))) {
        continue;
      }
      const st = await fs.stat(childAbs).catch(() => null);
      const isDir = st ? st.isDirectory() : entry.isDirectory();
      out.push({
        path: `${base}/${entry.name}${isDir ? "/" : ""}`,
        name: entry.name,
        isDir,
        size: st?.size ?? 0,
        modifiedAt: st?.mtime.toISOString()
      });
    }
    return out;
  }

  async read(filePath: string, offset = 0, limit = 500): Promise<string> {
    const res = await this.readWindow(filePath, { offset, limit, rejectBinary: false });
    return res.content;
  }

  /**
   * 按护栏窗口流式读取沙箱文本文件，避免将超大文件一次性读入内存。
   * @author ding.shichen
   */
  async readWindow(
    filePath: string,
    options: ReadTextWindowOptions = {}
  ): Promise<ReadTextWindowResult> {
    const { abs } = await this.resolveSafeReal(filePath);
    return readTextFileWindow(abs, options);
  }

  async readRaw(filePath: string): Promise<{ content: string[]; createdAt: string; modifiedAt: string }> {
    const { abs } = await this.resolveSafeReal(filePath);
    const [text, st] = await Promise.all([fs.readFile(abs, "utf8"), fs.stat(abs)]);
    return {
      content: text.split(/\r?\n/),
      createdAt: st.birthtime.toISOString(),
      modifiedAt: st.mtime.toISOString()
    };
  }

  /**
   * 读取沙箱卷内指定文件的原始字节（不经过 UTF-8 解码）。
   * @author ding.shichen
   */
  async readBinary(filePath: string): Promise<Uint8Array> {
    const { abs } = await this.resolveSafeReal(filePath);
    const buf = await fs.readFile(abs);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  async write(filePath: string, content: string): Promise<WriteFileResult> {
    try {
      const validationErr = validateSafeUtf8Text(content, "文件内容");
      if (validationErr) {
        return { error: validationErr };
      }
      const { abs, relPosix } = await this.resolveSafeReal(filePath, {
        allowWorkspaceAlias: false,
        allowWrite: true
      });
      await queueFileWrite(abs, async () => {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, content, "utf8");
      });
      return { path: relPosix };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 向沙箱卷内指定路径写入原始字节（自动创建父目录）。
   * @author ding.shichen
   */
  async writeBinary(filePath: string, content: Uint8Array): Promise<WriteFileResult> {
    try {
      const { abs, relPosix } = await this.resolveSafeReal(filePath, {
        allowWorkspaceAlias: false,
        allowWrite: true
      });
      await queueFileWrite(abs, async () => {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, content);
      });
      return { path: relPosix };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async mutateText(filePath: string, prepare: PrepareTextFileMutation): Promise<WriteFileResult> {
    try {
      const { abs, relPosix } = await this.resolveSafeReal(filePath, {
        allowWorkspaceAlias: false,
        allowWrite: true
      });
      return await mutateTextFile(abs, relPosix, prepare);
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
      const { abs, relPosix } = await this.resolveSafeReal(filePath, { allowWrite: true });
      return await editTextFileStrict(abs, relPosix, oldString, newString, replaceAll);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async globInfo(pattern: string, dirPath = "/"): Promise<FileEntryInfo[]> {
    const detailed = await this.globDetailed(pattern, dirPath);
    return detailed.entries;
  }

  /**
   * 按 glob 模式枚举沙箱工作区文件（共享 ripgrep 忽略规则，返回真实 size/isDir 并按修改时间倒序）。
   * @author ding.shichen
   */
  async globDetailed(
    pattern: string,
    dirPath = "/",
    options?: GlobSearchOptions
  ): Promise<GlobSearchResult> {
    const { abs, relPosix } = await this.resolveSafeReal(dirPath);
    return runRipgrepGlob({
      targetAbs: abs,
      targetRelPosix: relPosix,
      pattern,
      options
    });
  }

  async grepRaw(
    pattern: string,
    dirPath?: string | null,
    glob?: string | null
  ): Promise<GrepMatch[] | string> {
    const res = await this.grepDetailed(pattern, dirPath, glob);
    if (res.error) return res.error;
    return res.matches;
  }

  /**
   * 调用 ripgrep 正则引擎搜索沙箱工作区内容，与本地驱动保持一致的 `.gitignore`、大文件与截断策略。
   * @author ding.shichen
   */
  async grepDetailed(
    pattern: string,
    dirPath?: string | null,
    glob?: string | null,
    options?: GrepSearchOptions
  ): Promise<GrepSearchResult> {
    try {
      const { abs, relPosix } = await this.resolveSafeReal(dirPath ?? "/");
      return await runRipgrepSearch({
        targetAbs: abs,
        targetRelPosix: relPosix,
        pattern,
        glob,
        options
      });
    } catch (err) {
      return {
        matches: [],
        truncated: false,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  async exists(filePath: string): Promise<boolean> {
    try {
      const { abs } = await this.resolveSafeReal(filePath, { allowWorkspaceAlias: false });
      await fs.access(abs);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 获取沙箱卷内单个文件或目录的基础元数据，并在访问前强制执行路径越界校验。
   * @author ding.shichen
   */
  async stat(filePath: string): Promise<FileEntryInfo> {
    const { abs, relPosix } = await this.resolveSafeReal(filePath);
    const st = await fs.stat(abs);
    const baseName = relPosix === "/" ? "/" : path.basename(abs);
    return {
      path: relPosix,
      name: baseName,
      isDir: st.isDirectory(),
      size: st.isDirectory() ? 0 : st.size,
      modifiedAt: st.mtime.toISOString()
    };
  }

  /**
   * 安全删除沙箱卷内的指定文件，用于检查点回退还原新建文件快照。
   * @author ding.shichen
   */
  async delete(filePath: string): Promise<WriteFileResult> {
    try {
      const { abs, relPosix } = await this.resolveSafeReal(filePath, { allowWorkspaceAlias: false });
      await fs.rm(abs, { force: true });
      return { path: relPosix };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async tree(dirPath = "/", maxDepth = 3): Promise<WorkspaceTreeNode[]> {
    const { abs, relPosix } = await this.resolveSafeReal(dirPath);
    const runIo = createSandboxTreeIoLimiter(SANDBOX_TREE_IO_CONCURRENCY);
    return this.walk(abs, relPosix === "/" ? "" : relPosix, maxDepth, 0, runIo);
  }

  /**
   * 实时按关键字检索沙箱卷内文件路径，不依赖浅层目录树缓存。
   * @author ding.shichen
   */
  async searchPaths(
    query = "",
    options?: WorkspacePathSearchOptions
  ): Promise<WorkspacePathSearchResult> {
    return searchWorkspacePaths(this.rootPath, query, {
      ...options,
      ignoredDirs: IGNORED_DIRS
    });
  }

  private async walk(
    abs: string,
    prefix: string,
    maxDepth: number,
    depth: number,
    runIo: SandboxTreeIoLimiter
  ): Promise<WorkspaceTreeNode[]> {
    if (depth >= maxDepth) return [];
    const entries = await runIo(() =>
      fs.readdir(abs, { withFileTypes: true }).catch(() => [])
    );
    const visibleEntries = entries.filter((entry) => {
      if (IGNORED_DIRS.has(entry.name)) return false;
      if (
        !entry.isDirectory() &&
        (prefix === "/.tracking-harness" || prefix.endsWith("/.tracking-harness")) &&
        INTERNAL_SQLITE_FILE_RE.test(entry.name)
      ) {
        return false;
      }
      return true;
    });
    if (visibleEntries.length === 0) return [];

    const results = new Array<WorkspaceTreeNode | null>(visibleEntries.length).fill(null);
    let cursor = 0;
    const workerCount = Math.min(SANDBOX_TREE_IO_CONCURRENCY, visibleEntries.length);

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < visibleEntries.length) {
          const index = cursor;
          cursor += 1;
          const entry = visibleEntries[index]!;
          const childAbs = path.join(abs, entry.name);
          if (entry.isSymbolicLink()) {
            const inside = await runIo(() => isRealPathInsideWorkspace(this.rootPath, childAbs));
            if (!inside) continue;
          }
          const childPosix = `${prefix}/${entry.name}`;
          if (entry.isDirectory()) {
            results[index] = {
              name: entry.name,
              path: childPosix,
              kind: "directory",
              children: await this.walk(childAbs, childPosix, maxDepth, depth + 1, runIo)
            };
          } else {
            const st = await runIo(() => fs.stat(childAbs).catch(() => null));
            results[index] = {
              name: entry.name,
              path: childPosix,
              kind: "file",
              size: st?.size ?? 0
            };
          }
        }
      })
    );

    const out: WorkspaceTreeNode[] = [];
    for (const node of results) {
      if (node) out.push(node);
    }
    return out;
  }
}

const SANDBOX_TREE_IO_CONCURRENCY = 32;

type SandboxTreeIoLimiter = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * 沙箱卷目录树叶级 I/O 有限并发调度器，避免宽目录串行 `fs.stat` 拖慢加载。
 * @author ding.shichen
 */
function createSandboxTreeIoLimiter(maxConcurrent: number): SandboxTreeIoLimiter {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= maxConcurrent) {
      await new Promise<void>((resolve) => {
        queue.push(resolve);
      });
    }
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      queue.shift()?.();
    }
  };
}
