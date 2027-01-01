import {
  getEnabledModels,
  reconcileSessionReasoningEffortForModel,
  resolveEffectiveModelConfig,
  resolveModelDisplayedReasoningEffort,
  type DiscoveredModel,
  type HarnessSettings,
  type IHarnessDriver,
  type LlmProviderId,
  type ManagedRuntimeContext,
  type ModelCatalogEntry,
  type ModelCatalogListQuery,
  type ModelCatalogMatchResult,
  type ModelCatalogResponse,
  type ModelCatalogSyncStatus,
  type ModelConfig,
  type ReasoningEffort,
  type SessionSummary
} from "@tracking-harness/protocol";
import { BUILTIN_MODEL_CATALOG } from "../models/builtin-model-catalog.js";
import {
  enrichDiscoveredModels,
  fetchExternalModelCatalog,
  matchCatalogModels,
  queryModelCatalog
} from "../models/model-catalog-sync.js";
import {
  buildOpenAIPromptCacheKey,
  fetchProviderModels,
  isAlwaysOnThinkingModel,
  resolveReportedReasoningEffort,
  type ModelFactoryOptions
} from "../models/provider-factory.js";
import type { GatewayTokenResolver } from "../utils/gateway-token.js";
import type { ResolvedModelExecutionTarget } from "./engine-types.js";
import type { SettingsAndPolicyService } from "./settings-and-policy-service.js";

/**
 * 负责供应商远端模型探测、本地模型目录同步检索及直连/中控透明网关执行路由。
 *
 * @author ding.shichen
 */
export class ModelAndCatalogService {
  private readonly driver: IHarnessDriver;
  private readonly modelFactoryOptions: ModelFactoryOptions;
  private readonly settingsService: SettingsAndPolicyService;

  constructor(deps: {
    driver: IHarnessDriver;
    modelFactoryOptions?: ModelFactoryOptions;
    settingsService: SettingsAndPolicyService;
  }) {
    this.driver = deps.driver;
    this.modelFactoryOptions = deps.modelFactoryOptions ?? {};
    this.settingsService = deps.settingsService;
  }

  getBaseFactoryOptions(): ModelFactoryOptions {
    return this.modelFactoryOptions;
  }

  /** 向供应商拉取可选模型，并用本地目录补上展示名称和能力信息。 */
  async fetchProviderModels(input: {
    providerId?: string;
    type?: LlmProviderId;
    baseUrl?: string;
    apiKey?: string;
    apiKeyEnv?: string;
  }): Promise<{ models: DiscoveredModel[] }> {
    const managedCtx = this.settingsService.getManagedContext();
    if (managedCtx?.managed && !this.settingsService.allowsLocalCustomProviders()) {
      throw new Error("Fetching custom provider models is disabled in cloud sandbox mode.");
    }

    const settings = await this.settingsService.getRawSettings();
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

  /** 优先读已同步的模型目录，缓存为空时退回内置目录。 */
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

  /** 按关键字和筛选条件返回本地模型目录。 */
  async listModelCatalog(query?: ModelCatalogListQuery): Promise<ModelCatalogResponse> {
    const { entries, syncStatus } = await this.loadLocalModelCatalog();
    return queryModelCatalog(entries, query, syncStatus);
  }

  /** 从外部模型源重新同步目录并更新本地缓存（全源失败时保留历史有效条目与上次成功同步时间）。 */
  async syncModelCatalog(): Promise<{ syncStatus: ModelCatalogSyncStatus; total: number }> {
    const existing = await this.loadLocalModelCatalog();
    const { entries, syncStatus } = await fetchExternalModelCatalog({
      fetchImpl: this.modelFactoryOptions.fetchImpl
    });
    if (syncStatus.status === "error") {
      const preservedStatus: ModelCatalogSyncStatus = {
        ...syncStatus,
        lastSyncedAt: existing.syncStatus.lastSyncedAt,
        totalModels: existing.entries.length
      };
      await this.driver.persistence.kvStore.put(["system", "model_catalog"], "cache", {
        entries: existing.entries,
        syncStatus: preservedStatus
      });
      return { syncStatus: preservedStatus, total: existing.entries.length };
    }
    await this.driver.persistence.kvStore.put(["system", "model_catalog"], "cache", {
      entries,
      syncStatus
    });
    return { syncStatus, total: entries.length };
  }

  /** 用模型编号或别名在目录里找最接近的候选项。 */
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

  createModelFactoryOptionsForTarget(
    target: ResolvedModelExecutionTarget,
    sessionId: string,
    callSource: "interactive" | "routine",
    isEphemeral = false,
    traceRunId?: string,
    resolveGatewayToken?: GatewayTokenResolver,
    reasoningEffort?: ReasoningEffort | null
  ): ModelFactoryOptions {
    const promptCacheKey = buildOpenAIPromptCacheKey(sessionId);
    if (!target.viaControlPlaneGateway) {
      return {
        ...this.modelFactoryOptions,
        ...(promptCacheKey ? { promptCacheKey } : {})
      };
    }
    const effectiveReasoningEffort =
      reasoningEffort === undefined
        ? resolveReportedReasoningEffort(target.config)
        : reasoningEffort;
    return {
      ...this.modelFactoryOptions,
      ...(promptCacheKey ? { promptCacheKey } : {}),
      gatewayRetry: true,
      resolveGatewayToken:
        resolveGatewayToken ??
        this.modelFactoryOptions.resolveGatewayToken ??
        this.settingsService.getManagedTokenResolver(),
      extraHeaders: {
        ...this.modelFactoryOptions.extraHeaders,
        "x-harness-session-id": sessionId,
        "x-harness-call-source": callSource,
        ...(traceRunId ? { "x-harness-run-id": traceRunId } : {}),
        ...(isEphemeral ? { "x-harness-session-ephemeral": "true" } : {}),
        ...(effectiveReasoningEffort
          ? { "x-harness-reasoning-effort": effectiveReasoningEffort }
          : {})
      }
    };
  }

  resolveModelConfigWithReasoningOverride(
    baseConfig: ModelConfig,
    overrideEffort?: ReasoningEffort | null
  ): ModelConfig {
    if (overrideEffort === undefined || overrideEffort === null) {
      return baseConfig;
    }
    if (!baseConfig.supportsReasoning) {
      return baseConfig;
    }
    if (overrideEffort === "off" && isAlwaysOnThinkingModel(baseConfig)) {
      return baseConfig;
    }
    const reconciled = reconcileSessionReasoningEffortForModel(baseConfig, overrideEffort);
    if (reconciled === null) {
      const resolved = resolveModelDisplayedReasoningEffort(baseConfig, overrideEffort);
      if (!resolved || resolved === baseConfig.reasoningEffort) {
        return baseConfig;
      }
      return {
        ...baseConfig,
        reasoningEffort: resolved
      };
    }
    return {
      ...baseConfig,
      reasoningEffort: reconciled
    };
  }

  resolveSessionModelConfig(baseConfig: ModelConfig, session: SessionSummary): ModelConfig {
    return this.resolveModelConfigWithReasoningOverride(baseConfig, session.reasoningEffort);
  }

  resolveModelConfig(
    settings: HarnessSettings,
    overrideId?: string,
    strictOverride = false
  ): ModelConfig {
    return this.resolveModelExecutionTarget(settings, overrideId, strictOverride).config;
  }

  resolveModelExecutionTarget(
    settings: HarnessSettings,
    overrideId?: string,
    strictOverride = false,
    overrideCtx?: ManagedRuntimeContext | null
  ): ResolvedModelExecutionTarget {
    const activeCtx =
      overrideCtx !== undefined ? overrideCtx : this.settingsService.getManagedContext();
    const enabled = getEnabledModels(settings);
    const systemModels = this.settingsService.getManagedSystemModels(activeCtx).filter((m) => m.enabled);
    const matchedSystemModel = overrideId
      ? systemModels.find((m) => m.id === overrideId)
      : undefined;

    if (enabled.length === 0 && !matchedSystemModel) {
      throw new Error("未配置已启用的模型，请先在设置中添加供应商并启用模型。");
    }
    if (
      strictOverride &&
      overrideId &&
      !enabled.some((m) => m.id === overrideId) &&
      !matchedSystemModel
    ) {
      throw new Error(`所选模型未启用或不可用：${overrideId}`);
    }
    const resolved =
      (overrideId && !enabled.some((m) => m.id === overrideId) ? matchedSystemModel : undefined) ??
      resolveEffectiveModelConfig(settings, overrideId || undefined);
    if (!resolved) {
      throw new Error("未配置已启用的模型，请先在设置中添加供应商并启用模型。");
    }

    if (resolved.provider === "mock") {
      return {
        config: resolved,
        viaControlPlaneGateway: false
      };
    }

    if (activeCtx?.managed) {
      if (this.settingsService.isManagedOrgModel(resolved.id, activeCtx)) {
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

      if (!this.settingsService.allowsLocalCustomProviders()) {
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
}
