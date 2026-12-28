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
  actions?: string[];
  actionPrefixes?: string[];
  query?: string;
  targetType?: string;
  result?: "success" | "denied" | "failed";
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

/**
 * 审计动作码与面向管理员的中文动作名映射表，用于支持按中文动作关键词检索审计日志。
 * @author ding.shichen
 */
const AUDIT_ACTION_ZH_LABELS: Record<string, string> = {
  "auth.bootstrap": "初始化组织与管理员",
  "auth.login": "登录账号",
  "auth.logout": "退出登录",
  "auth.refresh": "刷新登录会话 续期",
  "auth.refresh.reuse_detected": "检测到令牌重放异常",
  "auth.sso.authorize": "签发单点登录授权",
  "auth.sso.exchange": "换取单点登录令牌",
  "auth.session.revoke": "吊销登录会话",
  "auth.session.revoke_all": "吊销全部登录会话",
  "auth.session.revoke_org": "吊销组织登录会话",
  "user.create": "创建组织成员",
  "user.update": "更新成员角色或状态 禁用 停用 启用",
  "user.profile.update": "更新个人资料",
  "user.password.change": "修改登录密码",
  "org.update": "更新组织安全策略",
  "organization.policy.update": "更新组织安全策略",
  "organization.update": "更新组织配置",
  "provider.org.create": "新增组织供应商",
  "provider.org.update": "更新组织供应商 停用 启用",
  "provider.org.delete": "删除组织供应商",
  "provider.personal.create": "新增个人供应商",
  "provider.personal.update": "更新个人供应商 停用 启用",
  "provider.personal.delete": "删除个人供应商",
  "admin.providers.create": "新增组织供应商",
  "admin.providers.update": "更新组织供应商 停用 启用",
  "admin.providers.delete": "删除组织供应商",
  "model.org.upsert": "保存组织模型配置",
  "model.org.delete": "删除组织模型",
  "model.personal.upsert": "保存个人模型配置",
  "model.personal.delete": "删除个人模型",
  "admin.models.upsert": "保存组织模型配置",
  "admin.models.delete": "删除组织模型",
  "model_catalog.sync": "同步模型元数据目录",
  "quota.upsert": "保存配额规则",
  "quota.delete": "删除配额规则",
  "llm.invoke": "模型网关调用",
  "web_tool.config.update": "更新联网工具策略",
  "web_tool.provider.create": "新增联网供应商",
  "web_tool.provider.update": "更新联网供应商 停用 启用",
  "web_tool.provider.delete": "删除联网供应商",
  "web_tool.provider.check": "检测联网供应商连通性",
  "mcp_catalog.create": "新增推荐 MCP 连接器",
  "mcp_catalog.update": "更新推荐 MCP 连接器",
  "mcp_catalog.delete": "删除推荐 MCP 连接器",
  "mcp_oauth.start": "发起 MCP OAuth 授权",
  "mcp_oauth.complete": "完成 MCP OAuth 授权",
  "mcp_oauth.refresh": "刷新 MCP OAuth 令牌",
  "mcp_oauth.revoke": "撤销 MCP OAuth 授权",
  "bot.create": "创建 Bot",
  "bot.update": "更新 Bot 配置",
  "bot.delete": "删除 Bot",
  "bot.enable": "启用 Bot",
  "bot.disable": "停用 Bot",
  "bot.runtime.inspect": "巡检 Bot 运行状态",
  "bot.ticket.inspect": "查看 Bot 工单详情",
  "bot.deliverable.preview": "预览 Bot 产物文件",
  "bot.deliverable.download": "下载 Bot 产物文件",
  "bot.ticket.stop": "停止 Bot 工单",
  "bot.ticket.retry": "重试 Bot 工单",
  "bot.effect.retry": "重试 Bot 队列任务",
  "bot.effect.discard": "丢弃 Bot 队列任务",
  "bot.sandbox.stop": "停止 Bot 沙箱",
  "bot.sandbox.restart": "重启 Bot 沙箱",
  "bot.router.stop": "中止 Bot Router",
  "user_dm.create": "创建成员私聊",
  "user_dm.delete_history": "清理私聊历史",
  "group.create": "创建群聊",
  "group.delete": "解散群聊",
  "workspace.create": "创建工作区",
  "workspace.rename": "重命名工作区",
  "workspace.delete": "删除工作区",
  "sandbox.stop": "停止沙箱",
  "sandbox.restart": "重启沙箱",
  "sandbox.rollout.start": "启动沙箱滚动升级",
  "session_space.wake": "唤醒会话空间",
  "session_space.stop": "停止会话空间",
  "session_space.restart": "重启会话空间",
  "session_space.delete": "删除会话空间",
  "session_space.upgrade": "平滑升级会话空间",
  "session_space.auto_stop": "自动休眠会话空间",
  "session_space.purge_expired": "清理过期会话空间",
  "session.ephemeral.create": "创建临时会话",
  "session.ephemeral.auto_cleanup": "清理临时会话",
  "session.control.takeover": "接管会话控制",
  "session.takeover.resolve": "结束会话接管",
  "cloud_session.deeplink.denied": "拒绝会话深链访问",
  "vnc.takeover.connect": "连接浏览器接管画面",
  "browser.profile.clear": "清理浏览器 Profile",
  "browser.takeover.open": "开启浏览器人工接管",
  "browser.takeover.close": "结束浏览器人工接管",
  "browser.slot.force_release": "强制释放浏览器槽位",
  "browser.pool.reap": "回收空闲浏览器实例",
  "runtime.session_space.inspect": "巡检会话空间运行数据",
  "runtime.workspace.inspect": "巡检工作区运行数据",
  "runtime.session.inspect": "查看会话消息回放",
  "runtime.session.abort": "中止运行中会话",
  "runtime.session.archive": "归档会话",
  "runtime.session.delete": "删除会话",
  "routine.rotate_secret": "轮换例行任务密钥",
  "share.create": "创建组织分享",
  "share.view": "查看组织分享",
  "share.revoke": "撤销组织分享",
  "cloud_connection.oauth.start": "发起云端连接授权",
  "cloud_connection.oauth.complete": "完成云端连接授权",
  "cloud_connection.pat.connect": "绑定云端访问令牌",
  "cloud_connection.disconnect": "断开云端连接"
};

/**
 * 根据关键词（支持中文动作名或英文片段）匹配对应的审计动作码集合。
 * @author ding.shichen
 */
export function matchAuditActionsByKeyword(keyword: string): string[] {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return [];
  const matched: string[] = [];
  for (const [actionCode, zhLabel] of Object.entries(AUDIT_ACTION_ZH_LABELS)) {
    if (zhLabel.toLowerCase().includes(kw)) {
      matched.push(actionCode);
    }
  }
  return matched;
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

    const pushActionInPlaceholders = (codes: string[]): string => {
      const placeholders: string[] = [];
      for (const code of codes) {
        params.push(code);
        placeholders.push(`$${params.length}`);
      }
      return `action IN (${placeholders.join(", ")})`;
    };

    if (query.orgId) pushCond("org_id = ?", query.orgId);
    if (query.actorUserId) pushCond("actor_user_id = ?", query.actorUserId);
    if (query.action?.trim()) {
      const trimmedAction = query.action.trim();
      const zhMatched = matchAuditActionsByKeyword(trimmedAction);
      params.push(`%${escapeSqlLikePattern(trimmedAction)}%`);
      const likeCond = `action ILIKE $${params.length} ESCAPE '\\'`;
      if (zhMatched.length > 0) {
        clauses.push(`(${likeCond} OR ${pushActionInPlaceholders(zhMatched.slice(0, 100))})`);
      } else {
        clauses.push(likeCond);
      }
    }

    const explicitActions = Array.from(
      new Set((query.actions ?? []).map((item) => item.trim()).filter((item) => item.length > 0))
    ).slice(0, 100);
    const trimmedQuery = query.query?.trim() ?? "";

    if (trimmedQuery) {
      const combinedActions = Array.from(
        new Set([...explicitActions, ...matchAuditActionsByKeyword(trimmedQuery)])
      ).slice(0, 100);
      params.push(`%${escapeSqlLikePattern(trimmedQuery)}%`);
      const pIdx = params.length;
      const orParts: string[] = [
        `action ILIKE $${pIdx} ESCAPE '\\'`,
        `COALESCE(actor_email, '') ILIKE $${pIdx} ESCAPE '\\'`,
        `COALESCE(actor_user_id, '') ILIKE $${pIdx} ESCAPE '\\'`,
        `COALESCE(target_id, '') ILIKE $${pIdx} ESCAPE '\\'`,
        `COALESCE(target_type, '') ILIKE $${pIdx} ESCAPE '\\'`,
        `EXISTS (SELECT 1 FROM cc_users u WHERE u.id = cc_audit_logs.actor_user_id AND (u.email ILIKE $${pIdx} ESCAPE '\\' OR u.display_name ILIKE $${pIdx} ESCAPE '\\'))`
      ];
      if (combinedActions.length > 0) {
        orParts.push(pushActionInPlaceholders(combinedActions));
      }
      clauses.push(`(${orParts.join(" OR ")})`);
    } else if (explicitActions.length > 0) {
      clauses.push(pushActionInPlaceholders(explicitActions));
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
