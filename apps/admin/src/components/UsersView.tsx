import React, { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  Eye,
  EyeOff,
  KeyRound,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  ShieldAlert,
  UserCheck,
  UserX,
  X
} from "lucide-react";
import type {
  AuthSessionSummary,
  OrgMemberSummary,
  OrgRole,
  UserStatus
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button, DropdownButton, Input, Select } from "@tracking-harness/ui/primitives";
import {
  formatOrgRoleLabel,
  formatPlatformRoleLabel,
  formatSessionDeviceLabel,
  formatUserStatusLabel,
  isBootstrapSession
} from "../utils/labels.js";
import {
  AdminModal,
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

const USER_PAGE_SIZE = 20;
const SESSION_PAGE_SIZE = 10;

/**
 * 用户与登录会话治理视图：弹窗新建用户、角色调整、立即启停用户（吊销会话及停止沙箱）、弹窗式活跃登录终端管理。
 * @author ding.shichen
 */
export const UsersView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
  currentUserId?: string;
  isPlatformAdmin?: boolean;
  initialStatusFilter?: "" | UserStatus;
  resetVersion?: number;
  onInspectUserBots?: (member: OrgMemberSummary) => void;
}> = ({
  client,
  canWrite,
  currentUserId,
  isPlatformAdmin = false,
  initialStatusFilter = "",
  resetVersion = 0,
  onInspectUserBots
}) => {
  const [users, setUsers] = useState<OrgMemberSummary[]>([]);
  const [usersTotal, setUsersTotal] = useState<number | null>(null);
  const [userPage, setUserPage] = useState(1);
  const [userQuery, setUserQuery] = useState("");
  const [appliedUserQuery, setAppliedUserQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<"" | OrgRole>("");
  const [statusFilter, setStatusFilter] = useState<"" | UserStatus>(initialStatusFilter);
  const lastResetVersionRef = useRef(resetVersion);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const toast = useAdminToast();

  const [createOpen, setCreateOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [showCreatePassword, setShowCreatePassword] = useState(false);
  const [orgRole, setOrgRole] = useState<OrgRole>("member");
  const [saving, setSaving] = useState(false);

  const [editNameUser, setEditNameUser] = useState<OrgMemberSummary | null>(null);
  const [editNameValue, setEditNameValue] = useState("");
  const [editNameSaving, setEditNameSaving] = useState(false);
  const [editNameError, setEditNameError] = useState<string | null>(null);

  const [resetPwdUser, setResetPwdUser] = useState<OrgMemberSummary | null>(null);
  const [resetPwdValue, setResetPwdValue] = useState("");
  const [showResetPwd, setShowResetPwd] = useState(false);
  const [resetPwdSaving, setResetPwdSaving] = useState(false);
  const [resetPwdError, setResetPwdError] = useState<string | null>(null);

  const [selectedUser, setSelectedUser] = useState<OrgMemberSummary | null>(null);
  const [sessions, setSessions] = useState<AuthSessionSummary[]>([]);
  const [sessionsTotal, setSessionsTotal] = useState<number | null>(null);
  const [sessionPage, setSessionPage] = useState(1);
  const [sessionQuery, setSessionQuery] = useState("");
  const [appliedSessionQuery, setAppliedSessionQuery] = useState("");
  const [sessionStatusFilter, setSessionStatusFilter] = useState<"" | "active" | "revoked">("");
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [confirmDisableUserId, setConfirmDisableUserId] = useState<string | null>(null);
  const [confirmRevokeSessionId, setConfirmRevokeSessionId] = useState<string | null>(null);
  const usersReqSeqRef = useRef(0);
  const sessionsReqSeqRef = useRef(0);
  const userBusy = useBusyGuard();
  const sessionBusy = useBusyGuard();
  const confirmDisableBusy = confirmDisableUserId ? userBusy.isBusy(confirmDisableUserId) : false;

  useEffect(() => {
    if (!confirmDisableUserId || confirmDisableBusy) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setConfirmDisableUserId(null);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [confirmDisableUserId, confirmDisableBusy]);

  const load = async (
    nextPage = userPage,
    nextQuery = appliedUserQuery,
    nextRole = roleFilter,
    nextStatus = statusFilter
  ) => {
    const seq = ++usersReqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await client.listUsers({
        query: nextQuery.trim() || undefined,
        role: nextRole || undefined,
        status: nextStatus || undefined,
        limit: USER_PAGE_SIZE,
        offset: (nextPage - 1) * USER_PAGE_SIZE
      });
      if (seq !== usersReqSeqRef.current) return;
      const normalized = normalizePaginatedResult(res);
      if (
        normalized.items.length === 0 &&
        nextPage > 1 &&
        normalized.total !== null &&
        normalized.total > 0
      ) {
        const fallbackPage = Math.max(1, Math.ceil(normalized.total / USER_PAGE_SIZE));
        setUserPage(fallbackPage);
        void load(fallbackPage, nextQuery, nextRole, nextStatus);
        return;
      }
      setUsers(normalized.items);
      setUsersTotal(normalized.total);
    } catch (err) {
      if (seq !== usersReqSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === usersReqSeqRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (resetVersion === lastResetVersionRef.current) return;
    lastResetVersionRef.current = resetVersion;
    setUserQuery("");
    setAppliedUserQuery("");
    setRoleFilter("");
    setStatusFilter(initialStatusFilter);
    setUserPage(1);
    void load(1, "", "", initialStatusFilter);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetVersion, initialStatusFilter]);

  const loadUserSessions = async (
    member: OrgMemberSummary,
    nextPage = sessionPage,
    nextQuery = appliedSessionQuery,
    nextStatus = sessionStatusFilter
  ) => {
    const seq = ++sessionsReqSeqRef.current;
    setSessionsLoading(true);
    setSessionsError(null);
    try {
      const res = await client.listUserSessions(member.userId, {
        query: nextQuery.trim() || undefined,
        status: nextStatus || undefined,
        limit: SESSION_PAGE_SIZE,
        offset: (nextPage - 1) * SESSION_PAGE_SIZE
      });
      if (seq !== sessionsReqSeqRef.current) return;
      const normalized = normalizePaginatedResult(res);
      if (
        normalized.items.length === 0 &&
        nextPage > 1 &&
        normalized.total !== null &&
        normalized.total > 0
      ) {
        const fallbackPage = Math.max(1, Math.ceil(normalized.total / SESSION_PAGE_SIZE));
        setSessionPage(fallbackPage);
        void loadUserSessions(member, fallbackPage, nextQuery, nextStatus);
        return;
      }
      setSessions(normalized.items);
      setSessionsTotal(normalized.total);
    } catch (err) {
      if (seq !== sessionsReqSeqRef.current) return;
      setSessionsError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === sessionsReqSeqRef.current) {
        setSessionsLoading(false);
      }
    }
  };

  const openSessions = async (member: OrgMemberSummary) => {
    setSelectedUser(member);
    setSessions([]);
    setSessionsTotal(null);
    setSessionsError(null);
    setConfirmRevokeSessionId(null);
    setSessionPage(1);
    setSessionQuery("");
    setAppliedSessionQuery("");
    setSessionStatusFilter("");
    await loadUserSessions(member, 1, "", "");
  };

  const closeSessionsModal = () => {
    setSelectedUser(null);
    setSessions([]);
    setSessionsTotal(null);
    setSessionsError(null);
    setConfirmRevokeSessionId(null);
  };

  const closeCreateModal = () => {
    if (saving) return;
    setCreateOpen(false);
    setEmail("");
    setDisplayName("");
    setPassword("");
    setShowCreatePassword(false);
    setOrgRole("member");
  };

  const handleSaveEditName = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite || !editNameUser || editNameSaving) return;
    const trimmed = editNameValue.trim();
    if (!trimmed) {
      setEditNameError("显示名不能为空");
      return;
    }
    setEditNameSaving(true);
    setEditNameError(null);
    try {
      await client.updateMember(editNameUser.userId, { displayName: trimmed });
      setEditNameUser(null);
      await load();
      toast.success(`已更新成员显示名为「${trimmed}」`);
    } catch (err) {
      setEditNameError(err instanceof Error ? err.message : String(err));
    } finally {
      setEditNameSaving(false);
    }
  };

  const handleSaveResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite || !resetPwdUser || resetPwdSaving) return;
    if (resetPwdValue.length < 8) {
      setResetPwdError("新密码长度至少 8 位");
      return;
    }
    setResetPwdSaving(true);
    setResetPwdError(null);
    const targetName = resetPwdUser.displayName;
    try {
      await client.updateMember(resetPwdUser.userId, { resetPassword: resetPwdValue });
      setResetPwdUser(null);
      setResetPwdValue("");
      setShowResetPwd(false);
      await load();
      toast.success(`已重置「${targetName}」的登录密码并吊销其旧会话`);
    } catch (err) {
      setResetPwdError(err instanceof Error ? err.message : String(err));
    } finally {
      setResetPwdSaving(false);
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
      setUserPage(1);
      await load(1, appliedUserQuery, roleFilter, statusFilter);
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
    if (currentUserId && member.userId === currentUserId && member.userStatus === "active") return;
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
    if (currentUserId && member.userId === currentUserId) return;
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
        await loadUserSessions(selectedUser, sessionPage, appliedSessionQuery, sessionStatusFilter);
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
        <h1 className="font-editorial text-xl font-semibold">用户与角色</h1>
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
              onClick={() => setCreateOpen(true)}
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

      <PanelCard title={formatPaginatedTitle("成员列表", usersTotal)}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setAppliedUserQuery(userQuery);
            setUserPage(1);
            void load(1, userQuery, roleFilter, statusFilter);
          }}
          className="mb-3 flex flex-wrap items-center gap-2"
        >
          <div className="relative w-64 max-w-full sm:w-72">
            <Input
              type="text"
              aria-label="搜索成员邮箱或名称"
              placeholder="搜索邮箱或名称"
              value={userQuery}
              onChange={(e) => setUserQuery(e.target.value)}
              surface="composer"
              controlSize="md"
              fullWidth
              className={`pl-3 ${userQuery ? "pr-7" : "pr-3"}`}
            />
            {userQuery && (
              <button
                type="button"
                aria-label="清空成员搜索"
                onClick={() => {
                  setUserQuery("");
                  setAppliedUserQuery("");
                  setUserPage(1);
                  void load(1, "", roleFilter, statusFilter);
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <Select
            aria-label="按组织角色筛选成员"
            surface="composer"
            controlSize="md"
            alignWidth="content"
            value={roleFilter}
            onValueChange={(val) => {
              const next = val as "" | OrgRole;
              setRoleFilter(next);
              setUserPage(1);
              void load(1, appliedUserQuery, next, statusFilter);
            }}
            options={[
              { value: "", label: "全部角色" },
              { value: "org_admin", label: "组织管理员" },
              { value: "auditor", label: "审计员（只读）" },
              { value: "member", label: "普通成员" }
            ]}
          />
          <Select
            aria-label="按状态筛选成员"
            surface="composer"
            controlSize="md"
            alignWidth="content"
            value={statusFilter}
            onValueChange={(val) => {
              const next = val as "" | UserStatus;
              setStatusFilter(next);
              setUserPage(1);
              void load(1, appliedUserQuery, roleFilter, next);
            }}
            options={[
              { value: "", label: "全部状态" },
              { value: "active", label: "正常" },
              { value: "disabled", label: "已禁用" }
            ]}
          />
          <Button type="submit" variant="secondary" size="md" className="px-3 py-1.5 font-normal">
            查询
          </Button>
        </form>

        {users.length === 0 ? (
          <TableEmptyState
            testId="admin-users-empty-state"
            isFiltered={Boolean(appliedUserQuery.trim() || roleFilter || statusFilter)}
            emptyMessage="暂无组织成员"
            onResetFilters={() => {
              setUserQuery("");
              setAppliedUserQuery("");
              setRoleFilter("");
              setStatusFilter("");
              setUserPage(1);
              void load(1, "", "", "");
            }}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="text-fg-muted border-b border-subtle">
                  <th className="py-2 pr-4 font-medium">用户</th>
                  <th className="whitespace-nowrap py-2 pr-4 font-medium">组织角色</th>
                  <th className="whitespace-nowrap py-2 pr-4 font-medium">平台身份</th>
                  <th className="whitespace-nowrap py-2 pr-4 font-medium">状态</th>
                  <th className="whitespace-nowrap py-2 pr-4 font-medium">Bot</th>
                  <th className="whitespace-nowrap py-2 pr-4 font-medium">最近登录</th>
                  <th className="whitespace-nowrap py-2 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => {
                  const rowBusy = userBusy.isBusy(u.userId);
                  const isSelf = Boolean(currentUserId && u.userId === currentUserId);
                  const isProtectedPlatformAdmin =
                    u.platformRole === "platform_admin" && !isPlatformAdmin;
                  const canMutateRow = canWrite && !isProtectedPlatformAdmin;
                  const confirmingDisable =
                    canMutateRow && !isSelf && u.userStatus === "active" && confirmDisableUserId === u.userId;
                  const botCount = u.botCount ?? 0;
                  const activeBotCount = u.activeBotCount ?? botCount;
                  const isDisabled = u.userStatus === "disabled";
                  const moreMenuItems = canMutateRow
                    ? [
                        {
                          id: "edit-name",
                          label: "编辑名称",
                          icon: <Pencil className="h-3.5 w-3.5" />,
                          disabled: rowBusy,
                          testId: `admin-user-edit-name-${u.userId}`,
                          onSelect: () => {
                            setEditNameUser(u);
                            setEditNameValue(u.displayName);
                            setEditNameError(null);
                          }
                        },
                        {
                          id: "reset-password",
                          label: "重置密码",
                          icon: <KeyRound className="h-3.5 w-3.5" />,
                          disabled: rowBusy,
                          testId: `admin-user-reset-password-${u.userId}`,
                          onSelect: () => {
                            setResetPwdUser(u);
                            setResetPwdValue("");
                            setShowResetPwd(false);
                            setResetPwdError(null);
                          }
                        },
                        ...(u.userStatus === "active"
                          ? [
                              {
                                id: "disable",
                                label: "禁用成员",
                                ariaLabel: `禁用成员 ${u.displayName}`,
                                icon: <UserX className="h-3.5 w-3.5" />,
                                tone: "danger" as const,
                                disabled: rowBusy || isSelf,
                                testId: `admin-user-disable-${u.userId}`,
                                onSelect: () => {
                                  if (!isSelf) setConfirmDisableUserId(u.userId);
                                }
                              }
                            ]
                          : [
                              {
                                id: "enable",
                                label: "启用成员",
                                ariaLabel: `启用成员 ${u.displayName}`,
                                icon: <UserCheck className="h-3.5 w-3.5" />,
                                disabled: rowBusy,
                                testId: `admin-user-enable-${u.userId}`,
                                onSelect: () => void handleToggleStatus(u)
                              }
                            ])
                      ]
                    : [];
                  return (
                    <React.Fragment key={u.id}>
                      <tr
                        data-testid={`admin-user-row-${u.userId}`}
                        className={`border-b border-subtle last:border-b-0 hover:bg-hover/40 transition-colors ${
                          isDisabled ? "opacity-65" : ""
                        }`}
                      >
                        <td className="max-w-[180px] py-2.5 pr-4 xl:max-w-[260px]">
                          <div className="flex items-center gap-1 font-medium text-fg">
                            <span className="truncate" title={u.displayName}>
                              {u.displayName}
                            </span>
                            {isSelf && (
                              <span className="shrink-0 whitespace-nowrap text-[11px] font-normal text-fg-muted">
                                （当前账号）
                              </span>
                            )}
                          </div>
                          <div
                            className="font-code truncate text-[11px] text-fg-muted"
                            title={u.email}
                          >
                            {u.email}
                          </div>
                        </td>
                        <td className="whitespace-nowrap py-2.5 pr-4">
                          {canWrite ? (
                            <span
                              className="inline-block"
                              title={
                                isSelf
                                  ? "不可调整当前登录账号的组织角色"
                                  : isProtectedPlatformAdmin
                                    ? "仅平台管理员可调整平台管理员的组织角色"
                                    : undefined
                              }
                            >
                              <Select
                                aria-label={`${u.email} 组织角色`}
                                surface="sidebar"
                                controlSize="xs"
                                alignWidth="content"
                                disabled={rowBusy || isSelf || isProtectedPlatformAdmin}
                                value={u.orgRole}
                                onValueChange={(val) => void handleRoleChange(u, val as OrgRole)}
                                className="text-xs"
                                options={[
                                  { value: "member", label: "普通成员" },
                                  { value: "auditor", label: "审计员（只读）" },
                                  { value: "org_admin", label: "组织管理员" }
                                ]}
                              />
                            </span>
                          ) : (
                            <span className="text-fg-secondary">{formatOrgRoleLabel(u.orgRole)}</span>
                          )}
                        </td>
                        <td className="whitespace-nowrap py-2.5 pr-4">
                          {u.platformRole === "platform_admin" ? (
                            <StatusBadge
                              tone="accent"
                              label={formatPlatformRoleLabel(u.platformRole)}
                            />
                          ) : (
                            <span className="text-fg-muted">{formatPlatformRoleLabel(u.platformRole)}</span>
                          )}
                        </td>
                        <td className="whitespace-nowrap py-2.5 pr-4">
                          {u.userStatus === "disabled" ? (
                            <StatusBadge
                              tone="danger"
                              label={formatUserStatusLabel(u.userStatus)}
                            />
                          ) : (
                            <span className="text-fg-secondary">{formatUserStatusLabel(u.userStatus)}</span>
                          )}
                        </td>
                        <td className="whitespace-nowrap py-2.5 pr-4">
                          {onInspectUserBots && botCount > 0 ? (
                            <button
                              type="button"
                              data-testid={`user-bot-count-${u.userId}`}
                              aria-label={`查看 ${u.displayName} 的 Bot（${botCount}）`}
                              onClick={() => onInspectUserBots(u)}
                              className="font-code inline-flex cursor-pointer items-center gap-1 rounded-full border border-subtle bg-sidebar px-2 py-0.5 text-xs font-medium text-accent transition hover:border-accent hover:bg-accent-soft/40"
                            >
                              <span>{botCount}</span>
                              <ArrowUpRight className="h-3 w-3 opacity-75" aria-hidden="true" />
                            </button>
                          ) : (
                            <span
                              data-testid={`user-bot-count-${u.userId}`}
                              className="font-code text-xs text-fg-muted"
                            >
                              {botCount > 0 ? botCount : "—"}
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap py-2.5 pr-4 text-[11px] tabular-nums text-fg-secondary">
                          {formatDateTime(u.lastLoginAt)}
                        </td>
                        <td className="py-2.5 text-right whitespace-nowrap">
                          <div className="inline-flex shrink-0 items-center justify-end gap-1.5 whitespace-nowrap">
                            <Button
                              variant="secondary"
                              size="xs"
                              onClick={() => void openSessions(u)}
                              className="shrink-0 whitespace-nowrap font-normal"
                            >
                              在线会话
                            </Button>
                            {canWrite && (
                              <DropdownButton
                                icon={<MoreHorizontal className="h-3.5 w-3.5" />}
                                aria-label={`更多操作 ${u.displayName}`}
                                data-testid={`admin-user-more-${u.userId}`}
                                hideChevron
                                disabled={rowBusy || isProtectedPlatformAdmin}
                                placement="bottom-end"
                                items={moreMenuItems}
                                triggerClassName="h-6 w-6 px-0"
                              />
                            )}
                          </div>
                        </td>
                      </tr>
                      {confirmingDisable && (
                        <tr className="border-b border-subtle last:border-b-0">
                          <td colSpan={7} className="py-2">
                            <div
                              data-testid={`user-disable-confirm-${u.userId}`}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-subtle bg-sidebar px-3 py-2 text-xs"
                            >
                              <span className="text-fg-secondary">
                                {activeBotCount > 0
                                  ? `确认禁用成员「${u.displayName}」？其名下 ${activeBotCount} 只 Bot 将一并停用。`
                                  : `确认禁用成员「${u.displayName}」？`}
                              </span>
                              <div className="flex shrink-0 items-center gap-1.5">
                                <Button
                                  variant="dangerSolid"
                                  size="xs"
                                  disabled={rowBusy}
                                  aria-label={`确认禁用成员 ${u.displayName}`}
                                  onClick={() => void handleToggleStatus(u)}
                                  className="gap-1 whitespace-nowrap"
                                >
                                  <UserX className="h-3 w-3" />
                                  <span>确认禁用</span>
                                </Button>
                                <Button
                                  variant="secondary"
                                  size="xs"
                                  disabled={rowBusy}
                                  onClick={() => setConfirmDisableUserId(null)}
                                  className="whitespace-nowrap font-normal"
                                >
                                  取消
                                </Button>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <TablePagination
          testId="users-pagination"
          page={userPage}
          pageSize={USER_PAGE_SIZE}
          total={usersTotal}
          itemCount={users.length}
          loading={loading}
          onPageChange={(nextPage) => {
            setUserPage(nextPage);
            void load(nextPage, appliedUserQuery, roleFilter, statusFilter);
          }}
        />
      </PanelCard>

      {canWrite && (
        <AdminModal
          open={createOpen}
          data-testid="admin-create-user-modal"
          title="创建组织用户"
          onClose={closeCreateModal}
        >
          <form onSubmit={(e) => void handleCreate(e)} className="space-y-3 text-xs">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="create-user-email" className="block text-[11px] font-medium text-fg-secondary">
                  邮箱
                </label>
                <Input
                  id="create-user-email"
                  type="email"
                  aria-label="新用户邮箱"
                  placeholder="user@company.com"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="create-user-display-name" className="block text-[11px] font-medium text-fg-secondary">
                  显示名
                </label>
                <Input
                  id="create-user-display-name"
                  type="text"
                  aria-label="新用户显示名"
                  placeholder="显示名"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="create-user-password" className="block text-[11px] font-medium text-fg-secondary">
                  初始密码
                </label>
                <div className="relative">
                  <Input
                    id="create-user-password"
                    type={showCreatePassword ? "text" : "password"}
                    autoComplete="new-password"
                    aria-label="新用户初始密码"
                    placeholder="至少 8 位"
                    surface="composer"
                    controlSize="md"
                    fullWidth
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="pr-9"
                    required
                    minLength={8}
                  />
                  <button
                    type="button"
                    aria-label={showCreatePassword ? "隐藏初始密码" : "显示初始密码"}
                    onClick={() => setShowCreatePassword((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-fg-muted hover:bg-hover hover:text-fg"
                  >
                    {showCreatePassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>
              <div className="space-y-1">
                <label htmlFor="create-user-role" className="block text-[11px] font-medium text-fg-secondary">
                  组织角色
                </label>
                <Select
                  id="create-user-role"
                  aria-label="新用户组织角色"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  value={orgRole}
                  onValueChange={(val) => setOrgRole(val as OrgRole)}
                  options={[
                    { value: "member", label: "普通成员" },
                    { value: "auditor", label: "审计员（只读）" },
                    { value: "org_admin", label: "组织管理员" }
                  ]}
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t border-subtle pt-3">
              <Button type="button" variant="secondary" size="md" onClick={closeCreateModal} disabled={saving}>
                取消
              </Button>
              <Button type="submit" variant="primary" size="md" disabled={saving}>
                {saving ? "创建中..." : "确认创建"}
              </Button>
            </div>
          </form>
        </AdminModal>
      )}

      <AdminModal
        open={Boolean(selectedUser)}
        data-testid="admin-user-sessions-modal"
        maxWidthClass="max-w-2xl"
        title={
          selectedUser
            ? formatPaginatedTitle(`登录会话 · ${selectedUser.displayName}`, sessionsTotal)
            : "登录会话"
        }
        subtitle={selectedUser?.email}
        onClose={closeSessionsModal}
      >
        {selectedUser && (
          <div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setAppliedSessionQuery(sessionQuery);
                setSessionPage(1);
                void loadUserSessions(selectedUser, 1, sessionQuery, sessionStatusFilter);
              }}
              className="mb-3 flex flex-wrap items-center gap-2"
            >
              <div className="relative min-w-48 flex-1">
                <Input
                  type="text"
                  aria-label="搜索成员登录设备或 IP"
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
                    aria-label="清空成员会话搜索"
                    onClick={() => {
                      setSessionQuery("");
                      setAppliedSessionQuery("");
                      setSessionPage(1);
                      void loadUserSessions(selectedUser, 1, "", sessionStatusFilter);
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
              <Select
                aria-label="按成员会话状态筛选"
                surface="composer"
                controlSize="md"
                alignWidth="content"
                value={sessionStatusFilter}
                onValueChange={(val) => {
                  const next = val as "" | "active" | "revoked";
                  setSessionStatusFilter(next);
                  setSessionPage(1);
                  void loadUserSessions(selectedUser, 1, appliedSessionQuery, next);
                }}
                options={[
                  { value: "", label: "全部状态" },
                  { value: "active", label: "有效" },
                  { value: "revoked", label: "已吊销" }
                ]}
              />
              <Button type="submit" variant="secondary" size="md" className="px-3 py-1.5 font-normal">
                查询
              </Button>
            </form>

            {canWrite && selectedUser.platformRole === "platform_admin" && !isPlatformAdmin && (
              <div
                data-testid="admin-user-sessions-protected-notice"
                className="mb-3 rounded-xl border border-subtle bg-sidebar px-3 py-2 text-[11px] text-fg-secondary"
              >
                仅平台管理员可吊销平台管理员的登录会话。
              </div>
            )}

            {sessionsError && (
              <div
                role="alert"
                data-testid="admin-user-sessions-error"
                className="mb-3 flex items-center justify-between gap-2 rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger"
              >
                <span className="min-w-0 flex-1 break-words">{sessionsError}</span>
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  onClick={() =>
                    void loadUserSessions(
                      selectedUser,
                      sessionPage,
                      appliedSessionQuery,
                      sessionStatusFilter
                    )
                  }
                >
                  重试
                </Button>
              </div>
            )}

            {sessionsLoading && sessions.length === 0 ? (
              <div className="py-6 text-center text-xs text-fg-muted">加载会话中...</div>
            ) : sessionsError && sessions.length === 0 ? null : sessions.length === 0 ? (
              <TableEmptyState
                testId="admin-user-sessions-empty-state"
                isFiltered={Boolean(appliedSessionQuery.trim() || sessionStatusFilter)}
                emptyMessage="暂无登录会话"
                onResetFilters={() => {
                  setSessionQuery("");
                  setAppliedSessionQuery("");
                  setSessionStatusFilter("");
                  setSessionPage(1);
                  if (selectedUser) {
                    void loadUserSessions(selectedUser, 1, "", "");
                  }
                }}
              />
            ) : (
              <div className="space-y-2">
                {sessions.map((s) => {
                  const canRevokeSession =
                    canWrite &&
                    !s.revokedAt &&
                    s.canRevoke !== false &&
                    !(selectedUser.platformRole === "platform_admin" && !isPlatformAdmin);
                  const deviceLabel = formatSessionDeviceLabel(s.deviceLabel);
                  const isBootstrap = isBootstrapSession(s);
                  const isExpired =
                    !s.revokedAt &&
                    Number.isFinite(Date.parse(s.expiresAt)) &&
                    Date.parse(s.expiresAt) <= Date.now();
                  return (
                    <div
                      key={s.id}
                      data-testid={`admin-user-session-row-${s.id}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-subtle bg-sidebar px-3 py-2.5 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2 font-medium">
                          <span className="truncate">{deviceLabel}</span>
                          {isBootstrap && (
                            <StatusBadge
                              tone={s.revokedAt || isExpired ? "neutral" : "warn"}
                              label="引导会话"
                            />
                          )}
                          <StatusBadge
                            tone={s.revokedAt ? "danger" : isExpired ? "neutral" : "success"}
                            label={s.revokedAt ? "已吊销" : isExpired ? "已过期" : "有效"}
                          />
                        </div>
                        <div className="font-code mt-0.5 text-[11px] text-fg-muted">
                          IP: {s.ipAddress || "—"} · 最近活跃: {formatDateTime(s.lastSeenAt)} · 过期:{" "}
                          {formatDateTime(s.expiresAt)}
                        </div>
                      </div>
                      {canRevokeSession && (
                        <InlineConfirmAction
                          confirming={confirmRevokeSessionId === s.id}
                          busy={sessionBusy.isBusy(s.id)}
                          triggerLabel="强踢吊销"
                          triggerAriaLabel={`强踢吊销会话 ${deviceLabel}`}
                          triggerIcon={<ShieldAlert className="h-3 w-3" />}
                          confirmLabel="确认吊销"
                          confirmAriaLabel={`确认吊销会话 ${deviceLabel}`}
                          confirmIcon={<ShieldAlert className="h-3 w-3" />}
                          testId={`session-revoke-confirm-${s.id}`}
                          onRequestConfirm={() => setConfirmRevokeSessionId(s.id)}
                          onConfirm={() => void handleRevokeSession(s.id)}
                          onCancel={() => setConfirmRevokeSessionId(null)}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            <TablePagination
              testId="user-sessions-pagination"
              page={sessionPage}
              pageSize={SESSION_PAGE_SIZE}
              total={sessionsTotal}
              itemCount={sessions.length}
              loading={sessionsLoading}
              onPageChange={(nextPage) => {
                setSessionPage(nextPage);
                void loadUserSessions(selectedUser, nextPage, appliedSessionQuery, sessionStatusFilter);
              }}
            />
          </div>
        )}
      </AdminModal>

      {editNameUser && (
        <AdminModal
          open
          title="编辑成员名称"
          subtitle={editNameUser.email}
          data-testid="admin-edit-user-name-modal"
          maxWidthClass="max-w-md"
          onClose={() => !editNameSaving && setEditNameUser(null)}
        >
          <form onSubmit={(e) => void handleSaveEditName(e)} className="space-y-3 text-xs">
            {editNameError && (
              <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-danger">
                {editNameError}
              </div>
            )}
            <div className="space-y-1">
              <label htmlFor="edit-user-display-name" className="block text-[11px] font-medium text-fg-secondary">
                显示名
              </label>
              <Input
                id="edit-user-display-name"
                aria-label="成员新显示名"
                surface="composer"
                controlSize="md"
                fullWidth
                value={editNameValue}
                onChange={(e) => setEditNameValue(e.target.value)}
                required
              />
            </div>
            <div className="flex justify-end gap-2 border-t border-subtle pt-3">
              <Button
                type="button"
                variant="secondary"
                size="md"
                disabled={editNameSaving}
                onClick={() => setEditNameUser(null)}
              >
                取消
              </Button>
              <Button type="submit" variant="primary" size="md" loading={editNameSaving}>
                保存名称
              </Button>
            </div>
          </form>
        </AdminModal>
      )}

      {resetPwdUser && (
        <AdminModal
          open
          title="重置成员密码"
          subtitle={`${resetPwdUser.displayName} (${resetPwdUser.email})`}
          data-testid="admin-reset-user-password-modal"
          maxWidthClass="max-w-md"
          onClose={() => !resetPwdSaving && setResetPwdUser(null)}
        >
          <form onSubmit={(e) => void handleSaveResetPassword(e)} className="space-y-3 text-xs">
            {resetPwdError && (
              <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-danger">
                {resetPwdError}
              </div>
            )}
            <div className="space-y-1">
              <label htmlFor="reset-user-password" className="block text-[11px] font-medium text-fg-secondary">
                新登录密码
              </label>
              <div className="relative">
                <Input
                  id="reset-user-password"
                  type={showResetPwd ? "text" : "password"}
                  autoComplete="new-password"
                  aria-label="成员新密码"
                  placeholder="至少 8 位"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  value={resetPwdValue}
                  onChange={(e) => setResetPwdValue(e.target.value)}
                  className="pr-9"
                  required
                  minLength={8}
                />
                <button
                  type="button"
                  aria-label={showResetPwd ? "隐藏新密码" : "显示新密码"}
                  onClick={() => setShowResetPwd((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-fg-muted hover:bg-hover hover:text-fg"
                >
                  {showResetPwd ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t border-subtle pt-3">
              <Button
                type="button"
                variant="secondary"
                size="md"
                disabled={resetPwdSaving}
                onClick={() => setResetPwdUser(null)}
              >
                取消
              </Button>
              <Button type="submit" variant="primary" size="md" loading={resetPwdSaving}>
                确认重置
              </Button>
            </div>
          </form>
        </AdminModal>
      )}
    </div>
  );
};
