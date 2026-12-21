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

  constructor(rootPath: string) {
    this.rootPath = path.resolve(rootPath);
  }

  getRootPath(): string {
    return this.rootPath;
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
    return new LocalFileSystemDriver(rootPath);
  }

  private resolveSafe(
    targetPath: string,
    options?: { allowWorkspaceAlias?: boolean }
  ): { abs: string; relPosix: string } {
    return resolveSafeWorkspacePath(this.rootPath, targetPath, {
      traversalErrorPrefix: "Path traversal denied outside workspace root",
      allowWorkspaceAlias: options?.allowWorkspaceAlias
    });
  }

  private resolveSafeReal(
    targetPath: string,
    options?: { allowWorkspaceAlias?: boolean; allowWrite?: boolean }
  ): Promise<{ abs: string; relPosix: string }> {
    return resolveRealSafeWorkspacePath(this.rootPath, targetPath, {
      traversalErrorPrefix: "Path traversal denied outside workspace root",
      allowWorkspaceAlias: options?.allowWorkspaceAlias,
      allowWrite: options?.allowWrite
    });
  }

  async lsInfo(dirPath: string): Promise<FileEntryInfo[]> {
    const { abs, relPosix } = await this.resolveSafeReal(dirPath || "/");
    const entries = await fs.readdir(abs, { withFileTypes: true });
    const out: FileEntryInfo[] = [];

    for (const entry of entries) {
      const childAbs = path.join(abs, entry.name);
      if (entry.isSymbolicLink() && !(await isRealPathInsideWorkspace(this.rootPath, childAbs))) {
        continue;
      }
      const st = await fs.stat(childAbs).catch(() => null);
      const base = relPosix === "/" ? "" : relPosix;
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
    return this.buildTree(abs, relPosix === "/" ? "" : relPosix, maxDepth, 0);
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
    depth: number
  ): Promise<WorkspaceTreeNode[]> {
    if (depth >= maxDepth) return [];
    const entries = await fs.readdir(absDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    const nodes: WorkspaceTreeNode[] = [];
    for (const entry of entries) {
      if (IGNORED_TREE_DIRS.has(entry.name)) continue;
      const childAbs = path.join(absDir, entry.name);
      if (entry.isSymbolicLink() && !(await isRealPathInsideWorkspace(this.rootPath, childAbs))) {
        continue;
      }
      const childPosix = `${posixPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        nodes.push({
          name: entry.name,
          path: childPosix,
          kind: "directory",
          children: await this.buildTree(childAbs, childPosix, maxDepth, depth + 1)
        });
      } else {
        const st = await fs.stat(childAbs).catch(() => null);
        nodes.push({
          name: entry.name,
          path: childPosix,
          kind: "file",
          size: st?.size ?? 0
        });
      }
    }
    return nodes;
  }
}
