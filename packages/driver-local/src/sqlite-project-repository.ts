import crypto from "node:crypto";
import type Database from "better-sqlite3";
import {
  deriveProjectNameFromPath,
  normalizeProjectPathKey,
  type IProjectRepository,
  type Project,
  type ProjectDirectory,
  type ProjectUpdatePatch
} from "@tracking-harness/protocol";

interface ProjectRow {
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
}

interface ProjectDirectoryRow {
  id: string;
  project_id: string;
  dir_path: string;
  path_key: string;
  is_primary: number;
  sort_order: number;
  added_at: string;
}

function createProjectId(prefix: "proj" | "pdir"): string {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

function isScratchLikePath(rawPath: string): boolean {
  const normalized = rawPath.trim().replaceAll("\\", "/").toLowerCase();
  if (!normalized) return true;
  return (
    normalized.includes("/.tracking-harness/scratch/") ||
    normalized.includes("/tracking-harness-scratch/")
  );
}

function rowToProjectDirectory(row: ProjectDirectoryRow): ProjectDirectory {
  return {
    id: row.id,
    path: row.dir_path,
    isPrimary: Boolean(row.is_primary),
    sortOrder: row.sort_order,
    addedAt: row.added_at
  };
}

/**
 * 基于 SQLite 的本地项目（Project）与多工作目录仓储实现，内置存量工作目录自动平滑迁移。
 * @author ding.shichen
 */
export class SqliteProjectRepository implements IProjectRepository {
  constructor(private readonly db: Database.Database) {}

  /**
   * 首次升级时将存量历史会话中的 `workspace_root`（或 worktree.repoRoot）按路径去重自动迁移为初始项目并回填关联。
   * 通过 `search_meta` 记录迁移标记，保证幂等仅执行一次。
   * @author ding.shichen
   */
  migrateLegacySessionsIfNeeded(): void {
    const marker = this.db
      .prepare("SELECT value FROM search_meta WHERE key = 'legacy_workspace_projects_migrated'")
      .get() as { value: string } | undefined;
    if (marker?.value === "1") {
      return;
    }

    const migrateTx = this.db.transaction(() => {
      const legacySessions = this.db
        .prepare(
          `SELECT id, workspace_root, worktree_json, created_at, updated_at, last_user_message_at
           FROM sessions
           WHERE is_ephemeral = 0
             AND project_id IS NULL
             AND COALESCE(is_scratch_workspace, 0) = 0
             AND TRIM(COALESCE(workspace_root, '')) != ''`
        )
        .all() as Array<{
        id: string;
        workspace_root: string;
        worktree_json: string | null;
        created_at: string;
        updated_at: string;
        last_user_message_at: string | null;
      }>;

      const existingDirRows = this.db
        .prepare("SELECT project_id, path_key FROM project_directories")
        .all() as Array<{ project_id: string; path_key: string }>;
      const projectIdByPathKey = new Map<string, string>();
      for (const row of existingDirRows) {
        if (!projectIdByPathKey.has(row.path_key)) {
          projectIdByPathKey.set(row.path_key, row.project_id);
        }
      }

      const now = new Date().toISOString();
      const insertProjectStmt = this.db.prepare(
        `INSERT INTO projects (id, name, created_at, updated_at, last_used_at)
         VALUES (?, ?, ?, ?, ?)`
      );
      const insertDirStmt = this.db.prepare(
        `INSERT INTO project_directories (id, project_id, dir_path, path_key, is_primary, sort_order, added_at)
         VALUES (?, ?, ?, ?, 1, 0, ?)`
      );
      const updateSessionStmt = this.db.prepare(
        `UPDATE sessions SET project_id = ? WHERE id = ?`
      );
      const updateProjectLastUsedStmt = this.db.prepare(
        `UPDATE projects
         SET last_used_at = CASE
           WHEN last_used_at IS NULL OR last_used_at < ? THEN ?
           ELSE last_used_at
         END
         WHERE id = ?`
      );

      for (const sess of legacySessions) {
        let effectiveRoot = sess.workspace_root.trim();
        if (sess.worktree_json) {
          try {
            const parsed = JSON.parse(sess.worktree_json) as { repoRoot?: string } | null;
            if (parsed?.repoRoot && typeof parsed.repoRoot === "string" && parsed.repoRoot.trim()) {
              effectiveRoot = parsed.repoRoot.trim();
            }
          } catch {
            // 忽略损坏的 worktree JSON
          }
        }
        if (!effectiveRoot || isScratchLikePath(effectiveRoot)) {
          continue;
        }
        const pathKey = normalizeProjectPathKey(effectiveRoot);
        if (!pathKey) continue;

        const activityAt = sess.last_user_message_at || sess.updated_at || sess.created_at || now;
        let projectId = projectIdByPathKey.get(pathKey);
        if (!projectId) {
          projectId = createProjectId("proj");
          const projectName = deriveProjectNameFromPath(effectiveRoot);
          insertProjectStmt.run(projectId, projectName, sess.created_at || now, now, activityAt);
          insertDirStmt.run(
            createProjectId("pdir"),
            projectId,
            effectiveRoot,
            pathKey,
            sess.created_at || now
          );
          projectIdByPathKey.set(pathKey, projectId);
        } else {
          updateProjectLastUsedStmt.run(activityAt, activityAt, projectId);
        }

        updateSessionStmt.run(projectId, sess.id);
      }

      this.db
        .prepare(
          `INSERT INTO search_meta (key, value) VALUES ('legacy_workspace_projects_migrated', '1')
           ON CONFLICT(key) DO UPDATE SET value = '1'`
        )
        .run();
    });

    migrateTx();
  }

  private hydrateProject(row: ProjectRow): Project {
    const dirRows = this.db
      .prepare(
        `SELECT id, project_id, dir_path, path_key, is_primary, sort_order, added_at
         FROM project_directories
         WHERE project_id = ?
         ORDER BY is_primary DESC, sort_order ASC, added_at ASC`
      )
      .all(row.id) as ProjectDirectoryRow[];

    return {
      id: row.id,
      name: row.name,
      directories: dirRows.map(rowToProjectDirectory),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {})
    };
  }

  async list(): Promise<Project[]> {
    const rows = this.db
      .prepare(
        `SELECT id, name, created_at, updated_at, last_used_at
         FROM projects
         ORDER BY COALESCE(last_used_at, updated_at, created_at) DESC, created_at DESC`
      )
      .all() as ProjectRow[];
    return rows.map((row) => this.hydrateProject(row));
  }

  async get(projectId: string): Promise<Project | null> {
    const row = this.db
      .prepare("SELECT id, name, created_at, updated_at, last_used_at FROM projects WHERE id = ?")
      .get(projectId) as ProjectRow | undefined;
    return row ? this.hydrateProject(row) : null;
  }

  async create(input: {
    id?: string;
    name: string;
    directoryPaths?: readonly string[];
  }): Promise<Project> {
    const trimmedName = input.name.trim();
    if (!trimmedName) {
      throw new Error("项目名称不能为空。");
    }
    const projectId = input.id?.trim() || createProjectId("proj");
    const now = new Date().toISOString();

    const createTx = this.db.transaction((): Project => {
      this.db
        .prepare(
          `INSERT INTO projects (id, name, created_at, updated_at, last_used_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(projectId, trimmedName, now, now, now);

      const seenKeys = new Set<string>();
      let order = 0;
      for (const rawPath of input.directoryPaths ?? []) {
        const trimmed = rawPath.trim();
        const pathKey = normalizeProjectPathKey(trimmed);
        if (!trimmed || !pathKey || seenKeys.has(pathKey)) continue;
        seenKeys.add(pathKey);
        this.db
          .prepare(
            `INSERT INTO project_directories (id, project_id, dir_path, path_key, is_primary, sort_order, added_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            createProjectId("pdir"),
            projectId,
            trimmed,
            pathKey,
            order === 0 ? 1 : 0,
            order,
            now
          );
        order += 1;
      }

      const created = this.db
        .prepare("SELECT id, name, created_at, updated_at, last_used_at FROM projects WHERE id = ?")
        .get(projectId) as ProjectRow;
      return this.hydrateProject(created);
    });

    return createTx();
  }

  async update(projectId: string, patch: ProjectUpdatePatch): Promise<Project> {
    const updateTx = this.db.transaction((): Project => {
      const existing = this.db
        .prepare("SELECT id, name, created_at, updated_at, last_used_at FROM projects WHERE id = ?")
        .get(projectId) as ProjectRow | undefined;
      if (!existing) {
        throw new Error(`项目不存在：${projectId}`);
      }
      const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
      if (!nextName) {
        throw new Error("项目名称不能为空。");
      }
      const now = patch.updatedAt ?? new Date().toISOString();
      const nextLastUsed = patch.lastUsedAt ?? existing.last_used_at;

      this.db
        .prepare(
          `UPDATE projects
           SET name = ?, updated_at = ?, last_used_at = ?
           WHERE id = ?`
        )
        .run(nextName, now, nextLastUsed, projectId);

      const updated = this.db
        .prepare("SELECT id, name, created_at, updated_at, last_used_at FROM projects WHERE id = ?")
        .get(projectId) as ProjectRow;
      return this.hydrateProject(updated);
    });

    return updateTx();
  }

  async delete(projectId: string): Promise<{ deleted: boolean; detachedSessionCount: number }> {
    const deleteTx = this.db.transaction((): { deleted: boolean; detachedSessionCount: number } => {
      const detachInfo = this.db
        .prepare("UPDATE sessions SET project_id = NULL WHERE project_id = ?")
        .run(projectId);
      this.db.prepare("DELETE FROM project_directories WHERE project_id = ?").run(projectId);
      const delInfo = this.db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
      return {
        deleted: delInfo.changes > 0,
        detachedSessionCount: detachInfo.changes
      };
    });

    return deleteTx();
  }

  async addDirectory(
    projectId: string,
    dirPath: string,
    options?: { isPrimary?: boolean }
  ): Promise<Project> {
    const trimmed = dirPath.trim();
    const pathKey = normalizeProjectPathKey(trimmed);
    if (!trimmed || !pathKey) {
      throw new Error("工作目录路径不能为空。");
    }

    const addTx = this.db.transaction((): Project => {
      const existingProject = this.db
        .prepare("SELECT id, name, created_at, updated_at, last_used_at FROM projects WHERE id = ?")
        .get(projectId) as ProjectRow | undefined;
      if (!existingProject) {
        throw new Error(`项目不存在：${projectId}`);
      }

      const now = new Date().toISOString();
      const existingDir = this.db
        .prepare(
          "SELECT id, is_primary FROM project_directories WHERE project_id = ? AND path_key = ?"
        )
        .get(projectId, pathKey) as { id: string; is_primary: number } | undefined;

      if (existingDir) {
        if (options?.isPrimary && !existingDir.is_primary) {
          this.db
            .prepare("UPDATE project_directories SET is_primary = 0 WHERE project_id = ?")
            .run(projectId);
          this.db
            .prepare("UPDATE project_directories SET is_primary = 1 WHERE id = ?")
            .run(existingDir.id);
        }
        this.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now, projectId);
        return this.hydrateProject({ ...existingProject, updated_at: now });
      }

      const countRow = this.db
        .prepare(
          "SELECT COUNT(*) AS cnt, COALESCE(MAX(sort_order), -1) AS max_order FROM project_directories WHERE project_id = ?"
        )
        .get(projectId) as { cnt: number; max_order: number };
      const shouldBePrimary = countRow.cnt === 0 || Boolean(options?.isPrimary);
      if (shouldBePrimary && countRow.cnt > 0) {
        this.db
          .prepare("UPDATE project_directories SET is_primary = 0 WHERE project_id = ?")
          .run(projectId);
      }

      this.db
        .prepare(
          `INSERT INTO project_directories (id, project_id, dir_path, path_key, is_primary, sort_order, added_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          createProjectId("pdir"),
          projectId,
          trimmed,
          pathKey,
          shouldBePrimary ? 1 : 0,
          countRow.max_order + 1,
          now
        );

      this.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now, projectId);
      return this.hydrateProject({ ...existingProject, updated_at: now });
    });

    return addTx();
  }

  async removeDirectory(projectId: string, directoryIdOrPath: string): Promise<Project> {
    const token = directoryIdOrPath.trim();
    if (!token) {
      throw new Error("必须指定要移除的工作目录。");
    }

    const removeTx = this.db.transaction((): Project => {
      const existingProject = this.db
        .prepare("SELECT id, name, created_at, updated_at, last_used_at FROM projects WHERE id = ?")
        .get(projectId) as ProjectRow | undefined;
      if (!existingProject) {
        throw new Error(`项目不存在：${projectId}`);
      }

      const pathKey = normalizeProjectPathKey(token);
      const target = this.db
        .prepare(
          `SELECT id, is_primary FROM project_directories
           WHERE project_id = ? AND (id = ? OR path_key = ?)
           LIMIT 1`
        )
        .get(projectId, token, pathKey) as { id: string; is_primary: number } | undefined;

      if (!target) {
        return this.hydrateProject(existingProject);
      }

      this.db.prepare("DELETE FROM project_directories WHERE id = ?").run(target.id);

      if (target.is_primary) {
        const nextPrimary = this.db
          .prepare(
            `SELECT id FROM project_directories
             WHERE project_id = ?
             ORDER BY sort_order ASC, added_at ASC
             LIMIT 1`
          )
          .get(projectId) as { id: string } | undefined;
        if (nextPrimary) {
          this.db
            .prepare("UPDATE project_directories SET is_primary = 1 WHERE id = ?")
            .run(nextPrimary.id);
        }
      }

      const now = new Date().toISOString();
      this.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now, projectId);
      return this.hydrateProject({ ...existingProject, updated_at: now });
    });

    return removeTx();
  }

  async setPrimaryDirectory(projectId: string, directoryIdOrPath: string): Promise<Project> {
    const token = directoryIdOrPath.trim();
    if (!token) {
      throw new Error("必须指定要设为主目录的工作目录。");
    }

    const setTx = this.db.transaction((): Project => {
      const existingProject = this.db
        .prepare("SELECT id, name, created_at, updated_at, last_used_at FROM projects WHERE id = ?")
        .get(projectId) as ProjectRow | undefined;
      if (!existingProject) {
        throw new Error(`项目不存在：${projectId}`);
      }

      const pathKey = normalizeProjectPathKey(token);
      const target = this.db
        .prepare(
          `SELECT id FROM project_directories
           WHERE project_id = ? AND (id = ? OR path_key = ?)
           LIMIT 1`
        )
        .get(projectId, token, pathKey) as { id: string } | undefined;
      if (!target) {
        throw new Error("未找到该项目下对应的工作目录。");
      }

      this.db
        .prepare("UPDATE project_directories SET is_primary = 0 WHERE project_id = ?")
        .run(projectId);
      this.db
        .prepare("UPDATE project_directories SET is_primary = 1 WHERE id = ?")
        .run(target.id);

      const now = new Date().toISOString();
      this.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now, projectId);
      return this.hydrateProject({ ...existingProject, updated_at: now });
    });

    return setTx();
  }

  async importLegacyPaths(paths: readonly string[]): Promise<{ created: Project[]; total: number }> {
    const importTx = this.db.transaction((): Project[] => {
      const existingDirRows = this.db
        .prepare("SELECT DISTINCT path_key FROM project_directories")
        .all() as Array<{ path_key: string }>;
      const knownKeys = new Set(existingDirRows.map((r) => r.path_key));

      const createdProjects: Project[] = [];
      const now = new Date().toISOString();

      for (const rawPath of paths) {
        const trimmed = rawPath.trim();
        if (!trimmed || isScratchLikePath(trimmed)) continue;
        const pathKey = normalizeProjectPathKey(trimmed);
        if (!pathKey || knownKeys.has(pathKey)) continue;
        knownKeys.add(pathKey);

        const projectId = createProjectId("proj");
        const name = deriveProjectNameFromPath(trimmed);
        this.db
          .prepare(
            `INSERT INTO projects (id, name, created_at, updated_at, last_used_at)
             VALUES (?, ?, ?, ?, ?)`
          )
          .run(projectId, name, now, now, null);
        this.db
          .prepare(
            `INSERT INTO project_directories (id, project_id, dir_path, path_key, is_primary, sort_order, added_at)
             VALUES (?, ?, ?, ?, 1, 0, ?)`
          )
          .run(createProjectId("pdir"), projectId, trimmed, pathKey, now);

        const row = this.db
          .prepare("SELECT id, name, created_at, updated_at, last_used_at FROM projects WHERE id = ?")
          .get(projectId) as ProjectRow;
        createdProjects.push(this.hydrateProject(row));
      }

      return createdProjects;
    });

    const created = importTx();
    const totalRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM projects").get() as { cnt: number };
    return { created, total: totalRow.cnt };
  }
}
