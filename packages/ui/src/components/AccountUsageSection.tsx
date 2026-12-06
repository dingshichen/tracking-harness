import React, { useEffect, useState } from "react";
import {
  Building2,
  Check,
  ExternalLink,
  Laptop,
  Loader2,
  LogOut,
  Pencil,
  RefreshCw,
  Shield,
  Trash2,
  X
} from "lucide-react";
import type { BotAvatar, MyQuotaStatusItem } from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { Badge, Button, Card, Input, Select } from "../primitives/index.js";
import { BotAvatarPicker, ParticipantAvatarView, toBotAvatarInput } from "./BotAvatar.js";
import { formatLlmLogStatusLabel, formatOrgRoleLabel } from "../utils/labels.js";
import {
  formatTokenCount,
  formatUsageDateTime,
  formatUsageSourceLabel,
  formatUsdAmount,
  summarizeLocalUsage
} from "../utils/token-usage.js";

const RANGE_OPTIONS: Array<{ value: "today" | "7d" | "30d"; label: string }> = [
  { value: "today", label: "今日" },
  { value: "7d", label: "近 7 天" },
  { value: "30d", label: "近 30 天" }
];

function computeUsagePercent(used: number, max: number | null | undefined): number {
  if (!max || max <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((used / max) * 100)));
}

function getQuotaBarClass(percent: number): string {
  if (percent >= 95) return "bg-danger-solid";
  if (percent >= 75) return "bg-warn";
  return "bg-accent";
}

function isSameAvatar(a?: BotAvatar | null, b?: BotAvatar | null): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "preset" && b.kind === "preset") {
    return a.presetId === b.presetId && a.color === b.color;
  }
  if (a.kind === "upload" && b.kind === "upload") {
    return a.avatarId === b.avatarId;
  }
  return false;
}

/**
 * 渲染中控账户资料、多组织切换、个人配额进度、模型与网关用量明细、桌面端直连本地统计以及活跃设备会话管理。
 * 支持通过 `mode` 在新版分栏设置页中分别渲染「账户与安全」(`account`) 与「用量与配额」(`usage`)。
 *
 * @author ding.shichen
 */
export const AccountUsageSection: React.FC<{
  mode?: "all" | "account" | "usage";
  highlightedAnchor?: string | null;
}> = ({ mode = "all", highlightedAnchor = null }) => {
  const {
    currentUser,
    activeOrg,
    orgRole,
    organizations,
    currentSessionId,
    executionMode,
    myUsageRange,
    myUsageDashboard,
    myUsageLogs,
    myQuotas,
    myAuthSessions,
    localUsageSummary,
    sessionUsage,
    accountUsageLoading,
    accountUsageError,
    loadAccountUsageData,
    switchOrganization,
    revokeAuthSession,
    updateMyDisplayName,
    updateMyProfile,
    uploadUserAvatar,
    openControlCenterPortal,
    logoutFromControlCenter,
    setModalOpen
  } = useHarnessStore();

  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(currentUser?.displayName ?? "");
  const [nameSaving, setNameSaving] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [editingAvatar, setEditingAvatar] = useState(false);
  const [avatarDraft, setAvatarDraft] = useState<BotAvatar | null>(currentUser?.avatar ?? null);
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [avatarSaving, setAvatarSaving] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [orgSwitching, setOrgSwitching] = useState(false);
  const [orgError, setOrgError] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);

  useEffect(() => {
    setNameDraft(currentUser?.displayName ?? "");
  }, [currentUser?.displayName]);

  useEffect(() => {
    if (!editingAvatar) {
      setAvatarDraft(currentUser?.avatar ?? null);
    }
  }, [currentUser?.avatar, editingAvatar]);

  const avatarDirty = !isSameAvatar(avatarDraft, currentUser?.avatar ?? null);

  const handleSaveAvatar = async () => {
    if (avatarSaving || avatarUploading || !avatarDirty) return;
    setAvatarSaving(true);
    setAvatarError(null);
    try {
      await updateMyProfile({
        avatar: avatarDraft ? toBotAvatarInput(avatarDraft) : null
      });
      setEditingAvatar(false);
    } catch (err) {
      setAvatarError(err instanceof Error ? err.message : String(err));
    } finally {
      setAvatarSaving(false);
    }
  };

  const handleSaveName = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = nameDraft.trim();
    if (!trimmed) {
      setNameError("显示名称不能为空。");
      return;
    }
    setNameSaving(true);
    setNameError(null);
    try {
      await updateMyDisplayName(trimmed);
      setEditingName(false);
    } catch (err) {
      setNameError(err instanceof Error ? err.message : String(err));
    } finally {
      setNameSaving(false);
    }
  };

  const handleSwitchOrg = async (orgId: string) => {
    if (!orgId || orgId === activeOrg?.id) return;
    setOrgSwitching(true);
    setOrgError(null);
    try {
      await switchOrganization(orgId);
    } catch (err) {
      setOrgError(err instanceof Error ? err.message : String(err));
    } finally {
      setOrgSwitching(false);
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    setRevokingId(sessionId);
    setSessionError(null);
    try {
      await revokeAuthSession(sessionId);
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : String(err));
    } finally {
      setRevokingId(null);
    }
  };

  const totals = myUsageDashboard?.totals;
  const localOverview = summarizeLocalUsage(localUsageSummary);
  const gatewayModels = myUsageDashboard?.byModel ?? [];
  const localModels = localOverview.localModels;

  const renderQuotaCard = (quota: MyQuotaStatusItem) => {
    const maxCost = quota.maxCostUsd ?? null;
    const maxTokens = quota.maxTotalTokens ?? null;
    const hasCostLimit = maxCost !== null && maxCost > 0;
    const hasTokenLimit = maxTokens !== null && maxTokens > 0;
    const costPct = computeUsagePercent(quota.usedCostUsd, maxCost);
    const tokenPct = computeUsagePercent(quota.usedTokens, maxTokens);
    const utilPct = Math.round(quota.utilizationRatio * 100);

    return (
      <div
        key={quota.quotaId}
        data-testid={`quota-card-${quota.period}-${quota.targetType}`}
        className="space-y-2.5 rounded-xl p-3 bg-sidebar border border-subtle"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold">
            <span>{quota.period === "daily" ? "每日配额" : "每月配额"}</span>
            <span
              className="rounded px-1.5 py-0.5 text-[10px] font-medium bg-elevated text-fg-secondary"
            >
              {quota.targetType === "org" ? "组织" : "个人"}
            </span>
          </div>
          <span
            className={`font-code rounded px-1.5 py-0.5 text-[10px] ${utilPct >= 95 ? "bg-danger/10" : "bg-accent-soft"} ${utilPct >= 95 ? "text-danger" : "text-accent"}`}
          >
            已用 {utilPct}%
          </span>
        </div>

        {hasCostLimit && (
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="text-fg-secondary">费用预算</span>
              <span className="font-code text-fg">
                {formatUsdAmount(quota.usedCostUsd)} / {formatUsdAmount(maxCost)}
              </span>
            </div>
            <div
              className="h-1.5 w-full overflow-hidden rounded-full bg-hover"
            >
              <div
                className={`h-full rounded-full transition-all ${getQuotaBarClass(costPct)}`}
                style={{ width: `${costPct}%` }}
              />
            </div>
            <div className="font-code text-[10px] text-fg-muted">
              剩余 {formatUsdAmount(Math.max(0, maxCost - quota.usedCostUsd))}
            </div>
          </div>
        )}

        {hasTokenLimit && (
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="text-fg-secondary">Token 预算</span>
              <span className="font-code text-fg">
                {formatTokenCount(quota.usedTokens)} / {formatTokenCount(maxTokens)}
              </span>
            </div>
            <div
              className="h-1.5 w-full overflow-hidden rounded-full bg-hover"
            >
              <div
                className={`h-full rounded-full transition-all ${getQuotaBarClass(tokenPct)}`}
                style={{ width: `${tokenPct}%` }}
              />
            </div>
            <div className="font-code text-[10px] text-fg-muted">
              剩余 {Math.max(0, maxTokens - quota.usedTokens).toLocaleString("zh-CN")} Token
            </div>
          </div>
        )}

        {!hasCostLimit && !hasTokenLimit && (
          <div className="font-code text-[11px] text-fg-secondary">
            已用 {quota.usedTokens.toLocaleString("zh-CN")} Token · {formatUsdAmount(quota.usedCostUsd)}（不限额度）
          </div>
        )}
      </div>
    );
  };

  const showAccountBlocks = mode === "all" || mode === "account";
  const showUsageBlock = mode === "all" || mode === "usage";
  const anchorClass = (id: string) =>
    highlightedAnchor === id ? "ring-2 ring-accent/50 transition" : "";

  return (
    <div
      className="space-y-5"
      data-testid="account-usage-section"
      data-account-mode={mode}
    >
      {/* 1. Profile & Organization Switcher */}
      {showAccountBlocks && (
      <Card
        as="section"
        variant="sidebar"
        padding="sm"
        data-setting-anchor="account-profile"
        className={`space-y-3 p-3.5 ${anchorClass("account-profile")}`}
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <ParticipantAvatarView
              type="user"
              seed={currentUser?.id || currentUser?.email || "?"}
              avatar={editingAvatar ? avatarDraft : currentUser?.avatar}
              name={currentUser?.displayName || currentUser?.email || "?"}
              size="lg"
              testId="account-profile-avatar"
            />
            <div className="min-w-0">
              {editingName ? (
                <form onSubmit={(e) => void handleSaveName(e)} className="flex flex-wrap items-center gap-1.5">
                  <Input
                    type="text"
                    aria-label="显示名称"
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    disabled={nameSaving}
                    controlSize="xs"
                    className="px-2.5"
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    size="xs"
                    aria-label="保存显示名称"
                    disabled={nameSaving}
                  >
                    {nameSaving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
                    <span>保存</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="取消修改显示名称"
                    disabled={nameSaving}
                    onClick={() => {
                      setEditingName(false);
                      setNameError(null);
                      setNameDraft(currentUser?.displayName ?? "");
                    }}
                    className="p-1"
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </form>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <span data-testid="account-display-name" className="truncate text-sm font-semibold">
                    {currentUser?.displayName || currentUser?.email || "已登录用户"}
                  </span>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="编辑显示名称"
                    title="编辑显示名称"
                    onClick={() => {
                      setNameError(null);
                      setNameDraft(currentUser?.displayName ?? "");
                      setEditingName(true);
                    }}
                    className="rounded p-1 text-fg-muted"
                  >
                    <Pencil className="h-3 w-3" />
                  </Button>
                  <Badge tone="soft" size="xs">
                    {formatOrgRoleLabel(orgRole ?? "member")}
                  </Badge>
                </div>
              )}
              <div className="font-code mt-0.5 truncate text-[11px] text-fg-secondary">
                {currentUser?.email}
              </div>
              {nameError && (
                <div role="alert" className="mt-1 text-[11px] text-danger">
                  {nameError}
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="xs"
              data-testid="account-edit-avatar-btn"
              onClick={() => {
                if (editingAvatar) {
                  setEditingAvatar(false);
                  setAvatarDraft(currentUser?.avatar ?? null);
                  setAvatarError(null);
                  return;
                }
                setAvatarDraft(currentUser?.avatar ?? null);
                setAvatarError(null);
                setEditingAvatar(true);
              }}
              className="px-2.5 py-1.5"
            >
              <span>{currentUser?.avatar ? "更换头像" : "设置头像"}</span>
            </Button>
            <Button
              variant="secondary"
              size="xs"
              onClick={() => void openControlCenterPortal()}
              className="px-2.5 py-1.5"
            >
              <ExternalLink className="h-3 w-3" />
              <span>中控门户</span>
            </Button>
            <Button
              variant="danger"
              size="xs"
              data-testid="account-sign-out-btn"
              onClick={() => {
                setModalOpen("settings", false);
                void logoutFromControlCenter();
              }}
              className="bg-elevated border border-danger/25 hover:bg-danger/10 px-2.5 py-1.5"
            >
              <LogOut className="h-3 w-3" />
              <span>退出登录</span>
            </Button>
          </div>
        </div>

        {editingAvatar && (
          <div
            data-testid="account-avatar-editor"
            className="space-y-2.5 pt-2.5 border-t border-subtle"
          >
            <BotAvatarPicker
              value={avatarDraft}
              onUploadFile={uploadUserAvatar}
              testIdPrefix="profile-avatar"
              surfaceClassName="bg-elevated"
              disabled={avatarSaving}
              onChange={(next) => {
                setAvatarDraft(next);
                setAvatarError(null);
              }}
              onUploadingChange={setAvatarUploading}
              onError={setAvatarError}
            />
            {avatarError && (
              <div role="alert" className="text-[11px] text-danger">
                {avatarError}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2">
              {(avatarDraft !== null || Boolean(currentUser?.avatar)) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="profile-avatar-clear-btn"
                  disabled={avatarSaving || avatarUploading || avatarDraft === null}
                  onClick={() => {
                    setAvatarDraft(null);
                    setAvatarError(null);
                  }}
                >
                  恢复默认
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="profile-avatar-cancel-btn"
                disabled={avatarSaving}
                onClick={() => {
                  setEditingAvatar(false);
                  setAvatarDraft(currentUser?.avatar ?? null);
                  setAvatarError(null);
                }}
              >
                取消
              </Button>
              <Button
                type="button"
                variant="primary"
                size="xs"
                data-testid="profile-avatar-save-btn"
                disabled={avatarSaving || avatarUploading || !avatarDirty}
                onClick={() => void handleSaveAvatar()}
              >
                {avatarSaving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
                <span>保存</span>
              </Button>
            </div>
          </div>
        )}

        <div
          className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-subtle"
        >
          <div className="flex items-center gap-1.5 text-[11px] text-fg-secondary">
            <Building2 className="h-3.5 w-3.5 text-accent" />
            <span>当前组织</span>
          </div>
          {organizations.length > 1 ? (
            <div className="flex items-center gap-2">
              <Select
                aria-label="当前组织"
                data-testid="account-org-select"
                value={activeOrg?.id ?? ""}
                disabled={orgSwitching}
                onChange={(e) => void handleSwitchOrg(e.target.value)}
                controlSize="xs"
                className="px-2.5 text-xs"
              >
                {organizations.map((org) => (
                  <option key={org.orgId} value={org.orgId}>
                    {org.orgName}（{formatOrgRoleLabel(org.role)}）
                  </option>
                ))}
              </Select>
              {orgSwitching && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            </div>
          ) : (
            <div
              data-testid="active-org-label"
              className="rounded-lg px-2.5 py-1 text-[11px] font-medium bg-elevated text-fg border border-subtle"
            >
              {activeOrg?.name || "默认组织"}
            </div>
          )}
        </div>
        {orgError && (
          <div role="alert" className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger">
            {orgError}
          </div>
        )}
      </Card>
      )}

      {/* 2. Usage & Quota Controls */}
      {showUsageBlock && (
      <section
        data-setting-anchor="usage-quotas"
        className={`space-y-3 ${highlightedAnchor === "usage-quotas" ? "rounded-xl p-1 ring-2 ring-accent/50 transition" : ""}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">个人配额与用量</h3>
            <p className="mt-0.5 text-[11px] text-fg-secondary">
              网关调用计入中控台配额；本地自定义供应商仅统计 Token，不计入美元费用。
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <div
              className="inline-flex rounded-lg p-0.5 bg-sidebar border border-subtle"
              role="group"
              aria-label="用量统计时间范围"
            >
              {RANGE_OPTIONS.map((opt) => {
                const selected = myUsageRange === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    data-testid={`usage-range-${opt.value}`}
                    aria-pressed={selected}
                    disabled={accountUsageLoading}
                    onClick={() => void loadAccountUsageData(opt.value)}
                    className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-60 ${
                      selected ? "bg-accent-soft text-accent" : "text-fg-secondary hover:bg-hover"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              aria-label="刷新用量与配额"
              title="刷新用量与配额"
              disabled={accountUsageLoading}
              onClick={() => void loadAccountUsageData(myUsageRange)}
              className="rounded-lg p-1.5 hover:bg-hover disabled:opacity-60 bg-sidebar border border-subtle text-fg-secondary"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${accountUsageLoading ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>

        {accountUsageError && (
          <div role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-[11px] text-danger">
            {accountUsageError}
          </div>
        )}

        {/* Quota Progress Cards */}
        {myQuotas.length === 0 ? (
          <div
            className="rounded-xl p-3 text-[11px] bg-sidebar border border-dashed border-strong text-fg-muted"
          >
            当前组织暂未对你的成员身份设置显式配额上限。
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {myQuotas.map(renderQuotaCard)}
          </div>
        )}

        {/* Summary KPI Strip */}
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <div
            className="rounded-xl p-3 bg-sidebar border border-subtle"
          >
            <div className="text-[10.5px] text-fg-muted">
              组织网关 Token
            </div>
            <div
              data-testid="kpi-org-tokens"
              className="font-code mt-1 text-base font-semibold tabular-nums"
              title={`${(totals?.orgTokens ?? 0).toLocaleString("zh-CN")} Token`}
            >
              {formatTokenCount(totals?.orgTokens ?? 0)}
            </div>
            <div className="font-code mt-0.5 text-[10px] tabular-nums text-fg-secondary">
              {(totals?.requests ?? 0).toLocaleString("zh-CN")} 次请求
            </div>
          </div>

          <div
            className="rounded-xl p-3 bg-sidebar border border-subtle"
          >
            <div className="text-[10.5px] text-fg-muted">
              组织网关费用
            </div>
            <div data-testid="kpi-org-cost" className="font-code mt-1 text-base font-semibold tabular-nums">
              {formatUsdAmount(totals?.orgCostUsd ?? 0)}
            </div>
            <div className="font-code mt-0.5 text-[10px] tabular-nums text-fg-secondary">
              输入 {formatTokenCount(totals?.inputTokens ?? 0)} / 输出 {formatTokenCount(totals?.outputTokens ?? 0)}
            </div>
          </div>

          <div
            className="rounded-xl p-3 bg-sidebar border border-subtle"
          >
            <div className="text-[10.5px] text-fg-muted">
              网关 BYOK 代理
            </div>
            <div className="font-code mt-1 text-base font-semibold tabular-nums">
              {formatTokenCount(totals?.personalByokTokens ?? 0)}
            </div>
            <div className="font-code mt-0.5 text-[10px] tabular-nums text-fg-secondary">
              预估 {formatUsdAmount(totals?.personalByokCostUsd ?? 0)}
            </div>
          </div>

          <div
            className="rounded-xl p-3 bg-sidebar border border-subtle"
          >
            <div className="text-[10.5px] text-fg-muted">
              {executionMode === "local-daemon" ? "本地用量（桌面端）" : "当前会话"}
            </div>
            <div
              data-testid="kpi-local-or-session"
              className="font-code mt-1 text-base font-semibold tabular-nums"
              title={
                executionMode === "local-daemon"
                  ? `${localOverview.totalTokens.toLocaleString("zh-CN")} Token（${localOverview.turns.toLocaleString("zh-CN")} 轮）`
                  : `${(sessionUsage?.totalTokens ?? 0).toLocaleString("zh-CN")} Token`
              }
            >
              {executionMode === "local-daemon"
                ? formatTokenCount(localOverview.totalTokens)
                : formatTokenCount(sessionUsage?.totalTokens ?? 0)}
            </div>
            <div
              data-testid="kpi-local-or-session-meta"
              className="font-code mt-0.5 text-[10px] tabular-nums text-fg-secondary"
            >
              {executionMode === "local-daemon"
                ? `${localOverview.turns.toLocaleString("zh-CN")} 轮 · 不计 USD`
                : `${(sessionUsage?.turns ?? 0).toLocaleString("zh-CN")} 轮`}
            </div>
            {executionMode === "local-daemon" &&
              (localOverview.directTokens > 0 || localOverview.mockTokens > 0) && (
                <div
                  data-testid="kpi-local-source-split"
                  className="font-code mt-0.5 text-[10px] tabular-nums text-fg-muted"
                >
                  直连 {formatTokenCount(localOverview.directTokens)} · Mock{" "}
                  {formatTokenCount(localOverview.mockTokens)}
                </div>
              )}
          </div>
        </div>

        {/* Per-Model Breakdown: Org Gateway */}
        <div
          className="space-y-2 rounded-xl p-3 bg-sidebar border border-subtle"
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold">网关模型明细</h4>
            <span className="font-code text-[10px] text-fg-muted">
              {gatewayModels.length} 个模型
            </span>
          </div>
          {gatewayModels.length === 0 ? (
            <div className="text-[11px] text-fg-muted">
              该时间范围内暂无网关模型请求记录。
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-[11px]">
                <thead>
                  <tr className="text-fg-muted border-b border-subtle">
                    <th className="py-1.5 pr-2 font-medium">模型</th>
                    <th className="py-1.5 pr-2 text-right font-medium">请求数</th>
                    <th className="py-1.5 pr-2 text-right font-medium">Token</th>
                    <th className="py-1.5 text-right font-medium">预估费用</th>
                  </tr>
                </thead>
                <tbody>
                  {gatewayModels.map((item) => (
                    <tr
                      key={item.key}
                      className="border-b border-subtle"
                    >
                      <td className="py-1.5 pr-2">
                        <div className="font-code font-medium text-fg">
                          {item.label}
                        </div>
                        {item.key !== item.label && (
                          <div className="font-code text-[10px] text-fg-muted">
                            {item.key}
                          </div>
                        )}
                      </td>
                      <td className="font-code py-1.5 pr-2 text-right text-fg-secondary">
                        {item.requests.toLocaleString("zh-CN")}
                      </td>
                      <td className="font-code py-1.5 pr-2 text-right text-fg">
                        {formatTokenCount(item.totalTokens)}
                      </td>
                      <td className="font-code py-1.5 text-right text-fg">
                        {formatUsdAmount(item.costUsd)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Desktop Local Direct Models */}
        {executionMode === "local-daemon" && (
          <div
            data-testid="local-direct-usage-card"
            className="space-y-2 rounded-xl p-3 bg-sidebar border border-subtle"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Laptop className="h-3.5 w-3.5 text-accent" />
                <h4 className="text-xs font-semibold">桌面端本地供应商明细</h4>
              </div>
              <span className="text-[10px] text-fg-muted">
                仅统计 Token · 不计 USD 费用
              </span>
            </div>
            {localModels.length === 0 ? (
              <div className="text-[11px] text-fg-muted">
                该时间范围内当前设备无本地直连或 Mock 供应商对话记录。
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead>
                    <tr className="text-fg-muted border-b border-subtle">
                      <th className="py-1.5 pr-2 font-medium">模型</th>
                      <th className="py-1.5 pr-2 font-medium">来源</th>
                      <th className="py-1.5 pr-2 text-right font-medium">轮次</th>
                      <th className="py-1.5 pr-2 text-right font-medium">Token</th>
                      <th className="py-1.5 text-right font-medium">费用</th>
                    </tr>
                  </thead>
                  <tbody>
                    {localModels.map((item) => (
                      <tr
                        key={`${item.source}:${item.providerType ?? ""}:${item.modelKey}`}
                        className="border-b border-subtle"
                      >
                        <td className="py-1.5 pr-2">
                          <div className="font-code font-medium text-fg">
                            {item.modelLabel || item.modelKey}
                          </div>
                          <div className="font-code text-[10px] text-fg-muted">
                            输入 {formatTokenCount(item.inputTokens)} / 输出 {formatTokenCount(item.outputTokens)}
                          </div>
                        </td>
                        <td className="py-1.5 pr-2">
                          <span
                            className="rounded px-1.5 py-0.5 text-[10px] bg-elevated text-fg-secondary"
                          >
                            {formatUsageSourceLabel(item.source)}
                          </span>
                        </td>
                        <td className="font-code py-1.5 pr-2 text-right text-fg-secondary">
                          {item.turns.toLocaleString("zh-CN")}
                        </td>
                        <td className="font-code py-1.5 pr-2 text-right text-fg">
                          {formatTokenCount(item.totalTokens)}
                        </td>
                        <td className="py-1.5 text-right text-[10px] text-fg-muted">
                          不适用
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* Recent Gateway Logs */}
        <div
          className="space-y-2 rounded-xl p-3 bg-sidebar border border-subtle"
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold">最近网关请求</h4>
            <span className="font-code text-[10px] text-fg-muted">
              最近 {myUsageLogs.length} 条
            </span>
          </div>
          {myUsageLogs.length === 0 ? (
            <div className="text-[11px] text-fg-muted">
              该时间窗口内暂无网关请求日志。
            </div>
          ) : (
            <div className="max-h-52 overflow-y-auto overflow-x-auto">
              <table className="w-full border-collapse text-left text-[11px]">
                <thead>
                  <tr className="text-fg-muted border-b border-subtle">
                    <th className="py-1.5 pr-2 font-medium">时间</th>
                    <th className="py-1.5 pr-2 font-medium">模型</th>
                    <th className="py-1.5 pr-2 font-medium">计费来源</th>
                    <th className="py-1.5 pr-2 text-right font-medium">Token</th>
                    <th className="py-1.5 pr-2 text-right font-medium">费用</th>
                    <th className="py-1.5 text-right font-medium">状态</th>
                  </tr>
                </thead>
                <tbody>
                  {myUsageLogs.slice(0, 20).map((log) => (
                    <tr key={log.id} className="border-b border-subtle">
                      <td className="font-code whitespace-nowrap py-1.5 pr-2 text-[10px] text-fg-secondary">
                        {formatUsageDateTime(log.createdAt)}
                      </td>
                      <td className="font-code py-1.5 pr-2 text-fg">
                        {log.modelKey}
                      </td>
                      <td className="py-1.5 pr-2">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] ${log.billingSource === "org" ? "bg-accent-soft" : "bg-elevated"} ${log.billingSource === "org" ? "text-accent" : "text-fg-secondary"}`}
                        >
                          {log.billingSource === "org" ? "组织模型" : "个人 BYOK"}
                        </span>
                      </td>
                      <td className="font-code py-1.5 pr-2 text-right text-fg">
                        {formatTokenCount(log.totalTokens)}
                      </td>
                      <td className="font-code py-1.5 pr-2 text-right text-fg">
                        {formatUsdAmount(log.costUsd)}
                      </td>
                      <td className="py-1.5 text-right">
                        <span
                          className={`font-code text-[10px] ${log.status === "ok" ? "text-fg-secondary" : "text-danger"}`}
                        >
                          {formatLlmLogStatusLabel(log.status)}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
      )}

      {/* 3. Active Auth Sessions & Devices */}
      {showAccountBlocks && (
      <section
        data-setting-anchor="account-sessions"
        className={`space-y-2.5 rounded-xl p-3 bg-sidebar border border-subtle ${anchorClass("account-sessions")}`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Shield className="h-3.5 w-3.5 text-accent" />
            <h4 className="text-xs font-semibold">活跃设备会话</h4>
          </div>
          <span className="font-code text-[10px] text-fg-muted">
            {myAuthSessions.length} 个活跃
          </span>
        </div>

        {sessionError && (
          <div role="alert" className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger">
            {sessionError}
          </div>
        )}

        {myAuthSessions.length === 0 ? (
          <div className="text-[11px] text-fg-muted">
            暂无活跃登录刷新会话。
          </div>
        ) : (
          <div className="space-y-2">
            {myAuthSessions.map((sess) => {
              const isCurrent = Boolean(currentSessionId && sess.id === currentSessionId);
              const isBusy = revokingId === sess.id;
              return (
                <div
                  key={sess.id}
                  data-testid={`auth-session-${sess.id}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg p-2.5 bg-elevated border border-subtle"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className="truncate text-[11px] font-medium"
                        title={sess.userAgent ?? sess.deviceLabel}
                      >
                        {sess.deviceLabel || sess.userAgent || "已登录会话"}
                      </span>
                      {isCurrent && (
                        <span
                          className="rounded px-1.5 py-0.5 text-[10px] font-medium bg-accent-soft text-accent"
                        >
                          当前设备
                        </span>
                      )}
                    </div>
                    <div className="font-code text-[10px] text-fg-muted">
                      IP：{sess.ipAddress || "—"} · 最近活跃：{formatUsageDateTime(sess.lastSeenAt || sess.createdAt)} · 过期时间：{formatUsageDateTime(sess.expiresAt)}
                    </div>
                  </div>
                  {!isCurrent && (
                    <button
                      type="button"
                      aria-label={`吊销会话 ${sess.id}`}
                      disabled={isBusy}
                      onClick={() => void handleRevokeSession(sess.id)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-danger hover:bg-danger/10 disabled:opacity-50 border border-danger/25"
                    >
                      {isBusy ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Trash2 className="h-3 w-3" />
                      )}
                      <span>吊销</span>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
      )}
    </div>
  );
};
