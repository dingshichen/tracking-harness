import fs from "node:fs/promises";
import path from "node:path";
import fg from "fast-glob";
import type {
  EditFileResult,
  FileEntryInfo,
  GrepMatch,
  IFileSystemDriver,
  WorkspaceTreeNode,
  WriteFileResult
} from "@tracking-harness/protocol";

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

  private resolveSafe(targetPath: string): { abs: string; relPosix: string } {
    const normalizedInput = targetPath.replaceAll("\\", "/");
    let candidate: string;

    // 仅当精确的绝对路径位于 rootPath 内时才允许传入
    if (path.isAbsolute(targetPath) && !normalizedInput.startsWith("/")) {
      candidate = path.resolve(targetPath);
    } else if (
      normalizedInput.toLowerCase().startsWith(this.rootPath.replaceAll("\\", "/").toLowerCase())
    ) {
      candidate = path.resolve(targetPath);
    } else {
      const stripped = normalizedInput.replace(/^\/+/, "");
      candidate = path.resolve(this.rootPath, stripped);
    }

    const rootNorm = process.platform === "win32" ? this.rootPath.toLowerCase() : this.rootPath;
    const candNorm = process.platform === "win32" ? candidate.toLowerCase() : candidate;
    const rootPrefix = rootNorm.endsWith(path.sep) ? rootNorm : `${rootNorm}${path.sep}`;
    if (candNorm !== rootNorm && !candNorm.startsWith(rootPrefix)) {
      throw new Error(`Path traversal denied outside workspace root: ${targetPath}`);
    }

    const rel = path.relative(this.rootPath, candidate).replaceAll("\\", "/");
    return {
      abs: candidate,
      relPosix: rel ? `/${rel}` : "/"
    };
  }

  async lsInfo(dirPath: string): Promise<FileEntryInfo[]> {
    const { abs, relPosix } = this.resolveSafe(dirPath || "/");
    const entries = await fs.readdir(abs, { withFileTypes: true });
    const out: FileEntryInfo[] = [];

    for (const entry of entries) {
      const childAbs = path.join(abs, entry.name);
      const st = await fs.stat(childAbs).catch(() => null);
      const base = relPosix === "/" ? "" : relPosix;
      out.push({
        path: `${base}/${entry.name}${entry.isDirectory() ? "/" : ""}`,
        name: entry.name,
        isDir: entry.isDirectory(),
        size: st?.size ?? 0,
        modifiedAt: st?.mtime.toISOString()
      });
    }
    return out;
  }

  async read(filePath: string, offset = 0, limit = 500): Promise<string> {
    const { abs } = this.resolveSafe(filePath);
    const content = await fs.readFile(abs, "utf8");
    const lines = content.split(/\r?\n/);
    return lines.slice(offset, offset + limit).join("\n");
  }

  async readRaw(filePath: string): Promise<{ content: string[]; createdAt: string; modifiedAt: string }> {
    const { abs } = this.resolveSafe(filePath);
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
    const { abs } = this.resolveSafe(filePath);
    const buf = await fs.readFile(abs);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  async write(filePath: string, content: string): Promise<WriteFileResult> {
    try {
      const { abs, relPosix } = this.resolveSafe(filePath);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, "utf8");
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
      const { abs, relPosix } = this.resolveSafe(filePath);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content);
      return { path: relPosix };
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
      const { abs, relPosix } = this.resolveSafe(filePath);
      const existing = await fs.readFile(abs, "utf8");
      if (!existing.includes(oldString)) {
        return { error: `Text not found in ${relPosix}` };
      }
      let occurrences = 0;
      let updated: string;
      if (replaceAll) {
        const parts = existing.split(oldString);
        occurrences = parts.length - 1;
        updated = parts.join(newString);
      } else {
        occurrences = 1;
        updated = existing.replace(oldString, newString);
      }
      await fs.writeFile(abs, updated, "utf8");
      return { path: relPosix, occurrences };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async globInfo(pattern: string, dirPath = "/"): Promise<FileEntryInfo[]> {
    const { abs, relPosix } = this.resolveSafe(dirPath);
    const matches = await fg(pattern, {
      cwd: abs,
      dot: false,
      onlyFiles: false,
      ignore: ["**/node_modules/**", "**/.git/**", "**/dist/**"]
    });
    const base = relPosix === "/" ? "" : relPosix;
    const results: FileEntryInfo[] = [];
    for (const rel of matches.slice(0, 500)) {
      const full = path.join(abs, rel);
      const st = await fs.stat(full).catch(() => null);
      results.push({
        path: `${base}/${rel.replaceAll("\\", "/")}`,
        name: path.basename(rel),
        isDir: st?.isDirectory() ?? false,
        size: st?.size ?? 0,
        modifiedAt: st?.mtime.toISOString()
      });
    }
    return results;
  }

  async grepRaw(
    pattern: string,
    dirPath?: string | null,
    glob?: string | null
  ): Promise<GrepMatch[] | string> {
    try {
      const { abs, relPosix } = this.resolveSafe(dirPath ?? "/");
      const files = await fg(glob || "**/*", {
        cwd: abs,
        onlyFiles: true,
        ignore: ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/*.png", "**/*.jpg", "**/*.db"]
      });
      const base = relPosix === "/" ? "" : relPosix;
      const matches: GrepMatch[] = [];
      for (const rel of files.slice(0, 400)) {
        const full = path.join(abs, rel);
        const st = await fs.stat(full).catch(() => null);
        if (!st || st.size > 512 * 1024) continue;
        const body = await fs.readFile(full, "utf8").catch(() => "");
        if (!body || body.includes("\u0000")) continue;
        const lines = body.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (lines[i]!.includes(pattern)) {
            matches.push({
              path: `${base}/${rel.replaceAll("\\", "/")}`,
              line: i + 1,
              text: lines[i]!.slice(0, 300)
            });
            if (matches.length >= 200) return matches;
          }
        }
      }
      return matches;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  async exists(filePath: string): Promise<boolean> {
    try {
      const { abs } = this.resolveSafe(filePath);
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
    const { abs, relPosix } = this.resolveSafe(filePath);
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
      const { abs, relPosix } = this.resolveSafe(filePath);
      await fs.rm(abs, { force: true });
      return { path: relPosix };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async tree(dirPath = "/", maxDepth = 3): Promise<WorkspaceTreeNode[]> {
    const { abs, relPosix } = this.resolveSafe(dirPath);
    return this.buildTree(abs, relPosix === "/" ? "" : relPosix, maxDepth, 0);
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
