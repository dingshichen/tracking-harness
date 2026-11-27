import React, { useEffect, useState } from "react";
import { Check, CheckCircle2, ChevronDown, ChevronRight, Database, KeyRound, Pencil, Plus, RefreshCw, Trash2, X, Zap } from "lucide-react";
import type {
  ControlModelSummary,
  ControlModelUpsertInput,
  ControlProviderSummary,
  DiscoveredModel,
  LlmProviderId,
  ModelCatalogEntry,
  ModelCatalogSyncStatus,
  ModelVisibility,
  OrgMemberSummary,
  ProviderCheckResult
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import {
  formatCatalogSyncStatusLabel,
  formatModelVisibilityLabel,
  formatProviderTypeLabel,
  formatReasoningEffortLabel
} from "../utils/labels.js";
import { InlineConfirmAction, PanelCard, StatusBadge, formatDateTime, useBusyGuard } from "./AdminPrimitives.js";
import { ModelMetadataEditor } from "./ModelMetadataEditor.js";

const PROVIDER_TYPES: Array<{ id: LlmProviderId; label: string; placeholderUrl: string }> = [
  { id: "openai", label: "OpenAI / 兼容协议", placeholderUrl: "https://api.openai.com/v1" },
  { id: "anthropic", label: "Anthropic", placeholderUrl: "https://api.anthropic.com" },
  { id: "google-genai", label: "Google Gemini", placeholderUrl: "https://generativelanguage.googleapis.com" },
  { id: "deepseek", label: "DeepSeek", placeholderUrl: "https://api.deepseek.com" },
  { id: "mock", label: "Mock（离线测试）", placeholderUrl: "离线 Mock 无需地址" }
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

  const [catalogEntries, setCatalogEntries] = useState<ModelCatalogEntry[]>([]);
  const [catalogSyncStatus, setCatalogSyncStatus] = useState<ModelCatalogSyncStatus | null>(null);
  const [syncingCatalog, setSyncingCatalog] = useState(false);
  const [catalogNotice, setCatalogNotice] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [editingModelId, setEditingModelId] = useState<string | null>(null);
  const [confirmDeleteProviderId, setConfirmDeleteProviderId] = useState<string | null>(null);
  const [confirmDeleteModelId, setConfirmDeleteModelId] = useState<string | null>(null);
  const providerBusy = useBusyGuard();
  const modelBusy = useBusyGuard();

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const [provs, mods, mems, catalogRes] = await Promise.all([
        client.listProviders(),
        client.listModels(),
        client.listUsers(),
        client.listModelCatalog({ limit: 500 }).catch(() => null)
      ]);
      setProviders(provs);
      setModels(mods);
      setMembers(mems);
      if (catalogRes) {
        setCatalogEntries(catalogRes.items);
        setCatalogSyncStatus(catalogRes.syncStatus);
      }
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

  useEffect(() => {
    if (!formOpen || !canWrite) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        setFormOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [formOpen, canWrite]);

  const handleCreateProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite) return;
    setSavingProvider(true);
    setError(null);
    setActionNotice(null);
    try {
      const created = await client.createProvider({
        name: pName.trim() || `组织 ${formatProviderTypeLabel(pType)}`,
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
      setActionNotice(`已添加组织供应商「${created.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingProvider(false);
    }
  };

  const handleCheck = async (providerId: string) => {
    await providerBusy.run(providerId, async () => {
      setError(null);
      setActionNotice(null);
      try {
        const res = await client.checkProvider(providerId);
        setCheckResults((prev) => ({ ...prev, [providerId]: res }));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleFetchModels = async (providerId: string) => {
    await providerBusy.run(providerId, async () => {
      setError(null);
      setActionNotice(null);
      try {
        const res = await client.fetchProviderModels({ providerId });
        setDiscoveredByProvider((prev) => ({ ...prev, [providerId]: res.models }));
        setExpanded((prev) => ({ ...prev, [providerId]: true }));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleDeleteProvider = async (providerId: string) => {
    if (!canWrite) return;
    const targetName = providers.find((p) => p.id === providerId)?.name ?? providerId;
    await providerBusy.run(providerId, async () => {
      setError(null);
      setActionNotice(null);
      try {
        await client.deleteProvider(providerId);
        setConfirmDeleteProviderId((prev) => (prev === providerId ? null : prev));
        await load();
        setActionNotice(`已删除组织供应商「${targetName}」`);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleSyncCatalog = async () => {
    if (!canWrite) return;
    setSyncingCatalog(true);
    setError(null);
    setCatalogNotice(null);
    setActionNotice(null);
    try {
      const res = await client.syncModelCatalog();
      setCatalogSyncStatus(res.syncStatus);
      const catalogRes = await client.listModelCatalog({ limit: 500 });
      setCatalogEntries(catalogRes.items);
      setCatalogNotice(
        `已同步 ${res.total} 个知名大模型元数据（状态：${formatCatalogSyncStatusLabel(res.syncStatus.status)}）`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingCatalog(false);
    }
  };

  const handlePublishDiscoveredModel = async (providerId: string, dm: DiscoveredModel) => {
    if (!canWrite) return;
    setError(null);
    setActionNotice(null);
    try {
      const supportsReasoning = dm.supportsReasoning ?? false;
      const supportedEfforts = supportsReasoning ? (dm.supportedReasoningEfforts ?? []) : [];
      await client.upsertModel({
        providerId,
        modelKey: dm.model,
        label: dm.label || dm.model,
        enabled: true,
        catalogModelId: dm.catalogModelId ?? null,
        supportsVision: dm.supportsVision ?? false,
        supportsReasoning,
        supportedReasoningEfforts: supportedEfforts,
        reasoningEffort: dm.defaultReasoningEffort ?? supportedEfforts[supportedEfforts.length - 1] ?? "high",
        contextWindowTokens: dm.contextWindowTokens ?? 128_000,
        maxOutputTokens: dm.maxOutputTokens ?? 16_384,
        temperature: 0.2,
        fallbackModelIds: [],
        inputPricePerMtok: dm.inputPricePerMtok ?? 0,
        outputPricePerMtok: dm.outputPricePerMtok ?? 0,
        currency: "USD",
        visibility: "org_all"
      });
      await load();
      setActionNotice(`已发布模型「${dm.label || dm.model}」到组织目录`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveModelMetadata = async (input: ControlModelUpsertInput) => {
    if (!canWrite) return;
    setError(null);
    setActionNotice(null);
    try {
      const isEdit = Boolean(input.id);
      await client.upsertModel(input);
      setEditingModelId(null);
      await load();
      setActionNotice(
        isEdit
          ? `已更新模型「${input.label || input.modelKey}」参数`
          : `已发布模型「${input.label || input.modelKey}」到组织目录`
      );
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
    await modelBusy.run(m.id, async () => {
      setError(null);
      setActionNotice(null);
      try {
        await client.upsertModel({
          id: m.id,
          providerId: m.providerId,
          modelKey: m.modelKey,
          label: m.label,
          enabled: m.enabled,
          catalogModelId: m.catalogModelId ?? null,
          supportsVision: m.supportsVision,
          supportsReasoning: m.supportsReasoning,
          supportedReasoningEfforts: m.supportedReasoningEfforts,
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
        setActionNotice(`已更新模型「${m.label}」可见范围`);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleToggleModelEnabled = async (m: ControlModelSummary) => {
    if (!canWrite) return;
    await modelBusy.run(m.id, async () => {
      setError(null);
      setActionNotice(null);
      try {
        const nextEnabled = !m.enabled;
        await client.upsertModel({
          id: m.id,
          providerId: m.providerId,
          modelKey: m.modelKey,
          label: m.label,
          enabled: nextEnabled,
          catalogModelId: m.catalogModelId ?? null,
          supportsVision: m.supportsVision,
          supportsReasoning: m.supportsReasoning,
          supportedReasoningEfforts: m.supportedReasoningEfforts,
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
        setActionNotice(`已${nextEnabled ? "启用" : "停用"}模型「${m.label}」`);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleDeleteModel = async (modelId: string) => {
    if (!canWrite) return;
    const targetName = models.find((m) => m.id === modelId)?.label ?? modelId;
    await modelBusy.run(modelId, async () => {
      setError(null);
      setActionNotice(null);
      try {
        await client.deleteModel(modelId);
        setConfirmDeleteModelId((prev) => (prev === modelId ? null : prev));
        if (editingModelId === modelId) setEditingModelId(null);
        await load();
        setActionNotice(`已移除模型「${targetName}」`);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  return (
    <div className="space-y-4" data-testid="admin-providers-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="font-editorial text-xl font-semibold">供应商与模型目录</h1>
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            组织 API 密钥采用 AES-256-GCM 加密托管在中控 PostgreSQL，永不回传明文，亦不进入任何沙箱容器环境变量。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div
            className="flex items-center gap-1.5 rounded-xl px-2.5 py-1 text-[11px]"
            style={{ backgroundColor: "var(--bg-sidebar)", color: "var(--text-secondary)" }}
          >
            <Database className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
            <span>
              知名模型库: {catalogSyncStatus?.totalModels ?? catalogEntries.length} 个
              {catalogSyncStatus?.lastSyncedAt
                ? ` · 同步于 ${formatDateTime(catalogSyncStatus.lastSyncedAt)}`
                : " · 内置快照"}
            </span>
          </div>
          {canWrite && (
            <button
              type="button"
              disabled={syncingCatalog}
              onClick={() => void handleSyncCatalog()}
              className="flex items-center gap-1.5 rounded-xl bg-[var(--bg-elevated)] px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)] disabled:opacity-50"
              style={{ border: "1px solid var(--border-subtle)" }}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncingCatalog ? "animate-spin" : ""}`} />
              <span>{syncingCatalog ? "同步中..." : "同步模型库"}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void load()}
            className="flex items-center gap-1.5 rounded-xl bg-[var(--bg-elevated)] px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)]"
            style={{ border: "1px solid var(--border-subtle)" }}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </button>
          {canWrite && (
            <button
              type="button"
              data-testid="admin-providers-add-btn"
              aria-expanded={formOpen}
              aria-controls="admin-create-provider-form"
              onClick={() => setFormOpen((v) => !v)}
              className="flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-hover)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新增组织供应商</span>
            </button>
          )}
        </div>
      </div>

      {catalogNotice && (
        <div
          className="rounded-xl px-3 py-2 text-xs"
          style={{ backgroundColor: "var(--accent-soft)", color: "var(--text-primary)" }}
        >
          {catalogNotice}
        </div>
      )}

      {actionNotice && (
        <div
          role="status"
          data-testid="admin-providers-action-notice"
          className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
          style={{
            backgroundColor: "var(--status-success-bg)",
            color: "var(--status-success-fg)"
          }}
        >
          <span className="flex items-center gap-1.5">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>{actionNotice}</span>
          </span>
          <button
            type="button"
            aria-label="关闭操作提示"
            onClick={() => setActionNotice(null)}
            className="rounded p-0.5 hover:bg-black/10"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-500">
          {error}
        </div>
      )}

      {formOpen && canWrite && (
        <div id="admin-create-provider-form">
          <PanelCard title="添加组织级模型供应商">
          <form onSubmit={(e) => void handleCreateProvider(e)} className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                协议类型
              </label>
              <select
                aria-label="组织供应商协议类型"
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
                aria-label="组织供应商名称"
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
                aria-label="组织供应商 Base URL"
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
                  aria-label="组织供应商 API Key"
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
                  aria-label="组织供应商 API Key 环境变量"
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
                className="rounded-xl bg-[var(--accent)] px-4 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                {savingProvider ? "保存中..." : "保存供应商"}
              </button>
            </div>
          </form>
        </PanelCard>
        </div>
      )}

      {loading && providers.length === 0 ? (
        <PanelCard data-testid="admin-providers-loading">
          <div className="flex items-center justify-center gap-2 py-8 text-xs" style={{ color: "var(--text-muted)" }}>
            <RefreshCw className="h-3.5 w-3.5 animate-spin" />
            <span>正在加载组织供应商与模型目录...</span>
          </div>
        </PanelCard>
      ) : providers.length === 0 && !formOpen ? (
        <PanelCard data-testid="admin-providers-empty">
          <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
            <div
              className="flex h-10 w-10 items-center justify-center rounded-2xl"
              style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
            >
              <KeyRound className="h-5 w-5" />
            </div>
            <div className="max-w-md space-y-1">
              <div className="text-sm font-semibold">尚未配置任何组织供应商</div>
              <p className="text-xs leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                {canWrite
                  ? "配置组织级模型供应商后，可检测上游连通性、拉取模型列表并按全员或指定成员范围发布到工作台使用。"
                  : "当前组织尚未配置任何模型供应商，请联系组织管理员添加并发布可用模型。"}
              </p>
            </div>
            {canWrite && (
              <button
                type="button"
                data-testid="admin-providers-empty-add-btn"
                onClick={() => setFormOpen(true)}
                className="flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white hover:bg-[var(--accent-hover)]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>新增组织供应商</span>
              </button>
            )}
          </div>
        </PanelCard>
      ) : (
        <div className="space-y-3">
          {providers.map((prov) => {
          const isExp = expanded[prov.id] ?? true;
          const provModels = models.filter((m) => m.providerId === prov.id);
          const check = checkResults[prov.id];
          const discovered = discoveredByProvider[prov.id] ?? [];
          const provBusy = providerBusy.isBusy(prov.id);

          return (
            <PanelCard
              key={prov.id}
              data-testid={`admin-provider-card-${prov.id}`}
              actions={
                canWrite ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={provBusy}
                      onClick={() => void handleCheck(prov.id)}
                      className="flex items-center gap-1 rounded-lg bg-[var(--bg-sidebar)] px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    >
                      <Zap className="h-3 w-3" />
                      <span>测速</span>
                    </button>
                    <button
                      type="button"
                      disabled={provBusy}
                      onClick={() => void handleFetchModels(prov.id)}
                      className="rounded-lg bg-[var(--bg-sidebar)] px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    >
                      拉取模型
                    </button>
                    <InlineConfirmAction
                      confirming={confirmDeleteProviderId === prov.id}
                      busy={provBusy}
                      triggerAriaLabel={`删除供应商 ${prov.name}`}
                      triggerIcon={<Trash2 className="h-3.5 w-3.5" />}
                      triggerClassName="rounded-lg bg-red-500/10 p-1.5 text-red-500 hover:bg-red-500/20 disabled:opacity-50"
                      confirmLabel="确认删除"
                      confirmAriaLabel={`确认删除供应商 ${prov.name}`}
                      confirmIcon={<Trash2 className="h-3 w-3" />}
                      testId={`provider-delete-confirm-${prov.id}`}
                      onRequestConfirm={() => setConfirmDeleteProviderId(prov.id)}
                      onConfirm={() => void handleDeleteProvider(prov.id)}
                      onCancel={() => setConfirmDeleteProviderId(null)}
                    />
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
                <StatusBadge tone="neutral" label={formatProviderTypeLabel(prov.type)} />
                {prov.apiKeyMasked && <StatusBadge tone="accent" label={prov.apiKeyMasked} />}
                {prov.apiKeyEnv && <StatusBadge tone="neutral" label={`环境变量:${prov.apiKeyEnv}`} />}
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
                              onClick={() => void handlePublishDiscoveredModel(prov.id, dm)}
                              className="flex items-center gap-1 rounded-lg bg-[var(--bg-elevated)] px-2 py-1 text-[11px] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                              style={{ border: "1px solid var(--border-subtle)" }}
                            >
                              {exists ? <Check className="h-3 w-3 text-green-600" /> : <Plus className="h-3 w-3" />}
                              <span>{dm.label || dm.model}</span>
                              {dm.contextWindowTokens && (
                                <span className="font-code opacity-70">
                                  {Math.round(dm.contextWindowTokens / 1000)}K
                                </span>
                              )}
                              {dm.supportsVision && <span className="opacity-70">· 读图</span>}
                              {dm.supportsReasoning && <span className="opacity-70">· 推理</span>}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {provModels.length > 0 && (
                    <div className="space-y-2">
                      {provModels.map((m) => {
                        const isEditing = editingModelId === m.id;
                        const modBusy = modelBusy.isBusy(m.id);
                        return (
                          <div
                            key={m.id}
                            data-testid={`admin-model-row-${m.id}`}
                            className="space-y-2 rounded-xl px-3 py-2 text-xs"
                            style={{ backgroundColor: "var(--bg-sidebar)" }}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="min-w-0 space-y-1">
                                <div className="flex flex-wrap items-center gap-2 font-medium">
                                  <span>{m.label}</span>
                                  <span className="font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
                                    {m.modelKey}
                                  </span>
                                  <StatusBadge
                                    tone={m.enabled ? "success" : "neutral"}
                                    label={m.enabled ? "已启用" : "已停用"}
                                  />
                                  <StatusBadge
                                    tone={m.supportsVision ? "accent" : "neutral"}
                                    label={m.supportsVision ? "支持读图" : "纯文本"}
                                  />
                                  <StatusBadge
                                    tone="neutral"
                                    label={`上下文 ${Math.round(m.contextWindowTokens / 1000)}K`}
                                  />
                                  {m.supportsReasoning && (
                                    <StatusBadge
                                      tone="accent"
                                      label={`推理：${formatReasoningEffortLabel(m.reasoningEffort)} (${
                                        (m.supportedReasoningEfforts ?? []).length > 0
                                          ? (m.supportedReasoningEfforts ?? [])
                                              .map((eff) => formatReasoningEffortLabel(eff))
                                              .join("/")
                                          : "默认"
                                      })`}
                                    />
                                  )}
                                </div>
                                <div className="font-code text-[11px]" style={{ color: "var(--text-secondary)" }}>
                                  定价 ${m.inputPricePerMtok}/Mtok（输入）· ${m.outputPricePerMtok}/Mtok（输出）· 输出上限{" "}
                                  {Math.round(m.maxOutputTokens / 1000)}K · 可见性：{formatModelVisibilityLabel(m.visibility)}
                                  {m.catalogModelId ? ` · 关联：${m.catalogModelId}` : ""}
                                </div>
                              </div>

                              <div className="flex flex-wrap items-center gap-2">
                                {canWrite && (
                                  <>
                                    <button
                                      type="button"
                                      disabled={modBusy}
                                      onClick={() => setEditingModelId(isEditing ? null : m.id)}
                                      className="flex items-center gap-1 rounded-lg bg-[var(--bg-elevated)] px-2 py-1 text-[11px] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                                    >
                                      <Pencil className="h-3 w-3" />
                                      <span>{isEditing ? "收起编辑" : "编辑参数"}</span>
                                    </button>
                                    <select
                                      aria-label={`${m.modelKey} 可见范围`}
                                      disabled={modBusy}
                                      value={m.visibility}
                                      onChange={(e) =>
                                        void handleUpdateModelVisibility(m, e.target.value as ModelVisibility)
                                      }
                                      className="rounded-lg px-2 py-1 text-[11px] outline-none disabled:opacity-50"
                                      style={{ backgroundColor: "var(--bg-elevated)" }}
                                    >
                                      <option value="org_all">全员可见</option>
                                      <option value="selected_users">指定成员可见</option>
                                    </select>

                                    {m.visibility === "selected_users" && (
                                      <select
                                        multiple
                                        aria-label={`${m.modelKey} 授权成员`}
                                        disabled={modBusy}
                                        value={m.grantedUserIds ?? []}
                                        onChange={(e) => {
                                          const selected = Array.from(e.target.selectedOptions).map(
                                            (opt) => opt.value
                                          );
                                          void handleUpdateModelVisibility(m, "selected_users", selected);
                                        }}
                                        className="h-14 rounded-lg px-2 py-1 text-[11px] outline-none disabled:opacity-50"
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
                                      disabled={modBusy}
                                      onClick={() => void handleToggleModelEnabled(m)}
                                      className="rounded-lg bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                                    >
                                      {m.enabled ? "停用" : "启用"}
                                    </button>
                                    <InlineConfirmAction
                                      confirming={confirmDeleteModelId === m.id}
                                      busy={modBusy}
                                      triggerLabel="移除"
                                      triggerAriaLabel={`移除模型 ${m.label}`}
                                      triggerClassName="whitespace-nowrap rounded-lg bg-red-500/10 px-2 py-1 text-[11px] text-red-500 hover:bg-red-500/20 disabled:opacity-50"
                                      confirmLabel="确认删除"
                                      confirmAriaLabel={`确认删除模型 ${m.label}`}
                                      confirmIcon={<Trash2 className="h-3 w-3" />}
                                      testId={`model-delete-confirm-${m.id}`}
                                      onRequestConfirm={() => setConfirmDeleteModelId(m.id)}
                                      onConfirm={() => void handleDeleteModel(m.id)}
                                      onCancel={() => setConfirmDeleteModelId(null)}
                                    />
                                  </>
                                )}
                              </div>
                            </div>

                            {isEditing && canWrite && (
                              <ModelMetadataEditor
                                mode="edit"
                                providerId={prov.id}
                                providerType={prov.type}
                                catalog={catalogEntries}
                                initialValue={{
                                  id: m.id,
                                  providerId: m.providerId,
                                  modelKey: m.modelKey,
                                  label: m.label,
                                  enabled: m.enabled,
                                  catalogModelId: m.catalogModelId ?? null,
                                  supportsVision: m.supportsVision,
                                  supportsReasoning: m.supportsReasoning,
                                  supportedReasoningEfforts: m.supportedReasoningEfforts,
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
                                }}
                                onSubmit={handleSaveModelMetadata}
                                onCancel={() => setEditingModelId(null)}
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {canWrite && (
                    <ModelMetadataEditor
                      mode="create"
                      providerId={prov.id}
                      providerType={prov.type}
                      catalog={catalogEntries}
                      onSubmit={handleSaveModelMetadata}
                    />
                  )}
                </div>
              )}
            </PanelCard>
          );
        })}
        </div>
      )}
    </div>
  );
};
