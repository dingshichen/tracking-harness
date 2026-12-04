import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import {
  extractExplicitlyAddressedBots,
  isAbortError,
  isBotStopDirective,
  routeGroupMessageToBots
} from "@tracking-harness/harness-core";
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_PRESET_IDS,
  DEFAULT_BOT_AVATAR,
  classifyLibraryCategoryFromPath,
  inferMimeTypeFromFilename,
  isExcludedLibraryFilePath,
  normalizeLibraryFilePath,
  type ActiveBotRoutineSummary,
  type ArtifactRecord,
  type AttachmentRef,
  type BotAvatar,
  type BotAvatarColor,
  type BotAvatarInput,
  type BotAvatarPresetId,
  type BotAvatarUploadResponse,
  type BotDecisionCard,
  type BotDetail,
  type BotShareScope,
  type BotSummary,
  type EnvironmentInfo,
  type HarnessEvent,
  type HarnessEventEnvelope,
  type InternalBotAbortResponse,
  type InternalBotHistoryMessage,
  type InternalBotInvokeRequest,
  type InternalBotInvokeResponse,
  type PermissionMode,
  type ReasoningEffort,
  type RoutineDefinition,
  type ScheduledBotRoutineSpec,
  type SessionBotProfile,
  type SessionDetail,
  type SessionLibraryFileRecord,
  type SessionParticipant,
  type SessionSummary,
  type WorkspaceFilePreviewResult,
  type WorkspaceTreeNode
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase, PgQueryable } from "../db/client.js";
import { HttpError, newId, toIso } from "../errors.js";
import type { ControlPlaneLifecycleController } from "../lifecycle-controller.js";
import type { ISandboxLifecycleManager, SandboxEndpointInfo } from "../sandbox-manager.js";
import type { AuditService } from "./audit-service.js";
import type { CloudSessionSpaceService } from "./cloud-session-space-service.js";
import { assertValidCloudSessionId } from "./workspace-service.js";

/**
 * 云端 Bot 身份、长期记忆、人与多 Bot 群聊、收件箱唤醒调度与非阻塞拍板短卡片核心编排服务。
 *
 * 架构边界：
 * 1. 权威会话日志（`cc_chat_events`）、收件箱（`cc_bot_inbox`）、拍板卡（`cc_bot_decisions`）与 Bot 档案（`cc_bots`）
 *    全部持久化在中心数据库，与无桌面轻量沙箱容器生命周期彻底解耦；
 * 2. 按「睡 → 入收件箱短窗合并 → 唤醒续聊 → 留下结果/记忆 → 空闲再睡」运行，不默认分配虚拟电脑；
 * 3. 单张待批拍板卡仅挂起对应 `invocationId`，不锁输入栏，也不卡住同一 Bot 处理后续事项；
 *    群内拍板卡片严格按 `recipientUserId` 过滤，仅投递给目标决策人。
 *
 * @author ding.shichen
 */

interface BotRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  owner_user_id: string;
  name: string;
  instructions: string;
  memory_content: string;
  share_scope: BotShareScope;
  avatar_kind?: string | null;
  avatar_preset_id?: string | null;
  avatar_color?: string | null;
  avatar_asset_id?: string | null;
  dm_session_id: string;
  runtime_space_id: string;
  created_at: unknown;
  updated_at: unknown;
}

interface BotAvatarRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  owner_user_id: string;
  bot_id: string | null;
  mime_type: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  byte_size: number;
  data_base64: string;
  created_at: unknown;
}

interface ChatSessionRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  owner_user_id: string;
  title: string;
  kind: "direct" | "bot_dm" | "group";
  bot_id: string | null;
  last_message_preview: string | null;
  session_status: string;
  permission_mode: PermissionMode;
  model_id: string | null;
  reasoning_effort: ReasoningEffort | null;
  group_id: string | null;
  is_pinned: boolean;
  is_archived: boolean;
  is_unread: boolean;
  is_ephemeral: boolean;
  created_at: unknown;
  updated_at: unknown;
}

interface ChatEventRow extends Record<string, unknown> {
  session_id: string;
  seq: number;
  run_id: string;
  timestamp: unknown;
  event_json: unknown;
}

interface InboxRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  bot_id: string;
  session_id: string;
  trigger_user_id: string | null;
  invocation_id: string | null;
  kind: "message" | "routine_due" | "decision_resume" | "onboarding";
  payload_json: unknown;
  status: "pending" | "processing" | "done" | "failed";
  attempt_count: number;
  available_at: unknown;
  lease_expires_at: unknown;
  last_error: string | null;
  created_at: unknown;
}

interface DecisionRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  session_id: string;
  bot_id: string;
  bot_name: string;
  invocation_id: string;
  recipient_user_id: string;
  action_summary: string;
  consequence: string;
  status: "pending" | "approved" | "rejected";
  reminded_at: unknown;
  created_at: unknown;
}

export interface CloudBotServiceOptions {
  instanceId?: string;
  lifecycle?: ControlPlaneLifecycleController;
  coalesceWindowMs?: number;
  idleSleepMs?: number;
  decisionReminderAfterMs?: number;
  leaseDurationMs?: number;
  leaseRenewIntervalMs?: number;
  pendingScanIntervalMs?: number;
  waitForSpaceUpgrade?: (spaceId: string) => Promise<void>;
  buildRuntimeContextHeader: (
    orgId: string,
    userId: string,
    workspaceId: string,
    opts?: { requiredModelId?: string }
  ) => Promise<string>;
  resolveBotModelId: (orgId: string) => Promise<string>;
  resolveBotModelConfig?: (
    orgId: string
  ) => Promise<{ modelId: string; reasoningEffort?: ReasoningEffort }>;
  onRoutineCreated?: (orgId: string, ownerUserId: string, routine: RoutineDefinition) => Promise<void>;
  onRoutinesDisabled?: (routineIds: string[]) => void;
  onRoutinesDeleted?: (routineIds: string[]) => void;
  onSessionsDeleted?: (sessionIds: string[]) => void;
  onBotAccessRevoked?: (sessionIds: string[]) => void;
}

function parseJsonValue<T>(raw: unknown, fallback: T): T {
  if (raw == null) return fallback;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw as T;
}

function formatMessagePreview(text: string, senderName?: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (!oneLine) return "";
  const full = senderName ? `${senderName}：${oneLine}` : oneLine;
  return full.length > 72 ? `${full.slice(0, 72)}…` : full;
}

const BOT_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const BOT_AVATAR_ID_RE = /^avt_[a-zA-Z0-9_-]{8,80}$/;
const BOT_AVATAR_PRESET_SET = new Set<string>(BOT_AVATAR_PRESET_IDS);
const BOT_AVATAR_COLOR_SET = new Set<string>(BOT_AVATAR_COLORS);
const BOT_AVATAR_DECLARED_MIMES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif"
]);

/**
 * 依据二进制文件头魔数嗅探 Bot 上传头像真实图片格式，拒收 SVG/HTML 等非白名单类型。
 * @author ding.shichen
 */
function detectBotAvatarMime(
  buffer: Buffer
): "image/png" | "image/jpeg" | "image/webp" | "image/gif" | null {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buffer.length >= 6 &&
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function buildBotAvatarUrl(avatarId: string): string {
  return `/api/bot-avatars/${encodeURIComponent(avatarId)}`;
}

function mapBotAvatar(row: {
  avatar_kind?: string | null;
  avatar_preset_id?: string | null;
  avatar_color?: string | null;
  avatar_asset_id?: string | null;
}): BotAvatar {
  if (row.avatar_kind === "upload" && row.avatar_asset_id) {
    return {
      kind: "upload",
      avatarId: row.avatar_asset_id,
      url: buildBotAvatarUrl(row.avatar_asset_id)
    };
  }
  const presetId =
    row.avatar_preset_id && BOT_AVATAR_PRESET_SET.has(row.avatar_preset_id)
      ? (row.avatar_preset_id as BotAvatarPresetId)
      : DEFAULT_BOT_AVATAR.presetId;
  const color =
    row.avatar_color && BOT_AVATAR_COLOR_SET.has(row.avatar_color)
      ? (row.avatar_color as BotAvatarColor)
      : DEFAULT_BOT_AVATAR.color;
  return {
    kind: "preset",
    presetId,
    color
  };
}

function mapBotSummary(
  row: BotRow,
  viewerUserId?: string,
  sharedUserIds?: string[]
): BotSummary {
  const isOwner = viewerUserId ? row.owner_user_id === viewerUserId : undefined;
  return {
    id: row.id,
    name: row.name,
    avatar: mapBotAvatar(row),
    ...(row.instructions ? { instructions: row.instructions } : {}),
    dmSessionId: row.dm_session_id,
    ...(isOwner !== undefined ? { isOwner } : {}),
    ...(isOwner ? { shareScope: row.share_scope ?? "private" } : {}),
    ...(isOwner && sharedUserIds !== undefined ? { sharedUserIds } : {}),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

function mapBotDetail(
  row: BotRow,
  opts: {
    viewerUserId?: string;
    memoryContent?: string;
    sharedUserIds?: string[];
  } = {}
): BotDetail {
  return {
    ...mapBotSummary(row, opts.viewerUserId, opts.sharedUserIds),
    instructions: row.instructions ?? "",
    memoryContent: opts.memoryContent ?? row.memory_content ?? ""
  };
}

function mapDecisionRow(row: DecisionRow): BotDecisionCard {
  return {
    decisionId: row.id,
    sessionId: row.session_id,
    botId: row.bot_id,
    botName: row.bot_name,
    invocationId: row.invocation_id,
    recipientUserId: row.recipient_user_id,
    actionSummary: row.action_summary,
    consequence: row.consequence,
    status: row.status,
    createdAt: toIso(row.created_at),
    ...(row.reminded_at ? { remindedAt: toIso(row.reminded_at) } : {})
  };
}

export function isEventVisibleToUser(envelope: HarnessEventEnvelope, userId: string): boolean {
  if (envelope.event.type === "bot.decision.requested") {
    return envelope.event.decision.recipientUserId === userId;
  }
  if (envelope.event.type === "bot.notice" && envelope.event.recipientUserId) {
    return envelope.event.recipientUserId === userId;
  }
  return true;
}

interface ActiveBotInvocationHandle {
  invocationId: string;
  botId: string;
  botName: string;
  sessionId: string;
  runtimeSpaceId: string;
  triggerUserId: string;
  triggerKind: InboxRow["kind"];
  inboxIds: string[];
  showActivity: boolean;
  startedAt: number;
  abortController: AbortController;
  aborted: boolean;
  idleEmitted: boolean;
  endpoint?: SandboxEndpointInfo;
}

export class CloudBotService {
  private readonly bus = new EventEmitter();
  private readonly sessionSubscribers = new Map<string, Set<() => void>>();
  private readonly coalesceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly activeDrains = new Set<string>();
  private readonly activeDrainPromises = new Set<Promise<void>>();
  private readonly activeBotRuns = new Map<string, number>();
  private readonly activeInvocations = new Map<string, ActiveBotInvocationHandle>();
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private reminderInterval: ReturnType<typeof setInterval> | null = null;
  private pendingScanInterval: ReturnType<typeof setInterval> | null = null;
  private unsubCrossInstance: (() => void) | null = null;
  private draining = false;
  private closed = false;

  private readonly instanceId: string;
  private readonly coalesceWindowMs: number;
  private readonly idleSleepMs: number;
  private readonly decisionReminderAfterMs: number;
  private readonly leaseDurationMs: number;
  private readonly leaseRenewIntervalMs: number;
  private readonly pendingScanIntervalMs: number;

  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly sandboxManager: ISandboxLifecycleManager,
    private readonly cloudSessionSpaceService: CloudSessionSpaceService,
    private readonly audit: AuditService,
    private readonly options: CloudBotServiceOptions
  ) {
    this.bus.setMaxListeners(0);
    this.instanceId = options.instanceId?.trim() || newId("cpbot");
    this.coalesceWindowMs = options.coalesceWindowMs ?? 120;
    this.idleSleepMs = options.idleSleepMs ?? 45_000;
    this.decisionReminderAfterMs = options.decisionReminderAfterMs ?? 30 * 60_000;
    this.leaseDurationMs = Math.max(5_000, options.leaseDurationMs ?? 120_000);
    this.leaseRenewIntervalMs = Math.max(
      1_000,
      options.leaseRenewIntervalMs ?? Math.floor(this.leaseDurationMs / 4)
    );
    this.pendingScanIntervalMs = Math.max(500, options.pendingScanIntervalMs ?? 5_000);
  }

  /**
   * 启动时仅恢复租约已过期的中断遗留任务（不干扰蓝绿双槽中另一健康实例正在执行的 Bot 任务），
   * 同时建立跨实例事件订阅与待消费收件箱定时补捞。
   * @author ding.shichen
   */
  async bootstrapRecovery(): Promise<void> {
    if (this.db.subscribeChannel && !this.unsubCrossInstance) {
      this.unsubCrossInstance = this.db.subscribeChannel("th_cp_events", (raw) => {
        void this.handleCrossInstanceEvent(raw).catch(() => {});
      });
    }

    await this.recoverExpiredAndSchedulePending();

    if (!this.pendingScanInterval) {
      this.pendingScanInterval = setInterval(() => {
        if (this.closed || this.draining) return;
        void this.recoverExpiredAndSchedulePending().catch(() => {});
      }, this.pendingScanIntervalMs);
      this.pendingScanInterval.unref?.();
    }

    if (!this.reminderInterval) {
      const checkEvery = Math.min(60_000, Math.max(1_000, Math.floor(this.decisionReminderAfterMs / 2)));
      this.reminderInterval = setInterval(() => {
        if (this.closed || this.draining) return;
        void this.checkOverdueDecisions().catch(() => {});
      }, checkEvery);
      this.reminderInterval.unref?.();
    }
  }

  private async recoverExpiredAndSchedulePending(): Promise<void> {
    if (this.closed || this.draining) return;
    await this.db.query(
      `UPDATE cc_bot_inbox
       SET status = 'pending',
           lease_expires_at = NULL,
           worker_instance_id = NULL,
           updated_at = NOW()
       WHERE status = 'processing'
         AND (lease_expires_at IS NULL OR lease_expires_at <= NOW())`
    );

    const pendingPairs = await this.db.query<{ bot_id: string; session_id: string }>(
      `SELECT DISTINCT bot_id, session_id
       FROM cc_bot_inbox
       WHERE status = 'pending'
         AND available_at <= NOW()`
    );
    for (const row of pendingPairs.rows) {
      this.scheduleDrain(row.bot_id, row.session_id, 20);
    }
  }

  private async handleCrossInstanceEvent(raw: string): Promise<void> {
    if (this.closed) return;
    let parsed: { type?: string; sourceInstanceId?: string; sessionId?: string; seq?: number };
    try {
      parsed = JSON.parse(raw) as typeof parsed;
    } catch {
      return;
    }
    if (parsed.type !== "chat_event") return;
    if (parsed.sourceInstanceId === this.instanceId) return;
    if (!parsed.sessionId || typeof parsed.seq !== "number") return;
    const channel = `session:${parsed.sessionId}`;
    if (this.bus.listenerCount(channel) === 0) {
      return;
    }
    const res = await this.db.query<ChatEventRow>(
      `SELECT session_id, seq, run_id, timestamp, event_json
       FROM cc_chat_events
       WHERE session_id = $1 AND seq = $2
       LIMIT 1`,
      [parsed.sessionId, parsed.seq]
    );
    const row = res.rows[0];
    if (!row) return;
    const event = parseJsonValue<HarnessEvent | null>(row.event_json, null);
    if (!event) return;
    const [hydrated] = await this.hydrateChatEventSenders([
      {
        seq: Number(row.seq),
        sessionId: row.session_id,
        runId: row.run_id,
        timestamp: toIso(row.timestamp),
        event
      }
    ]);
    if (hydrated) {
      this.bus.emit(channel, hydrated);
    }
  }

  /**
   * 进入优雅排空：停止认领新收件箱任务与定时巡检，等待已认领的活跃 Bot 任务全部自然执行并落库完成。
   * 返回 true 表示所有在途 Bot 任务已安全收尾；false 表示超时并已释放残余租约供新槽位接手。
   * @author ding.shichen
   */
  async drain(timeoutMs = 300_000): Promise<boolean> {
    this.draining = true;
    if (this.reminderInterval) {
      clearInterval(this.reminderInterval);
      this.reminderInterval = null;
    }
    if (this.pendingScanInterval) {
      clearInterval(this.pendingScanInterval);
      this.pendingScanInterval = null;
    }
    for (const timer of this.coalesceTimers.values()) {
      clearTimeout(timer);
    }
    this.coalesceTimers.clear();
    for (const timer of this.idleTimers.values()) {
      clearTimeout(timer);
    }
    this.idleTimers.clear();

    if (this.activeDrainPromises.size === 0) {
      return true;
    }

    const waitAll = Promise.allSettled(Array.from(this.activeDrainPromises)).then(() => true);
    if (timeoutMs <= 0) {
      return false;
    }
    const drained = await Promise.race([
      waitAll,
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      })
    ]);

    if (!drained) {
      // 超时释放本实例仍持有的收件箱租约，让接管的新槽位立刻重新拾取
      await this.db
        .query(
          `UPDATE cc_bot_inbox
           SET lease_expires_at = NOW(), updated_at = NOW()
           WHERE status = 'processing' AND worker_instance_id = $1`,
          [this.instanceId]
        )
        .catch(() => {});
    }
    return drained;
  }

  getActiveDrainCount(): number {
    return this.activeDrains.size;
  }

  stop(): void {
    this.draining = true;
    this.closed = true;
    for (const handle of this.activeInvocations.values()) {
      handle.aborted = true;
      handle.abortController.abort();
    }
    this.activeInvocations.clear();
    if (this.reminderInterval) {
      clearInterval(this.reminderInterval);
      this.reminderInterval = null;
    }
    if (this.pendingScanInterval) {
      clearInterval(this.pendingScanInterval);
      this.pendingScanInterval = null;
    }
    if (this.unsubCrossInstance) {
      this.unsubCrossInstance();
      this.unsubCrossInstance = null;
    }
    for (const timer of this.coalesceTimers.values()) {
      clearTimeout(timer);
    }
    this.coalesceTimers.clear();
    for (const timer of this.idleTimers.values()) {
      clearTimeout(timer);
    }
    this.idleTimers.clear();
    this.sessionSubscribers.clear();
  }

  /**
   * 订阅指定云端 Bot 私聊或群聊会话的实时事件（已按订阅用户自动过滤目标决策人短卡片），
   * 并支持在成员退出或被请出群时立即注销推送流。
   * @author ding.shichen
   */
  subscribeSessionEvents(
    sessionId: string,
    subscriberUserId: string,
    listener: (envelope: HarnessEventEnvelope) => void,
    onRevoked?: () => void
  ): () => void {
    const channel = `session:${sessionId}`;
    const subKey = `${sessionId}::${subscriberUserId}`;
    let active = true;
    const handler = (envelope: HarnessEventEnvelope) => {
      if (!active) return;
      if (isEventVisibleToUser(envelope, subscriberUserId)) {
        listener(envelope);
      }
    };
    const revokeCleanup = () => {
      if (!active) return;
      active = false;
      this.bus.off(channel, handler);
      onRevoked?.();
    };
    let set = this.sessionSubscribers.get(subKey);
    if (!set) {
      set = new Set();
      this.sessionSubscribers.set(subKey, set);
    }
    set.add(revokeCleanup);
    this.bus.on(channel, handler);
    return () => {
      active = false;
      this.bus.off(channel, handler);
      const bucket = this.sessionSubscribers.get(subKey);
      if (bucket) {
        bucket.delete(revokeCleanup);
        if (bucket.size === 0) {
          this.sessionSubscribers.delete(subKey);
        }
      }
    };
  }

  private revokeSessionSubscriber(sessionId: string, userId: string): void {
    const subKey = `${sessionId}::${userId}`;
    const bucket = this.sessionSubscribers.get(subKey);
    if (!bucket) return;
    this.sessionSubscribers.delete(subKey);
    for (const fn of Array.from(bucket)) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  async isManagedChatSession(sessionId: string): Promise<boolean> {
    const cleanId = assertValidCloudSessionId(sessionId);
    const res = await this.db.query<{ kind: string }>(
      "SELECT kind FROM cc_cloud_sessions WHERE id = $1",
      [cleanId]
    );
    const kind = res.rows[0]?.kind;
    return kind === "bot_dm" || kind === "group";
  }

  private async canUserAccessBot(bot: BotRow, userId: string): Promise<boolean> {
    if (bot.owner_user_id === userId) {
      return true;
    }
    if (bot.share_scope === "org") {
      return true;
    }
    if (bot.share_scope === "users") {
      const shareRes = await this.db.query<{ user_id: string }>(
        "SELECT user_id FROM cc_bot_shares WHERE bot_id = $1 AND user_id = $2 LIMIT 1",
        [bot.id, userId]
      );
      return Boolean(shareRes.rows[0]);
    }
    return false;
  }

  private async listBotSharedUserIds(botId: string): Promise<string[]> {
    const res = await this.db.query<{ user_id: string }>(
      "SELECT user_id FROM cc_bot_shares WHERE bot_id = $1 ORDER BY created_at ASC",
      [botId]
    );
    return res.rows.map((r) => r.user_id);
  }

  private async readScopedBotMemory(
    botId: string,
    scopeType: "user_dm" | "group_session",
    scopeId: string,
    ownerFallback?: string
  ): Promise<string> {
    const res = await this.db.query<{ memory_content: string }>(
      `SELECT memory_content FROM cc_bot_memories
       WHERE bot_id = $1 AND scope_type = $2 AND scope_id = $3
       LIMIT 1`,
      [botId, scopeType, scopeId]
    );
    if (res.rows[0]) {
      return res.rows[0].memory_content ?? "";
    }
    return ownerFallback ?? "";
  }

  private async upsertScopedBotMemory(
    botId: string,
    scopeType: "user_dm" | "group_session",
    scopeId: string,
    memoryContent: string
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO cc_bot_memories (bot_id, scope_type, scope_id, memory_content, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (bot_id, scope_type, scope_id)
       DO UPDATE SET memory_content = EXCLUDED.memory_content, updated_at = NOW()`,
      [botId, scopeType, scopeId, memoryContent]
    );
  }

  async listBots(orgId: string, userId: string): Promise<BotSummary[]> {
    const res = await this.db.query<BotRow>(
      `SELECT b.* FROM cc_bots b
       WHERE b.org_id = $1
         AND (
           b.owner_user_id = $2
           OR b.share_scope = 'org'
           OR (
             b.share_scope = 'users'
             AND EXISTS (
               SELECT 1 FROM cc_bot_shares sh
               WHERE sh.bot_id = b.id AND sh.user_id = $2
             )
           )
         )
       ORDER BY CASE WHEN b.owner_user_id = $2 THEN 0 ELSE 1 END, b.created_at ASC`,
      [orgId, userId]
    );
    const out: BotSummary[] = [];
    for (const row of res.rows) {
      if (row.owner_user_id === userId) {
        const sharedUserIds =
          row.share_scope === "users" ? await this.listBotSharedUserIds(row.id) : [];
        out.push(mapBotSummary(row, userId, sharedUserIds));
      } else {
        const dmId = await this.ensureUserBotDmSession(orgId, userId, row);
        out.push({
          ...mapBotSummary(row, userId),
          dmSessionId: dmId
        });
      }
    }
    return out;
  }

  private async ensureUserBotDmSession(
    orgId: string,
    userId: string,
    bot: BotRow
  ): Promise<string> {
    if (bot.owner_user_id === userId) {
      return bot.dm_session_id;
    }
    const existing = await this.db.query<{ id: string }>(
      `SELECT id FROM cc_cloud_sessions
       WHERE org_id = $1 AND owner_user_id = $2 AND kind = 'bot_dm' AND bot_id = $3
       LIMIT 1`,
      [orgId, userId, bot.id]
    );
    if (existing.rows[0]?.id) {
      return existing.rows[0].id;
    }
    const dmSessionId = newId("sess");
    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO cc_cloud_sessions (
           id, org_id, owner_user_id, title, kind, bot_id,
           session_status, permission_mode, space_id, space_status, internal_token_encrypted
         ) VALUES ($1, $2, $3, $4, 'bot_dm', $5, 'idle', 'auto', NULL, 'stopped', NULL)`,
        [dmSessionId, orgId, userId, bot.name, bot.id]
      );
      await tx.query(
        `INSERT INTO cc_session_participants (session_id, participant_type, participant_id, added_by_user_id)
         VALUES ($1, 'user', $2, $2), ($1, 'bot', $3, $2)
         ON CONFLICT DO NOTHING`,
        [dmSessionId, userId, bot.id]
      );
    });
    return dmSessionId;
  }

  async getBot(orgId: string, userId: string, botId: string): Promise<BotDetail> {
    const res = await this.db.query<BotRow>(
      "SELECT * FROM cc_bots WHERE id = $1 AND org_id = $2",
      [botId.trim(), orgId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new HttpError(404, "BOT_NOT_FOUND", "未找到指定的 Bot。");
    }
    const allowed = await this.canUserAccessBot(row, userId);
    if (!allowed) {
      throw new HttpError(403, "BOT_ACCESS_DENIED", "无权访问该 Bot。");
    }
    const isOwner = row.owner_user_id === userId;
    const dmSessionId = await this.ensureUserBotDmSession(orgId, userId, row);
    const memoryContent = await this.readScopedBotMemory(
      row.id,
      "user_dm",
      userId,
      isOwner ? (row.memory_content ?? "") : undefined
    );
    const sharedUserIds =
      isOwner && row.share_scope === "users"
        ? await this.listBotSharedUserIds(row.id)
        : isOwner
          ? []
          : undefined;
    return {
      ...mapBotDetail(row, { viewerUserId: userId, memoryContent, sharedUserIds }),
      dmSessionId
    };
  }

  /**
   * 校验并上传云端 Bot 自定义头像图片（仅接收 PNG/JPG/WebP/GIF，最大 2MB）。
   * @author ding.shichen
   */
  async uploadBotAvatar(
    orgId: string,
    actor: { userId: string },
    input: { contentBase64: string; mimeType?: string }
  ): Promise<BotAvatarUploadResponse> {
    const declaredMime = input.mimeType?.trim().toLowerCase();
    if (
      declaredMime &&
      declaredMime !== "application/octet-stream" &&
      !BOT_AVATAR_DECLARED_MIMES.has(declaredMime)
    ) {
      throw new HttpError(400, "UNSUPPORTED_AVATAR_TYPE", "仅支持 PNG、JPG、WebP 或 GIF 图片");
    }

    const rawBase64 = (input.contentBase64 ?? "")
      .trim()
      .replace(/^data:[^;,]+;base64,/i, "")
      .replace(/\s+/g, "");
    if (!rawBase64) {
      throw new HttpError(400, "INVALID_AVATAR_FILE", "请选择有效的图片文件");
    }

    const maxBase64Len = Math.ceil((BOT_AVATAR_MAX_BYTES * 4) / 3) + 16;
    if (rawBase64.length > maxBase64Len) {
      throw new HttpError(400, "AVATAR_TOO_LARGE", "图片不能超过 2MB");
    }

    const buffer = Buffer.from(rawBase64, "base64");
    if (buffer.byteLength === 0) {
      throw new HttpError(400, "INVALID_AVATAR_FILE", "请选择有效的图片文件");
    }
    if (buffer.byteLength > BOT_AVATAR_MAX_BYTES) {
      throw new HttpError(400, "AVATAR_TOO_LARGE", "图片不能超过 2MB");
    }

    const detectedMime = detectBotAvatarMime(buffer);
    if (!detectedMime) {
      throw new HttpError(400, "UNSUPPORTED_AVATAR_TYPE", "仅支持 PNG、JPG、WebP 或 GIF 图片");
    }

    const avatarId = `avt_${crypto.randomBytes(16).toString("hex")}`;
    const storedBase64 = buffer.toString("base64");

    await this.db
      .query(
        `DELETE FROM cc_bot_avatars
         WHERE owner_user_id = $1 AND bot_id IS NULL AND created_at < NOW() - INTERVAL '24 hours'`,
        [actor.userId]
      )
      .catch(() => {});

    await this.db.query(
      `INSERT INTO cc_bot_avatars (
         id, org_id, owner_user_id, bot_id, mime_type, byte_size, data_base64
       ) VALUES ($1, $2, $3, NULL, $4, $5, $6)`,
      [avatarId, orgId, actor.userId, detectedMime, buffer.byteLength, storedBase64]
    );

    return {
      avatarId,
      url: buildBotAvatarUrl(avatarId),
      mimeType: detectedMime,
      byteSize: buffer.byteLength
    };
  }

  /**
   * 按组织、分享范围与同群共处边界读取已上传的 Bot 头像资源。
   * @author ding.shichen
   */
  async getBotAvatarAsset(
    orgId: string,
    viewerUserId: string,
    avatarId: string
  ): Promise<{ mimeType: string; buffer: Buffer; byteSize: number }> {
    const cleanId = avatarId.trim();
    if (!BOT_AVATAR_ID_RE.test(cleanId)) {
      throw new HttpError(404, "AVATAR_NOT_FOUND", "未找到该头像资源。");
    }

    const res = await this.db.query<BotAvatarRow>(
      "SELECT * FROM cc_bot_avatars WHERE id = $1 AND org_id = $2 LIMIT 1",
      [cleanId, orgId]
    );
    const asset = res.rows[0];
    if (!asset) {
      throw new HttpError(404, "AVATAR_NOT_FOUND", "未找到该头像资源。");
    }

    if (!asset.bot_id) {
      if (asset.owner_user_id !== viewerUserId) {
        throw new HttpError(403, "AVATAR_ACCESS_DENIED", "无权查看该头像。");
      }
    } else {
      const botRes = await this.db.query<BotRow>(
        "SELECT * FROM cc_bots WHERE id = $1 AND org_id = $2 LIMIT 1",
        [asset.bot_id, orgId]
      );
      const bot = botRes.rows[0];
      if (!bot) {
        throw new HttpError(404, "AVATAR_NOT_FOUND", "未找到该头像资源。");
      }
      let allowed = await this.canUserAccessBot(bot, viewerUserId);
      if (!allowed) {
        const coGroupRes = await this.db.query<{ present: number }>(
          `SELECT 1 AS present
           FROM cc_session_participants p_bot
           JOIN cc_session_participants p_user
             ON p_user.session_id = p_bot.session_id
           JOIN cc_cloud_sessions s
             ON s.id = p_bot.session_id
           WHERE s.org_id = $1
             AND s.kind = 'group'
             AND p_bot.participant_type = 'bot'
             AND p_bot.participant_id = $2
             AND p_user.participant_type = 'user'
             AND p_user.participant_id = $3
           LIMIT 1`,
          [orgId, bot.id, viewerUserId]
        );
        allowed = Boolean(coGroupRes.rows[0]);
      }
      if (!allowed) {
        throw new HttpError(403, "AVATAR_ACCESS_DENIED", "无权查看该头像。");
      }
    }

    return {
      mimeType: asset.mime_type,
      buffer: Buffer.from(asset.data_base64, "base64"),
      byteSize: Number(asset.byte_size)
    };
  }

  private async resolveAvatarForWrite(
    tx: PgQueryable,
    orgId: string,
    ownerUserId: string,
    targetBotId: string | null,
    avatarInput: BotAvatarInput | undefined,
    fallbackPreset: { presetId: BotAvatarPresetId; color: BotAvatarColor } = DEFAULT_BOT_AVATAR
  ): Promise<{
    avatarKind: "preset" | "upload";
    avatarPresetId: BotAvatarPresetId;
    avatarColor: BotAvatarColor;
    avatarAssetId: string | null;
  }> {
    if (!avatarInput) {
      return {
        avatarKind: "preset",
        avatarPresetId: fallbackPreset.presetId,
        avatarColor: fallbackPreset.color,
        avatarAssetId: null
      };
    }

    if (avatarInput.kind === "preset") {
      if (
        !BOT_AVATAR_PRESET_SET.has(avatarInput.presetId) ||
        !BOT_AVATAR_COLOR_SET.has(avatarInput.color)
      ) {
        throw new HttpError(400, "VALIDATION_ERROR", "头像配置无效。");
      }
      return {
        avatarKind: "preset",
        avatarPresetId: avatarInput.presetId,
        avatarColor: avatarInput.color,
        avatarAssetId: null
      };
    }

    const cleanAssetId = avatarInput.avatarId.trim();
    if (!BOT_AVATAR_ID_RE.test(cleanAssetId)) {
      throw new HttpError(400, "INVALID_AVATAR_ASSET", "上传的头像已失效，请重新选择图片");
    }
    const assetRes = await tx.query<BotAvatarRow>(
      "SELECT id, org_id, owner_user_id, bot_id FROM cc_bot_avatars WHERE id = $1 AND org_id = $2 FOR UPDATE",
      [cleanAssetId, orgId]
    );
    const asset = assetRes.rows[0];
    if (!asset) {
      throw new HttpError(400, "INVALID_AVATAR_ASSET", "上传的头像已失效，请重新选择图片");
    }
    const ownedUnattached = asset.bot_id === null && asset.owner_user_id === ownerUserId;
    const sameBotAsset = targetBotId !== null && asset.bot_id === targetBotId;
    if (!ownedUnattached && !sameBotAsset) {
      throw new HttpError(403, "AVATAR_ACCESS_DENIED", "无权使用该头像图片");
    }

    return {
      avatarKind: "upload",
      avatarPresetId: fallbackPreset.presetId,
      avatarColor: fallbackPreset.color,
      avatarAssetId: cleanAssetId
    };
  }

  async createBot(
    orgId: string,
    owner: { userId: string; email: string; sourceIp?: string },
    input: { name: string; instructions?: string; avatar?: BotAvatarInput }
  ): Promise<{ bot: BotDetail; session: SessionSummary }> {
    const name = input.name.trim();
    if (!name) {
      throw new HttpError(400, "VALIDATION_ERROR", "请填写 Bot 名字。");
    }
    const instructions = (input.instructions ?? "").trim();
    const botId = newId("bot");
    const dmSessionId = newId("sess");
    const safeBot = botId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
    const runtimeSpaceId = `bot_rt_${safeBot}`;

    let botRow!: BotRow;
    let sessionRow!: ChatSessionRow;

    await this.db.transaction(async (tx) => {
      const resolvedAvatar = await this.resolveAvatarForWrite(
        tx,
        orgId,
        owner.userId,
        null,
        input.avatar,
        DEFAULT_BOT_AVATAR
      );

      const botRes = await tx.query<BotRow>(
        `INSERT INTO cc_bots (
           id, org_id, owner_user_id, name, instructions, memory_content,
           avatar_kind, avatar_preset_id, avatar_color, avatar_asset_id,
           dm_session_id, runtime_space_id
         ) VALUES ($1, $2, $3, $4, $5, '', $6, $7, $8, $9, $10, $11)
         RETURNING *`,
        [
          botId,
          orgId,
          owner.userId,
          name,
          instructions,
          resolvedAvatar.avatarKind,
          resolvedAvatar.avatarPresetId,
          resolvedAvatar.avatarColor,
          resolvedAvatar.avatarAssetId,
          dmSessionId,
          runtimeSpaceId
        ]
      );
      botRow = botRes.rows[0]!;

      if (resolvedAvatar.avatarKind === "upload" && resolvedAvatar.avatarAssetId) {
        await tx.query("UPDATE cc_bot_avatars SET bot_id = $1 WHERE id = $2", [
          botId,
          resolvedAvatar.avatarAssetId
        ]);
      }

      const sessRes = await tx.query<ChatSessionRow>(
        `INSERT INTO cc_cloud_sessions (
           id, org_id, owner_user_id, title, kind, bot_id,
           session_status, permission_mode, space_id, space_status, internal_token_encrypted
         ) VALUES ($1, $2, $3, $4, 'bot_dm', $5, 'idle', 'auto', NULL, 'stopped', NULL)
         RETURNING *`,
        [dmSessionId, orgId, owner.userId, name, botId]
      );
      sessionRow = sessRes.rows[0]!;

      await tx.query(
        `INSERT INTO cc_session_participants (session_id, participant_type, participant_id, added_by_user_id)
         VALUES ($1, 'user', $2, $2), ($1, 'bot', $3, $2)`,
        [dmSessionId, owner.userId, botId]
      );

      await tx.query(
        `INSERT INTO cc_bot_inbox (
           id, org_id, bot_id, session_id, trigger_user_id, kind, payload_json, status
         ) VALUES ($1, $2, $3, $4, $5, 'onboarding', $6::jsonb, 'pending')`,
        [
          newId("inb"),
          orgId,
          botId,
          dmSessionId,
          owner.userId,
          JSON.stringify({ name, instructions })
        ]
      );
    });

    this.scheduleDrain(botId, dmSessionId, 0);

    await this.cloudSessionSpaceService
      .recordLastActiveSessionId(orgId, owner.userId, dmSessionId)
      .catch(() => {});

    await this.audit
      .record({
        orgId,
        actorUserId: owner.userId,
        actorEmail: owner.email,
        action: "bot.create",
        targetType: "bot",
        targetId: botId,
        sourceIp: owner.sourceIp,
        result: "success",
        detail: { name, dmSessionId }
      })
      .catch(() => {});

    const sessionSummary = await this.buildChatSessionSummary(sessionRow, owner.userId);
    return {
      bot: mapBotDetail(botRow, {
        viewerUserId: owner.userId,
        memoryContent: "",
        sharedUserIds: []
      }),
      session: sessionSummary
    };
  }

  async updateBot(
    orgId: string,
    actor: { userId: string; email?: string; isAdmin?: boolean; sourceIp?: string },
    patch: {
      botId: string;
      name?: string;
      instructions?: string;
      memoryContent?: string;
      avatar?: BotAvatarInput;
      shareScope?: BotShareScope;
      sharedUserIds?: string[];
    }
  ): Promise<BotDetail> {
    const res = await this.db.query<BotRow>(
      "SELECT * FROM cc_bots WHERE id = $1 AND org_id = $2",
      [patch.botId.trim(), orgId]
    );
    const existing = res.rows[0];
    if (!existing) {
      throw new HttpError(404, "BOT_NOT_FOUND", "未找到指定的 Bot。");
    }
    if (existing.owner_user_id !== actor.userId) {
      throw new HttpError(403, "FORBIDDEN", "仅创建者可修改该 Bot。");
    }

    const nextShareScope: BotShareScope = patch.shareScope ?? existing.share_scope ?? "private";
    const shouldUpdateShares =
      patch.shareScope !== undefined || patch.sharedUserIds !== undefined;

    let normalizedShareUserIds: string[] = [];
    if (nextShareScope === "users") {
      if (patch.sharedUserIds !== undefined) {
        normalizedShareUserIds = Array.from(
          new Set(
            patch.sharedUserIds
              .map((id) => id.trim())
              .filter((id) => Boolean(id) && id !== existing.owner_user_id)
          )
        );
      } else {
        normalizedShareUserIds = await this.listBotSharedUserIds(existing.id);
      }
      if (normalizedShareUserIds.length > 0) {
        const memberCheck = await this.db.query<{ user_id: string }>(
          `SELECT m.user_id FROM cc_org_memberships m
           JOIN cc_users u ON u.id = m.user_id
           WHERE m.org_id = $1 AND m.status = 'active' AND u.status = 'active' AND m.user_id = ANY($2::text[])`,
          [orgId, normalizedShareUserIds]
        );
        if (memberCheck.rows.length !== normalizedShareUserIds.length) {
          throw new HttpError(403, "INVALID_PARTICIPANTS", "所选分享成员不存在或不属于当前组织。");
        }
      }
    }

    const sets: string[] = ["updated_at = NOW()"];
    const values: unknown[] = [];
    if (patch.name !== undefined) {
      const cleanName = patch.name.trim();
      if (!cleanName) {
        throw new HttpError(400, "VALIDATION_ERROR", "Bot 名字不能为空。");
      }
      values.push(cleanName);
      sets.push(`name = $${values.length}`);
    }
    if (patch.instructions !== undefined) {
      values.push(patch.instructions);
      sets.push(`instructions = $${values.length}`);
    }
    if (patch.memoryContent !== undefined) {
      values.push(patch.memoryContent);
      sets.push(`memory_content = $${values.length}`);
    }
    if (patch.shareScope !== undefined) {
      values.push(nextShareScope);
      sets.push(`share_scope = $${values.length}`);
    }

    const fallbackPreset = {
      presetId:
        existing.avatar_preset_id && BOT_AVATAR_PRESET_SET.has(existing.avatar_preset_id)
          ? (existing.avatar_preset_id as BotAvatarPresetId)
          : DEFAULT_BOT_AVATAR.presetId,
      color:
        existing.avatar_color && BOT_AVATAR_COLOR_SET.has(existing.avatar_color)
          ? (existing.avatar_color as BotAvatarColor)
          : DEFAULT_BOT_AVATAR.color
    };

    let updated!: BotRow;
    await this.db.transaction(async (tx) => {
      const txSets = [...sets];
      const txValues = [...values];
      let resolvedAvatar:
        | {
            avatarKind: "preset" | "upload";
            avatarPresetId: BotAvatarPresetId;
            avatarColor: BotAvatarColor;
            avatarAssetId: string | null;
          }
        | undefined;

      if (patch.avatar !== undefined) {
        resolvedAvatar = await this.resolveAvatarForWrite(
          tx,
          orgId,
          actor.userId,
          existing.id,
          patch.avatar,
          fallbackPreset
        );
        txValues.push(resolvedAvatar.avatarKind);
        txSets.push(`avatar_kind = $${txValues.length}`);
        txValues.push(resolvedAvatar.avatarPresetId);
        txSets.push(`avatar_preset_id = $${txValues.length}`);
        txValues.push(resolvedAvatar.avatarColor);
        txSets.push(`avatar_color = $${txValues.length}`);
        txValues.push(resolvedAvatar.avatarAssetId);
        txSets.push(`avatar_asset_id = $${txValues.length}`);
      }

      txValues.push(existing.id);
      const updatedRes = await tx.query<BotRow>(
        `UPDATE cc_bots SET ${txSets.join(", ")} WHERE id = $${txValues.length} RETURNING *`,
        txValues
      );
      updated = updatedRes.rows[0]!;

      if (resolvedAvatar) {
        if (resolvedAvatar.avatarKind === "upload" && resolvedAvatar.avatarAssetId) {
          await tx.query("UPDATE cc_bot_avatars SET bot_id = $1 WHERE id = $2", [
            updated.id,
            resolvedAvatar.avatarAssetId
          ]);
          await tx.query("DELETE FROM cc_bot_avatars WHERE bot_id = $1 AND id <> $2", [
            updated.id,
            resolvedAvatar.avatarAssetId
          ]);
        } else {
          await tx.query("DELETE FROM cc_bot_avatars WHERE bot_id = $1", [updated.id]);
        }
      }

      if (patch.memoryContent !== undefined) {
        await tx.query(
          `INSERT INTO cc_bot_memories (bot_id, scope_type, scope_id, memory_content, updated_at)
           VALUES ($1, 'user_dm', $2, $3, NOW())
           ON CONFLICT (bot_id, scope_type, scope_id)
           DO UPDATE SET memory_content = EXCLUDED.memory_content, updated_at = NOW()`,
          [updated.id, actor.userId, patch.memoryContent]
        );
      }

      if (shouldUpdateShares) {
        await tx.query("DELETE FROM cc_bot_shares WHERE bot_id = $1", [updated.id]);
        if (nextShareScope === "users" && normalizedShareUserIds.length > 0) {
          for (const targetUid of normalizedShareUserIds) {
            await tx.query(
              `INSERT INTO cc_bot_shares (bot_id, user_id)
               VALUES ($1, $2)
               ON CONFLICT (bot_id, user_id) DO NOTHING`,
              [updated.id, targetUid]
            );
          }
        }
      }
    });

    await this.audit
      .record({
        orgId,
        actorUserId: actor.userId,
        actorEmail: actor.email || actor.userId,
        action: "bot.update",
        targetType: "bot",
        targetId: updated.id,
        sourceIp: actor.sourceIp,
        result: "success",
        detail: {
          nameUpdated: patch.name !== undefined,
          avatarUpdated: patch.avatar !== undefined,
          avatarKind: updated.avatar_kind ?? "preset",
          shareScope: updated.share_scope
        }
      })
      .catch(() => {});

    if (patch.name !== undefined) {
      await this.db.query(
        "UPDATE cc_cloud_sessions SET title = $1, updated_at = NOW() WHERE kind = 'bot_dm' AND bot_id = $2",
        [updated.name, updated.id]
      );
    }

    if (shouldUpdateShares) {
      const otherDmRes = await this.db.query<{ id: string; owner_user_id: string }>(
        `SELECT id, owner_user_id FROM cc_cloud_sessions
         WHERE org_id = $1 AND kind = 'bot_dm' AND bot_id = $2 AND owner_user_id <> $3`,
        [orgId, updated.id, updated.owner_user_id]
      );
      const revokedSessionIds: string[] = [];
      for (const dmRow of otherDmRes.rows) {
        const stillAllowed = await this.canUserAccessBot(updated, dmRow.owner_user_id);
        if (!stillAllowed) {
          revokedSessionIds.push(dmRow.id);
        }
      }
      if (revokedSessionIds.length > 0) {
        await this.db
          .query(
            `UPDATE cc_cloud_preferences
             SET last_active_session_id = NULL, updated_at = NOW()
             WHERE org_id = $1 AND last_active_session_id = ANY($2::text[])`,
            [orgId, revokedSessionIds]
          )
          .catch(() => {});
        this.options.onBotAccessRevoked?.(revokedSessionIds);
      }
    }

    const dmSessionId = await this.ensureUserBotDmSession(orgId, actor.userId, updated);
    const memoryContent = await this.readScopedBotMemory(
      updated.id,
      "user_dm",
      actor.userId,
      updated.memory_content ?? ""
    );
    const sharedUserIds =
      updated.share_scope === "users" ? await this.listBotSharedUserIds(updated.id) : [];
    return {
      ...mapBotDetail(updated, {
        viewerUserId: actor.userId,
        memoryContent,
        sharedUserIds
      }),
      dmSessionId
    };
  }

  async deleteBot(
    orgId: string,
    actor: { userId: string; email?: string; sourceIp?: string; isAdmin?: boolean },
    botId: string
  ): Promise<{ deleted: boolean }> {
    const res = await this.db.query<BotRow>(
      "SELECT * FROM cc_bots WHERE id = $1 AND org_id = $2",
      [botId.trim(), orgId]
    );
    const row = res.rows[0];
    if (!row) {
      return { deleted: false };
    }
    if (row.owner_user_id !== actor.userId) {
      throw new HttpError(403, "FORBIDDEN", "仅创建者可删除该 Bot。");
    }

    // 取消该 Bot 在收件箱里的防抖合并计时器、在途调用与空闲休眠计时器
    for (const handle of Array.from(this.activeInvocations.values())) {
      if (handle.botId === row.id) {
        handle.aborted = true;
        handle.abortController.abort();
      }
    }
    const botPrefix = `${row.id}::`;
    for (const [key, timer] of this.coalesceTimers.entries()) {
      if (key.startsWith(botPrefix)) {
        clearTimeout(timer);
        this.coalesceTimers.delete(key);
      }
    }
    const idleTimer = this.idleTimers.get(row.runtime_space_id);
    if (idleTimer) {
      clearTimeout(idleTimer);
      this.idleTimers.delete(row.runtime_space_id);
    }

    const dmRes = await this.db.query<{ id: string }>(
      "SELECT id FROM cc_cloud_sessions WHERE org_id = $1 AND kind = 'bot_dm' AND bot_id = $2",
      [orgId, row.id]
    );
    const dmSessionIds = dmRes.rows.map((r) => r.id);

    const routineRes =
      dmSessionIds.length > 0
        ? await this.db.query<{ id: string }>(
            `SELECT id FROM cc_routines
             WHERE org_id = $1 AND (bot_id = $2 OR target_session_id = ANY($3::text[]))`,
            [orgId, row.id, dmSessionIds]
          )
        : await this.db.query<{ id: string }>(
            "SELECT id FROM cc_routines WHERE org_id = $1 AND bot_id = $2",
            [orgId, row.id]
          );
    const routineIds = routineRes.rows.map((r) => r.id);

    if (routineIds.length > 0) {
      this.options.onRoutinesDeleted?.(routineIds);
    }
    if (dmSessionIds.length > 0) {
      this.options.onSessionsDeleted?.(dmSessionIds);
    }

    await this.sandboxManager.removeSandbox?.(row.runtime_space_id, true).catch(() => {});
    if (!this.sandboxManager.removeSandbox) {
      await this.sandboxManager.stopSandbox(row.runtime_space_id).catch(() => {});
    }

    await this.db.transaction(async (tx) => {
      if (routineIds.length > 0) {
        await tx.query("DELETE FROM cc_routines WHERE id = ANY($1::text[])", [routineIds]);
      }
      await tx.query("DELETE FROM cc_bot_inbox WHERE bot_id = $1", [row.id]);
      await tx.query("DELETE FROM cc_bot_decisions WHERE bot_id = $1", [row.id]);
      await tx.query(
        "DELETE FROM cc_session_participants WHERE participant_type = 'bot' AND participant_id = $1",
        [row.id]
      );
      if (dmSessionIds.length > 0) {
        await tx.query(
          `UPDATE cc_user_cloud_preferences
           SET last_active_session_id = NULL, updated_at = NOW()
           WHERE org_id = $1 AND last_active_session_id = ANY($2::text[])`,
          [orgId, dmSessionIds]
        );
      }
      await tx.query("DELETE FROM cc_cloud_sessions WHERE kind = 'bot_dm' AND bot_id = $1", [
        row.id
      ]);
      await tx.query("UPDATE cc_bots SET avatar_asset_id = NULL WHERE id = $1", [row.id]);
      await tx.query("DELETE FROM cc_bot_avatars WHERE bot_id = $1", [row.id]);
      await tx.query("DELETE FROM cc_bots WHERE id = $1", [row.id]);
    });

    await this.audit
      .record({
        orgId,
        actorUserId: actor.userId,
        actorEmail: actor.email || actor.userId,
        action: "bot.delete",
        targetType: "bot",
        targetId: row.id,
        sourceIp: actor.sourceIp,
        result: "success",
        detail: { name: row.name, deletedDmSessions: dmSessionIds.length, deletedRoutines: routineIds.length }
      })
      .catch(() => {});

    return { deleted: true };
  }

  /**
   * 创建多人与多 Bot 加入的同一云端群聊会话。
   * @author ding.shichen
   */
  async createGroupSession(
    orgId: string,
    creator: { userId: string; displayName: string },
    input: {
      title?: string;
      participantUserIds?: string[];
      participantBotIds?: string[];
    }
  ): Promise<SessionSummary> {
    const userIdSet = new Set<string>([
      creator.userId,
      ...(input.participantUserIds ?? []).map((id) => id.trim()).filter(Boolean)
    ]);
    const botIdSet = new Set<string>(
      (input.participantBotIds ?? []).map((id) => id.trim()).filter(Boolean)
    );

    const userIds = Array.from(userIdSet);
    const memberRes = await this.db.query<{ user_id: string; display_name: string }>(
      `SELECT m.user_id, u.display_name
       FROM cc_org_memberships m
       JOIN cc_users u ON u.id = m.user_id
       WHERE m.org_id = $1 AND m.status = 'active' AND u.status = 'active' AND m.user_id = ANY($2::text[])`,
      [orgId, userIds]
    );
    if (memberRes.rows.length !== userIds.length) {
      throw new HttpError(403, "INVALID_PARTICIPANTS", "所选成员不存在或不属于当前组织。");
    }

    const botIds = Array.from(botIdSet);
    let botRows: BotRow[] = [];
    if (botIds.length > 0) {
      const botRes = await this.db.query<BotRow>(
        "SELECT * FROM cc_bots WHERE org_id = $1 AND id = ANY($2::text[])",
        [orgId, botIds]
      );
      if (botRes.rows.length !== botIds.length) {
        throw new HttpError(404, "BOT_NOT_FOUND", "所选 Bot 不存在或不属于当前组织。");
      }
      for (const botRow of botRes.rows) {
        if (!(await this.canUserAccessBot(botRow, creator.userId))) {
          throw new HttpError(403, "BOT_ACCESS_DENIED", "无权将未分享给你的 Bot 加入群聊。");
        }
      }
      botRows = botRes.rows;
    }

    const allNames = [
      ...memberRes.rows.map((u) => u.display_name || u.user_id),
      ...botRows.map((b) => b.name)
    ];
    const resolvedTitle =
      input.title?.trim() ||
      allNames.slice(0, 4).join("、").slice(0, 60) ||
      "群聊";

    const sessionId = newId("sess");
    let createdRow!: ChatSessionRow;

    await this.db.transaction(async (tx) => {
      const sessRes = await tx.query<ChatSessionRow>(
        `INSERT INTO cc_cloud_sessions (
           id, org_id, owner_user_id, title, kind, bot_id,
           session_status, permission_mode, model_id, reasoning_effort,
           space_id, space_status, internal_token_encrypted
         ) VALUES ($1, $2, $3, $4, 'group', NULL, 'idle', 'auto', NULL, NULL, NULL, 'stopped', NULL)
         RETURNING *`,
        [sessionId, orgId, creator.userId, resolvedTitle]
      );
      createdRow = sessRes.rows[0]!;

      for (const uid of userIds) {
        await tx.query(
          `INSERT INTO cc_session_participants (session_id, participant_type, participant_id, added_by_user_id)
           VALUES ($1, 'user', $2, $3)
           ON CONFLICT DO NOTHING`,
          [sessionId, uid, creator.userId]
        );
      }
      for (const bid of botIds) {
        await tx.query(
          `INSERT INTO cc_session_participants (session_id, participant_type, participant_id, added_by_user_id)
           VALUES ($1, 'bot', $2, $3)
           ON CONFLICT DO NOTHING`,
          [sessionId, bid, creator.userId]
        );
      }
    });

    await this.cloudSessionSpaceService
      .recordLastActiveSessionId(orgId, creator.userId, sessionId)
      .catch(() => {});

    return this.buildChatSessionSummary(createdRow, creator.userId);
  }

  /**
   * 增减群聊会话的成员（人或已有 Bot）。
   * @author ding.shichen
   */
  async updateSessionParticipants(
    orgId: string,
    actorUserId: string,
    input: {
      sessionId: string;
      addUserIds?: string[];
      addBotIds?: string[];
      removeParticipant?: { type: "user" | "bot"; id: string };
    }
  ): Promise<SessionSummary> {
    const row = await this.getChatSessionRowOrThrow(input.sessionId);
    if (row.kind !== "group") {
      throw new HttpError(400, "NOT_GROUP_SESSION", "仅群聊支持管理成员名单。");
    }
    await this.assertChatOrSpaceAccess(row.id, { userId: actorUserId, orgId });

    const addUsers = (input.addUserIds ?? []).map((id) => id.trim()).filter(Boolean);
    if (addUsers.length > 0) {
      const checkRes = await this.db.query<{ user_id: string }>(
        `SELECT m.user_id FROM cc_org_memberships m
         JOIN cc_users u ON u.id = m.user_id
         WHERE m.org_id = $1 AND m.status = 'active' AND u.status = 'active' AND m.user_id = ANY($2::text[])`,
        [orgId, addUsers]
      );
      if (checkRes.rows.length !== new Set(addUsers).size) {
        throw new HttpError(403, "INVALID_PARTICIPANTS", "所选成员不存在或不属于当前组织。");
      }
      for (const uid of addUsers) {
        await this.db.query(
          `INSERT INTO cc_session_participants (session_id, participant_type, participant_id, added_by_user_id)
           VALUES ($1, 'user', $2, $3)
           ON CONFLICT DO NOTHING`,
          [row.id, uid, actorUserId]
        );
      }
    }

    const addBots = (input.addBotIds ?? []).map((id) => id.trim()).filter(Boolean);
    if (addBots.length > 0) {
      const checkBotRes = await this.db.query<BotRow>(
        "SELECT * FROM cc_bots WHERE org_id = $1 AND id = ANY($2::text[])",
        [orgId, addBots]
      );
      if (checkBotRes.rows.length !== new Set(addBots).size) {
        throw new HttpError(404, "BOT_NOT_FOUND", "所选 Bot 不存在或不属于当前组织。");
      }
      for (const botRow of checkBotRes.rows) {
        if (!(await this.canUserAccessBot(botRow, actorUserId))) {
          throw new HttpError(403, "BOT_ACCESS_DENIED", "无权将未分享给你的 Bot 加入群聊。");
        }
      }
      for (const bid of addBots) {
        await this.db.query(
          `INSERT INTO cc_session_participants (session_id, participant_type, participant_id, added_by_user_id)
           VALUES ($1, 'bot', $2, $3)
           ON CONFLICT DO NOTHING`,
          [row.id, bid, actorUserId]
        );
      }
    }

    if (input.removeParticipant) {
      const targetType = input.removeParticipant.type;
      const targetId = input.removeParticipant.id.trim();
      const isSelfLeave = targetType === "user" && targetId === actorUserId;

      if (!isSelfLeave) {
        const targetRes = await this.db.query<{ added_by_user_id: string | null }>(
          `SELECT added_by_user_id FROM cc_session_participants
           WHERE session_id = $1 AND participant_type = $2 AND participant_id = $3
           LIMIT 1`,
          [row.id, targetType, targetId]
        );
        const targetRow = targetRes.rows[0];
        if (
          targetRow &&
          row.owner_user_id !== actorUserId &&
          targetRow.added_by_user_id !== actorUserId
        ) {
          throw new HttpError(403, "FORBIDDEN", "仅群创建者或邀请人可请出该成员。");
        }
      }

      await this.db.query(
        `DELETE FROM cc_session_participants
         WHERE session_id = $1 AND participant_type = $2 AND participant_id = $3`,
        [row.id, targetType, targetId]
      );

      if (targetType === "user") {
        this.revokeSessionSubscriber(row.id, targetId);
        await this.db
          .query(
            `UPDATE cc_user_cloud_preferences
             SET last_active_session_id = NULL, updated_at = NOW()
             WHERE org_id = $1 AND user_id = $2 AND last_active_session_id = $3`,
            [orgId, targetId, row.id]
          )
          .catch(() => {});
      } else if (targetType === "bot") {
        const botRes = await this.db.query<BotRow>("SELECT * FROM cc_bots WHERE id = $1 LIMIT 1", [
          targetId
        ]);
        if (botRes.rows[0]) {
          await this.cancelBotWorkInSession(botRes.rows[0], row.id).catch(() => {});
        } else {
          const timerKey = `${targetId}::${row.id}`;
          const pendingTimer = this.coalesceTimers.get(timerKey);
          if (pendingTimer) {
            clearTimeout(pendingTimer);
            this.coalesceTimers.delete(timerKey);
          }
          await this.db
            .query(
              `UPDATE cc_bot_inbox
               SET status = 'done', lease_expires_at = NULL, updated_at = NOW()
               WHERE bot_id = $1 AND session_id = $2 AND status = 'pending'`,
              [targetId, row.id]
            )
            .catch(() => {});
        }
      }
    }

    await this.db.query("UPDATE cc_cloud_sessions SET updated_at = NOW() WHERE id = $1", [row.id]);
    const refreshed = await this.getChatSessionRowOrThrow(row.id);
    return this.buildChatSessionSummary(refreshed, actorUserId);
  }

  async assertChatOrSpaceAccess(
    sessionId: string,
    actor: { userId: string; orgId: string; allowAdminInOrg?: boolean; isAdmin?: boolean }
  ): Promise<ChatSessionRow> {
    const row = await this.getChatSessionRowOrThrow(sessionId);
    if (row.org_id !== actor.orgId) {
      throw new HttpError(403, "SESSION_ACCESS_DENIED", "会话不存在或当前账号无权访问。");
    }
    const ensureBotDmVisible = async (targetRow: ChatSessionRow): Promise<ChatSessionRow> => {
      if (targetRow.kind === "bot_dm" && targetRow.bot_id) {
        const botRes = await this.db.query<BotRow>(
          "SELECT * FROM cc_bots WHERE id = $1 AND org_id = $2",
          [targetRow.bot_id, actor.orgId]
        );
        const bot = botRes.rows[0];
        if (!bot || !(await this.canUserAccessBot(bot, actor.userId))) {
          throw new HttpError(403, "BOT_ACCESS_DENIED", "该 Bot 未向你开放或已取消分享。");
        }
      }
      return targetRow;
    };

    if (row.kind === "group") {
      const memberRes = await this.db.query<{ participant_id: string }>(
        `SELECT participant_id FROM cc_session_participants
         WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2`,
        [row.id, actor.userId]
      );
      if (memberRes.rows[0]) {
        return row;
      }
      throw new HttpError(403, "SESSION_ACCESS_DENIED", "会话不存在或当前账号无权访问。");
    }
    if (row.owner_user_id === actor.userId) {
      return ensureBotDmVisible(row);
    }
    if (actor.allowAdminInOrg && actor.isAdmin) {
      return row;
    }
    if (row.kind === "bot_dm") {
      const memberRes = await this.db.query<{ participant_id: string }>(
        `SELECT participant_id FROM cc_session_participants
         WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2`,
        [row.id, actor.userId]
      );
      if (memberRes.rows[0]) {
        return ensureBotDmVisible(row);
      }
    }
    throw new HttpError(403, "SESSION_ACCESS_DENIED", "会话不存在或当前账号无权访问。");
  }

  private async getChatSessionRowOrThrow(sessionId: string): Promise<ChatSessionRow> {
    const cleanId = assertValidCloudSessionId(sessionId);
    const res = await this.db.query<ChatSessionRow>(
      "SELECT * FROM cc_cloud_sessions WHERE id = $1",
      [cleanId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new HttpError(404, "SESSION_NOT_FOUND", `未找到目标会话：${cleanId}`);
    }
    return row;
  }

  async listParticipants(
    sessionId: string,
    opts?: {
      viewerUserId?: string;
      ownerUserId?: string;
      sessionKind?: ChatSessionRow["kind"];
    }
  ): Promise<SessionParticipant[]> {
    const res = await this.db.query<{
      participant_type: "user" | "bot";
      participant_id: string;
      added_by_user_id: string | null;
      user_name: string | null;
      bot_name: string | null;
      avatar_kind: string | null;
      avatar_preset_id: string | null;
      avatar_color: string | null;
      avatar_asset_id: string | null;
    }>(
      `SELECT p.participant_type, p.participant_id, p.added_by_user_id,
              u.display_name AS user_name,
              b.name AS bot_name,
              b.avatar_kind,
              b.avatar_preset_id,
              b.avatar_color,
              b.avatar_asset_id
       FROM cc_session_participants p
       LEFT JOIN cc_users u ON p.participant_type = 'user' AND u.id = p.participant_id
       LEFT JOIN cc_bots b ON p.participant_type = 'bot' AND b.id = p.participant_id
       WHERE p.session_id = $1
       ORDER BY p.created_at ASC`,
      [sessionId]
    );
    return res.rows
      .filter((r) => Boolean(r.user_name || r.bot_name))
      .map((r) => {
        const isSelfUser =
          r.participant_type === "user" &&
          Boolean(opts?.viewerUserId) &&
          r.participant_id === opts?.viewerUserId;
        const canRemove =
          opts?.sessionKind === "group" &&
          Boolean(opts?.viewerUserId) &&
          !isSelfUser &&
          (opts?.ownerUserId === opts?.viewerUserId ||
            r.added_by_user_id === opts?.viewerUserId);
        return {
          type: r.participant_type,
          id: r.participant_id,
          name: (r.participant_type === "user" ? r.user_name : r.bot_name) || r.participant_id,
          ...(r.participant_type === "bot" ? { avatar: mapBotAvatar(r) } : {}),
          ...(opts?.sessionKind === "group" ? { canRemove } : {})
        };
      });
  }

  async buildChatSessionSummary(
    row: ChatSessionRow,
    viewerUserId: string
  ): Promise<SessionSummary> {
    const [participants, seqRes, unreadRes] = await Promise.all([
      row.kind === "group" || row.kind === "bot_dm"
        ? this.listParticipants(row.id, {
            viewerUserId,
            ownerUserId: row.owner_user_id,
            sessionKind: row.kind
          })
        : Promise.resolve([]),
      this.db.query<{ max_seq: number | null }>(
        "SELECT MAX(seq)::int AS max_seq FROM cc_chat_events WHERE session_id = $1",
        [row.id]
      ),
      this.db.query<{ is_unread: boolean }>(
        `SELECT is_unread FROM cc_session_participants
         WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2`,
        [row.id, viewerUserId]
      )
    ]);

    const isUnread = unreadRes.rows[0]
      ? Boolean(unreadRes.rows[0].is_unread)
      : Boolean(row.is_unread);

    return {
      id: row.id,
      title: row.title || "对话",
      kind: row.kind,
      ...(row.bot_id ? { botId: row.bot_id } : {}),
      ...(row.last_message_preview ? { lastMessagePreview: row.last_message_preview } : {}),
      ...(participants.length > 0 ? { participants } : {}),
      status: "idle",
      permissionMode: row.permission_mode || "auto",
      workspaceRoot: "",
      ...(row.kind !== "bot_dm" && row.kind !== "group" && row.model_id
        ? { modelId: row.model_id }
        : {}),
      ...(row.kind !== "bot_dm" && row.kind !== "group" && row.reasoning_effort
        ? { reasoningEffort: row.reasoning_effort }
        : {}),
      lastSeq: Number(seqRes.rows[0]?.max_seq ?? 0),
      isUnread,
      isPinned: Boolean(row.is_pinned),
      isArchived: Boolean(row.is_archived),
      ...(row.group_id ? { groupId: row.group_id } : {}),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at)
    };
  }

  /**
   * 列出当前用户在组织内可见的全部 Bot 私聊与群聊会话摘要。
   * @author ding.shichen
   */
  async listUserChatSessions(orgId: string, userId: string): Promise<SessionSummary[]> {
    const res = await this.db.query<ChatSessionRow>(
      `SELECT DISTINCT s.*
       FROM cc_cloud_sessions s
       LEFT JOIN cc_session_participants p
         ON p.session_id = s.id AND p.participant_type = 'user' AND p.participant_id = $2
       LEFT JOIN cc_bots b
         ON s.kind = 'bot_dm' AND b.id = s.bot_id
       WHERE s.org_id = $1
         AND (
           (
             s.kind = 'bot_dm'
             AND (s.owner_user_id = $2 OR p.participant_id IS NOT NULL)
             AND b.id IS NOT NULL
             AND (
               b.owner_user_id = $2
               OR b.share_scope = 'org'
               OR (
                 b.share_scope = 'users'
                 AND EXISTS (
                   SELECT 1 FROM cc_bot_shares sh
                   WHERE sh.bot_id = b.id AND sh.user_id = $2
                 )
               )
             )
           )
           OR (s.kind = 'group' AND p.participant_id IS NOT NULL)
         )
       ORDER BY s.updated_at DESC`,
      [orgId, userId]
    );
    return Promise.all(res.rows.map((row) => this.buildChatSessionSummary(row, userId)));
  }

  /**
   * 递归扁平化运行中 Bot 空间的文件目录树，过滤内部目录、长期记忆与技能文件后提取叶子文件清单。
   * @author ding.shichen
   */
  private collectWorkspaceLibraryFiles(
    nodes: readonly WorkspaceTreeNode[],
    botId: string,
    fallbackIso: string,
    out: SessionLibraryFileRecord[] = []
  ): SessionLibraryFileRecord[] {
    for (const node of nodes) {
      if (node.kind === "directory") {
        if (node.children && node.children.length > 0) {
          this.collectWorkspaceLibraryFiles(node.children, botId, fallbackIso, out);
        }
        continue;
      }
      const normPath = normalizeLibraryFilePath(node.path);
      if (!normPath || isExcludedLibraryFilePath(normPath)) continue;
      const name = node.name || normPath.split("/").pop() || normPath;
      const mimeType = inferMimeTypeFromFilename(name);
      out.push({
        fileId: `space_${Buffer.from(normPath, "utf8").toString("base64url").slice(0, 40)}`,
        path: normPath,
        name,
        category: classifyLibraryCategoryFromPath(normPath, mimeType),
        botId,
        mimeType,
        ...(typeof node.size === "number" ? { sizeBytes: node.size } : {}),
        createdAt: fallbackIso
      });
    }
    return out;
  }

  /**
   * 读取 `bot_dm` 或 `group` 会话详情，清空当前成员未读标记，按 `recipientUserId` 过滤拍板短卡片，
   * 并派生当前会话的资料库条目与（仅 `bot_dm` 下的）Bot 基础档案。
   * @author ding.shichen
   */
  async getChatSessionDetail(
    orgId: string,
    userId: string,
    sessionId: string,
    isAdmin = false
  ): Promise<SessionDetail> {
    const row = await this.assertChatOrSpaceAccess(sessionId, {
      userId,
      orgId,
      allowAdminInOrg: true,
      isAdmin
    });

    await this.db.query(
      `UPDATE cc_session_participants
       SET is_unread = FALSE
       WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2`,
      [row.id, userId]
    );
    if (row.owner_user_id === userId && row.is_unread) {
      await this.db.query("UPDATE cc_cloud_sessions SET is_unread = FALSE WHERE id = $1", [row.id]);
    }

    const [summary, events, decRes, botRes] = await Promise.all([
      this.buildChatSessionSummary({ ...row, is_unread: false }, userId),
      this.readChatEventsAfter(row.id, 0, userId),
      this.db.query<DecisionRow>(
        `SELECT * FROM cc_bot_decisions
         WHERE session_id = $1 AND recipient_user_id = $2 AND status = 'pending'
         ORDER BY created_at ASC`,
        [row.id, userId]
      ),
      row.kind === "bot_dm" && row.bot_id
        ? this.db.query<BotRow>("SELECT * FROM cc_bots WHERE id = $1 AND org_id = $2 LIMIT 1", [
            row.bot_id,
            orgId
          ])
        : Promise.resolve({ rows: [] as BotRow[] })
    ]);

    const artifacts: ArtifactRecord[] = [];
    const libraryFileMap = new Map<string, SessionLibraryFileRecord>();
    for (const env of events) {
      if (env.event.type === "artifact.emitted") {
        artifacts.push(env.event.artifact);
      } else if (env.event.type === "bot.file.produced") {
        const normPath = normalizeLibraryFilePath(env.event.file.path);
        if (!normPath || isExcludedLibraryFilePath(normPath)) continue;
        libraryFileMap.set(normPath, {
          ...env.event.file,
          path: normPath
        });
      }
    }

    let botProfile: SessionBotProfile | undefined;
    const dmBot = botRes.rows[0];
    if (row.kind === "bot_dm" && dmBot) {
      botProfile = {
        id: dmBot.id,
        name: dmBot.name,
        avatar: mapBotAvatar(dmBot),
        instructions: dmBot.instructions ?? ""
      };

      // 若该 Bot 沙箱当前正在运行且当前查看者为创建者，同步补全该会话空间下非内部/非记忆文件，避免与群聊/其他会话文件串台
      if (dmBot.owner_user_id === userId) {
        const runningEndpoint = await this.sandboxManager
          .getSandbox(dmBot.runtime_space_id)
          .catch(() => null);
        if (runningEndpoint && runningEndpoint.status === "running" && runningEndpoint.serverUrl) {
          try {
            const [otherProducedRes, treeRes] = await Promise.all([
              this.db.query<{ file_path: string }>(
                `SELECT event_json->'file'->>'path' AS file_path
                 FROM cc_chat_events
                 WHERE session_id <> $1
                   AND event_json->>'type' = 'bot.file.produced'
                   AND event_json->'file'->>'botId' = $2`,
                [row.id, dmBot.id]
              ),
              (async () => {
                const headers: Record<string, string> = { "Content-Type": "application/json" };
                if (runningEndpoint.internalToken) {
                  headers["x-harness-internal-token"] = runningEndpoint.internalToken;
                }
                const rpcRes = await fetch(`${runningEndpoint.serverUrl}/rpc`, {
                  method: "POST",
                  headers,
                  body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: `bot_tree_${row.id}`,
                    method: "workspace.tree",
                    params: { maxDepth: 4 }
                  }),
                  signal: AbortSignal.timeout(1500)
                });
                if (!rpcRes.ok) return [] as WorkspaceTreeNode[];
                const parsed = (await rpcRes.json()) as { result?: WorkspaceTreeNode[] };
                return Array.isArray(parsed.result) ? parsed.result : [];
              })()
            ]);

            const otherSessionPaths = new Set(
              otherProducedRes.rows
                .map((r) => normalizeLibraryFilePath(r.file_path ?? ""))
                .filter(Boolean)
            );
            const fallbackIso = toIso(row.updated_at);
            for (const item of this.collectWorkspaceLibraryFiles(treeRes, dmBot.id, fallbackIso)) {
              if (!libraryFileMap.has(item.path) && !otherSessionPaths.has(item.path)) {
                libraryFileMap.set(item.path, item);
              }
            }
          } catch {
            // 运行中空间探测超时不阻断详情加载
          }
        }
      }
    }

    const environment: EnvironmentInfo = {
      hostLabel: "云端沙箱",
      mode: "sandbox",
      platform: "linux-container",
      workspaceRoots: [],
      activeRoot: "",
      isGitRepo: false,
      vncAvailable: false
    };

    await this.cloudSessionSpaceService
      .recordLastActiveSessionId(orgId, userId, row.id)
      .catch(() => {});

    return {
      session: summary,
      events,
      todos: [],
      diffs: [],
      artifacts,
      libraryFiles: Array.from(libraryFileMap.values()),
      ...(botProfile ? { botProfile } : {}),
      environment,
      pendingDecisions: decRes.rows.map(mapDecisionRow)
    };
  }

  /**
   * 仅限安全预览当前 Bot 私聊或群聊资料库中已产出的文件，严格阻断记忆/内部目录与跨会话文件读取。
   * @author ding.shichen
   */
  async previewChatSessionFile(
    orgId: string,
    userId: string,
    sessionId: string,
    rawPath: string,
    opts: { maxLines?: number; maxBytes?: number; isAdmin?: boolean } = {}
  ): Promise<WorkspaceFilePreviewResult> {
    const row = await this.assertChatOrSpaceAccess(sessionId, {
      userId,
      orgId,
      allowAdminInOrg: true,
      isAdmin: opts.isAdmin
    });

    const normPath = normalizeLibraryFilePath(rawPath);
    if (!normPath || isExcludedLibraryFilePath(rawPath) || isExcludedLibraryFilePath(normPath)) {
      throw new HttpError(403, "FORBIDDEN", "无权查看该文件。");
    }

    const eventsRes = await this.db.query<ChatEventRow>(
      `SELECT session_id, seq, run_id, timestamp, event_json
       FROM cc_chat_events
       WHERE session_id = $1
         AND event_json->>'type' = 'bot.file.produced'
       ORDER BY seq DESC`,
      [row.id]
    );

    let targetBotId: string | undefined;
    for (const evRow of eventsRes.rows) {
      const ev = parseJsonValue<HarnessEvent | null>(evRow.event_json, null);
      if (
        ev?.type === "bot.file.produced" &&
        normalizeLibraryFilePath(ev.file.path) === normPath
      ) {
        targetBotId = ev.file.botId;
        break;
      }
    }

    if (!targetBotId) {
      if (row.kind !== "bot_dm" || !row.bot_id || row.owner_user_id !== userId) {
        throw new HttpError(404, "FILE_NOT_FOUND", "当前会话资料库中不存在该文件。");
      }
      const otherSessionProduced = await this.db.query<{ found: number }>(
        `SELECT 1 AS found
         FROM cc_chat_events
         WHERE session_id <> $1
           AND event_json->>'type' = 'bot.file.produced'
           AND event_json->'file'->>'botId' = $2
           AND event_json->'file'->>'path' = $3
         LIMIT 1`,
        [row.id, row.bot_id, normPath]
      );
      if (otherSessionProduced.rows[0]) {
        throw new HttpError(404, "FILE_NOT_FOUND", "当前会话资料库中不存在该文件。");
      }
      targetBotId = row.bot_id;
    }

    const botRes = await this.db.query<BotRow>(
      "SELECT * FROM cc_bots WHERE id = $1 AND org_id = $2 LIMIT 1",
      [targetBotId, orgId]
    );
    const bot = botRes.rows[0];
    if (!bot) {
      throw new HttpError(404, "BOT_NOT_FOUND", "未找到产出该文件的 Bot。");
    }

    this.markBotActive(bot.runtime_space_id);
    try {
      await this.options.waitForSpaceUpgrade?.(bot.runtime_space_id);
      const endpoint = await this.sandboxManager.ensureSandbox(
        bot.owner_user_id,
        bot.runtime_space_id,
        { enableDesktop: false }
      );
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (endpoint.internalToken) {
        headers["x-harness-internal-token"] = endpoint.internalToken;
      }
      const rpcRes = await fetch(`${endpoint.serverUrl}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `preview_${row.id}`,
          method: "workspace.previewFile",
          params: {
            path: normPath,
            ...(opts.maxLines !== undefined ? { maxLines: opts.maxLines } : {}),
            ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {})
          }
        }),
        signal: AbortSignal.timeout(10_000)
      });
      const payload = (await rpcRes.json().catch(() => ({}))) as {
        result?: WorkspaceFilePreviewResult;
        error?: { message?: string };
      };
      if (!rpcRes.ok || payload.error || !payload.result) {
        throw new HttpError(
          404,
          "FILE_NOT_FOUND",
          payload.error?.message || "无法预览该文件。"
        );
      }
      return payload.result;
    } finally {
      this.markBotIdle(bot.runtime_space_id);
    }
  }

  private async hydrateChatEventSenders(
    envelopes: HarnessEventEnvelope[]
  ): Promise<HarnessEventEnvelope[]> {
    const botIds = new Set<string>();
    for (const env of envelopes) {
      if ("sender" in env.event && env.event.sender?.kind === "bot" && env.event.sender.id) {
        botIds.add(env.event.sender.id);
      }
    }
    if (botIds.size === 0) {
      return envelopes;
    }
    const botRes = await this.db.query<{
      id: string;
      name: string;
      avatar_kind: string | null;
      avatar_preset_id: string | null;
      avatar_color: string | null;
      avatar_asset_id: string | null;
    }>(
      `SELECT id, name, avatar_kind, avatar_preset_id, avatar_color, avatar_asset_id
       FROM cc_bots
       WHERE id = ANY($1::text[])`,
      [Array.from(botIds)]
    );
    const botMap = new Map(botRes.rows.map((r) => [r.id, r]));
    return envelopes.map((env) => {
      if (!("sender" in env.event) || env.event.sender?.kind !== "bot") {
        return env;
      }
      const liveBot = botMap.get(env.event.sender.id);
      if (!liveBot) {
        return env;
      }
      return {
        ...env,
        event: {
          ...env.event,
          sender: {
            ...env.event.sender,
            name: liveBot.name,
            avatar: mapBotAvatar(liveBot)
          }
        }
      };
    });
  }

  async readChatEventsAfter(
    sessionId: string,
    afterSeq: number,
    viewerUserId: string
  ): Promise<HarnessEventEnvelope[]> {
    const res = await this.db.query<ChatEventRow>(
      `SELECT * FROM cc_chat_events
       WHERE session_id = $1 AND seq > $2
       ORDER BY seq ASC`,
      [sessionId, Math.max(0, afterSeq)]
    );
    const out: HarnessEventEnvelope[] = [];
    for (const r of res.rows) {
      const event = parseJsonValue<HarnessEvent | null>(r.event_json, null);
      if (!event) continue;
      const env: HarnessEventEnvelope = {
        seq: Number(r.seq),
        sessionId: r.session_id,
        runId: r.run_id,
        timestamp: toIso(r.timestamp),
        event
      };
      if (isEventVisibleToUser(env, viewerUserId)) {
        out.push(env);
      }
    }
    return this.hydrateChatEventSenders(out);
  }

  private async appendChatEvent(
    sessionId: string,
    runId: string,
    event: HarnessEvent,
    opts: {
      previewText?: string;
      senderUserId?: string;
    } = {}
  ): Promise<HarnessEventEnvelope> {
    let seq = 1;
    const nowIso = new Date().toISOString();

    await this.db.transaction(async (tx) => {
      const maxRes = await tx.query<{ max_seq: number | null }>(
        "SELECT COALESCE(MAX(seq), 0)::int AS max_seq FROM cc_chat_events WHERE session_id = $1",
        [sessionId]
      );
      seq = Number(maxRes.rows[0]?.max_seq ?? 0) + 1;

      await tx.query(
        `INSERT INTO cc_chat_events (session_id, seq, run_id, timestamp, event_json)
         VALUES ($1, $2, $3, $4::timestamptz, $5::jsonb)`,
        [sessionId, seq, runId, nowIso, JSON.stringify(event)]
      );

      if (opts.previewText !== undefined && opts.previewText.trim()) {
        await tx.query(
          `UPDATE cc_cloud_sessions
           SET last_message_preview = $1,
               last_active_at = NOW(),
               updated_at = NOW()
           WHERE id = $2`,
          [opts.previewText.trim(), sessionId]
        );
      } else {
        await tx.query(
          `UPDATE cc_cloud_sessions SET last_active_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [sessionId]
        );
      }

      if (opts.previewText !== undefined && opts.previewText.trim()) {
        if (opts.senderUserId) {
          await tx.query(
            `UPDATE cc_session_participants
             SET is_unread = CASE WHEN participant_id = $2 THEN FALSE ELSE TRUE END
             WHERE session_id = $1 AND participant_type = 'user'`,
            [sessionId, opts.senderUserId]
          );
        } else {
          await tx.query(
            `UPDATE cc_session_participants
             SET is_unread = TRUE
             WHERE session_id = $1 AND participant_type = 'user'`,
            [sessionId]
          );
        }
      }
    });

    const envelope: HarnessEventEnvelope = {
      seq,
      sessionId,
      runId,
      timestamp: nowIso,
      event
    };
    this.bus.emit(`session:${sessionId}`, envelope);
    await this.db
      .publishChannel?.(
        "th_cp_events",
        JSON.stringify({
          type: "chat_event",
          sourceInstanceId: this.instanceId,
          sessionId,
          seq
        })
      )
      .catch(() => {});
    return envelope;
  }

  /**
   * 在 Bot 私聊或群聊中发送用户消息：写入权威会话流，经点名/职责路由入收件箱并异步唤醒。
   * @author ding.shichen
   */
  async sendChatMessage(
    orgId: string,
    sender: { userId: string; displayName: string },
    input: {
      sessionId: string;
      content: string;
      attachments?: AttachmentRef[];
    }
  ): Promise<{ runId: string; accepted: boolean }> {
    const row = await this.assertChatOrSpaceAccess(input.sessionId, {
      userId: sender.userId,
      orgId
    });
    const text = input.content.trim();
    if (!text && (!input.attachments || input.attachments.length === 0)) {
      throw new HttpError(400, "EMPTY_MESSAGE", "消息内容不能为空。");
    }

    const runId = newId("run");
    const messageId = newId("msg");
    const preview =
      row.kind === "group"
        ? formatMessagePreview(text || "[附件]", sender.displayName)
        : formatMessagePreview(text || "[附件]");

    await this.appendChatEvent(
      row.id,
      runId,
      {
        type: "message.user",
        messageId,
        content: input.content,
        attachments: input.attachments ?? [],
        sender: {
          kind: "user",
          id: sender.userId,
          name: sender.displayName
        }
      },
      {
        previewText: preview,
        senderUserId: sender.userId
      }
    );

    let targetBotIds: string[] = [];
    let sessionBots: BotRow[] = [];
    let humanNames: string[] = [];
    const hintsByBot = new Map<string, string[]>();
    let lastPromptingBotId: string | undefined;

    if (row.kind === "bot_dm" && row.bot_id) {
      const botRes = await this.db.query<BotRow>("SELECT * FROM cc_bots WHERE id = $1 LIMIT 1", [
        row.bot_id
      ]);
      sessionBots = botRes.rows;
      targetBotIds = [row.bot_id];
    } else if (row.kind === "group") {
      const [botParticipants, humanParticipants, activeRoutinesRes, recentCompletedRes] =
        await Promise.all([
          this.db.query<BotRow>(
            `SELECT b.*
             FROM cc_session_participants p
             JOIN cc_bots b ON b.id = p.participant_id
             WHERE p.session_id = $1 AND p.participant_type = 'bot'`,
            [row.id]
          ),
          this.db.query<{ display_name: string }>(
            `SELECT u.display_name
             FROM cc_session_participants p
             JOIN cc_users u ON u.id = p.participant_id
             WHERE p.session_id = $1 AND p.participant_type = 'user'`,
            [row.id]
          ),
          this.db.query<{ bot_id: string; name: string; prompt: string }>(
            `SELECT bot_id, name, prompt
             FROM cc_routines
             WHERE org_id = $1 AND target_session_id = $2 AND enabled = TRUE AND bot_id IS NOT NULL`,
            [orgId, row.id]
          ),
          this.db.query<ChatEventRow>(
            `SELECT *
             FROM cc_chat_events
             WHERE session_id = $1
             ORDER BY seq DESC
             LIMIT 10`,
            [row.id]
          )
        ]);

      for (const r of activeRoutinesRes.rows) {
        const list = hintsByBot.get(r.bot_id) ?? [];
        list.push(`${r.name} ${r.prompt}`);
        hintsByBot.set(r.bot_id, list);
      }

      for (const evRow of recentCompletedRes.rows) {
        const ev = parseJsonValue<HarnessEvent | null>(evRow.event_json, null);
        if (ev?.type === "message.completed") {
          if (
            ev.sender?.kind === "bot" &&
            ev.sender.id &&
            (ev.content.includes("你想取消哪一条") || ev.content.includes("要取消哪一条"))
          ) {
            lastPromptingBotId = ev.sender.id;
          }
          break;
        }
      }

      sessionBots = botParticipants.rows;
      humanNames = humanParticipants.rows.map((u) => u.display_name);
    }

    // 带外口头叫停：直接取消对应 Bot 的在途调用或待处理收件箱，避免排队等待正在跑的任务结束
    const botNames = sessionBots.map((b) => b.name);
    if (isBotStopDirective(text, botNames)) {
      if (row.kind === "bot_dm" && row.bot_id) {
        const bot = sessionBots[0];
        if (bot) {
          const outcome = await this.cancelBotWorkInSession(bot, row.id);
          if (outcome.failedReason) {
            await this.emitBotNotice(row.id, runId, bot, outcome.failedReason, "abort_failed");
          } else if (outcome.cancelledCount > 0) {
            await this.emitBotShortReply(row.id, runId, bot, "好的，先停下了。", false);
          } else {
            await this.emitBotShortReply(row.id, runId, bot, "当前没有正在处理的事项。", false);
          }
        }
        await this.cloudSessionSpaceService
          .recordLastActiveSessionId(orgId, sender.userId, row.id)
          .catch(() => {});
        return { runId, accepted: true };
      }

      if (row.kind === "group") {
        const addressed = extractExplicitlyAddressedBots({
          content: text,
          bots: sessionBots.map((b) => ({
            id: b.id,
            name: b.name,
            instructions: b.instructions
          })),
          humanNames
        });

        // 仅 @ 了人类成员而未 @ Bot 时，所有 Bot 保持沉默
        if (addressed.mentionedHumanCount > 0 && addressed.mentionedBotIds.length === 0) {
          await this.cloudSessionSpaceService
            .recordLastActiveSessionId(orgId, sender.userId, row.id)
            .catch(() => {});
          return { runId, accepted: true };
        }

        const explicitBotIds =
          addressed.mentionedBotIds.length > 0
            ? addressed.mentionedBotIds
            : addressed.namedBotIds;

        if (explicitBotIds.length > 0) {
          for (const targetId of explicitBotIds) {
            const bot = sessionBots.find((b) => b.id === targetId);
            if (!bot) continue;
            const outcome = await this.cancelBotWorkInSession(bot, row.id);
            if (outcome.failedReason) {
              await this.emitBotNotice(row.id, runId, bot, outcome.failedReason, "abort_failed");
            } else if (outcome.cancelledCount > 0) {
              await this.emitBotShortReply(row.id, runId, bot, "好的，先停下了。", true);
            } else {
              await this.emitBotShortReply(row.id, runId, bot, "当前没有正在处理的事项。", true);
            }
          }
          await this.cloudSessionSpaceService
            .recordLastActiveSessionId(orgId, sender.userId, row.id)
            .catch(() => {});
          return { runId, accepted: true };
        }

        // 未显式点名时：仅当群里唯一有 1 个忙碌 Bot（或唯一 1 个由本人触发的忙碌 Bot）才直接叫停
        const busy = await this.findBusyBotsInSession(row.id, sessionBots);
        if (busy.length === 0) {
          await this.cloudSessionSpaceService
            .recordLastActiveSessionId(orgId, sender.userId, row.id)
            .catch(() => {});
          return { runId, accepted: true };
        }
        let singleTarget: BotRow | undefined;
        if (busy.length === 1) {
          singleTarget = busy[0]!.bot;
        } else {
          const ownBusy = busy.filter((b) => b.triggerUserIds.has(sender.userId));
          if (ownBusy.length === 1) {
            singleTarget = ownBusy[0]!.bot;
          }
        }
        if (singleTarget) {
          const outcome = await this.cancelBotWorkInSession(singleTarget, row.id);
          if (outcome.failedReason) {
            await this.emitBotNotice(row.id, runId, singleTarget, outcome.failedReason, "abort_failed");
          } else if (outcome.cancelledCount > 0) {
            await this.emitBotShortReply(row.id, runId, singleTarget, "好的，先停下了。", true);
          }
        } else {
          await this.emitBotNotice(
            row.id,
            runId,
            undefined,
            "当前有多个 Bot 正在处理，请 @ 具体名字后再叫停。",
            "abort_failed"
          );
        }
        await this.cloudSessionSpaceService
          .recordLastActiveSessionId(orgId, sender.userId, row.id)
          .catch(() => {});
        return { runId, accepted: true };
      }
    }

    if (row.kind === "group") {
      targetBotIds = routeGroupMessageToBots({
        content: text,
        bots: sessionBots.map((b) => ({
          id: b.id,
          name: b.name,
          instructions: b.instructions,
          activeRoutineHints: hintsByBot.get(b.id)
        })),
        humanNames,
        lastPromptingBotId
      });
    }

    for (const botId of targetBotIds) {
      await this.db.query(
        `INSERT INTO cc_bot_inbox (
           id, org_id, bot_id, session_id, trigger_user_id, kind, payload_json, status
         ) VALUES ($1, $2, $3, $4, $5, 'message', $6::jsonb, 'pending')`,
        [
          newId("inb"),
          orgId,
          botId,
          row.id,
          sender.userId,
          JSON.stringify({
            content: text,
            senderName: sender.displayName,
            senderUserId: sender.userId
          })
        ]
      );
      this.scheduleDrain(botId, row.id, this.coalesceWindowMs);
    }

    await this.cloudSessionSpaceService
      .recordLastActiveSessionId(orgId, sender.userId, row.id)
      .catch(() => {});

    return { runId, accepted: true };
  }

  private async emitBotShortReply(
    sessionId: string,
    runId: string,
    bot: Pick<
      BotRow,
      "id" | "name" | "avatar_kind" | "avatar_preset_id" | "avatar_color" | "avatar_asset_id"
    >,
    content: string,
    isGroup: boolean
  ): Promise<void> {
    const clean = content.trim();
    if (!clean) return;
    const preview = isGroup
      ? formatMessagePreview(clean, bot.name)
      : formatMessagePreview(clean);
    await this.appendChatEvent(
      sessionId,
      runId,
      {
        type: "message.completed",
        messageId: newId("msg"),
        content: clean,
        sender: {
          kind: "bot",
          id: bot.id,
          name: bot.name,
          avatar: mapBotAvatar(bot)
        }
      },
      { previewText: preview }
    );
  }

  private async emitBotNotice(
    sessionId: string,
    runId: string,
    bot: Pick<BotRow, "id" | "name"> | undefined,
    content: string,
    reason: "delivery_failed" | "run_failed" | "decision_timeout" | "abort_failed"
  ): Promise<void> {
    await this.appendChatEvent(sessionId, runId, {
      type: "bot.notice",
      noticeId: newId("ntc"),
      ...(bot ? { botId: bot.id, botName: bot.name } : {}),
      content,
      reason
    }).catch(() => {});
  }

  private async findBusyBotsInSession(
    sessionId: string,
    sessionBots: BotRow[]
  ): Promise<Array<{ bot: BotRow; triggerUserIds: Set<string> }>> {
    const byBotId = new Map<string, Set<string>>();
    for (const handle of this.activeInvocations.values()) {
      if (handle.sessionId !== sessionId || handle.aborted) continue;
      let users = byBotId.get(handle.botId);
      if (!users) {
        users = new Set();
        byBotId.set(handle.botId, users);
      }
      if (handle.triggerUserId) users.add(handle.triggerUserId);
    }

    const pendingRes = await this.db
      .query<{ bot_id: string; trigger_user_id: string | null }>(
        `SELECT bot_id, trigger_user_id FROM cc_bot_inbox
         WHERE session_id = $1 AND status IN ('pending', 'processing')`,
        [sessionId]
      )
      .catch(() => ({ rows: [] as Array<{ bot_id: string; trigger_user_id: string | null }> }));
    for (const r of pendingRes.rows) {
      let users = byBotId.get(r.bot_id);
      if (!users) {
        users = new Set();
        byBotId.set(r.bot_id, users);
      }
      if (r.trigger_user_id) users.add(r.trigger_user_id);
    }

    const out: Array<{ bot: BotRow; triggerUserIds: Set<string> }> = [];
    for (const bot of sessionBots) {
      const users = byBotId.get(bot.id);
      if (users) {
        out.push({ bot, triggerUserIds: users });
      }
    }
    return out;
  }

  /**
   * 取消指定会话内某个 Bot 的待处理收件箱与正在执行的沙箱调用，并广播 idle 收尾活动状态。
   * 不会修改未决拍板卡片的批复状态。
   * @author ding.shichen
   */
  async cancelBotWorkInSession(
    bot: Pick<BotRow, "id" | "name" | "runtime_space_id">,
    sessionId: string,
    invocationIdFilter?: string
  ): Promise<{ cancelledCount: number; abortedInvocationIds: string[]; failedReason?: string }> {
    if (!invocationIdFilter) {
      const timerKey = `${bot.id}::${sessionId}`;
      const pendingTimer = this.coalesceTimers.get(timerKey);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        this.coalesceTimers.delete(timerKey);
      }
    }

    const pendingRes = invocationIdFilter
      ? await this.db
          .query<{ id: string }>(
            `UPDATE cc_bot_inbox
             SET status = 'done', lease_expires_at = NULL, updated_at = NOW()
             WHERE bot_id = $1 AND session_id = $2 AND status = 'pending' AND invocation_id = $3
             RETURNING id`,
            [bot.id, sessionId, invocationIdFilter]
          )
          .catch(() => ({ rows: [] as Array<{ id: string }> }))
      : await this.db
          .query<{ id: string }>(
            `UPDATE cc_bot_inbox
             SET status = 'done', lease_expires_at = NULL, updated_at = NOW()
             WHERE bot_id = $1 AND session_id = $2 AND status = 'pending'
             RETURNING id`,
            [bot.id, sessionId]
          )
          .catch(() => ({ rows: [] as Array<{ id: string }> }));

    let cancelledCount = pendingRes.rows.length;
    const abortedInvocationIds: string[] = [];
    let failedReason: string | undefined;

    const matchedHandles = Array.from(this.activeInvocations.values()).filter((h) => {
      if (h.aborted) return false;
      if (h.botId !== bot.id || h.sessionId !== sessionId) return false;
      if (invocationIdFilter && h.invocationId !== invocationIdFilter) return false;
      return true;
    });

    for (const handle of matchedHandles) {
      handle.aborted = true;
      cancelledCount += 1;
      abortedInvocationIds.push(handle.invocationId);

      if (handle.inboxIds.length > 0) {
        await this.db
          .query(
            "UPDATE cc_bot_inbox SET status = 'done', lease_expires_at = NULL, updated_at = NOW() WHERE id = ANY($1::text[])",
            [handle.inboxIds]
          )
          .catch(() => {});
      }

      try {
        const endpoint =
          handle.endpoint ??
          (await this.sandboxManager.getSandbox(handle.runtimeSpaceId).catch(() => null));
        if (endpoint && endpoint.status !== "stopped" && endpoint.serverUrl) {
          const headers: Record<string, string> = {
            "Content-Type": "application/json"
          };
          if (endpoint.internalToken) {
            headers["x-harness-internal-token"] = endpoint.internalToken;
          }
          const abortRes = await fetch(`${endpoint.serverUrl}/internal/bot-invoke/abort`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              invocationId: handle.invocationId,
              sessionId,
              botId: bot.id
            }),
            signal: AbortSignal.timeout(5_000)
          });
          if (!abortRes.ok) {
            failedReason = "未能确认停止当前任务，已拦截本次结果送回。";
          } else {
            (await abortRes.json().catch(() => null)) as InternalBotAbortResponse | null;
          }
        }
      } catch {
        failedReason = "未能确认停止当前任务，已拦截本次结果送回。";
      } finally {
        handle.abortController.abort();
      }

      if (handle.showActivity && !handle.idleEmitted) {
        handle.idleEmitted = true;
        await this.appendChatEvent(sessionId, handle.invocationId, {
          type: "bot.activity",
          botId: bot.id,
          botName: bot.name,
          invocationId: handle.invocationId,
          state: "idle"
        }).catch(() => {});
      }
    }

    return {
      cancelledCount,
      abortedInvocationIds,
      ...(failedReason ? { failedReason } : {})
    };
  }

  /**
   * 响应工作台「停止」按钮（`session.abort`）：真取消正在办事的 Bot 调用并返回短确认结果。
   * @author ding.shichen
   */
  async abortChatSession(
    orgId: string,
    actor: { userId: string; displayName: string },
    input: { sessionId: string; botId?: string; invocationId?: string }
  ): Promise<{ aborted: boolean; abortedBotIds?: string[]; reason?: string }> {
    const row = await this.assertChatOrSpaceAccess(input.sessionId, {
      userId: actor.userId,
      orgId
    });
    const runId = newId("abort");
    const reqBotId = input.botId?.trim();
    const reqInvocationId = input.invocationId?.trim();

    if (row.kind === "bot_dm" && row.bot_id) {
      if (reqBotId && reqBotId !== row.bot_id) {
        return { aborted: false, reason: "该 Bot 不在当前对话中。" };
      }
      const botRes = await this.db.query<BotRow>("SELECT * FROM cc_bots WHERE id = $1 LIMIT 1", [
        row.bot_id
      ]);
      const bot = botRes.rows[0];
      if (!bot) {
        return { aborted: false, reason: "未找到对应的 Bot。" };
      }
      const outcome = await this.cancelBotWorkInSession(bot, row.id, reqInvocationId);
      if (outcome.failedReason) {
        await this.emitBotNotice(row.id, runId, bot, outcome.failedReason, "abort_failed");
        return { aborted: false, reason: outcome.failedReason };
      }
      if (outcome.cancelledCount === 0) {
        return { aborted: false, reason: "当前没有正在处理的事项。" };
      }
      await this.emitBotShortReply(row.id, runId, bot, "好的，先停下了。", false);
      return { aborted: true, abortedBotIds: [bot.id] };
    }

    if (row.kind === "group") {
      const botParticipantsRes = await this.db.query<BotRow>(
        `SELECT b.*
         FROM cc_session_participants p
         JOIN cc_bots b ON b.id = p.participant_id
         WHERE p.session_id = $1 AND p.participant_type = 'bot'`,
        [row.id]
      );
      const groupBots = botParticipantsRes.rows;

      let targetBots: BotRow[] = [];
      if (reqBotId) {
        const matched = groupBots.find((b) => b.id === reqBotId);
        if (!matched) {
          return { aborted: false, reason: "该 Bot 不在当前群聊中。" };
        }
        targetBots = [matched];
      } else if (reqInvocationId) {
        const handle = this.activeInvocations.get(reqInvocationId);
        const matched = handle ? groupBots.find((b) => b.id === handle.botId) : undefined;
        if (!matched) {
          return { aborted: false, reason: "当前没有正在处理的事项。" };
        }
        targetBots = [matched];
      } else {
        const busy = await this.findBusyBotsInSession(row.id, groupBots);
        if (busy.length === 0) {
          return { aborted: false, reason: "当前没有正在处理的事项。" };
        }
        if (busy.length === 1) {
          targetBots = [busy[0]!.bot];
        } else {
          const ownBusy = busy.filter((b) => b.triggerUserIds.has(actor.userId));
          if (ownBusy.length === 1) {
            targetBots = [ownBusy[0]!.bot];
          } else {
            return {
              aborted: false,
              reason: "当前有多个 Bot 正在处理，请指定要停止的 Bot。"
            };
          }
        }
      }

      const abortedBotIds: string[] = [];
      let totalCancelled = 0;
      let firstFailure: string | undefined;

      for (const bot of targetBots) {
        const outcome = await this.cancelBotWorkInSession(bot, row.id, reqInvocationId);
        totalCancelled += outcome.cancelledCount;
        if (outcome.failedReason) {
          firstFailure = firstFailure ?? outcome.failedReason;
          await this.emitBotNotice(row.id, runId, bot, outcome.failedReason, "abort_failed");
        } else if (outcome.cancelledCount > 0) {
          abortedBotIds.push(bot.id);
          await this.emitBotShortReply(row.id, runId, bot, "好的，先停下了。", true);
        }
      }

      if (firstFailure && abortedBotIds.length === 0) {
        return { aborted: false, reason: firstFailure };
      }
      if (totalCancelled === 0) {
        return { aborted: false, reason: "当前没有正在处理的事项。" };
      }
      return { aborted: abortedBotIds.length > 0, abortedBotIds };
    }

    return { aborted: false, reason: "当前会话不支持停止 Bot。" };
  }

  /**
   * 到期例行任务或稍后跟进写入收件箱后再唤醒原会话，不直接抢跑或新建孤立会话。
   * @author ding.shichen
   */
  async enqueueRoutineDue(input: {
    routineId: string;
    orgId: string;
    ownerUserId: string;
    botId: string;
    targetSessionId: string;
    name: string;
    prompt: string;
    oneShot?: boolean;
  }): Promise<{ sessionId: string; runId: string }> {
    const runId = newId("rtnrun");
    const [botExists, sessExists] = await Promise.all([
      this.db.query<{ id: string }>(
        "SELECT id FROM cc_bots WHERE id = $1 AND org_id = $2 LIMIT 1",
        [input.botId, input.orgId]
      ),
      this.db.query<{ id: string }>(
        "SELECT id FROM cc_cloud_sessions WHERE id = $1 AND org_id = $2 LIMIT 1",
        [input.targetSessionId, input.orgId]
      )
    ]);
    if (!botExists.rows[0] || !sessExists.rows[0]) {
      return { sessionId: input.targetSessionId, runId };
    }
    await this.db.query(
      `INSERT INTO cc_bot_inbox (
         id, org_id, bot_id, session_id, trigger_user_id, kind, payload_json, status
       ) VALUES ($1, $2, $3, $4, $5, 'routine_due', $6::jsonb, 'pending')`,
      [
        newId("inb"),
        input.orgId,
        input.botId,
        input.targetSessionId,
        input.ownerUserId,
        JSON.stringify({
          routineId: input.routineId,
          routineName: input.name,
          prompt: input.prompt
        })
      ]
    );

    if (input.oneShot) {
      await this.db.query(
        `UPDATE cc_routines
         SET enabled = FALSE, last_run_at = NOW(), last_status = 'success', updated_at = NOW()
         WHERE id = $1`,
        [input.routineId]
      );
    } else {
      await this.db.query(
        `UPDATE cc_routines
         SET last_run_at = NOW(), last_status = 'success', updated_at = NOW()
         WHERE id = $1`,
        [input.routineId]
      );
    }

    this.scheduleDrain(input.botId, input.targetSessionId, 20);
    return { sessionId: input.targetSessionId, runId };
  }

  /**
   * 目标决策人答复非阻塞拍板短卡片，将恢复指令入队收件箱续跑对应 `invocationId`。
   * @author ding.shichen
   */
  async resolveBotDecision(
    orgId: string,
    actorUserId: string,
    input: {
      sessionId: string;
      decisionId: string;
      resolution: "approved" | "rejected";
    }
  ): Promise<{ resolved: boolean }> {
    const res = await this.db.query<DecisionRow>(
      `SELECT * FROM cc_bot_decisions
       WHERE id = $1 AND session_id = $2 AND org_id = $3`,
      [input.decisionId.trim(), input.sessionId.trim(), orgId]
    );
    const dec = res.rows[0];
    if (!dec) {
      throw new HttpError(404, "DECISION_NOT_FOUND", "未找到该待确认项。");
    }
    if (dec.recipient_user_id !== actorUserId) {
      throw new HttpError(403, "FORBIDDEN", "仅目标决策人可处理该确认卡片。");
    }
    if (dec.status !== "pending") {
      return { resolved: true };
    }

    await this.db.query(
      `UPDATE cc_bot_decisions
       SET status = $1, updated_at = NOW()
       WHERE id = $2`,
      [input.resolution, dec.id]
    );

    await this.appendChatEvent(dec.session_id, dec.invocation_id, {
      type: "bot.decision.resolved",
      decisionId: dec.id,
      resolution: input.resolution
    });

    await this.db.query(
      `INSERT INTO cc_bot_inbox (
         id, org_id, bot_id, session_id, trigger_user_id, invocation_id, kind, payload_json, status
       ) VALUES ($1, $2, $3, $4, $5, $6, 'decision_resume', $7::jsonb, 'pending')`,
      [
        newId("inb"),
        orgId,
        dec.bot_id,
        dec.session_id,
        actorUserId,
        dec.invocation_id,
        JSON.stringify({
          decisionId: dec.id,
          resolution: input.resolution
        })
      ]
    );

    this.scheduleDrain(dec.bot_id, dec.session_id, 10);
    return { resolved: true };
  }

  private scheduleDrain(botId: string, sessionId: string, delayMs: number): void {
    if (this.closed || this.draining) return;
    const key = `${botId}::${sessionId}`;
    if (this.coalesceTimers.has(key)) {
      return;
    }
    const timer = setTimeout(() => {
      this.coalesceTimers.delete(key);
      void this.drainBotSessionInbox(botId, sessionId).catch((err) => {
        console.error(`[CloudBotService] Drain failed for ${key}:`, err);
      });
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.coalesceTimers.set(key, timer);
  }

  private markBotActive(runtimeSpaceId: string): void {
    const existingTimer = this.idleTimers.get(runtimeSpaceId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.idleTimers.delete(runtimeSpaceId);
    }
    this.activeBotRuns.set(runtimeSpaceId, (this.activeBotRuns.get(runtimeSpaceId) ?? 0) + 1);
  }

  private markBotIdle(runtimeSpaceId: string): void {
    const next = Math.max(0, (this.activeBotRuns.get(runtimeSpaceId) ?? 1) - 1);
    if (next > 0) {
      this.activeBotRuns.set(runtimeSpaceId, next);
      return;
    }
    this.activeBotRuns.delete(runtimeSpaceId);
    if (this.closed || this.draining) return;

    const timer = setTimeout(() => {
      this.idleTimers.delete(runtimeSpaceId);
      if ((this.activeBotRuns.get(runtimeSpaceId) ?? 0) === 0) {
        void this.sandboxManager.stopSandbox(runtimeSpaceId).catch(() => {});
      }
    }, this.idleSleepMs);
    timer.unref?.();
    this.idleTimers.set(runtimeSpaceId, timer);
  }

  private async drainBotSessionInbox(botId: string, sessionId: string): Promise<void> {
    if (this.closed || this.draining) return;
    const key = `${botId}::${sessionId}`;
    if (this.activeDrains.has(key)) {
      return;
    }
    this.activeDrains.add(key);

    const runPromise = (async () => {
      try {
        while (!this.closed && !this.draining) {
          const claimed = await this.claimNextBatch(botId, sessionId);
          if (claimed.length === 0) {
            break;
          }
          await this.processClaimedBatch(botId, sessionId, claimed);
        }
      } finally {
        this.activeDrains.delete(key);
        // 检查期间是否又有新入队条目
        if (!this.closed && !this.draining) {
          const remain = await this.db
            .query<{ id: string }>(
              `SELECT id FROM cc_bot_inbox
               WHERE bot_id = $1 AND session_id = $2 AND status = 'pending'
               LIMIT 1`,
              [botId, sessionId]
            )
            .catch(() => ({ rows: [] }));
          if (remain.rows.length > 0 && !this.closed && !this.draining) {
            this.scheduleDrain(botId, sessionId, 20);
          }
        }
      }
    })();

    this.activeDrainPromises.add(runPromise);
    try {
      await runPromise;
    } finally {
      this.activeDrainPromises.delete(runPromise);
    }
  }

  /**
   * 从收件箱取走下一批待消费事件：
   * - `decision_resume` 单条独立恢复原 `invocation_id`；
   * - `routine_due` 单条独立唤醒；
   * - 短时间内连续多条 `message` 自动合并为一次唤醒。
   * 使用 `FOR UPDATE SKIP LOCKED` 与实例归属标记保证蓝绿双实例并发下绝不重复认领同一批任务。
   * @author ding.shichen
   */
  private async claimNextBatch(botId: string, sessionId: string): Promise<InboxRow[]> {
    return this.db.transaction(async (tx) => {
      const pendingRes = await tx.query<InboxRow>(
        `SELECT * FROM cc_bot_inbox
         WHERE bot_id = $1
           AND session_id = $2
           AND (status = 'pending' OR (status = 'processing' AND (lease_expires_at IS NULL OR lease_expires_at < NOW())))
           AND available_at <= NOW()
         ORDER BY created_at ASC
         LIMIT 10
         FOR UPDATE SKIP LOCKED`,
        [botId, sessionId]
      );
      const first = pendingRes.rows[0];
      if (!first) return [];

      let batch: InboxRow[];
      if (first.kind === "message") {
        batch = [];
        for (const row of pendingRes.rows) {
          if (row.kind !== "message") break;
          batch.push(row);
        }
      } else {
        batch = [first];
      }

      const ids = batch.map((b) => b.id);
      const leaseIso = new Date(Date.now() + this.leaseDurationMs).toISOString();
      await tx.query(
        `UPDATE cc_bot_inbox
         SET status = 'processing',
             attempt_count = attempt_count + 1,
             lease_expires_at = $1::timestamptz,
             worker_instance_id = $2,
             updated_at = NOW()
         WHERE id = ANY($3::text[])`,
        [leaseIso, this.instanceId, ids]
      );

      return batch;
    });
  }

  private async processClaimedBatch(
    botId: string,
    sessionId: string,
    batch: InboxRow[]
  ): Promise<void> {
    const first = batch[0]!;
    const ids = batch.map((b) => b.id);

    const [botRes, sessRes] = await Promise.all([
      this.db.query<BotRow>("SELECT * FROM cc_bots WHERE id = $1", [botId]),
      this.db.query<ChatSessionRow>("SELECT * FROM cc_cloud_sessions WHERE id = $1", [sessionId])
    ]);
    const bot = botRes.rows[0];
    const sess = sessRes.rows[0];
    if (!bot || !sess) {
      await this.db.query("UPDATE cc_bot_inbox SET status = 'done', updated_at = NOW() WHERE id = ANY($1::text[])", [
        ids
      ]);
      return;
    }

    const isBotStillInGroup = async (): Promise<boolean> => {
      if (sess.kind !== "group") return true;
      const memberCheck = await this.db.query<{ participant_id: string }>(
        `SELECT participant_id FROM cc_session_participants
         WHERE session_id = $1 AND participant_type = 'bot' AND participant_id = $2
         LIMIT 1`,
        [sess.id, bot.id]
      );
      return Boolean(memberCheck.rows[0]);
    };

    if (!(await isBotStillInGroup())) {
      await this.db.query("UPDATE cc_bot_inbox SET status = 'done', updated_at = NOW() WHERE id = ANY($1::text[])", [
        ids
      ]);
      return;
    }

    const triggerUserId = first.trigger_user_id || sess.owner_user_id || bot.owner_user_id;
    const invocationId =
      first.kind === "decision_resume" && first.invocation_id
        ? first.invocation_id
        : newId("inv");

    let incomingText = "";
    let resumeDecision: InternalBotInvokeRequest["resumeDecision"];
    if (first.kind === "message") {
      const mergedParts = batch.map((item) => {
        const p = parseJsonValue<{ content?: string; senderName?: string }>(item.payload_json, {});
        const txt = (p.content ?? "").trim();
        if (sess.kind === "group" && p.senderName) {
          return `[${p.senderName}]: ${txt}`;
        }
        return txt;
      });
      incomingText = mergedParts.filter(Boolean).join("\n");
    } else if (first.kind === "routine_due") {
      const p = parseJsonValue<{ routineName?: string; prompt?: string }>(first.payload_json, {});
      incomingText = p.prompt?.trim() || p.routineName?.trim() || "请执行例行检查。";
    } else if (first.kind === "decision_resume") {
      const p = parseJsonValue<{ decisionId: string; resolution: "approved" | "rejected" }>(
        first.payload_json,
        { decisionId: "", resolution: "rejected" }
      );
      resumeDecision = {
        decisionId: p.decisionId,
        resolution: p.resolution
      };
    }

    const history =
      first.kind === "onboarding"
        ? []
        : await this.loadRecentSessionHistory(sessionId, first.kind === "message" ? batch.length : 0);

    const showActivity = first.kind !== "routine_due";
    if (showActivity) {
      await this.appendChatEvent(sess.id, invocationId, {
        type: "bot.activity",
        botId: bot.id,
        botName: bot.name,
        invocationId,
        state: first.kind === "decision_resume" ? "working" : "thinking"
      }).catch(() => {});
    }

    const emitBotReply = async (replyText: string) => {
      const clean = replyText.trim();
      if (!clean) return;
      const preview =
        sess.kind === "group"
          ? formatMessagePreview(clean, bot.name)
          : formatMessagePreview(clean);
      await this.appendChatEvent(
        sess.id,
        invocationId,
        {
          type: "message.completed",
          messageId: newId("msg"),
          content: clean,
          sender: {
            kind: "bot",
            id: bot.id,
            name: bot.name,
            avatar: mapBotAvatar(bot)
          }
        },
        {
          previewText: preview
        }
      );
    };

    const dmUserId = sess.kind === "bot_dm" ? sess.owner_user_id : null;
    const memoryScopeType = sess.kind === "group" ? "group_session" : "user_dm";
    const memoryScopeId = sess.kind === "group" ? sess.id : (dmUserId || bot.owner_user_id);
    const memoryScopeKey =
      sess.kind === "group" ? `group_${sess.id}` : `user_${memoryScopeId}`;
    const scopedMemory = await this.readScopedBotMemory(
      bot.id,
      memoryScopeType,
      memoryScopeId,
      sess.kind === "bot_dm" && memoryScopeId === bot.owner_user_id
        ? (bot.memory_content ?? "")
        : undefined
    );

    let quickReplyDelivered = false;
    let emittedSideEffect = false;

    const releaseBotRun = this.options.lifecycle?.trackBotRun();
    const leaseHeartbeat = setInterval(() => {
      const nextLeaseIso = new Date(Date.now() + this.leaseDurationMs).toISOString();
      void this.db
        .query(
          `UPDATE cc_bot_inbox
           SET lease_expires_at = $1::timestamptz, updated_at = NOW()
           WHERE id = ANY($2::text[]) AND status = 'processing' AND worker_instance_id = $3`,
          [nextLeaseIso, ids, this.instanceId]
        )
        .catch(() => {});
    }, this.leaseRenewIntervalMs);
    leaseHeartbeat.unref?.();

    const abortController = new AbortController();
    const handle: ActiveBotInvocationHandle = {
      invocationId,
      botId: bot.id,
      botName: bot.name,
      sessionId: sess.id,
      runtimeSpaceId: bot.runtime_space_id,
      triggerUserId,
      triggerKind: first.kind,
      inboxIds: ids,
      showActivity,
      startedAt: Date.now(),
      abortController,
      aborted: false,
      idleEmitted: false
    };
    this.activeInvocations.set(invocationId, handle);

    this.markBotActive(bot.runtime_space_id);
    try {
      const activeRoutines =
        first.kind === "onboarding"
          ? undefined
          : await this.listActiveSessionBotRoutines(bot.org_id, bot.id, sess.id);
      const botModelConfig = this.options.resolveBotModelConfig
        ? await this.options.resolveBotModelConfig(bot.org_id)
        : { modelId: await this.options.resolveBotModelId(bot.org_id) };
      if (handle.aborted || abortController.signal.aborted) {
        await this.db
          .query(
            "UPDATE cc_bot_inbox SET status = 'done', lease_expires_at = NULL, updated_at = NOW() WHERE id = ANY($1::text[])",
            [ids]
          )
          .catch(() => {});
        return;
      }
      const invokePayload: InternalBotInvokeRequest = {
        invocationId,
        sessionId,
        sessionKind: sess.kind === "group" ? "group" : "bot_dm",
        botId: bot.id,
        botName: bot.name,
        instructions: bot.instructions ?? "",
        memoryContent: scopedMemory,
        memoryScopeKey,
        triggerKind: first.kind,
        modelId: botModelConfig.modelId,
        ...(botModelConfig.reasoningEffort
          ? { reasoningEffort: botModelConfig.reasoningEffort }
          : {}),
        history,
        incomingText,
        ...(activeRoutines && activeRoutines.length > 0 ? { activeRoutines } : {}),
        ...(resumeDecision ? { resumeDecision } : {})
      };

      const response = await this.invokeSandboxWithRecovery(bot, triggerUserId, invokePayload, {
        signal: abortController.signal,
        isAborted: () => handle.aborted || abortController.signal.aborted,
        onEndpointResolved: (ep) => {
          handle.endpoint = ep;
        },
        hasEmittedSideEffect: () => emittedSideEffect,
        onQuickReply: async (content) => {
          if (handle.aborted || abortController.signal.aborted) return;
          if (quickReplyDelivered || !content.trim()) return;
          quickReplyDelivered = true;
          emittedSideEffect = true;
          await emitBotReply(content);
        },
        onActivityChange: async (state) => {
          if (!showActivity || handle.aborted || abortController.signal.aborted) return;
          await this.appendChatEvent(sess.id, invocationId, {
            type: "bot.activity",
            botId: bot.id,
            botName: bot.name,
            invocationId,
            state
          }).catch(() => {});
        }
      });

      // 调用期间被用户叫停、或 Bot/会话被删除、或 Bot 被请出群聊，都不再写回结果
      if (handle.aborted || abortController.signal.aborted || response.status === "aborted") {
        await this.db
          .query(
            "UPDATE cc_bot_inbox SET status = 'done', lease_expires_at = NULL, updated_at = NOW() WHERE id = ANY($1::text[])",
            [ids]
          )
          .catch(() => {});
        return;
      }

      const [stillBot, stillSess] = await Promise.all([
        this.db.query<{ id: string }>("SELECT id FROM cc_bots WHERE id = $1 LIMIT 1", [bot.id]),
        this.db.query<{ id: string }>("SELECT id FROM cc_cloud_sessions WHERE id = $1 LIMIT 1", [
          sess.id
        ])
      ]);
      if (!stillBot.rows[0] || !stillSess.rows[0] || !(await isBotStillInGroup())) {
        await this.db
          .query(
            "UPDATE cc_bot_inbox SET status = 'done', lease_expires_at = NULL, updated_at = NOW() WHERE id = ANY($1::text[])",
            [ids]
          )
          .catch(() => {});
        return;
      }

      // 1. 若在对话中取消了此前口头约定的定时或跟进，先停用对应 Routine 并撤销未执行调度
      let cancelFailureReply: string | undefined;
      if (response.cancelledRoutineIds && response.cancelledRoutineIds.length > 0) {
        try {
          const cancelRes = await this.disableCancelledBotRoutines(
            bot,
            sess.id,
            response.cancelledRoutineIds
          );
          if (cancelRes.disabledIds.length === 0) {
            cancelFailureReply =
              cancelRes.alreadyInactiveIds.length > 0
                ? "这条约定已经结束了，不会再触发。"
                : "没找到这条待执行的约定，暂时无法取消。";
          }
        } catch {
          cancelFailureReply = "取消这条约定失败，请稍后再试。";
        }
      }

      // 2. 若有口头约定的例行任务或稍后跟进，直接落入现有 Routines
      if (response.scheduledRoutines.length > 0) {
        await this.persistScheduledBotRoutines(
          bot,
          sess.id,
          triggerUserId,
          response.scheduledRoutines
        );
      }

      // 3. 若静默提取出了新增长期记忆，按「Bot + 私聊人 / 群聊」作用域静默写回（不发任何通知事件）
      if (response.updatedMemoryContent !== undefined) {
        await this.upsertScopedBotMemory(
          bot.id,
          memoryScopeType,
          memoryScopeId,
          response.updatedMemoryContent
        );
        if (sess.kind === "bot_dm" && memoryScopeId === bot.owner_user_id) {
          await this.db.query(
            "UPDATE cc_bots SET memory_content = $1, updated_at = NOW() WHERE id = $2",
            [response.updatedMemoryContent, bot.id]
          );
        }
      }

      // 4. 若需要人拍板，生成短卡片（绑定目标决策人）
      if (response.status === "decision_requested" && response.decision) {
        if (!quickReplyDelivered && response.quickReplyContent?.trim()) {
          quickReplyDelivered = true;
          await emitBotReply(response.quickReplyContent);
        }
        const decisionId = newId("dec");
        const decInsert = await this.db.query<DecisionRow>(
          `INSERT INTO cc_bot_decisions (
             id, org_id, session_id, bot_id, bot_name, invocation_id,
             recipient_user_id, action_summary, consequence, status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending')
           RETURNING *`,
          [
            decisionId,
            bot.org_id,
            sess.id,
            bot.id,
            bot.name,
            invocationId,
            triggerUserId,
            response.decision.actionSummary,
            response.decision.consequence
          ]
        );
        const card = mapDecisionRow(decInsert.rows[0]!);
        await this.appendChatEvent(sess.id, invocationId, {
          type: "bot.decision.requested",
          decision: card
        });
      } else if (response.status === "completed") {
        if (cancelFailureReply && response.scheduledRoutines.length === 0) {
          await emitBotReply(cancelFailureReply);
        } else {
          if (!quickReplyDelivered && response.quickReplyContent?.trim()) {
            quickReplyDelivered = true;
            await emitBotReply(response.quickReplyContent);
          }
          if (response.replyContent?.trim()) {
            await emitBotReply(response.replyContent);
          }
          if (response.artifacts && response.artifacts.length > 0) {
            for (const artifact of response.artifacts) {
              await this.appendChatEvent(sess.id, invocationId, {
                type: "artifact.emitted",
                artifact
              });
            }
          }
          if (response.producedFiles && response.producedFiles.length > 0) {
            for (const file of response.producedFiles) {
              const normPath = normalizeLibraryFilePath(file.path);
              if (!normPath || isExcludedLibraryFilePath(normPath)) continue;
              await this.appendChatEvent(sess.id, invocationId, {
                type: "bot.file.produced",
                file: {
                  ...file,
                  path: normPath,
                  botId: bot.id
                }
              });
            }
          }
        }
      }

      await this.db.query(
        "UPDATE cc_bot_inbox SET status = 'done', lease_expires_at = NULL, updated_at = NOW() WHERE id = ANY($1::text[])",
        [ids]
      );
    } catch (err) {
      if (handle.aborted || abortController.signal.aborted || isAbortError(err)) {
        await this.db
          .query(
            "UPDATE cc_bot_inbox SET status = 'done', lease_expires_at = NULL, updated_at = NOW() WHERE id = ANY($1::text[])",
            [ids]
          )
          .catch(() => {});
        return;
      }
      const stillBot = await this.db
        .query<{ id: string }>("SELECT id FROM cc_bots WHERE id = $1 LIMIT 1", [bot.id])
        .catch(() => ({ rows: [] }));
      if (!stillBot.rows[0]) {
        return;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      await this.db.query(
        `UPDATE cc_bot_inbox
         SET status = 'failed',
             lease_expires_at = NULL,
             last_error = $1,
             updated_at = NOW()
         WHERE id = ANY($2::text[])`,
        [errMsg, ids]
      );

      // 仅在真正失败时向原对话补一句简短克制的中文提醒
      const shortNotice =
        errMsg.includes("未配置可用的 Bot 运行模型") || errMsg.includes("未配置已启用的模型")
          ? "当前尚未配置可用的 Bot 运行模型，请在中控管理台配置供应商与 Bot 运行模型。"
          : errMsg.includes("Bot 运行模型已停用")
            ? "中控配置的 Bot 运行模型已停用，请在中控管理台重新指定。"
            : `${bot.name}刚才处理未完成，稍后再试一次即可。`;
      await this.appendChatEvent(sess.id, invocationId, {
        type: "bot.notice",
        noticeId: newId("ntc"),
        botId: bot.id,
        botName: bot.name,
        content: shortNotice,
        reason: "run_failed"
      }).catch(() => {});
    } finally {
      clearInterval(leaseHeartbeat);
      releaseBotRun?.();
      this.activeInvocations.delete(invocationId);
      if (showActivity && !handle.idleEmitted) {
        handle.idleEmitted = true;
        await this.appendChatEvent(sess.id, invocationId, {
          type: "bot.activity",
          botId: bot.id,
          botName: bot.name,
          invocationId,
          state: "idle"
        }).catch(() => {});
      }
      this.markBotIdle(bot.runtime_space_id);
    }
  }

  /**
   * 按需拉起无虚拟桌面沙箱执行；流式接收先发快回与工作状态更新，若未发出结果前沙箱不可达则静默重建重试一次。
   * 支持外部取消信号，在取消时立即中止请求且不触发重试。
   * @author ding.shichen
   */
  private async invokeSandboxWithRecovery(
    bot: BotRow,
    actorUserId: string,
    payload: InternalBotInvokeRequest,
    callbacks?: {
      signal?: AbortSignal;
      isAborted?: () => boolean;
      onEndpointResolved?: (endpoint: SandboxEndpointInfo) => void;
      hasEmittedSideEffect?: () => boolean;
      onQuickReply?: (content: string) => Promise<void>;
      onActivityChange?: (state: "thinking" | "working") => Promise<void>;
    }
  ): Promise<InternalBotInvokeResponse> {
    const checkAborted = () => Boolean(callbacks?.isAborted?.() || callbacks?.signal?.aborted);
    const callOnce = async (forceRecreate: boolean): Promise<InternalBotInvokeResponse> => {
      if (checkAborted()) {
        return { status: "aborted", scheduledRoutines: [] };
      }
      if (forceRecreate) {
        await this.sandboxManager.stopSandbox(bot.runtime_space_id).catch(() => {});
        if (checkAborted()) {
          return { status: "aborted", scheduledRoutines: [] };
        }
      }
      await this.options.waitForSpaceUpgrade?.(bot.runtime_space_id);
      const endpoint: SandboxEndpointInfo = await this.sandboxManager.ensureSandbox(
        bot.owner_user_id,
        bot.runtime_space_id,
        { enableDesktop: false }
      );
      callbacks?.onEndpointResolved?.(endpoint);
      if (checkAborted()) {
        return { status: "aborted", scheduledRoutines: [] };
      }
      const runtimeCtxB64 = await this.options.buildRuntimeContextHeader(
        bot.org_id,
        actorUserId,
        bot.runtime_space_id,
        { requiredModelId: payload.modelId }
      );
      if (checkAborted()) {
        return { status: "aborted", scheduledRoutines: [] };
      }
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/x-ndjson, application/json",
        "x-harness-runtime-context": runtimeCtxB64
      };
      if (endpoint.internalToken) {
        headers["x-harness-internal-token"] = endpoint.internalToken;
      }

      const res = await fetch(`${endpoint.serverUrl}/internal/bot-invoke`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: callbacks?.signal
      });
      if (checkAborted()) {
        return { status: "aborted", scheduledRoutines: [] };
      }
      if (res.status === 503) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
        if (errBody.code === "SANDBOX_DRAINING") {
          const drainErr = new Error(errBody.error || "沙箱正在平滑升级，请稍候。") as Error & {
            code?: string;
          };
          drainErr.code = "SANDBOX_DRAINING";
          throw drainErr;
        }
        throw new Error(errBody.error || `Bot runtime error (${res.status})`);
      }
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `Bot runtime error (${res.status})`);
      }

      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("application/x-ndjson") && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let finalResponse: InternalBotInvokeResponse | null = null;
        let streamError: string | null = null;

        const handleLine = async (rawLine: string) => {
          if (checkAborted()) return;
          const trimmed = rawLine.trim();
          if (!trimmed) return;
          const evt = JSON.parse(trimmed) as {
            type?: string;
            content?: string;
            state?: "thinking" | "working";
            response?: InternalBotInvokeResponse;
            error?: string;
          };
          if (evt.type === "quick_reply" && typeof evt.content === "string") {
            await callbacks?.onQuickReply?.(evt.content);
          } else if (
            evt.type === "activity" &&
            (evt.state === "thinking" || evt.state === "working")
          ) {
            await callbacks?.onActivityChange?.(evt.state);
          } else if (evt.type === "result" && evt.response) {
            finalResponse = evt.response;
          } else if (evt.type === "error") {
            streamError = evt.error || "Bot runtime stream error";
          }
        };

        while (true) {
          if (checkAborted()) {
            await reader.cancel().catch(() => {});
            return { status: "aborted", scheduledRoutines: [] };
          }
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nlIdx = buffer.indexOf("\n");
          while (nlIdx >= 0) {
            const line = buffer.slice(0, nlIdx);
            buffer = buffer.slice(nlIdx + 1);
            await handleLine(line);
            if (checkAborted()) {
              await reader.cancel().catch(() => {});
              return { status: "aborted", scheduledRoutines: [] };
            }
            nlIdx = buffer.indexOf("\n");
          }
        }
        buffer += decoder.decode();
        if (checkAborted()) {
          return { status: "aborted", scheduledRoutines: [] };
        }
        if (buffer.trim()) {
          await handleLine(buffer);
        }
        if (checkAborted()) {
          return { status: "aborted", scheduledRoutines: [] };
        }
        if (streamError) {
          throw new Error(streamError);
        }
        if (!finalResponse) {
          throw new Error("Bot runtime stream ended without result");
        }
        return finalResponse;
      }

      return (await res.json()) as InternalBotInvokeResponse;
    };

    try {
      return await callOnce(false);
    } catch (firstErr) {
      if (checkAborted() || isAbortError(firstErr)) {
        return { status: "aborted", scheduledRoutines: [] };
      }
      const code = (firstErr as { code?: string } | null)?.code;
      if (code === "SANDBOX_DRAINING" && !callbacks?.hasEmittedSideEffect?.()) {
        await this.options.waitForSpaceUpgrade?.(bot.runtime_space_id);
        await new Promise((r) => setTimeout(r, 400));
        return callOnce(false);
      }
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      // 已发送过先行快回或属于模型/配额业务错误时，不再重启沙箱重跑以免重复回话
      if (
        callbacks?.hasEmittedSideEffect?.() ||
        msg.includes("Bot 运行模型") ||
        msg.includes("未配置已启用的模型") ||
        msg.includes("Quota") ||
        msg.includes("配额")
      ) {
        throw firstErr;
      }
      return callOnce(true);
    }
  }

  private async loadRecentSessionHistory(
    sessionId: string,
    excludeTrailingUserCount: number
  ): Promise<InternalBotHistoryMessage[]> {
    const res = await this.db.query<ChatEventRow>(
      `SELECT * FROM cc_chat_events
       WHERE session_id = $1
       ORDER BY seq DESC
       LIMIT 36`,
      [sessionId]
    );
    const ordered = [...res.rows].reverse();
    const history: InternalBotHistoryMessage[] = [];
    for (const r of ordered) {
      const ev = parseJsonValue<HarnessEvent | null>(r.event_json, null);
      if (ev?.type === "message.user") {
        history.push({ role: "user", content: ev.content, sender: ev.sender });
      } else if (ev?.type === "message.completed") {
        history.push({ role: "assistant", content: ev.content, sender: ev.sender });
      }
    }
    if (excludeTrailingUserCount > 0) {
      let remaining = excludeTrailingUserCount;
      for (let i = history.length - 1; i >= 0 && remaining > 0; i -= 1) {
        if (history[i]!.role === "user") {
          history.splice(i, 1);
          remaining -= 1;
        }
      }
    }
    return history.slice(-20);
  }

  /**
   * 将 Bot 口头答应的定时或稍后跟进直接写入现有例行任务表（`cc_routines`）并同步注册调度。
   * @author ding.shichen
   */
  private async persistScheduledBotRoutines(
    bot: BotRow,
    sessionId: string,
    ownerUserId: string,
    specs: ScheduledBotRoutineSpec[]
  ): Promise<void> {
    const routineSpaceKey = `rtn_${bot.org_id}_${ownerUserId}`;
    for (const spec of specs) {
      const routineId = newId("rtn");
      const runAtIso =
        spec.runAt ||
        (!spec.scheduleCron && spec.delayMinutes
          ? new Date(Date.now() + Math.round(spec.delayMinutes * 60_000)).toISOString()
          : undefined);
      const oneShot = Boolean(!spec.scheduleCron && runAtIso);

      await this.db.query(
        `INSERT INTO cc_routines (
           id, org_id, workspace_id, session_id, owner_user_id,
           name, prompt, schedule_cron, run_at, one_shot,
           bot_id, target_session_id, webhook_enabled, enabled, last_status
         ) VALUES (
           $1, $2, NULL, $3, $4,
           $5, $6, $7, $8::timestamptz, $9,
           $10, $11, FALSE, TRUE, 'idle'
         )`,
        [
          routineId,
          bot.org_id,
          routineSpaceKey,
          ownerUserId,
          spec.name,
          spec.prompt,
          spec.scheduleCron ?? null,
          runAtIso ?? null,
          oneShot,
          bot.id,
          sessionId
        ]
      );

      const routineDef: RoutineDefinition = {
        id: routineId,
        name: spec.name,
        prompt: spec.prompt,
        ...(spec.scheduleCron ? { scheduleCron: spec.scheduleCron } : {}),
        ...(runAtIso ? { runAt: runAtIso } : {}),
        oneShot,
        botId: bot.id,
        targetSessionId: sessionId,
        webhookEnabled: false,
        enabled: true,
        workspaceId: routineSpaceKey,
        lastStatus: "idle"
      };

      await this.options.onRoutineCreated?.(bot.org_id, ownerUserId, routineDef);
    }
  }

  /**
   * 列出当前会话里该 Bot 仍处于启用状态的口头定时或跟进任务，用于对话内精确识别与澄清。
   * @author ding.shichen
   */
  private async listActiveSessionBotRoutines(
    orgId: string,
    botId: string,
    sessionId: string
  ): Promise<ActiveBotRoutineSummary[]> {
    const res = await this.db.query<{
      id: string;
      name: string;
      prompt: string;
      schedule_cron: string | null;
      run_at: unknown;
      one_shot: boolean;
    }>(
      `SELECT id, name, prompt, schedule_cron, run_at, one_shot
       FROM cc_routines
       WHERE org_id = $1
         AND bot_id = $2
         AND target_session_id = $3
         AND enabled = TRUE
       ORDER BY created_at ASC, id ASC`,
      [orgId, botId, sessionId]
    );
    return res.rows.map((r) => {
      const runAtIso =
        r.run_at instanceof Date
          ? r.run_at.toISOString()
          : typeof r.run_at === "string" && r.run_at
            ? r.run_at
            : undefined;
      return {
        id: r.id,
        name: r.name,
        prompt: r.prompt ?? "",
        ...(r.schedule_cron ? { scheduleCron: r.schedule_cron } : {}),
        ...(runAtIso ? { runAt: runAtIso } : {}),
        oneShot: Boolean(r.one_shot)
      };
    });
  }

  /**
   * 停用对话中已口头取消的 Bot 例行任务，清理尚未消费的 `routine_due` 收件箱消息并卸载内存调度器定时器。
   * @author ding.shichen
   */
  private async disableCancelledBotRoutines(
    bot: BotRow,
    sessionId: string,
    routineIds: string[]
  ): Promise<{ disabledIds: string[]; alreadyInactiveIds: string[]; missingIds: string[] }> {
    const uniqueIds = Array.from(
      new Set(routineIds.map((id) => id.trim()).filter(Boolean))
    );
    if (uniqueIds.length === 0) {
      return { disabledIds: [], alreadyInactiveIds: [], missingIds: [] };
    }

    const existingRes = await this.db.query<{ id: string; enabled: boolean }>(
      `SELECT id, enabled
       FROM cc_routines
       WHERE id = ANY($1::text[])
         AND org_id = $2
         AND bot_id = $3
         AND target_session_id = $4`,
      [uniqueIds, bot.org_id, bot.id, sessionId]
    );
    const existingById = new Map(existingRes.rows.map((r) => [r.id, Boolean(r.enabled)]));
    const toDisable: string[] = [];
    const alreadyInactiveIds: string[] = [];
    const missingIds: string[] = [];

    for (const id of uniqueIds) {
      if (!existingById.has(id)) {
        missingIds.push(id);
      } else if (existingById.get(id)) {
        toDisable.push(id);
      } else {
        alreadyInactiveIds.push(id);
      }
    }

    const stopSet = new Set([...toDisable, ...alreadyInactiveIds]);
    let disabledIds: string[] = [];

    if (stopSet.size > 0) {
      await this.db.transaction(async (tx) => {
        if (toDisable.length > 0) {
          const updRes = await tx.query<{ id: string }>(
            `UPDATE cc_routines
             SET enabled = FALSE, updated_at = NOW()
             WHERE id = ANY($1::text[])
               AND org_id = $2
               AND bot_id = $3
               AND target_session_id = $4
               AND enabled = TRUE
             RETURNING id`,
            [toDisable, bot.org_id, bot.id, sessionId]
          );
          disabledIds = updRes.rows.map((r) => r.id);
        }

        const pendingInboxRes = await tx.query<{ id: string; payload_json: unknown }>(
          `SELECT id, payload_json
           FROM cc_bot_inbox
           WHERE org_id = $1
             AND bot_id = $2
             AND session_id = $3
             AND kind = 'routine_due'
             AND status = 'pending'`,
          [bot.org_id, bot.id, sessionId]
        );
        const inboxIdsToCancel = pendingInboxRes.rows
          .filter((row) => {
            const payload = parseJsonValue<{ routineId?: string }>(row.payload_json, {});
            return Boolean(payload.routineId && stopSet.has(payload.routineId));
          })
          .map((row) => row.id);
        if (inboxIdsToCancel.length > 0) {
          await tx.query(
            `UPDATE cc_bot_inbox
             SET status = 'done', lease_expires_at = NULL, updated_at = NOW()
             WHERE id = ANY($1::text[])`,
            [inboxIdsToCancel]
          );
        }
      });

      const allStoppedIds = Array.from(new Set([...disabledIds, ...alreadyInactiveIds]));
      if (allStoppedIds.length > 0) {
        (this.options.onRoutinesDisabled ?? this.options.onRoutinesDeleted)?.(allStoppedIds);
      }
    }

    return { disabledIds, alreadyInactiveIds, missingIds };
  }

  /**
   * 检查等待过久仍未答复的拍板短卡片，仅发送一次简短中文提醒。
   * @author ding.shichen
   */
  async checkOverdueDecisions(): Promise<number> {
    const cutoffIso = new Date(Date.now() - this.decisionReminderAfterMs).toISOString();
    const overdueRes = await this.db.query<DecisionRow>(
      `SELECT * FROM cc_bot_decisions
       WHERE status = 'pending'
         AND reminded_at IS NULL
         AND created_at <= $1::timestamptz`,
      [cutoffIso]
    );
    let reminded = 0;
    for (const dec of overdueRes.rows) {
      const updated = await this.db.query<{ id: string }>(
        "UPDATE cc_bot_decisions SET reminded_at = NOW(), updated_at = NOW() WHERE id = $1 AND status = 'pending' AND reminded_at IS NULL RETURNING id",
        [dec.id]
      );
      if (!updated.rows[0]) continue;
      await this.appendChatEvent(dec.session_id, dec.invocation_id, {
        type: "bot.notice",
        noticeId: newId("ntc"),
        botId: dec.bot_id,
        botName: dec.bot_name,
        content: `「${dec.action_summary}」仍在等待确认，处理后将继续执行。`,
        recipientUserId: dec.recipient_user_id,
        reason: "decision_timeout"
      }).catch(() => {});
      reminded += 1;
    }
    return reminded;
  }
}
