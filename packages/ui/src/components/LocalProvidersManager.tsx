import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  Laptop,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  X
} from "lucide-react";
import type {
  DiscoveredModel,
  LlmProviderId,
  ModelConfig,
  ProviderConfig,
  ReasoningEffort
} from "@tracking-harness/protocol";
import { Button, Select } from "../primitives/index.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { CustomModelEditorForm, ModelCapabilityBadges } from "./ModelMetadataPanel.js";
import { ModalBackdrop } from "./Modals.js";
import { ProviderCardHeader } from "./ProviderCardHeader.js";
import {
  ProviderKeySourceField,
  resolveProviderCredentialsPayload,
  type ProviderKeySource
} from "./ProviderKeySourceField.js";
import { formatReasoningEffortLabel } from "../utils/labels.js";

const PROVIDER_TYPE_META: Record<
  LlmProviderId,
  { label: string; defaultName: string; baseUrlPlaceholder: string }
> = {
  openai: {
    label: "OpenAI Completions 协议",
    defaultName: "OpenAI",
    baseUrlPlaceholder: "https://api.openai.com/v1"
  },
  "openai-responses": {
    label: "OpenAI Responses 协议",
    defaultName: "OpenAI Responses",
    baseUrlPlaceholder: "https://api.openai.com/v1"
  },
  anthropic: {
    label: "Anthropic",
    defaultName: "Anthropic",
    baseUrlPlaceholder: "https://api.anthropic.com"
  },
  "google-genai": {
    label: "Google Gemini",
    defaultName: "Google Gemini",
    baseUrlPlaceholder: "https://generativelanguage.googleapis.com"
  },
  deepseek: {
    label: "DeepSeek",
    defaultName: "DeepSeek",
    baseUrlPlaceholder: "https://api.deepseek.com"
  },
  mock: {
    label: "Mock（离线测试）",
    defaultName: "Mock 离线",
    baseUrlPlaceholder: "离线 Mock（无需 URL）"
  }
};

const CONTROL_CENTER_LOCAL_DEFAULT_NAMES: Record<LlmProviderId, string> = {
  openai: "我的 OpenAI",
  "openai-responses": "我的 OpenAI Responses",
  anthropic: "我的 Anthropic",
  "google-genai": "我的 Gemini",
  deepseek: "我的 DeepSeek",
  mock: "Mock 离线"
};

export interface LocalProvidersManagerProps {
  mode: "control-center-local" | "standalone";
  highlightedAnchor?: string | null;
  modalOpen?: boolean;
}

type ModelModalState =
  | { mode: "create"; provider: ProviderConfig }
  | { mode: "edit"; provider: ProviderConfig; model: ModelConfig }
  | null;

/**
 * 桌面端本地与独立模式共享的模型供应商及模型管理面板。
 * 采用中控台「获取模型 -> 点击选择添加 -> 已添加模型独立弹窗维护」流程。
 * @author ding.shichen
 */
export const LocalProvidersManager: React.FC<LocalProvidersManagerProps> = ({
  mode,
  highlightedAnchor = null,
  modalOpen = true
}) => {
  const {
    settings,
    modelCatalog,
    modelCatalogSyncing,
    loadModelCatalog,
    syncModelCatalog,
    setActiveModel,
    upsertProvider,
    deleteProvider,
    toggleProviderEnabled,
    fetchProviderModels,
    addCustomModel,
    toggleModelEnabled,
    updateModelConfig,
    deleteModel,
    showToast
  } = useHarnessStore();

  const isLocalCustom = mode === "control-center-local";
  const safeModelCatalog = Array.isArray(modelCatalog) ? modelCatalog : [];

  useEffect(() => {
    if (modalOpen && safeModelCatalog.length === 0) {
      void loadModelCatalog();
    }
  }, [modalOpen, safeModelCatalog.length, loadModelCatalog]);

  const providers = isLocalCustom
    ? (settings?.providers ?? []).filter((p) => !p.managed && p.scope !== "org")
    : (settings?.providers ?? []);
  const allModels = isLocalCustom
    ? (settings?.models ?? []).filter((m) => !m.managed && m.scope !== "org")
    : (settings?.models ?? []);

  const [formOpen, setFormOpen] = useState(false);
  const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
  const [providerType, setProviderType] = useState<LlmProviderId>("openai");
  const [providerName, setProviderName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [keySource, setKeySource] = useState<ProviderKeySource>("direct");
  const [apiKey, setApiKey] = useState("");
  const [apiKeyEnv, setApiKeyEnv] = useState("");
  const [clearExistingKey, setClearExistingKey] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const formRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const [expandedProviders, setExpandedProviders] = useState<Record<string, boolean>>({});
  const [fetchingByProvider, setFetchingByProvider] = useState<Record<string, boolean>>({});
  const [discoveredByProvider, setDiscoveredByProvider] = useState<
    Record<string, DiscoveredModel[]>
  >({});
  const [discoveredQueryByProvider, setDiscoveredQueryByProvider] = useState<
    Record<string, string>
  >({});
  const [addingModelKey, setAddingModelKey] = useState<string | null>(null);
  const [errorByProvider, setErrorByProvider] = useState<Record<string, string>>({});
  const [emptyFetchByProvider, setEmptyFetchByProvider] = useState<Record<string, boolean>>({});
  const [modelFilterByProvider, setModelFilterByProvider] = useState<Record<string, string>>({});
  const [modelModal, setModelModal] = useState<ModelModalState>(null);

  const resetForm = () => {
    setFormOpen(false);
    setEditingProviderId(null);
    setProviderType("openai");
    setProviderName("");
    setBaseUrl("");
    setKeySource("direct");
    setApiKey("");
    setApiKeyEnv("");
    setClearExistingKey(false);
    setShowApiKey(false);
    setFormError(null);
  };

  useEffect(() => {
    if (!modalOpen) {
      resetForm();
    }
  }, [modalOpen]);

  useEffect(() => {
    if (!formOpen || !modalOpen) return;
    const rafId = requestAnimationFrame(() => {
      formRef.current?.scrollIntoView?.({ block: "nearest" });
      nameInputRef.current?.focus?.({ preventScroll: true });
    });
    return () => cancelAnimationFrame(rafId);
  }, [formOpen, editingProviderId, modalOpen]);

  const canDismissForm = isLocalCustom || providers.length > 0;
  useEffect(() => {
    if (!formOpen || !canDismissForm || Boolean(modelModal)) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        resetForm();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [formOpen, canDismissForm, modelModal]);

  if (!settings) return null;

  const shouldShowCreateForm = (formOpen && !editingProviderId) || (!isLocalCustom && providers.length === 0);

  const openAddForm = () => {
    setEditingProviderId(null);
    setProviderType("openai");
    setProviderName("");
    setBaseUrl("");
    setKeySource("direct");
    setApiKey("");
    setApiKeyEnv("");
    setClearExistingKey(false);
    setShowApiKey(false);
    setFormError(null);
    setFormOpen(true);
  };

  const openEditForm = (prov: ProviderConfig) => {
    if (formOpen && editingProviderId === prov.id) {
      resetForm();
      return;
    }
    setEditingProviderId(prov.id);
    setProviderType(prov.type);
    setProviderName(prov.name);
    setBaseUrl(prov.baseUrl ?? "");
    setKeySource(prov.apiKeyEnv ? "env" : "direct");
    setApiKey("");
    setApiKeyEnv(prov.apiKeyEnv ?? "");
    setClearExistingKey(false);
    setShowApiKey(false);
    setFormError(null);
    setFormOpen(true);
  };

  const handleFetchModels = async (providerId: string) => {
    setFetchingByProvider((prev) => ({ ...prev, [providerId]: true }));
    setExpandedProviders((prev) => ({ ...prev, [providerId]: true }));
    setErrorByProvider((prev) => {
      const next = { ...prev };
      delete next[providerId];
      return next;
    });
    setEmptyFetchByProvider((prev) => ({ ...prev, [providerId]: false }));

    try {
      const models = await fetchProviderModels({ providerId });
      setDiscoveredByProvider((prev) => ({ ...prev, [providerId]: models }));
      setDiscoveredQueryByProvider((prev) => ({ ...prev, [providerId]: "" }));
      if (models.length === 0) {
        setEmptyFetchByProvider((prev) => ({ ...prev, [providerId]: true }));
      }
    } catch (err) {
      setErrorByProvider((prev) => ({
        ...prev,
        [providerId]: err instanceof Error ? err.message : String(err)
      }));
    } finally {
      setFetchingByProvider((prev) => ({ ...prev, [providerId]: false }));
    }
  };

  const handleSaveProvider = async (fetchAfter: boolean) => {
    setFormBusy(true);
    setFormError(null);
    try {
      const existing = editingProviderId
        ? providers.find((p) => p.id === editingProviderId)
        : undefined;
      const credentials = resolveProviderCredentialsPayload({
        providerType,
        keySource,
        apiKey,
        apiKeyEnv,
        existing,
        clearExistingKey
      });
      const id =
        existing?.id ??
        `${isLocalCustom ? "local_prov" : "prov"}_${providerType}_${Date.now()}`;
      const defaultName = isLocalCustom
        ? CONTROL_CENTER_LOCAL_DEFAULT_NAMES[providerType]
        : PROVIDER_TYPE_META[providerType].defaultName;
      const nextProvider: ProviderConfig = {
        id,
        name: providerName.trim() || existing?.name || defaultName,
        type: providerType,
        baseUrl: providerType === "mock" ? undefined : baseUrl.trim() || undefined,
        apiKey: credentials.apiKey,
        apiKeyEnv: credentials.apiKeyEnv,
        enabled: existing?.enabled ?? true,
        ...(isLocalCustom ? { scope: "local" as const, managed: false } : {})
      };
      await upsertProvider(nextProvider);
      resetForm();
      setErrorByProvider((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setEmptyFetchByProvider((prev) => ({ ...prev, [id]: false }));
      setExpandedProviders((prev) => ({ ...prev, [id]: true }));
      if (fetchAfter) {
        await handleFetchModels(id);
      } else {
        const subject = isLocalCustom ? "自定义供应商" : "供应商";
        showToast?.(existing ? `已更新${subject}「${nextProvider.name}」` : `已添加${subject}「${nextProvider.name}」`);
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setFormBusy(false);
    }
  };

  const handleSelectDiscoveredModel = async (providerId: string, dm: DiscoveredModel) => {
    const busyKey = `${providerId}::${dm.model}`;
    setAddingModelKey(busyKey);
    setErrorByProvider((prev) => {
      const next = { ...prev };
      delete next[providerId];
      return next;
    });
    try {
      const supportsReasoning = dm.supportsReasoning ?? false;
      const supportedEfforts = supportsReasoning ? (dm.supportedReasoningEfforts ?? []) : [];
      const reasoningEffort =
        dm.defaultReasoningEffort ??
        (supportedEfforts.length > 0 ? supportedEfforts[supportedEfforts.length - 1] : undefined);
      await addCustomModel(providerId, {
        model: dm.model,
        label: dm.label || dm.model,
        catalogModelId: dm.catalogModelId ?? null,
        supportsVision: dm.supportsVision,
        contextWindowTokens: dm.contextWindowTokens,
        maxOutputTokens: dm.maxOutputTokens,
        supportsReasoning,
        supportedReasoningEfforts: supportedEfforts,
        reasoningEffort,
        enabled: true
      });
    } catch (err) {
      setErrorByProvider((prev) => ({
        ...prev,
        [providerId]: err instanceof Error ? err.message : String(err)
      }));
    } finally {
      setAddingModelKey(null);
    }
  };

  const addButtonLabel = isLocalCustom ? "添加自定义供应商" : "添加供应商";
  const protocolAriaLabel = isLocalCustom ? "自定义供应商协议类型" : "供应商协议类型";
  const nameAriaLabel = isLocalCustom ? "自定义供应商名称" : "供应商名称";
  const baseUrlAriaLabel = isLocalCustom ? "自定义供应商 Base URL" : "供应商 Base URL";
  const apiKeyAriaLabel = isLocalCustom ? "自定义供应商 API Key" : "供应商 API Key";
  const apiKeyEnvAriaLabel = isLocalCustom ? "自定义供应商环境变量名" : "供应商环境变量名";
  const keySourceGroupAriaLabel = isLocalCustom
    ? "自定义供应商 API Key 来源"
    : "供应商 API Key 来源";

  const renderProviderForm = (embeddedInCard: boolean) => (
    <div
      ref={formRef}
      data-testid={`provider-form-${editingProviderId ?? "create"}`}
      className={
        embeddedInCard
          ? "mt-3 space-y-2.5 rounded-xl border border-strong bg-elevated/60 p-3"
          : "space-y-2.5 rounded-xl border border-strong bg-sidebar p-3.5"
      }
    >
      <div className="flex items-center justify-between">
        <div className="font-semibold">
          {isLocalCustom
            ? editingProviderId
              ? "编辑本地自定义供应商"
              : "添加本地自定义供应商"
            : editingProviderId
              ? "编辑供应商"
              : "添加模型供应商"}
        </div>
        {canDismissForm && (
          <button
            type="button"
            onClick={resetForm}
            className="rounded px-2 py-0.5 text-[11px] hover:bg-hover text-fg-secondary"
          >
            取消
          </button>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="mb-1 block text-[11px] text-fg-secondary">协议类型</label>
          <Select
            aria-label={protocolAriaLabel}
            surface="elevated"
            controlSize="sm"
            fullWidth
            value={providerType}
            onValueChange={(val) => setProviderType(val as LlmProviderId)}
            options={(Object.keys(PROVIDER_TYPE_META) as LlmProviderId[]).map((key) => ({
              value: key,
              label: PROVIDER_TYPE_META[key].label
            }))}
          />
        </div>
        <div>
          <label className="mb-1 block text-[11px] text-fg-secondary">供应商名称</label>
          <input
            ref={nameInputRef}
            type="text"
            aria-label={nameAriaLabel}
            placeholder={
              isLocalCustom
                ? CONTROL_CENTER_LOCAL_DEFAULT_NAMES[providerType]
                : PROVIDER_TYPE_META[providerType].defaultName
            }
            value={providerName}
            onChange={(e) => setProviderName(e.target.value)}
            className="w-full rounded-lg px-2.5 py-1.5 outline-none bg-elevated border border-subtle"
          />
        </div>
      </div>

      {providerType !== "mock" && (
        <>
          <div>
            <label className="mb-1 block text-[11px] text-fg-secondary">Base URL（可选）</label>
            <input
              type="text"
              aria-label={baseUrlAriaLabel}
              placeholder={PROVIDER_TYPE_META[providerType].baseUrlPlaceholder}
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none bg-elevated border border-subtle"
            />
          </div>
          <ProviderKeySourceField
            providerType={providerType}
            keySource={keySource}
            onKeySourceChange={(next) => {
              setKeySource(next);
              if (next === "env") setClearExistingKey(false);
              setFormError(null);
            }}
            apiKey={apiKey}
            onApiKeyChange={(val) => {
              setApiKey(val);
              if (clearExistingKey && val.trim()) {
                setClearExistingKey(false);
              }
            }}
            showApiKey={showApiKey}
            onToggleShowApiKey={() => setShowApiKey((v) => !v)}
            apiKeyEnv={apiKeyEnv}
            onApiKeyEnvChange={setApiKeyEnv}
            isEditing={Boolean(editingProviderId)}
            hasExistingDirectKey={Boolean(
              editingProviderId &&
                (() => {
                  const match = providers.find((p) => p.id === editingProviderId);
                  return match && !match.apiKeyEnv && match.apiKey;
                })()
            )}
            clearExistingKey={clearExistingKey}
            onToggleClearExistingKey={() => {
              setClearExistingKey((prev) => !prev);
              setApiKey("");
            }}
            apiKeyAriaLabel={apiKeyAriaLabel}
            apiKeyEnvAriaLabel={apiKeyEnvAriaLabel}
            keySourceGroupAriaLabel={keySourceGroupAriaLabel}
          />
        </>
      )}

      {formError && (
        <div className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger">
          {formError}
        </div>
      )}

      <div className="flex justify-end gap-2 pt-1">
        <button
          type="button"
          disabled={formBusy}
          onClick={() => void handleSaveProvider(false)}
          className="rounded-lg px-3 py-1.5 font-medium hover:bg-hover bg-elevated border border-subtle"
        >
          保存供应商
        </button>
        <button
          type="button"
          disabled={formBusy}
          onClick={() => void handleSaveProvider(true)}
          className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium text-on-solid disabled:opacity-50 bg-accent"
        >
          {formBusy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5" />
          )}
          <span>保存并获取模型</span>
        </button>
      </div>
    </div>
  );

  return (
    <section
      data-testid={isLocalCustom ? "local-custom-providers-section" : "standalone-providers-section"}
      data-setting-anchor={isLocalCustom ? "providers-local-custom" : undefined}
      className={`${isLocalCustom ? "space-y-3 pt-4 border-t border-subtle " : "space-y-3 "}${
        isLocalCustom && highlightedAnchor === "providers-local-custom"
          ? "rounded-xl p-2 -mx-2 ring-2 ring-accent/50 transition"
          : ""
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold">
          {isLocalCustom && <Laptop className="h-3.5 w-3.5 text-accent" />}
          <span>{isLocalCustom ? "本地自定义供应商（直连）" : "模型供应商"}</span>
        </h3>

        <div className="flex items-center gap-1.5">
          <Button
            variant="secondary"
            size="xs"
            aria-label="同步模型库"
            disabled={modelCatalogSyncing}
            onClick={() => void syncModelCatalog()}
            className="gap-1 px-2.5 py-1 font-normal"
          >
            <RefreshCw className={`h-3 w-3 ${modelCatalogSyncing ? "animate-spin" : ""}`} />
            <span>{modelCatalogSyncing ? "同步中..." : "同步模型库"}</span>
          </Button>
          {!shouldShowCreateForm && (
            <Button
              variant="primary"
              size="xs"
              onClick={openAddForm}
              className="gap-1 px-3 py-1"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{addButtonLabel}</span>
            </Button>
          )}
        </div>
      </div>

      {shouldShowCreateForm && renderProviderForm(false)}

      <div className="space-y-3">
        {providers.map((prov) => {
          const provModels = allModels.filter((m) => m.providerId === prov.id);
          const enabledCount = provModels.filter((m) => m.enabled !== false).length;
          const isExpanded = expandedProviders[prov.id] ?? true;
          const isFetching = Boolean(fetchingByProvider[prov.id]);
          const isEditingThisCard = formOpen && editingProviderId === prov.id;
          const providerError = errorByProvider[prov.id];
          const discovered = discoveredByProvider[prov.id] ?? [];
          const discoveredQuery = (discoveredQueryByProvider[prov.id] ?? "").trim().toLowerCase();
          const filteredDiscovered = discoveredQuery
            ? discovered.filter(
                (d) =>
                  d.model.toLowerCase().includes(discoveredQuery) ||
                  d.label.toLowerCase().includes(discoveredQuery)
              )
            : discovered;
          const query = (modelFilterByProvider[prov.id] ?? "").trim().toLowerCase();
          const filteredModels = query
            ? provModels.filter(
                (m) =>
                  m.model.toLowerCase().includes(query) || m.label.toLowerCase().includes(query)
              )
            : provModels;

          return (
            <div
              key={prov.id}
              data-testid={isLocalCustom ? `local-provider-${prov.id}` : `provider-card-${prov.id}`}
              className={`rounded-xl p-3 bg-sidebar border ${isEditingThisCard ? "border-accent" : "border-subtle"}`}
            >
              <ProviderCardHeader
                provider={prov}
                protocolLabel={
                  isLocalCustom
                    ? `${PROVIDER_TYPE_META[prov.type].label} · 直连`
                    : PROVIDER_TYPE_META[prov.type].label
                }
                enabledCount={enabledCount}
                totalCount={provModels.length}
                isExpanded={isExpanded}
                isFetching={isFetching}
                isEditing={isEditingThisCard}
                ariaSubject={isLocalCustom ? "custom provider" : "provider"}
                onToggleExpand={() =>
                  setExpandedProviders((prev) => ({ ...prev, [prov.id]: !isExpanded }))
                }
                onToggleEnabled={(enabled) => void toggleProviderEnabled(prov.id, enabled)}
                onFetchModels={() => void handleFetchModels(prov.id)}
                onEdit={() => openEditForm(prov)}
                onDelete={() => {
                  if (editingProviderId === prov.id) resetForm();
                  void deleteProvider(prov.id);
                }}
              />

              {prov.baseUrl && (
                <div className="font-code mt-1.5 truncate pl-6 text-[11px] text-fg-muted">
                  {prov.baseUrl}
                </div>
              )}

              {isEditingThisCard && renderProviderForm(true)}

              {providerError && (
                <div className="mt-2 rounded-lg bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger">
                  {providerError}
                </div>
              )}

              {emptyFetchByProvider[prov.id] && discovered.length === 0 && !providerError && (
                <div className="mt-2 rounded-lg bg-elevated px-2.5 py-1.5 text-[11px] text-fg-secondary border border-subtle">
                  供应商返回 0 个模型。
                </div>
              )}

              {isExpanded && (
                <div className="mt-3 space-y-2.5 pt-2.5 border-t border-subtle">
                  {discovered.length > 0 && (
                    <div
                      data-testid={`discovered-models-tray-${prov.id}`}
                      className="rounded-xl bg-elevated p-2.5 text-xs border border-subtle"
                    >
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-fg-secondary">
                          从上游发现 {discovered.length} 个模型
                        </span>
                        <div className="flex items-center gap-1.5">
                          {discovered.length > 8 && (
                            <input
                              type="text"
                              aria-label={`筛选 ${prov.name} 发现的模型`}
                              placeholder="筛选发现的模型..."
                              value={discoveredQueryByProvider[prov.id] ?? ""}
                              onChange={(e) =>
                                setDiscoveredQueryByProvider((prev) => ({
                                  ...prev,
                                  [prov.id]: e.target.value
                                }))
                              }
                              className="w-36 rounded-lg px-2 py-0.5 text-[11px] outline-none bg-sidebar border border-subtle"
                            />
                          )}
                          <button
                            type="button"
                            aria-label={`收起 ${prov.name} 发现列表`}
                            onClick={() =>
                              setDiscoveredByProvider((prev) => {
                                const next = { ...prev };
                                delete next[prov.id];
                                return next;
                              })
                            }
                            className="rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                      <div className="slim-scroll flex max-h-48 flex-wrap gap-1.5 overflow-y-auto pr-0.5">
                        {filteredDiscovered.map((dm) => {
                          const exists = provModels.some((m) => m.model === dm.model);
                          const isBusyChip = addingModelKey === `${prov.id}::${dm.model}`;
                          return (
                            <button
                              key={dm.model}
                              type="button"
                              data-testid={`discovered-model-chip-${prov.id}-${dm.model}`}
                              disabled={exists || isBusyChip}
                              onClick={() => void handleSelectDiscoveredModel(prov.id, dm)}
                              className="flex items-center gap-1 rounded-lg border border-subtle bg-sidebar px-2 py-1 text-[11px] hover:bg-hover disabled:opacity-55"
                            >
                              {isBusyChip ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : exists ? (
                                <Check className="h-3 w-3 text-success" />
                              ) : (
                                <Plus className="h-3 w-3" />
                              )}
                              <span>{dm.label || dm.model}</span>
                              {dm.contextWindowTokens && (
                                <span className="font-code text-fg-muted">
                                  {Math.round(dm.contextWindowTokens / 1000)}K
                                </span>
                              )}
                              {dm.supportsVision && <span className="text-fg-muted">· 读图</span>}
                              {dm.supportsReasoning && <span className="text-fg-muted">· 推理</span>}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-fg-secondary">
                      已添加模型 ({provModels.length})
                    </span>
                    <div className="flex items-center gap-2">
                      {provModels.length > 6 && (
                        <input
                          type="text"
                          placeholder="筛选已添加模型..."
                          value={modelFilterByProvider[prov.id] ?? ""}
                          onChange={(e) =>
                            setModelFilterByProvider((prev) => ({
                              ...prev,
                              [prov.id]: e.target.value
                            }))
                          }
                          className="w-36 rounded-lg px-2 py-0.5 text-[11px] outline-none bg-elevated border border-subtle"
                        />
                      )}
                      <Button
                        variant="primary"
                        size="xs"
                        data-testid={`provider-add-model-btn-${prov.id}`}
                        onClick={() => setModelModal({ mode: "create", provider: prov })}
                        className="gap-1 px-2.5 py-1"
                      >
                        <Plus className="h-3 w-3" />
                        <span>新增模型</span>
                      </Button>
                    </div>
                  </div>

                  {provModels.length === 0 ? (
                    <div className="rounded-lg bg-elevated px-3 py-2.5 text-center text-[11px] text-fg-muted">
                      {discovered.length > 0
                        ? "已发现模型"
                        : "已添加模型"}
                    </div>
                  ) : filteredModels.length === 0 ? (
                    <div className="py-2 text-center text-[11px] text-fg-muted">
                      没有匹配的模型
                    </div>
                  ) : (
                    <div className="slim-scroll max-h-64 space-y-1.5 overflow-y-auto pr-1">
                      {filteredModels.map((m) => {
                        const isEnabled = m.enabled !== false;
                        const isActive = settings.activeModelId === m.id;
                        const effortOptions: ReasoningEffort[] =
                          m.supportedReasoningEfforts && m.supportedReasoningEfforts.length > 0
                            ? m.supportedReasoningEfforts
                            : ["low", "medium", "high", "xhigh", "max"];
                        return (
                          <div
                            key={m.id}
                            className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 bg-elevated"
                          >
                            <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                              <input
                                type="checkbox"
                                aria-label={
                                  isLocalCustom ? `启用自定义模型 ${m.model}` : `启用模型 ${m.model}`
                                }
                                checked={isEnabled}
                                onChange={(e) => void toggleModelEnabled(m.id, e.target.checked)}
                              />
                              <div className="min-w-0 space-y-0.5">
                                <div className="truncate font-medium">{m.label}</div>
                                {m.label !== m.model && (
                                  <div className="font-code truncate text-[10px] text-fg-muted">
                                    {m.model}
                                  </div>
                                )}
                                <ModelCapabilityBadges
                                  supportsVision={m.supportsVision}
                                  contextWindowTokens={m.contextWindowTokens}
                                  maxOutputTokens={m.maxOutputTokens}
                                  supportsReasoning={m.supportsReasoning}
                                  supportedReasoningEfforts={m.supportedReasoningEfforts}
                                  catalogModelId={m.catalogModelId}
                                />
                              </div>
                            </label>

                            <div className="flex shrink-0 items-center gap-1.5">
                              {isEnabled && (
                                <>
                                  {m.supportsReasoning && (
                                    <Select
                                      aria-label={`${m.model} 推理深度`}
                                      surface="sidebar"
                                      controlSize="xs"
                                      alignWidth="content"
                                      value={
                                        effortOptions.includes(m.reasoningEffort)
                                          ? m.reasoningEffort
                                          : effortOptions[effortOptions.length - 1]
                                      }
                                      onValueChange={(val) =>
                                        void updateModelConfig(m.id, {
                                          reasoningEffort: val as ReasoningEffort
                                        })
                                      }
                                      className="py-0.5"
                                      options={effortOptions.map((eff) => ({
                                        value: eff,
                                        label: formatReasoningEffortLabel(eff)
                                      }))}
                                    />
                                  )}
                                  {isActive ? (
                                    <span className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium bg-accent-soft text-accent">
                                      <Check className="h-2.5 w-2.5" />
                                      <span>使用中</span>
                                    </span>
                                  ) : (
                                    <Button
                                      variant="ghost"
                                      size="xs"
                                      onClick={() => void setActiveModel(m.id)}
                                      className="px-1.5 py-0.5 text-[10px] font-normal"
                                    >
                                      使用
                                    </Button>
                                  )}
                                </>
                              )}

                              <button
                                type="button"
                                aria-label={
                                  isLocalCustom ? `编辑自定义模型 ${m.model}` : `编辑模型 ${m.model}`
                                }
                                onClick={() =>
                                  setModelModal({ mode: "edit", provider: prov, model: m })
                                }
                                className="rounded p-1 hover:bg-hover text-fg-muted"
                              >
                                <Pencil className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                aria-label={
                                  isLocalCustom ? `删除自定义模型 ${m.model}` : `删除模型 ${m.model}`
                                }
                                onClick={() => void deleteModel(m.id)}
                                className="rounded p-1 hover:bg-hover text-fg-muted"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {modelModal && (
        <ModalBackdrop
          title={
            modelModal.mode === "create"
              ? `为 ${modelModal.provider.name} 新增模型`
              : `编辑模型 · ${modelModal.model.label}`
          }
          onClose={() => setModelModal(null)}
          maxWidthClass="max-w-xl"
        >
          {modelModal.mode === "create" ? (
            <CustomModelEditorForm
              mode="create"
              providerName={modelModal.provider.name}
              providerType={modelModal.provider.type}
              catalog={safeModelCatalog}
              onSubmit={async (payload) => {
                await addCustomModel(modelModal.provider.id, payload);
                setModelModal(null);
              }}
              onCancel={() => setModelModal(null)}
            />
          ) : (
            <CustomModelEditorForm
              mode="edit"
              providerName={modelModal.provider.name}
              providerType={modelModal.provider.type}
              catalog={safeModelCatalog}
              initialModel={modelModal.model}
              onSubmit={async (payload) => {
                await updateModelConfig(modelModal.model.id, {
                  label: payload.label,
                  catalogModelId: payload.catalogModelId,
                  supportsVision: payload.supportsVision,
                  contextWindowTokens: payload.contextWindowTokens,
                  maxOutputTokens: payload.maxOutputTokens,
                  supportsReasoning: payload.supportsReasoning,
                  supportedReasoningEfforts: payload.supportedReasoningEfforts,
                  reasoningEffort: payload.reasoningEffort
                });
                setModelModal(null);
              }}
              onCancel={() => setModelModal(null)}
            />
          )}
        </ModalBackdrop>
      )}
    </section>
  );
};
