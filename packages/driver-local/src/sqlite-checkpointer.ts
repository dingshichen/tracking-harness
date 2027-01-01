import type Database from "better-sqlite3";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";

const REDUNDANT_RESPONSE_METADATA_KEYS = ["tools", "instructions"] as const;
const MIN_STRIP_SCAN_BYTES = 4096;

/**
 * 递归剥离序列化后 LangChain 消息 `response_metadata` 中无用且体积极大的回显字段
 * （如 OpenAI Responses API 每轮重复回显的 80KB+ `tools` JSON Schema 与 `instructions`），
 * 严格保留 `output`、`usage`、`id`、`model_provider` 等多轮续聊和用量统计所需字段。
 *
 * @author ding.shichen
 */
function stripRedundantMetadataInPlace(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) {
    let mutated = false;
    for (let i = 0; i < node.length; i += 1) {
      if (stripRedundantMetadataInPlace(node[i])) {
        mutated = true;
      }
    }
    return mutated;
  }
  const rec = node as Record<string, unknown>;
  let mutated = false;
  for (const [key, val] of Object.entries(rec)) {
    if (key === "response_metadata" && val && typeof val === "object" && !Array.isArray(val)) {
      const rm = val as Record<string, unknown>;
      for (const dropKey of REDUNDANT_RESPONSE_METADATA_KEYS) {
        if (dropKey in rm) {
          delete rm[dropKey];
          mutated = true;
        }
      }
      continue;
    }
    if (val && typeof val === "object") {
      if (stripRedundantMetadataInPlace(val)) {
        mutated = true;
      }
    }
  }
  return mutated;
}

/**
 * 对序列化为 JSON 字节流的检查点/写入负载做轻量预检并剥离冗余 `response_metadata` 字段。
 * 未命中任何冗余字段时返回 `null`，避免无意义重新编码。
 *
 * @author ding.shichen
 */
export function stripRedundantResponseMetadataFromJsonBytes(
  bytes: Uint8Array
): Uint8Array | null {
  if (bytes.byteLength < MIN_STRIP_SCAN_BYTES) {
    return null;
  }
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
  if (
    !raw.includes('"response_metadata"') ||
    (!raw.includes('"tools"') && !raw.includes('"instructions"'))
  ) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!stripRedundantMetadataInPlace(parsed)) {
      return null;
    }
    return Buffer.from(JSON.stringify(parsed), "utf8");
  } catch {
    return null;
  }
}

/**
 * 带冗余元数据剥离能力的 `SqliteSaver` 子类：
 * 在不修改内存态 LangChain 消息对象的前提下，拦截 `serde.dumpsTyped` 剔除 Responses API
 * 回显的超大 `response_metadata.tools` / `instructions` 字段，从源头遏制单条 checkpoint 体积膨胀。
 *
 * @author ding.shichen
 */
export class CompactingSqliteSaver extends SqliteSaver {
  constructor(db: Database.Database) {
    super(db);
    const baseSerde = this.serde;
    this.serde = {
      dumpsTyped: async (obj: unknown) => {
        const [type, bytes] = await baseSerde.dumpsTyped(obj);
        if (type === "json" && bytes instanceof Uint8Array) {
          const stripped = stripRedundantResponseMetadataFromJsonBytes(bytes);
          if (stripped) {
            return [type, stripped];
          }
        }
        return [type, bytes];
      },
      loadsTyped: (type: string, data: Uint8Array | string) => baseSerde.loadsTyped(type, data)
    };
  }
}

export interface PruneThreadCheckpointsResult {
  deletedCheckpoints: number;
  deletedWrites: number;
}

/**
 * 裁剪指定会话线程在 SQLite `checkpoints` / `writes` 表中已无用的单轮中间步骤检查点，
 * 仅保留：
 * 1. `event_log` 中 `checkpoint.recorded` 引用的全部回合级检查点（保障历史回滚与分叉可用）；
 * 2. 调用方显式指定的 `keepCheckpointIds`；
 * 3. 主命名空间（`checkpoint_ns = ''`）最新的 `keepLatestCount` 条检查点（默认 2 条，保障续聊与父级引用完整）。
 *
 * @author ding.shichen
 */
export function pruneThreadCheckpointsInDb(
  db: Database.Database,
  sessionId: string,
  options?: { keepCheckpointIds?: readonly string[]; keepLatestCount?: number }
): PruneThreadCheckpointsResult {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('checkpoints', 'writes')"
    )
    .all() as Array<{ name: string }>;
  const tableSet = new Set(tables.map((t) => t.name));
  if (!tableSet.has("checkpoints")) {
    return { deletedCheckpoints: 0, deletedWrites: 0 };
  }

  const keepLatestCount = Math.max(1, options?.keepLatestCount ?? 2);
  const keepIds = new Set<string>();
  if (options?.keepCheckpointIds) {
    for (const id of options.keepCheckpointIds) {
      if (typeof id === "string" && id.trim()) {
        keepIds.add(id.trim());
      }
    }
  }

  // 1. 利用 event_log 的事件类型表达式索引（idx_event_log_session_type_seq）精准检索 checkpoint.recorded，
  //    避免全会话扫描工具结果等无关事件正文。
  const evRows = db
    .prepare(
      `SELECT event_json FROM event_log
       WHERE session_id = ?
         AND (CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.type') END) = ?`
    )
    .all(sessionId, "checkpoint.recorded") as Array<{ event_json: string }>;
  for (const row of evRows) {
    try {
      const ev = JSON.parse(row.event_json) as {
        type?: unknown;
        checkpointId?: unknown;
        parentCheckpointId?: unknown;
      };
      if (ev.type === "checkpoint.recorded") {
        if (typeof ev.checkpointId === "string" && ev.checkpointId) {
          keepIds.add(ev.checkpointId);
        }
        if (typeof ev.parentCheckpointId === "string" && ev.parentCheckpointId) {
          keepIds.add(ev.parentCheckpointId);
        }
      }
    } catch {
      // 忽略损坏的历史事件 JSON
    }
  }

  // 2. 始终保留主命名空间最新 keepLatestCount 条检查点，以及它们引用的父检查点 writes
  const latestRows = db
    .prepare(
      `SELECT checkpoint_id, parent_checkpoint_id
       FROM checkpoints
       WHERE thread_id = ? AND checkpoint_ns = ''
       ORDER BY checkpoint_id DESC
       LIMIT ?`
    )
    .all(sessionId, keepLatestCount) as Array<{
    checkpoint_id: string;
    parent_checkpoint_id: string | null;
  }>;

  const keepWriteIds = new Set<string>(keepIds);
  for (const row of latestRows) {
    keepIds.add(row.checkpoint_id);
    keepWriteIds.add(row.checkpoint_id);
    if (row.parent_checkpoint_id) {
      keepWriteIds.add(row.parent_checkpoint_id);
    }
  }

  // 为所有保留的 checkpoint 补齐其 parent_checkpoint_id 到 writes 保留集（供 migratePendingSends / pending_sends 子查询使用）
  if (keepIds.size > 0) {
    const keepList = Array.from(keepIds);
    const placeholders = keepList.map(() => "?").join(",");
    const parentRows = db
      .prepare(
        `SELECT parent_checkpoint_id
         FROM checkpoints
         WHERE thread_id = ? AND checkpoint_ns = '' AND checkpoint_id IN (${placeholders})
           AND parent_checkpoint_id IS NOT NULL`
      )
      .all(sessionId, ...keepList) as Array<{ parent_checkpoint_id: string }>;
    for (const row of parentRows) {
      keepWriteIds.add(row.parent_checkpoint_id);
    }
  }

  const pruneTx = db.transaction((): PruneThreadCheckpointsResult => {
    let deletedCheckpoints = 0;
    let deletedWrites = 0;

    if (keepIds.size === 0) {
      deletedCheckpoints = db
        .prepare("DELETE FROM checkpoints WHERE thread_id = ?")
        .run(sessionId).changes;
      if (tableSet.has("writes")) {
        deletedWrites = db
          .prepare("DELETE FROM writes WHERE thread_id = ?")
          .run(sessionId).changes;
      }
      return { deletedCheckpoints, deletedWrites };
    }

    const cpKeepList = Array.from(keepIds);
    const cpPlaceholders = cpKeepList.map(() => "?").join(",");
    deletedCheckpoints = db
      .prepare(
        `DELETE FROM checkpoints
         WHERE thread_id = ?
           AND (checkpoint_ns <> '' OR checkpoint_id NOT IN (${cpPlaceholders}))`
      )
      .run(sessionId, ...cpKeepList).changes;

    if (tableSet.has("writes")) {
      const wrKeepList = Array.from(keepWriteIds);
      const wrPlaceholders = wrKeepList.map(() => "?").join(",");
      deletedWrites = db
        .prepare(
          `DELETE FROM writes
           WHERE thread_id = ?
             AND (checkpoint_ns <> '' OR checkpoint_id NOT IN (${wrPlaceholders}))`
        )
        .run(sessionId, ...wrKeepList).changes;
    }

    return { deletedCheckpoints, deletedWrites };
  });

  return pruneTx();
}
