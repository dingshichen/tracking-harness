// @vitest-environment happy-dom
import React from "react";
import { cleanup, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessSettings } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

afterEach(() => {
  cleanup();
});

describe("packages/ui Workbench", () => {
  it("renders LeftSidebar, Center Chat, RightInspector, and switches modes & density", async () => {
    // Prevent real network init calls during isolated UI component test
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [
        {
          id: "sess-ui-1",
          title: "Design Review",
          status: "idle",
          workbenchMode: "cowork",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-ui-1",
      environment: {
        hostLabel: "This computer",
        mode: "local",
        platform: "win32",
        workspaceRoots: ["/repo"],
        activeRoot: "/repo/tracking_harness",
        gitBranch: "main",
        gitDirtyCount: 2,
        vncAvailable: false
      },
      contextSnapshot: {
        usedTokens: 147_200,
        totalTokens: 1_000_000,
        usedPercent: 15,
        categories: [
          { key: "messages", label: "Messages", tokens: 80_000, percent: 8, color: "#C96442" },
          { key: "autocompact_buffer", label: "Autocompact buffer", tokens: 150_000, percent: 15, color: "#A89F91" }
        ],
        mcpToolsList: [{ id: "m1", name: "resolve-library-id", tokens: 400 }],
        memoryFilesList: [{ id: "mem1", name: "AGENTS.md", tokens: 600 }],
        skillsList: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // Verify 3-column workbench & desktop-design.md elements
    expect(screen.getByLabelText("Left Sidebar")).toBeTruthy();
    expect(screen.getByLabelText("Right Inspector Sidebar")).toBeTruthy();
    expect(screen.getByText("15% used")).toBeTruthy();
    expect(screen.getByText("Autocompact buffer")).toBeTruthy();
    expect(screen.getByText("git:main")).toBeTruthy();

    // Desktop native window controls appear when isDesktop: true
    expect(screen.getByLabelText("Minimize")).toBeTruthy();

    // Cycle view density: normal -> verbose -> summary
    const densityBtn = screen.getByTitle("Cycle View Density (Ctrl+O)");
    fireEvent.click(densityBtn);
    expect(useHarnessStore.getState().viewDensity).toBe("verbose");

    // Toggle Side Chat drawer
    fireEvent.click(screen.getByTitle("Open Side Chat (Ctrl+;)"));
    expect(screen.getByLabelText("Side Chat Drawer")).toBeTruthy();
  });

  it("lets user add provider, fetch models in one click, and only shows enabled models in chat selector", async () => {
    let serverSettings: HarnessSettings = {
      activeModelId: "",
      providers: [],
      models: [],
      systemInstructions: "",
      permissionMode: "auto",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [],
      plugins: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    const fakeClient = {
      call: vi.fn(async (method: string, params?: unknown) => {
        if (method === "settings.update") {
          serverSettings = { ...serverSettings, ...(params as Partial<HarnessSettings>) };
          return serverSettings;
        }
        if (method === "provider.fetchModels") {
          return {
            models: [
              { model: "gpt-4o", label: "GPT-4o" },
              { model: "gpt-4o-mini", label: "GPT-4o mini" }
            ]
          };
        }
        if (method === "session.updateMode") {
          const p = params as { sessionId: string; modelId?: string };
          return {
            ...useHarnessStore.getState().sessions[0]!,
            modelId: p.modelId
          };
        }
        return {};
      }),
      subscribe: vi.fn(() => () => {}),
      uploadFile: vi.fn(),
      setBaseUrl: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310",
      getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s1"
    };

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      settings: serverSettings,
      settingsModalOpen: false,
      sessions: [
        {
          id: "sess-ui-2",
          title: "Provider Flow",
          status: "idle",
          workbenchMode: "cowork",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-ui-2"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. Initially no model is enabled: chat dialog should NOT list hardcoded models
    expect(screen.queryByLabelText("Active Model")).toBeNull();
    const configureBtn = screen.getByLabelText("Configure Model in Settings");
    expect(configureBtn).toBeTruthy();

    // 2. Open Settings modal, add a provider, and click Save & Fetch Models
    fireEvent.click(configureBtn);
    const dialog = await screen.findByRole("dialog", { name: "Settings · Providers & Gateway" });

    fireEvent.change(within(dialog).getByLabelText("Provider Name"), {
      target: { value: "My OpenAI" }
    });
    fireEvent.change(within(dialog).getByLabelText("Provider Base URL"), {
      target: { value: "https://api.openai.com/v1" }
    });
    fireEvent.change(within(dialog).getByLabelText("Provider API Key"), {
      target: { value: "sk-live-test" }
    });
    fireEvent.click(within(dialog).getByText("Save & Fetch Models"));

    // 3. Fetched models appear in Settings (disabled by default) and STILL not in chat selector
    await waitFor(() => {
      expect(within(dialog).getByLabelText("Enable model gpt-4o")).toBeTruthy();
      expect(within(dialog).getByLabelText("Enable model gpt-4o-mini")).toBeTruthy();
    });
    expect(screen.queryByLabelText("Active Model")).toBeNull();

    // 4. Enable only gpt-4o
    fireEvent.click(within(dialog).getByLabelText("Enable model gpt-4o"));

    await waitFor(() => {
      const modelSelect = screen.getByLabelText("Active Model") as HTMLSelectElement;
      const optionLabels = Array.from(modelSelect.options).map((o) => o.text);
      expect(optionLabels).toEqual(["GPT-4o · xhigh"]);
    });

    // 5. Disabling the provider removes its enabled models from the chat selector
    fireEvent.click(within(dialog).getByLabelText("Enable provider My OpenAI"));
    await waitFor(() => {
      expect(screen.queryByLabelText("Active Model")).toBeNull();
    });
  });

  it("createBrowserPlatformBridge resolves defaultServerUrl without letting empty overrides clobber fallbacks", () => {
    const win = window as unknown as { __HARNESS_URL__?: string };
    const previous = win.__HARNESS_URL__;
    try {
      delete win.__HARNESS_URL__;
      expect(createBrowserPlatformBridge().defaultServerUrl).toBe("http://127.0.0.1:14310");
      expect(
        createBrowserPlatformBridge({ defaultServerUrl: undefined }).defaultServerUrl
      ).toBe("http://127.0.0.1:14310");
      expect(createBrowserPlatformBridge({ defaultServerUrl: "  " }).defaultServerUrl).toBe(
        "http://127.0.0.1:14310"
      );

      win.__HARNESS_URL__ = "http://127.0.0.1:14411";
      expect(
        createBrowserPlatformBridge({ defaultServerUrl: undefined }).defaultServerUrl
      ).toBe("http://127.0.0.1:14411");

      expect(
        createBrowserPlatformBridge({ defaultServerUrl: "http://127.0.0.1:14390" }).defaultServerUrl
      ).toBe("http://127.0.0.1:14390");
    } finally {
      if (previous === undefined) {
        delete win.__HARNESS_URL__;
      } else {
        win.__HARNESS_URL__ = previous;
      }
    }
  });
});
