import React, { useEffect, useRef, useState } from "react";
import {
  Bot,
  Compass,
  Feather,
  Orbit,
  Power,
  PowerOff,
  RefreshCw,
  Sparkles,
  Terminal,
  Trash2,
  X
} from "lucide-react";
import type {
  AdminBotProfile,
  AdminBotStatus,
  AdminBotSummary,
  BotAvatar,
  OrgMemberSummary
} from "@tracking-harness/protocol";
import { Button, Input, Select } from "@tracking-harness/ui/primitives";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import {
  formatAdminBotHealthIssueLabel,
  formatAdminBotStatusLabel,
  formatBotShareScopeLabel
} from "../utils/labels.js";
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

const BOT_PAGE_SIZE = 20;

const PRESET_ICON_MAP = {
  spark: Sparkles,
  bot: Bot,
  compass: Compass,
  feather: Feather,
  terminal: Terminal,
  planet: Orbit
} as const;

const AVATAR_TONE_CLASS_MAP: Record<string, string> = {
  terracotta: "bot-avatar-tone-terracotta",
  ocean: "bot-avatar-tone-ocean",
  sage: "bot-avatar-tone-sage",
  amber: "bot-avatar-tone-amber",
  plum: "bot-avatar-tone-plum",
  slate: "bot-avatar-tone-slate"
};

const BotBadgeIcon: React.FC<{ avatar?: BotAvatar | null }> = ({ avatar }) => {
  const presetId = avatar?.kind === "preset" ? avatar.presetId : "bot";
  const colorId = avatar?.kind === "preset" ? avatar.color : "slate";
  const Icon = PRESET_ICON_MAP[presetId] ?? Bot;
  const toneClass = AVATAR_TONE_CLASS_MAP[colorId] ?? "bg-accent-soft text-accent";
  return (
    <span
      aria-hidden="true"
      className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${toneClass}`}
    >
      <Icon className="h-3.5 w-3.5" />
    </span>
  );
};

interface PendingConfirmState {
  botId: string;
  action: "disable" | "delete";
  source: "row" | "profile";
}

interface InlineBotConfirmBarProps {
  bot: Pick<AdminBotSummary, "id" | "name" | "ownerDisplayName">;
  action: "disable" | "delete";
  busy: boolean;
  testId: string;
  onConfirm: () => void;
  onCancel: () => void;
}

const InlineBotConfirmBar: React.FC<InlineBotConfirmBarProps> = ({
  bot,
  action,
  busy,
  testId,
  onConfirm,
  onCancel
}) => {
  const isDelete = action === "delete";
  const message = isDelete
    ? `删除 Bot「${bot.name}」（所属人：${bot.ownerDisplayName}）：将永久删除该 Bot 定义，不可恢复；与它的一对一对话会一并删除，并从所在群聊移出。`
    : `停用「${bot.name}」（所属人：${bot.ownerDisplayName}）后，成员不能再与它聊天，群聊也不再处理它的新消息，创建者不能自行解除停用。`;

  return (
    <div
      data-testid={testId}
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-subtle bg-sidebar px-3 py-2 text-xs"
    >
      <span className="text-fg-secondary">{message}</span>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          variant="dangerSolid"
          size="xs"
          disabled={busy}
          aria-label={isDelete ? `确认删除 Bot ${bot.name}` : `确认停用 Bot ${bot.name}`}
          onClick={onConfirm}
          className="whitespace-nowrap"
        >
          {isDelete ? "删除 Bot" : "确认停用"}
        </Button>
        <Button
          variant="secondary"
          size="xs"
          disabled={busy}
          onClick={onCancel}
          className="whitespace-nowrap font-normal"
        >
          取消
        </Button>
      </div>
    </div>
  );
};

/**
 * 中控「Bot」治理视图：查看组织内全部 Bot 名单与基础资料，并支持管理员停用、启用与删除。
 * @author ding.shichen
 */
export const BotsView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
  initialOwner?: { userId: string; displayName: string; email: string } | null;
}> = ({ client, canWrite, initialOwner = null }) => {
  const [bots, setBots] = useState<AdminBotSummary[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState("");
  const [ownerFilter, setOwnerFilter] = useState(() => initialOwner?.userId ?? "");
  const [statusFilter, setStatusFilter] = useState<"" | AdminBotStatus>("");
  const [owners, setOwners] = useState<OrgMemberSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedProfile, setSelectedProfile] = useState<AdminBotProfile | null>(null);
  const [profileLoading, setProfileLoading] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmState | null>(null);

  const reqSeqRef = useRef(0);
  const profileSeqRef = useRef(0);
  const botBusy = useBusyGuard();
  const toast = useAdminToast();

  const loadOwners = async () => {
    try {
      const res = await client.listUsers({ limit: 100, offset: 0 });
      const normalized = normalizePaginatedResult(res);
      setOwners(normalized.items);
    } catch {
      // 忽略所属人下拉列表非致命加载失败
    }
  };

  const loadBots = async (
    nextPage = page,
    nextQuery = query,
    nextOwner = ownerFilter,
    nextStatus = statusFilter
  ) => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await client.listBots({
        query: nextQuery.trim() || undefined,
        ownerUserId: nextOwner || undefined,
        status: nextStatus || undefined,
        limit: BOT_PAGE_SIZE,
        offset: (nextPage - 1) * BOT_PAGE_SIZE
      });
      if (seq !== reqSeqRef.current) return;
      const normalized = normalizePaginatedResult(res);
      if (
        normalized.items.length === 0 &&
        nextPage > 1 &&
        normalized.total !== null &&
        normalized.total > 0
      ) {
        const fallbackPage = Math.max(1, Math.ceil(normalized.total / BOT_PAGE_SIZE));
        setPage(fallbackPage);
        void loadBots(fallbackPage, nextQuery, nextOwner, nextStatus);
        return;
      }
      setBots(normalized.items);
      setTotal(normalized.total);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    void loadOwners();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const nextOwnerId = initialOwner?.userId ?? "";
    setOwnerFilter(nextOwnerId);
    setPage(1);
    setPendingConfirm(null);
    void loadBots(1, query, nextOwnerId, statusFilter);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialOwner?.userId]);

  useEffect(() => {
    if (!pendingConfirm) return;
    if (botBusy.isBusy(pendingConfirm.botId)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setPendingConfirm(null);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [pendingConfirm, botBusy]);

  const openProfile = async (botId: string) => {
    const seq = ++profileSeqRef.current;
    setProfileLoading(true);
    setPendingConfirm(null);
    try {
      const profile = await client.getBotProfile(botId);
      if (seq !== profileSeqRef.current) return;
      setSelectedProfile(profile);
    } catch (err) {
      if (seq !== profileSeqRef.current) return;
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === profileSeqRef.current) {
        setProfileLoading(false);
      }
    }
  };

  const handleDisable = async (bot: Pick<AdminBotSummary, "id" | "name">) => {
    if (!canWrite) return;
    await botBusy.run(bot.id, async () => {
      try {
        const updated = await client.disableBot(bot.id);
        setPendingConfirm((prev) => (prev?.botId === bot.id ? null : prev));
        if (selectedProfile?.id === bot.id) {
          setSelectedProfile(updated);
        }
        await loadBots(page, query, ownerFilter, statusFilter);
        toast.success(`已停用 Bot「${bot.name}」`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleEnable = async (bot: Pick<AdminBotSummary, "id" | "name">) => {
    if (!canWrite) return;
    await botBusy.run(bot.id, async () => {
      try {
        const updated = await client.enableBot(bot.id);
        setPendingConfirm((prev) => (prev?.botId === bot.id ? null : prev));
        if (selectedProfile?.id === bot.id) {
          setSelectedProfile(updated);
        }
        await loadBots(page, query, ownerFilter, statusFilter);
        toast.success(`已重新启用 Bot「${bot.name}」`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleDelete = async (bot: Pick<AdminBotSummary, "id" | "name">) => {
    if (!canWrite) return;
    await botBusy.run(bot.id, async () => {
      try {
        await client.deleteBot(bot.id);
        setPendingConfirm((prev) => (prev?.botId === bot.id ? null : prev));
        if (selectedProfile?.id === bot.id) {
          setSelectedProfile(null);
        }
        await loadBots(page, query, ownerFilter, statusFilter);
        toast.success(`已删除 Bot「${bot.name}」`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const ownerOptions: Array<{ value: string; label: string }> = [{ value: "", label: "全部所属人" }];
  const seenOwnerIds = new Set<string>();
  for (const m of owners) {
    if (seenOwnerIds.has(m.userId)) continue;
    seenOwnerIds.add(m.userId);
    ownerOptions.push({
      value: m.userId,
      label: m.displayName ? `${m.displayName} (${m.email})` : m.email
    });
  }
  if (initialOwner && !seenOwnerIds.has(initialOwner.userId)) {
    seenOwnerIds.add(initialOwner.userId);
    ownerOptions.push({
      value: initialOwner.userId,
      label: initialOwner.displayName
        ? `${initialOwner.displayName} (${initialOwner.email})`
        : initialOwner.email
    });
  }
  for (const b of bots) {
    if (seenOwnerIds.has(b.ownerUserId)) continue;
    seenOwnerIds.add(b.ownerUserId);
    ownerOptions.push({
      value: b.ownerUserId,
      label: b.ownerDisplayName ? `${b.ownerDisplayName} (${b.ownerEmail})` : b.ownerEmail
    });
  }

  const hasFilters = Boolean(query.trim() || ownerFilter || statusFilter);

  return (
    <div className="space-y-4" data-testid="admin-bots-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-editorial text-xl font-semibold">Bot</h1>
        <Button
          variant="secondary"
          size="md"
          onClick={() => void loadBots(page, query, ownerFilter, statusFilter)}
          className="px-3 py-1.5 font-normal"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>刷新</span>
        </Button>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      <PanelCard title={formatPaginatedTitle("Bot 名单", total)}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setPage(1);
            void loadBots(1, query, ownerFilter, statusFilter);
          }}
          className="mb-3 flex flex-wrap items-center gap-2"
        >
          <div className="relative w-64 max-w-full sm:w-72">
            <Input
              type="text"
              aria-label="按名称搜索 Bot"
              placeholder="搜索 Bot 名称"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              surface="composer"
              controlSize="md"
              fullWidth
              className={`pl-3 ${query ? "pr-7" : "pr-3"}`}
            />
            {query && (
              <button
                type="button"
                aria-label="清空 Bot 名称搜索"
                onClick={() => {
                  setQuery("");
                  setPage(1);
                  void loadBots(1, "", ownerFilter, statusFilter);
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <Select
            aria-label="按所属人筛选 Bot"
            surface="composer"
            controlSize="md"
            alignWidth="content"
            value={ownerFilter}
            onValueChange={(val) => {
              setOwnerFilter(val);
              setPage(1);
              void loadBots(1, query, val, statusFilter);
            }}
            options={ownerOptions}
          />
          <Select
            aria-label="按状态筛选 Bot"
            surface="composer"
            controlSize="md"
            alignWidth="content"
            value={statusFilter}
            onValueChange={(val) => {
              const next = val as "" | AdminBotStatus;
              setStatusFilter(next);
              setPage(1);
              void loadBots(1, query, ownerFilter, next);
            }}
            options={[
              { value: "", label: "全部状态" },
              { value: "active", label: "正常" },
              { value: "disabled", label: "已停用" }
            ]}
          />
          <Button type="submit" variant="secondary" size="md" className="px-3 py-1.5 font-normal">
            查询
          </Button>
        </form>

        {bots.length === 0 ? (
          hasFilters ? (
            <TableEmptyState testId="bots-empty-state" />
          ) : (
            <div data-testid="bots-empty-state" className="py-6 text-center text-xs text-fg-muted">
              暂无 Bot
            </div>
          )
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="text-fg-muted border-b border-subtle">
                  <th className="py-2 pr-3 font-medium">Bot</th>
                  <th className="py-2 pr-3 font-medium">所属人</th>
                  <th className="py-2 pr-3 font-medium">所属人 Bot 数</th>
                  <th className="py-2 pr-3 font-medium">创建时间</th>
                  <th className="py-2 font-medium">操作</th>
                </tr>
              </thead>
              <tbody>
                {bots.map((b) => {
                  const rowBusy = botBusy.isBusy(b.id);
                  const rowConfirm =
                    pendingConfirm?.botId === b.id && pendingConfirm.source === "row"
                      ? pendingConfirm
                      : null;
                  return (
                    <React.Fragment key={b.id}>
                      <tr data-testid={`admin-bot-row-${b.id}`} className="border-b border-subtle">
                        <td className="py-2.5 pr-3">
                          <div className="flex items-center gap-2">
                            <BotBadgeIcon avatar={b.avatar} />
                            <button
                              type="button"
                              onClick={() => void openProfile(b.id)}
                              className="font-medium text-fg hover:text-accent hover:underline text-left"
                            >
                              {b.name}
                            </button>
                            {b.status === "disabled" && (
                              <StatusBadge
                                tone="neutral"
                                label={formatAdminBotStatusLabel("disabled")}
                              />
                            )}
                            {b.status === "active" && b.healthIssue && (
                              <StatusBadge
                                tone="danger"
                                label={formatAdminBotHealthIssueLabel(b.healthIssue)}
                              />
                            )}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <div className="font-medium">{b.ownerDisplayName}</div>
                          <div className="font-code text-[11px] text-fg-muted">{b.ownerEmail}</div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <button
                            type="button"
                            aria-label={`筛选 ${b.ownerDisplayName} 的 Bot（${b.ownerBotCount}）`}
                            onClick={() => {
                              setOwnerFilter(b.ownerUserId);
                              setPage(1);
                              void loadBots(1, query, b.ownerUserId, statusFilter);
                            }}
                            className="font-code rounded-md px-1.5 py-0.5 text-xs text-fg hover:bg-hover hover:text-accent"
                          >
                            {b.ownerBotCount}
                          </button>
                        </td>
                        <td className="py-2.5 pr-3 text-[11px] text-fg-secondary">
                          {formatDateTime(b.createdAt)}
                        </td>
                        <td className="py-2.5">
                          <div className="flex items-center gap-1.5">
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => void openProfile(b.id)}
                              className="bg-sidebar px-2.5 font-normal text-fg"
                            >
                              查看资料
                            </Button>
                            {canWrite && (
                              <>
                                {b.status === "active" ? (
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    disabled={rowBusy}
                                    aria-label={`停用 Bot ${b.name}`}
                                    onClick={() =>
                                      setPendingConfirm({
                                        botId: b.id,
                                        action: "disable",
                                        source: "row"
                                      })
                                    }
                                    className="gap-1 whitespace-nowrap bg-sidebar px-2.5 font-normal text-danger hover:bg-hover"
                                  >
                                    <PowerOff className="h-3 w-3" />
                                    <span>停用</span>
                                  </Button>
                                ) : (
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    disabled={rowBusy}
                                    aria-label={`启用 Bot ${b.name}`}
                                    onClick={() => void handleEnable(b)}
                                    className="gap-1 whitespace-nowrap bg-sidebar px-2.5 font-normal text-status-success-fg hover:text-status-success-fg"
                                  >
                                    <Power className="h-3 w-3" />
                                    <span>启用</span>
                                  </Button>
                                )}
                                <Button
                                  variant="danger"
                                  size="xs"
                                  disabled={rowBusy}
                                  aria-label={`删除 Bot ${b.name}`}
                                  onClick={() =>
                                    setPendingConfirm({
                                      botId: b.id,
                                      action: "delete",
                                      source: "row"
                                    })
                                  }
                                  className="gap-1 whitespace-nowrap font-normal"
                                >
                                  <Trash2 className="h-3 w-3" />
                                  <span>删除</span>
                                </Button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                      {canWrite && rowConfirm && (
                        <tr className="border-b border-subtle">
                          <td colSpan={5} className="py-2">
                            <InlineBotConfirmBar
                              bot={b}
                              action={rowConfirm.action}
                              busy={rowBusy}
                              testId={`bot-${rowConfirm.action}-confirm-${b.id}`}
                              onConfirm={() => {
                                if (rowConfirm.action === "delete") {
                                  void handleDelete(b);
                                } else {
                                  void handleDisable(b);
                                }
                              }}
                              onCancel={() => setPendingConfirm(null)}
                            />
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
          testId="bots-pagination"
          page={page}
          pageSize={BOT_PAGE_SIZE}
          total={total}
          itemCount={bots.length}
          loading={loading}
          onPageChange={(nextPage) => {
            setPage(nextPage);
            void loadBots(nextPage, query, ownerFilter, statusFilter);
          }}
        />
      </PanelCard>

      {(profileLoading || selectedProfile) && (
        <PanelCard
          data-testid="admin-bot-profile-panel"
          title={selectedProfile ? `Bot 资料 · ${selectedProfile.name}` : "Bot 资料"}
          actions={
            <div className="flex items-center gap-1.5">
              {canWrite && selectedProfile && (
                <>
                  {selectedProfile.status === "active" ? (
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={botBusy.isBusy(selectedProfile.id)}
                      aria-label={`在资料页停用 Bot ${selectedProfile.name}`}
                      onClick={() =>
                        setPendingConfirm({
                          botId: selectedProfile.id,
                          action: "disable",
                          source: "profile"
                        })
                      }
                      className="gap-1 whitespace-nowrap bg-sidebar px-2.5 font-normal text-danger hover:bg-hover"
                    >
                      <PowerOff className="h-3 w-3" />
                      <span>停用</span>
                    </Button>
                  ) : (
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={botBusy.isBusy(selectedProfile.id)}
                      aria-label={`在资料页启用 Bot ${selectedProfile.name}`}
                      onClick={() => void handleEnable(selectedProfile)}
                      className="gap-1 whitespace-nowrap bg-sidebar px-2.5 font-normal text-status-success-fg hover:text-status-success-fg"
                    >
                      <Power className="h-3 w-3" />
                      <span>启用</span>
                    </Button>
                  )}
                  <Button
                    variant="danger"
                    size="xs"
                    disabled={botBusy.isBusy(selectedProfile.id)}
                    aria-label={`在资料页删除 Bot ${selectedProfile.name}`}
                    onClick={() =>
                      setPendingConfirm({
                        botId: selectedProfile.id,
                        action: "delete",
                        source: "profile"
                      })
                    }
                    className="gap-1 whitespace-nowrap font-normal"
                  >
                    <Trash2 className="h-3 w-3" />
                    <span>删除</span>
                  </Button>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  setSelectedProfile(null);
                  setPendingConfirm(null);
                }}
                className="rounded-lg px-2.5 py-1 text-xs hover:bg-hover"
              >
                关闭
              </button>
            </div>
          }
        >
          {profileLoading && !selectedProfile ? (
            <div className="py-4 text-xs text-fg-muted">加载资料中...</div>
          ) : (
            selectedProfile && (
              <div className="space-y-3 text-xs">
                {canWrite &&
                  pendingConfirm?.botId === selectedProfile.id &&
                  pendingConfirm.source === "profile" && (
                    <InlineBotConfirmBar
                      bot={selectedProfile}
                      action={pendingConfirm.action}
                      busy={botBusy.isBusy(selectedProfile.id)}
                      testId={`bot-profile-${pendingConfirm.action}-confirm-${selectedProfile.id}`}
                      onConfirm={() => {
                        if (pendingConfirm.action === "delete") {
                          void handleDelete(selectedProfile);
                        } else {
                          void handleDisable(selectedProfile);
                        }
                      }}
                      onCancel={() => setPendingConfirm(null)}
                    />
                  )}

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  <div>
                    <div className="text-[11px] text-fg-muted">名称</div>
                    <div className="mt-1 flex items-center gap-2 font-medium text-fg">
                      <BotBadgeIcon avatar={selectedProfile.avatar} />
                      <span>{selectedProfile.name}</span>
                      {selectedProfile.status === "disabled" && (
                        <StatusBadge
                          tone="neutral"
                          label={formatAdminBotStatusLabel("disabled")}
                        />
                      )}
                      {selectedProfile.status === "active" && selectedProfile.healthIssue && (
                        <StatusBadge
                          tone="danger"
                          label={formatAdminBotHealthIssueLabel(selectedProfile.healthIssue)}
                        />
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-fg-muted">所属人</div>
                    <div className="mt-1 font-medium text-fg">
                      {selectedProfile.ownerDisplayName}
                    </div>
                    <div className="font-code text-[11px] text-fg-muted">
                      {selectedProfile.ownerEmail} · 共 {selectedProfile.ownerBotCount} 只 Bot
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-fg-muted">可见范围</div>
                    <div className="mt-1 font-medium text-fg">
                      {formatBotShareScopeLabel(selectedProfile.shareScope)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-fg-muted">创建时间</div>
                    <div className="mt-1 text-fg-secondary">
                      {formatDateTime(selectedProfile.createdAt)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-fg-muted">更新时间</div>
                    <div className="mt-1 text-fg-secondary">
                      {formatDateTime(selectedProfile.updatedAt)}
                    </div>
                  </div>
                  {selectedProfile.status === "disabled" && selectedProfile.disabledAt && (
                    <div>
                      <div className="text-[11px] text-fg-muted">停用时间</div>
                      <div className="mt-1 text-fg-secondary">
                        {formatDateTime(selectedProfile.disabledAt)}
                      </div>
                    </div>
                  )}
                </div>

                <div>
                  <div className="text-[11px] text-fg-muted">职责</div>
                  <div className="mt-1 whitespace-pre-wrap rounded-xl border border-subtle bg-sidebar px-3 py-2.5 text-xs leading-relaxed text-fg">
                    {selectedProfile.instructions?.trim() || "未填写"}
                  </div>
                </div>
              </div>
            )
          )}
        </PanelCard>
      )}
    </div>
  );
};
