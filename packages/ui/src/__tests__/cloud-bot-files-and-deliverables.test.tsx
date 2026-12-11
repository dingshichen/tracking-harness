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
import { type SessionSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { BotGroupRightPanel } from "../components/BotGroupRightPanel.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { defaultBridge, baseSettings, registerCloudBotWorkbenchHooks } from "./helpers/cloud-bot-workbench-helpers.js";

registerCloudBotWorkbenchHooks();

describe("cloud bot unified file/attachment cards, library sync & final deliverables UI", () => {
  it("unifies chat artifact/file/attachment cards across workbench/bot/group/user_dm, previews in right pane without modal, and forwards cross-session (#362)", async () => {
    const samplePngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
    const origState = useHarnessStore.getState();
    const origClient = origState.client;
    const origCcClient = origState.controlCenterClient;
    const origOpenShareModal = origState.openShareModal;
    const origSelectSession = origState.selectSession;
    const origRefreshSessions = origState.refreshSessions;

    const botUi: SessionSummary = {
      id: "sess_bot_ui_362",
      title: "研发 Bot",
      kind: "bot_dm",
      botId: "bot_362",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 6,
      createdAt: "2026-12-05T08:00:00.000Z",
      updatedAt: "2026-12-05T10:00:00.000Z"
    };
    const groupSess: SessionSummary = {
      id: "sess_group_362",
      title: "方案评审群",
      kind: "group",
      participants: [
        { type: "user", id: "usr_self_362", name: "丁先生" },
        { type: "bot", id: "bot_362", name: "研发 Bot" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 3,
      createdAt: "2026-12-05T08:30:00.000Z",
      updatedAt: "2026-12-05T09:50:00.000Z"
    };
    const userDmSess: SessionSummary = {
      id: "sess_udm_362",
      title: "余记者",
      kind: "user_dm",
      participants: [
        { type: "user", id: "usr_self_362", name: "丁先生" },
        { type: "user", id: "usr_yu_362", name: "余记者" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-05T09:00:00.000Z",
      updatedAt: "2026-12-05T09:40:00.000Z"
    };
    const directSess: SessionSummary = {
      id: "sess_direct_362",
      title: "架构分析工作台",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 4,
      createdAt: "2026-12-05T07:00:00.000Z",
      updatedAt: "2026-12-05T09:30:00.000Z"
    };
    const newCreatedSess: SessionSummary = {
      id: "sess_new_fwd_362",
      title: "design-brief.md",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 1,
      createdAt: "2026-12-05T10:10:00.000Z",
      updatedAt: "2026-12-05T10:10:00.000Z"
    };

    const userAtt = {
      id: "att_user_img_362",
      kind: "image" as const,
      name: "wireframe.png",
      path: "/chat-attachments/att_user_img_362-wireframe.png",
      mimeType: "image/png",
      sizeBytes: 2048
    };
    const botAtt = {
      id: "att_bot_doc_362",
      kind: "file" as const,
      name: "bot-summary.md",
      path: "/work/bot-summary.md",
      mimeType: "text/markdown",
      sizeBytes: 1536
    };
    const artifact1 = {
      artifactId: "art_362_1",
      title: "架构设计",
      kind: "markdown" as const,
      content: "# 架构设计 v1\n正文内容",
      version: 1,
      createdAt: "2026-12-05T10:00:00.000Z",
      filePath: "/work/arch.md"
    };
    const artifact2 = {
      artifactId: "art_362_2",
      title: "接口清单",
      kind: "markdown" as const,
      content: "# 接口清单",
      version: 1,
      createdAt: "2026-12-05T10:00:01.000Z",
      filePath: "/work/apis.md"
    };
    const artifact3 = {
      artifactId: "art_362_3",
      title: "风险评估",
      kind: "markdown" as const,
      content: "# 风险评估",
      version: 1,
      createdAt: "2026-12-05T10:00:02.000Z",
      filePath: "/work/risks.md"
    };
    const directFileAtt = {
      id: "att_direct_md_362",
      kind: "file" as const,
      name: "direct-spec.md",
      path: "/docs/direct-spec.md",
      mimeType: "text/markdown",
      sizeBytes: 1024
    };

    const botProducedFiles = [
      {
        fileId: "file_362_report",
        path: "/work/report.md",
        name: "report.md",
        category: "file" as const,
        mimeType: "text/markdown",
        sizeBytes: 1200,
        createdAt: "2026-12-05T10:00:01.000Z"
      },
      {
        fileId: "file_362_bot_att",
        path: botAtt.path,
        name: botAtt.name,
        category: "file" as const,
        mimeType: "text/markdown",
        sizeBytes: 1536,
        createdAt: "2026-12-05T10:00:02.000Z"
      },
      {
        fileId: "file_362_user_att",
        path: userAtt.path,
        name: userAtt.name,
        category: "file" as const,
        mimeType: "image/png",
        sizeBytes: 2048,
        createdAt: "2026-12-05T09:59:00.000Z"
      }
    ];

    const sentRecords: Array<{ sessionId: string; attachments: unknown[] }> = [];
    const openShareModalSpy = vi.fn();

    const makeBotMessages = () => [
      {
        id: "msg_user_362",
        role: "user" as const,
        text: "请帮我基于线框图输出 3 份文档",
        attachments: [userAtt],
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-05T09:59:00.000Z",
        isStreaming: false
      },
      {
        id: "msg_bot_362",
        role: "assistant" as const,
        text: "已输出全部文档和报告：",
        attachments: [botAtt],
        producedFiles: [botProducedFiles[0]!],
        artifacts: [artifact1, artifact2, artifact3],
        toolCalls: [
          {
            toolCallId: "tc_362",
            toolName: "write_file",
            category: "file" as const,
            args: { path: "/work/report.md" },
            status: "complete" as const,
            result: "ok",
            startedAt: "2026-12-05T10:00:00.000Z"
          }
        ],
        diffs: [
          {
            diffId: "diff_hidden_in_im",
            filePath: "/work/report.md",
            patch: "@@ -0,0 +1,1 @@\n+ hello",
            additions: 1,
            deletions: 0,
            timestamp: "2026-12-05T10:00:01.000Z"
          }
        ],
        createdAt: "2026-12-05T10:00:03.000Z",
        isStreaming: false
      }
    ];

    const makeDirectMessages = () => [
      {
        id: "msg_direct_user_362",
        role: "user" as const,
        text: "核对文档",
        attachments: [directFileAtt],
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-05T09:29:00.000Z",
        isStreaming: false
      },
      {
        id: "msg_direct_ast_362",
        role: "assistant" as const,
        text: "完成输出",
        artifacts: [artifact1, artifact2, artifact3],
        toolCalls: [
          {
            toolCallId: "tc_direct_write_362",
            toolName: "write_file",
            category: "file" as const,
            args: { file_path: "/work/written-by-tool.md", delivery_role: "final" },
            status: "complete" as const,
            result: "wrote /work/written-by-tool.md",
            startedAt: "2026-12-05T09:29:30.000Z"
          }
        ],
        diffs: [],
        createdAt: "2026-12-05T09:30:00.000Z",
        isStreaming: false
      }
    ];

    let targetDirectMessages: ReturnType<typeof makeDirectMessages> = [];

    const clientMock = {
      call: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
        if (method === "session.list") {
          return [botUi, groupSess, userDmSess, directSess];
        }
        if (method === "workspace.previewFile") {
          const p = String(params.path ?? "");
          if (p.endsWith(".png")) {
            return {
              path: p,
              name: "wireframe.png",
              kind: "image",
              mimeType: "image/png",
              sizeBytes: 2048,
              contentBase64: samplePngBase64
            };
          }
          return {
            path: p,
            name: p.split("/").pop() || "doc.md",
            kind: "text",
            mimeType: "text/markdown",
            sizeBytes: 1200,
            textContent: `# 预览文件 ${p}\n详细正文`
          };
        }
        if (method === "workspace.readFile") {
          return {
            path: String(params.path ?? ""),
            content: Buffer.from("# forwarded content", "utf8").toString("base64"),
            contentBase64: Buffer.from("# forwarded content", "utf8").toString("base64"),
            mimeType: "text/markdown",
            encoding: "base64"
          };
        }
        if (method === "session.create") {
          if (params.kind === "user_dm") {
            return userDmSess;
          }
          if (params.kind === "bot_dm") {
            return botUi;
          }
          return newCreatedSess;
        }
        if (method === "session.send") {
          const sid = String(params.sessionId ?? "");
          const atts = (params.attachments as Array<Record<string, unknown>>) ?? [];
          sentRecords.push({ sessionId: sid, attachments: atts });
          if (sid === newCreatedSess.id && atts.length > 0) {
            targetDirectMessages = [
              {
                id: "msg_forwarded_new_362",
                role: "user",
                text: "",
                attachments: atts as never,
                toolCalls: [],
                diffs: [],
                artifacts: [],
                createdAt: "2026-12-05T10:10:01.000Z",
                isStreaming: false
              }
            ];
          }
          return { accepted: true };
        }
        return {};
      }),
      readWorkspaceFileBinary: vi.fn(async (input: { path: string }) => ({
        path: input.path,
        name: input.path.split("/").pop() || "file.md",
        contentBase64:
          input.path.endsWith(".png")
            ? samplePngBase64
            : Buffer.from("# binary file", "utf8").toString("base64"),
        mimeType: input.path.endsWith(".png") ? "image/png" : "text/markdown",
        sizeBytes: 1200
      })),
      uploadFile: vi.fn(async (input: { name: string; mimeType?: string }) => ({
        id: `att_fwd_${Date.now()}_${Math.random()}`,
        kind: input.mimeType?.startsWith("image/") ? ("image" as const) : ("file" as const),
        name: input.name,
        path: `/chat-attachments/fwd-${input.name}`,
        mimeType: input.mimeType ?? "text/markdown",
        sizeBytes: 512
      }))
    };

    const listOrgMembersPaginatedSpy = vi.fn(async () => ({
      items: [{ userId: "usr_yu_362", displayName: "余记者" }],
      total: 1
    }));

    const selectSessionMock = vi.fn(async (sessionId: string) => {
      if (sessionId === botUi.id) {
        useHarnessStore.setState({
          activeSessionId: botUi.id,
          messages: makeBotMessages(),
          artifacts: [artifact1, artifact2, artifact3],
          sessionLibraryFiles: botProducedFiles,
          sessionLibrarySessionId: botUi.id,
          imLibraryPreviewFile: null,
          imLibraryPreviewArtifactId: null,
          activeArtifactId: null,
          activeArtifactFile: null
        });
      } else if (sessionId === directSess.id) {
        useHarnessStore.setState({
          activeSessionId: directSess.id,
          messages: makeDirectMessages(),
          artifacts: [artifact1, artifact2, artifact3],
          activeArtifactId: null,
          activeArtifactFile: null
        });
      } else if (sessionId === newCreatedSess.id) {
        useHarnessStore.setState({
          activeSessionId: newCreatedSess.id,
          messages: targetDirectMessages,
          artifacts: [],
          activeArtifactId: null,
          activeArtifactFile: null
        });
      } else {
        useHarnessStore.setState({
          activeSessionId: sessionId,
          messages: makeBotMessages(),
          artifacts: [artifact1, artifact2, artifact3],
          sessionLibraryFiles: botProducedFiles,
          sessionLibrarySessionId: sessionId,
          imLibraryPreviewFile: null,
          imLibraryPreviewArtifactId: null
        });
      }
    });

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "usr_self_362",
        email: "ding@test.local",
        displayName: "丁先生",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      client: clientMock as unknown as typeof origClient,
      controlCenterClient: Object.assign(
        Object.create(Object.getPrototypeOf(origCcClient)),
        origCcClient,
        { listOrgMembersPaginated: listOrgMembersPaginatedSpy }
      ) as typeof origCcClient,
      sessions: [botUi, groupSess, userDmSess, directSess],
      activeSessionId: botUi.id,
      rightInspectorOpen: false,
      imRightPanelTab: "details",
      messages: makeBotMessages(),
      artifacts: [artifact1, artifact2, artifact3],
      sessionLibraryFiles: botProducedFiles,
      sessionLibrarySessionId: botUi.id,
      imLibraryPreviewFile: null,
      imLibraryPreviewArtifactId: null,
      activeArtifactId: null,
      activeArtifactFile: null,
      bots: [
        {
          id: "bot_362",
          name: "研发 Bot",
          dmSessionId: botUi.id,
          isOwner: true,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z"
        }
      ],
      orgMembers: [
        { userId: "usr_self_362", displayName: "丁先生" },
        { userId: "usr_yu_362", displayName: "余记者" }
      ],
      settings: baseSettings,
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      openShareModal: openShareModalSpy,
      selectSession: selectSessionMock,
      refreshSessions: vi.fn(async () => {})
    });

    try {
      render(<WorkbenchLayout platformBridge={defaultBridge} />);

      // 1. bot_dm 会话：用户附件、Bot 附件、全部 3 个 emit_artifact（无截断、无 (vN)）与产出文件均渲染为统一卡片；工具行保留极简浅灰且 Diff 不出现
      await waitFor(() => {
        expect(screen.getAllByTestId("chat-artifact-card").length).toBeGreaterThanOrEqual(6);
      });
      const titles = screen.getAllByTestId("chat-artifact-card-title").map((el) => el.textContent);
      expect(titles).toContain("wireframe.png");
      expect(titles).toContain("bot-summary.md");
      expect(titles).toContain("report.md");
      expect(titles).toContain("架构设计");
      expect(titles).toContain("接口清单");
      expect(titles).toContain("风险评估");
      expect(titles.some((t) => /\(v\d+\)/.test(t ?? ""))).toBe(false);
      await waitFor(() => {
        expect(screen.getByTestId("chat-image-thumbnail")).toBeTruthy();
      });
      expect(screen.queryByTestId("right-inspector")).toBeNull();
      expect(document.querySelector('[data-pill-kind="diff"]')).toBeNull();
      expect(screen.getByTestId("agent-activity-bar")).toBeTruthy();

      // 2. 右侧栏折叠时点击卡片 -> 自动展开 BotGroupRightPanel 资料库预览，绝不弹 FilePreviewModal
      const archBtn = screen.getByRole("button", { name: "预览 架构设计" });
      fireEvent.click(archBtn);
      await waitFor(() => {
        expect(useHarnessStore.getState().rightInspectorOpen).toBe(true);
        expect(screen.getByTestId("im-right-panel")).toBeTruthy();
        expect(screen.getByTestId("im-library-artifact-preview")).toBeTruthy();
      });
      expect(screen.queryByTestId("file-preview-modal")).toBeNull();

      // 3. 从 IM 预览顶部转发至群聊 & 从资料库列表转发至通讯录成员（保持当前会话并提示 Toast，不触发 OrgShareModal）
      fireEvent.click(screen.getByTestId("im-library-preview-forward-btn"));
      const pop1 = await screen.findByTestId("forward-artifact-popover");
      fireEvent.click(within(pop1).getByTestId(`forward-target-group-${groupSess.id}`));
      await waitFor(() => {
        expect(sentRecords.some((r) => r.sessionId === groupSess.id)).toBe(true);
        expect(useHarnessStore.getState().toastMessage?.text).toBe("已转发至 方案评审群");
      });
      expect(useHarnessStore.getState().activeSessionId).toBe(botUi.id);

      // 切回资料库列表并点击单个资料的转发图标 -> 转发给余记者 (user_dm)
      fireEvent.click(screen.getByTestId("im-library-preview-back-btn"));
      const libFwdBtns = await screen.findAllByTestId("im-library-item-forward-btn");
      fireEvent.click(libFwdBtns[0]!);
      const pop2 = await screen.findByTestId("forward-artifact-popover");
      await waitFor(() => {
        expect(within(pop2).getByTestId("forward-target-user-usr_yu_362")).toBeTruthy();
      });
      fireEvent.click(within(pop2).getByTestId("forward-target-user-usr_yu_362"));
      await waitFor(() => {
        expect(sentRecords.some((r) => r.sessionId === userDmSess.id)).toBe(true);
        expect(useHarnessStore.getState().toastMessage?.text).toBe("已转发至 余记者");
      });

      // 4. 切换到 group 与 user_dm 会话并点击卡片 -> 同样右侧预览且不弹 Modal
      await act(async () => {
        useHarnessStore.setState({ rightInspectorOpen: false });
        await useHarnessStore.getState().selectSession(groupSess.id, false);
      });
      fireEvent.click(screen.getAllByRole("button", { name: "预览 接口清单" })[0]!);
      await waitFor(() => {
        expect(useHarnessStore.getState().rightInspectorOpen).toBe(true);
        expect(screen.getByTestId("im-library-artifact-preview")).toBeTruthy();
      });
      expect(screen.queryByTestId("file-preview-modal")).toBeNull();

      await act(async () => {
        useHarnessStore.setState({ rightInspectorOpen: false });
        await useHarnessStore.getState().selectSession(userDmSess.id, false);
      });
      fireEvent.click(screen.getAllByRole("button", { name: "预览图片 wireframe.png" })[0]!);
      await waitFor(() => {
        expect(useHarnessStore.getState().rightInspectorOpen).toBe(true);
        expect(screen.getByTestId("im-library-file-preview")).toBeTruthy();
      });
      expect(screen.queryByTestId("file-preview-modal")).toBeNull();

      // 5. 切换到工作台 direct 会话：write_file 写出文件与用户附件及 3 个 emit_artifact 均渲染为卡片；点击卡片在右侧 ArtifactsPane 预览且不弹 Modal
      await act(async () => {
        useHarnessStore.setState({ rightInspectorOpen: false });
        await useHarnessStore.getState().selectSession(directSess.id, false);
      });
      const directTitles = screen.getAllByTestId("chat-artifact-card-title").map((el) => el.textContent);
      expect(directTitles).toContain("direct-spec.md");
      expect(directTitles).toContain("written-by-tool.md");
      expect(directTitles).toContain("架构设计");
      expect(directTitles).toContain("接口清单");
      expect(directTitles).toContain("风险评估");

      fireEvent.click(screen.getByRole("button", { name: "预览 架构设计" }));
      await waitFor(() => {
        expect(screen.getByTestId("artifacts-preview-body")).toBeTruthy();
      });
      expect(screen.queryByTestId("file-preview-modal")).toBeNull();

      // 也支持在工作台打开普通附件卡片到右侧 ArtifactsPane，再转发到已有对话与「新对话」
      fireEvent.click(screen.getByRole("button", { name: "预览附件 direct-spec.md" }));
      await waitFor(() => {
        expect(screen.getByTestId("artifacts-file-pane")).toBeTruthy();
      });
      expect(screen.queryByTestId("file-preview-modal")).toBeNull();

      // 从 ArtifactsPane 顶部先转发至已有对话（保留当前会话并弹出克制 Toast），再转发至「新对话」（自动切入新建对话）
      fireEvent.click(screen.getByTestId("artifact-forward-btn"));
      const popExisting = await screen.findByTestId("forward-artifact-popover");
      fireEvent.click(within(popExisting).getByTestId(`forward-target-session-${directSess.id}`));
      await waitFor(() => {
        expect(sentRecords.some((r) => r.sessionId === directSess.id)).toBe(true);
        expect(useHarnessStore.getState().toastMessage?.text).toBe("已转发至 架构分析工作台");
      });
      expect(useHarnessStore.getState().activeSessionId).toBe(directSess.id);

      fireEvent.click(screen.getByTestId("artifact-forward-btn"));
      const pop3 = await screen.findByTestId("forward-artifact-popover");
      fireEvent.click(within(pop3).getByTestId("forward-target-new-chat"));
      await waitFor(() => {
        expect(useHarnessStore.getState().activeSessionId).toBe(newCreatedSess.id);
        expect(screen.getByTestId("chat-artifact-card-title").textContent).toBe("direct-spec.md");
      });

      // 从对话卡片的转发图标直接转发至 Bot
      fireEvent.click(screen.getAllByTestId("artifact-card-forward-btn")[0]!);
      const pop4 = await screen.findByTestId("forward-artifact-popover");
      fireEvent.click(within(pop4).getByTestId("forward-target-bot-bot_362"));
      await waitFor(() => {
        expect(sentRecords.some((r) => r.sessionId === botUi.id)).toBe(true);
        expect(useHarnessStore.getState().toastMessage?.text).toBe("已转发至 研发 Bot");
      });

      expect(openShareModalSpy).not.toHaveBeenCalled();
    } finally {
      useHarnessStore.setState({
        client: origClient,
        controlCenterClient: origCcClient,
        openShareModal: origOpenShareModal,
        selectSession: origSelectSession,
        refreshSessions: origRefreshSessions,
        messages: [],
        activeArtifactId: null,
        activeArtifactFile: null,
        imLibraryPreviewFile: null,
        imLibraryPreviewArtifactId: null,
        artifacts: [],
        sessionLibraryFiles: [],
        sessionLibrarySessionId: null
      });
    }
  });

  it("adds user-uploaded attachments in group and bot_dm sessions into right library panel on live message.user (#386)", async () => {
    const groupSess: SessionSummary = {
      id: "sess_grp_386",
      title: "资料库实时群",
      kind: "group",
      participants: [
        { type: "user", id: "u_self", name: "测试用户" },
        { type: "bot", id: "bot_386", name: "辅助助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-06T08:00:00.000Z",
      updatedAt: "2026-12-06T08:00:00.000Z"
    };
    const botDmSess: SessionSummary = {
      id: "sess_bot_386",
      title: "辅助助手",
      kind: "bot_dm",
      botId: "bot_386",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-06T08:00:00.000Z",
      updatedAt: "2026-12-06T08:00:00.000Z"
    };

    const callMock = vi.fn(async (method: string) => {
      if (method === "session.get") {
        return {
          session: groupSess,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          tickets: [],
          pendingAttentions: [],
          libraryFiles: [],
          hasMoreEvents: false
        };
      }
      if (method === "workspace.previewFile") {
        return {
          path: "/chat-attachments/att_grp_386/plan.md",
          name: "plan.md",
          kind: "text",
          mimeType: "text/markdown",
          sizeBytes: 32,
          textContent: "# 群附件内容"
        };
      }
      return {};
    });

    try {
      useHarnessStore.setState({
        executionMode: "cloud",
        authStatus: "authenticated",
        client: { call: callMock } as never,
        sessions: [groupSess, botDmSess],
        activeSessionId: groupSess.id,
        lastSeenSeq: 0,
        rightInspectorOpen: true,
        imRightPanelTab: "library",
        sessionLibraryFiles: [],
        sessionLibrarySessionId: groupSess.id,
        messages: [],
        artifacts: [],
        bots: [
          {
            id: "bot_386",
            name: "辅助助手",
            instructions: "",
            dmSessionId: botDmSess.id,
            isOwner: true,
            status: "idle"
          } as never
        ]
      });

      render(<BotGroupRightPanel platformBridge={defaultBridge} />);

      act(() => {
        useHarnessStore.getState().applyEventEnvelope({
          seq: 2,
          sessionId: groupSess.id,
          runId: "run_grp_386",
          timestamp: "2026-12-06T08:01:00.000Z",
          event: {
            type: "message.user",
            messageId: "msg_grp_386",
            content: "上传群附件",
            attachments: [
              {
                id: "att_grp_386",
                kind: "file",
                name: "plan.md",
                path: "/chat-attachments/att_grp_386/plan.md",
                mimeType: "text/markdown",
                sizeBytes: 32
              }
            ]
          }
        });
      });

      const libPanel = await screen.findByTestId("im-library-list");
      expect(libPanel.textContent).toContain("plan.md");
      expect(libPanel.textContent).not.toContain("/chat-attachments/");

      fireEvent.click(within(libPanel).getByText("plan.md"));
      expect(await screen.findByTestId("im-library-file-preview")).toBeTruthy();

      act(() => {
        useHarnessStore.setState({
          activeSessionId: botDmSess.id,
          lastSeenSeq: 0,
          sessionLibraryFiles: [],
          sessionLibrarySessionId: botDmSess.id,
          imLibraryPreviewFile: null
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 2,
          sessionId: botDmSess.id,
          runId: "run_bot_386",
          timestamp: "2026-12-06T08:02:00.000Z",
          event: {
            type: "message.user",
            messageId: "msg_bot_386",
            content: "上传私聊附件",
            attachments: [
              {
                id: "att_bot_386",
                kind: "file",
                name: "brief.txt",
                path: "/.tracking-harness/uploads/173000_brief.txt",
                mimeType: "text/plain",
                sizeBytes: 18
              }
            ]
          }
        });
      });

      const dmLibPanel = await screen.findByTestId("im-library-list");
      expect(dmLibPanel.textContent).toContain("brief.txt");
      expect(dmLibPanel.textContent).not.toContain(".tracking-harness/uploads");
    } finally {
      useHarnessStore.setState({
        executionMode: "local-daemon",
        authStatus: "unauthenticated",
        client: undefined,
        sessions: [],
        activeSessionId: null,
        lastSeenSeq: 0,
        rightInspectorOpen: false,
        sessionLibraryFiles: [],
        sessionLibrarySessionId: null,
        imLibraryPreviewFile: null,
        messages: [],
        artifacts: [],
        bots: []
      });
    }
  });

  it("surfaces only final deliverables without draft flicker or extra toggles across workbench, bot_dm, and group (#388)", async () => {
    const origClient = useHarnessStore.getState().client;
    const directSess: SessionSummary = {
      id: "sess_wb_388",
      title: "工作台终稿测试",
      kind: "direct",
      status: "running",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-06T09:00:00.000Z",
      updatedAt: "2026-12-06T09:00:00.000Z"
    };
    const botDmSess: SessionSummary = {
      id: "sess_bot_388",
      title: "终稿助手",
      kind: "bot_dm",
      botId: "bot_388",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-06T09:00:00.000Z",
      updatedAt: "2026-12-06T09:00:00.000Z"
    };
    const groupSess: SessionSummary = {
      id: "sess_grp_388",
      title: "终稿协同群",
      kind: "group",
      botId: "bot_388",
      participants: [
        { type: "user", id: "usr_self_388", name: "丁先生" },
        { type: "bot", id: "bot_388", name: "终稿助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-06T09:00:00.000Z",
      updatedAt: "2026-12-06T09:00:00.000Z"
    };

    const userAtt = {
      id: "att_user_388",
      kind: "file" as const,
      name: "draft-user-upload.md",
      path: "/.tracking-harness/uploads/draft-user-upload.md",
      mimeType: "text/markdown",
      sizeBytes: 120
    };

    const clientMock = {
      call: vi.fn(async () => ({}))
    };

    const defaultBridge = createBrowserPlatformBridge();

    const assertNoForbiddenCopy = () => {
      const bodyText = document.body.textContent ?? "";
      for (const forbidden of [
        "中间产物",
        "中间文件",
        "中间稿",
        "已隐藏中间稿",
        "可在资料库查看",
        "显示中间产物"
      ]) {
        expect(bodyText).not.toContain(forbidden);
      }
    };

    try {
      useHarnessStore.setState({
        executionMode: "cloud",
        authStatus: "authenticated",
        currentUser: {
          id: "usr_self_388",
          email: "ding@test.local",
          displayName: "丁先生",
          platformRole: "user",
          status: "active",
          createdAt: "2026-12-06T00:00:00.000Z"
        },
        client: clientMock as unknown as typeof origClient,
        sessions: [directSess, botDmSess, groupSess],
        activeSessionId: directSess.id,
        activeSessionStatus: "running",
        rightInspectorOpen: false,
        activeArtifactId: null,
        activeArtifactFile: null,
        openPanels: [],
        artifacts: [],
        sessionLibraryFiles: [],
        sessionLibrarySessionId: null,
        bots: [
          {
            id: "bot_388",
            name: "终稿助手",
            dmSessionId: botDmSess.id,
            isOwner: true,
            createdAt: "2026-12-06T00:00:00.000Z",
            updatedAt: "2026-12-06T00:00:00.000Z"
          }
        ],
        messages: [
          {
            id: "msg_u_wb_388",
            role: "user",
            text: "请输出正式交付报告和看板",
            attachments: [userAtt],
            toolCalls: [],
            diffs: [],
            artifacts: [],
            createdAt: "2026-12-06T09:00:00.000Z",
            isStreaming: false,
            seq: 1
          },
          {
            id: "msg_a_wb_388",
            role: "assistant",
            text: "",
            toolCalls: [],
            diffs: [],
            artifacts: [],
            createdAt: "2026-12-06T09:00:01.000Z",
            isStreaming: true,
            seq: 2
          }
        ],
        lastSeenSeq: 2
      });

      render(<WorkbenchLayout platformBridge={defaultBridge} />);

      // 1. 工作台回合进行中收到名为 final-lookalike.md 的 intermediate 文件与 intermediate artifact：零闪烁，不弹右侧预览
      act(() => {
        useHarnessStore.getState().applyEventEnvelope({
          seq: 3,
          sessionId: directSess.id,
          runId: "run_wb_388",
          timestamp: "2026-12-06T09:00:02.000Z",
          event: {
            type: "file.produced",
            file: {
              fileId: "f_wb_scratch",
              path: "/final-lookalike.md",
              name: "final-lookalike.md",
              category: "page",
              deliveryRole: "intermediate",
              deliverableId: "deliv_wb_scratch",
              source: "bot_produced",
              createdAt: "2026-12-06T09:00:02.000Z"
            }
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 4,
          sessionId: directSess.id,
          runId: "run_wb_388",
          timestamp: "2026-12-06T09:00:03.000Z",
          event: {
            type: "artifact.emitted",
            artifact: {
              artifactId: "art_wb_scratch",
              title: "final-artifact-scratch",
              kind: "markdown",
              content: "scratch",
              version: 1,
              deliveryRole: "intermediate",
              deliverableId: "deliv_wb_scratch_art",
              createdAt: "2026-12-06T09:00:03.000Z"
            }
          }
        });
      });

      // 用户附件原样展示，中间文件绝不闪出卡片，也不弹 ArtifactsPane
      expect(screen.queryByRole("button", { name: /final-lookalike\.md/ })).toBeNull();
      expect(screen.queryByRole("button", { name: /final-artifact-scratch/ })).toBeNull();
      expect(screen.queryByTestId("artifact-pane-header")).toBeNull();
      expect(screen.getByText("draft-user-upload.md")).toBeTruthy();

      // 2. 同回合产出两份不同 deliverableId 终稿，随后修订同 deliverableId（改名+改标题），原 DOM 节点就地更新
      act(() => {
        useHarnessStore.getState().applyEventEnvelope({
          seq: 5,
          sessionId: directSess.id,
          runId: "run_wb_388",
          timestamp: "2026-12-06T09:00:04.000Z",
          event: {
            type: "file.produced",
            file: {
              fileId: "f_wb_v1",
              path: "/tmp-draft-name.md",
              name: "tmp-draft-name.md",
              category: "page",
              deliveryRole: "final",
              deliverableId: "deliv_wb_report",
              source: "bot_produced",
              createdAt: "2026-12-06T09:00:04.000Z"
            }
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 6,
          sessionId: directSess.id,
          runId: "run_wb_388",
          timestamp: "2026-12-06T09:00:05.000Z",
          event: {
            type: "artifact.emitted",
            artifact: {
              artifactId: "art_wb_v1",
              title: "看板 v1",
              kind: "html",
              content: "<h1>v1</h1>",
              version: 1,
              deliveryRole: "final",
              deliverableId: "deliv_wb_board",
              createdAt: "2026-12-06T09:00:05.000Z"
            }
          }
        });
      });

      const timelineArtifacts = screen.getByTestId("assistant-message-artifacts");
      const fileCardBefore = within(timelineArtifacts)
        .getByText("tmp-draft-name.md")
        .closest('[data-testid="chat-artifact-card"]');
      const boardCardBefore = within(timelineArtifacts)
        .getByText("看板 v1")
        .closest('[data-testid="chat-artifact-card"]');
      expect(fileCardBefore).toBeTruthy();
      expect(boardCardBefore).toBeTruthy();

      act(() => {
        useHarnessStore.getState().applyEventEnvelope({
          seq: 7,
          sessionId: directSess.id,
          runId: "run_wb_388",
          timestamp: "2026-12-06T09:00:06.000Z",
          event: {
            type: "file.produced",
            file: {
              fileId: "f_wb_v2",
              path: "/q4-final-report.md",
              name: "q4-final-report.md",
              category: "page",
              deliveryRole: "final",
              deliverableId: "deliv_wb_report",
              source: "bot_produced",
              createdAt: "2026-12-06T09:00:06.000Z"
            }
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 8,
          sessionId: directSess.id,
          runId: "run_wb_388",
          timestamp: "2026-12-06T09:00:07.000Z",
          event: {
            type: "artifact.emitted",
            artifact: {
              artifactId: "art_wb_v2",
              title: "项目终稿看板",
              kind: "html",
              content: "<h1>final</h1>",
              version: 2,
              deliveryRole: "final",
              deliverableId: "deliv_wb_board",
              createdAt: "2026-12-06T09:00:07.000Z"
            }
          }
        });
      });

      const timelineAfter = screen.getByTestId("assistant-message-artifacts");
      const fileCardAfter = within(timelineAfter)
        .getByText("q4-final-report.md")
        .closest('[data-testid="chat-artifact-card"]');
      const boardCardAfter = within(timelineAfter)
        .getByText("项目终稿看板")
        .closest('[data-testid="chat-artifact-card"]');
      expect(fileCardAfter).toBe(fileCardBefore);
      expect(boardCardAfter).toBe(boardCardBefore);
      expect(within(timelineAfter).queryByText("tmp-draft-name.md")).toBeNull();
      expect(within(timelineAfter).queryByText("看板 v1")).toBeNull();
      expect(within(timelineAfter).queryByText("final-lookalike.md")).toBeNull();
      assertNoForbiddenCopy();

      // 3. 验证 Bot 私聊路径与资料库默认列表
      act(() => {
        useHarnessStore.setState({
          activeSessionId: botDmSess.id,
          lastSeenSeq: 1,
          rightInspectorOpen: true,
          imRightPanelTab: "library",
          artifacts: [],
          sessionLibraryFiles: [],
          sessionLibrarySessionId: botDmSess.id,
          imLibraryPreviewArtifactId: null,
          imLibraryPreviewFile: null,
          messages: [
            {
              id: "msg_u_bot_388",
              role: "user",
              text: "整理报告",
              attachments: [userAtt],
              toolCalls: [],
              diffs: [],
              artifacts: [],
              createdAt: "2026-12-06T09:01:00.000Z",
              isStreaming: false,
              seq: 1
            },
            {
              id: "msg_a_bot_388",
              role: "assistant",
              text: "已完成：",
              sender: { kind: "bot", id: "bot_388", name: "终稿助手" },
              toolCalls: [],
              diffs: [],
              artifacts: [],
              createdAt: "2026-12-06T09:01:01.000Z",
              isStreaming: false,
              seq: 2
            }
          ]
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 2,
          sessionId: botDmSess.id,
          runId: "run_bot_388",
          timestamp: "2026-12-06T09:01:02.000Z",
          event: {
            type: "bot.file.produced",
            file: {
              fileId: "f_bot_scratch",
              path: "/work/t1/final-note.md",
              name: "final-note.md",
              category: "page",
              botId: "bot_388",
              deliveryRole: "intermediate",
              deliverableId: "deliv_bot_scratch",
              source: "bot_produced",
              createdAt: "2026-12-06T09:01:02.000Z"
            }
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 3,
          sessionId: botDmSess.id,
          runId: "run_bot_388",
          timestamp: "2026-12-06T09:01:03.000Z",
          event: {
            type: "bot.file.produced",
            file: {
              fileId: "f_bot_v1",
              path: "/work/t1/tmp-bot-v1.md",
              name: "tmp-bot-v1.md",
              category: "page",
              botId: "bot_388",
              deliveryRole: "final",
              deliverableId: "deliv_bot_doc",
              source: "bot_produced",
              createdAt: "2026-12-06T09:01:03.000Z"
            }
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 4,
          sessionId: botDmSess.id,
          runId: "run_bot_388",
          timestamp: "2026-12-06T09:01:04.000Z",
          event: {
            type: "bot.file.produced",
            file: {
              fileId: "f_bot_v2",
              path: "/work/t1/bot-deliverable.md",
              name: "bot-deliverable.md",
              category: "page",
              botId: "bot_388",
              deliveryRole: "final",
              deliverableId: "deliv_bot_doc",
              source: "bot_produced",
              createdAt: "2026-12-06T09:01:04.000Z"
            }
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 5,
          sessionId: botDmSess.id,
          runId: "run_bot_388",
          timestamp: "2026-12-06T09:01:05.000Z",
          event: {
            type: "artifact.emitted",
            artifact: {
              artifactId: "art_bot_final",
              title: "Bot 交付看板",
              kind: "html",
              content: "<h1>bot</h1>",
              version: 1,
              deliveryRole: "final",
              deliverableId: "deliv_bot_board",
              createdAt: "2026-12-06T09:01:05.000Z"
            }
          }
        });
      });

      const botLib = await screen.findByTestId("im-library-list");
      expect(botLib.textContent).toContain("bot-deliverable.md");
      expect(botLib.textContent).toContain("Bot 交付看板");
      expect(botLib.textContent).not.toContain("final-note.md");
      expect(botLib.textContent).not.toContain("tmp-bot-v1.md");
      assertNoForbiddenCopy();

      // 4. 验证群聊路径：中间稿与多版收敛同样生效
      act(() => {
        useHarnessStore.setState({
          activeSessionId: groupSess.id,
          lastSeenSeq: 1,
          rightInspectorOpen: true,
          imRightPanelTab: "library",
          artifacts: [],
          sessionLibraryFiles: [],
          sessionLibrarySessionId: groupSess.id,
          imLibraryPreviewArtifactId: null,
          imLibraryPreviewFile: null,
          messages: [
            {
              id: "msg_u_grp_388",
              role: "user",
              text: "@终稿助手 请整理群方案",
              attachments: [userAtt],
              toolCalls: [],
              diffs: [],
              artifacts: [],
              createdAt: "2026-12-06T09:02:00.000Z",
              isStreaming: false,
              seq: 1
            },
            {
              id: "msg_a_grp_388",
              role: "assistant",
              text: "群方案如下：",
              sender: { kind: "bot", id: "bot_388", name: "终稿助手" },
              ticketId: "tkt_grp_388",
              toolCalls: [],
              diffs: [],
              artifacts: [],
              createdAt: "2026-12-06T09:02:01.000Z",
              isStreaming: false,
              seq: 2
            }
          ]
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 2,
          sessionId: groupSess.id,
          runId: "run_grp_388",
          timestamp: "2026-12-06T09:02:02.000Z",
          event: {
            type: "bot.file.produced",
            ticketId: "tkt_grp_388",
            file: {
              fileId: "f_grp_scratch",
              path: "/work/t2/final-scratch.md",
              name: "final-scratch.md",
              category: "page",
              botId: "bot_388",
              ticketId: "tkt_grp_388",
              deliveryRole: "intermediate",
              source: "bot_produced",
              createdAt: "2026-12-06T09:02:02.000Z"
            }
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 3,
          sessionId: groupSess.id,
          runId: "run_grp_388",
          timestamp: "2026-12-06T09:02:03.000Z",
          event: {
            type: "bot.file.produced",
            ticketId: "tkt_grp_388",
            file: {
              fileId: "f_grp_final",
              path: "/work/t2/group-tmp-name.csv",
              name: "group-tmp-name.csv",
              category: "file",
              botId: "bot_388",
              ticketId: "tkt_grp_388",
              deliveryRole: "final",
              deliverableId: "deliv_grp_csv",
              source: "bot_produced",
              createdAt: "2026-12-06T09:02:03.000Z"
            }
          }
        });
      });

      const grpLib = await screen.findByTestId("im-library-list");
      expect(grpLib.textContent).toContain("group-tmp-name.csv");
      expect(grpLib.textContent).not.toContain("final-scratch.md");
      expect(screen.getByText("draft-user-upload.md")).toBeTruthy();
      assertNoForbiddenCopy();
    } finally {
      useHarnessStore.setState({
        executionMode: "local-daemon",
        authStatus: "unauthenticated",
        client: origClient,
        sessions: [],
        activeSessionId: null,
        lastSeenSeq: 0,
        rightInspectorOpen: false,
        sessionLibraryFiles: [],
        sessionLibrarySessionId: null,
        imLibraryPreviewFile: null,
        messages: [],
        artifacts: [],
        bots: []
      });
    }
  });

  it("refreshes active bots and members when ForwardArtifactPopover reopens so disabled targets are removed (#381)", async () => {
    const origState = useHarnessStore.getState();
    const origClient = origState.client;
    const origCcClient = origState.controlCenterClient;
    const nowIso = "2026-12-06T10:00:00.000Z";

    const { ForwardArtifactPopover } = await import("../components/ForwardArtifactPopover.js");

    let phase: "before" | "after" = "before";
    const callMock = vi.fn(async (method: string) => {
      if (method === "bot.list") {
        const activeBot = {
          id: "bot_active_fwd_381",
          name: "在线转发助手",
          instructions: "",
          dmSessionId: "sess_bot_active_fwd",
          createdAt: nowIso,
          updatedAt: nowIso
        };
        const disabledBot = {
          id: "bot_disabled_fwd_381",
          name: "停用转发助手",
          instructions: "",
          dmSessionId: "sess_bot_disabled_fwd",
          createdAt: nowIso,
          updatedAt: nowIso
        };
        return phase === "before" ? [activeBot, disabledBot] : [activeBot];
      }
      return {};
    });

    const listOrgMembersMock = vi.fn(async () =>
      phase === "before"
        ? [
            { userId: "usr_active_fwd", displayName: "活跃同事" },
            { userId: "usr_disabled_fwd", displayName: "待禁用同事" }
          ]
        : [{ userId: "usr_active_fwd", displayName: "活跃同事" }]
    );
    const listOrgMembersPaginatedMock = vi.fn(async () => {
      const items = await listOrgMembersMock();
      return { items, total: items.length };
    });

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "usr_me",
        email: "me@test.dev",
        displayName: "我",
        platformRole: "user",
        status: "active",
        createdAt: nowIso
      },
      bots: [
        {
          id: "bot_active_fwd_381",
          name: "在线转发助手",
          instructions: "",
          dmSessionId: "sess_bot_active_fwd",
          createdAt: nowIso,
          updatedAt: nowIso
        },
        {
          id: "bot_disabled_fwd_381",
          name: "停用转发助手",
          instructions: "",
          dmSessionId: "sess_bot_disabled_fwd",
          createdAt: nowIso,
          updatedAt: nowIso
        }
      ],
      orgMembers: [
        { userId: "usr_active_fwd", displayName: "活跃同事" },
        { userId: "usr_disabled_fwd", displayName: "待禁用同事" }
      ],
      sessions: [],
      client: {
        call: callMock,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as never,
      controlCenterClient: Object.assign(
        Object.create(Object.getPrototypeOf(origCcClient)),
        origCcClient,
        {
          listOrgMembers: listOrgMembersMock,
          listOrgMembersPaginated: listOrgMembersPaginatedMock
        }
      ) as never
    });

    const anchorEl = document.createElement("button");
    document.body.appendChild(anchorEl);
    const anchorRef = { current: anchorEl };
    const source = {
      kind: "file" as const,
      path: "/report.md",
      name: "report.md",
      sessionId: "sess_src"
    };

    try {
      const { rerender } = render(
        <ForwardArtifactPopover
          open={true}
          anchorRef={anchorRef}
          source={source}
          onClose={() => {}}
        />
      );

      const pop1 = await screen.findByTestId("forward-artifact-popover");
      expect(within(pop1).getByTestId("forward-target-bot-bot_active_fwd_381")).toBeTruthy();
      expect(within(pop1).getByTestId("forward-target-bot-bot_disabled_fwd_381")).toBeTruthy();
      await waitFor(() => {
        expect(within(pop1).getByTestId("forward-target-user-usr_disabled_fwd")).toBeTruthy();
      });

      // 关闭弹层并在服务端停用 Bot 与禁用成员后重新打开：即使本地曾缓存过 bots，仍应刷新并立即移除禁用目标
      rerender(
        <ForwardArtifactPopover
          open={false}
          anchorRef={anchorRef}
          source={source}
          onClose={() => {}}
        />
      );
      phase = "after";
      rerender(
        <ForwardArtifactPopover
          open={true}
          anchorRef={anchorRef}
          source={source}
          onClose={() => {}}
        />
      );

      const pop2 = await screen.findByTestId("forward-artifact-popover");
      await waitFor(() => {
        expect(within(pop2).queryByTestId("forward-target-bot-bot_disabled_fwd_381")).toBeNull();
        expect(within(pop2).queryByTestId("forward-target-user-usr_disabled_fwd")).toBeNull();
      });
      expect(within(pop2).getByTestId("forward-target-bot-bot_active_fwd_381")).toBeTruthy();
      expect(within(pop2).getByTestId("forward-target-user-usr_active_fwd")).toBeTruthy();
    } finally {
      anchorEl.remove();
      useHarnessStore.setState({
        executionMode: "local-daemon",
        authStatus: "unauthenticated",
        client: origClient,
        controlCenterClient: origCcClient,
        bots: [],
        orgMembers: [],
        sessions: []
      });
    }
  });

  it("Bot 资料库剥离 /work/task-* 沙箱内部工作目录，保持与产物及附件一致的展示口径 (#539)", () => {
    const origClient = useHarnessStore.getState().client;
    const botDmSession: SessionSummary = {
      id: "sess_bot_lib_539",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_539",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-11T08:00:00.000Z",
      updatedAt: "2026-12-11T08:01:00.000Z"
    };

    try {
      useHarnessStore.setState({
        client: {
          call: vi.fn().mockResolvedValue({})
        } as unknown as ReturnType<typeof useHarnessStore.getState>["client"],
        executionMode: "cloud",
        authStatus: "authenticated",
        rightInspectorOpen: true,
        imRightPanelTab: "library",
        sessions: [botDmSession],
        activeSessionId: botDmSession.id,
        sessionLibrarySessionId: botDmSession.id,
        artifacts: [
          {
            artifactId: "art_539",
            title: "周报看板",
            kind: "html",
            content: "<h1>board</h1>",
            version: 1,
            deliveryRole: "final",
            deliverableId: "deliv_539_board",
            createdAt: "2026-12-11T08:00:30.000Z"
          }
        ],
        sessionLibraryFiles: [
          {
            fileId: "file_539_1",
            path: "/work/task-221791/weekly-brief.md",
            name: "weekly-brief.md",
            category: "file",
            deliveryRole: "final",
            createdAt: "2026-12-11T08:00:40.000Z"
          },
          {
            fileId: "file_539_2",
            path: "/work/task-221791/reports/q4-summary.md",
            name: "q4-summary.md",
            category: "file",
            deliveryRole: "final",
            createdAt: "2026-12-11T08:00:50.000Z"
          },
          {
            fileId: "file_539_3",
            path: "/chat-attachments/att-1/input.csv",
            name: "input.csv",
            category: "file",
            deliveryRole: "final",
            createdAt: "2026-12-11T08:00:20.000Z"
          }
        ]
      });

      render(<BotGroupRightPanel platformBridge={defaultBridge} />);
      const libList = screen.getByTestId("im-library-list");
      expect(libList.textContent).toContain("weekly-brief.md");
      expect(libList.textContent).toContain("q4-summary.md");
      expect(libList.textContent).toContain("reports/q4-summary.md");
      expect(libList.textContent).toContain("周报看板");
      expect(libList.textContent).toContain("input.csv");
      expect(libList.textContent).not.toContain("/work/task-");
    } finally {
      useHarnessStore.setState({
        client: origClient,
        executionMode: "local-daemon",
        authStatus: "unauthenticated",
        rightInspectorOpen: false,
        sessions: [],
        activeSessionId: null,
        sessionLibrarySessionId: null,
        sessionLibraryFiles: [],
        artifacts: []
      });
    }
  });
});
