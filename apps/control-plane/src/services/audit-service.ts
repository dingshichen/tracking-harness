import type { AuditLogRecord } from "@tracking-harness/protocol";
import type { PgQueryable } from "../db/client.js";
import { escapeSqlLikePattern, parsePaginationParams } from "../db/pagination.js";
import { newId, toIso } from "../errors.js";

export interface RecordAuditInput {
  orgId?: string | null;
  actorUserId?: string | null;
  actorEmail?: string | null;
  action: string;
  targetType: string;
  targetId?: string | null;
  sourceIp?: string | null;
  result: "success" | "denied" | "failed";
  detail?: Record<string, unknown>;
}

export interface AuditListQuery {
  orgId?: string;
  actorUserId?: string;
  action?: string;
  actionPrefixes?: string[];
  targetType?: string;
  result?: "success" | "denied" | "failed";
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

interface AuditRow extends Record<string, unknown> {
  id: string;
  org_id: string | null;
  actor_user_id: string | null;
  actor_email: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  source_ip: string | null;
  result: "success" | "denied" | "failed";
  detail_json: Record<string, unknown> | string;
  created_at: unknown;
}

function mapAuditRow(row: AuditRow): AuditLogRecord {
  let detailJson: Record<string, unknown> = {};
  if (row.detail_json && typeof row.detail_json === "object") {
    detailJson = row.detail_json as Record<string, unknown>;
  } else if (typeof row.detail_json === "string") {
    try {
      detailJson = JSON.parse(row.detail_json) as Record<string, unknown>;
    } catch {
      detailJson = {};
    }
  }
  return {
    id: row.id,
    orgId: row.org_id,
    actorUserId: row.actor_user_id,
    actorEmail: row.actor_email,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    sourceIp: row.source_ip,
    result: row.result,
    detailJson,
    createdAt: toIso(row.created_at)
  };
}

/**
 * 中控管理审计服务（仅允许追加与检索，严禁提供删除或修改审计记录的接口）。
 * @author ding.shichen
 */
export class AuditService {
  constructor(private readonly db: PgQueryable) {}

  async record(input: RecordAuditInput, runner: PgQueryable = this.db): Promise<AuditLogRecord> {
    const id = newId("aud");
    const res = await runner.query<AuditRow>(
      `INSERT INTO cc_audit_logs
       (id, org_id, actor_user_id, actor_email, action, target_type, target_id, source_ip, result, detail_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
       RETURNING *`,
      [
        id,
        input.orgId ?? null,
        input.actorUserId ?? null,
        input.actorEmail ?? null,
        input.action,
        input.targetType,
        input.targetId ?? null,
        input.sourceIp ?? null,
        input.result,
        JSON.stringify(input.detail ?? {})
      ]
    );
    return mapAuditRow(res.rows[0]!);
  }

  async list(query: AuditListQuery = {}): Promise<{ items: AuditLogRecord[]; total: number }> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    const pushCond = (sqlFragment: string, val: unknown) => {
      params.push(val);
      clauses.push(sqlFragment.replace("?", `$${params.length}`));
    };

    if (query.orgId) pushCond("org_id = ?", query.orgId);
    if (query.actorUserId) pushCond("actor_user_id = ?", query.actorUserId);
    if (query.action?.trim()) {
      pushCond("action ILIKE ? ESCAPE '\\'", `%${escapeSqlLikePattern(query.action.trim())}%`);
    }
    const cleanPrefixes = (query.actionPrefixes ?? [])
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .slice(0, 16);
    if (cleanPrefixes.length > 0) {
      const orParts: string[] = [];
      for (const prefix of cleanPrefixes) {
        params.push(`${escapeSqlLikePattern(prefix)}%`);
        orParts.push(`action ILIKE $${params.length} ESCAPE '\\'`);
      }
      clauses.push(`(${orParts.join(" OR ")})`);
    }
    if (query.targetType) pushCond("target_type = ?", query.targetType);
    if (query.result) pushCond("result = ?", query.result);
    if (query.from) pushCond("created_at >= ?::timestamptz", query.from);
    if (query.to) pushCond("created_at <= ?::timestamptz", query.to);

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const countRes = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::int AS cnt FROM cc_audit_logs ${whereSql}`,
      params
    );
    const total = Number(countRes.rows[0]?.cnt ?? 0);

    const { limit, offset } = parsePaginationParams(
      { limit: query.limit, offset: query.offset },
      { limit: 50, maxLimit: 200 }
    );
    params.push(limit, offset);

    const rowsRes = await this.db.query<AuditRow>(
      `SELECT * FROM cc_audit_logs ${whereSql} ORDER BY created_at DESC, id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    return {
      items: rowsRes.rows.map(mapAuditRow),
      total
    };
  }
}
