import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Check,
  ChevronDown,
  ChevronRight,
  Globe,
  KeyRound,
  Link2,
  Loader2,
  MoreHorizontal,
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
  type WebToolLogStatus,
  type WebToolName,
  type WebToolProviderCheckResult,
  type WebToolProviderSummary,
  type WebToolUsageLogRecord,
  type WebToolUsageStats,
  type WebToolsProviderType
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button, DropdownButton, Input, Select, Switch } from "@tracking-harness/ui/primitives";
import {
  formatWebToolCredentialSourceLabel,
  formatWebToolLogStatusLabel,
  formatWebToolNameLabel,
  formatWebToolProviderTypeLabel
} from "../utils/labels.js";
import {
  AdminModal,
  formatDateTime,
  formatPaginatedTitle,
  formatUsd,
  InlineConfirmAction,
  PanelCard,
  SegmentedControl,
  StatusBadge,
  TableEmptyState,
  TablePagination,
  useBusyGuard
} from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";

const USAGE_PAGE_SIZE = 20;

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

function formatTimeoutDuration(ms: number): string {
  if (ms >= 1000 && ms % 1000 === 0) {
    return `${ms / 1000} 秒`;
  }
  return `${ms} ms`;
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
  const [usageTotal, setUsageTotal] = useState<number | null>(null);
  const [usageRange, setUsageRange] = useState<"today" | "7d" | "30d">("30d");
  const [usagePage, setUsagePage] = useState(1);
  const [usageQuery, setUsageQuery] = useState("");
  const [appliedUsageQuery, setAppliedUsageQuery] = useState("");
  const [usageToolFilter, setUsageToolFilter] = useState<"" | WebToolName>("");
  const [usageStatusFilter, setUsageStatusFilter] = useState<"" | WebToolLogStatus>("");
  const [usageLoading, setUsageLoading] = useState(false);

  const [allowDomainsInput, setAllowDomainsInput] = useState("");
  const [denyDomainsInput, setDenyDomainsInput] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [loading, setLoading] = useState(true);
  const [savingConfig, setSavingConfig] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useAdminToast();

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
  const [providerFormError, setProviderFormError] = useState<string | null>(null);

  const [defaultSearchCountInput, setDefaultSearchCountInput] = useState(
    String(DEFAULT_ORG_WEB_TOOLS_SETTINGS.defaultSearchCount)
  );
  const [maxFetchContentCharsInput, setMaxFetchContentCharsInput] = useState(
    String(DEFAULT_ORG_WEB_TOOLS_SETTINGS.maxFetchContentChars)
  );
  const [timeoutMsInput, setTimeoutMsInput] = useState(
    String(DEFAULT_ORG_WEB_TOOLS_SETTINGS.timeoutMs)
  );
  const [numericErrors, setNumericErrors] = useState<{
    defaultSearchCount?: string;
    maxFetchContentChars?: string;
    timeoutMs?: string;
  }>({});

  const [checkResults, setCheckResults] = useState<Record<string, WebToolProviderCheckResult>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const usageReqSeqRef = useRef(0);
  const { isBusy, run } = useBusyGuard();

  const validateIntRange = (
    raw: string,
    min: number,
    max: number,
    label: string
  ): { value: number | null; error?: string } => {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { value: null, error: `${label}不能为空（范围 ${min}–${max}）` };
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
      return { value: null, error: `${label}必须是整数（范围 ${min}–${max}）` };
    }
    if (parsed < min || parsed > max) {
      return { value: null, error: `${label}必须在 ${min}–${max} 之间` };
    }
    return { value: parsed };
  };

  const applyConfigToForm = (cfg: OrgWebToolsSettings) => {
    setConfig(cfg);
    setSavedConfig(cfg);
    setAllowDomainsInput(cfg.allowDomainPatterns.join(", "));
    setDenyDomainsInput(cfg.denyDomainPatterns.join(", "));
    setDefaultSearchCountInput(String(cfg.defaultSearchCount));
    setMaxFetchContentCharsInput(String(cfg.maxFetchContentChars));
    setTimeoutMsInput(String(cfg.timeoutMs));
    setNumericErrors({});
  };

  const applyUsageResult = (usage: {
    stats: WebToolUsageStats;
    logs: WebToolUsageLogRecord[];
    total?: number;
  }) => {
    setUsageStats(usage.stats);
    setUsageLogs(usage.logs ?? []);
    setUsageTotal(
      typeof usage.total === "number" && Number.isFinite(usage.total) ? usage.total : null
    );
  };

  const loadAll = async (
    rangeOverride = usageRange,
    pageOverride = usagePage,
    queryOverride = appliedUsageQuery,
    toolOverride = usageToolFilter,
    statusOverride = usageStatusFilter
  ) => {
    const seq = ++usageReqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [cfg, provs, llmProvs, usage] = await Promise.all([
        client.getWebToolsConfig(),
        client.listWebToolProviders(),
        client.listProviders().catch(() => [] as ControlProviderSummary[]),
        client.getWebToolUsage({
          range: rangeOverride,
          limit: USAGE_PAGE_SIZE,
          offset: (pageOverride - 1) * USAGE_PAGE_SIZE,
          ...(queryOverride.trim() ? { query: queryOverride.trim() } : {}),
          ...(toolOverride ? { toolName: toolOverride } : {}),
          ...(statusOverride ? { status: statusOverride } : {})
        })
      ]);
      applyConfigToForm(cfg);
      setProviders(provs);
      setLlmProviders(llmProvs);
      if (seq === usageReqSeqRef.current) {
        applyUsageResult(usage);
      }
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

  const loadUsage = async (
    nextRange: "today" | "7d" | "30d" = usageRange,
    nextPage = usagePage,
    nextQuery = appliedUsageQuery,
    nextTool = usageToolFilter,
    nextStatus = usageStatusFilter
  ) => {
    const seq = ++usageReqSeqRef.current;
    setUsageLoading(true);
    setError(null);
    try {
      const usage = await client.getWebToolUsage({
        range: nextRange,
        limit: USAGE_PAGE_SIZE,
        offset: (nextPage - 1) * USAGE_PAGE_SIZE,
        ...(nextQuery.trim() ? { query: nextQuery.trim() } : {}),
        ...(nextTool ? { toolName: nextTool } : {}),
        ...(nextStatus ? { status: nextStatus } : {})
      });
      if (seq !== usageReqSeqRef.current) return;
      applyUsageResult(usage);
    } catch (err) {
      if (seq !== usageReqSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === usageReqSeqRef.current) {
        setUsageLoading(false);
      }
    }
  };

  const handleRangeChange = async (nextRange: "today" | "7d" | "30d") => {
    setUsageRange(nextRange);
    setUsagePage(1);
    await loadUsage(nextRange, 1, appliedUsageQuery, usageToolFilter, usageStatusFilter);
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
    setProviderFormError(null);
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
    setProviderFormError(null);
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
    setProviderFormError(null);
    setFormOpen(true);
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite) return;
    const countCheck = validateIntRange(defaultSearchCountInput, 1, 50, "默认返回条数");
    const maxCharsCheck = validateIntRange(
      maxFetchContentCharsInput,
      1000,
      200000,
      "单页最大返回字符数"
    );
    const timeoutCheck = validateIntRange(timeoutMsInput, 2000, 120000, "请求超时（毫秒）");
    const nextNumErrors = {
      ...(countCheck.error ? { defaultSearchCount: countCheck.error } : {}),
      ...(maxCharsCheck.error ? { maxFetchContentChars: maxCharsCheck.error } : {}),
      ...(timeoutCheck.error ? { timeoutMs: timeoutCheck.error } : {})
    };
    setNumericErrors(nextNumErrors);
    if (countCheck.value === null || maxCharsCheck.value === null || timeoutCheck.value === null) {
      setAdvancedOpen(true);
      toast.error(countCheck.error || maxCharsCheck.error || timeoutCheck.error || "请检查高级参数");
      return;
    }

    setSavingConfig(true);
    setError(null);
    try {
      const updated = await client.updateWebToolsConfig({
        ...draftConfig,
        defaultSearchCount: countCheck.value,
        maxFetchContentChars: maxCharsCheck.value,
        timeoutMs: timeoutCheck.value
      });
      applyConfigToForm(updated);
      toast.success("组织联网工具策略已保存并同步下发至工作区运行时");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSubmitProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite) return;
    const trimmedName = pName.trim();
    if (!trimmedName) {
      setProviderFormError("请填写供应商展示名称。");
      return;
    }
    const existingProvider = editingId ? providers.find((p) => p.id === editingId) : undefined;
    if (pCredSource === "direct") {
      const hasExistingDirectKey =
        Boolean(existingProvider) &&
        existingProvider?.credentialSource === "direct" &&
        Boolean(existingProvider?.hasApiKey || existingProvider?.apiKeyMasked);
      if (!pApiKey.trim() && !hasExistingDirectKey) {
        setProviderFormError("独立托管密钥模式下必须填写 API Key。");
        return;
      }
    } else if (pCredSource === "env") {
      if (!pApiKeyEnv.trim()) {
        setProviderFormError("环境变量模式下必须填写服务端环境变量名。");
        return;
      }
    } else if (pCredSource === "linked_llm_provider") {
      if (!pLinkedId.trim()) {
        setProviderFormError("请选择要关联的组织模型供应商。");
        return;
      }
    }
    setProviderFormError(null);
    setSubmittingProvider(true);
    setError(null);
    try {
      const payload = {
        name: trimmedName,
        type: pType,
        baseUrl: pBaseUrl.trim() || undefined,
        credentialSource: pCredSource,
        linkedLlmProviderId: pCredSource === "linked_llm_provider" ? pLinkedId || null : null,
        apiKey: pCredSource === "direct" && pApiKey.trim() ? pApiKey.trim() : undefined,
        apiKeyEnv: pCredSource === "env" ? pApiKeyEnv.trim() : undefined,
        enabled: pEnabled,
        remark: pRemark.trim() || undefined
      };

      let noticeText: string;
      if (editingId) {
        const updated = await client.updateWebToolProvider(editingId, payload);
        noticeText = `已更新联网供应商「${updated.name || payload.name}」`;
      } else {
        const created = await client.createWebToolProvider(payload);
        let autoBound = false;
        // 若组织尚未绑定默认搜索/抓取供应商且新建项已启用，自动补全绑定方便即开即用
        if (created.enabled && (!savedConfig.defaultSearchProviderId || !savedConfig.defaultFetchProviderId)) {
          const nextPatch: Partial<OrgWebToolsSettings> = {};
          if (!savedConfig.defaultSearchProviderId) nextPatch.defaultSearchProviderId = created.id;
          if (!savedConfig.defaultFetchProviderId) nextPatch.defaultFetchProviderId = created.id;
          const nextCfg = await client.updateWebToolsConfig(nextPatch);
          applyConfigToForm(nextCfg);
          autoBound = true;
        }
        noticeText = autoBound
          ? `已添加联网供应商「${created.name}」并自动设为默认路由`
          : `已添加联网供应商「${created.name}」`;
      }
      resetProviderForm();
      await loadAll();
      toast.success(noticeText);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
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
        if (res.ok) {
          toast.success(`联网供应商连通正常（${res.latencyMs}ms）`);
        } else {
          toast.error(res.error || "联网供应商连通性检测失败");
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      }
    });

  const handleToggleProvider = (item: WebToolProviderSummary) =>
    run(`toggle:${item.id}`, async () => {
      if (!canWrite) return;
      setError(null);
      try {
        const nextEnabled = !item.enabled;
        await client.updateWebToolProvider(item.id, { enabled: nextEnabled });
        await loadAll();
        toast.success(`已${nextEnabled ? "启用" : "停用"}联网供应商「${item.name}」`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      }
    });

  const handleDeleteProvider = (providerId: string) =>
    run(`delete:${providerId}`, async () => {
      if (!canWrite) return;
      const targetName = providers.find((p) => p.id === providerId)?.name ?? providerId;
      setError(null);
      try {
        await client.deleteWebToolProvider(providerId);
        setConfirmDeleteId(null);
        await loadAll();
        toast.success(`已删除联网供应商「${targetName}」`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      }
    });

  const selectedCatalogMeta = WEB_TOOLS_PROVIDER_CATALOG.find((c) => c.type === pType);

  return (
    <div className="space-y-4" data-testid="web-tools-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-editorial text-xl font-semibold">联网工具</h1>
        <Button
          variant="secondary"
          size="md"
          onClick={() => void loadAll()}
          disabled={loading}
          className="px-3 py-1.5 font-normal"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>刷新</span>
        </Button>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-xl px-3 py-2 text-xs bg-status-danger-bg text-danger border border-danger"
        >
          {error}
        </div>
      )}

      {/* 1. 组织总控与路由策略 */}
      <PanelCard
        title="组织联网策略与路由"
        actions={
          canWrite ? (
            <div
              data-testid="web-tools-policy-status-bar"
              className="flex flex-wrap items-center gap-2"
            >
              {isConfigDirty && (
                <>
                  <StatusBadge tone="warn" label="存在未保存变更" />
                  <span data-testid="web-tools-config-unsaved-notice" className="sr-only">
                    存在未保存变更
                  </span>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="discard-web-tools-config-btn"
                    onClick={() => applyConfigToForm(savedConfig)}
                    className="gap-1 font-normal"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>放弃更改</span>
                  </Button>
                </>
              )}
              <Button
                type="submit"
                form="web-tools-policy-form"
                variant="primary"
                size="sm"
                disabled={savingConfig || !isConfigDirty}
                data-testid="save-web-tools-config-btn"
              >
                {savingConfig ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                <span>{savingConfig ? "保存中..." : "保存配置"}</span>
              </Button>
            </div>
          ) : undefined
        }
      >
        <form
          id="web-tools-policy-form"
          onSubmit={(e) => void handleSaveConfig(e)}
          className="space-y-4"
        >
          <div
            data-testid="web-tools-toggles-strip"
            className="grid grid-cols-1 divide-y divide-subtle border-y border-subtle md:grid-cols-3 md:divide-x md:divide-y-0"
          >
            <div
              data-testid="web-tools-enabled-toggle"
              onClick={(e) => {
                if (!canWrite || (e.target as HTMLElement).closest("button")) return;
                setConfig((p) => ({ ...p, enabled: !p.enabled }));
              }}
              className={`flex items-center justify-between gap-3 py-3 text-xs md:pr-4 ${
                canWrite ? "cursor-pointer" : "cursor-default opacity-75"
              }`}
            >
              <div className="min-w-0">
                <div className="font-medium">启用组织联网工具</div>
                <div className="text-[11px] text-fg-muted">
                  关闭后所有工作区均不挂载联网工具
                </div>
              </div>
              <Switch
                checked={config.enabled}
                disabled={!canWrite}
                aria-label="启用组织联网工具"
                data-testid="web-tools-enabled-switch"
                onCheckedChange={(checked) => {
                  setConfig((p) => ({ ...p, enabled: checked }));
                }}
              />
            </div>

            <div
              data-testid="web-tools-search-toggle"
              aria-disabled={!canWrite || !config.enabled || undefined}
              onClick={(e) => {
                if (!canWrite || !config.enabled || (e.target as HTMLElement).closest("button")) return;
                setConfig((p) => ({ ...p, searchEnabled: !p.searchEnabled }));
              }}
              className={`flex flex-col justify-center py-3 text-xs md:px-4 ${
                !canWrite
                  ? "cursor-default opacity-75"
                  : config.enabled
                    ? "cursor-pointer"
                    : "cursor-not-allowed opacity-60"
              }`}
            >
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className={`font-medium ${config.enabled ? "text-fg" : "text-fg-muted"}`}>
                    开放网页搜索
                  </div>
                  <div className="font-code text-[11px] text-fg-muted">
                    {config.enabled ? "web_search" : "web_search · 需先启用组织联网工具"}
                  </div>
                </div>
                <Switch
                  checked={config.enabled && config.searchEnabled}
                  disabled={!canWrite || !config.enabled}
                  aria-label="开放网页搜索"
                  data-testid="web-tools-search-switch"
                  data-disabled-reason={!config.enabled ? "master-off" : undefined}
                  onCheckedChange={(checked) => {
                    setConfig((p) => ({ ...p, searchEnabled: checked }));
                  }}
                />
              </div>
            </div>

            <div
              data-testid="web-tools-fetch-toggle"
              aria-disabled={!canWrite || !config.enabled || undefined}
              onClick={(e) => {
                if (!canWrite || !config.enabled || (e.target as HTMLElement).closest("button")) return;
                setConfig((p) => ({ ...p, fetchEnabled: !p.fetchEnabled }));
              }}
              className={`flex flex-col justify-center py-3 text-xs md:pl-4 ${
                !canWrite
                  ? "cursor-default opacity-75"
                  : config.enabled
                    ? "cursor-pointer"
                    : "cursor-not-allowed opacity-60"
              }`}
            >
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className={`font-medium ${config.enabled ? "text-fg" : "text-fg-muted"}`}>
                    开放网页抓取
                  </div>
                  <div className="font-code text-[11px] text-fg-muted">
                    {config.enabled ? "web_fetch" : "web_fetch · 需先启用组织联网工具"}
                  </div>
                </div>
                <Switch
                  checked={config.enabled && config.fetchEnabled}
                  disabled={!canWrite || !config.enabled}
                  aria-label="开放网页抓取"
                  data-testid="web-tools-fetch-switch"
                  data-disabled-reason={!config.enabled ? "master-off" : undefined}
                  onCheckedChange={(checked) => {
                    setConfig((p) => ({ ...p, fetchEnabled: checked }));
                  }}
                />
              </div>
            </div>
          </div>

          <div
            data-testid="web-tools-routing-section"
            aria-disabled={!config.enabled || undefined}
            className={`grid gap-3 transition-opacity md:grid-cols-2 ${
              !config.enabled ? "opacity-55" : ""
            }`}
          >
            <div className="space-y-1 text-xs">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="web-tools-default-search-provider"
                  className={`block font-medium ${config.enabled && config.searchEnabled ? "text-fg" : "text-fg-muted"}`}
                >
                  默认搜索供应商
                </label>
                {(!config.enabled || !config.searchEnabled) && (
                  <span
                    data-testid="web-tools-search-provider-disabled-hint"
                    className="text-[11px] text-fg-muted"
                  >
                    {!config.enabled ? "总开关已关闭" : "网页搜索已关闭"}
                  </span>
                )}
              </div>
              <Select
                id="web-tools-default-search-provider"
                aria-label="默认搜索供应商"
                title={!config.enabled ? "总开关已关闭，默认搜索供应商暂不可用" : !config.searchEnabled ? "已关闭网页搜索" : undefined}
                value={config.defaultSearchProviderId ?? ""}
                disabled={!canWrite || !config.enabled || !config.searchEnabled}
                onValueChange={(val) => {
                  setConfig((p) => ({
                    ...p,
                    defaultSearchProviderId: val || null
                  }));
                }}
                surface="composer"
                controlSize="md"
                fullWidth
                options={[
                  { value: "", label: "未绑定" },
                  ...enabledSearchProviders.map((p) => ({
                    value: p.id,
                    label: `${p.name}（${formatWebToolProviderTypeLabel(p.type)}）`
                  }))
                ]}
              />
            </div>

            <div className="space-y-1 text-xs">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="web-tools-default-fetch-provider"
                  className={`block font-medium ${config.enabled && config.fetchEnabled ? "text-fg" : "text-fg-muted"}`}
                >
                  默认抓取供应商
                </label>
                {(!config.enabled || !config.fetchEnabled) && (
                  <span
                    data-testid="web-tools-fetch-provider-disabled-hint"
                    className="text-[11px] text-fg-muted"
                  >
                    {!config.enabled ? "总开关已关闭" : "网页抓取已关闭"}
                  </span>
                )}
              </div>
              <Select
                id="web-tools-default-fetch-provider"
                aria-label="默认抓取供应商"
                title={!config.enabled ? "总开关已关闭，默认抓取供应商暂不可用" : !config.fetchEnabled ? "已关闭网页抓取" : undefined}
                value={config.defaultFetchProviderId ?? ""}
                disabled={!canWrite || !config.enabled || !config.fetchEnabled}
                onValueChange={(val) => {
                  setConfig((p) => ({
                    ...p,
                    defaultFetchProviderId: val || null
                  }));
                }}
                surface="composer"
                controlSize="md"
                fullWidth
                options={[
                  { value: "", label: "未绑定" },
                  ...enabledFetchProviders.map((p) => ({
                    value: p.id,
                    label: `${p.name}（${formatWebToolProviderTypeLabel(p.type)}）`
                  }))
                ]}
              />
            </div>
          </div>

          {(enabledSearchProviders.length > 1 || enabledFetchProviders.length > 1) && (
            <div
              className={`grid gap-3 transition-opacity md:grid-cols-2 ${
                !config.enabled ? "opacity-55" : ""
              }`}
            >
              <div className="space-y-1.5 text-xs">
                <div className="font-medium">搜索故障回退供应商</div>
                <div className="flex flex-wrap gap-2">
                  {enabledSearchProviders
                    .filter((p) => p.id !== config.defaultSearchProviderId)
                    .map((p) => {
                      const checked = config.fallbackSearchProviderIds.includes(p.id);
                      const fallbackDisabled = !canWrite || !config.enabled || !config.searchEnabled;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          disabled={fallbackDisabled}
                          onClick={() => {
                            if (fallbackDisabled) return;
                            setConfig((prev) => ({
                              ...prev,
                              fallbackSearchProviderIds: checked
                                ? prev.fallbackSearchProviderIds.filter((id) => id !== p.id)
                                : [...prev.fallbackSearchProviderIds, p.id]
                            }));
                          }}
                          className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1 text-[11px] transition ${
                            !canWrite
                              ? "cursor-default opacity-75"
                              : fallbackDisabled
                                ? "cursor-not-allowed opacity-60"
                                : "cursor-pointer hover:border-accent/60"
                          } ${
                            checked && !fallbackDisabled
                              ? "border-accent bg-accent-soft text-accent font-medium"
                              : "border-subtle bg-composer text-fg-secondary"
                          }`}
                        >
                          <span
                            aria-hidden="true"
                            className={`inline-flex h-3.5 w-3.5 items-center justify-center rounded border ${
                              checked && !fallbackDisabled
                                ? "border-accent bg-accent text-on-solid"
                                : "border-strong bg-elevated"
                            }`}
                          >
                            {checked && <Check className="h-2.5 w-2.5" />}
                          </span>
                          <span>{p.name}</span>
                        </button>
                      );
                    })}
                </div>
              </div>

              <div className="space-y-1.5 text-xs">
                <div className="font-medium">抓取故障回退供应商</div>
                <div className="flex flex-wrap gap-2">
                  {enabledFetchProviders
                    .filter((p) => p.id !== config.defaultFetchProviderId)
                    .map((p) => {
                      const checked = config.fallbackFetchProviderIds.includes(p.id);
                      const fallbackDisabled = !canWrite || !config.enabled || !config.fetchEnabled;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          disabled={fallbackDisabled}
                          onClick={() => {
                            if (fallbackDisabled) return;
                            setConfig((prev) => ({
                              ...prev,
                              fallbackFetchProviderIds: checked
                                ? prev.fallbackFetchProviderIds.filter((id) => id !== p.id)
                                : [...prev.fallbackFetchProviderIds, p.id]
                            }));
                          }}
                          className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1 text-[11px] transition ${
                            !canWrite
                              ? "cursor-default opacity-75"
                              : fallbackDisabled
                                ? "cursor-not-allowed opacity-60"
                                : "cursor-pointer hover:border-accent/60"
                          } ${
                            checked && !fallbackDisabled
                              ? "border-accent bg-accent-soft text-accent font-medium"
                              : "border-subtle bg-composer text-fg-secondary"
                          }`}
                        >
                          <span
                            aria-hidden="true"
                            className={`inline-flex h-3.5 w-3.5 items-center justify-center rounded border ${
                              checked && !fallbackDisabled
                                ? "border-accent bg-accent text-on-solid"
                                : "border-strong bg-elevated"
                            }`}
                          >
                            {checked && <Check className="h-2.5 w-2.5" />}
                          </span>
                          <span>{p.name}</span>
                        </button>
                      );
                    })}
                </div>
              </div>
            </div>
          )}

          {(() => {
            const allowCount = parseLineOrCommaList(allowDomainsInput).length;
            const denyCount = parseLineOrCommaList(denyDomainsInput).length;
            const summaryParts: string[] = [];
            if (config.defaultSearchCount !== DEFAULT_ORG_WEB_TOOLS_SETTINGS.defaultSearchCount) {
              summaryParts.push(`返回 ${config.defaultSearchCount} 条`);
            }
            if (config.defaultLocalization.trim()) {
              summaryParts.push(`地区 ${config.defaultLocalization.trim()}`);
            }
            if (config.maxFetchContentChars !== DEFAULT_ORG_WEB_TOOLS_SETTINGS.maxFetchContentChars) {
              summaryParts.push(`上限 ${config.maxFetchContentChars} 字符`);
            }
            if (config.timeoutMs !== DEFAULT_ORG_WEB_TOOLS_SETTINGS.timeoutMs) {
              summaryParts.push(`超时 ${formatTimeoutDuration(config.timeoutMs)}`);
            }
            if (allowCount > 0) {
              summaryParts.push(`白名单 ${allowCount} 项`);
            }
            if (denyCount > 0) {
              summaryParts.push(`黑名单 ${denyCount} 项`);
            }
            const advancedSummary =
              summaryParts.length > 0
                ? summaryParts.join(" · ")
                : `默认（返回 ${config.defaultSearchCount} 条 · 超时 ${formatTimeoutDuration(config.timeoutMs)}）`;

            return (
              <div
                data-testid="web-tools-advanced-section"
                className="border-t border-subtle pt-2"
              >
                <button
                  type="button"
                  data-testid="web-tools-advanced-toggle"
                  aria-expanded={advancedOpen}
                  aria-controls="web-tools-advanced-panel"
                  onClick={() => setAdvancedOpen((prev) => !prev)}
                  className="-mx-1.5 flex w-[calc(100%+0.75rem)] cursor-pointer items-center justify-between gap-3 rounded-lg px-1.5 py-2 text-left text-xs transition hover:bg-hover/60"
                >
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                    <span className="font-medium text-fg">高级参数</span>
                    {!advancedOpen && (
                      <span
                        data-testid="web-tools-advanced-summary"
                        className="font-code text-[11px] text-fg-muted"
                      >
                        {advancedSummary}
                      </span>
                    )}
                  </div>
                  {advancedOpen ? (
                    <ChevronDown className="h-4 w-4 shrink-0 text-fg-muted" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="h-4 w-4 shrink-0 text-fg-muted" aria-hidden="true" />
                  )}
                </button>

                {advancedOpen && (
                  <div
                    id="web-tools-advanced-panel"
                    className="space-y-4 pt-3"
                  >
                    <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-4">
                      <label className="space-y-1 text-xs">
                        <span className="font-medium">默认返回条数</span>
                        <Input
                          type="number"
                          min={1}
                          max={50}
                          value={defaultSearchCountInput}
                          disabled={!canWrite}
                          aria-invalid={Boolean(numericErrors.defaultSearchCount)}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setDefaultSearchCountInput(raw);
                            const check = validateIntRange(raw, 1, 50, "默认返回条数");
                            setNumericErrors((prev) => ({
                              ...prev,
                              defaultSearchCount: check.error
                            }));
                            if (check.value !== null) {
                              setConfig((p) => ({ ...p, defaultSearchCount: check.value! }));
                            }
                          }}
                          onBlur={() => {
                            const check = validateIntRange(
                              defaultSearchCountInput,
                              1,
                              50,
                              "默认返回条数"
                            );
                            setNumericErrors((prev) => ({
                              ...prev,
                              defaultSearchCount: check.error
                            }));
                            if (check.value !== null) {
                              setConfig((p) => ({ ...p, defaultSearchCount: check.value! }));
                            }
                          }}
                          surface="composer"
                          controlSize="md"
                          fullWidth
                        />
                        {numericErrors.defaultSearchCount && (
                          <div role="alert" className="text-[11px] text-danger">
                            {numericErrors.defaultSearchCount}
                          </div>
                        )}
                      </label>

                      <label className="space-y-1 text-xs">
                        <span className="font-medium">默认本地化地区/IP</span>
                        <Input
                          type="text"
                          value={config.defaultLocalization}
                          disabled={!canWrite}
                          placeholder="可选，留空按默认"
                          onChange={(e) => {
                            setConfig((p) => ({ ...p, defaultLocalization: e.target.value }));
                          }}
                          surface="composer"
                          controlSize="md"
                          fullWidth
                        />
                      </label>

                      <label className="space-y-1 text-xs">
                        <span className="font-medium">单页最大返回字符数</span>
                        <Input
                          type="number"
                          min={1000}
                          max={200000}
                          step={1000}
                          value={maxFetchContentCharsInput}
                          disabled={!canWrite}
                          aria-invalid={Boolean(numericErrors.maxFetchContentChars)}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setMaxFetchContentCharsInput(raw);
                            const check = validateIntRange(raw, 1000, 200000, "单页最大返回字符数");
                            setNumericErrors((prev) => ({
                              ...prev,
                              maxFetchContentChars: check.error
                            }));
                            if (check.value !== null) {
                              setConfig((p) => ({ ...p, maxFetchContentChars: check.value! }));
                            }
                          }}
                          onBlur={() => {
                            const check = validateIntRange(
                              maxFetchContentCharsInput,
                              1000,
                              200000,
                              "单页最大返回字符数"
                            );
                            setNumericErrors((prev) => ({
                              ...prev,
                              maxFetchContentChars: check.error
                            }));
                            if (check.value !== null) {
                              setConfig((p) => ({ ...p, maxFetchContentChars: check.value! }));
                            }
                          }}
                          surface="composer"
                          controlSize="md"
                          fullWidth
                        />
                        {numericErrors.maxFetchContentChars && (
                          <div role="alert" className="text-[11px] text-danger">
                            {numericErrors.maxFetchContentChars}
                          </div>
                        )}
                      </label>

                      <label className="space-y-1 text-xs">
                        <span className="font-medium">请求超时（毫秒）</span>
                        <Input
                          type="number"
                          min={2000}
                          max={120000}
                          step={1000}
                          value={timeoutMsInput}
                          disabled={!canWrite}
                          aria-invalid={Boolean(numericErrors.timeoutMs)}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setTimeoutMsInput(raw);
                            const check = validateIntRange(raw, 2000, 120000, "请求超时（毫秒）");
                            setNumericErrors((prev) => ({
                              ...prev,
                              timeoutMs: check.error
                            }));
                            if (check.value !== null) {
                              setConfig((p) => ({ ...p, timeoutMs: check.value! }));
                            }
                          }}
                          onBlur={() => {
                            const check = validateIntRange(
                              timeoutMsInput,
                              2000,
                              120000,
                              "请求超时（毫秒）"
                            );
                            setNumericErrors((prev) => ({
                              ...prev,
                              timeoutMs: check.error
                            }));
                            if (check.value !== null) {
                              setConfig((p) => ({ ...p, timeoutMs: check.value! }));
                            }
                          }}
                          surface="composer"
                          controlSize="md"
                          fullWidth
                        />
                        {numericErrors.timeoutMs && (
                          <div role="alert" className="text-[11px] text-danger">
                            {numericErrors.timeoutMs}
                          </div>
                        )}
                      </label>
                    </div>

                    <div className="grid gap-3 md:grid-cols-2">
                      <label className="space-y-1 text-xs">
                        <span className="font-medium">允许抓取域名白名单（可选，逗号或换行分隔）</span>
                        <Input
                          type="text"
                          value={allowDomainsInput}
                          disabled={!canWrite}
                          placeholder="例如：*.deepseek.com, docs.github.com（留空不限制）"
                          onChange={(e) => {
                            setAllowDomainsInput(e.target.value);
                          }}
                          surface="composer"
                          controlSize="md"
                          fullWidth
                          className="font-code"
                        />
                      </label>

                      <label className="space-y-1 text-xs">
                        <span className="font-medium">禁止抓取域名黑名单（黑名单优先，内置自动拦截内网与元数据地址）</span>
                        <Input
                          type="text"
                          value={denyDomainsInput}
                          disabled={!canWrite}
                          placeholder="例如：*.internal.corp, blocked-site.com"
                          onChange={(e) => {
                            setDenyDomainsInput(e.target.value);
                          }}
                          surface="composer"
                          controlSize="md"
                          fullWidth
                          className="font-code"
                        />
                      </label>
                    </div>
                  </div>
                )}
              </div>
            );
          })()}

        </form>
      </PanelCard>

      {/* 2. 联网供应商配置 */}
      <PanelCard
        title="联网供应商管理"
        actions={
          canWrite ? (
            <Button
              variant="primary"
              size="md"
              disabled={submittingProvider}
              onClick={openCreateForm}
              data-testid="add-web-tool-provider-btn"
              className="gap-1 px-3 py-1.5"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新增联网供应商</span>
            </Button>
          ) : undefined
        }
      >
        <AdminModal
          open={formOpen && canWrite}
          title={editingId ? "编辑联网供应商" : "添加联网供应商"}
          onClose={() => {
            if (!submittingProvider) resetProviderForm();
          }}
          maxWidthClass="max-w-2xl"
          data-testid="web-tool-provider-modal"
        >
          <form
            id="web-tool-provider-form"
            data-testid="web-tool-provider-form"
            onSubmit={(e) => void handleSubmitProvider(e)}
            className="space-y-3"
          >
            {providerFormError && (
              <div
                role="alert"
                data-testid="web-tool-provider-form-error"
                className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger"
              >
                {providerFormError}
              </div>
            )}

            <div className="grid gap-3 md:grid-cols-3">
              <label className="space-y-1 text-xs">
                <span className="font-medium">供应商适配器类型</span>
                <Select
                  aria-label="供应商适配器类型"
                  surface="elevated"
                  controlSize="md"
                  fullWidth
                  value={pType}
                  onValueChange={(val) => {
                    const nextType = val as WebToolsProviderType;
                    const meta = WEB_TOOLS_PROVIDER_CATALOG.find((c) => c.type === nextType);
                    setPType(nextType);
                    if (meta?.defaultBaseUrl) {
                      setPBaseUrl(meta.defaultBaseUrl);
                    }
                  }}
                  options={WEB_TOOLS_PROVIDER_CATALOG.map((item) => ({
                    value: item.type,
                    label: `${item.label}${item.implemented ? "" : "（即将支持）"}`,
                    disabled: !item.implemented
                  }))}
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="font-medium">展示名称</span>
                <Input
                  type="text"
                  required
                  surface="elevated"
                  controlSize="md"
                  fullWidth
                  value={pName}
                  onChange={(e) => setPName(e.target.value)}
                  placeholder="例如：DeepSeek 官方联网搜索"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="font-medium">接口 Base URL</span>
                <Input
                  type="text"
                  surface="elevated"
                  controlSize="md"
                  fullWidth
                  value={pBaseUrl}
                  onChange={(e) => setPBaseUrl(e.target.value)}
                  placeholder={selectedCatalogMeta?.defaultBaseUrl || "https://api.deepseek.com"}
                  className="font-code"
                />
              </label>
            </div>

            {selectedCatalogMeta && (
              <p className="text-[11px] text-fg-muted">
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
                      aria-pressed={pCredSource === src}
                      onClick={() => setPCredSource(src)}
                      className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs disabled:opacity-40 border ${pCredSource === src ? "bg-accent-soft" : "bg-elevated"} ${pCredSource === src ? "text-accent" : "text-fg-secondary"} ${pCredSource === src ? "border-accent" : "border-subtle"}`}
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
                  <label
                    htmlFor="web-tool-linked-llm-provider"
                    className="block font-medium text-fg-secondary"
                  >
                    关联组织模型供应商
                  </label>
                  <Select
                    id="web-tool-linked-llm-provider"
                    aria-label="关联组织模型供应商"
                    surface="elevated"
                    controlSize="md"
                    fullWidth
                    value={pLinkedId}
                    onValueChange={(val) => setPLinkedId(val)}
                    options={[
                      {
                        value: "",
                        label: `请选择已配置的组织 ${formatWebToolProviderTypeLabel(pType)} 供应商`
                      },
                      ...linkableLlmProviders.map((lp) => ({
                        value: lp.id,
                        label: `${lp.name}（${lp.apiKeyMasked ?? lp.apiKeyEnv ?? "已配置"}）`
                      }))
                    ]}
                  />
                  {linkableLlmProviders.length === 0 && (
                    <p className="text-[11px] text-status-warn-fg">
                      当前组织尚未添加已启用的 {formatWebToolProviderTypeLabel(pType)} 模型供应商，可切换为「独立托管密钥」直接填写 API Key。
                    </p>
                  )}
                </div>
              )}

              {pCredSource === "direct" && (
                <div className="space-y-1 text-xs">
                  <label
                    htmlFor="web-tool-provider-api-key"
                    className="block font-medium text-fg-secondary"
                  >
                    独立 API Key
                  </label>
                  <Input
                    id="web-tool-provider-api-key"
                    aria-label="独立 API Key"
                    type="password"
                    autoComplete="new-password"
                    surface="elevated"
                    controlSize="md"
                    fullWidth
                    value={pApiKey}
                    onChange={(e) => setPApiKey(e.target.value)}
                    placeholder={editingId ? "留空保留现有密钥，填写则覆盖更新" : "输入 sk-... API Key"}
                    className="font-code"
                  />
                </div>
              )}

              {pCredSource === "env" && (
                <div className="space-y-1 text-xs">
                  <label
                    htmlFor="web-tool-provider-api-key-env"
                    className="block font-medium text-fg-secondary"
                  >
                    服务端环境变量名
                  </label>
                  <Input
                    id="web-tool-provider-api-key-env"
                    aria-label="服务端环境变量名"
                    type="text"
                    surface="elevated"
                    controlSize="md"
                    fullWidth
                    value={pApiKeyEnv}
                    onChange={(e) => setPApiKeyEnv(e.target.value)}
                    placeholder="例如：DEEPSEEK_API_KEY"
                    className="font-code"
                  />
                </div>
              )}
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              <label className="space-y-1 text-xs">
                <span className="font-medium">备注（可选）</span>
                <Input
                  type="text"
                  surface="elevated"
                  controlSize="md"
                  fullWidth
                  value={pRemark}
                  onChange={(e) => setPRemark(e.target.value)}
                  placeholder="说明用途、限额或环境"
                />
              </label>
              <div className="flex items-end pb-1.5">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-fg">
                  <Switch
                    checked={pEnabled}
                    onCheckedChange={setPEnabled}
                    aria-label="保存后立即启用"
                  />
                  <span>保存后立即启用</span>
                </label>
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                size="md"
                onClick={resetProviderForm}
              >
                取消
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="md"
                disabled={submittingProvider}
              >
                {submittingProvider && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{editingId ? "保存修改" : "确认添加"}</span>
              </Button>
            </div>
          </form>
        </AdminModal>

            {providers.length === 0 ? (
              <div className="py-3 text-xs text-fg-muted">
                暂未配置联网供应商
              </div>
            ) : (
          <div className="space-y-2.5">
            {providers.map((item) => {
              const meta = WEB_TOOLS_PROVIDER_CATALOG.find((c) => c.type === item.type);
              const checkRes = checkResults[item.id];
              const isDefaultSearch = savedConfig.defaultSearchProviderId === item.id;
              const isDefaultFetch = savedConfig.defaultFetchProviderId === item.id;
              const capabilityNames: string[] = [];
              if (meta?.supportsSearch) capabilityNames.push("搜索");
              if (meta?.supportsFetch) capabilityNames.push("抓取");
              const defaultRoles: string[] = [];
              if (isDefaultSearch && isDefaultFetch) {
                defaultRoles.push("默认路由");
              } else {
                if (isDefaultSearch) defaultRoles.push("默认搜索");
                if (isDefaultFetch) defaultRoles.push("默认抓取");
              }
              const subMetaParts: string[] = [];
              if (capabilityNames.length > 0) subMetaParts.push(capabilityNames.join("、"));
              if (defaultRoles.length > 0) subMetaParts.push(defaultRoles.join("、"));
              subMetaParts.push(formatWebToolCredentialSourceLabel(item.credentialSource));
              if (item.credentialSource === "linked_llm_provider" && item.linkedLlmProviderName) {
                subMetaParts.push(`关联：${item.linkedLlmProviderName}`);
              }
              if (item.apiKeyMasked) subMetaParts.push(item.apiKeyMasked);
              if (item.apiKeyEnv) subMetaParts.push(`env:${item.apiKeyEnv}`);
              if (item.baseUrl) subMetaParts.push(item.baseUrl);
              if (item.lastCheckStatus) {
                subMetaParts.push(
                  `最近检测：${item.lastCheckStatus === "ok" ? "正常" : "异常"}${
                    item.lastCheckLatencyMs != null ? ` (${item.lastCheckLatencyMs}ms)` : ""
                  }`
                );
              }

              return (
                <div
                  key={item.id}
                  data-testid={`web-tool-provider-row-${item.id}`}
                  className={`flex items-center justify-between gap-3 rounded-xl border border-subtle bg-sidebar px-3.5 py-3 ${
                    item.enabled ? "" : "opacity-65"
                  }`}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-fg">{item.name}</span>
                      <StatusBadge
                        tone="neutral"
                        label={formatWebToolProviderTypeLabel(item.type)}
                      />
                      {!item.enabled && <StatusBadge tone="neutral" label="已停用" />}
                    </div>

                    <div
                      className="font-code truncate text-[11px] text-fg-secondary"
                      title={subMetaParts.join(" · ")}
                    >
                      {subMetaParts.join(" · ")}
                    </div>

                    {checkRes && (
                      <div
                        className={`text-[11px] ${checkRes.ok ? "text-status-success-fg" : "text-danger"}`}
                      >
                        {checkRes.ok
                          ? `连通性检测通过（耗时 ${checkRes.latencyMs}ms）`
                          : `连通性检测失败：${checkRes.error ?? "未知错误"}`}
                      </div>
                    )}
                  </div>

                  {canWrite && (
                    <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                      {confirmDeleteId === item.id ? (
                        <InlineConfirmAction
                          confirming
                          busy={isBusy(`delete:${item.id}`)}
                          triggerAriaLabel={`删除 ${item.name}`}
                          confirmLabel="确认删除"
                          confirmAriaLabel={`确认删除 ${item.name}`}
                          onRequestConfirm={() => setConfirmDeleteId(item.id)}
                          onConfirm={() => void handleDeleteProvider(item.id)}
                          onCancel={() => setConfirmDeleteId(null)}
                        />
                      ) : (
                        <>
                          <Button
                            variant="secondary"
                            size="xs"
                            onClick={() => void handleCheckProvider(item.id)}
                            disabled={isBusy(`check:${item.id}`)}
                            className="gap-1 whitespace-nowrap font-normal"
                          >
                            {isBusy(`check:${item.id}`) ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Activity className="h-3 w-3" />
                            )}
                            <span>测速</span>
                          </Button>

                          <DropdownButton
                            variant="secondary"
                            size="xs"
                            hideChevron
                            placement="bottom-end"
                            icon={<MoreHorizontal className="h-3.5 w-3.5" />}
                            label=""
                            aria-label={`更多操作 ${item.name}`}
                            groups={[
                              {
                                items: [
                                  {
                                    id: "edit",
                                    label: "编辑",
                                    icon: <Pencil className="h-3.5 w-3.5" />,
                                    onSelect: () => openEditForm(item)
                                  },
                                  {
                                    id: "toggle",
                                    label: item.enabled ? "停用" : "启用",
                                    disabled: isBusy(`toggle:${item.id}`),
                                    onSelect: () => void handleToggleProvider(item)
                                  }
                                ]
                              },
                              {
                                items: [
                                  {
                                    id: "delete",
                                    label: "删除",
                                    icon: <Trash2 className="h-3.5 w-3.5" />,
                                    tone: "danger",
                                    disabled: isBusy(`delete:${item.id}`),
                                    onSelect: () => setConfirmDeleteId(item.id)
                                  }
                                ]
                              }
                            ]}
                          />
                        </>
                      )}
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
        title={formatPaginatedTitle("联网调用统计与近期明细", usageTotal)}
        actions={
          <SegmentedControl
            size="xs"
            ariaLabel="联网调用统计时间范围"
            testId="web-tools-range-segmented"
            value={usageRange}
            onChange={(next) => void handleRangeChange(next)}
            options={[
              { value: "today", label: "今日" },
              { value: "7d", label: "近 7 天" },
              { value: "30d", label: "近 30 天" }
            ]}
          />
        }
      >
        {usageStats && (
          <div
            data-testid="web-tools-stats-strip"
            className="mb-4 grid grid-cols-2 divide-y divide-subtle border-b border-subtle pb-3 lg:grid-cols-4 lg:divide-x lg:divide-y-0"
          >
            <div className="flex flex-col justify-between px-3 py-2 first:pl-0">
              <div className="text-xs font-medium text-fg-secondary">总调用次数</div>
              <div className="font-ui mt-1.5 text-xl font-semibold tracking-tight tabular-nums text-fg">
                {usageStats.totalRequests}
              </div>
              <div className="mt-1 text-[11px] text-fg-muted">
                搜索 {usageStats.searchRequests} 次 · 抓取 {usageStats.fetchRequests} 次
              </div>
            </div>
            <div className="flex flex-col justify-between px-3 py-2">
              <div className="text-xs font-medium text-fg-secondary">调用成功率</div>
              <div
                data-testid="web-tools-success-rate"
                className={`font-ui mt-1.5 text-xl font-semibold tracking-tight tabular-nums ${
                  usageStats.totalRequests === 0
                    ? "text-fg-muted"
                    : usageStats.errorCount > 0 ||
                        usageStats.deniedCount > 0 ||
                        usageStats.successRate < 1
                      ? "text-status-warn-fg"
                      : "text-status-success-fg"
                }`}
              >
                {usageStats.totalRequests === 0
                  ? "—"
                  : `${Math.round(usageStats.successRate * 100)}%`}
              </div>
              <div className="mt-1 text-[11px] text-fg-muted">
                策略拦截 {usageStats.deniedCount} · 失败 {usageStats.errorCount}
              </div>
            </div>
            <div className="flex flex-col justify-between px-3 py-2">
              <div className="text-xs font-medium text-fg-secondary">平均响应延迟</div>
              <div
                data-testid="web-tools-avg-latency"
                className={`font-ui mt-1.5 text-xl font-semibold tracking-tight tabular-nums ${
                  usageStats.totalRequests === 0 ? "text-fg-muted" : "text-fg"
                }`}
              >
                {usageStats.totalRequests === 0 ? "—" : `${usageStats.avgLatencyMs}ms`}
              </div>
              <div className="mt-1 text-[11px] text-fg-muted">所选时段均值</div>
            </div>
            <div className="flex flex-col justify-between px-3 py-2">
              <div className="text-xs font-medium text-fg-secondary">估算调用费用</div>
              <div
                data-testid="web-tools-estimated-cost"
                className={`font-ui mt-1.5 text-xl font-semibold tracking-tight tabular-nums ${
                  usageStats.estimatedCostUsd > 0
                    ? "text-status-accent-fg"
                    : usageStats.totalRequests === 0
                      ? "text-fg-muted"
                      : "text-fg"
                }`}
              >
                {formatUsd(usageStats.estimatedCostUsd)}
              </div>
              <div className="mt-1 text-[11px] text-fg-muted">按供应商单价估算</div>
            </div>
          </div>
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            setAppliedUsageQuery(usageQuery);
            setUsagePage(1);
            void loadUsage(usageRange, 1, usageQuery, usageToolFilter, usageStatusFilter);
          }}
          className="mb-3 flex flex-wrap items-center gap-2"
        >
          <div className="relative w-64 max-w-full sm:w-72">
            <Input
              type="text"
              aria-label="搜索联网调用关键词或成员"
              placeholder="搜索关键词、域名或成员"
              value={usageQuery}
              onChange={(e) => setUsageQuery(e.target.value)}
              surface="composer"
              controlSize="md"
              fullWidth
              className={`pl-3 ${usageQuery ? "pr-7" : "pr-3"}`}
            />
            {usageQuery && (
              <button
                type="button"
                aria-label="清空联网明细搜索"
                onClick={() => {
                  setUsageQuery("");
                  setAppliedUsageQuery("");
                  setUsagePage(1);
                  void loadUsage(usageRange, 1, "", usageToolFilter, usageStatusFilter);
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <Select
            aria-label="按联网工具筛选"
            surface="composer"
            controlSize="md"
            alignWidth="content"
            value={usageToolFilter}
            onValueChange={(val) => {
              const next = val as "" | WebToolName;
              setUsageToolFilter(next);
              setUsagePage(1);
              void loadUsage(usageRange, 1, appliedUsageQuery, next, usageStatusFilter);
            }}
            options={[
              { value: "", label: "全部工具" },
              { value: "web_search", label: "网页搜索" },
              { value: "web_fetch", label: "网页抓取" }
            ]}
          />
          <Select
            aria-label="按联网调用状态筛选"
            surface="composer"
            controlSize="md"
            alignWidth="content"
            value={usageStatusFilter}
            onValueChange={(val) => {
              const next = val as "" | WebToolLogStatus;
              setUsageStatusFilter(next);
              setUsagePage(1);
              void loadUsage(usageRange, 1, appliedUsageQuery, usageToolFilter, next);
            }}
            options={[
              { value: "", label: "全部状态" },
              { value: "ok", label: formatWebToolLogStatusLabel("ok") },
              { value: "not_found", label: formatWebToolLogStatusLabel("not_found") },
              { value: "denied", label: formatWebToolLogStatusLabel("denied") },
              { value: "error", label: formatWebToolLogStatusLabel("error") }
            ]}
          />
          <Button type="submit" variant="secondary" size="md" className="px-3 py-1.5 font-normal">
            查询
          </Button>
        </form>

        {usageLogs.length === 0 ? (
          <TableEmptyState
            testId="web-tools-usage-empty-state"
            isFiltered={Boolean(appliedUsageQuery.trim() || usageToolFilter || usageStatusFilter)}
            emptyMessage="暂无联网调用记录"
            onResetFilters={() => {
              setUsageQuery("");
              setAppliedUsageQuery("");
              setUsageToolFilter("");
              setUsageStatusFilter("");
              setUsagePage(1);
              void loadUsage(usageRange, 1, "", "", "");
            }}
          />
        ) : (
          <div className="slim-scroll overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="text-fg-muted border-b border-subtle">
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
                  <tr
                    key={log.id}
                    className="border-b border-subtle last:border-b-0 hover:bg-hover/40 transition-colors"
                  >
                    <td className="py-2 pr-4 whitespace-nowrap tabular-nums text-fg-secondary">
                      {formatDateTime(log.createdAt)}
                    </td>
                    <td className="max-w-[180px] py-2 pr-3">
                      <div className="truncate" title={log.userEmail ?? log.userId}>
                        {log.userEmail ?? log.userId}
                      </div>
                    </td>
                    <td className="py-2 pr-3">
                      <span className="inline-flex items-center gap-1">
                        {log.toolName === "web_fetch" ? (
                          <Globe className="h-3 w-3" aria-hidden="true" />
                        ) : (
                          <Search className="h-3 w-3" aria-hidden="true" />
                        )}
                        <span>{formatWebToolNameLabel(log.toolName)}</span>
                      </span>
                    </td>
                    <td className="py-2 pr-3">{formatWebToolProviderTypeLabel(log.providerType)}</td>
                    <td className="font-code max-w-[220px] truncate py-2 pr-3" title={log.queryOrDomain}>
                      {log.queryOrDomain}
                    </td>
                    <td className="font-code py-2 pr-3 tabular-nums">{log.resultCount}</td>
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
                    <td className="font-code py-2 text-right tabular-nums">{log.latencyMs}ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <TablePagination
          testId="web-tools-usage-pagination"
          page={usagePage}
          pageSize={USAGE_PAGE_SIZE}
          total={usageTotal}
          itemCount={usageLogs.length}
          loading={loading || usageLoading}
          onPageChange={(nextPage) => {
            setUsagePage(nextPage);
            void loadUsage(usageRange, nextPage, appliedUsageQuery, usageToolFilter, usageStatusFilter);
          }}
        />
      </PanelCard>
    </div>
  );
};
