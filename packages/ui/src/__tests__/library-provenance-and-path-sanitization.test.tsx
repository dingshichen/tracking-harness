// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ArtifactRecord,
  BotSummary,
  BotTicketCard,
  SessionLibraryFileRecord,
  SessionSummary
} from "@tracking-harness/protocol";
import { buildFileCardSubtitle } from "../components/ChatArtifactCard.js";
import { ImLibraryPanel } from "../components/ImLibraryPanel.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  buildLibraryVersionChains,
  buildStoreZipBytes,
  computeSimpleLineDiff,
  sanitizeUserVisiblePath
} from "../utils/library-provenance.js";
import { REAL_INIT, registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

const mockSession: SessionSummary = {
  id: "sess_im_lib",
  title: "增长复盘项目",
  kind: "group",
  status: "idle",
  permissionMode: "auto",
  workspaceRoot: "/workspace",
  lastSeq: 10,
  createdAt: "2026-12-22T08:00:00.000Z",
  updatedAt: "2026-12-22T09:00:00.000Z"
};

const mockBots: BotSummary[] = [
  {
    id: "bot_a",
    name: "分析助手",
    instructions: "",
    dmSessionId: "sess_bot_a",
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z"
  },
  {
    id: "bot_b",
    name: "设计助手",
    instructions: "",
    dmSessionId: "sess_bot_b",
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z"
  }
];

const mockTickets: BotTicketCard[] = [
  {
    ticketId: "tkt_report",
    botId: "bot_a",
    botName: "分析助手",
    title: "输出月度复盘报告",
    shortName: "monthly-review",
    state: "person/review",
    strength: "explicit",
    canRetry: false,
    preview: "",
    createdAt: "2026-12-22T08:05:00.000Z",
    updatedAt: "2026-12-22T08:30:00.000Z"
  },
  {
    ticketId: "tkt_design",
    botId: "bot_b",
    botName: "设计助手",
    title: "输出落地页原型",
    shortName: "landing-page",
    state: "completed",
    strength: "explicit",
    canRetry: false,
    preview: "",
    ended: { at: "2026-12-22T08:40:00.000Z", by: "executor", outcome: "completed" },
    createdAt: "2026-12-22T08:20:00.000Z",
    updatedAt: "2026-12-22T08:40:00.000Z"
  }
];

describe("资料库版本链、来源验收与沙箱内部路径脱敏 (#753 / #756)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      activeSessionId: mockSession.id,
      sessions: [mockSession],
      bots: mockBots,
      sessionTickets: mockTickets,
      artifacts: [],
      sessionLibraryFiles: [],
      sessionLibrarySessionId: mockSession.id,
      imLibraryPreviewArtifactId: null,
      imLibraryPreviewFile: null,
      messages: [],
      projects: [],
      currentUser: {
        id: "usr_member",
        email: "member@example.com",
        displayName: "普通成员",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-22T00:00:00.000Z"
      },
      orgRole: "member"
    });
  });

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      artifacts: [],
      sessionLibraryFiles: [],
      imLibraryPreviewArtifactId: null,
      imLibraryPreviewFile: null
    });
  });

  it("彻底脱敏 /work/task-*、/work/<bot>、/data/sandbox 与上传目录，不向普通用户暴露内部路径", () => {
    const s1 = sanitizeUserVisiblePath("/work/task-9981/reports/q4-summary.md");
    expect(s1.relativePath).toBe("reports/q4-summary.md");
    expect(s1.fileName).toBe("q4-summary.md");
    expect(s1.isInternalPath).toBe(true);
    expect(s1.relativePath).not.toContain("/work/");

    const s2 = sanitizeUserVisiblePath("/work/bot-alpha/analysis.md");
    expect(s2.relativePath).toBe("analysis.md");
    expect(s2.isInternalPath).toBe(true);

    const s3 = sanitizeUserVisiblePath("/data/sandbox/sbx-123/output/metrics.csv");
    expect(s3.relativePath).toBe("output/metrics.csv");
    expect(s3.isInternalPath).toBe(true);

    const subtitle = buildFileCardSubtitle("q4-summary.md", {
      path: "/work/task-9981/reports/q4-summary.md",
      taskTitle: "输出月度复盘报告",
      version: 2
    });
    expect(subtitle).not.toContain("/work/");
    expect(subtitle).toContain("输出月度复盘报告");
    expect(subtitle).toContain("v2");
  });

  it("构建同名产物版本链、逐行 Diff 与有效 ZIP 批量打包字节流", () => {
    const artV1: ArtifactRecord = {
      artifactId: "art_1",
      deliverableId: "deliv_report",
      title: "月度复盘报告.md",
      kind: "markdown",
      content: "# 复盘\n旧指标：100",
      version: 1,
      filePath: "/work/task-1/reports/monthly.md",
      botId: "bot_a",
      ticketId: "tkt_report",
      createdAt: "2026-12-22T08:10:00.000Z"
    };
    const artV2: ArtifactRecord = {
      artifactId: "art_2",
      deliverableId: "deliv_report",
      title: "月度复盘报告.md",
      kind: "markdown",
      content: "# 复盘\n新指标：150\n结论：增长 50%",
      version: 2,
      filePath: "/work/task-1/reports/monthly.md",
      botId: "bot_a",
      ticketId: "tkt_report",
      createdAt: "2026-12-22T08:25:00.000Z"
    };

    const chains = buildLibraryVersionChains({
      artifacts: [artV1, artV2],
      files: [],
      tickets: mockTickets,
      bots: mockBots,
      messages: [],
      projectName: "增长复盘项目"
    });
    expect(chains).toHaveLength(1);
    expect(chains[0]?.versions).toHaveLength(2);
    expect(chains[0]?.latest.version).toBe(2);
    expect(chains[0]?.latest.isLatest).toBe(true);
    expect(chains[0]?.latest.contextLabel).not.toContain("/work/");
    expect(chains[0]?.latest.contextLabel).toContain("输出月度复盘报告");

    const diff = computeSimpleLineDiff(artV1.content, artV2.content);
    expect(diff.some((r) => r.kind === "del" && r.text.includes("旧指标"))).toBe(true);
    expect(diff.some((r) => r.kind === "add" && r.text.includes("增长 50%"))).toBe(true);

    const zipBytes = buildStoreZipBytes([
      { name: "reports/monthly.md", data: artV2.content },
      { name: "manifest.json", data: JSON.stringify({ version: "v2" }) }
    ]);
    // ZIP 本地文件头魔数 PK\x03\x04
    expect(zipBytes[0]).toBe(0x50);
    expect(zipBytes[1]).toBe(0x4b);
    expect(zipBytes[2]).toBe(0x03);
    expect(zipBytes[3]).toBe(0x04);
  });

  it("资料库面板支持版本链、验收标注、多维筛选、来源任务/会话跳转、版本对比以及管理员专属调试路径", async () => {
    const setImRightPanelTab = vi.fn();
    const openTicketDetail = vi.fn(async () => {});
    const highlightMessageTemporarily = vi.fn();
    const showToast = vi.fn();

    const artV1: ArtifactRecord = {
      artifactId: "art_1",
      deliverableId: "deliv_report",
      title: "月度复盘报告.md",
      kind: "markdown",
      content: "# 复盘\n旧指标：100",
      version: 1,
      filePath: "/work/task-9981/reports/monthly.md",
      botId: "bot_a",
      ticketId: "tkt_report",
      createdAt: "2026-12-22T08:10:00.000Z"
    };
    const artV2: ArtifactRecord = {
      artifactId: "art_2",
      deliverableId: "deliv_report",
      title: "月度复盘报告.md",
      kind: "markdown",
      content: "# 复盘\n新指标：150",
      version: 2,
      filePath: "/work/task-9981/reports/monthly.md",
      botId: "bot_a",
      ticketId: "tkt_report",
      createdAt: "2026-12-22T08:25:00.000Z"
    };
    const fileItem: SessionLibraryFileRecord = {
      fileId: "file_design",
      path: "/work/task-777/design/landing.tsx",
      name: "landing.tsx",
      category: "app",
      botId: "bot_b",
      ticketId: "tkt_design",
      createdAt: "2026-12-22T08:35:00.000Z"
    };

    useHarnessStore.setState({
      artifacts: [artV1, artV2],
      sessionLibraryFiles: [fileItem],
      messages: [
        {
          id: "msg_art_2",
          role: "assistant",
          text: "已生成新版报告",
          toolCalls: [],
          diffs: [],
          artifacts: [artV2],
          createdAt: "2026-12-22T08:25:00.000Z"
        }
      ],
      setImRightPanelTab,
      openTicketDetail,
      highlightMessageTemporarily,
      showToast
    });

    const { rerender } = render(
      <ImLibraryPanel
        activeSession={mockSession}
        isExpanded={false}
        onOpenForward={vi.fn()}
      />
    );

    // 1. 普通成员界面绝不泄露 /work/ 内部路径，且不渲染管理员调试详情
    expect(document.body.textContent).not.toContain("/work/task-9981");
    expect(screen.queryByTestId("im-library-admin-debug-artifact:art_2")).toBeNull();

    // 2. 定位来源任务与对应会话消息
    fireEvent.click(screen.getByTestId("im-library-locate-task-artifact:art_2"));
    expect(setImRightPanelTab).toHaveBeenCalledWith("tasks");
    expect(openTicketDetail).toHaveBeenCalledWith("bot_a", "tkt_report");

    fireEvent.click(screen.getByTestId("im-library-locate-msg-artifact:art_2"));
    expect(highlightMessageTemporarily).toHaveBeenCalledWith("msg_art_2");

    // 3. 标记验收后出现「已验收」徽标，且按状态/Bot筛选生效
    fireEvent.click(screen.getByTestId("im-library-accept-btn-artifact:art_2"));
    expect(screen.getAllByTestId("im-library-accepted-badge").length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByTestId("im-library-filter-toggle-btn"));
    fireEvent.change(screen.getByTestId("im-library-filter-bot"), {
      target: { value: "bot_b" }
    });
    expect(screen.getAllByTestId("im-library-chain-card")).toHaveLength(1);
    expect(screen.getByText("landing.tsx")).toBeTruthy();

    // 重置回全部并进入预览对比版本
    fireEvent.change(screen.getByTestId("im-library-filter-bot"), {
      target: { value: "all" }
    });
    useHarnessStore.setState({
      imLibraryPreviewArtifactId: "art_2",
      currentUser: {
        id: "usr_admin",
        email: "admin@example.com",
        displayName: "组织管理员",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-22T00:00:00.000Z"
      },
      orgRole: "org_admin"
    });
    rerender(
      <ImLibraryPanel
        activeSession={mockSession}
        isExpanded={false}
        onOpenForward={vi.fn()}
      />
    );

    // 4. 管理员可见默认折叠的调试路径详情，并支持版本对比
    expect(screen.getByTestId("im-library-admin-debug-path").textContent).toContain(
      "/work/task-9981/reports/monthly.md"
    );
    fireEvent.click(screen.getByTestId("im-library-compare-toggle-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("im-library-version-diff").textContent).toContain("旧指标：100");
      expect(screen.getByTestId("im-library-version-diff").textContent).toContain("新指标：150");
    });
  });
});
