/**
 * Memory 文件扫描、Token 估算与基于目录边界白名单的安全读写工具。
 * 防止路径穿越（`..` / `\0` / 反斜杠）及符号链接逃逸到允许根目录之外。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { AssetScope, MemoryFileSummary } from "@tracking-harness/protocol";
import { isPathSameOrInside } from "./storage-stats.js";

export interface MemoryFileCandidate {
  absPath: string;
  allowedRoot: string;
  virtualPath: string;
  title: string;
  scope: AssetScope;
}

export function estimateMemoryTokens(content: string): number {
  if (!content) return 0;
  return Math.max(1, Math.ceil(content.length / 4));
}

function normalizeMemoryVirtualPath(memoryPath: string): string | null {
  if (!memoryPath || memoryPath.includes("\0") || memoryPath.includes("\\")) {
    return null;
  }
  const trimmed = memoryPath.trim().replace(/^\/+/, "");
  const segments = trimmed.split("/").filter(Boolean);
  if (segments.length !== 2 || segments[0] !== "memories") {
    return null;
  }
  if (segments.some((seg) => seg === "." || seg === "..")) {
    return null;
  }
  return `/${segments.join("/")}`;
}

export function resolveMemoryCandidate(
  candidates: readonly MemoryFileCandidate[],
  memoryPath: string
): MemoryFileCandidate | null {
  const normalized = normalizeMemoryVirtualPath(memoryPath);
  if (!normalized) return null;
  const matched = candidates.find((c) => c.virtualPath === normalized);
  if (!matched) return null;
  const resolvedRoot = path.resolve(matched.allowedRoot);
  const resolvedAbs = path.resolve(matched.absPath);
  if (!isPathSameOrInside(resolvedRoot, resolvedAbs)) {
    return null;
  }
  return {
    ...matched,
    allowedRoot: resolvedRoot,
    absPath: resolvedAbs
  };
}

async function resolveSafeExistingTarget(candidate: MemoryFileCandidate): Promise<string | null> {
  const st = await fs.lstat(candidate.absPath).catch(() => null);
  if (!st) return null;
  const realRoot = await fs.realpath(candidate.allowedRoot).catch(() => null);
  const realTarget = await fs.realpath(candidate.absPath).catch(() => null);
  if (!realRoot || !realTarget) return null;
  if (!isPathSameOrInside(realRoot, realTarget)) return null;
  const targetStat = await fs.stat(realTarget).catch(() => null);
  if (!targetStat?.isFile()) return null;
  return realTarget;
}

async function assertSafeWritableDirectory(allowedRoot: string, targetDir: string): Promise<string> {
  await fs.mkdir(allowedRoot, { recursive: true });
  const realRoot = await fs.realpath(allowedRoot);

  // 逐级检查目标目录在已有路径下未通过符号链接逃逸出 allowedRoot
  const rel = path.relative(allowedRoot, targetDir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Memory path escapes allowed root: ${targetDir}`);
  }

  let cursor = allowedRoot;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    const existing = await fs.lstat(cursor).catch(() => null);
    if (existing) {
      const realCursor = await fs.realpath(cursor);
      if (!isPathSameOrInside(realRoot, realCursor)) {
        throw new Error(`Memory directory symlink escapes allowed root: ${cursor}`);
      }
    }
  }

  await fs.mkdir(targetDir, { recursive: true });
  const realTargetDir = await fs.realpath(targetDir);
  if (!isPathSameOrInside(realRoot, realTargetDir)) {
    throw new Error(`Memory directory escapes allowed root: ${targetDir}`);
  }
  return realRoot;
}

/**
 * 扫描并收集所有存在且位于安全边界内的 Memory 文件摘要。
 *
 * @author ding.shichen
 */
export async function collectMemoryFilesFromCandidates(
  candidates: readonly MemoryFileCandidate[]
): Promise<MemoryFileSummary[]> {
  const items: MemoryFileSummary[] = [];
  for (const raw of candidates) {
    const candidate = resolveMemoryCandidate(candidates, raw.virtualPath);
    if (!candidate) continue;
    const realTarget = await resolveSafeExistingTarget(candidate);
    if (!realTarget) continue;
    const [st, content] = await Promise.all([
      fs.stat(realTarget).catch(() => null),
      fs.readFile(realTarget, "utf8").catch(() => null)
    ]);
    if (!st || content === null) continue;
    items.push({
      path: candidate.virtualPath,
      title: candidate.title,
      scope: candidate.scope,
      enabled: true,
      tokensEstimate: estimateMemoryTokens(content),
      updatedAt: st.mtime.toISOString()
    });
  }
  return items;
}

/**
 * 安全读取白名单内的记忆文件内容，阻止路径穿越与外部符号链接。
 *
 * @author ding.shichen
 */
export async function readMemoryFileFromCandidates(
  candidates: readonly MemoryFileCandidate[],
  memoryPath: string
): Promise<string | null> {
  const candidate = resolveMemoryCandidate(candidates, memoryPath);
  if (!candidate) return null;
  const realTarget = await resolveSafeExistingTarget(candidate);
  if (!realTarget) return null;
  return fs.readFile(realTarget, "utf8").catch(() => null);
}

/**
 * 安全写入白名单内的记忆文件，校验路径边界并防止符号链接逃逸。
 *
 * @author ding.shichen
 */
export async function writeMemoryFileToCandidates(
  candidates: readonly MemoryFileCandidate[],
  memoryPath: string,
  content: string
): Promise<MemoryFileSummary> {
  const candidate = resolveMemoryCandidate(candidates, memoryPath);
  if (!candidate) {
    throw new Error(`Path traversal or unauthorized memory path denied: ${memoryPath}`);
  }

  const targetDir = path.dirname(candidate.absPath);
  const realRoot = await assertSafeWritableDirectory(candidate.allowedRoot, targetDir);

  const existingStat = await fs.lstat(candidate.absPath).catch(() => null);
  let writePath = candidate.absPath;
  if (existingStat) {
    const realTarget = await fs.realpath(candidate.absPath).catch(() => null);
    if (!realTarget || !isPathSameOrInside(realRoot, realTarget)) {
      throw new Error(`Memory file symlink escapes allowed root: ${memoryPath}`);
    }
    const targetStat = await fs.stat(realTarget).catch(() => null);
    if (targetStat && !targetStat.isFile()) {
      throw new Error(`Memory path is not a regular file: ${memoryPath}`);
    }
    writePath = realTarget;
  }

  await fs.writeFile(writePath, content, "utf8");
  const nextStat = await fs.stat(writePath);
  return {
    path: candidate.virtualPath,
    title: candidate.title,
    scope: candidate.scope,
    enabled: true,
    tokensEstimate: estimateMemoryTokens(content),
    updatedAt: nextStat.mtime.toISOString()
  };
}

/**
 * 安全删除白名单内的记忆文件，校验路径边界并防止符号链接逃逸。
 *
 * @author ding.shichen
 */
export async function deleteMemoryFileFromCandidates(
  candidates: readonly MemoryFileCandidate[],
  memoryPath: string
): Promise<boolean> {
  const candidate = resolveMemoryCandidate(candidates, memoryPath);
  if (!candidate) {
    throw new Error(`Path traversal or unauthorized memory path denied: ${memoryPath}`);
  }

  const existingStat = await fs.lstat(candidate.absPath).catch(() => null);
  if (!existingStat) return false;

  const realRoot = await fs.realpath(candidate.allowedRoot).catch(() => null);
  const realDir = await fs.realpath(path.dirname(candidate.absPath)).catch(() => null);
  if (!realRoot || !realDir || !isPathSameOrInside(realRoot, realDir)) {
    throw new Error(`Memory directory symlink escapes allowed root: ${memoryPath}`);
  }

  if (existingStat.isSymbolicLink()) {
    throw new Error(`Refusing to delete symlinked memory file: ${memoryPath}`);
  }

  const realTarget = await fs.realpath(candidate.absPath).catch(() => null);
  if (!realTarget || !isPathSameOrInside(realRoot, realTarget)) {
    throw new Error(`Memory file escapes allowed root: ${memoryPath}`);
  }
  const targetStat = await fs.stat(realTarget).catch(() => null);
  if (!targetStat?.isFile()) {
    throw new Error(`Memory path is not a regular file: ${memoryPath}`);
  }

  await fs.unlink(realTarget);
  return true;
}
