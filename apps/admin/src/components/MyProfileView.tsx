import React, { useEffect, useRef, useState } from "react";
import { KeyRound, Laptop, Loader2, LogOut, RefreshCw, Save, X } from "lucide-react";
import type {
  AuthSessionSummary,
  AuthUser,
  OrganizationSummary,
  OrgMembershipItem,
  OrgRole
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button, Input, Select, Switch } from "@tracking-harness/ui/primitives";
import {
  formatOrgRoleLabel,
  formatPlatformRoleLabel,
  formatSessionDeviceLabel,
  formatUserStatusLabel,
  isBootstrapSession
} from "../utils/labels.js";
import {
  InlineConfirmAction,
  PanelCard,
  StatusBadge,
  TableEmptyState,
  TablePagination,
  formatDateTime,
  formatPaginatedTitle,
  normalizePaginatedResult,
  useBusyGuard
} from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";

const SESSION_PAGE_SIZE = 10;

interface RevokeSessionErrorState {
  sessionId: string;
  deviceLabel: string;
  message: string;
}

/**
 * 面向所有登录用户的个人资料编辑、修改密码、组织切换与全端登录设备管理视图。
 * @author ding.shichen
 */
export const MyProfileView: React.FC<{
  client: AdminControlCenterClient;
  user: AuthUser;
  activeOrg: OrganizationSummary;
  orgRole: OrgRole;
  organizations: OrgMembershipItem[];
  currentSessionId?: string | null;
  onUserUpdated: (nextUser: AuthUser) => void;
  onSwitchOrganization: (orgId: string) => Promise<void>;
}> = ({
  client,
  user,
  activeOrg,
  orgRole,
  organizations,
  currentSessionId,
  onUserUpdated,
  onSwitchOrganization
}) => {
  const [displayName, setDisplayName] = useState(user.displayName);
  const [savingProfile, setSavingProfile] = useState(false);

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [revokeOtherSessions, setRevokeOtherSessions] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);

  const [sessions, setSessions] = useState<AuthSessionSummary[]>([]);
  const [sessionsTotal, setSessionsTotal] = useState<number | null>(null);
  const [sessionPage, setSessionPage] = useState(1);
  const [sessionQuery, setSessionQuery] = useState("");
  const [appliedSessionQuery, setAppliedSessionQuery] = useState("");
  const [sessionStatusFilter, setSessionStatusFilter] = useState<"" | "active" | "revoked">("");
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [confirmRevokeSessionId, setConfirmRevokeSessionId] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<RevokeSessionErrorState | null>(null);
  const [switchingOrg, setSwitchingOrg] = useState(false);
  const toast = useAdminToast();
  const switchingOrgRef = useRef(false);
  const sessionReqSeqRef = useRef(0);
  const sessionBusy = useBusyGuard();

  useEffect(() => {
    setDisplayName(user.displayName);
  }, [user.displayName]);

  const trimmedDisplayName = displayName.trim();
  const isProfileDirty = trimmedDisplayName !== user.displayName.trim();
  const canSaveProfile = trimmedDisplayName.length > 0 && isProfileDirty;
  const canChangePassword =
    currentPassword.length > 0 && newPassword.length > 0 && confirmPassword.length > 0;

  const loadSessions = async (
    nextPage = sessionPage,
    nextQuery = appliedSessionQuery,
    nextStatus = sessionStatusFilter
  ) => {
    const seq = ++sessionReqSeqRef.current;
    setLoadingSessions(true);
    setSessionsError(null);
    try {
      const res = await client.listMySessions({
        query: nextQuery.trim() || undefined,
        status: nextStatus || undefined,
        limit: SESSION_PAGE_SIZE,
        offset: (nextPage - 1) * SESSION_PAGE_SIZE
      });
      if (seq !== sessionReqSeqRef.current) return;
      const normalized = normalizePaginatedResult(res);
      if (
        normalized.items.length === 0 &&
        nextPage > 1 &&
        normalized.total !== null &&
        normalized.total > 0
      ) {
        const fallbackPage = Math.max(1, Math.ceil(normalized.total / SESSION_PAGE_SIZE));
        setSessionPage(fallbackPage);
        void loadSessions(fallbackPage, nextQuery, nextStatus);
        return;
      }
      setSessions(normalized.items);
      setSessionsTotal(normalized.total);
    } catch (err) {
      if (seq !== sessionReqSeqRef.current) return;
      setSessions([]);
      setSessionsTotal(null);
      setSessionsError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === sessionReqSeqRef.current) {
        setLoadingSessions(false);
      }
    }
  };

  useEffect(() => {
    void loadSessions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = displayName.trim();
    if (!clean) {
      toast.warn("显示名称不能为空。");
      return;
    }
    if (clean === user.displayName.trim()) {
      return;
    }
    setSavingProfile(true);
    try {
      const updated = await client.updateMyProfile({ displayName: clean });
      onUserUpdated(updated);
      toast.success("个人资料已更新");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingProfile(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentPassword || !newPassword || !confirmPassword) {
      toast.warn("请输入当前密码、新密码和确认新密码。");
      return;
    }
    if (newPassword.length < 8) {
      toast.warn("新密码长度不能少于 8 位。");
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.warn("两次输入的新密码不一致。");
      return;
    }

    setSavingPassword(true);
    try {
      const res = await client.changeMyPassword({
        currentPassword,
        newPassword,
        revokeOtherSessions
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      toast.success(
        res.revokedSessions
          ? `密码已修改，并已下线 ${res.revokedSessions} 个其他设备会话`
          : "密码已成功修改"
      );
      await loadSessions();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPassword(false);
    }
  };

  const handleRevokeSession = async (sessionId: string, deviceLabel?: string) => {
    await sessionBusy.run(sessionId, async () => {
      setRevokeError(null);
      try {
        await client.revokeMySession(sessionId);
        setConfirmRevokeSessionId((prev) => (prev === sessionId ? null : prev));
        await loadSessions();
        toast.success("已下线该登录设备");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const resolvedLabel =
          deviceLabel ??
          formatSessionDeviceLabel(sessions.find((item) => item.id === sessionId)?.deviceLabel);
        setRevokeError({
          sessionId,
          deviceLabel: resolvedLabel,
          message: msg
        });
      }
    });
  };

  const handleOrganizationChange = async (nextOrgId: string) => {
    if (!nextOrgId || nextOrgId === activeOrg.id || switchingOrgRef.current) return;
    switchingOrgRef.current = true;
    setSwitchingOrg(true);
    try {
      await onSwitchOrganization(nextOrgId);
      const nextOrgName = organizations.find((o) => o.orgId === nextOrgId)?.orgName ?? nextOrgId;
      toast.success(`已切换当前组织至「${nextOrgName}」`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    } finally {
      switchingOrgRef.current = false;
      setSwitchingOrg(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="portal-my-profile-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-editorial text-xl font-semibold">个人资料与安全</h1>
        <Button
          type="button"
          variant="secondary"
          size="md"
          disabled={loadingSessions}
          data-testid="my-profile-refresh-btn"
          onClick={() => void loadSessions(sessionPage, appliedSessionQuery, sessionStatusFilter)}
          className="gap-1.5 px-3 py-1.5 font-normal"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loadingSessions ? "animate-spin" : ""}`} />
          <span>刷新</span>
        </Button>
      </div>

      {/* 账号概览 */}
      <PanelCard title="账号概览">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-accent text-base font-bold text-on-solid">
              {(user.displayName || user.email).slice(0, 1).toUpperCase()}
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold">{user.displayName}</span>
                <StatusBadge
                  tone={orgRole === "member" ? "neutral" : "accent"}
                  label={
                    user.platformRole === "platform_admin"
                      ? formatPlatformRoleLabel(user.platformRole)
                      : formatOrgRoleLabel(orgRole)
                  }
                />
                {user.status !== "active" && (
                  <StatusBadge tone="danger" label={formatUserStatusLabel(user.status)} />
                )}
              </div>
              <div className="font-code text-xs text-fg-secondary">
                {user.email}
              </div>
              <div className="mt-1 text-[11px] text-fg-muted">
                创建时间: {formatDateTime(user.createdAt)} · 最近登录: {formatDateTime(user.lastLoginAt)}
              </div>
            </div>
          </div>

          <div className="min-w-[180px]">
            {organizations.length > 1 ? (
              <>
                <label
                  htmlFor="profile-active-org"
                  className="mb-1 block text-[11px] font-medium text-fg-secondary"
                >
                  当前激活组织
                </label>
                <Select
                  id="profile-active-org"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  disabled={switchingOrg}
                  value={activeOrg.id}
                  onValueChange={(val) => void handleOrganizationChange(val)}
                  options={organizations.map((o) => ({
                    value: o.orgId,
                    label: `${o.orgName}（${formatOrgRoleLabel(o.role)}）`
                  }))}
                />
              </>
            ) : (
              <div data-testid="profile-active-org-static" className="text-left sm:text-right">
                <div className="text-[11px] text-fg-muted">当前所属组织</div>
                <div className="mt-0.5 text-sm font-medium text-fg">{activeOrg.name}</div>
              </div>
            )}
          </div>
        </div>
      </PanelCard>

      <div
        data-testid="my-profile-forms-grid"
        className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2"
      >
        {/* 编辑个人资料 */}
        <PanelCard title="基本信息">
          <form onSubmit={(e) => void handleSaveProfile(e)} className="space-y-4">
            <div className="space-y-3">
              <div>
                <label
                  htmlFor="my-profile-display-name"
                  className="mb-1 block text-[11px] font-medium text-fg-secondary"
                >
                  显示名称
                </label>
                <Input
                  id="my-profile-display-name"
                  aria-label="个人显示名称"
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  surface="composer"
                  controlSize="md"
                  fullWidth
                />
              </div>
            </div>

            <div>
              <Button
                type="submit"
                variant="primary"
                size="md"
                disabled={savingProfile || !canSaveProfile}
                className="px-4"
              >
                {savingProfile ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                <span>保存资料</span>
              </Button>
            </div>
          </form>
        </PanelCard>

        {/* 修改密码 */}
        <PanelCard title="修改登录密码">
          <form onSubmit={(e) => void handleChangePassword(e)} className="space-y-4">
            <div className="space-y-2.5">
              <div>
                <label
                  htmlFor="my-current-password"
                  className="mb-1 block text-[11px] font-medium text-fg-secondary"
                >
                  当前密码
                </label>
                <Input
                  id="my-current-password"
                  aria-label="当前密码"
                  type="password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  surface="composer"
                  controlSize="md"
                  fullWidth
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label
                    htmlFor="my-new-password"
                    className="mb-1 block text-[11px] font-medium text-fg-secondary"
                  >
                    新密码（至少 8 位）
                  </label>
                  <Input
                    id="my-new-password"
                    aria-label="新密码"
                    type="password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    surface="composer"
                    controlSize="md"
                    fullWidth
                  />
                </div>
                <div>
                  <label
                    htmlFor="my-confirm-password"
                    className="mb-1 block text-[11px] font-medium text-fg-secondary"
                  >
                    确认新密码
                  </label>
                  <Input
                    id="my-confirm-password"
                    aria-label="确认新密码"
                    type="password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    surface="composer"
                    controlSize="md"
                    fullWidth
                  />
                </div>
              </div>

              <label className="inline-flex cursor-pointer items-center gap-2 pt-0.5 text-xs text-fg-secondary">
                <Switch
                  checked={revokeOtherSessions}
                  onCheckedChange={setRevokeOtherSessions}
                  aria-label="修改后强制下线其他所有登录设备"
                />
                <span>修改后强制下线其他所有登录设备</span>
              </label>
            </div>

            <div>
              <Button
                type="submit"
                variant="primary"
                size="md"
                disabled={savingPassword || !canChangePassword}
                className="px-4"
              >
                {savingPassword ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <KeyRound className="h-3.5 w-3.5" />
                )}
                <span>更新密码</span>
              </Button>
            </div>
          </form>
        </PanelCard>
      </div>

      {/* 登录设备与活跃会话 */}
      <PanelCard title={formatPaginatedTitle("登录设备与会话", sessionsTotal)}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setAppliedSessionQuery(sessionQuery);
            setSessionPage(1);
            void loadSessions(1, sessionQuery, sessionStatusFilter);
          }}
          className="mb-3 flex flex-wrap items-center gap-2"
        >
          <div className="relative w-64 max-w-full sm:w-72">
            <Input
              type="text"
              aria-label="搜索登录设备或 IP"
              placeholder="搜索设备或 IP"
              value={sessionQuery}
              onChange={(e) => setSessionQuery(e.target.value)}
              surface="composer"
              controlSize="md"
              fullWidth
              className={`pl-3 ${sessionQuery ? "pr-7" : "pr-3"}`}
            />
            {sessionQuery && (
              <button
                type="button"
                aria-label="清空设备搜索"
                onClick={() => {
                  setSessionQuery("");
                  setAppliedSessionQuery("");
                  setSessionPage(1);
                  void loadSessions(1, "", sessionStatusFilter);
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <Select
            aria-label="按会话状态筛选"
            surface="composer"
            controlSize="md"
            alignWidth="content"
            value={sessionStatusFilter}
            onValueChange={(val) => {
              const next = val as "" | "active" | "revoked";
              setSessionStatusFilter(next);
              setSessionPage(1);
              void loadSessions(1, appliedSessionQuery, next);
            }}
            options={[
              { value: "", label: "全部状态" },
              { value: "active", label: "活跃" },
              { value: "revoked", label: "已注销" }
            ]}
          />
          <Button type="submit" variant="secondary" size="md" className="px-3 py-1.5 font-normal">
            查询
          </Button>
        </form>

        {revokeError && (
          <div
            role="alert"
            data-testid="my-session-revoke-error"
            className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger"
          >
            <span className="min-w-0 flex-1">
              下线「{revokeError.deviceLabel}」失败：{revokeError.message}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={sessionBusy.isBusy(revokeError.sessionId)}
                data-testid="my-session-revoke-retry-btn"
                onClick={() =>
                  void handleRevokeSession(revokeError.sessionId, revokeError.deviceLabel)
                }
                className="whitespace-nowrap font-normal"
              >
                重试
              </Button>
              <button
                type="button"
                aria-label="关闭下线错误提示"
                onClick={() => setRevokeError(null)}
                className="rounded p-0.5 text-danger/80 hover:bg-danger/10 hover:text-danger"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {sessionsError ? (
          <div
            role="alert"
            data-testid="my-sessions-load-error"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/30 bg-danger/10 px-3.5 py-3 text-xs text-danger"
          >
            <span className="min-w-0 flex-1">加载登录设备失败：{sessionsError}</span>
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={loadingSessions}
              data-testid="my-sessions-retry-btn"
              onClick={() =>
                void loadSessions(sessionPage, appliedSessionQuery, sessionStatusFilter)
              }
              className="shrink-0 whitespace-nowrap font-normal"
            >
              重试
            </Button>
          </div>
        ) : sessions.length === 0 ? (
          <TableEmptyState
            testId="my-sessions-empty-state"
            isFiltered={Boolean(appliedSessionQuery.trim() || sessionStatusFilter)}
            emptyMessage="暂无登录设备记录"
            onResetFilters={() => {
              setSessionQuery("");
              setAppliedSessionQuery("");
              setSessionStatusFilter("");
              setSessionPage(1);
              void loadSessions(1, "", "");
            }}
          />
        ) : (
          <div data-testid="my-sessions-list" className="divide-y divide-subtle">
            {sessions.map((s) => {
              const isCurrent = Boolean(currentSessionId && s.id === currentSessionId);
              const isRevoked = Boolean(s.revokedAt);
              const isExpired =
                !isRevoked &&
                Number.isFinite(Date.parse(s.expiresAt)) &&
                Date.parse(s.expiresAt) <= Date.now();
              const isInactive = isRevoked || isExpired;
              const deviceLabel = formatSessionDeviceLabel(s.deviceLabel);
              const isBootstrap = isBootstrapSession(s);
              const isConfirming = confirmRevokeSessionId === s.id;
              return (
                <div
                  key={s.id}
                  data-testid={`my-session-row-${s.id}`}
                  className={`py-2.5 text-xs first:pt-0 last:pb-0 ${isInactive ? "opacity-70" : ""}`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <Laptop
                        className={`h-4 w-4 shrink-0 ${isInactive ? "text-fg-muted" : "text-accent"}`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate font-medium text-fg">{deviceLabel}</span>
                          {isBootstrap && (
                            <StatusBadge
                              tone={isInactive ? "neutral" : "warn"}
                              label="引导会话"
                            />
                          )}
                          {isCurrent ? (
                            <StatusBadge tone="accent" label="当前设备" />
                          ) : isRevoked ? (
                            <StatusBadge tone="neutral" label="已注销" />
                          ) : isExpired ? (
                            <StatusBadge tone="neutral" label="已过期" />
                          ) : null}
                        </div>
                        <div className="font-code mt-0.5 text-[11px] text-fg-muted">
                          IP: {s.ipAddress || "—"} · 最近活跃: {formatDateTime(s.lastSeenAt)} · 过期:{" "}
                          {formatDateTime(s.expiresAt)}
                        </div>
                      </div>
                    </div>
                    {!isRevoked && !isCurrent && (
                      <div className="shrink-0 whitespace-nowrap">
                        <InlineConfirmAction
                          confirming={isConfirming}
                          busy={sessionBusy.isBusy(s.id)}
                          triggerLabel="下线"
                          triggerAriaLabel={`下线设备 ${deviceLabel}`}
                          triggerIcon={<LogOut className="h-3 w-3" />}
                          triggerTestId={`my-session-revoke-trigger-${s.id}`}
                          confirmLabel="确认下线"
                          confirmAriaLabel={`确认下线设备 ${deviceLabel}`}
                          confirmIcon={<LogOut className="h-3 w-3" />}
                          testId={`my-session-revoke-confirm-${s.id}`}
                          onRequestConfirm={() => {
                            setRevokeError(null);
                            setConfirmRevokeSessionId(s.id);
                          }}
                          onConfirm={() => void handleRevokeSession(s.id, deviceLabel)}
                          onCancel={() => setConfirmRevokeSessionId(null)}
                        />
                      </div>
                    )}
                  </div>

                  {isConfirming && !isRevoked && !isCurrent && (
                    <div
                      data-testid={`my-session-revoke-hint-${s.id}`}
                      className="mt-2 ml-6 rounded-lg border border-danger/30 bg-status-danger-bg px-2.5 py-1.5 text-[11px] text-danger"
                    >
                      将立即下线「{deviceLabel}」{isBootstrap ? "（初始化引导会话）" : ""}
                      {s.ipAddress ? `（IP: ${s.ipAddress}）` : ""}
                      ，吊销其登录凭证并中断该设备的在途会话，不影响当前设备。
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        <TablePagination
          testId="my-sessions-pagination"
          page={sessionPage}
          pageSize={SESSION_PAGE_SIZE}
          total={sessionsTotal}
          itemCount={sessions.length}
          loading={loadingSessions}
          onPageChange={(nextPage) => {
            setSessionPage(nextPage);
            void loadSessions(nextPage, appliedSessionQuery, sessionStatusFilter);
          }}
        />
      </PanelCard>
    </div>
  );
};
