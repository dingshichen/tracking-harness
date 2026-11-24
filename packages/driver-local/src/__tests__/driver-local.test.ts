import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalDriver } from "../index.js";

const tempDirs: string[] = [];

async function makeTempWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "th-local-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("driver-local", () => {
  it("performs safe FS read/write/edit/grep/tree and blocks traversal", async () => {
    const root = await makeTempWorkspace();
    const driver = createLocalDriver({
      workspaceRoot: root,
      dbPath: ":memory:",
      enableBrowser: false
    });

    try {
      await driver.fs.write("/src/hello.ts", "export const msg = 'hello';\n");
      const content = await driver.fs.read("/src/hello.ts");
      expect(content).toContain("hello");

      const editRes = await driver.fs.edit("/src/hello.ts", "'hello'", "'world'");
      expect(editRes.occurrences).toBe(1);

      const grepRes = await driver.fs.grepRaw("world", "/");
      expect(Array.isArray(grepRes)).toBe(true);
      if (Array.isArray(grepRes)) {
        expect(grepRes[0]?.path).toBe("/src/hello.ts");
      }

      const tree = await driver.fs.tree("/", 3);
      expect(tree.some((n) => n.name === "src" && n.kind === "directory")).toBe(true);

      await expect(driver.fs.read("../outside.txt")).rejects.toThrow(
        /Path traversal denied/
      );
    } finally {
      await driver.close();
    }
  });

  it("executes shell commands and persists sessions + replayable events in SQLite", async () => {
    const root = await makeTempWorkspace();
    const dbPath = path.join(root, ".tracking-harness", "test.db");

    const driver1 = createLocalDriver({
      workspaceRoot: root,
      dbPath,
      enableBrowser: false
    });
    const shellRes = await driver1.shell.execute("node -e \"console.log(2+2)\"");
    expect(shellRes.exitCode).toBe(0);
    expect(shellRes.output.trim()).toBe("4");

    const now = new Date().toISOString();
    await driver1.persistence.sessions.create({
      id: "sess-persist",
      title: "Persistent Session",
      status: "idle",
      workbenchMode: "cowork",
      permissionMode: "auto",
      workspaceRoot: root,
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    });
    await driver1.persistence.events.append("sess-persist", "run-1", {
      type: "message.user",
      messageId: "m1",
      content: "hi",
      attachments: []
    });
    await driver1.persistence.events.append("sess-persist", "run-1", {
      type: "message.completed",
      messageId: "m2",
      content: "hello back"
    });
    await driver1.close();

    // 重新打开 SQLite 数据库以验证持久化和 seq 回放游标
    const driver2 = createLocalDriver({
      workspaceRoot: root,
      dbPath,
      enableBrowser: false
    });
    try {
      const loaded = await driver2.persistence.sessions.get("sess-persist");
      expect(loaded?.title).toBe("Persistent Session");
      const replayed = await driver2.persistence.events.readAfter("sess-persist", 1);
      expect(replayed.length).toBe(1);
      expect(replayed[0]?.seq).toBe(2);
      expect(replayed[0]?.event.type).toBe("message.completed");

      // 验证会话分组、未读/置顶/归档更新与级联删除
      const grp = await driver2.persistence.sessionGroups.create({
        id: "grp-1",
        name: "默认分组",
        sortOrder: 0,
        createdAt: now,
        updatedAt: now
      });
      const updated = await driver2.persistence.sessions.update("sess-persist", {
        title: "重命名会话",
        isUnread: true,
        isPinned: true,
        isArchived: false,
        groupId: grp.id
      });
      expect(updated.title).toBe("重命名会话");
      expect(updated.isUnread).toBe(true);
      expect(updated.isPinned).toBe(true);
      expect(updated.groupId).toBe("grp-1");

      await driver2.persistence.sessionGroups.rename("grp-1", "重点对话");
      expect((await driver2.persistence.sessionGroups.get("grp-1"))?.name).toBe("重点对话");

      await driver2.persistence.sessionGroups.delete("grp-1");
      expect((await driver2.persistence.sessions.get("sess-persist"))?.groupId).toBeUndefined();

      expect(await driver2.persistence.sessions.delete("sess-persist")).toBe(true);
      expect(await driver2.persistence.sessions.get("sess-persist")).toBeNull();
      expect(await driver2.persistence.events.readAfter("sess-persist", 0)).toEqual([]);
    } finally {
      await driver2.close();
    }
  });

  it("migrates legacy SQLite sessions tables lacking metadata columns", async () => {
    const root = await makeTempWorkspace();
    const dbPath = path.join(root, ".tracking-harness", "legacy.db");
    const Database = (await import("better-sqlite3")).default;
    await fs.mkdir(path.dirname(dbPath), { recursive: true });
    const legacyDb = new Database(dbPath);
    legacyDb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        workbench_mode TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        model_id TEXT,
        last_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO sessions VALUES ('s-old', '旧版会话', 'idle', 'cowork', 'auto', '/repo', NULL, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    legacyDb.close();

    const driver = createLocalDriver({ workspaceRoot: root, dbPath, enableBrowser: false });
    try {
      const migrated = await driver.persistence.sessions.get("s-old");
      expect(migrated?.isUnread).toBe(false);
      expect(migrated?.isPinned).toBe(false);
      expect(migrated?.isArchived).toBe(false);
      const pinned = await driver.persistence.sessions.update("s-old", { isPinned: true });
      expect(pinned.isPinned).toBe(true);
    } finally {
      await driver.close();
    }
  });

  it("persists, updates, lists, and deletes environment presets in SQLite", async () => {
    const root = await makeTempWorkspace();
    const dbPath = path.join(root, ".tracking-harness", "presets.db");

    const driver1 = createLocalDriver({ workspaceRoot: root, dbPath, enableBrowser: false });
    await driver1.persistence.settings.savePreset({
      id: "preset-1",
      name: "Frontend Review",
      workspaceRoots: [root],
      connectorIds: ["context7"],
      permissionMode: "plan",
      createdAt: "2026-11-24T00:00:00.000Z"
    });
    await driver1.persistence.settings.savePreset({
      id: "preset-2",
      name: "Full Refactor",
      workspaceRoots: [root],
      connectorIds: [],
      permissionMode: "auto",
      createdAt: "2026-11-24T00:01:00.000Z"
    });
    // 同 ID 覆盖更新
    await driver1.persistence.settings.savePreset({
      id: "preset-1",
      name: "Frontend Review",
      workspaceRoots: [root],
      connectorIds: ["context7", "github"],
      permissionMode: "ask",
      createdAt: "2026-11-24T00:02:00.000Z"
    });
    await driver1.close();

    const driver2 = createLocalDriver({ workspaceRoot: root, dbPath, enableBrowser: false });
    try {
      const list = await driver2.persistence.settings.listPresets();
      expect(list.map((p) => p.id)).toEqual(["preset-2", "preset-1"]);
      expect(list.find((p) => p.id === "preset-1")?.connectorIds).toEqual(["context7", "github"]);
      expect(list.find((p) => p.id === "preset-1")?.permissionMode).toBe("ask");

      expect(await driver2.persistence.settings.deletePreset("preset-1")).toBe(true);
      expect(await driver2.persistence.settings.deletePreset("preset-1")).toBe(false);
      const afterDelete = await driver2.persistence.settings.listPresets();
      expect(afterDelete.map((p) => p.id)).toEqual(["preset-2"]);
    } finally {
      await driver2.close();
    }
  });

  it("#81 扫描工作区与用户目录 .agents/skills、支持多行 YAML frontmatter 及安全读取虚拟技能文件", async () => {
    const wsDir = await makeTempWorkspace();
    const homeDir = await makeTempWorkspace();
    const sharedDir = await makeTempWorkspace();

    try {
      await fs.mkdir(path.join(wsDir, ".tracking-harness", "skills", "priority-skill"), { recursive: true });
      await fs.writeFile(
        path.join(wsDir, ".tracking-harness", "skills", "priority-skill", "SKILL.md"),
        "---\nname: priority-skill\ndescription: Workspace tracking-harness wins\n---\n# TH\n",
        "utf8"
      );

      await fs.mkdir(path.join(wsDir, ".agents", "skills", "priority-skill"), { recursive: true });
      await fs.writeFile(
        path.join(wsDir, ".agents", "skills", "priority-skill", "SKILL.md"),
        "---\nname: priority-skill\ndescription: Should be shadowed by tracking-harness\n---\n# Shadowed\n",
        "utf8"
      );

      await fs.mkdir(path.join(wsDir, ".agents", "skills", "ws-agent-skill", "references"), { recursive: true });
      await fs.writeFile(
        path.join(wsDir, ".agents", "skills", "ws-agent-skill", "SKILL.md"),
        [
          "---",
          "name: ws-agent-skill",
          "description: >-",
          "  Folded workspace agent",
          "  description line.",
          "---",
          "# Workspace Agent Skill"
        ].join("\n"),
        "utf8"
      );
      await fs.writeFile(
        path.join(wsDir, ".agents", "skills", "ws-agent-skill", "references", "guide.md"),
        "Workspace guide content\n",
        "utf8"
      );

      await fs.mkdir(path.join(homeDir, ".agents", "skills", "ws-agent-skill"), { recursive: true });
      await fs.writeFile(
        path.join(homeDir, ".agents", "skills", "ws-agent-skill", "SKILL.md"),
        "---\ndescription: Shadowed home agent skill\n---\n# Home Shadowed\n",
        "utf8"
      );

      await fs.mkdir(path.join(homeDir, ".agents", "skills", "user-agent-skill"), { recursive: true });
      await fs.writeFile(
        path.join(homeDir, ".agents", "skills", "user-agent-skill", "SKILL.md"),
        "---\nname: user-agent-skill\ndescription: |\n  Literal user line 1\n  Literal user line 2\n---\n# User Skill\n",
        "utf8"
      );

      await fs.writeFile(
        path.join(sharedDir, "SKILL.md"),
        "---\nname: symlinked-agent-skill\ndescription: Linked global skill\n---\n# Linked\n",
        "utf8"
      );
      await fs.symlink(
        sharedDir,
        path.join(homeDir, ".agents", "skills", "symlinked-agent-skill"),
        process.platform === "win32" ? "junction" : "dir"
      );

      await fs.writeFile(path.join(wsDir, "secret.txt"), "top-secret\n", "utf8");

      const driver = createLocalDriver({
        workspaceRoot: wsDir,
        dbPath: ":memory:",
        homeDir
      });

      try {
        const skills = await driver.env.listSkills(wsDir);
        const byId = new Map(skills.map((s) => [s.id, s]));

        expect(byId.get("priority-skill")?.description).toBe("Workspace tracking-harness wins");
        expect(byId.get("ws-agent-skill")?.description).toBe("Folded workspace agent description line.");
        expect(byId.get("ws-agent-skill")?.path).toBe("/skills/ws-agent-skill/SKILL.md");
        expect(byId.get("user-agent-skill")?.description).toContain("Literal user line 1");
        expect(byId.get("symlinked-agent-skill")?.description).toBe("Linked global skill");

        const readSkill = await driver.env.readSkillFile?.(wsDir, "/skills/ws-agent-skill/SKILL.md");
        expect(readSkill).toContain("# Workspace Agent Skill");

        const readRef = await driver.env.readSkillFile?.(wsDir, "/skills/ws-agent-skill/references/guide.md");
        expect(readRef).toBe("Workspace guide content\n");

        const traversal = await driver.env.readSkillFile?.(wsDir, "/skills/ws-agent-skill/../../../secret.txt");
        expect(traversal).toBeNull();
      } finally {
        await driver.close();
      }
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
      await fs.rm(homeDir, { recursive: true, force: true });
    }
  });

  it("#91 getStorageStats 准确统计本地与 local-process 模式下的 SQLite、工作区占用与去重文件数", async () => {
    const wsLocalProcess = await makeTempWorkspace();
    const lpDbPath = path.join(wsLocalProcess, ".tracking-harness", "harness.db");
    const lpDriver = createLocalDriver({
      workspaceRoot: wsLocalProcess,
      dbPath: lpDbPath,
      homeDir: wsLocalProcess,
      enableBrowser: false
    });

    try {
      await lpDriver.fs.write("/notes/spec.md", "Local process workspace content\n");
      await fs.mkdir(path.join(wsLocalProcess, ".agents", "skills", "demo-skill"), { recursive: true });
      await fs.writeFile(
        path.join(wsLocalProcess, ".agents", "skills", "demo-skill", "SKILL.md"),
        "---\ndescription: Demo\n---\n# Demo\n",
        "utf8"
      );
      await fs.writeFile(path.join(wsLocalProcess, "AGENTS.md"), "# Project Rules\n", "utf8");

      const now = new Date().toISOString();
      await lpDriver.persistence.sessions.create({
        id: "sess-lp-stats",
        title: "Stats Session",
        status: "idle",
        workbenchMode: "cowork",
        permissionMode: "auto",
        workspaceRoot: wsLocalProcess,
        lastSeq: 0,
        createdAt: now,
        updatedAt: now
      });

      const stats = await lpDriver.env.getStorageStats?.(wsLocalProcess);
      expect(stats).toBeDefined();
      expect(stats!.dbBytes).toBeGreaterThan(0);
      expect(stats!.dataBytes).toBeGreaterThanOrEqual(stats!.dbBytes);
      expect(stats!.workspaceBytes).toBeGreaterThanOrEqual(stats!.dataBytes);
      expect(stats!.memoriesBytes).toBeGreaterThan(0);
      expect(stats!.skillsBytes).toBeGreaterThan(0);
      expect(stats!.dbPath).toBe(".tracking-harness/harness.db");
      // .tracking-harness 位于 workspaceRoot 内时不应被重复累加两遍
      expect(stats!.fileCount).toBeGreaterThanOrEqual(4);
      const countInFs = async (dir: string): Promise<number> => {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        let total = 0;
        for (const e of entries) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) total += await countInFs(full);
          else if (e.isFile()) total += 1;
        }
        return total;
      };
      expect(stats!.fileCount).toBe(await countInFs(wsLocalProcess));
    } finally {
      await lpDriver.close();
    }

    // 独立外部 homeDir 数据目录场景：workspaceRoot 与 dataDir 分离
    const wsExternal = await makeTempWorkspace();
    const homeExternal = await makeTempWorkspace();
    const extDbPath = path.join(homeExternal, ".tracking-harness", "custom.db");
    const extDriver = createLocalDriver({
      workspaceRoot: wsExternal,
      dbPath: extDbPath,
      homeDir: homeExternal,
      enableBrowser: false
    });
    try {
      await extDriver.fs.write("/app.ts", "export const ok = true;\n");
      const extStats = await extDriver.env.getStorageStats?.(wsExternal);
      expect(extStats).toBeDefined();
      expect(extStats!.dbBytes).toBeGreaterThan(0);
      expect(extStats!.workspaceBytes).toBeGreaterThanOrEqual(24);
      expect(extStats!.dataBytes).toBeGreaterThanOrEqual(extStats!.dbBytes);
      expect(extStats!.fileCount).toBeGreaterThanOrEqual(2);
      expect(extStats!.dbPath).toBe("~/.tracking-harness/custom.db");
    } finally {
      await extDriver.close();
      await fs.rm(homeExternal, { recursive: true, force: true });
    }
  });
});
