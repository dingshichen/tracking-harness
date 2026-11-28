import React, { useEffect, useState } from "react";
import {
  Check,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Trash2
} from "lucide-react";
import type {
  LlmProviderId,
  ProviderConfig,
  ReasoningEffort
} from "@tracking-harness/protocol";
import { useHarnessStore } from "../../store/useHarnessStore.js";
import { CustomizeMemorySection, CustomizeSkillsSection } from "../CustomizeSections.js";
import {
  CustomModelEditorForm,
  ModelCapabilityBadges,
  ModelCatalogSyncBar
} from "../ModelMetadataPanel.js";
import { ProviderCardHeader } from "../ProviderCardHeader.js";
import {
  ProviderKeySourceField,
  resolveProviderCredentialsPayload,
  type ProviderKeySource
} from "../ProviderKeySourceField.js";
import { formatReasoningEffortLabel } from "../../utils/labels.js";

const PROVIDER_TYPE_META: Record<
  LlmProviderId,
  { label: string; defaultName: string; baseUrlPlaceholder: string }
> = {
  openai: {
    label: "OpenAI / 兼容协议",
    defaultName: "OpenAI",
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

/**
 * 右侧面板统一标题栏：展示分类名称与简明说明。
 *
 * @author ding.shichen
 */
export const SettingsPanelHeader: React.FC<{
  title: string;
  description: string;
}> = ({ title, description }) => (
  <div className="mb-4 border-b border-subtle pb-3">
    <h3 className="text-sm font-semibold text-fg">{title}</h3>
    <p className="mt-0.5 text-[11px] text-fg-secondary">{description}</p>
  </div>
);

/**
 * 非中控模式下的独立模型供应商与模型列表管理面板。
 *
 * @author ding.shichen
 */
export const StandaloneProvidersPanel: React.FC<{
  modalOpen: boolean;
}> = ({ modalOpen }) => {
  const {
    settings,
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

  const safeModelCatalog = Array.isArray(modelCatalog) ? modelCatalog : [];
  const providerCount = settings?.providers?.length ?? 0;

  useEffect(() => {
    if (modalOpen && providerCount > 0 && safeModelCatalog.length === 0) {
      void loadModelCatalog();
    }
  }, [modalOpen, providerCount, safeModelCatalog.length, loadModelCatalog]);

  if (!settings) {
    return (
      <div className="rounded-xl border border-dashed border-strong bg-sidebar/50 px-3.5 py-4 text-[11px] text-fg-muted">
        当前尚未连接到本地守护进程或网关，请先前往「网关与连接」建立连接后再配置模型供应商。
      </div>
    );
  }

  const providers = settings.providers ?? [];
  const allModels = settings.models ?? [];
  const shouldShowForm = formOpen || providers.length === 0;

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
    setFetchingByProvider((prev) => ({ ...prev, [providerId]: true }));
    setExpandedProviders((prev) => ({ ...prev, [providerId]: true }));
    setFeedbackByProvider((prev) => {
      const next = { ...prev };
      delete next[providerId];
      return next;
    });
    try {
      const count = await fetchAndSyncProviderModels(providerId);
      setFeedbackByProvider((prev) => ({
        ...prev,
        [providerId]: {
          ok: true,
          text:
            count > 0
              ? `已获取 ${count} 个模型，请在下方勾选要在对话选择器中显示的模型。`
              : "供应商返回 0 个模型，可在下方手动添加模型 ID。"
        }
      }));
    } catch (err) {
      setFeedbackByProvider((prev) => ({
        ...prev,
        [providerId]: {
          ok: false,
          text: err instanceof Error ? err.message : String(err)
        }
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
        existing
      });
      const id = existing?.id ?? `prov_${providerType}_${Date.now()}`;
      const nextProvider: ProviderConfig = {
        id,
        name: providerName.trim() || PROVIDER_TYPE_META[providerType].defaultName,
        type: providerType,
        baseUrl: baseUrl.trim() || undefined,
        apiKey: credentials.apiKey,
        apiKeyEnv: credentials.apiKeyEnv,
        enabled: existing?.enabled ?? true
      };
      await upsertProvider(nextProvider);
      resetForm();
      setExpandedProviders((prev) => ({ ...prev, [id]: true }));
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
    <section className="space-y-3" data-testid="standalone-providers-section">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold">模型供应商</h3>
          <p className="mt-0.5 text-[11px] text-fg-secondary">
            添加大模型供应商并一键拉取模型列表，按需启用要在对话选择器中展示的模型。
          </p>
        </div>
        {!shouldShowForm && (
          <button
            type="button"
            onClick={openAddForm}
            className="flex shrink-0 items-center gap-1 rounded-lg px-3 py-1.5 font-medium text-on-solid bg-accent"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>添加供应商</span>
          </button>
        )}
      </div>

      {shouldShowForm && (
        <div className="space-y-2.5 rounded-xl p-3.5 bg-sidebar border border-strong">
          <div className="flex items-center justify-between">
            <div className="font-semibold">
              {editingProviderId ? "编辑供应商" : "添加模型供应商"}
            </div>
            {providers.length > 0 && (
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
              <label className="mb-1 block text-[11px] text-fg-secondary">
                协议类型
              </label>
              <select
                aria-label="供应商协议类型"
                value={providerType}
                onChange={(e) => setProviderType(e.target.value as LlmProviderId)}
                className="w-full rounded-lg px-2.5 py-1.5 outline-none bg-elevated"
              >
                {(Object.keys(PROVIDER_TYPE_META) as LlmProviderId[]).map((key) => (
                  <option key={key} value={key}>
                    {PROVIDER_TYPE_META[key].label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[11px] text-fg-secondary">
                供应商名称
              </label>
              <input
                type="text"
                aria-label="供应商名称"
                placeholder={PROVIDER_TYPE_META[providerType].defaultName}
                value={providerName}
                onChange={(e) => setProviderName(e.target.value)}
                className="w-full rounded-lg px-2.5 py-1.5 outline-none bg-elevated"
              />
            </div>
          </div>

          {providerType !== "mock" && (
            <>
              <div>
                <label className="mb-1 block text-[11px] text-fg-secondary">
                  Base URL（官方端点可留空）
                </label>
                <input
                  type="text"
                  aria-label="供应商 Base URL"
                  placeholder={PROVIDER_TYPE_META[providerType].baseUrlPlaceholder}
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none bg-elevated"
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
                      const match = providers.find((p) => p.id === editingProviderId);
                      return match && !match.apiKeyEnv && match.apiKey;
                    })()
                )}
                apiKeyAriaLabel="供应商 API Key"
                apiKeyEnvAriaLabel="供应商环境变量名"
                keySourceGroupAriaLabel="供应商 API Key 来源"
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
      )}

      {providers.length > 0 && (
        <ModelCatalogSyncBar
          catalogCount={safeModelCatalog.length}
          syncStatus={modelCatalogSyncStatus}
          syncing={modelCatalogSyncing}
          onSync={async () => {
            await syncModelCatalog();
          }}
        />
      )}

      <div className="space-y-3">
        {providers.map((prov) => {
          const provModels = allModels.filter((m) => m.providerId === prov.id);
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
            <div key={prov.id} className="rounded-xl p-3 bg-sidebar border border-subtle">
              <ProviderCardHeader
                provider={prov}
                protocolLabel={PROVIDER_TYPE_META[prov.type].label}
                enabledCount={enabledCount}
                totalCount={provModels.length}
                isExpanded={isExpanded}
                isFetching={isFetching}
                ariaSubject="provider"
                onToggleExpand={() =>
                  setExpandedProviders((prev) => ({
                    ...prev,
                    [prov.id]: !isExpanded
                  }))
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

              {feedback && (
                <div
                  className={`mt-2 rounded-lg px-2.5 py-1.5 text-[11px] ${
                    feedback.ok ? "bg-accent-soft text-fg" : "bg-danger/10 text-danger"
                  }`}
                >
                  {feedback.text}
                </div>
              )}

              {isExpanded && (
                <div className="mt-3 space-y-2 pt-2 border-t border-subtle">
                  <div className="flex flex-wrap items-center gap-2">
                    {provModels.length > 0 && (
                      <>
                        <input
                          type="text"
                          placeholder="筛选模型..."
                          value={modelFilterByProvider[prov.id] ?? ""}
                          onChange={(e) =>
                            setModelFilterByProvider((prev) => ({
                              ...prev,
                              [prov.id]: e.target.value
                            }))
                          }
                          className="flex-1 rounded-lg px-2.5 py-1 text-[11px] outline-none bg-elevated"
                        />
                        <label className="flex items-center gap-1 text-[11px] text-fg-secondary">
                          <input
                            type="checkbox"
                            checked={onlyEnabled}
                            onChange={(e) =>
                              setOnlyEnabledByProvider((prev) => ({
                                ...prev,
                                [prov.id]: e.target.checked
                              }))
                            }
                          />
                          <span>仅显示已启用</span>
                        </label>
                      </>
                    )}
                  </div>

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
                    <div className="py-2 text-[11px] text-fg-muted">
                      {provModels.length === 0
                        ? "暂无模型，请点击「获取模型列表」或在下方手动输入模型 ID。"
                        : "没有匹配当前筛选条件的模型。"}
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
                            className="space-y-1.5 rounded-lg px-2.5 py-1.5 bg-elevated"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                                <input
                                  type="checkbox"
                                  aria-label={`启用模型 ${m.model}`}
                                  checked={isEnabled}
                                  onChange={(e) =>
                                    void toggleModelEnabled(m.id, e.target.checked)
                                  }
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
                                      <select
                                        aria-label={`${m.model} 推理深度`}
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
                                        className="rounded px-1.5 py-0.5 text-[11px] outline-none bg-sidebar"
                                      >
                                        {effortOptions.map((eff) => (
                                          <option key={eff} value={eff}>
                                            {formatReasoningEffortLabel(eff)}
                                          </option>
                                        ))}
                                      </select>
                                    )}

                                    {isActive ? (
                                      <span className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium bg-accent-soft text-accent">
                                        <Check className="h-2.5 w-2.5" />
                                        <span>使用中</span>
                                      </span>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => void setActiveModel(m.id)}
                                        className="rounded px-1.5 py-0.5 text-[10px] hover:bg-hover text-fg-secondary"
                                      >
                                        使用
                                      </button>
                                    )}
                                  </>
                                )}

                                <button
                                  type="button"
                                  title="编辑模型元数据"
                                  aria-label={`编辑模型 ${m.model}`}
                                  onClick={() => setEditingModelId(isEditingModel ? null : m.id)}
                                  className="rounded p-1 hover:bg-hover text-fg-muted"
                                >
                                  <Pencil className="h-3 w-3" />
                                </button>

                                <button
                                  type="button"
                                  title="移除模型"
                                  aria-label={`删除模型 ${m.model}`}
                                  onClick={() => void deleteModel(m.id)}
                                  className="rounded p-1 hover:bg-hover text-fg-muted"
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
  );
};

/**
 * 上下文压缩策略配置面板。
 *
 * @author ding.shichen
 */
export const CompactionSettingsPanel: React.FC<{
  modalOpen: boolean;
  sectionRef?: React.RefObject<HTMLElement | null>;
  thresholdSliderRef?: React.RefObject<HTMLInputElement | null>;
  highlightedAnchor?: string | null;
}> = ({ modalOpen, sectionRef, thresholdSliderRef, highlightedAnchor = null }) => {
  const { settings, updateSettings } = useHarnessStore();
  const [thresholdPctDraft, setThresholdPctDraft] = useState(82);
  const [bufferPctDraft, setBufferPctDraft] = useState(15);
  const [compactionBusy, setCompactionBusy] = useState(false);
  const [compactionFeedback, setCompactionFeedback] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  useEffect(() => {
    if (!modalOpen) {
      setCompactionFeedback(null);
    }
  }, [modalOpen]);

  useEffect(() => {
    if (!settings) return;
    setThresholdPctDraft(Math.round((settings.autocompactThresholdRatio ?? 0.82) * 100));
    setBufferPctDraft(Math.round((settings.autocompactBufferRatio ?? 0.15) * 100));
  }, [
    modalOpen,
    settings?.autocompactThresholdRatio,
    settings?.autocompactBufferRatio
  ]);

  if (!settings) return null;

  const savedThresholdPct = Math.round((settings.autocompactThresholdRatio ?? 0.82) * 100);
  const savedBufferPct = Math.round((settings.autocompactBufferRatio ?? 0.15) * 100);
  const clampedThresholdPct = Number.isFinite(thresholdPctDraft)
    ? Math.min(95, Math.max(40, Math.round(thresholdPctDraft)))
    : savedThresholdPct;
  const clampedBufferPct = Number.isFinite(bufferPctDraft)
    ? Math.min(30, Math.max(5, Math.round(bufferPctDraft)))
    : savedBufferPct;
  const hasCompactionChanges =
    clampedThresholdPct !== savedThresholdPct ||
    clampedBufferPct !== savedBufferPct;
  const isDefaultCompaction =
    clampedThresholdPct === 82 && clampedBufferPct === 15;

  const handleSaveCompactionSettings = async () => {
    setCompactionBusy(true);
    setCompactionFeedback(null);
    try {
      const nextThresholdRatio = Number((clampedThresholdPct / 100).toFixed(2));
      const nextBufferRatio = Number((clampedBufferPct / 100).toFixed(2));
      setThresholdPctDraft(clampedThresholdPct);
      setBufferPctDraft(clampedBufferPct);
      await updateSettings({
        autocompactThresholdRatio: nextThresholdRatio,
        autocompactBufferRatio: nextBufferRatio
      });
      setCompactionFeedback({
        ok: true,
        text: `压缩策略已更新：达到 ${clampedThresholdPct}% 时自动压缩，预留缓冲 ${clampedBufferPct}%。`
      });
    } catch (err) {
      setCompactionFeedback({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setCompactionBusy(false);
    }
  };

  const handleResetCompactionDefaults = async () => {
    setThresholdPctDraft(82);
    setBufferPctDraft(15);
    if (savedThresholdPct === 82 && savedBufferPct === 15) {
      setCompactionFeedback({ ok: true, text: "当前已处于默认阈值（82% / 15%）。" });
      return;
    }
    setCompactionBusy(true);
    setCompactionFeedback(null);
    try {
      await updateSettings({
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15
      });
      setCompactionFeedback({
        ok: true,
        text: "已恢复默认压缩策略（阈值 82% / 预留 15%）。"
      });
    } catch (err) {
      setCompactionFeedback({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setCompactionBusy(false);
    }
  };

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      data-testid="settings-compaction-section"
      data-setting-anchor="session-compaction"
      className={`space-y-3 outline-none ${highlightedAnchor === "session-compaction" ? "rounded-xl p-2 -mx-2 ring-2 ring-accent/50 transition" : ""}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold">
            <SlidersHorizontal className="h-3.5 w-3.5 text-accent" />
            <span>上下文压缩</span>
          </h3>
          <p className="mt-0.5 text-[11px] text-fg-secondary">
            配置上下文窗口的自动摘要触发阈值与预留缓冲比例。
          </p>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <button
            type="button"
            disabled={compactionBusy || isDefaultCompaction}
            onClick={() => void handleResetCompactionDefaults()}
            className="whitespace-nowrap rounded-lg px-2.5 py-1.5 text-[11px] font-medium hover:bg-hover disabled:cursor-not-allowed disabled:opacity-45 bg-elevated border border-subtle text-fg-secondary"
          >
            恢复默认
          </button>
          <button
            type="button"
            data-testid="save-compaction-settings-btn"
            disabled={compactionBusy || !hasCompactionChanges}
            onClick={() => void handleSaveCompactionSettings()}
            className="flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-[11px] font-medium text-on-solid disabled:cursor-not-allowed disabled:opacity-45 bg-accent"
          >
            {compactionBusy && <Loader2 className="h-3 w-3 animate-spin" />}
            <span>保存压缩设置</span>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-2 rounded-xl p-3 bg-sidebar border border-subtle">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="compaction-threshold-input"
              className="text-xs font-medium text-fg"
            >
              自动压缩阈值
            </label>
            <div className="flex items-center gap-1">
              <input
                id="compaction-threshold-input"
                type="number"
                aria-label="自动压缩阈值数值（%）"
                min={40}
                max={95}
                step={1}
                value={thresholdPctDraft}
                onChange={(e) => {
                  setThresholdPctDraft(Number(e.target.value));
                  if (compactionFeedback) setCompactionFeedback(null);
                }}
                onBlur={() => setThresholdPctDraft(clampedThresholdPct)}
                className="font-code w-14 rounded-md px-1.5 py-0.5 text-right text-xs outline-none bg-elevated border border-subtle text-fg"
              />
              <span className="font-code text-xs text-fg-muted">%</span>
            </div>
          </div>
          <input
            ref={thresholdSliderRef}
            type="range"
            aria-label="自动压缩阈值（%）"
            min={40}
            max={95}
            step={1}
            value={clampedThresholdPct}
            onChange={(e) => {
              setThresholdPctDraft(Number(e.target.value));
              if (compactionFeedback) setCompactionFeedback(null);
            }}
            className="w-full accent-accent"
          />
          <p className="text-[10.5px] leading-snug text-fg-muted">
            当活跃上下文占用达到 {clampedThresholdPct}% 时自动触发摘要压缩（范围 40%–95%）。
          </p>
        </div>

        <div className="space-y-2 rounded-xl p-3 bg-sidebar border border-subtle">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="compaction-buffer-input"
              className="text-xs font-medium text-fg"
            >
              自动压缩预留缓冲
            </label>
            <div className="flex items-center gap-1">
              <input
                id="compaction-buffer-input"
                type="number"
                aria-label="自动压缩预留缓冲数值（%）"
                min={5}
                max={30}
                step={1}
                value={bufferPctDraft}
                onChange={(e) => {
                  setBufferPctDraft(Number(e.target.value));
                  if (compactionFeedback) setCompactionFeedback(null);
                }}
                onBlur={() => setBufferPctDraft(clampedBufferPct)}
                className="font-code w-14 rounded-md px-1.5 py-0.5 text-right text-xs outline-none bg-elevated border border-subtle text-fg"
              />
              <span className="font-code text-xs text-fg-muted">%</span>
            </div>
          </div>
          <input
            type="range"
            aria-label="自动压缩预留缓冲（%）"
            min={5}
            max={30}
            step={1}
            value={clampedBufferPct}
            onChange={(e) => {
              setBufferPctDraft(Number(e.target.value));
              if (compactionFeedback) setCompactionFeedback(null);
            }}
            className="w-full accent-accent"
          />
          <p className="text-[10.5px] leading-snug text-fg-muted">
            在上下文监控中预留 {clampedBufferPct}% 空间用于摘要生成与回复输出（范围 5%–30%）。
          </p>
        </div>
      </div>

      {clampedThresholdPct + clampedBufferPct > 100 && (
        <div className="rounded-lg px-2.5 py-1.5 text-[11px] bg-sidebar border border-strong text-fg-secondary">
          提示：阈值（{clampedThresholdPct}%）+ 预留缓冲（{clampedBufferPct}%）已超过 100%，建议将阈值调低至 {100 - clampedBufferPct}% 以下，以便在进入预留区前触发自动压缩。
        </div>
      )}

      {compactionFeedback && (
        <div
          role="status"
          data-testid="compaction-settings-feedback"
          className={`rounded-lg px-2.5 py-1.5 text-[11px] ${
            compactionFeedback.ok
              ? "bg-accent-soft text-fg"
              : "bg-danger/10 text-diff-del-fg"
          }`}
        >
          {compactionFeedback.text}
        </div>
      )}
    </section>
  );
};

/**
 * 网关与连接信息面板：中控模式展示只读连接摘要，非中控模式支持手动切换远程网关或守护进程地址。
 *
 * @author ding.shichen
 */
export const GatewayConnectionPanel: React.FC<{
  modalOpen: boolean;
  highlightedAnchor?: string | null;
}> = ({ modalOpen, highlightedAnchor = null }) => {
  const {
    authStatus,
    currentUser,
    activeOrg,
    workspaces,
    activeWorkspaceId,
    controlCenterUrl,
    executionMode,
    platformBridge,
    setServerUrl
  } = useHarnessStore();
  const isControlCenterMode = authStatus === "authenticated" && Boolean(currentUser);

  const [gatewayInput, setGatewayInput] = useState("");
  const [gatewayBusy, setGatewayBusy] = useState(false);
  const [gatewayFeedback, setGatewayFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!modalOpen) {
      setGatewayFeedback(null);
    }
  }, [modalOpen]);

  const handleConnectGateway = async () => {
    const url = gatewayInput.trim();
    if (!url) return;
    setGatewayBusy(true);
    setGatewayFeedback(null);
    await setServerUrl(url);
    setGatewayBusy(false);
    const { connected, connectionError } = useHarnessStore.getState();
    if (connected) {
      setGatewayFeedback({ ok: true, text: `已连接到 ${url}` });
      setGatewayInput("");
    } else {
      setGatewayFeedback({ ok: false, text: `连接失败：${connectionError ?? "未知错误"}` });
    }
  };

  if (isControlCenterMode) {
    return (
      <section
        data-testid="settings-gateway-section"
        data-setting-anchor="gateway-connection"
        className={`space-y-2.5 rounded-xl border border-subtle bg-sidebar p-3.5 text-xs ${
          highlightedAnchor === "gateway-connection" ? "ring-2 ring-accent/50 transition" : ""
        }`}
      >
        <div className="font-semibold text-fg">
          {executionMode === "local-daemon"
            ? "本地守护进程与中控认证"
            : "中控连接（云端沙箱）"}
        </div>
        <div className="grid grid-cols-1 gap-2 text-[11px] text-fg-secondary sm:grid-cols-2">
          <div>
            所属组织：<strong className="text-fg">{activeOrg?.name}</strong>
          </div>
          {executionMode === "cloud" ? (
            <div>
              工作区：
              <strong className="text-fg">
                {workspaces.find((w) => w.id === activeWorkspaceId)?.name ?? activeWorkspaceId}
              </strong>
            </div>
          ) : (
            <div>
              运行环境：<strong className="text-fg">本地守护进程</strong>
            </div>
          )}
          <div className="sm:col-span-2 truncate font-code">
            中控地址：{controlCenterUrl}
          </div>
          {executionMode === "local-daemon" && (
            <div className="sm:col-span-2 truncate font-code">
              本地守护进程：{platformBridge?.localDaemonUrl || platformBridge?.defaultServerUrl}
            </div>
          )}
        </div>
      </section>
    );
  }

  return (
    <section
      data-testid="settings-gateway-section"
      data-setting-anchor="gateway-connection"
      className={`space-y-2.5 rounded-xl border border-subtle bg-sidebar p-3.5 ${
        highlightedAnchor === "gateway-connection" ? "ring-2 ring-accent/50 transition" : ""
      }`}
    >
      <div className="font-semibold text-fg">连接远程网关 / 本地守护进程</div>
      <p className="text-[11px] text-fg-secondary">
        输入本地守护进程或远程服务端地址以切换当前连接目标。
      </p>
      <div className="flex gap-2">
        <input
          type="text"
          aria-label="网关或本地守护进程地址"
          value={gatewayInput}
          onChange={(e) => {
            setGatewayInput(e.target.value);
            setGatewayFeedback(null);
          }}
          placeholder="http://127.0.0.1:14310 或 https://..."
          className="font-code flex-1 rounded-lg px-2.5 py-1.5 outline-none bg-elevated border border-subtle text-fg"
        />
        <button
          type="button"
          disabled={gatewayBusy}
          onClick={() => void handleConnectGateway()}
          className="rounded-lg px-3 py-1.5 font-medium text-on-solid disabled:opacity-60 bg-accent"
        >
          {gatewayBusy ? "正在连接..." : "连接"}
        </button>
      </div>
      {gatewayFeedback && (
        <div
          role="status"
          className={`text-[12px] ${gatewayFeedback.ok ? "text-fg-secondary" : "text-danger"}`}
        >
          {gatewayFeedback.text}
        </div>
      )}
    </section>
  );
};

/**
 * 设置页内的「指令与记忆」面板：自定义系统指令 + 记忆文件管理。
 *
 * @author ding.shichen
 */
export const InstructionsAndMemoryPanel: React.FC<{
  modalOpen: boolean;
  highlightedAnchor?: string | null;
}> = ({ modalOpen, highlightedAnchor = null }) => {
  const { settings, updateSettings } = useHarnessStore();
  const savedInstructions = settings?.systemInstructions ?? "";
  const [instructions, setInstructions] = useState(savedInstructions);
  const [saving, setSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    setInstructions(savedInstructions);
    if (!modalOpen) {
      setSaveFeedback(null);
    }
  }, [modalOpen, savedInstructions]);

  const handleSave = async () => {
    setSaving(true);
    setSaveFeedback(null);
    try {
      await updateSettings({ systemInstructions: instructions });
      setSaveFeedback({ ok: true, text: "已保存" });
    } catch (err) {
      setSaveFeedback({
        ok: false,
        text: `保存失败：${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5" data-testid="settings-instructions-panel">
      <section
        data-testid="settings-instructions-section"
        data-setting-anchor="customize-instructions"
        className={`space-y-2 ${highlightedAnchor === "customize-instructions" ? "rounded-xl p-2 -mx-2 ring-2 ring-accent/50 transition" : ""}`}
      >
        <label
          htmlFor="settings-system-instructions"
          className="block font-semibold text-fg"
        >
          自定义系统指令
        </label>
        <p className="text-[11px] text-fg-secondary">
          定义全局编码规范、回复风格或领域约束，将在新对话与助手执行时持续生效。
        </p>
        <textarea
          id="settings-system-instructions"
          rows={4}
          value={instructions}
          onChange={(e) => {
            setInstructions(e.target.value);
            setSaveFeedback(null);
          }}
          placeholder="定义编码规范、回复风格或领域约束..."
          className="w-full rounded-xl p-3 outline-none bg-composer border border-subtle text-fg"
        />
        <div className="flex items-center justify-end gap-2">
          {saveFeedback && (
            <span
              role="status"
              data-testid="settings-instructions-feedback"
              className={`text-[12px] ${saveFeedback.ok ? "text-fg-secondary" : "text-danger"}`}
            >
              {saveFeedback.text}
            </span>
          )}
          <button
            type="button"
            data-testid="settings-instructions-save-btn"
            disabled={saving || !settings}
            onClick={() => void handleSave()}
            className="rounded-xl px-3 py-1.5 font-medium text-on-solid disabled:opacity-60 bg-accent"
          >
            {saving ? "正在保存..." : "保存指令"}
          </button>
        </div>
      </section>

      <div className="border-t border-subtle pt-4">
        <CustomizeMemorySection modalOpen={modalOpen} highlightedAnchor={highlightedAnchor} />
      </div>
    </div>
  );
};

/**
 * 设置页内的「Skills」面板。
 *
 * @author ding.shichen
 */
export const SkillsSettingsPanel: React.FC<{
  modalOpen: boolean;
  highlightedAnchor?: string | null;
}> = ({ modalOpen, highlightedAnchor = null }) => (
  <div data-testid="settings-skills-section">
    <CustomizeSkillsSection modalOpen={modalOpen} highlightedAnchor={highlightedAnchor} />
  </div>
);
