import React, { useEffect, useState } from "react";
import { Plus, RefreshCw, ShieldAlert, UserCheck, UserX } from "lucide-react";
import type {
  AuthSessionSummary,
  OrgMemberSummary,
  OrgRole
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button, Select } from "@tracking-harness/ui/primitives";
import {
  formatOrgRoleLabel,
  formatPlatformRoleLabel,
  formatUserStatusLabel
} from "../utils/labels.js";
import {
  InlineConfirmAction,
  PanelCard,
  StatusBadge,
  formatDateTime,
  useBusyGuard
} from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";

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
  const toast = useAdminToast();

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
    const createdEmail = email.trim();
    try {
      await client.createUser({
        email: createdEmail,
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
      toast.success(`已添加成员「${createdEmail}」`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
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
        toast.success(`已${nextStatus === "disabled" ? "禁用" : "启用"}成员「${member.email}」`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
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
        toast.success(`已更新成员「${member.email}」角色为${formatOrgRoleLabel(role)}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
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
        toast.success("已强制下线该登录会话");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      }
    });
  };

  return (
    <div className="space-y-4" data-testid="admin-users-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="font-editorial text-xl font-semibold">用户与组织成员</h1>
          <p className="text-xs text-fg-secondary">
            禁用成员将即时吊销其所有访问与刷新会话、断开长连接并停止运行中的云端沙箱。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="md"
            onClick={() => void load()}
            className="px-3 py-1.5 font-normal"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </Button>
          {canWrite && (
            <Button
              variant="primary"
              size="md"
              onClick={() => setCreateOpen((v) => !v)}
              className="px-3 py-1.5"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新建用户</span>
            </Button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      {createOpen && canWrite && (
        <PanelCard title="创建组织用户">
          <form onSubmit={(e) => void handleCreate(e)} className="grid grid-cols-1 gap-3 md:grid-cols-4">
            <input
              type="email"
              aria-label="新用户邮箱"
              placeholder="邮箱 (user@company.com)"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              className="rounded-xl px-3 py-2 text-xs outline-none bg-composer border border-subtle"
            />
            <input
              type="text"
              aria-label="新用户显示名"
              placeholder="显示名"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              required
              className="rounded-xl px-3 py-2 text-xs outline-none bg-composer border border-subtle"
            />
            <input
              type="password"
              aria-label="新用户初始密码"
              placeholder="初始密码 (至少8位)"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={8}
              className="rounded-xl px-3 py-2 text-xs outline-none bg-composer border border-subtle"
            />
            <div className="flex gap-2">
              <Select
                aria-label="新用户组织角色"
                surface="composer"
                controlSize="md"
                value={orgRole}
                onValueChange={(val) => setOrgRole(val as OrgRole)}
                className="flex-1 px-2.5"
                options={[
                  { value: "member", label: "普通成员" },
                  { value: "auditor", label: "审计员（只读）" },
                  { value: "org_admin", label: "组织管理员" }
                ]}
              />
              <Button type="submit" variant="primary" size="md" disabled={saving} className="px-4">
                {saving ? "创建中..." : "确认创建"}
              </Button>
            </div>
          </form>
        </PanelCard>
      )}

      <PanelCard title={`成员列表 (${users.length})`}>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="text-fg-muted border-b border-subtle">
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
                    className="border-b border-subtle"
                  >
                    <td className="py-2.5 pr-3">
                      <div className="font-medium">{u.displayName}</div>
                      <div className="font-code text-[11px] text-fg-muted">
                        {u.email}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3">
                      {canWrite ? (
                        <Select
                          aria-label={`${u.email} 组织角色`}
                          surface="sidebar"
                          controlSize="xs"
                          alignWidth="content"
                          disabled={rowBusy}
                          value={u.orgRole}
                          onValueChange={(val) => void handleRoleChange(u, val as OrgRole)}
                          className="text-xs"
                          options={[
                            { value: "member", label: "普通成员" },
                            { value: "auditor", label: "审计员（只读）" },
                            { value: "org_admin", label: "组织管理员" }
                          ]}
                        />
                      ) : (
                        <StatusBadge tone="accent" label={formatOrgRoleLabel(u.orgRole)} />
                      )}
                    </td>
                    <td className="py-2.5 pr-3">
                      <StatusBadge
                        tone={u.platformRole === "platform_admin" ? "accent" : "neutral"}
                        label={formatPlatformRoleLabel(u.platformRole)}
                      />
                    </td>
                    <td className="py-2.5 pr-3">
                      <StatusBadge
                        tone={u.userStatus === "active" ? "success" : "danger"}
                        label={formatUserStatusLabel(u.userStatus)}
                      />
                    </td>
                    <td className="py-2.5 pr-3 text-[11px] text-fg-secondary">
                      {formatDateTime(u.lastLoginAt)}
                    </td>
                    <td className="py-2.5">
                      <div className="flex items-center gap-1.5">
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => void openSessions(u)}
                          className="bg-sidebar px-2.5 font-normal text-fg"
                        >
                          在线会话
                        </Button>
                        {canWrite && (
                          u.userStatus === "active" ? (
                            <InlineConfirmAction
                              confirming={confirmDisableUserId === u.userId}
                              busy={rowBusy}
                              triggerLabel="禁用"
                              triggerAriaLabel={`禁用成员 ${u.displayName}`}
                              triggerIcon={<UserX className="h-3 w-3" />}
                              triggerClassName="flex items-center gap-1 whitespace-nowrap rounded-lg bg-sidebar px-2.5 py-1 text-[11px] font-normal text-danger hover:bg-hover disabled:opacity-50"
                              confirmLabel="确认禁用"
                              confirmAriaLabel={`确认禁用成员 ${u.displayName}`}
                              confirmIcon={<UserX className="h-3 w-3" />}
                              testId={`user-disable-confirm-${u.userId}`}
                              onRequestConfirm={() => setConfirmDisableUserId(u.userId)}
                              onConfirm={() => void handleToggleStatus(u)}
                              onCancel={() => setConfirmDisableUserId(null)}
                            />
                          ) : (
                            <Button
                              variant="ghost"
                              size="xs"
                              disabled={rowBusy}
                              aria-label={`启用成员 ${u.displayName}`}
                              onClick={() => void handleToggleStatus(u)}
                              className="gap-1 whitespace-nowrap bg-sidebar px-2.5 font-normal text-status-success-fg hover:text-status-success-fg"
                            >
                              <UserCheck className="h-3 w-3" />
                              <span>启用</span>
                            </Button>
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
              className="rounded-lg px-2.5 py-1 text-xs hover:bg-hover"
            >
              关闭
            </button>
          }
        >
          {sessionsLoading ? (
            <div className="py-4 text-xs text-fg-muted">
              加载会话中...
            </div>
          ) : sessions.length === 0 ? (
            <div className="py-4 text-xs text-fg-muted">
              无登录会话记录
            </div>
          ) : (
            <div className="space-y-2">
              {sessions.map((s) => (
                <div
                  key={s.id}
                  data-testid={`admin-user-session-row-${s.id}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs bg-sidebar border border-subtle"
                >
                  <div>
                    <div className="flex items-center gap-2 font-medium">
                      <span>{s.deviceLabel}</span>
                      <StatusBadge
                        tone={s.revokedAt ? "danger" : "success"}
                        label={s.revokedAt ? "已吊销" : "有效"}
                      />
                    </div>
                    <div className="font-code text-[11px] text-fg-muted">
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
                      triggerClassName="flex items-center gap-1 whitespace-nowrap rounded-lg bg-danger/10 px-2.5 py-1 text-[11px] font-medium text-danger hover:bg-danger/20 disabled:opacity-50"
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
