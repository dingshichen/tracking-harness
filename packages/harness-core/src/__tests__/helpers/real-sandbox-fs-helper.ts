import fs from "node:fs/promises";
import path from "node:path";
import type {
  FileEntryInfo,
  IFileSystemDriver,
  WriteFileResult
} from "@tracking-harness/protocol";

function resolveWithinRoot(rootPath: string, targetPath: string): { abs: string; relPosix: string } {
  const rootResolved = path.resolve(rootPath);
  const rootPosix = rootResolved.replaceAll("\\", "/").replace(/\/+$/, "");
  const raw = (targetPath || "/").trim().replaceAll("\\", "/");
  const isWinRoot = /^[A-Za-z]:(?:\/|$)/.test(rootPosix);
  const unprefixed = /^\/+[A-Za-z]:(?:\/|$)/.test(raw) ? raw.replace(/^\/+/, "") : raw;
  const rootCmp = isWinRoot ? rootPosix.toLowerCase() : rootPosix;
  const inputCmp = isWinRoot ? unprefixed.toLowerCase() : unprefixed;

  let relInput: string;
  if (inputCmp === rootCmp || inputCmp.startsWith(`${rootCmp}/`)) {
    relInput = unprefixed.slice(rootPosix.length).replace(/^\/+/, "");
  } else {
    relInput = raw.replace(/^\/+/, "");
  }

  const abs = path.resolve(rootResolved, relInput);
  const rel = path.relative(rootResolved, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Sandbox path traversal denied: ${targetPath}`);
  }
  const relPosix = rel ? `/${rel.replaceAll("\\", "/")}` : "/";
  return { abs, relPosix };
}

/**
 * 与 `SandboxVolumeFsDriver` 同源的真实磁盘测试文件系统驱动（基于 `@tracking-harness/protocol` 的
 * `resolveRealSafeWorkspacePath` 与真实 `node:fs/promises` I/O，支持 `withRootPath` 与 `{ error }` 写失败包装）。
 *
 * @author ding.shichen
 */
export class TestSandboxFsDriver implements IFileSystemDriver {
  readonly id = "test-sandbox-fs";
  private rootPath: string;

  constructor(rootPath: string) {
    this.rootPath = path.resolve(rootPath);
  }

  getRootPath(): string {
    return this.rootPath;
  }

  async setRootPath(nextRoot: string): Promise<void> {
    this.rootPath = path.resolve(nextRoot);
  }

  withRootPath(nextRoot: string): IFileSystemDriver {
    return new TestSandboxFsDriver(nextRoot);
  }

  async tree() {
    return [];
  }

  private async resolveSafe(
    targetPath: string,
    _opts?: { allowWorkspaceAlias?: boolean; allowWrite?: boolean }
  ) {
    return resolveWithinRoot(this.rootPath, targetPath);
  }

  async lsInfo(dirPath: string): Promise<FileEntryInfo[]> {
    const { abs, relPosix } = await this.resolveSafe(dirPath || "/");
    const entries = await fs.readdir(abs, { withFileTypes: true });
    const base = relPosix === "/" ? "" : relPosix;
    const out: FileEntryInfo[] = [];
    for (const entry of entries) {
      const childAbs = path.join(abs, entry.name);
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
    const { abs } = await this.resolveSafe(filePath);
    const text = await fs.readFile(abs, "utf8");
    const lines = text.split(/\r?\n/);
    return lines.slice(offset, offset + limit).join("\n");
  }

  async readRaw(
    filePath: string
  ): Promise<{ content: string[]; createdAt: string; modifiedAt: string }> {
    const { abs } = await this.resolveSafe(filePath);
    const [text, st] = await Promise.all([fs.readFile(abs, "utf8"), fs.stat(abs)]);
    return {
      content: text.split(/\r?\n/),
      createdAt: st.birthtime.toISOString(),
      modifiedAt: st.mtime.toISOString()
    };
  }

  async readBinary(filePath: string): Promise<Uint8Array> {
    const { abs } = await this.resolveSafe(filePath);
    const buf = await fs.readFile(abs);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  async write(filePath: string, content: string): Promise<WriteFileResult> {
    try {
      const { abs, relPosix } = await this.resolveSafe(filePath, {
        allowWorkspaceAlias: false,
        allowWrite: true
      });
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, "utf8");
      return { path: relPosix };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async writeBinary(filePath: string, content: Uint8Array): Promise<WriteFileResult> {
    try {
      const { abs, relPosix } = await this.resolveSafe(filePath, {
        allowWorkspaceAlias: false,
        allowWrite: true
      });
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content);
      return { path: relPosix };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async edit(filePath: string, oldString: string, newString: string) {
    try {
      const { abs, relPosix } = await this.resolveSafe(filePath, { allowWrite: true });
      const text = await fs.readFile(abs, "utf8");
      if (!text.includes(oldString)) {
        return { error: "oldString not found" };
      }
      await fs.writeFile(abs, text.replace(oldString, newString), "utf8");
      return { path: relPosix, occurrences: 1 };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async grepRaw() {
    return [];
  }

  async globInfo() {
    return [];
  }

  async exists(filePath: string): Promise<boolean> {
    try {
      const { abs } = await this.resolveSafe(filePath);
      await fs.access(abs);
      return true;
    } catch {
      return false;
    }
  }

  async stat(filePath: string): Promise<FileEntryInfo> {
    const { abs, relPosix } = await this.resolveSafe(filePath);
    const st = await fs.stat(abs);
    return {
      path: relPosix,
      name: path.basename(abs) || "/",
      isDir: st.isDirectory(),
      size: st.size,
      modifiedAt: st.mtime.toISOString()
    };
  }

  async delete(filePath: string): Promise<{ error?: string }> {
    try {
      const { abs } = await this.resolveSafe(filePath, {
        allowWorkspaceAlias: false,
        allowWrite: true
      });
      await fs.rm(abs, { force: true });
      return {};
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
}
