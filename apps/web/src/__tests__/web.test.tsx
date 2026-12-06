// @vitest-environment happy-dom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHarnessStore } from "@tracking-harness/ui";
import { App } from "../App.js";

const initialWebStoreSnapshot = useHarnessStore.getState();

afterEach(() => {
  cleanup();
  useHarnessStore.setState(initialWebStoreSnapshot, true);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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
      openPanels: ["browser"],
      activeArtifactId: null,
      activeSessionStatus: "awaiting_takeover",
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
    expect(screen.getByTestId("novnc-viewport-root")).toBeTruthy();
    expect(screen.getAllByText(/noVNC/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByTestId("takeover-complete-btn").textContent).toContain("交还继续");
    expect(screen.getByTestId("takeover-complete-btn").textContent).not.toContain("Agent");
    expect(screen.getByTestId("takeover-cancel-btn").textContent).toContain("取消接管");
  });

  it("never exposes unticketed control-center /vnc/ URL to VncTakeoverViewport and shows reconnect overlay after disconnect (#171)", async () => {
    const openedSocketUrls: string[] = [];
    const createdSockets: Array<{ triggerClose: (code?: number, reason?: string) => void }> = [];
    class FakeWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSING = 2;
      readonly CLOSED = 3;
      url: string;
      protocol = "";
      binaryType: BinaryType = "arraybuffer";
      readyState = FakeWebSocket.CONNECTING;
      onopen: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: unknown) => void) | null = null;
      private listeners = new Map<string, Set<(ev: unknown) => void>>();

      constructor(url: string | URL) {
        this.url = String(url);
        openedSocketUrls.push(this.url);
        createdSockets.push({
          triggerClose: (code = 1006, reason = "ticket consumed") => {
            if (this.readyState === FakeWebSocket.CLOSED) return;
            this.readyState = FakeWebSocket.CLOSED;
            const ev = { type: "close", code, reason, wasClean: false };
            this.onclose?.(ev);
            for (const fn of this.listeners.get("close") ?? []) {
              fn(ev);
            }
          }
        });
      }

      addEventListener(type: string, fn: (ev: unknown) => void) {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(fn);
      }

      removeEventListener(type: string, fn: (ev: unknown) => void) {
        this.listeners.get(type)?.delete(fn);
      }

      send(_data: unknown) {}

      close() {
        this.readyState = FakeWebSocket.CLOSED;
      }
    }
    vi.stubGlobal("WebSocket", FakeWebSocket);

    const { controlCenterClient } = useHarnessStore.getState();
    const tokenSpy = vi.spyOn(controlCenterClient, "getAccessToken").mockReturnValue("cc-token-web-171");
    let resolveFirstTicket!: (value: { ticket: string; expiresAt: string }) => void;
    let resolveSecondTicket!: (value: { ticket: string; expiresAt: string }) => void;
    const ticketSpy = vi
      .spyOn(controlCenterClient, "createWsTicket")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstTicket = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondTicket = resolve;
          })
      );

    try {
      useHarnessStore.setState({
        init: vi.fn(async () => {}),
        bootstrapControlCenter: vi.fn(async () => {}),
        refreshActiveCloudSessions: vi.fn(async () => {}),
        refreshSessions: vi.fn(async () => {}),
        authStatus: "authenticated",
        executionMode: "cloud",
        activeWorkspaceId: null,
        activeSessionId: "sess-web-171",
        connected: true,
        openPanels: ["browser"],
        activeArtifactId: null,
        activeSessionStatus: "awaiting_takeover",
        takeoverVncBaseUrl: "ws://127.0.0.1:17721/vnc/sess-web-171",
        takeoverVncDisconnected: false,
        pendingInterrupt: {
          kind: "takeover",
          interruptId: "int-web-171",
          reason: "captcha",
          url: "https://example.com/verify",
          vncUrl: "ws://127.0.0.1:17721/vnc/sess-web-171",
          message: "完成验证码校验"
        }
      });

      render(<App />);
      expect(await screen.findByTestId("takeover-vnc-loading")).toBeTruthy();
      expect(screen.queryByTestId("novnc-viewport-root")).toBeNull();
      expect(openedSocketUrls).toEqual([]);
      await waitFor(() => {
        expect(ticketSpy).toHaveBeenCalledWith("vnc", undefined, "sess-web-171");
      });

      await act(async () => {
        resolveFirstTicket({
          ticket: "web-vnc-ticket-1",
          expiresAt: "2026-11-29T12:00:00.000Z"
        });
      });
      expect(await screen.findByTestId("novnc-viewport-root")).toBeTruthy();
      expect(openedSocketUrls).toEqual(["ws://127.0.0.1:17721/vnc/sess-web-171?ticket=web-vnc-ticket-1"]);

      await act(async () => {
        createdSockets[0]?.triggerClose(4001, "VNC 连接已断开");
      });
      expect(await screen.findByTestId("takeover-vnc-disconnected")).toBeTruthy();
      expect(screen.queryByTestId("novnc-viewport-root")).toBeNull();
      const afterDisconnect = useHarnessStore.getState();
      if (afterDisconnect.pendingInterrupt?.kind === "takeover") {
        expect(afterDisconnect.pendingInterrupt.vncUrl).toBeUndefined();
      }

      fireEvent.click(screen.getByTestId("takeover-reconnect-vnc-btn"));
      await waitFor(() => {
        expect(ticketSpy).toHaveBeenCalledTimes(2);
      });
      await act(async () => {
        resolveSecondTicket({
          ticket: "web-vnc-ticket-2",
          expiresAt: "2026-11-29T12:05:00.000Z"
        });
      });
      expect(await screen.findByTestId("novnc-viewport-root")).toBeTruthy();
      expect(openedSocketUrls).toEqual([
        "ws://127.0.0.1:17721/vnc/sess-web-171?ticket=web-vnc-ticket-1",
        "ws://127.0.0.1:17721/vnc/sess-web-171?ticket=web-vnc-ticket-2"
      ]);
    } finally {
      tokenSpy.mockRestore();
      ticketSpy.mockRestore();
    }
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
