// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Switch } from "../primitives/Switch.js";

afterEach(cleanup);

describe("Switch primitive", () => {
  it("renders role=switch with aria-checked and toggles with !checked", () => {
    const onCheckedChange = vi.fn();
    const { rerender } = render(
      <Switch checked={false} onCheckedChange={onCheckedChange} aria-label="启用通知" />
    );

    const toggle = screen.getByRole("switch", { name: "启用通知" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(toggle);
    expect(onCheckedChange).toHaveBeenCalledTimes(1);
    expect(onCheckedChange).toHaveBeenLastCalledWith(true);

    rerender(
      <Switch checked={true} onCheckedChange={onCheckedChange} aria-label="启用通知" />
    );
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(toggle);
    expect(onCheckedChange).toHaveBeenCalledTimes(2);
    expect(onCheckedChange).toHaveBeenLastCalledWith(false);
  });

  it("does not invoke onCheckedChange when disabled", () => {
    const onCheckedChange = vi.fn();
    render(
      <Switch
        checked={false}
        disabled
        onCheckedChange={onCheckedChange}
        aria-label="禁用开关"
      />
    );

    const toggle = screen.getByRole("switch", { name: "禁用开关" });
    fireEvent.click(toggle);
    expect(onCheckedChange).not.toHaveBeenCalled();
  });
});
