import crypto from "node:crypto";
import path from "node:path";
import {
  classifyLibraryCategoryFromPath,
  inferMimeTypeFromFilename,
  isExcludedLibraryFilePath,
  normalizeLibraryFilePath,
  type BotTicketAttention,
  type BotTicketCard,
  type BotTicketDetail,
  type McpServerConfig,
  type ReasoningEffort,
  type RoutineDefinition
} from "@tracking-harness/protocol";
import {
  buildCandidateCard,
  buildFollowupRelay,
  buildWorkerAttentionRelay,
  buildWorkerLaunchMessage,
  buildWorkerReportRelay,
  canRetry,
  checkedImText,
  createInternalPolicy,
  createInternalScope,
  Engine,
  followupOwners,
  formatWorkerInputText,
  IM_WORDS,
  key,
  latestReport,
  liveTicket,
  NOTE_WORDS,
  preview,
  runningAssignment,
  SaAckSchema,
  SaHandbackSchema,
  SaMemoryUpdateSchema,
  SaReadSchema,
  SaReplySchema,
  SaReportSchema,
  SaRoutineCancelSchema,
  SaRoutineScheduleSchema,
  SaRouteSchema,
  SaThreadFollowSchema,
  SaThreadUnrelatedSchema,
  SaThreadUnsubscribeSchema,
  SaTicketIdSchema,
  SaTicketNoteSchema,
  sanitizeShortName,
  ticketCardState,
  UserError,
  type Candidate,
  type Repositories,
  type SandboxCloudConnection,
  type SandboxRouterConnectionHint,
  type SandboxStagedAttachment,
  type SuperagentFactEvent,
  type SuperagentTokenRefreshRequest,
  type SuperagentTokenRefreshResponse,
  type SuperagentToolCallRequest,
  type Ticket,
  type Trigger,
  type TriggerDisposition
} from "@tracking-harness/superagent-core";
import type { ControlPlaneDatabase } from "../db/client.js";
import { HttpError, newId } from "../errors.js";
import type { ControlPlaneLifecycleController } from "../lifecycle-controller.js";
import type { ISandboxLifecycleManager } from "../sandbox-manager.js";
import type { AuditService } from "../services/audit-service.js";
import type { BrowserLeaseRow, BrowserPoolService } from "../services/browser-pool-manager.js";
import type { CloudSessionSpaceService } from "../services/cloud-session-space-service.js";
import { BotDirectoryService } from "../chat/bot-directory-service.js";
import { ChatEventStore } from "../chat/chat-event-store.js";
import { CHAT_ATTACHMENT_PATH_RE, ChatSessionService } from "../chat/chat-session-service.js";
import { isBotDisabled, parseJsonValue, type BotRow } from "../chat/types.js";
import { SuperagentEffectsQueue } from "./effects.js";
import { SuperagentOutboxService } from "./outbox.js";
import {
  createPgSuperagentRepositories,
  extractQueryable,
  hydrateTickets,
  type TicketRow
} from "./pg-repositories.js";
import { readSuperagentResource } from "./resources.js";
import { SuperagentSandboxClient } from "./sandbox-client.js";
import { verifySuperagentCallbackToken } from "./types.js";
import {
  buildChatTriggersForMessage,
  createChatChannelDeliverer
} from "./sources/chat-source.js";
import {
  buildRoutineTrigger,
  cancelSuperagentRoutine,
  scheduleSuperagentRoutine,
  type RoutineDuePayload
} from "./sources/routine-source.js";

/**
 * 中控 Super-agent 总编排器：
 * - 统一对外暴露 Bot 目录、聊天会话、话题、任务工单与实时事件服务；
 * - 驱动所有 Bot 的纯领域 Engine、Passes 推进循环、持久 Effects 队列与 Outbox 保序发送；
 * - 承接沙箱内 Router / Worker 的领域工具回调与执行事实回传。
 * @author ding.shichen
 */
export interface SuperagentOrchestratorOptions {
  instanceId?: string;
  lifecycle?: ControlPlaneLifecycleController;
  browserPoolService?: BrowserPoolService;
  callbackSecret: string;
  resolveControlPlaneCallbackUrl: () => string;
  buildRuntimeContextHeader: (
    orgId: string,
    userId: string,
    workspaceId: string,
    opts?: {
      requiredModelId?: string;
      allowCloudConnections?: boolean;
      cloudConnectionUserId?: string;
    }
  ) => Promise<string>;
  /** 供沙箱内运行中的 Bot Router/Worker 按需安全续期短期 LLM 执行令牌。 */
  issueBotExecutionToken?: (input: {
    orgId: string;
    userId: string;
    workspaceId: string;
    allowCloudConnections: boolean;
    cloudConnectionUserId?: string;
  }) => Promise<SuperagentTokenRefreshResponse>;
  resolveUserCloudConnections?: (orgId: string, userId: string) => Promise<McpServerConfig[]>;
  resolveOwnerCloudConnectionHints?: (
    orgId: string,
    userId: string
  ) => Promise<SandboxRouterConnectionHint[]>;
  resolveBotRoleModels: (orgId: string) => Promise<{
    router: { modelId: string; reasoningEffort?: ReasoningEffort };
    worker: { modelId: string; reasoningEffort?: ReasoningEffort };
    maxWorkers: number;
  }>;
  waitForSpaceUpgrade?: (spaceId: string) => Promise<void>;
  onRoutineCreated?: (
    orgId: string,
    ownerUserId: string,
    routine: RoutineDefinition
  ) => Promise<void> | void;
  onRoutinesDisabled?: (routineIds: string[]) => void;
  onRoutinesDeleted?: (routineIds: string[]) => void;
  onSessionsDeleted?: (sessionIds: string[]) => void;
  passIntervalMs?: number;
  effectPollIntervalMs?: number;
  idleSleepMs?: number;
  /** 待你回答超期未回复提醒阈值毫秒数；未配置或 <= 0 时不自动提醒。 */
  attentionReminderAfterMs?: number;
}

export class SuperagentOrchestrator {
  readonly eventStore: ChatEventStore;
  readonly botDirectory: BotDirectoryService;
  readonly chatSessions: ChatSessionService;
  readonly effects: SuperagentEffectsQueue;
  readonly outbox: SuperagentOutboxService;
  readonly sandboxClient: SuperagentSandboxClient;
  readonly callbackSecret: string;

  private readonly reposByBot = new Map<string, Repositories>();
  private readonly enginesByBot = new Map<string, Engine>();
  private passTimer: ReturnType<typeof setInterval> | null = null;
  private attentionReminderTimer: ReturnType<typeof setInterval> | null = null;
  private readonly attentionObservedAt = new Map<string, number>();
  private readonly remindedAttentionIds = new Set<string>();
  private passInFlight = false;
  private passRequestedAgain = false;
  private closed = false;
  private draining = false;

  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly sandboxManager: ISandboxLifecycleManager,
    private readonly cloudSessionSpaceService: CloudSessionSpaceService,
    private readonly audit: AuditService,
    private readonly options: SuperagentOrchestratorOptions
  ) {
    this.callbackSecret = options.callbackSecret;
    this.eventStore = new ChatEventStore(db, { instanceId: options.instanceId });
    this.effects = new SuperagentEffectsQueue(db, {
      instanceId: options.instanceId,
      lifecycle: options.lifecycle
    });

    this.botDirectory = new BotDirectoryService(db, sandboxManager, audit, this.eventStore, {
      onBotDisabled: async (botId, dmSessionIds, routineIds) => {
        await this.handleBotDisabled(botId, dmSessionIds, routineIds);
      },
      onBotDeleted: async (botId, dmSessionIds, routineIds) => {
        const bot = await this.botDirectory.getBotRow(botId);
        if (bot) {
          this.sandboxClient.clearBotTimers(bot.runtime_space_id, botId);
          await this.options.browserPoolService
            ?.releaseLeasesByScope(bot.org_id, "bot", botId, { purgeProfile: true })
            .catch(() => {});
        }
        this.enginesByBot.delete(botId);
        this.reposByBot.delete(botId);
        if (routineIds.length > 0) options.onRoutinesDeleted?.(routineIds);
        if (dmSessionIds.length > 0) options.onSessionsDeleted?.(dmSessionIds);
      }
    });

    this.outbox = new SuperagentOutboxService(
      db,
      this.effects,
      createChatChannelDeliverer({
        db,
        eventStore: this.eventStore,
        botDirectory: this.botDirectory,
        getTicketAttentionMeta: async (botId, ticketId) => {
          const t = await this.getRepo(botId).tickets.get(ticketId);
          if (!t) return {};
          const recipientUserId = await this.resolveAttentionRecipientUserId(botId, t);
          return {
            title: t.title,
            ...(recipientUserId ? { recipientUserId } : {})
          };
        }
      })
    );

    this.sandboxClient = new SuperagentSandboxClient({
      sandboxManager,
      callbackSecret: options.callbackSecret,
      resolveControlPlaneCallbackUrl: options.resolveControlPlaneCallbackUrl,
      buildRuntimeContextHeader: options.buildRuntimeContextHeader,
      resolveBotRoleModels: options.resolveBotRoleModels,
      resolveOwnerCloudConnectionHints: options.resolveOwnerCloudConnectionHints,
      waitForSpaceUpgrade: options.waitForSpaceUpgrade,
      idleSleepMs: options.idleSleepMs
    });

    this.chatSessions = new ChatSessionService(
      db,
      sandboxManager,
      cloudSessionSpaceService,
      audit,
      this.eventStore,
      this.botDirectory,
      {
        waitForSpaceUpgrade: options.waitForSpaceUpgrade,
        listSessionTickets: (sessionId, viewerUserId) =>
          this.listSessionTicketsAndAttentions(sessionId, viewerUserId),
        listThreadTickets: (sessionId, rootMessageId) =>
          this.listThreadTickets(sessionId, rootMessageId),
        onChatMessageAppended: (input) => this.ingestChatMessage(input),
        onSessionDeleted: async (sessionId) => {
          await this.stopAllTicketsInSession(sessionId, "会话已删除");
          options.onSessionsDeleted?.([sessionId]);
        },
        onBotRemovedFromGroup: async (sessionId, botId) => {
          await this.stopBotTicketsInSession(botId, sessionId, "Bot 已移出群聊");
        }
      }
    );

    this.registerEffectHandlers();
  }

  // --- 生命周期 ---

  async bootstrapRecovery(): Promise<void> {
    this.eventStore.startCrossInstanceListener();

    // 重启恢复：检查所有 running Assignment，按原型语义重启忙碌中的任务或补投待送 Input
    const runningRes = await this.db.query<{
      ticket_id: string;
      assignment_id: string;
      bot_id: string;
    }>(
      `SELECT a.ticket_id, a.id AS assignment_id, t.bot_id
       FROM sa_assignments a
       JOIN sa_tickets t ON t.id = a.ticket_id
       JOIN cc_bots b ON b.id = t.bot_id AND b.status = 'active'
       WHERE a.state = 'running' AND t.ended IS NULL
       ORDER BY t.created_at ASC`
    );
    for (const row of runningRes.rows) {
      await this.getEngine(row.bot_id)
        .assignmentInterrupted(row.ticket_id, row.assignment_id)
        .catch(() => {});
    }

    this.effects.start(this.options.effectPollIntervalMs ?? 500);
    if (!this.passTimer) {
      this.passTimer = setInterval(() => {
        this.requestPass();
      }, this.options.passIntervalMs ?? 2_000);
      this.passTimer.unref?.();
    }
    const remMs = this.options.attentionReminderAfterMs;
    if (typeof remMs === "number" && remMs > 0 && !this.attentionReminderTimer) {
      const interval = Math.min(1_000, Math.max(250, Math.floor(remMs / 3)));
      this.attentionReminderTimer = setInterval(() => {
        void this.checkOverdueAttentions().catch(() => {});
      }, interval);
      this.attentionReminderTimer.unref?.();
    }
    this.requestPass();
  }

  getActiveDrainCount(): number {
    return this.effects.getActiveCount();
  }

  async drain(timeoutMs = 300_000): Promise<boolean> {
    this.draining = true;
    if (this.passTimer) {
      clearInterval(this.passTimer);
      this.passTimer = null;
    }
    if (this.attentionReminderTimer) {
      clearInterval(this.attentionReminderTimer);
      this.attentionReminderTimer = null;
    }
    this.sandboxClient.stopAllTimers();
    return this.effects.drain(timeoutMs);
  }

  stop(): void {
    this.closed = true;
    this.draining = true;
    if (this.passTimer) {
      clearInterval(this.passTimer);
      this.passTimer = null;
    }
    if (this.attentionReminderTimer) {
      clearInterval(this.attentionReminderTimer);
      this.attentionReminderTimer = null;
    }
    this.effects.stop();
    this.sandboxClient.stopAllTimers();
    this.eventStore.stop();
  }

  // --- 领域 Engine 装配 ---

  private getRepo(botId: string): Repositories {
    let repo = this.reposByBot.get(botId);
    if (!repo) {
      repo = createPgSuperagentRepositories(this.db, botId);
      this.reposByBot.set(botId, repo);
    }
    return repo;
  }

  private getEngine(botId: string): Engine {
    let engine = this.enginesByBot.get(botId);
    if (!engine) {
      const repo = this.getRepo(botId);
      engine = new Engine({
        repo,
        policy: () => createInternalPolicy({ version: "v1", paused: false }),
        scope: createInternalScope(),
        assessor: {
          request: async (tx, candidate: Candidate) => {
            const q = extractQueryable(tx, this.db);
            const primary =
              (candidate.primaryTriggerId
                ? candidate.triggers.find((t) => t.id === candidate.primaryTriggerId)
                : undefined) ?? candidate.triggers.at(-1)!;
            await this.effects.enqueue(q, botId, "assessment", candidate.evalId, {
              evalId: candidate.evalId,
              triggerId: primary.id,
              threadKey: candidate.thread.key
            });
          },
          release: async (tx, evalId) => {
            const q = extractQueryable(tx, this.db);
            await this.effects.remove(q, botId, "assessment", evalId);
          }
        },
        executor: {
          start: async (tx, ticket, assignment) => {
            const q = extractQueryable(tx, this.db);
            await this.effects.enqueue(q, botId, "launch", assignment.id, {
              ticketId: ticket.id,
              assignmentId: assignment.id
            });
          },
          deliver: async (tx, ticket) => {
            const q = extractQueryable(tx, this.db);
            await this.effects.enqueue(q, botId, "delivery", ticket.id, {
              ticketId: ticket.id
            });
          },
          stop: async (tx, ticket, assignment, reason) => {
            const q = extractQueryable(tx, this.db);
            await this.effects.enqueue(q, botId, "stop", assignment.id, {
              ticketId: ticket.id,
              assignmentId: assignment.id,
              reason
            });
          }
        },
        outbox: this.outbox.forBot(botId),
        prepareTicket: (ticket, outcome) => {
          const shortName = sanitizeShortName(outcome.name, `task-${ticket.id.slice(0, 6)}`);
          return {
            ...ticket,
            execution: {
              name: shortName,
              directory: `work/${shortName}`,
              assignment: outcome.scope
            }
          };
        },
        emit: (event) => {
          void this.handleDomainEvent(botId, event.type, event.data).catch(() => {});
        }
      });
      this.enginesByBot.set(botId, engine);
    }
    return engine;
  }

  private registerEffectHandlers(): void {
    this.effects.register("assessment", {
      limit: () => (this.draining ? 0 : 4),
      initialBackoffMs: 2_000,
      maxBackoffMs: 60_000,
      maxAttempts: 3,
      run: async (botId, _key, payload) => {
        const bot = await this.botDirectory.getBotRow(botId);
        if (!bot || isBotDisabled(bot)) return;
        const engine = this.getEngine(botId);
        const repo = this.getRepo(botId);
        const candidate = await engine.candidate(payload.triggerId);
        if (!candidate || candidate.evalId !== payload.evalId) return;

        const dispositions = new Map<string, TriggerDisposition>();
        for (const t of candidate.triggers) {
          const d = await repo.triggers.disposition(t.id);
          if (d) dispositions.set(t.id, d);
        }
        const primary =
          (candidate.primaryTriggerId
            ? candidate.triggers.find((t) => t.id === candidate.primaryTriggerId)
            : undefined) ?? candidate.triggers.at(-1)!;
        const repliedTo = await this.findParentTrigger(repo, botId, primary);
        const card = buildCandidateCard({ candidate, dispositions, repliedTo });

        await this.sandboxClient.deliverToRouter(bot, {
          sessionId: "sa-router",
          messageId: `candidate:${candidate.evalId}`,
          mode: "steer",
          text: JSON.stringify(card)
        });
        await engine.candidateDelivered(candidate.evalId);
      },
      onExhausted: async (botId, _key, payload, error) => {
        const bot = await this.botDirectory.getBotRow(botId);
        const repo = this.getRepo(botId);
        const engine = this.getEngine(botId);
        await engine.failAssessment(payload.evalId, error).catch(() => null);
        const trigger = await repo.triggers.get(payload.triggerId);
        const sid = trigger?.channel?.address?.sessionId;
        const recipientUserId =
          trigger?.actor.source === "chat" && trigger.actor.id ? trigger.actor.id : undefined;
        if (bot && sid) {
          await this.eventStore
            .append(
              sid,
              newId("run"),
              {
                type: "bot.notice",
                noticeId: `ntc_eval_fail_${payload.evalId}`,
                botId: bot.id,
                botName: bot.name,
                reason: "run_failed",
                content: error.slice(0, 120),
                ...(recipientUserId ? { recipientUserId } : {})
              },
              { markUnreadForUsers: false }
            )
            .catch(() => {});
        }
      }
    });

    this.effects.register("launch", {
      limit: () => (this.draining ? 0 : 4),
      initialBackoffMs: 3_000,
      maxBackoffMs: 60_000,
      maxAttempts: 3,
      run: async (botId, _key, payload) => {
        const bot = await this.botDirectory.getBotRow(botId);
        if (!bot || isBotDisabled(bot)) return;
        const repo = this.getRepo(botId);
        const ticket = await repo.tickets.get(payload.ticketId);
        if (!ticket || !liveTicket(ticket)) return;
        const asg = ticket.assignments.find((a) => a.id === payload.assignmentId);
        if (!asg || asg.state === "ended") return;

        const originTrigger = await repo.triggers.get(ticket.origin.triggerId);
        if (!originTrigger) return;
        const batchTriggers: Trigger[] = [];
        for (const tid of ticket.origin.triggerIds) {
          const t = await repo.triggers.get(tid);
          if (t) batchTriggers.push(t);
        }
        const repliedTo = await this.findParentTrigger(repo, botId, originTrigger);
        const asgIdx = ticket.assignments.findIndex((a) => a.id === asg.id);
        const prepared = await this.prepareTriggerAttachmentsForWorker(bot, [
          originTrigger,
          ...batchTriggers,
          ...(repliedTo ? [repliedTo] : [])
        ]);
        const preparedOrigin = prepared.triggers[0]!;
        const preparedBatch = prepared.triggers.slice(1, 1 + batchTriggers.length);
        const preparedRepliedTo = repliedTo ? prepared.triggers[1 + batchTriggers.length] : undefined;
        const text = buildWorkerLaunchMessage({
          ticket,
          primaryTrigger: preparedOrigin,
          batchTriggers: preparedBatch,
          repliedTo: preparedRepliedTo,
          assignmentSeq: asgIdx + 1,
          hasInitialHistory: asgIdx > 0
        });

        const hasHumanWaiting = ticket.undelivered.some((id) => {
          const inp = ticket.inputs.find((x) => x.id === id);
          return inp?.kind === "trigger" && Boolean(inp.human);
        });
        const untakenIds = ticket.inputs
          .filter((i) => i.kind === "trigger" && i.readAt === null)
          .map((i) => `input:${i.id}`);

        const billingUserId = ticket.mandate.actor.id || bot.owner_user_id;
        const workerConns = await this.resolveBotWorkerConnections(bot);
        await this.sandboxClient.launchWorker(
          bot,
          billingUserId,
          {
            ticketId: ticket.id,
            assignmentId: asg.id,
            sessionId: `sa-worker-${ticket.id}`,
            shortName: ticket.execution?.name ?? `task-${ticket.id.slice(0, 6)}`,
            title: ticket.title,
            messageId: `assignment:${ticket.id}:${asg.id}`,
            text,
            connections: workerConns.connections,
            ...(prepared.stagedAttachments.length > 0
              ? { attachments: prepared.stagedAttachments }
              : {}),
            ...(untakenIds.length ? { removeInboxIds: untakenIds } : {})
          },
          hasHumanWaiting,
          {
            allowCloudConnections: workerConns.allowCloudConnections,
            ...(workerConns.cloudConnectionUserId
              ? { cloudConnectionUserId: workerConns.cloudConnectionUserId }
              : {})
          }
        );
        if (prepared.stagedRecords.length > 0) {
          await this.recordTicketStagedAttachments(botId, ticket.id, prepared.stagedRecords);
        }
      },
      onExhausted: async (botId, _key, payload, error) => {
        const engine = this.getEngine(botId);
        const updated = await engine
          .report(payload.ticketId, {
            state: "failed",
            summary: `任务执行器多次启动失败：${error}`
          })
          .catch(() => null);
        if (updated) {
          await this.broadcastTicketUpdate(botId, updated);
          await this.enqueueWorkerReportRelay(botId, updated, "failed", `任务执行器多次启动失败：${error}`);
        }
      }
    });

    this.effects.register("delivery", {
      limit: () => (this.draining ? 0 : 4),
      initialBackoffMs: 2_000,
      maxBackoffMs: 60_000,
      maxAttempts: 5,
      run: async (botId, _key, payload) => {
        const bot = await this.botDirectory.getBotRow(botId);
        if (!bot || isBotDisabled(bot)) return;
        const repo = this.getRepo(botId);
        const engine = this.getEngine(botId);
        const ticket = await repo.tickets.get(payload.ticketId);
        if (!ticket || !liveTicket(ticket) || ticket.undelivered.length === 0) return;
        const running = runningAssignment(ticket);
        if (!running) return;

        const pendingItems: Array<{
          input: (typeof ticket.inputs)[number];
          trig?: Trigger;
          repliedTo?: Trigger;
          human: boolean;
        }> = [];
        const rawTriggers: Trigger[] = [];
        let humanPriority = false;

        for (const inputId of ticket.undelivered) {
          const input = ticket.inputs.find((i) => i.id === inputId);
          if (!input) continue;
          let trig: Trigger | undefined;
          let repliedTo: Trigger | undefined;
          if (input.kind === "trigger") {
            trig = await repo.triggers.get(input.triggerId);
            if (trig) {
              rawTriggers.push(trig);
              repliedTo = await this.findParentTrigger(repo, botId, trig);
              if (repliedTo) rawTriggers.push(repliedTo);
            }
            if (input.human) humanPriority = true;
          }
          pendingItems.push({ input, trig, repliedTo, human: Boolean(input.kind === "trigger" && input.human) });
        }

        const prepared = await this.prepareTriggerAttachmentsForWorker(bot, rawTriggers);
        let trigCursor = 0;
        const messages: Array<{
          messageId: string;
          inputId: string;
          text: string;
          mode: "steer" | "queue" | "inject";
        }> = [];
        for (const item of pendingItems) {
          let nextTrig = item.trig;
          let nextRepliedTo = item.repliedTo;
          if (item.trig) {
            nextTrig = prepared.triggers[trigCursor++] ?? item.trig;
            if (item.repliedTo) {
              nextRepliedTo = prepared.triggers[trigCursor++] ?? item.repliedTo;
            }
          }
          const formatted = formatWorkerInputText({
            ticket,
            input: item.input,
            trigger: nextTrig,
            repliedTo: nextRepliedTo
          });
          messages.push({
            messageId: `input:${item.input.id}`,
            inputId: item.input.id,
            text: formatted,
            mode: "steer"
          });
        }
        if (messages.length === 0) return;

        try {
          const billingUserId = ticket.mandate.actor.id || bot.owner_user_id;
          const workerConns = await this.resolveBotWorkerConnections(bot);
          await this.sandboxClient.deliverToWorker(
            bot,
            billingUserId,
            {
              ticketId: ticket.id,
              assignmentId: running.id,
              sessionId: `sa-worker-${ticket.id}`,
              messages,
              connections: workerConns.connections,
              ...(prepared.stagedAttachments.length > 0
                ? { attachments: prepared.stagedAttachments }
                : {})
            },
            humanPriority,
            {
              allowCloudConnections: workerConns.allowCloudConnections,
              ...(workerConns.cloudConnectionUserId
                ? { cloudConnectionUserId: workerConns.cloudConnectionUserId }
                : {})
            }
          );
          if (prepared.stagedRecords.length > 0) {
            await this.recordTicketStagedAttachments(botId, ticket.id, prepared.stagedRecords);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await engine.deliveryFailed(ticket.id, running.id, msg).catch(() => {});
          const refreshed = await repo.tickets.get(ticket.id);
          if (refreshed) await this.broadcastTicketUpdate(botId, refreshed);
          throw err;
        }
      }
    });

    this.effects.register("relay", {
      limit: () => (this.draining ? 0 : 2),
      initialBackoffMs: 2_000,
      maxBackoffMs: 60_000,
      maxAttempts: 5,
      ordered: true,
      run: async (botId, _key, payload) => {
        const bot = await this.botDirectory.getBotRow(botId);
        if (!bot || isBotDisabled(bot)) return;
        await this.sandboxClient.deliverToRouter(bot, {
          sessionId: "sa-router",
          messageId: payload.requestId,
          mode: "steer",
          text: payload.text
        });
      }
    });

    this.effects.register("notice", {
      limit: () => (this.draining ? 0 : 2),
      initialBackoffMs: 2_000,
      maxBackoffMs: 60_000,
      maxAttempts: 5,
      ordered: true,
      run: async (botId, _key, payload) => {
        const bot = await this.botDirectory.getBotRow(botId);
        if (!bot || isBotDisabled(bot)) return;
        await this.sandboxClient.deliverToRouter(bot, {
          sessionId: "sa-router",
          messageId: payload.requestId,
          mode: "inject",
          text: payload.text
        });
      }
    });

    this.effects.register("reply", {
      limit: () => (this.draining ? 0 : 4),
      initialBackoffMs: 3_000,
      maxBackoffMs: 120_000,
      maxAttempts: 5,
      run: async (botId, _key, payload) => {
        await this.outbox.dispatchOutboxItem(botId, payload.outboxId);
      },
      onExhausted: async (botId, _key, payload, lastError) => {
        await this.outbox.markExhausted(botId, payload.outboxId, lastError);
      }
    });

    this.effects.register("stop", {
      limit: () => 4,
      initialBackoffMs: 1_000,
      maxBackoffMs: 15_000,
      maxAttempts: 3,
      run: async (botId, _key, payload) => {
        const bot = await this.botDirectory.getBotRow(botId);
        if (!bot) return;
        await this.sandboxClient.stopWorker(bot, {
          ticketId: payload.ticketId,
          ...(payload.assignmentId ? { assignmentId: payload.assignmentId } : {}),
          sessionId: `sa-worker-${payload.ticketId}`,
          reason: payload.reason
        });
      }
    });
  }

  /**
   * 当该 Bot 开启「共享我的连接」（allow_owner_connections !== false）时，向 Worker 注入创建者的已启用云端连接；
   * 群聊与私聊享有完全一致的云端连接与工具权限，仅在关闭开关或创建者未配置连接时不注入。
   * @author ding.shichen
   */
  private async resolveBotWorkerConnections(
    bot: BotRow
  ): Promise<{
    allowCloudConnections: boolean;
    connections: SandboxCloudConnection[];
    cloudConnectionUserId?: string;
  }> {
    const ownerId = bot.owner_user_id?.trim();
    if (bot.allow_owner_connections === false || !ownerId) {
      return { allowCloudConnections: false, connections: [] };
    }
    if (!this.options.resolveUserCloudConnections) {
      return { allowCloudConnections: false, connections: [] };
    }
    const active = await this.options
      .resolveUserCloudConnections(bot.org_id, ownerId)
      .catch(() => []);
    const connections: SandboxCloudConnection[] = [];
    for (const srv of active) {
      if (
        srv.enabled &&
        srv.transport === "streamable_http" &&
        srv.url &&
        srv.templateId &&
        srv.oauth?.enabled
      ) {
        connections.push({
          id: srv.id,
          name: srv.name,
          transport: "streamable_http",
          url: srv.url,
          templateId: srv.templateId,
          enabled: true,
          oauth: {
            enabled: true,
            scopes: srv.oauth.scopes ?? []
          }
        });
      }
    }
    return {
      allowCloudConnections: connections.length > 0,
      connections,
      ...(connections.length > 0 ? { cloudConnectionUserId: ownerId } : {})
    };
  }

  // --- Passes 推进 ---

  requestPass(): void {
    if (this.closed || this.draining) return;
    if (this.passInFlight) {
      this.passRequestedAgain = true;
      return;
    }
    this.passInFlight = true;
    void (async () => {
      try {
        await this.runPass();
      } catch (err) {
        console.error("[SuperagentOrchestrator] Pass failed:", err);
      } finally {
        this.passInFlight = false;
        if (this.passRequestedAgain && !this.closed && !this.draining) {
          this.passRequestedAgain = false;
          this.requestPass();
        }
      }
    })();
  }

  private async runPass(): Promise<void> {
    this.effects.kick();
    const res = await this.db.query<{ bot_id: string }>(
      `SELECT DISTINCT t.bot_id
       FROM sa_threads t
       JOIN cc_bots b ON b.id = t.bot_id AND b.status = 'active'
       WHERE cardinality(t.pending) > 0 OR t.evaluating IS NOT NULL
       UNION
       SELECT DISTINCT tk.bot_id
       FROM sa_tickets tk
       JOIN cc_bots b ON b.id = tk.bot_id AND b.status = 'active'
       WHERE tk.ended IS NOT NULL AND cardinality(tk.undelivered) > 0
         AND COALESCE(tk.ended->>'by', '') <> 'human'`
    );
    for (const row of res.rows) {
      await this.getEngine(row.bot_id).evaluateDue().catch(() => {});
    }
    this.effects.kick(true);
  }

  // --- 信源摄入 ---

  async ingestChatMessage(input: {
    orgId: string;
    session: {
      id: string;
      org_id: string;
      owner_user_id: string;
      title: string;
      kind: "direct" | "bot_dm" | "user_dm" | "group";
      bot_id: string | null;
      last_message_preview: string | null;
      created_at: unknown;
      updated_at: unknown;
    };
    messageId: string;
    threadRootId: string;
    replyToMessageId?: string;
    replyTargetBotId?: string;
    sender: { userId: string; displayName: string };
    content: string;
    attachments: import("@tracking-harness/protocol").AttachmentRef[];
    timestamp: string;
  }): Promise<void> {
    if (input.session.kind === "user_dm") {
      return;
    }
    const triggers = await buildChatTriggersForMessage({
      db: this.db,
      session: input.session,
      messageId: input.messageId,
      threadRootId: input.threadRootId,
      replyToMessageId: input.replyToMessageId,
      replyTargetBotId: input.replyTargetBotId,
      sender: input.sender,
      content: input.content,
      attachments: input.attachments,
      timestamp: input.timestamp
    });

    for (const { botId, trigger } of triggers) {
      const engine = this.getEngine(botId);
      const repo = this.getRepo(botId);
      const result = await engine.receive(trigger);
      if (result === "stored") {
        // 如果这是一条直通 Worker 的人类跟进，同步发一条 follow_up relay 给 Router（用于叫停感知）
        const owners = await followupOwners(trigger, repo);
        if (owners.length > 0) {
          const deliveredTickets: { ticket: Ticket; context?: boolean }[] = [];
          for (const tid of owners) {
            const t = await repo.tickets.get(tid);
            if (t) {
              deliveredTickets.push({ ticket: t });
              // 若该工单存在待确认 Attention 且用户在该话题回复，标记 Attention 已回答
              if (t.attention) {
                await this.emitAttentionResolved(input.session.id, t.attention.id, t.id, "answered");
              }
            }
          }
          if (deliveredTickets.length > 0) {
            const repliedTo = await this.findParentTrigger(repo, botId, trigger);
            const relay = buildFollowupRelay({ trigger, deliveredTickets, repliedTo });
            await this.effects.enqueue(this.db, botId, "relay", `followup:${trigger.id}`, {
              requestId: `followup:${trigger.id}`,
              text: JSON.stringify(relay)
            });
          }
        }
      }
    }

    this.requestPass();
  }

  async enqueueRoutineDue(input: RoutineDuePayload): Promise<{ sessionId: string; runId: string }> {
    const runId = newId("run");
    const bot = await this.botDirectory.getBotRow(input.botId);
    if (!bot) {
      throw new HttpError(404, "BOT_NOT_FOUND", "未找到对应的 Bot。");
    }
    if (isBotDisabled(bot)) {
      throw new HttpError(403, "BOT_DISABLED", "该 Bot 已被停用，无法触发例行任务。");
    }
    const firedAt = new Date().toISOString();
    const trigger = buildRoutineTrigger(input, firedAt);
    await this.getEngine(input.botId).receive(trigger);
    await this.db
      .query(
        `UPDATE cc_routines
         SET last_run_at = $1::timestamptz,
             enabled = CASE WHEN one_shot THEN FALSE ELSE enabled END,
             updated_at = NOW()
         WHERE id = $2`,
        [firedAt, input.routineId]
      )
      .catch(() => {});
    this.requestPass();
    return { sessionId: input.targetSessionId, runId };
  }

  // --- 沙箱工具与事实回调 ---

  async handleToolCall(botId: string, req: SuperagentToolCallRequest): Promise<unknown> {
    const bot = await this.botDirectory.getBotRow(botId);
    if (!bot) throw new HttpError(404, "BOT_NOT_FOUND", "Bot 不存在。");
    if (isBotDisabled(bot)) {
      throw new HttpError(403, "BOT_DISABLED", "该 Bot 已被组织管理员停用。");
    }
    const engine = this.getEngine(botId);
    const repo = this.getRepo(botId);

    if (req.tool === "sa_read") {
      const args = SaReadSchema.parse(req.args);
      return readSuperagentResource({
        db: this.db,
        chatEvents: this.eventStore,
        repo,
        botId,
        role: req.role,
        workerTicketId: req.ticketId,
        resource: args.resource,
        offset: args.offset,
        limit: args.limit
      });
    }

    if (req.role === "router") {
      return this.handleRouterTool(bot, engine, repo, req.tool, req.args);
    }
    if (!req.ticketId) {
      throw new HttpError(400, "MISSING_TICKET_ID", "Worker 工具调用缺少 ticketId。");
    }
    return this.handleWorkerTool(bot, engine, repo, req.ticketId, req.tool, req.args);
  }

  private async handleRouterTool(
    bot: BotRow,
    engine: Engine,
    repo: Repositories,
    toolName: string,
    rawArgs: Record<string, unknown>
  ): Promise<unknown> {
    switch (toolName) {
      case "sa_route": {
        const parsed = SaRouteSchema.parse(rawArgs);
        const results: unknown[] = [];
        for (const item of parsed.decisions) {
          try {
            if (item.kind === "accept") {
              const title = item.title?.trim();
              if (!title) throw new Error("accept 必须提供 title。");
              if (item.note) checkedImText(item.note, NOTE_WORDS);
              const decision = await engine.decide(item.trigger_id, {
                kind: "accept",
                title,
                scope: title,
                reason: { code: "explicitRouted" },
                ...(item.acknowledgement ? { acknowledgement: item.acknowledgement } : {}),
                ...(item.short_name ? { name: item.short_name } : {}),
                ...(item.note ? { note: item.note } : {})
              });
              const ticket = decision.ticketId
                ? await repo.tickets.get(decision.ticketId)
                : undefined;
              results.push({
                trigger_id: item.trigger_id,
                kind: "accept",
                decision_id: decision.id,
                ...(ticket ? { ticket_id: ticket.id, title: ticket.title } : {})
              });
            } else if (item.kind === "answer") {
              const text = item.text?.trim();
              if (!text) throw new Error("answer 必须提供回复正文 text。");
              const decision = await engine.decide(item.trigger_id, {
                kind: "answer",
                text,
                reason: item.reason ?? { code: "directAnswered" }
              });
              results.push({ trigger_id: item.trigger_id, kind: "answer", decision_id: decision.id });
            } else if (item.kind === "attach") {
              if (!item.ticket_id) throw new Error("attach 必须提供 ticket_id。");
              if (item.note) checkedImText(item.note, NOTE_WORDS);
              const ticket = await engine.attach(item.ticket_id, item.trigger_id, item.note ?? undefined);
              results.push({ trigger_id: item.trigger_id, kind: "attach", ticket_id: ticket.id });
            } else if (item.kind === "stop") {
              if (!item.ticket_id) throw new Error("stop 必须提供 ticket_id。");
              const decision = await engine.decide(item.trigger_id, {
                kind: "stop",
                ticketId: item.ticket_id,
                reason: item.reason ?? { code: "humanStop" }
              });
              results.push({
                trigger_id: item.trigger_id,
                kind: "stop",
                decision_id: decision.id,
                ticket_id: item.ticket_id
              });
            } else {
              const decision = await engine.decide(item.trigger_id, {
                kind: "ignore",
                reason: item.reason ?? "无需介入"
              });
              results.push({ trigger_id: item.trigger_id, kind: "ignore", decision_id: decision.id });
            }
          } catch (err) {
            results.push({
              trigger_id: item.trigger_id,
              kind: item.kind,
              refused: err instanceof Error ? err.message : String(err)
            });
          }
        }
        this.requestPass();
        return { results };
      }

      case "sa_reply": {
        const args = SaReplySchema.parse(rawArgs);
        const reply = await engine.reply({
          purpose: args.purpose,
          ...(args.ticket_id ? { ticketId: args.ticket_id } : {}),
          ...(args.trigger_id ? { triggerId: args.trigger_id } : {}),
          ...(args.question ? { question: args.question } : {}),
          text: args.text
        });
        this.effects.kick(true);
        return reply;
      }

      case "sa_ticket_note": {
        const args = SaTicketNoteSchema.parse(rawArgs);
        checkedImText(args.text, IM_WORDS);
        const ticket = await engine.note(args.ticket_id, args.text);
        this.effects.kick(true);
        return { ok: true, ticket_id: ticket.id };
      }

      case "sa_ticket_request_status": {
        const args = SaTicketIdSchema.parse(rawArgs);
        const requested = await engine.requestStatus(args.ticket_id);
        this.effects.kick(true);
        return { requested };
      }

      case "sa_thread_unsubscribe": {
        const args = SaThreadUnsubscribeSchema.parse(rawArgs);
        const unsubscribed = await engine.unsubscribe(args.thread);
        return { unsubscribed };
      }

      case "sa_routine_schedule": {
        const args = SaRoutineScheduleSchema.parse(rawArgs);
        const trig = await repo.triggers.get(args.trigger_id);
        const targetSessionId = trig?.channel?.address.sessionId || bot.dm_session_id;
        const ownerUserId = trig?.actor.id || bot.owner_user_id;
        const routine = await scheduleSuperagentRoutine({
          db: this.db,
          orgId: bot.org_id,
          ownerUserId,
          botId: bot.id,
          targetSessionId,
          name: args.name,
          prompt: args.prompt,
          scheduleCron: args.schedule_cron,
          scheduleTimezone: args.schedule_timezone,
          delayMinutes: args.delay_minutes,
          runAt: args.run_at,
          onRoutineCreated: this.options.onRoutineCreated
        });
        return { scheduled: true, routine_id: routine.id, name: routine.name };
      }

      case "sa_routine_cancel": {
        const args = SaRoutineCancelSchema.parse(rawArgs);
        return cancelSuperagentRoutine({
          db: this.db,
          botId: bot.id,
          routineId: args.routine_id,
          onRoutinesDisabled: this.options.onRoutinesDisabled
        });
      }

      case "sa_memory_update": {
        const args = SaMemoryUpdateSchema.parse(rawArgs);
        await this.botDirectory.updateBotMemory(bot.id, args.content);
        return { updated: true, chars: args.content.length };
      }

      default:
        throw new HttpError(400, "UNKNOWN_TOOL", `未知 Router 工具：${toolName}`);
    }
  }

  private async handleWorkerTool(
    bot: BotRow,
    engine: Engine,
    repo: Repositories,
    ticketId: string,
    toolName: string,
    rawArgs: Record<string, unknown>
  ): Promise<unknown> {
    switch (toolName) {
      case "sa_ack": {
        const args = SaAckSchema.parse(rawArgs);
        const reply = await engine.reply({
          purpose: "acknowledgement",
          ticketId,
          triggerId: args.trigger_id,
          text: args.text
        });
        this.effects.kick(true);
        return reply;
      }

      case "sa_report": {
        const args = SaReportSchema.parse(rawArgs);
        const before = await repo.tickets.get(ticketId);
        const prevAttention = before?.attention;
        const updated = await engine.report(ticketId, {
          state: args.state,
          summary: args.summary,
          ...(args.human_action !== undefined ? { question: args.human_action } : {}),
          ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
          ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {})
        });
        await this.broadcastTicketUpdate(bot.id, updated);

        const sessionId = updated.channels[0]?.address.sessionId;
        if (prevAttention && (!updated.attention || updated.attention.id !== prevAttention.id) && sessionId) {
          await this.emitAttentionResolved(
            sessionId,
            prevAttention.id,
            updated.id,
            updated.ended ? "ended" : "cleared"
          );
        }

        if (args.state === "ready" && sessionId && args.deliverables?.length) {
          const shortName = sanitizeShortName(
            updated.execution?.name ?? "",
            `task-${updated.id.slice(0, 6)}`
          );
          const workPrefix = `/work/${shortName}`;
          for (const item of args.deliverables) {
            let rawNorm = normalizeLibraryFilePath(item.path);
            if (rawNorm.startsWith("/workspace/")) {
              rawNorm = normalizeLibraryFilePath(rawNorm.slice("/workspace".length));
            }
            if (!rawNorm || isExcludedLibraryFilePath(rawNorm)) continue;
            const norm =
              rawNorm === workPrefix ||
              rawNorm.startsWith(`${workPrefix}/`) ||
              rawNorm.startsWith("/work/")
                ? rawNorm
                : normalizeLibraryFilePath(
                    `${workPrefix}${rawNorm.startsWith("/") ? rawNorm : `/${rawNorm}`}`
                  );
            if (!norm || isExcludedLibraryFilePath(norm)) continue;
            const baseName = norm.split("/").pop() || norm;
            const displayName = item.title?.trim() || baseName;
            const mimeType = inferMimeTypeFromFilename(baseName);
            const deliverableId = item.deliverable_id?.trim() || undefined;
            await this.eventStore
              .append(
                sessionId,
                newId("run"),
                {
                  type: "bot.file.produced",
                  ticketId: updated.id,
                  file: {
                    fileId: newId("file"),
                    path: norm,
                    name: displayName,
                    category: classifyLibraryCategoryFromPath(norm, mimeType),
                    mimeType,
                    deliveryRole: "final",
                    ...(deliverableId ? { deliverableId } : {}),
                    source: "bot_produced",
                    botId: bot.id,
                    ticketId: updated.id,
                    createdAt: new Date().toISOString()
                  }
                },
                { markUnreadForUsers: false }
              )
              .catch(() => {});
          }
        }

        let notification: "router" | "internal_only" = "internal_only";
        if (updated.attention && updated.attention.id !== prevAttention?.id) {
          const attRelay = buildWorkerAttentionRelay(updated);
          await this.effects.enqueue(
            this.db,
            bot.id,
            "relay",
            `attention:${updated.id}:${updated.attention.id}`,
            {
              requestId: `attention:${updated.id}:${updated.attention.id}`,
              text: JSON.stringify(attRelay)
            }
          );
          this.sandboxClient.releaseWorkerSlot(bot.id, updated.id, bot.runtime_space_id);
          notification = "router";
        } else if (args.state !== "progress" || args.reply_to_trigger_id) {
          await this.enqueueWorkerReportRelay(
            bot.id,
            updated,
            args.state,
            args.summary,
            args.reply_to_trigger_id
          );
          if (args.state !== "progress") {
            this.sandboxClient.releaseWorkerSlot(bot.id, updated.id, bot.runtime_space_id);
          }
          notification = "router";
        }

        this.effects.kick(true);
        return {
          reported: true,
          state: ticketCardState(updated),
          notification,
          ...(updated.attention ? { attention: updated.attention } : {})
        };
      }

      case "sa_handback": {
        const args = SaHandbackSchema.parse(rawArgs);
        const queued = await engine.handback(ticketId, args.trigger_id, args.reason);
        this.requestPass();
        return { queued };
      }

      case "sa_thread_unrelated": {
        const args = SaThreadUnrelatedSchema.parse(rawArgs);
        await engine.markUnrelated(ticketId, args.thread, args.reason);
        this.requestPass();
        return { unsubscribed: true };
      }

      case "sa_thread_follow": {
        const args = SaThreadFollowSchema.parse(rawArgs);
        const idx = args.thread.indexOf(":");
        const ref =
          idx > 0
            ? { source: args.thread.slice(0, idx), id: args.thread.slice(idx + 1) }
            : { source: "chat", id: args.thread };
        const followed = await engine.followForContext(ticketId, ref);
        return { followed };
      }

      case "sa_browser_takeover": {
        const leaseId = typeof rawArgs.leaseId === "string" ? rawArgs.leaseId.trim() : "";
        const rawReason = typeof rawArgs.reason === "string" ? rawArgs.reason : "manual";
        const reason: "captcha" | "login" | "mfa" | "manual" =
          rawReason === "captcha" || rawReason === "login" || rawReason === "mfa"
            ? rawReason
            : "manual";
        const url = typeof rawArgs.url === "string" ? rawArgs.url.trim() : "";
        const message =
          typeof rawArgs.message === "string" && rawArgs.message.trim()
            ? rawArgs.message.trim()
            : "浏览器遇到登录验证或人机挑战，需要人工接管处理。";
        const channel: "vnc" | "cdp_screencast" =
          rawArgs.channel === "cdp_screencast" ? "cdp_screencast" : "vnc";
        const screenshotBase64 =
          typeof rawArgs.screenshotBase64 === "string" && rawArgs.screenshotBase64.trim()
            ? rawArgs.screenshotBase64.trim()
            : undefined;
        const expiresAt =
          typeof rawArgs.expiresAt === "string" && rawArgs.expiresAt.trim()
            ? rawArgs.expiresAt.trim()
            : undefined;
        if (!leaseId) {
          throw new HttpError(400, "MISSING_LEASE_ID", "浏览器人工接管请求缺少 leaseId。");
        }
        const ticket = await repo.tickets.get(ticketId);
        if (!ticket) {
          throw new HttpError(404, "TICKET_NOT_FOUND", "工单不存在。");
        }
        if (!liveTicket(ticket)) {
          throw new HttpError(409, "TICKET_NOT_ACTIVE", "工单已结束，无法发起浏览器人工接管。");
        }
        const primaryChannel = ticket.channels[0];
        const sessionId = primaryChannel?.address.sessionId;
        if (!sessionId) {
          throw new HttpError(400, "MISSING_TICKET_CHANNEL", "工单未绑定聊天会话，无法发起接管卡片。");
        }
        const attentionId = newId("att_bt");
        // Bot 共享单份加密浏览器登录态（选项 B）：接管卡片严格定向给 Bot 创建者，防止普通群成员接触共享凭据
        const recipientUserId = bot.owner_user_id;

        // 严格校验租约归属本组织 + 本 Bot + 本工单，且已处于开启 VNC 的 takeover 状态
        const leaseCheck = await this.db.query<{ lease_id: string }>(
          `UPDATE cc_browser_leases
           SET takeover_attention_id = $2,
               ticket_id = COALESCE(ticket_id, $3),
               session_id = COALESCE(session_id, $4)
           WHERE lease_id = $1
             AND org_id = $5
             AND scope_kind = 'bot'
             AND scope_id = $6
             AND (ticket_id IS NULL OR ticket_id = $3)
             AND status = 'takeover'
             AND slot_vnc_ws_url IS NOT NULL
           RETURNING lease_id`,
          [leaseId, attentionId, ticket.id, sessionId, bot.org_id, bot.id]
        );
        if (leaseCheck.rows.length === 0) {
          throw new HttpError(
            403,
            "BROWSER_LEASE_FORBIDDEN",
            "浏览器租约不存在、尚未开启接管画面或不属于当前 Bot 工单。"
          );
        }

        // 接管截图（可能含敏感登录二维码）加密暂存于租约表，严禁写入群聊明文事件流！
        let hasScreenshot = false;
        if (screenshotBase64 && this.options.browserPoolService) {
          hasScreenshot = await this.options.browserPoolService
            .saveTakeoverScreenshot(leaseId, bot.org_id, screenshotBase64)
            .catch(() => false);
        }

        await this.eventStore.append(
          sessionId,
          newId("run"),
          {
            type: "bot.attention.requested",
            attention: {
              id: attentionId,
              kind: "browser_takeover",
              ticketId: ticket.id,
              ticketTitle: ticket.title,
              botId: bot.id,
              botName: bot.name,
              sessionId,
              recipientUserId,
              ...(primaryChannel.address.threadRootId
                ? { threadRootId: primaryChannel.address.threadRootId }
                : {}),
              question: message,
              takeover: {
                leaseId,
                reason,
                url,
                channel,
                ...(hasScreenshot ? { hasScreenshot: true } : {}),
                ...(expiresAt ? { expiresAt } : {})
              },
              createdAt: new Date().toISOString()
            }
          },
          {
            markUnreadForUsers: true,
            ...(primaryChannel.address.threadRootId
              ? { threadRootId: primaryChannel.address.threadRootId }
              : {})
          }
        );

        return {
          ok: true,
          attentionId,
          leaseId,
          sessionId,
          recipientUserId
        };
      }

      default:
        throw new HttpError(400, "UNKNOWN_TOOL", `未知 Worker 工具：${toolName}`);
    }
  }

  /**
   * 校验用户是否有权远程接管指定 Bot 的共享浏览器画面（选项 B：仅限 Bot 创建者或组织/平台管理员，
   * 严禁普通群聊成员打开装载 Bot 共享登录态的 noVNC 交互画面）。
   * @author ding.shichen
   */
  async assertCanTakeoverBotTicket(
    actor: { userId: string; orgId: string; orgRole: string; platformRole: string },
    botId: string,
    _ticketId?: string | null
  ): Promise<BotRow> {
    const bot = await this.botDirectory.getBotRow(botId);
    if (!bot || bot.org_id !== actor.orgId) {
      throw new HttpError(404, "BOT_NOT_FOUND", "Bot 不存在。");
    }
    const isAdmin = actor.orgRole === "org_admin" || actor.platformRole === "platform_admin";
    if (isAdmin || bot.owner_user_id === actor.userId) {
      return bot;
    }
    throw new HttpError(
      403,
      "BROWSER_TAKEOVER_FORBIDDEN",
      "仅 Bot 创建者或组织管理员可接管该 Bot 的共享浏览器画面。"
    );
  }

  /**
   * 人类完成或放弃 Bot 浏览器接管后：原子校验并关闭槽位 VNC、加密保存最新登录态、清除接管卡片并唤醒挂起的 Worker。
   * 严格核对 closeTakeover.ok，杜绝将已超时回收的租约按 resumed 误唤醒 Worker。
   * @author ding.shichen
   */
  async resolveBotBrowserTakeover(
    actor: {
      userId: string;
      email?: string;
      orgId: string;
      orgRole: string;
      platformRole: string;
      sourceIp?: string;
    },
    botId: string,
    ticketId: string,
    input: { leaseId?: string; resolution: "resumed" | "aborted"; note?: string }
  ): Promise<{ ok: boolean; workerResumed: boolean; profileSaved: boolean }> {
    const bot = await this.assertCanTakeoverBotTicket(actor, botId, ticketId);
    const repo = this.getRepo(botId);
    const ticket = await repo.tickets.get(ticketId);
    if (!ticket) {
      throw new HttpError(404, "TICKET_NOT_FOUND", "工单不存在。");
    }

    const sessionId = ticket.channels[0]?.address.sessionId;
    let leaseId = input.leaseId?.trim() || "";
    let attentionId: string | null = null;
    if (!leaseId) {
      const leaseRes = await this.db.query<{
        lease_id: string;
        takeover_attention_id: string | null;
      }>(
        `SELECT lease_id, takeover_attention_id
         FROM cc_browser_leases
         WHERE org_id = $1 AND scope_kind = 'bot' AND scope_id = $2
           AND ticket_id = $3 AND status = 'takeover'
         ORDER BY created_at DESC
         LIMIT 1`,
        [bot.org_id, bot.id, ticketId]
      );
      if (leaseRes.rows.length === 0) {
        throw new HttpError(
          409,
          "BROWSER_TAKEOVER_NOT_ACTIVE",
          "该工单当前没有活跃中的浏览器人工接管会话（可能已超时或已处理）。"
        );
      }
      leaseId = leaseRes.rows[0]!.lease_id;
      attentionId = leaseRes.rows[0]!.takeover_attention_id ?? null;
    } else {
      // 严格校验用户提交的 leaseId 归属于当前组织 + 当前 Bot + 当前工单（防组织内 IDOR），并检查是否仍处于 takeover 态
      const leaseRes = await this.db.query<{
        lease_id: string;
        status: string;
        takeover_attention_id: string | null;
      }>(
        `SELECT lease_id, status, takeover_attention_id
         FROM cc_browser_leases
         WHERE lease_id = $1
           AND org_id = $2
           AND scope_kind = 'bot'
           AND scope_id = $3
           AND (ticket_id = $4 OR ticket_id IS NULL)`,
        [leaseId, bot.org_id, bot.id, ticketId]
      );
      if (leaseRes.rows.length === 0) {
        throw new HttpError(
          403,
          "BROWSER_LEASE_FORBIDDEN",
          "指定的浏览器租约不存在或不属于当前 Bot 工单。"
        );
      }
      const row = leaseRes.rows[0]!;
      attentionId = row.takeover_attention_id ?? null;
      if (row.status !== "takeover") {
        if (sessionId && attentionId) {
          await this.emitAttentionResolved(sessionId, attentionId, ticketId, "cleared").catch(
            () => {}
          );
        }
        throw new HttpError(
          409,
          "BROWSER_TAKEOVER_NOT_ACTIVE",
          "该浏览器人工接管已超时或已结束。"
        );
      }
    }

    let profileSaved = false;
    if (leaseId && this.options.browserPoolService) {
      const closed = await this.options.browserPoolService.closeTakeover({
        leaseId,
        resolution: input.resolution,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        sourceIp: actor.sourceIp
      });
      if (!closed.ok) {
        if (sessionId && attentionId) {
          await this.emitAttentionResolved(sessionId, attentionId, ticketId, "cleared").catch(
            () => {}
          );
        }
        throw new HttpError(
          409,
          "BROWSER_TAKEOVER_NOT_ACTIVE",
          "该浏览器人工接管已超时或关闭失败，请重试。"
        );
      }
      profileSaved = closed.profileSaved;
    }

    const wakeRes = leaseId
      ? await this.sandboxClient.resolveWorkerTakeover(bot, {
          ticketId,
          leaseId,
          resolution: input.resolution,
          ...(input.note ? { note: input.note } : {})
        })
      : { resolved: false, reachable: false };

    // 若沙箱可达但明确回报无挂起 Worker（例如沙箱曾重启），立即释放租约避免残留孤儿租约
    if (leaseId && wakeRes.reachable === true && !wakeRes.resolved) {
      await this.options.browserPoolService?.releaseLease(leaseId, "released").catch(() => {});
    }

    if (sessionId && attentionId) {
      await this.emitAttentionResolved(
        sessionId,
        attentionId,
        ticketId,
        input.resolution === "resumed" ? "answered" : "cleared"
      );
    }

    return {
      ok: true,
      workerResumed: wakeRes.resolved,
      profileSaved
    };
  }

  /**
   * 浏览器人工接管租约超时或槽位异常失联时，联动清除僵尸接管卡片并通知沙箱取消 Worker 等待。
   * @author ding.shichen
   */
  async handleExpiredBrowserTakeoverLease(lease: BrowserLeaseRow): Promise<void> {
    if (lease.scope_kind !== "bot") return;
    if (lease.session_id && lease.takeover_attention_id && lease.ticket_id) {
      await this.emitAttentionResolved(
        lease.session_id,
        lease.takeover_attention_id,
        lease.ticket_id,
        "cleared"
      ).catch(() => {});
    }
    if (lease.ticket_id) {
      const bot = await this.botDirectory.getBotRow(lease.scope_id).catch(() => null);
      if (bot) {
        await this.sandboxClient
          .resolveWorkerTakeover(bot, {
            ticketId: lease.ticket_id,
            leaseId: lease.lease_id,
            resolution: "aborted",
            note: "人工接管已超时或浏览器槽位已回收"
          })
          .catch(() => {});
      }
    }
  }

  /**
   * 为运行中的 Bot Router / Worker 按最小权限与权威状态安全续期短期 LLM 执行令牌：
   * - 校验 Bot 启用状态及回调令牌绑定的 runtime_space_id；
   * - Router 固定按 owner 计费且禁止访问云端一键连接；
   * - Worker 校验工单存活与分配活跃，按服务端工单 mandate.actor 计费并重算云端连接权限。
   * @author ding.shichen
   */
  async handleTokenRefresh(
    botId: string,
    req: SuperagentTokenRefreshRequest,
    callbackToken?: string
  ): Promise<SuperagentTokenRefreshResponse> {
    if (!this.options.issueBotExecutionToken) {
      throw new HttpError(501, "TOKEN_REFRESH_UNAVAILABLE", "当前实例未启用 Bot 执行令牌续期。");
    }
    const bot = await this.botDirectory.getBotRow(botId);
    if (!bot || isBotDisabled(bot)) {
      throw new HttpError(403, "BOT_DISABLED", "Bot 不存在或已停用，无法续期执行令牌。");
    }
    if (
      callbackToken &&
      !verifySuperagentCallbackToken(this.callbackSecret, botId, callbackToken, bot.runtime_space_id)
    ) {
      throw new HttpError(401, "INVALID_CALLBACK_TOKEN", "Super-agent 内部回调令牌与运行空间不匹配。");
    }

    if (req.role === "router") {
      return this.options.issueBotExecutionToken({
        orgId: bot.org_id,
        userId: bot.owner_user_id,
        workspaceId: bot.runtime_space_id,
        allowCloudConnections: false
      });
    }

    const repo = this.getRepo(botId);
    const ticket = await repo.tickets.get(req.ticketId);
    if (!ticket || !liveTicket(ticket)) {
      throw new HttpError(409, "TICKET_NOT_ACTIVE", "任务工单已结束或不存在，无法续期执行令牌。");
    }
    const assignment = ticket.assignments.find((item) => item.id === req.assignmentId);
    if (!assignment || assignment.state === "ended") {
      throw new HttpError(409, "ASSIGNMENT_NOT_ACTIVE", "任务执行分配已结束，无法续期执行令牌。");
    }

    const billingUserId = ticket.mandate.actor.id || bot.owner_user_id;
    const workerConns = await this.resolveBotWorkerConnections(bot);
    return this.options.issueBotExecutionToken({
      orgId: bot.org_id,
      userId: billingUserId,
      workspaceId: bot.runtime_space_id,
      allowCloudConnections: workerConns.allowCloudConnections,
      ...(workerConns.cloudConnectionUserId
        ? { cloudConnectionUserId: workerConns.cloudConnectionUserId }
        : {})
    });
  }

  async handleFactEvent(botId: string, fact: SuperagentFactEvent): Promise<void> {
    const bot = await this.botDirectory.getBotRow(botId);
    if (!bot) return;
    if (isBotDisabled(bot)) {
      if (fact.fact === "turn.ended" || fact.fact === "turn.failed") {
        this.sandboxClient.releaseWorkerSlot(botId, fact.ticketId, bot.runtime_space_id);
      }
      return;
    }
    const engine = this.getEngine(botId);
    const repo = this.getRepo(botId);

    switch (fact.fact) {
      case "assignment.started": {
        await engine.assignmentStarted(fact.ticketId, fact.assignmentId);
        const ticket = await repo.tickets.get(fact.ticketId);
        if (ticket) await this.broadcastTicketUpdate(botId, ticket);
        this.effects.kick(true);
        break;
      }
      case "inputs.delivered": {
        await engine.inputsDelivered(fact.ticketId, fact.assignmentId, fact.inputIds);
        break;
      }
      case "inputs.read": {
        await engine.inputsRead(fact.ticketId, fact.inputIds);
        break;
      }
      case "turn.ended": {
        await engine.turnEnded(fact.ticketId, fact.assignmentId);
        this.sandboxClient.releaseWorkerSlot(botId, fact.ticketId, bot.runtime_space_id);
        const ticket = await repo.tickets.get(fact.ticketId);
        if (ticket && liveTicket(ticket) && !fact.hadReport) {
          const summary =
            fact.lastAssistantText?.trim() || "本轮执行已结束，等待后续输入或指示。";
          const updated = await engine
            .report(fact.ticketId, { state: "waiting", summary })
            .catch(() => null);
          if (updated) {
            await this.broadcastTicketUpdate(botId, updated);
          }
        }
        break;
      }
      case "turn.failed": {
        this.sandboxClient.releaseWorkerSlot(botId, fact.ticketId, bot.runtime_space_id);
        const updated = await engine
          .report(fact.ticketId, {
            state: "failed",
            summary: `执行过程中发生异常：${fact.error}`
          })
          .catch(() => null);
        if (updated) {
          await this.broadcastTicketUpdate(botId, updated);
          await this.enqueueWorkerReportRelay(
            botId,
            updated,
            "failed",
            `执行过程中发生异常：${fact.error}`
          );
          this.effects.kick(true);
        }
        break;
      }
      case "router.state": {
        // 向该 Bot 所在的最近活跃会话广播 Router 状态（仅轻量展示，不触发未读）
        const sessRes = await this.db.query<{ id: string }>(
          `SELECT id FROM cc_cloud_sessions
           WHERE (kind = 'bot_dm' AND bot_id = $1)
              OR id IN (SELECT session_id FROM cc_session_participants WHERE participant_type = 'bot' AND participant_id = $1)
           ORDER BY updated_at DESC LIMIT 10`,
          [bot.id]
        );
        for (const s of sessRes.rows) {
          await this.eventStore
            .append(
              s.id,
              newId("run"),
              {
                type: "bot.router.state",
                botId: bot.id,
                botName: bot.name,
                state: fact.state
              },
              { markUnreadForUsers: false }
            )
            .catch(() => {});
        }
        break;
      }
      case "worker.file.produced": {
        const ticket = await repo.tickets.get(fact.ticketId);
        const sessionId = ticket?.channels[0]?.address.sessionId;
        if (sessionId) {
          await this.eventStore
            .append(
              sessionId,
              newId("run"),
              {
                type: "bot.file.produced",
                ticketId: fact.ticketId,
                file: {
                  ...fact.file,
                  category:
                    fact.file.category === "page" || fact.file.category === "app"
                      ? fact.file.category
                      : "file",
                  deliveryRole: fact.file.deliveryRole ?? "intermediate",
                  ...(fact.file.deliverableId ? { deliverableId: fact.file.deliverableId } : {}),
                  source: "bot_produced",
                  botId: bot.id,
                  ticketId: fact.ticketId
                }
              },
              { markUnreadForUsers: false }
            )
            .catch(() => {});
        }
        break;
      }
      case "worker.artifact.emitted": {
        const ticket = await repo.tickets.get(fact.ticketId);
        const sessionId = ticket?.channels[0]?.address.sessionId;
        if (sessionId) {
          await this.eventStore
            .append(
              sessionId,
              newId("run"),
              {
                type: "artifact.emitted",
                ticketId: fact.ticketId,
                artifact: fact.artifact
              },
              { markUnreadForUsers: false }
            )
            .catch(() => {});
        }
        break;
      }
    }
  }

  // --- 人类端工单查询与控制 RPC ---

  async listTickets(
    orgId: string,
    userId: string,
    input: { botId?: string; sessionId?: string; includeEnded?: boolean }
  ): Promise<BotTicketCard[]> {
    if (input.sessionId) {
      await this.chatSessions.assertChatOrSpaceAccess(input.sessionId, { userId, orgId });
      const bundle = await this.listSessionTicketsAndAttentions(input.sessionId);
      return input.includeEnded === false
        ? bundle.tickets.filter((t) => !t.ended)
        : bundle.tickets;
    }

    const accessibleBots = await this.botDirectory.listBots(orgId, userId);
    const botIds = input.botId
      ? accessibleBots.filter((b) => b.id === input.botId).map((b) => b.id)
      : accessibleBots.map((b) => b.id);
    if (botIds.length === 0) return [];

    const nameMap = new Map(accessibleBots.map((b) => [b.id, b.name]));
    const cards: BotTicketCard[] = [];
    for (const bid of botIds) {
      const repo = this.getRepo(bid);
      const tickets = input.includeEnded === false ? await repo.tickets.open() : await repo.tickets.list();
      for (const t of tickets) {
        cards.push(this.toProtocolTicketCard(bid, nameMap.get(bid) ?? "助手", t));
      }
    }
    return cards.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async getTicketDetail(
    orgId: string,
    userId: string,
    input: { botId: string; ticketId: string }
  ): Promise<BotTicketDetail> {
    const bot = await this.assertBotViewableByUser(orgId, userId, input.botId);
    const repo = this.getRepo(bot.id);
    const ticket = await repo.tickets.get(input.ticketId);
    if (!ticket) throw new HttpError(404, "TICKET_NOT_FOUND", "未找到对应的任务工单。");

    const [originTrig, subRows] = await Promise.all([
      repo.triggers.get(ticket.origin.triggerId),
      this.db.query<{ thread_key: string; context: boolean; bound: boolean }>(
        `SELECT thread_key, context, bound FROM sa_subscriptions WHERE bot_id = $1 AND ticket_id = $2`,
        [bot.id, ticket.id]
      )
    ]);

    const accessibleSessionIds = await this.assertUserCanAccessTicket(
      orgId,
      userId,
      bot,
      ticket,
      subRows.rows.map((r) => r.thread_key)
    );

    const card = this.toProtocolTicketCard(bot.id, bot.name, ticket);

    let requestedBy = ticket.mandate.actor.name?.trim() ?? "";
    if (!requestedBy && ticket.mandate.actor.source === "chat" && ticket.mandate.actor.id) {
      const userRes = await this.db
        .query<{ display_name: string | null }>(
          `SELECT display_name FROM cc_users WHERE id = $1 LIMIT 1`,
          [ticket.mandate.actor.id]
        )
        .catch(() => ({ rows: [] }));
      requestedBy = userRes.rows[0]?.display_name?.trim() ?? "";
    }
    if (requestedBy && requestedBy === ticket.mandate.actor.id && /^(?:usr|user)_/i.test(requestedBy)) {
      requestedBy = "";
    }

    const resolvedThreads: BotTicketDetail["threads"] = [];
    for (const r of subRows.rows) {
      let label: string | undefined;
      let threadRootId: string | undefined;
      if (r.thread_key.startsWith("chat:")) {
        const rest = r.thread_key.slice("chat:".length);
        const sep = rest.indexOf(":");
        if (sep > 0) {
          const sid = rest.slice(0, sep);
          const rootId = rest.slice(sep + 1);
          if (accessibleSessionIds && !accessibleSessionIds.has(sid)) {
            continue;
          }
          if (sid === card.sessionId && rootId) {
            threadRootId = rootId;
          }
          if (rootId) {
            const evRes = await this.db
              .query<{ event_json: unknown }>(
                `SELECT event_json FROM cc_chat_events
                 WHERE session_id = $1 AND (message_id = $2 OR thread_root_id = $2)
                 ORDER BY seq ASC LIMIT 1`,
                [sid, rootId]
              )
              .catch(() => ({ rows: [] }));
            const evObj = parseJsonValue<{ content?: unknown }>(evRes.rows[0]?.event_json, {});
            if (typeof evObj.content === "string") {
              const firstLine = evObj.content.replace(/\s+/g, " ").trim();
              if (firstLine) {
                label = firstLine.length > 28 ? `${firstLine.slice(0, 28)}…` : firstLine;
              }
            }
          }
          if (!label) {
            const sessRes = await this.db
              .query<{ title: string | null }>(
                `SELECT title FROM cc_cloud_sessions WHERE id = $1 LIMIT 1`,
                [sid]
              )
              .catch(() => ({ rows: [] }));
            const title = sessRes.rows[0]?.title?.trim();
            label = title || "对话话题";
          }
        } else {
          label = "对话话题";
        }
      } else if (r.thread_key.startsWith("routine:")) {
        if (accessibleSessionIds) {
          continue;
        }
        const routineId = r.thread_key.slice("routine:".length);
        const rtnRes = await this.db
          .query<{ name: string | null }>(
            `SELECT name FROM cc_routines WHERE id = $1 LIMIT 1`,
            [routineId]
          )
          .catch(() => ({ rows: [] }));
        const rtnName = rtnRes.rows[0]?.name?.trim();
        label = rtnName ? `例行任务「${rtnName}」` : "定时任务";
      } else {
        label = "关联话题";
      }
      resolvedThreads.push({
        thread: r.thread_key,
        ...(label ? { label } : {}),
        ...(threadRootId ? { threadRootId } : {}),
        ...(r.context ? { context: true } : {}),
        ...(r.bound ? { bound: true } : {})
      });
    }

    return {
      ...card,
      scope: ticket.mandate.scope,
      requestedBy,
      originTriggerId: ticket.origin.triggerId,
      ...(originTrig ? { originText: originTrig.text } : {}),
      threads: resolvedThreads,
      assignments: ticket.assignments.map((a) => ({
        id: a.id,
        state: a.state,
        createdAt: a.createdAt,
        ...(a.startedAt ? { startedAt: a.startedAt } : {}),
        ...(a.endedAt ? { endedAt: a.endedAt } : {}),
        ...(a.endedReason ? { endedReason: a.endedReason } : {}),
        ...(a.report ? { report: a.report } : {})
      })),
      ...(ticket.delivery ? { deliveryError: ticket.delivery } : {})
    };
  }

  async stopTicket(
    orgId: string,
    userId: string,
    input: { botId: string; ticketId: string; reason?: string }
  ): Promise<BotTicketCard> {
    const bot = await this.assertBotViewableByUser(orgId, userId, input.botId);
    const ticket = await this.getRepo(bot.id).tickets.get(input.ticketId);
    if (!ticket) throw new HttpError(404, "TICKET_NOT_FOUND", "未找到对应的任务工单。");
    await this.assertUserCanAccessTicket(orgId, userId, bot, ticket);
    const updated = await this.getEngine(bot.id).stopTicket(
      input.ticketId,
      input.reason?.trim() || "由用户手动停止"
    );
    await this.broadcastTicketUpdate(bot.id, updated);
    this.effects.kick(true);
    return this.toProtocolTicketCard(bot.id, bot.name, updated);
  }

  async retryTicket(
    orgId: string,
    userId: string,
    input: { botId: string; ticketId: string }
  ): Promise<BotTicketCard> {
    const bot = await this.assertBotViewableByUser(orgId, userId, input.botId);
    if (isBotDisabled(bot)) {
      throw new HttpError(403, "BOT_DISABLED", "该 Bot 已被组织管理员停用，无法重试任务。");
    }
    const ticket = await this.getRepo(bot.id).tickets.get(input.ticketId);
    if (!ticket) throw new HttpError(404, "TICKET_NOT_FOUND", "未找到对应的任务工单。");
    await this.assertUserCanAccessTicket(orgId, userId, bot, ticket);
    try {
      const updated = await this.getEngine(bot.id).retryTicket(input.ticketId);
      await this.broadcastTicketUpdate(bot.id, updated);
      this.effects.kick(true);
      return this.toProtocolTicketCard(bot.id, bot.name, updated);
    } catch (err) {
      if (err instanceof UserError) {
        throw new HttpError(err.missing ? 404 : 400, err.code.toUpperCase(), err.message);
      }
      throw err;
    }
  }

  /**
   * 供中控管理员运行态治理服务调用：停止任意组织内 Bot 的指定任务工单。
   * @author ding.shichen
   */
  async stopTicketAsAdmin(
    bot: BotRow,
    ticketId: string,
    reason?: string
  ): Promise<BotTicketCard> {
    try {
      const updated = await this.getEngine(bot.id).stopTicket(
        ticketId,
        reason?.trim() || "由组织管理员手动停止"
      );
      await this.broadcastTicketUpdate(bot.id, updated);
      this.effects.kick(true);
      return this.toProtocolTicketCard(bot.id, bot.name, updated);
    } catch (err) {
      if (err instanceof UserError) {
        throw new HttpError(err.missing ? 404 : 400, err.code.toUpperCase(), err.message);
      }
      throw err;
    }
  }

  /**
   * 供中控管理员运行态治理服务调用：重试任意组织内 Bot 的失败或异常工单。
   * @author ding.shichen
   */
  async retryTicketAsAdmin(bot: BotRow, ticketId: string): Promise<BotTicketCard> {
    if (isBotDisabled(bot)) {
      throw new HttpError(403, "BOT_DISABLED", "该 Bot 已被组织管理员停用，请先启用后再重试任务。");
    }
    try {
      const updated = await this.getEngine(bot.id).retryTicket(ticketId);
      await this.broadcastTicketUpdate(bot.id, updated);
      this.effects.kick(true);
      return this.toProtocolTicketCard(bot.id, bot.name, updated);
    } catch (err) {
      if (err instanceof UserError) {
        throw new HttpError(err.missing ? 404 : 400, err.code.toUpperCase(), err.message);
      }
      throw err;
    }
  }

  /**
   * 供中控管理员运行态治理服务读取指定 Bot 的领域仓库与工单卡片转换。
   * @author ding.shichen
   */
  getBotRepositoryForAdmin(botId: string): Repositories {
    return this.getRepo(botId);
  }

  toAdminTicketCard(botId: string, botName: string, ticket: Ticket): BotTicketCard {
    return this.toProtocolTicketCard(botId, botName, ticket);
  }

  async resolveBotRoleModelsForAdmin(orgId: string) {
    return this.options.resolveBotRoleModels(orgId);
  }

  async unsubscribeThread(
    orgId: string,
    userId: string,
    input: { botId: string; thread: string }
  ): Promise<{ unsubscribed: boolean }> {
    const bot = await this.assertBotViewableByUser(orgId, userId, input.botId);
    await this.assertUserCanAccessThread(orgId, userId, bot, input.thread);
    const unsubscribed = await this.getEngine(bot.id).unsubscribe(input.thread);
    return { unsubscribed };
  }

  async abortChatSession(
    orgId: string,
    actor: { userId: string },
    input: { sessionId: string; botId?: string; ticketId?: string }
  ): Promise<{ aborted: boolean; abortedBotIds?: string[]; reason?: string }> {
    const session = await this.chatSessions.assertChatOrSpaceAccess(input.sessionId, {
      userId: actor.userId,
      orgId
    });
    if (session.kind === "user_dm") {
      return { aborted: false };
    }
    const { tickets } = await this.listSessionTicketsAndAttentions(input.sessionId);
    // 仅停止正在执行或排队中的工单，保留「待你回答」「待验收」「受阻」「失败」等待人处理的任务 (#339)
    const activeTickets = tickets.filter(
      (t) =>
        !t.ended &&
        (t.state === "working" || t.state === "working/queued") &&
        (!input.botId || t.botId === input.botId) &&
        (!input.ticketId || t.ticketId === input.ticketId)
    );
    const abortedBots = new Set<string>();
    for (const card of activeTickets) {
      await this.getEngine(card.botId)
        .stopTicket(card.ticketId, "用户在对话中停止")
        .catch(() => {});
      abortedBots.add(card.botId);
    }

    if (!input.ticketId) {
      let targetBotIds: string[] = [];
      if (input.botId) {
        targetBotIds = [input.botId];
      } else if (session.kind === "bot_dm" && session.bot_id) {
        targetBotIds = [session.bot_id];
      } else if (session.kind === "group") {
        const partRes = await this.db.query<{ participant_id: string }>(
          `SELECT participant_id FROM cc_session_participants
           WHERE session_id = $1 AND participant_type = 'bot'`,
          [input.sessionId]
        );
        targetBotIds = partRes.rows.map((r) => r.participant_id);
      }

      for (const bid of targetBotIds) {
        const cancelled = await this.getEngine(bid)
          .abortSessionEvaluations(`chat:${input.sessionId}:`)
          .catch(() => ({ evalIds: [], clearedThreads: [] }));
        const bot = await this.botDirectory.getBotRow(bid);
        let routerStopped = false;
        if (bot) {
          const stopRes = await this.sandboxClient
            .stopRouter(bot, {
              evalIds: cancelled.evalIds,
              chatSessionId: input.sessionId,
              reason: "用户在对话中停止"
            })
            .catch(() => ({ stopped: false }));
          routerStopped = stopRes.stopped;
        }
        if (
          cancelled.evalIds.length > 0 ||
          cancelled.clearedThreads.length > 0 ||
          routerStopped
        ) {
          abortedBots.add(bid);
          if (bot) {
            await this.eventStore
              .append(
                input.sessionId,
                newId("run"),
                {
                  type: "bot.router.state",
                  botId: bot.id,
                  botName: bot.name,
                  state: "idle"
                },
                { markUnreadForUsers: false }
              )
              .catch(() => {});
          }
        }
      }
    }

    if (abortedBots.size === 0) {
      return { aborted: false, abortedBotIds: [], reason: "当前没有进行中的任务。" };
    }
    this.effects.kick(true);
    return { aborted: true, abortedBotIds: Array.from(abortedBots) };
  }

  // --- 内部辅助 ---

  private async handleDomainEvent(
    botId: string,
    type: string,
    data: Record<string, unknown>
  ): Promise<void> {
    if (type === "ticket.created" || type === "ticket.resumed" || type === "ticket.ended") {
      const ticketId = String(data.ticketId ?? "");
      if (!ticketId) return;
      const ticket = await this.getRepo(botId).tickets.get(ticketId);
      if (ticket) {
        await this.broadcastTicketUpdate(botId, ticket);
      }
      if (type === "ticket.ended") {
        const noticeKey = `ticket_ended:${ticketId}:${Date.now()}`;
        await this.effects.enqueue(this.db, botId, "notice", noticeKey, {
          requestId: noticeKey,
          text: JSON.stringify({
            kind: "ticket_ended",
            ticket_id: ticketId,
            outcome: data.outcome,
            by: data.by
          })
        });
      }
    }
  }

  private async broadcastTicketUpdate(botId: string, ticket: Ticket): Promise<void> {
    const bot = await this.botDirectory.getBotRow(botId);
    if (!bot) return;
    const card = this.toProtocolTicketCard(bot.id, bot.name, ticket);
    const sessionIds = new Set<string>();
    for (const ch of ticket.channels) {
      if (ch.address.sessionId) sessionIds.add(ch.address.sessionId);
    }
    for (const sid of sessionIds) {
      await this.eventStore
        .append(
          sid,
          newId("run"),
          {
            type: "bot.ticket.updated",
            ticket: card
          },
          {
            markUnreadForUsers: false,
            threadRootId: card.threadRootId
          }
        )
        .catch(() => {});
    }
  }

  private async emitAttentionResolved(
    sessionId: string,
    attentionId: string,
    ticketId: string,
    resolution: "answered" | "cleared" | "ended"
  ): Promise<void> {
    await this.eventStore
      .append(
        sessionId,
        newId("run"),
        {
          type: "bot.attention.resolved",
          attentionId,
          ticketId,
          resolution
        },
        { markUnreadForUsers: false }
      )
      .catch(() => {});
  }

  private async enqueueWorkerReportRelay(
    botId: string,
    ticket: Ticket,
    state: string,
    summary: string,
    answerTo?: string
  ): Promise<void> {
    const relay = buildWorkerReportRelay({ ticket, state, summary, answerTo });
    const reqId = `report:${key(ticket.id, state, summary, answerTo ?? "", ticket.updatedAt)}`;
    await this.effects.enqueue(this.db, botId, "relay", reqId, {
      requestId: reqId,
      text: JSON.stringify(relay)
    });
  }

  private async findParentTrigger(
    repo: Repositories,
    botId: string,
    trigger: Trigger
  ): Promise<Trigger | undefined> {
    const replyToMsgId =
      typeof trigger.meta.replyToMessageId === "string" ? trigger.meta.replyToMessageId : undefined;
    if (!replyToMsgId) return undefined;
    return repo.triggers.get(key("chat", botId, replyToMsgId));
  }

  private toProtocolTicketCard(botId: string, botName: string, ticket: Ticket): BotTicketCard {
    const primaryChannel = ticket.channels[0];
    const sessionId = primaryChannel?.address.sessionId;
    const threadRootId = primaryChannel?.address.threadRootId;
    return {
      ticketId: ticket.id,
      botId,
      botName,
      ...(sessionId ? { sessionId } : {}),
      ...(threadRootId ? { threadRootId } : {}),
      title: ticket.title,
      shortName: ticket.execution?.name ?? `task-${ticket.id.slice(0, 6)}`,
      state: ticketCardState(ticket),
      strength: ticket.mandate.strength,
      canRetry: canRetry(ticket),
      preview: preview(latestReport(ticket)?.summary ?? ""),
      ...(ticket.attention ? { attention: ticket.attention } : {}),
      ...(ticket.ended ? { ended: ticket.ended } : {}),
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt
    };
  }

  private async resolveAttentionRecipientUserId(
    botId: string,
    ticket: Ticket,
    prefetchedTriggers?: ReadonlyMap<string, Trigger>
  ): Promise<string | undefined> {
    const repo = this.getRepo(botId);
    const getTrigger = async (id: string): Promise<Trigger | undefined> => {
      if (prefetchedTriggers) {
        return prefetchedTriggers.get(`${botId}:${id}`);
      }
      return repo.triggers.get(id);
    };
    const triggerId = ticket.attention?.triggerId ?? ticket.origin.triggerId;
    if (triggerId) {
      const trig = await getTrigger(triggerId);
      if (trig?.actor.source === "chat" && trig.actor.id) {
        return trig.actor.id;
      }
    }
    if (ticket.origin.triggerId && ticket.origin.triggerId !== triggerId) {
      const orig = await getTrigger(ticket.origin.triggerId);
      if (orig?.actor.source === "chat" && orig.actor.id) {
        return orig.actor.id;
      }
    }
    if (ticket.mandate.actor.source === "chat" && ticket.mandate.actor.id) {
      return ticket.mandate.actor.id;
    }
    return undefined;
  }

  /**
   * 巡检超时未回复的「待你回答」工单并按 recipientUserId 幂等发送一次短中文提醒。
   * @author ding.shichen
   */
  async checkOverdueAttentions(): Promise<void> {
    const afterMs = this.options.attentionReminderAfterMs;
    if (!afterMs || afterMs <= 0 || this.closed || this.draining) return;
    const res = await this.db.query<{ id: string; bot_id: string }>(
      `SELECT id, bot_id
       FROM sa_tickets
       WHERE ended IS NULL AND attention IS NOT NULL`
    );
    const nowMs = Date.now();
    for (const row of res.rows) {
      const ticket = await this.getRepo(row.bot_id).tickets.get(row.id);
      if (!ticket || ticket.ended || !ticket.attention) continue;
      const attKey = `${ticket.id}:${ticket.attention.id}`;
      if (this.remindedAttentionIds.has(attKey)) continue;
      const updatedMs = Date.parse(ticket.updatedAt);
      let observed = this.attentionObservedAt.get(attKey);
      if (observed === undefined) {
        observed = Number.isFinite(updatedMs) ? updatedMs : nowMs;
        this.attentionObservedAt.set(attKey, observed);
      }
      if (nowMs - observed < afterMs) continue;
      this.remindedAttentionIds.add(attKey);

      const bot = await this.botDirectory.getBotRow(row.bot_id);
      if (!bot || isBotDisabled(bot)) continue;
      const recipientUserId = await this.resolveAttentionRecipientUserId(row.bot_id, ticket);
      const sessionIds = new Set<string>();
      for (const ch of ticket.channels) {
        if (ch.address.sessionId) sessionIds.add(ch.address.sessionId);
      }
      for (const sid of sessionIds) {
        await this.eventStore
          .append(
            sid,
            newId("run"),
            {
              type: "bot.notice",
              noticeId: `ntc_att_rem_${ticket.id}_${ticket.attention.id}`,
              botId: bot.id,
              botName: bot.name,
              reason: "system",
              content: `「${ticket.title}」仍在等待确认，处理后将继续执行。`,
              ...(recipientUserId ? { recipientUserId } : {})
            },
            { markUnreadForUsers: false }
          )
          .catch(() => {});
      }
    }
  }

  private async listSessionTicketsAndAttentions(
    sessionId: string,
    viewerUserId?: string
  ): Promise<{
    tickets: BotTicketCard[];
    pendingAttentions: BotTicketAttention[];
  }> {
    type TicketWithBotRow = TicketRow & { bot_name: string };
    const rows = await this.db.query<TicketWithBotRow>(
      `SELECT t.*, b.name AS bot_name
       FROM sa_tickets t
       JOIN cc_bots b ON b.id = t.bot_id
       WHERE EXISTS (
         SELECT 1
         FROM sa_subscriptions s
         WHERE s.bot_id = t.bot_id
           AND s.ticket_id = t.id
           AND s.thread_key LIKE $1
       )
          OR t.channels::text LIKE $2`,
      [`chat:${sessionId}:%`, `%"sessionId":"${sessionId}"%`]
    );
    const hydratedTickets = await hydrateTickets(this.db, rows.rows);
    const tickets: BotTicketCard[] = [];
    const pendingAttentions: BotTicketAttention[] = [];

    // 批量预加载待确认工单关联的 Trigger，避免多工单待确认时逐条查询 sa_triggers
    const attentionTriggerIds = new Set<string>();
    const attentionBotIds = new Set<string>();
    for (let i = 0; i < hydratedTickets.length; i += 1) {
      const t = hydratedTickets[i]!;
      const r = rows.rows[i]!;
      if (!t.ended && t.attention) {
        if (t.attention.triggerId) {
          attentionTriggerIds.add(t.attention.triggerId);
          attentionBotIds.add(r.bot_id);
        }
        if (t.origin.triggerId) {
          attentionTriggerIds.add(t.origin.triggerId);
          attentionBotIds.add(r.bot_id);
        }
      }
    }

    let prefetchedTriggers: Map<string, Trigger> | undefined;
    if (attentionTriggerIds.size > 0) {
      const trigRes = await this.db.query<{ id: string; bot_id: string; value: unknown }>(
        `SELECT id, bot_id, value
         FROM sa_triggers
         WHERE id = ANY($1::text[]) AND bot_id = ANY($2::text[])`,
        [Array.from(attentionTriggerIds), Array.from(attentionBotIds)]
      );
      prefetchedTriggers = new Map<string, Trigger>();
      for (const tr of trigRes.rows) {
        const parsed = parseJsonValue<Trigger | null>(tr.value, null);
        if (parsed) {
          prefetchedTriggers.set(`${tr.bot_id}:${tr.id}`, parsed);
        }
      }
    }

    for (let i = 0; i < hydratedTickets.length; i += 1) {
      const t = hydratedTickets[i]!;
      const r = rows.rows[i]!;
      const card = this.toProtocolTicketCard(r.bot_id, r.bot_name, t);
      tickets.push(card);
      if (!t.ended && t.attention) {
        const recipientUserId = await this.resolveAttentionRecipientUserId(
          r.bot_id,
          t,
          prefetchedTriggers
        );
        if (!viewerUserId || !recipientUserId || recipientUserId === viewerUserId) {
          pendingAttentions.push({
            id: t.attention.id,
            ticketId: t.id,
            ticketTitle: t.title,
            botId: r.bot_id,
            botName: r.bot_name,
            sessionId,
            ...(recipientUserId ? { recipientUserId } : {}),
            ...(card.threadRootId ? { threadRootId: card.threadRootId } : {}),
            ...(t.attention.triggerId ? { triggerId: t.attention.triggerId } : {}),
            question: t.attention.question,
            createdAt: t.updatedAt
          });
        }
      }
    }

    // 补充查询 cc_browser_leases 中仍处于活跃人工接管态的 Bot 租约，确保刷新网页或切换会话后接管卡片不丢失
    if (this.options.browserPoolService) {
      const activeTakeoverLeases = await this.options.browserPoolService
        .listActiveBotTakeoverLeasesForSession(sessionId)
        .catch(() => []);
      const ticketById = new Map(tickets.map((t) => [t.ticketId, t]));
      const botRowCache = new Map<string, Awaited<ReturnType<typeof this.botDirectory.getBotRow>>>();
      for (const lease of activeTakeoverLeases) {
        if (!lease.ticket_id) continue;
        const ticketCard = ticketById.get(lease.ticket_id);
        if (ticketCard?.ended) continue;
        let botRow = botRowCache.get(lease.scope_id);
        if (botRow === undefined && !botRowCache.has(lease.scope_id)) {
          botRow = await this.botDirectory.getBotRow(lease.scope_id).catch(() => null);
          botRowCache.set(lease.scope_id, botRow);
        }
        if (!botRow) continue;
        const recipientUserId = botRow.owner_user_id;
        if (viewerUserId && viewerUserId !== recipientUserId) {
          continue;
        }
        const attId = lease.takeover_attention_id || `att_bt_${lease.lease_id}`;
        if (pendingAttentions.some((a) => a.id === attId || a.takeover?.leaseId === lease.lease_id)) {
          continue;
        }
        const expiresAtIso =
          lease.takeover_deadline_at instanceof Date
            ? lease.takeover_deadline_at.toISOString()
            : typeof lease.takeover_deadline_at === "string"
              ? lease.takeover_deadline_at
              : lease.expires_at instanceof Date
                ? lease.expires_at.toISOString()
                : typeof lease.expires_at === "string"
                  ? lease.expires_at
                  : undefined;
        const createdAtIso =
          lease.last_heartbeat_at instanceof Date
            ? lease.last_heartbeat_at.toISOString()
            : typeof lease.last_heartbeat_at === "string"
              ? lease.last_heartbeat_at
              : new Date().toISOString();
        pendingAttentions.push({
          id: attId,
          kind: "browser_takeover",
          ticketId: lease.ticket_id,
          ticketTitle: ticketCard?.title ?? "浏览器人工接管",
          botId: botRow.id,
          botName: botRow.name,
          sessionId,
          recipientUserId,
          ...(ticketCard?.threadRootId ? { threadRootId: ticketCard.threadRootId } : {}),
          question: "浏览器遇到登录验证或人机挑战，需要人工接管处理。",
          takeover: {
            leaseId: lease.lease_id,
            reason: lease.takeover_reason ?? "manual",
            url: lease.takeover_url ?? "about:blank",
            channel: "vnc",
            ...(lease.takeover_screenshot_encrypted ? { hasScreenshot: true } : {}),
            ...(expiresAtIso ? { expiresAt: expiresAtIso } : {})
          },
          createdAt: createdAtIso
        });
      }
    }

    tickets.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { tickets, pendingAttentions };
  }

  private async listThreadTickets(
    sessionId: string,
    rootMessageId: string
  ): Promise<BotTicketCard[]> {
    type TicketWithBotRow = TicketRow & { bot_name: string };
    const tKey = `chat:${sessionId}:${rootMessageId}`;
    const rows = await this.db.query<TicketWithBotRow>(
      `SELECT t.*, b.name AS bot_name
       FROM sa_subscriptions s
       JOIN sa_tickets t ON t.id = s.ticket_id AND t.bot_id = s.bot_id
       JOIN cc_bots b ON b.id = s.bot_id
       WHERE s.thread_key = $1`,
      [tKey]
    );
    const hydratedTickets = await hydrateTickets(this.db, rows.rows);
    return hydratedTickets.map((t, idx) => {
      const r = rows.rows[idx]!;
      return this.toProtocolTicketCard(r.bot_id, r.bot_name, t);
    });
  }

  private async stopAllTicketsInSession(sessionId: string, reason: string): Promise<void> {
    const { tickets } = await this.listSessionTicketsAndAttentions(sessionId);
    for (const card of tickets) {
      if (!card.ended) {
        await this.getEngine(card.botId).stopTicket(card.ticketId, reason).catch(() => {});
      }
    }
    this.effects.kick(true);
  }

  private async stopBotTicketsInSession(
    botId: string,
    sessionId: string,
    reason: string
  ): Promise<void> {
    const { tickets } = await this.listSessionTicketsAndAttentions(sessionId);
    for (const card of tickets) {
      if (card.botId === botId && !card.ended) {
        await this.getEngine(botId).stopTicket(card.ticketId, reason).catch(() => {});
      }
    }
    this.effects.kick(true);
  }

  /**
   * 组织管理员停用 Bot 时收敛其进行中工单、挂起线程与待发送队列，并切断实时会话订阅。
   * @author ding.shichen
   */
  private async handleBotDisabled(
    botId: string,
    dmSessionIds: string[],
    routineIds: string[] = []
  ): Promise<void> {
    const disabledRoutinesRes = await this.db.query<{ id: string }>(
      `UPDATE cc_routines
       SET enabled = FALSE,
           webhook_enabled = FALSE,
           webhook_secret_hash = NULL,
           updated_at = NOW()
       WHERE bot_id = $1
         AND (enabled = TRUE OR webhook_enabled = TRUE OR webhook_secret_hash IS NOT NULL)
       RETURNING id`,
      [botId]
    );
    const routineIdSet = new Set<string>([
      ...routineIds,
      ...disabledRoutinesRes.rows.map((r) => r.id)
    ]);
    if (routineIdSet.size > 0) {
      this.options.onRoutinesDisabled?.(Array.from(routineIdSet));
    }
    const bot = await this.botDirectory.getBotRow(botId);
    if (bot) {
      await this.options.browserPoolService
        ?.releaseLeasesByScope(bot.org_id, "bot", botId)
        .catch(() => {});
    }
    const repo = this.getRepo(botId);
    const openTickets = await repo.tickets.open();
    const engine = this.getEngine(botId);
    for (const ticket of openTickets) {
      await engine.stopTicket(ticket.id, "Bot 已被组织管理员停用").catch(() => {});
    }
    await this.db.query(
      `UPDATE sa_threads SET pending = '{}', evaluating = NULL WHERE bot_id = $1`,
      [botId]
    );
    await this.db.query(
      `DELETE FROM sa_effects WHERE bot_id = $1 AND kind <> 'stop'`,
      [botId]
    );
    await this.db.query(
      `UPDATE sa_outbox
       SET status = 'dropped', dropped_reason = 'bot_disabled'
       WHERE bot_id = $1 AND status = 'pending'`,
      [botId]
    );
    if (bot) {
      await this.sandboxClient
        .stopRouter(bot, {
          evalIds: [],
          reason: "Bot 已被组织管理员停用"
        })
        .catch(() => {});
      this.sandboxClient.clearBotTimers(bot.runtime_space_id, botId);
    }
    this.effects.kick(true);
    this.enginesByBot.delete(botId);
    this.reposByBot.delete(botId);
    if (dmSessionIds.length > 0) {
      this.options.onSessionsDeleted?.(dmSessionIds);
    }
  }

  private buildWorkerStagedAttachmentPath(attId: string, fileName: string): string {
    const safeId = attId.replace(/[^A-Za-z0-9._-]+/g, "_") || "att";
    const safeName =
      path
        .basename(fileName)
        .replace(/[\s/\\:*?"<>|\x00-\x1f]+/g, "_") || "attachment";
    return `/attachments/${safeId}_${safeName}`;
  }

  private async recordTicketStagedAttachments(
    botId: string,
    ticketId: string,
    records: ReadonlyArray<{
      attachmentId: string;
      originalPath: string;
      localPath: string;
      name: string;
      mimeType?: string;
    }>
  ): Promise<void> {
    for (const rec of records) {
      await this.db.query(
        `INSERT INTO sa_ticket_staged_attachments (
           bot_id, ticket_id, attachment_id, original_path, local_path, name, mime_type
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (bot_id, ticket_id, attachment_id, original_path)
         DO UPDATE SET
           local_path = EXCLUDED.local_path,
           name = EXCLUDED.name,
           mime_type = EXCLUDED.mime_type,
           staged_at = NOW()`,
        [
          botId,
          ticketId,
          rec.attachmentId,
          rec.originalPath,
          rec.localPath,
          rec.name,
          rec.mimeType ?? null
        ]
      );
    }
  }

  private async prepareTriggerAttachmentsForWorker(
    bot: BotRow,
    triggers: readonly Trigger[]
  ): Promise<{
    triggers: Trigger[];
    stagedAttachments: SandboxStagedAttachment[];
    stagedRecords: Array<{
      attachmentId: string;
      originalPath: string;
      localPath: string;
      name: string;
      mimeType?: string;
    }>;
  }> {
    const requestedChatSessionByAttId = new Map<string, string>();
    const requestedSandboxUploads = new Map<
      string,
      { attId: string; sessionId: string; uploaderUserId: string; normPath: string }
    >();

    for (const trig of triggers) {
      const sessionId = trig.channel?.address?.sessionId || trig.conversation.id;
      if (!sessionId) continue;
      const uploaderUserId = trig.actor.id?.trim() ?? "";
      for (const att of trig.attachments ?? []) {
        if (!att.path) continue;
        const normPath = normalizeLibraryFilePath(att.path);
        if (!normPath) continue;
        const chatMatch = CHAT_ATTACHMENT_PATH_RE.exec(normPath);
        if (chatMatch?.[1]) {
          requestedChatSessionByAttId.set(chatMatch[1], sessionId);
          continue;
        }
        const segments = normPath.split("/").filter(Boolean);
        const isSandboxUploadPath =
          segments.length === 3 &&
          segments[0] === ".tracking-harness" &&
          segments[1] === "uploads" &&
          Boolean(segments[2]) &&
          segments[2] !== "." &&
          segments[2] !== "..";
        const attId = typeof att.id === "string" ? att.id.trim() : "";
        if (isSandboxUploadPath && attId && uploaderUserId) {
          requestedSandboxUploads.set(
            `${sessionId}::${uploaderUserId}::${attId}::${normPath}`,
            {
              attId,
              sessionId,
              uploaderUserId,
              normPath
            }
          );
        }
      }
    }

    if (requestedChatSessionByAttId.size === 0 && requestedSandboxUploads.size === 0) {
      return { triggers: [...triggers], stagedAttachments: [], stagedRecords: [] };
    }

    const stagedChatByAttId = new Map<string, SandboxStagedAttachment>();
    const stagedRecordsByKey = new Map<
      string,
      {
        attachmentId: string;
        originalPath: string;
        localPath: string;
        name: string;
        mimeType?: string;
      }
    >();

    if (requestedChatSessionByAttId.size > 0) {
      const attIds = Array.from(requestedChatSessionByAttId.keys());
      const attRes = await this.db.query<{
        id: string;
        session_id: string;
        name: string;
        mime_type: string;
        data_base64: string;
      }>(
        `SELECT id, session_id, name, mime_type, data_base64
         FROM cc_chat_attachments
         WHERE org_id = $1 AND id = ANY($2::text[])`,
        [bot.org_id, attIds]
      );

      for (const row of attRes.rows) {
        const expectedSessionId = requestedChatSessionByAttId.get(row.id);
        if (!expectedSessionId || row.session_id !== expectedSessionId) continue;
        const localPath = this.buildWorkerStagedAttachmentPath(row.id, row.name);
        stagedChatByAttId.set(row.id, {
          id: row.id,
          name: row.name,
          localPath,
          mimeType: row.mime_type,
          contentBase64: row.data_base64
        });
      }
    }

    const stagedSandboxByKey = new Map<string, SandboxStagedAttachment>();
    if (requestedSandboxUploads.size > 0) {
      const sandboxAttIds = Array.from(
        new Set(Array.from(requestedSandboxUploads.values()).map((r) => r.attId))
      );
      const sandboxRes = await this.db.query<{
        id: string;
        session_id: string;
        uploader_user_id: string;
        name: string;
        path: string;
        mime_type: string;
        owner_user_id: string;
      }>(
        `SELECT u.id, u.session_id, u.uploader_user_id, u.name, u.path, u.mime_type, s.owner_user_id
         FROM cc_bot_dm_sandbox_uploads u
         JOIN cc_cloud_sessions s ON s.id = u.session_id AND s.org_id = u.org_id
         WHERE u.org_id = $1
           AND s.kind = 'bot_dm'
           AND s.bot_id = $2
           AND u.id = ANY($3::text[])`,
        [bot.org_id, bot.id, sandboxAttIds]
      );

      for (const row of sandboxRes.rows) {
        const rowNormPath = normalizeLibraryFilePath(row.path);
        const lookupKey = `${row.session_id}::${row.uploader_user_id}::${row.id}::${rowNormPath}`;
        const req = requestedSandboxUploads.get(lookupKey);
        if (!req) continue;
        if (
          row.uploader_user_id !== req.uploaderUserId ||
          row.owner_user_id !== req.uploaderUserId
        ) {
          continue;
        }
        const localPath = this.buildWorkerStagedAttachmentPath(row.id, row.name);
        stagedSandboxByKey.set(lookupKey, {
          id: row.id,
          name: row.name,
          localPath,
          mimeType: row.mime_type,
          sandboxSourcePath: rowNormPath
        });
      }
    }

    if (stagedChatByAttId.size === 0 && stagedSandboxByKey.size === 0) {
      return { triggers: [...triggers], stagedAttachments: [], stagedRecords: [] };
    }

    const stagedList: SandboxStagedAttachment[] = [];
    const seenStagedLocal = new Set<string>();
    const enqueueStaged = (
      staged: SandboxStagedAttachment,
      originalNormPath: string
    ) => {
      if (!seenStagedLocal.has(staged.localPath)) {
        seenStagedLocal.add(staged.localPath);
        stagedList.push(staged);
      }
      const recKey = `${staged.id}::${originalNormPath}`;
      if (!stagedRecordsByKey.has(recKey)) {
        stagedRecordsByKey.set(recKey, {
          attachmentId: staged.id,
          originalPath: originalNormPath,
          localPath: staged.localPath,
          name: staged.name,
          ...(staged.mimeType ? { mimeType: staged.mimeType } : {})
        });
      }
    };

    const rewrittenTriggers = triggers.map((trig) => {
      if (!trig.attachments?.length) return trig;
      const sessionId = trig.channel?.address?.sessionId || trig.conversation.id;
      if (!sessionId) return trig;
      let changed = false;
      const nextAttachments = trig.attachments.map((att) => {
        if (!att.path) return att;
        const normPath = normalizeLibraryFilePath(att.path);
        if (!normPath) return att;
        const chatMatch = CHAT_ATTACHMENT_PATH_RE.exec(normPath);
        if (chatMatch?.[1]) {
          const staged = stagedChatByAttId.get(chatMatch[1]);
          if (!staged || requestedChatSessionByAttId.get(staged.id) !== sessionId) return att;
          changed = true;
          enqueueStaged(staged, normPath);
          return { ...att, path: staged.localPath };
        }
        const attId = typeof att.id === "string" ? att.id.trim() : "";
        const uploaderUserId = trig.actor.id?.trim() ?? "";
        if (attId && uploaderUserId) {
          const lookupKey = `${sessionId}::${uploaderUserId}::${attId}::${normPath}`;
          const staged = stagedSandboxByKey.get(lookupKey);
          if (staged) {
            changed = true;
            enqueueStaged(staged, normPath);
            return { ...att, path: staged.localPath };
          }
        }
        return att;
      });
      return changed ? { ...trig, attachments: nextAttachments } : trig;
    });

    return {
      triggers: rewrittenTriggers,
      stagedAttachments: stagedList,
      stagedRecords: Array.from(stagedRecordsByKey.values())
    };
  }

  /**
   * 校验调用者对目标工单所属会话的访问权限，防止同群成员跨会话读取/操控 Bot 拥有者的私聊或他群工单。
   * 返回 `null` 表示 Bot 拥有者/全部可见；否则返回该用户有权访问的 `sessionId` 集合。
   * @author ding.shichen
   */
  private async assertUserCanAccessTicket(
    orgId: string,
    userId: string,
    bot: BotRow,
    ticket: Ticket,
    knownThreadKeys?: string[]
  ): Promise<Set<string> | null> {
    if (await this.botDirectory.canUserAccessBot(bot, userId)) {
      return null;
    }
    const candidateSessionIds = new Set<string>();
    for (const ch of ticket.channels) {
      const sid = (ch.address as { sessionId?: unknown } | undefined)?.sessionId;
      if (typeof sid === "string" && sid.trim()) {
        candidateSessionIds.add(sid.trim());
      }
    }
    const threadKeys =
      knownThreadKeys ??
      (
        await this.db.query<{ thread_key: string }>(
          `SELECT thread_key FROM sa_subscriptions WHERE bot_id = $1 AND ticket_id = $2`,
          [bot.id, ticket.id]
        )
      ).rows.map((r) => r.thread_key);
    for (const tk of threadKeys) {
      if (!tk.startsWith("chat:")) continue;
      const rest = tk.slice("chat:".length);
      const sep = rest.indexOf(":");
      const sid = (sep > 0 ? rest.slice(0, sep) : rest).trim();
      if (sid) candidateSessionIds.add(sid);
    }

    if (candidateSessionIds.size === 0) {
      throw new HttpError(403, "FORBIDDEN", "无权访问该任务工单。");
    }

    const accessible = new Set<string>();
    for (const sid of candidateSessionIds) {
      try {
        await this.chatSessions.assertChatOrSpaceAccess(sid, { userId, orgId });
        accessible.add(sid);
      } catch {
        // 继续检查其余关联会话
      }
    }
    if (accessible.size === 0) {
      throw new HttpError(403, "FORBIDDEN", "无权访问该任务工单。");
    }
    return accessible;
  }

  /**
   * 校验调用者对目标话题键的退订权限：非 Bot 拥有者仅可退订自己所属聊天会话的话题。
   * @author ding.shichen
   */
  private async assertUserCanAccessThread(
    orgId: string,
    userId: string,
    bot: BotRow,
    thread: string
  ): Promise<void> {
    if (await this.botDirectory.canUserAccessBot(bot, userId)) {
      return;
    }
    const trimmed = thread.trim();
    if (!trimmed.startsWith("chat:")) {
      throw new HttpError(403, "FORBIDDEN", "无权操作该话题。");
    }
    const rest = trimmed.slice("chat:".length);
    const sep = rest.indexOf(":");
    const sessionId = (sep > 0 ? rest.slice(0, sep) : rest).trim();
    if (!sessionId) {
      throw new HttpError(400, "INVALID_THREAD", "无效的话题标识。");
    }
    await this.chatSessions.assertChatOrSpaceAccess(sessionId, { userId, orgId });
  }

  private async assertBotViewableByUser(
    orgId: string,
    userId: string,
    botId: string
  ): Promise<BotRow> {
    const bot = await this.botDirectory.getBotRow(botId);
    if (!bot || bot.org_id !== orgId) {
      throw new HttpError(404, "BOT_NOT_FOUND", "未找到对应的 Bot。");
    }
    if (await this.botDirectory.canUserAccessBot(bot, userId)) return bot;
    const coGroup = await this.db.query<{ present: number }>(
      `SELECT 1 AS present
       FROM cc_session_participants pu
       JOIN cc_session_participants pb
         ON pb.session_id = pu.session_id AND pb.participant_type = 'bot' AND pb.participant_id = $2
       WHERE pu.participant_type = 'user' AND pu.participant_id = $1
       LIMIT 1`,
      [userId, botId]
    );
    if (!coGroup.rows[0]) {
      throw new HttpError(403, "FORBIDDEN", "无权访问该 Bot。");
    }
    return bot;
  }
}

export function deriveSuperagentCallbackSecret(seed?: string): string {
  const envSecret = process.env.SUPERAGENT_CALLBACK_SECRET?.trim();
  if (envSecret) return envSecret;
  return crypto
    .createHash("sha256")
    .update(`superagent-callback::${seed ?? "default-dev-seed"}`)
    .digest("hex");
}
