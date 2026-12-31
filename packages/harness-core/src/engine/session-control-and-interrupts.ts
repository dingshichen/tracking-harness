import {
  normalizeClarifyingQuestions,
  type HarnessEventEnvelope,
  type IHarnessDriver,
  type SessionControlState,
  type SessionSummary
} from "@tracking-harness/protocol";
import type { HITLRequest } from "langchain";
import type { TakeoverInterruptPayload } from "../middleware/browser-takeover.js";
import type { ClarificationInterruptPayload } from "../middleware/clarifying-cards.js";
import type { PlanApprovalInterruptPayload } from "../middleware/plan-mode.js";
import type { ToolApprovalInterruptPayload } from "../middleware/tool-permissions.js";
import { createId, nowIso } from "../utils/id.js";
import type { PendingInterruptInfo } from "./engine-types.js";
import { resolveEffectiveEvents, restoreInterruptedTurnState } from "./event-history.js";
import type { SessionRuntimeState } from "./session-runtime-state.js";
import type { SettingsAndPolicyService } from "./settings-and-policy-service.js";

/**
 * 持久化在 `kvStore` 中的挂起中断元数据，确保进程重启后可无损还原审批来源、多工具并行中断 ID 列表与 HITL 工具计数。
 *
 * @author ding.shichen
 */
interface PersistedPendingInterruptMeta {
  interruptId: string;
  interruptIds?: string[];
  kind: PendingInterruptInfo["kind"];
  approvalKind?: PendingInterruptInfo["approvalKind"];
  approvalSource?: PendingInterruptInfo["approvalSource"];
  toolName?: string;
  hitlToolCount?: number;
  hitlToolNames?: string[];
  traceRunId?: string;
  activeSkillId?: string;
  assistantMessageId?: string;
  emittedAiMessageIds?: string[];
}

function parsePersistedPendingInterruptMeta(raw: unknown): PersistedPendingInterruptMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const interruptId = typeof rec.interruptId === "string" ? rec.interruptId : "";
  const kind =
    rec.kind === "approval" || rec.kind === "clarification" || rec.kind === "takeover"
      ? rec.kind
      : undefined;
  if (!interruptId || !kind) return null;

  const interruptIds = Array.isArray(rec.interruptIds)
    ? rec.interruptIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : undefined;
  const approvalKind =
    rec.approvalKind === "tool" || rec.approvalKind === "plan" ? rec.approvalKind : undefined;
  const approvalSource =
    rec.approvalSource === "custom" || rec.approvalSource === "hitl"
      ? rec.approvalSource
      : undefined;
  const toolName = typeof rec.toolName === "string" && rec.toolName ? rec.toolName : undefined;
  const hitlToolCount =
    typeof rec.hitlToolCount === "number" &&
    Number.isFinite(rec.hitlToolCount) &&
    rec.hitlToolCount >= 1
      ? Math.floor(rec.hitlToolCount)
      : undefined;
  const hitlToolNames = Array.isArray(rec.hitlToolNames)
    ? rec.hitlToolNames.filter((name): name is string => typeof name === "string" && name.length > 0)
    : undefined;
  const traceRunId =
    typeof rec.traceRunId === "string" && rec.traceRunId ? rec.traceRunId : undefined;
  const activeSkillId =
    typeof rec.activeSkillId === "string" && rec.activeSkillId ? rec.activeSkillId : undefined;
  const assistantMessageId =
    typeof rec.assistantMessageId === "string" && rec.assistantMessageId
      ? rec.assistantMessageId
      : undefined;
  const emittedAiMessageIds = Array.isArray(rec.emittedAiMessageIds)
    ? rec.emittedAiMessageIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : undefined;

  return {
    interruptId,
    ...(interruptIds?.length ? { interruptIds } : {}),
    kind,
    ...(approvalKind ? { approvalKind } : {}),
    ...(approvalSource ? { approvalSource } : {}),
    ...(toolName ? { toolName } : {}),
    ...(hitlToolCount !== undefined ? { hitlToolCount } : {}),
    ...(hitlToolNames?.length ? { hitlToolNames } : {}),
    ...(traceRunId ? { traceRunId } : {}),
    ...(activeSkillId ? { activeSkillId } : {}),
    ...(assistantMessageId ? { assistantMessageId } : {}),
    ...(emittedAiMessageIds?.length ? { emittedAiMessageIds } : {})
  };
}

/**
 * 封装多设备会话远程控制权（Remote Control）的恢复、认领、接管与释放，
 * 以及挂起中断状态（审批 / 澄清 / 接管）的持久化逆向恢复与分发。
 *
 * @author ding.shichen
 */
export class SessionControlAndInterruptManager {
  private static readonly PENDING_INTERRUPT_KV_NS = ["engine", "pending_interrupt_v1"];

  private readonly driver: IHarnessDriver;
  private readonly runtimeState: SessionRuntimeState;
  private readonly settingsService: SettingsAndPolicyService;
  /** 每个会话最多记住一个待恢复中断，新的中断会替换旧记录。 */
  private readonly pendingInterrupts = new Map<string, PendingInterruptInfo>();
  /** 当前持有会话写权限的客户端，跨窗口操作前先查这里。 */
  private readonly sessionControllers = new Map<string, SessionControlState>();
  private readonly resolvedControlLookups = new Set<string>();

  constructor(deps: {
    driver: IHarnessDriver;
    runtimeState: SessionRuntimeState;
    settingsService: SettingsAndPolicyService;
  }) {
    this.driver = deps.driver;
    this.runtimeState = deps.runtimeState;
    this.settingsService = deps.settingsService;
  }

  getPendingInterruptCount(): number {
    return this.pendingInterrupts.size;
  }

  getPendingInterrupt(sessionId: string): PendingInterruptInfo | undefined {
    return this.pendingInterrupts.get(sessionId);
  }

  private async savePendingInterrupt(
    sessionId: string,
    info: PendingInterruptInfo
  ): Promise<void> {
    this.pendingInterrupts.set(sessionId, info);
    const payload: Record<string, unknown> = {
      interruptId: info.interruptId,
      ...(info.interruptIds?.length ? { interruptIds: info.interruptIds } : {}),
      kind: info.kind,
      ...(info.approvalKind ? { approvalKind: info.approvalKind } : {}),
      ...(info.approvalSource ? { approvalSource: info.approvalSource } : {}),
      ...(info.toolName ? { toolName: info.toolName } : {}),
      ...(info.hitlToolCount !== undefined ? { hitlToolCount: info.hitlToolCount } : {}),
      ...(info.hitlToolNames?.length ? { hitlToolNames: info.hitlToolNames } : {}),
      ...(info.traceRunId ? { traceRunId: info.traceRunId } : {}),
      ...(info.activeSkillId ? { activeSkillId: info.activeSkillId } : {}),
      ...(info.assistantMessageId ? { assistantMessageId: info.assistantMessageId } : {}),
      ...(info.emittedAiMessageIds?.length
        ? { emittedAiMessageIds: info.emittedAiMessageIds }
        : {})
    };
    await this.driver.persistence.kvStore
      .put(SessionControlAndInterruptManager.PENDING_INTERRUPT_KV_NS, sessionId, payload)
      .catch(() => {});
  }

  private async readPersistedPendingInterrupt(
    sessionId: string
  ): Promise<PersistedPendingInterruptMeta | null> {
    const entry = await this.driver.persistence.kvStore
      .get(SessionControlAndInterruptManager.PENDING_INTERRUPT_KV_NS, sessionId)
      .catch(() => null);
    return parsePersistedPendingInterruptMeta(entry?.value);
  }

  deletePendingInterrupt(sessionId: string): void {
    this.pendingInterrupts.delete(sessionId);
    void this.driver.persistence.kvStore
      .delete(SessionControlAndInterruptManager.PENDING_INTERRUPT_KV_NS, sessionId)
      .catch(() => {});
  }

  /** 清理内存及持久化层中的挂起中断元数据。 */
  async clearPendingInterrupt(sessionId: string): Promise<void> {
    this.pendingInterrupts.delete(sessionId);
    await this.driver.persistence.kvStore
      .delete(SessionControlAndInterruptManager.PENDING_INTERRUPT_KV_NS, sessionId)
      .catch(() => {});
  }

  clearControlStateForSession(sessionId: string): void {
    this.deletePendingInterrupt(sessionId);
    this.sessionControllers.delete(sessionId);
    this.resolvedControlLookups.delete(sessionId);
  }

  /** 从单条控制权事件还原并缓存会话控制状态。 */
  private cacheControlFromEnvelope(
    sessionId: string,
    envelope: HarnessEventEnvelope | null | undefined
  ): SessionControlState | undefined {
    this.resolvedControlLookups.add(sessionId);
    if (!envelope || envelope.event.type !== "control.transferred") {
      return undefined;
    }
    const ev = envelope.event;
    const recovered: SessionControlState = {
      controllerClientId: ev.controllerClientId,
      ...(ev.controllerDeviceLabel ? { controllerDeviceLabel: ev.controllerDeviceLabel } : {}),
      controlledAt: envelope.timestamp,
      controlEpoch: ev.controlEpoch,
      allowRemoteControl: ev.allowRemoteControl ?? true
    };
    this.sessionControllers.set(sessionId, recovered);
    return recovered;
  }

  /**
   * 批量预热多个会话的远程控制权缓存，避免冷启动 `session.list` 时逐会话扫描事件日志。
   *
   * @author ding.shichen
   */
  async primeSessionControls(sessions: readonly SessionSummary[]): Promise<void> {
    if (!this.driver.persistence.events.readLatestByTypeBatch) return;
    const missingIds: string[] = [];
    for (const session of sessions) {
      if (session.lastSeq <= 0) continue;
      if (this.sessionControllers.has(session.id) || this.resolvedControlLookups.has(session.id)) {
        continue;
      }
      missingIds.push(session.id);
    }
    if (missingIds.length === 0) return;
    const latestMap = await this.driver.persistence.events.readLatestByTypeBatch(
      missingIds,
      "control.transferred"
    );
    for (const sessionId of missingIds) {
      this.cacheControlFromEnvelope(sessionId, latestMap.get(sessionId));
    }
  }

  /** 取会话控制权；内存没有时优先按类型定向查最近一条控制权事件，确认无人控制后不再重复扫日志。 */
  async resolveSessionControl(
    sessionId: string,
    prefetchedEvents?: readonly HarnessEventEnvelope[]
  ): Promise<SessionControlState | undefined> {
    const cached = this.sessionControllers.get(sessionId);
    if (cached) return cached;
    if (!prefetchedEvents && this.resolvedControlLookups.has(sessionId)) {
      return undefined;
    }
    if (!prefetchedEvents && this.driver.persistence.events.readLatestByType) {
      const latest = await this.driver.persistence.events.readLatestByType(
        sessionId,
        "control.transferred"
      );
      return this.cacheControlFromEnvelope(sessionId, latest);
    }
    const events =
      prefetchedEvents ?? (await this.driver.persistence.events.readAfter(sessionId, 0));
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i]!.event.type === "control.transferred") {
        return this.cacheControlFromEnvelope(sessionId, events[i]);
      }
    }
    this.resolvedControlLookups.add(sessionId);
    return undefined;
  }

  /** 用正在运行的回合和待处理中断修正列表里看到的会话状态。 */
  async enrichSessionSummary(
    session: SessionSummary,
    prefetchedEvents?: readonly HarnessEventEnvelope[],
    options?: { skipControlHistoryScanIfIdle?: boolean }
  ): Promise<SessionSummary> {
    let status = session.status;
    if (
      this.runtimeState.startingRuns.has(session.id) ||
      this.runtimeState.activeAbortControllers.has(session.id)
    ) {
      if (status === "idle") {
        status = "running";
      }
    } else {
      const pending = this.pendingInterrupts.get(session.id);
      if (pending) {
        status =
          pending.kind === "approval"
            ? "awaiting_approval"
            : pending.kind === "clarification"
              ? "awaiting_clarification"
              : "awaiting_takeover";
      }
    }
    const runningBackgroundTaskCount = this.runtimeState.getSessionActiveBackgroundTaskCount(
      session.id
    );
    const isActiveSession =
      status === "running" ||
      status === "awaiting_approval" ||
      status === "awaiting_clarification" ||
      status === "awaiting_takeover" ||
      runningBackgroundTaskCount > 0;
    const cachedControl = this.sessionControllers.get(session.id);
    const shouldResolveControlFromHistory =
      !cachedControl &&
      !(options?.skipControlHistoryScanIfIdle && !isActiveSession) &&
      (session.lastSeq > 0 || Boolean(prefetchedEvents && prefetchedEvents.length > 0));
    const control =
      cachedControl ??
      (shouldResolveControlFromHistory
        ? await this.resolveSessionControl(session.id, prefetchedEvents)
        : undefined);
    return {
      ...session,
      status,
      runningBackgroundTaskCount,
      ...(control ? { control } : {})
    };
  }

  /** 确认当前客户端可以操作；空闲且允许远程时，另一个窗口可以接手。 */
  async assertAndMaybeClaimControl(
    session: SessionSummary,
    clientId?: string,
    deviceLabel?: string,
    options: { allowAutoClaimWhenIdle?: boolean; allowAutoClaimWhenAwaitingTakeover?: boolean } = {}
  ): Promise<SessionControlState | undefined> {
    const trimmedClientId = clientId?.trim();
    if (!trimmedClientId) return undefined;
    const trimmedLabel = deviceLabel?.trim() || undefined;
    const currentControl = await this.resolveSessionControl(session.id);

    if (!currentControl) {
      const allowRemoteControl = await this.settingsService.resolveDefaultAllowRemoteControl();
      const nextControl: SessionControlState = {
        controllerClientId: trimmedClientId,
        ...(trimmedLabel ? { controllerDeviceLabel: trimmedLabel } : {}),
        controlledAt: nowIso(),
        controlEpoch: 1,
        allowRemoteControl
      };
      this.sessionControllers.set(session.id, nextControl);
      this.resolvedControlLookups.add(session.id);
      await this.runtimeState.emitEvent(session.id, createId("ctrl"), {
        type: "control.transferred",
        controllerClientId: nextControl.controllerClientId,
        ...(nextControl.controllerDeviceLabel
          ? { controllerDeviceLabel: nextControl.controllerDeviceLabel }
          : {}),
        controlEpoch: nextControl.controlEpoch,
        allowRemoteControl: nextControl.allowRemoteControl,
        reason: "session_started"
      });
      return nextControl;
    }

    if (currentControl.controllerClientId === trimmedClientId) {
      if (trimmedLabel && currentControl.controllerDeviceLabel !== trimmedLabel) {
        const refreshed: SessionControlState = {
          ...currentControl,
          controllerDeviceLabel: trimmedLabel
        };
        this.sessionControllers.set(session.id, refreshed);
        return refreshed;
      }
      return currentControl;
    }

    const canAutoClaimAwaitingTakeover =
      Boolean(options.allowAutoClaimWhenAwaitingTakeover) &&
      (session.status === "awaiting_takeover" ||
        this.pendingInterrupts.get(session.id)?.kind === "takeover");

    if (currentControl.allowRemoteControl === false) {
      if (canAutoClaimAwaitingTakeover) {
        // 关闭远程接管时允许另一设备完成 Human Takeover 的交还或取消，
        // 但保持原设备控制权与 controlEpoch 不变，避免原设备失权或放开运行中远程抢权。
        return currentControl;
      }
      throw new Error("该会话未开启远程接管，无法从其他窗口接手。");
    }

    if (
      (options.allowAutoClaimWhenIdle && session.status === "idle") ||
      canAutoClaimAwaitingTakeover
    ) {
      const nextControl: SessionControlState = {
        controllerClientId: trimmedClientId,
        ...(trimmedLabel ? { controllerDeviceLabel: trimmedLabel } : {}),
        controlledAt: nowIso(),
        controlEpoch: currentControl.controlEpoch + 1,
        allowRemoteControl: currentControl.allowRemoteControl
      };
      this.sessionControllers.set(session.id, nextControl);
      await this.runtimeState.emitEvent(session.id, createId("ctrl"), {
        type: "control.transferred",
        controllerClientId: nextControl.controllerClientId,
        ...(nextControl.controllerDeviceLabel
          ? { controllerDeviceLabel: nextControl.controllerDeviceLabel }
          : {}),
        previousControllerClientId: currentControl.controllerClientId,
        ...(currentControl.controllerDeviceLabel
          ? { previousControllerDeviceLabel: currentControl.controllerDeviceLabel }
          : {}),
        controlEpoch: nextControl.controlEpoch,
        allowRemoteControl: nextControl.allowRemoteControl,
        reason: "remote_takeover"
      });
      return nextControl;
    }

    throw new Error("当前会话正由其他设备控制，请先接管此会话后再操作。");
  }

  /** 找到要恢复的中断；进程重启后会结合事件日志与持久化中断元数据无损拼回审批、澄清或接管状态。 */
  async ensurePendingInterrupt(
    sessionId: string,
    expectedKind?: PendingInterruptInfo["kind"],
    interruptId?: string
  ): Promise<PendingInterruptInfo> {
    const existing = this.pendingInterrupts.get(sessionId);
    if (
      existing &&
      (!expectedKind || existing.kind === expectedKind) &&
      (!interruptId ||
        existing.interruptId === interruptId ||
        existing.interruptIds?.includes(interruptId))
    ) {
      return existing;
    }

    const [events, persisted] = await Promise.all([
      this.driver.persistence.events.readAfter(sessionId, 0),
      this.readPersistedPendingInterrupt(sessionId)
    ]);
    const effectiveEvents = resolveEffectiveEvents(events);
    let restoredSkillId: string | undefined;
    for (let k = effectiveEvents.length - 1; k >= 0; k -= 1) {
      const prev = effectiveEvents[k]!.event;
      if (prev.type === "message.user") {
        restoredSkillId = prev.skillId;
        break;
      }
    }
    const restoredTurn = restoreInterruptedTurnState(effectiveEvents);
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const env = events[i]!;
      const ev = env.event;
      if (
        ev.type === "takeover.resolved" ||
        (ev.type === "session.status" &&
          (ev.status === "idle" || ev.status === "paused" || ev.status === "error"))
      ) {
        break;
      }
      if ((!expectedKind || expectedKind === "approval") && ev.type === "approval.requested") {
        const matchedPersisted =
          persisted && persisted.kind === "approval" && persisted.interruptId === ev.interruptId
            ? persisted
            : undefined;
        const matchesId =
          !interruptId ||
          ev.interruptId === interruptId ||
          Boolean(matchedPersisted?.interruptIds?.includes(interruptId));
        if (!matchesId) continue;

        const approvalSource = matchedPersisted?.approvalSource ?? "custom";
        const interruptIds =
          matchedPersisted?.interruptIds && matchedPersisted.interruptIds.length > 0
            ? matchedPersisted.interruptIds
            : [ev.interruptId];
        const hitlToolNames =
          matchedPersisted?.hitlToolNames && matchedPersisted.hitlToolNames.length > 0
            ? matchedPersisted.hitlToolNames
            : [ev.toolName];
        const hitlToolCount =
          matchedPersisted?.hitlToolCount !== undefined
            ? Math.max(1, matchedPersisted.hitlToolCount)
            : approvalSource === "hitl"
              ? Math.max(1, hitlToolNames.length)
              : 1;
        const assistantMessageId =
          matchedPersisted?.assistantMessageId ?? restoredTurn?.assistantMessageId;
        const activeSkillId = matchedPersisted?.activeSkillId ?? restoredSkillId;
        const restored: PendingInterruptInfo = {
          interruptId: ev.interruptId,
          interruptIds,
          kind: "approval",
          approvalKind: matchedPersisted?.approvalKind ?? ev.kind ?? "tool",
          approvalSource,
          toolName: matchedPersisted?.toolName ?? ev.toolName,
          hitlToolCount,
          hitlToolNames,
          traceRunId: matchedPersisted?.traceRunId ?? env.runId,
          ...(assistantMessageId ? { assistantMessageId } : {}),
          ...(activeSkillId ? { activeSkillId } : {}),
          ...(matchedPersisted?.emittedAiMessageIds?.length
            ? { emittedAiMessageIds: matchedPersisted.emittedAiMessageIds }
            : {})
        };
        this.pendingInterrupts.set(sessionId, restored);
        return restored;
      }
      if (
        (!expectedKind || expectedKind === "clarification") &&
        ev.type === "clarification.requested" &&
        (!interruptId || ev.interruptId === interruptId)
      ) {
        const matchedPersisted =
          persisted &&
          persisted.kind === "clarification" &&
          persisted.interruptId === ev.interruptId
            ? persisted
            : undefined;
        const assistantMessageId =
          matchedPersisted?.assistantMessageId ?? restoredTurn?.assistantMessageId;
        const activeSkillId = matchedPersisted?.activeSkillId ?? restoredSkillId;
        const restored: PendingInterruptInfo = {
          interruptId: ev.interruptId,
          kind: "clarification",
          traceRunId: matchedPersisted?.traceRunId ?? env.runId,
          ...(assistantMessageId ? { assistantMessageId } : {}),
          ...(activeSkillId ? { activeSkillId } : {}),
          ...(matchedPersisted?.emittedAiMessageIds?.length
            ? { emittedAiMessageIds: matchedPersisted.emittedAiMessageIds }
            : {})
        };
        this.pendingInterrupts.set(sessionId, restored);
        return restored;
      }
      if (
        (!expectedKind || expectedKind === "takeover") &&
        ev.type === "takeover.requested" &&
        (!interruptId || ev.interruptId === interruptId)
      ) {
        const matchedPersisted =
          persisted && persisted.kind === "takeover" && persisted.interruptId === ev.interruptId
            ? persisted
            : undefined;
        const assistantMessageId =
          matchedPersisted?.assistantMessageId ?? restoredTurn?.assistantMessageId;
        const activeSkillId = matchedPersisted?.activeSkillId ?? restoredSkillId;
        const restored: PendingInterruptInfo = {
          interruptId: ev.interruptId,
          kind: "takeover",
          traceRunId: matchedPersisted?.traceRunId ?? env.runId,
          ...(assistantMessageId ? { assistantMessageId } : {}),
          ...(activeSkillId ? { activeSkillId } : {}),
          ...(matchedPersisted?.emittedAiMessageIds?.length
            ? { emittedAiMessageIds: matchedPersisted.emittedAiMessageIds }
            : {})
        };
        this.pendingInterrupts.set(sessionId, restored);
        return restored;
      }
    }

    if (expectedKind === "approval") {
      throw new Error(
        `No matching approval interrupt ${interruptId ?? "<any>"} for session ${sessionId}`
      );
    }
    if (expectedKind === "clarification") {
      throw new Error(`No matching clarification interrupt ${interruptId ?? "<any>"}`);
    }
    if (expectedKind === "takeover") {
      throw new Error(`No matching takeover interrupt ${interruptId ?? "<any>"}`);
    }
    throw new Error(`No matching pending interrupt for session ${sessionId}`);
  }

  /**
   * 远程接管指定会话控制权，使新设备成为唯一操控者并广播控制权变更事件。
   *
   * @author ding.shichen
   */
  async takeoverSessionControl(input: {
    sessionId: string;
    clientId: string;
    deviceLabel?: string;
  }): Promise<{
    sessionId: string;
    takenOver: boolean;
    control: SessionControlState;
    previousController: SessionControlState | null;
    session: SessionSummary;
  }> {
    const rawSession = await this.driver.persistence.sessions.get(input.sessionId);
    if (!rawSession) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }
    const trimmedClientId = input.clientId.trim();
    if (!trimmedClientId) {
      throw new Error("接管控制权失败：缺少客户端标识。");
    }
    const trimmedLabel = input.deviceLabel?.trim() || undefined;
    const prev = (await this.resolveSessionControl(input.sessionId)) ?? null;

    if (prev && prev.controllerClientId !== trimmedClientId && prev.allowRemoteControl === false) {
      throw new Error("该会话未开启远程接管，无法从其他窗口接手。");
    }

    if (prev && prev.controllerClientId === trimmedClientId) {
      const updatedControl: SessionControlState =
        trimmedLabel && prev.controllerDeviceLabel !== trimmedLabel
          ? { ...prev, controllerDeviceLabel: trimmedLabel }
          : prev;
      this.sessionControllers.set(input.sessionId, updatedControl);
      const session = await this.enrichSessionSummary(rawSession);
      return {
        sessionId: input.sessionId,
        takenOver: false,
        control: updatedControl,
        previousController: prev,
        session
      };
    }

    const allowRemoteControl =
      prev?.allowRemoteControl ?? (await this.settingsService.resolveDefaultAllowRemoteControl());
    const nextControl: SessionControlState = {
      controllerClientId: trimmedClientId,
      ...(trimmedLabel ? { controllerDeviceLabel: trimmedLabel } : {}),
      controlledAt: nowIso(),
      controlEpoch: (prev?.controlEpoch ?? 0) + 1,
      allowRemoteControl
    };
    this.sessionControllers.set(input.sessionId, nextControl);
    this.resolvedControlLookups.add(input.sessionId);

    const runId = createId("ctrl");
    await this.runtimeState.emitEvent(input.sessionId, runId, {
      type: "control.transferred",
      controllerClientId: nextControl.controllerClientId,
      ...(nextControl.controllerDeviceLabel
        ? { controllerDeviceLabel: nextControl.controllerDeviceLabel }
        : {}),
      ...(prev ? { previousControllerClientId: prev.controllerClientId } : {}),
      ...(prev?.controllerDeviceLabel
        ? { previousControllerDeviceLabel: prev.controllerDeviceLabel }
        : {}),
      controlEpoch: nextControl.controlEpoch,
      allowRemoteControl: nextControl.allowRemoteControl,
      reason: prev ? "remote_takeover" : "manual_reclaim"
    });
    await this.runtimeState.flushEmits(input.sessionId);

    const latest = (await this.driver.persistence.sessions.get(input.sessionId)) ?? rawSession;
    const session = await this.enrichSessionSummary(latest);
    return {
      sessionId: input.sessionId,
      takenOver: true,
      control: nextControl,
      previousController: prev,
      session
    };
  }

  /**
   * 释放当前客户端持有的会话控制权。
   *
   * @author ding.shichen
   */
  async releaseSessionControl(input: {
    sessionId: string;
    clientId: string;
  }): Promise<{ released: boolean }> {
    const current = await this.resolveSessionControl(input.sessionId);
    if (!current || current.controllerClientId !== input.clientId.trim()) {
      return { released: false };
    }
    this.sessionControllers.delete(input.sessionId);
    return { released: true };
  }

  /**
   * 原子占用会话变更互斥锁，再校验会话存在性、中断状态与持久运行状态；
   * 校验失败时自动释放互斥锁，避免任何异步读取窗口产生并发 TOCTOU 竞态。
   *
   * @author ding.shichen
   */
  async acquireSessionForMutation(
    sessionId: string,
    options: {
      allowAwaitingInterrupt?: boolean;
      busyErrorMessage?: string;
      awaitingInterruptActionLabel?: string;
    } = {}
  ): Promise<{ session: SessionSummary; release: () => void }> {
    const busyMsg =
      options.busyErrorMessage ?? "当前回合仍在运行，请等待完成或先停止后再发送新消息。";
    if (!this.runtimeState.tryAcquireSessionMutation(sessionId)) {
      throw new Error(busyMsg);
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.runtimeState.releaseSessionMutation(sessionId);
    };

    try {
      const session = await this.driver.persistence.sessions.get(sessionId);
      if (!session || this.runtimeState.deletedSessionIds.has(sessionId)) {
        throw new Error(`Session not found: ${sessionId}`);
      }

      if (!options.allowAwaitingInterrupt) {
        const pendingInterrupt = this.pendingInterrupts.get(sessionId);
        if (
          pendingInterrupt ||
          session.status === "awaiting_clarification" ||
          session.status === "awaiting_approval" ||
          session.status === "awaiting_takeover"
        ) {
          const kindLabel =
            pendingInterrupt?.kind === "approval" || session.status === "awaiting_approval"
              ? "审批"
              : pendingInterrupt?.kind === "takeover" || session.status === "awaiting_takeover"
                ? "接管"
                : "澄清";
          const actionLabel = options.awaitingInterruptActionLabel ?? "发送新消息";
          const targetHint = options.awaitingInterruptActionLabel ? "待确认项" : "上方待确认项";
          throw new Error(
            `当前会话正在等待用户${kindLabel}，请先处理${targetHint}后再${actionLabel}。`
          );
        }
      }

      if (
        this.runtimeState.controlClaimingRuns.has(sessionId) ||
        this.runtimeState.startingRuns.has(sessionId) ||
        this.runtimeState.compactingRuns.has(sessionId) ||
        this.runtimeState.activeAbortControllers.has(sessionId) ||
        session.status === "running"
      ) {
        throw new Error(busyMsg);
      }

      return { session, release };
    } catch (err) {
      release();
      throw err;
    }
  }

  /** 发送新消息前确认会话空闲，默认也不允许还有未处理的审批或澄清。 */
  async assertSessionAvailableForMutation(
    sessionId: string,
    options: { allowAwaitingInterrupt?: boolean } = {}
  ): Promise<SessionSummary> {
    const session = await this.driver.persistence.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    if (!options.allowAwaitingInterrupt) {
      const pendingInterrupt = this.pendingInterrupts.get(sessionId);
      if (
        pendingInterrupt ||
        session.status === "awaiting_clarification" ||
        session.status === "awaiting_approval" ||
        session.status === "awaiting_takeover"
      ) {
        const kindLabel =
          pendingInterrupt?.kind === "approval" || session.status === "awaiting_approval"
            ? "审批"
            : pendingInterrupt?.kind === "takeover" || session.status === "awaiting_takeover"
              ? "接管"
              : "澄清";
        throw new Error(`当前会话正在等待用户${kindLabel}，请先处理上方待确认项后再发送新消息。`);
      }
    }

    if (this.runtimeState.isSessionBusy(sessionId) || session.status === "running") {
      throw new Error("当前回合仍在运行，请等待完成或先停止后再发送新消息。");
    }

    return session;
  }

  /** 把图抛出的中断落成审批、澄清或接管，并让会话停在对应的等待状态。 */
  async handleLangGraphInterrupt(
    sessionId: string,
    runId: string,
    interruptList: unknown,
    context?: {
      activeSkillId?: string;
      assistantMessageId?: string;
      emittedAiMessageIds?: string[];
    }
  ): Promise<void> {
    const items = Array.isArray(interruptList) ? interruptList : [interruptList];
    const first = items[0] as { id?: string; value?: unknown } | undefined;
    const interruptId = first?.id ?? createId("int");
    const val = first?.value as Record<string, unknown> | undefined;

    const activeTracer = this.runtimeState.activeRunTracers.get(sessionId);
    const traceRunId = activeTracer?.runId ?? runId;
    const interruptTurnContext = {
      ...(context?.activeSkillId ? { activeSkillId: context.activeSkillId } : {}),
      ...(context?.assistantMessageId ? { assistantMessageId: context.assistantMessageId } : {}),
      ...(context?.emittedAiMessageIds?.length
        ? { emittedAiMessageIds: context.emittedAiMessageIds }
        : {})
    };

    if (val && val.kind === "clarification") {
      const payload = val as unknown as ClarificationInterruptPayload;
      await this.savePendingInterrupt(sessionId, {
        interruptId,
        kind: "clarification",
        traceRunId,
        ...interruptTurnContext
      });
      activeTracer?.markInterruptStarted(interruptId, "clarification", payload.title);
      await this.runtimeState.transitionStatus(
        sessionId,
        runId,
        "awaiting_clarification",
        payload.title
      );
      await this.runtimeState.emitEvent(sessionId, runId, {
        type: "clarification.requested",
        interruptId,
        title: payload.title,
        description: payload.description,
        questions: normalizeClarifyingQuestions(payload.questions)
      });
      return;
    }

    if (val && val.kind === "takeover") {
      const payload = val as unknown as TakeoverInterruptPayload;
      await this.savePendingInterrupt(sessionId, {
        interruptId,
        kind: "takeover",
        traceRunId,
        ...interruptTurnContext
      });
      activeTracer?.markInterruptStarted(interruptId, "takeover", payload.reason);
      await this.runtimeState.transitionStatus(
        sessionId,
        runId,
        "awaiting_takeover",
        payload.message
      );
      await this.runtimeState.emitEvent(sessionId, runId, {
        type: "takeover.requested",
        interruptId,
        reason: payload.reason,
        ...(payload.target ? { target: payload.target } : {}),
        url: payload.url,
        vncUrl: payload.vncUrl,
        message: payload.message,
        screenshotBase64: payload.screenshotBase64
      });
      return;
    }

    if (val && val.kind === "plan_approval") {
      const payload = val as unknown as PlanApprovalInterruptPayload;
      const allIds = items
        .map((item) => (item as { id?: string } | undefined)?.id)
        .filter((id): id is string => Boolean(id));
      await this.savePendingInterrupt(sessionId, {
        interruptId,
        interruptIds: allIds.length > 0 ? allIds : [interruptId],
        kind: "approval",
        approvalKind: "plan",
        approvalSource: "custom",
        toolName: payload.toolName,
        traceRunId,
        ...interruptTurnContext
      });
      activeTracer?.markInterruptStarted(interruptId, "approval", payload.planTitle);
      await this.runtimeState.transitionStatus(
        sessionId,
        runId,
        "awaiting_approval",
        `等待确认实施计划：${payload.planTitle}`
      );
      await this.runtimeState.emitEvent(sessionId, runId, {
        type: "approval.requested",
        interruptId,
        toolName: payload.toolName,
        args: payload.args,
        description: payload.description,
        allowedDecisions: ["approve", "reject"],
        kind: "plan",
        planTitle: payload.planTitle,
        ...(payload.planFilePath ? { planFilePath: payload.planFilePath } : {}),
        planContent: payload.planContent,
        canAllowForSession: false,
        suggestSwitchMode: payload.suggestSwitchMode,
        availableTargetModes: payload.availableTargetModes
      });
      return;
    }

    if (val && val.kind === "tool_approval") {
      const payload = val as unknown as ToolApprovalInterruptPayload;
      const allIds = items
        .map((item) => (item as { id?: string } | undefined)?.id)
        .filter((id): id is string => Boolean(id));
      await this.savePendingInterrupt(sessionId, {
        interruptId,
        interruptIds: allIds.length > 0 ? allIds : [interruptId],
        kind: "approval",
        approvalKind: "tool",
        approvalSource: "custom",
        toolName: payload.toolName,
        traceRunId,
        ...interruptTurnContext
      });
      activeTracer?.markInterruptStarted(interruptId, "approval", payload.toolName);
      await this.runtimeState.transitionStatus(
        sessionId,
        runId,
        "awaiting_approval",
        `Approval required for ${payload.toolName}`
      );
      await this.runtimeState.emitEvent(sessionId, runId, {
        type: "approval.requested",
        interruptId,
        toolName: payload.toolName,
        args: payload.args,
        description: payload.description,
        allowedDecisions: ["approve", "edit", "reject"],
        kind: "tool",
        ...(payload.riskReason ? { riskReason: payload.riskReason } : {}),
        riskSource: payload.riskSource,
        canAllowForSession: payload.canAllowForSession,
        ...(payload.suggestSwitchMode ? { suggestSwitchMode: payload.suggestSwitchMode } : {})
      });
      return;
    }

    // 标准的 LangChain HumanInTheLoopMiddleware HITLRequest（兼容兜底）
    const hitl = val as unknown as HITLRequest | undefined;
    const allIds = items
      .map((item) => (item as { id?: string } | undefined)?.id)
      .filter((id): id is string => Boolean(id));
    const firstAction = hitl?.actionRequests?.[0];
    const hitlCount = hitl?.actionRequests?.length ?? 1;
    const hitlToolNames = hitl?.actionRequests
      ?.map((a) => a.name)
      .filter((n): n is string => Boolean(n));
    await this.savePendingInterrupt(sessionId, {
      interruptId,
      interruptIds: allIds.length > 0 ? allIds : [interruptId],
      kind: "approval",
      approvalKind: "tool",
      approvalSource: "hitl",
      toolName: firstAction?.name,
      hitlToolCount: hitlCount,
      ...(hitlToolNames?.length ? { hitlToolNames } : {}),
      traceRunId,
      ...interruptTurnContext
    });
    activeTracer?.markInterruptStarted(interruptId, "approval", firstAction?.name);
    await this.runtimeState.transitionStatus(
      sessionId,
      runId,
      "awaiting_approval",
      firstAction ? `Approval required for ${firstAction.name}` : "Approval required"
    );
    await this.runtimeState.emitEvent(sessionId, runId, {
      type: "approval.requested",
      interruptId,
      toolName: firstAction?.name ?? "tool",
      args: (firstAction?.args ?? {}) as Record<string, unknown>,
      description:
        firstAction?.description ?? `Approve execution of ${firstAction?.name ?? "tool"}?`,
      allowedDecisions: ["approve", "edit", "reject"]
    });
  }
}
