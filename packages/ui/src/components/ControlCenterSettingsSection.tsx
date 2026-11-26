import React, { useEffect, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Laptop,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Shield,
  Trash2
} from "lucide-react";
import type {
  LlmProviderId,
  ProviderConfig,
  ReasoningEffort
} from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  CustomModelEditorForm,
  ModelCapabilityBadges,
  ModelCatalogSyncBar
} from "./ModelMetadataPanel.js";
import {
  ProviderKeySourceField,
  resolveProviderCredentialsPayload,
  type ProviderKeySource
} from "./ProviderKeySourceField.js";

const PROVIDER_TYPE_META: Record<
  LlmProviderId,
  { label: string; defaultName: string; baseUrlPlaceholder: string }
> = {
  openai: {
    label: "OpenAI / Compatible",
    defaultName: "My OpenAI",
    baseUrlPlaceholder: "https://api.openai.com/v1"
  },
  anthropic: {
    label: "Anthropic",
    defaultName: "My Anthropic",
    baseUrlPlaceholder: "https://api.anthropic.com"
  },
  "google-genai": {
    label: "Google Gemini",
    defaultName: "My Gemini",
    baseUrlPlaceholder: "https://generativelanguage.googleapis.com"
  },
  deepseek: {
    label: "DeepSeek",
    defaultName: "My DeepSeek",
    baseUrlPlaceholder: "https://api.deepseek.com"
  },
  mock: {
    label: "Mock (Offline Test)",
    defaultName: "My Mock",
    baseUrlPlaceholder: "Offline mock"
  }
};

/**
 * 中控认证模式下的模型与供应商管理分区：
 * 1) 组织管理员下发的托管模型（Web 与 Desktop 共有，只读展示，经中控网关调用）；
 * 2) 本地直连自定义供应商（仅 Desktop Local Daemon 模式可见，配置存本机 SQLite，直连上游不经过中控）。
 * @author ding.shichen
 */
export const ControlCenterProvidersSection: React.FC = () => {
  const {
    executionMode,
    settings,
    effectiveCatalog,
    myUsageDashboard,
    openSettings,
    modelCatalog,
    modelCatalogSyncStatus,
    modelCatalogSyncing,
    loadModelCatalog,
    syncModelCatalog,
    setActiveModel,
    upsertProvider,
    deleteProvider,
    toggleProviderEnabled,
    fetchAndSyncProviderModels,
    addCustomModel,
    toggleModelEnabled,
    updateModelConfig,
    deleteModel
  } = useHarnessStore();

  const safeModelCatalog = Array.isArray(modelCatalog) ? modelCatalog : [];

  useEffect(() => {
    if (safeModelCatalog.length === 0) {
      void loadModelCatalog();
    }
  }, [safeModelCatalog.length, loadModelCatalog]);

  const isLocalDaemon = executionMode === "local-daemon";

  const [formOpen, setFormOpen] = useState(false);
  const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
  const [providerType, setProviderType] = useState<LlmProviderId>("openai");
  const [providerName, setProviderName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [keySource, setKeySource] = useState<ProviderKeySource>("direct");
  const [apiKey, setApiKey] = useState("");
  const [apiKeyEnv, setApiKeyEnv] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [expandedProviders, setExpandedProviders] = useState<Record<string, boolean>>({});
  const [fetchingByProvider, setFetchingByProvider] = useState<Record<string, boolean>>({});
  const [feedbackByProvider, setFeedbackByProvider] = useState<
    Record<string, { ok: boolean; text: string }>
  >({});
  const [modelFilterByProvider, setModelFilterByProvider] = useState<Record<string, string>>({});
  const [onlyEnabledByProvider, setOnlyEnabledByProvider] = useState<Record<string, boolean>>({});
  const [editingModelId, setEditingModelId] = useState<string | null>(null);

  const orgModels = (effectiveCatalog?.models ?? []).filter((m) => m.scope === "org");
  const localProviders = (settings?.providers ?? []).filter((p) => !p.managed && p.scope !== "org");
  const localModels = (settings?.models ?? []).filter((m) => !m.managed && m.scope !== "org");

  const resetForm = () => {
    setFormOpen(false);
    setEditingProviderId(null);
    setProviderType("openai");
    setProviderName("");
    setBaseUrl("");
    setKeySource("direct");
    setApiKey("");
    setApiKeyEnv("");
    setShowApiKey(false);
    setFormError(null);
  };

  const openAddForm = () => {
    setEditingProviderId(null);
    setProviderType("openai");
    setProviderName("");
    setBaseUrl("");
    setKeySource("direct");
    setApiKey("");
    setApiKeyEnv("");
    setShowApiKey(false);
    setFormError(null);
    setFormOpen(true);
  };

  const openEditForm = (prov: ProviderConfig) => {
    setEditingProviderId(prov.id);
    setProviderType(prov.type);
    setProviderName(prov.name);
    setBaseUrl(prov.baseUrl ?? "");
    setKeySource(prov.apiKeyEnv ? "env" : "direct");
    setApiKey("");
    setApiKeyEnv(prov.apiKeyEnv ?? "");
    setShowApiKey(false);
    setFormError(null);
    setFormOpen(true);
  };

  const handleFetchModels = async (providerId: string) => {
    setFetchingByProvider((p) => ({ ...p, [providerId]: true }));
    setExpandedProviders((p) => ({ ...p, [providerId]: true }));
    setFeedbackByProvider((p) => {
      const next = { ...p };
      delete next[providerId];
      return next;
    });
    try {
      const count = await fetchAndSyncProviderModels(providerId);
      setFeedbackByProvider((p) => ({
        ...p,
        [providerId]: {
          ok: true,
          text:
            count > 0
              ? `Fetched ${count} models directly. Toggle models below to enable them in chat.`
              : "Provider returned 0 models. You can add a model ID manually below."
        }
      }));
    } catch (err) {
      setFeedbackByProvider((p) => ({
        ...p,
        [providerId]: { ok: false, text: err instanceof Error ? err.message : String(err) }
      }));
    } finally {
      setFetchingByProvider((p) => ({ ...p, [providerId]: false }));
    }
  };

  const handleSaveProvider = async (fetchAfter: boolean) => {
    setFormBusy(true);
    setFormError(null);
    try {
      const existing = editingProviderId
        ? localProviders.find((p) => p.id === editingProviderId)
        : undefined;
      const credentials = resolveProviderCredentialsPayload({
        providerType,
        keySource,
        apiKey,
        apiKeyEnv,
        existing
      });
      const id = existing?.id ?? `local_prov_${providerType}_${Date.now()}`;
      const nextProvider: ProviderConfig = {
        id,
        name: providerName.trim() || PROVIDER_TYPE_META[providerType].defaultName,
        type: providerType,
        baseUrl: baseUrl.trim() || undefined,
        apiKey: credentials.apiKey,
        apiKeyEnv: credentials.apiKeyEnv,
        enabled: existing?.enabled ?? true,
        scope: "local",
        managed: false
      };
      await upsertProvider(nextProvider);
      resetForm();
      setExpandedProviders((p) => ({ ...p, [id]: true }));
      if (fetchAfter) {
        await handleFetchModels(id);
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setFormBusy(false);
    }
  };

  return (
    <div className="space-y-5" data-testid="control-center-providers-section">
      {/* 1. Organization Managed Models (Read-Only, Routed via Control Center Gateway) */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold">
              <Shield className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
              <span>Organization Managed Models</span>
            </h3>
            <p className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
              Provided and metered by your organization. API keys remain encrypted on Control Center and all calls route via the Control Center gateway.
            </p>
          </div>
          {myUsageDashboard && (
            <button
              type="button"
              data-testid="providers-org-usage-pill"
              aria-label="View 30d org usage and quotas"
              title="Open Account & Usage dashboard"
              onClick={() => openSettings("usage")}
              className="font-code inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2.5 py-1 text-[10.5px] transition hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: "var(--bg-sidebar)",
                color: "var(--text-secondary)",
                border: "1px solid var(--border-subtle)"
              }}
            >
              <span>30d Org: {myUsageDashboard.totals.orgTokens.toLocaleString()} tok</span>
              <ChevronRight className="h-3 w-3" />
            </button>
          )}
        </div>

        {orgModels.length === 0 ? (
          <div
            className="rounded-xl px-3.5 py-3 text-[11px]"
            style={{
              backgroundColor: "var(--bg-sidebar)",
              border: "1px dashed var(--border-strong)",
              color: "var(--text-muted)"
            }}
          >
            {isLocalDaemon
              ? "No organization models assigned to you yet. Contact an organization admin, or add a local direct custom provider below."
              : "No organization models assigned to you yet. Contact your organization administrator to publish models."}
          </div>
        ) : (
          <div className="space-y-1.5">
            {orgModels.map((m) => {
              const isActive = settings?.activeModelId === m.id;
              return (
                <div
                  key={m.id}
                  data-testid={`org-model-item-${m.id}`}
                  className="flex items-center justify-between gap-2 rounded-xl px-3 py-2"
                  style={{
                    backgroundColor: "var(--bg-sidebar)",
                    border: "1px solid var(--border-subtle)"
                  }}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium">{m.label}</span>
                      <span
                        className="font-code rounded px-1.5 py-0.5 text-[10px]"
                        style={{ backgroundColor: "var(--bg-elevated)", color: "var(--text-secondary)" }}
                      >
                        {m.providerName} · Org Gateway
                      </span>
                    </div>
                    <div className="font-code truncate text-[10px]" style={{ color: "var(--text-muted)" }}>
                      {m.modelKey}
                      {m.supportsReasoning ? ` · ${m.reasoningEffort}` : ""}
                    </div>
                    <div className="mt-1">
                      <ModelCapabilityBadges
                        supportsVision={m.supportsVision}
                        contextWindowTokens={m.contextWindowTokens}
                        maxOutputTokens={m.maxOutputTokens}
                        supportsReasoning={m.supportsReasoning}
                        supportedReasoningEfforts={m.supportedReasoningEfforts}
                        catalogModelId={m.catalogModelId}
                      />
                    </div>
                  </div>
                  {isActive ? (
                    <span
                      className="flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium"
                      style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
                    >
                      <Check className="h-3 w-3" />
                      <span>Active</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void setActiveModel(m.id)}
                      className="shrink-0 rounded-lg px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)]"
                      style={{ backgroundColor: "var(--bg-elevated)", color: "var(--text-secondary)" }}
                    >
                      Use
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 2. Local Custom Providers (Desktop Local Daemon Only · Direct Upstream Calls) */}
      {isLocalDaemon && settings && (
        <section
          data-testid="local-custom-providers-section"
          className="space-y-3 pt-4"
          style={{ borderTop: "1px solid var(--border-subtle)" }}
        >
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="flex items-center gap-1.5 text-sm font-semibold">
                <Laptop className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
                <span>Local Custom Providers (Direct)</span>
              </h3>
              <p className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
                Stored locally on this device. Model discovery and LLM calls go directly from your Local Daemon to the provider endpoint without passing through Control Center.
              </p>
            </div>
            {!formOpen && (
              <button
                type="button"
                onClick={openAddForm}
                className="flex shrink-0 items-center gap-1 rounded-lg px-3 py-1.5 font-medium text-white"
                style={{ backgroundColor: "var(--accent)" }}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Add Custom Provider</span>
              </button>
            )}
          </div>

          {isLocalDaemon && (
            <ModelCatalogSyncBar
              catalogCount={safeModelCatalog.length}
              syncStatus={modelCatalogSyncStatus}
              syncing={modelCatalogSyncing}
              onSync={async () => {
                await syncModelCatalog();
              }}
            />
          )}

          {formOpen && (
            <div
              className="space-y-2.5 rounded-xl p-3.5"
              style={{ backgroundColor: "var(--bg-sidebar)", border: "1px solid var(--border-strong)" }}
            >
              <div className="flex items-center justify-between">
                <div className="font-semibold">
                  {editingProviderId ? "Edit Local Custom Provider" : "Add Local Custom Provider"}
                </div>
                <button
                  type="button"
                  onClick={resetForm}
                  className="rounded px-2 py-0.5 text-[11px] hover:bg-[var(--bg-hover)]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  Cancel
                </button>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                    Protocol Type
                  </label>
                  <select
                    aria-label="Custom Provider Protocol"
                    value={providerType}
                    onChange={(e) => setProviderType(e.target.value as LlmProviderId)}
                    className="w-full rounded-lg px-2.5 py-1.5 outline-none"
                    style={{ backgroundColor: "var(--bg-elevated)" }}
                  >
                    {(Object.keys(PROVIDER_TYPE_META) as LlmProviderId[]).map((key) => (
                      <option key={key} value={key}>
                        {PROVIDER_TYPE_META[key].label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                    Provider Name
                  </label>
                  <input
                    type="text"
                    aria-label="Custom Provider Name"
                    placeholder={PROVIDER_TYPE_META[providerType].defaultName}
                    value={providerName}
                    onChange={(e) => setProviderName(e.target.value)}
                    className="w-full rounded-lg px-2.5 py-1.5 outline-none"
                    style={{ backgroundColor: "var(--bg-elevated)" }}
                  />
                </div>
              </div>

              {providerType !== "mock" && (
                <>
                  <div>
                    <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                      Base URL (optional for official endpoint, e.g. http://127.0.0.1:11434/v1)
                    </label>
                    <input
                      type="text"
                      aria-label="Custom Provider Base URL"
                      placeholder={PROVIDER_TYPE_META[providerType].baseUrlPlaceholder}
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none"
                      style={{ backgroundColor: "var(--bg-elevated)" }}
                    />
                  </div>
                  <ProviderKeySourceField
                    providerType={providerType}
                    keySource={keySource}
                    onKeySourceChange={(next) => {
                      setKeySource(next);
                      setFormError(null);
                    }}
                    apiKey={apiKey}
                    onApiKeyChange={setApiKey}
                    showApiKey={showApiKey}
                    onToggleShowApiKey={() => setShowApiKey((v) => !v)}
                    apiKeyEnv={apiKeyEnv}
                    onApiKeyEnvChange={setApiKeyEnv}
                    isEditing={Boolean(editingProviderId)}
                    hasExistingDirectKey={Boolean(
                      editingProviderId &&
                        (() => {
                          const match = localProviders.find((p) => p.id === editingProviderId);
                          return match && !match.apiKeyEnv && match.apiKey;
                        })()
                    )}
                    apiKeyAriaLabel="Custom Provider API Key"
                    apiKeyEnvAriaLabel="Custom Provider API Key Env"
                    keySourceGroupAriaLabel="Custom Provider API Key Source"
                  />
                </>
              )}

              {formError && (
                <div className="rounded-lg bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-500">
                  {formError}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={formBusy}
                  onClick={() => void handleSaveProvider(false)}
                  className="rounded-lg px-3 py-1.5 font-medium hover:bg-[var(--bg-hover)]"
                  style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
                >
                  Save Provider
                </button>
                <button
                  type="button"
                  disabled={formBusy}
                  onClick={() => void handleSaveProvider(true)}
                  className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium text-white disabled:opacity-50"
                  style={{ backgroundColor: "var(--accent)" }}
                >
                  {formBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                  <span>Save & Fetch Models</span>
                </button>
              </div>
            </div>
          )}

          <div className="space-y-3">
            {localProviders.map((prov) => {
              const provModels = localModels.filter((m) => m.providerId === prov.id);
              const enabledCount = provModels.filter((m) => m.enabled !== false).length;
              const isExpanded = expandedProviders[prov.id] ?? true;
              const isFetching = Boolean(fetchingByProvider[prov.id]);
              const feedback = feedbackByProvider[prov.id];
              const query = (modelFilterByProvider[prov.id] ?? "").trim().toLowerCase();
              const onlyEnabled = Boolean(onlyEnabledByProvider[prov.id]);
              const filteredModels = provModels.filter((m) => {
                if (onlyEnabled && m.enabled === false) return false;
                if (!query) return true;
                return (
                  m.model.toLowerCase().includes(query) ||
                  m.label.toLowerCase().includes(query)
                );
              });

              return (
                <div
                  key={prov.id}
                  data-testid={`local-provider-${prov.id}`}
                  className="rounded-xl p-3"
                  style={{ backgroundColor: "var(--bg-sidebar)", border: "1px solid var(--border-subtle)" }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <button
                        type="button"
                        aria-label={`${isExpanded ? "Collapse" : "Expand"} custom provider ${prov.name}`}
                        onClick={() => setExpandedProviders((p) => ({ ...p, [prov.id]: !isExpanded }))}
                        className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
                      >
                        {isExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                      </button>
                      <input
                        type="checkbox"
                        aria-label={`Enable custom provider ${prov.name}`}
                        checked={prov.enabled !== false}
                        onChange={(e) => void toggleProviderEnabled(prov.id, e.target.checked)}
                      />
                      <span className="truncate font-semibold">{prov.name}</span>
                      <span
                        className="font-code rounded px-1.5 py-0.5 text-[10px]"
                        style={{ backgroundColor: "var(--bg-elevated)", color: "var(--text-secondary)" }}
                      >
                        {PROVIDER_TYPE_META[prov.type].label} · Direct
                      </span>
                      {prov.apiKeyEnv && (
                        <span
                          className="font-code rounded px-1.5 py-0.5 text-[10px]"
                          style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
                          title={`API key resolved from process.env.${prov.apiKeyEnv}`}
                        >
                          env:{prov.apiKeyEnv}
                        </span>
                      )}
                      <span
                        className="font-code text-[11px]"
                        style={{ color: enabledCount > 0 ? "var(--accent)" : "var(--text-muted)" }}
                      >
                        {enabledCount}/{provModels.length} enabled
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        aria-label={`Fetch models for ${prov.name}`}
                        disabled={isFetching}
                        onClick={() => void handleFetchModels(prov.id)}
                        className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium text-white disabled:opacity-50"
                        style={{ backgroundColor: "var(--accent)" }}
                      >
                        {isFetching ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                        <span>Fetch Models</span>
                      </button>
                      <button
                        type="button"
                        aria-label={`Edit custom provider ${prov.name}`}
                        onClick={() => openEditForm(prov)}
                        className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete custom provider ${prov.name}`}
                        onClick={() => {
                          if (editingProviderId === prov.id) resetForm();
                          void deleteProvider(prov.id);
                        }}
                        className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {prov.baseUrl && (
                    <div
                      className="font-code mt-1 truncate pl-6 text-[11px]"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {prov.baseUrl}
                    </div>
                  )}

                  {feedback && (
                    <div
                      className={`mt-2 rounded-lg px-2.5 py-1.5 text-[11px] ${
                        feedback.ok ? "" : "bg-red-500/10 text-red-500"
                      }`}
                      style={
                        feedback.ok
                          ? { backgroundColor: "var(--accent-soft)", color: "var(--text-primary)" }
                          : undefined
                      }
                    >
                      {feedback.text}
                    </div>
                  )}

                  {isExpanded && (
                    <div className="mt-3 space-y-2 pt-2" style={{ borderTop: "1px solid var(--border-subtle)" }}>
                      {provModels.length > 0 && (
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            type="text"
                            placeholder="Filter models..."
                            value={modelFilterByProvider[prov.id] ?? ""}
                            onChange={(e) =>
                              setModelFilterByProvider((p) => ({ ...p, [prov.id]: e.target.value }))
                            }
                            className="flex-1 rounded-lg px-2.5 py-1 text-[11px] outline-none"
                            style={{ backgroundColor: "var(--bg-elevated)" }}
                          />
                          <label
                            className="flex items-center gap-1 text-[11px]"
                            style={{ color: "var(--text-secondary)" }}
                          >
                            <input
                              type="checkbox"
                              checked={onlyEnabled}
                              onChange={(e) =>
                                setOnlyEnabledByProvider((p) => ({ ...p, [prov.id]: e.target.checked }))
                              }
                            />
                            <span>Enabled only</span>
                          </label>
                        </div>
                      )}

                      <CustomModelEditorForm
                        mode="create"
                        providerName={prov.name}
                        providerType={prov.type}
                        catalog={safeModelCatalog}
                        onSubmit={async (payload) => {
                          await addCustomModel(prov.id, payload);
                        }}
                      />

                      {filteredModels.length === 0 ? (
                        <div className="py-2 text-[11px]" style={{ color: "var(--text-muted)" }}>
                          {provModels.length === 0
                            ? 'No models yet. Click "Fetch Models" or enter a model ID manually.'
                            : "No models match your current filter."}
                        </div>
                      ) : (
                        <div className="slim-scroll max-h-64 space-y-1.5 overflow-y-auto pr-1">
                          {filteredModels.map((m) => {
                            const isEnabled = m.enabled !== false;
                            const isActive = settings.activeModelId === m.id;
                            const isEditingModel = editingModelId === m.id;
                            const effortOptions: ReasoningEffort[] =
                              m.supportedReasoningEfforts && m.supportedReasoningEfforts.length > 0
                                ? m.supportedReasoningEfforts
                                : ["low", "medium", "high", "xhigh"];
                            return (
                              <div
                                key={m.id}
                                className="space-y-1.5 rounded-lg px-2.5 py-1.5"
                                style={{ backgroundColor: "var(--bg-elevated)" }}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                                    <input
                                      type="checkbox"
                                      aria-label={`Enable custom model ${m.model}`}
                                      checked={isEnabled}
                                      onChange={(e) => void toggleModelEnabled(m.id, e.target.checked)}
                                    />
                                    <div className="min-w-0 space-y-0.5">
                                      <div className="truncate font-medium">{m.label}</div>
                                      {m.label !== m.model && (
                                        <div
                                          className="font-code truncate text-[10px]"
                                          style={{ color: "var(--text-muted)" }}
                                        >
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
                                          <select
                                            aria-label={`Reasoning effort for ${m.model}`}
                                            value={
                                              effortOptions.includes(m.reasoningEffort)
                                                ? m.reasoningEffort
                                                : effortOptions[effortOptions.length - 1]
                                            }
                                            onChange={(e) =>
                                              void updateModelConfig(m.id, {
                                                reasoningEffort: e.target.value as ReasoningEffort
                                              })
                                            }
                                            className="rounded px-1.5 py-0.5 text-[11px] outline-none"
                                            style={{ backgroundColor: "var(--bg-sidebar)" }}
                                          >
                                            {effortOptions.map((eff) => (
                                              <option key={eff} value={eff}>
                                                {eff}
                                              </option>
                                            ))}
                                          </select>
                                        )}
                                        {isActive ? (
                                          <span
                                            className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                                            style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
                                          >
                                            Active
                                          </span>
                                        ) : (
                                          <button
                                            type="button"
                                            onClick={() => void setActiveModel(m.id)}
                                            className="rounded px-1.5 py-0.5 text-[10px] hover:bg-[var(--bg-hover)]"
                                          >
                                            Use
                                          </button>
                                        )}
                                      </>
                                    )}
                                    <button
                                      type="button"
                                      aria-label={`Edit custom model ${m.model}`}
                                      onClick={() => setEditingModelId(isEditingModel ? null : m.id)}
                                      className="rounded p-1 hover:bg-[var(--bg-hover)]"
                                    >
                                      <Pencil className="h-3 w-3" />
                                    </button>
                                    <button
                                      type="button"
                                      aria-label={`Delete custom model ${m.model}`}
                                      onClick={() => void deleteModel(m.id)}
                                      className="rounded p-1 hover:bg-[var(--bg-hover)]"
                                    >
                                      <Trash2 className="h-3 w-3" />
                                    </button>
                                  </div>
                                </div>

                                {isEditingModel && (
                                  <CustomModelEditorForm
                                    mode="edit"
                                    providerName={prov.name}
                                    providerType={prov.type}
                                    catalog={safeModelCatalog}
                                    initialModel={m}
                                    onSubmit={async (payload) => {
                                      await updateModelConfig(m.id, {
                                        label: payload.label,
                                        catalogModelId: payload.catalogModelId,
                                        supportsVision: payload.supportsVision,
                                        contextWindowTokens: payload.contextWindowTokens,
                                        maxOutputTokens: payload.maxOutputTokens,
                                        supportsReasoning: payload.supportsReasoning,
                                        supportedReasoningEfforts: payload.supportedReasoningEfforts,
                                        reasoningEffort: payload.reasoningEffort
                                      });
                                      setEditingModelId(null);
                                    }}
                                    onCancel={() => setEditingModelId(null)}
                                  />
                                )}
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
        </section>
      )}
    </div>
  );
};
