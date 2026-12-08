import fs from "node:fs/promises";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { createLocalDriver } from "../index.js";
import {
  resources,
  makeTempWorkspace,
  createTrackedDriver,
  trackSqliteDb,
  registerDriverCleanup
} from "./helpers/driver-local-helpers.js";

registerDriverCleanup();

describe("driver-local SQLite persistence, sessions & FTS5 search", () => {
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
      permissionMode: "manual",
      createdAt: "2026-11-24T00:02:00.000Z"
    });
    await driver1.close();

    const driver2 = createTrackedDriver({ workspaceRoot: root, dbPath, enableBrowser: false });
    try {
      const list = await driver2.persistence.settings.listPresets();
      expect(list.map((p) => p.id)).toEqual(["preset-2", "preset-1"]);
      expect(list.find((p) => p.id === "preset-1")?.connectorIds).toEqual(["context7", "github"]);
      expect(list.find((p) => p.id === "preset-1")?.permissionMode).toBe("manual");

      expect(await driver2.persistence.settings.deletePreset("preset-1")).toBe(true);
      expect(await driver2.persistence.settings.deletePreset("preset-1")).toBe(false);
      const afterDelete = await driver2.persistence.settings.listPresets();
      expect(afterDelete.map((p) => p.id)).toEqual(["preset-2"]);
    } finally {
      await driver2.close();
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

  it("normalizes legacy ask/code permission_mode rows from existing SQLite databases (#414)", async () => {
    const ws = await makeTempWorkspace();
    const dbPath = path.join(ws, "legacy-modes.db");

    const driver1 = createTrackedDriver({ workspaceRoot: ws, dbPath, enableBrowser: false });
    const now = new Date().toISOString();
    await driver1.persistence.sessions.create({
      id: "sess-legacy-ask",
      title: "Legacy Ask",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: ws,
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    });
    await driver1.persistence.sessions.create({
      id: "sess-legacy-code",
      title: "Legacy Code",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: ws,
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    });
    await driver1.close();

    // 模拟升级前 SQLite 里遗留的 ask 与 code 值
    const rawDb = trackSqliteDb(new Database(dbPath));
    rawDb.prepare("UPDATE sessions SET permission_mode = 'ask' WHERE id = 'sess-legacy-ask'").run();
    rawDb.prepare("UPDATE sessions SET permission_mode = 'code' WHERE id = 'sess-legacy-code'").run();
    rawDb.close();

    const driver2 = createTrackedDriver({ workspaceRoot: ws, dbPath, enableBrowser: false });
    const sAsk = await driver2.persistence.sessions.get("sess-legacy-ask");
    const sCode = await driver2.persistence.sessions.get("sess-legacy-code");
    expect(sAsk?.permissionMode).toBe("manual");
    expect(sCode?.permissionMode).toBe("accept_edits");
  });

  it("kvStore.list 按 namespace 前缀在 SQL 层精准过滤，不被其他命名空间热写数据挤出 (#418)", async () => {
    const ws = await makeTempWorkspace();
    const dbPath = path.join(ws, "kv-prefix-418.db");
    const driver = createTrackedDriver({ workspaceRoot: ws, dbPath, enableBrowser: false });

    try {
      // 先写入目标用量命名空间记录
      for (let i = 0; i < 150; i++) {
        const d = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
        await driver.persistence.kvStore.put(["usage", "daily_v1"], d, {
          date: d,
          entries: []
        });
      }
      // 再写入 700 条更新的无关命名空间记录（若按全表 limit 截断会完全遮蔽 usage 记录）
      for (let i = 0; i < 700; i++) {
        await driver.persistence.kvStore.put(["system", "noise_bucket"], `k-${i}`, { i });
      }
      // 干扰近似前缀（不得误匹配）
      await driver.persistence.kvStore.put(["usage", "daily_v10"], "2026-01-01", { bad: true });

      const listed = await driver.persistence.kvStore.list(["usage", "daily_v1"], 200, 0);
      expect(listed).toHaveLength(150);
      expect(listed.every((item) => item.namespace.join("/") === "usage/daily_v1")).toBe(true);
    } finally {
      await driver.close();
    }
  });
});
