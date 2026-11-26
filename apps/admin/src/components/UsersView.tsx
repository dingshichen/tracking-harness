import React, { useEffect, useState } from "react";
import { Plus, RefreshCw, ShieldAlert, UserCheck, UserX } from "lucide-react";
import type {
  AuthSessionSummary,
  OrgMemberSummary,
  OrgRole
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import {
  InlineConfirmAction,
  PanelCard,
  StatusBadge,
  formatDateTime,
  useBusyGuard
} from "./AdminPrimitives.js";

/**
 * 用户与登录会话治理视图：新增用户、角色调整、立即启停用户（吊销会话及停止沙箱）、活跃登录终端管理。
 * @author ding.shichen
 */
export const UsersView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
}> = ({ client, canWrite }) => {
  const [users, setUsers] = useState<OrgMemberSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [orgRole, setOrgRole] = useState<OrgRole>("member");
  const [saving, setSaving] = useState(false);

  const [selectedUser, setSelectedUser] = useState<OrgMemberSummary | null>(null);
  const [sessions, setSessions] = useState<AuthSessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [confirmDisableUserId, setConfirmDisableUserId] = useState<string | null>(null);
  const [confirmRevokeSessionId, setConfirmRevokeSessionId] = useState<string | null>(null);
  const userBusy = useBusyGuard();
  const sessionBusy = useBusyGuard();

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await client.listUsers();
      setUsers(list);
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

  const openSessions = async (member: OrgMemberSummary) => {
    setSelectedUser(member);
    setConfirmRevokeSessionId(null);
    setSessionsLoading(true);
    try {
      const list = await client.listUserSessions(member.userId);
      setSessions(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSessionsLoading(false);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite) return;
    setSaving(true);
    setError(null);
    try {
      await client.createUser({
        email: email.trim(),
        displayName: displayName.trim(),
        password,
        orgRole
      });
      setCreateOpen(false);
      setEmail("");
      setDisplayName("");
      setPassword("");
      setOrgRole("member");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleStatus = async (member: OrgMemberSummary) => {
    if (!canWrite) return;
    const nextStatus = member.userStatus === "active" ? "disabled" : "active";
    await userBusy.run(member.userId, async () => {
      setError(null);
      try {
        await client.updateMember(member.userId, { status: nextStatus });
        setConfirmDisableUserId((prev) => (prev === member.userId ? null : prev));
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleRoleChange = async (member: OrgMemberSummary, role: OrgRole) => {
    if (!canWrite) return;
    await userBusy.run(member.userId, async () => {
      setError(null);
      try {
        await client.updateMember(member.userId, { orgRole: role });
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleRevokeSession = async (sessionId: string) => {
    if (!canWrite || !selectedUser) return;
    await sessionBusy.run(sessionId, async () => {
      setError(null);
      try {
        await client.revokeSession(sessionId);
        setConfirmRevokeSessionId((prev) => (prev === sessionId ? null : prev));
        await openSessions(selectedUser);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  return (
    <div className="space-y-4" data-testid="admin-users-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="font-editorial text-xl font-semibold">用户与组织成员 Users & RBAC</h1>
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            禁用成员将即时吊销其所有 Access/Refresh 会话、断开长连接并停止运行中的云端沙箱。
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
              onClick={() => setCreateOpen((v) => !v)}
              className="flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium text-white"
              style={{ backgroundColor: "var(--accent)" }}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新建用户</span>
            </button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-500">
          {error}
        </div>
      )}

      {createOpen && canWrite && (
        <PanelCard title="创建组织用户">
          <form onSubmit={(e) => void handleCreate(e)} className="grid grid-cols-1 gap-3 md:grid-cols-4">
            <input
              type="email"
              aria-label="New User Email"
              placeholder="邮箱 (user@company.com)"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              className="rounded-xl px-3 py-2 text-xs outline-none"
              style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
            />
            <input
              type="text"
              aria-label="New User Display Name"
              placeholder="显示名"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              required
              className="rounded-xl px-3 py-2 text-xs outline-none"
              style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
            />
            <input
              type="password"
              aria-label="New User Password"
              placeholder="初始密码 (至少8位)"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={8}
              className="rounded-xl px-3 py-2 text-xs outline-none"
              style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
            />
            <div className="flex gap-2">
              <select
                aria-label="New User Org Role"
                value={orgRole}
                onChange={(e) => setOrgRole(e.target.value as OrgRole)}
                className="flex-1 rounded-xl px-2.5 py-2 text-xs outline-none"
                style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
              >
                <option value="member">member (普通成员)</option>
                <option value="auditor">auditor (只读审计)</option>
                <option value="org_admin">org_admin (组织管理员)</option>
              </select>
              <button
                type="submit"
                disabled={saving}
                className="rounded-xl px-4 py-2 text-xs font-medium text-white disabled:opacity-50"
                style={{ backgroundColor: "var(--accent)" }}
              >
                {saving ? "创建中..." : "确认创建"}
              </button>
            </div>
          </form>
        </PanelCard>
      )}

      <PanelCard title={`成员列表 (${users.length})`}>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr style={{ color: "var(--text-muted)", borderBottom: "1px solid var(--border-subtle)" }}>
                <th className="py-2 pr-3 font-medium">用户</th>
                <th className="py-2 pr-3 font-medium">组织角色</th>
                <th className="py-2 pr-3 font-medium">平台身份</th>
                <th className="py-2 pr-3 font-medium">状态</th>
                <th className="py-2 pr-3 font-medium">最近登录</th>
                <th className="py-2 font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => {
                const rowBusy = userBusy.isBusy(u.userId);
                return (
                  <tr
                    key={u.id}
                    data-testid={`admin-user-row-${u.userId}`}
                    style={{ borderBottom: "1px solid var(--border-subtle)" }}
                  >
                    <td className="py-2.5 pr-3">
                      <div className="font-medium">{u.displayName}</div>
                      <div className="font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
                        {u.email}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3">
                      {canWrite ? (
                        <select
                          aria-label={`Role for ${u.email}`}
                          disabled={rowBusy}
                          value={u.orgRole}
                          onChange={(e) => void handleRoleChange(u, e.target.value as OrgRole)}
                          className="rounded-lg px-2 py-1 text-xs outline-none disabled:opacity-50"
                          style={{ backgroundColor: "var(--bg-sidebar)", border: "1px solid var(--border-subtle)" }}
                        >
                          <option value="member">member</option>
                          <option value="auditor">auditor</option>
                          <option value="org_admin">org_admin</option>
                        </select>
                      ) : (
                        <StatusBadge tone="accent" label={u.orgRole} />
                      )}
                    </td>
                    <td className="py-2.5 pr-3">
                      <StatusBadge
                        tone={u.platformRole === "platform_admin" ? "accent" : "neutral"}
                        label={u.platformRole}
                      />
                    </td>
                    <td className="py-2.5 pr-3">
                      <StatusBadge
                        tone={u.userStatus === "active" ? "success" : "danger"}
                        label={u.userStatus}
                      />
                    </td>
                    <td className="py-2.5 pr-3 text-[11px]" style={{ color: "var(--text-secondary)" }}>
                      {formatDateTime(u.lastLoginAt)}
                    </td>
                    <td className="py-2.5">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void openSessions(u)}
                          className="rounded-lg px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)]"
                          style={{ backgroundColor: "var(--bg-sidebar)" }}
                        >
                          在线会话
                        </button>
                        {canWrite && (
                          u.userStatus === "active" ? (
                            <InlineConfirmAction
                              confirming={confirmDisableUserId === u.userId}
                              busy={rowBusy}
                              triggerLabel="禁用"
                              triggerAriaLabel={`禁用成员 ${u.displayName}`}
                              triggerIcon={<UserX className="h-3 w-3" />}
                              triggerClassName="flex items-center gap-1 whitespace-nowrap rounded-lg px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                              triggerStyle={{
                                backgroundColor: "var(--bg-sidebar)",
                                color: "var(--status-danger-fg)"
                              }}
                              confirmLabel="确认禁用"
                              confirmAriaLabel={`确认禁用成员 ${u.displayName}`}
                              confirmIcon={<UserX className="h-3 w-3" />}
                              testId={`user-disable-confirm-${u.userId}`}
                              onRequestConfirm={() => setConfirmDisableUserId(u.userId)}
                              onConfirm={() => void handleToggleStatus(u)}
                              onCancel={() => setConfirmDisableUserId(null)}
                            />
                          ) : (
                            <button
                              type="button"
                              disabled={rowBusy}
                              aria-label={`启用成员 ${u.displayName}`}
                              onClick={() => void handleToggleStatus(u)}
                              className="flex items-center gap-1 whitespace-nowrap rounded-lg px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                              style={{
                                backgroundColor: "var(--bg-sidebar)",
                                color: "var(--status-success-fg)"
                              }}
                            >
                              <UserCheck className="h-3 w-3" />
                              <span>启用</span>
                            </button>
                          )
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </PanelCard>

      {selectedUser && (
        <PanelCard
          title={`登录会话列表 · ${selectedUser.displayName} (${selectedUser.email})`}
          actions={
            <button
              type="button"
              onClick={() => setSelectedUser(null)}
              className="rounded-lg px-2.5 py-1 text-xs hover:bg-[var(--bg-hover)]"
            >
              关闭
            </button>
          }
        >
          {sessionsLoading ? (
            <div className="py-4 text-xs" style={{ color: "var(--text-muted)" }}>
              加载会话中...
            </div>
          ) : sessions.length === 0 ? (
            <div className="py-4 text-xs" style={{ color: "var(--text-muted)" }}>
              无登录会话记录
            </div>
          ) : (
            <div className="space-y-2">
              {sessions.map((s) => (
                <div
                  key={s.id}
                  data-testid={`admin-user-session-row-${s.id}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                  style={{ backgroundColor: "var(--bg-sidebar)", border: "1px solid var(--border-subtle)" }}
                >
                  <div>
                    <div className="flex items-center gap-2 font-medium">
                      <span>{s.deviceLabel}</span>
                      <StatusBadge
                        tone={s.revokedAt ? "danger" : "success"}
                        label={s.revokedAt ? "已吊销" : "有效"}
                      />
                    </div>
                    <div className="font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
                      IP: {s.ipAddress || "—"} · 最近活跃: {formatDateTime(s.lastSeenAt)} · 过期:{" "}
                      {formatDateTime(s.expiresAt)}
                    </div>
                  </div>
                  {canWrite && !s.revokedAt && (
                    <InlineConfirmAction
                      confirming={confirmRevokeSessionId === s.id}
                      busy={sessionBusy.isBusy(s.id)}
                      triggerLabel="强踢吊销"
                      triggerAriaLabel={`强踢吊销会话 ${s.deviceLabel}`}
                      triggerIcon={<ShieldAlert className="h-3 w-3" />}
                      triggerClassName="flex items-center gap-1 whitespace-nowrap rounded-lg bg-red-500/10 px-2.5 py-1 text-[11px] font-medium text-red-500 hover:bg-red-500/20 disabled:opacity-50"
                      confirmLabel="确认吊销"
                      confirmAriaLabel={`确认吊销会话 ${s.deviceLabel}`}
                      confirmIcon={<ShieldAlert className="h-3 w-3" />}
                      testId={`session-revoke-confirm-${s.id}`}
                      onRequestConfirm={() => setConfirmRevokeSessionId(s.id)}
                      onConfirm={() => void handleRevokeSession(s.id)}
                      onCancel={() => setConfirmRevokeSessionId(null)}
                    />
                  )}
                </div>
              ))}
            </div>
          )}
        </PanelCard>
      )}
    </div>
  );
};
