import {
  getEnabledModels,
  pickDefaultReasoningEffort,
  resolveModelInputModalities,
  resolveModelOutputModalities,
  type HarnessSettingsPatch,
  type ModelCatalogEntry,
  type ModelCatalogSyncStatus,
  type ModelCatalogVendorSummary,
  type ModelConfig,
  type ProviderConfig
} from "@tracking-harness/protocol";
import type {
  HarnessStoreSlice
} from "../types.js";
import {
  isEnvironmentGitRepo
} from "../selectors.js";
import {
  pickNextActiveModelId,
  refreshBaselineContext
} from "../helpers/auth-and-takeover-helpers.js";
import {
  buildScopedAssetsPatch,
  buildSessionPoolUpdatePatch,
  isUnifiedDesktopMode,
  resolveActiveConfigMode,
  resolveClientForMode
} from "../helpers/unified-desktop.js";

type ProvidersAndModelsSliceKeys =
  | "effectiveCatalog"
  | "settings"
  | "localSettings"
  | "cloudSettings"
  | "modelCatalog"
  | "modelCatalogVendors"
  | "modelCatalogSyncStatus"
  | "modelCatalogLoading"
  | "modelCatalogSyncing"
  | "updateSettings"
  | "upsertProvider"
  | "deleteProvider"
  | "toggleProviderEnabled"
  | "fetchProviderModels"
  | "fetchAndSyncProviderModels"
  | "loadModelCatalog"
  | "syncModelCatalog"
  | "matchModelCatalog"
  | "addCustomModel"
  | "toggleModelEnabled"
  | "updateModelConfig"
  | "deleteModel"
  | "refreshWorkspaceTree";

export const createProvidersAndModelsSlice: HarnessStoreSlice<ProvidersAndModelsSliceKeys> = (set, get) => ({
  effectiveCatalog: null,

  settings: null,

  localSettings: null,

  cloudSettings: null,

  modelCatalog: [],

  modelCatalogVendors: [],

  modelCatalogSyncStatus: null,

  modelCatalogLoading: false,

  modelCatalogSyncing: false,

  updateSettings: async (patch: HarnessSettingsPatch) => {
    const state = get();
    const unified = isUnifiedDesktopMode(state);
    // 本地专属配置项（自定义供应商/模型、Worktree 偏好）在桌面统一模式下始终写入本机守护进程
    const isLocalOnlyPatch =
      patch.providers !== undefined ||
      patch.models !== undefined ||
      patch.worktreePreferences !== undefined;
    const targetMode =
      unified && isLocalOnlyPatch ? "local-daemon" : resolveActiveConfigMode(state);
    const targetClient = resolveClientForMode(state, targetMode);
    const saved = await targetClient.call("settings.update", patch);
    set((s) => ({
      ...buildScopedAssetsPatch(s, targetMode, { settings: saved }),
      ...(patch.worktreePreferences?.defaultUseWorktree !== undefined &&
      s.activeSessionId === null &&
      s.executionMode === "local-daemon"
        ? {
            pendingSessionUseWorktree: isEnvironmentGitRepo(s.environment)
              ? Boolean(saved.worktreePreferences?.defaultUseWorktree)
              : false
          }
        : {})
    }));
    if (patch.plugins !== undefined || patch.disabledSkillIds !== undefined) {
      try {
        const refreshedSkills = await targetClient.call("skills.list");
        if (Array.isArray(refreshedSkills)) {
          set((s) => buildScopedAssetsPatch(s, targetMode, { skills: refreshedSkills }));
        }
      } catch {
        // 忽略未实现 skills.list 的简化测试 mock
      }
    }
    if (patch.autoArchivePolicy !== undefined) {
      try {
        const refreshedSessions = await targetClient.call("session.list");
        if (Array.isArray(refreshedSessions)) {
          const origin = targetMode === "cloud" ? "cloud" : "local";
          set((s) =>
            buildSessionPoolUpdatePatch(s, origin, () =>
              refreshedSessions.filter((item) => !item.isEphemeral)
            )
          );
        }
      } catch {
        // 忽略未实现 session.list 的简化测试 mock
      }
    }
    if (!unified || get().executionMode === targetMode) {
      await refreshBaselineContext(get, set);
    }
  },

  upsertProvider: async (provider: ProviderConfig) => {
    const state = get();
    const { authStatus, executionMode } = state;
    const unified = isUnifiedDesktopMode(state);
    if (!unified && authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    const settings = unified ? (state.localSettings ?? state.settings) : state.settings;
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
    const state = get();
    const { authStatus, executionMode } = state;
    const unified = isUnifiedDesktopMode(state);
    if (!unified && authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    const settings = unified ? (state.localSettings ?? state.settings) : state.settings;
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
    const state = get();
    const { authStatus, executionMode } = state;
    const unified = isUnifiedDesktopMode(state);
    if (!unified && authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    const settings = unified ? (state.localSettings ?? state.settings) : state.settings;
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
    const state = get();
    const { authStatus, executionMode } = state;
    const unified = isUnifiedDesktopMode(state);
    if (!unified && authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    const localClient = resolveClientForMode(state, "local-daemon");
    const res = await localClient.call("provider.fetchModels", input);
    return res.models;
  },

  fetchAndSyncProviderModels: async (providerId: string) => {
    const state = get();
    const { authStatus, executionMode } = state;
    const unified = isUnifiedDesktopMode(state);
    if (!unified && authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    const localClient = resolveClientForMode(state, "local-daemon");
    const res = await localClient.call("provider.fetchModels", { providerId });
    const latestState = get();
    const latest = unified
      ? (latestState.localSettings ?? latestState.settings)
      : latestState.settings;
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
        const inputModalities =
          prev.inputModalities && prev.inputModalities.length > 0
            ? prev.inputModalities
            : resolveModelInputModalities({
                inputModalities: d.inputModalities,
                supportsVision: prev.supportsVision ?? d.supportsVision
              });
        const outputModalities =
          prev.outputModalities && prev.outputModalities.length > 0
            ? prev.outputModalities
            : resolveModelOutputModalities({
                outputModalities: d.outputModalities,
                supportsImageGeneration: prev.supportsImageGeneration ?? d.supportsImageGeneration,
                supportsVideoGeneration: prev.supportsVideoGeneration ?? d.supportsVideoGeneration
              });
        return {
          ...prev,
          provider: provider.type,
          scope: "local",
          managed: false,
          catalogModelId: prev.catalogModelId ?? d.catalogModelId ?? null,
          inputModalities,
          outputModalities,
          supportsVision: inputModalities.includes("image"),
          supportsImageGeneration: outputModalities.includes("image"),
          supportsVideoGeneration: outputModalities.includes("video"),
          supportsReasoning: prev.supportsReasoning ?? d.supportsReasoning,
          supportedReasoningEfforts:
            prev.supportedReasoningEfforts && prev.supportedReasoningEfforts.length > 0
              ? prev.supportedReasoningEfforts
              : d.supportedReasoningEfforts,
          reasoningEffortWireMap: prev.reasoningEffortWireMap ?? d.reasoningEffortWireMap,
          contextWindowTokens: prev.contextWindowTokens || d.contextWindowTokens || 128_000,
          maxOutputTokens: prev.maxOutputTokens || d.maxOutputTokens || 16_384
        };
      }
      const supportsReasoning = d.supportsReasoning;
      const supportedEfforts =
        supportsReasoning === true ? (d.supportedReasoningEfforts ?? []) : undefined;
      const inputModalities = resolveModelInputModalities(d);
      const outputModalities = resolveModelOutputModalities(d);
      return {
        id: `${providerId}::${d.model}`,
        providerId,
        providerName: provider.name,
        provider: provider.type,
        model: d.model,
        label: d.label || d.model,
        enabled: false,
        catalogModelId: d.catalogModelId ?? null,
        inputModalities,
        outputModalities,
        supportsVision: inputModalities.includes("image"),
        supportsImageGeneration: outputModalities.includes("image"),
        supportsVideoGeneration: outputModalities.includes("video"),
        supportsReasoning,
        supportedReasoningEfforts: supportedEfforts,
        ...(supportsReasoning === true && d.reasoningEffortWireMap
          ? { reasoningEffortWireMap: d.reasoningEffortWireMap }
          : {}),
        reasoningEffort: supportsReasoning
          ? (pickDefaultReasoningEffort(supportedEfforts ?? [], d.defaultReasoningEffort) ?? "xhigh")
          : "xhigh",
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

  loadModelCatalog: async (options) => {
    const state = get();
    const { client, controlCenterClient, authStatus, executionMode } = state;
    const preferLocal = Boolean(options?.preferLocal);
    const localClient = resolveClientForMode(state, "local-daemon");
    const PAGE_SIZE = 500;
    const MAX_PAGES = 20;

    const fetchAllPages = async (
      fetchPage: (offset: number) => Promise<{
        items?: ModelCatalogEntry[];
        total?: number;
        vendors?: ModelCatalogVendorSummary[];
        syncStatus?: ModelCatalogSyncStatus | null;
      }>
    ) => {
      const collected: ModelCatalogEntry[] = [];
      const seenIds = new Set<string>();
      let vendors: ModelCatalogVendorSummary[] = [];
      let syncStatus: ModelCatalogSyncStatus | null = null;
      let offset = 0;

      for (let page = 0; page < MAX_PAGES; page += 1) {
        const res = await fetchPage(offset);
        if (!res || !Array.isArray(res.items)) {
          break;
        }
        if (page === 0) {
          vendors = Array.isArray(res.vendors) ? res.vendors : [];
          syncStatus = res.syncStatus ?? null;
        }
        let added = 0;
        for (const item of res.items) {
          if (!seenIds.has(item.id)) {
            seenIds.add(item.id);
            collected.push(item);
            added += 1;
          }
        }
        const total = typeof res.total === "number" ? res.total : collected.length;
        if (
          res.items.length === 0 ||
          added === 0 ||
          collected.length >= total ||
          res.items.length < PAGE_SIZE
        ) {
          break;
        }
        offset += res.items.length;
      }

      return { items: collected, vendors, syncStatus };
    };

    set({ modelCatalogLoading: true });
    try {
      let result: {
        items: ModelCatalogEntry[];
        vendors: ModelCatalogVendorSummary[];
        syncStatus: ModelCatalogSyncStatus | null;
      };
      if (preferLocal) {
        result = await fetchAllPages((offset) =>
          localClient.call("modelCatalog.list", { limit: PAGE_SIZE, offset })
        );
      } else if (
        authStatus === "authenticated" &&
        executionMode === "cloud" &&
        controlCenterClient.getAccessToken()
      ) {
        result = await fetchAllPages((offset) =>
          controlCenterClient.listModelCatalog({ limit: PAGE_SIZE, offset })
        );
      } else {
        try {
          result = await fetchAllPages((offset) =>
            client.call("modelCatalog.list", { limit: PAGE_SIZE, offset })
          );
        } catch (err) {
          if (authStatus === "authenticated" && controlCenterClient.getAccessToken()) {
            result = await fetchAllPages((offset) =>
              controlCenterClient.listModelCatalog({ limit: PAGE_SIZE, offset })
            );
          } else {
            throw err;
          }
        }
      }
      set({
        modelCatalog: result.items,
        modelCatalogVendors: result.vendors,
        modelCatalogSyncStatus: result.syncStatus
      });
    } catch {
      // 忽略离线或未提供 modelCatalog RPC 的测试环境异常
    } finally {
      set({ modelCatalogLoading: false });
    }
  },

  syncModelCatalog: async () => {
    const state = get();
    const { authStatus, executionMode } = state;
    const unified = isUnifiedDesktopMode(state);
    if (!unified && authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用同步本地模型目录。");
    }
    const localClient = resolveClientForMode(state, "local-daemon");
    set({ modelCatalogSyncing: true });
    try {
      const res = await localClient.call("modelCatalog.sync", { force: true });
      await get().loadModelCatalog({ preferLocal: true });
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
    const state = get();
    const { authStatus, executionMode } = state;
    const unified = isUnifiedDesktopMode(state);
    if (!unified && authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    const settings = unified ? (state.localSettings ?? state.settings) : state.settings;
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
    const reasoningEffortWireMap = supportsReasoning
      ? (input.reasoningEffortWireMap ?? match?.reasoningEffortWireMap)
      : undefined;

    const nextInputModalities =
      input.inputModalities !== undefined || input.supportsVision !== undefined
        ? resolveModelInputModalities({
            inputModalities: input.inputModalities,
            supportsVision: input.supportsVision
          })
        : match
          ? resolveModelInputModalities(match)
          : (["text"] as ModelConfig["inputModalities"]);
    const nextOutputModalities =
      input.outputModalities !== undefined ||
      input.supportsImageGeneration !== undefined ||
      input.supportsVideoGeneration !== undefined
        ? resolveModelOutputModalities({
            outputModalities: input.outputModalities,
            supportsImageGeneration: input.supportsImageGeneration,
            supportsVideoGeneration: input.supportsVideoGeneration
          })
        : match
          ? resolveModelOutputModalities(match)
          : (["text"] as ModelConfig["outputModalities"]);

    const nextLocalModels: ModelConfig[] = match
      ? existingLocalModels.map((m) =>
          m.id === match.id
            ? {
                ...m,
                enabled,
                label: input.label?.trim() || m.label,
                catalogModelId:
                  input.catalogModelId !== undefined ? input.catalogModelId : m.catalogModelId,
                inputModalities: nextInputModalities,
                outputModalities: nextOutputModalities,
                supportsVision: nextInputModalities?.includes("image") ?? false,
                supportsImageGeneration: nextOutputModalities?.includes("image") ?? false,
                supportsVideoGeneration: nextOutputModalities?.includes("video") ?? false,
                supportsReasoning,
                supportedReasoningEfforts: supportedEfforts,
                ...(reasoningEffortWireMap ? { reasoningEffortWireMap } : { reasoningEffortWireMap: undefined }),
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
            inputModalities: nextInputModalities,
            outputModalities: nextOutputModalities,
            supportsVision: nextInputModalities?.includes("image") ?? false,
            supportsImageGeneration: nextOutputModalities?.includes("image") ?? false,
            supportsVideoGeneration: nextOutputModalities?.includes("video") ?? false,
            supportsReasoning,
            supportedReasoningEfforts: supportedEfforts,
            ...(reasoningEffortWireMap ? { reasoningEffortWireMap } : {}),
            reasoningEffort:
              input.reasoningEffort ??
              pickDefaultReasoningEffort(supportedEfforts) ??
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
    const state = get();
    const { authStatus, executionMode } = state;
    const unified = isUnifiedDesktopMode(state);
    if (!unified && authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    const settings = unified ? (state.localSettings ?? state.settings) : state.settings;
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
    const state = get();
    const { authStatus, executionMode } = state;
    const unified = isUnifiedDesktopMode(state);
    if (!unified && authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    const settings = unified ? (state.localSettings ?? state.settings) : state.settings;
    if (!settings) return;
    const target = (settings.models ?? []).find((m) => m.id === modelId);
    if (!target || target.managed) return;
    const nextLocalModels = (settings.models ?? [])
      .filter((m) => !m.managed)
      .map((m) => (m.id === modelId ? { ...m, ...patch } : m));
    await get().updateSettings({ models: nextLocalModels });
  },

  deleteModel: async (modelId: string) => {
    const state = get();
    const { authStatus, executionMode } = state;
    const unified = isUnifiedDesktopMode(state);
    if (!unified && authStatus === "authenticated" && executionMode === "cloud") {
      throw new Error("Web 云端沙箱模式下已禁用自定义供应商。");
    }
    const settings = unified ? (state.localSettings ?? state.settings) : state.settings;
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

  refreshWorkspaceTree: async (options?: { wake?: boolean }) => {
    const { client, activeSessionId, executionMode, activeSessionSpaceStatus } = get();
    if (!client || typeof client.call !== "function") return;
    if (
      !options?.wake &&
      executionMode === "cloud" &&
      activeSessionId &&
      (activeSessionSpaceStatus === "stopped" ||
        activeSessionSpaceStatus === "error" ||
        activeSessionSpaceStatus === "purged")
    ) {
      set({ workspaceTree: [] });
      return;
    }
    try {
      const tree = await client.call(
        "workspace.tree",
        activeSessionId
          ? { sessionId: activeSessionId, maxDepth: 3, ...(options?.wake ? { wake: true } : {}) }
          : { maxDepth: 3 }
      );
      if (Array.isArray(tree)) {
        set({ workspaceTree: tree });
      }
    } catch {
      // 忽略自动刷新期间的网络或离线异常，保留既有目录树避免视图闪断
    }
  }
});
