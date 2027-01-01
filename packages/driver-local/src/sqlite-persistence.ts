import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";
import {
  CompactingSqliteSaver,
  pruneThreadCheckpointsInDb
} from "./sqlite-checkpointer.js";
import { SqliteProjectRepository } from "./sqlite-project-repository.js";
import {
  aggregateSessionSearchHits,
  buildFtsMatchExpression,
  capIndexedBodyText,
  extractSearchDocsFromSessionEvents,
  getHitKindsForScope,
  mapBackgroundTaskStatusToSearchOutcome,
  mapTicketStateToSearchOutcome,
  normalizePermissionMode,
  prepareFtsIndexText,
  tokenizeSearchTerms,
  type EnvironmentPreset,
  type HarnessEvent,
  type HarnessEventEnvelope,
  type HarnessSettings,
  type IEventLogStore,
  type IKeyValueStore,
  type IndexedSessionDocRecord,
  type IPersistenceDriver,
  type IProjectRepository,
  type IRoutineRepository,
  type ISessionGroupRepository,
  type ISessionRepository,
  type ISettingsRepository,
  type ITraceRepository,
  type ReasoningEffort,
  type RoutineDefinition,
  type SearchableSessionDoc,
  type SessionGroup,
  type SessionGroupReference,
  type SessionGroupUpdatePatch,
  type SessionSearchHitKind,
  type SessionSearchParams,
  type SessionSearchResponse,
  type SessionStatus,
  type SessionSummary,
  type SessionWorktreeInfo,
  type StoreEntryRecord,
  type TokenUsageSummary,
  type TraceRunSummary,
  type TraceSpanPayload,
  type TraceSpanSummary,
  type TraceStorageStats
} from "@tracking-harness/protocol";

const DEFAULT_TRACE_STORAGE_MAX_BYTES = 100 * 1024 * 1024;

export class SqlitePersistenceDriver implements IPersistenceDriver {
  readonly db: Database.Database;
  readonly dbPath: string;
  readonly checkpointer: SqliteSaver;
  readonly kvStore: IKeyValueStore;
  readonly sessions: ISessionRepository;
  readonly sessionGroups: ISessionGroupRepository;
  readonly projects: IProjectRepository;
  readonly events: IEventLogStore;
  readonly routines: IRoutineRepository;
  readonly settings: ISettingsRepository;
  readonly traces: ITraceRepository;
  private readonly emitter = new EventEmitter();
  private readonly ephemeralSessionIds = new Set<string>();

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.checkpointer = new CompactingSqliteSaver(this.db);
    this.initSchema();
    const projectRepo = new SqliteProjectRepository(this.db);
    projectRepo.migrateLegacySessionsIfNeeded();
    this.projects = projectRepo;
    const existingEphemeralRows = this.db
      .prepare("SELECT id FROM sessions WHERE is_ephemeral = 1")
      .all() as Array<{ id: string }>;
    for (const row of existingEphemeralRows) {
      this.ephemeralSessionIds.add(row.id);
    }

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
        let rows: Array<{
          namespace: string;
          key: string;
          value_json: string;
          created_at: string;
          updated_at: string;
        }>;
        if (namespacePrefix.length === 0) {
          rows = this.db
            .prepare(
              "SELECT namespace, key, value_json, created_at, updated_at FROM kv_store ORDER BY updated_at DESC LIMIT ? OFFSET ?"
            )
            .all(limit, offset) as typeof rows;
        } else {
          const exactNs = JSON.stringify(namespacePrefix);
          const childPrefix = `${exactNs.slice(0, -1)},`;
          const escapedChildPrefix = childPrefix.replace(/[\\%_]/g, "\\$&");
          rows = this.db
            .prepare(
              `SELECT namespace, key, value_json, created_at, updated_at
               FROM kv_store
               WHERE namespace = ? OR namespace LIKE ? ESCAPE '\\'
               ORDER BY updated_at DESC
               LIMIT ? OFFSET ?`
            )
            .all(exactNs, `${escapedChildPrefix}%`, limit, offset) as typeof rows;
        }
        return rows.map((r) => ({
          namespace: JSON.parse(r.namespace) as string[],
          key: r.key,
          value: JSON.parse(r.value_json) as Record<string, unknown>,
          createdAt: r.created_at,
          updatedAt: r.updated_at
        }));
      }
    };

    this.sessions = {
      create: async (session) => {
        const isEphemeral = Boolean(session.isEphemeral);
        const normalized: SessionSummary = {
          ...session,
          isUnread: Boolean(session.isUnread),
          isPinned: isEphemeral ? false : Boolean(session.isPinned),
          isArchived: isEphemeral ? false : Boolean(session.isArchived),
          ...(isEphemeral ? { isEphemeral: true } : {}),
          groupId: isEphemeral ? undefined : session.groupId || undefined,
          projectId: isEphemeral ? undefined : session.projectId || undefined,
          ...(session.isScratchWorkspace ? { isScratchWorkspace: true } : {}),
          worktree: isEphemeral ? undefined : (session.worktree ?? undefined)
        };
        const createTx = this.db.transaction((item: SessionSummary) => {
          this.db
            .prepare(
              `INSERT INTO sessions (id, title, status, permission_mode, workspace_root, project_id, is_scratch_workspace, model_id, reasoning_effort, last_seq, is_unread, is_pinned, is_archived, is_ephemeral, group_id, worktree_json, created_at, updated_at, last_user_message_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              item.id,
              item.title,
              item.status,
              normalizePermissionMode(item.permissionMode),
              item.workspaceRoot,
              item.projectId ?? null,
              item.isScratchWorkspace ? 1 : 0,
              item.modelId ?? null,
              item.reasoningEffort ?? null,
              item.lastSeq,
              item.isUnread ? 1 : 0,
              item.isPinned ? 1 : 0,
              item.isArchived ? 1 : 0,
              item.isEphemeral ? 1 : 0,
              item.groupId ?? null,
              item.worktree ? JSON.stringify(item.worktree) : null,
              item.createdAt,
              item.updatedAt,
              item.lastUserMessageAt ?? null
            );
          if (item.isEphemeral) {
            this.ephemeralSessionIds.add(item.id);
          } else {
            this.upsertSearchDoc({
              sessionId: item.id,
              docKey: "title",
              hitKind: "title",
              seq: 0,
              titleText: item.title,
              bodyText: "",
              matchedAt: item.updatedAt || item.createdAt
            });
          }
        });
        createTx(normalized);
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
          .prepare(
            "SELECT * FROM sessions WHERE is_ephemeral = 0 ORDER BY COALESCE(last_user_message_at, created_at) DESC, created_at DESC"
          )
          .all() as SessionRow[];
        return rows.map(rowToSession);
      },
      update: async (sessionId, patch) => {
        const updateTx = this.db.transaction((): SessionSummary => {
          const row = this.db
            .prepare("SELECT * FROM sessions WHERE id = ?")
            .get(sessionId) as SessionRow | undefined;
          if (!row) throw new Error(`Session not found: ${sessionId}`);
          const existing = rowToSession(row);
          const isEphemeral = Boolean(existing.isEphemeral);
          const nextGroupId = isEphemeral
            ? undefined
            : patch.groupId === null
              ? undefined
              : (patch.groupId ?? existing.groupId);
          const nextProjectId = isEphemeral
            ? undefined
            : patch.projectId === null
              ? undefined
              : (patch.projectId ?? existing.projectId);
          const nextIsScratchWorkspace =
            patch.isScratchWorkspace !== undefined
              ? Boolean(patch.isScratchWorkspace)
              : Boolean(existing.isScratchWorkspace);
          const nextReasoningEffort =
            patch.reasoningEffort === null
              ? undefined
              : (patch.reasoningEffort ?? existing.reasoningEffort);
          const nextWorktree = isEphemeral
            ? undefined
            : patch.worktree === null
              ? undefined
              : (patch.worktree ?? existing.worktree);
          const nextLastUserMessageAt =
            patch.lastUserMessageAt ?? existing.lastUserMessageAt;
          const merged: SessionSummary = {
            ...existing,
            ...patch,
            isUnread: patch.isUnread ?? Boolean(existing.isUnread),
            isPinned: isEphemeral ? false : (patch.isPinned ?? Boolean(existing.isPinned)),
            isArchived: isEphemeral ? false : (patch.isArchived ?? Boolean(existing.isArchived)),
            ...(isEphemeral ? { isEphemeral: true } : {}),
            groupId: nextGroupId,
            projectId: nextProjectId,
            ...(nextIsScratchWorkspace ? { isScratchWorkspace: true } : { isScratchWorkspace: undefined }),
            reasoningEffort: nextReasoningEffort,
            worktree: nextWorktree,
            lastUserMessageAt: nextLastUserMessageAt
          };
          this.db
            .prepare(
              `UPDATE sessions
               SET title = ?, status = ?, permission_mode = ?, workspace_root = ?, project_id = ?, is_scratch_workspace = ?, model_id = ?, reasoning_effort = ?, last_seq = ?, is_unread = ?, is_pinned = ?, is_archived = ?, group_id = ?, worktree_json = ?, updated_at = ?, last_user_message_at = ?
               WHERE id = ?`
            )
            .run(
              merged.title,
              merged.status,
              normalizePermissionMode(merged.permissionMode),
              merged.workspaceRoot,
              merged.projectId ?? null,
              merged.isScratchWorkspace ? 1 : 0,
              merged.modelId ?? null,
              merged.reasoningEffort ?? null,
              merged.lastSeq,
              merged.isUnread ? 1 : 0,
              merged.isPinned ? 1 : 0,
              merged.isArchived ? 1 : 0,
              merged.groupId ?? null,
              merged.worktree ? JSON.stringify(merged.worktree) : null,
              merged.updatedAt,
              merged.lastUserMessageAt ?? null,
              sessionId
            );
          if (patch.title !== undefined && !merged.isEphemeral) {
            this.upsertSearchDoc({
              sessionId,
              docKey: "title",
              hitKind: "title",
              seq: 0,
              titleText: merged.title,
              bodyText: "",
              matchedAt: merged.updatedAt
            });
          }
          return merged;
        });
        return updateTx();
      },
      delete: async (sessionId) => {
        const deleteTx = this.db.transaction((targetId: string): boolean => {
          this.deleteSessionSearchDocs(targetId);
          this.db.prepare("DELETE FROM trace_spans WHERE session_id = ?").run(targetId);
          this.db.prepare("DELETE FROM trace_runs WHERE session_id = ?").run(targetId);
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
          this.ephemeralSessionIds.delete(targetId);
          return info.changes > 0;
        });
        return deleteTx(sessionId);
      },
      purgeEphemeral: async () => {
        const purgeTx = this.db.transaction((): number => {
          const rows = this.db
            .prepare("SELECT id FROM sessions WHERE is_ephemeral = 1")
            .all() as Array<{ id: string }>;
          if (rows.length === 0) return 0;
          const cpTables = this.db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('checkpoints', 'writes')"
            )
            .all() as Array<{ name: string }>;
          for (const { id } of rows) {
            this.deleteSessionSearchDocs(id);
            this.db.prepare("DELETE FROM trace_spans WHERE session_id = ?").run(id);
            this.db.prepare("DELETE FROM trace_runs WHERE session_id = ?").run(id);
            this.db.prepare("DELETE FROM event_log WHERE session_id = ?").run(id);
            for (const t of cpTables) {
              this.db.prepare(`DELETE FROM ${t.name} WHERE thread_id = ?`).run(id);
            }
            this.ephemeralSessionIds.delete(id);
          }
          const info = this.db.prepare("DELETE FROM sessions WHERE is_ephemeral = 1").run();
          return info.changes;
        });
        return purgeTx();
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
        const normalized: SessionGroup = {
          ...group,
          ...(group.description?.trim() ? { description: group.description.trim() } : {}),
          ...(group.systemInstructions?.trim()
            ? { systemInstructions: group.systemInstructions.trim() }
            : {}),
          ...(group.references && group.references.length > 0
            ? { references: group.references }
            : {})
        };
        this.db
          .prepare(
            `INSERT INTO session_groups (id, name, description, system_instructions, references_json, sort_order, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            normalized.id,
            normalized.name,
            normalized.description ?? "",
            normalized.systemInstructions ?? "",
            JSON.stringify(normalized.references ?? []),
            normalized.sortOrder,
            normalized.createdAt,
            normalized.updatedAt
          );
        return normalized;
      },
      rename: async (groupId, name) => {
        return this.sessionGroups.update(groupId, { name });
      },
      update: async (groupId, patch: SessionGroupUpdatePatch) => {
        const existing = await this.sessionGroups.get(groupId);
        if (!existing) throw new Error(`Session group not found: ${groupId}`);
        const nextDescription =
          patch.description !== undefined
            ? patch.description.trim() || undefined
            : existing.description;
        const nextInstructions =
          patch.systemInstructions !== undefined
            ? patch.systemInstructions.trim() || undefined
            : existing.systemInstructions;
        const nextReferences =
          patch.references !== undefined
            ? patch.references.length > 0
              ? patch.references
              : undefined
            : existing.references;
        const updated: SessionGroup = {
          ...existing,
          name: patch.name !== undefined ? patch.name : existing.name,
          sortOrder: patch.sortOrder !== undefined ? patch.sortOrder : existing.sortOrder,
          description: nextDescription,
          systemInstructions: nextInstructions,
          references: nextReferences,
          updatedAt: patch.updatedAt ?? new Date().toISOString()
        };
        this.db
          .prepare(
            `UPDATE session_groups
             SET name = ?, description = ?, system_instructions = ?, references_json = ?, sort_order = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(
            updated.name,
            updated.description ?? "",
            updated.systemInstructions ?? "",
            JSON.stringify(updated.references ?? []),
            updated.sortOrder,
            updated.updatedAt,
            groupId
          );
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
      `SELECT MAX(
         COALESCE((SELECT MAX(seq) FROM event_log WHERE session_id = ?), 0),
         COALESCE((SELECT last_seq FROM sessions WHERE id = ?), 0)
       ) as max_seq`
    );

    const appendTx = this.db.transaction(
      (sessionId: string, runId: string, event: HarnessEvent): HarnessEventEnvelope => {
        const row = maxSeqStmt.get(sessionId, sessionId) as { max_seq: number };
        const seq = row.max_seq + 1;
        const timestamp = new Date().toISOString();
        appendStmt.run(sessionId, seq, runId, timestamp, JSON.stringify(event));
        this.indexEventForSearch(sessionId, seq, runId, timestamp, event);
        return { seq, sessionId, runId, timestamp, event };
      }
    );

    const truncateTx = this.db.transaction(
      (targetSessionId: string, maxSeq: number): { deletedCount: number; nextSeqBase: number } => {
        const row = maxSeqStmt.get(targetSessionId, targetSessionId) as { max_seq: number };
        const nextSeqBase = row.max_seq;
        const delInfo = this.db
          .prepare("DELETE FROM event_log WHERE session_id = ? AND seq > ?")
          .run(targetSessionId, maxSeq);
        this.db
          .prepare(
            `UPDATE sessions
             SET last_seq = MAX(COALESCE(last_seq, 0), ?),
                 last_user_message_at = (
                   SELECT e.timestamp
                   FROM event_log e
                   WHERE e.session_id = sessions.id
                     AND json_valid(e.event_json) = 1
                     AND json_extract(e.event_json, '$.type') = 'message.user'
                   ORDER BY e.seq DESC
                   LIMIT 1
                 )
             WHERE id = ?`
          )
          .run(nextSeqBase, targetSessionId);

        this.deleteSessionSearchDocs(targetSessionId);
        const sRow = this.db
          .prepare("SELECT * FROM sessions WHERE id = ?")
          .get(targetSessionId) as SessionRow | undefined;
        if (sRow) {
          const session = rowToSession(sRow);
          if (!session.isEphemeral) {
            const evRows = this.db
              .prepare(
                "SELECT session_id, seq, run_id, timestamp, event_json FROM event_log WHERE session_id = ? ORDER BY seq ASC"
              )
              .all(targetSessionId) as Array<{
              session_id: string;
              seq: number;
              run_id: string;
              timestamp: string;
              event_json: string;
            }>;
            const envelopes: HarnessEventEnvelope[] = [];
            for (const r of evRows) {
              try {
                envelopes.push({
                  seq: r.seq,
                  sessionId: r.session_id,
                  runId: r.run_id,
                  timestamp: r.timestamp,
                  event: JSON.parse(r.event_json) as HarnessEvent
                });
              } catch {
                // 忽略损坏的历史事件条目
              }
            }
            for (const doc of extractSearchDocsFromSessionEvents(session, envelopes)) {
              this.upsertSearchDoc(doc);
            }
          }
        }
        return { deletedCount: delInfo.changes, nextSeqBase };
      }
    );

    const readLatestByTypeStmt = this.db.prepare(
      `SELECT session_id, seq, run_id, timestamp, event_json
       FROM event_log
       WHERE session_id = ?
         AND (CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.type') END) = ?
       ORDER BY seq DESC
       LIMIT 1`
    );

    const readByTypeRangeDescLimitStmt = this.db.prepare(
      `SELECT session_id, seq, run_id, timestamp, event_json
       FROM event_log INDEXED BY idx_event_log_session_type_seq
       WHERE session_id = ?
         AND (CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.type') END) = ?
         AND seq > ?
         AND seq <= ?
       ORDER BY seq DESC
       LIMIT ?`
    );

    const readByTypeRangeDescAllStmt = this.db.prepare(
      `SELECT session_id, seq, run_id, timestamp, event_json
       FROM event_log INDEXED BY idx_event_log_session_type_seq
       WHERE session_id = ?
         AND (CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.type') END) = ?
         AND seq > ?
         AND seq <= ?
       ORDER BY seq DESC`
    );

    const readByTypeRangeAscLimitStmt = this.db.prepare(
      `SELECT session_id, seq, run_id, timestamp, event_json
       FROM event_log INDEXED BY idx_event_log_session_type_seq
       WHERE session_id = ?
         AND (CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.type') END) = ?
         AND seq > ?
         AND seq <= ?
       ORDER BY seq ASC
       LIMIT ?`
    );

    const readByTypeRangeAscAllStmt = this.db.prepare(
      `SELECT session_id, seq, run_id, timestamp, event_json
       FROM event_log INDEXED BY idx_event_log_session_type_seq
       WHERE session_id = ?
         AND (CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.type') END) = ?
         AND seq > ?
         AND seq <= ?
       ORDER BY seq ASC`
    );

    const rowToEnvelope = (row: {
      session_id: string;
      seq: number;
      run_id: string;
      timestamp: string;
      event_json: string;
    }): HarnessEventEnvelope => ({
      seq: row.seq,
      sessionId: row.session_id,
      runId: row.run_id,
      timestamp: row.timestamp,
      event: JSON.parse(row.event_json) as HarnessEvent
    });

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
        return rows.map(rowToEnvelope);
      },
      readLatestByType: async (sessionId, eventType) => {
        const row = readLatestByTypeStmt.get(sessionId, eventType) as
          | {
              session_id: string;
              seq: number;
              run_id: string;
              timestamp: string;
              event_json: string;
            }
          | undefined;
        return row ? rowToEnvelope(row) : null;
      },
      readLatestByTypeBatch: async (sessionIds, eventType) => {
        const result = new Map<string, HarnessEventEnvelope>();
        const seen = new Set<string>();
        for (const sessionId of sessionIds) {
          if (seen.has(sessionId)) continue;
          seen.add(sessionId);
          const row = readLatestByTypeStmt.get(sessionId, eventType) as
            | {
                session_id: string;
                seq: number;
                run_id: string;
                timestamp: string;
                event_json: string;
              }
            | undefined;
          if (row) {
            result.set(sessionId, rowToEnvelope(row));
          }
        }
        return result;
      },
      readByTypes: async (sessionId, eventTypes, options) => {
        const uniqueTypes = Array.from(new Set(eventTypes));
        if (uniqueTypes.length === 0) return [];
        const afterSeq = options?.afterSeq ?? 0;
        const maxSeqInclusive = options?.maxSeqInclusive ?? Number.MAX_SAFE_INTEGER;
        if (maxSeqInclusive <= afterSeq) return [];
        const order = options?.order ?? "asc";
        const limit =
          options?.limit !== undefined ? Math.max(0, Math.floor(options.limit)) : undefined;
        if (limit === 0) return [];

        type EventRow = {
          session_id: string;
          seq: number;
          run_id: string;
          timestamp: string;
          event_json: string;
        };
        const collected: HarnessEventEnvelope[] = [];
        for (const eventType of uniqueTypes) {
          const rows = (
            order === "desc"
              ? limit !== undefined
                ? readByTypeRangeDescLimitStmt.all(
                    sessionId,
                    eventType,
                    afterSeq,
                    maxSeqInclusive,
                    limit
                  )
                : readByTypeRangeDescAllStmt.all(sessionId, eventType, afterSeq, maxSeqInclusive)
              : limit !== undefined
                ? readByTypeRangeAscLimitStmt.all(
                    sessionId,
                    eventType,
                    afterSeq,
                    maxSeqInclusive,
                    limit
                  )
                : readByTypeRangeAscAllStmt.all(sessionId, eventType, afterSeq, maxSeqInclusive)
          ) as EventRow[];
          for (const row of rows) {
            try {
              collected.push(rowToEnvelope(row));
            } catch {
              // 忽略损坏的历史事件 JSON
            }
          }
        }
        collected.sort((a, b) => (order === "desc" ? b.seq - a.seq : a.seq - b.seq));
        return limit !== undefined ? collected.slice(0, limit) : collected;
      },
      truncateAfter: async (sessionId, maxSeqInclusive) => truncateTx(sessionId, maxSeqInclusive),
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

    const getTraceStorageMetaStmt = this.db.prepare(
      "SELECT full_span_count, total_payload_bytes FROM trace_storage_meta WHERE id = 1"
    );
    const getSpanPayloadMetaStmt = this.db.prepare(
      "SELECT has_full_payload, payload_bytes FROM trace_spans WHERE span_id = ?"
    );
    const adjustRunPayloadBytesStmt = this.db.prepare(
      `UPDATE trace_runs
       SET payload_bytes = MAX(0, payload_bytes + ?)
       WHERE run_id = ?`
    );
    const clearSpanPayloadStmt = this.db.prepare(
      "UPDATE trace_spans SET payload_json = NULL, has_full_payload = 0, payload_bytes = 0 WHERE span_id = ?"
    );
    const fifoPayloadCandidatesStmt = this.db.prepare(
      `SELECT span_id, run_id, payload_bytes
       FROM trace_spans
       WHERE has_full_payload = 1
       ORDER BY started_at ASC, seq ASC, span_id ASC`
    );
    const upsertSpanWithPayloadStmt = this.db.prepare(
      `INSERT INTO trace_spans (
         span_id, run_id, session_id, parent_span_id, seq, kind, actor, name, step_index,
         started_at, completed_at, duration_ms, ttft_ms, approval_wait_ms, status,
         has_full_payload, payload_bytes, summary_json, payload_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(span_id) DO UPDATE SET
         parent_span_id = COALESCE(excluded.parent_span_id, trace_spans.parent_span_id),
         completed_at = COALESCE(excluded.completed_at, trace_spans.completed_at),
         duration_ms = excluded.duration_ms,
         ttft_ms = COALESCE(excluded.ttft_ms, trace_spans.ttft_ms),
         approval_wait_ms = COALESCE(excluded.approval_wait_ms, trace_spans.approval_wait_ms),
         status = excluded.status,
         has_full_payload = excluded.has_full_payload,
         payload_bytes = excluded.payload_bytes,
         summary_json = excluded.summary_json,
         payload_json = excluded.payload_json`
    );
    const upsertSpanSummaryOnlyStmt = this.db.prepare(
      `INSERT INTO trace_spans (
         span_id, run_id, session_id, parent_span_id, seq, kind, actor, name, step_index,
         started_at, completed_at, duration_ms, ttft_ms, approval_wait_ms, status,
         has_full_payload, payload_bytes, summary_json, payload_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(span_id) DO UPDATE SET
         parent_span_id = COALESCE(excluded.parent_span_id, trace_spans.parent_span_id),
         completed_at = COALESCE(excluded.completed_at, trace_spans.completed_at),
         duration_ms = excluded.duration_ms,
         ttft_ms = COALESCE(excluded.ttft_ms, trace_spans.ttft_ms),
         approval_wait_ms = COALESCE(excluded.approval_wait_ms, trace_spans.approval_wait_ms),
         status = excluded.status,
         summary_json = excluded.summary_json`
    );

    const prunePayloadsSync = (
      maxBytes: number,
      clearAll: boolean,
      excludeSpanId?: string
    ): { clearedSpans: number; freedBytes: number } => {
      const storageMeta = (getTraceStorageMetaStmt.get() as
        | { full_span_count: number; total_payload_bytes: number }
        | undefined) ?? { full_span_count: 0, total_payload_bytes: 0 };

      if (clearAll) {
        if (storageMeta.full_span_count === 0 && storageMeta.total_payload_bytes === 0) {
          return { clearedSpans: 0, freedBytes: 0 };
        }
        this.db
          .prepare(
            "UPDATE trace_spans SET payload_json = NULL, has_full_payload = 0, payload_bytes = 0 WHERE has_full_payload = 1"
          )
          .run();
        this.db.prepare("UPDATE trace_runs SET payload_bytes = 0 WHERE payload_bytes > 0").run();
        return {
          clearedSpans: storageMeta.full_span_count,
          freedBytes: storageMeta.total_payload_bytes
        };
      }

      const cap = Math.max(0, maxBytes);
      let currentBytes = storageMeta.total_payload_bytes;
      if (currentBytes <= cap) {
        return { clearedSpans: 0, freedBytes: 0 };
      }

      // 仅按 FIFO 索引惰性步进读取实际需要淘汰的候选行，达到阈值立即释放游标
      const toClearIds: string[] = [];
      const freedBytesByRun = new Map<string, number>();
      let freedBytes = 0;
      for (const row of fifoPayloadCandidatesStmt.iterate() as IterableIterator<{
        span_id: string;
        run_id: string;
        payload_bytes: number;
      }>) {
        if (currentBytes <= cap) break;
        if (excludeSpanId && row.span_id === excludeSpanId) continue;
        toClearIds.push(row.span_id);
        freedBytesByRun.set(row.run_id, (freedBytesByRun.get(row.run_id) ?? 0) + row.payload_bytes);
        currentBytes -= row.payload_bytes;
        freedBytes += row.payload_bytes;
      }

      if (toClearIds.length === 0) {
        return { clearedSpans: 0, freedBytes: 0 };
      }

      for (const id of toClearIds) {
        clearSpanPayloadStmt.run(id);
      }

      for (const [rId, runFreedBytes] of freedBytesByRun.entries()) {
        if (runFreedBytes > 0) {
          adjustRunPayloadBytesStmt.run(-runFreedBytes, rId);
        }
      }

      return { clearedSpans: toClearIds.length, freedBytes };
    };

    const upsertRunStmt = this.db.prepare(
      `INSERT INTO trace_runs (
         run_id, session_id, trace_level, status, user_prompt_preview,
         started_at, completed_at, total_duration_ms, active_duration_ms, wait_duration_ms,
         llm_call_count, llm_duration_ms, tool_call_count, tool_duration_ms,
         usage_json, payload_bytes, error_message
       ) VALUES (
         ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
         MAX(?, COALESCE((SELECT SUM(payload_bytes) FROM trace_spans WHERE run_id = ? AND has_full_payload = 1), 0)),
         ?
       )
       ON CONFLICT(run_id) DO UPDATE SET
         trace_level = excluded.trace_level,
         status = excluded.status,
         user_prompt_preview = CASE WHEN excluded.user_prompt_preview <> '' THEN excluded.user_prompt_preview ELSE trace_runs.user_prompt_preview END,
         completed_at = COALESCE(excluded.completed_at, trace_runs.completed_at),
         total_duration_ms = excluded.total_duration_ms,
         active_duration_ms = excluded.active_duration_ms,
         wait_duration_ms = excluded.wait_duration_ms,
         llm_call_count = excluded.llm_call_count,
         llm_duration_ms = excluded.llm_duration_ms,
         tool_call_count = excluded.tool_call_count,
         tool_duration_ms = excluded.tool_duration_ms,
         usage_json = COALESCE(excluded.usage_json, trace_runs.usage_json),
         payload_bytes = trace_runs.payload_bytes,
         error_message = excluded.error_message`
    );

    const upsertSpanTx = this.db.transaction(
      (
        span: TraceSpanSummary,
        payload: TraceSpanPayload | null | undefined,
        maxStorageBytes: number
      ) => {
        const hasPayloadArg = payload !== undefined;
        const payloadJson = payload ? JSON.stringify(payload) : null;
        const payloadBytes = payloadJson ? Buffer.byteLength(payloadJson, "utf8") : 0;
        const hasFullPayload = payloadJson ? 1 : 0;
        const effectiveSpan: TraceSpanSummary = {
          ...span,
          hasFullPayload: hasPayloadArg ? Boolean(payloadJson) : span.hasFullPayload,
          payloadBytes: hasPayloadArg ? payloadBytes : span.payloadBytes
        };

        const prevMeta = hasPayloadArg
          ? (getSpanPayloadMetaStmt.get(effectiveSpan.spanId) as
              | { has_full_payload: number; payload_bytes: number }
              | undefined)
          : undefined;
        const oldPayloadBytes = prevMeta?.has_full_payload ? prevMeta.payload_bytes : 0;

        if (hasPayloadArg) {
          upsertSpanWithPayloadStmt.run(
            effectiveSpan.spanId,
            effectiveSpan.runId,
            effectiveSpan.sessionId,
            effectiveSpan.parentSpanId ?? null,
            effectiveSpan.seq,
            effectiveSpan.kind,
            effectiveSpan.actor,
            effectiveSpan.name,
            effectiveSpan.stepIndex ?? null,
            effectiveSpan.startedAt,
            effectiveSpan.completedAt ?? null,
            Math.round(effectiveSpan.durationMs),
            effectiveSpan.ttftMs !== undefined ? Math.round(effectiveSpan.ttftMs) : null,
            effectiveSpan.approvalWaitMs !== undefined
              ? Math.round(effectiveSpan.approvalWaitMs)
              : null,
            effectiveSpan.status,
            hasFullPayload,
            payloadBytes,
            JSON.stringify(effectiveSpan),
            payloadJson
          );
        } else {
          upsertSpanSummaryOnlyStmt.run(
            effectiveSpan.spanId,
            effectiveSpan.runId,
            effectiveSpan.sessionId,
            effectiveSpan.parentSpanId ?? null,
            effectiveSpan.seq,
            effectiveSpan.kind,
            effectiveSpan.actor,
            effectiveSpan.name,
            effectiveSpan.stepIndex ?? null,
            effectiveSpan.startedAt,
            effectiveSpan.completedAt ?? null,
            Math.round(effectiveSpan.durationMs),
            effectiveSpan.ttftMs !== undefined ? Math.round(effectiveSpan.ttftMs) : null,
            effectiveSpan.approvalWaitMs !== undefined
              ? Math.round(effectiveSpan.approvalWaitMs)
              : null,
            effectiveSpan.status,
            0,
            0,
            JSON.stringify(effectiveSpan)
          );
        }

        if (hasPayloadArg) {
          const deltaBytes = payloadBytes - oldPayloadBytes;
          if (deltaBytes !== 0) {
            adjustRunPayloadBytesStmt.run(deltaBytes, effectiveSpan.runId);
          }
          if (payloadBytes > 0) {
            prunePayloadsSync(maxStorageBytes, false, effectiveSpan.spanId);
          }
        }
      }
    );

    this.traces = {
      upsertRun: async (run) => {
        upsertRunStmt.run(
          run.runId,
          run.sessionId,
          run.traceLevel,
          run.status,
          run.userPromptPreview,
          run.startedAt,
          run.completedAt ?? null,
          Math.round(run.totalDurationMs),
          Math.round(run.activeDurationMs),
          Math.round(run.waitDurationMs),
          run.llmCallCount,
          Math.round(run.llmDurationMs),
          run.toolCallCount,
          Math.round(run.toolDurationMs),
          run.usage ? JSON.stringify(run.usage) : null,
          run.payloadBytes,
          run.runId,
          run.errorMessage ?? null
        );
      },
      upsertSpan: async (span, payload, options) => {
        const maxStorageBytes = options?.maxStorageBytes ?? DEFAULT_TRACE_STORAGE_MAX_BYTES;
        upsertSpanTx(span, payload, maxStorageBytes);
      },
      listRunsBySession: async (sessionId) => {
        const rows = this.db
          .prepare(
            `SELECT * FROM trace_runs
             WHERE session_id = ?
             ORDER BY started_at DESC`
          )
          .all(sessionId) as TraceRunRow[];
        return rows.map(rowToTraceRun);
      },
      getRunDetail: async (sessionId, runId) => {
        const runRow = this.db
          .prepare("SELECT * FROM trace_runs WHERE session_id = ? AND run_id = ?")
          .get(sessionId, runId) as TraceRunRow | undefined;
        if (!runRow) return null;
        const spanRows = this.db
          .prepare(
            `SELECT summary_json, has_full_payload, payload_bytes
             FROM trace_spans
             WHERE session_id = ? AND run_id = ?
             ORDER BY seq ASC`
          )
          .all(sessionId, runId) as Array<{
          summary_json: string;
          has_full_payload: number;
          payload_bytes: number;
        }>;
        const spans: TraceSpanSummary[] = [];
        for (const sRow of spanRows) {
          try {
            const parsed = JSON.parse(sRow.summary_json) as TraceSpanSummary;
            spans.push({
              ...parsed,
              hasFullPayload: Boolean(sRow.has_full_payload),
              payloadBytes: sRow.payload_bytes
            });
          } catch {
            // 忽略损坏的追踪跨度条目
          }
        }
        return {
          run: rowToTraceRun(runRow),
          spans
        };
      },
      getSpanPayload: async (sessionId, spanId) => {
        const row = this.db
          .prepare(
            `SELECT payload_json FROM trace_spans
             WHERE session_id = ? AND span_id = ? AND has_full_payload = 1`
          )
          .get(sessionId, spanId) as { payload_json: string | null } | undefined;
        if (!row?.payload_json) return null;
        try {
          return JSON.parse(row.payload_json) as TraceSpanPayload;
        } catch {
          return null;
        }
      },
      getStorageStats: async (options) => {
        const runRow = this.db
          .prepare("SELECT COUNT(*) as cnt FROM trace_runs")
          .get() as { cnt: number };
        const spanRow = this.db
          .prepare("SELECT COUNT(*) as span_cnt FROM trace_spans")
          .get() as { span_cnt: number };
        const storageMeta = (getTraceStorageMetaStmt.get() as
          | { full_span_count: number; total_payload_bytes: number }
          | undefined) ?? { full_span_count: 0, total_payload_bytes: 0 };
        const defaultLogPath =
          this.dbPath !== ":memory:"
            ? path.join(path.dirname(path.resolve(this.dbPath)), "logs", "agent-trace.jsonl")
            : undefined;
        return {
          runCount: runRow.cnt,
          spanCount: spanRow.span_cnt,
          fullSpanCount: storageMeta.full_span_count,
          payloadBytes: storageMeta.total_payload_bytes,
          maxStorageBytes: options?.maxStorageBytes ?? DEFAULT_TRACE_STORAGE_MAX_BYTES,
          ...(options?.traceLogPath ?? defaultLogPath
            ? { traceLogPath: options?.traceLogPath ?? defaultLogPath }
            : {})
        };
      },
      prunePayloads: async (options) => {
        const pruneTx = this.db.transaction(() =>
          prunePayloadsSync(
            options.maxBytes ?? DEFAULT_TRACE_STORAGE_MAX_BYTES,
            Boolean(options.clearAll)
          )
        );
        return pruneTx();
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
        permission_mode TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        project_id TEXT,
        is_scratch_workspace INTEGER NOT NULL DEFAULT 0,
        model_id TEXT,
        reasoning_effort TEXT,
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
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_used_at TEXT
      );
      CREATE TABLE IF NOT EXISTS project_directories (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        dir_path TEXT NOT NULL,
        path_key TEXT NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        added_at TEXT NOT NULL,
        UNIQUE(project_id, path_key)
      );
      CREATE INDEX IF NOT EXISTS idx_project_directories_project
        ON project_directories (project_id, sort_order ASC, added_at ASC);
      CREATE INDEX IF NOT EXISTS idx_project_directories_path_key
        ON project_directories (path_key);
      CREATE TABLE IF NOT EXISTS session_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        system_instructions TEXT NOT NULL DEFAULT '',
        references_json TEXT NOT NULL DEFAULT '[]',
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
      CREATE INDEX IF NOT EXISTS idx_event_log_session_type_seq
        ON event_log (
          session_id,
          (CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.type') END),
          seq DESC
        );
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
      CREATE TABLE IF NOT EXISTS trace_runs (
        run_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        trace_level TEXT NOT NULL DEFAULT 'summary',
        status TEXT NOT NULL,
        user_prompt_preview TEXT NOT NULL DEFAULT '',
        started_at TEXT NOT NULL,
        completed_at TEXT,
        total_duration_ms INTEGER NOT NULL DEFAULT 0,
        active_duration_ms INTEGER NOT NULL DEFAULT 0,
        wait_duration_ms INTEGER NOT NULL DEFAULT 0,
        llm_call_count INTEGER NOT NULL DEFAULT 0,
        llm_duration_ms INTEGER NOT NULL DEFAULT 0,
        tool_call_count INTEGER NOT NULL DEFAULT 0,
        tool_duration_ms INTEGER NOT NULL DEFAULT 0,
        usage_json TEXT,
        payload_bytes INTEGER NOT NULL DEFAULT 0,
        error_message TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_trace_runs_session_started
        ON trace_runs (session_id, started_at ASC);
      CREATE TABLE IF NOT EXISTS trace_spans (
        span_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        parent_span_id TEXT,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT 'root',
        name TEXT NOT NULL,
        step_index INTEGER,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        ttft_ms INTEGER,
        approval_wait_ms INTEGER,
        status TEXT NOT NULL,
        has_full_payload INTEGER NOT NULL DEFAULT 0,
        payload_bytes INTEGER NOT NULL DEFAULT 0,
        summary_json TEXT NOT NULL,
        payload_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_trace_spans_run_seq
        ON trace_spans (run_id, seq ASC);
      CREATE INDEX IF NOT EXISTS idx_trace_spans_session
        ON trace_spans (session_id);
      CREATE TABLE IF NOT EXISTS trace_storage_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        full_span_count INTEGER NOT NULL DEFAULT 0,
        total_payload_bytes INTEGER NOT NULL DEFAULT 0
      );
    `);

    // 升级 FIFO 部分索引包含 (started_at ASC, seq ASC, span_id ASC)，支持无临时排序的惰性按需淘汰
    const fifoIdxCols = (
      this.db.prepare("PRAGMA index_info('idx_trace_spans_payload_fifo')").all() as Array<{
        name: string | null;
      }>
    ).map((c) => c.name);
    if (
      fifoIdxCols.length !== 3 ||
      fifoIdxCols[0] !== "started_at" ||
      fifoIdxCols[1] !== "seq" ||
      fifoIdxCols[2] !== "span_id"
    ) {
      this.db.exec(`
        DROP INDEX IF EXISTS idx_trace_spans_payload_fifo;
        CREATE INDEX idx_trace_spans_payload_fifo
          ON trace_spans (started_at ASC, seq ASC, span_id ASC)
          WHERE has_full_payload = 1;
      `);
    }

    // 仅在缺失计数行时执行一次性回填，重启已有库时 O(1) 主键命中跳过全表扫描
    const hasTraceStorageMeta = this.db
      .prepare("SELECT 1 FROM trace_storage_meta WHERE id = 1")
      .get();
    if (!hasTraceStorageMeta) {
      this.db.exec(`
        INSERT INTO trace_storage_meta (id, full_span_count, total_payload_bytes)
        SELECT
          1,
          COUNT(*),
          COALESCE(SUM(payload_bytes), 0)
        FROM trace_spans
        WHERE has_full_payload = 1;
      `);
    }

    // 通过触发器在事务内同步维护全库保留载荷计数与字节数，兼容写入、更新、清理与删会话
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_trace_spans_payload_ai
      AFTER INSERT ON trace_spans
      WHEN NEW.has_full_payload = 1
      BEGIN
        UPDATE trace_storage_meta
        SET full_span_count = MAX(0, full_span_count + 1),
            total_payload_bytes = MAX(0, total_payload_bytes + NEW.payload_bytes)
        WHERE id = 1;
      END;

      CREATE TRIGGER IF NOT EXISTS trg_trace_spans_payload_au
      AFTER UPDATE OF has_full_payload, payload_bytes ON trace_spans
      WHEN OLD.has_full_payload <> NEW.has_full_payload OR OLD.payload_bytes <> NEW.payload_bytes
      BEGIN
        UPDATE trace_storage_meta
        SET full_span_count = MAX(
              0,
              full_span_count
                + (CASE WHEN NEW.has_full_payload = 1 THEN 1 ELSE 0 END)
                - (CASE WHEN OLD.has_full_payload = 1 THEN 1 ELSE 0 END)
            ),
            total_payload_bytes = MAX(
              0,
              total_payload_bytes
                + (CASE WHEN NEW.has_full_payload = 1 THEN NEW.payload_bytes ELSE 0 END)
                - (CASE WHEN OLD.has_full_payload = 1 THEN OLD.payload_bytes ELSE 0 END)
            )
        WHERE id = 1;
      END;

      CREATE TRIGGER IF NOT EXISTS trg_trace_spans_payload_ad
      AFTER DELETE ON trace_spans
      WHEN OLD.has_full_payload = 1
      BEGIN
        UPDATE trace_storage_meta
        SET full_span_count = MAX(0, full_span_count - 1),
            total_payload_bytes = MAX(0, total_payload_bytes - OLD.payload_bytes)
        WHERE id = 1;
      END;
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
    if (!cols.has("is_ephemeral")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN is_ephemeral INTEGER NOT NULL DEFAULT 0;");
    }
    if (!cols.has("group_id")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN group_id TEXT;");
    }
    if (!cols.has("project_id")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN project_id TEXT;");
    }
    if (!cols.has("is_scratch_workspace")) {
      this.db.exec(
        "ALTER TABLE sessions ADD COLUMN is_scratch_workspace INTEGER NOT NULL DEFAULT 0;"
      );
    }
    if (!cols.has("reasoning_effort")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN reasoning_effort TEXT;");
    }
    if (!cols.has("worktree_json")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN worktree_json TEXT;");
    }
    if (!cols.has("last_user_message_at")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN last_user_message_at TEXT;");
      this.backfillLastUserMessageAt();
    }
    if (cols.has("workbench_mode")) {
      this.db.exec("ALTER TABLE sessions DROP COLUMN workbench_mode;");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_group_id ON sessions (group_id);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_project_id ON sessions (project_id);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_ephemeral ON sessions (is_ephemeral);");
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_sessions_last_user_message_at ON sessions (last_user_message_at DESC);"
    );

    const groupCols = new Set(
      (this.db.prepare("PRAGMA table_info(session_groups)").all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    );
    if (!groupCols.has("description")) {
      this.db.exec("ALTER TABLE session_groups ADD COLUMN description TEXT NOT NULL DEFAULT '';");
    }
    if (!groupCols.has("system_instructions")) {
      this.db.exec(
        "ALTER TABLE session_groups ADD COLUMN system_instructions TEXT NOT NULL DEFAULT '';"
      );
    }
    if (!groupCols.has("references_json")) {
      this.db.exec(
        "ALTER TABLE session_groups ADD COLUMN references_json TEXT NOT NULL DEFAULT '[]';"
      );
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS search_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS search_docs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        doc_key TEXT NOT NULL,
        hit_kind TEXT NOT NULL,
        seq INTEGER NOT NULL DEFAULT 0,
        message_id TEXT,
        artifact_id TEXT,
        artifact_title TEXT,
        tool_call_id TEXT,
        tool_name TEXT,
        title_text TEXT NOT NULL DEFAULT '',
        body_text TEXT NOT NULL DEFAULT '',
        matched_at TEXT NOT NULL,
        UNIQUE(session_id, doc_key)
      );
      CREATE INDEX IF NOT EXISTS idx_search_docs_session ON search_docs (session_id);
      CREATE INDEX IF NOT EXISTS idx_search_docs_kind ON search_docs (hit_kind);
      CREATE VIRTUAL TABLE IF NOT EXISTS search_docs_fts USING fts5(
        title_indexed,
        body_indexed,
        tokenize='unicode61 remove_diacritics 2'
      );
    `);

    this.backfillSearchIndexIfNeeded();
  }

  /**
   * 写入或更新单条搜索索引文档，同步维护 `search_docs` 与 `search_docs_fts`。
   * @author ding.shichen
   */
  private upsertSearchDoc(doc: IndexedSessionDocRecord): void {
    const existing = this.db
      .prepare("SELECT id FROM search_docs WHERE session_id = ? AND doc_key = ?")
      .get(doc.sessionId, doc.docKey) as { id: number } | undefined;

    const titleIndexed = prepareFtsIndexText(doc.titleText);
    const bodyIndexed = prepareFtsIndexText(doc.bodyText);

    if (existing) {
      this.db
        .prepare(
          `UPDATE search_docs
           SET hit_kind = ?, seq = ?, message_id = ?, artifact_id = ?, artifact_title = ?, tool_call_id = ?, tool_name = ?, title_text = ?, body_text = ?, matched_at = ?
           WHERE id = ?`
        )
        .run(
          doc.hitKind,
          doc.seq,
          doc.messageId ?? null,
          doc.artifactId ?? null,
          doc.artifactTitle ?? null,
          doc.toolCallId ?? null,
          doc.toolName ?? null,
          doc.titleText,
          doc.bodyText,
          doc.matchedAt,
          existing.id
        );
      this.db.prepare("DELETE FROM search_docs_fts WHERE rowid = ?").run(existing.id);
      this.db
        .prepare("INSERT INTO search_docs_fts (rowid, title_indexed, body_indexed) VALUES (?, ?, ?)")
        .run(existing.id, titleIndexed, bodyIndexed);
      return;
    }

    const info = this.db
      .prepare(
        `INSERT INTO search_docs (
          session_id, doc_key, hit_kind, seq, message_id, artifact_id, artifact_title,
          tool_call_id, tool_name, title_text, body_text, matched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        doc.sessionId,
        doc.docKey,
        doc.hitKind,
        doc.seq,
        doc.messageId ?? null,
        doc.artifactId ?? null,
        doc.artifactTitle ?? null,
        doc.toolCallId ?? null,
        doc.toolName ?? null,
        doc.titleText,
        doc.bodyText,
        doc.matchedAt
      );
    const rowId = Number(info.lastInsertRowid);
    this.db
      .prepare("INSERT INTO search_docs_fts (rowid, title_indexed, body_indexed) VALUES (?, ?, ?)")
      .run(rowId, titleIndexed, bodyIndexed);
  }

  private deleteSessionSearchDocs(sessionId: string): void {
    this.db
      .prepare(
        "DELETE FROM search_docs_fts WHERE rowid IN (SELECT id FROM search_docs WHERE session_id = ?)"
      )
      .run(sessionId);
    this.db.prepare("DELETE FROM search_docs WHERE session_id = ?").run(sessionId);
  }

  /**
   * 兼容存量 SQLite 数据库：新增 `last_user_message_at` 列时从 `event_log` 回填最近一条用户消息时间。
   * @author ding.shichen
   */
  private backfillLastUserMessageAt(): void {
    this.db.exec(`
      UPDATE sessions
      SET last_user_message_at = (
        SELECT e.timestamp
        FROM event_log e
        WHERE e.session_id = sessions.id
          AND json_valid(e.event_json) = 1
          AND json_extract(e.event_json, '$.type') = 'message.user'
        ORDER BY e.seq DESC
        LIMIT 1
      )
      WHERE last_user_message_at IS NULL;
    `);
  }

  /**
   * 兼容存量 SQLite 数据库：若尚未构建全文检索索引，则从既有 `sessions` 与 `event_log` 一次性回填。
   * @author ding.shichen
   */
  private backfillSearchIndexIfNeeded(): void {
    const meta = this.db
      .prepare("SELECT value FROM search_meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;
    if (meta?.value === "1") return;

    const rebuildTx = this.db.transaction(() => {
      this.db.exec("DELETE FROM search_docs_fts; DELETE FROM search_docs;");
      const sessionRows = this.db
        .prepare("SELECT * FROM sessions WHERE is_ephemeral = 0")
        .all() as SessionRow[];
      const eventStmt = this.db.prepare(
        "SELECT session_id, seq, run_id, timestamp, event_json FROM event_log WHERE session_id = ? ORDER BY seq ASC"
      );

      for (const sRow of sessionRows) {
        const session = rowToSession(sRow);
        if (session.isEphemeral) continue;
        const evRows = eventStmt.all(session.id) as Array<{
          session_id: string;
          seq: number;
          run_id: string;
          timestamp: string;
          event_json: string;
        }>;
        const envelopes: HarnessEventEnvelope[] = [];
        for (const r of evRows) {
          try {
            envelopes.push({
              seq: r.seq,
              sessionId: r.session_id,
              runId: r.run_id,
              timestamp: r.timestamp,
              event: JSON.parse(r.event_json) as HarnessEvent
            });
          } catch {
            // 忽略历史损坏事件条目，防止阻断启动回填
          }
        }
        const docs = extractSearchDocsFromSessionEvents(session, envelopes);
        for (const doc of docs) {
          this.upsertSearchDoc(doc);
        }
      }

      this.db
        .prepare("INSERT OR REPLACE INTO search_meta (key, value) VALUES ('schema_version', '1')")
        .run();
    });
    rebuildTx();
  }

  /**
   * 按实时写入的事件增量更新全文检索索引；对流式增量仅在完结或挂起/中止时落库，兼顾吞吐与完整度。
   * @author ding.shichen
   */
  private indexEventForSearch(
    sessionId: string,
    seq: number,
    runId: string,
    timestamp: string,
    event: HarnessEvent
  ): void {
    if (this.ephemeralSessionIds.has(sessionId)) {
      return;
    }
    switch (event.type) {
      case "message.user": {
        const attachmentNames =
          event.attachments?.map((a) => a.name).filter(Boolean).join(" ") ?? "";
        const bodyText = [event.content, attachmentNames].filter(Boolean).join("\n");
        this.upsertSearchDoc({
          sessionId,
          docKey: `user:${event.messageId}`,
          hitKind: "user_message",
          seq,
          messageId: event.messageId,
          titleText: "",
          bodyText,
          matchedAt: timestamp
        });
        break;
      }
      case "message.completed": {
        const bodyText = [event.content, event.reasoning].filter(Boolean).join("\n");
        this.upsertSearchDoc({
          sessionId,
          docKey: `assistant:${event.messageId}`,
          hitKind: "assistant_message",
          seq,
          messageId: event.messageId,
          titleText: "",
          bodyText,
          matchedAt: timestamp
        });
        break;
      }
      case "tool.started": {
        const argsText =
          event.args && Object.keys(event.args).length > 0 ? JSON.stringify(event.args) : "";
        this.upsertSearchDoc({
          sessionId,
          docKey: `tool:${event.toolCallId}`,
          hitKind: "tool_output",
          seq,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          titleText: event.toolName,
          bodyText: capIndexedBodyText(argsText),
          matchedAt: timestamp
        });
        break;
      }
      case "tool.updated": {
        if (!event.args || Object.keys(event.args).length === 0) break;
        const docKey = `tool:${event.toolCallId}`;
        const prev = this.db
          .prepare("SELECT tool_name, body_text FROM search_docs WHERE session_id = ? AND doc_key = ?")
          .get(sessionId, docKey) as { tool_name: string | null; body_text: string } | undefined;
        const toolName = event.toolName || prev?.tool_name || "tool";
        const argsText = JSON.stringify(event.args);
        this.upsertSearchDoc({
          sessionId,
          docKey,
          hitKind: "tool_output",
          seq,
          toolCallId: event.toolCallId,
          toolName,
          titleText: toolName,
          bodyText: capIndexedBodyText(argsText),
          matchedAt: timestamp
        });
        break;
      }
      case "tool.output": {
        if (!event.chunk) break;
        const docKey = `tool:${event.toolCallId}`;
        const prev = this.db
          .prepare("SELECT tool_name, body_text FROM search_docs WHERE session_id = ? AND doc_key = ?")
          .get(sessionId, docKey) as { tool_name: string | null; body_text: string } | undefined;
        const toolName = prev?.tool_name ?? "tool";
        const prevBody = prev?.body_text ?? "";
        const combined = capIndexedBodyText(prevBody ? `${prevBody}${event.chunk}` : event.chunk);
        this.upsertSearchDoc({
          sessionId,
          docKey,
          hitKind: "tool_output",
          seq,
          toolCallId: event.toolCallId,
          toolName,
          titleText: toolName,
          bodyText: combined,
          matchedAt: timestamp
        });
        break;
      }
      case "tool.completed": {
        const docKey = `tool:${event.toolCallId}`;
        const prev = this.db
          .prepare("SELECT body_text FROM search_docs WHERE session_id = ? AND doc_key = ?")
          .get(sessionId, docKey) as { body_text: string } | undefined;
        const combined = capIndexedBodyText(
          [prev?.body_text ?? "", event.result ?? ""].filter(Boolean).join("\n")
        );
        this.upsertSearchDoc({
          sessionId,
          docKey,
          hitKind: "tool_output",
          seq,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          titleText: event.toolName,
          bodyText: combined,
          matchedAt: timestamp
        });
        break;
      }
      case "artifact.emitted": {
        if (event.artifact.deliveryRole === "intermediate") {
          break;
        }
        const titleText = [event.artifact.title, event.artifact.filePath].filter(Boolean).join(" ");
        this.upsertSearchDoc({
          sessionId,
          docKey: `artifact:${event.artifact.artifactId}`,
          hitKind: "artifact",
          seq,
          artifactId: event.artifact.artifactId,
          artifactTitle: event.artifact.title,
          titleText,
          bodyText: event.artifact.content,
          matchedAt: event.artifact.createdAt || timestamp
        });
        break;
      }
      case "approval.requested": {
        if (event.kind === "plan" || event.planContent || event.planTitle) {
          const planTitle = event.planTitle?.trim() || "实施计划";
          this.upsertSearchDoc({
            sessionId,
            docKey: `plan:${event.interruptId}`,
            hitKind: "plan",
            seq,
            artifactId: event.interruptId,
            artifactTitle: planTitle,
            titleText: planTitle,
            bodyText: capIndexedBodyText([event.description, event.planContent].filter(Boolean).join("\n")),
            matchedAt: timestamp
          });
        }
        break;
      }
      case "todo.updated": {
        if (event.items.length > 0) {
          const completed = event.items.filter((i) => i.status === "completed").length;
          const summary = event.items.map((i) => `[${i.status}] ${i.content}`).join("\n");
          this.upsertSearchDoc({
            sessionId,
            docKey: "plan:todo",
            hitKind: "plan",
            seq,
            artifactTitle: `任务计划清单（已完成 ${completed}/${event.items.length}）`,
            titleText: "任务计划清单",
            bodyText: capIndexedBodyText(summary),
            matchedAt: timestamp
          });
        }
        break;
      }
      case "bot.ticket.updated": {
        const ticket = event.ticket;
        const body = [
          ticket.title,
          ticket.botName,
          ticket.preview,
          ticket.blockedReason,
          ticket.attention?.question,
          ticket.ended?.reason
        ]
          .filter(Boolean)
          .join("\n");
        this.upsertSearchDoc({
          sessionId,
          docKey: `task:${ticket.ticketId}`,
          hitKind: "task",
          seq,
          toolCallId: ticket.ticketId,
          toolName: ticket.state,
          artifactId: ticket.botId,
          artifactTitle: ticket.botName,
          titleText: ticket.title,
          bodyText: capIndexedBodyText(body),
          matchedAt: ticket.updatedAt || timestamp
        });
        break;
      }
      case "background_task.started":
      case "background_task.completed": {
        const task = event.task;
        this.upsertSearchDoc({
          sessionId,
          docKey: `task:bg:${task.taskId}`,
          hitKind: "task",
          seq,
          toolCallId: task.taskId,
          toolName: task.status,
          titleText: task.label || task.command || task.taskId,
          bodyText: capIndexedBodyText(
            [task.label, task.command, task.prompt, task.latestLine, task.outputPreview, task.error]
              .filter(Boolean)
              .join("\n")
          ),
          matchedAt: task.endedAt || task.startedAt || timestamp
        });
        break;
      }
      case "diff.recorded": {
        const diff = event.diff;
        this.upsertSearchDoc({
          sessionId,
          docKey: `diff:${diff.diffId}`,
          hitKind: "diff",
          seq,
          artifactId: diff.diffId,
          artifactTitle: `${diff.filePath} (+${diff.additions} / -${diff.deletions})`,
          titleText: diff.filePath,
          bodyText: capIndexedBodyText(diff.patch || diff.filePath),
          matchedAt: diff.timestamp || timestamp
        });
        break;
      }
      case "session.status": {
        if (
          event.status === "paused" ||
          event.status === "error" ||
          event.status === "awaiting_approval" ||
          event.status === "awaiting_clarification" ||
          event.status === "awaiting_takeover"
        ) {
          this.flushUncompletedDeltasForRun(sessionId, runId);
        }
        break;
      }
    }
  }

  private flushUncompletedDeltasForRun(sessionId: string, runId: string): void {
    const rows = this.db
      .prepare(
        "SELECT seq, timestamp, event_json FROM event_log WHERE session_id = ? AND run_id = ? ORDER BY seq ASC"
      )
      .all(sessionId, runId) as Array<{ seq: number; timestamp: string; event_json: string }>;

    const deltaMap = new Map<
      string,
      { text: string; reasoning: string; seq: number; matchedAt: string }
    >();
    const completedIds = new Set<string>();

    for (const r of rows) {
      let ev: HarnessEvent;
      try {
        ev = JSON.parse(r.event_json) as HarnessEvent;
      } catch {
        continue;
      }
      if (ev.type === "token.delta" || ev.type === "reasoning.delta") {
        const cur = deltaMap.get(ev.messageId) ?? {
          text: "",
          reasoning: "",
          seq: r.seq,
          matchedAt: r.timestamp
        };
        if (ev.type === "token.delta") cur.text += ev.delta;
        else cur.reasoning += ev.delta;
        cur.seq = r.seq;
        cur.matchedAt = r.timestamp;
        deltaMap.set(ev.messageId, cur);
      } else if (ev.type === "message.completed") {
        completedIds.add(ev.messageId);
      }
    }

    for (const [messageId, delta] of deltaMap.entries()) {
      if (completedIds.has(messageId)) continue;
      const bodyText = [delta.text, delta.reasoning].filter(Boolean).join("\n");
      if (!bodyText.trim()) continue;
      this.upsertSearchDoc({
        sessionId,
        docKey: `assistant:${messageId}`,
        hitKind: "assistant_message",
        seq: delta.seq,
        messageId,
        titleText: "",
        bodyText,
        matchedAt: delta.matchedAt
      });
    }
  }

  /**
   * 基于 SQLite FTS5 与子串补充检索历史会话标题、消息正文、工具输出与 Artifact 内容，
   * 严格限定在当前数据库实例与可选过滤范围内，避免跨工作区越界。
   * @author ding.shichen
   */
  async searchSessions(params: SessionSearchParams): Promise<SessionSearchResponse> {
    const query = params.query.trim();
    const limit = params.limit ?? 20;
    const offset = params.offset ?? 0;
    if (!query) {
      return { query: "", items: [], total: 0, limit, offset, hasMore: false };
    }

    const hitKinds = getHitKindsForScope(params.scope ?? "all");
    const kindPlaceholders = hitKinds.map(() => "?").join(", ");
    const filterClauses: string[] = [
      `d.hit_kind IN (${kindPlaceholders})`,
      "s.is_ephemeral = 0"
    ];
    const filterArgs: unknown[] = [...hitKinds];

    if (params.includeArchived === false) {
      filterClauses.push("s.is_archived = 0");
    }
    if (params.groupId !== undefined) {
      filterClauses.push("s.group_id = ?");
      filterArgs.push(params.groupId);
    }
    if (params.projectId !== undefined) {
      filterClauses.push("s.project_id = ?");
      filterArgs.push(params.projectId);
    }
    if (params.sessionStatus !== undefined) {
      filterClauses.push("s.status = ?");
      filterArgs.push(params.sessionStatus);
    }
    if (params.workspaceRoot) {
      filterClauses.push("s.workspace_root = ?");
      filterArgs.push(params.workspaceRoot);
    }

    const filterSql = filterClauses.join(" AND ");
    const selectCols = `
      d.id AS doc_id, d.session_id AS doc_session_id, d.doc_key, d.hit_kind, d.seq,
      d.message_id, d.artifact_id, d.artifact_title, d.tool_call_id, d.tool_name,
      d.title_text, d.body_text, d.matched_at,
      s.id, s.title, s.status, s.permission_mode, s.workspace_root, s.project_id, s.is_scratch_workspace,
      s.model_id, s.reasoning_effort, s.last_seq, s.is_unread, s.is_pinned, s.is_archived, s.is_ephemeral, s.group_id,
      s.worktree_json, s.created_at, s.updated_at, s.last_user_message_at
    `;

    const candidateMap = new Map<number, SearchableSessionDoc>();
    const mapRowToCandidate = (row: SearchJoinRow, ftsScore?: number): SearchableSessionDoc => {
      const isPlan = row.hit_kind === "plan";
      const isTask = row.hit_kind === "task";
      const isDiff = row.hit_kind === "diff";
      const firstLine = (row.body_text || "").split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      const parsedPlanId = isPlan
        ? row.artifact_id ??
          (row.doc_key.startsWith("plan:") && row.doc_key !== "plan:todo"
            ? row.doc_key.slice("plan:".length)
            : undefined)
        : undefined;
      const parsedTicketId = isTask
        ? row.tool_call_id ??
          (row.doc_key.startsWith("task:bg:")
            ? row.doc_key.slice("task:bg:".length)
            : row.doc_key.startsWith("task:")
              ? row.doc_key.slice("task:".length)
              : undefined)
        : undefined;
      const parsedDiffId = isDiff
        ? row.artifact_id ??
          (row.doc_key.startsWith("diff:") ? row.doc_key.slice("diff:".length) : undefined)
        : undefined;
      const resolvedTaskOutcome =
        isTask && row.tool_name
          ? row.doc_key.startsWith("task:bg:")
            ? mapBackgroundTaskStatusToSearchOutcome(row.tool_name)
            : mapTicketStateToSearchOutcome(row.tool_name)
          : undefined;
      return {
        session: rowToSession(row),
        sessionId: row.doc_session_id ?? row.id,
        docKey: row.doc_key,
        hitKind: row.hit_kind,
        seq: row.seq,
        messageId: row.message_id ?? undefined,
        artifactId: !isPlan && !isTask && !isDiff ? (row.artifact_id ?? undefined) : undefined,
        artifactTitle: !isPlan && !isTask && !isDiff ? (row.artifact_title ?? undefined) : undefined,
        toolCallId: !isTask ? (row.tool_call_id ?? undefined) : undefined,
        toolName: !isTask ? (row.tool_name ?? undefined) : undefined,
        ...(parsedPlanId ? { planId: parsedPlanId } : {}),
        ...(isPlan ? { planTitle: row.artifact_title ?? row.title_text } : {}),
        ...(parsedTicketId ? { ticketId: parsedTicketId } : {}),
        ...(isTask && row.tool_name ? { ticketState: row.tool_name } : {}),
        ...(resolvedTaskOutcome ? { taskOutcome: resolvedTaskOutcome } : {}),
        ...(isTask && row.artifact_id ? { botId: row.artifact_id } : {}),
        ...(isTask && row.artifact_title ? { botName: row.artifact_title } : {}),
        ...(parsedDiffId ? { diffId: parsedDiffId } : {}),
        ...(isDiff ? { filePath: row.title_text } : {}),
        ...(isDiff && row.artifact_title
          ? { decisionSummary: row.artifact_title }
          : (isTask || isPlan) && firstLine
            ? { decisionSummary: firstLine.slice(0, 160) }
            : {}),
        titleText: row.title_text,
        bodyText: row.body_text,
        matchedAt: row.matched_at,
        ftsScore
      };
    };

    // 按会话公平保留候选：先对每个会话截取相关度最高的 Top-N 命中，
    // 再按会话内序号优先排序，防止单个长会话的数百条命中挤掉其他命中会话。
    const hasPostSqlDocFilter = Boolean(
      params.botId !== undefined ||
        (params.dateRange && params.dateRange !== "all") ||
        params.fromDate ||
        params.toDate
    );
    const hasOutcomeFilter = Boolean(params.outcome && params.outcome !== "all");
    const perSessionCap = hasPostSqlDocFilter ? 16 : 8;
    const partitionExpr = hasOutcomeFilter
      ? "session_id, hit_kind, COALESCE(tool_name, '')"
      : "session_id";
    const matchedSessionIds = new Set<string>();

    const ftsExpr = buildFtsMatchExpression(query);
    if (ftsExpr) {
      try {
        const ftsRows = this.db
          .prepare(
            `WITH matched AS (
               SELECT
                 d.id AS doc_id,
                 d.session_id,
                 d.hit_kind,
                 d.tool_name,
                 d.seq,
                 bm25(search_docs_fts, 2.0, 1.0) AS fts_score,
                 COALESCE(s.last_user_message_at, s.created_at) AS session_sort_at,
                 s.created_at AS session_created_at
               FROM search_docs_fts
               JOIN search_docs d ON d.id = search_docs_fts.rowid
               JOIN sessions s ON s.id = d.session_id
               WHERE search_docs_fts MATCH ? AND ${filterSql}
             ),
             ranked_per_session AS (
               SELECT
                 doc_id,
                 fts_score,
                 session_sort_at,
                 session_created_at,
                 ROW_NUMBER() OVER (
                   PARTITION BY ${partitionExpr}
                   ORDER BY fts_score ASC, seq DESC
                 ) AS rn_in_session
               FROM matched
             )
             SELECT ${selectCols}, r.fts_score
             FROM ranked_per_session r
             JOIN search_docs d ON d.id = r.doc_id
             JOIN sessions s ON s.id = d.session_id
             WHERE r.rn_in_session <= ?
             ORDER BY r.rn_in_session ASC, r.fts_score ASC, r.session_sort_at DESC, r.session_created_at DESC`
          )
          .all(ftsExpr, ...filterArgs, perSessionCap) as Array<SearchJoinRow & { fts_score: number }>;
        for (const row of ftsRows) {
          const candidate = mapRowToCandidate(row, row.fts_score);
          candidateMap.set(row.doc_id, candidate);
          matchedSessionIds.add(candidate.sessionId);
        }
      } catch {
        // FTS5 异常表达式安全降级到字面子串检索
      }
    }

    // 针对纯符号、中缀子串（如搜 "earchMod" 命中 "SearchModal"）补充精确 INSTR 检索
    const terms = tokenizeSearchTerms(query);
    const anchorTerm = terms.slice().sort((a, b) => b.length - a.length)[0] ?? query;
    const needsSubstringScan =
      !ftsExpr ||
      (matchedSessionIds.size < 200 && /[a-zA-Z0-9\W_]/.test(anchorTerm));

    if (needsSubstringScan && anchorTerm) {
      const fallbackRows = this.db
        .prepare(
          `WITH matched AS (
             SELECT
               d.id AS doc_id,
               d.session_id,
               d.hit_kind,
               d.tool_name,
               d.seq,
               COALESCE(s.last_user_message_at, s.created_at) AS session_sort_at,
               s.created_at AS session_created_at
             FROM search_docs d
             JOIN sessions s ON s.id = d.session_id
             WHERE ${filterSql}
               AND INSTR(LOWER(d.title_text || char(10) || d.body_text), LOWER(?)) > 0
           ),
           ranked_per_session AS (
             SELECT
               doc_id,
               session_sort_at,
               session_created_at,
               seq,
               ROW_NUMBER() OVER (
                 PARTITION BY ${partitionExpr}
                 ORDER BY seq DESC
               ) AS rn_in_session
             FROM matched
           )
           SELECT ${selectCols}
           FROM ranked_per_session r
           JOIN search_docs d ON d.id = r.doc_id
           JOIN sessions s ON s.id = d.session_id
           WHERE r.rn_in_session <= ?
           ORDER BY r.rn_in_session ASC, r.session_sort_at DESC, r.session_created_at DESC, r.seq DESC`
        )
        .all(...filterArgs, anchorTerm, perSessionCap) as SearchJoinRow[];
      for (const row of fallbackRows) {
        if (!candidateMap.has(row.doc_id)) {
          candidateMap.set(row.doc_id, mapRowToCandidate(row));
        }
      }
    }

    return aggregateSessionSearchHits(Array.from(candidateMap.values()), params);
  }

  async pruneSessionCheckpoints(
    sessionId: string,
    options?: { keepCheckpointIds?: readonly string[]; keepLatestCount?: number }
  ): Promise<{ deletedCheckpoints: number; deletedWrites: number }> {
    return pruneThreadCheckpointsInDb(this.db, sessionId, options);
  }

  async close(): Promise<void> {
    if (this.db.open) {
      if (this.dbPath !== ":memory:") {
        try {
          this.db.pragma("wal_checkpoint(TRUNCATE)");
        } catch {
          // 忽略只读或已锁定情况下的 checkpoint 异常
        }
      }
      this.db.close();
    }
  }
}

interface SessionRow {
  id: string;
  title: string;
  status: SessionStatus;
  permission_mode: string;
  workspace_root: string;
  project_id?: string | null;
  is_scratch_workspace?: number | null;
  model_id: string | null;
  reasoning_effort?: ReasoningEffort | null;
  last_seq: number;
  is_unread?: number | null;
  is_pinned?: number | null;
  is_archived?: number | null;
  is_ephemeral?: number | null;
  group_id?: string | null;
  worktree_json?: string | null;
  created_at: string;
  updated_at: string;
  last_user_message_at?: string | null;
}

interface SessionGroupRow {
  id: string;
  name: string;
  description?: string | null;
  system_instructions?: string | null;
  references_json?: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

interface SearchJoinRow extends SessionRow {
  doc_id: number;
  doc_session_id: string;
  doc_key: string;
  hit_kind: SessionSearchHitKind;
  seq: number;
  message_id: string | null;
  artifact_id: string | null;
  artifact_title: string | null;
  tool_call_id: string | null;
  tool_name: string | null;
  title_text: string;
  body_text: string;
  matched_at: string;
}

function parseSessionWorktree(raw?: string | null): SessionWorktreeInfo | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<SessionWorktreeInfo> | null;
    if (
      parsed &&
      typeof parsed.path === "string" &&
      typeof parsed.branch === "string" &&
      typeof parsed.repoRoot === "string"
    ) {
      return parsed as SessionWorktreeInfo;
    }
  } catch {
    // 忽略历史或损坏 JSON
  }
  return undefined;
}

function rowToSession(row: SessionRow): SessionSummary {
  const worktree = parseSessionWorktree(row.worktree_json);
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    permissionMode: normalizePermissionMode(row.permission_mode),
    workspaceRoot: row.workspace_root,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ...(row.is_scratch_workspace ? { isScratchWorkspace: true } : {}),
    modelId: row.model_id ?? undefined,
    reasoningEffort: row.reasoning_effort ?? undefined,
    lastSeq: row.last_seq,
    isUnread: Boolean(row.is_unread),
    isPinned: Boolean(row.is_pinned),
    isArchived: Boolean(row.is_archived),
    ...(row.is_ephemeral ? { isEphemeral: true } : {}),
    groupId: row.group_id ?? undefined,
    ...(worktree ? { worktree } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last_user_message_at ? { lastUserMessageAt: row.last_user_message_at } : {})
  };
}

function parseSessionGroupReferences(raw?: string | null): SessionGroupReference[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SessionGroupReference =>
        Boolean(item) && typeof item.id === "string" && typeof item.path === "string"
    );
  } catch {
    return [];
  }
}

function rowToSessionGroup(row: SessionGroupRow): SessionGroup {
  const description = row.description?.trim() || undefined;
  const systemInstructions = row.system_instructions?.trim() || undefined;
  const references = parseSessionGroupReferences(row.references_json);
  return {
    id: row.id,
    name: row.name,
    ...(description ? { description } : {}),
    ...(systemInstructions ? { systemInstructions } : {}),
    ...(references.length > 0 ? { references } : {}),
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

interface TraceRunRow {
  run_id: string;
  session_id: string;
  trace_level: "summary" | "full";
  status: TraceRunSummary["status"];
  user_prompt_preview: string;
  started_at: string;
  completed_at: string | null;
  total_duration_ms: number;
  active_duration_ms: number;
  wait_duration_ms: number;
  llm_call_count: number;
  llm_duration_ms: number;
  tool_call_count: number;
  tool_duration_ms: number;
  usage_json: string | null;
  payload_bytes: number;
  error_message: string | null;
}

function rowToTraceRun(row: TraceRunRow): TraceRunSummary {
  let usage: TokenUsageSummary | undefined;
  if (row.usage_json) {
    try {
      usage = JSON.parse(row.usage_json) as TokenUsageSummary;
    } catch {
      usage = undefined;
    }
  }
  return {
    runId: row.run_id,
    sessionId: row.session_id,
    traceLevel: row.trace_level === "full" ? "full" : "summary",
    status: row.status,
    userPromptPreview: row.user_prompt_preview ?? "",
    startedAt: row.started_at,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
    totalDurationMs: row.total_duration_ms,
    activeDurationMs: row.active_duration_ms,
    waitDurationMs: row.wait_duration_ms,
    llmCallCount: row.llm_call_count,
    llmDurationMs: row.llm_duration_ms,
    toolCallCount: row.tool_call_count,
    toolDurationMs: row.tool_duration_ms,
    ...(usage ? { usage } : {}),
    payloadBytes: row.payload_bytes,
    ...(row.error_message ? { errorMessage: row.error_message } : {})
  };
}
