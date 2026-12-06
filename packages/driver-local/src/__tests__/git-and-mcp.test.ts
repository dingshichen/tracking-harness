import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkoutGitBranch,
  createGitWorktree,
  detectGitContext,
  inspectGitWorktree,
  listGitBranches,
  removeGitWorktree
} from "../index.js";
import {
  runGit,
  removeDirWithRetry,
  resources,
  makeTempWorkspace,
  createTrackedDriver,
  registerDriverCleanup
} from "./helpers/driver-local-helpers.js";

registerDriverCleanup();

describe("driver-local Git worktree, branches & project MCP config", () => {
  it("manages isolated Git Worktrees lifecycle, persistence, dirty guards, and cleanup (#105)", async () => {
    const nonGitRoot = await makeTempWorkspace();
    const repoRoot = await makeTempWorkspace();
    const dataDir = await makeTempWorkspace();

    await runGit(repoRoot, ["init"]);
    await runGit(repoRoot, ["config", "user.name", "Test Bot"]);
    await runGit(repoRoot, ["config", "user.email", "test@example.com"]);
    await fs.writeFile(path.join(repoRoot, "README.md"), "# Base Repo\n", "utf8");
    await runGit(repoRoot, ["add", "README.md"]);
    await runGit(repoRoot, ["commit", "-m", "init"]);
    await runGit(repoRoot, ["branch", "-M", "main"]);
    const subDir = path.join(repoRoot, "packages", "app");
    await fs.mkdir(subDir, { recursive: true });
    // 不保留 untracked 文件干扰 clean 判断
    await removeDirWithRetry(path.join(repoRoot, "packages"));

    const driver = createTrackedDriver({
      workspaceRoot: repoRoot,
      dbPath: path.join(dataDir, "harness-wt.db"),
      enableBrowser: false
    });

    let driverReopened: ReturnType<typeof createTrackedDriver> | null = null;
    try {
      const nonGitEnv = await driver.env.getEnvironmentInfo(nonGitRoot);
      expect(nonGitEnv.isGitRepo).toBe(false);
      expect(nonGitEnv.gitRepoRoot).toBeUndefined();

      const repoEnv = await driver.env.getEnvironmentInfo(repoRoot);
      expect(repoEnv.isGitRepo).toBe(true);
      expect(repoEnv.gitRepoRoot?.toLowerCase()).toBe(repoRoot.toLowerCase());
      expect(repoEnv.gitBranch).toBe("main");

      // 创建两个独立 Git Worktree，确保目录位于主仓库外且分支前缀生效
      const wt1 = await createGitWorktree(
        {
          workspaceRoot: repoRoot,
          sessionId: "sess-wt-alpha",
          title: "Alpha Feature",
          branchPrefix: "feat"
        },
        { dataDir }
      );
      const wt2 = await createGitWorktree(
        {
          workspaceRoot: repoRoot,
          sessionId: "sess-wt-beta",
          title: "Beta Feature",
          branchPrefix: "feat/"
        },
        { dataDir }
      );
      expect(wt1.branch.startsWith("feat/")).toBe(true);
      expect(wt2.branch.startsWith("feat/")).toBe(true);
      expect(wt1.path).not.toBe(wt2.path);
      expect(wt1.path.startsWith(dataDir)).toBe(true);
      expect(wt1.baseBranch).toBe("main");

      // SQLite 持久化与清除 worktree_json
      const now = new Date().toISOString();
      await driver.persistence.sessions.create({
        id: "sess-wt-alpha",
        title: "Alpha Feature",
        status: "idle",
        permissionMode: "accept_edits",
        workspaceRoot: wt1.path,
        worktree: wt1,
        lastSeq: 0,
        createdAt: now,
        updatedAt: now
      });
      await driver.close();

      driverReopened = createTrackedDriver({
        workspaceRoot: repoRoot,
        dbPath: path.join(dataDir, "harness-wt.db"),
        enableBrowser: false
      });
      const persisted = await driverReopened.persistence.sessions.get("sess-wt-alpha");
      expect(persisted?.worktree?.branch).toBe(wt1.branch);
      expect(persisted?.worktree?.path).toBe(wt1.path);

      // FS 多根隔离：wt1 与 wt2 写入同一相对路径互不干扰，且主仓库不受影响
      const wt1Fs = driverReopened.fs.withRootPath!(wt1.path);
      const wt2Fs = driverReopened.fs.withRootPath!(wt2.path);
      await wt1Fs.write("/shared.txt", "from wt1\n");
      await wt2Fs.write("/shared.txt", "from wt2\n");
      expect(await wt1Fs.read("/shared.txt")).toBe("from wt1\n");
      expect(await wt2Fs.read("/shared.txt")).toBe("from wt2\n");
      await expect(driverReopened.fs.read("/shared.txt")).rejects.toThrow();

      // dirty + 未合并提交检测及安全删除守卫
      const dirtyStatus = await inspectGitWorktree(wt1);
      expect(dirtyStatus.existsOnDisk).toBe(true);
      expect(dirtyStatus.dirty).toBe(true);
      expect(dirtyStatus.dirtyCount).toBeGreaterThanOrEqual(1);

      await expect(
        removeGitWorktree({
          worktree: wt1,
          force: false,
          deleteBranch: false
        })
      ).rejects.toThrow(/未提交/);

      await runGit(wt1.path, ["add", "shared.txt"]);
      await runGit(wt1.path, ["commit", "-m", "feat: commit alpha"]);
      const unmergedStatus = await inspectGitWorktree(wt1);
      expect(unmergedStatus.dirty).toBe(false);
      expect(unmergedStatus.unmergedCommits).toBe(1);
      expect(unmergedStatus.mergeCommand).toContain(`git merge --no-ff ${wt1.branch}`);

      await fs.writeFile(path.join(wt1.path, "uncommitted.tmp"), "wip\n", "utf8");
      const forcedRemove1 = await removeGitWorktree({
        worktree: wt1,
        force: true,
        deleteBranch: true
      });
      expect(forcedRemove1.removed).toBe(true);
      expect(forcedRemove1.branchDeleted).toBe(true);

      const forcedRemove2 = await removeGitWorktree({
        worktree: wt2,
        force: true,
        deleteBranch: true
      });
      expect(forcedRemove2.removed).toBe(true);
      expect(forcedRemove2.branchDeleted).toBe(true);

      // 磁盘与 git worktree list 零残留
      await expect(fs.access(wt1.path)).rejects.toThrow();
      await expect(fs.access(wt2.path)).rejects.toThrow();
      const wtList = await runGit(repoRoot, ["worktree", "list", "--porcelain"]);
      expect(wtList).not.toContain("sess-wt-alpha");
      expect(wtList).not.toContain("sess-wt-beta");
      expect((await detectGitContext(repoRoot)).isGitRepo).toBe(true);

      const cleared = await driverReopened.persistence.sessions.update("sess-wt-alpha", {
        workspaceRoot: repoRoot,
        worktree: null,
        updatedAt: new Date().toISOString()
      });
      expect(cleared.worktree).toBeUndefined();
    } finally {
      await driverReopened?.close().catch(() => {});
      await driver.close().catch(() => {});
    }
  }, 20_000);

  it("lists and checks out local Git branches safely with validation and conflict guards", async () => {
    const nonGitDir = await makeTempWorkspace();
    expect(await listGitBranches(nonGitDir)).toEqual({ isGitRepo: false, branches: [] });
    await expect(checkoutGitBranch(nonGitDir, "main")).rejects.toThrow("不是 Git 仓库");

    const repoDir = await makeTempWorkspace();
    await runGit(repoDir, ["init"]);
    await runGit(repoDir, ["config", "user.name", "Branch Tester"]);
    await runGit(repoDir, ["config", "user.email", "branch@example.com"]);
    await fs.writeFile(path.join(repoDir, "README.md"), "# Init\n", "utf8");
    await runGit(repoDir, ["add", "README.md"]);
    await runGit(repoDir, ["commit", "-m", "init"]);
    await runGit(repoDir, ["branch", "-M", "main"]);

    await runGit(repoDir, ["checkout", "-b", "feat/demo"]);
    await fs.writeFile(path.join(repoDir, "README.md"), "# Feat Demo\n", "utf8");
    await runGit(repoDir, ["add", "README.md"]);
    await runGit(repoDir, ["commit", "-m", "feat commit"]);

    const branchList = await listGitBranches(repoDir);
    expect(branchList.isGitRepo).toBe(true);
    expect(branchList.currentBranch).toBe("feat/demo");
    expect(branchList.branches[0]).toEqual({ name: "feat/demo", current: true });
    expect(branchList.branches.some((b) => b.name === "main" && !b.current)).toBe(true);

    // 幂等切换当前分支不抛错
    await expect(checkoutGitBranch(repoDir, "feat/demo")).resolves.toBeUndefined();

    // 拦截选项注入与不存在的分支
    await expect(checkoutGitBranch(repoDir, "--force")).rejects.toThrow("无效的 Git 分支名");
    await expect(checkoutGitBranch(repoDir, "missing-branch")).rejects.toThrow("不存在");

    // 切换至 main 成功并更新环境信息
    const driver = createTrackedDriver({
      workspaceRoot: repoDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const nextEnv = await driver.env.checkoutGitBranch!(repoDir, "main");
    expect(nextEnv.gitBranch).toBe("main");

    // 未提交修改冲突时阻止切换并透出错误
    await fs.writeFile(path.join(repoDir, "README.md"), "# Uncommitted conflict\n", "utf8");
    await expect(driver.env.checkoutGitBranch!(repoDir, "feat/demo")).rejects.toThrow("切换分支");
  }, 20_000);

  it("loads .tracking-harness/mcp.json safely, handles missing files, rejects plaintext secrets and symlink escapes (#208)", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-local-mcp-208-"));
    resources.trackDir(base);
    const ws = path.join(base, "ws");
    const outside = path.join(base, "outside-secret.json");
    await fs.mkdir(ws, { recursive: true });
    await fs.writeFile(outside, JSON.stringify({ mcpServers: [] }), "utf8");

    const driver = createTrackedDriver({
      workspaceRoot: ws,
      dbPath: ":memory:",
      enableBrowser: false
    });

    // 1. 缺少文件时不报错
    const missing = await driver.env.loadWorkspaceMcpConfig!(ws);
    expect(missing.exists).toBe(false);
    expect(missing.servers).toEqual([]);
    expect(missing.issues).toEqual([]);

    // 2. 合法配置 + 明文凭据过滤
    await fs.mkdir(path.join(ws, ".tracking-harness"), { recursive: true });
    await fs.writeFile(
      path.join(ws, ".tracking-harness", "mcp.json"),
      JSON.stringify({
        mcpServers: [
          {
            id: "proj-c7",
            name: "Project Context7",
            transport: "stdio",
            command: "npx",
            args: ["-y", "@upstash/context7-mcp"],
            env: {
              CONTEXT7_API_KEY: "${CONTEXT7_API_KEY}",
              BAD_SECRET: "sk-local-plain-secret-208"
            }
          }
        ]
      }),
      "utf8"
    );

    const loaded = await driver.env.loadWorkspaceMcpConfig!(ws);
    expect(loaded.exists).toBe(true);
    expect(loaded.servers).toHaveLength(1);
    expect(loaded.servers[0]?.scope).toBe("project");
    expect(loaded.servers[0]?.env).toEqual({
      CONTEXT7_API_KEY: "${CONTEXT7_API_KEY}"
    });
    expect(loaded.issues.some((i: { code: string }) => i.code === "plaintext_secret_rejected")).toBe(
      true
    );
    expect(loaded.issues.map((i: { message: string }) => i.message).join("\n")).not.toContain(
      "sk-local-plain-secret-208"
    );

    // 3. 非法 JSON 容错
    await fs.writeFile(path.join(ws, ".tracking-harness", "mcp.json"), "{ invalid", "utf8");
    const badJson = await driver.env.loadWorkspaceMcpConfig!(ws);
    expect(badJson.exists).toBe(true);
    expect(badJson.issues[0]?.code).toBe("invalid_json");

    // 4. 符号链接逃逸工作区外必须拦截（Windows 无权限时降级跳过）
    await fs.rm(path.join(ws, ".tracking-harness", "mcp.json"), { force: true });
    let symlinkCreated = false;
    try {
      await fs.symlink(outside, path.join(ws, ".tracking-harness", "mcp.json"));
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      const escaped = await driver.env.loadWorkspaceMcpConfig!(ws);
      expect(escaped.servers).toEqual([]);
      expect(escaped.issues[0]?.code).toBe("read_error");
    }
  });
});
