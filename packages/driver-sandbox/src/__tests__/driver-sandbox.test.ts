import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSandboxDriver,
  SandboxPlaywrightGuiDriver,
  SandboxShellDriver,
  SandboxVolumeFsDriver
} from "../index.js";

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tmpDirs.length > 0) {
    await fs.rm(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("driver-sandbox", () => {
  it("isolates shared volume FS and executes shell commands", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-"));
    tmpDirs.push(dir);

    const fsDriver = new SandboxVolumeFsDriver(dir);
    await fsDriver.write("/bot/report.md", "# Bot Output\nStatus: OK\n");
    expect(await fsDriver.read("/bot/report.md")).toContain("Status: OK");

    await expect(fsDriver.read("../../etc/passwd")).rejects.toThrow(/traversal denied/);

    const shell = new SandboxShellDriver(dir);
    const res = await shell.execute("node -e \"console.log('sandbox-ok')\"");
    expect(res.exitCode).toBe(0);
    expect(res.output.trim()).toBe("sandbox-ok");
  });

  it("exposes GUI takeover capability and noVNC endpoint", () => {
    const browser = new SandboxPlaywrightGuiDriver({
      vncEndpoint: "ws://sandbox-1:6080"
    });
    expect(browser.isGuiCapable).toBe(true);
    expect(browser.getVncEndpoint()).toBe("ws://sandbox-1:6080");
  });

  it("persists sessions, events, settings and reports storage stats using local SQLite under /data", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-sqlite-"));
    tmpDirs.push(base);
    const workspaceRoot = path.join(base, "workspace");
    const dataDir = path.join(base, "data");
    await fs.mkdir(path.join(dataDir, "memories"), { recursive: true });
    await fs.mkdir(path.join(dataDir, "skills"), { recursive: true });
    await fs.mkdir(path.join(dataDir, "browser-profile"), { recursive: true });
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.writeFile(path.join(workspaceRoot, "hello.txt"), "hello sandbox", "utf8");
    await fs.writeFile(path.join(dataDir, "memories", "AGENTS.md"), "# Memory", "utf8");

    const dbPath = path.join(dataDir, "harness.db");
    const driver = createSandboxDriver({
      sandboxId: "sbx-test",
      workspaceRoot,
      dataDir,
      dbPath
    });
    cleanups.push(() => driver.close());

    const created = await driver.persistence.sessions.create({
      id: "sess_sbx_1",
      title: "Sandbox SQLite Session",
      status: "idle",
      workbenchMode: "cowork",
      permissionMode: "auto",
      workspaceRoot,
      lastSeq: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    expect(created.id).toBe("sess_sbx_1");

    const env = await driver.persistence.events.append("sess_sbx_1", "run_1", {
      type: "message.user",
      messageId: "m_1",
      content: "hi",
      attachments: []
    });
    expect(env.seq).toBe(1);
    const replayed = await driver.persistence.events.readAfter("sess_sbx_1", 0);
    expect(replayed).toHaveLength(1);

    const stats = await driver.env.getStorageStats?.(workspaceRoot);
    expect(stats).toBeDefined();
    expect(stats!.workspaceBytes).toBeGreaterThanOrEqual(13);
    expect(stats!.memoriesBytes).toBeGreaterThanOrEqual(8);
    expect(stats!.dbBytes).toBeGreaterThan(0);
    expect(stats!.fileCount).toBeGreaterThanOrEqual(2);
  });
});
