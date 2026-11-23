import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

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
  transaction<T>(fn: (tx: PgQueryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function createPgPoolDatabase(postgresUrl: string): ControlPlaneDatabase {
  const pool = new Pool({ connectionString: postgresUrl });
  return {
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
    close: async () => {
      await pool.end();
    }
  };
}

export async function createPgliteDatabase(dataDir?: string): Promise<ControlPlaneDatabase> {
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  await pg.waitReady;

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
    ...wrapQueryable(pg as never),
    transaction: async <T>(fn: (tx: PgQueryable) => Promise<T>) => {
      return pg.transaction(async (tx) => fn(wrapQueryable(tx as never)));
    },
    close: async () => {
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
 * 幂等执行 apps/control-plane/migrations 下的静态 PostgreSQL DDL 脚本。
 * @author ding.shichen
 */
export async function runControlPlaneMigrations(db: ControlPlaneDatabase): Promise<string[]> {
  const dir = await resolveMigrationsDir();
  const files = (await fs.readdir(dir))
    .filter((f) => f.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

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
