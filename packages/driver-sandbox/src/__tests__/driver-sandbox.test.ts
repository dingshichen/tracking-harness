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

  it("#81 沙箱驱动支持工作区与主目录 .agents/skills、优先级去重及 readSkillFile", async () => {
    const tempBase = await fs.mkdtemp(path.join(path.dirname(path.resolve(".")), "th-sandbox-skills-"));
    const ws = path.join(tempBase, "ws");
    const data = path.join(tempBase, "data");
    const home = path.join(tempBase, "home");

    await fs.mkdir(path.join(ws, ".agents", "skills", "ws-sandbox-skill"), { recursive: true });
    await fs.writeFile(
      path.join(ws, ".agents", "skills", "ws-sandbox-skill", "SKILL.md"),
      "---\ndescription: Sandbox workspace agent skill\n---\n# WS Sandbox\n",
      "utf8"
    );

    await fs.mkdir(path.join(data, "skills", "ws-sandbox-skill"), { recursive: true });
    await fs.writeFile(
      path.join(data, "skills", "ws-sandbox-skill", "SKILL.md"),
      "---\ndescription: Shadowed dataDir skill\n---\n# Shadowed\n",
      "utf8"
    );

    await fs.mkdir(path.join(home, ".agents", "skills", "home-sandbox-skill"), { recursive: true });
    await fs.writeFile(
      path.join(home, ".agents", "skills", "home-sandbox-skill", "SKILL.md"),
      "---\ndescription: >-\n  Home sandbox agent\n  skill description\n---\n# Home Sandbox\n",
      "utf8"
    );

    const driver = createSandboxDriver({
      sandboxId: "sb-skills-81",
      workspaceRoot: ws,
      dataDir: data,
      dbPath: ":memory:",
      homeDir: home
    });

    try {
      const skills = await driver.env.listSkills(ws);
      const byId = new Map(skills.map((s) => [s.id, s]));
      expect(byId.get("ws-sandbox-skill")?.description).toBe("Sandbox workspace agent skill");
      expect(byId.get("ws-sandbox-skill")?.scope).toBe("project");
      expect(byId.get("home-sandbox-skill")?.description).toBe("Home sandbox agent skill description");
      expect(byId.get("home-sandbox-skill")?.scope).toBe("global");

      const body = await driver.env.readSkillFile?.(ws, "/skills/home-sandbox-skill/SKILL.md");
      expect(body).toContain("# Home Sandbox");
      expect(await driver.env.readSkillFile?.(ws, "/skills/../etc/passwd")).toBeNull();

      // 验证沙箱 Memory 读写与作用域区分及路径穿越防护
      const savedWsMem = await driver.env.writeMemoryFile?.(
        ws,
        "/memories/AGENTS.md",
        "# Sandbox Project Rules\nStrict check.\n"
      );
      expect(savedWsMem?.scope).toBe("project");
      const savedBotMem = await driver.env.writeMemoryFile?.(
        ws,
        "/memories/SANDBOX_AGENTS.md",
        "# Persistent Bot Memory\nRemember container paths.\n"
      );
      expect(savedBotMem?.scope).toBe("global");
      expect(await driver.env.readMemoryFile?.(ws, "/memories/SANDBOX_AGENTS.md")).toContain(
        "Remember container paths."
      );
      expect(await driver.env.readMemoryFile?.(ws, "/memories/../etc/passwd")).toBeNull();
      await expect(
        driver.env.writeMemoryFile!(ws, "/memories/../escape.md", "bad")
      ).rejects.toThrow(/denied/i);
    } finally {
      await driver.close();
      await fs.rm(tempBase, { recursive: true, force: true });
    }
  });
});
