import fs from "node:fs/promises";
import path from "node:path";

/**
 * 递归统计目录内普通文件总字节数与文件数（忽略 node_modules、.git 与符号链接）。
 * @author ding.shichen
 */
export async function measureDirStats(dirPath: string): Promise<{ bytes: number; fileCount: number }> {
  let bytes = 0;
  let fileCount = 0;
  const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      const sub = await measureDirStats(full);
      bytes += sub.bytes;
      fileCount += sub.fileCount;
    } else if (entry.isFile()) {
      const st = await fs.stat(full).catch(() => null);
      if (st) {
        bytes += st.size;
        fileCount += 1;
      }
    }
  }
  return { bytes, fileCount };
}

/**
 * 读取单个普通文件的字节大小，不存在或非普通文件返回 0。
 * @author ding.shichen
 */
export async function measureFileBytes(filePath: string): Promise<number> {
  const st = await fs.stat(filePath).catch(() => null);
  return st?.isFile() ? st.size : 0;
}

/**
 * 统计 SQLite 主库及其 WAL/SHM 日志文件的总字节数；内存数据库返回 0。
 * @author ding.shichen
 */
export async function measureSqliteDbBytes(dbPath?: string): Promise<number> {
  if (!dbPath || dbPath === ":memory:") return 0;
  const [main, wal, shm] = await Promise.all([
    measureFileBytes(dbPath),
    measureFileBytes(`${dbPath}-wal`),
    measureFileBytes(`${dbPath}-shm`)
  ]);
  return main + wal + shm;
}

/**
 * 判断候选路径是否与根路径相同或位于其内部目录树中。
 * @author ding.shichen
 */
export function isPathSameOrInside(rootPath: string, candidatePath: string): boolean {
  const rootResolved = path.resolve(rootPath);
  const candResolved = path.resolve(candidatePath);
  const rootNorm = process.platform === "win32" ? rootResolved.toLowerCase() : rootResolved;
  const candNorm = process.platform === "win32" ? candResolved.toLowerCase() : candResolved;
  const rootPrefix = rootNorm.endsWith(path.sep) ? rootNorm : `${rootNorm}${path.sep}`;
  return candNorm === rootNorm || candNorm.startsWith(rootPrefix);
}
