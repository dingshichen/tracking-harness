// @vitest-environment happy-dom
/**
 * 中控台 Bot 详情与联网工具回归测试（Issue #627 #628）。
 * @author ding.shichen
 */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotDetailView } from "../components/BotDetailView.js";
import { AdminToastProvider } from "../components/AdminToast.js";
import { WebToolsView } from "../components/WebToolsView.js";
import { makeMockAdminClient } from "./helpers/admin-test-helpers.js";

afterEach(() => {
  cleanup();
});

describe("Admin BotDetailView & WebToolsView regressions (#627 #628)", () => {
  it("BotDetailView renders independent llmLogs pagination and static 0-alert metric (#627)", async () => {
    const now = "2026-12-20T12:00:00.000Z";
    const effects = Array.from({ length: 25 }, (_, i) => ({
      id: `eff-${i}`,
      kind: "send_im_message" as const,
      key: `key-${i}`,
      status: "failed" as const,
      attempts: 1,
      maxAttempts: 3,
      exhausted: false,
      dueAt: now,
      lastError: "boom",
      createdAt: now,
      updatedAt: now
    }));
    const llmLogs = Array.from({ length: 25 }, (_, i) => ({
      requestId: `req-${i}`,
      orgId: "org-1",
      userId: "u-1",
      workspaceId: "ws-1",
      modelKey: `model-${i}`,
      billingSource: "org_model" as const,
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      costUsd: 0.001,
      latencyMs: 120,
      httpStatus: 200,
      status: "ok" as const,
      createdAt: now
    }));

    const client = makeMockAdminClient({
      getBotRuntimeDetail: vi.fn(async () => ({
        profile: {
          id: "bot-627",
          orgId: "org-1",
          ownerUserId: "u-1",
          ownerDisplayName: "Admin",
          ownerEmail: "admin@example.com",
          ownerBotCount: 1,
          name: "测试助手",
          status: "active" as const,
          runtimeSpaceId: "ws-bot-1",
          createdAt: now,
          updatedAt: now
        },
        memoryContent: "",
        runtimeSpaceId: "ws-bot-1",
        dmSessionId: "dm-1",
        allowOwnerConnections: true,
        runtimeConfig: {
          enabledModelKeys: []
        },
        runtime: {
          botId: "bot-627",
          sandboxStatus: "running" as const,
          activeTicketCount: 0,
          workingTicketCount: 0,
          queuedTicketCount: 0,
          attentionTicketCount: 0,
          completedTicketCount: 0,
          errorTicketCount: 0,
          pendingEffectCount: 25,
          failedEffectCount: 0,
          droppedOutboxCount: 0,
          isWorking: false,
          lastActivityAt: now
        },
        tickets: [],
        deliverables: [],
        effects,
        outbox: [],
        decisions: [],
        bgJobs: [],
        routines: [],
        llmLogs,
        sandboxDiagnostics: {
          reachable: true,
          routers: [],
          workers: [],
          backgroundJobs: [],
          recentEvents: []
        }
      }) as any)
    });

    render(
      <AdminToastProvider>
        <BotDetailView
          client={client as any}
          botId="bot-627"
          initialBotName="测试助手"
          initialTab="ops"
          canWrite={true}
          onBack={() => {}}
          onBotMutated={() => {}}
          onBotDeleted={() => {}}
        />
      </AdminToastProvider>
    );

    await screen.findByTestId("bot-detail-hero");
    // 0 告警时渲染为纯静态 div，而非可点击 button
    const alertMetric = screen.getByTestId("bot-detail-alert-metric");
    expect(alertMetric.tagName.toLowerCase()).toBe("div");

    // 副作用队列与模型调用流水各自拥有唯一分页器 testId
    expect(screen.getAllByTestId("bot-effects-pagination")).toHaveLength(1);
    expect(screen.getAllByTestId("bot-llm-logs-pagination")).toHaveLength(1);
  });

  it("WebToolsView allows typing 15000 in timeout input without clamping and validates empty/range (#628)", async () => {
    const updateWebToolsConfig = vi.fn(async (patch: any) => ({
      enabled: true,
      searchEnabled: true,
      fetchEnabled: true,
      defaultSearchProviderId: null,
      defaultFetchProviderId: null,
      fallbackSearchProviderIds: [],
      fallbackFetchProviderIds: [],
      defaultSearchCount: 10,
      defaultLocalization: "",
      maxFetchContentChars: 40000,
      timeoutMs: patch.timeoutMs ?? 20000,
      allowDomainPatterns: [],
      denyDomainPatterns: []
    }));

    const client = makeMockAdminClient({
      updateWebToolsConfig,
      getWebToolUsage: vi.fn(async () => ({
        stats: {
          range: "7d" as const,
          totalRequests: 1,
          searchRequests: 0,
          fetchRequests: 1,
          successCount: 0,
          notFoundCount: 1,
          deniedCount: 0,
          errorCount: 0,
          successRate: 0,
          avgLatencyMs: 80,
          estimatedCostUsd: 0
        },
        logs: [
          {
            id: "log-1",
            requestId: "req-log-1",
            orgId: "org-1",
            userId: "u-1",
            workspaceId: "ws-1",
            userEmail: "alice@example.com",
            toolName: "web_fetch" as const,
            providerType: "deepseek" as const,
            queryOrDomain: "example.com",
            resultCount: 1,
            httpStatus: 404,
            estimatedCostUsd: 0,
            callSource: "interactive" as const,
            status: "not_found" as const,
            latencyMs: 80,
            createdAt: "2026-12-20T12:00:00.000Z"
          }
        ],
        total: 1
      }))
    });

    render(
      <AdminToastProvider>
        <WebToolsView client={client as any} canWrite={true} />
      </AdminToastProvider>
    );

    const toggleAdvancedBtn = await screen.findByRole("button", { name: /高级参数/ });
    fireEvent.click(toggleAdvancedBtn);

    const timeoutInput = screen.getByLabelText("请求超时（毫秒）") as HTMLInputElement;
    // 清空不应被回弹为 20000
    fireEvent.change(timeoutInput, { target: { value: "" } });
    expect(timeoutInput.value).toBe("");
    expect(screen.getByText(/请求超时（毫秒）不能为空/)).toBeTruthy();

    // 键入首位数字 1 不应被钳制为 2000
    fireEvent.change(timeoutInput, { target: { value: "1" } });
    expect(timeoutInput.value).toBe("1");

    // 完整键入 15000 后应允许正常保存
    fireEvent.change(timeoutInput, { target: { value: "15000" } });
    expect(timeoutInput.value).toBe("15000");

    const saveBtn = screen.getByRole("button", { name: /保存/ });
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(updateWebToolsConfig).toHaveBeenCalledWith(
        expect.objectContaining({ timeoutMs: 15000 })
      );
    });

    // 状态筛选下拉与表格徽章统一使用「网页不可达」口径
    const statusTrigger = screen.getByLabelText("按联网调用状态筛选");
    fireEvent.click(statusTrigger);
    const listbox = await screen.findByRole("listbox");
    expect(within(listbox).getByText("网页不可达")).toBeTruthy();
    expect(within(listbox).getByText("策略拦截")).toBeTruthy();
  });
});
