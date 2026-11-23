import React, { useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Shield,
  Trash2
} from "lucide-react";
import type {
  ControlModelSummary,
  ControlProviderSummary,
  LlmProviderId,
  ReasoningEffort
} from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";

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
 * 中控托管模式下的模型与供应商管理分区：
 * 1) 组织管理员下发的托管模型（只读展示，不露密钥）；
 * 2) 用户自建个人供应商（BYOK，密钥加密托管于中控，经模型网关转发，不消耗组织配额）。
 * @author ding.shichen
 */
export const ControlCenterProvidersSection: React.FC = () => {
  const {
    settings,
    effectiveCatalog,
    myProviders,
    myModels,
    myUsageDashboard,
    setActiveModel,
    createMyProvider,
    updateMyProvider,
    deleteMyProvider,
    checkMyProvider,
    syncMyProviderModels,
    upsertMyModel,
    toggleMyModelEnabled,
    deleteMyModel
  } = useHarnessStore();

  const [formOpen, setFormOpen] = useState(false);
  const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
  const [providerType, setProviderType] = useState<LlmProviderId>("openai");
  const [providerName, setProviderName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [expandedProviders, setExpandedProviders] = useState<Record<string, boolean>>({});
  const [fetchingByProvider, setFetchingByProvider] = useState<Record<string, boolean>>({});
  const [feedbackByProvider, setFeedbackByProvider] = useState<
    Record<string, { ok: boolean; text: string }>
  >({});
  const [customModelByProvider, setCustomModelByProvider] = useState<Record<string, string>>({});

  const orgModels = (effectiveCatalog?.models ?? []).filter((m) => m.scope === "org");

  const resetForm = () => {
    setFormOpen(false);
    setEditingProviderId(null);
    setProviderType("openai");
    setProviderName("");
    setBaseUrl("");
    setApiKey("");
    setShowApiKey(false);
    setFormError(null);
  };

  const openAddForm = () => {
    setEditingProviderId(null);
    setProviderType("openai");
    setProviderName("");
    setBaseUrl("");
    setApiKey("");
    setShowApiKey(false);
    setFormError(null);
    setFormOpen(true);
  };

  const openEditForm = (prov: ControlProviderSummary) => {
    setEditingProviderId(prov.id);
    setProviderType(prov.type);
    setProviderName(prov.name);
    setBaseUrl(prov.baseUrl ?? "");
    setApiKey("");
    setShowApiKey(false);
    setFormError(null);
    setFormOpen(true);
  };

  const handleFetchModels = async (providerId: string) => {
    setFetchingByProvider((p) => ({ ...p, [providerId]: true }));
    setExpandedProviders((p) => ({ ...p, [providerId]: true }));
    try {
      const count = await syncMyProviderModels(providerId);
      setFeedbackByProvider((p) => ({
        ...p,
        [providerId]: {
          ok: true,
          text:
            count > 0
              ? `Synced ${count} models. Toggle models below to enable them in chat.`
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
      const payload = {
        name: providerName.trim() || PROVIDER_TYPE_META[providerType].defaultName,
        type: providerType,
        baseUrl: baseUrl.trim() || undefined,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        enabled: true
      };
      const saved = editingProviderId
        ? await updateMyProvider(editingProviderId, payload)
        : await createMyProvider(payload);
      resetForm();
      setExpandedProviders((p) => ({ ...p, [saved.id]: true }));
      if (fetchAfter) {
        await handleFetchModels(saved.id);
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setFormBusy(false);
    }
  };

  const handleAddManualModel = async (prov: ControlProviderSummary) => {
    const raw = (customModelByProvider[prov.id] ?? "").trim();
    if (!raw) return;
    await upsertMyModel({
      providerId: prov.id,
      modelKey: raw,
      label: raw,
      enabled: true,
      reasoningEffort: "xhigh",
      contextWindowTokens: 128_000,
      maxOutputTokens: 16_384,
      temperature: 0.2,
      fallbackModelIds: [],
      inputPricePerMtok: 0,
      outputPricePerMtok: 0,
      currency: "USD"
    });
    setCustomModelByProvider((p) => ({ ...p, [prov.id]: "" }));
  };

  const handleUpdateEffort = async (m: ControlModelSummary, effort: ReasoningEffort) => {
    await upsertMyModel({
      id: m.id,
      providerId: m.providerId,
      modelKey: m.modelKey,
      label: m.label,
      enabled: m.enabled,
      reasoningEffort: effort,
      contextWindowTokens: m.contextWindowTokens,
      maxOutputTokens: m.maxOutputTokens,
      temperature: m.temperature,
      fallbackModelIds: m.fallbackModelIds,
      inputPricePerMtok: 0,
      outputPricePerMtok: 0,
      currency: "USD"
    });
  };

  return (
    <div className="space-y-5" data-testid="control-center-providers-section">
      {/* 1. Organization Managed Models (Read-Only) */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold">
              <Shield className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
              <span>Organization Managed Models</span>
            </h3>
            <p className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
              Provided and metered by your organization. API keys remain encrypted on Control Center.
            </p>
          </div>
          {myUsageDashboard && (
            <div
              className="font-code rounded-lg px-2.5 py-1 text-[10.5px]"
              style={{ backgroundColor: "var(--bg-sidebar)", color: "var(--text-secondary)" }}
            >
              30d Org: {myUsageDashboard.totals.orgTokens.toLocaleString()} tok · BYOK:{" "}
              {myUsageDashboard.totals.personalByokTokens.toLocaleString()} tok
            </div>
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
            No organization models assigned to you yet. Ask an organization admin, or add a personal BYOK provider below.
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
                        {m.providerName} · org
                      </span>
                    </div>
                    <div className="font-code truncate text-[10px]" style={{ color: "var(--text-muted)" }}>
                      {m.modelKey} · ctx {Math.round(m.contextWindowTokens / 1000)}k · {m.reasoningEffort}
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

      {/* 2. Personal Providers (BYOK) */}
      <section className="space-y-3 pt-4" style={{ borderTop: "1px solid var(--border-subtle)" }}>
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold">
              <KeyRound className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
              <span>My Personal Providers (BYOK)</span>
            </h3>
            <p className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
              Your personal keys are encrypted in Control Center, routed via the LLM Gateway across all devices, and excluded from org quota limits.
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
              <span>Add Personal Provider</span>
            </button>
          )}
        </div>

        {formOpen && (
          <div
            className="space-y-2.5 rounded-xl p-3.5"
            style={{ backgroundColor: "var(--bg-sidebar)", border: "1px solid var(--border-strong)" }}
          >
            <div className="flex items-center justify-between">
              <div className="font-semibold">
                {editingProviderId ? "Edit Personal Provider" : "Add Personal Provider (BYOK)"}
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
                  aria-label="Personal Provider Protocol"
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
                  aria-label="Personal Provider Name"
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
                    Base URL (optional)
                  </label>
                  <input
                    type="text"
                    aria-label="Personal Provider Base URL"
                    placeholder={PROVIDER_TYPE_META[providerType].baseUrlPlaceholder}
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none"
                    style={{ backgroundColor: "var(--bg-elevated)" }}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                    API Key {editingProviderId ? "(leave blank to keep current key)" : ""}
                  </label>
                  <div className="flex items-center gap-1.5">
                    <input
                      type={showApiKey ? "text" : "password"}
                      aria-label="Personal Provider API Key"
                      placeholder="sk-..."
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      className="font-code flex-1 rounded-lg px-2.5 py-1.5 outline-none"
                      style={{ backgroundColor: "var(--bg-elevated)" }}
                    />
                    <button
                      type="button"
                      aria-label={showApiKey ? "Hide API key" : "Show API key"}
                      onClick={() => setShowApiKey((v) => !v)}
                      className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                      style={{ backgroundColor: "var(--bg-elevated)" }}
                    >
                      {showApiKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                </div>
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
          {myProviders.map((prov) => {
            const provModels = myModels.filter((m) => m.providerId === prov.id);
            const isExpanded = expandedProviders[prov.id] ?? true;
            const isFetching = Boolean(fetchingByProvider[prov.id]);
            const feedback = feedbackByProvider[prov.id];
            const customInput = customModelByProvider[prov.id] ?? "";

            return (
              <div
                key={prov.id}
                data-testid={`personal-provider-${prov.id}`}
                className="rounded-xl p-3"
                style={{ backgroundColor: "var(--bg-sidebar)", border: "1px solid var(--border-subtle)" }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <button
                      type="button"
                      aria-label={`${isExpanded ? "Collapse" : "Expand"} provider ${prov.name}`}
                      onClick={() => setExpandedProviders((p) => ({ ...p, [prov.id]: !isExpanded }))}
                      className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
                    >
                      {isExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    </button>
                    <span className="truncate font-semibold">{prov.name}</span>
                    <span
                      className="font-code rounded px-1.5 py-0.5 text-[10px]"
                      style={{ backgroundColor: "var(--bg-elevated)", color: "var(--text-secondary)" }}
                    >
                      {PROVIDER_TYPE_META[prov.type].label}
                    </span>
                    {prov.apiKeyMasked && (
                      <span className="font-code text-[10px]" style={{ color: "var(--text-muted)" }}>
                        {prov.apiKeyMasked}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={async () => {
                        const res = await checkMyProvider(prov.id);
                        setFeedbackByProvider((p) => ({
                          ...p,
                          [prov.id]: {
                            ok: res.ok,
                            text: res.ok ? `Connected (${res.latencyMs}ms)` : (res.error || "Check failed")
                          }
                        }));
                      }}
                      className="rounded-lg px-2 py-1 text-[11px] hover:bg-[var(--bg-hover)]"
                      style={{ backgroundColor: "var(--bg-elevated)" }}
                    >
                      Check
                    </button>
                    <button
                      type="button"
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
                      aria-label={`Edit personal provider ${prov.name}`}
                      onClick={() => openEditForm(prov)}
                      className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete personal provider ${prov.name}`}
                      onClick={() => void deleteMyProvider(prov.id)}
                      className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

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
                    <div className="flex gap-1.5">
                      <input
                        type="text"
                        aria-label={`Add personal model for ${prov.name}`}
                        placeholder="Add model ID manually (e.g. gpt-4o)"
                        value={customInput}
                        onChange={(e) =>
                          setCustomModelByProvider((p) => ({ ...p, [prov.id]: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void handleAddManualModel(prov);
                        }}
                        className="font-code flex-1 rounded-lg px-2.5 py-1 text-[11px] outline-none"
                        style={{ backgroundColor: "var(--bg-elevated)" }}
                      />
                      <button
                        type="button"
                        onClick={() => void handleAddManualModel(prov)}
                        className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
                        style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
                      >
                        <Plus className="h-3 w-3" />
                        <span>Add</span>
                      </button>
                    </div>

                    {provModels.length > 0 && (
                      <div className="slim-scroll max-h-48 space-y-1 overflow-y-auto pr-1">
                        {provModels.map((m) => {
                          const isActive = settings?.activeModelId === m.id;
                          return (
                            <div
                              key={m.id}
                              className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5"
                              style={{ backgroundColor: "var(--bg-elevated)" }}
                            >
                              <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                                <input
                                  type="checkbox"
                                  aria-label={`Enable personal model ${m.modelKey}`}
                                  checked={m.enabled}
                                  onChange={(e) => void toggleMyModelEnabled(m, e.target.checked)}
                                />
                                <span className="truncate font-medium">{m.label}</span>
                              </label>
                              <div className="flex shrink-0 items-center gap-1.5">
                                {m.enabled && (
                                  <>
                                    <select
                                      aria-label={`Reasoning effort for ${m.modelKey}`}
                                      value={m.reasoningEffort}
                                      onChange={(e) =>
                                        void handleUpdateEffort(m, e.target.value as ReasoningEffort)
                                      }
                                      className="rounded px-1.5 py-0.5 text-[11px] outline-none"
                                      style={{ backgroundColor: "var(--bg-sidebar)" }}
                                    >
                                      <option value="low">low</option>
                                      <option value="medium">medium</option>
                                      <option value="high">high</option>
                                      <option value="xhigh">xhigh</option>
                                    </select>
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
                                  aria-label={`Delete personal model ${m.modelKey}`}
                                  onClick={() => void deleteMyModel(m.id)}
                                  className="rounded p-1 hover:bg-[var(--bg-hover)]"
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
      </section>
    </div>
  );
};
