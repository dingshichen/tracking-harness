import path from "node:path";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { HumanMessage, type BaseMessage } from "@langchain/core/messages";
import { MemorySaver, StateSchema } from "@langchain/langgraph";
import {
  classifyLibraryCategoryFromPath,
  CLOUD_ONE_CLICK_GITHUB_ID,
  getEnabledModels,
  getProjectAdditionalDirectories,
  inferMimeTypeFromFilename,
  isCloudOneClickMcpServer,
  isExcludedLibraryFilePath,
  normalizeLibraryFilePath,
  normalizePermissionMode,
  normalizeToolPermissionRules,
  normalizeToolRulePatternList,
  resolveToolPermissionDecision,
  type ArtifactDeliveryRole,
  type HarnessEvent,
  type HarnessEventEnvelope,
  type HarnessSettings,
  type IHarnessDriver,
  type IShellDriver,
  type ManagedRuntimeContext,
  type McpServerConfig,
  type ModelConfig,
  type PermissionMode,
  type SessionSummary
} from "@tracking-harness/protocol";
import {
  createDeepAgent,
  skillsMetadataValue,
  type DeepAgent,
  type FilesystemPermission,
  type SubAgent
} from "deepagents/browser";
import { createMiddleware, type InterruptOnConfig } from "langchain";
import { z } from "zod";
import {
  createHarnessCompositeBackend,
  InMemoryPlanFileSystemDriver,
  PlanVirtualBackend,
  type MemoriesBackendSource,
  type SkillsBackendSource
} from "../backends/driver-backend-adapter.js";
import { DriverLangGraphStore } from "../backends/driver-store-adapter.js";
import {
  buildArtifactVersionMap,
  createArtifactEmitterMiddleware
} from "../middleware/artifact-emitter.js";
import { createBrowserTakeoverMiddleware } from "../middleware/browser-takeover.js";
import { createClarifyingCardMiddleware } from "../middleware/clarifying-cards.js";
import { createImageGenerationMiddleware } from "../middleware/image-generation.js";
import { createVideoGenerationMiddleware } from "../middleware/video-generation.js";
import {
  createAutoCompactionMiddleware,
  createContextOverflowRecoveryMiddleware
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
  buildSkillAndPathContextSection,
  type SkillScriptResolver
} from "../middleware/skill-script-runner.js";
import { createBackgroundTaskMiddleware } from "../middleware/background-tasks.js";
import { createExecutionTracerMiddleware } from "../middleware/execution-tracer.js";
import {
  GitHubGitProxy,
  wrapShellDriverWithGitHubProxy,
  type GitHubGitProxyRouteHandle
} from "../mcp/github-git-proxy.js";
import { createPlanModeMiddleware } from "../middleware/plan-mode.js";
import {
  createAnthropicCacheBreakpointMiddleware,
  createSelectedSkillTurnMiddleware
} from "../middleware/prompt-caching.js";
import { createSteeringMiddleware } from "../middleware/steering.js";
import { createInvalidToolCallsRecoveryMiddleware } from "../middleware/invalid-tool-calls.js";
import { createHarnessTodoListMiddleware, createToolCallLimitMiddleware } from "../middleware/todo-sync.js";
import {
  createToolPermissionMiddleware,
  type ToolApprovalInterruptPayload,
  type ToolPermissionMiddlewareOptions
} from "../middleware/tool-permissions.js";
import { createWebToolsMiddleware } from "../middleware/web-tools.js";
import {
  createChatModel,
  resolveReportedReasoningEffort
} from "../models/provider-factory.js";
import type {
  BuildWorkerAgentInput,
  BuiltWorkerAgent,
  RunWorkerBackgroundSubagentInput
} from "../superagent/agent-host.js";
import { buildWorkerGitHubConnectionSection } from "../superagent/prompts.js";
import { createId, nowIso } from "../utils/id.js";
import { extractTextContent } from "../utils/tokens.js";
import type { GatewayTokenResolver } from "../utils/gateway-token.js";
import { createResilientGatewayFetch } from "../utils/resilient-gateway-fetch.js";
import type { SessionBackgroundTaskManager } from "./background-task-manager.js";
import type { ResolvedModelExecutionTarget, ToolCallLimitConfig } from "./engine-types.js";
import { resolveDeliverableFileForFs } from "./event-history.js";
import {
  createExploreReadOnlyGuardMiddleware,
  createExploreSubagent,
  createExploreTaskGuardMiddleware,
  EXPLORE_ALLOWED_TOOL_NAMES,
  EXPLORE_SUBAGENT_SYSTEM_PROMPT,
  formatExploreFailureReason,
  sanitizeExploreReportText
} from "./explore-subagent.js";
import type { McpConnectorService } from "./mcp-connector-service.js";
import type { ModelAndCatalogService } from "./model-and-catalog-service.js";
import { createPlanSubagent, createPlanTaskGuardMiddleware } from "./plan-subagent.js";
import {
  buildSystemPrompt,
  getActiveSystemToolDefsText,
  normalizeWorkspaceOverrideKey,
  resolveFsForRoot,
  resolveSessionGroupContext
} from "./prompt-and-turn-input.js";
import type { SessionRuntimeState } from "./session-runtime-state.js";
import type { SettingsAndPolicyService } from "./settings-and-policy-service.js";
import type { SkillsAndMemoryService } from "./skills-and-memory-service.js";

/**
 * 负责交互式主会话与云端 Super-agent Worker 的 DeepAgent 图实例装配、中间件栈注入与子代理配置。
 *
 * @author ding.shichen
 */
export class SessionAgentBuilder {
  private readonly driver: IHarnessDriver;
  private readonly runtimeState: SessionRuntimeState;
  private readonly settingsService: SettingsAndPolicyService;
  private readonly modelService: ModelAndCatalogService;
  private readonly mcpService: McpConnectorService;
  private readonly skillsAndMemoryService: SkillsAndMemoryService;
  private readonly storeAdapter: DriverLangGraphStore;
  private readonly toolCallLimit: ToolCallLimitConfig;
  private readonly webToolsFetchImpl?: typeof fetch;
  private readonly autoClassifierModel?: BaseChatModel | null;
  private readonly autoClassifierTimeoutMs?: number;
  private readonly githubGitProxy?: GitHubGitProxy;
  private readonly backgroundTasks?: SessionBackgroundTaskManager;

  constructor(deps: {
    driver: IHarnessDriver;
    runtimeState: SessionRuntimeState;
    settingsService: SettingsAndPolicyService;
    modelService: ModelAndCatalogService;
    mcpService: McpConnectorService;
    skillsAndMemoryService: SkillsAndMemoryService;
    toolCallLimit: ToolCallLimitConfig;
    webToolsFetchImpl?: typeof fetch;
    autoClassifierModel?: BaseChatModel | null;
    autoClassifierTimeoutMs?: number;
    githubGitProxy?: GitHubGitProxy;
    backgroundTasks?: SessionBackgroundTaskManager;
  }) {
    this.driver = deps.driver;
    this.runtimeState = deps.runtimeState;
    this.settingsService = deps.settingsService;
    this.modelService = deps.modelService;
    this.mcpService = deps.mcpService;
    this.skillsAndMemoryService = deps.skillsAndMemoryService;
    this.storeAdapter = new DriverLangGraphStore(deps.driver.persistence.kvStore);
    this.toolCallLimit = deps.toolCallLimit;
    this.webToolsFetchImpl = deps.webToolsFetchImpl;
    this.autoClassifierModel = deps.autoClassifierModel;
    this.autoClassifierTimeoutMs = deps.autoClassifierTimeoutMs;
    this.githubGitProxy = deps.githubGitProxy;
    this.backgroundTasks = deps.backgroundTasks;
  }

  /** 合并用户已启用模型与中控系统级模型（去重），供媒体生成等系统能力使用而不污染普通聊天列表。 */
  private collectMediaCandidateModels(
    enabledModels: readonly ModelConfig[],
    effectiveCtx: ManagedRuntimeContext | null | undefined
  ): ModelConfig[] {
    const systemModels = this.settingsService
      .getManagedSystemModels(effectiveCtx)
      .filter((m) => m.enabled);
    if (systemModels.length === 0) {
      return [...enabledModels];
    }
    const seen = new Set(enabledModels.map((m) => m.id));
    const merged: ModelConfig[] = [...enabledModels];
    for (const item of systemModels) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        merged.push(item);
      }
    }
    return merged;
  }

  /**
   * 解析 Auto 模式权限分类器使用的模型实例：
   * 优先遵循中控配置的 `autoPermissionClassifierModelId`（强制关闭深度推理以保障低延迟），
   * 未配置或不可用时平滑回退至当前会话主模型。
   * @author ding.shichen
   */
  private resolveAutoClassifierModel(input: {
    settings: HarnessSettings;
    session: SessionSummary;
    primaryTarget: ResolvedModelExecutionTarget;
    primaryModelConfig: ModelConfig;
    callSource: "interactive" | "routine";
    isEphemeral: boolean;
    managedCtx: ManagedRuntimeContext | null;
  }): BaseChatModel | null {
    if (this.autoClassifierModel !== undefined) {
      return this.autoClassifierModel;
    }

    const configuredId = input.managedCtx?.managed
      ? input.managedCtx.autoPermissionClassifierModelId?.trim() || undefined
      : undefined;
    let target = input.primaryTarget;
    let baseConfig = input.primaryModelConfig;

    if (configuredId) {
      try {
        const resolved = this.modelService.resolveModelExecutionTarget(
          input.settings,
          configuredId,
          true,
          input.managedCtx
        );
        target = resolved;
        baseConfig = resolved.config;
      } catch (err) {
        console.warn(
          `[SessionAgentBuilder] Auto classifier model "${configuredId}" unavailable, falling back to session model: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    if (baseConfig.provider === "mock") {
      return null;
    }

    const auxModelConfig = {
      ...baseConfig,
      reasoningEffort: "off" as const,
      temperature: 0,
      maxOutputTokens: Math.min(baseConfig.maxOutputTokens, 256)
    };
    return createChatModel(
      auxModelConfig,
      this.modelService.createModelFactoryOptionsForTarget(
        target,
        input.session.id,
        input.callSource,
        input.isEphemeral,
        undefined,
        undefined,
        resolveReportedReasoningEffort(auxModelConfig)
      )
    );
  }

  /** 只有显式配置了次数上限时才挂上工具限额中间件，否则长任务不受限。 */
  private buildOptionalToolCallLimitMiddleware() {
    if (
      this.toolCallLimit.threadLimit === undefined &&
      this.toolCallLimit.runLimit === undefined
    ) {
      return [];
    }
    return [
      createToolCallLimitMiddleware({
        threadLimit: this.toolCallLimit.threadLimit,
        runLimit: this.toolCallLimit.runLimit,
        exemptToolNames: ["write_todos"],
        exemptRunLimit: this.toolCallLimit.exemptRunLimit
      })
    ];
  }

  /** 启用了 GitHub 一键连接时，把 shell 里的 git 请求转到本地凭据代理。 */
  private async prepareShellDriverWithGitHubProxy(
    allowedMcpServers: readonly McpServerConfig[],
    effectiveCtx: ManagedRuntimeContext | null | undefined,
    resolveLlmToken?: GatewayTokenResolver
  ): Promise<{ shellDriver: IHarnessDriver["shell"]; disposeProxy?: () => Promise<void> }> {
    if (!this.githubGitProxy) {
      return { shellDriver: this.driver.shell };
    }
    const ghServer = this.settingsService.resolveActiveGitHubOneClickServer(
      allowedMcpServers,
      effectiveCtx
    );
    if (!ghServer) {
      return { shellDriver: this.driver.shell };
    }
    const routeHandle: GitHubGitProxyRouteHandle = await this.githubGitProxy.registerRoute({
      resolveAuthHeader: () =>
        this.mcpService.resolveMcpOAuthHeader(ghServer, effectiveCtx, resolveLlmToken),
      reportExpired: (reason) =>
        this.mcpService.reportCloudConnectionExpired(
          ghServer.id,
          reason,
          effectiveCtx,
          resolveLlmToken
        ),
      upstreamBaseUrl: this.settingsService.getGitHubGitBaseUrl(effectiveCtx),
      fetchImpl: createResilientGatewayFetch(
        this.webToolsFetchImpl ?? this.modelService.getBaseFactoryOptions().fetchImpl ?? fetch
      )
    });
    return {
      shellDriver: wrapShellDriverWithGitHubProxy(this.driver.shell, routeHandle.proxyBaseUrl),
      disposeProxy: routeHandle.dispose
    };
  }

  /** 按当前会话的模型、权限、技能和 MCP 装出可运行的主代理，并返回用完后的清理函数。 */
  async buildAgentForSession(
    session: SessionSummary,
    settings: HarnessSettings,
    primaryTarget: ResolvedModelExecutionTarget,
    options?: {
      runId?: string;
      activeSkillId?: string;
      onToolArgsEdited?: ToolPermissionMiddlewareOptions["onToolArgsEdited"];
      /** 主模型失败后切换到备用模型重新生成前触发的回调，用于重置已流式输出的半截内容。 */
      onModelFallbackRetry?: (info: { nextModelId: string; error: unknown }) => void;
      /** 是否将本次构建的代理实例注册为会话活跃缓存；手动压缩等一次性检查点读写应传 false。 */
      registerActiveAgent?: boolean;
    }
  ): Promise<{
    agent: DeepAgent;
    model: ReturnType<typeof createChatModel>;
    modelConfig: ModelConfig;
    telemetryBaseOptions: Omit<Parameters<typeof buildContextSnapshot>[1], never>;
    existingEvents: HarnessEventEnvelope[];
    cleanupMcp: () => Promise<void>;
  }> {
    const callSource = this.runtimeState.routineRunIds.has(session.id)
      ? "routine"
      : "interactive";
    const isEphemeral = Boolean(session.isEphemeral);
    const modelConfig = this.modelService.resolveSessionModelConfig(primaryTarget.config, session);
    const model = createChatModel(
      modelConfig,
      this.modelService.createModelFactoryOptionsForTarget(
        primaryTarget,
        session.id,
        callSource,
        isEphemeral,
        options?.runId,
        undefined,
        resolveReportedReasoningEffort(modelConfig)
      )
    );
    await this.runtimeState.flushEmits(session.id);
    const isScratchWorkspace = Boolean(session.isScratchWorkspace);
    const sessionProject =
      session.projectId && this.driver.persistence.projects
        ? await this.driver.persistence.projects.get(session.projectId).catch(() => null)
        : null;
    const additionalProjectRoots = isScratchWorkspace
      ? []
      : getProjectAdditionalDirectories(sessionProject).map((d) => d.path);

    const effectiveSettings = isScratchWorkspace
      ? settings
      : normalizeWorkspaceOverrideKey(session.workspaceRoot) ===
          normalizeWorkspaceOverrideKey(this.driver.fs.getRootPath())
        ? settings
        : await this.settingsService.getRawSettings(session.workspaceRoot);
    const allowedMcpServers = this.settingsService.getAllowedMcpServers(effectiveSettings);
    let mcpToolset: Awaited<ReturnType<typeof this.mcpService.loadEnabledTools>> | undefined;
    let disposeSessionGitProxy: (() => Promise<void>) | undefined;
    const mcpToolsetPromise = this.mcpService.loadEnabledTools(allowedMcpServers).then((res) => {
      mcpToolset = res;
      return res;
    });

    try {
      const [loadedToolset, rawSkillsAndMemories, existingEvents, groupCtx] = await Promise.all([
        mcpToolsetPromise,
        this.skillsAndMemoryService.loadActiveSkillsAndMemories(
          session.workspaceRoot,
          effectiveSettings
        ),
        this.driver.persistence.events.readAfter(session.id, 0),
        resolveSessionGroupContext(this.driver, session.groupId, session.workspaceRoot)
      ]);
      const skills = isScratchWorkspace
        ? rawSkillsAndMemories.skills.filter((s) => s.scope !== "project")
        : rawSkillsAndMemories.skills;
      const memoryFiles = isScratchWorkspace
        ? rawSkillsAndMemories.memoryFiles.filter((m) => m.scope !== "project")
        : rawSkillsAndMemories.memoryFiles;
      mcpToolset = loadedToolset;

    await this.mcpService.syncLoadedSessionMcpToolset({
      session,
      allowedMcpServers,
      mcpToolset,
      runId: options?.runId
    });

    const initialArtifactVersions = buildArtifactVersionMap(existingEvents);
    const checkpointer = this.runtimeState.getActiveCheckpointer();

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

    const managedCtx = this.settingsService.getManagedContext();
    const orgDeniedTools = managedCtx?.managed ? (managedCtx.policy?.deniedTools ?? []) : [];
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

    let projectContextBlock = "";
    if (isScratchWorkspace) {
      projectContextBlock = `[Workspace Mode: Scratch / No Project]
This session is running in an isolated scratch workspace (\`/\`) with no user project directory attached.
Use \`/\` only for temporary working files, uploaded attachments, and generated deliverables.`;
    } else if (sessionProject && additionalProjectRoots.length > 0) {
      const extraLines = additionalProjectRoots.map((p) => `- ${p}`).join("\n");
      projectContextBlock = `[Project Multi-Directory Access: ${sessionProject.name}]
Primary working directory (mounted at \`/\`, default shell cwd): ${session.workspaceRoot}
Additional authorized project directories (accessible via absolute paths with filesystem tools and shell commands):
${extraLines}`;
    }

    const systemPrompt = `${buildSystemPrompt(managedCtx, settings, groupCtx, { includeReferences: true, permissionMode: session.permissionMode, projectContextBlock })}${mcpResourcesPromptBlock}`;
    const telemetrySystemPromptText = buildSystemPrompt(managedCtx, settings, groupCtx, {
      includeReferences: false,
      permissionMode: session.permissionMode,
      projectContextBlock
    });

    const initialPermissionMode = normalizePermissionMode(session.permissionMode);
    this.runtimeState.sessionLivePermissionModes.set(session.id, initialPermissionMode);
    const getLivePermissionMode = (): PermissionMode =>
      this.runtimeState.sessionLivePermissionModes.get(session.id) ?? initialPermissionMode;
    const getAllowedModes = (): PermissionMode[] | undefined =>
      this.settingsService.getAllowedPermissionModes();
    const getSessionAllowedSet = (): Set<string> => {
      let set = this.runtimeState.sessionAllowedTools.get(session.id);
      if (!set) {
        set = new Set<string>();
        this.runtimeState.sessionAllowedTools.set(session.id, set);
      }
      return set;
    };
    const applyLiveModeSwitch = async (nextMode: PermissionMode, reason: string): Promise<void> => {
      const normalizedNext = normalizePermissionMode(nextMode);
      this.settingsService.assertPermissionModeAllowed(normalizedNext);
      const prevMode = getLivePermissionMode();
      this.runtimeState.sessionLivePermissionModes.set(session.id, normalizedNext);
      if (prevMode === normalizedNext) return;
      await this.driver.persistence.sessions.update(session.id, {
        permissionMode: normalizedNext,
        updatedAt: nowIso()
      });
      await this.runtimeState.emitEvent(session.id, "mode", {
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

    const classifierModel = this.resolveAutoClassifierModel({
      settings,
      session,
      primaryTarget,
      primaryModelConfig: modelConfig,
      callSource,
      isEphemeral,
      managedCtx
    });
    const interruptOn: Record<string, boolean | InterruptOnConfig> | undefined = undefined;

    const enabledModels = getEnabledModels(settings);
    const mediaCandidateModels = this.collectMediaCandidateModels(enabledModels, managedCtx);
    const fallbackModelEntries: LazyFallbackModelEntry[] = modelConfig.fallbackModels
      .filter((id) => enabledModels.some((m) => m.id === id))
      .map((id) => ({
        id,
        create: () => {
          const target = this.modelService.resolveModelExecutionTarget(settings, id, true);
          const fallbackModelConfig = this.modelService.resolveSessionModelConfig(
            target.config,
            session
          );
          return createChatModel(
            fallbackModelConfig,
            this.modelService.createModelFactoryOptionsForTarget(
              target,
              session.id,
              callSource,
              isEphemeral,
              undefined,
              undefined,
              resolveReportedReasoningEffort(fallbackModelConfig)
            )
          );
        }
      }));

    const emitForRun = (event: HarnessEvent) => {
      void this.runtimeState.emitEvent(session.id, "telemetry", event);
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
      systemToolDefsText: getActiveSystemToolDefsText(managedCtx)
    };
    const staticOverheadTokens = computeStaticContextTokens(telemetryBaseOptions);

    const workspaceRoot = session.workspaceRoot;
    const sessionFs = resolveFsForRoot(this.driver, workspaceRoot, additionalProjectRoots);
    const activeSkillIds = new Set(skills.map((s) => s.id));
    const activeMemoryPaths = new Set(memoryFiles.map((m) => m.path));
    const listSkillEntries = this.driver.env.listSkillEntries?.bind(this.driver.env);
    const listResolvedSkillRoots = this.driver.env.listResolvedSkillRoots?.bind(this.driver.env);
    const resolveSkillFilePath = this.driver.env.resolveSkillFilePath?.bind(this.driver.env);
    const readMemoryFile = this.driver.env.readMemoryFile?.bind(this.driver.env);
    const writeMemoryFile = this.driver.env.writeMemoryFile?.bind(this.driver.env);

    const enabledSkillRoots =
      listResolvedSkillRoots && skills.length > 0
        ? (await listResolvedSkillRoots(workspaceRoot).catch(() => [])).filter((root) =>
            activeSkillIds.has(root.skillId)
          )
        : [];

    const skillScriptResolver: SkillScriptResolver | undefined =
      resolveSkillFilePath && skills.length > 0
        ? async (skillId, relativeScriptPath) => {
            const cleanedId = skillId
              .trim()
              .replace(/^\/+/, "")
              .replace(/\/+$/, "")
              .replace(/^skills\//, "");
            if (!cleanedId || !activeSkillIds.has(cleanedId)) {
              return null;
            }
            return resolveSkillFilePath(workspaceRoot, cleanedId, relativeScriptPath);
          }
        : undefined;

    const mainPathContextBlock = buildSkillAndPathContextSection({
      workspaceRoot: sessionFs.getRootPath(),
      skills,
      canExecute: true,
      hasSkillScriptTool: Boolean(skillScriptResolver),
      isSubagent: false
    });
    const subagentExecPathContextBlock = buildSkillAndPathContextSection({
      workspaceRoot: sessionFs.getRootPath(),
      skills,
      canExecute: true,
      hasSkillScriptTool: Boolean(skillScriptResolver),
      isSubagent: true
    });
    const subagentReadOnlyPathContextBlock = buildSkillAndPathContextSection({
      workspaceRoot: sessionFs.getRootPath(),
      skills,
      canExecute: false,
      hasSkillScriptTool: false,
      isSubagent: true
    });

    const skillsSource = this.buildSkillsBackendSource(workspaceRoot, skills, activeSkillIds);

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

    const preparedGitProxy = await this.prepareShellDriverWithGitHubProxy(
      allowedMcpServers,
      managedCtx,
      managedCtx?.managed ? this.settingsService.getManagedTokenResolver() : undefined
    );
    const effectiveShellDriver = preparedGitProxy.shellDriver;
    disposeSessionGitProxy = preparedGitProxy.disposeProxy;

    const sessionGitHubFailure = mcpToolset.failures.find(
      (f) => f.serverId === CLOUD_ONE_CLICK_GITHUB_ID
    );
    const sessionGitHubPromptBlock = disposeSessionGitProxy
      ? `\n\n${buildWorkerGitHubConnectionSection({
          gitProxyActive: true,
          mcpToolCount: mcpToolset.serverToolCounts[CLOUD_ONE_CLICK_GITHUB_ID] ?? 0,
          ...(sessionGitHubFailure ? { mcpError: sessionGitHubFailure.error } : {})
        })}`
      : "";
    const finalSessionSystemPrompt = `${systemPrompt}\n\n${mainPathContextBlock}${sessionGitHubPromptBlock}`;

    const diskPlanStorage = this.driver.env.getSessionPlanStorage?.(session.id, workspaceRoot);
    const sessionPlanFs =
      diskPlanStorage?.fs ??
      new InMemoryPlanFileSystemDriver(
        this.runtimeState.getSessionMemoryPlanFiles?.(session.id) ?? new Map<string, string>()
      );
    const plansBackend = new PlanVirtualBackend(sessionPlanFs);

    const compositeBackend = createHarnessCompositeBackend(
      sessionFs,
      effectiveShellDriver,
      this.storeAdapter,
      skillsSource,
      memoriesSource,
      enabledSkillRoots.length > 0 ? { enabledSkillRoots } : undefined,
      plansBackend
    );

    const getSessionApprovalCache = (): Map<string, ToolApprovalInterruptPayload> => {
      let cache = this.runtimeState.sessionApprovalCaches.get(session.id);
      if (!cache) {
        cache = new Map<string, ToolApprovalInterruptPayload>();
        this.runtimeState.sessionApprovalCaches.set(session.id, cache);
      }
      return cache;
    };
    const baseFactoryFetch = this.modelService.getBaseFactoryOptions().fetchImpl;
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
              `审批通过并切换为「${getPermissionModeLabelCompat(switchPermissionMode)}」`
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
          const relPlanPath =
            cleaned === "plans"
              ? ""
              : cleaned.startsWith("plans/")
                ? cleaned.slice("plans/".length)
                : cleaned;
          const relTrimmed = relPlanPath.replace(/^\/+/, "");
          if (!relTrimmed) return null;
          try {
            const raw = await sessionPlanFs.readRaw(`/${relTrimmed}`);
            if (Array.isArray(raw.content)) {
              return raw.content.join("\n");
            }
          } catch {
            // 计划文件尚未落盘或读取失败时回退使用参数中的 summary 正文
          }
          return null;
        },
        formatPlanFilePath: (planPath) => {
          if (diskPlanStorage) {
            return diskPlanStorage.formatDisplayPath(planPath);
          }
          const cleaned = planPath.replaceAll("\\", "/").replace(/^\/+/, "");
          if (!cleaned) return planPath;
          return cleaned.startsWith("plans/") ? `/${cleaned}` : `/plans/${cleaned}`;
        },
        onPlanApproved: async (targetMode) => {
          await applyLiveModeSwitch(
            targetMode,
            `计划已批准，执行模式切换为「${getPermissionModeLabelCompat(targetMode)}」`
          );
        }
      }),
      createEnhancedFilesystemMiddleware({
        backend: compositeBackend,
        getPermissions: getDynamicFsPermissions,
        readTracker: this.runtimeState.getSessionReadTracker(session.id),
        ...(skillScriptResolver ? { skillScriptResolver } : {}),
        ...(this.backgroundTasks
          ? {
              onExecute: async (execInput) => {
                const isAsyncCandidate =
                  Boolean(execInput.runInBackground) ||
                  (typeof execInput.waitMs === "number" && execInput.waitMs > 0);
                const parentSignal =
                  execInput.signal ??
                  this.runtimeState.activeAbortControllers.get(session.id)?.signal;
                return this.backgroundTasks!.executeOrStartShellTask({
                  sessionId: session.id,
                  command: execInput.command,
                  cwd: sessionFs.getRootPath(),
                  ...(execInput.argv ? { argv: execInput.argv } : {}),
                  ...(execInput.env ? { env: execInput.env } : {}),
                  label: execInput.label,
                  toolCallId: execInput.toolCallId,
                  runInBackground: execInput.runInBackground,
                  waitMs: execInput.waitMs,
                  timeoutMs: execInput.timeoutMs,
                  parentSignal,
                  prepareShell: isAsyncCandidate
                    ? async () => {
                        const { shellDriver, disposeProxy } =
                          await this.prepareShellDriverWithGitHubProxy(
                            allowedMcpServers,
                            managedCtx,
                            managedCtx?.managed
                              ? this.settingsService.getManagedTokenResolver()
                              : undefined
                          );
                        return {
                          shellDriver,
                          ...(disposeProxy ? { dispose: disposeProxy } : {})
                        };
                      }
                    : async () => ({ shellDriver: effectiveShellDriver })
                });
              }
            }
          : {}),
        onFileWritten: (info) => {
          const norm = normalizeLibraryFilePath(info.path);
          if (
            !norm ||
            norm === "/plans" ||
            norm.startsWith("/plans/") ||
            isExcludedLibraryFilePath(norm)
          ) {
            return;
          }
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
      ...(this.backgroundTasks
        ? [
            createBackgroundTaskMiddleware({
              sessionId: session.id,
              manager: this.backgroundTasks,
              getPermissionMode: getLivePermissionMode,
              runSubagent: async ({ subagentType, prompt, signal, onProgress, onOutput }) => {
                const bgRunId = createId("bg_sa");
                const bgModel = createChatModel(
                  modelConfig,
                  this.modelService.createModelFactoryOptionsForTarget(
                    primaryTarget,
                    session.id,
                    callSource,
                    isEphemeral,
                    bgRunId,
                    undefined,
                    resolveReportedReasoningEffort(modelConfig)
                  )
                );
                const { shellDriver: bgShellDriver, disposeProxy: disposeBgGitProxy } =
                  subagentType === "explore" || subagentType === "code-reviewer"
                    ? { shellDriver: this.driver.shell, disposeProxy: undefined }
                    : await this.prepareShellDriverWithGitHubProxy(
                        allowedMcpServers,
                        managedCtx,
                        managedCtx?.managed
                          ? this.settingsService.getManagedTokenResolver()
                          : undefined
                      );
                const bgBackend = createHarnessCompositeBackend(
                  sessionFs,
                  bgShellDriver,
                  this.storeAdapter,
                  skillsSource,
                  memoriesSource,
                  enabledSkillRoots.length > 0 ? { enabledSkillRoots } : undefined,
                  plansBackend
                );
                const bgPrompt =
                  subagentType === "explore"
                    ? `${EXPLORE_SUBAGENT_SYSTEM_PROMPT}\n\n${subagentReadOnlyPathContextBlock}`
                    : subagentType === "code-reviewer"
                      ? `You are a read-only code review subagent operating in an isolated background context. Inspect git diffs, modified files, and tests carefully using ONLY \`ls\`, \`read_file\`, \`glob\`, and \`grep\` for correctness, edge cases, and regressions. Return a concise, structured Chinese review report.\n\n${subagentReadOnlyPathContextBlock}`
                      : `You are a general-purpose subagent operating in an isolated non-interactive background context. Complete the delegated task autonomously using available tools and return a concise, verified summary of your findings or changes.\n\n${subagentExecPathContextBlock}`;

                const bgMiddlewares =
                  subagentType === "explore"
                    ? [
                        createEnhancedFilesystemMiddleware({
                          backend: bgBackend,
                          permissions: [],
                          tools: [...EXPLORE_ALLOWED_TOOL_NAMES],
                          readTracker: new FileReadStateTracker()
                        }),
                        createExploreReadOnlyGuardMiddleware({
                          rules: normalizedRules,
                          orgDeniedTools,
                          skillAllowedTools,
                          activeSkillName: selectedSkill?.id
                        }),
                        ...(fallbackModelEntries.length > 0
                          ? [createLazyModelFallbackMiddleware(fallbackModelEntries)]
                          : []),
                        createAnthropicCacheBreakpointMiddleware()
                      ]
                    : subagentType === "code-reviewer"
                      ? [
                          createToolPermissionMiddleware({
                            getPermissionMode: getLivePermissionMode,
                            rules: normalizedRules,
                            orgDeniedTools,
                            skillAllowedTools,
                            activeSkillName: selectedSkill?.id,
                            getSessionAllowedTools: getSessionAllowedSet,
                            classifierModel,
                            classifierTimeoutMs: this.autoClassifierTimeoutMs,
                            enableInteractiveApproval: false
                          }),
                          createEnhancedFilesystemMiddleware({
                            backend: bgBackend,
                            permissions: [],
                            tools: [...EXPLORE_ALLOWED_TOOL_NAMES],
                            readTracker: new FileReadStateTracker()
                          }),
                          ...(fallbackModelEntries.length > 0
                            ? [createLazyModelFallbackMiddleware(fallbackModelEntries)]
                            : []),
                          createAnthropicCacheBreakpointMiddleware()
                        ]
                      : [
                          createToolPermissionMiddleware({
                            getPermissionMode: getLivePermissionMode,
                            rules: normalizedRules,
                            orgDeniedTools,
                            skillAllowedTools,
                            activeSkillName: selectedSkill?.id,
                            getSessionAllowedTools: getSessionAllowedSet,
                            classifierModel,
                            classifierTimeoutMs: this.autoClassifierTimeoutMs,
                            enableInteractiveApproval: false
                          }),
                          createEnhancedFilesystemMiddleware({
                            backend: bgBackend,
                            getPermissions: getDynamicFsPermissions,
                            readTracker: new FileReadStateTracker(),
                            ...(skillScriptResolver ? { skillScriptResolver } : {}),
                            onExecute: async (subExec) => {
                              const res = await bgShellDriver.execute(subExec.command, {
                                cwd: sessionFs.getRootPath(),
                                ...(subExec.argv ? { argv: subExec.argv } : {}),
                                ...(subExec.env ? { env: subExec.env } : {}),
                                timeoutMs: subExec.timeoutMs,
                                signal
                              });
                              return { mode: "sync", result: res };
                            }
                          }),
                          createWebToolsMiddleware({
                            webTools: managedCtx?.managed ? managedCtx.webTools : undefined,
                            llmToken: managedCtx?.managed ? managedCtx.llmToken : undefined,
                            resolveLlmToken: managedCtx?.managed
                              ? this.settingsService.getManagedTokenResolver()
                              : undefined,
                            sessionId: session.id,
                            callSource,
                            fetchImpl: createResilientGatewayFetch(
                              this.webToolsFetchImpl ?? baseFactoryFetch ?? fetch
                            )
                          }),
                          ...(fallbackModelEntries.length > 0
                            ? [createLazyModelFallbackMiddleware(fallbackModelEntries)]
                            : []),
                          createAnthropicCacheBreakpointMiddleware()
                        ];

                const bgAgent = createDeepAgent({
                  name: `tracking-harness-bg-${subagentType}`,
                  model: bgModel,
                  tools: [],
                  systemPrompt: bgPrompt,
                  backend: bgBackend,
                  store: this.storeAdapter,
                  checkpointer: new MemorySaver(),
                  middleware: bgMiddlewares as never,
                  permissions: [],
                  skills: skillPaths,
                  memory: memoryPaths.length > 0 ? memoryPaths : undefined
                });

                try {
                  onProgress("正在启动后台子代理…", 0);
                  let lastAiText = "";
                  const stream = await (bgAgent as unknown as DeepAgent).stream(
                    { messages: [new HumanMessage(prompt)] } as never,
                    {
                      configurable: { thread_id: `${session.id}:${bgRunId}` },
                      streamMode: ["updates"],
                      signal
                    }
                  );
                  for await (const chunk of stream) {
                    if (signal.aborted) break;
                    const updatesObj =
                      Array.isArray(chunk) && chunk.length === 2
                        ? (chunk[1] as Record<string, unknown>)
                        : (chunk as unknown as Record<string, unknown>);
                    if (!updatesObj || typeof updatesObj !== "object") continue;
                    for (const nodeVal of Object.values(updatesObj)) {
                      if (
                        !nodeVal ||
                        typeof nodeVal !== "object" ||
                        !("messages" in nodeVal) ||
                        !Array.isArray((nodeVal as { messages?: unknown[] }).messages)
                      ) {
                        continue;
                      }
                      const nodeMsgs = (nodeVal as { messages: BaseMessage[] }).messages;
                      for (const m of nodeMsgs) {
                        const mType = m?.getType?.();
                        if (mType === "ai" || mType === "AIMessage") {
                          const toolCalls = (
                            m as { tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }> }
                          ).tool_calls;
                          if (Array.isArray(toolCalls) && toolCalls.length > 0) {
                            for (const tc of toolCalls) {
                              const tName = tc?.name || "tool";
                              const summaryLine = `调用工具 ${tName}`;
                              onProgress(summaryLine, 1);
                              onOutput("info", `[步骤] ${summaryLine}\n`);
                            }
                          }
                          const text = extractTextContent(m.content).trim();
                          if (text) {
                            lastAiText = text;
                            onProgress(text.split(/\r?\n/)[0] ?? "正在整理结论…", 0);
                          }
                        } else if (mType === "tool") {
                          const tName = (m as { name?: string }).name ?? "tool";
                          const preview = extractTextContent(m.content).trim().slice(0, 240);
                          if (preview) {
                            onOutput("info", `[结果 ${tName}] ${preview}\n`);
                          }
                        }
                      }
                    }
                  }
                  if (subagentType === "explore") {
                    const sanitized = sanitizeExploreReportText(lastAiText);
                    return sanitized.content;
                  }
                  return lastAiText || "后台子代理已完成。";
                } catch (err) {
                  if (signal.aborted) {
                    throw err;
                  }
                  if (subagentType === "explore") {
                    return formatExploreFailureReason(err);
                  }
                  throw err;
                } finally {
                  await disposeBgGitProxy?.().catch(() => {});
                }
              }
            })
          ]
        : []),
      createExploreTaskGuardMiddleware(),
      createPlanTaskGuardMiddleware({ getPermissionMode: getLivePermissionMode }),
      createWebToolsMiddleware({
        webTools: managedCtx?.managed ? managedCtx.webTools : undefined,
        llmToken: managedCtx?.managed ? managedCtx.llmToken : undefined,
        resolveLlmToken: managedCtx?.managed
          ? this.settingsService.getManagedTokenResolver()
          : undefined,
        sessionId: session.id,
        callSource,
        fetchImpl: createResilientGatewayFetch(this.webToolsFetchImpl ?? baseFactoryFetch ?? fetch)
      }),
      createImageGenerationMiddleware({
        availableImageModels: mediaCandidateModels,
        defaultModelId: managedCtx?.managed ? (managedCtx.defaultImageModelId ?? undefined) : undefined,
        preferredModelId: modelConfig.id,
        resolveTarget: (modelId) => {
          const target = this.modelService.resolveModelExecutionTarget(
            settings,
            modelId,
            true,
            managedCtx
          );
          return {
            config: target.config,
            factoryOptions: this.modelService.createModelFactoryOptionsForTarget(
              target,
              session.id,
              callSource,
              isEphemeral,
              options?.runId,
              undefined,
              null
            )
          };
        },
        fsDriver: sessionFs,
        getAbortSignal: () => this.runtimeState.activeAbortControllers.get(session.id)?.signal,
        onImageProduced: (info) => {
          emitForRun({
            type: "file.produced",
            file: {
              fileId: createId("file"),
              path: info.path,
              name: info.name,
              category: classifyLibraryCategoryFromPath(info.path, info.mimeType),
              mimeType: info.mimeType,
              sizeBytes: info.sizeBytes,
              deliveryRole: info.deliveryRole,
              ...(info.deliverableId ? { deliverableId: info.deliverableId } : {}),
              source: "bot_produced",
              createdAt: nowIso()
            }
          });
        }
      }),
      createVideoGenerationMiddleware({
        availableVideoModels: mediaCandidateModels,
        defaultModelId: managedCtx?.managed ? (managedCtx.defaultVideoModelId ?? undefined) : undefined,
        preferredModelId: modelConfig.id,
        resolveTarget: (modelId) => {
          const target = this.modelService.resolveModelExecutionTarget(
            settings,
            modelId,
            true,
            managedCtx
          );
          return {
            config: target.config,
            factoryOptions: this.modelService.createModelFactoryOptionsForTarget(
              target,
              session.id,
              callSource,
              isEphemeral,
              options?.runId,
              undefined,
              null
            )
          };
        },
        fsDriver: sessionFs,
        getAbortSignal: () => this.runtimeState.activeAbortControllers.get(session.id)?.signal,
        onVideoProduced: (info) => {
          emitForRun({
            type: "file.produced",
            file: {
              fileId: createId("file"),
              path: info.path,
              name: info.name,
              category: classifyLibraryCategoryFromPath(info.path, info.mimeType),
              mimeType: info.mimeType,
              sizeBytes: info.sizeBytes,
              deliveryRole: info.deliveryRole,
              ...(info.deliverableId ? { deliverableId: info.deliverableId } : {}),
              source: "bot_produced",
              createdAt: nowIso()
            }
          });
        }
      }),
      dynamicAssetsRefreshMiddleware,
      ...(selectedSkillPromptBlock
        ? [createSelectedSkillTurnMiddleware(selectedSkillPromptBlock)]
        : []),
      createHarnessTodoListMiddleware(),
      ...this.buildOptionalToolCallLimitMiddleware(),
      ...(fallbackModelEntries.length > 0
        ? [
            createLazyModelFallbackMiddleware(fallbackModelEntries, {
              onFallbackRetry: options?.onModelFallbackRetry
            })
          ]
        : []),
      createContextOverflowRecoveryMiddleware({
        model,
        totalTokens: modelConfig.contextWindowTokens,
        autocompactThresholdRatio: settings.autocompactThresholdRatio,
        staticOverheadTokens,
        emit: emitForRun
      }),
      createAnthropicCacheBreakpointMiddleware(),
      createAutoCompactionMiddleware({
        model,
        totalTokens: modelConfig.contextWindowTokens,
        autocompactThresholdRatio: settings.autocompactThresholdRatio,
        staticOverheadTokens,
        emit: emitForRun,
        enableOverflowRecovery: false
      }),
      createClarifyingCardMiddleware(),
      createSteeringMiddleware(session.id, this.runtimeState.steeringMailbox, emitForRun),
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
      createInvalidToolCallsRecoveryMiddleware(),
      createExecutionTracerMiddleware(() => this.runtimeState.activeRunTracers.get(session.id))
    ];

    const buildSessionSubagentExtraMiddleware = () => [
      ...(fallbackModelEntries.length > 0
        ? [createLazyModelFallbackMiddleware(fallbackModelEntries) as never]
        : []),
      createAnthropicCacheBreakpointMiddleware() as never,
      createInvalidToolCallsRecoveryMiddleware() as never
    ];

    const createSessionSubagentPermissionMiddleware = () =>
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
              `审批通过并切换为「${getPermissionModeLabelCompat(switchPermissionMode)}」`
            );
          }
        }
      });

    const subagents: SubAgent[] = [
      createExploreSubagent({
        backend: compositeBackend,
        rules: normalizedRules,
        orgDeniedTools,
        skillAllowedTools,
        activeSkillName: selectedSkill?.id,
        interruptOn,
        extraSystemPromptSection: subagentReadOnlyPathContextBlock,
        extraMiddleware: buildSessionSubagentExtraMiddleware()
      }),
      ...(session.permissionMode === "plan"
        ? [
            createPlanSubagent({
              backend: compositeBackend,
              rules: normalizedRules,
              orgDeniedTools,
              skillAllowedTools,
              activeSkillName: selectedSkill?.id,
              interruptOn,
              extraSystemPromptSection: subagentReadOnlyPathContextBlock,
              extraMiddleware: buildSessionSubagentExtraMiddleware()
            })
          ]
        : []),
      {
        name: "general-purpose",
        description:
          "General-purpose subagent for complex, multi-step tasks requiring full workspace access.",
        systemPrompt: `You are a general-purpose subagent operating in an isolated context. Complete the delegated task thoroughly and return a concise summary of your findings or changes. Note: \`/scratch/\` is a session-only virtual filesystem accessible to file tools (\`write_file\`/\`read_file\`/\`edit_file\`) but NOT visible to shell commands in \`execute\`; write any custom script or data file that needs to be run or read via \`execute\` to a regular workspace path (e.g. \`/script.py\`) and reference it using a workspace-relative path in \`execute\`.\n\n${subagentExecPathContextBlock}`,
        tools: mcpToolset.tools as SubAgent["tools"],
        permissions: [],
        middleware: [
          createEnhancedFilesystemMiddleware({
            backend: compositeBackend,
            getPermissions: getDynamicFsPermissions,
            readTracker: new FileReadStateTracker(),
            ...(skillScriptResolver ? { skillScriptResolver } : {})
          }) as never,
          createSessionSubagentPermissionMiddleware() as never,
          ...buildSessionSubagentExtraMiddleware()
        ]
      },
      {
        name: "code-reviewer",
        description: "Read-only subagent that reviews code changes, diffs, and test results in an isolated context.",
        systemPrompt: `Inspect git diffs and modified files carefully for correctness and regressions. You are strictly read-only and may ONLY use \`ls\`, \`read_file\`, \`glob\`, and \`grep\`.\n\n${subagentReadOnlyPathContextBlock}`,
        tools: [],
        permissions: [],
        middleware: [
          createEnhancedFilesystemMiddleware({
            backend: compositeBackend,
            permissions: [],
            tools: [...EXPLORE_ALLOWED_TOOL_NAMES],
            readTracker: new FileReadStateTracker()
          }) as never,
          createSessionSubagentPermissionMiddleware() as never,
          ...buildSessionSubagentExtraMiddleware()
        ]
      }
    ];

    const skillPaths = skills.length > 0 ? ["/skills/"] : undefined;
    const memoryPaths = memoryFiles.map((m) => m.path);

    const agent = createDeepAgent({
      name: "tracking-harness-agent",
      model,
      tools: mcpToolset.tools,
      systemPrompt: finalSessionSystemPrompt,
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

    const finalMcpToolset = mcpToolset;
    const finalDisposeGitProxy = disposeSessionGitProxy;
    if (options?.registerActiveAgent !== false) {
      this.runtimeState.activeAgents.set(session.id, agent as unknown as DeepAgent);
    }
    return {
      agent: agent as unknown as DeepAgent,
      model,
      modelConfig,
      telemetryBaseOptions,
      existingEvents,
      cleanupMcp: async () => {
        await Promise.allSettled([
          finalMcpToolset.close(),
          ...(finalDisposeGitProxy ? [finalDisposeGitProxy()] : [])
        ]);
      }
    };
    } catch (err) {
      const resolvedToolset = mcpToolset ?? (await mcpToolsetPromise.catch(() => undefined));
      await Promise.allSettled([
        ...(resolvedToolset ? [resolvedToolset.close()] : []),
        ...(disposeSessionGitProxy ? [disposeSessionGitProxy()] : [])
      ]);
      throw err;
    }
  }

  /** 选出这个 Worker 真正可以连接的 MCP，云端沙箱只保留策略允许的云连接。 */
  private resolveAllowedWorkerMcpServers(
    connections: McpServerConfig[] | undefined,
    effectiveCtx: ManagedRuntimeContext | null | undefined,
    settings?: HarnessSettings
  ): McpServerConfig[] {
    if (connections !== undefined) {
      return connections.filter(
        (srv) => srv.enabled && this.settingsService.checkMcpSandboxPolicy(srv, effectiveCtx).allowed
      );
    }
    if (this.settingsService.isCloudManagedSandbox(effectiveCtx)) {
      return (effectiveCtx?.cloudConnections ?? []).filter(
        (srv) => srv.enabled && this.settingsService.checkMcpSandboxPolicy(srv, effectiveCtx).allowed
      );
    }
    return settings ? this.settingsService.getAllowedMcpServers(settings, effectiveCtx) : [];
  }

  /**
   * 为 Worker 后台异步命令（bg_start）签发独立生命周期的 GitHub Git 回环代理驱动，
   * 防止主回合结束后清理路由导致后台 git clone/fetch/push 失去认证。
   * @author ding.shichen
   */
  async prepareWorkerShellDriverForBackgroundJob(input: {
    connections?: McpServerConfig[];
    managedContext?: ManagedRuntimeContext;
    resolveGatewayToken?: GatewayTokenResolver;
  }): Promise<{ shellDriver: IShellDriver; dispose?: () => Promise<void> }> {
    const effectiveCtx = input.managedContext ?? this.settingsService.getManagedContext();
    const effectiveTokenResolver =
      input.resolveGatewayToken ??
      (input.managedContext === undefined && effectiveCtx?.managed
        ? this.settingsService.getManagedTokenResolver()
        : undefined);
    const allowedMcpServers = this.resolveAllowedWorkerMcpServers(
      input.connections,
      effectiveCtx
    );
    const { shellDriver, disposeProxy } = await this.prepareShellDriverWithGitHubProxy(
      allowedMcpServers,
      effectiveCtx,
      effectiveTokenResolver
    );
    return {
      shellDriver,
      ...(disposeProxy ? { dispose: disposeProxy } : {})
    };
  }

  /**
   * 为云端 Super-agent Bot Worker 装配免交互 DeepAgent 图实例（隔离于 /work/<shortName> 工作目录）。
   *
   * @author ding.shichen
   */
  async buildSuperagentWorkerAgent(input: BuildWorkerAgentInput): Promise<BuiltWorkerAgent> {
    const effectiveCtx = input.managedContext ?? this.settingsService.getManagedContext();
    const effectiveTokenResolver =
      input.resolveGatewayToken ??
      (input.managedContext === undefined && effectiveCtx?.managed
        ? this.settingsService.getManagedTokenResolver()
        : undefined);
    const baseSettings = await this.settingsService.getRawSettings(
      this.driver.fs.getRootPath(),
      effectiveCtx
    );
    const settings = effectiveCtx?.managed
      ? this.settingsService.buildManagedCatalogSettings(baseSettings, effectiveCtx)
      : baseSettings;
    const target = this.modelService.resolveModelExecutionTarget(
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
      this.modelService.createModelFactoryOptionsForTarget(
        target,
        input.sessionId,
        input.callSource,
        false,
        input.runId,
        effectiveTokenResolver,
        resolveReportedReasoningEffort(modelConfig)
      )
    );
    const enabledModels = getEnabledModels(settings);
    const workerFallbackModelEntries: LazyFallbackModelEntry[] = modelConfig.fallbackModels
      .filter(
        (id, idx, arr) =>
          id !== modelConfig.id &&
          arr.indexOf(id) === idx &&
          enabledModels.some((m) => m.id === id)
      )
      .map((id) => ({
        id,
        create: () => {
          const fallbackTarget = this.modelService.resolveModelExecutionTarget(
            settings,
            id,
            true,
            effectiveCtx
          );
          const fallbackBaseConfig = fallbackTarget.config;
          const fallbackModelConfig = this.modelService.resolveModelConfigWithReasoningOverride(
            fallbackBaseConfig,
            input.reasoningEffort
          );
          return createChatModel(
            fallbackModelConfig,
            this.modelService.createModelFactoryOptionsForTarget(
              fallbackTarget,
              input.sessionId,
              input.callSource,
              false,
              input.runId,
              effectiveTokenResolver,
              resolveReportedReasoningEffort(fallbackModelConfig)
            )
          );
        }
      }));

    const allowedMcpServers = this.resolveAllowedWorkerMcpServers(
      input.connections,
      effectiveCtx,
      settings
    );
    let mcpToolset: Awaited<ReturnType<typeof this.mcpService.loadEnabledTools>> | undefined;
    let disposeWorkerGitProxy: (() => Promise<void>) | undefined;
    const mcpToolsetPromise = this.mcpService
      .loadEnabledTools(allowedMcpServers, effectiveCtx, effectiveTokenResolver)
      .then((res) => {
        mcpToolset = res;
        return res;
      });

    try {
      const [loadedToolset, { skills, memoryFiles }] = await Promise.all([
        mcpToolsetPromise,
        this.skillsAndMemoryService.loadActiveSkillsAndMemories(
          this.driver.fs.getRootPath(),
          settings
        )
      ]);
      mcpToolset = loadedToolset;
    for (const failure of mcpToolset.failures) {
      console.warn(
        `[SuperagentWorker] MCP connector "${failure.serverId}" failed to load: ${failure.error}`
      );
      const srv = allowedMcpServers.find((s) => s.id === failure.serverId);
      if (
        srv &&
        effectiveCtx?.managed &&
        isCloudOneClickMcpServer(
          srv,
          this.settingsService.getCloudOneClickValidationOptions(effectiveCtx)
        ) &&
        this.mcpService.isAuthFailureError(failure.error)
      ) {
        await this.mcpService
          .reportCloudConnectionExpired(
            srv.id,
            failure.error,
            effectiveCtx,
            effectiveTokenResolver
          )
          .catch(() => {});
      }
    }

    const normalizedRules = normalizeToolPermissionRules(settings.toolPermissionRules);
    const orgDeniedTools = normalizeToolRulePatternList(effectiveCtx?.policy?.deniedTools);
    const sessionFs = resolveFsForRoot(this.driver, input.workDirPath);
    const workDirShort = path.basename(input.workDirPath);
    const workerWorkPrefix = workDirShort ? `/work/${workDirShort}` : undefined;
    const emitWorkerFileWritten = (info: {
      path: string;
      sizeBytes: number;
      deliveryRole: ArtifactDeliveryRole;
      deliverableId?: string;
      title?: string;
    }) => {
      input.onFileWritten?.(info);
    };

    const workerSkillBaseRoot = this.driver.fs.getRootPath();
    const listResolvedSkillRoots = this.driver.env.listResolvedSkillRoots?.bind(this.driver.env);
    const resolveSkillFilePath = this.driver.env.resolveSkillFilePath?.bind(this.driver.env);
    const activeSkillIds = new Set(skills.map((s) => s.id));
    const workerEnabledSkillRoots =
      listResolvedSkillRoots && skills.length > 0
        ? (await listResolvedSkillRoots(workerSkillBaseRoot).catch(() => [])).filter((root) =>
            activeSkillIds.has(root.skillId)
          )
        : [];
    const workerSkillScriptResolver: SkillScriptResolver | undefined =
      resolveSkillFilePath && skills.length > 0
        ? async (skillId, relativeScriptPath) => {
            const cleanedId = skillId
              .trim()
              .replace(/^\/+/, "")
              .replace(/\/+$/, "")
              .replace(/^skills\//, "");
            if (!cleanedId || !activeSkillIds.has(cleanedId)) {
              return null;
            }
            return resolveSkillFilePath(workerSkillBaseRoot, cleanedId, relativeScriptPath);
          }
        : undefined;
    const workerPathContextBlock = buildSkillAndPathContextSection({
      workspaceRoot: sessionFs.getRootPath(),
      skills,
      canExecute: true,
      hasSkillScriptTool: Boolean(workerSkillScriptResolver),
      isSubagent: false
    });
    const workerSubagentExecPathContextBlock = buildSkillAndPathContextSection({
      workspaceRoot: sessionFs.getRootPath(),
      skills,
      canExecute: true,
      hasSkillScriptTool: Boolean(workerSkillScriptResolver),
      isSubagent: true
    });
    const workerSubagentReadOnlyPathContextBlock = buildSkillAndPathContextSection({
      workspaceRoot: sessionFs.getRootPath(),
      skills,
      canExecute: false,
      hasSkillScriptTool: false,
      isSubagent: true
    });

    const skillsSource = this.buildSkillsBackendSource(workerSkillBaseRoot, skills, activeSkillIds);

    const preparedWorkerGitProxy = await this.prepareShellDriverWithGitHubProxy(
      allowedMcpServers,
      effectiveCtx,
      effectiveTokenResolver
    );
    const workerShellDriver = preparedWorkerGitProxy.shellDriver;
    disposeWorkerGitProxy = preparedWorkerGitProxy.disposeProxy;

    const hasWorkerGitHubServer = allowedMcpServers.some(
      (srv) => srv.enabled && srv.id === CLOUD_ONE_CLICK_GITHUB_ID
    );
    const workerGitHubFailure = mcpToolset.failures.find(
      (f) => f.serverId === CLOUD_ONE_CLICK_GITHUB_ID
    );
    const workerGitHubToolCount = mcpToolset.serverToolCounts[CLOUD_ONE_CLICK_GITHUB_ID] ?? 0;
    const workerGitHubSection =
      hasWorkerGitHubServer || Boolean(disposeWorkerGitProxy)
        ? `\n\n${buildWorkerGitHubConnectionSection({
            gitProxyActive: Boolean(disposeWorkerGitProxy),
            mcpToolCount: workerGitHubToolCount,
            ...(workerGitHubFailure ? { mcpError: workerGitHubFailure.error } : {})
          })}`
        : "";
    const workerSystemPrompt = `${input.systemPrompt}\n\n${workerPathContextBlock}${workerGitHubSection}`;

    const compositeBackend = createHarnessCompositeBackend(
      sessionFs,
      workerShellDriver,
      this.storeAdapter,
      skillsSource,
      undefined,
      workerWorkPrefix || workerEnabledSkillRoots.length > 0
        ? {
            ...(workerWorkPrefix ? { stripVirtualPrefix: workerWorkPrefix } : {}),
            ...(workerEnabledSkillRoots.length > 0
              ? { enabledSkillRoots: workerEnabledSkillRoots }
              : {})
          }
        : undefined
    );

    const artifactEmit = (ev: HarnessEvent) => {
      if (ev.type === "artifact.emitted") {
        input.onArtifactEmitted(ev.artifact);
      }
    };

    const baseFactoryFetch = this.modelService.getBaseFactoryOptions().fetchImpl;
    const workerOnFileWritten = input.onFileWritten
      ? (info: {
          path: string;
          sizeBytes: number;
          deliveryRole: ArtifactDeliveryRole;
          deliverableId?: string;
        }) => {
          emitWorkerFileWritten({
            path: info.path,
            sizeBytes: info.sizeBytes,
            deliveryRole: info.deliveryRole,
            ...(info.deliverableId ? { deliverableId: info.deliverableId } : {})
          });
        }
      : undefined;
    const customMiddlewares = [
      createEnhancedFilesystemMiddleware({
        backend: compositeBackend,
        permissions: [],
        readTracker: this.runtimeState.getSessionReadTracker(input.sessionId),
        ...(workerSkillScriptResolver ? { skillScriptResolver: workerSkillScriptResolver } : {}),
        ...(workerOnFileWritten ? { onFileWritten: workerOnFileWritten } : {})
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
        resolveLlmToken: effectiveCtx?.managed ? effectiveTokenResolver : undefined,
        sessionId: input.sessionId,
        callSource: input.callSource,
        fetchImpl: createResilientGatewayFetch(this.webToolsFetchImpl ?? baseFactoryFetch ?? fetch)
      }),
      createImageGenerationMiddleware({
        availableImageModels: this.collectMediaCandidateModels(getEnabledModels(settings), effectiveCtx),
        defaultModelId: effectiveCtx?.managed
          ? (effectiveCtx.defaultImageModelId ?? undefined)
          : undefined,
        preferredModelId: modelConfig.id,
        resolveTarget: (modelId) => {
          const target = this.modelService.resolveModelExecutionTarget(
            settings,
            modelId,
            true,
            effectiveCtx
          );
          return {
            config: target.config,
            factoryOptions: this.modelService.createModelFactoryOptionsForTarget(
              target,
              input.sessionId,
              input.callSource,
              false,
              undefined,
              effectiveTokenResolver,
              null
            )
          };
        },
        fsDriver: sessionFs,
        ...(workerWorkPrefix ? { stripVirtualPrefix: workerWorkPrefix } : {}),
        onImageProduced: (info) => {
          emitWorkerFileWritten({
            path: info.path,
            sizeBytes: info.sizeBytes,
            deliveryRole: info.deliveryRole,
            ...(info.deliverableId ? { deliverableId: info.deliverableId } : {})
          });
        }
      }),
      createVideoGenerationMiddleware({
        availableVideoModels: this.collectMediaCandidateModels(getEnabledModels(settings), effectiveCtx),
        defaultModelId: effectiveCtx?.managed
          ? (effectiveCtx.defaultVideoModelId ?? undefined)
          : undefined,
        preferredModelId: modelConfig.id,
        resolveTarget: (modelId) => {
          const target = this.modelService.resolveModelExecutionTarget(
            settings,
            modelId,
            true,
            effectiveCtx
          );
          return {
            config: target.config,
            factoryOptions: this.modelService.createModelFactoryOptionsForTarget(
              target,
              input.sessionId,
              input.callSource,
              false,
              undefined,
              effectiveTokenResolver,
              null
            )
          };
        },
        fsDriver: sessionFs,
        ...(workerWorkPrefix ? { stripVirtualPrefix: workerWorkPrefix } : {}),
        onVideoProduced: (info) => {
          emitWorkerFileWritten({
            path: info.path,
            sizeBytes: info.sizeBytes,
            deliveryRole: info.deliveryRole,
            ...(info.deliverableId ? { deliverableId: info.deliverableId } : {})
          });
        }
      }),
      ...(input.browserDriver ?? this.driver.browser
        ? [
            createBrowserTakeoverMiddleware(input.browserDriver ?? this.driver.browser, {
              onRequestTakeover: input.onBrowserTakeover
            })
          ]
        : []),
      createHarnessTodoListMiddleware(),
      ...this.buildOptionalToolCallLimitMiddleware(),
      ...(workerFallbackModelEntries.length > 0
        ? [createLazyModelFallbackMiddleware(workerFallbackModelEntries)]
        : []),
      createContextOverflowRecoveryMiddleware({
        model,
        totalTokens: modelConfig.contextWindowTokens,
        autocompactThresholdRatio: settings.autocompactThresholdRatio,
        staticOverheadTokens: Math.ceil(workerSystemPrompt.length / 3),
        emit: () => {}
      }),
      createAnthropicCacheBreakpointMiddleware(),
      createAutoCompactionMiddleware({
        model,
        totalTokens: modelConfig.contextWindowTokens,
        autocompactThresholdRatio: settings.autocompactThresholdRatio,
        staticOverheadTokens: Math.ceil(workerSystemPrompt.length / 3),
        emit: () => {},
        enableOverflowRecovery: false
      }),
      input.steeringMiddleware,
      createArtifactEmitterMiddleware(artifactEmit, new Map(), {
        onDeliverFile: async ({ filePath, deliverableId, title }) => {
          const resolved = await resolveDeliverableFileForFs(sessionFs, filePath, {
            stripWorkPrefix: workerWorkPrefix,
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
      }),
      createInvalidToolCallsRecoveryMiddleware()
    ];

    const buildWorkerSubagentExtraMiddleware = () => [
      ...(workerFallbackModelEntries.length > 0
        ? [createLazyModelFallbackMiddleware(workerFallbackModelEntries) as never]
        : []),
      createAnthropicCacheBreakpointMiddleware() as never,
      createInvalidToolCallsRecoveryMiddleware() as never
    ];
    const createWorkerSubagentPermissionMiddleware = () =>
      createToolPermissionMiddleware({
        permissionMode: "bypass_permissions",
        rules: normalizedRules,
        orgDeniedTools,
        enableInteractiveApproval: false
      });
    const subagents: SubAgent[] = [
      createExploreSubagent({
        backend: compositeBackend,
        rules: normalizedRules,
        orgDeniedTools,
        extraSystemPromptSection: workerSubagentReadOnlyPathContextBlock,
        extraMiddleware: buildWorkerSubagentExtraMiddleware()
      }),
      {
        name: "general-purpose",
        description:
          "General-purpose subagent for complex, multi-step tasks requiring full workspace access.",
        systemPrompt: `You are a general-purpose subagent operating in an isolated context. Complete the delegated task thoroughly and return a concise summary of your findings or changes. Note: \`/scratch/\` is a session-only virtual filesystem accessible to file tools (\`write_file\`/\`read_file\`/\`edit_file\`) but NOT visible to shell commands in \`execute\`; write any custom script or data file that needs to be run or read via \`execute\` to a regular workspace path (e.g. \`/script.py\`) and reference it using a workspace-relative path in \`execute\`.\n\n${workerSubagentExecPathContextBlock}`,
        tools: [...mcpToolset.tools, ...input.extraTools] as SubAgent["tools"],
        permissions: [],
        middleware: [
          createWorkerSubagentPermissionMiddleware() as never,
          createEnhancedFilesystemMiddleware({
            backend: compositeBackend,
            permissions: [],
            readTracker: new FileReadStateTracker(),
            ...(workerSkillScriptResolver ? { skillScriptResolver: workerSkillScriptResolver } : {}),
            ...(workerOnFileWritten ? { onFileWritten: workerOnFileWritten } : {})
          }) as never,
          ...buildWorkerSubagentExtraMiddleware()
        ]
      },
      {
        name: "code-reviewer",
        description: "Read-only subagent that reviews code changes, diffs, and test results in an isolated context.",
        systemPrompt: `Inspect git diffs and modified files carefully for correctness and regressions. You are strictly read-only and may ONLY use \`ls\`, \`read_file\`, \`glob\`, and \`grep\`.\n\n${workerSubagentReadOnlyPathContextBlock}`,
        tools: [],
        permissions: [],
        middleware: [
          createEnhancedFilesystemMiddleware({
            backend: compositeBackend,
            permissions: [],
            tools: [...EXPLORE_ALLOWED_TOOL_NAMES],
            readTracker: new FileReadStateTracker()
          }) as never,
          createWorkerSubagentPermissionMiddleware() as never,
          ...buildWorkerSubagentExtraMiddleware()
        ]
      }
    ];

    const checkpointer = this.runtimeState.getActiveCheckpointer();
    const skillPaths = skills.length > 0 ? ["/skills/"] : undefined;
    const memoryPaths = memoryFiles.map((m) => m.path);

    const agent = createDeepAgent({
      name: "tracking-harness-superagent-worker",
      model,
      tools: [...mcpToolset.tools, ...input.extraTools],
      systemPrompt: workerSystemPrompt,
      backend: compositeBackend,
      store: this.storeAdapter,
      checkpointer,
      middleware: customMiddlewares as never,
      subagents,
      permissions: [],
      skills: skillPaths,
      memory: memoryPaths.length > 0 ? memoryPaths : undefined
    });

    const finalWorkerMcpToolset = mcpToolset;
    const finalDisposeWorkerGitProxy = disposeWorkerGitProxy;
    return {
      invoke: (invokeInput, config) =>
        (agent as unknown as { invoke: BuiltWorkerAgent["invoke"] }).invoke(invokeInput, config),
      cleanup: async () => {
        await Promise.allSettled([
          finalWorkerMcpToolset.close(),
          ...(finalDisposeWorkerGitProxy ? [finalDisposeWorkerGitProxy()] : [])
        ]);
      }
    };
    } catch (err) {
      const resolvedToolset = mcpToolset ?? (await mcpToolsetPromise.catch(() => undefined));
      await Promise.allSettled([
        ...(resolvedToolset ? [resolvedToolset.close()] : []),
        ...(disposeWorkerGitProxy ? [disposeWorkerGitProxy()] : [])
      ]);
      throw err;
    }
  }

  /**
   * 构造主会话、Super-agent Worker 与后台子代理共用的虚拟 `/skills/` 数据源，
   * 统一复用目录枚举回调与路径安全边界校验，杜绝 Worker 遗漏 `listSkillEntries` 或路径穿越风险。
   *
   * @author ding.shichen
   */
  private buildSkillsBackendSource(
    baseRoot: string,
    skills: readonly Awaited<
      ReturnType<SkillsAndMemoryService["loadActiveSkillsAndMemories"]>
    >["skills"][number][],
    activeSkillIds: ReadonlySet<string>
  ): SkillsBackendSource | undefined {
    const readSkillFile = this.driver.env.readSkillFile?.bind(this.driver.env);
    if (!readSkillFile) return undefined;
    const listSkillEntries = this.driver.env.listSkillEntries?.bind(this.driver.env);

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

    return {
      listSkills: async () => [...skills],
      ...(listSkillEntries
        ? {
            listSkillEntries: async (relativePath) => {
              if (!resolveActiveSkillIdFromPath(relativePath)) {
                return null;
              }
              return listSkillEntries(baseRoot, relativePath);
            }
          }
        : {}),
      readSkillFile: async (relativePath) => {
        if (!resolveActiveSkillIdFromPath(relativePath)) {
          return null;
        }
        return readSkillFile(baseRoot, relativePath);
      }
    };
  }

  /**
   * 为 Super-agent Worker 的 `bg_start(kind="subagent")` 运行绑定当前工单目录、
   * 完整文件系统/命令工具、已启用 Skill、受控 MCP 与组织权限策略的后台子代理，支持 AbortSignal 取消。
   *
   * @author ding.shichen
   */
  async runSuperagentWorkerBackgroundSubagent(
    input: RunWorkerBackgroundSubagentInput
  ): Promise<string> {
    if (input.signal.aborted) {
      const err = new Error("后台子任务已取消");
      err.name = "AbortError";
      throw err;
    }

    const effectiveCtx = input.managedContext ?? this.settingsService.getManagedContext();
    const effectiveTokenResolver =
      input.resolveGatewayToken ??
      (effectiveCtx?.managed && !input.managedContext
        ? this.settingsService.getManagedTokenResolver()
        : undefined);
    const baseSettings = await this.settingsService.getRawSettings(
      this.driver.fs.getRootPath(),
      effectiveCtx
    );
    const settings = effectiveCtx?.managed
      ? this.settingsService.buildManagedCatalogSettings(baseSettings, effectiveCtx)
      : baseSettings;
    const primaryTarget = this.modelService.resolveModelExecutionTarget(
      settings,
      input.modelId,
      false,
      effectiveCtx
    );
    const modelConfig = this.modelService.resolveModelConfigWithReasoningOverride(
      primaryTarget.config,
      input.reasoningEffort
    );
    const model = createChatModel(
      modelConfig,
      this.modelService.createModelFactoryOptionsForTarget(
        primaryTarget,
        input.sessionId,
        input.callSource,
        false,
        input.runId,
        effectiveTokenResolver,
        resolveReportedReasoningEffort(modelConfig)
      )
    );

    const enabledModels = getEnabledModels(settings);
    const fallbackEntries: LazyFallbackModelEntry[] = modelConfig.fallbackModels
      .filter(
        (id, idx, arr) =>
          id !== modelConfig.id &&
          arr.indexOf(id) === idx &&
          enabledModels.some((m) => m.id === id)
      )
      .map((id) => ({
      id,
      create: () => {
        const fbTarget = this.modelService.resolveModelExecutionTarget(
          settings,
          id,
          true,
          effectiveCtx
        );
        const fbConfig = this.modelService.resolveModelConfigWithReasoningOverride(
          fbTarget.config,
          input.reasoningEffort
        );
        return createChatModel(
          fbConfig,
          this.modelService.createModelFactoryOptionsForTarget(
            fbTarget,
            input.sessionId,
            input.callSource,
            false,
            input.runId,
            effectiveTokenResolver,
            resolveReportedReasoningEffort(fbConfig)
          )
        );
      }
    }));

    const allowedMcpServers = this.resolveAllowedWorkerMcpServers(
      input.connections,
      effectiveCtx,
      settings
    );
    let mcpToolset: Awaited<ReturnType<typeof this.mcpService.loadEnabledTools>> | undefined;
    let disposeSubGitProxy: (() => Promise<void>) | undefined;
    const mcpToolsetPromise = this.mcpService
      .loadEnabledTools(allowedMcpServers, effectiveCtx, effectiveTokenResolver)
      .then((res) => {
        mcpToolset = res;
        return res;
      });

    try {
      const [loadedToolset, { skills, memoryFiles }] = await Promise.all([
        mcpToolsetPromise,
        this.skillsAndMemoryService.loadActiveSkillsAndMemories(
          this.driver.fs.getRootPath(),
          settings
        )
      ]);
      mcpToolset = loadedToolset;
      if (input.signal.aborted) {
        const err = new Error("后台子任务已取消");
        err.name = "AbortError";
        throw err;
      }

      const normalizedRules = normalizeToolPermissionRules(settings.toolPermissionRules);
      const orgDeniedTools = normalizeToolRulePatternList(effectiveCtx?.policy?.deniedTools);
      const sessionFs = resolveFsForRoot(this.driver, input.workDirPath);
      const workDirShort = input.shortName || path.basename(input.workDirPath);
      const workerWorkPrefix = workDirShort ? `/work/${workDirShort}` : undefined;

      const workerSkillBaseRoot = this.driver.fs.getRootPath();
      const listResolvedSkillRoots = this.driver.env.listResolvedSkillRoots?.bind(this.driver.env);
      const resolveSkillFilePath = this.driver.env.resolveSkillFilePath?.bind(this.driver.env);
      const activeSkillIds = new Set(skills.map((s) => s.id));
      const enabledSkillRoots =
        listResolvedSkillRoots && skills.length > 0
          ? (await listResolvedSkillRoots(workerSkillBaseRoot).catch(() => [])).filter((root) =>
              activeSkillIds.has(root.skillId)
            )
          : [];
      const skillScriptResolver: SkillScriptResolver | undefined =
        resolveSkillFilePath && skills.length > 0
          ? async (skillId, relativeScriptPath) => {
              const cleanedId = skillId
                .trim()
                .replace(/^\/+/, "")
                .replace(/\/+$/, "")
                .replace(/^skills\//, "");
              if (!cleanedId || !activeSkillIds.has(cleanedId)) {
                return null;
              }
              return resolveSkillFilePath(workerSkillBaseRoot, cleanedId, relativeScriptPath);
            }
          : undefined;

      const skillsSource = this.buildSkillsBackendSource(
        workerSkillBaseRoot,
        skills,
        activeSkillIds
      );

      const preparedGitProxy = await this.prepareShellDriverWithGitHubProxy(
        allowedMcpServers,
        effectiveCtx,
        effectiveTokenResolver
      );
      const subShellDriver = preparedGitProxy.shellDriver;
      disposeSubGitProxy = preparedGitProxy.disposeProxy;

      const compositeBackend = createHarnessCompositeBackend(
        sessionFs,
        subShellDriver,
        this.storeAdapter,
        skillsSource,
        undefined,
        workerWorkPrefix || enabledSkillRoots.length > 0
          ? {
              ...(workerWorkPrefix ? { stripVirtualPrefix: workerWorkPrefix } : {}),
              ...(enabledSkillRoots.length > 0 ? { enabledSkillRoots } : {})
            }
          : undefined
      );

      const pathContextBlock = buildSkillAndPathContextSection({
        workspaceRoot: sessionFs.getRootPath(),
        skills,
        canExecute: true,
        hasSkillScriptTool: Boolean(skillScriptResolver),
        isSubagent: true
      });
      const baseFactoryFetch = this.modelService.getBaseFactoryOptions().fetchImpl;
      const systemPrompt = [
        "你是当前工单的后台子调查代理，运行在与主 Worker 相同的工单隔离目录中。",
        "请充分利用当前工单内的文件工具（ls / read_file / glob / grep / write_file / edit_file）、Shell 命令（execute）以及已启用的虚拟 Skill（/skills/<skill_id>/...）与 run_skill_script 完成委派调查，并返回简洁准确、经核验的结论。",
        "",
        pathContextBlock
      ].join("\n");

      const agent = createDeepAgent({
        name: "tracking-harness-superagent-bg-subagent",
        model,
        tools: [...mcpToolset.tools],
        systemPrompt,
        backend: compositeBackend,
        store: this.storeAdapter,
        checkpointer: new MemorySaver(),
        middleware: [
          createEnhancedFilesystemMiddleware({
            backend: compositeBackend,
            permissions: [],
            readTracker: new FileReadStateTracker(),
            ...(skillScriptResolver ? { skillScriptResolver } : {}),
            onExecute: async (subExec) => {
              const res = await subShellDriver.execute(subExec.command, {
                cwd: sessionFs.getRootPath(),
                ...(subExec.argv ? { argv: subExec.argv } : {}),
                ...(subExec.env ? { env: subExec.env } : {}),
                timeoutMs: subExec.timeoutMs,
                signal: input.signal
              });
              return { mode: "sync", result: res };
            }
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
            resolveLlmToken: effectiveCtx?.managed ? effectiveTokenResolver : undefined,
            sessionId: input.sessionId,
            callSource: input.callSource,
            fetchImpl: createResilientGatewayFetch(
              this.webToolsFetchImpl ?? baseFactoryFetch ?? fetch
            )
          }),
          ...this.buildOptionalToolCallLimitMiddleware(),
          ...(fallbackEntries.length > 0
            ? [createLazyModelFallbackMiddleware(fallbackEntries)]
            : []),
          createAnthropicCacheBreakpointMiddleware(),
          createInvalidToolCallsRecoveryMiddleware()
        ] as never,
        permissions: [],
        skills: skills.length > 0 ? ["/skills/"] : undefined,
        memory: memoryFiles.length > 0 ? memoryFiles.map((m) => m.path) : undefined
      });

      const result = await (
        agent as unknown as {
          invoke: (
            payload: { messages: BaseMessage[] },
            config?: Record<string, unknown>
          ) => Promise<unknown>;
        }
      ).invoke(
        { messages: [new HumanMessage(input.prompt)] },
        {
          configurable: { thread_id: `${input.sessionId}:${input.runId}` },
          signal: input.signal
        }
      );

      const msgs = (result as { messages?: BaseMessage[] } | undefined)?.messages;
      if (Array.isArray(msgs)) {
        for (let i = msgs.length - 1; i >= 0; i -= 1) {
          const msg = msgs[i];
          if (msg?.getType?.() === "ai") {
            const txt = extractTextContent(msg.content).trim();
            if (txt) return txt;
          }
        }
      }
      return "后台子调查已完成。";
    } finally {
      const resolvedToolset = mcpToolset ?? (await mcpToolsetPromise.catch(() => undefined));
      await Promise.allSettled([
        ...(resolvedToolset ? [resolvedToolset.close()] : []),
        ...(disposeSubGitProxy ? [disposeSubGitProxy()] : [])
      ]);
    }
  }
}

import { getPermissionModeLabel } from "@tracking-harness/protocol";
function getPermissionModeLabelCompat(mode: PermissionMode): string {
  return getPermissionModeLabel(mode);
}

export interface LazyFallbackModelEntry {
  id: string;
  create: () => BaseChatModel;
}

export interface LazyFallbackMiddlewareOptions {
  onFallbackRetry?: (info: { nextModelId: string; error: unknown }) => void;
}

/**
 * 懒加载备用模型回退中间件：
 * - 仅在主模型调用失败后才按顺序实例化备用模型并缓存实例，避免不可用备用模型（例如缺少 API Key）
 *   在组装阶段阻断主模型执行；
 * - 单个备用模型初始化失败时记录并自动跳过，继续尝试下一个有效备用模型；
 * - 每次切换到备用模型发起完整重新生成前回调 `onFallbackRetry`，通知执行层重置上一失败尝试的半截流式状态；
 * - 若所有备用模型均无法初始化，则重抛主模型原始异常，避免暴露无关的配置错误掩盖主因。
 *
 * @author ding.shichen
 */
export function createLazyModelFallbackMiddleware(
  entries: readonly LazyFallbackModelEntry[],
  options?: LazyFallbackMiddlewareOptions
) {
  const cachedModels = new Map<string, BaseChatModel>();
  const unavailableIds = new Set<string>();

  return createMiddleware({
    name: "modelFallbackMiddleware",
    wrapModelCall: async (request, handler) => {
      try {
        return await handler(request);
      } catch (primaryError) {
        let lastInvocationError: unknown = primaryError;
        let attemptedAnyFallback = false;

        for (const entry of entries) {
          if (unavailableIds.has(entry.id)) {
            continue;
          }
          let fallbackModel = cachedModels.get(entry.id);
          if (!fallbackModel) {
            try {
              fallbackModel = entry.create();
              cachedModels.set(entry.id, fallbackModel);
            } catch {
              unavailableIds.add(entry.id);
              continue;
            }
          }
          attemptedAnyFallback = true;
          options?.onFallbackRetry?.({
            nextModelId: entry.id,
            error: lastInvocationError
          });
          try {
            return await handler({
              ...request,
              model: fallbackModel
            });
          } catch (fallbackError) {
            lastInvocationError = fallbackError;
          }
        }

        throw attemptedAnyFallback ? lastInvocationError : primaryError;
      }
    }
  });
}
