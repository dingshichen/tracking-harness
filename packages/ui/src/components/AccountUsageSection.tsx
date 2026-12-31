import React, { useEffect, useState } from "react";
import {
  Building2,
  Check,
  ExternalLink,
  Loader2,
  LogOut,
  Pencil,
  Shield,
  Trash2,
  X
} from "lucide-react";
import type { BotAvatar, MyQuotaStatusItem } from "@tracking-harness/protocol";
import { isUnifiedDesktopMode, useHarnessStore } from "../store/useHarnessStore.js";
import { Badge, Button, Card, Input, Select } from "../primitives/index.js";
import { BotAvatarPicker, ParticipantAvatarView, toBotAvatarInput } from "./BotAvatar.js";
import { UsageHeatmapSection } from "./UsageHeatmapSection.js";
import {
  formatLlmLogStatusLabel,
  formatOrgRoleLabel,
  formatReasoningEffortLabel
} from "../utils/labels.js";
import {
  formatTokenCount,
  formatUsageDateTime,
  formatUsageSourceLabel,
  formatUsdAmount,
  summarizeLocalUsage
} from "../utils/token-usage.js";
import { formatZhCalendarDate, formatZhWeekday } from "../utils/usage-heatmap.js";

const RANGE_OPTIONS: Array<{ value: "today" | "7d" | "30d"; label: string }> = [
  { value: "today", label: "今日" },
  { value: "7d", label: "7 天" },
  { value: "30d", label: "30 天" }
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
    platformBridge,
    authStatus,
    myUsageRange,
    myUsageDashboard,
    myUsageLogs,
    selectedHeatmapDate,
    selectedDateLogs,
    selectedDateLogsLoading,
    selectedDateLogsError,
    myQuotas,
    myAuthSessions,
    localUsageSummary,
    localUsageHeatmap: _localUsageHeatmap,
    accountUsageLoading,
    accountUsageDetailsLoading,
    accountUsageError,
    loadAccountUsageData,
    loadAccountUsageDetails,
    selectHeatmapDate,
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
  const [showAllSessions, setShowAllSessions] = useState(false);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [confirmRevokeOthers, setConfirmRevokeOthers] = useState(false);
  const [revokingOthers, setRevokingOthers] = useState(false);

  useEffect(() => {
    if (!editingName && !editingAvatar) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (editingAvatar) setEditingAvatar(false);
        else setEditingName(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [editingName, editingAvatar]);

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

  const localOverview = summarizeLocalUsage(localUsageSummary);
  const gatewayModels = myUsageDashboard?.byModel ?? [];
  const localModels = localOverview.localModels;
  const activeQuotas = myQuotas.filter(
    (q) =>
      (q.maxCostUsd !== null && q.maxCostUsd !== undefined && q.maxCostUsd > 0) ||
      (q.maxTotalTokens !== null && q.maxTotalTokens !== undefined && q.maxTotalTokens > 0)
  );
  const displayedLogs = selectedHeatmapDate ? selectedDateLogs : myUsageLogs.slice(0, 20);

  const renderQuotaCard = (quota: MyQuotaStatusItem) => {
    const maxCost = quota.maxCostUsd ?? null;
    const maxTokens = quota.maxTotalTokens ?? null;
    const hasCostLimit = maxCost !== null && maxCost > 0;
    const hasTokenLimit = maxTokens !== null && maxTokens > 0;
    const costPct = computeUsagePercent(quota.usedCostUsd, maxCost);
    const tokenPct = computeUsagePercent(quota.usedTokens, maxTokens);
    const utilPct = Math.round(quota.utilizationRatio * 100);
    const utilColorClass =
      utilPct >= 95 ? "text-danger" : utilPct >= 75 ? "text-warn" : "text-fg-secondary";

    return (
      <div
        key={quota.quotaId}
        data-testid={`quota-card-${quota.period}-${quota.targetType}`}
        className="space-y-2"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-baseline gap-1.5">
            <span className="text-xs font-semibold text-fg">
              {quota.period === "daily" ? "每日" : "每月"}
            </span>
            <span className="text-[11px] text-fg-muted">
              {quota.targetType === "org" ? "组织" : "个人"}
            </span>
          </div>
          <span className={`font-code text-[11px] tabular-nums ${utilColorClass}`}>
            已用 {utilPct}%
          </span>
        </div>

        {hasCostLimit && (
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="text-fg-secondary">费用</span>
              <span className="font-code text-fg">
                {formatUsdAmount(quota.usedCostUsd)} / {formatUsdAmount(maxCost)}
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
              <div
                className={`h-full rounded-full transition-all ${getQuotaBarClass(costPct)}`}
                style={{ width: `${costPct}%` }}
              />
            </div>
          </div>
        )}

        {hasTokenLimit && (
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="text-fg-secondary">Token</span>
              <span className="font-code text-fg">
                {formatTokenCount(quota.usedTokens)} / {formatTokenCount(maxTokens)}
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
              <div
                className={`h-full rounded-full transition-all ${getQuotaBarClass(tokenPct)}`}
                style={{ width: `${tokenPct}%` }}
              />
            </div>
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
            {confirmSignOut ? (
              <div className="flex items-center gap-1.5">
                <Button
                  variant="dangerSolid"
                  size="xs"
                  data-testid="account-sign-out-confirm-btn"
                  onClick={() => {
                    setConfirmSignOut(false);
                    setModalOpen("settings", false);
                    void logoutFromControlCenter();
                  }}
                  className="px-2.5 py-1.5"
                >
                  确认退出
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => setConfirmSignOut(false)}
                  className="px-2 py-1.5"
                >
                  取消
                </Button>
              </div>
            ) : (
              <Button
                variant="danger"
                size="xs"
                data-testid="account-sign-out-btn"
                onClick={() => setConfirmSignOut(true)}
                className="bg-elevated border border-danger/25 hover:bg-danger/10 px-2.5 py-1.5"
              >
                <LogOut className="h-3 w-3" />
                <span>退出登录</span>
              </Button>
            )}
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

      {/* 2. 三层用量与配额：配额 -> 用量概览（单行 KPI + 热力图）-> 明细 */}
      {showUsageBlock && (
      <div className="space-y-6">
        {accountUsageError && (
          <div role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-[11px] text-danger">
            {accountUsageError}
          </div>
        )}

        {/* 第一层：配额（仅存在有效额度时展示，无额度时保持安静） */}
        {activeQuotas.length > 0 && (
          <section
            data-testid="usage-quotas-section"
            data-setting-anchor="usage-quotas"
            className={`space-y-3 ${anchorClass("usage-quotas")}`}
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-fg-secondary">配额</h3>
              <span
                data-testid="usage-quotas-timezone"
                className="font-code text-[10.5px] text-fg-muted"
              >
                按 {activeQuotas[0]?.periodTimeZone || "UTC"} 周期统计
              </span>
            </div>
            <div className="grid grid-cols-1 gap-x-8 gap-y-3.5 sm:grid-cols-2">
              {activeQuotas.map(renderQuotaCard)}
            </div>
          </section>
        )}

        {/* 第二层：用量概览（固定近 53 周，独立于明细时间范围） */}
        <UsageHeatmapSection
          highlightedAnchor={highlightedAnchor}
          onRefresh={() => void loadAccountUsageData(myUsageRange)}
          refreshing={accountUsageLoading}
          className={activeQuotas.length > 0 ? "border-t border-subtle pt-5" : undefined}
        />

        {/* 第三层：明细（今日 / 7 天 / 30 天仅控制模型表与请求列表） */}
        <section
          data-testid="usage-details-section"
          className="space-y-5 border-t border-subtle pt-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-fg-secondary">明细</h3>
            <div
              className="inline-flex items-center gap-0.5 rounded-md bg-sidebar/70 p-0.5"
              role="group"
              aria-label="明细时间范围"
            >
              {RANGE_OPTIONS.map((opt) => {
                const selected = myUsageRange === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    data-testid={`usage-range-${opt.value}`}
                    aria-pressed={selected}
                    disabled={accountUsageDetailsLoading || accountUsageLoading}
                    onClick={() => void loadAccountUsageDetails(opt.value)}
                    className={`rounded px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-60 ${
                      selected
                        ? "bg-elevated text-fg"
                        : "text-fg-muted hover:text-fg"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            {accountUsageDetailsLoading && (
              <span
                data-testid="usage-details-loading"
                className="inline-flex items-center gap-1 text-[11px] text-fg-muted"
              >
                <Loader2 className="h-3 w-3 animate-spin" />
                <span>刷新中…</span>
              </span>
            )}
          </div>

          {/* 网关模型明细 */}
          <div data-testid="gateway-models-section" className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-medium text-fg">网关模型明细</h4>
              {gatewayModels.length > 0 && (
                <span className="font-code text-[10.5px] text-fg-muted">
                  {gatewayModels.length} 个模型
                </span>
              )}
            </div>
            {gatewayModels.length > 0 ? (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead>
                    <tr className="border-b border-subtle text-fg-muted">
                      <th className="py-1.5 pr-2 font-medium">模型</th>
                      <th className="py-1.5 pr-2 text-right font-medium">请求</th>
                      <th className="py-1.5 pr-2 text-right font-medium">Token</th>
                      <th className="py-1.5 text-right font-medium">费用</th>
                    </tr>
                  </thead>
                  <tbody>
                    {gatewayModels.map((item) => (
                      <tr
                        key={item.key}
                        className="border-b border-subtle last:border-b-0"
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
            ) : (
              <div className="py-2 text-[11px] text-fg-muted">暂无网关模型调用记录</div>
            )}
          </div>

          {/* 桌面端本机模型明细（无费用列） */}
          {(executionMode === "local-daemon" ||
            isUnifiedDesktopMode({ platformBridge, currentUser, authStatus })) && (
            <div
              data-testid="local-direct-usage-card"
              className="space-y-2 border-t border-subtle pt-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-medium text-fg">本机模型明细</h4>
                {localModels.length > 0 && (
                  <span
                    data-testid="local-direct-usage-summary"
                    className="font-code text-[10.5px] text-fg-muted"
                  >
                    {formatTokenCount(localOverview.totalTokens)}（{localOverview.turns.toLocaleString("zh-CN")} 轮 · 直连{" "}
                    {formatTokenCount(localOverview.directTokens)} · Mock{" "}
                    {formatTokenCount(localOverview.mockTokens)}）
                  </span>
                )}
              </div>
              {localModels.length > 0 ? (
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-[11px]">
                    <thead>
                      <tr className="border-b border-subtle text-fg-muted">
                        <th className="py-1.5 pr-2 font-medium">模型</th>
                        <th className="py-1.5 pr-2 font-medium">来源</th>
                        <th className="py-1.5 pr-2 text-right font-medium">轮次</th>
                        <th className="py-1.5 text-right font-medium">Token</th>
                      </tr>
                    </thead>
                    <tbody>
                      {localModels.map((item) => (
                        <tr
                          key={`${item.source}:${item.providerType ?? ""}:${item.modelId ?? ""}:${item.modelKey}`}
                          className="border-b border-subtle last:border-b-0"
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
                            <span className="rounded bg-sidebar px-1.5 py-0.5 text-[10px] text-fg-secondary">
                              {formatUsageSourceLabel(item.source)}
                            </span>
                          </td>
                          <td className="font-code py-1.5 pr-2 text-right text-fg-secondary">
                            {item.turns.toLocaleString("zh-CN")}
                          </td>
                          <td className="font-code py-1.5 text-right text-fg">
                            {formatTokenCount(item.totalTokens)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="py-2 text-[11px] text-fg-muted">暂无本机模型调用记录</div>
              )}
            </div>
          )}

          {/* 请求列表 / 选中热力日期时的当日请求 */}
          <div
            data-testid="gateway-usage-logs-card"
            className="space-y-2 border-t border-subtle pt-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 data-testid="gateway-usage-logs-title" className="text-xs font-medium text-fg">
                {selectedHeatmapDate
                  ? `当日请求 · ${formatZhCalendarDate(selectedHeatmapDate)}（${formatZhWeekday(selectedHeatmapDate)}）`
                  : "请求列表"}
              </h4>
              <div className="flex items-center gap-2">
                {(selectedHeatmapDate
                  ? selectedDateLogsLoading || displayedLogs.length > 0
                  : displayedLogs.length > 0) && (
                  <span
                    data-testid="gateway-usage-logs-count"
                    className="font-code text-[10.5px] text-fg-muted"
                  >
                    {selectedHeatmapDate
                      ? selectedDateLogsLoading
                        ? "加载中..."
                        : `${displayedLogs.length} 条`
                      : `最近 ${displayedLogs.length} 条`}
                  </span>
                )}
                {selectedHeatmapDate && (
                  <Button
                    variant="ghost"
                    size="xs"
                    data-testid="clear-heatmap-date-btn"
                    onClick={() => void selectHeatmapDate(null)}
                    className="px-1.5 py-0.5 text-[11px]"
                  >
                    <X className="h-3 w-3" />
                    <span>清除日期</span>
                  </Button>
                )}
              </div>
            </div>
            {selectedHeatmapDate && selectedDateLogsError ? (
              <div role="alert" className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger">
                {selectedDateLogsError}
              </div>
            ) : selectedHeatmapDate && selectedDateLogsLoading ? (
              <div className="flex items-center gap-1.5 text-[11px] text-fg-muted">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>加载中...</span>
              </div>
            ) : displayedLogs.length > 0 ? (
              <div className="slim-scroll max-h-56 overflow-x-auto overflow-y-auto">
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead>
                    <tr className="border-b border-subtle text-fg-muted">
                      <th className="whitespace-nowrap py-1.5 pr-2 font-medium">时间</th>
                      <th className="whitespace-nowrap py-1.5 pr-2 font-medium">模型</th>
                      <th className="whitespace-nowrap py-1.5 pr-2 font-medium">推理强度</th>
                      <th className="whitespace-nowrap py-1.5 pr-2 font-medium">来源</th>
                      <th className="whitespace-nowrap py-1.5 pr-2 text-right font-medium">Token</th>
                      <th className="whitespace-nowrap py-1.5 pr-2 text-right font-medium">费用</th>
                      <th className="whitespace-nowrap py-1.5 text-right font-medium">状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {displayedLogs.map((log) => {
                      const rawEffort = log.reasoningEffort;
                      const effortLabel = rawEffort ? formatReasoningEffortLabel(rawEffort) : "—";
                      const displayReasoningEffort =
                        rawEffort && effortLabel === rawEffort ? "—" : effortLabel;
                      return (
                      <tr key={log.id} className="border-b border-subtle last:border-b-0">
                        <td className="font-code whitespace-nowrap py-1.5 pr-2 text-[10px] text-fg-secondary">
                          {formatUsageDateTime(log.createdAt)}
                        </td>
                        <td className="font-code whitespace-nowrap py-1.5 pr-2 text-fg">
                          {log.modelKey}
                        </td>
                        <td className="whitespace-nowrap py-1.5 pr-2 text-[10px] text-fg-secondary">
                          {displayReasoningEffort}
                        </td>
                        <td className="whitespace-nowrap py-1.5 pr-2">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] ${
                              log.billingSource === "org"
                                ? "bg-accent-soft text-accent"
                                : "bg-sidebar text-fg-secondary"
                            }`}
                          >
                            {log.billingSource === "org" ? "组织模型" : "个人 BYOK"}
                          </span>
                        </td>
                        <td className="font-code whitespace-nowrap py-1.5 pr-2 text-right text-fg">
                          {formatTokenCount(log.totalTokens)}
                        </td>
                        <td className="font-code whitespace-nowrap py-1.5 pr-2 text-right text-fg">
                          {formatUsdAmount(log.costUsd)}
                        </td>
                        <td className="whitespace-nowrap py-1.5 text-right">
                          <span
                            className={`font-code text-[10px] ${log.status === "ok" ? "text-fg-secondary" : "text-danger"}`}
                          >
                            {formatLlmLogStatusLabel(log.status)}
                          </span>
                        </td>
                      </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="py-2 text-[11px] text-fg-muted">暂无请求记录</div>
            )}
          </div>
        </section>
      </div>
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
          <div className="flex items-center gap-2">
            {myAuthSessions.filter((s) => !(currentSessionId && s.id === currentSessionId)).length > 1 && (
              confirmRevokeOthers ? (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    data-testid="revoke-other-sessions-confirm-btn"
                    disabled={revokingOthers}
                    onClick={() => {
                      const targets = myAuthSessions.filter(
                        (s) => !(currentSessionId && s.id === currentSessionId)
                      );
                      setRevokingOthers(true);
                      void (async () => {
                        for (const s of targets) {
                          await revokeAuthSession(s.id).catch(() => {});
                        }
                        setRevokingOthers(false);
                        setConfirmRevokeOthers(false);
                      })();
                    }}
                    className="rounded-lg bg-danger px-2 py-0.5 text-[10.5px] font-medium text-on-solid disabled:opacity-50"
                  >
                    {revokingOthers ? "下线中…" : "确认下线其他"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmRevokeOthers(false)}
                    className="rounded-lg border border-subtle bg-elevated px-2 py-0.5 text-[10.5px] text-fg-secondary hover:bg-hover"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  data-testid="revoke-other-sessions-btn"
                  onClick={() => setConfirmRevokeOthers(true)}
                  className="rounded-lg border border-subtle bg-elevated px-2 py-0.5 text-[10.5px] font-medium text-fg-secondary transition hover:bg-hover hover:text-danger"
                >
                  下线其他设备
                </button>
              )
            )}
            {myAuthSessions.length > 0 && (
              <span className="font-code text-[10px] text-fg-muted">
                {myAuthSessions.length} 个活跃
              </span>
            )}
          </div>
        </div>

        {sessionError && (
          <div role="alert" className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger">
            {sessionError}
          </div>
        )}

        {myAuthSessions.length === 0 ? (
          <div className="py-2 text-[11px] text-fg-muted">暂无活跃设备会话</div>
        ) : (
          <div className="space-y-2">
            {myAuthSessions.slice(0, showAllSessions ? myAuthSessions.length : 10).map((sess) => {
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
                    confirmRevokeId === sess.id ? (
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          aria-label={`确认吊销会话 ${sess.id}`}
                          disabled={isBusy}
                          onClick={() => {
                            setConfirmRevokeId(null);
                            void handleRevokeSession(sess.id);
                          }}
                          className="rounded-lg bg-danger px-2 py-1 text-[11px] font-medium text-on-solid disabled:opacity-50"
                        >
                          确认吊销
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRevokeId(null)}
                          className="rounded-lg border border-subtle bg-elevated px-2 py-1 text-[11px] text-fg-secondary hover:bg-hover"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        aria-label={`吊销会话 ${sess.id}`}
                        disabled={isBusy}
                        onClick={() => setConfirmRevokeId(sess.id)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-danger hover:bg-danger/10 disabled:opacity-50 border border-danger/25"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Trash2 className="h-3 w-3" />
                        )}
                        <span>吊销</span>
                      </button>
                    )
                  )}
                </div>
              );
            })}
            {myAuthSessions.length > 10 && (
              <button
                type="button"
                data-testid="toggle-all-auth-sessions-btn"
                onClick={() => setShowAllSessions((v) => !v)}
                className="w-full rounded-lg border border-subtle bg-elevated py-1.5 text-[11px] font-medium text-fg-secondary transition hover:bg-hover hover:text-fg"
              >
                {showAllSessions ? "收起" : `展开全部 (${myAuthSessions.length})`}
              </button>
            )}
          </div>
        )}
      </section>
      )}
    </div>
  );
};
