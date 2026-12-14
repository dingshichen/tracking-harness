// @vitest-environment happy-dom
import React from "react";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SessionDetail, SessionSummary } from "@tracking-harness/protocol";
import { describe, expect, it, vi } from "vitest";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { ChatThread } from "../components/ChatThread.js";
import { FileTreePane } from "../components/FileTreePane.js";
import { RightInspector } from "../components/RightInspector.js";
import { useHarnessRuntime } from "../runtime/useHarnessRuntime.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

const mockBridge = createBrowserPlatformBridge({ defaultServerUrl: "http://127.0.0.1:17721" });

function makeCloudSession(id: string, title: string): SessionSummary {
  const now = new Date().toISOString();
  return {
    id,
    title,
    status: "idle",
    permissionMode: "auto",
    workspaceRoot: "",
    lastSeq: 2,
    isUnread: false,
    isPinned: false,
    isArchived: false,
    createdAt: now,
    updatedAt: now
  };
}

function makeDormantDetailWithSnapshot(session: SessionSummary): SessionDetail {
  const now = new Date().toISOString();
  return {
    session,
    events: [
      {
        seq: 1,
        sessionId: session.id,
        runId: "run-1",
        timestamp: now,
        event: {
          type: "message.user",
          messageId: "m-user-1",
          content: "历史用户问题",
          attachments: []
        }
      },
      {
        seq: 2,
        sessionId: session.id,
        runId: "run-1",
        timestamp: now,
        event: {
          type: "message.completed",
          messageId: "m-ast-1",
          content: "历史助手回复"
        }
      }
    ],
    todos: [],
    diffs: [],
    artifacts: [],
    checkpoints: [],
    environment: {
      mode: "sandbox",
      hostLabel: "云端沙箱",
      platform: "linux-container",
      workspaceRoots: [],
      activeRoot: "",
      isGitRepo: false,
      vncAvailable: false,
      sandboxId: `th-sbx-csp_${session.id}`
    },
    spaceStatus: "stopped"
  };
}

describe("Lazy Load Cloud Sandbox UI", () => {
  it("opens dormant cloud session with offline snapshot silently without WS connect or trace/tree calls, and wakes on demand from inspector/files", async () => {
    const sess = makeCloudSession("sess_dormant_snap", "历史云端对话");
    const dormantDetail = makeDormantDetailWithSnapshot(sess);
    const liveDetail: SessionDetail = {
      ...dormantDetail,
      spaceStatus: "running"
    };

    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        return params?.wake ? liveDetail : dormantDetail;
      }
      if (method === "workspace.tree") {
        return [{ name: "README.md", path: "README.md", kind: "file" as const }];
      }
      if (method === "trace.listRuns") {
        return { runs: [] };
      }
      return {};
    });
    const subscribeSpy = vi.fn(() => () => {});

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "u1",
        email: "u1@test.local",
        displayName: "测试用户",
        platformRole: "user",
        status: "active",
        createdAt: new Date().toISOString()
      },
      sessions: [sess],
      openPanels: ["files"],
      rightInspectorOpen: true,
      client: {
        call: callSpy,
        subscribe: subscribeSpy,
        getBaseUrl: () => "http://127.0.0.1:17721",
        disconnectWs: vi.fn()
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    await useHarnessStore.getState().selectSession(sess.id, false);

    // 验证静默加载了历史消息且未触发 trace.listRuns / workspace.tree，订阅以 startDormant=true 挂起
    const stateAfterSelect = useHarnessStore.getState();
    expect(stateAfterSelect.activeSessionSpaceStatus).toBe("stopped");
    expect(stateAfterSelect.activeSessionSnapshotUnavailable).toBe(false);
    expect(stateAfterSelect.messages.length).toBe(2);
    expect(callSpy).toHaveBeenCalledWith("session.get", { sessionId: sess.id });
    expect(callSpy).not.toHaveBeenCalledWith("trace.listRuns", expect.anything());
    expect(callSpy).not.toHaveBeenCalledWith("workspace.tree", expect.anything());
    expect(subscribeSpy).toHaveBeenCalledWith(
      sess.id,
      2,
      expect.any(Function),
      expect.objectContaining({ startDormant: true })
    );

    // 验证右侧检查器展示「已休眠」状态与按需唤醒按钮，文件面板展示休眠占位且不拉目录树
    render(
      <div>
        <FileTreePane />
        <RightInspector platformBridge={mockBridge} />
      </div>
    );

    expect(screen.getByTestId("environment-sandbox-dormant-badge").textContent).toContain("已休眠");
    expect(screen.getByTestId("environment-wake-sandbox-btn")).toBeTruthy();
    expect(screen.getByTestId("file-tree-dormant-state")).toBeTruthy();
    expect(callSpy).not.toHaveBeenCalledWith("workspace.tree", expect.anything());

    // 点击右侧「唤醒」按钮：显式触发 wake: true 并自动加载文件树与执行分析
    fireEvent.click(screen.getByTestId("environment-wake-sandbox-btn"));
    await waitFor(() => {
      expect(useHarnessStore.getState().activeSessionSpaceStatus).toBe("running");
    });
    expect(callSpy).toHaveBeenCalledWith("session.get", { sessionId: sess.id, wake: true });
    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("workspace.tree", { sessionId: sess.id, maxDepth: 3 });
    });
    expect(screen.queryByTestId("environment-sandbox-dormant-badge")).toBeNull();
    expect(screen.queryByTestId("file-tree-dormant-state")).toBeNull();
  });

  it("renders dormant no-snapshot card for legacy stopped sessions and loads history when user clicks wake", async () => {
    const sess = makeCloudSession("sess_legacy_dormant", "存量老会话");
    const unavailableDetail: SessionDetail = {
      session: { ...sess, lastSeq: 0 },
      events: [],
      todos: [],
      diffs: [],
      artifacts: [],
      checkpoints: [],
      environment: {
        mode: "sandbox",
        hostLabel: "云端沙箱",
        platform: "linux-container",
        workspaceRoots: [],
        activeRoot: "",
        isGitRepo: false,
        vncAvailable: false
      },
      spaceStatus: "stopped",
      snapshotUnavailable: true
    };
    const wokenDetail: SessionDetail = {
      ...makeDormantDetailWithSnapshot(sess),
      spaceStatus: "running"
    };

    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        return params?.wake ? wokenDetail : unavailableDetail;
      }
      if (method === "trace.listRuns") {
        return { runs: [] };
      }
      return {};
    });
    const subscribeSpy = vi.fn(() => () => {});

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      sessions: [sess],
      client: {
        call: callSpy,
        subscribe: subscribeSpy,
        getBaseUrl: () => "http://127.0.0.1:17721",
        disconnectWs: vi.fn()
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    await useHarnessStore.getState().selectSession(sess.id, false);
    expect(useHarnessStore.getState().activeSessionSnapshotUnavailable).toBe(true);
    expect(useHarnessStore.getState().messages.length).toBe(0);

    const ChatThreadHarness: React.FC = () => {
      const runtime = useHarnessRuntime();
      return (
        <AssistantRuntimeProvider runtime={runtime}>
          <ChatThread platformBridge={mockBridge} />
        </AssistantRuntimeProvider>
      );
    };

    render(<ChatThreadHarness />);
    expect(screen.getByTestId("chat-dormant-no-snapshot")).toBeTruthy();

    fireEvent.click(screen.getByTestId("chat-wake-session-btn"));
    await waitFor(() => {
      expect(useHarnessStore.getState().activeSessionSpaceStatus).toBe("running");
      expect(useHarnessStore.getState().activeSessionSnapshotUnavailable).toBe(false);
      expect(useHarnessStore.getState().messages.length).toBe(2);
    });
    expect(callSpy).toHaveBeenCalledWith("session.get", { sessionId: sess.id, wake: true });
  });

  it("marks dormant cloud session as running and refreshes environment when user continues chatting via sendMessage", async () => {
    const sess = makeCloudSession("sess_dormant_reply", "继续对话唤醒测试");
    const dormantDetail = makeDormantDetailWithSnapshot(sess);
    const liveEnv = {
      mode: "sandbox" as const,
      hostLabel: "云端沙箱",
      platform: "linux-container",
      workspaceRoots: [],
      activeRoot: "",
      isGitRepo: false,
      vncAvailable: false,
      sandboxId: "th-sbx-live-999"
    };

    const callSpy = vi.fn(async (method: string) => {
      if (method === "session.get") return dormantDetail;
      if (method === "session.send") return { runId: "run-2", accepted: true };
      if (method === "workspace.env") return liveEnv;
      return {};
    });
    const subscribeSpy = vi.fn(() => () => {});

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      sessions: [sess],
      client: {
        call: callSpy,
        subscribe: subscribeSpy,
        getBaseUrl: () => "http://127.0.0.1:17721",
        disconnectWs: vi.fn()
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    await useHarnessStore.getState().selectSession(sess.id, false);
    expect(useHarnessStore.getState().activeSessionSpaceStatus).toBe("stopped");

    const ok = await useHarnessStore.getState().sendMessage("继续聊下去");
    expect(ok).toBe(true);
    expect(callSpy).toHaveBeenCalledWith(
      "session.send",
      expect.objectContaining({ sessionId: sess.id, content: "继续聊下去" })
    );
    expect(useHarnessStore.getState().activeSessionSpaceStatus).toBe("running");
    await waitFor(() => {
      expect(useHarnessStore.getState().environment?.sandboxId).toBe("th-sbx-live-999");
    });
  });
});
