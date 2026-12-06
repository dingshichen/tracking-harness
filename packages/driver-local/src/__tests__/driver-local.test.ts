import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkoutGitBranch,
  collectSkillsFromDirectories,
  createGitWorktree,
  createLocalDriver,
  detectGitContext,
  inspectGitWorktree,
  isPathSameOrInside,
  listGitBranches,
  LocalFileSystemDriver,
  normalizeSkillText,
  parseSkillFrontmatter,
  removeGitWorktree,
  resetRipgrepBinaryCache
} from "../index.js";

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
  return stdout.trim();
}

const RETRYABLE_FS_ERROR_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EMFILE", "ENFILE"]);

type FsRmFn = (
  targetPath: string,
  options: { recursive: boolean; force: boolean; maxRetries: number; retryDelay: number }
) => Promise<void>;

interface RemoveDirOptions {
  maxRetries?: number;
  retryDelayMs?: number;
  rmImpl?: FsRmFn;
}

interface ClosableResource {
  close: () => Promise<void> | void;
}

async function removeDirWithRetry(dir: string, options: RemoveDirOptions = {}): Promise<void> {
  const maxRetries = options.maxRetries ?? 6;
  const retryDelayMs = options.retryDelayMs ?? 120;
  const rmImpl: FsRmFn =
    options.rmImpl ?? ((targetPath, rmOpts) => fs.rm(targetPath, rmOpts));

  for (let attempt = 0; ; attempt += 1) {
    try {
      await rmImpl(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100
      });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        return;
      }
      if (!code || !RETRYABLE_FS_ERROR_CODES.has(code) || attempt >= maxRetries) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * (attempt + 1)));
    }
  }
}

/**
 * 统一追踪测试期间创建的 driver、原生 SQLite 连接与临时目录，
 * 确保 afterEach 严格先关闭所有句柄再带退避重试删除目录，杜绝 Windows EBUSY 锁冲突与跨用例污染。
 * @author ding.shichen
 */
class TestResourceRegistry {
  private readonly closables: ClosableResource[] = [];
  private readonly tempDirs: string[] = [];

  trackClosable<T extends ClosableResource>(resource: T): T {
    this.closables.push(resource);
    return resource;
  }

  trackDir(dir: string): string {
    this.tempDirs.push(dir);
    return dir;
  }

  async cleanup(options: RemoveDirOptions = {}): Promise<void> {
    const closablesToRelease = this.closables.splice(0).reverse();
    const dirsToRemove = Array.from(new Set(this.tempDirs.splice(0).reverse()));
    const errors: unknown[] = [];

    for (const resource of closablesToRelease) {
      try {
        await resource.close();
      } catch (err) {
        errors.push(err);
      }
    }

    for (const dir of dirsToRemove) {
      try {
        await removeDirWithRetry(dir, options);
      } catch (err) {
        errors.push(err);
      }
    }

    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, `清理 ${errors.length} 项测试资源失败`);
    }
  }
}

const resources = new TestResourceRegistry();

async function makeTempWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "th-local-"));
  return resources.trackDir(dir);
}

function createTrackedDriver(
  options?: Parameters<typeof createLocalDriver>[0]
): ReturnType<typeof createLocalDriver> {
  return resources.trackClosable(createLocalDriver(options));
}

function trackSqliteDb<T extends { open: boolean; close: () => unknown }>(db: T): T {
  resources.trackClosable({
    close: () => {
      if (db.open) {
        db.close();
      }
    }
  });
  return db;
}

afterEach(async () => {
  await resources.cleanup();
}, 15_000);

describe("driver-local", () => {
  it("performs safe FS read/write/edit/grep/tree and blocks traversal", async () => {
    const root = await makeTempWorkspace();
    const driver = createTrackedDriver({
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

    const driver1 = createTrackedDriver({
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
    const driver2 = createTrackedDriver({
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
  }, 15_000);

  it("migrates legacy SQLite sessions tables lacking metadata columns", async () => {
    const root = await makeTempWorkspace();
    const dbPath = path.join(root, ".tracking-harness", "legacy.db");
    const Database = (await import("better-sqlite3")).default;
    await fs.mkdir(path.dirname(dbPath), { recursive: true });
    const legacyDb = trackSqliteDb(new Database(dbPath));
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

    const driver = createTrackedDriver({ workspaceRoot: root, dbPath, enableBrowser: false });
    try {
      const migrated = await driver.persistence.sessions.get("s-old");
      expect(migrated?.isUnread).toBe(false);
      expect(migrated?.isPinned).toBe(false);
      expect(migrated?.isArchived).toBe(false);
      const pinned = await driver.persistence.sessions.update("s-old", { isPinned: true });
      expect(pinned.isPinned).toBe(true);
      const createdAfterMigration = await driver.persistence.sessions.create({
        id: "s-after-drop",
        title: "迁移后新建会话",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: root,
        lastSeq: 0,
        createdAt: "2026-11-27T00:00:00.000Z",
        updatedAt: "2026-11-27T00:00:00.000Z"
      });
      expect(createdAfterMigration.id).toBe("s-after-drop");
    } finally {
      await driver.close();
    }
    // 校验静态迁移已彻底移除旧列 workbench_mode
    const checkDb = trackSqliteDb(new Database(dbPath));
    try {
      const migratedCols = (
        checkDb.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(migratedCols).not.toContain("workbench_mode");
    } finally {
      checkDb.close();
    }
  }, 15_000);

  it("persists, updates, lists, and deletes environment presets in SQLite", async () => {
    const root = await makeTempWorkspace();
    const dbPath = path.join(root, ".tracking-harness", "presets.db");

    const driver1 = createTrackedDriver({ workspaceRoot: root, dbPath, enableBrowser: false });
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

    const driver2 = createTrackedDriver({ workspaceRoot: root, dbPath, enableBrowser: false });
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

    const driver = createTrackedDriver({
      workspaceRoot: wsDir,
      dbPath: ":memory:",
      homeDir,
      enableBrowser: false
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
  });

  it("#91 getStorageStats 准确统计本地与 local-process 模式下的 SQLite、工作区占用与去重文件数", async () => {
    const wsLocalProcess = await makeTempWorkspace();
    const lpDbPath = path.join(wsLocalProcess, ".tracking-harness", "harness.db");
    const lpDriver = createTrackedDriver({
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
    const extDriver = createTrackedDriver({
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
    }
  });

  it("#98 区分 Skills 与 Memory 作用域、支持安全在线读写 Memory 并拦截路径穿越与符号链接逃逸", async () => {
    const wsDir = await makeTempWorkspace();
    const homeDir = await makeTempWorkspace();
    const outsideDir = await makeTempWorkspace();

    await fs.mkdir(path.join(wsDir, ".agents", "skills", "proj-skill"), { recursive: true });
    await fs.writeFile(
      path.join(wsDir, ".agents", "skills", "proj-skill", "SKILL.md"),
      "---\nname: proj-skill\ndescription: Project scoped skill\n---\n# Project Skill\n",
      "utf8"
    );

    await fs.mkdir(path.join(homeDir, ".agents", "skills", "global-skill"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".agents", "skills", "global-skill", "SKILL.md"),
      "---\nname: global-skill\ndescription: Global scoped skill\n---\n# Global Skill\n",
      "utf8"
    );

    // 工作区同名技能覆盖全局时应标记为 project 作用域
    await fs.mkdir(path.join(homeDir, ".agents", "skills", "proj-skill"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".agents", "skills", "proj-skill", "SKILL.md"),
      "---\nname: proj-skill\ndescription: Shadowed global skill\n---\n# Global Shadow\n",
      "utf8"
    );

    await fs.writeFile(path.join(wsDir, "AGENTS.md"), "# Project Rules\nInitial rule\n", "utf8");
    await fs.mkdir(path.join(homeDir, ".tracking-harness"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".tracking-harness", "AGENTS.md"),
      "# Global Rules\nUser preference\n",
      "utf8"
    );
    await fs.writeFile(path.join(outsideDir, "secret.txt"), "DO_NOT_TOUCH", "utf8");

    const driver = createTrackedDriver({
      workspaceRoot: wsDir,
      dbPath: ":memory:",
      homeDir,
      enableBrowser: false
    });

    try {
      const skills = await driver.env.listSkills(wsDir);
      const skillMap = new Map(skills.map((s) => [s.id, s]));
      expect(skillMap.get("proj-skill")?.scope).toBe("project");
      expect(skillMap.get("proj-skill")?.description).toBe("Project scoped skill");
      expect(skillMap.get("global-skill")?.scope).toBe("global");

      const memories = await driver.env.listMemoryFiles(wsDir);
      const memMap = new Map(memories.map((m) => [m.path, m]));
      expect(memMap.get("/memories/AGENTS.md")?.scope).toBe("project");
      expect(memMap.get("/memories/AGENTS.md")?.enabled).toBe(true);
      expect(memMap.get("/memories/USER_AGENTS.md")?.scope).toBe("global");

      // 合法读取与在线编辑写入
      const initialBody = await driver.env.readMemoryFile?.(wsDir, "/memories/AGENTS.md");
      expect(initialBody).toContain("Initial rule");

      const updatedBody = "# Project Rules\nUpdated enterprise policy with detailed guidelines.\n";
      const saved = await driver.env.writeMemoryFile?.(wsDir, "/memories/AGENTS.md", updatedBody);
      expect(saved?.tokensEstimate).toBe(Math.ceil(updatedBody.length / 4));
      expect(await fs.readFile(path.join(wsDir, "AGENTS.md"), "utf8")).toBe(updatedBody);

      // 新建 .tracking-harness/MEMORY.md
      const createdMem = await driver.env.writeMemoryFile?.(
        wsDir,
        "/memories/MEMORY.md",
        "# Workspace Memory\nSaved note.\n"
      );
      expect(createdMem?.path).toBe("/memories/MEMORY.md");
      expect(createdMem?.scope).toBe("project");

      // 路径穿越与非法虚拟路径全部拦截
      expect(await driver.env.readMemoryFile?.(wsDir, "/memories/../outside/secret.txt")).toBeNull();
      expect(await driver.env.readMemoryFile?.(wsDir, "/memories/unknown.md")).toBeNull();
      expect(await driver.env.readMemoryFile?.(wsDir, "..\\secret.txt")).toBeNull();
      await expect(
        driver.env.writeMemoryFile!(wsDir, "/memories/../secret.txt", "pwned")
      ).rejects.toThrow(/denied/i);
      await expect(
        driver.env.writeMemoryFile!(wsDir, "/memories/custom.md", "unauthorized")
      ).rejects.toThrow(/denied/i);

      // 若 .tracking-harness 目录被替换为指向外部目录的符号链接/junction，必须拒绝读写
      const thDir = path.join(wsDir, ".tracking-harness");
      await fs.writeFile(path.join(outsideDir, "MEMORY.md"), "OUTSIDE_MEM_SECRET", "utf8");
      await removeDirWithRetry(thDir);
      await fs.symlink(
        outsideDir,
        thDir,
        process.platform === "win32" ? "junction" : "dir"
      );
      expect(await driver.env.readMemoryFile?.(wsDir, "/memories/MEMORY.md")).toBeNull();
      await expect(
        driver.env.writeMemoryFile!(wsDir, "/memories/MEMORY.md", "overwrite-outside")
      ).rejects.toThrow(/escapes allowed root/i);
      expect(await fs.readFile(path.join(outsideDir, "MEMORY.md"), "utf8")).toBe("OUTSIDE_MEM_SECRET");
      expect(await fs.readFile(path.join(outsideDir, "secret.txt"), "utf8")).toBe("DO_NOT_TOUCH");
    } finally {
      await driver.close();
    }
  });

  it("#99 SQLite FTS5 全文检索支持消息/工具/Artifact、中文分词、范围过滤、分页、删除同步及存量库自动回填", async () => {
    const wsA = await makeTempWorkspace();
    const wsB = await makeTempWorkspace();
    const dbPath = path.join(wsA, ".tracking-harness", "search-99.db");

    // 1. 先模拟无 search_docs/search_docs_fts 的旧版 SQLite 数据库，验证启动自动回填存量数据
    const Database = (await import("better-sqlite3")).default;
    await fs.mkdir(path.dirname(dbPath), { recursive: true });
    const legacyDb = trackSqliteDb(new Database(dbPath));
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
      CREATE TABLE event_log (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        run_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        event_json TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
    `);
    legacyDb
      .prepare(
        "INSERT INTO sessions VALUES ('s-legacy', '历史归档会话', 'idle', 'cowork', 'auto', ?, NULL, 2, '2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z')"
      )
      .run(wsA);
    legacyDb
      .prepare(
        "INSERT INTO event_log VALUES ('s-legacy', 1, 'r1', '2026-11-20T00:00:01.000Z', ?)"
      )
      .run(
        JSON.stringify({
          type: "message.user",
          messageId: "m-leg-u",
          content: "请检索存量数据库中的量子缓存密钥",
          attachments: []
        })
      );
    legacyDb
      .prepare(
        "INSERT INTO event_log VALUES ('s-legacy', 2, 'r1', '2026-11-20T00:00:02.000Z', ?)"
      )
      .run(
        JSON.stringify({
          type: "artifact.emitted",
          artifact: {
            artifactId: "art-leg-1",
            title: "Legacy Quantum Spec",
            kind: "markdown",
            content: "包含存量归档方案与 QuantumBackfillProbe 细节。",
            version: 1,
            createdAt: "2026-11-20T00:00:02.000Z"
          }
        })
      );
    legacyDb.close();

    const driver = createTrackedDriver({
      workspaceRoot: wsA,
      dbPath,
      enableBrowser: false
    });

    try {
      // 验证存量数据自动回填后立即可搜（支持 2 字中文、多字中文及驼峰子串）
      const legZh = await driver.persistence.searchSessions!({ query: "量子" });
      expect(legZh.total).toBe(1);
      expect(legZh.items[0]?.sessionId).toBe("s-legacy");
      expect(legZh.items[0]?.matchRanges.length).toBeGreaterThan(0);

      const legCamel = await driver.persistence.searchSessions!({
        query: "BackfillProbe",
        scope: "artifacts"
      });
      expect(legCamel.total).toBe(1);
      expect(legCamel.items[0]?.artifactId).toBe("art-leg-1");

      // 2. 创建新会话并实时写入用户消息、助手回复、工具输出、Artifact 及不同 workspaceRoot/归档态
      const t1 = "2026-11-25T01:00:00.000Z";
      const t2 = "2026-11-25T02:00:00.000Z";
      await driver.persistence.sessions.create({
        id: "s-live-1",
        title: "SearchModal 改造",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: wsA,
        groupId: "grp-search",
        lastSeq: 0,
        createdAt: t1,
        updatedAt: t1
      });
      await driver.persistence.events.append("s-live-1", "r-live-1", {
        type: "message.user",
        messageId: "mu-1",
        content: "实现 SearchModal 防抖检索和 100% 高亮精度",
        attachments: []
      });
      await driver.persistence.events.append("s-live-1", "r-live-1", {
        type: "tool.started",
        toolCallId: "tc-grep-1",
        toolName: "grep",
        args: { pattern: "FTS5_TOKENIZER" },
        category: "filesystem"
      });
      await driver.persistence.events.append("s-live-1", "r-live-1", {
        type: "tool.completed",
        toolCallId: "tc-grep-1",
        toolName: "grep",
        result: "Matched sqlite-persistence.ts line 42: unicode61",
        durationMs: 12,
        isError: false
      });
      await driver.persistence.events.append("s-live-1", "r-live-1", {
        type: "message.completed",
        messageId: "ma-1",
        content: "已完成 FTS5 索引构建与 SearchModal 片段高亮。",
        reasoning: "Analyzed SearchModal performance."
      });
      await driver.persistence.events.append("s-live-1", "r-live-1", {
        type: "artifact.emitted",
        artifact: {
          artifactId: "art-live-1",
          title: "Search Architecture",
          kind: "markdown",
          content: "详情见 /data/harness.db 的 search_docs_fts 表。",
          version: 1,
          createdAt: t1
        }
      });

      await driver.persistence.sessions.create({
        id: "s-archived-other",
        title: "归档其他目录",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: wsB,
        isArchived: true,
        lastSeq: 0,
        createdAt: t2,
        updatedAt: t2
      });
      await driver.persistence.events.append("s-archived-other", "r-arch-1", {
        type: "message.completed",
        messageId: "ma-arch",
        content: "同样提到 SearchModal 但位于归档和 wsB 工作区"
      });

      // 中缀子串与百分号字面检索
      const infixRes = await driver.persistence.searchSessions!({ query: "earchMod" });
      expect(infixRes.items.map((i) => i.sessionId)).toContain("s-live-1");

      const pctRes = await driver.persistence.searchSessions!({ query: "100%" });
      expect(pctRes.items[0]?.sessionId).toBe("s-live-1");
      expect(pctRes.items[0]?.hitKind).toBe("user_message");

      // 工具输出 scope 过滤
      const toolRes = await driver.persistence.searchSessions!({
        query: "unicode61",
        scope: "tools"
      });
      expect(toolRes.total).toBe(1);
      expect(toolRes.items[0]?.toolCallId).toBe("tc-grep-1");
      expect(toolRes.items[0]?.toolName).toBe("grep");

      // workspaceRoot 与 includeArchived 过滤
      const wsARes = await driver.persistence.searchSessions!({
        query: "SearchModal",
        workspaceRoot: wsA
      });
      expect(wsARes.items.map((i) => i.sessionId)).toEqual(["s-live-1"]);

      const nonArchived = await driver.persistence.searchSessions!({
        query: "SearchModal",
        includeArchived: false
      });
      expect(nonArchived.items.map((i) => i.sessionId)).toEqual(["s-live-1"]);

      // 分页（limit=1）
      const page1 = await driver.persistence.searchSessions!({
        query: "SearchModal",
        limit: 1,
        offset: 0
      });
      expect(page1.total).toBe(2);
      expect(page1.items).toHaveLength(1);
      expect(page1.hasMore).toBe(true);
      const page2 = await driver.persistence.searchSessions!({
        query: "SearchModal",
        limit: 1,
        offset: 1
      });
      expect(page2.items).toHaveLength(1);
      expect(page2.hasMore).toBe(false);
      expect(page2.items[0]?.sessionId).not.toBe(page1.items[0]?.sessionId);

      // 重命名更新标题索引 & 删除会话同步清理索引
      await driver.persistence.sessions.update("s-live-1", { title: "RenamedSearchHeading" });
      const renamedRes = await driver.persistence.searchSessions!({
        query: "RenamedSearchHeading",
        scope: "title"
      });
      expect(renamedRes.total).toBe(1);

      expect(await driver.persistence.sessions.delete("s-live-1")).toBe(true);
      const afterDelete = await driver.persistence.searchSessions!({ query: "unicode61" });
      expect(afterDelete.total).toBe(0);
    } finally {
      await driver.close();
    }
  }, 15_000);

  it("#101 支持 fs.delete、事件日志 truncateAfter、单调递增 seq 与 FTS5 搜索索引同步重建", async () => {
    const root = await makeTempWorkspace();
    const dbPath = path.join(root, ".tracking-harness", "rewind.db");
    const driver = createTrackedDriver({ workspaceRoot: root, dbPath, enableBrowser: false });

    try {
      await driver.fs.write("/created-in-turn2.txt", "temporary content");
      expect(await driver.fs.exists("/created-in-turn2.txt")).toBe(true);
      await driver.fs.delete!("/created-in-turn2.txt");
      expect(await driver.fs.exists("/created-in-turn2.txt")).toBe(false);
      // 幂等删除不存在的文件不应报错
      await driver.fs.delete!("/created-in-turn2.txt");

      const now = "2026-11-25T10:00:00.000Z";
      await driver.persistence.sessions.create({
        id: "s-rewind",
        title: "Rewind Test Session",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: root,
        lastSeq: 0,
        createdAt: now,
        updatedAt: now
      });

      const e1 = await driver.persistence.events.append("s-rewind", "run-1", {
        type: "message.user",
        messageId: "u1",
        content: "KeepTokenOne preserved question",
        attachments: []
      });
      const e2 = await driver.persistence.events.append("s-rewind", "run-1", {
        type: "message.completed",
        messageId: "a1",
        content: "KeepTokenOne preserved answer"
      });
      const e3 = await driver.persistence.events.append("s-rewind", "run-2", {
        type: "message.user",
        messageId: "u2",
        content: "TruncatedTokenTwo deleted prompt",
        attachments: []
      });
      const e4 = await driver.persistence.events.append("s-rewind", "run-2", {
        type: "message.completed",
        messageId: "a2",
        content: "TruncatedTokenTwo deleted answer"
      });
      expect([e1.seq, e2.seq, e3.seq, e4.seq]).toEqual([1, 2, 3, 4]);

      const truncRes = await driver.persistence.events.truncateAfter!("s-rewind", 2);
      expect(truncRes.deletedCount).toBe(2);
      expect(truncRes.nextSeqBase).toBe(4);

      const remaining = await driver.persistence.events.readAfter("s-rewind", 0);
      expect(remaining.map((e) => e.seq)).toEqual([1, 2]);

      // 被裁剪回合必须同步从 SQLite FTS5 搜索索引移除
      const removedHits = await driver.persistence.searchSessions!({ query: "TruncatedTokenTwo" });
      expect(removedHits.total).toBe(0);
      const keptHits = await driver.persistence.searchSessions!({ query: "KeepTokenOne" });
      expect(keptHits.total).toBe(1);

      // 截断后再追加事件，seq 必须严格单调大于原最大 seq (4 -> 5)
      const e5 = await driver.persistence.events.append("s-rewind", "run-3", {
        type: "session.rewound",
        toSeq: 2,
        restoredFiles: []
      });
      expect(e5.seq).toBe(5);
    } finally {
      await driver.close();
    }
  });

  it("persists session-level reasoningEffort overrides and supports resetting to null", async () => {
    const root = await makeTempWorkspace();
    const dbPath = path.join(root, "harness-reasoning.db");
    const driver = createTrackedDriver({
      workspaceRoot: root,
      dbPath,
      enableBrowser: false
    });
    try {
      const now = new Date().toISOString();
      const created = await driver.persistence.sessions.create({
        id: "s-reason-1",
        title: "Fast Mode Session",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: root,
        reasoningEffort: "off",
        lastSeq: 0,
        createdAt: now,
        updatedAt: now
      });
      expect(created.reasoningEffort).toBe("off");

      const fetched = await driver.persistence.sessions.get("s-reason-1");
      expect(fetched?.reasoningEffort).toBe("off");

      const updated = await driver.persistence.sessions.update("s-reason-1", {
        reasoningEffort: "medium",
        updatedAt: new Date().toISOString()
      });
      expect(updated.reasoningEffort).toBe("medium");

      const cleared = await driver.persistence.sessions.update("s-reason-1", {
        reasoningEffort: null,
        updatedAt: new Date().toISOString()
      });
      expect(cleared.reasoningEffort).toBeUndefined();
      expect((await driver.persistence.sessions.get("s-reason-1"))?.reasoningEffort).toBeUndefined();
    } finally {
      await driver.close();
    }
  });

  it("supports sandbox hostLabel and environmentMode overrides while defaulting to local host (#124)", async () => {
    const root = await makeTempWorkspace();
    const localDriver = createTrackedDriver({
      workspaceRoot: root,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const sandboxDriver = createTrackedDriver({
      workspaceRoot: root,
      dbPath: ":memory:",
      enableBrowser: false,
      environmentMode: "sandbox",
      sandboxId: "local-sbx-ws-demo"
    });
    try {
      const localEnv = await localDriver.env.getEnvironmentInfo(root);
      expect(localEnv.mode).toBe("local");
      expect(localEnv.hostLabel).toBe("This computer");
      expect(localEnv.sandboxId).toBeUndefined();

      const sandboxEnv = await sandboxDriver.env.getEnvironmentInfo(root);
      expect(sandboxEnv.mode).toBe("sandbox");
      expect(sandboxEnv.hostLabel).toBe("Cloud Sandbox (local-sbx-ws-demo)");
      expect(sandboxEnv.sandboxId).toBe("local-sbx-ws-demo");
    } finally {
      await localDriver.close();
      await sandboxDriver.close();
    }
  });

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
        permissionMode: "code",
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

  it("reads SKILL.md with UTF-8 BOM and CRLF line endings normalized to LF", async () => {
    const wsDir = await makeTempWorkspace();
    const homeDir = await makeTempWorkspace();
    const skillDir = path.join(wsDir, ".agents", "skills", "vercel-react-best-practices");
    await fs.mkdir(skillDir, { recursive: true });

    const crlfWithBom =
      "\uFEFF" +
      [
        "---",
        "name: vercel-react-best-practices",
        "description: React and Next.js performance optimization guidelines.",
        "license: MIT",
        "metadata:",
        "  author: vercel",
        '  version: "1.0.0"',
        "---",
        "",
        "# Vercel React Best Practices",
        "Line 1"
      ].join("\r\n");

    await fs.writeFile(path.join(skillDir, "SKILL.md"), crlfWithBom, "utf8");

    expect(normalizeSkillText("\uFEFFa\r\nb\rc\n")).toBe("a\nb\nc\n");
    expect(parseSkillFrontmatter(crlfWithBom)).toEqual({
      name: "vercel-react-best-practices",
      description: "React and Next.js performance optimization guidelines."
    });

    const driver = createTrackedDriver({
      workspaceRoot: wsDir,
      dbPath: ":memory:",
      homeDir,
      enableBrowser: false
    });

    try {
      const skills = await driver.env.listSkills(wsDir);
      const found = skills.find((s) => s.id === "vercel-react-best-practices");
      expect(found?.description).toBe("React and Next.js performance optimization guidelines.");

      const content = await driver.env.readSkillFile?.(
        wsDir,
        "/skills/vercel-react-best-practices/SKILL.md"
      );
      expect(content).not.toBeNull();
      expect(content?.startsWith("---\n")).toBe(true);
      expect(content).not.toContain("\uFEFF");
      expect(content).not.toContain("\r");
      expect(content).toContain('  version: "1.0.0"\n---');
    } finally {
      await driver.close();
    }
  });

  it("persists session group instructions and references and migrates legacy session_groups tables (#106)", async () => {
    const root = await makeTempWorkspace();
    const dbPath = path.join(root, ".tracking-harness", "legacy-groups.db");
    const Database = (await import("better-sqlite3")).default;
    await fs.mkdir(path.dirname(dbPath), { recursive: true });
    const legacyDb = new Database(dbPath);
    legacyDb.exec(`
      CREATE TABLE session_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO session_groups VALUES ('grp-old', '旧版分组', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    legacyDb.close();

    const driver = createLocalDriver({ workspaceRoot: root, dbPath, enableBrowser: false });
    try {
      const migrated = await driver.persistence.sessionGroups.get("grp-old");
      expect(migrated?.name).toBe("旧版分组");
      expect(migrated?.systemInstructions).toBeUndefined();
      expect(migrated?.references).toBeUndefined();

      const updatedLegacy = await driver.persistence.sessionGroups.update("grp-old", {
        description: "研究型项目分组",
        systemInstructions: "所有结论必须附带数据来源。",
        references: [{ id: "ref-1", path: "docs/spec.md", label: "规格说明书" }]
      });
      expect(updatedLegacy.description).toBe("研究型项目分组");
      expect(updatedLegacy.systemInstructions).toBe("所有结论必须附带数据来源。");
      expect(updatedLegacy.references).toEqual([
        { id: "ref-1", path: "docs/spec.md", label: "规格说明书" }
      ]);

      const created = await driver.persistence.sessionGroups.create({
        id: "grp-new",
        name: "架构专项",
        description: "架构评审",
        systemInstructions: "优先关注兼容性边界。",
        references: [{ id: "ref-2", path: "README.md" }],
        sortOrder: 1,
        createdAt: "2026-11-27T00:00:00.000Z",
        updatedAt: "2026-11-27T00:00:00.000Z"
      });
      expect(created.systemInstructions).toBe("优先关注兼容性边界。");
      expect((await driver.persistence.sessionGroups.get("grp-new"))?.references).toHaveLength(1);
    } finally {
      await driver.close();
    }
  });

  it("releases tracked SQLite drivers before removing temp directories so unclosed handles never trigger EBUSY (#153)", async () => {
    const dir = await makeTempWorkspace();
    const localRegistry = new TestResourceRegistry();
    localRegistry.trackDir(dir);

    const closedDriver = localRegistry.trackClosable(
      createLocalDriver({
        workspaceRoot: dir,
        dbPath: path.join(dir, "closed-first.db"),
        enableBrowser: false
      })
    );
    await closedDriver.close();

    // 模拟用例因超时提前中止、未执行 finally close() 的磁盘 WAL SQLite 连接
    const unclosedDriver = localRegistry.trackClosable(
      createLocalDriver({
        workspaceRoot: dir,
        dbPath: path.join(dir, "unclosed-wt.db"),
        enableBrowser: false
      })
    );
    const now = new Date().toISOString();
    await unclosedDriver.persistence.sessions.create({
      id: "sess-unclosed-153",
      title: "Unclosed Handle Regression",
      status: "idle",
      permissionMode: "code",
      workspaceRoot: dir,
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    });
    await unclosedDriver.persistence.events.append("sess-unclosed-153", "run-153", {
      type: "message.user",
      messageId: "m-153",
      content: "verify WAL cleanup before dir removal",
      attachments: []
    });

    await expect(localRegistry.cleanup()).resolves.toBeUndefined();
    await expect(fs.access(dir)).rejects.toThrow();
  }, 15_000);

  it("retries transient Windows EBUSY/EPERM errors and drains remaining tempDirs without leaking across tests (#153)", async () => {
    const attempts: Array<{ targetPath: string; maxRetries: number; retryDelay: number }> = [];
    const transientCodes = ["EBUSY", "EPERM"];
    await removeDirWithRetry("C:\\mock\\transient-dir", {
      maxRetries: 4,
      retryDelayMs: 5,
      rmImpl: async (targetPath, options) => {
        attempts.push({
          targetPath,
          maxRetries: options.maxRetries,
          retryDelay: options.retryDelay
        });
        if (attempts.length <= transientCodes.length) {
          throw Object.assign(new Error("resource busy or locked"), {
            code: transientCodes[attempts.length - 1]
          });
        }
      }
    });
    expect(attempts).toHaveLength(3);
    expect(attempts[0]).toEqual({
      targetPath: "C:\\mock\\transient-dir",
      maxRetries: 5,
      retryDelay: 100
    });

    const dirOk = await makeTempWorkspace();
    const dirFail = await makeTempWorkspace();
    await fs.writeFile(path.join(dirOk, "ok.txt"), "cleanable\n", "utf8");
    await fs.writeFile(path.join(dirFail, "locked.db"), "stub\n", "utf8");

    let closedCount = 0;
    const failedCalls: string[] = [];
    const localRegistry = new TestResourceRegistry();
    localRegistry.trackClosable({
      close: () => {
        closedCount += 1;
      }
    });
    localRegistry.trackDir(dirOk);
    localRegistry.trackDir(dirFail);

    const rmStub: FsRmFn = async (targetPath, options) => {
      if (targetPath === dirFail) {
        failedCalls.push(targetPath);
        throw Object.assign(new Error("EBUSY persistent lock"), { code: "EBUSY" });
      }
      await fs.rm(targetPath, options);
    };

    await expect(
      localRegistry.cleanup({ maxRetries: 1, retryDelayMs: 5, rmImpl: rmStub })
    ).rejects.toThrow(/EBUSY persistent lock/);

    expect(closedCount).toBe(1);
    expect(failedCalls).toHaveLength(2);
    await expect(fs.access(dirOk)).rejects.toThrow();

    // 清理异常后队列必须已排空，绝不将失败目录遗留给后续用例的 afterEach
    await expect(
      localRegistry.cleanup({ maxRetries: 0, retryDelayMs: 1, rmImpl: rmStub })
    ).resolves.toBeUndefined();
    expect(failedCalls).toHaveLength(2);
  });

  it("isolates ephemeral sessions from list/FTS5 search and purges all ephemeral records", async () => {
    const ws = await makeTempWorkspace();
    const dbPath = path.join(ws, "ephemeral-isolation.db");
    const driver = resources.trackClosable(
      createLocalDriver({
        workspaceRoot: ws,
        dbPath,
        enableBrowser: false
      })
    );

    const now = new Date().toISOString();
    const regular = await driver.persistence.sessions.create({
      id: "sess-reg-dl-107",
      title: "普通持久化会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: ws,
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    });
    const eph = await driver.persistence.sessions.create({
      id: "sess-eph-dl-107-1",
      title: "合规临时会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: ws,
      isEphemeral: true,
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    });
    const eph2 = await driver.persistence.sessions.create({
      id: "sess-eph-dl-107-2",
      title: "待单条删除临时会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: ws,
      isEphemeral: true,
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    });

    await driver.persistence.events.append(regular.id, "run-reg", {
      type: "message.user",
      messageId: "msg-reg-1",
      content: "RegularSearchNeedle88 可检索普通内容",
      attachments: []
    });
    await driver.persistence.events.append(eph.id, "run-eph", {
      type: "message.user",
      messageId: "msg-eph-1",
      content: "EphemeralSecretNeedle99 绝不可写入全文索引",
      attachments: []
    });

    const visibleList = await driver.persistence.sessions.list();
    expect(visibleList.map((s) => s.id)).toContain(regular.id);
    expect(visibleList.map((s) => s.id)).not.toContain(eph.id);

    const secretSearch = await driver.persistence.searchSessions!({
      query: "EphemeralSecretNeedle99",
      scope: "all",
      includeArchived: true
    });
    expect(secretSearch.items).toHaveLength(0);

    const regularSearch = await driver.persistence.searchSessions!({
      query: "RegularSearchNeedle88",
      scope: "all",
      includeArchived: true
    });
    expect(regularSearch.items.map((item) => item.sessionId)).toContain(regular.id);

    expect(await driver.persistence.sessions.delete(eph2.id)).toBe(true);
    expect(await driver.persistence.sessions.get(eph2.id)).toBeNull();

    const purged = await driver.persistence.sessions.purgeEphemeral?.();
    expect(purged).toBeGreaterThanOrEqual(1);
    expect(await driver.persistence.sessions.get(eph.id)).toBeNull();
    expect(await driver.persistence.events.readAfter(eph.id, 0)).toHaveLength(0);
    expect(await driver.persistence.sessions.get(regular.id)).not.toBeNull();
  });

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

  it("lists and reads skill ancillary directories/files while blocking traversal and symlink escapes (#177)", async () => {
    const wsDir = await makeTempWorkspace();
    const homeDir = await makeTempWorkspace();
    const outsideDir = await makeTempWorkspace();

    const skillDir = path.join(wsDir, ".agents", "skills", "audit-kit");
    await fs.mkdir(path.join(skillDir, "references"), { recursive: true });
    await fs.mkdir(path.join(skillDir, "templates"), { recursive: true });
    await fs.mkdir(path.join(skillDir, "scripts"), { recursive: true });

    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: audit-kit\ndescription: Audit kit with ancillary files\n---\n# Audit Kit\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(skillDir, "references", "checklist.md"),
      "# Checklist\n- Verify RBAC\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(skillDir, "templates", "report.json"),
      '{"ok":true,"section":"summary"}\n',
      "utf8"
    );
    await fs.writeFile(
      path.join(skillDir, "scripts", "check.sh"),
      "#!/usr/bin/env bash\necho ok\n",
      "utf8"
    );

    // 在外部目录放一个敏感文件，并尝试在技能目录内建符号链接逃逸（若系统禁止创建则跳过符号链接子断言）
    const outsideSecret = path.join(outsideDir, "host-secret.txt");
    await fs.writeFile(outsideSecret, "TOP_SECRET_OUTSIDE\n", "utf8");
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideSecret, path.join(skillDir, "references", "leak.txt"), "file");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    const driver = createTrackedDriver({
      workspaceRoot: wsDir,
      dbPath: ":memory:",
      homeDir,
      enableBrowser: false
    });

    try {
      const rootEntries = await driver.env.listSkillEntries?.(wsDir, "/skills/audit-kit");
      expect(rootEntries?.map((e) => e.path)).toEqual([
        "/audit-kit/references/",
        "/audit-kit/scripts/",
        "/audit-kit/templates/",
        "/audit-kit/SKILL.md"
      ]);
      expect(rootEntries?.find((e) => e.name === "references")?.isDir).toBe(true);

      const refEntries = await driver.env.listSkillEntries?.(wsDir, "/skills/audit-kit/references");
      expect(refEntries?.map((e) => e.path)).toEqual(["/audit-kit/references/checklist.md"]);
      if (symlinkCreated) {
        expect(refEntries?.some((e) => e.name === "leak.txt")).toBe(false);
        expect(
          await driver.env.readSkillFile?.(wsDir, "/skills/audit-kit/references/leak.txt")
        ).toBeNull();
      }

      const tplBody = await driver.env.readSkillFile?.(wsDir, "/skills/audit-kit/templates/report.json");
      expect(tplBody).toBe('{"ok":true,"section":"summary"}\n');

      const scriptBody = await driver.env.readSkillFile?.(wsDir, "/skills/audit-kit/scripts/check.sh");
      expect(scriptBody).toContain("echo ok");

      // 路径穿越与不存在技能均返回 null
      expect(await driver.env.listSkillEntries?.(wsDir, "/skills/audit-kit/..")).toBeNull();
      expect(await driver.env.listSkillEntries?.(wsDir, "/skills/audit-kit/../..")).toBeNull();
      expect(await driver.env.readSkillFile?.(wsDir, "/skills/audit-kit/../../secret.txt")).toBeNull();
      expect(await driver.env.listSkillEntries?.(wsDir, "/skills/missing-skill")).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it("handles drive/filesystem root paths without double-separator boundary false negatives", async () => {
    const fsRoot = path.parse(process.cwd()).root;
    const childPath = path.join(fsRoot, "sample-project", "README.md");

    expect(isPathSameOrInside(fsRoot, fsRoot)).toBe(true);
    expect(isPathSameOrInside(fsRoot, childPath)).toBe(true);

    const fsDriver = new LocalFileSystemDriver(fsRoot);
    expect(fsDriver.getRootPath()).toBe(path.resolve(fsRoot));
    // 根目录挂载后列举与探测子路径不应因双分隔符误判 Path traversal denied
    await expect(fsDriver.lsInfo("/")).resolves.toEqual(expect.any(Array));
    await expect(fsDriver.exists("/__non_existent_probe__")).resolves.toBe(false);
  });

  it("writes and reads raw binary bytes losslessly with traversal protection and root isolation (#175)", async () => {
    const baseDir = resources.trackDir(await fs.mkdtemp(path.join(os.tmpdir(), "th-local-bin-175-")));
    const rootMain = path.join(baseDir, "main");
    const rootWt = path.join(baseDir, "wt");
    await fs.mkdir(rootMain, { recursive: true });
    await fs.mkdir(rootWt, { recursive: true });

    const fsDriver = new LocalFileSystemDriver(rootMain);
    const pngAndNonUtf8Bytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0xff, 0xfe, 0x80, 0x9f, 0x7f, 0x25, 0x50, 0x44, 0x46
    ]);

    const writeRes = await fsDriver.writeBinary("/.tracking-harness/uploads/raw.png", pngAndNonUtf8Bytes);
    expect(writeRes).toEqual({ path: "/.tracking-harness/uploads/raw.png" });

    const readBack = await fsDriver.readBinary("/.tracking-harness/uploads/raw.png");
    expect(Buffer.from(readBack).equals(Buffer.from(pngAndNonUtf8Bytes))).toBe(true);

    // 路径穿越必须被拦截
    await expect(fsDriver.readBinary("../../outside.bin")).rejects.toThrow(/traversal denied/);
    const badWrite = await fsDriver.writeBinary("../../outside.bin", pngAndNonUtf8Bytes);
    expect(badWrite.error).toMatch(/traversal denied/);

    // withRootPath 隔离写入另一目录
    const wtFs = fsDriver.withRootPath(rootWt);
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x00, 0xd1]);
    await wtFs.writeBinary!("/.tracking-harness/uploads/doc.pdf", pdfBytes);
    expect(await fsDriver.exists("/.tracking-harness/uploads/doc.pdf")).toBe(false);
    expect(Buffer.from(await wtFs.readBinary!("/.tracking-harness/uploads/doc.pdf")).equals(Buffer.from(pdfBytes))).toBe(true);
  });

  it("stats files and directories safely while rejecting path traversal (#179)", async () => {
    const baseDir = resources.trackDir(await fs.mkdtemp(path.join(os.tmpdir(), "th-local-stat-179-")));
    const fsDriver = new LocalFileSystemDriver(baseDir);

    await fsDriver.write("/docs/readme.md", "hello stat\n");
    const fileStat = await fsDriver.stat("/docs/readme.md");
    expect(fileStat.path).toBe("/docs/readme.md");
    expect(fileStat.name).toBe("readme.md");
    expect(fileStat.isDir).toBe(false);
    expect(fileStat.size).toBe(11);
    expect(typeof fileStat.modifiedAt).toBe("string");

    const dirStat = await fsDriver.stat("/docs");
    expect(dirStat.path).toBe("/docs");
    expect(dirStat.name).toBe("docs");
    expect(dirStat.isDir).toBe(true);
    expect(dirStat.size).toBe(0);

    await expect(fsDriver.stat("../../outside.txt")).rejects.toThrow(/traversal denied/);
    await expect(fsDriver.stat("/missing.txt")).rejects.toThrow(/ENOENT/);
  });

  it("parses SKILL.md allowed-tools across YAML formats and omits field when absent (#207)", async () => {
    const wsDir = await makeTempWorkspace();
    const skillsRoot = path.join(wsDir, ".agents", "skills");

    await fs.mkdir(path.join(skillsRoot, "yaml-list-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsRoot, "yaml-list-skill", "SKILL.md"),
      [
        "---",
        "name: yaml-list-skill",
        "description: YAML list allowed-tools",
        "allowed-tools:",
        "  - read_file",
        "  - grep",
        "---",
        "",
        "# YAML List Skill"
      ].join("\n"),
      "utf8"
    );

    await fs.mkdir(path.join(skillsRoot, "scalar-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsRoot, "scalar-skill", "SKILL.md"),
      [
        "---",
        "name: scalar-skill",
        "description: Comma and space separated allowed-tools",
        "allowed-tools: read_file, glob ls",
        "---",
        "",
        "# Scalar Skill"
      ].join("\n"),
      "utf8"
    );

    await fs.mkdir(path.join(skillsRoot, "open-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsRoot, "open-skill", "SKILL.md"),
      [
        "---",
        "name: open-skill",
        "description: Unrestricted skill",
        "---",
        "",
        "# Open Skill",
        "allowed-tools: execute"
      ].join("\n"),
      "utf8"
    );

    expect(
      parseSkillFrontmatter(
        "---\nname: inline\ndescription: d\nallowed-tools: [read_file, write_file]\n---\nBody"
      )
    ).toEqual({
      name: "inline",
      description: "d",
      allowedTools: ["read_file", "write_file"]
    });

    const collected = await collectSkillsFromDirectories([
      { dir: skillsRoot, scope: "project" }
    ]);
    const byId = new Map(collected.map((item) => [item.id, item]));
    expect(byId.get("yaml-list-skill")?.allowedTools).toEqual(["read_file", "grep"]);
    expect(byId.get("scalar-skill")?.allowedTools).toEqual(["read_file", "glob", "ls"]);
    expect(byId.get("open-skill")?.allowedTools).toBeUndefined();
    expect("allowedTools" in (byId.get("open-skill") ?? {})).toBe(false);
  });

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

  it("#235 ripgrep 正则搜索、.gitignore 共享忽略、流式读取护栏与严格编辑语义", async () => {
    const root = await makeTempWorkspace();
    const fsDriver = new LocalFileSystemDriver(root);

    await fs.writeFile(path.join(root, ".gitignore"), "ignored_dir/\nsecret.log\n", "utf8");
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.mkdir(path.join(root, "ignored_dir"), { recursive: true });
    await fs.mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });

    await fs.writeFile(path.join(root, "src", "alpha.ts"), "export const token_123 = 'ok';\n", "utf8");
    await fs.writeFile(path.join(root, "src", "beta.ts"), "export const token_456 = 'ok';\n", "utf8");
    await fs.writeFile(path.join(root, "ignored_dir", "hidden.ts"), "export const token_999 = 'ignored';\n", "utf8");
    await fs.writeFile(path.join(root, "secret.log"), "token_777\n", "utf8");
    await fs.writeFile(path.join(root, "node_modules", "pkg", "index.js"), "token_888\n", "utf8");
    // 超过 512KB 的大文件默认跳过
    await fs.writeFile(path.join(root, "src", "huge.txt"), `token_555\n${"x".repeat(600 * 1024)}`, "utf8");

    // 1. 正则搜索与 .gitignore / node_modules / >512KB 跳过
    const regexHits = await fsDriver.grepDetailed("token_\\d{3}", "/", "*.ts");
    expect(regexHits.error).toBeUndefined();
    expect(regexHits.matches.map((m) => m.path).sort()).toEqual(["/src/alpha.ts", "/src/beta.ts"]);

    // 2. 显式指向 gitignored 单文件时仍可搜索
    const explicitIgnored = await fsDriver.grepDetailed("token_777", "/secret.log");
    expect(explicitIgnored.error).toBeUndefined();
    expect(explicitIgnored.matches).toHaveLength(1);
    expect(explicitIgnored.matches[0]?.path).toBe("/secret.log");

    // 3. 非法正则返回可改写诊断而非空结果
    const badRegex = await fsDriver.grepRaw("[unclosed(", "/");
    expect(typeof badRegex).toBe("string");
    expect(String(badRegex)).toContain("正则");

    // 4. 命中上限截断标记
    const capped = await fsDriver.grepDetailed("token_\\d+", "/", null, { maxMatches: 1 });
    expect(capped.matches).toHaveLength(1);
    expect(capped.truncated).toBe(true);

    // 5. 缺失 rg 时显式报错，绝不静默退化回 JS 子串扫描
    const prevRg = process.env.HARNESS_RG_PATH;
    process.env.HARNESS_RG_PATH = path.join(root, "missing-rg-bin");
    resetRipgrepBinaryCache();
    try {
      const noRgRes = await fsDriver.grepRaw("token_123", "/");
      expect(typeof noRgRes).toBe("string");
      expect(String(noRgRes)).toContain("ripgrep");
    } finally {
      if (prevRg === undefined) delete process.env.HARNESS_RG_PATH;
      else process.env.HARNESS_RG_PATH = prevRg;
      resetRipgrepBinaryCache();
    }

    // 6. glob 与 grep 共用同一套忽略规则，按 mtime 倒序且支持截断标记
    const futureTime = new Date(Date.now() + 5000);
    await fs.utimes(path.join(root, "src", "alpha.ts"), futureTime, futureTime);
    const globRes = await fsDriver.globDetailed("**/*.ts", "/");
    expect(globRes.entries.map((e) => e.path)).toEqual(["/src/alpha.ts", "/src/beta.ts"]);
    expect(globRes.entries.every((e) => !e.isDir && e.size > 0)).toBe(true);
    const globCapped = await fsDriver.globDetailed("**/*", "/", { limit: 1 });
    expect(globCapped.entries).toHaveLength(1);
    expect(globCapped.truncated).toBe(true);
    expect(globCapped.totalCount).toBeGreaterThan(1);

    // 7. readWindow 分层护栏与 allowLarge
    const manyLines = Array.from({ length: 1200 }, (_, i) => `line_${i + 1}_${"a".repeat(300)}`).join("\n");
    await fs.writeFile(path.join(root, "src", "large.txt"), manyLines, "utf8");
    const part1 = await fsDriver.readWindow("/src/large.txt", { offset: 0, limit: 500 });
    expect(part1.partial).toBe(true);
    expect(part1.hasMore).toBe(true);
    expect(part1.truncatedByBudget).toBe(true);
    expect(part1.startLine).toBe(1);
    expect(part1.endLine).toBe(part1.nextOffset);
    expect(part1.endLine).toBeGreaterThan(100);
    expect(part1.endLine).toBeLessThan(500);

    const largeAll = await fsDriver.readWindow("/src/large.txt", { allowLarge: true });
    expect(largeAll.partial).toBe(false);
    expect(largeAll.totalLines).toBe(1200);

    // 8. edit 严格唯一匹配与编码拒绝
    await fs.writeFile(path.join(root, "src", "dup.txt"), "foo bar\nfoo bar\n", "utf8");
    const dupFail = await fsDriver.edit("/src/dup.txt", "foo", "baz", false);
    expect(dupFail.error).toContain("multiple occurrences");
    expect(dupFail.error).toContain("replace_all");
    expect(await fs.readFile(path.join(root, "src", "dup.txt"), "utf8")).toBe("foo bar\nfoo bar\n");

    const zeroFail = await fsDriver.edit("/src/dup.txt", "missing", "baz", false);
    expect(zeroFail.error).toContain("String not found");

    const dupAll = await fsDriver.edit("/src/dup.txt", "foo", "baz", true);
    expect(dupAll.occurrences).toBe(2);

    await fs.writeFile(path.join(root, "src", "invalid-utf8.txt"), Buffer.from([0xff, 0xfe, 0x41]));
    const invalidUtf8Edit = await fsDriver.edit("/src/invalid-utf8.txt", "A", "B", false);
    expect(invalidUtf8Edit.error).toContain("UTF-8");

    const badWrite = await fsDriver.write("/src/malformed.txt", "bad\uD800surrogate");
    expect(badWrite.error).toContain("代理项");
  });

  it("supports creating, editing, importing skills safely across scopes and rejects traversal (#181)", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-skill-write-181-"));
    const ws = path.join(base, "ws");
    const home = path.join(base, "home");
    const outside = path.join(base, "outside");
    await fs.mkdir(ws, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(outside, { recursive: true });

    const driver = createLocalDriver({
      workspaceRoot: ws,
      homeDir: home,
      dbPath: ":memory:",
      enableBrowser: false
    });
    let sbxLocal: ReturnType<typeof createLocalDriver> | null = null;

    try {
      // 1. 项目作用域创建 & 重名拦截
      const created = await driver.env.writeSkillFile!(ws, {
        id: "proj-writer",
        scope: "project",
        content: "---\nname: Project Writer\ndescription: 编写项目规范\n---\n\n# V1",
        mode: "create"
      });
      expect(created.id).toBe("proj-writer");
      expect(created.scope).toBe("project");
      expect(
        await fs.readFile(path.join(ws, ".tracking-harness", "skills", "proj-writer", "SKILL.md"), "utf8")
      ).toContain("# V1");

      await expect(
        driver.env.writeSkillFile!(ws, {
          id: "proj-writer",
          scope: "project",
          content: "# Dup",
          mode: "create"
        })
      ).rejects.toThrow(/已存在技能/);

      // 2. 编辑既有 .agents/skills 技能应原地更新，同时写入 global 作用域不污染项目
      const agentsSkillDir = path.join(ws, ".agents", "skills", "legacy-agent-skill");
      await fs.mkdir(agentsSkillDir, { recursive: true });
      await fs.writeFile(path.join(agentsSkillDir, "SKILL.md"), "---\ndescription: Old\n---\n# Old", "utf8");
      await driver.env.writeSkillFile!(ws, {
        id: "legacy-agent-skill",
        scope: "project",
        content: "---\ndescription: New\n---\n\n# Updated In Place",
        mode: "edit"
      });
      expect(await fs.readFile(path.join(agentsSkillDir, "SKILL.md"), "utf8")).toContain(
        "# Updated In Place"
      );

      await driver.env.writeSkillFile!(ws, {
        id: "global-helper",
        scope: "global",
        content: "---\ndescription: Global skill\n---\n\n# Global Helper",
        mode: "create"
      });
      expect(
        await fs.readFile(path.join(home, ".tracking-harness", "skills", "global-helper", "SKILL.md"), "utf8")
      ).toContain("# Global Helper");

      // 3. 目录导入（含附属文件）与非法导入拒绝
      await driver.env.writeSkillFile!(ws, {
        id: "imported-pack",
        scope: "project",
        files: [
          { relativePath: "SKILL.md", content: "---\ndescription: Imported Pack\n---\n\n# Pack V1" },
          { relativePath: "references/guide.md", content: "Extra docs" }
        ]
      });
      expect(
        await fs.readFile(
          path.join(ws, ".tracking-harness", "skills", "imported-pack", "references", "guide.md"),
          "utf8"
        )
      ).toBe("Extra docs");

      await expect(
        driver.env.writeSkillFile!(ws, {
          id: "../escape",
          scope: "project",
          content: "# Evil",
          mode: "create"
        })
      ).rejects.toThrow(/非法字符或路径穿越/);

      await expect(
        driver.env.writeSkillFile!(ws, {
          id: "empty-skill",
          scope: "project",
          content: "   \n  ",
          mode: "create"
        })
      ).rejects.toThrow(/不能为空/);

      await expect(
        driver.env.writeSkillFile!(ws, {
          id: "missing-manifest",
          scope: "project",
          files: [{ relativePath: "README.md", content: "no skill md" }]
        })
      ).rejects.toThrow(/缺少顶层 SKILL\.md/);

      await expect(
        driver.env.writeSkillFile!(ws, {
          id: "bad-rel",
          scope: "project",
          files: [
            { relativePath: "SKILL.md", content: "# ok" },
            { relativePath: "../outside.txt", content: "pwn" }
          ]
        })
      ).rejects.toThrow(/路径穿越/);

      // 4. 沙箱复用的 local-process 模式下，global 只能写入 dataDir/skills，不得越界写入 homeDir
      const sbxData = path.join(base, "sbx-data");
      sbxLocal = createLocalDriver({
        workspaceRoot: ws,
        homeDir: home,
        dataDir: sbxData,
        dbPath: path.join(sbxData, "harness.db"),
        environmentMode: "sandbox",
        enableBrowser: false
      });
      await sbxLocal.env.writeSkillFile!(ws, {
        id: "sbx-global-only",
        scope: "global",
        content: "---\ndescription: Sandbox global\n---\n\n# Sandbox Only",
        mode: "create"
      });
      expect(
        await fs.readFile(path.join(sbxData, "skills", "sbx-global-only", "SKILL.md"), "utf8")
      ).toContain("# Sandbox Only");
      await expect(
        fs.access(path.join(home, ".tracking-harness", "skills", "sbx-global-only", "SKILL.md"))
      ).rejects.toThrow();
    } finally {
      await sbxLocal?.close();
      await driver.close();
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it("#182 技能列表优先使用 frontmatter name 作为显示名，支持引号与块标量，保留目录 id 唯一性", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-skill-name-182-"));
    resources.trackDir(base);
    const skillsDir = path.join(base, "skills");

    await fs.mkdir(path.join(skillsDir, "example-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "example-skill", "SKILL.md"),
      "---\nname: 示例技能\ndescription: 中文展示名示例\n---\n# 示例\n",
      "utf8"
    );

    await fs.mkdir(path.join(skillsDir, "quoted-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "quoted-skill", "SKILL.md"),
      "---\nname: \"引用: 技能名称\"\ndescription: 带引号标题\n---\n# Quoted\n",
      "utf8"
    );

    await fs.mkdir(path.join(skillsDir, "block-folded-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "block-folded-skill", "SKILL.md"),
      "---\nname: >-\n  多行折叠\n  显示名\ndescription: folded\n---\n# Folded\n",
      "utf8"
    );

    await fs.mkdir(path.join(skillsDir, "block-literal-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "block-literal-skill", "SKILL.md"),
      "---\nname: |-\n  字面块\n  显示名\ndescription: literal\n---\n# Literal\n",
      "utf8"
    );

    await fs.mkdir(path.join(skillsDir, "fallback-empty-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "fallback-empty-skill", "SKILL.md"),
      "---\nname: \"   \"\ndescription: empty name fallback\n---\n# Fallback\n",
      "utf8"
    );

    // 同名显示名但不同目录名不得合并或覆盖 id
    await fs.mkdir(path.join(skillsDir, "duplicate-display-a"), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "duplicate-display-a", "SKILL.md"),
      "---\nname: 相同显示名\ndescription: A\n---\n",
      "utf8"
    );
    await fs.mkdir(path.join(skillsDir, "duplicate-display-b"), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "duplicate-display-b", "SKILL.md"),
      "---\nname: 相同显示名\ndescription: B\n---\n",
      "utf8"
    );

    const collected = await collectSkillsFromDirectories([{ dir: skillsDir, scope: "project" }]);
    const byId = new Map(collected.map((s) => [s.id, s]));

    expect(byId.get("example-skill")).toMatchObject({
      id: "example-skill",
      name: "示例技能",
      path: "/skills/example-skill/SKILL.md"
    });
    expect(byId.get("quoted-skill")?.name).toBe("引用: 技能名称");
    expect(byId.get("block-folded-skill")?.name).toBe("多行折叠 显示名");
    expect(byId.get("block-literal-skill")?.name).toBe("字面块 显示名");
    expect(byId.get("fallback-empty-skill")?.name).toBe("fallback-empty-skill");
    expect(byId.get("duplicate-display-a")?.name).toBe("相同显示名");
    expect(byId.get("duplicate-display-b")?.name).toBe("相同显示名");
    expect(collected.filter((s) => s.name === "相同显示名")).toHaveLength(2);
  });

  it("aborts running shell process tree immediately on AbortSignal without letting child write files", async () => {
    const root = await makeTempWorkspace();
    const driver = createTrackedDriver({
      workspaceRoot: root,
      dbPath: path.join(root, ".tracking-harness", "abort-shell.db"),
      enableBrowser: false
    });
    try {
      const markerPath = path.join(root, "late-local-marker.txt");
      const ac = new AbortController();
      const cmd = `node -e "setTimeout(()=>require('fs').writeFileSync('late-local-marker.txt','late'),800)"`;
      const promise = driver.shell.execute(cmd, { signal: ac.signal, timeoutMs: 10_000 });
      setTimeout(() => ac.abort(), 80);
      const res = await promise;
      expect(res.exitCode).toBe(130);
      expect(res.output).toContain("[Aborted]");

      await new Promise((r) => setTimeout(r, 950));
      await expect(fs.access(markerPath)).rejects.toThrow();

      const preAborted = new AbortController();
      preAborted.abort();
      const preRes = await driver.shell.execute(cmd, { signal: preAborted.signal });
      expect(preRes.exitCode).toBe(130);
      expect(preRes.output).toContain("[Aborted]");
      await new Promise((r) => setTimeout(r, 950));
      await expect(fs.access(markerPath)).rejects.toThrow();
    } finally {
      await driver.close();
    }
  }, 15_000);

  it("maps /workspace virtual mount alias safely without hijacking real workspace directories or weakening traversal checks", async () => {
    const root = await makeTempWorkspace();
    const fsDriver = new LocalFileSystemDriver(root);

    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.writeFile(
      path.join(root, "src", "memory.ts"),
      "export const botMemory = 'memory_content';\n",
      "utf8"
    );
    await fs.writeFile(path.join(root, "AGENTS.md"), "# Agent Rules\n", "utf8");

    // 1. 无真实 workspace 目录时，读/搜/列/编辑均将 /workspace 与 /workspace/... 映射至工作区根
    const grepRoot = await fsDriver.grepDetailed(
      "memory_content|botMemory|AGENTS\\.md",
      "/workspace",
      "*.{ts,tsx,sql,md}"
    );
    expect(grepRoot.error).toBeUndefined();
    expect(grepRoot.matches.map((m) => m.path).sort()).toEqual(["/src/memory.ts"]);

    const grepSub = await fsDriver.grepDetailed("botMemory", "/workspace/src");
    expect(grepSub.error).toBeUndefined();
    expect(grepSub.matches).toHaveLength(1);
    expect(grepSub.matches[0]?.path).toBe("/src/memory.ts");

    const globAlias = await fsDriver.globDetailed("**/*.ts", "/workspace");
    expect(globAlias.entries.map((e) => e.path)).toEqual(["/src/memory.ts"]);

    const lsAlias = await fsDriver.lsInfo("/workspace");
    expect(lsAlias.some((e) => e.name === "AGENTS.md" && e.path === "/AGENTS.md")).toBe(true);

    const readAlias = await fsDriver.read("/workspace/src/memory.ts");
    expect(readAlias).toContain("botMemory");

    const statAlias = await fsDriver.stat("/workspace");
    expect(statAlias.path).toBe("/");
    expect(statAlias.isDir).toBe(true);

    const editAlias = await fsDriver.edit(
      "/workspace/src/memory.ts",
      "memory_content",
      "updated_memory"
    );
    expect(editAlias.error).toBeUndefined();
    expect(editAlias.path).toBe("/src/memory.ts");
    expect(await fsDriver.read("/src/memory.ts")).toContain("updated_memory");

    // 2. 同前缀非子目录虚拟路径不得被误判越界，工作区内绝对路径（含前导 / 的盘符路径）应可正常解析
    const rootBasename = path.basename(root);
    const siblingVirtualPath = `/${rootBasename}-extra/file.ts`;
    const writtenSibling = await fsDriver.write(siblingVirtualPath, "export const sibling = 1;\n");
    expect(writtenSibling.error).toBeUndefined();
    expect(writtenSibling.path).toBe(siblingVirtualPath);

    const absTarget = path.join(root, "src", "memory.ts");
    expect(await fsDriver.read(absTarget)).toContain("updated_memory");
    if (process.platform === "win32") {
      const slashedWinAbs = `/${absTarget.replaceAll("\\", "/")}`;
      expect(await fsDriver.read(slashedWinAbs)).toContain("updated_memory");
    }

    // 3. write / exists 不静默剥离 /workspace，避免误改根或妨碍创建真实 workspace/ 目录
    expect(await fsDriver.exists("/workspace")).toBe(false);
    const writeRealWs = await fsDriver.write("/workspace/nested.ts", "export const nested = true;\n");
    expect(writeRealWs.error).toBeUndefined();
    expect(writeRealWs.path).toBe("/workspace/nested.ts");
    expect(await fsDriver.exists("/workspace")).toBe(true);

    // 4. 工作区根下存在真实 workspace/ 目录时，读/搜/列必须指向真实 workspace/ 而非根
    const realWsGrep = await fsDriver.grepDetailed("nested|updated_memory", "/workspace");
    expect(realWsGrep.error).toBeUndefined();
    expect(realWsGrep.matches.map((m) => m.path)).toEqual(["/workspace/nested.ts"]);

    const realWsLs = await fsDriver.lsInfo("/workspace");
    expect(realWsLs.map((e) => e.path)).toEqual(["/workspace/nested.ts"]);
    expect(await fsDriver.read("/workspace/nested.ts")).toContain("nested = true");

    // 5. 越界防护：/workspace/../../outside.txt 与工作区外绝对路径仍严格拒绝
    await expect(fsDriver.read("/workspace/../../outside.txt")).rejects.toThrow(
      /Path traversal denied/
    );
    const outsideAbs = path.resolve(root, "..", "outside-forbidden.txt");
    await expect(fsDriver.read(outsideAbs)).rejects.toThrow(/Path traversal denied/);
  });
});
