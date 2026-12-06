import path from "node:path";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, RemoveMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import {
  copyCheckpoint,
  emptyCheckpoint,
  uuid6,
  type BaseCheckpointSaver,
  type CheckpointTuple
} from "@langchain/langgraph-checkpoint";
import { Command, MemorySaver, REMOVE_ALL_MESSAGES, StateSchema, isInterrupted, type CompiledStateGraph } from "@langchain/langgraph";
import {
  createDeepAgent,
  skillsMetadataValue,
  type DeepAgent,
  type FilesystemPermission,
  type SubAgent
} from "deepagents/browser";
import {
  createMiddleware,
  modelFallbackMiddleware,
  type HITLRequest,
  type InterruptOnConfig
} from "langchain";
import { z } from "zod";
import {
  aggregateSessionSearchHits,
  assertValidSessionTransition,
  classifyLibraryCategoryFromPath,
  CLOUD_CUSTOM_MCP_DISABLED_REASON,
  computeProjectMcpOverride,
  DEFAULT_ALLOW_REMOTE_CONTROL,
  evaluateCloudMcpServer,
  evaluateMcpSandboxPolicy,
  extractLeadingSlashSkillToken,
  extractSearchDocsFromSessionEvents,
  filterCloudAllowedMcpServers,
  filterFinalArtifacts,
  formatSessionExport,
  getEnabledModels,
  getPermissionModeLabel,
  hasDisallowedCloudMcpServers,
  inferImageMimeTypeFromFilename,
  inferMimeTypeFromFilename,
  isCloudOneClickMcpServer,
  isExcludedLibraryFilePath,
  mergeProjectAndUserMcpServers,
  normalizeAllowedPermissionModes,
  normalizeAutoArchiveDays,
  normalizeHarnessSettings,
  normalizeLibraryFilePath,
  normalizePermissionMode,
  normalizeToolPermissionRules,
  normalizeToolRulePatternList,
  normalizeTracePolicy,
  parseSkillFrontmatterAllowedTools,
  parseWorkspaceMcpJson,
  redactMcpServerConfig,
  resolveEffectiveModelConfig,
  resolveEffectiveTraceLevel,
  resolveToolPermissionDecision,
  restoreMaskedMcpSecrets,
  shouldAutoArchiveSession,
  stripProjectMcpTransientFields,
  WORKSPACE_MCP_RELATIVE_PATH,
  type ArtifactDeliveryRole,
  type AssetScope,
  type AttachmentRef,
  type CloudOneClickMcpValidationOptions,
  type ContextAssetItem,
  type ContextSnapshot,
  type DiscoveredModel,
  type EnvironmentInfo,
  type FileDiffRecord,
  type GitBranchList,
  type HarnessEvent,
  type HarnessEventEnvelope,
  type HarnessSettings,
  type HarnessSettingsPatch,
  type IFileSystemDriver,
  type IHarnessDriver,
  type InlineDiffComment,
  type LlmProviderId,
  type LocalUsageSummary,
  type ManagedRuntimeContext,
  type McpPromptResult,
  type McpResourceContentBlock,
  type McpSecurityPolicy,
  type McpServerCapabilitiesSnapshot,
  type McpServerConfig,
  type McpTestResult,
  type MemoryFileSummary,
  type ModelCatalogEntry,
  type ModelCatalogListQuery,
  type ModelCatalogMatchResult,
  type ModelCatalogResponse,
  type ModelCatalogSyncStatus,
  type ModelConfig,
  type PermissionMode,
  type ProjectMcpLocalOverride,
  type ProviderConfig,
  type ReasoningEffort,
  type RoutineDefinition,
  type SearchableSessionDoc,
  type SessionControlState,
  type SessionDetail,
  type SessionExportFormat,
  type SessionExportResult,
  type SkillImportFileEntry,
  type SessionGroup,
  type SessionGroupReference,
  type SessionGroupUpdatePatch,
  type SessionSearchParams,
  type SessionSearchResponse,
  type SessionStatus,
  type SessionSummary,
  type SessionWorktreeInfo,
  type SessionWorktreeStatus,
  type SkillSummary,
  type TodoItem,
  type TokenUsageSource,
  type TokenUsageSummary,
  type ToolCategory,
  type ToolPermissionRules,
  type TraceRunSummary,
  type TraceSpanPayload,
  type TraceSpanSummary,
  type TraceStorageStats,
  type TurnCheckpoint,
  type WorkspaceMcpIssue,
  type WorkspaceMcpLoadResult
} from "@tracking-harness/protocol";
import {
  createHarnessCompositeBackend,
  type MemoriesBackendSource,
  type SkillsBackendSource
} from "../backends/driver-backend-adapter.js";
import { DriverLangGraphStore } from "../backends/driver-store-adapter.js";
import { HarnessMcpManager } from "../mcp/mcp-manager.js";
import {
  buildArtifactVersionMap,
  createArtifactEmitterMiddleware
} from "../middleware/artifact-emitter.js";
import {
  createBrowserTakeoverMiddleware,
  type TakeoverInterruptPayload
} from "../middleware/browser-takeover.js";
import {
  createClarifyingCardMiddleware,
  type ClarificationInterruptPayload
} from "../middleware/clarifying-cards.js";
import {
  compactConversationMessages,
  createAutoCompactionMiddleware
} from "../middleware/context-compaction.js";
import {
  buildContextSnapshot,
  computeStaticContextTokens,
  createContextTelemetryMiddleware
} from "../middleware/context-telemetry.js";
import { createDiffTrackerMiddleware } from "../middleware/diff-tracker.js";
import {
  createEnhancedFilesystemMiddleware,
  FileReadStateTracker
} from "../middleware/enhanced-filesystem.js";
import {
  createExecutionTracerMiddleware,
  RunExecutionTracer
} from "../middleware/execution-tracer.js";
import { createSteeringMiddleware, SteeringMailbox } from "../middleware/steering.js";
import {
  createToolPermissionMiddleware,
  type ToolApprovalInterruptPayload,
  type ToolApprovalResumePayload,
  type ToolPermissionMiddlewareOptions
} from "../middleware/tool-permissions.js";
import {
  createPlanModeMiddleware,
  EXIT_PLAN_MODE_TOOL_NAME,
  type PlanApprovalInterruptPayload,
  type PlanApprovalResumePayload
} from "../middleware/plan-mode.js";
import {
  createHarnessTodoListMiddleware,
  createToolCallLimitMiddleware,
  extractTodosFromUpdateValue,
  extractTodosFromWriteTodosToolCompletion,
  normalizeRawTodos,
  reconcileTodosOnRunCompletion,
  serializeTodosSignature
} from "../middleware/todo-sync.js";
import { createWebToolsMiddleware } from "../middleware/web-tools.js";
import { HarnessTraceLogger } from "../trace/trace-logger.js";
import {
  createChatModel,
  fetchProviderModels,
  type ModelFactoryOptions
} from "../models/provider-factory.js";
import { BUILTIN_MODEL_CATALOG } from "../models/builtin-model-catalog.js";
import {
  enrichDiscoveredModels,
  fetchExternalModelCatalog,
  matchCatalogModels,
  queryModelCatalog
} from "../models/model-catalog-sync.js";
import {
  SuperagentAgentHost,
  type BuildWorkerAgentInput,
  type BuiltWorkerAgent
} from "../superagent/agent-host.js";
import type { SuperagentCallbackClient } from "../superagent/callback-client.js";
import { createId, nowIso } from "../utils/id.js";
import { createResilientGatewayFetch } from "../utils/resilient-gateway-fetch.js";
import {
  extractReasoningAndTextFromMessage,
  ThinkTagStreamParser,
  ToolCallStreamAssembler
} from "../utils/stream-extractors.js";
import {
  aggregateTokenUsageFromEvents,
  applyTokenUsageToSessionSummary,
  createEmptySessionUsageSummary,
  estimateMessagesTokens,
  estimateTextTokens,
  extractTextContent,
  TurnUsageTracker,
  type RawTokenCounts
} from "../utils/tokens.js";
import { syncSettingsForPluginTransition } from "./plugin-utils.js";
import {
  createExploreSubagent,
  createExploreTaskGuardMiddleware
} from "./explore-subagent.js";
import {
  PLAN_MODE_SUBAGENT_GUIDANCE,
  createPlanSubagent,
  createPlanTaskGuardMiddleware
} from "./plan-subagent.js";

export interface HarnessEngineOptions {
  driver: IHarnessDriver;
  modelFactoryOptions?: ModelFactoryOptions;
  defaultSettings?: Partial<HarnessSettings>;
  /** 是否允许在宿主模式下配置与直连本地自定义供应商（云端沙箱始终强制禁用）。 */
  allowLocalCustomProviders?: boolean;
  /** 可选自定义 Super-agent 回调客户端（测试时可注入内存实现）。 */
  superagentCallbackClient?: SuperagentCallbackClient;
  /** 可选显式注入的 MCP 安全策略（用于测试或沙箱强制护栏）。 */
  mcpSecurityPolicy?: McpSecurityPolicy;
  /** 可选显式注入的联网工具 fetch 实现（主要用于测试隔离）。 */
  webToolsFetchImpl?: typeof fetch;
  /** 可选显式注入的追踪双通道日志器。 */
  traceLogger?: HarnessTraceLogger;
  /** 可选业务工具调用限额配置（默认 threadLimit=200、runLimit=40，`write_todos` 豁免）。 */
  toolCallLimit?: {
    threadLimit?: number;
    runLimit?: number;
    exemptRunLimit?: number;
  };
  /** 可选 Auto 模式第二层权限分类器模型（默认复用当前会话低延迟模型；测试可注入自定义 mock）。 */
  autoClassifierModel?: BaseChatModel | null;
  /** 可选 Auto 模式分类器超时毫秒数（默认 12000ms）。 */
  autoClassifierTimeoutMs?: number;
}

interface PendingInterruptInfo {
  interruptId: string;
  interruptIds?: string[];
  kind: "approval" | "clarification" | "takeover";
  approvalKind?: "tool" | "plan";
  approvalSource?: "custom" | "hitl";
  toolName?: string;
  hitlToolCount?: number;
  hitlToolNames?: string[];
  traceRunId?: string;
  activeSkillId?: string;
  assistantMessageId?: string;
  emittedAiMessageIds?: string[];
}

interface ResolvedModelExecutionTarget {
  config: ModelConfig;
  viaControlPlaneGateway: boolean;
}

const DEFAULT_SYSTEM_PROMPT = `You are a versatile, rigorous AI assistant operating inside the Tracking Harness workbench.
- Keep responses concise, structured, and verified against actual tool outputs.
- Filesystem tools (\`ls\`, \`read_file\`, \`write_file\`, \`edit_file\`, \`delete\`, \`glob\`, \`grep\`) operate on virtual paths rooted at \`/\` (the workspace root, e.g. \`/\` or \`/src/index.ts\`) — never prepend \`/workspace\` or use host OS drive paths.
- Use \`write_todos\` on multi-step engineering or research workflows so the user can track live progress. Whenever a step completes or transitions to the next step, call \`write_todos\` immediately (you may batch it once in the same turn alongside your next action tool call) to mark finished items \`completed\` and advance the active item to \`in_progress\`; before writing your final response, reconcile every created todo item so no finished work remains stuck in \`in_progress\` or \`pending\`.
- When you need to understand repository structure, locate implementations, or run multi-step searches before editing files (especially when not confident the first query will hit), delegate read-only investigation to the \`explore\` subagent via \`task\` (optionally noting depth \`quick\`, \`medium\` [default], or \`very thorough\`) so raw searches stay isolated from the main conversation; keep file modifications, shell commands, or multi-step implementation in the main agent or \`general-purpose\`, and use \`code-reviewer\` for diff/code review.
- If a task has genuinely ambiguous requirements or irreversible side effects, call \`request_clarification\` to present structured choices before proceeding.
- When producing rich visual reports, charts, HTML/React prototypes, or diagrams, publish them with \`emit_artifact\`.
- Working/scratch files written via \`write_file\` or \`edit_file\` default to \`delivery_role="intermediate"\` and stay quiet without surfacing deliverable cards. Only mark actual user-facing deliverables with \`write_file(..., delivery_role="final")\` or \`deliver_file\`, and reuse a stable \`deliverable_id\` when updating a deliverable across revisions.
- When \`web_search\` or \`web_fetch\` are available and the user asks about recent facts, external references, or specific URLs, use them proactively and cite the retrieved source URLs in your answer.
- If browser automation encounters a CAPTCHA, MFA, or login wall, invoke \`browser_request_takeover\` so the user can take over via remote desktop.`;

const DEFAULT_SYSTEM_TOOL_NAMES = [
  "ls",
  "read_file",
  "write_file",
  "edit_file",
  "delete",
  "glob",
  "grep",
  "execute",
  "write_todos",
  "task",
  "request_clarification",
  "browser_navigate",
  "browser_click",
  "browser_type",
  "browser_snapshot",
  "browser_request_takeover",
  "emit_artifact",
  "deliver_file",
  EXIT_PLAN_MODE_TOOL_NAME
] as const;

const WEB_TOOL_NAMES = ["web_search", "web_fetch"] as const;

const DEFAULT_SYSTEM_TOOL_DEFS_TEXT = [
  "ls",
  "read_file(guardrails,offset,limit,allow_large,pages)",
  "write_file(prefer_edit_file_for_existing)",
  "edit_file(strict_unique_match,replace_all,read_required)",
  "delete",
  "glob(gitignore_aware,mtime_sorted)",
  "grep(ripgrep_regex,gitignore_aware,path,glob,output_mode,head_limit)",
  "execute",
  "write_todos",
  "task",
  "request_clarification",
  "browser_navigate",
  "browser_click",
  "browser_type",
  "browser_snapshot",
  "browser_request_takeover",
  "emit_artifact",
  "deliver_file"
].join(" ");
const PROJECT_MCP_OVERRIDES_NS = ["system", "project_mcp_overrides"];

function normalizeWorkspaceOverrideKey(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot).replaceAll("\\", "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export interface EngineActivitySnapshot {
  activeRuns: number;
  startingRuns: number;
  activeBotInvocations: number;
  pendingInterrupts: number;
  busy: boolean;
  busyReasons: string[];
}

export class HarnessEngine {
  private readonly driver: IHarnessDriver;
  private readonly modelFactoryOptions: ModelFactoryOptions;
  private readonly steeringMailbox = new SteeringMailbox();
  private readonly mcpManager = new HarnessMcpManager();
  private readonly activeAbortControllers = new Map<string, AbortController>();
  private readonly superagentHost: SuperagentAgentHost;
  private readonly activeAgents = new Map<string, DeepAgent>();
  private readonly sessionReadTrackers = new Map<string, FileReadStateTracker>();
  private readonly sessionAllowedTools = new Map<string, Set<string>>();
  private readonly sessionApprovalCaches = new Map<string, Map<string, ToolApprovalInterruptPayload>>();
  private readonly sessionLivePermissionModes = new Map<string, PermissionMode>();
  private readonly pendingInterrupts = new Map<string, PendingInterruptInfo>();
  private readonly sessionControllers = new Map<string, SessionControlState>();
  private readonly resolvedControlLookups = new Set<string>();
  private readonly controlClaimingRuns = new Set<string>();
  private readonly startingRuns = new Set<string>();
  private readonly idleWaiters = new Set<() => void>();
  private readonly fallbackCheckpointer = new MemorySaver();
  private readonly defaultSettings: HarnessSettings;
  private readonly storeAdapter: DriverLangGraphStore;
  private readonly emitQueues = new Map<string, Promise<void>>();
  private readonly deletedSessionIds = new Set<string>();
  private readonly mcpAssetsCache = new Map<string, ContextAssetItem[]>();
  private readonly mcpCapabilitiesCache = new Map<string, McpServerCapabilitiesSnapshot>();
  private managedContext: ManagedRuntimeContext | null = null;
  private readonly routineRunIds = new Set<string>();
  private readonly allowLocalCustomProviders: boolean;
  private readonly mcpSecurityPolicy?: McpSecurityPolicy;
  private readonly webToolsFetchImpl?: typeof fetch;
  private readonly traceLogger: HarnessTraceLogger;
  private readonly toolCallLimit: {
    threadLimit: number;
    runLimit: number;
    exemptRunLimit: number;
  };
  private readonly activeRunTracers = new Map<string, RunExecutionTracer>();
  private readonly autoClassifierModel?: BaseChatModel | null;
  private readonly autoClassifierTimeoutMs?: number;
  private localUsageWriteQueue: Promise<void> = Promise.resolve();

  constructor(options: HarnessEngineOptions) {
    this.driver = options.driver;
    this.autoClassifierModel = options.autoClassifierModel;
    this.autoClassifierTimeoutMs = options.autoClassifierTimeoutMs;
    this.allowLocalCustomProviders =
      options.allowLocalCustomProviders ?? (this.driver.mode === "local");
    this.mcpSecurityPolicy = options.mcpSecurityPolicy;
    this.webToolsFetchImpl = options.webToolsFetchImpl;
    const persistenceDbPath = (this.driver.persistence as { dbPath?: string }).dbPath;
    const defaultTraceLogPath =
      persistenceDbPath && persistenceDbPath !== ":memory:"
        ? path.join(path.dirname(path.resolve(persistenceDbPath)), "logs", "agent-trace.jsonl")
        : undefined;
    this.traceLogger =
      options.traceLogger ??
      new HarnessTraceLogger({
        logFilePath: defaultTraceLogPath
      });
    this.toolCallLimit = {
      threadLimit: options.toolCallLimit?.threadLimit ?? 200,
      runLimit: options.toolCallLimit?.runLimit ?? 40,
      exemptRunLimit: options.toolCallLimit?.exemptRunLimit ?? 20
    };
    this.modelFactoryOptions = options.modelFactoryOptions ?? {};
    this.storeAdapter = new DriverLangGraphStore(this.driver.persistence.kvStore);
    const normalizedDefaults = normalizeHarnessSettings({
      activeModelId: options.defaultSettings?.activeModelId ?? "",
      providers: options.defaultSettings?.providers ?? [],
      models: options.defaultSettings?.models ?? [],
      systemInstructions: options.defaultSettings?.systemInstructions ?? "",
      permissionMode: options.defaultSettings?.permissionMode ?? "auto",
      toolPermissionRules: normalizeToolPermissionRules(
        options.defaultSettings?.toolPermissionRules
      ),
      autocompactThresholdRatio: options.defaultSettings?.autocompactThresholdRatio ?? 0.82,
      autocompactBufferRatio: options.defaultSettings?.autocompactBufferRatio ?? 0.15,
      mcpServers: options.defaultSettings?.mcpServers ?? [],
      plugins: options.defaultSettings?.plugins ?? [],
      disabledSkillIds: options.defaultSettings?.disabledSkillIds ?? [],
      disabledMemoryPaths: options.defaultSettings?.disabledMemoryPaths ?? [],
      activeGatewayId:
        options.defaultSettings?.activeGatewayId ??
        (this.driver.mode === "sandbox" ? "cloud-control-plane" : "local-daemon"),
      gateways: options.defaultSettings?.gateways ?? [
        {
          id: "local-daemon",
          label: "本地守护进程",
          type: "local-daemon",
          url: "http://127.0.0.1:14310",
          accountName: "forev"
        }
      ]
    });
    if (normalizedDefaults.plugins.length > 0) {
      const synced = syncSettingsForPluginTransition(
        [],
        normalizedDefaults.plugins,
        normalizedDefaults.mcpServers,
        normalizedDefaults.disabledSkillIds
      );
      this.defaultSettings = {
        ...normalizedDefaults,
        mcpServers: synced.mcpServers,
        disabledSkillIds: synced.disabledSkillIds
      };
    } else {
      this.defaultSettings = normalizedDefaults;
    }

    this.superagentHost = new SuperagentAgentHost({
      driver: this.driver,
      mailbox: this.steeringMailbox,
      callbackClient: options.superagentCallbackClient,
      resolveModelForSession: async (input) => {
        const effectiveCtx = input.managedContext ?? this.managedContext;
        const baseSettings = await this.getRawSettings(this.driver.fs.getRootPath(), effectiveCtx);
        const effectiveSettings = effectiveCtx?.managed
          ? this.buildManagedCatalogSettings(baseSettings, effectiveCtx)
          : baseSettings;
        const target = this.resolveModelExecutionTarget(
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
          this.createModelFactoryOptionsForTarget(
            target,
            input.sessionId,
            input.callSource,
            false,
            input.runId
          )
        );
        return { model, contextWindowTokens: cfg.contextWindowTokens };
      },
      buildWorkerAgent: (input) => this.buildSuperagentWorkerAgent(input),
      onActivityChange: () => {
        this.notifyIdleWaitersIfIdle();
      }
    });
  }

  getSuperagentHost(): SuperagentAgentHost {
    return this.superagentHost;
  }

  setManagedContext(ctx: ManagedRuntimeContext | null): void {
    const prevJson = this.managedContext ? JSON.stringify(this.managedContext) : "";
    const nextJson = ctx ? JSON.stringify(ctx) : "";
    this.managedContext = ctx;
    if (prevJson !== nextJson) {
      this.activeAgents.clear();
    }
  }

  getManagedContext(): ManagedRuntimeContext | null {
    return this.managedContext;
  }

  /**
   * 返回当前引擎的实时活跃工作快照，用于沙箱平滑升级的忙碌判定与排空监控。
   * @author ding.shichen
   */
  getActivitySnapshot(): EngineActivitySnapshot {
    const activeRuns = this.activeAbortControllers.size;
    const startingRuns = this.startingRuns.size;
    const activeBotInvocations = this.superagentHost.getActiveCount();
    const pendingInterrupts = this.pendingInterrupts.size;
    const busyReasons: string[] = [];
    if (activeRuns > 0 || startingRuns > 0) busyReasons.push("agent_run");
    if (activeBotInvocations > 0) busyReasons.push("bot_invoke");
    if (pendingInterrupts > 0) busyReasons.push("pending_interrupt");
    return {
      activeRuns,
      startingRuns,
      activeBotInvocations,
      pendingInterrupts,
      busy: busyReasons.length > 0,
      busyReasons
    };
  }

  /**
   * 检查当前是否存在正在执行的 Agent 轮次或云端 Bot 调用（不含已持久化可恢复的挂起中断）。
   * @author ding.shichen
   */
  hasInFlightExecution(): boolean {
    return (
      this.activeAbortControllers.size > 0 ||
      this.startingRuns.size > 0 ||
      this.superagentHost.getActiveCount() > 0
    );
  }

  private notifyIdleWaitersIfIdle(): void {
    if (this.hasInFlightExecution() || this.idleWaiters.size === 0) {
      return;
    }
    const waiters = Array.from(this.idleWaiters);
    this.idleWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  }

  /**
   * 等待全部正在执行的 Agent 轮次与 Bot 调用完成（并刷完事件队列），用于优雅停机与平滑排空。
   * 返回 true 表示在超时前完全空闲，返回 false 表示超时仍有残留任务。
   * @author ding.shichen
   */
  async waitForIdle(timeoutMs = 300_000): Promise<boolean> {
    if (!this.hasInFlightExecution()) {
      await Promise.allSettled(Array.from(this.emitQueues.values()));
      return true;
    }
    const drained = await new Promise<boolean>((resolve) => {
      const onIdle = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.idleWaiters.delete(onIdle);
        resolve(false);
      }, Math.max(0, timeoutMs));
      timer.unref?.();
      this.idleWaiters.add(onIdle);
      if (!this.hasInFlightExecution()) {
        this.idleWaiters.delete(onIdle);
        clearTimeout(timer);
        resolve(true);
      }
    });
    await Promise.allSettled(Array.from(this.emitQueues.values()));
    return drained;
  }

  private getAllowedPermissionModes(): PermissionMode[] | undefined {
    const raw = this.managedContext?.managed
      ? this.managedContext.policy?.allowedPermissionModes
      : undefined;
    if (!raw || raw.length === 0) return undefined;
    const normalized = normalizeAllowedPermissionModes(raw);
    return normalized.length > 0 ? normalized : undefined;
  }

  private assertPermissionModeAllowed(mode: PermissionMode | string): void {
    const normalizedMode = normalizePermissionMode(mode);
    const allowed = this.getAllowedPermissionModes();
    if (allowed && allowed.length > 0 && !allowed.includes(normalizedMode)) {
      throw new Error(
        `Permission mode "${normalizedMode}" is disabled by organization policy (allowed: ${allowed.join(", ")}).`
      );
    }
  }

  private allowsLocalCustomProviders(): boolean {
    if (this.driver.mode === "sandbox" || !this.allowLocalCustomProviders) {
      return false;
    }
    if (this.managedContext?.managed) {
      return this.managedContext.allowLocalCustomProviders === true;
    }
    return true;
  }

  private isManagedOrgModel(
    modelId: string,
    overrideCtx?: ManagedRuntimeContext | null
  ): boolean {
    const ctx = overrideCtx !== undefined ? overrideCtx : this.managedContext;
    if (!ctx?.managed) return false;
    return ctx.models.some((m) => m.id === modelId);
  }

  private buildManagedCatalogSettings(
    base: HarnessSettings,
    overrideCtx?: ManagedRuntimeContext | null
  ): HarnessSettings {
    const ctx = overrideCtx !== undefined ? overrideCtx : this.managedContext;
    if (!ctx?.managed) return base;

    const providerMap = new Map<string, ProviderConfig>();
    const managedModels: ModelConfig[] = ctx.models.map((item) => {
      if (!providerMap.has(item.providerId)) {
        providerMap.set(item.providerId, {
          id: item.providerId,
          name: item.providerName,
          type: item.providerType,
          enabled: true,
          scope: item.scope,
          managed: true
        });
      }
      return {
        id: item.id,
        providerId: item.providerId,
        providerName: item.providerName,
        provider: item.providerType,
        model: item.modelKey,
        label: item.label,
        enabled: item.enabled,
        catalogModelId: item.catalogModelId ?? null,
        supportsVision: item.supportsVision ?? false,
        supportsImageGeneration: item.supportsImageGeneration ?? false,
        imageGenerationConfig: item.imageGenerationConfig ?? null,
        supportsVideoGeneration: item.supportsVideoGeneration ?? false,
        videoGenerationConfig: item.videoGenerationConfig ?? null,
        supportsReasoning: item.supportsReasoning ?? false,
        supportedReasoningEfforts: item.supportedReasoningEfforts ?? [],
        reasoningEffort: item.reasoningEffort,
        contextWindowTokens: item.contextWindowTokens,
        maxOutputTokens: item.maxOutputTokens,
        temperature: item.temperature,
        fallbackModels: item.fallbackModelIds,
        scope: item.scope,
        managed: true
      };
    });

    const managedProviders = Array.from(providerMap.values());
    const isCloudCtx = this.isCloudManagedSandbox(ctx);
    const allowLocalCustom = !isCloudCtx && this.allowsLocalCustomProviders();

    let combinedProviders = managedProviders;
    let combinedModels = managedModels;

    if (allowLocalCustom) {
      const managedProviderIds = new Set(managedProviders.map((p) => p.id));
      const managedModelIds = new Set(managedModels.map((m) => m.id));
      const localProviders = (base.providers ?? [])
        .filter((p) => !p.managed && p.scope !== "org" && !managedProviderIds.has(p.id))
        .map((p) => ({ ...p, scope: "local" as const, managed: false }));
      const localModels = (base.models ?? [])
        .filter((m) => !m.managed && m.scope !== "org" && !managedModelIds.has(m.id))
        .map((m) => ({ ...m, scope: "local" as const, managed: false }));
      combinedProviders = [...managedProviders, ...localProviders];
      combinedModels = [...managedModels, ...localModels];
    }

    const allowedModes = ctx.policy?.allowedPermissionModes
      ? normalizeAllowedPermissionModes(ctx.policy.allowedPermissionModes)
      : undefined;
    let permissionMode = normalizePermissionMode(base.permissionMode);
    if (allowedModes && allowedModes.length > 0 && !allowedModes.includes(permissionMode)) {
      const policyDefault = ctx.policy?.defaultPermissionMode
        ? normalizePermissionMode(ctx.policy.defaultPermissionMode)
        : undefined;
      permissionMode =
        policyDefault && allowedModes.includes(policyDefault)
          ? policyDefault
          : allowedModes[0]!;
    }

    const enabledPool = getEnabledModels({
      ...base,
      providers: combinedProviders,
      models: combinedModels
    });

    const validActive =
      base.activeModelId && enabledPool.some((m) => m.id === base.activeModelId)
        ? base.activeModelId
        : (ctx.defaultModelId && enabledPool.some((m) => m.id === ctx.defaultModelId)
            ? ctx.defaultModelId
            : enabledPool[0]?.id ?? "");

    let nextMcpServers = base.mcpServers;
    if (isCloudCtx && Array.isArray(ctx.cloudConnections) && ctx.cloudConnections.length > 0) {
      const validationOpts = this.getCloudOneClickValidationOptions(ctx);
      const existingIds = new Set(nextMcpServers.map((s) => s.id));
      const appended = ctx.cloudConnections.filter(
        (c) => !existingIds.has(c.id) && isCloudOneClickMcpServer(c, validationOpts)
      );
      if (appended.length > 0) {
        nextMcpServers = [...nextMcpServers, ...appended];
      }
    }

    return {
      ...base,
      mcpServers: nextMcpServers,
      activeModelId: validActive,
      providers: combinedProviders,
      models: combinedModels,
      permissionMode
    };
  }

  private isCloudManagedSandbox(overrideCtx?: ManagedRuntimeContext | null): boolean {
    if (this.driver.mode === "sandbox" || !this.allowLocalCustomProviders) {
      return true;
    }
    const ctx = overrideCtx !== undefined ? overrideCtx : this.managedContext;
    return ctx?.managed === true && ctx.allowLocalCustomProviders !== true;
  }

  private redactSettingsForClient(settings: HarnessSettings): HarnessSettings {
    const isCloud = this.isCloudManagedSandbox();
    const validationOpts = isCloud ? this.getCloudOneClickValidationOptions() : undefined;
    const visibleMcpServers = isCloud
      ? filterCloudAllowedMcpServers(settings.mcpServers, validationOpts)
      : settings.mcpServers;
    const allowedMcpIdSet = isCloud ? new Set(visibleMcpServers.map((s) => s.id)) : null;
    return {
      ...settings,
      mcpServers: visibleMcpServers.map(redactMcpServerConfig),
      ...(allowedMcpIdSet
        ? {
            plugins: settings.plugins.map((pl) => ({
              ...pl,
              mcpServerIds: pl.mcpServerIds.filter((id) => allowedMcpIdSet.has(id))
            })),
            workspaceMcpIssues: undefined
          }
        : {})
    };
  }

  private getCloudOneClickValidationOptions(
    overrideCtx?: ManagedRuntimeContext | null
  ): CloudOneClickMcpValidationOptions | undefined {
    const ctx = overrideCtx !== undefined ? overrideCtx : this.managedContext;
    const ghUrl = ctx?.cloudOneClickEndpoints?.github?.trim();
    return ghUrl ? { allowedGithubUrl: ghUrl } : undefined;
  }

  private getEffectiveMcpSecurityPolicy(): McpSecurityPolicy | undefined {
    if (
      this.managedContext?.managed === true &&
      !this.allowsLocalCustomProviders() &&
      this.managedContext.policy?.mcpPolicy
    ) {
      return this.managedContext.policy.mcpPolicy;
    }
    return this.mcpSecurityPolicy;
  }

  private isCloudSandboxMcpPolicyActive(overrideCtx?: ManagedRuntimeContext | null): boolean {
    return this.isCloudManagedSandbox(overrideCtx) || Boolean(this.getEffectiveMcpSecurityPolicy());
  }

  private checkMcpSandboxPolicy(
    server: McpServerConfig,
    overrideCtx?: ManagedRuntimeContext | null
  ): { allowed: boolean; reason?: string } {
    if (this.isCloudManagedSandbox(overrideCtx)) {
      return evaluateCloudMcpServer(server, this.getCloudOneClickValidationOptions(overrideCtx));
    }
    const activePolicy = this.getEffectiveMcpSecurityPolicy();
    if (!activePolicy) {
      return { allowed: true };
    }
    const ctx = overrideCtx !== undefined ? overrideCtx : this.managedContext;
    return evaluateMcpSandboxPolicy(
      server,
      activePolicy,
      ctx?.mcpCatalog
    );
  }

  private getAllowedMcpServers(
    settings: HarnessSettings,
    overrideCtx?: ManagedRuntimeContext | null
  ): McpServerConfig[] {
    const ctx = overrideCtx !== undefined ? overrideCtx : this.managedContext;
    if (this.isCloudManagedSandbox(overrideCtx) && Array.isArray(ctx?.cloudConnections)) {
      const prefDisabled = new Set(
        settings.mcpServers.filter((s) => !s.enabled).map((s) => s.id)
      );
      const merged = new Map<string, McpServerConfig>();
      for (const srv of settings.mcpServers) {
        if (srv.enabled && this.checkMcpSandboxPolicy(srv, overrideCtx).allowed) {
          merged.set(srv.id, srv);
        }
      }
      for (const srv of ctx.cloudConnections) {
        if (
          srv.enabled &&
          !prefDisabled.has(srv.id) &&
          this.checkMcpSandboxPolicy(srv, overrideCtx).allowed
        ) {
          merged.set(srv.id, srv);
        }
      }
      return Array.from(merged.values());
    }
    return settings.mcpServers.filter(
      (srv) => srv.enabled && this.checkMcpSandboxPolicy(srv, overrideCtx).allowed
    );
  }

  private async loadWorkspaceMcp(
    workspaceRoot = this.driver.fs.getRootPath()
  ): Promise<WorkspaceMcpLoadResult> {
    try {
      if (this.driver.env.loadWorkspaceMcpConfig) {
        return await this.driver.env.loadWorkspaceMcpConfig(workspaceRoot);
      }
      const fsDriver = this.resolveFsForRoot(workspaceRoot);
      const virtualPath = `/${WORKSPACE_MCP_RELATIVE_PATH}`;
      const exists = await fsDriver.exists(virtualPath).catch(() => false);
      if (!exists) {
        return {
          exists: false,
          sourcePath: WORKSPACE_MCP_RELATIVE_PATH,
          servers: [],
          issues: []
        };
      }
      const raw = await fsDriver.read(virtualPath, 0, 5000);
      return parseWorkspaceMcpJson(raw, WORKSPACE_MCP_RELATIVE_PATH);
    } catch {
      return {
        exists: true,
        sourcePath: WORKSPACE_MCP_RELATIVE_PATH,
        servers: [],
        issues: [
          {
            code: "read_error",
            message: "读取工作区 .tracking-harness/mcp.json 失败，已忽略项目级连接器。"
          }
        ]
      };
    }
  }

  private async getProjectMcpOverrides(
    workspaceRoot = this.driver.fs.getRootPath()
  ): Promise<Record<string, ProjectMcpLocalOverride>> {
    const key = normalizeWorkspaceOverrideKey(workspaceRoot);
    const entry = await this.driver.persistence.kvStore
      .get(PROJECT_MCP_OVERRIDES_NS, key)
      .catch(() => null);
    if (!entry?.value || typeof entry.value !== "object") {
      return {};
    }
    const raw = (entry.value as { overrides?: unknown }).overrides;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {};
    }
    return raw as Record<string, ProjectMcpLocalOverride>;
  }

  private async saveProjectMcpOverrides(
    workspaceRoot: string,
    overrides: Record<string, ProjectMcpLocalOverride>
  ): Promise<void> {
    const key = normalizeWorkspaceOverrideKey(workspaceRoot);
    if (Object.keys(overrides).length === 0) {
      await this.driver.persistence.kvStore.delete(PROJECT_MCP_OVERRIDES_NS, key);
      return;
    }
    await this.driver.persistence.kvStore.put(PROJECT_MCP_OVERRIDES_NS, key, {
      overrides
    });
  }

  private async mergeWorkspaceMcpIntoSettings(
    settings: HarnessSettings,
    workspaceRoot = this.driver.fs.getRootPath(),
    overrideCtx?: ManagedRuntimeContext | null
  ): Promise<HarnessSettings> {
    if (this.isCloudManagedSandbox(overrideCtx)) {
      return {
        ...settings,
        workspaceMcpIssues: undefined
      };
    }
    const loaded = await this.loadWorkspaceMcp(workspaceRoot);
    if (!loaded.exists && loaded.issues.length === 0) {
      return settings;
    }
    const overrides =
      loaded.servers.length > 0 ? await this.getProjectMcpOverrides(workspaceRoot) : {};
    const mergedMcpServers = mergeProjectAndUserMcpServers(
      settings.mcpServers,
      loaded.servers,
      overrides
    );
    const issues: WorkspaceMcpIssue[] | undefined =
      loaded.issues.length > 0 ? loaded.issues : undefined;
    return {
      ...settings,
      mcpServers: mergedMcpServers,
      ...(issues ? { workspaceMcpIssues: issues } : { workspaceMcpIssues: undefined })
    };
  }

  private async getRawSettings(
    workspaceRoot = this.driver.fs.getRootPath(),
    overrideCtx?: ManagedRuntimeContext | null
  ): Promise<HarnessSettings> {
    const saved = await this.driver.persistence.settings.get();
    const normalized = saved
      ? normalizeHarnessSettings(saved, this.defaultSettings)
      : await this.driver.persistence.settings.save(this.defaultSettings);
    const withCatalog = this.buildManagedCatalogSettings(normalized, overrideCtx);
    return this.mergeWorkspaceMcpIntoSettings(withCatalog, workspaceRoot, overrideCtx);
  }

  private async resolveDefaultAllowRemoteControl(): Promise<boolean> {
    const saved = await this.driver.persistence.settings.get();
    const settings = saved
      ? normalizeHarnessSettings(saved, this.defaultSettings)
      : this.defaultSettings;
    return settings.worktreePreferences?.defaultAllowRemoteControl ?? DEFAULT_ALLOW_REMOTE_CONTROL;
  }

  async getSettings(): Promise<HarnessSettings> {
    const raw = await this.getRawSettings();
    if (raw.tracePolicy?.enabled) {
      const resolved = resolveEffectiveTraceLevel(raw.tracePolicy, process.env.HARNESS_TRACE_LEVEL);
      if (resolved.expired) {
        return this.redactSettingsForClient({
          ...raw,
          tracePolicy: {
            ...raw.tracePolicy,
            enabled: false,
            enabledAt: undefined
          }
        });
      }
    }
    return this.redactSettingsForClient(raw);
  }

  async updateSettings(patch: HarnessSettingsPatch): Promise<HarnessSettings> {
    const savedRaw = await this.driver.persistence.settings.get();
    const current = savedRaw
      ? normalizeHarnessSettings(savedRaw, this.defaultSettings)
      : this.defaultSettings;

    const isManaged = Boolean(this.managedContext?.managed);
    const allowLocalCustom = this.allowsLocalCustomProviders();
    if (patch.permissionMode !== undefined) {
      this.assertPermissionModeAllowed(patch.permissionMode);
    }

    const stripManagedEntries = (
      providersInput: ProviderConfig[],
      modelsInput: ModelConfig[]
    ): { providers: ProviderConfig[]; models: ModelConfig[] } => {
      const managedProviderIds = new Set(
        (this.managedContext?.models ?? []).map((m) => m.providerId)
      );
      const managedModelIds = new Set((this.managedContext?.models ?? []).map((m) => m.id));
      return {
        providers: providersInput
          .filter((p) => !p.managed && p.scope !== "org" && !managedProviderIds.has(p.id))
          .map((p) => ({ ...p, scope: "local" as const, managed: false })),
        models: modelsInput
          .filter((m) => !m.managed && m.scope !== "org" && !managedModelIds.has(m.id))
          .map((m) => ({ ...m, scope: "local" as const, managed: false }))
      };
    };

    const sanitizedPatch: HarnessSettingsPatch =
      isManaged && !allowLocalCustom
        ? {
            ...patch,
            // 云端沙箱托管模式下禁止通过本地 RPC 覆写或写入任何自定义供应商/模型
            providers: undefined,
            models: undefined
          }
        : patch;

    let nextProviders = sanitizedPatch.providers ?? current.providers;
    let nextModels = sanitizedPatch.models ?? current.models;
    if (isManaged) {
      if (!allowLocalCustom) {
        nextProviders = [];
        nextModels = [];
      } else {
        const cleaned = stripManagedEntries(nextProviders, nextModels);
        nextProviders = cleaned.providers;
        nextModels = cleaned.models;
      }
    }

    const workspaceRoot = this.driver.fs.getRootPath();
    const isCloudSandbox = this.isCloudManagedSandbox();
    const [workspaceMcp, currentOverrides] = isCloudSandbox
      ? [
          {
            exists: false,
            sourcePath: WORKSPACE_MCP_RELATIVE_PATH,
            servers: [] as McpServerConfig[],
            issues: []
          },
          {} as Record<string, ProjectMcpLocalOverride>
        ]
      : await Promise.all([
          this.loadWorkspaceMcp(workspaceRoot),
          this.getProjectMcpOverrides(workspaceRoot)
        ]);
    const projectById = new Map(workspaceMcp.servers.map((s) => [s.id, s]));
    const prevUserMcpById = new Map(current.mcpServers.map((s) => [s.id, s]));
    const currentMergedMcp = mergeProjectAndUserMcpServers(
      current.mcpServers,
      workspaceMcp.servers,
      currentOverrides
    );
    const prevMergedMcpById = new Map(currentMergedMcp.map((s) => [s.id, s]));

    const cloudValidationOpts = this.getCloudOneClickValidationOptions();
    if (isCloudSandbox && sanitizedPatch.mcpServers !== undefined) {
      if (
        hasDisallowedCloudMcpServers(sanitizedPatch.mcpServers, cloudValidationOpts) ||
        hasDisallowedCloudMcpServers(current.mcpServers, cloudValidationOpts)
      ) {
        throw new Error(CLOUD_CUSTOM_MCP_DISABLED_REASON);
      }
    }

    let nextUserMcpServers = current.mcpServers;
    let nextProjectOverrides: Record<string, ProjectMcpLocalOverride> = { ...currentOverrides };
    let nextMergedMcpServers = currentMergedMcp;

    if (sanitizedPatch.mcpServers !== undefined) {
      const restoredIncoming = sanitizedPatch.mcpServers.map((srv) =>
        restoreMaskedMcpSecrets(srv, prevMergedMcpById.get(srv.id))
      );
      const incomingUserList: McpServerConfig[] = [];
      const updatedOverrides: Record<string, ProjectMcpLocalOverride> = {};

      for (const srv of restoredIncoming) {
        const projectBase = projectById.get(srv.id);
        const existedInUser = prevUserMcpById.has(srv.id);
        if (projectBase && !existedInUser) {
          const computed = computeProjectMcpOverride(
            projectBase,
            srv,
            currentOverrides[srv.id]
          );
          if (computed) {
            updatedOverrides[srv.id] = computed;
          }
        } else {
          incomingUserList.push(stripProjectMcpTransientFields(srv));
        }
      }

      nextUserMcpServers = incomingUserList;
      nextProjectOverrides = updatedOverrides;
      nextMergedMcpServers = mergeProjectAndUserMcpServers(
        nextUserMcpServers,
        workspaceMcp.servers,
        nextProjectOverrides
      );
    }

    let nextDisabledSkillIds =
      sanitizedPatch.disabledSkillIds ?? current.disabledSkillIds;
    const nextPlugins = sanitizedPatch.plugins ?? current.plugins;

    let pluginSyncChanged = false;
    if (sanitizedPatch.plugins !== undefined) {
      if (isCloudSandbox) {
        const allowedCloudMcp = filterCloudAllowedMcpServers(
          nextMergedMcpServers,
          cloudValidationOpts
        );
        const allowedCloudIdSet = new Set(allowedCloudMcp.map((s) => s.id));
        const hasDisallowedPluginTarget = nextPlugins.some((pl) =>
          pl.mcpServerIds.some((id) => !allowedCloudIdSet.has(id))
        );
        if (hasDisallowedPluginTarget) {
          throw new Error(CLOUD_CUSTOM_MCP_DISABLED_REASON);
        }
        const pluginSynced = syncSettingsForPluginTransition(
          current.plugins,
          nextPlugins,
          allowedCloudMcp,
          nextDisabledSkillIds
        );
        const syncedAllowedById = new Map(pluginSynced.mcpServers.map((s) => [s.id, s]));
        nextMergedMcpServers = nextMergedMcpServers.map((s) => {
          const matched = syncedAllowedById.get(s.id);
          return matched ? { ...s, enabled: matched.enabled } : s;
        });
        nextDisabledSkillIds = pluginSynced.disabledSkillIds;
        pluginSyncChanged = pluginSynced.changedMcpOrSkills;

        nextUserMcpServers = nextUserMcpServers.map((u) => {
          const matched = syncedAllowedById.get(u.id);
          return matched ? { ...u, enabled: matched.enabled } : u;
        });
      } else {
        const pluginSynced = syncSettingsForPluginTransition(
          current.plugins,
          nextPlugins,
          nextMergedMcpServers,
          nextDisabledSkillIds
        );
        nextMergedMcpServers = pluginSynced.mcpServers;
        nextDisabledSkillIds = pluginSynced.disabledSkillIds;
        pluginSyncChanged = pluginSynced.changedMcpOrSkills;

        const syncedById = new Map(nextMergedMcpServers.map((s) => [s.id, s]));
        nextUserMcpServers = nextUserMcpServers.map((u) => {
          const matched = syncedById.get(u.id);
          return matched ? { ...u, enabled: matched.enabled } : u;
        });
        for (const [pid, projectBase] of projectById.entries()) {
          if (prevUserMcpById.has(pid)) continue;
          const matched = syncedById.get(pid);
          if (!matched) continue;
          const computed = computeProjectMcpOverride(
            projectBase,
            matched,
            nextProjectOverrides[pid]
          );
          if (computed) {
            nextProjectOverrides[pid] = computed;
          } else {
            delete nextProjectOverrides[pid];
          }
        }
      }
    }

    if (
      this.isCloudSandboxMcpPolicyActive() &&
      (sanitizedPatch.mcpServers !== undefined || sanitizedPatch.plugins !== undefined)
    ) {
      const serversToCheck =
        isCloudSandbox && sanitizedPatch.mcpServers === undefined
          ? filterCloudAllowedMcpServers(nextMergedMcpServers)
          : nextMergedMcpServers;
      for (const srv of serversToCheck) {
        if (!isCloudSandbox && !srv.enabled) continue;
        const prev = prevMergedMcpById.get(srv.id);
        const needsCheck =
          isCloudSandbox ||
          !prev ||
          !prev.enabled ||
          prev.transport !== srv.transport ||
          prev.command !== srv.command ||
          JSON.stringify(prev.args ?? []) !== JSON.stringify(srv.args ?? []) ||
          prev.url !== srv.url;
        if (!needsCheck) continue;
        const check = this.checkMcpSandboxPolicy(srv);
        if (!check.allowed) {
          throw new Error(check.reason ?? "MCP connector is blocked by organization sandbox policy.");
        }
      }
    }

    const mergedWorktreePreferences = {
      ...current.worktreePreferences,
      ...sanitizedPatch.worktreePreferences
    };
    const mergedAutoArchivePolicy =
      sanitizedPatch.autoArchivePolicy !== undefined || current.autoArchivePolicy !== undefined
        ? {
            enabled:
              sanitizedPatch.autoArchivePolicy?.enabled ??
              current.autoArchivePolicy?.enabled ??
              false,
            inactiveDays: normalizeAutoArchiveDays(
              sanitizedPatch.autoArchivePolicy?.inactiveDays ??
                current.autoArchivePolicy?.inactiveDays
            ),
            skipPinned:
              sanitizedPatch.autoArchivePolicy?.skipPinned ??
              current.autoArchivePolicy?.skipPinned ??
              true
          }
        : undefined;

    const mergedTracePolicy =
      sanitizedPatch.tracePolicy !== undefined || current.tracePolicy !== undefined
        ? (() => {
            const nextEnabled =
              sanitizedPatch.tracePolicy?.enabled ?? current.tracePolicy?.enabled ?? false;
            const prevEnabled = current.tracePolicy?.enabled ?? false;
            let nextEnabledAt: string | null | undefined =
              sanitizedPatch.tracePolicy?.enabledAt !== undefined
                ? sanitizedPatch.tracePolicy.enabledAt
                : current.tracePolicy?.enabledAt;
            if (nextEnabled && (!prevEnabled || !nextEnabledAt)) {
              nextEnabledAt = nowIso();
            } else if (!nextEnabled) {
              nextEnabledAt = null;
            }
            return normalizeTracePolicy(
              {
                ...current.tracePolicy,
                ...sanitizedPatch.tracePolicy,
                enabled: nextEnabled,
                enabledAt: nextEnabledAt
              },
              undefined
            );
          })()
        : undefined;

    const merged = normalizeHarnessSettings(
      {
        ...current,
        ...sanitizedPatch,
        toolPermissionRules: normalizeToolPermissionRules(
          sanitizedPatch.toolPermissionRules ?? current.toolPermissionRules
        ),
        providers: nextProviders,
        models: nextModels,
        mcpServers: nextUserMcpServers,
        workspaceMcpIssues: undefined,
        plugins: nextPlugins,
        disabledSkillIds: nextDisabledSkillIds,
        gateways: sanitizedPatch.gateways ?? current.gateways,
        worktreePreferences: mergedWorktreePreferences,
        autoArchivePolicy: mergedAutoArchivePolicy,
        tracePolicy: mergedTracePolicy
      },
      this.defaultSettings
    );
    const stringListChanged = (a: readonly string[], b: readonly string[]): boolean =>
      a.length !== b.length || a.some((val, idx) => val !== b[idx]);
    const compactionConfigChanged =
      (sanitizedPatch.autocompactThresholdRatio !== undefined &&
        merged.autocompactThresholdRatio !== current.autocompactThresholdRatio) ||
      (sanitizedPatch.autocompactBufferRatio !== undefined &&
        merged.autocompactBufferRatio !== current.autocompactBufferRatio);
    const toolRulesChanged =
      sanitizedPatch.toolPermissionRules !== undefined &&
      JSON.stringify(merged.toolPermissionRules) !==
        JSON.stringify(normalizeToolPermissionRules(current.toolPermissionRules));
    const contextAffectingChanged =
      compactionConfigChanged ||
      toolRulesChanged ||
      sanitizedPatch.providers !== undefined ||
      sanitizedPatch.models !== undefined ||
      sanitizedPatch.activeModelId !== undefined ||
      sanitizedPatch.systemInstructions !== undefined ||
      sanitizedPatch.mcpServers !== undefined ||
      sanitizedPatch.plugins !== undefined ||
      pluginSyncChanged ||
      stringListChanged(merged.disabledSkillIds, current.disabledSkillIds) ||
      stringListChanged(merged.disabledMemoryPaths, current.disabledMemoryPaths);

    if (contextAffectingChanged) {
      this.activeAgents.clear();
    }
    if (sanitizedPatch.mcpServers !== undefined || sanitizedPatch.plugins !== undefined) {
      const nextMcpById = new Map(merged.mcpServers.map((s) => [s.id, s]));
      for (const prevSrv of current.mcpServers) {
        const nextSrv = nextMcpById.get(prevSrv.id);
        if (
          !nextSrv ||
          !nextSrv.enabled ||
          nextSrv.transport !== prevSrv.transport ||
          nextSrv.command !== prevSrv.command ||
          nextSrv.url !== prevSrv.url ||
          JSON.stringify(nextSrv.args ?? []) !== JSON.stringify(prevSrv.args ?? []) ||
          JSON.stringify(nextSrv.env ?? {}) !== JSON.stringify(prevSrv.env ?? {}) ||
          JSON.stringify(nextSrv.headers ?? {}) !== JSON.stringify(prevSrv.headers ?? {})
        ) {
          this.mcpCapabilitiesCache.delete(prevSrv.id);
        }
      }
      for (const srv of merged.mcpServers) {
        if (!srv.enabled) {
          this.mcpCapabilitiesCache.delete(srv.id);
        }
      }
    }
    const persisted = await this.driver.persistence.settings.save(merged);
    if (!isCloudSandbox && (sanitizedPatch.mcpServers !== undefined || sanitizedPatch.plugins !== undefined)) {
      await this.saveProjectMcpOverrides(workspaceRoot, nextProjectOverrides);
    }
    if (persisted.autoArchivePolicy?.enabled) {
      await this.applyAutoArchivePolicy(persisted).catch(() => []);
    }
    const effective = await this.mergeWorkspaceMcpIntoSettings(
      this.buildManagedCatalogSettings(persisted),
      workspaceRoot
    );
    if (contextAffectingChanged) {
      await this.refreshSessionContextSnapshots(effective);
    }
    return this.redactSettingsForClient(effective);
  }

  /**
   * 启停指定 MCP 连接器，联动校验云沙箱 MCP 安全策略并刷新上下文快照。
   * @author ding.shichen
   */
  async toggleMcpServer(id: string, enabled: boolean): Promise<McpServerConfig> {
    const raw = await this.getRawSettings();
    const cloudValidationOpts = this.getCloudOneClickValidationOptions();
    if (
      this.isCloudManagedSandbox() &&
      hasDisallowedCloudMcpServers(raw.mcpServers, cloudValidationOpts)
    ) {
      throw new Error(CLOUD_CUSTOM_MCP_DISABLED_REASON);
    }
    const target = raw.mcpServers.find((s) => s.id === id);
    if (!target) {
      if (this.isCloudManagedSandbox()) {
        throw new Error(CLOUD_CUSTOM_MCP_DISABLED_REASON);
      }
      throw new Error(`MCP server not found: ${id}`);
    }
    if (this.isCloudManagedSandbox() && !isCloudOneClickMcpServer(target, cloudValidationOpts)) {
      throw new Error(CLOUD_CUSTOM_MCP_DISABLED_REASON);
    }
    const nextServers = raw.mcpServers.map((s) =>
      s.id === id ? { ...s, enabled } : s
    );
    const updated = await this.updateSettings({ mcpServers: nextServers });
    return updated.mcpServers.find((s) => s.id === id)!;
  }

  /**
   * 测试单个 MCP 连接器连通性并刷新其工具数量与上下文资产缓存。
   * @author ding.shichen
   */
  async testMcpServer(input: {
    id?: string;
    server?: McpServerConfig;
  }): Promise<McpTestResult> {
    const raw = await this.getRawSettings();
    const isCloudSandbox = this.isCloudManagedSandbox();
    const cloudValidationOpts = isCloudSandbox ? this.getCloudOneClickValidationOptions() : undefined;
    const persistedExistingById = input.id
      ? raw.mcpServers.find((s) => s.id === input.id)
      : undefined;
    const existingById =
      persistedExistingById ??
      (isCloudSandbox && input.id
        ? this.managedContext?.cloudConnections?.find((s) => s.id === input.id)
        : undefined);
    const target = input.server
      ? restoreMaskedMcpSecrets(
          input.server,
          raw.mcpServers.find(
            (s) => s.id === input.server!.id || (input.id && s.id === input.id)
          )
        )
      : existingById;

    if (isCloudSandbox) {
      if (
        hasDisallowedCloudMcpServers(raw.mcpServers, cloudValidationOpts) ||
        !target ||
        !isCloudOneClickMcpServer(target, cloudValidationOpts)
      ) {
        return {
          ok: false,
          latencyMs: 0,
          toolCount: 0,
          tools: [],
          error: CLOUD_CUSTOM_MCP_DISABLED_REASON,
          testedAt: nowIso()
        };
      }
    }

    if (!target) {
      throw new Error(`MCP server not found: ${input.id ?? ""}`);
    }

    const policyCheck = this.checkMcpSandboxPolicy(target);
    if (!policyCheck.allowed) {
      return {
        ok: false,
        latencyMs: 0,
        toolCount: 0,
        tools: [],
        error: policyCheck.reason,
        testedAt: nowIso()
      };
    }

    const { result: rawResult, assets } = await this.mcpManager.testConnectionWithAssets(target, 15_000, {
      resolveOAuthHeader: (srv) => this.resolveMcpOAuthHeader(srv)
    });
    let result = rawResult;
    if (
      !result.ok &&
      isCloudSandbox &&
      isCloudOneClickMcpServer(target, cloudValidationOpts) &&
      this.isAuthFailureError(result.error ?? "")
    ) {
      await this.reportCloudConnectionExpired(
        target.id,
        result.error ?? "",
        this.managedContext
      ).catch(() => {});
      result = {
        ...result,
        error: `${target.name} 授权已失效，请在设置中重新连接。`
      };
    }
    if (result.ok) {
      this.mcpAssetsCache.set(target.id, assets);
      this.mcpCapabilitiesCache.set(target.id, {
        serverId: target.id,
        serverName: target.name,
        enabled: target.enabled,
        resources: result.resources ?? [],
        prompts: result.prompts ?? [],
        ...(result.resourcesError ? { resourcesError: result.resourcesError } : {}),
        ...(result.promptsError ? { promptsError: result.promptsError } : {}),
        discoveredAt: result.testedAt
      });
    }

    if (!input.server && persistedExistingById) {
      const nextServers = raw.mcpServers.map((srv) =>
        srv.id === persistedExistingById.id
          ? {
              ...srv,
              toolCount: result.ok ? result.toolCount : srv.toolCount,
              ...(result.ok && result.resourceCount !== undefined
                ? { resourceCount: result.resourceCount }
                : {}),
              ...(result.ok && result.promptCount !== undefined
                ? { promptCount: result.promptCount }
                : {}),
              lastTestedAt: result.testedAt,
              lastTestStatus: result.ok ? ("ok" as const) : ("error" as const),
              lastTestError: result.ok ? undefined : result.error
            }
          : srv
      );
      const updated = await this.updateSettings({ mcpServers: nextServers });
      const refreshedServer = updated.mcpServers.find((s) => s.id === persistedExistingById.id);
      return {
        ...result,
        server: refreshedServer
      };
    }

    return result;
  }

  private resolveMcpServerForRpc(
    raw: HarnessSettings,
    serverId: string,
    requireEnabled = false
  ): { server: McpServerConfig; policyError?: string } {
    const isCloudSandbox = this.isCloudManagedSandbox();
    const cloudValidationOpts = this.getCloudOneClickValidationOptions();
    if (isCloudSandbox && hasDisallowedCloudMcpServers(raw.mcpServers, cloudValidationOpts)) {
      throw new Error(CLOUD_CUSTOM_MCP_DISABLED_REASON);
    }
    const target = raw.mcpServers.find((s) => s.id === serverId);
    if (!target) {
      if (isCloudSandbox) {
        throw new Error(CLOUD_CUSTOM_MCP_DISABLED_REASON);
      }
      throw new Error(`MCP 连接器不存在：${serverId}`);
    }
    if (isCloudSandbox && !isCloudOneClickMcpServer(target, cloudValidationOpts)) {
      throw new Error(CLOUD_CUSTOM_MCP_DISABLED_REASON);
    }
    if (requireEnabled && !target.enabled) {
      throw new Error(`MCP 连接器「${target.name}」已停用。`);
    }
    const policyCheck = this.checkMcpSandboxPolicy(target);
    if (!policyCheck.allowed) {
      return {
        server: target,
        policyError: policyCheck.reason ?? "当前连接器不符合组织沙箱安全策略。"
      };
    }
    return { server: target };
  }

  /**
   * 发现或读取已配置 MCP 连接器的 Resources 与 Prompts 能力快照（遵循沙箱策略并保留单连接器隔离）。
   * @author ding.shichen
   */
  async listMcpCapabilities(input?: {
    serverId?: string;
    refresh?: boolean;
  }): Promise<McpServerCapabilitiesSnapshot[]> {
    const raw = await this.getRawSettings();
    if (
      this.isCloudManagedSandbox() &&
      hasDisallowedCloudMcpServers(raw.mcpServers, this.getCloudOneClickValidationOptions())
    ) {
      throw new Error(CLOUD_CUSTOM_MCP_DISABLED_REASON);
    }
    const targets = input?.serverId
      ? [this.resolveMcpServerForRpc(raw, input.serverId).server]
      : raw.mcpServers;

    return Promise.all(
      targets.map(async (srv): Promise<McpServerCapabilitiesSnapshot> => {
        if (!srv.enabled) {
          return {
            serverId: srv.id,
            serverName: srv.name,
            enabled: false,
            resources: [],
            prompts: [],
            discoveredAt: nowIso()
          };
        }
        const policyCheck = this.checkMcpSandboxPolicy(srv);
        if (!policyCheck.allowed) {
          return {
            serverId: srv.id,
            serverName: srv.name,
            enabled: srv.enabled,
            resources: [],
            prompts: [],
            error: policyCheck.reason,
            discoveredAt: nowIso()
          };
        }
        const cached = !input?.refresh ? this.mcpCapabilitiesCache.get(srv.id) : undefined;
        if (cached) {
          return {
            ...cached,
            serverName: srv.name,
            enabled: srv.enabled
          };
        }
        const snapshot = await this.mcpManager.discoverServerCapabilities(srv, 15_000, {
          resolveOAuthHeader: (s) => this.resolveMcpOAuthHeader(s)
        });
        if (!snapshot.error) {
          this.mcpCapabilitiesCache.set(srv.id, snapshot);
        }
        return snapshot;
      })
    );
  }

  /**
   * 通过已启用且策略允许的 MCP 连接器读取指定 Resource 内容。
   * @author ding.shichen
   */
  async readMcpResource(input: {
    serverId: string;
    uri: string;
  }): Promise<{
    serverId: string;
    serverName: string;
    uri: string;
    contents: McpResourceContentBlock[];
  }> {
    const raw = await this.getRawSettings();
    const { server, policyError } = this.resolveMcpServerForRpc(raw, input.serverId, true);
    if (policyError) {
      throw new Error(policyError);
    }
    return this.mcpManager.readServerResource(server, input.uri, 15_000, {
      resolveOAuthHeader: (s) => this.resolveMcpOAuthHeader(s)
    });
  }

  /**
   * 通过已启用且策略允许的 MCP 连接器获取并渲染指定 Prompt 模板。
   * @author ding.shichen
   */
  async getMcpPrompt(input: {
    serverId: string;
    name: string;
    arguments?: Record<string, string>;
  }): Promise<McpPromptResult> {
    const raw = await this.getRawSettings();
    const { server, policyError } = this.resolveMcpServerForRpc(raw, input.serverId, true);
    if (policyError) {
      throw new Error(policyError);
    }
    return this.mcpManager.getServerPrompt(server, input.name, input.arguments, 15_000, {
      resolveOAuthHeader: (s) => this.resolveMcpOAuthHeader(s)
    });
  }

  /**
   * 列出当前工作区可用技能，并按设置中的禁用列表标注启停状态。
   * @author ding.shichen
   */
  async listSkills(workspaceRoot = this.driver.fs.getRootPath()): Promise<SkillSummary[]> {
    const [settings, discovered] = await Promise.all([
      this.getRawSettings(),
      this.driver.env.listSkills(workspaceRoot)
    ]);
    const disabledSet = new Set(settings.disabledSkillIds ?? []);
    return discovered.map((skill) => ({
      ...skill,
      scope: skill.scope ?? "project",
      enabled: skill.enabled !== false && !disabledSet.has(skill.id)
    }));
  }

  /**
   * 安全读取指定技能的 SKILL.md 内容用于前端详情预览。
   * @author ding.shichen
   */
  async readSkillFile(input: {
    id?: string;
    path?: string;
  }): Promise<{ id: string; path: string; content: string; allowedTools?: string[] }> {
    if (!this.driver.env.readSkillFile) {
      throw new Error("Reading skill files is not supported by the active driver.");
    }
    const workspaceRoot = this.driver.fs.getRootPath();
    const rawTarget = input.path?.trim() || input.id?.trim() || "";
    if (!rawTarget || rawTarget.includes("\0") || rawTarget.includes("\\")) {
      throw new Error("Invalid skill identifier or path.");
    }
    const trimmed = rawTarget.replace(/^\/+/, "");
    const withoutPrefix = trimmed.startsWith("skills/") ? trimmed.slice("skills/".length) : trimmed;
    const segments = withoutPrefix.split("/").filter(Boolean);
    if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
      throw new Error("Path traversal is not allowed in skill paths.");
    }
    const skillId = segments[0]!;
    const virtualPath = segments.length === 1 ? `/skills/${skillId}/SKILL.md` : `/skills/${segments.join("/")}`;
    const content = await this.driver.env.readSkillFile(workspaceRoot, virtualPath);
    if (content === null) {
      throw new Error(`Skill file not found: ${virtualPath}`);
    }
    const isSkillManifest =
      segments.length === 1 || segments[segments.length - 1] === "SKILL.md";
    const allowedTools = isSkillManifest
      ? parseSkillFrontmatterAllowedTools(content)
      : undefined;
    return {
      id: skillId,
      path: virtualPath,
      content,
      ...(allowedTools && allowedTools.length > 0 ? { allowedTools } : {})
    };
  }

  /**
   * 切换指定技能的启用/禁用状态，并立即刷新活跃会话上下文快照。
   * @author ding.shichen
   */
  async toggleSkill(id: string, enabled: boolean): Promise<SkillSummary> {
    const discovered = await this.driver.env.listSkills(this.driver.fs.getRootPath());
    const target = discovered.find((item) => item.id === id);
    if (!target) {
      throw new Error(`Skill not found: ${id}`);
    }
    const settings = await this.getRawSettings();
    const nextDisabled = new Set(settings.disabledSkillIds ?? []);
    if (enabled) {
      nextDisabled.delete(id);
    } else {
      nextDisabled.add(id);
    }
    await this.updateSettings({ disabledSkillIds: Array.from(nextDisabled) });
    return {
      ...target,
      scope: target.scope ?? "project",
      enabled
    };
  }

  /**
   * 在指定作用域创建或编辑技能的 SKILL.md，清除 Agent 缓存并同步刷新上下文快照。
   * @author ding.shichen
   */
  async writeSkill(input: {
    id: string;
    scope?: AssetScope;
    content: string;
    mode?: "create" | "edit";
  }): Promise<SkillSummary> {
    if (!this.driver.env.writeSkillFile) {
      throw new Error("当前驱动不支持创建或编辑技能。");
    }
    const saved = await this.driver.env.writeSkillFile(this.driver.fs.getRootPath(), {
      id: input.id,
      scope: input.scope ?? "project",
      content: input.content,
      mode: input.mode
    });
    const settings = await this.getRawSettings();
    const enabled = !(settings.disabledSkillIds ?? []).includes(saved.id);
    this.activeAgents.clear();
    await this.refreshSessionContextSnapshots(settings);
    return {
      ...saved,
      scope: saved.scope ?? input.scope ?? "project",
      enabled
    };
  }

  /**
   * 在指定作用域导入包含 SKILL.md 的本地技能目录，清除 Agent 缓存并同步刷新上下文快照。
   * @author ding.shichen
   */
  async importSkill(input: {
    id: string;
    scope?: AssetScope;
    files: SkillImportFileEntry[];
    overwrite?: boolean;
  }): Promise<SkillSummary> {
    if (!this.driver.env.writeSkillFile) {
      throw new Error("当前驱动不支持导入技能目录。");
    }
    const saved = await this.driver.env.writeSkillFile(this.driver.fs.getRootPath(), {
      id: input.id,
      scope: input.scope ?? "project",
      files: input.files,
      overwrite: input.overwrite
    });
    const settings = await this.getRawSettings();
    const enabled = !(settings.disabledSkillIds ?? []).includes(saved.id);
    this.activeAgents.clear();
    await this.refreshSessionContextSnapshots(settings);
    return {
      ...saved,
      scope: saved.scope ?? input.scope ?? "project",
      enabled
    };
  }

  /**
   * 列出当前工作区与全局记忆文件，并按设置中的禁用列表标注启停状态。
   * @author ding.shichen
   */
  async listMemoryFiles(workspaceRoot = this.driver.fs.getRootPath()): Promise<MemoryFileSummary[]> {
    const [settings, discovered] = await Promise.all([
      this.getRawSettings(),
      this.driver.env.listMemoryFiles(workspaceRoot)
    ]);
    const disabledSet = new Set(settings.disabledMemoryPaths ?? []);
    return discovered.map((mem) => ({
      ...mem,
      scope: mem.scope ?? "project",
      enabled: mem.enabled !== false && !disabledSet.has(mem.path)
    }));
  }

  /**
   * 读取指定虚拟记忆文件的完整正文及元数据（遵循宿主路径边界校验）。
   * @author ding.shichen
   */
  async readMemoryFile(memoryPath: string): Promise<{
    path: string;
    title: string;
    scope: "project" | "global";
    enabled: boolean;
    content: string;
    tokensEstimate: number;
    updatedAt?: string;
  }> {
    if (!this.driver.env.readMemoryFile) {
      throw new Error("Reading memory files is not supported by the active driver.");
    }
    const workspaceRoot = this.driver.fs.getRootPath();
    const [content, items] = await Promise.all([
      this.driver.env.readMemoryFile(workspaceRoot, memoryPath),
      this.listMemoryFiles(workspaceRoot)
    ]);
    if (content === null) {
      throw new Error(`Memory file not found or access denied: ${memoryPath}`);
    }
    const meta = items.find((item) => item.path === memoryPath);
    return {
      path: meta?.path ?? memoryPath,
      title: meta?.title ?? memoryPath,
      scope: meta?.scope ?? "project",
      enabled: meta?.enabled ?? true,
      content,
      tokensEstimate: meta?.tokensEstimate ?? (content ? Math.max(1, Math.ceil(content.length / 4)) : 0),
      updatedAt: meta?.updatedAt
    };
  }

  /**
   * 在线编辑并安全保存指定记忆文件，随后清除 Agent 缓存并同步刷新白盒上下文遥测。
   * @author ding.shichen
   */
  async writeMemoryFile(memoryPath: string, content: string): Promise<MemoryFileSummary> {
    if (!this.driver.env.writeMemoryFile) {
      throw new Error("Writing memory files is not supported by the active driver.");
    }
    const saved = await this.driver.env.writeMemoryFile(
      this.driver.fs.getRootPath(),
      memoryPath,
      content
    );
    const settings = await this.getRawSettings();
    const enabled = !(settings.disabledMemoryPaths ?? []).includes(saved.path);
    this.activeAgents.clear();
    await this.refreshSessionContextSnapshots(settings);
    return {
      ...saved,
      scope: saved.scope ?? "project",
      enabled
    };
  }

  /**
   * 切换指定记忆文件的启用/禁用状态，并立即同步活跃会话上下文快照。
   * @author ding.shichen
   */
  async toggleMemoryFile(memoryPath: string, enabled: boolean): Promise<MemoryFileSummary> {
    const discovered = await this.driver.env.listMemoryFiles(this.driver.fs.getRootPath());
    const target = discovered.find((item) => item.path === memoryPath);
    if (!target) {
      throw new Error(`Memory file not found: ${memoryPath}`);
    }
    const settings = await this.getRawSettings();
    const nextDisabled = new Set(settings.disabledMemoryPaths ?? []);
    if (enabled) {
      nextDisabled.delete(memoryPath);
    } else {
      nextDisabled.add(memoryPath);
    }
    await this.updateSettings({ disabledMemoryPaths: Array.from(nextDisabled) });
    return {
      ...target,
      scope: target.scope ?? "project",
      enabled
    };
  }

  async fetchProviderModels(input: {
    providerId?: string;
    type?: LlmProviderId;
    baseUrl?: string;
    apiKey?: string;
    apiKeyEnv?: string;
  }): Promise<{ models: DiscoveredModel[] }> {
    if (this.managedContext?.managed && !this.allowsLocalCustomProviders()) {
      throw new Error("Fetching custom provider models is disabled in cloud sandbox mode.");
    }

    const settings = await this.getRawSettings();
    const existing = input.providerId
      ? settings.providers.find((p) => p.id === input.providerId)
      : undefined;

    if (input.providerId && !existing && !input.type) {
      throw new Error(`Provider not found: ${input.providerId}`);
    }
    if (existing?.managed) {
      throw new Error("Cannot fetch models directly for an organization-managed provider.");
    }

    const type = input.type ?? existing?.type;
    if (!type) {
      throw new Error("Provider type is required to fetch models");
    }

    const models = await fetchProviderModels(
      {
        type,
        baseUrl: input.baseUrl ?? existing?.baseUrl,
        apiKey: input.apiKey ?? existing?.apiKey,
        apiKeyEnv: input.apiKeyEnv ?? existing?.apiKeyEnv
      },
      this.modelFactoryOptions
    );
    const catalog = await this.loadLocalModelCatalog();
    return { models: enrichDiscoveredModels(models, catalog.entries, type) };
  }

  private async loadLocalModelCatalog(): Promise<{
    entries: ModelCatalogEntry[];
    syncStatus: ModelCatalogSyncStatus;
  }> {
    const cached = await this.driver.persistence.kvStore
      .get(["system", "model_catalog"], "cache")
      .catch(() => null);
    if (cached?.value && Array.isArray(cached.value.entries)) {
      const entries = cached.value.entries as ModelCatalogEntry[];
      const syncStatus = (cached.value.syncStatus as ModelCatalogSyncStatus | undefined) ?? {
        lastSyncedAt: cached.updatedAt ?? null,
        status: "ok",
        totalModels: entries.length,
        sources: []
      };
      if (entries.length > 0) {
        return { entries, syncStatus };
      }
    }
    return {
      entries: BUILTIN_MODEL_CATALOG,
      syncStatus: {
        lastSyncedAt: null,
        status: "idle",
        totalModels: BUILTIN_MODEL_CATALOG.length,
        sources: []
      }
    };
  }

  async listModelCatalog(query?: ModelCatalogListQuery): Promise<ModelCatalogResponse> {
    const { entries, syncStatus } = await this.loadLocalModelCatalog();
    return queryModelCatalog(entries, query, syncStatus);
  }

  async syncModelCatalog(): Promise<{ syncStatus: ModelCatalogSyncStatus; total: number }> {
    const { entries, syncStatus } = await fetchExternalModelCatalog({
      fetchImpl: this.modelFactoryOptions.fetchImpl
    });
    await this.driver.persistence.kvStore.put(["system", "model_catalog"], "cache", {
      entries,
      syncStatus
    });
    return { syncStatus, total: entries.length };
  }

  async matchModelCatalog(input: {
    modelKey: string;
    providerType?: LlmProviderId;
    limit?: number;
  }): Promise<{ matches: ModelCatalogMatchResult[] }> {
    const { entries } = await this.loadLocalModelCatalog();
    return {
      matches: matchCatalogModels(entries, input.modelKey, input.providerType, input.limit ?? 5)
    };
  }

  private resolveFsForRoot(workspaceRoot?: string): IFileSystemDriver {
    const targetRoot = workspaceRoot?.trim() || this.driver.fs.getRootPath();
    if (targetRoot && this.driver.fs.withRootPath) {
      return this.driver.fs.withRootPath(targetRoot);
    }
    return this.driver.fs;
  }

  async createSession(input: {
    id?: string;
    title?: string;
    workspaceRoot?: string;
    permissionMode?: PermissionMode;
    modelId?: string;
    reasoningEffort?: ReasoningEffort;
    groupId?: string;
    useWorktree?: boolean;
    worktreeBranch?: string;
    isEphemeral?: boolean;
  } = {}): Promise<SessionSummary> {
    const settings = await this.getRawSettings();
    const now = nowIso();
    const isEphemeral = Boolean(input.isEphemeral);
    const baseWorkspaceRoot = input.workspaceRoot ?? this.driver.fs.getRootPath();

    if (!isEphemeral && input.groupId) {
      const group = await this.driver.persistence.sessionGroups.get(input.groupId);
      if (!group) {
        throw new Error(`Session group not found: ${input.groupId}`);
      }
    }

    if (input.permissionMode) {
      this.assertPermissionModeAllowed(input.permissionMode);
    }

    const requestedId = input.id?.trim();
    if (
      requestedId !== undefined &&
      (!requestedId ||
        requestedId.length > 128 ||
        requestedId === "." ||
        requestedId === ".." ||
        !/^[a-zA-Z0-9._-]+$/.test(requestedId))
    ) {
      throw new Error("无效的会话标识。");
    }
    const sessionId = requestedId || createId("sess");
    let worktreeInfo: SessionWorktreeInfo | undefined;
    let resolvedWorkspaceRoot = baseWorkspaceRoot;

    if (!isEphemeral && input.useWorktree) {
      if (!this.driver.env.createGitWorktree) {
        throw new Error("当前运行驱动不支持创建独立 Git Worktree。");
      }
      worktreeInfo = await this.driver.env.createGitWorktree({
        workspaceRoot: baseWorkspaceRoot,
        sessionId,
        title: input.title?.trim(),
        branchPrefix: settings.worktreePreferences?.worktreeBranchPrefix,
        branchName: input.worktreeBranch
      });
      resolvedWorkspaceRoot = worktreeInfo.path;
    } else if (baseWorkspaceRoot && baseWorkspaceRoot !== this.driver.fs.getRootPath()) {
      await this.driver.fs.setRootPath(baseWorkspaceRoot);
      resolvedWorkspaceRoot = this.driver.fs.getRootPath();
    }

    const summary: SessionSummary = {
      id: sessionId,
      title: input.title?.trim() || (isEphemeral ? "临时对话" : "新对话"),
      status: "idle",
      permissionMode: normalizePermissionMode(input.permissionMode ?? settings.permissionMode),
      workspaceRoot: resolvedWorkspaceRoot,
      modelId: (input.modelId || settings.activeModelId) || undefined,
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
      lastSeq: 0,
      isUnread: false,
      isPinned: false,
      isArchived: false,
      ...(isEphemeral ? { isEphemeral: true } : {}),
      ...(!isEphemeral && input.groupId ? { groupId: input.groupId } : {}),
      ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
      createdAt: now,
      updatedAt: now
    };
    try {
      return await this.driver.persistence.sessions.create(summary);
    } catch (err) {
      if (worktreeInfo && this.driver.env.removeGitWorktree) {
        await this.driver.env
          .removeGitWorktree({ worktree: worktreeInfo, force: true, deleteBranch: true })
          .catch(() => {});
      }
      throw err;
    }
  }

  /**
   * 对超过无活动天数的普通历史会话自动应用归档策略，返回本次归档的会话 ID 列表。
   * @author ding.shichen
   */
  async applyAutoArchivePolicy(
    explicitSettings?: HarnessSettings,
    nowMs: number = Date.now()
  ): Promise<string[]> {
    const settings = explicitSettings ?? (await this.getRawSettings());
    const policy = settings.autoArchivePolicy;
    if (!policy?.enabled) return [];

    const allSessions = await this.driver.persistence.sessions.list();
    const archivedIds: string[] = [];
    for (const s of allSessions) {
      if (!shouldAutoArchiveSession(s, policy, nowMs)) continue;
      try {
        await this.driver.persistence.sessions.update(s.id, { isArchived: true });
        archivedIds.push(s.id);
      } catch {
        // 忽略并发删除导致的单条归档异常
      }
    }
    return archivedIds;
  }

  /**
   * 立即执行一次历史会话自动归档评估并返回归档数量与受影响会话 ID。
   * @author ding.shichen
   */
  async runAutoArchive(): Promise<{ archivedCount: number; archivedSessionIds: string[] }> {
    const archivedSessionIds = await this.applyAutoArchivePolicy();
    return {
      archivedCount: archivedSessionIds.length,
      archivedSessionIds
    };
  }

  /**
   * 将指定会话完整对话记录、工具调用摘要与 Artifact 索引导出为 UTF-8 Markdown 或结构化 JSON。
   * @author ding.shichen
   */
  async exportSession(input: {
    sessionId: string;
    format: SessionExportFormat;
  }): Promise<SessionExportResult> {
    const detail = await this.getSessionDetail(input.sessionId, 0);
    return formatSessionExport(detail, input.format);
  }

  /**
   * 清理当前持久化实例中遗留的全部企业合规临时会话及其事件、搜索索引与检查点历史。
   * @author ding.shichen
   */
  async purgeEphemeralSessions(): Promise<number> {
    const all = await this.driver.persistence.sessions.list();
    const ephemeralIds = all.filter((s) => s.isEphemeral).map((s) => s.id);
    for (const sid of ephemeralIds) {
      this.deletedSessionIds.add(sid);
      this.activeAgents.delete(sid);
      this.sessionReadTrackers.delete(sid);
      this.sessionAllowedTools.delete(sid);
      this.sessionApprovalCaches.delete(sid);
      this.sessionLivePermissionModes.delete(sid);
      this.pendingInterrupts.delete(sid);
      this.sessionControllers.delete(sid);
      this.resolvedControlLookups.delete(sid);
      await this.deleteCheckpointerThread(sid);
      await this.driver.persistence.sessions.delete(sid).catch(() => false);
    }
    const repoPurged = (await this.driver.persistence.sessions.purgeEphemeral?.()) ?? 0;
    return Math.max(ephemeralIds.length, repoPurged);
  }

  private async deleteCheckpointerThread(sessionId: string): Promise<void> {
    const checkpointer =
      (this.driver.persistence.checkpointer as
        | (BaseCheckpointSaver & { deleteThread?: (threadId: string) => Promise<void> })
        | undefined) ?? this.fallbackCheckpointer;
    if (checkpointer && typeof checkpointer.deleteThread === "function") {
      await checkpointer.deleteThread(sessionId).catch(() => {});
    }
  }

  private async resolveSessionControl(
    sessionId: string,
    prefetchedEvents?: readonly HarnessEventEnvelope[]
  ): Promise<SessionControlState | undefined> {
    const cached = this.sessionControllers.get(sessionId);
    if (cached) return cached;
    if (!prefetchedEvents && this.resolvedControlLookups.has(sessionId)) {
      return undefined;
    }
    const events = prefetchedEvents ?? (await this.driver.persistence.events.readAfter(sessionId, 0));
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

  private async enrichSessionSummary(
    session: SessionSummary,
    prefetchedEvents?: readonly HarnessEventEnvelope[]
  ): Promise<SessionSummary> {
    let status = session.status;
    if (this.startingRuns.has(session.id) || this.activeAbortControllers.has(session.id)) {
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

  private async assertAndMaybeClaimControl(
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
      const allowRemoteControl = await this.resolveDefaultAllowRemoteControl();
      const nextControl: SessionControlState = {
        controllerClientId: trimmedClientId,
        ...(trimmedLabel ? { controllerDeviceLabel: trimmedLabel } : {}),
        controlledAt: nowIso(),
        controlEpoch: 1,
        allowRemoteControl
      };
      this.sessionControllers.set(session.id, nextControl);
      this.resolvedControlLookups.add(session.id);
      await this.emitEvent(session.id, createId("ctrl"), {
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

    if ((options.allowAutoClaimWhenIdle && session.status === "idle") || canAutoClaimAwaitingTakeover) {
      const nextControl: SessionControlState = {
        controllerClientId: trimmedClientId,
        ...(trimmedLabel ? { controllerDeviceLabel: trimmedLabel } : {}),
        controlledAt: nowIso(),
        controlEpoch: currentControl.controlEpoch + 1,
        allowRemoteControl: currentControl.allowRemoteControl
      };
      this.sessionControllers.set(session.id, nextControl);
      await this.emitEvent(session.id, createId("ctrl"), {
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

  private async ensurePendingInterrupt(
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

    const allowRemoteControl = prev?.allowRemoteControl ?? (await this.resolveDefaultAllowRemoteControl());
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
    await this.emitEvent(input.sessionId, runId, {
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
    await this.flushEmits(input.sessionId);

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

  async listSessions(): Promise<SessionSummary[]> {
    await this.applyAutoArchivePolicy().catch(() => []);
    const list = await this.driver.persistence.sessions.list();
    const visible = list.filter((s) => !s.isEphemeral);
    return Promise.all(visible.map((s) => this.enrichSessionSummary(s)));
  }

  /**
   * 全文检索当前工作区/持久化实例内的历史会话标题、消息正文、工具输出与 Artifact 内容。
   * 优先走驱动层 SQLite FTS5 原生检索，未实现的内存驱动自动回退至事件流检索。
   * @author ding.shichen
   */
  async searchSessions(params: SessionSearchParams): Promise<SessionSearchResponse> {
    if (this.driver.persistence.searchSessions) {
      return this.driver.persistence.searchSessions(params);
    }

    const sessions = (await this.driver.persistence.sessions.list()).filter(
      (s) => !s.isEphemeral
    );
    const docs: SearchableSessionDoc[] = [];
    for (const session of sessions) {
      if (params.includeArchived === false && session.isArchived) continue;
      if (params.groupId !== undefined && session.groupId !== params.groupId) continue;
      if (params.workspaceRoot && session.workspaceRoot !== params.workspaceRoot) continue;
      const events = await this.driver.persistence.events.readAfter(session.id, 0);
      for (const rec of extractSearchDocsFromSessionEvents(session, events)) {
        docs.push({ ...rec, session });
      }
    }
    return aggregateSessionSearchHits(docs, params);
  }

  /**
   * 更新会话标题、未读、置顶、归档或所属分组等元数据，保持时间轴 updatedAt 稳定。
   * @author ding.shichen
   */
  async updateSession(input: {
    sessionId: string;
    title?: string;
    isUnread?: boolean;
    isPinned?: boolean;
    isArchived?: boolean;
    groupId?: string | null;
  }): Promise<SessionSummary> {
    const session = await this.driver.persistence.sessions.get(input.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }
    if (
      session.isEphemeral &&
      (input.isPinned === true ||
        input.isArchived === true ||
        (typeof input.groupId === "string" && input.groupId.length > 0))
    ) {
      throw new Error("临时会话不支持置顶、归档或移动到分组。");
    }
    let nextTitle: string | undefined;
    if (input.title !== undefined) {
      const trimmed = input.title.trim();
      if (!trimmed) {
        throw new Error("Session title cannot be empty");
      }
      nextTitle = trimmed;
    }
    if (typeof input.groupId === "string" && input.groupId.length > 0) {
      const group = await this.driver.persistence.sessionGroups.get(input.groupId);
      if (!group) {
        throw new Error(`Session group not found: ${input.groupId}`);
      }
    }
    const unarchiving = Boolean(session.isArchived) && input.isArchived === false;
    const groupChanged =
      !session.isEphemeral &&
      input.groupId !== undefined &&
      (input.groupId || undefined) !== session.groupId;
    const updated = await this.driver.persistence.sessions.update(input.sessionId, {
      ...(nextTitle !== undefined ? { title: nextTitle } : {}),
      ...(input.isUnread !== undefined ? { isUnread: input.isUnread } : {}),
      ...(input.isPinned !== undefined ? { isPinned: input.isPinned } : {}),
      ...(input.isArchived !== undefined ? { isArchived: input.isArchived } : {}),
      ...(!session.isEphemeral && input.groupId !== undefined ? { groupId: input.groupId } : {}),
      ...(unarchiving ? { updatedAt: nowIso() } : {})
    });
    if (groupChanged) {
      this.activeAgents.delete(input.sessionId);
      if (updated.lastSeq > 0) {
        await this.refreshSingleSessionContextSnapshot(updated, await this.getRawSettings());
      }
    }
    return updated;
  }

  /**
   * 检查指定会话绑定的独立 Git Worktree 实时状态与未提交/未合并情况。
   * @author ding.shichen
   */
  async getSessionWorktreeStatus(sessionId: string): Promise<SessionWorktreeStatus> {
    const session = await this.driver.persistence.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (!session.worktree) {
      return {
        hasWorktree: false,
        existsOnDisk: false,
        dirty: false,
        dirtyCount: 0,
        unmergedCommits: 0
      };
    }
    if (!this.driver.env.inspectGitWorktree) {
      return {
        hasWorktree: true,
        existsOnDisk: false,
        path: session.worktree.path,
        branch: session.worktree.branch,
        repoRoot: session.worktree.repoRoot,
        baseBranch: session.worktree.baseBranch,
        dirty: false,
        dirtyCount: 0,
        unmergedCommits: 0
      };
    }
    return this.driver.env.inspectGitWorktree(session.worktree);
  }

  /**
   * 安全清理会话绑定的独立 Git Worktree，并将该会话还原绑定至主仓库根目录。
   * @author ding.shichen
   */
  async cleanupSessionWorktree(input: {
    sessionId: string;
    force?: boolean;
    deleteBranch?: boolean;
  }): Promise<{ removed: boolean; branchDeleted: boolean; session: SessionSummary }> {
    const session = await this.driver.persistence.sessions.get(input.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }
    if (
      this.controlClaimingRuns.has(input.sessionId) ||
      this.startingRuns.has(input.sessionId) ||
      this.activeAbortControllers.has(input.sessionId) ||
      session.status === "running"
    ) {
      throw new Error("当前会话正在运行中，请等待完成或先停止后再清理 Git Worktree。");
    }
    if (!session.worktree) {
      return { removed: false, branchDeleted: false, session };
    }
    if (!this.driver.env.removeGitWorktree) {
      throw new Error("当前运行驱动不支持清理 Git Worktree。");
    }

    const worktree = session.worktree;
    const removeRes = await this.driver.env.removeGitWorktree({
      worktree,
      force: Boolean(input.force),
      deleteBranch: Boolean(input.deleteBranch)
    });

    this.activeAgents.delete(input.sessionId);
    this.sessionReadTrackers.delete(input.sessionId);
    const updated = await this.driver.persistence.sessions.update(input.sessionId, {
      workspaceRoot: worktree.repoRoot,
      worktree: null,
      updatedAt: nowIso()
    });
    return {
      removed: removeRes.removed,
      branchDeleted: removeRes.branchDeleted,
      session: updated
    };
  }

  /**
   * 中止并彻底删除会话及其关联事件和检查点状态，可选安全清理关联 Git Worktree。
   * @author ding.shichen
   */
  async deleteSession(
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
    const existing = await this.driver.persistence.sessions.get(sessionId);
    const wasEphemeral = Boolean(existing?.isEphemeral);
    const shouldRemoveWorktree = Boolean(
      options.removeWorktree && existing?.worktree && this.driver.env.removeGitWorktree
    );

    if (
      shouldRemoveWorktree &&
      existing?.worktree &&
      !options.forceRemoveWorktree &&
      this.driver.env.inspectGitWorktree
    ) {
      const status = await this.driver.env.inspectGitWorktree(existing.worktree);
      if (status.existsOnDisk && status.dirty) {
        throw new Error(
          `Worktree 存在 ${status.dirtyCount} 项未提交变更，请先提交、合并或勾选强制清理后再移除。`
        );
      }
    }

    this.deletedSessionIds.add(sessionId);
    const controller = this.activeAbortControllers.get(sessionId);
    if (controller) {
      controller.abort();
      this.activeAbortControllers.delete(sessionId);
    }
    this.steeringMailbox.clear(sessionId);
    this.activeAgents.delete(sessionId);
    this.sessionReadTrackers.delete(sessionId);
    this.sessionAllowedTools.delete(sessionId);
    this.sessionApprovalCaches.delete(sessionId);
    this.sessionLivePermissionModes.delete(sessionId);
    this.pendingInterrupts.delete(sessionId);
    this.sessionControllers.delete(sessionId);
    this.resolvedControlLookups.delete(sessionId);
    await this.flushEmits(sessionId);
    this.emitQueues.delete(sessionId);

    let worktreeRemoved: boolean | undefined;
    if (shouldRemoveWorktree && existing?.worktree && this.driver.env.removeGitWorktree) {
      try {
        const res = await this.driver.env.removeGitWorktree({
          worktree: existing.worktree,
          force: Boolean(options.forceRemoveWorktree),
          deleteBranch: Boolean(options.deleteWorktreeBranch)
        });
        worktreeRemoved = res.removed;
      } catch (err) {
        this.deletedSessionIds.delete(sessionId);
        throw err;
      }
    }

    await this.deleteCheckpointerThread(sessionId);
    const deleted = await this.driver.persistence.sessions.delete(sessionId);
    return {
      deleted,
      ...(wasEphemeral ? { wasEphemeral: true } : {}),
      ...(worktreeRemoved !== undefined ? { worktreeRemoved } : {})
    };
  }

  async listSessionGroups(): Promise<SessionGroup[]> {
    return this.driver.persistence.sessionGroups.list();
  }

  async createSessionGroup(
    input:
      | string
      | {
          name: string;
          description?: string;
          systemInstructions?: string;
          references?: SessionGroupReference[];
        }
  ): Promise<SessionGroup> {
    const rawName = typeof input === "string" ? input : input.name;
    const trimmed = rawName.trim();
    if (!trimmed) {
      throw new Error("Session group name cannot be empty");
    }
    const existing = await this.driver.persistence.sessionGroups.list();
    const now = nowIso();
    const description =
      typeof input === "string" ? undefined : input.description?.trim() || undefined;
    const systemInstructions =
      typeof input === "string" ? undefined : input.systemInstructions?.trim() || undefined;
    const references =
      typeof input === "string"
        ? undefined
        : this.normalizeSessionGroupReferences(input.references);
    const group: SessionGroup = {
      id: createId("grp"),
      name: trimmed,
      ...(description ? { description } : {}),
      ...(systemInstructions ? { systemInstructions } : {}),
      ...(references && references.length > 0 ? { references } : {}),
      sortOrder: existing.length,
      createdAt: now,
      updatedAt: now
    };
    return this.driver.persistence.sessionGroups.create(group);
  }

  async renameSessionGroup(groupId: string, name: string): Promise<SessionGroup> {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error("Session group name cannot be empty");
    }
    const updated = await this.driver.persistence.sessionGroups.rename(groupId, trimmed);
    this.activeAgents.clear();
    return updated;
  }

  /**
   * 更新分组级轻量 Project 配置（名称、简介、专属指令与关联参考资料），并同步刷新受影响会话的上下文快照。
   * @author ding.shichen
   */
  async updateSessionGroup(input: {
    groupId: string;
    name?: string;
    description?: string;
    systemInstructions?: string;
    references?: SessionGroupReference[];
  }): Promise<SessionGroup> {
    const patch: SessionGroupUpdatePatch = {
      updatedAt: nowIso()
    };
    if (input.name !== undefined) {
      const trimmed = input.name.trim();
      if (!trimmed) {
        throw new Error("Session group name cannot be empty");
      }
      patch.name = trimmed;
    }
    if (input.description !== undefined) {
      patch.description = input.description.trim();
    }
    if (input.systemInstructions !== undefined) {
      patch.systemInstructions = input.systemInstructions.trim();
    }
    if (input.references !== undefined) {
      patch.references = this.normalizeSessionGroupReferences(input.references);
    }
    const updated = await this.driver.persistence.sessionGroups.update(input.groupId, patch);
    this.activeAgents.clear();
    await this.refreshSessionContextSnapshots(await this.getRawSettings());
    return updated;
  }

  async deleteSessionGroup(groupId: string): Promise<{ deleted: boolean }> {
    const deleted = await this.driver.persistence.sessionGroups.delete(groupId);
    if (deleted) {
      this.activeAgents.clear();
      await this.refreshSessionContextSnapshots(await this.getRawSettings());
    }
    return { deleted };
  }

  private normalizeSessionGroupReferences(
    raw?: readonly SessionGroupReference[]
  ): SessionGroupReference[] {
    if (!raw || raw.length === 0) return [];
    const seen = new Set<string>();
    const out: SessionGroupReference[] = [];
    for (const item of raw) {
      const cleanPath = item.path.replaceAll("\\", "/").trim();
      if (!cleanPath || seen.has(cleanPath)) continue;
      seen.add(cleanPath);
      out.push({
        id: item.id?.trim() || createId("ref"),
        path: cleanPath,
        ...(item.label?.trim() ? { label: item.label.trim() } : {}),
        ...(item.note?.trim() ? { note: item.note.trim() } : {})
      });
    }
    return out;
  }

  async getSessionDetail(sessionId: string, afterSeq = 0): Promise<SessionDetail> {
    const rawSession = await this.driver.persistence.sessions.get(sessionId);
    if (!rawSession) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const events = await this.driver.persistence.events.readAfter(sessionId, afterSeq);
    const allEvents =
      afterSeq > 0 ? await this.driver.persistence.events.readAfter(sessionId, 0) : events;
    const session = await this.enrichSessionSummary(rawSession, allEvents);
    const environment = await this.driver.env.getEnvironmentInfo(session.workspaceRoot);
    const detail = reconstructSessionDetail(session, events, environment);
    if (afterSeq === 0) {
      if (!detail.context) {
        detail.context = await this.buildBaselineContextSnapshot(session);
      } else {
        const settings = await this.getRawSettings();
        detail.context = await this.recomputeContextSnapshotIfNeeded(
          session,
          settings,
          detail.context
        );
      }
    }
    return detail;
  }

  async updateSessionMode(input: {
    sessionId: string;
    permissionMode?: PermissionMode;
    modelId?: string;
    reasoningEffort?: ReasoningEffort | null;
  }): Promise<SessionSummary> {
    const normalizedMode =
      input.permissionMode !== undefined ? normalizePermissionMode(input.permissionMode) : undefined;
    if (normalizedMode) {
      this.assertPermissionModeAllowed(normalizedMode);
    }
    const session = await this.driver.persistence.sessions.get(input.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }
    const previousMode = normalizePermissionMode(session.permissionMode);
    const nextMode = normalizedMode ?? previousMode;
    this.activeAgents.delete(input.sessionId);
    this.sessionLivePermissionModes.set(input.sessionId, nextMode);
    const updated = await this.driver.persistence.sessions.update(input.sessionId, {
      permissionMode: nextMode,
      modelId: input.modelId ?? session.modelId,
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
      updatedAt: nowIso()
    });
    if (nextMode !== previousMode) {
      await this.emitEvent(input.sessionId, "mode", {
        type: "session.permission_mode_changed",
        permissionMode: nextMode,
        previousPermissionMode: previousMode,
        reason: `执行模式已切换为「${getPermissionModeLabel(nextMode)}」`
      });
    }
    return updated;
  }

  async mountWorkspace(sessionId: string | undefined, rootPath: string): Promise<EnvironmentInfo> {
    const prevRoot = this.driver.fs.getRootPath();
    await this.driver.fs.setRootPath(rootPath);
    const resolvedRoot = this.driver.fs.getRootPath();
    if (sessionId) {
      const existing = await this.driver.persistence.sessions.get(sessionId);
      if (existing) {
        const normalizedResolved = path.resolve(resolvedRoot);
        const normalizedWorktree = existing.worktree?.path
          ? path.resolve(existing.worktree.path)
          : "";
        const keepWorktree = Boolean(
          normalizedWorktree &&
            (process.platform === "win32"
              ? normalizedWorktree.toLowerCase() === normalizedResolved.toLowerCase()
              : normalizedWorktree === normalizedResolved)
        );
        await this.driver.persistence.sessions.update(sessionId, {
          workspaceRoot: resolvedRoot,
          ...(existing.worktree && !keepWorktree ? { worktree: null } : {}),
          updatedAt: nowIso()
        });
      }
      this.activeAgents.delete(sessionId);
      this.sessionReadTrackers.delete(sessionId);
    }
    if (!sessionId || normalizeWorkspaceOverrideKey(prevRoot) !== normalizeWorkspaceOverrideKey(resolvedRoot)) {
      // 仅失效非运行中的 Agent 缓存，绝不清空其他并行运行中会话的读追踪状态
      for (const sid of Array.from(this.activeAgents.keys())) {
        if (sid === sessionId || (!this.activeAbortControllers.has(sid) && !this.startingRuns.has(sid))) {
          this.activeAgents.delete(sid);
        }
      }
    }
    return this.driver.env.getEnvironmentInfo(resolvedRoot);
  }

  /**
   * 列出当前工作区或指定会话目录的 Git 本地分支列表。
   * @author ding.shichen
   */
  async listGitBranches(sessionId?: string): Promise<GitBranchList> {
    const session = sessionId
      ? await this.driver.persistence.sessions.get(sessionId)
      : undefined;
    const targetRoot = session ? session.workspaceRoot : this.driver.fs.getRootPath();
    if (this.driver.env.listGitBranches) {
      return this.driver.env.listGitBranches(targetRoot);
    }
    const env = await this.driver.env.getEnvironmentInfo(targetRoot);
    const isGitRepo = Boolean(env.isGitRepo || env.gitBranch);
    return {
      isGitRepo,
      ...(env.gitBranch ? { currentBranch: env.gitBranch } : {}),
      branches: env.gitBranch ? [{ name: env.gitBranch, current: true }] : []
    };
  }

  /**
   * 在当前工作区或指定会话目录切换 Git 本地分支，并失效对应的 Agent 缓存。
   * @author ding.shichen
   */
  async checkoutGitBranch(
    sessionId: string | undefined,
    branch: string
  ): Promise<EnvironmentInfo> {
    let targetRoot = this.driver.fs.getRootPath();
    if (sessionId) {
      const session = await this.driver.persistence.sessions.get(sessionId);
      if (!session) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      if (
        this.controlClaimingRuns.has(sessionId) ||
        this.startingRuns.has(sessionId) ||
        this.activeAbortControllers.has(sessionId) ||
        session.status === "running"
      ) {
        throw new Error("当前会话正在运行，请等待完成或先停止后再切换分支。");
      }
      targetRoot = session.workspaceRoot;
    }

    if (!this.driver.env.checkoutGitBranch) {
      throw new Error("当前运行驱动不支持切换 Git 分支。");
    }

    const env = await this.driver.env.checkoutGitBranch(targetRoot, branch);
    if (sessionId) {
      this.activeAgents.delete(sessionId);
      this.sessionReadTrackers.delete(sessionId);
    } else {
      this.sessionReadTrackers.clear();
    }
    return env;
  }

  private async assertSessionAvailableForMutation(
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

    if (
      this.controlClaimingRuns.has(sessionId) ||
      this.startingRuns.has(sessionId) ||
      this.activeAbortControllers.has(sessionId) ||
      session.status === "running"
    ) {
      throw new Error("当前回合仍在运行，请等待完成或先停止后再发送新消息。");
    }

    return session;
  }

  private isSameWorkspaceRoot(left: string, right: string): boolean {
    const normLeft = path.resolve(left);
    const normRight = path.resolve(right);
    return process.platform === "win32"
      ? normLeft.toLowerCase() === normRight.toLowerCase()
      : normLeft === normRight;
  }

  /**
   * 同步草稿态预上传附件至独立会话工作区（例如发送前开启 Worktree 并在创建会话前先上传文件）。
   * @author ding.shichen
   */
  private async syncPreSessionUploadsToSessionWorkspace(
    workspaceRoot: string | undefined,
    attachments: AttachmentRef[]
  ): Promise<void> {
    if (!workspaceRoot || attachments.length === 0) return;
    if (this.isSameWorkspaceRoot(workspaceRoot, this.driver.fs.getRootPath())) return;
    const sessionFs = this.resolveFsForRoot(workspaceRoot);
    if (sessionFs === this.driver.fs) return;

    for (const att of attachments) {
      if (!/^\/\.tracking-harness\/uploads\/[^/]+$/.test(att.path)) continue;
      if (await sessionFs.exists(att.path).catch(() => false)) continue;
      if (!(await this.driver.fs.exists(att.path).catch(() => false))) continue;

      if (this.driver.fs.readBinary && sessionFs.writeBinary) {
        const bytes = await this.driver.fs.readBinary(att.path).catch(() => null);
        if (bytes) {
          await sessionFs.writeBinary(att.path, bytes).catch(() => {});
        }
      } else {
        const raw = await this.driver.fs.readRaw(att.path).catch(() => null);
        if (raw) {
          await sessionFs.write(att.path, raw.content.join("\n")).catch(() => {});
        }
      }
    }
  }

  /**
   * 从工作区驱动读取图片附件字节并编码为多模态 `image_url`，兼容原始字节与历史 `[base64:...]` 文件格式。
   * @author ding.shichen
   */
  private async readImageAttachmentForVision(
    fsDriver: IFileSystemDriver,
    att: AttachmentRef
  ): Promise<{ mimeType: string; b64: string; byteLength: number } | null> {
    if (fsDriver.readBinary) {
      const bytes = await fsDriver.readBinary(att.path).catch(() => null);
      if (!bytes) return null;
      if (
        bytes.byteLength >= 10 &&
        bytes[0] === 0x5b &&
        Buffer.from(bytes.subarray(0, 8)).toString("ascii") === "[base64:"
      ) {
        const legacyText = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
        const matched = legacyText.match(/^\[base64:([^\]]+)\]\r?\n([\s\S]+)$/);
        if (matched) {
          const b64 = (matched[2] ?? "").replace(/\s+/g, "");
          if (!b64) return null;
          return {
            mimeType: matched[1]?.trim() || att.mimeType || "image/png",
            b64,
            byteLength: Math.floor((b64.length * 3) / 4)
          };
        }
      }
      if (bytes.byteLength === 0) return null;
      const mimeType =
        att.mimeType?.trim() ||
        inferImageMimeTypeFromFilename(att.name) ||
        inferImageMimeTypeFromFilename(att.path) ||
        "image/png";
      return {
        mimeType,
        b64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
        byteLength: bytes.byteLength
      };
    }

    const raw = await fsDriver.readRaw(att.path).catch(() => null);
    if (!raw) return null;
    const joined = raw.content.join("\n");
    const matched = joined.match(/^\[base64:([^\]]+)\]\r?\n([\s\S]+)$/);
    if (!matched) return null;
    const b64 = (matched[2] ?? "").replace(/\s+/g, "");
    if (!b64) return null;
    return {
      mimeType: matched[1]?.trim() || att.mimeType || "image/png",
      b64,
      byteLength: Math.floor((b64.length * 3) / 4)
    };
  }

  private async prepareHumanMessageForTurn(
    modelConfig: ModelConfig,
    messageId: string,
    content: string,
    attachments: AttachmentRef[],
    workspaceRoot?: string
  ): Promise<HumanMessage> {
    const imageAttachments = attachments.filter((a) => a.kind === "image");

    if (imageAttachments.length > 0 && !modelConfig.supportsVision) {
      throw new Error(
        `模型“${modelConfig.label}”不支持读图能力，请切换支持读图的模型或在设置中开启读图。`
      );
    }

    const imageParts: Array<{ type: "image_url"; image_url: { url: string } }> = [];
    if (imageAttachments.length > 0 && modelConfig.supportsVision) {
      const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
      const sessionFs = this.resolveFsForRoot(workspaceRoot);
      for (const att of imageAttachments) {
        let loaded = await this.readImageAttachmentForVision(sessionFs, att);
        if (!loaded && sessionFs !== this.driver.fs) {
          loaded = await this.readImageAttachmentForVision(this.driver.fs, att);
        }
        if (!loaded) continue;
        if (loaded.byteLength > MAX_IMAGE_BYTES) {
          throw new Error(`图片附件“${att.name}”超过 10MB 视觉模型限制。`);
        }
        imageParts.push({
          type: "image_url",
          image_url: { url: `data:${loaded.mimeType};base64,${loaded.b64}` }
        });
      }
    }

    const attachmentContext =
      attachments.length > 0
        ? `\n\n[Attached Context]\n${attachments
            .map((a) => `- ${a.kind}: ${a.name} (${a.path})`)
            .join("\n")}`
        : "";

    const fullPromptText = `${content}${attachmentContext}`;
    return imageParts.length > 0
      ? new HumanMessage({
          id: messageId,
          content: [{ type: "text", text: fullPromptText }, ...imageParts]
        })
      : new HumanMessage({ id: messageId, content: fullPromptText });
  }

  /**
   * 解析本轮是否显式选用了某个已启用技能：优先使用显式 `skillId` 参数，否则检查消息开头 `/<skillId>`。
   * 未显式选中时返回 `null`；若显式传入不存在或已停用的 `skillId` 则抛出错误。
   * @author ding.shichen
   */
  private async resolveExplicitSkillForTurn(
    workspaceRoot: string,
    settings: HarnessSettings,
    content: string,
    explicitSkillId?: string
  ): Promise<SkillSummary | null> {
    const trimmedId = explicitSkillId?.trim();
    const allSkills = await this.driver.env.listSkills(workspaceRoot);
    const disabledSet = new Set(settings.disabledSkillIds ?? []);

    if (trimmedId) {
      const found = allSkills.find((sk) => sk.id === trimmedId);
      if (!found) {
        throw new Error(`未找到技能「${trimmedId}」。`);
      }
      if (found.enabled === false || disabledSet.has(found.id)) {
        throw new Error(`技能「${trimmedId}」当前未启用，请先在设置中启用后再使用。`);
      }
      return found;
    }

    const slashToken = extractLeadingSlashSkillToken(content);
    if (!slashToken) {
      return null;
    }
    const matched = allSkills.find(
      (sk) => sk.id === slashToken && sk.enabled !== false && !disabledSet.has(sk.id)
    );
    return matched ?? null;
  }

  async sendMessage(input: {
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
    const session = await this.assertSessionAvailableForMutation(input.sessionId);

    this.controlClaimingRuns.add(input.sessionId);
    try {
      // 先完成控制权声明，再向 session.list 暴露 running 状态，避免竞态期间返回无 controllerClientId 的 running 会话
      await this.assertAndMaybeClaimControl(session, input.clientId, input.deviceLabel, {
        allowAutoClaimWhenIdle: true
      });
      this.startingRuns.add(input.sessionId);
      const settings = await this.getRawSettings(session.workspaceRoot);
      const explicitSkill = await this.resolveExplicitSkillForTurn(
        session.workspaceRoot,
        settings,
        input.content,
        input.skillId
      );
      const modelConfig = this.resolveModelConfig(
        settings,
        input.modelId || session.modelId,
        Boolean(input.modelId)
      );
      const attachments = input.attachments ?? [];
      await this.syncPreSessionUploadsToSessionWorkspace(session.workspaceRoot, attachments);
      const runId = createId("run");
      const messageId = createId("msg_user");
      const humanMessage = await this.prepareHumanMessageForTurn(
        modelConfig,
        messageId,
        input.content,
        attachments,
        session.workspaceRoot
      );

      if (input.modelId || input.permissionMode || input.reasoningEffort !== undefined) {
        await this.updateSessionMode({
          sessionId: input.sessionId,
          modelId: input.modelId,
          permissionMode: input.permissionMode,
          reasoningEffort: input.reasoningEffort
        });
      }

      if (
        session.title === "新对话" ||
        session.title === "New conversation" ||
        session.title === "临时对话"
      ) {
        const compactTitle = (
          input.content.trim() ||
          attachments.map((a) => a.name).join(", ")
        ).slice(0, 48);
        if (compactTitle) {
          await this.driver.persistence.sessions.update(input.sessionId, {
            title: compactTitle,
            updatedAt: nowIso()
          });
        }
      }

      await this.emitEvent(input.sessionId, runId, {
        type: "message.user",
        messageId,
        content: input.content,
        attachments,
        ...(explicitSkill ? { skillId: explicitSkill.id } : {})
      });

      // 返回前先切换到 running，避免调用方或监听方观察到过时的 idle 状态
      await this.transitionStatus(input.sessionId, runId, "running");

      // 异步执行本轮处理，使 RPC 立即返回，同时通过 WS/SSE 推送事件
      void this.executeAgentGraph(
        input.sessionId,
        runId,
        { messages: [humanMessage] },
        {
          userMessageId: messageId,
          userPromptPreview: input.content,
          activeSkillId: explicitSkill?.id
        }
      );

      return { runId, accepted: true };
    } finally {
      this.controlClaimingRuns.delete(input.sessionId);
      this.startingRuns.delete(input.sessionId);
      this.notifyIdleWaitersIfIdle();
    }
  }

  async steerTurn(
    sessionId: string,
    content: string,
    options?: { clientId?: string; deviceLabel?: string }
  ): Promise<{ steerId: string; queued: boolean }> {
    if (options?.clientId) {
      const session = await this.driver.persistence.sessions.get(sessionId);
      if (!session) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      await this.assertAndMaybeClaimControl(session, options.clientId, options.deviceLabel, {
        allowAutoClaimWhenIdle: false
      });
    }
    const steerId = createId("steer");
    this.steeringMailbox.enqueue(sessionId, { steerId, content });
    return { steerId, queued: true };
  }

  async abortRun(
    sessionId: string,
    options?: { clientId?: string; deviceLabel?: string }
  ): Promise<{ aborted: boolean }> {
    if (options?.clientId) {
      const session = await this.driver.persistence.sessions.get(sessionId);
      if (!session) {
        return { aborted: false };
      }
      await this.assertAndMaybeClaimControl(session, options.clientId, options.deviceLabel, {
        allowAutoClaimWhenIdle: false
      });
    }
    const controller = this.activeAbortControllers.get(sessionId);
    if (!controller) return { aborted: false };
    controller.abort();
    this.activeAbortControllers.delete(sessionId);
    this.notifyIdleWaitersIfIdle();
    const activeTracer = this.activeRunTracers.get(sessionId);
    if (activeTracer) {
      this.activeRunTracers.delete(sessionId);
      await activeTracer.finish("aborted", { errorMessage: "Aborted by user" }).catch(() => {});
    }
    await this.transitionStatus(sessionId, "abort", "paused", "Aborted by user");
    return { aborted: true };
  }

  async resumeApproval(input: {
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
    const pending = await this.ensurePendingInterrupt(
      input.sessionId,
      "approval",
      input.interruptId
    );
    const normalizedSwitchMode =
      input.switchPermissionMode !== undefined
        ? normalizePermissionMode(input.switchPermissionMode)
        : undefined;
    if (normalizedSwitchMode && input.decision !== "reject") {
      this.assertPermissionModeAllowed(normalizedSwitchMode);
    }
    const session = await this.driver.persistence.sessions.get(input.sessionId);
    if (session) {
      await this.assertAndMaybeClaimControl(session, input.clientId, input.deviceLabel, {
        allowAutoClaimWhenIdle: false
      });
    }
    this.pendingInterrupts.delete(input.sessionId);
    const existingTracer = this.activeRunTracers.get(input.sessionId);
    existingTracer?.markInterruptResolved();
    const runId = pending.traceRunId ?? existingTracer?.runId ?? createId("run");

    let command: Command;
    if (pending.approvalSource === "custom") {
      const resumePayload: ToolApprovalResumePayload & PlanApprovalResumePayload = {
        decision: input.decision,
        ...(input.editedArgs ? { editedArgs: input.editedArgs } : {}),
        ...(input.note ? { note: input.note } : {}),
        ...(input.rememberForSession ? { rememberForSession: true } : {}),
        ...(normalizedSwitchMode ? { switchPermissionMode: normalizedSwitchMode } : {})
      };
      const ids = pending.interruptIds ?? [pending.interruptId];
      command = new Command({
        resume:
          ids.length > 1
            ? Object.fromEntries(ids.map((id) => [id, resumePayload]))
            : resumePayload
      });
    } else {
      const count = Math.max(1, pending.hitlToolCount ?? 1);
      const decisions = Array.from({ length: count }, (_, idx) =>
        input.decision === "approve"
          ? { type: "approve" }
          : input.decision === "edit"
            ? {
                type: "edit",
                editedAction: {
                  name: pending.hitlToolNames?.[idx] ?? pending.hitlToolNames?.[0] ?? "tool",
                  args: input.editedArgs ?? {}
                }
              }
            : { type: "reject", message: input.note ?? "Rejected by user" }
      );
      command = new Command({ resume: { decisions } });
    }

    await this.transitionStatus(input.sessionId, runId, "running", "Approval resolved");
    void this.executeAgentGraph(input.sessionId, runId, command, {
      reuseTracer: true,
      activeSkillId: pending.activeSkillId,
      resumeAssistantMessageId: pending.assistantMessageId,
      priorEmittedAiMessageIds: pending.emittedAiMessageIds
    });
    return { resumed: true };
  }

  async resumeClarification(input: {
    sessionId: string;
    interruptId: string;
    answers: Record<string, string | string[]>;
    clientId?: string;
    deviceLabel?: string;
  }): Promise<{ resumed: boolean }> {
    const pending = await this.ensurePendingInterrupt(
      input.sessionId,
      "clarification",
      input.interruptId
    );
    const session = await this.driver.persistence.sessions.get(input.sessionId);
    if (session) {
      await this.assertAndMaybeClaimControl(session, input.clientId, input.deviceLabel, {
        allowAutoClaimWhenIdle: false
      });
    }
    this.pendingInterrupts.delete(input.sessionId);
    const existingTracer = this.activeRunTracers.get(input.sessionId);
    existingTracer?.markInterruptResolved();
    const runId = pending.traceRunId ?? existingTracer?.runId ?? createId("run");
    await this.transitionStatus(input.sessionId, runId, "running", "Clarification answered");
    void this.executeAgentGraph(
      input.sessionId,
      runId,
      new Command({ resume: input.answers }),
      {
        reuseTracer: true,
        activeSkillId: pending.activeSkillId,
        resumeAssistantMessageId: pending.assistantMessageId,
        priorEmittedAiMessageIds: pending.emittedAiMessageIds
      }
    );
    return { resumed: true };
  }

  async resumeTakeover(input: {
    sessionId: string;
    interruptId: string;
    resolution: "resumed" | "aborted";
    note?: string;
    clientId?: string;
    deviceLabel?: string;
  }): Promise<{ resumed: boolean }> {
    const pending = await this.ensurePendingInterrupt(
      input.sessionId,
      "takeover",
      input.interruptId
    );
    const session = await this.driver.persistence.sessions.get(input.sessionId);
    if (session) {
      await this.assertAndMaybeClaimControl(session, input.clientId, input.deviceLabel, {
        allowAutoClaimWhenIdle: false,
        allowAutoClaimWhenAwaitingTakeover: true
      });
    }
    this.pendingInterrupts.delete(input.sessionId);
    const existingTracer = this.activeRunTracers.get(input.sessionId);
    existingTracer?.markInterruptResolved();
    const runId = pending.traceRunId ?? existingTracer?.runId ?? createId("run");

    await this.emitEvent(input.sessionId, runId, {
      type: "takeover.resolved",
      interruptId: input.interruptId,
      resolution: input.resolution,
      note: input.note
    });

    await this.transitionStatus(input.sessionId, runId, "running", "Takeover resolved");
    await this.flushEmits(input.sessionId);
    void this.executeAgentGraph(
      input.sessionId,
      runId,
      new Command({
        resume: {
          resolution: input.resolution,
          note: input.note
        }
      }),
      {
        reuseTracer: true,
        activeSkillId: pending.activeSkillId,
        resumeAssistantMessageId: pending.assistantMessageId,
        priorEmittedAiMessageIds: pending.emittedAiMessageIds
      }
    );
    return { resumed: true };
  }

  /**
   * 临时 side-thread 问答：继承主线程的只读上下文，但不写入
   * back to the main thread's checkpointer state.
   */
  async runSideChat(input: {
    sessionId: string;
    sideChatId: string;
    prompt: string;
  }): Promise<{ sideChatId: string; answer: string }> {
    const session = await this.driver.persistence.sessions.get(input.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }
    const settings = await this.getRawSettings();
    const target = this.resolveModelExecutionTarget(settings, session.modelId);
    const model = createChatModel(
      this.resolveSessionModelConfig(target.config, session),
      this.createModelFactoryOptionsForTarget(
        target,
        input.sessionId,
        "interactive",
        Boolean(session.isEphemeral)
      )
    );

    // 从主线程事件/状态生成的只读上下文快照
    const existingEvents = await this.driver.persistence.events.readAfter(input.sessionId, 0);
    const contextMessages: BaseMessage[] = [
      new SystemMessage(
        "You are answering a temporary Side Chat question. Use the main conversation context to explain or verify concepts concisely. Do not mutate files or claim edits."
      ),
      ...reconstructChatHistoryMessages(existingEvents.slice(-30)),
      new HumanMessage(input.prompt)
    ];

    let fullAnswer = "";
    const runId = createId("side");
    const usageTracker = new TurnUsageTracker();
    const stream = await model.stream(contextMessages);
    for await (const chunk of stream) {
      usageTracker.recordStreamChunk(chunk, { run_id: runId });
      const piece = extractTextContent(chunk.content);
      if (piece) {
        fullAnswer += piece;
        await this.emitEvent(input.sessionId, runId, {
          type: "sidechat.delta",
          sideChatId: input.sideChatId,
          delta: piece,
          done: false
        });
      }
    }
    const sideCounts = usageTracker.summarize();
    if (sideCounts.totalTokens > 0) {
      const sideUsage = this.buildTurnTokenUsageSummary(sideCounts, target);
      await this.emitEvent(input.sessionId, runId, {
        type: "usage.recorded",
        usage: sideUsage
      });
      await this.recordLocalUsage(sideUsage).catch(() => {});
    }
    await this.emitEvent(input.sessionId, runId, {
      type: "sidechat.delta",
      sideChatId: input.sideChatId,
      delta: "",
      done: true
    });

    return { sideChatId: input.sideChatId, answer: fullAnswer };
  }

  /**
   * 手动将指定会话的 LangGraph 检查点历史压缩为摘要，同步更新上下文遥测快照。
   * @author ding.shichen
   */
  async compactSession(input: {
    sessionId: string;
    focus?: string;
  }): Promise<{
    compacted: boolean;
    beforeTokens: number;
    afterTokens: number;
    summarizedMessages: number;
    preservedMessages: number;
    snapshot: ContextSnapshot;
  }> {
    const session = await this.driver.persistence.sessions.get(input.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }
    const pendingInterrupt = this.pendingInterrupts.get(input.sessionId);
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
      throw new Error(`当前会话正在等待用户${kindLabel}，请先处理待确认项后再压缩上下文。`);
    }
    if (
      this.controlClaimingRuns.has(input.sessionId) ||
      this.startingRuns.has(input.sessionId) ||
      this.activeAbortControllers.has(input.sessionId) ||
      session.status === "running"
    ) {
      throw new Error(
        "Cannot compact session while a turn is in progress. Wait for it to finish or stop it first."
      );
    }

    const settings = await this.getRawSettings();
    const modelTarget = this.resolveModelExecutionTarget(settings, session.modelId);
    const {
      agent,
      model,
      modelConfig,
      telemetryBaseOptions,
      existingEvents,
      cleanupMcp
    } = await this.buildAgentForSession(session, settings, modelTarget);

    try {
      const stateSnapshot = await agent.graph
        .getState({ configurable: { thread_id: session.id } })
        .catch(() => null);
      const checkpointMessages = (
        stateSnapshot?.values as { messages?: BaseMessage[] } | undefined
      )?.messages;
      const hasCheckpointMessages =
        Array.isArray(checkpointMessages) && checkpointMessages.length > 0;
      const currentMessages: BaseMessage[] = hasCheckpointMessages
        ? checkpointMessages
        : reconstructChatHistoryMessages(existingEvents);

      const beforeMessageTokens = estimateMessagesTokens(currentMessages);
      const beforeSnapshot = buildContextSnapshot(beforeMessageTokens, telemetryBaseOptions);

      const compaction = await compactConversationMessages({
        messages: currentMessages,
        model,
        focus: input.focus,
        trimTokensToSummarize: Math.max(4000, Math.floor(modelConfig.contextWindowTokens * 0.5))
      });

      if (!compaction.compacted) {
        return {
          compacted: false,
          beforeTokens: beforeSnapshot.usedTokens,
          afterTokens: beforeSnapshot.usedTokens,
          summarizedMessages: 0,
          preservedMessages: compaction.preservedMessages,
          snapshot: beforeSnapshot
        };
      }

      const stateUpdateMessages = hasCheckpointMessages
        ? [new RemoveMessage({ id: REMOVE_ALL_MESSAGES }), ...compaction.messages]
        : compaction.messages;
      await agent.graph.updateState(
        { configurable: { thread_id: session.id } },
        { messages: stateUpdateMessages }
      );

      const afterMessageTokens = estimateMessagesTokens(compaction.messages);
      const afterSnapshot = buildContextSnapshot(afterMessageTokens, telemetryBaseOptions);
      const runId = createId("compact");

      await this.emitEvent(session.id, runId, {
        type: "context.compacted",
        trigger: "manual",
        focus: input.focus?.trim() || undefined,
        beforeTokens: beforeSnapshot.usedTokens,
        afterTokens: afterSnapshot.usedTokens,
        summarizedCount: compaction.summarizedMessages,
        preservedCount: compaction.preservedMessages,
        summaryPreview: compaction.summaryPreview
      });
      await this.emitEvent(session.id, runId, {
        type: "context.snapshot",
        snapshot: afterSnapshot
      });
      await this.flushEmits(session.id);

      return {
        compacted: true,
        beforeTokens: beforeSnapshot.usedTokens,
        afterTokens: afterSnapshot.usedTokens,
        summarizedMessages: compaction.summarizedMessages,
        preservedMessages: compaction.preservedMessages,
        snapshot: afterSnapshot
      };
    } finally {
      await cleanupMcp();
    }
  }

  /**
   * 编辑指定用户消息并回退该回合及之后的历史与检查点，随后重新发送执行。
   * 可选按 diff-tracker 快照还原被回退回合的工作区文件变更。
   * @author ding.shichen
   */
  async editAndResendMessage(input: {
    sessionId: string;
    messageId: string;
    content: string;
    attachments?: AttachmentRef[];
    restoreFiles?: boolean;
  }): Promise<{
    runId: string;
    accepted: boolean;
    restoredFiles: string[];
    detail: SessionDetail;
  }> {
    const session = await this.assertSessionAvailableForMutation(input.sessionId);
    await this.flushEmits(input.sessionId);
    const rawEvents = await this.driver.persistence.events.readAfter(input.sessionId, 0);
    const events = resolveEffectiveEvents(rawEvents);

    const targetIdx = events.findIndex(
      (env) => env.event.type === "message.user" && env.event.messageId === input.messageId
    );
    if (targetIdx < 0) {
      throw new Error(`User message not found: ${input.messageId}`);
    }

    const targetEnv = events[targetIdx]!;
    if (targetEnv.event.type !== "message.user") {
      throw new Error(`Message is not a user message: ${input.messageId}`);
    }

    const attachments = input.attachments ?? targetEnv.event.attachments ?? [];
    if (!input.content.trim() && attachments.length === 0) {
      throw new Error("Edited message content cannot be empty.");
    }

    this.startingRuns.add(input.sessionId);
    try {
      const settings = await this.getSettings();
      const explicitSkill = await this.resolveExplicitSkillForTurn(
        session.workspaceRoot,
        settings,
        input.content
      );
      const modelConfig = this.resolveModelConfig(settings, session.modelId, false);
      await this.syncPreSessionUploadsToSessionWorkspace(session.workspaceRoot, attachments);
      const newMessageId = createId("msg_user");
      const runId = createId("run");
      const humanMessage = await this.prepareHumanMessageForTurn(
        modelConfig,
        newMessageId,
        input.content,
        attachments,
        session.workspaceRoot
      );

      const cutoffSeq = targetIdx > 0 ? events[targetIdx - 1]!.seq : 0;
      const keptEvents = events.slice(0, targetIdx);
      const targetCheckpointId = findLatestCheckpointId(keptEvents);
      const fallbackMessages = reconstructChatHistoryMessages(keptEvents);

      let restoredFiles: string[] = [];
      if (input.restoreFiles) {
        const restoreRes = await this.restoreDiffFilesAfterSeq(
          events,
          cutoffSeq,
          session.workspaceRoot
        );
        restoredFiles = restoreRes.restoredFiles;
      }

      await this.restoreCheckpointerState(
        input.sessionId,
        targetCheckpointId,
        fallbackMessages,
        settings
      );
      await this.truncateSessionEventsAfter(input.sessionId, cutoffSeq);

      const oldDefaultTitle = (
        targetEnv.event.content.trim() ||
        (targetEnv.event.attachments ?? []).map((a) => a.name).join(", ")
      ).slice(0, 48);
      if (cutoffSeq === 0 && oldDefaultTitle && session.title === oldDefaultTitle) {
        const nextTitle = (
          input.content.trim() ||
          attachments.map((a) => a.name).join(", ")
        ).slice(0, 48);
        if (nextTitle) {
          await this.driver.persistence.sessions.update(input.sessionId, {
            title: nextTitle,
            updatedAt: nowIso()
          });
        }
      }

      await this.emitEvent(input.sessionId, runId, {
        type: "session.rewound",
        toSeq: cutoffSeq,
        checkpointId: targetCheckpointId,
        restoredFiles
      });
      await this.emitEvent(input.sessionId, runId, {
        type: "message.user",
        messageId: newMessageId,
        content: input.content,
        attachments,
        ...(explicitSkill ? { skillId: explicitSkill.id } : {})
      });
      await this.transitionStatus(input.sessionId, runId, "running");
      await this.flushEmits(input.sessionId);

      const detail = await this.getSessionDetail(input.sessionId);
      void this.executeAgentGraph(
        input.sessionId,
        runId,
        { messages: [humanMessage] },
        {
          userMessageId: newMessageId,
          userPromptPreview: input.content,
          activeSkillId: explicitSkill?.id
        }
      );

      return { runId, accepted: true, restoredFiles, detail };
    } finally {
      this.startingRuns.delete(input.sessionId);
      this.notifyIdleWaitersIfIdle();
    }
  }

  /**
   * 保留目标回合的用户提示词，回退其后全部助手输出与检查点并重新生成回复。
   * @author ding.shichen
   */
  async regenerateMessage(input: {
    sessionId: string;
    messageId: string;
    userMessageId?: string;
    restoreFiles?: boolean;
  }): Promise<{
    runId: string;
    accepted: boolean;
    restoredFiles: string[];
    detail: SessionDetail;
  }> {
    const session = await this.assertSessionAvailableForMutation(input.sessionId);
    await this.flushEmits(input.sessionId);
    const rawEvents = await this.driver.persistence.events.readAfter(input.sessionId, 0);
    const events = resolveEffectiveEvents(rawEvents);

    const userIdx = findTurnUserEventIndex(events, input.messageId, input.userMessageId);
    if (userIdx < 0) {
      throw new Error(`Target turn not found for message: ${input.messageId}`);
    }

    const userEnv = events[userIdx]!;
    if (userEnv.event.type !== "message.user") {
      throw new Error(`Target turn is missing a user message: ${input.messageId}`);
    }

    this.startingRuns.add(input.sessionId);
    try {
      const settings = await this.getSettings();
      const activeSkillId =
        userEnv.event.skillId ??
        (
          await this.resolveExplicitSkillForTurn(
            session.workspaceRoot,
            settings,
            userEnv.event.content
          )
        )?.id;
      const modelConfig = this.resolveModelConfig(settings, session.modelId, false);
      const attachments = userEnv.event.attachments ?? [];
      const runId = createId("run");
      const humanMessage = await this.prepareHumanMessageForTurn(
        modelConfig,
        userEnv.event.messageId,
        userEnv.event.content,
        attachments,
        session.workspaceRoot
      );

      const keptBeforeUser = events.slice(0, userIdx);
      const prevCheckpointId = findLatestCheckpointId(keptBeforeUser);
      const fallbackMessages = reconstructChatHistoryMessages(keptBeforeUser);
      const cutoffSeq = userEnv.seq;

      let restoredFiles: string[] = [];
      if (input.restoreFiles) {
        const restoreRes = await this.restoreDiffFilesAfterSeq(
          events,
          cutoffSeq,
          session.workspaceRoot
        );
        restoredFiles = restoreRes.restoredFiles;
      }

      await this.restoreCheckpointerState(
        input.sessionId,
        prevCheckpointId,
        fallbackMessages,
        settings
      );
      await this.truncateSessionEventsAfter(input.sessionId, cutoffSeq);

      await this.emitEvent(input.sessionId, runId, {
        type: "session.rewound",
        toSeq: cutoffSeq,
        checkpointId: prevCheckpointId,
        restoredFiles
      });
      await this.transitionStatus(input.sessionId, runId, "running");
      await this.flushEmits(input.sessionId);

      const detail = await this.getSessionDetail(input.sessionId);
      void this.executeAgentGraph(
        input.sessionId,
        runId,
        { messages: [humanMessage] },
        {
          userMessageId: userEnv.event.messageId,
          userPromptPreview: userEnv.event.content,
          activeSkillId
        }
      );

      return { runId, accepted: true, restoredFiles, detail };
    } finally {
      this.startingRuns.delete(input.sessionId);
      this.notifyIdleWaitersIfIdle();
    }
  }

  /**
   * 从指定消息或检查点分叉创建独立的新会话，完整复制该节点之前的事件日志与 LangGraph 检查点状态。
   * @author ding.shichen
   */
  async forkSession(input: {
    sessionId: string;
    messageId?: string;
    userMessageId?: string;
    checkpointId?: string;
    title?: string;
  }): Promise<{ session: SessionSummary; detail: SessionDetail }> {
    const sourceSession = await this.driver.persistence.sessions.get(input.sessionId);
    if (!sourceSession) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }
    if (
      this.controlClaimingRuns.has(input.sessionId) ||
      this.startingRuns.has(input.sessionId) ||
      this.activeAbortControllers.has(input.sessionId) ||
      sourceSession.status === "running"
    ) {
      throw new Error("当前回合正在运行中，无法创建分支会话。");
    }

    await this.flushEmits(input.sessionId);
    const rawEvents = await this.driver.persistence.events.readAfter(input.sessionId, 0);
    const events = resolveEffectiveEvents(rawEvents);

    let cutoffSeq = events.length > 0 ? events[events.length - 1]!.seq : 0;
    let targetCheckpointId: string | undefined;
    let prevCheckpointId: string | undefined;
    let extraUserMessage: HumanMessage | undefined;

    if (input.checkpointId) {
      const cpIdx = events.findIndex(
        (env) =>
          env.event.type === "checkpoint.recorded" &&
          env.event.checkpointId === input.checkpointId
      );
      if (cpIdx < 0) {
        throw new Error(`Checkpoint not found: ${input.checkpointId}`);
      }
      cutoffSeq = findTurnEndSeq(events, cpIdx);
      targetCheckpointId = input.checkpointId;
    } else if (input.messageId || input.userMessageId) {
      const userAnchorIdx = input.messageId
        ? events.findIndex(
            (env) => env.event.type === "message.user" && env.event.messageId === input.messageId
          )
        : -1;
      if (userAnchorIdx >= 0) {
        const userEnv = events[userAnchorIdx]!;
        cutoffSeq = userEnv.seq;
        prevCheckpointId = findLatestCheckpointId(events.slice(0, userAnchorIdx));
        if (userEnv.event.type === "message.user") {
          extraUserMessage = buildFallbackHumanMessage(userEnv.event);
        }
      } else {
        const turnUserIdx = findTurnUserEventIndex(
          events,
          input.messageId ?? "",
          input.userMessageId
        );
        if (turnUserIdx < 0) {
          throw new Error(
            `Target message not found for fork: ${input.messageId ?? input.userMessageId}`
          );
        }
        const turnEndIdx = findTurnBoundaryEndIndex(events, turnUserIdx);
        cutoffSeq = events[turnEndIdx]!.seq;
        targetCheckpointId = findLatestCheckpointId(events.slice(turnUserIdx, turnEndIdx + 1));
      }
    } else {
      targetCheckpointId = findLatestCheckpointId(events);
    }

    const copiedEvents = events.filter(
      (env) => env.seq <= cutoffSeq && env.event.type !== "session.rewound"
    );

    const forkedTitle =
      input.title?.trim() ||
      (sourceSession.title.endsWith(" (分支)") || sourceSession.title.endsWith(" (Fork)")
        ? sourceSession.title
        : `${sourceSession.title} (分支)`).slice(0, 64);

    const now = nowIso();
    const newSession = await this.driver.persistence.sessions.create({
      id: createId("sess"),
      title: forkedTitle,
      status: "idle",
      permissionMode: sourceSession.permissionMode,
      workspaceRoot: sourceSession.worktree
        ? sourceSession.worktree.repoRoot
        : sourceSession.workspaceRoot,
      modelId: sourceSession.modelId,
      lastSeq: 0,
      isUnread: false,
      isPinned: false,
      isArchived: false,
      groupId: sourceSession.groupId,
      createdAt: now,
      updatedAt: now
    });

    for (const env of copiedEvents) {
      await this.emitEvent(newSession.id, env.runId, env.event);
    }
    const lastCopied = copiedEvents[copiedEvents.length - 1]?.event;
    if (
      copiedEvents.length > 0 &&
      !(lastCopied?.type === "session.status" && lastCopied.status === "idle")
    ) {
      await this.emitEvent(newSession.id, createId("fork"), {
        type: "session.status",
        status: "idle",
        reason: "Forked from source session"
      });
    }
    await this.flushEmits(newSession.id);

    const settings = await this.getSettings();
    const fallbackMessages = reconstructChatHistoryMessages(copiedEvents);
    await this.cloneCheckpointerForFork({
      sourceSessionId: input.sessionId,
      targetSessionId: newSession.id,
      targetCheckpointId,
      prevCheckpointId,
      extraUserMessage,
      fallbackMessages,
      settings
    });

    const detail = await this.getSessionDetail(newSession.id);
    return { session: detail.session, detail };
  }

  /**
   * 将当前会话回退到指定检查点回合或指定消息之前，并可选按 diff-tracker 快照还原工作区文件变更。
   * @author ding.shichen
   */
  async rewindSession(input: {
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
    const session = await this.assertSessionAvailableForMutation(input.sessionId, {
      allowAwaitingInterrupt: true
    });
    if (!input.checkpointId && !input.beforeMessageId) {
      throw new Error("Either checkpointId or beforeMessageId must be provided.");
    }

    await this.flushEmits(input.sessionId);
    const rawEvents = await this.driver.persistence.events.readAfter(input.sessionId, 0);
    const events = resolveEffectiveEvents(rawEvents);

    let cutoffSeq = 0;
    let targetCheckpointId: string | undefined;
    let keptEvents: HarnessEventEnvelope[] = [];

    if (input.checkpointId) {
      const cpIdx = events.findIndex(
        (env) =>
          env.event.type === "checkpoint.recorded" &&
          env.event.checkpointId === input.checkpointId
      );
      if (cpIdx < 0) {
        throw new Error(`Checkpoint not found: ${input.checkpointId}`);
      }
      cutoffSeq = findTurnEndSeq(events, cpIdx);
      keptEvents = events.filter((env) => env.seq <= cutoffSeq);
      targetCheckpointId = input.checkpointId;
    } else if (input.beforeMessageId) {
      const msgIdx = events.findIndex(
        (env) =>
          (env.event.type === "message.user" || env.event.type === "message.completed") &&
          env.event.messageId === input.beforeMessageId
      );
      if (msgIdx < 0) {
        throw new Error(`Message not found: ${input.beforeMessageId}`);
      }
      cutoffSeq = msgIdx > 0 ? events[msgIdx - 1]!.seq : 0;
      keptEvents = events.slice(0, msgIdx);
      targetCheckpointId = findLatestCheckpointId(keptEvents);
    }

    let restoredFiles: string[] = [];
    let failedFiles: Array<{ filePath: string; error: string }> = [];
    if (input.restoreFiles) {
      const restoreRes = await this.restoreDiffFilesAfterSeq(
        events,
        cutoffSeq,
        session.workspaceRoot
      );
      restoredFiles = restoreRes.restoredFiles;
      failedFiles = restoreRes.failedFiles;
    }

    const settings = await this.getSettings();
    const fallbackMessages = reconstructChatHistoryMessages(keptEvents);
    await this.restoreCheckpointerState(
      input.sessionId,
      targetCheckpointId,
      fallbackMessages,
      settings
    );
    await this.truncateSessionEventsAfter(input.sessionId, cutoffSeq);

    if (cutoffSeq === 0 && events[0]?.event.type === "message.user") {
      const firstEv = events[0].event;
      const firstDerivedTitle = (
        firstEv.content.trim() ||
        (firstEv.attachments ?? []).map((a) => a.name).join(", ")
      ).slice(0, 48);
      if (firstDerivedTitle && session.title === firstDerivedTitle) {
        await this.driver.persistence.sessions.update(input.sessionId, {
          title: "新对话",
          updatedAt: nowIso()
        });
      }
    }

    const runId = createId("rewind");
    await this.emitEvent(input.sessionId, runId, {
      type: "session.rewound",
      toSeq: cutoffSeq,
      checkpointId: targetCheckpointId,
      restoredFiles
    });
    await this.transitionStatus(input.sessionId, runId, "idle", "Rewound to checkpoint");
    await this.flushEmits(input.sessionId);

    const detail = await this.getSessionDetail(input.sessionId);
    return {
      rewound: true,
      toSeq: cutoffSeq,
      checkpointId: targetCheckpointId,
      restoredFiles,
      failedFiles,
      detail
    };
  }

  async submitDiffComments(
    sessionId: string,
    comments: InlineDiffComment[]
  ): Promise<{ runId: string; accepted: boolean }> {
    const session = await this.driver.persistence.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (session.status !== "idle" || this.activeAbortControllers.has(sessionId)) {
      throw new Error("当前回合进行中，请在回合结束后再提交 Diff 批注");
    }

    const formatted = comments
      .map(
        (c, idx) =>
          `${idx + 1}. \`${c.filePath}:${c.line}\` (${c.side}): ${c.comment}`
      )
      .join("\n");
    return this.sendMessage({
      sessionId,
      content: `Please revise the code changes based on these inline review comments:\n\n${formatted}`
    });
  }

  async triggerRoutine(
    routine: RoutineDefinition,
    trigger: "cron" | "webhook" | "manual" = "manual"
  ): Promise<{ sessionId: string; runId: string }> {
    if (trigger === "cron" && !routine.enabled) {
      throw new Error(`Routine is paused or disabled: ${routine.id}`);
    }
    if (trigger === "webhook") {
      if (!routine.enabled) {
        throw new Error(`Routine is paused or disabled: ${routine.id}`);
      }
      if (!routine.webhookEnabled) {
        throw new Error(`Webhook trigger is disabled for routine: ${routine.id}`);
      }
    }

    const settings = await this.getRawSettings();
    const allowedModes = this.managedContext?.managed
      ? this.managedContext.policy?.allowedPermissionModes
      : undefined;
    const preferredMode: PermissionMode =
      !allowedModes || allowedModes.includes("auto") ? "auto" : settings.permissionMode;

    const session = await this.createSession({
      title: `Routine: ${routine.name}`,
      permissionMode: preferredMode
    });
    this.routineRunIds.add(session.id);

    const preRunId = createId("routine_run");
    await this.emitEvent(session.id, preRunId, {
      type: "routine.triggered",
      routineId: routine.id,
      routineName: routine.name,
      trigger
    });

    const sendRes = await this.sendMessage({
      sessionId: session.id,
      content: routine.prompt
    });

    await this.driver.persistence.routines.upsert({
      ...routine,
      lastRunAt: nowIso(),
      lastStatus: "running"
    });

    return { sessionId: session.id, runId: sendRes.runId };
  }

  subscribeSessionEvents(
    sessionId: string,
    listener: (envelope: HarnessEventEnvelope) => void
  ): () => void {
    return this.driver.persistence.events.subscribe(sessionId, listener);
  }

  private async executeAgentGraph(
    sessionId: string,
    runId: string,
    input: { messages: BaseMessage[] } | Command,
    meta?: {
      userMessageId?: string;
      reuseTracer?: boolean;
      userPromptPreview?: string;
      activeSkillId?: string;
      resumeAssistantMessageId?: string;
      priorEmittedAiMessageIds?: string[];
    }
  ): Promise<void> {
    const controller = new AbortController();
    this.activeAbortControllers.set(sessionId, controller);
    const session = await this.driver.persistence.sessions.get(sessionId);
    if (!session) {
      if (this.activeAbortControllers.get(sessionId) === controller) {
        this.activeAbortControllers.delete(sessionId);
      }
      this.notifyIdleWaitersIfIdle();
      return;
    }

    let tracer: RunExecutionTracer | undefined;
    let sawInterrupt = false;

    try {
      await this.transitionStatus(sessionId, runId, "running");

      const settings = await this.getRawSettings();
      const modelTarget = this.resolveModelExecutionTarget(settings, session.modelId);

      const existingTracer = meta?.reuseTracer ? this.activeRunTracers.get(sessionId) : undefined;
      if (existingTracer) {
        tracer = existingTracer;
      } else {
        const policy = normalizeTracePolicy(settings.tracePolicy);
        const resolvedLevel = resolveEffectiveTraceLevel(policy, process.env.HARNESS_TRACE_LEVEL);
        if (resolvedLevel.expired && policy.enabled) {
          void this.updateSettings({
            tracePolicy: { enabled: false, enabledAt: null }
          }).catch(() => {});
        }
        tracer = new RunExecutionTracer({
          runId,
          sessionId,
          traceLevel: resolvedLevel.level,
          maxPayloadChars: policy.maxPayloadChars,
          maxStorageBytes: policy.maxStorageMb * 1024 * 1024,
          echoDetailToStdout: policy.echoDetailToStdout,
          userPromptPreview: meta?.userPromptPreview ?? "",
          modelTarget: {
            provider: modelTarget.config.provider,
            modelId: modelTarget.config.id,
            modelKey: modelTarget.config.model,
            modelLabel: modelTarget.config.label || modelTarget.config.model,
            source: this.resolveTokenUsageSource(modelTarget)
          },
          tracesRepo: this.driver.persistence.traces,
          logger: this.traceLogger,
          emit: (event) => {
            void this.emitEvent(sessionId, runId, event);
          },
          classifyToolCategory
        });
        this.activeRunTracers.set(sessionId, tracer);
        tracer.start();
      }

      const editedToolArgs = new Map<string, Record<string, unknown>>();
      const { agent, existingEvents, cleanupMcp } = await this.buildAgentForSession(
        session,
        settings,
        modelTarget,
        {
          runId: tracer.runId,
          activeSkillId: meta?.activeSkillId,
          onToolArgsEdited: (toolCallId, args) => editedToolArgs.set(toolCallId, args)
        }
      );
      const turnUserMessageId =
        meta?.userMessageId ?? findLastUserMessageId(resolveEffectiveEvents(existingEvents));

      const stream = await agent.stream(input as never, {
        configurable: { thread_id: sessionId },
        streamMode: ["messages", "updates"],
        subgraphs: true,
        callbacks: [tracer.callbackHandler],
        signal: controller.signal
      });

      const effectiveExistingEvents = resolveEffectiveEvents(existingEvents);
      const isResumingTurn = Boolean(meta?.reuseTracer || meta?.resumeAssistantMessageId);
      const restoredTurnState = isResumingTurn
        ? restoreInterruptedTurnState(effectiveExistingEvents, meta?.resumeAssistantMessageId)
        : null;
      const assistantMessageId =
        restoredTurnState?.assistantMessageId ??
        meta?.resumeAssistantMessageId ??
        createId("msg_ast");
      let accumulatedText = restoredTurnState?.accumulatedText ?? "";
      let accumulatedReasoning = restoredTurnState?.accumulatedReasoning ?? "";
      const toolStartTimes = new Map<string, number>();
      const completedToolCallIds = new Set<string>(
        effectiveExistingEvents.flatMap((env) =>
          env.event.type === "tool.completed" ? [env.event.toolCallId] : []
        )
      );
      let latestTodos: TodoItem[] = [];
      for (const env of effectiveExistingEvents) {
        if (env.event.type === "todo.updated") {
          latestTodos = env.event.items;
        }
      }
      let todosTouchedInRun = false;
      let executedToolInRun = false;
      let lastEmittedTodosSignature = serializeTodosSignature(latestTodos);
      const emitTodosIfChanged = async (items: TodoItem[]): Promise<void> => {
        const nextSignature = serializeTodosSignature(items);
        if (nextSignature === lastEmittedTodosSignature) return;
        latestTodos = items;
        lastEmittedTodosSignature = nextSignature;
        await this.emitEvent(sessionId, runId, {
          type: "todo.updated",
          items
        });
      };
      const activeTaskToolCallIds: string[] = [
        ...(restoredTurnState?.activeTaskToolCallIds.filter(
          (id) => !completedToolCallIds.has(id)
        ) ?? [])
      ];
      const subgraphParentToolCallIdByNs = new Map<string, string>();
      const toolAssembler = new ToolCallStreamAssembler();
      if (restoredTurnState) {
        for (const [toolCallId, info] of restoredTurnState.startedTools.entries()) {
          toolAssembler.seedExistingToolCall(toolCallId, info.toolName, info.args);
          toolStartTimes.set(toolCallId, info.startedAtMs);
        }
      }
      const thinkParser = new ThinkTagStreamParser();
      const streamedMessageIds = new Set<string>();
      const priorEmittedAiMessageIds = new Set<string>(meta?.priorEmittedAiMessageIds ?? []);
      const currentRunEmittedAiMessageIds = new Set<string>(meta?.priorEmittedAiMessageIds ?? []);
      const isHitlAfterModelNode = (nodeName: unknown): boolean =>
        typeof nodeName === "string" && nodeName.includes("HumanInTheLoopMiddleware");
      const areAllDirectToolCallsAlreadyStarted = (msg: BaseMessage): boolean => {
        const calls = (msg as AIMessage).tool_calls;
        if (!Array.isArray(calls) || calls.length === 0) return false;
        return calls.every((tc) => {
          const id = typeof tc?.id === "string" ? tc.id.trim() : "";
          return Boolean(id) && toolAssembler.hasStarted(id);
        });
      };
      let activeAiStepKey = "";
      let currentStepHadStream = false;
      let currentSegmentIndex = restoredTurnState?.currentSegmentIndex ?? 0;
      let currentSegmentKind: "none" | "activity" | "text" =
        restoredTurnState?.currentSegmentKind ?? "none";
      const usageTracker = new TurnUsageTracker();
      let emittedAssistantMessage = false;

      const resolveSegmentFor = (kind: "activity" | "text"): number => {
        if (currentSegmentKind === "none") {
          currentSegmentKind = kind;
          return currentSegmentIndex;
        }
        if (currentSegmentKind !== kind) {
          currentSegmentIndex += 1;
          currentSegmentKind = kind;
        }
        return currentSegmentIndex;
      };

      const emitRootReasoningDelta = async (delta: string): Promise<void> => {
        if (!delta) return;
        const segIdx = resolveSegmentFor("activity");
        accumulatedReasoning += delta;
        await this.emitEvent(sessionId, runId, {
          type: "reasoning.delta",
          messageId: assistantMessageId,
          delta,
          segmentIndex: segIdx
        });
      };

      const emitRootTextDelta = async (delta: string): Promise<void> => {
        if (!delta) return;
        const prevKind = currentSegmentKind;
        const segIdx = resolveSegmentFor("text");
        const needsParagraphBreak =
          prevKind === "activity" &&
          accumulatedText.length > 0 &&
          !accumulatedText.endsWith("\n") &&
          !delta.startsWith("\n");
        const effectiveDelta = needsParagraphBreak ? `\n\n${delta}` : delta;
        accumulatedText += effectiveDelta;
        await this.emitEvent(sessionId, runId, {
          type: "token.delta",
          messageId: assistantMessageId,
          delta: effectiveDelta,
          segmentIndex: segIdx
        });
      };

      const flushRootThinkParser = async (): Promise<void> => {
        const flushed = thinkParser.flush();
        if (flushed.reasoningDelta) {
          await emitRootReasoningDelta(flushed.reasoningDelta);
        }
        if (flushed.textDelta) {
          await emitRootTextDelta(flushed.textDelta);
        }
      };

      const emitToolStreamActions = async (
        actions: ReturnType<ToolCallStreamAssembler["ingestStreamChunk"]>,
        parentToolCallId?: string
      ): Promise<void> => {
        for (const action of actions) {
          if (action.kind === "started") {
            const segIdx = resolveSegmentFor("activity");
            if (!toolStartTimes.has(action.toolCallId)) {
              toolStartTimes.set(action.toolCallId, Date.now());
            }
            if (!parentToolCallId && action.toolName === "task") {
              activeTaskToolCallIds.push(action.toolCallId);
            }
            await this.emitEvent(sessionId, runId, {
              type: "tool.started",
              toolCallId: action.toolCallId,
              toolName: action.toolName,
              args: action.args,
              category: classifyToolCategory(action.toolName),
              messageId: assistantMessageId,
              ...(parentToolCallId ? { parentToolCallId } : {}),
              segmentIndex: segIdx
            });
          } else if (action.kind === "updated") {
            await this.emitEvent(sessionId, runId, {
              type: "tool.updated",
              toolCallId: action.toolCallId,
              toolName: action.toolName,
              args: action.args,
              messageId: assistantMessageId,
              ...(parentToolCallId ? { parentToolCallId } : {}),
              ...(currentSegmentKind !== "none" ? { segmentIndex: currentSegmentIndex } : {})
            });
          }
        }
      };

      const emitToolCompletedOnce = async (
        toolMsg: ToolMessage,
        parentToolCallId?: string
      ): Promise<void> => {
        const callId = toolMsg.tool_call_id ?? createId("tc");
        if (completedToolCallIds.has(callId)) return;
        completedToolCallIds.add(callId);
        const taskIdx = activeTaskToolCallIds.lastIndexOf(callId);
        if (taskIdx >= 0) {
          activeTaskToolCallIds.splice(taskIdx, 1);
        }
        const started = toolStartTimes.get(callId) ?? Date.now();
        const editedArgs = editedToolArgs.get(callId);
        if (editedArgs) {
          editedToolArgs.delete(callId);
          await emitToolStreamActions(
            [{ kind: "updated", toolCallId: callId, toolName: toolMsg.name ?? "tool", args: editedArgs }],
            parentToolCallId
          );
        }
        const resolvedArgs = editedArgs ?? toolAssembler.getResolvedArgs(callId);
        await this.emitEvent(sessionId, runId, {
          type: "tool.completed",
          toolCallId: callId,
          toolName: toolMsg.name ?? "tool",
          ...(resolvedArgs ? { args: resolvedArgs } : {}),
          result: formatToolMessageResultForEvent(toolMsg.content),
          durationMs: Math.max(1, Date.now() - started),
          isError: toolMsg.status === "error",
          messageId: assistantMessageId,
          ...(parentToolCallId ? { parentToolCallId } : {})
        });
        if (!parentToolCallId && toolMsg.name === "write_todos" && toolMsg.status !== "error") {
          todosTouchedInRun = true;
          const completedTodos = extractTodosFromWriteTodosToolCompletion(toolMsg, resolvedArgs);
          if (completedTodos !== null) {
            await emitTodosIfChanged(completedTodos);
          }
        } else if (!parentToolCallId && toolMsg.status !== "error") {
          executedToolInRun = true;
        }
      };

      try {
        for await (const rawChunk of stream as AsyncIterable<unknown>) {
          if (controller.signal.aborted) break;

          // 开启 subgraphs: true 时产出 [ns, mode, payload]，同时兼容二元组 [mode, payload]
          let ns: string[] = [];
          let mode = "";
          let payload: unknown;
          if (
            Array.isArray(rawChunk) &&
            rawChunk.length === 3 &&
            Array.isArray(rawChunk[0]) &&
            typeof rawChunk[1] === "string"
          ) {
            ns = rawChunk[0] as string[];
            mode = rawChunk[1];
            payload = rawChunk[2];
          } else if (
            Array.isArray(rawChunk) &&
            rawChunk.length === 2 &&
            typeof rawChunk[0] === "string"
          ) {
            mode = rawChunk[0];
            payload = rawChunk[1];
          } else {
            continue;
          }

          const isSubgraph = ns.length > 0;
          const nsRootKey = isSubgraph ? (ns[0] ?? ns.join("|")) : "";
          const resolveSubgraphParentToolCallId = (
            metaRec?: Record<string, unknown>
          ): string | undefined => {
            if (!isSubgraph) return undefined;
            const explicitId =
              typeof metaRec?.lc_subagent_tool_call_id === "string" &&
              metaRec.lc_subagent_tool_call_id.trim().length > 0
                ? metaRec.lc_subagent_tool_call_id.trim()
                : undefined;
            if (explicitId && nsRootKey) {
              subgraphParentToolCallIdByNs.set(nsRootKey, explicitId);
              return explicitId;
            }
            if (nsRootKey) {
              const mapped = subgraphParentToolCallIdByNs.get(nsRootKey);
              if (mapped) return mapped;
            }
            return activeTaskToolCallIds[activeTaskToolCallIds.length - 1];
          };

          if (mode === "messages" && Array.isArray(payload)) {
            const [msgChunk, msgMeta] = payload as [BaseMessage | undefined, unknown];
            if (!msgChunk) continue;

            const metaRec = (
              msgMeta && typeof msgMeta === "object" ? msgMeta : {}
            ) as Record<string, unknown>;
            const activeParentToolCallId = resolveSubgraphParentToolCallId(metaRec);
            const msgType = msgChunk.getType?.() ?? "";

            if (msgType === "ai" || msgType === "AIMessageChunk") {
              const isPriorEmittedAi =
                Boolean(msgChunk.id) && priorEmittedAiMessageIds.has(msgChunk.id!);
              if (isHitlAfterModelNode(metaRec.langgraph_node) || isPriorEmittedAi) {
                if (!isSubgraph) {
                  const hitlActions = toolAssembler.ingestStreamChunk(
                    msgChunk,
                    `hitl:${String(metaRec.run_id ?? msgChunk.id ?? "ai")}`
                  );
                  await emitToolStreamActions(hitlActions);
                }
                continue;
              }
              usageTracker.recordStreamChunk(msgChunk, msgMeta);

              if (isSubgraph) {
                const subStepKey = `${ns.join("|")}:${String(
                  metaRec.run_id ?? metaRec.langgraph_step ?? msgChunk.id ?? "sub"
                )}`;
                const subActions = toolAssembler.ingestStreamChunk(msgChunk, subStepKey);
                await emitToolStreamActions(subActions, activeParentToolCallId);
                continue;
              }

              const stepKey = String(
                metaRec.run_id ?? metaRec.langgraph_step ?? msgChunk.id ?? "root"
              );
              if (activeAiStepKey && activeAiStepKey !== stepKey) {
                await flushRootThinkParser();
                thinkParser.reset();
              }
              activeAiStepKey = stepKey;
              currentStepHadStream = true;
              if (msgChunk.id) {
                streamedMessageIds.add(msgChunk.id);
              }

              const { reasoningDelta, textDelta } = extractReasoningAndTextFromMessage(
                msgChunk,
                thinkParser
              );
              if (reasoningDelta) {
                await emitRootReasoningDelta(reasoningDelta);
              }
              if (textDelta) {
                await emitRootTextDelta(textDelta);
              }

              const toolActions = toolAssembler.ingestStreamChunk(msgChunk, stepKey);
              await emitToolStreamActions(toolActions);
            } else if (msgType === "tool" || msgType === "ToolMessageChunk") {
              await emitToolCompletedOnce(msgChunk as ToolMessage, activeParentToolCallId);
            }
          } else if (mode === "updates" && payload && typeof payload === "object") {
            const updatesObj = payload as Record<string, unknown>;

            if (isSubgraph) {
              const activeParentToolCallId = resolveSubgraphParentToolCallId();
              for (const nodeVal of Object.values(updatesObj)) {
                if (
                  nodeVal &&
                  typeof nodeVal === "object" &&
                  "messages" in nodeVal &&
                  Array.isArray((nodeVal as { messages?: unknown[] }).messages)
                ) {
                  const subMsgs = (nodeVal as { messages: BaseMessage[] }).messages;
                  for (const subMsg of subMsgs) {
                    const subType = subMsg?.getType?.() ?? "";
                    if (subType === "ai" || subType === "AIMessage") {
                      usageTracker.recordUpdateMessage(subMsg);
                      const subActions = toolAssembler.ingestStreamChunk(
                        subMsg,
                        `${ns.join("|")}:update:${subMsg.id ?? "ai"}`
                      );
                      await emitToolStreamActions(subActions, activeParentToolCallId);
                    } else if (subType === "tool") {
                      await emitToolCompletedOnce(subMsg as ToolMessage, activeParentToolCallId);
                    }
                  }
                }
              }
              continue;
            }

            // 检查节点更新中是否包含 todos、完整 AIMessage 工具参数对账、非流式回退或 __interrupt__
            for (const [nodeName, nodeVal] of Object.entries(updatesObj)) {
              if (nodeVal && typeof nodeVal === "object") {
                if (
                  "messages" in nodeVal &&
                  Array.isArray((nodeVal as { messages?: unknown[] }).messages)
                ) {
                  const nodeMsgs = (nodeVal as { messages: BaseMessage[] }).messages;
                  const lastMsg = nodeMsgs[nodeMsgs.length - 1];
                  if (
                    lastMsg &&
                    (lastMsg.getType?.() === "ai" || lastMsg.getType?.() === "AIMessage")
                  ) {
                    await flushRootThinkParser();
                    thinkParser.reset();
                    activeAiStepKey = "";

                    const isHitlEcho =
                      isHitlAfterModelNode(nodeName) ||
                      Boolean(lastMsg.id && priorEmittedAiMessageIds.has(lastMsg.id)) ||
                      (isResumingTurn &&
                        !currentStepHadStream &&
                        !(lastMsg.id && streamedMessageIds.has(lastMsg.id)) &&
                        areAllDirectToolCallsAlreadyStarted(lastMsg));

                    if (!isHitlEcho) {
                      usageTracker.recordUpdateMessage(lastMsg);
                    }

                    const wasStreamed =
                      isHitlEcho ||
                      Boolean(lastMsg.id && streamedMessageIds.has(lastMsg.id)) ||
                      currentStepHadStream;
                    currentStepHadStream = false;

                    if (lastMsg.id) {
                      currentRunEmittedAiMessageIds.add(lastMsg.id);
                    }

                    if (!wasStreamed) {
                      const fallbackParser = new ThinkTagStreamParser();
                      const extracted = extractReasoningAndTextFromMessage(lastMsg, fallbackParser);
                      const tail = fallbackParser.flush();
                      const fullReasoning = extracted.reasoningDelta + tail.reasoningDelta;
                      const fullText = extracted.textDelta + tail.textDelta;
                      if (fullReasoning) {
                        await emitRootReasoningDelta(fullReasoning);
                      }
                      if (fullText) {
                        await emitRootTextDelta(fullText);
                      }
                    }

                    const reconcileActions = toolAssembler.ingestStreamChunk(
                      lastMsg,
                      `update:${lastMsg.id ?? "ai"}`
                    );
                    await emitToolStreamActions(reconcileActions);
                  } else {
                    for (const nodeMsg of nodeMsgs) {
                      if (nodeMsg?.getType?.() === "tool") {
                        await emitToolCompletedOnce(nodeMsg as ToolMessage);
                      }
                    }
                  }
                }
                const updatedTodos = extractTodosFromUpdateValue(nodeVal);
                if (updatedTodos !== null) {
                  todosTouchedInRun = true;
                  await emitTodosIfChanged(updatedTodos);
                }
              }
            }

            if (isInterrupted(updatesObj)) {
              sawInterrupt = true;
              if (this.activeAbortControllers.get(sessionId) === controller) {
                this.activeAbortControllers.delete(sessionId);
              }
              await this.handleLangGraphInterrupt(
                sessionId,
                runId,
                updatesObj.__interrupt__,
                {
                  activeSkillId: meta?.activeSkillId,
                  assistantMessageId,
                  emittedAiMessageIds: Array.from(
                    new Set([...currentRunEmittedAiMessageIds, ...streamedMessageIds])
                  )
                }
              );
            }
          }
        }
        await flushRootThinkParser();
      } finally {
        await cleanupMcp();
      }

      if (controller.signal.aborted || this.deletedSessionIds.has(sessionId)) {
        if (tracer && this.activeRunTracers.get(sessionId) === tracer) {
          this.activeRunTracers.delete(sessionId);
          await tracer.finish("aborted", { errorMessage: "Aborted" }).catch(() => {});
        }
        return;
      }

      const rawUsage = usageTracker.summarize();
      const turnUsage =
        rawUsage.totalTokens > 0 ? this.buildTurnTokenUsageSummary(rawUsage, modelTarget) : undefined;
      if (turnUsage) {
        await this.recordLocalUsage(turnUsage).catch(() => {});
      }

      // 触发结构化中断挂起等待用户决策时，工具与当前助手消息均未完结，不得提前发射 message.completed
      if (!sawInterrupt && (accumulatedText.trim() || accumulatedReasoning.trim())) {
        emittedAssistantMessage = true;
        await this.emitEvent(sessionId, runId, {
          type: "message.completed",
          messageId: assistantMessageId,
          content: accumulatedText,
          reasoning: accumulatedReasoning || undefined,
          ...(turnUsage ? { usage: turnUsage } : {})
        });
      } else if (turnUsage) {
        await this.emitEvent(sessionId, runId, {
          type: "usage.recorded",
          messageId: assistantMessageId,
          usage: turnUsage
        });
      }

      if (!sawInterrupt && !controller.signal.aborted) {
        let stateSnapshot = await agent.graph
          .getState({ configurable: { thread_id: sessionId } })
          .catch(() => null);
        const snapshotTodos = normalizeRawTodos(
          (stateSnapshot?.values as { todos?: unknown } | undefined)?.todos
        );
        if (snapshotTodos !== null && (snapshotTodos.length > 0 || latestTodos.length > 0)) {
          await emitTodosIfChanged(snapshotTodos);
        }
        if (emittedAssistantMessage && (todosTouchedInRun || executedToolInRun)) {
          const reconciledTodos = reconcileTodosOnRunCompletion(latestTodos);
          if (reconciledTodos) {
            await emitTodosIfChanged(reconciledTodos);
            const updatedConfig = await agent.graph
              .updateState(
                { configurable: { thread_id: sessionId } },
                {
                  todos: reconciledTodos.map((item) => ({
                    content: item.content,
                    status: item.status === "cancelled" ? "completed" : item.status
                  }))
                }
              )
              .catch(() => null);
            if (updatedConfig) {
              const refreshedSnapshot = await agent.graph
                .getState({ configurable: { thread_id: sessionId } })
                .catch(() => null);
              if (refreshedSnapshot) {
                stateSnapshot = refreshedSnapshot;
              }
            }
          }
        }
        const checkpointId =
          typeof stateSnapshot?.config?.configurable?.checkpoint_id === "string"
            ? stateSnapshot.config.configurable.checkpoint_id
            : undefined;
        if (checkpointId) {
          const parentCheckpointId =
            typeof stateSnapshot?.parentConfig?.configurable?.checkpoint_id === "string"
              ? stateSnapshot.parentConfig.configurable.checkpoint_id
              : undefined;
          const stateMessages = (
            stateSnapshot?.values as { messages?: unknown[] } | undefined
          )?.messages;
          await this.emitEvent(sessionId, runId, {
            type: "checkpoint.recorded",
            checkpointId,
            parentCheckpointId,
            userMessageId: turnUserMessageId,
            assistantMessageId: emittedAssistantMessage ? assistantMessageId : undefined,
            messageCount: Array.isArray(stateMessages) ? stateMessages.length : undefined
          });
        }

        if (tracer && this.activeRunTracers.get(sessionId) === tracer) {
          this.activeRunTracers.delete(sessionId);
          await tracer.finish("completed", { fallbackUsage: turnUsage }).catch(() => {});
        }
        await this.flushEmits(sessionId);
        if (this.activeAbortControllers.get(sessionId) === controller) {
          this.activeAbortControllers.delete(sessionId);
        }
        await this.transitionStatus(sessionId, runId, "idle");
      } else if (sawInterrupt) {
        if (
          tracer &&
          this.activeRunTracers.get(sessionId) === tracer &&
          this.pendingInterrupts.has(sessionId)
        ) {
          await tracer.finish("interrupted").catch(() => {});
        }
        await this.flushEmits(sessionId);
      }
    } catch (err) {
      if (controller.signal.aborted || this.deletedSessionIds.has(sessionId)) {
        if (tracer && this.activeRunTracers.get(sessionId) === tracer) {
          this.activeRunTracers.delete(sessionId);
          await tracer.finish("aborted", { errorMessage: "Aborted" }).catch(() => {});
        }
        return;
      }
      this.pendingInterrupts.delete(sessionId);
      const message = err instanceof Error ? err.message : String(err);
      if (tracer && this.activeRunTracers.get(sessionId) === tracer) {
        this.activeRunTracers.delete(sessionId);
        await tracer.finish("error", { errorMessage: message }).catch(() => {});
      }
      const isQuota =
        /QUOTA_EXCEEDED|quota exceeded|insufficient_quota|402 Payment Required/i.test(message);
      await this.emitEvent(sessionId, runId, {
        type: "error",
        code: isQuota ? "QUOTA_EXCEEDED" : "ENGINE_EXECUTION_ERROR",
        message,
        recoverable: true
      });
      await this.transitionStatus(sessionId, runId, "error", message);
    } finally {
      if (this.activeAbortControllers.get(sessionId) === controller) {
        this.activeAbortControllers.delete(sessionId);
      }
      if (this.deletedSessionIds.has(sessionId)) {
        this.activeRunTracers.delete(sessionId);
        await this.deleteCheckpointerThread(sessionId).catch(() => {});
      }
      this.notifyIdleWaitersIfIdle();
    }
  }

  private async handleLangGraphInterrupt(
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

    const activeTracer = this.activeRunTracers.get(sessionId);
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
      await this.transitionStatus(sessionId, runId, "awaiting_clarification", payload.title);
      await this.emitEvent(sessionId, runId, {
        type: "clarification.requested",
        interruptId,
        title: payload.title,
        description: payload.description,
        questions: payload.questions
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
      await this.transitionStatus(sessionId, runId, "awaiting_takeover", payload.message);
      await this.emitEvent(sessionId, runId, {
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
      await this.transitionStatus(
        sessionId,
        runId,
        "awaiting_approval",
        `等待确认实施计划：${payload.planTitle}`
      );
      await this.emitEvent(sessionId, runId, {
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
      await this.transitionStatus(
        sessionId,
        runId,
        "awaiting_approval",
        `Approval required for ${payload.toolName}`
      );
      await this.emitEvent(sessionId, runId, {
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
    await this.transitionStatus(
      sessionId,
      runId,
      "awaiting_approval",
      firstAction ? `Approval required for ${firstAction.name}` : "Approval required"
    );
    await this.emitEvent(sessionId, runId, {
      type: "approval.requested",
      interruptId,
      toolName: firstAction?.name ?? "tool",
      args: (firstAction?.args ?? {}) as Record<string, unknown>,
      description:
        firstAction?.description ??
        `Approve execution of ${firstAction?.name ?? "tool"}?`,
      allowedDecisions: ["approve", "edit", "reject"]
    });
  }

  private createModelFactoryOptionsForTarget(
    target: ResolvedModelExecutionTarget,
    sessionId: string,
    callSource: "interactive" | "routine",
    isEphemeral = false,
    traceRunId?: string
  ): ModelFactoryOptions {
    if (!target.viaControlPlaneGateway) {
      return this.modelFactoryOptions;
    }
    return {
      ...this.modelFactoryOptions,
      gatewayRetry: true,
      extraHeaders: {
        ...this.modelFactoryOptions.extraHeaders,
        "x-harness-session-id": sessionId,
        "x-harness-call-source": callSource,
        ...(traceRunId ? { "x-harness-run-id": traceRunId } : {}),
        ...(isEphemeral ? { "x-harness-session-ephemeral": "true" } : {})
      }
    };
  }

  private resolveSessionModelConfig(baseConfig: ModelConfig, session: SessionSummary): ModelConfig {
    if (session.reasoningEffort !== undefined) {
      return {
        ...baseConfig,
        reasoningEffort: session.reasoningEffort
      };
    }
    return baseConfig;
  }

  private async buildAgentForSession(
    session: SessionSummary,
    settings: HarnessSettings,
    primaryTarget: ResolvedModelExecutionTarget,
    options?: {
      runId?: string;
      activeSkillId?: string;
      onToolArgsEdited?: ToolPermissionMiddlewareOptions["onToolArgsEdited"];
    }
  ): Promise<{
    agent: DeepAgent;
    model: ReturnType<typeof createChatModel>;
    modelConfig: ModelConfig;
    telemetryBaseOptions: Omit<Parameters<typeof buildContextSnapshot>[1], never>;
    existingEvents: HarnessEventEnvelope[];
    cleanupMcp: () => Promise<void>;
  }> {
    const callSource = this.routineRunIds.has(session.id) ? "routine" : "interactive";
    const isEphemeral = Boolean(session.isEphemeral);
    const modelConfig = this.resolveSessionModelConfig(primaryTarget.config, session);
    const model = createChatModel(
      modelConfig,
      this.createModelFactoryOptionsForTarget(
        primaryTarget,
        session.id,
        callSource,
        isEphemeral,
        options?.runId
      )
    );
    await this.flushEmits(session.id);
    const effectiveSettings =
      normalizeWorkspaceOverrideKey(session.workspaceRoot) ===
      normalizeWorkspaceOverrideKey(this.driver.fs.getRootPath())
        ? settings
        : await this.getRawSettings(session.workspaceRoot);
    const allowedMcpServers = this.getAllowedMcpServers(effectiveSettings);
    const [mcpToolset, { skills, memoryFiles }, existingEvents, groupCtx] = await Promise.all([
      this.mcpManager.loadEnabledTools(allowedMcpServers, {
        resolveOAuthHeader: (srv) => this.resolveMcpOAuthHeader(srv)
      }),
      this.loadActiveSkillsAndMemories(session.workspaceRoot, effectiveSettings),
      this.driver.persistence.events.readAfter(session.id, 0),
      this.resolveSessionGroupContext(session.groupId, session.workspaceRoot)
    ]);
    for (const srv of allowedMcpServers) {
      if (mcpToolset.serverAssets[srv.id] !== undefined) {
        this.mcpAssetsCache.set(srv.id, mcpToolset.serverAssets[srv.id]!);
      }
      if (mcpToolset.serverCapabilities[srv.id] !== undefined) {
        this.mcpCapabilitiesCache.set(srv.id, mcpToolset.serverCapabilities[srv.id]!);
      }
    }
    const failureById = new Map(mcpToolset.failures.map((f) => [f.serverId, f]));
    const succeededSet = new Set(mcpToolset.succeededServerIds);
    const hasMcpRuntimeSync = allowedMcpServers.some((srv) => {
      const failure = failureById.get(srv.id);
      if (failure) {
        return (
          srv.toolCount !== 0 ||
          srv.lastTestStatus !== "error" ||
          srv.lastTestError !== failure.error
        );
      }
      if (succeededSet.has(srv.id)) {
        const counted = mcpToolset.serverToolCounts[srv.id];
        const resCount = mcpToolset.serverResourceCounts[srv.id];
        const promptCount = mcpToolset.serverPromptCounts[srv.id];
        const resChanged =
          resCount !== undefined &&
          (resCount > 0 || srv.resourceCount !== undefined) &&
          resCount !== srv.resourceCount;
        const promptChanged =
          promptCount !== undefined &&
          (promptCount > 0 || srv.promptCount !== undefined) &&
          promptCount !== srv.promptCount;
        return (
          (counted !== undefined && counted !== srv.toolCount) ||
          resChanged ||
          promptChanged ||
          srv.lastTestStatus === "error" ||
          Boolean(srv.lastTestError)
        );
      }
      return false;
    });
    if (hasMcpRuntimeSync) {
      const savedRaw = await this.driver.persistence.settings.get();
      if (savedRaw) {
        const normalized = normalizeHarnessSettings(savedRaw, this.defaultSettings);
        const userIdSet = new Set(normalized.mcpServers.map((s) => s.id));
        let userSettingsChanged = false;
        const syncedMcp = normalized.mcpServers.map((srv) => {
          const failure = failureById.get(srv.id);
          if (failure) {
            userSettingsChanged = true;
            return {
              ...srv,
              toolCount: 0,
              lastTestedAt: failure.testedAt,
              lastTestStatus: "error" as const,
              lastTestError: failure.error
            };
          }
          if (succeededSet.has(srv.id)) {
            const counted = mcpToolset.serverToolCounts[srv.id];
            const resCount = mcpToolset.serverResourceCounts[srv.id];
            const promptCount = mcpToolset.serverPromptCounts[srv.id];
            const resChanged =
              resCount !== undefined &&
              (resCount > 0 || srv.resourceCount !== undefined) &&
              resCount !== srv.resourceCount;
            const promptChanged =
              promptCount !== undefined &&
              (promptCount > 0 || srv.promptCount !== undefined) &&
              promptCount !== srv.promptCount;
            const recovered = srv.lastTestStatus === "error" || Boolean(srv.lastTestError);
            if (
              (counted !== undefined && counted !== srv.toolCount) ||
              resChanged ||
              promptChanged ||
              recovered
            ) {
              userSettingsChanged = true;
            }
            return {
              ...srv,
              toolCount: counted ?? srv.toolCount,
              ...(resCount !== undefined && (resCount > 0 || srv.resourceCount !== undefined)
                ? { resourceCount: resCount }
                : {}),
              ...(promptCount !== undefined && (promptCount > 0 || srv.promptCount !== undefined)
                ? { promptCount }
                : {}),
              ...(recovered
                ? {
                    lastTestedAt: nowIso(),
                    lastTestStatus: "ok" as const,
                    lastTestError: undefined
                  }
                : {})
            };
          }
          return srv;
        });
        if (userSettingsChanged) {
          await this.driver.persistence.settings.save({ ...normalized, mcpServers: syncedMcp });
        }

        const projectOnlyServers = allowedMcpServers.filter(
          (srv) => srv.scope === "project" && !userIdSet.has(srv.id)
        );
        if (projectOnlyServers.length > 0) {
          const currentOverrides = await this.getProjectMcpOverrides(session.workspaceRoot);
          let overridesChanged = false;
          const nextOverrides: Record<string, ProjectMcpLocalOverride> = { ...currentOverrides };
          for (const srv of projectOnlyServers) {
            const prevOv = nextOverrides[srv.id] ?? {};
            const failure = failureById.get(srv.id);
            if (failure) {
              nextOverrides[srv.id] = {
                ...prevOv,
                toolCount: 0,
                lastTestedAt: failure.testedAt,
                lastTestStatus: "error",
                lastTestError: failure.error
              };
              overridesChanged = true;
            } else if (succeededSet.has(srv.id)) {
              const counted = mcpToolset.serverToolCounts[srv.id];
              const resCount = mcpToolset.serverResourceCounts[srv.id];
              const promptCount = mcpToolset.serverPromptCounts[srv.id];
              const resChanged =
                resCount !== undefined &&
                (resCount > 0 || srv.resourceCount !== undefined) &&
                resCount !== srv.resourceCount;
              const promptChanged =
                promptCount !== undefined &&
                (promptCount > 0 || srv.promptCount !== undefined) &&
                promptCount !== srv.promptCount;
              const recovered = srv.lastTestStatus === "error" || Boolean(srv.lastTestError);
              if (
                (counted !== undefined && counted !== srv.toolCount) ||
                resChanged ||
                promptChanged ||
                recovered
              ) {
                nextOverrides[srv.id] = {
                  ...prevOv,
                  toolCount: counted ?? srv.toolCount,
                  ...(resCount !== undefined && (resCount > 0 || srv.resourceCount !== undefined)
                    ? { resourceCount: resCount }
                    : {}),
                  ...(promptCount !== undefined &&
                  (promptCount > 0 || srv.promptCount !== undefined)
                    ? { promptCount }
                    : {}),
                  ...(recovered
                    ? {
                        lastTestedAt: nowIso(),
                        lastTestStatus: "ok",
                        lastTestError: undefined
                      }
                    : {})
                };
                overridesChanged = true;
              }
            }
          }
          if (overridesChanged) {
            await this.saveProjectMcpOverrides(session.workspaceRoot, nextOverrides);
          }
        }
      }
    }
    const allMcpWarnings = [...mcpToolset.failures, ...mcpToolset.partialFailures];
    const cloudValidationOpts = this.getCloudOneClickValidationOptions();
    const isCloudSandbox = this.isCloudManagedSandbox();
    const normalizedWarnings = await Promise.all(
      allMcpWarnings.map(async (f) => {
        const srv = allowedMcpServers.find((s) => s.id === f.serverId);
        if (
          isCloudSandbox &&
          srv &&
          isCloudOneClickMcpServer(srv, cloudValidationOpts) &&
          this.isAuthFailureError(f.error)
        ) {
          await this.reportCloudConnectionExpired(srv.id, f.error, this.managedContext).catch(
            () => {}
          );
          return {
            serverId: f.serverId,
            serverName: f.serverName,
            ...(f.transport ? { transport: f.transport } : {}),
            error: `${f.serverName} 授权已失效，请在设置中重新连接。`
          };
        }
        return {
          serverId: f.serverId,
          serverName: f.serverName,
          ...(f.transport ? { transport: f.transport } : {}),
          error: f.error
        };
      })
    );
    if (options?.runId && normalizedWarnings.length > 0) {
      await this.emitEvent(session.id, options.runId, {
        type: "mcp.warning",
        failures: normalizedWarnings
      });
    }
    const initialArtifactVersions = buildArtifactVersionMap(existingEvents);

    const checkpointer =
      (this.driver.persistence.checkpointer as BaseCheckpointSaver | undefined) ??
      this.fallbackCheckpointer;

    const readSkillFile = this.driver.env.readSkillFile?.bind(this.driver.env);
    const selectedSkill = options?.activeSkillId
      ? skills.find((s) => s.id === options.activeSkillId)
      : undefined;
    const skillAllowedTools =
      selectedSkill?.allowedTools && selectedSkill.allowedTools.length > 0
        ? normalizeToolRulePatternList(selectedSkill.allowedTools)
        : undefined;
    let selectedSkillPromptBlock = "";
    if (selectedSkill) {
      const skillBody = readSkillFile
        ? await readSkillFile(session.workspaceRoot, selectedSkill.path).catch(() => null)
        : null;
      const allowedLine =
        skillAllowedTools && skillAllowedTools.length > 0
          ? `\nAllowed tools for this turn: ${skillAllowedTools.join(", ")}`
          : "";
      selectedSkillPromptBlock = `\n\n[Explicitly Selected Skill: ${selectedSkill.id}]\nPath: ${selectedSkill.path}${allowedLine}${
        skillBody ? `\n\n${skillBody}` : ""
      }`;
    }

    const orgDeniedTools = this.managedContext?.managed
      ? (this.managedContext.policy?.deniedTools ?? [])
      : [];
    const normalizedRules = normalizeToolPermissionRules(settings.toolPermissionRules);

    const mcpResourcesPromptLines: string[] = [];
    for (const srv of allowedMcpServers) {
      const cap = mcpToolset.serverCapabilities[srv.id];
      if (!cap || cap.resources.length === 0) continue;
      const matchingTool = mcpToolset.tools.find(
        (t) =>
          t.name === `${srv.id}__read_mcp_resource` ||
          t.name === `${srv.id}__harness_read_mcp_resource`
      );
      if (!matchingTool) continue;
      const { decision } = resolveToolPermissionDecision(
        matchingTool.name,
        session.permissionMode,
        normalizedRules,
        orgDeniedTools,
        skillAllowedTools
      );
      if (decision === "deny") continue;
      for (const res of cap.resources) {
        if (mcpResourcesPromptLines.length >= 40) break;
        mcpResourcesPromptLines.push(
          `- [${srv.name} | tool=${matchingTool.name}] ${res.uri} (${res.title || res.name}${res.isTemplate ? ", template" : ""})${res.description ? `: ${res.description}` : ""}`
        );
      }
    }
    const mcpResourcesPromptBlock =
      mcpResourcesPromptLines.length > 0
        ? `\n\n[Available MCP Resources]\nWhen helpful, call the listed \`<serverId>__read_mcp_resource\` tool by URI or resource name:\n${mcpResourcesPromptLines.join("\n")}`
        : "";

    const systemPrompt = `${this.buildSystemPrompt(settings, groupCtx, { includeReferences: true, permissionMode: session.permissionMode })}${selectedSkillPromptBlock}${mcpResourcesPromptBlock}`;
    const telemetrySystemPromptText = this.buildSystemPrompt(settings, groupCtx, {
      includeReferences: false,
      permissionMode: session.permissionMode
    });

    const initialPermissionMode = normalizePermissionMode(session.permissionMode);
    this.sessionLivePermissionModes.set(session.id, initialPermissionMode);
    const getLivePermissionMode = (): PermissionMode =>
      this.sessionLivePermissionModes.get(session.id) ?? initialPermissionMode;
    const getAllowedModes = (): PermissionMode[] | undefined => this.getAllowedPermissionModes();
    const getSessionAllowedSet = (): Set<string> => {
      let set = this.sessionAllowedTools.get(session.id);
      if (!set) {
        set = new Set<string>();
        this.sessionAllowedTools.set(session.id, set);
      }
      return set;
    };
    const applyLiveModeSwitch = async (nextMode: PermissionMode, reason: string): Promise<void> => {
      const normalizedNext = normalizePermissionMode(nextMode);
      this.assertPermissionModeAllowed(normalizedNext);
      const prevMode = getLivePermissionMode();
      this.sessionLivePermissionModes.set(session.id, normalizedNext);
      if (prevMode === normalizedNext) return;
      await this.driver.persistence.sessions.update(session.id, {
        permissionMode: normalizedNext,
        updatedAt: nowIso()
      });
      await this.emitEvent(session.id, "mode", {
        type: "session.permission_mode_changed",
        permissionMode: normalizedNext,
        previousPermissionMode: prevMode,
        reason
      });
    };

    const getDynamicFsPermissions = (): FilesystemPermission[] =>
      getLivePermissionMode() === "plan"
        ? [
            { operations: ["write"], paths: ["/plans/**"], mode: "allow" },
            { operations: ["write"], paths: ["/**"], mode: "deny" }
          ]
        : [];

    const classifierModel: BaseChatModel | null =
      this.autoClassifierModel !== undefined
        ? this.autoClassifierModel
        : modelConfig.provider === "mock"
          ? null
          : createChatModel(
              {
                ...modelConfig,
                reasoningEffort: "off",
                temperature: 0,
                maxOutputTokens: Math.min(modelConfig.maxOutputTokens, 256)
              },
              this.createModelFactoryOptionsForTarget(primaryTarget, session.id, callSource, isEphemeral)
            );
    const interruptOn: Record<string, boolean | InterruptOnConfig> | undefined = undefined;

    const enabledModels = getEnabledModels(settings);
    const fallbackModels = modelConfig.fallbackModels
      .filter((id) => enabledModels.some((m) => m.id === id))
      .map((id) => {
        try {
          return this.resolveModelExecutionTarget(settings, id, true);
        } catch {
          return null;
        }
      })
      .filter((m): m is ResolvedModelExecutionTarget => Boolean(m))
      .map((target) =>
        createChatModel(
          this.resolveSessionModelConfig(target.config, session),
          this.createModelFactoryOptionsForTarget(target, session.id, callSource, isEphemeral)
        )
      );

    const emitForRun = (event: HarnessEvent) => {
      void this.emitEvent(session.id, "telemetry", event);
    };

    const telemetryBaseOptions = {
      totalTokens: modelConfig.contextWindowTokens,
      autocompactThresholdRatio: settings.autocompactThresholdRatio,
      autocompactBufferRatio: settings.autocompactBufferRatio,
      systemPromptText: telemetrySystemPromptText,
      mcpAssets: mcpToolset.assets,
      skills,
      memoryFiles,
      groupName: groupCtx.group?.name,
      groupInstructionsActive: Boolean(groupCtx.instructions),
      groupReferences: groupCtx.referenceAssets,
      systemToolDefsText: this.getActiveSystemToolDefsText()
    };
    const staticOverheadTokens = computeStaticContextTokens(telemetryBaseOptions);

    const workspaceRoot = session.workspaceRoot;
    const sessionFs = this.resolveFsForRoot(workspaceRoot);
    const activeSkillIds = new Set(skills.map((s) => s.id));
    const activeMemoryPaths = new Set(memoryFiles.map((m) => m.path));
    const listSkillEntries = this.driver.env.listSkillEntries?.bind(this.driver.env);
    const readMemoryFile = this.driver.env.readMemoryFile?.bind(this.driver.env);
    const writeMemoryFile = this.driver.env.writeMemoryFile?.bind(this.driver.env);

    const resolveActiveSkillIdFromPath = (relativePath: string): string | null => {
      if (!relativePath || relativePath.includes("\0") || relativePath.includes("\\")) {
        return null;
      }
      const rawSegments = relativePath.split("/").filter(Boolean);
      if (rawSegments.some((seg) => seg === "." || seg === "..")) {
        return null;
      }
      const normalized = relativePath.replace(/^\/+/, "");
      const withoutPrefix = normalized.startsWith("skills/")
        ? normalized.slice("skills/".length)
        : normalized;
      const skillId = withoutPrefix.split("/").filter(Boolean)[0];
      return skillId && activeSkillIds.has(skillId) ? skillId : null;
    };

    const skillsSource: SkillsBackendSource | undefined = readSkillFile
      ? {
          listSkills: async () => skills,
          ...(listSkillEntries
            ? {
                listSkillEntries: async (relativePath) => {
                  if (!resolveActiveSkillIdFromPath(relativePath)) {
                    return null;
                  }
                  return listSkillEntries(workspaceRoot, relativePath);
                }
              }
            : {}),
          readSkillFile: async (relativePath) => {
            if (!resolveActiveSkillIdFromPath(relativePath)) {
              return null;
            }
            return readSkillFile(workspaceRoot, relativePath);
          }
        }
      : undefined;

    const memoriesSource: MemoriesBackendSource | undefined = readMemoryFile
      ? {
          listMemoryFiles: async () => memoryFiles,
          readMemoryFile: async (memoryPath) => {
            if (!activeMemoryPaths.has(memoryPath)) {
              return null;
            }
            return readMemoryFile(workspaceRoot, memoryPath);
          },
          writeMemoryFile: writeMemoryFile
            ? async (memoryPath, content) => writeMemoryFile(workspaceRoot, memoryPath, content)
            : undefined
        }
      : undefined;

    // 每次图执行入口重置线程检查点内缓存的技能与记忆快照，确保启停和在线编辑在下一轮即时生效
    const dynamicAssetsRefreshMiddleware = createMiddleware({
      name: "DynamicAssetsRefreshMiddleware",
      stateSchema: new StateSchema({
        skillsMetadata: skillsMetadataValue,
        memoryContents: z.record(z.string(), z.string()).optional()
      }),
      beforeAgent: async () => {
        const memoryContents: Record<string, string> = {};
        if (readMemoryFile) {
          for (const mem of memoryFiles) {
            const body = await readMemoryFile(workspaceRoot, mem.path);
            if (body) {
              memoryContents[mem.path] = body;
            }
          }
        }
        return {
          skillsMetadata: null,
          memoryContents
        };
      }
    });

    const compositeBackend = createHarnessCompositeBackend(
      sessionFs,
      this.driver.shell,
      this.storeAdapter,
      skillsSource,
      memoriesSource
    );

    const getSessionApprovalCache = (): Map<string, ToolApprovalInterruptPayload> => {
      let cache = this.sessionApprovalCaches.get(session.id);
      if (!cache) {
        cache = new Map<string, ToolApprovalInterruptPayload>();
        this.sessionApprovalCaches.set(session.id, cache);
      }
      return cache;
    };
    const customMiddlewares = [
      createToolPermissionMiddleware({
        getPermissionMode: getLivePermissionMode,
        rules: normalizedRules,
        orgDeniedTools,
        skillAllowedTools,
        activeSkillName: selectedSkill?.id,
        getSessionAllowedTools: getSessionAllowedSet,
        getAllowedPermissionModes: getAllowedModes,
        approvalCache: getSessionApprovalCache(),
        classifierModel,
        classifierTimeoutMs: this.autoClassifierTimeoutMs,
        onToolArgsEdited: options?.onToolArgsEdited,
        onApprovalGranted: async ({ toolName, rememberForSession, switchPermissionMode }) => {
          if (rememberForSession) {
            getSessionAllowedSet().add(toolName);
          }
          if (switchPermissionMode) {
            await applyLiveModeSwitch(
              switchPermissionMode,
              `审批通过并切换为「${getPermissionModeLabel(switchPermissionMode)}」`
            );
          }
        }
      }),
      createPlanModeMiddleware({
        getPermissionMode: getLivePermissionMode,
        getAllowedPermissionModes: getAllowedModes,
        readPlanFile: async (planPath) => {
          const cleaned = planPath.replaceAll("\\", "/").replace(/^\/+/, "");
          if (!cleaned || cleaned.includes("..")) return null;
          const virtualPath = `/${cleaned}`;
          for (const candidate of [virtualPath, cleaned]) {
            try {
              const raw = await sessionFs.readRaw(candidate);
              if (Array.isArray(raw.content)) {
                return raw.content.join("\n");
              }
            } catch {
              // 尝试下一种路径格式
            }
          }
          return null;
        },
        onPlanApproved: async (targetMode) => {
          await applyLiveModeSwitch(
            targetMode,
            `计划已批准，执行模式切换为「${getPermissionModeLabel(targetMode)}」`
          );
        }
      }),
      createEnhancedFilesystemMiddleware({
        backend: compositeBackend,
        getPermissions: getDynamicFsPermissions,
        readTracker: this.getSessionReadTracker(session.id),
        onFileWritten: (info) => {
          const norm = normalizeLibraryFilePath(info.path);
          if (!norm || isExcludedLibraryFilePath(norm)) return;
          const name = norm.split("/").pop() || norm;
          const mimeType = inferMimeTypeFromFilename(name);
          emitForRun({
            type: "file.produced",
            file: {
              fileId: createId("file"),
              path: norm,
              name,
              category: classifyLibraryCategoryFromPath(norm, mimeType),
              mimeType,
              sizeBytes: info.sizeBytes,
              deliveryRole: info.deliveryRole,
              ...(info.deliverableId ? { deliverableId: info.deliverableId } : {}),
              source: "bot_produced",
              createdAt: nowIso()
            }
          });
        }
      }),
      createExploreTaskGuardMiddleware(),
      createPlanTaskGuardMiddleware({ getPermissionMode: getLivePermissionMode }),
      createWebToolsMiddleware({
        webTools: this.managedContext?.managed ? this.managedContext.webTools : undefined,
        llmToken: this.managedContext?.managed ? this.managedContext.llmToken : undefined,
        sessionId: session.id,
        callSource,
        fetchImpl: createResilientGatewayFetch(
          this.webToolsFetchImpl ?? this.modelFactoryOptions.fetchImpl ?? fetch
        )
      }),
      dynamicAssetsRefreshMiddleware,
      createHarnessTodoListMiddleware(),
      createToolCallLimitMiddleware({
        threadLimit: this.toolCallLimit.threadLimit,
        runLimit: this.toolCallLimit.runLimit,
        exemptToolNames: ["write_todos"],
        exemptRunLimit: this.toolCallLimit.exemptRunLimit
      }),
      ...(fallbackModels.length > 0 ? [modelFallbackMiddleware(...fallbackModels)] : []),
      createAutoCompactionMiddleware({
        model,
        totalTokens: modelConfig.contextWindowTokens,
        autocompactThresholdRatio: settings.autocompactThresholdRatio,
        staticOverheadTokens,
        emit: emitForRun
      }),
      createClarifyingCardMiddleware(),
      createSteeringMiddleware(session.id, this.steeringMailbox, emitForRun),
      createDiffTrackerMiddleware(sessionFs, emitForRun),
      createBrowserTakeoverMiddleware(this.driver.browser),
      createArtifactEmitterMiddleware(emitForRun, initialArtifactVersions, {
        onDeliverFile: async ({ filePath, deliverableId, title }) => {
          const resolved = await resolveDeliverableFileForFs(sessionFs, filePath, { title });
          if ("error" in resolved) return resolved;
          emitForRun({
            type: "file.produced",
            file: {
              fileId: createId("file"),
              path: resolved.path,
              name: resolved.name,
              category: classifyLibraryCategoryFromPath(resolved.path, resolved.mimeType),
              mimeType: resolved.mimeType,
              sizeBytes: resolved.sizeBytes,
              deliveryRole: "final",
              ...(deliverableId ? { deliverableId } : {}),
              source: "bot_produced",
              createdAt: nowIso()
            }
          });
          return resolved;
        }
      }),
      createContextTelemetryMiddleware({
        ...telemetryBaseOptions,
        emit: emitForRun
      }),
      createExecutionTracerMiddleware(() => this.activeRunTracers.get(session.id))
    ];

    const subagentFallbackMiddleware =
      fallbackModels.length > 0
        ? [modelFallbackMiddleware(...fallbackModels) as never]
        : undefined;

    const subagents: SubAgent[] = [
      createExploreSubagent({
        backend: compositeBackend,
        rules: normalizedRules,
        orgDeniedTools,
        interruptOn,
        extraMiddleware: subagentFallbackMiddleware
      }),
      ...(session.permissionMode === "plan"
        ? [
            createPlanSubagent({
              backend: compositeBackend,
              rules: normalizedRules,
              orgDeniedTools,
              interruptOn,
              extraMiddleware: subagentFallbackMiddleware
            })
          ]
        : []),
      {
        name: "code-reviewer",
        description: "Reviews code changes, diffs, and test results in an isolated context.",
        systemPrompt: "Inspect git diffs and modified files carefully for correctness and regressions.",
        ...(subagentFallbackMiddleware ? { middleware: subagentFallbackMiddleware } : {})
      }
    ];

    const skillPaths = skills.length > 0 ? ["/skills/"] : undefined;
    const memoryPaths = memoryFiles.map((m) => m.path);

    const agent = createDeepAgent({
      name: "tracking-harness-agent",
      model,
      tools: mcpToolset.tools,
      systemPrompt,
      backend: compositeBackend,
      store: this.storeAdapter,
      checkpointer,
      middleware: customMiddlewares as never,
      subagents,
      // 路径级写权限（如规划模式仅允许 /plans/**）由主代理的 createEnhancedFilesystemMiddleware 强制执行，
      // 避免 createDeepAgent 内部默认 FilesystemMiddleware 在支持 execute 的 CompositeBackend 上触发构造异常。
      permissions: [],
      interruptOn,
      skills: skillPaths,
      memory: memoryPaths.length > 0 ? memoryPaths : undefined
    });

    this.activeAgents.set(session.id, agent as unknown as DeepAgent);
    return {
      agent: agent as unknown as DeepAgent,
      model,
      modelConfig,
      telemetryBaseOptions,
      existingEvents,
      cleanupMcp: mcpToolset.close
    };
  }

  private getActiveSystemToolDefsText(): string {
    const wt = this.managedContext?.managed ? this.managedContext.webTools : undefined;
    if (!wt?.enabled || !wt.gatewayBaseUrl || !this.managedContext?.llmToken?.trim()) {
      return DEFAULT_SYSTEM_TOOL_DEFS_TEXT;
    }
    const extra: string[] = [];
    if (wt.searchEnabled) extra.push("web_search");
    if (wt.fetchEnabled) extra.push("web_fetch");
    return extra.length > 0
      ? `${DEFAULT_SYSTEM_TOOL_DEFS_TEXT} ${extra.join(" ")}`
      : DEFAULT_SYSTEM_TOOL_DEFS_TEXT;
  }

  private async resolveSessionGroupContext(
    groupId: string | undefined,
    workspaceRoot: string
  ): Promise<{
    group: SessionGroup | null;
    instructions: string;
    referencesPromptBlock: string;
    referenceAssets: ContextAssetItem[];
  }> {
    if (!groupId) {
      return { group: null, instructions: "", referencesPromptBlock: "", referenceAssets: [] };
    }
    const group = await this.driver.persistence.sessionGroups.get(groupId);
    if (!group) {
      return { group: null, instructions: "", referencesPromptBlock: "", referenceAssets: [] };
    }

    const instructions = group.systemInstructions?.trim() ?? "";
    const references = group.references ?? [];
    if (references.length === 0) {
      return { group, instructions, referencesPromptBlock: "", referenceAssets: [] };
    }

    const MAX_PER_FILE_CHARS = 24_576;
    const MAX_TOTAL_CHARS = 65_536;
    let remainingBudget = MAX_TOTAL_CHARS;
    const sessionFs = this.resolveFsForRoot(workspaceRoot);
    const sections: string[] = [];
    const referenceAssets: ContextAssetItem[] = [];

    for (const ref of references) {
      const rawPath = ref.path.replaceAll("\\", "/").trim();
      const displayName = ref.label?.trim() || rawPath;
      const segments = rawPath.split("/").filter(Boolean);
      const isUnsafe =
        !rawPath ||
        rawPath.includes("\0") ||
        /^[A-Za-z]:/.test(rawPath) ||
        segments.some((seg) => seg === "." || seg === "..");

      if (isUnsafe) {
        const msg = `[Reference skipped due to invalid path: ${rawPath}]`;
        sections.push(`### ${displayName} (${rawPath})\n${msg}`);
        referenceAssets.push({
          id: ref.id,
          name: displayName,
          source: rawPath,
          tokens: estimateTextTokens(msg)
        });
        continue;
      }

      if (remainingBudget <= 0) {
        const msg = `[Reference omitted: total project reference budget reached]`;
        sections.push(`### ${displayName} (${rawPath})\n${msg}`);
        continue;
      }

      try {
        const rawFile = await sessionFs.readRaw(rawPath);
        const fullText = rawFile.content.join("\n");
        const cap = Math.min(MAX_PER_FILE_CHARS, remainingBudget);
        const truncated = fullText.length > cap;
        const snippet = truncated
          ? `${fullText.slice(0, cap)}\n...[truncated ${fullText.length - cap} chars]`
          : fullText;
        remainingBudget -= Math.min(fullText.length, cap);
        const noteLine = ref.note?.trim() ? `Note: ${ref.note.trim()}\n` : "";
        sections.push(`### ${displayName} (${rawPath})\n${noteLine}${snippet}`);
        referenceAssets.push({
          id: ref.id,
          name: displayName,
          source: rawPath,
          tokens: estimateTextTokens(snippet)
        });
      } catch {
        const msg = `[Reference file unreadable or missing in workspace: ${rawPath}]`;
        sections.push(`### ${displayName} (${rawPath})\n${msg}`);
        referenceAssets.push({
          id: ref.id,
          name: displayName,
          source: rawPath,
          tokens: estimateTextTokens(msg)
        });
      }
    }

    return {
      group,
      instructions,
      referencesPromptBlock: sections.join("\n\n"),
      referenceAssets
    };
  }

  private buildSystemPrompt(
    settings: HarnessSettings,
    groupCtx?: {
      group: SessionGroup | null;
      instructions: string;
      referencesPromptBlock: string;
    },
    options?: { includeReferences?: boolean; permissionMode?: PermissionMode }
  ): string {
    const orgPrefix = this.managedContext?.managed
      ? this.managedContext.policy?.systemInstructionsPrefix?.trim()
      : "";
    const planGuidance =
      options?.permissionMode === "plan" ? `\n\n${PLAN_MODE_SUBAGENT_GUIDANCE}` : "";
    const groupInstructions =
      groupCtx?.group && groupCtx.instructions
        ? `\n\n[Project Instructions: ${groupCtx.group.name}]\n${groupCtx.instructions}`
        : "";
    const groupRefs =
      options?.includeReferences !== false && groupCtx?.group && groupCtx.referencesPromptBlock
        ? `\n\n[Project Reference Materials: ${groupCtx.group.name}]\n${groupCtx.referencesPromptBlock}`
        : "";
    return [
      DEFAULT_SYSTEM_PROMPT,
      planGuidance,
      orgPrefix ? `\n\n[Organization Policy Instructions]\n${orgPrefix}` : "",
      groupInstructions,
      settings.systemInstructions ? `\n\n[User Custom Instructions]\n${settings.systemInstructions}` : "",
      groupRefs
    ].join("");
  }

  private isAuthFailureError(errorText: string): boolean {
    return /\b(401|403)\b|unauthorized|invalid_token|bad credentials|token expired/i.test(
      errorText
    );
  }

  private async reportCloudConnectionExpired(
    mcpServerId: string,
    reason: string,
    overrideCtx?: ManagedRuntimeContext | null
  ): Promise<void> {
    const ctx = overrideCtx !== undefined ? overrideCtx : this.managedContext;
    const baseUrl = ctx?.managed ? ctx.mcpOAuthGatewayBaseUrl?.replace(/\/+$/, "") : undefined;
    const llmToken = ctx?.managed ? ctx.llmToken?.trim() : undefined;
    if (!baseUrl || !llmToken) return;
    const fetchImpl = createResilientGatewayFetch(
      this.webToolsFetchImpl ?? this.modelFactoryOptions.fetchImpl ?? fetch
    );
    await fetchImpl(`${baseUrl}/report-expired`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${llmToken}`
      },
      body: JSON.stringify({ mcpServerId, reason })
    }).catch(() => {});
  }

  /**
   * 当远程 HTTP/SSE MCP 开启了 OAuth 2.0 认证且运行在受控中控上下文中时，
   * 通过中控 `/mcp-oauth/resolve` 安全解析加密托管的访问令牌，仅在内存中返回供连接器使用。
   * 支持传入当前会话专属 ManagedRuntimeContext，确保共享沙箱内凭证彻底隔离。
   * @author ding.shichen
   */
  private async resolveMcpOAuthHeader(
    server: McpServerConfig,
    overrideCtx?: ManagedRuntimeContext | null
  ): Promise<string | null> {
    if (server.transport === "stdio" || !server.oauth?.enabled) {
      return null;
    }
    if (server.headers && Object.keys(server.headers).some((k) => k.toLowerCase() === "authorization")) {
      return null;
    }
    const ctx = overrideCtx !== undefined ? overrideCtx : this.managedContext;
    const baseUrl = ctx?.managed
      ? ctx.mcpOAuthGatewayBaseUrl?.replace(/\/+$/, "")
      : undefined;
    const llmToken = ctx?.managed ? ctx.llmToken?.trim() : undefined;
    if (!baseUrl || !llmToken) {
      return null;
    }
    const fetchImpl = createResilientGatewayFetch(
      this.webToolsFetchImpl ?? this.modelFactoryOptions.fetchImpl ?? fetch
    );
    const res = await fetchImpl(`${baseUrl}/resolve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${llmToken}`
      },
      body: JSON.stringify({ mcpServerId: server.id })
    });
    if (!res.ok) {
      return null;
    }
    const data = (await res.json()) as { connected?: boolean; authorizationHeader?: string | null };
    if (data.connected && typeof data.authorizationHeader === "string" && data.authorizationHeader.trim()) {
      return data.authorizationHeader.trim();
    }
    return null;
  }

  private async loadActiveSkillsAndMemories(
    workspaceRoot: string,
    settings: HarnessSettings
  ): Promise<{ skills: SkillSummary[]; memoryFiles: MemoryFileSummary[] }> {
    const disabledSkills = new Set(settings.disabledSkillIds ?? []);
    const disabledMemories = new Set(settings.disabledMemoryPaths ?? []);
    const [allSkills, allMemories] = await Promise.all([
      this.driver.env.listSkills(workspaceRoot),
      this.driver.env.listMemoryFiles(workspaceRoot)
    ]);
    return {
      skills: allSkills.filter((s) => s.enabled !== false && !disabledSkills.has(s.id)),
      memoryFiles: allMemories.filter((m) => m.enabled !== false && !disabledMemories.has(m.path))
    };
  }

  private resolveCachedMcpAssetsForSettings(
    settings: HarnessSettings,
    previousAssets?: readonly ContextAssetItem[]
  ): ContextAssetItem[] {
    const allowed = this.getAllowedMcpServers(settings);
    const assets: ContextAssetItem[] = [];
    for (const srv of allowed) {
      const cached = this.mcpAssetsCache.get(srv.id);
      if (cached) {
        assets.push(...cached);
      } else if (previousAssets) {
        assets.push(...previousAssets.filter((item) => item.source === srv.id));
      }
    }
    return assets;
  }

  /**
   * 生成尚未落库或无活跃会话时的白盒上下文预算预览快照。
   * @author ding.shichen
   */
  async getBaselineContextPreview(input: {
    modelId?: string;
    workspaceRoot?: string;
    groupId?: string;
    permissionMode?: PermissionMode;
  } = {}): Promise<ContextSnapshot> {
    const workspaceRoot = input.workspaceRoot || this.driver.fs.getRootPath();
    const settings = await this.getRawSettings(workspaceRoot);
    const resolvedModel = resolveEffectiveModelConfig(
      settings,
      input.modelId || undefined
    );
    const [{ skills, memoryFiles }, groupCtx] = await Promise.all([
      this.loadActiveSkillsAndMemories(workspaceRoot, settings),
      this.resolveSessionGroupContext(input.groupId, workspaceRoot)
    ]);
    const mcpAssets = this.resolveCachedMcpAssetsForSettings(settings);

    return buildContextSnapshot(0, {
      totalTokens: resolvedModel?.contextWindowTokens ?? 1_000_000,
      autocompactThresholdRatio: settings.autocompactThresholdRatio,
      autocompactBufferRatio: settings.autocompactBufferRatio,
      systemPromptText: this.buildSystemPrompt(settings, groupCtx, {
        includeReferences: false,
        permissionMode: input.permissionMode ?? settings.permissionMode
      }),
      mcpAssets,
      skills,
      memoryFiles,
      groupName: groupCtx.group?.name,
      groupInstructionsActive: Boolean(groupCtx.instructions),
      groupReferences: groupCtx.referenceAssets,
      systemToolDefsText: this.getActiveSystemToolDefsText()
    });
  }

  /**
   * 为尚未产生消息回合的空会话生成初始白盒上下文预算快照。
   * @author ding.shichen
   */
  private async buildBaselineContextSnapshot(session: SessionSummary): Promise<ContextSnapshot> {
    return this.getBaselineContextPreview({
      modelId: session.modelId,
      workspaceRoot: session.workspaceRoot,
      groupId: session.groupId,
      permissionMode: session.permissionMode
    });
  }

  /**
   * 当全局设置（如压缩阈值、Buffer 比例、系统提示词、技能/记忆/MCP/插件开关或模型）或分组配置变化后，
   * 根据会话已有的最新快照重算白盒上下文指标并保证遥测同步。
   * @author ding.shichen
   */
  private async recomputeContextSnapshot(
    session: SessionSummary,
    settings: HarnessSettings,
    previous: ContextSnapshot
  ): Promise<ContextSnapshot> {
    const effectiveSettings =
      normalizeWorkspaceOverrideKey(session.workspaceRoot) ===
      normalizeWorkspaceOverrideKey(this.driver.fs.getRootPath())
        ? settings
        : await this.getRawSettings(session.workspaceRoot);
    const resolvedModel = resolveEffectiveModelConfig(effectiveSettings, session.modelId || undefined);
    const [{ skills, memoryFiles }, groupCtx] = await Promise.all([
      this.loadActiveSkillsAndMemories(session.workspaceRoot, effectiveSettings),
      this.resolveSessionGroupContext(session.groupId, session.workspaceRoot)
    ]);
    const messagesTokens =
      previous.categories.find((c) => c.key === "messages")?.tokens ?? 0;
    const mcpAssets = this.resolveCachedMcpAssetsForSettings(effectiveSettings, previous.mcpToolsList);

    return buildContextSnapshot(messagesTokens, {
      totalTokens: resolvedModel?.contextWindowTokens ?? previous.totalTokens,
      autocompactThresholdRatio: effectiveSettings.autocompactThresholdRatio,
      autocompactBufferRatio: effectiveSettings.autocompactBufferRatio,
      systemPromptText: this.buildSystemPrompt(effectiveSettings, groupCtx, {
        includeReferences: false,
        permissionMode: session.permissionMode
      }),
      mcpAssets,
      skills,
      memoryFiles,
      groupName: groupCtx.group?.name,
      groupInstructionsActive: Boolean(groupCtx.instructions),
      groupReferences: groupCtx.referenceAssets,
      systemToolDefsText: this.getActiveSystemToolDefsText()
    });
  }

  private async recomputeContextSnapshotIfNeeded(
    session: SessionSummary,
    settings: HarnessSettings,
    previous: ContextSnapshot
  ): Promise<ContextSnapshot> {
    const next = await this.recomputeContextSnapshot(session, settings, previous);
    const assetListChanged = (a: ContextAssetItem[], b: ContextAssetItem[]) =>
      a.length !== b.length ||
      a.some((item, idx) => item.id !== b[idx]?.id || item.tokens !== b[idx]?.tokens);
    const catTokens = (snap: ContextSnapshot, key: ContextSnapshot["categories"][number]["key"]) =>
      snap.categories.find((c) => c.key === key)?.tokens ?? 0;
    const changed =
      previous.autocompactThresholdRatio !== next.autocompactThresholdRatio ||
      previous.thresholdTokens !== next.thresholdTokens ||
      previous.reservedTokens !== next.reservedTokens ||
      previous.reservedPercent !== next.reservedPercent ||
      previous.totalTokens !== next.totalTokens ||
      previous.usedTokens !== next.usedTokens ||
      catTokens(previous, "system_prompt") !== catTokens(next, "system_prompt") ||
      catTokens(previous, "memory_files") !== catTokens(next, "memory_files") ||
      assetListChanged(previous.mcpToolsList ?? [], next.mcpToolsList ?? []) ||
      assetListChanged(previous.skillsList ?? [], next.skillsList ?? []) ||
      assetListChanged(previous.memoryFilesList ?? [], next.memoryFilesList ?? []) ||
      assetListChanged(previous.groupReferencesList ?? [], next.groupReferencesList ?? []);
    return changed ? next : previous;
  }

  private async refreshSingleSessionContextSnapshot(
    session: SessionSummary,
    settings: HarnessSettings
  ): Promise<void> {
    if (session.isArchived || session.status === "running" || session.lastSeq <= 0) {
      return;
    }
    const events = await this.driver.persistence.events.readAfter(session.id, 0);
    let latestSnapshot: ContextSnapshot | undefined;
    for (const env of events) {
      if (env.event.type === "context.snapshot") {
        latestSnapshot = env.event.snapshot;
      }
    }
    if (!latestSnapshot) return;
    const next = await this.recomputeContextSnapshotIfNeeded(
      session,
      settings,
      latestSnapshot
    );
    if (next !== latestSnapshot) {
      await this.emitEvent(session.id, "telemetry", {
        type: "context.snapshot",
        snapshot: next
      });
      await this.flushEmits(session.id);
    }
  }

  private async refreshSessionContextSnapshots(settings: HarnessSettings): Promise<void> {
    const sessions = await this.driver.persistence.sessions.list();
    for (const session of sessions) {
      await this.refreshSingleSessionContextSnapshot(session, settings);
    }
  }

  private resolveModelConfig(
    settings: HarnessSettings,
    overrideId?: string,
    strictOverride = false
  ): ModelConfig {
    return this.resolveModelExecutionTarget(settings, overrideId, strictOverride).config;
  }

  private resolveModelExecutionTarget(
    settings: HarnessSettings,
    overrideId?: string,
    strictOverride = false,
    overrideCtx?: ManagedRuntimeContext | null
  ): ResolvedModelExecutionTarget {
    const enabled = getEnabledModels(settings);
    if (enabled.length === 0) {
      throw new Error("未配置已启用的模型，请先在设置中添加供应商并启用模型。");
    }
    if (strictOverride && overrideId && !enabled.some((m) => m.id === overrideId)) {
      throw new Error(`所选模型未启用或不可用：${overrideId}`);
    }
    const resolved = resolveEffectiveModelConfig(settings, overrideId || undefined);
    if (!resolved) {
      throw new Error("未配置已启用的模型，请先在设置中添加供应商并启用模型。");
    }

    if (resolved.provider === "mock") {
      return {
        config: resolved,
        viaControlPlaneGateway: false
      };
    }

    const activeCtx = overrideCtx !== undefined ? overrideCtx : this.managedContext;
    if (activeCtx?.managed) {
      if (this.isManagedOrgModel(resolved.id, activeCtx)) {
        const gatewayBase = activeCtx.llmGatewayBaseUrl?.replace(/\/+$/, "");
        const llmToken = activeCtx.llmToken?.trim();
        if (!gatewayBase || !llmToken) {
          throw new Error("Managed LLM gateway context is missing token or baseUrl.");
        }
        return {
          config: {
            ...resolved,
            baseUrl: `${gatewayBase}/${resolved.provider}/${encodeURIComponent(resolved.id)}`,
            apiKey: llmToken,
            apiKeyEnv: undefined
          },
          viaControlPlaneGateway: true
        };
      }

      if (!this.allowsLocalCustomProviders()) {
        throw new Error("Custom providers are not allowed in cloud sandbox mode.");
      }

      return {
        config: resolved,
        viaControlPlaneGateway: false
      };
    }

    return {
      config: resolved,
      viaControlPlaneGateway: false
    };
  }

  private async transitionStatus(
    sessionId: string,
    runId: string,
    nextStatus: SessionStatus,
    reason?: string
  ): Promise<void> {
    // 先等待挂起的事件写入（含 lastSeq 更新）落库，避免并发会话更新覆盖状态字段
    await this.flushEmits(sessionId);
    const current = await this.driver.persistence.sessions.get(sessionId);
    if (!current) return;
    if (current.status === nextStatus) return;

    assertValidSessionTransition(current.status, nextStatus);
    await this.driver.persistence.sessions.setStatus(sessionId, nextStatus);
    await this.emitEvent(sessionId, runId, {
      type: "session.status",
      status: nextStatus,
      previousStatus: current.status,
      reason
    });
  }

  private emitEvent(
    sessionId: string,
    runId: string,
    event: HarnessEvent
  ): Promise<HarnessEventEnvelope> {
    const prev = this.emitQueues.get(sessionId) ?? Promise.resolve();
    const task = prev.then(async () => {
      if (this.deletedSessionIds.has(sessionId)) {
        return { seq: 0, sessionId, runId, timestamp: nowIso(), event };
      }
      const envelope = await this.driver.persistence.events.append(sessionId, runId, event);
      if (!this.deletedSessionIds.has(sessionId)) {
        await this.driver.persistence.sessions.update(sessionId, {
          lastSeq: envelope.seq,
          updatedAt: envelope.timestamp
        });
      }
      return envelope;
    });
    this.emitQueues.set(
      sessionId,
      task.then(
        () => undefined,
        () => undefined
      )
    );
    return task;
  }

  private getActiveCheckpointer(): BaseCheckpointSaver {
    return (
      (this.driver.persistence.checkpointer as BaseCheckpointSaver | undefined) ??
      this.fallbackCheckpointer
    );
  }

  private async nextMonotonicCheckpointId(
    latestId: string | undefined,
    step: number
  ): Promise<string> {
    let seq = step + 1;
    let candidate = uuid6(seq);
    for (let i = 0; i < 16 && latestId && candidate <= latestId; i += 1) {
      seq += 1;
      candidate = uuid6(seq);
    }
    if (latestId && candidate <= latestId) {
      await new Promise((r) => setTimeout(r, 2));
      candidate = uuid6(seq + 1);
    }
    return candidate;
  }

  private getSessionReadTracker(sessionId: string): FileReadStateTracker {
    let tracker = this.sessionReadTrackers.get(sessionId);
    if (!tracker) {
      tracker = new FileReadStateTracker();
      this.sessionReadTrackers.set(sessionId, tracker);
    }
    return tracker;
  }

  private async truncateSessionEventsAfter(
    sessionId: string,
    cutoffSeq: number
  ): Promise<void> {
    this.activeAgents.delete(sessionId);
    this.sessionReadTrackers.delete(sessionId);
    this.sessionAllowedTools.delete(sessionId);
    this.sessionApprovalCaches.delete(sessionId);
    this.sessionLivePermissionModes.delete(sessionId);
    this.pendingInterrupts.delete(sessionId);
    this.steeringMailbox.clear(sessionId);
    this.sessionControllers.delete(sessionId);
    this.resolvedControlLookups.delete(sessionId);
    if (this.driver.persistence.events.truncateAfter) {
      await this.driver.persistence.events.truncateAfter(sessionId, cutoffSeq);
    }
  }

  private async restoreDiffFilesAfterSeq(
    events: readonly HarnessEventEnvelope[],
    cutoffSeq: number,
    workspaceRoot?: string
  ): Promise<{
    restoredFiles: string[];
    failedFiles: Array<{ filePath: string; error: string }>;
  }> {
    const fsDriver = this.resolveFsForRoot(workspaceRoot);
    const earliestDiffByFile = new Map<string, FileDiffRecord>();
    for (const env of events) {
      if (env.seq <= cutoffSeq || env.event.type !== "diff.recorded") continue;
      const diff = env.event.diff;
      if (!earliestDiffByFile.has(diff.filePath)) {
        earliestDiffByFile.set(diff.filePath, diff);
      }
    }

    const restoredFiles: string[] = [];
    const failedFiles: Array<{ filePath: string; error: string }> = [];

    for (const [filePath, diff] of earliestDiffByFile.entries()) {
      try {
        if (diff.existedBefore === false) {
          if (fsDriver.delete) {
            const res = await fsDriver.delete(filePath);
            if (res.error) {
              failedFiles.push({ filePath, error: res.error });
            } else {
              restoredFiles.push(filePath);
            }
          } else {
            const res = await fsDriver.write(filePath, "");
            if (res.error) {
              failedFiles.push({ filePath, error: res.error });
            } else {
              restoredFiles.push(filePath);
            }
          }
          continue;
        }

        if (diff.beforeContent !== undefined) {
          const res = await fsDriver.write(filePath, diff.beforeContent);
          if (res.error) {
            failedFiles.push({ filePath, error: res.error });
          } else {
            restoredFiles.push(filePath);
          }
        }
      } catch (err) {
        failedFiles.push({
          filePath,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }

    return { restoredFiles, failedFiles };
  }

  private async tryApplyMessagesWithGraph(
    sessionId: string,
    settings: HarnessSettings,
    messages: BaseMessage[]
  ): Promise<boolean> {
    const session = await this.driver.persistence.sessions.get(sessionId);
    if (!session) return false;
    let modelTarget: ResolvedModelExecutionTarget;
    try {
      modelTarget = this.resolveModelExecutionTarget(settings, session.modelId, false);
    } catch {
      return false;
    }
    const { agent, cleanupMcp } = await this.buildAgentForSession(
      session,
      settings,
      modelTarget
    );
    try {
      await agent.graph.updateState({ configurable: { thread_id: sessionId } }, { messages });
      return true;
    } finally {
      await cleanupMcp();
    }
  }

  private async putMessagesCheckpointFallback(
    checkpointer: BaseCheckpointSaver,
    sessionId: string,
    messages: BaseMessage[],
    latestTuple?: CheckpointTuple
  ): Promise<void> {
    const latestStep =
      typeof latestTuple?.metadata?.step === "number" ? latestTuple.metadata.step : 0;
    const baseCp = latestTuple ? copyCheckpoint(latestTuple.checkpoint) : emptyCheckpoint();
    baseCp.id = await this.nextMonotonicCheckpointId(latestTuple?.checkpoint.id, latestStep);
    baseCp.channel_values = {
      ...baseCp.channel_values,
      messages
    };
    const prevVersion = baseCp.channel_versions?.messages;
    const numericPrevVersion =
      typeof prevVersion === "number"
        ? prevVersion
        : typeof prevVersion === "string"
          ? Number.parseInt(prevVersion, 10) || undefined
          : undefined;
    baseCp.channel_versions = {
      ...baseCp.channel_versions,
      messages: checkpointer.getNextVersion(numericPrevVersion)
    };
    await checkpointer.put(
      { configurable: { thread_id: sessionId, checkpoint_ns: "" } },
      baseCp,
      { source: "update", step: latestStep + 1, parents: {} },
      baseCp.channel_versions
    );
  }

  private async restoreCheckpointerState(
    sessionId: string,
    targetCheckpointId: string | undefined,
    fallbackMessages: BaseMessage[],
    settings: HarnessSettings
  ): Promise<void> {
    const checkpointer = this.getActiveCheckpointer();
    const latestTuple = await checkpointer
      .getTuple({ configurable: { thread_id: sessionId, checkpoint_ns: "" } })
      .catch(() => undefined);

    if (targetCheckpointId) {
      const targetTuple = await checkpointer
        .getTuple({
          configurable: {
            thread_id: sessionId,
            checkpoint_ns: "",
            checkpoint_id: targetCheckpointId
          }
        })
        .catch(() => undefined);

      if (targetTuple) {
        const latestStep =
          typeof latestTuple?.metadata?.step === "number" ? latestTuple.metadata.step : 0;
        const cloned = copyCheckpoint(targetTuple.checkpoint);
        cloned.id = await this.nextMonotonicCheckpointId(latestTuple?.checkpoint.id, latestStep);
        await checkpointer.put(
          { configurable: { thread_id: sessionId, checkpoint_ns: "" } },
          cloned,
          {
            ...targetTuple.metadata,
            source: "update",
            step: latestStep + 1,
            parents: {}
          },
          cloned.channel_versions
        );
        return;
      }
    }

    if (fallbackMessages.length === 0) {
      await checkpointer.deleteThread(sessionId).catch(() => {});
      if (latestTuple) {
        const postDelete = await checkpointer
          .getTuple({ configurable: { thread_id: sessionId, checkpoint_ns: "" } })
          .catch(() => undefined);
        if (postDelete) {
          const cleared = await this.tryApplyMessagesWithGraph(sessionId, settings, [
            new RemoveMessage({ id: REMOVE_ALL_MESSAGES })
          ]);
          if (!cleared) {
            await this.putMessagesCheckpointFallback(checkpointer, sessionId, [], postDelete);
          }
        }
      }
      return;
    }

    const updated = await this.tryApplyMessagesWithGraph(sessionId, settings, [
      new RemoveMessage({ id: REMOVE_ALL_MESSAGES }),
      ...fallbackMessages
    ]);
    if (!updated) {
      await this.putMessagesCheckpointFallback(checkpointer, sessionId, fallbackMessages, latestTuple);
    }
  }

  private cloneCheckpointMetadata(
    metadata?: CheckpointTuple["metadata"],
    fallbackSource: "input" | "loop" | "update" | "fork" = "fork"
  ) {
    return {
      ...metadata,
      source: metadata?.source ?? fallbackSource,
      step: typeof metadata?.step === "number" ? metadata.step : 0,
      parents: metadata?.parents ?? {}
    };
  }

  private async cloneCheckpointerForFork(input: {
    sourceSessionId: string;
    targetSessionId: string;
    targetCheckpointId?: string;
    prevCheckpointId?: string;
    extraUserMessage?: HumanMessage;
    fallbackMessages: BaseMessage[];
    settings: HarnessSettings;
  }): Promise<void> {
    const checkpointer = this.getActiveCheckpointer();

    if (input.targetCheckpointId) {
      const tuple = await checkpointer
        .getTuple({
          configurable: {
            thread_id: input.sourceSessionId,
            checkpoint_ns: "",
            checkpoint_id: input.targetCheckpointId
          }
        })
        .catch(() => undefined);
      if (tuple) {
        const cloned = copyCheckpoint(tuple.checkpoint);
        await checkpointer.put(
          { configurable: { thread_id: input.targetSessionId, checkpoint_ns: "" } },
          cloned,
          this.cloneCheckpointMetadata(tuple.metadata),
          cloned.channel_versions
        );
        return;
      }
    }

    if (input.extraUserMessage) {
      if (input.prevCheckpointId) {
        const prevTuple = await checkpointer
          .getTuple({
            configurable: {
              thread_id: input.sourceSessionId,
              checkpoint_ns: "",
              checkpoint_id: input.prevCheckpointId
            }
          })
          .catch(() => undefined);
        if (prevTuple) {
          const cloned = copyCheckpoint(prevTuple.checkpoint);
          await checkpointer.put(
            { configurable: { thread_id: input.targetSessionId, checkpoint_ns: "" } },
            cloned,
            this.cloneCheckpointMetadata(prevTuple.metadata),
            cloned.channel_versions
          );
          const appended = await this.tryApplyMessagesWithGraph(
            input.targetSessionId,
            input.settings,
            [input.extraUserMessage]
          );
          if (!appended) {
            const prevMsgs = Array.isArray(cloned.channel_values?.messages)
              ? (cloned.channel_values.messages as BaseMessage[])
              : [];
            await this.putMessagesCheckpointFallback(
              checkpointer,
              input.targetSessionId,
              [...prevMsgs, input.extraUserMessage],
              prevTuple
            );
          }
          return;
        }
      }
    }

    if (input.fallbackMessages.length > 0) {
      const applied = await this.tryApplyMessagesWithGraph(
        input.targetSessionId,
        input.settings,
        input.fallbackMessages
      );
      if (!applied) {
        await this.putMessagesCheckpointFallback(
          checkpointer,
          input.targetSessionId,
          input.fallbackMessages
        );
      }
    }
  }

  private async flushEmits(sessionId: string): Promise<void> {
    await (this.emitQueues.get(sessionId) ?? Promise.resolve());
  }

  private resolveTokenUsageSource(target: ResolvedModelExecutionTarget): TokenUsageSource {
    if (target.config.provider === "mock") return "mock";
    return target.viaControlPlaneGateway ? "org_gateway" : "local_direct";
  }

  private buildTurnTokenUsageSummary(
    counts: RawTokenCounts,
    target: ResolvedModelExecutionTarget
  ): TokenUsageSummary {
    return {
      inputTokens: counts.inputTokens,
      outputTokens: counts.outputTokens,
      cachedInputTokens: counts.cachedInputTokens,
      reasoningTokens: counts.reasoningTokens,
      totalTokens: counts.totalTokens,
      source: this.resolveTokenUsageSource(target),
      providerType: target.config.provider,
      modelId: target.config.id,
      modelKey: target.config.model,
      modelLabel: target.config.label || target.config.model
    };
  }

  /**
   * 按 UTC 日分桶将本地运行模型的 Token 消耗（绝不含密钥或敏感正文）持久化到 kvStore，
   * 供 Desktop 本地直连自定义供应商与跨会话汇总查询。
   * @author ding.shichen
   */
  private recordLocalUsage(usage: TokenUsageSummary): Promise<void> {
    if (usage.totalTokens <= 0) return Promise.resolve();
    const task = this.localUsageWriteQueue.then(async () => {
      const dateKey = new Date().toISOString().slice(0, 10);
      const ns = ["usage", "daily_v1"];
      const existing = await this.driver.persistence.kvStore.get(ns, dateKey).catch(() => null);
      const prevEntries = Array.isArray(existing?.value?.entries)
        ? (existing.value.entries as Array<TokenUsageSummary & { turns?: number }>)
        : [];

      const modelKey = usage.modelKey || usage.modelId || "unknown-model";
      const modelLabel = usage.modelLabel || modelKey;
      let matched = false;
      const nextEntries = prevEntries.map((entry) => {
        if (
          entry.source === usage.source &&
          (entry.modelKey || entry.modelId) === modelKey &&
          entry.providerType === usage.providerType
        ) {
          matched = true;
          return {
            ...entry,
            modelLabel,
            inputTokens: (entry.inputTokens ?? 0) + usage.inputTokens,
            outputTokens: (entry.outputTokens ?? 0) + usage.outputTokens,
            cachedInputTokens: (entry.cachedInputTokens ?? 0) + usage.cachedInputTokens,
            reasoningTokens: (entry.reasoningTokens ?? 0) + usage.reasoningTokens,
            totalTokens: (entry.totalTokens ?? 0) + usage.totalTokens,
            turns: (entry.turns ?? 1) + 1
          };
        }
        return entry;
      });
      if (!matched) {
        nextEntries.push({
          ...usage,
          modelKey,
          modelLabel,
          turns: 1
        });
      }

      await this.driver.persistence.kvStore.put(ns, dateKey, {
        date: dateKey,
        entries: nextEntries
      });
    });
    this.localUsageWriteQueue = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  /**
   * 汇总本机守护进程 / 沙箱近期（today / 7d / 30d）各来源口径的模型 Token 用量，
   * 与中控网关 `/api/me/usage` 互相补充且不混算商业计费金额。
   * @author ding.shichen
   */
  async getLocalUsageSummary(
    range: "today" | "7d" | "30d" = "30d"
  ): Promise<LocalUsageSummary> {
    await this.localUsageWriteQueue;
    const now = new Date();
    const todayKey = now.toISOString().slice(0, 10);
    const daysBack = range === "today" ? 0 : range === "7d" ? 6 : 29;
    const fromDate = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysBack, 0, 0, 0, 0)
    );
    const fromKey = fromDate.toISOString().slice(0, 10);

    const records = await this.driver.persistence.kvStore
      .list(["usage", "daily_v1"], 120, 0)
      .catch(() => []);

    let agg = createEmptySessionUsageSummary();
    for (const rec of records) {
      const dateKey = typeof rec.value?.date === "string" ? rec.value.date : rec.key;
      if (dateKey < fromKey || dateKey > todayKey) continue;
      const entries = Array.isArray(rec.value?.entries)
        ? (rec.value.entries as Array<TokenUsageSummary & { turns?: number }>)
        : [];
      for (const entry of entries) {
        agg = applyTokenUsageToSessionSummary(agg, entry, Math.max(1, entry.turns ?? 1));
      }
    }

    return {
      range,
      from: fromDate.toISOString(),
      to: now.toISOString(),
      totals: {
        inputTokens: agg.inputTokens,
        outputTokens: agg.outputTokens,
        cachedInputTokens: agg.cachedInputTokens,
        reasoningTokens: agg.reasoningTokens,
        totalTokens: agg.totalTokens,
        turns: agg.turns
      },
      bySource: agg.bySource,
      byModel: agg.byModel
    };
  }

  /**
   * 列出指定会话下的全部任务执行追踪轮次摘要。
   * @author ding.shichen
   */
  async listTraceRuns(sessionId: string): Promise<{ runs: TraceRunSummary[] }> {
    const activeTracer = this.activeRunTracers.get(sessionId);
    if (activeTracer) {
      await activeTracer.flush();
    }
    const runs = (await this.driver.persistence.traces?.listRunsBySession(sessionId)) ?? [];
    return { runs };
  }

  /**
   * 查询单轮执行汇总及其全部步骤跨度（仅返回摘要，大载荷按需懒加载）。
   * @author ding.shichen
   */
  async getTraceRunDetail(
    sessionId: string,
    runId: string
  ): Promise<{ run: TraceRunSummary; spans: TraceSpanSummary[] }> {
    const activeTracer = this.activeRunTracers.get(sessionId);
    if (activeTracer?.runId === runId) {
      await activeTracer.flush();
    }
    const detail = await this.driver.persistence.traces?.getRunDetail(sessionId, runId);
    if (!detail) {
      throw new Error(`Trace run not found: ${runId}`);
    }
    return detail;
  }

  /**
   * 按需懒加载单个追踪跨度节点的完整提示词消息栈或完整工具输入输出载荷。
   * @author ding.shichen
   */
  async getTraceSpanPayload(
    sessionId: string,
    spanId: string
  ): Promise<{ payload: TraceSpanPayload | null }> {
    const activeTracer = this.activeRunTracers.get(sessionId);
    if (activeTracer) {
      await activeTracer.flush();
    }
    const payload =
      (await this.driver.persistence.traces?.getSpanPayload(sessionId, spanId)) ?? null;
    return { payload };
  }

  /**
   * 获取当前详细追踪载荷占用的存储统计与滚动日志文件路径。
   * @author ding.shichen
   */
  async getTraceStorageStats(): Promise<TraceStorageStats> {
    const rawSettings = await this.getRawSettings();
    const policy = normalizeTracePolicy(rawSettings.tracePolicy);
    const maxStorageBytes = policy.maxStorageMb * 1024 * 1024;
    const traceLogPath = this.traceLogger.getLogFilePath();
    if (!this.driver.persistence.traces) {
      return {
        runCount: 0,
        spanCount: 0,
        fullSpanCount: 0,
        payloadBytes: 0,
        maxStorageBytes,
        ...(traceLogPath ? { traceLogPath } : {})
      };
    }
    return this.driver.persistence.traces.getStorageStats({
      maxStorageBytes,
      traceLogPath
    });
  }

  /**
   * 手动清空全部历史详细追踪大体积载荷（保留所有耗时、次数与瀑布流骨架）。
   * @author ding.shichen
   */
  async clearTracePayloads(): Promise<{ clearedSpans: number; freedBytes: number }> {
    if (!this.driver.persistence.traces) {
      return { clearedSpans: 0, freedBytes: 0 };
    }
    return this.driver.persistence.traces.prunePayloads({ clearAll: true });
  }

  /**
   * 为 Super-agent Worker 构建完整 Deep Agents 运行时（复用 MCP、Skills、子 Agent、增强文件系统、权限策略、摘要压缩与产物工具），
   * 并按当前会话独立注入 ManagedRuntimeContext，确保跨用户计费与工具策略完全隔离。
   * @author ding.shichen
   */
  private async buildSuperagentWorkerAgent(
    input: BuildWorkerAgentInput
  ): Promise<BuiltWorkerAgent> {
    const effectiveCtx = input.managedContext ?? this.managedContext;
    const baseSettings = await this.getRawSettings(this.driver.fs.getRootPath(), effectiveCtx);
    const settings = effectiveCtx?.managed
      ? this.buildManagedCatalogSettings(baseSettings, effectiveCtx)
      : baseSettings;
    const target = this.resolveModelExecutionTarget(
      settings,
      input.modelId,
      false,
      effectiveCtx
    );
    const modelConfig =
      input.reasoningEffort !== undefined
        ? { ...target.config, reasoningEffort: input.reasoningEffort }
        : target.config;
    const model = createChatModel(
      modelConfig,
      this.createModelFactoryOptionsForTarget(
        target,
        input.sessionId,
        input.callSource,
        false,
        input.runId
      )
    );

    const allowedMcpServers =
      input.connections !== undefined
        ? input.connections.filter(
            (srv) => srv.enabled && this.checkMcpSandboxPolicy(srv, effectiveCtx).allowed
          )
        : this.isCloudManagedSandbox(effectiveCtx)
          ? (effectiveCtx?.cloudConnections ?? []).filter(
              (srv) => srv.enabled && this.checkMcpSandboxPolicy(srv, effectiveCtx).allowed
            )
          : this.getAllowedMcpServers(settings, effectiveCtx);
    const [mcpToolset, { skills, memoryFiles }] = await Promise.all([
      this.mcpManager.loadEnabledTools(allowedMcpServers, {
        resolveOAuthHeader: (srv) => this.resolveMcpOAuthHeader(srv, effectiveCtx)
      }),
      this.loadActiveSkillsAndMemories(this.driver.fs.getRootPath(), settings)
    ]);
    for (const failure of mcpToolset.failures) {
      const srv = allowedMcpServers.find((s) => s.id === failure.serverId);
      if (
        srv &&
        this.isCloudManagedSandbox(effectiveCtx) &&
        isCloudOneClickMcpServer(srv, this.getCloudOneClickValidationOptions(effectiveCtx)) &&
        this.isAuthFailureError(failure.error)
      ) {
        await this.reportCloudConnectionExpired(srv.id, failure.error, effectiveCtx).catch(
          () => {}
        );
      }
    }

    const normalizedRules = normalizeToolPermissionRules(settings.toolPermissionRules);
    const orgDeniedTools = normalizeToolRulePatternList(effectiveCtx?.policy?.deniedTools);
    const sessionFs = this.resolveFsForRoot(input.workDirPath);
    const workDirShort = path.basename(input.workDirPath);
    const emitWorkerFileWritten = (info: {
      path: string;
      sizeBytes: number;
      deliveryRole: ArtifactDeliveryRole;
      deliverableId?: string;
      title?: string;
    }) => {
      input.onFileWritten?.(info);
    };

    const readSkillFile = this.driver.env.readSkillFile?.bind(this.driver.env);
    const activeSkillIds = new Set(skills.map((s) => s.id));
    const skillsSource: SkillsBackendSource | undefined = readSkillFile
      ? {
          listSkills: async () => skills,
          readSkillFile: async (relativePath) => {
            const normalized = relativePath.replace(/^\/+/, "");
            const skillId = (
              normalized.startsWith("skills/") ? normalized.slice("skills/".length) : normalized
            )
              .split("/")
              .filter(Boolean)[0];
            if (!skillId || !activeSkillIds.has(skillId)) return null;
            return readSkillFile(this.driver.fs.getRootPath(), relativePath);
          }
        }
      : undefined;

    const compositeBackend = createHarnessCompositeBackend(
      sessionFs,
      this.driver.shell,
      this.storeAdapter,
      skillsSource,
      undefined
    );

    const artifactEmit = (ev: HarnessEvent) => {
      if (ev.type === "artifact.emitted") {
        input.onArtifactEmitted(ev.artifact);
      }
    };

    const customMiddlewares = [
      createEnhancedFilesystemMiddleware({
        backend: compositeBackend,
        permissions: [],
        readTracker: this.getSessionReadTracker(input.sessionId),
        onFileWritten: input.onFileWritten
          ? (info) => {
              emitWorkerFileWritten({
                path: info.path,
                sizeBytes: info.sizeBytes,
                deliveryRole: info.deliveryRole,
                ...(info.deliverableId ? { deliverableId: info.deliverableId } : {})
              });
            }
          : undefined
      }),
      createToolPermissionMiddleware({
        permissionMode: "bypass_permissions",
        rules: normalizedRules,
        orgDeniedTools,
        enableInteractiveApproval: false
      }),
      createWebToolsMiddleware({
        webTools: effectiveCtx?.managed ? effectiveCtx.webTools : undefined,
        llmToken: effectiveCtx?.managed ? effectiveCtx.llmToken : undefined,
        sessionId: input.sessionId,
        callSource: input.callSource,
        fetchImpl: createResilientGatewayFetch(
          this.webToolsFetchImpl ?? this.modelFactoryOptions.fetchImpl ?? fetch
        )
      }),
      createHarnessTodoListMiddleware(),
      createToolCallLimitMiddleware({
        threadLimit: this.toolCallLimit.threadLimit,
        runLimit: this.toolCallLimit.runLimit,
        exemptToolNames: ["write_todos"],
        exemptRunLimit: this.toolCallLimit.exemptRunLimit
      }),
      createAutoCompactionMiddleware({
        model,
        totalTokens: modelConfig.contextWindowTokens,
        autocompactThresholdRatio: settings.autocompactThresholdRatio,
        staticOverheadTokens: Math.ceil(input.systemPrompt.length / 3),
        emit: () => {}
      }),
      input.steeringMiddleware,
      createArtifactEmitterMiddleware(artifactEmit, new Map(), {
        onDeliverFile: async ({ filePath, deliverableId, title }) => {
          const resolved = await resolveDeliverableFileForFs(sessionFs, filePath, {
            stripWorkPrefix: workDirShort ? `/work/${workDirShort}` : undefined,
            title
          });
          if ("error" in resolved) return resolved;
          emitWorkerFileWritten({
            path: resolved.path,
            sizeBytes: resolved.sizeBytes,
            deliveryRole: "final",
            ...(deliverableId ? { deliverableId } : {}),
            ...(title ? { title } : {})
          });
          return resolved;
        }
      })
    ];

    const subagents: SubAgent[] = [
      createExploreSubagent({
        backend: compositeBackend,
        rules: normalizedRules,
        orgDeniedTools
      }),
      {
        name: "code-reviewer",
        description: "Reviews code changes, diffs, and test results in an isolated context.",
        systemPrompt: "Inspect git diffs and modified files carefully for correctness and regressions."
      }
    ];

    const checkpointer = this.getActiveCheckpointer();
    const skillPaths = skills.length > 0 ? ["/skills/"] : undefined;
    const memoryPaths = memoryFiles.map((m) => m.path);

    const agent = createDeepAgent({
      name: "tracking-harness-superagent-worker",
      model,
      tools: [...mcpToolset.tools, ...input.extraTools],
      systemPrompt: input.systemPrompt,
      backend: compositeBackend,
      store: this.storeAdapter,
      checkpointer,
      middleware: customMiddlewares as never,
      subagents,
      permissions: [],
      skills: skillPaths,
      memory: memoryPaths.length > 0 ? memoryPaths : undefined
    });

    return {
      invoke: (invokeInput, config) =>
        (agent as unknown as { invoke: BuiltWorkerAgent["invoke"] }).invoke(invokeInput, config),
      cleanup: mcpToolset.close
    };
  }
}

function resolveEffectiveEvents(events: readonly HarnessEventEnvelope[]): HarnessEventEnvelope[] {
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

function findLastUserMessageId(events: readonly HarnessEventEnvelope[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!.event;
    if (ev.type === "message.user") {
      return ev.messageId;
    }
  }
  return undefined;
}

function findLatestCheckpointId(events: readonly HarnessEventEnvelope[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!.event;
    if (ev.type === "checkpoint.recorded") {
      return ev.checkpointId;
    }
  }
  return undefined;
}

function findTurnEndSeq(events: readonly HarnessEventEnvelope[], anchorIdx: number): number {
  let endIdx = anchorIdx;
  for (let i = anchorIdx + 1; i < events.length; i += 1) {
    const ev = events[i]!.event;
    if (ev.type === "message.user") break;
    if (
      ev.type === "context.snapshot" ||
      (ev.type === "session.status" && (ev.status === "idle" || ev.status === "paused"))
    ) {
      endIdx = i;
      continue;
    }
    break;
  }
  return events[endIdx]!.seq;
}

function findTurnBoundaryEndIndex(events: readonly HarnessEventEnvelope[], userIdx: number): number {
  let endIdx = userIdx;
  for (let i = userIdx + 1; i < events.length; i += 1) {
    if (events[i]!.event.type === "message.user") break;
    endIdx = i;
  }
  return endIdx;
}

function findTurnUserEventIndex(
  events: readonly HarnessEventEnvelope[],
  messageId: string,
  userMessageId?: string
): number {
  if (userMessageId) {
    const byUserId = events.findIndex(
      (env) => env.event.type === "message.user" && env.event.messageId === userMessageId
    );
    if (byUserId >= 0) return byUserId;
  }

  let matchIdx = -1;
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!.event;
    if (
      (ev.type === "message.user" ||
        ev.type === "message.completed" ||
        ev.type === "token.delta" ||
        ev.type === "reasoning.delta" ||
        ev.type === "tool.started" ||
        ev.type === "tool.updated" ||
        ev.type === "tool.completed") &&
      ev.messageId === messageId
    ) {
      matchIdx = i;
      if (ev.type === "message.user" || ev.type === "message.completed") break;
    }
  }
  if (matchIdx < 0) return -1;

  for (let i = matchIdx; i >= 0; i -= 1) {
    if (events[i]!.event.type === "message.user") {
      return i;
    }
  }
  return -1;
}

function buildFallbackHumanMessage(
  ev: Extract<HarnessEvent, { type: "message.user" }>
): HumanMessage {
  const attachmentNames = ev.attachments?.map((a) => a.name).join(", ");
  const content = [ev.content, attachmentNames ? `[Attachments: ${attachmentNames}]` : ""]
    .filter(Boolean)
    .join("\n");
  return new HumanMessage({ id: ev.messageId, content });
}

function reconstructChatHistoryMessages(events: readonly HarnessEventEnvelope[]): BaseMessage[] {
  const effective = resolveEffectiveEvents(events);
  const out: BaseMessage[] = [];
  for (const env of effective) {
    if (env.event.type === "message.user") {
      out.push(buildFallbackHumanMessage(env.event));
    } else if (env.event.type === "message.completed") {
      out.push(new AIMessage({ id: env.event.messageId, content: env.event.content }));
    }
  }
  return out;
}

function formatToolMessageResultForEvent(content: unknown): string {
  const text = extractTextContent(content);
  if (text) return text;
  if (Array.isArray(content)) {
    const summaries: string[] = [];
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const rec = part as Record<string, unknown>;
      const type = typeof rec.type === "string" ? rec.type : "";
      if (type === "image" || type === "file" || type === "audio" || type === "video") {
        const mimeType = typeof rec.mimeType === "string" ? rec.mimeType : "application/octet-stream";
        const data = typeof rec.data === "string" ? rec.data.replace(/\s+/g, "") : "";
        const byteCount = data ? Buffer.from(data, "base64").byteLength : 0;
        summaries.push(`已读取二进制文件（${mimeType}，${byteCount} 字节）`);
      }
    }
    if (summaries.length > 0) return summaries.join("\n");
  }
  return "";
}

function classifyToolCategory(toolName: string): ToolCategory {
  if (["ls", "read_file", "write_file", "edit_file", "delete", "glob", "grep"].includes(toolName)) {
    return "filesystem";
  }
  if (toolName === "execute") return "shell";
  if (toolName === "web_search" || toolName === "web_fetch") return "web";
  if (toolName.startsWith("browser_")) return "browser";
  if (toolName === "write_todos" || toolName === EXIT_PLAN_MODE_TOOL_NAME) return "planning";
  if (toolName === "task") return "subagent";
  if (toolName.includes("__")) return "mcp";
  return "system";
}

function reconstructSessionDetail(
  session: SessionSummary,
  events: HarnessEventEnvelope[],
  environment?: EnvironmentInfo
): SessionDetail {
  const effectiveEvents = resolveEffectiveEvents(events);
  let todos: TodoItem[] = [];
  const diffs: SessionDetail["diffs"] = [];
  const artifacts: SessionDetail["artifacts"] = [];
  const checkpoints: TurnCheckpoint[] = [];
  let context: SessionDetail["context"];

  for (const env of effectiveEvents) {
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
      case "checkpoint.recorded":
        checkpoints.push({
          checkpointId: env.event.checkpointId,
          parentCheckpointId: env.event.parentCheckpointId,
          userMessageId: env.event.userMessageId,
          assistantMessageId: env.event.assistantMessageId,
          seq: env.seq,
          messageCount: env.event.messageCount,
          timestamp: env.timestamp
        });
        break;
      case "context.snapshot":
        context = env.event.snapshot;
        break;
    }
  }

  return {
    session,
    events,
    todos,
    diffs,
    artifacts: filterFinalArtifacts(artifacts),
    checkpoints,
    context,
    environment,
    usage: aggregateTokenUsageFromEvents(events)
  };
}

/**
 * 校验并解析拟通过 `deliver_file` 对外交付的本地/沙箱文件元数据。
 *
 * @author ding.shichen
 */
async function resolveDeliverableFileForFs(
  fsDriver: IFileSystemDriver,
  rawFilePath: string,
  options?: { stripWorkPrefix?: string; title?: string }
): Promise<{ path: string; name: string; sizeBytes: number; mimeType: string } | { error: string }> {
  let norm = normalizeLibraryFilePath(rawFilePath);
  if (
    options?.stripWorkPrefix &&
    (norm === options.stripWorkPrefix || norm.startsWith(`${options.stripWorkPrefix}/`))
  ) {
    norm = normalizeLibraryFilePath(norm.slice(options.stripWorkPrefix.length) || "/");
  }
  if (!norm || isExcludedLibraryFilePath(norm)) {
    return { error: "该路径属于受保护或内部目录，无法作为交付物。" };
  }
  let sizeBytes = 0;
  try {
    if (fsDriver.stat) {
      const st = await fsDriver.stat(norm);
      if (st.isDir) {
        return { error: `路径 ${norm} 是目录，无法作为文件交付。` };
      }
      sizeBytes = st.size;
    } else {
      const raw = await fsDriver.readRaw(norm);
      sizeBytes = Buffer.byteLength(raw.content.join("\n"), "utf8");
    }
  } catch {
    return { error: `文件 ${norm} 不存在或无法读取，请先生成文件。` };
  }
  const baseName = norm.split("/").pop() || norm;
  const name = options?.title?.trim() || baseName;
  const mimeType = inferMimeTypeFromFilename(baseName);
  return { path: norm, name, sizeBytes, mimeType };
}

interface RestoredInterruptedTurnState {
  assistantMessageId: string;
  accumulatedText: string;
  accumulatedReasoning: string;
  currentSegmentIndex: number;
  currentSegmentKind: "none" | "activity" | "text";
  startedTools: Map<
    string,
    {
      toolName: string;
      args: Record<string, unknown>;
      startedAtMs: number;
      parentToolCallId?: string;
    }
  >;
  activeTaskToolCallIds: string[];
}

/**
 * 从中断前已持久化的事件日志中恢复当前未完结回合的助手消息上下文，
 * 确保审批/澄清/接管续跑时继续沿用同一 `assistantMessageId` 与时间线分段状态。
 *
 * @author ding.shichen
 */
function restoreInterruptedTurnState(
  effectiveEvents: readonly HarnessEventEnvelope[],
  preferredAssistantMessageId?: string
): RestoredInterruptedTurnState | null {
  let lastUserIdx = -1;
  for (let i = effectiveEvents.length - 1; i >= 0; i -= 1) {
    if (effectiveEvents[i]!.event.type === "message.user") {
      lastUserIdx = i;
      break;
    }
  }
  const turnEvents = effectiveEvents.slice(lastUserIdx + 1);
  if (turnEvents.length === 0) {
    return null;
  }
  if (turnEvents.some((env) => env.event.type === "message.completed")) {
    return null;
  }

  let assistantMessageId = preferredAssistantMessageId;
  if (!assistantMessageId) {
    for (let i = turnEvents.length - 1; i >= 0; i -= 1) {
      const ev = turnEvents[i]!.event;
      if (
        (ev.type === "reasoning.delta" ||
          ev.type === "token.delta" ||
          ev.type === "tool.started" ||
          ev.type === "tool.updated" ||
          ev.type === "tool.completed") &&
        ev.messageId
      ) {
        assistantMessageId = ev.messageId;
        break;
      }
    }
  }
  if (!assistantMessageId) {
    return null;
  }

  let accumulatedText = "";
  let accumulatedReasoning = "";
  let currentSegmentIndex = 0;
  let currentSegmentKind: "none" | "activity" | "text" = "none";
  const startedTools = new Map<
    string,
    {
      toolName: string;
      args: Record<string, unknown>;
      startedAtMs: number;
      parentToolCallId?: string;
    }
  >();
  const completedToolIds = new Set<string>();
  const activeTaskToolCallIds: string[] = [];

  const advanceSegment = (kind: "activity" | "text", explicitSegmentIndex?: number): void => {
    if (typeof explicitSegmentIndex === "number" && Number.isFinite(explicitSegmentIndex)) {
      currentSegmentIndex = Math.max(currentSegmentIndex, explicitSegmentIndex);
      currentSegmentKind = kind;
      return;
    }
    if (currentSegmentKind === "none") {
      currentSegmentKind = kind;
    } else if (currentSegmentKind !== kind) {
      currentSegmentIndex += 1;
      currentSegmentKind = kind;
    }
  };

  for (const env of turnEvents) {
    const ev = env.event;
    const belongsToAssistant = !("messageId" in ev) || !ev.messageId || ev.messageId === assistantMessageId;
    if (!belongsToAssistant) continue;

    switch (ev.type) {
      case "reasoning.delta": {
        if (ev.delta) {
          accumulatedReasoning += ev.delta;
          advanceSegment("activity", ev.segmentIndex);
        }
        break;
      }
      case "token.delta": {
        if (ev.delta) {
          accumulatedText += ev.delta;
          advanceSegment("text", ev.segmentIndex);
        }
        break;
      }
      case "tool.started": {
        advanceSegment("activity", ev.segmentIndex);
        const existing = startedTools.get(ev.toolCallId);
        const parsedTs = Date.parse(env.timestamp);
        const startedAtMs = Number.isFinite(parsedTs) ? parsedTs : Date.now();
        startedTools.set(ev.toolCallId, {
          toolName: ev.toolName,
          args: existing ? { ...existing.args, ...ev.args } : { ...ev.args },
          startedAtMs: existing ? existing.startedAtMs : startedAtMs,
          ...(ev.parentToolCallId ? { parentToolCallId: ev.parentToolCallId } : {})
        });
        if (!ev.parentToolCallId && ev.toolName === "task" && !activeTaskToolCallIds.includes(ev.toolCallId)) {
          activeTaskToolCallIds.push(ev.toolCallId);
        }
        break;
      }
      case "tool.updated": {
        const existing = startedTools.get(ev.toolCallId);
        if (existing) {
          startedTools.set(ev.toolCallId, {
            ...existing,
            ...(ev.toolName ? { toolName: ev.toolName } : {}),
            args: { ...existing.args, ...ev.args }
          });
        }
        break;
      }
      case "tool.completed": {
        completedToolIds.add(ev.toolCallId);
        const taskIdx = activeTaskToolCallIds.lastIndexOf(ev.toolCallId);
        if (taskIdx >= 0) {
          activeTaskToolCallIds.splice(taskIdx, 1);
        }
        break;
      }
    }
  }

  return {
    assistantMessageId,
    accumulatedText,
    accumulatedReasoning,
    currentSegmentIndex,
    currentSegmentKind,
    startedTools,
    activeTaskToolCallIds: activeTaskToolCallIds.filter((id) => !completedToolIds.has(id))
  };
}

export type CompiledEngineGraph = CompiledStateGraph<unknown, unknown>;
