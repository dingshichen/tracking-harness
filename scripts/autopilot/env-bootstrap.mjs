/**
 * 环境自举、文件互斥锁与隔离 git worktree 管理工具。
 * 解决 Windows 下用户目录工具链（node / pnpm / cargo / gh）路径探测与主工作区零干扰问题。
 *
 * @author ding.shichen
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const LOCK_FILE = path.join(REPO_ROOT, ".tracking-harness", "autopilot.lock");
export const WORKTREES_DIR = path.join(REPO_ROOT, ".worktrees");

const HOME = os.homedir();

/**
 * 收集本机常见工具链目录并拼入 PATH，确保定时任务与子进程都能找到 node/pnpm/cargo/gh/python。
 */
export function buildEnhancedEnv(extra = {}) {
  const candidates = [
    path.dirname(process.execPath),
    path.join(HOME, "Tools", "node", "node-v23.9.0-win-x64"),
    path.join(HOME, "AppData", "Local", "nvs", "default"),
    path.join(HOME, "AppData", "Local", "nvs"),
    path.join(HOME, "AppData", "Local", "pnpm"),
    path.join(HOME, "AppData", "Roaming", "npm"),
    path.join(HOME, ".cargo", "bin"),
    path.join(HOME, "AppData", "Local", "Programs", "GitHub CLI"),
    path.join(HOME, "scoop", "shims"),
    "C:\\Program Files\\GitHub CLI",
    "C:\\Program Files (x86)\\GitHub CLI",
    "D:\\Application\\Git\\Git\\cmd",
    "D:\\Application\\Python\\3.13.3",
    "D:\\Application\\Python\\3.13.3\\Scripts"
  ];

  const currentParts = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const merged = [];
  const seen = new Set();

  for (const dir of [...candidates, ...currentParts]) {
    if (!dir) continue;
    const norm = dir.toLowerCase();
    if (seen.has(norm)) continue;
    try {
      if (fs.existsSync(dir)) {
        seen.add(norm);
        merged.push(dir);
      }
    } catch {
      // 忽略受限目录
    }
  }

  return {
    ...process.env,
    PATH: merged.join(path.delimiter),
    ...extra
  };
}

export function resolveCommand(name, env = buildEnhancedEnv()) {
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  const res = spawnSync(cmd, [name], { env, encoding: "utf8" });
  if (res.status === 0 && res.stdout) {
    return res.stdout.trim().split(/\r?\n/)[0].trim();
  }
  return null;
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function acquireLock(owner = "autopilot", staleMinutes = 120) {
  fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
  if (fs.existsSync(LOCK_FILE)) {
    try {
      const existing = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
      const ageMs = Date.now() - Date.parse(existing.createdAt || 0);
      const alive = isProcessAlive(existing.pid);
      if (alive && ageMs < staleMinutes * 60_000) {
        return { acquired: false, holder: existing };
      }
    } catch {
      // 损坏锁文件直接覆盖
    }
  }
  const payload = {
    pid: process.pid,
    owner,
    createdAt: new Date().toISOString()
  };
  fs.writeFileSync(LOCK_FILE, JSON.stringify(payload, null, 2), "utf8");
  return { acquired: true, holder: payload };
}

export function releaseLock() {
  try {
    if (fs.existsSync(LOCK_FILE)) {
      fs.unlinkSync(LOCK_FILE);
    }
  } catch {
    // 忽略清理异常
  }
}

export function slugify(text, maxLen = 36) {
  const clean = String(text || "task")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
  return clean || "fix";
}

export function runGit(args, cwd = REPO_ROOT, env = buildEnhancedEnv()) {
  const res = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} 失败 (exit=${res.status}): ${(res.stderr || res.stdout || "").trim()}`);
  }
  return (res.stdout || "").trim();
}

/**
 * 为指定 Issue 创建隔离的 git worktree 与分支，并复用 node_modules 或快速链接以保障可构建。
 */
export function createIssueWorktree({ iid, slug = "fix", baseRef = "origin/main", existingBranch = "" }) {
  const env = buildEnhancedEnv();
  fs.mkdirSync(WORKTREES_DIR, { recursive: true });

  const branchName = existingBranch || `auto/issue-${iid}-${slugify(slug)}`;
  const worktreePath = path.join(WORKTREES_DIR, `issue-${iid}`);

  // 刷新远端主分支（允许离线降级到本地 main）
  let effectiveBase = baseRef;
  try {
    runGit(["fetch", "origin", "--prune"], REPO_ROOT, env);
  } catch {
    effectiveBase = "main";
  }

  if (fs.existsSync(worktreePath)) {
    return {
      worktreePath,
      branchName,
      reused: true
    };
  }

  const branchCheck = spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], {
    cwd: REPO_ROOT,
    env
  });
  const remoteBranchCheck = spawnSync(
    "git",
    ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${branchName}`],
    { cwd: REPO_ROOT, env }
  );

  if (branchCheck.status === 0) {
    runGit(["worktree", "add", worktreePath, branchName], REPO_ROOT, env);
  } else if (remoteBranchCheck.status === 0) {
    runGit(["worktree", "add", "-b", branchName, worktreePath, `origin/${branchName}`], REPO_ROOT, env);
  } else {
    runGit(["worktree", "add", "-b", branchName, worktreePath, effectiveBase], REPO_ROOT, env);
  }

  return {
    worktreePath,
    branchName,
    reused: false
  };
}

export function removeIssueWorktree(iid, deleteBranch = false, branchName = "") {
  const env = buildEnhancedEnv();
  const worktreePath = path.join(WORKTREES_DIR, `issue-${iid}`);
  if (fs.existsSync(worktreePath)) {
    const res = spawnSync("git", ["worktree", "remove", "--force", worktreePath], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8"
    });
    if (res.status !== 0 && fs.existsSync(worktreePath)) {
      fs.rmSync(worktreePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
    }
  }
  runGit(["worktree", "prune"], REPO_ROOT, env);
  if (deleteBranch) {
    const branches = new Set(
      runGit(["branch", "--list", `auto/issue-${iid}-*`], REPO_ROOT, env)
        .split(/\r?\n/)
        .map((s) => s.replace(/^\*\s*/, "").trim())
        .filter(Boolean)
    );
    if (branchName && branchName.trim()) {
      branches.add(branchName.trim());
    }
    for (const b of branches) {
      spawnSync("git", ["branch", "-D", b], { cwd: REPO_ROOT, env });
    }
  }
  return { removed: true, worktreePath };
}

/**
 * 将远程 origin/main 分支合并同步到本地 main 分支。
 */
export function syncLocalMain({ remote = "origin", branch = "main" } = {}) {
  const env = buildEnhancedEnv();
  runGit(["fetch", remote, branch, "--prune"], REPO_ROOT, env);

  const remoteRef = `${remote}/${branch}`;
  const currentBranch = runGit(["rev-parse", "--abbrev-ref", "HEAD"], REPO_ROOT, env);
  const beforeSha = runGit(["rev-parse", branch], REPO_ROOT, env);
  const remoteSha = runGit(["rev-parse", remoteRef], REPO_ROOT, env);

  if (beforeSha === remoteSha) {
    return {
      ok: true,
      synced: true,
      status: "up-to-date",
      currentBranch,
      beforeSha,
      afterSha: beforeSha,
      remoteSha
    };
  }

  // 若主工作区不在 main 分支，先尝试通过 fetch refspec 直接快进本地 main 引用
  if (currentBranch !== branch) {
    const ffRes = spawnSync("git", ["fetch", remote, `${branch}:${branch}`], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8"
    });
    if (ffRes.status === 0) {
      const afterSha = runGit(["rev-parse", branch], REPO_ROOT, env);
      return {
        ok: true,
        synced: true,
        status: "fast-forwarded",
        currentBranch,
        beforeSha,
        afterSha,
        remoteSha
      };
    }
    // 尝试切换到 main 分支执行合并
    runGit(["checkout", branch], REPO_ROOT, env);
  }

  const ffMerge = spawnSync("git", ["merge", "--ff-only", remoteRef], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8"
  });
  if (ffMerge.status === 0) {
    const afterSha = runGit(["rev-parse", "HEAD"], REPO_ROOT, env);
    return {
      ok: true,
      synced: true,
      status: "fast-forwarded",
      currentBranch: branch,
      beforeSha,
      afterSha,
      remoteSha
    };
  }

  // 非快进场景下执行常规合并
  runGit(["merge", "--no-edit", remoteRef], REPO_ROOT, env);
  const afterSha = runGit(["rev-parse", "HEAD"], REPO_ROOT, env);
  return {
    ok: true,
    synced: true,
    status: "merged",
    currentBranch: branch,
    beforeSha,
    afterSha,
    remoteSha
  };
}

function getFlagValue(rest, names) {
  for (const flag of names) {
    const idx = rest.indexOf(flag);
    if (idx >= 0 && rest[idx + 1] !== undefined) {
      return rest[idx + 1];
    }
  }
  return "";
}

function cliMain() {
  const [cmd, ...rest] = process.argv.slice(2);
  const env = buildEnhancedEnv();

  if (cmd === "doctor") {
    const tools = ["node", "pnpm", "git", "python", "cargo", "rustc", "gh", "docker"];
    const found = {};
    for (const t of tools) {
      found[t] = resolveCommand(t, env);
    }
    console.log(
      JSON.stringify(
        {
          repoRoot: REPO_ROOT,
          platform: process.platform,
          nodeVersion: process.version,
          tools: found,
          lockPresent: fs.existsSync(LOCK_FILE)
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === "worktree-create") {
    const iidArg = getFlagValue(rest, ["--number", "--iid"]);
    const slug = getFlagValue(rest, ["--slug"]) || "fix";
    const existingBranch = getFlagValue(rest, ["--branch"]);
    if (!iidArg) {
      throw new Error("缺少参数 --number <number>");
    }
    const res = createIssueWorktree({ iid: iidArg, slug, existingBranch });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "worktree-remove") {
    const iidArg = getFlagValue(rest, ["--number", "--iid"]);
    const branchName = getFlagValue(rest, ["--branch"]);
    const deleteBranch = rest.includes("--delete-branch");
    if (!iidArg) {
      throw new Error("缺少参数 --number <number>");
    }
    const res = removeIssueWorktree(iidArg, deleteBranch, branchName);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "sync-main") {
    const remoteIdx = rest.indexOf("--remote");
    const remote = remoteIdx >= 0 ? rest[remoteIdx + 1] : "origin";
    const branchIdx = rest.indexOf("--branch");
    const branch = branchIdx >= 0 ? rest[branchIdx + 1] : "main";
    const res = syncLocalMain({ remote, branch });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "lock-status") {
    if (!fs.existsSync(LOCK_FILE)) {
      console.log(JSON.stringify({ locked: false }, null, 2));
      return;
    }
    const holder = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
    console.log(JSON.stringify({ locked: isProcessAlive(holder.pid), holder }, null, 2));
    return;
  }

  console.error("用法: node scripts/autopilot/env-bootstrap.mjs <doctor|worktree-create|worktree-remove|sync-main|lock-status>");
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    cliMain();
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    process.exit(1);
  }
}
