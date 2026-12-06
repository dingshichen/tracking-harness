import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach } from "vitest";
import { createLocalDriver } from "../../index.js";

const execFileAsync = promisify(execFile);

export async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
  return stdout.trim();
}

const RETRYABLE_FS_ERROR_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EMFILE", "ENFILE"]);

export type FsRmFn = (
  targetPath: string,
  options: { recursive: boolean; force: boolean; maxRetries: number; retryDelay: number }
) => Promise<void>;

export interface RemoveDirOptions {
  maxRetries?: number;
  retryDelayMs?: number;
  rmImpl?: FsRmFn;
}

export interface ClosableResource {
  close: () => Promise<void> | void;
}

export async function removeDirWithRetry(dir: string, options: RemoveDirOptions = {}): Promise<void> {
  const maxRetries = options.maxRetries ?? 6;
  const retryDelayMs = options.retryDelayMs ?? 120;
  const rmImpl: FsRmFn =
    options.rmImpl ?? ((targetPath, rmOpts) => fs.rm(targetPath, rmOpts));

  for (let attempt = 0; ; attempt += 1) {
    try {
      await rmImpl(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100
      });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        return;
      }
      if (!code || !RETRYABLE_FS_ERROR_CODES.has(code) || attempt >= maxRetries) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * (attempt + 1)));
    }
  }
}

/**
 * 统一追踪测试期间创建的 driver、原生 SQLite 连接与临时目录，
 * 确保 afterEach 严格先关闭所有句柄再带退避重试删除目录，杜绝 Windows EBUSY 锁冲突与跨用例污染。
 * @author ding.shichen
 */
export class TestResourceRegistry {
  private readonly closables: ClosableResource[] = [];
  private readonly tempDirs: string[] = [];

  trackClosable<T extends ClosableResource>(resource: T): T {
    this.closables.push(resource);
    return resource;
  }

  trackDir(dir: string): string {
    this.tempDirs.push(dir);
    return dir;
  }

  async cleanup(options: RemoveDirOptions = {}): Promise<void> {
    const closablesToRelease = this.closables.splice(0).reverse();
    const dirsToRemove = Array.from(new Set(this.tempDirs.splice(0).reverse()));
    const errors: unknown[] = [];

    for (const resource of closablesToRelease) {
      try {
        await resource.close();
      } catch (err) {
        errors.push(err);
      }
    }

    for (const dir of dirsToRemove) {
      try {
        await removeDirWithRetry(dir, options);
      } catch (err) {
        errors.push(err);
      }
    }

    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, `清理 ${errors.length} 项测试资源失败`);
    }
  }
}

export const resources = new TestResourceRegistry();

export async function makeTempWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "th-local-"));
  return resources.trackDir(dir);
}

export function createTrackedDriver(
  options?: Parameters<typeof createLocalDriver>[0]
): ReturnType<typeof createLocalDriver> {
  return resources.trackClosable(createLocalDriver(options));
}

export function trackSqliteDb<T extends { open: boolean; close: () => unknown }>(db: T): T {
  resources.trackClosable({
    close: () => {
      if (db.open) {
        db.close();
      }
    }
  });
  return db;
}

export function registerDriverCleanup(): void {
  afterEach(async () => {
    await resources.cleanup();
  }, 15_000);
}
