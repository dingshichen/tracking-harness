// @vitest-environment happy-dom
import path from "node:path";
import {
  act,
  cleanup,
  render,
  screen,
  fireEvent,
  waitFor,
  within
} from "@testing-library/react";
import {
  afterEach,
  describe,
  expect,
  it,
  vi
} from "vitest";
import type {
  ArtifactRecord,
  EnvironmentPreset,
  HarnessSettings,
  PermissionMode,
  ProviderConfig,
  SessionSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { ArtifactsPane } from "../components/ArtifactsPane.js";
import { ControlCenterProvidersSection } from "../components/ControlCenterSettingsSection.js";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { LoginView } from "../components/LoginView.js";
import { SettingsModal } from "../components/Modals.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  buildArtifactExportFileName,
  resolveArtifactFileExtension,
  resolveArtifactWorkspacePath
} from "../utils/artifact-export.js";
import { computeCodeChallengeS256, generateCodeVerifier, resolveControlCenterPortalUrl } from "../utils/sso-pkce.js";
import { formatProviderTypeLabel } from "../utils/labels.js";
import { selectCustomSelectOption, REAL_INIT, registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();
const REAL_SYNC_LOCAL_DAEMON_RUNTIME_CONTEXT =
  useHarnessStore.getState().syncLocalDaemonRuntimeContext;

describe("Control Center auth, BYOK providers & workspace sidebar", () => {
  it("LoginView renders browser SSO guide without embedded password inputs and triggers startBrowserSsoLogin", async () => {
    const prev = useHarnessStore.getState();
    const realActions = {
      setControlCenterUrl: prev.setControlCenterUrl,
      checkControlCenterStatus: prev.checkControlCenterStatus,
      startBrowserSsoLogin: prev.startBrowserSsoLogin,
      cancelBrowserSsoLogin: prev.cancelBrowserSsoLogin
    };

    const checkStatus = vi
      .fn()
      .mockResolvedValueOnce({
        initialized: false,
        oidcEnabled: false,
        registrationAllowed: false,
        portalUrl: "http://127.0.0.1:17722"
      })
      .mockResolvedValueOnce({
        initialized: true,
        oidcEnabled: false,
        registrationAllowed: false,
        portalUrl: "http://127.0.0.1:17722"
      });
    const setCcUrlSpy = vi.fn();
    const startSsoSpy = vi.fn(async () => {});
    const cancelSsoSpy = vi.fn(async () => {});

    try {
      useHarnessStore.setState({
        authStatus: "unauthenticated",
        authError: null,
        ssoFlowState: "idle",
        ssoAuthorizeUrl: null,
        controlCenterUrl: "http://127.0.0.1:17721",
        controlCenterPortalUrl: "http://127.0.0.1:17722",
        setControlCenterUrl: setCcUrlSpy,
        checkControlCenterStatus: checkStatus,
        startBrowserSsoLogin: startSsoSpy,
        cancelBrowserSsoLogin: cancelSsoSpy
      });

      const bridge = createBrowserPlatformBridge({
        defaultControlCenterUrl: "http://127.0.0.1:17721",
        defaultControlCenterPortalUrl: "http://127.0.0.1:17722",
        requireControlCenterAuth: true
      });

      const firstRender = render(<LoginView platformBridge={bridge} />);
      await waitFor(() => {
        expect(screen.getByRole("heading", { name: "Tracking Harness" })).toBeTruthy();
        expect(screen.getByRole("button", { name: /前往浏览器初始化并登录/ })).toBeTruthy();
      });
      expect(screen.queryByLabelText("Control Center URL")).toBeNull();
      expect(screen.queryByLabelText("Email")).toBeNull();
      expect(screen.queryByLabelText("Password")).toBeNull();
      expect(screen.queryByText(/通过浏览器中控门户/)).toBeNull();
      expect(screen.queryByText(/首次部署将在浏览器/)).toBeNull();
      expect(screen.queryByText(/点击下方按钮后/)).toBeNull();
      expect(screen.queryByText(/中控门户地址/)).toBeNull();
      expect(setCcUrlSpy).toHaveBeenCalledWith("http://127.0.0.1:17721");
      expect(checkStatus).toHaveBeenCalledWith("http://127.0.0.1:17721");

      fireEvent.click(screen.getByTestId("sso-browser-login-btn"));
      await waitFor(() => {
        expect(startSsoSpy).toHaveBeenCalledTimes(1);
      });

      firstRender.unmount();

      useHarnessStore.setState({
        ssoFlowState: "waiting_browser",
        ssoAuthorizeUrl: "http://127.0.0.1:17722/sso/authorize?state=abc"
      });
      render(<LoginView platformBridge={bridge} />);
      const waitingPanel = screen.getByTestId("sso-waiting-browser-panel");
      expect(waitingPanel).toBeTruthy();
      expect(within(waitingPanel).getByText("在浏览器中完成登录")).toBeTruthy();
      expect(screen.queryByText(/已为您打开中控门户网页/)).toBeNull();
      expect(screen.queryByTestId("sso-manual-url-box")).toBeNull();
      expect(screen.getByRole("button", { name: "重新打开" })).toBeTruthy();
      const copyBtn = screen.getByRole("button", { name: "复制链接" });
      expect(copyBtn).toBeTruthy();
      fireEvent.click(copyBtn);
      await waitFor(() => {
        expect(screen.getByTestId("sso-manual-url-box").textContent).toContain(
          "http://127.0.0.1:17722/sso/authorize?state=abc"
        );
      });
      fireEvent.click(screen.getByRole("button", { name: "取消" }));
      expect(cancelSsoSpy).toHaveBeenCalledTimes(1);

      cleanup();
      useHarnessStore.setState({ ssoFlowState: "idle", ssoAuthorizeUrl: null });
      render(<LoginView platformBridge={{ ...bridge, isDesktop: true, platform: "windows" }} />);
      expect(screen.queryByLabelText("Control Center URL")).toBeNull();
      expect(screen.queryByText(/桌面端通过本地守护进程在本地运行/)).toBeNull();
    } finally {
      useHarnessStore.setState(realActions);
    }
  });

  it("LoginView renders frameless drag regions and window controls on Desktop without affecting Web", async () => {
    const prev = useHarnessStore.getState();
    const realActions = {
      setControlCenterUrl: prev.setControlCenterUrl,
      checkControlCenterStatus: prev.checkControlCenterStatus,
      startBrowserSsoLogin: prev.startBrowserSsoLogin,
      cancelBrowserSsoLogin: prev.cancelBrowserSsoLogin
    };

    const minimizeWindow = vi.fn(async () => {});
    const toggleMaximizeWindow = vi.fn(async () => {});
    const closeWindow = vi.fn(async () => {});
    const checkStatus = vi.fn(async () => ({
      initialized: true,
      oidcEnabled: false,
      registrationAllowed: false,
      portalUrl: "http://127.0.0.1:17722"
    }));

    try {
      useHarnessStore.setState({
        authStatus: "unauthenticated",
        authError: null,
        ssoFlowState: "idle",
        ssoAuthorizeUrl: null,
        controlCenterUrl: "http://127.0.0.1:17721",
        controlCenterPortalUrl: "http://127.0.0.1:17722",
        setControlCenterUrl: vi.fn(),
        checkControlCenterStatus: checkStatus,
        startBrowserSsoLogin: vi.fn(async () => {}),
        cancelBrowserSsoLogin: vi.fn(async () => {})
      });

      const webBridge = createBrowserPlatformBridge({
        isDesktop: false,
        platform: "web",
        defaultControlCenterUrl: "http://127.0.0.1:17721",
        defaultControlCenterPortalUrl: "http://127.0.0.1:17722",
        requireControlCenterAuth: true
      });
      const desktopBridge = {
        ...webBridge,
        isDesktop: true,
        platform: "windows" as const,
        minimizeWindow,
        toggleMaximizeWindow,
        closeWindow
      };

      // 1. Web 模式不渲染桌面顶栏、窗口控制按钮及拖拽区域
      const webRender = render(<LoginView platformBridge={webBridge} />);
      expect(screen.queryByTestId("login-window-header")).toBeNull();
      expect(screen.queryByTestId("desktop-window-controls")).toBeNull();
      expect(document.querySelector("[data-tauri-drag-region]")).toBeNull();
      webRender.unmount();

      // 2. Desktop idle 状态：渲染拖拽顶栏、画布拖拽区、唯一窗口控制按钮与卡片免拖拽标记
      const idleRender = render(<LoginView platformBridge={desktopBridge} />);
      await waitFor(() => {
        expect(screen.getByTestId("login-window-header")).toBeTruthy();
      });
      const header = screen.getByTestId("login-window-header");
      const canvas = screen.getByTestId("login-drag-canvas");
      expect(header.hasAttribute("data-tauri-drag-region")).toBe(true);
      expect(canvas.hasAttribute("data-tauri-drag-region")).toBe(true);
      expect(screen.getAllByTestId("desktop-window-controls")).toHaveLength(1);
      const card = canvas.querySelector('[data-tauri-drag-region="false"]');
      expect(card).toBeTruthy();
      expect(card?.hasAttribute("data-no-drag")).toBe(true);

      fireEvent.click(within(header).getByRole("button", { name: "最小化" }));
      fireEvent.click(within(header).getByRole("button", { name: "最大化" }));
      fireEvent.click(within(header).getByRole("button", { name: "关闭窗口" }));
      expect(minimizeWindow).toHaveBeenCalledTimes(1);
      expect(toggleMaximizeWindow).toHaveBeenCalledTimes(1);
      expect(closeWindow).toHaveBeenCalledTimes(1);
      idleRender.unmount();

      // 3. Desktop waiting_browser 状态
      useHarnessStore.setState({
        authStatus: "unauthenticated",
        ssoFlowState: "waiting_browser",
        ssoAuthorizeUrl: "http://127.0.0.1:17722/sso/authorize?state=xyz"
      });
      const waitingRender = render(<LoginView platformBridge={desktopBridge} />);
      expect(screen.getByTestId("login-window-header").hasAttribute("data-tauri-drag-region")).toBe(true);
      expect(screen.getByTestId("login-drag-canvas").hasAttribute("data-tauri-drag-region")).toBe(true);
      expect(screen.getAllByTestId("desktop-window-controls")).toHaveLength(1);
      expect(screen.getByTestId("login-drag-canvas").querySelector('[data-tauri-drag-region="false"]')).toBeTruthy();
      waitingRender.unmount();

      // 4. Desktop checking / exchanging 状态
      for (const statePatch of [
        { authStatus: "checking" as const, ssoFlowState: "idle" as const },
        { authStatus: "unauthenticated" as const, ssoFlowState: "exchanging" as const }
      ]) {
        useHarnessStore.setState(statePatch);
        const loadingRender = render(<LoginView platformBridge={desktopBridge} />);
        expect(screen.getByTestId("login-window-header").hasAttribute("data-tauri-drag-region")).toBe(true);
        expect(screen.getByTestId("login-drag-canvas").hasAttribute("data-tauri-drag-region")).toBe(true);
        expect(screen.getAllByTestId("desktop-window-controls")).toHaveLength(1);
        loadingRender.unmount();
      }
    } finally {
      useHarnessStore.setState(realActions);
    }
  });

  it("startBrowserSsoLogin supports Desktop loopback flow and exchanges PKCE code", async () => {
    const prev = useHarnessStore.getState();
    const realActions = {
      checkControlCenterStatus: prev.checkControlCenterStatus,
      completeSsoExchange: prev.completeSsoExchange
    };
    const startLoopback = vi.fn(async () => ({
      port: 54321,
      redirectUri: "http://127.0.0.1:54321/auth/callback"
    }));
    let capturedUrl = "";
    const openExternalUrl = vi.fn(async (url: string) => {
      capturedUrl = url;
    });
    const awaitLoopback = vi.fn(async (expectedState: string) => ({
      code: "sso_" + "a".repeat(32),
      state: expectedState
    }));
    const completeSsoExchange = vi.fn(async () => {});

    try {
      useHarnessStore.setState({
        authStatus: "unauthenticated",
        controlCenterUrl: "http://127.0.0.1:17721",
        controlCenterPortalUrl: "http://127.0.0.1:17722",
        platformBridge: createBrowserPlatformBridge({
          isDesktop: true,
          platform: "windows",
          runtimeMode: "local-daemon",
          defaultControlCenterUrl: "http://127.0.0.1:17721",
          defaultControlCenterPortalUrl: "http://127.0.0.1:17722",
          startSsoLoopback: startLoopback,
          awaitSsoLoopback: awaitLoopback,
          openExternalUrl
        }),
        checkControlCenterStatus: vi.fn(async () => ({
          initialized: true,
          oidcEnabled: false,
          registrationAllowed: false,
          portalUrl: "http://127.0.0.1:17722"
        })),
        completeSsoExchange
      });

      await useHarnessStore.getState().startBrowserSsoLogin();

      expect(startLoopback).toHaveBeenCalledTimes(1);
      expect(openExternalUrl).toHaveBeenCalledTimes(1);
      const parsedAuthUrl = new URL(capturedUrl);
      expect(parsedAuthUrl.origin).toBe("http://127.0.0.1:17722");
      expect(parsedAuthUrl.pathname).toBe("/sso/authorize");
      expect(parsedAuthUrl.searchParams.get("client")).toBe("desktop");
      expect(parsedAuthUrl.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:54321/auth/callback");
      expect(parsedAuthUrl.searchParams.get("code_challenge_method")).toBe("S256");

      expect(completeSsoExchange).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "sso_" + "a".repeat(32),
          redirectUri: "http://127.0.0.1:54321/auth/callback",
          clientType: "desktop"
        })
      );
    } finally {
      useHarnessStore.setState(realActions);
    }
  });

  it("handles browser popup postMessage callback with origin/state validation and same-page /auth/callback redirect", async () => {
    const prev = useHarnessStore.getState();
    const realActions = {
      checkControlCenterStatus: prev.checkControlCenterStatus,
      completeSsoExchange: prev.completeSsoExchange
    };
    const completeSsoExchange = vi.fn(async () => {});
    let openedUrl = "";
    const mockPopup = { closed: false, close: vi.fn() } as unknown as Window;
    const openSpy = vi.spyOn(window, "open").mockImplementation((url) => {
      openedUrl = String(url ?? "");
      return mockPopup;
    });

    try {
      useHarnessStore.setState({
        authStatus: "unauthenticated",
        controlCenterUrl: "http://127.0.0.1:17721",
        controlCenterPortalUrl: "http://127.0.0.1:17722",
        platformBridge: createBrowserPlatformBridge({
          defaultControlCenterUrl: "http://127.0.0.1:17721",
          defaultControlCenterPortalUrl: "http://127.0.0.1:17722",
          requireControlCenterAuth: true
        }),
        checkControlCenterStatus: vi.fn(async () => ({
          initialized: true,
          oidcEnabled: false,
          registrationAllowed: false,
          portalUrl: "http://127.0.0.1:17722"
        })),
        completeSsoExchange
      });

      await useHarnessStore.getState().startBrowserSsoLogin();
      const state = new URL(openedUrl).searchParams.get("state")!;
      expect(useHarnessStore.getState().ssoFlowState).toBe("waiting_browser");

      // 1. 非同源消息必须被忽略
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://evil.example.com",
          data: { type: "th-sso-callback", code: "sso_bad", state }
        })
      );
      expect(completeSsoExchange).not.toHaveBeenCalled();

      // 2. 错误 state 必须被忽略
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          data: { type: "th-sso-callback", code: "sso_wrong_state", state: "wrong-state" }
        })
      );
      expect(completeSsoExchange).not.toHaveBeenCalled();

      // 3. 合法同源 + state 匹配消息触发换取
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          data: { type: "th-sso-callback", code: "sso_" + "b".repeat(32), state }
        })
      );
      await waitFor(() => {
        expect(completeSsoExchange).toHaveBeenCalledWith(
          expect.objectContaining({
            code: "sso_" + "b".repeat(32),
            clientType: "web"
          })
        );
      });
    } finally {
      openSpy.mockRestore();
      useHarnessStore.setState(realActions);
    }
  });

  it("computes PKCE S256 challenge and starts browser SSO when crypto.subtle is unavailable (non-secure HTTP origin)", async () => {
    const prev = useHarnessStore.getState();
    const realActions = {
      checkControlCenterStatus: prev.checkControlCenterStatus,
      completeSsoExchange: prev.completeSsoExchange
    };
    const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    const originalCrypto = globalThis.crypto;

    // 1. 先用原生 crypto.subtle 计算基准值，验证非安全上下文降级实现与标准 SHA-256 完全一致
    const boundaryInputs = [
      "",
      "abc",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(64),
      "a".repeat(128),
      generateCodeVerifier()
    ];
    const expectedChallenges = await Promise.all(
      boundaryInputs.map((input) => computeCodeChallengeS256(input))
    );

    let openedUrl = "";
    const mockPopup = { closed: false, close: vi.fn() } as unknown as Window;
    const openSpy = vi.spyOn(window, "open").mockImplementation((url) => {
      openedUrl = String(url ?? "");
      return mockPopup;
    });

    try {
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: {
          getRandomValues: <T extends ArrayBufferView>(arr: T) => originalCrypto.getRandomValues(arr)
        }
      });

      expect(globalThis.crypto.subtle).toBeUndefined();

      // RFC 7636 Appendix B 标准测试向量 & NIST 空串/abc 向量
      await expect(
        computeCodeChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")
      ).resolves.toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
      await expect(computeCodeChallengeS256("")).resolves.toBe(
        "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU"
      );
      await expect(computeCodeChallengeS256("abc")).resolves.toBe(
        "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0"
      );

      for (let i = 0; i < boundaryInputs.length; i += 1) {
        await expect(computeCodeChallengeS256(boundaryInputs[i]!)).resolves.toBe(
          expectedChallenges[i]
        );
      }

      expect(
        resolveControlCenterPortalUrl({ controlCenterUrl: "http://127.0.0.1:17721" })
      ).toBe("http://127.0.0.1:17722");

      useHarnessStore.setState({
        authStatus: "unauthenticated",
        controlCenterUrl: "http://172.31.128.29:17721",
        controlCenterPortalUrl: "http://172.31.128.29:17722",
        platformBridge: createBrowserPlatformBridge({
          defaultControlCenterUrl: "http://172.31.128.29:17721",
          defaultControlCenterPortalUrl: "http://172.31.128.29:17722",
          requireControlCenterAuth: true
        }),
        checkControlCenterStatus: vi.fn(async () => ({
          initialized: true,
          oidcEnabled: false,
          registrationAllowed: false,
          portalUrl: "http://172.31.128.29:17722"
        })),
        completeSsoExchange: vi.fn(async () => {})
      });

      await useHarnessStore.getState().startBrowserSsoLogin();

      const state = useHarnessStore.getState();
      expect(state.ssoFlowState).toBe("waiting_browser");
      expect(state.authError).toBeNull();
      const parsed = new URL(openedUrl);
      expect(parsed.origin).toBe("http://172.31.128.29:17722");
      expect(parsed.pathname).toBe("/sso/authorize");
      expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
      expect(parsed.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    } finally {
      await useHarnessStore.getState().cancelBrowserSsoLogin();
      openSpy.mockRestore();
      if (originalCryptoDescriptor) {
        Object.defineProperty(globalThis, "crypto", originalCryptoDescriptor);
      }
      useHarnessStore.setState(realActions);
    }
  });

  it("bootstrapControlCenter clears stale session when saved controlCenterUrl differs from startup config", async () => {
    const saveAuthSession = vi.fn(async () => {});
    const loadAuthSession = vi.fn(async () => ({
      controlCenterUrl: "http://127.0.0.1:19999",
      refreshToken: "stale-refresh-token"
    }));
    const bridge = createBrowserPlatformBridge({
      defaultControlCenterUrl: "http://127.0.0.1:14455",
      requireControlCenterAuth: true,
      loadAuthSession,
      saveAuthSession
    });

    await useHarnessStore.getState().bootstrapControlCenter(bridge);

    expect(saveAuthSession).toHaveBeenCalledWith(null);
    expect(useHarnessStore.getState().controlCenterUrl).toBe("http://127.0.0.1:14455");
    expect(useHarnessStore.getState().authStatus).toBe("unauthenticated");
  });

  it("ControlCenterProvidersSection blocks custom providers in Web cloud mode and enables local direct providers on Desktop", async () => {
    const prevActions = {
      setActiveModel: useHarnessStore.getState().setActiveModel,
      upsertProvider: useHarnessStore.getState().upsertProvider,
      fetchProviderModels: useHarnessStore.getState().fetchProviderModels,
      addCustomModel: useHarnessStore.getState().addCustomModel
    };
    const setActiveModel = vi.fn(async () => {});
    const upsertProvider = vi.fn(async (provider: ProviderConfig) => {
      const current = useHarnessStore.getState().settings;
      if (!current) return;
      const nextProviders = [
        ...current.providers.filter((item) => item.id !== provider.id),
        provider
      ];
      useHarnessStore.setState({
        settings: { ...current, providers: nextProviders }
      });
    });
    const fetchProviderModels = vi.fn(async () => [
      { model: "deepseek-chat", label: "DeepSeek Chat" },
      { model: "deepseek-reasoner", label: "DeepSeek R1" }
    ]);
    const addCustomModel = vi.fn(async () => {});

    const baseState = {
      settings: {
        activeModelId: "org-m-1",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto" as const,
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "gw-1",
        gateways: []
      },
      effectiveCatalog: {
        models: [
          {
            id: "org-m-1",
            providerId: "prov-org-1",
            providerName: "Corp OpenAI",
            providerType: "openai" as const,
            scope: "org" as const,
            modelKey: "gpt-4o",
            label: "GPT-4o Corp",
            enabled: true,
            reasoningEffort: "high" as const,
            contextWindowTokens: 128000,
            maxOutputTokens: 16384,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        policy: {
          defaultPermissionMode: "auto" as const,
          allowedPermissionModes: ["accept_edits", "manual", "plan", "auto"] as ("accept_edits" | "manual" | "plan" | "auto")[],
          systemInstructionsPrefix: ""
        },
        defaultModelId: "org-m-1"
      },
      myUsageDashboard: {
        range: "30d" as const,
        from: new Date(Date.now() - 30 * 86400_000).toISOString(),
        to: new Date().toISOString(),
        totals: {
          requests: 3,
          inputTokens: 1500,
          outputTokens: 500,
          totalTokens: 2000,
          costUsd: 0.02,
          orgCostUsd: 0.02,
          personalByokCostUsd: 0,
          orgTokens: 2000,
          personalByokTokens: 0
        },
        byUser: [],
        byModel: [],
        byWorkspace: [],
        byDay: []
      },
      setActiveModel,
      upsertProvider,
      fetchProviderModels,
      addCustomModel
    };

    try {
      // 1. Web Cloud Sandbox 模式：仅展示只读组织模型，严禁出现任何添加自定义供应商入口
      useHarnessStore.setState({
        ...baseState,
        executionMode: "cloud"
      });
      render(<ControlCenterProvidersSection />);
      const webSection = screen.getByTestId("control-center-providers-section");
      expect(within(webSection).getByTestId("org-model-item-org-m-1")).toBeTruthy();
      expect(within(webSection).getByText("GPT-4o Corp")).toBeTruthy();
      // 组织托管模型在设置页仅做只读展示，不提供「使用」切换按钮或「使用中」徽章
      expect(within(webSection).queryByRole("button", { name: "使用" })).toBeNull();
      expect(within(webSection).queryByText("使用中")).toBeNull();
      expect(within(webSection).queryByTestId("local-custom-providers-section")).toBeNull();
      expect(within(webSection).queryByRole("button", { name: /Add Custom Provider/i })).toBeNull();

      cleanup();

      // 2. Desktop Local Daemon 模式：保留组织模型（走中控网关）并支持本地直连自定义供应商
      useHarnessStore.setState({
        ...baseState,
        executionMode: "local-daemon"
      });
      render(<ControlCenterProvidersSection />);
      const desktopSection = screen.getByTestId("control-center-providers-section");
      expect(within(desktopSection).getByTestId("org-model-item-org-m-1")).toBeTruthy();
      expect(within(desktopSection).getByTestId("local-custom-providers-section")).toBeTruthy();

      fireEvent.click(within(desktopSection).getByRole("button", { name: "添加自定义供应商" }));
      selectCustomSelectOption(within(desktopSection).getByLabelText("自定义供应商协议类型"), "deepseek");
      fireEvent.change(within(desktopSection).getByLabelText("自定义供应商名称"), {
        target: { value: "My Local DeepSeek" }
      });
      fireEvent.change(within(desktopSection).getByLabelText("自定义供应商 Base URL"), {
        target: { value: "http://127.0.0.1:11434/v1" }
      });
      fireEvent.change(within(desktopSection).getByLabelText("自定义供应商 API Key"), {
        target: { value: "sk-local-key-7890" }
      });
      fireEvent.click(within(desktopSection).getByRole("button", { name: "保存并获取模型" }));

      await waitFor(() => {
        expect(upsertProvider).toHaveBeenCalledWith(
          expect.objectContaining({
            name: "My Local DeepSeek",
            type: "deepseek",
            baseUrl: "http://127.0.0.1:11434/v1",
            apiKey: "sk-local-key-7890",
            enabled: true,
            scope: "local",
            managed: false
          })
        );
        expect(fetchProviderModels).toHaveBeenCalledTimes(1);
      });
      const chatChip = await within(desktopSection).findByTestId(
        /discovered-model-chip-.*-deepseek-chat$/
      );
      fireEvent.click(chatChip);
      await waitFor(() => {
        expect(addCustomModel).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ model: "deepseek-chat", enabled: true })
        );
      });
    } finally {
      useHarnessStore.setState(prevActions);
    }
  });

  it("LeftSidebar hides workspaces and local daemon switcher in Web cloud mode and hides cloud workspaces on Desktop", async () => {
    const logoutFromControlCenter = vi.fn(async () => {});
    const now = new Date().toISOString();

    const commonUser = {
      id: "u-1",
      email: "dev@company.com",
      displayName: "Dev User",
      platformRole: "user" as const,
      status: "active" as const,
      createdAt: now
    };
    const commonOrg = {
      id: "org-1",
      name: "Engineering",
      slug: "engineering",
      status: "active" as const,
      defaultPermissionMode: "auto" as const,
      allowedPermissionModes: ["manual", "auto"] as ("manual" | "auto")[],
      maxSandboxes: 10,
      maxRunningSandboxes: 5,
      maxRunningSessionSpaces: 5,
      maxRetainedSessionSpaces: 10,
      sessionSpaceRetentionDays: 30,
      sandboxImage: "tracking-harness-sandbox:latest",
      systemInstructionsPrefix: "",
      createdAt: now,
      updatedAt: now
    };

    // 1. Web Cloud Sandbox 模式：不渲染工作区列表、不渲染新建工作区输入框、不渲染本地切换
    useHarnessStore.setState({
      leftSidebarOpen: true,
      platformBridge: createBrowserPlatformBridge({
        runtimeMode: "cloud",
        defaultControlCenterUrl: "http://127.0.0.1:17721",
        requireControlCenterAuth: true
      }),
      currentUser: commonUser,
      activeOrg: commonOrg,
      workspaces: [],
      activeWorkspaceId: null,
      executionMode: "cloud",
      sessions: [],
      sessionGroups: [],
      logoutFromControlCenter
    });

    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );
    const webTrigger = screen.getByRole("button", { name: /Dev User/ });
    expect(within(webTrigger).queryByTestId("sidebar-environment-label")).toBeNull();
    fireEvent.click(webTrigger);

    expect(screen.getByText("dev@company.com · Engineering")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "本地守护进程" })).toBeNull();
    expect(screen.queryByPlaceholderText("新工作区名称...")).toBeNull();
    expect(screen.queryByTestId("desktop-cloud-workspace-bar")).toBeNull();

    cleanup();

    // 2. Desktop Local Daemon 模式：无 Workspaces，无 Cloud Sandbox 模式切换器，且精简底栏副标题与本地运行时栏
    useHarnessStore.setState({
      leftSidebarOpen: true,
      platformBridge: createBrowserPlatformBridge({
        isDesktop: true,
        runtimeMode: "local-daemon",
        defaultControlCenterUrl: "http://127.0.0.1:17721",
        localDaemonUrl: "http://127.0.0.1:14310",
        requireControlCenterAuth: true
      }),
      currentUser: commonUser,
      activeOrg: commonOrg,
      workspaces: [],
      activeWorkspaceId: null,
      executionMode: "local-daemon",
      sessions: [],
      sessionGroups: [],
      logoutFromControlCenter
    });

    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );
    const desktopTrigger = screen.getByRole("button", { name: /Dev User/ });
    expect(within(desktopTrigger).getByTestId("sidebar-account-name").textContent).toBe("Dev User");
    expect(within(desktopTrigger).queryByTestId("sidebar-environment-label")).toBeNull();
    fireEvent.click(desktopTrigger);

    expect(screen.queryByText("Workspaces")).toBeNull();
    expect(screen.queryByTestId("sidebar-desktop-cloud-workspaces")).toBeNull();
    expect(screen.queryByRole("button", { name: "云端沙箱" })).toBeNull();
    expect(screen.queryByText("本地运行时")).toBeNull();
    expect(screen.queryByText("http://127.0.0.1:14310")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /账号与用量/ }));
    cleanup();
    const openPortalSpy = vi.fn(async () => {});
    useHarnessStore.setState({ openControlCenterPortal: openPortalSpy });
    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: /Dev User/ }));
    fireEvent.click(screen.getByRole("button", { name: /账号与用量/ }));
    expect(openPortalSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Dev User/ }));
    fireEvent.click(screen.getByRole("button", { name: /退出登录/ }));
    expect(logoutFromControlCenter).toHaveBeenCalledTimes(1);
  });

  it("useHarnessStore skips Control Center token refresh for local direct models and refreshes expiring org models", async () => {
    const syncSpy = vi.fn(async () => {});
    useHarnessStore.setState({
      executionMode: "local-daemon",
      authStatus: "authenticated",
      managedTokenExpiresAt: new Date(Date.now() + 10_000).toISOString(),
      activeSessionId: "sess-1",
      sessions: [
        {
          id: "sess-1",
          title: "Test",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/tmp",
          modelId: "local-m-1",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      settings: {
        activeModelId: "local-m-1",
        providers: [
          {
            id: "prov-org",
            name: "Org",
            type: "openai",
            enabled: true,
            scope: "org",
            managed: true
          },
          {
            id: "prov-local",
            name: "Local",
            type: "openai",
            baseUrl: "http://127.0.0.1:11434/v1",
            apiKey: "sk-local",
            enabled: true,
            scope: "local",
            managed: false
          }
        ],
        models: [
          {
            id: "org-m-1",
            providerId: "prov-org",
            provider: "openai",
            model: "gpt-4o",
            label: "Org GPT-4o",
            enabled: true,
            reasoningEffort: "high",
            contextWindowTokens: 128000,
            maxOutputTokens: 16384,
            temperature: 0.2,
            fallbackModels: [],
            scope: "org",
            managed: true
          },
          {
            id: "local-m-1",
            providerId: "prov-local",
            provider: "openai",
            model: "llama3.3",
            label: "Local Llama",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 64000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: [],
            scope: "local",
            managed: false
          }
        ],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      },
      syncLocalDaemonRuntimeContext: syncSpy
    });

    // 1. 当前模型为本地自定义直连模型 -> 不触发中控续期
    await useHarnessStore.getState().ensureFreshLocalDaemonRuntimeContextIfNeeded();
    expect(syncSpy).not.toHaveBeenCalled();

    // 2. 切换为即将过期的组织模型 -> 自动触发中控续期
    await useHarnessStore.getState().ensureFreshLocalDaemonRuntimeContextIfNeeded("org-m-1");
    expect(syncSpy).toHaveBeenCalledTimes(1);
    useHarnessStore.setState({
      syncLocalDaemonRuntimeContext: REAL_SYNC_LOCAL_DAEMON_RUNTIME_CONTEXT
    });
  });

  it("syncLocalDaemonRuntimeContext does not advance managedTokenExpiresAt when daemon POST fails and deduplicates concurrent sync calls", async () => {
    const prevBridge = useHarnessStore.getState().platformBridge;
    const prevCc = useHarnessStore.getState().controlCenterClient;
    const prevFetch = globalThis.fetch;

    const staleExpiry = new Date(Date.now() - 60_000).toISOString();
    const freshExpiry = new Date(Date.now() + 900_000).toISOString();
    let runtimeCtxCalls = 0;
    let daemonShouldSucceed = false;

    const fakeCc = {
      getAccessToken: () => "cc-access-token",
      getRefreshToken: () => "cc-refresh-token",
      tryRefresh: vi.fn(async () => true),
      getRuntimeContext: vi.fn(async () => {
        runtimeCtxCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        return {
          managed: true,
          allowLocalCustomProviders: true,
          llmGatewayBaseUrl: "http://cc.local:17721/llm",
          llmToken: `llm-tok-${runtimeCtxCalls}`,
          tokenExpiresAt: freshExpiry,
          models: []
        };
      })
    };

    const fetchMock = vi.fn(async () => {
      return new Response(JSON.stringify({ ok: daemonShouldSucceed }), {
        status: daemonShouldSucceed ? 200 : 503
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    try {
      useHarnessStore.setState({
        executionMode: "local-daemon",
        authStatus: "authenticated",
        managedTokenExpiresAt: staleExpiry,
        platformBridge: {
          ...prevBridge,
          localDaemonUrl: "http://127.0.0.1:14310"
        } as typeof prevBridge,
        controlCenterClient: fakeCc as unknown as typeof prevCc,
        syncLocalDaemonRuntimeContext: REAL_SYNC_LOCAL_DAEMON_RUNTIME_CONTEXT
      });

      // 1. 守护进程返回 503 时不得推进 managedTokenExpiresAt，确保后续周期继续重试
      await useHarnessStore.getState().syncLocalDaemonRuntimeContext();
      expect(useHarnessStore.getState().managedTokenExpiresAt).toBe(staleExpiry);
      expect(runtimeCtxCalls).toBe(1);

      // 2. 并发触发多次 syncLocalDaemonRuntimeContext 时单飞去重，成功后更新过期时间
      daemonShouldSucceed = true;
      await Promise.all([
        useHarnessStore.getState().syncLocalDaemonRuntimeContext(),
        useHarnessStore.getState().syncLocalDaemonRuntimeContext()
      ]);
      expect(runtimeCtxCalls).toBe(2);
      expect(useHarnessStore.getState().managedTokenExpiresAt).toBe(freshExpiry);
    } finally {
      globalThis.fetch = prevFetch;
      useHarnessStore.setState({
        platformBridge: prevBridge,
        controlCenterClient: prevCc,
        syncLocalDaemonRuntimeContext: REAL_SYNC_LOCAL_DAEMON_RUNTIME_CONTEXT
      });
    }
  });
});

describe("packages/ui RightInspector Environment presets (#70)", () => {
  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      presets: [],
      activePresetId: null,
      environment: null,
      settings: null,
      sessions: [],
      activeSessionId: null
    });
  });

  it("supports naming, saving, listing, applying, deleting, and error feedback for Environment presets (#70)", async () => {
    let serverPresets: EnvironmentPreset[] = [];
    let currentRoot = "/repo/alpha";
    let failNextMount = false;
    let serverSettings: HarnessSettings = {
      activeModelId: "",
      providers: [],
      models: [],
      systemInstructions: "",
      permissionMode: "auto",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [
        {
          id: "context7",
          name: "Context7",
          description: "Docs lookup",
          transport: "stdio",
          command: "npx",
          args: [],
          enabled: true,
          toolCount: 0
        },
        {
          id: "github",
          name: "GitHub",
          description: "Issues & PRs",
          transport: "stdio",
          command: "npx",
          args: [],
          enabled: false,
          toolCount: 0
        }
      ],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };
    const baseSession: SessionSummary = {
      id: "sess-preset-1",
      title: "Preset Session",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: currentRoot,
      lastSeq: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    let currentSession: SessionSummary = { ...baseSession };

    const makeFakeClient = () => ({
      call: vi.fn(async (method: string, params?: unknown) => {
        if (method === "session.list") return [currentSession];
        if (method === "sessionGroup.list") return [];
        if (method === "settings.get") return serverSettings;
        if (method === "skills.list") return [];
        if (method === "memories.list") return [];
        if (method === "preset.list") return serverPresets;
        if (method === "routine.list") return [];
        if (method === "workspace.tree") return [];
        if (method === "workspace.env") {
          return {
            hostLabel: "本机",
            mode: "local",
            platform: "win32",
            workspaceRoots: [currentRoot],
            activeRoot: currentRoot,
            gitBranch: "main",
            gitDirtyCount: 0,
            vncAvailable: false
          };
        }
        if (method === "session.get") {
          return {
            session: currentSession,
            events: [],
            todos: [],
            diffs: [],
            artifacts: [],
            environment: {
              hostLabel: "本机",
              mode: "local",
              platform: "win32",
              workspaceRoots: [currentRoot],
              activeRoot: currentRoot,
              gitBranch: "main",
              gitDirtyCount: 0,
              vncAvailable: false
            },
            context: { usedTokens: 0, totalTokens: 1_000_000, usedPercent: 0, categories: [] }
          };
        }
        if (method === "preset.save") {
          const p = params as EnvironmentPreset;
          serverPresets = [p, ...serverPresets.filter((item) => item.id !== p.id)];
          return p;
        }
        if (method === "preset.delete") {
          const { id } = params as { id: string };
          serverPresets = serverPresets.filter((item) => item.id !== id);
          return { deleted: true };
        }
        if (method === "workspace.mount") {
          const { rootPath } = params as { sessionId: string; rootPath: string };
          if (failNextMount) {
            failNextMount = false;
            throw new Error(`Directory not found: ${rootPath}`);
          }
          currentRoot = rootPath;
          currentSession = { ...currentSession, workspaceRoot: rootPath };
          return {
            hostLabel: "本机",
            mode: "local",
            platform: "win32",
            workspaceRoots: [currentRoot],
            activeRoot: currentRoot,
            gitBranch: "main",
            gitDirtyCount: 0,
            vncAvailable: false
          };
        }
        if (method === "session.updateMode") {
          const { permissionMode } = params as { sessionId: string; permissionMode?: PermissionMode };
          if (permissionMode) {
            currentSession = { ...currentSession, permissionMode };
          }
          return currentSession;
        }
        if (method === "mcp.toggle") {
          const { id, enabled } = params as { id: string; enabled: boolean };
          serverSettings = {
            ...serverSettings,
            mcpServers: serverSettings.mcpServers.map((s) => (s.id === id ? { ...s, enabled } : s))
          };
          return serverSettings.mcpServers.find((s) => s.id === id);
        }
        return {};
      }),
      subscribe: vi.fn(() => () => {}),
      uploadFile: vi.fn(),
      setBaseUrl: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310",
      getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s1"
    });

    const fakeClient = makeFakeClient();
    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [currentSession],
      activeSessionId: currentSession.id,
      settings: serverSettings,
      presets: [],
      activePresetId: null,
      rightInspectorOpen: true,
      sideChatOpen: false,
      environment: {
        hostLabel: "本机",
        mode: "local",
        platform: "win32",
        workspaceRoots: [currentRoot],
        activeRoot: currentRoot,
        gitBranch: "main",
        gitDirtyCount: 0,
        vncAvailable: false
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);
    const rightInspector = screen.getByLabelText("右侧检查器");

    // 1. 点击 Save 弹出可编辑名称输入框并默认回填目录名，Esc 取消不保存
    fireEvent.click(within(rightInspector).getByRole("button", { name: "保存" }));
    const nameInput = within(rightInspector).getByLabelText("预设名称") as HTMLInputElement;
    expect(nameInput.value).toBe("repo · alpha");
    fireEvent.keyDown(nameInput, { key: "Escape" });
    expect(within(rightInspector).queryByLabelText("预设名称")).toBeNull();
    expect(within(rightInspector).queryByTestId("environment-presets-list")).toBeNull();

    // 2. 再次点击 Save 并输入自定义名称，Enter 确认保存后立即展示在预设列表
    fireEvent.click(within(rightInspector).getByRole("button", { name: "保存" }));
    const nameInput2 = within(rightInspector).getByLabelText("预设名称") as HTMLInputElement;
    fireEvent.change(nameInput2, { target: { value: "Alpha Review" } });
    fireEvent.submit(within(rightInspector).getByTestId("env-preset-save-form"));

    await waitFor(() => {
      expect(within(rightInspector).getByTestId("environment-presets-list")).toBeTruthy();
    });
    expect(within(rightInspector).getByRole("button", { name: "应用预设 Alpha Review" })).toBeTruthy();
    const firstPresetId = useHarnessStore.getState().presets[0]!.id;
    expect(within(rightInspector).getByTestId(`env-preset-item-${firstPresetId}`).getAttribute("data-preset-active")).toBe("true");

    // 3. 切换目录、权限模式与 MCP 连接器后保存第二个预设
    await act(async () => {
      await useHarnessStore.getState().mountFolder("/repo/beta");
      await useHarnessStore.getState().setPermissionMode("plan");
      await useHarnessStore.getState().toggleMcpServer("context7", false);
      await useHarnessStore.getState().toggleMcpServer("github", true);
    });
    fireEvent.click(within(rightInspector).getByRole("button", { name: "保存" }));
    fireEvent.change(within(rightInspector).getByLabelText("预设名称"), { target: { value: "Beta Audit" } });
    fireEvent.click(within(rightInspector).getByRole("button", { name: "确认保存预设" }));

    await waitFor(() => {
      expect(within(rightInspector).getByRole("button", { name: "应用预设 Beta Audit" })).toBeTruthy();
    });

    // 4. 模拟页面刷新：重新加载 preset.list 仍可持久化回显
    useHarnessStore.setState({ presets: [], activePresetId: null });
    await act(async () => {
      const loadedPresets = await fakeClient.call("preset.list");
      useHarnessStore.setState({ presets: loadedPresets as EnvironmentPreset[] });
    });
    expect(within(rightInspector).getByRole("button", { name: "应用预设 Alpha Review" })).toBeTruthy();
    expect(within(rightInspector).getByRole("button", { name: "应用预设 Beta Audit" })).toBeTruthy();

    // 5. 一键应用 Alpha Review 应恢复工作区目录、权限模式与连接器开关并高亮激活态
    fireEvent.click(within(rightInspector).getByRole("button", { name: "应用预设 Alpha Review" }));
    await waitFor(() => {
      expect(useHarnessStore.getState().activePresetId).toBe(firstPresetId);
      expect(
        (within(rightInspector).getByRole("button", { name: "应用预设 Beta Audit" }) as HTMLButtonElement)
          .disabled
      ).toBe(false);
    });
    expect(useHarnessStore.getState().environment?.activeRoot).toBe("/repo/alpha");
    expect(useHarnessStore.getState().sessions[0]?.permissionMode).toBe("auto");
    expect(useHarnessStore.getState().settings?.mcpServers.find((s) => s.id === "context7")?.enabled).toBe(true);
    expect(useHarnessStore.getState().settings?.mcpServers.find((s) => s.id === "github")?.enabled).toBe(false);
    expect(within(rightInspector).getByTestId(`env-preset-item-${firstPresetId}`).getAttribute("data-preset-active")).toBe("true");

    // 6. 应用失败（例如目录失效）时应在面板展示明确错误而非静默吞没
    failNextMount = true;
    fireEvent.click(within(rightInspector).getByRole("button", { name: "应用预设 Beta Audit" }));
    await waitFor(() => {
      expect(within(rightInspector).getByTestId("env-preset-error").textContent).toContain("Directory not found");
    });

    // 7. 删除两个预设（带行内二次确认 #634）并验证关闭列表
    fireEvent.click(within(rightInspector).getByRole("button", { name: "删除预设 Beta Audit" }));
    fireEvent.click(within(rightInspector).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(within(rightInspector).queryByRole("button", { name: "应用预设 Beta Audit" })).toBeNull();
    });
    fireEvent.click(within(rightInspector).getByRole("button", { name: "删除预设 Alpha Review" }));
    fireEvent.click(within(rightInspector).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(within(rightInspector).queryByTestId("environment-presets-list")).toBeNull();
    });
  });
});

describe("Issue #104: Desktop apiKeyEnv 表单、环境预设补强与 Artifact 语言导出/保存", () => {
  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      settings: null,
      presets: [],
      activePresetId: null,
      environment: null,
      sessions: [],
      activeSessionId: null,
      artifacts: [],
      activeArtifactId: null,
      settingsModalOpen: false,
      rightInspectorOpen: false,
      executionMode: "cloud",
      authStatus: "unauthenticated",
      currentUser: null
    });
  });

  it("ControlCenterProvidersSection 与通用本地供应商表单支持 apiKeyEnv 切换且不落盘明文密钥", async () => {
    const upsertProvider = vi.fn(async () => {});
    const fetchProviderModels = vi.fn(async () => [{ model: "gpt-4o", label: "GPT-4o" }]);
    const baseSettings: HarnessSettings = {
      activeModelId: "",
      providers: [
        {
          id: "local_prov_existing",
          name: "Legacy Direct OpenAI",
          type: "openai",
          baseUrl: "https://relay.example.com/v1",
          apiKey: "sk-legacy-plaintext",
          enabled: true,
          scope: "local",
          managed: false
        }
      ],
      models: [],
      systemInstructions: "",
      permissionMode: "auto",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    const prevActions2 = {
      upsertProvider: useHarnessStore.getState().upsertProvider,
      fetchProviderModels: useHarnessStore.getState().fetchProviderModels
    };
    useHarnessStore.setState({
      executionMode: "local-daemon",
      settings: baseSettings,
      effectiveCatalog: {
        models: [],
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"],
          systemInstructionsPrefix: ""
        },
        defaultModelId: ""
      },
      upsertProvider,
      fetchProviderModels
    });

    try {
      render(<ControlCenterProvidersSection />);
      const section = screen.getByTestId("control-center-providers-section");

      // 1. 新增时切换到 Env Var (apiKeyEnv)，非法变量名应提示错误并拦截保存
      fireEvent.click(within(section).getByRole("button", { name: "添加自定义供应商" }));
      fireEvent.click(within(section).getByRole("radio", { name: /环境变量（apiKeyEnv）/ }));
      fireEvent.change(within(section).getByLabelText("自定义供应商环境变量名"), {
        target: { value: "123-INVALID" }
      });
      fireEvent.click(within(section).getByRole("button", { name: "保存供应商" }));
      expect(within(section).getByText(/不能以数字开头/)).toBeTruthy();
      expect(upsertProvider).not.toHaveBeenCalled();

      // 2. 填写合法环境变量名后保存，提交 apiKey: undefined 与 apiKeyEnv
      fireEvent.change(within(section).getByLabelText("自定义供应商名称"), {
        target: { value: "Env OpenAI" }
      });
      fireEvent.change(within(section).getByLabelText("自定义供应商环境变量名"), {
        target: { value: "OPENAI_LOCAL_KEY" }
      });
      fireEvent.click(within(section).getByRole("button", { name: "保存并获取模型" }));

      await waitFor(() => {
        expect(upsertProvider).toHaveBeenCalledWith(
          expect.objectContaining({
            name: "Env OpenAI",
            type: "openai",
            apiKey: undefined,
            apiKeyEnv: "OPENAI_LOCAL_KEY",
            scope: "local",
            managed: false
          })
        );
        expect(fetchProviderModels).toHaveBeenCalledTimes(1);
      });
      expect(section.textContent).not.toContain("sk-legacy-plaintext");

      // 3. 将已有明文 key 供应商切换为 apiKeyEnv 时，必须显式清零旧明文 apiKey
      fireEvent.click(within(section).getByRole("button", { name: "编辑自定义供应商 Legacy Direct OpenAI" }));
      fireEvent.click(within(section).getByRole("radio", { name: /环境变量（apiKeyEnv）/ }));
      fireEvent.change(within(section).getByLabelText("自定义供应商环境变量名"), {
        target: { value: "MIGRATED_ENV_KEY" }
      });
      fireEvent.click(within(section).getByRole("button", { name: "保存供应商" }));

      await waitFor(() => {
        expect(upsertProvider).toHaveBeenLastCalledWith(
          expect.objectContaining({
            id: "local_prov_existing",
            apiKey: undefined,
            apiKeyEnv: "MIGRATED_ENV_KEY"
          })
        );
      });
    } finally {
      useHarnessStore.setState(prevActions2);
    }

    cleanup();

    // 3.5 Desktop 自定义供应商编辑表单原地展开在目标卡片内，Esc 仅取消编辑不关闭 SettingsModal，
    //     且修改名称/协议类型会同步更新下属本地模型的 providerName 与 provider
    let storeEditSettings: HarnessSettings = {
      ...baseSettings,
      providers: [
        {
          id: "local_prov_alpha",
          name: "Alpha Proxy",
          type: "openai",
          baseUrl: "https://alpha.example.com/v1",
          apiKey: "sk-alpha-1234",
          enabled: true,
          scope: "local",
          managed: false
        }
      ],
      models: [
        {
          id: "local_prov_alpha::gpt-4o",
          providerId: "local_prov_alpha",
          providerName: "Alpha Proxy",
          provider: "openai",
          model: "gpt-4o",
          label: "GPT-4o",
          enabled: true,
          supportsVision: true,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "high",
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          temperature: 0.2,
          fallbackModels: [],
          scope: "local",
          managed: false
        }
      ]
    };
    const editClientMock = {
      call: vi.fn(async (method: string, params?: unknown) => {
        if (method === "settings.update") {
          const patch = params as Partial<HarnessSettings>;
          storeEditSettings = { ...storeEditSettings, ...patch };
          return storeEditSettings;
        }
        if (method === "modelCatalog.list") return { items: [], vendors: [], syncStatus: null };
        return {};
      }),
      subscribe: vi.fn(() => () => {}),
      uploadFile: vi.fn(),
      setBaseUrl: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310",
      getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s1"
    };

    useHarnessStore.setState({
      client: editClientMock as never,
      platformBridge: createBrowserPlatformBridge({ isDesktop: true, platform: "windows" }),
      authStatus: "authenticated",
      currentUser: {
        id: "u-edit-1",
        email: "dev@edit.test",
        displayName: "Dev",
        platformRole: "user",
        status: "active",
        createdAt: new Date().toISOString()
      },
      executionMode: "local-daemon",
      settingsModalOpen: true,
      settingsFocusSection: "providers",
      settings: storeEditSettings,
      effectiveCatalog: {
        models: [],
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"],
          systemInstructionsPrefix: ""
        },
        defaultModelId: ""
      }
    });

    render(<SettingsModal />);
    const settingsDialog = screen.getByRole("dialog", { name: "设置" });
    const alphaCard = await within(settingsDialog).findByTestId("local-provider-local_prov_alpha");
    const editBtn = within(alphaCard).getByRole("button", { name: "编辑自定义供应商 Alpha Proxy" });
    expect(editBtn.textContent).toContain("编辑");
    fireEvent.click(editBtn);

    // 编辑表单原地出现在该供应商卡片内；按 Esc 仅收起编辑表单，不关闭整个设置弹窗
    const inlineForm = within(alphaCard).getByTestId("provider-form-local_prov_alpha");
    expect(within(inlineForm).getByText("编辑本地自定义供应商")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(within(alphaCard).queryByTestId("provider-form-local_prov_alpha")).toBeNull();
    });
    expect(useHarnessStore.getState().settingsModalOpen).toBe(true);

    // 再次点击编辑，修改名称、协议类型与 Base URL 并保存，同步更新模型 providerName/provider
    fireEvent.click(within(alphaCard).getByRole("button", { name: "编辑自定义供应商 Alpha Proxy" }));
    const activeForm = within(alphaCard).getByTestId("provider-form-local_prov_alpha");
    selectCustomSelectOption(within(activeForm).getByLabelText("自定义供应商协议类型"), "anthropic");
    fireEvent.change(within(activeForm).getByLabelText("自定义供应商名称"), {
      target: { value: "Alpha Claude Relay" }
    });
    fireEvent.change(within(activeForm).getByLabelText("自定义供应商 Base URL"), {
      target: { value: "https://claude-relay.example.com" }
    });
    fireEvent.click(within(activeForm).getByRole("button", { name: "保存供应商" }));

    await waitFor(() => {
      expect(within(alphaCard).queryByTestId("provider-form-local_prov_alpha")).toBeNull();
      expect(within(settingsDialog).getByText("Alpha Claude Relay")).toBeTruthy();
    });
    const updatedStoreSettings = useHarnessStore.getState().settings!;
    expect(updatedStoreSettings.providers[0]).toMatchObject({
      id: "local_prov_alpha",
      name: "Alpha Claude Relay",
      type: "anthropic",
      baseUrl: "https://claude-relay.example.com",
      apiKey: "sk-alpha-1234"
    });
    expect(updatedStoreSettings.models[0]).toMatchObject({
      providerId: "local_prov_alpha",
      providerName: "Alpha Claude Relay",
      provider: "anthropic"
    });

    cleanup();

    // 4. 通用本地供应商表单（非中控认证模式）同样支持 apiKeyEnv 切换与 env 徽章展示
    let savedSettings: HarnessSettings = { ...baseSettings, providers: [] };
    const fakeClient = {
      call: vi.fn(async (method: string, params?: unknown) => {
        if (method === "settings.update") {
          const patch = params as Partial<HarnessSettings>;
          savedSettings = { ...savedSettings, ...patch };
          return savedSettings;
        }
        if (method === "modelCatalog.list") return { items: [], vendors: [], syncStatus: null };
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
      authStatus: "unauthenticated",
      currentUser: null,
      settingsModalOpen: true,
      settings: savedSettings,
      upsertProvider: async (prov) => {
        savedSettings = {
          ...savedSettings,
          providers: [prov]
        };
        useHarnessStore.setState({ settings: savedSettings });
      }
    });

    render(<SettingsModal />);
    const dialog = screen.getByRole("dialog", { name: "设置" });
    fireEvent.click(within(dialog).getByTestId("settings-nav-providers"));
    fireEvent.change(within(dialog).getByLabelText("供应商协议类型"), {
      target: { value: "deepseek" }
    });
    fireEvent.change(within(dialog).getByLabelText("供应商名称"), {
      target: { value: "Local DeepSeek Env" }
    });
    fireEvent.click(within(dialog).getByRole("radio", { name: /环境变量（apiKeyEnv）/ }));
    fireEvent.change(within(dialog).getByLabelText("供应商环境变量名"), {
      target: { value: "DEEPSEEK_API_KEY" }
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存供应商" }));

    await waitFor(() => {
      expect(within(dialog).getByText("env:DEEPSEEK_API_KEY")).toBeTruthy();
    });
    expect(savedSettings.providers[0]?.apiKey).toBeUndefined();
    expect(savedSettings.providers[0]?.apiKeyEnv).toBe("DEEPSEEK_API_KEY");
  });

  it("supports renaming/overwriting presets and selecting presets when creating a new session", async () => {
    let currentRoot = "/repo/alpha";
    let serverPresets: EnvironmentPreset[] = [];
    let serverSettings: HarnessSettings = {
      activeModelId: "",
      providers: [],
      models: [],
      systemInstructions: "",
      permissionMode: "auto",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [
        {
          id: "context7",
          name: "Context7",
          transport: "stdio",
          command: "npx",
          args: [],
          enabled: true,
          toolCount: 0
        },
        {
          id: "github",
          name: "GitHub",
          transport: "stdio",
          command: "npx",
          args: [],
          enabled: false,
          toolCount: 0
        }
      ],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };
    const sessionsMap = new Map<string, SessionSummary>();
    const initialSession: SessionSummary = {
      id: "sess-p-1",
      title: "Initial Session",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: currentRoot,
      lastSeq: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    sessionsMap.set(initialSession.id, initialSession);
    let sessionSeq = 2;

    const fakeClient = {
      call: vi.fn(async (method: string, params?: unknown) => {
        if (method === "preset.list") return serverPresets;
        if (method === "preset.save") {
          const p = params as EnvironmentPreset;
          const idx = serverPresets.findIndex((item) => item.id === p.id);
          if (idx >= 0) {
            serverPresets = serverPresets.map((item) => (item.id === p.id ? p : item));
          } else {
            serverPresets = [p, ...serverPresets];
          }
          return p;
        }
        if (method === "session.create") {
          const p = (params ?? {}) as {
            title?: string;
            workspaceRoot?: string;
            permissionMode?: PermissionMode;
          };
          if (p.workspaceRoot) currentRoot = p.workspaceRoot;
          const created: SessionSummary = {
            id: `sess-p-${sessionSeq++}`,
            title: p.title?.trim() || "New conversation",
            status: "idle",
            permissionMode: p.permissionMode ?? "auto",
            workspaceRoot: currentRoot,
            lastSeq: 0,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          };
          sessionsMap.set(created.id, created);
          return created;
        }
        if (method === "session.list") {
          return Array.from(sessionsMap.values()).reverse();
        }
        if (method === "session.send") {
          return { runId: "run-preset-1", accepted: true };
        }
        if (method === "session.get") {
          const { sessionId } = params as { sessionId: string };
          const sess = sessionsMap.get(sessionId)!;
          return {
            session: sess,
            events: [],
            todos: [],
            diffs: [],
            artifacts: [],
            environment: {
              hostLabel: "本机",
              mode: "local",
              platform: "win32",
              workspaceRoots: [sess.workspaceRoot],
              activeRoot: sess.workspaceRoot,
              gitBranch: "main",
              gitDirtyCount: 0,
              vncAvailable: false
            },
            context: { usedTokens: 0, totalTokens: 1_000_000, usedPercent: 0, categories: [] }
          };
        }
        if (method === "workspace.mount") {
          const { sessionId, rootPath } = params as { sessionId: string; rootPath: string };
          currentRoot = rootPath;
          const cur = sessionsMap.get(sessionId);
          if (cur) sessionsMap.set(sessionId, { ...cur, workspaceRoot: rootPath });
          return {
            hostLabel: "本机",
            mode: "local",
            platform: "win32",
            workspaceRoots: [currentRoot],
            activeRoot: currentRoot,
            gitBranch: "main",
            gitDirtyCount: 0,
            vncAvailable: false
          };
        }
        if (method === "session.updateMode") {
          const { sessionId, permissionMode } = params as {
            sessionId: string;
            permissionMode?: PermissionMode;
          };
          const cur = sessionsMap.get(sessionId)!;
          const updated = { ...cur, permissionMode: permissionMode ?? cur.permissionMode };
          sessionsMap.set(sessionId, updated);
          return updated;
        }
        if (method === "mcp.toggle") {
          const { id, enabled } = params as { id: string; enabled: boolean };
          serverSettings = {
            ...serverSettings,
            mcpServers: serverSettings.mcpServers.map((s) => (s.id === id ? { ...s, enabled } : s))
          };
          return serverSettings.mcpServers.find((s) => s.id === id);
        }
        if (method === "settings.get") return serverSettings;
        if (method === "workspace.tree" || method === "skills.list" || method === "memories.list") {
          return [];
        }
        if (method === "workspace.env") {
          return {
            hostLabel: "本机",
            mode: "local",
            platform: "win32",
            workspaceRoots: [currentRoot],
            activeRoot: currentRoot,
            gitBranch: "main",
            gitDirtyCount: 0,
            vncAvailable: false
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

    const seededPreset: EnvironmentPreset = {
      id: "preset-alpha-1",
      name: "Alpha Env",
      workspaceRoots: ["/repo/alpha"],
      connectorIds: ["context7"],
      permissionMode: "auto",
      createdAt: "2026-11-25T00:00:00.000Z"
    };
    const secondPreset: EnvironmentPreset = {
      id: "preset-beta-2",
      name: "Beta Env",
      workspaceRoots: ["/repo/beta"],
      connectorIds: ["github"],
      permissionMode: "plan",
      createdAt: "2026-11-25T00:01:00.000Z"
    };
    serverPresets = [seededPreset, secondPreset];

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      sessions: [initialSession],
      activeSessionId: initialSession.id,
      settings: serverSettings,
      presets: serverPresets,
      activePresetId: null,
      environment: {
        hostLabel: "本机",
        mode: "local",
        platform: "win32",
        workspaceRoots: [currentRoot],
        activeRoot: currentRoot,
        gitBranch: "main",
        gitDirtyCount: 0,
        vncAvailable: false
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);
    const rightInspector = screen.getByLabelText("右侧检查器");
    const leftSidebar = screen.getByLabelText("左侧导航栏");

    // 1. 重命名已有预设（含重名校验与成功提交保留原 ID 和环境配置）
    fireEvent.click(within(rightInspector).getByRole("button", { name: "重命名预设 Alpha Env" }));
    const renameInput = within(rightInspector).getByLabelText("重命名预设输入框") as HTMLInputElement;
    expect(renameInput.value).toBe("Alpha Env");
    fireEvent.change(renameInput, { target: { value: "Beta Env" } });
    fireEvent.submit(within(rightInspector).getByTestId("env-preset-rename-form-preset-alpha-1"));
    await waitFor(() => {
      expect(within(rightInspector).getByTestId("env-preset-error").textContent).toContain("已存在同名的环境预设");
    });

    fireEvent.change(renameInput, { target: { value: "Alpha Renamed" } });
    fireEvent.click(within(rightInspector).getByRole("button", { name: "确认重命名预设" }));
    await waitFor(() => {
      expect(within(rightInspector).getByRole("button", { name: "应用预设 Alpha Renamed" })).toBeTruthy();
    });
    expect(serverPresets.find((p) => p.id === "preset-alpha-1")?.name).toBe("Alpha Renamed");

    // 2. 切换环境后覆盖更新 Alpha Renamed，应保留名称与 ID，更新目录/权限/MCP
    await act(async () => {
      await useHarnessStore.getState().mountFolder("/repo/gamma");
      await useHarnessStore.getState().setPermissionMode("accept_edits");
      await useHarnessStore.getState().toggleMcpServer("context7", false);
      await useHarnessStore.getState().toggleMcpServer("github", true);
    });
    fireEvent.click(within(rightInspector).getByRole("button", { name: "更新预设 Alpha Renamed" }));
    fireEvent.click(within(rightInspector).getByRole("button", { name: "确认覆盖" }));
    await waitFor(() => {
      const updated = serverPresets.find((p) => p.id === "preset-alpha-1");
      expect(updated?.workspaceRoots).toEqual(["/repo/gamma"]);
      expect(updated?.permissionMode).toBe("accept_edits");
      expect(updated?.connectorIds).toEqual(["github"]);
    });

    // 3. 通过左侧栏 New 下拉入口按预设 Beta Env 进入草稿态（暂不落库创建会话）
    fireEvent.click(within(leftSidebar).getByRole("button", { name: "从环境预设新建对话" }));
    const presetMenu = screen.getByRole("menu", { name: "新建对话预设列表" });
    fireEvent.click(within(presetMenu).getByRole("menuitem", { name: "使用预设 Beta Env 新建对话" }));

    await waitFor(() => {
      const state = useHarnessStore.getState();
      expect(state.activeSessionId).toBeNull();
      expect(state.sessions.length).toBe(1);
      expect(state.activePresetId).toBe("preset-beta-2");
      expect(state.environment?.activeRoot).toBe("/repo/beta");
      expect(state.pendingSessionPermissionMode).toBe("plan");
    });

    // 4. 在新空会话欢迎页直接点击预设芯片切换预设 Alpha Renamed，仍保持草稿态不建会话
    const welcomePresets = screen.getByRole("region", { name: "新会话环境预设" });
    fireEvent.click(within(welcomePresets).getByRole("button", { name: "使用预设 Alpha Renamed" }));
    await waitFor(() => {
      expect(useHarnessStore.getState().activePresetId).toBe("preset-alpha-1");
      expect(useHarnessStore.getState().environment?.activeRoot).toBe("/repo/gamma");
      expect(useHarnessStore.getState().pendingSessionPermissionMode).toBe("accept_edits");
    });
    expect(useHarnessStore.getState().sessions.length).toBe(1);

    // 5. 发送第一条消息后，才创建第 2 条会话并继承草稿态预设的权限模式与工作目录
    await act(async () => {
      await useHarnessStore.getState().sendMessage("Run preset task");
    });
    await waitFor(() => {
      const state = useHarnessStore.getState();
      expect(state.sessions.length).toBe(2);
      const active = state.sessions.find((s) => s.id === state.activeSessionId);
      expect(active?.permissionMode).toBe("accept_edits");
      expect(active?.workspaceRoot).toBe("/repo/gamma");
    });
  });

  it("exports code/react/chart artifacts with language-matched extensions and saves to workspace file", async () => {
    // 1. 纯函数扩展名与路径推导验证
    expect(resolveArtifactFileExtension({ kind: "code", language: "python" })).toBe("py");
    expect(resolveArtifactFileExtension({ kind: "code", language: "TypeScript" })).toBe("ts");
    expect(resolveArtifactFileExtension({ kind: "code", language: "rust" })).toBe("rs");
    expect(resolveArtifactFileExtension({ kind: "code", language: "bash" })).toBe("sh");
    expect(resolveArtifactFileExtension({ kind: "code", language: "powershell" })).toBe("ps1");
    expect(resolveArtifactFileExtension({ kind: "code", language: "yaml" })).toBe("yaml");
    expect(resolveArtifactFileExtension({ kind: "code" })).toBe("txt");
    expect(resolveArtifactFileExtension({ kind: "react", language: "typescript" })).toBe("tsx");
    expect(resolveArtifactFileExtension({ kind: "react", language: "javascript" })).toBe("jsx");
    expect(resolveArtifactFileExtension({ kind: "chart" })).toBe("json");
    expect(
      buildArtifactExportFileName({ title: "utils.ts", kind: "code", language: "typescript" })
    ).toBe("utils.ts");
    expect(
      resolveArtifactWorkspacePath({
        title: "Traversal Guard",
        kind: "code",
        language: "python",
        filePath: "../outside/evil.py"
      })
    ).toBe("Traversal_Guard.py");
    expect(
      resolveArtifactWorkspacePath({
        title: "Relative Target",
        kind: "code",
        language: "typescript",
        filePath: "/src/helper.ts"
      })
    ).toBe("src/helper.ts");

    // 2. ArtifactsPane 导出按钮下载文件扩展名 + Save to workspace 动作验证
    const pyArtifact: ArtifactRecord = {
      artifactId: "art-py-104",
      title: "Data Pipeline",
      kind: "code",
      language: "python",
      content: "def run():\n    return 42\n",
      version: 1,
      createdAt: new Date().toISOString()
    };

    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "workspace.writeFile") {
        const p = params as { path: string };
        return { path: `/${p.path.replace(/^\/+/, "")}` };
      }
      if (method === "workspace.tree") {
        return [{ name: "Data_Pipeline.py", path: "/Data_Pipeline.py", kind: "file", size: 22 }];
      }
      return {};
    });

    useHarnessStore.setState({
      client: { call } as never,
      artifacts: [pyArtifact],
      activeArtifactId: pyArtifact.artifactId,
      workspaceTree: []
    });

    const createObjectUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:mock-artifact-104");
    const revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const originalCreateElement = document.createElement.bind(document);
    let capturedDownloadName = "";
    const createElementSpy = vi
      .spyOn(document, "createElement")
      .mockImplementation((tagName: string, options?: ElementCreationOptions) => {
        const el = originalCreateElement(tagName, options);
        if (tagName.toLowerCase() === "a") {
          vi.spyOn(el as HTMLAnchorElement, "click").mockImplementation(() => {
            capturedDownloadName = (el as HTMLAnchorElement).download;
          });
        }
        return el;
      });

    try {
      render(<ArtifactsPane />);
      const pane = screen.getByLabelText("产物预览");

      // Preview 模式语言徽章应展示 python 而非通用 code
      expect(within(pane).getByText("python")).toBeTruthy();

      // 点击 Export artifact 必须生成 .py 扩展名而非 .md
      fireEvent.click(within(pane).getByRole("button", { name: "导出产物" }));
      expect(capturedDownloadName).toBe("Data_Pipeline.py");

      // 点击 Save to workspace 必须调用 workspace.writeFile 并刷新文件树
      fireEvent.click(within(pane).getByRole("button", { name: "保存到工作区" }));
      await waitFor(() => {
        expect(call).toHaveBeenCalledWith("workspace.writeFile", {
          path: "Data_Pipeline.py",
          content: pyArtifact.content
        });
        expect(call).toHaveBeenCalledWith("workspace.tree", { maxDepth: 3 });
      });
      expect(useHarnessStore.getState().workspaceTree.map((n) => n.name)).toContain(
        "Data_Pipeline.py"
      );
      expect(useHarnessStore.getState().toastMessage?.text).toContain("/Data_Pipeline.py");
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      createElementSpy.mockRestore();
    }
  });

  it("displays OpenAI Completions 协议 and supports adding OpenAI Responses 协议 local provider (#442)", async () => {
    expect(formatProviderTypeLabel("openai")).toBe("OpenAI Completions 协议");
    expect(formatProviderTypeLabel("openai-responses")).toBe("OpenAI Responses 协议");

    const upsertProvider = vi.fn(async () => {});
    const fetchProviderModels = vi.fn(async () => []);
    const baseSettings: HarnessSettings = {
      activeModelId: "",
      providers: [],
      models: [],
      systemInstructions: "",
      permissionMode: "auto",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    const prevState = {
      upsertProvider: useHarnessStore.getState().upsertProvider,
      fetchProviderModels: useHarnessStore.getState().fetchProviderModels
    };
    useHarnessStore.setState({
      executionMode: "local-daemon",
      settings: baseSettings,
      effectiveCatalog: {
        models: [],
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"],
          systemInstructionsPrefix: ""
        },
        defaultModelId: ""
      },
      upsertProvider,
      fetchProviderModels
    });

    try {
      render(<ControlCenterProvidersSection />);
      const section = screen.getByTestId("control-center-providers-section");

      fireEvent.click(within(section).getByRole("button", { name: "添加自定义供应商" }));

      const typeSelect = within(section).getByLabelText("自定义供应商协议类型");
      selectCustomSelectOption(typeSelect, "openai-responses");

      const listbox = screen.queryByRole("listbox");
      if (listbox) {
        expect(within(listbox).queryByText("OpenAI / 兼容协议")).toBeNull();
      }
      expect(typeSelect.textContent).toContain("OpenAI Responses 协议");
      expect(within(section).getByLabelText("自定义供应商名称").getAttribute("placeholder")).toBe(
        "我的 OpenAI Responses"
      );

      fireEvent.click(within(section).getByRole("radio", { name: /环境变量（apiKeyEnv）/ }));
      expect(within(section).getByLabelText("自定义供应商环境变量名").getAttribute("placeholder")).toBe(
        "OPENAI_API_KEY"
      );
      fireEvent.change(within(section).getByLabelText("自定义供应商环境变量名"), {
        target: { value: "OPENAI_RESP_KEY" }
      });
      fireEvent.click(within(section).getByRole("button", { name: "保存供应商" }));

      await waitFor(() => {
        expect(upsertProvider).toHaveBeenCalledWith(
          expect.objectContaining({
            name: "我的 OpenAI Responses",
            type: "openai-responses",
            apiKeyEnv: "OPENAI_RESP_KEY"
          })
        );
      });
    } finally {
      useHarnessStore.setState(prevState);
    }
  });
});
