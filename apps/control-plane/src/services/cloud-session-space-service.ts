import { syncSettingsForPluginTransition } from "@tracking-harness/harness-core";
import {
  CLOUD_CUSTOM_MCP_DISABLED_REASON,
  filterCloudAllowedMcpServers,
  HarnessSettingsSchema,
  getPermissionModeLabel,
  hasDisallowedCloudMcpServers,
  normalizeAllowedPermissionModes,
  normalizeHarnessSettings,
  normalizePermissionMode,
  resolveConversationSortTimestamp,
  resolveSessionSortTimestamp,
  restoreMaskedMcpSecrets,
  type ActiveCloudSessionItem,
  type CloudOneClickMcpValidationOptions,
  type CloudPreferences,
  type CloudSessionResolveResponse,
  type CloudSessionSpaceStatus,
  type CloudSessionSpaceSummary,
  type EnvironmentInfo,
  type HarnessSettings,
  type HarnessSettingsPatch,
  type JsonRpcResponse,
  type McpServerConfig,
  type PermissionMode,
  type ReasoningEffort,
  type SandboxUpgradeState,
  type SearchableSessionDoc,
  type SessionDetail,
  type SessionGroup,
  type SessionGroupReference,
  type SessionSearchParams,
  type SessionSearchResponse,
  type SessionSummary,
  type SessionStatus
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase } from "../db/client.js";
import { decryptSecret, encryptSecret, randomTokenHex } from "../db/crypto.js";
import { escapeSqlLikePattern, parsePaginationParams } from "../db/pagination.js";
import { HttpError, newId, toIso, toNullableIso } from "../errors.js";
import type { ISandboxLifecycleManager, SandboxEndpointInfo } from "../sandbox-manager.js";
import type { AuditService } from "./audit-service.js";
import { assertValidCloudSessionId } from "./workspace-service.js";

interface CloudSessionRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  owner_user_id: string;
  owner_email?: string;
  owner_display_name?: string;
  title: string;
  kind?: "direct" | "bot_dm" | "user_dm" | "group";
  bot_id?: string | null;
  last_message_preview?: string | null;
  session_status: string;
  permission_mode: PermissionMode;
  model_id: string | null;
  reasoning_effort: ReasoningEffort | null;
  group_id: string | null;
  is_pinned: boolean;
  is_archived: boolean;
  is_unread: boolean;
  is_ephemeral: boolean;
  space_id: string | null;
  space_status: CloudSessionSpaceStatus;
  sandbox_id: string | null;
  sandbox_image: string | null;
  sandbox_image_id?: string | null;
  upgrade_state?: SandboxUpgradeState | null;
  upgrade_requested_at?: unknown;
  upgrade_error?: string | null;
  internal_token_encrypted: string | null;
  last_active_at: unknown;
  last_error: string | null;
  last_user_message_at?: unknown;
  created_at: unknown;
  updated_at: unknown;
}

interface CloudGroupRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  owner_user_id: string;
  name: string;
  description: string | null;
  system_instructions: string | null;
  references_json: unknown;
  created_at: unknown;
  updated_at: unknown;
}

const ACTIVE_SESSION_STATUSES = new Set([
  "running",
  "awaiting_approval",
  "awaiting_clarification",
  "awaiting_takeover"
]);

function mapRowToSessionSummary(row: CloudSessionRow): SessionSummary {
  return {
    id: row.id,
    title: row.title || "新对话",
    ...(row.kind && row.kind !== "direct" ? { kind: row.kind } : {}),
    ...(row.bot_id ? { botId: row.bot_id } : {}),
    ...(row.last_message_preview ? { lastMessagePreview: row.last_message_preview } : {}),
    status: (row.session_status || "idle") as SessionStatus,
    permissionMode: normalizePermissionMode(row.permission_mode),
    workspaceRoot: "",
    ...(row.model_id ? { modelId: row.model_id } : {}),
    ...(row.reasoning_effort ? { reasoningEffort: row.reasoning_effort } : {}),
    lastSeq: 0,
    isUnread: Boolean(row.is_unread),
    isPinned: Boolean(row.is_pinned),
    isArchived: Boolean(row.is_archived),
    ...(row.is_ephemeral ? { isEphemeral: true } : {}),
    ...(row.group_id ? { groupId: row.group_id } : {}),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    ...(row.last_user_message_at ? { lastUserMessageAt: toIso(row.last_user_message_at) } : {})
  };
}

function mapRowToSpaceSummary(row: CloudSessionRow): CloudSessionSpaceSummary {
  return {
    sessionId: row.id,
    orgId: row.org_id,
    ownerUserId: row.owner_user_id,
    ownerEmail: row.owner_email,
    ownerDisplayName: row.owner_display_name,
    title: row.title || "新对话",
    sessionStatus: row.session_status || "idle",
    spaceId: row.space_id || `chat_${row.id}`,
    spaceStatus: row.space_status,
    sandboxId: row.sandbox_id,
    sandboxImage: row.sandbox_image,
    sandboxImageId: row.sandbox_image_id ?? null,
    upgradeState: row.upgrade_state ?? "current",
    upgradeRequestedAt: toNullableIso(row.upgrade_requested_at),
    upgradeError: row.upgrade_error ?? null,
    lastActiveAt: toNullableIso(row.last_active_at),
    lastError: row.last_error,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

function parseGroupReferences(raw: unknown): SessionGroupReference[] {
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as SessionGroupReference[]) : [];
    } catch {
      return [];
    }
  }
  return Array.isArray(raw) ? (raw as SessionGroupReference[]) : [];
}

function mapGroupRow(row: CloudGroupRow): SessionGroup {
  return {
    id: row.id,
    name: row.name,
    sortOrder: 0,
    ...(row.description ? { description: row.description } : {}),
    ...(row.system_instructions ? { systemInstructions: row.system_instructions } : {}),
    references: parseGroupReferences(row.references_json),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

/**
 * 构造云端会话空间处于休眠态时的标准环境元信息，避免误暴露内网或宿主机路径。
 * @author ding.shichen
 */
export function buildDormantCloudEnvironment(sandboxId?: string | null): EnvironmentInfo {
  return {
    mode: "sandbox",
    hostLabel: "云端沙箱",
    platform: "linux-container",
    workspaceRoots: [],
    activeRoot: "",
    isGitRepo: false,
    vncAvailable: false,
    ...(sandboxId ? { sandboxId } : {})
  };
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
}

/**
 * 云端按会话独立隔离空间台账、生命周期、组织空间限额与跨设备偏好服务。
 * 每个云端会话独占一个隔离容器/数据目录，绝不共享工作区，也不保留隐藏工作区作为额度挂钩。
 * @author ding.shichen
 */
export class CloudSessionSpaceService {
  private spaceUpgradeWaiter?: (spaceId: string) => Promise<void>;
  private spaceTransitionWaiter?: (spaceId: string) => Promise<void>;
  private idleReclaimer?: (
    orgId: string,
    options?: { excludeSessionId?: string; maxToFree?: number }
  ) => Promise<number>;
  private onSpaceStopped?: (sessionId: string) => void | Promise<void>;
  private onSessionDeleted?: (info: {
    orgId: string;
    sessionId: string;
    spaceId: string | null;
    isEphemeral: boolean;
  }) => void | Promise<void>;
  private readonly lastTouchWriteAtMs = new Map<string, number>();
  private cloudOneClickValidationGetter?: () => CloudOneClickMcpValidationOptions | undefined;
  private activeCloudConnectionsResolver?: (
    orgId: string,
    userId: string
  ) => Promise<McpServerConfig[]>;

  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly sandboxManager: ISandboxLifecycleManager,
    private readonly audit: AuditService,
    private readonly encryptionKey?: string
  ) {}

  setSpaceUpgradeWaiter(waiter: (spaceId: string) => Promise<void>): void {
    this.spaceUpgradeWaiter = waiter;
  }

  setSessionDeletedHandler(
    handler: (info: {
      orgId: string;
      sessionId: string;
      spaceId: string | null;
      isEphemeral: boolean;
    }) => void | Promise<void>
  ): void {
    this.onSessionDeleted = handler;
  }

  setSpaceTransitionWaiter(waiter: (spaceId: string) => Promise<void>): void {
    this.spaceTransitionWaiter = waiter;
  }

  setIdleReclaimer(
    reclaimer: (
      orgId: string,
      options?: { excludeSessionId?: string; maxToFree?: number }
    ) => Promise<number>
  ): void {
    this.idleReclaimer = reclaimer;
  }

  setOnSpaceStopped(handler: (sessionId: string) => void | Promise<void>): void {
    this.onSpaceStopped = handler;
  }

  private async waitForSpaceTransition(spaceId: string): Promise<void> {
    await this.spaceUpgradeWaiter?.(spaceId);
    await this.spaceTransitionWaiter?.(spaceId);
  }

  /**
   * 节流刷新会话空间最近业务活跃时间（默认 30 秒内最多落库一次，避免高频交互放大 DB 写入）。
   * @author ding.shichen
   */
  async touchSessionActivity(
    sessionId: string,
    options: { immediate?: boolean; activityAt?: Date } = {}
  ): Promise<void> {
    const cleanId = sessionId.trim();
    if (!cleanId) return;
    const nowMs = Date.now();
    if (!options.immediate) {
      const prevMs = this.lastTouchWriteAtMs.get(cleanId) ?? 0;
      if (nowMs - prevMs < 30_000) {
        return;
      }
    }
    this.lastTouchWriteAtMs.set(cleanId, nowMs);
    const iso = (options.activityAt ?? new Date(nowMs)).toISOString();
    await this.db
      .query(
        `UPDATE cc_cloud_sessions
         SET last_active_at = GREATEST(last_active_at, $1::timestamptz)
         WHERE id = $2`,
        [iso, cleanId]
      )
      .catch(() => {});
  }

  /**
   * 按 spaceId 刷新活跃时间（供沙箱长回合令牌续期等仅携带 workspaceId/spaceId 的内部端点调用）。
   * @author ding.shichen
   */
  async touchSessionActivityBySpaceId(spaceId: string): Promise<void> {
    const cleanSpaceId = spaceId.trim();
    if (!cleanSpaceId) return;
    const nowMs = Date.now();
    const cacheKey = `space:${cleanSpaceId}`;
    const prevMs = this.lastTouchWriteAtMs.get(cacheKey) ?? 0;
    if (nowMs - prevMs < 30_000) {
      return;
    }
    this.lastTouchWriteAtMs.set(cacheKey, nowMs);
    await this.db
      .query(
        `UPDATE cc_cloud_sessions
         SET last_active_at = NOW()
         WHERE space_id = $1 AND space_status = 'running'`,
        [cleanSpaceId]
      )
      .catch(() => {});
  }

  setCloudConnectionProviders(providers: {
    getValidationOptions: () => CloudOneClickMcpValidationOptions | undefined;
    getActiveConnections: (orgId: string, userId: string) => Promise<McpServerConfig[]>;
  }): void {
    this.cloudOneClickValidationGetter = providers.getValidationOptions;
    this.activeCloudConnectionsResolver = providers.getActiveConnections;
  }

  private getValidationOptions(): CloudOneClickMcpValidationOptions | undefined {
    return this.cloudOneClickValidationGetter?.();
  }

  async resolveEffectiveCloudMcpServers(
    orgId: string,
    userId: string,
    rawSettings?: HarnessSettings
  ): Promise<McpServerConfig[]> {
    const active = this.activeCloudConnectionsResolver
      ? await this.activeCloudConnectionsResolver(orgId, userId)
      : [];
    if (active.length === 0) return [];
    const base = rawSettings ?? (await this.getUserCloudSettingsRaw(orgId, userId));
    const validationOpts = this.getValidationOptions();
    const prefById = new Map(
      filterCloudAllowedMcpServers(base.mcpServers, validationOpts).map((srv) => [srv.id, srv])
    );
    return active.map((srv) => {
      const pref = prefById.get(srv.id);
      if (!pref) return srv;
      return {
        ...srv,
        enabled: pref.enabled,
        toolCount: pref.toolCount ?? srv.toolCount,
        ...(pref.resourceCount !== undefined ? { resourceCount: pref.resourceCount } : {}),
        ...(pref.promptCount !== undefined ? { promptCount: pref.promptCount } : {}),
        ...(pref.lastTestedAt ? { lastTestedAt: pref.lastTestedAt } : {}),
        ...(pref.lastTestStatus ? { lastTestStatus: pref.lastTestStatus } : {}),
        ...(pref.lastTestError ? { lastTestError: pref.lastTestError } : {})
      };
    });
  }

  private buildSpaceId(sessionId: string): string {
    const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 96);
    return `csp_${safe}`;
  }

  /**
   * 回收组织内超过保留天数且已非运行中的历史会话空间容器与卷。
   * @author ding.shichen
   */
  async purgeExpiredSpaces(orgId: string): Promise<number> {
    const orgRes = await this.db.query<{ session_space_retention_days: number }>(
      "SELECT session_space_retention_days FROM cc_organizations WHERE id = $1",
      [orgId]
    );
    const retentionDays = Math.max(1, Number(orgRes.rows[0]?.session_space_retention_days ?? 30));
    const cutoffIso = new Date(Date.now() - retentionDays * 86_400_000).toISOString();

    const expiredRes = await this.db.query<CloudSessionRow>(
      `SELECT * FROM cc_cloud_sessions
       WHERE org_id = $1
         AND space_id IS NOT NULL
         AND space_status NOT IN ('purged', 'running')
         AND last_active_at < $2::timestamptz`,
      [orgId, cutoffIso]
    );

    let purgedCount = 0;
    for (const row of expiredRes.rows) {
      if (row.space_id && !row.space_id.startsWith("rtn_")) {
        await this.sandboxManager.removeSandbox?.(row.space_id, true).catch(() => false);
        if (!this.sandboxManager.removeSandbox) {
          await this.sandboxManager.stopSandbox(row.space_id).catch(() => false);
        }
      }
      await this.db.query(
        `UPDATE cc_cloud_sessions
         SET space_status = 'purged', sandbox_id = NULL, updated_at = NOW()
         WHERE id = $1`,
        [row.id]
      );
      await this.audit
        .record({
          orgId,
          actorUserId: row.owner_user_id,
          action: "session_space.purge_expired",
          targetType: "session_space",
          targetId: row.id,
          result: "success",
          detail: { spaceId: row.space_id, retentionDays }
        })
        .catch(() => {});
      purgedCount += 1;
    }
    return purgedCount;
  }

  async markSessionRunning(sessionId: string): Promise<void> {
    await this.db.query(
      `UPDATE cc_cloud_sessions
       SET session_status = 'running',
           last_active_at = NOW(),
           updated_at = NOW()
       WHERE id = $1`,
      [sessionId]
    );
  }

  /**
   * 记录普通云端会话的用户最后一次发送消息时间（仅对 `kind = 'direct'` 生效，不影响 IM 会话口径）。
   * @author ding.shichen
   */
  async recordUserMessageSent(sessionId: string, sentAt?: string): Promise<void> {
    const parsed = sentAt ? new Date(sentAt) : new Date();
    const iso = Number.isFinite(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString();
    await this.db.query(
      `UPDATE cc_cloud_sessions
       SET last_user_message_at = GREATEST(COALESCE(last_user_message_at, $2::TIMESTAMPTZ), $2::TIMESTAMPTZ),
           updated_at = NOW()
       WHERE id = $1 AND COALESCE(kind, 'direct') = 'direct'`,
      [sessionId, iso]
    );
  }

  async listUserSessions(orgId: string, userId: string): Promise<SessionSummary[]> {
    const res = await this.db.query<CloudSessionRow>(
      `SELECT * FROM cc_cloud_sessions
       WHERE org_id = $1
         AND owner_user_id = $2
         AND is_ephemeral = FALSE
         AND space_status <> 'purged'
         AND COALESCE(kind, 'direct') = 'direct'
       ORDER BY COALESCE(last_user_message_at, created_at) DESC, created_at DESC`,
      [orgId, userId]
    );
    const items = await Promise.all(
      res.rows.map(async (row) => {
        const base = mapRowToSessionSummary(row);
        if (row.space_status !== "running") {
          return base;
        }
        try {
          const endpoint = await this.getRunningSessionSpaceEndpoint(row.id);
          if (!endpoint) return base;
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (endpoint.internalToken) {
            headers["x-harness-internal-token"] = endpoint.internalToken;
          }
          const rpcRes = await fetch(`${endpoint.serverUrl}/rpc`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: `list_${row.id}`,
              method: "session.list",
              params: {}
            }),
            signal: AbortSignal.timeout(2000)
          });
          if (!rpcRes.ok) return base;
          const payload = (await rpcRes.json()) as { result?: SessionSummary[] };
          const live = Array.isArray(payload.result)
            ? payload.result.find((s) => s.id === row.id)
            : undefined;
          if (!live) return base;
          const mergedLastUserMessageAt = live.lastUserMessageAt ?? base.lastUserMessageAt;
          return {
            ...base,
            ...live,
            workspaceRoot: "",
            ...(row.group_id ? { groupId: row.group_id } : {}),
            ...(mergedLastUserMessageAt ? { lastUserMessageAt: mergedLastUserMessageAt } : {})
          };
        } catch {
          return base;
        }
      })
    );
    items.sort((a, b) => resolveSessionSortTimestamp(b) - resolveSessionSortTimestamp(a));
    return items;
  }

  async searchUserSessions(
    orgId: string,
    userId: string,
    params: SessionSearchParams
  ): Promise<SessionSearchResponse> {
    const query = params.query?.trim() ?? "";
    const queryLower = query.toLowerCase();
    const sessions = await this.listUserSessions(orgId, userId);
    const itemsById = new Map<string, SessionSearchResponse["items"][number]>();

    // 先并发检索当前运行中会话空间的全文索引（消息、工具、产物），不额外唤醒已停止空间
    await Promise.all(
      sessions.map(async (s) => {
        if (!params.includeArchived && s.isArchived) return;
        if (params.groupId && s.groupId !== params.groupId) return;
        try {
          const endpoint = await this.getRunningSessionSpaceEndpoint(s.id);
          if (!endpoint) return;
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (endpoint.internalToken) {
            headers["x-harness-internal-token"] = endpoint.internalToken;
          }
          const res = await fetch(`${endpoint.serverUrl}/rpc`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: `srch_${s.id}`,
              method: "session.search",
              params
            }),
            signal: AbortSignal.timeout(2500)
          });
          if (!res.ok) return;
          const rpc = (await res.json()) as { result?: SessionSearchResponse; error?: unknown };
          for (const hit of rpc.result?.items ?? []) {
            if (hit.sessionId === s.id) {
              itemsById.set(s.id, {
                ...hit,
                ...(s.groupId ? { groupId: s.groupId } : {})
              });
            }
          }
        } catch {
          // 忽略单个运行中空间超时
        }
      })
    );

    // 对未命中全文索引（或已休眠）的会话补充标题匹配
    for (const s of sessions) {
      if (itemsById.has(s.id)) continue;
      if (!params.includeArchived && s.isArchived) continue;
      if (params.groupId && s.groupId !== params.groupId) continue;
      const titleLower = s.title.toLowerCase();
      if (queryLower && !titleLower.includes(queryLower)) continue;
      const idx = queryLower ? titleLower.indexOf(queryLower) : 0;
      const rangeEnd = queryLower ? Math.max(idx + queryLower.length, 1) : Math.max(s.title.length, 1);
      itemsById.set(s.id, {
        sessionId: s.id,
        sessionTitle: s.title,
        sessionStatus: s.status,
        isPinned: s.isPinned,
        isArchived: s.isArchived,
        ...(s.groupId ? { groupId: s.groupId } : {}),
        createdAt: s.createdAt,
        ...(s.lastUserMessageAt ? { lastUserMessageAt: s.lastUserMessageAt } : {}),
        updatedAt: s.updatedAt,
        hitKind: "title",
        snippet: s.title,
        matchRanges: s.title.length > 0 ? [[Math.max(0, idx), Math.min(s.title.length, rangeEnd)]] : [],
        matchedAt: s.updatedAt,
        matchCount: 1
      });
    }

    const items = Array.from(itemsById.values()).sort(
      (a, b) => resolveConversationSortTimestamp(b) - resolveConversationSortTimestamp(a)
    );
    const limit = Math.max(1, Math.min(params.limit ?? 20, 50));
    const offset = Math.max(0, params.offset ?? 0);
    const sliced = items.slice(offset, offset + limit);
    return {
      query: params.query ?? "",
      items: sliced,
      total: items.length,
      limit,
      offset,
      hasMore: offset + sliced.length < items.length
    };
  }

  private buildOrgSessionSpacesWhere(
    orgId: string,
    filters?: { query?: string; spaceStatus?: string }
  ): { whereSql: string; params: unknown[] } {
    const clauses = [
      "s.org_id = $1",
      "s.space_id IS NOT NULL",
      "s.space_status <> 'purged'"
    ];
    const params: unknown[] = [orgId];

    if (filters?.spaceStatus?.trim()) {
      params.push(filters.spaceStatus.trim());
      clauses.push(`s.space_status = $${params.length}`);
    }
    if (filters?.query?.trim()) {
      params.push(`%${escapeSqlLikePattern(filters.query.trim())}%`);
      const p = `$${params.length}`;
      clauses.push(
        `(s.title ILIKE ${p} ESCAPE '\\' OR s.id ILIKE ${p} ESCAPE '\\' OR COALESCE(u.display_name, '') ILIKE ${p} ESCAPE '\\' OR COALESCE(u.email, '') ILIKE ${p} ESCAPE '\\' OR s.owner_user_id ILIKE ${p} ESCAPE '\\')`
      );
    }

    return {
      whereSql: `WHERE ${clauses.join(" AND ")}`,
      params
    };
  }

  async listOrgSessionSpaces(
    orgId: string,
    filters?: { query?: string; spaceStatus?: string }
  ): Promise<CloudSessionSpaceSummary[]> {
    const { whereSql, params } = this.buildOrgSessionSpacesWhere(orgId, filters);
    const res = await this.db.query<CloudSessionRow>(
      `SELECT s.*, u.email AS owner_email, u.display_name AS owner_display_name
       FROM cc_cloud_sessions s
       JOIN cc_users u ON u.id = s.owner_user_id
       ${whereSql}
       ORDER BY COALESCE(s.last_active_at, s.created_at) DESC, s.id DESC`,
      params
    );
    return res.rows.map(mapRowToSpaceSummary);
  }

  /**
   * 服务端分页查询组织内保留的会话空间列表，默认按最近活跃时间倒序排列。
   * @author ding.shichen
   */
  async listOrgSessionSpacesPage(
    orgId: string,
    query: {
      query?: string;
      spaceStatus?: string;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<{ items: CloudSessionSpaceSummary[]; total: number }> {
    const { whereSql, params } = this.buildOrgSessionSpacesWhere(orgId, {
      query: query.query,
      spaceStatus: query.spaceStatus
    });
    const countRes = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM cc_cloud_sessions s
       JOIN cc_users u ON u.id = s.owner_user_id
       ${whereSql}`,
      params
    );
    const { limit, offset } = parsePaginationParams(
      { limit: query.limit, offset: query.offset },
      { limit: 20, maxLimit: 200 }
    );
    const dataParams = [...params, limit, offset];
    const rowsRes = await this.db.query<CloudSessionRow>(
      `SELECT s.*, u.email AS owner_email, u.display_name AS owner_display_name
       FROM cc_cloud_sessions s
       JOIN cc_users u ON u.id = s.owner_user_id
       ${whereSql}
       ORDER BY COALESCE(s.last_active_at, s.created_at) DESC, s.id DESC
       LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
      dataParams
    );
    return {
      items: rowsRes.rows.map(mapRowToSpaceSummary),
      total: Number(countRes.rows[0]?.cnt ?? 0)
    };
  }

  async getSessionRowOrThrow(sessionId: string): Promise<CloudSessionRow> {
    const cleanId = assertValidCloudSessionId(sessionId);
    const res = await this.db.query<CloudSessionRow>(
      `SELECT s.*, u.email AS owner_email, u.display_name AS owner_display_name
       FROM cc_cloud_sessions s
       JOIN cc_users u ON u.id = s.owner_user_id
       WHERE s.id = $1`,
      [cleanId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new HttpError(404, "SESSION_NOT_FOUND", `未找到目标会话：${cleanId}`);
    }
    return row;
  }

  async assertSessionAccess(
    sessionId: string,
    actor: { userId: string; orgId: string; allowAdminInOrg?: boolean; isAdmin?: boolean }
  ): Promise<CloudSessionSpaceSummary> {
    const row = await this.getSessionRowOrThrow(sessionId);
    if (row.org_id !== actor.orgId) {
      throw new HttpError(403, "SESSION_ACCESS_DENIED", "会话不存在或当前账号无权访问。");
    }
    const isOwner = row.owner_user_id === actor.userId;
    const adminAllowed = Boolean(actor.allowAdminInOrg && actor.isAdmin);
    if (!isOwner && !adminAllowed) {
      if (row.kind === "group" || row.kind === "bot_dm" || row.kind === "user_dm") {
        const partRes = await this.db.query<{ participant_id: string }>(
          `SELECT participant_id FROM cc_session_participants
           WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2`,
          [row.id, actor.userId]
        );
        if (partRes.rows[0]) {
          return mapRowToSpaceSummary(row);
        }
      }
      throw new HttpError(403, "SESSION_ACCESS_DENIED", "会话不存在或当前账号无权访问。");
    }
    return mapRowToSpaceSummary(row);
  }

  async createCloudSession(
    orgId: string,
    owner: { userId: string; email: string; sourceIp?: string },
    input: {
      title?: string;
      permissionMode?: PermissionMode;
      modelId?: string;
      reasoningEffort?: ReasoningEffort;
      groupId?: string;
      isEphemeral?: boolean;
    } = {},
    runtimeContextHeader?: string
  ): Promise<SessionSummary> {
    await this.purgeExpiredSpaces(orgId);

    const isEphemeral = Boolean(input.isEphemeral);
    if (!isEphemeral && input.groupId) {
      const grpRes = await this.db.query(
        "SELECT id FROM cc_cloud_session_groups WHERE id = $1 AND org_id = $2 AND owner_user_id = $3",
        [input.groupId, orgId, owner.userId]
      );
      if (!grpRes.rows[0]) {
        throw new HttpError(404, "GROUP_NOT_FOUND", "指定的会话分组不存在。");
      }
    }

    const sessionId = newId("sess");
    const spaceId = this.buildSpaceId(sessionId);
    const internalToken = randomTokenHex(32);
    const encryptedToken = encryptSecret(internalToken, this.encryptionKey);
    const title = input.title?.trim() || (isEphemeral ? "临时对话" : "新对话");
    const permissionMode = normalizePermissionMode(input.permissionMode ?? "auto");

    const reserveSessionRow = async (allowReclaimRetry: boolean): Promise<void> => {
      try {
        await this.db.transaction(async (tx) => {
          const orgRes = await tx.query<{
            max_retained_session_spaces: number;
            max_running_session_spaces: number;
            sandbox_image: string;
            default_permission_mode: PermissionMode;
            allowed_permission_modes: unknown;
          }>(
            `SELECT max_retained_session_spaces, max_running_session_spaces, sandbox_image, default_permission_mode, allowed_permission_modes
             FROM cc_organizations WHERE id = $1`,
            [orgId]
          );
          const org = orgRes.rows[0];
          if (!org) throw new HttpError(404, "ORG_NOT_FOUND", "组织不存在。");

          const orgAllowedModes = Array.isArray(org.allowed_permission_modes)
            ? normalizeAllowedPermissionModes(org.allowed_permission_modes)
            : [];
          const requestedMode =
            input.permissionMode !== undefined ? normalizePermissionMode(input.permissionMode) : undefined;
          if (requestedMode && orgAllowedModes.length > 0 && !orgAllowedModes.includes(requestedMode)) {
            throw new HttpError(
              403,
              "PERMISSION_MODE_FORBIDDEN",
              `组织安全策略禁止使用「${getPermissionModeLabel(requestedMode)}」权限模式。`
            );
          }

          const retainedRes = await tx.query<{ cnt: string | number }>(
            `SELECT COUNT(*)::int AS cnt FROM cc_cloud_sessions
             WHERE org_id = $1 AND space_id IS NOT NULL AND space_status <> 'purged'`,
            [orgId]
          );
          const retainedLimit = Number(org.max_retained_session_spaces);
          if (Number(retainedRes.rows[0]?.cnt ?? 0) >= retainedLimit) {
            throw new HttpError(
              403,
              "SESSION_SPACE_RETENTION_LIMIT",
              `已达到组织可保留的会话空间数量上限（${retainedLimit}），请删除旧会话或联系管理员调整。`
            );
          }

          const runningRes = await tx.query<{ cnt: string | number }>(
            `SELECT COUNT(*)::int AS cnt FROM cc_cloud_sessions
             WHERE org_id = $1 AND space_id IS NOT NULL AND space_status = 'running'`,
            [orgId]
          );
          const runningLimit = Number(org.max_running_session_spaces);
          if (Number(runningRes.rows[0]?.cnt ?? 0) >= runningLimit) {
            throw new HttpError(
              429,
              "RUNNING_SESSION_SPACE_LIMIT",
              `已达到组织同时运行的会话空间上限（${runningLimit}），请稍后再试或停止其他活跃会话。`
            );
          }

          await tx.query(
            `INSERT INTO cc_cloud_sessions (
               id, org_id, owner_user_id, title, session_status, permission_mode,
               model_id, reasoning_effort, group_id, is_ephemeral,
               space_id, space_status, sandbox_image, internal_token_encrypted
             ) VALUES ($1,$2,$3,$4,'idle',$5,$6,$7,$8,$9,$10,'stopped',$11,$12)`,
            [
              sessionId,
              orgId,
              owner.userId,
              title,
              normalizePermissionMode(input.permissionMode ?? org.default_permission_mode ?? permissionMode),
              input.modelId ?? null,
              input.reasoningEffort ?? null,
              !isEphemeral && input.groupId ? input.groupId : null,
              isEphemeral,
              spaceId,
              org.sandbox_image,
              encryptedToken
            ]
          );
        });
      } catch (err) {
        if (
          allowReclaimRetry &&
          err instanceof HttpError &&
          err.code === "RUNNING_SESSION_SPACE_LIMIT" &&
          this.idleReclaimer
        ) {
          const freed = await this.idleReclaimer(orgId, { maxToFree: 1 }).catch(() => 0);
          if (freed > 0) {
            await reserveSessionRow(false);
            return;
          }
        }
        throw err;
      }
    };
    await reserveSessionRow(true);

    try {
      const endpoint = await this.ensureSessionSpaceRunning(sessionId);
      const userSettings = await this.getUserCloudSettingsRaw(orgId, owner.userId);
      const effectiveMcpServers = await this.resolveEffectiveCloudMcpServers(
        orgId,
        owner.userId,
        userSettings
      );
      await this.syncSettingsToSpace(
        endpoint,
        { ...userSettings, mcpServers: effectiveMcpServers },
        runtimeContextHeader
      ).catch(() => {});

      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (endpoint.internalToken) {
        headers["x-harness-internal-token"] = endpoint.internalToken;
      }
      if (runtimeContextHeader) {
        headers["x-harness-runtime-context"] = runtimeContextHeader;
      }

      const upstream = await fetch(`${endpoint.serverUrl}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `create_${sessionId}`,
          method: "session.create",
          params: {
            id: sessionId,
            title,
            ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
            ...(input.modelId ? { modelId: input.modelId } : {}),
            ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
            ...(input.isEphemeral ? { isEphemeral: true } : {})
          }
        })
      });
      if (!upstream.ok) {
        throw new Error(`会话空间初始化失败（HTTP ${upstream.status}）`);
      }
      const rpc = (await upstream.json()) as JsonRpcResponse;
      if (rpc.error || !rpc.result) {
        throw new Error(rpc.error?.message || "会话空间初始化失败。");
      }
      const summary = rpc.result as SessionSummary;
      await this.syncSessionSummaryFromSandbox(sessionId, summary);

      if (!isEphemeral) {
        await this.recordLastActiveSessionId(orgId, owner.userId, sessionId).catch(() => {});
      } else {
        await this.audit
          .record({
            orgId,
            actorUserId: owner.userId,
            actorEmail: owner.email,
            action: "session.ephemeral.create",
            targetType: "session",
            targetId: sessionId,
            sourceIp: owner.sourceIp,
            result: "success",
            detail: { spaceId, ephemeral: true }
          })
          .catch(() => {});
      }

      return {
        ...summary,
        workspaceRoot: "",
        ...(input.groupId && !isEphemeral ? { groupId: input.groupId } : {})
      };
    } catch (err) {
      await this.sandboxManager.removeSandbox?.(spaceId, true).catch(() => {});
      await this.db.query("DELETE FROM cc_cloud_sessions WHERE id = $1", [sessionId]).catch(() => {});
      throw err;
    }
  }

  async ensureSessionSpaceRunning(sessionId: string): Promise<SandboxEndpointInfo> {
    const row = await this.getSessionRowOrThrow(sessionId);
    if (row.space_status === "purged") {
      throw new HttpError(410, "SESSION_SPACE_PURGED", "该会话空间已超过保留期并被清理。");
    }
    if (!row.space_id || !row.internal_token_encrypted) {
      throw new HttpError(400, "CHAT_SESSION_NO_DEDICATED_SPACE", "该会话不绑定独立沙箱空间。");
    }
    await this.waitForSpaceTransition(row.space_id);
    const existing = await this.sandboxManager.getSandbox(row.space_id);
    const internalToken = decryptSecret(row.internal_token_encrypted, this.encryptionKey);

    if (!existing || existing.status !== "running") {
      const orgRes = await this.db.query<{
        max_running_session_spaces: number;
        sandbox_image: string;
      }>(
        "SELECT max_running_session_spaces, sandbox_image FROM cc_organizations WHERE id = $1",
        [row.org_id]
      );
      const org = orgRes.rows[0];
      const countRunningSpaces = async (): Promise<number> => {
        const runningRes = await this.db.query<{ cnt: string | number }>(
          `SELECT COUNT(*)::int AS cnt FROM cc_cloud_sessions
           WHERE org_id = $1 AND space_id IS NOT NULL AND space_status = 'running' AND id <> $2`,
          [row.org_id, sessionId]
        );
        return Number(runningRes.rows[0]?.cnt ?? 0);
      };
      const limit = Number(org?.max_running_session_spaces ?? 20);
      let runningCount = await countRunningSpaces();
      if (org && runningCount >= limit && this.idleReclaimer) {
        const freed = await this.idleReclaimer(row.org_id, {
          excludeSessionId: sessionId,
          maxToFree: runningCount - limit + 1
        }).catch(() => 0);
        if (freed > 0) {
          runningCount = await countRunningSpaces();
        }
      }
      if (org && runningCount >= limit) {
        throw new HttpError(
          429,
          "RUNNING_SESSION_SPACE_LIMIT",
          `已达到组织同时运行的会话空间上限（${limit}），请稍后再试或停止其他活跃会话。`
        );
      }
    }

    try {
      const endpoint = await this.sandboxManager.ensureSandbox(row.owner_user_id, row.space_id, {
        image: row.sandbox_image || undefined,
        internalToken
      });
      await this.db.query(
        `UPDATE cc_cloud_sessions
         SET sandbox_id = $1,
             space_status = 'running',
             sandbox_image = COALESCE($2, sandbox_image),
             sandbox_image_id = COALESCE($3, sandbox_image_id),
             upgrade_state = CASE WHEN $3::text IS NOT NULL THEN 'current' ELSE upgrade_state END,
             upgrade_error = NULL,
             last_active_at = NOW(),
             last_error = NULL,
             updated_at = NOW()
         WHERE id = $4`,
        [endpoint.sandboxId, endpoint.image ?? null, endpoint.imageId ?? null, sessionId]
      );
      return {
        ...endpoint,
        internalToken: endpoint.internalToken || internalToken
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.db.query(
        "UPDATE cc_cloud_sessions SET space_status = 'error', last_error = $1, updated_at = NOW() WHERE id = $2",
        [msg, sessionId]
      );
      throw err;
    }
  }

  async getRunningSessionSpaceEndpoint(
    sessionId: string,
    expectedOwner?: { orgId: string; userId: string }
  ): Promise<SandboxEndpointInfo | null> {
    let row: CloudSessionRow;
    if (expectedOwner) {
      const ownedRes = await this.db.query<CloudSessionRow>(
        `SELECT * FROM cc_cloud_sessions
         WHERE id = $1 AND org_id = $2 AND owner_user_id = $3
         LIMIT 1`,
        [sessionId, expectedOwner.orgId, expectedOwner.userId]
      );
      const owned = ownedRes.rows[0];
      if (!owned) return null;
      row = owned;
    } else {
      row = await this.getSessionRowOrThrow(sessionId);
    }
    if (row.space_status !== "running" || !row.space_id || !row.internal_token_encrypted) return null;
    const existing = await this.sandboxManager.getSandbox(row.space_id);
    if (!existing || existing.status !== "running") return null;
    const internalToken = decryptSecret(row.internal_token_encrypted, this.encryptionKey);
    return {
      ...existing,
      internalToken: existing.internalToken || internalToken
    };
  }

  async stopSessionSpace(
    sessionId: string,
    actor?: { userId: string; email: string; orgId: string; sourceIp?: string }
  ): Promise<boolean> {
    const row = await this.getSessionRowOrThrow(sessionId);
    if (!row.is_ephemeral && row.space_id && row.space_status === "running") {
      const runningEndpoint = await this.getRunningSessionSpaceEndpoint(sessionId).catch(() => null);
      if (runningEndpoint) {
        await this.captureSessionDetailSnapshotFromEndpoint(sessionId, runningEndpoint, undefined, {
          preserveLastActiveAt: true
        }).catch(() => false);
      }
    }
    await this.onSpaceStopped?.(sessionId);
    const stopped = row.space_id ? await this.sandboxManager.stopSandbox(row.space_id) : false;
    await this.db.query(
      "UPDATE cc_cloud_sessions SET space_status = 'stopped', updated_at = NOW() WHERE id = $1 AND space_status <> 'purged'",
      [sessionId]
    );
    if (actor) {
      await this.audit.record({
        orgId: actor.orgId,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        action: "session_space.stop",
        targetType: "session_space",
        targetId: sessionId,
        sourceIp: actor.sourceIp,
        result: "success",
        detail: { spaceId: row.space_id }
      });
    }
    return stopped;
  }

  async restartSessionSpace(
    sessionId: string,
    actor: { userId: string; email: string; orgId: string; sourceIp?: string }
  ): Promise<SandboxEndpointInfo> {
    const row = await this.getSessionRowOrThrow(sessionId);
    let endpoint: SandboxEndpointInfo;
    if (row.space_id && row.internal_token_encrypted && this.sandboxManager.recreateSandbox) {
      await this.waitForSpaceTransition(row.space_id);
      const internalToken = decryptSecret(row.internal_token_encrypted, this.encryptionKey);
      endpoint = await this.sandboxManager.recreateSandbox(row.owner_user_id, row.space_id, {
        image: row.sandbox_image || undefined,
        internalToken
      });
      await this.db.query(
        `UPDATE cc_cloud_sessions
         SET sandbox_id = $1,
             space_status = 'running',
             sandbox_image = COALESCE($2, sandbox_image),
             sandbox_image_id = COALESCE($3, sandbox_image_id),
             upgrade_state = 'current',
             upgrade_requested_at = NULL,
             upgrade_error = NULL,
             last_active_at = NOW(),
             last_error = NULL,
             updated_at = NOW()
         WHERE id = $4`,
        [endpoint.sandboxId, endpoint.image ?? null, endpoint.imageId ?? null, sessionId]
      );
    } else {
      await this.stopSessionSpace(sessionId);
      endpoint = await this.ensureSessionSpaceRunning(sessionId);
    }
    await this.audit.record({
      orgId: actor.orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "session_space.restart",
      targetType: "session_space",
      targetId: sessionId,
      sourceIp: actor.sourceIp,
      result: "success"
    });
    return endpoint;
  }

  async stopAllUserSpaces(userId: string, orgId?: string): Promise<void> {
    const res = orgId
      ? await this.db.query<{ id: string }>(
          "SELECT id FROM cc_cloud_sessions WHERE owner_user_id = $1 AND org_id = $2 AND space_status = 'running'",
          [userId, orgId]
        )
      : await this.db.query<{ id: string }>(
          "SELECT id FROM cc_cloud_sessions WHERE owner_user_id = $1 AND space_status = 'running'",
          [userId]
        );
    for (const row of res.rows) {
      await this.stopSessionSpace(row.id).catch(() => {});
    }
  }

  async deleteCloudSession(
    sessionId: string,
    actor: { userId: string; email: string; orgId: string; isAdmin?: boolean; sourceIp?: string }
  ): Promise<{ deleted: boolean; wasEphemeral?: boolean }> {
    const row = await this.getSessionRowOrThrow(sessionId);
    await this.assertSessionAccess(sessionId, {
      userId: actor.userId,
      orgId: actor.orgId,
      allowAdminInOrg: true,
      isAdmin: actor.isAdmin
    });

    if (row.space_id) {
      if (row.space_id.startsWith("rtn_")) {
        const running = await this.sandboxManager.getSandbox(row.space_id).catch(() => null);
        if (running && running.status === "running") {
          const internalToken = row.internal_token_encrypted
            ? decryptSecret(row.internal_token_encrypted, this.encryptionKey)
            : "";
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          const token = running.internalToken || internalToken;
          if (token) {
            headers["x-harness-internal-token"] = token;
          }
          await fetch(`${running.serverUrl}/rpc`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: `del_rtn_sess_${Date.now()}`,
              method: "session.delete",
              params: { sessionId }
            })
          }).catch(() => {});
        }
      } else {
        await this.sandboxManager.removeSandbox?.(row.space_id, true).catch(() => {});
        if (!this.sandboxManager.removeSandbox) {
          await this.sandboxManager.stopSandbox(row.space_id).catch(() => {});
        }
      }
    }

    await this.db.query("DELETE FROM cc_cloud_sessions WHERE id = $1", [sessionId]);
    await this.onSessionDeleted?.({
      orgId: row.org_id,
      sessionId,
      spaceId: row.space_id,
      isEphemeral: Boolean(row.is_ephemeral)
    });
    await this.clearLastActiveSessionIdIfMatches(row.org_id, row.owner_user_id, sessionId).catch(
      () => {}
    );

    await this.audit.record({
      orgId: actor.orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: row.is_ephemeral ? "session.ephemeral.cleanup" : "session_space.delete",
      targetType: row.is_ephemeral ? "session" : "session_space",
      targetId: sessionId,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: { spaceId: row.space_id, ephemeral: Boolean(row.is_ephemeral) }
    });

    return { deleted: true, wasEphemeral: Boolean(row.is_ephemeral) };
  }

  async updateCloudSessionMetadata(
    sessionId: string,
    patch: {
      title?: string;
      isUnread?: boolean;
      isPinned?: boolean;
      isArchived?: boolean;
      groupId?: string | null;
    },
    actor: { userId: string; orgId: string }
  ): Promise<SessionSummary> {
    const row = await this.getSessionRowOrThrow(sessionId);
    await this.assertSessionAccess(sessionId, actor);
    if (
      patch.groupId !== undefined &&
      patch.groupId !== null &&
      (row.kind === "bot_dm" || row.kind === "user_dm" || row.kind === "group")
    ) {
      throw new HttpError(
        400,
        "INVALID_SESSION_GROUP_TARGET",
        "即时通讯会话不支持加入会话分组。"
      );
    }
    if (patch.groupId) {
      const grp = await this.db.query(
        "SELECT id FROM cc_cloud_session_groups WHERE id = $1 AND org_id = $2 AND owner_user_id = $3",
        [patch.groupId, actor.orgId, actor.userId]
      );
      if (!grp.rows[0]) {
        throw new HttpError(404, "GROUP_NOT_FOUND", "指定的会话分组不存在。");
      }
    }

    const sets: string[] = ["updated_at = NOW()"];
    const params: unknown[] = [];
    if (patch.title !== undefined) {
      params.push(patch.title.trim() || "新对话");
      sets.push(`title = $${params.length}`);
    }
    if (patch.isUnread !== undefined) {
      params.push(patch.isUnread);
      sets.push(`is_unread = $${params.length}`);
    }
    if (patch.isPinned !== undefined) {
      params.push(patch.isPinned);
      sets.push(`is_pinned = $${params.length}`);
    }
    if (patch.isArchived !== undefined) {
      params.push(patch.isArchived);
      sets.push(`is_archived = $${params.length}`);
    }
    if (patch.groupId !== undefined) {
      params.push(patch.groupId);
      sets.push(`group_id = $${params.length}`);
    }
    params.push(sessionId);
    const res = await this.db.query<CloudSessionRow>(
      `UPDATE cc_cloud_sessions SET ${sets.join(", ")} WHERE id = $${params.length} RETURNING *`,
      params
    );
    return mapRowToSessionSummary(res.rows[0]!);
  }

  async registerRoutineSession(input: {
    sessionId: string;
    orgId: string;
    ownerUserId: string;
    spaceId: string;
    sandboxId: string;
    internalToken?: string;
    title?: string;
  }): Promise<void> {
    const encryptedToken = encryptSecret(
      input.internalToken?.trim() || randomTokenHex(32),
      this.encryptionKey
    );
    await this.db.query(
      `INSERT INTO cc_cloud_sessions (
         id, org_id, owner_user_id, title, session_status, permission_mode,
         is_ephemeral, space_id, space_status, sandbox_id, internal_token_encrypted
       ) VALUES ($1,$2,$3,$4,'running','auto',FALSE,$5,'running',$6,$7)
       ON CONFLICT (id) DO UPDATE SET
         space_status = 'running',
         sandbox_id = EXCLUDED.sandbox_id,
         last_active_at = NOW(),
         updated_at = NOW()`,
      [
        input.sessionId,
        input.orgId,
        input.ownerUserId,
        input.title?.trim() || "例行任务会话",
        input.spaceId,
        input.sandboxId,
        encryptedToken
      ]
    );
  }

  async syncSessionSummaryFromSandbox(
    sessionId: string,
    summary: SessionSummary,
    options?: { preserveLastActiveAt?: boolean }
  ): Promise<void> {
    if (options?.preserveLastActiveAt) {
      await this.db.query(
        `UPDATE cc_cloud_sessions
         SET title = COALESCE(NULLIF($1, ''), title),
             session_status = $2,
             permission_mode = COALESCE($3, permission_mode),
             model_id = COALESCE($4, model_id),
             reasoning_effort = COALESCE($5, reasoning_effort),
             is_unread = COALESCE($6, is_unread),
             is_pinned = COALESCE($7, is_pinned),
             is_archived = COALESCE($8, is_archived),
             last_user_message_at = COALESCE($9::TIMESTAMPTZ, last_user_message_at),
             updated_at = NOW()
         WHERE id = $10`,
        [
          summary.title ?? "",
          summary.status ?? "idle",
          summary.permissionMode ?? null,
          summary.modelId ?? null,
          summary.reasoningEffort ?? null,
          summary.isUnread ?? null,
          summary.isPinned ?? null,
          summary.isArchived ?? null,
          summary.lastUserMessageAt ?? null,
          sessionId
        ]
      );
      return;
    }
    await this.db.query(
      `UPDATE cc_cloud_sessions
       SET title = COALESCE(NULLIF($1, ''), title),
           session_status = $2,
           permission_mode = COALESCE($3, permission_mode),
           model_id = COALESCE($4, model_id),
           reasoning_effort = COALESCE($5, reasoning_effort),
           is_unread = COALESCE($6, is_unread),
           is_pinned = COALESCE($7, is_pinned),
           is_archived = COALESCE($8, is_archived),
           last_user_message_at = COALESCE($9::TIMESTAMPTZ, last_user_message_at),
           last_active_at = NOW(),
           updated_at = NOW()
       WHERE id = $10`,
      [
        summary.title ?? "",
        summary.status ?? "idle",
        summary.permissionMode ?? null,
        summary.modelId ?? null,
        summary.reasoningEffort ?? null,
        summary.isUnread ?? null,
        summary.isPinned ?? null,
        summary.isArchived ?? null,
        summary.lastUserMessageAt ?? null,
        sessionId
      ]
    );
  }

  /**
   * 持久化云端普通会话的完整详情离线快照，供沙箱休眠后免唤醒只读浏览与离线导出。
   * @author ding.shichen
   */
  async saveSessionDetailSnapshot(sessionId: string, detail: SessionDetail): Promise<void> {
    const cleanId = assertValidCloudSessionId(sessionId);
    const res = await this.db.query<{
      org_id: string;
      is_ephemeral: boolean;
      kind?: string | null;
      space_status: CloudSessionSpaceStatus;
    }>(
      "SELECT org_id, is_ephemeral, kind, space_status FROM cc_cloud_sessions WHERE id = $1",
      [cleanId]
    );
    const row = res.rows[0];
    if (
      !row ||
      row.is_ephemeral ||
      row.space_status === "purged" ||
      (row.kind && row.kind !== "direct")
    ) {
      return;
    }

    const events = Array.isArray(detail.events) ? detail.events : [];
    const maxEventSeq = events.reduce((max, item) => (item.seq > max ? item.seq : max), 0);
    const lastSeq = Math.max(
      typeof detail.session?.lastSeq === "number" ? detail.session.lastSeq : 0,
      maxEventSeq
    );

    const { spaceStatus: _ignoredSpaceStatus, snapshotUnavailable: _ignoredUnavailable, ...rest } =
      detail;
    const sanitizedDetail: SessionDetail = {
      ...rest,
      session: {
        ...detail.session,
        workspaceRoot: "",
        lastSeq
      },
      events,
      todos: Array.isArray(detail.todos) ? detail.todos : [],
      diffs: Array.isArray(detail.diffs) ? detail.diffs : [],
      artifacts: Array.isArray(detail.artifacts) ? detail.artifacts : [],
      ...(Array.isArray(detail.checkpoints) ? { checkpoints: detail.checkpoints } : {})
    };

    await this.db.query(
      `INSERT INTO cc_cloud_session_snapshots (session_id, org_id, last_seq, detail_json, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, NOW())
       ON CONFLICT (session_id) DO UPDATE SET
         last_seq = EXCLUDED.last_seq,
         detail_json = EXCLUDED.detail_json,
         updated_at = NOW()`,
      [cleanId, row.org_id, lastSeq, JSON.stringify(sanitizedDetail)]
    );
  }

  /**
   * 从正在运行的沙箱端点采集完整会话详情并落盘到离线快照表（失败不抛出，避免阻塞主流程或停机）。
   * @author ding.shichen
   */
  async captureSessionDetailSnapshotFromEndpoint(
    sessionId: string,
    endpoint: Pick<SandboxEndpointInfo, "serverUrl" | "internalToken">,
    fallbackToken?: string,
    options?: { preserveLastActiveAt?: boolean }
  ): Promise<boolean> {
    const cleanId = assertValidCloudSessionId(sessionId);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = endpoint.internalToken || fallbackToken;
    if (token) {
      headers["x-harness-internal-token"] = token;
    }
    try {
      const rpcRes = await fetch(`${endpoint.serverUrl}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `snap_${cleanId}_${Date.now()}`,
          method: "session.get",
          params: { sessionId: cleanId, afterSeq: 0 }
        }),
        signal: AbortSignal.timeout(4000)
      });
      if (!rpcRes.ok) return false;
      const rpc = (await rpcRes.json()) as { result?: SessionDetail; error?: unknown };
      const detail = rpc.result;
      if (!detail || !detail.session || rpc.error) return false;
      await this.syncSessionSummaryFromSandbox(cleanId, detail.session, {
        preserveLastActiveAt: options?.preserveLastActiveAt
      }).catch(() => {});
      await this.saveSessionDetailSnapshot(cleanId, detail);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 读取休眠态云端会话的离线快照详情（不唤醒沙箱容器）；若存量会话尚无离线快照，返回带 snapshotUnavailable 标记的只读空壳。
   * @author ding.shichen
   */
  async getDormantSessionDetail(
    sessionId: string,
    options?: { afterSeq?: number }
  ): Promise<SessionDetail> {
    const row = await this.getSessionRowOrThrow(sessionId);
    if (row.space_status === "purged") {
      throw new HttpError(410, "SESSION_SPACE_PURGED", "该会话空间已超过保留期并被清理。");
    }
    const effectiveSpaceStatus: CloudSessionSpaceStatus =
      row.space_status === "running" ? "stopped" : row.space_status;
    const afterSeq =
      typeof options?.afterSeq === "number" && Number.isFinite(options.afterSeq)
        ? Math.max(0, Math.floor(options.afterSeq))
        : 0;

    const snapRes = await this.db.query<{
      last_seq: number;
      detail_json: unknown;
    }>(
      "SELECT last_seq, detail_json FROM cc_cloud_session_snapshots WHERE session_id = $1",
      [row.id]
    );
    const snapRow = snapRes.rows[0];
    const baseSummary = mapRowToSessionSummary(row);
    const normalizedBaseStatus: SessionStatus =
      baseSummary.status === "running" ? "idle" : baseSummary.status;
    const dormantEnv = buildDormantCloudEnvironment(row.sandbox_id);

    if (!snapRow) {
      return {
        session: {
          ...baseSummary,
          status: normalizedBaseStatus,
          workspaceRoot: ""
        },
        events: [],
        todos: [],
        diffs: [],
        artifacts: [],
        checkpoints: [],
        environment: dormantEnv,
        spaceStatus: effectiveSpaceStatus,
        snapshotUnavailable: true
      };
    }

    const rawSnap = parseJsonObject(snapRow.detail_json) as Partial<SessionDetail>;
    const snapSession = rawSnap.session;
    const allEvents = Array.isArray(rawSnap.events) ? rawSnap.events : [];
    const filteredEvents =
      afterSeq > 0 ? allEvents.filter((item) => item.seq > afterSeq) : allEvents;
    const snapStatus =
      snapSession?.status && snapSession.status !== "running"
        ? snapSession.status
        : normalizedBaseStatus;
    const mergedLastSeq = Math.max(
      Number(snapRow.last_seq ?? 0),
      typeof snapSession?.lastSeq === "number" ? snapSession.lastSeq : 0
    );

    const mergedSession: SessionSummary = {
      ...(snapSession ?? baseSummary),
      id: row.id,
      title: baseSummary.title,
      status: snapStatus,
      runningBackgroundTaskCount: 0,
      permissionMode: baseSummary.permissionMode,
      workspaceRoot: "",
      ...(baseSummary.modelId ? { modelId: baseSummary.modelId } : {}),
      ...(baseSummary.reasoningEffort ? { reasoningEffort: baseSummary.reasoningEffort } : {}),
      lastSeq: mergedLastSeq,
      isUnread: baseSummary.isUnread,
      isPinned: baseSummary.isPinned,
      isArchived: baseSummary.isArchived,
      ...(baseSummary.isEphemeral ? { isEphemeral: true } : {}),
      ...(baseSummary.groupId ? { groupId: baseSummary.groupId } : {}),
      createdAt: baseSummary.createdAt,
      updatedAt: baseSummary.updatedAt,
      ...((baseSummary.lastUserMessageAt || snapSession?.lastUserMessageAt)
        ? { lastUserMessageAt: baseSummary.lastUserMessageAt || snapSession?.lastUserMessageAt }
        : {})
    };
    if (!baseSummary.groupId) {
      delete mergedSession.groupId;
    }

    return {
      session: mergedSession,
      events: filteredEvents,
      todos: Array.isArray(rawSnap.todos) ? rawSnap.todos : [],
      diffs: Array.isArray(rawSnap.diffs) ? rawSnap.diffs : [],
      artifacts: Array.isArray(rawSnap.artifacts) ? rawSnap.artifacts : [],
      ...(Array.isArray(rawSnap.checkpoints) ? { checkpoints: rawSnap.checkpoints } : {}),
      ...(rawSnap.context ? { context: rawSnap.context } : {}),
      ...(rawSnap.usage ? { usage: rawSnap.usage } : {}),
      environment: dormantEnv,
      spaceStatus: effectiveSpaceStatus
    };
  }

  /**
   * 仅检查指定休眠会话是否存在离线快照（供离线导出等场景判断是否需要唤醒容器）。
   * @author ding.shichen
   */
  async hasSessionDetailSnapshot(sessionId: string): Promise<boolean> {
    const cleanId = assertValidCloudSessionId(sessionId);
    const res = await this.db.query<{ session_id: string }>(
      "SELECT session_id FROM cc_cloud_session_snapshots WHERE session_id = $1",
      [cleanId]
    );
    return Boolean(res.rows[0]);
  }

  async getCloudPreferences(orgId: string, userId: string): Promise<CloudPreferences> {
    const res = await this.db.query<{
      org_id: string;
      user_id: string;
      last_active_session_id: string | null;
      last_session_updated_at: unknown;
    }>(
      `SELECT org_id, user_id, last_active_session_id, last_session_updated_at
       FROM cc_user_cloud_preferences
       WHERE org_id = $1 AND user_id = $2`,
      [orgId, userId]
    );
    const row = res.rows[0];
    return {
      orgId,
      userId,
      lastActiveSessionId: row?.last_active_session_id ?? null,
      lastSessionUpdatedAt: row ? toNullableIso(row.last_session_updated_at) : null
    };
  }

  async updateCloudPreferences(
    orgId: string,
    userId: string,
    lastActiveSessionId: string | null
  ): Promise<CloudPreferences> {
    let cleanId: string | null = null;
    if (lastActiveSessionId !== null) {
      cleanId = assertValidCloudSessionId(lastActiveSessionId);
      await this.assertSessionAccess(cleanId, { userId, orgId });
    }
    const res = await this.db.query<{
      org_id: string;
      user_id: string;
      last_active_session_id: string | null;
      last_session_updated_at: unknown;
    }>(
      `INSERT INTO cc_user_cloud_preferences
       (org_id, user_id, last_active_session_id, last_session_updated_at)
       VALUES ($1, $2, $3, CASE WHEN $3::text IS NULL THEN NULL ELSE NOW() END)
       ON CONFLICT (org_id, user_id) DO UPDATE SET
         last_active_session_id = EXCLUDED.last_active_session_id,
         last_session_updated_at = EXCLUDED.last_session_updated_at,
         updated_at = NOW()
       RETURNING org_id, user_id, last_active_session_id, last_session_updated_at`,
      [orgId, userId, cleanId]
    );
    const row = res.rows[0]!;
    return {
      orgId: row.org_id,
      userId: row.user_id,
      lastActiveSessionId: row.last_active_session_id,
      lastSessionUpdatedAt: toNullableIso(row.last_session_updated_at)
    };
  }

  async recordLastActiveSessionId(
    orgId: string,
    userId: string,
    sessionId: string
  ): Promise<void> {
    const cleanId = assertValidCloudSessionId(sessionId);
    await this.db.query(
      `INSERT INTO cc_user_cloud_preferences
       (org_id, user_id, last_active_session_id, last_session_updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (org_id, user_id) DO UPDATE SET
         last_active_session_id = EXCLUDED.last_active_session_id,
         last_session_updated_at = NOW(),
         updated_at = NOW()`,
      [orgId, userId, cleanId]
    );
  }

  async clearLastActiveSessionIdIfMatches(
    orgId: string,
    userId: string,
    sessionId: string
  ): Promise<void> {
    const cleanId = assertValidCloudSessionId(sessionId);
    await this.db.query(
      `UPDATE cc_user_cloud_preferences
       SET last_active_session_id = NULL, last_session_updated_at = NULL, updated_at = NOW()
       WHERE org_id = $1 AND user_id = $2 AND last_active_session_id = $3`,
      [orgId, userId, cleanId]
    );
  }

  async resolveCloudSession(
    orgId: string,
    userId: string,
    sessionId: string,
    actor: { email: string; sourceIp?: string }
  ): Promise<CloudSessionResolveResponse> {
    const cleanId = assertValidCloudSessionId(sessionId);
    const res = await this.db.query<CloudSessionRow>(
      "SELECT * FROM cc_cloud_sessions WHERE id = $1",
      [cleanId]
    );
    const row = res.rows[0];
    if (!row || row.is_ephemeral || row.space_status === "purged") {
      throw new HttpError(404, "CLOUD_SESSION_NOT_FOUND", "会话不存在或当前账号无权访问。");
    }
    if (row.org_id !== orgId) {
      await this.audit
        .record({
          orgId,
          actorUserId: userId,
          actorEmail: actor.email,
          action: "cloud_session.deeplink.denied",
          targetType: "session",
          targetId: cleanId,
          sourceIp: actor.sourceIp,
          result: "denied",
          detail: { sessionId: cleanId }
        })
        .catch(() => {});
      throw new HttpError(403, "CLOUD_SESSION_UNAVAILABLE", "会话不存在或当前账号无权访问。");
    }
    if (row.kind === "bot_dm") {
      let botAllowed = false;
      if (row.owner_user_id === userId && row.bot_id) {
        const botRes = await this.db.query<{ owner_user_id: string; status: string | null }>(
          "SELECT owner_user_id, status FROM cc_bots WHERE id = $1 AND org_id = $2 LIMIT 1",
          [row.bot_id, orgId]
        );
        const bot = botRes.rows[0];
        botAllowed = Boolean(bot && bot.owner_user_id === userId && bot.status !== "disabled");
      }
      if (!botAllowed) {
        await this.audit
          .record({
            orgId,
            actorUserId: userId,
            actorEmail: actor.email,
            action: "cloud_session.deeplink.denied",
            targetType: "session",
            targetId: cleanId,
            sourceIp: actor.sourceIp,
            result: "denied",
            detail: { sessionId: cleanId }
          })
          .catch(() => {});
        throw new HttpError(403, "BOT_DM_REVOKED", "会话不存在或当前账号无权访问。");
      }
    } else if (row.owner_user_id !== userId) {
      let memberAllowed = false;
      if (row.kind === "group" || row.kind === "user_dm") {
        const partRes = await this.db.query<{ participant_id: string }>(
          `SELECT participant_id FROM cc_session_participants
           WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2`,
          [row.id, userId]
        );
        memberAllowed = Boolean(partRes.rows[0]);
      }
      if (!memberAllowed) {
        await this.audit
          .record({
            orgId,
            actorUserId: userId,
            actorEmail: actor.email,
            action: "cloud_session.deeplink.denied",
            targetType: "session",
            targetId: cleanId,
            sourceIp: actor.sourceIp,
            result: "denied",
            detail: { sessionId: cleanId }
          })
          .catch(() => {});
        throw new HttpError(403, "CLOUD_SESSION_UNAVAILABLE", "会话不存在或当前账号无权访问。");
      }
    }
    let resolvedTitle = row.title || "新对话";
    if (row.kind === "user_dm") {
      const peerRes = await this.db.query<{ display_name: string }>(
        `SELECT u.display_name
         FROM cc_session_participants p
         JOIN cc_users u ON u.id = p.participant_id
         WHERE p.session_id = $1 AND p.participant_type = 'user' AND p.participant_id <> $2
         LIMIT 1`,
        [row.id, userId]
      );
      if (peerRes.rows[0]?.display_name) {
        resolvedTitle = peerRes.rows[0].display_name;
      }
    }
    return {
      sessionId: row.id,
      title: resolvedTitle,
      status: row.session_status || "idle"
    };
  }

  async listActiveCloudSessions(orgId: string, userId: string): Promise<ActiveCloudSessionItem[]> {
    const res = await this.db.query<CloudSessionRow>(
      `SELECT * FROM cc_cloud_sessions
       WHERE org_id = $1 AND owner_user_id = $2 AND is_ephemeral = FALSE AND space_status = 'running'
       ORDER BY COALESCE(last_user_message_at, created_at) DESC, created_at DESC`,
      [orgId, userId]
    );
    const collected: ActiveCloudSessionItem[] = [];
    await Promise.all(
      res.rows.map(async (row) => {
        try {
          const endpoint = await this.getRunningSessionSpaceEndpoint(row.id);
          if (!endpoint) return;
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (endpoint.internalToken) {
            headers["x-harness-internal-token"] = endpoint.internalToken;
          }
          const rpcRes = await fetch(`${endpoint.serverUrl}/rpc`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: `active_${row.id}_${Date.now()}`,
              method: "session.getSummary",
              params: { sessionId: row.id }
            }),
            signal: AbortSignal.timeout(3000)
          });
          if (!rpcRes.ok) return;
          const rpc = (await rpcRes.json()) as {
            result?: SessionSummary;
            error?: { code?: number; message?: string };
          };
          let live: SessionSummary | undefined = rpc.result;
          // 平滑兼容尚未升级至 session.getSummary 的旧版沙箱：降级使用 session.list 避免拉取完整事件历史
          if (!live && rpc.error?.code === -32601) {
            const fallbackRes = await fetch(`${endpoint.serverUrl}/rpc`, {
              method: "POST",
              headers,
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: `active_fallback_${row.id}_${Date.now()}`,
                method: "session.list",
                params: {}
              }),
              signal: AbortSignal.timeout(3000)
            });
            if (!fallbackRes.ok) return;
            const fallbackRpc = (await fallbackRes.json()) as {
              result?: SessionSummary[];
              error?: unknown;
            };
            live = Array.isArray(fallbackRpc.result)
              ? fallbackRpc.result.find((item) => item.id === row.id)
              : undefined;
          }
          if (
            live &&
            !live.isEphemeral &&
            (ACTIVE_SESSION_STATUSES.has(live.status) ||
              (live.runningBackgroundTaskCount ?? 0) > 0)
          ) {
            collected.push({ session: { ...live, workspaceRoot: "" } });
          }
        } catch {
          // 单个空间不可达时不阻塞其余会话发现
        }
      })
    );
    collected.sort(
      (a, b) =>
        resolveConversationSortTimestamp(b.session) - resolveConversationSortTimestamp(a.session)
    );
    return collected;
  }

  // --- 云端会话分组 ---
  async listSessionGroups(orgId: string, userId: string): Promise<SessionGroup[]> {
    const res = await this.db.query<CloudGroupRow>(
      `SELECT * FROM cc_cloud_session_groups
       WHERE org_id = $1 AND owner_user_id = $2
       ORDER BY created_at ASC`,
      [orgId, userId]
    );
    return res.rows.map(mapGroupRow);
  }

  async createSessionGroup(
    orgId: string,
    userId: string,
    input: {
      name: string;
      description?: string;
      systemInstructions?: string;
      references?: SessionGroupReference[];
    }
  ): Promise<SessionGroup> {
    const id = newId("grp");
    const res = await this.db.query<CloudGroupRow>(
      `INSERT INTO cc_cloud_session_groups
       (id, org_id, owner_user_id, name, description, system_instructions, references_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       RETURNING *`,
      [
        id,
        orgId,
        userId,
        input.name.trim(),
        input.description?.trim() ?? null,
        input.systemInstructions?.trim() ?? null,
        JSON.stringify(input.references ?? [])
      ]
    );
    return mapGroupRow(res.rows[0]!);
  }

  async updateSessionGroup(
    orgId: string,
    userId: string,
    patch: {
      groupId: string;
      name?: string;
      description?: string;
      systemInstructions?: string;
      references?: SessionGroupReference[];
    }
  ): Promise<SessionGroup> {
    const sets: string[] = ["updated_at = NOW()"];
    const params: unknown[] = [];
    if (patch.name !== undefined) {
      params.push(patch.name.trim());
      sets.push(`name = $${params.length}`);
    }
    if (patch.description !== undefined) {
      params.push(patch.description.trim() || null);
      sets.push(`description = $${params.length}`);
    }
    if (patch.systemInstructions !== undefined) {
      params.push(patch.systemInstructions.trim() || null);
      sets.push(`system_instructions = $${params.length}`);
    }
    if (patch.references !== undefined) {
      params.push(JSON.stringify(patch.references));
      sets.push(`references_json = $${params.length}::jsonb`);
    }
    params.push(patch.groupId, orgId, userId);
    const res = await this.db.query<CloudGroupRow>(
      `UPDATE cc_cloud_session_groups
       SET ${sets.join(", ")}
       WHERE id = $${params.length - 2} AND org_id = $${params.length - 1} AND owner_user_id = $${params.length}
       RETURNING *`,
      params
    );
    if (!res.rows[0]) {
      throw new HttpError(404, "GROUP_NOT_FOUND", "指定的会话分组不存在。");
    }
    return mapGroupRow(res.rows[0]);
  }

  async deleteSessionGroup(
    orgId: string,
    userId: string,
    groupId: string
  ): Promise<{ deleted: boolean }> {
    await this.db.query(
      `UPDATE cc_cloud_sessions SET group_id = NULL, updated_at = NOW()
       WHERE org_id = $1 AND owner_user_id = $2 AND group_id = $3`,
      [orgId, userId, groupId]
    );
    const res = await this.db.query(
      "DELETE FROM cc_cloud_session_groups WHERE id = $1 AND org_id = $2 AND owner_user_id = $3",
      [groupId, orgId, userId]
    );
    return { deleted: (res.rowCount ?? 0) > 0 };
  }

  // --- 云端用户设置 ---
  async getUserCloudSettingsRaw(orgId: string, userId: string): Promise<HarnessSettings> {
    const res = await this.db.query<{ settings_json: unknown }>(
      "SELECT settings_json FROM cc_user_cloud_settings WHERE org_id = $1 AND user_id = $2",
      [orgId, userId]
    );
    const rawObj = parseJsonObject(res.rows[0]?.settings_json);
    return normalizeHarnessSettings(rawObj as Partial<HarnessSettings>);
  }

  async updateUserCloudSettingsRaw(
    orgId: string,
    userId: string,
    patch: HarnessSettingsPatch
  ): Promise<HarnessSettings> {
    const current = await this.getUserCloudSettingsRaw(orgId, userId);
    const validationOpts = this.getValidationOptions();
    const activeOneClick = this.activeCloudConnectionsResolver
      ? await this.activeCloudConnectionsResolver(orgId, userId)
      : [];
    const activeIdSet = new Set(activeOneClick.map((s) => s.id));

    if (patch.mcpServers !== undefined) {
      if (
        hasDisallowedCloudMcpServers(patch.mcpServers, validationOpts) ||
        hasDisallowedCloudMcpServers(current.mcpServers, validationOpts) ||
        patch.mcpServers.some((srv) => !activeIdSet.has(srv.id))
      ) {
        throw new HttpError(403, "CLOUD_CUSTOM_MCP_DISABLED", CLOUD_CUSTOM_MCP_DISABLED_REASON);
      }
    }
    const existingMcpById = new Map(current.mcpServers.map((s) => [s.id, s]));
    const restoredMcpServers =
      patch.mcpServers !== undefined
        ? patch.mcpServers.map((incoming) =>
            restoreMaskedMcpSecrets(incoming, existingMcpById.get(incoming.id))
          )
        : current.mcpServers;
    let nextMcpServers = restoredMcpServers;
    let nextDisabledSkillIds = patch.disabledSkillIds ?? current.disabledSkillIds;
    if (patch.plugins !== undefined) {
      const allowedMcpServers = [...filterCloudAllowedMcpServers(restoredMcpServers, validationOpts)];
      for (const activeSrv of activeOneClick) {
        if (!allowedMcpServers.some((s) => s.id === activeSrv.id)) {
          allowedMcpServers.push(activeSrv);
        }
      }
      const allowedMcpIdSet = new Set(
        allowedMcpServers.filter((s) => activeIdSet.has(s.id)).map((s) => s.id)
      );
      const hasDisallowedPluginTarget = patch.plugins.some((pl) =>
        pl.mcpServerIds.some((id) => !allowedMcpIdSet.has(id))
      );
      if (hasDisallowedPluginTarget) {
        throw new HttpError(403, "CLOUD_CUSTOM_MCP_DISABLED", CLOUD_CUSTOM_MCP_DISABLED_REASON);
      }
      const synced = syncSettingsForPluginTransition(
        current.plugins,
        patch.plugins,
        allowedMcpServers,
        nextDisabledSkillIds
      );
      const syncedAllowedById = new Map(synced.mcpServers.map((s) => [s.id, s]));
      const nextById = new Map(restoredMcpServers.map((s) => [s.id, s]));
      for (const [id, syncedSrv] of syncedAllowedById.entries()) {
        const existing = nextById.get(id);
        nextById.set(id, existing ? { ...existing, enabled: syncedSrv.enabled } : syncedSrv);
      }
      nextMcpServers = Array.from(nextById.values());
      nextDisabledSkillIds = synced.disabledSkillIds;
    }
    const parsed = HarnessSettingsSchema.parse({
      ...current,
      ...patch,
      mcpServers: nextMcpServers,
      disabledSkillIds: nextDisabledSkillIds,
      ...(patch.worktreePreferences
        ? {
            worktreePreferences: {
              ...current.worktreePreferences,
              ...patch.worktreePreferences
            }
          }
        : {}),
      ...(patch.autoArchivePolicy
        ? {
            autoArchivePolicy: {
              enabled: current.autoArchivePolicy?.enabled ?? false,
              inactiveDays: current.autoArchivePolicy?.inactiveDays ?? 14,
              skipPinned: current.autoArchivePolicy?.skipPinned ?? true,
              ...patch.autoArchivePolicy
            }
          }
        : {}),
      ...(patch.tracePolicy
        ? {
            tracePolicy: {
              ...current.tracePolicy,
              ...patch.tracePolicy
            }
          }
        : {})
    });
    const normalized = normalizeHarnessSettings(parsed);
    await this.db.query(
      `INSERT INTO cc_user_cloud_settings (org_id, user_id, settings_json)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (org_id, user_id) DO UPDATE SET
         settings_json = EXCLUDED.settings_json,
         updated_at = NOW()`,
      [orgId, userId, JSON.stringify(normalized)]
    );
    return normalized;
  }

  async syncSettingsToSpace(
    endpoint: SandboxEndpointInfo,
    settings: HarnessSettings,
    runtimeContextHeader?: string
  ): Promise<void> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (endpoint.internalToken) {
      headers["x-harness-internal-token"] = endpoint.internalToken;
    }
    if (runtimeContextHeader) {
      headers["x-harness-runtime-context"] = runtimeContextHeader;
    }
    const allowedMcpServers = filterCloudAllowedMcpServers(
      settings.mcpServers,
      this.getValidationOptions()
    );
    const allowedMcpIdSet = new Set(allowedMcpServers.map((s) => s.id));
    const sanitizedPlugins = settings.plugins.map((pl) => ({
      ...pl,
      mcpServerIds: pl.mcpServerIds.filter((id) => allowedMcpIdSet.has(id))
    }));
    await fetch(`${endpoint.serverUrl}/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `sync_settings_${Date.now()}`,
        method: "settings.update",
        params: {
          activeModelId: settings.activeModelId,
          systemInstructions: settings.systemInstructions,
          permissionMode: settings.permissionMode,
          ...(settings.toolPermissionRules ? { toolPermissionRules: settings.toolPermissionRules } : {}),
          autocompactThresholdRatio: settings.autocompactThresholdRatio,
          autocompactBufferRatio: settings.autocompactBufferRatio,
          ...(allowedMcpServers.length > 0 ? { mcpServers: allowedMcpServers } : {}),
          plugins: sanitizedPlugins,
          disabledSkillIds: settings.disabledSkillIds,
          disabledMemoryPaths: settings.disabledMemoryPaths,
          ...(settings.worktreePreferences ? { worktreePreferences: settings.worktreePreferences } : {}),
          ...(settings.autoArchivePolicy ? { autoArchivePolicy: settings.autoArchivePolicy } : {}),
          ...(settings.tracePolicy ? { tracePolicy: settings.tracePolicy } : {})
        }
      })
    });
  }
}

export type { SearchableSessionDoc };
