import React, { useEffect, useState } from "react";
import { Check, ChevronDown, ChevronRight, KeyRound, Plus, RefreshCw, Trash2, Zap } from "lucide-react";
import type {
  ControlModelSummary,
  ControlProviderSummary,
  DiscoveredModel,
  LlmProviderId,
  ModelVisibility,
  OrgMemberSummary,
  ProviderCheckResult
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { PanelCard, StatusBadge } from "./AdminPrimitives.js";

const PROVIDER_TYPES: Array<{ id: LlmProviderId; label: string; placeholderUrl: string }> = [
  { id: "openai", label: "OpenAI / Compatible", placeholderUrl: "https://api.openai.com/v1" },
  { id: "anthropic", label: "Anthropic", placeholderUrl: "https://api.anthropic.com" },
  { id: "google-genai", label: "Google Gemini", placeholderUrl: "https://generativelanguage.googleapis.com" },
  { id: "deepseek", label: "DeepSeek", placeholderUrl: "https://api.deepseek.com" },
  { id: "mock", label: "Mock (Offline Test)", placeholderUrl: "Offline mock" }
];

/**
 * 组织级模型供应商与授权目录治理视图：加密托管密钥（列表仅返脱敏掩码）、连通性检测、拉取并发布模型及定价/可见范围。
 * @author ding.shichen
 */
export const ProvidersModelsView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
}> = ({ client, canWrite }) => {
  const [providers, setProviders] = useState<ControlProviderSummary[]>([]);
  const [models, setModels] = useState<ControlModelSummary[]>([]);
  const [members, setMembers] = useState<OrgMemberSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [pName, setPName] = useState("");
  const [pType, setPType] = useState<LlmProviderId>("openai");
  const [pBaseUrl, setPBaseUrl] = useState("");
  const [pApiKey, setPApiKey] = useState("");
  const [pEnv, setPEnv] = useState("");
  const [savingProvider, setSavingProvider] = useState(false);

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [checkResults, setCheckResults] = useState<Record<string, ProviderCheckResult>>({});
  const [discoveredByProvider, setDiscoveredByProvider] = useState<Record<string, DiscoveredModel[]>>({});

  const [manualKeyByProvider, setManualKeyByProvider] = useState<Record<string, string>>({});
  const [manualLabelByProvider, setManualLabelByProvider] = useState<Record<string, string>>({});
  const [manualInPriceByProvider, setManualInPriceByProvider] = useState<Record<string, string>>({});
  const [manualOutPriceByProvider, setManualOutPriceByProvider] = useState<Record<string, string>>({});

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const [provs, mods, mems] = await Promise.all([
        client.listProviders(),
        client.listModels(),
        client.listUsers()
      ]);
      setProviders(provs);
      setModels(mods);
      setMembers(mems);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleCreateProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite) return;
    setSavingProvider(true);
    setError(null);
    try {
      const created = await client.createProvider({
        name: pName.trim() || `Org ${pType}`,
        type: pType,
        baseUrl: pBaseUrl.trim() || undefined,
        apiKey: pApiKey.trim() || undefined,
        apiKeyEnv: pEnv.trim() || undefined,
        enabled: true
      });
      setFormOpen(false);
      setPName("");
      setPBaseUrl("");
      setPApiKey("");
      setPEnv("");
      setExpanded((prev) => ({ ...prev, [created.id]: true }));
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingProvider(false);
    }
  };

  const handleCheck = async (providerId: string) => {
    setError(null);
    try {
      const res = await client.checkProvider(providerId);
      setCheckResults((prev) => ({ ...prev, [providerId]: res }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFetchModels = async (providerId: string) => {
    setError(null);
    try {
      const res = await client.fetchProviderModels({ providerId });
      setDiscoveredByProvider((prev) => ({ ...prev, [providerId]: res.models }));
      setExpanded((prev) => ({ ...prev, [providerId]: true }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePublishModel = async (
    providerId: string,
    modelKey: string,
    label: string,
    inputPricePerMtok = 0,
    outputPricePerMtok = 0
  ) => {
    if (!canWrite) return;
    setError(null);
    try {
      await client.upsertModel({
        providerId,
        modelKey,
        label,
        enabled: true,
        reasoningEffort: "high",
        contextWindowTokens: 128_000,
        maxOutputTokens: 16_384,
        temperature: 0.2,
        fallbackModelIds: [],
        inputPricePerMtok,
        outputPricePerMtok,
        currency: "USD",
        visibility: "org_all"
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUpdateModelVisibility = async (
    m: ControlModelSummary,
    visibility: ModelVisibility,
    grantedUserIds?: string[]
  ) => {
    if (!canWrite) return;
    try {
      await client.upsertModel({
        id: m.id,
        providerId: m.providerId,
        modelKey: m.modelKey,
        label: m.label,
        enabled: m.enabled,
        reasoningEffort: m.reasoningEffort,
        contextWindowTokens: m.contextWindowTokens,
        maxOutputTokens: m.maxOutputTokens,
        temperature: m.temperature,
        fallbackModelIds: m.fallbackModelIds,
        inputPricePerMtok: m.inputPricePerMtok,
        outputPricePerMtok: m.outputPricePerMtok,
        currency: m.currency,
        visibility,
        grantedUserIds: grantedUserIds ?? m.grantedUserIds
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleModelEnabled = async (m: ControlModelSummary) => {
    if (!canWrite) return;
    try {
      await client.upsertModel({
        id: m.id,
        providerId: m.providerId,
        modelKey: m.modelKey,
        label: m.label,
        enabled: !m.enabled,
        reasoningEffort: m.reasoningEffort,
        contextWindowTokens: m.contextWindowTokens,
        maxOutputTokens: m.maxOutputTokens,
        temperature: m.temperature,
        fallbackModelIds: m.fallbackModelIds,
        inputPricePerMtok: m.inputPricePerMtok,
        outputPricePerMtok: m.outputPricePerMtok,
        currency: m.currency,
        visibility: m.visibility,
        grantedUserIds: m.grantedUserIds
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="space-y-4" data-testid="admin-providers-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="font-editorial text-xl font-semibold">供应商与模型目录 Org Providers & Models</h1>
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            组织 API 密钥采用 AES-256-GCM 加密托管在中控 PostgreSQL，永不回传明文，亦不进入任何沙箱容器环境变量。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void load()}
            className="flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)]"
            style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </button>
          {canWrite && (
            <button
              type="button"
              onClick={() => setFormOpen((v) => !v)}
              className="flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium text-white"
              style={{ backgroundColor: "var(--accent)" }}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新增组织供应商</span>
            </button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-500">
          {error}
        </div>
      )}

      {formOpen && canWrite && (
        <PanelCard title="添加组织级模型供应商">
          <form onSubmit={(e) => void handleCreateProvider(e)} className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                协议类型
              </label>
              <select
                aria-label="Org Provider Type"
                value={pType}
                onChange={(e) => setPType(e.target.value as LlmProviderId)}
                className="w-full rounded-xl px-3 py-2 text-xs outline-none"
                style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
              >
                {PROVIDER_TYPES.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                供应商显示名
              </label>
              <input
                type="text"
                aria-label="Org Provider Name"
                placeholder="例如：公司 OpenAI 主线路"
                value={pName}
                onChange={(e) => setPName(e.target.value)}
                required
                className="w-full rounded-xl px-3 py-2 text-xs outline-none"
                style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                Base URL（可选）
              </label>
              <input
                type="text"
                aria-label="Org Provider Base URL"
                placeholder={PROVIDER_TYPES.find((t) => t.id === pType)?.placeholderUrl}
                value={pBaseUrl}
                onChange={(e) => setPBaseUrl(e.target.value)}
                className="font-code w-full rounded-xl px-3 py-2 text-xs outline-none"
                style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                  API Key（加密入库）
                </label>
                <input
                  type="password"
                  aria-label="Org Provider API Key"
                  placeholder="sk-..."
                  value={pApiKey}
                  onChange={(e) => setPApiKey(e.target.value)}
                  className="font-code w-full rounded-xl px-3 py-2 text-xs outline-none"
                  style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                  或中控环境变量名
                </label>
                <input
                  type="text"
                  aria-label="Org Provider API Key Env"
                  placeholder="OPENAI_API_KEY"
                  value={pEnv}
                  onChange={(e) => setPEnv(e.target.value)}
                  className="font-code w-full rounded-xl px-3 py-2 text-xs outline-none"
                  style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 md:col-span-2">
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="rounded-xl px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)]"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={savingProvider}
                className="rounded-xl px-4 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                style={{ backgroundColor: "var(--accent)" }}
              >
                {savingProvider ? "保存中..." : "保存供应商"}
              </button>
            </div>
          </form>
        </PanelCard>
      )}

      <div className="space-y-3">
        {providers.map((prov) => {
          const isExp = expanded[prov.id] ?? true;
          const provModels = models.filter((m) => m.providerId === prov.id);
          const check = checkResults[prov.id];
          const discovered = discoveredByProvider[prov.id] ?? [];

          return (
            <PanelCard
              key={prov.id}
              actions={
                canWrite ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleCheck(prov.id)}
                      className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)]"
                      style={{ backgroundColor: "var(--bg-sidebar)" }}
                    >
                      <Zap className="h-3 w-3" />
                      <span>测速</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleFetchModels(prov.id)}
                      className="rounded-lg px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)]"
                      style={{ backgroundColor: "var(--bg-sidebar)" }}
                    >
                      拉取模型
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await client.deleteProvider(prov.id);
                        await load();
                      }}
                      className="rounded-lg bg-red-500/10 p-1.5 text-red-500 hover:bg-red-500/20"
                      aria-label={`Delete provider ${prov.name}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ) : undefined
              }
            >
              <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
                <button
                  type="button"
                  aria-label={`${isExp ? "折叠" : "展开"}供应商 ${prov.name}`}
                  onClick={() => setExpanded((p) => ({ ...p, [prov.id]: !isExp }))}
                  className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
                >
                  {isExp ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                </button>
                <KeyRound className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
                <span className="font-semibold">{prov.name}</span>
                <StatusBadge tone="neutral" label={prov.type} />
                {prov.apiKeyMasked && <StatusBadge tone="accent" label={prov.apiKeyMasked} />}
                {prov.apiKeyEnv && <StatusBadge tone="neutral" label={`env:${prov.apiKeyEnv}`} />}
                {prov.baseUrl && (
                  <span className="font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
                    {prov.baseUrl}
                  </span>
                )}
                {check && (
                  <StatusBadge
                    tone={check.ok ? "success" : "danger"}
                    label={check.ok ? `连通 ${check.latencyMs}ms` : check.error || "失败"}
                  />
                )}
              </div>

              {isExp && (
                <div className="space-y-3 pt-2" style={{ borderTop: "1px solid var(--border-subtle)" }}>
                  {discovered.length > 0 && canWrite && (
                    <div className="rounded-xl p-2.5 text-xs" style={{ backgroundColor: "var(--bg-sidebar)" }}>
                      <div className="mb-1.5 text-[11px] font-medium" style={{ color: "var(--text-secondary)" }}>
                        从上游发现 {discovered.length} 个模型（点击发布到组织目录）：
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {discovered.map((dm) => {
                          const exists = provModels.some((m) => m.modelKey === dm.model);
                          return (
                            <button
                              key={dm.model}
                              type="button"
                              disabled={exists}
                              onClick={() => void handlePublishModel(prov.id, dm.model, dm.label)}
                              className="flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] disabled:opacity-50"
                              style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
                            >
                              {exists ? <Check className="h-3 w-3 text-green-600" /> : <Plus className="h-3 w-3" />}
                              <span>{dm.label || dm.model}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {provModels.length > 0 && (
                    <div className="space-y-2">
                      {provModels.map((m) => (
                        <div
                          key={m.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                          style={{ backgroundColor: "var(--bg-sidebar)" }}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 font-medium">
                              <span>{m.label}</span>
                              <span className="font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
                                {m.modelKey}
                              </span>
                              <StatusBadge
                                tone={m.enabled ? "success" : "neutral"}
                                label={m.enabled ? "已启用" : "已停用"}
                              />
                            </div>
                            <div className="font-code text-[11px]" style={{ color: "var(--text-secondary)" }}>
                              定价 ${m.inputPricePerMtok}/Mtok (in) · ${m.outputPricePerMtok}/Mtok (out) · 可见性:{" "}
                              {m.visibility}
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            {canWrite && (
                              <>
                                <select
                                  aria-label={`Visibility for ${m.modelKey}`}
                                  value={m.visibility}
                                  onChange={(e) =>
                                    void handleUpdateModelVisibility(m, e.target.value as ModelVisibility)
                                  }
                                  className="rounded-lg px-2 py-1 text-[11px] outline-none"
                                  style={{ backgroundColor: "var(--bg-elevated)" }}
                                >
                                  <option value="org_all">全员可用</option>
                                  <option value="selected_users">指定成员授权</option>
                                </select>

                                {m.visibility === "selected_users" && (
                                  <select
                                    multiple
                                    aria-label={`Granted users for ${m.modelKey}`}
                                    value={m.grantedUserIds ?? []}
                                    onChange={(e) => {
                                      const selected = Array.from(e.target.selectedOptions).map(
                                        (opt) => opt.value
                                      );
                                      void handleUpdateModelVisibility(m, "selected_users", selected);
                                    }}
                                    className="h-14 rounded-lg px-2 py-1 text-[11px] outline-none"
                                    style={{ backgroundColor: "var(--bg-elevated)" }}
                                  >
                                    {members.map((mem) => (
                                      <option key={mem.userId} value={mem.userId}>
                                        {mem.email}
                                      </option>
                                    ))}
                                  </select>
                                )}

                                <button
                                  type="button"
                                  onClick={() => void handleToggleModelEnabled(m)}
                                  className="rounded-lg px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)]"
                                  style={{ backgroundColor: "var(--bg-elevated)" }}
                                >
                                  {m.enabled ? "停用" : "启用"}
                                </button>
                                <button
                                  type="button"
                                  onClick={async () => {
                                    await client.deleteModel(m.id);
                                    await load();
                                  }}
                                  className="rounded-lg bg-red-500/10 px-2 py-1 text-[11px] text-red-500"
                                >
                                  移除
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {canWrite && (
                    <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
                      <input
                        type="text"
                        placeholder="手动添加模型 ID (如 gpt-4o / mock-model)"
                        value={manualKeyByProvider[prov.id] ?? ""}
                        onChange={(e) =>
                          setManualKeyByProvider((p) => ({ ...p, [prov.id]: e.target.value }))
                        }
                        className="font-code flex-1 rounded-lg px-2.5 py-1.5 outline-none"
                        style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                      />
                      <input
                        type="text"
                        placeholder="显示名称"
                        value={manualLabelByProvider[prov.id] ?? ""}
                        onChange={(e) =>
                          setManualLabelByProvider((p) => ({ ...p, [prov.id]: e.target.value }))
                        }
                        className="w-36 rounded-lg px-2.5 py-1.5 outline-none"
                        style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                      />
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder="输入$/Mtok"
                        value={manualInPriceByProvider[prov.id] ?? ""}
                        onChange={(e) =>
                          setManualInPriceByProvider((p) => ({ ...p, [prov.id]: e.target.value }))
                        }
                        className="font-code w-24 rounded-lg px-2 py-1.5 outline-none"
                        style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                      />
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder="输出$/Mtok"
                        value={manualOutPriceByProvider[prov.id] ?? ""}
                        onChange={(e) =>
                          setManualOutPriceByProvider((p) => ({ ...p, [prov.id]: e.target.value }))
                        }
                        className="font-code w-24 rounded-lg px-2 py-1.5 outline-none"
                        style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const key = (manualKeyByProvider[prov.id] ?? "").trim();
                          if (!key) return;
                          const label = (manualLabelByProvider[prov.id] ?? "").trim() || key;
                          const inP = Number(manualInPriceByProvider[prov.id] || 0);
                          const outP = Number(manualOutPriceByProvider[prov.id] || 0);
                          setManualKeyByProvider((p) => ({ ...p, [prov.id]: "" }));
                          setManualLabelByProvider((p) => ({ ...p, [prov.id]: "" }));
                          void handlePublishModel(prov.id, key, label, inP, outP);
                        }}
                        className="rounded-lg px-3 py-1.5 font-medium text-white"
                        style={{ backgroundColor: "var(--accent)" }}
                      >
                        添加模型
                      </button>
                    </div>
                  )}
                </div>
              )}
            </PanelCard>
          );
        })}
      </div>
    </div>
  );
};
