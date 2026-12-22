// @vitest-environment happy-dom
/**
 * MarkdownContent 表格管道解析、受控图片渲染、链接协议安全与任务列表/代码块回归测试 (#656)
 *
 * @author ding.shichen
 */
import React from "react";
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  CodeBlock,
  MarkdownContent,
  sanitizeHref,
  sanitizeImageSrc,
  splitTableCells
} from "../components/MarkdownContent.js";
import { registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("packages/ui MarkdownContent 表格解析、图片渲染与链接安全 (#656)", () => {
  it("splitTableCells 正确跳过单/多反引号行内代码与转义竖线，不误切联合类型与 Shell 管道", () => {
    expect(splitTableCells("| 字段 | 类型 | 示例命令 |")).toEqual(["字段", "类型", "示例命令"]);

    expect(
      splitTableCells("| id | `string | number | null` | `ps aux | grep node | wc -l` |")
    ).toEqual(["id", "`string | number | null`", "`ps aux | grep node | wc -l`"]);

    // 多反引号代码跨度内含 `|` 和单反引号
    expect(
      splitTableCells("| 语法 | ``a | `b` | c`` | 说明 |")
    ).toEqual(["语法", "``a | `b` | c``", "说明"]);

    // 普通文本与代码段内转义 `\|` 均还原为 `|` 且不拆列；行尾 `\|` 不被误删
    expect(splitTableCells("| A \\| B | `foo \\| bar` | 结尾 \\|")).toEqual([
      "A | B",
      "`foo | bar`",
      "结尾 |"
    ]);

    // `\\|` 属于转义反斜杠 + 真实列分隔符
    expect(splitTableCells("| 路径\\\\| 下一列 |")).toEqual(["路径\\\\", "下一列"]);
  });

  it("含 TS 联合类型与 Shell 管道的 Markdown 表格零错列、零丢数据，且外层容器具备 .slim-scroll", () => {
    const md = [
      "| 字段 | 类型 | 排查命令 | 说明 |",
      "| --- | --- | --- | --- |",
      "| `mode` | `\"auto\" | \"manual\" | \"plan\"` | `ps aux | grep harness | head -n 5` | A \\| B 兼容 |"
    ].join("\n");

    const { container } = render(<MarkdownContent content={md} />);
    const scrollWrapper = container.querySelector("table")?.parentElement;
    expect(scrollWrapper?.className).toContain("slim-scroll");
    expect(scrollWrapper?.className).toContain("overflow-x-auto");

    const cells = Array.from(container.querySelectorAll("tbody td")).map((td) => td.textContent);
    expect(cells).toEqual([
      "mode",
      "\"auto\" | \"manual\" | \"plan\"",
      "ps aux | grep harness | head -n 5",
      "A | B 兼容"
    ]);
  });

  it("支持受控图片语法 ![alt](url) 渲染，并在加载失败时降级展示 alt，不再错渲为 !alt 链接", () => {
    const md = [
      "架构示意：![系统架构图](https://example.com/arch.png)",
      "",
      "站内图示：![本地图标](/assets/logo.svg)",
      "",
      "带链接图片：[![构建通过](https://example.com/badge.svg)](https://example.com/ci)"
    ].join("\n");

    const { container } = render(<MarkdownContent content={md} />);
    const imgs = container.querySelectorAll("img");
    expect(imgs).toHaveLength(3);
    expect(imgs[0]?.getAttribute("src")).toBe("https://example.com/arch.png");
    expect(imgs[0]?.getAttribute("alt")).toBe("系统架构图");
    expect(imgs[1]?.getAttribute("src")).toBe("/assets/logo.svg");
    expect(imgs[1]?.getAttribute("alt")).toBe("本地图标");
    expect(imgs[2]?.getAttribute("src")).toBe("https://example.com/badge.svg");
    expect(imgs[2]?.closest("a")?.getAttribute("href")).toBe("https://example.com/ci");

    // 绝不把 ![系统架构图](...) 错渲为带感叹号的纯文本链接
    expect(container.textContent).not.toContain("!系统架构图");
    expect(container.textContent).not.toContain("!本地图标");

    // 模拟图片加载失败 -> 友好降级展示 alt 文本
    fireEvent.error(imgs[0]!);
    const fallback = screen.getByTestId("markdown-image-fallback");
    expect(fallback.textContent).toContain("系统架构图");
    expect(container.querySelectorAll("img")).toHaveLength(2);
  });

  it("拒绝危险协议图片与 // 协议相对外链，同时保持单斜杠站内路径与标准协议正常", () => {
    // sanitizeHref 单元测试
    expect(sanitizeHref("/docs/guide")).toBe("/docs/guide");
    expect(sanitizeHref("#section-1")).toBe("#section-1");
    expect(sanitizeHref("https://example.com/a")).toBe("https://example.com/a");
    expect(sanitizeHref("http://example.com/a")).toBe("http://example.com/a");
    expect(sanitizeHref("mailto:dev@example.com")).toBe("mailto:dev@example.com");

    expect(sanitizeHref("//evil.com/path")).toBeNull();
    expect(sanitizeHref("///evil.com/path")).toBeNull();
    expect(sanitizeHref("/\\evil.com/path")).toBeNull();
    expect(sanitizeHref("javascript:alert(1)")).toBeNull();
    expect(sanitizeHref("data:text/html,<script>alert(1)</script>")).toBeNull();

    // sanitizeImageSrc 单元测试
    expect(sanitizeImageSrc("https://example.com/a.png")).toBe("https://example.com/a.png");
    expect(sanitizeImageSrc("/images/a.png")).toBe("/images/a.png");
    expect(sanitizeImageSrc("//evil.com/a.png")).toBeNull();
    expect(sanitizeImageSrc("javascript:alert(1)")).toBeNull();
    expect(sanitizeImageSrc("mailto:dev@example.com")).toBeNull();
    expect(sanitizeImageSrc("#anchor")).toBeNull();

    // 渲染层：危险图片不生成 <img> 也不生成 <a>；协议相对链接不生成 <a>
    const md = [
      "![恶意脚本](javascript:alert(1))",
      "![协议相对图片](//evil.com/tracker.png)",
      "[危险外链](//evil.com/phish)",
      "[站内文档](/docs/overview)"
    ].join("\n\n");

    const { container } = render(<MarkdownContent content={md} />);
    expect(container.querySelectorAll("img")).toHaveLength(0);
    const links = Array.from(container.querySelectorAll("a"));
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("/docs/overview");
    expect(links[0]?.textContent).toBe("站内文档");
    expect(container.textContent).toContain("恶意脚本");
    expect(container.textContent).toContain("协议相对图片");
  });

  it("任务列表使用语义化自定义勾选图标且无原生 checkbox，无语言代码块顶栏显示中文「代码」", () => {
    const md = [
      "- [x] 已完成任务项",
      "- [ ] 待处理任务项",
      "",
      "```",
      "plain snippet",
      "```"
    ].join("\n");

    const { container } = render(<MarkdownContent content={md} />);

    // 绝不使用原生 checkbox
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    const doneIcon = screen.getByRole("img", { name: "已完成任务" });
    const todoIcon = screen.getByRole("img", { name: "未完成任务" });
    expect(doneIcon.getAttribute("data-task-checked")).toBe("true");
    expect(todoIcon.getAttribute("data-task-checked")).toBe("false");

    // 无语言代码块顶栏显示中文「代码」
    expect(screen.getByText("代码")).toBeTruthy();
    expect(screen.queryByText("code")).toBeNull();

    // 有语言标识代码块保留对应语言名
    const { container: tsContainer } = render(<CodeBlock code="const x = 1;" language="ts" />);
    expect(tsContainer.textContent).toContain("ts");
  });
});
