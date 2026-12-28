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
import type { HarnessSettings, PermissionMode, SessionSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { AccountUsageSection } from "../components/AccountUsageSection.js";
import { ControlCenterProvidersSection } from "../components/ControlCenterSettingsSection.js";
import { SettingsModal } from "../components/Modals.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { ControlCenterClient } from "../client/control-center-client.js";
import {
  selectCustomSelectOption,
  readCustomSelectOptions,
  REAL_INIT,
  REAL_SET_ACTIVE_MODEL,
  registerUiWorkbenchHooks
} from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("模型目录关联填充、动态推理强度与读图拦截", () => {
  const realClient = useHarnessStore.getState().client;

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      client: realClient,
      init: REAL_INIT,
      setActiveModel: REAL_SET_ACTIVE_MODEL,
      connected: false,
      authStatus: "unauthenticated",
      sessions: [],
      activeSessionId: null,
      settings: null,
      pendingAttachments: [],
      modelCatalog: [],
      settingsModalOpen: false
    });
  });

  it("支持关联知名模型自动填充、动态推理强度下拉、以及纯文本模型图片附件拦截与一键切换", async () => {
    const sess: SessionSummary = {
      id: "sess-vision-guard",
      title: "Vision Guard Session",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const knownCatalog = [
      {
        id: "anthropic/claude-sonnet-4-5",
        vendor: "anthropic",
        vendorName: "Anthropic",
        modelKey: "claude-sonnet-4-5",
        name: "Claude Sonnet 4.5",
        aliases: [],
        suggestedProviderTypes: ["anthropic" as const, "openai" as const],
        supportsVision: true,
        inputModalities: ["text" as const, "image" as const],
        outputModalities: ["text" as const],
        contextWindowTokens: 200_000,
        maxOutputTokens: 64_000,
        supportsReasoning: true,
        supportedReasoningEfforts: ["low" as const, "high" as const],
        defaultReasoningEffort: "high" as const,
        inputPricePerMtok: 3,
        outputPricePerMtok: 15,
        source: "builtin" as const,
        updatedAt: new Date().toISOString()
      }
    ];

    const initialSettings: HarnessSettings = {
      activeModelId: "prov-local::text-only",
      providers: [
        {
          id: "prov-local",
          name: "My Proxy",
          type: "openai",
          baseUrl: "https://relay.example.com/v1",
          enabled: true
        }
      ],
      models: [
        {
          id: "prov-local::text-only",
          providerId: "prov-local",
          provider: "openai",
          model: "deepseek-chat",
          label: "Text Only DeepSeek",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "low",
          contextWindowTokens: 128_000,
          maxOutputTokens: 8_192,
          temperature: 0.2,
          fallbackModels: []
        },
        {
          id: "prov-local::vision-pro",
          providerId: "prov-local",
          provider: "openai",
          model: "gpt-4o",
          label: "GPT-4o Vision",
          enabled: true,
          supportsVision: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["low", "high"],
          reasoningEffort: "high",
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          temperature: 0.2,
          fallbackModels: []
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
    };

    let currentSettings = structuredClone(initialSettings);
    const callMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "settings.update") {
        currentSettings = {
          ...currentSettings,
          ...(params as Partial<HarnessSettings>)
        };
        return currentSettings;
      }
      if (method === "session.updateMode") {
        return {
          ...sess,
          modelId: (params as { modelId?: string })?.modelId
        };
      }
      if (method === "modelCatalog.list") {
        return {
          items: knownCatalog,
          total: knownCatalog.length,
          vendors: [{ id: "anthropic", name: "Anthropic", count: 1 }],
          syncStatus: {
            lastSyncedAt: null,
            status: "idle" as const,
            totalModels: 1,
            sources: []
          }
        };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call: callMock,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      setActiveModel: REAL_SET_ACTIVE_MODEL,
      connected: true,
      authStatus: "unauthenticated",
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      settings: currentSettings,
      modelCatalog: knownCatalog,
      pendingAttachments: [
        {
          id: "att-img-ui-1",
          kind: "image",
          name: "screenshot.png",
          path: "/.tracking-harness/uploads/screenshot.png",
          mimeType: "image/png",
          sizeBytes: 1024
        }
      ],
      settingsModalOpen: false
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 当前模型不支持读图但待发送附件有图片 -> 展示拦截提示并禁用发送按钮
    const warning = screen.getByTestId("vision-unsupported-warning");
    expect(warning.textContent).toContain("Text Only DeepSeek");
    const sendBtn = screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);

    // 2. 点击「切换为 GPT-4o Vision」后警告消失且恢复可发送
    fireEvent.click(within(warning).getByRole("button", { name: /切换为 GPT-4o Vision/ }));
    await waitFor(() => {
      expect(screen.queryByTestId("vision-unsupported-warning")).toBeNull();
    });
    expect(sendBtn.disabled).toBe(false);

    // 3. 打开设置并切换到「模型与供应商」菜单，验证非推理模型不显示推理强度下拉，支持推理模型仅显示支持的档位
    act(() => {
      useHarnessStore.getState().setModalOpen("settings", true);
    });
    fireEvent.click(screen.getByTestId("settings-nav-providers"));
    expect(screen.queryByLabelText("Reasoning effort for deepseek-chat")).toBeNull();
    const gpt4oEffortSelect = screen.getByLabelText("gpt-4o 推理深度") as HTMLButtonElement;
    const effortOptionValues = readCustomSelectOptions(gpt4oEffortSelect).map((o) => o.value);
    expect(effortOptionValues).toEqual(["low", "high"]);

    // 4. 点击「+ 新增模型」通过弹窗输入模型 ID 并关联知名模型 + 手动修改上下文后保存
    fireEvent.click(screen.getByRole("button", { name: "新增模型" }));
    fireEvent.click(screen.getByRole("button", { name: "关联目录与参数" }));
    fireEvent.change(screen.getByLabelText("为 My Proxy 添加自定义模型"), {
      target: { value: "relay/sonnet-custom" }
    });
    selectCustomSelectOption(
      screen.getByLabelText("为 My Proxy 关联已知模型"),
      "anthropic/claude-sonnet-4-5"
    );
    const ctxInput = screen.getByLabelText("最大上下文 Token 数") as HTMLInputElement;
    expect(ctxInput.value).toBe("200000");
    fireEvent.change(ctxInput, { target: { value: "256000" } });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));

    await waitFor(() => {
      const saved = useHarnessStore
        .getState()
        .settings?.models.find((m) => m.model === "relay/sonnet-custom");
      expect(saved).toBeDefined();
      expect(saved?.catalogModelId).toBe("anthropic/claude-sonnet-4-5");
      expect(saved?.supportsVision).toBe(true);
      expect(saved?.supportsReasoning).toBe(true);
      expect(saved?.supportedReasoningEfforts).toEqual(["low", "high"]);
      expect(saved?.contextWindowTokens).toBe(256_000);
    });
  });
});

describe("工作台账户与个人用量/配额看板 & 会话 Token 统计 (#96)", () => {
  const REAL_CLIENT = useHarnessStore.getState().client;
  const REAL_SYNC_LOCAL = useHarnessStore.getState().syncLocalDaemonRuntimeContext;

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    useHarnessStore.setState({
      client: REAL_CLIENT,
      syncLocalDaemonRuntimeContext: REAL_SYNC_LOCAL,
      platformBridge: null,
      authStatus: "checking",
      authError: null,
      connected: false,
      currentUser: null,
      activeOrg: null,
      orgRole: null,
      organizations: [],
      currentSessionId: null,
      workspaces: [],
      activeWorkspaceId: null,
      executionMode: "cloud",
      effectiveCatalog: null,
      myUsageRange: "30d",
      myUsageDashboard: null,
      myUsageHeatmap: null,
      myUsageLogs: [],
      selectedHeatmapDate: null,
      selectedDateLogs: [],
      selectedDateLogsLoading: false,
      selectedDateLogsError: null,
      myQuotas: [],
      myAuthSessions: [],
      localUsageSummary: null,
      localUsageHeatmap: null,
      accountUsageLoading: false,
      accountUsageDetailsLoading: false,
      accountUsageError: null,
      settingsModalOpen: false,
      settingsFocusSection: null,
      sessions: [],
      sessionGroups: [],
      activeSessionId: null,
      messages: [],
      sessionUsage: null,
      settings: null
    });
  });

  it("支持账户信息编辑、多组织切换、个人配额与用量看板、桌面本地用量区分及会话/消息级 Token 展示", async () => {
    const now = new Date().toISOString();
    const makeOrg = (id: string, name: string) => ({
      id,
      slug: id,
      name,
      status: "active" as const,
      defaultPermissionMode: "auto" as const,
      allowedPermissionModes: ["accept_edits", "manual", "plan", "auto"] as PermissionMode[],
      maxSandboxes: 5,
      maxRunningSandboxes: 2,
      maxRunningSessionSpaces: 2,
      maxRetainedSessionSpaces: 10,
      sessionSpaceRetentionDays: 30,
      sandboxImage: "img",
      systemInstructionsPrefix: "",
      createdAt: now,
      updatedAt: now
    });
    const orgAlpha = makeOrg("org-1", "Acme Alpha");
    const orgBeta = makeOrg("org-2", "Acme Beta");
    const sess: SessionSummary = {
      id: "sess-usage-96",
      title: "Usage Dashboard Probe",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 1,
      createdAt: now,
      updatedAt: now
    };
    const settings: HarnessSettings = {
      activeModelId: "org::m1",
      providers: [],
      models: [],
      systemInstructions: "",
      permissionMode: "auto",
      toolPermissionRules: { allow: [], ask: [], deny: [] },
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "cloud",
      gateways: []
    };

    const getMeSpy = vi.spyOn(ControlCenterClient.prototype, "getMe").mockResolvedValue({
      user: {
        id: "u-96",
        email: "usage96@acme.dev",
        displayName: "Usage Tester",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      activeOrg: orgAlpha,
      orgRole: "member",
      organizations: [
        { orgId: "org-1", orgSlug: "org-1", orgName: "Acme Alpha", role: "member" },
        { orgId: "org-2", orgSlug: "org-2", orgName: "Acme Beta", role: "org_admin" }
      ],
      currentSessionId: "auth-sess-current"
    });
    const getUsageSpy = vi
      .spyOn(ControlCenterClient.prototype, "getMyUsage")
      .mockImplementation(async (range) => ({
        dashboard: {
          range: range ?? "30d",
          from: now,
          to: now,
          totals: {
            requests: range === "today" ? 1 : 4,
            inputTokens: range === "today" ? 800 : 3200,
            outputTokens: range === "today" ? 400 : 1800,
            totalTokens: range === "today" ? 1200 : 5000,
            costUsd: range === "today" ? 0.04 : 0.16,
            orgCostUsd: range === "today" ? 0.04 : 0.15,
            personalByokCostUsd: range === "today" ? 0 : 0.01,
            orgTokens: range === "today" ? 1200 : 4800,
            personalByokTokens: range === "today" ? 0 : 200
          },
          byUser: [],
          byModel: [
            {
              key: "openai:gpt-5-org",
              label: "GPT-5 Org",
              requests: 3,
              totalTokens: range === "today" ? 1200 : 4800,
              costUsd: 0.15
            }
          ],
          byWorkspace: [],
          byDay: []
        },
        logs: [
          {
            id: "log-1",
            requestId: "req-1",
            orgId: "org-1",
            userId: "u-96",
            workspaceId: "ws-1",
            providerId: "p-1",
            modelId: "m-1",
            providerType: "openai",
            modelKey: "gpt-5-org",
            billingSource: "org",
            callSource: "interactive",
            inputTokens: 800,
            outputTokens: 400,
            cachedInputTokens: 100,
            reasoningTokens: 0,
            totalTokens: 1200,
            costUsd: 0.04,
            latencyMs: 320,
            httpStatus: 200,
            status: "ok",
            createdAt: now
          }
        ]
      }));
    const todayKey = new Date().toISOString().slice(0, 10);
    const getHeatmapSpy = vi.spyOn(ControlCenterClient.prototype, "getMyUsageHeatmap").mockResolvedValue({
      timezone: "UTC",
      earliestDate: todayKey,
      days: [
        {
          date: todayKey,
          requests: 4,
          inputTokens: 3200,
          outputTokens: 1800,
          cachedInputTokens: 800,
          reasoningTokens: 0,
          totalTokens: 5000,
          realTokens: 4200,
          costUsd: 0.16
        }
      ]
    });
    const getQuotasSpy = vi.spyOn(ControlCenterClient.prototype, "getMyQuotas").mockResolvedValue([
      {
        quotaId: "q-monthly",
        targetType: "org",
        targetId: "org-1",
        period: "monthly",
        usedCostUsd: 15,
        maxCostUsd: 100,
        usedTokens: 4800,
        maxTotalTokens: 100_000,
        utilizationRatio: 0.15
      }
    ]);
    vi.spyOn(ControlCenterClient.prototype, "listMySessions").mockResolvedValue([
      {
        id: "auth-sess-current",
        userId: "u-96",
        activeOrgId: "org-1",
        deviceLabel: "Web Workbench",
        ipAddress: "127.0.0.1",
        createdAt: now,
        lastSeenAt: now,
        expiresAt: now
      },
      {
        id: "auth-sess-remote",
        userId: "u-96",
        activeOrgId: "org-1",
        deviceLabel: "Office Laptop",
        ipAddress: "10.0.0.8",
        createdAt: now,
        lastSeenAt: now,
        expiresAt: now
      }
    ]);
    const revokeSpy = vi
      .spyOn(ControlCenterClient.prototype, "revokeMySession")
      .mockResolvedValue({ revoked: true });
    const updateProfileSpy = vi
      .spyOn(ControlCenterClient.prototype, "updateMyProfile")
      .mockResolvedValue({
        id: "u-96",
        email: "usage96@acme.dev",
        displayName: "Renamed Tester",
        platformRole: "user",
        status: "active",
        createdAt: now
      });
    const refreshSpy = vi
      .spyOn(ControlCenterClient.prototype, "refreshWithToken")
      .mockResolvedValue({
        accessToken: "jwt-org-2-hidden",
        refreshToken: "rt-org-2-hidden",
        expiresInSec: 900,
        user: {
          id: "u-96",
          email: "usage96@acme.dev",
          displayName: "Renamed Tester",
          platformRole: "user",
          status: "active",
          createdAt: now
        },
        activeOrg: orgBeta,
        orgRole: "org_admin",
        organizations: [
          { orgId: "org-1", orgSlug: "org-1", orgName: "Acme Alpha", role: "member" },
          { orgId: "org-2", orgSlug: "org-2", orgName: "Acme Beta", role: "org_admin" }
        ]
      });
    vi.spyOn(ControlCenterClient.prototype, "getEffectiveCatalog").mockResolvedValue({
      models: [],
      policy: {
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["accept_edits", "manual", "plan", "auto"],
        systemInstructionsPrefix: ""
      }
    });
    vi.spyOn(ControlCenterClient.prototype, "listWorkspaces").mockResolvedValue([
      {
        id: "ws-1",
        orgId: "org-1",
        ownerUserId: "u-96",
        name: "Default",
        status: "active",
        sandboxStatus: "running",
        createdAt: now,
        updatedAt: now
      }
    ]);

    const callMock = vi.fn(async (method: string) => {
      if (method === "usage.localSummary") {
        return {
          range: "30d",
          from: now,
          to: now,
          inputTokens: 600,
          outputTokens: 300,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 900,
          turns: 2,
          bySource: {
            org_gateway: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
            local_direct: { inputTokens: 600, outputTokens: 300, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 900, turns: 2 },
            mock: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
            unknown: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 }
          },
          byModel: [
            {
              modelKey: "local-llama",
              modelLabel: "Local Llama",
              source: "local_direct" as const,
              providerType: "openai" as const,
              inputTokens: 600,
              outputTokens: 300,
              cachedInputTokens: 0,
              reasoningTokens: 0,
              totalTokens: 900,
              turns: 2
            }
          ]
        };
      }
      if (method === "usage.localHeatmap") {
        return {
          timezone: "UTC",
          earliestDate: todayKey,
          days: [
            {
              date: todayKey,
              bySource: {
                org_gateway: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
                local_direct: { inputTokens: 600, outputTokens: 300, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 900, turns: 2 },
                mock: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
                unknown: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 }
              }
            }
          ]
        };
      }
      if (method === "settings.get") return settings;
      return {};
    });

    const ccClient = useHarnessStore.getState().controlCenterClient;
    ccClient.setTokens("jwt-initial-secret", "rt-initial-secret");
    useHarnessStore.setState({
      client: {
        call: callMock,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      syncLocalDaemonRuntimeContext: vi.fn(async () => {}),
      connected: true,
      authStatus: "authenticated",
      executionMode: "local-daemon",
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      currentUser: {
        id: "u-96",
        email: "usage96@acme.dev",
        displayName: "Usage Tester",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      activeOrg: orgAlpha,
      orgRole: "member",
      organizations: [
        { orgId: "org-1", orgSlug: "org-1", orgName: "Acme Alpha", role: "member" },
        { orgId: "org-2", orgSlug: "org-2", orgName: "Acme Beta", role: "org_admin" }
      ],
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      settings,
      effectiveCatalog: {
        models: [
          {
            id: "org::m1",
            providerId: "prov-org",
            providerName: "Acme Gateway",
            providerType: "openai",
            scope: "org",
            modelKey: "gpt-5-org",
            label: "GPT-5 Org",
            enabled: true,
            supportsVision: false,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "low",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["accept_edits", "manual", "plan", "auto"],
          systemInstructionsPrefix: ""
        }
      },
      messages: [
        {
          id: "u-1",
          role: "user",
          text: "Hi",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: now
        },
        {
          id: "ast-1",
          role: "assistant",
          text: "Hello!",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: now,
          usage: {
            inputTokens: 800,
            outputTokens: 400,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 1200,
            source: "org_gateway",
            modelLabel: "GPT-5 Org"
          }
        }
      ],
      sessionUsage: {
        inputTokens: 800,
        outputTokens: 400,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1200,
        turns: 1,
        bySource: {
          org_gateway: { inputTokens: 800, outputTokens: 400, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 1200, turns: 1 },
          local_direct: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
          mock: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
          unknown: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 }
        },
        byModel: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 主对话单条消息底部不再展示 Token 消耗行，右侧检查器已移除「会话用量」板块
    expect(screen.queryByTestId("message-token-usage")).toBeNull();
    expect(screen.queryByTestId("session-usage-summary")).toBeNull();
    expect(screen.queryByLabelText("会话 Token 用量")).toBeNull();
    expect(screen.queryByText("会话用量")).toBeNull();

    // 模拟新增一轮 Local Direct usage.recorded 事件，累加到 store 会话汇总
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 2,
        sessionId: sess.id,
        runId: "run-local-2",
        timestamp: now,
        event: {
          type: "usage.recorded",
          usage: {
            inputTokens: 200,
            outputTokens: 100,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 300,
            source: "local_direct",
            modelLabel: "Local Llama"
          }
        }
      });
    });
    expect(useHarnessStore.getState().sessionUsage?.totalTokens).toBe(1500);
    expect(useHarnessStore.getState().sessionUsage?.bySource.local_direct.totalTokens).toBe(300);
    expect(screen.queryByTestId("session-usage-summary")).toBeNull();

    // 2. 通过左侧栏账户菜单进入「账户与安全」面板，再切至「用量与配额」校验 KPI 与明细
    fireEvent.click(screen.getByRole("button", { name: /Usage Tester/i }));
    fireEvent.click(screen.getByTestId("sidebar-account-usage-btn"));

    const dialog = await screen.findByRole("dialog", { name: "设置" });
    expect(within(dialog).getByTestId("account-usage-section")).toBeTruthy();
    await waitFor(() => {
      expect(getMeSpy).toHaveBeenCalled();
    });

    // 2a. 在「账户与安全」菜单下修改显示名称、吊销非当前设备会话与切换组织
    fireEvent.click(within(dialog).getByRole("button", { name: "编辑显示名称" }));
    fireEvent.change(within(dialog).getByLabelText("显示名称"), { target: { value: "Renamed Tester" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存显示名称" }));
    await waitFor(() => {
      expect(updateProfileSpy).toHaveBeenCalledWith({ displayName: "Renamed Tester" });
      expect(within(dialog).getByTestId("account-display-name").textContent).toBe("Renamed Tester");
    });

    expect(within(dialog).queryByRole("button", { name: "Revoke session auth-sess-current" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "吊销会话 auth-sess-remote" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "确认吊销会话 auth-sess-remote" }));
    await waitFor(() => {
      expect(revokeSpy).toHaveBeenCalledWith("auth-sess-remote");
      expect(within(dialog).queryByTestId("auth-session-auth-sess-remote")).toBeNull();
    });

    // 2b. 切换到「用量与配额」菜单，验证三层顺序、单行 KPI、配额、桌面端本地模型明细一致、无明文令牌泄漏
    fireEvent.click(within(dialog).getByTestId("settings-nav-usage"));
    await waitFor(() => {
      expect(within(dialog).getByTestId("usage-heatmap-section")).toBeTruthy();
      expect(within(dialog).getByTestId("heatmap-kpi-requests").textContent).toBe("6");
    });
    const quotaLayer = within(dialog).getByTestId("usage-quotas-section");
    const overviewLayer = within(dialog).getByTestId("usage-heatmap-section");
    const detailsLayer = within(dialog).getByTestId("usage-details-section");
    expect(quotaLayer.compareDocumentPosition(overviewLayer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(overviewLayer.compareDocumentPosition(detailsLayer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    expect(within(dialog).getByTestId("heatmap-kpi-cost").textContent).toBe("$0.16");
    expect(within(dialog).getByTestId("heatmap-kpi-real-tokens").textContent).toBe("5.1k");
    expect(within(dialog).getByTestId("usage-quotas-timezone").textContent).toBe("按 UTC 周期统计");
    expect(within(dialog).getByTestId("quota-card-monthly-org").textContent).toContain("已用 15%");
    const localCard = within(dialog).getByTestId("local-direct-usage-card");
    expect(localCard.textContent).toContain("Local Llama");
    expect(within(dialog).getByTestId("local-direct-usage-summary").textContent).toContain("直连 900 · Mock 0");
    expect(localCard.textContent).not.toContain("不计 USD");
    expect(localCard.textContent).not.toContain("不适用");
    expect(
      Array.from(localCard.querySelectorAll("thead th")).map((th) => th.textContent?.trim())
    ).toEqual(["模型", "来源", "轮次", "Token"]);
    expect(dialog.textContent).not.toContain("jwt-initial-secret");
    expect(dialog.textContent).not.toContain("rt-initial-secret");

    // 3. 切换明细时间范围到 Today，仅重拉明细且不重拉配额与热力图
    const quotasCallsBeforeRange = getQuotasSpy.mock.calls.length;
    const heatmapCallsBeforeRange = getHeatmapSpy.mock.calls.length;
    fireEvent.click(within(dialog).getByTestId("usage-range-today"));
    await waitFor(() => {
      expect(getUsageSpy).toHaveBeenCalledWith("today", expect.any(String));
      expect(within(dialog).getByTestId("gateway-usage-logs-card").textContent).toContain("gpt-5-org");
    });
    expect(getQuotasSpy.mock.calls.length).toBe(quotasCallsBeforeRange);
    expect(getHeatmapSpy.mock.calls.length).toBe(heatmapCallsBeforeRange);

    // 4. 切回「账户与安全」切换组织调用 refreshWithToken(..., "org-2")
    fireEvent.click(within(dialog).getByTestId("settings-nav-account"));
    selectCustomSelectOption(within(dialog).getByLabelText("当前组织"), "org-2");
    await waitFor(() => {
      expect(refreshSpy).toHaveBeenCalledWith("rt-initial-secret", "org-2");
    });
    expect(dialog.textContent).not.toContain("rt-org-2-hidden");
  });

  it("Issue #136: Desktop 仅有 Mock 或混合本地用量时顶部 KPI 与下方明细一致，且供应商带 env:* 徽章时操作栏保持右上角固定结构", () => {
    const now = new Date().toISOString();
    useHarnessStore.setState({
      executionMode: "local-daemon",
      currentUser: {
        id: "u-136",
        email: "desktop136@acme.dev",
        displayName: "Desktop Tester",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      activeOrg: {
        id: "org-1",
        slug: "org-1",
        name: "Acme Alpha",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["accept_edits", "manual", "plan", "auto"],
        maxSandboxes: 5,
        maxRunningSandboxes: 2,
        maxRunningSessionSpaces: 2,
        maxRetainedSessionSpaces: 10,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "img",
        systemInstructionsPrefix: "",
        createdAt: now,
        updatedAt: now
      },
      orgRole: "member",
      organizations: [{ orgId: "org-1", orgSlug: "org-1", orgName: "Acme Alpha", role: "member" }],
      myUsageDashboard: {
        range: "30d",
        from: now,
        to: now,
        totals: {
          requests: 1,
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          costUsd: 0.01,
          orgCostUsd: 0.01,
          personalByokCostUsd: 0,
          orgTokens: 150,
          personalByokTokens: 0
        },
        byUser: [],
        byModel: [],
        byWorkspace: [],
        byDay: []
      },
      localUsageSummary: {
        range: "30d",
        from: now,
        to: now,
        totals: {
          inputTokens: 28_100,
          outputTokens: 12_450,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 40_550,
          turns: 14
        },
        bySource: {
          org_gateway: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 150, turns: 1 },
          local_direct: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
          mock: { inputTokens: 28_000, outputTokens: 12_400, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 40_400, turns: 13 },
          unknown: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 }
        },
        byModel: [
          {
            modelKey: "gpt-5-org",
            modelLabel: "GPT-5 Org",
            source: "org_gateway",
            providerType: "openai",
            inputTokens: 100,
            outputTokens: 50,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 150,
            turns: 1
          },
          {
            modelKey: "mock-reasoning-103",
            modelLabel: "Mock Reasoning E2E 103",
            source: "mock",
            providerType: "mock",
            inputTokens: 28_000,
            outputTokens: 12_400,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 40_400,
            turns: 13
          }
        ]
      }
    });

    const { rerender } = render(<AccountUsageSection mode="usage" />);
    expect(screen.getByTestId("local-direct-usage-summary").textContent).toContain(
      "40.4k（13 轮 · 直连 0 · Mock 40.4k）"
    );
    const breakdownCard = screen.getByTestId("local-direct-usage-card");
    expect(breakdownCard.textContent).toContain("Mock Reasoning E2E 103");
    expect(breakdownCard.textContent).not.toContain("GPT-5 Org");

    // 混合 local_direct + mock 时，顶部 KPI 与明细表应保持累加一致
    act(() => {
      useHarnessStore.setState({
        localUsageSummary: {
          range: "30d",
          from: now,
          to: now,
          totals: {
            inputTokens: 29_000,
            outputTokens: 12_700,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 41_700,
            turns: 15
          },
          bySource: {
            org_gateway: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
            local_direct: { inputTokens: 1000, outputTokens: 300, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 1300, turns: 2 },
            mock: { inputTokens: 28_000, outputTokens: 12_400, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 40_400, turns: 13 },
            unknown: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 }
          },
          byModel: [
            {
              modelKey: "mock-reasoning-103",
              modelLabel: "Mock Reasoning E2E 103",
              source: "mock",
              providerType: "mock",
              inputTokens: 28_000,
              outputTokens: 12_400,
              cachedInputTokens: 0,
              reasoningTokens: 0,
              totalTokens: 40_400,
              turns: 13
            },
            {
              modelKey: "local-direct-e2e",
              modelLabel: "Local Direct Stub",
              source: "local_direct",
              providerType: "openai",
              inputTokens: 1000,
              outputTokens: 300,
              cachedInputTokens: 0,
              reasoningTokens: 0,
              totalTokens: 1300,
              turns: 2
            }
          ]
        }
      });
    });
    rerender(<AccountUsageSection mode="usage" />);
    expect(screen.getByTestId("local-direct-usage-summary").textContent).toContain(
      "41.7k（15 轮 · 直连 1.3k · Mock 40.4k）"
    );

    cleanup();

    // 验证 ControlCenterProvidersSection 与非中控 SettingsModal 带 env:* 徽章时的卡片头部操作栏结构
    const envProvider = {
      id: "prov-env-136",
      name: "Local Env Stub",
      type: "openai" as const,
      baseUrl: "http://127.0.0.1:52677/v1",
      apiKeyEnv: "TH_E2E_LOCAL_API_KEY",
      enabled: true,
      scope: "local" as const,
      managed: false
    };
    const settingsPayload: HarnessSettings = {
      activeModelId: "prov-env-136::m1",
      providers: [envProvider],
      models: [
        {
          id: "prov-env-136::m1",
          providerId: "prov-env-136",
          provider: "openai",
          model: "desktop-direct-e2e",
          label: "desktop-direct-e2e",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "low",
          contextWindowTokens: 64_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ],
      systemInstructions: "",
      permissionMode: "auto",
      toolPermissionRules: { allow: [], ask: [], deny: [] },
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local",
      gateways: []
    };

    useHarnessStore.setState({
      executionMode: "local-daemon",
      authStatus: "authenticated",
      settings: settingsPayload,
      effectiveCatalog: {
        models: [],
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["accept_edits", "manual", "plan", "auto"],
          systemInstructionsPrefix: ""
        }
      }
    });

    render(<ControlCenterProvidersSection />);
    const ccCard = screen.getByTestId("local-provider-prov-env-136");
    const ccHeader = within(ccCard).getByTestId("provider-card-header");
    const ccMeta = within(ccCard).getByTestId("provider-card-meta");
    const ccActions = within(ccCard).getByTestId("provider-card-actions");
    expect(ccHeader.className).not.toContain("flex-wrap");
    expect(ccHeader.className).toContain("items-start");
    expect(ccMeta.className).toContain("flex-1");
    expect(ccMeta.className).toContain("flex-wrap");
    expect(ccActions.className).toContain("ml-auto");
    expect(ccActions.className).toContain("shrink-0");
    expect(within(ccCard).getByText("env:TH_E2E_LOCAL_API_KEY")).toBeTruthy();

    cleanup();

    useHarnessStore.setState({
      authStatus: "unauthenticated",
      currentUser: null,
      settingsModalOpen: true,
      settings: settingsPayload
    });
    render(<SettingsModal />);
    const modalDialog = screen.getByRole("dialog", { name: "设置" });
    fireEvent.click(within(modalDialog).getByTestId("settings-nav-providers"));
    const modalHeader = within(modalDialog).getByTestId("provider-card-header");
    const modalMeta = within(modalDialog).getByTestId("provider-card-meta");
    const modalActions = within(modalDialog).getByTestId("provider-card-actions");
    expect(modalHeader.className).not.toContain("flex-wrap");
    expect(modalMeta.className).toContain("flex-1");
    expect(modalMeta.className).toContain("flex-wrap");
    expect(modalActions.className).toContain("ml-auto");
    expect(modalActions.className).toContain("shrink-0");
  });

  it("Issue #478: 无配额时安静隐藏配额层，点击热力日期仅切当日请求且不触发高亮横幅", async () => {
    const now = new Date().toISOString();
    const todayKey = now.slice(0, 10);
    const getUsageSpy = vi
      .spyOn(ControlCenterClient.prototype, "getMyUsage")
      .mockImplementation(async (range) => ({
        dashboard: {
          range: range ?? "30d",
          from: now,
          to: now,
          totals: {
            requests: 2,
            inputTokens: 400,
            outputTokens: 200,
            totalTokens: 600,
            costUsd: 0.02,
            orgCostUsd: 0.02,
            personalByokCostUsd: 0,
            orgTokens: 600,
            personalByokTokens: 0
          },
          byUser: [],
          byModel: [
            {
              key: "openai:gpt-5-range",
              label: range === "7d" ? "GPT-5 7D" : "GPT-5 30D",
              requests: 2,
              totalTokens: 600,
              costUsd: 0.02
            }
          ],
          byWorkspace: [],
          byDay: []
        },
        logs: [
          {
            id: "range-log-1",
            requestId: "req-range-1",
            orgId: "org-1",
            userId: "u-478",
            workspaceId: "ws-1",
            providerId: "p-1",
            modelId: "m-1",
            providerType: "openai",
            modelKey: "gpt-5-range-log",
            billingSource: "org",
            callSource: "interactive",
            inputTokens: 400,
            outputTokens: 200,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 600,
            costUsd: 0.02,
            latencyMs: 100,
            httpStatus: 200,
            status: "ok",
            createdAt: now
          }
        ]
      }));
    const getLogsByDateSpy = vi
      .spyOn(ControlCenterClient.prototype, "getMyUsageLogsByDate")
      .mockResolvedValue({
        items: [
          {
            id: "day-478-1",
            requestId: "req-day-478",
            orgId: "org-1",
            userId: "u-478",
            workspaceId: "ws-1",
            providerId: "p-1",
            modelId: "m-1",
            providerType: "openai",
            modelKey: "gpt-5-day-only",
            billingSource: "org",
            callSource: "interactive",
            inputTokens: 150,
            outputTokens: 50,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 200,
            costUsd: 0.01,
            latencyMs: 90,
            httpStatus: 200,
            status: "ok",
            createdAt: now
          }
        ],
        total: 1
      });

    const ccClient = useHarnessStore.getState().controlCenterClient;
    ccClient.setTokens("jwt-478", "rt-478");

    useHarnessStore.setState({
      executionMode: "cloud",
      currentUser: {
        id: "u-478",
        email: "u478@acme.dev",
        displayName: "U478",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      myQuotas: [
        {
          quotaId: "q-unlimited",
          targetType: "org",
          targetId: "org-1",
          period: "daily",
          usedCostUsd: 0.5,
          maxCostUsd: null,
          usedTokens: 1000,
          maxTotalTokens: null,
          utilizationRatio: 0
        }
      ],
      myUsageHeatmap: {
        timezone: "UTC",
        earliestDate: todayKey,
        days: [
          {
            date: todayKey,
            requests: 1,
            inputTokens: 150,
            outputTokens: 50,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 200,
            realTokens: 200,
            costUsd: 0.01
          }
        ]
      },
      myUsageDashboard: {
        range: "30d",
        from: now,
        to: now,
        totals: {
          requests: 2,
          inputTokens: 400,
          outputTokens: 200,
          totalTokens: 600,
          costUsd: 0.02,
          orgCostUsd: 0.02,
          personalByokCostUsd: 0,
          orgTokens: 600,
          personalByokTokens: 0
        },
        byUser: [],
        byModel: [
          {
            key: "openai:gpt-5-range",
            label: "GPT-5 30D",
            requests: 2,
            totalTokens: 600,
            costUsd: 0.02
          }
        ],
        byWorkspace: [],
        byDay: []
      },
      myUsageLogs: [
        {
          id: "range-log-1",
          requestId: "req-range-1",
          orgId: "org-1",
          userId: "u-478",
          workspaceId: "ws-1",
          providerId: "p-1",
          modelId: "m-1",
          providerType: "openai",
          modelKey: "gpt-5-range-log",
          billingSource: "org",
          callSource: "interactive",
          inputTokens: 400,
          outputTokens: 200,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 600,
          costUsd: 0.02,
          latencyMs: 100,
          httpStatus: 200,
          status: "ok",
          createdAt: now
        }
      ]
    });

    render(<AccountUsageSection mode="usage" />);

    // 1. 无实质额度上限时安静隐藏配额区，不显示虚线空态提示
    expect(screen.queryByTestId("usage-quotas-section")).toBeNull();
    expect(screen.queryByText(/显式配额上限/)).toBeNull();
    expect(screen.getByTestId("usage-heatmap-section")).toBeTruthy();
    expect(screen.getByTestId("usage-details-section")).toBeTruthy();

    // 2. 点击热力图日期后，仅请求区变为当日请求且无高亮横幅，模型表保持范围数据
    fireEvent.click(screen.getByTestId(`heatmap-cell-${todayKey}`));
    await waitFor(() => {
      expect(getLogsByDateSpy).toHaveBeenCalledWith(todayKey, expect.any(String), 100);
      expect(screen.getByTestId("gateway-usage-logs-title").textContent).toContain("当日请求");
      expect(screen.getByTestId("gateway-usage-logs-card").textContent).toContain("gpt-5-day-only");
    });
    expect(screen.queryByTestId("heatmap-selected-date-banner")).toBeNull();
    expect(screen.getByTestId("gateway-models-section").textContent).toContain("GPT-5 30D");

    // 3. 清除日期后恢复范围切换行为
    fireEvent.click(screen.getByTestId("clear-heatmap-date-btn"));
    expect(screen.getByTestId("gateway-usage-logs-title").textContent).toBe("请求列表");
    expect(screen.getByTestId("gateway-usage-logs-card").textContent).toContain("gpt-5-range-log");

    fireEvent.click(screen.getByTestId("usage-range-7d"));
    await waitFor(() => {
      expect(getUsageSpy).toHaveBeenCalledWith("7d", expect.any(String));
      expect(screen.getByTestId("gateway-models-section").textContent).toContain("GPT-5 7D");
    });
  });

  it("Issue #516 & #517: 用量明细与活跃设备会话为空时不挂零计数，也不显示冗余空态文案", async () => {
    const now = new Date().toISOString();
    const todayKey = now.slice(0, 10);
    const getLogsByDateSpy = vi
      .spyOn(ControlCenterClient.prototype, "getMyUsageLogsByDate")
      .mockResolvedValue({ items: [], total: 0 });

    const ccClient = useHarnessStore.getState().controlCenterClient;
    ccClient.setTokens("jwt-516", "rt-516");

    useHarnessStore.setState({
      executionMode: "local-daemon",
      currentUser: {
        id: "u-516",
        email: "u516@acme.dev",
        displayName: "U516",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      myAuthSessions: [],
      myQuotas: [],
      myUsageHeatmap: {
        timezone: "UTC",
        earliestDate: todayKey,
        days: []
      },
      myUsageDashboard: {
        range: "30d",
        from: now,
        to: now,
        totals: {
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          orgCostUsd: 0,
          personalByokCostUsd: 0,
          orgTokens: 0,
          personalByokTokens: 0
        },
        byUser: [],
        byModel: [],
        byWorkspace: [],
        byDay: []
      },
      localUsageSummary: {
        range: "30d",
        from: now,
        to: now,
        totals: {
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          turns: 0
        },
        bySource: {
          org_gateway: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
          local_direct: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
          mock: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
          unknown: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 }
        },
        byModel: []
      },
      myUsageLogs: []
    });

    const { rerender } = render(<AccountUsageSection mode="all" />);

    // #516: 网关模型明细、本机模型明细与请求列表为空时，标题旁不显示 0 计数，空表不写「暂无记录」
    const gatewaySection = screen.getByTestId("gateway-models-section");
    expect(gatewaySection.textContent).toContain("网关模型明细");
    expect(gatewaySection.textContent).not.toContain("0 个模型");
    expect(gatewaySection.textContent).not.toContain("暂无记录");

    const localCard = screen.getByTestId("local-direct-usage-card");
    expect(localCard.textContent).toContain("本机模型明细");
    expect(screen.queryByTestId("local-direct-usage-summary")).toBeNull();
    expect(localCard.textContent).not.toContain("0 轮");
    expect(localCard.textContent).not.toContain("直连 0");
    expect(localCard.textContent).not.toContain("Mock 0");
    expect(localCard.textContent).not.toContain("暂无记录");

    const logsCard = screen.getByTestId("gateway-usage-logs-card");
    expect(logsCard.textContent).toContain("请求列表");
    expect(logsCard.textContent).not.toContain("最近 0 条");
    expect(logsCard.textContent).not.toContain("暂无记录");

    // #540: 零用量时隐藏 53 周空热力图，仅展示单行安静空态
    expect(screen.getByTestId("usage-heatmap-empty").textContent).toContain("暂无用量记录");

    // 注入一条更早日期的用量使热力图可见，再选中今日（当日仍无请求）验证不显示「0 条」与「当日暂无请求」
    const yesterdayDate = new Date(Date.now() - 86_400_000);
    const yesterdayKey = `${yesterdayDate.getFullYear()}-${String(yesterdayDate.getMonth() + 1).padStart(2, "0")}-${String(yesterdayDate.getDate()).padStart(2, "0")}`;
    act(() => {
      useHarnessStore.setState({
        myUsageHeatmap: {
          timezone: "Asia/Shanghai",
          earliestDate: yesterdayKey,
          days: [
            {
              date: yesterdayKey,
              requests: 1,
              inputTokens: 100,
              outputTokens: 50,
              cachedInputTokens: 0,
              reasoningTokens: 0,
              totalTokens: 150,
              realTokens: 150,
              costUsd: 0.01
            }
          ]
        }
      });
    });

    fireEvent.click(screen.getByTestId(`heatmap-cell-${todayKey}`));
    await waitFor(() => {
      expect(getLogsByDateSpy).toHaveBeenCalledWith(todayKey, expect.any(String), 100);
    });
    expect(logsCard.textContent).toContain("当日请求");
    expect(logsCard.textContent).not.toContain("0 条");
    expect(logsCard.textContent).not.toContain("当日暂无请求");

    // #517: 活跃设备会话为空时不显示「0 个活跃」和「暂无活跃登录刷新会话。」
    const sessionsSection = document.querySelector('[data-setting-anchor="account-sessions"]') as HTMLElement;
    expect(sessionsSection).toBeTruthy();
    expect(sessionsSection.textContent).toContain("活跃设备会话");
    expect(sessionsSection.textContent).not.toContain("0 个活跃");
    expect(sessionsSection.textContent).not.toContain("暂无活跃登录刷新会话");

    // 有活跃会话时仍正常展示数量与设备列表
    act(() => {
      useHarnessStore.setState({
        myAuthSessions: [
          {
            id: "sess-active-517",
            userId: "u-516",
            activeOrgId: "org-1",
            deviceLabel: "Workstation Chrome",
            userAgent: "Chrome/132",
            ipAddress: "127.0.0.1",
            createdAt: now,
            lastSeenAt: now,
            expiresAt: now
          }
        ]
      });
    });
    rerender(<AccountUsageSection mode="all" />);
    expect(sessionsSection.textContent).toContain("1 个活跃");
    expect(screen.getByTestId("auth-session-sess-active-517").textContent).toContain("Workstation Chrome");
  });

  it("Issue #492: 请求列表标题条数与实际截断行数一致，切换时间范围并支持与热力图单日联动恢复", async () => {
    const now = new Date().toISOString();
    const todayKey = now.slice(0, 10);
    const makeLog = (id: string, modelKey: string) => ({
      id,
      requestId: `req-${id}`,
      orgId: "org-1",
      userId: "u-492",
      workspaceId: "ws-1",
      providerId: "p-1",
      modelId: "m-1",
      providerType: "openai" as const,
      modelKey,
      billingSource: "org" as const,
      callSource: "interactive" as const,
      inputTokens: 100,
      outputTokens: 50,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 150,
      costUsd: 0.01,
      latencyMs: 80,
      httpStatus: 200,
      status: "ok" as const,
      createdAt: now
    });

    const initialLogs25 = Array.from({ length: 25 }, (_, idx) =>
      makeLog(`log-30d-${idx + 1}`, `gpt-30d-model-${idx + 1}`)
    );
    const todayLogs2 = [
      makeLog("log-today-1", "gpt-today-only-1"),
      makeLog("log-today-2", "gpt-today-only-2")
    ];
    const dayLogs3 = [
      makeLog("log-day-1", "gpt-heatmap-day-1"),
      makeLog("log-day-2", "gpt-heatmap-day-2"),
      makeLog("log-day-3", "gpt-heatmap-day-3")
    ];

    const getUsageSpy = vi
      .spyOn(ControlCenterClient.prototype, "getMyUsage")
      .mockResolvedValue({
        dashboard: {
          range: "today",
          from: now,
          to: now,
          totals: {
            requests: 2,
            inputTokens: 200,
            outputTokens: 100,
            totalTokens: 300,
            costUsd: 0.02,
            orgCostUsd: 0.02,
            personalByokCostUsd: 0,
            orgTokens: 300,
            personalByokTokens: 0
          },
          byUser: [],
          byModel: [
            {
              key: "openai:gpt-today-only-1",
              label: "GPT-Today",
              requests: 2,
              totalTokens: 300,
              costUsd: 0.02
            }
          ],
          byWorkspace: [],
          byDay: []
        },
        logs: todayLogs2
      });
    const getLogsByDateSpy = vi
      .spyOn(ControlCenterClient.prototype, "getMyUsageLogsByDate")
      .mockResolvedValue({ items: dayLogs3, total: dayLogs3.length });

    const ccClient = useHarnessStore.getState().controlCenterClient;
    ccClient.setTokens("jwt-492", "rt-492");

    useHarnessStore.setState({
      executionMode: "cloud",
      myUsageRange: "30d",
      currentUser: {
        id: "u-492",
        email: "u492@acme.dev",
        displayName: "U492",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      myQuotas: [],
      myUsageHeatmap: {
        timezone: "UTC",
        earliestDate: todayKey,
        days: [
          {
            date: todayKey,
            requests: 3,
            inputTokens: 300,
            outputTokens: 150,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 450,
            realTokens: 450,
            costUsd: 0.03
          }
        ]
      },
      myUsageDashboard: {
        range: "30d",
        from: now,
        to: now,
        totals: {
          requests: 25,
          inputTokens: 2500,
          outputTokens: 1250,
          totalTokens: 3750,
          costUsd: 0.25,
          orgCostUsd: 0.25,
          personalByokCostUsd: 0,
          orgTokens: 3750,
          personalByokTokens: 0
        },
        byUser: [],
        byModel: [
          {
            key: "openai:gpt-30d-old",
            label: "GPT-30D-Old",
            requests: 25,
            totalTokens: 3750,
            costUsd: 0.25
          }
        ],
        byWorkspace: [],
        byDay: []
      },
      myUsageLogs: initialLogs25
    });

    render(<AccountUsageSection mode="usage" />);

    // 1. 超过 20 条截断时，标题右侧显示「最近 20 条」且与表格实际行数严格一致
    const logsCard = screen.getByTestId("gateway-usage-logs-card");
    expect(screen.getByTestId("gateway-usage-logs-count").textContent).toBe("最近 20 条");
    expect(logsCard.querySelectorAll("tbody tr").length).toBe(20);

    // 2. 切换「今日」后同步更新模型表与请求列表，标题条数与行数均为 2
    fireEvent.click(screen.getByTestId("usage-range-today"));
    await waitFor(() => {
      expect(getUsageSpy).toHaveBeenCalledWith("today", expect.any(String));
      expect(screen.getByTestId("gateway-usage-logs-count").textContent).toBe("最近 2 条");
    });
    expect(logsCard.querySelectorAll("tbody tr").length).toBe(2);
    expect(screen.getByTestId("gateway-models-section").textContent).toContain("GPT-Today");
    expect(screen.getByTestId("gateway-models-section").textContent).not.toContain("GPT-30D-Old");
    expect(logsCard.textContent).not.toContain("gpt-30d-model-1");

    // 3. 点击热力图某一天展示「当日请求」与 3 条明细；清除后回到当前「今日」范围的 2 条请求
    fireEvent.click(screen.getByTestId(`heatmap-cell-${todayKey}`));
    await waitFor(() => {
      expect(getLogsByDateSpy).toHaveBeenCalledWith(todayKey, expect.any(String), 100);
      expect(screen.getByTestId("gateway-usage-logs-title").textContent).toContain("当日请求");
      expect(screen.getByTestId("gateway-usage-logs-count").textContent).toBe("3 条");
    });
    expect(logsCard.querySelectorAll("tbody tr").length).toBe(3);

    fireEvent.click(screen.getByTestId("clear-heatmap-date-btn"));
    expect(screen.getByTestId("gateway-usage-logs-title").textContent).toBe("请求列表");
    expect(screen.getByTestId("gateway-usage-logs-count").textContent).toBe("最近 2 条");
    expect(logsCard.querySelectorAll("tbody tr").length).toBe(2);
  });

  it("对话框底部模型选择按钮展开的菜单无滚动轴，并按视口自适应展示全部可选模型", async () => {
    const now = new Date().toISOString();
    const sess: SessionSummary = {
      id: "sess-adaptive-models",
      title: "Adaptive Model Drawer Session",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };

    const providers = [
      {
        id: "prov-openai",
        name: "OpenAI",
        type: "openai" as const,
        baseUrl: "https://api.openai.com/v1",
        enabled: true
      },
      {
        id: "prov-anthropic",
        name: "Anthropic",
        type: "anthropic" as const,
        baseUrl: "https://api.anthropic.com",
        enabled: true
      },
      {
        id: "prov-gemini",
        name: "Google Gemini",
        type: "google-genai" as const,
        baseUrl: "https://generativelanguage.googleapis.com",
        enabled: true
      }
    ];

    const models = providers.flatMap((prov) =>
      Array.from({ length: 6 }, (_, idx) => ({
        id: `${prov.id}::m-${idx + 1}`,
        providerId: prov.id,
        provider: prov.type,
        model: `${prov.type}-model-${idx + 1}`,
        label: `${prov.name} Model ${idx + 1}`,
        enabled: true,
        supportsVision: true,
        supportsReasoning: false,
        supportedReasoningEfforts: [],
        reasoningEffort: "low" as const,
        contextWindowTokens: 128_000,
        maxOutputTokens: 8_192,
        temperature: 0.2,
        fallbackModels: []
      }))
    );

    const settings: HarnessSettings = {
      activeModelId: models[0]!.id,
      providers,
      models,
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

    const callMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.updateMode") {
        return {
          ...sess,
          modelId: (params as { modelId?: string })?.modelId
        };
      }
      if (method === "settings.update") {
        return { ...settings, ...(params as Partial<HarnessSettings>) };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call: callMock,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      setActiveModel: REAL_SET_ACTIVE_MODEL,
      connected: true,
      authStatus: "unauthenticated",
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      settings,
      pendingAttachments: []
    });

    const origInnerHeight = window.innerHeight;
    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 460 });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });

    try {
      const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
      render(<WorkbenchLayout platformBridge={bridge} />);

      const modelTrigger = screen.getByLabelText("当前模型");
      vi.spyOn(modelTrigger, "getBoundingClientRect").mockReturnValue(
        new DOMRect(520, 420, 120, 20)
      );

      fireEvent.click(modelTrigger);
      const modelMenu = screen.getByRole("listbox", { name: "当前模型列表" });
      expect(modelMenu.getAttribute("data-menu-layout")).toBe("adaptive");
      expect(modelMenu.className).toContain("overflow-visible");
      expect(modelMenu.className).not.toContain("overflow-y-auto");
      expect(modelMenu.className).not.toContain("slim-scroll");
      expect(modelMenu.style.maxHeight).toBe("");
      expect(Number(modelMenu.getAttribute("data-menu-columns"))).toBeGreaterThanOrEqual(2);
      expect(within(modelMenu).getAllByRole("option")).toHaveLength(18);

      // 点击最后一个模型可正常切换并关闭菜单
      fireEvent.click(within(modelMenu).getByRole("option", { name: "Google Gemini Model 6" }));
      await waitFor(() => {
        expect(callMock).toHaveBeenCalledWith(
          "session.updateMode",
          expect.objectContaining({
            sessionId: sess.id,
            modelId: "prov-gemini::m-6"
          })
        );
      });
      expect(screen.queryByRole("listbox", { name: "当前模型列表" })).toBeNull();
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: origInnerHeight });
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origInnerWidth });
      useHarnessStore.setState({ init: REAL_INIT, setActiveModel: REAL_SET_ACTIVE_MODEL });
    }
  });
});
