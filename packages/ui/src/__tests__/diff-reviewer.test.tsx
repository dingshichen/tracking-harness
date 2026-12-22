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
  describe,
  expect,
  it,
  vi
} from "vitest";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { DiffReviewerPane } from "../components/DiffReviewerPane.js";
import { FileTreePane } from "../components/FileTreePane.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { HarnessRpcClient } from "../client/harness-client.js";
import { buildSplitRows, parseUnifiedDiff } from "../utils/unified-diff.js";
import { selectCustomSelectOption, REAL_INIT, REAL_SHOW_TOAST, registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("packages/ui Unified Diff 解析、Inline/Split 批注与 FileTree 自动同步 (#8)", () => {
  const realClient = useHarnessStore.getState().client;
  const realRefreshTree = useHarnessStore.getState().refreshWorkspaceTree;

  afterEach(() => {
    useHarnessStore.setState({
      client: realClient,
      diffs: [],
      activeDiffId: null,
      inlineComments: [],
      workspaceTree: [],
      activeSessionId: null,
      activeSessionStatus: "idle",
      lastSeenSeq: 0,
      refreshWorkspaceTree: realRefreshTree
    });
    vi.restoreAllMocks();
  });

  it("parseUnifiedDiff 正确过滤元数据头并追踪新增文件与多 hunk 删改的真实行号", () => {
    const newFilePatch = [
      "Index: /autopilot-e2e-note.md",
      "===================================================================",
      "--- /autopilot-e2e-note.md\tbefore",
      "+++ /autopilot-e2e-note.md\tafter",
      "@@ -0,0 +1,3 @@",
      "+# Generated Note",
      "+",
      "+Prompt: [write:/autopilot-e2e-note.md] Write sample verification note",
      ""
    ].join("\n");

    const parsedNew = parseUnifiedDiff(newFilePatch);
    expect(parsedNew.hunks).toHaveLength(1);
    expect(parsedNew.hunks[0]!.header).toBe("@@ -0,0 +1,3 @@");
    expect(parsedNew.hunks[0]!.lines.map((l) => ({
      kind: l.kind,
      oldLine: l.oldLine,
      newLine: l.newLine,
      content: l.content
    }))).toEqual([
      { kind: "add", oldLine: null, newLine: 1, content: "# Generated Note" },
      { kind: "add", oldLine: null, newLine: 2, content: "" },
      {
        kind: "add",
        oldLine: null,
        newLine: 3,
        content: "Prompt: [write:/autopilot-e2e-note.md] Write sample verification note"
      }
    ]);

    const multiHunkPatch = [
      "diff --git a/src/app.ts b/src/app.ts",
      "index 1111111..2222222 100644",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -2,3 +2,4 @@ function init()",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 20;",
      "+const c = 30;",
      " return a + b;",
      "@@ -18,2 +19,2 @@ function done()",
      "-return false;",
      "+return true;",
      "\\ No newline at end of file",
      ""
    ].join("\n");

    const parsedMulti = parseUnifiedDiff(multiHunkPatch);
    expect(parsedMulti.hunks).toHaveLength(2);
    expect(parsedMulti.hunks[0]!.lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([
      ["context", 2, 2],
      ["del", 3, null],
      ["add", null, 3],
      ["add", null, 4],
      ["context", 4, 5]
    ]);
    expect(parsedMulti.hunks[1]!.lines.map((l) => [l.kind, l.oldLine, l.newLine, Boolean(l.noNewlineAtEof)])).toEqual([
      ["del", 18, null, false],
      ["add", null, 19, true]
    ]);

    const splitRows = buildSplitRows(parsedMulti.hunks[0]!.lines);
    expect(splitRows).toEqual([
      {
        left: parsedMulti.hunks[0]!.lines[0]!,
        right: parsedMulti.hunks[0]!.lines[0]!
      },
      {
        left: parsedMulti.hunks[0]!.lines[1]!,
        right: parsedMulti.hunks[0]!.lines[2]!
      },
      {
        left: null,
        right: parsedMulti.hunks[0]!.lines[3]!
      },
      {
        left: parsedMulti.hunks[0]!.lines[4]!,
        right: parsedMulti.hunks[0]!.lines[4]!
      }
    ]);
  });

  it("DiffReviewerPane 回合运行时禁用提交，失败保留批注且成功后仅清空已提交项", async () => {
    const comments = [
      { id: "cmt-running-1", filePath: "/demo.ts", line: 1, side: "after" as const, comment: "保留这条批注" }
    ];
    const call = vi.fn().mockRejectedValueOnce(new Error("RPC unavailable"));
    useHarnessStore.setState({
      client: { call } as unknown as HarnessRpcClient,
      activeSessionId: "sess-running",
      activeSessionStatus: "running",
      inlineComments: comments,
      showToast: vi.fn()
    });

    const { rerender } = render(<DiffReviewerPane />);
    const disabledButton = screen.getByRole("button", { name: "回合结束后可提交" }) as HTMLButtonElement;
    expect(disabledButton.disabled).toBe(true);
    expect(disabledButton.title).toBe("请等待当前回合结束后再提交批注");
    fireEvent.click(disabledButton);
    expect(call).not.toHaveBeenCalled();

    await useHarnessStore.getState().submitInlineComments();
    expect(useHarnessStore.getState().inlineComments).toEqual(comments);
    expect(useHarnessStore.getState().showToast).toHaveBeenCalledWith(
      "回合进行中，请在回合结束后再提交批注"
    );

    useHarnessStore.setState({ activeSessionStatus: "idle" });
    rerender(<DiffReviewerPane />);
    await useHarnessStore.getState().submitInlineComments();
    expect(useHarnessStore.getState().inlineComments).toEqual(comments);
    expect(useHarnessStore.getState().showToast).toHaveBeenCalledWith(
      "批注提交失败：RPC unavailable"
    );

    let resolveCall!: (value: { runId: string; accepted: boolean }) => void;
    call.mockImplementationOnce(
      () => new Promise((resolve) => { resolveCall = resolve; })
    );
    const submitPromise = useHarnessStore.getState().submitInlineComments();
    useHarnessStore.getState().addInlineComment({
      filePath: "/demo.ts",
      line: 2,
      side: "after",
      comment: "等待 RPC 时新增的批注"
    });
    resolveCall({ runId: "run-review", accepted: true });
    await submitPromise;
    // 线上载荷必须剥离客户端 id，保持协议 InlineDiffComment 形状
    expect(call).toHaveBeenLastCalledWith("session.submitDiffComments", {
      sessionId: "sess-running",
      comments: [{ filePath: "/demo.ts", line: 1, side: "after", comment: "保留这条批注" }]
    });
    expect(useHarnessStore.getState().inlineComments).toEqual([
      expect.objectContaining({
        filePath: "/demo.ts",
        line: 2,
        side: "after",
        comment: "等待 RPC 时新增的批注"
      })
    ]);
  });

  it("Diff 批注列表按文件分组且删除按稳定 id 精确定位，任意顺序不误删他文件批注 (#26)", () => {
    const patchFor = (filePath: string, content: string) =>
      [
        `--- ${filePath}\tbefore`,
        `+++ ${filePath}\tafter`,
        "@@ -0,0 +1 @@",
        `+${content}`,
        ""
      ].join("\n");

    useHarnessStore.setState({
      diffs: [
        {
          diffId: "diff-alpha",
          filePath: "/alpha.md",
          additions: 1,
          deletions: 0,
          patch: patchFor("/alpha.md", "alpha line"),
          timestamp: new Date().toISOString()
        },
        {
          diffId: "diff-beta",
          filePath: "/beta.md",
          additions: 1,
          deletions: 0,
          patch: patchFor("/beta.md", "beta line"),
          timestamp: new Date().toISOString()
        }
      ],
      activeDiffId: "diff-alpha",
      inlineComments: []
    });

    const addComment = (filePath: string, comment: string) =>
      useHarnessStore
        .getState()
        .addInlineComment({ filePath, line: 1, side: "after", comment });

    const remainingComments = () =>
      useHarnessStore
        .getState()
        .inlineComments.map(({ filePath, comment }) => `${filePath} — ${comment}`);

    // probe5 顺序：先 beta 后 alpha，查看 alpha 时删除视觉非首条（alpha 组内条目）
    const betaId = addComment("/beta.md", "KEEP: beta note must survive");
    const alphaId = addComment("/alpha.md", "DELETE: alpha note should be removed");
    expect(betaId).not.toBe(alphaId);

    const { unmount } = render(<DiffReviewerPane />);
    let pane = screen.getByLabelText("Diff 审查");

    // 列表按文件分组：当前查看文件置顶并带归属标识，Submit 计数与全局批注一致
    let groups = Array.from(pane.querySelectorAll("[data-comment-group]"));
    expect(groups.map((g) => g.getAttribute("data-comment-file"))).toEqual([
      "/alpha.md",
      "/beta.md"
    ]);
    expect(groups[0]!.getAttribute("data-comment-group-active")).toBe("true");
    expect(groups[1]!.getAttribute("data-comment-group-active")).toBe("false");
    expect(groups[0]!.textContent).toContain("当前文件");
    expect(groups[0]!.textContent).not.toContain("Current file");
    expect(
      within(pane).getByRole("button", { name: "提交 2 条批注" })
    ).toBeTruthy();

    fireEvent.click(
      within(pane).getByRole("button", {
        name: "删除 /alpha.md:1（变更后）的行内批注"
      })
    );
    expect(remainingComments()).toEqual(["/beta.md — KEEP: beta note must survive"]);
    expect(
      within(pane).getByRole("button", { name: "提交 1 条批注" })
    ).toBeTruthy();

    // probe1 镜像顺序：重置后先 alpha 后 beta，仍查看 alpha，删除他文件的 beta 批注
    let alphaId2 = "";
    let betaId2 = "";
    act(() => {
      useHarnessStore.setState({ inlineComments: [], activeDiffId: "diff-alpha" });
      alphaId2 = addComment("/alpha.md", "KEEP: alpha note must survive");
      betaId2 = addComment("/beta.md", "DELETE: beta note should be removed");
    });
    fireEvent.click(
      within(pane).getByRole("button", {
        name: "删除 /beta.md:1（变更后）的行内批注"
      })
    );
    expect(remainingComments()).toEqual(["/alpha.md — KEEP: alpha note must survive"]);
    expect(useHarnessStore.getState().inlineComments[0]!.id).toBe(alphaId2);
    expect(betaId2).not.toBe(alphaId2);

    // 切换到 beta 文件后分组置顶随之切换；同 target 两条批注按 id 各删各的
    act(() => {
      useHarnessStore.getState().openDiff("diff-beta");
      addComment("/beta.md", "KEEP: beta first note");
      addComment("/beta.md", "DELETE: second beta note");
    });
    groups = Array.from(pane.querySelectorAll("[data-comment-group]"));
    expect(groups.map((g) => g.getAttribute("data-comment-file"))).toEqual([
      "/beta.md",
      "/alpha.md"
    ]);
    expect(groups[0]!.getAttribute("data-comment-group-active")).toBe("true");
    // beta 组两条同 target 批注（aria-label 相同）：点击第二条删除按钮只删第二条
    fireEvent.click(
      within(pane).getAllByRole("button", {
        name: "删除 /beta.md:1（变更后）的行内批注"
      })[1]!
    );
    expect(remainingComments()).toEqual([
      "/alpha.md — KEEP: alpha note must survive",
      "/beta.md — KEEP: beta first note"
    ]);
    fireEvent.click(
      within(pane).getByRole("button", {
        name: "删除 /beta.md:1（变更后）的行内批注"
      })
    );
    expect(remainingComments()).toEqual(["/alpha.md — KEEP: alpha note must survive"]);
    unmount();

    // store 级兜底：removeInlineComment 只认稳定 id，未知 id 不影响任何批注
    useHarnessStore.getState().removeInlineComment("no-such-comment-id");
    expect(remainingComments()).toEqual(["/alpha.md — KEEP: alpha note must survive"]);
  });

  it("DiffReviewerPane 展示真实行号、不强制断词、支持 Enter/Escape 行内批注与 Inline/Split 切换", () => {
    const newFilePatch = [
      "Index: /autopilot-e2e-note.md",
      "===================================================================",
      "--- /autopilot-e2e-note.md\tbefore",
      "+++ /autopilot-e2e-note.md\tafter",
      "@@ -0,0 +1,3 @@",
      "+# Generated Note",
      "+",
      "+Prompt: [write:/autopilot-e2e-note.md] Write sample verification note",
      ""
    ].join("\n");

    const editPatch = [
      "Index: /src/demo.ts",
      "===================================================================",
      "--- /src/demo.ts\tbefore",
      "+++ /src/demo.ts\tafter",
      "@@ -10,3 +10,3 @@",
      " const keep = true;",
      "-const oldName = 'legacy';",
      "+const newName = 'modern';",
      " export { keep };",
      ""
    ].join("\n");

    useHarnessStore.setState({
      diffs: [
        {
          diffId: "diff-new-1",
          filePath: "/autopilot-e2e-note.md",
          additions: 3,
          deletions: 0,
          patch: newFilePatch,
          timestamp: new Date().toISOString()
        },
        {
          diffId: "diff-edit-2",
          filePath: "/src/demo.ts",
          additions: 1,
          deletions: 1,
          patch: editPatch,
          timestamp: new Date().toISOString()
        }
      ],
      activeDiffId: "diff-new-1",
      inlineComments: []
    });

    render(<DiffReviewerPane />);
    const pane = screen.getByLabelText("Diff 审查");

    // 1. 不得把元数据头作为代码行渲染
    expect(within(pane).queryByText(/Index: \/autopilot-e2e-note\.md/)).toBeNull();
    expect(within(pane).queryByText(/===+/)).toBeNull();
    expect(within(pane).queryByText(/--- \/autopilot-e2e-note\.md/)).toBeNull();

    // 2. Hunk 头独立渲染且不可作为代码行批注
    const hunkHeader = pane.querySelector("[data-diff-hunk-header]")!;
    expect(hunkHeader).toBeTruthy();
    expect(hunkHeader.textContent).toContain("@@ -0,0 +1,3 @@");
    fireEvent.click(hunkHeader);
    expect(within(pane).queryByPlaceholderText(/Inline comment on line/)).toBeNull();

    // 3. 真实行号必须为 1, 2, 3（不出现 4..9），且代码行禁用 break-all
    const codeRows = Array.from(pane.querySelectorAll("[data-diff-line-kind]"));
    expect(codeRows).toHaveLength(3);
    expect(codeRows.map((el) => el.getAttribute("data-new-line"))).toEqual(["1", "2", "3"]);
    const codeSpans = Array.from(pane.querySelectorAll("[data-diff-code]"));
    for (const span of codeSpans) {
      expect(span.className).toContain("whitespace-pre");
      expect(span.className).not.toContain("break-all");
    }

    // 4. 点击第 1 行并按 Escape 取消，不产生批注
    fireEvent.click(codeRows[0]!);
    const inputEsc = within(pane).getByPlaceholderText("添加第 1 行的批注...");
    fireEvent.change(inputEsc, { target: { value: "Draft comment" } });
    fireEvent.keyDown(inputEsc, { key: "Escape" });
    expect(within(pane).queryByPlaceholderText("添加第 1 行的批注...")).toBeNull();
    expect(useHarnessStore.getState().inlineComments).toHaveLength(0);

    // 5. 再次点击第 1 行并按 Enter 提交批注，目标行号必须为 1 + side: "after"
    fireEvent.click(codeRows[0]!);
    const inputEnter = within(pane).getByPlaceholderText("添加第 1 行的批注...");
    fireEvent.change(inputEnter, { target: { value: "Verify heading format" } });
    fireEvent.keyDown(inputEnter, { key: "Enter" });
    expect(useHarnessStore.getState().inlineComments).toEqual([
      expect.objectContaining({
        filePath: "/autopilot-e2e-note.md",
        line: 1,
        side: "after",
        comment: "Verify heading format"
      })
    ]);

    // 6. 切换到 /src/demo.ts 并切到 Split 并排视图，分别验证删除行 (oldLine: 11, side: before) 与新增行 (newLine: 11, side: after)
    selectCustomSelectOption(within(pane).getByLabelText("选择变更文件"), "diff-edit-2");
    const splitBtn = within(pane).getByRole("button", { name: "并排" });
    fireEvent.click(splitBtn);
    expect(splitBtn.getAttribute("aria-pressed")).toBe("true");
    expect(pane.querySelector('[data-diff-view="split"]')).toBeTruthy();

    const delCell = pane.querySelector('[data-split-side="left"][data-diff-line-kind="del"]')!;
    const addCell = pane.querySelector('[data-split-side="right"][data-diff-line-kind="add"]')!;
    expect(delCell.getAttribute("data-old-line")).toBe("11");
    expect(addCell.getAttribute("data-new-line")).toBe("11");

    fireEvent.click(delCell);
    const delInput = within(pane).getByPlaceholderText("添加第 11 行的批注...");
    fireEvent.change(delInput, { target: { value: "Keep legacy fallback?" } });
    fireEvent.keyDown(delInput, { key: "Enter" });

    fireEvent.click(addCell);
    const addInput = within(pane).getByPlaceholderText("添加第 11 行的批注...");
    fireEvent.change(addInput, { target: { value: "Export newName" } });
    fireEvent.keyDown(addInput, { key: "Enter" });

    expect(useHarnessStore.getState().inlineComments).toEqual([
      expect.objectContaining({
        filePath: "/autopilot-e2e-note.md",
        line: 1,
        side: "after",
        comment: "Verify heading format"
      }),
      expect.objectContaining({
        filePath: "/src/demo.ts",
        line: 11,
        side: "before",
        comment: "Keep legacy fallback?"
      }),
      expect.objectContaining({
        filePath: "/src/demo.ts",
        line: 11,
        side: "after",
        comment: "Export newName"
      })
    ]);
  });

  it("Inline 与 Split 的长行均保留不可折行内容宽度并可横向滚动到行尾 (#20)", () => {
    const longLineTail = "Write sample verification note with a reachable final character.";
    const longLine = `Prompt: ${"long-line-".repeat(12)}${longLineTail}`;
    expect(longLine.length).toBeGreaterThanOrEqual(120);
    useHarnessStore.setState({
      diffs: [
        {
          diffId: "diff-long-line",
          filePath: "/long-line.md",
          additions: 1,
          deletions: 0,
          patch: [
            "--- /long-line.md\tbefore",
            "+++ /long-line.md\tafter",
            "@@ -0,0 +1 @@",
            `+${longLine}`,
            ""
          ].join("\n"),
          timestamp: new Date().toISOString()
        }
      ],
      activeDiffId: "diff-long-line"
    });
    render(<DiffReviewerPane />);
    const pane = screen.getByLabelText("Diff 审查");

    // happy-dom 不执行真实布局；以不可折行内容的宽度模拟浏览器 scrollWidth。
    // 这同时校验 Inline 不再以 flex-basis: 0% 裁切代码，Split 保留单元格独立滚动。
    const setScrollableWidth = (container: Element, code: Element, intrinsicCodeWidth: boolean) => {
      expect(code.textContent).toContain(longLineTail);
      expect(code.classList).toContain("whitespace-pre");
      Object.defineProperties(container, {
        clientWidth: { configurable: true, value: 320 },
        scrollWidth: {
          configurable: true,
          get: () => intrinsicCodeWidth && !code.classList.contains("min-w-max")
            ? 320
            : Math.max(320, (code.textContent?.length ?? 0) * 7)
        }
      });
    };

    const inlineContainer = pane.querySelector('[data-diff-view="inline"]')!;
    const inlineCode = inlineContainer.querySelector('[data-diff-line-kind="add"] [data-diff-code]')!;
    expect(inlineCode.classList).toContain("min-w-max");
    expect(inlineCode.classList).toContain("flex-1");
    expect(inlineCode.classList).not.toContain("break-all");
    expect(inlineContainer.classList).toContain("slim-scroll");
    setScrollableWidth(inlineContainer, inlineCode, true);
    expect(inlineContainer.scrollWidth).toBeGreaterThan(inlineContainer.clientWidth);
    inlineContainer.scrollLeft = inlineContainer.scrollWidth - inlineContainer.clientWidth;
    expect(inlineContainer.scrollLeft).toBe(inlineContainer.scrollWidth - inlineContainer.clientWidth);
    expect(inlineContainer.textContent).toContain(longLineTail);
    expect(pane.querySelector('[data-col="new-line"]')?.textContent).toBe("1");

    fireEvent.click(within(pane).getByRole("button", { name: "并排" }));
    const splitRightPane = pane.querySelector('[data-split-pane="right"]') as HTMLElement;
    const splitLeftPane = pane.querySelector('[data-split-pane="left"]') as HTMLElement;
    const splitCode = pane.querySelector('[data-split-side="right"][data-diff-line-kind="add"] [data-diff-code]')!;
    expect(splitRightPane).toBeTruthy();
    expect(splitLeftPane).toBeTruthy();
    expect(splitRightPane.classList).toContain("slim-scroll");
    expect(splitRightPane.classList).toContain("overflow-x-auto");
    // #654：单行代码禁止 overflow-x-auto（避免单行迷你滚动条撑高单侧行高），改为整栏同步滚动
    expect(splitCode.classList).not.toContain("overflow-x-auto");
    expect(splitCode.classList).toContain("whitespace-pre");
    expect(splitCode.textContent).toContain(longLineTail);
    setScrollableWidth(splitRightPane, splitCode, true);
    expect(splitRightPane.scrollWidth).toBeGreaterThan(splitRightPane.clientWidth);
    splitRightPane.scrollLeft = splitRightPane.scrollWidth - splitRightPane.clientWidth;
    fireEvent.scroll(splitRightPane);
    expect(splitRightPane.scrollLeft).toBe(splitRightPane.scrollWidth - splitRightPane.clientWidth);
    expect(splitLeftPane.scrollLeft).toBe(splitRightPane.scrollLeft);
    expect(splitCode.textContent).toContain(longLineTail);
  });

  it("DiffReviewerPane 独立文件选择器不被批注挤压、带完整路径 title、文案统一英文且 Inline 行号与 Hunk 粘性固定 (#38)", () => {
    const longLineTail = "END_OF_VERY_LONG_DIFF_LINE";
    const longLine = `${"segment_".repeat(20)}${longLineTail}`;
    useHarnessStore.setState({
      diffs: [
        {
          diffId: "diff-alpha-38",
          filePath: "/autopilot-e2e-note.md",
          additions: 2,
          deletions: 0,
          patch: [
            "--- /autopilot-e2e-note.md\tbefore",
            "+++ /autopilot-e2e-note.md\tafter",
            "@@ -0,0 +1,2 @@",
            "+# Title",
            `+${longLine}`,
            ""
          ].join("\n"),
          timestamp: new Date().toISOString()
        },
        {
          diffId: "diff-beta-38",
          filePath: "/packages/ui/src/components/VeryLongComponentName.tsx",
          additions: 1,
          deletions: 0,
          patch: [
            "--- /packages/ui/src/components/VeryLongComponentName.tsx\tbefore",
            "+++ /packages/ui/src/components/VeryLongComponentName.tsx\tafter",
            "@@ -0,0 +1 @@",
            "+export const ok = true;",
            ""
          ].join("\n"),
          timestamp: new Date().toISOString()
        }
      ],
      activeDiffId: "diff-alpha-38",
      activeSessionStatus: "idle",
      inlineComments: [
        {
          id: "c1",
          filePath: "/autopilot-e2e-note.md",
          line: 1,
          side: "after",
          comment: "First review note"
        },
        {
          id: "c2",
          filePath: "/packages/ui/src/components/VeryLongComponentName.tsx",
          line: 1,
          side: "after",
          comment: "Second review note"
        }
      ]
    });

    const { rerender } = render(<DiffReviewerPane />);
    const pane = screen.getByLabelText("Diff 审查");
    const header = pane.querySelector("header")!;
    const fileSelect = within(header).getByLabelText("选择变更文件") as HTMLButtonElement;
    const submitBtn = within(header).getByTestId("submit-inline-comments");

    // 1. 文件选择器位于独立整行，不与 Submit 按钮并排挤压，且附带完整路径 title tooltip
    expect(fileSelect.getAttribute("title")).toBe("/autopilot-e2e-note.md");
    expect(fileSelect.className).toContain("w-full");
    expect(fileSelect.className).toContain("min-w-[140px]");
    expect(fileSelect.className).not.toContain("max-w-[210px]");
    expect(fileSelect.parentElement?.contains(submitBtn)).toBe(false);

    // 2. 切换文件后 title 同步更新，且面板主界面文案统一为英文
    selectCustomSelectOption(fileSelect, "diff-beta-38");
    expect(fileSelect.getAttribute("title")).toBe("/packages/ui/src/components/VeryLongComponentName.tsx");
    selectCustomSelectOption(fileSelect, "diff-alpha-38");
    expect(pane.textContent).toContain("提交 2 条批注");
    expect(pane.textContent).toContain("当前文件");
    expect(pane.textContent).not.toContain("Wait for turn to finish");
    expect(pane.textContent).not.toContain("Current file");

    useHarnessStore.setState({ activeSessionStatus: "running" });
    rerender(<DiffReviewerPane />);
    expect(within(header).getByTestId("submit-inline-comments").textContent).toContain("回合结束后可提交");
    expect(pane.textContent).not.toContain("Wait for turn to finish");

    // 3. Inline 视图 Hunk 头文字与左侧行号+符号列均具备 sticky left-0 与不透明背景，横滑至行尾不滚出
    const inlineContainer = pane.querySelector('[data-diff-view="inline"]') as HTMLElement;
    const hunkText = pane.querySelector("[data-diff-hunk-header] [data-diff-hunk-text]") as HTMLElement;
    const gutters = Array.from(pane.querySelectorAll("[data-diff-gutter]")) as HTMLElement[];
    expect(hunkText).toBeTruthy();
    expect(hunkText.classList).toContain("sticky");
    expect(hunkText.classList).toContain("left-0");
    expect(hunkText.classList).toContain("bg-sidebar");
    expect(hunkText.style.backgroundColor).toBe("");

    expect(gutters).toHaveLength(2);
    for (const gutter of gutters) {
      expect(gutter.classList).toContain("sticky");
      expect(gutter.classList).toContain("left-0");
      expect(gutter.classList).toContain("z-10");
      expect(gutter.classList).toContain("bg-elevated");
      expect(gutter.style.backgroundColor).toBe("");
      expect(gutter.querySelector('[data-col="old-line"]')).toBeTruthy();
      expect(gutter.querySelector('[data-col="new-line"]')).toBeTruthy();
    }

    Object.defineProperties(inlineContainer, {
      clientWidth: { configurable: true, value: 320 },
      scrollWidth: { configurable: true, value: 1400 }
    });
    inlineContainer.scrollLeft = inlineContainer.scrollWidth - inlineContainer.clientWidth;
    expect(inlineContainer.scrollLeft).toBe(1080);
    expect(gutters[0]!.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      inlineContainer.getBoundingClientRect().left
    );
    expect(hunkText.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      inlineContainer.getBoundingClientRect().left
    );
  });

  it("Diff 批注列表超长正文自动换行展示全文、带完整 title 提示且保留路径/行号/side 与精确删除 (#49)", () => {
    const longComment =
      "Please preserve backward compatibility for callers using legacy options and verify https://example.com/very/long/unbroken/endpoint/segment_without_spaces before submitting END_OF_LONG_REVIEW_COMMENT";
    const secondComment = "Keep original validation guard for empty input payloads";

    useHarnessStore.setState({
      diffs: [
        {
          diffId: "diff-49-a",
          filePath: "/packages/ui/src/components/DiffReviewerPane.tsx",
          additions: 1,
          deletions: 1,
          patch: [
            "--- /packages/ui/src/components/DiffReviewerPane.tsx\tbefore",
            "+++ /packages/ui/src/components/DiffReviewerPane.tsx\tafter",
            "@@ -10,1 +10,1 @@",
            "-const oldMode = true;",
            "+const newMode = true;",
            ""
          ].join("\n"),
          timestamp: new Date().toISOString()
        }
      ],
      activeDiffId: "diff-49-a",
      inlineComments: [
        {
          id: "c-49-long",
          filePath: "/packages/ui/src/components/DiffReviewerPane.tsx",
          line: 10,
          side: "after",
          comment: longComment
        },
        {
          id: "c-49-before",
          filePath: "/packages/ui/src/components/DiffReviewerPane.tsx",
          line: 10,
          side: "before",
          comment: secondComment
        }
      ]
    });

    render(<DiffReviewerPane />);
    const pane = screen.getByLabelText("Diff 审查");
    const list = pane.querySelector("[data-inline-comment-list]") as HTMLElement;
    expect(list).toBeTruthy();
    expect(list.classList).toContain("overflow-y-auto");

    const items = Array.from(list.querySelectorAll("[data-inline-comment-item]")) as HTMLElement[];
    expect(items).toHaveLength(2);

    const firstItem = items[0]!;
    const firstText = firstItem.querySelector("span[data-inline-comment-text]") as HTMLElement;
    expect(firstText).toBeTruthy();
    expect(firstText.textContent).toBe(longComment);
    expect(firstText.textContent).toContain("END_OF_LONG_REVIEW_COMMENT");
    expect(firstText.getAttribute("title")).toBe(longComment);
    expect(firstText.classList).toContain("whitespace-pre-wrap");
    expect(firstText.classList).toContain("break-words");
    expect(firstText.classList).not.toContain("truncate");
    expect(firstText.classList).not.toContain("whitespace-nowrap");
    expect(firstText.style.overflowWrap).toBe("anywhere");
    expect(firstText.parentElement?.classList.contains("truncate")).toBe(false);

    // #654：文件路径仅在分组头展示一次，组内条目去重为 L10 且 title 保留完整路径
    const commentGroup = list.querySelector('[data-comment-group]') as HTMLElement;
    expect(commentGroup.textContent).toContain(
      "/packages/ui/src/components/DiffReviewerPane.tsx"
    );
    expect(firstItem.textContent).toContain("L10");
    expect(firstItem.textContent).not.toContain(
      "/packages/ui/src/components/DiffReviewerPane.tsx:10"
    );
    expect(
      firstItem.querySelector('[title="/packages/ui/src/components/DiffReviewerPane.tsx:10"]')
    ).toBeTruthy();
    expect(firstItem.textContent).toContain("（变更后）");

    const secondItem = items[1]!;
    const secondText = secondItem.querySelector("span[data-inline-comment-text]") as HTMLElement;
    expect(secondText.textContent).toBe(secondComment);
    expect(secondText.getAttribute("title")).toBe(secondComment);
    expect(secondItem.textContent).toContain("（变更前）");

    fireEvent.click(
      within(list).getByRole("button", {
        name: "删除 /packages/ui/src/components/DiffReviewerPane.tsx:10（变更后）的行内批注"
      })
    );
    expect(useHarnessStore.getState().inlineComments).toEqual([
      expect.objectContaining({
        id: "c-49-before",
        comment: secondComment
      })
    ]);
    expect(
      list.querySelectorAll("[data-inline-comment-item]")
    ).toHaveLength(1);
    expect(list.textContent).toContain(secondComment);
    expect(list.textContent).not.toContain("END_OF_LONG_REVIEW_COMMENT");
  });

  it("收到 diff.recorded / 文件工具完成事件与展开 FileTreePane 时自动刷新 workspaceTree", async () => {
    let serverTree = [
      { name: "README.md", path: "/README.md", kind: "file" as const, size: 64 }
    ];
    const treeSpy = vi.fn(async () => serverTree);
    const fakeClient = {
      call: vi.fn(async (method: string) => {
        if (method === "workspace.tree") return treeSpy();
        return {};
      }),
      subscribe: vi.fn(() => () => {})
    };

    useHarnessStore.setState({
      client: fakeClient as never,
      activeSessionId: "sess-tree-sync",
      lastSeenSeq: 0,
      workspaceTree: serverTree,
      diffs: [],
      messages: [],
      refreshWorkspaceTree: realRefreshTree
    });

    // 1. 收到 diff.recorded 时防抖自动刷新目录树
    serverTree = [
      { name: "README.md", path: "/README.md", kind: "file" as const, size: 64 },
      { name: "autopilot-e2e-note.md", path: "/autopilot-e2e-note.md", kind: "file" as const, size: 92 }
    ];
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: "sess-tree-sync",
        runId: "run-1",
        seq: 1,
        timestamp: new Date().toISOString(),
        event: {
          type: "diff.recorded",
          diff: {
            diffId: "diff-1",
            filePath: "/autopilot-e2e-note.md",
            additions: 3,
            deletions: 0,
            patch: "@@ -0,0 +1,1 @@\n+# Note\n",
            timestamp: new Date().toISOString()
          }
        }
      });
    });

    await waitFor(() => {
      expect(treeSpy).toHaveBeenCalledTimes(1);
      expect(
        useHarnessStore.getState().workspaceTree.some((n) => n.name === "autopilot-e2e-note.md")
      ).toBe(true);
    });

    // 2. 收到非错误 write_file tool.completed 事件也自动防抖同步刷新
    serverTree = [
      ...serverTree,
      { name: "extra-note.md", path: "/extra-note.md", kind: "file" as const, size: 12 }
    ];
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: "sess-tree-sync",
        runId: "run-1",
        seq: 2,
        timestamp: new Date().toISOString(),
        event: {
          type: "tool.completed",
          toolCallId: "tc-1",
          toolName: "write_file",
          result: "ok",
          durationMs: 12,
          isError: false
        }
      });
    });

    await waitFor(() => {
      expect(treeSpy).toHaveBeenCalledTimes(2);
      expect(
        useHarnessStore.getState().workspaceTree.some((n) => n.name === "extra-note.md")
      ).toBe(true);
    });

    // 3. FileTreePane 首次打开挂载时主动拉取最新目录树
    serverTree = [
      ...serverTree,
      { name: "opened-sync.md", path: "/opened-sync.md", kind: "file" as const, size: 16 }
    ];
    render(<FileTreePane />);
    await waitFor(() => {
      expect(screen.getByText("opened-sync.md")).toBeTruthy();
    });
  });

  it("renders consistent allocated/active context budget metrics, ring gauge tooltip, and empty asset inventory feedback", () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      rightInspectorOpen: true,
      sessions: [
        {
          id: "sess-ctx-consistency",
          title: "Context Consistency",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-ctx-consistency",
      environment: {
        hostLabel: "本机",
        mode: "local",
        platform: "win32",
        workspaceRoots: ["/repo"],
        activeRoot: "/repo/tracking_harness",
        gitBranch: "main",
        gitDirtyCount: 0,
        vncAvailable: false
      },
      contextSnapshot: {
        usedTokens: 405,
        totalTokens: 1_000_000,
        usedPercent: 0.04,
        reservedTokens: 150_000,
        reservedPercent: 15,
        allocatedTokens: 150_405,
        allocatedPercent: 15,
        freeTokens: 849_595,
        freePercent: 85,
        categories: [
          { key: "messages", label: "Messages", tokens: 142, percent: 0.01, color: "#C96442" },
          { key: "mcp_tools", label: "MCP tools", tokens: 0, percent: 0, color: "#5A8F7B" },
          { key: "system_tools", label: "System tools", tokens: 60, percent: 0.01, color: "#4F7CAC" },
          { key: "system_prompt", label: "System prompt", tokens: 203, percent: 0.02, color: "#8E7CC3" },
          { key: "skills", label: "Skills", tokens: 0, percent: 0, color: "#D19A45" },
          { key: "memory_files", label: "Memory files", tokens: 0, percent: 0, color: "#7C8B99" },
          { key: "autocompact_buffer", label: "自动压缩预留", tokens: 150_000, percent: 15, color: "#A89F91" },
          { key: "free_space", label: "Free space", tokens: 849_595, percent: 85, color: "#E4E1D8" }
        ],
        mcpToolsList: [],
        memoryFilesList: [],
        skillsList: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 顶部汇总、子摘要、堆叠进度条与 Composer 环形指示器口径一致（上下文板块默认折叠，展开后展示明细）
    expect(screen.getByTestId("context-allocated-summary").textContent).toBe("已分配 15%");
    const contextToggle = screen.getByTestId("inspector-context-toggle");
    expect(contextToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("context-sub-summary")).toBeNull();
    fireEvent.click(contextToggle);
    expect(contextToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("context-sub-summary").textContent).toContain("已用 405 (<0.1%)");
    expect(screen.getByTestId("context-sub-summary").textContent).toContain("预留 150k (15%)");

    const messagesRow = document.querySelector('[data-context-row="messages"]');
    expect(messagesRow?.textContent).toContain("<0.1%");
    const freeRow = document.querySelector('[data-context-row="free_space"]');
    expect(freeRow?.textContent).toContain("85%");

    const bufferSeg = document.querySelector('[data-context-segment="autocompact_buffer"]') as HTMLElement | null;
    expect(bufferSeg).toBeTruthy();
    expect(bufferSeg?.className).toContain("bg-ctx-buffer");
    expect(parseFloat(bufferSeg?.style.width ?? "")).toBeCloseTo(15, 5);
    const messagesSeg = document.querySelector('[data-context-segment="messages"]') as HTMLElement | null;
    expect(messagesSeg?.className).toContain("bg-ctx-messages");
    const promptSeg = document.querySelector('[data-context-segment="system_prompt"]') as HTMLElement | null;
    expect(promptSeg?.className).toContain("bg-ctx-prompt");
    expect(
      [...document.querySelectorAll("[data-context-segment]")].map((el) => el.getAttribute("data-context-segment"))
    ).toEqual(["messages", "system_prompt", "system_tools", "autocompact_buffer"]);
    expect(
      [...document.querySelectorAll("[data-context-row]")].map((el) => el.getAttribute("data-context-row"))
    ).toEqual([
      "messages",
      "system_prompt",
      "skills",
      "system_tools",
      "mcp_tools",
      "memory_files",
      "autocompact_buffer",
      "free_space"
    ]);

    const ringGauge = screen.getByTestId("context-ring-gauge");
    expect(ringGauge.getAttribute("data-allocated-percent")).toBe("15");
    expect(ringGauge.getAttribute("aria-label")).toContain("已分配 15%");
    expect(ringGauge.getAttribute("aria-label")).toContain("活跃已用 405（<0.1%）");

    // 2. 空资产清单按钮带 aria-expanded，点击后只保留直达按钮而不输出引导说明 (#244/#491)
    const mcpBtn = screen.getByRole("button", { name: /MCP 工具/ });
    const memBtn = screen.getByRole("button", { name: /记忆文件/ });
    const skillsBtn = screen.getByRole("button", { name: /Skills/i });

    expect(mcpBtn.getAttribute("aria-expanded")).toBe("false");
    expect(memBtn.getAttribute("aria-expanded")).toBe("false");
    expect(skillsBtn.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(mcpBtn);
    fireEvent.click(memBtn);
    fireEvent.click(skillsBtn);

    expect(mcpBtn.getAttribute("aria-expanded")).toBe("true");
    expect(memBtn.getAttribute("aria-expanded")).toBe("true");
    expect(skillsBtn.getAttribute("aria-expanded")).toBe("true");

    const mcpPanel = document.getElementById("context-assets-mcp")!;
    const memoryPanel = document.getElementById("context-assets-memory")!;
    const skillsPanel = document.getElementById("context-assets-skills")!;
    expect(within(mcpPanel).getByRole("button", { name: "前往设置配置 MCP" })).toBeTruthy();
    expect(mcpPanel.textContent).not.toMatch(/暂无已激活|可在设置或 \+ 菜单中启用/);
    expect(within(memoryPanel).getByRole("button", { name: "打开自定义设置" })).toBeTruthy();
    expect(memoryPanel.textContent).not.toContain("暂未加载");
    expect(memoryPanel.textContent).not.toContain("AGENTS.md");
    expect(memoryPanel.textContent).not.toContain(".tracking-harness/MEMORY.md");
    expect(within(skillsPanel).getByRole("button", { name: "打开自定义设置" })).toBeTruthy();
    expect(skillsPanel.textContent).not.toContain("暂未加载");
    expect(skillsPanel.textContent).not.toContain(".tracking-harness/skills/");
    expect(skillsPanel.textContent).not.toContain(".agents/skills/");
    expect(skillsPanel.textContent).not.toContain("~/.agents/skills/");
  });
});

describe("packages/ui 会话切换 Diff 批注与待发附件草稿隔离 (#51)", () => {
  const realClient = useHarnessStore.getState().client;

  const makeSessionSummary = (
    id: string,
    title: string,
    extra: Partial<{ isArchived: boolean }> = {}
  ) => ({
    id,
    title,
    status: "idle" as const,
    permissionMode: "auto" as const,
    workspaceRoot: "/repo",
    lastSeq: 0,
    isArchived: extra.isArchived ?? false,
    createdAt: "2026-11-23T09:00:00.000Z",
    updatedAt: "2026-11-23T09:00:00.000Z"
  });

  const makeDiffRecord = (diffId: string, filePath: string, lineContent: string) => ({
    diffId,
    filePath,
    additions: 1,
    deletions: 0,
    patch: [
      `--- ${filePath}\tbefore`,
      `+++ ${filePath}\tafter`,
      "@@ -0,0 +1 @@",
      `+${lineContent}`,
      ""
    ].join("\n"),
    timestamp: "2026-11-23T09:00:00.000Z"
  });

  const makeAttachment = (id: string, name: string) => ({
    id,
    kind: "file" as const,
    name,
    path: `/.tracking-harness/uploads/${name}`,
    mimeType: "text/plain",
    sizeBytes: 128
  });

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      client: realClient,
      init: REAL_INIT,
      showToast: REAL_SHOW_TOAST,
      sessions: [],
      activeSessionId: null,
      activeSessionStatus: "idle",
      messages: [],
      pendingAttachments: [],
      todos: [],
      diffs: [],
      artifacts: [],
      activeArtifactId: null,
      activeDiffId: null,
      openPanels: [],
      inlineComments: [],
      sessionDrafts: {},
      sideChatMessages: [],
      navHistory: [],
      navCursor: -1,
      toastMessage: null
    });
    vi.restoreAllMocks();
  });

  it("切换会话与新建会话严格隔离 inlineComments / pendingAttachments / activeDiffId，禁止误提交并在切回时恢复草稿", async () => {
    const sessA = makeSessionSummary("sess-51-a", "Session A");
    const sessB = makeSessionSummary("sess-51-b", "Session B");
    const sessC = makeSessionSummary("sess-51-c", "Session C (New)");
    const diffA = makeDiffRecord("diff-51-a", "/src/alpha.ts", "export const a = 1;");
    const diffB = makeDiffRecord("diff-51-b", "/src/beta.ts", "export const b = 2;");

    const details: Record<string, Record<string, unknown>> = {
      [sessA.id]: {
        session: sessA,
        events: [],
        todos: [],
        diffs: [diffA],
        artifacts: [],
        context: null
      },
      [sessB.id]: {
        session: sessB,
        events: [],
        todos: [],
        diffs: [diffB],
        artifacts: [],
        context: null
      },
      [sessC.id]: {
        session: sessC,
        events: [],
        todos: [],
        diffs: [],
        artifacts: [],
        context: null
      }
    };

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        return details[String(params?.sessionId)];
      }
      if (method === "session.create") {
        return sessC;
      }
      if (method === "session.send") {
        return { runId: "run-b-1" };
      }
      if (method === "session.list") {
        return [sessC, sessB, sessA];
      }
      if (method === "session.submitDiffComments") {
        return { runId: "run-diff-1", accepted: true };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      sessions: [sessA, sessB],
      activeSessionId: sessA.id,
      activeSessionStatus: "idle",
      diffs: [diffA],
      activeDiffId: diffA.diffId,
      inlineComments: [],
      pendingAttachments: [],
      sessionDrafts: {}
    });

    // 1. 在会话 A 添加未提交 Diff 批注与待发附件
    const commentAId = useHarnessStore.getState().addInlineComment({
      filePath: "/src/alpha.ts",
      line: 1,
      side: "after",
      comment: "Session A private review comment"
    });
    const attA = makeAttachment("att-a-1", "secret-a.txt");
    useHarnessStore.getState().addPendingAttachment(attA);
    expect(useHarnessStore.getState().inlineComments).toHaveLength(1);
    expect(useHarnessStore.getState().pendingAttachments).toEqual([attA]);

    // 2. 切换到会话 B：批注、附件、activeDiffId 必须完全隔离清空
    await useHarnessStore.getState().selectSession(sessB.id, true);
    let state = useHarnessStore.getState();
    expect(state.activeSessionId).toBe(sessB.id);
    expect(state.inlineComments).toEqual([]);
    expect(state.pendingAttachments).toEqual([]);
    expect(state.activeDiffId).toBeNull();
    expect(state.diffs).toEqual([diffB]);

    // 3. 在会话 B 调用 submitInlineComments 不得误发会话 A 的批注
    await useHarnessStore.getState().submitInlineComments();
    expect(
      call.mock.calls.filter(([method]) => method === "session.submitDiffComments")
    ).toHaveLength(0);

    // 4. 在会话 B 添加 B 自己的附件并发送消息，确认仅携带 B 自己的附件
    const attB = makeAttachment("att-b-1", "public-b.txt");
    useHarnessStore.getState().addPendingAttachment(attB);
    await useHarnessStore.getState().sendMessage("Hello from session B");
    expect(call).toHaveBeenCalledWith("session.send", {
      sessionId: sessB.id,
      content: "Hello from session B",
      attachments: [attB]
    });
    expect(useHarnessStore.getState().pendingAttachments).toEqual([]);

    // 5. 点击新建会话：进入干净草稿态，零残留，且不提前调用 session.create
    await useHarnessStore.getState().createNewSession();
    state = useHarnessStore.getState();
    expect(state.activeSessionId).toBeNull();
    expect(state.inlineComments).toEqual([]);
    expect(state.pendingAttachments).toEqual([]);
    expect(state.activeDiffId).toBeNull();
    expect(call).not.toHaveBeenCalledWith("session.create", expect.anything());

    // 在新草稿态发送首条消息后，才创建会话 C
    await useHarnessStore.getState().sendMessage("Hello from session C");
    state = useHarnessStore.getState();
    expect(state.activeSessionId).toBe(sessC.id);
    expect(call).toHaveBeenCalledWith("session.create", expect.objectContaining({ title: "Hello from session C" }));

    // 6. 切回会话 A：完整恢复 A 未提交的批注与附件，不混入 B/C 数据
    await useHarnessStore.getState().selectSession(sessA.id, true);
    state = useHarnessStore.getState();
    expect(state.activeSessionId).toBe(sessA.id);
    expect(state.inlineComments).toEqual([
      expect.objectContaining({
        id: commentAId,
        filePath: "/src/alpha.ts",
        comment: "Session A private review comment"
      })
    ]);
    expect(state.pendingAttachments).toEqual([attA]);
    expect(state.activeDiffId).toBeNull();
  });

  it("DiffReviewerPane 与 ComposerDock 在切会话时立即清空未添加编辑框、隐藏前会话批注与附件，切回后恢复", async () => {
    const sessA = makeSessionSummary("sess-ui-a", "UI Session A");
    const sessB = makeSessionSummary("sess-ui-b", "UI Session B");
    const diffA = makeDiffRecord("diff-ui-a", "/ui/a.ts", "const fromA = true;");

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        if (params?.sessionId === sessA.id) {
          return {
            session: sessA,
            events: [],
            todos: [],
            diffs: [diffA],
            artifacts: [],
            context: null
          };
        }
        return {
          session: sessB,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          context: null
        };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [sessA, sessB],
      activeSessionId: sessA.id,
      activeSessionStatus: "idle",
      diffs: [diffA],
      activeDiffId: diffA.diffId,
      openPanels: ["diff"],
      activeArtifactId: null,
      inlineComments: [],
      pendingAttachments: [],
      sessionDrafts: {}
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 在会话 A 添加一条正式批注 + 打开第二条未提交半成品编辑器 + 添加待发附件
    const diffPane = screen.getByLabelText("Diff 审查");
    const lineBtn = within(diffPane).getByRole("button", { name: /在第 1 行添加批注/ });
    fireEvent.click(lineBtn);
    const editorInput = within(diffPane).getByLabelText("第 1 行批注");
    fireEvent.change(editorInput, { target: { value: "Committed draft on A" } });
    fireEvent.keyDown(editorInput, { key: "Enter" });

    expect(within(diffPane).getByRole("button", { name: "提交 1 条批注" })).toBeTruthy();
    expect(within(diffPane).getByText("Committed draft on A")).toBeTruthy();

    // 重新点开第 1 行并键入半成品文字（不按 Enter）
    fireEvent.click(lineBtn);
    const halfEditor = within(diffPane).getByLabelText("第 1 行批注") as HTMLInputElement;
    fireEvent.change(halfEditor, { target: { value: "Unfinished typing in A" } });
    expect(halfEditor.value).toBe("Unfinished typing in A");

    act(() => {
      useHarnessStore.getState().addPendingAttachment(makeAttachment("att-ui-a", "a-spec.pdf"));
    });
    expect(within(screen.getByTestId("composer-attachments-bar")).getByText("a-spec.pdf")).toBeTruthy();

    // 切换到会话 B：A 的批注、按钮、半成品编辑器、附件条必须全部消失
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessB.id, true);
    });
    expect(within(diffPane).queryByTestId("submit-inline-comments")).toBeNull();
    expect(within(diffPane).queryByText("Committed draft on A")).toBeNull();
    expect(within(diffPane).queryByLabelText("第 1 行批注")).toBeNull();
    expect(within(diffPane).queryByText("当前会话暂未记录任何文件修改。")).toBeNull();
    expect(screen.queryByTestId("composer-attachments-bar")).toBeNull();

    // 切回会话 A：已添加批注与待发附件恢复，半成品输入框保持干净关闭态
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessA.id, true);
    });
    expect(within(diffPane).getByRole("button", { name: "提交 1 条批注" })).toBeTruthy();
    expect(within(diffPane).getByText("Committed draft on A")).toBeTruthy();
    expect(within(diffPane).queryByLabelText("第 1 行批注")).toBeNull();
    expect(within(screen.getByTestId("composer-attachments-bar")).getByText("a-spec.pdf")).toBeTruthy();
  });

  it("归档与删除会话回退到另一会话或空画布时不泄漏草稿，且删除会话同步清除其草稿缓存", async () => {
    const sessA = makeSessionSummary("sess-arch-a", "Archive A");
    const sessB = makeSessionSummary("sess-arch-b", "Archive B");

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.update") {
        const id = String(params?.sessionId);
        const base = id === sessA.id ? sessA : sessB;
        return { ...base, isArchived: Boolean(params?.isArchived) };
      }
      if (method === "session.get") {
        const id = String(params?.sessionId);
        const target = id === sessA.id ? sessA : sessB;
        return {
          session: target,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          context: null
        };
      }
      if (method === "session.delete") {
        return { deleted: true };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      sessions: [sessA, sessB],
      activeSessionId: sessA.id,
      activeDiffId: "diff-arch-a",
      inlineComments: [],
      pendingAttachments: [],
      sessionDrafts: {}
    });

    useHarnessStore.getState().addInlineComment({
      filePath: "/arch.ts",
      line: 3,
      side: "after",
      comment: "Draft on A before archive"
    });
    useHarnessStore.getState().addPendingAttachment(makeAttachment("att-arch-a", "arch-a.png"));

    // 1. 归档当前会话 A -> 自动回退到会话 B，零泄漏
    await useHarnessStore.getState().toggleSessionArchive(sessA.id);
    let state = useHarnessStore.getState();
    expect(state.activeSessionId).toBe(sessB.id);
    expect(state.inlineComments).toEqual([]);
    expect(state.pendingAttachments).toEqual([]);
    expect(state.activeDiffId).toBeNull();
    expect(state.sessionDrafts[sessA.id]?.inlineComments).toHaveLength(1);
    expect(state.sessionDrafts[sessA.id]?.pendingAttachments).toHaveLength(1);

    // 2. 在会话 B 添加草稿后也归档 B -> 无可用回退会话，落入空画布且全部清空
    useHarnessStore.getState().addInlineComment({
      filePath: "/arch-b.ts",
      line: 5,
      side: "after",
      comment: "Draft on B before empty canvas"
    });
    useHarnessStore.getState().addPendingAttachment(makeAttachment("att-arch-b", "arch-b.png"));
    useHarnessStore.setState({ activeDiffId: "diff-arch-b" });

    await useHarnessStore.getState().toggleSessionArchive(sessB.id);
    state = useHarnessStore.getState();
    expect(state.activeSessionId).toBeNull();
    expect(state.inlineComments).toEqual([]);
    expect(state.pendingAttachments).toEqual([]);
    expect(state.activeDiffId).toBeNull();

    // 3. 删除非活跃会话 A：立即清除 sessionDrafts[sessA.id]
    const deletedA = await useHarnessStore.getState().deleteSession(sessA.id);
    expect(deletedA).toBe(true);
    expect(useHarnessStore.getState().sessionDrafts[sessA.id]).toBeUndefined();

    // 4. 选中会话 B 恢复其草稿后删除当前活跃会话 B：落回空画布且彻底清除草稿缓存
    await useHarnessStore.getState().selectSession(sessB.id, false);
    expect(useHarnessStore.getState().inlineComments).toHaveLength(1);
    expect(useHarnessStore.getState().pendingAttachments).toHaveLength(1);

    const deletedB = await useHarnessStore.getState().deleteSession(sessB.id);
    expect(deletedB).toBe(true);
    state = useHarnessStore.getState();
    expect(state.activeSessionId).toBeNull();
    expect(state.inlineComments).toEqual([]);
    expect(state.pendingAttachments).toEqual([]);
    expect(state.activeDiffId).toBeNull();
    expect(state.sessionDrafts[sessB.id]).toBeUndefined();
  });

  it("异步提交批注与异步文件上传期间切换会话时不会跨会话串扰或复活已提交批注", async () => {
    const sessA = makeSessionSummary("sess-race-a", "Race A");
    const sessB = makeSessionSummary("sess-race-b", "Race B");

    let resolveSubmit!: (value: { runId: string; accepted: boolean }) => void;
    let resolveUpload!: (att: ReturnType<typeof makeAttachment>) => void;

    const call = vi.fn((method: string, params?: Record<string, unknown>) => {
      if (method === "session.submitDiffComments") {
        return new Promise((resolve) => {
          resolveSubmit = resolve as typeof resolveSubmit;
        });
      }
      if (method === "session.get") {
        const target = params?.sessionId === sessA.id ? sessA : sessB;
        return Promise.resolve({
          session: target,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          context: null
        });
      }
      return Promise.resolve({});
    });

    const uploadFile = vi.fn(
      () =>
        new Promise<ReturnType<typeof makeAttachment>>((resolve) => {
          resolveUpload = resolve;
        })
    );

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile,
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [sessA, sessB],
      activeSessionId: sessA.id,
      activeSessionStatus: "idle",
      inlineComments: [],
      pendingAttachments: [],
      sessionDrafts: {}
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 在会话 A 添加批注并发起异步提交，同时发起异步文件上传
    useHarnessStore.getState().addInlineComment({
      filePath: "/race.ts",
      line: 10,
      side: "after",
      comment: "Submitting from A"
    });
    const submitPromise = useHarnessStore.getState().submitInlineComments();

    const fileInput = screen.getByLabelText("上传文件或图片") as HTMLInputElement;
    const raw = new Uint8Array([1, 2, 3, 4]);
    const file = new File([raw], "race-from-a.txt", { type: "text/plain" });
    Object.defineProperty(file, "arrayBuffer", { value: async () => raw.buffer });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await screen.findByTestId("composer-upload-loading");

    // 2. RPC 与上传尚未完成时切换到会话 B，并在 B 添加 B 自己的批注
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessB.id, true);
    });
    expect(screen.queryByTestId("composer-upload-loading")).toBeNull();
    useHarnessStore.getState().addInlineComment({
      filePath: "/race-b.ts",
      line: 2,
      side: "after",
      comment: "Keep on B"
    });

    // 3. 此时会话 A 的提交与上传先后返回：不得影响会话 B，且切回 A 时已提交批注不复活、上传附件归属 A
    await act(async () => {
      resolveSubmit({ runId: "run-race-a", accepted: true });
      await submitPromise;
      resolveUpload(makeAttachment("att-race-a", "race-from-a.txt"));
    });

    await waitFor(() => {
      expect(useHarnessStore.getState().sessionDrafts[sessA.id]?.pendingAttachments).toHaveLength(1);
    });
    expect(useHarnessStore.getState().activeSessionId).toBe(sessB.id);
    expect(useHarnessStore.getState().pendingAttachments).toEqual([]);
    expect(useHarnessStore.getState().inlineComments).toEqual([
      expect.objectContaining({ comment: "Keep on B" })
    ]);

    await act(async () => {
      await useHarnessStore.getState().selectSession(sessA.id, true);
    });
    expect(useHarnessStore.getState().inlineComments).toEqual([]);
    expect(useHarnessStore.getState().pendingAttachments).toEqual([
      expect.objectContaining({ name: "race-from-a.txt" })
    ]);
  });
});
