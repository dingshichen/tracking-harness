// @vitest-environment happy-dom
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  HarnessSettings,
  ModelCatalogEntry,
  SessionSummary,
  TraceRunSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import {
  appendReasoningToSegments,
  appendReasoningToSegmentsInPlace,
  appendTextToSegments,
  appendTextToSegmentsInPlace,
  appendToolToSegments,
  finalizeSegmentsOnComplete,
  upsertTodoSegmentInMessages
} from "../store/helpers/message-segment-reducers.js";
import { useHarnessStore, type UiChatMessage } from "../store/useHarnessStore.js";
import { registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

/**
 * 工作台前端回归测试：
 * - #625: 插入待办清单后复用 segmentIndex 不产生重复 seg_act_0 Key，零 React 重复 key 报错且追踪耗时仅挂载最后一条可见过程栏
 * - #626: 工作台 loadModelCatalog 分页拉齐消除 500 硬截断；桌面统一模式云端态本地同步保持数据源一致
 * @author ding.shichen
 */

registerUiWorkbenchHooks();

const REAL_LOAD_MODEL_CATALOG = useHarnessStore.getState().loadModelCatalog;
const REAL_SYNC_MODEL_CATALOG = useHarnessStore.getState().syncModelCatalog;

function makeCatalogEntry(index: number, vendor = "vendor"): ModelCatalogEntry {
  return {
    id: `${vendor}/model-${index}`,
    vendor,
    vendorName: vendor.toUpperCase(),
    modelKey: `model-${index}`,
    name: `Model ${index}`,
    aliases: [],
    suggestedProviderTypes: ["openai"],
    supportsVision: false,
    inputModalities: ["text"],
    outputModalities: ["text"],
    contextWindowTokens: 128_000,
    maxOutputTokens: 16_384,
    supportsReasoning: false,
    supportedReasoningEfforts: [],
    inputPricePerMtok: 0,
    outputPricePerMtok: 0,
    source: "merged",
    updatedAt: "2026-12-21T00:00:00.000Z"
  };
}

describe("packages/ui regressions (#625, #626)", () => {
  it("allocates unique segment IDs after todo insertion across live and replay paths and renders trace duration only once (#625)", async () => {
    const t0 = "2026-12-21T10:00:00.000Z";
    const t1 = "2026-12-21T10:00:01.000Z";
    const t2 = "2026-12-21T10:00:02.000Z";
    const t3 = "2026-12-21T10:00:04.000Z";

    // 1. 实时流路径：思考(segIndex=0) -> 插入待办清单 -> 再次思考/工具(segIndex=0) -> 正文(segIndex=0)
    let liveSegs = appendReasoningToSegments(undefined, "先分析架构需求。", t0, 0);
    const liveMsg: UiChatMessage = {
      id: "msg-ast-625",
      role: "assistant",
      runId: "run-625",
      text: "已完成规划并输出结论。",
      reasoning: "先分析架构需求。\n\n继续验证实现细节。",
      toolCalls: [],
      diffs: [],
      artifacts: [],
      segments: liveSegs,
      createdAt: t0,
      isStreaming: false
    };
    const afterTodoMsgs = upsertTodoSegmentInMessages([liveMsg], [
      { id: "todo-1", content: "梳理架构边界", status: "in_progress" }
    ], { timestamp: t1, seq: 10, runId: "run-625" });

    let segmentsAfterTodo = afterTodoMsgs[0]!.segments!;
    segmentsAfterTodo = appendReasoningToSegments(segmentsAfterTodo, "继续验证实现细节。", t2, 0);
    segmentsAfterTodo = appendTextToSegments(segmentsAfterTodo, "已完成规划并输出结论。", t3, 0);
    segmentsAfterTodo = finalizeSegmentsOnComplete(
      segmentsAfterTodo,
      "已完成规划并输出结论。",
      undefined,
      t0,
      t3
    );

    const liveIds = segmentsAfterTodo.map((s) => s.id);
    expect(new Set(liveIds).size).toBe(liveIds.length);
    const liveActIds = segmentsAfterTodo.filter((s) => s.kind === "activity").map((s) => s.id);
    expect(liveActIds).toEqual(["seg_act_0", "seg_act_0_2"]);

    // 2. 历史回放原地路径：同样生成唯一分段 ID
    let replaySegs = appendReasoningToSegmentsInPlace(undefined, "历史第一段思考", t0, 0);
    replaySegs.push({
      id: "seg_todo_5_1",
      kind: "todo",
      items: [{ id: "todo-r1", content: "执行检查", status: "completed" }],
      updatedAt: t1
    });
    replaySegs = appendReasoningToSegmentsInPlace(replaySegs, "历史第二段思考", t2, 0);
    replaySegs = appendTextToSegmentsInPlace(replaySegs, "第一段正文", t2, 0);
    replaySegs = appendToolToSegments(replaySegs, "tc-replay-1", t3, 0);
    replaySegs = appendTextToSegmentsInPlace(replaySegs, "第二段正文", t3, 0);
    const replayIds = replaySegs.map((s) => s.id);
    expect(new Set(replayIds).size).toBe(replayIds.length);
    expect(replaySegs.filter((s) => s.kind === "activity").map((s) => s.id)).toEqual([
      "seg_act_0",
      "seg_act_0_2",
      "seg_act_0_3"
    ]);
    expect(replaySegs.filter((s) => s.kind === "text").map((s) => s.id)).toEqual([
      "seg_txt_0",
      "seg_txt_0_2"
    ]);

    // 3. 完整渲染工作台验证：0 次 React 重复 key console.error，追踪耗时仅在最后一条可见过程栏出现 1 次
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const settings: HarnessSettings = {
        activeModelId: "mock-model",
        providers: [],
        models: [
          {
            id: "mock-model",
            provider: "mock",
            model: "mock-agent",
            label: "Mock Agent",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4_096,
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
        activeGatewayId: "local-daemon",
        gateways: []
      };
      const session: SessionSummary = {
        id: "sess-625",
        title: "待办分段回归",
        kind: "direct",
        workspaceRoot: "/workspace",
        status: "idle",
        modelId: "mock-model",
        permissionMode: "auto",
        createdAt: t0,
        updatedAt: t3,
        lastSeq: 20
      };
      const traceRun: TraceRunSummary = {
        runId: "run-625",
        sessionId: "sess-625",
        traceLevel: "summary",
        status: "completed",
        userPromptPreview: "Plan architecture review",
        startedAt: t0,
        completedAt: t3,
        totalDurationMs: 4_930,
        activeDurationMs: 4_930,
        waitDurationMs: 0,
        llmCallCount: 2,
        llmDurationMs: 4_930,
        toolCallCount: 1,
        toolDurationMs: 0,
        payloadBytes: 0
      };

      const finalMsg: UiChatMessage = {
        ...liveMsg,
        segments: segmentsAfterTodo
      };

      useHarnessStore.setState({
        client: {
          call: vi.fn(async () => ({})),
          subscribe: vi.fn(() => () => {}),
          uploadFile: vi.fn(),
          getBaseUrl: () => "http://127.0.0.1:14310"
        } as never,
        init: vi.fn(async () => {}),
        connected: true,
        authStatus: "unauthenticated",
        sessions: [session],
        activeSessionId: session.id,
        activeSessionStatus: "idle",
        settings,
        messages: [
          {
            id: "msg-usr-625",
            role: "user",
            text: "Plan architecture review",
            toolCalls: [],
            diffs: [],
            artifacts: [],
            createdAt: t0
          },
          finalMsg
        ],
        traceRuns: [traceRun],
        viewDensity: "normal"
      });

      const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
      render(<WorkbenchLayout platformBridge={bridge} />);

      const activityBars = await screen.findAllByTestId("agent-activity-bar");
      expect(activityBars).toHaveLength(2);

      // 追踪耗时按钮仅渲染 1 次，且挂载在第二条（最后一条）过程栏上
      const traceTriggers = screen.getAllByTestId("msg-trace-summary");
      expect(traceTriggers).toHaveLength(1);
      expect(activityBars[0]!.querySelector('[data-testid="msg-trace-summary"]')).toBeNull();
      expect(activityBars[1]!.querySelector('[data-testid="msg-trace-summary"]')).toBeTruthy();

      // 折叠/展开第一条过程栏不影响第二条过程栏
      const firstToggle = activityBars[0]!.querySelector('button[aria-expanded]') as HTMLButtonElement;
      const secondToggle = activityBars[1]!.querySelector('button[aria-expanded]') as HTMLButtonElement;
      expect(firstToggle.getAttribute("aria-expanded")).toBe("false");
      expect(secondToggle.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(firstToggle);
      await waitFor(() => {
        expect(firstToggle.getAttribute("aria-expanded")).toBe("true");
        expect(secondToggle.getAttribute("aria-expanded")).toBe("false");
      });

      // 零 React duplicate key console.error
      const duplicateKeyErrors = errorSpy.mock.calls.filter((args) =>
        args.some((arg) => String(arg).includes("same key"))
      );
      expect(duplicateKeyErrors).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("paginates full model catalog beyond 500 entries and keeps unified desktop cloud sync source consistent (#626)", async () => {
    const allEntries: ModelCatalogEntry[] = [
      ...Array.from({ length: 500 }, (_, i) => makeCatalogEntry(i, "anthropic")),
      ...Array.from({ length: 150 }, (_, i) => makeCatalogEntry(500 + i, "zhipu"))
    ];

    const cloudListCatalog = vi.fn(async (params?: { limit?: number; offset?: number }) => {
      const offset = params?.offset ?? 0;
      const limit = params?.limit ?? 500;
      return {
        items: allEntries.slice(offset, offset + limit),
        total: allEntries.length,
        vendors: [
          { id: "anthropic", name: "ANTHROPIC", count: 500 },
          { id: "zhipu", name: "ZHIPU", count: 150 }
        ],
        syncStatus: {
          lastSyncedAt: "2026-12-21T00:00:00.000Z",
          status: "ok" as const,
          totalModels: allEntries.length,
          sources: []
        }
      };
    });

    const localOnlyEntry = makeCatalogEntry(999, "qwen");
    const localCall = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "modelCatalog.sync") {
        return {
          total: 1,
          syncStatus: {
            lastSyncedAt: "2026-12-21T01:00:00.000Z",
            status: "ok" as const,
            totalModels: 1,
            sources: []
          }
        };
      }
      if (method === "modelCatalog.list") {
        const offset = Number(params?.offset ?? 0);
        return {
          items: offset === 0 ? [localOnlyEntry] : [],
          total: 1,
          vendors: [{ id: "qwen", name: "QWEN", count: 1 }],
          syncStatus: {
            lastSyncedAt: "2026-12-21T01:00:00.000Z",
            status: "ok" as const,
            totalModels: 1,
            sources: []
          }
        };
      }
      return {};
    });

    useHarnessStore.setState({
      platformBridge: createBrowserPlatformBridge({
        isDesktop: true,
        supportsCloudSessions: true,
        platform: "windows"
      }),
      authStatus: "authenticated",
      executionMode: "cloud",
      localClient: { call: localCall } as never,
      cloudClient: { call: vi.fn() } as never,
      client: { call: vi.fn() } as never,
      controlCenterClient: {
        getAccessToken: () => "tok-123",
        listModelCatalog: cloudListCatalog
      } as never,
      loadModelCatalog: REAL_LOAD_MODEL_CATALOG,
      syncModelCatalog: REAL_SYNC_MODEL_CATALOG
    });

    // 1. 云端加载目录自动分页拉齐 650 条（包含第 2 页的 zhipu 模型，不被 500 硬截断）
    await useHarnessStore.getState().loadModelCatalog();
    expect(cloudListCatalog).toHaveBeenCalledTimes(2);
    expect(cloudListCatalog).toHaveBeenNthCalledWith(1, { limit: 500, offset: 0 });
    expect(cloudListCatalog).toHaveBeenNthCalledWith(2, { limit: 500, offset: 500 });
    expect(useHarnessStore.getState().modelCatalog).toHaveLength(650);
    expect(useHarnessStore.getState().modelCatalog.some((m) => m.vendor === "zhipu")).toBe(true);

    // 2. 桌面统一模式云端态点击本地「同步模型库」：列表数据源与同步状态均来自同一 localClient
    cloudListCatalog.mockClear();
    const syncedTotal = await useHarnessStore.getState().syncModelCatalog();
    expect(syncedTotal).toBe(1);
    expect(localCall).toHaveBeenCalledWith("modelCatalog.sync", { force: true });
    expect(localCall).toHaveBeenCalledWith("modelCatalog.list", { limit: 500, offset: 0 });
    expect(cloudListCatalog).not.toHaveBeenCalled();
    expect(useHarnessStore.getState().modelCatalog.map((m) => m.id)).toEqual(["qwen/model-999"]);
    expect(useHarnessStore.getState().modelCatalogSyncStatus?.lastSyncedAt).toBe(
      "2026-12-21T01:00:00.000Z"
    );
  });
});
