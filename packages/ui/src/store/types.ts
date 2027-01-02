import type {
  WorkbenchToastTone
} from "../utils/toast-format.js";
import type { ActiveEventAppendLog } from "./helpers/active-event-log.js";
import type {
  ActiveCloudSessionItem,
  ArtifactRecord,
  AssetScope,
  AttachmentRef,
  AuthBootstrapRequest,
  AuthLoginRequest,
  AuthSessionSummary,
  AuthStatusResponse,
  AuthUser,
  BackgroundTaskOutputPage,
  BackgroundTaskRecord,
  BotAvatar,
  BotAvatarInput,
  BotDetail,
  BotRouterState,
  BotSummary,
  BotTicketAttention,
  BotTicketCard,
  BotTicketDetail,
  BrowserProfileSummary,
  ChatNotificationEvent,
  ClarifyingQuestion,
  CloudConnectionProviderId,
  CloudConnectionSummary,
  CloudSessionSpaceStatus,
  CompleteCloudConnectionOAuthInput,
  ContextSnapshot,
  CreateOrgShareInput,
  DiscoveredModel,
  EffectiveCatalogResponse,
  EnvironmentInfo,
  EnvironmentPreset,
  FileDiffRecord,
  GitBranchList,
  HarnessEventEnvelope,
  HarnessSettings,
  HarnessSettingsPatch,
  InlineDiffComment,
  LlmProviderId,
  LocalUsageHeatmap,
  LocalUsageSummary,
  McpOAuthConnectionSummary,
  McpPromptResult,
  McpResourceContentBlock,
  McpServerCapabilitiesSnapshot,
  McpServerConfig,
  McpTestResult,
  MemoryFileSummary,
  MessageReplyPreview,
  MessageSender,
  ModelCatalogEntry,
  ModelCatalogMatchResult,
  ModelCatalogSyncStatus,
  ModelCatalogVendorSummary,
  ModelConfig,
  MyQuotaStatusItem,
  OrganizationSummary,
  OrgDirectoryMember,
  OrgMembershipItem,
  OrgRole,
  OrgShareDetail,
  OrgShareKind,
  OrgShareSummary,
  PermissionMode,
  PluginConfig,
  Project,
  ProviderConfig,
  ReasoningEffort,
  RoutineDefinition,
  SessionBotProfile,
  SessionControlState,
  SessionExportFormat,
  SessionExportResult,
  SessionGroup,
  SessionGroupReference,
  SessionLibraryFileRecord,
  SessionSearchHitKind,
  SessionSearchParams,
  SessionSearchResponse,
  SessionStatus,
  SessionSummary,
  SessionUsageSummary,
  SessionWorktreeStatus,
  SkillImportFileEntry,
  SkillSummary,
  SsoExchangeRequest,
  StartCloudConnectionOAuthResponse,
  StartMcpOAuthInput,
  StartMcpOAuthResponse,
  TodoItem,
  TraceRunSummary,
  TraceSpanPayload,
  TraceSpanSummary,
  TraceStorageStats,
  TurnCheckpoint,
  TokenUsageSummary,
  UpdateMyProfileInput,
  UsageDashboardStats,
  UsageHeatmapResponse,
  UsageLogRecord,
  ViewDensity,
  WorkspaceFilePreviewResult,
  WorkspaceSummary,
  WorkspaceTreeNode
} from "@tracking-harness/protocol";
import type {
  DesktopUpdateProgressEvent,
  IPlatformBridge
} from "../bridge/platform-bridge.js";
import {
  ControlCenterClient
} from "../client/control-center-client.js";
import {
  HarnessRpcClient
} from "../client/harness-client.js";
import type { UiBackgroundTask } from "./helpers/background-tasks.js";
export type { UiBackgroundTask };
import type {
  SessionSyncConflict,
  SessionSyncMeta,
  SessionSyncStatus
} from "../utils/cloud-session-sync.js";
import type {
  FontSizePreset,
  ResolvedTheme,
  SendShortcutMode,
  SessionSortMode,
  ThemePreference,
  UpdateCheckMode
} from "../utils/preferences.js";
import type {
  StateCreator
} from "zustand";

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

export type UiSubagentStatus = "running" | "completed" | "error" | "aborted";

export type UiPlanStatus = "pending" | "approved" | "revising";

export interface UiPlanRecord {
  /** 计划快照唯一 ID（默认复用审批中断 ID） */
  planId: string;
  /** 关联的计划审批中断 ID */
  interruptId: string;
  /** 关联的主助手消息 ID（用于该消息底部呈现轻量回看入口） */
  messageId?: string;
  /** 关联的 exit_plan_mode 工具调用 ID */
  toolCallId?: string;
  title: string;
  filePath?: string;
  content: string;
  status: UiPlanStatus;
  /** 批准时选定的执行模式 */
  approvedMode?: PermissionMode;
  createdAt: string;
  updatedAt?: string;
}

export interface PlanApprovalDraftState {
  interruptId: string;
  selectedMode: PermissionMode;
  feedback: string;
}

export type UiSubagentTimelineEntry =
  | {
      id: string;
      kind: "reasoning";
      text: string;
      stepKey?: string;
      timestamp: string;
    }
  | {
      id: string;
      kind: "text";
      text: string;
      stepKey?: string;
      timestamp: string;
    }
  | {
      id: string;
      kind: "tool";
      toolCall: UiToolCallRecord;
      startedAt: string;
      completedAt?: string;
    };

export interface UiSubagentRun {
  /** 对应主代理发起的 `task` 工具调用 ID */
  toolCallId: string;
  /** 所属主助手消息 ID */
  messageId?: string;
  /** 所属执行轮次 ID（可跳转执行分析） */
  runId?: string;
  /** 子代理类型标识（如 explore / plan / code-reviewer / general-purpose） */
  subagentType: string;
  /** 简洁任务标题 */
  title: string;
  /** 委托给子代理的完整任务指令 */
  prompt: string;
  /** 原始 task 工具参数 */
  args: Record<string, unknown>;
  status: UiSubagentStatus;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  /** 子代理内部按时间顺序交错的思考、中间文本与工具调用 */
  entries: UiSubagentTimelineEntry[];
  /** 子代理返回给主代理的最终结果 */
  result?: string;
  isError?: boolean;
}

export type UiTimelineSegment =
  | {
      id: string;
      kind: "activity";
      reasoning: string;
      toolCallIds: string[];
      startedAt: string;
      completedAt?: string;
      /** 工具调用插入后，后续新思考增量需自动换段，避免跨轮次思考原文粘连 */
      reasoningBreakPending?: boolean;
    }
  | {
      id: string;
      kind: "todo";
      items: TodoItem[];
      updatedAt: string;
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

export interface SuperagentEventSlice {
  tickets: BotTicketCard[];
  pendingAttentions: BotTicketAttention[];
  routerStates: UiBotRouterActivity[];
}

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
  failed?: boolean;
}

export type AuxPanelKind =
  | "terminal"
  | "diff"
  | "browser"
  | "files"
  | "trace"
  | "subagent"
  | "background"
  | "plan";

/**
 * 工作台右侧与资料库查看面统一展开目标枚举。
 * @author ding.shichen
 */
export type ExpandedWorkbenchPane =
  | "browser"
  | "file"
  | "trace"
  | "subagent"
  | "background"
  | "plan"
  | "diff"
  | "terminal"
  | "artifact"
  | "im-library";

export interface RightPaneVisibility {
  showFiles: boolean;
  showTerminal: boolean;
  showArtifact: boolean;
  showDiff: boolean;
  showBrowser: boolean;
  showTrace: boolean;
  showSubagent: boolean;
  showBackground: boolean;
  showPlan: boolean;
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

export type SettingsSection =
  | "projects"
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
  | "usageHeatmap"
  | "instructions"
  | "skills";

export interface UiCompactionRecord {
  id: string;
  trigger: "auto" | "manual";
  beforeTokens: number;
  afterTokens: number;
  summarizedCount: number;
  focus?: string;
  summaryPreview?: string;
  beforeCheckpointId?: string;
  preCompactionItems?: Array<{
    role: "user" | "assistant";
    preview: string;
    tokens: number;
  }>;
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
  targetSeq?: number;
  messageId?: string;
  artifactId?: string;
  toolCallId?: string;
  ticketId?: string;
  botId?: string;
  planId?: string;
  diffId?: string;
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

/**
 * 桌面端统一本机与云端视图下的会话/分组来源标识。
 * @author ding.shichen
 */
export type SessionOrigin = "local" | "cloud";

/**
 * 全局搜索结果来源筛选维度。
 * @author ding.shichen
 */
export type SearchSourceFilter = "all" | "local" | "cloud";

export interface TakenOverByInfo {
  clientId: string;
  deviceLabel?: string;
  takenOverAt: string;
}

export interface SessionAuthRecoveryState {
  reason: "revoked" | "expired" | "disabled" | "refresh_failed";
  code?: string;
  message: string;
  dismissed: boolean;
  retrying: boolean;
  occurredAt: number;
}

export interface HarnessUiState {
  client: HarnessRpcClient;
  localClient: HarnessRpcClient | null;
  cloudClient: HarnessRpcClient | null;
  controlCenterClient: ControlCenterClient;
  platformBridge: IPlatformBridge | null;
  clientId: string;
  deviceLabel: string;
  authStatus: "checking" | "unauthenticated" | "authenticated";
  authError: string | null;
  sessionRecoveryState: SessionAuthRecoveryState | null;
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
  configTargetMode: "cloud" | "local-daemon";
  switchingExecutionMode: boolean;
  localConnected: boolean;
  localConnectionError: string | null;
  localSessionsLoading: boolean;
  cloudConnected: boolean;
  cloudConnectionError: string | null;
  cloudSessionsLoading: boolean;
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
  myUsageHeatmap: UsageHeatmapResponse | null;
  myUsageLogs: UsageLogRecord[];
  selectedHeatmapDate: string | null;
  selectedDateLogs: UsageLogRecord[];
  selectedDateLogsLoading: boolean;
  selectedDateLogsError: string | null;
  myQuotas: MyQuotaStatusItem[];
  myAuthSessions: AuthSessionSummary[];
  localUsageSummary: LocalUsageSummary | null;
  localUsageHeatmap: LocalUsageHeatmap | null;
  accountUsageLoading: boolean;
  accountUsageDetailsLoading: boolean;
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
  expandedWorkbenchPane: ExpandedWorkbenchPane | null;
  activeArtifactId: string | null;
  activeArtifactFile: FilePreviewTarget | null;
  activeDiffId: string | null;
  activeSubagentId: string | null;
  activeBackgroundTaskId: string | null;
  activePlanId: string | null;
  planApprovalDraft: PlanApprovalDraftState | null;
  stoppingBackgroundTaskIds: string[];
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
  settingsFocusProjectId: string | null;
  sessionSortMode: SessionSortMode;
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
  localSessions: SessionSummary[];
  cloudSessions: SessionSummary[];
  sessionOriginById: Record<string, SessionOrigin>;
  sessionsLoading: boolean;
  isShowingCachedBucket: boolean;
  backgroundRefreshError: { sessionId?: string | null; message: string } | null;
  activeEphemeralSession: SessionSummary | null;
  sessionGroups: SessionGroup[];
  localSessionGroups: SessionGroup[];
  cloudSessionGroups: SessionGroup[];
  sessionGroupOriginById: Record<string, SessionOrigin>;
  activeSessionId: string | null;
  loadingSessionId: string | null;
  sessionLoadError: { sessionId: string; message: string } | null;
  activeSessionStatus: SessionStatus;
  activeSessionSpaceStatus: CloudSessionSpaceStatus | null;
  activeSessionSnapshotUnavailable: boolean;
  wakingSessionSpace: boolean;
  activeEvents: HarnessEventEnvelope[];
  activeEventAppendLog: ActiveEventAppendLog | null;
  checkpoints: TurnCheckpoint[];
  pendingSessionReasoningEffort: ReasoningEffort | null;
  pendingSessionGroupId: string | null;
  pendingSessionPermissionMode: PermissionMode | null;
  pendingSessionProjectId: string | null | undefined;
  pendingSessionWorkspaceRoot: string | null;
  pendingSessionUseWorktree: boolean;
  pendingSessionIsEphemeral: boolean;
  recentWorkspaceRoots: string[];
  projects: Project[];
  projectsLoading: boolean;
  messages: UiChatMessage[];
  subagentRuns: UiSubagentRun[];
  backgroundTasks: UiBackgroundTask[];
  planRecords: UiPlanRecord[];
  pendingAttachments: AttachmentRef[];
  pendingComposerInsertion: { text: string; mode: "append" | "replace"; seq: number } | null;
  toastMessage: { id: number; text: string; tone?: WorkbenchToastTone } | null;
  todos: TodoItem[];
  diffs: FileDiffRecord[];
  artifacts: ArtifactRecord[];
  contextSnapshot: ContextSnapshot | null;
  compactions: UiCompactionRecord[];
  compactingSessionId: string | null;
  pinnedContextMessageIdsBySession: Record<string, string[]>;
  pinnedContextAssetIdsBySession: Record<string, string[]>;
  pinnedContextToolCallIdsBySession: Record<string, string[]>;
  excludedContextToolCallIdsBySession: Record<string, string[]>;
  environment: EnvironmentInfo | null;
  localEnvironment: EnvironmentInfo | null;
  settings: HarnessSettings | null;
  localSettings: HarnessSettings | null;
  cloudSettings: HarnessSettings | null;
  modelCatalog: ModelCatalogEntry[];
  modelCatalogVendors: ModelCatalogVendorSummary[];
  modelCatalogSyncStatus: ModelCatalogSyncStatus | null;
  modelCatalogLoading: boolean;
  modelCatalogSyncing: boolean;
  skills: SkillSummary[];
  localSkills: SkillSummary[];
  cloudSkills: SkillSummary[];
  memories: MemoryFileSummary[];
  localMemories: MemoryFileSummary[];
  cloudMemories: MemoryFileSummary[];
  presets: EnvironmentPreset[];
  localPresets: EnvironmentPreset[];
  cloudPresets: EnvironmentPreset[];
  activePresetId: string | null;
  routines: RoutineDefinition[];
  localRoutines: RoutineDefinition[];
  cloudRoutines: RoutineDefinition[];
  workspaceTree: WorkspaceTreeNode[];
  localWorkspaceTree: WorkspaceTreeNode[];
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
  suppressViewportAutoScroll: boolean;
  pendingSearchTarget: PendingSearchLocateState | null;
  activeSearchHighlightQuery: string | null;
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
  activeThreadError: string | null;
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
  ensureFreshAuthSession: (options?: {
    bufferMs?: number;
    syncAfterRefresh?: boolean;
  }) => Promise<boolean>;
  retrySessionAuthRecovery: () => Promise<boolean>;
  dismissSessionAuthRecovery: () => void;
  reopenSessionAuthRecovery: () => void;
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
  loadAccountUsageDetails: (range?: "today" | "7d" | "30d") => Promise<void>;
  selectHeatmapDate: (date: string | null) => Promise<void>;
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
  switchDraftExecutionMode: (
    mode: "cloud" | "local-daemon",
    options?: { folderPath?: string; silent?: boolean }
  ) => Promise<void>;
  setConfigTargetMode: (mode: "cloud" | "local-daemon") => Promise<void>;
  retryLocalDaemonConnection: () => Promise<void>;
  bootstrapUnifiedDesktop: (options?: {
    preferredCloudSessionId?: string;
    isDeepLink?: boolean;
  }) => Promise<void>;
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
  setExpandedWorkbenchPane: (pane: ExpandedWorkbenchPane | null) => void;
  toggleExpandedWorkbenchPane: (pane: ExpandedWorkbenchPane) => void;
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
  openSubagentPanel: (toolCallId: string) => void;
  closeSubagentPanel: () => void;
  openBackgroundTaskPanel: (taskId?: string) => void;
  closeBackgroundTaskPanel: () => void;
  openPlanPanel: (planId?: string) => void;
  closePlanPanel: () => void;
  setPlanApprovalDraft: (draft: {
    interruptId: string;
    selectedMode?: PermissionMode;
    feedback?: string;
  }) => void;
  refreshBackgroundTasks: (sessionId?: string) => Promise<void>;
  loadBackgroundTaskOutput: (
    taskId: string,
    options?: { offsetChars?: number; limitChars?: number; tailChars?: number; append?: boolean }
  ) => Promise<BackgroundTaskOutputPage | null>;
  stopBackgroundTask: (taskId: string) => Promise<boolean>;
  stopAllBackgroundTasks: () => Promise<number>;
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
  openSettings: (
    section?: SettingsSection,
    options?: { projectId?: string | null }
  ) => void;
  clearSettingsFocusSection: () => void;
  clearSettingsFocusProjectId: () => void;
  setSessionSortMode: (mode: SessionSortMode) => void;
  openWorktreeCleanupModal: (
    session: SessionSummary,
    mode: "delete" | "archive" | "cleanup"
  ) => void;
  closeWorktreeCleanupModal: () => void;
  openFilePreview: (target: FilePreviewTarget) => void;
  closeFilePreview: () => void;

  createNewSession: (options?: {
    groupId?: string;
    projectId?: string | null;
    presetId?: string;
    useWorktree?: boolean;
    isEphemeral?: boolean;
    targetMode?: "local-daemon" | "cloud";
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
    options?: { backgroundRevalidate?: boolean; wake?: boolean; origin?: SessionOrigin }
  ) => Promise<void>;
  wakeActiveSessionSpace: () => Promise<boolean>;
  searchSessions: (
    params: SessionSearchParams,
    options?: { sourceFilter?: SearchSourceFilter }
  ) => Promise<SessionSearchResponse>;
  clearPendingSearchTarget: () => void;
  clearSearchHighlight: () => void;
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
  showToast: (
    text: string,
    options?: { tone?: WorkbenchToastTone; durationMs?: number }
  ) => void;
  dismissToast: () => void;
  pauseToastTimer: () => void;
  resumeToastTimer: () => void;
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
    skillId?: string | null;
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
  togglePinContextMessage: (messageId: string) => void;
  togglePinContextAsset: (assetId: string) => void;
  togglePinContextToolCall: (toolCallId: string) => void;
  toggleExcludeContextToolCall: (toolCallId: string) => void;
  restoreBeforeCompaction: (compactionId?: string) => Promise<boolean>;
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
  refreshProjects: () => Promise<Project[]>;
  createProject: (input: { name: string; directoryPaths?: string[] }) => Promise<Project>;
  renameProject: (projectId: string, name: string) => Promise<Project>;
  deleteProject: (
    projectId: string
  ) => Promise<{ deleted: boolean; detachedSessionCount: number }>;
  addProjectDirectory: (
    projectId: string,
    dirPath: string,
    options?: { isPrimary?: boolean }
  ) => Promise<Project>;
  removeProjectDirectory: (
    projectId: string,
    target: { directoryId?: string; path?: string }
  ) => Promise<Project>;
  setProjectPrimaryDirectory: (
    projectId: string,
    target: { directoryId?: string; path?: string }
  ) => Promise<Project>;
  selectSessionProject: (projectId: string | null) => Promise<void>;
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
  deleteSkill: (id: string, scope?: AssetScope) => Promise<boolean>;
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
  deleteMemoryFile: (path: string) => Promise<boolean>;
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
  applyPreset: (presetId: string, options?: { silentToast?: boolean }) => Promise<void>;
  deletePreset: (presetId: string, options?: { silentToast?: boolean }) => Promise<void>;
  saveArtifactToWorkspace: (artifact: ArtifactRecord, targetPath?: string) => Promise<string>;
  upsertRoutine: (routine: RoutineDefinition) => Promise<RoutineDefinition | void>;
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
  loadModelCatalog: (options?: { preferLocal?: boolean }) => Promise<void>;
  syncModelCatalog: () => Promise<number>;
  matchModelCatalog: (modelKey: string, providerType?: LlmProviderId) => Promise<ModelCatalogMatchResult[]>;
  addCustomModel: (
    providerId: string,
    input: {
      model: string;
      label?: string;
      catalogModelId?: string | null;
      inputModalities?: ModelConfig["inputModalities"];
      outputModalities?: ModelConfig["outputModalities"];
      supportsVision?: boolean;
      supportsImageGeneration?: boolean;
      supportsVideoGeneration?: boolean;
      contextWindowTokens?: number;
      maxOutputTokens?: number;
      supportsReasoning?: boolean;
      supportedReasoningEfforts?: ReasoningEffort[];
      reasoningEffortWireMap?: ModelConfig["reasoningEffortWireMap"];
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
        | "inputModalities"
        | "outputModalities"
        | "supportsVision"
        | "supportsImageGeneration"
        | "supportsVideoGeneration"
        | "supportsReasoning"
        | "supportedReasoningEfforts"
        | "reasoningEffortWireMap"
        | "reasoningEffort"
        | "contextWindowTokens"
        | "maxOutputTokens"
        | "temperature"
      >
    >
  ) => Promise<void>;
  deleteModel: (modelId: string) => Promise<void>;
  refreshWorkspaceTree: (options?: { wake?: boolean }) => Promise<void>;
  refreshCloudBotsAndMembers: () => Promise<void>;
  openCustomizeForBot: (botId: string) => void;
  uploadBotAvatar: (file: File) => Promise<BotAvatar>;
  createCloudBot: (input: {
    name: string;
    instructions: string;
    avatar?: BotAvatarInput;
    allowOwnerConnections?: boolean;
  }) => Promise<SessionSummary | null>;
  getCloudBotDetail: (botId: string) => Promise<BotDetail>;
  updateCloudBot: (patch: {
    botId: string;
    name?: string;
    instructions?: string;
    memoryContent?: string;
    avatar?: BotAvatarInput;
    allowOwnerConnections?: boolean;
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
  requestBrowserLeaseVncTicket: (leaseId: string) => Promise<{
    ticket: string;
    expiresAt: string;
    leaseId: string;
    vncUrl: string;
  } | null>;
  fetchBrowserTakeoverPreview: (leaseId: string) => Promise<string | null>;
  resolveBotBrowserTakeover: (
    attention: BotTicketAttention,
    resolution: "resumed" | "aborted",
    note?: string
  ) => Promise<boolean>;
  getCloudBotBrowserProfile: (botId: string) => Promise<BrowserProfileSummary | null>;
  clearCloudBotBrowserProfile: (botId: string) => Promise<boolean>;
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


export type HarnessStoreSlice<K extends keyof HarnessUiState> = StateCreator<
  HarnessUiState,
  [],
  [],
  Pick<HarnessUiState, K>
>;

export type HarnessSetState = Parameters<HarnessStoreSlice<never>>[0];
export type HarnessGetState = () => HarnessUiState;

