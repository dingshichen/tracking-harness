// @vitest-environment happy-dom
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHarnessStore } from "@tracking-harness/ui";
import { App } from "../App.js";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("apps/web", () => {
  it("renders WorkbenchLayout with noVNC takeover support", () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      pendingInterrupt: {
        kind: "takeover",
        interruptId: "int-vnc",
        reason: "captcha",
        url: "https://example.com/challenge",
        vncUrl: "ws://localhost:6080",
        message: "Solve Cloudflare Turnstile"
      },
      messages: [
        {
          id: "u1",
          role: "user",
          text: "Open portal",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: new Date().toISOString()
        }
      ]
    });

    render(<App />);
    expect(screen.getByText(/Human Takeover Required/)).toBeTruthy();
    expect(screen.getByText(/noVNC/)).toBeTruthy();
  });

  it("passes VITE_HARNESS_URL to store init when configured", () => {
    const initSpy = vi.fn(async () => {});
    vi.stubEnv("VITE_HARNESS_URL", "http://127.0.0.1:14390");
    useHarnessStore.setState({
      init: initSpy,
      connected: true,
      pendingInterrupt: null,
      messages: []
    });

    render(<App />);
    expect(initSpy).toHaveBeenCalledWith("http://127.0.0.1:14390");
  });
});
