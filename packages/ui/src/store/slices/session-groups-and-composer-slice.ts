import type {
  MessageReplyPreview,
  SessionGroupReference
} from "@tracking-harness/protocol";
import type {
  HarnessStoreSlice
} from "../types.js";
import {
  isBotOrGroupSession
} from "../selectors.js";
import {
  storeRuntime
} from "../runtime-context.js";
import {
  inferWorkbenchToastTone,
  WORKBENCH_TOAST_DURATION_MS,
  type WorkbenchToastTone
} from "../../utils/toast-format.js";
import {
  syncCurrentBucketMetaToCache,
  writeSessionDraft,
  resolveCurrentDraftOwnerId
} from "../helpers/session-cache-and-drafts.js";
import {
  refreshBaselineContext
} from "../helpers/auth-and-takeover-helpers.js";
import {
  buildGroupPoolUpdatePatch,
  buildSessionPoolUpdatePatch,
  isUnifiedDesktopMode,
  resolveClientForOrigin,
  resolveGroupOrigin,
  resolveSessionOrigin
} from "../helpers/unified-desktop.js";

type SessionGroupsAndComposerSliceKeys =
  | "navHistory"
  | "navCursor"
  | "sessionGroups"
  | "localSessionGroups"
  | "cloudSessionGroups"
  | "sessionGroupOriginById"
  | "composerText"
  | "composerReplyTarget"
  | "composerDraftSessionId"
  | "composerDraftEpoch"
  | "sessionDrafts"
  | "createSessionGroup"
  | "renameSessionGroup"
  | "updateSessionGroup"
  | "deleteSessionGroup"
  | "insertIntoComposer"
  | "clearPendingComposerInsertion"
  | "setComposerTextDraft"
  | "setComposerReplyTarget"
  | "showToast"
  | "dismissToast"
  | "pauseToastTimer"
  | "resumeToastTimer"
  | "navigateBack"
  | "navigateForward";

export const createSessionGroupsAndComposerSlice: HarnessStoreSlice<SessionGroupsAndComposerSliceKeys> = (set, get) => ({
  navHistory: [],

  navCursor: -1,

  sessionGroups: [],

  localSessionGroups: [],

  cloudSessionGroups: [],

  sessionGroupOriginById: {},

  composerText: "",

  composerReplyTarget: null,

  composerDraftSessionId: null,

  composerDraftEpoch: 0,

  sessionDrafts: {},

  createSessionGroup: async (nameOrInput, assignSessionId) => {
    const payload =
      typeof nameOrInput === "string" ? { name: nameOrInput } : nameOrInput;
    const trimmed = payload.name.trim();
    if (!trimmed) return null;
    const state = get();
    const targetOrigin = isUnifiedDesktopMode(state)
      ? assignSessionId
        ? resolveSessionOrigin(state, assignSessionId)
        : "local"
      : state.executionMode === "cloud"
        ? "cloud"
        : "local";
    const targetClient = resolveClientForOrigin(state, targetOrigin);
    const { showToast } = state;
    try {
      const created = await targetClient.call("sessionGroup.create", {
        name: trimmed,
        ...(payload.description?.trim() ? { description: payload.description.trim() } : {}),
        ...(payload.systemInstructions?.trim()
          ? { systemInstructions: payload.systemInstructions.trim() }
          : {}),
        ...(payload.references && payload.references.length > 0
          ? { references: payload.references }
          : {})
      });
      set((s) => buildGroupPoolUpdatePatch(s, targetOrigin, (list) => [...list, created]));
      syncCurrentBucketMetaToCache(get());
      const assignTarget = assignSessionId
        ? get().sessions.find((s) => s.id === assignSessionId)
        : undefined;
      if (assignSessionId && !(assignTarget && isBotOrGroupSession(assignTarget))) {
        await get().moveSessionToGroup(assignSessionId, created.id);
      } else {
        showToast(`已创建分组「${created.name}」`);
      }
      return created;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`创建分组失败：${msg}`);
      throw err;
    }
  },

  renameSessionGroup: async (groupId: string, name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const state = get();
    const targetOrigin = resolveGroupOrigin(state, groupId);
    const targetClient = resolveClientForOrigin(state, targetOrigin);
    const { showToast } = state;
    try {
      const updated = await targetClient.call("sessionGroup.rename", { groupId, name: trimmed });
      set((s) =>
        buildGroupPoolUpdatePatch(s, targetOrigin, (list) =>
          list.map((g) => (g.id === groupId ? updated : g))
        )
      );
      syncCurrentBucketMetaToCache(get());
      showToast("已重命名分组");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`重命名分组失败：${msg}`);
      throw err;
    }
  },

  updateSessionGroup: async (input) => {
    const state = get();
    const targetOrigin = resolveGroupOrigin(state, input.groupId);
    const targetClient = resolveClientForOrigin(state, targetOrigin);
    const { activeSessionId, sessions, pendingSessionGroupId, showToast } = state;
    const payload: {
      groupId: string;
      name?: string;
      description?: string;
      systemInstructions?: string;
      references?: SessionGroupReference[];
    } = { groupId: input.groupId };
    if (input.name !== undefined) {
      const trimmed = input.name.trim();
      if (!trimmed) return null;
      payload.name = trimmed;
    }
    if (input.description !== undefined) payload.description = input.description;
    if (input.systemInstructions !== undefined) {
      payload.systemInstructions = input.systemInstructions;
    }
    if (input.references !== undefined) payload.references = input.references;

    try {
      const updated = await targetClient.call("sessionGroup.update", payload);
      set((s) =>
        buildGroupPoolUpdatePatch(s, targetOrigin, (list) =>
          list.map((g) => (g.id === input.groupId ? updated : g))
        )
      );
      syncCurrentBucketMetaToCache(get());
      const activeSession = activeSessionId
        ? sessions.find((item) => item.id === activeSessionId)
        : undefined;
      if (
        activeSession?.groupId === input.groupId ||
        (!activeSessionId && pendingSessionGroupId === input.groupId)
      ) {
        void refreshBaselineContext(get, set);
      }
      showToast(`已更新分组「${updated.name}」配置`);
      return updated;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`更新分组失败：${msg}`);
      throw err;
    }
  },

  deleteSessionGroup: async (groupId: string) => {
    const state = get();
    const targetOrigin = resolveGroupOrigin(state, groupId);
    const targetClient = resolveClientForOrigin(state, targetOrigin);
    const { activeSessionId, sessions, pendingSessionGroupId, showToast } = state;
    const affectedActive =
      (activeSessionId &&
        sessions.find((item) => item.id === activeSessionId)?.groupId === groupId) ||
      (!activeSessionId && pendingSessionGroupId === groupId);
    try {
      await targetClient.call("sessionGroup.delete", { groupId });
      set((s) => ({
        pendingSessionGroupId: s.pendingSessionGroupId === groupId ? null : s.pendingSessionGroupId,
        ...buildGroupPoolUpdatePatch(s, targetOrigin, (list) =>
          list.filter((g) => g.id !== groupId)
        ),
        ...buildSessionPoolUpdatePatch(s, targetOrigin, (list) =>
          list.map((item) => (item.groupId === groupId ? { ...item, groupId: undefined } : item))
        )
      }));
      syncCurrentBucketMetaToCache(get());
      if (affectedActive) {
        void refreshBaselineContext(get, set);
      }
      showToast("已解散分组");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`解散分组失败：${msg}`);
    }
  },

  insertIntoComposer: (text: string, mode: "append" | "replace" = "append") => {
    storeRuntime.insertionSeq += 1;
    set({ pendingComposerInsertion: { text, mode, seq: storeRuntime.insertionSeq } });
  },

  clearPendingComposerInsertion: () => set({ pendingComposerInsertion: null }),

  setComposerTextDraft: (text: string) =>
    set((s) => {
      const draftOwnerId = resolveCurrentDraftOwnerId(s);
      const canPersist =
        Boolean(draftOwnerId) && s.activeEphemeralSession?.id !== draftOwnerId;
      if (s.composerText === text) {
        if (!canPersist) return {};
        const curSaved = s.sessionDrafts[draftOwnerId!]?.composerText ?? "";
        if (curSaved === text) return {};
      }
      return {
        composerText: text,
        ...(canPersist
          ? {
              sessionDrafts: writeSessionDraft(s.sessionDrafts, draftOwnerId, {
                inlineComments: s.inlineComments,
                pendingAttachments: s.pendingAttachments,
                composerText: text,
                replyTarget: s.composerReplyTarget
              })
            }
          : {})
      };
    }),

  setComposerReplyTarget: (target: MessageReplyPreview | null) =>
    set((s) => {
      const draftOwnerId = resolveCurrentDraftOwnerId(s);
      const canPersist =
        Boolean(draftOwnerId) && s.activeEphemeralSession?.id !== draftOwnerId;
      return {
        composerReplyTarget: target,
        ...(canPersist
          ? {
              sessionDrafts: writeSessionDraft(s.sessionDrafts, draftOwnerId, {
                inlineComments: s.inlineComments,
                pendingAttachments: s.pendingAttachments,
                composerText: s.composerText,
                replyTarget: target
              })
            }
          : {})
      };
    }),

  showToast: (
    text: string,
    options?: { tone?: WorkbenchToastTone; durationMs?: number }
  ) => {
    storeRuntime.toastSeq += 1;
    const currentId = storeRuntime.toastSeq;
    if (storeRuntime.toastTimer) {
      clearTimeout(storeRuntime.toastTimer);
      storeRuntime.toastTimer = null;
    }
    const tone = options?.tone ?? inferWorkbenchToastTone(text);
    const durationMs = options?.durationMs ?? WORKBENCH_TOAST_DURATION_MS[tone];
    storeRuntime.toastRemainingMs = durationMs;
    storeRuntime.toastStartedAtMs = Date.now();
    storeRuntime.toastPaused = false;
    set({ toastMessage: { id: currentId, text, tone } });
    if (durationMs > 0) {
      storeRuntime.toastTimer = setTimeout(() => {
        storeRuntime.toastTimer = null;
        if (get().toastMessage?.id === currentId) {
          set({ toastMessage: null });
        }
      }, durationMs);
    }
  },

  dismissToast: () => {
    if (storeRuntime.toastTimer) {
      clearTimeout(storeRuntime.toastTimer);
      storeRuntime.toastTimer = null;
    }
    storeRuntime.toastRemainingMs = 0;
    storeRuntime.toastPaused = false;
    set({ toastMessage: null });
  },

  pauseToastTimer: () => {
    if (!get().toastMessage || storeRuntime.toastPaused) return;
    if (storeRuntime.toastTimer) {
      clearTimeout(storeRuntime.toastTimer);
      storeRuntime.toastTimer = null;
    }
    const elapsed = Math.max(0, Date.now() - storeRuntime.toastStartedAtMs);
    storeRuntime.toastRemainingMs = Math.max(400, storeRuntime.toastRemainingMs - elapsed);
    storeRuntime.toastPaused = true;
  },

  resumeToastTimer: () => {
    const activeToast = get().toastMessage;
    if (!activeToast || !storeRuntime.toastPaused) return;
    storeRuntime.toastPaused = false;
    const delayMs = Math.max(400, storeRuntime.toastRemainingMs || 2000);
    storeRuntime.toastStartedAtMs = Date.now();
    const currentId = activeToast.id;
    storeRuntime.toastTimer = setTimeout(() => {
      storeRuntime.toastTimer = null;
      if (get().toastMessage?.id === currentId) {
        set({ toastMessage: null });
      }
    }, delayMs);
  },

  navigateBack: async () => {
    const { navCursor, navHistory } = get();
    if (navCursor <= 0) return;
    const prevId = navHistory[navCursor - 1];
    if (!prevId) return;
    set({ navCursor: navCursor - 1 });
    await get().selectSession(prevId, false);
  },

  navigateForward: async () => {
    const { navCursor, navHistory } = get();
    if (navCursor >= navHistory.length - 1) return;
    const nextId = navHistory[navCursor + 1];
    if (!nextId) return;
    set({ navCursor: navCursor + 1 });
    await get().selectSession(nextId, false);
  }
});
