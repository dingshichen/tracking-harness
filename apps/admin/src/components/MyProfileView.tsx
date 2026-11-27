import React, { useEffect, useRef, useState } from "react";
import { KeyRound, Laptop, Loader2, LogOut, RefreshCw, Save } from "lucide-react";
import type {
  AuthSessionSummary,
  AuthUser,
  OrganizationSummary,
  OrgMembershipItem,
  OrgRole
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { formatOrgRoleLabel, formatPlatformRoleLabel, formatUserStatusLabel } from "../utils/labels.js";
import { PanelCard, StatusBadge, formatDateTime, useBusyGuard } from "./AdminPrimitives.js";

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
  const [profileMsg, setProfileMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [revokeOtherSessions, setRevokeOtherSessions] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordMsg, setPasswordMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const [sessions, setSessions] = useState<AuthSessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [switchingOrg, setSwitchingOrg] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const switchingOrgRef = useRef(false);
  const sessionBusy = useBusyGuard();

  useEffect(() => {
    setDisplayName(user.displayName);
  }, [user.displayName]);

  const loadSessions = async () => {
    setLoadingSessions(true);
    try {
      const list = await client.listMySessions();
      setSessions(list);
    } catch {
      setSessions([]);
    } finally {
      setLoadingSessions(false);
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
      setProfileMsg({ ok: false, text: "显示名称不能为空。" });
      return;
    }
    setSavingProfile(true);
    setProfileMsg(null);
    try {
      const updated = await client.updateMyProfile({ displayName: clean });
      onUserUpdated(updated);
      setProfileMsg({ ok: true, text: "个人资料已更新。" });
    } catch (err) {
      setProfileMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSavingProfile(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordMsg(null);
    if (!currentPassword || !newPassword) {
      setPasswordMsg({ ok: false, text: "请输入当前密码和新密码。" });
      return;
    }
    if (newPassword.length < 8) {
      setPasswordMsg({ ok: false, text: "新密码长度不能少于 8 位。" });
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordMsg({ ok: false, text: "两次输入的新密码不一致。" });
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
      setPasswordMsg({
        ok: true,
        text: res.revokedSessions
          ? `密码已修改，并已下线 ${res.revokedSessions} 个其他设备会话。`
          : "密码已成功修改。"
      });
      await loadSessions();
    } catch (err) {
      setPasswordMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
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
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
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
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      switchingOrgRef.current = false;
      setSwitchingOrg(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="portal-my-profile-view">
      <div>
        <h1 className="font-editorial text-xl font-semibold">个人资料与安全</h1>
        <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
          管理您的个人信息、修改登录密码，并查看或远程下线您在桌面端、Web 端和中控门户的登录设备。
        </p>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-500">
          {error}
        </div>
      )}

      {/* 账号概览 */}
      <PanelCard title="账号概览">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div
              className="flex h-12 w-12 items-center justify-center rounded-2xl text-base font-bold text-white"
              style={{ backgroundColor: "var(--accent)" }}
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
              <div className="font-code text-xs" style={{ color: "var(--text-secondary)" }}>
                {user.email}
              </div>
              <div className="mt-1 text-[11px]" style={{ color: "var(--text-muted)" }}>
                创建时间: {formatDateTime(user.createdAt)} · 最近登录: {formatDateTime(user.lastLoginAt)}
              </div>
            </div>
          </div>

          <div className="min-w-[200px]">
            <label
              htmlFor="profile-active-org"
              className="mb-1 block text-[11px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              当前激活组织
            </label>
            {organizations.length > 1 ? (
              <select
                id="profile-active-org"
                disabled={switchingOrg}
                value={activeOrg.id}
                onChange={(e) => void handleOrganizationChange(e.target.value)}
                className="w-full rounded-xl px-3 py-2 text-xs outline-none disabled:opacity-50"
                style={{
                  backgroundColor: "var(--bg-composer)",
                  border: "1px solid var(--border-subtle)"
                }}
              >
                {organizations.map((o) => (
                  <option key={o.orgId} value={o.orgId}>
                    {o.orgName}（{formatOrgRoleLabel(o.role)}）
                  </option>
                ))}
              </select>
            ) : (
              <div
                className="rounded-xl px-3 py-2 text-xs font-medium"
                style={{
                  backgroundColor: "var(--bg-sidebar)",
                  border: "1px solid var(--border-subtle)"
                }}
              >
                {activeOrg.name}
              </div>
            )}
          </div>
        </div>
      </PanelCard>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* 编辑个人资料 */}
        <PanelCard title="基本信息" subtitle="更新您在中控门户与客户端显示的姓名">
          <form onSubmit={(e) => void handleSaveProfile(e)} className="space-y-3">
            <div>
              <label
                htmlFor="my-profile-email"
                className="mb-1 block text-[11px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                登录邮箱
              </label>
              <input
                id="my-profile-email"
                type="email"
                value={user.email}
                disabled
                className="font-code w-full rounded-xl px-3 py-2 text-xs opacity-70 outline-none"
                style={{
                  backgroundColor: "var(--bg-sidebar)",
                  border: "1px solid var(--border-subtle)"
                }}
              />
            </div>

            <div>
              <label
                htmlFor="my-profile-display-name"
                className="mb-1 block text-[11px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                显示名称
              </label>
              <input
                id="my-profile-display-name"
                aria-label="个人显示名称"
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                className="w-full rounded-xl px-3 py-2 text-xs outline-none"
                style={{
                  backgroundColor: "var(--bg-composer)",
                  border: "1px solid var(--border-subtle)"
                }}
              />
            </div>

            {profileMsg && (
              <div
                role="status"
                className={`rounded-xl px-3 py-2 text-xs ${
                  profileMsg.ok ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" : "bg-red-500/10 text-red-500"
                }`}
              >
                {profileMsg.text}
              </div>
            )}

            <button
              type="submit"
              disabled={savingProfile}
              className="flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              {savingProfile ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              <span>保存资料</span>
            </button>
          </form>
        </PanelCard>

        {/* 修改密码 */}
        <PanelCard title="修改登录密码" subtitle="支持随时变更个人登录密码，并可同步踢出其他已登录设备">
          <form onSubmit={(e) => void handleChangePassword(e)} className="space-y-2.5">
            <div>
              <label
                htmlFor="my-current-password"
                className="mb-1 block text-[11px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                当前密码
              </label>
              <input
                id="my-current-password"
                aria-label="当前密码"
                type="password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                className="w-full rounded-xl px-3 py-2 text-xs outline-none"
                style={{
                  backgroundColor: "var(--bg-composer)",
                  border: "1px solid var(--border-subtle)"
                }}
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label
                  htmlFor="my-new-password"
                  className="mb-1 block text-[11px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  新密码（至少 8 位）
                </label>
                <input
                  id="my-new-password"
                  aria-label="新密码"
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="w-full rounded-xl px-3 py-2 text-xs outline-none"
                  style={{
                    backgroundColor: "var(--bg-composer)",
                    border: "1px solid var(--border-subtle)"
                  }}
                />
              </div>
              <div>
                <label
                  htmlFor="my-confirm-password"
                  className="mb-1 block text-[11px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  确认新密码
                </label>
                <input
                  id="my-confirm-password"
                  aria-label="确认新密码"
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="w-full rounded-xl px-3 py-2 text-xs outline-none"
                  style={{
                    backgroundColor: "var(--bg-composer)",
                    border: "1px solid var(--border-subtle)"
                  }}
                />
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs" style={{ color: "var(--text-secondary)" }}>
              <input
                type="checkbox"
                checked={revokeOtherSessions}
                onChange={(e) => setRevokeOtherSessions(e.target.checked)}
              />
              <span>修改后强制下线其他所有登录设备</span>
            </label>

            {passwordMsg && (
              <div
                role="status"
                className={`rounded-xl px-3 py-2 text-xs ${
                  passwordMsg.ok ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" : "bg-red-500/10 text-red-500"
                }`}
              >
                {passwordMsg.text}
              </div>
            )}

            <button
              type="submit"
              disabled={savingPassword}
              className="flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              {savingPassword ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <KeyRound className="h-3.5 w-3.5" />}
              <span>更新密码</span>
            </button>
          </form>
        </PanelCard>
      </div>

      {/* 登录设备与活跃会话 */}
      <PanelCard
        title={`登录设备与会话 (${sessions.length})`}
        subtitle="在客户端或 Web 端退出仅注销对应端会话；如需远程踢出某台设备，可在此处操作"
        actions={
          <button
            type="button"
            onClick={() => void loadSessions()}
            className="flex items-center gap-1 rounded-xl bg-[var(--bg-sidebar)] px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingSessions ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </button>
        }
      >
        {sessions.length === 0 ? (
          <div className="py-6 text-center text-xs" style={{ color: "var(--text-muted)" }}>
            暂无登录会话记录
          </div>
        ) : (
          <div className="space-y-2">
            {sessions.map((s) => {
              const isCurrent = Boolean(currentSessionId && s.id === currentSessionId);
              const isRevoked = Boolean(s.revokedAt);
              return (
                <div
                  key={s.id}
                  data-testid={`my-session-row-${s.id}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-xs"
                  style={{ backgroundColor: "var(--bg-sidebar)" }}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Laptop className="h-4 w-4 shrink-0" style={{ color: "var(--accent)" }} />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{s.deviceLabel}</span>
                        {isCurrent && <StatusBadge tone="accent" label="当前设备" />}
                        <StatusBadge
                          tone={isRevoked ? "neutral" : "success"}
                          label={isRevoked ? "已注销" : "活跃"}
                        />
                      </div>
                      <div className="font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
                        IP: {s.ipAddress || "—"} · 最近活跃: {formatDateTime(s.lastSeenAt)} · 过期: {formatDateTime(s.expiresAt)}
                      </div>
                    </div>
                  </div>
                  {!isRevoked && !isCurrent && (
                    <button
                      type="button"
                      disabled={sessionBusy.isBusy(s.id)}
                      onClick={() => void handleRevokeSession(s.id)}
                      className="flex items-center gap-1 rounded-lg bg-red-500/10 px-2.5 py-1 text-[11px] text-red-500 hover:bg-red-500/20 disabled:opacity-50"
                    >
                      <LogOut className="h-3 w-3" />
                      <span>下线</span>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </PanelCard>
    </div>
  );
};
