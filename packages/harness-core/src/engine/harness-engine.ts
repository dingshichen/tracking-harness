import path from "node:path";
import type {
  AssetScope,
  AttachmentRef,
  BackgroundTaskOutputPage,
  BackgroundTaskRecord,
  ContextSnapshot,
  DiscoveredModel,
  EnvironmentInfo,
  GitBranchList,
  HarnessEventEnvelope,
  HarnessSettings,
  HarnessSettingsPatch,
  IHarnessDriver,
  InlineDiffComment,
  LlmProviderId,
  LocalUsageHeatmap,
  LocalUsageSummary,
  ManagedRuntimeContext,
  McpPromptResult,
  McpResourceContentBlock,
  McpServerCapabilitiesSnapshot,
  McpServerConfig,
  McpTestResult,
  MemoryFileSummary,
  ModelCatalogListQuery,
  ModelCatalogMatchResult,
  ModelCatalogResponse,
  ModelCatalogSyncStatus,
  PermissionMode,
  Project,
  ReasoningEffort,
  RoutineDefinition,
  SessionControlState,
  SessionDetail,
  SessionExportFormat,
  SessionExportResult,
  SessionGroup,
  SessionGroupReference,
  SessionSearchParams,
  SessionSearchResponse,
  SessionSummary,
  SessionWorktreeStatus,
  SkillImportFileEntry,
  SkillSummary,
  TraceRunSummary,
  TraceSpanPayload,
  TraceSpanSummary,
  TraceStorageStats
} from "@tracking-harness/protocol";
import type { DeepAgent } from "deepagents/browser";
import { createChatModel, resolveReportedReasoningEffort } from "../models/provider-factory.js";
import { SuperagentAgentHost } from "../superagent/agent-host.js";
import { HarnessTraceLogger } from "../trace/trace-logger.js";
import { GitHubGitProxy } from "../mcp/github-git-proxy.js";
import { SessionAgentBuilder } from "./agent-builder.js";
import { AgentRunExecutor } from "./agent-run-executor.js";
import { SessionBackgroundTaskManager } from "./background-task-manager.js";
import { CheckpointerAndHistoryService } from "./checkpointer-and-history-service.js";
import { ContextTelemetryService } from "./context-telemetry-service.js";
import type {
  CompiledEngineGraph,
  EngineActivitySnapshot,
  HarnessEngineOptions
} from "./engine-types.js";
import { McpConnectorService } from "./mcp-connector-service.js";
import { ModelAndCatalogService } from "./model-and-catalog-service.js";
import { SessionAndWorkspaceService } from "./session-and-workspace-service.js";
import { SessionControlAndInterruptManager } from "./session-control-and-interrupts.js";
import { SessionRuntimeState } from "./session-runtime-state.js";
import { SettingsAndPolicyService } from "./settings-and-policy-service.js";
import { SkillsAndMemoryService } from "./skills-and-memory-service.js";
import { UsageAndTraceService } from "./usage-and-trace-service.js";

/** 对外重新导出引擎装配和运行状态用到的核心类型。 */
export type { CompiledEngineGraph, EngineActivitySnapshot, HarnessEngineOptions };

const DEFAULT_TOOL_CALL_EXEMPT_RUN_LIMIT = 40;

function parsePositiveIntEnv(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function resolveToolCallLimitConfig(explicit?: HarnessEngineOptions["toolCallLimit"]) {
  const threadLimit =
    explicit?.threadLimit ?? parsePositiveIntEnv("HARNESS_TOOL_CALL_THREAD_LIMIT");
  const runLimit = explicit?.runLimit ?? parsePositiveIntEnv("HARNESS_TOOL_CALL_RUN_LIMIT");
  const exemptRunLimit =
    explicit?.exemptRunLimit ??
    parsePositiveIntEnv("HARNESS_TOOL_CALL_EXEMPT_RUN_LIMIT") ??
    DEFAULT_TOOL_CALL_EXEMPT_RUN_LIMIT;

  return {
    ...(threadLimit !== undefined ? { threadLimit } : {}),
    ...(runLimit !== undefined ? { runLimit } : {}),
    exemptRunLimit
  };
}

/**
 * Harness 核心引擎薄外观门面：统一装配运行时内核、治理策略、资产服务、图执行器与 Super-agent 宿主，
 * 并对外保留稳定的公共方法与参数签名。
 *
 * @author ding.shichen
 */
export class HarnessEngine {
  private readonly driver: IHarnessDriver;
  private readonly runtimeState: SessionRuntimeState;
  private readonly usageAndTraceService: UsageAndTraceService;
  private readonly settingsService: SettingsAndPolicyService;
  private readonly modelService: ModelAndCatalogService;
  private readonly mcpService: McpConnectorService;
  private readonly skillsAndMemoryService: SkillsAndMemoryService;
  private readonly contextService: ContextTelemetryService;
  private readonly controlManager: SessionControlAndInterruptManager;
  private readonly agentBuilder: SessionAgentBuilder;
  private readonly githubGitProxy: GitHubGitProxy;
  private readonly sessionService: SessionAndWorkspaceService;
  private readonly historyService: CheckpointerAndHistoryService;
  private readonly backgroundTasks: SessionBackgroundTaskManager;
  private readonly runExecutor: AgentRunExecutor;
  private readonly superagentHost: SuperagentAgentHost;
  /** 保留与 runtimeState.activeAgents 同引用的字段，兼容既有白盒测试的内部状态读取。 */
  private readonly activeAgents: Map<string, DeepAgent>;

  constructor(options: HarnessEngineOptions) {
    this.driver = options.driver;
    const persistenceDbPath = (this.driver.persistence as { dbPath?: string }).dbPath;
    const defaultTraceLogPath =
      persistenceDbPath && persistenceDbPath !== ":memory:"
        ? path.join(path.dirname(path.resolve(persistenceDbPath)), "logs", "agent-trace.jsonl")
        : undefined;
    const traceLogger =
      options.traceLogger ??
      new HarnessTraceLogger({
        logFilePath: defaultTraceLogPath
      });
    const toolCallLimit = resolveToolCallLimitConfig(options.toolCallLimit);

    this.runtimeState = new SessionRuntimeState(this.driver);
    this.activeAgents = this.runtimeState.activeAgents;

    this.usageAndTraceService = new UsageAndTraceService({
      driver: this.driver,
      traceLogger,
      runtimeState: this.runtimeState
    });

    this.settingsService = new SettingsAndPolicyService({
      driver: this.driver,
      runtimeState: this.runtimeState,
      defaultSettings: options.defaultSettings,
      allowLocalCustomProviders: options.allowLocalCustomProviders,
      mcpSecurityPolicy: options.mcpSecurityPolicy,
      refreshManagedRuntimeToken: options.refreshManagedRuntimeToken
    });

    this.modelService = new ModelAndCatalogService({
      driver: this.driver,
      modelFactoryOptions: options.modelFactoryOptions,
      settingsService: this.settingsService
    });

    this.mcpService = new McpConnectorService({
      driver: this.driver,
      runtimeState: this.runtimeState,
      settingsService: this.settingsService,
      webToolsFetchImpl: options.webToolsFetchImpl,
      modelFactoryFetchImpl: options.modelFactoryOptions?.fetchImpl
    });

    this.skillsAndMemoryService = new SkillsAndMemoryService({
      driver: this.driver,
      runtimeState: this.runtimeState,
      settingsService: this.settingsService
    });

    this.contextService = new ContextTelemetryService({
      driver: this.driver,
      runtimeState: this.runtimeState,
      settingsService: this.settingsService,
      mcpService: this.mcpService,
      skillsAndMemoryService: this.skillsAndMemoryService
    });

    this.controlManager = new SessionControlAndInterruptManager({
      driver: this.driver,
      runtimeState: this.runtimeState,
      settingsService: this.settingsService
    });

    this.githubGitProxy = new GitHubGitProxy();

    this.backgroundTasks = new SessionBackgroundTaskManager({
      driver: this.driver,
      emitEvent: (sessionId, runId, event) =>
        this.runtimeState.emitEvent(sessionId, runId, event),
      onTaskComplete: (completion) => {
        this.runExecutor.handleBackgroundTaskCompletion(completion);
      },
      onActivityChange: () => {
        this.runtimeState.notifyIdleWaitersIfIdle();
      }
    });

    this.agentBuilder = new SessionAgentBuilder({
      driver: this.driver,
      runtimeState: this.runtimeState,
      settingsService: this.settingsService,
      modelService: this.modelService,
      mcpService: this.mcpService,
      skillsAndMemoryService: this.skillsAndMemoryService,
      toolCallLimit,
      webToolsFetchImpl: options.webToolsFetchImpl,
      autoClassifierModel: options.autoClassifierModel,
      autoClassifierTimeoutMs: options.autoClassifierTimeoutMs,
      githubGitProxy: this.githubGitProxy,
      backgroundTasks: this.backgroundTasks
    });

    this.sessionService = new SessionAndWorkspaceService({
      driver: this.driver,
      runtimeState: this.runtimeState,
      settingsService: this.settingsService,
      contextService: this.contextService,
      controlManager: this.controlManager
    });

    this.historyService = new CheckpointerAndHistoryService({
      driver: this.driver,
      runtimeState: this.runtimeState,
      settingsService: this.settingsService,
      modelService: this.modelService,
      controlManager: this.controlManager,
      agentBuilder: this.agentBuilder,
      sessionService: this.sessionService
    });

    this.runExecutor = new AgentRunExecutor({
      driver: this.driver,
      runtimeState: this.runtimeState,
      usageAndTraceService: this.usageAndTraceService,
      settingsService: this.settingsService,
      modelService: this.modelService,
      controlManager: this.controlManager,
      agentBuilder: this.agentBuilder,
      sessionService: this.sessionService
    });

    this.settingsService.bindHooks({
      onInvalidateMcpCache: (ids) => this.mcpService.invalidateCapabilitiesCache(ids),
      onApplyAutoArchive: async (settings) => {
        await this.sessionService.applyAutoArchivePolicy(settings);
      },
      onRefreshContextSnapshots: (settings) =>
        this.contextService.refreshSessionContextSnapshots(settings)
    });

    this.skillsAndMemoryService.bindHooks({
      onRefreshContextSnapshots: (settings) =>
        this.contextService.refreshSessionContextSnapshots(settings)
    });

    this.historyService.bindRunGraphHandler((sessionId, runId, graphInput, meta) =>
      this.runExecutor.executeAgentGraph(sessionId, runId, graphInput as never, meta)
    );

    this.superagentHost = new SuperagentAgentHost({
      driver: this.driver,
      mailbox: this.runtimeState.steeringMailbox,
      callbackClient: options.superagentCallbackClient,
      resolveModelForSession: async (input) => {
        const effectiveCtx = input.managedContext ?? this.settingsService.getManagedContext();
        const baseSettings = await this.settingsService.getRawSettings(
          this.driver.fs.getRootPath(),
          effectiveCtx
        );
        const effectiveSettings = effectiveCtx?.managed
          ? this.settingsService.buildManagedCatalogSettings(baseSettings, effectiveCtx)
          : baseSettings;
        const target = this.modelService.resolveModelExecutionTarget(
          effectiveSettings,
          input.modelId,
          false,
          effectiveCtx
        );
        const cfg =
          input.reasoningEffort !== undefined
            ? { ...target.config, reasoningEffort: input.reasoningEffort }
            : target.config;
        const model = createChatModel(
          cfg,
          this.modelService.createModelFactoryOptionsForTarget(
            target,
            input.sessionId,
            input.callSource,
            false,
            input.runId,
            input.resolveGatewayToken,
            resolveReportedReasoningEffort(cfg)
          )
        );
        return { model, contextWindowTokens: cfg.contextWindowTokens };
      },
      buildWorkerAgent: (input) => this.agentBuilder.buildSuperagentWorkerAgent(input),
      runWorkerBackgroundSubagent: (input) =>
        this.agentBuilder.runSuperagentWorkerBackgroundSubagent(input),
      prepareWorkerShellDriver: (input) =>
        this.agentBuilder.prepareWorkerShellDriverForBackgroundJob(input),
      onActivityChange: () => {
        this.runtimeState.notifyIdleWaitersIfIdle();
      }
    });

    this.runtimeState.bindRuntimeObservers({
      getPendingInterruptCount: () => this.controlManager.getPendingInterruptCount(),
      getActiveBotCount: () => this.superagentHost.getActiveCount(),
      getActiveBackgroundTaskCount: () => this.backgroundTasks.getActiveTaskCount(),
      getSessionActiveBackgroundTaskCount: (sessionId) =>
        this.backgroundTasks.getActiveTaskCountForSession(sessionId),
      onClearControlState: (sessionId) => this.controlManager.clearControlStateForSession(sessionId),
      onStopSessionBackgroundTasks: (sessionId) => {
        this.runExecutor.clearBackgroundWakeupTimer(sessionId);
        void this.backgroundTasks.stopAllTasks(sessionId, {
          stoppedByUser: true,
          removeRecords: true
        });
      }
    });
  }

  getSuperagentHost(): SuperagentAgentHost {
    return this.superagentHost;
  }

  setManagedContext(ctx: ManagedRuntimeContext | null): void {
    this.settingsService.setManagedContext(ctx);
  }

  getManagedContext(): ManagedRuntimeContext | null {
    return this.settingsService.getManagedContext();
  }

  getActivitySnapshot(): EngineActivitySnapshot {
    return this.runtimeState.getActivitySnapshot();
  }

  getLastActivityAtMs(): number {
    return this.runtimeState.getLastActivityAtMs();
  }

  hasInFlightExecution(): boolean {
    return this.runtimeState.hasInFlightExecution();
  }

  waitForIdle(timeoutMs = 300_000): Promise<boolean> {
    return this.runtimeState.waitForIdle(timeoutMs);
  }

  getSettings(): Promise<HarnessSettings> {
    return this.settingsService.getSettings();
  }

  updateSettings(patch: HarnessSettingsPatch): Promise<HarnessSettings> {
    return this.settingsService.updateSettings(patch);
  }

  toggleMcpServer(id: string, enabled: boolean): Promise<McpServerConfig> {
    return this.mcpService.toggleMcpServer(id, enabled);
  }

  testMcpServer(input: { id?: string; server?: McpServerConfig }): Promise<McpTestResult> {
    return this.mcpService.testMcpServer(input);
  }

  listMcpCapabilities(input?: {
    serverId?: string;
    refresh?: boolean;
  }): Promise<McpServerCapabilitiesSnapshot[]> {
    return this.mcpService.listMcpCapabilities(input);
  }

  readMcpResource(input: {
    serverId: string;
    uri: string;
  }): Promise<{
    serverId: string;
    serverName: string;
    uri: string;
    contents: McpResourceContentBlock[];
  }> {
    return this.mcpService.readMcpResource(input);
  }

  getMcpPrompt(input: {
    serverId: string;
    name: string;
    arguments?: Record<string, string>;
  }): Promise<McpPromptResult> {
    return this.mcpService.getMcpPrompt(input);
  }

  listSkills(workspaceRoot?: string): Promise<SkillSummary[]> {
    return this.skillsAndMemoryService.listSkills(workspaceRoot);
  }

  readSkillFile(input: {
    id?: string;
    path?: string;
  }): Promise<{ id: string; path: string; content: string; allowedTools?: string[] }> {
    return this.skillsAndMemoryService.readSkillFile(input);
  }

  toggleSkill(id: string, enabled: boolean): Promise<SkillSummary> {
    return this.skillsAndMemoryService.toggleSkill(id, enabled);
  }

  writeSkill(input: {
    id: string;
    scope?: AssetScope;
    content: string;
    mode?: "create" | "edit";
  }): Promise<SkillSummary> {
    return this.skillsAndMemoryService.writeSkill(input);
  }

  importSkill(input: {
    id: string;
    scope?: AssetScope;
    files: SkillImportFileEntry[];
    overwrite?: boolean;
  }): Promise<SkillSummary> {
    return this.skillsAndMemoryService.importSkill(input);
  }

  deleteSkill(id: string, scope?: AssetScope): Promise<{ deleted: boolean }> {
    return this.skillsAndMemoryService.deleteSkill(id, scope);
  }

  listMemoryFiles(workspaceRoot?: string): Promise<MemoryFileSummary[]> {
    return this.skillsAndMemoryService.listMemoryFiles(workspaceRoot);
  }

  readMemoryFile(memoryPath: string): Promise<{
    path: string;
    title: string;
    scope: "project" | "global";
    enabled: boolean;
    content: string;
    tokensEstimate: number;
    updatedAt?: string;
  }> {
    return this.skillsAndMemoryService.readMemoryFile(memoryPath);
  }

  writeMemoryFile(memoryPath: string, content: string): Promise<MemoryFileSummary> {
    return this.skillsAndMemoryService.writeMemoryFile(memoryPath, content);
  }

  toggleMemoryFile(memoryPath: string, enabled: boolean): Promise<MemoryFileSummary> {
    return this.skillsAndMemoryService.toggleMemoryFile(memoryPath, enabled);
  }

  deleteMemoryFile(memoryPath: string): Promise<{ deleted: boolean }> {
    return this.skillsAndMemoryService.deleteMemoryFile(memoryPath);
  }

  fetchProviderModels(input: {
    providerId?: string;
    type?: LlmProviderId;
    baseUrl?: string;
    apiKey?: string;
    apiKeyEnv?: string;
  }): Promise<{ models: DiscoveredModel[] }> {
    return this.modelService.fetchProviderModels(input);
  }

  listModelCatalog(query?: ModelCatalogListQuery): Promise<ModelCatalogResponse> {
    return this.modelService.listModelCatalog(query);
  }

  syncModelCatalog(): Promise<{ syncStatus: ModelCatalogSyncStatus; total: number }> {
    return this.modelService.syncModelCatalog();
  }

  matchModelCatalog(input: {
    modelKey: string;
    providerType?: LlmProviderId;
    limit?: number;
  }): Promise<{ matches: ModelCatalogMatchResult[] }> {
    return this.modelService.matchModelCatalog(input);
  }

  createSession(input: {
    id?: string;
    title?: string;
    workspaceRoot?: string;
    projectId?: string | null;
    permissionMode?: PermissionMode;
    modelId?: string;
    reasoningEffort?: ReasoningEffort;
    groupId?: string;
    useWorktree?: boolean;
    worktreeBranch?: string;
    isEphemeral?: boolean;
  } = {}): Promise<SessionSummary> {
    return this.sessionService.createSession(input);
  }

  applyAutoArchivePolicy(
    explicitSettings?: HarnessSettings,
    nowMs?: number
  ): Promise<string[]> {
    return this.sessionService.applyAutoArchivePolicy(explicitSettings, nowMs);
  }

  runAutoArchive(): Promise<{ archivedCount: number; archivedSessionIds: string[] }> {
    return this.sessionService.runAutoArchive();
  }

  exportSession(input: {
    sessionId: string;
    format: SessionExportFormat;
  }): Promise<SessionExportResult> {
    return this.sessionService.exportSession(input);
  }

  purgeEphemeralSessions(): Promise<number> {
    return this.sessionService.purgeEphemeralSessions();
  }

  takeoverSessionControl(input: {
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
    return this.controlManager.takeoverSessionControl(input);
  }

  releaseSessionControl(input: {
    sessionId: string;
    clientId: string;
  }): Promise<{ released: boolean }> {
    return this.controlManager.releaseSessionControl(input);
  }

  listSessions(): Promise<SessionSummary[]> {
    return this.sessionService.listSessions();
  }

  searchSessions(params: SessionSearchParams): Promise<SessionSearchResponse> {
    return this.sessionService.searchSessions(params);
  }

  updateSession(input: {
    sessionId: string;
    title?: string;
    isUnread?: boolean;
    isPinned?: boolean;
    isArchived?: boolean;
    groupId?: string | null;
    projectId?: string | null;
  }): Promise<SessionSummary> {
    return this.sessionService.updateSession(input);
  }

  setSessionProject(
    sessionId: string,
    projectId: string | null
  ): Promise<{ session: SessionSummary; environment: EnvironmentInfo }> {
    return this.sessionService.setSessionProject(sessionId, projectId);
  }

  listProjects(): Promise<Project[]> {
    return this.sessionService.listProjects();
  }

  createProject(input: {
    name: string;
    directoryPaths?: string[];
  }): Promise<Project> {
    return this.sessionService.createProject(input);
  }

  updateProject(input: { projectId: string; name?: string }): Promise<Project> {
    return this.sessionService.updateProject(input);
  }

  deleteProject(
    projectId: string
  ): Promise<{ deleted: boolean; detachedSessionCount: number }> {
    return this.sessionService.deleteProject(projectId);
  }

  addProjectDirectory(input: {
    projectId: string;
    path: string;
    isPrimary?: boolean;
  }): Promise<Project> {
    return this.sessionService.addProjectDirectory(input);
  }

  removeProjectDirectory(input: {
    projectId: string;
    directoryId?: string;
    path?: string;
  }): Promise<Project> {
    return this.sessionService.removeProjectDirectory(input);
  }

  setProjectPrimaryDirectory(input: {
    projectId: string;
    directoryId?: string;
    path?: string;
  }): Promise<Project> {
    return this.sessionService.setProjectPrimaryDirectory(input);
  }

  importLegacyProjectRoots(
    paths: readonly string[]
  ): Promise<{ created: Project[]; projects: Project[] }> {
    return this.sessionService.importLegacyProjectRoots(paths);
  }

  getSessionWorktreeStatus(sessionId: string): Promise<SessionWorktreeStatus> {
    return this.sessionService.getSessionWorktreeStatus(sessionId);
  }

  cleanupSessionWorktree(input: {
    sessionId: string;
    force?: boolean;
    deleteBranch?: boolean;
  }): Promise<{ removed: boolean; branchDeleted: boolean; session: SessionSummary }> {
    return this.sessionService.cleanupSessionWorktree(input);
  }

  deleteSession(
    sessionId: string,
    options: {
      removeWorktree?: boolean;
      forceRemoveWorktree?: boolean;
      deleteWorktreeBranch?: boolean;
    } = {}
  ): Promise<{
    deleted: boolean;
    wasEphemeral?: boolean;
    worktreeRemoved?: boolean;
    worktreeError?: string;
  }> {
    return this.sessionService.deleteSession(sessionId, options);
  }

  listSessionGroups(): Promise<SessionGroup[]> {
    return this.sessionService.listSessionGroups();
  }

  createSessionGroup(
    input:
      | string
      | {
          name: string;
          description?: string;
          systemInstructions?: string;
          references?: SessionGroupReference[];
        }
  ): Promise<SessionGroup> {
    return this.sessionService.createSessionGroup(input);
  }

  renameSessionGroup(groupId: string, name: string): Promise<SessionGroup> {
    return this.sessionService.renameSessionGroup(groupId, name);
  }

  updateSessionGroup(input: {
    groupId: string;
    name?: string;
    description?: string;
    systemInstructions?: string;
    references?: SessionGroupReference[];
  }): Promise<SessionGroup> {
    return this.sessionService.updateSessionGroup(input);
  }

  deleteSessionGroup(groupId: string): Promise<{ deleted: boolean }> {
    return this.sessionService.deleteSessionGroup(groupId);
  }

  getSessionSummary(sessionId: string): Promise<SessionSummary> {
    return this.sessionService.getSessionSummary(sessionId);
  }

  getSessionDetail(sessionId: string, afterSeq = 0): Promise<SessionDetail> {
    return this.sessionService.getSessionDetail(sessionId, afterSeq);
  }

  updateSessionMode(input: {
    sessionId: string;
    permissionMode?: PermissionMode;
    modelId?: string;
    reasoningEffort?: ReasoningEffort | null;
  }): Promise<SessionSummary> {
    return this.sessionService.updateSessionMode(input);
  }

  mountWorkspace(sessionId: string | undefined, rootPath: string): Promise<EnvironmentInfo> {
    return this.sessionService.mountWorkspace(sessionId, rootPath);
  }

  listGitBranches(sessionId?: string): Promise<GitBranchList> {
    return this.sessionService.listGitBranches(sessionId);
  }

  checkoutGitBranch(sessionId: string | undefined, branch: string): Promise<EnvironmentInfo> {
    return this.sessionService.checkoutGitBranch(sessionId, branch);
  }

  sendMessage(input: {
    sessionId: string;
    content: string;
    attachments?: AttachmentRef[];
    modelId?: string;
    permissionMode?: PermissionMode;
    reasoningEffort?: ReasoningEffort | null;
    skillId?: string;
    clientId?: string;
    deviceLabel?: string;
  }): Promise<{ runId: string; accepted: boolean }> {
    return this.runExecutor.sendMessage(input);
  }

  steerTurn(
    sessionId: string,
    content: string,
    options?: { clientId?: string; deviceLabel?: string }
  ): Promise<{ steerId: string; queued: boolean }> {
    return this.runExecutor.steerTurn(sessionId, content, options);
  }

  abortRun(
    sessionId: string,
    options?: { clientId?: string; deviceLabel?: string }
  ): Promise<{ aborted: boolean }> {
    return this.runExecutor.abortRun(sessionId, options);
  }

  resumeApproval(input: {
    sessionId: string;
    interruptId: string;
    decision: "approve" | "edit" | "reject";
    editedArgs?: Record<string, unknown>;
    note?: string;
    rememberForSession?: boolean;
    switchPermissionMode?: PermissionMode;
    clientId?: string;
    deviceLabel?: string;
  }): Promise<{ resumed: boolean }> {
    return this.runExecutor.resumeApproval(input);
  }

  resumeClarification(input: {
    sessionId: string;
    interruptId: string;
    answers: Record<string, string | string[]>;
    clientId?: string;
    deviceLabel?: string;
  }): Promise<{ resumed: boolean }> {
    return this.runExecutor.resumeClarification(input);
  }

  resumeTakeover(input: {
    sessionId: string;
    interruptId: string;
    resolution: "resumed" | "aborted";
    note?: string;
    clientId?: string;
    deviceLabel?: string;
  }): Promise<{ resumed: boolean }> {
    return this.runExecutor.resumeTakeover(input);
  }

  runSideChat(input: {
    sessionId: string;
    sideChatId: string;
    prompt: string;
    history?: Array<{ role: "user" | "assistant"; content: string }>;
    signal?: AbortSignal;
  }): Promise<{ sideChatId: string; answer: string }> {
    return this.runExecutor.runSideChat(input);
  }

  compactSession(input: {
    sessionId: string;
    focus?: string;
    pinnedMessageIds?: string[];
    excludedToolCallIds?: string[];
    pinnedAssets?: string[];
    clientId?: string;
    deviceLabel?: string;
  }): Promise<{
    compacted: boolean;
    beforeTokens: number;
    afterTokens: number;
    summarizedMessages: number;
    preservedMessages: number;
    beforeCheckpointId?: string;
    summaryPreview?: string;
    snapshot: ContextSnapshot;
  }> {
    return this.historyService.compactSession(input);
  }

  editAndResendMessage(input: {
    sessionId: string;
    messageId: string;
    content: string;
    attachments?: AttachmentRef[];
    restoreFiles?: boolean;
    skillId?: string | null;
  }): Promise<{
    runId: string;
    accepted: boolean;
    restoredFiles: string[];
    failedFiles: Array<{ filePath: string; error: string }>;
    detail: SessionDetail;
  }> {
    return this.historyService.editAndResendMessage(input);
  }

  regenerateMessage(input: {
    sessionId: string;
    messageId: string;
    userMessageId?: string;
    restoreFiles?: boolean;
  }): Promise<{
    runId: string;
    accepted: boolean;
    restoredFiles: string[];
    failedFiles: Array<{ filePath: string; error: string }>;
    detail: SessionDetail;
  }> {
    return this.historyService.regenerateMessage(input);
  }

  forkSession(input: {
    sessionId: string;
    messageId?: string;
    userMessageId?: string;
    checkpointId?: string;
    title?: string;
  }): Promise<{ session: SessionSummary; detail: SessionDetail }> {
    return this.historyService.forkSession(input);
  }

  rewindSession(input: {
    sessionId: string;
    checkpointId?: string;
    beforeMessageId?: string;
    restoreFiles?: boolean;
  }): Promise<{
    rewound: boolean;
    toSeq: number;
    checkpointId?: string;
    restoredFiles: string[];
    failedFiles: Array<{ filePath: string; error: string }>;
    detail: SessionDetail;
  }> {
    return this.historyService.rewindSession(input);
  }

  submitDiffComments(
    sessionId: string,
    comments: InlineDiffComment[]
  ): Promise<{ runId: string; accepted: boolean }> {
    return this.runExecutor.submitDiffComments(sessionId, comments);
  }

  triggerRoutine(
    routine: RoutineDefinition,
    trigger: "cron" | "webhook" | "manual" = "manual"
  ): Promise<{ sessionId: string; runId: string }> {
    return this.runExecutor.triggerRoutine(routine, trigger);
  }

  subscribeSessionEvents(
    sessionId: string,
    listener: (envelope: HarnessEventEnvelope) => void
  ): () => void {
    return this.runtimeState.subscribeSessionEvents(sessionId, listener);
  }

  getBaselineContextPreview(input: {
    modelId?: string;
    workspaceRoot?: string;
    groupId?: string;
    permissionMode?: PermissionMode;
  } = {}): Promise<ContextSnapshot> {
    return this.contextService.getBaselineContextPreview(input);
  }

  getLocalUsageSummary(
    range: "today" | "7d" | "30d" = "30d",
    timezone?: string
  ): Promise<LocalUsageSummary> {
    return this.usageAndTraceService.getLocalUsageSummary(range, timezone);
  }

  getLocalUsageHeatmap(timezone?: string): Promise<LocalUsageHeatmap> {
    return this.usageAndTraceService.getLocalUsageHeatmap(timezone);
  }

  listTraceRuns(sessionId: string): Promise<{ runs: TraceRunSummary[] }> {
    return this.usageAndTraceService.listTraceRuns(sessionId);
  }

  getTraceRunDetail(
    sessionId: string,
    runId: string
  ): Promise<{ run: TraceRunSummary; spans: TraceSpanSummary[] }> {
    return this.usageAndTraceService.getTraceRunDetail(sessionId, runId);
  }

  getTraceSpanPayload(
    sessionId: string,
    spanId: string
  ): Promise<{ payload: TraceSpanPayload | null }> {
    return this.usageAndTraceService.getTraceSpanPayload(sessionId, spanId);
  }

  /** 汇总追踪明细占用的存储，并带上当前滚动日志路径。 */
  async getTraceStorageStats(): Promise<TraceStorageStats> {
    const rawSettings = await this.settingsService.getRawSettings();
    return this.usageAndTraceService.getTraceStorageStats(rawSettings);
  }

  clearTracePayloads(): Promise<{ clearedSpans: number; freedBytes: number }> {
    return this.usageAndTraceService.clearTracePayloads();
  }

  /** 列出指定会话当前运行中及已记录的后台任务摘要。 */
  listBackgroundTasks(sessionId: string): BackgroundTaskRecord[] {
    return this.backgroundTasks.listTasks(sessionId);
  }

  /** 分页或按尾部读取后台任务的完整输出日志。 */
  readBackgroundTaskOutput(input: {
    sessionId: string;
    taskId: string;
    offsetChars?: number;
    limitChars?: number;
    tailChars?: number;
  }): Promise<BackgroundTaskOutputPage> {
    return this.backgroundTasks.readOutput(input.sessionId, input.taskId, {
      offsetChars: input.offsetChars,
      limitChars: input.limitChars,
      tailChars: input.tailChars
    });
  }

  /** 手动停止指定会话下的单个后台任务（不触发自动唤醒）。 */
  async stopBackgroundTask(input: {
    sessionId: string;
    taskId: string;
    clientId?: string;
    deviceLabel?: string;
  }): Promise<{ stopped: boolean; task?: BackgroundTaskRecord }> {
    if (input.clientId) {
      const session = await this.driver.persistence.sessions.get(input.sessionId);
      if (session) {
        await this.controlManager.assertAndMaybeClaimControl(
          session,
          input.clientId,
          input.deviceLabel,
          { allowAutoClaimWhenIdle: true }
        );
      }
    }
    return this.backgroundTasks.stopTask(input.sessionId, input.taskId, {
      stoppedByUser: true
    });
  }

  /** 手动停止指定会话下全部运行中的后台任务（不触发自动唤醒）。 */
  async stopAllBackgroundTasks(input: {
    sessionId: string;
    clientId?: string;
    deviceLabel?: string;
  }): Promise<{ stoppedCount: number }> {
    if (input.clientId) {
      const session = await this.driver.persistence.sessions.get(input.sessionId);
      if (session) {
        await this.controlManager.assertAndMaybeClaimControl(
          session,
          input.clientId,
          input.deviceLabel,
          { allowAutoClaimWhenIdle: true }
        );
      }
    }
    this.runExecutor.clearBackgroundWakeupTimer(input.sessionId);
    return this.backgroundTasks.stopAllTasks(input.sessionId, {
      stoppedByUser: true
    });
  }

  /** 服务关停时释放全部后台任务进程树，避免泄漏孤儿进程。 */
  disposeBackgroundTasks(): Promise<number> {
    return this.backgroundTasks.disposeAll();
  }
}
