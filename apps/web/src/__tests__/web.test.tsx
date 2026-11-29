// @vitest-environment happy-dom
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHarnessStore } from "@tracking-harness/ui";
import { App } from "../App.js";

afterEach(() => {
  cleanup();
  useHarnessStore.setState({
    pendingInterrupt: null,
    openPanels: [],
    activeArtifactId: null,
    browserAutoOpenedForTakeover: false
  });
  vi.unstubAllEnvs();
  delete (window as unknown as { __CONTROL_CENTER_URL__?: string }).__CONTROL_CENTER_URL__;
});

describe("apps/web", () => {
  it("renders LoginView when unauthenticated on web", () => {
    const bootstrapSpy = vi.fn(async () => {});
    useHarnessStore.setState({
      bootstrapControlCenter: bootstrapSpy,
      checkControlCenterStatus: vi.fn(async () => ({
        initialized: true,
        oidcEnabled: false,
        registrationAllowed: false
      })),
      authStatus: "unauthenticated",
      authError: null,
      connected: false,
      pendingInterrupt: null,
      messages: []
    });

    render(<App />);
    expect(screen.getByTestId("control-center-login-view")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Tracking Harness" })).toBeTruthy();
    expect(screen.getByTestId("sso-browser-login-btn")).toBeTruthy();
    expect(screen.queryByLabelText("邮箱")).toBeNull();
    expect(screen.queryByLabelText("密码")).toBeNull();
    expect(screen.queryByLabelText("中控服务地址")).toBeNull();
    expect(
      screen.queryByText(/Organization models and personal BYOK keys are encrypted in Control Center/)
    ).toBeNull();
    expect(bootstrapSpy).toHaveBeenCalledTimes(1);
  });

  it("renders WorkbenchLayout with noVNC takeover support", () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      authStatus: "authenticated",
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
    expect(screen.getByText(/需要人工接管/)).toBeTruthy();
    expect(screen.getByTestId("browser-takeover-pane")).toBeTruthy();
    expect(screen.getAllByText(/noVNC/).length).toBeGreaterThanOrEqual(1);
  });

  it("passes VITE_CONTROL_CENTER_URL and VITE_HARNESS_URL to bootstrapControlCenter", () => {
    const bootstrapSpy = vi.fn(async () => {});
    vi.stubEnv("VITE_CONTROL_CENTER_URL", "http://127.0.0.1:14490");
    vi.stubEnv("VITE_HARNESS_URL", "http://127.0.0.1:14390");
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: bootstrapSpy,
      authStatus: "authenticated",
      connected: true,
      pendingInterrupt: null,
      messages: []
    });

    render(<App />);
    expect(bootstrapSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultControlCenterUrl: "http://127.0.0.1:14490",
        defaultServerUrl: "http://127.0.0.1:14390",
        requireControlCenterAuth: true
      })
    );
  });

  it("reads runtime window.__CONTROL_CENTER_URL__ startup configuration when present", () => {
    const bootstrapSpy = vi.fn(async () => {});
    (window as unknown as { __CONTROL_CENTER_URL__?: string }).__CONTROL_CENTER_URL__ =
      "http://127.0.0.1:14499";
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: bootstrapSpy,
      authStatus: "authenticated",
      connected: true,
      pendingInterrupt: null,
      messages: []
    });

    render(<App />);
    expect(bootstrapSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultControlCenterUrl: "http://127.0.0.1:14499",
        requireControlCenterAuth: true
      })
    );
  });
});
