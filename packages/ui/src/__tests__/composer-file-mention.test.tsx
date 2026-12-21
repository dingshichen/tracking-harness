// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SessionSummary, WorkspaceTreeNode } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { rankFileMentionPaths } from "../components/composer/composer-command-utils.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  getComposerInputValue,
  registerUiWorkbenchHooks,
  setComposerInputValue
} from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  const now = "2026-12-21T02:00:00.000Z";
  return {
    id: "sess-mention-1",
    title: "文件提及测试会话",
    status: "idle",
    permissionMode: "auto",
    workspaceRoot: "/repo",
    lastSeq: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

describe("Composer `@` 文件补全实时检索与降级刷新", () => {
  it("rankFileMentionPaths 按精确文件名 > 前缀 > 文件名包含 > 路径包含排序并忽略前导斜杠", () => {
    const ranked = rankFileMentionPaths(
      [
        "/docs/report-archive/index.md",
        "/src/my-report.ts",
        "/report-2026.csv",
        "/report",
        "/report"
      ],
      "/report",
      10
    );
    expect(ranked).toEqual([
      "/report",
      "/report-2026.csv",
      "/src/my-report.ts",
      "/docs/report-archive/index.md"
    ]);
  });

  it("输入 `@` 立即调用 workspace.searchFiles 展示外部新增与深层文件，并在窗口重新聚焦时自动刷新", async () => {
    let liveDiskPaths = ["/README.md", "/a/b/c/d/newly-added-deep.md"];
    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.searchFiles") {
        const q = String(params?.query ?? "").toLowerCase();
        const matched = liveDiskPaths.filter((p) => !q || p.toLowerCase().includes(q));
        return { paths: matched, truncated: false };
      }
      return {};
    });

    const staleTree: WorkspaceTreeNode[] = [
      { name: "README.md", path: "/README.md", kind: "file", size: 12 }
    ];

    useHarnessStore.setState({
      client: {
        call: callSpy,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        setBaseUrl: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310",
        getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/sess-mention-1"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      executionMode: "local-daemon",
      sessions: [makeSession()],
      activeSessionId: "sess-mention-1",
      workspaceTree: staleTree
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const textarea = screen.getByTestId("composer-input");
    setComposerInputValue(textarea, "@");

    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("workspace.searchFiles", {
        sessionId: "sess-mention-1",
        query: "",
        limit: 20
      });
    });

    const menu = await screen.findByTestId("file-mention-menu");
    await waitFor(() => {
      expect(
        menu.querySelector('[data-file-path="/a/b/c/d/newly-added-deep.md"]')
      ).toBeTruthy();
    });

    // 模拟用户停留在 `@` 状态时切出窗口添加新文件，切回后触发 focus 自动刷新
    liveDiskPaths = [...liveDiskPaths, "/brand-new-after-focus.csv"];
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    await waitFor(() => {
      expect(
        screen
          .getByTestId("file-mention-menu")
          .querySelector('[data-file-path="/brand-new-after-focus.csv"]')
      ).toBeTruthy();
    });

    // 选中深层新文件并插入输入框（行内以精简文件名芯片呈现，底层原始纯文本保留完整路径）
    fireEvent.click(
      screen
        .getByTestId("file-mention-menu")
        .querySelector('[data-file-path="/a/b/c/d/newly-added-deep.md"]')!
    );
    expect(getComposerInputValue(textarea)).toBe("@/a/b/c/d/newly-added-deep.md ");
  });

  it("服务端不支持 workspace.searchFiles 时自动降级刷新 workspaceTree 并展示最新文件", async () => {
    const freshTree: WorkspaceTreeNode[] = [
      { name: "README.md", path: "/README.md", kind: "file", size: 12 },
      { name: "fallback-fresh.txt", path: "/fallback-fresh.txt", kind: "file", size: 40 }
    ];
    const callSpy = vi.fn(async (method: string) => {
      if (method === "workspace.searchFiles") {
        throw new Error("Method not found: workspace.searchFiles");
      }
      if (method === "workspace.tree") {
        return freshTree;
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call: callSpy,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        setBaseUrl: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310",
        getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/sess-mention-1"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      executionMode: "local-daemon",
      sessions: [makeSession()],
      activeSessionId: "sess-mention-1",
      workspaceTree: [{ name: "README.md", path: "/README.md", kind: "file", size: 12 }]
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const textarea = screen.getByTestId("composer-input");
    setComposerInputValue(textarea, "@fallback");

    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("workspace.tree", {
        sessionId: "sess-mention-1",
        maxDepth: 3
      });
    });

    await waitFor(() => {
      expect(
        screen
          .getByTestId("file-mention-menu")
          .querySelector('[data-file-path="/fallback-fresh.txt"]')
      ).toBeTruthy();
    });
  });

  it("云端休眠会话输入 `@` 不触发 workspace.searchFiles 以避免误唤醒沙箱", async () => {
    const callSpy = vi.fn(async () => ({ paths: [], truncated: false }));

    useHarnessStore.setState({
      client: {
        call: callSpy,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        setBaseUrl: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:17721",
        getTerminalWsUrl: () => "ws://127.0.0.1:17721/ws/terminal/sess-cloud-dormant"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      executionMode: "cloud",
      activeSessionSpaceStatus: "stopped",
      sessions: [makeSession({ id: "sess-cloud-dormant" })],
      activeSessionId: "sess-cloud-dormant",
      workspaceTree: []
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const textarea = screen.getByTestId("composer-input");
    setComposerInputValue(textarea, "@report");

    await new Promise((r) => setTimeout(r, 120));
    expect(callSpy).not.toHaveBeenCalledWith("workspace.searchFiles", expect.anything());
  });
});
