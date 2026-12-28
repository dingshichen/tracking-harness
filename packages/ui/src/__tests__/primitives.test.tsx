// @vitest-environment happy-dom
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Badge,
  Button,
  Card,
  DropdownButton,
  Input,
  Select,
  Textarea,
  computeAdaptiveSelectLayout,
  computeFloatingMenuPosition,
  estimateAdaptiveColumnHeight
} from "../primitives/index.js";
import { ModalBackdrop } from "../components/Modals.js";

afterEach(cleanup);

describe("UI primitives", () => {
  it("renders Button variants, active, pill, fullWidth, loading aria-busy, disabled guard, and forwarded ref", () => {
    const onClick = vi.fn();
    const ref = React.createRef<HTMLButtonElement>();
    const { rerender } = render(
      <Button ref={ref} variant="primary" size="md" pill fullWidth onClick={onClick}>
        保存配置
      </Button>
    );

    const btn = screen.getByRole("button", { name: "保存配置" });
    expect(ref.current).toBe(btn);
    expect(btn.getAttribute("type")).toBe("button");
    expect(btn.className).toContain("bg-accent");
    expect(btn.className).toContain("text-on-solid");
    expect(btn.className).toContain("rounded-full");
    expect(btn.className).toContain("w-full");
    expect(btn.style.backgroundColor).toBe("");

    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <Button variant="ghost" size="iconXs" active>
        图标按钮
      </Button>
    );
    const activeIconBtn = screen.getByRole("button", { name: "图标按钮" });
    expect(activeIconBtn.className).toContain("bg-hover");
    expect(activeIconBtn.className).toContain("p-1");

    rerender(
      <Button variant="rowAction" size="iconXs">
        行内操作
      </Button>
    );
    const rowActionBtn = screen.getByRole("button", { name: "行内操作" });
    expect(rowActionBtn.className).toContain("hover:bg-status-neutral-bg");
    expect(rowActionBtn.className).not.toContain("hover:bg-hover");
    expect(rowActionBtn.className).toContain("rounded-md");

    rerender(
      <Button variant="rowAction" size="iconXs" active>
        行内操作
      </Button>
    );
    expect(screen.getByRole("button", { name: "行内操作" }).className).toContain("bg-status-neutral-bg");
    expect(screen.getByRole("button", { name: "行内操作" }).className).not.toContain("bg-hover");

    rerender(
      <Button variant="danger" loading onClick={onClick}>
        删除中
      </Button>
    );
    const loadingBtn = screen.getByRole("button", { name: "删除中" }) as HTMLButtonElement;
    expect(loadingBtn.disabled).toBe(true);
    expect(loadingBtn.getAttribute("aria-busy")).toBe("true");
    expect(loadingBtn.className).toContain("text-danger");
    fireEvent.click(loadingBtn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("renders Input, Textarea, and custom themed Select with surface classes, keyboard navigation, and refs", () => {
    const inputRef = React.createRef<HTMLInputElement>();
    const textareaRef = React.createRef<HTMLTextAreaElement>();
    const selectRef = React.createRef<HTMLButtonElement>();
    const onValueChange = vi.fn();

    render(
      <div>
        <Input ref={inputRef} aria-label="名称输入" surface="composer" fullWidth />
        <Textarea ref={textareaRef} aria-label="描述输入" surface="sidebar" />
        <Select
          ref={selectRef}
          aria-label="选项选择"
          defaultValue="b"
          onValueChange={onValueChange}
        >
          <option value="a">选项 A</option>
          <option value="b">选项 B</option>
          <option value="c" disabled>
            选项 C
          </option>
        </Select>
      </div>
    );

    expect(inputRef.current?.className).toContain("bg-composer");
    expect(inputRef.current?.className).toContain("w-full");
    expect(inputRef.current?.style.backgroundColor).toBe("");
    expect(textareaRef.current?.className).toContain("bg-sidebar");
    expect(selectRef.current?.getAttribute("data-value")).toBe("b");
    expect(selectRef.current?.textContent).toContain("选项 B");
    expect(selectRef.current?.className).toContain("bg-elevated");
    expect(selectRef.current?.getAttribute("aria-expanded")).toBe("false");

    // 点击打开统一样式的浮层菜单并切换选项
    fireEvent.click(selectRef.current!);
    expect(selectRef.current?.getAttribute("aria-expanded")).toBe("true");
    const listbox = screen.getByRole("listbox", { name: "选项选择列表" });
    expect(listbox.className).toContain("rounded-2xl");
    expect(listbox.className).toContain("bg-elevated");
    expect(listbox.className).toContain("border-strong");
    expect(listbox.className).toContain("shadow-popover");

    const disabledOpt = within(listbox).getByRole("option", { name: "选项 C" }) as HTMLButtonElement;
    expect(disabledOpt.disabled).toBe(true);
    fireEvent.click(disabledOpt);
    expect(onValueChange).not.toHaveBeenCalled();

    fireEvent.click(within(listbox).getByRole("option", { name: "选项 A" }));
    expect(onValueChange).toHaveBeenCalledWith("a");
    expect(selectRef.current?.getAttribute("data-value")).toBe("a");
    expect(screen.queryByRole("listbox", { name: "选项选择列表" })).toBeNull();

    // 支持键盘 ArrowDown / Enter 打开并选择下一个可用选项
    fireEvent.keyDown(selectRef.current!, { key: "ArrowDown" });
    const reopened = screen.getByRole("listbox", { name: "选项选择列表" });
    expect(reopened).toBeTruthy();
    fireEvent.keyDown(selectRef.current!, { key: "ArrowDown" });
    fireEvent.keyDown(selectRef.current!, { key: "Enter" });
    expect(onValueChange).toHaveBeenLastCalledWith("b");
    expect(screen.queryByRole("listbox", { name: "选项选择列表" })).toBeNull();
  });

  it("supports local search filtering, empty state, keyboard selection, and query reset in searchable Select", () => {
    const onValueChange = vi.fn();
    render(
      <Select
        aria-label="关联模型选择"
        searchable
        searchPlaceholder="搜索模型名或 ID..."
        searchAriaLabel="过滤关联模型"
        searchEmptyText="未找到匹配模型"
        value=""
        onValueChange={onValueChange}
        options={[
          { value: "", label: "不关联（自定义）" },
          {
            value: "anthropic/claude-sonnet-4-5",
            label: "Anthropic / Claude Sonnet 4.5",
            searchKeywords: "claude-sonnet-4-5 claude"
          },
          {
            value: "openai/gpt-5",
            label: "OpenAI / GPT-5",
            searchKeywords: "gpt-5 reasoning"
          }
        ]}
      />
    );

    const trigger = screen.getByRole("button", { name: "关联模型选择" });
    fireEvent.click(trigger);

    const listbox = screen.getByRole("listbox", { name: "关联模型选择列表" });
    const searchInput = within(listbox).getByLabelText("过滤关联模型") as HTMLInputElement;
    expect(searchInput.placeholder).toBe("搜索模型名或 ID...");

    // 本地过滤仅展示匹配选项
    fireEvent.change(searchInput, { target: { value: "sonnet" } });
    expect(within(listbox).queryByRole("option", { name: "OpenAI / GPT-5" })).toBeNull();
    expect(within(listbox).getByRole("option", { name: "Anthropic / Claude Sonnet 4.5" })).toBeTruthy();

    // 匹配不到时显示空态提示
    fireEvent.change(searchInput, { target: { value: "not-exist-xyz" } });
    expect(within(listbox).getByText("未找到匹配模型")).toBeTruthy();

    // 清空搜索恢复全部选项并通过键盘确认选中，再次打开时搜索框已清空
    fireEvent.click(within(listbox).getByRole("button", { name: "清空搜索" }));
    fireEvent.change(searchInput, { target: { value: "gpt-5" } });
    fireEvent.keyDown(searchInput, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledWith("openai/gpt-5");
    expect(screen.queryByRole("listbox", { name: "关联模型选择列表" })).toBeNull();

    fireEvent.click(trigger);
    const reopenedSearch = within(screen.getByRole("listbox", { name: "关联模型选择列表" })).getByLabelText(
      "过滤关联模型"
    ) as HTMLInputElement;
    expect(reopenedSearch.value).toBe("");
  });

  it("renders DropdownButton with menu items, multi-select mode, and Escape isolation inside ModalBackdrop", () => {
    const onExport = vi.fn();
    const onToggleMember = vi.fn();
    const onCloseModal = vi.fn();

    render(
      <ModalBackdrop title="测试弹窗" onClose={onCloseModal}>
        <div className="flex items-center gap-2">
          <DropdownButton
            label="导出"
            menuAriaLabel="导出菜单"
            items={[
              { id: "md", label: "导出为 Markdown", onSelect: () => onExport("md") },
              { id: "del", label: "删除", tone: "danger", onSelect: () => onExport("del") }
            ]}
          />
          <DropdownButton
            aria-label="授权成员"
            menuAriaLabel="授权成员列表"
            label="已授权 1 人"
            closeOnSelect={false}
            items={[
              { id: "u1", label: "alice@acme.dev", selected: true, onSelect: () => onToggleMember("u1") },
              { id: "u2", label: "bob@acme.dev", selected: false, onSelect: () => onToggleMember("u2") }
            ]}
          />
        </div>
      </ModalBackdrop>
    );

    const exportBtn = screen.getByRole("button", { name: "导出" });
    fireEvent.click(exportBtn);
    const exportMenu = screen.getByRole("menu", { name: "导出菜单" });
    expect(exportMenu.closest('[data-floating-portal="true"]')).toBeTruthy();

    // 按 Escape 仅关闭浮层菜单，不得关闭底层 ModalBackdrop
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "导出菜单" })).toBeNull();
    expect(onCloseModal).not.toHaveBeenCalled();

    // 再次打开并执行菜单项
    fireEvent.click(exportBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: "导出为 Markdown" }));
    expect(onExport).toHaveBeenCalledWith("md");
    expect(screen.queryByRole("menu", { name: "导出菜单" })).toBeNull();

    // closeOnSelect=false 保持菜单展开便于多选勾选
    fireEvent.click(screen.getByRole("button", { name: "授权成员" }));
    const membersMenu = screen.getByRole("menu", { name: "授权成员列表" });
    fireEvent.click(within(membersMenu).getByRole("menuitemcheckbox", { name: "bob@acme.dev" }));
    expect(onToggleMember).toHaveBeenCalledWith("u2");
    expect(screen.getByRole("menu", { name: "授权成员列表" })).toBeTruthy();

    // 再按一次 Escape 关闭菜单，再按一次才关闭弹窗
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "授权成员列表" })).toBeNull();
    expect(onCloseModal).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseModal).toHaveBeenCalledTimes(1);
  });

  it("renders Badge tones, pill, mono, and Card variants", () => {
    render(
      <Card as="section" variant="dashed" data-testid="card-box">
        <Badge tone="success" pill mono data-testid="status-pill">
          已启用
        </Badge>
      </Card>
    );

    const card = screen.getByTestId("card-box");
    expect(card.tagName).toBe("SECTION");
    expect(card.className).toContain("border-dashed");
    expect(card.className).toContain("bg-sidebar");
    expect(card.style.backgroundColor).toBe("");

    const badge = screen.getByTestId("status-pill");
    expect(badge.className).toContain("bg-status-success-bg");
    expect(badge.className).toContain("text-status-success-fg");
    expect(badge.className).toContain("rounded-full");
    expect(badge.className).toContain("font-code");
  });

  it("does not trigger extra passive re-renders or loop warnings when inline options/items update while closed or streaming", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let selectRenders = 0;
      let dropdownRenders = 0;

      const StreamingParent: React.FC<{ tick: number }> = ({ tick }) => (
        <div>
          <span data-testid="tick-val">{tick}</span>
          <React.Profiler
            id="select-prof"
            onRender={() => {
              selectRenders += 1;
            }}
          >
            <Select
              aria-label="流式选项"
              value="a"
              options={[
                { value: "a", label: "选项 A" },
                { value: "b", label: "选项 B" }
              ]}
            />
          </React.Profiler>
          <React.Profiler
            id="dropdown-prof"
            onRender={() => {
              dropdownRenders += 1;
            }}
          >
            <DropdownButton
              label="流式菜单"
              menuAriaLabel="流式下拉列表"
              items={[
                { id: "x", label: "动作 X", selected: true, onSelect: () => {} },
                { id: "y", label: "动作 Y", onSelect: () => {} }
              ]}
            />
          </React.Profiler>
        </div>
      );

      const { rerender } = render(<StreamingParent tick={0} />);

      // 先打开并关闭一次使 highlightedIndex 从非 -1 回到 -1（在 alternate 上留下曾修改态）
      const selectTrigger = screen.getByRole("button", { name: "流式选项" });
      fireEvent.click(selectTrigger);
      fireEvent.keyDown(selectTrigger, { key: "ArrowDown" });
      fireEvent.keyDown(window, { key: "Escape" });

      const dropdownTrigger = screen.getByRole("button", { name: "流式菜单" });
      fireEvent.click(dropdownTrigger);
      fireEvent.keyDown(dropdownTrigger, { key: "ArrowDown" });
      fireEvent.keyDown(window, { key: "Escape" });

      const rendersBeforeBurst = { select: selectRenders, dropdown: dropdownRenders };
      for (let i = 1; i <= 70; i++) {
        rerender(<StreamingParent tick={i} />);
      }

      // 每次外部更新只应带来 1 次对应重绘，不得因 useEffect 反复调度 setHighlightedIndex(-1)
      expect(selectRenders - rendersBeforeBurst.select).toBe(70);
      expect(dropdownRenders - rendersBeforeBurst.dropdown).toBe(70);

      // 在展开状态下若父组件连续重建 options/items，当前键盘高亮索引也应保持稳定不被重置
      fireEvent.click(selectTrigger);
      fireEvent.keyDown(selectTrigger, { key: "ArrowDown" });
      const listbox = screen.getByRole("listbox", { name: "流式选项列表" });
      expect(within(listbox).getByRole("option", { name: "选项 B" }).className).toContain("bg-hover");
      rerender(<StreamingParent tick={71} />);
      expect(within(screen.getByRole("listbox", { name: "流式选项列表" })).getByRole("option", { name: "选项 B" }).className).toContain("bg-hover");

      const maxDepthErrors = errorSpy.mock.calls.filter((args) =>
        args.some((arg) => String(arg).includes("Maximum update depth exceeded"))
      );
      expect(maxDepthErrors).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("supports adaptive no-scroll Select layout with unbounded height and multi-column distribution", () => {
    // 1. computeFloatingMenuPosition 在 unboundedHeight=true 时不限制 maxHeight，按完整高度向上定位
    const pos = computeFloatingMenuPosition(
      { left: 400, right: 500, top: 740, bottom: 760, width: 100, height: 20 },
      { width: 220, height: 420 },
      { width: 1280, height: 800 },
      { placement: "top-start", unboundedHeight: true }
    );
    expect(pos.maxHeight).toBeUndefined();
    expect(pos.top).toBe(740 - 6 - 420);

    // 2. computeAdaptiveSelectLayout：常规高度保持单列，空间不足时优先按整组自动分列，单组过大时均衡拆分并标记续组
    const groupedModels = [
      {
        label: "OpenAI · 组织网关",
        options: Array.from({ length: 8 }, (_, i) => ({ value: `o-${i}`, label: `GPT-${i + 1}` }))
      },
      {
        label: "Anthropic · 组织网关",
        options: Array.from({ length: 6 }, (_, i) => ({ value: `a-${i}`, label: `Claude-${i + 1}` }))
      },
      {
        label: "Google Gemini · 组织网关",
        options: Array.from({ length: 6 }, (_, i) => ({ value: `g-${i}`, label: `Gemini-${i + 1}` }))
      }
    ];

    const tallViewport = computeAdaptiveSelectLayout(groupedModels, 820, 1200);
    expect(tallViewport.columnCount).toBe(1);

    // 可用高度 500px：整组打包可将第 1 组（276px）与第 2、3 组（441px）拆为 2 列且不打断任何分组
    const mediumViewport = computeAdaptiveSelectLayout(groupedModels, 500, 1200);
    expect(mediumViewport.columnCount).toBe(2);
    expect(mediumViewport.columns.every((col) => estimateAdaptiveColumnHeight(col) <= 500)).toBe(true);
    expect(mediumViewport.columns.flat().every((seg) => !seg.isContinuation)).toBe(true);

    // 单一超长分组在矮视口下均衡拆分为多列并标记后续分片
    const singleHugeGroup = [
      {
        label: "聚合网关 · 组织网关",
        options: Array.from({ length: 24 }, (_, i) => ({ value: `m-${i}`, label: `Model ${i + 1}` }))
      }
    ];
    const shortViewport = computeAdaptiveSelectLayout(singleHugeGroup, 420, 1200);
    expect(shortViewport.columnCount).toBeGreaterThanOrEqual(2);
    expect(shortViewport.columns.flatMap((col) => col.flatMap((seg) => seg.items))).toHaveLength(24);
    expect(shortViewport.columns[1]?.[0]?.isContinuation).toBe(true);

    // 3. DOM 渲染：menuLayout="adaptive" 无 overflow-y-auto / slim-scroll / maxHeight，并在矮视口自动分列且支持左右方向键切换
    const origInnerHeight = window.innerHeight;
    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 440 });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });

    const onValueChange = vi.fn();
    try {
      render(
        <Select
          aria-label="自适应模型"
          placement="top-start"
          alignWidth="content"
          menuLayout="adaptive"
          value="o-0"
          groups={groupedModels}
          onValueChange={onValueChange}
        />
      );

      const trigger = screen.getByRole("button", { name: "自适应模型" });
      vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(
        new DOMRect(360, 400, 110, 20)
      );

      fireEvent.click(trigger);
      const listbox = screen.getByRole("listbox", { name: "自适应模型列表" });
      expect(listbox.getAttribute("data-menu-layout")).toBe("adaptive");
      expect(Number(listbox.getAttribute("data-menu-columns"))).toBeGreaterThanOrEqual(2);
      expect(listbox.className).toContain("overflow-visible");
      expect(listbox.className).not.toContain("overflow-y-auto");
      expect(listbox.className).not.toContain("slim-scroll");
      expect(listbox.style.maxHeight).toBe("");
      expect(within(listbox).getAllByRole("option")).toHaveLength(20);

      // 按 ArrowRight 跳转到右侧列对应行并回车确认
      fireEvent.keyDown(trigger, { key: "ArrowRight" });
      fireEvent.keyDown(trigger, { key: "Enter" });
      expect(onValueChange).toHaveBeenCalledTimes(1);
      expect(onValueChange).not.toHaveBeenCalledWith("o-0");
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: origInnerHeight });
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origInnerWidth });
    }
  });
});
