import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Plus, RefreshCw, RotateCcw, Save, ShieldAlert, X } from "lucide-react";
import {
  DEFAULT_ALLOWED_PERMISSION_MODES,
  normalizeAllowedPermissionModes,
  normalizePermissionMode,
  normalizeToolRulePatternList,
  PERMISSION_MODE_METADATA,
  PERMISSION_MODES,
  type OrganizationSummary,
  type PermissionMode
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button, Input, Select, Switch, Textarea } from "@tracking-harness/ui/primitives";
import { formatPermissionModeLabel } from "../utils/labels.js";
import { AdminModal, PanelCard, StatusBadge } from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";

const ALL_MODES: PermissionMode[] = [...PERMISSION_MODES];
const DEFAULT_ALLOWED_MODES: PermissionMode[] = [...DEFAULT_ALLOWED_PERMISSION_MODES];
const STANDARD_MODE_METADATA = PERMISSION_MODE_METADATA.filter((meta) => !meta.dangerous);
const DANGEROUS_MODE_METADATA = PERMISSION_MODE_METADATA.filter((meta) => meta.dangerous);
const SUGGESTED_SENSITIVE_TOOLS = ["execute", "delete", "edit_file", "write_file", "browser_*", "web_*", "mcp__*"];

interface PolicyDraftSnapshot {
  name: string;
  defaultMode: PermissionMode;
  allowedModes: PermissionMode[];
  deniedTools: string[];
  maxSandboxes: string;
  maxRunning: string;
  retentionDays: string;
  idleTimeoutMinutes: string;
  maxBrowserSlots: string;
  browserLeaseIdleTimeoutSec: string;
  browserTakeoverTimeoutSec: string;
  sandboxImage: string;
  prefix: string;
}

function parseDeniedToolPatterns(raw: string): string[] {
  return raw
    .split(/[\s,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeIntDraft(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^-?\d+$/.test(trimmed)) {
    return String(Number(trimmed));
  }
  return trimmed;
}

function parseStrictIntField(
  raw: string,
  label: string,
  min: number,
  max?: number
): { value?: number; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { error: `${label}不能为空。` };
  }
  if (!/^-?\d+$/.test(trimmed)) {
    return { error: `${label}必须为整数。` };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    return { error: `${label}数值超出有效范围。` };
  }
  if (parsed < min) {
    return { error: `${label}不能小于 ${min}。` };
  }
  if (max !== undefined && parsed > max) {
    return { error: `${label}不能大于 ${max}。` };
  }
  return { value: parsed };
}

function normalizeOrgSnapshot(org: OrganizationSummary): PolicyDraftSnapshot {
  const allowed = normalizeAllowedPermissionModes(org.allowedPermissionModes);
  const safeAllowed = allowed.length > 0 ? allowed : [...DEFAULT_ALLOWED_MODES];
  const normalizedDefault = normalizePermissionMode(org.defaultPermissionMode);
  const safeDefault = safeAllowed.includes(normalizedDefault)
    ? normalizedDefault
    : safeAllowed[0]!;
  return {
    name: org.name.trim(),
    defaultMode: safeDefault,
    allowedModes: safeAllowed,
    deniedTools: normalizeToolRulePatternList(org.deniedTools ?? []),
    maxSandboxes: String(org.maxRetainedSessionSpaces ?? org.maxSandboxes ?? 50),
    maxRunning: String(org.maxRunningSessionSpaces ?? org.maxRunningSandboxes ?? 20),
    retentionDays: String(org.sessionSpaceRetentionDays ?? 30),
    idleTimeoutMinutes: String(org.sessionSpaceIdleTimeoutMinutes ?? 30),
    maxBrowserSlots: String(org.maxBrowserSlots ?? 5),
    browserLeaseIdleTimeoutSec: String(org.browserLeaseIdleTimeoutSec ?? 300),
    browserTakeoverTimeoutSec: String(org.browserTakeoverTimeoutSec ?? 600),
    sandboxImage: org.sandboxImage.trim(),
    prefix: org.systemInstructionsPrefix
  };
}

function serializeComparableSnapshot(draft: PolicyDraftSnapshot): string {
  const allowed = ALL_MODES.filter((m) => draft.allowedModes.includes(m));
  const safeAllowed = allowed.length > 0 ? allowed : [...DEFAULT_ALLOWED_MODES];
  const safeDefault = safeAllowed.includes(draft.defaultMode)
    ? draft.defaultMode
    : safeAllowed[0]!;
  return JSON.stringify({
    name: draft.name.trim(),
    defaultMode: safeDefault,
    allowedModes: safeAllowed,
    deniedTools: normalizeToolRulePatternList(draft.deniedTools),
    maxSandboxes: normalizeIntDraft(draft.maxSandboxes),
    maxRunning: normalizeIntDraft(draft.maxRunning),
    retentionDays: normalizeIntDraft(draft.retentionDays),
    idleTimeoutMinutes: normalizeIntDraft(draft.idleTimeoutMinutes),
    maxBrowserSlots: normalizeIntDraft(draft.maxBrowserSlots),
    browserLeaseIdleTimeoutSec: normalizeIntDraft(draft.browserLeaseIdleTimeoutSec),
    browserTakeoverTimeoutSec: normalizeIntDraft(draft.browserTakeoverTimeoutSec),
    sandboxImage: draft.sandboxImage.trim(),
    prefix: draft.prefix
  });
}

/**
 * 组织安全策略与容器资源池上限视图：默认与允许的权限模式、组织级禁用工具黑名单、系统前置指令约束与会话空间并发与保留配额。
 * @author ding.shichen
 */
export const PolicyView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
  isPlatformAdmin?: boolean;
}> = ({ client, canWrite, isPlatformAdmin = false }) => {
  const [org, setOrg] = useState<OrganizationSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState("");
  const [defaultMode, setDefaultMode] = useState<PermissionMode>("auto");
  const [allowedModes, setAllowedModes] = useState<PermissionMode[]>(DEFAULT_ALLOWED_MODES);
  const [deniedTools, setDeniedTools] = useState<string[]>([]);
  const [toolPatternDraft, setToolPatternDraft] = useState("");
  const [maxSandboxes, setMaxSandboxes] = useState("50");
  const [maxRunning, setMaxRunning] = useState("20");
  const [retentionDays, setRetentionDays] = useState("30");
  const [idleTimeoutMinutes, setIdleTimeoutMinutes] = useState("30");
  const [maxBrowserSlots, setMaxBrowserSlots] = useState("5");
  const [browserLeaseIdleTimeoutSec, setBrowserLeaseIdleTimeoutSec] = useState("300");
  const [browserTakeoverTimeoutSec, setBrowserTakeoverTimeoutSec] = useState("600");
  const [sandboxImage, setSandboxImage] = useState("");
  const [prefix, setPrefix] = useState("");

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resourcesOpen, setResourcesOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [pendingBypassConfirm, setPendingBypassConfirm] = useState<{
    payload: Parameters<AdminControlCenterClient["updateOrganization"]>[0];
    autoMergedCount: number;
  } | null>(null);
  const [bypassConfirmChecked, setBypassConfirmChecked] = useState(false);
  const toast = useAdminToast();

  const applyOrgSnapshot = (data: OrganizationSummary) => {
    const snap = normalizeOrgSnapshot(data);
    setName(snap.name);
    setDefaultMode(snap.defaultMode);
    setAllowedModes(snap.allowedModes);
    setDeniedTools(snap.deniedTools);
    setToolPatternDraft("");
    setMaxSandboxes(snap.maxSandboxes);
    setMaxRunning(snap.maxRunning);
    setRetentionDays(snap.retentionDays);
    setIdleTimeoutMinutes(snap.idleTimeoutMinutes);
    setMaxBrowserSlots(snap.maxBrowserSlots);
    setBrowserLeaseIdleTimeoutSec(snap.browserLeaseIdleTimeoutSec);
    setBrowserTakeoverTimeoutSec(snap.browserTakeoverTimeoutSec);
    setSandboxImage(snap.sandboxImage);
    setPrefix(snap.prefix);
  };

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await client.getOrganization();
      setOrg(data);
      applyOrgSnapshot(data);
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

  const pendingDeniedTools = useMemo(
    () => parseDeniedToolPatterns(toolPatternDraft),
    [toolPatternDraft]
  );

  const effectiveDeniedTools = useMemo(
    () => normalizeToolRulePatternList([...deniedTools, ...pendingDeniedTools]),
    [deniedTools, pendingDeniedTools]
  );

  const savedSignature = useMemo(
    () => (org ? serializeComparableSnapshot(normalizeOrgSnapshot(org)) : ""),
    [org]
  );

  const draftSignature = serializeComparableSnapshot({
    name,
    defaultMode,
    allowedModes,
    deniedTools: effectiveDeniedTools,
    maxSandboxes,
    maxRunning,
    retentionDays,
    idleTimeoutMinutes,
    maxBrowserSlots,
    browserLeaseIdleTimeoutSec,
    browserTakeoverTimeoutSec,
    sandboxImage,
    prefix
  });

  const isDirty = Boolean(
    org && (draftSignature !== savedSignature || toolPatternDraft.trim().length > 0)
  );

  const toggleAllowedMode = (mode: PermissionMode) => {
    if (!canWrite) return;
    const isRemoving = allowedModes.includes(mode);
    if (isRemoving && allowedModes.length <= 1) return;
    const next = isRemoving
      ? allowedModes.filter((m) => m !== mode)
      : ALL_MODES.filter((m) => allowedModes.includes(m) || m === mode);
    setAllowedModes(next);
    if (!next.includes(defaultMode)) {
      setDefaultMode(next[0]!);
    }
  };

  const addDeniedToolPattern = (patternRaw: string) => {
    if (!canWrite) return;
    const parts = parseDeniedToolPatterns(patternRaw);
    if (parts.length === 0) return;
    setDeniedTools((prev) => normalizeToolRulePatternList([...prev, ...parts]));
    setToolPatternDraft("");
  };

  const removeDeniedToolPattern = (pattern: string) => {
    if (!canWrite) return;
    setDeniedTools((prev) => prev.filter((item) => item !== pattern));
  };

  const handleDiscard = () => {
    if (!org || saving) return;
    applyOrgSnapshot(org);
    setError(null);
  };

  const savedAllowedModes = useMemo(
    () => (org ? normalizeOrgSnapshot(org).allowedModes : DEFAULT_ALLOWED_MODES),
    [org]
  );

  const commitSave = async (
    payload: Parameters<AdminControlCenterClient["updateOrganization"]>[0],
    autoMergedCount: number
  ) => {
    setSaving(true);
    try {
      const updated = await client.updateOrganization(payload);
      setOrg(updated);
      applyOrgSnapshot(updated);
      setPendingBypassConfirm(null);
      setBypassConfirmChecked(false);
      toast.success(
        autoMergedCount > 0
          ? `已自动合入 ${autoMergedCount} 条黑名单草稿并保存组织安全策略`
          : "已保存组织安全策略并同步生效"
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite || saving) return;
    setError(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      const msg = "组织名称不能为空。";
      setError(msg);
      toast.error(msg);
      return;
    }

    const browserSlotCap = isPlatformAdmin ? 100 : (org?.maxBrowserSlots ?? 5);
    const maxRunningRes = parseStrictIntField(maxRunning, "最大同时运行会话空间数", 1);
    const maxSandboxesRes = parseStrictIntField(maxSandboxes, "最大保留会话空间数", 1);
    const retentionDaysRes = parseStrictIntField(retentionDays, "会话空间保留天数", 1);
    const idleTimeoutRes = parseStrictIntField(idleTimeoutMinutes, "闲置自动停止（分钟）", 5, 10080);
    const maxBrowserSlotsRes = parseStrictIntField(
      maxBrowserSlots,
      "最大浏览器并发槽位数",
      0,
      browserSlotCap
    );
    const browserIdleRes = parseStrictIntField(
      browserLeaseIdleTimeoutSec,
      "浏览器闲置回收（秒）",
      30,
      3600
    );
    const browserTakeoverRes = parseStrictIntField(
      browserTakeoverTimeoutSec,
      "人工接管超时（秒）",
      60,
      3600
    );

    const resourceError =
      maxRunningRes.error ??
      maxSandboxesRes.error ??
      (maxRunningRes.value !== undefined &&
      maxSandboxesRes.value !== undefined &&
      maxRunningRes.value > maxSandboxesRes.value
        ? "最大同时运行会话空间数不能大于最大保留会话空间数。"
        : undefined) ??
      retentionDaysRes.error ??
      idleTimeoutRes.error ??
      maxBrowserSlotsRes.error ??
      browserIdleRes.error ??
      browserTakeoverRes.error;

    if (resourceError) {
      setResourcesOpen(true);
      setError(resourceError);
      toast.error(resourceError);
      return;
    }

    const baseDenied = normalizeToolRulePatternList(deniedTools);
    const mergedDeniedTools = normalizeToolRulePatternList([...baseDenied, ...pendingDeniedTools]);
    const autoMergedCount = mergedDeniedTools.length - baseDenied.length;

    const nextAllowed = ALL_MODES.filter((m) => allowedModes.includes(m));
    const safeAllowed = nextAllowed.length > 0 ? nextAllowed : [...DEFAULT_ALLOWED_MODES];
    const safeDefault = safeAllowed.includes(defaultMode) ? defaultMode : safeAllowed[0]!;
    const payload: Parameters<AdminControlCenterClient["updateOrganization"]>[0] = {
      name: trimmedName,
      defaultPermissionMode: safeDefault,
      allowedPermissionModes: safeAllowed,
      deniedTools: mergedDeniedTools,
      maxRunningSessionSpaces: maxRunningRes.value!,
      maxRetainedSessionSpaces: maxSandboxesRes.value!,
      sessionSpaceRetentionDays: retentionDaysRes.value!,
      sessionSpaceIdleTimeoutMinutes: idleTimeoutRes.value!,
      maxBrowserSlots: maxBrowserSlotsRes.value!,
      browserLeaseIdleTimeoutSec: browserIdleRes.value!,
      browserTakeoverTimeoutSec: browserTakeoverRes.value!,
      sandboxImage: sandboxImage.trim(),
      systemInstructionsPrefix: prefix
    };

    const enablingBypassPermissions =
      !savedAllowedModes.includes("bypass_permissions") &&
      safeAllowed.includes("bypass_permissions");

    if (enablingBypassPermissions) {
      setBypassConfirmChecked(false);
      setPendingBypassConfirm({ payload, autoMergedCount });
      return;
    }

    await commitSave(payload, autoMergedCount);
  };

  const visibleAllowedModes = ALL_MODES.filter((m) => allowedModes.includes(m));
  const effectiveDefaultMode = visibleAllowedModes.includes(defaultMode)
    ? defaultMode
    : (visibleAllowedModes[0] ?? "auto");

  const resourcesSummary = `运行上限 ${maxRunning.trim() || "—"} · 保留上限 ${maxSandboxes.trim() || "—"} · 保留 ${retentionDays.trim() || "—"} 天 · 闲置 ${idleTimeoutMinutes.trim() || "—"} 分钟 · 浏览器槽位 ${maxBrowserSlots.trim() || "—"}`;
  const trimmedImage = sandboxImage.trim();
  const trimmedPrefix = prefix.trim();
  const advancedSummary = `沙箱镜像 ${trimmedImage || "未配置"} · ${
    trimmedPrefix ? `已配置前置提示词（${trimmedPrefix.length} 字）` : "未配置前置提示词"
  }`;

  return (
    <div className="space-y-4" data-testid="admin-policy-view">
      {!org && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="font-editorial text-xl font-semibold">安全策略</h1>
          <Button
            type="button"
            variant="secondary"
            size="md"
            disabled={loading}
            data-testid="policy-refresh-btn"
            onClick={() => void load()}
            className="gap-1.5 px-3 py-1.5 font-normal"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </Button>
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      {org && (
        <form onSubmit={(e) => void handleSave(e)} noValidate className="space-y-4 text-xs">
          <div className="sticky top-0 z-20 -mx-1 bg-canvas px-1 py-1">
            <div
              data-testid="policy-save-bar"
              className={
                canWrite && isDirty
                  ? "flex min-h-[46px] flex-wrap items-center justify-between gap-3 rounded-2xl border border-accent bg-elevated px-3.5 py-1.5 shadow-popover transition-colors"
                  : "flex min-h-[46px] flex-wrap items-center justify-between gap-3 rounded-2xl border border-transparent py-1.5 transition-colors"
              }
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                <h1 className="font-editorial text-xl font-semibold">安全策略</h1>
                {canWrite && isDirty && (
                  <StatusBadge tone="warn" label="存在未保存变更" />
                )}
              </div>

              <div className="flex shrink-0 items-center gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  disabled={loading || saving}
                  data-testid="policy-refresh-btn"
                  onClick={() => void load()}
                  className="gap-1.5 px-3 py-1.5 font-normal"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
                  <span>刷新</span>
                </Button>
                {canWrite && isDirty && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="md"
                    disabled={saving}
                    data-testid="policy-discard-btn"
                    onClick={handleDiscard}
                    className="gap-1.5 font-normal"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>放弃修改</span>
                  </Button>
                )}
                {canWrite && isDirty && (
                  <Button
                    type="submit"
                    variant="primary"
                    size="md"
                    disabled={saving}
                    className="gap-1.5"
                  >
                    <Save className="h-3.5 w-3.5" />
                    <span>{saving ? "保存中..." : "保存组织策略"}</span>
                  </Button>
                )}
              </div>
            </div>
          </div>

          <PanelCard title="基本信息" data-testid="policy-section-basic">
            <div className="max-w-2xl">
              <label
                htmlFor="org-policy-name"
                className="mb-1 block font-medium text-fg-secondary"
              >
                组织名称
              </label>
              <Input
                id="org-policy-name"
                type="text"
                surface="composer"
                controlSize="md"
                fullWidth
                disabled={!canWrite}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
          </PanelCard>

          <PanelCard title="权限与工具" data-testid="policy-section-permissions">
            <div className="max-w-2xl space-y-4">
              <div>
                <label
                  htmlFor="org-policy-default-mode"
                  className="mb-1 block font-medium text-fg-secondary"
                >
                  默认权限模式
                </label>
                <Select
                  id="org-policy-default-mode"
                  aria-label="默认权限模式"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  disabled={!canWrite}
                  value={effectiveDefaultMode}
                  onValueChange={(val) => {
                    setDefaultMode(val as PermissionMode);
                  }}
                  options={visibleAllowedModes.map((m) => ({
                    value: m,
                    label: formatPermissionModeLabel(m)
                  }))}
                />
              </div>

              <div className="space-y-3">
                <div>
                  <div className="mb-1.5 font-medium text-fg-secondary">
                    允许使用的权限模式
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {STANDARD_MODE_METADATA.map((meta) => {
                      const m = meta.value;
                      const checked = allowedModes.includes(m);
                      const isLastChecked = checked && allowedModes.length <= 1;
                      const label = formatPermissionModeLabel(m);
                      return (
                        <button
                          key={m}
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          disabled={!canWrite || isLastChecked}
                          data-testid={`policy-mode-toggle-${m}`}
                          onClick={() => toggleAllowedMode(m)}
                          className={`inline-flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-1.5 font-medium transition disabled:cursor-not-allowed disabled:opacity-60 ${
                            checked
                              ? "border-accent bg-accent-soft text-accent"
                              : "border-subtle bg-composer text-fg-secondary hover:border-strong hover:bg-hover"
                          }`}
                        >
                          <span
                            aria-hidden="true"
                            className={`inline-flex h-3.5 w-3.5 items-center justify-center rounded border ${
                              checked
                                ? "border-accent bg-accent text-on-solid"
                                : "border-strong bg-elevated"
                            }`}
                          >
                            {checked && <Check className="h-2.5 w-2.5" />}
                          </span>
                          <span>{label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {DANGEROUS_MODE_METADATA.map((meta) => {
                  const m = meta.value;
                  const checked = allowedModes.includes(m);
                  const isLastChecked = checked && allowedModes.length <= 1;
                  const label = formatPermissionModeLabel(m);
                  const scopeOrgName = name.trim() || org.name;
                  return (
                    <div
                      key={m}
                      data-testid="policy-bypass-section"
                      className="border-t border-subtle pt-3"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          disabled={!canWrite || isLastChecked}
                          data-testid={`policy-mode-toggle-${m}`}
                          onClick={() => toggleAllowedMode(m)}
                          className={`inline-flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-1.5 font-medium transition disabled:cursor-not-allowed disabled:opacity-60 ${
                            checked
                              ? "border-danger/50 bg-status-danger-bg text-danger"
                              : "border-subtle bg-composer text-fg-secondary hover:border-strong hover:bg-hover"
                          }`}
                        >
                          <span
                            aria-hidden="true"
                            className={`inline-flex h-3.5 w-3.5 items-center justify-center rounded border ${
                              checked
                                ? "border-danger bg-danger text-on-solid"
                                : "border-strong bg-elevated"
                            }`}
                          >
                            {checked && <Check className="h-2.5 w-2.5" />}
                          </span>
                          <span>{label}</span>
                        </button>
                        <StatusBadge
                          tone={checked ? "danger" : "warn"}
                          label={checked ? "高风险已开启" : "高风险 · 默认关闭"}
                        />
                        <span className="text-[11px] text-fg-muted">
                          放行工具审批，保存需二次确认并记录审计
                        </span>
                      </div>

                      {checked && (
                        <div
                          role="note"
                          data-testid="policy-bypass-risk-banner"
                          className="mt-2.5 flex items-start gap-2 rounded-xl border border-danger/30 bg-status-danger-bg px-3 py-2.5 text-[11px] leading-relaxed text-danger"
                        >
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <div className="space-y-1">
                            <div className="font-medium">
                              影响范围：组织「{scopeOrgName}」全部成员与工作台会话
                            </div>
                            <div className="text-fg-secondary">
                              开启后，成员切换至「{label}」将自动跳过命令执行、文件修改与外部工具调用审批（组织级强制禁用工具黑名单仍保持生效）。本次变更及确认结果将写入组织审计日志。
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="space-y-2">
                <label
                  htmlFor="org-denied-tools-input"
                  className="flex items-center gap-1.5 font-medium text-fg-secondary"
                >
                  <ShieldAlert className="h-3.5 w-3.5 text-danger" />
                  <span>组织级强制禁用工具黑名单</span>
                </label>

                {deniedTools.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5" data-testid="policy-denied-tools-list">
                    {deniedTools.map((pattern) => (
                      <span
                        key={pattern}
                        className="font-code inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] bg-status-danger-bg text-danger border border-subtle"
                      >
                        <span>{pattern}</span>
                        {canWrite && (
                          <button
                            type="button"
                            aria-label={`移除禁用工具 ${pattern}`}
                            onClick={() => removeDeniedToolPattern(pattern)}
                            className="rounded p-0.5 hover:opacity-75"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}
                      </span>
                    ))}
                  </div>
                ) : !canWrite ? (
                  <div className="text-[11px] text-fg-muted">无</div>
                ) : null}

                {canWrite && (
                  <div className="space-y-2">
                    <div className="flex gap-2">
                      <Input
                        id="org-denied-tools-input"
                        data-testid="policy-denied-tools-input"
                        type="text"
                        surface="composer"
                        controlSize="md"
                        fullWidth
                        value={toolPatternDraft}
                        onChange={(e) => {
                          setToolPatternDraft(e.target.value);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            addDeniedToolPattern(toolPatternDraft);
                          }
                        }}
                        placeholder="输入工具名或通配符，例如 execute、delete、mcp__danger_*"
                        className="font-code min-w-0 flex-1"
                      />
                      <Button
                        type="button"
                        variant="secondary"
                        size="md"
                        data-testid="policy-denied-tools-add-btn"
                        onClick={() => addDeniedToolPattern(toolPatternDraft)}
                        className="shrink-0 gap-1"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>添加规则</span>
                      </Button>
                    </div>
                    {pendingDeniedTools.length > 0 && (
                      <div
                        data-testid="policy-denied-tools-draft-hint"
                        className="text-[11px] text-fg-muted"
                      >
                        保存时将自动合入 {pendingDeniedTools.length} 条待添加规则（也可按回车立即添加）
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span className="text-fg-muted">快捷添加：</span>
                      {SUGGESTED_SENSITIVE_TOOLS.map((preset) => {
                        const exists = deniedTools.includes(preset);
                        return (
                          <Button
                            key={preset}
                            type="button"
                            variant="secondary"
                            size="xs"
                            disabled={exists}
                            onClick={() => addDeniedToolPattern(preset)}
                            className="font-code bg-sidebar py-0.5 font-normal text-fg-secondary"
                          >
                            + {preset}
                          </Button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </PanelCard>

          <PanelCard
            data-testid="policy-section-resources"
            headerNoMargin={!resourcesOpen}
            header={
              <button
                type="button"
                data-testid="policy-section-resources-toggle"
                aria-expanded={resourcesOpen}
                aria-controls="policy-section-resources-panel"
                onClick={() => setResourcesOpen((prev) => !prev)}
                className="flex w-full items-center justify-between gap-3 text-left"
              >
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                  <span className="text-sm font-semibold text-fg">资源与保留</span>
                  {!resourcesOpen && (
                    <span
                      data-testid="policy-section-resources-summary"
                      className="font-code text-[11px] font-normal text-fg-muted"
                    >
                      {resourcesSummary}
                    </span>
                  )}
                </div>
                {resourcesOpen ? (
                  <ChevronDown className="h-4 w-4 shrink-0 text-fg-muted" aria-hidden="true" />
                ) : (
                  <ChevronRight className="h-4 w-4 shrink-0 text-fg-muted" aria-hidden="true" />
                )}
              </button>
            }
          >
            {resourcesOpen && (
              <div
                id="policy-section-resources-panel"
                className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-4"
              >
                <div>
                  <label
                    htmlFor="org-policy-max-running"
                    className="mb-1 block font-medium text-fg-secondary"
                  >
                    最大同时运行会话空间数
                  </label>
                  <Input
                    id="org-policy-max-running"
                    type="number"
                    min={1}
                    surface="composer"
                    controlSize="md"
                    fullWidth
                    disabled={!canWrite}
                    value={maxRunning}
                    onChange={(e) => {
                      setMaxRunning(e.target.value);
                      if (error) setError(null);
                    }}
                    className="font-code"
                  />
                </div>
                <div>
                  <label
                    htmlFor="org-policy-max-sandboxes"
                    className="mb-1 block font-medium text-fg-secondary"
                  >
                    最大保留会话空间数
                  </label>
                  <Input
                    id="org-policy-max-sandboxes"
                    type="number"
                    min={1}
                    surface="composer"
                    controlSize="md"
                    fullWidth
                    disabled={!canWrite}
                    value={maxSandboxes}
                    onChange={(e) => {
                      setMaxSandboxes(e.target.value);
                      if (error) setError(null);
                    }}
                    className="font-code"
                  />
                </div>
                <div>
                  <label
                    htmlFor="org-policy-retention-days"
                    className="mb-1 block font-medium text-fg-secondary"
                  >
                    会话空间保留天数
                  </label>
                  <Input
                    id="org-policy-retention-days"
                    type="number"
                    min={1}
                    surface="composer"
                    controlSize="md"
                    fullWidth
                    disabled={!canWrite}
                    value={retentionDays}
                    onChange={(e) => {
                      setRetentionDays(e.target.value);
                      if (error) setError(null);
                    }}
                    className="font-code"
                  />
                </div>
                <div>
                  <label
                    htmlFor="org-policy-idle-timeout-minutes"
                    className="mb-1 block font-medium text-fg-secondary"
                  >
                    闲置自动停止（分钟）
                  </label>
                  <Input
                    id="org-policy-idle-timeout-minutes"
                    type="number"
                    min={5}
                    max={10080}
                    surface="composer"
                    controlSize="md"
                    fullWidth
                    disabled={!canWrite}
                    value={idleTimeoutMinutes}
                    onChange={(e) => {
                      setIdleTimeoutMinutes(e.target.value);
                      if (error) setError(null);
                    }}
                    className="font-code"
                  />
                </div>
                <div>
                  <label
                    htmlFor="org-policy-max-browser-slots"
                    className="mb-1 block font-medium text-fg-secondary"
                  >
                    最大浏览器并发槽位数
                  </label>
                  <Input
                    id="org-policy-max-browser-slots"
                    type="number"
                    min={0}
                    max={isPlatformAdmin ? 100 : (org?.maxBrowserSlots ?? 5)}
                    surface="composer"
                    controlSize="md"
                    fullWidth
                    disabled={!canWrite}
                    value={maxBrowserSlots}
                    onChange={(e) => {
                      setMaxBrowserSlots(e.target.value);
                      if (error) setError(null);
                    }}
                    className="font-code"
                  />
                  {!isPlatformAdmin && (
                    <div className="mt-1 text-[11px] text-fg-muted">
                      上限 {org?.maxBrowserSlots ?? 5}（仅平台管理员可调高）
                    </div>
                  )}
                </div>
                <div>
                  <label
                    htmlFor="org-policy-browser-idle-timeout-sec"
                    className="mb-1 block font-medium text-fg-secondary"
                  >
                    浏览器闲置回收（秒）
                  </label>
                  <Input
                    id="org-policy-browser-idle-timeout-sec"
                    type="number"
                    min={30}
                    max={3600}
                    surface="composer"
                    controlSize="md"
                    fullWidth
                    disabled={!canWrite}
                    value={browserLeaseIdleTimeoutSec}
                    onChange={(e) => {
                      setBrowserLeaseIdleTimeoutSec(e.target.value);
                      if (error) setError(null);
                    }}
                    className="font-code"
                  />
                </div>
                <div>
                  <label
                    htmlFor="org-policy-browser-takeover-timeout-sec"
                    className="mb-1 block font-medium text-fg-secondary"
                  >
                    人工接管超时（秒）
                  </label>
                  <Input
                    id="org-policy-browser-takeover-timeout-sec"
                    type="number"
                    min={60}
                    max={3600}
                    surface="composer"
                    controlSize="md"
                    fullWidth
                    disabled={!canWrite}
                    value={browserTakeoverTimeoutSec}
                    onChange={(e) => {
                      setBrowserTakeoverTimeoutSec(e.target.value);
                      if (error) setError(null);
                    }}
                    className="font-code"
                  />
                </div>
              </div>
            )}
          </PanelCard>

          <PanelCard
            data-testid="policy-section-advanced"
            headerNoMargin={!advancedOpen}
            header={
              <button
                type="button"
                data-testid="policy-section-advanced-toggle"
                aria-expanded={advancedOpen}
                aria-controls="policy-section-advanced-panel"
                onClick={() => setAdvancedOpen((prev) => !prev)}
                className="flex w-full items-center justify-between gap-3 text-left"
              >
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                  <span className="text-sm font-semibold text-fg">高级</span>
                  {!advancedOpen && (
                    <span
                      data-testid="policy-section-advanced-summary"
                      className="font-code text-[11px] font-normal text-fg-muted"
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
            }
          >
            {advancedOpen && (
              <div id="policy-section-advanced-panel" className="max-w-2xl space-y-4">
                <div>
                  <label
                    htmlFor="org-policy-sandbox-image"
                    className="mb-1 block font-medium text-fg-secondary"
                  >
                    默认沙箱容器镜像
                  </label>
                  <Input
                    id="org-policy-sandbox-image"
                    type="text"
                    surface="composer"
                    controlSize="md"
                    fullWidth
                    disabled={!canWrite}
                    value={sandboxImage}
                    onChange={(e) => {
                      setSandboxImage(e.target.value);
                    }}
                    className="font-code"
                  />
                </div>

                <div>
                  <label
                    htmlFor="org-policy-system-prefix"
                    className="mb-1 block font-medium text-fg-secondary"
                  >
                    组织强制前置系统提示词约束
                  </label>
                  <Textarea
                    id="org-policy-system-prefix"
                    rows={4}
                    surface="composer"
                    controlSize="md"
                    fullWidth
                    disabled={!canWrite}
                    value={prefix}
                    onChange={(e) => {
                      setPrefix(e.target.value);
                    }}
                    placeholder="例如：始终遵守公司安全红线，禁止外发未授权源码..."
                  />
                </div>
              </div>
            )}
          </PanelCard>
        </form>
      )}

      <AdminModal
        open={Boolean(pendingBypassConfirm)}
        title="确认启用「跳过权限」模式"
        subtitle="高危权限策略变更需确认组织影响范围与工具执行风险"
        data-testid="policy-bypass-confirm-modal"
        maxWidthClass="max-w-lg"
        onClose={() => {
          if (saving) return;
          setPendingBypassConfirm(null);
          setBypassConfirmChecked(false);
        }}
      >
        <div className="space-y-4 text-xs">
          <div className="rounded-xl border border-danger/40 bg-status-danger-bg p-3 text-danger">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div className="space-y-1.5 leading-relaxed">
                <div className="font-semibold">
                  组织范围：{pendingBypassConfirm?.payload.name || org?.name || "当前组织"}（全部成员与会话）
                </div>
                <div className="text-fg-secondary">
                  启用后，组织内成员在对话中选择「跳过权限」时，终端命令执行、文件修改与删除以及外部工具调用将直接放行，不再要求逐项确认（仅组织强制禁用工具黑名单仍保持拦截）。
                </div>
                <div className="text-fg-secondary">
                  本次操作人、策略前后变更及风险确认结果将完整记录至组织审计日志。
                </div>
              </div>
            </div>
          </div>

          <label className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-subtle bg-sidebar px-3 py-2.5 text-fg">
            <Switch
              checked={bypassConfirmChecked}
              onCheckedChange={setBypassConfirmChecked}
              disabled={saving}
              aria-label="我已了解上述组织范围与工具执行风险，确认启用「跳过权限」"
              data-testid="policy-bypass-confirm-switch"
            />
            <span className="leading-snug">
              我已了解上述组织范围与工具执行风险，确认启用「跳过权限」
            </span>
          </label>

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="secondary"
              size="md"
              disabled={saving}
              data-testid="policy-bypass-confirm-cancel"
              onClick={() => {
                setPendingBypassConfirm(null);
                setBypassConfirmChecked(false);
              }}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="dangerSolid"
              size="md"
              disabled={!bypassConfirmChecked || saving}
              data-testid="policy-bypass-confirm-submit"
              onClick={() => {
                if (!pendingBypassConfirm || !bypassConfirmChecked || saving) return;
                void commitSave(
                  {
                    ...pendingBypassConfirm.payload,
                    confirmBypassPermissions: true
                  },
                  pendingBypassConfirm.autoMergedCount
                );
              }}
            >
              {saving ? "保存中..." : "确认启用并保存"}
            </Button>
          </div>
        </div>
      </AdminModal>
    </div>
  );
};
