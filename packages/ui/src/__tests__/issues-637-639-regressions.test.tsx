// @vitest-environment happy-dom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SideChatDrawer } from "../components/SideChatDrawer.js";
import { UsageHeatmapSection } from "../components/UsageHeatmapSection.js";
import { AppearancePreferencesSection } from "../components/AppearancePreferencesSection.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

afterEach(cleanup);

describe("issues #637, #638, #639 regressions", () => {
  it("renders empty state, visible copy/quote actions, and multiline textarea in SideChatDrawer (#637)", () => {
    const insertSpy = vi.fn();
    useHarnessStore.setState({
      sideChatOpen: true,
      sideChatMessages: [],
      sideChatLoading: false,
      insertIntoComposer: insertSpy
    });
    const { rerender } = render(<SideChatDrawer />);
    expect(screen.getByTestId("side-chat-empty-state")).toBeTruthy();
    const textarea = screen.getByLabelText("输入侧边追问");
    expect(textarea.tagName).toBe("TEXTAREA");

    useHarnessStore.setState({
      sideChatMessages: [{ id: "m1", role: "assistant", text: "测试回复内容" }]
    });
    rerender(<SideChatDrawer />);
    expect(screen.getByTestId("side-msg-copy-btn")).toBeTruthy();
    fireEvent.click(screen.getByTestId("side-msg-quote-btn"));
    expect(insertSpy).toHaveBeenCalledWith("> 测试回复内容\n\n", "append");
  });

  it("shows '—' for cache hit rate when requests === 0 in UsageHeatmapSection (#639)", () => {
    useHarnessStore.setState({
      executionMode: "cloud",
      myUsageHeatmap: {
        timezone: "Asia/Shanghai",
        earliestDate: null,
        days: []
      },
      localUsageHeatmap: null,
      selectedHeatmapDate: null,
      accountUsageLoading: false
    });
    render(<UsageHeatmapSection />);
    expect(screen.getByTestId("heatmap-kpi-cache-hit").textContent).toBe("—");
  });

  it("disables system notification switch and shows recheck button when browser permission is denied (#639)", () => {
    const origNotification = globalThis.Notification;
    Object.defineProperty(globalThis, "Notification", {
      configurable: true,
      value: { permission: "denied", requestPermission: vi.fn(async () => "denied") }
    });
    try {
      render(<AppearancePreferencesSection />);
      const toggle = screen.getByTestId("setting-notifications-toggle") as HTMLButtonElement;
      expect(toggle.disabled).toBe(true);
      expect(screen.getByTestId("browser-notification-denied-hint")).toBeTruthy();
      expect(screen.getByTestId("recheck-notification-permission-btn")).toBeTruthy();
    } finally {
      Object.defineProperty(globalThis, "Notification", {
        configurable: true,
        value: origNotification
      });
    }
  });
});
