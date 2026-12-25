import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { LocalEnvMetadataDriver } from "../env-driver.js";
import { LocalFileSystemDriver } from "../fs-driver.js";
import { SqlitePersistenceDriver } from "../sqlite-persistence.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Local projects persistence, migration & multi-root fs", () => {
  it("migrates legacy sessions workspace_root and worktree repoRoot into initial projects", async () => {
    const tmp = await makeTempDir("th-proj-mig-");
    const dbPath = path.join(tmp, "harness.db");
    const repoAlpha = path.join(tmp, "alpha-repo");
    const repoBeta = path.join(tmp, "beta-repo");
    await fs.mkdir(repoAlpha, { recursive: true });
    await fs.mkdir(repoBeta, { recursive: true });

    // 模拟未含 project_id 与 projects 表的旧版 SQLite 数据库
    const legacyDb = new Database(dbPath);
    legacyDb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        model_id TEXT,
        last_seq INTEGER NOT NULL DEFAULT 0,
        is_unread INTEGER NOT NULL DEFAULT 0,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        is_archived INTEGER NOT NULL DEFAULT 0,
        is_ephemeral INTEGER NOT NULL DEFAULT 0,
        group_id TEXT,
        worktree_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_user_message_at TEXT
      );
    `);
    legacyDb
      .prepare(
        `INSERT INTO sessions (id, title, status, permission_mode, workspace_root, last_seq, created_at, updated_at, last_user_message_at)
         VALUES (?, ?, 'idle', 'auto', ?, 2, ?, ?, ?)`
      )
      .run(
        "sess_a1",
        "Alpha 会话 1",
        repoAlpha,
        "2026-10-01T10:00:00.000Z",
        "2026-10-01T10:05:00.000Z",
        "2026-10-01T10:05:00.000Z"
      );
    legacyDb
      .prepare(
        `INSERT INTO sessions (id, title, status, permission_mode, workspace_root, worktree_json, last_seq, created_at, updated_at, last_user_message_at)
         VALUES (?, ?, 'idle', 'auto', ?, ?, 1, ?, ?, ?)`
      )
      .run(
        "sess_a2",
        "Alpha Worktree 会话",
        path.join(tmp, "wt-alpha"),
        JSON.stringify({
          path: path.join(tmp, "wt-alpha"),
          branch: "th/feat-1",
          repoRoot: repoAlpha
        }),
        "2026-10-02T10:00:00.000Z",
        "2026-10-02T10:00:00.000Z",
        "2026-10-02T10:00:00.000Z"
      );
    legacyDb
      .prepare(
        `INSERT INTO sessions (id, title, status, permission_mode, workspace_root, last_seq, created_at, updated_at, last_user_message_at)
         VALUES (?, ?, 'idle', 'auto', ?, 0, ?, ?, ?)`
      )
      .run(
        "sess_b1",
        "Beta 会话",
        repoBeta,
        "2026-10-03T10:00:00.000Z",
        "2026-10-03T10:00:00.000Z",
        "2026-10-03T10:00:00.000Z"
      );
    legacyDb.close();

    const persistence = new SqlitePersistenceDriver(dbPath);
    try {
      const projects = await persistence.projects.list();
      expect(projects).toHaveLength(2);
      const alphaProj = projects.find((p) => p.name === "alpha-repo");
      const betaProj = projects.find((p) => p.name === "beta-repo");
      expect(alphaProj).toBeDefined();
      expect(betaProj).toBeDefined();
      expect(alphaProj!.directories).toHaveLength(1);
      expect(alphaProj!.directories[0]!.isPrimary).toBe(true);

      const sA1 = await persistence.sessions.get("sess_a1");
      const sA2 = await persistence.sessions.get("sess_a2");
      const sB1 = await persistence.sessions.get("sess_b1");
      expect(sA1?.projectId).toBe(alphaProj!.id);
      expect(sA2?.projectId).toBe(alphaProj!.id);
      expect(sB1?.projectId).toBe(betaProj!.id);
    } finally {
      await persistence.close();
    }
  });

  it("supports multi-directory CRUD, duplicate dir across projects, primary promotion, 0-dir project, and detach on delete", async () => {
    const persistence = new SqlitePersistenceDriver(":memory:");
    try {
      const p1 = await persistence.projects.create({
        name: "主项目",
        directoryPaths: ["/repo/shared", "/repo/extra"]
      });
      expect(p1.directories).toHaveLength(2);
      expect(p1.directories[0]!.isPrimary).toBe(true);

      // 允许同一目录关联到多个不同项目
      const p2 = await persistence.projects.create({
        name: "辅助项目",
        directoryPaths: ["/repo/shared"]
      });
      expect(p2.directories[0]!.path).toBe("/repo/shared");

      // 自定义项目名称
      const renamed = await persistence.projects.update(p1.id, { name: "自定义平台项目" });
      expect(renamed.name).toBe("自定义平台项目");

      // 删除主目录自动顺延下一个目录为主目录
      const afterRemovePrimary = await persistence.projects.removeDirectory(
        p1.id,
        p1.directories[0]!.id
      );
      expect(afterRemovePrimary.directories).toHaveLength(1);
      expect(afterRemovePrimary.directories[0]!.path).toBe("/repo/extra");
      expect(afterRemovePrimary.directories[0]!.isPrimary).toBe(true);

      // 允许删除最后一个目录变成 0 目录项目
      const zeroDirProj = await persistence.projects.removeDirectory(
        p1.id,
        afterRemovePrimary.directories[0]!.id
      );
      expect(zeroDirProj.directories).toHaveLength(0);

      // 重新添加两个目录并切换主目录
      const withD1 = await persistence.projects.addDirectory(p1.id, "/repo/one");
      const withD2 = await persistence.projects.addDirectory(p1.id, "/repo/two");
      expect(withD1.directories[0]!.isPrimary).toBe(true);
      const promoted = await persistence.projects.setPrimaryDirectory(
        p1.id,
        withD2.directories[1]!.id
      );
      expect(promoted.directories.find((d) => d.path === "/repo/two")?.isPrimary).toBe(true);

      // 删除项目时保留历史会话并将其 projectId 置空
      await persistence.sessions.create({
        id: "sess_p1",
        title: "测试会话",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/repo/two",
        projectId: p1.id,
        lastSeq: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
      const delRes = await persistence.projects.delete(p1.id);
      expect(delRes.deleted).toBe(true);
      expect(delRes.detachedSessionCount).toBe(1);

      const detachedSession = await persistence.sessions.get("sess_p1");
      expect(detachedSession).not.toBeNull();
      expect(detachedSession?.projectId).toBeUndefined();
    } finally {
      await persistence.close();
    }
  });

  it("allows reading/writing additional authorized directories while blocking outside paths and keeping tree scoped to primary", async () => {
    const tmp = await makeTempDir("th-multi-fs-");
    const primaryDir = path.join(tmp, "primary");
    const extraDir = path.join(tmp, "extra");
    const forbiddenDir = path.join(tmp, "forbidden");
    await Promise.all([
      fs.mkdir(primaryDir, { recursive: true }),
      fs.mkdir(extraDir, { recursive: true }),
      fs.mkdir(forbiddenDir, { recursive: true })
    ]);
    await fs.writeFile(path.join(primaryDir, "main.txt"), "hello primary", "utf8");
    await fs.writeFile(path.join(extraDir, "shared.txt"), "hello extra", "utf8");
    await fs.writeFile(path.join(forbiddenDir, "secret.txt"), "forbidden", "utf8");

    const baseFs = new LocalFileSystemDriver(primaryDir);
    const multiFs = baseFs.withAdditionalRoots(primaryDir, [extraDir]);

    // 主目录按虚拟根读写
    expect(await multiFs.read("/main.txt")).toBe("hello primary");

    // 附加目录按绝对路径读写与列目录
    const extraFileAbs = path.join(extraDir, "shared.txt");
    expect(await multiFs.read(extraFileAbs)).toBe("hello extra");
    const writeRes = await multiFs.write(path.join(extraDir, "created.txt"), "new extra file");
    expect(writeRes.error).toBeUndefined();
    expect(await fs.readFile(path.join(extraDir, "created.txt"), "utf8")).toBe("new extra file");

    const entries = await multiFs.lsInfo(extraDir);
    expect(entries.some((e) => e.name === "shared.txt")).toBe(true);

    // 未授权目录严格拒绝
    await expect(multiFs.read(path.join(forbiddenDir, "secret.txt"))).rejects.toThrow(
      /Path traversal denied/
    );

    // 文件树与路径搜索仍只面向主目录
    const tree = await multiFs.tree("/", 2);
    expect(tree.map((n) => n.name)).toEqual(["main.txt"]);
  });

  it("allocates and cleans up isolated session scratch directory", async () => {
    const tmp = await makeTempDir("th-scratch-env-");
    const envDriver = new LocalEnvMetadataDriver(tmp, path.join(tmp, "harness.db"), tmp);
    const scratchDir = await envDriver.getSessionScratchDir("sess_no_proj_1");
    expect(scratchDir).toContain("scratch");
    const stat = await fs.stat(scratchDir);
    expect(stat.isDirectory()).toBe(true);

    const deleted = await envDriver.deleteSessionScratchDir("sess_no_proj_1");
    expect(deleted).toBe(true);
    await expect(fs.stat(scratchDir)).rejects.toThrow();
  });
});
