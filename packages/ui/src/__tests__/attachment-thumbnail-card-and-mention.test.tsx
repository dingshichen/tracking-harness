// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AttachmentRef,
  SessionSummary,
  WorkspaceTreeNode
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import {
  parseComposerInlineSegments,
  removeAttachmentMentionFromText
} from "../components/composer/composer-inline-tokens.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  clearLocalMediaPreviewCache,
  registerLocalAttachmentMediaPreview
} from "../utils/local-media-preview-cache.js";
import {
  getComposerInputValue,
  registerUiWorkbenchHooks,
  setComposerInputValue
} from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

afterEach(() => {
  clearLocalMediaPreviewCache();
  useHarnessStore.setState({
    messages: [],
    pendingAttachments: [],
    filePreviewTarget: null,
    activeArtifactFile: null,
    imLibraryPreviewFile: null,
    composerText: ""
  });
});

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  const now = "2026-12-25T06:00:00.000Z";
  return {
    id: "sess-att-card-1",
    title: "附件缩略卡片测试会话",
    status: "idle",
    permissionMode: "auto",
    workspaceRoot: "/repo",
    lastSeq: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

function createMockClient(overrides?: {
  call?: ReturnType<typeof vi.fn>;
  uploadFile?: ReturnType<typeof vi.fn>;
}) {
  return {
    call:
      overrides?.call ??
      vi.fn(async (method: string) => {
        if (method === "workspace.searchFiles") {
          return { paths: ["/README.md", "/src/app.ts"], truncated: false };
        }
        return {};
      }),
    subscribe: vi.fn(() => () => {}),
    uploadFile: overrides?.uploadFile ?? vi.fn(),
    setBaseUrl: vi.fn(),
    getBaseUrl: () => "http://127.0.0.1:14310",
    getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/sess-att-card-1"
  } as never;
}

describe("附件缩略预览小卡片与全会话 @ 提及附件", () => {
  it("待发送区按图片、视频、其他文件分别渲染 72×72 语义缩略小卡片，且本地缓存视频可直接播放预览", async () => {
    const imgAtt: AttachmentRef = {
      id: "att-img-1",
      kind: "image",
      name: "hero.png",
      path: "/.tracking-harness/uploads/1798177549001_hero.png",
      mimeType: "image/png",
      sizeBytes: 1024
    };
    const vidAtt: AttachmentRef = {
      id: "att-vid-1",
      kind: "file",
      name: "demo-clip.mp4",
      path: "/.tracking-harness/uploads/1798177549002_demo-clip.mp4",
      mimeType: "video/mp4",
      sizeBytes: 4096
    };
    const mdAtt: AttachmentRef = {
      id: "att-md-1",
      kind: "file",
      name: "design.md",
      path: "/.tracking-harness/uploads/1798177549003_design.md",
      mimeType: "text/markdown",
      sizeBytes: 512
    };
    const pdfAtt: AttachmentRef = {
      id: "att-pdf-1",
      kind: "file",
      name: "spec.pdf",
      path: "/.tracking-harness/uploads/1798177549004_spec.pdf",
      mimeType: "application/pdf",
      sizeBytes: 8192
    };

    registerLocalAttachmentMediaPreview(imgAtt, {
      contentBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2XcAAAAASUVORK5CYII=",
      mimeType: "image/png"
    });
    registerLocalAttachmentMediaPreview(vidAtt, {
      file: new File([new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112])], "demo-clip.mp4", {
        type: "video/mp4"
      }),
      mimeType: "video/mp4"
    });

    const callSpy = vi.fn(async (method: string) => {
      if (method === "workspace.previewFile") {
        return {
          path: vidAtt.path,
          name: vidAtt.name,
          kind: "unsupported",
          mimeType: "video/mp4",
          sizeBytes: vidAtt.sizeBytes,
          reason: "暂不支持预览此文件类型。"
        };
      }
      return {};
    });

    useHarnessStore.setState({
      client: createMockClient({ call: callSpy }),
      init: vi.fn(async () => {}),
      connected: true,
      executionMode: "local-daemon",
      sessions: [makeSession()],
      activeSessionId: "sess-att-card-1",
      pendingAttachments: [imgAtt, vidAtt, mdAtt, pdfAtt]
    });

    render(<WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />);

    const bar = screen.getByTestId("composer-attachments-bar");
    const cards = within(bar).getAllByTestId("composer-attachment-card");
    expect(cards).toHaveLength(4);

    // 图片卡直接命中本地预览图渲染缩略图
    const imgCard = bar.querySelector(`[data-attachment-id="${imgAtt.id}"]`) as HTMLElement;
    expect(imgCard.getAttribute("data-attachment-media-kind")).toBe("image");
    expect(within(imgCard).getByTestId("chat-image-thumbnail")).toBeTruthy();

    // 视频卡标记为 video，且带有播放角标与 MP4 扩展名角标
    const vidCard = bar.querySelector(`[data-attachment-id="${vidAtt.id}"]`) as HTMLElement;
    expect(vidCard.getAttribute("data-attachment-media-kind")).toBe("video");
    expect(within(vidCard).getByTestId("chat-video-play-badge")).toBeTruthy();
    expect(within(vidCard).getByTestId("attachment-card-ext-badge").textContent).toBe("MP4");

    // Markdown 与 PDF 文件渲染各自语义色类与扩展名角标
    const mdCard = bar.querySelector(`[data-attachment-id="${mdAtt.id}"]`) as HTMLElement;
    expect(mdCard.getAttribute("data-attachment-tone")).toBe("markdown");
    expect(within(mdCard).getByTestId("attachment-card-ext-badge").textContent).toBe("MD");
    expect(within(mdCard).getByText("design.md")).toBeTruthy();

    const pdfCard = bar.querySelector(`[data-attachment-id="${pdfAtt.id}"]`) as HTMLElement;
    expect(pdfCard.getAttribute("data-attachment-tone")).toBe("pdf");
    expect(within(pdfCard).getByTestId("attachment-card-ext-badge").textContent).toBe("PDF");

    // 点击当次上传的视频卡片，预览弹窗直接渲染 <video> 播放器
    fireEvent.click(within(vidCard).getByTestId("composer-attachment-preview-btn"));
    const videoEl = await screen.findByTestId("file-preview-video");
    expect(videoEl.tagName.toLowerCase()).toBe("video");
    expect(videoEl.getAttribute("src")).toMatch(/^blob:/);
  });

  it("已发送用户消息统一渲染缩略预览小卡片，刷新/历史视频优雅降级为视频类型卡并保留转发与预览", async () => {
    const historyVideo: AttachmentRef = {
      id: "att-hist-vid",
      kind: "file",
      name: "meeting-rec.mp4",
      path: "/.tracking-harness/uploads/1798177549999_meeting-rec.mp4",
      mimeType: "video/mp4",
      sizeBytes: 2048
    };
    const historySheet: AttachmentRef = {
      id: "att-hist-xlsx",
      kind: "file",
      name: "q4-budget.xlsx",
      path: "/.tracking-harness/uploads/1798177549998_q4-budget.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sizeBytes: 4096
    };

    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.previewFile") {
        return {
          path: String(params?.path ?? ""),
          name: historyVideo.name,
          kind: "unsupported",
          mimeType: "video/mp4",
          sizeBytes: historyVideo.sizeBytes,
          reason: "暂不支持预览此文件类型。"
        };
      }
      return {};
    });

    useHarnessStore.setState({
      client: createMockClient({ call: callSpy }),
      init: vi.fn(async () => {}),
      connected: true,
      executionMode: "local-daemon",
      sessions: [makeSession()],
      activeSessionId: "sess-att-card-1",
      messages: [
        {
          id: "msg-user-1",
          role: "user",
          text: `请核对 @${historySheet.path} 和 @${historyVideo.path}`,
          createdAt: "2026-12-25T06:01:00.000Z",
          attachments: [historyVideo, historySheet],
          toolCalls: [],
          diffs: [],
          artifacts: []
        }
      ]
    });

    const { container } = render(
      <WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />
    );

    const msgAtts = screen.getByTestId("user-message-attachments");
    const vidCard = msgAtts.querySelector(`[data-attachment-id="${historyVideo.id}"]`) as HTMLElement;
    const sheetCard = msgAtts.querySelector(`[data-attachment-id="${historySheet.id}"]`) as HTMLElement;

    expect(vidCard.getAttribute("data-attachment-media-kind")).toBe("video");
    expect(vidCard.getAttribute("data-video-poster")).toBe("false");
    expect(within(vidCard).getByTestId("chat-video-fallback")).toBeTruthy();
    expect(within(vidCard).getByTestId("artifact-card-forward-btn")).toBeTruthy();

    expect(sheetCard.getAttribute("data-attachment-tone")).toBe("spreadsheet");
    expect(within(sheetCard).getByTestId("attachment-card-ext-badge").textContent).toBe("XLSX");

    // 已发送消息正文中 @<uploadPath> 映射显示为友好文件名芯片
    const chips = container.querySelectorAll('[data-inline-chip-attachment="true"]');
    expect(chips).toHaveLength(2);
    expect(chips[0]?.textContent).toContain("q4-budget.xlsx");
    expect(chips[1]?.textContent).toContain("meeting-rec.mp4");

    // 点击无本地缓存的历史视频卡片：打开右侧预览面板并给出不支持预览的中文降级提示与下载入口
    fireEvent.click(within(vidCard).getByTestId("chat-file-attachment"));
    await screen.findByTestId("file-preview-unsupported");
  });

  it("工作台会话输入 @ 时将当前附件置顶分组，选中插入友好芯片，移除上方卡片同步清理正文 @ 芯片", async () => {
    const att: AttachmentRef = {
      id: "att-design-md",
      kind: "file",
      name: "design.md",
      path: "/.tracking-harness/uploads/1798177549111_design.md",
      mimeType: "text/markdown",
      sizeBytes: 256
    };
    const tree: WorkspaceTreeNode[] = [
      { name: "README.md", path: "/README.md", kind: "file", size: 120 }
    ];

    useHarnessStore.setState({
      client: createMockClient(),
      init: vi.fn(async () => {}),
      connected: true,
      executionMode: "local-daemon",
      sessions: [makeSession()],
      activeSessionId: "sess-att-card-1",
      workspaceTree: tree,
      pendingAttachments: [att]
    });

    const { container } = render(
      <WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />
    );

    const input = screen.getByTestId("composer-input");
    setComposerInputValue(input, "请评审 @");

    const menu = await screen.findByTestId("file-mention-menu");
    expect(within(menu).getByTestId("at-menu-group-attachment").textContent).toBe("当前附件");
    expect(within(menu).getByTestId("at-menu-group-file").textContent).toBe("工作区文件");

    const attOption = within(menu).getByTestId(`at-attachment-option-${att.id}`);
    expect(attOption.textContent).toContain("design.md");
    fireEvent.click(attOption);

    await waitFor(() => {
      expect(getComposerInputValue(input)).toBe(`请评审 @${att.path} `);
    });

    // 输入框行内芯片展示友好文件名，而非带时间戳的上传路径
    const inlineChip = container.querySelector('[data-inline-chip-attachment="true"]');
    expect(inlineChip?.textContent).toContain("design.md");
    expect(inlineChip?.textContent).not.toContain("1798177549111_");

    // 仅删除正文中的芯片，不会移除上方待发送附件卡片
    const chipRemoveBtn = inlineChip?.querySelector('[data-inline-chip-remove="true"]') as HTMLElement;
    fireEvent.click(chipRemoveBtn);
    await waitFor(() => {
      expect(getComposerInputValue(input)).toBe("请评审 ");
    });
    expect(useHarnessStore.getState().pendingAttachments).toHaveLength(1);

    // 重新 @ 插入该附件，再点击上方卡片的 × 移除附件 -> 自动同步清理正文中的 @ 芯片
    setComposerInputValue(input, `先看 @${att.path} 再对比 @${att.path} 结论`);
    const removeCardBtn = screen.getByRole("button", { name: "移除附件 design.md" });
    fireEvent.click(removeCardBtn);

    await waitFor(() => {
      expect(useHarnessStore.getState().pendingAttachments).toHaveLength(0);
      expect(getComposerInputValue(input)).toBe("先看 再对比 结论");
    });
  });

  it("IM 群聊与 Bot 私聊中均支持输入 @ 提及待发送附件，并与群成员 @ 共存", async () => {
    const att: AttachmentRef = {
      id: "att-im-img",
      kind: "image",
      name: "ui-draft.png",
      path: "/.tracking-harness/uploads/1798177549222_ui-draft.png",
      mimeType: "image/png",
      sizeBytes: 2048
    };

    const groupSession = makeSession({
      id: "sess-group-1",
      kind: "group",
      title: "产品评审群",
      participants: [
        { type: "user", id: "user-self", name: "我自己" },
        { type: "bot", id: "bot-1", name: "设计助手" }
      ]
    });

    useHarnessStore.setState({
      client: createMockClient(),
      init: vi.fn(async () => {}),
      connected: true,
      executionMode: "cloud",
      currentUser: {
        id: "user-self",
        email: "self@example.com",
        displayName: "我自己",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-25T06:00:00.000Z"
      },
      sessions: [groupSession],
      activeSessionId: groupSession.id,
      pendingAttachments: [att]
    });

    const { rerender } = render(
      <WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />
    );

    const input = screen.getByTestId("composer-input");
    setComposerInputValue(input, "@");

    const groupMenu = await screen.findByTestId("group-mention-menu");
    expect(within(groupMenu).getByTestId("at-menu-group-attachment").textContent).toBe("当前附件");
    expect(within(groupMenu).getByTestId("at-menu-group-member").textContent).toBe("成员");
    expect(within(groupMenu).getByTestId(`at-attachment-option-${att.id}`)).toBeTruthy();
    expect(within(groupMenu).getByTestId("group-mention-option-设计助手")).toBeTruthy();

    // 切换到 Bot 私聊：同样支持 @ 提及当前待发送附件
    const botDmSession = makeSession({
      id: "sess-bot-dm-1",
      kind: "bot_dm",
      botId: "bot-1",
      title: "设计助手"
    });
    act(() => {
      useHarnessStore.setState({
        sessions: [groupSession, botDmSession],
        activeSessionId: botDmSession.id,
        pendingAttachments: [att]
      });
    });
    rerender(<WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />);

    setComposerInputValue(screen.getByTestId("composer-input"), "帮我看看 @");
    const dmMenu = await screen.findByTestId("file-mention-menu");
    expect(within(dmMenu).getByTestId(`at-attachment-option-${att.id}`)).toBeTruthy();
  });

  it("parseComposerInlineSegments 与 removeAttachmentMentionFromText 准确处理多附件、群聊混合提及与前缀防误伤", () => {
    const attA: AttachmentRef = {
      id: "a1",
      kind: "image",
      name: "shot.png",
      path: "/.tracking-harness/uploads/1798177549000_shot.png",
      mimeType: "image/png"
    };
    const attB: AttachmentRef = {
      id: "a2",
      kind: "file",
      name: "shot.png.bak",
      path: "/.tracking-harness/uploads/1798177549000_shot.png.bak",
      mimeType: "text/plain"
    };

    const text = `@设计助手 请对比 @${attA.path} 和 @${attB.path} 的差异`;
    const segs = parseComposerInlineSegments(text, {
      mode: "display",
      isCloudImSession: true,
      isGroupChatSession: true,
      participantNames: ["设计助手"],
      attachments: [attA, attB]
    });

    expect(segs.filter((s) => s.type === "mention")).toHaveLength(1);
    const fileSegs = segs.filter((s) => s.type === "file");
    expect(fileSegs).toHaveLength(2);
    expect(fileSegs[0]?.type === "file" && fileSegs[0].name).toBe("shot.png");
    expect(fileSegs[1]?.type === "file" && fileSegs[1].name).toBe("shot.png.bak");

    // 删除 attA 绝不误伤前缀相同的 attB
    const removed = removeAttachmentMentionFromText(text, attA.path);
    expect(removed.removedCount).toBe(1);
    expect(removed.nextText).toBe(`@设计助手 请对比 和 @${attB.path} 的差异`);
  });
});
