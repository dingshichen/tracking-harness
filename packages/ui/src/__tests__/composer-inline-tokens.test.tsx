// @vitest-environment happy-dom
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  SessionSummary,
  SkillSummary,
  WorkspaceTreeNode
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import {
  extractDirectoryPathSet,
  findActiveAtTrigger,
  parseComposerInlineSegments,
  removeInlineTokenRange,
  splitFilePathForDisplay
} from "../components/composer/composer-inline-tokens.js";
import { readNormalizedEditorText } from "../components/composer/InlineComposerEditor.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  getComposerInputValue,
  registerUiWorkbenchHooks,
  setComposerInputValue
} from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

const SAMPLE_SKILLS: SkillSummary[] = [
  {
    id: "review-pr",
    name: "代码审查",
    description: "全面审查 Pull Request 变更",
    enabled: true,
    scope: "project",
    tokensEstimate: 240,
    path: "/.agents/skills/review-pr/SKILL.md"
  },
  {
    id: "disabled-skill",
    name: "已停用技能",
    description: "停用态不应解析为芯片",
    enabled: false,
    scope: "project",
    tokensEstimate: 120,
    path: "/.agents/skills/disabled-skill/SKILL.md"
  }
];

const SAMPLE_TREE: WorkspaceTreeNode[] = [
  {
    name: "apps",
    path: "/apps",
    kind: "directory",
    children: [
      {
        name: "web",
        path: "/apps/web",
        kind: "directory",
        children: [
          { name: "main.tsx", path: "/apps/web/main.tsx", kind: "file", size: 120 }
        ]
      },
      {
        name: "desktop",
        path: "/apps/desktop",
        kind: "directory",
        children: [
          { name: "main.tsx", path: "/apps/desktop/main.tsx", kind: "file", size: 150 }
        ]
      }
    ]
  },
  {
    name: "packages",
    path: "/packages",
    kind: "directory",
    children: [
      {
        name: "ComposerDock.tsx",
        path: "/packages/ui/src/components/ComposerDock.tsx",
        kind: "file",
        size: 800
      }
    ]
  },
  { name: "README.md", path: "/README.md", kind: "file", size: 320 }
];

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  const now = "2026-12-21T03:00:00.000Z";
  return {
    id: "sess-inline-1",
    title: "内联芯片测试会话",
    status: "idle",
    permissionMode: "auto",
    workspaceRoot: "/repo",
    lastSeq: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

describe("parseComposerInlineSegments 纯函数解析", () => {
  it("识别行首已闭合的内置命令与启用 Skill，排除路径与未闭合前缀", () => {
    const segsSkill = parseComposerInlineSegments("/review-pr 请检查改动", {
      mode: "editor",
      activeCaretOffset: 15,
      skills: SAMPLE_SKILLS
    });
    expect(segsSkill[0]).toMatchObject({
      type: "slash",
      kind: "skill",
      raw: "/review-pr",
      label: "review-pr"
    });
    expect(segsSkill[1]).toEqual({
      type: "text",
      text: " 请检查改动",
      start: 10,
      end: 16
    });

    // 未闭合输入（正在打字筛选）不提前芯片化
    const segsTyping = parseComposerInlineSegments("/review-pr", {
      mode: "editor",
      activeCaretOffset: 10,
      skills: SAMPLE_SKILLS
    });
    expect(segsTyping.every((s) => s.type === "text")).toBe(true);

    // 停用 Skill 与系统路径不误判为指令芯片
    const segsDisabled = parseComposerInlineSegments("/disabled-skill 测试", {
      mode: "editor",
      activeCaretOffset: 18,
      skills: SAMPLE_SKILLS
    });
    expect(segsDisabled.every((s) => s.type === "text")).toBe(true);

    const segsPath = parseComposerInlineSegments("/usr/local/bin 测试", {
      mode: "editor",
      activeCaretOffset: 17,
      skills: SAMPLE_SKILLS
    });
    expect(segsPath.every((s) => s.type === "text")).toBe(true);

    // 精简权限命令与旧 /mode <mode> 均识别为英文 builtin slash 芯片
    const segsShort = parseComposerInlineSegments("/accept_edits 请继续", {
      mode: "editor",
      activeCaretOffset: 17,
      skills: SAMPLE_SKILLS
    });
    expect(segsShort[0]).toMatchObject({
      type: "slash",
      kind: "builtin",
      raw: "/accept_edits",
      label: "/accept_edits"
    });

    const segsMode = parseComposerInlineSegments("/mode accept_edits 请继续", {
      mode: "editor",
      activeCaretOffset: 22,
      skills: SAMPLE_SKILLS
    });
    expect(segsMode[0]).toMatchObject({
      type: "slash",
      kind: "builtin",
      raw: "/mode accept_edits",
      label: "/mode accept_edits"
    });
  });

  it("识别行内 @文件与目录引用、隔离邮箱、处理中文标点边界，并自动为同名文件计算最短消歧目录", () => {
    const dirPaths = extractDirectoryPathSet(SAMPLE_TREE);
    const text =
      "请对比 @/apps/web/main.tsx 与 @/apps/desktop/main.tsx，并参考 @/apps 目录（邮箱 foo@bar.com 忽略）";
    const segs = parseComposerInlineSegments(text, {
      mode: "editor",
      activeCaretOffset: text.length,
      directoryPaths: dirPaths
    });

    const files = segs.filter((s) => s.type === "file");
    expect(files).toHaveLength(3);
    expect(files[0]).toMatchObject({
      path: "/apps/web/main.tsx",
      name: "main.tsx",
      disambiguatedDir: "web",
      isDirectory: false
    });
    expect(files[1]).toMatchObject({
      path: "/apps/desktop/main.tsx",
      name: "main.tsx",
      disambiguatedDir: "desktop",
      isDirectory: false
    });
    expect(files[2]).toMatchObject({
      path: "/apps",
      name: "apps",
      isDirectory: true
    });
    // 确认所有段无损拼接还原原文本
    const reconstructed = segs.map((s) => (s.type === "text" ? s.text : s.raw)).join("");
    expect(reconstructed).toBe(text);
  });

  it("支持句子中段光标感知的 @ 触发检测与群聊 @成员解析", () => {
    const mid = findActiveAtTrigger("对比 @Comp 和另一个文件", 8);
    expect(mid).toEqual({ start: 3, end: 8, query: "Comp" });
    expect(findActiveAtTrigger("联系 test@example.com", 19)).toBeNull();

    const groupSegs = parseComposerInlineSegments("@所有人 请 @架构师Bot 看一下", {
      mode: "editor",
      activeCaretOffset: 20,
      isCloudImSession: true,
      isGroupChatSession: true,
      participantNames: ["架构师Bot"]
    });
    const mentions = groupSegs.filter((s) => s.type === "mention");
    expect(mentions).toHaveLength(2);
    expect(mentions[0]).toMatchObject({ name: "所有人", isAll: true });
    expect(mentions[1]).toMatchObject({ name: "架构师Bot", isAll: false });

    expect(splitFilePathForDisplay("/packages/ui/src/ComposerDock.tsx")).toEqual({
      name: "ComposerDock.tsx",
      parentDir: "packages/ui/src"
    });
    expect(removeInlineTokenRange("/review-pr 请检查", 0, 10)).toEqual({
      nextText: "请检查",
      nextCaret: 0
    });
  });
});

describe("Composer 内联芯片编辑与用户消息一致展示", () => {
  it("选择 / Skill 与 @ 文件后在输入框行内渲染为语义芯片，支持预览、点击 × 移除、原子退格与撤销", async () => {
    const openFilePreviewSpy = vi.fn();
    const callSpy = vi.fn(async (method: string) => {
      if (method === "workspace.searchFiles") {
        return {
          paths: ["/packages/ui/src/components/ComposerDock.tsx", "/README.md"],
          truncated: false
        };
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
        getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/sess-inline-1"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      executionMode: "local-daemon",
      sessions: [makeSession()],
      activeSessionId: "sess-inline-1",
      workspaceTree: SAMPLE_TREE,
      skills: SAMPLE_SKILLS,
      openFilePreview: openFilePreviewSpy
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const editor = screen.getByTestId("composer-input");

    // 1. 输入 `/` 并选择技能 review-pr -> 渲染行首技能芯片且自动收起面板
    setComposerInputValue(editor, "/");
    const slashPalette = await screen.findByTestId("composer-slash-palette");
    fireEvent.click(within(slashPalette).getByTestId("slash-skill-item-review-pr"));

    expect(getComposerInputValue(editor)).toBe("/review-pr ");
    expect(screen.queryByTestId("composer-slash-palette")).toBeNull();
    const slashChip = editor.querySelector('[data-inline-chip-kind="slash"]') as HTMLElement;
    expect(slashChip).toBeTruthy();
    expect(slashChip.textContent).toContain("review-pr");
    expect(slashChip.textContent).not.toContain("/");

    // 2. 继续输入文字并触发 `@` 文件两段式补全 -> 选中后在行内展示精简文件名芯片
    setComposerInputValue(editor, "/review-pr 请检查 @");
    const fileMenu = await screen.findByTestId("file-mention-menu");
    const option = fileMenu.querySelector(
      '[data-file-path="/packages/ui/src/components/ComposerDock.tsx"]'
    ) as HTMLButtonElement;
    expect(option).toBeTruthy();
    expect(option.textContent).toContain("ComposerDock.tsx");
    expect(option.textContent).toContain("/packages/ui/src/components");

    fireEvent.click(option);
    expect(getComposerInputValue(editor)).toBe(
      "/review-pr 请检查 @/packages/ui/src/components/ComposerDock.tsx "
    );

    const fileChip = editor.querySelector('[data-inline-chip-kind="file"]') as HTMLElement;
    expect(fileChip).toBeTruthy();
    expect(fileChip.getAttribute("title")).toBe("/packages/ui/src/components/ComposerDock.tsx");
    expect(fileChip.textContent).toContain("ComposerDock.tsx");
    expect(fileChip.textContent).not.toContain("/packages/ui/src/components/");

    // 3. 点击文件芯片触发文件预览
    const previewBtn = fileChip.querySelector('[data-inline-chip-preview="true"]') as HTMLButtonElement;
    fireEvent.click(previewBtn);
    expect(openFilePreviewSpy).toHaveBeenCalledWith({
      path: "/packages/ui/src/components/ComposerDock.tsx",
      name: "ComposerDock.tsx",
      sessionId: "sess-inline-1"
    });

    // 4. 点击文件芯片上的 × 移除，再按 Ctrl+Z 撤销恢复
    const removeBtn = fileChip.querySelector('[data-inline-chip-remove="true"]') as HTMLButtonElement;
    fireEvent.click(removeBtn);
    expect(getComposerInputValue(editor)).toBe("/review-pr 请检查 ");
    expect(editor.querySelector('[data-inline-chip-kind="file"]')).toBeNull();

    fireEvent.keyDown(editor, { key: "z", ctrlKey: true });
    await waitFor(() => {
      expect(getComposerInputValue(editor)).toBe(
        "/review-pr 请检查 @/packages/ui/src/components/ComposerDock.tsx "
      );
      expect(editor.querySelector('[data-inline-chip-kind="file"]')).toBeTruthy();
    });
  });

  it("已发送的用户消息气泡将行首 Skill 与行内 @文件渲染为只读芯片并支持点击预览", async () => {
    const openFilePreviewSpy = vi.fn();
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      executionMode: "local-daemon",
      sessions: [makeSession()],
      activeSessionId: "sess-inline-1",
      workspaceTree: SAMPLE_TREE,
      skills: SAMPLE_SKILLS,
      openFilePreview: openFilePreviewSpy,
      messages: [
        {
          id: "msg-user-inline-1",
          role: "user",
          text: "/review-pr 请对比 @/apps/web/main.tsx 和 @/apps/desktop/main.tsx",
          createdAt: "2026-12-21T03:01:00.000Z",
          toolCalls: [],
          diffs: [],
          artifacts: []
        }
      ]
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const userRow = document.querySelector('[data-user-message-id="msg-user-inline-1"]') as HTMLElement;
    expect(userRow).toBeTruthy();

    const slashChip = userRow.querySelector('[data-inline-chip-kind="slash"]') as HTMLElement;
    expect(slashChip).toBeTruthy();
    expect(slashChip.textContent).toContain("review-pr");
    expect(slashChip.textContent).not.toContain("/");
    // 已发送消息内芯片为只读，不渲染移除按钮
    expect(slashChip.querySelector('[data-inline-chip-remove="true"]')).toBeNull();

    const fileChips = userRow.querySelectorAll('[data-inline-chip-kind="file"]');
    expect(fileChips).toHaveLength(2);
    expect(fileChips[0]!.textContent).toContain("web/");
    expect(fileChips[0]!.textContent).toContain("main.tsx");
    expect(fileChips[1]!.textContent).toContain("desktop/");
    expect(fileChips[1]!.textContent).toContain("main.tsx");

    fireEvent.click(fileChips[0]!.querySelector('[data-inline-chip-preview="true"]')!);
    expect(openFilePreviewSpy).toHaveBeenCalledWith({
      path: "/apps/web/main.tsx",
      name: "main.tsx",
      sessionId: "sess-inline-1"
    });
  });

  it("readNormalizedEditorText 过滤浏览器清空 contenteditable 后的占位 <br>，保留真实换行", () => {
    const makeRoot = (html: string) => {
      const div = document.createElement("div");
      div.innerHTML = html;
      return div;
    };

    expect(readNormalizedEditorText(makeRoot("<br>"), "/review-pr ", "deleteContentForward").text).toBe("");
    expect(readNormalizedEditorText(makeRoot("\u200B<br>"), "@/README.md ", "deleteContentForward").text).toBe("");
    expect(readNormalizedEditorText(makeRoot("<div><br></div>"), "/review-pr ", "deleteContentBackward").text).toBe("");
    expect(readNormalizedEditorText(makeRoot("<p><br></p>"), "/review-pr ").text).toBe("");
    expect(readNormalizedEditorText(makeRoot("<br>"), "\n", "deleteContentForward").text).toBe("");

    // 真实换行（带 data-trailing-br 哨兵或显式换行输入）必须保留
    expect(
      readNormalizedEditorText(makeRoot('<br><br data-trailing-br="true">'), "a\n", "deleteContentBackward").text
    ).toBe("\n");
    expect(readNormalizedEditorText(makeRoot("<br>"), "", "insertLineBreak").text).toBe("\n");
  });

  it("使用 Delete 删除含技能或 @文件芯片的内容后恢复单行空态与占位符，不残余换行", async () => {
    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({ paths: ["/README.md"], truncated: false })),
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        setBaseUrl: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310",
        getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/sess-inline-1"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      executionMode: "local-daemon",
      sessions: [makeSession()],
      activeSessionId: "sess-inline-1",
      workspaceTree: SAMPLE_TREE,
      skills: SAMPLE_SKILLS
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);
    const editor = screen.getByTestId("composer-input") as HTMLDivElement;

    // 1. 选区覆盖技能芯片并按 Delete -> 受控清空为 ""，无 <br>，显示占位符，支持 Ctrl+Z 撤销
    setComposerInputValue(editor, "/review-pr ");
    await waitFor(() => {
      expect(editor.querySelector('[data-inline-chip-kind="slash"]')).toBeTruthy();
    });
    editor.focus();
    const selAll = window.getSelection()!;
    const rangeAll = document.createRange();
    rangeAll.selectNodeContents(editor);
    selAll.removeAllRanges();
    selAll.addRange(rangeAll);

    fireEvent.keyDown(editor, { key: "Delete" });
    await waitFor(() => {
      expect(getComposerInputValue(editor)).toBe("");
      expect(editor.querySelector("br")).toBeNull();
      expect(screen.getByTestId("composer-placeholder")).toBeTruthy();
    });

    fireEvent.keyDown(editor, { key: "z", ctrlKey: true });
    await waitFor(() => {
      expect(getComposerInputValue(editor)).toBe("/review-pr ");
      expect(editor.querySelector('[data-inline-chip-kind="slash"]')).toBeTruthy();
    });

    // 2. 光标在芯片前按 Delete -> 原子移除芯片及紧随空格，恢复干净空态
    const caretStart = document.createRange();
    caretStart.setStart(editor, 0);
    caretStart.collapse(true);
    selAll.removeAllRanges();
    selAll.addRange(caretStart);

    fireEvent.keyDown(editor, { key: "Delete" });
    await waitFor(() => {
      expect(getComposerInputValue(editor)).toBe("");
      expect(editor.querySelector("br")).toBeNull();
      expect(screen.getByTestId("composer-placeholder")).toBeTruthy();
    });

    // 3. 模拟浏览器原生删除 @文件芯片后遗留孤立 <br> 并派发 input -> 规整为 "" 并清理 DOM
    setComposerInputValue(editor, "@/README.md ");
    await waitFor(() => {
      expect(editor.querySelector('[data-inline-chip-kind="file"]')).toBeTruthy();
    });
    editor.innerHTML = "<br>";
    fireEvent.input(editor);
    await waitFor(() => {
      expect(getComposerInputValue(editor)).toBe("");
      expect(editor.querySelector("br")).toBeNull();
      expect(screen.getByTestId("composer-placeholder")).toBeTruthy();
    });
  });
});
