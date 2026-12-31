import {
  getEnabledModels,
  inferMimeTypeFromFilename,
  resolveDownloadFileName,
  resolveEffectiveFileMimeType,
  type BotSummary
} from "@tracking-harness/protocol";
import {
  buildArtifactExportFileName
} from "../../utils/artifact-export.js";
import {
  seedBotAvatarCache
} from "../../utils/bot-avatar-cache.js";
import {
  arrayBufferToBase64
} from "../../utils/file-encoding.js";
import {
  clearCloudSessionBuckets
} from "../../utils/session-memory-cache.js";
import type {
  HarnessStoreSlice
} from "../types.js";
import {
  resolveActiveSession
} from "../selectors.js";
import {
  storeRuntime
} from "../runtime-context.js";
import {
  EMPTY_ACTIVE_SESSION_STATE,
  syncCurrentBucketMetaToCache,
  removeSessionDraft
} from "../helpers/session-cache-and-drafts.js";
import {
  shouldApplyIncomingTicketCard,
  mergeTicketCardInList
} from "../helpers/message-segment-reducers.js";
import {
  buildSessionPoolUpdatePatch,
  isUnifiedDesktopMode,
  resolveClientForOrigin
} from "../helpers/unified-desktop.js";

type CloudBotsAndImSliceKeys =
  | "bots"
  | "botRouterStates"
  | "sessionTickets"
  | "pendingBotAttentions"
  | "dismissedAttentionIds"
  | "activeThreadRootId"
  | "activeThreadRootEvent"
  | "activeThreadEvents"
  | "activeThreadTickets"
  | "activeThreadLoading"
  | "activeThreadError"
  | "selectedTicketDetail"
  | "selectedTicketLoading"
  | "activeSessionBotProfile"
  | "sessionLibraryFiles"
  | "sessionLibrarySessionId"
  | "imRightPanelTab"
  | "refreshCloudBotsAndMembers"
  | "openCustomizeForBot"
  | "uploadBotAvatar"
  | "createCloudBot"
  | "getCloudBotDetail"
  | "updateCloudBot"
  | "deleteCloudBot"
  | "openOrCreateUserDm"
  | "forwardArtifact"
  | "createCloudGroupSession"
  | "updateCloudGroupParticipants"
  | "replyBotAttention"
  | "requestBrowserLeaseVncTicket"
  | "fetchBrowserTakeoverPreview"
  | "resolveBotBrowserTakeover"
  | "getCloudBotBrowserProfile"
  | "clearCloudBotBrowserProfile"
  | "dismissBotAttentionCard"
  | "reopenDismissedBotAttentions"
  | "openThread"
  | "closeThread"
  | "sendThreadReply"
  | "refreshSessionTickets"
  | "openTicketDetail"
  | "closeTicketDetail"
  | "stopBotTicket"
  | "retryBotTicket"
  | "unsubscribeBotThread";

let threadLoadSeq = 0;
let ticketDetailLoadSeq = 0;

export const createCloudBotsAndImSlice: HarnessStoreSlice<CloudBotsAndImSliceKeys> = (set, get) => ({
  bots: [],

  botRouterStates: [],

  sessionTickets: [],

  pendingBotAttentions: [],

  dismissedAttentionIds: {},

  activeThreadRootId: null,

  activeThreadRootEvent: null,

  activeThreadEvents: [],

  activeThreadTickets: [],

  activeThreadLoading: false,
  activeThreadError: null,

  selectedTicketDetail: null,

  selectedTicketLoading: false,

  activeSessionBotProfile: null,

  sessionLibraryFiles: [],

  sessionLibrarySessionId: null,

  imRightPanelTab: "details",

  refreshCloudBotsAndMembers: async () => {
    const state = get();
    const unified = isUnifiedDesktopMode(state);
    const { executionMode, controlCenterClient, authStatus } = state;
    if (executionMode !== "cloud" && !unified) return;
    const cloudClient = resolveClientForOrigin(state, "cloud");
    const seq = ++storeRuntime.cloudBotRefreshSeq;
    const startEpoch = storeRuntime.serverEpoch;
    const [botsRes, membersRes] = await Promise.all([
      cloudClient.call("bot.list", {}).catch(() => null),
      authStatus === "authenticated"
        ? controlCenterClient.listOrgMembers().catch(() => null)
        : Promise.resolve(null)
    ]);
    if (seq !== storeRuntime.cloudBotRefreshSeq || startEpoch !== storeRuntime.serverEpoch) return;
    set((s) => {
      if (s.executionMode !== "cloud" && !isUnifiedDesktopMode(s)) return {};
      const nextBots = Array.isArray(botsRes)
        ? botsRes.filter(
            (b) =>
              b.isOwner !== false &&
              !storeRuntime.deletingBotIds.has(b.id) &&
              !storeRuntime.deletedBotIds.has(b.id)
          )
        : null;
      const memberMap = Array.isArray(membersRes)
        ? new Map(membersRes.map((m) => [m.userId, m]))
        : null;
      const selfUpdated = s.currentUser && memberMap ? memberMap.get(s.currentUser.id) : undefined;
      const nextCurrentUser = selfUpdated
        ? (() => {
            const { avatar: _oldAvatar, ...restUser } = s.currentUser!;
            return {
              ...restUser,
              displayName: selfUpdated.displayName,
              ...(selfUpdated.avatar ? { avatar: selfUpdated.avatar } : {})
            };
          })()
        : s.currentUser;
      const updateParticipants = (list: typeof s.sessions) =>
        memberMap
          ? list.map((sess) => {
              if (!sess.participants) return sess;
              let changed = false;
              const nextParticipants = sess.participants.map((part) => {
                if (part.type !== "user") return part;
                const member = memberMap.get(part.id);
                if (!member) return part;
                changed = true;
                const { avatar: _oldAvatar, ...restPart } = part;
                return {
                  ...restPart,
                  name: member.displayName,
                  ...(member.avatar ? { avatar: member.avatar } : {})
                };
              });
              return changed ? { ...sess, participants: nextParticipants } : sess;
            })
          : list;
      const sessionPatch = memberMap
        ? buildSessionPoolUpdatePatch(s, "cloud", updateParticipants)
        : {};
      const nextMessages = memberMap
        ? s.messages.map((msg) => {
            if (msg.sender?.kind !== "user") return msg;
            const member = memberMap.get(msg.sender.id);
            if (!member) return msg;
            const { avatar: _oldAvatar, ...restSender } = msg.sender;
            return {
              ...msg,
              sender: {
                ...restSender,
                name: member.displayName,
                ...(member.avatar ? { avatar: member.avatar } : {})
              }
            };
          })
        : s.messages;
      return {
        ...(nextBots ? { bots: nextBots } : {}),
        ...(Array.isArray(membersRes) ? { orgMembers: membersRes } : {}),
        ...(selfUpdated ? { currentUser: nextCurrentUser } : {}),
        ...(memberMap ? { ...sessionPatch, messages: nextMessages } : {})
      };
    });
  },

  openCustomizeForBot: (botId) => {
    set({
      customizeModalOpen: true,
      customizeTargetBotId: botId,
      toastMessage: null
    });
  },

  uploadBotAvatar: async (file) => {
    const { controlCenterClient, activeOrg, currentUser } = get();
    const baseUrl = controlCenterClient.getBaseUrl();
    const buffer =
      typeof file.arrayBuffer === "function"
        ? await file.arrayBuffer()
        : await new Response(file).arrayBuffer();
    const contentBase64 = arrayBufferToBase64(buffer);
    const uploaded = await controlCenterClient.uploadBotAvatar({
      contentBase64,
      mimeType: file.type || undefined
    });
    const dataUrl = `data:${uploaded.mimeType};base64,${contentBase64}`;
    if (get().currentUser?.id === currentUser?.id && get().activeOrg?.id === activeOrg?.id && controlCenterClient.getBaseUrl() === baseUrl) {
      seedBotAvatarCache(baseUrl, uploaded.url, dataUrl);
    }
    return {
      kind: "upload",
      avatarId: uploaded.avatarId,
      url: uploaded.url
    };
  },

  createCloudBot: async (input) => {
    const state = get();
    if (state.executionMode !== "cloud" && !isUnifiedDesktopMode(state)) return null;
    const cloudClient = resolveClientForOrigin(state, "cloud");
    const created = await cloudClient.call("bot.create", {
      name: input.name.trim(),
      instructions: input.instructions,
      ...(input.avatar ? { avatar: input.avatar } : {}),
      ...(input.allowOwnerConnections !== undefined
        ? { allowOwnerConnections: input.allowOwnerConnections }
        : {})
    });
    storeRuntime.cloudBotRefreshSeq += 1;
    storeRuntime.deletedBotIds.delete(created.bot.id);
    set((s) => ({
      bots: [...s.bots.filter((b) => b.id !== created.bot.id), created.bot],
      ...buildSessionPoolUpdatePatch(s, "cloud", (list) => [
        created.session,
        ...list.filter((sess) => sess.id !== created.session.id)
      ])
    }));
    clearCloudSessionBuckets();
    syncCurrentBucketMetaToCache(get());
    await get().selectSession(created.session.id, true, undefined, { origin: "cloud" });
    return created.session;
  },

  getCloudBotDetail: async (botId) => {
    const cloudClient = resolveClientForOrigin(get(), "cloud");
    return cloudClient.call("bot.get", { botId });
  },

  updateCloudBot: async (patch) => {
    const cloudClient = resolveClientForOrigin(get(), "cloud");
    const updated = await cloudClient.call("bot.update", patch);
    storeRuntime.cloudBotRefreshSeq += 1;
    set((s) => {
      const updatedSummary: BotSummary = {
        id: updated.id,
        name: updated.name,
        ...(updated.avatar ? { avatar: updated.avatar } : {}),
        instructions: updated.instructions,
        dmSessionId: updated.dmSessionId,
        ...(updated.isOwner !== undefined ? { isOwner: updated.isOwner } : {}),
        ...(updated.allowOwnerConnections !== undefined
          ? { allowOwnerConnections: updated.allowOwnerConnections }
          : {}),
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt
      };
      const exists = s.bots.some((b) => b.id === updated.id);
      return {
        bots: exists
          ? s.bots.map((b) =>
              b.id === updated.id
                ? {
                    ...b,
                    name: updated.name,
                    instructions: updated.instructions,
                    ...(updated.avatar ? { avatar: updated.avatar } : {}),
                    dmSessionId: updated.dmSessionId,
                    ...(updated.isOwner !== undefined ? { isOwner: updated.isOwner } : {}),
                    ...(updated.allowOwnerConnections !== undefined
                      ? { allowOwnerConnections: updated.allowOwnerConnections }
                      : {}),
                    updatedAt: updated.updatedAt
                  }
                : b
            )
          : [...s.bots, updatedSummary],
        ...(s.activeSessionBotProfile?.id === updated.id
          ? {
              activeSessionBotProfile: {
                ...s.activeSessionBotProfile,
                name: updated.name,
                instructions: updated.instructions,
                ...(updated.avatar ? { avatar: updated.avatar } : {})
              }
            }
          : {}),
        ...buildSessionPoolUpdatePatch(s, "cloud", (list) =>
          list.map((sess) => {
            const nextParticipants = sess.participants?.map((part) =>
              part.type === "bot" && part.id === updated.id
                ? {
                    ...part,
                    name: updated.name,
                    ...(updated.avatar ? { avatar: updated.avatar } : {})
                  }
                : part
            );
            if (sess.kind === "bot_dm" && sess.botId === updated.id) {
              return {
                ...sess,
                title: updated.name,
                ...(nextParticipants ? { participants: nextParticipants } : {})
              };
            }
            return nextParticipants ? { ...sess, participants: nextParticipants } : sess;
          })
        ),
        messages: s.messages.map((msg) =>
          msg.sender?.kind === "bot" && msg.sender.id === updated.id
            ? {
                ...msg,
                sender: {
                  ...msg.sender,
                  name: updated.name,
                  ...(updated.avatar ? { avatar: updated.avatar } : {})
                }
              }
            : msg
        ),
        botRouterStates: s.botRouterStates.map((act) =>
          act.botId === updated.id ? { ...act, botName: updated.name } : act
        ),
        sessionTickets: s.sessionTickets.map((t) =>
          t.botId === updated.id ? { ...t, botName: updated.name } : t
        )
      };
    });
    clearCloudSessionBuckets();
    return updated;
  },

  deleteCloudBot: async (botId) => {
    const state = get();
    const cloudClient = resolveClientForOrigin(state, "cloud");
    const { bots, activeSessionId, sessions } = state;
    const targetBot = bots.find((b) => b.id === botId);
    const removedDmIds = new Set(
      sessions
        .filter((sess) => sess.kind === "bot_dm" && sess.botId === botId)
        .map((sess) => sess.id)
    );
    if (targetBot?.dmSessionId) {
      removedDmIds.add(targetBot.dmSessionId);
    }
    storeRuntime.deletingBotIds.add(botId);
    storeRuntime.cloudBotRefreshSeq += 1;
    try {
      await cloudClient.call("bot.delete", { botId });
    } catch (err) {
      storeRuntime.deletingBotIds.delete(botId);
      throw err;
    }
    storeRuntime.deletingBotIds.delete(botId);
    storeRuntime.deletedBotIds.add(botId);
    storeRuntime.cloudBotRefreshSeq += 1;
    if (activeSessionId && removedDmIds.has(activeSessionId)) {
      storeRuntime.clearActiveSubscription();
    }
    set((s) => ({
      bots: s.bots.filter((b) => b.id !== botId),
      ...buildSessionPoolUpdatePatch(s, "cloud", (list) =>
        list
          .filter((sess) => !(sess.kind === "bot_dm" && sess.botId === botId))
          .map((sess) =>
            sess.kind === "group" && sess.participants
              ? {
                  ...sess,
                  participants: sess.participants.filter(
                    (p) => !(p.type === "bot" && p.id === botId)
                  )
                }
              : sess
          )
      ),
      botRouterStates: s.botRouterStates.filter((r) => r.botId !== botId),
      sessionTickets: s.sessionTickets.filter((t) => t.botId !== botId),
      pendingBotAttentions: s.pendingBotAttentions.filter((a) => a.botId !== botId),
      activeThreadTickets: s.activeThreadTickets.filter((t) => t.botId !== botId),
      ...(s.selectedTicketDetail?.botId === botId ? { selectedTicketDetail: null } : {}),
      ...(s.activeSessionBotProfile &&
      (s.activeSessionBotProfile.id === botId ||
        removedDmIds.has(s.activeSessionBotProfile.sessionId))
        ? { activeSessionBotProfile: null }
        : {})
    }));
    clearCloudSessionBuckets();
    syncCurrentBucketMetaToCache(get());
    if (activeSessionId && removedDmIds.has(activeSessionId)) {
      const remaining = get().sessions.filter((sess) => !sess.isArchived);
      if (remaining[0]) {
        await get().selectSession(remaining[0].id, true);
      } else {
        await get().createNewSession();
      }
      syncCurrentBucketMetaToCache(get());
    }
  },

  openOrCreateUserDm: async (peerUserId) => {
    const state = get();
    const cleanPeerId = peerUserId.trim();
    if ((state.executionMode !== "cloud" && !isUnifiedDesktopMode(state)) || !cleanPeerId) {
      return null;
    }
    const cloudClient = resolveClientForOrigin(state, "cloud");
    const dmSession = await cloudClient.call("session.create", {
      kind: "user_dm",
      peerUserId: cleanPeerId
    });
    set((s) =>
      buildSessionPoolUpdatePatch(s, "cloud", (list) => [
        dmSession,
        ...list.filter((sess) => sess.id !== dmSession.id)
      ])
    );
    clearCloudSessionBuckets();
    syncCurrentBucketMetaToCache(get());
    await get().selectSession(dmSession.id, true, undefined, { origin: "cloud" });
    return dmSession;
  },

  forwardArtifact: async (source, target) => {
    const { client, activeSessionId, sessions, settings, executionMode, showToast } = get();
    try {
      let fileName = "";
      let contentBase64 = "";
      let mimeType: string | undefined;

      if (source.kind === "artifact") {
        fileName = buildArtifactExportFileName(source.artifact);
        const bytes = new TextEncoder().encode(source.artifact.content);
        const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        contentBase64 = arrayBufferToBase64(ab);
        mimeType = inferMimeTypeFromFilename(fileName);
      } else {
        const readSessionId = source.sessionId ?? activeSessionId ?? undefined;
        let bin: {
          name?: string;
          contentBase64: string;
          mimeType?: string;
        };
        if (typeof client.readWorkspaceFileBinary === "function") {
          bin = await client.readWorkspaceFileBinary({
            path: source.path,
            ...(readSessionId ? { sessionId: readSessionId } : {})
          });
        } else {
          const rawRes = await client.call("workspace.readFile", {
            path: source.path,
            ...(readSessionId ? { sessionId: readSessionId } : {}),
            encoding: "base64"
          });
          if (typeof rawRes?.contentBase64 !== "string") {
            throw new Error("无法读取该文件的原始内容。");
          }
          bin = {
            contentBase64: rawRes.contentBase64,
            mimeType: rawRes.mimeType
          };
        }
        fileName = resolveDownloadFileName({
          name: source.name,
          fallbackName: bin.name,
          path: source.path,
          mimeType: source.mimeType || bin.mimeType
        });
        contentBase64 = bin.contentBase64;
        mimeType = resolveEffectiveFileMimeType(fileName, source.mimeType, bin.mimeType);
      }

      let targetSessionId = "";
      let targetLabel = "";

      if (target.kind === "new_chat") {
        const enabled = getEnabledModels(settings);
        const preferredModelId =
          settings?.activeModelId && enabled.some((m) => m.id === settings.activeModelId)
            ? settings.activeModelId
            : enabled[0]?.id;
        const created = await client.call("session.create", {
          title: fileName.slice(0, 48) || "新对话",
          ...(preferredModelId ? { modelId: preferredModelId } : {})
        });
        targetSessionId = created.id;
        targetLabel = "新对话";
        set((s) => ({
          sessions: [created, ...s.sessions.filter((sess) => sess.id !== created.id)]
        }));
      } else if (target.kind === "bot") {
        const existingDm = sessions.find(
          (sess) => sess.kind === "bot_dm" && sess.botId === target.botId
        );
        if (existingDm) {
          targetSessionId = existingDm.id;
        } else {
          const dmSession = await client.call("session.create", {
            kind: "bot_dm",
            botId: target.botId
          });
          targetSessionId = dmSession.id;
          set((s) => ({
            sessions: [dmSession, ...s.sessions.filter((sess) => sess.id !== dmSession.id)]
          }));
        }
        targetLabel = target.label;
      } else if (target.kind === "user") {
        const dmSession = await client.call("session.create", {
          kind: "user_dm",
          peerUserId: target.userId
        });
        targetSessionId = dmSession.id;
        targetLabel = target.label;
        set((s) => ({
          sessions: [dmSession, ...s.sessions.filter((sess) => sess.id !== dmSession.id)]
        }));
        clearCloudSessionBuckets();
      } else {
        targetSessionId = target.sessionId;
        targetLabel = target.label;
      }

      if (!targetSessionId) {
        throw new Error("未找到目标会话，无法完成转发。");
      }

      const uploaded = await client.uploadFile({
        sessionId: targetSessionId,
        name: fileName,
        contentBase64,
        ...(mimeType ? { mimeType } : {})
      });

      await client.call("session.send", {
        sessionId: targetSessionId,
        content: "",
        attachments: [uploaded]
      });

      if (executionMode === "cloud") {
        syncCurrentBucketMetaToCache(get());
      }
      void get().refreshSessions().catch(() => {});

      if (target.kind === "new_chat") {
        await get().selectSession(targetSessionId, true);
        showToast("已转发至新对话");
      } else {
        showToast(`已转发至 ${targetLabel}`);
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "转发失败";
      showToast(msg || "转发失败");
      return false;
    }
  },

  createCloudGroupSession: async (input) => {
    const state = get();
    if (state.executionMode !== "cloud" && !isUnifiedDesktopMode(state)) return null;
    const cloudClient = resolveClientForOrigin(state, "cloud");
    const created = await cloudClient.call("session.create", {
      kind: "group",
      ...(input.title?.trim() ? { title: input.title.trim() } : {}),
      participantUserIds: input.participantUserIds,
      participantBotIds: input.participantBotIds
    });
    set((s) =>
      buildSessionPoolUpdatePatch(s, "cloud", (list) => [
        created,
        ...list.filter((sess) => sess.id !== created.id)
      ])
    );
    await get().selectSession(created.id, true, undefined, { origin: "cloud" });
    return created;
  },

  updateCloudGroupParticipants: async (input) => {
    const state = get();
    const { currentUser, activeSessionId } = state;
    if (state.executionMode !== "cloud" && !isUnifiedDesktopMode(state)) return null;
    const cloudClient = resolveClientForOrigin(state, "cloud");
    const updated = await cloudClient.call("session.updateParticipants", input);
    const selfLeft =
      input.removeParticipant?.type === "user" &&
      Boolean(currentUser?.id) &&
      input.removeParticipant.id === currentUser?.id;
    if (selfLeft) {
      if (activeSessionId === input.sessionId) {
        storeRuntime.clearActiveSubscription();
      }
      set((s) => ({
        ...buildSessionPoolUpdatePatch(s, "cloud", (list) =>
          list.filter((sess) => sess.id !== input.sessionId)
        ),
        sessionDrafts: removeSessionDraft(s.sessionDrafts, input.sessionId),
        ...(s.activeSessionId === input.sessionId
          ? {
              ...EMPTY_ACTIVE_SESSION_STATE,
              composerDraftEpoch: s.composerDraftEpoch + 1
            }
          : {})
      }));
      syncCurrentBucketMetaToCache(get());
      if (activeSessionId === input.sessionId) {
        const remaining = get().sessions.filter((sess) => !sess.isArchived);
        if (remaining[0]) {
          await get().selectSession(remaining[0].id, true);
        } else {
          await get().createNewSession();
        }
      }
      return updated;
    }
    set((s) =>
      buildSessionPoolUpdatePatch(s, "cloud", (list) =>
        list.map((sess) => (sess.id === updated.id ? updated : sess))
      )
    );
    syncCurrentBucketMetaToCache(get());
    return updated;
  },

  replyBotAttention: async (attention, replyText) => {
    const { activeSessionId, client } = get();
    const targetSessionId = attention.sessionId || activeSessionId;
    const trimmed = replyText.trim();
    if (!targetSessionId || !trimmed) return false;
    try {
      await client.call("session.send", {
        sessionId: targetSessionId,
        content: trimmed,
        attachments: [],
        ...(attention.threadRootId ? { replyToMessageId: attention.threadRootId } : {})
      });
      set((s) => {
        const nextDismissed = { ...s.dismissedAttentionIds };
        delete nextDismissed[attention.id];
        return {
          pendingBotAttentions: s.pendingBotAttentions.filter((a) => a.id !== attention.id),
          dismissedAttentionIds: nextDismissed
        };
      });
      return true;
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : "回复待确认问题失败");
      return false;
    }
  },

  requestBrowserLeaseVncTicket: async (leaseId) => {
    const cc = get().controlCenterClient;
    if (!cc || !leaseId.trim()) return null;
    try {
      return await cc.requestBrowserLeaseVncTicket(leaseId.trim());
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : "签发浏览器接管票据失败");
      return null;
    }
  },

  fetchBrowserTakeoverPreview: async (leaseId) => {
    const cc = get().controlCenterClient;
    if (!cc || !leaseId.trim()) return null;
    try {
      const res = await cc.getBrowserLeaseTakeoverPreview(leaseId.trim());
      return res.dataUrl || null;
    } catch {
      return null;
    }
  },

  getCloudBotBrowserProfile: async (botId) => {
    const cc = get().controlCenterClient;
    if (!cc || !botId.trim()) return null;
    try {
      return await cc.getBotBrowserProfile(botId.trim());
    } catch {
      return null;
    }
  },

  clearCloudBotBrowserProfile: async (botId) => {
    const cc = get().controlCenterClient;
    if (!cc || !botId.trim()) return false;
    try {
      await cc.clearBotBrowserProfile(botId.trim());
      get().showToast("已清除该 Bot 的浏览器登录态");
      return true;
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : "清除浏览器登录态失败");
      return false;
    }
  },

  resolveBotBrowserTakeover: async (attention, resolution, note) => {
    const cc = get().controlCenterClient;
    if (!cc) return false;
    try {
      const result = await cc.resolveBotBrowserTakeover(attention.botId, attention.ticketId, {
        ...(attention.takeover?.leaseId ? { leaseId: attention.takeover.leaseId } : {}),
        resolution,
        ...(note?.trim() ? { note: note.trim() } : {})
      });
      set((s) => {
        const nextDismissed = { ...s.dismissedAttentionIds };
        delete nextDismissed[attention.id];
        return {
          pendingBotAttentions: s.pendingBotAttentions.filter((a) => a.id !== attention.id),
          dismissedAttentionIds: nextDismissed
        };
      });
      get().showToast(
        resolution === "resumed"
          ? result.profileSaved
            ? "已完成接管并保存登录态，任务继续执行"
            : "已完成接管，任务继续执行"
          : "已放弃浏览器接管"
      );
      return true;
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : "提交浏览器接管结果失败");
      return false;
    }
  },

  dismissBotAttentionCard: (attentionId) => {
    set((s) => ({
      dismissedAttentionIds: {
        ...s.dismissedAttentionIds,
        [attentionId]: true
      }
    }));
  },

  reopenDismissedBotAttentions: () => {
    set({ dismissedAttentionIds: {} });
  },

  openThread: async (rootMessageId) => {
    const { activeSessionId, client } = get();
    if (!activeSessionId || !rootMessageId) return;
    const seq = ++threadLoadSeq;
    set({
      activeThreadRootId: rootMessageId,
      activeThreadRootEvent: null,
      activeThreadEvents: [],
      activeThreadTickets: [],
      activeThreadLoading: true,
      activeThreadError: null
    });
    try {
      const detail = await client.call("session.thread.get", {
        sessionId: activeSessionId,
        rootMessageId
      });
      if (
        seq !== threadLoadSeq ||
        get().activeSessionId !== activeSessionId ||
        get().activeThreadRootId !== rootMessageId
      ) {
        return;
      }
      set({
        activeThreadRootEvent: detail.rootEvent,
        activeThreadEvents: detail.events,
        activeThreadTickets: detail.tickets,
        activeThreadLoading: false,
        activeThreadError: null
      });
    } catch (err) {
      if (
        seq !== threadLoadSeq ||
        get().activeSessionId !== activeSessionId ||
        get().activeThreadRootId !== rootMessageId
      ) {
        return;
      }
      const message = err instanceof Error ? err.message : "加载话题失败";
      set({ activeThreadLoading: false, activeThreadError: message });
      get().showToast(message);
    }
  },

  closeThread: () => {
    threadLoadSeq += 1;
    set({
      activeThreadRootId: null,
      activeThreadRootEvent: null,
      activeThreadEvents: [],
      activeThreadTickets: [],
      activeThreadLoading: false,
      activeThreadError: null
    });
  },

  sendThreadReply: async (rootMessageId, content) => {
    const state = get();
    if (resolveActiveSession(state)?.readOnly) return false;
    if (state.activeThreadLoading || state.activeThreadError) return false;
    const { activeSessionId, client } = state;
    const trimmed = content.trim();
    if (!activeSessionId || !rootMessageId || !trimmed) return false;
    try {
      await client.call("session.send", {
        sessionId: activeSessionId,
        content: trimmed,
        attachments: [],
        replyToMessageId: rootMessageId
      });
      return true;
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : "发送话题回复失败");
      return false;
    }
  },

  refreshSessionTickets: async () => {
    const { activeSessionId, client, executionMode } = get();
    if (!activeSessionId || executionMode !== "cloud") return;
    try {
      const tickets = await client.call("bot.ticket.list", { sessionId: activeSessionId });
      if (get().activeSessionId === activeSessionId && Array.isArray(tickets)) {
        set({ sessionTickets: tickets });
      }
    } catch {
      // 忽略瞬时刷新失败
    }
  },

  openTicketDetail: async (botId, ticketId) => {
    const { client, activeSessionId } = get();
    const seq = ++ticketDetailLoadSeq;
    set({ selectedTicketLoading: true });
    try {
      const detail = await client.call("bot.ticket.get", { botId, ticketId });
      if (seq !== ticketDetailLoadSeq || get().activeSessionId !== activeSessionId) {
        return;
      }
      set((s) => {
        const knownCard = s.sessionTickets.find((t) => t.ticketId === detail.ticketId);
        const mergedDetail =
          knownCard && !shouldApplyIncomingTicketCard(knownCard, detail)
            ? { ...detail, ...knownCard }
            : detail;
        return { selectedTicketDetail: mergedDetail, selectedTicketLoading: false };
      });
    } catch (err) {
      if (seq !== ticketDetailLoadSeq || get().activeSessionId !== activeSessionId) {
        return;
      }
      set({ selectedTicketLoading: false });
      get().showToast(err instanceof Error ? err.message : "获取任务详情失败");
    }
  },

  closeTicketDetail: () => {
    ticketDetailLoadSeq += 1;
    set({ selectedTicketDetail: null, selectedTicketLoading: false });
  },

  stopBotTicket: async (botId, ticketId, reason) => {
    const { client } = get();
    try {
      const updated = await client.call("bot.ticket.stop", {
        botId,
        ticketId,
        ...(reason ? { reason } : {})
      });
      set((s) => ({
        sessionTickets: mergeTicketCardInList(s.sessionTickets, updated),
        pendingBotAttentions: s.pendingBotAttentions.filter((a) => a.ticketId !== updated.ticketId),
        ...(s.selectedTicketDetail?.ticketId === updated.ticketId &&
        shouldApplyIncomingTicketCard(s.selectedTicketDetail, updated)
          ? { selectedTicketDetail: { ...s.selectedTicketDetail, ...updated } }
          : {})
      }));
      get().showToast("已停止任务");
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : "停止任务失败");
    }
  },

  retryBotTicket: async (botId, ticketId) => {
    const { client } = get();
    try {
      const updated = await client.call("bot.ticket.retry", { botId, ticketId });
      set((s) => ({
        sessionTickets: mergeTicketCardInList(s.sessionTickets, updated),
        ...(s.selectedTicketDetail?.ticketId === updated.ticketId &&
        shouldApplyIncomingTicketCard(s.selectedTicketDetail, updated)
          ? { selectedTicketDetail: { ...s.selectedTicketDetail, ...updated } }
          : {})
      }));
      get().showToast("已重新派发任务");
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : "重试任务失败");
    }
  },

  unsubscribeBotThread: async (botId, thread) => {
    const { client } = get();
    try {
      await client.call("bot.thread.unsubscribe", { botId, thread });
      set((s) => ({
        selectedTicketDetail: s.selectedTicketDetail
          ? {
              ...s.selectedTicketDetail,
              threads: s.selectedTicketDetail.threads.filter((item) => item.thread !== thread)
            }
          : null
      }));
      get().showToast("已取消关注该话题");
      void get().refreshSessionTickets();
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : "取消关注失败");
    }
  }
});
