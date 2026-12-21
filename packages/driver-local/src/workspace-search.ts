import fs from "node:fs/promises";
import path from "node:path";
import type {
  WorkspacePathSearchOptions,
  WorkspacePathSearchResult
} from "@tracking-harness/protocol";

export const DEFAULT_WORKSPACE_SEARCH_IGNORED_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  "dist",
  "target",
  ".vite",
  ".next",
  "__pycache__"
]);

const DEFAULT_SEARCH_LIMIT = 20;
const DEFAULT_SEARCH_MAX_DEPTH = 12;
const DEFAULT_SEARCH_MAX_ENTRIES = 8000;

interface CandidateEntry {
  path: string;
  nameLower: string;
  relPathLower: string;
  isDir: boolean;
  depth: number;
}

function normalizeSearchQuery(rawQuery: string): string {
  return rawQuery
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+/, "")
    .toLowerCase();
}

function scoreMatch(entry: CandidateEntry, query: string): number {
  if (!query) return 0;
  if (entry.nameLower === query) return 0;
  if (entry.nameLower.startsWith(query)) return 1;
  if (entry.nameLower.includes(query)) return 2;
  if (entry.relPathLower.includes(query)) return 3;
  return -1;
}

/**
 * 实时按广度优先（BFS）扫描工作区内的文件与目录路径并按匹配度排序。
 * 相比固定 `maxDepth: 3` 的目录树，支持发现外部新添加的文件及更深层目录，且无需逐文件 `stat`。
 *
 * @author ding.shichen
 */
export async function searchWorkspacePaths(
  rootAbs: string,
  query = "",
  options: WorkspacePathSearchOptions & { ignoredDirs?: ReadonlySet<string> } = {}
): Promise<WorkspacePathSearchResult> {
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? DEFAULT_SEARCH_LIMIT)));
  const maxDepth = Math.max(1, Math.min(24, Math.floor(options.maxDepth ?? DEFAULT_SEARCH_MAX_DEPTH)));
  const maxEntries = Math.max(
    limit,
    Math.min(50_000, Math.floor(options.maxEntries ?? DEFAULT_SEARCH_MAX_ENTRIES))
  );
  const ignoredDirs = options.ignoredDirs ?? DEFAULT_WORKSPACE_SEARCH_IGNORED_DIRS;
  const normalizedQuery = normalizeSearchQuery(query);
  const emptyQuerySoftCap = Math.max(limit * 4, 200);

  const queue: Array<{ absDir: string; posixPrefix: string; depth: number }> = [
    { absDir: path.resolve(rootAbs), posixPrefix: "", depth: 0 }
  ];
  let queueHead = 0;

  const matched: Array<{ entry: CandidateEntry; rank: number }> = [];
  let visitedEntries = 0;
  let truncated = false;

  while (queueHead < queue.length) {
    const current = queue[queueHead++]!;
    if (current.depth >= maxDepth) continue;

    const entries = await fs.readdir(current.absDir, { withFileTypes: true }).catch(() => []);
    if (entries.length === 0) continue;

    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (const dirent of entries) {
      if (ignoredDirs.has(dirent.name)) continue;

      visitedEntries += 1;
      if (visitedEntries > maxEntries) {
        truncated = true;
        break;
      }

      const isDir = dirent.isDirectory();
      const childPosix = `${current.posixPrefix}/${dirent.name}`;
      const candidate: CandidateEntry = {
        path: childPosix,
        nameLower: dirent.name.toLowerCase(),
        relPathLower: childPosix.slice(1).toLowerCase(),
        isDir,
        depth: current.depth + 1
      };

      const rank = scoreMatch(candidate, normalizedQuery);
      if (rank >= 0) {
        matched.push({ entry: candidate, rank });
      }

      if (isDir && !dirent.isSymbolicLink() && current.depth + 1 < maxDepth) {
        queue.push({
          absDir: path.join(current.absDir, dirent.name),
          posixPrefix: childPosix,
          depth: current.depth + 1
        });
      }
    }

    if (truncated) break;

    if (!normalizedQuery && matched.length >= emptyQuerySoftCap) {
      const nextItem = queue[queueHead];
      if (!nextItem || nextItem.depth > current.depth) {
        truncated = queueHead < queue.length || matched.length > limit;
        break;
      }
    }
  }

  matched.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (normalizedQuery) {
      if (a.entry.isDir !== b.entry.isDir) return a.entry.isDir ? 1 : -1;
    }
    if (a.entry.depth !== b.entry.depth) return a.entry.depth - b.entry.depth;
    if (normalizedQuery && a.entry.path.length !== b.entry.path.length) {
      return a.entry.path.length - b.entry.path.length;
    }
    return a.entry.path.localeCompare(b.entry.path);
  });

  if (matched.length > limit) {
    truncated = true;
  }

  return {
    paths: matched.slice(0, limit).map((item) => item.entry.path),
    truncated
  };
}
