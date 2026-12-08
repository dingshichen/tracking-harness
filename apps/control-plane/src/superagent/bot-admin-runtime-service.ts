import {
  resolveRoutineTimezone,
  type AdminBotDecisionItem,
  type AdminBotEffectItem,
  type AdminBotEffectKind,
  type AdminBotHealthIssue,
  type AdminBotOutboxItem,
  type AdminBotRoutineItem,
  type AdminBotRuntimeDetail,
  type AdminBotRuntimeSummary,
  type AdminBotStatus,
  type AdminBotSummary,
  type AdminBotTicketDetail,
  type AdminBotTicketItem,
  type AdminBotsOverview,
  type SandboxStatus
} from "@tracking-harness/protocol";
import {
  latestReport,
  liveTicket,
  ticketCardState,
  type Ticket
} from "@tracking-harness/superagent-core";
import type { ControlPlaneDatabase } from "../db/client.js";
import { parsePaginationParams } from "../db/pagination.js";
import { HttpError, toIso, toNullableIso } from "../errors.js";
import type { ISandboxLifecycleManager } from "../sandbox-manager.js";
import type { AuditService } from "../services/audit-service.js";
import type { QuotaUsageService } from "../services/quota-usage-service.js";
import { isBotDisabled, mapBotAvatar, parseJsonValue, type BotRow } from "../chat/types.js";
import type { SuperagentOrchestrator } from "./orchestrator.js";
import type { EffectKind, EffectRow, OutboxRow } from "./types.js";

/**
 * 中控台 Bot 运行态观测、跨 Bot 工单管理、故障排障与运维处置服务。
 * @author ding.shichen
 */
export interface AdminActor {
  userId: string;
  email: string;
  sourceIp?: string;
}

export type BotRuntimeFilter = "all" | "working" | "error";
export type BotTicketStateGroup = "all" | "active" | "attention" | "error" | "ended";

interface EnrichedBotRow extends BotRow {
  owner_display_name: string;
  owner_email: string;
  owner_bot_count: number | string;
}

interface BotRuntimeConfigRow extends Record<string, unknown> {
  bot_id: string;
  router_session_id: string;
  policy_version: string;
  paused: boolean;
  updated_at: unknown;
}

interface DecisionQueryRow extends Record<string, unknown> {
  id: string;
  bot_id: string;
  thread_key: string;
  kind: "ignore" | "accept" | "answer" | "stop" | "unavailable";
  value: unknown;
  at: unknown;
}

interface RoutineQueryRow extends Record<string, unknown> {
  id: string;
  bot_id: string | null;
  name: string;
  prompt: string;
  schedule_cron: string | null;
  schedule_timezone: string | null;
  webhook_enabled: boolean;
  enabled: boolean;
  last_run_at: unknown;
  next_run_at: unknown;
  last_status: string | null;
}

const VALID_EFFECT_KINDS = new Set<EffectKind>([
  "assessment",
  "launch",
  "delivery",
  "relay",
  "notice",
  "reply",
  "stop"
]);

function isAttentionState(state: string): boolean {
  return state === "person/answer" || state === "person/review";
}

function isErrorState(state: string): boolean {
  return state === "person/failed" || state === "person/blocked" || state === "person/delivery";
}

function isActiveState(state: string): boolean {
  return (
    state === "working" ||
    state === "working/queued" ||
    state === "idle" ||
    isAttentionState(state) ||
    isErrorState(state)
  );
}

function isEndedState(state: string): boolean {
  return (
    state === "completed" ||
    state === "merged" ||
    state === "closed" ||
    state === "dropped" ||
    state === "stopped"
  );
}

function normalizeSandboxStatus(raw?: string | null): SandboxStatus {
  if (raw === "running" || raw === "starting" || raw === "error" || raw === "stopped") {
    return raw;
  }
  return "stopped";
}

function pickLatestIso(...values: Array<string | null | undefined>): string | null {
  let latest: string | null = null;
  for (const v of values) {
    if (!v) continue;
    if (!latest || v > latest) latest = v;
  }
  return latest;
}

export class BotAdminRuntimeService {
  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly sandboxManager: ISandboxLifecycleManager,
    private readonly audit: AuditService,
    private readonly orchestrator: SuperagentOrchestrator,
    private readonly quotaUsageService: QuotaUsageService
  ) {}

  private mapEffectRow(row: EffectRow): AdminBotEffectItem {
    const kind = row.kind;
    const maxAttempts = this.orchestrator.effects.getMaxAttempts(kind);
    const attempts = Number(row.attempts ?? 0);
    return {
      botId: row.bot_id,
      kind,
      key: row.key,
      payload: parseJsonValue<Record<string, unknown>>(row.payload, {}),
      seq: Number(row.seq ?? 0),
      generation: Number(row.generation ?? 0),
      attempts,
      maxAttempts,
      exhausted: attempts >= maxAttempts,
      lastError: row.last_error ?? null,
      dueAt: toIso(row.due_at),
      leaseOwner: row.lease_owner ?? null,
      leaseExpiresAt: toNullableIso(row.lease_expires_at)
    };
  }

  private mapOutboxRow(row: OutboxRow): AdminBotOutboxItem {
    return {
      id: row.id,
      botId: row.bot_id,
      ticketId: row.ticket_id ?? null,
      kind: row.kind,
      text: row.text,
      question: row.question ?? null,
      status: row.status,
      attempts: Number(row.attempts ?? 0),
      sentAt: toNullableIso(row.sent_at),
      droppedReason: row.dropped_reason ?? null,
      createdAt: toIso(row.created_at)
    };
  }

  private mapDecisionRow(row: DecisionQueryRow): AdminBotDecisionItem {
    const val = parseJsonValue<Record<string, unknown>>(row.value, {});
    const reason =
      typeof val.reason === "string"
        ? val.reason
        : typeof val.error === "string"
          ? val.error
          : null;
    const summary =
      typeof val.summary === "string"
        ? val.summary
        : typeof val.title === "string"
          ? val.title
          : typeof val.text === "string"
            ? val.text
            : null;
    const ticketId = typeof val.ticketId === "string" ? val.ticketId : null;
    return {
      id: row.id,
      botId: row.bot_id,
      threadKey: row.thread_key,
      kind: row.kind,
      reason,
      summary,
      ticketId,
      at: toIso(row.at)
    };
  }

  private toAdminTicketItem(
    bot: {
      id: string;
      name: string;
      status?: string | null;
      owner_display_name: string;
      owner_email: string;
      owner_user_id: string;
    },
    ticket: Ticket
  ): AdminBotTicketItem {
    const card = this.orchestrator.toAdminTicketCard(bot.id, bot.name, ticket);
    const report = latestReport(ticket);
    return {
      ...card,
      botOwnerDisplayName: bot.owner_display_name || bot.owner_email || bot.owner_user_id,
      botOwnerEmail: bot.owner_email,
      botStatus: isBotDisabled(bot) ? "disabled" : "active",
      assignmentCount: ticket.assignments.length,
      undeliveredCount: ticket.undelivered.length,
      deliveryError: ticket.delivery ?? null,
      lastAssignmentReport: report ?? null
    };
  }

  private async loadOrgBotRows(orgId: string): Promise<EnrichedBotRow[]> {
    const res = await this.db.query<EnrichedBotRow>(
      `SELECT b.*,
              u.display_name AS owner_display_name,
              u.email AS owner_email,
              COALESCE(ob.owner_bot_count, 0)::int AS owner_bot_count
       FROM cc_bots b
       JOIN cc_users u ON u.id = b.owner_user_id
       LEFT JOIN (
         SELECT owner_user_id, COUNT(*)::int AS owner_bot_count
         FROM cc_bots
         WHERE org_id = $1
         GROUP BY owner_user_id
       ) ob ON ob.owner_user_id = b.owner_user_id
       WHERE b.org_id = $1
       ORDER BY b.created_at DESC, b.id DESC`,
      [orgId]
    );
    return res.rows;
  }

  private async loadEnrichedBotRow(orgId: string, botId: string): Promise<EnrichedBotRow> {
    const res = await this.db.query<EnrichedBotRow>(
      `SELECT b.*,
              u.display_name AS owner_display_name,
              u.email AS owner_email,
              COALESCE(ob.owner_bot_count, 0)::int AS owner_bot_count
       FROM cc_bots b
       JOIN cc_users u ON u.id = b.owner_user_id
       LEFT JOIN (
         SELECT owner_user_id, COUNT(*)::int AS owner_bot_count
         FROM cc_bots
         WHERE org_id = $1
         GROUP BY owner_user_id
       ) ob ON ob.owner_user_id = b.owner_user_id
       WHERE b.org_id = $1 AND b.id = $2
       LIMIT 1`,
      [orgId, botId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new HttpError(404, "BOT_NOT_FOUND", "未找到对应的 Bot。");
    }
    return row;
  }

  private async computeBotRuntimeMetrics(bots: EnrichedBotRow[]): Promise<{
    runtimeByBot: Map<string, AdminBotRuntimeSummary>;
    healthByBot: Map<string, AdminBotHealthIssue | null>;
    openTicketsByBot: Map<string, Ticket[]>;
  }> {
    const runtimeByBot = new Map<string, AdminBotRuntimeSummary>();
    const healthByBot = new Map<string, AdminBotHealthIssue | null>();
    const openTicketsByBot = new Map<string, Ticket[]>();
    if (bots.length === 0) {
      return { runtimeByBot, healthByBot, openTicketsByBot };
    }

    const botIds = bots.map((b) => b.id);
    const [sandboxes, effectsRes, outboxRes, threadsRes, routinesRes] = await Promise.all([
      this.sandboxManager.listSandboxes().catch(() => []),
      this.db
        .query<EffectRow>(
          `SELECT * FROM sa_effects WHERE bot_id = ANY($1::text[]) ORDER BY seq DESC`,
          [botIds]
        )
        .catch(() => ({ rows: [] as EffectRow[] })),
      this.db
        .query<{ bot_id: string; dropped_reason: string | null; created_at: unknown }>(
          `SELECT bot_id, dropped_reason, created_at
           FROM sa_outbox
           WHERE bot_id = ANY($1::text[]) AND status = 'dropped' AND dropped_reason IS NOT NULL AND dropped_reason <> 'withdrawn'
           ORDER BY created_at DESC`,
          [botIds]
        )
        .catch(() => ({
          rows: [] as Array<{ bot_id: string; dropped_reason: string | null; created_at: unknown }>
        })),
      this.db
        .query<{ bot_id: string; last_at: unknown }>(
          `SELECT bot_id, MAX(last_at) AS last_at
           FROM sa_threads
           WHERE bot_id = ANY($1::text[]) AND evaluating IS NOT NULL
           GROUP BY bot_id`,
          [botIds]
        )
        .catch(() => ({ rows: [] as Array<{ bot_id: string; last_at: unknown }> })),
      this.db
        .query<{ bot_id: string; cnt: number | string }>(
          `SELECT bot_id, COUNT(*)::int AS cnt
           FROM cc_routines
           WHERE bot_id = ANY($1::text[]) AND (enabled = TRUE OR webhook_enabled = TRUE)
           GROUP BY bot_id`,
          [botIds]
        )
        .catch(() => ({ rows: [] as Array<{ bot_id: string; cnt: number | string }> }))
    ]);

    const sandboxBySpace = new Map(sandboxes.map((s) => [s.workspaceId, s]));
    const effectsByBot = new Map<string, EffectRow[]>();
    for (const row of effectsRes.rows) {
      const list = effectsByBot.get(row.bot_id) ?? [];
      list.push(row);
      effectsByBot.set(row.bot_id, list);
    }

    const droppedOutboxByBot = new Map<
      string,
      Array<{ reason: string; at: string }>
    >();
    for (const row of outboxRes.rows) {
      if (!row.dropped_reason) continue;
      const list = droppedOutboxByBot.get(row.bot_id) ?? [];
      list.push({ reason: row.dropped_reason, at: toIso(row.created_at) });
      droppedOutboxByBot.set(row.bot_id, list);
    }

    const routerRunningBots = new Set(threadsRes.rows.map((r) => r.bot_id));
    const routineCountByBot = new Map(routinesRes.rows.map((r) => [r.bot_id, Number(r.cnt ?? 0)]));

    for (const bot of bots) {
      const repo = this.orchestrator.getBotRepositoryForAdmin(bot.id);
      const openTickets = await repo.tickets.open().catch(() => [] as Ticket[]);
      openTicketsByBot.set(bot.id, openTickets);

      const sb = sandboxBySpace.get(bot.runtime_space_id);
      const sandboxStatus = normalizeSandboxStatus(sb?.status);
      const effects = effectsByBot.get(bot.id) ?? [];
      const failedEffects = effects.filter((e) => Boolean(e.last_error));
      const droppedOutbox = droppedOutboxByBot.get(bot.id) ?? [];
      const heldWorkers = this.orchestrator.sandboxClient.getHeldWorkerTicketIds(bot.id);
      const routerRunning = !isBotDisabled(bot) && routerRunningBots.has(bot.id);

      let workingTicketCount = 0;
      let queuedTicketCount = 0;
      let attentionTicketCount = 0;
      let errorTicketCount = 0;
      let lastActivityAt: string | null = null;
      let latestErrMsg: string | null = null;
      let latestErrAt: string | null = null;

      const considerError = (msg: string | null | undefined, at: string | null | undefined) => {
        if (!msg) return;
        const ts = at ?? "";
        if (!latestErrMsg || (ts && (!latestErrAt || ts > latestErrAt))) {
          latestErrMsg = msg;
          latestErrAt = at ?? null;
        }
      };

      for (const t of openTickets) {
        lastActivityAt = pickLatestIso(lastActivityAt, t.updatedAt);
        const state = ticketCardState(t);
        if (state === "working") workingTicketCount += 1;
        else if (state === "working/queued") queuedTicketCount += 1;
        else if (isAttentionState(state)) attentionTicketCount += 1;
        else if (isErrorState(state)) errorTicketCount += 1;

        if (t.delivery?.error) {
          considerError(t.delivery.error, t.delivery.at);
        }
        const rep = latestReport(t);
        if (rep && (rep.state === "failed" || rep.state === "blocked")) {
          considerError(rep.summary, rep.at);
        }
      }

      for (const eff of failedEffects) {
        const dueIso = toIso(eff.due_at);
        lastActivityAt = pickLatestIso(lastActivityAt, dueIso);
        considerError(eff.last_error, dueIso);
      }

      if (droppedOutbox[0]) {
        considerError(`消息投递丢弃：${droppedOutbox[0].reason}`, droppedOutbox[0].at);
      }

      const disabled = isBotDisabled(bot);
      const isWorking =
        !disabled &&
        (workingTicketCount > 0 ||
          queuedTicketCount > 0 ||
          routerRunning ||
          heldWorkers.length > 0);

      let healthIssue: AdminBotHealthIssue | null = null;
      if (!disabled) {
        if (sandboxStatus === "error") {
          healthIssue = "offline";
        } else if (failedEffects.length > 0 || errorTicketCount > 0) {
          healthIssue = "error";
        }
      }
      healthByBot.set(bot.id, healthIssue);

      runtimeByBot.set(bot.id, {
        sandboxStatus,
        isWorking,
        routerRunning,
        activeTicketCount: openTickets.length,
        workingTicketCount,
        queuedTicketCount,
        attentionTicketCount,
        errorTicketCount,
        failedEffectCount: failedEffects.length,
        pendingEffectCount: effects.length,
        droppedOutboxCount: droppedOutbox.length,
        activeRoutineCount: routineCountByBot.get(bot.id) ?? 0,
        lastError: latestErrMsg,
        lastErrorAt: latestErrAt,
        lastActivityAt
      });
    }

    return { runtimeByBot, healthByBot, openTicketsByBot };
  }

  /**
   * 组织级 Bot 运行总览（用于 Bot 监控页顶部统计与平台总览联动）。
   * @author ding.shichen
   */
  async getBotsOverview(orgId: string): Promise<AdminBotsOverview> {
    const bots = await this.loadOrgBotRows(orgId);
    const { runtimeByBot, healthByBot } = await this.computeBotRuntimeMetrics(bots);

    let activeBots = 0;
    let disabledBots = 0;
    let workingBots = 0;
    let errorBots = 0;
    let offlineBots = 0;
    let runningTickets = 0;
    let queuedTickets = 0;
    let attentionTickets = 0;
    let errorTickets = 0;
    let failedEffects = 0;
    let pendingEffects = 0;

    for (const bot of bots) {
      if (isBotDisabled(bot)) {
        disabledBots += 1;
      } else {
        activeBots += 1;
      }
      const rt = runtimeByBot.get(bot.id);
      const health = healthByBot.get(bot.id);
      if (rt?.isWorking) workingBots += 1;
      if (health === "error") errorBots += 1;
      if (health === "offline") offlineBots += 1;
      if (rt) {
        runningTickets += rt.workingTicketCount;
        queuedTickets += rt.queuedTicketCount;
        attentionTickets += rt.attentionTicketCount;
        errorTickets += rt.errorTicketCount;
        failedEffects += rt.failedEffectCount;
        pendingEffects += rt.pendingEffectCount;
      }
    }

    return {
      totalBots: bots.length,
      activeBots,
      disabledBots,
      workingBots,
      errorBots,
      offlineBots,
      runningTickets,
      queuedTickets,
      attentionTickets,
      errorTickets,
      failedEffects,
      pendingEffects
    };
  }

  /**
   * 组织内 Bot 分页名单（附实时运行态摘要，支持按名称/所属人/治理状态/运行态筛选）。
   * @author ding.shichen
   */
  async listOrgBotsWithRuntime(
    orgId: string,
    query: {
      query?: string;
      ownerUserId?: string;
      status?: AdminBotStatus;
      runtimeFilter?: BotRuntimeFilter;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<{ items: AdminBotSummary[]; total: number }> {
    const allBots = await this.loadOrgBotRows(orgId);
    const { runtimeByBot, healthByBot } = await this.computeBotRuntimeMetrics(allBots);

    const search = query.query?.trim().toLowerCase() ?? "";
    const ownerUserId = query.ownerUserId?.trim() ?? "";
    const status = query.status;
    const runtimeFilter = query.runtimeFilter ?? "all";

    const filtered = allBots.filter((row) => {
      if (search && !row.name.toLowerCase().includes(search)) return false;
      if (ownerUserId && row.owner_user_id !== ownerUserId) return false;
      const rowStatus: AdminBotStatus = isBotDisabled(row) ? "disabled" : "active";
      if (status && rowStatus !== status) return false;
      const rt = runtimeByBot.get(row.id);
      const health = healthByBot.get(row.id);
      if (runtimeFilter === "working" && !rt?.isWorking) return false;
      if (runtimeFilter === "error" && !health && !(rt && (rt.errorTicketCount > 0 || rt.failedEffectCount > 0))) {
        return false;
      }
      return true;
    });

    const { limit, offset } = parsePaginationParams(
      { limit: query.limit, offset: query.offset },
      { limit: 20, maxLimit: 100 }
    );
    const pageRows = filtered.slice(offset, offset + limit);

    return {
      items: pageRows.map((row) => ({
        id: row.id,
        orgId: row.org_id,
        name: row.name,
        avatar: mapBotAvatar(row),
        ownerUserId: row.owner_user_id,
        ownerDisplayName: row.owner_display_name || row.owner_email || row.owner_user_id,
        ownerEmail: row.owner_email,
        ownerBotCount: Number(row.owner_bot_count ?? 0),
        status: isBotDisabled(row) ? "disabled" : "active",
        healthIssue: healthByBot.get(row.id) ?? null,
        runtime: runtimeByBot.get(row.id),
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at)
      })),
      total: filtered.length
    };
  }

  /**
   * 跨 Bot 全局任务工单分页列表（支撑「全部任务 / 异常」视图）。
   * @author ding.shichen
   */
  async listOrgTickets(
    orgId: string,
    query: {
      botId?: string;
      stateGroup?: BotTicketStateGroup;
      query?: string;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<{ items: AdminBotTicketItem[]; total: number }> {
    const bots = await this.loadOrgBotRows(orgId);
    const targetBots = query.botId?.trim()
      ? bots.filter((b) => b.id === query.botId!.trim())
      : bots;

    const search = query.query?.trim().toLowerCase() ?? "";
    const stateGroup = query.stateGroup ?? "all";
    const items: AdminBotTicketItem[] = [];

    for (const bot of targetBots) {
      const repo = this.orchestrator.getBotRepositoryForAdmin(bot.id);
      const tickets = await repo.tickets.list().catch(() => [] as Ticket[]);
      for (const ticket of tickets) {
        const item = this.toAdminTicketItem(bot, ticket);
        if (stateGroup === "active" && !isActiveState(item.state)) continue;
        if (stateGroup === "attention" && !isAttentionState(item.state)) continue;
        if (stateGroup === "error" && !isErrorState(item.state)) continue;
        if (stateGroup === "ended" && !isEndedState(item.state)) continue;
        if (search) {
          const hay = `${item.title} ${item.shortName} ${item.botName} ${item.ticketId} ${item.preview} ${item.deliveryError?.error ?? ""}`.toLowerCase();
          if (!hay.includes(search)) continue;
        }
        items.push(item);
      }
    }

    // 活跃与异常优先，其次按更新时间倒序
    items.sort((a, b) => {
      const score = (s: string) => {
        if (isErrorState(s)) return 0;
        if (s === "working") return 1;
        if (s === "working/queued") return 2;
        if (isAttentionState(s)) return 3;
        if (s === "idle") return 4;
        return 5;
      };
      const diff = score(a.state) - score(b.state);
      if (diff !== 0) return diff;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

    const { limit, offset } = parsePaginationParams(
      { limit: query.limit, offset: query.offset },
      { limit: 20, maxLimit: 100 }
    );
    return {
      items: items.slice(offset, offset + limit),
      total: items.length
    };
  }

  /**
   * 单个 Bot 完整运行态与故障排查详情（完全透明审计模式，调用即写入审计日志）。
   * @author ding.shichen
   */
  async getBotRuntimeDetail(
    orgId: string,
    botId: string,
    actor: AdminActor
  ): Promise<AdminBotRuntimeDetail> {
    const bot = await this.loadEnrichedBotRow(orgId, botId);
    const { runtimeByBot, healthByBot } = await this.computeBotRuntimeMetrics([bot]);
    const runtime = runtimeByBot.get(bot.id)!;
    const healthIssue = healthByBot.get(bot.id) ?? null;

    const repo = this.orchestrator.getBotRepositoryForAdmin(bot.id);
    const [
      tickets,
      runtimeCfgRes,
      effectsRes,
      outboxRes,
      decisionsRes,
      routinesRes,
      roleModels,
      llmUsageRes,
      sandboxDiagnostics
    ] = await Promise.all([
      repo.tickets.list().catch(() => [] as Ticket[]),
      this.db
        .query<BotRuntimeConfigRow>(
          `SELECT bot_id, router_session_id, policy_version, paused, updated_at
           FROM sa_bot_runtime WHERE bot_id = $1 LIMIT 1`,
          [bot.id]
        )
        .catch(() => ({ rows: [] as BotRuntimeConfigRow[] })),
      this.db
        .query<EffectRow>(
          `SELECT * FROM sa_effects WHERE bot_id = $1 ORDER BY seq DESC LIMIT 100`,
          [bot.id]
        )
        .catch(() => ({ rows: [] as EffectRow[] })),
      this.db
        .query<OutboxRow>(
          `SELECT * FROM sa_outbox WHERE bot_id = $1 ORDER BY created_at DESC LIMIT 80`,
          [bot.id]
        )
        .catch(() => ({ rows: [] as OutboxRow[] })),
      this.db
        .query<DecisionQueryRow>(
          `SELECT id, bot_id, thread_key, kind, value, at
           FROM sa_decisions WHERE bot_id = $1 ORDER BY at DESC LIMIT 80`,
          [bot.id]
        )
        .catch(() => ({ rows: [] as DecisionQueryRow[] })),
      this.db
        .query<RoutineQueryRow>(
          `SELECT id, bot_id, name, prompt, schedule_cron, schedule_timezone,
                  webhook_enabled, enabled, last_run_at, next_run_at, last_status
           FROM cc_routines
           WHERE org_id = $1 AND bot_id = $2
           ORDER BY created_at DESC`,
          [orgId, bot.id]
        )
        .catch(() => ({ rows: [] as RoutineQueryRow[] })),
      this.orchestrator.resolveBotRoleModelsForAdmin(orgId).catch(() => ({
        router: { modelId: "" },
        worker: { modelId: "" },
        maxWorkers: 3
      })),
      this.quotaUsageService
        .listUsageLogs({
          orgId,
          workspaceId: bot.runtime_space_id,
          limit: 50,
          offset: 0
        })
        .catch(() => ({ items: [], total: 0 })),
      this.orchestrator.sandboxClient.fetchSandboxDiagnostics(bot, runtime.sandboxStatus)
    ]);

    const ticketItems = tickets
      .map((t) => this.toAdminTicketItem(bot, t))
      .sort((a, b) => {
        const aOpen = !a.ended ? 0 : 1;
        const bOpen = !b.ended ? 0 : 1;
        if (aOpen !== bOpen) return aOpen - bOpen;
        return b.updatedAt.localeCompare(a.updatedAt);
      })
      .slice(0, 100);

    const cfgRow = runtimeCfgRes.rows[0];
    const routines: AdminBotRoutineItem[] = routinesRes.rows.map((r) => ({
      id: r.id,
      name: r.name,
      prompt: r.prompt,
      scheduleCron: r.schedule_cron ?? null,
      scheduleTimezone: r.schedule_cron ? resolveRoutineTimezone(r.schedule_timezone) : null,
      webhookEnabled: Boolean(r.webhook_enabled),
      enabled: Boolean(r.enabled),
      lastRunAt: toNullableIso(r.last_run_at),
      nextRunAt: toNullableIso(r.next_run_at),
      lastStatus: r.last_status ?? "idle"
    }));

    // 若沙箱诊断在线且 Router 正在运行，同步修正实时状态
    const liveRouterRunning =
      sandboxDiagnostics.reachable &&
      sandboxDiagnostics.routers.some((r) => r.botId === bot.id && r.running);
    const liveWorkerRunning =
      sandboxDiagnostics.reachable &&
      sandboxDiagnostics.workers.some((w) => w.botId === bot.id && (w.running || w.settling));
    const mergedRuntime: AdminBotRuntimeSummary = {
      ...runtime,
      sandboxStatus: sandboxDiagnostics.reachable ? sandboxDiagnostics.sandboxStatus : runtime.sandboxStatus,
      routerRunning: runtime.routerRunning || liveRouterRunning,
      isWorking:
        !isBotDisabled(bot) &&
        (runtime.isWorking || liveRouterRunning || liveWorkerRunning)
    };

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "bot.runtime.inspect",
      targetType: "bot",
      targetId: bot.id,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: { name: bot.name, ownerUserId: bot.owner_user_id }
    });

    return {
      profile: {
        id: bot.id,
        orgId: bot.org_id,
        name: bot.name,
        avatar: mapBotAvatar(bot),
        ownerUserId: bot.owner_user_id,
        ownerDisplayName: bot.owner_display_name || bot.owner_email || bot.owner_user_id,
        ownerEmail: bot.owner_email,
        ownerBotCount: Number(bot.owner_bot_count ?? 0),
        status: isBotDisabled(bot) ? "disabled" : "active",
        healthIssue,
        runtime: mergedRuntime,
        instructions: bot.instructions ?? "",
        disabledAt: isBotDisabled(bot) ? toNullableIso(bot.disabled_at) : null,
        createdAt: toIso(bot.created_at),
        updatedAt: toIso(bot.updated_at)
      },
      memoryContent: bot.memory_content ?? "",
      runtimeSpaceId: bot.runtime_space_id,
      dmSessionId: bot.dm_session_id,
      allowOwnerConnections: bot.allow_owner_connections !== false,
      runtimeConfig: {
        routerSessionId: cfgRow?.router_session_id ?? "sa-router",
        policyVersion: cfgRow?.policy_version ?? "v1",
        paused: Boolean(cfgRow?.paused),
        maxWorkers: roleModels.maxWorkers || 3,
        routerModelId: roleModels.router.modelId || null,
        workerModelId: roleModels.worker.modelId || null,
        updatedAt: cfgRow ? toNullableIso(cfgRow.updated_at) : null
      },
      runtime: mergedRuntime,
      tickets: ticketItems,
      effects: effectsRes.rows.map((r) => this.mapEffectRow(r)),
      outbox: outboxRes.rows.map((r) => this.mapOutboxRow(r)),
      decisions: decisionsRes.rows.map((r) => this.mapDecisionRow(r)),
      routines,
      llmLogs: llmUsageRes.items,
      sandboxDiagnostics
    };
  }

  /**
   * 管理员透明视角查看单个任务工单完整排障详情（写入审计日志）。
   * @author ding.shichen
   */
  async getOrgTicketDetail(
    orgId: string,
    botId: string,
    ticketId: string,
    actor: AdminActor
  ): Promise<AdminBotTicketDetail> {
    const bot = await this.loadEnrichedBotRow(orgId, botId);
    const repo = this.orchestrator.getBotRepositoryForAdmin(bot.id);
    const ticket = await repo.tickets.get(ticketId);
    if (!ticket) {
      throw new HttpError(404, "TICKET_NOT_FOUND", "未找到对应的任务工单。");
    }

    const [originTrig, subRows, effectRows, outboxRows] = await Promise.all([
      repo.triggers.get(ticket.origin.triggerId).catch(() => undefined),
      this.db
        .query<{ thread_key: string; context: boolean; bound: boolean }>(
          `SELECT thread_key, context, bound FROM sa_subscriptions WHERE bot_id = $1 AND ticket_id = $2`,
          [bot.id, ticket.id]
        )
        .catch(() => ({ rows: [] as Array<{ thread_key: string; context: boolean; bound: boolean }> })),
      this.db
        .query<EffectRow>(
          `SELECT * FROM sa_effects WHERE bot_id = $1 ORDER BY seq DESC LIMIT 200`,
          [bot.id]
        )
        .catch(() => ({ rows: [] as EffectRow[] })),
      this.db
        .query<OutboxRow>(
          `SELECT * FROM sa_outbox WHERE bot_id = $1 AND ticket_id = $2 ORDER BY created_at DESC LIMIT 50`,
          [bot.id, ticket.id]
        )
        .catch(() => ({ rows: [] as OutboxRow[] }))
    ]);

    const card = this.orchestrator.toAdminTicketCard(bot.id, bot.name, ticket);
    let requestedBy = ticket.mandate.actor.name?.trim() ?? "";
    if (!requestedBy && ticket.mandate.actor.source === "chat" && ticket.mandate.actor.id) {
      const userRes = await this.db
        .query<{ display_name: string | null; email: string | null }>(
          `SELECT display_name, email FROM cc_users WHERE id = $1 LIMIT 1`,
          [ticket.mandate.actor.id]
        )
        .catch(() => ({ rows: [] as Array<{ display_name: string | null; email: string | null }> }));
      requestedBy = userRes.rows[0]?.display_name?.trim() || userRes.rows[0]?.email?.trim() || "";
    }

    const relatedEffects = effectRows.rows
      .map((r) => this.mapEffectRow(r))
      .filter((eff) => {
        if (eff.key === ticket.id) return true;
        if (typeof eff.payload.ticketId === "string" && eff.payload.ticketId === ticket.id) {
          return true;
        }
        if (
          typeof eff.payload.assignmentId === "string" &&
          ticket.assignments.some((a) => a.id === eff.payload.assignmentId)
        ) {
          return true;
        }
        return false;
      });

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "bot.ticket.inspect",
      targetType: "bot_ticket",
      targetId: ticket.id,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: { botId: bot.id, botName: bot.name, title: ticket.title }
    });

    return {
      ...card,
      scope: ticket.mandate.scope,
      requestedBy: requestedBy || ticket.mandate.actor.id || "未知",
      originTriggerId: ticket.origin.triggerId,
      ...(originTrig ? { originText: originTrig.text } : {}),
      threads: subRows.rows.map((r) => ({
        thread: r.thread_key,
        ...(r.context ? { context: true } : {}),
        ...(r.bound ? { bound: true } : {})
      })),
      assignments: ticket.assignments.map((a) => ({
        id: a.id,
        state: a.state,
        createdAt: a.createdAt,
        ...(a.startedAt ? { startedAt: a.startedAt } : {}),
        ...(a.endedAt ? { endedAt: a.endedAt } : {}),
        ...(a.endedReason ? { endedReason: a.endedReason } : {}),
        ...(a.report ? { report: a.report } : {})
      })),
      ...(ticket.delivery ? { deliveryError: ticket.delivery } : {}),
      botOwnerDisplayName: bot.owner_display_name || bot.owner_email || bot.owner_user_id,
      botOwnerEmail: bot.owner_email,
      botStatus: isBotDisabled(bot) ? "disabled" : "active",
      undeliveredCount: ticket.undelivered.length,
      relatedEffects,
      relatedOutbox: outboxRows.rows.map((r) => this.mapOutboxRow(r))
    };
  }

  /**
   * 管理员手动停止指定任务工单。
   * @author ding.shichen
   */
  async stopTicket(
    orgId: string,
    botId: string,
    ticketId: string,
    actor: AdminActor,
    reason?: string
  ): Promise<AdminBotTicketItem> {
    const bot = await this.loadEnrichedBotRow(orgId, botId);
    await this.orchestrator.stopTicketAsAdmin(bot, ticketId, reason);
    const updated = await this.orchestrator.getBotRepositoryForAdmin(bot.id).tickets.get(ticketId);
    if (!updated) {
      throw new HttpError(404, "TICKET_NOT_FOUND", "未找到对应的任务工单。");
    }
    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "bot.ticket.stop",
      targetType: "bot_ticket",
      targetId: ticketId,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: { botId: bot.id, botName: bot.name, reason: reason?.trim() || "由组织管理员手动停止" }
    });
    return this.toAdminTicketItem(bot, updated);
  }

  /**
   * 管理员手动重试失败或异常的任务工单。
   * @author ding.shichen
   */
  async retryTicket(
    orgId: string,
    botId: string,
    ticketId: string,
    actor: AdminActor
  ): Promise<AdminBotTicketItem> {
    const bot = await this.loadEnrichedBotRow(orgId, botId);
    await this.orchestrator.retryTicketAsAdmin(bot, ticketId);
    const updated = await this.orchestrator.getBotRepositoryForAdmin(bot.id).tickets.get(ticketId);
    if (!updated) {
      throw new HttpError(404, "TICKET_NOT_FOUND", "未找到对应的任务工单。");
    }
    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "bot.ticket.retry",
      targetType: "bot_ticket",
      targetId: ticketId,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: { botId: bot.id, botName: bot.name, title: updated.title }
    });
    return this.toAdminTicketItem(bot, updated);
  }

  /**
   * 管理员重试单条副作用队列项。
   * @author ding.shichen
   */
  async retryEffect(
    orgId: string,
    botId: string,
    kind: AdminBotEffectKind,
    key: string,
    actor: AdminActor
  ): Promise<{ retried: boolean }> {
    if (!VALID_EFFECT_KINDS.has(kind)) {
      throw new HttpError(400, "INVALID_EFFECT_KIND", "无效的副作用类型。");
    }
    const bot = await this.loadEnrichedBotRow(orgId, botId);
    if (isBotDisabled(bot)) {
      throw new HttpError(403, "BOT_DISABLED", "该 Bot 已停用，请先启用后再重试队列项。");
    }
    const retried = await this.orchestrator.effects.retryEffect(bot.id, kind, key);
    if (!retried) {
      throw new HttpError(404, "EFFECT_NOT_FOUND", "未找到对应的副作用队列项（可能已完成或被清理）。");
    }
    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "bot.effect.retry",
      targetType: "bot",
      targetId: bot.id,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: { botName: bot.name, kind, key }
    });
    return { retried: true };
  }

  /**
   * 管理员丢弃单条死信/卡死的副作用队列项。
   * @author ding.shichen
   */
  async discardEffect(
    orgId: string,
    botId: string,
    kind: AdminBotEffectKind,
    key: string,
    actor: AdminActor
  ): Promise<{ discarded: boolean }> {
    if (!VALID_EFFECT_KINDS.has(kind)) {
      throw new HttpError(400, "INVALID_EFFECT_KIND", "无效的副作用类型。");
    }
    const bot = await this.loadEnrichedBotRow(orgId, botId);
    const discarded = await this.orchestrator.effects.discardEffect(bot.id, kind, key);
    if (!discarded) {
      throw new HttpError(404, "EFFECT_NOT_FOUND", "未找到对应的副作用队列项。");
    }
    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "bot.effect.discard",
      targetType: "bot",
      targetId: bot.id,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: { botName: bot.name, kind, key }
    });
    return { discarded: true };
  }

  /**
   * 管理员停止 Bot 沙箱实例。
   * @author ding.shichen
   */
  async stopBotSandbox(
    orgId: string,
    botId: string,
    actor: AdminActor
  ): Promise<{ stopped: boolean }> {
    const bot = await this.loadEnrichedBotRow(orgId, botId);
    this.orchestrator.sandboxClient.clearBotTimers(bot.runtime_space_id, bot.id);
    await this.sandboxManager.stopSandbox(bot.runtime_space_id);
    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "bot.sandbox.stop",
      targetType: "bot",
      targetId: bot.id,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: { botName: bot.name, runtimeSpaceId: bot.runtime_space_id }
    });
    return { stopped: true };
  }

  /**
   * 管理员重启 Bot 沙箱实例（先停止再重新拉起，并通知恢复中断的运行中任务）。
   * @author ding.shichen
   */
  async restartBotSandbox(
    orgId: string,
    botId: string,
    actor: AdminActor
  ): Promise<{ restarted: boolean; sandboxStatus: SandboxStatus }> {
    const bot = await this.loadEnrichedBotRow(orgId, botId);
    if (isBotDisabled(bot)) {
      throw new HttpError(403, "BOT_DISABLED", "该 Bot 已停用，请先启用后再重启沙箱。");
    }
    this.orchestrator.sandboxClient.clearBotTimers(bot.runtime_space_id, bot.id);
    await this.sandboxManager.stopSandbox(bot.runtime_space_id).catch(() => {});
    await this.sandboxManager.ensureSandbox(bot.owner_user_id, bot.runtime_space_id, {
      enableDesktop: false
    });
    // 若有仍在 running 的工单，唤醒副作用队列以便重新衔接
    const openTickets = await this.orchestrator
      .getBotRepositoryForAdmin(bot.id)
      .tickets.open()
      .catch(() => [] as Ticket[]);
    if (openTickets.some((t) => liveTicket(t))) {
      this.orchestrator.effects.kick(true);
    }

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "bot.sandbox.restart",
      targetType: "bot",
      targetId: bot.id,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: { botName: bot.name, runtimeSpaceId: bot.runtime_space_id }
    });
    return { restarted: true, sandboxStatus: "running" };
  }

  /**
   * 管理员中止当前正在思考或卡住的 Router 会话。
   * @author ding.shichen
   */
  async stopBotRouter(
    orgId: string,
    botId: string,
    actor: AdminActor,
    reason?: string
  ): Promise<{ stopped: boolean }> {
    const bot = await this.loadEnrichedBotRow(orgId, botId);
    const res = await this.orchestrator.sandboxClient.stopRouter(bot, {
      reason: reason?.trim() || "由组织管理员中止 Router"
    });
    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "bot.router.stop",
      targetType: "bot",
      targetId: bot.id,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: {
        botName: bot.name,
        stopped: res.stopped,
        reason: reason?.trim() || "由组织管理员中止 Router"
      }
    });
    return res;
  }
}
