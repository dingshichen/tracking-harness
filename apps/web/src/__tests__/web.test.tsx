// @vitest-environment happy-dom
import React from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useHarnessStore } from "@tracking-harness/ui";
import { App } from "../App.js";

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
          createdAt: new Date().toISOString()
        }
      ]
    });

    render(<App />);
    expect(screen.getByText(/Human Takeover Required/)).toBeTruthy();
    expect(screen.getByText(/noVNC/)).toBeTruthy();
  });
});
