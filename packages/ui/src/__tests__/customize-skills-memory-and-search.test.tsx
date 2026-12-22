// @vitest-environment happy-dom
import path from "node:path";
import {
  act,
  cleanup,
  render,
  screen,
  fireEvent,
  waitFor,
  within
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vitest";
import type {
  ArtifactRecord,
  EnvironmentPreset,
  FileDiffRecord,
  HarnessEventEnvelope,
  HarnessSettings,
  MemoryFileSummary,
  PermissionMode,
  SessionGroup,
  SessionSearchParams,
  SessionSummary,
  SkillSummary,
  TurnCheckpoint
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { SidebarListRow, SidebarRowActionButton } from "../components/SidebarListRow.js";
import { RightInspector } from "../components/RightInspector.js";
import { CustomizeModal, SettingsModal } from "../components/Modals.js";
import { SettingsMcpSection } from "../components/SettingsMcpPluginsSections.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { readCustomSelectOptions, REAL_INIT, registerUiWorkbenchHooks, selectCustomSelectOption } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("Customize Skills & Memory (#98)", () => {
  beforeEach(() => {
    useHarnessStore.setState({ init: vi.fn(async () => {}) });
  });

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      activeSessionId: null,
      sessions: [],
      messages: [],
      settings: null
    });
  });

  it("Customize 按作用域分组展示 Skills/Memory、支持 SKILL.md 预览、Memory 编辑与开关实时同步 Context Monitor (#98)", async () => {
    const initialSkills: SkillSummary[] = [
      {
        id: "proj-alpha",
        name: "proj-alpha",
        description: "Project scoped alpha skill",
        path: "/skills/proj-alpha/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 120
      },
      {
        id: "global-beta",
        name: "global-beta",
        description: "Global user beta skill",
        path: "/skills/global-beta/SKILL.md",
        scope: "global",
        enabled: true,
        tokensEstimate: 80
      }
    ];
    let serverSkills = initialSkills.map((s) => ({ ...s }));
    let serverMemories: MemoryFileSummary[] = [
      {
        path: "/memories/AGENTS.md",
        title: "Project AGENTS.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 150
      },
      {
        path: "/memories/USER_AGENTS.md",
        title: "Global User Memory",
        scope: "global",
        enabled: true,
        tokensEstimate: 50
      }
    ];
    let agentsContent = "# Project Rules\nInitial guidelines.";

    const buildSnapshot = () => {
      const activeSkills = serverSkills.filter((s) => s.enabled);
      const activeMems = serverMemories.filter((m) => m.enabled);
      const skillsTokens = activeSkills.reduce((acc, s) => acc + s.tokensEstimate, 0);
      const memTokens = activeMems.reduce((acc, m) => acc + m.tokensEstimate, 0);
      const usedTokens = 500 + skillsTokens + memTokens;
      return {
        usedTokens,
        totalTokens: 100_000,
        usedPercent: Number(((usedTokens / 100_000) * 100).toFixed(1)),
        reservedTokens: 15_000,
        reservedPercent: 15,
        allocatedTokens: usedTokens + 15_000,
        allocatedPercent: 16,
        freeTokens: 85_000 - usedTokens,
        freePercent: 84,
        categories: [
          { key: "messages", label: "Messages", tokens: 500, percent: 0.5, color: "#C96442" },
          { key: "skills", label: "Skills", tokens: skillsTokens, percent: 0.2, color: "#D19A45" },
          {
            key: "memory_files",
            label: "Memory files",
            tokens: memTokens,
            percent: 0.2,
            color: "#7C8B99"
          }
        ],
        mcpToolsList: [],
        skillsList: activeSkills.map((s) => ({
          id: s.id,
          name: s.name,
          source: s.path,
          tokens: s.tokensEstimate
        })),
        memoryFilesList: activeMems.map((m) => ({
          id: m.path,
          name: m.title,
          source: m.path,
          tokens: m.tokensEstimate
        }))
      };
    };

    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "skills.list") return serverSkills;
      if (method === "memories.list") return serverMemories;
      if (method === "skills.read") {
        return {
          id: "proj-alpha",
          path: "/skills/proj-alpha/SKILL.md",
          content: "---\nname: proj-alpha\n---\n# Alpha Skill Guide\nAlways verify before merge."
        };
      }
      if (method === "skills.toggle") {
        const p = params as { id: string; enabled: boolean };
        serverSkills = serverSkills.map((s) => (s.id === p.id ? { ...s, enabled: p.enabled } : s));
        return serverSkills.find((s) => s.id === p.id)!;
      }
      if (method === "memories.read") {
        const p = params as { path: string };
        const meta = serverMemories.find((m) => m.path === p.path)!;
        return {
          ...meta,
          content: p.path === "/memories/AGENTS.md" ? agentsContent : "# Global Preferences\nBe concise."
        };
      }
      if (method === "memories.write") {
        const p = params as { path: string; content: string };
        agentsContent = p.content;
        const nextTokens = Math.max(1, Math.ceil(p.content.length / 4));
        serverMemories = serverMemories.map((m) =>
          m.path === p.path ? { ...m, tokensEstimate: nextTokens } : m
        );
        return serverMemories.find((m) => m.path === p.path)!;
      }
      if (method === "memories.toggle") {
        const p = params as { path: string; enabled: boolean };
        serverMemories = serverMemories.map((m) =>
          m.path === p.path ? { ...m, enabled: p.enabled } : m
        );
        return serverMemories.find((m) => m.path === p.path)!;
      }
      if (method === "session.get") {
        return {
          session: {
            id: "sess-98",
            title: "Session 98",
            status: "idle",
            permissionMode: "auto",
            workspaceRoot: "/ws",
            lastSeq: 0,
            createdAt: "2026-11-25T00:00:00.000Z",
            updatedAt: "2026-11-25T00:00:00.000Z"
          },
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          context: buildSnapshot()
        };
      }
      return {};
    });

    const baseSettings: HarnessSettings = {
      activeModelId: "",
      providers: [],
      models: [],
      systemInstructions: "",
      permissionMode: "auto",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    useHarnessStore.setState({
      client: { call } as never,
      activeSessionId: "sess-98",
      rightInspectorOpen: true,
      customizeModalOpen: true,
      settings: baseSettings,
      skills: serverSkills,
      memories: serverMemories,
      contextSnapshot: buildSnapshot() as never
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(
      <>
        <RightInspector platformBridge={bridge} />
        <CustomizeModal />
      </>
    );

    // 1. 验证按作用域分组展示与初始 Context Monitor Token 数值（上下文板块默认折叠，先展开）
    expect(screen.getByText("项目级作用域（1）")).toBeTruthy();
    expect(screen.getByText("全局作用域（1）")).toBeTruthy();
    fireEvent.click(screen.getByTestId("inspector-context-toggle"));
    const skillsRow = document.querySelector('[data-context-row="skills"]') as HTMLElement;
    const memRow = document.querySelector('[data-context-row="memory_files"]') as HTMLElement;
    expect(skillsRow.textContent).toContain("200");
    expect(memRow.textContent).toContain("200");

    // 2. 预览 SKILL.md 内容
    fireEvent.click(screen.getByRole("button", { name: "预览 proj-alpha 的 SKILL.md" }));
    const previewBox = await screen.findByTestId("skill-preview-proj-alpha");
    expect(await within(previewBox).findByText(/# Alpha Skill Guide/)).toBeTruthy();

    // 3. 禁用 proj-alpha 后，右侧 Context Monitor Skills Token 从 200 降至 80
    fireEvent.click(screen.getByRole("switch", { name: "停用 Skill proj-alpha" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("skills.toggle", { id: "proj-alpha", enabled: false });
      expect(skillsRow.textContent).toContain("80");
    });

    // 4. 在线编辑保存 Project AGENTS.md 后，列表与 Context Monitor Memory Token 同步更新
    fireEvent.click(screen.getByRole("button", { name: "编辑 Project AGENTS.md" }));
    const editor = (await screen.findByLabelText("Project AGENTS.md 记忆编辑器")) as HTMLTextAreaElement;
    const nextContent = "# Project Rules\n" + "Detailed architecture directive. ".repeat(16);
    fireEvent.change(editor, { target: { value: nextContent } });
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));

    const expectedUpdatedTok = Math.ceil(nextContent.length / 4);
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("memories.write", {
        path: "/memories/AGENTS.md",
        content: nextContent
      });
      expect(screen.getByTestId("memory-item-/memories/AGENTS.md").textContent).toContain(
        `${expectedUpdatedTok} Token`
      );
      expect(memRow.textContent).toContain(String(expectedUpdatedTok + 50));
    });

    // 5. 禁用 Project AGENTS.md 后，Context Monitor Memory Token 即时回落至 50
    fireEvent.click(screen.getByRole("switch", { name: "停用记忆文件 Project AGENTS.md" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("memories.toggle", {
        path: "/memories/AGENTS.md",
        enabled: false
      });
      expect(memRow.textContent).toContain("50");
    });
  });

  it("#99 SearchModal 支持 Ctrl+K 呼出、防抖全文检索、范围过滤、分页加载、安全高亮与点击直达定位", async () => {
    const now = "2026-11-25T03:00:00.000Z";
    const sessions: SessionSummary[] = [
      {
        id: "sess-search-1",
        title: "全文搜索会话 Alpha",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/repo",
        lastSeq: 3,
        createdAt: now,
        updatedAt: now
      },
      {
        id: "sess-search-2",
        title: "常规会话 Beta",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/repo",
        lastSeq: 1,
        createdAt: now,
        updatedAt: now
      }
    ];

    const art1: ArtifactRecord = {
      artifactId: "art-search-1",
      title: "FTS5 Design Spec",
      kind: "markdown",
      content: "SQLite FTS5 supports 检索高亮 and snippet matching.",
      version: 1,
      createdAt: now
    };
    const art2: ArtifactRecord = {
      artifactId: "art-search-2",
      title: "Latest Report",
      kind: "markdown",
      content: "Unrelated latest artifact v2",
      version: 1,
      createdAt: now
    };

    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "session.list") return sessions;
      if (method === "session.search") {
        const p = params as SessionSearchParams;
        const offset = p.offset ?? 0;
        if (p.scope === "messages") {
          return {
            query: p.query,
            items: [
              {
                sessionId: "sess-search-1",
                sessionTitle: "全文搜索会话 Alpha",
                sessionStatus: "idle",
                isPinned: false,
                isArchived: false,
                updatedAt: now,
                hitKind: "user_message",
                seq: 1,
                messageId: "mu-search-1",
                snippet: "请帮忙设计 <script>alert(1)</script> 检索高亮 方案",
                matchRanges: [[32, 36]],
                matchedAt: now,
                matchCount: 1
              }
            ],
            total: 1,
            limit: p.limit ?? 20,
            offset,
            hasMore: false
          };
        }
        if (offset === 0) {
          return {
            query: p.query,
            items: [
              {
                sessionId: "sess-search-1",
                sessionTitle: "全文搜索会话 Alpha",
                sessionStatus: "idle",
                isPinned: false,
                isArchived: false,
                updatedAt: now,
                hitKind: "artifact",
                seq: 3,
                artifactId: "art-search-1",
                artifactTitle: "FTS5 Design Spec",
                snippet: "SQLite FTS5 supports 检索高亮 and snippet matching.",
                matchRanges: [[21, 25]],
                matchedAt: now,
                matchCount: 2,
                hits: [
                  {
                    hitKind: "artifact",
                    seq: 3,
                    artifactId: "art-search-1",
                    artifactTitle: "FTS5 Design Spec",
                    snippet: "SQLite FTS5 supports 检索高亮 and snippet matching.",
                    matchRanges: [[21, 25]],
                    matchedAt: now
                  },
                  {
                    hitKind: "user_message",
                    seq: 1,
                    messageId: "mu-search-1",
                    snippet: "请帮忙设计 检索高亮 方案",
                    matchRanges: [[6, 10]],
                    matchedAt: now
                  }
                ]
              }
            ],
            total: 2,
            limit: p.limit ?? 20,
            offset: 0,
            hasMore: true
          };
        }
        return {
          query: p.query,
          items: [
            {
              sessionId: "sess-search-2",
              sessionTitle: "常规会话 Beta",
              sessionStatus: "idle",
              isPinned: false,
              isArchived: false,
              updatedAt: now,
              hitKind: "assistant_message",
              seq: 1,
              messageId: "ma-search-2",
              snippet: "这里也提到了 检索高亮",
              matchRanges: [[7, 11]],
              matchedAt: now,
              matchCount: 1
            }
          ],
          total: 2,
          limit: p.limit ?? 20,
          offset: 1,
          hasMore: false
        };
      }
      if (method === "session.get") {
        const p = params as { sessionId: string };
        if (p.sessionId === "sess-search-1") {
          return {
            session: sessions[0],
            events: [
              {
                seq: 1,
                sessionId: "sess-search-1",
                runId: "run-1",
                timestamp: now,
                event: {
                  type: "message.user",
                  messageId: "mu-search-1",
                  content: "请帮忙设计 检索高亮 方案",
                  attachments: []
                }
              },
              {
                seq: 2,
                sessionId: "sess-search-1",
                runId: "run-1",
                timestamp: now,
                event: {
                  type: "message.completed",
                  messageId: "ma-search-1",
                  content: "这是基于 FTS5 的方案。"
                }
              },
              {
                seq: 3,
                sessionId: "sess-search-1",
                runId: "run-1",
                timestamp: now,
                event: { type: "artifact.emitted", artifact: art1 }
              },
              {
                seq: 4,
                sessionId: "sess-search-1",
                runId: "run-2",
                timestamp: now,
                event: { type: "artifact.emitted", artifact: art2 }
              }
            ],
            todos: [],
            diffs: [],
            artifacts: [art1, art2]
          };
        }
        return {
          session: sessions[1],
          events: [
            {
              seq: 1,
              sessionId: "sess-search-2",
              runId: "run-2",
              timestamp: now,
              event: {
                type: "message.completed",
                messageId: "ma-search-2",
                content: "常规会话 Beta 内容"
              }
            }
          ],
          todos: [],
          diffs: [],
          artifacts: []
        };
      }
      return {};
    });

    useHarnessStore.setState({
      authStatus: "authenticated",
      connected: true,
      client: { call, subscribe: () => () => {} } as never,
      sessions,
      activeSessionId: "sess-search-2",
      messages: [
        {
          id: "ma-search-2",
          role: "assistant",
          text: "常规会话 Beta 内容",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: now
        }
      ],
      artifacts: [],
      activeArtifactId: null,
      searchModalOpen: false,
      settings: {
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. Ctrl+K 打开 SearchModal，空关键词不请求 session.search
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = screen.getByRole("dialog", { name: "搜索对话" });
    expect(dialog).toBeTruthy();
    expect(call).not.toHaveBeenCalledWith("session.search", expect.anything());

    // 2. 输入关键词触发防抖检索，展示命中标题、片段高亮与 Load more 分页
    const input = within(dialog).getByTestId("search-modal-input");
    fireEvent.change(input, { target: { value: "检索高亮" } });

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.search", {
        query: "检索高亮",
        scope: "all",
        includeArchived: true,
        limit: 20,
        offset: 0
      });
    });

    const hitRow1 = await within(dialog).findByTestId("search-result-sess-search-1");
    expect(hitRow1.textContent).toContain("FTS5 Design Spec");
    expect(hitRow1.querySelector("mark")?.textContent).toBe("检索高亮");

    // 点击 Load more 拉取下一页结果
    const loadMoreBtn = within(dialog).getByTestId("search-load-more");
    fireEvent.click(loadMoreBtn);
    await waitFor(() => {
      expect(within(dialog).getByTestId("search-result-sess-search-2")).toBeTruthy();
    });

    // 3. 切换 scope=messages 过滤，并确保 XSS 字符串按纯文本安全转义渲染
    fireEvent.click(within(dialog).getByRole("button", { name: "消息" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        "session.search",
        expect.objectContaining({ query: "检索高亮", scope: "messages" })
      );
    });
    await waitFor(() => {
      const msgHit = within(dialog).getByTestId("search-result-sess-search-1");
      expect(msgHit.textContent).toContain("<script>alert(1)</script>");
      expect(msgHit.querySelector("script")).toBeNull();
    });

    // 4. 切回 All，等待 Artifact 命中卡片更新后点击，应关闭弹窗、打开命中的 v1 Artifact 并高亮宿主消息
    fireEvent.click(within(dialog).getByRole("button", { name: "全部" }));
    await within(dialog).findByText("FTS5 Design Spec");
    const artResultCard = within(dialog).getByTestId("search-result-sess-search-1");
    fireEvent.click(artResultCard.querySelector("button")!);

    await waitFor(() => {
      expect(useHarnessStore.getState().searchModalOpen).toBe(false);
      expect(useHarnessStore.getState().activeSessionId).toBe("sess-search-1");
      expect(useHarnessStore.getState().activeArtifactId).toBe("art-search-1");
    });

    await waitFor(() => {
      expect(screen.getByTestId("artifact-header-title").textContent).toBe("FTS5 Design Spec");
      expect(document.querySelector('[data-search-highlighted="true"]')).toBeTruthy();
    });
  });

  it("#401 云端搜索命中 Bot 私聊、群聊与一对一历史消息后携带 includeSeq 加载、抑制自动回底并滚动高亮定位", async () => {
    const now = "2026-12-06T10:00:00.000Z";
    const groupSession: SessionSummary = {
      id: "sess-cloud-grp-401",
      title: "研发协同群 401",
      kind: "group",
      lastMessagePreview: "最新群消息已把历史关键词覆盖",
      participants: [
        { type: "user", id: "u-1", name: "张三" },
        { type: "bot", id: "bot-1", name: "评审助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 350,
      isArchived: true,
      createdAt: now,
      updatedAt: now
    };
    const userDmSession: SessionSummary = {
      id: "sess-cloud-dm-401",
      title: "李四",
      kind: "user_dm",
      lastMessagePreview: "常规寒暄",
      participants: [
        { type: "user", id: "u-1", name: "张三" },
        { type: "user", id: "u-2", name: "李四" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 4,
      createdAt: now,
      updatedAt: now
    };

    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "session.list") return [groupSession, userDmSession];
      if (method === "session.search") {
        const p = params as SessionSearchParams;
        if (p.includeArchived === false) {
          return {
            query: p.query,
            items: [],
            total: 0,
            limit: p.limit ?? 20,
            offset: p.offset ?? 0,
            hasMore: false
          };
        }
        return {
          query: p.query,
          items: [
            {
              sessionId: groupSession.id,
              sessionTitle: groupSession.title,
              sessionStatus: "idle",
              isPinned: false,
              isArchived: true,
              updatedAt: now,
              hitKind: "user_message",
              seq: 12,
              messageId: "msg-hist-attach-401",
              snippet: "历史纯附件命中 文件清单-Probe401.pdf",
              matchRanges: [[7, 15]],
              matchedAt: now,
              matchCount: 2,
              hits: [
                {
                  hitKind: "user_message",
                  seq: 12,
                  messageId: "msg-hist-attach-401",
                  snippet: "历史纯附件命中 文件清单-Probe401.pdf",
                  matchRanges: [[7, 15]],
                  matchedAt: now
                },
                {
                  hitKind: "assistant_message",
                  seq: 15,
                  messageId: "msg-hist-reply-401",
                  snippet: "Bot 回复命中 Probe401 处理方案",
                  matchRanges: [[9, 17]],
                  matchedAt: now
                }
              ]
            }
          ],
          total: 1,
          limit: p.limit ?? 20,
          offset: p.offset ?? 0,
          hasMore: false
        };
      }
      if (method === "session.get") {
        const p = params as { sessionId: string; includeSeq?: number };
        if (p.sessionId === groupSession.id) {
          return {
            session: groupSession,
            events: [
              {
                seq: 12,
                sessionId: groupSession.id,
                runId: "run-hist-1",
                timestamp: now,
                event: {
                  type: "message.user",
                  messageId: "msg-hist-attach-401",
                  content: "",
                  attachments: [
                    {
                      id: "att-401",
                      name: "文件清单-Probe401.pdf",
                      path: "/chat-attachments/att-401/file.pdf",
                      kind: "file"
                    }
                  ],
                  sender: { kind: "user", id: "u-2", name: "李四" }
                }
              },
              {
                seq: 15,
                sessionId: groupSession.id,
                runId: "run-hist-2",
                timestamp: now,
                event: {
                  type: "message.completed",
                  messageId: "msg-hist-reply-401",
                  content: "Bot 回复命中 Probe401 处理方案",
                  sender: { kind: "bot", id: "bot-1", name: "评审助手" }
                }
              }
            ],
            todos: [],
            diffs: [],
            artifacts: [],
            hasMoreEvents: p.includeSeq === 12
          };
        }
        return {
          session: userDmSession,
          events: [
            {
              seq: 1,
              sessionId: userDmSession.id,
              runId: "run-dm-1",
              timestamp: now,
              event: {
                type: "message.user",
                messageId: "msg-dm-1",
                content: "常规寒暄",
                attachments: []
              }
            }
          ],
          todos: [],
          diffs: [],
          artifacts: [],
          hasMoreEvents: false
        };
      }
      return {};
    });

    const scrollIntoViewMock = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    try {
      useHarnessStore.setState({
        authStatus: "authenticated",
        executionMode: "cloud",
        connected: true,
        currentUser: {
          id: "u-1",
          email: "alice@test.dev",
          displayName: "张三",
          platformRole: "user",
          status: "active",
          createdAt: now
        },
        client: { call, subscribe: () => () => {} } as never,
        sessions: [groupSession, userDmSession],
        activeSessionId: userDmSession.id,
        messages: [
          {
            id: "msg-dm-1",
            role: "user",
            text: "常规寒暄",
            toolCalls: [],
            diffs: [],
            artifacts: [],
            createdAt: now
          }
        ],
        artifacts: [],
        activeArtifactId: null,
        searchModalOpen: false,
        suppressViewportAutoScroll: false,
        settings: {
          activeModelId: "",
          providers: [],
          models: [],
          systemInstructions: "",
          permissionMode: "auto",
          autocompactThresholdRatio: 0.82,
          autocompactBufferRatio: 0.15,
          mcpServers: [],
          plugins: [],
          disabledSkillIds: [],
          disabledMemoryPaths: [],
          activeGatewayId: "cloud",
          gateways: []
        }
      });

      const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
      render(<WorkbenchLayout platformBridge={bridge} />);

      fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      const dialog = screen.getByRole("dialog", { name: "搜索对话" });
      const input = within(dialog).getByTestId("search-modal-input");
      expect(input.getAttribute("placeholder")).toBe("搜索");
      expect(within(dialog).queryByText(/支持检索/)).toBeNull();
      fireEvent.change(input, { target: { value: "Probe401" } });

      const resultCard = await within(dialog).findByTestId(`search-result-${groupSession.id}`);
      expect(resultCard.textContent).toContain("研发协同群 401");
      // 次级消息命中按钮应直接展示消息摘要，区分同一会话多条命中
      expect(resultCard.textContent).toContain("助手：Bot 回复命中 Probe401 处理方案");

      // 切换「含已归档」开关关闭时，应以 includeArchived: false 重查并隐藏已归档群聊
      const archiveToggle = within(dialog).getByRole("button", { name: "含已归档" });
      fireEvent.click(archiveToggle);
      expect((await within(dialog).findByTestId("search-empty-state")).textContent).toContain("未找到");
      expect(within(dialog).getByRole("button", { name: "重置筛选" })).toBeTruthy();
      fireEvent.click(archiveToggle);
      await within(dialog).findByTestId(`search-result-${groupSession.id}`);

      // 点击主命中卡片跳转到群聊纯附件历史消息
      fireEvent.click(within(dialog).getByTestId(`search-result-${groupSession.id}`).querySelector("button")!);

      await waitFor(() => {
        expect(call).toHaveBeenCalledWith("session.get", {
          sessionId: groupSession.id,
          includeSeq: 12
        });
        expect(useHarnessStore.getState().searchModalOpen).toBe(false);
        expect(useHarnessStore.getState().activeSessionId).toBe(groupSession.id);
        expect(useHarnessStore.getState().suppressViewportAutoScroll).toBe(true);
      });

      await waitFor(() => {
        const highlightedRow = document.querySelector(
          '[data-user-message-id="msg-hist-attach-401"][data-search-highlighted="true"]'
        );
        expect(highlightedRow).toBeTruthy();
        expect(scrollIntoViewMock).toHaveBeenCalledWith({
          behavior: "auto",
          block: "center"
        });
      });

      // 普通切换回另一会话应解除自动回底抑制
      await act(async () => {
        await useHarnessStore.getState().selectSession(userDmSession.id);
      });
      expect(useHarnessStore.getState().suppressViewportAutoScroll).toBe(false);
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
      useHarnessStore.setState({
        executionMode: "local-daemon",
        suppressViewportAutoScroll: false,
        pendingSearchTarget: null,
        highlightedMessageId: null
      });
    }
  });

  it("#101 ChatThread 渲染消息级编辑重发/重新生成/分叉/回退按钮、还原确认弹窗及 session.rewound 事件回放", async () => {
    const now = "2026-11-25T10:00:00.000Z";
    const sessions: SessionSummary[] = [
      {
        id: "sess-rewind-1",
        title: "检查点回退测试会话",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/repo",
        lastSeq: 6,
        createdAt: now,
        updatedAt: now
      }
    ];

    const turn2Diff: FileDiffRecord = {
      diffId: "diff-turn2-1",
      filePath: "/created-in-turn2.ts",
      additions: 12,
      deletions: 0,
      patch: "+export const v = 1;",
      beforeContent: "",
      afterContent: "export const v = 1;\n",
      existedBefore: false,
      timestamp: now
    };

    const cp1: TurnCheckpoint = {
      checkpointId: "cp-turn-1",
      userMessageId: "u1",
      assistantMessageId: "a1",
      seq: 3,
      messageCount: 2,
      timestamp: now
    };
    const cp2: TurnCheckpoint = {
      checkpointId: "cp-turn-2",
      parentCheckpointId: "cp-turn-1",
      userMessageId: "u2",
      assistantMessageId: "a2",
      seq: 6,
      messageCount: 4,
      timestamp: now
    };

    const turn1Detail = {
      session: { ...sessions[0]!, lastSeq: 7 },
      events: [
        {
          seq: 1,
          sessionId: "sess-rewind-1",
          runId: "r1",
          timestamp: now,
          event: { type: "message.user", messageId: "u1", content: "第一回合消息", attachments: [] }
        },
        {
          seq: 2,
          sessionId: "sess-rewind-1",
          runId: "r1",
          timestamp: now,
          event: { type: "message.completed", messageId: "a1", content: "第一回合回复" }
        },
        {
          seq: 3,
          sessionId: "sess-rewind-1",
          runId: "r1",
          timestamp: now,
          event: {
            type: "checkpoint.recorded",
            checkpointId: "cp-turn-1",
            userMessageId: "u1",
            assistantMessageId: "a1",
            messageCount: 2
          }
        }
      ],
      todos: [],
      diffs: [],
      artifacts: [],
      checkpoints: [cp1]
    };

    let subscribedHandler: ((env: HarnessEventEnvelope) => void) | null = null;
    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "session.list") return sessions;
      if (method === "session.editAndResend") {
        return {
          runId: "r-edit",
          accepted: true,
          restoredFiles: ["/created-in-turn2.ts"],
          detail: {
            ...turn1Detail,
            events: [
              {
                seq: 1,
                sessionId: "sess-rewind-1",
                runId: "r-edit",
                timestamp: now,
                event: {
                  type: "message.user",
                  messageId: "u1",
                  content: (params as { content: string }).content,
                  attachments: []
                }
              }
            ],
            checkpoints: []
          }
        };
      }
      if (method === "session.regenerate") {
        return {
          runId: "r-regen",
          accepted: true,
          restoredFiles: [],
          detail: {
            ...turn1Detail,
            events: [turn1Detail.events[0]],
            checkpoints: []
          }
        };
      }
      if (method === "session.fork") {
        const forkedSession: SessionSummary = {
          id: "sess-forked-1",
          title: "检查点回退测试会话 (Fork)",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 3,
          createdAt: now,
          updatedAt: now
        };
        return { session: forkedSession, detail: turn1Detail };
      }
      if (method === "session.get") {
        const sid = (params as { sessionId: string }).sessionId;
        if (sid === "sess-forked-1") {
          return { ...turn1Detail, session: { ...sessions[0]!, id: "sess-forked-1", title: "检查点回退测试会话 (Fork)" } };
        }
        return turn1Detail;
      }
      if (method === "session.rewind") {
        return {
          rewound: true,
          toSeq: 3,
          checkpointId: "cp-turn-1",
          restoredFiles: ["/created-in-turn2.ts"],
          failedFiles: [],
          detail: turn1Detail
        };
      }
      return {};
    });

    useHarnessStore.setState({
      authStatus: "authenticated",
      connected: true,
      client: {
        call,
        subscribe: (_sid: string, handler: (env: HarnessEventEnvelope) => void) => {
          subscribedHandler = handler;
          return () => {
            subscribedHandler = null;
          };
        }
      } as never,
      sessions,
      activeSessionId: "sess-rewind-1",
      activeSessionStatus: "idle",
      lastSeenSeq: 6,
      checkpoints: [cp1, cp2],
      messages: [
        {
          id: "u1",
          role: "user",
          text: "第一回合消息",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: now,
          seq: 1
        },
        {
          id: "a1",
          role: "assistant",
          text: "第一回合回复",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: now,
          seq: 2,
          turnUserMessageId: "u1",
          checkpointId: "cp-turn-1"
        },
        {
          id: "u2",
          role: "user",
          text: "第二回合创建文件",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: now,
          seq: 4
        },
        {
          id: "a2",
          role: "assistant",
          text: "第二回合已完成写入",
          toolCalls: [],
          diffs: [turn2Diff],
          artifacts: [],
          createdAt: now,
          seq: 5,
          turnUserMessageId: "u2",
          checkpointId: "cp-turn-2"
        }
      ],
      todos: [],
      diffs: [turn2Diff],
      artifacts: [],
      activeArtifactId: null
    });

    const writeTextSpy = vi.fn(async () => {});
    const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextSpy }
    });

    try {
      const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
      render(<WorkbenchLayout platformBridge={bridge} />);

      // 1. 核对助手消息带有 data-checkpoint-id；操作栏默认隐藏（仅悬停/聚焦显示），复制按钮排在第一位，移除重新生成/撤销/cp:/Token用量
      const assistantRows = document.querySelectorAll('[data-message-role="assistant"]');
      expect(assistantRows).toHaveLength(2);
      expect(assistantRows[0]?.getAttribute("data-checkpoint-id")).toBe("cp-turn-1");
      expect(assistantRows[1]?.getAttribute("data-checkpoint-id")).toBe("cp-turn-2");

      const firstUserRow = document.querySelector('[data-user-message-id="u1"]') as HTMLElement;
      const userActionsBar = within(firstUserRow).getByTestId("user-message-actions");
      expect(userActionsBar.className).toContain("opacity-0");
      expect(userActionsBar.className).toContain("pointer-events-none");
      expect(userActionsBar.className).toContain("group-hover:opacity-100");
      expect(userActionsBar.className).toContain("group-hover:pointer-events-auto");
      expect(userActionsBar.className).toContain("focus-within:opacity-100");
      expect(userActionsBar.className).toContain("focus-within:pointer-events-auto");

      const userActionOrder = Array.from(userActionsBar.querySelectorAll("button")).map((b) =>
        b.getAttribute("data-testid")
      );
      expect(userActionOrder).toEqual([
        "msg-action-copy",
        "msg-action-edit",
        "msg-action-fork",
        "msg-action-rewind"
      ]);

      const firstAssistantRow = assistantRows[0] as HTMLElement;
      const assistantActionsBar = within(firstAssistantRow).getByTestId("assistant-message-actions");
      expect(assistantActionsBar.className).toContain("opacity-0");
      expect(assistantActionsBar.className).toContain("pointer-events-none");
      expect(assistantActionsBar.className).toContain("group-hover:opacity-100");
      expect(assistantActionsBar.className).toContain("group-hover:pointer-events-auto");
      expect(assistantActionsBar.className).toContain("focus-within:opacity-100");
      expect(assistantActionsBar.className).toContain("focus-within:pointer-events-auto");

      const assistantActionOrder = Array.from(assistantActionsBar.querySelectorAll("button")).map((b) =>
        b.getAttribute("data-testid")
      );
      expect(assistantActionOrder).toEqual([
        "msg-action-copy",
        "msg-action-sidechat",
        "msg-action-regenerate",
        "msg-action-rewind",
        "msg-action-fork"
      ]);
      expect(within(firstAssistantRow).queryByTestId("msg-checkpoint-badge")).toBeNull();
      expect(within(firstAssistantRow).queryByTestId("message-token-usage")).toBeNull();

      // 1b. 点击用户消息和助手消息的「复制」按钮写入剪贴板并切换为「已复制」
      const userCopyBtn = within(userActionsBar).getByTestId("msg-action-copy");
      fireEvent.click(userCopyBtn);
      await waitFor(() => {
        expect(writeTextSpy).toHaveBeenCalledWith("第一回合消息");
        expect(userCopyBtn.textContent).toContain("已复制");
      });

      const assistantCopyBtn = within(assistantActionsBar).getByTestId("msg-action-copy");
      fireEvent.click(assistantCopyBtn);
      await waitFor(() => {
        expect(writeTextSpy).toHaveBeenCalledWith("第一回合回复");
        expect(assistantCopyBtn.textContent).toContain("已复制");
      });

      // 2. 点击第二条用户消息「回退到此处前」打开二次确认弹窗，校验文件变更清单、选项与非文件副作用警示
      const secondUserRow = document.querySelector('[data-user-message-id="u2"]') as HTMLElement;
      const secondUserRewind = within(secondUserRow).getByTestId("msg-action-rewind");
      expect(secondUserRewind.textContent).toContain("回退到此处前");
      fireEvent.click(secondUserRewind);

      const dialog = screen.getByTestId("message-action-dialog");
      expect(dialog.textContent).toContain("仅回退对话");
      expect(dialog.textContent).toContain("回退对话并还原该回合文件变更");
      expect(dialog.textContent).toContain("/created-in-turn2.ts");
      expect(dialog.textContent).toContain("新建文件（还原将删除）");
      expect(within(dialog).getByTestId("rewind-nonfile-warning").textContent).toContain("无法自动撤回");

      fireEvent.click(within(dialog).getByTestId("rewind-mode-restore-files"));
      fireEvent.click(within(dialog).getByTestId("message-action-confirm-btn"));

      await waitFor(() => {
        expect(call).toHaveBeenCalledWith("session.rewind", {
          sessionId: "sess-rewind-1",
          beforeMessageId: "u2",
          restoreFiles: true
        });
      });

      // 3. 验证行内编辑用户消息重发触发 session.editAndResend
      fireEvent.click(within(firstUserRow).getByTestId("msg-action-edit"));
      const editBox = within(firstUserRow).getByTestId("user-message-edit-input");
      fireEvent.change(editBox, { target: { value: "修改后的第一回合消息" } });
      fireEvent.click(within(firstUserRow).getByTestId("user-message-edit-submit"));

      await waitFor(() => {
        expect(call).toHaveBeenCalledWith("session.editAndResend", {
          sessionId: "sess-rewind-1",
          messageId: "u1",
          content: "修改后的第一回合消息",
          attachments: [],
          restoreFiles: false
        });
      });

      // 4. 模拟通过 applyEventEnvelope 接收 session.rewound（seq=8 > lastSeenSeq）并校验后续事件不被忽略
      act(() => {
        useHarnessStore.getState().applyEventEnvelope({
          seq: 8,
          sessionId: "sess-rewind-1",
          runId: "r-rewind",
          timestamp: now,
          event: {
            type: "session.rewound",
            toSeq: 3,
            checkpointId: "cp-turn-1",
            restoredFiles: ["/created-in-turn2.ts"]
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 9,
          sessionId: "sess-rewind-1",
          runId: "r-after-rewind",
          timestamp: now,
          event: {
            type: "checkpoint.recorded",
            checkpointId: "cp-turn-after-rewind",
            userMessageId: "u1",
            assistantMessageId: "a1",
            messageCount: 2
          }
        });
      });

      expect(useHarnessStore.getState().lastSeenSeq).toBe(9);
      expect(useHarnessStore.getState().checkpoints.some((c) => c.checkpointId === "cp-turn-after-rewind")).toBe(true);
      void subscribedHandler;

      // 5. 验证「从此分叉」调用 session.fork 并切换会话
      fireEvent.click(within(firstUserRow).getByTestId("msg-action-fork"));
      await waitFor(() => {
        expect(call).toHaveBeenCalledWith(
          "session.fork",
          expect.objectContaining({
            sessionId: "sess-rewind-1",
            messageId: "u1"
          })
        );
        expect(useHarnessStore.getState().activeSessionId).toBe("sess-forked-1");
      });
    } finally {
      if (originalClipboardDescriptor) {
        Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
    }
  });

  it("ComposerDock selects the model default reasoning level and applies overrides only to the session", async () => {
    const now = "2026-11-26T00:00:00.000Z";
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.updateMode") {
        return {
          id: String(params?.sessionId ?? "sess-103-a"),
          title: "Session A",
          status: "idle" as const,
          permissionMode: "auto" as const,
          modelId: "m-reason",
          reasoningEffort: params?.reasoningEffort === null ? undefined : params?.reasoningEffort,
          workspaceRoot: "/workspace",
          lastSeq: 1,
          createdAt: now,
          updatedAt: now
        };
      }
      if (method === "session.create") {
        return {
          id: "sess-103-created",
          title: "New Fast Session",
          status: "idle" as const,
          permissionMode: "auto" as const,
          modelId: "m-reason",
          reasoningEffort: params?.reasoningEffort,
          workspaceRoot: "/workspace",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        };
      }
      if (method === "session.get") {
        const sid = String(params?.sessionId ?? "sess-103-created");
        return {
          session: useHarnessStore.getState().sessions.find((s) => s.id === sid) ?? {
            id: sid,
            title: "New Fast Session",
            status: "idle",
            permissionMode: "auto",
            modelId: "m-reason",
            reasoningEffort: "off",
            workspaceRoot: "/workspace",
            lastSeq: 0,
            createdAt: now,
            updatedAt: now
          },
          events: [],
          todos: [],
          diffs: [],
          artifacts: []
        };
      }
      if (method === "session.context") {
        return { categories: [], totalTokens: 128000, usedTokens: 1200, remainingTokens: 126800 };
      }
      return {};
    });

    const reasoningModel = {
      id: "m-reason",
      providerId: "p-mock",
      provider: "mock" as const,
      model: "mock-echo-agent",
      label: "Reasoning Pro",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["off", "low", "medium", "high", "xhigh"] as Array<
        "off" | "low" | "medium" | "high" | "xhigh"
      >,
      reasoningEffort: "high" as const,
      contextWindowTokens: 128_000,
      maxOutputTokens: 16_384,
      temperature: 0.2,
      fallbackModels: []
    };

    useHarnessStore.setState({
      authStatus: "authenticated",
      connected: true,
      client: { call, subscribe: () => () => {} } as never,
      sessions: [
        {
          id: "sess-103-a",
          title: "Session A",
          status: "idle",
          permissionMode: "auto",
          modelId: "m-reason",
          workspaceRoot: "/workspace",
          lastSeq: 1,
          createdAt: now,
          updatedAt: now
        },
        {
          id: "sess-103-b",
          title: "Session B",
          status: "idle",
          permissionMode: "auto",
          modelId: "m-reason",
          reasoningEffort: "off",
          workspaceRoot: "/workspace",
          lastSeq: 1,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-103-a",
      activeSessionStatus: "idle",
      pendingSessionReasoningEffort: null,
      settings: {
        activeModelId: "m-reason",
        providers: [{ id: "p-mock", name: "Mock", type: "mock", enabled: true }],
        models: [reasoningModel],
        systemInstructions: "",
        permissionMode: "auto",
        toolPermissionRules: { allow: [], ask: [], deny: [] },
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const select = screen.getByTestId("session-reasoning-select");
    expect(select.textContent).toBe("High - 高");
    fireEvent.click(select);
    const menu = within(screen.getByRole("listbox", { name: "会话推理深度列表" }));
    expect(menu.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Off - 关闭（快速）",
      "Low - 低",
      "Medium - 中",
      "High - 高",
      "XHigh - 极高"
    ]);
    expect(menu.getByRole("option", { selected: true }).textContent).toBe("High - 高");
    expect(call).not.toHaveBeenCalledWith("session.updateMode", expect.anything());

    fireEvent.click(menu.getByRole("option", { name: "Low - 低" }));
    await waitFor(() => expect(select.textContent).toBe("Low - 低"));
    expect(call).toHaveBeenCalledWith("session.updateMode", {
      sessionId: "sess-103-a",
      reasoningEffort: "low"
    });
    expect(call).not.toHaveBeenCalledWith("settings.update", expect.anything());
    expect(useHarnessStore.getState().settings?.models[0]?.reasoningEffort).toBe("high");
    expect(useHarnessStore.getState().sessions.find((s) => s.id === "sess-103-b")?.reasoningEffort).toBe("off");

    fireEvent.click(select);
    fireEvent.click(screen.getByRole("option", { name: "High - 高" }));
    await waitFor(() => expect(select.textContent).toBe("High - 高"));
    expect(call).toHaveBeenCalledWith("session.updateMode", {
      sessionId: "sess-103-a",
      reasoningEffort: null
    });

    await act(async () => {
      useHarnessStore.setState({ activeSessionId: "sess-103-b" });
    });
    expect(select.textContent).toBe("Off - 关闭");
    fireEvent.click(select);
    expect(screen.getByRole("option", { selected: true }).textContent).toBe("Off - 关闭（快速）");

    await act(async () => {
      useHarnessStore.setState({ activeSessionId: null, pendingSessionReasoningEffort: null });
    });
    if (select.getAttribute("aria-expanded") !== "true") fireEvent.click(select);
    fireEvent.click(screen.getByRole("option", { name: "Medium - 中" }));
    expect(useHarnessStore.getState().pendingSessionReasoningEffort).toBe("medium");
    await useHarnessStore.getState().sendMessage("Initial prompt");
    expect(call).toHaveBeenCalledWith(
      "session.create",
      expect.objectContaining({ reasoningEffort: "medium" })
    );
  });

  it("keeps permission settings quiet on success while preserving rules, policy locks and warnings (#103, #446)", async () => {
    const now = "2026-11-26T00:00:00.000Z";
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "settings.update") {
        if (params?.permissionMode === "manual") throw new Error("保存权限模式失败");
        const prev = useHarnessStore.getState().settings!;
        return {
          ...prev,
          ...params
        };
      }
      return {};
    });

    useHarnessStore.setState({
      authStatus: "authenticated",
      connected: true,
      currentUser: {
        id: "u-1",
        email: "dev@acme.test",
        displayName: "Dev",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      client: { call, subscribe: () => () => {} } as never,
      settingsModalOpen: true,
      settingsFocusSection: "permissions",
      effectiveCatalog: {
        models: [],
        defaultModelId: undefined,
        policy: {
          defaultPermissionMode: "manual",
          allowedPermissionModes: ["manual", "accept_edits"],
          deniedTools: [],
          systemInstructionsPrefix: ""
        }
      },
      settings: {
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "manual",
        toolPermissionRules: { allow: [], ask: [], deny: ["mcp__personal_*"] },
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const section = screen.getByTestId("settings-permissions-section");
    expect(section).toBeTruthy();

    // 组织禁止 auto / plan / bypass_permissions，只允许 manual / accept_edits
    const defaultSelect = within(section).getByTestId(
      "settings-default-permission-mode"
    ) as HTMLButtonElement;
    const defaultOpts = readCustomSelectOptions(defaultSelect);
    const autoOpt = defaultOpts.find((o) => o.value === "auto");
    const acceptEditsOpt = defaultOpts.find((o) => o.value === "accept_edits");
    const bypassOpt = defaultOpts.find((o) => o.value === "bypass_permissions");
    expect(autoOpt?.disabled).toBe(true);
    expect(acceptEditsOpt?.disabled).toBe(false);
    expect(bypassOpt?.disabled).toBe(true);

    expect(within(section).queryByTestId("settings-org-denied-tools")).toBeNull();
    expect(section.textContent).not.toMatch(/通配符|变更前始终询问确认|优先级|匹配的工具|暂未配置/);
    for (const input of within(section).getAllByRole("textbox")) {
      expect(input.getAttribute("placeholder")).toBe("工具名称");
    }
    expect(within(section).queryByRole("button", { name: /^\+.*\*/ })).toBeNull();

    selectCustomSelectOption(defaultSelect, "accept_edits");
    await waitFor(() => {
      expect(defaultSelect.getAttribute("data-value")).toBe("accept_edits");
      expect(defaultSelect.disabled).toBe(false);
    });
    expect(within(section).queryByTestId("settings-permissions-feedback")).toBeNull();

    selectCustomSelectOption(defaultSelect, "manual");
    expect((await within(section).findByRole("alert")).textContent).toBe("保存权限模式失败");
    expect(defaultSelect.getAttribute("data-value")).toBe("accept_edits");

    const removeRule = within(section).getByRole("button", { name: "移除拒绝规则 mcp__personal_*" });
    fireEvent.click(removeRule);
    await waitFor(() => {
      expect(within(section).queryByRole("button", { name: "移除拒绝规则 mcp__personal_*" })).toBeNull();
      expect(defaultSelect.disabled).toBe(false);
    });
    expect(within(section).queryByTestId("settings-permissions-feedback")).toBeNull();

    const catalog = useHarnessStore.getState().effectiveCatalog!;
    act(() => {
      useHarnessStore.setState({
        effectiveCatalog: {
          ...catalog,
          policy: { ...catalog.policy!, deniedTools: ["execute", "mcp__danger_*"] }
        }
      });
    });
    const orgDeniedBox = within(section).getByTestId("settings-org-denied-tools");
    expect(orgDeniedBox.textContent).toBe("组织策略禁用列表executemcp__danger_*");

    fireEvent.change(within(section).getByTestId("tool-rule-input-allow"), {
      target: { value: "write_file" }
    });
    fireEvent.click(within(section).getByTestId("tool-rule-add-allow"));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("settings.update", {
        toolPermissionRules: { allow: ["write_file"], ask: [], deny: [] }
      });
      expect(defaultSelect.disabled).toBe(false);
    });
    expect(within(section).queryByTestId("settings-permissions-feedback")).toBeNull();

    fireEvent.change(within(section).getByTestId("tool-rule-input-allow"), {
      target: { value: "execute" }
    });
    fireEvent.click(within(section).getByTestId("tool-rule-add-allow"));
    expect((await within(section).findByRole("alert")).textContent).toBe("组织策略仍会拦截：execute。");
    expect(within(section).getByRole("button", { name: "移除允许规则 execute" })).toBeTruthy();
  });
});

describe("#182 技能列表与详情使用 frontmatter name 作为显示名", () => {
  it("#182 CustomizeSkillsSection 与 RightInspector 展示 frontmatter name 且启停按目录 id 调用 skills.toggle", async () => {
    const initialSkills: SkillSummary[] = [
      {
        id: "example-skill",
        name: "示例技能",
        description: "用于展示 frontmatter name 的示例技能",
        path: "/skills/example-skill/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 35
      }
    ];
    let currentSkills = [...initialSkills];
    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "skills.list") return currentSkills;
      if (method === "skills.toggle") {
        const p = params as { id: string; enabled: boolean };
        currentSkills = currentSkills.map((s) => (s.id === p.id ? { ...s, enabled: p.enabled } : s));
        return currentSkills.find((s) => s.id === p.id)!;
      }
      if (method === "workspace.contextPreview") {
        const active = currentSkills.filter((s) => s.enabled !== false);
        return {
          usedTokens: 100,
          totalTokens: 100_000,
          usedPercent: 0.1,
          reservedTokens: 15_000,
          reservedPercent: 15,
          allocatedTokens: 15_100,
          allocatedPercent: 15.1,
          freeTokens: 84_900,
          freePercent: 84.9,
          categories: [
            { key: "skills", label: "Skills", tokens: active.reduce((a, s) => a + s.tokensEstimate, 0), percent: 0.1, color: "#D19A45" }
          ],
          mcpToolsList: [],
          skillsList: active.map((s) => ({
            id: s.id,
            name: s.name,
            source: s.path,
            tokens: s.tokensEstimate
          })),
          memoryFilesList: []
        };
      }
      return {};
    });

    useHarnessStore.setState({
      client: { call } as never,
      activeSessionId: null,
      rightInspectorOpen: true,
      customizeModalOpen: true,
      skills: currentSkills,
      memories: [],
      contextSnapshot: {
        usedTokens: 100,
        totalTokens: 100_000,
        usedPercent: 0.1,
        reservedTokens: 15_000,
        reservedPercent: 15,
        allocatedTokens: 15_100,
        allocatedPercent: 15.1,
        freeTokens: 84_900,
        freePercent: 84.9,
        categories: [{ key: "skills", label: "Skills", tokens: 35, percent: 0.1, color: "#D19A45" }],
        mcpToolsList: [],
        skillsList: [
          { id: "example-skill", name: "示例技能", source: "/skills/example-skill/SKILL.md", tokens: 35 }
        ],
        memoryFilesList: []
      } as never
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(
      <>
        <RightInspector platformBridge={bridge} />
        <CustomizeModal />
      </>
    );

    const skillCard = screen.getByTestId("skill-item-example-skill");
    expect(skillCard.textContent).toContain("示例技能");
    // #541 Skill 描述默认最多两行截断，保持卡片高度稳定
    const skillDesc = screen.getByTestId("skill-description-example-skill");
    expect(skillDesc.className).toContain("line-clamp-2");

    // 右侧检查器上下文资产清单也展示 frontmatter name
    fireEvent.click(screen.getByTestId("inspector-context-toggle"));
    const inspectorSkillsBtn = document.querySelector(
      'button[aria-controls="context-assets-skills"]'
    ) as HTMLButtonElement;
    expect(inspectorSkillsBtn).toBeTruthy();
    fireEvent.click(inspectorSkillsBtn);
    const inspectorSkillsList = document.getElementById("context-assets-skills");
    expect(inspectorSkillsList?.textContent).toContain("示例技能");

    // 切换开关使用目录 id "example-skill"
    fireEvent.click(screen.getByRole("switch", { name: "停用 Skill 示例技能" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("skills.toggle", { id: "example-skill", enabled: false });
    });
  });

  it("#183 SettingsMcpSection 展示发现的 Resources 与 Prompts、支持资源预览与 Prompt 应用及局部错误隔离", async () => {
    let serverSettings: HarnessSettings = {
      activeModelId: "prov-mock::mock-echo-agent",
      providers: [
        {
          id: "prov-mock",
          name: "Mock Provider",
          type: "mock",
          enabled: true
        }
      ],
      models: [
        {
          id: "prov-mock::mock-echo-agent",
          providerId: "prov-mock",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock Agent",
          enabled: true,
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ],
      systemInstructions: "",
      permissionMode: "auto",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [
        {
          id: "rich-srv",
          name: "Rich MCP",
          transport: "streamable_http",
          url: "http://127.0.0.1:4100/mcp",
          enabled: true,
          toolCount: 1
        },
        {
          id: "tools-srv",
          name: "Tools Only MCP",
          transport: "streamable_http",
          url: "http://127.0.0.1:4101/mcp",
          enabled: true,
          toolCount: 1
        },
        {
          id: "partial-srv",
          name: "Partial Err MCP",
          transport: "streamable_http",
          url: "http://127.0.0.1:4102/mcp",
          enabled: true,
          toolCount: 2
        }
      ],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "settings.get") return serverSettings;
      if (method === "mcp.test") {
        const p = params as { id?: string };
        if (p.id === "rich-srv") {
          serverSettings = {
            ...serverSettings,
            mcpServers: serverSettings.mcpServers.map((s) =>
              s.id === "rich-srv"
                ? { ...s, toolCount: 1, resourceCount: 1, promptCount: 2, lastTestStatus: "ok" }
                : s
            )
          };
          return {
            ok: true,
            latencyMs: 14,
            toolCount: 1,
            tools: [{ name: "doc_ping", description: "Ping" }],
            resourceCount: 1,
            resources: [
              {
                uri: "docs://release-notes",
                name: "release-notes",
                title: "发布说明",
                description: "最新版本摘要"
              }
            ],
            promptCount: 2,
            prompts: [
              {
                name: "summarize_release",
                title: "总结发布说明",
                description: "一键生成更新汇总",
                arguments: []
              },
              {
                name: "review_topic",
                title: "核查指定主题",
                description: "按参数生成核查指令",
                arguments: [{ name: "topic", description: "检查主题", required: true }]
              }
            ],
            testedAt: "2026-12-01T10:00:00.000Z"
          };
        }
      }
      if (method === "mcp.listCapabilities") {
        const p = (params ?? {}) as { serverId?: string };
        if (p.serverId === "tools-srv") {
          return [
            {
              serverId: "tools-srv",
              serverName: "Tools Only MCP",
              enabled: true,
              resources: [],
              prompts: [],
              discoveredAt: "2026-12-01T10:00:00.000Z"
            }
          ];
        }
        if (p.serverId === "partial-srv") {
          return [
            {
              serverId: "partial-srv",
              serverName: "Partial Err MCP",
              enabled: true,
              resources: [],
              resourcesError: "资源接口不可达（已脱敏）",
              prompts: [
                {
                  name: "review_topic",
                  title: "核查指定主题",
                  description: "按参数生成核查指令",
                  arguments: [{ name: "topic", description: "检查主题", required: true }]
                }
              ],
              discoveredAt: "2026-12-01T10:00:00.000Z"
            }
          ];
        }
        return [];
      }
      if (method === "mcp.readResource") {
        return {
          serverId: "rich-srv",
          serverName: "Rich MCP",
          uri: "docs://release-notes",
          contents: [
            { uri: "docs://release-notes", mimeType: "text/markdown", text: "RESOURCE-PREVIEW-183" }
          ]
        };
      }
      if (method === "mcp.getPrompt") {
        const p = params as { serverId: string; name: string; arguments?: Record<string, string> };
        const text =
          p.name === "review_topic"
            ? `核查主题：${p.arguments?.topic ?? ""}`
            : "总结最近一次发布的全部亮点";
        return {
          serverId: p.serverId,
          serverName: "Rich MCP",
          name: p.name,
          messages: [{ role: "user", text }],
          renderedText: text
        };
      }
      if (method === "session.create") {
        return {
          id: "sess-183-ui",
          title: "新会话",
          status: "idle",
          workspaceRoot: "/repo",
          createdAt: "2026-12-01T10:00:00.000Z",
          updatedAt: "2026-12-01T10:00:00.000Z",
          lastSeq: 0
        };
      }
      if (method === "session.get") {
        return {
          session: {
            id: "sess-183-ui",
            title: "新会话",
            status: "idle",
            workspaceRoot: "/repo",
            createdAt: "2026-12-01T10:00:00.000Z",
            updatedAt: "2026-12-01T10:00:00.000Z",
            lastSeq: 0
          },
          events: [],
          todos: [],
          diffs: [],
          artifacts: []
        };
      }
      if (method === "session.list") {
        return [];
      }
      if (method === "session.send") {
        return { runId: "run-183", accepted: true };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        setBaseUrl: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310",
        getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s1"
      } as never,
      connected: true,
      executionMode: "local-daemon",
      settings: serverSettings,
      settingsModalOpen: true,
      activeSessionId: null,
      activeSessionStatus: "idle",
      pendingComposerInsertion: null,
      toastMessage: null,
      mcpCapabilitiesByServer: {},
      mcpCapabilitiesLoadingByServer: {}
    });

    render(<SettingsMcpSection modalOpen />);

    // 1. 仅提供 Tools 的连接器：展开后无报错，空态克制
    fireEvent.click(screen.getByTestId("mcp-capabilities-toggle-tools-srv"));
    await waitFor(() => {
      const toolsCaps = screen.getByTestId("mcp-capabilities-tools-srv");
      expect(toolsCaps.textContent).toContain("暂无可用资源或提示词");
      expect(within(toolsCaps).queryByRole("alert")).toBeNull();
    });

    // 2. 富能力连接器：点击快捷测试后自动展示 Resources & Prompts 与资源内容预览
    fireEvent.click(screen.getByRole("button", { name: "测试连接器 Rich MCP" }));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-tool-count-rich-srv").textContent).toContain("1 个资源");
      expect(screen.getByTestId("mcp-tool-count-rich-srv").textContent).toContain("2 个提示词");
      expect(screen.getByTestId("mcp-capabilities-rich-srv").textContent).toContain("发布说明");
    });

    fireEvent.click(screen.getByRole("button", { name: "预览资源 发布说明" }));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-resource-preview-rich-srv").textContent).toContain(
        "RESOURCE-PREVIEW-183"
      );
    });

    // 3. 一键应用无参 Prompt 到输入框
    fireEvent.click(screen.getByTestId("mcp-prompt-fill-rich-srv-summarize_release"));
    await waitFor(() => {
      expect(useHarnessStore.getState().settingsModalOpen).toBe(false);
      expect(useHarnessStore.getState().pendingComposerInsertion?.text).toBe(
        "总结最近一次发布的全部亮点"
      );
      expect(useHarnessStore.getState().toastMessage?.text).toContain("总结发布说明");
    });

    // 4. 局部异常连接器：展示脱敏错误的同时保留已发现 Prompt，支持填参校验并发送
    fireEvent.click(screen.getByTestId("mcp-capabilities-toggle-partial-srv"));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-resources-error-partial-srv").textContent).toContain(
        "资源接口不可达（已脱敏）"
      );
    });

    const partialCap = screen.getByTestId("mcp-capabilities-partial-srv");
    fireEvent.click(within(partialCap).getByRole("button", { name: "配置并应用提示词 review_topic" }));
    fireEvent.click(within(partialCap).getByTestId("mcp-prompt-send-partial-srv-review_topic"));
    expect(partialCap.textContent).toContain("请填写必填参数：topic");

    fireEvent.change(within(partialCap).getByLabelText("提示词 review_topic 参数 topic"), {
      target: { value: "沙箱策略" }
    });
    fireEvent.click(within(partialCap).getByTestId("mcp-prompt-send-partial-srv-review_topic"));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        "session.send",
        expect.objectContaining({
          content: "核查主题：沙箱策略"
        })
      );
    });
  });

  it("#183 RightInspector 支持展开连接器资源与提示词并应用到输入框", async () => {
    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "mcp.listCapabilities") {
        return [
          {
            serverId: "insp-mcp",
            serverName: "Inspector Docs",
            enabled: true,
            resources: [
              { uri: "docs://api", name: "api-ref", title: "API 参考", description: "接口文档" }
            ],
            prompts: [
              { name: "explain_api", title: "解释接口", description: "说明参数含义", arguments: [] }
            ],
            discoveredAt: "2026-12-01T10:00:00.000Z"
          }
        ];
      }
      if (method === "mcp.getPrompt") {
        const p = params as { serverId: string; name: string };
        return {
          serverId: p.serverId,
          serverName: "Inspector Docs",
          name: p.name,
          messages: [{ role: "user", text: "请详细解释 docs://api 接口用法" }],
          renderedText: "请详细解释 docs://api 接口用法"
        };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        setBaseUrl: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310",
        getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s1"
      } as never,
      rightInspectorOpen: true,
      activeSessionId: null,
      pendingComposerInsertion: null,
      toastMessage: null,
      mcpCapabilitiesByServer: {},
      mcpCapabilitiesLoadingByServer: {},
      settings: {
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [
          {
            id: "insp-mcp",
            name: "Inspector Docs",
            transport: "streamable_http",
            url: "http://127.0.0.1:4200/mcp",
            enabled: true,
            toolCount: 1
          }
        ],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<RightInspector platformBridge={bridge} />);

    fireEvent.click(screen.getByTestId("inspector-mcp-toggle"));
    fireEvent.click(screen.getByTestId("inspector-mcp-cap-toggle-insp-mcp"));

    await waitFor(() => {
      const capPanel = screen.getByTestId("inspector-mcp-capabilities-insp-mcp");
      expect(capPanel.textContent).toContain("API 参考");
      expect(capPanel.textContent).toContain("解释接口");
    });

    fireEvent.click(screen.getByTestId("mcp-prompt-fill-insp-mcp-explain_api"));
    await waitFor(() => {
      expect(useHarnessStore.getState().pendingComposerInsertion?.text).toBe(
        "请详细解释 docs://api 接口用法"
      );
      expect(useHarnessStore.getState().toastMessage?.text).toContain("解释接口");
    });
  });

  it("云端模式隐藏目录选择器/+添加文件夹/Worktree/工作区UI，本机模式保留目录选择，且 mountFolder 云端报错 (#246)", async () => {
    const now = "2026-12-01T00:00:00.000Z";
    const orgMock = {
      id: "org-246",
      slug: "org-246",
      name: "Org 246",
      status: "active" as const,
      defaultPermissionMode: "auto" as const,
      allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"] as PermissionMode[],
      maxSandboxes: 10,
      maxRunningSandboxes: 5,
      maxRunningSessionSpaces: 5,
      maxRetainedSessionSpaces: 10,
      sessionSpaceRetentionDays: 30,
      sandboxImage: "tracking-harness-sandbox:latest",
      systemInstructionsPrefix: "",
      createdAt: now,
      updatedAt: now
    };
    const userMock = {
      id: "u-246",
      email: "u246@example.com",
      displayName: "Cloud User",
      platformRole: "user" as const,
      status: "active" as const,
      createdAt: now
    };

    // 1. 云端模式：隐藏目录挂载触发器、+ 菜单中“添加文件夹”、Worktree 开关，且 mountFolder 拒绝执行
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      authStatus: "authenticated",
      executionMode: "cloud",
      currentUser: userMock,
      activeOrg: orgMock,
      connected: true,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      activeSessionId: null,
      sessions: [],
      workspaces: [],
      activeWorkspaceId: null,
      environment: {
        hostLabel: "云端沙箱",
        mode: "sandbox",
        platform: "linux",
        workspaceRoots: ["/workspace"],
        activeRoot: "/workspace",
        gitRepoRoot: "/workspace",
        gitBranch: "main",
        vncAvailable: false
      }
    });

    const cloudBridge = createBrowserPlatformBridge({
      isDesktop: false,
      platform: "web",
      runtimeMode: "cloud",
      requireControlCenterAuth: true
    });
    const view = render(<WorkbenchLayout platformBridge={cloudBridge} />);

    expect(screen.queryByTestId("composer-workspace-btn")).toBeNull();
    expect(screen.queryByTestId("composer-worktree-toggle")).toBeNull();
    expect(screen.queryByTestId("desktop-cloud-workspace-bar")).toBeNull();
    expect(screen.queryByTestId("environment-workspace-label")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    const plusMenu = screen.getByTestId("composer-plus-menu");
    expect(within(plusMenu).queryByText("添加文件夹")).toBeNull();
    expect(within(plusMenu).getByText("添加文件或图片")).toBeTruthy();
    expect(within(plusMenu).getByText("斜杠命令")).toBeTruthy();

    await expect(useHarnessStore.getState().mountFolder("/tmp/forbidden")).rejects.toThrow(
      "云端会话不支持切换工作目录"
    );

    view.unmount();
    cleanup();

    // 2. 本机模式：保留目录选择器与 + 菜单中的“添加文件夹”
    useHarnessStore.setState({
      executionMode: "local-daemon",
      authStatus: "authenticated",
      currentUser: {
        id: "u-246",
        email: "u246@example.com",
        displayName: "U246",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      environment: {
        hostLabel: "本机",
        mode: "local",
        platform: "win32",
        workspaceRoots: ["D:/repo"],
        activeRoot: "D:/repo",
        gitRepoRoot: "D:/repo",
        gitBranch: "main",
        vncAvailable: false
      }
    });
    const localBridge = createBrowserPlatformBridge({
      isDesktop: true,
      platform: "windows",
      runtimeMode: "local-daemon",
      localDaemonUrl: "http://127.0.0.1:14310",
      requireControlCenterAuth: true
    });
    render(<WorkbenchLayout platformBridge={localBridge} />);

    expect(screen.getByTestId("composer-workspace-btn")).toBeTruthy();
    expect(screen.getByTestId("environment-workspace-label").textContent).toBe("D: · repo");
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    const localPlusMenu = screen.getByTestId("composer-plus-menu");
    expect(within(localPlusMenu).getByText("添加文件夹")).toBeTruthy();
  });

  it("#242 CustomizeSkillsSection 空态去除路径说明书且新建技能模板不包含教学占位句", () => {
    useHarnessStore.setState({
      customizeModalOpen: true,
      skills: [],
      memories: []
    });

    render(<CustomizeModal />);

    expect(screen.getByText("还没有技能")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "新建技能" }).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole("button", { name: "导入技能" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("请将包含");
    expect(document.body.textContent).not.toContain(".tracking-harness/skills/");
    expect(document.body.textContent).not.toContain(".agents/skills/");
    expect(document.body.textContent).not.toContain("~/.agents/skills/");

    fireEvent.click(screen.getAllByRole("button", { name: "新建技能" })[0]!);
    const editor = screen.getByLabelText("新建技能 SKILL.md 编辑器") as HTMLTextAreaElement;
    expect(editor.value).toContain("---");
    expect(editor.value).toContain("name:");
    expect(editor.value).toContain("description:");
    expect(editor.value).toContain("# ");
    expect(editor.value).not.toContain("描述该技能的适用场景与核心能力。");
    expect(editor.value).not.toContain("在此编写技能执行步骤与约束。");
  });

  it("#244 Customize 记忆空态与技能分组标题不展示目录路径教学", () => {
    useHarnessStore.setState({
      customizeModalOpen: true,
      memories: [],
      skills: [
        {
          id: "proj-skill",
          name: "proj-skill",
          description: "项目技能",
          path: "/skills/proj-skill/SKILL.md",
          scope: "project",
          enabled: true,
          tokensEstimate: 20
        },
        {
          id: "global-skill",
          name: "global-skill",
          description: "全局技能",
          path: "/global-skills/global-skill/SKILL.md",
          scope: "global",
          enabled: true,
          tokensEstimate: 25
        }
      ]
    });

    render(<CustomizeModal />);

    expect(screen.getByText("还没有记忆文件")).toBeTruthy();
    expect(screen.getByRole("button", { name: "创建 AGENTS.md" })).toBeTruthy();
    expect(screen.getByText("项目级作用域（1）")).toBeTruthy();
    expect(screen.getByText("全局作用域（1）")).toBeTruthy();
    expect(document.body.textContent).not.toContain("在工作区根目录创建");
    expect(document.body.textContent).not.toContain(".tracking-harness/skills · .agents/skills");
    expect(document.body.textContent).not.toContain("~/.tracking-harness/skills · ~/.agents/skills");
  });

  it("#345 LeftSidebar 账户菜单内置浅色/深色/跟随系统三档主题且移除底栏两态切换按钮", () => {
    const originalMatchMedia = window.matchMedia;
    let darkMatches = true;
    const listeners: Array<() => void> = [];
    window.matchMedia = vi.fn(() => ({
      matches: darkMatches,
      media: "(prefers-color-scheme: dark)",
      onchange: null,
      addEventListener: (_ev: string, fn: () => void) => {
        listeners.push(fn);
      },
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn()
    })) as unknown as typeof window.matchMedia;

    try {
      useHarnessStore.setState({
        leftSidebarOpen: true,
        themePreference: "light",
        theme: "light",
        currentUser: {
          id: "u-345",
          email: "ux345@example.com",
          displayName: "韩大哥",
          platformRole: "user",
          status: "active",
          createdAt: "2026-12-04T00:00:00.000Z"
        },
        activeOrg: {
          id: "org-345",
          name: "研发效能",
          slug: "rd-eff",
          status: "active",
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["manual", "auto", "plan", "accept_edits"],
          maxSandboxes: 5,
          maxRunningSandboxes: 3,
          maxRunningSessionSpaces: 3,
          maxRetainedSessionSpaces: 5,
          sessionSpaceRetentionDays: 14,
          sandboxImage: "tracking-harness/sandbox:latest",
          systemInstructionsPrefix: "",
          createdAt: "2026-12-04T00:00:00.000Z",
          updatedAt: "2026-12-04T00:00:00.000Z"
        }
      });

      render(
        <ContextMenuProvider>
          <LeftSidebar />
          <SettingsModal />
        </ContextMenuProvider>
      );

      // 底栏不再出现两态太阳/月亮按钮
      expect(screen.queryByTitle("切换到深色主题")).toBeNull();
      expect(screen.queryByTitle("切换到浅色主题")).toBeNull();

      // 打开左下角账户菜单并选「跟随系统」
      fireEvent.click(screen.getByTestId("sidebar-account-trigger"));
      const systemBtn = screen.getByTestId("sidebar-theme-option-system");
      expect(systemBtn.textContent).toBe("跟随系统");
      fireEvent.click(systemBtn);

      expect(useHarnessStore.getState().themePreference).toBe("system");
      expect(useHarnessStore.getState().theme).toBe("dark");
      expect(document.documentElement.classList.contains("dark")).toBe(true);
      expect(systemBtn.getAttribute("aria-pressed")).toBe("true");

      // 关闭菜单后切回浅色系统偏好，仍保持跟随系统
      fireEvent.keyDown(window, { key: "Escape" });
      darkMatches = false;
      act(() => {
        useHarnessStore.getState().setThemePreference("system");
      });
      expect(useHarnessStore.getState().themePreference).toBe("system");
      expect(useHarnessStore.getState().theme).toBe("light");
      expect(document.documentElement.classList.contains("dark")).toBe(false);

      // 与设置页双向同步
      fireEvent.click(screen.getByTitle("设置"));
      const appearanceSection = screen.getByTestId("settings-appearance-section");
      expect(
        within(appearanceSection).getByRole("radio", { name: "跟随系统" }).getAttribute("aria-checked")
      ).toBe("true");
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("#347 SidebarListRow 统一封装侧栏整行悬停/选中背景并将右侧操作收入同一容器内", () => {
    const onMainClick = vi.fn();
    const onActionClick = vi.fn();
    const { rerender } = render(
      <SidebarListRow
        data-testid="unit-sidebar-row"
        onClick={onMainClick}
        actions={
          <SidebarRowActionButton
            revealOnHover
            aria-label="行操作"
            onClick={onActionClick}
          >
            <span>操作</span>
          </SidebarRowActionButton>
        }
      >
        <span>行标题</span>
      </SidebarListRow>
    );

    const row = screen.getByTestId("unit-sidebar-row");
    const mainBtn = screen.getByRole("button", { name: "行标题" });
    const actionBtn = screen.getByRole("button", { name: "行操作" });
    expect(row.className).toContain("rounded-lg");
    expect(row.className).toContain("hover:bg-hover");
    expect(row.contains(mainBtn)).toBe(true);
    expect(row.contains(actionBtn)).toBe(true);
    expect(mainBtn.className).not.toContain("hover:bg-hover");
    expect(actionBtn.className).not.toContain("hover:bg-hover");
    expect(actionBtn.className).toContain("hover:bg-status-neutral-bg");
    expect(actionBtn.className).toContain("group-hover/row:opacity-100");

    fireEvent.click(mainBtn);
    fireEvent.click(actionBtn);
    expect(onMainClick).toHaveBeenCalledTimes(1);
    expect(onActionClick).toHaveBeenCalledTimes(1);

    rerender(
      <SidebarListRow
        data-testid="unit-sidebar-row"
        active
        onClick={onMainClick}
      >
        <span>行标题</span>
      </SidebarListRow>
    );
    expect(screen.getByTestId("unit-sidebar-row").className).toContain("bg-active");
    expect(screen.getByRole("button", { name: "行标题" }).className).not.toContain("hover:bg-hover");
  });

  it("#347 LeftSidebar 新建对话、Bot、群聊、普通对话（含置顶/归档）及分组/分段标题共用统一行容器且保留全部操作", async () => {
    const now = "2026-12-04T12:00:00.000Z";
    const realCreateNewSession = useHarnessStore.getState().createNewSession;
    const createNewSessionSpy = vi.fn(async () => undefined);

    const botSession: SessionSummary = {
      id: "sess-bot-347",
      title: "巡检 Bot",
      kind: "bot_dm",
      botId: "bot-347",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 1,
      isUnread: false,
      isPinned: false,
      isArchived: false,
      createdAt: now,
      updatedAt: now
    };
    const groupSession: SessionSummary = {
      id: "sess-grp-347",
      title: "研发协同群",
      kind: "group",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 1,
      isUnread: false,
      isPinned: false,
      isArchived: false,
      participants: [{ type: "bot", id: "bot-347", name: "巡检 Bot" }],
      createdAt: now,
      updatedAt: now
    };
    const pinnedSession: SessionSummary = {
      id: "sess-pin-347",
      title: "置顶任务347",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 1,
      isUnread: false,
      isPinned: true,
      isArchived: false,
      createdAt: now,
      updatedAt: now
    };
    const chatSession: SessionSummary = {
      id: "sess-chat-347",
      title: "普通对话347",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 1,
      isUnread: false,
      isPinned: false,
      isArchived: false,
      createdAt: now,
      updatedAt: now
    };
    const archivedSession: SessionSummary = {
      id: "sess-arch-347",
      title: "已归档对话347",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 1,
      isUnread: false,
      isPinned: false,
      isArchived: true,
      createdAt: now,
      updatedAt: now
    };
    const customGroup: SessionGroup = {
      id: "sgrp-347",
      name: "架构研究347",
      sortOrder: 0,
      createdAt: now,
      updatedAt: now
    };
    const preset347: EnvironmentPreset = {
      id: "preset-347",
      name: "测试预设347",
      workspaceRoots: ["/repo"],
      connectorIds: [],
      permissionMode: "auto",
      createdAt: now
    };

    try {
      useHarnessStore.setState({
        leftSidebarOpen: true,
        executionMode: "local-daemon",
        sessionsLoading: false,
        activeSessionId: chatSession.id,
        loadingSessionId: null,
        sessions: [botSession, groupSession, pinnedSession, chatSession, archivedSession],
        sessionGroups: [customGroup],
        presets: [preset347],
        bots: [
          {
            id: "bot-347",
            name: "巡检 Bot",
            instructions: "",
            dmSessionId: botSession.id,
            isOwner: true,
            createdAt: now,
            updatedAt: now
          }
        ],
        environment: {
          hostLabel: "本机",
          mode: "local",
          platform: "win32",
          workspaceRoots: ["/repo"],
          activeRoot: "/repo",
          isGitRepo: true,
          gitRepoRoot: "/repo",
          gitBranch: "main",
          vncAvailable: false
        },
        createNewSession: createNewSessionSpy as never
      });

      const { rerender } = render(
        <ContextMenuProvider>
          <LeftSidebar />
        </ContextMenuProvider>
      );

      const sidebar = screen.getByLabelText("左侧导航栏");

      // 1) 本机模式下顶部「新建对话」行：主按钮与新建临时会话、预设下拉、新建 Worktree 按钮共处同一圆角容器
      const newChatBtn = within(sidebar).getByRole("button", { name: /^新建对话$/ });
      const newChatRow = newChatBtn.closest(".group\\/row") as HTMLElement;
      expect(newChatRow).toBeTruthy();
      expect(newChatRow.className).toContain("rounded-lg");
      expect(newChatRow.className).toContain("hover:bg-hover");

      const ephemeralBtn = within(sidebar).getByTestId("sidebar-new-ephemeral-session-btn");
      const presetBtn = within(sidebar).getByRole("button", { name: "从环境预设新建对话" });
      const worktreeBtn = within(sidebar).getByTestId("sidebar-new-worktree-session-btn");
      for (const btn of [newChatBtn, ephemeralBtn, presetBtn, worktreeBtn]) {
        expect(newChatRow.contains(btn)).toBe(true);
        expect(btn.className).not.toContain("hover:bg-hover");
      }

      // 打开预设下拉时整行保持高亮，子按钮使用 rowAction 轻反馈而非 bg-hover
      fireEvent.click(presetBtn);
      expect(newChatRow.className).toContain("bg-hover");
      expect(presetBtn.className).toContain("bg-status-neutral-bg");
      expect(presetBtn.className).not.toContain("bg-hover");
      fireEvent.keyDown(window, { key: "Escape" });

      fireEvent.click(newChatBtn);
      fireEvent.click(ephemeralBtn);
      fireEvent.click(worktreeBtn);
      expect(createNewSessionSpy).toHaveBeenCalledTimes(3);

      // 1b) 切到云端模式：顶栏「新建对话」旁保留可见的「新建临时会话」入口（#691），仍收敛「从环境预设新建对话」
      act(() => {
        useHarnessStore.setState({
          executionMode: "cloud",
          environment: {
            hostLabel: "云端沙箱",
            mode: "sandbox",
            platform: "linux",
            workspaceRoots: ["/repo"],
            activeRoot: "/repo",
            isGitRepo: false,
            vncAvailable: false
          }
        });
      });
      rerender(
        <ContextMenuProvider>
          <LeftSidebar />
        </ContextMenuProvider>
      );
      expect(within(sidebar).getByTestId("sidebar-new-ephemeral-session-btn")).toBeTruthy();
      expect(within(sidebar).queryByRole("button", { name: "从环境预设新建对话" })).toBeNull();
      fireEvent.click(within(sidebar).getByRole("button", { name: /^新建对话$/ }));
      expect(createNewSessionSpy).toHaveBeenCalledTimes(4);

      // 2) Bot、群聊、置顶、普通对话、已归档全部走统一 SidebarListRow
      fireEvent.click(within(sidebar).getByText("已归档"));
      for (const [sid, title, isActive] of [
        [botSession.id, "巡检 Bot", false],
        [groupSession.id, "研发协同群", false],
        [pinnedSession.id, "置顶任务347", false],
        [chatSession.id, "普通对话347", true],
        [archivedSession.id, "已归档对话347", false]
      ] as const) {
        const row = sidebar.querySelector(`[data-session-id="${sid}"]`) as HTMLElement;
        expect(row).toBeTruthy();
        expect(row.className).toContain("rounded-lg");
        if (isActive) {
          expect(row.className).toContain("bg-active");
        } else {
          expect(row.className).toContain("hover:bg-hover");
        }
        const mainBtn = within(row).getByRole("button", { name: title });
        const moreBtn = within(row).getByRole("button", { name: `对话操作：${title}` });
        expect(mainBtn.className).not.toContain("hover:bg-hover");
        expect(moreBtn.className).not.toContain("hover:bg-hover");
        expect(moreBtn.className).not.toContain("mr-1");
        expect(moreBtn.className).toContain("hover:bg-status-neutral-bg");
      }

      // 3) Bots 分段标题、群聊分段标题与会话分组标题均同属一块圆角悬停容器，顶部不再保留「新建 Bot」(#347/#350)
      expect(within(sidebar).queryByTestId("sidebar-new-bot-btn")).toBeNull();
      const botsSection = within(sidebar).getByTestId("sidebar-cloud-bots-section");
      const botAddBtn = within(botsSection).getByTestId("sidebar-bots-section-add-btn");
      const botsHeaderRow = botAddBtn.closest(".group\\/row") as HTMLElement;
      const botsTitleBtn = within(botsHeaderRow).getByRole("button", { name: "Bots" });
      expect(botsHeaderRow.className).toContain("rounded-lg");
      expect(botsHeaderRow.className).toContain("hover:bg-hover");
      expect(botsTitleBtn.className).not.toContain("hover:bg-hover");
      expect(botAddBtn.className).not.toContain("hover:bg-hover");
      expect(botAddBtn.className).not.toContain("opacity-0");
      expect(botAddBtn.className).toContain("hover:bg-status-neutral-bg");

      const groupsSection = within(sidebar).getByTestId("sidebar-cloud-groups-section");
      const groupAddBtn = within(groupsSection).getByTestId("sidebar-group-chats-section-add-btn");
      const groupHeaderRow = groupAddBtn.closest(".group\\/row") as HTMLElement;
      const groupTitleBtn = within(groupHeaderRow).getByRole("button", { name: "群聊" });
      expect(groupHeaderRow.className).toContain("rounded-lg");
      expect(groupHeaderRow.className).toContain("hover:bg-hover");
      expect(groupTitleBtn.className).not.toContain("hover:bg-hover");
      expect(groupAddBtn.className).not.toContain("hover:bg-hover");

      const sessionGroupWrap = within(sidebar).getByTestId(`sidebar-session-group-${customGroup.id}`);
      const grpSettingsBtn = within(sessionGroupWrap).getByRole("button", { name: "分组设置：架构研究347" });
      const grpHeaderRow = grpSettingsBtn.closest(".group\\/row") as HTMLElement;
      const grpToggleBtn = within(grpHeaderRow).getByRole("button", { name: "架构研究347" });
      expect(grpHeaderRow.className).toContain("rounded-lg");
      expect(grpHeaderRow.className).toContain("hover:bg-hover");
      expect(grpToggleBtn.className).not.toContain("hover:bg-hover");
      expect(grpSettingsBtn.className).not.toContain("hover:bg-hover");
      expect(grpSettingsBtn.className).toContain("hover:bg-status-neutral-bg");
    } finally {
      useHarnessStore.setState({ createNewSession: realCreateNewSession });
    }
  });
});
