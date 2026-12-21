import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { createHarnessServer } from "../server.js";

const execFileAsync = promisify(execFile);

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

describe("harness-server workspace.searchFiles RPC", () => {
  it("实时返回外部新添加与超过 3 层的深层文件，并按会话 worktree 隔离", async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-search-"));
    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, "README.md"), "# repo\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });

    const driver = createLocalDriver({
      workspaceRoot: repoDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(repoDir, { recursive: true, force: true });
    });

    const rpc = async <T = unknown>(method: string, params?: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      });
      return (await res.json()) as { result?: T; error?: { message: string } };
    };

    // 1. 初始只有 README.md，后续动态向主工作区添加深层文件后立即可被 workspace.searchFiles 发现
    const before = await rpc<{ paths: string[]; truncated: boolean }>("workspace.searchFiles", {
      query: "late-added"
    });
    expect(before.error).toBeUndefined();
    expect(before.result?.paths).toEqual([]);

    await fs.mkdir(path.join(repoDir, "lvl1", "lvl2", "lvl3", "lvl4"), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, "lvl1", "lvl2", "lvl3", "lvl4", "late-added.md"),
      "fresh",
      "utf8"
    );

    const after = await rpc<{ paths: string[]; truncated: boolean }>("workspace.searchFiles", {
      query: "late-added"
    });
    expect(after.error).toBeUndefined();
    expect(after.result?.paths).toEqual(["/lvl1/lvl2/lvl3/lvl4/late-added.md"]);

    // 2. worktree 会话检索绑定到自身 worktree 目录，与主目录互不串扰
    const created = await rpc<{ id: string; workspaceRoot: string }>("session.create", {
      title: "wt-search",
      useWorktree: true
    });
    expect(created.error).toBeUndefined();
    const wtSession = created.result!;

    await fs.writeFile(path.join(wtSession.workspaceRoot, "wt-only-note.txt"), "wt", "utf8");

    const wtSearch = await rpc<{ paths: string[]; truncated: boolean }>("workspace.searchFiles", {
      sessionId: wtSession.id,
      query: "wt-only"
    });
    expect(wtSearch.error).toBeUndefined();
    expect(wtSearch.result?.paths).toEqual(["/wt-only-note.txt"]);

    const mainSearch = await rpc<{ paths: string[]; truncated: boolean }>("workspace.searchFiles", {
      query: "wt-only"
    });
    expect(mainSearch.error).toBeUndefined();
    expect(mainSearch.result?.paths).toEqual([]);

    await rpc("session.delete", {
      sessionId: wtSession.id,
      removeWorktree: true,
      forceRemoveWorktree: true,
      deleteWorktreeBranch: true
    });
  }, 30_000);
});
