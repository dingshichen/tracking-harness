import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";
import type {
  EnvironmentPreset,
  HarnessEvent,
  HarnessEventEnvelope,
  HarnessSettings,
  IEventLogStore,
  IKeyValueStore,
  IPersistenceDriver,
  IRoutineRepository,
  ISessionGroupRepository,
  ISessionRepository,
  ISettingsRepository,
  RoutineDefinition,
  SessionGroup,
  SessionStatus,
  SessionSummary,
  StoreEntryRecord
} from "@tracking-harness/protocol";

export class SqlitePersistenceDriver implements IPersistenceDriver {
  readonly db: Database.Database;
  readonly checkpointer: SqliteSaver;
  readonly kvStore: IKeyValueStore;
  readonly sessions: ISessionRepository;
  readonly sessionGroups: ISessionGroupRepository;
  readonly events: IEventLogStore;
  readonly routines: IRoutineRepository;
  readonly settings: ISettingsRepository;
  private readonly emitter = new EventEmitter();

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.checkpointer = new SqliteSaver(this.db);
    this.initSchema();

    this.kvStore = {
      get: async (namespace, key) => {
        const nsStr = JSON.stringify(namespace);
        const row = this.db
          .prepare(
            "SELECT namespace, key, value_json, created_at, updated_at FROM kv_store WHERE namespace = ? AND key = ?"
          )
          .get(nsStr, key) as
          | { namespace: string; key: string; value_json: string; created_at: string; updated_at: string }
          | undefined;
        if (!row) return null;
        return {
          namespace: JSON.parse(row.namespace) as string[],
          key: row.key,
          value: JSON.parse(row.value_json) as Record<string, unknown>,
          createdAt: row.created_at,
          updatedAt: row.updated_at
        };
      },
      put: async (namespace, key, value) => {
        const now = new Date().toISOString();
        this.db
          .prepare(
            `INSERT INTO kv_store (namespace, key, value_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(namespace, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
          )
          .run(JSON.stringify(namespace), key, JSON.stringify(value), now, now);
      },
      delete: async (namespace, key) => {
        this.db
          .prepare("DELETE FROM kv_store WHERE namespace = ? AND key = ?")
          .run(JSON.stringify(namespace), key);
      },
      list: async (namespacePrefix, limit = 100, offset = 0) => {
        const rows = this.db
          .prepare(
            "SELECT namespace, key, value_json, created_at, updated_at FROM kv_store ORDER BY updated_at DESC LIMIT ? OFFSET ?"
          )
          .all(limit * 4, offset) as Array<{
          namespace: string;
          key: string;
          value_json: string;
          created_at: string;
          updated_at: string;
        }>;
        const result: StoreEntryRecord[] = [];
        for (const r of rows) {
          const ns = JSON.parse(r.namespace) as string[];
          const matchesPrefix = namespacePrefix.every((seg, idx) => ns[idx] === seg);
          if (!matchesPrefix) continue;
          result.push({
            namespace: ns,
            key: r.key,
            value: JSON.parse(r.value_json) as Record<string, unknown>,
            createdAt: r.created_at,
            updatedAt: r.updated_at
          });
          if (result.length >= limit) break;
        }
        return result;
      }
    };

    this.sessions = {
      create: async (session) => {
        const normalized: SessionSummary = {
          ...session,
          isUnread: Boolean(session.isUnread),
          isPinned: Boolean(session.isPinned),
          isArchived: Boolean(session.isArchived),
          groupId: session.groupId || undefined
        };
        this.db
          .prepare(
            `INSERT INTO sessions (id, title, status, workbench_mode, permission_mode, workspace_root, model_id, last_seq, is_unread, is_pinned, is_archived, group_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            normalized.id,
            normalized.title,
            normalized.status,
            normalized.workbenchMode,
            normalized.permissionMode,
            normalized.workspaceRoot,
            normalized.modelId ?? null,
            normalized.lastSeq,
            normalized.isUnread ? 1 : 0,
            normalized.isPinned ? 1 : 0,
            normalized.isArchived ? 1 : 0,
            normalized.groupId ?? null,
            normalized.createdAt,
            normalized.updatedAt
          );
        return normalized;
      },
      get: async (sessionId) => {
        const row = this.db
          .prepare("SELECT * FROM sessions WHERE id = ?")
          .get(sessionId) as SessionRow | undefined;
        return row ? rowToSession(row) : null;
      },
      list: async () => {
        const rows = this.db
          .prepare("SELECT * FROM sessions ORDER BY updated_at DESC")
          .all() as SessionRow[];
        return rows.map(rowToSession);
      },
      update: async (sessionId, patch) => {
        const existing = await this.sessions.get(sessionId);
        if (!existing) throw new Error(`Session not found: ${sessionId}`);
        const nextGroupId =
          patch.groupId === null ? undefined : (patch.groupId ?? existing.groupId);
        const merged: SessionSummary = {
          ...existing,
          ...patch,
          isUnread: patch.isUnread ?? Boolean(existing.isUnread),
          isPinned: patch.isPinned ?? Boolean(existing.isPinned),
          isArchived: patch.isArchived ?? Boolean(existing.isArchived),
          groupId: nextGroupId
        };
        this.db
          .prepare(
            `UPDATE sessions
             SET title = ?, status = ?, workbench_mode = ?, permission_mode = ?, workspace_root = ?, model_id = ?, last_seq = ?, is_unread = ?, is_pinned = ?, is_archived = ?, group_id = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(
            merged.title,
            merged.status,
            merged.workbenchMode,
            merged.permissionMode,
            merged.workspaceRoot,
            merged.modelId ?? null,
            merged.lastSeq,
            merged.isUnread ? 1 : 0,
            merged.isPinned ? 1 : 0,
            merged.isArchived ? 1 : 0,
            merged.groupId ?? null,
            merged.updatedAt,
            sessionId
          );
        return merged;
      },
      delete: async (sessionId) => {
        const deleteTx = this.db.transaction((targetId: string): boolean => {
          this.db.prepare("DELETE FROM event_log WHERE session_id = ?").run(targetId);
          // SqliteSaver 懒创建 checkpoints/writes 表，清理前需先检查表是否存在
          const tables = this.db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('checkpoints', 'writes')"
            )
            .all() as Array<{ name: string }>;
          for (const t of tables) {
            this.db.prepare(`DELETE FROM ${t.name} WHERE thread_id = ?`).run(targetId);
          }
          const info = this.db.prepare("DELETE FROM sessions WHERE id = ?").run(targetId);
          return info.changes > 0;
        });
        return deleteTx(sessionId);
      },
      setStatus: async (sessionId, status: SessionStatus) => {
        return this.sessions.update(sessionId, {
          status,
          updatedAt: new Date().toISOString()
        });
      }
    };

    this.sessionGroups = {
      list: async () => {
        const rows = this.db
          .prepare("SELECT * FROM session_groups ORDER BY sort_order ASC, created_at ASC")
          .all() as SessionGroupRow[];
        return rows.map(rowToSessionGroup);
      },
      get: async (groupId) => {
        const row = this.db
          .prepare("SELECT * FROM session_groups WHERE id = ?")
          .get(groupId) as SessionGroupRow | undefined;
        return row ? rowToSessionGroup(row) : null;
      },
      create: async (group) => {
        this.db
          .prepare(
            `INSERT INTO session_groups (id, name, sort_order, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)`
          )
          .run(group.id, group.name, group.sortOrder, group.createdAt, group.updatedAt);
        return group;
      },
      rename: async (groupId, name) => {
        const existing = await this.sessionGroups.get(groupId);
        if (!existing) throw new Error(`Session group not found: ${groupId}`);
        const updated: SessionGroup = {
          ...existing,
          name,
          updatedAt: new Date().toISOString()
        };
        this.db
          .prepare("UPDATE session_groups SET name = ?, updated_at = ? WHERE id = ?")
          .run(updated.name, updated.updatedAt, groupId);
        return updated;
      },
      delete: async (groupId) => {
        const deleteGroupTx = this.db.transaction((targetId: string): boolean => {
          this.db.prepare("UPDATE sessions SET group_id = NULL WHERE group_id = ?").run(targetId);
          const info = this.db.prepare("DELETE FROM session_groups WHERE id = ?").run(targetId);
          return info.changes > 0;
        });
        return deleteGroupTx(groupId);
      }
    };

    const appendStmt = this.db.prepare(
      `INSERT INTO event_log (session_id, seq, run_id, timestamp, event_json)
       VALUES (?, ?, ?, ?, ?)`
    );
    const maxSeqStmt = this.db.prepare(
      "SELECT COALESCE(MAX(seq), 0) as max_seq FROM event_log WHERE session_id = ?"
    );

    const appendTx = this.db.transaction(
      (sessionId: string, runId: string, event: HarnessEvent): HarnessEventEnvelope => {
        const row = maxSeqStmt.get(sessionId) as { max_seq: number };
        const seq = row.max_seq + 1;
        const timestamp = new Date().toISOString();
        appendStmt.run(sessionId, seq, runId, timestamp, JSON.stringify(event));
        return { seq, sessionId, runId, timestamp, event };
      }
    );

    this.events = {
      append: async (sessionId, runId, event) => {
        const envelope = appendTx(sessionId, runId, event);
        this.emitter.emit(`session:${sessionId}`, envelope);
        return envelope;
      },
      readAfter: async (sessionId, afterSeq = 0) => {
        const rows = this.db
          .prepare(
            "SELECT session_id, seq, run_id, timestamp, event_json FROM event_log WHERE session_id = ? AND seq > ? ORDER BY seq ASC"
          )
          .all(sessionId, afterSeq) as Array<{
          session_id: string;
          seq: number;
          run_id: string;
          timestamp: string;
          event_json: string;
        }>;
        return rows.map((r) => ({
          seq: r.seq,
          sessionId: r.session_id,
          runId: r.run_id,
          timestamp: r.timestamp,
          event: JSON.parse(r.event_json) as HarnessEvent
        }));
      },
      subscribe: (sessionId, listener) => {
        const channel = `session:${sessionId}`;
        this.emitter.on(channel, listener);
        return () => {
          this.emitter.off(channel, listener);
        };
      }
    };

    this.routines = {
      list: async () => {
        const rows = this.db
          .prepare("SELECT data_json FROM routines ORDER BY rowid DESC")
          .all() as Array<{ data_json: string }>;
        return rows.map((r) => JSON.parse(r.data_json) as RoutineDefinition);
      },
      get: async (id) => {
        const row = this.db
          .prepare("SELECT data_json FROM routines WHERE id = ?")
          .get(id) as { data_json: string } | undefined;
        return row ? (JSON.parse(row.data_json) as RoutineDefinition) : null;
      },
      upsert: async (routine) => {
        this.db
          .prepare(
            `INSERT INTO routines (id, data_json) VALUES (?, ?)
             ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json`
          )
          .run(routine.id, JSON.stringify(routine));
        return routine;
      },
      delete: async (id) => {
        const info = this.db.prepare("DELETE FROM routines WHERE id = ?").run(id);
        return info.changes > 0;
      }
    };

    this.settings = {
      get: async () => {
        const row = this.db
          .prepare("SELECT data_json FROM settings WHERE key = 'global'")
          .get() as { data_json: string } | undefined;
        return row ? (JSON.parse(row.data_json) as HarnessSettings) : null;
      },
      save: async (settings) => {
        this.db
          .prepare(
            `INSERT INTO settings (key, data_json) VALUES ('global', ?)
             ON CONFLICT(key) DO UPDATE SET data_json = excluded.data_json`
          )
          .run(JSON.stringify(settings));
        return settings;
      },
      listPresets: async () => {
        const rows = this.db
          .prepare("SELECT data_json FROM presets ORDER BY rowid DESC")
          .all() as Array<{ data_json: string }>;
        return rows.map((r) => JSON.parse(r.data_json) as EnvironmentPreset);
      },
      savePreset: async (preset) => {
        this.db
          .prepare(
            `INSERT INTO presets (id, data_json) VALUES (?, ?)
             ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json`
          )
          .run(preset.id, JSON.stringify(preset));
        return preset;
      },
      deletePreset: async (id) => {
        const info = this.db.prepare("DELETE FROM presets WHERE id = ?").run(id);
        return info.changes > 0;
      }
    };
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv_store (
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (namespace, key)
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        workbench_mode TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        model_id TEXT,
        last_seq INTEGER NOT NULL DEFAULT 0,
        is_unread INTEGER NOT NULL DEFAULT 0,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        is_archived INTEGER NOT NULL DEFAULT 0,
        group_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS event_log (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        run_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        event_json TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_event_log_session ON event_log (session_id, seq);
      CREATE TABLE IF NOT EXISTS routines (
        id TEXT PRIMARY KEY,
        data_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        data_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS presets (
        id TEXT PRIMARY KEY,
        data_json TEXT NOT NULL
      );
    `);

    // 兼容既有 SQLite 库：检查并补充新增的会话元数据列
    const cols = new Set(
      (this.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    );
    if (!cols.has("is_unread")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN is_unread INTEGER NOT NULL DEFAULT 0;");
    }
    if (!cols.has("is_pinned")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0;");
    }
    if (!cols.has("is_archived")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0;");
    }
    if (!cols.has("group_id")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN group_id TEXT;");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_group_id ON sessions (group_id);");
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

interface SessionRow {
  id: string;
  title: string;
  status: SessionStatus;
  workbench_mode: "cowork" | "code";
  permission_mode: "ask" | "plan" | "code" | "auto";
  workspace_root: string;
  model_id: string | null;
  last_seq: number;
  is_unread?: number | null;
  is_pinned?: number | null;
  is_archived?: number | null;
  group_id?: string | null;
  created_at: string;
  updated_at: string;
}

interface SessionGroupRow {
  id: string;
  name: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

function rowToSession(row: SessionRow): SessionSummary {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    workbenchMode: row.workbench_mode,
    permissionMode: row.permission_mode,
    workspaceRoot: row.workspace_root,
    modelId: row.model_id ?? undefined,
    lastSeq: row.last_seq,
    isUnread: Boolean(row.is_unread),
    isPinned: Boolean(row.is_pinned),
    isArchived: Boolean(row.is_archived),
    groupId: row.group_id ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function rowToSessionGroup(row: SessionGroupRow): SessionGroup {
  return {
    id: row.id,
    name: row.name,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}
