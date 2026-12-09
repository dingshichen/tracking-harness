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
 * 封装多设备会话远程控制权（Remote Control）的恢复、认领、接管与释放，
 * 以及挂起中断状态（审批 / 澄清 / 接管）的持久化逆向恢复与分发。
 *
 * @author ding.shichen
 */
export class SessionControlAndInterruptManager {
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

  deletePendingInterrupt(sessionId: string): void {
    this.pendingInterrupts.delete(sessionId);
  }

  clearControlStateForSession(sessionId: string): void {
    this.pendingInterrupts.delete(sessionId);
    this.sessionControllers.delete(sessionId);
    this.resolvedControlLookups.delete(sessionId);
  }

  /** 取会话控制权；内存没有时从历史转移事件恢复，确认无人控制后不再重复扫日志。 */
  async resolveSessionControl(
    sessionId: string,
    prefetchedEvents?: readonly HarnessEventEnvelope[]
  ): Promise<SessionControlState | undefined> {
    const cached = this.sessionControllers.get(sessionId);
    if (cached) return cached;
    if (!prefetchedEvents && this.resolvedControlLookups.has(sessionId)) {
      return undefined;
    }
    const events =
      prefetchedEvents ?? (await this.driver.persistence.events.readAfter(sessionId, 0));
    this.resolvedControlLookups.add(sessionId);
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]!.event;
      if (ev.type === "control.transferred") {
        const recovered: SessionControlState = {
          controllerClientId: ev.controllerClientId,
          ...(ev.controllerDeviceLabel ? { controllerDeviceLabel: ev.controllerDeviceLabel } : {}),
          controlledAt: events[i]!.timestamp,
          controlEpoch: ev.controlEpoch,
          allowRemoteControl: ev.allowRemoteControl ?? true
        };
        this.sessionControllers.set(sessionId, recovered);
        return recovered;
      }
    }
    return undefined;
  }

  /** 用正在运行的回合和待处理中断修正列表里看到的会话状态。 */
  async enrichSessionSummary(
    session: SessionSummary,
    prefetchedEvents?: readonly HarnessEventEnvelope[]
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
    const control =
      this.sessionControllers.get(session.id) ??
      (session.lastSeq > 0 || (prefetchedEvents && prefetchedEvents.length > 0)
        ? await this.resolveSessionControl(session.id, prefetchedEvents)
        : undefined);
    return {
      ...session,
      status,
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

  /** 找到要恢复的中断；进程重启后会从事件日志把审批或澄清重新拼回来。 */
  async ensurePendingInterrupt(
    sessionId: string,
    expectedKind: PendingInterruptInfo["kind"],
    interruptId: string
  ): Promise<PendingInterruptInfo> {
    const existing = this.pendingInterrupts.get(sessionId);
    if (existing && existing.interruptId === interruptId && existing.kind === expectedKind) {
      return existing;
    }

    const events = await this.driver.persistence.events.readAfter(sessionId, 0);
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
      if (
        expectedKind === "approval" &&
        ev.type === "approval.requested" &&
        ev.interruptId === interruptId
      ) {
        const restored: PendingInterruptInfo = {
          interruptId: ev.interruptId,
          interruptIds: [ev.interruptId],
          kind: "approval",
          approvalKind: ev.kind ?? "tool",
          approvalSource: "custom",
          toolName: ev.toolName,
          hitlToolCount: 1,
          hitlToolNames: [ev.toolName],
          traceRunId: env.runId,
          ...(restoredTurn ? { assistantMessageId: restoredTurn.assistantMessageId } : {}),
          ...(restoredSkillId ? { activeSkillId: restoredSkillId } : {})
        };
        this.pendingInterrupts.set(sessionId, restored);
        return restored;
      }
      if (
        expectedKind === "clarification" &&
        ev.type === "clarification.requested" &&
        ev.interruptId === interruptId
      ) {
        const restored: PendingInterruptInfo = {
          interruptId: ev.interruptId,
          kind: "clarification",
          traceRunId: env.runId,
          ...(restoredTurn ? { assistantMessageId: restoredTurn.assistantMessageId } : {}),
          ...(restoredSkillId ? { activeSkillId: restoredSkillId } : {})
        };
        this.pendingInterrupts.set(sessionId, restored);
        return restored;
      }
      if (
        expectedKind === "takeover" &&
        ev.type === "takeover.requested" &&
        ev.interruptId === interruptId
      ) {
        const restored: PendingInterruptInfo = {
          interruptId: ev.interruptId,
          kind: "takeover",
          traceRunId: env.runId,
          ...(restoredTurn ? { assistantMessageId: restoredTurn.assistantMessageId } : {}),
          ...(restoredSkillId ? { activeSkillId: restoredSkillId } : {})
        };
        this.pendingInterrupts.set(sessionId, restored);
        return restored;
      }
    }

    if (expectedKind === "approval") {
      throw new Error(`No matching approval interrupt ${interruptId} for session ${sessionId}`);
    }
    if (expectedKind === "clarification") {
      throw new Error(`No matching clarification interrupt ${interruptId}`);
    }
    throw new Error(`No matching takeover interrupt ${interruptId}`);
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
      this.pendingInterrupts.set(sessionId, {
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
      this.pendingInterrupts.set(sessionId, {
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
      this.pendingInterrupts.set(sessionId, {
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
      this.pendingInterrupts.set(sessionId, {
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
    const firstAction = hitl?.actionRequests?.[0];
    const hitlCount = hitl?.actionRequests?.length ?? 1;
    const hitlToolNames = hitl?.actionRequests
      ?.map((a) => a.name)
      .filter((n): n is string => Boolean(n));
    this.pendingInterrupts.set(sessionId, {
      interruptId,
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
