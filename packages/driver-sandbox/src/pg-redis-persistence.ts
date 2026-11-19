import { EventEmitter } from "node:events";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { Redis } from "ioredis";
import { Pool } from "pg";
import type {
  EnvironmentPreset,
  HarnessEvent,
  HarnessEventEnvelope,
  HarnessSettings,
  IEventLogStore,
  IKeyValueStore,
  IPersistenceDriver,
  IRoutineRepository,
  ISessionRepository,
  ISettingsRepository,
  RoutineDefinition,
  SessionStatus,
  SessionSummary,
  StoreEntryRecord
} from "@tracking-harness/protocol";

export interface PostgresRedisPersistenceOptions {
  postgresUrl: string;
  redisUrl: string;
  lazyConnect?: boolean;
}

export class PostgresRedisPersistenceDriver implements IPersistenceDriver {
  readonly pool: Pool;
  readonly redis: Redis;
  readonly redisSub: Redis;
  readonly checkpointer: PostgresSaver;
  readonly kvStore: IKeyValueStore;
  readonly sessions: ISessionRepository;
  readonly events: IEventLogStore;
  readonly routines: IRoutineRepository;
  readonly settings: ISettingsRepository;
  private readonly emitter = new EventEmitter();
  private initialized = false;

  constructor(options: PostgresRedisPersistenceOptions) {
    this.pool = new Pool({ connectionString: options.postgresUrl });
    this.redis = new Redis(options.redisUrl, { lazyConnect: options.lazyConnect ?? true });
    this.redisSub = new Redis(options.redisUrl, { lazyConnect: options.lazyConnect ?? true });
    this.checkpointer = PostgresSaver.fromConnString(options.postgresUrl);

    this.kvStore = {
      get: async (namespace, key) => {
        await this.ensureSetup();
        const res = await this.pool.query(
          "SELECT namespace_json, key, value_json, created_at, updated_at FROM th_kv_store WHERE namespace_json = $1 AND key = $2",
          [JSON.stringify(namespace), key]
        );
        const row = res.rows[0] as
          | {
              namespace_json: string;
              key: string;
              value_json: Record<string, unknown>;
              created_at: Date;
              updated_at: Date;
            }
          | undefined;
        if (!row) return null;
        return {
          namespace: JSON.parse(row.namespace_json) as string[],
          key: row.key,
          value: row.value_json,
          createdAt: new Date(row.created_at).toISOString(),
          updatedAt: new Date(row.updated_at).toISOString()
        };
      },
      put: async (namespace, key, value) => {
        await this.ensureSetup();
        const now = new Date();
        await this.pool.query(
          `INSERT INTO th_kv_store (namespace_json, key, value_json, created_at, updated_at)
           VALUES ($1, $2, $3::jsonb, $4, $4)
           ON CONFLICT (namespace_json, key) DO UPDATE
           SET value_json = EXCLUDED.value_json, updated_at = EXCLUDED.updated_at`,
          [JSON.stringify(namespace), key, JSON.stringify(value), now]
        );
      },
      delete: async (namespace, key) => {
        await this.ensureSetup();
        await this.pool.query(
          "DELETE FROM th_kv_store WHERE namespace_json = $1 AND key = $2",
          [JSON.stringify(namespace), key]
        );
      },
      list: async (namespacePrefix, limit = 100, offset = 0) => {
        await this.ensureSetup();
        const res = await this.pool.query(
          "SELECT namespace_json, key, value_json, created_at, updated_at FROM th_kv_store ORDER BY updated_at DESC LIMIT $1 OFFSET $2",
          [limit * 4, offset]
        );
        const out: StoreEntryRecord[] = [];
        for (const row of res.rows as Array<{
          namespace_json: string;
          key: string;
          value_json: Record<string, unknown>;
          created_at: Date;
          updated_at: Date;
        }>) {
          const ns = JSON.parse(row.namespace_json) as string[];
          if (!namespacePrefix.every((seg, i) => ns[i] === seg)) continue;
          out.push({
            namespace: ns,
            key: row.key,
            value: row.value_json,
            createdAt: new Date(row.created_at).toISOString(),
            updatedAt: new Date(row.updated_at).toISOString()
          });
          if (out.length >= limit) break;
        }
        return out;
      }
    };

    this.sessions = {
      create: async (s) => {
        await this.ensureSetup();
        await this.pool.query(
          `INSERT INTO th_sessions (id, title, status, workbench_mode, permission_mode, workspace_root, model_id, last_seq, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            s.id,
            s.title,
            s.status,
            s.workbenchMode,
            s.permissionMode,
            s.workspaceRoot,
            s.modelId ?? null,
            s.lastSeq,
            s.createdAt,
            s.updatedAt
          ]
        );
        return s;
      },
      get: async (sessionId) => {
        await this.ensureSetup();
        const res = await this.pool.query("SELECT * FROM th_sessions WHERE id = $1", [sessionId]);
        const row = res.rows[0] as PgSessionRow | undefined;
        return row ? mapSessionRow(row) : null;
      },
      list: async () => {
        await this.ensureSetup();
        const res = await this.pool.query("SELECT * FROM th_sessions ORDER BY updated_at DESC");
        return (res.rows as PgSessionRow[]).map(mapSessionRow);
      },
      update: async (sessionId, patch) => {
        const existing = await this.sessions.get(sessionId);
        if (!existing) throw new Error(`Session not found: ${sessionId}`);
        const merged: SessionSummary = { ...existing, ...patch };
        await this.pool.query(
          `UPDATE th_sessions
           SET title=$1, status=$2, workbench_mode=$3, permission_mode=$4, workspace_root=$5, model_id=$6, last_seq=$7, updated_at=$8
           WHERE id=$9`,
          [
            merged.title,
            merged.status,
            merged.workbenchMode,
            merged.permissionMode,
            merged.workspaceRoot,
            merged.modelId ?? null,
            merged.lastSeq,
            merged.updatedAt,
            sessionId
          ]
        );
        return merged;
      },
      setStatus: async (sessionId, status: SessionStatus) => {
        return this.sessions.update(sessionId, {
          status,
          updatedAt: new Date().toISOString()
        });
      }
    };

    this.events = {
      append: async (sessionId, runId, event: HarnessEvent) => {
        await this.ensureSetup();
        const seq = await this.redis.incr(`th:seq:${sessionId}`);
        const timestamp = new Date().toISOString();
        const envelope: HarnessEventEnvelope = { seq, sessionId, runId, timestamp, event };
        const serialized = JSON.stringify(envelope);

        // Store in Redis list for fast replay + Postgres for durable cold replay
        await this.redis
          .multi()
          .rpush(`th:events:${sessionId}`, serialized)
          .publish(`th:chan:${sessionId}`, serialized)
          .exec();

        await this.pool.query(
          `INSERT INTO th_event_log (session_id, seq, run_id, timestamp, event_json)
           VALUES ($1, $2, $3, $4, $5::jsonb)
           ON CONFLICT (session_id, seq) DO NOTHING`,
          [sessionId, seq, runId, timestamp, JSON.stringify(event)]
        );

        this.emitter.emit(`session:${sessionId}`, envelope);
        return envelope;
      },
      readAfter: async (sessionId, afterSeq = 0) => {
        await this.ensureSetup();
        const cached = await this.redis.lrange(`th:events:${sessionId}`, 0, -1).catch(() => []);
        if (cached.length > 0) {
          return cached
            .map((raw) => JSON.parse(raw) as HarnessEventEnvelope)
            .filter((env) => env.seq > afterSeq);
        }
        const res = await this.pool.query(
          "SELECT session_id, seq, run_id, timestamp, event_json FROM th_event_log WHERE session_id = $1 AND seq > $2 ORDER BY seq ASC",
          [sessionId, afterSeq]
        );
        return (
          res.rows as Array<{
            session_id: string;
            seq: number;
            run_id: string;
            timestamp: string;
            event_json: HarnessEvent;
          }>
        ).map((r) => ({
          seq: r.seq,
          sessionId: r.session_id,
          runId: r.run_id,
          timestamp: new Date(r.timestamp).toISOString(),
          event: r.event_json
        }));
      },
      subscribe: (sessionId, listener) => {
        const ch = `session:${sessionId}`;
        this.emitter.on(ch, listener);
        return () => this.emitter.off(ch, listener);
      }
    };

    this.routines = {
      list: async () => {
        await this.ensureSetup();
        const res = await this.pool.query("SELECT data_json FROM th_routines ORDER BY id DESC");
        return (res.rows as Array<{ data_json: RoutineDefinition }>).map((r) => r.data_json);
      },
      get: async (id) => {
        await this.ensureSetup();
        const res = await this.pool.query("SELECT data_json FROM th_routines WHERE id = $1", [id]);
        const row = res.rows[0] as { data_json: RoutineDefinition } | undefined;
        return row?.data_json ?? null;
      },
      upsert: async (routine) => {
        await this.ensureSetup();
        await this.pool.query(
          `INSERT INTO th_routines (id, data_json) VALUES ($1, $2::jsonb)
           ON CONFLICT (id) DO UPDATE SET data_json = EXCLUDED.data_json`,
          [routine.id, JSON.stringify(routine)]
        );
        return routine;
      },
      delete: async (id) => {
        await this.ensureSetup();
        const res = await this.pool.query("DELETE FROM th_routines WHERE id = $1", [id]);
        return (res.rowCount ?? 0) > 0;
      }
    };

    this.settings = {
      get: async () => {
        await this.ensureSetup();
        const res = await this.pool.query("SELECT data_json FROM th_settings WHERE key = 'global'");
        const row = res.rows[0] as { data_json: HarnessSettings } | undefined;
        return row?.data_json ?? null;
      },
      save: async (settings) => {
        await this.ensureSetup();
        await this.pool.query(
          `INSERT INTO th_settings (key, data_json) VALUES ('global', $1::jsonb)
           ON CONFLICT (key) DO UPDATE SET data_json = EXCLUDED.data_json`,
          [JSON.stringify(settings)]
        );
        return settings;
      },
      listPresets: async () => {
        await this.ensureSetup();
        const res = await this.pool.query("SELECT data_json FROM th_presets ORDER BY id DESC");
        return (res.rows as Array<{ data_json: EnvironmentPreset }>).map((r) => r.data_json);
      },
      savePreset: async (preset) => {
        await this.ensureSetup();
        await this.pool.query(
          `INSERT INTO th_presets (id, data_json) VALUES ($1, $2::jsonb)
           ON CONFLICT (id) DO UPDATE SET data_json = EXCLUDED.data_json`,
          [preset.id, JSON.stringify(preset)]
        );
        return preset;
      }
    };
  }

  async ensureSetup(): Promise<void> {
    if (this.initialized) return;
    await this.checkpointer.setup();
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS th_kv_store (
        namespace_json TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (namespace_json, key)
      );
      CREATE TABLE IF NOT EXISTS th_sessions (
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
      CREATE TABLE IF NOT EXISTS th_event_log (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        run_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        event_json JSONB NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
      CREATE TABLE IF NOT EXISTS th_routines (
        id TEXT PRIMARY KEY,
        data_json JSONB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS th_settings (
        key TEXT PRIMARY KEY,
        data_json JSONB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS th_presets (
        id TEXT PRIMARY KEY,
        data_json JSONB NOT NULL
      );
    `);
    if (this.redis.status === "wait") {
      await this.redis.connect();
    }
    this.initialized = true;
  }

  async close(): Promise<void> {
    await Promise.allSettled([
      this.redis.quit(),
      this.redisSub.quit(),
      this.pool.end()
    ]);
  }
}

interface PgSessionRow {
  id: string;
  title: string;
  status: SessionStatus;
  workbench_mode: "cowork" | "code";
  permission_mode: "ask" | "plan" | "code" | "auto";
  workspace_root: string;
  model_id: string | null;
  last_seq: number;
  created_at: string;
  updated_at: string;
}

function mapSessionRow(row: PgSessionRow): SessionSummary {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    workbenchMode: row.workbench_mode,
    permissionMode: row.permission_mode,
    workspaceRoot: row.workspace_root,
    modelId: row.model_id ?? undefined,
    lastSeq: row.last_seq,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}
