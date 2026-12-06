import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createLocalDriver } from "@tracking-harness/driver-local";
import type { JsonRpcResponse, PtyHandle } from "@tracking-harness/protocol";
import { createHarnessServer } from "../index.js";
import { execFileAsync, cleanups, registerServerCleanup } from "./helpers/harness-server-helpers.js";

registerServerCleanup();

describe("harness-server multi-terminal PTY & Git Worktree isolation", () => {
  it("supports multi-terminal PTY creation, reuse with buffer replay, close, session cleanup, and legacy path (#100)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-pty-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });

    interface FakePtyRecord {
      id: string;
      writes: string[];
      resizes: Array<{ cols: number; rows: number }>;
      killed: boolean;
      emitData: (chunk: string) => void;
      emitExit: (code?: number) => void;
    }
    const spawned: FakePtyRecord[] = [];
    let ptySeq = 0;
    driver.shell.spawnPty = async () => {
      const id = `fake_pty_${++ptySeq}`;
      const dataListeners = new Set<(d: string) => void>();
      const exitListeners = new Set<(code: number) => void>();
      const rec: FakePtyRecord = {
        id,
        writes: [],
        resizes: [],
        killed: false,
        emitData: (chunk) => dataListeners.forEach((cb) => cb(chunk)),
        emitExit: (code = 0) => exitListeners.forEach((cb) => cb(code))
      };
      spawned.push(rec);
      const handle: PtyHandle = {
        id,
        write: (d) => {
          rec.writes.push(d);
          rec.emitData(`[${id}] ${d}`);
        },
        resize: (cols, rows) => {
          rec.resizes.push({ cols, rows });
        },
        kill: () => {
          if (!rec.killed) {
            rec.killed = true;
            rec.emitExit(0);
          }
        },
        onData: (cb) => {
          dataListeners.add(cb);
          return () => dataListeners.delete(cb);
        },
        onExit: (cb) => {
          exitListeners.add(cb);
          return () => exitListeners.delete(cb);
        }
      };
      return handle;
    };

    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");
    const wsBase = baseUrl.replace("http://", "ws://");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    let rpcSeq = 1;
    const rpc = async (method: string, params: unknown = {}) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: rpcSeq++, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    const sessA = (await rpc("session.create", { title: "Term Session A" })).result as { id: string };
    const sessB = (await rpc("session.create", { title: "Term Session B" })).result as { id: string };

    // 1. 同会话并发连接两个独立 terminalId
    const ws1 = new WebSocket(`${wsBase}/ws/terminal/${sessA.id}/term_one`);
    const ws2 = new WebSocket(`${wsBase}/ws/terminal/${sessA.id}/term_two`);
    const logs1: string[] = [];
    const logs2: string[] = [];
    ws1.on("message", (d) => logs1.push(d.toString()));
    ws2.on("message", (d) => logs2.push(d.toString()));

    await Promise.all([
      new Promise<void>((resolve, reject) => {
        ws1.once("open", () => resolve());
        ws1.once("error", reject);
      }),
      new Promise<void>((resolve, reject) => {
        ws2.once("open", () => resolve());
        ws2.once("error", reject);
      })
    ]);

    expect(spawned).toHaveLength(2);
    ws1.send(JSON.stringify({ type: "resize", cols: 110, rows: 32 }));
    ws1.send(JSON.stringify({ type: "input", data: "echo one\n" }));
    ws2.send(JSON.stringify({ type: "input", data: "echo two\n" }));

    await new Promise((r) => setTimeout(r, 80));
    expect(logs1.join("")).toContain("[fake_pty_1] echo one");
    expect(logs1.join("")).not.toContain("echo two");
    expect(logs2.join("")).toContain("[fake_pty_2] echo two");
    expect(logs2.join("")).not.toContain("echo one");
    expect(spawned[0]!.resizes).toContainEqual({ cols: 110, rows: 32 });

    // 2. 断开 WS 不杀死命名 PTY，重连后复用同一个 PTY 并回放输出缓冲
    ws1.close();
    await new Promise((r) => setTimeout(r, 60));
    expect(spawned[0]!.killed).toBe(false);

    const ws1Reconnected = new WebSocket(`${wsBase}/ws/terminal/${sessA.id}/term_one`);
    const replayLogs: string[] = [];
    ws1Reconnected.on("message", (d) => replayLogs.push(d.toString()));
    await new Promise<void>((resolve, reject) => {
      ws1Reconnected.once("open", () => resolve());
      ws1Reconnected.once("error", reject);
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(spawned).toHaveLength(2);
    expect(replayLogs.join("")).toContain("[fake_pty_1] echo one");

    // 发送 clear 帧清除重连回放缓冲
    ws1Reconnected.send(JSON.stringify({ type: "clear" }));
    await new Promise((r) => setTimeout(r, 40));

    // 3. terminal.list / terminal.rename / terminal.close 闭环
    const listRes = (await rpc("terminal.list", { sessionId: sessA.id })).result as Array<{
      terminalId: string;
      title: string;
      alive: boolean;
    }>;
    expect(listRes.map((t) => t.terminalId)).toEqual(["term_one", "term_two"]);

    const renamed = (
      await rpc("terminal.rename", {
        sessionId: sessA.id,
        terminalId: "term_one",
        title: "Dev Server"
      })
    ).result as { title: string };
    expect(renamed.title).toBe("Dev Server");

    const ws1ClosedPromise = new Promise<void>((resolve) => {
      if (ws1Reconnected.readyState === WebSocket.CLOSED) resolve();
      else ws1Reconnected.once("close", () => resolve());
    });
    const closedRes = (
      await rpc("terminal.close", { sessionId: sessA.id, terminalId: "term_one" })
    ).result as { closed: boolean };
    expect(closedRes.closed).toBe(true);
    await ws1ClosedPromise;
    expect(spawned[0]!.killed).toBe(true);
    expect(spawned[1]!.killed).toBe(false);

    const listAfterClose = (await rpc("terminal.list", { sessionId: sessA.id })).result as Array<{
      terminalId: string;
    }>;
    expect(listAfterClose.map((t) => t.terminalId)).toEqual(["term_two"]);

    // 4. 删除会话时自动关闭其全部关联 PTY
    await rpc("session.delete", { sessionId: sessA.id });
    expect(spawned[1]!.killed).toBe(true);
    ws2.close();

    // 5. 向后兼容无 terminalId 的旧路径 /ws/terminal/:sessionId（关闭 WS 即销毁）
    const legacyWs = new WebSocket(`${wsBase}/ws/terminal/${sessB.id}`);
    const legacyLogs: string[] = [];
    legacyWs.on("message", (d) => legacyLogs.push(d.toString()));
    await new Promise<void>((resolve, reject) => {
      legacyWs.once("open", () => resolve());
      legacyWs.once("error", reject);
    });
    expect(spawned).toHaveLength(3);
    legacyWs.send("legacy-cmd\n");
    await new Promise((r) => setTimeout(r, 60));
    expect(legacyLogs.join("")).toContain("[fake_pty_3] legacy-cmd");

    legacyWs.close();
    await new Promise((r) => setTimeout(r, 60));
    expect(spawned[2]!.killed).toBe(true);

    // 6. 非法 terminalId（含 ..）被拒绝
    const badWs = new WebSocket(`${wsBase}/ws/terminal/${sessB.id}?terminalId=..`);
    const badCloseCode = await new Promise<number>((resolve) => {
      badWs.once("close", (code) => resolve(code));
    });
    expect(badCloseCode).toBe(4400);
  });

  it("isolates Code Git Worktree FS, upload, PTY cwd, status check, and safe cleanup over HTTP RPC (#105)", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-wt-"));
    const repoDir = path.join(baseDir, "repo");
    const dataDir = path.join(baseDir, "data");
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });

    const runGit = async (cwd: string, args: string[]) => {
      const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
      return stdout.trim();
    };

    await runGit(repoDir, ["init"]);
    await runGit(repoDir, ["config", "user.name", "Test Server"]);
    await runGit(repoDir, ["config", "user.email", "srv@example.com"]);
    await fs.writeFile(path.join(repoDir, "README.md"), "# Server Worktree Repo\n", "utf8");
    await runGit(repoDir, ["add", "README.md"]);
    await runGit(repoDir, ["commit", "-m", "init"]);
    await runGit(repoDir, ["branch", "-M", "main"]);

    const driver = createLocalDriver({
      workspaceRoot: repoDir,
      dbPath: path.join(dataDir, "harness.db"),
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await driver.close().catch(() => {});
      await fs.rm(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    const rpc = async (method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    await rpc("settings.update", {
      worktreePreferences: { worktreeBranchPrefix: "code-wt/", defaultUseWorktree: false }
    });

    const wt1Res = await rpc("session.create", {
      title: "RPC Alpha",
      useWorktree: true
    });
    expect(wt1Res.error).toBeUndefined();
    const s1 = wt1Res.result as {
      id: string;
      workspaceRoot: string;
      worktree?: { path: string; branch: string; repoRoot: string; baseBranch?: string };
    };
    expect(s1.worktree).toBeDefined();
    expect(s1.worktree!.branch.startsWith("code-wt/")).toBe(true);
    expect(s1.workspaceRoot).toBe(s1.worktree!.path);

    const regularRes = await rpc("session.create", {
      title: "RPC Regular",
      useWorktree: false
    });
    const sReg = regularRes.result as { id: string; workspaceRoot: string; worktree?: unknown };
    expect(sReg.worktree).toBeUndefined();
    expect(sReg.workspaceRoot).toBe(repoDir);

    // 1. sessionId 路由 workspace FS 与 POST /upload 至独立 Worktree
    const writeWt = await rpc("workspace.writeFile", {
      sessionId: s1.id,
      path: "isolated.ts",
      content: "export const isolated = true;\n"
    });
    expect(writeWt.error).toBeUndefined();
    const readWt = await rpc("workspace.readFile", { sessionId: s1.id, path: "isolated.ts" });
    expect((readWt.result as { content: string }).content).toContain("isolated = true");
    const readMain = await rpc("workspace.readFile", { path: "isolated.ts" });
    expect(readMain.error).toBeDefined();

    const uploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: s1.id,
        name: "wt-note.txt",
        mimeType: "text/plain",
        contentBase64: Buffer.from("upload-in-worktree", "utf8").toString("base64")
      })
    });
    expect(uploadRes.ok).toBe(true);
    const uploadedAtt = (await uploadRes.json()) as { path: string };
    expect(await fs.readFile(path.join(s1.worktree!.path, uploadedAtt.path), "utf8")).toBe(
      "upload-in-worktree"
    );

    // 2. PTY 终端 cwd 绑定到各自的 worktree 与主仓库
    const ptyWtRes = await rpc("terminal.create", { sessionId: s1.id, cols: 80, rows: 24 });
    const ptyRegRes = await rpc("terminal.create", { sessionId: sReg.id, cols: 80, rows: 24 });
    expect(ptyWtRes.error).toBeUndefined();
    expect(ptyRegRes.error).toBeUndefined();
    const ptyWt = ptyWtRes.result as { terminalId: string; cwd: string };
    const ptyReg = ptyRegRes.result as { terminalId: string; cwd: string };
    expect(path.resolve(ptyWt.cwd).toLowerCase()).toBe(path.resolve(s1.worktree!.path).toLowerCase());
    expect(path.resolve(ptyReg.cwd).toLowerCase()).toBe(path.resolve(repoDir).toLowerCase());
    await rpc("terminal.close", { sessionId: s1.id, terminalId: ptyWt.terminalId });
    await rpc("terminal.close", { sessionId: sReg.id, terminalId: ptyReg.terminalId });

    // 3. dirty 状态检查、非强制拦截与强制清理删除
    const statusRes = await rpc("session.worktreeStatus", { sessionId: s1.id });
    expect((statusRes.result as { dirty: boolean; dirtyCount: number }).dirty).toBe(true);

    const blockedDel = await rpc("session.delete", {
      sessionId: s1.id,
      removeWorktree: true,
      forceRemoveWorktree: false
    });
    expect(blockedDel.error?.code).toBe(-32000);
    expect(blockedDel.error?.message).toContain("未提交");

    const forcedDel = await rpc("session.delete", {
      sessionId: s1.id,
      removeWorktree: true,
      forceRemoveWorktree: true,
      deleteWorktreeBranch: true
    });
    expect(forcedDel.result).toEqual({ deleted: true, worktreeRemoved: true });
    await expect(fs.access(s1.worktree!.path)).rejects.toThrow();

    // 4. session.cleanupWorktree 主动解绑第二个 worktree 会话
    const wt2Res = await rpc("session.create", {
      title: "RPC Beta",
      useWorktree: true
    });
    const s2 = wt2Res.result as {
      id: string;
      worktree: { path: string; branch: string };
    };
    const cleanupRes = await rpc("session.cleanupWorktree", {
      sessionId: s2.id,
      force: true,
      deleteBranch: true
    });
    const cleaned = cleanupRes.result as {
      removed: boolean;
      branchDeleted: boolean;
      session: { workspaceRoot: string; worktree?: unknown };
    };
    expect(cleaned.removed).toBe(true);
    expect(cleaned.branchDeleted).toBe(true);
    expect(cleaned.session.worktree).toBeUndefined();
    expect(cleaned.session.workspaceRoot).toBe(repoDir);
    await expect(fs.access(s2.worktree.path)).rejects.toThrow();

    const listPorcelain = await runGit(repoDir, ["worktree", "list", "--porcelain"]);
    expect(listPorcelain).not.toContain(s1.id);
    expect(listPorcelain).not.toContain(s2.id);

    // 5. workspace.gitBranches 与 workspace.checkoutBranch HTTP RPC 端到端验证
    await runGit(repoDir, ["branch", "feat/rpc-branch"]);
    const branchesRes = await rpc("workspace.gitBranches", { sessionId: sReg.id });
    expect(branchesRes.error).toBeUndefined();
    const branchList = branchesRes.result as {
      isGitRepo: boolean;
      currentBranch?: string;
      branches: Array<{ name: string; current: boolean }>;
    };
    expect(branchList.isGitRepo).toBe(true);
    expect(branchList.currentBranch).toBe("main");
    expect(branchList.branches.some((b) => b.name === "feat/rpc-branch" && !b.current)).toBe(true);

    const checkoutRes = await rpc("workspace.checkoutBranch", {
      sessionId: sReg.id,
      branch: "feat/rpc-branch"
    });
    expect(checkoutRes.error).toBeUndefined();
    expect((checkoutRes.result as { gitBranch?: string }).gitBranch).toBe("feat/rpc-branch");

    const checkoutBackRes = await rpc("workspace.checkoutBranch", {
      branch: "main"
    });
    expect(checkoutBackRes.error).toBeUndefined();
    expect((checkoutBackRes.result as { gitBranch?: string }).gitBranch).toBe("main");
  }, 20_000);
});
