import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  normalizeWorktreeBranchPrefix,
  type CreateGitWorktreeOptions,
  type GitBranchInfo,
  type GitBranchList,
  type RemoveGitWorktreeOptions,
  type RemoveGitWorktreeResult,
  type SessionWorktreeInfo,
  type SessionWorktreeStatus
} from "@tracking-harness/protocol";
import { isPathSameOrInside } from "./storage-stats.js";

const execFileAsync = promisify(execFile);

export interface DetectedGitContext {
  isGitRepo: boolean;
  repoRoot?: string;
  worktreeRoot?: string;
  gitBranch?: string;
  gitDirtyCount?: number;
}

export interface WorktreeStorageOptions {
  dataDir?: string;
  homeDir?: string;
  useTempDir?: boolean;
}

function buildBranchSlugFromTitle(title?: string): string {
  const cleanTitle = String(title ?? "").trim();
  if (!cleanTitle || cleanTitle === "新对话" || cleanTitle === "New conversation") {
    return "session";
  }
  const slug = cleanTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/, "");
  return slug || "session";
}

function sanitizeDirSegment(value: string): string {
  return (
    value
      .replaceAll("/", "-")
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "worktree"
  );
}

function buildMergeGuideCommand(branch: string, baseBranch?: string): string {
  const cleanBase = baseBranch?.trim();
  if (cleanBase && cleanBase !== "HEAD" && !/^[0-9a-f]{7,40}$/i.test(cleanBase)) {
    return `git checkout ${cleanBase} && git merge --no-ff ${branch}`;
  }
  return `git merge --no-ff ${branch}`;
}

async function execGit(args: string[], cwd: string, timeout = 8000): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    timeout,
    windowsHide: true
  });
  return stdout;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function gitRefExists(repoRoot: string, ref: string): Promise<boolean> {
  try {
    await execGit(["show-ref", "--verify", "--quiet", ref], repoRoot, 3000);
    return true;
  } catch {
    return false;
  }
}

async function gitRevExists(repoRoot: string, rev: string): Promise<boolean> {
  try {
    await execGit(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], repoRoot, 3000);
    return true;
  } catch {
    return false;
  }
}

/**
 * 探测指定工作区目录的 Git 仓库上下文（主仓库根目录、当前分支及未提交变更计数）。
 * @author ding.shichen
 */
export async function detectGitContext(activeRoot: string): Promise<DetectedGitContext> {
  const resolved = path.resolve(activeRoot);
  if (!(await pathExists(resolved))) {
    return { isGitRepo: false };
  }

  let insideOut = "";
  try {
    insideOut = await execGit(
      ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-common-dir"],
      resolved,
      3000
    );
  } catch {
    return { isGitRepo: false };
  }

  const lines = insideOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines[0] !== "true" || !lines[1]) {
    return { isGitRepo: false };
  }

  const worktreeRoot = path.resolve(lines[1]);
  const rawCommonDir = lines[2];
  let repoRoot = worktreeRoot;
  if (rawCommonDir) {
    const absCommon = path.isAbsolute(rawCommonDir)
      ? path.resolve(rawCommonDir)
      : path.resolve(resolved, rawCommonDir);
    if (path.basename(absCommon).toLowerCase() === ".git") {
      repoRoot = path.dirname(absCommon);
    }
  }

  let gitBranch: string | undefined;
  let gitDirtyCount: number | undefined;
  let needFallbackBranch = false;
  try {
    // 使用单次 `git status --porcelain=v1 -b` 同时获取分支名与变更计数，避免串行多次派生 git 子进程
    const statusOut = await execGit(["status", "--porcelain=v1", "-b"], resolved, 3000);
    const statusLines = statusOut.split(/\r?\n/).filter((l) => l.length > 0);
    const header = statusLines[0];
    if (header && header.startsWith("## ")) {
      const branchSpec = header.slice(3).trim();
      const unbornMatch = branchSpec.match(/^(?:No commits yet on|Initial commit on)\s+(.+)$/);
      if (unbornMatch?.[1]) {
        gitBranch = unbornMatch[1].trim() || undefined;
      } else if (branchSpec.startsWith("HEAD (no branch)")) {
        needFallbackBranch = true;
      } else {
        const trackingIdx = branchSpec.indexOf("...");
        const rawBranch = (trackingIdx >= 0 ? branchSpec.slice(0, trackingIdx) : branchSpec).trim();
        gitBranch = rawBranch || undefined;
      }
      gitDirtyCount = statusLines.slice(1).filter((l) => l.trim().length > 0).length;
    } else {
      needFallbackBranch = true;
      gitDirtyCount = statusLines.filter((l) => l.trim().length > 0).length;
    }
  } catch {
    needFallbackBranch = true;
    gitDirtyCount = undefined;
  }

  if (needFallbackBranch) {
    try {
      const symbolic = await execGit(["symbolic-ref", "--quiet", "--short", "HEAD"], resolved, 3000);
      gitBranch = symbolic.trim() || undefined;
    } catch {
      try {
        const abbrev = await execGit(["rev-parse", "--abbrev-ref", "HEAD"], resolved, 3000);
        gitBranch = abbrev.trim() || undefined;
      } catch {
        gitBranch = undefined;
      }
    }
  }

  return {
    isGitRepo: true,
    repoRoot,
    worktreeRoot,
    gitBranch,
    gitDirtyCount
  };
}

/**
 * 解析独立 Worktree 存放基目录，确保隔离在主 Git 仓库目录之外，避免污染 `git status`。
 * @author ding.shichen
 */
export function resolveWorktreesBaseDir(
  repoRoot: string,
  options: WorktreeStorageOptions = {}
): string {
  const resolvedRepo = path.resolve(repoRoot);
  if (options.useTempDir) {
    return path.join(os.tmpdir(), "tracking-harness-worktrees");
  }

  const candidates = [
    options.dataDir ? path.join(path.resolve(options.dataDir), "worktrees") : null,
    options.homeDir
      ? path.join(path.resolve(options.homeDir), ".tracking-harness", "worktrees")
      : null
  ].filter((c): c is string => Boolean(c));

  for (const candidate of candidates) {
    if (!isPathSameOrInside(resolvedRepo, candidate)) {
      return candidate;
    }
  }

  return path.join(os.tmpdir(), "tracking-harness-worktrees");
}

/**
 * 为指定会话创建独立的 Git Worktree 与隔离分支。
 * @author ding.shichen
 */
export async function createGitWorktree(
  options: CreateGitWorktreeOptions,
  storageOptions: WorktreeStorageOptions = {}
): Promise<SessionWorktreeInfo> {
  const ctx = await detectGitContext(options.workspaceRoot);
  if (!ctx.isGitRepo || !ctx.repoRoot) {
    throw new Error("当前工作区不是 Git 仓库，无法创建独立 Git Worktree。");
  }
  const repoRoot = ctx.repoRoot;

  if (!(await gitRevExists(repoRoot, "HEAD"))) {
    throw new Error("当前 Git 仓库尚无任何提交（HEAD），请先完成首次提交后再创建独立 Worktree。");
  }

  let baseBranch: string | undefined;
  try {
    baseBranch = (await execGit(["symbolic-ref", "--quiet", "--short", "HEAD"], repoRoot, 3000)).trim();
  } catch {
    baseBranch = ctx.gitBranch;
  }

  let branchName: string;
  if (options.branchName?.trim()) {
    const requested = options.branchName.trim();
    try {
      await execGit(["check-ref-format", "--branch", requested], repoRoot, 3000);
    } catch {
      throw new Error(`无效的 Git 分支名：${requested}`);
    }
    if (await gitRefExists(repoRoot, `refs/heads/${requested}`)) {
      throw new Error(`分支 "${requested}" 已存在，请更换分支名称后重试。`);
    }
    branchName = requested;
  } else {
    const prefix = normalizeWorktreeBranchPrefix(options.branchPrefix);
    const titleSlug = buildBranchSlugFromTitle(options.title);
    const shortId = options.sessionId.replace(/[^a-zA-Z0-9]/g, "").slice(-8) || crypto.randomBytes(3).toString("hex");
    const baseName = `${prefix}${titleSlug}-${shortId}`;
    let candidate = baseName;
    let suffix = 2;
    while (await gitRefExists(repoRoot, `refs/heads/${candidate}`)) {
      candidate = suffix <= 20 ? `${baseName}-${suffix}` : `${baseName}-${crypto.randomBytes(2).toString("hex")}`;
      suffix += 1;
    }
    branchName = candidate;
  }

  const baseDir = resolveWorktreesBaseDir(repoRoot, storageOptions);
  const repoHash = crypto.createHash("sha256").update(repoRoot).digest("hex").slice(0, 8);
  const repoBucket = path.join(baseDir, `${sanitizeDirSegment(path.basename(repoRoot))}-${repoHash}`);
  await fs.mkdir(repoBucket, { recursive: true });

  const dirBase = sanitizeDirSegment(branchName);
  let worktreePath = path.join(repoBucket, dirBase);
  if (await pathExists(worktreePath)) {
    worktreePath = path.join(repoBucket, `${dirBase}-${crypto.randomBytes(3).toString("hex")}`);
  }

  await execGit(["worktree", "add", "-b", branchName, worktreePath, "HEAD"], repoRoot, 15_000);

  return {
    path: worktreePath,
    branch: branchName,
    repoRoot,
    baseBranch,
    createdAt: new Date().toISOString()
  };
}

/**
 * 检查会话绑定的 Git Worktree 磁盘状态、未提交变更与未合并提交数，并生成合并引导命令。
 * @author ding.shichen
 */
export async function inspectGitWorktree(
  worktree: SessionWorktreeInfo
): Promise<SessionWorktreeStatus> {
  const existsOnDisk = await pathExists(worktree.path);
  const mergeCommand = buildMergeGuideCommand(worktree.branch, worktree.baseBranch);

  if (!existsOnDisk) {
    return {
      hasWorktree: true,
      existsOnDisk: false,
      path: worktree.path,
      branch: worktree.branch,
      repoRoot: worktree.repoRoot,
      baseBranch: worktree.baseBranch,
      dirty: false,
      dirtyCount: 0,
      unmergedCommits: 0,
      mergeCommand
    };
  }

  let dirtyCount = 0;
  try {
    const statusOut = await execGit(["status", "--porcelain"], worktree.path, 4000);
    dirtyCount = statusOut.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  } catch {
    dirtyCount = 0;
  }

  let unmergedCommits = 0;
  try {
    let compareRef: string | undefined;
    if (worktree.baseBranch && (await gitRevExists(worktree.repoRoot, worktree.baseBranch))) {
      compareRef = worktree.baseBranch;
    } else if (await gitRevExists(worktree.repoRoot, "HEAD")) {
      compareRef = (await execGit(["rev-parse", "HEAD"], worktree.repoRoot, 3000)).trim();
    }
    if (compareRef) {
      const countOut = await execGit(
        ["rev-list", "--count", `${compareRef}..HEAD`],
        worktree.path,
        4000
      );
      const parsed = Number.parseInt(countOut.trim(), 10);
      unmergedCommits = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    }
  } catch {
    unmergedCommits = 0;
  }

  return {
    hasWorktree: true,
    existsOnDisk: true,
    path: worktree.path,
    branch: worktree.branch,
    repoRoot: worktree.repoRoot,
    baseBranch: worktree.baseBranch,
    dirty: dirtyCount > 0,
    dirtyCount,
    unmergedCommits,
    mergeCommand
  };
}

/**
 * 安全移除会话绑定的 Git Worktree 并执行 `git worktree prune`，可选强制丢弃变更与删除本地分支。
 * @author ding.shichen
 */
export async function removeGitWorktree(
  options: RemoveGitWorktreeOptions
): Promise<RemoveGitWorktreeResult> {
  const { worktree, force = false, deleteBranch = false } = options;

  if (!force) {
    const status = await inspectGitWorktree(worktree);
    if (status.existsOnDisk && status.dirty) {
      throw new Error(
        `Worktree 存在 ${status.dirtyCount} 项未提交变更，请先提交、合并或勾选强制清理后再移除。`
      );
    }
  }

  const repoExists = await pathExists(worktree.repoRoot);
  if (await pathExists(worktree.path)) {
    let removed = false;
    let lastError: unknown = null;
    if (repoExists) {
      const removeArgs = force
        ? ["worktree", "remove", "--force", worktree.path]
        : ["worktree", "remove", worktree.path];
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await execGit(removeArgs, worktree.repoRoot, 15_000);
          removed = !(await pathExists(worktree.path));
          if (removed) break;
        } catch (err) {
          lastError = err;
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
      }
    }

    if (!removed && (force || !repoExists)) {
      await fs.rm(worktree.path, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200
      });
      removed = !(await pathExists(worktree.path));
    }

    if (!removed) {
      const detail = lastError instanceof Error ? lastError.message : String(lastError ?? "");
      throw new Error(`清理 Git Worktree 失败：${detail || worktree.path}`);
    }
  }

  if (repoExists) {
    await execGit(["worktree", "prune"], worktree.repoRoot, 8000).catch(() => {});
  }

  const parentBucket = path.dirname(worktree.path);
  try {
    const remaining = await fs.readdir(parentBucket);
    if (remaining.length === 0) {
      await fs.rmdir(parentBucket);
    }
  } catch {
    // 忽略空桶目录清理异常
  }

  let branchDeleted = false;
  if (deleteBranch && repoExists && (await gitRefExists(worktree.repoRoot, `refs/heads/${worktree.branch}`))) {
    try {
      await execGit(["branch", force ? "-D" : "-d", worktree.branch], worktree.repoRoot, 5000);
      branchDeleted = true;
    } catch (err) {
      if (!force) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`删除本地分支 "${worktree.branch}" 失败（可能存在未合并提交）：${msg}`);
      }
    }
  }

  return { removed: true, branchDeleted };
}

/**
 * 列出工作区所属 Git 仓库的本地分支，按最近提交倒序并将当前分支置顶。
 * @author ding.shichen
 */
export async function listGitBranches(activeRoot: string): Promise<GitBranchList> {
  const resolved = path.resolve(activeRoot);
  const ctx = await detectGitContext(resolved);
  if (!ctx.isGitRepo) {
    return { isGitRepo: false, branches: [] };
  }

  let rawBranches: string[] = [];
  try {
    const out = await execGit(
      ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"],
      resolved,
      4000
    );
    rawBranches = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    rawBranches = [];
  }

  const seen = new Set<string>();
  const ordered: string[] = [];
  if (ctx.gitBranch && rawBranches.includes(ctx.gitBranch)) {
    seen.add(ctx.gitBranch);
    ordered.push(ctx.gitBranch);
  }
  for (const name of rawBranches) {
    if (seen.has(name)) continue;
    seen.add(name);
    ordered.push(name);
  }

  const branches: GitBranchInfo[] = ordered.map((name) => ({
    name,
    current: Boolean(ctx.gitBranch && name === ctx.gitBranch)
  }));

  return {
    isGitRepo: true,
    ...(ctx.gitBranch ? { currentBranch: ctx.gitBranch } : {}),
    branches
  };
}

/**
 * 在指定工作区目录切换 Git 本地分支（仅支持已存在的本地分支，拒绝选项注入与非法分支名）。
 * @author ding.shichen
 */
export async function checkoutGitBranch(activeRoot: string, branch: string): Promise<void> {
  const target = branch.trim();
  if (!target || target.startsWith("-")) {
    throw new Error(`无效的 Git 分支名：${branch}`);
  }

  const resolved = path.resolve(activeRoot);
  const ctx = await detectGitContext(resolved);
  if (!ctx.isGitRepo) {
    throw new Error("当前工作区不是 Git 仓库，无法切换分支。");
  }

  try {
    await execGit(["check-ref-format", "--branch", target], resolved, 3000);
  } catch {
    throw new Error(`无效的 Git 分支名：${target}`);
  }

  if (!(await gitRefExists(resolved, `refs/heads/${target}`))) {
    throw new Error(`本地分支 "${target}" 不存在。`);
  }

  if (ctx.gitBranch === target) {
    return;
  }

  try {
    await execGit(["checkout", target], resolved, 10_000);
  } catch (err) {
    const stderr =
      typeof err === "object" && err !== null && "stderr" in err
        ? String((err as { stderr?: unknown }).stderr ?? "").trim()
        : "";
    const detail = stderr || (err instanceof Error ? err.message : String(err));
    throw new Error(`切换分支 "${target}" 失败：${detail}`);
  }
}
