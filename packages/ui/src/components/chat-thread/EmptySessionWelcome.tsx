import React, { useMemo, useState } from "react";
import {
  useShallow
} from "zustand/react/shallow";
import {
  EyeOff,
  SlidersHorizontal,
  Sparkles
} from "lucide-react";
import {
  getEnabledModels
} from "@tracking-harness/protocol";
import {
  formatPermissionModeLabel
} from "../../utils/labels.js";
import {
  isBotOrGroupSession,
  useHarnessStore
} from "../../store/useHarnessStore.js";
import {
  BotAvatarView,
  GroupAvatarView,
  ParticipantAvatarView
} from "../BotAvatar.js";

/**
 * 空会话首屏欢迎态：提供克制的标题引导、预设入口与无模型一步直达配置引导。
 * @author ding.shichen
 */
export const EmptySessionWelcome: React.FC = () => {
  const settings = useHarnessStore((s) => s.settings);
  const connected = useHarnessStore((s) => s.connected);
  const authStatus = useHarnessStore((s) => s.authStatus);
  const executionMode = useHarnessStore((s) => s.executionMode);
  const activeSessionId = useHarnessStore((s) => s.activeSessionId);
  const pendingSessionIsEphemeral = useHarnessStore((s) => s.pendingSessionIsEphemeral);
  const activeEphemeralSession = useHarnessStore((s) => s.activeEphemeralSession);
  const createNewSession = useHarnessStore((s) => s.createNewSession);
  const pendingSessionGroupId = useHarnessStore((s) => s.pendingSessionGroupId);
  const sessionGroups = useHarnessStore((s) => s.sessionGroups);
  const bots = useHarnessStore((s) => s.bots);
  const orgMembers = useHarnessStore((s) => s.orgMembers);
  const currentUser = useHarnessStore((s) => s.currentUser);
  const activeSessionBotProfile = useHarnessStore((s) => s.activeSessionBotProfile);
  const openSettings = useHarnessStore((s) => s.openSettings);
  const presets = useHarnessStore((s) => s.presets);
  const activePresetId = useHarnessStore((s) => s.activePresetId);
  const applyPreset = useHarnessStore((s) => s.applyPreset);
  const [busyPresetId, setBusyPresetId] = useState<string | null>(null);

  const activeSession = useHarnessStore(
    useShallow((s) => s.sessions.find((item) => item.id === s.activeSessionId))
  );
  const isCloudImSession = executionMode === "cloud" && isBotOrGroupSession(activeSession);
  const isEphemeralMode = Boolean(pendingSessionIsEphemeral || activeEphemeralSession);

  const botsById = useMemo(() => {
    const map = new Map<string, (typeof bots)[number]>();
    for (const bot of bots) {
      map.set(bot.id, bot);
    }
    return map;
  }, [bots]);
  const usersById = useMemo(() => {
    const map = new Map<string, (typeof orgMembers)[number]>();
    for (const member of orgMembers) {
      map.set(member.userId, member);
    }
    return map;
  }, [orgMembers]);

  const pendingGroup = useMemo(
    () =>
      activeSessionId === null && !isEphemeralMode && pendingSessionGroupId
        ? sessionGroups.find((g) => g.id === pendingSessionGroupId) ?? null
        : null,
    [activeSessionId, isEphemeralMode, pendingSessionGroupId, sessionGroups]
  );

  const enabledModels = useMemo(() => getEnabledModels(settings), [settings]);
  const showModelSetup = (settings !== null || connected) && enabledModels.length === 0;

  const handleUsePreset = async (presetId: string) => {
    if (busyPresetId !== null) return;
    setBusyPresetId(presetId);
    try {
      await applyPreset(presetId);
    } catch {
      // 错误提示已由 applyPreset 统一弹出 Toast
    } finally {
      setBusyPresetId(null);
    }
  };

  if (isCloudImSession && activeSession) {
    if (activeSession.kind === "group") {
      return (
        <div
          data-testid="empty-im-session"
          className="mx-auto flex w-full max-w-[640px] flex-col items-center py-6 text-center"
        >
          <GroupAvatarView
            participants={activeSession.participants ?? []}
            botsById={botsById}
            usersById={usersById}
            size="lg"
            className="mb-2.5"
            testId="empty-im-group-avatar"
          />
          <h1 className="text-lg font-medium text-fg">{activeSession.title || "群聊"}</h1>
        </div>
      );
    }

    if (activeSession.kind === "user_dm") {
      const peer = activeSession.participants?.find(
        (p) => p.type === "user" && p.id !== currentUser?.id
      );
      const peerMember = peer ? orgMembers.find((m) => m.userId === peer.id) : undefined;
      const peerName = peerMember?.displayName || peer?.name || activeSession.title;
      return (
        <div
          data-testid="empty-im-session"
          className="mx-auto flex w-full max-w-[640px] flex-col items-center py-6 text-center"
        >
          <ParticipantAvatarView
            type="user"
            seed={peer?.id || activeSession.id}
            avatar={peerMember?.avatar ?? peer?.avatar}
            name={peerName}
            size="lg"
            className="mb-2.5"
            testId="empty-im-user-avatar"
          />
          <h1 className="text-lg font-medium text-fg">{peerName}</h1>
        </div>
      );
    }

    const matchedBot = activeSession.botId ? botsById.get(activeSession.botId) : undefined;
    const matchedProfile =
      activeSessionBotProfile && activeSessionBotProfile.sessionId === activeSession.id
        ? activeSessionBotProfile
        : undefined;
    const botName = matchedBot?.name || matchedProfile?.name || activeSession.title || "Bot";
    const botAvatar = matchedBot?.avatar ?? matchedProfile?.avatar;

    return (
      <div
        data-testid="empty-im-session"
        className="mx-auto flex w-full max-w-[640px] flex-col items-center py-6 text-center"
      >
        <BotAvatarView
          avatar={botAvatar}
          name={botName}
          size="lg"
          className="mb-2.5"
          testId="empty-im-bot-avatar"
        />
        <h1 className="text-lg font-medium text-fg">{botName}</h1>
      </div>
    );
  }

  return (
    <div
      data-testid="empty-session-welcome"
      data-draft-new-session={activeSessionId === null ? "true" : "false"}
      className="mx-auto flex w-full max-w-[640px] flex-col items-center py-4 text-center"
    >
      <div
        data-testid="empty-session-welcome-icon"
        className="mb-3 flex h-10 w-10 items-center justify-center rounded-2xl bg-accent-soft"
      >
        <Sparkles className="h-5 w-5 text-accent" />
      </div>

      <h1
        className="font-editorial text-[26px] font-normal leading-tight text-fg"
      >
        今天想一起完成什么？
      </h1>

      {isEphemeralMode && (
        <div
          data-testid="ephemeral-session-welcome-banner"
          className="mt-4 flex w-full flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left bg-accent-soft border border-accent"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <EyeOff className="h-4 w-4 shrink-0 text-accent" />
            <span className="text-[12.5px] font-semibold text-fg">临时会话</span>
          </div>
          <button
            type="button"
            data-testid="switch-to-normal-session-btn"
            onClick={() => void createNewSession({ isEphemeral: false })}
            className="shrink-0 rounded-xl px-3 py-1.5 text-xs font-medium transition hover:bg-hover bg-elevated border border-subtle text-fg"
          >
            切回普通对话
          </button>
        </div>
      )}

      {pendingGroup && (
        <div
          data-testid="draft-session-group-hint"
          className="mt-3 inline-flex flex-wrap items-center justify-center gap-1.5 rounded-full px-3 py-1 text-[11.5px] bg-accent-soft border border-subtle text-accent"
        >
          <span>将在分组「{pendingGroup.name}」中创建</span>
          {(pendingGroup.systemInstructions?.trim() || (pendingGroup.references?.length ?? 0) > 0) && (
            <span className="opacity-85">
              ·{" "}
              {[
                pendingGroup.systemInstructions?.trim() ? "含专属指令" : "",
                pendingGroup.references?.length ? `${pendingGroup.references.length} 份参考资料` : ""
              ]
                .filter(Boolean)
                .join("、")}
            </span>
          )}
        </div>
      )}

      {showModelSetup && (
        <div
          role="region"
          aria-label="模型配置引导"
          data-welcome-model-setup
          className="mt-5 flex w-full flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left bg-sidebar border border-strong"
        >
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent"
            >
              <SlidersHorizontal className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-fg">
                暂未配置可用模型
              </div>
            </div>
          </div>
          <button
            type="button"
            aria-label="前往设置配置模型"
            onClick={() => openSettings("providers")}
            className="shrink-0 rounded-xl px-3 py-1.5 text-xs font-medium text-on-solid transition hover:opacity-90 bg-accent"
          >
            配置模型
          </button>
        </div>
      )}

      {presets.length > 0 && (
        <div
          role="region"
          aria-label="新会话环境预设"
          className="mt-4 flex w-full flex-wrap items-center justify-center gap-1.5"
        >
          <span className="text-[11px] font-medium text-fg-muted">
            预设：
          </span>
          {presets.map((preset) => {
            const isActive = activePresetId === preset.id;
            const isBusy = busyPresetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                aria-label={`使用预设 ${preset.name}`}
                aria-pressed={isActive}
                disabled={busyPresetId !== null}
                onClick={() => void handleUsePreset(preset.id)}
                className={`inline-flex max-w-[200px] items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] transition hover:bg-hover disabled:opacity-60 border ${isActive ? "bg-accent-soft" : "bg-sidebar"} ${isActive ? "border-accent" : "border-subtle"} ${isActive ? "text-accent" : "text-fg-secondary"}`}
                title={
                  executionMode === "cloud"
                    ? preset.connectorIds.length > 0
                      ? `${preset.name} · ${formatPermissionModeLabel(preset.permissionMode)} · ${preset.connectorIds.length} 连接`
                      : `${preset.name} · ${formatPermissionModeLabel(preset.permissionMode)}`
                    : `${preset.name} · ${formatPermissionModeLabel(preset.permissionMode)} · ${preset.connectorIds.length} 连接`
                }
              >
                <span className="truncate font-medium">{preset.name}</span>
                <span className="font-code shrink-0 text-[10px] opacity-75">
                  {isBusy ? "..." : formatPermissionModeLabel(preset.permissionMode)}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
