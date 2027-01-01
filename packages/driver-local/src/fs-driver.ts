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
  WorkspacePathSearchOptions,
  WorkspacePathSearchResult,
  WorkspaceTreeNode,
  WriteFileResult
} from "@tracking-harness/protocol";
import { editTextFileStrict, mutateTextFile, queueFileWrite, validateSafeUtf8Text } from "./file-edit.js";
import { readTextFileWindow } from "./file-read-guard.js";
import { runRipgrepGlob, runRipgrepSearch } from "./ripgrep.js";
import {
  isRealPathInsideWorkspace,
  resolveRealSafeWorkspacePath,
  resolveSafeWorkspacePath
} from "./workspace-path.js";
import { searchWorkspacePaths } from "./workspace-search.js";

const IGNORED_TREE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "target",
  ".vite",
  ".next",
  "__pycache__"
]);

export class LocalFileSystemDriver implements IFileSystemDriver {
  readonly id = "local-fs";
  private rootPath: string;
  private readonly additionalRoots: string[];

  constructor(rootPath: string, additionalRoots: readonly string[] = []) {
    this.rootPath = path.resolve(rootPath);
    this.additionalRoots = this.normalizeAdditionalRoots(this.rootPath, additionalRoots);
  }

  private normalizeAdditionalRoots(
    primaryRoot: string,
    roots: readonly string[]
  ): string[] {
    const isWin = process.platform === "win32";
    const keyOf = (p: string) => (isWin ? p.toLowerCase() : p);
    const seen = new Set<string>([keyOf(primaryRoot)]);
    const out: string[] = [];
    for (const raw of roots) {
      const trimmed = raw?.trim();
      if (!trimmed) continue;
      const resolved = path.resolve(trimmed);
      const key = keyOf(resolved);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(resolved);
    }
    return out;
  }

  getRootPath(): string {
    return this.rootPath;
  }

  getAdditionalRoots(): readonly string[] {
    return this.additionalRoots;
  }

  async setRootPath(nextRoot: string): Promise<void> {
    const resolved = path.resolve(nextRoot);
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) {
      throw new Error(`Workspace root is not a directory: ${resolved}`);
    }
    this.rootPath = resolved;
  }

  withRootPath(rootPath: string): IFileSystemDriver {
    return new LocalFileSystemDriver(rootPath, this.additionalRoots);
  }

  withAdditionalRoots(
    rootPath: string,
    additionalRoots: readonly string[]
  ): IFileSystemDriver {
    return new LocalFileSystemDriver(rootPath, additionalRoots);
  }

  private isExplicitAbsolutePath(targetPath: string): boolean {
    const trimmed = targetPath.trim();
    if (!trimmed) return false;
    const slashed = trimmed.replaceAll("\\", "/");
    if (process.platform === "win32") {
      return /^\/?[A-Za-z]:(?:\/|$)/.test(slashed);
    }
    return slashed.startsWith("/");
  }

  private matchesRootPrefix(rootDir: string, targetPath: string): boolean {
    const trimmed = targetPath.trim();
    if (!trimmed) return false;
    const isWin = process.platform === "win32";
    const slashed = trimmed.replaceAll("\\", "/");
    const unprefixed =
      isWin && /^\/+[A-Za-z]:(?:\/|$)/.test(slashed) ? slashed.replace(/^\/+/, "") : slashed;
    const rootPosix = path.resolve(rootDir).replaceAll("\\", "/").replace(/\/+$/, "") || "/";
    const rootCmp = isWin ? rootPosix.toLowerCase() : rootPosix;
    const inputCmp = isWin ? unprefixed.toLowerCase() : unprefixed;
    return inputCmp === rootCmp || inputCmp.startsWith(`${rootCmp}/`);
  }

  private resolveSafeReal(
    targetPath: string,
    options?: { allowWorkspaceAlias?: boolean; allowWrite?: boolean }
  ): Promise<{ abs: string; relPosix: string; matchedRoot: string; isAdditionalRoot: boolean }> {
    return this.resolveSafeRealWithRoots(targetPath, options);
  }

  private async resolveSafeRealWithRoots(
    targetPath: string,
    options?: { allowWorkspaceAlias?: boolean; allowWrite?: boolean }
  ): Promise<{ abs: string; relPosix: string; matchedRoot: string; isAdditionalRoot: boolean }> {
    if (this.additionalRoots.length > 0 && this.isExplicitAbsolutePath(targetPath)) {
      for (const extraRoot of this.additionalRoots) {
        if (!this.matchesRootPrefix(extraRoot, targetPath)) continue;
        const matched = await resolveRealSafeWorkspacePath(extraRoot, targetPath, {
          traversalErrorPrefix: "Path traversal denied outside workspace root",
          allowWorkspaceAlias: false,
          allowWrite: options?.allowWrite
        });
        return {
          abs: matched.abs,
          relPosix: matched.abs.replaceAll("\\", "/"),
          matchedRoot: extraRoot,
          isAdditionalRoot: true
        };
      }
    }

    const primary = await resolveRealSafeWorkspacePath(this.rootPath, targetPath, {
      traversalErrorPrefix: "Path traversal denied outside workspace root",
      allowWorkspaceAlias: options?.allowWorkspaceAlias,
      allowWrite: options?.allowWrite
    });
    return { ...primary, matchedRoot: this.rootPath, isAdditionalRoot: false };
  }

  async lsInfo(dirPath: string): Promise<FileEntryInfo[]> {
    const { abs, relPosix, matchedRoot, isAdditionalRoot } = await this.resolveSafeReal(
      dirPath || "/"
    );
    const entries = await fs.readdir(abs, { withFileTypes: true });
    const out: FileEntryInfo[] = [];

    for (const entry of entries) {
      const childAbs = path.join(abs, entry.name);
      if (entry.isSymbolicLink() && !(await isRealPathInsideWorkspace(matchedRoot, childAbs))) {
        continue;
      }
      const st = await fs.stat(childAbs).catch(() => null);
      const isDir = st ? st.isDirectory() : entry.isDirectory();
      const base = isAdditionalRoot
        ? relPosix.replace(/\/+$/, "")
        : relPosix === "/"
          ? ""
          : relPosix;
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
   * 按护栏窗口流式读取工作区文本文件，避免将超大文件一次性加载入内存。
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
   * 读取工作区内指定文件的原始字节（不经过 UTF-8 解码）。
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
   * 向工作区内指定路径写入原始字节（自动创建父目录）。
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
   * 按 glob 模式枚举工作区文件（共享 ripgrep 忽略规则，按修改时间倒序，超限提供截断标记）。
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
   * 调用 ripgrep 正则引擎搜索工作区内容，尊重 `.gitignore`，并返回截断标记与正则诊断信息。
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
   * 获取工作区内单个文件或目录的基础元数据，并在访问前强制执行路径越界校验。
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
   * 安全删除工作区内指定文件，用于检查点回退还原新建文件快照。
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
    const runIo = createIoConcurrencyLimiter(TREE_IO_CONCURRENCY);
    return this.buildTree(abs, relPosix === "/" ? "" : relPosix, maxDepth, 0, runIo);
  }

  /**
   * 实时按关键字检索工作区路径，不依赖前端目录树缓存且支持深层目录。
   * @author ding.shichen
   */
  async searchPaths(
    query = "",
    options?: WorkspacePathSearchOptions
  ): Promise<WorkspacePathSearchResult> {
    return searchWorkspacePaths(this.rootPath, query, {
      ...options,
      ignoredDirs: IGNORED_TREE_DIRS
    });
  }

  private async buildTree(
    absDir: string,
    posixPrefix: string,
    maxDepth: number,
    depth: number,
    runIo: IoConcurrencyLimiter
  ): Promise<WorkspaceTreeNode[]> {
    if (depth >= maxDepth) return [];
    const entries = await runIo(() =>
      fs.readdir(absDir, { withFileTypes: true }).catch(() => [])
    );
    const visibleEntries = entries
      .filter((entry) => !IGNORED_TREE_DIRS.has(entry.name))
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

    if (visibleEntries.length === 0) return [];

    // 采用共享叶级 I/O 有限并发与有序槽位回填：既消除宽目录逐项串行等待，又严格保持原有排序且避免跨层递归死锁与 FD 耗尽
    const results = new Array<WorkspaceTreeNode | null>(visibleEntries.length).fill(null);
    let cursor = 0;
    const workerCount = Math.min(TREE_IO_CONCURRENCY, visibleEntries.length);

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < visibleEntries.length) {
          const index = cursor;
          cursor += 1;
          const entry = visibleEntries[index]!;
          const childAbs = path.join(absDir, entry.name);
          if (entry.isSymbolicLink()) {
            const inside = await runIo(() => isRealPathInsideWorkspace(this.rootPath, childAbs));
            if (!inside) continue;
          }
          const childPosix = `${posixPrefix}/${entry.name}`;
          if (entry.isDirectory()) {
            results[index] = {
              name: entry.name,
              path: childPosix,
              kind: "directory",
              children: await this.buildTree(childAbs, childPosix, maxDepth, depth + 1, runIo)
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

    const nodes: WorkspaceTreeNode[] = [];
    for (const node of results) {
      if (node) nodes.push(node);
    }
    return nodes;
  }
}

const TREE_IO_CONCURRENCY = 32;

type IoConcurrencyLimiter = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * 叶级文件系统 I/O 有限并发调度器：仅包裹单次非递归 FS 调用，防止宽目录串行等待或深层递归并发失控。
 * @author ding.shichen
 */
function createIoConcurrencyLimiter(maxConcurrent: number): IoConcurrencyLimiter {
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
