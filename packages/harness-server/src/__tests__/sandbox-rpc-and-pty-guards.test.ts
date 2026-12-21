import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { createHarnessServer } from "../server.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

describe("HarnessServer sandbox defense-in-depth & PTY cwd boundary (#665)", () => {
  it("rejects workspace.mount and provider.fetchModels when driver.mode === 'sandbox'", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-rpc-guard-"));
    const wsDir = path.join(baseDir, "workspace");
    const outsideDir = path.join(baseDir, "outside");
    await fs.mkdir(wsDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    const driver = createLocalDriver({
      workspaceRoot: wsDir,
      dbPath: path.join(baseDir, "harness.db"),
      enableBrowser: false,
      environmentMode: "sandbox"
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const rpc = async (method: string, params: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      });
      return (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
    };

    const mountRes = await rpc("workspace.mount", { rootPath: outsideDir });
    expect(mountRes.error).toBeDefined();
    expect(mountRes.error?.message).toMatch(/禁止切换工作区/);

    const fetchModelsRes = await rpc("provider.fetchModels", {
      providerId: "custom-ssrf",
      baseUrl: "http://127.0.0.1:17721"
    });
    expect(fetchModelsRes.error).toBeDefined();
    expect(fetchModelsRes.error?.message).toMatch(/禁止/);
  });

  it("blocks terminal.create with cwd escaping session workspace root (lexical or symlink)", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-pty-cwd-guard-"));
    const wsDir = path.join(baseDir, "workspace");
    const outsideDir = path.join(baseDir, "outside");
    await fs.mkdir(path.join(wsDir, "inner"), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    const linkDir = path.join(wsDir, "escape-link");
    await fs.symlink(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");

    const driver = createLocalDriver({
      workspaceRoot: wsDir,
      dbPath: path.join(baseDir, "harness.db"),
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const rpc = async (method: string, params: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      });
      return (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
    };

    const sessRes = await rpc("session.create", { title: "pty-test" });
    const sessionId = (sessRes.result as { id: string }).id;

    // 词法越界 cwd 被拦截
    const outsideRes = await rpc("terminal.create", {
      sessionId,
      cwd: outsideDir
    });
    expect(outsideRes.error).toBeDefined();
    expect(outsideRes.error?.message).toMatch(/越界/);

    const traversalRes = await rpc("terminal.create", {
      sessionId,
      cwd: "../outside"
    });
    expect(traversalRes.error).toBeDefined();
    expect(traversalRes.error?.message).toMatch(/越界/);

    // 符号链接越界 cwd 被拦截
    const symlinkRes = await rpc("terminal.create", {
      sessionId,
      cwd: linkDir
    });
    expect(symlinkRes.error).toBeDefined();
    expect(symlinkRes.error?.message).toMatch(/越界/);
  });
});
