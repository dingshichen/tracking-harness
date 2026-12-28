import type {
  EnvironmentInfo,
  SessionControlState,
  SessionStatus,
  SessionSummary
} from "@tracking-harness/protocol";
import type {
  IPlatformBridge
} from "../bridge/platform-bridge.js";
import type {
  UiTimelineSegment,
  UiChatMessage,
  AuxPanelKind,
  ExpandedWorkbenchPane,
  RightPaneVisibility,
  FilePreviewTarget,
  SessionControlRole,
  TakenOverByInfo,
  HarnessUiState
} from "./types.js";

export function resolveMessageTimelineSegments(msg: UiChatMessage): UiTimelineSegment[] {
  if (msg.segments && msg.segments.length > 0) {
    // 兜底防御：若历史快照中已存在重复 segment id，按出现次序补齐唯一后缀，避免 React 重复 key 与耗时重复挂载
    const seen = new Set<string>();
    let hasDuplicate = false;
    for (const seg of msg.segments) {
      if (seen.has(seg.id)) {
        hasDuplicate = true;
        break;
      }
      seen.add(seg.id);
    }
    if (!hasDuplicate) {
      return msg.segments;
    }
    const used = new Set<string>();
    return msg.segments.map((seg) => {
      if (!used.has(seg.id)) {
        used.add(seg.id);
        return seg;
      }
      let suffix = 2;
      while (used.has(`${seg.id}_${suffix}`)) {
        suffix += 1;
      }
      const uniqueId = `${seg.id}_${suffix}`;
      used.add(uniqueId);
      return { ...seg, id: uniqueId };
    });
  }
  const derived: UiTimelineSegment[] = [];
  if ((msg.reasoning && msg.reasoning.length > 0) || msg.toolCalls.length > 0) {
    derived.push({
      id: `${msg.id}_act_0`,
      kind: "activity",
      reasoning: msg.reasoning ?? "",
      toolCallIds: msg.toolCalls.map((tc) => tc.toolCallId),
      startedAt: msg.createdAt,
      ...(msg.isStreaming ? {} : { completedAt: msg.createdAt })
    });
  }
  if (msg.text && msg.text.trim().length > 0) {
    derived.push({
      id: `${msg.id}_txt_0`,
      kind: "text",
      text: msg.text
    });
  }
  if (derived.length === 0 && msg.isStreaming) {
    derived.push({
      id: `${msg.id}_act_init`,
      kind: "activity",
      reasoning: "",
      toolCallIds: [],
      startedAt: msg.createdAt
    });
  }
  return derived;
}

export const RIGHT_SPLIT_PANELS: ReadonlySet<AuxPanelKind> = new Set([
  "diff",
  "browser",
  "trace",
  "subagent",
  "background",
  "plan"
]);

/**
 * 移除与 Artifacts 共用右侧主分屏槽位的互斥面板（diff / browser / trace），
 * 保留独立共存的 files / terminal，保证面板可见态与按钮高亮单一事实来源一致。
 *
 * @author ding.shichen
 */
export function stripRightSplitPanels(openPanels: readonly AuxPanelKind[]): AuxPanelKind[] {
  return openPanels.filter((p) => !RIGHT_SPLIT_PANELS.has(p));
}

/**
 * 隐藏或切出右侧接管画面时，立即清理已消费的一次性 VNC 票据 URL，
 * 避免切回接管面板时误复用失效票据，同时保留接管中断与等待人工态。
 *
 * @author ding.shichen
 */
export function clearConsumedCloudVncTicketOnHide(
  s: Pick<HarnessUiState, "pendingInterrupt" | "desktopVncUrl">
): Partial<HarnessUiState> {
  const cleanedInterrupt =
    s.pendingInterrupt?.kind === "takeover" &&
    isControlCenterVncUrl(s.pendingInterrupt.vncUrl)
      ? { ...s.pendingInterrupt, vncUrl: undefined }
      : s.pendingInterrupt;
  const cleanedDesktopVnc = isControlCenterVncUrl(s.desktopVncUrl)
    ? null
    : s.desktopVncUrl;
  return {
    pendingInterrupt: cleanedInterrupt,
    desktopVncUrl: cleanedDesktopVnc,
    takeoverVncDisconnected: false,
    takeoverVncError: null
  };
}

export function isBotOrGroupSession(
  session: Pick<SessionSummary, "kind"> | null | undefined
): boolean {
  return session?.kind === "bot_dm" || session?.kind === "user_dm" || session?.kind === "group";
}

/**
 * 即时通讯会话判定语义别名（涵盖 bot_dm / user_dm / group）。
 * @author ding.shichen
 */
export const isImChatSession = isBotOrGroupSession;

/**
 * 右侧主分屏槽位与辅助面板可见性的单一事实来源：Artifact、Diff、Built-in Browser 与执行分析互斥，
 * 确保工作区实际渲染与检查器顶栏激活态严格一致。
 *
 * @author ding.shichen
 */
export function resolveRightPaneVisibility(
  openPanels: readonly AuxPanelKind[],
  activeArtifactId: string | null,
  options?: { disableWorkbenchPanels?: boolean; activeArtifactFile?: FilePreviewTarget | null }
): RightPaneVisibility {
  const showArtifact = Boolean(activeArtifactId || options?.activeArtifactFile);
  if (options?.disableWorkbenchPanels) {
    return {
      showFiles: false,
      showTerminal: false,
      showArtifact: false,
      showDiff: false,
      showBrowser: false,
      showTrace: false,
      showSubagent: false,
      showBackground: false,
      showPlan: false
    };
  }
  return {
    showFiles: openPanels.includes("files"),
    showTerminal: openPanels.includes("terminal"),
    showArtifact,
    showDiff: !showArtifact && openPanels.includes("diff"),
    showBrowser: !showArtifact && openPanels.includes("browser"),
    showTrace: !showArtifact && openPanels.includes("trace"),
    showSubagent: !showArtifact && openPanels.includes("subagent"),
    showBackground: !showArtifact && openPanels.includes("background"),
    showPlan: !showArtifact && openPanels.includes("plan")
  };
}

/**
 * 校验当前请求展开的查看面是否在当前会话与面板状态下真实可见，
 * 避免切会话、关面板或切换标签页后残留幽灵空白展开态。
 *
 * @author ding.shichen
 */
export function resolveActiveExpandedPane(input: {
  expandedWorkbenchPane: ExpandedWorkbenchPane | null;
  isImSession: boolean;
  useImRightPanel: boolean;
  rightInspectorOpen: boolean;
  imRightPanelTab: string;
  hasImLibraryPreview: boolean;
  hasFilePreview: boolean;
  visibility: RightPaneVisibility;
  hasArtifactContent: boolean;
}): ExpandedWorkbenchPane | null {
  const candidate = input.expandedWorkbenchPane;
  if (!candidate) return null;

  if (candidate === "im-library") {
    return input.isImSession &&
      input.useImRightPanel &&
      input.rightInspectorOpen &&
      input.imRightPanelTab === "library" &&
      input.hasImLibraryPreview
      ? "im-library"
      : null;
  }

  if (input.isImSession) {
    return null;
  }

  switch (candidate) {
    case "file":
      return input.hasFilePreview ? "file" : null;
    case "artifact":
      return input.visibility.showArtifact && input.hasArtifactContent ? "artifact" : null;
    case "diff":
      return input.visibility.showDiff ? "diff" : null;
    case "browser":
      return input.visibility.showBrowser ? "browser" : null;
    case "trace":
      return input.visibility.showTrace ? "trace" : null;
    case "subagent":
      return input.visibility.showSubagent ? "subagent" : null;
    case "background":
      return input.visibility.showBackground ? "background" : null;
    case "plan":
      return input.visibility.showPlan ? "plan" : null;
    case "terminal":
      return input.visibility.showTerminal ? "terminal" : null;
    default:
      return null;
  }
}

/**
 * 判断运行环境是否处于 Git 仓库（兼容未透传 isGitRepo 的旧后端回退检测 gitBranch）。
 * @author ding.shichen
 */
export function isEnvironmentGitRepo(env?: EnvironmentInfo | null): boolean {
  if (!env) return false;
  if (typeof env.isGitRepo === "boolean") return env.isGitRepo;
  return Boolean(env.gitBranch);
}

export const CLIENT_ID_STORAGE_KEY = "tracking-harness:client-id";

export function resolveOrCreateWindowClientId(): string {
  const createIdFallback = () => {
    const rand =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
        : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    return `cli_${rand}`;
  };
  try {
    const existing = globalThis.sessionStorage?.getItem(CLIENT_ID_STORAGE_KEY)?.trim();
    if (existing) return existing;
    const created = createIdFallback();
    globalThis.sessionStorage?.setItem(CLIENT_ID_STORAGE_KEY, created);
    return created;
  } catch {
    return createIdFallback();
  }
}

export function resolveWindowDeviceLabel(bridge?: IPlatformBridge | null): string {
  return bridge?.deviceLabel?.trim() || (bridge?.isDesktop ? "桌面端" : "Web 工作台");
}

export function isControlCenterVncUrl(url?: string | null): boolean {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (/^wss?:\/\/[^/]+\/vnc\//i.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    return /^\/vnc\/[^/]+/i.test(parsed.pathname);
  } catch {
    return trimmed.includes("/vnc/");
  }
}

export function hasVncTicketParam(url?: string | null): boolean {
  if (!url || typeof url !== "string") return false;
  try {
    const parsed = new URL(url.trim());
    return Boolean(parsed.searchParams.get("ticket")?.trim());
  } catch {
    return /[?&]ticket=[^&#]+/i.test(url);
  }
}

export function stripVncTicketParam(url?: string | null): string | null {
  if (!url || typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    parsed.searchParams.delete("ticket");
    return parsed.toString();
  } catch {
    return trimmed
      .replace(/([?&])ticket=[^&#]*(&|$)/gi, (_m, sep: string, tail: string) =>
        sep === "?" && tail ? "?" : tail ? "&" : ""
      )
      .replace(/[?&]$/, "");
  }
}

export function buildControlCenterVncBaseUrl(
  controlCenterUrl: string | null | undefined,
  fallbackBaseUrl: string | null | undefined,
  workspaceId: string
): string {
  const httpBase = (controlCenterUrl || fallbackBaseUrl || "http://127.0.0.1:17721")
    .trim()
    .replace(/\/+$/, "");
  const wsBase = httpBase.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  return `${wsBase}/vnc/${encodeURIComponent(workspaceId)}`;
}

/**
 * 判定会话状态是否属于正在执行或等待人工确认的活跃态。
 * @author ding.shichen
 */
export function isSessionActiveOrAwaiting(status: SessionStatus): boolean {
  return (
    status === "running" ||
    status === "awaiting_approval" ||
    status === "awaiting_clarification" ||
    status === "awaiting_takeover"
  );
}

/**
 * 计算当前窗口在激活会话中的操控角色（当前控制端 / 只读跟随端 / 已被其他设备接管）。
 * @author ding.shichen
 */
export function resolveSessionControlRole(params: {
  clientId: string;
  activeSessionStatus: SessionStatus;
  activeSessionControl: SessionControlState | null;
  sessionControlTakenOverBy: TakenOverByInfo | null;
}): SessionControlRole {
  if (params.activeSessionStatus === "idle") {
    return "controller";
  }
  if (
    params.sessionControlTakenOverBy &&
    params.activeSessionControl?.controllerClientId !== params.clientId
  ) {
    return "taken_over";
  }
  if (
    isSessionActiveOrAwaiting(params.activeSessionStatus) &&
    params.activeSessionControl?.controllerClientId &&
    params.activeSessionControl.controllerClientId !== params.clientId
  ) {
    return "observer";
  }
  return "controller";
}

/**
 * 校验当前客户端是否拥有会话控制权；无权时按接管策略给出明确中文提示。
 * @author ding.shichen
 */
export function assertControllerForAction(state: HarnessUiState): boolean {
  if (resolveSessionControlRole(state) === "controller") {
    return true;
  }
  state.showToast(
    state.activeSessionControl?.allowRemoteControl === false
      ? "该会话未开启远程接管，无法从其他窗口接手。"
      : "当前会话正由其他设备控制，请先接管此会话。"
  );
  return false;
}

export function isManagedLocalDaemonUrl(
  state: Pick<HarnessUiState, "executionMode" | "platformBridge">,
  normalizedUrl: string
): boolean {
  if (state.executionMode !== "local-daemon") return false;
  const bridge = state.platformBridge;
  const managedUrl = (
    bridge?.localDaemonUrl ||
    (bridge?.isDesktop ? bridge.defaultServerUrl : "")
  )
    ?.trim()
    .replace(/\/+$/, "");
  return Boolean(managedUrl && managedUrl === normalizedUrl);
}

/**
 * 将底层的 fetch 网络异常映射为可行动的中文连接提示，避免向用户裸露英文 Failed to fetch。
 * @author ding.shichen
 */
export function formatConnectionErrorMessage(
  err: unknown,
  context: { isLocalDaemon: boolean; serverUrl: string }
): string {
  const raw = (err instanceof Error ? err.message : String(err)).trim();
  if (
    context.isLocalDaemon &&
    (/^failed to fetch$/i.test(raw) ||
      /^load failed$/i.test(raw) ||
      /networkerror when attempting to fetch resource/i.test(raw) ||
      /fetch failed/i.test(raw))
  ) {
    return `无法连接本地守护进程（${context.serverUrl}），请确认本地服务已启动`;
  }
  return raw || "连接失败";
}

export function resolveActiveSession(
  state: Pick<HarnessUiState, "sessions" | "activeSessionId" | "activeEphemeralSession">
): SessionSummary | undefined {
  if (
    state.activeEphemeralSession &&
    (!state.activeSessionId || state.activeEphemeralSession.id === state.activeSessionId)
  ) {
    return state.activeEphemeralSession;
  }
  if (!Array.isArray(state.sessions) || !state.activeSessionId) return undefined;
  return state.sessions.find((s) => s.id === state.activeSessionId);
}

export function isAwaitingInterruptStatus(status: SessionStatus): boolean {
  return (
    status === "awaiting_clarification" ||
    status === "awaiting_approval" ||
    status === "awaiting_takeover"
  );
}

/**
 * 统计后台任务列表中仍处于运行态的任务数量。
 * @author ding.shichen
 */
export function countRunningBackgroundTasks(
  tasks?: ReadonlyArray<{ status: string }>
): number {
  if (!Array.isArray(tasks) || tasks.length === 0) return 0;
  let count = 0;
  for (const task of tasks) {
    if (task.status === "running") count += 1;
  }
  return count;
}

/**
 * 判断指定会话是否仍有未结束的交互式后台任务在运行。
 * @author ding.shichen
 */
export function hasRunningBackgroundTasksForSession(
  session: Pick<SessionSummary, "id" | "runningBackgroundTaskCount">,
  activeSessionId?: string | null,
  activeBackgroundTasks?: ReadonlyArray<{ status: string }>
): boolean {
  if ((session.runningBackgroundTaskCount ?? 0) > 0) {
    return true;
  }
  if (activeSessionId && session.id === activeSessionId) {
    return countRunningBackgroundTasks(activeBackgroundTasks) > 0;
  }
  return false;
}

/**
 * 解析面向侧栏会话列表与活跃度感知的展示状态：
 * - 处于等待人工介入中断态时优先保留等待态；
 * - 否则只要该会话仍有未结束的后台任务在运行，持续展示为 running；
 * - 全部后台任务结束后收敛回会话真实终态。
 * @author ding.shichen
 */
export function resolveSessionDisplayStatus(
  session: Pick<SessionSummary, "id" | "status" | "runningBackgroundTaskCount">,
  activeSessionId?: string | null,
  activeBackgroundTasks?: ReadonlyArray<{ status: string }>
): SessionStatus {
  if (isAwaitingInterruptStatus(session.status)) {
    return session.status;
  }
  if (hasRunningBackgroundTasksForSession(session, activeSessionId, activeBackgroundTasks)) {
    return "running";
  }
  return session.status;
}
