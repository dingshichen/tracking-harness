import {
  CLOUD_CUSTOM_MCP_DISABLED_REASON,
  hasDisallowedCloudMcpServers,
  isCloudOneClickMcpServer,
  normalizeHarnessSettings,
  restoreMaskedMcpSecrets,
  type ContextAssetItem,
  type HarnessSettings,
  type IHarnessDriver,
  type ManagedRuntimeContext,
  type McpPromptResult,
  type McpResourceContentBlock,
  type McpServerCapabilitiesSnapshot,
  type McpServerConfig,
  type McpTestResult,
  type ProjectMcpLocalOverride,
  type SessionSummary
} from "@tracking-harness/protocol";
import { HarnessMcpManager, type LoadedMcpToolset } from "../mcp/mcp-manager.js";
import { nowIso } from "../utils/id.js";
import type { GatewayTokenResolver } from "../utils/gateway-token.js";
import { createResilientGatewayFetch } from "../utils/resilient-gateway-fetch.js";
import type { SessionRuntimeState } from "./session-runtime-state.js";
import type { SettingsAndPolicyService } from "./settings-and-policy-service.js";

/**
 * 封装 MCP 连接器客户端管理、能力与上下文资产缓存、OAuth 网关头解析、失效上报及运行时工具状态同步。
 *
 * @author ding.shichen
 */
export class McpConnectorService {
  private readonly driver: IHarnessDriver;
  private readonly runtimeState: SessionRuntimeState;
  private readonly settingsService: SettingsAndPolicyService;
  private readonly mcpManager = new HarnessMcpManager();
  private readonly mcpAssetsCache = new Map<string, ContextAssetItem[]>();
  private readonly mcpCapabilitiesCache = new Map<string, McpServerCapabilitiesSnapshot>();
  private readonly webToolsFetchImpl?: typeof fetch;
  private readonly modelFactoryFetchImpl?: typeof fetch;

  constructor(deps: {
    driver: IHarnessDriver;
    runtimeState: SessionRuntimeState;
    settingsService: SettingsAndPolicyService;
    webToolsFetchImpl?: typeof fetch;
    modelFactoryFetchImpl?: typeof fetch;
  }) {
    this.driver = deps.driver;
    this.runtimeState = deps.runtimeState;
    this.settingsService = deps.settingsService;
    this.webToolsFetchImpl = deps.webToolsFetchImpl;
    this.modelFactoryFetchImpl = deps.modelFactoryFetchImpl;
  }

  invalidateCapabilitiesCache(serverIds: readonly string[]): void {
    for (const id of serverIds) {
      this.mcpCapabilitiesCache.delete(id);
    }
  }

  /**
   * 仅将明确的 401 / 令牌无效错误识别为授权失效，避免远端 MCP 返回 403（如缺少 Copilot MCP 端点权限）时误将用户有效 GitHub 连接标记为 expired。
   * @author ding.shichen
   */
  isAuthFailureError(errorText: string): boolean {
    return /\b401\b|unauthorized|invalid_token|bad credentials|token expired/i.test(
      errorText
    );
  }

  /** 把云端 MCP 的授权失效上报给中控，本地没有网关时什么也不做。 */
  async reportCloudConnectionExpired(
    mcpServerId: string,
    reason: string,
    overrideCtx?: ManagedRuntimeContext | null,
    resolveLlmToken?: GatewayTokenResolver
  ): Promise<void> {
    const ctx =
      overrideCtx !== undefined ? overrideCtx : this.settingsService.getManagedContext();
    const baseUrl = ctx?.managed ? ctx.mcpOAuthGatewayBaseUrl?.replace(/\/+$/, "") : undefined;
    const tokenResolver =
      resolveLlmToken ??
      (overrideCtx === undefined ? this.settingsService.getManagedTokenResolver() : undefined);
    const llmToken = tokenResolver
      ? (await tokenResolver({ forceRefresh: false }).catch(() => undefined))?.trim() ||
        (ctx?.managed ? ctx.llmToken?.trim() : undefined)
      : ctx?.managed
        ? ctx.llmToken?.trim()
        : undefined;
    if (!baseUrl || !llmToken) return;
    const fetchImpl = createResilientGatewayFetch(
      this.webToolsFetchImpl ?? this.modelFactoryFetchImpl ?? fetch,
      tokenResolver
        ? { resolveAuthToken: tokenResolver, authHeaderMode: "bearer" }
        : {}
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
   * 支持传入当前会话专属 ManagedRuntimeContext 与动态令牌解析器，确保共享沙箱内凭证彻底隔离且长回合自动续期。
   *
   * @author ding.shichen
   */
  async resolveMcpOAuthHeader(
    server: McpServerConfig,
    overrideCtx?: ManagedRuntimeContext | null,
    resolveLlmToken?: GatewayTokenResolver
  ): Promise<string | null> {
    if (server.transport === "stdio" || !server.oauth?.enabled) {
      return null;
    }
    if (
      server.headers &&
      Object.keys(server.headers).some((k) => k.toLowerCase() === "authorization")
    ) {
      return null;
    }
    const ctx =
      overrideCtx !== undefined ? overrideCtx : this.settingsService.getManagedContext();
    const baseUrl = ctx?.managed
      ? ctx.mcpOAuthGatewayBaseUrl?.replace(/\/+$/, "")
      : undefined;
    const tokenResolver =
      resolveLlmToken ??
      (overrideCtx === undefined ? this.settingsService.getManagedTokenResolver() : undefined);
    const llmToken = tokenResolver
      ? (await tokenResolver({ forceRefresh: false }).catch(() => undefined))?.trim() ||
        (ctx?.managed ? ctx.llmToken?.trim() : undefined)
      : ctx?.managed
        ? ctx.llmToken?.trim()
        : undefined;
    if (!baseUrl || !llmToken) {
      return null;
    }
    const fetchImpl = createResilientGatewayFetch(
      this.webToolsFetchImpl ?? this.modelFactoryFetchImpl ?? fetch,
      tokenResolver
        ? { resolveAuthToken: tokenResolver, authHeaderMode: "bearer" }
        : {}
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
    const data = (await res.json()) as {
      connected?: boolean;
      authorizationHeader?: string | null;
    };
    if (
      data.connected &&
      typeof data.authorizationHeader === "string" &&
      data.authorizationHeader.trim()
    ) {
      return data.authorizationHeader.trim();
    }
    return null;
  }

  resolveCachedMcpAssetsForSettings(
    settings: HarnessSettings,
    previousAssets?: readonly ContextAssetItem[]
  ): ContextAssetItem[] {
    const allowed = this.settingsService.getAllowedMcpServers(settings);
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

  loadEnabledTools(
    servers: McpServerConfig[],
    overrideCtx?: ManagedRuntimeContext | null,
    resolveLlmToken?: GatewayTokenResolver
  ): Promise<LoadedMcpToolset> {
    return this.mcpManager.loadEnabledTools(servers, {
      resolveOAuthHeader: (srv) => this.resolveMcpOAuthHeader(srv, overrideCtx, resolveLlmToken)
    });
  }

  /**
   * 同步会话加载 MCP 工具集后的缓存、用户/项目级测试状态以及 401/403 授权过期告警。
   *
   * @author ding.shichen
   */
  async syncLoadedSessionMcpToolset(input: {
    session: SessionSummary;
    allowedMcpServers: McpServerConfig[];
    mcpToolset: LoadedMcpToolset;
    runId?: string;
  }): Promise<void> {
    const { session, allowedMcpServers, mcpToolset, runId } = input;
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
        const normalized = normalizeHarnessSettings(
          savedRaw,
          this.settingsService.defaultSettings
        );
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
          const currentOverrides = await this.settingsService.getProjectMcpOverrides(
            session.workspaceRoot
          );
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
            await this.settingsService.saveProjectMcpOverrides(
              session.workspaceRoot,
              nextOverrides
            );
          }
        }
      }
    }
    const allMcpWarnings = [...mcpToolset.failures, ...mcpToolset.partialFailures];
    const cloudValidationOpts = this.settingsService.getCloudOneClickValidationOptions();
    const managedContext = this.settingsService.getManagedContext();
    const normalizedWarnings = await Promise.all(
      allMcpWarnings.map(async (f) => {
        const srv = allowedMcpServers.find((s) => s.id === f.serverId);
        if (
          managedContext?.managed &&
          srv &&
          isCloudOneClickMcpServer(srv, cloudValidationOpts) &&
          this.isAuthFailureError(f.error)
        ) {
          await this.reportCloudConnectionExpired(srv.id, f.error, managedContext).catch(() => {});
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
    if (runId && normalizedWarnings.length > 0) {
      await this.runtimeState.emitEvent(session.id, runId, {
        type: "mcp.warning",
        failures: normalizedWarnings
      });
    }
  }

  /**
   * 启停指定 MCP 连接器，联动校验云沙箱 MCP 安全策略并刷新上下文快照。
   *
   * @author ding.shichen
   */
  async toggleMcpServer(id: string, enabled: boolean): Promise<McpServerConfig> {
    const raw = await this.settingsService.getRawSettings();
    const cloudValidationOpts = this.settingsService.getCloudOneClickValidationOptions();
    const isCloudSandbox = this.settingsService.isCloudManagedSandbox();
    if (isCloudSandbox && hasDisallowedCloudMcpServers(raw.mcpServers, cloudValidationOpts)) {
      throw new Error(CLOUD_CUSTOM_MCP_DISABLED_REASON);
    }
    const managedContext = this.settingsService.getManagedContext();
    const target = raw.mcpServers.find((s) => s.id === id);
    if (!target) {
      const cloudMatch = managedContext?.cloudConnections?.find(
        (s) => s.id === id && isCloudOneClickMcpServer(s, cloudValidationOpts)
      );
      if (cloudMatch) {
        const nextServers = [...raw.mcpServers, { ...cloudMatch, enabled }];
        const updated = await this.settingsService.updateSettings({ mcpServers: nextServers });
        return updated.mcpServers.find((s) => s.id === id)!;
      }
      if (isCloudSandbox) {
        throw new Error(CLOUD_CUSTOM_MCP_DISABLED_REASON);
      }
      throw new Error(`MCP server not found: ${id}`);
    }
    if (isCloudSandbox && !isCloudOneClickMcpServer(target, cloudValidationOpts)) {
      throw new Error(CLOUD_CUSTOM_MCP_DISABLED_REASON);
    }
    const nextServers = raw.mcpServers.map((s) => (s.id === id ? { ...s, enabled } : s));
    const updated = await this.settingsService.updateSettings({ mcpServers: nextServers });
    return updated.mcpServers.find((s) => s.id === id)!;
  }

  /**
   * 测试单个 MCP 连接器连通性并刷新其工具数量与上下文资产缓存。
   *
   * @author ding.shichen
   */
  async testMcpServer(input: {
    id?: string;
    server?: McpServerConfig;
  }): Promise<McpTestResult> {
    const raw = await this.settingsService.getRawSettings();
    const isCloudSandbox = this.settingsService.isCloudManagedSandbox();
    const cloudValidationOpts = this.settingsService.getCloudOneClickValidationOptions();
    const managedContext = this.settingsService.getManagedContext();
    const persistedExistingById = input.id
      ? raw.mcpServers.find((s) => s.id === input.id)
      : undefined;
    const existingById =
      persistedExistingById ??
      (input.id
        ? managedContext?.cloudConnections?.find(
            (s) => s.id === input.id && isCloudOneClickMcpServer(s, cloudValidationOpts)
          )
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

    const policyCheck = this.settingsService.checkMcpSandboxPolicy(target);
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

    const { result: rawResult, assets } = await this.mcpManager.testConnectionWithAssets(
      target,
      15_000,
      {
        resolveOAuthHeader: (srv) => this.resolveMcpOAuthHeader(srv)
      }
    );
    let result = rawResult;
    if (
      !result.ok &&
      managedContext?.managed &&
      isCloudOneClickMcpServer(target, cloudValidationOpts) &&
      this.isAuthFailureError(result.error ?? "")
    ) {
      await this.reportCloudConnectionExpired(
        target.id,
        result.error ?? "",
        managedContext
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
      const updated = await this.settingsService.updateSettings({ mcpServers: nextServers });
      const refreshedServer = updated.mcpServers.find(
        (s) => s.id === persistedExistingById.id
      );
      return {
        ...result,
        server: refreshedServer
      };
    }

    return result;
  }

  /** 按调用方给出的编号找到 MCP，并拦住云端沙箱里不允许的自定义连接。 */
  private resolveMcpServerForRpc(
    raw: HarnessSettings,
    serverId: string,
    requireEnabled = false
  ): { server: McpServerConfig; policyError?: string } {
    const isCloudSandbox = this.settingsService.isCloudManagedSandbox();
    const cloudValidationOpts = this.settingsService.getCloudOneClickValidationOptions();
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
    const policyCheck = this.settingsService.checkMcpSandboxPolicy(target);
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
   *
   * @author ding.shichen
   */
  async listMcpCapabilities(input?: {
    serverId?: string;
    refresh?: boolean;
  }): Promise<McpServerCapabilitiesSnapshot[]> {
    const raw = await this.settingsService.getRawSettings();
    if (
      this.settingsService.isCloudManagedSandbox() &&
      hasDisallowedCloudMcpServers(
        raw.mcpServers,
        this.settingsService.getCloudOneClickValidationOptions()
      )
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
        const policyCheck = this.settingsService.checkMcpSandboxPolicy(srv);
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
   *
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
    const raw = await this.settingsService.getRawSettings();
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
   *
   * @author ding.shichen
   */
  async getMcpPrompt(input: {
    serverId: string;
    name: string;
    arguments?: Record<string, string>;
  }): Promise<McpPromptResult> {
    const raw = await this.settingsService.getRawSettings();
    const { server, policyError } = this.resolveMcpServerForRpc(raw, input.serverId, true);
    if (policyError) {
      throw new Error(policyError);
    }
    return this.mcpManager.getServerPrompt(server, input.name, input.arguments, 15_000, {
      resolveOAuthHeader: (s) => this.resolveMcpOAuthHeader(s)
    });
  }
}
