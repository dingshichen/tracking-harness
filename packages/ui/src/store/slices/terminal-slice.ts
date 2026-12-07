import type {
  TerminalConnectionStatus,
  TerminalTabItem,
  HarnessStoreSlice
} from "../types.js";
import {
  storeRuntime
} from "../runtime-context.js";
import {
  createTerminalTabId,
  nextTerminalTabTitle,
  omitSessionKey
} from "../helpers/session-cache-and-drafts.js";

type TerminalSliceKeys =
  | "terminalTabsBySession"
  | "activeTerminalIdBySession"
  | "syncSessionTerminals"
  | "createTerminalTab"
  | "selectTerminalTab"
  | "renameTerminalTab"
  | "closeTerminalTab"
  | "closeOtherTerminalTabs"
  | "setTerminalTabStatus"
  | "reconnectTerminalTab";

export const createTerminalSlice: HarnessStoreSlice<TerminalSliceKeys> = (set, get) => ({
  terminalTabsBySession: {},

  activeTerminalIdBySession: {},

  syncSessionTerminals: async (sessionId: string) => {
    if (!sessionId) return;
    const existingTabs = get().terminalTabsBySession[sessionId];
    if (existingTabs && existingTabs.length > 0) {
      const currentActive = get().activeTerminalIdBySession[sessionId];
      if (!currentActive || !existingTabs.some((t) => t.id === currentActive)) {
        set((s) => ({
          activeTerminalIdBySession: {
            ...s.activeTerminalIdBySession,
            [sessionId]: existingTabs[0]!.id
          }
        }));
      }
      return;
    }

    const client = get().client;
    if (typeof client?.call !== "function") {
      get().createTerminalTab(sessionId);
      return;
    }

    if (storeRuntime.syncingTerminalSessions.has(sessionId)) return;
    storeRuntime.syncingTerminalSessions.add(sessionId);
    const startEpoch = storeRuntime.serverEpoch;
    try {
      const remote = await client.call("terminal.list", { sessionId }).catch(() => []);
      if (startEpoch !== storeRuntime.serverEpoch) return;
      const latestTabs = get().terminalTabsBySession[sessionId];
      if (latestTabs && latestTabs.length > 0) return;

      if (Array.isArray(remote) && remote.length > 0) {
        const restored: TerminalTabItem[] = remote.map((item) => ({
          id: item.terminalId,
          title: item.title,
          status: "connecting",
          reconnectNonce: 0
        }));
        set((s) => ({
          terminalTabsBySession: {
            ...s.terminalTabsBySession,
            [sessionId]: restored
          },
          activeTerminalIdBySession: {
            ...s.activeTerminalIdBySession,
            [sessionId]: restored[0]!.id
          }
        }));
        return;
      }

      get().createTerminalTab(sessionId);
    } finally {
      storeRuntime.syncingTerminalSessions.delete(sessionId);
    }
  },

  createTerminalTab: (sessionId: string, title?: string) => {
    const id = createTerminalTabId();
    set((s) => {
      const existing = s.terminalTabsBySession[sessionId] ?? [];
      const resolvedTitle = title?.trim() || nextTerminalTabTitle(existing);
      const nextTab: TerminalTabItem = {
        id,
        title: resolvedTitle,
        status: "connecting",
        reconnectNonce: 0
      };
      return {
        terminalTabsBySession: {
          ...s.terminalTabsBySession,
          [sessionId]: [...existing, nextTab]
        },
        activeTerminalIdBySession: {
          ...s.activeTerminalIdBySession,
          [sessionId]: id
        }
      };
    });
    return id;
  },

  selectTerminalTab: (sessionId: string, terminalId: string) =>
    set((s) => {
      const tabs = s.terminalTabsBySession[sessionId];
      if (!tabs || !tabs.some((t) => t.id === terminalId)) return {};
      return {
        activeTerminalIdBySession: {
          ...s.activeTerminalIdBySession,
          [sessionId]: terminalId
        }
      };
    }),

  renameTerminalTab: async (sessionId: string, terminalId: string, title: string) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    set((s) => {
      const tabs = s.terminalTabsBySession[sessionId];
      if (!tabs) return {};
      return {
        terminalTabsBySession: {
          ...s.terminalTabsBySession,
          [sessionId]: tabs.map((t) => (t.id === terminalId ? { ...t, title: trimmed } : t))
        }
      };
    });
    const client = get().client;
    if (typeof client?.call === "function") {
      await client.call("terminal.rename", { sessionId, terminalId, title: trimmed }).catch(() => {});
    }
  },

  closeTerminalTab: async (sessionId: string, terminalId: string) => {
    set((s) => {
      const tabs = s.terminalTabsBySession[sessionId] ?? [];
      const targetIndex = tabs.findIndex((t) => t.id === terminalId);
      if (targetIndex === -1) return {};
      const nextTabs = tabs.filter((t) => t.id !== terminalId);
      if (nextTabs.length === 0) {
        return {
          terminalTabsBySession: omitSessionKey(s.terminalTabsBySession, sessionId),
          activeTerminalIdBySession: omitSessionKey(s.activeTerminalIdBySession, sessionId),
          openPanels: s.openPanels.filter((p) => p !== "terminal")
        };
      }
      const prevActive = s.activeTerminalIdBySession[sessionId];
      const nextActive =
        prevActive === terminalId
          ? nextTabs[Math.min(targetIndex, nextTabs.length - 1)]!.id
          : prevActive && nextTabs.some((t) => t.id === prevActive)
            ? prevActive
            : nextTabs[0]!.id;
      return {
        terminalTabsBySession: {
          ...s.terminalTabsBySession,
          [sessionId]: nextTabs
        },
        activeTerminalIdBySession: {
          ...s.activeTerminalIdBySession,
          [sessionId]: nextActive
        }
      };
    });
    const client = get().client;
    if (typeof client?.call === "function") {
      await client.call("terminal.close", { sessionId, terminalId }).catch(() => ({ closed: false }));
    }
  },

  closeOtherTerminalTabs: async (sessionId: string, keepTerminalId: string) => {
    const existing = get().terminalTabsBySession[sessionId] ?? [];
    const toClose = existing.filter((t) => t.id !== keepTerminalId);
    if (toClose.length === 0) return;
    set((s) => {
      const tabs = s.terminalTabsBySession[sessionId] ?? [];
      const kept = tabs.filter((t) => t.id === keepTerminalId);
      if (kept.length === 0) return {};
      return {
        terminalTabsBySession: {
          ...s.terminalTabsBySession,
          [sessionId]: kept
        },
        activeTerminalIdBySession: {
          ...s.activeTerminalIdBySession,
          [sessionId]: keepTerminalId
        }
      };
    });
    const client = get().client;
    if (typeof client?.call === "function") {
      await Promise.allSettled(
        toClose.map((tab) => client.call("terminal.close", { sessionId, terminalId: tab.id }))
      );
    }
  },

  setTerminalTabStatus: (sessionId: string, terminalId: string, status: TerminalConnectionStatus) =>
    set((s) => {
      const tabs = s.terminalTabsBySession[sessionId];
      if (!tabs) return {};
      let changed = false;
      const nextTabs = tabs.map((t) => {
        if (t.id !== terminalId || t.status === status) return t;
        changed = true;
        return { ...t, status };
      });
      if (!changed) return {};
      return {
        terminalTabsBySession: {
          ...s.terminalTabsBySession,
          [sessionId]: nextTabs
        }
      };
    }),

  reconnectTerminalTab: (sessionId: string, terminalId: string) =>
    set((s) => {
      const tabs = s.terminalTabsBySession[sessionId];
      if (!tabs) return {};
      return {
        terminalTabsBySession: {
          ...s.terminalTabsBySession,
          [sessionId]: tabs.map((t) =>
            t.id === terminalId
              ? { ...t, status: "connecting" as const, reconnectNonce: t.reconnectNonce + 1 }
              : t
          )
        }
      };
    })
});
