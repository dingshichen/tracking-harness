// @vitest-environment happy-dom
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Badge,
  Button,
  Card,
  Input,
  Select,
  Textarea
} from "../primitives/index.js";

afterEach(cleanup);

describe("UI primitives", () => {
  it("renders Button variants, loading aria-busy, disabled guard, and forwarded ref", () => {
    const onClick = vi.fn();
    const ref = React.createRef<HTMLButtonElement>();
    const { rerender } = render(
      <Button ref={ref} variant="primary" size="md" onClick={onClick}>
        保存配置
      </Button>
    );

    const btn = screen.getByRole("button", { name: "保存配置" });
    expect(ref.current).toBe(btn);
    expect(btn.getAttribute("type")).toBe("button");
    expect(btn.className).toContain("bg-accent");
    expect(btn.className).toContain("text-on-solid");
    expect(btn.style.backgroundColor).toBe("");

    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);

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

  it("renders Input, Textarea, and Select with surface classes and refs", () => {
    const inputRef = React.createRef<HTMLInputElement>();
    const textareaRef = React.createRef<HTMLTextAreaElement>();
    const selectRef = React.createRef<HTMLSelectElement>();

    render(
      <div>
        <Input ref={inputRef} aria-label="名称输入" surface="composer" fullWidth />
        <Textarea ref={textareaRef} aria-label="描述输入" surface="sidebar" />
        <Select ref={selectRef} aria-label="选项选择" defaultValue="b">
          <option value="a">A</option>
          <option value="b">B</option>
        </Select>
      </div>
    );

    expect(inputRef.current?.className).toContain("bg-composer");
    expect(inputRef.current?.className).toContain("w-full");
    expect(inputRef.current?.style.backgroundColor).toBe("");
    expect(textareaRef.current?.className).toContain("bg-sidebar");
    expect(selectRef.current?.value).toBe("b");
    expect(selectRef.current?.className).toContain("bg-elevated");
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
});
