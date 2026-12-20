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
import { formatOrgRoleLabel, formatPlatformRoleLabel, formatUserStatusLabel } from "../utils/labels.js";
import {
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
  const [switchingOrg, setSwitchingOrg] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useAdminToast();
  const switchingOrgRef = useRef(false);
  const sessionReqSeqRef = useRef(0);
  const sessionBusy = useBusyGuard();

  useEffect(() => {
    setDisplayName(user.displayName);
  }, [user.displayName]);

  const loadSessions = async (
    nextPage = sessionPage,
    nextQuery = appliedSessionQuery,
    nextStatus = sessionStatusFilter
  ) => {
    const seq = ++sessionReqSeqRef.current;
    setLoadingSessions(true);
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
    } catch {
      if (seq !== sessionReqSeqRef.current) return;
      setSessions([]);
      setSessionsTotal(null);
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
    if (!currentPassword || !newPassword) {
      toast.warn("请输入当前密码和新密码。");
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

  const handleRevokeSession = async (sessionId: string) => {
    await sessionBusy.run(sessionId, async () => {
      setError(null);
      try {
        await client.revokeMySession(sessionId);
        await loadSessions();
        toast.success("已下线该登录设备");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      }
    });
  };

  const handleOrganizationChange = async (nextOrgId: string) => {
    if (!nextOrgId || nextOrgId === activeOrg.id || switchingOrgRef.current) return;
    switchingOrgRef.current = true;
    setSwitchingOrg(true);
    setError(null);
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
      <div>
        <h1 className="font-editorial text-xl font-semibold">个人资料与安全</h1>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      {/* 账号概览 */}
      <PanelCard title="账号概览">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div
              className="flex h-12 w-12 items-center justify-center rounded-2xl text-base font-bold text-on-solid bg-accent"
            >
              {(user.displayName || user.email).slice(0, 1).toUpperCase()}
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold">{user.displayName}</span>
                <StatusBadge
                  tone={orgRole === "member" ? "neutral" : "accent"}
                  label={
                    user.platformRole === "platform_admin"
                      ? formatPlatformRoleLabel(user.platformRole)
                      : formatOrgRoleLabel(orgRole)
                  }
                />
                <StatusBadge
                  tone={user.status === "active" ? "success" : "danger"}
                  label={formatUserStatusLabel(user.status)}
                />
              </div>
              <div className="font-code text-xs text-fg-secondary">
                {user.email}
              </div>
              <div className="mt-1 text-[11px] text-fg-muted">
                创建时间: {formatDateTime(user.createdAt)} · 最近登录: {formatDateTime(user.lastLoginAt)}
              </div>
            </div>
          </div>

          <div className="min-w-[200px]">
            <label
              htmlFor="profile-active-org"
              className="mb-1 block text-[11px] font-medium text-fg-secondary"
            >
              当前激活组织
            </label>
            {organizations.length > 1 ? (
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
            ) : (
              <div
                className="rounded-xl px-3 py-2 text-xs font-medium bg-sidebar border border-subtle"
              >
                {activeOrg.name}
              </div>
            )}
          </div>
        </div>
      </PanelCard>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* 编辑个人资料 */}
        <PanelCard title="基本信息" className="flex flex-col">
          <form
            onSubmit={(e) => void handleSaveProfile(e)}
            className="flex flex-1 flex-col justify-between gap-4"
          >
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
              <Button type="submit" variant="primary" size="md" disabled={savingProfile} className="px-4">
                {savingProfile ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                <span>保存资料</span>
              </Button>
            </div>
          </form>
        </PanelCard>

        {/* 修改密码 */}
        <PanelCard title="修改登录密码" className="flex flex-col">
          <form
            onSubmit={(e) => void handleChangePassword(e)}
            className="flex flex-1 flex-col justify-between gap-4"
          >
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
              <Button type="submit" variant="primary" size="md" disabled={savingPassword} className="px-4">
                {savingPassword ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <KeyRound className="h-3.5 w-3.5" />}
                <span>更新密码</span>
              </Button>
            </div>
          </form>
        </PanelCard>
      </div>

      {/* 登录设备与活跃会话 */}
      <PanelCard
        title={formatPaginatedTitle("登录设备与会话", sessionsTotal)}
        actions={
          <Button
            variant="secondary"
            size="md"
            onClick={() => void loadSessions(sessionPage, appliedSessionQuery, sessionStatusFilter)}
            className="gap-1 bg-sidebar border-0 px-3 py-1.5 font-normal"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingSessions ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </Button>
        }
      >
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

        {sessions.length === 0 ? (
          <TableEmptyState />
        ) : (
          <div className="space-y-2">
            {sessions.map((s) => {
              const isCurrent = Boolean(currentSessionId && s.id === currentSessionId);
              const isRevoked = Boolean(s.revokedAt);
              return (
                <div
                  key={s.id}
                  data-testid={`my-session-row-${s.id}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-xs bg-sidebar"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Laptop className="h-4 w-4 shrink-0 text-accent" />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{s.deviceLabel}</span>
                        {isCurrent && <StatusBadge tone="accent" label="当前设备" />}
                        <StatusBadge
                          tone={isRevoked ? "neutral" : "success"}
                          label={isRevoked ? "已注销" : "活跃"}
                        />
                      </div>
                      <div className="font-code text-[11px] text-fg-muted">
                        IP: {s.ipAddress || "—"} · 最近活跃: {formatDateTime(s.lastSeenAt)} · 过期: {formatDateTime(s.expiresAt)}
                      </div>
                    </div>
                  </div>
                  {!isRevoked && !isCurrent && (
                    <Button
                      type="button"
                      variant="danger"
                      size="xs"
                      disabled={sessionBusy.isBusy(s.id)}
                      onClick={() => void handleRevokeSession(s.id)}
                      className="gap-1 whitespace-nowrap font-normal"
                    >
                      <LogOut className="h-3 w-3" />
                      <span>下线</span>
                    </Button>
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
