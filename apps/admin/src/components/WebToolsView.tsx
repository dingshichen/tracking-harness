import React, { useEffect, useMemo, useState } from "react";
import {
  Activity,
  CheckCircle2,
  Globe,
  KeyRound,
  Link2,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Trash2,
  X
} from "lucide-react";
import {
  DEFAULT_ORG_WEB_TOOLS_SETTINGS,
  WEB_TOOLS_PROVIDER_CATALOG,
  type ControlProviderSummary,
  type OrgWebToolsSettings,
  type WebToolCredentialSource,
  type WebToolProviderCheckResult,
  type WebToolProviderSummary,
  type WebToolUsageLogRecord,
  type WebToolUsageStats,
  type WebToolsProviderType
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import {
  formatWebToolCredentialSourceLabel,
  formatWebToolLogStatusLabel,
  formatWebToolNameLabel,
  formatWebToolProviderTypeLabel
} from "../utils/labels.js";
import {
  formatDateTime,
  formatUsd,
  InlineConfirmAction,
  PanelCard,
  StatCard,
  StatusBadge,
  useBusyGuard
} from "./AdminPrimitives.js";

function parseLineOrCommaList(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
}

function normalizeConfigSnapshot(cfg: OrgWebToolsSettings) {
  return {
    enabled: cfg.enabled,
    searchEnabled: cfg.searchEnabled,
    fetchEnabled: cfg.fetchEnabled,
    defaultSearchProviderId: cfg.defaultSearchProviderId ?? null,
    defaultFetchProviderId: cfg.defaultFetchProviderId ?? null,
    fallbackSearchProviderIds: [...cfg.fallbackSearchProviderIds],
    fallbackFetchProviderIds: [...cfg.fallbackFetchProviderIds],
    defaultSearchCount: cfg.defaultSearchCount,
    defaultLocalization: cfg.defaultLocalization ?? "",
    maxFetchContentChars: cfg.maxFetchContentChars,
    timeoutMs: cfg.timeoutMs,
    allowDomainPatterns: [...cfg.allowDomainPatterns],
    denyDomainPatterns: [...cfg.denyDomainPatterns]
  };
}

/**
 * 组织级联网工具统一配置与多供应商治理控制台视图：
 * 1) 统一总开关、搜索/抓取路由与域名安全策略；
 * 2) 多供应商配置（首期支持 DeepSeek，预留多供应商适配扩展，支持复用组织 DeepSeek 密钥）；
 * 3) 调用汇总统计与近期审计明细。
 * @author ding.shichen
 */
export const WebToolsView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
}> = ({ client, canWrite }) => {
  const [config, setConfig] = useState<OrgWebToolsSettings>(DEFAULT_ORG_WEB_TOOLS_SETTINGS);
  const [savedConfig, setSavedConfig] = useState<OrgWebToolsSettings>(DEFAULT_ORG_WEB_TOOLS_SETTINGS);
  const [providers, setProviders] = useState<WebToolProviderSummary[]>([]);
  const [llmProviders, setLlmProviders] = useState<ControlProviderSummary[]>([]);
  const [usageStats, setUsageStats] = useState<WebToolUsageStats | null>(null);
  const [usageLogs, setUsageLogs] = useState<WebToolUsageLogRecord[]>([]);
  const [usageRange, setUsageRange] = useState<"today" | "7d" | "30d">("30d");

  const [allowDomainsInput, setAllowDomainsInput] = useState("");
  const [denyDomainsInput, setDenyDomainsInput] = useState("");

  const [loading, setLoading] = useState(true);
  const [savingConfig, setSavingConfig] = useState(false);
  const [configNotice, setConfigNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [pName, setPName] = useState("");
  const [pType, setPType] = useState<WebToolsProviderType>("deepseek");
  const [pBaseUrl, setPBaseUrl] = useState("https://api.deepseek.com");
  const [pCredSource, setPCredSource] = useState<WebToolCredentialSource>("direct");
  const [pLinkedId, setPLinkedId] = useState("");
  const [pApiKey, setPApiKey] = useState("");
  const [pApiKeyEnv, setPApiKeyEnv] = useState("");
  const [pEnabled, setPEnabled] = useState(true);
  const [pRemark, setPRemark] = useState("");
  const [submittingProvider, setSubmittingProvider] = useState(false);

  const [checkResults, setCheckResults] = useState<Record<string, WebToolProviderCheckResult>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const { isBusy, run } = useBusyGuard();

  const applyConfigToForm = (cfg: OrgWebToolsSettings) => {
    setConfig(cfg);
    setSavedConfig(cfg);
    setAllowDomainsInput(cfg.allowDomainPatterns.join(", "));
    setDenyDomainsInput(cfg.denyDomainPatterns.join(", "));
  };

  const loadAll = async (rangeOverride = usageRange) => {
    setLoading(true);
    setError(null);
    try {
      const [cfg, provs, llmProvs, usage] = await Promise.all([
        client.getWebToolsConfig(),
        client.listWebToolProviders(),
        client.listProviders().catch(() => [] as ControlProviderSummary[]),
        client.getWebToolUsage({ range: rangeOverride, limit: 30 })
      ]);
      applyConfigToForm(cfg);
      setProviders(provs);
      setLlmProviders(llmProvs);
      setUsageStats(usage.stats);
      setUsageLogs(usage.logs);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!formOpen || !canWrite || submittingProvider) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        resetProviderForm();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [formOpen, canWrite, submittingProvider]);

  const handleRangeChange = async (nextRange: "today" | "7d" | "30d") => {
    setUsageRange(nextRange);
    try {
      const usage = await client.getWebToolUsage({ range: nextRange, limit: 30 });
      setUsageStats(usage.stats);
      setUsageLogs(usage.logs);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const draftConfig = useMemo<OrgWebToolsSettings>(
    () => ({
      ...config,
      allowDomainPatterns: parseLineOrCommaList(allowDomainsInput),
      denyDomainPatterns: parseLineOrCommaList(denyDomainsInput)
    }),
    [config, allowDomainsInput, denyDomainsInput]
  );

  const isConfigDirty = useMemo(
    () =>
      JSON.stringify(normalizeConfigSnapshot(draftConfig)) !==
      JSON.stringify(normalizeConfigSnapshot(savedConfig)),
    [draftConfig, savedConfig]
  );

  const enabledSearchProviders = useMemo(
    () =>
      providers.filter((p) => {
        if (!p.enabled) return false;
        const meta = WEB_TOOLS_PROVIDER_CATALOG.find((c) => c.type === p.type);
        return Boolean(meta?.implemented && meta.supportsSearch);
      }),
    [providers]
  );

  const enabledFetchProviders = useMemo(
    () =>
      providers.filter((p) => {
        if (!p.enabled) return false;
        const meta = WEB_TOOLS_PROVIDER_CATALOG.find((c) => c.type === p.type);
        return Boolean(meta?.implemented && meta.supportsFetch);
      }),
    [providers]
  );

  const linkableLlmProviders = useMemo(
    () => llmProviders.filter((p) => p.type === pType && p.enabled && p.hasApiKey),
    [llmProviders, pType]
  );

  const resetProviderForm = () => {
    setFormOpen(false);
    setEditingId(null);
    setPName("");
    setPType("deepseek");
    setPBaseUrl("https://api.deepseek.com");
    setPCredSource("direct");
    setPLinkedId("");
    setPApiKey("");
    setPApiKeyEnv("");
    setPEnabled(true);
    setPRemark("");
  };

  const openCreateForm = () => {
    const defaultLink = llmProviders.find((p) => p.type === "deepseek" && p.enabled && p.hasApiKey);
    setEditingId(null);
    setPName("DeepSeek 官方联网搜索");
    setPType("deepseek");
    setPBaseUrl("https://api.deepseek.com");
    setPCredSource(defaultLink ? "linked_llm_provider" : "direct");
    setPLinkedId(defaultLink?.id ?? "");
    setPApiKey("");
    setPApiKeyEnv("DEEPSEEK_API_KEY");
    setPEnabled(true);
    setPRemark("");
    setFormOpen(true);
  };

  const openEditForm = (item: WebToolProviderSummary) => {
    setEditingId(item.id);
    setPName(item.name);
    setPType(item.type);
    setPBaseUrl(item.baseUrl ?? "https://api.deepseek.com");
    setPCredSource(item.credentialSource);
    setPLinkedId(item.linkedLlmProviderId ?? "");
    setPApiKey("");
    setPApiKeyEnv(item.apiKeyEnv ?? "");
    setPEnabled(item.enabled);
    setPRemark(item.remark ?? "");
    setFormOpen(true);
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite) return;
    setSavingConfig(true);
    setConfigNotice(null);
    setError(null);
    try {
      const updated = await client.updateWebToolsConfig(draftConfig);
      applyConfigToForm(updated);
      setConfigNotice("组织联网工具策略已保存并同步下发至工作区运行时。");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSubmitProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite) return;
    setSubmittingProvider(true);
    setError(null);
    try {
      const payload = {
        name: pName.trim(),
        type: pType,
        baseUrl: pBaseUrl.trim() || undefined,
        credentialSource: pCredSource,
        linkedLlmProviderId: pCredSource === "linked_llm_provider" ? pLinkedId || null : null,
        apiKey: pCredSource === "direct" && pApiKey.trim() ? pApiKey.trim() : undefined,
        apiKeyEnv: pCredSource === "env" ? pApiKeyEnv.trim() : undefined,
        enabled: pEnabled,
        remark: pRemark.trim() || undefined
      };

      if (editingId) {
        await client.updateWebToolProvider(editingId, payload);
      } else {
        const created = await client.createWebToolProvider(payload);
        // 若组织尚未绑定默认搜索/抓取供应商且新建项已启用，自动补全绑定方便即开即用
        if (created.enabled && (!savedConfig.defaultSearchProviderId || !savedConfig.defaultFetchProviderId)) {
          const nextPatch: Partial<OrgWebToolsSettings> = {};
          if (!savedConfig.defaultSearchProviderId) nextPatch.defaultSearchProviderId = created.id;
          if (!savedConfig.defaultFetchProviderId) nextPatch.defaultFetchProviderId = created.id;
          const nextCfg = await client.updateWebToolsConfig(nextPatch);
          applyConfigToForm(nextCfg);
        }
      }
      resetProviderForm();
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingProvider(false);
    }
  };

  const handleCheckProvider = (providerId: string) =>
    run(`check:${providerId}`, async () => {
      setError(null);
      try {
        const res = await client.checkWebToolProvider(providerId);
        setCheckResults((prev) => ({ ...prev, [providerId]: res }));
        await loadAll();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });

  const handleToggleProvider = (item: WebToolProviderSummary) =>
    run(`toggle:${item.id}`, async () => {
      if (!canWrite) return;
      setError(null);
      try {
        await client.updateWebToolProvider(item.id, { enabled: !item.enabled });
        await loadAll();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });

  const handleDeleteProvider = (providerId: string) =>
    run(`delete:${providerId}`, async () => {
      if (!canWrite) return;
      setError(null);
      try {
        await client.deleteWebToolProvider(providerId);
        setConfirmDeleteId(null);
        await loadAll();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });

  const selectedCatalogMeta = WEB_TOOLS_PROVIDER_CATALOG.find((c) => c.type === pType);

  return (
    <div className="space-y-4" data-testid="web-tools-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold">
            <Globe className="h-5 w-5" style={{ color: "var(--accent)" }} />
            <span>联网工具配置</span>
          </h1>
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            由中控统一托管 API Key、路由供应商与安全策略，Web 与桌面端共用中控代理通道执行网页搜索与抓取。
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadAll()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)]"
          style={{ border: "1px solid var(--border-subtle)" }}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>刷新</span>
        </button>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-xl px-3 py-2 text-xs"
          style={{
            backgroundColor: "var(--status-danger-bg)",
            color: "var(--status-danger-fg)",
            border: "1px solid var(--status-danger-fg)"
          }}
        >
          {error}
        </div>
      )}

      {configNotice && (
        <div
          className="flex items-center gap-2 rounded-xl px-3 py-2 text-xs"
          style={{
            backgroundColor: "var(--status-success-bg)",
            color: "var(--status-success-fg)"
          }}
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>{configNotice}</span>
        </div>
      )}

      {/* 1. 组织总控与路由策略 */}
      <PanelCard
        title="组织联网策略与路由"
        subtitle="控制是否向工作区下发网页搜索（web_search）与网页抓取（web_fetch）能力，并指定默认及故障回退供应商"
      >
        <form onSubmit={(e) => void handleSaveConfig(e)} className="space-y-4">
          <div className="grid gap-3 md:grid-cols-3">
            <label
              className={`flex items-center justify-between rounded-xl px-3 py-2.5 text-xs ${
                canWrite ? "cursor-pointer" : "cursor-default opacity-75"
              }`}
              style={{ border: "1px solid var(--border-subtle)" }}
            >
              <div>
                <div className="font-medium">启用组织联网工具</div>
                <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  关闭后所有工作区均不挂载联网工具
                </div>
              </div>
              <input
                type="checkbox"
                checked={config.enabled}
                disabled={!canWrite}
                onChange={(e) => {
                  setConfigNotice(null);
                  setConfig((p) => ({ ...p, enabled: e.target.checked }));
                }}
              />
            </label>

            <label
              className={`flex items-center justify-between rounded-xl px-3 py-2.5 text-xs ${
                canWrite ? "cursor-pointer" : "cursor-default opacity-75"
              }`}
              style={{ border: "1px solid var(--border-subtle)" }}
            >
              <div>
                <div className="font-medium">开放网页搜索</div>
                <div className="font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
                  web_search
                </div>
              </div>
              <input
                type="checkbox"
                checked={config.searchEnabled}
                disabled={!canWrite || !config.enabled}
                onChange={(e) => {
                  setConfigNotice(null);
                  setConfig((p) => ({ ...p, searchEnabled: e.target.checked }));
                }}
              />
            </label>

            <label
              className={`flex items-center justify-between rounded-xl px-3 py-2.5 text-xs ${
                canWrite ? "cursor-pointer" : "cursor-default opacity-75"
              }`}
              style={{ border: "1px solid var(--border-subtle)" }}
            >
              <div>
                <div className="font-medium">开放网页抓取</div>
                <div className="font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
                  web_fetch
                </div>
              </div>
              <input
                type="checkbox"
                checked={config.fetchEnabled}
                disabled={!canWrite || !config.enabled}
                onChange={(e) => {
                  setConfigNotice(null);
                  setConfig((p) => ({ ...p, fetchEnabled: e.target.checked }));
                }}
              />
            </label>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            <label className="space-y-1 text-xs">
              <span className="font-medium">默认搜索供应商</span>
              <select
                value={config.defaultSearchProviderId ?? ""}
                disabled={!canWrite}
                onChange={(e) => {
                  setConfigNotice(null);
                  setConfig((p) => ({
                    ...p,
                    defaultSearchProviderId: e.target.value || null
                  }));
                }}
                className="w-full rounded-xl px-3 py-2 text-xs"
                style={{
                  backgroundColor: "var(--bg-composer)",
                  border: "1px solid var(--border-subtle)"
                }}
              >
                <option value="">未绑定（请先添加并启用供应商）</option>
                {enabledSearchProviders.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}（{formatWebToolProviderTypeLabel(p.type)}）
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1 text-xs">
              <span className="font-medium">默认抓取供应商</span>
              <select
                value={config.defaultFetchProviderId ?? ""}
                disabled={!canWrite}
                onChange={(e) => {
                  setConfigNotice(null);
                  setConfig((p) => ({
                    ...p,
                    defaultFetchProviderId: e.target.value || null
                  }));
                }}
                className="w-full rounded-xl px-3 py-2 text-xs"
                style={{
                  backgroundColor: "var(--bg-composer)",
                  border: "1px solid var(--border-subtle)"
                }}
              >
                <option value="">未绑定（请先添加并启用供应商）</option>
                {enabledFetchProviders.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}（{formatWebToolProviderTypeLabel(p.type)}）
                  </option>
                ))}
              </select>
            </label>
          </div>

          {(enabledSearchProviders.length > 1 || enabledFetchProviders.length > 1) && (
            <div className="grid gap-3 md:grid-cols-2">
              <div className="space-y-1.5 text-xs">
                <div className="font-medium">搜索故障回退供应商（可选，按主供应商失效时顺序尝试）</div>
                <div className="flex flex-wrap gap-2">
                  {enabledSearchProviders
                    .filter((p) => p.id !== config.defaultSearchProviderId)
                    .map((p) => {
                      const checked = config.fallbackSearchProviderIds.includes(p.id);
                      return (
                        <label
                          key={p.id}
                          className={`inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1 text-[11px] ${
                            canWrite ? "cursor-pointer" : "cursor-default opacity-75"
                          }`}
                          style={{
                            backgroundColor: checked ? "var(--accent-soft)" : "var(--bg-composer)",
                            border: checked ? "1px solid var(--accent)" : "1px solid var(--border-subtle)"
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={!canWrite}
                            onChange={(e) => {
                              setConfigNotice(null);
                              setConfig((prev) => ({
                                ...prev,
                                fallbackSearchProviderIds: e.target.checked
                                  ? [...prev.fallbackSearchProviderIds, p.id]
                                  : prev.fallbackSearchProviderIds.filter((id) => id !== p.id)
                              }));
                            }}
                          />
                          <span>{p.name}</span>
                        </label>
                      );
                    })}
                </div>
              </div>

              <div className="space-y-1.5 text-xs">
                <div className="font-medium">抓取故障回退供应商（可选，按主供应商失效时顺序尝试）</div>
                <div className="flex flex-wrap gap-2">
                  {enabledFetchProviders
                    .filter((p) => p.id !== config.defaultFetchProviderId)
                    .map((p) => {
                      const checked = config.fallbackFetchProviderIds.includes(p.id);
                      return (
                        <label
                          key={p.id}
                          className={`inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1 text-[11px] ${
                            canWrite ? "cursor-pointer" : "cursor-default opacity-75"
                          }`}
                          style={{
                            backgroundColor: checked ? "var(--accent-soft)" : "var(--bg-composer)",
                            border: checked ? "1px solid var(--accent)" : "1px solid var(--border-subtle)"
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={!canWrite}
                            onChange={(e) => {
                              setConfigNotice(null);
                              setConfig((prev) => ({
                                ...prev,
                                fallbackFetchProviderIds: e.target.checked
                                  ? [...prev.fallbackFetchProviderIds, p.id]
                                  : prev.fallbackFetchProviderIds.filter((id) => id !== p.id)
                              }));
                            }}
                          />
                          <span>{p.name}</span>
                        </label>
                      );
                    })}
                </div>
              </div>
            </div>
          )}

          <div className="grid gap-3 md:grid-cols-4">
            <label className="space-y-1 text-xs">
              <span className="font-medium">默认返回条数</span>
              <input
                type="number"
                min={1}
                max={50}
                value={config.defaultSearchCount}
                disabled={!canWrite}
                onChange={(e) => {
                  setConfigNotice(null);
                  setConfig((p) => ({
                    ...p,
                    defaultSearchCount: Math.min(50, Math.max(1, Number(e.target.value) || 10))
                  }));
                }}
                className="w-full rounded-xl px-3 py-2 text-xs"
                style={{
                  backgroundColor: "var(--bg-composer)",
                  border: "1px solid var(--border-subtle)"
                }}
              />
            </label>

            <label className="space-y-1 text-xs">
              <span className="font-medium">默认本地化地区/IP</span>
              <input
                type="text"
                value={config.defaultLocalization}
                disabled={!canWrite}
                placeholder="可选，留空按默认"
                onChange={(e) => {
                  setConfigNotice(null);
                  setConfig((p) => ({ ...p, defaultLocalization: e.target.value }));
                }}
                className="w-full rounded-xl px-3 py-2 text-xs"
                style={{
                  backgroundColor: "var(--bg-composer)",
                  border: "1px solid var(--border-subtle)"
                }}
              />
            </label>

            <label className="space-y-1 text-xs">
              <span className="font-medium">单页最大返回字符数</span>
              <input
                type="number"
                min={1000}
                max={200000}
                step={1000}
                value={config.maxFetchContentChars}
                disabled={!canWrite}
                onChange={(e) => {
                  setConfigNotice(null);
                  setConfig((p) => ({
                    ...p,
                    maxFetchContentChars: Math.min(
                      200000,
                      Math.max(1000, Number(e.target.value) || 40000)
                    )
                  }));
                }}
                className="w-full rounded-xl px-3 py-2 text-xs"
                style={{
                  backgroundColor: "var(--bg-composer)",
                  border: "1px solid var(--border-subtle)"
                }}
              />
            </label>

            <label className="space-y-1 text-xs">
              <span className="font-medium">请求超时（毫秒）</span>
              <input
                type="number"
                min={2000}
                max={120000}
                step={1000}
                value={config.timeoutMs}
                disabled={!canWrite}
                onChange={(e) => {
                  setConfigNotice(null);
                  setConfig((p) => ({
                    ...p,
                    timeoutMs: Math.min(120000, Math.max(2000, Number(e.target.value) || 20000))
                  }));
                }}
                className="w-full rounded-xl px-3 py-2 text-xs"
                style={{
                  backgroundColor: "var(--bg-composer)",
                  border: "1px solid var(--border-subtle)"
                }}
              />
            </label>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            <label className="space-y-1 text-xs">
              <span className="font-medium">允许抓取域名白名单（可选，逗号或换行分隔）</span>
              <input
                type="text"
                value={allowDomainsInput}
                disabled={!canWrite}
                placeholder="例如：*.deepseek.com, docs.github.com（留空不限制）"
                onChange={(e) => {
                  setConfigNotice(null);
                  setAllowDomainsInput(e.target.value);
                }}
                className="font-code w-full rounded-xl px-3 py-2 text-xs"
                style={{
                  backgroundColor: "var(--bg-composer)",
                  border: "1px solid var(--border-subtle)"
                }}
              />
            </label>

            <label className="space-y-1 text-xs">
              <span className="font-medium">禁止抓取域名黑名单（黑名单优先，内置自动拦截内网与元数据地址）</span>
              <input
                type="text"
                value={denyDomainsInput}
                disabled={!canWrite}
                placeholder="例如：*.internal.corp, blocked-site.com"
                onChange={(e) => {
                  setConfigNotice(null);
                  setDenyDomainsInput(e.target.value);
                }}
                className="font-code w-full rounded-xl px-3 py-2 text-xs"
                style={{
                  backgroundColor: "var(--bg-composer)",
                  border: "1px solid var(--border-subtle)"
                }}
              />
            </label>
          </div>

          {canWrite && (
            <div className="flex items-center justify-end gap-2 pt-1">
              {isConfigDirty && (
                <button
                  type="button"
                  onClick={() => {
                    applyConfigToForm(savedConfig);
                    setConfigNotice(null);
                  }}
                  className="inline-flex items-center gap-1 rounded-xl px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)]"
                  style={{ border: "1px solid var(--border-subtle)" }}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>放弃更改</span>
                </button>
              )}
              <button
                type="submit"
                disabled={savingConfig || !isConfigDirty}
                data-testid="save-web-tools-config-btn"
                className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                style={{ backgroundColor: "var(--accent)" }}
              >
                {savingConfig ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                <span>保存配置</span>
              </button>
            </div>
          )}
        </form>
      </PanelCard>

      {/* 2. 联网供应商配置 */}
      <PanelCard
        title="联网供应商管理"
        subtitle="支持独立加密存储 Key、服务端环境变量或一键复用组织 DeepSeek 模型供应商密钥"
        actions={
          canWrite ? (
            <button
              type="button"
              onClick={openCreateForm}
              aria-expanded={formOpen && !editingId}
              data-testid="add-web-tool-provider-btn"
              className="inline-flex items-center gap-1 rounded-xl px-3 py-1.5 text-xs font-medium text-white"
              style={{ backgroundColor: "var(--accent)" }}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新增联网供应商</span>
            </button>
          ) : undefined
        }
      >
        {formOpen && canWrite && (
          <form
            data-testid="web-tool-provider-form"
            onSubmit={(e) => void handleSubmitProvider(e)}
            className="mb-4 space-y-3 rounded-xl p-3.5"
            style={{
              backgroundColor: "var(--bg-sidebar)",
              border: "1px solid var(--border-subtle)"
            }}
          >
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold">
                {editingId ? "编辑联网供应商" : "添加联网供应商"}
              </div>
              <button
                type="button"
                onClick={resetProviderForm}
                aria-label="关闭表单"
                title="关闭表单"
                className="rounded-lg p-1 hover:bg-[var(--bg-hover)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="grid gap-3 md:grid-cols-3">
              <label className="space-y-1 text-xs">
                <span className="font-medium">供应商适配器类型</span>
                <select
                  value={pType}
                  onChange={(e) => {
                    const nextType = e.target.value as WebToolsProviderType;
                    const meta = WEB_TOOLS_PROVIDER_CATALOG.find((c) => c.type === nextType);
                    setPType(nextType);
                    if (meta?.defaultBaseUrl) {
                      setPBaseUrl(meta.defaultBaseUrl);
                    }
                  }}
                  className="w-full rounded-xl px-3 py-2 text-xs"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    border: "1px solid var(--border-subtle)"
                  }}
                >
                  {WEB_TOOLS_PROVIDER_CATALOG.map((item) => (
                    <option key={item.type} value={item.type} disabled={!item.implemented}>
                      {item.label}
                      {item.implemented ? "" : "（即将支持）"}
                    </option>
                  ))}
                </select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="font-medium">展示名称</span>
                <input
                  type="text"
                  required
                  value={pName}
                  onChange={(e) => setPName(e.target.value)}
                  placeholder="例如：DeepSeek 官方联网搜索"
                  className="w-full rounded-xl px-3 py-2 text-xs"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    border: "1px solid var(--border-subtle)"
                  }}
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="font-medium">接口 Base URL</span>
                <input
                  type="text"
                  value={pBaseUrl}
                  onChange={(e) => setPBaseUrl(e.target.value)}
                  placeholder={selectedCatalogMeta?.defaultBaseUrl || "https://api.deepseek.com"}
                  className="font-code w-full rounded-xl px-3 py-2 text-xs"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    border: "1px solid var(--border-subtle)"
                  }}
                />
              </label>
            </div>

            {selectedCatalogMeta && (
              <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                {selectedCatalogMeta.description}
              </p>
            )}

            <div className="space-y-2">
              <div className="text-xs font-medium">凭据来源</div>
              <div className="flex flex-wrap gap-2">
                {(["linked_llm_provider", "direct", "env"] as WebToolCredentialSource[]).map((src) => {
                  const disabled =
                    src === "linked_llm_provider" && !selectedCatalogMeta?.supportsLinkedLlmProvider;
                  return (
                    <button
                      key={src}
                      type="button"
                      disabled={disabled}
                      onClick={() => setPCredSource(src)}
                      className="inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs disabled:opacity-40"
                      style={{
                        backgroundColor:
                          pCredSource === src ? "var(--accent-soft)" : "var(--bg-elevated)",
                        color: pCredSource === src ? "var(--accent)" : "var(--text-secondary)",
                        border:
                          pCredSource === src
                            ? "1px solid var(--accent)"
                            : "1px solid var(--border-subtle)"
                      }}
                    >
                      {src === "linked_llm_provider" ? (
                        <Link2 className="h-3.5 w-3.5" />
                      ) : (
                        <KeyRound className="h-3.5 w-3.5" />
                      )}
                      <span>{formatWebToolCredentialSourceLabel(src)}</span>
                    </button>
                  );
                })}
              </div>

              {pCredSource === "linked_llm_provider" && (
                <div className="space-y-1 text-xs">
                  <select
                    value={pLinkedId}
                    onChange={(e) => setPLinkedId(e.target.value)}
                    className="w-full rounded-xl px-3 py-2 text-xs"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      border: "1px solid var(--border-subtle)"
                    }}
                  >
                    <option value="">请选择已配置的组织 {formatWebToolProviderTypeLabel(pType)} 供应商</option>
                    {linkableLlmProviders.map((lp) => (
                      <option key={lp.id} value={lp.id}>
                        {lp.name}（{lp.apiKeyMasked ?? lp.apiKeyEnv ?? "已配置"}）
                      </option>
                    ))}
                  </select>
                  {linkableLlmProviders.length === 0 && (
                    <p className="text-[11px]" style={{ color: "var(--status-warn-fg)" }}>
                      当前组织尚未添加已启用的 {formatWebToolProviderTypeLabel(pType)} 模型供应商，可切换为「独立托管密钥」直接填写 API Key。
                    </p>
                  )}
                </div>
              )}

              {pCredSource === "direct" && (
                <input
                  type="password"
                  value={pApiKey}
                  onChange={(e) => setPApiKey(e.target.value)}
                  placeholder={editingId ? "留空保留现有加密密钥，填写则覆盖更新" : "输入 sk-... API Key"}
                  className="font-code w-full rounded-xl px-3 py-2 text-xs"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    border: "1px solid var(--border-subtle)"
                  }}
                />
              )}

              {pCredSource === "env" && (
                <input
                  type="text"
                  value={pApiKeyEnv}
                  onChange={(e) => setPApiKeyEnv(e.target.value)}
                  placeholder="例如：DEEPSEEK_API_KEY"
                  className="font-code w-full rounded-xl px-3 py-2 text-xs"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    border: "1px solid var(--border-subtle)"
                  }}
                />
              )}
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              <label className="space-y-1 text-xs">
                <span className="font-medium">备注（可选）</span>
                <input
                  type="text"
                  value={pRemark}
                  onChange={(e) => setPRemark(e.target.value)}
                  placeholder="说明用途、限额或环境"
                  className="w-full rounded-xl px-3 py-2 text-xs"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    border: "1px solid var(--border-subtle)"
                  }}
                />
              </label>
              <label className="flex items-end gap-2 pb-2 text-xs">
                <input
                  type="checkbox"
                  checked={pEnabled}
                  onChange={(e) => setPEnabled(e.target.checked)}
                />
                <span>保存后立即启用</span>
              </label>
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={resetProviderForm}
                className="rounded-xl px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)]"
                style={{ border: "1px solid var(--border-subtle)" }}
              >
                取消
              </button>
              <button
                type="submit"
                disabled={submittingProvider}
                className="inline-flex items-center gap-1 rounded-xl px-3.5 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                style={{ backgroundColor: "var(--accent)" }}
              >
                {submittingProvider && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{editingId ? "保存修改" : "确认添加"}</span>
              </button>
            </div>
          </form>
        )}

        {providers.length === 0 ? (
          <div className="rounded-xl py-8 text-center text-xs" style={{ color: "var(--text-muted)" }}>
            暂未配置联网工具供应商。点击右上角「新增联网供应商」接入 DeepSeek Search & Fetch API。
          </div>
        ) : (
          <div className="space-y-2.5">
            {providers.map((item) => {
              const meta = WEB_TOOLS_PROVIDER_CATALOG.find((c) => c.type === item.type);
              const checkRes = checkResults[item.id];
              const isDefaultSearch = savedConfig.defaultSearchProviderId === item.id;
              const isDefaultFetch = savedConfig.defaultFetchProviderId === item.id;
              return (
                <div
                  key={item.id}
                  data-testid={`web-tool-provider-row-${item.id}`}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl px-3.5 py-3"
                  style={{
                    backgroundColor: "var(--bg-sidebar)",
                    border: "1px solid var(--border-subtle)"
                  }}
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold">{item.name}</span>
                      <StatusBadge
                        tone="accent"
                        label={formatWebToolProviderTypeLabel(item.type)}
                      />
                      <StatusBadge
                        tone={item.enabled ? "success" : "neutral"}
                        label={item.enabled ? "已启用" : "已禁用"}
                      />
                      {meta?.supportsSearch && <StatusBadge tone="neutral" label="网页搜索" />}
                      {meta?.supportsFetch && <StatusBadge tone="neutral" label="网页抓取" />}
                      {isDefaultSearch && <StatusBadge tone="accent" label="默认搜索" />}
                      {isDefaultFetch && <StatusBadge tone="accent" label="默认抓取" />}
                    </div>

                    <div
                      className="flex flex-wrap items-center gap-3 text-[11px]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      <span>{formatWebToolCredentialSourceLabel(item.credentialSource)}</span>
                      {item.credentialSource === "linked_llm_provider" && item.linkedLlmProviderName && (
                        <span>关联：{item.linkedLlmProviderName}</span>
                      )}
                      {item.apiKeyMasked && (
                        <span className="font-code">{item.apiKeyMasked}</span>
                      )}
                      {item.apiKeyEnv && (
                        <span className="font-code">env:{item.apiKeyEnv}</span>
                      )}
                      {item.baseUrl && <span className="font-code">{item.baseUrl}</span>}
                      {item.lastCheckStatus && (
                        <span>
                          最近检测：{item.lastCheckStatus === "ok" ? "正常" : "异常"}
                          {item.lastCheckLatencyMs != null ? ` (${item.lastCheckLatencyMs}ms)` : ""}
                        </span>
                      )}
                    </div>

                    {checkRes && (
                      <div
                        className="text-[11px]"
                        style={{
                          color: checkRes.ok ? "var(--status-success-fg)" : "var(--status-danger-fg)"
                        }}
                      >
                        {checkRes.ok
                          ? `连通性检测通过（耗时 ${checkRes.latencyMs}ms）`
                          : `连通性检测失败：${checkRes.error ?? "未知错误"}`}
                      </div>
                    )}
                  </div>

                  {canWrite && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleCheckProvider(item.id)}
                        disabled={isBusy(`check:${item.id}`)}
                        className="inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs hover:bg-[var(--bg-hover)] disabled:opacity-50"
                        style={{ border: "1px solid var(--border-subtle)" }}
                      >
                        {isBusy(`check:${item.id}`) ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Activity className="h-3.5 w-3.5" />
                        )}
                        <span>测速</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleToggleProvider(item)}
                        disabled={isBusy(`toggle:${item.id}`)}
                        className="rounded-xl px-2.5 py-1.5 text-xs hover:bg-[var(--bg-hover)] disabled:opacity-50"
                        style={{ border: "1px solid var(--border-subtle)" }}
                      >
                        {item.enabled ? "停用" : "启用"}
                      </button>

                      <button
                        type="button"
                        onClick={() => openEditForm(item)}
                        aria-label={`编辑 ${item.name}`}
                        title={`编辑 ${item.name}`}
                        className="rounded-xl p-1.5 hover:bg-[var(--bg-hover)]"
                        style={{ border: "1px solid var(--border-subtle)" }}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>

                      <InlineConfirmAction
                        confirming={confirmDeleteId === item.id}
                        busy={isBusy(`delete:${item.id}`)}
                        triggerAriaLabel={`删除 ${item.name}`}
                        triggerIcon={<Trash2 className="h-3.5 w-3.5" />}
                        confirmLabel="确认删除"
                        confirmAriaLabel={`确认删除 ${item.name}`}
                        onRequestConfirm={() => setConfirmDeleteId(item.id)}
                        onConfirm={() => void handleDeleteProvider(item.id)}
                        onCancel={() => setConfirmDeleteId(null)}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </PanelCard>

      {/* 3. 调用统计与审计流水 */}
      <PanelCard
        title="联网调用统计与近期明细"
        subtitle="所有工作区经中控代理发起的网页搜索与抓取均在此汇总审计"
        actions={
          <div className="flex items-center gap-1">
            {(
              [
                { id: "today", label: "今日" },
                { id: "7d", label: "近 7 天" },
                { id: "30d", label: "近 30 天" }
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => void handleRangeChange(opt.id)}
                className="rounded-xl px-2.5 py-1 text-xs"
                style={{
                  backgroundColor:
                    usageRange === opt.id ? "var(--accent-soft)" : "var(--bg-composer)",
                  color: usageRange === opt.id ? "var(--accent)" : "var(--text-secondary)",
                  border: "1px solid var(--border-subtle)"
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
        }
      >
        {usageStats && (
          <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard
              label="总调用次数"
              value={usageStats.totalRequests}
              hint={`搜索 ${usageStats.searchRequests} 次 · 抓取 ${usageStats.fetchRequests} 次`}
            />
            <StatCard
              label="调用成功率"
              value={`${Math.round(usageStats.successRate * 100)}%`}
              hint={`策略拦截 ${usageStats.deniedCount} · 失败 ${usageStats.errorCount}`}
              tone={usageStats.errorCount > 0 ? "warn" : "success"}
            />
            <StatCard label="平均响应延迟" value={`${usageStats.avgLatencyMs}ms`} />
            <StatCard
              label="估算调用费用"
              value={formatUsd(usageStats.estimatedCostUsd)}
              tone="accent"
            />
          </div>
        )}

        {usageLogs.length === 0 ? (
          <div className="rounded-xl py-6 text-center text-xs" style={{ color: "var(--text-muted)" }}>
            所选时间范围内暂无联网调用记录。
          </div>
        ) : (
          <div className="slim-scroll overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr style={{ color: "var(--text-muted)", borderBottom: "1px solid var(--border-subtle)" }}>
                  <th className="py-2 pr-3 font-medium">时间</th>
                  <th className="py-2 pr-3 font-medium">成员</th>
                  <th className="py-2 pr-3 font-medium">工具</th>
                  <th className="py-2 pr-3 font-medium">供应商</th>
                  <th className="py-2 pr-3 font-medium">关键词 / 域名</th>
                  <th className="py-2 pr-3 font-medium">结果</th>
                  <th className="py-2 pr-3 font-medium">状态</th>
                  <th className="py-2 text-right font-medium">耗时</th>
                </tr>
              </thead>
              <tbody>
                {usageLogs.map((log) => (
                  <tr key={log.id} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                    <td className="py-2 pr-3 whitespace-nowrap" style={{ color: "var(--text-secondary)" }}>
                      {formatDateTime(log.createdAt)}
                    </td>
                    <td className="py-2 pr-3">{log.userEmail ?? log.userId}</td>
                    <td className="py-2 pr-3">
                      <span className="inline-flex items-center gap-1">
                        <Search className="h-3 w-3" />
                        <span>{formatWebToolNameLabel(log.toolName)}</span>
                      </span>
                    </td>
                    <td className="py-2 pr-3">{formatWebToolProviderTypeLabel(log.providerType)}</td>
                    <td className="font-code max-w-[220px] truncate py-2 pr-3" title={log.queryOrDomain}>
                      {log.queryOrDomain}
                    </td>
                    <td className="font-code py-2 pr-3">{log.resultCount}</td>
                    <td className="py-2 pr-3">
                      <StatusBadge
                        tone={
                          log.status === "ok"
                            ? "success"
                            : log.status === "not_found" || log.status === "denied"
                              ? "warn"
                              : "danger"
                        }
                        label={formatWebToolLogStatusLabel(log.status)}
                      />
                    </td>
                    <td className="font-code py-2 text-right">{log.latencyMs}ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </PanelCard>
    </div>
  );
};
