import {
  CLOUD_CUSTOM_MCP_DISABLED_REASON,
  CLOUD_ONE_CLICK_GITHUB_GIT_BASE_URL_KEY,
  CLOUD_ONE_CLICK_GITHUB_ID,
  CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID,
  computeProjectMcpOverride,
  DEFAULT_ALLOW_REMOTE_CONTROL,
  DEFAULT_GITHUB_GIT_BASE_URL,
  evaluateCloudMcpServer,
  evaluateMcpSandboxPolicy,
  filterCloudAllowedMcpServers,
  getEnabledModels,
  hasDisallowedCloudMcpServers,
  isCloudOneClickMcpServer,
  mergeProjectAndUserMcpServers,
  normalizeAllowedPermissionModes,
  normalizeAutoArchiveDays,
  normalizeHarnessSettings,
  normalizePermissionMode,
  normalizeToolPermissionRules,
  normalizeTracePolicy,
  parseWorkspaceMcpJson,
  redactMcpServerConfig,
  resolveEffectiveTraceLevel,
  restoreMaskedMcpSecrets,
  stripProjectMcpTransientFields,
  WORKSPACE_MCP_RELATIVE_PATH,
  type CloudOneClickMcpValidationOptions,
  type HarnessSettings,
  type HarnessSettingsPatch,
  type IHarnessDriver,
  type ManagedRuntimeContext,
  type McpSecurityPolicy,
  type McpServerConfig,
  type ModelConfig,
  type PermissionMode,
  type ProjectMcpLocalOverride,
  type ProviderConfig,
  type WorkspaceMcpIssue,
  type WorkspaceMcpLoadResult
} from "@tracking-harness/protocol";
import {
  createAutoRefreshingTokenResolver,
  type GatewayTokenResolver,
  type RefreshedGatewayToken
} from "../utils/gateway-token.js";
import { nowIso } from "../utils/id.js";
import { syncSettingsForPluginTransition } from "./plugin-utils.js";
import { normalizeWorkspaceOverrideKey, resolveFsForRoot } from "./prompt-and-turn-input.js";
import type { SessionRuntimeState } from "./session-runtime-state.js";

/**
 * 管理组织策略、托管上下文、权限模式、工作区与用户级设置合并及敏感字段脱敏。
 *
 * @author ding.shichen
 */
export class SettingsAndPolicyService {
  private readonly driver: IHarnessDriver;
  private readonly runtimeState: SessionRuntimeState;
  readonly defaultSettings: HarnessSettings;
  private readonly allowLocalCustomProvidersFlag: boolean;
  private readonly mcpSecurityPolicy?: McpSecurityPolicy;
  private managedContext: ManagedRuntimeContext | null = null;
  private readonly refreshManagedRuntimeToken?: (
    currentCtx: ManagedRuntimeContext,
    signal?: AbortSignal | null
  ) => Promise<RefreshedGatewayToken | null>;
  private readonly managedTokenResolver: GatewayTokenResolver;

  private onInvalidateMcpCache?: (serverIds: string[]) => void;
  private onApplyAutoArchive?: (settings: HarnessSettings) => Promise<void>;
  private onRefreshContextSnapshots?: (settings: HarnessSettings) => Promise<void>;

  constructor(deps: {
    driver: IHarnessDriver;
    runtimeState: SessionRuntimeState;
    defaultSettings?: Partial<HarnessSettings>;
    allowLocalCustomProviders?: boolean;
    mcpSecurityPolicy?: McpSecurityPolicy;
    refreshManagedRuntimeToken?: (
      currentCtx: ManagedRuntimeContext,
      signal?: AbortSignal | null
    ) => Promise<RefreshedGatewayToken | null>;
  }) {
    this.driver = deps.driver;
    this.runtimeState = deps.runtimeState;
    this.allowLocalCustomProvidersFlag =
      deps.allowLocalCustomProviders ?? (this.driver.mode === "local");
    this.mcpSecurityPolicy = deps.mcpSecurityPolicy;
    this.refreshManagedRuntimeToken = deps.refreshManagedRuntimeToken;
    this.managedTokenResolver = createAutoRefreshingTokenResolver({
      getCurrent: () => ({
        token: this.managedContext?.managed ? this.managedContext.llmToken : undefined,
        tokenExpiresAt: this.managedContext?.managed
          ? this.managedContext.tokenExpiresAt
          : undefined
      }),
      refresh: this.refreshManagedRuntimeToken
        ? async (signal) => {
            const ctx = this.managedContext;
            if (!ctx?.managed || !this.refreshManagedRuntimeToken) return null;
            return this.refreshManagedRuntimeToken(ctx, signal);
          }
        : undefined,
      onRefreshed: (next) => {
        if (!this.managedContext?.managed) return;
        this.managedContext = {
          ...this.managedContext,
          llmToken: next.llmToken,
          ...(next.tokenExpiresAt ? { tokenExpiresAt: next.tokenExpiresAt } : {})
        };
      }
    });

    const normalizedDefaults = normalizeHarnessSettings({
      activeModelId: deps.defaultSettings?.activeModelId ?? "",
      providers: deps.defaultSettings?.providers ?? [],
      models: deps.defaultSettings?.models ?? [],
      systemInstructions: deps.defaultSettings?.systemInstructions ?? "",
      permissionMode: deps.defaultSettings?.permissionMode ?? "auto",
      toolPermissionRules: normalizeToolPermissionRules(
        deps.defaultSettings?.toolPermissionRules
      ),
      autocompactThresholdRatio: deps.defaultSettings?.autocompactThresholdRatio ?? 0.82,
      autocompactBufferRatio: deps.defaultSettings?.autocompactBufferRatio ?? 0.15,
      mcpServers: deps.defaultSettings?.mcpServers ?? [],
      plugins: deps.defaultSettings?.plugins ?? [],
      disabledSkillIds: deps.defaultSettings?.disabledSkillIds ?? [],
      disabledMemoryPaths: deps.defaultSettings?.disabledMemoryPaths ?? [],
      activeGatewayId:
        deps.defaultSettings?.activeGatewayId ??
        (this.driver.mode === "sandbox" ? "cloud-control-plane" : "local-daemon"),
      gateways: deps.defaultSettings?.gateways ?? [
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
  }

  bindHooks(hooks: {
    onInvalidateMcpCache: (serverIds: string[]) => void;
    onApplyAutoArchive: (settings: HarnessSettings) => Promise<void>;
    onRefreshContextSnapshots: (settings: HarnessSettings) => Promise<void>;
  }): void {
    this.onInvalidateMcpCache = hooks.onInvalidateMcpCache;
    this.onApplyAutoArchive = hooks.onApplyAutoArchive;
    this.onRefreshContextSnapshots = hooks.onRefreshContextSnapshots;
  }

  setManagedContext(ctx: ManagedRuntimeContext | null): void {
    const stripTokenFields = (val: ManagedRuntimeContext | null): string => {
      if (!val) return "";
      const { llmToken: _t, tokenExpiresAt: _e, ...rest } = val;
      return JSON.stringify(rest);
    };
    const prevKey = stripTokenFields(this.managedContext);
    const nextKey = stripTokenFields(ctx);
    this.managedContext = ctx;
    if (prevKey !== nextKey) {
      this.runtimeState.activeAgents.clear();
    }
  }

  getManagedContext(): ManagedRuntimeContext | null {
    return this.managedContext;
  }

  /**
   * 返回面向全局受控上下文的动态短期执行令牌解析器；
   * 支持运行中读取最新同步的令牌，并在云端沙箱配置续期回调时自动无感续期。
   * @author ding.shichen
   */
  getManagedTokenResolver(): GatewayTokenResolver {
    return this.managedTokenResolver;
  }

  getAllowedPermissionModes(): PermissionMode[] | undefined {
    const raw = this.managedContext?.managed
      ? this.managedContext.policy?.allowedPermissionModes
      : undefined;
    if (!raw || raw.length === 0) return undefined;
    const normalized = normalizeAllowedPermissionModes(raw);
    return normalized.length > 0 ? normalized : undefined;
  }

  assertPermissionModeAllowed(mode: PermissionMode | string): void {
    const normalizedMode = normalizePermissionMode(mode);
    const allowed = this.getAllowedPermissionModes();
    if (allowed && allowed.length > 0 && !allowed.includes(normalizedMode)) {
      throw new Error(
        `Permission mode "${normalizedMode}" is disabled by organization policy (allowed: ${allowed.join(", ")}).`
      );
    }
  }

  allowsLocalCustomProviders(): boolean {
    if (this.driver.mode === "sandbox" || !this.allowLocalCustomProvidersFlag) {
      return false;
    }
    if (this.managedContext?.managed) {
      return this.managedContext.allowLocalCustomProviders === true;
    }
    return true;
  }

  isManagedOrgModel(
    modelId: string,
    overrideCtx?: ManagedRuntimeContext | null
  ): boolean {
    const ctx = overrideCtx !== undefined ? overrideCtx : this.managedContext;
    if (!ctx?.managed) return false;
    return (
      ctx.models.some((m) => m.id === modelId) ||
      Boolean(ctx.systemModels?.some((m) => m.id === modelId))
    );
  }

  /**
   * 返回中控下发的组织级系统能力模型列表（如设为「指定成员可见」但被选为自动判定/默认生图/默认生视频的模型），
   * 仅供引擎内部工具与分类器调用，不合并进用户普通聊天模型选择器。
   * @author ding.shichen
   */
  getManagedSystemModels(overrideCtx?: ManagedRuntimeContext | null): ModelConfig[] {
    const ctx = overrideCtx !== undefined ? overrideCtx : this.managedContext;
    if (!ctx?.managed || !ctx.systemModels || ctx.systemModels.length === 0) {
      return [];
    }
    return ctx.systemModels.map((item) => ({
      id: item.id,
      providerId: item.providerId,
      providerName: item.providerName,
      provider: item.providerType,
      model: item.modelKey,
      label: item.label,
      enabled: item.enabled,
      catalogModelId: item.catalogModelId ?? null,
      inputModalities: item.inputModalities,
      outputModalities: item.outputModalities,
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
    }));
  }

  isCloudManagedSandbox(overrideCtx?: ManagedRuntimeContext | null): boolean {
    if (this.driver.mode === "sandbox" || !this.allowLocalCustomProvidersFlag) {
      return true;
    }
    const ctx = overrideCtx !== undefined ? overrideCtx : this.managedContext;
    return ctx?.managed === true && ctx.allowLocalCustomProviders !== true;
  }

  getCloudOneClickValidationOptions(
    overrideCtx?: ManagedRuntimeContext | null
  ): CloudOneClickMcpValidationOptions | undefined {
    const ctx = overrideCtx !== undefined ? overrideCtx : this.managedContext;
    const ghUrl = ctx?.cloudOneClickEndpoints?.github?.trim();
    return ghUrl ? { allowedGithubUrl: ghUrl } : undefined;
  }

  getGitHubGitBaseUrl(overrideCtx?: ManagedRuntimeContext | null): string {
    const ctx = overrideCtx !== undefined ? overrideCtx : this.managedContext;
    const override = ctx?.cloudOneClickEndpoints?.[CLOUD_ONE_CLICK_GITHUB_GIT_BASE_URL_KEY]?.trim();
    return override || DEFAULT_GITHUB_GIT_BASE_URL;
  }

  resolveActiveGitHubOneClickServer(
    allowedMcpServers: readonly McpServerConfig[],
    overrideCtx?: ManagedRuntimeContext | null
  ): McpServerConfig | undefined {
    const ctx = overrideCtx !== undefined ? overrideCtx : this.managedContext;
    if (!ctx?.managed || !ctx.llmToken?.trim() || !ctx.mcpOAuthGatewayBaseUrl?.trim()) {
      return undefined;
    }
    const validationOpts = this.getCloudOneClickValidationOptions(ctx);
    return allowedMcpServers.find(
      (srv) =>
        srv.enabled &&
        srv.id === CLOUD_ONE_CLICK_GITHUB_ID &&
        isCloudOneClickMcpServer(srv, validationOpts)
    );
  }

  getEffectiveMcpSecurityPolicy(): McpSecurityPolicy | undefined {
    if (
      this.managedContext?.managed === true &&
      !this.allowsLocalCustomProviders() &&
      this.managedContext.policy?.mcpPolicy
    ) {
      return this.managedContext.policy.mcpPolicy;
    }
    return this.mcpSecurityPolicy;
  }

  isCloudSandboxMcpPolicyActive(overrideCtx?: ManagedRuntimeContext | null): boolean {
    return this.isCloudManagedSandbox(overrideCtx) || Boolean(this.getEffectiveMcpSecurityPolicy());
  }

  checkMcpSandboxPolicy(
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
    return evaluateMcpSandboxPolicy(server, activePolicy, ctx?.mcpCatalog);
  }

  getAllowedMcpServers(
    settings: HarnessSettings,
    overrideCtx?: ManagedRuntimeContext | null
  ): McpServerConfig[] {
    const ctx = overrideCtx !== undefined ? overrideCtx : this.managedContext;
    const isCloud = this.isCloudManagedSandbox(overrideCtx);
    const validationOpts = this.getCloudOneClickValidationOptions(overrideCtx);
    const activeCloudConnections = Array.isArray(ctx?.cloudConnections)
      ? ctx.cloudConnections.filter((srv) => isCloudOneClickMcpServer(srv, validationOpts))
      : [];
    const activeCloudIds = new Set(activeCloudConnections.map((s) => s.id));

    if (ctx?.managed && (isCloud || activeCloudConnections.length > 0)) {
      const prefDisabled = new Set(
        settings.mcpServers
          .filter(
            (s) =>
              !s.enabled &&
              (isCloud || s.templateId === CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID)
          )
          .map((s) => s.id)
      );
      const customConflictIds = new Set(
        isCloud
          ? []
          : settings.mcpServers
              .filter(
                (s) =>
                  s.id === CLOUD_ONE_CLICK_GITHUB_ID &&
                  s.templateId !== CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID
              )
              .map((s) => s.id)
      );
      const merged = new Map<string, McpServerConfig>();
      for (const srv of settings.mcpServers) {
        // 清理已断开的本地残留云端一键连接记录，避免断开后继续生效
        if (
          !isCloud &&
          srv.templateId === CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID &&
          !activeCloudIds.has(srv.id)
        ) {
          continue;
        }
        if (srv.enabled && this.checkMcpSandboxPolicy(srv, overrideCtx).allowed) {
          merged.set(srv.id, srv);
        }
      }
      for (const srv of activeCloudConnections) {
        if (
          srv.enabled &&
          !prefDisabled.has(srv.id) &&
          !customConflictIds.has(srv.id) &&
          this.checkMcpSandboxPolicy(srv, overrideCtx).allowed
        ) {
          merged.set(srv.id, srv);
        }
      }
      return Array.from(merged.values());
    }

    return settings.mcpServers.filter((srv) => {
      if (
        ctx?.managed &&
        !isCloud &&
        srv.templateId === CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID
      ) {
        return false;
      }
      return srv.enabled && this.checkMcpSandboxPolicy(srv, overrideCtx).allowed;
    });
  }

  buildManagedCatalogSettings(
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
        inputModalities: item.inputModalities,
        outputModalities: item.outputModalities,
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

    const validationOpts = this.getCloudOneClickValidationOptions(ctx);
    const activeCloudConnections = Array.isArray(ctx.cloudConnections)
      ? ctx.cloudConnections.filter((c) => isCloudOneClickMcpServer(c, validationOpts))
      : [];
    const activeCloudById = new Map(activeCloudConnections.map((c) => [c.id, c]));

    let nextMcpServers = base.mcpServers;
    if (isCloudCtx) {
      if (activeCloudConnections.length > 0) {
        const existingIds = new Set(nextMcpServers.map((s) => s.id));
        const appended = activeCloudConnections.filter((c) => !existingIds.has(c.id));
        if (appended.length > 0) {
          nextMcpServers = [...nextMcpServers, ...appended];
        }
      }
    } else {
      // 本地受控模式：自动同步并合并已连接的云端一键连接，同时保留用户原有自定义同 ID 连接与本地启停偏好
      const replaced: McpServerConfig[] = [];
      const seenIds = new Set<string>();
      for (const srv of nextMcpServers) {
        if (srv.templateId === CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID) {
          const live = activeCloudById.get(srv.id);
          if (!live) {
            // 云端已断开时自动剔除本地缓存的残留一键连接项
            continue;
          }
          seenIds.add(srv.id);
          replaced.push({
            ...live,
            enabled: srv.enabled,
            toolCount: srv.toolCount ?? live.toolCount,
            ...(srv.resourceCount !== undefined ? { resourceCount: srv.resourceCount } : {}),
            ...(srv.promptCount !== undefined ? { promptCount: srv.promptCount } : {}),
            ...(srv.lastTestedAt ? { lastTestedAt: srv.lastTestedAt } : {}),
            ...(srv.lastTestStatus ? { lastTestStatus: srv.lastTestStatus } : {}),
            ...(srv.lastTestError ? { lastTestError: srv.lastTestError } : {})
          });
          continue;
        }
        seenIds.add(srv.id);
        replaced.push(srv);
      }
      for (const live of activeCloudConnections) {
        if (!seenIds.has(live.id)) {
          replaced.push(live);
        }
      }
      nextMcpServers = replaced;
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

  redactSettingsForClient(settings: HarnessSettings): HarnessSettings {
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

  /** 读取工作区里的项目 MCP 配置；文件损坏时返回问题而不是让整个设置加载失败。 */
  async loadWorkspaceMcp(
    workspaceRoot = this.driver.fs.getRootPath()
  ): Promise<WorkspaceMcpLoadResult> {
    try {
      if (this.driver.env.loadWorkspaceMcpConfig) {
        return await this.driver.env.loadWorkspaceMcpConfig(workspaceRoot);
      }
      const fsDriver = resolveFsForRoot(this.driver, workspaceRoot);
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

  /** 读取这个工作区对项目 MCP 的本地启停和参数覆盖。 */
  async getProjectMcpOverrides(
    workspaceRoot = this.driver.fs.getRootPath()
  ): Promise<Record<string, ProjectMcpLocalOverride>> {
    const key = normalizeWorkspaceOverrideKey(workspaceRoot);
    const entry = await this.driver.persistence.kvStore
      .get(["system", "project_mcp_overrides"], key)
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

  /** 保存项目 MCP 覆盖；覆盖被清空时直接删掉这条记录。 */
  async saveProjectMcpOverrides(
    workspaceRoot: string,
    overrides: Record<string, ProjectMcpLocalOverride>
  ): Promise<void> {
    const key = normalizeWorkspaceOverrideKey(workspaceRoot);
    if (Object.keys(overrides).length === 0) {
      await this.driver.persistence.kvStore.delete(["system", "project_mcp_overrides"], key);
      return;
    }
    await this.driver.persistence.kvStore.put(["system", "project_mcp_overrides"], key, {
      overrides
    });
  }

  /** 把项目 MCP 和用户连接器合并；云端沙箱不读取工作区自定义连接。 */
  async mergeWorkspaceMcpIntoSettings(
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

  /** 返回引擎内部使用的完整设置，包含尚未对客户端脱敏的字段。 */
  async getRawSettings(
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

  /** 新会话默认是否允许其他窗口远程接手，没配过时使用产品默认值。 */
  async resolveDefaultAllowRemoteControl(): Promise<boolean> {
    const saved = await this.driver.persistence.settings.get();
    const settings = saved
      ? normalizeHarnessSettings(saved, this.defaultSettings)
      : this.defaultSettings;
    return settings.worktreePreferences?.defaultAllowRemoteControl ?? DEFAULT_ALLOW_REMOTE_CONTROL;
  }

  /** 返回给客户端的设置：密钥已脱敏，过期的详细追踪也会显示为关闭。 */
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

  /** 合并并校验设置补丁，组织托管项和云端沙箱限制不会被本地补丁绕过。 */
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
      this.runtimeState.activeAgents.clear();
    }
    if (sanitizedPatch.mcpServers !== undefined || sanitizedPatch.plugins !== undefined) {
      const invalidatedIds: string[] = [];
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
          invalidatedIds.push(prevSrv.id);
        }
      }
      for (const srv of merged.mcpServers) {
        if (!srv.enabled) {
          invalidatedIds.push(srv.id);
        }
      }
      if (invalidatedIds.length > 0) {
        this.onInvalidateMcpCache?.(invalidatedIds);
      }
    }
    const persisted = await this.driver.persistence.settings.save(merged);
    if (!isCloudSandbox && (sanitizedPatch.mcpServers !== undefined || sanitizedPatch.plugins !== undefined)) {
      await this.saveProjectMcpOverrides(workspaceRoot, nextProjectOverrides);
    }
    if (persisted.autoArchivePolicy?.enabled) {
      await this.onApplyAutoArchive?.(persisted).catch(() => {});
    }
    const effective = await this.mergeWorkspaceMcpIntoSettings(
      this.buildManagedCatalogSettings(persisted),
      workspaceRoot
    );
    if (contextAffectingChanged) {
      await this.onRefreshContextSnapshots?.(effective);
    }
    return this.redactSettingsForClient(effective);
  }
}
