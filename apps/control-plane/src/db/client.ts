import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Pool } from "pg";

export interface PgQueryResult<T extends Record<string, unknown> = Record<string, unknown>> {
  rows: T[];
  rowCount: number | null;
}

export interface PgQueryable {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<PgQueryResult<T>>;
  exec?(sql: string): Promise<void>;
}

export interface ControlPlaneDatabase extends PgQueryable {
  readonly kind?: "postgres" | "pglite";
  transaction<T>(fn: (tx: PgQueryable) => Promise<T>): Promise<T>;
  /** 跨蓝绿实例轻量广播事件（PG 使用 NOTIFY/LISTEN，PGlite 退化为共享进程内 EventEmitter）。 */
  publishChannel?(channel: string, payload: string): Promise<void>;
  /** 订阅跨实例事件通道，返回取消订阅函数。 */
  subscribeChannel?(channel: string, listener: (payload: string) => void): () => void;
  close(): Promise<void>;
}

const MIGRATION_ADVISORY_LOCK_KEY = 742918341;
const SAFE_CHANNEL_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;

export function createPgPoolDatabase(postgresUrl: string): ControlPlaneDatabase {
  const pool = new Pool({ connectionString: postgresUrl });
  const localBus = new EventEmitter();
  localBus.setMaxListeners(0);

  let listenClient: Client | null = null;
  let listenConnecting = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  const subscribedChannels = new Set<string>();

  const ensureListenClient = () => {
    if (closed || listenClient || listenConnecting || subscribedChannels.size === 0) {
      return;
    }
    listenConnecting = true;
    const client = new Client({ connectionString: postgresUrl });
    client.on("notification", (msg) => {
      if (msg.channel && typeof msg.payload === "string") {
        localBus.emit(msg.channel, msg.payload);
      }
    });
    const scheduleReconnect = () => {
      if (listenClient === client) {
        listenClient = null;
      }
      client.end().catch(() => {});
      if (!closed && subscribedChannels.size > 0 && !reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          ensureListenClient();
        }, 2_000);
        reconnectTimer.unref?.();
      }
    };
    client.on("error", scheduleReconnect);
    client.on("end", scheduleReconnect);

    void client
      .connect()
      .then(async () => {
        if (closed) {
          await client.end().catch(() => {});
          return;
        }
        listenClient = client;
        for (const ch of Array.from(subscribedChannels)) {
          await client.query(`LISTEN "${ch}"`);
        }
      })
      .catch(() => {
        scheduleReconnect();
      })
      .finally(() => {
        listenConnecting = false;
      });
  };

  return {
    kind: "postgres",
    query: async <T extends Record<string, unknown>>(text: string, values?: unknown[]) => {
      const res = await pool.query<T>(text, values);
      return { rows: res.rows, rowCount: res.rowCount };
    },
    exec: async (sql: string) => {
      await pool.query(sql);
    },
    transaction: async <T>(fn: (tx: PgQueryable) => Promise<T>) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const tx: PgQueryable = {
          query: async <R extends Record<string, unknown>>(text: string, values?: unknown[]) => {
            const res = await client.query<R>(text, values);
            return { rows: res.rows, rowCount: res.rowCount };
          },
          exec: async (sql: string) => {
            await client.query(sql);
          }
        };
        const out = await fn(tx);
        await client.query("COMMIT");
        return out;
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },
    publishChannel: async (channel: string, payload: string) => {
      if (!SAFE_CHANNEL_RE.test(channel)) return;
      await pool.query("SELECT pg_notify($1, $2)", [channel, payload]);
    },
    subscribeChannel: (channel: string, listener: (payload: string) => void) => {
      if (!SAFE_CHANNEL_RE.test(channel)) {
        return () => {};
      }
      localBus.on(channel, listener);
      if (!subscribedChannels.has(channel)) {
        subscribedChannels.add(channel);
        if (listenClient) {
          void listenClient.query(`LISTEN "${channel}"`).catch(() => {});
        } else {
          ensureListenClient();
        }
      }
      return () => {
        localBus.off(channel, listener);
        if (localBus.listenerCount(channel) === 0) {
          subscribedChannels.delete(channel);
          if (listenClient) {
            void listenClient.query(`UNLISTEN "${channel}"`).catch(() => {});
          }
        }
      };
    },
    close: async () => {
      closed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (listenClient) {
        const target = listenClient;
        listenClient = null;
        await target.end().catch(() => {});
      }
      localBus.removeAllListeners();
      await pool.end();
    }
  };
}

export async function createPgliteDatabase(dataDir?: string): Promise<ControlPlaneDatabase> {
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  await pg.waitReady;
  const localBus = new EventEmitter();
  localBus.setMaxListeners(0);

  const wrapQueryable = (runner: {
    query: <T>(text: string, params?: unknown[]) => Promise<{ rows: T[]; affectedRows?: number }>;
    exec?: (sql: string) => Promise<unknown>;
  }): PgQueryable => ({
    query: async <T extends Record<string, unknown>>(text: string, values?: unknown[]) => {
      const res = await runner.query<T>(text, values);
      return {
        rows: res.rows,
        rowCount: typeof res.affectedRows === "number" ? res.affectedRows : res.rows.length
      };
    },
    exec: async (sql: string) => {
      if (runner.exec) {
        await runner.exec(sql);
      } else {
        await runner.query(sql);
      }
    }
  });

  return {
    kind: "pglite",
    ...wrapQueryable(pg as never),
    transaction: async <T>(fn: (tx: PgQueryable) => Promise<T>) => {
      return pg.transaction(async (tx) => fn(wrapQueryable(tx as never)));
    },
    publishChannel: async (channel: string, payload: string) => {
      if (!SAFE_CHANNEL_RE.test(channel)) return;
      queueMicrotask(() => {
        localBus.emit(channel, payload);
      });
    },
    subscribeChannel: (channel: string, listener: (payload: string) => void) => {
      if (!SAFE_CHANNEL_RE.test(channel)) {
        return () => {};
      }
      localBus.on(channel, listener);
      return () => {
        localBus.off(channel, listener);
      };
    },
    close: async () => {
      localBus.removeAllListeners();
      await pg.close();
    }
  };
}

async function resolveMigrationsDir(): Promise<string> {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, "../../migrations"),
    path.resolve(process.cwd(), "apps/control-plane/migrations"),
    path.resolve(process.cwd(), "migrations")
  ];
  for (const dir of candidates) {
    const ok = await fs
      .access(dir)
      .then(() => true)
      .catch(() => false);
    if (ok) return dir;
  }
  throw new Error(`Control Plane migrations directory not found. Checked: ${candidates.join(", ")}`);
}

/**
 * 幂等执行 apps/control-plane/migrations 下的静态 PostgreSQL DDL 脚本；
 * 在真实 PostgreSQL 模式下使用事务级 advisory lock 防止蓝绿双实例并发迁移冲突。
 * @author ding.shichen
 */
export async function runControlPlaneMigrations(db: ControlPlaneDatabase): Promise<string[]> {
  const dir = await resolveMigrationsDir();
  const files = (await fs.readdir(dir))
    .filter((f) => f.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  const runCore = async (runner: PgQueryable): Promise<string[]> => {
    await runner.query(`
      CREATE TABLE IF NOT EXISTS cc_schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const appliedRes = await runner.query<{ version: string }>("SELECT version FROM cc_schema_migrations");
    const applied = new Set(appliedRes.rows.map((r) => r.version));
    const executed: string[] = [];

    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await fs.readFile(path.join(dir, file), "utf8");
      if (runner.exec) {
        await runner.exec(sql);
      } else {
        await runner.query(sql);
      }
      await runner.query(
        "INSERT INTO cc_schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING",
        [file]
      );
      executed.push(file);
    }

    return executed;
  };

  if (db.kind === "postgres") {
    return db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_ADVISORY_LOCK_KEY]);
      return runCore(tx);
    });
  }

  // PGlite/测试模式下保持逐文件事务提交，避免 DDL 局部回滚影响排查
  await db.query(`
    CREATE TABLE IF NOT EXISTS cc_schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  const appliedRes = await db.query<{ version: string }>("SELECT version FROM cc_schema_migrations");
  const applied = new Set(appliedRes.rows.map((r) => r.version));
  const executed: string[] = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = await fs.readFile(path.join(dir, file), "utf8");
    await db.transaction(async (tx) => {
      if (tx.exec) {
        await tx.exec(sql);
      } else {
        await tx.query(sql);
      }
      await tx.query(
        "INSERT INTO cc_schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING",
        [file]
      );
    });
    executed.push(file);
  }
  return executed;
}

export async function createConfiguredControlPlaneDatabase(options: {
  postgresUrl?: string;
  pgliteDir?: string;
} = {}): Promise<ControlPlaneDatabase> {
  const dbMode = process.env.CONTROL_PLANE_DB_MODE?.trim().toLowerCase();
  const postgresUrl =
    options.postgresUrl ??
    process.env.CONTROL_PLANE_POSTGRES_URL ??
    process.env.POSTGRES_URL;

  if (dbMode === "pglite" || (!postgresUrl && dbMode !== "postgres")) {
    const db = await createPgliteDatabase(options.pgliteDir ?? process.env.CONTROL_PLANE_PGLITE_DIR);
    await runControlPlaneMigrations(db);
    return db;
  }

  const resolvedUrl =
    postgresUrl || "postgresql://harness:harness@localhost:5432/tracking_harness_cc";
  const db = createPgPoolDatabase(resolvedUrl);
  await runControlPlaneMigrations(db);
  return db;
}
