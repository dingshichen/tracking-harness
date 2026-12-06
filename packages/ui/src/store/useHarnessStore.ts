import { create } from "zustand";
import {
  classifyLibraryCategoryFromPath,
  collapseLatestFinalArtifacts,
  collapseLatestFinalFiles,
  DEFAULT_WORKTREE_BRANCH_PREFIX,
  extractLeadingSlashSkillToken,
  extractMentionedNames,
  filterCloudAllowedMcpServers,
  filterFinalArtifacts,
  formatSessionExport,
  getEnabledModels,
  inferMimeTypeFromFilename,
  isExcludedLibraryFilePath,
  isFinalArtifact,
  isFinalProducedFile,
  normalizeLibraryFilePath,
  resolveArtifactDeliverableKey,
  resolveFileDeliverableKey,
  type ActiveCloudSessionItem,
  type ArtifactRecord,
  type AssetScope,
  type AttachmentRef,
  type AuthBootstrapRequest,
  type AuthLoginRequest,
  type AuthSessionSummary,
  type AuthStatusResponse,
  type AuthTokensResponse,
  type AuthUser,
  type BotAvatar,
  type BotAvatarInput,
  type BotDetail,
  type BotRouterState,
  type BotShareScope,
  type BotSummary,
  type BotTicketAttention,
  type BotTicketCard,
  type BotTicketDetail,
  type ChatNotificationEvent,
  type ChatNotificationKind,
  type ClarifyingQuestion,
  type CloudConnectionProviderId,
  type CloudConnectionSummary,
  type CompleteCloudConnectionOAuthInput,
  type ContextSnapshot,
  type CreateOrgShareInput,
  type DiscoveredModel,
  type EffectiveCatalogResponse,
  type EnvironmentInfo,
  type EnvironmentPreset,
  type FileDiffRecord,
  type GitBranchList,
  type HarnessEventEnvelope,
  type HarnessSettings,
  type HarnessSettingsPatch,
  type InlineDiffComment,
  type LlmProviderId,
  type LocalUsageSummary,
  type McpOAuthConnectionSummary,
  type McpPromptResult,
  type McpResourceContentBlock,
  type McpServerCapabilitiesSnapshot,
  type McpServerConfig,
  type McpTestResult,
  type MemoryFileSummary,
  type MessageReplyPreview,
  type MessageSender,
  type ModelCatalogEntry,
  type ModelCatalogMatchResult,
  type ModelCatalogSyncStatus,
  type ModelCatalogVendorSummary,
  type ModelConfig,
  type MyQuotaStatusItem,
  type OrganizationSummary,
  type OrgDirectoryMember,
  type OrgMembershipItem,
  type OrgRole,
  type OrgShareDetail,
  type OrgShareKind,
  type OrgShareSummary,
  type PermissionMode,
  type PluginConfig,
  type ProviderConfig,
  type ReasoningEffort,
  type RoutineDefinition,
  type SessionBotProfile,
  type SessionControlState,
  type SessionDetail,
  type SessionExportFormat,
  type SessionExportResult,
  type SessionGroup,
  type SessionGroupReference,
  type SessionLibraryFileRecord,
  type SessionSearchHitKind,
  type SessionSearchParams,
  type SessionSearchResponse,
  type SessionStatus,
  type SessionSummary,
  type SessionUsageSummary,
  type SessionWorktreeStatus,
  type SkillImportFileEntry,
  type SkillSummary,
  type SsoExchangeRequest,
  type StartCloudConnectionOAuthResponse,
  type StartMcpOAuthInput,
  type StartMcpOAuthResponse,
  type TodoItem,
  type TraceRunSummary,
  type TraceSpanPayload,
  type TraceSpanSummary,
  type TraceStorageStats,
  type TurnCheckpoint,
  type TokenUsageSummary,
  type UpdateMyProfileInput,
  type UsageDashboardStats,
  type UsageLogRecord,
  type ViewDensity,
  type WorkspaceFilePreviewResult,
  type WorkspaceSummary,
  type WorkspaceTreeNode
} from "@tracking-harness/protocol";
import {
  canSwitchCloudExecutionMode,
  resolveBridgeRuntimeMode,
  type DesktopUpdateProgressEvent,
  type IPlatformBridge
} from "../bridge/platform-bridge.js";
import { ControlCenterClient } from "../client/control-center-client.js";
import { HarnessRpcClient } from "../client/harness-client.js";
import {
  createEmptySessionUsage,
  mergeMessageUsage,
  mergeUsageIntoSessionSummary
} from "../utils/token-usage.js";
import {
  buildSsoAuthorizeUrl,
  computeCodeChallengeS256,
  consumePendingBrowserSso,
  extractSafeReturnSearch,
  generateCodeVerifier,
  generateRandomBase64Url,
  isSsoCallbackLocation,
  resolveControlCenterPortalUrl,
  savePendingBrowserSso
} from "../utils/sso-pkce.js";
import { formatCompactTokens } from "../utils/context-metrics.js";
import { buildArtifactExportFileName, resolveArtifactWorkspacePath } from "../utils/artifact-export.js";
import type {
  SessionSyncConflict,
  SessionSyncMeta,
  SessionSyncStatus
} from "../utils/cloud-session-sync.js";
import {
  applyFontScaleToDocument,
  applyThemeToDocument,
  buildChatNotificationPayload,
  buildTaskNotificationPayload,
  dispatchPlatformNotification,
  isWorkbenchWindowFocused,
  mergeRecentWorkspaceRoots,
  normalizeWorkspacePathKey,
  parseInitialUiPrefs,
  readScopedActiveSessionId,
  readStoredUiPrefs,
  resolveEffectiveTheme,
  shouldDispatchChatNotification,
  subscribeSystemTheme,
  UI_PREF_KEYS,
  UI_PREFS_KEY,
  type FontSizePreset,
  type ResolvedTheme,
  type SendShortcutMode,
  type TaskNotificationKind,
  type ThemePreference,
  type UpdateCheckMode
} from "../utils/preferences.js";
import { clearBotAvatarCache, seedBotAvatarCache } from "../utils/bot-avatar-cache.js";
import { arrayBufferToBase64 } from "../utils/file-encoding.js";
import {
  clearAllSessionBuckets,
  clearCloudSessionBuckets,
  clearSessionBucketActiveSession,
  getValidSessionBucketCache,
  resolveSessionBucketKey,
  upsertSessionBucketActiveSession,
  upsertSessionBucketList,
  type CachedActiveSessionSnapshot,
  type SessionBucketAuthScope,
  type SessionBucketCacheEntry
} from "../utils/session-memory-cache.js";

export type AppUpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "up_to_date"
  | "error";

export interface AvailableAppUpdateInfo {
  version: string;
  currentVersion: string;
  notes?: string | null;
  pubDate?: string | null;
}

export interface UiToolCallRecord {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  category: string;
  result?: string;
  durationMs?: number;
  isError?: boolean;
  status: "running" | "complete";
  parentToolCallId?: string;
}

export type UiTimelineSegment =
  | {
      id: string;
      kind: "activity";
      reasoning: string;
      toolCallIds: string[];
      startedAt: string;
      completedAt?: string;
    }
  | {
      id: string;
      kind: "text";
      text: string;
    };

export interface UiChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  sender?: MessageSender;
  isNotice?: boolean;
  reasoning?: string;
  attachments?: AttachmentRef[];
  producedFiles?: SessionLibraryFileRecord[];
  toolCalls: UiToolCallRecord[];
  diffs: FileDiffRecord[];
  artifacts: ArtifactRecord[];
  segments?: UiTimelineSegment[];
  usage?: TokenUsageSummary;
  createdAt: string;
  isStreaming?: boolean;
  optimistic?: boolean;
  seq?: number;
  turnUserMessageId?: string;
  checkpointId?: string;
  runId?: string;
  threadRootId?: string;
  replyToMessageId?: string;
  replyMode?: "thread" | "quote";
  replyPreview?: MessageReplyPreview;
  ticketId?: string;
}

export interface UiBotRouterActivity {
  botId: string;
  botName: string;
  state: BotRouterState;
  updatedAt: string;
  optimistic?: boolean;
}

interface SuperagentEventSlice {
  tickets: BotTicketCard[];
  pendingAttentions: BotTicketAttention[];
  routerStates: UiBotRouterActivity[];
}

/**
 * 比较工单卡片快照的新旧顺序，防止迟到的 RPC 响应倒灌覆盖更晚的 SSE 状态
 * （如重试极快完成时 `completed` 事件先于 `bot.ticket.retry` HTTP 响应抵达前端）。
 * @author ding.shichen
 */
function shouldApplyIncomingTicketCard(
  current: Pick<BotTicketCard, "updatedAt" | "ended"> | undefined,
  incoming: Pick<BotTicketCard, "updatedAt" | "ended">
): boolean {
  if (!current) return true;
  if (current.ended && !incoming.ended) return false;
  const currMs = Date.parse(current.updatedAt);
  const nextMs = Date.parse(incoming.updatedAt);
  if (Number.isFinite(currMs) && Number.isFinite(nextMs)) {
    if (nextMs !== currMs) return nextMs > currMs;
  } else if (incoming.updatedAt !== current.updatedAt) {
    return incoming.updatedAt > current.updatedAt;
  }
  return true;
}

/**
 * 以单调新旧序将最新工单快照合并入列表并按更新时间倒序排列。
 * @author ding.shichen
 */
function mergeTicketCardInList(
  list: BotTicketCard[],
  incoming: BotTicketCard
): BotTicketCard[] {
  const current = list.find((t) => t.ticketId === incoming.ticketId);
  if (!shouldApplyIncomingTicketCard(current, incoming)) {
    return list;
  }
  return [
    incoming,
    ...list.filter((t) => t.ticketId !== incoming.ticketId)
  ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * Super-agent 事件的单一归约函数（回放与实时路径共享，保证双路径状态完全一致）。
 * @author ding.shichen
 */
function reduceSuperagentEvent(
  slice: SuperagentEventSlice,
  env: HarnessEventEnvelope
): SuperagentEventSlice {
  const ev = env.event;
  switch (ev.type) {
    case "bot.ticket.updated": {
      const nextTicket = ev.ticket;
      const tickets = mergeTicketCardInList(slice.tickets, nextTicket);
      let pendingAttentions = slice.pendingAttentions;
      if (nextTicket.ended || !nextTicket.attention) {
        pendingAttentions = pendingAttentions.filter((a) => a.ticketId !== nextTicket.ticketId);
      }
      const routerStates = slice.routerStates.filter(
        (r) => !(r.botId === nextTicket.botId && r.optimistic)
      );
      return { tickets, pendingAttentions, routerStates };
    }
    case "bot.attention.requested": {
      const att = ev.attention;
      const pendingAttentions = [
        ...slice.pendingAttentions.filter(
          (a) => a.id !== att.id && a.ticketId !== att.ticketId
        ),
        att
      ];
      const routerStates = slice.routerStates.filter(
        (r) => !(r.botId === att.botId && r.optimistic)
      );
      return { ...slice, pendingAttentions, routerStates };
    }
    case "bot.attention.resolved": {
      const pendingAttentions = slice.pendingAttentions.filter(
        (a) => a.id !== ev.attentionId && a.ticketId !== ev.ticketId
      );
      return { ...slice, pendingAttentions };
    }
    case "bot.router.state": {
      const others = slice.routerStates.filter((r) => r.botId !== ev.botId);
      const routerStates =
        ev.state === "idle"
          ? others
          : [
              ...others,
              {
                botId: ev.botId,
                botName: ev.botName,
                state: ev.state,
                updatedAt: env.timestamp
              }
            ];
      return { ...slice, routerStates };
    }
    case "message.completed": {
      if (ev.sender?.kind === "bot") {
        const bid = ev.sender.id;
        if (slice.routerStates.some((r) => r.botId === bid && r.optimistic)) {
          return {
            ...slice,
            routerStates: slice.routerStates.filter((r) => !(r.botId === bid && r.optimistic))
          };
        }
      }
      return slice;
    }
    case "bot.notice": {
      if (ev.botId && slice.routerStates.some((r) => r.botId === ev.botId && r.optimistic)) {
        return {
          ...slice,
          routerStates: slice.routerStates.filter((r) => !(r.botId === ev.botId && r.optimistic))
        };
      }
      return slice;
    }
    default:
      return slice;
  }
}

/**
 * 解析助手消息的时序渲染分段：
 * 优先复用流式/回放归约出的交错分段（`[思考+工具过程 -> 过渡正文 -> 工具过程 -> 最终总结]`）；
 * 若测试或旧快照未携带 `segments`，则按 `reasoning + toolCalls -> text` 自动派生，
 * 并在刚发送尚未收到首帧 Token 的流式空态下生成初始思考占位段。
 *
 * @author ding.shichen
 */
export function resolveMessageTimelineSegments(msg: UiChatMessage): UiTimelineSegment[] {
  if (msg.segments && msg.segments.length > 0) {
    return msg.segments;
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

/**
 * 会话或当前回合最近一次执行/发送失败的错误状态，用于在对话流展示可读告警卡片。
 * @author ding.shichen
 */
export interface SessionErrorState {
  code: string;
  message: string;
  recoverable: boolean;
  timestamp?: string;
}

/**
 * 会话装载阶段单个 MCP 连接器不可用提醒条目。
 * @author ding.shichen
 */
export interface McpRuntimeWarningItem {
  serverId: string;
  serverName: string;
  transport?: "stdio" | "sse" | "streamable_http";
  error: string;
  timestamp?: string;
}

export type PendingInterruptState =
  | {
      kind: "clarification";
      interruptId: string;
      title: string;
      description?: string;
      questions: ClarifyingQuestion[];
    }
  | {
      kind: "approval";
      interruptId: string;
      toolName: string;
      args: Record<string, unknown>;
      description: string;
      approvalKind?: "tool" | "plan";
      riskReason?: string;
      riskSource?: "static_rule" | "llm_classifier" | "classifier_fallback" | "mode_policy" | "user_rule";
      planTitle?: string;
      planFilePath?: string;
      planContent?: string;
      canAllowForSession?: boolean;
      suggestSwitchMode?: PermissionMode;
      availableTargetModes?: PermissionMode[];
    }
  | {
      kind: "takeover";
      interruptId: string;
      reason: "captcha" | "login" | "mfa" | "manual";
      target?: "browser" | "desktop";
      url: string;
      vncUrl?: string;
      message: string;
      screenshotBase64?: string;
    };

export interface SideChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
}

export type AuxPanelKind = "terminal" | "diff" | "browser" | "files" | "trace";

const RIGHT_SPLIT_PANELS: ReadonlySet<AuxPanelKind> = new Set(["diff", "browser", "trace"]);

/**
 * 移除与 Artifacts 共用右侧主分屏槽位的互斥面板（diff / browser / trace），
 * 保留独立共存的 files / terminal，保证面板可见态与按钮高亮单一事实来源一致。
 *
 * @author ding.shichen
 */
function stripRightSplitPanels(openPanels: readonly AuxPanelKind[]): AuxPanelKind[] {
  return openPanels.filter((p) => !RIGHT_SPLIT_PANELS.has(p));
}

/**
 * 隐藏或切出右侧接管画面时，立即清理已消费的一次性 VNC 票据 URL，
 * 避免切回接管面板时误复用失效票据，同时保留接管中断与等待人工态。
 *
 * @author ding.shichen
 */
function clearConsumedCloudVncTicketOnHide(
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

export interface RightPaneVisibility {
  showFiles: boolean;
  showTerminal: boolean;
  showArtifact: boolean;
  showDiff: boolean;
  showBrowser: boolean;
  showTrace: boolean;
}

export type ForwardArtifactSource =
  | {
      kind: "artifact";
      artifact: ArtifactRecord;
      sourceSessionId?: string;
    }
  | {
      kind: "file";
      path: string;
      name: string;
      mimeType?: string;
      sizeBytes?: number;
      sessionId?: string;
    };

export type ForwardArtifactTarget =
  | { kind: "new_chat" }
  | { kind: "bot"; botId: string; label: string }
  | { kind: "group"; sessionId: string; label: string }
  | { kind: "user"; userId: string; label: string }
  | { kind: "session"; sessionId: string; label: string };

/**
 * 判断当前会话是否为即时通讯会话（Bot 一对一私聊、人与人一对一私聊或群聊）。
 *
 * @author ding.shichen
 */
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
      showTrace: false
    };
  }
  return {
    showFiles: openPanels.includes("files"),
    showTerminal: openPanels.includes("terminal"),
    showArtifact,
    showDiff: !showArtifact && openPanels.includes("diff"),
    showBrowser: !showArtifact && openPanels.includes("browser"),
    showTrace: !showArtifact && openPanels.includes("trace")
  };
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

export type SettingsSection =
  | "providers"
  | "permissions"
  | "mcp"
  | "plugins"
  | "compaction"
  | "trace"
  | "worktree"
  | "autoArchive"
  | "appearance"
  | "gateway"
  | "account"
  | "usage"
  | "instructions"
  | "skills";

export interface UiCompactionRecord {
  id: string;
  trigger: "auto" | "manual";
  beforeTokens: number;
  afterTokens: number;
  summarizedCount: number;
  focus?: string;
  timestamp: string;
}

export type SsoFlowState = "idle" | "waiting_browser" | "exchanging" | "popup_callback_done";

export type ImRightPanelTab = "details" | "tasks" | "library" | "members";

/**
 * UI 本地待提交批注：在协议 InlineDiffComment 基础上附加客户端稳定 id，
 * 删除按 id 精确定位，避免渲染索引与全局数组索引耦合导致误删他文件批注。
 */
export interface PendingInlineComment extends InlineDiffComment {
  id: string;
}

/**
 * 按会话维度隔离的未提交草稿态（行内 Diff 批注、待发送附件、未发送输入文本与引用目标），
 * 切换会话时快照保存并按目标会话恢复，删除会话时同步清理。
 *
 * @author ding.shichen
 */
export interface SessionDraftState {
  inlineComments: PendingInlineComment[];
  pendingAttachments: AttachmentRef[];
  composerText?: string;
  replyTarget?: MessageReplyPreview | null;
}

/**
 * 终端标签连接状态。
 * @author ding.shichen
 */
export type TerminalConnectionStatus = "connecting" | "connected" | "disconnected";

/**
 * 单会话内多终端标签项状态定义。
 * @author ding.shichen
 */
export interface TerminalTabItem {
  id: string;
  title: string;
  status: TerminalConnectionStatus;
  reconnectNonce: number;
}

/**
 * 全文搜索跳转定位目标，用于在切换会话后自动滚动到命中消息并打开对应产物。
 * @author ding.shichen
 */
export interface SessionLocateTarget {
  hitKind?: SessionSearchHitKind;
  messageId?: string;
  artifactId?: string;
  toolCallId?: string;
  query?: string;
}

export interface PendingSearchLocateState extends SessionLocateTarget {
  sessionId: string;
  seq: number;
}

export interface WorktreeCleanupModalState {
  session: SessionSummary;
  mode: "delete" | "archive" | "cleanup";
}

export interface FilePreviewTarget {
  path: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
  sessionId?: string;
  initialData?: WorkspaceFilePreviewResult;
}

export type SessionControlRole = "controller" | "observer" | "taken_over";

export interface TakenOverByInfo {
  clientId: string;
  deviceLabel?: string;
  takenOverAt: string;
}

const CLIENT_ID_STORAGE_KEY = "tracking-harness:client-id";

function resolveOrCreateWindowClientId(): string {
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

function resolveWindowDeviceLabel(bridge?: IPlatformBridge | null): string {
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

function buildControlCenterVncBaseUrl(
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
function assertControllerForAction(state: HarnessUiState): boolean {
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

export interface HarnessUiState {
  client: HarnessRpcClient;
  controlCenterClient: ControlCenterClient;
  platformBridge: IPlatformBridge | null;
  clientId: string;
  deviceLabel: string;
  authStatus: "checking" | "unauthenticated" | "authenticated";
  authError: string | null;
  controlCenterUrl: string;
  controlCenterPortalUrl: string;
  ssoFlowState: SsoFlowState;
  ssoAuthorizeUrl: string | null;
  currentUser: AuthUser | null;
  activeOrg: OrganizationSummary | null;
  orgRole: OrgRole | null;
  organizations: OrgMembershipItem[];
  currentSessionId: string | null;
  workspaces: WorkspaceSummary[];
  activeWorkspaceId: string | null;
  cloudLastActiveSessionId: string | null;
  executionMode: "cloud" | "local-daemon";
  switchingExecutionMode: boolean;
  deepLinkError: string | null;
  cloudSyncStatus: SessionSyncStatus;
  cloudSyncError: string | null;
  lastCloudSyncedAt: string | null;
  sessionSyncById: Record<string, Partial<SessionSyncMeta>>;
  sessionSyncConflict: SessionSyncConflict | null;
  dismissedSyncBannerSessionId: string | null;
  managedTokenExpiresAt: string | null;
  effectiveCatalog: EffectiveCatalogResponse | null;
  myUsageRange: "today" | "7d" | "30d";
  myUsageDashboard: UsageDashboardStats | null;
  myUsageLogs: UsageLogRecord[];
  myQuotas: MyQuotaStatusItem[];
  myAuthSessions: AuthSessionSummary[];
  localUsageSummary: LocalUsageSummary | null;
  accountUsageLoading: boolean;
  accountUsageError: string | null;

  themePreference: ThemePreference;
  theme: ResolvedTheme;
  fontSizePreset: FontSizePreset;
  sendShortcut: SendShortcutMode;
  notificationsEnabled: boolean;
  preventSleepEnabled: boolean;
  preventSleepActive: boolean;
  updateCheckMode: UpdateCheckMode;
  appVersion: string | null;
  appUpdateStatus: AppUpdateStatus;
  availableAppUpdate: AvailableAppUpdateInfo | null;
  appUpdateProgress: DesktopUpdateProgressEvent | null;
  appUpdateError: string | null;
  appUpdateLastCheckedAt: number | null;
  dismissedAppUpdateVersion: string | null;
  startupUpdateCheckedForUrl: string | null;
  connected: boolean;
  connectionError: string | null;

  // 导航与工作台布局
  leftSidebarOpen: boolean;
  rightInspectorOpen: boolean;
  imRightPanelTab: ImRightPanelTab;
  imLibraryPreviewArtifactId: string | null;
  imLibraryPreviewFile: FilePreviewTarget | null;
  viewDensity: ViewDensity;
  openPanels: AuxPanelKind[];
  activeArtifactId: string | null;
  activeArtifactFile: FilePreviewTarget | null;
  activeDiffId: string | null;
  browserPaneMode: "preview" | "desktop";
  takeoverSurface: "browser" | "desktop";
  browserAutoOpenedForTakeover: boolean;
  takeoverVncBaseUrl: string | null;
  takeoverVncConnecting: boolean;
  takeoverVncDisconnected: boolean;
  takeoverVncError: string | null;
  desktopVncUrl: string | null;
  desktopVncConnecting: boolean;
  desktopVncError: string | null;

  // 弹窗与抽屉
  sideChatOpen: boolean;
  sideChatMessages: SideChatMessage[];
  sideChatLoading: boolean;
  sideChatModelWarning: boolean;
  searchModalOpen: boolean;
  customizeModalOpen: boolean;
  customizeTargetBotId: string | null;
  routinesModalOpen: boolean;
  settingsModalOpen: boolean;
  settingsFocusSection: SettingsSection | null;
  worktreeCleanupModal: WorktreeCleanupModalState | null;
  filePreviewTarget: FilePreviewTarget | null;
  shareModalOpen: boolean;
  shareModalKind: OrgShareKind;
  shareTargetArtifactId: string | null;
  orgShares: OrgShareSummary[];
  orgSharesLoading: boolean;
  sharedPreviewOpen: boolean;
  sharedPreviewLoading: boolean;
  sharedPreviewError: string | null;
  sharedPreviewDetail: OrgShareDetail | null;
  mcpOAuthConnections: McpOAuthConnectionSummary[];
  mcpOAuthLoading: boolean;
  cloudConnections: CloudConnectionSummary[];
  cloudConnectionsLoading: boolean;

  // 历史记录导航（< >）
  navHistory: string[];
  navCursor: number;

  // 数据
  sessions: SessionSummary[];
  sessionsLoading: boolean;
  isShowingCachedBucket: boolean;
  backgroundRefreshError: { sessionId?: string | null; message: string } | null;
  activeEphemeralSession: SessionSummary | null;
  sessionGroups: SessionGroup[];
  activeSessionId: string | null;
  loadingSessionId: string | null;
  sessionLoadError: { sessionId: string; message: string } | null;
  activeSessionStatus: SessionStatus;
  activeEvents: HarnessEventEnvelope[];
  checkpoints: TurnCheckpoint[];
  pendingSessionReasoningEffort: ReasoningEffort | null;
  pendingSessionGroupId: string | null;
  pendingSessionPermissionMode: PermissionMode | null;
  pendingSessionWorkspaceRoot: string | null;
  pendingSessionUseWorktree: boolean;
  pendingSessionIsEphemeral: boolean;
  recentWorkspaceRoots: string[];
  messages: UiChatMessage[];
  pendingAttachments: AttachmentRef[];
  pendingComposerInsertion: { text: string; mode: "append" | "replace"; seq: number } | null;
  toastMessage: { id: number; text: string } | null;
  todos: TodoItem[];
  diffs: FileDiffRecord[];
  artifacts: ArtifactRecord[];
  contextSnapshot: ContextSnapshot | null;
  compactions: UiCompactionRecord[];
  compactingSessionId: string | null;
  environment: EnvironmentInfo | null;
  settings: HarnessSettings | null;
  modelCatalog: ModelCatalogEntry[];
  modelCatalogVendors: ModelCatalogVendorSummary[];
  modelCatalogSyncStatus: ModelCatalogSyncStatus | null;
  modelCatalogLoading: boolean;
  modelCatalogSyncing: boolean;
  skills: SkillSummary[];
  memories: MemoryFileSummary[];
  presets: EnvironmentPreset[];
  activePresetId: string | null;
  routines: RoutineDefinition[];
  workspaceTree: WorkspaceTreeNode[];
  pendingInterrupt: PendingInterruptState | null;
  interruptSubmitting: boolean;
  interruptError: string | null;
  sessionError: SessionErrorState | null;
  mcpWarnings: McpRuntimeWarningItem[];
  mcpCapabilitiesByServer: Record<string, McpServerCapabilitiesSnapshot>;
  mcpCapabilitiesLoadingByServer: Record<string, boolean>;
  activeSessionControl: SessionControlState | null;
  sessionControlTakenOverBy: TakenOverByInfo | null;
  takingOverControl: boolean;
  activeCloudSessions: ActiveCloudSessionItem[];
  inlineComments: PendingInlineComment[];
  composerText: string;
  composerReplyTarget: MessageReplyPreview | null;
  composerDraftSessionId: string | null;
  composerDraftEpoch: number;
  sessionDrafts: Record<string, SessionDraftState>;
  terminalTabsBySession: Record<string, TerminalTabItem[]>;
  activeTerminalIdBySession: Record<string, string>;
  sessionUsage: SessionUsageSummary | null;
  lastSeenSeq: number;
  pendingSearchTarget: PendingSearchLocateState | null;
  highlightedMessageId: string | null;

  // 云端 Bot、群聊成员、Super-agent 任务工单、Router 状态、话题与 Attention 卡片（仅 executionMode === "cloud" 有效）
  bots: BotSummary[];
  orgMembers: OrgDirectoryMember[];
  botRouterStates: UiBotRouterActivity[];
  sessionTickets: BotTicketCard[];
  pendingBotAttentions: BotTicketAttention[];
  dismissedAttentionIds: Record<string, boolean>;
  activeThreadRootId: string | null;
  activeThreadRootEvent: HarnessEventEnvelope | null;
  activeThreadEvents: HarnessEventEnvelope[];
  activeThreadTickets: BotTicketCard[];
  activeThreadLoading: boolean;
  selectedTicketDetail: BotTicketDetail | null;
  selectedTicketLoading: boolean;
  activeSessionBotProfile: (SessionBotProfile & { sessionId: string }) | null;
  sessionLibraryFiles: SessionLibraryFileRecord[];
  sessionLibrarySessionId: string | null;

  // 执行追踪与分析
  traceRuns: TraceRunSummary[];
  traceSpansByRunId: Record<string, TraceSpanSummary[]>;
  tracePayloadsBySpanId: Record<string, TraceSpanPayload | null>;
  selectedTraceRunId: string | null;
  traceLoadingRunId: string | null;
  traceLoadingSpanId: string | null;
  traceStorageStats: TraceStorageStats | null;

  // 操作
  bootstrapControlCenter: (bridge: IPlatformBridge) => Promise<void>;
  setControlCenterUrl: (url: string) => void;
  checkControlCenterStatus: (url?: string) => Promise<AuthStatusResponse>;
  startBrowserSsoLogin: () => Promise<void>;
  cancelBrowserSsoLogin: () => Promise<void>;
  completeSsoExchange: (input: SsoExchangeRequest) => Promise<void>;
  openControlCenterPortal: (tab?: string) => Promise<void>;
  loginToControlCenter: (input: AuthLoginRequest) => Promise<void>;
  bootstrapControlCenterAdmin: (input: AuthBootstrapRequest) => Promise<void>;
  logoutFromControlCenter: () => Promise<void>;
  selectWorkspace: (workspaceId: string) => Promise<void>;
  createWorkspace: (name: string) => Promise<WorkspaceSummary | null>;
  switchToCloudWorkspace: (workspaceId: string, sessionId?: string) => Promise<void>;
  switchToLocalDaemon: () => Promise<void>;
  refreshSessions: () => Promise<void>;
  refreshActiveCloudSessions: () => Promise<void>;
  ensureActiveSession: () => Promise<string | null>;
  takeoverSessionControl: (sessionId?: string) => Promise<boolean>;
  refreshControlCenterData: () => Promise<void>;
  loadAccountUsageData: (range?: "today" | "7d" | "30d") => Promise<void>;
  switchOrganization: (orgId: string) => Promise<void>;
  revokeAuthSession: (sessionId: string) => Promise<void>;
  updateMyDisplayName: (displayName: string) => Promise<AuthUser>;
  updateMyProfile: (input: UpdateMyProfileInput) => Promise<AuthUser>;
  uploadUserAvatar: (file: File) => Promise<BotAvatar>;
  syncLocalDaemonRuntimeContext: () => Promise<void>;
  ensureFreshLocalDaemonRuntimeContextIfNeeded: (targetModelId?: string) => Promise<void>;
  clearDeepLinkError: () => void;
  switchExecutionMode: (
    mode: "cloud" | "local-daemon",
    options?: { workspaceId?: string; sessionId?: string }
  ) => Promise<void>;
  openCloudSessionDeepLink: (sessionId: string, workspaceId?: string) => Promise<boolean>;
  refreshCloudSessions: () => Promise<void>;
  retrySessionSync: (sessionId?: string) => Promise<void>;
  retryBackgroundRefresh: () => Promise<void>;
  clearBackgroundRefreshError: () => void;
  setSessionSyncState: (sessionId: string, patch: Partial<SessionSyncMeta>) => void;
  setSessionSyncConflict: (conflict: SessionSyncConflict | null) => void;
  resolveSessionSyncConflict: (
    action: "retry" | "defer",
    sessionId?: string
  ) => Promise<void>;
  setCloudSyncOffline: (offline: boolean) => void;

  init: (
    serverUrl: string,
    options?: {
      preferredSessionId?: string;
      isDeepLink?: boolean;
      skipEnsureLocalDaemon?: boolean;
      precheckedDaemonError?: string;
      preserveCachedState?: boolean;
    }
  ) => Promise<void>;
  setServerUrl: (url: string) => Promise<void>;
  setPlatformBridge: (bridge: IPlatformBridge) => void;
  setThemePreference: (pref: ThemePreference) => void;
  toggleTheme: () => void;
  setFontSizePreset: (preset: FontSizePreset) => void;
  setSendShortcut: (mode: SendShortcutMode) => void;
  setNotificationsEnabled: (enabled: boolean) => void;
  setPreventSleepEnabled: (enabled: boolean) => void;
  setUpdateCheckMode: (mode: UpdateCheckMode) => void;
  triggerStartupAppUpdateCheck: () => Promise<void>;
  checkForAppUpdate: (options?: { trigger?: "startup" | "manual" }) => Promise<void>;
  downloadAppUpdate: (options?: { silent?: boolean }) => Promise<void>;
  installAppUpdate: () => Promise<void>;
  dismissAppUpdatePrompt: () => void;
  toggleLeftSidebar: () => void;
  toggleRightInspector: () => void;
  setRightInspectorOpen: (open: boolean) => void;
  setImRightPanelTab: (tab: ImRightPanelTab) => void;
  openImRightPanelTab: (tab: ImRightPanelTab) => void;
  openImLibraryArtifact: (artifactId: string | null) => void;
  openImLibraryFile: (target: FilePreviewTarget | null) => void;
  setPermissionMode: (mode: PermissionMode) => Promise<void>;
  setActiveModel: (modelId: string) => Promise<void>;
  setSessionReasoningEffort: (effort: ReasoningEffort | null) => Promise<void>;
  cycleViewDensity: () => void;
  setViewDensity: (density: ViewDensity) => void;
  togglePanel: (panel: AuxPanelKind) => void;
  openBrowserPanel: (
    mode?: "browser" | "preview" | "desktop",
    options?: { autoForTakeover?: boolean }
  ) => void;
  setBrowserPaneMode: (mode: "preview" | "desktop") => void;
  setTakeoverSurface: (surface: "browser" | "desktop") => void;
  refreshTakeoverVncTicket: () => Promise<string | null>;
  invalidateTakeoverVncTicket: (reason?: string) => void;
  markTakeoverVncConnected: () => void;
  connectSandboxDesktopVnc: () => Promise<string | null>;
  disconnectSandboxDesktopVnc: () => void;
  openArtifact: (artifactId: string | null) => void;
  openArtifactFile: (target: FilePreviewTarget | null) => void;
  openDiff: (diffId: string | null) => void;
  openTracePanel: (runId?: string) => Promise<void>;
  loadTraceRuns: (sessionId?: string) => Promise<void>;
  selectTraceRun: (runId: string) => Promise<void>;
  loadTraceSpanPayload: (spanId: string) => Promise<TraceSpanPayload | null>;
  loadTraceStorageStats: () => Promise<void>;
  clearTracePayloads: () => Promise<void>;

  syncSessionTerminals: (sessionId: string) => Promise<void>;
  createTerminalTab: (sessionId: string, title?: string) => string;
  selectTerminalTab: (sessionId: string, terminalId: string) => void;
  renameTerminalTab: (sessionId: string, terminalId: string, title: string) => Promise<void>;
  closeTerminalTab: (sessionId: string, terminalId: string) => Promise<void>;
  closeOtherTerminalTabs: (sessionId: string, keepTerminalId: string) => Promise<void>;
  setTerminalTabStatus: (
    sessionId: string,
    terminalId: string,
    status: TerminalConnectionStatus
  ) => void;
  reconnectTerminalTab: (sessionId: string, terminalId: string) => void;

  setModalOpen: (
    modal: "sideChat" | "search" | "customize" | "routines" | "settings",
    open: boolean
  ) => void;
  openSettings: (section?: SettingsSection) => void;
  clearSettingsFocusSection: () => void;
  openWorktreeCleanupModal: (
    session: SessionSummary,
    mode: "delete" | "archive" | "cleanup"
  ) => void;
  closeWorktreeCleanupModal: () => void;
  openFilePreview: (target: FilePreviewTarget) => void;
  closeFilePreview: () => void;

  createNewSession: (options?: {
    groupId?: string;
    presetId?: string;
    useWorktree?: boolean;
    isEphemeral?: boolean;
  }) => Promise<void>;
  setPendingSessionUseWorktree: (enabled: boolean) => void;
  setPendingSessionIsEphemeral: (enabled: boolean) => void;
  closeEphemeralSession: () => Promise<void>;
  exportSession: (
    sessionId: string,
    format: SessionExportFormat
  ) => Promise<SessionExportResult | null>;
  selectSession: (
    sessionId: string,
    pushHistory?: boolean,
    locateTarget?: SessionLocateTarget,
    options?: { backgroundRevalidate?: boolean }
  ) => Promise<void>;
  searchSessions: (params: SessionSearchParams) => Promise<SessionSearchResponse>;
  clearPendingSearchTarget: () => void;
  highlightMessageTemporarily: (messageId: string) => void;
  toggleSessionUnread: (sessionId: string) => Promise<void>;
  toggleSessionPin: (sessionId: string) => Promise<void>;
  toggleSessionMute: (sessionId: string) => Promise<void>;
  renameSession: (sessionId: string, title: string) => Promise<void>;
  moveSessionToGroup: (sessionId: string, groupId: string | null) => Promise<void>;
  toggleSessionArchive: (
    sessionId: string,
    options?: {
      cleanupWorktree?: boolean;
      forceCleanupWorktree?: boolean;
      deleteWorktreeBranch?: boolean;
    }
  ) => Promise<void>;
  deleteSession: (
    sessionId: string,
    options?: {
      removeWorktree?: boolean;
      forceRemoveWorktree?: boolean;
      deleteWorktreeBranch?: boolean;
    }
  ) => Promise<boolean>;
  getSessionWorktreeStatus: (sessionId: string) => Promise<SessionWorktreeStatus>;
  cleanupSessionWorktree: (input: {
    sessionId: string;
    force?: boolean;
    deleteBranch?: boolean;
  }) => Promise<{ removed: boolean; branchDeleted: boolean }>;
  createSessionGroup: (
    nameOrInput:
      | string
      | {
          name: string;
          description?: string;
          systemInstructions?: string;
          references?: SessionGroupReference[];
        },
    assignSessionId?: string
  ) => Promise<SessionGroup | null>;
  renameSessionGroup: (groupId: string, name: string) => Promise<void>;
  updateSessionGroup: (input: {
    groupId: string;
    name?: string;
    description?: string;
    systemInstructions?: string;
    references?: SessionGroupReference[];
  }) => Promise<SessionGroup | null>;
  deleteSessionGroup: (groupId: string) => Promise<void>;
  insertIntoComposer: (text: string, mode?: "append" | "replace") => void;
  clearPendingComposerInsertion: () => void;
  setComposerTextDraft: (text: string) => void;
  setComposerReplyTarget: (target: MessageReplyPreview | null) => void;
  showToast: (text: string) => void;
  navigateBack: () => Promise<void>;
  navigateForward: () => Promise<void>;

  addPendingAttachment: (att: AttachmentRef, targetSessionId?: string | null) => void;
  removePendingAttachment: (id: string) => void;
  sendMessage: (
    content: string,
    options?: {
      skillId?: string;
      replyToMessageId?: string;
      replyMode?: "thread" | "quote";
      replyPreview?: MessageReplyPreview;
    }
  ) => Promise<boolean>;
  editAndResendMessage: (input: {
    messageId: string;
    content: string;
    attachments?: AttachmentRef[];
    restoreFiles?: boolean;
  }) => Promise<boolean>;
  regenerateMessage: (input: {
    messageId: string;
    userMessageId?: string;
    restoreFiles?: boolean;
  }) => Promise<boolean>;
  forkSession: (input: {
    messageId?: string;
    userMessageId?: string;
    checkpointId?: string;
    title?: string;
  }) => Promise<SessionSummary | null>;
  rewindSession: (input: {
    checkpointId?: string;
    beforeMessageId?: string;
    restoreFiles?: boolean;
  }) => Promise<boolean>;
  compactSession: (focus?: string) => Promise<boolean>;
  clearSessionError: () => void;
  clearSessionLoadError: () => void;
  clearMcpWarnings: () => void;
  steerRun: (content: string) => Promise<void>;
  abortRun: (options?: {
    botId?: string;
    ticketId?: string;
    invocationId?: string;
  }) => Promise<void>;

  submitClarification: (answers: Record<string, string | string[]>) => Promise<void>;
  submitApproval: (
    decision: "approve" | "edit" | "reject",
    options?: {
      editedArgs?: Record<string, unknown>;
      note?: string;
      rememberForSession?: boolean;
      switchPermissionMode?: PermissionMode;
    }
  ) => Promise<void>;
  submitTakeover: (resolution: "resumed" | "aborted") => Promise<void>;

  sendSideChat: (prompt: string) => Promise<void>;
  clearSideChat: () => void;
  addInlineComment: (comment: InlineDiffComment) => string;
  removeInlineComment: (id: string) => void;
  submitInlineComments: () => Promise<void>;

  mountFolder: (rootPath: string) => Promise<void>;
  listGitBranches: () => Promise<GitBranchList>;
  checkoutGitBranch: (branch: string) => Promise<void>;
  refreshSettings: () => Promise<void>;
  refreshCustomizeAssets: () => Promise<void>;
  toggleSkill: (id: string, enabled: boolean) => Promise<SkillSummary>;
  readSkillContent: (input: { id?: string; path?: string }) => Promise<{
    id: string;
    path: string;
    content: string;
    allowedTools?: string[];
  }>;
  writeSkill: (input: {
    id: string;
    scope?: AssetScope;
    content: string;
    mode?: "create" | "edit";
  }) => Promise<SkillSummary>;
  importSkill: (input: {
    id: string;
    scope?: AssetScope;
    files: SkillImportFileEntry[];
    overwrite?: boolean;
  }) => Promise<SkillSummary>;
  toggleMemoryFile: (path: string, enabled: boolean) => Promise<MemoryFileSummary>;
  readMemoryFile: (path: string) => Promise<{
    path: string;
    title: string;
    scope: "project" | "global";
    enabled: boolean;
    content: string;
    tokensEstimate: number;
    updatedAt?: string;
  }>;
  writeMemoryFile: (path: string, content: string) => Promise<MemoryFileSummary>;
  toggleMcpServer: (id: string, enabled: boolean) => Promise<void>;
  testMcpServer: (input: { id?: string; server?: McpServerConfig }) => Promise<McpTestResult>;
  loadMcpCapabilities: (serverId?: string, refresh?: boolean) => Promise<void>;
  readMcpResource: (
    serverId: string,
    uri: string
  ) => Promise<{
    serverId: string;
    serverName: string;
    uri: string;
    contents: McpResourceContentBlock[];
  }>;
  getMcpPrompt: (input: {
    serverId: string;
    name: string;
    arguments?: Record<string, string>;
  }) => Promise<McpPromptResult>;
  applyMcpPrompt: (input: {
    serverId: string;
    name: string;
    displayName?: string;
    arguments?: Record<string, string>;
    mode?: "fill" | "send";
  }) => Promise<McpPromptResult>;
  togglePlugin: (id: string, enabled: boolean) => Promise<void>;
  upsertPlugin: (plugin: PluginConfig) => Promise<void>;
  deletePlugin: (pluginId: string) => Promise<void>;
  upsertMcpServer: (server: McpServerConfig) => Promise<void>;
  deleteMcpServer: (serverId: string) => Promise<void>;
  openShareModal: (kind: OrgShareKind, artifactId?: string | null) => void;
  closeShareModal: () => void;
  createOrgShare: (input: CreateOrgShareInput) => Promise<OrgShareSummary>;
  loadOrgShares: (scope?: "mine" | "org") => Promise<void>;
  revokeOrgShare: (shareId: string) => Promise<void>;
  openSharedPreview: (shareId: string) => Promise<void>;
  closeSharedPreview: () => void;
  loadMcpOAuthConnections: () => Promise<void>;
  startMcpOAuthFlow: (input: StartMcpOAuthInput) => Promise<StartMcpOAuthResponse>;
  completeMcpOAuthCallback: (input: { state: string; code: string }) => Promise<McpOAuthConnectionSummary>;
  refreshMcpOAuthConnection: (mcpServerId: string) => Promise<McpOAuthConnectionSummary>;
  revokeMcpOAuthConnection: (mcpServerId: string) => Promise<void>;
  loadCloudConnections: () => Promise<void>;
  startCloudConnectionOAuth: (
    providerId: CloudConnectionProviderId
  ) => Promise<StartCloudConnectionOAuthResponse>;
  completeCloudConnectionOAuth: (
    providerId: CloudConnectionProviderId,
    input: CompleteCloudConnectionOAuthInput
  ) => Promise<CloudConnectionSummary>;
  connectCloudConnectionPat: (
    providerId: CloudConnectionProviderId,
    token: string
  ) => Promise<CloudConnectionSummary>;
  disconnectCloudConnection: (
    providerId: CloudConnectionProviderId
  ) => Promise<CloudConnectionSummary>;
  savePreset: (name: string) => Promise<EnvironmentPreset | null>;
  renamePreset: (presetId: string, name: string) => Promise<EnvironmentPreset | null>;
  updatePresetFromCurrent: (presetId: string) => Promise<EnvironmentPreset | null>;
  applyPreset: (presetId: string) => Promise<void>;
  deletePreset: (presetId: string) => Promise<void>;
  saveArtifactToWorkspace: (artifact: ArtifactRecord, targetPath?: string) => Promise<string>;
  upsertRoutine: (routine: RoutineDefinition) => Promise<void>;
  deleteRoutine: (id: string) => Promise<void>;
  triggerRoutine: (id: string) => Promise<void>;
  updateSettings: (patch: HarnessSettingsPatch) => Promise<void>;
  upsertProvider: (provider: ProviderConfig) => Promise<void>;
  deleteProvider: (providerId: string) => Promise<void>;
  toggleProviderEnabled: (providerId: string, enabled: boolean) => Promise<void>;
  fetchProviderModels: (input: {
    providerId?: string;
    type?: LlmProviderId;
    baseUrl?: string;
    apiKey?: string;
    apiKeyEnv?: string;
  }) => Promise<DiscoveredModel[]>;
  fetchAndSyncProviderModels: (providerId: string) => Promise<number>;
  loadModelCatalog: () => Promise<void>;
  syncModelCatalog: () => Promise<number>;
  matchModelCatalog: (modelKey: string, providerType?: LlmProviderId) => Promise<ModelCatalogMatchResult[]>;
  addCustomModel: (
    providerId: string,
    input: {
      model: string;
      label?: string;
      catalogModelId?: string | null;
      supportsVision?: boolean;
      contextWindowTokens?: number;
      maxOutputTokens?: number;
      supportsReasoning?: boolean;
      supportedReasoningEfforts?: ReasoningEffort[];
      reasoningEffort?: ReasoningEffort;
      enabled?: boolean;
    }
  ) => Promise<void>;
  toggleModelEnabled: (modelId: string, enabled: boolean) => Promise<void>;
  updateModelConfig: (
    modelId: string,
    patch: Partial<
      Pick<
        ModelConfig,
        | "label"
        | "catalogModelId"
        | "supportsVision"
        | "supportsReasoning"
        | "supportedReasoningEfforts"
        | "reasoningEffort"
        | "contextWindowTokens"
        | "maxOutputTokens"
        | "temperature"
      >
    >
  ) => Promise<void>;
  deleteModel: (modelId: string) => Promise<void>;
  refreshWorkspaceTree: () => Promise<void>;
  refreshCloudBotsAndMembers: () => Promise<void>;
  openCustomizeForBot: (botId: string) => void;
  uploadBotAvatar: (file: File) => Promise<BotAvatar>;
  createCloudBot: (input: {
    name: string;
    instructions: string;
    avatar?: BotAvatarInput;
  }) => Promise<SessionSummary | null>;
  getCloudBotDetail: (botId: string) => Promise<BotDetail>;
  updateCloudBot: (patch: {
    botId: string;
    name?: string;
    instructions?: string;
    memoryContent?: string;
    avatar?: BotAvatarInput;
    shareScope?: BotShareScope;
    sharedUserIds?: string[];
  }) => Promise<BotDetail>;
  deleteCloudBot: (botId: string) => Promise<void>;
  openOrCreateUserDm: (peerUserId: string) => Promise<SessionSummary | null>;
  forwardArtifact: (
    source: ForwardArtifactSource,
    target: ForwardArtifactTarget
  ) => Promise<boolean>;
  createCloudGroupSession: (input: {
    title?: string;
    participantUserIds: string[];
    participantBotIds: string[];
  }) => Promise<SessionSummary | null>;
  updateCloudGroupParticipants: (input: {
    sessionId: string;
    addUserIds?: string[];
    addBotIds?: string[];
    removeParticipant?: { type: "user" | "bot"; id: string };
  }) => Promise<SessionSummary | null>;
  replyBotAttention: (attention: BotTicketAttention, replyText: string) => Promise<boolean>;
  dismissBotAttentionCard: (attentionId: string) => void;
  reopenDismissedBotAttentions: () => void;
  openThread: (rootMessageId: string) => Promise<void>;
  closeThread: () => void;
  sendThreadReply: (rootMessageId: string, content: string) => Promise<boolean>;
  refreshSessionTickets: () => Promise<void>;
  openTicketDetail: (botId: string, ticketId: string) => Promise<void>;
  closeTicketDetail: () => void;
  stopBotTicket: (botId: string, ticketId: string, reason?: string) => Promise<void>;
  retryBotTicket: (botId: string, ticketId: string) => Promise<void>;
  unsubscribeBotThread: (botId: string, thread: string) => Promise<void>;
  handleChatNotificationEvent: (event: ChatNotificationEvent) => void;
  applyEventEnvelope: (env: HarnessEventEnvelope) => void;
}

let activeUnsub: (() => void) | null = null;
function clearActiveSubscription(): void {
  activeUnsub?.();
  activeUnsub = null;
}
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let toastSeq = 0;
let insertionSeq = 0;
let inlineCommentSeq = 0;
let inFlightInit: { serverUrl: string; seq: number; promise: Promise<void> } | null = null;
let initSeq = 0;
let inFlightBootstrap: { bridge: IPlatformBridge; seq: number; promise: Promise<void> } | null = null;
let bootstrapSeq = 0;
let activeSsoFlowSeq = 0;
let activeBrowserPopupCleanup: (() => void) | null = null;
let selectSessionSeq = 0;
let sessionActionSeq = 0;
let accountUsageReqSeq = 0;
let serverEpoch = 0;
let switchExecutionModeSeq = 0;
let workspacePrefSeq = 0;
let cloudBotRefreshSeq = 0;
const deletingBotIds = new Set<string>();
const deletedBotIds = new Set<string>();
const dispatchedChatNotificationKeys = new Set<string>();
function markChatNotificationDispatched(dedupeKey: string): boolean {
  if (!dedupeKey || dispatchedChatNotificationKeys.has(dedupeKey)) {
    return false;
  }
  dispatchedChatNotificationKeys.add(dedupeKey);
  if (dispatchedChatNotificationKeys.size > 500) {
    const oldest = dispatchedChatNotificationKeys.values().next().value;
    if (oldest !== undefined) {
      dispatchedChatNotificationKeys.delete(oldest);
    }
  }
  return true;
}
let activeInitTracking: {
  seq: number;
  epoch: number;
  created: Map<string, SessionSummary>;
  deleted: Set<string>;
} | null = null;
let draftMaterializeSeq = 0;
let inFlightMaterialize: {
  epoch: number;
  draftSeq: number;
  promise: Promise<string | null>;
} | null = null;
let optimisticMsgSeq = 0;
let inFlightOptimisticTurn: {
  epoch: number;
  targetSessionId: string | null;
  userMsg: UiChatMessage;
  astMsg: UiChatMessage;
} | null = null;
let sideChatReqSeq = 0;
let searchLocateSeq = 0;
let highlightMessageTimer: ReturnType<typeof setTimeout> | null = null;
let workspaceTreeTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * 判断目标连接地址是否为桌面端托管的本机守护进程地址。
 * @author ding.shichen
 */
function isManagedLocalDaemonUrl(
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
function formatConnectionErrorMessage(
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

const FILE_MUTATING_TOOLS = new Set([
  "write_file",
  "edit_file",
  "delete",
  "delete_file",
  "move_file",
  "copy_file",
  "execute"
]);

function scheduleWorkspaceTreeRefresh(get: () => HarnessUiState, delayMs = 120): void {
  if (workspaceTreeTimer) {
    clearTimeout(workspaceTreeTimer);
  }
  workspaceTreeTimer = setTimeout(() => {
    workspaceTreeTimer = null;
    void get().refreshWorkspaceTree();
  }, delayMs);
}

/**
 * 解析当前激活会话摘要：优先返回内存中的企业合规临时会话，否则在常规会话列表中匹配。
 *
 * @author ding.shichen
 */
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

function disposeActiveEphemeralSession(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState> | ((s: HarnessUiState) => Partial<HarnessUiState>)) => void
): void {
  const ephemeral = get().activeEphemeralSession;
  if (!ephemeral) return;
  if (get().activeSessionId === ephemeral.id) {
    clearActiveSubscription();
  }
  set({ activeEphemeralSession: null });
  void get()
    .client.call("session.delete", { sessionId: ephemeral.id })
    .catch(() => {});
}

const EMPTY_ACTIVE_SESSION_STATE = {
  activeSessionId: null as string | null,
  loadingSessionId: null as string | null,
  sessionLoadError: null as { sessionId: string; message: string } | null,
  backgroundRefreshError: null as { sessionId?: string | null; message: string } | null,
  activeEphemeralSession: null as SessionSummary | null,
  activeSessionStatus: "idle" as SessionStatus,
  activeEvents: [] as HarnessEventEnvelope[],
  checkpoints: [] as TurnCheckpoint[],
  pendingSessionReasoningEffort: null as ReasoningEffort | null,
  pendingSessionGroupId: null as string | null,
  pendingSessionPermissionMode: null as PermissionMode | null,
  pendingSessionWorkspaceRoot: null as string | null,
  pendingSessionUseWorktree: false,
  pendingSessionIsEphemeral: false,
  messages: [] as UiChatMessage[],
  pendingAttachments: [] as AttachmentRef[],
  todos: [] as TodoItem[],
  diffs: [] as FileDiffRecord[],
  artifacts: [] as ArtifactRecord[],
  contextSnapshot: null as ContextSnapshot | null,
  compactions: [] as UiCompactionRecord[],
  compactingSessionId: null as string | null,
  pendingInterrupt: null as PendingInterruptState | null,
  interruptSubmitting: false,
  interruptError: null as string | null,
  takeoverVncBaseUrl: null as string | null,
  takeoverVncConnecting: false,
  takeoverVncDisconnected: false,
  takeoverVncError: null as string | null,
  sessionError: null as SessionErrorState | null,
  mcpWarnings: [] as McpRuntimeWarningItem[],
  botRouterStates: [] as UiBotRouterActivity[],
  sessionTickets: [] as BotTicketCard[],
  pendingBotAttentions: [] as BotTicketAttention[],
  dismissedAttentionIds: {} as Record<string, boolean>,
  activeThreadRootId: null as string | null,
  activeThreadRootEvent: null as HarnessEventEnvelope | null,
  activeThreadEvents: [] as HarnessEventEnvelope[],
  activeThreadTickets: [] as BotTicketCard[],
  activeThreadLoading: false,
  selectedTicketDetail: null as BotTicketDetail | null,
  selectedTicketLoading: false,
  activeSessionControl: null as SessionControlState | null,
  sessionControlTakenOverBy: null as TakenOverByInfo | null,
  takingOverControl: false,
  sideChatMessages: [] as SideChatMessage[],
  sideChatLoading: false,
  sideChatModelWarning: false,
  inlineComments: [] as PendingInlineComment[],
  composerText: "",
  composerReplyTarget: null as MessageReplyPreview | null,
  composerDraftSessionId: null as string | null,
  sessionUsage: null as SessionUsageSummary | null,
  lastSeenSeq: 0,
  activeArtifactId: null as string | null,
  activeArtifactFile: null as FilePreviewTarget | null,
  activeDiffId: null as string | null,
  activePresetId: null as string | null,
  pendingSearchTarget: null as PendingSearchLocateState | null,
  highlightedMessageId: null as string | null,
  imRightPanelTab: "details" as ImRightPanelTab,
  imLibraryPreviewArtifactId: null as string | null,
  imLibraryPreviewFile: null as FilePreviewTarget | null,
  activeSessionBotProfile: null as (SessionBotProfile & { sessionId: string }) | null,
  sessionLibraryFiles: [] as SessionLibraryFileRecord[],
  sessionLibrarySessionId: null as string | null,
  filePreviewTarget: null as FilePreviewTarget | null
};

function getAuthScope(
  state: Pick<HarnessUiState, "activeOrg" | "currentUser">
): SessionBucketAuthScope {
  return {
    orgId: state.activeOrg?.id ?? null,
    userId: state.currentUser?.id ?? null
  };
}

function sanitizeCachedInterrupt(
  interrupt: PendingInterruptState | null
): PendingInterruptState | null {
  if (!interrupt || interrupt.kind !== "takeover") {
    return interrupt;
  }
  if (!interrupt.vncUrl || !isControlCenterVncUrl(interrupt.vncUrl)) {
    return interrupt;
  }
  return {
    ...interrupt,
    vncUrl: undefined
  };
}

function createRpcClientForTarget(
  normalizedUrl: string,
  executionMode: "cloud" | "local-daemon",
  targetWorkspaceId: string | null,
  get: () => HarnessUiState
): HarnessRpcClient {
  const isCloudEndpoint =
    executionMode === "cloud" &&
    (get().authStatus === "authenticated" || Boolean(get().currentUser)) &&
    Boolean(get().controlCenterClient.getAccessToken()) &&
    normalizedUrl === get().controlCenterUrl;

  return new HarnessRpcClient(
    normalizedUrl,
    isCloudEndpoint
      ? {
          getAccessToken: () => get().controlCenterClient.getAccessToken(),
          getWorkspaceId: () => get().activeWorkspaceId ?? targetWorkspaceId,
          getSessionId: () => get().activeSessionId,
          getClientId: () => get().clientId,
          getDeviceLabel: () => get().deviceLabel,
          requestWsTicket: async (purpose, workspaceId, ticketOpts) => {
            const targetSessionId = ticketOpts?.sessionId ?? get().activeSessionId ?? undefined;
            const res = await get().controlCenterClient.createWsTicket(
              purpose,
              workspaceId ?? undefined,
              targetSessionId,
              ticketOpts?.terminalId
            );
            return res.ticket;
          },
          onUnauthorized: () => get().controlCenterClient.tryRefresh()
        }
      : {
          getClientId: () => get().clientId,
          getDeviceLabel: () => get().deviceLabel
        }
  );
}

function buildCachedActiveSnapshotFromState(
  state: HarnessUiState
): CachedActiveSessionSnapshot | null {
  if (!state.activeSessionId) return null;
  if (state.activeEphemeralSession?.id === state.activeSessionId) {
    return null;
  }
  const matched = state.sessions.find((item) => item.id === state.activeSessionId);
  if (!matched || matched.isEphemeral) {
    return null;
  }
  return {
    sessionId: matched.id,
    session: matched,
    status: state.activeSessionStatus,
    events: state.activeEvents,
    messages: state.messages,
    checkpoints: state.checkpoints,
    todos: state.todos,
    diffs: state.diffs,
    artifacts: state.artifacts,
    contextSnapshot: state.contextSnapshot,
    compactions: state.compactions,
    sessionUsage: state.sessionUsage,
    environment: state.environment,
    pendingInterrupt: sanitizeCachedInterrupt(state.pendingInterrupt),
    sessionError: state.sessionError,
    mcpWarnings: state.mcpWarnings,
    activeSessionControl: state.activeSessionControl,
    lastSeenSeq: state.lastSeenSeq,
    activeArtifactId: state.activeArtifactId,
    cachedAt: Date.now()
  };
}

function resolveAccountPrefKey(scope: SessionBucketAuthScope): string | null {
  const orgId = typeof scope.orgId === "string" ? scope.orgId.trim() : "";
  const userId = typeof scope.userId === "string" ? scope.userId.trim() : "";
  if (!orgId && !userId) return null;
  return `${orgId || "_"}:${userId || "_"}`;
}

/**
 * 切走当前运行模式前，将已就绪的会话列表、分组与当前激活对话快照写入对应内存分桶。
 * 若尚处于未建连冷加载/仅展示旧缓存状态，避免用不完整数据覆盖原有缓存或虚增 TTL。
 * @author ding.shichen
 */
function snapshotCurrentBucketToCache(state: HarnessUiState): void {
  const scope = getAuthScope(state);
  const bucketKey = resolveSessionBucketKey(
    state.executionMode,
    state.executionMode === "cloud" ? scope : null
  );
  if (!bucketKey) return;
  if (!state.connected && (state.sessionsLoading || state.isShowingCachedBucket)) {
    return;
  }
  const nonEphemeralSessions = state.sessions.filter((item) => !item.isEphemeral);
  upsertSessionBucketList(bucketKey, {
    scope: state.executionMode,
    workspaceId: null,
    orgId: scope.orgId,
    userId: scope.userId,
    sessions: nonEphemeralSessions,
    sessionGroups: state.sessionGroups,
    environment: state.environment
  });
  if (
    state.activeSessionId &&
    state.activeEphemeralSession?.id !== state.activeSessionId
  ) {
    const snapshot = buildCachedActiveSnapshotFromState(state);
    if (snapshot) {
      upsertSessionBucketActiveSession(bucketKey, snapshot, scope, {
        scope: state.executionMode,
        workspaceId: null,
        sessions: nonEphemeralSessions,
        sessionGroups: state.sessionGroups,
        environment: state.environment
      });
    }
  } else if (nonEphemeralSessions.length === 0) {
    clearSessionBucketActiveSession(bucketKey);
  }
}

/**
 * 在当前桶内发生新建、重命名、置顶、归档、删除或分组调整后，立即同步更新内存分桶缓存。
 * @author ding.shichen
 */
function syncCurrentBucketMetaToCache(state: HarnessUiState): void {
  const scope = getAuthScope(state);
  const bucketKey = resolveSessionBucketKey(
    state.executionMode,
    state.executionMode === "cloud" ? scope : null
  );
  if (!bucketKey) return;
  const nonEphemeralSessions = state.sessions.filter((item) => !item.isEphemeral);
  upsertSessionBucketList(bucketKey, {
    scope: state.executionMode,
    workspaceId: null,
    orgId: scope.orgId,
    userId: scope.userId,
    sessions: nonEphemeralSessions,
    sessionGroups: state.sessionGroups,
    environment: state.environment
  });
  if (
    state.activeSessionId &&
    state.activeEphemeralSession?.id !== state.activeSessionId
  ) {
    const snapshot = buildCachedActiveSnapshotFromState(state);
    if (snapshot) {
      upsertSessionBucketActiveSession(bucketKey, snapshot, scope, {
        scope: state.executionMode,
        workspaceId: null,
        sessions: nonEphemeralSessions,
        sessionGroups: state.sessionGroups,
        environment: state.environment
      });
    }
  } else if (nonEphemeralSessions.length === 0) {
    clearSessionBucketActiveSession(bucketKey);
  } else {
    const existing = getValidSessionBucketCache(bucketKey, scope);
    if (existing?.activeSession) {
      const matched = nonEphemeralSessions.find(
        (item) => item.id === existing.activeSession!.sessionId
      );
      if (!matched || matched.isArchived) {
        clearSessionBucketActiveSession(bucketKey, existing.activeSession.sessionId);
      }
    }
  }
}

/**
 * 根据目标分桶的缓存命中情况构造切换状态补丁：
 * 命中时先恢复列表、分组与上次打开对话，未命中或已失效时回落至 #223 骨架加载态。
 * @author ding.shichen
 */
function buildHydrationPatchFromBucket(
  cachedBucket: SessionBucketCacheEntry | null,
  mode: "cloud" | "local-daemon",
  accountScopeKeyOrWorkspaceId: string | null,
  requestedSessionId?: string
): {
  hasListCache: boolean;
  hasActiveCache: boolean;
  patch: Partial<HarnessUiState>;
} {
  const commonReset: Partial<HarnessUiState> = {
    sessionDrafts: {},
    terminalTabsBySession: {},
    activeTerminalIdBySession: {},
    desktopVncUrl: null,
    desktopVncConnecting: false,
    desktopVncError: null,
    browserAutoOpenedForTakeover: false,
    cloudSyncStatus: "synced",
    cloudSyncError: null,
    lastCloudSyncedAt: null,
    sessionSyncById: {},
    sessionSyncConflict: null,
    dismissedSyncBannerSessionId: null,
    backgroundRefreshError: null,
    deepLinkError: null,
    mcpCapabilitiesByServer: {}
  };

  if (!cachedBucket) {
    return {
      hasListCache: false,
      hasActiveCache: false,
      patch: {
        ...commonReset,
        ...EMPTY_ACTIVE_SESSION_STATE,
        sessions: [],
        sessionsLoading: true,
        sessionGroups: [],
        isShowingCachedBucket: false
      }
    };
  }

  const activeSnap = cachedBucket.activeSession;
  const canHydrateActive = Boolean(
    activeSnap &&
      (!requestedSessionId || requestedSessionId === activeSnap.sessionId) &&
      cachedBucket.sessions.some((item) => item.id === activeSnap.sessionId)
  );

  let expectedTargetSessionId: string | null = null;
  if (!canHydrateActive && cachedBucket.sessions.length > 0) {
    if (
      requestedSessionId &&
      cachedBucket.sessions.some((item) => item.id === requestedSessionId)
    ) {
      expectedTargetSessionId = requestedSessionId;
    } else {
      const scopedId = readScopedActiveSessionId(mode, accountScopeKeyOrWorkspaceId);
      const fallbackTarget =
        cachedBucket.sessions.find((item) => item.id === scopedId) ??
        cachedBucket.sessions.find((item) => !item.isArchived) ??
        cachedBucket.sessions[0]!;
      expectedTargetSessionId = fallbackTarget.id;
    }
  }

  return {
    hasListCache: true,
    hasActiveCache: canHydrateActive,
    patch: {
      ...commonReset,
      ...EMPTY_ACTIVE_SESSION_STATE,
      sessions: [...cachedBucket.sessions],
      sessionsLoading: false,
      sessionGroups: [...cachedBucket.sessionGroups],
      isShowingCachedBucket: true,
      ...(cachedBucket.environment ? { environment: cachedBucket.environment } : {}),
      ...(canHydrateActive && activeSnap
        ? {
            activeSessionId: activeSnap.sessionId,
            loadingSessionId: null,
            sessionLoadError: null,
            activeSessionStatus: activeSnap.status,
            activeEvents: [...activeSnap.events],
            messages: [...activeSnap.messages],
            checkpoints: [...activeSnap.checkpoints],
            todos: [...activeSnap.todos],
            diffs: [...activeSnap.diffs],
            artifacts: filterFinalArtifacts(activeSnap.artifacts),
            contextSnapshot: activeSnap.contextSnapshot,
            compactions: [...activeSnap.compactions],
            sessionUsage: activeSnap.sessionUsage,
            pendingInterrupt: sanitizeCachedInterrupt(activeSnap.pendingInterrupt),
            sessionError: activeSnap.sessionError,
            mcpWarnings: [...activeSnap.mcpWarnings],
            activeSessionControl: activeSnap.activeSessionControl,
            lastSeenSeq: activeSnap.lastSeenSeq,
            activeArtifactId: activeSnap.activeArtifactId,
            activeArtifactFile: null,
            imLibraryPreviewArtifactId: null,
            imLibraryPreviewFile: null
          }
        : expectedTargetSessionId
          ? {
              loadingSessionId: expectedTargetSessionId,
              imLibraryPreviewArtifactId: null,
              imLibraryPreviewFile: null
            }
          : { imLibraryPreviewArtifactId: null, imLibraryPreviewFile: null })
    }
  };
}

/**
 * 更新指定会话的未提交草稿快照；当批注与附件均为空时移除键以保持字典精简。
 *
 * @author ding.shichen
 */
function writeSessionDraft(
  drafts: Record<string, SessionDraftState>,
  sessionId: string | null,
  draft: SessionDraftState
): Record<string, SessionDraftState> {
  if (!sessionId) return drafts;
  const composerText = draft.composerText ?? "";
  const replyTarget = draft.replyTarget ?? null;
  const isEmpty =
    draft.inlineComments.length === 0 &&
    draft.pendingAttachments.length === 0 &&
    composerText.length === 0 &&
    replyTarget === null;
  if (isEmpty) {
    if (!(sessionId in drafts)) return drafts;
    const next = { ...drafts };
    delete next[sessionId];
    return next;
  }
  return {
    ...drafts,
    [sessionId]: {
      inlineComments: draft.inlineComments,
      pendingAttachments: draft.pendingAttachments,
      ...(composerText ? { composerText } : {}),
      ...(replyTarget ? { replyTarget } : {})
    }
  };
}

/**
 * 彻底删除指定会话的草稿缓存（用于会话删除后清理）。
 *
 * @author ding.shichen
 */
function removeSessionDraft(
  drafts: Record<string, SessionDraftState>,
  sessionId: string
): Record<string, SessionDraftState> {
  if (!(sessionId in drafts)) return drafts;
  const next = { ...drafts };
  delete next[sessionId];
  return next;
}

const syncingTerminalSessions = new Set<string>();

function createTerminalTabId(): string {
  const raw =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 10)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  return `term_${raw}`;
}

function nextTerminalTabTitle(tabs: readonly TerminalTabItem[]): string {
  let maxNum = 0;
  for (const tab of tabs) {
    const match = /^(?:终端|Terminal)\s+(\d+)$/i.exec(tab.title.trim());
    if (match) {
      maxNum = Math.max(maxNum, Number(match[1]));
    }
  }
  return `终端 ${maxNum + 1}`;
}

function omitSessionKey<T>(record: Record<string, T>, sessionId: string): Record<string, T> {
  if (!(sessionId in record)) return record;
  const next = { ...record };
  delete next[sessionId];
  return next;
}

function resolveCurrentDraftOwnerId(
  s: Pick<HarnessUiState, "activeSessionId" | "loadingSessionId" | "composerDraftSessionId">
): string | null {
  return s.loadingSessionId ? (s.composerDraftSessionId ?? s.activeSessionId) : s.activeSessionId;
}

/**
 * 在切换当前激活草稿归属会话时原子保存旧会话草稿并恢复目标会话草稿（用于点击会话瞬间与加载完成兜底，防止在途请求覆盖用户新输入）。
 * @author ding.shichen
 */
function buildComposerDraftSwitchPatch(
  s: Pick<
    HarnessUiState,
    | "activeSessionId"
    | "loadingSessionId"
    | "activeEphemeralSession"
    | "composerDraftSessionId"
    | "composerText"
    | "composerReplyTarget"
    | "composerDraftEpoch"
    | "inlineComments"
    | "pendingAttachments"
    | "sessionDrafts"
  >,
  targetSessionId: string | null,
  options?: { targetIsEphemeral?: boolean }
): Partial<HarnessUiState> {
  const outgoingOwnerId = resolveCurrentDraftOwnerId(s);
  if (outgoingOwnerId === targetSessionId && targetSessionId !== null) {
    return {};
  }
  let nextDrafts = s.sessionDrafts;
  const prevWasEphemeral = s.activeEphemeralSession?.id === outgoingOwnerId;
  if (outgoingOwnerId && !prevWasEphemeral) {
    nextDrafts = writeSessionDraft(nextDrafts, outgoingOwnerId, {
      inlineComments: s.inlineComments,
      pendingAttachments: s.pendingAttachments,
      composerText: s.composerText,
      replyTarget: s.composerReplyTarget
    });
  }
  const targetDraft: SessionDraftState = options?.targetIsEphemeral
    ? { inlineComments: [], pendingAttachments: [], composerText: "", replyTarget: null }
    : targetSessionId
      ? (nextDrafts[targetSessionId] ?? {
          inlineComments: [],
          pendingAttachments: [],
          composerText: "",
          replyTarget: null
        })
      : { inlineComments: [], pendingAttachments: [], composerText: "", replyTarget: null };
  return {
    composerDraftSessionId: targetSessionId,
    inlineComments: targetDraft.inlineComments,
    pendingAttachments: targetDraft.pendingAttachments,
    composerText: targetDraft.composerText ?? "",
    composerReplyTarget: targetDraft.replyTarget ?? null,
    composerDraftEpoch: s.composerDraftEpoch + 1,
    sessionDrafts: nextDrafts
  };
}

/**
 * 将未落库的草稿/欢迎态物化为真实服务端会话并置为当前激活会话；
 * 同 serverEpoch 内并发调用复用同一在途请求，防止重复创建空会话。
 *
 * @author ding.shichen
 */
async function materializeDraftSession(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState> | ((s: HarnessUiState) => Partial<HarnessUiState>)) => void,
  options?: { title?: string }
): Promise<string | null> {
  const existingId = get().activeSessionId;
  if (existingId) return existingId;

  const startEpoch = serverEpoch;
  const startDraftSeq = draftMaterializeSeq;
  if (
    inFlightMaterialize &&
    inFlightMaterialize.epoch === startEpoch &&
    inFlightMaterialize.draftSeq === startDraftSeq
  ) {
    return inFlightMaterialize.promise;
  }

  const run = (async (): Promise<string | null> => {
    sessionActionSeq += 1;
    const {
      client,
      settings,
      environment,
      pendingSessionReasoningEffort,
      pendingSessionGroupId,
      pendingSessionPermissionMode,
      pendingSessionWorkspaceRoot,
      pendingSessionUseWorktree,
      pendingSessionIsEphemeral,
      activePresetId,
      pendingAttachments,
      inlineComments,
      composerText,
      composerReplyTarget
    } = get();
    const enabled = getEnabledModels(settings);
    const preferred =
      settings?.activeModelId && enabled.some((m) => m.id === settings.activeModelId)
        ? settings.activeModelId
        : enabled[0]?.id;
    const normalizedTitle = options?.title?.trim().slice(0, 48) || undefined;
    const isEphemeral = Boolean(pendingSessionIsEphemeral);

    const created = await client.call("session.create", {
      ...(normalizedTitle ? { title: normalizedTitle } : {}),
      modelId: preferred || undefined,
      reasoningEffort: pendingSessionReasoningEffort ?? undefined,
      ...(!isEphemeral && pendingSessionGroupId ? { groupId: pendingSessionGroupId } : {}),
      ...(pendingSessionWorkspaceRoot ? { workspaceRoot: pendingSessionWorkspaceRoot } : {}),
      ...(pendingSessionPermissionMode ? { permissionMode: pendingSessionPermissionMode } : {}),
      ...(!isEphemeral && pendingSessionUseWorktree && isEnvironmentGitRepo(environment)
        ? { useWorktree: true }
        : {}),
      ...(isEphemeral ? { isEphemeral: true } : {})
    });
    if (startEpoch !== serverEpoch) return null;

    if (!isEphemeral && activeInitTracking && activeInitTracking.epoch === startEpoch) {
      activeInitTracking.created.set(created.id, created);
      activeInitTracking.deleted.delete(created.id);
    }

    // 若用户在 session.create 返回前已新建另一个草稿或切换到其他会话，保留后台新建会话继续执行但不劫持当前视图
    const stillOnSameDraft = startDraftSeq === draftMaterializeSeq && get().activeSessionId === null;
    if (!stillOnSameDraft) {
      if (isEphemeral) {
        void client.call("session.delete", { sessionId: created.id }).catch(() => {});
        return null;
      }
      set((s) => ({
        sessions: [created, ...s.sessions.filter((item) => item.id !== created.id)]
      }));
      syncCurrentBucketMetaToCache(get());
      return created.id;
    }

    const draftPresetId = isEphemeral ? null : activePresetId;
    const draftAttachments = pendingAttachments;
    const draftInlineComments = inlineComments;
    const draftComposerText = composerText;
    const draftReplyTarget = composerReplyTarget;

    set((s) => ({
      pendingSessionReasoningEffort: null,
      pendingSessionGroupId: null,
      pendingSessionPermissionMode: null,
      pendingSessionWorkspaceRoot: null,
      pendingSessionUseWorktree: false,
      pendingSessionIsEphemeral: false,
      ...(isEphemeral
        ? {
            activeEphemeralSession: created,
            composerDraftSessionId: created.id
          }
        : {
            sessions: [created, ...s.sessions.filter((item) => item.id !== created.id)],
            composerDraftSessionId: created.id,
            sessionDrafts: writeSessionDraft(s.sessionDrafts, created.id, {
              inlineComments: draftInlineComments,
              pendingAttachments: draftAttachments,
              composerText: draftComposerText,
              replyTarget: draftReplyTarget
            }),
            ...(s.executionMode === "cloud"
              ? { cloudLastActiveSessionId: created.id }
              : {})
          })
    }));

    if (!isEphemeral) {
      syncCurrentBucketMetaToCache(get());
    }

    await get().selectSession(created.id, !isEphemeral);
    if (startEpoch === serverEpoch && get().activeSessionId === created.id && draftPresetId) {
      set({ activePresetId: draftPresetId });
    }
    return get().activeSessionId ?? created.id;
  })();

  const tracker = { epoch: startEpoch, draftSeq: startDraftSeq, promise: run };
  inFlightMaterialize = tracker;
  try {
    return await run;
  } finally {
    if (inFlightMaterialize === tracker) {
      inFlightMaterialize = null;
    }
  }
}

async function ensureActiveSessionId(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState> | ((s: HarnessUiState) => Partial<HarnessUiState>)) => void,
  options?: { title?: string }
): Promise<string | null> {
  return materializeDraftSession(get, set, options);
}

/**
 * 回合结束或异常终止时收口所有未完成的流式助手消息；
 * 在错误终止路径下，将仍处于 running 状态的工具调用同步标记为失败，避免胶囊永久转圈或误显成功。
 *
 * @author ding.shichen
 */
function canAdoptAssistantPlaceholder(msg: UiChatMessage | undefined): boolean {
  if (!msg || msg.role !== "assistant" || msg.isStreaming === false) {
    return false;
  }
  if (msg.optimistic) {
    return true;
  }
  if (msg.id.startsWith("ast_implicit_") || msg.id.startsWith("ast_")) {
    return !msg.text && !msg.reasoning;
  }
  return false;
}

function appendReasoningToSegments(
  segments: UiTimelineSegment[] | undefined,
  delta: string,
  timestamp: string,
  segmentIndex?: number
): UiTimelineSegment[] {
  if (!delta) return segments ?? [];
  const next = [...(segments ?? [])];
  const last = next[next.length - 1];
  if (last && last.kind === "activity") {
    next[next.length - 1] = {
      ...last,
      reasoning: last.reasoning + delta
    };
    return next;
  }
  next.push({
    id: `seg_act_${segmentIndex ?? next.length}`,
    kind: "activity",
    reasoning: delta,
    toolCallIds: [],
    startedAt: timestamp
  });
  return next;
}

function appendToolToSegments(
  segments: UiTimelineSegment[] | undefined,
  toolCallId: string,
  timestamp: string,
  segmentIndex?: number
): UiTimelineSegment[] {
  const next = [...(segments ?? [])];
  if (next.some((seg) => seg.kind === "activity" && seg.toolCallIds.includes(toolCallId))) {
    return next;
  }
  const last = next[next.length - 1];
  if (last && last.kind === "activity") {
    next[next.length - 1] = {
      ...last,
      toolCallIds: [...last.toolCallIds, toolCallId]
    };
    return next;
  }
  next.push({
    id: `seg_act_${segmentIndex ?? next.length}`,
    kind: "activity",
    reasoning: "",
    toolCallIds: [toolCallId],
    startedAt: timestamp
  });
  return next;
}

function appendTextToSegments(
  segments: UiTimelineSegment[] | undefined,
  delta: string,
  timestamp: string,
  segmentIndex?: number
): UiTimelineSegment[] {
  if (!delta) return segments ?? [];
  const next = [...(segments ?? [])];
  const last = next[next.length - 1];
  if (last && last.kind === "text") {
    next[next.length - 1] = {
      ...last,
      text: last.text + delta
    };
    return next;
  }
  if (last && last.kind === "activity" && !last.completedAt) {
    next[next.length - 1] = {
      ...last,
      completedAt: timestamp
    };
  }
  const cleanedInitial = next.length > 0 ? delta.replace(/^\n+/, "") : delta;
  if (!cleanedInitial) {
    return next;
  }
  next.push({
    id: `seg_txt_${segmentIndex ?? next.length}`,
    kind: "text",
    text: cleanedInitial
  });
  return next;
}

function finalizeSegmentsOnComplete(
  segments: UiTimelineSegment[] | undefined,
  content: string,
  reasoning: string | undefined,
  startedAt: string,
  completedAt: string
): UiTimelineSegment[] {
  let next: UiTimelineSegment[] = (segments ?? []).map((seg) =>
    seg.kind === "activity" && !seg.completedAt ? { ...seg, completedAt } : seg
  );

  if (reasoning && reasoning.trim().length > 0) {
    const existingReasoning = next
      .filter((seg): seg is Extract<UiTimelineSegment, { kind: "activity" }> => seg.kind === "activity")
      .map((seg) => seg.reasoning)
      .join("");
    if (!existingReasoning.trim()) {
      const firstActIdx = next.findIndex((seg) => seg.kind === "activity");
      if (firstActIdx >= 0) {
        const target = next[firstActIdx] as Extract<UiTimelineSegment, { kind: "activity" }>;
        next = [...next];
        next[firstActIdx] = { ...target, reasoning };
      } else {
        next = [
          {
            id: "seg_act_0",
            kind: "activity",
            reasoning,
            toolCallIds: [],
            startedAt,
            completedAt
          },
          ...next
        ];
      }
    }
  }

  if (content && content.trim().length > 0) {
    const textIndices: number[] = [];
    next.forEach((seg, idx) => {
      if (seg.kind === "text") textIndices.push(idx);
    });
    if (textIndices.length === 0) {
      next = [
        ...next,
        {
          id: `seg_txt_${next.length}`,
          kind: "text",
          text: content
        }
      ];
    } else if (textIndices.length === 1) {
      const idx = textIndices[0]!;
      const target = next[idx] as Extract<UiTimelineSegment, { kind: "text" }>;
      if (target.text !== content) {
        next = [...next];
        next[idx] = { ...target, text: content };
      }
    }
  }

  return next;
}

function settleMessagesOnTerminate(
  msgs: UiChatMessage[],
  markRunningToolsAsError: boolean,
  settledAt = new Date().toISOString()
): UiChatMessage[] {
  let changed = false;
  const next = msgs.map((m) => {
    const hasStreaming = Boolean(m.isStreaming || m.optimistic);
    const hasRunningTool = m.toolCalls.some((tc) => tc.status === "running");
    const hasOpenActivity = Boolean(
      m.segments?.some((seg) => seg.kind === "activity" && !seg.completedAt)
    );
    if (!hasStreaming && !hasRunningTool && !hasOpenActivity) return m;
    changed = true;
    return {
      ...m,
      isStreaming: false,
      optimistic: false,
      ...(m.segments
        ? {
            segments: m.segments.map((seg) =>
              seg.kind === "activity" && !seg.completedAt
                ? { ...seg, completedAt: settledAt }
                : seg
            )
          }
        : {}),
      toolCalls: hasRunningTool
        ? m.toolCalls.map((tc) =>
            tc.status === "running"
              ? {
                  ...tc,
                  status: "complete" as const,
                  ...(markRunningToolsAsError ? { isError: true } : {})
                }
              : tc
          )
        : m.toolCalls
    };
  });
  return changed ? next : msgs;
}

/**
 * 在当前用户回合边界内（从末尾逆序至最近一条 `user` 消息为止）按 `toolCallId`
 * 查找已存在的工具调用位置，用于实时流与回放双路径的同回合去重。
 *
 * @author ding.shichen
 */
function findToolCallInCurrentTurn(
  messages: readonly UiChatMessage[],
  toolCallId: string
): { msgIdx: number; tcIdx: number } | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role === "user") break;
    const tcIdx = m.toolCalls.findIndex((t) => t.toolCallId === toolCallId);
    if (tcIdx >= 0) {
      return { msgIdx: i, tcIdx };
    }
  }
  return null;
}

/**
 * 在当前回合更新所有匹配 `toolCallId` 的工具记录（优先限定当前回合；若无命中再回退全历史），
 * 确保即使历史事件日志中存在跨气泡重复的 `tool.started`，也能同步全部收口为完成态。
 *
 * @author ding.shichen
 */
function completeMatchingToolCallsInMessages(
  messages: UiChatMessage[],
  ev: {
    toolCallId: string;
    args?: Record<string, unknown>;
    result: string;
    durationMs: number;
    isError: boolean;
  }
): { messages: UiChatMessage[]; matched: boolean } {
  const next = [...messages];
  let matched = false;
  const applyPass = (stopAtUser: boolean) => {
    for (let i = next.length - 1; i >= 0; i -= 1) {
      const m = next[i]!;
      if (stopAtUser && m.role === "user") break;
      if (!m.toolCalls.some((t) => t.toolCallId === ev.toolCallId)) continue;
      matched = true;
      next[i] = {
        ...m,
        toolCalls: m.toolCalls.map((tc) =>
          tc.toolCallId === ev.toolCallId
            ? {
                ...tc,
                ...(ev.args ? { args: { ...tc.args, ...ev.args } } : {}),
                result: ev.result,
                durationMs: ev.durationMs,
                isError: ev.isError,
                status: "complete" as const
              }
            : tc
        )
      };
    }
  };
  applyPass(true);
  if (!matched) {
    applyPass(false);
  }
  return { messages: matched ? next : messages, matched };
}

/**
 * 当回合中的 `message.completed` 到达后，收口同回合内先前因历史碎片气泡遗留的 `isStreaming`
 * 与未闭合活动段（跳过仍持有 `running` 工具或其他 Bot 独立消息，避免误伤并发回复）。
 *
 * @author ding.shichen
 */
function settlePreviousTurnAssistantMessages(
  messages: UiChatMessage[],
  completedMessageId: string,
  settledAt: string,
  options?: { runId?: string; isImSession?: boolean }
): UiChatMessage[] {
  let changed = false;
  const next = [...messages];
  for (let i = next.length - 1; i >= 0; i -= 1) {
    const m = next[i]!;
    if (m.role === "user") break;
    if (m.role !== "assistant" || m.id === completedMessageId) continue;
    if (m.toolCalls.some((tc) => tc.status === "running")) continue;
    if (options?.isImSession && (m.ticketId || (options.runId && m.runId && m.runId !== options.runId))) {
      continue;
    }
    if (!options?.isImSession && m.ticketId && options?.runId && m.runId !== options.runId) {
      continue;
    }
    const hasStreaming = Boolean(m.isStreaming || m.optimistic);
    const hasOpenActivity = Boolean(
      m.segments?.some((seg) => seg.kind === "activity" && !seg.completedAt)
    );
    if (!hasStreaming && !hasOpenActivity) continue;
    changed = true;
    next[i] = {
      ...m,
      isStreaming: false,
      optimistic: false,
      ...(m.segments
        ? {
            segments: m.segments.map((seg) =>
              seg.kind === "activity" && !seg.completedAt
                ? { ...seg, completedAt: settledAt }
                : seg
            )
          }
        : {})
    };
  }
  return changed ? next : messages;
}

/**
 * 根据 session.status === "error" 事件与既有错误状态合成最终会话错误对象；
 * 已有 error 事件明细时保留其错误码，仅在消息为空时用 reason 补全。
 *
 * @author ding.shichen
 */
function resolveSessionStatusError(
  current: SessionErrorState | null,
  reason: string | undefined,
  timestamp: string
): SessionErrorState {
  const trimmedReason = reason?.trim();
  if (!current) {
    return {
      code: "SESSION_ERROR",
      message: trimmedReason || "会话执行失败。",
      recoverable: true,
      timestamp
    };
  }
  if (!current.message && trimmedReason) {
    return { ...current, message: trimmedReason };
  }
  return current;
}

/**
 * 判断会话状态是否处于等待用户交互的中断挂起态（澄清 / 审批 / 人工接管）。
 * @author ding.shichen
 */
export function isAwaitingInterruptStatus(status: SessionStatus): boolean {
  return (
    status === "awaiting_clarification" ||
    status === "awaiting_approval" ||
    status === "awaiting_takeover"
  );
}

function resolveEffectiveClientEvents(
  events: readonly HarnessEventEnvelope[]
): HarnessEventEnvelope[] {
  let effective: HarnessEventEnvelope[] = [];
  for (const env of events) {
    if (env.event.type === "session.rewound") {
      const toSeq = env.event.toSeq;
      effective = effective.filter((item) => item.seq <= toSeq);
      continue;
    }
    effective.push(env);
  }
  return effective;
}

function reconstructAuxStateFromEvents(events: readonly HarnessEventEnvelope[]): {
  todos: TodoItem[];
  diffs: FileDiffRecord[];
  artifacts: ArtifactRecord[];
  contextSnapshot: ContextSnapshot | null;
} {
  const effective = resolveEffectiveClientEvents(events);
  let todos: TodoItem[] = [];
  const diffs: FileDiffRecord[] = [];
  const artifacts: ArtifactRecord[] = [];
  let contextSnapshot: ContextSnapshot | null = null;

  for (const env of effective) {
    switch (env.event.type) {
      case "todo.updated":
        todos = env.event.items;
        break;
      case "diff.recorded":
        diffs.push(env.event.diff);
        break;
      case "artifact.emitted":
        artifacts.push(env.event.artifact);
        break;
      case "context.snapshot":
        contextSnapshot = env.event.snapshot;
        break;
    }
  }

  return { todos, diffs, artifacts: filterFinalArtifacts(artifacts), contextSnapshot };
}

function findTargetAssistantMessageIndex(
  messages: readonly UiChatMessage[],
  options?: { ticketId?: string; messageId?: string }
): number {
  if (options?.messageId) {
    const byId = messages.findIndex((m) => m.id === options.messageId);
    if (byId >= 0) return byId;
  }
  if (options?.ticketId) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (m.role === "assistant" && m.ticketId === options.ticketId) return i;
    }
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.role === "assistant") return i;
  }
  return -1;
}

function removeArtifactDeliverableFromMessageList(
  messages: readonly UiChatMessage[],
  deliverableKey: string
): UiChatMessage[] {
  let changed = false;
  const next = messages.map((m) => {
    if (m.role !== "assistant" || m.artifacts.length === 0) return m;
    const filtered = m.artifacts.filter(
      (a) => resolveArtifactDeliverableKey(a) !== deliverableKey
    );
    if (filtered.length === m.artifacts.length) return m;
    changed = true;
    return { ...m, artifacts: filtered };
  });
  return changed ? next : [...messages];
}

function removeFileDeliverableFromMessageList(
  messages: readonly UiChatMessage[],
  deliverableKey: string
): UiChatMessage[] {
  let changed = false;
  const next = messages.map((m) => {
    const prev = m.producedFiles;
    if (m.role !== "assistant" || !prev || prev.length === 0) return m;
    const filtered = prev.filter((f) => resolveFileDeliverableKey(f) !== deliverableKey);
    if (filtered.length === prev.length) return m;
    changed = true;
    return { ...m, producedFiles: filtered };
  });
  return changed ? next : [...messages];
}

function findLatestUserIdInMessages(messages: readonly UiChatMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.role === "user") {
      return messages[i]!.id;
    }
  }
  return undefined;
}

function attachCheckpointToMessages(
  messages: UiChatMessage[],
  checkpoint: TurnCheckpoint
): UiChatMessage[] {
  let targetIdx = checkpoint.assistantMessageId
    ? messages.findIndex((m) => m.id === checkpoint.assistantMessageId)
    : -1;
  if (targetIdx < 0 && checkpoint.userMessageId) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]!.role === "assistant" && messages[i]!.turnUserMessageId === checkpoint.userMessageId) {
        targetIdx = i;
        break;
      }
    }
  }
  if (targetIdx < 0) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]!.role === "assistant") {
        targetIdx = i;
        break;
      }
    }
  }
  if (targetIdx < 0) return messages;
  const next = [...messages];
  next[targetIdx] = { ...next[targetIdx]!, checkpointId: checkpoint.checkpointId };
  return next;
}

function buildMessagesFromEvents(
  events: HarnessEventEnvelope[],
  fallbackStatus?: SessionStatus
): {
  messages: UiChatMessage[];
  checkpoints: TurnCheckpoint[];
  compactions: UiCompactionRecord[];
  pendingInterrupt: PendingInterruptState | null;
  sessionTickets: BotTicketCard[];
  pendingBotAttentions: BotTicketAttention[];
  botRouterStates: UiBotRouterActivity[];
  sessionError: SessionErrorState | null;
  mcpWarnings: McpRuntimeWarningItem[];
  sessionUsage: SessionUsageSummary;
  latestControl: SessionControlState | null;
  lastSeq: number;
} {
  let rawLastSeq = 0;
  for (const env of events) {
    rawLastSeq = Math.max(rawLastSeq, env.seq);
  }
  const effectiveEvents = resolveEffectiveClientEvents(events);
  let messages: UiChatMessage[] = [];
  const checkpoints: TurnCheckpoint[] = [];
  const compactions: UiCompactionRecord[] = [];
  let pendingInterrupt: PendingInterruptState | null = null;
  let saSlice: SuperagentEventSlice = {
    tickets: [],
    pendingAttentions: [],
    routerStates: []
  };
  let sessionError: SessionErrorState | null = null;
  let mcpWarnings: McpRuntimeWarningItem[] = [];
  let sessionUsage = createEmptySessionUsage();
  let latestControl: SessionControlState | null = null;
  let lastSeq = rawLastSeq;

  const ensureAssistantMsg = (
    messageId: string,
    ts: string,
    seq: number,
    runId?: string,
    ticketId?: string
  ): UiChatMessage => {
    let found = messages.find((m) => m.id === messageId);
    if (found) {
      if (runId && !found.runId) found.runId = runId;
      return found;
    }
    if (ticketId) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const candidate = messages[i]!;
        if (
          candidate.role === "assistant" &&
          candidate.ticketId === ticketId &&
          canAdoptAssistantPlaceholder(candidate)
        ) {
          candidate.id = messageId;
          candidate.optimistic = false;
          if (runId && !candidate.runId) candidate.runId = runId;
          return candidate;
        }
      }
    }
    const last = messages[messages.length - 1];
    if (canAdoptAssistantPlaceholder(last)) {
      last!.id = messageId;
      last!.optimistic = false;
      if (runId && !last!.runId) last!.runId = runId;
      return last!;
    }
    found = {
      id: messageId,
      role: "assistant",
      text: "",
      toolCalls: [],
      diffs: [],
      artifacts: [],
      segments: [],
      createdAt: ts,
      isStreaming: true,
      seq,
      turnUserMessageId: findLatestUserIdInMessages(messages),
      ...(ticketId ? { ticketId } : {}),
      ...(runId ? { runId } : {})
    };
    messages.push(found);
    return found;
  };

  const ensureAssistantForProduced = (
    ts: string,
    seq: number,
    runId?: string,
    ticketId?: string
  ): UiChatMessage => {
    if (ticketId) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const candidate = messages[i]!;
        if (candidate.role === "assistant" && candidate.ticketId === ticketId) {
          if (runId && !candidate.runId) candidate.runId = runId;
          return candidate;
        }
      }
      const placeholder: UiChatMessage = {
        id: `ast_implicit_${ts}_${seq}`,
        role: "assistant",
        text: "",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        producedFiles: [],
        segments: [],
        createdAt: ts,
        isStreaming: true,
        seq,
        turnUserMessageId: findLatestUserIdInMessages(messages),
        ticketId,
        ...(runId ? { runId } : {})
      };
      messages.push(placeholder);
      return placeholder;
    }
    return ensureLatestAssistant(ts, seq, undefined, runId);
  };

  const ensureLatestAssistant = (
    ts: string,
    seq: number,
    preferredId?: string,
    runId?: string
  ): UiChatMessage => {
    if (preferredId) {
      return ensureAssistantMsg(preferredId, ts, seq, runId);
    }
    const last = messages[messages.length - 1];
    if (last && last.role === "assistant") {
      if (runId && !last.runId) last.runId = runId;
      return last;
    }
    const msg: UiChatMessage = {
      id: `ast_implicit_${ts}_${seq}`,
      role: "assistant",
      text: "",
      toolCalls: [],
      diffs: [],
      artifacts: [],
      segments: [],
      createdAt: ts,
      isStreaming: true,
      seq,
      turnUserMessageId: findLatestUserIdInMessages(messages),
      ...(runId ? { runId } : {})
    };
    messages.push(msg);
    return msg;
  };

  for (const env of effectiveEvents) {
    lastSeq = Math.max(lastSeq, env.seq);
    const ev = env.event;

    switch (ev.type) {
      case "message.user":
        sessionError = null;
        mcpWarnings = [];
        messages.push({
          id: ev.messageId,
          role: "user",
          text: ev.content,
          ...(ev.sender ? { sender: ev.sender } : {}),
          ...(ev.threadRootId ? { threadRootId: ev.threadRootId } : {}),
          ...(ev.replyToMessageId ? { replyToMessageId: ev.replyToMessageId } : {}),
          ...(ev.replyMode ? { replyMode: ev.replyMode } : {}),
          ...(ev.replyPreview ? { replyPreview: ev.replyPreview } : {}),
          attachments: ev.attachments,
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: env.timestamp,
          seq: env.seq,
          turnUserMessageId: ev.messageId
        });
        break;
      case "reasoning.delta": {
        const msg = ensureAssistantMsg(ev.messageId, env.timestamp, env.seq, env.runId);
        msg.reasoning = (msg.reasoning ?? "") + ev.delta;
        msg.segments = appendReasoningToSegments(
          msg.segments,
          ev.delta,
          env.timestamp,
          ev.segmentIndex
        );
        break;
      }
      case "token.delta": {
        const msg = ensureAssistantMsg(ev.messageId, env.timestamp, env.seq, env.runId);
        msg.text += ev.delta;
        msg.segments = appendTextToSegments(
          msg.segments,
          ev.delta,
          env.timestamp,
          ev.segmentIndex
        );
        break;
      }
      case "message.completed": {
        const msg = ensureAssistantMsg(
          ev.messageId,
          env.timestamp,
          env.seq,
          env.runId,
          ev.ticketId
        );
        msg.text = ev.content;
        if (ev.sender) msg.sender = ev.sender;
        if (ev.attachments) msg.attachments = ev.attachments;
        if (ev.reasoning) msg.reasoning = ev.reasoning;
        if (ev.threadRootId) msg.threadRootId = ev.threadRootId;
        if (ev.replyToMessageId) msg.replyToMessageId = ev.replyToMessageId;
        if (ev.ticketId) msg.ticketId = ev.ticketId;
        msg.segments = finalizeSegmentsOnComplete(
          msg.segments,
          ev.content,
          ev.reasoning ?? msg.reasoning,
          msg.createdAt,
          env.timestamp
        );
        if (ev.usage) {
          msg.usage = mergeMessageUsage(msg.usage, ev.usage);
          sessionUsage = mergeUsageIntoSessionSummary(sessionUsage, ev.usage, 1);
        }
        msg.isStreaming = false;
        msg.optimistic = false;
        messages = settlePreviousTurnAssistantMessages(messages, msg.id, env.timestamp, {
          runId: env.runId,
          isImSession: Boolean(ev.sender?.kind === "bot" || ev.ticketId)
        });
        saSlice = reduceSuperagentEvent(saSlice, env);
        break;
      }
      case "checkpoint.recorded": {
        const cp: TurnCheckpoint = {
          checkpointId: ev.checkpointId,
          parentCheckpointId: ev.parentCheckpointId,
          userMessageId: ev.userMessageId,
          assistantMessageId: ev.assistantMessageId,
          seq: env.seq,
          messageCount: ev.messageCount,
          timestamp: env.timestamp
        };
        checkpoints.push(cp);
        messages = attachCheckpointToMessages(messages, cp);
        break;
      }
      case "usage.recorded": {
        sessionUsage = mergeUsageIntoSessionSummary(sessionUsage, ev.usage, 1);
        if (ev.messageId) {
          const msg = messages.find((m) => m.id === ev.messageId);
          if (msg) {
            msg.usage = mergeMessageUsage(msg.usage, ev.usage);
          }
        }
        break;
      }
      case "tool.started": {
        const turnMatch = findToolCallInCurrentTurn(messages, ev.toolCallId);
        if (turnMatch) {
          const targetMsg = messages[turnMatch.msgIdx]!;
          const existingTc = targetMsg.toolCalls[turnMatch.tcIdx]!;
          existingTc.args = { ...existingTc.args, ...ev.args };
          targetMsg.segments = appendToolToSegments(
            targetMsg.segments,
            ev.toolCallId,
            env.timestamp,
            ev.segmentIndex
          );
          break;
        }
        const msg = ensureLatestAssistant(env.timestamp, env.seq, ev.messageId, env.runId);
        msg.toolCalls.push({
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          args: ev.args,
          category: ev.category,
          status: "running",
          ...(ev.parentToolCallId ? { parentToolCallId: ev.parentToolCallId } : {})
        });
        msg.segments = appendToolToSegments(
          msg.segments,
          ev.toolCallId,
          env.timestamp,
          ev.segmentIndex
        );
        break;
      }
      case "tool.updated": {
        let matched = false;
        for (let i = messages.length - 1; i >= 0; i--) {
          const tc = messages[i]!.toolCalls.find((t) => t.toolCallId === ev.toolCallId);
          if (tc) {
            if (ev.toolName) tc.toolName = ev.toolName;
            tc.args = { ...tc.args, ...ev.args };
            matched = true;
            break;
          }
        }
        if (!matched) {
          const msg = ensureLatestAssistant(env.timestamp, env.seq, ev.messageId);
          msg.toolCalls.push({
            toolCallId: ev.toolCallId,
            toolName: ev.toolName ?? "tool",
            args: ev.args,
            category: "system",
            status: "running",
            ...(ev.parentToolCallId ? { parentToolCallId: ev.parentToolCallId } : {})
          });
          msg.segments = appendToolToSegments(
            msg.segments,
            ev.toolCallId,
            env.timestamp,
            ev.segmentIndex
          );
        }
        break;
      }
      case "tool.completed": {
        const completed = completeMatchingToolCallsInMessages(messages, ev);
        messages = completed.messages;
        if (!completed.matched) {
          const msg = ensureLatestAssistant(env.timestamp, env.seq, ev.messageId, env.runId);
          msg.toolCalls.push({
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            args: ev.args ?? {},
            category: "system",
            result: ev.result,
            durationMs: ev.durationMs,
            isError: ev.isError,
            status: "complete",
            ...(ev.parentToolCallId ? { parentToolCallId: ev.parentToolCallId } : {})
          });
          msg.segments = appendToolToSegments(msg.segments, ev.toolCallId, env.timestamp);
        }
        break;
      }
      case "diff.recorded": {
        const msg = ensureLatestAssistant(env.timestamp, env.seq);
        msg.diffs.push(ev.diff);
        break;
      }
      case "artifact.emitted": {
        const key = resolveArtifactDeliverableKey(ev.artifact);
        if (!isFinalArtifact(ev.artifact)) {
          for (const m of messages) {
            if (m.role !== "assistant" || m.artifacts.length === 0) continue;
            const filtered = m.artifacts.filter((a) => resolveArtifactDeliverableKey(a) !== key);
            if (filtered.length !== m.artifacts.length) {
              m.artifacts = filtered;
            }
          }
          break;
        }
        const targetIdx = ev.ticketId
          ? findTargetAssistantMessageIndex(messages, { ticketId: ev.ticketId })
          : -1;
        const msg =
          targetIdx >= 0
            ? messages[targetIdx]!
            : ev.ticketId
              ? ensureAssistantForProduced(env.timestamp, env.seq, env.runId, ev.ticketId)
              : ensureLatestAssistant(env.timestamp, env.seq, undefined, env.runId);
        msg.artifacts = collapseLatestFinalArtifacts([...msg.artifacts, ev.artifact]);
        break;
      }
      case "bot.file.produced":
      case "file.produced": {
        const normPath = normalizeLibraryFilePath(ev.file.path);
        if (!normPath || isExcludedLibraryFilePath(normPath)) break;
        const nextFile: SessionLibraryFileRecord = {
          ...ev.file,
          path: normPath,
          source: ev.file.source ?? "bot_produced"
        };
        const fileKey = resolveFileDeliverableKey(nextFile);
        if (!isFinalProducedFile(nextFile)) {
          for (const m of messages) {
            const prevFiles = m.producedFiles;
            if (m.role !== "assistant" || !prevFiles || prevFiles.length === 0) continue;
            const filtered = prevFiles.filter((f) => resolveFileDeliverableKey(f) !== fileKey);
            if (filtered.length !== prevFiles.length) {
              m.producedFiles = filtered;
            }
          }
          break;
        }
        const msg =
          ev.type === "bot.file.produced"
            ? ensureAssistantForProduced(
                env.timestamp,
                env.seq,
                env.runId,
                ev.ticketId ?? ev.file.ticketId
              )
            : ensureLatestAssistant(env.timestamp, env.seq, ev.messageId, env.runId);
        msg.producedFiles = collapseLatestFinalFiles([...(msg.producedFiles ?? []), nextFile]);
        break;
      }
      case "context.compacted": {
        compactions.push({
          id: `${env.sessionId}:${env.seq}`,
          trigger: ev.trigger,
          beforeTokens: ev.beforeTokens,
          afterTokens: ev.afterTokens,
          summarizedCount: ev.summarizedCount,
          focus: ev.focus,
          timestamp: env.timestamp
        });
        break;
      }
      case "clarification.requested":
        pendingInterrupt = {
          kind: "clarification",
          interruptId: ev.interruptId,
          title: ev.title,
          description: ev.description,
          questions: ev.questions
        };
        break;
      case "approval.requested":
        pendingInterrupt = {
          kind: "approval",
          interruptId: ev.interruptId,
          toolName: ev.toolName,
          args: ev.args,
          description: ev.description,
          approvalKind: ev.kind ?? "tool",
          ...(ev.riskReason ? { riskReason: ev.riskReason } : {}),
          ...(ev.riskSource ? { riskSource: ev.riskSource } : {}),
          ...(ev.planTitle ? { planTitle: ev.planTitle } : {}),
          ...(ev.planFilePath ? { planFilePath: ev.planFilePath } : {}),
          ...(ev.planContent ? { planContent: ev.planContent } : {}),
          ...(ev.canAllowForSession !== undefined
            ? { canAllowForSession: ev.canAllowForSession }
            : {}),
          ...(ev.suggestSwitchMode ? { suggestSwitchMode: ev.suggestSwitchMode } : {}),
          ...(ev.availableTargetModes ? { availableTargetModes: ev.availableTargetModes } : {})
        };
        break;
      case "takeover.requested":
        pendingInterrupt = {
          kind: "takeover",
          interruptId: ev.interruptId,
          reason: ev.reason,
          target: ev.target,
          url: ev.url,
          vncUrl: ev.vncUrl,
          message: ev.message,
          screenshotBase64: ev.screenshotBase64
        };
        break;
      case "takeover.resolved":
        pendingInterrupt = null;
        break;
      case "control.transferred":
        latestControl = {
          controllerClientId: ev.controllerClientId,
          ...(ev.controllerDeviceLabel ? { controllerDeviceLabel: ev.controllerDeviceLabel } : {}),
          controlledAt: env.timestamp,
          controlEpoch: ev.controlEpoch,
          allowRemoteControl: ev.allowRemoteControl ?? true
        };
        break;
      case "mcp.warning":
        mcpWarnings = ev.failures.map((f) => ({
          ...f,
          timestamp: env.timestamp
        }));
        break;
      case "bot.ticket.updated":
      case "bot.attention.requested":
      case "bot.attention.resolved":
      case "bot.router.state":
        saSlice = reduceSuperagentEvent(saSlice, env);
        break;
      case "bot.notice":
        messages.push({
          id: `ntc_${ev.noticeId}_${env.seq}`,
          role: "assistant",
          text: ev.content,
          isNotice: true,
          ...(ev.botName
            ? { sender: { kind: "bot", id: ev.botId || "bot", name: ev.botName } }
            : {}),
          toolCalls: [],
          diffs: [],
          artifacts: [],
          segments: [{ id: `ntc_seg_${env.seq}`, kind: "text", text: ev.content }],
          createdAt: env.timestamp,
          isStreaming: false,
          seq: env.seq
        });
        saSlice = reduceSuperagentEvent(saSlice, env);
        break;
      case "error":
        messages = settleMessagesOnTerminate(messages, true);
        sessionError = {
          code: ev.code || "ENGINE_EXECUTION_ERROR",
          message: ev.message,
          recoverable: ev.recoverable ?? true,
          timestamp: env.timestamp
        };
        break;
      case "session.status":
        if (ev.status === "idle") {
          pendingInterrupt = null;
          sessionError = null;
          messages = settleMessagesOnTerminate(messages, false);
        } else if (ev.status === "running") {
          pendingInterrupt = null;
          sessionError = null;
        } else if (ev.status === "paused") {
          pendingInterrupt = null;
          messages = settleMessagesOnTerminate(messages, false);
        } else if (ev.status === "error") {
          pendingInterrupt = null;
          messages = settleMessagesOnTerminate(messages, true);
          sessionError = resolveSessionStatusError(sessionError, ev.reason, env.timestamp);
        }
        break;
    }
  }

  if (fallbackStatus === "error") {
    pendingInterrupt = null;
    messages = settleMessagesOnTerminate(messages, true);
    if (!sessionError) {
      sessionError = {
        code: "SESSION_ERROR",
        message: "上一轮执行以错误结束。",
        recoverable: true
      };
    }
  } else if (fallbackStatus === "idle" || fallbackStatus === "paused") {
    pendingInterrupt = null;
    messages = settleMessagesOnTerminate(messages, false);
  }

  return {
    messages,
    checkpoints,
    compactions,
    pendingInterrupt,
    sessionTickets: saSlice.tickets,
    pendingBotAttentions: saSlice.pendingAttentions,
    botRouterStates: saSlice.routerStates,
    sessionError,
    mcpWarnings,
    sessionUsage,
    latestControl,
    lastSeq
  };
}

function pickNextActiveModelId(
  settings: HarnessSettings,
  preferredId?: string
): string {
  const enabled = getEnabledModels(settings);
  if (preferredId && enabled.some((m) => m.id === preferredId)) {
    return preferredId;
  }
  if (settings.activeModelId && enabled.some((m) => m.id === settings.activeModelId)) {
    return settings.activeModelId;
  }
  return enabled[0]?.id ?? "";
}

/**
 * 同步判断当前 Desktop Local Daemon 会话是否需要向中控续期短时 llmToken。
 * 仅当处于 local-daemon 认证模式且目标模型属于组织托管模型并临近过期时返回 true。
 */
function needsLocalDaemonRuntimeContextRefresh(
  state: HarnessUiState,
  targetModelId?: string
): boolean {
  if (state.executionMode !== "local-daemon" || state.authStatus !== "authenticated") {
    return false;
  }
  const activeSession = state.sessions.find((s) => s.id === state.activeSessionId);
  const resolvedModelId = targetModelId || activeSession?.modelId || state.settings?.activeModelId;
  const targetModel = resolvedModelId
    ? (state.settings?.models ?? []).find((m) => m.id === resolvedModelId)
    : undefined;
  if (!targetModel || !targetModel.managed || targetModel.provider === "mock") {
    return false;
  }
  const expiresMs = state.managedTokenExpiresAt ? Date.parse(state.managedTokenExpiresAt) : NaN;
  return !Number.isFinite(expiresMs) || expiresMs - Date.now() < 120_000;
}

/**
 * 统一提交澄清、审批与人工接管中断结果：提交期间保留卡片并防重，
 * 成功后再按会话与中断 ID 精准清理；失败时保留卡片并记录错误以便重试。
 */
async function submitInterruptAction<K extends PendingInterruptState["kind"]>(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState>) => void,
  expectedKind: K,
  callRpc: (client: HarnessRpcClient, sessionId: string, interruptId: string) => Promise<unknown>
): Promise<void> {
  const { client, activeSessionId, pendingInterrupt, interruptSubmitting } = get();
  if (!activeSessionId || pendingInterrupt?.kind !== expectedKind || interruptSubmitting) {
    return;
  }
  const targetSessionId = activeSessionId;
  const interruptId = pendingInterrupt.interruptId;
  set({ interruptSubmitting: true, interruptError: null });
  try {
    if (needsLocalDaemonRuntimeContextRefresh(get())) {
      await get().syncLocalDaemonRuntimeContext();
    }
    await callRpc(client, targetSessionId, interruptId);
    const current = get();
    if (
      current.activeSessionId === targetSessionId &&
      current.pendingInterrupt?.interruptId === interruptId
    ) {
      const shouldAutoCloseBrowser =
        expectedKind === "takeover" && current.browserAutoOpenedForTakeover;
      set({
        pendingInterrupt: null,
        interruptSubmitting: false,
        interruptError: null,
        ...(expectedKind === "takeover"
          ? {
              takeoverVncBaseUrl: null,
              takeoverVncConnecting: false,
              takeoverVncDisconnected: false,
              takeoverVncError: null,
              ...(isControlCenterVncUrl(current.desktopVncUrl)
                ? { desktopVncUrl: null, desktopVncConnecting: false, desktopVncError: null }
                : {})
            }
          : {}),
        ...(expectedKind === "takeover" && current.activeSessionStatus === "awaiting_takeover"
          ? { activeSessionStatus: "running" as SessionStatus }
          : {}),
        ...(shouldAutoCloseBrowser
          ? {
              openPanels: current.openPanels.filter((p) => p !== "browser"),
              browserAutoOpenedForTakeover: false
            }
          : {})
      });
    } else if (current.activeSessionId === targetSessionId) {
      set({ interruptSubmitting: false });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const current = get();
    if (
      current.activeSessionId === targetSessionId &&
      current.pendingInterrupt?.interruptId === interruptId
    ) {
      set({
        interruptSubmitting: false,
        interruptError: message
      });
    } else if (current.activeSessionId === targetSessionId) {
      set({ interruptSubmitting: false });
    }
    throw err;
  }
}

/**
 * 同步刷新当前活跃会话或未建会话欢迎态的右侧白盒上下文快照。
 * @author ding.shichen
 */
async function refreshBaselineContext(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState>) => void
): Promise<void> {
  const {
    client,
    activeSessionId,
    settings,
    pendingSessionWorkspaceRoot,
    pendingSessionGroupId,
    environment
  } = get();
  if (!client || typeof client.call !== "function") {
    return;
  }
  try {
    if (activeSessionId) {
      const detail = await client.call("session.get", { sessionId: activeSessionId });
      if (detail?.context && get().activeSessionId === activeSessionId) {
        set({ contextSnapshot: detail.context });
      }
      return;
    }
    const snapshot = await client.call("workspace.contextPreview", {
      modelId: settings?.activeModelId || undefined,
      workspaceRoot: pendingSessionWorkspaceRoot ?? environment?.activeRoot ?? undefined,
      groupId: pendingSessionGroupId ?? undefined
    });
    if (
      snapshot &&
      Array.isArray(snapshot.categories) &&
      get().activeSessionId === null
    ) {
      set({ contextSnapshot: snapshot });
    }
  } catch {
    // 忽略离线或测试 mock 环境下的上下文快照刷新异常
  }
}

const storedPrefs = readStoredUiPrefs();
const initialUiPrefs = parseInitialUiPrefs(storedPrefs);
// 模块加载即同步应用主题与正文字号，避免首屏闪烁
applyThemeToDocument(initialUiPrefs.theme);
applyFontScaleToDocument(initialUiPrefs.fontSizePreset);

const notifiedInterruptForRun = new Map<string, string>();
let lastSleepBridge: IPlatformBridge | null = null;
let lastSleepActive = false;

/**
 * 根据 Desktop 宿主能力、用户开关及当前运行状态同步防休眠锁，确保仅在任务运行期间激活并在结束或中止后及时释放。
 * @author ding.shichen
 */
function syncDesktopPreventSleep(
  state: HarnessUiState,
  set: (partial: Partial<HarnessUiState>) => void
): void {
  const bridge = state.platformBridge;
  const canPreventSleep = Boolean(
    bridge?.isDesktop && typeof bridge.setPreventSleep === "function"
  );
  const hasRunningTask =
    state.activeSessionStatus === "running" ||
    (state.executionMode === "local-daemon" &&
      state.sessions.some((item) => item.status === "running"));
  const shouldBeActive = canPreventSleep && state.preventSleepEnabled && hasRunningTask;

  if (lastSleepBridge && lastSleepBridge !== bridge && lastSleepActive) {
    const prevBridge = lastSleepBridge;
    lastSleepActive = false;
    void prevBridge.setPreventSleep?.(false).catch(() => {});
  }
  lastSleepBridge = bridge;

  if (shouldBeActive !== lastSleepActive) {
    lastSleepActive = shouldBeActive;
    if (bridge?.setPreventSleep) {
      void bridge
        .setPreventSleep(
          shouldBeActive,
          shouldBeActive ? "Tracking Harness agent task running" : undefined
        )
        .catch(() => {});
    }
  }
  if (state.preventSleepActive !== shouldBeActive) {
    set({ preventSleepActive: shouldBeActive });
  }
}

async function resolveTakeoverVncUrlIfNeeded(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState> | ((s: HarnessUiState) => Partial<HarnessUiState>)) => void,
  interrupt: PendingInterruptState | null
): Promise<string | null> {
  if (!interrupt || interrupt.kind !== "takeover") return null;
  const { authStatus, currentUser, activeWorkspaceId, activeSessionId, controlCenterClient, controlCenterUrl, client, executionMode } = get();
  const targetSessionId = activeSessionId?.trim() || null;
  const vncTargetId = targetSessionId || activeWorkspaceId || null;
  const isCloudAuthed = Boolean(
    (authStatus === "authenticated" || currentUser) &&
      vncTargetId &&
      controlCenterClient.getAccessToken()
  );

  const rawVncUrl = interrupt.vncUrl?.trim() || "";
  const isManagedPath = isControlCenterVncUrl(rawVncUrl);
  const shouldUseManagedProxy =
    isManagedPath ||
    (executionMode === "cloud" &&
      Boolean(vncTargetId) &&
      (Boolean(rawVncUrl) || Boolean(get().takeoverVncBaseUrl)));

  if (!shouldUseManagedProxy) {
    return rawVncUrl || null;
  }

  const baseVncUrl = isManagedPath
    ? stripVncTicketParam(rawVncUrl)
    : vncTargetId
      ? (get().takeoverVncBaseUrl ||
          buildControlCenterVncBaseUrl(controlCenterUrl, client.getBaseUrl(), vncTargetId))
      : stripVncTicketParam(get().takeoverVncBaseUrl);

  if (baseVncUrl) {
    set({ takeoverVncBaseUrl: baseVncUrl });
  }

  if (rawVncUrl && hasVncTicketParam(rawVncUrl)) {
    return rawVncUrl;
  }

  if (!isCloudAuthed || !vncTargetId || !baseVncUrl) {
    // 禁止将无票据中控 /vnc/<id> 或裸内网地址留给前端直接连
    set((s) => {
      if (
        s.pendingInterrupt?.kind === "takeover" &&
        s.pendingInterrupt.interruptId === interrupt.interruptId
      ) {
        return {
          pendingInterrupt: { ...s.pendingInterrupt, vncUrl: undefined },
          takeoverVncConnecting: false
        };
      }
      return { takeoverVncConnecting: false };
    });
    return null;
  }

  set({ takeoverVncConnecting: true, takeoverVncDisconnected: false, takeoverVncError: null });
  try {
    const { ticket } = await controlCenterClient.createWsTicket(
      "vnc",
      targetSessionId ? undefined : activeWorkspaceId,
      targetSessionId ?? undefined
    );
    const sep = baseVncUrl.includes("?") ? "&" : "?";
    const authedUrl = `${baseVncUrl}${sep}ticket=${encodeURIComponent(ticket)}`;
    set((s) => {
      if (
        s.pendingInterrupt?.kind === "takeover" &&
        s.pendingInterrupt.interruptId === interrupt.interruptId
      ) {
        return {
          pendingInterrupt: { ...s.pendingInterrupt, vncUrl: authedUrl },
          takeoverVncBaseUrl: baseVncUrl,
          takeoverVncConnecting: false,
          takeoverVncDisconnected: false,
          takeoverVncError: null
        };
      }
      return { takeoverVncConnecting: false };
    });
    return authedUrl;
  } catch (err) {
    const errMsg =
      err instanceof Error ? err.message : "获取远程接管连接票据失败，已切换为引导视图。";
    set((s) => {
      if (
        s.pendingInterrupt?.kind === "takeover" &&
        s.pendingInterrupt.interruptId === interrupt.interruptId
      ) {
        return {
          pendingInterrupt: { ...s.pendingInterrupt, vncUrl: undefined },
          takeoverVncBaseUrl: baseVncUrl,
          takeoverVncConnecting: false,
          takeoverVncDisconnected: true,
          takeoverVncError: errMsg,
          desktopVncError: errMsg
        };
      }
      return {
        takeoverVncConnecting: false,
        takeoverVncDisconnected: true,
        takeoverVncError: errMsg,
        desktopVncError: errMsg
      };
    });
    return null;
  }
}

const UNAUTHENTICATED_AUTH_RESET = {
  authStatus: "unauthenticated" as const,
  authError: null as string | null,
  ssoFlowState: "idle" as SsoFlowState,
  ssoAuthorizeUrl: null as string | null,
  currentUser: null,
  activeOrg: null,
  orgRole: null,
  organizations: [] as OrgMembershipItem[],
  currentSessionId: null as string | null,
  workspaces: [] as WorkspaceSummary[],
  activeWorkspaceId: null as string | null,
  cloudLastActiveSessionId: null as string | null,
  activeCloudSessions: [] as ActiveCloudSessionItem[],
  managedTokenExpiresAt: null as string | null,
  effectiveCatalog: null as EffectiveCatalogResponse | null,
  myUsageRange: "30d" as const,
  myUsageDashboard: null as UsageDashboardStats | null,
  myUsageLogs: [] as UsageLogRecord[],
  myQuotas: [] as MyQuotaStatusItem[],
  myAuthSessions: [] as AuthSessionSummary[],
  localUsageSummary: null as LocalUsageSummary | null,
  accountUsageLoading: false,
  accountUsageError: null as string | null,
  shareModalOpen: false,
  shareTargetArtifactId: null as string | null,
  orgShares: [] as OrgShareSummary[],
  orgSharesLoading: false,
  sharedPreviewOpen: false,
  sharedPreviewLoading: false,
  sharedPreviewError: null as string | null,
  sharedPreviewDetail: null as OrgShareDetail | null,
  mcpOAuthConnections: [] as McpOAuthConnectionSummary[],
  mcpOAuthLoading: false,
  cloudConnections: [] as CloudConnectionSummary[],
  cloudConnectionsLoading: false,
  cloudSyncStatus: "synced" as SessionSyncStatus,
  cloudSyncError: null as string | null,
  lastCloudSyncedAt: null as string | null,
  sessionSyncById: {} as Record<string, Partial<SessionSyncMeta>>,
  sessionSyncConflict: null as SessionSyncConflict | null,
  dismissedSyncBannerSessionId: null as string | null,
  isShowingCachedBucket: false,
  backgroundRefreshError: null as { sessionId?: string | null; message: string } | null,
  bots: [] as BotSummary[],
  orgMembers: [] as OrgDirectoryMember[]
};

/**
 * 同步当前账号云端最近活跃会话 ID 到中控持久化（跨设备登录可自动恢复）。
 * 仅在云端模式且非临时会话时生效；网络异常静默降级不阻断对话主流程。
 * @author ding.shichen
 */
function persistCloudLastActiveSession(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState> | ((s: HarnessUiState) => Partial<HarnessUiState>)) => void,
  sessionId: string | null,
  options?: { force?: boolean }
): void {
  const { executionMode, cloudLastActiveSessionId, controlCenterClient } = get();
  if (
    executionMode !== "cloud" ||
    !controlCenterClient.getAccessToken() ||
    typeof controlCenterClient.updateCloudPreferences !== "function"
  ) {
    return;
  }
  if (!options?.force && (cloudLastActiveSessionId ?? null) === sessionId) {
    return;
  }
  const reqPrefSeq = ++workspacePrefSeq;
  set({ cloudLastActiveSessionId: sessionId });
  void controlCenterClient
    .updateCloudPreferences({
      lastActiveSessionId: sessionId
    })
    .then((updated) => {
      if (reqPrefSeq !== workspacePrefSeq) return;
      if (get().executionMode !== "cloud") return;
      set({
        cloudLastActiveSessionId: updated?.lastActiveSessionId ?? sessionId
      });
    })
    .catch(() => {});
}

/**
 * 在中控认证拿到凭证后依次拉取组织/工作区数据、同步本地守护进程运行时上下文并完成工作区 RPC 初始化，
 * 确保 client 切换与会话列表就绪后再进入 authenticated 交互态；同时支持解析 `?session=` 云端会话深链。
 * @author ding.shichen
 */
async function hydrateControlCenterSession(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState>) => void,
  params: {
    tokens: AuthTokensResponse;
    controlCenterUrl: string;
    executionMode: "cloud" | "local-daemon";
    platformBridge: IPlatformBridge | null;
    seq: number;
  }
): Promise<void> {
  const { tokens, controlCenterUrl, executionMode, platformBridge, seq } = params;
  await platformBridge?.saveAuthSession?.({
    controlCenterUrl,
    refreshToken: tokens.refreshToken
  });
  if (seq !== bootstrapSeq) return;

  let deepLinkSessionId: string | undefined;
  let deepLinkWorkspaceId: string | undefined;
  let shareId: string | undefined;
  let mcpCode: string | undefined;
  let mcpState: string | undefined;
  if (typeof window !== "undefined") {
    try {
      const currentUrl = new URL(window.location.href);
      deepLinkSessionId = currentUrl.searchParams.get("session")?.trim() || undefined;
      deepLinkWorkspaceId = currentUrl.searchParams.get("workspace")?.trim() || undefined;
      shareId = currentUrl.searchParams.get("share")?.trim() || undefined;
      mcpCode = currentUrl.searchParams.get("mcp_oauth_code")?.trim() || undefined;
      mcpState = currentUrl.searchParams.get("mcp_oauth_state")?.trim() || undefined;
      let urlChanged = false;
      for (const paramKey of [
        "session",
        "workspace",
        "share",
        "mcp_oauth_code",
        "mcp_oauth_state"
      ]) {
        if (currentUrl.searchParams.has(paramKey)) {
          currentUrl.searchParams.delete(paramKey);
          urlChanged = true;
        }
      }
      if (urlChanged) {
        window.history.replaceState({}, "", currentUrl.toString());
      }
    } catch {
      // 忽略非法 URL 解析异常
    }
  }

  const effectiveExecutionMode: "cloud" | "local-daemon" =
    deepLinkSessionId && (executionMode === "cloud" || canSwitchCloudExecutionMode(platformBridge))
      ? "cloud"
      : executionMode;

  const prevUserId = get().currentUser?.id ?? null;
  const prevOrgId = get().activeOrg?.id ?? null;
  if (prevUserId && prevUserId !== tokens.user.id) {
    clearAllSessionBuckets();
  } else if (prevOrgId && prevOrgId !== tokens.activeOrg.id) {
    clearCloudSessionBuckets();
  }

  set({
    authError: null,
    deepLinkError: null,
    executionMode: effectiveExecutionMode,
    currentUser: tokens.user,
    activeOrg: tokens.activeOrg,
    orgRole: tokens.orgRole,
    organizations: tokens.organizations ?? []
  });

  await get().refreshControlCenterData();
  if (seq !== bootstrapSeq) return;

  let resolvedDeepLinkSessionId: string | undefined;
  if (deepLinkSessionId && effectiveExecutionMode === "cloud") {
    const ccClient = get().controlCenterClient;
    if (typeof ccClient.resolveCloudSession === "function") {
      try {
        const resolved = await ccClient.resolveCloudSession(
          deepLinkSessionId,
          deepLinkWorkspaceId
        );
        if (seq !== bootstrapSeq) return;
        set({
          deepLinkError: null
        });
        resolvedDeepLinkSessionId = resolved.sessionId;
      } catch (err) {
        if (seq !== bootstrapSeq) return;
        const msg =
          err instanceof Error && err.message.trim()
            ? err.message
            : "无法打开指定云端会话：会话不存在或当前账号无权访问。";
        set({ deepLinkError: msg });
        get().showToast(msg);
      }
    } else {
      resolvedDeepLinkSessionId = deepLinkSessionId;
    }
  }

  const targetUrl =
    effectiveExecutionMode === "local-daemon"
      ? (platformBridge?.localDaemonUrl || platformBridge?.defaultServerUrl || "http://127.0.0.1:14310")
      : controlCenterUrl;
  let precheckedDaemonError: string | undefined;
  let skipEnsureLocalDaemon = false;
  if (effectiveExecutionMode === "local-daemon") {
    if (platformBridge?.ensureLocalDaemon) {
      skipEnsureLocalDaemon = true;
      const daemonCheck = await platformBridge
        .ensureLocalDaemon()
        .catch((err) => ({
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }));
      if (seq !== bootstrapSeq) return;
      if (daemonCheck.ok) {
        await get().syncLocalDaemonRuntimeContext();
        if (seq !== bootstrapSeq) return;
      } else {
        precheckedDaemonError =
          daemonCheck.error?.trim() || "无法启动本地守护进程，请重试或检查设置";
      }
    } else {
      await get().syncLocalDaemonRuntimeContext();
      if (seq !== bootstrapSeq) return;
    }
  }

  if (effectiveExecutionMode === "cloud") {
    set({
      authStatus: "authenticated",
      authError: null,
      ssoFlowState: "idle",
      ssoAuthorizeUrl: null,
      sessionsLoading: true
    });
  }

  await get().init(
    targetUrl,
    resolvedDeepLinkSessionId || skipEnsureLocalDaemon || precheckedDaemonError
      ? {
          ...(resolvedDeepLinkSessionId
            ? { preferredSessionId: resolvedDeepLinkSessionId, isDeepLink: true }
            : {}),
          ...(skipEnsureLocalDaemon ? { skipEnsureLocalDaemon: true } : {}),
          ...(precheckedDaemonError ? { precheckedDaemonError } : {})
        }
      : undefined
  );
  if (seq !== bootstrapSeq) return;

  if (effectiveExecutionMode !== "cloud") {
    set({
      authStatus: "authenticated",
      authError: null,
      ssoFlowState: "idle",
      ssoAuthorizeUrl: null
    });
  }

  if (shareId) {
    void get().openSharedPreview(shareId);
  }
  if (mcpCode && mcpState) {
    void get()
      .completeMcpOAuthCallback({ code: mcpCode, state: mcpState })
      .then(() => {
        get().showToast("MCP OAuth 2.0 授权已完成。");
      })
      .catch((err) => {
        get().showToast(
          err instanceof Error ? err.message : "MCP OAuth 2.0 授权完成失败。"
        );
      });
  }
}

/**
 * 执行交互式中控登录或首次管理员初始化，并在初始化失败时清理残留令牌与状态。
 * @author ding.shichen
 */
async function executeControlCenterSignIn(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState>) => void,
  authenticate: () => Promise<AuthTokensResponse>
): Promise<void> {
  const { controlCenterClient, platformBridge, controlCenterUrl } = get();
  const executionMode = resolveBridgeRuntimeMode(platformBridge);
  const currentBootstrapSeq = ++bootstrapSeq;
  const tokens = await authenticate();
  if (currentBootstrapSeq !== bootstrapSeq) return;
  try {
    await hydrateControlCenterSession(get, set, {
      tokens,
      controlCenterUrl,
      executionMode,
      platformBridge,
      seq: currentBootstrapSeq
    });
  } catch (err) {
    controlCenterClient.clearTokens();
    await platformBridge?.saveAuthSession?.(null);
    if (currentBootstrapSeq === bootstrapSeq) {
      set(UNAUTHENTICATED_AUTH_RESET);
    }
    throw err;
  }
}

function buildPresetFromCurrentState(
  state: Pick<
    HarnessUiState,
    | "environment"
    | "settings"
    | "sessions"
    | "activeSessionId"
    | "pendingSessionPermissionMode"
    | "executionMode"
  >,
  meta: { id: string; name: string; createdAt: string }
): EnvironmentPreset {
  const {
    environment,
    settings,
    sessions,
    activeSessionId,
    pendingSessionPermissionMode,
    executionMode
  } = state;
  if (!environment) {
    throw new Error("当前运行环境信息尚未就绪。");
  }
  const activeSession = sessions.find((item) => item.id === activeSessionId);
  const permissionMode =
    activeSession?.permissionMode ??
    pendingSessionPermissionMode ??
    settings?.permissionMode ??
    "auto";
  const workspaceRoots =
    environment.workspaceRoots.length > 0
      ? environment.workspaceRoots
      : environment.activeRoot
        ? [environment.activeRoot]
        : [];
  const visibleServers =
    executionMode === "cloud"
      ? filterCloudAllowedMcpServers(settings?.mcpServers ?? [])
      : (settings?.mcpServers ?? []);
  return {
    id: meta.id,
    name: meta.name,
    workspaceRoots,
    connectorIds: visibleServers.filter((s) => s.enabled).map((s) => s.id),
    permissionMode,
    createdAt: meta.createdAt
  };
}

async function syncPresetMcpConnectors(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState>) => void,
  preset: EnvironmentPreset
): Promise<void> {
  const { client, executionMode } = get();
  const currentSettings = get().settings;
  if (!currentSettings) return;
  const desiredIds = new Set(preset.connectorIds);
  const candidateServers =
    executionMode === "cloud"
      ? filterCloudAllowedMcpServers(currentSettings.mcpServers ?? [])
      : (currentSettings.mcpServers ?? []);
  const changedServers = candidateServers.filter(
    (srv) => srv.enabled !== desiredIds.has(srv.id)
  );
  if (changedServers.length === 0) return;
  for (const srv of changedServers) {
    await client.call("mcp.toggle", {
      id: srv.id,
      enabled: desiredIds.has(srv.id)
    });
  }
  const refreshedSettings = await client.call("settings.get");
  set({ settings: refreshedSettings });
  await refreshBaselineContext(get, set);
}

export const useHarnessStore = create<HarnessUiState>((set, get) => ({
  client: new HarnessRpcClient("http://127.0.0.1:14310"),
  controlCenterClient: new ControlCenterClient("http://127.0.0.1:17721"),
  platformBridge: null,
  clientId: resolveOrCreateWindowClientId(),
  deviceLabel: "Web 工作台",
  authStatus: "checking",
  authError: null,
  controlCenterUrl: "http://127.0.0.1:17721",
  controlCenterPortalUrl: "http://127.0.0.1:17722",
  ssoFlowState: "idle",
  ssoAuthorizeUrl: null,
  currentUser: null,
  activeOrg: null,
  orgRole: null,
  organizations: [],
  currentSessionId: null,
  workspaces: [],
  activeWorkspaceId: null,
  cloudLastActiveSessionId: null,
  executionMode: "cloud",
  switchingExecutionMode: false,
  deepLinkError: null,
  cloudSyncStatus: "synced",
  cloudSyncError: null,
  lastCloudSyncedAt: null,
  sessionSyncById: {},
  sessionSyncConflict: null,
  dismissedSyncBannerSessionId: null,
  managedTokenExpiresAt: null,
  effectiveCatalog: null,
  myUsageRange: "30d",
  myUsageDashboard: null,
  myUsageLogs: [],
  myQuotas: [],
  myAuthSessions: [],
  localUsageSummary: null,
  accountUsageLoading: false,
  accountUsageError: null,

  themePreference: initialUiPrefs.themePreference,
  theme: initialUiPrefs.theme,
  fontSizePreset: initialUiPrefs.fontSizePreset,
  sendShortcut: initialUiPrefs.sendShortcut,
  notificationsEnabled: initialUiPrefs.notificationsEnabled,
  preventSleepEnabled: initialUiPrefs.preventSleepEnabled,
  preventSleepActive: false,
  updateCheckMode: initialUiPrefs.updateCheckMode,
  appVersion: null,
  appUpdateStatus: "idle",
  availableAppUpdate: null,
  appUpdateProgress: null,
  appUpdateError: null,
  appUpdateLastCheckedAt: null,
  dismissedAppUpdateVersion: null,
  startupUpdateCheckedForUrl: null,
  connected: false,
  connectionError: null,

  leftSidebarOpen: storedPrefs.leftSidebarOpen !== false,
  rightInspectorOpen: storedPrefs.rightInspectorOpen !== false,
  viewDensity: initialUiPrefs.viewDensity,
  openPanels: [],
  activeArtifactId: null,
  activeArtifactFile: null,
  imLibraryPreviewArtifactId: null,
  imLibraryPreviewFile: null,
  activeDiffId: null,
  browserPaneMode: "preview",
  takeoverSurface: "browser",
  browserAutoOpenedForTakeover: false,
  takeoverVncBaseUrl: null,
  takeoverVncConnecting: false,
  takeoverVncDisconnected: false,
  takeoverVncError: null,
  desktopVncUrl: null,
  desktopVncConnecting: false,
  desktopVncError: null,

  sideChatOpen: false,
  sideChatMessages: [],
  sideChatLoading: false,
  sideChatModelWarning: false,
  searchModalOpen: false,
  customizeModalOpen: false,
  customizeTargetBotId: null,
  routinesModalOpen: false,
  settingsModalOpen: false,
  settingsFocusSection: null,
  worktreeCleanupModal: null,
  filePreviewTarget: null,
  shareModalOpen: false,
  shareModalKind: "session",
  shareTargetArtifactId: null,
  orgShares: [],
  orgSharesLoading: false,
  sharedPreviewOpen: false,
  sharedPreviewLoading: false,
  sharedPreviewError: null,
  sharedPreviewDetail: null,
  mcpOAuthConnections: [],
  mcpOAuthLoading: false,
  cloudConnections: [],
  cloudConnectionsLoading: false,

  navHistory: [],
  navCursor: -1,

  sessions: [],
  sessionsLoading: false,
  isShowingCachedBucket: false,
  backgroundRefreshError: null,
  activeEphemeralSession: null,
  sessionGroups: [],
  activeSessionId: null,
  loadingSessionId: null,
  sessionLoadError: null,
  activeSessionStatus: "idle",
  activeEvents: [],
  checkpoints: [],
  pendingSessionReasoningEffort: null,
  pendingSessionGroupId: null,
  pendingSessionPermissionMode: null,
  pendingSessionWorkspaceRoot: null,
  pendingSessionUseWorktree: false,
  pendingSessionIsEphemeral: false,
  recentWorkspaceRoots: initialUiPrefs.recentWorkspaceRoots,
  messages: [],
  pendingAttachments: [],
  pendingComposerInsertion: null,
  toastMessage: null,
  todos: [],
  diffs: [],
  artifacts: [],
  contextSnapshot: null,
  compactions: [],
  compactingSessionId: null,
  environment: null,
  settings: null,
  modelCatalog: [],
  modelCatalogVendors: [],
  modelCatalogSyncStatus: null,
  modelCatalogLoading: false,
  modelCatalogSyncing: false,
  skills: [],
  memories: [],
  presets: [],
  activePresetId: null,
  routines: [],
  workspaceTree: [],
  pendingInterrupt: null,
  interruptSubmitting: false,
  interruptError: null,
  sessionError: null,
  mcpWarnings: [],
  mcpCapabilitiesByServer: {},
  mcpCapabilitiesLoadingByServer: {},
  activeSessionControl: null,
  sessionControlTakenOverBy: null,
  takingOverControl: false,
  activeCloudSessions: [],
  inlineComments: [],
  composerText: "",
  composerReplyTarget: null,
  composerDraftSessionId: null,
  composerDraftEpoch: 0,
  sessionDrafts: {},
  terminalTabsBySession: {},
  activeTerminalIdBySession: {},
  sessionUsage: null,
  lastSeenSeq: 0,
  pendingSearchTarget: null,
  highlightedMessageId: null,
  bots: [],
  orgMembers: [],
  botRouterStates: [],
  sessionTickets: [],
  pendingBotAttentions: [],
  dismissedAttentionIds: {},
  activeThreadRootId: null,
  activeThreadRootEvent: null,
  activeThreadEvents: [],
  activeThreadTickets: [],
  activeThreadLoading: false,
  selectedTicketDetail: null,
  selectedTicketLoading: false,
  activeSessionBotProfile: null,
  sessionLibraryFiles: [],
  sessionLibrarySessionId: null,
  imRightPanelTab: "details",
  traceRuns: [],
  traceSpansByRunId: {},
  tracePayloadsBySpanId: {},
  selectedTraceRunId: null,
  traceLoadingRunId: null,
  traceLoadingSpanId: null,
  traceStorageStats: null,

  bootstrapControlCenter: async (bridge: IPlatformBridge) => {
    const defaultCcUrl = (
      bridge.defaultControlCenterUrl ||
      bridge.defaultServerUrl ||
      "http://127.0.0.1:17721"
    )
      .trim()
      .replace(/\/+$/, "");
    const defaultPortalUrl = resolveControlCenterPortalUrl({
      bridgePortalUrl: bridge.defaultControlCenterPortalUrl,
      controlCenterUrl: defaultCcUrl
    });
    const resolvedExecutionMode = resolveBridgeRuntimeMode(bridge);

    if (inFlightBootstrap && inFlightBootstrap.bridge === bridge) {
      return inFlightBootstrap.promise;
    }
    if (
      get().authStatus === "authenticated" &&
      Boolean(get().controlCenterClient.getAccessToken()) &&
      get().controlCenterUrl === defaultCcUrl &&
      get().executionMode === resolvedExecutionMode
    ) {
      return;
    }

    const currentBootstrapSeq = ++bootstrapSeq;
    const ccClient = get().controlCenterClient;
    ccClient.setBaseUrl(defaultCcUrl);
    ccClient.setHooks({
      onTokensUpdated: async (tokens) => {
        const currentBridge = get().platformBridge ?? bridge;
        const ccUrl = get().controlCenterUrl;
        await currentBridge.saveAuthSession?.({
          controlCenterUrl: ccUrl,
          refreshToken: tokens.refreshToken
        });
        const prevUserId = get().currentUser?.id ?? null;
        const prevOrgId = get().activeOrg?.id ?? null;
        if (prevUserId && prevUserId !== tokens.user.id) {
          clearAllSessionBuckets();
        } else if (prevOrgId && prevOrgId !== tokens.activeOrg.id) {
          clearCloudSessionBuckets();
        }
        set({
          currentUser: tokens.user,
          activeOrg: tokens.activeOrg,
          orgRole: tokens.orgRole,
          ...(tokens.organizations ? { organizations: tokens.organizations } : {})
        });
        if (get().executionMode === "local-daemon") {
          await get().syncLocalDaemonRuntimeContext();
        }
      },
      onSessionExpired: async () => {
        clearAllSessionBuckets();
        inFlightBootstrap = null;
        inFlightInit = null;
        bootstrapSeq += 1;
        activeSsoFlowSeq += 1;
        activeBrowserPopupCleanup?.();
        activeBrowserPopupCleanup = null;
        initSeq += 1;
        selectSessionSeq += 1;
        sessionActionSeq += 1;
        cloudBotRefreshSeq += 1;
        deletingBotIds.clear();
        deletedBotIds.clear();
        serverEpoch += 1;
        activeInitTracking = null;
        sideChatReqSeq += 1;
        clearActiveSubscription();
        await (get().platformBridge ?? bridge).saveAuthSession?.(null);
        set({
          ...UNAUTHENTICATED_AUTH_RESET,
          authError: "登录会话已过期或已被吊销，请重新登录。",
          connected: false,
          terminalTabsBySession: {},
          activeTerminalIdBySession: {},
          desktopVncUrl: null,
          desktopVncConnecting: false,
          desktopVncError: null,
          browserAutoOpenedForTakeover: false,
          ...EMPTY_ACTIVE_SESSION_STATE,
          sessions: [],
          sessionsLoading: false,
          isShowingCachedBucket: false,
          sessionGroups: []
        });
      }
    });

    const run = (async () => {
      set({
        platformBridge: bridge,
        deviceLabel: resolveWindowDeviceLabel(bridge),
        controlCenterUrl: defaultCcUrl,
        controlCenterPortalUrl: defaultPortalUrl,
        executionMode: resolvedExecutionMode,
        authStatus: "checking",
        authError: null
      });

      try {
        // 优先处理浏览器 SSO 回调（弹窗 postMessage 或同页跳转回调）
        if (typeof window !== "undefined" && isSsoCallbackLocation(window.location)) {
          const sp = new URLSearchParams(window.location.search);
          const cbState = sp.get("state") ?? "";
          const cbCode = sp.get("code") ?? undefined;
          const cbError = sp.get("error") ?? undefined;
          const cbErrorDesc = sp.get("error_description") ?? undefined;

          if (window.opener && window.opener !== window) {
            try {
              window.opener.postMessage(
                {
                  type: "th-sso-callback",
                  code: cbCode,
                  state: cbState,
                  error: cbError,
                  errorDescription: cbErrorDesc
                },
                window.location.origin
              );
            } catch {
              // 忽略受限窗口通信异常
            }
            set({
              authStatus: "unauthenticated",
              ssoFlowState: "popup_callback_done",
              authError: null
            });
            try {
              window.close();
            } catch {
              // 忽略浏览器拒绝脚本关窗
            }
            return;
          }

          const pending = cbState ? consumePendingBrowserSso(cbState) : null;
          window.history.replaceState({}, "", pending?.returnSearch ? `/${pending.returnSearch}` : "/");

          if (cbError) {
            set({
              ...UNAUTHENTICATED_AUTH_RESET,
              authError: cbErrorDesc || cbError
            });
            return;
          }
          if (!pending || !cbCode) {
            set({
              ...UNAUTHENTICATED_AUTH_RESET,
              authError: "SSO 登录会话已过期或不匹配，请重新登录。"
            });
            return;
          }

          ccClient.setBaseUrl(pending.controlCenterUrl);
          set({
            controlCenterUrl: pending.controlCenterUrl,
            ssoFlowState: "exchanging",
            authError: null
          });
          try {
            await get().completeSsoExchange({
              code: cbCode,
              codeVerifier: pending.codeVerifier,
              redirectUri: pending.redirectUri,
              clientType: pending.clientType,
              deviceLabel: pending.deviceLabel
            });
          } catch (err) {
            set({
              ...UNAUTHENTICATED_AUTH_RESET,
              authError: err instanceof Error ? err.message : String(err)
            });
          }
          return;
        }

        const saved = await bridge.loadAuthSession?.().catch(() => null);
        if (currentBootstrapSeq !== bootstrapSeq) return;
        if (!saved?.refreshToken) {
          set({ authStatus: "unauthenticated", ssoFlowState: "idle" });
          return;
        }

        const savedCcUrl = saved.controlCenterUrl.trim().replace(/\/+$/, "");
        if (savedCcUrl && savedCcUrl !== defaultCcUrl) {
          await bridge.saveAuthSession?.(null);
          ccClient.clearTokens();
          if (currentBootstrapSeq === bootstrapSeq) {
            set({ ...UNAUTHENTICATED_AUTH_RESET });
          }
          return;
        }

        ccClient.setBaseUrl(defaultCcUrl);
        set({ controlCenterUrl: defaultCcUrl });

        try {
          const tokens = await ccClient.refreshWithToken(saved.refreshToken);
          if (currentBootstrapSeq !== bootstrapSeq) return;
          await hydrateControlCenterSession(get, set, {
            tokens,
            controlCenterUrl: defaultCcUrl,
            executionMode: resolvedExecutionMode,
            platformBridge: bridge,
            seq: currentBootstrapSeq
          });
        } catch {
          await bridge.saveAuthSession?.(null);
          ccClient.clearTokens();
          if (currentBootstrapSeq === bootstrapSeq) {
            set(UNAUTHENTICATED_AUTH_RESET);
          }
        }
      } finally {
        if (inFlightBootstrap?.seq === currentBootstrapSeq) {
          inFlightBootstrap = null;
        }
      }
    })();

    inFlightBootstrap = { bridge, seq: currentBootstrapSeq, promise: run };
    return run;
  },

  setControlCenterUrl: (url: string) => {
    const clean = url.trim().replace(/\/+$/, "");
    if (clean !== get().controlCenterClient.getBaseUrl()) clearBotAvatarCache();
    get().controlCenterClient.setBaseUrl(clean);
    set({ controlCenterUrl: clean });
  },

  checkControlCenterStatus: async (url?: string) => {
    const client = get().controlCenterClient;
    if (url) {
      client.setBaseUrl(url);
    }
    const status = await client.getAuthStatus();
    const resolvedPortal = resolveControlCenterPortalUrl({
      bridgePortalUrl: get().platformBridge?.defaultControlCenterPortalUrl,
      statusPortalUrl: status.portalUrl,
      controlCenterUrl: url ? url.trim().replace(/\/+$/, "") : get().controlCenterUrl
    });
    set({ controlCenterPortalUrl: resolvedPortal });
    return status;
  },

  completeSsoExchange: async (input: SsoExchangeRequest) => {
    await executeControlCenterSignIn(get, set, () => get().controlCenterClient.exchangeSsoCode(input));
  },

  startBrowserSsoLogin: async () => {
    const bridge = get().platformBridge;
    const ccUrl = get().controlCenterUrl;
    const flowSeq = ++activeSsoFlowSeq;
    activeBrowserPopupCleanup?.();
    activeBrowserPopupCleanup = null;

    set({ authError: null, ssoFlowState: "idle", ssoAuthorizeUrl: null });

    const status = await get().checkControlCenterStatus(ccUrl);
    if (flowSeq !== activeSsoFlowSeq) return;

    const portalUrl = resolveControlCenterPortalUrl({
      bridgePortalUrl: bridge?.defaultControlCenterPortalUrl,
      statusPortalUrl: status.portalUrl,
      controlCenterUrl: ccUrl
    });
    set({ controlCenterPortalUrl: portalUrl });

    const codeVerifier = generateCodeVerifier();
    const codeChallenge = await computeCodeChallengeS256(codeVerifier);
    const state = generateRandomBase64Url(24);
    const deviceLabel = bridge?.isDesktop ? `桌面端 (${bridge.platform})` : "Web 工作台";

    // 分支 A：Desktop 原生壳（Tauri）使用本机回环服务 + 系统浏览器
    if (bridge?.startSsoLoopback && bridge?.awaitSsoLoopback && bridge?.openExternalUrl) {
      const { redirectUri } = await bridge.startSsoLoopback();
      if (flowSeq !== activeSsoFlowSeq) {
        await bridge.cancelSsoLoopback?.().catch(() => {});
        return;
      }
      const authorizeUrl = buildSsoAuthorizeUrl({
        portalUrl,
        clientType: "desktop",
        redirectUri,
        codeChallenge,
        state,
        deviceLabel
      });

      set({
        ssoFlowState: "waiting_browser",
        ssoAuthorizeUrl: authorizeUrl,
        authError: null
      });

      try {
        await bridge.openExternalUrl(authorizeUrl);
        const cb = await bridge.awaitSsoLoopback(state, 300_000);
        if (flowSeq !== activeSsoFlowSeq) return;

        if (cb.error) {
          set({
            ssoFlowState: "idle",
            ssoAuthorizeUrl: null,
            authError: cb.errorDescription || cb.error
          });
          return;
        }
        if (!cb.code || cb.state !== state) {
          set({
            ssoFlowState: "idle",
            ssoAuthorizeUrl: null,
            authError: "SSO 回调返回了无效的授权码或状态参数不匹配。"
          });
          return;
        }

        set({ ssoFlowState: "exchanging" });
        await get().completeSsoExchange({
          code: cb.code,
          codeVerifier,
          redirectUri,
          clientType: "desktop",
          deviceLabel
        });
      } catch (err) {
        if (flowSeq !== activeSsoFlowSeq) return;
        await bridge.cancelSsoLoopback?.().catch(() => {});
        set({
          ssoFlowState: "idle",
          ssoAuthorizeUrl: null,
          authError: err instanceof Error ? err.message : String(err)
        });
      }
      return;
    }

    // 分支 B：Web 端与 Desktop 浏览器开发回退态使用弹窗 postMessage（弹窗受阻时自动降级同页跳转）
    if (typeof window === "undefined") {
      throw new Error("执行 SSO 登录需要浏览器窗口环境。");
    }
    const clientType = bridge?.isDesktop ? "desktop" : "web";
    const redirectUri = `${window.location.origin}/auth/callback`;
    const returnSearch = extractSafeReturnSearch(window.location.search);
    savePendingBrowserSso({
      state,
      codeVerifier,
      redirectUri,
      clientType,
      controlCenterUrl: ccUrl,
      deviceLabel,
      ...(returnSearch ? { returnSearch } : {}),
      createdAt: Date.now()
    });

    const authorizeUrl = buildSsoAuthorizeUrl({
      portalUrl,
      clientType,
      redirectUri,
      codeChallenge,
      state,
      deviceLabel
    });

    const width = 520;
    const height = 740;
    const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
    const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));
    const popup = window.open(
      authorizeUrl,
      "tracking-harness-sso",
      `popup=yes,width=${width},height=${height},left=${left},top=${top}`
    );

    if (!popup) {
      set({
        ssoFlowState: "waiting_browser",
        ssoAuthorizeUrl: authorizeUrl,
        authError: null
      });
      window.location.assign(authorizeUrl);
      return;
    }

    set({
      ssoFlowState: "waiting_browser",
      ssoAuthorizeUrl: authorizeUrl,
      authError: null
    });

    let pollTimer: ReturnType<typeof setInterval> | null = null;
    const cleanup = () => {
      window.removeEventListener("message", onMessage);
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (activeBrowserPopupCleanup === cleanup) {
        activeBrowserPopupCleanup = null;
      }
    };

    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      const data = ev.data as {
        type?: unknown;
        code?: unknown;
        state?: unknown;
        error?: unknown;
        errorDescription?: unknown;
      } | null;
      if (!data || data.type !== "th-sso-callback" || data.state !== state) return;

      cleanup();
      try {
        popup.close();
      } catch {
        // 忽略受限关窗异常
      }
      if (flowSeq !== activeSsoFlowSeq) return;

      const pending = consumePendingBrowserSso(state);
      if (typeof data.error === "string" && data.error) {
        set({
          ssoFlowState: "idle",
          ssoAuthorizeUrl: null,
          authError:
            typeof data.errorDescription === "string" && data.errorDescription
              ? data.errorDescription
              : data.error
        });
        return;
      }
      if (typeof data.code !== "string" || !data.code || !pending) {
        set({
          ssoFlowState: "idle",
          ssoAuthorizeUrl: null,
          authError: "SSO 回调缺少授权码（code）。"
        });
        return;
      }

      set({ ssoFlowState: "exchanging" });
      void get()
        .completeSsoExchange({
          code: data.code,
          codeVerifier: pending.codeVerifier,
          redirectUri: pending.redirectUri,
          clientType: pending.clientType,
          deviceLabel: pending.deviceLabel
        })
        .catch((err) => {
          if (flowSeq !== activeSsoFlowSeq) return;
          set({
            ssoFlowState: "idle",
            ssoAuthorizeUrl: null,
            authError: err instanceof Error ? err.message : String(err)
          });
        });
    };

    window.addEventListener("message", onMessage);
    pollTimer = setInterval(() => {
      if (popup.closed) {
        cleanup();
        if (flowSeq === activeSsoFlowSeq && get().ssoFlowState === "waiting_browser") {
          consumePendingBrowserSso(state);
          set({
            ssoFlowState: "idle",
            ssoAuthorizeUrl: null
          });
        }
      }
    }, 450);

    activeBrowserPopupCleanup = cleanup;
  },

  cancelBrowserSsoLogin: async () => {
    activeSsoFlowSeq += 1;
    activeBrowserPopupCleanup?.();
    activeBrowserPopupCleanup = null;
    await get().platformBridge?.cancelSsoLoopback?.().catch(() => {});
    set({
      ssoFlowState: "idle",
      ssoAuthorizeUrl: null,
      authError: null
    });
  },

  openControlCenterPortal: async (tab?: string) => {
    const bridge = get().platformBridge;
    let portalUrl = get().controlCenterPortalUrl;
    if (!portalUrl) {
      portalUrl = resolveControlCenterPortalUrl({
        bridgePortalUrl: bridge?.defaultControlCenterPortalUrl,
        controlCenterUrl: get().controlCenterUrl
      });
    }
    const target = new URL(portalUrl);
    if (tab) {
      target.searchParams.set("tab", tab);
    }
    const finalUrl = target.toString();
    if (bridge?.openExternalUrl) {
      await bridge.openExternalUrl(finalUrl);
    } else if (typeof window !== "undefined") {
      window.open(finalUrl, "_blank", "noopener,noreferrer");
    }
  },

  loginToControlCenter: async (input: AuthLoginRequest) => {
    await executeControlCenterSignIn(get, set, () => get().controlCenterClient.login(input));
  },

  bootstrapControlCenterAdmin: async (input: AuthBootstrapRequest) => {
    await executeControlCenterSignIn(get, set, () =>
      get().controlCenterClient.bootstrapAdmin(input)
    );
  },

  logoutFromControlCenter: async () => {
    clearAllSessionBuckets();
    clearBotAvatarCache();
    clearActiveSubscription();
    const ephemeralToDispose = get().activeEphemeralSession;
    if (ephemeralToDispose) {
      void get()
        .client.call("session.delete", { sessionId: ephemeralToDispose.id })
        .catch(() => {});
    }
    inFlightBootstrap = null;
    inFlightInit = null;
    bootstrapSeq += 1;
    activeSsoFlowSeq += 1;
    activeBrowserPopupCleanup?.();
    activeBrowserPopupCleanup = null;
    initSeq += 1;
    selectSessionSeq += 1;
    sessionActionSeq += 1;
    cloudBotRefreshSeq += 1;
    deletingBotIds.clear();
    deletedBotIds.clear();
    dispatchedChatNotificationKeys.clear();
    serverEpoch += 1;
    activeInitTracking = null;
    sideChatReqSeq += 1;
    const { controlCenterClient, platformBridge } = get();
    await platformBridge?.cancelSsoLoopback?.().catch(() => {});
    await controlCenterClient.logout();
    await platformBridge?.saveAuthSession?.(null);
    set({
      ...UNAUTHENTICATED_AUTH_RESET,
      connected: false,
      switchingExecutionMode: false,
      deepLinkError: null,
      sessions: [],
      sessionsLoading: false,
      isShowingCachedBucket: false,
      sessionGroups: [],
      terminalTabsBySession: {},
      activeTerminalIdBySession: {},
      desktopVncUrl: null,
      desktopVncConnecting: false,
      desktopVncError: null,
      browserAutoOpenedForTakeover: false,
      ...EMPTY_ACTIVE_SESSION_STATE
    });
  },

  refreshControlCenterData: async () => {
    const { controlCenterClient, myUsageRange } = get();
    if (!controlCenterClient.getAccessToken()) return;
    const range = myUsageRange ?? "30d";
    const usagePromise =
      typeof controlCenterClient.getMyUsage === "function"
        ? controlCenterClient.getMyUsage(range).catch(() => null)
        : Promise.resolve(null);
    const quotasPromise =
      typeof controlCenterClient.getMyQuotas === "function"
        ? controlCenterClient.getMyQuotas().catch(() => null)
        : Promise.resolve(null);
    const mePromise =
      typeof controlCenterClient.getMe === "function"
        ? controlCenterClient.getMe().catch(() => null)
        : Promise.resolve(null);
    const mcpOAuthPromise =
      get().executionMode !== "cloud" &&
      typeof controlCenterClient.listMcpOAuthConnections === "function"
        ? controlCenterClient.listMcpOAuthConnections().catch(() => null)
        : Promise.resolve(null);
    const cloudConnectionsPromise =
      typeof controlCenterClient.listCloudConnections === "function"
        ? controlCenterClient.listCloudConnections().catch(() => null)
        : Promise.resolve(null);
    const activeSessionsPromise =
      typeof controlCenterClient.listActiveSessions === "function"
        ? controlCenterClient.listActiveSessions().catch(() => null)
        : Promise.resolve(null);
    const cloudPrefsPromise =
      typeof controlCenterClient.getCloudPreferences === "function"
        ? controlCenterClient.getCloudPreferences().catch(() => null)
        : Promise.resolve(null);

    const [
      catalog,
      activeSessionsRes,
      cloudPrefsRes,
      usageRes,
      quotasRes,
      meRes,
      mcpOAuthRes,
      cloudConnectionsRes
    ] = await Promise.all([
      controlCenterClient.getEffectiveCatalog(),
      activeSessionsPromise,
      cloudPrefsPromise,
      usagePromise,
      quotasPromise,
      mePromise,
      mcpOAuthPromise,
      cloudConnectionsPromise
    ]);

    set({
      workspaces: [],
      activeWorkspaceId: null,
      ...(cloudPrefsRes ? { cloudLastActiveSessionId: cloudPrefsRes.lastActiveSessionId ?? null } : {}),
      ...(Array.isArray(activeSessionsRes) ? { activeCloudSessions: activeSessionsRes } : {}),
      effectiveCatalog: catalog,
      ...(usageRes
        ? { myUsageDashboard: usageRes.dashboard, myUsageLogs: usageRes.logs }
        : {}),
      ...(Array.isArray(quotasRes) ? { myQuotas: quotasRes } : {}),
      ...(Array.isArray(mcpOAuthRes) ? { mcpOAuthConnections: mcpOAuthRes } : {}),
      ...(Array.isArray(cloudConnectionsRes) ? { cloudConnections: cloudConnectionsRes } : {}),
      ...(meRes?.user
        ? {
            currentUser: meRes.user,
            activeOrg: meRes.activeOrg,
            orgRole: meRes.orgRole,
            organizations: meRes.organizations,
            currentSessionId: meRes.currentSessionId ?? null
          }
        : {})
    });
  },

  openShareModal: (kind, artifactId = null) => {
    const { activeEphemeralSession, pendingSessionIsEphemeral, showToast } = get();
    if (activeEphemeralSession || pendingSessionIsEphemeral) {
      showToast("临时会话禁止组织内分享，请改用普通会话。");
      return;
    }
    set({
      shareModalOpen: true,
      shareModalKind: kind,
      shareTargetArtifactId: artifactId ?? null
    });
  },

  closeShareModal: () => {
    set({ shareModalOpen: false, shareTargetArtifactId: null });
  },

  createOrgShare: async (input) => {
    const { controlCenterClient } = get();
    if (typeof controlCenterClient.createOrgShare !== "function") {
      throw new Error("当前运行环境不支持组织内分享功能。");
    }
    const summary = await controlCenterClient.createOrgShare(input);
    set((s) => ({
      orgShares: [summary, ...s.orgShares.filter((item) => item.id !== summary.id)]
    }));
    return summary;
  },

  loadOrgShares: async (scope = "org") => {
    const { controlCenterClient } = get();
    if (
      !controlCenterClient.getAccessToken() ||
      typeof controlCenterClient.listOrgShares !== "function"
    ) {
      return;
    }
    set({ orgSharesLoading: true });
    try {
      const orgShares = await controlCenterClient.listOrgShares(scope);
      set({ orgShares, orgSharesLoading: false });
    } catch {
      set({ orgSharesLoading: false });
    }
  },

  revokeOrgShare: async (shareId) => {
    const { controlCenterClient } = get();
    if (typeof controlCenterClient.revokeOrgShare !== "function") {
      throw new Error("当前运行环境不支持撤销分享。");
    }
    const updated = await controlCenterClient.revokeOrgShare(shareId);
    set((s) => ({
      orgShares: s.orgShares.map((item) => (item.id === shareId ? updated : item)),
      sharedPreviewDetail:
        s.sharedPreviewDetail?.id === shareId
          ? { ...s.sharedPreviewDetail, ...updated }
          : s.sharedPreviewDetail
    }));
  },

  openSharedPreview: async (shareId) => {
    const { controlCenterClient } = get();
    set({
      sharedPreviewOpen: true,
      sharedPreviewLoading: true,
      sharedPreviewError: null,
      sharedPreviewDetail: null
    });
    if (typeof controlCenterClient.getOrgShare !== "function") {
      set({
        sharedPreviewLoading: false,
        sharedPreviewError: "当前运行环境不支持只读分享预览。"
      });
      return;
    }
    try {
      const detail = await controlCenterClient.getOrgShare(shareId);
      set({
        sharedPreviewLoading: false,
        sharedPreviewError: null,
        sharedPreviewDetail: detail
      });
    } catch (err) {
      set({
        sharedPreviewLoading: false,
        sharedPreviewError:
          err instanceof Error ? err.message : "无法读取只读分享内容，请确认权限和链接有效期。",
        sharedPreviewDetail: null
      });
    }
  },

  closeSharedPreview: () => {
    set({
      sharedPreviewOpen: false,
      sharedPreviewLoading: false,
      sharedPreviewError: null,
      sharedPreviewDetail: null
    });
  },

  loadMcpOAuthConnections: async () => {
    const { controlCenterClient } = get();
    if (
      !controlCenterClient.getAccessToken() ||
      typeof controlCenterClient.listMcpOAuthConnections !== "function"
    ) {
      return;
    }
    set({ mcpOAuthLoading: true });
    try {
      const connections = await controlCenterClient.listMcpOAuthConnections();
      set({ mcpOAuthConnections: connections, mcpOAuthLoading: false });
    } catch {
      set({ mcpOAuthLoading: false });
    }
  },

  startMcpOAuthFlow: async (input) => {
    const { controlCenterClient } = get();
    if (typeof controlCenterClient.startMcpOAuth !== "function") {
      throw new Error("当前中控客户端不支持 MCP OAuth 2.0 授权。");
    }
    const res = await controlCenterClient.startMcpOAuth(input);
    set((s) => ({
      mcpOAuthConnections: [
        res.connection,
        ...s.mcpOAuthConnections.filter((c) => c.mcpServerId !== res.connection.mcpServerId)
      ]
    }));
    return res;
  },

  completeMcpOAuthCallback: async (input) => {
    const { controlCenterClient } = get();
    if (typeof controlCenterClient.completeMcpOAuthCallback !== "function") {
      throw new Error("当前中控客户端不支持 MCP OAuth 2.0 回调交换。");
    }
    const conn = await controlCenterClient.completeMcpOAuthCallback(input);
    set((s) => ({
      mcpOAuthConnections: [
        conn,
        ...s.mcpOAuthConnections.filter((c) => c.mcpServerId !== conn.mcpServerId)
      ]
    }));
    return conn;
  },

  refreshMcpOAuthConnection: async (mcpServerId) => {
    const { controlCenterClient } = get();
    if (typeof controlCenterClient.refreshMcpOAuthConnection !== "function") {
      throw new Error("当前中控客户端不支持刷新 MCP OAuth 2.0 令牌。");
    }
    const conn = await controlCenterClient.refreshMcpOAuthConnection(mcpServerId);
    set((s) => ({
      mcpOAuthConnections: [
        conn,
        ...s.mcpOAuthConnections.filter((c) => c.mcpServerId !== conn.mcpServerId)
      ]
    }));
    return conn;
  },

  revokeMcpOAuthConnection: async (mcpServerId) => {
    const { controlCenterClient } = get();
    if (typeof controlCenterClient.revokeMcpOAuthConnection !== "function") {
      throw new Error("当前中控客户端不支持撤销 MCP OAuth 2.0 授权。");
    }
    await controlCenterClient.revokeMcpOAuthConnection(mcpServerId);
    set((s) => ({
      mcpOAuthConnections: s.mcpOAuthConnections.map((c) =>
        c.mcpServerId === mcpServerId
          ? {
              ...c,
              status: "revoked",
              hasAccessToken: false,
              hasRefreshToken: false,
              tokenMasked: null
            }
          : c
      )
    }));
  },

  loadCloudConnections: async () => {
    const { controlCenterClient } = get();
    if (
      !controlCenterClient.getAccessToken() ||
      typeof controlCenterClient.listCloudConnections !== "function"
    ) {
      return;
    }
    set({ cloudConnectionsLoading: true });
    try {
      const list = await controlCenterClient.listCloudConnections();
      set({ cloudConnections: list, cloudConnectionsLoading: false });
    } catch {
      set({ cloudConnectionsLoading: false });
    }
  },

  startCloudConnectionOAuth: async (providerId) => {
    const { controlCenterClient, platformBridge } = get();
    if (typeof controlCenterClient.startCloudConnectionOAuth !== "function") {
      throw new Error("当前环境不支持一键连接。");
    }

    const useDesktopLoopback = Boolean(
      platformBridge?.isDesktop &&
        platformBridge.startSsoLoopback &&
        platformBridge.awaitSsoLoopback &&
        platformBridge.openExternalUrl
    );

    if (useDesktopLoopback && platformBridge) {
      const loopback = await platformBridge.startSsoLoopback!();
      let res: StartCloudConnectionOAuthResponse;
      try {
        res = await controlCenterClient.startCloudConnectionOAuth(providerId, {
          clientType: "desktop",
          loopbackUri: loopback.redirectUri
        });
      } catch (err) {
        await platformBridge.cancelSsoLoopback?.().catch(() => {});
        throw err;
      }
      set((s) => ({
        cloudConnections: [
          res.connection,
          ...s.cloudConnections.filter((c) => c.id !== res.connection.id)
        ]
      }));
      await platformBridge.openExternalUrl!(res.authorizeUrl);
      void (async () => {
        try {
          const cb = await platformBridge.awaitSsoLoopback!(res.state, 300_000);
          if (cb.error) {
            get().showToast(`连接 ${res.connection.name} 失败：${cb.errorDescription || cb.error}`);
            await get().loadCloudConnections();
            return;
          }
          if (cb.code && cb.state === res.state) {
            await get().completeCloudConnectionOAuth(providerId, {
              state: cb.state,
              code: cb.code
            });
            get().showToast(`已连接 ${res.connection.name}`);
          }
        } catch {
          // 忽略超时或用户取消回环监听
        } finally {
          await platformBridge.cancelSsoLoopback?.().catch(() => {});
        }
      })();
      return res;
    }

    const res = await controlCenterClient.startCloudConnectionOAuth(providerId, {
      clientType: "web"
    });
    set((s) => ({
      cloudConnections: [
        res.connection,
        ...s.cloudConnections.filter((c) => c.id !== res.connection.id)
      ]
    }));
    if (typeof window !== "undefined" && typeof window.open === "function") {
      const width = 640;
      const height = 760;
      const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
      const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));
      const popup = window.open(
        res.authorizeUrl,
        "tracking-harness-cloud-connection",
        `popup=yes,width=${width},height=${height},left=${left},top=${top}`
      );
      if (!popup) {
        throw new Error("授权窗口被浏览器拦截，请允许弹窗后重试，或使用个人访问令牌。");
      }
    }
    return res;
  },

  completeCloudConnectionOAuth: async (providerId, input) => {
    const { controlCenterClient, connected, executionMode, client } = get();
    if (typeof controlCenterClient.completeCloudConnectionOAuth !== "function") {
      throw new Error("当前环境不支持完成连接授权。");
    }
    const conn = await controlCenterClient.completeCloudConnectionOAuth(providerId, input);
    set((s) => ({
      cloudConnections: [conn, ...s.cloudConnections.filter((c) => c.id !== conn.id)]
    }));
    if (connected && executionMode === "cloud") {
      await client
        .call("settings.get")
        .then((nextSettings) => set({ settings: nextSettings }))
        .catch(() => {});
    }
    return conn;
  },

  connectCloudConnectionPat: async (providerId, token) => {
    const { controlCenterClient, connected, executionMode, client } = get();
    if (typeof controlCenterClient.connectCloudConnectionPat !== "function") {
      throw new Error("当前环境不支持个人访问令牌连接。");
    }
    const conn = await controlCenterClient.connectCloudConnectionPat(providerId, token);
    set((s) => ({
      cloudConnections: [conn, ...s.cloudConnections.filter((c) => c.id !== conn.id)]
    }));
    if (connected && executionMode === "cloud") {
      await client
        .call("settings.get")
        .then((nextSettings) => set({ settings: nextSettings }))
        .catch(() => {});
    }
    return conn;
  },

  disconnectCloudConnection: async (providerId) => {
    const { controlCenterClient, connected, executionMode, client } = get();
    if (typeof controlCenterClient.disconnectCloudConnection !== "function") {
      throw new Error("当前环境不支持断开连接。");
    }
    const conn = await controlCenterClient.disconnectCloudConnection(providerId);
    set((s) => ({
      cloudConnections: [conn, ...s.cloudConnections.filter((c) => c.id !== conn.id)]
    }));
    if (connected && executionMode === "cloud") {
      await client
        .call("settings.get")
        .then((nextSettings) => set({ settings: nextSettings }))
        .catch(() => {});
    }
    return conn;
  },

  loadAccountUsageData: async (range) => {
    const { controlCenterClient, client, executionMode, connected } = get();
    if (!controlCenterClient.getAccessToken()) return;
    const targetRange = range ?? get().myUsageRange ?? "30d";
    const reqSeq = ++accountUsageReqSeq;
    set({
      myUsageRange: targetRange,
      accountUsageLoading: true,
      accountUsageError: null
    });
    try {
      const [meRes, usageRes, quotasRes, sessionsRes, localUsageRes] = await Promise.all([
        typeof controlCenterClient.getMe === "function"
          ? controlCenterClient.getMe().catch(() => null)
          : Promise.resolve(null),
        typeof controlCenterClient.getMyUsage === "function"
          ? controlCenterClient.getMyUsage(targetRange)
          : Promise.resolve({
              dashboard: {
                range: targetRange,
                from: new Date().toISOString(),
                to: new Date().toISOString(),
                totals: {
                  requests: 0,
                  inputTokens: 0,
                  outputTokens: 0,
                  totalTokens: 0,
                  costUsd: 0,
                  orgCostUsd: 0,
                  personalByokCostUsd: 0,
                  orgTokens: 0,
                  personalByokTokens: 0
                },
                byDay: [],
                byModel: [],
                byUser: [],
                byWorkspace: []
              },
              logs: []
            }),
        typeof controlCenterClient.getMyQuotas === "function"
          ? controlCenterClient.getMyQuotas()
          : Promise.resolve([]),
        typeof controlCenterClient.listMySessions === "function"
          ? controlCenterClient.listMySessions()
          : Promise.resolve([]),
        executionMode === "local-daemon" && connected
          ? client.call("usage.localSummary", { range: targetRange }).catch(() => null)
          : Promise.resolve(null)
      ]);
      if (reqSeq !== accountUsageReqSeq) return;
      set((s) => ({
        ...(meRes
          ? {
              currentUser: meRes.user,
              activeOrg: meRes.activeOrg,
              orgRole: meRes.orgRole,
              organizations: meRes.organizations,
              currentSessionId: meRes.currentSessionId ?? null
            }
          : {}),
        myUsageDashboard: usageRes.dashboard,
        myUsageLogs: usageRes.logs,
        myQuotas: quotasRes,
        myAuthSessions: sessionsRes,
        localUsageSummary:
          executionMode === "local-daemon" ? (localUsageRes ?? s.localUsageSummary) : null,
        accountUsageLoading: false,
        accountUsageError: null
      }));
    } catch (err) {
      if (reqSeq !== accountUsageReqSeq) return;
      set({
        accountUsageLoading: false,
        accountUsageError: err instanceof Error ? err.message : String(err)
      });
    }
  },

  switchOrganization: async (orgId: string) => {
    const {
      activeOrg,
      controlCenterClient,
      controlCenterUrl,
      platformBridge,
      executionMode,
      client,
      showToast
    } = get();
    if (!orgId || orgId === activeOrg?.id) return;

    const saved = await platformBridge?.loadAuthSession?.().catch(() => null);
    const refreshToken = controlCenterClient.getRefreshToken() || saved?.refreshToken || "";
    if (!refreshToken) {
      throw new Error("刷新会话不可用，请重新登录以切换组织。");
    }

    const tokens = await controlCenterClient.refreshWithToken(refreshToken, orgId);
    clearBotAvatarCache();
    await platformBridge?.saveAuthSession?.({
      controlCenterUrl,
      refreshToken: tokens.refreshToken
    });

    clearCloudSessionBuckets();

    if (executionMode === "cloud") {
      selectSessionSeq += 1;
      sessionActionSeq += 1;
      cloudBotRefreshSeq += 1;
      deletingBotIds.clear();
      deletedBotIds.clear();
      serverEpoch += 1;
      activeInitTracking = null;
      sideChatReqSeq += 1;
      clearActiveSubscription();
    }

    set({
      currentUser: tokens.user,
      activeOrg: tokens.activeOrg,
      orgRole: tokens.orgRole,
      organizations: tokens.organizations ?? get().organizations,
      bots: [],
      orgMembers: [],
      myUsageDashboard: null,
      myUsageLogs: [],
      myQuotas: [],
      shareModalOpen: false,
      shareTargetArtifactId: null,
      orgShares: [],
      sharedPreviewOpen: false,
      sharedPreviewError: null,
      sharedPreviewDetail: null,
      mcpOAuthConnections: [],
      cloudConnections: [],
      mcpCapabilitiesByServer: {},
      mcpCapabilitiesLoadingByServer: {},
      ...(executionMode === "cloud"
        ? {
            workspaces: [],
            activeWorkspaceId: null,
            cloudLastActiveSessionId: null,
            sessions: [],
            sessionsLoading: true,
            isShowingCachedBucket: false,
            sessionGroups: [],
            sessionDrafts: {},
            desktopVncUrl: null,
            desktopVncConnecting: false,
            desktopVncError: null,
            browserAutoOpenedForTakeover: false,
            cloudSyncStatus: "synced" as const,
            cloudSyncError: null,
            lastCloudSyncedAt: null,
            sessionSyncById: {},
            sessionSyncConflict: null,
            dismissedSyncBannerSessionId: null,
            ...EMPTY_ACTIVE_SESSION_STATE
          }
        : {})
    });

    const startEpoch = serverEpoch;
    try {
      await get().refreshControlCenterData();
      if (executionMode === "local-daemon") {
        await get().syncLocalDaemonRuntimeContext();
        if (get().connected) {
          const refreshedSettings = await client.call("settings.get", {}).catch(() => null);
          if (refreshedSettings) {
            set({ settings: refreshedSettings });
          }
        }
      } else {
        inFlightInit = null;
        await get().init(controlCenterUrl);
      }
      await get().loadAccountUsageData(get().myUsageRange);
      showToast(`已切换组织至 ${tokens.activeOrg.name}`);
    } finally {
      if (executionMode === "cloud" && startEpoch === serverEpoch) {
        set({ sessionsLoading: false, isShowingCachedBucket: false });
      }
    }
  },

  revokeAuthSession: async (sessionId: string) => {
    const { controlCenterClient, currentSessionId, showToast } = get();
    if (!controlCenterClient.getAccessToken()) return;
    await controlCenterClient.revokeMySession(sessionId);
    if (currentSessionId && sessionId === currentSessionId) {
      await get().logoutFromControlCenter();
      return;
    }
    set((s) => ({
      myAuthSessions: s.myAuthSessions.filter((item) => item.id !== sessionId)
    }));
    showToast("已下线远程登录设备");
  },

  updateMyDisplayName: async (displayName: string) => {
    const trimmed = displayName.trim();
    if (!trimmed) {
      throw new Error("显示名称不能为空。");
    }
    return get().updateMyProfile({ displayName: trimmed });
  },

  updateMyProfile: async (input: UpdateMyProfileInput) => {
    const payload: UpdateMyProfileInput = {};
    if (input.displayName !== undefined) {
      const trimmed = input.displayName.trim();
      if (!trimmed) {
        throw new Error("显示名称不能为空。");
      }
      payload.displayName = trimmed;
    }
    if (input.avatar !== undefined) {
      payload.avatar = input.avatar;
    }
    if (payload.displayName === undefined && payload.avatar === undefined) {
      throw new Error("请提供需要更新的个人资料。");
    }

    const { controlCenterClient, showToast } = get();
    const updatedUser = await controlCenterClient.updateMyProfile(payload);
    const applyUserToSender = (sender: MessageSender | undefined): MessageSender | undefined => {
      if (!sender || sender.kind !== "user" || sender.id !== updatedUser.id) return sender;
      const { avatar: _oldAvatar, ...restSender } = sender;
      return {
        ...restSender,
        name: updatedUser.displayName,
        ...(updatedUser.avatar ? { avatar: updatedUser.avatar } : {})
      };
    };
    const applyUserToEnvelope = (env: HarnessEventEnvelope | null): HarnessEventEnvelope | null => {
      if (!env) return env;
      const ev = env.event;
      if (
        (ev.type === "message.user" || ev.type === "message.completed") &&
        ev.sender?.kind === "user" &&
        ev.sender.id === updatedUser.id
      ) {
        return {
          ...env,
          event: {
            ...ev,
            sender: applyUserToSender(ev.sender)
          }
        };
      }
      return env;
    };

    set((s) => {
      const hasSelfMember = s.orgMembers.some((m) => m.userId === updatedUser.id);
      const nextOrgMembers = hasSelfMember
        ? s.orgMembers.map((m) => {
            if (m.userId !== updatedUser.id) return m;
            const { avatar: _oldAvatar, ...restMember } = m;
            return {
              ...restMember,
              displayName: updatedUser.displayName,
              ...(updatedUser.avatar ? { avatar: updatedUser.avatar } : {})
            };
          })
        : s.orgMembers;

      return {
        currentUser: updatedUser,
        orgMembers: nextOrgMembers,
        sessions: s.sessions.map((sess) => {
          if (!sess.participants) return sess;
          let changed = false;
          const nextParticipants = sess.participants.map((part) => {
            if (part.type !== "user" || part.id !== updatedUser.id) return part;
            changed = true;
            const { avatar: _oldAvatar, ...restPart } = part;
            return {
              ...restPart,
              name: updatedUser.displayName,
              ...(updatedUser.avatar ? { avatar: updatedUser.avatar } : {})
            };
          });
          return changed ? { ...sess, participants: nextParticipants } : sess;
        }),
        messages: s.messages.map((msg) => {
          const nextSender = applyUserToSender(msg.sender);
          return nextSender !== msg.sender ? { ...msg, sender: nextSender } : msg;
        }),
        activeThreadRootEvent: applyUserToEnvelope(s.activeThreadRootEvent),
        activeThreadEvents: s.activeThreadEvents.map((env) => applyUserToEnvelope(env) ?? env)
      };
    });
    clearCloudSessionBuckets();
    syncCurrentBucketMetaToCache(get());

    if (payload.avatar !== undefined && payload.displayName === undefined) {
      showToast(payload.avatar === null ? "已恢复默认头像" : "头像已更新");
    } else if (payload.displayName !== undefined && payload.avatar === undefined) {
      showToast("显示名称已更新");
    } else {
      showToast("个人资料已更新");
    }
    return updatedUser;
  },

  uploadUserAvatar: async (file) => {
    const { controlCenterClient, activeOrg, currentUser } = get();
    const baseUrl = controlCenterClient.getBaseUrl();
    const buffer =
      typeof file.arrayBuffer === "function"
        ? await file.arrayBuffer()
        : await new Response(file).arrayBuffer();
    const contentBase64 = arrayBufferToBase64(buffer);
    const uploaded = await controlCenterClient.uploadUserAvatar({
      contentBase64,
      mimeType: file.type || undefined
    });
    const dataUrl = `data:${uploaded.mimeType};base64,${contentBase64}`;
    if (
      get().currentUser?.id === currentUser?.id &&
      get().activeOrg?.id === activeOrg?.id &&
      controlCenterClient.getBaseUrl() === baseUrl
    ) {
      seedBotAvatarCache(baseUrl, uploaded.url, dataUrl);
    }
    return {
      kind: "upload",
      avatarId: uploaded.avatarId,
      url: uploaded.url
    };
  },

  selectWorkspace: async (_workspaceId: string) => {
    return;
  },

  createWorkspace: async (_name: string) => {
    return null;
  },

  switchToCloudWorkspace: async (_workspaceId: string, sessionId?: string) => {
    await get().switchExecutionMode("cloud", sessionId ? { sessionId } : undefined);
  },

  ensureActiveSession: async () => {
    return ensureActiveSessionId(get, set);
  },

  switchToLocalDaemon: async () => {
    const { platformBridge, executionMode } = get();
    const daemonUrl = (platformBridge?.localDaemonUrl || "").trim();
    if (!daemonUrl || executionMode === "local-daemon") return;
    snapshotCurrentBucketToCache(get());
    disposeActiveEphemeralSession(get, set);
    selectSessionSeq += 1;
    sessionActionSeq += 1;
    cloudBotRefreshSeq += 1;
    deletingBotIds.clear();
    deletedBotIds.clear();
    dispatchedChatNotificationKeys.clear();
    serverEpoch += 1;
    const currentSwitchSeq = ++switchExecutionModeSeq;
    activeInitTracking = null;
    sideChatReqSeq += 1;
    clearActiveSubscription();
    const scope = getAuthScope(get());
    const cachedLocal = getValidSessionBucketCache("local-daemon", scope);
    const hydration = buildHydrationPatchFromBucket(cachedLocal, "local-daemon", null);
    const normalizedLocalUrl = daemonUrl.replace(/\/+$/, "");
    const nextClient = createRpcClientForTarget(normalizedLocalUrl, "local-daemon", null, get);

    set({
      executionMode: "local-daemon",
      activeWorkspaceId: null,
      client: nextClient,
      connected: false,
      connectionError: null,
      ...hydration.patch
    });
    inFlightInit = null;
    try {
      await get().syncLocalDaemonRuntimeContext();
      if (currentSwitchSeq !== switchExecutionModeSeq) return;
      if (hydration.hasListCache) {
        await get().init(daemonUrl, { preserveCachedState: true });
      } else {
        await get().init(daemonUrl);
      }
      if (currentSwitchSeq !== switchExecutionModeSeq) return;
      await get().refreshActiveCloudSessions();
    } finally {
      if (currentSwitchSeq === switchExecutionModeSeq) {
        set({ sessionsLoading: false, isShowingCachedBucket: false });
      }
    }
  },

  refreshSessions: async () => {
    const { client, connected } = get();
    if (!connected || typeof client.call !== "function") return;
    const startEpoch = serverEpoch;
    const startActionSeq = sessionActionSeq;
    const startActiveId = get().activeSessionId;
    const startLastSeenSeq = get().lastSeenSeq;
    try {
      const sessions = await client.call("session.list");
      if (!Array.isArray(sessions) || startEpoch !== serverEpoch) return;
      const filteredForSubCheck = sessions.filter((item) => !item.isEphemeral);
      const curState = get();
      if (
        curState.activeSessionId &&
        curState.activeEphemeralSession?.id !== curState.activeSessionId &&
        !filteredForSubCheck.some((item) => item.id === curState.activeSessionId)
      ) {
        clearActiveSubscription();
      }
      set((s) => {
        const activeSessionAdvanced =
          s.activeSessionId !== null &&
          (startActionSeq !== sessionActionSeq ||
            (s.activeSessionId === startActiveId && s.lastSeenSeq > startLastSeenSeq));
        const filtered = sessions
          .filter((item) => !item.isEphemeral)
          .map((item) =>
            activeSessionAdvanced && item.id === s.activeSessionId
              ? { ...item, status: s.activeSessionStatus }
              : item
          );
        const filteredMap = new Map(filtered.map((item) => [item.id, item]));
        const nextActive = s.activeSessionId
          ? filteredMap.get(s.activeSessionId)
          : undefined;
        const nextActiveCloudSessions =
          s.executionMode === "cloud"
            ? s.activeCloudSessions.filter((entry) => {
                const live = filteredMap.get(entry.session.id);
                return live ? isSessionActiveOrAwaiting(live.status) : false;
              })
            : s.activeCloudSessions;
        const currentControlEpoch = s.activeSessionControl?.controlEpoch ?? 0;
        const nextControlEpoch = nextActive?.control?.controlEpoch ?? 0;
        const shouldApplyActiveControl = Boolean(
          nextActive?.control && nextControlEpoch >= currentControlEpoch
        );
        const resolvedActiveControl = shouldApplyActiveControl
          ? nextActive!.control!
          : s.activeSessionControl;
        return {
          sessions: filtered,
          activeCloudSessions: nextActiveCloudSessions,
          ...(nextActive
            ? {
                ...(activeSessionAdvanced ? {} : { activeSessionStatus: nextActive.status }),
                activeSessionControl: resolvedActiveControl,
                ...(resolvedActiveControl?.controllerClientId === s.clientId
                  ? { sessionControlTakenOverBy: null }
                  : {})
              }
            : {})
        };
      });
      syncCurrentBucketMetaToCache(get());
    } catch {
      // 忽略后台列表同步异常
    }
  },

  refreshActiveCloudSessions: async () => {
    const { controlCenterClient } = get();
    if (
      !controlCenterClient.getAccessToken() ||
      typeof controlCenterClient.listActiveSessions !== "function"
    ) {
      return;
    }
    try {
      const activeCloudSessions = await controlCenterClient.listActiveSessions();
      set({ activeCloudSessions });
    } catch {
      // 忽略拉取异常，保留现有列表
    }
  },

  takeoverSessionControl: async (sessionId?: string) => {
    const { client, activeSessionId, clientId, deviceLabel, takingOverControl, showToast } = get();
    const targetSessionId = sessionId ?? activeSessionId;
    if (!targetSessionId || takingOverControl) return false;
    set({ takingOverControl: true });
    try {
      const res = await client.call("session.takeoverControl", {
        sessionId: targetSessionId,
        clientId,
        deviceLabel
      });
      set((s) => {
        const currentEpoch =
          s.activeSessionId === targetSessionId ? (s.activeSessionControl?.controlEpoch ?? 0) : 0;
        const resEpoch = res.control.controlEpoch ?? 0;
        const isStaleControl = s.activeSessionId === targetSessionId && resEpoch < currentEpoch;
        return {
          takingOverControl: false,
          ...(s.activeSessionId === targetSessionId && !isStaleControl
            ? {
                activeSessionControl: res.control,
                sessionControlTakenOverBy:
                  res.control.controllerClientId === s.clientId
                    ? null
                    : s.sessionControlTakenOverBy,
                activeSessionStatus: res.session.status
              }
            : {}),
          sessions: s.sessions.map((item) => {
            if (item.id !== targetSessionId) return item;
            const itemEpoch = item.control?.controlEpoch ?? 0;
            if (resEpoch < itemEpoch) return item;
            return { ...item, status: res.session.status, control: res.control };
          })
        };
      });
      showToast("已接管当前会话控制权");
      return true;
    } catch (err) {
      set({ takingOverControl: false });
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`接管会话失败：${msg}`);
      return false;
    }
  },

  syncLocalDaemonRuntimeContext: async () => {
    const { platformBridge, controlCenterClient, executionMode } = get();
    if (executionMode !== "local-daemon") return;
    const daemonUrl = (platformBridge?.localDaemonUrl || platformBridge?.defaultServerUrl)?.replace(/\/+$/, "");
    if (!daemonUrl || !controlCenterClient.getAccessToken()) return;
    try {
      const runtimeCtx = await controlCenterClient.getRuntimeContext("local-desktop");
      await fetch(`${daemonUrl}/internal/runtime-context`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(runtimeCtx)
      });
      set({
        managedTokenExpiresAt: runtimeCtx.tokenExpiresAt ?? new Date(Date.now() + 900_000).toISOString()
      });
    } catch {
      // 本地守护进程未启动时静默降级，待连接时重试
    }
  },

  ensureFreshLocalDaemonRuntimeContextIfNeeded: async (targetModelId?: string) => {
    if (needsLocalDaemonRuntimeContextRefresh(get(), targetModelId)) {
      await get().syncLocalDaemonRuntimeContext();
    }
  },

  clearDeepLinkError: () => set({ deepLinkError: null }),

  /**
   * 主动查询当前云端工作区会话列表并刷新连接状态。
   * @author ding.shichen
   */
  refreshCloudSessions: async () => {
    const { client, executionMode, connected, controlCenterUrl } = get();
    if (executionMode !== "cloud") return;
    const isOffline =
      get().cloudSyncStatus === "offline" ||
      (typeof navigator !== "undefined" && navigator.onLine === false);
    if (isOffline) {
      set({
        cloudSyncStatus: "offline",
        cloudSyncError: "当前网络已断开，无法查询云端会话。"
      });
      return;
    }
    if (!connected && controlCenterUrl) {
      inFlightInit = null;
      await get().init(controlCenterUrl, {
        preserveCachedState: get().sessions.length > 0
      });
      return;
    }
    const startEpoch = serverEpoch;
    set((s) => ({
      cloudSyncStatus: "synced",
      cloudSyncError: null,
      backgroundRefreshError: null,
      ...(s.sessions.length === 0 ? { sessionsLoading: true } : {})
    }));
    try {
      const list = await client.call("session.list");
      if (startEpoch !== serverEpoch) return;
      const nowIso = new Date().toISOString();
      const filtered = list.filter((item) => !item.isEphemeral);
      set((s) => {
        const offlineNow =
          s.cloudSyncStatus === "offline" ||
          (typeof navigator !== "undefined" && navigator.onLine === false);
        const nextById = { ...s.sessionSyncById };
        for (const item of filtered) {
          const prev = nextById[item.id];
          nextById[item.id] = {
            ...prev,
            origin: prev?.origin ?? "cloud",
            syncStatus:
              s.sessionSyncConflict?.sessionId === item.id
                ? "conflict"
                : offlineNow
                  ? "offline"
                  : "synced",
            lastSyncedAt: nowIso,
            errorMessage: undefined
          };
        }
        return {
          connected: true,
          connectionError: null,
          backgroundRefreshError: null,
          sessions: filtered,
          sessionsLoading: false,
          isShowingCachedBucket: false,
          cloudSyncStatus: offlineNow ? "offline" : "synced",
          cloudSyncError: offlineNow ? s.cloudSyncError : null,
          lastCloudSyncedAt: nowIso,
          sessionSyncById: nextById
        };
      });
      syncCurrentBucketMetaToCache(get());
      if (get().executionMode === "cloud") {
        void get().refreshCloudBotsAndMembers();
      }
      if (!connected && get().cloudSyncStatus === "synced") {
        get().showToast("已重新连接云端工作区");
      }
    } catch (err) {
      if (startEpoch !== serverEpoch) return;
      const msg = err instanceof Error ? err.message : String(err);
      const offlineNow =
        get().cloudSyncStatus === "offline" ||
        (typeof navigator !== "undefined" && navigator.onLine === false);
      set({
        sessionsLoading: false,
        cloudSyncStatus: offlineNow ? "offline" : "error",
        cloudSyncError: msg,
        dismissedSyncBannerSessionId: null
      });
    } finally {
      if (startEpoch === serverEpoch && get().sessionsLoading) {
        set({ sessionsLoading: false });
      }
    }
  },

  /**
   * 重试查询当前云端会话或工作区会话列表；自动过滤 `__workspace__` 哨兵键避免误请求。
   * @author ding.shichen
   */
  retrySessionSync: async (sessionId?: string) => {
    const rawTargetId = sessionId ?? get().activeSessionId ?? undefined;
    const targetId =
      rawTargetId && rawTargetId !== "__workspace__" ? rawTargetId : undefined;
    set((s) => ({
      cloudSyncStatus: s.cloudSyncStatus === "offline" ? "synced" : s.cloudSyncStatus,
      dismissedSyncBannerSessionId: null,
      backgroundRefreshError: null,
      sessionSyncConflict:
        targetId && s.sessionSyncConflict?.sessionId === targetId
          ? null
          : s.sessionSyncConflict
    }));
    await get().refreshCloudSessions();
    if (targetId && get().cloudSyncStatus === "synced") {
      const isBackgroundSame =
        get().activeSessionId === targetId && get().messages.length > 0;
      await get().selectSession(
        targetId,
        false,
        undefined,
        isBackgroundSame ? { backgroundRevalidate: true } : undefined
      );
    }
  },

  clearBackgroundRefreshError: () => set({ backgroundRefreshError: null }),

  /**
   * 缓存展示态后台刷新失败后的显式重试入口（兼顾云端与本机守护进程）。
   * @author ding.shichen
   */
  retryBackgroundRefresh: async () => {
    const { executionMode, connected, client, activeSessionId, controlCenterUrl } = get();
    set({ backgroundRefreshError: null });
    if (executionMode === "cloud") {
      await get().retrySessionSync(activeSessionId ?? undefined);
      return;
    }
    if (!connected) {
      const targetUrl =
        (typeof client?.getBaseUrl === "function" ? client.getBaseUrl() : "") ||
        controlCenterUrl;
      inFlightInit = null;
      await get().init(targetUrl, {
        preserveCachedState: get().sessions.length > 0
      });
      return;
    }
    await get().refreshSessions();
    if (activeSessionId) {
      await get().selectSession(activeSessionId, false, undefined, {
        backgroundRevalidate: true
      });
    }
  },

  setSessionSyncState: (sessionId, patch) =>
    set((s) => ({
      sessionSyncById: {
        ...s.sessionSyncById,
        [sessionId]: {
          ...s.sessionSyncById[sessionId],
          ...patch
        }
      },
      ...(patch.syncStatus === "error" || patch.syncStatus === "offline"
        ? {
            dismissedSyncBannerSessionId: null,
            ...(patch.errorMessage ? { cloudSyncError: patch.errorMessage } : {})
          }
        : {})
    })),

  setSessionSyncConflict: (conflict) =>
    set((s) => ({
      sessionSyncConflict: conflict,
      dismissedSyncBannerSessionId: conflict ? null : s.dismissedSyncBannerSessionId,
      ...(conflict
        ? {
            sessionSyncById: {
              ...s.sessionSyncById,
              [conflict.sessionId]: {
                ...s.sessionSyncById[conflict.sessionId],
                origin: "other_device",
                syncStatus: "conflict",
                deviceLabel: conflict.deviceLabel,
                errorMessage: conflict.message
              }
            }
          }
        : {})
    })),

  resolveSessionSyncConflict: async (action, sessionId) => {
    const state = get();
    const rawTargetId =
      sessionId ??
      state.sessionSyncConflict?.sessionId ??
      state.activeSessionId ??
      "__workspace__";
    if (action === "retry") {
      await get().retrySessionSync(
        rawTargetId !== "__workspace__" ? rawTargetId : undefined
      );
      return;
    }
    const targetId = rawTargetId;
    if (action === "defer") {
      set({ dismissedSyncBannerSessionId: targetId });
      get().showToast("已收起提示，稍后可随时重试连接");
    }
  },

  setCloudSyncOffline: (offline) =>
    set((s) => ({
      cloudSyncStatus: offline ? "offline" : s.cloudSyncError ? "error" : "synced",
      ...(offline
        ? {
            dismissedSyncBannerSessionId: null,
            cloudSyncError:
              s.cloudSyncError || "当前网络已离线，仅可查看已加载内容。"
          }
        : { cloudSyncError: null })
    })),

  /**
   * 在桌面端（或支持云端入口的桥接环境）于「本机守护进程」与「云端沙箱」间安全切换。
   * 切换时先快照当前分桶至内存缓存，递增 epoch、断开旧订阅并隔离两套身份；
   * 若目标分桶命中有效缓存，立即恢复列表与上次打开的对话并在后台静默校验更新，未命中则走骨架加载态。
   * @author ding.shichen
   */
  switchExecutionMode: async (
    mode: "cloud" | "local-daemon",
    options?: { workspaceId?: string; sessionId?: string }
  ) => {
    const {
      platformBridge,
      controlCenterClient,
      controlCenterUrl,
      executionMode,
      switchingExecutionMode
    } = get();

    if (mode === "cloud" && platformBridge?.isDesktop && !canSwitchCloudExecutionMode(platformBridge)) {
      throw new Error("当前运行环境不支持云端会话切换。");
    }
    if (mode === "local-daemon" && !platformBridge?.isDesktop) {
      throw new Error("仅桌面端支持切换到本机守护进程模式。");
    }
    if (mode === "cloud" && !controlCenterClient.getAccessToken()) {
      throw new Error("请先登录中控账号后再查看云端会话。");
    }

    if (
      executionMode === mode &&
      !switchingExecutionMode &&
      (!options?.sessionId || get().activeSessionId === options.sessionId)
    ) {
      return;
    }

    snapshotCurrentBucketToCache(get());
    disposeActiveEphemeralSession(get, set);
    serverEpoch += 1;
    const currentSwitchSeq = ++switchExecutionModeSeq;
    selectSessionSeq += 1;
    sessionActionSeq += 1;
    cloudBotRefreshSeq += 1;
    deletingBotIds.clear();
    deletedBotIds.clear();
    sideChatReqSeq += 1;
    activeInitTracking = null;
    inFlightInit = null;
    clearActiveSubscription();

    const scope = getAuthScope(get());
    const accountScopeKey = resolveAccountPrefKey(scope);
    const localUrl =
      platformBridge?.localDaemonUrl ||
      platformBridge?.defaultServerUrl ||
      "http://127.0.0.1:14310";
    const initialBucketKey = resolveSessionBucketKey(mode, mode === "cloud" ? scope : null);
    const cachedBucket = getValidSessionBucketCache(initialBucketKey, scope);
    const initialHydration = buildHydrationPatchFromBucket(
      cachedBucket,
      mode,
      mode === "cloud" ? accountScopeKey : null,
      options?.sessionId
    );
    const targetRpcUrl = (mode === "cloud" ? controlCenterUrl : localUrl).trim().replace(/\/+$/, "");
    const nextClient = createRpcClientForTarget(
      targetRpcUrl,
      mode,
      null,
      get
    );

    set({
      executionMode: mode,
      activeWorkspaceId: null,
      client: nextClient,
      switchingExecutionMode: true,
      connected: false,
      connectionError: null,
      ...(mode === "local-daemon"
        ? {
            bots: [],
            orgMembers: [],
            botRouterStates: [],
            sessionTickets: [],
            pendingBotAttentions: [],
            dismissedAttentionIds: {},
            activeThreadRootId: null,
            activeThreadRootEvent: null,
            activeThreadEvents: [],
            activeThreadTickets: [],
            activeThreadLoading: false,
            selectedTicketDetail: null,
            selectedTicketLoading: false,
            activeSessionBotProfile: null,
            sessionLibraryFiles: [],
            sessionLibrarySessionId: null,
            imRightPanelTab: "details" as ImRightPanelTab
          }
        : {}),
      ...initialHydration.patch
    });

    try {
      if (mode === "cloud") {
        let hasHydratedCloudCache = initialHydration.hasListCache;
        try {
          await get().refreshControlCenterData();
        } catch (err) {
          if (currentSwitchSeq !== switchExecutionModeSeq) return;
          if (hasHydratedCloudCache) {
            const msg = formatConnectionErrorMessage(err, {
              isLocalDaemon: false,
              serverUrl: targetRpcUrl
            });
            const offlineErr =
              get().cloudSyncStatus === "offline" ||
              (typeof navigator !== "undefined" && navigator.onLine === false);
            set({
              connected: false,
              connectionError: msg,
              sessionsLoading: false,
              isShowingCachedBucket: false,
              cloudSyncStatus: offlineErr ? "offline" : "error",
              cloudSyncError: msg,
              dismissedSyncBannerSessionId: null
            });
            return;
          }
          throw err;
        }
        if (currentSwitchSeq !== switchExecutionModeSeq) return;

        const finalScope = getAuthScope(get());
        const finalBucketKey = resolveSessionBucketKey("cloud", finalScope);
        if (finalBucketKey !== initialBucketKey) {
          const finalCached = getValidSessionBucketCache(finalBucketKey, finalScope);
          const reHydration = buildHydrationPatchFromBucket(
            finalCached,
            "cloud",
            resolveAccountPrefKey(finalScope),
            options?.sessionId
          );
          hasHydratedCloudCache = reHydration.hasListCache;
          set({
            activeWorkspaceId: null,
            ...reHydration.patch
          });
        }
        const cloudInitOpts =
          options?.sessionId || hasHydratedCloudCache
            ? {
                ...(options?.sessionId ? { preferredSessionId: options.sessionId } : {}),
                ...(hasHydratedCloudCache ? { preserveCachedState: true } : {})
              }
            : undefined;
        await get().init(controlCenterUrl, cloudInitOpts);
      } else {
        let precheckedDaemonError: string | undefined;
        let skipEnsureLocalDaemon = false;
        if (platformBridge?.ensureLocalDaemon) {
          skipEnsureLocalDaemon = true;
          const daemonCheck = await platformBridge
            .ensureLocalDaemon()
            .catch((err) => ({
              ok: false,
              error: err instanceof Error ? err.message : String(err)
            }));
          if (currentSwitchSeq !== switchExecutionModeSeq) return;
          if (daemonCheck.ok) {
            await get().syncLocalDaemonRuntimeContext();
            if (currentSwitchSeq !== switchExecutionModeSeq) return;
          } else {
            precheckedDaemonError =
              daemonCheck.error?.trim() || "无法启动本地守护进程，请重试或检查设置";
          }
        } else {
          await get().syncLocalDaemonRuntimeContext();
          if (currentSwitchSeq !== switchExecutionModeSeq) return;
        }
        await get().init(
          localUrl,
          options?.sessionId ||
            skipEnsureLocalDaemon ||
            precheckedDaemonError ||
            initialHydration.hasListCache
            ? {
                ...(options?.sessionId ? { preferredSessionId: options.sessionId } : {}),
                ...(skipEnsureLocalDaemon ? { skipEnsureLocalDaemon: true } : {}),
                ...(precheckedDaemonError ? { precheckedDaemonError } : {}),
                ...(initialHydration.hasListCache ? { preserveCachedState: true } : {})
              }
            : undefined
        );
      }
    } finally {
      if (currentSwitchSeq === switchExecutionModeSeq) {
        set({
          switchingExecutionMode: false,
          sessionsLoading: false,
          isShowingCachedBucket: false
        });
      }
    }
  },

  /**
   * 登录后根据云端会话深链（sessionId / workspaceId）鉴权并跳转打开目标云端会话。
   * 无权限或不存在时设置中文提示并保留当前可用工作台，不泄露其他工作区数据。
   * @author ding.shichen
   */
  openCloudSessionDeepLink: async (sessionId: string, workspaceId?: string): Promise<boolean> => {
    const cleanSessionId = sessionId.trim();
    if (!cleanSessionId) {
      const msg = "无效的云端会话深链参数。";
      set({ deepLinkError: msg });
      get().showToast(msg);
      return false;
    }
    const { controlCenterClient, executionMode, platformBridge, activeWorkspaceId } = get();
    if (!controlCenterClient.getAccessToken()) {
      const msg = "请先登录后再打开云端会话链接。";
      set({ deepLinkError: msg });
      return false;
    }
    if (executionMode === "local-daemon" && !canSwitchCloudExecutionMode(platformBridge)) {
      const msg = "当前运行环境不支持云端会话链接。";
      set({ deepLinkError: msg });
      return false;
    }

    try {
      const resolved =
        typeof controlCenterClient.resolveCloudSession === "function"
          ? await controlCenterClient.resolveCloudSession(cleanSessionId, workspaceId)
          : {
              sessionId: cleanSessionId,
              title: "",
              status: "idle"
            };
      if (!resolved.sessionId) {
        throw new Error("会话不存在或当前账号无权访问。");
      }
      set({ deepLinkError: null });
      if (executionMode !== "cloud") {
        await get().switchExecutionMode("cloud", {
          sessionId: resolved.sessionId
        });
      } else {
        await get().selectSession(resolved.sessionId, true);
        if (get().activeSessionId !== resolved.sessionId) {
          throw new Error("无法打开指定云端会话：会话不存在或当前账号无权访问。");
        }
      }
      return true;
    } catch (err) {
      const msg =
        err instanceof Error && err.message.trim()
          ? err.message
          : "无法打开指定云端会话：会话不存在或当前账号无权访问。";
      set({ deepLinkError: msg });
      get().showToast(msg);
      return false;
    }
  },

  init: async (
    serverUrl: string,
    options?: {
      preferredSessionId?: string;
      isDeepLink?: boolean;
      skipEnsureLocalDaemon?: boolean;
      precheckedDaemonError?: string;
      preserveCachedState?: boolean;
    }
  ) => {
    const normalizedUrl = serverUrl.trim().replace(/\/+$/, "");
    if (inFlightInit && inFlightInit.serverUrl === normalizedUrl && !options?.preferredSessionId) {
      return inFlightInit.promise;
    }
    const currentSeq = ++initSeq;
    const prevClient = get().client;
    const prevUrl =
      typeof prevClient?.getBaseUrl === "function"
        ? prevClient.getBaseUrl().trim().replace(/\/+$/, "")
        : "";
    const switchedServer = Boolean(prevUrl && prevUrl !== normalizedUrl);

    const client = createRpcClientForTarget(
      normalizedUrl,
      get().executionMode,
      get().activeWorkspaceId,
      get
    );
    if (switchedServer) {
      clearActiveSubscription();
      const prevEphemeral = get().activeEphemeralSession;
      if (prevEphemeral && prevClient) {
        void prevClient.call("session.delete", { sessionId: prevEphemeral.id }).catch(() => {});
      }
      serverEpoch += 1;
      selectSessionSeq += 1;
      sessionActionSeq += 1;
      sideChatReqSeq += 1;
    }
    const currentEpoch = serverEpoch;
    const startActionSeq = sessionActionSeq;
    const startSelectSeq = selectSessionSeq;
    const stateBeforeFetch = get();
    const accountScopeKey = resolveAccountPrefKey(getAuthScope(stateBeforeFetch));
    const scopedStoredSessionId = readScopedActiveSessionId(
      stateBeforeFetch.executionMode,
      stateBeforeFetch.executionMode === "cloud" ? accountScopeKey : null
    );
    const legacyWebStoredSessionId =
      stateBeforeFetch.executionMode === "cloud" &&
      (!stateBeforeFetch.currentUser || !stateBeforeFetch.platformBridge?.isDesktop)
        ? (readStoredUiPrefs().activeSessionId ?? null)
        : null;
    const lastStoredSessionId =
      options?.preferredSessionId ??
      (stateBeforeFetch.executionMode === "cloud"
        ? (stateBeforeFetch.cloudLastActiveSessionId ??
            scopedStoredSessionId ??
            (typeof legacyWebStoredSessionId === "string" ? legacyWebStoredSessionId : null))
        : scopedStoredSessionId);
    const tracking = {
      seq: currentSeq,
      epoch: currentEpoch,
      created: new Map<string, SessionSummary>(),
      deleted: new Set<string>()
    };
    activeInitTracking = tracking;

    set((s) =>
      switchedServer && !options?.preserveCachedState
        ? {
            client,
            connectionError: null,
            sessions: [],
            sessionsLoading: true,
            isShowingCachedBucket: false,
            sessionGroups: [],
            sessionDrafts: {},
            terminalTabsBySession: {},
            activeTerminalIdBySession: {},
            desktopVncUrl: null,
            desktopVncConnecting: false,
            desktopVncError: null,
            browserAutoOpenedForTakeover: false,
            cloudSyncStatus: "synced",
            cloudSyncError: null,
            ...EMPTY_ACTIVE_SESSION_STATE
          }
        : {
            client,
            connectionError: null,
            backgroundRefreshError: null,
            ...(!options?.preserveCachedState && s.sessions.length === 0
              ? { sessionsLoading: true }
              : {}),
            ...(s.executionMode === "cloud" && s.cloudSyncStatus !== "offline"
              ? { cloudSyncStatus: "synced" as const, cloudSyncError: null }
              : {})
          }
    );

    let runSettled = false;
    const run = (async () => {
      const targetIsLocalDaemon = isManagedLocalDaemonUrl(get(), normalizedUrl);
      try {
        if (options?.precheckedDaemonError) {
          throw new Error(options.precheckedDaemonError);
        }
        const ensureLocalDaemon = get().platformBridge?.ensureLocalDaemon;
        if (targetIsLocalDaemon && !options?.skipEnsureLocalDaemon && ensureLocalDaemon) {
          const daemonCheck = await ensureLocalDaemon();
          if (currentSeq !== initSeq || currentEpoch !== serverEpoch) return;
          if (!daemonCheck.ok) {
            throw new Error(
              daemonCheck.error?.trim() ||
                `无法启动本地守护进程（${normalizedUrl}），请重试或检查设置`
            );
          }
          if (get().controlCenterClient.getAccessToken() && !get().managedTokenExpiresAt) {
            await get().syncLocalDaemonRuntimeContext();
            if (currentSeq !== initSeq || currentEpoch !== serverEpoch) return;
          }
        }
        const [sessions, sessionGroupsRaw, settings, skills, memories, presets, routines, tree, env] =
          await Promise.all([
            client.call("session.list"),
            client.call("sessionGroup.list").catch(() => [] as SessionGroup[]),
            client.call("settings.get"),
            client.call("skills.list"),
            client.call("memories.list"),
            client.call("preset.list"),
            client.call("routine.list"),
            client.call("workspace.tree", { maxDepth: 3 }),
            client.call("workspace.env")
          ]);
        if (currentSeq !== initSeq || currentEpoch !== serverEpoch) return;
        if (get().executionMode === "cloud") {
          void get().refreshCloudBotsAndMembers();
        }
        const sessionGroups = Array.isArray(sessionGroupsRaw) ? sessionGroupsRaw : [];

        // 合并 init() 在途期间并发新建或删除的会话，避免拉取结果回写时丢失新建会话
        const latestInStore = new Map(get().sessions.map((item) => [item.id, item]));
        const createdList = Array.from(tracking.created.values())
          .reverse()
          .filter((item) => !item.isEphemeral)
          .map((item) => latestInStore.get(item.id) ?? item);
        const createdIds = new Set(createdList.map((item) => item.id));
        const fetchedFiltered = sessions.filter(
          (item) =>
            !item.isEphemeral && !tracking.deleted.has(item.id) && !createdIds.has(item.id)
        );
        const mergedSessions = [...createdList, ...fetchedFiltered];
        const validSessionIds = new Set(mergedSessions.map((item) => item.id));

        // 若 init() 在途期间用户已触发新建/切换/删除会话，禁止再用 lastId 覆写当前选中会话或补建空会话
        const hasConcurrentSessionActivity =
          sessionActionSeq !== startActionSeq ||
          selectSessionSeq !== startSelectSeq ||
          createdList.length > 0;

        let resolvedTargetSessionId: string | null = null;
        if (!hasConcurrentSessionActivity) {
          if (options?.isDeepLink && options?.preferredSessionId) {
            const matched = mergedSessions.find(
              (item) => item.id === options.preferredSessionId
            );
            resolvedTargetSessionId = matched ? matched.id : options.preferredSessionId;
          } else if (mergedSessions.length > 0) {
            const target =
              mergedSessions.find((item) => item.id === lastStoredSessionId) ??
              mergedSessions.find((item) => !item.isArchived) ??
              mergedSessions[0]!;
            resolvedTargetSessionId = target.id;
          }
        }

        set((s) => {
          const syncedAtIso = new Date().toISOString();
          const isCloud = s.executionMode === "cloud";
          const isOffline =
            s.cloudSyncStatus === "offline" ||
            (typeof navigator !== "undefined" && navigator.onLine === false);
          const nextSyncById = { ...s.sessionSyncById };
          for (const item of mergedSessions) {
            const prevMeta = nextSyncById[item.id];
            const isConflicted = s.sessionSyncConflict?.sessionId === item.id;
            nextSyncById[item.id] = {
              ...prevMeta,
              origin: prevMeta?.origin ?? (isCloud ? "cloud" : "local"),
              syncStatus: isConflicted
                ? "conflict"
                : isCloud && isOffline
                  ? "offline"
                  : "synced",
              lastSyncedAt: syncedAtIso,
              errorMessage: isConflicted ? prevMeta?.errorMessage : undefined
            };
          }
          const prunedDrafts: Record<string, SessionDraftState> = {};
          for (const [id, draft] of Object.entries(s.sessionDrafts)) {
            if (validSessionIds.has(id)) {
              prunedDrafts[id] = draft;
            }
          }
          const sessionRecentRoots = mergedSessions
            .map((item) => item.worktree?.repoRoot ?? item.workspaceRoot)
            .filter((r): r is string => Boolean(r && r.trim()));
          const envRoot = env?.gitRepoRoot || env?.activeRoot;
          const nextRecentRoots = mergeRecentWorkspaceRoots(sessionRecentRoots, [
            ...(envRoot ? [envRoot] : []),
            ...s.recentWorkspaceRoots
          ]);
          const recentRootsChanged =
            nextRecentRoots.length !== s.recentWorkspaceRoots.length ||
            nextRecentRoots.some((item, idx) => item !== s.recentWorkspaceRoots[idx]);

          const activeRemoved = Boolean(
            s.activeSessionId &&
              s.activeEphemeralSession?.id !== s.activeSessionId &&
              !validSessionIds.has(s.activeSessionId)
          );
          const clearingToEmpty =
            !hasConcurrentSessionActivity &&
            mergedSessions.length === 0 &&
            s.activeSessionId !== null &&
            s.activeEphemeralSession?.id !== s.activeSessionId;
          const shouldClearCurrentActive = activeRemoved || clearingToEmpty;
          const effectiveActiveAfterSet = shouldClearCurrentActive ? null : s.activeSessionId;
          const nextLoadingSessionId =
            !hasConcurrentSessionActivity &&
            resolvedTargetSessionId &&
            resolvedTargetSessionId !== effectiveActiveAfterSet
              ? resolvedTargetSessionId
              : null;

          return {
            connected: true,
            connectionError: null,
            backgroundRefreshError: null,
            sessions: mergedSessions,
            sessionsLoading: false,
            isShowingCachedBucket: false,
            sessionGroups,
            settings,
            skills,
            memories,
            presets,
            routines,
            workspaceTree: tree,
            environment: env,
            recentWorkspaceRoots: recentRootsChanged ? nextRecentRoots : s.recentWorkspaceRoots,
            sessionDrafts: prunedDrafts,
            cloudSyncStatus: isCloud && isOffline ? "offline" : "synced",
            cloudSyncError: isCloud && isOffline ? s.cloudSyncError : null,
            lastCloudSyncedAt: isCloud ? syncedAtIso : s.lastCloudSyncedAt,
            sessionSyncById: nextSyncById,
            ...(shouldClearCurrentActive ? EMPTY_ACTIVE_SESSION_STATE : {}),
            ...(nextLoadingSessionId
              ? { loadingSessionId: nextLoadingSessionId, sessionLoadError: null }
              : {}),
            ...(effectiveActiveAfterSet === null
              ? {
                  pendingSessionUseWorktree: isEnvironmentGitRepo(env)
                    ? Boolean(settings?.worktreePreferences?.defaultUseWorktree)
                    : false
                }
              : {})
          };
        });

        const afterListState = get();
        const afterScope = getAuthScope(afterListState);
        const afterBucketKey = resolveSessionBucketKey(
          afterListState.executionMode,
          afterListState.executionMode === "cloud" ? afterScope : null
        );
        if (afterBucketKey) {
          upsertSessionBucketList(afterBucketKey, {
            scope: afterListState.executionMode,
            workspaceId: null,
            orgId: afterScope.orgId,
            userId: afterScope.userId,
            sessions: mergedSessions,
            sessionGroups,
            environment: env
          });
        }

        if (!hasConcurrentSessionActivity) {
          if (options?.isDeepLink && options?.preferredSessionId) {
            const matched = mergedSessions.find(
              (item) => item.id === options.preferredSessionId
            );
            if (matched) {
              const isCachedSame =
                get().activeSessionId === matched.id &&
                get().activeEphemeralSession?.id !== matched.id;
              await get().selectSession(
                matched.id,
                !isCachedSame,
                undefined,
                isCachedSame ? { backgroundRevalidate: true } : undefined
              );
            } else {
              let deepLinkLoaded = false;
              try {
                await get().selectSession(options.preferredSessionId, true);
                deepLinkLoaded = get().activeSessionId === options.preferredSessionId;
              } catch {
                deepLinkLoaded = false;
              }
              if (!deepLinkLoaded) {
                const msg = "无法打开指定云端会话：会话不存在或当前账号无权访问。";
                set({ deepLinkError: msg });
                get().showToast(msg);
                if (mergedSessions.length > 0) {
                  const fallback =
                    mergedSessions.find((item) => !item.isArchived) ?? mergedSessions[0]!;
                  await get().selectSession(fallback.id, true);
                } else {
                  await refreshBaselineContext(get, set);
                }
              }
            }
          } else if (mergedSessions.length > 0) {
            // 优先恢复服务端记录或本地对应作用域的上次选中会话，已不存在则回退到首个非归档会话
            const lastId = lastStoredSessionId;
            const target =
              mergedSessions.find((item) => item.id === lastId) ??
              mergedSessions.find((item) => !item.isArchived) ??
              mergedSessions[0]!;
            const isCachedSame =
              get().activeSessionId === target.id &&
              get().activeEphemeralSession?.id !== target.id;
            await get().selectSession(
              target.id,
              !isCachedSame,
              undefined,
              isCachedSame ? { backgroundRevalidate: true } : undefined
            );
          } else {
            await refreshBaselineContext(get, set);
          }
        } else if (get().activeSessionId === null && !get().contextSnapshot) {
          await refreshBaselineContext(get, set);
        }
      } catch (err) {
        if (currentSeq !== initSeq || currentEpoch !== serverEpoch) return;
        const msg = formatConnectionErrorMessage(err, {
          isLocalDaemon: targetIsLocalDaemon,
          serverUrl: normalizedUrl
        });
        const offlineErr =
          get().cloudSyncStatus === "offline" ||
          (typeof navigator !== "undefined" && navigator.onLine === false);
        set((s) => ({
          connected: false,
          sessionsLoading: false,
          loadingSessionId: null,
          isShowingCachedBucket: false,
          connectionError: msg,
          ...(s.executionMode === "cloud"
            ? {
                cloudSyncStatus: offlineErr ? ("offline" as const) : ("error" as const),
                cloudSyncError: msg,
                dismissedSyncBannerSessionId: null
              }
            : {})
        }));
      } finally {
        runSettled = true;
        if (currentSeq === initSeq && currentEpoch === serverEpoch && get().sessionsLoading) {
          set({ sessionsLoading: false });
        }
        if (activeInitTracking?.seq === currentSeq) {
          activeInitTracking = null;
        }
        if (inFlightInit?.seq === currentSeq) {
          inFlightInit = null;
        }
      }
    })();

    if (!runSettled) {
      inFlightInit = { serverUrl: normalizedUrl, seq: currentSeq, promise: run };
    }
    return run;
  },

  setServerUrl: async (url: string) => {
    await get().init(url);
  },

  setPlatformBridge: (bridge: IPlatformBridge) => {
    if (get().platformBridge !== bridge) {
      set({
        platformBridge: bridge,
        deviceLabel: resolveWindowDeviceLabel(bridge),
        appVersion: bridge.appVersion ?? get().appVersion
      });
      if (!bridge.appVersion && bridge.getAppVersion) {
        void bridge
          .getAppVersion()
          .then((ver) => {
            if (typeof ver === "string" && ver.trim() && get().platformBridge === bridge) {
              set({ appVersion: ver.trim() });
            }
          })
          .catch(() => {
            // 忽略读取版本号异常
          });
      }
    }
  },

  setThemePreference: (pref: ThemePreference) => {
    const resolved = resolveEffectiveTheme(pref);
    set({ themePreference: pref, theme: resolved });
  },

  toggleTheme: () =>
    set((s) => {
      const nextTheme: ResolvedTheme = s.theme === "light" ? "dark" : "light";
      return { themePreference: nextTheme, theme: nextTheme };
    }),

  setFontSizePreset: (preset: FontSizePreset) => set({ fontSizePreset: preset }),

  setSendShortcut: (mode: SendShortcutMode) => set({ sendShortcut: mode }),

  setNotificationsEnabled: (enabled: boolean) => set({ notificationsEnabled: enabled }),

  setPreventSleepEnabled: (enabled: boolean) => set({ preventSleepEnabled: enabled }),

  setUpdateCheckMode: (mode: UpdateCheckMode) => {
    set({ updateCheckMode: mode });
  },

  dismissAppUpdatePrompt: () => {
    const version = get().availableAppUpdate?.version ?? null;
    if (version) {
      set({ dismissedAppUpdateVersion: version });
    }
  },

  triggerStartupAppUpdateCheck: async () => {
    const state = get();
    const bridge = state.platformBridge;
    if (!bridge?.isDesktop || !bridge.checkForAppUpdate) {
      return;
    }
    if (state.updateCheckMode === "off") {
      return;
    }
    const targetUrl = (state.controlCenterUrl || bridge.defaultControlCenterUrl || "").trim();
    if (!targetUrl) {
      return;
    }
    if (state.startupUpdateCheckedForUrl === targetUrl) {
      return;
    }
    set({ startupUpdateCheckedForUrl: targetUrl });
    await get().checkForAppUpdate({ trigger: "startup" });
  },

  checkForAppUpdate: async (options) => {
    const trigger = options?.trigger ?? "manual";
    const state = get();
    const bridge = state.platformBridge;
    if (!bridge?.isDesktop || !bridge.checkForAppUpdate) {
      if (trigger === "manual") {
        set({
          appUpdateStatus: "error",
          appUpdateError: "当前运行环境不支持应用内检查更新。"
        });
      }
      return;
    }
    if (
      state.appUpdateStatus === "checking" ||
      state.appUpdateStatus === "downloading" ||
      state.appUpdateStatus === "installing"
    ) {
      return;
    }
    const targetUrl = (state.controlCenterUrl || bridge.defaultControlCenterUrl || "").trim();
    if (!targetUrl) {
      if (trigger === "manual") {
        set({
          appUpdateStatus: "error",
          appUpdateError: "尚未配置中控服务地址，无法检查更新。"
        });
      }
      return;
    }

    set({
      appUpdateStatus: "checking",
      appUpdateError: null,
      ...(trigger === "manual" ? { dismissedAppUpdateVersion: null } : {})
    });

    try {
      const result = await bridge.checkForAppUpdate(targetUrl);
      const checkedAt = Date.now();
      const resolvedCurrentVersion =
        result.currentVersion?.trim() || get().appVersion || bridge.appVersion || null;

      if (!result.available || !result.version?.trim()) {
        set({
          appVersion: resolvedCurrentVersion,
          appUpdateStatus: trigger === "manual" ? "up_to_date" : "idle",
          availableAppUpdate: null,
          appUpdateProgress: null,
          appUpdateError: null,
          appUpdateLastCheckedAt: checkedAt
        });
        return;
      }

      const nextInfo: AvailableAppUpdateInfo = {
        version: result.version.trim(),
        currentVersion: resolvedCurrentVersion ?? "0.0.0",
        notes: result.notes ?? null,
        pubDate: result.pubDate ?? null
      };

      if (result.alreadyDownloaded) {
        set({
          appVersion: resolvedCurrentVersion,
          appUpdateStatus: "ready",
          availableAppUpdate: nextInfo,
          appUpdateProgress: {
            version: nextInfo.version,
            downloadedBytes: 0,
            totalBytes: null,
            percent: 100,
            finished: true
          },
          appUpdateError: null,
          appUpdateLastCheckedAt: checkedAt
        });
        return;
      }

      set({
        appVersion: resolvedCurrentVersion,
        appUpdateStatus: "available",
        availableAppUpdate: nextInfo,
        appUpdateProgress: null,
        appUpdateError: null,
        appUpdateLastCheckedAt: checkedAt
      });

      if (get().updateCheckMode === "auto") {
        await get().downloadAppUpdate({ silent: trigger === "startup" });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (trigger === "startup") {
        set({
          appUpdateStatus: get().availableAppUpdate ? get().appUpdateStatus : "idle",
          appUpdateError: null
        });
      } else {
        set({
          appUpdateStatus: "error",
          appUpdateError: msg || "检查更新失败，请稍后重试。"
        });
      }
    }
  },

  downloadAppUpdate: async (options) => {
    const silent = Boolean(options?.silent);
    const state = get();
    const bridge = state.platformBridge;
    const available = state.availableAppUpdate;
    if (!bridge?.isDesktop || !bridge.downloadAppUpdate || !available) {
      return;
    }
    if (
      state.appUpdateStatus === "downloading" ||
      state.appUpdateStatus === "installing" ||
      state.appUpdateStatus === "ready"
    ) {
      return;
    }

    set({
      appUpdateStatus: "downloading",
      appUpdateError: null,
      appUpdateProgress: {
        version: available.version,
        downloadedBytes: 0,
        totalBytes: null,
        percent: 0,
        finished: false
      }
    });

    try {
      const res = await bridge.downloadAppUpdate((progress) => {
        set({ appUpdateProgress: progress });
      });
      set({
        appUpdateStatus: "ready",
        appUpdateError: null,
        appUpdateProgress: {
          version: res.version || available.version,
          downloadedBytes: res.totalBytes,
          totalBytes: res.totalBytes,
          percent: 100,
          finished: true
        }
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({
        appUpdateStatus: silent ? "available" : "error",
        appUpdateError: silent ? null : msg || "下载更新包失败，请重试。"
      });
    }
  },

  installAppUpdate: async () => {
    const state = get();
    const bridge = state.platformBridge;
    if (!bridge?.isDesktop || !bridge.installAppUpdate) {
      return;
    }
    if (state.appUpdateStatus !== "ready") {
      return;
    }

    set({ appUpdateStatus: "installing", appUpdateError: null });
    try {
      await bridge.installAppUpdate();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({
        appUpdateStatus: "ready",
        appUpdateError: msg || "安装更新失败，请重试。"
      });
    }
  },

  toggleLeftSidebar: () => set((s) => ({ leftSidebarOpen: !s.leftSidebarOpen })),
  /**
   * 切换右侧检查器可见态；当 Side Chat 处于打开态时先关闭它并立即展示检查器，避免幽灵切换。
   * @author ding.shichen
   */
  toggleRightInspector: () =>
    set((s) =>
      s.sideChatOpen
        ? { sideChatOpen: false, rightInspectorOpen: true }
        : { rightInspectorOpen: !s.rightInspectorOpen }
    ),
  setRightInspectorOpen: (open: boolean) =>
    set(() =>
      open
        ? { rightInspectorOpen: true, sideChatOpen: false }
        : { rightInspectorOpen: false }
    ),
  setImRightPanelTab: (tab: ImRightPanelTab) =>
    set((s) => ({
      imRightPanelTab: tab,
      ...(tab !== "library" && s.imLibraryPreviewArtifactId !== null
        ? { imLibraryPreviewArtifactId: null }
        : {}),
      ...(tab !== "library" && s.imLibraryPreviewFile !== null
        ? { imLibraryPreviewFile: null }
        : {})
    })),
  openImRightPanelTab: (tab: ImRightPanelTab) =>
    set((s) => ({
      imRightPanelTab: tab,
      rightInspectorOpen: true,
      sideChatOpen: false,
      ...(tab !== "library" && s.imLibraryPreviewArtifactId !== null
        ? { imLibraryPreviewArtifactId: null }
        : {}),
      ...(tab !== "library" && s.imLibraryPreviewFile !== null
        ? { imLibraryPreviewFile: null }
        : {})
    })),
  openImLibraryArtifact: (artifactId: string | null) =>
    set((s) =>
      artifactId !== null
        ? {
            imLibraryPreviewArtifactId: artifactId,
            imLibraryPreviewFile: null,
            imRightPanelTab: "library",
            rightInspectorOpen: true,
            sideChatOpen: false
          }
        : s.imLibraryPreviewArtifactId !== null
          ? { imLibraryPreviewArtifactId: null }
          : {}
    ),
  openImLibraryFile: (target: FilePreviewTarget | null) =>
    set((s) =>
      target !== null
        ? {
            imLibraryPreviewFile: target,
            imLibraryPreviewArtifactId: null,
            imRightPanelTab: "library",
            rightInspectorOpen: true,
            sideChatOpen: false
          }
        : s.imLibraryPreviewFile !== null
          ? { imLibraryPreviewFile: null }
          : {}
    ),

  setPermissionMode: async (mode: PermissionMode) => {
    const { activeSessionId, client } = get();
    if (!activeSessionId) {
      set({ pendingSessionPermissionMode: mode, activePresetId: null });
      return;
    }
    const activeSess = resolveActiveSession(get());
    if (get().executionMode === "cloud" && isBotOrGroupSession(activeSess)) {
      return;
    }
    const updated = await client.call("session.updateMode", {
      sessionId: activeSessionId,
      permissionMode: mode
    });
    set((s) => ({
      activePresetId: null,
      sessions: s.sessions.map((item) => (item.id === updated.id ? updated : item))
    }));
  },

  setActiveModel: async (modelId: string) => {
    const { activeSessionId, client } = get();
    await get().updateSettings({ activeModelId: modelId });
    const activeSess = resolveActiveSession(get());
    if (
      activeSessionId &&
      !(get().executionMode === "cloud" && isBotOrGroupSession(activeSess))
    ) {
      const updated = await client.call("session.updateMode", {
        sessionId: activeSessionId,
        modelId
      });
      set((s) => ({
        sessions: s.sessions.map((item) => (item.id === updated.id ? updated : item))
      }));
      await refreshBaselineContext(get, set);
    }
  },

  setSessionReasoningEffort: async (effort: ReasoningEffort | null) => {
    const { activeSessionId, client } = get();
    if (!activeSessionId) {
      set({ pendingSessionReasoningEffort: effort });
      return;
    }
    const activeSess = resolveActiveSession(get());
    if (get().executionMode === "cloud" && isBotOrGroupSession(activeSess)) {
      return;
    }
    const updated = await client.call("session.updateMode", {
      sessionId: activeSessionId,
      reasoningEffort: effort
    });
    set((s) => ({
      pendingSessionReasoningEffort: null,
      sessions: s.sessions.map((item) => (item.id === updated.id ? updated : item))
    }));
  },

  cycleViewDensity: () =>
    set((s) => ({
      viewDensity:
        s.viewDensity === "summary"
          ? "normal"
          : s.viewDensity === "normal"
            ? "verbose"
            : "summary"
    })),

  setViewDensity: (density: ViewDensity) => set({ viewDensity: density }),

  togglePanel: (panel: AuxPanelKind) => {
    if (isBotOrGroupSession(resolveActiveSession(get()))) {
      if (!get().openPanels.includes(panel)) {
        return;
      }
      set((s) => ({
        openPanels: s.openPanels.filter((p) => p !== panel)
      }));
      return;
    }
    let shouldRefreshVncTicket = false;
    set((s) => {
      if (RIGHT_SPLIT_PANELS.has(panel)) {
        // 防御逻辑：即使因外部状态注入导致 activeArtifactId 与 openPanels 并存，单击也应立即清掉 Artifact 并展示目标面板
        const hasAnyArtifact = s.activeArtifactId !== null || s.activeArtifactFile !== null;
        const isCurrentlyVisible =
          !hasAnyArtifact && s.openPanels.includes(panel);
        const wasBrowserVisible =
          !hasAnyArtifact && s.openPanels.includes("browser");
        const isTakeoverState =
          s.pendingInterrupt?.kind === "takeover" ||
          s.activeSessionStatus === "awaiting_takeover";
        const nextPanels = isCurrentlyVisible
          ? s.openPanels.filter((p) => p !== panel)
          : [...stripRightSplitPanels(s.openPanels), panel];
        const willShowBrowser = nextPanels.includes("browser");

        if (
          panel === "browser" &&
          !isCurrentlyVisible &&
          isTakeoverState &&
          s.pendingInterrupt?.kind === "takeover" &&
          !hasVncTicketParam(s.pendingInterrupt.vncUrl) &&
          s.takeoverVncBaseUrl
        ) {
          shouldRefreshVncTicket = true;
        }

        return {
          openPanels: nextPanels,
          activeArtifactId: null,
          activeArtifactFile: null,
          ...(isTakeoverState && wasBrowserVisible && !willShowBrowser
            ? clearConsumedCloudVncTicketOnHide(s)
            : {}),
          ...(panel === "browser" && !isTakeoverState
            ? { browserAutoOpenedForTakeover: false }
            : {})
        };
      }
      const exists = s.openPanels.includes(panel);
      const nextPanels = exists
        ? s.openPanels.filter((p) => p !== panel)
        : [...s.openPanels, panel];
      return {
        openPanels:
          s.activeArtifactId || s.activeArtifactFile
            ? stripRightSplitPanels(nextPanels)
            : nextPanels,
        activeArtifactId: s.activeArtifactId,
        activeArtifactFile: s.activeArtifactFile
      };
    });
    if (shouldRefreshVncTicket) {
      void get().refreshTakeoverVncTicket();
    }
  },

  /**
   * 打开内置浏览器 / 人工接管面板，并同步切换浏览器或沙箱桌面视图。
   * @author ding.shichen
   */
  openBrowserPanel: (mode = "preview", options) => {
    if (isBotOrGroupSession(resolveActiveSession(get()))) {
      return;
    }
    let shouldRefreshVncTicket = false;
    set((s) => {
      const wasVisible =
        s.activeArtifactId === null &&
        s.activeArtifactFile === null &&
        s.openPanels.includes("browser");
      const isTakeover =
        s.pendingInterrupt?.kind === "takeover" ||
        s.activeSessionStatus === "awaiting_takeover" ||
        Boolean(options?.autoForTakeover);
      const nextSurface: "browser" | "desktop" = mode === "desktop" ? "desktop" : "browser";
      const nextPaneMode: "preview" | "desktop" = mode === "desktop" ? "desktop" : "preview";
      if (
        isTakeover &&
        s.pendingInterrupt?.kind === "takeover" &&
        !hasVncTicketParam(s.pendingInterrupt.vncUrl) &&
        s.takeoverVncBaseUrl
      ) {
        shouldRefreshVncTicket = true;
      }
      return {
        openPanels: [...stripRightSplitPanels(s.openPanels), "browser"],
        activeArtifactId: null,
        activeArtifactFile: null,
        browserAutoOpenedForTakeover: isTakeover
          ? s.browserAutoOpenedForTakeover || !wasVisible
          : false,
        ...(isTakeover
          ? { takeoverSurface: nextSurface }
          : { browserPaneMode: nextPaneMode })
      };
    });
    if (shouldRefreshVncTicket) {
      void get().refreshTakeoverVncTicket();
    }
  },

  setBrowserPaneMode: (mode: "preview" | "desktop") => set({ browserPaneMode: mode }),

  setTakeoverSurface: (surface: "browser" | "desktop") => set({ takeoverSurface: surface }),

  /**
   * 为当前 Human Takeover 中断重新向中控申请一次性 VNC 票据并写回安全连接地址。
   * @author ding.shichen
   */
  refreshTakeoverVncTicket: async () => {
    const { pendingInterrupt, takeoverVncConnecting } = get();
    if (takeoverVncConnecting || pendingInterrupt?.kind !== "takeover") {
      return null;
    }
    const strippedInterrupt = isControlCenterVncUrl(pendingInterrupt.vncUrl)
      ? {
          ...pendingInterrupt,
          vncUrl: stripVncTicketParam(pendingInterrupt.vncUrl) ?? undefined
        }
      : pendingInterrupt;
    if (strippedInterrupt !== pendingInterrupt) {
      set({
        pendingInterrupt: strippedInterrupt,
        takeoverVncBaseUrl:
          strippedInterrupt.vncUrl ?? get().takeoverVncBaseUrl,
        takeoverVncDisconnected: false,
        takeoverVncError: null
      });
    }
    return resolveTakeoverVncUrlIfNeeded(get, set, strippedInterrupt);
  },

  /**
   * VNC 连接断开或票据失效时，立即清除带有已消费一次性票据的 URL，防止匿名复用或使用失效凭据。
   * @author ding.shichen
   */
  invalidateTakeoverVncTicket: (reason?: string) =>
    set((s) => {
      const nextBaseUrl =
        s.takeoverVncBaseUrl ??
        (s.pendingInterrupt?.kind === "takeover" && isControlCenterVncUrl(s.pendingInterrupt.vncUrl)
          ? stripVncTicketParam(s.pendingInterrupt.vncUrl)
          : null) ??
        (isControlCenterVncUrl(s.desktopVncUrl)
          ? stripVncTicketParam(s.desktopVncUrl)
          : null);
      return {
        takeoverVncBaseUrl: nextBaseUrl,
        takeoverVncConnecting: false,
        takeoverVncDisconnected: true,
        takeoverVncError:
          reason?.trim() || "远程桌面连接已断开，一次性连接票据已失效。",
        ...(s.pendingInterrupt?.kind === "takeover" &&
        isControlCenterVncUrl(s.pendingInterrupt.vncUrl)
          ? {
              pendingInterrupt: { ...s.pendingInterrupt, vncUrl: undefined }
            }
          : {}),
        ...(isControlCenterVncUrl(s.desktopVncUrl) ? { desktopVncUrl: null } : {})
      };
    }),

  markTakeoverVncConnected: () =>
    set({
      takeoverVncConnecting: false,
      takeoverVncDisconnected: false,
      takeoverVncError: null
    }),

  /**
   * 主动向中控申请一次性 VNC 票据或读取本地守护进程健康端点以连接沙箱桌面。
   * @author ding.shichen
   */
  connectSandboxDesktopVnc: async () => {
    const {
      authStatus,
      activeWorkspaceId,
      activeSessionId,
      executionMode,
      controlCenterClient,
      controlCenterUrl,
      client,
      environment,
      desktopVncConnecting
    } = get();
    if (desktopVncConnecting) {
      return get().desktopVncUrl;
    }
    set({ desktopVncConnecting: true, desktopVncError: null });
    const targetSessionId = activeSessionId?.trim() || null;
    const vncTargetId = targetSessionId || activeWorkspaceId || null;
    try {
      if (
        authStatus === "authenticated" &&
        vncTargetId &&
        controlCenterClient.getAccessToken()
      ) {
        const { ticket } = await controlCenterClient.createWsTicket(
          "vnc",
          targetSessionId ? undefined : activeWorkspaceId,
          targetSessionId ?? undefined
        );
        const baseVncUrl = buildControlCenterVncBaseUrl(
          controlCenterUrl,
          client.getBaseUrl(),
          vncTargetId
        );
        const url = `${baseVncUrl}?ticket=${encodeURIComponent(ticket)}`;
        set({
          desktopVncUrl: url,
          desktopVncConnecting: false,
          desktopVncError: null,
          takeoverVncBaseUrl: baseVncUrl,
          takeoverVncDisconnected: false,
          takeoverVncError: null
        });
        return url;
      }

      if (executionMode === "cloud" || vncTargetId) {
        const msg = "未获取到有效中控凭证，无法申请安全 VNC 连接票据。";
        set({ desktopVncConnecting: false, desktopVncError: msg });
        return null;
      }

      const baseUrl = client.getBaseUrl().trim().replace(/\/+$/, "");
      if (baseUrl && typeof fetch === "function") {
        const res = await fetch(`${baseUrl}/health`);
        if (res.ok) {
          const health = (await res.json()) as { vncEndpoint?: string };
          if (typeof health.vncEndpoint === "string" && health.vncEndpoint.trim()) {
            const url = health.vncEndpoint.trim();
            set({ desktopVncUrl: url, desktopVncConnecting: false, desktopVncError: null });
            return url;
          }
        }
      }

      const msg = environment?.vncAvailable
        ? "当前未能获取到远程桌面连接地址，请稍后重试。"
        : "当前运行环境未启用远程桌面。";
      set({ desktopVncConnecting: false, desktopVncError: msg });
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "连接远程桌面失败，请重试。";
      set({ desktopVncConnecting: false, desktopVncError: msg });
      return null;
    }
  },

  disconnectSandboxDesktopVnc: () =>
    set({
      desktopVncUrl: null,
      desktopVncConnecting: false,
      desktopVncError: null
    }),

  openArtifact: (artifactId: string | null) =>
    set((s) => {
      if (artifactId !== null && isBotOrGroupSession(resolveActiveSession(s))) {
        return {};
      }
      const wasBrowserVisible =
        s.activeArtifactId === null &&
        s.activeArtifactFile === null &&
        s.openPanels.includes("browser");
      const isTakeoverState =
        s.pendingInterrupt?.kind === "takeover" ||
        s.activeSessionStatus === "awaiting_takeover";
      return {
        activeArtifactId: artifactId,
        activeArtifactFile: null,
        openPanels: artifactId ? stripRightSplitPanels(s.openPanels) : s.openPanels,
        ...(artifactId && wasBrowserVisible && isTakeoverState
          ? clearConsumedCloudVncTicketOnHide(s)
          : {})
      };
    }),
  openArtifactFile: (target: FilePreviewTarget | null) => {
    const curState = get();
    if (target !== null && isBotOrGroupSession(resolveActiveSession(curState))) {
      curState.openImLibraryFile(target);
      return;
    }
    set((s) => {
      const wasBrowserVisible =
        s.activeArtifactId === null &&
        s.activeArtifactFile === null &&
        s.openPanels.includes("browser");
      const isTakeoverState =
        s.pendingInterrupt?.kind === "takeover" ||
        s.activeSessionStatus === "awaiting_takeover";
      return {
        activeArtifactId: null,
        activeArtifactFile: target,
        openPanels: target ? stripRightSplitPanels(s.openPanels) : s.openPanels,
        ...(target && wasBrowserVisible && isTakeoverState
          ? clearConsumedCloudVncTicketOnHide(s)
          : {})
      };
    });
  },
  openDiff: (diffId: string | null) =>
    set((s) => {
      if (diffId !== null && isBotOrGroupSession(resolveActiveSession(s))) {
        return {};
      }
      const wasBrowserVisible =
        s.activeArtifactId === null &&
        s.activeArtifactFile === null &&
        s.openPanels.includes("browser");
      const isTakeoverState =
        s.pendingInterrupt?.kind === "takeover" ||
        s.activeSessionStatus === "awaiting_takeover";
      return {
        activeDiffId: diffId,
        activeArtifactId: diffId ? null : s.activeArtifactId,
        activeArtifactFile: diffId ? null : s.activeArtifactFile,
        openPanels: diffId
          ? [...stripRightSplitPanels(s.openPanels), "diff"]
          : s.openPanels.filter((p) => p !== "diff"),
        ...(diffId && wasBrowserVisible && isTakeoverState
          ? clearConsumedCloudVncTicketOnHide(s)
          : {})
      };
    }),

  openTracePanel: async (runId?: string) => {
    if (isBotOrGroupSession(resolveActiveSession(get()))) {
      return;
    }
    const activeSessionId = get().activeSessionId;
    set((s) => ({
      activeArtifactId: null,
      activeArtifactFile: null,
      openPanels: [...stripRightSplitPanels(s.openPanels), "trace"],
      ...(runId ? { selectedTraceRunId: runId } : {})
    }));
    if (!activeSessionId) return;
    await get().loadTraceRuns(activeSessionId);
    const targetRunId = runId ?? get().selectedTraceRunId ?? get().traceRuns[0]?.runId;
    if (targetRunId) {
      await get().selectTraceRun(targetRunId);
    }
  },

  loadTraceRuns: async (sessionId?: string) => {
    const targetSessionId = sessionId ?? get().activeSessionId;
    if (!targetSessionId) return;
    try {
      const res = await get().client.call("trace.listRuns", { sessionId: targetSessionId });
      if (get().activeSessionId !== targetSessionId) return;
      set((s) => {
        const merged = [...res.runs];
        for (const existing of s.traceRuns) {
          if (existing.sessionId === targetSessionId && !merged.some((r) => r.runId === existing.runId)) {
            merged.push(existing);
          }
        }
        merged.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
        const nextSelected =
          s.selectedTraceRunId && merged.some((r) => r.runId === s.selectedTraceRunId)
            ? s.selectedTraceRunId
            : (merged[0]?.runId ?? null);
        return {
          traceRuns: merged,
          selectedTraceRunId: nextSelected
        };
      });
    } catch {
      // 兼容不支持 trace RPC 的旧守护进程或简化测试环境
    }
  },

  selectTraceRun: async (runId: string) => {
    const activeSessionId = get().activeSessionId;
    set({ selectedTraceRunId: runId });
    if (!activeSessionId) return;
    set({ traceLoadingRunId: runId });
    try {
      const detail = await get().client.call("trace.getRun", {
        sessionId: activeSessionId,
        runId
      });
      if (get().activeSessionId !== activeSessionId) return;
      set((s) => ({
        traceRuns: [
          detail.run,
          ...s.traceRuns.filter((r) => r.runId !== detail.run.runId)
        ].sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
        traceSpansByRunId: {
          ...s.traceSpansByRunId,
          [detail.run.runId]: detail.spans
        },
        traceLoadingRunId: s.traceLoadingRunId === runId ? null : s.traceLoadingRunId
      }));
    } catch {
      set((s) => ({
        traceLoadingRunId: s.traceLoadingRunId === runId ? null : s.traceLoadingRunId
      }));
    }
  },

  loadTraceSpanPayload: async (spanId: string) => {
    const cached = get().tracePayloadsBySpanId;
    if (Object.prototype.hasOwnProperty.call(cached, spanId)) {
      return cached[spanId] ?? null;
    }
    const activeSessionId = get().activeSessionId;
    if (!activeSessionId) return null;
    set({ traceLoadingSpanId: spanId });
    try {
      const res = await get().client.call("trace.getSpanPayload", {
        sessionId: activeSessionId,
        spanId
      });
      set((s) => ({
        tracePayloadsBySpanId: {
          ...s.tracePayloadsBySpanId,
          [spanId]: res.payload
        },
        traceLoadingSpanId: s.traceLoadingSpanId === spanId ? null : s.traceLoadingSpanId
      }));
      return res.payload;
    } catch {
      set((s) => ({
        traceLoadingSpanId: s.traceLoadingSpanId === spanId ? null : s.traceLoadingSpanId
      }));
      return null;
    }
  },

  loadTraceStorageStats: async () => {
    try {
      const stats = await get().client.call("trace.stats", {});
      set({ traceStorageStats: stats });
    } catch {
      // 忽略不支持 trace.stats 的旧守护进程
    }
  },

  clearTracePayloads: async () => {
    const res = await get().client.call("trace.clearPayloads", {});
    set({ tracePayloadsBySpanId: {} });
    await get().loadTraceStorageStats();
    const activeRun = get().selectedTraceRunId;
    if (activeRun) {
      await get().selectTraceRun(activeRun);
    }
    const clearedMb = (res.freedBytes / (1024 * 1024)).toFixed(2);
    get().showToast(
      res.clearedSpans > 0
        ? `已清理 ${res.clearedSpans} 条详细追踪记录，释放 ${clearedMb} MB 空间`
        : "当前没有可清理的详细追踪记录"
    );
  },

  syncSessionTerminals: async (sessionId: string) => {
    if (!sessionId) return;
    const existingTabs = get().terminalTabsBySession[sessionId];
    if (existingTabs && existingTabs.length > 0) {
      const currentActive = get().activeTerminalIdBySession[sessionId];
      if (!currentActive || !existingTabs.some((t) => t.id === currentActive)) {
        set((s) => ({
          activeTerminalIdBySession: {
            ...s.activeTerminalIdBySession,
            [sessionId]: existingTabs[0]!.id
          }
        }));
      }
      return;
    }

    const client = get().client;
    if (typeof client?.call !== "function") {
      get().createTerminalTab(sessionId);
      return;
    }

    if (syncingTerminalSessions.has(sessionId)) return;
    syncingTerminalSessions.add(sessionId);
    const startEpoch = serverEpoch;
    try {
      const remote = await client.call("terminal.list", { sessionId }).catch(() => []);
      if (startEpoch !== serverEpoch) return;
      const latestTabs = get().terminalTabsBySession[sessionId];
      if (latestTabs && latestTabs.length > 0) return;

      if (Array.isArray(remote) && remote.length > 0) {
        const restored: TerminalTabItem[] = remote.map((item) => ({
          id: item.terminalId,
          title: item.title,
          status: "connecting",
          reconnectNonce: 0
        }));
        set((s) => ({
          terminalTabsBySession: {
            ...s.terminalTabsBySession,
            [sessionId]: restored
          },
          activeTerminalIdBySession: {
            ...s.activeTerminalIdBySession,
            [sessionId]: restored[0]!.id
          }
        }));
        return;
      }

      get().createTerminalTab(sessionId);
    } finally {
      syncingTerminalSessions.delete(sessionId);
    }
  },

  createTerminalTab: (sessionId: string, title?: string) => {
    const id = createTerminalTabId();
    set((s) => {
      const existing = s.terminalTabsBySession[sessionId] ?? [];
      const resolvedTitle = title?.trim() || nextTerminalTabTitle(existing);
      const nextTab: TerminalTabItem = {
        id,
        title: resolvedTitle,
        status: "connecting",
        reconnectNonce: 0
      };
      return {
        terminalTabsBySession: {
          ...s.terminalTabsBySession,
          [sessionId]: [...existing, nextTab]
        },
        activeTerminalIdBySession: {
          ...s.activeTerminalIdBySession,
          [sessionId]: id
        }
      };
    });
    return id;
  },

  selectTerminalTab: (sessionId: string, terminalId: string) =>
    set((s) => {
      const tabs = s.terminalTabsBySession[sessionId];
      if (!tabs || !tabs.some((t) => t.id === terminalId)) return {};
      return {
        activeTerminalIdBySession: {
          ...s.activeTerminalIdBySession,
          [sessionId]: terminalId
        }
      };
    }),

  renameTerminalTab: async (sessionId: string, terminalId: string, title: string) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    set((s) => {
      const tabs = s.terminalTabsBySession[sessionId];
      if (!tabs) return {};
      return {
        terminalTabsBySession: {
          ...s.terminalTabsBySession,
          [sessionId]: tabs.map((t) => (t.id === terminalId ? { ...t, title: trimmed } : t))
        }
      };
    });
    const client = get().client;
    if (typeof client?.call === "function") {
      await client.call("terminal.rename", { sessionId, terminalId, title: trimmed }).catch(() => {});
    }
  },

  closeTerminalTab: async (sessionId: string, terminalId: string) => {
    set((s) => {
      const tabs = s.terminalTabsBySession[sessionId] ?? [];
      const targetIndex = tabs.findIndex((t) => t.id === terminalId);
      if (targetIndex === -1) return {};
      const nextTabs = tabs.filter((t) => t.id !== terminalId);
      if (nextTabs.length === 0) {
        return {
          terminalTabsBySession: omitSessionKey(s.terminalTabsBySession, sessionId),
          activeTerminalIdBySession: omitSessionKey(s.activeTerminalIdBySession, sessionId),
          openPanels: s.openPanels.filter((p) => p !== "terminal")
        };
      }
      const prevActive = s.activeTerminalIdBySession[sessionId];
      const nextActive =
        prevActive === terminalId
          ? nextTabs[Math.min(targetIndex, nextTabs.length - 1)]!.id
          : prevActive && nextTabs.some((t) => t.id === prevActive)
            ? prevActive
            : nextTabs[0]!.id;
      return {
        terminalTabsBySession: {
          ...s.terminalTabsBySession,
          [sessionId]: nextTabs
        },
        activeTerminalIdBySession: {
          ...s.activeTerminalIdBySession,
          [sessionId]: nextActive
        }
      };
    });
    const client = get().client;
    if (typeof client?.call === "function") {
      await client.call("terminal.close", { sessionId, terminalId }).catch(() => ({ closed: false }));
    }
  },

  closeOtherTerminalTabs: async (sessionId: string, keepTerminalId: string) => {
    const existing = get().terminalTabsBySession[sessionId] ?? [];
    const toClose = existing.filter((t) => t.id !== keepTerminalId);
    if (toClose.length === 0) return;
    set((s) => {
      const tabs = s.terminalTabsBySession[sessionId] ?? [];
      const kept = tabs.filter((t) => t.id === keepTerminalId);
      if (kept.length === 0) return {};
      return {
        terminalTabsBySession: {
          ...s.terminalTabsBySession,
          [sessionId]: kept
        },
        activeTerminalIdBySession: {
          ...s.activeTerminalIdBySession,
          [sessionId]: keepTerminalId
        }
      };
    });
    const client = get().client;
    if (typeof client?.call === "function") {
      await Promise.allSettled(
        toClose.map((tab) => client.call("terminal.close", { sessionId, terminalId: tab.id }))
      );
    }
  },

  setTerminalTabStatus: (sessionId: string, terminalId: string, status: TerminalConnectionStatus) =>
    set((s) => {
      const tabs = s.terminalTabsBySession[sessionId];
      if (!tabs) return {};
      let changed = false;
      const nextTabs = tabs.map((t) => {
        if (t.id !== terminalId || t.status === status) return t;
        changed = true;
        return { ...t, status };
      });
      if (!changed) return {};
      return {
        terminalTabsBySession: {
          ...s.terminalTabsBySession,
          [sessionId]: nextTabs
        }
      };
    }),

  reconnectTerminalTab: (sessionId: string, terminalId: string) =>
    set((s) => {
      const tabs = s.terminalTabsBySession[sessionId];
      if (!tabs) return {};
      return {
        terminalTabsBySession: {
          ...s.terminalTabsBySession,
          [sessionId]: tabs.map((t) =>
            t.id === terminalId
              ? { ...t, status: "connecting" as const, reconnectNonce: t.reconnectNonce + 1 }
              : t
          )
        }
      };
    }),

  setModalOpen: (modal, open) => {
    if (open && modal !== "sideChat") {
      if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
    }
    switch (modal) {
      case "sideChat":
        if (open && isBotOrGroupSession(resolveActiveSession(get()))) {
          return;
        }
        set({
          sideChatOpen: open,
          ...(open ? {} : { sideChatModelWarning: false })
        });
        break;
      case "search":
        set({ searchModalOpen: open, ...(open ? { toastMessage: null } : {}) });
        break;
      case "customize":
        set({
          customizeModalOpen: open,
          customizeTargetBotId: null,
          ...(open ? { toastMessage: null } : {})
        });
        break;
      case "routines":
        set({ routinesModalOpen: open, ...(open ? { toastMessage: null } : {}) });
        if (open && get().connected) {
          void get()
            .client.call("routine.list")
            .then((routines) => {
              if (Array.isArray(routines)) {
                set({ routines });
              }
            })
            .catch(() => {});
        }
        break;
      case "settings":
        set({ settingsModalOpen: open, settingsFocusSection: null, ...(open ? { toastMessage: null } : {}) });
        if (open && get().connected) {
          void get().refreshSettings();
        }
        break;
    }
  },

  openSettings: (section) => {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    set({
      settingsModalOpen: true,
      settingsFocusSection: section ?? null,
      toastMessage: null
    });
    if (get().connected) {
      void get().refreshSettings();
    }
  },

  clearSettingsFocusSection: () => set({ settingsFocusSection: null }),

  openWorktreeCleanupModal: (session, mode) =>
    set({ worktreeCleanupModal: { session, mode } }),

  closeWorktreeCleanupModal: () => set({ worktreeCleanupModal: null }),

  openFilePreview: (target) => {
    const state = get();
    if (
      state.executionMode === "cloud" &&
      isBotOrGroupSession(resolveActiveSession(state))
    ) {
      set({
        imLibraryPreviewFile: target,
        imLibraryPreviewArtifactId: null,
        imRightPanelTab: "library",
        rightInspectorOpen: true,
        sideChatOpen: false
      });
      return;
    }
    set({ filePreviewTarget: target });
  },

  closeFilePreview: () => set({ filePreviewTarget: null }),

  setPendingSessionUseWorktree: (enabled: boolean) => set({ pendingSessionUseWorktree: enabled }),

  setPendingSessionIsEphemeral: (enabled: boolean) =>
    set((s) => ({
      pendingSessionIsEphemeral: enabled,
      ...(enabled
        ? {
            pendingSessionGroupId: null,
            pendingSessionUseWorktree: false,
            activePresetId: null
          }
        : {
            pendingSessionUseWorktree: isEnvironmentGitRepo(s.environment)
              ? Boolean(s.settings?.worktreePreferences?.defaultUseWorktree)
              : false
          })
    })),

  closeEphemeralSession: async () => {
    const startEpoch = serverEpoch;
    const { activeEphemeralSession, sessions, showToast } = get();
    selectSessionSeq += 1;
    sessionActionSeq += 1;
    sideChatReqSeq += 1;
    clearActiveSubscription();
    if (activeEphemeralSession) {
      await get()
        .client.call("session.delete", { sessionId: activeEphemeralSession.id })
        .catch(() => {});
    }
    if (startEpoch !== serverEpoch) return;
    set((s) => ({
      ...EMPTY_ACTIVE_SESSION_STATE,
      composerDraftEpoch: s.composerDraftEpoch + 1,
      pendingSessionIsEphemeral: false
    }));
    showToast("已结束临时会话并彻底清理本地记录");
    const fallback = sessions.find((item) => !item.isArchived && !item.isEphemeral);
    if (fallback) {
      try {
        await get().selectSession(fallback.id, false);
      } catch {
        // 回退会话加载失败时保持空画布
      }
    } else {
      void refreshBaselineContext(get, set);
    }
  },

  createNewSession: async (options) => {
    disposeActiveEphemeralSession(get, set);
    const startEpoch = serverEpoch;
    draftMaterializeSeq += 1;
    sessionActionSeq += 1;
    selectSessionSeq += 1;
    sideChatReqSeq += 1;
    inFlightOptimisticTurn = null;
    clearActiveSubscription();
    if (highlightMessageTimer) {
      clearTimeout(highlightMessageTimer);
      highlightMessageTimer = null;
    }

    const { client, presets, sessions, activeSessionId, environment, settings } =
      get();
    const isEphemeral = Boolean(options?.isEphemeral);
    const prevActiveSession = activeSessionId
      ? sessions.find((item) => item.id === activeSessionId)
      : undefined;
    const prevHadWorktree = Boolean(prevActiveSession?.worktree);
    const preset =
      !isEphemeral && options?.presetId
        ? presets.find((p) => p.id === options.presetId)
        : undefined;
    if (!isEphemeral && options?.presetId && !preset) {
      throw new Error("未找到指定的环境预设。");
    }
    const targetRoot = preset?.workspaceRoots.find((r) => Boolean(r && r.trim())) ?? null;
    const prevRoot = environment?.activeRoot ?? "";
    const defaultUseWorktree =
      !isEphemeral && isEnvironmentGitRepo(environment)
        ? (options?.useWorktree ?? Boolean(settings?.worktreePreferences?.defaultUseWorktree))
        : false;

    set((s) => ({
      sessionDrafts:
        s.activeSessionId && s.activeEphemeralSession?.id !== s.activeSessionId
          ? writeSessionDraft(s.sessionDrafts, s.activeSessionId, {
              inlineComments: s.inlineComments,
              pendingAttachments: s.pendingAttachments,
              composerText: s.composerText,
              replyTarget: s.composerReplyTarget
            })
          : s.sessionDrafts,
      ...EMPTY_ACTIVE_SESSION_STATE,
      composerDraftEpoch: s.composerDraftEpoch + 1,
      openPanels: s.browserAutoOpenedForTakeover
        ? s.openPanels.filter((p) => p !== "browser")
        : s.openPanels,
      browserAutoOpenedForTakeover: false,
      pendingSessionGroupId: isEphemeral ? null : (options?.groupId ?? null),
      pendingSessionPermissionMode: preset?.permissionMode ?? null,
      pendingSessionWorkspaceRoot: targetRoot,
      pendingSessionUseWorktree: defaultUseWorktree,
      pendingSessionIsEphemeral: isEphemeral,
      activePresetId: preset?.id ?? null
    }));

    if (preset) {
      const rootChanged =
        Boolean(targetRoot) &&
        prevRoot.replaceAll("\\", "/") !== targetRoot!.replaceAll("\\", "/");
      if (rootChanged) {
        const mountedEnv = await client.call("workspace.mount", {
          rootPath: targetRoot!
        });
        const [tree, skills, memories, latestSettings] = await Promise.all([
          client.call("workspace.tree", { maxDepth: 3 }),
          client.call("skills.list"),
          client.call("memories.list"),
          client.call("settings.get").catch(() => null)
        ]);
        if (startEpoch !== serverEpoch || get().activeSessionId !== null) return;
        const mountedPresetRoot = mountedEnv.gitRepoRoot || mountedEnv.activeRoot || targetRoot;
        set((s) => ({
          environment: mountedEnv,
          workspaceTree: tree,
          skills,
          memories,
          ...(latestSettings && Array.isArray(latestSettings.mcpServers)
            ? { settings: latestSettings }
            : {}),
          recentWorkspaceRoots: mergeRecentWorkspaceRoots(
            s.recentWorkspaceRoots,
            mountedPresetRoot ? [mountedPresetRoot] : []
          ),
          pendingSessionUseWorktree: isEnvironmentGitRepo(mountedEnv)
            ? (options?.useWorktree ?? Boolean((latestSettings ?? settings)?.worktreePreferences?.defaultUseWorktree))
            : false
        }));
      }
      await syncPresetMcpConnectors(get, set, preset);
      if (startEpoch !== serverEpoch || get().activeSessionId !== null) return;
      set({
        activePresetId: preset.id,
        pendingSessionPermissionMode: preset.permissionMode,
        pendingSessionWorkspaceRoot: targetRoot
      });
      get().showToast(`已按环境预设「${preset.name}」新建对话`);
    } else if (prevHadWorktree) {
      try {
        const [baseEnv, baseTree] = await Promise.all([
          client.call("workspace.env"),
          client.call("workspace.tree", { maxDepth: 3 })
        ]);
        if (startEpoch === serverEpoch && get().activeSessionId === null) {
          set((s) => ({
            environment: baseEnv,
            workspaceTree: Array.isArray(baseTree) ? baseTree : s.workspaceTree,
            pendingSessionUseWorktree: isEnvironmentGitRepo(baseEnv)
              ? (options?.useWorktree ??
                Boolean(s.settings?.worktreePreferences?.defaultUseWorktree))
              : false
          }));
        }
      } catch {
        // 忽略离线或测试 mock 环境下的基础工作区还原失败
      }
    }

    if (startEpoch === serverEpoch && get().activeSessionId === null) {
      await refreshBaselineContext(get, set);
    }
  },

  selectSession: async (
    sessionId: string,
    pushHistory = true,
    locateTarget?: SessionLocateTarget,
    options?: { backgroundRevalidate?: boolean }
  ) => {
    const reqSeq = ++selectSessionSeq;
    draftMaterializeSeq += 1;
    sessionActionSeq += 1;
    const startEpoch = serverEpoch;
    const { client } = get();
    clearActiveSubscription();
    notifiedInterruptForRun.delete(sessionId);

    const prevEphemeral = get().activeEphemeralSession;
    if (prevEphemeral && prevEphemeral.id !== sessionId) {
      set({ activeEphemeralSession: null });
      void client.call("session.delete", { sessionId: prevEphemeral.id }).catch(() => {});
    }

    const prevActiveSession = resolveActiveSession(get());
    const prevWorktreePath = prevActiveSession?.worktree?.path;
    const preSelectState = get();
    const isBackgroundRevalidate = Boolean(
      options?.backgroundRevalidate && preSelectState.activeSessionId === sessionId
    );
    const isMaterializingOptimisticTurn =
      inFlightOptimisticTurn !== null &&
      inFlightOptimisticTurn.epoch === startEpoch &&
      (inFlightOptimisticTurn.targetSessionId === null ||
        inFlightOptimisticTurn.targetSessionId === sessionId);
    const shouldShowDetailLoading =
      !isBackgroundRevalidate &&
      !isMaterializingOptimisticTurn &&
      (preSelectState.activeSessionId !== sessionId ||
        preSelectState.messages.length === 0 ||
        Boolean(preSelectState.sessionLoadError));
    if (shouldShowDetailLoading || (preSelectState.executionMode === "cloud" && !isBackgroundRevalidate)) {
      set((s) => ({
        ...(shouldShowDetailLoading
          ? {
              loadingSessionId: sessionId,
              sessionLoadError: null,
              ...buildComposerDraftSwitchPatch(s, sessionId, {
                targetIsEphemeral:
                  s.pendingSessionIsEphemeral && s.activeEphemeralSession?.id === sessionId
              })
            }
          : {}),
        ...(s.executionMode === "cloud" && !isBackgroundRevalidate
          ? {
              sessionSyncById: {
                ...s.sessionSyncById,
                [sessionId]: {
                  ...s.sessionSyncById[sessionId],
                  origin: s.sessionSyncById[sessionId]?.origin ?? "cloud",
                  syncStatus: s.cloudSyncStatus === "offline" ? "offline" : "synced",
                  errorMessage: undefined
                }
              }
            }
          : {})
      }));
    }
    let detail: SessionDetail;
    try {
      detail = await client.call("session.get", { sessionId });
    } catch (err) {
      if (reqSeq !== selectSessionSeq || startEpoch !== serverEpoch) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      const isCloudMode = get().executionMode === "cloud";
      const offlineNow =
        get().cloudSyncStatus === "offline" ||
        (typeof navigator !== "undefined" && navigator.onLine === false);
      const nextSyncStatus: SessionSyncStatus = offlineNow ? "offline" : "error";
      if (isBackgroundRevalidate) {
        set((s) => ({
          loadingSessionId: null,
          isShowingCachedBucket: false,
          ...(isCloudMode
            ? {
                cloudSyncStatus: nextSyncStatus,
                cloudSyncError: errMsg,
                dismissedSyncBannerSessionId: null,
                sessionSyncById: {
                  ...s.sessionSyncById,
                  [sessionId]: {
                    ...s.sessionSyncById[sessionId],
                    origin: s.sessionSyncById[sessionId]?.origin ?? "cloud",
                    syncStatus: nextSyncStatus,
                    errorMessage: errMsg
                  }
                }
              }
            : {
                backgroundRefreshError: { sessionId, message: errMsg }
              })
        }));
        return;
      }
      set((s) => ({
        loadingSessionId: null,
        sessionLoadError: { sessionId, message: errMsg },
        ...(s.composerDraftSessionId === sessionId && s.activeSessionId !== sessionId
          ? buildComposerDraftSwitchPatch(s, s.activeSessionId)
          : {}),
        ...(isCloudMode
          ? {
              cloudSyncStatus: nextSyncStatus,
              cloudSyncError: errMsg,
              dismissedSyncBannerSessionId: null,
              sessionSyncById: {
                ...s.sessionSyncById,
                [sessionId]: {
                  ...s.sessionSyncById[sessionId],
                  origin: s.sessionSyncById[sessionId]?.origin ?? "cloud",
                  syncStatus: nextSyncStatus,
                  errorMessage: errMsg
                }
              }
            }
          : {})
      }));
      get().showToast(
        isCloudMode ? `无法加载云端会话：${errMsg}` : `加载会话失败：${errMsg}`
      );
      return;
    }
    if (reqSeq !== selectSessionSeq || startEpoch !== serverEpoch) return;
    const syncedAtNow = new Date().toISOString();
    const isEphemeralTarget = Boolean(detail.session.isEphemeral);
    const nextWorktreePath = detail.session.worktree?.path;

    const { navHistory, navCursor } = get();
    const built = buildMessagesFromEvents(detail.events, detail.session.status);

    let nextHistory = navHistory;
    let nextCursor = navCursor;
    if (!isEphemeralTarget && pushHistory && navHistory[navCursor] !== sessionId) {
      nextHistory = [...navHistory.slice(0, navCursor + 1), sessionId];
      nextCursor = nextHistory.length - 1;
    }

    const wasUnread =
      !isEphemeralTarget &&
      (detail.session.isUnread ||
        get().sessions.find((s) => s.id === sessionId)?.isUnread === true);

    const visibleDetailArtifacts = filterFinalArtifacts(detail.artifacts);
    const visibleDetailLibraryFiles = Array.isArray(detail.libraryFiles)
      ? collapseLatestFinalFiles(detail.libraryFiles)
      : [];

    const locatedArtifactId =
      locateTarget?.artifactId &&
      visibleDetailArtifacts.some((a) => a.artifactId === locateTarget.artifactId)
        ? locateTarget.artifactId
        : null;
    const nextActiveArtifactId =
      locatedArtifactId ??
      visibleDetailArtifacts[visibleDetailArtifacts.length - 1]?.artifactId ??
      null;

    const nextPendingSearchTarget: PendingSearchLocateState | null = locateTarget
      ? { ...locateTarget, sessionId, seq: ++searchLocateSeq }
      : null;
    if (highlightMessageTimer) {
      clearTimeout(highlightMessageTimer);
      highlightMessageTimer = null;
    }

    // 切换或刷新会话时递增 Side Chat 请求序号，使在途旧请求失效并解除新会话锁定
    sideChatReqSeq += 1;

    set((s) => {
      const isSameSession = s.activeSessionId === sessionId;
      const draftAlreadySwitched = resolveCurrentDraftOwnerId(s) === sessionId;
      let nextDrafts = s.sessionDrafts;
      if (draftAlreadySwitched) {
        if (!isEphemeralTarget) {
          nextDrafts = writeSessionDraft(nextDrafts, sessionId, {
            inlineComments: s.inlineComments,
            pendingAttachments: s.pendingAttachments,
            composerText: s.composerText,
            replyTarget: s.composerReplyTarget
          });
        }
      } else {
        const outgoingOwnerId = resolveCurrentDraftOwnerId(s);
        const prevWasEphemeral = prevEphemeral?.id === outgoingOwnerId;
        if (!isSameSession && outgoingOwnerId && !prevWasEphemeral) {
          nextDrafts = writeSessionDraft(nextDrafts, outgoingOwnerId, {
            inlineComments: s.inlineComments,
            pendingAttachments: s.pendingAttachments,
            composerText: s.composerText,
            replyTarget: s.composerReplyTarget
          });
        }
      }

      const targetDraft: SessionDraftState = isEphemeralTarget
        ? { inlineComments: [], pendingAttachments: [], composerText: "", replyTarget: null }
        : draftAlreadySwitched || isSameSession
          ? {
              inlineComments: s.inlineComments,
              pendingAttachments: s.pendingAttachments,
              composerText: s.composerText,
              replyTarget: s.composerReplyTarget
            }
          : (nextDrafts[sessionId] ?? {
              inlineComments: [],
              pendingAttachments: [],
              composerText: "",
              replyTarget: null
            });

      if (!draftAlreadySwitched && isSameSession && !isEphemeralTarget) {
        nextDrafts = writeSessionDraft(nextDrafts, sessionId, targetDraft);
      }

      const nextActiveDiffId =
        isSameSession &&
        s.activeDiffId &&
        detail.diffs.some((d) => d.diffId === s.activeDiffId)
          ? s.activeDiffId
          : null;

      const preserveOptimisticTurn =
        inFlightOptimisticTurn !== null &&
        inFlightOptimisticTurn.epoch === startEpoch &&
        (inFlightOptimisticTurn.targetSessionId === null ||
          inFlightOptimisticTurn.targetSessionId === sessionId) &&
        built.messages.length === 0;
      if (preserveOptimisticTurn && inFlightOptimisticTurn) {
        inFlightOptimisticTurn.targetSessionId = sessionId;
      } else if (
        inFlightOptimisticTurn &&
        inFlightOptimisticTurn.targetSessionId !== null &&
        inFlightOptimisticTurn.targetSessionId !== sessionId
      ) {
        inFlightOptimisticTurn = null;
      }

      const isImTarget = isBotOrGroupSession(detail.session);
      const isTakeoverSession =
        !isImTarget &&
        (built.pendingInterrupt?.kind === "takeover" ||
          detail.session.status === "awaiting_takeover");
      const sameTakeoverInterrupt =
        isSameSession &&
        isTakeoverSession &&
        (built.pendingInterrupt?.kind === "takeover"
          ? s.pendingInterrupt?.kind === "takeover" &&
            s.pendingInterrupt.interruptId === built.pendingInterrupt.interruptId
          : s.activeSessionStatus === "awaiting_takeover");
      const wasBrowserVisible =
        s.activeArtifactId === null && s.openPanels.includes("browser");
      const preserveCollapsedTakeover =
        sameTakeoverInterrupt && !wasBrowserVisible;
      const resolvedNextArtifactId = isImTarget
        ? null
        : isTakeoverSession && !preserveCollapsedTakeover
          ? null
          : nextActiveArtifactId;
      const nextImLibraryPreviewArtifactId = isImTarget
        ? locatedArtifactId ??
          (isSameSession &&
          s.imLibraryPreviewArtifactId &&
          visibleDetailArtifacts.some((a) => a.artifactId === s.imLibraryPreviewArtifactId)
            ? s.imLibraryPreviewArtifactId
            : null)
        : null;
      const nextImLibraryPreviewFile =
        isImTarget && !locatedArtifactId && isSameSession ? s.imLibraryPreviewFile : null;
      const nextOpenPanels = isImTarget
        ? []
        : isTakeoverSession
          ? preserveCollapsedTakeover
            ? s.openPanels
            : [...stripRightSplitPanels(s.openPanels), "browser" as AuxPanelKind]
          : resolvedNextArtifactId
            ? stripRightSplitPanels(s.openPanels)
            : s.browserAutoOpenedForTakeover
              ? s.openPanels.filter((p) => p !== "browser")
              : s.openPanels;
      const nextAutoOpenedForTakeover = isImTarget
        ? false
        : isTakeoverSession
          ? (isSameSession ? s.browserAutoOpenedForTakeover : false) ||
            (!preserveCollapsedTakeover && !wasBrowserVisible)
          : false;

      return {
        activeSessionId: sessionId,
        loadingSessionId: null,
        sessionLoadError: null,
        backgroundRefreshError: null,
        isShowingCachedBucket: false,
        activeEphemeralSession: isEphemeralTarget ? detail.session : null,
        activeSessionStatus: detail.session.status,
        activeEvents: detail.events,
        checkpoints: detail.checkpoints ?? built.checkpoints,
        pendingSessionReasoningEffort: null,
        pendingSessionGroupId: null,
        pendingSessionPermissionMode: null,
        pendingSessionWorkspaceRoot: null,
        pendingSessionUseWorktree: false,
        pendingSessionIsEphemeral: false,
        messages:
          preserveOptimisticTurn && inFlightOptimisticTurn
            ? [inFlightOptimisticTurn.userMsg, inFlightOptimisticTurn.astMsg]
            : built.messages,
        pendingAttachments: targetDraft.pendingAttachments,
        todos: detail.todos,
        diffs: detail.diffs,
        artifacts: visibleDetailArtifacts,
        contextSnapshot: detail.context ?? null,
        compactions: built.compactions,
        sessionUsage: detail.usage ?? built.sessionUsage,
        environment: detail.environment ?? s.environment,
        recentWorkspaceRoots: (() => {
          const selectedRoot =
            detail.session.worktree?.repoRoot ??
            detail.environment?.gitRepoRoot ??
            detail.environment?.activeRoot ??
            detail.session.workspaceRoot;
          return selectedRoot
            ? mergeRecentWorkspaceRoots(s.recentWorkspaceRoots, [selectedRoot])
            : s.recentWorkspaceRoots;
        })(),
        pendingInterrupt:
          preserveCollapsedTakeover &&
          built.pendingInterrupt?.kind === "takeover" &&
          isControlCenterVncUrl(built.pendingInterrupt.vncUrl)
            ? { ...built.pendingInterrupt, vncUrl: undefined }
            : built.pendingInterrupt,
        sessionTickets: Array.isArray(detail.tickets) ? detail.tickets : built.sessionTickets,
        pendingBotAttentions: Array.isArray(detail.pendingAttentions)
          ? detail.pendingAttentions
          : built.pendingBotAttentions,
        botRouterStates:
          built.botRouterStates.length > 0
            ? built.botRouterStates
            : isSameSession
              ? s.botRouterStates.filter((a) => a.optimistic)
              : [],
        ...(isSameSession
          ? {}
          : {
              dismissedAttentionIds: {},
              activeThreadRootId: null,
              activeThreadRootEvent: null,
              activeThreadEvents: [],
              activeThreadTickets: [],
              activeThreadLoading: false,
              selectedTicketDetail: null,
              selectedTicketLoading: false
            }),
        interruptSubmitting: false,
        interruptError: null,
        takeoverVncBaseUrl:
          built.pendingInterrupt?.kind === "takeover" &&
          isControlCenterVncUrl(built.pendingInterrupt.vncUrl)
            ? stripVncTicketParam(built.pendingInterrupt.vncUrl)
            : null,
        takeoverVncConnecting: false,
        takeoverVncDisconnected: false,
        takeoverVncError: null,
        desktopVncUrl: isSameSession ? s.desktopVncUrl : null,
        desktopVncConnecting: isSameSession ? s.desktopVncConnecting : false,
        desktopVncError: isSameSession ? s.desktopVncError : null,
        sessionError: built.sessionError,
        mcpWarnings: built.mcpWarnings,
        activeSessionControl: detail.session.control ?? built.latestControl ?? null,
        sessionControlTakenOverBy: null,
        takingOverControl: false,
        composerDraftSessionId: sessionId,
        ...(draftAlreadySwitched
          ? {}
          : {
              inlineComments: targetDraft.inlineComments,
              composerText: targetDraft.composerText ?? "",
              composerReplyTarget: targetDraft.replyTarget ?? null,
              composerDraftEpoch: isSameSession ? s.composerDraftEpoch : s.composerDraftEpoch + 1
            }),
        sessionDrafts: nextDrafts,
        lastSeenSeq: built.lastSeq,
        activeArtifactId: resolvedNextArtifactId,
        activeArtifactFile: !isImTarget && isSameSession && !resolvedNextArtifactId ? s.activeArtifactFile : null,
        imLibraryPreviewArtifactId: nextImLibraryPreviewArtifactId,
        imLibraryPreviewFile: nextImLibraryPreviewFile,
        activeDiffId: nextActiveDiffId,
        activePresetId: isSameSession ? s.activePresetId : null,
        pendingSearchTarget: nextPendingSearchTarget,
        highlightedMessageId: null,
        filePreviewTarget: !isImTarget && isSameSession ? s.filePreviewTarget : null,
        activeSessionBotProfile: detail.botProfile
          ? { sessionId, ...detail.botProfile }
          : null,
        sessionLibraryFiles: visibleDetailLibraryFiles,
        sessionLibrarySessionId: sessionId,
        imRightPanelTab:
          isImTarget && locatedArtifactId
            ? "library"
            : isSameSession
              ? detail.session.kind === "group"
                ? s.imRightPanelTab
                : detail.session.kind === "user_dm"
                  ? s.imRightPanelTab === "details" || s.imRightPanelTab === "library"
                    ? s.imRightPanelTab
                    : "details"
                  : s.imRightPanelTab !== "members"
                    ? s.imRightPanelTab
                    : "details"
              : "details",
        ...(isImTarget && locatedArtifactId ? { rightInspectorOpen: true } : {}),
        openPanels: nextOpenPanels,
        browserAutoOpenedForTakeover: nextAutoOpenedForTakeover,
        ...(isTakeoverSession
          ? {
              takeoverSurface:
                built.pendingInterrupt?.kind === "takeover" &&
                built.pendingInterrupt.target === "desktop"
                  ? ("desktop" as const)
                  : ("browser" as const)
            }
          : {}),
        sideChatMessages: [],
        sideChatLoading: false,
        sideChatModelWarning: false,
        traceRuns: isSameSession ? s.traceRuns : [],
        traceSpansByRunId: isSameSession ? s.traceSpansByRunId : {},
        tracePayloadsBySpanId: isSameSession ? s.tracePayloadsBySpanId : {},
        selectedTraceRunId: isSameSession ? s.selectedTraceRunId : null,
        traceLoadingRunId: null,
        traceLoadingSpanId: null,
        navHistory: nextHistory,
        navCursor: nextCursor,
        cloudSyncStatus:
          (s.cloudSyncStatus === "offline" ||
            (typeof navigator !== "undefined" && navigator.onLine === false)) &&
          s.executionMode === "cloud"
            ? "offline"
            : "synced",
        cloudSyncError: s.cloudSyncStatus === "offline" ? s.cloudSyncError : null,
        lastCloudSyncedAt:
          s.executionMode === "cloud" ? syncedAtNow : s.lastCloudSyncedAt,
        sessionSyncById: {
          ...s.sessionSyncById,
          [sessionId]: {
            ...s.sessionSyncById[sessionId],
            origin:
              s.sessionSyncById[sessionId]?.origin ??
              (s.executionMode === "cloud" ? "cloud" : "local"),
            syncStatus:
              s.sessionSyncConflict?.sessionId === sessionId
                ? "conflict"
                : (s.cloudSyncStatus === "offline" ||
                      (typeof navigator !== "undefined" && navigator.onLine === false)) &&
                    s.executionMode === "cloud"
                  ? "offline"
                  : "synced",
            lastSyncedAt: syncedAtNow,
            errorMessage: undefined
          }
        },
        sessions: (() => {
          let found = false;
          const mapped = s.sessions.map((item) => {
            if (item.id !== sessionId) return item;
            found = true;
            return {
              ...item,
              status: detail.session.status,
              title: detail.session.title,
              ...(detail.session.kind ? { kind: detail.session.kind } : {}),
              ...(detail.session.botId ? { botId: detail.session.botId } : {}),
              ...(detail.session.lastMessagePreview !== undefined
                ? { lastMessagePreview: detail.session.lastMessagePreview }
                : {}),
              ...(detail.session.participants ? { participants: detail.session.participants } : {}),
              ...(detail.session.readOnly ? { readOnly: true } : { readOnly: undefined }),
              workspaceRoot: detail.session.workspaceRoot,
              updatedAt: detail.session.updatedAt,
              ...(detail.session.control ? { control: detail.session.control } : {}),
              isUnread: wasUnread ? false : item.isUnread,
              ...(detail.session.isMuted !== undefined ? { isMuted: detail.session.isMuted } : {}),
              worktree: detail.session.worktree
            };
          });
          if (!found && !isEphemeralTarget) {
            return [
              {
                ...detail.session,
                ...(wasUnread ? { isUnread: false } : {})
              },
              ...mapped
            ];
          }
          return mapped;
        })()
      };
    });

    if (prevWorktreePath !== nextWorktreePath) {
      void get().refreshWorkspaceTree();
    }
    void get().loadTraceRuns(sessionId);

    if (wasUnread) {
      void client.call("session.update", { sessionId, isUnread: false }).catch(() => {});
    }

    clearActiveSubscription();
    activeUnsub = client.subscribe(sessionId, built.lastSeq, (env) => {
      get().applyEventEnvelope(env);
    });
    if (built.pendingInterrupt?.kind === "takeover" && get().openPanels.includes("browser")) {
      void resolveTakeoverVncUrlIfNeeded(get, set, built.pendingInterrupt);
    }
    if (!isEphemeralTarget) {
      syncCurrentBucketMetaToCache(get());
      persistCloudLastActiveSession(get, set, sessionId, {
        force: prevActiveSession?.id !== sessionId
      });
    }
  },

  searchSessions: async (params: SessionSearchParams): Promise<SessionSearchResponse> => {
    const { client } = get();
    return client.call("session.search", params);
  },

  clearPendingSearchTarget: () => set({ pendingSearchTarget: null }),

  highlightMessageTemporarily: (messageId: string) => {
    if (highlightMessageTimer) {
      clearTimeout(highlightMessageTimer);
    }
    set({ highlightedMessageId: messageId });
    highlightMessageTimer = setTimeout(() => {
      highlightMessageTimer = null;
      if (get().highlightedMessageId === messageId) {
        set({ highlightedMessageId: null });
      }
    }, 3000);
  },

  toggleSessionUnread: async (sessionId: string) => {
    const { client, sessions, showToast } = get();
    const target = sessions.find((s) => s.id === sessionId);
    if (!target) return;
    const nextUnread = !target.isUnread;
    const updated = await client.call("session.update", {
      sessionId,
      isUnread: nextUnread
    });
    set((s) => ({
      sessions: s.sessions.map((item) => (item.id === sessionId ? updated : item))
    }));
    syncCurrentBucketMetaToCache(get());
    showToast(nextUnread ? "已标记为未读" : "已标记为已读");
  },

  toggleSessionPin: async (sessionId: string) => {
    const { client, sessions, showToast } = get();
    const target = sessions.find((s) => s.id === sessionId);
    if (!target) return;
    const nextPinned = !target.isPinned;
    const updated = await client.call("session.update", {
      sessionId,
      isPinned: nextPinned
    });
    set((s) => ({
      sessions: s.sessions.map((item) => (item.id === sessionId ? updated : item))
    }));
    syncCurrentBucketMetaToCache(get());
    showToast(nextPinned ? "已置顶对话" : "已取消置顶");
  },

  toggleSessionMute: async (sessionId: string) => {
    const { client, sessions, showToast } = get();
    const target = sessions.find((s) => s.id === sessionId);
    if (!target || !isBotOrGroupSession(target)) return;
    const nextMuted = !target.isMuted;
    const updated = await client.call("session.update", {
      sessionId,
      isMuted: nextMuted
    });
    set((s) => ({
      sessions: s.sessions.map((item) => (item.id === sessionId ? updated : item))
    }));
    syncCurrentBucketMetaToCache(get());
    showToast(nextMuted ? "已开启免打扰" : "已关闭免打扰");
  },

  renameSession: async (sessionId: string, title: string) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    const { client, sessions, showToast } = get();
    const target = sessions.find((s) => s.id === sessionId);
    if (target?.kind === "bot_dm" || target?.kind === "user_dm") return;
    if (target && target.title === trimmed) return;
    const updated = await client.call("session.update", {
      sessionId,
      title: trimmed
    });
    set((s) => ({
      sessions: s.sessions.map((item) => (item.id === sessionId ? updated : item))
    }));
    syncCurrentBucketMetaToCache(get());
    showToast("已重命名对话");
  },

  moveSessionToGroup: async (sessionId: string, groupId: string | null) => {
    const { client, sessionGroups, sessions, activeSessionId, showToast } = get();
    const target = sessions.find((s) => s.id === sessionId);
    if (target && isBotOrGroupSession(target) && groupId !== null) {
      showToast("Bot 私聊与群聊不能加入会话分组");
      return;
    }
    const updated = await client.call("session.update", {
      sessionId,
      groupId
    });
    set((s) => ({
      sessions: s.sessions.map((item) => (item.id === sessionId ? updated : item))
    }));
    syncCurrentBucketMetaToCache(get());
    if (activeSessionId === sessionId && !isBotOrGroupSession(updated)) {
      void refreshBaselineContext(get, set);
    }
    if (groupId) {
      const grp = sessionGroups.find((g) => g.id === groupId);
      showToast(grp ? `已移动到分组「${grp.name}」` : "已移动到分组");
    } else {
      showToast("已移出分组");
    }
  },

  toggleSessionArchive: async (
    sessionId: string,
    options?: {
      cleanupWorktree?: boolean;
      forceCleanupWorktree?: boolean;
      deleteWorktreeBranch?: boolean;
    }
  ) => {
    const { client, sessions, activeSessionId, showToast } = get();
    const target = sessions.find((s) => s.id === sessionId);
    if (!target) return;
    const nextArchived = !target.isArchived;
    if (nextArchived && options?.cleanupWorktree && target.worktree) {
      await get().cleanupSessionWorktree({
        sessionId,
        force: options.forceCleanupWorktree,
        deleteBranch: options.deleteWorktreeBranch
      });
    }
    const updated = await client.call("session.update", {
      sessionId,
      isArchived: nextArchived
    });
    const nextSessions = get().sessions.map((item) => (item.id === sessionId ? updated : item));
    set({ sessions: nextSessions });
    syncCurrentBucketMetaToCache(get());
    showToast(nextArchived ? "已归档对话" : "已取消归档");

    if (nextArchived && activeSessionId === sessionId) {
      const fallback = nextSessions.find((item) => !item.isArchived && item.id !== sessionId);
      if (fallback) {
        await get().selectSession(fallback.id, true);
      } else {
        selectSessionSeq += 1;
        sessionActionSeq += 1;
        sideChatReqSeq += 1;
        clearActiveSubscription();
        set((s) => ({
          ...EMPTY_ACTIVE_SESSION_STATE,
          composerDraftEpoch: s.composerDraftEpoch + 1,
          sessionDrafts: writeSessionDraft(s.sessionDrafts, sessionId, {
            inlineComments: s.inlineComments,
            pendingAttachments: s.pendingAttachments,
            composerText: s.composerText,
            replyTarget: s.composerReplyTarget
          })
        }));
        syncCurrentBucketMetaToCache(get());
        if (target.worktree) {
          void Promise.all([
            client.call("workspace.env"),
            client.call("workspace.tree", { maxDepth: 3 })
          ])
            .then(([baseEnv, baseTree]) => {
              if (get().activeSessionId === null) {
                set((s) => ({
                  environment: baseEnv,
                  workspaceTree: Array.isArray(baseTree) ? baseTree : s.workspaceTree
                }));
              }
            })
            .catch(() => {});
        }
        void refreshBaselineContext(get, set);
      }
    }
  },

  deleteSession: async (
    sessionId: string,
    options?: {
      removeWorktree?: boolean;
      forceRemoveWorktree?: boolean;
      deleteWorktreeBranch?: boolean;
    }
  ): Promise<boolean> => {
    const startEpoch = serverEpoch;
    sessionActionSeq += 1;
    const { client, showToast, sessions } = get();
    const targetSession = sessions.find((item) => item.id === sessionId);
    if (get().activeSessionId === sessionId) {
      clearActiveSubscription();
    }
    const hasWorktreeOpts =
      options !== undefined &&
      (options.removeWorktree !== undefined ||
        options.forceRemoveWorktree !== undefined ||
        options.deleteWorktreeBranch !== undefined);
    let deleteRes:
      | { deleted?: boolean; worktreeRemoved?: boolean; worktreeError?: string }
      | undefined;
    try {
      deleteRes = await client.call(
        "session.delete",
        hasWorktreeOpts
          ? {
              sessionId,
              removeWorktree: options?.removeWorktree ?? false,
              forceRemoveWorktree: options?.forceRemoveWorktree ?? false,
              deleteWorktreeBranch: options?.deleteWorktreeBranch ?? false
            }
          : { sessionId }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(targetSession?.kind === "group" ? `解散群聊失败：${msg}` : `删除对话失败：${msg}`);
      return false;
    }
    if (deleteRes && deleteRes.deleted === false) {
      showToast(
        deleteRes.worktreeError
          ? `删除对话失败：${deleteRes.worktreeError}`
          : targetSession?.kind === "group"
            ? "解散群聊失败"
            : "删除对话失败"
      );
      return false;
    }
    if (startEpoch !== serverEpoch) return false;
    if (activeInitTracking && activeInitTracking.epoch === startEpoch) {
      activeInitTracking.deleted.add(sessionId);
      activeInitTracking.created.delete(sessionId);
    }

    const { activeSessionId, navHistory, navCursor, sessions: prevSessions } = get();
    const nextSessions = prevSessions.filter((item) => item.id !== sessionId);

    // 同步清理导航栈并维持当前游标对齐
    let removedBeforeOrAtCursor = 0;
    const filteredHistory: string[] = [];
    navHistory.forEach((id, idx) => {
      if (id === sessionId) {
        if (idx <= navCursor) removedBeforeOrAtCursor += 1;
      } else {
        filteredHistory.push(id);
      }
    });
    const nextCursor =
      filteredHistory.length === 0
        ? -1
        : Math.max(0, Math.min(navCursor - removedBeforeOrAtCursor, filteredHistory.length - 1));

    const deletingActive = activeSessionId === sessionId;
    if (deletingActive) {
      selectSessionSeq += 1;
      sideChatReqSeq += 1;
      clearActiveSubscription();
    }

    set((s) => ({
      sessions: nextSessions,
      navHistory: filteredHistory,
      navCursor: nextCursor,
      sessionDrafts: removeSessionDraft(s.sessionDrafts, sessionId),
      terminalTabsBySession: omitSessionKey(s.terminalTabsBySession, sessionId),
      activeTerminalIdBySession: omitSessionKey(s.activeTerminalIdBySession, sessionId),
      ...(deletingActive
        ? {
            ...EMPTY_ACTIVE_SESSION_STATE,
            composerDraftEpoch: s.composerDraftEpoch + 1
          }
        : {})
    }));
    syncCurrentBucketMetaToCache(get());
    showToast(
      deleteRes?.worktreeRemoved
        ? "已删除对话并清理独立 Git Worktree"
        : targetSession?.kind === "group"
          ? "已解散群聊"
          : "已删除对话"
    );

    if (deletingActive) {
      const fallback =
        nextSessions.find((item) => !item.isArchived) ?? nextSessions[0];
      if (fallback) {
        try {
          await get().selectSession(fallback.id, false);
        } catch {
          // 回退会话加载失败时保持空画布，避免已删除会话残留
        }
      } else {
        if (targetSession?.worktree) {
          void Promise.all([
            client.call("workspace.env"),
            client.call("workspace.tree", { maxDepth: 3 })
          ])
            .then(([baseEnv, baseTree]) => {
              if (get().activeSessionId === null) {
                set((s) => ({
                  environment: baseEnv,
                  workspaceTree: Array.isArray(baseTree) ? baseTree : s.workspaceTree
                }));
              }
            })
            .catch(() => {});
        }
        void refreshBaselineContext(get, set);
      }
    } else if (
      get().executionMode === "cloud" &&
      get().cloudLastActiveSessionId === sessionId
    ) {
      const nextFallback =
        nextSessions.find((item) => !item.isArchived) ?? nextSessions[0];
      persistCloudLastActiveSession(get, set, nextFallback?.id ?? null);
    }
    if (deletingActive && nextSessions.length === 0) {
      persistCloudLastActiveSession(get, set, null);
    }
    return true;
  },

  exportSession: async (sessionId: string, format: SessionExportFormat) => {
    const { client, showToast } = get();
    try {
      let result: SessionExportResult | undefined;
      try {
        result = await client.call("session.export", { sessionId, format });
      } catch (err) {
        const fallbackSession = resolveActiveSession(get());
        if (!fallbackSession || fallbackSession.id !== sessionId) {
          throw err;
        }
        result = formatSessionExport(
          {
            session: fallbackSession,
            events: get().activeEvents,
            todos: get().todos,
            diffs: get().diffs,
            artifacts: get().artifacts,
            checkpoints: get().checkpoints,
            usage: get().sessionUsage ?? undefined,
            environment: get().environment ?? undefined
          },
          format
        );
      }
      if (!result) {
        const fallbackSession = resolveActiveSession(get());
        if (fallbackSession && fallbackSession.id === sessionId) {
          result = formatSessionExport(
            {
              session: fallbackSession,
              events: get().activeEvents,
              todos: get().todos,
              diffs: get().diffs,
              artifacts: get().artifacts,
              checkpoints: get().checkpoints,
              usage: get().sessionUsage ?? undefined,
              environment: get().environment ?? undefined
            },
            format
          );
        }
      }
      if (!result) {
        throw new Error("未获取到会话导出内容。");
      }
      if (
        typeof document !== "undefined" &&
        typeof Blob !== "undefined" &&
        typeof URL !== "undefined"
      ) {
        const blob = new Blob([result.content], { type: result.mimeType });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = result.fileName;
        link.style.display = "none";
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      showToast(
        format === "markdown"
          ? `已导出 Markdown：${result.fileName}`
          : `已导出 JSON：${result.fileName}`
      );
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`导出对话失败：${msg}`);
      return null;
    }
  },

  getSessionWorktreeStatus: async (sessionId: string) => {
    return get().client.call("session.worktreeStatus", { sessionId });
  },

  cleanupSessionWorktree: async ({ sessionId, force = false, deleteBranch = false }) => {
    const { client, activeSessionId, showToast } = get();
    const res = await client.call("session.cleanupWorktree", {
      sessionId,
      force,
      deleteBranch
    });
    set((s) => ({
      sessions: s.sessions.map((item) => (item.id === sessionId ? res.session : item))
    }));
    if (activeSessionId === sessionId) {
      try {
        const env = await client.call("workspace.env", { sessionId });
        if (get().activeSessionId === sessionId) {
          set({ environment: env });
        }
      } catch {
        // 忽略离线或测试简化 mock 环境下的环境查询异常
      }
      await get().refreshWorkspaceTree();
    }
    syncCurrentBucketMetaToCache(get());
    if (res.removed) {
      showToast(res.branchDeleted ? "已清理独立 Git Worktree 并删除分支" : "已清理独立 Git Worktree");
    }
    return { removed: res.removed, branchDeleted: res.branchDeleted };
  },

  createSessionGroup: async (nameOrInput, assignSessionId) => {
    const payload =
      typeof nameOrInput === "string" ? { name: nameOrInput } : nameOrInput;
    const trimmed = payload.name.trim();
    if (!trimmed) return null;
    const { client, showToast } = get();
    const created = await client.call("sessionGroup.create", {
      name: trimmed,
      ...(payload.description?.trim() ? { description: payload.description.trim() } : {}),
      ...(payload.systemInstructions?.trim()
        ? { systemInstructions: payload.systemInstructions.trim() }
        : {}),
      ...(payload.references && payload.references.length > 0
        ? { references: payload.references }
        : {})
    });
    set((s) => ({ sessionGroups: [...s.sessionGroups, created] }));
    syncCurrentBucketMetaToCache(get());
    const assignTarget = assignSessionId
      ? get().sessions.find((s) => s.id === assignSessionId)
      : undefined;
    if (assignSessionId && !(assignTarget && isBotOrGroupSession(assignTarget))) {
      await get().moveSessionToGroup(assignSessionId, created.id);
    } else {
      showToast(`已创建分组「${created.name}」`);
    }
    return created;
  },

  renameSessionGroup: async (groupId: string, name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const { client, showToast } = get();
    const updated = await client.call("sessionGroup.rename", { groupId, name: trimmed });
    set((s) => ({
      sessionGroups: s.sessionGroups.map((g) => (g.id === groupId ? updated : g))
    }));
    syncCurrentBucketMetaToCache(get());
    showToast("已重命名分组");
  },

  updateSessionGroup: async (input) => {
    const { client, activeSessionId, sessions, pendingSessionGroupId, showToast } = get();
    const payload: {
      groupId: string;
      name?: string;
      description?: string;
      systemInstructions?: string;
      references?: SessionGroupReference[];
    } = { groupId: input.groupId };
    if (input.name !== undefined) {
      const trimmed = input.name.trim();
      if (!trimmed) return null;
      payload.name = trimmed;
    }
    if (input.description !== undefined) payload.description = input.description;
    if (input.systemInstructions !== undefined) {
      payload.systemInstructions = input.systemInstructions;
    }
    if (input.references !== undefined) payload.references = input.references;

    const updated = await client.call("sessionGroup.update", payload);
    set((s) => ({
      sessionGroups: s.sessionGroups.map((g) => (g.id === input.groupId ? updated : g))
    }));
    syncCurrentBucketMetaToCache(get());
    const activeSession = activeSessionId
      ? sessions.find((item) => item.id === activeSessionId)
      : undefined;
    if (
      activeSession?.groupId === input.groupId ||
      (!activeSessionId && pendingSessionGroupId === input.groupId)
    ) {
      void refreshBaselineContext(get, set);
    }
    showToast(`已更新分组「${updated.name}」配置`);
    return updated;
  },

  deleteSessionGroup: async (groupId: string) => {
    const { client, activeSessionId, sessions, pendingSessionGroupId, showToast } = get();
    const affectedActive =
      (activeSessionId &&
        sessions.find((item) => item.id === activeSessionId)?.groupId === groupId) ||
      (!activeSessionId && pendingSessionGroupId === groupId);
    await client.call("sessionGroup.delete", { groupId });
    set((s) => ({
      pendingSessionGroupId: s.pendingSessionGroupId === groupId ? null : s.pendingSessionGroupId,
      sessionGroups: s.sessionGroups.filter((g) => g.id !== groupId),
      sessions: s.sessions.map((item) =>
        item.groupId === groupId ? { ...item, groupId: undefined } : item
      )
    }));
    syncCurrentBucketMetaToCache(get());
    if (affectedActive) {
      void refreshBaselineContext(get, set);
    }
    showToast("已解散分组");
  },

  insertIntoComposer: (text: string, mode: "append" | "replace" = "append") => {
    insertionSeq += 1;
    set({ pendingComposerInsertion: { text, mode, seq: insertionSeq } });
  },

  clearPendingComposerInsertion: () => set({ pendingComposerInsertion: null }),

  setComposerTextDraft: (text: string) =>
    set((s) => {
      const draftOwnerId = resolveCurrentDraftOwnerId(s);
      const canPersist =
        Boolean(draftOwnerId) && s.activeEphemeralSession?.id !== draftOwnerId;
      if (s.composerText === text) {
        if (!canPersist) return {};
        const curSaved = s.sessionDrafts[draftOwnerId!]?.composerText ?? "";
        if (curSaved === text) return {};
      }
      return {
        composerText: text,
        ...(canPersist
          ? {
              sessionDrafts: writeSessionDraft(s.sessionDrafts, draftOwnerId, {
                inlineComments: s.inlineComments,
                pendingAttachments: s.pendingAttachments,
                composerText: text,
                replyTarget: s.composerReplyTarget
              })
            }
          : {})
      };
    }),

  setComposerReplyTarget: (target: MessageReplyPreview | null) =>
    set((s) => {
      const draftOwnerId = resolveCurrentDraftOwnerId(s);
      const canPersist =
        Boolean(draftOwnerId) && s.activeEphemeralSession?.id !== draftOwnerId;
      return {
        composerReplyTarget: target,
        ...(canPersist
          ? {
              sessionDrafts: writeSessionDraft(s.sessionDrafts, draftOwnerId, {
                inlineComments: s.inlineComments,
                pendingAttachments: s.pendingAttachments,
                composerText: s.composerText,
                replyTarget: target
              })
            }
          : {})
      };
    }),

  showToast: (text: string) => {
    toastSeq += 1;
    const currentId = toastSeq;
    if (toastTimer) clearTimeout(toastTimer);
    set({ toastMessage: { id: currentId, text } });
    toastTimer = setTimeout(() => {
      if (get().toastMessage?.id === currentId) {
        set({ toastMessage: null });
      }
    }, 2200);
  },

  navigateBack: async () => {
    const { navCursor, navHistory } = get();
    if (navCursor <= 0) return;
    const prevId = navHistory[navCursor - 1];
    if (!prevId) return;
    set({ navCursor: navCursor - 1 });
    await get().selectSession(prevId, false);
  },

  navigateForward: async () => {
    const { navCursor, navHistory } = get();
    if (navCursor >= navHistory.length - 1) return;
    const nextId = navHistory[navCursor + 1];
    if (!nextId) return;
    set({ navCursor: navCursor + 1 });
    await get().selectSession(nextId, false);
  },

  addPendingAttachment: (att, targetSessionId) =>
    set((s) => {
      const currentOwnerId = resolveCurrentDraftOwnerId(s);
      if (targetSessionId !== undefined && targetSessionId !== currentOwnerId) {
        if (!targetSessionId || !s.sessions.some((item) => item.id === targetSessionId)) {
          return {};
        }
        const prevDraft = s.sessionDrafts[targetSessionId] ?? {
          inlineComments: [],
          pendingAttachments: []
        };
        return {
          sessionDrafts: writeSessionDraft(s.sessionDrafts, targetSessionId, {
            inlineComments: prevDraft.inlineComments,
            pendingAttachments: [...prevDraft.pendingAttachments, att],
            composerText: prevDraft.composerText,
            replyTarget: prevDraft.replyTarget
          })
        };
      }
      const nextAttachments = [...s.pendingAttachments, att];
      return {
        pendingAttachments: nextAttachments,
        sessionDrafts: writeSessionDraft(s.sessionDrafts, currentOwnerId, {
          inlineComments: s.inlineComments,
          pendingAttachments: nextAttachments,
          composerText: s.composerText,
          replyTarget: s.composerReplyTarget
        })
      };
    }),

  removePendingAttachment: (id) =>
    set((s) => {
      const nextAttachments = s.pendingAttachments.filter((a) => a.id !== id);
      return {
        pendingAttachments: nextAttachments,
        sessionDrafts: writeSessionDraft(s.sessionDrafts, resolveCurrentDraftOwnerId(s), {
          inlineComments: s.inlineComments,
          pendingAttachments: nextAttachments,
          composerText: s.composerText,
          replyTarget: s.composerReplyTarget
        })
      };
    }),

  sendMessage: async (
    content: string,
    options?: {
      skillId?: string;
      replyToMessageId?: string;
      replyMode?: "thread" | "quote";
      replyPreview?: MessageReplyPreview;
    }
  ) => {
    const preState = get();
    if (resolveActiveSession(preState)?.readOnly) {
      return false;
    }
    const offlineLocked =
      preState.executionMode === "cloud" &&
      (preState.cloudSyncStatus === "offline" ||
        (preState.activeSessionId !== null &&
          preState.sessionSyncById[preState.activeSessionId]?.syncStatus === "offline"));
    if (offlineLocked) {
      preState.showToast("当前网络已离线，恢复连接后可继续发送。");
      return false;
    }
    if (preState.activeSessionId && !assertControllerForAction(preState)) {
      return false;
    }
    if (
      preState.activeSessionId &&
      (preState.activeSessionStatus === "running" ||
        isAwaitingInterruptStatus(preState.activeSessionStatus) ||
        preState.pendingInterrupt !== null)
    ) {
      preState.showToast(
        preState.activeSessionStatus === "running"
          ? "当前回合仍在运行，请等待完成或先停止后再试。"
          : "请先处理上方待确认项后再继续。"
      );
      return false;
    }

    const hadNoSession = !get().activeSessionId;
    const preSessionAttachments = hadNoSession ? get().pendingAttachments : [];
    const initialTitle =
      (content.trim() || preSessionAttachments.map((a) => a.name).join(", ")).slice(0, 48) ||
      undefined;
    let targetSessionId: string | null = get().activeSessionId;

    // 0ms 乐观渲染：点击发送后立即呈现用户消息气泡与单行动态思考栏，消除服务端首包前的空白等待
    const now = new Date().toISOString();
    const optSeq = ++optimisticMsgSeq;
    const optUserId = `opt_usr_${Date.now()}_${optSeq}`;
    const optAstId = `opt_ast_${Date.now()}_${optSeq}`;
    const currentActiveSessForSend = resolveActiveSession(get());
    const isCloudImSession =
      get().executionMode === "cloud" && isBotOrGroupSession(currentActiveSessForSend);
    const optimisticRouterState: UiBotRouterActivity | null =
      isCloudImSession &&
      currentActiveSessForSend?.kind === "bot_dm" &&
      currentActiveSessForSend.botId
        ? {
            botId: currentActiveSessForSend.botId,
            botName: currentActiveSessForSend.title,
            state: "thinking",
            updatedAt: now,
            optimistic: true
          }
        : null;

    const currentSender = get().currentUser;
    const initialOptimisticAttachments = get().pendingAttachments;
    const optUserMsg: UiChatMessage = {
      id: optUserId,
      role: "user",
      text: content,
      ...(isCloudImSession && currentSender
        ? {
            sender: {
              kind: "user",
              id: currentSender.id,
              name: currentSender.displayName,
              ...(currentSender.avatar ? { avatar: currentSender.avatar } : {})
            }
          }
        : {}),
      ...(options?.replyToMessageId ? { replyToMessageId: options.replyToMessageId } : {}),
      ...(options?.replyToMessageId && options?.replyMode ? { replyMode: options.replyMode } : {}),
      ...(options?.replyToMessageId && options?.replyPreview
        ? { replyPreview: options.replyPreview }
        : {}),
      ...(initialOptimisticAttachments.length > 0
        ? { attachments: initialOptimisticAttachments }
        : {}),
      toolCalls: [],
      diffs: [],
      artifacts: [],
      createdAt: now,
      turnUserMessageId: optUserId,
      optimistic: true
    };
    const optAstMsg: UiChatMessage = {
      id: optAstId,
      role: "assistant",
      text: "",
      toolCalls: [],
      diffs: [],
      artifacts: [],
      segments: [],
      createdAt: now,
      isStreaming: true,
      turnUserMessageId: optUserId,
      optimistic: true
    };
    const optimisticHandle = {
      epoch: serverEpoch,
      targetSessionId,
      userMsg: optUserMsg,
      astMsg: optAstMsg
    };
    inFlightOptimisticTurn = isCloudImSession ? null : optimisticHandle;
    set((s) => ({
      messages: [
        ...s.messages.filter(
          (m) =>
            !(
              m.role === "assistant" &&
              m.optimistic &&
              !m.text &&
              !m.reasoning &&
              m.toolCalls.length === 0
            )
        ),
        optUserMsg,
        ...(isCloudImSession ? [] : [optAstMsg])
      ],
      ...(optimisticRouterState
        ? {
            botRouterStates: s.botRouterStates.some(
              (a) => a.botId === optimisticRouterState.botId
            )
              ? s.botRouterStates
              : [...s.botRouterStates, optimisticRouterState]
          }
        : {}),
      sessionError: null,
      mcpWarnings: []
    }));

    const clearOptimisticPlaceholders = () => {
      if (inFlightOptimisticTurn === optimisticHandle) {
        inFlightOptimisticTurn = null;
      }
      set((s) => {
        const hasOpt = s.messages.some((m) => m.id === optUserId || m.id === optAstId);
        const hasOptRouter = s.botRouterStates.some((a) => a.optimistic);
        if (!hasOpt && !hasOptRouter) return {};
        return {
          ...(hasOpt
            ? { messages: s.messages.filter((m) => m.id !== optUserId && m.id !== optAstId) }
            : {}),
          ...(hasOptRouter
            ? {
                botRouterStates: s.botRouterStates.filter((a) => !a.optimistic)
              }
            : {})
        };
      });
    };

    try {
      if (needsLocalDaemonRuntimeContextRefresh(get())) {
        await get().syncLocalDaemonRuntimeContext();
      }

      const sendEpoch = serverEpoch;
      const activeSessionId = await ensureActiveSessionId(get, set, { title: initialTitle });
      if (!activeSessionId) {
        clearOptimisticPlaceholders();
        return false;
      }
      targetSessionId = activeSessionId;
      optimisticHandle.targetSessionId = activeSessionId;
      const { client, pendingAttachments } = get();
      const attachmentsToSend =
        get().activeSessionId === activeSessionId
          ? pendingAttachments.length > 0
            ? pendingAttachments
            : preSessionAttachments
          : preSessionAttachments;

      if (get().activeSessionId === activeSessionId) {
        set({ sessionError: null });
      }

      const isImConversation = isCloudImSession || isBotOrGroupSession(currentActiveSessForSend);
      const trimmedExplicitId = options?.skillId?.trim();
      const leadingToken =
        isImConversation || trimmedExplicitId ? null : extractLeadingSlashSkillToken(content);
      const matchedSkillId =
        trimmedExplicitId ||
        (leadingToken &&
        get().skills.some((sk) => sk.id === leadingToken && sk.enabled !== false)
          ? leadingToken
          : undefined);

      await client.call("session.send", {
        sessionId: activeSessionId,
        content,
        attachments: attachmentsToSend,
        ...(matchedSkillId ? { skillId: matchedSkillId } : {}),
        ...(options?.replyToMessageId ? { replyToMessageId: options.replyToMessageId } : {}),
        ...(options?.replyToMessageId && options?.replyMode
          ? { replyMode: options.replyMode }
          : {}),
        ...(options?.replyToMessageId && options?.replyPreview
          ? { replyPreview: options.replyPreview }
          : {})
      });
      if (inFlightOptimisticTurn === optimisticHandle) {
        inFlightOptimisticTurn = null;
      }

      // 仅在 session.send RPC 成功后精确清除本次发送的附件与草稿文本/引用，避免失败时永久丢失
      const sentIds = new Set(attachmentsToSend.map((a) => a.id));
      set((s) => {
        const currentDraftOwnerId = resolveCurrentDraftOwnerId(s);
        if (currentDraftOwnerId === activeSessionId) {
          const remaining =
            sentIds.size > 0
              ? s.pendingAttachments.filter((a) => !sentIds.has(a.id))
              : s.pendingAttachments;
          const shouldClearText =
            !s.composerText.trim() || s.composerText.trim() === content.trim();
          const nextComposerText = shouldClearText ? "" : s.composerText;
          const nextReplyTarget =
            !options?.replyToMessageId ||
            s.composerReplyTarget?.messageId === options.replyToMessageId
              ? null
              : s.composerReplyTarget;
          return {
            ...(sentIds.size > 0 ? { pendingAttachments: remaining } : {}),
            ...(nextComposerText !== s.composerText ? { composerText: nextComposerText } : {}),
            ...(nextReplyTarget !== s.composerReplyTarget
              ? { composerReplyTarget: nextReplyTarget }
              : {}),
            ...(shouldClearText && s.composerText !== ""
              ? { composerDraftEpoch: s.composerDraftEpoch + 1 }
              : {}),
            sessionDrafts: writeSessionDraft(s.sessionDrafts, activeSessionId, {
              inlineComments: s.inlineComments,
              pendingAttachments: remaining,
              composerText: nextComposerText,
              replyTarget: nextReplyTarget
            })
          };
        }
        const saved = s.sessionDrafts[activeSessionId];
        if (!saved) return {};
        const remaining =
          sentIds.size > 0
            ? saved.pendingAttachments.filter((a) => !sentIds.has(a.id))
            : saved.pendingAttachments;
        return {
          sessionDrafts: writeSessionDraft(s.sessionDrafts, activeSessionId, {
            inlineComments: saved.inlineComments,
            pendingAttachments: remaining,
            composerText: "",
            replyTarget: null
          })
        };
      });

      const currentEphemeral = get().activeEphemeralSession;
      if (currentEphemeral && currentEphemeral.id === activeSessionId) {
        if (
          initialTitle &&
          (!currentEphemeral.title || currentEphemeral.title === "新对话")
        ) {
          set({
            activeEphemeralSession: {
              ...currentEphemeral,
              title: initialTitle,
              updatedAt: new Date().toISOString()
            }
          });
        }
      } else {
        if (!isImConversation && sendEpoch === serverEpoch) {
          set((s) => ({
            sessions: s.sessions.map((item) =>
              item.id === activeSessionId && item.status === "idle"
                ? { ...item, status: "running" as const }
                : item
            )
          }));
        }
        try {
          const updatedList = await client.call("session.list");
          if (sendEpoch === serverEpoch && Array.isArray(updatedList)) {
            set({ sessions: updatedList.filter((item) => !item.isEphemeral) });
          }
        } catch {
          // 列表刷新失败不回滚已成功发送的消息
        }
      }
      return true;
    } catch (err) {
      clearOptimisticPlaceholders();
      const reason = err instanceof Error ? err.message : String(err);
      const message = reason.trim() || "发送消息时发生未知错误。";
      const fallbackSessionId = targetSessionId ?? get().activeSessionId;

      // 冷启动先自动建会话时 selectSession 会重置 pendingAttachments；若随后发送失败需回填冷启动前附件
      if (hadNoSession && preSessionAttachments.length > 0 && fallbackSessionId) {
        set((s) => {
          if (s.activeSessionId === fallbackSessionId) {
            const existingIds = new Set(s.pendingAttachments.map((a) => a.id));
            const restored = [
              ...preSessionAttachments.filter((a) => !existingIds.has(a.id)),
              ...s.pendingAttachments
            ];
            return {
              pendingAttachments: restored,
              sessionDrafts: writeSessionDraft(s.sessionDrafts, fallbackSessionId, {
                inlineComments: s.inlineComments,
                pendingAttachments: restored,
                composerText: s.composerText,
                replyTarget: s.composerReplyTarget
              })
            };
          }
          const saved = s.sessionDrafts[fallbackSessionId] ?? {
            inlineComments: [],
            pendingAttachments: []
          };
          const existingIds = new Set(saved.pendingAttachments.map((a) => a.id));
          const restored = [
            ...preSessionAttachments.filter((a) => !existingIds.has(a.id)),
            ...saved.pendingAttachments
          ];
          return {
            sessionDrafts: writeSessionDraft(s.sessionDrafts, fallbackSessionId, {
              inlineComments: saved.inlineComments,
              pendingAttachments: restored,
              composerText: saved.composerText,
              replyTarget: saved.replyTarget
            })
          };
        });
      }

      if (!targetSessionId || get().activeSessionId === targetSessionId) {
        set({
          sessionError: {
            code: "SEND_MESSAGE_ERROR",
            message,
            recoverable: true,
            timestamp: new Date().toISOString()
          }
        });
      }
      get().showToast(`发送消息失败：${message}`);
      if (currentActiveSessForSend?.kind === "user_dm") {
        void get().refreshSessions().catch(() => {});
      }
      return false;
    }
  },

  editAndResendMessage: async ({ messageId, content, attachments, restoreFiles = false }) => {
    const preState = get();
    const targetSessionId = preState.activeSessionId;
    if (!targetSessionId) return false;
    if (isBotOrGroupSession(resolveActiveSession(preState))) return false;
    if (
      preState.activeSessionStatus === "running" ||
      isAwaitingInterruptStatus(preState.activeSessionStatus) ||
      preState.pendingInterrupt !== null
    ) {
      preState.showToast("请先等待当前回合结束或处理待确认项。");
      return false;
    }

    try {
      if (needsLocalDaemonRuntimeContextRefresh(get())) {
        await get().syncLocalDaemonRuntimeContext();
      }
      const res = await get().client.call("session.editAndResend", {
        sessionId: targetSessionId,
        messageId,
        content,
        ...(attachments !== undefined ? { attachments } : {}),
        restoreFiles
      });

      const current = get();
      if (
        current.activeSessionId === targetSessionId &&
        current.lastSeenSeq < res.detail.session.lastSeq
      ) {
        const built = buildMessagesFromEvents(res.detail.events, res.detail.session.status);
        const visibleArtifacts = filterFinalArtifacts(res.detail.artifacts);
        set((s) => ({
          activeSessionStatus: res.detail.session.status,
          activeEvents: res.detail.events,
          checkpoints: res.detail.checkpoints ?? built.checkpoints,
          messages: built.messages,
          todos: res.detail.todos,
          diffs: res.detail.diffs,
          artifacts: visibleArtifacts,
          contextSnapshot: res.detail.context ?? s.contextSnapshot,
          compactions: built.compactions,
          pendingInterrupt: built.pendingInterrupt,
          sessionError: built.sessionError,
          mcpWarnings: built.mcpWarnings,
          lastSeenSeq: Math.max(res.detail.session.lastSeq, built.lastSeq),
          activeArtifactId:
            s.activeArtifactId &&
            visibleArtifacts.some((a) => a.artifactId === s.activeArtifactId)
              ? s.activeArtifactId
              : (visibleArtifacts[visibleArtifacts.length - 1]?.artifactId ?? null),
          activeArtifactFile: null,
          activeDiffId:
            s.activeDiffId && res.detail.diffs.some((d) => d.diffId === s.activeDiffId)
              ? s.activeDiffId
              : null
        }));
      }

      if (res.restoredFiles.length > 0) {
        void get().refreshWorkspaceTree();
      }
      try {
        const updatedList = await get().client.call("session.list");
        set({ sessions: updatedList });
      } catch {
        // 忽略列表刷新异常
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`编辑重发失败：${msg}`);
      return false;
    }
  },

  regenerateMessage: async ({ messageId, userMessageId, restoreFiles = false }) => {
    const preState = get();
    const targetSessionId = preState.activeSessionId;
    if (!targetSessionId) return false;
    if (isBotOrGroupSession(resolveActiveSession(preState))) return false;
    if (
      preState.activeSessionStatus === "running" ||
      isAwaitingInterruptStatus(preState.activeSessionStatus) ||
      preState.pendingInterrupt !== null
    ) {
      preState.showToast("请先等待当前回合结束或处理待确认项。");
      return false;
    }

    try {
      if (needsLocalDaemonRuntimeContextRefresh(get())) {
        await get().syncLocalDaemonRuntimeContext();
      }
      const res = await get().client.call("session.regenerate", {
        sessionId: targetSessionId,
        messageId,
        ...(userMessageId ? { userMessageId } : {}),
        restoreFiles
      });

      const current = get();
      if (
        current.activeSessionId === targetSessionId &&
        current.lastSeenSeq < res.detail.session.lastSeq
      ) {
        const built = buildMessagesFromEvents(res.detail.events, res.detail.session.status);
        const visibleArtifacts = filterFinalArtifacts(res.detail.artifacts);
        set((s) => ({
          activeSessionStatus: res.detail.session.status,
          activeEvents: res.detail.events,
          checkpoints: res.detail.checkpoints ?? built.checkpoints,
          messages: built.messages,
          todos: res.detail.todos,
          diffs: res.detail.diffs,
          artifacts: visibleArtifacts,
          contextSnapshot: res.detail.context ?? s.contextSnapshot,
          compactions: built.compactions,
          pendingInterrupt: built.pendingInterrupt,
          sessionError: built.sessionError,
          mcpWarnings: built.mcpWarnings,
          lastSeenSeq: Math.max(res.detail.session.lastSeq, built.lastSeq),
          activeArtifactId:
            s.activeArtifactId &&
            visibleArtifacts.some((a) => a.artifactId === s.activeArtifactId)
              ? s.activeArtifactId
              : (visibleArtifacts[visibleArtifacts.length - 1]?.artifactId ?? null),
          activeArtifactFile: null,
          activeDiffId:
            s.activeDiffId && res.detail.diffs.some((d) => d.diffId === s.activeDiffId)
              ? s.activeDiffId
              : null
        }));
      }

      if (res.restoredFiles.length > 0) {
        void get().refreshWorkspaceTree();
      }
      try {
        const updatedList = await get().client.call("session.list");
        set({ sessions: updatedList });
      } catch {
        // 忽略列表刷新异常
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`重新生成失败：${msg}`);
      return false;
    }
  },

  forkSession: async ({ messageId, userMessageId, checkpointId, title }) => {
    const preState = get();
    const targetSessionId = preState.activeSessionId;
    if (!targetSessionId) return null;
    if (isBotOrGroupSession(resolveActiveSession(preState))) return null;
    if (preState.activeSessionStatus === "running") {
      preState.showToast("当前回合正在执行，请等待完成后再分叉会话。");
      return null;
    }

    try {
      const res = await get().client.call("session.fork", {
        sessionId: targetSessionId,
        ...(messageId ? { messageId } : {}),
        ...(userMessageId ? { userMessageId } : {}),
        ...(checkpointId ? { checkpointId } : {}),
        ...(title ? { title } : {})
      });
      set((s) => ({
        sessions: [res.session, ...s.sessions.filter((item) => item.id !== res.session.id)]
      }));
      await get().selectSession(res.session.id, true);
      get().showToast(`已分叉到新会话「${res.session.title}」`);
      return res.session;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`分叉会话失败：${msg}`);
      return null;
    }
  },

  rewindSession: async ({ checkpointId, beforeMessageId, restoreFiles = false }) => {
    const preState = get();
    const targetSessionId = preState.activeSessionId;
    if (!targetSessionId) return false;
    if (isBotOrGroupSession(resolveActiveSession(preState))) return false;
    if (preState.activeSessionStatus === "running") {
      preState.showToast("当前回合正在执行，请先停止后再回退检查点。");
      return false;
    }

    try {
      const res = await get().client.call("session.rewind", {
        sessionId: targetSessionId,
        ...(checkpointId ? { checkpointId } : {}),
        ...(beforeMessageId ? { beforeMessageId } : {}),
        restoreFiles
      });

      const current = get();
      if (
        current.activeSessionId === targetSessionId &&
        current.lastSeenSeq < res.detail.session.lastSeq
      ) {
        const built = buildMessagesFromEvents(res.detail.events, res.detail.session.status);
        const visibleArtifacts = filterFinalArtifacts(res.detail.artifacts);
        set((s) => ({
          activeSessionStatus: res.detail.session.status,
          activeEvents: res.detail.events,
          checkpoints: res.detail.checkpoints ?? built.checkpoints,
          messages: built.messages,
          todos: res.detail.todos,
          diffs: res.detail.diffs,
          artifacts: visibleArtifacts,
          contextSnapshot: res.detail.context ?? null,
          compactions: built.compactions,
          pendingInterrupt: built.pendingInterrupt,
          sessionError: built.sessionError,
          mcpWarnings: built.mcpWarnings,
          lastSeenSeq: Math.max(res.detail.session.lastSeq, built.lastSeq),
          activeArtifactId:
            s.activeArtifactId &&
            visibleArtifacts.some((a) => a.artifactId === s.activeArtifactId)
              ? s.activeArtifactId
              : (visibleArtifacts[visibleArtifacts.length - 1]?.artifactId ?? null),
          activeArtifactFile: null,
          activeDiffId:
            s.activeDiffId && res.detail.diffs.some((d) => d.diffId === s.activeDiffId)
              ? s.activeDiffId
              : null
        }));
      }

      set((s) => ({
        sessions: s.sessions.map((item) => (item.id === targetSessionId ? res.detail.session : item))
      }));

      if (res.restoredFiles.length > 0) {
        void get().refreshWorkspaceTree();
      }
      if (res.failedFiles.length > 0) {
        get().showToast(
          `已回退对话，还原 ${res.restoredFiles.length} 个文件（${res.failedFiles.length} 个失败）`
        );
      } else if (res.restoredFiles.length > 0) {
        get().showToast(`已回退到检查点并还原 ${res.restoredFiles.length} 个文件`);
      } else {
        get().showToast("已回退到目标检查点回合");
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`检查点回退失败：${msg}`);
      return false;
    }
  },

  compactSession: async (focus?: string) => {
    const preState = get();
    const targetSessionId = preState.activeSessionId;
    if (!targetSessionId) {
      preState.showToast("当前暂无可压缩的会话历史。");
      return false;
    }
    if (
      preState.activeSessionStatus === "running" ||
      isAwaitingInterruptStatus(preState.activeSessionStatus) ||
      preState.pendingInterrupt !== null
    ) {
      preState.showToast(
        preState.activeSessionStatus === "running"
          ? "当前回合仍在运行，请等待完成后再压缩上下文。"
          : "请先处理上方待确认项后再压缩上下文。"
      );
      return false;
    }
    if (preState.compactingSessionId === targetSessionId) {
      return false;
    }

    set({ compactingSessionId: targetSessionId });
    try {
      if (needsLocalDaemonRuntimeContextRefresh(get())) {
        await get().syncLocalDaemonRuntimeContext();
      }
      const trimmedFocus = focus?.trim();
      const res = await get().client.call("session.compact", {
        sessionId: targetSessionId,
        ...(trimmedFocus ? { focus: trimmedFocus } : {})
      });
      if (get().activeSessionId === targetSessionId) {
        set((s) => ({
          contextSnapshot: res.snapshot ?? s.contextSnapshot,
          compactingSessionId: null
        }));
      } else if (get().compactingSessionId === targetSessionId) {
        set({ compactingSessionId: null });
      }
      if (res.compacted) {
        get().showToast(
          `上下文已压缩：${formatCompactTokens(res.beforeTokens)} → ${formatCompactTokens(res.afterTokens)} Token`
        );
      } else {
        get().showToast("当前会话暂无可压缩的历史消息。");
      }
      return res.compacted;
    } catch (err) {
      if (get().compactingSessionId === targetSessionId) {
        set({ compactingSessionId: null });
      }
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`压缩上下文失败：${msg}`);
      return false;
    }
  },

  clearSessionError: () => set({ sessionError: null }),
  clearSessionLoadError: () => set({ sessionLoadError: null }),
  clearMcpWarnings: () => set({ mcpWarnings: [] }),

  steerRun: async (content: string) => {
    const state = get();
    const { client, activeSessionId } = state;
    if (!activeSessionId || !content.trim()) return;
    if (!assertControllerForAction(state)) return;
    await client.call("session.steer", { sessionId: activeSessionId, content });
  },

  abortRun: async (options?: { botId?: string; ticketId?: string; invocationId?: string }) => {
    const state = get();
    const { client, activeSessionId } = state;
    if (!activeSessionId) return;
    if (!assertControllerForAction(state)) return;
    const activeSess = resolveActiveSession(state);
    const isCloudImSession =
      state.executionMode === "cloud" && isBotOrGroupSession(activeSess);
    const params: { sessionId: string; botId?: string; ticketId?: string; invocationId?: string } = {
      sessionId: activeSessionId
    };
    if (options?.botId) {
      params.botId = options.botId;
    }
    if (options?.ticketId) {
      params.ticketId = options.ticketId;
    }
    if (options?.invocationId && options.invocationId !== "__optimistic__") {
      params.invocationId = options.invocationId;
    }
    try {
      const res = await client.call("session.abort", params);
      if (isCloudImSession) {
        if (res?.aborted) {
          const stoppedIds = new Set(res.abortedBotIds ?? (options?.botId ? [options.botId] : []));
          set((s) => ({
            botRouterStates:
              stoppedIds.size > 0
                ? s.botRouterStates.filter((a) => !stoppedIds.has(a.botId))
                : []
          }));
          void get().refreshSessionTickets();
        } else if (res?.reason) {
          get().showToast(res.reason);
        }
      }
    } catch (err) {
      if (isCloudImSession) {
        const msg = err instanceof Error ? err.message : String(err);
        get().showToast(msg || "停止失败，请稍后再试。");
      } else {
        throw err;
      }
    }
  },

  submitClarification: async (answers) => {
    const state = get();
    if (!assertControllerForAction(state)) return;
    await submitInterruptAction(get, set, "clarification", (client, sessionId, interruptId) =>
      client.call("session.resumeClarification", { sessionId, interruptId, answers })
    );
  },

  submitApproval: async (decision, options) => {
    const state = get();
    if (!assertControllerForAction(state)) return;
    await submitInterruptAction(get, set, "approval", async (client, sessionId, interruptId) => {
      await client.call("session.resumeApproval", {
        sessionId,
        interruptId,
        decision,
        ...(options?.editedArgs ? { editedArgs: options.editedArgs } : {}),
        ...(options?.note?.trim() ? { note: options.note.trim() } : {}),
        ...(options?.rememberForSession ? { rememberForSession: true } : {}),
        ...(options?.switchPermissionMode
          ? { switchPermissionMode: options.switchPermissionMode }
          : {})
      });
      if (decision !== "reject" && options?.switchPermissionMode) {
        const nextMode = options.switchPermissionMode;
        set((s) => ({
          sessions: s.sessions.map((item) =>
            item.id === sessionId ? { ...item, permissionMode: nextMode } : item
          ),
          activeCloudSessions: s.activeCloudSessions.map((entry) =>
            entry.session.id === sessionId
              ? { ...entry, session: { ...entry.session, permissionMode: nextMode } }
              : entry
          )
        }));
      }
    });
  },

  submitTakeover: async (resolution) => {
    await submitInterruptAction(get, set, "takeover", (client, sessionId, interruptId) =>
      client.call("session.resumeTakeover", { sessionId, interruptId, resolution })
    );
  },

  clearSideChat: () => {
    sideChatReqSeq += 1;
    set({
      sideChatMessages: [],
      sideChatLoading: false,
      sideChatModelWarning: false
    });
  },

  sendSideChat: async (prompt: string) => {
    if (!prompt.trim()) return;
    if (getEnabledModels(get().settings).length === 0) {
      set({ sideChatOpen: true, sideChatModelWarning: true });
      return;
    }
    const initialSessionId = get().activeSessionId;
    const initialSelectSeq = selectSessionSeq;
    const activeSessionId = await ensureActiveSessionId(get, set);
    if (!activeSessionId) return;
    if (initialSessionId && selectSessionSeq !== initialSelectSeq) return;
    if (needsLocalDaemonRuntimeContextRefresh(get())) {
      await get().syncLocalDaemonRuntimeContext();
    }
    if (get().activeSessionId !== activeSessionId) return;

    const reqSeq = ++sideChatReqSeq;
    const { client } = get();
    const sideChatId = `side_${Date.now()}_${reqSeq}`;
    set((s) => ({
      sideChatModelWarning: false,
      sideChatLoading: true,
      sideChatMessages: [
        ...s.sideChatMessages,
        { id: `u_${sideChatId}`, role: "user", text: prompt },
        { id: sideChatId, role: "assistant", text: "" }
      ]
    }));
    try {
      const res = await client.call("session.sideChat", {
        sessionId: activeSessionId,
        sideChatId,
        prompt
      });
      set((s) => {
        if (reqSeq !== sideChatReqSeq || s.activeSessionId !== activeSessionId) {
          return {};
        }
        return {
          sideChatLoading: false,
          sideChatMessages: s.sideChatMessages.map((m) =>
            m.id === sideChatId ? { ...m, text: res?.answer ?? m.text } : m
          )
        };
      });
    } catch (err) {
      set((s) => {
        if (reqSeq !== sideChatReqSeq || s.activeSessionId !== activeSessionId) {
          return {};
        }
        return {
          sideChatLoading: false,
          sideChatMessages: s.sideChatMessages.map((m) =>
            m.id === sideChatId
              ? { ...m, text: `错误：${err instanceof Error ? err.message : String(err)}` }
              : m
          )
        };
      });
    }
  },

  addInlineComment: (comment) => {
    const id =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `inline_${Date.now()}_${++inlineCommentSeq}`;
    set((s) => {
      const nextComments = [...s.inlineComments, { ...comment, id }];
      return {
        inlineComments: nextComments,
        sessionDrafts: writeSessionDraft(s.sessionDrafts, resolveCurrentDraftOwnerId(s), {
          inlineComments: nextComments,
          pendingAttachments: s.pendingAttachments,
          composerText: s.composerText,
          replyTarget: s.composerReplyTarget
        })
      };
    });
    return id;
  },

  removeInlineComment: (id) =>
    set((s) => {
      const nextComments = s.inlineComments.filter((c) => c.id !== id);
      return {
        inlineComments: nextComments,
        sessionDrafts: writeSessionDraft(s.sessionDrafts, resolveCurrentDraftOwnerId(s), {
          inlineComments: nextComments,
          pendingAttachments: s.pendingAttachments,
          composerText: s.composerText,
          replyTarget: s.composerReplyTarget
        })
      };
    }),

  submitInlineComments: async () => {
    const { client, activeSessionId, activeSessionStatus, inlineComments, showToast } = get();
    if (!activeSessionId || inlineComments.length === 0) return;
    if (activeSessionStatus !== "idle") {
      showToast("回合进行中，请在回合结束后再提交批注");
      return;
    }
    const targetSessionId = activeSessionId;
    const submittedIds = new Set(inlineComments.map((c) => c.id));
    try {
      await client.call("session.submitDiffComments", {
        sessionId: targetSessionId,
        // 剥离客户端 id，保持线上载荷与协议 InlineDiffComment 形状一致
        comments: inlineComments.map(({ id: _id, ...comment }) => comment)
      });
      set((state) => {
        if (resolveCurrentDraftOwnerId(state) === targetSessionId) {
          const remaining = state.inlineComments.filter((c) => !submittedIds.has(c.id));
          return {
            inlineComments: remaining,
            sessionDrafts: writeSessionDraft(state.sessionDrafts, targetSessionId, {
              inlineComments: remaining,
              pendingAttachments: state.pendingAttachments,
              composerText: state.composerText,
              replyTarget: state.composerReplyTarget
            })
          };
        }
        const savedDraft = state.sessionDrafts[targetSessionId];
        if (!savedDraft) return {};
        const remaining = savedDraft.inlineComments.filter((c) => !submittedIds.has(c.id));
        return {
          sessionDrafts: writeSessionDraft(state.sessionDrafts, targetSessionId, {
            inlineComments: remaining,
            pendingAttachments: savedDraft.pendingAttachments,
            composerText: savedDraft.composerText,
            replyTarget: savedDraft.replyTarget
          })
        };
      });
    } catch (error) {
      showToast(`批注提交失败：${error instanceof Error ? error.message : String(error)}`);
    }
  },

  mountFolder: async (rootPath: string) => {
    const { client, activeSessionId, executionMode, environment, authStatus, currentUser } = get();
    const isCloudMode =
      environment?.mode === "sandbox" ||
      (executionMode === "cloud" && (authStatus === "authenticated" || Boolean(currentUser)));
    if (isCloudMode) {
      throw new Error("云端会话不支持切换工作目录。");
    }
    const env = await client.call(
      "workspace.mount",
      activeSessionId ? { sessionId: activeSessionId, rootPath } : { rootPath }
    );
    const [treeRes, skillsRes, memoriesRes, settingsRes] = await Promise.all([
      client
        .call(
          "workspace.tree",
          activeSessionId ? { sessionId: activeSessionId, maxDepth: 3 } : { maxDepth: 3 }
        )
        .catch(() => null),
      client.call("skills.list").catch(() => null),
      client.call("memories.list").catch(() => null),
      client.call("settings.get").catch(() => null)
    ]);
    const mountedRoot = env.gitRepoRoot || env.activeRoot || rootPath;
    const nextWorkspaceRoot = env.activeRoot || rootPath;
    const nextWorkspaceKey = normalizeWorkspacePathKey(nextWorkspaceRoot);
    set((s) => ({
      connected: true,
      connectionError: null,
      environment: env,
      workspaceTree: Array.isArray(treeRes) ? treeRes : s.workspaceTree,
      skills: Array.isArray(skillsRes) ? skillsRes : s.skills,
      memories: Array.isArray(memoriesRes) ? memoriesRes : s.memories,
      ...(settingsRes && Array.isArray(settingsRes.mcpServers) ? { settings: settingsRes } : {}),
      recentWorkspaceRoots: mergeRecentWorkspaceRoots(
        s.recentWorkspaceRoots,
        mountedRoot ? [mountedRoot] : []
      ),
      activePresetId: null,
      ...(activeSessionId
        ? {
            sessions: s.sessions.map((item) => {
              if (item.id !== activeSessionId) return item;
              const keepWorktree =
                Boolean(item.worktree) &&
                Boolean(nextWorkspaceKey) &&
                normalizeWorkspacePathKey(item.worktree!.path) === nextWorkspaceKey;
              return {
                ...item,
                workspaceRoot: nextWorkspaceRoot,
                worktree: keepWorktree ? item.worktree : undefined
              };
            }),
            ...(s.activeEphemeralSession?.id === activeSessionId
              ? {
                  activeEphemeralSession: {
                    ...s.activeEphemeralSession,
                    workspaceRoot: nextWorkspaceRoot
                  }
                }
              : {})
          }
        : {}),
      ...(s.activeSessionId === null
        ? {
            pendingSessionWorkspaceRoot: nextWorkspaceRoot,
            pendingSessionUseWorktree: isEnvironmentGitRepo(env)
              ? Boolean(s.settings?.worktreePreferences?.defaultUseWorktree)
              : false
          }
        : {})
    }));
    await refreshBaselineContext(get, set);
  },

  listGitBranches: async () => {
    const { client, activeSessionId, environment } = get();
    const fallback = (): GitBranchList => {
      const isGitRepo = isEnvironmentGitRepo(environment);
      const currentBranch = environment?.gitBranch;
      return {
        isGitRepo,
        ...(currentBranch ? { currentBranch } : {}),
        branches: currentBranch ? [{ name: currentBranch, current: true }] : []
      };
    };
    if (!client || typeof client.call !== "function") {
      return fallback();
    }
    try {
      const res = await client.call(
        "workspace.gitBranches",
        activeSessionId ? { sessionId: activeSessionId } : undefined
      );
      if (res && typeof res.isGitRepo === "boolean" && Array.isArray(res.branches)) {
        return res;
      }
      return fallback();
    } catch {
      return fallback();
    }
  },

  checkoutGitBranch: async (branch: string) => {
    const { client, activeSessionId } = get();
    const env = await client.call(
      "workspace.checkoutBranch",
      activeSessionId ? { sessionId: activeSessionId, branch } : { branch }
    );
    const [tree, skills, memories, latestSettings] = await Promise.all([
      client.call(
        "workspace.tree",
        activeSessionId ? { sessionId: activeSessionId, maxDepth: 3 } : { maxDepth: 3 }
      ),
      client.call("skills.list"),
      client.call("memories.list"),
      client.call("settings.get").catch(() => null)
    ]);
    set({
      environment: env,
      workspaceTree: tree,
      skills,
      memories,
      ...(latestSettings && Array.isArray(latestSettings.mcpServers)
        ? { settings: latestSettings }
        : {})
    });
    await refreshBaselineContext(get, set);
  },

  refreshSettings: async () => {
    const { client } = get();
    if (!client || typeof client.call !== "function") return;
    try {
      const latest = await client.call("settings.get");
      if (latest && Array.isArray(latest.mcpServers)) {
        set({ settings: latest });
      }
    } catch {
      // 忽略离线或测试简化 mock 场景下的静默刷新失败
    }
  },

  refreshCustomizeAssets: async () => {
    const { client } = get();
    if (!client || typeof client.call !== "function") return;
    try {
      const [skillsRes, memoriesRes] = await Promise.all([
        client.call("skills.list"),
        client.call("memories.list")
      ]);
      set((state) => ({
        skills: Array.isArray(skillsRes) ? skillsRes : state.skills,
        memories: Array.isArray(memoriesRes) ? memoriesRes : state.memories
      }));
    } catch {
      // 忽略离线或测试简化 mock 场景下的静默刷新失败
    }
  },

  toggleSkill: async (id: string, enabled: boolean) => {
    const { client } = get();
    const updated = await client.call("skills.toggle", { id, enabled });
    set((state) => {
      const nextDisabled = new Set(state.settings?.disabledSkillIds ?? []);
      if (enabled) nextDisabled.delete(id);
      else nextDisabled.add(id);
      return {
        skills: state.skills.map((item) =>
          item.id === id ? { ...item, ...updated, enabled } : item
        ),
        settings: state.settings
          ? { ...state.settings, disabledSkillIds: Array.from(nextDisabled) }
          : state.settings
      };
    });
    await refreshBaselineContext(get, set);
    return updated;
  },

  readSkillContent: async (input: { id?: string; path?: string }) => {
    return get().client.call("skills.read", input);
  },

  writeSkill: async (input: {
    id: string;
    scope?: AssetScope;
    content: string;
    mode?: "create" | "edit";
  }) => {
    const { client } = get();
    const saved = await client.call("skills.write", {
      id: input.id,
      scope: input.scope ?? "project",
      content: input.content,
      ...(input.mode ? { mode: input.mode } : {})
    });
    let latestSkills: SkillSummary[] | null = null;
    try {
      const listed = await client.call("skills.list");
      if (Array.isArray(listed)) {
        latestSkills = listed;
      }
    } catch {
      latestSkills = null;
    }
    set((state) => {
      if (latestSkills) {
        return { skills: latestSkills };
      }
      const exists = state.skills.some((item) => item.id === saved.id);
      return {
        skills: exists
          ? state.skills.map((item) => (item.id === saved.id ? saved : item))
          : [...state.skills, saved]
      };
    });
    await refreshBaselineContext(get, set);
    return saved;
  },

  importSkill: async (input: {
    id: string;
    scope?: AssetScope;
    files: SkillImportFileEntry[];
    overwrite?: boolean;
  }) => {
    const { client } = get();
    const saved = await client.call("skills.import", {
      id: input.id,
      scope: input.scope ?? "project",
      files: input.files,
      ...(input.overwrite !== undefined ? { overwrite: input.overwrite } : {})
    });
    let latestSkills: SkillSummary[] | null = null;
    try {
      const listed = await client.call("skills.list");
      if (Array.isArray(listed)) {
        latestSkills = listed;
      }
    } catch {
      latestSkills = null;
    }
    set((state) => {
      if (latestSkills) {
        return { skills: latestSkills };
      }
      const exists = state.skills.some((item) => item.id === saved.id);
      return {
        skills: exists
          ? state.skills.map((item) => (item.id === saved.id ? saved : item))
          : [...state.skills, saved]
      };
    });
    await refreshBaselineContext(get, set);
    return saved;
  },

  toggleMemoryFile: async (path: string, enabled: boolean) => {
    const { client } = get();
    const updated = await client.call("memories.toggle", { path, enabled });
    set((state) => {
      const nextDisabled = new Set(state.settings?.disabledMemoryPaths ?? []);
      if (enabled) nextDisabled.delete(path);
      else nextDisabled.add(path);
      return {
        memories: state.memories.map((item) =>
          item.path === path ? { ...item, ...updated, enabled } : item
        ),
        settings: state.settings
          ? { ...state.settings, disabledMemoryPaths: Array.from(nextDisabled) }
          : state.settings
      };
    });
    await refreshBaselineContext(get, set);
    return updated;
  },

  readMemoryFile: async (path: string) => {
    return get().client.call("memories.read", { path });
  },

  writeMemoryFile: async (path: string, content: string) => {
    const { client } = get();
    const saved = await client.call("memories.write", { path, content });
    set((state) => {
      const exists = state.memories.some((item) => item.path === saved.path);
      const memories = exists
        ? state.memories.map((item) => (item.path === saved.path ? saved : item))
        : [...state.memories, saved];
      return { memories };
    });
    await refreshBaselineContext(get, set);
    return saved;
  },

  toggleMcpServer: async (id: string, enabled: boolean) => {
    const { client } = get();
    await client.call("mcp.toggle", { id, enabled });
    const settings = await client.call("settings.get");
    set((s) => {
      const nextCaps = { ...s.mcpCapabilitiesByServer };
      if (!enabled) {
        delete nextCaps[id];
      }
      return { settings, activePresetId: null, mcpCapabilitiesByServer: nextCaps };
    });
    await refreshBaselineContext(get, set);
  },

  testMcpServer: async (input: { id?: string; server?: McpServerConfig }) => {
    const { client } = get();
    const result = await client.call("mcp.test", input);
    if (!input.server && input.id) {
      const targetId = input.id;
      let latestSettings = get().settings;
      try {
        latestSettings = await client.call("settings.get");
      } catch {
        // 忽略离线或测试简化 mock
      }
      const matchedSrv = latestSettings?.mcpServers?.find((srv) => srv.id === targetId);
      set((s) => {
        const nextCaps = { ...s.mcpCapabilitiesByServer };
        if (result.ok) {
          nextCaps[targetId] = {
            serverId: targetId,
            serverName: matchedSrv?.name ?? targetId,
            enabled: matchedSrv?.enabled ?? true,
            resources: result.resources ?? [],
            prompts: result.prompts ?? [],
            ...(result.resourcesError ? { resourcesError: result.resourcesError } : {}),
            ...(result.promptsError ? { promptsError: result.promptsError } : {}),
            discoveredAt: result.testedAt
          };
        } else if (result.error) {
          const prev = nextCaps[targetId];
          nextCaps[targetId] = {
            serverId: targetId,
            serverName: matchedSrv?.name ?? prev?.serverName ?? targetId,
            enabled: matchedSrv?.enabled ?? prev?.enabled ?? true,
            resources: prev?.resources ?? [],
            prompts: prev?.prompts ?? [],
            error: result.error,
            discoveredAt: result.testedAt
          };
        }
        return {
          ...(latestSettings ? { settings: latestSettings } : {}),
          mcpCapabilitiesByServer: nextCaps
        };
      });
      await refreshBaselineContext(get, set);
    }
    return result;
  },

  loadMcpCapabilities: async (serverId?: string, refresh = false) => {
    const { client } = get();
    if (serverId) {
      set((s) => ({
        mcpCapabilitiesLoadingByServer: {
          ...s.mcpCapabilitiesLoadingByServer,
          [serverId]: true
        }
      }));
    }
    try {
      const list = await client.call("mcp.listCapabilities", {
        ...(serverId ? { serverId } : {}),
        ...(refresh ? { refresh } : {})
      });
      set((s) => {
        const nextCaps = { ...s.mcpCapabilitiesByServer };
        for (const snap of list) {
          nextCaps[snap.serverId] = snap;
        }
        const nextLoading = { ...s.mcpCapabilitiesLoadingByServer };
        if (serverId) {
          nextLoading[serverId] = false;
        }
        return {
          mcpCapabilitiesByServer: nextCaps,
          mcpCapabilitiesLoadingByServer: nextLoading
        };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (serverId) {
        const srv = get().settings?.mcpServers?.find((item) => item.id === serverId);
        set((s) => ({
          mcpCapabilitiesLoadingByServer: {
            ...s.mcpCapabilitiesLoadingByServer,
            [serverId]: false
          },
          mcpCapabilitiesByServer: {
            ...s.mcpCapabilitiesByServer,
            [serverId]: {
              serverId,
              serverName: srv?.name ?? serverId,
              enabled: srv?.enabled ?? true,
              resources: s.mcpCapabilitiesByServer[serverId]?.resources ?? [],
              prompts: s.mcpCapabilitiesByServer[serverId]?.prompts ?? [],
              error: msg,
              discoveredAt: new Date().toISOString()
            }
          }
        }));
      }
      throw err;
    }
  },

  readMcpResource: async (serverId: string, uri: string) => {
    return get().client.call("mcp.readResource", { serverId, uri });
  },

  getMcpPrompt: async (input: {
    serverId: string;
    name: string;
    arguments?: Record<string, string>;
  }) => {
    return get().client.call("mcp.getPrompt", input);
  },

  applyMcpPrompt: async ({
    serverId,
    name,
    displayName,
    arguments: promptArgs,
    mode = "fill"
  }: {
    serverId: string;
    name: string;
    displayName?: string;
    arguments?: Record<string, string>;
    mode?: "fill" | "send";
  }) => {
    const res = await get().client.call("mcp.getPrompt", {
      serverId,
      name,
      ...(promptArgs && Object.keys(promptArgs).length > 0 ? { arguments: promptArgs } : {})
    });
    const label = displayName?.trim() || res.name;
    const text = res.renderedText.trim();
    if (!text) {
      get().showToast(`提示词「${label}」内容为空`);
      return res;
    }
    set({ settingsModalOpen: false, customizeModalOpen: false });
    if (mode === "send") {
      const cur = get();
      if (
        cur.activeSessionStatus === "running" ||
        isAwaitingInterruptStatus(cur.activeSessionStatus) ||
        cur.pendingInterrupt !== null
      ) {
        cur.insertIntoComposer(text, "replace");
        cur.showToast(`当前会话忙碌，已将提示词「${label}」填入输入框`);
        return res;
      }
      const sent = await cur.sendMessage(text);
      if (sent) {
        get().showToast(`已发送提示词「${label}」`);
      } else {
        get().insertIntoComposer(text, "replace");
        get().showToast(`已将提示词「${label}」填入输入框`);
      }
      return res;
    }
    get().insertIntoComposer(text, "replace");
    get().showToast(`已将提示词「${label}」填入输入框`);
    return res;
  },

  togglePlugin: async (id: string, enabled: boolean) => {
    const { settings } = get();
    if (!settings) return;
    const nextPlugins = (settings.plugins ?? []).map((p) =>
      p.id === id ? { ...p, enabled } : p
    );
    await get().updateSettings({ plugins: nextPlugins });
  },

  upsertPlugin: async (plugin: PluginConfig) => {
    const { settings } = get();
    if (!settings) return;
    const existing = settings.plugins ?? [];
    const exists = existing.some((p) => p.id === plugin.id);
    const nextPlugins = exists
      ? existing.map((p) => (p.id === plugin.id ? plugin : p))
      : [...existing, plugin];
    await get().updateSettings({ plugins: nextPlugins });
  },

  deletePlugin: async (pluginId: string) => {
    const { settings } = get();
    if (!settings) return;
    const nextPlugins = (settings.plugins ?? []).filter((p) => p.id !== pluginId);
    await get().updateSettings({ plugins: nextPlugins });
  },

  upsertMcpServer: async (server: McpServerConfig) => {
    const settings = get().settings;
    if (!settings) return;
    const existing = settings.mcpServers ?? [];
    const exists = existing.some((s) => s.id === server.id);
    const nextMcpServers = exists
      ? existing.map((s) => (s.id === server.id ? server : s))
      : [...existing, server];
    await get().updateSettings({ mcpServers: nextMcpServers });
    set((s) => {
      const nextCaps = { ...s.mcpCapabilitiesByServer };
      delete nextCaps[server.id];
      return { mcpCapabilitiesByServer: nextCaps };
    });
  },

  deleteMcpServer: async (serverId: string) => {
    const settings = get().settings;
    if (!settings) return;
    const nextMcpServers = (settings.mcpServers ?? []).filter((s) => s.id !== serverId);
    await get().updateSettings({ mcpServers: nextMcpServers });
    set((s) => {
      const nextCaps = { ...s.mcpCapabilitiesByServer };
      delete nextCaps[serverId];
      return { mcpCapabilitiesByServer: nextCaps };
    });
  },

  savePreset: async (name: string) => {
    const { client, presets } = get();
    const trimmedName = name.trim() || "默认工作区";
    const existing = presets.find((p) => p.name.trim() === trimmedName);
    const preset = buildPresetFromCurrentState(get(), {
      id: existing?.id ?? `preset_${Date.now()}`,
      name: trimmedName,
      createdAt: existing?.createdAt ?? new Date().toISOString()
    });
    const saved = await client.call("preset.save", preset);
    set((s) => ({
      presets: [saved, ...s.presets.filter((p) => p.id !== saved.id)],
      activePresetId: saved.id
    }));
    get().showToast(`已保存环境预设「${saved.name}」`);
    return saved;
  },

  renamePreset: async (presetId: string, name: string) => {
    const { client, presets } = get();
    const target = presets.find((p) => p.id === presetId);
    if (!target) {
      throw new Error("未找到指定的环境预设。");
    }
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error("预设名称不能为空。");
    }
    if (presets.some((p) => p.id !== presetId && p.name.trim() === trimmed)) {
      throw new Error("已存在同名的环境预设。");
    }
    if (target.name === trimmed) {
      return target;
    }
    const saved = await client.call("preset.save", {
      ...target,
      name: trimmed
    });
    set((s) => ({
      presets: s.presets.map((p) => (p.id === saved.id ? saved : p))
    }));
    get().showToast(`已重命名环境预设「${saved.name}」`);
    return saved;
  },

  updatePresetFromCurrent: async (presetId: string) => {
    const { client, presets } = get();
    const target = presets.find((p) => p.id === presetId);
    if (!target) {
      throw new Error("未找到指定的环境预设。");
    }
    const updated = buildPresetFromCurrentState(get(), {
      id: target.id,
      name: target.name,
      createdAt: target.createdAt
    });
    const saved = await client.call("preset.save", updated);
    set((s) => ({
      presets: s.presets.map((p) => (p.id === saved.id ? saved : p)),
      activePresetId: saved.id
    }));
    get().showToast(`已更新环境预设「${saved.name}」`);
    return saved;
  },

  applyPreset: async (presetId: string) => {
    const { presets } = get();
    const preset = presets.find((p) => p.id === presetId);
    if (!preset) {
      throw new Error("未找到指定的环境预设。");
    }

    try {
      const targetRoot = preset.workspaceRoots.find((r) => Boolean(r && r.trim()));
      const currentRoot = get().environment?.activeRoot ?? "";
      if (
        targetRoot &&
        currentRoot.replaceAll("\\", "/") !== targetRoot.replaceAll("\\", "/")
      ) {
        await get().mountFolder(targetRoot);
      }

      const activeSession = get().sessions.find((item) => item.id === get().activeSessionId);
      const currentMode =
        activeSession?.permissionMode ??
        get().pendingSessionPermissionMode ??
        get().settings?.permissionMode ??
        "auto";
      if (currentMode !== preset.permissionMode) {
        await get().setPermissionMode(preset.permissionMode);
      }

      await syncPresetMcpConnectors(get, set, preset);

      set((s) => ({
        activePresetId: preset.id,
        ...(s.activeSessionId === null && targetRoot
          ? { pendingSessionWorkspaceRoot: targetRoot }
          : {})
      }));
      get().showToast(`已应用环境预设「${preset.name}」`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      get().showToast(`应用环境预设失败：${msg}`);
      throw error;
    }
  },

  deletePreset: async (presetId: string) => {
    const { client, presets } = get();
    const target = presets.find((p) => p.id === presetId);
    try {
      await client.call("preset.delete", { id: presetId });
      set((s) => ({
        presets: s.presets.filter((p) => p.id !== presetId),
        activePresetId: s.activePresetId === presetId ? null : s.activePresetId
      }));
      get().showToast(target ? `已删除环境预设「${target.name}」` : "已删除环境预设");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      get().showToast(`删除环境预设失败：${msg}`);
      throw error;
    }
  },

  saveArtifactToWorkspace: async (artifact: ArtifactRecord, targetPath?: string) => {
    const { client, activeSessionId, sessions, showToast } = get();
    const activeSession = sessions.find((s) => s.id === activeSessionId);
    const pathToSave = targetPath?.trim() || resolveArtifactWorkspacePath(artifact);
    try {
      const res = await client.call(
        "workspace.writeFile",
        activeSession?.worktree
          ? { sessionId: activeSession.id, path: pathToSave, content: artifact.content }
          : { path: pathToSave, content: artifact.content }
      );
      await get().refreshWorkspaceTree();
      showToast(`已保存到工作区：${res.path}`);
      return res.path;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      showToast(`保存到工作区失败：${msg}`);
      throw error;
    }
  },

  upsertRoutine: async (routine: RoutineDefinition) => {
    const { client } = get();
    await client.call("routine.upsert", routine);
    const routines = await client.call("routine.list");
    set({ routines });
  },

  deleteRoutine: async (id: string) => {
    const { client } = get();
    await client.call("routine.delete", { id });
    const routines = await client.call("routine.list");
    set({ routines });
  },

  triggerRoutine: async (id: string) => {
    if (needsLocalDaemonRuntimeContextRefresh(get())) {
      await get().syncLocalDaemonRuntimeContext();
    }
    const { client } = get();
    const res = await client.call("routine.trigger", { id, trigger: "manual" });
    const sessions = await client.call("session.list");
    set({ sessions, routinesModalOpen: false });
    await get().selectSession(res.sessionId, true);
  },

  updateSettings: async (patch: HarnessSettingsPatch) => {
    const { client } = get();
    const saved = await client.call("settings.update", patch);
    set((s) => ({
      settings: saved,
      ...(patch.worktreePreferences?.defaultUseWorktree !== undefined &&
      s.activeSessionId === null
        ? {
            pendingSessionUseWorktree: isEnvironmentGitRepo(s.environment)
              ? Boolean(saved.worktreePreferences?.defaultUseWorktree)
              : false
          }
        : {})
    }));
    if (patch.plugins !== undefined || patch.disabledSkillIds !== undefined) {
      try {
        const refreshedSkills = await client.call("skills.list");
        if (Array.isArray(refreshedSkills)) {
          set({ skills: refreshedSkills });
        }
      } catch {
        // 忽略未实现 skills.list 的简化测试 mock
      }
    }
    if (patch.autoArchivePolicy !== undefined) {
      try {
        const refreshedSessions = await client.call("session.list");
        if (Array.isArray(refreshedSessions)) {
          set({ sessions: refreshedSessions.filter((item) => !item.isEphemeral) });
        }
      } catch {
        // 忽略未实现 session.list 的简化测试 mock
      }
    }
    await refreshBaselineContext(get, set);
  },

  upsertProvider: async (provider: ProviderConfig) => {
    const { settings, authStatus, executionMode } = get();
    if (authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    if (!settings) return;
    const localProviders = (settings.providers ?? []).filter((p) => !p.managed);
    const localModels = (settings.models ?? []).filter((m) => !m.managed);
    const exists = localProviders.some((p) => p.id === provider.id);
    const nextLocalProvider: ProviderConfig = {
      ...provider,
      scope: "local",
      managed: false
    };
    const nextLocalProviders = exists
      ? localProviders.map((p) => (p.id === provider.id ? nextLocalProvider : p))
      : [...localProviders, nextLocalProvider];
    const nextLocalModels = localModels.map((m) =>
      m.providerId === provider.id
        ? { ...m, provider: provider.type, providerName: provider.name }
        : m
    );
    const activeModelId = pickNextActiveModelId({
      ...settings,
      providers: [...(settings.providers ?? []).filter((p) => p.managed), ...nextLocalProviders],
      models: [...(settings.models ?? []).filter((m) => m.managed), ...nextLocalModels]
    });
    await get().updateSettings({
      providers: nextLocalProviders,
      models: nextLocalModels,
      activeModelId
    });
  },

  deleteProvider: async (providerId: string) => {
    const { settings, authStatus, executionMode } = get();
    if (authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    if (!settings) return;
    const target = (settings.providers ?? []).find((p) => p.id === providerId);
    if (target?.managed) return;
    const nextLocalProviders = (settings.providers ?? []).filter(
      (p) => !p.managed && p.id !== providerId
    );
    const nextLocalModels = (settings.models ?? []).filter(
      (m) => !m.managed && m.providerId !== providerId
    );
    const activeModelId = pickNextActiveModelId({
      ...settings,
      providers: [...(settings.providers ?? []).filter((p) => p.managed), ...nextLocalProviders],
      models: [...(settings.models ?? []).filter((m) => m.managed), ...nextLocalModels]
    });
    await get().updateSettings({
      providers: nextLocalProviders,
      models: nextLocalModels,
      activeModelId
    });
  },

  toggleProviderEnabled: async (providerId: string, enabled: boolean) => {
    const { settings, authStatus, executionMode } = get();
    if (authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    if (!settings) return;
    const target = (settings.providers ?? []).find((p) => p.id === providerId);
    if (target?.managed) return;
    const nextLocalProviders = (settings.providers ?? [])
      .filter((p) => !p.managed)
      .map((p) => (p.id === providerId ? { ...p, enabled } : p));
    const activeModelId = pickNextActiveModelId({
      ...settings,
      providers: [...(settings.providers ?? []).filter((p) => p.managed), ...nextLocalProviders]
    });
    await get().updateSettings({
      providers: nextLocalProviders,
      activeModelId
    });
  },

  fetchProviderModels: async (input) => {
    const { client, authStatus, executionMode } = get();
    if (authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    const res = await client.call("provider.fetchModels", input);
    return res.models;
  },

  fetchAndSyncProviderModels: async (providerId: string) => {
    const { client, authStatus, executionMode } = get();
    if (authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    const res = await client.call("provider.fetchModels", { providerId });
    const latest = get().settings;
    if (!latest) return 0;
    const provider = (latest.providers ?? []).find((p) => p.id === providerId && !p.managed);
    if (!provider) return 0;

    const existingLocalModels = (latest.models ?? []).filter((m) => !m.managed);
    const otherLocalModels = existingLocalModels.filter((m) => m.providerId !== providerId);
    const currentProviderModels = existingLocalModels.filter((m) => m.providerId === providerId);
    const existingByModel = new Map(currentProviderModels.map((m) => [m.model, m]));
    const discoveredNames = new Set(res.models.map((d) => d.model));

    const syncedModels: ModelConfig[] = res.models.map((d) => {
      const prev = existingByModel.get(d.model);
      if (prev) {
        return {
          ...prev,
          provider: provider.type,
          scope: "local",
          managed: false,
          catalogModelId: prev.catalogModelId ?? d.catalogModelId ?? null,
          supportsVision: prev.supportsVision ?? d.supportsVision,
          supportsReasoning: prev.supportsReasoning ?? d.supportsReasoning,
          supportedReasoningEfforts:
            prev.supportedReasoningEfforts && prev.supportedReasoningEfforts.length > 0
              ? prev.supportedReasoningEfforts
              : d.supportedReasoningEfforts,
          contextWindowTokens: prev.contextWindowTokens || d.contextWindowTokens || 128_000,
          maxOutputTokens: prev.maxOutputTokens || d.maxOutputTokens || 16_384
        };
      }
      const supportsReasoning = d.supportsReasoning;
      const supportedEfforts =
        supportsReasoning === true ? (d.supportedReasoningEfforts ?? []) : undefined;
      return {
        id: `${providerId}::${d.model}`,
        providerId,
        providerName: provider.name,
        provider: provider.type,
        model: d.model,
        label: d.label || d.model,
        enabled: false,
        catalogModelId: d.catalogModelId ?? null,
        supportsVision: d.supportsVision,
        supportsReasoning,
        supportedReasoningEfforts: supportedEfforts,
        reasoningEffort:
          d.defaultReasoningEffort ??
          (supportedEfforts && supportedEfforts.length > 0
            ? supportedEfforts[supportedEfforts.length - 1]
            : undefined) ??
          "xhigh",
        contextWindowTokens: d.contextWindowTokens ?? 128_000,
        maxOutputTokens: d.maxOutputTokens ?? 16_384,
        temperature: 0.2,
        fallbackModels: [],
        scope: "local",
        managed: false
      };
    });

    const manualModels = currentProviderModels.filter((m) => !discoveredNames.has(m.model));
    await get().updateSettings({
      models: [...otherLocalModels, ...syncedModels, ...manualModels]
    });
    return res.models.length;
  },

  loadModelCatalog: async () => {
    const { client, controlCenterClient, authStatus, executionMode } = get();
    set({ modelCatalogLoading: true });
    try {
      let res;
      if (authStatus === "authenticated" && executionMode === "cloud" && controlCenterClient.getAccessToken()) {
        res = await controlCenterClient.listModelCatalog({ limit: 500 });
      } else {
        try {
          res = await client.call("modelCatalog.list", { limit: 500 });
        } catch (err) {
          if (authStatus === "authenticated" && controlCenterClient.getAccessToken()) {
            res = await controlCenterClient.listModelCatalog({ limit: 500 });
          } else {
            throw err;
          }
        }
      }
      if (res && Array.isArray(res.items)) {
        set({
          modelCatalog: res.items,
          modelCatalogVendors: Array.isArray(res.vendors) ? res.vendors : [],
          modelCatalogSyncStatus: res.syncStatus ?? null
        });
      }
    } catch {
      // 忽略离线或未提供 modelCatalog RPC 的测试环境异常
    } finally {
      set({ modelCatalogLoading: false });
    }
  },

  syncModelCatalog: async () => {
    const { client, authStatus, executionMode } = get();
    if (authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用同步本地模型目录。");
    }
    set({ modelCatalogSyncing: true });
    try {
      const res = await client.call("modelCatalog.sync", { force: true });
      await get().loadModelCatalog();
      set({ modelCatalogSyncStatus: res.syncStatus });
      return res.total;
    } finally {
      set({ modelCatalogSyncing: false });
    }
  },

  matchModelCatalog: async (modelKey, providerType) => {
    const { client, controlCenterClient, authStatus, executionMode } = get();
    if (authStatus === "authenticated" && executionMode === "cloud" && controlCenterClient.getAccessToken()) {
      const res = await controlCenterClient.matchModelCatalog({ modelKey, providerType });
      return res.matches;
    }
    const res = await client.call("modelCatalog.match", { modelKey, providerType });
    return res.matches;
  },

  addCustomModel: async (providerId, input) => {
    const { settings, authStatus, executionMode } = get();
    if (authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    if (!settings) return;
    const provider = (settings.providers ?? []).find((p) => p.id === providerId && !p.managed);
    const modelName = input.model.trim();
    if (!provider || !modelName) return;

    const existingLocalModels = (settings.models ?? []).filter((m) => !m.managed);
    const match = existingLocalModels.find(
      (m) => m.providerId === providerId && m.model === modelName
    );
    const targetId = match?.id ?? `${providerId}::${modelName}`;
    const enabled = input.enabled ?? true;
    const supportsReasoning = input.supportsReasoning ?? match?.supportsReasoning ?? false;
    const supportedEfforts = supportsReasoning
      ? (input.supportedReasoningEfforts ?? match?.supportedReasoningEfforts ?? [])
      : [];

    const nextLocalModels: ModelConfig[] = match
      ? existingLocalModels.map((m) =>
          m.id === match.id
            ? {
                ...m,
                enabled,
                label: input.label?.trim() || m.label,
                catalogModelId:
                  input.catalogModelId !== undefined ? input.catalogModelId : m.catalogModelId,
                supportsVision:
                  input.supportsVision !== undefined ? input.supportsVision : m.supportsVision,
                supportsReasoning,
                supportedReasoningEfforts: supportedEfforts,
                reasoningEffort: input.reasoningEffort ?? m.reasoningEffort,
                contextWindowTokens: input.contextWindowTokens ?? m.contextWindowTokens,
                maxOutputTokens: input.maxOutputTokens ?? m.maxOutputTokens,
                scope: "local",
                managed: false
              }
            : m
        )
      : [
          ...existingLocalModels,
          {
            id: targetId,
            providerId,
            providerName: provider.name,
            provider: provider.type,
            model: modelName,
            label: input.label?.trim() || modelName,
            enabled,
            catalogModelId: input.catalogModelId ?? null,
            supportsVision: input.supportsVision ?? false,
            supportsReasoning,
            supportedReasoningEfforts: supportedEfforts,
            reasoningEffort:
              input.reasoningEffort ??
              supportedEfforts[supportedEfforts.length - 1] ??
              "xhigh",
            contextWindowTokens: input.contextWindowTokens ?? 128_000,
            maxOutputTokens: input.maxOutputTokens ?? 16_384,
            temperature: 0.2,
            fallbackModels: [],
            scope: "local",
            managed: false
          }
        ];

    const activeModelId = pickNextActiveModelId(
      {
        ...settings,
        models: [...(settings.models ?? []).filter((m) => m.managed), ...nextLocalModels]
      },
      enabled ? targetId : undefined
    );
    await get().updateSettings({ models: nextLocalModels, activeModelId });
  },

  toggleModelEnabled: async (modelId: string, enabled: boolean) => {
    const { settings, authStatus, executionMode } = get();
    if (authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    if (!settings) return;
    const target = (settings.models ?? []).find((m) => m.id === modelId);
    if (!target || target.managed) return;
    const nextLocalModels = (settings.models ?? [])
      .filter((m) => !m.managed)
      .map((m) => (m.id === modelId ? { ...m, enabled } : m));
    const hadValidActive = getEnabledModels(settings).some(
      (m) => m.id === settings.activeModelId
    );
    const activeModelId = pickNextActiveModelId(
      {
        ...settings,
        models: [...(settings.models ?? []).filter((m) => m.managed), ...nextLocalModels]
      },
      enabled && !hadValidActive ? modelId : undefined
    );
    await get().updateSettings({ models: nextLocalModels, activeModelId });
  },

  updateModelConfig: async (modelId, patch) => {
    const { settings, authStatus, executionMode } = get();
    if (authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    if (!settings) return;
    const target = (settings.models ?? []).find((m) => m.id === modelId);
    if (!target || target.managed) return;
    const nextLocalModels = (settings.models ?? [])
      .filter((m) => !m.managed)
      .map((m) => (m.id === modelId ? { ...m, ...patch } : m));
    await get().updateSettings({ models: nextLocalModels });
  },

  deleteModel: async (modelId: string) => {
    const { settings, authStatus, executionMode } = get();
    if (authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    if (!settings) return;
    const target = (settings.models ?? []).find((m) => m.id === modelId);
    if (!target || target.managed) return;
    const nextLocalModels = (settings.models ?? []).filter((m) => !m.managed && m.id !== modelId);
    const activeModelId = pickNextActiveModelId({
      ...settings,
      models: [...(settings.models ?? []).filter((m) => m.managed), ...nextLocalModels]
    });
    await get().updateSettings({ models: nextLocalModels, activeModelId });
  },

  refreshWorkspaceTree: async () => {
    const { client, activeSessionId, sessions } = get();
    if (!client || typeof client.call !== "function") return;
    try {
      const activeSession = sessions.find((s) => s.id === activeSessionId);
      const tree = await client.call(
        "workspace.tree",
        activeSession?.worktree ? { sessionId: activeSession.id, maxDepth: 3 } : { maxDepth: 3 }
      );
      if (Array.isArray(tree)) {
        set({ workspaceTree: tree });
      }
    } catch {
      // 忽略自动刷新期间的网络或离线异常，保留既有目录树避免视图闪断
    }
  },

  refreshCloudBotsAndMembers: async () => {
    const { executionMode, client, controlCenterClient, authStatus } = get();
    if (executionMode !== "cloud") return;
    const seq = ++cloudBotRefreshSeq;
    const startEpoch = serverEpoch;
    const [botsRes, membersRes] = await Promise.all([
      client.call("bot.list", {}).catch(() => null),
      authStatus === "authenticated"
        ? controlCenterClient.listOrgMembers().catch(() => null)
        : Promise.resolve(null)
    ]);
    if (seq !== cloudBotRefreshSeq || startEpoch !== serverEpoch) return;
    set((s) => {
      if (s.executionMode !== "cloud") return {};
      const nextBots = Array.isArray(botsRes)
        ? botsRes.filter((b) => !deletingBotIds.has(b.id) && !deletedBotIds.has(b.id))
        : null;
      const memberMap = Array.isArray(membersRes)
        ? new Map(membersRes.map((m) => [m.userId, m]))
        : null;
      const selfUpdated = s.currentUser && memberMap ? memberMap.get(s.currentUser.id) : undefined;
      const nextCurrentUser = selfUpdated
        ? (() => {
            const { avatar: _oldAvatar, ...restUser } = s.currentUser!;
            return {
              ...restUser,
              displayName: selfUpdated.displayName,
              ...(selfUpdated.avatar ? { avatar: selfUpdated.avatar } : {})
            };
          })()
        : s.currentUser;
      const nextSessions = memberMap
        ? s.sessions.map((sess) => {
            if (!sess.participants) return sess;
            let changed = false;
            const nextParticipants = sess.participants.map((part) => {
              if (part.type !== "user") return part;
              const member = memberMap.get(part.id);
              if (!member) return part;
              changed = true;
              const { avatar: _oldAvatar, ...restPart } = part;
              return {
                ...restPart,
                name: member.displayName,
                ...(member.avatar ? { avatar: member.avatar } : {})
              };
            });
            return changed ? { ...sess, participants: nextParticipants } : sess;
          })
        : s.sessions;
      const nextMessages = memberMap
        ? s.messages.map((msg) => {
            if (msg.sender?.kind !== "user") return msg;
            const member = memberMap.get(msg.sender.id);
            if (!member) return msg;
            const { avatar: _oldAvatar, ...restSender } = msg.sender;
            return {
              ...msg,
              sender: {
                ...restSender,
                name: member.displayName,
                ...(member.avatar ? { avatar: member.avatar } : {})
              }
            };
          })
        : s.messages;
      return {
        ...(nextBots ? { bots: nextBots } : {}),
        ...(Array.isArray(membersRes) ? { orgMembers: membersRes } : {}),
        ...(selfUpdated ? { currentUser: nextCurrentUser } : {}),
        ...(memberMap ? { sessions: nextSessions, messages: nextMessages } : {})
      };
    });
  },

  openCustomizeForBot: (botId) => {
    set({
      customizeModalOpen: true,
      customizeTargetBotId: botId,
      toastMessage: null
    });
  },

  uploadBotAvatar: async (file) => {
    const { controlCenterClient, activeOrg, currentUser } = get();
    const baseUrl = controlCenterClient.getBaseUrl();
    const buffer =
      typeof file.arrayBuffer === "function"
        ? await file.arrayBuffer()
        : await new Response(file).arrayBuffer();
    const contentBase64 = arrayBufferToBase64(buffer);
    const uploaded = await controlCenterClient.uploadBotAvatar({
      contentBase64,
      mimeType: file.type || undefined
    });
    const dataUrl = `data:${uploaded.mimeType};base64,${contentBase64}`;
    if (get().currentUser?.id === currentUser?.id && get().activeOrg?.id === activeOrg?.id && controlCenterClient.getBaseUrl() === baseUrl) {
      seedBotAvatarCache(baseUrl, uploaded.url, dataUrl);
    }
    return {
      kind: "upload",
      avatarId: uploaded.avatarId,
      url: uploaded.url
    };
  },

  createCloudBot: async (input) => {
    const { executionMode, client } = get();
    if (executionMode !== "cloud") return null;
    const created = await client.call("bot.create", {
      name: input.name.trim(),
      instructions: input.instructions,
      ...(input.avatar ? { avatar: input.avatar } : {})
    });
    cloudBotRefreshSeq += 1;
    deletedBotIds.delete(created.bot.id);
    set((s) => ({
      bots: [...s.bots.filter((b) => b.id !== created.bot.id), created.bot],
      sessions: [
        created.session,
        ...s.sessions.filter((sess) => sess.id !== created.session.id)
      ]
    }));
    clearCloudSessionBuckets();
    syncCurrentBucketMetaToCache(get());
    await get().selectSession(created.session.id, true);
    return created.session;
  },

  getCloudBotDetail: async (botId) => {
    const { client } = get();
    return client.call("bot.get", { botId });
  },

  updateCloudBot: async (patch) => {
    const { client } = get();
    const updated = await client.call("bot.update", patch);
    cloudBotRefreshSeq += 1;
    set((s) => {
      const updatedSummary: BotSummary = {
        id: updated.id,
        name: updated.name,
        ...(updated.avatar ? { avatar: updated.avatar } : {}),
        instructions: updated.instructions,
        dmSessionId: updated.dmSessionId,
        ...(updated.isOwner !== undefined ? { isOwner: updated.isOwner } : {}),
        ...(updated.shareScope !== undefined ? { shareScope: updated.shareScope } : {}),
        ...(updated.sharedUserIds !== undefined ? { sharedUserIds: updated.sharedUserIds } : {}),
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt
      };
      const exists = s.bots.some((b) => b.id === updated.id);
      return {
        bots: exists
          ? s.bots.map((b) =>
              b.id === updated.id
                ? {
                    ...b,
                    name: updated.name,
                    instructions: updated.instructions,
                    ...(updated.avatar ? { avatar: updated.avatar } : {}),
                    dmSessionId: updated.dmSessionId,
                    ...(updated.isOwner !== undefined ? { isOwner: updated.isOwner } : {}),
                    ...(updated.shareScope !== undefined ? { shareScope: updated.shareScope } : {}),
                    ...(updated.sharedUserIds !== undefined
                      ? { sharedUserIds: updated.sharedUserIds }
                      : {}),
                    updatedAt: updated.updatedAt
                  }
                : b
            )
          : [...s.bots, updatedSummary],
        ...(s.activeSessionBotProfile?.id === updated.id
          ? {
              activeSessionBotProfile: {
                ...s.activeSessionBotProfile,
                name: updated.name,
                instructions: updated.instructions,
                ...(updated.avatar ? { avatar: updated.avatar } : {})
              }
            }
          : {}),
        sessions: s.sessions.map((sess) => {
          const nextParticipants = sess.participants?.map((part) =>
            part.type === "bot" && part.id === updated.id
              ? {
                  ...part,
                  name: updated.name,
                  ...(updated.avatar ? { avatar: updated.avatar } : {})
                }
              : part
          );
          if (sess.kind === "bot_dm" && sess.botId === updated.id) {
            return {
              ...sess,
              title: updated.name,
              ...(nextParticipants ? { participants: nextParticipants } : {})
            };
          }
          return nextParticipants ? { ...sess, participants: nextParticipants } : sess;
        }),
        messages: s.messages.map((msg) =>
          msg.sender?.kind === "bot" && msg.sender.id === updated.id
            ? {
                ...msg,
                sender: {
                  ...msg.sender,
                  name: updated.name,
                  ...(updated.avatar ? { avatar: updated.avatar } : {})
                }
              }
            : msg
        ),
        botRouterStates: s.botRouterStates.map((act) =>
          act.botId === updated.id ? { ...act, botName: updated.name } : act
        ),
        sessionTickets: s.sessionTickets.map((t) =>
          t.botId === updated.id ? { ...t, botName: updated.name } : t
        )
      };
    });
    clearCloudSessionBuckets();
    return updated;
  },

  deleteCloudBot: async (botId) => {
    const { client, bots, activeSessionId, sessions } = get();
    const targetBot = bots.find((b) => b.id === botId);
    const removedDmIds = new Set(
      sessions
        .filter((sess) => sess.kind === "bot_dm" && sess.botId === botId)
        .map((sess) => sess.id)
    );
    if (targetBot?.dmSessionId) {
      removedDmIds.add(targetBot.dmSessionId);
    }
    deletingBotIds.add(botId);
    cloudBotRefreshSeq += 1;
    try {
      await client.call("bot.delete", { botId });
    } catch (err) {
      deletingBotIds.delete(botId);
      throw err;
    }
    deletingBotIds.delete(botId);
    deletedBotIds.add(botId);
    cloudBotRefreshSeq += 1;
    if (activeSessionId && removedDmIds.has(activeSessionId)) {
      clearActiveSubscription();
    }
    set((s) => ({
      bots: s.bots.filter((b) => b.id !== botId),
      sessions: s.sessions
        .filter((sess) => !(sess.kind === "bot_dm" && sess.botId === botId))
        .map((sess) =>
          sess.kind === "group" && sess.participants
            ? {
                ...sess,
                participants: sess.participants.filter(
                  (p) => !(p.type === "bot" && p.id === botId)
                )
              }
            : sess
        ),
      botRouterStates: s.botRouterStates.filter((r) => r.botId !== botId),
      sessionTickets: s.sessionTickets.filter((t) => t.botId !== botId),
      pendingBotAttentions: s.pendingBotAttentions.filter((a) => a.botId !== botId),
      activeThreadTickets: s.activeThreadTickets.filter((t) => t.botId !== botId),
      ...(s.selectedTicketDetail?.botId === botId ? { selectedTicketDetail: null } : {}),
      ...(s.activeSessionBotProfile &&
      (s.activeSessionBotProfile.id === botId ||
        removedDmIds.has(s.activeSessionBotProfile.sessionId))
        ? { activeSessionBotProfile: null }
        : {})
    }));
    clearCloudSessionBuckets();
    syncCurrentBucketMetaToCache(get());
    if (activeSessionId && removedDmIds.has(activeSessionId)) {
      const remaining = get().sessions.filter((sess) => !sess.isArchived);
      if (remaining[0]) {
        await get().selectSession(remaining[0].id, true);
      } else {
        await get().createNewSession();
      }
      syncCurrentBucketMetaToCache(get());
    }
  },

  openOrCreateUserDm: async (peerUserId) => {
    const { executionMode, client } = get();
    const cleanPeerId = peerUserId.trim();
    if (executionMode !== "cloud" || !cleanPeerId) return null;
    const dmSession = await client.call("session.create", {
      kind: "user_dm",
      peerUserId: cleanPeerId
    });
    set((s) => ({
      sessions: [
        dmSession,
        ...s.sessions.filter((sess) => sess.id !== dmSession.id)
      ]
    }));
    clearCloudSessionBuckets();
    syncCurrentBucketMetaToCache(get());
    await get().selectSession(dmSession.id, true);
    return dmSession;
  },

  forwardArtifact: async (source, target) => {
    const { client, activeSessionId, sessions, settings, executionMode, showToast } = get();
    try {
      let fileName = "";
      let contentBase64 = "";
      let mimeType: string | undefined;

      if (source.kind === "artifact") {
        fileName = buildArtifactExportFileName(source.artifact);
        const bytes = new TextEncoder().encode(source.artifact.content);
        const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        contentBase64 = arrayBufferToBase64(ab);
        mimeType = inferMimeTypeFromFilename(fileName);
      } else {
        const readSessionId = source.sessionId ?? activeSessionId ?? undefined;
        let bin: {
          name?: string;
          contentBase64: string;
          mimeType?: string;
        };
        if (typeof client.readWorkspaceFileBinary === "function") {
          bin = await client.readWorkspaceFileBinary({
            path: source.path,
            ...(readSessionId ? { sessionId: readSessionId } : {})
          });
        } else {
          const rawRes = await client.call("workspace.readFile", {
            path: source.path,
            ...(readSessionId ? { sessionId: readSessionId } : {}),
            encoding: "base64"
          });
          if (typeof rawRes?.contentBase64 !== "string") {
            throw new Error("无法读取该文件的原始内容。");
          }
          bin = {
            contentBase64: rawRes.contentBase64,
            mimeType: rawRes.mimeType
          };
        }
        fileName = source.name.trim() || bin.name || "attachment";
        contentBase64 = bin.contentBase64;
        mimeType = source.mimeType || bin.mimeType || inferMimeTypeFromFilename(fileName);
      }

      let targetSessionId = "";
      let targetLabel = "";

      if (target.kind === "new_chat") {
        const enabled = getEnabledModels(settings);
        const preferredModelId =
          settings?.activeModelId && enabled.some((m) => m.id === settings.activeModelId)
            ? settings.activeModelId
            : enabled[0]?.id;
        const created = await client.call("session.create", {
          title: fileName.slice(0, 48) || "新对话",
          ...(preferredModelId ? { modelId: preferredModelId } : {})
        });
        targetSessionId = created.id;
        targetLabel = "新对话";
        set((s) => ({
          sessions: [created, ...s.sessions.filter((sess) => sess.id !== created.id)]
        }));
      } else if (target.kind === "bot") {
        const existingDm = sessions.find(
          (sess) => sess.kind === "bot_dm" && sess.botId === target.botId
        );
        if (existingDm) {
          targetSessionId = existingDm.id;
        } else {
          const dmSession = await client.call("session.create", {
            kind: "bot_dm",
            botId: target.botId
          });
          targetSessionId = dmSession.id;
          set((s) => ({
            sessions: [dmSession, ...s.sessions.filter((sess) => sess.id !== dmSession.id)]
          }));
        }
        targetLabel = target.label;
      } else if (target.kind === "user") {
        const dmSession = await client.call("session.create", {
          kind: "user_dm",
          peerUserId: target.userId
        });
        targetSessionId = dmSession.id;
        targetLabel = target.label;
        set((s) => ({
          sessions: [dmSession, ...s.sessions.filter((sess) => sess.id !== dmSession.id)]
        }));
        clearCloudSessionBuckets();
      } else {
        targetSessionId = target.sessionId;
        targetLabel = target.label;
      }

      if (!targetSessionId) {
        throw new Error("未找到目标会话，无法完成转发。");
      }

      const uploaded = await client.uploadFile({
        sessionId: targetSessionId,
        name: fileName,
        contentBase64,
        ...(mimeType ? { mimeType } : {})
      });

      await client.call("session.send", {
        sessionId: targetSessionId,
        content: "",
        attachments: [uploaded]
      });

      if (executionMode === "cloud") {
        syncCurrentBucketMetaToCache(get());
      }
      void get().refreshSessions().catch(() => {});

      if (target.kind === "new_chat") {
        await get().selectSession(targetSessionId, true);
        showToast("已转发至新对话");
      } else {
        showToast(`已转发至 ${targetLabel}`);
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "转发失败";
      showToast(msg || "转发失败");
      return false;
    }
  },

  createCloudGroupSession: async (input) => {
    const { executionMode, client } = get();
    if (executionMode !== "cloud") return null;
    const created = await client.call("session.create", {
      kind: "group",
      ...(input.title?.trim() ? { title: input.title.trim() } : {}),
      participantUserIds: input.participantUserIds,
      participantBotIds: input.participantBotIds
    });
    set((s) => ({
      sessions: [created, ...s.sessions.filter((sess) => sess.id !== created.id)]
    }));
    await get().selectSession(created.id, true);
    return created;
  },

  updateCloudGroupParticipants: async (input) => {
    const { executionMode, client, currentUser, activeSessionId } = get();
    if (executionMode !== "cloud") return null;
    const updated = await client.call("session.updateParticipants", input);
    const selfLeft =
      input.removeParticipant?.type === "user" &&
      Boolean(currentUser?.id) &&
      input.removeParticipant.id === currentUser?.id;
    if (selfLeft) {
      if (activeSessionId === input.sessionId) {
        clearActiveSubscription();
      }
      set((s) => ({
        sessions: s.sessions.filter((sess) => sess.id !== input.sessionId),
        sessionDrafts: removeSessionDraft(s.sessionDrafts, input.sessionId),
        ...(s.activeSessionId === input.sessionId
          ? {
              ...EMPTY_ACTIVE_SESSION_STATE,
              composerDraftEpoch: s.composerDraftEpoch + 1
            }
          : {})
      }));
      syncCurrentBucketMetaToCache(get());
      if (activeSessionId === input.sessionId) {
        const remaining = get().sessions.filter((sess) => !sess.isArchived);
        if (remaining[0]) {
          await get().selectSession(remaining[0].id, true);
        } else {
          await get().createNewSession();
        }
      }
      return updated;
    }
    set((s) => ({
      sessions: s.sessions.map((sess) => (sess.id === updated.id ? updated : sess))
    }));
    syncCurrentBucketMetaToCache(get());
    return updated;
  },

  replyBotAttention: async (attention, replyText) => {
    const { activeSessionId, client } = get();
    const targetSessionId = attention.sessionId || activeSessionId;
    const trimmed = replyText.trim();
    if (!targetSessionId || !trimmed) return false;
    await client.call("session.send", {
      sessionId: targetSessionId,
      content: trimmed,
      attachments: [],
      ...(attention.threadRootId ? { replyToMessageId: attention.threadRootId } : {})
    });
    set((s) => {
      const nextDismissed = { ...s.dismissedAttentionIds };
      delete nextDismissed[attention.id];
      return {
        pendingBotAttentions: s.pendingBotAttentions.filter((a) => a.id !== attention.id),
        dismissedAttentionIds: nextDismissed
      };
    });
    return true;
  },

  dismissBotAttentionCard: (attentionId) => {
    set((s) => ({
      dismissedAttentionIds: {
        ...s.dismissedAttentionIds,
        [attentionId]: true
      }
    }));
  },

  reopenDismissedBotAttentions: () => {
    set({ dismissedAttentionIds: {} });
  },

  openThread: async (rootMessageId) => {
    const { activeSessionId, client } = get();
    if (!activeSessionId || !rootMessageId) return;
    set({
      activeThreadRootId: rootMessageId,
      activeThreadLoading: true
    });
    try {
      const detail = await client.call("session.thread.get", {
        sessionId: activeSessionId,
        rootMessageId
      });
      if (get().activeSessionId !== activeSessionId || get().activeThreadRootId !== rootMessageId) {
        return;
      }
      set({
        activeThreadRootEvent: detail.rootEvent,
        activeThreadEvents: detail.events,
        activeThreadTickets: detail.tickets,
        activeThreadLoading: false
      });
    } catch (err) {
      set({ activeThreadLoading: false });
      get().showToast(err instanceof Error ? err.message : "加载话题失败");
    }
  },

  closeThread: () => {
    set({
      activeThreadRootId: null,
      activeThreadRootEvent: null,
      activeThreadEvents: [],
      activeThreadTickets: [],
      activeThreadLoading: false
    });
  },

  sendThreadReply: async (rootMessageId, content) => {
    const state = get();
    if (resolveActiveSession(state)?.readOnly) return false;
    const { activeSessionId, client } = state;
    const trimmed = content.trim();
    if (!activeSessionId || !rootMessageId || !trimmed) return false;
    await client.call("session.send", {
      sessionId: activeSessionId,
      content: trimmed,
      attachments: [],
      replyToMessageId: rootMessageId
    });
    return true;
  },

  refreshSessionTickets: async () => {
    const { activeSessionId, client, executionMode } = get();
    if (!activeSessionId || executionMode !== "cloud") return;
    try {
      const tickets = await client.call("bot.ticket.list", { sessionId: activeSessionId });
      if (get().activeSessionId === activeSessionId && Array.isArray(tickets)) {
        set({ sessionTickets: tickets });
      }
    } catch {
      // 忽略瞬时刷新失败
    }
  },

  openTicketDetail: async (botId, ticketId) => {
    const { client } = get();
    set({ selectedTicketLoading: true });
    try {
      const detail = await client.call("bot.ticket.get", { botId, ticketId });
      set((s) => {
        const knownCard = s.sessionTickets.find((t) => t.ticketId === detail.ticketId);
        const mergedDetail =
          knownCard && !shouldApplyIncomingTicketCard(knownCard, detail)
            ? { ...detail, ...knownCard }
            : detail;
        return { selectedTicketDetail: mergedDetail, selectedTicketLoading: false };
      });
    } catch (err) {
      set({ selectedTicketLoading: false });
      get().showToast(err instanceof Error ? err.message : "获取任务详情失败");
    }
  },

  closeTicketDetail: () => {
    set({ selectedTicketDetail: null, selectedTicketLoading: false });
  },

  stopBotTicket: async (botId, ticketId, reason) => {
    const { client } = get();
    try {
      const updated = await client.call("bot.ticket.stop", {
        botId,
        ticketId,
        ...(reason ? { reason } : {})
      });
      set((s) => ({
        sessionTickets: mergeTicketCardInList(s.sessionTickets, updated),
        pendingBotAttentions: s.pendingBotAttentions.filter((a) => a.ticketId !== updated.ticketId),
        ...(s.selectedTicketDetail?.ticketId === updated.ticketId &&
        shouldApplyIncomingTicketCard(s.selectedTicketDetail, updated)
          ? { selectedTicketDetail: { ...s.selectedTicketDetail, ...updated } }
          : {})
      }));
      get().showToast("已停止任务");
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : "停止任务失败");
    }
  },

  retryBotTicket: async (botId, ticketId) => {
    const { client } = get();
    try {
      const updated = await client.call("bot.ticket.retry", { botId, ticketId });
      set((s) => ({
        sessionTickets: mergeTicketCardInList(s.sessionTickets, updated),
        ...(s.selectedTicketDetail?.ticketId === updated.ticketId &&
        shouldApplyIncomingTicketCard(s.selectedTicketDetail, updated)
          ? { selectedTicketDetail: { ...s.selectedTicketDetail, ...updated } }
          : {})
      }));
      get().showToast("已重新派发任务");
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : "重试任务失败");
    }
  },

  unsubscribeBotThread: async (botId, thread) => {
    const { client } = get();
    try {
      await client.call("bot.thread.unsubscribe", { botId, thread });
      get().showToast("已取消关注该话题");
      void get().refreshSessionTickets();
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : "取消关注失败");
    }
  },

  handleChatNotificationEvent: (event: ChatNotificationEvent) => {
    const state = get();
    const currentUserId = state.currentUser?.id;
    const isSelfSender = Boolean(
      event.senderKind === "user" && currentUserId && event.senderId === currentUserId
    );
    if (isSelfSender) return;

    const windowFocused = isWorkbenchWindowFocused();
    const isViewingConversation =
      windowFocused &&
      state.executionMode === "cloud" &&
      state.activeSessionId === event.sessionId;

    const existingSession = state.sessions.find((item) => item.id === event.sessionId);
    if (state.executionMode === "cloud") {
      if (existingSession && !isViewingConversation) {
        set((s) => ({
          sessions: s.sessions.map((item) =>
            item.id === event.sessionId
              ? {
                  ...item,
                  isUnread: true,
                  updatedAt: event.timestamp || item.updatedAt
                }
              : item
          )
        }));
      } else if (!existingSession && state.connected) {
        void state.refreshSessions();
      }
    }

    const effectiveMuted = Boolean(existingSession ? existingSession.isMuted : event.isMuted);
    if (
      !shouldDispatchChatNotification({
        notificationsEnabled: state.notificationsEnabled,
        isMuted: effectiveMuted,
        isSelfSender,
        windowFocused,
        isViewingConversation
      })
    ) {
      return;
    }

    const dedupeKey = event.id || `${event.sessionId}:${event.seq}`;
    if (!markChatNotificationDispatched(dedupeKey)) {
      return;
    }

    const resolvedTitle = existingSession?.title || event.sessionTitle;
    void dispatchPlatformNotification(
      state.platformBridge,
      buildChatNotificationPayload({
        kind: event.kind,
        sessionId: event.sessionId,
        sessionKind: event.sessionKind,
        sessionTitle: resolvedTitle,
        senderName: event.senderName,
        seq: event.seq
      })
    );
  },

  applyEventEnvelope: (env: HarnessEventEnvelope) => {
    const state = get();
    if (env.sessionId !== state.activeSessionId) return;
    if (env.seq <= state.lastSeenSeq) return;

    const ev = env.event;
    const prevStatus = state.activeSessionStatus;
    const prevInterruptId = state.pendingInterrupt?.interruptId;
    const activeSessionTitle = resolveActiveSession(state)?.title;

    if (ev.type === "session.rewound") {
      set((s) => {
        const nextActiveEvents =
          s.activeEvents.length > 0
            ? [...s.activeEvents.filter((item) => item.seq <= ev.toSeq), env]
            : [env];
        if (s.activeEvents.length > 0) {
          const built = buildMessagesFromEvents(nextActiveEvents, "idle");
          const aux = reconstructAuxStateFromEvents(nextActiveEvents);
          return {
            lastSeenSeq: env.seq,
            activeEvents: nextActiveEvents,
            checkpoints: built.checkpoints,
            messages: built.messages,
            todos: aux.todos,
            diffs: aux.diffs,
            artifacts: aux.artifacts,
            contextSnapshot: aux.contextSnapshot ?? s.contextSnapshot,
            compactions: built.compactions,
            pendingInterrupt: null,
            interruptSubmitting: false,
            interruptError: null,
            sessionError: null,
            mcpWarnings: built.mcpWarnings,
            activeSessionStatus: "idle",
            activeArtifactId:
              s.activeArtifactId &&
              aux.artifacts.some((a) => a.artifactId === s.activeArtifactId)
                ? s.activeArtifactId
                : (aux.artifacts[aux.artifacts.length - 1]?.artifactId ?? null),
            activeArtifactFile: null,
            activeDiffId:
              s.activeDiffId && aux.diffs.some((d) => d.diffId === s.activeDiffId)
                ? s.activeDiffId
                : null
          };
        }

        const trimmedMessages =
          ev.toSeq === 0
            ? []
            : s.messages.filter((m) => m.seq !== undefined && m.seq <= ev.toSeq);
        return {
          lastSeenSeq: env.seq,
          activeEvents: nextActiveEvents,
          messages: trimmedMessages,
          checkpoints: s.checkpoints.filter((cp) => cp.seq <= ev.toSeq),
          todos: ev.toSeq === 0 ? [] : s.todos,
          diffs: ev.toSeq === 0 ? [] : trimmedMessages.flatMap((m) => m.diffs),
          artifacts: ev.toSeq === 0 ? [] : trimmedMessages.flatMap((m) => m.artifacts),
          compactions: ev.toSeq === 0 ? [] : s.compactions,
          pendingInterrupt: null,
          interruptSubmitting: false,
          interruptError: null,
          sessionError: null,
          mcpWarnings: [],
          activeSessionStatus: "idle"
        };
      });
      if (ev.restoredFiles.length > 0) {
        scheduleWorkspaceTreeRefresh(get);
      }
      return;
    }

    if (ev.type === "sidechat.delta") {
      set((s) => {
        const nextEvents = [...s.activeEvents, env];
        if (!s.sideChatMessages.some((m) => m.id === ev.sideChatId)) {
          return { lastSeenSeq: env.seq, activeEvents: nextEvents };
        }
        return {
          lastSeenSeq: env.seq,
          activeEvents: nextEvents,
          sideChatMessages: s.sideChatMessages.map((m) =>
            m.id === ev.sideChatId ? { ...m, text: m.text + ev.delta } : m
          )
        };
      });
      return;
    }

    if (ev.type === "todo.updated") {
      set((s) => ({
        lastSeenSeq: env.seq,
        activeEvents: [...s.activeEvents, env],
        todos: ev.items
      }));
      return;
    }

    if (ev.type === "context.snapshot") {
      set((s) => ({
        lastSeenSeq: env.seq,
        activeEvents: [...s.activeEvents, env],
        contextSnapshot: ev.snapshot
      }));
      return;
    }

    if (ev.type === "context.compacted") {
      const record: UiCompactionRecord = {
        id: `${env.sessionId}:${env.seq}`,
        trigger: ev.trigger,
        beforeTokens: ev.beforeTokens,
        afterTokens: ev.afterTokens,
        summarizedCount: ev.summarizedCount,
        focus: ev.focus,
        timestamp: env.timestamp
      };
      set((s) => ({
        lastSeenSeq: env.seq,
        activeEvents: [...s.activeEvents, env],
        compactions: s.compactions.some((item) => item.id === record.id)
          ? s.compactions
          : [...s.compactions, record]
      }));
      if (ev.trigger === "auto") {
        get().showToast(
          `上下文已自动压缩：${formatCompactTokens(ev.beforeTokens)} → ${formatCompactTokens(ev.afterTokens)} Token`
        );
      }
      return;
    }

    if (ev.type === "artifact.emitted") {
      set((s) => {
        const isImActiveSession = isBotOrGroupSession(resolveActiveSession(s));
        const key = resolveArtifactDeliverableKey(ev.artifact);
        if (!isFinalArtifact(ev.artifact)) {
          const messages = removeArtifactDeliverableFromMessageList(s.messages, key);
          const nextArtifacts = s.artifacts.filter(
            (art) => resolveArtifactDeliverableKey(art) !== key
          );
          const activeWasRemoved =
            Boolean(s.activeArtifactId) &&
            !nextArtifacts.some((art) => art.artifactId === s.activeArtifactId);
          return {
            lastSeenSeq: env.seq,
            activeEvents: [...s.activeEvents, env],
            messages,
            artifacts: nextArtifacts,
            ...(activeWasRemoved
              ? {
                  activeArtifactId:
                    nextArtifacts[nextArtifacts.length - 1]?.artifactId ?? null
                }
              : {})
          };
        }

        const messages = [...s.messages];
        const targetIdx = findTargetAssistantMessageIndex(messages, {
          ticketId: ev.ticketId
        });
        if (targetIdx >= 0) {
          const target = messages[targetIdx]!;
          messages[targetIdx] = {
            ...target,
            artifacts: collapseLatestFinalArtifacts([...target.artifacts, ev.artifact])
          };
        } else if (ev.ticketId) {
          messages.push({
            id: `ast_implicit_${env.timestamp}_${env.seq}`,
            role: "assistant",
            text: "",
            toolCalls: [],
            diffs: [],
            artifacts: [ev.artifact],
            segments: [],
            createdAt: env.timestamp,
            isStreaming: true,
            seq: env.seq,
            turnUserMessageId: findLatestUserIdInMessages(messages),
            ticketId: ev.ticketId,
            ...(env.runId ? { runId: env.runId } : {})
          });
        }
        const nextArtifacts = filterFinalArtifacts([
          ...s.artifacts.filter((art) => art.artifactId !== ev.artifact.artifactId),
          ev.artifact
        ]);
        return {
          lastSeenSeq: env.seq,
          activeEvents: [...s.activeEvents, env],
          messages,
          artifacts: nextArtifacts,
          ...(isImActiveSession
            ? {}
            : {
                activeArtifactId: ev.artifact.artifactId,
                activeArtifactFile: null,
                openPanels: stripRightSplitPanels(s.openPanels)
              })
        };
      });
      return;
    }

    if (ev.type === "bot.file.produced" || ev.type === "file.produced") {
      const normPath = normalizeLibraryFilePath(ev.file.path);
      if (normPath && !isExcludedLibraryFilePath(normPath)) {
        const nextFile: SessionLibraryFileRecord = {
          ...ev.file,
          path: normPath,
          source: ev.file.source ?? "bot_produced"
        };
        const fileKey = resolveFileDeliverableKey(nextFile);
        set((s) => {
          const baseFiles =
            s.sessionLibrarySessionId === env.sessionId ? s.sessionLibraryFiles : [];
          if (!isFinalProducedFile(nextFile)) {
            const nextMsgs = removeFileDeliverableFromMessageList(s.messages, fileKey);
            const nextLibraryFiles = baseFiles.filter(
              (item) => resolveFileDeliverableKey(item) !== fileKey
            );
            return {
              lastSeenSeq: env.seq,
              activeEvents: [...s.activeEvents, env],
              ...(nextMsgs !== s.messages ? { messages: nextMsgs } : {}),
              ...(s.sessionLibrarySessionId === env.sessionId &&
              nextLibraryFiles.length !== baseFiles.length
                ? { sessionLibraryFiles: nextLibraryFiles }
                : {})
            };
          }
          const ticketId =
            ev.type === "bot.file.produced" ? (ev.ticketId ?? ev.file.ticketId) : undefined;
          const messageId = ev.type === "file.produced" ? ev.messageId : undefined;
          const nextMsgs = [...s.messages];
          const targetIdx = findTargetAssistantMessageIndex(nextMsgs, {
            ticketId,
            messageId
          });
          if (targetIdx >= 0) {
            const targetMsg = nextMsgs[targetIdx]!;
            const prevProduced = targetMsg.producedFiles ?? [];
            nextMsgs[targetIdx] = {
              ...targetMsg,
              producedFiles: collapseLatestFinalFiles([...prevProduced, nextFile])
            };
          } else {
            nextMsgs.push({
              id: `ast_implicit_${env.timestamp}_${env.seq}`,
              role: "assistant",
              text: "",
              toolCalls: [],
              diffs: [],
              artifacts: [],
              producedFiles: [nextFile],
              segments: [],
              createdAt: env.timestamp,
              isStreaming: true,
              seq: env.seq,
              turnUserMessageId: findLatestUserIdInMessages(nextMsgs),
              ...(ticketId ? { ticketId } : {}),
              ...(env.runId ? { runId: env.runId } : {})
            });
          }
          const nextLibraryFiles =
            ev.type === "bot.file.produced" || s.sessionLibrarySessionId === env.sessionId
              ? collapseLatestFinalFiles([...baseFiles, nextFile])
              : s.sessionLibraryFiles;
          return {
            lastSeenSeq: env.seq,
            activeEvents: [...s.activeEvents, env],
            messages: nextMsgs,
            ...(ev.type === "bot.file.produced" || s.sessionLibrarySessionId === env.sessionId
              ? {
                  sessionLibraryFiles: nextLibraryFiles,
                  sessionLibrarySessionId: env.sessionId
                }
              : {})
          };
        });
      } else {
        set((s) => ({
          lastSeenSeq: env.seq,
          activeEvents: [...s.activeEvents, env]
        }));
      }
      return;
    }

    if (ev.type === "trace.run.updated") {
      set((s) => {
        const nextRuns = [
          ev.run,
          ...s.traceRuns.filter((r) => r.runId !== ev.run.runId)
        ].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
        return {
          lastSeenSeq: env.seq,
          activeEvents: [...s.activeEvents, env],
          traceRuns: nextRuns,
          selectedTraceRunId: s.selectedTraceRunId ?? ev.run.runId
        };
      });
      return;
    }

    if (ev.type === "trace.span.updated") {
      set((s) => {
        const prevSpans = s.traceSpansByRunId[ev.span.runId] ?? [];
        const nextSpans = [
          ...prevSpans.filter((item) => item.spanId !== ev.span.spanId),
          ev.span
        ].sort((a, b) => a.seq - b.seq);
        return {
          lastSeenSeq: env.seq,
          activeEvents: [...s.activeEvents, env],
          traceSpansByRunId: {
            ...s.traceSpansByRunId,
            [ev.span.runId]: nextSpans
          }
        };
      });
      return;
    }

    if (ev.type === "diff.recorded") {
      set((s) => {
        const nextMsgs = [...s.messages];
        const last = nextMsgs[nextMsgs.length - 1];
        if (last && last.role === "assistant") {
          nextMsgs[nextMsgs.length - 1] = {
            ...last,
            diffs: [...last.diffs, ev.diff]
          };
        }
        return {
          lastSeenSeq: env.seq,
          activeEvents: [...s.activeEvents, env],
          diffs: [...s.diffs, ev.diff],
          messages: nextMsgs
        };
      });
      scheduleWorkspaceTreeRefresh(get);
      return;
    }

    set((s) => {
      let nextMsgs = [...s.messages];
      let nextCheckpoints = [...s.checkpoints];
      let nextStatus = s.activeSessionStatus;
      let nextInterrupt = s.pendingInterrupt;
      let nextInterruptSubmitting = s.interruptSubmitting;
      let nextInterruptError = s.interruptError;
      let nextTakeoverVncBaseUrl = s.takeoverVncBaseUrl;
      let nextTakeoverVncConnecting = s.takeoverVncConnecting;
      let nextTakeoverVncDisconnected = s.takeoverVncDisconnected;
      let nextTakeoverVncError = s.takeoverVncError;
      let nextDesktopVncUrl = s.desktopVncUrl;
      let nextSessionError = s.sessionError;
      let nextMcpWarnings = s.mcpWarnings;
      let nextSettings = s.settings;
      let nextSessionUsage = s.sessionUsage;
      let nextOpenPanels = s.openPanels;
      let nextActiveArtifactId = s.activeArtifactId;
      let nextTakeoverSurface = s.takeoverSurface;
      let nextAutoOpened = s.browserAutoOpenedForTakeover;
      let nextSessionControl = s.activeSessionControl;
      let nextTakenOverBy = s.sessionControlTakenOverBy;
      let nextSaSlice: SuperagentEventSlice = {
        tickets: s.sessionTickets,
        pendingAttentions: s.pendingBotAttentions,
        routerStates: s.botRouterStates
      };
      let nextActiveThreadEvents = s.activeThreadEvents;
      let nextActiveThreadTickets = s.activeThreadTickets;
      let nextSelectedTicketDetail = s.selectedTicketDetail;
      let nextPreviewUpdate: string | undefined;
      let nextPermissionModeUpdate: PermissionMode | undefined;
      let nextSessionLibraryFiles = s.sessionLibraryFiles;
      let nextSessionLibrarySessionId = s.sessionLibrarySessionId;
      const activeSessSnapshot = resolveActiveSession(s);
      const isImActiveSession = isBotOrGroupSession(activeSessSnapshot);

      const ensureAst = (msgId: string, ticketId?: string): number => {
        const idx = nextMsgs.findIndex((m) => m.id === msgId);
        if (idx >= 0) {
          if (env.runId && !nextMsgs[idx]!.runId) {
            nextMsgs[idx] = { ...nextMsgs[idx]!, runId: env.runId };
          }
          return idx;
        }
        if (ticketId) {
          for (let i = nextMsgs.length - 1; i >= 0; i -= 1) {
            const candidate = nextMsgs[i]!;
            if (
              candidate.role === "assistant" &&
              candidate.ticketId === ticketId &&
              canAdoptAssistantPlaceholder(candidate)
            ) {
              nextMsgs[i] = {
                ...candidate,
                id: msgId,
                optimistic: false,
                seq: candidate.seq ?? env.seq,
                ...(env.runId ? { runId: candidate.runId ?? env.runId } : {})
              };
              return i;
            }
          }
        }
        const lastIdx = nextMsgs.length - 1;
        if (lastIdx >= 0 && canAdoptAssistantPlaceholder(nextMsgs[lastIdx])) {
          nextMsgs[lastIdx] = {
            ...nextMsgs[lastIdx]!,
            id: msgId,
            optimistic: false,
            seq: nextMsgs[lastIdx]!.seq ?? env.seq,
            ...(env.runId ? { runId: nextMsgs[lastIdx]!.runId ?? env.runId } : {})
          };
          return lastIdx;
        }
        nextMsgs.push({
          id: msgId,
          role: "assistant",
          text: "",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          segments: [],
          createdAt: env.timestamp,
          isStreaming: true,
          seq: env.seq,
          turnUserMessageId: findLatestUserIdInMessages(nextMsgs),
          ...(ticketId ? { ticketId } : {}),
          ...(env.runId ? { runId: env.runId } : {})
        });
        return nextMsgs.length - 1;
      };

      const ensureTrailingAst = (preferredId?: string): number => {
        if (preferredId) {
          return ensureAst(preferredId);
        }
        const lastIdx = nextMsgs.length - 1;
        if (lastIdx >= 0 && nextMsgs[lastIdx]!.role === "assistant") {
          return lastIdx;
        }
        return ensureAst(`ast_${env.runId}`);
      };

      switch (ev.type) {
        case "session.status":
          nextStatus = ev.status;
          if (ev.status === "awaiting_takeover") {
            if (!isImActiveSession && s.activeSessionStatus !== "awaiting_takeover") {
              const wasBrowserVisible =
                nextActiveArtifactId === null && nextOpenPanels.includes("browser");
              nextAutoOpened = nextAutoOpened || !wasBrowserVisible;
              nextActiveArtifactId = null;
              nextOpenPanels = [...stripRightSplitPanels(nextOpenPanels), "browser"];
            }
          } else if (ev.status === "idle") {
            nextInterrupt = null;
            nextInterruptSubmitting = false;
            nextInterruptError = null;
            nextTakeoverVncBaseUrl = null;
            nextTakeoverVncConnecting = false;
            nextTakeoverVncDisconnected = false;
            nextTakeoverVncError = null;
            if (isControlCenterVncUrl(nextDesktopVncUrl)) {
              nextDesktopVncUrl = null;
            }
            nextSessionError = null;
            nextMsgs = settleMessagesOnTerminate(nextMsgs, false, env.timestamp);
            if (nextAutoOpened) {
              nextOpenPanels = nextOpenPanels.filter((p) => p !== "browser");
              nextAutoOpened = false;
            }
          } else if (ev.status === "running") {
            nextInterrupt = null;
            nextInterruptSubmitting = false;
            nextInterruptError = null;
            nextTakeoverVncBaseUrl = null;
            nextTakeoverVncConnecting = false;
            nextTakeoverVncDisconnected = false;
            nextTakeoverVncError = null;
            if (isControlCenterVncUrl(nextDesktopVncUrl)) {
              nextDesktopVncUrl = null;
            }
            nextSessionError = null;
            if (nextAutoOpened) {
              nextOpenPanels = nextOpenPanels.filter((p) => p !== "browser");
              nextAutoOpened = false;
            }
          } else if (ev.status === "paused") {
            nextInterrupt = null;
            nextInterruptSubmitting = false;
            nextInterruptError = null;
            nextTakeoverVncBaseUrl = null;
            nextTakeoverVncConnecting = false;
            nextTakeoverVncDisconnected = false;
            nextTakeoverVncError = null;
            if (isControlCenterVncUrl(nextDesktopVncUrl)) {
              nextDesktopVncUrl = null;
            }
            nextMsgs = settleMessagesOnTerminate(nextMsgs, false, env.timestamp);
            if (nextAutoOpened) {
              nextOpenPanels = nextOpenPanels.filter((p) => p !== "browser");
              nextAutoOpened = false;
            }
          } else if (ev.status === "error") {
            nextInterrupt = null;
            nextInterruptSubmitting = false;
            nextInterruptError = null;
            nextTakeoverVncBaseUrl = null;
            nextTakeoverVncConnecting = false;
            nextTakeoverVncDisconnected = false;
            nextTakeoverVncError = null;
            if (isControlCenterVncUrl(nextDesktopVncUrl)) {
              nextDesktopVncUrl = null;
            }
            nextMsgs = settleMessagesOnTerminate(nextMsgs, true, env.timestamp);
            nextSessionError = resolveSessionStatusError(nextSessionError, ev.reason, env.timestamp);
            if (nextAutoOpened) {
              nextOpenPanels = nextOpenPanels.filter((p) => p !== "browser");
              nextAutoOpened = false;
            }
          }
          break;
        case "message.user": {
          nextSessionError = null;
          nextMcpWarnings = [];
          if (inFlightOptimisticTurn?.targetSessionId === env.sessionId) {
            inFlightOptimisticTurn = null;
          }
          const existingIdx = nextMsgs.findIndex((m) => m.id === ev.messageId);
          if (existingIdx >= 0) {
            break;
          }
          const isSelfSender =
            !ev.sender || !s.currentUser || ev.sender.id === s.currentUser.id;
          const optIdx = isSelfSender
            ? nextMsgs.findIndex((m) => m.role === "user" && m.optimistic)
            : -1;
          if (optIdx >= 0) {
            const prevOptId = nextMsgs[optIdx]!.id;
            nextMsgs[optIdx] = {
              ...nextMsgs[optIdx]!,
              id: ev.messageId,
              text: ev.content,
              ...(ev.sender ? { sender: ev.sender } : {}),
              ...(ev.threadRootId ? { threadRootId: ev.threadRootId } : {}),
              ...(ev.replyToMessageId ? { replyToMessageId: ev.replyToMessageId } : {}),
              ...(ev.replyMode ? { replyMode: ev.replyMode } : {}),
              ...(ev.replyPreview ? { replyPreview: ev.replyPreview } : {}),
              attachments: ev.attachments ?? nextMsgs[optIdx]!.attachments,
              createdAt: env.timestamp,
              seq: env.seq,
              turnUserMessageId: ev.messageId,
              optimistic: false
            };
            for (let j = optIdx + 1; j < nextMsgs.length; j += 1) {
              if (nextMsgs[j]!.turnUserMessageId === prevOptId) {
                nextMsgs[j] = {
                  ...nextMsgs[j]!,
                  turnUserMessageId: ev.messageId
                };
              }
            }
          } else {
            nextMsgs.push({
              id: ev.messageId,
              role: "user",
              text: ev.content,
              ...(ev.sender ? { sender: ev.sender } : {}),
              ...(ev.threadRootId ? { threadRootId: ev.threadRootId } : {}),
              ...(ev.replyToMessageId ? { replyToMessageId: ev.replyToMessageId } : {}),
              ...(ev.replyMode ? { replyMode: ev.replyMode } : {}),
              ...(ev.replyPreview ? { replyPreview: ev.replyPreview } : {}),
              attachments: ev.attachments,
              toolCalls: [],
              diffs: [],
              artifacts: [],
              createdAt: env.timestamp,
              seq: env.seq,
              turnUserMessageId: ev.messageId
            });
          }
          if (ev.content.trim()) {
            const oneLine = ev.content.replace(/\s+/g, " ").trim().slice(0, 72);
            nextPreviewUpdate = oneLine;
          } else if ((ev.attachments?.length ?? 0) > 0) {
            nextPreviewUpdate = "[附件]";
          }
          if (isImActiveSession && (ev.attachments?.length ?? 0) > 0) {
            const baseFiles =
              nextSessionLibrarySessionId === env.sessionId ? nextSessionLibraryFiles : [];
            const uploadedFiles: SessionLibraryFileRecord[] = [];
            for (const att of ev.attachments ?? []) {
              const normPath = normalizeLibraryFilePath(att.path);
              if (!normPath || isExcludedLibraryFilePath(normPath)) continue;
              uploadedFiles.push({
                fileId: att.id,
                path: normPath,
                name: att.name,
                category: classifyLibraryCategoryFromPath(att.name, att.mimeType),
                ...(att.mimeType ? { mimeType: att.mimeType } : {}),
                ...(att.sizeBytes !== undefined ? { sizeBytes: att.sizeBytes } : {}),
                deliveryRole: "final",
                source: "user_upload",
                createdAt: env.timestamp
              });
            }
            nextSessionLibraryFiles = collapseLatestFinalFiles([...baseFiles, ...uploadedFiles]);
            nextSessionLibrarySessionId = env.sessionId;
          }
          break;
        }
        case "reasoning.delta": {
          const i = ensureAst(ev.messageId);
          const cur = nextMsgs[i]!;
          nextMsgs[i] = {
            ...cur,
            reasoning: (cur.reasoning ?? "") + ev.delta,
            segments: appendReasoningToSegments(
              cur.segments,
              ev.delta,
              env.timestamp,
              ev.segmentIndex
            )
          };
          break;
        }
        case "token.delta": {
          const i = ensureAst(ev.messageId);
          const cur = nextMsgs[i]!;
          nextMsgs[i] = {
            ...cur,
            text: cur.text + ev.delta,
            segments: appendTextToSegments(cur.segments, ev.delta, env.timestamp, ev.segmentIndex)
          };
          break;
        }
        case "message.completed": {
          const i = ensureAst(ev.messageId, ev.ticketId);
          const cur = nextMsgs[i]!;
          const mergedUsage = ev.usage
            ? mergeMessageUsage(cur.usage, ev.usage)
            : cur.usage;
          const nextReasoning = ev.reasoning ?? cur.reasoning;
          nextMsgs[i] = {
            ...cur,
            text: ev.content,
            ...(ev.sender ? { sender: ev.sender } : {}),
            ...(ev.attachments ? { attachments: ev.attachments } : {}),
            ...(ev.threadRootId ? { threadRootId: ev.threadRootId } : {}),
            ...(ev.replyToMessageId ? { replyToMessageId: ev.replyToMessageId } : {}),
            ...(ev.ticketId ? { ticketId: ev.ticketId } : {}),
            reasoning: nextReasoning,
            segments: finalizeSegmentsOnComplete(
              cur.segments,
              ev.content,
              nextReasoning,
              cur.createdAt,
              env.timestamp
            ),
            ...(mergedUsage ? { usage: mergedUsage } : {}),
            isStreaming: false,
            optimistic: false
          };
          nextMsgs = settlePreviousTurnAssistantMessages(
            nextMsgs,
            nextMsgs[i]!.id,
            env.timestamp,
            {
              runId: env.runId,
              isImSession: isImActiveSession
            }
          );
          if (ev.content.trim()) {
            const oneLine = ev.content.replace(/\s+/g, " ").trim().slice(0, 72);
            nextPreviewUpdate = ev.sender?.name ? `${ev.sender.name}：${oneLine}` : oneLine;
          }
          nextSaSlice = reduceSuperagentEvent(nextSaSlice, env);
          if (ev.usage) {
            nextSessionUsage = mergeUsageIntoSessionSummary(nextSessionUsage, ev.usage, 1);
          }
          break;
        }
        case "usage.recorded": {
          const targetId = ev.messageId ?? `ast_${env.runId}`;
          const targetIdx = nextMsgs.findIndex((m) => m.id === targetId);
          if (targetIdx >= 0) {
            nextMsgs[targetIdx] = {
              ...nextMsgs[targetIdx]!,
              usage: mergeMessageUsage(nextMsgs[targetIdx]!.usage, ev.usage)
            };
          } else {
            for (let i = nextMsgs.length - 1; i >= 0; i--) {
              if (nextMsgs[i]!.role === "assistant") {
                nextMsgs[i] = {
                  ...nextMsgs[i]!,
                  usage: mergeMessageUsage(nextMsgs[i]!.usage, ev.usage)
                };
                break;
              }
            }
          }
          nextSessionUsage = mergeUsageIntoSessionSummary(nextSessionUsage, ev.usage, 1);
          break;
        }
        case "checkpoint.recorded": {
          const cp: TurnCheckpoint = {
            checkpointId: ev.checkpointId,
            parentCheckpointId: ev.parentCheckpointId,
            userMessageId: ev.userMessageId,
            assistantMessageId: ev.assistantMessageId,
            seq: env.seq,
            messageCount: ev.messageCount,
            timestamp: env.timestamp
          };
          if (!nextCheckpoints.some((item) => item.checkpointId === cp.checkpointId && item.seq === cp.seq)) {
            nextCheckpoints.push(cp);
          }
          nextMsgs = attachCheckpointToMessages(nextMsgs, cp);
          break;
        }
        case "tool.started": {
          const turnMatch = findToolCallInCurrentTurn(nextMsgs, ev.toolCallId);
          if (turnMatch) {
            const existing = nextMsgs[turnMatch.msgIdx]!;
            const nextToolCalls = [...existing.toolCalls];
            nextToolCalls[turnMatch.tcIdx] = {
              ...nextToolCalls[turnMatch.tcIdx]!,
              args: { ...nextToolCalls[turnMatch.tcIdx]!.args, ...ev.args }
            };
            nextMsgs[turnMatch.msgIdx] = {
              ...existing,
              toolCalls: nextToolCalls,
              segments: appendToolToSegments(
                existing.segments,
                ev.toolCallId,
                env.timestamp,
                ev.segmentIndex
              )
            };
            break;
          }
          const i = ensureTrailingAst(ev.messageId);
          const existing = nextMsgs[i]!;
          nextMsgs[i] = {
            ...existing,
            toolCalls: [
              ...existing.toolCalls,
              {
                toolCallId: ev.toolCallId,
                toolName: ev.toolName,
                args: ev.args,
                category: ev.category,
                status: "running",
                ...(ev.parentToolCallId ? { parentToolCallId: ev.parentToolCallId } : {})
              }
            ],
            segments: appendToolToSegments(
              existing.segments,
              ev.toolCallId,
              env.timestamp,
              ev.segmentIndex
            )
          };
          break;
        }
        case "tool.updated": {
          let matched = false;
          for (let i = nextMsgs.length - 1; i >= 0; i--) {
            const m = nextMsgs[i]!;
            const tcIdx = m.toolCalls.findIndex((t) => t.toolCallId === ev.toolCallId);
            if (tcIdx >= 0) {
              const updatedCalls = [...m.toolCalls];
              const prevTc = updatedCalls[tcIdx]!;
              updatedCalls[tcIdx] = {
                ...prevTc,
                ...(ev.toolName ? { toolName: ev.toolName } : {}),
                args: { ...prevTc.args, ...ev.args }
              };
              nextMsgs[i] = { ...m, toolCalls: updatedCalls };
              matched = true;
              break;
            }
          }
          if (!matched) {
            const i = ensureTrailingAst(ev.messageId);
            const existing = nextMsgs[i]!;
            nextMsgs[i] = {
              ...existing,
              toolCalls: [
                ...existing.toolCalls,
                {
                  toolCallId: ev.toolCallId,
                  toolName: ev.toolName ?? "tool",
                  args: ev.args,
                  category: "system",
                  status: "running",
                  ...(ev.parentToolCallId ? { parentToolCallId: ev.parentToolCallId } : {})
                }
              ],
              segments: appendToolToSegments(
                existing.segments,
                ev.toolCallId,
                env.timestamp,
                ev.segmentIndex
              )
            };
          }
          break;
        }
        case "tool.completed": {
          const completed = completeMatchingToolCallsInMessages(nextMsgs, ev);
          nextMsgs = completed.messages;
          if (!completed.matched) {
            const i = ensureTrailingAst(ev.messageId);
            const existing = nextMsgs[i]!;
            nextMsgs[i] = {
              ...existing,
              toolCalls: [
                ...existing.toolCalls,
                {
                  toolCallId: ev.toolCallId,
                  toolName: ev.toolName,
                  args: ev.args ?? {},
                  category: "system",
                  result: ev.result,
                  durationMs: ev.durationMs,
                  isError: ev.isError,
                  status: "complete",
                  ...(ev.parentToolCallId ? { parentToolCallId: ev.parentToolCallId } : {})
                }
              ],
              segments: appendToolToSegments(existing.segments, ev.toolCallId, env.timestamp)
            };
          }
          break;
        }
        case "clarification.requested":
          if (ev.interruptId !== s.pendingInterrupt?.interruptId) {
            nextInterruptSubmitting = false;
            nextInterruptError = null;
          }
          nextInterrupt = {
            kind: "clarification",
            interruptId: ev.interruptId,
            title: ev.title,
            description: ev.description,
            questions: ev.questions
          };
          break;
        case "session.permission_mode_changed":
          nextPermissionModeUpdate = ev.permissionMode;
          break;
        case "approval.requested":
          if (ev.interruptId !== s.pendingInterrupt?.interruptId) {
            nextInterruptSubmitting = false;
            nextInterruptError = null;
          }
          nextInterrupt = {
            kind: "approval",
            interruptId: ev.interruptId,
            toolName: ev.toolName,
            args: ev.args,
            description: ev.description,
            approvalKind: ev.kind ?? "tool",
            ...(ev.riskReason ? { riskReason: ev.riskReason } : {}),
            ...(ev.riskSource ? { riskSource: ev.riskSource } : {}),
            ...(ev.planTitle ? { planTitle: ev.planTitle } : {}),
            ...(ev.planFilePath ? { planFilePath: ev.planFilePath } : {}),
            ...(ev.planContent ? { planContent: ev.planContent } : {}),
            ...(ev.canAllowForSession !== undefined
              ? { canAllowForSession: ev.canAllowForSession }
              : {}),
            ...(ev.suggestSwitchMode ? { suggestSwitchMode: ev.suggestSwitchMode } : {}),
            ...(ev.availableTargetModes ? { availableTargetModes: ev.availableTargetModes } : {})
          };
          break;
        case "takeover.requested":
          if (ev.interruptId !== s.pendingInterrupt?.interruptId) {
            nextInterruptSubmitting = false;
            nextInterruptError = null;
            nextTakeoverVncBaseUrl = isControlCenterVncUrl(ev.vncUrl)
              ? stripVncTicketParam(ev.vncUrl)
              : null;
            nextTakeoverVncConnecting = false;
            nextTakeoverVncDisconnected = false;
            nextTakeoverVncError = null;
            if (!isImActiveSession) {
              const wasBrowserVisible =
                nextActiveArtifactId === null && nextOpenPanels.includes("browser");
              nextAutoOpened = nextAutoOpened || !wasBrowserVisible;
              nextActiveArtifactId = null;
              nextOpenPanels = [...stripRightSplitPanels(nextOpenPanels), "browser"];
              nextTakeoverSurface = ev.target === "desktop" ? "desktop" : "browser";
            }
          }
          nextInterrupt = {
            kind: "takeover",
            interruptId: ev.interruptId,
            reason: ev.reason,
            target: ev.target,
            url: ev.url,
            vncUrl: ev.vncUrl,
            message: ev.message,
            screenshotBase64: ev.screenshotBase64
          };
          break;
        case "takeover.resolved":
          nextInterrupt = null;
          nextInterruptSubmitting = false;
          nextInterruptError = null;
          nextTakeoverVncBaseUrl = null;
          nextTakeoverVncConnecting = false;
          nextTakeoverVncDisconnected = false;
          nextTakeoverVncError = null;
          if (isControlCenterVncUrl(nextDesktopVncUrl)) {
            nextDesktopVncUrl = null;
          }
          if (nextAutoOpened) {
            nextOpenPanels = nextOpenPanels.filter((p) => p !== "browser");
            nextAutoOpened = false;
          }
          break;
        case "control.transferred": {
          const currentControlEpoch = s.activeSessionControl?.controlEpoch ?? 0;
          if (ev.controlEpoch < currentControlEpoch) {
            break;
          }
          const transferredControl: SessionControlState = {
            controllerClientId: ev.controllerClientId,
            ...(ev.controllerDeviceLabel ? { controllerDeviceLabel: ev.controllerDeviceLabel } : {}),
            controlledAt: env.timestamp,
            controlEpoch: ev.controlEpoch,
            allowRemoteControl: ev.allowRemoteControl ?? true
          };
          nextSessionControl = transferredControl;
          if (ev.controllerClientId === s.clientId) {
            nextTakenOverBy = null;
          } else if (
            !env.replay &&
            ev.reason !== "session_started" &&
            (ev.previousControllerClientId === s.clientId ||
              s.activeSessionControl?.controllerClientId === s.clientId)
          ) {
            nextTakenOverBy = {
              clientId: ev.controllerClientId,
              ...(ev.controllerDeviceLabel ? { deviceLabel: ev.controllerDeviceLabel } : {}),
              takenOverAt: env.timestamp
            };
          }
          break;
        }
        case "mcp.warning": {
          nextMcpWarnings = ev.failures.map((f) => ({
            ...f,
            timestamp: env.timestamp
          }));
          if (s.settings) {
            const failureMap = new Map(ev.failures.map((f) => [f.serverId, f]));
            nextSettings = {
              ...s.settings,
              mcpServers: s.settings.mcpServers.map((srv) => {
                const failure = failureMap.get(srv.id);
                if (!failure) return srv;
                return {
                  ...srv,
                  toolCount: 0,
                  lastTestedAt: env.timestamp,
                  lastTestStatus: "error" as const,
                  lastTestError: failure.error
                };
              })
            };
          }
          break;
        }
        case "bot.ticket.updated":
          nextSaSlice = reduceSuperagentEvent(nextSaSlice, env);
          if (
            s.activeThreadRootId &&
            ev.ticket.threadRootId === s.activeThreadRootId
          ) {
            nextActiveThreadTickets = mergeTicketCardInList(nextActiveThreadTickets, ev.ticket);
          }
          if (
            nextSelectedTicketDetail?.ticketId === ev.ticket.ticketId &&
            shouldApplyIncomingTicketCard(nextSelectedTicketDetail, ev.ticket)
          ) {
            nextSelectedTicketDetail = { ...nextSelectedTicketDetail, ...ev.ticket };
          }
          break;
        case "bot.attention.requested":
        case "bot.attention.resolved":
        case "bot.router.state":
          nextSaSlice = reduceSuperagentEvent(nextSaSlice, env);
          break;
        case "bot.notice":
          nextMsgs.push({
            id: `ntc_${ev.noticeId}_${env.seq}`,
            role: "assistant",
            text: ev.content,
            isNotice: true,
            ...(ev.botName
              ? { sender: { kind: "bot", id: ev.botId || "bot", name: ev.botName } }
              : {}),
            toolCalls: [],
            diffs: [],
            artifacts: [],
            segments: [{ id: `ntc_seg_${env.seq}`, kind: "text", text: ev.content }],
            createdAt: env.timestamp,
            isStreaming: false,
            seq: env.seq
          });
          nextSaSlice = reduceSuperagentEvent(nextSaSlice, env);
          break;
        case "error":
          nextMsgs = settleMessagesOnTerminate(nextMsgs, true);
          nextSessionError = {
            code: ev.code || "ENGINE_EXECUTION_ERROR",
            message: ev.message,
            recoverable: ev.recoverable ?? true,
            timestamp: env.timestamp
          };
          break;
      }

      // 同步追加打开中的话题面板增量事件
      if (s.activeThreadRootId) {
        const matchesThread =
          (ev.type === "message.user" &&
            (ev.threadRootId === s.activeThreadRootId || ev.messageId === s.activeThreadRootId)) ||
          (ev.type === "message.completed" &&
            (ev.threadRootId === s.activeThreadRootId || ev.messageId === s.activeThreadRootId)) ||
          (ev.type === "bot.attention.requested" &&
            ev.attention.threadRootId === s.activeThreadRootId);
        if (matchesThread && !nextActiveThreadEvents.some((item) => item.seq === env.seq)) {
          nextActiveThreadEvents = [...nextActiveThreadEvents, env];
        }
      }

      let nextDismissedAttentionIds = s.dismissedAttentionIds;
      if (ev.type === "bot.ticket.updated") {
        const prevTicket = s.sessionTickets.find((t) => t.ticketId === ev.ticket.ticketId);
        if (prevTicket && (prevTicket.state !== ev.ticket.state || ev.ticket.ended)) {
          const prefix = `ticket:${ev.ticket.ticketId}:`;
          if (Object.keys(s.dismissedAttentionIds).some((k) => k.startsWith(prefix))) {
            nextDismissedAttentionIds = { ...s.dismissedAttentionIds };
            for (const k of Object.keys(nextDismissedAttentionIds)) {
              if (k.startsWith(prefix)) delete nextDismissedAttentionIds[k];
            }
          }
        }
      }

      return {
        lastSeenSeq: env.seq,
        activeEvents: [...s.activeEvents, env],
        checkpoints: nextCheckpoints,
        messages: nextMsgs,
        activeSessionStatus: nextStatus,
        ...(s.activeEphemeralSession?.id === env.sessionId &&
        s.activeEphemeralSession.status !== nextStatus
          ? {
              activeEphemeralSession: {
                ...s.activeEphemeralSession,
                status: nextStatus
              }
            }
          : {}),
        pendingInterrupt: nextInterrupt,
        interruptSubmitting: nextInterruptSubmitting,
        interruptError: nextInterruptError,
        takeoverVncBaseUrl: nextTakeoverVncBaseUrl,
        takeoverVncConnecting: nextTakeoverVncConnecting,
        takeoverVncDisconnected: nextTakeoverVncDisconnected,
        takeoverVncError: nextTakeoverVncError,
        desktopVncUrl: nextDesktopVncUrl,
        sessionError: nextSessionError,
        mcpWarnings: nextMcpWarnings,
        ...(nextSettings !== s.settings ? { settings: nextSettings } : {}),
        sessionUsage: nextSessionUsage,
        openPanels: nextOpenPanels,
        activeArtifactId: nextActiveArtifactId,
        takeoverSurface: nextTakeoverSurface,
        browserAutoOpenedForTakeover: nextAutoOpened,
        activeSessionControl: nextSessionControl,
        sessionControlTakenOverBy: nextTakenOverBy,
        sessionTickets: nextSaSlice.tickets,
        pendingBotAttentions: nextSaSlice.pendingAttentions,
        ...(nextDismissedAttentionIds !== s.dismissedAttentionIds
          ? { dismissedAttentionIds: nextDismissedAttentionIds }
          : {}),
        ...(nextSaSlice.routerStates !== s.botRouterStates
          ? { botRouterStates: nextSaSlice.routerStates }
          : {}),
        ...(nextActiveThreadEvents !== s.activeThreadEvents
          ? { activeThreadEvents: nextActiveThreadEvents }
          : {}),
        ...(nextActiveThreadTickets !== s.activeThreadTickets
          ? { activeThreadTickets: nextActiveThreadTickets }
          : {}),
        ...(nextSelectedTicketDetail !== s.selectedTicketDetail
          ? { selectedTicketDetail: nextSelectedTicketDetail }
          : {}),
        ...(nextSessionLibraryFiles !== s.sessionLibraryFiles
          ? {
              sessionLibraryFiles: nextSessionLibraryFiles,
              sessionLibrarySessionId: nextSessionLibrarySessionId
            }
          : {}),
        ...(ev.type === "session.status" ||
        ev.type === "session.permission_mode_changed" ||
        ev.type === "control.transferred" ||
        nextPreviewUpdate !== undefined
          ? {
              sessions: s.sessions.map((item) => {
                if (item.id !== env.sessionId) return item;
                return {
                  ...item,
                  ...(ev.type === "session.status" ? { status: nextStatus } : {}),
                  ...(nextPermissionModeUpdate ? { permissionMode: nextPermissionModeUpdate } : {}),
                  ...(nextSessionControl ? { control: nextSessionControl } : {}),
                  ...(nextPreviewUpdate !== undefined
                    ? { lastMessagePreview: nextPreviewUpdate, updatedAt: env.timestamp }
                    : {})
                };
              }),
              activeCloudSessions:
                ev.type === "session.status" && !isSessionActiveOrAwaiting(nextStatus)
                  ? s.activeCloudSessions.filter((entry) => entry.session.id !== env.sessionId)
                  : s.activeCloudSessions.map((entry) =>
                      entry.session.id !== env.sessionId
                        ? entry
                        : {
                            ...entry,
                            session: {
                              ...entry.session,
                              ...(ev.type === "session.status" ? { status: nextStatus } : {}),
                              ...(nextPermissionModeUpdate
                                ? { permissionMode: nextPermissionModeUpdate }
                                : {}),
                              ...(nextSessionControl ? { control: nextSessionControl } : {})
                            }
                          }
                    )
            }
          : {})
      };
    });

    if (ev.type === "steer.accepted" && !env.replay) {
      get().showToast("补充指令已送达助手");
    }

    if (
      ev.type === "message.user" &&
      !env.replay &&
      ev.sender?.kind === "user" &&
      state.executionMode === "cloud" &&
      state.currentUser?.id &&
      ev.sender.id !== state.currentUser.id &&
      isBotOrGroupSession(resolveActiveSession(state))
    ) {
      void state.client
        .call("session.update", { sessionId: env.sessionId, isUnread: false })
        .catch(() => {});
    }

    if (ev.type === "tool.completed" && !ev.isError && FILE_MUTATING_TOOLS.has(ev.toolName)) {
      scheduleWorkspaceTreeRefresh(get);
    }
    if (ev.type === "session.status" && ev.status === "idle") {
      const curState = get();
      const targetSession = resolveActiveSession(curState);
      if (targetSession?.worktree && curState.activeSessionId === env.sessionId) {
        void curState.client
          .call("workspace.env", { sessionId: env.sessionId })
          .then((nextEnv) => {
            if (useHarnessStore.getState().activeSessionId === env.sessionId) {
              useHarnessStore.setState({ environment: nextEnv });
            }
          })
          .catch(() => {});
      }
    }
    if (ev.type === "takeover.requested") {
      const currentInterrupt = get().pendingInterrupt;
      if (currentInterrupt?.kind === "takeover") {
        void resolveTakeoverVncUrlIfNeeded(get, set, currentInterrupt);
      }
    }

    const afterState = get();
    const targetSession =
      afterState.sessions.find((item) => item.id === env.sessionId) ??
      (afterState.activeEphemeralSession?.id === env.sessionId
        ? afterState.activeEphemeralSession
        : undefined);
    const isImSession = isBotOrGroupSession(targetSession);

    if (!env.replay && isImSession && targetSession) {
      const imSessionKind = targetSession.kind as "bot_dm" | "user_dm" | "group";
      const currentUserId = afterState.currentUser?.id;
      const currentUserName = afterState.currentUser?.displayName?.trim().toLowerCase() ?? "";
      const windowFocused = isWorkbenchWindowFocused();
      const isViewingConversation =
        windowFocused && afterState.activeSessionId === env.sessionId;
      const participantNames = (targetSession.participants ?? [])
        .map((p) => p.name)
        .filter(Boolean);

      let chatNotifyKind: ChatNotificationKind | null = null;
      let chatSenderName: string | undefined;
      let isSelfSender = false;

      if (ev.type === "message.user" && ev.sender?.kind === "user") {
        isSelfSender = Boolean(currentUserId && ev.sender.id === currentUserId);
        chatSenderName = ev.sender.name;
        if (imSessionKind === "user_dm") {
          chatNotifyKind = "user_dm_message";
        } else if (imSessionKind === "group") {
          const mentioned = extractMentionedNames(ev.content, participantNames);
          const isMentioned =
            mentioned.has("所有人") || (Boolean(currentUserName) && mentioned.has(currentUserName));
          chatNotifyKind = isMentioned ? "group_mention" : "group_message";
        }
      } else if (ev.type === "message.completed" && ev.sender?.kind === "bot") {
        chatSenderName = ev.sender.name || targetSession.title;
        if (imSessionKind === "group") {
          const mentioned = extractMentionedNames(ev.content, participantNames);
          const isMentioned =
            mentioned.has("所有人") || (Boolean(currentUserName) && mentioned.has(currentUserName));
          chatNotifyKind = isMentioned
            ? "group_mention"
            : ev.ticketId
              ? "bot_result"
              : "bot_reply";
        } else if (imSessionKind === "bot_dm") {
          chatNotifyKind = ev.ticketId ? "bot_result" : "bot_reply";
        }
      } else if (ev.type === "bot.attention.requested") {
        if (!ev.attention.recipientUserId || ev.attention.recipientUserId === currentUserId) {
          chatSenderName = ev.attention.botName || targetSession.title;
          if (imSessionKind === "bot_dm" || imSessionKind === "group") {
            chatNotifyKind = "bot_result";
          }
        }
      }

      if (
        chatNotifyKind &&
        shouldDispatchChatNotification({
          notificationsEnabled: afterState.notificationsEnabled,
          isMuted: Boolean(targetSession.isMuted),
          isSelfSender,
          windowFocused,
          isViewingConversation
        })
      ) {
        const dedupeKey = `${env.sessionId}:${env.seq}`;
        if (markChatNotificationDispatched(dedupeKey)) {
          void dispatchPlatformNotification(
            afterState.platformBridge,
            buildChatNotificationPayload({
              kind: chatNotifyKind,
              sessionId: env.sessionId,
              sessionKind: imSessionKind,
              sessionTitle:
                imSessionKind === "user_dm"
                  ? chatSenderName || targetSession.title
                  : targetSession.title,
              senderName: chatSenderName,
              seq: env.seq
            })
          );
        }
      }
      return;
    }

    let notifyKind: TaskNotificationKind | null = null;
    let notifyDetail: string | undefined;

    if (ev.type === "session.status") {
      if (ev.status === "awaiting_approval" && prevStatus !== "awaiting_approval") {
        notifyKind = "awaiting_approval";
        notifyDetail = ev.reason;
        notifiedInterruptForRun.set(env.sessionId, `${env.runId}:awaiting_approval`);
      } else if (ev.status === "awaiting_clarification" && prevStatus !== "awaiting_clarification") {
        notifyKind = "awaiting_clarification";
        notifyDetail = ev.reason;
        notifiedInterruptForRun.set(env.sessionId, `${env.runId}:awaiting_clarification`);
      } else if (ev.status === "awaiting_takeover" && prevStatus !== "awaiting_takeover") {
        notifyKind = "awaiting_takeover";
        notifyDetail = ev.reason;
        notifiedInterruptForRun.set(env.sessionId, `${env.runId}:awaiting_takeover`);
      } else if (
        ev.status === "idle" &&
        (prevStatus === "running" || isAwaitingInterruptStatus(prevStatus))
      ) {
        notifyKind = "completed";
        notifyDetail = ev.reason;
        notifiedInterruptForRun.delete(env.sessionId);
      } else if (ev.status === "error" && prevStatus !== "error") {
        notifyKind = "error";
        notifyDetail = ev.reason || afterState.sessionError?.message;
        notifiedInterruptForRun.delete(env.sessionId);
      } else if (ev.status === "running" || ev.status === "paused") {
        notifiedInterruptForRun.delete(env.sessionId);
      }
    } else if (
      ev.type === "approval.requested" &&
      ev.interruptId !== prevInterruptId &&
      notifiedInterruptForRun.get(env.sessionId) !== `${env.runId}:awaiting_approval`
    ) {
      notifyKind = "awaiting_approval";
      notifyDetail = ev.description || ev.toolName;
      notifiedInterruptForRun.set(env.sessionId, `${env.runId}:awaiting_approval`);
    } else if (
      ev.type === "clarification.requested" &&
      ev.interruptId !== prevInterruptId &&
      notifiedInterruptForRun.get(env.sessionId) !== `${env.runId}:awaiting_clarification`
    ) {
      notifyKind = "awaiting_clarification";
      notifyDetail = ev.title;
      notifiedInterruptForRun.set(env.sessionId, `${env.runId}:awaiting_clarification`);
    } else if (
      ev.type === "takeover.requested" &&
      ev.interruptId !== prevInterruptId &&
      notifiedInterruptForRun.get(env.sessionId) !== `${env.runId}:awaiting_takeover`
    ) {
      notifyKind = "awaiting_takeover";
      notifyDetail = ev.message;
      notifiedInterruptForRun.set(env.sessionId, `${env.runId}:awaiting_takeover`);
    }

    if (notifyKind && afterState.notificationsEnabled && !isWorkbenchWindowFocused()) {
      void dispatchPlatformNotification(
        afterState.platformBridge,
        buildTaskNotificationPayload({
          kind: notifyKind,
          sessionTitle: activeSessionTitle,
          detail: notifyDetail,
          sessionId: env.sessionId
        })
      );
    }
  }
}));

// 监听浏览器弹窗回传的远程 MCP OAuth 2.0 与云端一键连接授权码
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("message", (event: MessageEvent) => {
    const payload = event.data as
      | {
          type?: unknown;
          providerId?: unknown;
          code?: unknown;
          state?: unknown;
          error?: unknown;
        }
      | null
      | undefined;
    if (!payload) return;
    const isLegacyMcpOAuth = payload.type === "tracking-harness-mcp-oauth-callback";
    const isCloudConnection = payload.type === "tracking-harness-cloud-connection-callback";
    if (!isLegacyMcpOAuth && !isCloudConnection) return;

    const state = useHarnessStore.getState();
    if (state.authStatus !== "authenticated") return;
    try {
      const ccOrigin = new URL(state.controlCenterUrl).origin;
      if (event.origin && event.origin !== ccOrigin) return;
    } catch {
      return;
    }

    const errText = typeof payload.error === "string" ? payload.error.trim() : "";
    const code = typeof payload.code === "string" ? payload.code.trim() : "";
    const oauthState = typeof payload.state === "string" ? payload.state.trim() : "";

    if (isCloudConnection) {
      const providerId = payload.providerId === "github" ? "github" : null;
      if (!providerId) return;
      if (errText) {
        state.showToast(`连接 GitHub 失败：${errText}`);
        void state.loadCloudConnections();
        return;
      }
      if (!code || !oauthState) return;
      void state
        .completeCloudConnectionOAuth(providerId, { code, state: oauthState })
        .then(() => {
          useHarnessStore.getState().showToast("已连接 GitHub");
        })
        .catch((err) => {
          useHarnessStore
            .getState()
            .showToast(err instanceof Error ? err.message : "连接 GitHub 失败");
        });
      return;
    }

    if (errText) {
      state.showToast(`MCP OAuth 2.0 授权失败：${errText}`);
      return;
    }
    if (!code || !oauthState) return;
    void state
      .completeMcpOAuthCallback({ code, state: oauthState })
      .then(() => {
        useHarnessStore.getState().showToast("MCP OAuth 2.0 授权已完成。");
      })
      .catch((err) => {
        useHarnessStore
          .getState()
          .showToast(err instanceof Error ? err.message : "MCP OAuth 2.0 授权完成失败。");
      });
  });
}

// 监听系统浅色/深色偏好变化，仅在 themePreference === "system" 时跟随切换
subscribeSystemTheme((nextTheme) => {
  const current = useHarnessStore.getState();
  if (current.themePreference !== "system") return;
  if (current.theme !== nextTheme) {
    useHarnessStore.setState({ theme: nextTheme });
  }
});

// 偏好变化时同步落盘、应用主题与正文字号，并在任务运行态变化时同步 Desktop 防休眠
useHarnessStore.subscribe((state, prev) => {
  if (
    state.activeSessionStatus !== prev.activeSessionStatus ||
    state.sessions !== prev.sessions ||
    state.executionMode !== prev.executionMode ||
    state.preventSleepEnabled !== prev.preventSleepEnabled ||
    state.platformBridge !== prev.platformBridge
  ) {
    syncDesktopPreventSleep(state, useHarnessStore.setState);
  }
  if (
    UI_PREF_KEYS.every((key) => state[key] === prev[key]) &&
    state.executionMode === prev.executionMode &&
    state.activeOrg?.id === prev.activeOrg?.id &&
    state.currentUser?.id === prev.currentUser?.id &&
    state.connected === prev.connected &&
    state.switchingExecutionMode === prev.switchingExecutionMode
  ) {
    return;
  }
  if (state.theme !== prev.theme) applyThemeToDocument(state.theme);
  if (state.fontSizePreset !== prev.fontSizePreset) {
    applyFontScaleToDocument(state.fontSizePreset);
  }
  try {
    const existingStored = readStoredUiPrefs();
    const isEphemeralActive = Boolean(
      state.activeEphemeralSession &&
        state.activeSessionId === state.activeEphemeralSession.id
    );
    const persistedActiveSessionId = isEphemeralActive
      ? (existingStored.activeSessionId ?? null)
      : state.activeSessionId;

    const shouldPersistScopedSession =
      state.connected && !state.switchingExecutionMode && !isEphemeralActive;
    let nextLocalActiveSessionId = existingStored.localActiveSessionId ?? null;
    const prevCloudAccountMap =
      existingStored.cloudLastActiveSessionByAccount &&
      typeof existingStored.cloudLastActiveSessionByAccount === "object"
        ? { ...existingStored.cloudLastActiveSessionByAccount }
        : {};
    const accountScopeKey = resolveAccountPrefKey(getAuthScope(state));

    if (shouldPersistScopedSession) {
      if (state.executionMode === "local-daemon") {
        if (state.activeSessionId || state.sessions.length === 0) {
          nextLocalActiveSessionId = state.activeSessionId;
        }
      } else if (state.executionMode === "cloud" && accountScopeKey) {
        if (state.activeSessionId || state.sessions.length === 0) {
          prevCloudAccountMap[accountScopeKey] = state.activeSessionId;
        }
      }
    }

    const prefs: Record<string, unknown> = Object.fromEntries(
      UI_PREF_KEYS.map((key) => [
        key,
        key === "activeSessionId"
          ? shouldPersistScopedSession && (state.activeSessionId || state.sessions.length === 0)
            ? persistedActiveSessionId
            : (existingStored.activeSessionId ?? null)
          : state[key]
      ])
    );
    prefs.localActiveSessionId = nextLocalActiveSessionId;
    prefs.cloudLastActiveSessionByAccount = prevCloudAccountMap;
    globalThis.localStorage?.setItem(UI_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // 存储不可用（隐私模式/配额满）时静默降级，仅丢失持久化
  }
});
