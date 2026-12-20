// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  AdminBotSummary,
  AdminBotsOverview,
  AuditLogRecord,
  CloudSessionSpaceRuntimeDetail,
  CloudSessionSpaceSummary,
  ControlModelSummary,
  ControlProviderSummary,
  OrgMemberSummary,
  SessionDetail
} from "@tracking-harness/protocol";
import {
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession,
  type AdminControlCenterClient
} from "../api/admin-client.js";
import { App } from "../App.js";
import {
  TablePagination,
  formatContextWindow
} from "../components/AdminPrimitives.js";
import { AdminToastProvider } from "../components/AdminToast.js";
import { AuditLogsView } from "../components/AuditLogsView.js";
import { BotsView } from "../components/BotsView.js";
import { MyProfileView } from "../components/MyProfileView.js";
import { MyResourcesView } from "../components/MyResourcesView.js";
import { MyUsageView } from "../components/MyUsageView.js";
import { ProvidersModelsView } from "../components/ProvidersModelsView.js";
import { QuotasUsageView } from "../components/QuotasUsageView.js";
import { RuntimeView } from "../components/RuntimeView.js";
import { UsersView } from "../components/UsersView.js";
import { WebToolsView } from "../components/WebToolsView.js";
import { WorkspacesView } from "../components/WorkspacesView.js";
import {
  formatAdminBotHealthIssueLabel,
  formatAuditActionLabel,
  formatBusyReasonLabel
} from "../utils/labels.js";
import {
  makeMockAdminClient,
  makeOrg,
  makeTokens,
  now,
  registerAdminCleanup,
  selectCustomSelectOption
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

/**
 * 中控管理台全面 UX 重构与一致性治理回归测试（#560 ~ #569）。
 * @author ding.shichen
 */
describe("apps/admin UX redesign & consistency governance (#560-#569)", () => {
  it("hides single-page pagination, formats 1M context window, and translates raw enums safely (#561 #563 #568 #569)", () => {
    expect(formatContextWindow(1_000_000)).toBe("1M");
    expect(formatContextWindow(1_500_000)).toBe("1.5M");
    expect(formatContextWindow(200_000)).toBe("200K");
    expect(formatContextWindow(128_000)).toBe("128K");
    expect(formatContextWindow(0)).toBe("—");

    expect(formatAdminBotHealthIssueLabel("sandbox_unreachable")).toBe("沙箱不可达");
    expect(formatAdminBotHealthIssueLabel("unknown_code_xyz")).toBe("运行异常");
    expect(formatBusyReasonLabel("llm_stream")).toBe("模型生成中");
    expect(formatBusyReasonLabel("terminal_active")).toBe("终端活跃");
    expect(formatBusyReasonLabel("custom_raw_state")).toBe("任务处理中");
    expect(formatAuditActionLabel("organization.policy.update")).toBe("更新组织安全策略");
    expect(formatAuditActionLabel("admin.providers.delete")).toBe("删除组织供应商");

    // 单页分页器自动隐藏
    const { rerender } = render(
      <TablePagination
        testId="single-page-pg"
        page={1}
        pageSize={20}
        total={3}
        itemCount={3}
        onPageChange={() => {}}
      />
    );
    expect(screen.queryByTestId("single-page-pg")).toBeNull();

    // 多页分页器正常展示
    rerender(
      <TablePagination
        testId="single-page-pg"
        page={1}
        pageSize={20}
        total={25}
        itemCount={20}
        onPageChange={() => {}}
      />
    );
    expect(screen.getByTestId("single-page-pg").textContent).toContain("1 / 2");
  });

  it("supports full-header provider toggle, action stopPropagation, 1M formatting, and deduped model rows (#560)", async () => {
    const provider: ControlProviderSummary = {
      id: "prov-560",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      name: "Anthropic 主线路",
      type: "anthropic",
      baseUrl: "https://api.anthropic.com",
      apiKeyMasked: "sk-ant****5600",
      hasApiKey: true,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    const model: ControlModelSummary = {
      id: "mod-560",
      orgId: "org-1",
      providerId: "prov-560",
      providerName: "Anthropic 主线路",
      providerType: "anthropic",
      scope: "org",
      modelKey: "claude-sonnet-4-6-very-long-model-identifier-for-alignment",
      label: "Claude Sonnet 4.6",
      enabled: true,
      supportsVision: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high"],
      reasoningEffort: "high",
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 64_000,
      temperature: 0.2,
      fallbackModelIds: [],
      inputPricePerMtok: 3,
      outputPricePerMtok: 15,
      currency: "USD",
      visibility: "org_all",
      createdAt: now,
      updatedAt: now
    };
    const checkSpy = vi.fn(async () => ({ ok: true, latencyMs: 88 }));
    const client = makeMockAdminClient({
      listProviders: vi.fn(async () => [provider]),
      listModels: vi.fn(async () => [model]),
      checkProvider: checkSpy
    });

    render(
      <AdminToastProvider>
        <ProvidersModelsView client={client} canWrite />
      </AdminToastProvider>
    );

    const botCard = await screen.findByTestId("admin-bot-model-card");
    expect(within(botCard).queryByText(/并发上限：/)).toBeNull();
    expect(within(botCard).queryByText(/调度：跟随执行模型/)).toBeNull();

    const modelRow = await screen.findByTestId("admin-model-row-mod-560");
    expect(modelRow.textContent).toContain("1M 上下文 / 64K 输出");
    expect(modelRow.textContent).not.toContain("1000K");
    expect(modelRow.textContent).not.toContain("可见性：");
    expect(within(modelRow).queryByText("已启用")).toBeNull();

    // 点击右侧「测速」按钮不误触折叠
    const card = screen.getByTestId("admin-provider-card-prov-560");
    fireEvent.click(within(card).getByRole("button", { name: "测速" }));
    await waitFor(() => expect(checkSpy).toHaveBeenCalledWith("prov-560"));
    expect(screen.getByTestId("admin-model-row-mod-560")).toBeTruthy();

    // 点击整条供应商头部可折叠与展开
    const headerBtn = screen.getByTestId("admin-provider-header-prov-560");
    expect(headerBtn.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(headerBtn);
    expect(headerBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("admin-model-row-mod-560")).toBeNull();
    fireEvent.click(headerBtn);
    expect(headerBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("admin-model-row-mod-560")).toBeTruthy();
  });

  it("highlights active KPI filters with reset toggle and translates sandbox_unreachable in BotsView (#561)", async () => {
    const overview: AdminBotsOverview = {
      totalBots: 2,
      activeBots: 2,
      disabledBots: 0,
      workingBots: 1,
      errorBots: 1,
      offlineBots: 0,
      runningTickets: 1,
      queuedTickets: 0,
      attentionTickets: 1,
      errorTickets: 0,
      failedEffects: 0,
      pendingEffects: 0
    };
    const errBot = {
      id: "bot-561",
      orgId: "org-1",
      name: "故障检测 Bot",
      avatar: { kind: "preset" as const, presetId: "bot" as const, color: "slate" as const },
      ownerUserId: "u-1",
      ownerDisplayName: "Alice",
      ownerEmail: "alice@acme.dev",
      ownerBotCount: 2,
      status: "active" as const,
      healthIssue: "sandbox_unreachable" as unknown as "error",
      createdAt: now,
      updatedAt: now
    } satisfies AdminBotSummary;

    const listBotsSpy = vi.fn(async () => ({ items: [errBot], total: 1 }));
    const client = makeMockAdminClient({
      getBotsOverview: vi.fn(async () => overview),
      listBots: listBotsSpy as AdminControlCenterClient["listBots"]
    });

    render(
      <AdminToastProvider>
        <BotsView client={client} canWrite />
      </AdminToastProvider>
    );

    const row = await screen.findByTestId("admin-bot-row-bot-561");
    expect(row.textContent).toContain("沙箱不可达");
    expect(row.textContent).not.toContain("sandbox_unreachable");

    const workingCard = screen.getByTestId("bots-kpi-card-working");
    expect(workingCard.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(workingCard);
    expect(workingCard.getAttribute("aria-pressed")).toBe("true");
    expect(workingCard.getAttribute("data-active")).toBe("true");

    // 再次点击复位
    fireEvent.click(workingCard);
    expect(workingCard.getAttribute("aria-pressed")).toBe("false");
  });

  it("removes dual running badges, raw busy enums, and slot jargon while adding search/filters in WorkspacesView (#563)", async () => {
    const spaces: CloudSessionSpaceSummary[] = [
      {
        sessionId: "sess-563-1",
        orgId: "org-1",
        ownerUserId: "u-1",
        ownerDisplayName: "张工",
        ownerEmail: "zhang@acme.dev",
        title: "核心推理任务空间",
        sessionStatus: "running",
        spaceId: "csp-1",
        spaceStatus: "running",
        sandboxImage: "tracking-harness/sandbox:v2",
        upgradeState: "pending",
        busyReasons: ["llm_stream", "terminal_active"],
        lastActiveAt: now,
        createdAt: now,
        updatedAt: now
      },
      {
        sessionId: "sess-563-2",
        orgId: "org-1",
        ownerUserId: "u-2",
        ownerDisplayName: "李工",
        ownerEmail: "li@acme.dev",
        title: "文档归档空间",
        sessionStatus: "idle",
        spaceId: "csp-2",
        spaceStatus: "stopped",
        sandboxImage: "tracking-harness/sandbox:v2",
        upgradeState: "current",
        busyReasons: [],
        lastActiveAt: now,
        createdAt: now,
        updatedAt: now
      }
    ];

    const client = makeMockAdminClient({
      listSessionSpaces: vi.fn(async () => spaces),
      getSandboxRolloutStatus: vi.fn(async () => ({
        rollout: {
          targetImage: "tracking-harness/sandbox:v2",
          targetImageId: "sha256:abcdef1234567890",
          totalSpaces: 2,
          currentCount: 1,
          upgradedCount: 0,
          pendingBusyCount: 1,
          upgradingCount: 0,
          stoppedOutdatedCount: 0,
          botSpacesOutdatedCount: 0,
          failedCount: 0
        },
        controlPlane: {
          instanceId: "cp-blue-1",
          slot: "blue",
          state: "ready" as const,
          schedulerLeader: true,
          sandboxUpgraderLeader: true,
          inFlightHttp: 0,
          inFlightLlmStreams: 2,
          inFlightWebTools: 0,
          inFlightBotRuns: 1,
          inFlightRoutineTriggers: 0,
          activeWsConnections: 0,
          activeSseConnections: 0,
          activeTerminalConnections: 0,
          activeVncConnections: 0,
          canStopSafely: false,
          startedAt: now,
          drainingSince: null
        }
      }))
    });

    render(
      <AdminToastProvider>
        <WorkspacesView client={client} canWrite onInspectRuntime={() => {}} />
      </AdminToastProvider>
    );

    const row1 = await screen.findByTestId("admin-workspace-row-sess-563-1");
    // 仅出现一个「运行中」状态标签，不裸露 llm_stream / terminal_active
    expect(within(row1).getAllByText("运行中")).toHaveLength(1);
    expect(row1.textContent).toContain("模型生成中");
    expect(row1.textContent).toContain("终端活跃");
    expect(row1.textContent).not.toContain("llm_stream");
    expect(row1.textContent).not.toContain("terminal_active");

    // 顶部镜像条无「槽位：blue」且支持点击胶囊筛选
    const rolloutBar = await screen.findByTestId("admin-rollout-summary");
    expect(rolloutBar.textContent).not.toContain("槽位");
    fireEvent.click(screen.getByTestId("rollout-filter-pending"));
    expect(screen.getByTestId("admin-workspace-row-sess-563-1")).toBeTruthy();
    expect(screen.queryByTestId("admin-workspace-row-sess-563-2")).toBeNull();
    fireEvent.click(screen.getByTestId("rollout-filter-pending"));
    expect(screen.getByTestId("admin-workspace-row-sess-563-2")).toBeTruthy();

    // 关键字搜索筛选（提交「查询」后生效，未提交草稿不静默过滤）
    const searchInput = screen.getByLabelText("搜索会话空间标题或成员");
    fireEvent.change(searchInput, { target: { value: "文档归档" } });
    expect(screen.getByTestId("admin-workspace-row-sess-563-1")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    expect(screen.queryByTestId("admin-workspace-row-sess-563-1")).toBeNull();
    expect(screen.getByTestId("admin-workspace-row-sess-563-2")).toBeTruthy();
  });

  it("synchronizes QuotasUsageView range to usage logs and displays friendly model names (#564)", async () => {
    const listUsageLogsSpy = vi.fn(async () => ({
      items: [
        {
          id: "ul-564",
          requestId: "req-564",
          orgId: "org-1",
          userId: "u-1",
          userEmail: "alice@acme.dev",
          workspaceId: "ws-1",
          providerId: "p-1",
          modelId: "m-1",
          providerType: "openai" as const,
          modelKey: "gpt-4o-2026-prod",
          billingSource: "org" as const,
          callSource: "interactive" as const,
          inputTokens: 100,
          outputTokens: 50,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 150,
          costUsd: 0.01,
          latencyMs: 220,
          httpStatus: 200,
          status: "ok" as const,
          errorCode: null,
          createdAt: now
        }
      ],
      total: 1
    }));
    const client = makeMockAdminClient({
      listUsageLogs: listUsageLogsSpy as AdminControlCenterClient["listUsageLogs"],
      listModels: vi.fn(async () => [
        {
          id: "m-1",
          orgId: "org-1",
          providerId: "p-1",
          providerName: "OpenAI",
          providerType: "openai" as const,
          scope: "org" as const,
          modelKey: "gpt-4o-2026-prod",
          label: "GPT-4o 旗舰版",
          enabled: true,
          supportsVision: true,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "medium" as const,
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          temperature: 0.2,
          fallbackModelIds: [],
          inputPricePerMtok: 2.5,
          outputPricePerMtok: 10,
          currency: "USD",
          visibility: "org_all" as const,
          createdAt: now,
          updatedAt: now
        }
      ])
    });

    render(
      <AdminToastProvider>
        <QuotasUsageView client={client} canWrite orgId="org-1" orgName="Acme" />
      </AdminToastProvider>
    );

    const view = await screen.findByTestId("admin-quotas-usage-view");
    expect(view.textContent).not.toContain("支持针对组织、成员、模型设置每日或每月费用及 Token 上限");
    expect(await within(view).findByText("GPT-4o 旗舰版")).toBeTruthy();

    fireEvent.click(within(screen.getByTestId("quotas-range-segmented")).getByRole("button", { name: "今日" }));
    await waitFor(() => {
      expect(listUsageLogsSpy).toHaveBeenLastCalledWith(expect.objectContaining({ range: "today" }));
    });
  });

  it("opens create-user and online-sessions in AdminModal and distinguishes clickable vs zero bot count (#565)", async () => {
    const members: OrgMemberSummary[] = [
      {
        id: "mem-1",
        orgId: "org-1",
        userId: "u-has-bots",
        email: "hasbots@acme.dev",
        displayName: "有Bot成员",
        orgRole: "member",
        platformRole: "user",
        userStatus: "active",
        memberStatus: "active",
        botCount: 2,
        activeBotCount: 2,
        createdAt: now
      },
      {
        id: "mem-2",
        orgId: "org-1",
        userId: "u-zero-bots",
        email: "nobots@acme.dev",
        displayName: "无Bot成员",
        orgRole: "member",
        platformRole: "user",
        userStatus: "active",
        memberStatus: "active",
        botCount: 0,
        activeBotCount: 0,
        createdAt: now
      }
    ];
    const inspectBotsSpy = vi.fn();
    const client = makeMockAdminClient({
      listUsers: vi.fn(async () => ({ items: members, total: 2 })) as unknown as AdminControlCenterClient["listUsers"],
      listUserSessions: vi.fn(async () => ({ items: [], total: 0 })) as unknown as AdminControlCenterClient["listUserSessions"]
    });

    render(
      <AdminToastProvider>
        <UsersView client={client} canWrite onInspectUserBots={inspectBotsSpy} />
      </AdminToastProvider>
    );

    const clickableCount = await screen.findByTestId("user-bot-count-u-has-bots");
    expect(clickableCount.tagName).toBe("BUTTON");
    fireEvent.click(clickableCount);
    expect(inspectBotsSpy).toHaveBeenCalledTimes(1);

    const zeroCount = screen.getByTestId("user-bot-count-u-zero-bots");
    expect(zeroCount.tagName).toBe("SPAN");
    expect(zeroCount.textContent).toBe("—");

    // 新建用户使用 AdminModal 且支持 Esc 关闭
    fireEvent.click(screen.getByRole("button", { name: "新建用户" }));
    expect(screen.getByTestId("admin-create-user-modal")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("admin-create-user-modal")).toBeNull());

    // 在线会话使用 AdminModal 且支持 Esc 关闭
    fireEvent.click(within(screen.getByTestId("admin-user-row-u-has-bots")).getByRole("button", { name: "在线会话" }));
    expect(await screen.findByTestId("admin-user-sessions-modal")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("admin-user-sessions-modal")).toBeNull());
  });

  it("opens structured replay modal with category filter and full payload expansion in RuntimeView (#567)", async () => {
    const longPayload = "X".repeat(320);
    const space: CloudSessionSpaceSummary = {
      sessionId: "sess-567",
      orgId: "org-1",
      ownerUserId: "u-1",
      ownerDisplayName: "王工",
      ownerEmail: "wang@acme.dev",
      title: "排障演示空间",
      sessionStatus: "idle",
      spaceId: "csp-567",
      spaceStatus: "running",
      sandboxImage: "local-process",
      lastActiveAt: now,
      createdAt: now,
      updatedAt: now
    };
    const runtimeDetail: CloudSessionSpaceRuntimeDetail = {
      space,
      health: { ok: true, mode: "local", vncAvailable: false },
      sessions: [
        {
          id: "sess-567",
          title: "排障演示会话",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/workspace",
          lastSeq: 2,
          isArchived: false,
          createdAt: now,
          updatedAt: now
        }
      ],
      storageStats: {
        workspaceBytes: 1024,
        dataBytes: 1024,
        dbBytes: 1024,
        browserProfileBytes: 0,
        memoriesBytes: 0,
        skillsBytes: 0,
        fileCount: 1,
        dbPath: ".tracking-harness/harness.db",
        collectedAt: now
      },
      routines: [
        {
          id: "rtn-stopped",
          name: "周末依赖安全扫描",
          prompt: "Scan deps",
          scheduleCron: "0 3 * * 0",
          webhookEnabled: false,
          enabled: false,
          workspaceId: "sess-567",
          lastStatus: "idle"
        }
      ]
    };
    const sessionDetail: SessionDetail = {
      session: runtimeDetail.sessions[0]!,
      todos: [],
      diffs: [],
      artifacts: [],
      events: [
        {
          seq: 1,
          sessionId: "sess-567",
          runId: "run-567-1",
          timestamp: now,
          event: { type: "message", content: longPayload } as unknown as SessionDetail["events"][number]["event"]
        },
        {
          seq: 2,
          sessionId: "sess-567",
          runId: "run-567-1",
          timestamp: now,
          event: { type: "tool_call", toolName: "web_search" } as unknown as SessionDetail["events"][number]["event"]
        }
      ]
    };

    const client = makeMockAdminClient({
      listSessionSpaces: vi.fn(async () => [space]),
      getSessionSpaceRuntimeDetail: vi.fn(async () => runtimeDetail),
      inspectCloudSessionDetail: vi.fn(async () => sessionDetail)
    });

    render(
      <AdminToastProvider>
        <RuntimeView client={client} canWrite />
      </AdminToastProvider>
    );

    const stoppedRoutine = await screen.findByTestId("admin-routine-item-rtn-stopped");
    expect(stoppedRoutine.textContent).not.toContain("Webhook 未启用");
    expect(stoppedRoutine.className).toContain("opacity-65");
    // 停用态 Cron 不应是 accent 高亮徽章
    expect(stoppedRoutine.querySelector('[data-status-tone="accent"]')).toBeNull();

    // 打开结构化回放弹窗，筛选并展开完整未截断负载
    fireEvent.click(screen.getByRole("button", { name: "查看消息 (2)" }));
    const modal = await screen.findByTestId("runtime-session-replay-modal");
    fireEvent.click(within(modal).getByRole("button", { name: "工具调用" }));
    expect(within(modal).queryByTestId("runtime-replay-event-1")).toBeNull();
    expect(within(modal).getByTestId("runtime-replay-event-2")).toBeTruthy();

    fireEvent.click(within(modal).getByRole("button", { name: "对话消息" }));
    const msgItem = within(modal).getByTestId("runtime-replay-event-1");
    fireEvent.click(within(msgItem).getByRole("button"));
    const payload = within(msgItem).getByTestId("runtime-replay-event-payload-1");
    expect(payload.textContent).toContain(longPayload);
  });

  it("humanizes AuditLogsView actions, filters by category, and renders structured detail with top refresh button (#568)", async () => {
    const sampleLog: AuditLogRecord = {
      id: "aud-568",
      orgId: "org-1",
      actorUserId: "u-1",
      actorEmail: "admin@acme.dev",
      action: "organization.policy.update",
      targetType: "organization",
      targetId: "org-1",
      sourceIp: "127.0.0.1",
      result: "success",
      detailJson: { changedFields: ["botModelId", "deniedTools"] },
      createdAt: now
    };
    const listAuditLogsSpy = vi.fn(async () => ({ items: [sampleLog], total: 1 }));
    const client = makeMockAdminClient({
      listAuditLogs: listAuditLogsSpy
    });

    render(<AuditLogsView client={client} />);

    const view = await screen.findByTestId("admin-audit-logs-view");
    expect(within(view).getByRole("button", { name: "刷新" })).toBeTruthy();
    expect(within(view).getByText("更新组织安全策略")).toBeTruthy();

    const toggleBtn = within(view).getByTestId("audit-detail-toggle-aud-568");
    expect(toggleBtn.textContent).toContain("2 项字段变更");
    expect(toggleBtn.textContent).not.toContain('{"changedFields"');

    // 按动作分类筛选发送 actionPrefixes
    selectCustomSelectOption(within(view).getByTestId("audit-category-filter"), "policy");
    await waitFor(() => {
      expect(listAuditLogsSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          actionPrefixes: ["org.", "organization.", "mcp_catalog.", "mcp_oauth."]
        })
      );
    });
  });

  it("removes duplicate profile email/checkbox, improves personal usage/resources, and supports sidebar org switching (#569)", async () => {
    const tokens = makeTokens("org_admin");
    tokens.organizations = [
      { orgId: "org-1", orgSlug: "acme", orgName: "Acme Corp", role: "org_admin" },
      { orgId: "org-2", orgSlug: "beta", orgName: "Beta Lab", role: "member" }
    ];
    const refreshSpy = vi.fn(async (_rt: string, orgId?: string) => {
      if (orgId === "org-2") {
        return {
          ...tokens,
          activeOrg: { ...makeOrg(), id: "org-2", name: "Beta Lab", slug: "beta" },
          orgRole: "member" as const
        };
      }
      return tokens;
    });
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-multi-org-569"
    });
    const appClient = makeMockAdminClient({
      refreshWithToken: refreshSpy
    });
    render(<App initialClient={appClient} />);
    const brandBtn = await screen.findByTestId("admin-sidebar-brand");
    expect(brandBtn.tagName).toBe("BUTTON");
    fireEvent.click(brandBtn);
    fireEvent.click(await screen.findByTestId("sidebar-org-option-org-2"));
    await waitFor(() => {
      expect(refreshSpy).toHaveBeenCalledWith(tokens.refreshToken, "org-2");
    });
    cleanup();

    // MyProfileView 无禁用邮箱输入框、无原生 checkbox
    const profileClient = makeMockAdminClient({
      listMySessions: vi.fn(async () => ({ items: [], total: 0 })) as unknown as AdminControlCenterClient["listMySessions"]
    });
    const profileView = render(
      <AdminToastProvider>
        <MyProfileView
          client={profileClient}
          user={tokens.user}
          activeOrg={tokens.activeOrg}
          orgRole="org_admin"
          organizations={tokens.organizations}
          onUserUpdated={() => {}}
          onSwitchOrganization={async () => {}}
        />
      </AdminToastProvider>
    );
    expect(profileView.container.querySelector("#my-profile-email")).toBeNull();
    expect(profileView.container.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    expect(screen.getByRole("switch", { name: "修改后强制下线其他所有登录设备" })).toBeTruthy();
    profileView.unmount();

    // MyUsageView 无 BYOK 消费时组织支出副行展示单次均耗/均价而不重复总 Token
    const usageClient = makeMockAdminClient({
      getMyUsage: vi.fn(async () => ({
        dashboard: {
          range: "30d" as const,
          from: now,
          to: now,
          totals: {
            requests: 4,
            inputTokens: 8000,
            outputTokens: 2000,
            totalTokens: 10000,
            costUsd: 0.4,
            orgTokens: 10000,
            orgCostUsd: 0.4,
            personalByokTokens: 0,
            personalByokCostUsd: 0
          },
          byUser: [],
          byModel: [],
          byWorkspace: [],
          byDay: []
        },
        logs: []
      })),
      getMyQuotas: vi.fn(async () => [])
    });
    const usageView = render(<MyUsageView client={usageClient} />);
    await screen.findByTestId("my-usage-range-segmented");
    expect(usageView.container.textContent).toContain("均耗 2.5K");
    expect(usageView.container.textContent).toContain("$0.10 / 次");
    usageView.unmount();

    // MyResourcesView 1M 格式化与合并默认权限模式标签
    const resClient = makeMockAdminClient({
      getMyCatalog: vi.fn(async () => ({
        models: [
          {
            id: "m-1m",
            orgId: "org-1",
            providerId: "p-1",
            providerName: "Google Gemini",
            providerType: "google-genai" as const,
            scope: "org" as const,
            modelKey: "gemini-2.5-pro",
            label: "Gemini 2.5 Pro",
            enabled: true,
            supportsVision: true,
            supportsReasoning: true,
            supportedReasoningEfforts: ["high" as const],
            reasoningEffort: "high" as const,
            contextWindowTokens: 1_000_000,
            maxOutputTokens: 65_536,
            temperature: 0.2,
            fallbackModelIds: [],
            inputPricePerMtok: 1.25,
            outputPricePerMtok: 10,
            currency: "USD",
            visibility: "org_all" as const,
            createdAt: now,
            updatedAt: now
          }
        ],
        policy: {
          defaultPermissionMode: "auto" as const,
          allowedPermissionModes: ["auto", "manual"] as Array<"auto" | "manual">,
          deniedTools: [],
          systemInstructionsPrefix: ""
        },
        orgMcpCatalog: [],
        webToolsEnabled: false
      }))
    });
    const resView = render(<MyResourcesView client={resClient} />);
    await screen.findByText("Gemini 2.5 Pro");
    expect(resView.container.textContent).toContain("1M");
    expect(resView.container.textContent).not.toContain("1000K");
    expect(screen.getByText("自动（默认）")).toBeTruthy();
    expect(screen.queryByText("默认权限模式")).toBeNull();
    resView.unmount();

    // WebToolsView 页头统一纯文字标题与无内嵌 StatCard
    const wtClient = makeMockAdminClient();
    const wtView = render(
      <AdminToastProvider>
        <WebToolsView client={wtClient} canWrite />
      </AdminToastProvider>
    );
    const heading = await screen.findByRole("heading", { level: 1, name: "联网工具" });
    expect(heading.className).toContain("font-editorial");
    expect(heading.querySelector("svg")).toBeNull();
    expect(screen.getByTestId("web-tools-stats-strip")).toBeTruthy();
    wtView.unmount();
  });
});
