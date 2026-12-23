// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessSettings, RoutineDefinition } from "@tracking-harness/protocol";
import { SessionErrorCard } from "../components/chat-thread/ThreadStatusBanners.js";
import { RoutinesModal, SettingsModal } from "../components/Modals.js";
import { PermissionSettingsSection } from "../components/PermissionSettingsSection.js";
import { UsageHeatmapSection } from "../components/UsageHeatmapSection.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { formatSessionErrorDisplay } from "../utils/session-error.js";

const baseSettings: HarnessSettings = {
  activeModelId: "",
  providers: [],
  models: [],
  systemInstructions: "",
  permissionMode: "auto",
  autocompactThresholdRatio: 0.82,
  autocompactBufferRatio: 0.15,
  autoArchivePolicy: { enabled: false, inactiveDays: 14, skipPinned: true },
  tracePolicy: {
    enabled: false,
    autoResetHours: 24,
    maxStorageMb: 100,
    maxPayloadChars: 65536,
    echoDetailToStdout: false
  },
  mcpServers: [],
  plugins: [],
  disabledSkillIds: [],
  disabledMemoryPaths: [],
  activeGatewayId: "local-daemon",
  gateways: []
};

afterEach(() => {
  cleanup();
});

/**
 * 共享工作台 5 项 UX 优化专项回归测试 (#548 #549 #550 #555 #556)。
 * @author ding.shichen
 */
describe("packages/ui UX error card, permission chips, usage heatmap, routines modal & session settings", () => {
  it("maps upstream JSON error payloads to concise Chinese copy and collapses raw details (#548)", () => {
    const missingKeyRaw =
      '400 {"error":{"code":"MISSING_UPSTREAM_KEY","message":"Provider \\"Error Probe 64\\" has no configured API key."}}';
    expect(
      formatSessionErrorDisplay({ code: "ENGINE_EXECUTION_ERROR", message: missingKeyRaw }).summary
    ).toBe("模型供应商未配置 API Key");
    expect(
      formatSessionErrorDisplay({ code: "QUOTA_EXCEEDED", message: "402 Payment Required" }).summary
    ).toBe("已超出当前模型配额上限");
    expect(
      formatSessionErrorDisplay({ code: "ENGINE_EXECUTION_ERROR", message: "fetch failed: ECONNREFUSED" }).summary
    ).toBe("无法连接到模型服务，请检查网络或服务地址");
    expect(
      formatSessionErrorDisplay({ code: "ENGINE_EXECUTION_ERROR", message: "Some unknown upstream blob" }).summary
    ).toBe("模型调用失败，请检查模型配置或稍后重试");

    useHarnessStore.setState({
      sessionError: {
        code: "ENGINE_EXECUTION_ERROR",
        message: missingKeyRaw,
        recoverable: true
      }
    });

    render(<SessionErrorCard />);
    const card = screen.getByTestId("session-error-card");
    const msg = within(card).getByTestId("session-error-message");
    expect(msg.textContent).toBe("模型供应商未配置 API Key");
    expect(card.textContent).not.toContain("MISSING_UPSTREAM_KEY");
    expect(card.textContent).not.toContain("ENGINE_EXECUTION_ERROR");
    expect(card.textContent).not.toContain('Provider "Error Probe 64"');

    // 默认折叠详情；点击「详情」展开后可见错误码与原始报文
    const detailBtn = within(card).getByTestId("session-error-detail-toggle");
    expect(detailBtn.getAttribute("aria-expanded")).toBe("false");
    expect(within(card).queryByTestId("session-error-detail")).toBeNull();

    fireEvent.click(detailBtn);
    expect(detailBtn.getAttribute("aria-expanded")).toBe("true");
    const detail = within(card).getByTestId("session-error-detail");
    expect(within(detail).getByTestId("session-error-code").textContent).toContain("MISSING_UPSTREAM_KEY");
    expect(within(detail).getByTestId("session-error-raw-message").textContent).toContain("Error Probe 64");
  });

  it("shows quick-add tool suggestions only for the active bucket and removes configured tools across buckets (#549)", async () => {
    let currentSettings: HarnessSettings = {
      ...baseSettings,
      toolPermissionRules: { allow: [], ask: [], deny: [] }
    };
    const updateSettings = vi.fn(async (patch: Partial<HarnessSettings>) => {
      currentSettings = { ...currentSettings, ...patch };
      useHarnessStore.setState({ settings: currentSettings });
    });

    useHarnessStore.setState({
      settings: currentSettings,
      effectiveCatalog: null,
      updateSettings: updateSettings as never
    });

    render(<PermissionSettingsSection />);

    // 默认不重复渲染 3 排 18 个快捷标签
    expect(screen.queryByTestId("tool-rule-suggestions-allow")).toBeNull();
    expect(screen.queryByTestId("tool-rule-suggestions-ask")).toBeNull();
    expect(screen.queryByTestId("tool-rule-suggestions-deny")).toBeNull();

    // 聚焦「始终允许」输入框后仅在该桶展示一组快捷标签
    fireEvent.focus(screen.getByTestId("tool-rule-input-allow"));
    expect(screen.getByTestId("tool-rule-suggestions-allow")).toBeTruthy();
    expect(screen.queryByTestId("tool-rule-suggestions-ask")).toBeNull();
    expect(screen.queryByTestId("tool-rule-suggestions-deny")).toBeNull();

    // 点击 +write_file 加入「始终允许」后，切到「始终询问」时建议列表不再包含 write_file
    fireEvent.click(screen.getByRole("button", { name: "+write_file" }));
    await waitFor(() => {
      expect(updateSettings).toHaveBeenCalledTimes(1);
    });

    fireEvent.focus(screen.getByTestId("tool-rule-input-ask"));
    expect(screen.queryByTestId("tool-rule-suggestions-allow")).toBeNull();
    const askSuggestions = screen.getByTestId("tool-rule-suggestions-ask");
    expect(within(askSuggestions).queryByRole("button", { name: "+write_file" })).toBeNull();
    expect(within(askSuggestions).getByRole("button", { name: "+edit_file" })).toBeTruthy();
  });

  it("omits duplicate segment KPI summary in single-segment 53-week heatmap and shows per-segment summaries in full history (#550)", () => {
    useHarnessStore.setState({
      executionMode: "cloud",
      myUsageHeatmap: {
        timezone: "Asia/Shanghai",
        earliestDate: "2025-05-10",
        days: [
          {
            date: "2026-12-10",
            requests: 5,
            inputTokens: 1000,
            outputTokens: 500,
            cachedInputTokens: 200,
            reasoningTokens: 0,
            totalTokens: 1500,
            realTokens: 1300,
            costUsd: 0.42
          },
          {
            date: "2025-05-10",
            requests: 2,
            inputTokens: 400,
            outputTokens: 200,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 600,
            realTokens: 600,
            costUsd: 0.15
          }
        ]
      },
      localUsageHeatmap: null,
      selectedHeatmapDate: null,
      accountUsageLoading: false
    });

    render(<UsageHeatmapSection todayKey="2026-12-11" />);

    // 默认近 53 周单段视图：KPI 行唯一展示汇总，段标题行不重复 Token / 请求 / 费用
    expect(screen.getByTestId("heatmap-kpi-requests").textContent).toBe("5");
    expect(screen.getByTestId("heatmap-segment-0")).toBeTruthy();
    expect(screen.queryByTestId("heatmap-segment-summary-0")).toBeNull();

    // 展开「全部历史」出现多段时，各段保留各自的汇总小计
    fireEvent.click(screen.getByTestId("heatmap-expand-toggle"));
    expect(screen.getByTestId("heatmap-segment-summary-0").textContent).toContain("5 次请求");
    expect(screen.getByTestId("heatmap-segment-summary-1").textContent).toContain("2 次请求");
  });

  it("collapses RoutinesModal create form when routines exist, opens on edit, and expands by default when empty (#555)", () => {
    const routine: RoutineDefinition = {
      id: "rtn-555",
      name: "Daily Digest",
      prompt: "Summarize updates",
      scheduleCron: "0 9 * * *",
      webhookEnabled: false,
      enabled: true,
      workspaceId: "default",
      lastStatus: "idle"
    };

    useHarnessStore.setState({
      routinesModalOpen: true,
      routines: [routine],
      upsertRoutine: vi.fn(async () => {}),
      deleteRoutine: vi.fn(async () => {}),
      triggerRoutine: vi.fn(async () => {})
    });

    const { unmount } = render(<RoutinesModal />);
    const toggleBtn = screen.getByTestId("routine-toggle-form-btn");
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("routine-editor-form")).toBeNull();
    expect(screen.getByTestId("routine-item-rtn-555")).toBeTruthy();

    // 点击编辑按钮自动展开并回填，且顶栏隐藏冗余「收起表单」按钮 (#703)
    fireEvent.click(screen.getByRole("button", { name: "编辑例行任务 Daily Digest" }));
    expect(screen.queryByTestId("routine-toggle-form-btn")).toBeNull();
    expect(screen.getByTestId("routine-editor-form")).toBeTruthy();
    expect((screen.getByLabelText("例行任务名称") as HTMLInputElement).value).toBe("Daily Digest");

    // 取消后收起并重置草稿，顶栏恢复「新建例行任务」按钮
    fireEvent.click(screen.getByRole("button", { name: "取消编辑例行任务" }));
    expect(screen.queryByTestId("routine-editor-form")).toBeNull();
    expect(screen.getByTestId("routine-toggle-form-btn").getAttribute("aria-expanded")).toBe("false");
    unmount();

    // 空列表默认展开表单，顶栏不展示冗余收起按钮
    useHarnessStore.setState({ routinesModalOpen: true, routines: [] });
    render(<RoutinesModal />);
    expect(screen.queryByTestId("routine-toggle-form-btn")).toBeNull();
    expect(screen.getByTestId("routine-editor-form")).toBeTruthy();
  });

  it("folds AutoArchive and Trace sections in SettingsModal, updates live summaries, remembers state across reopen, and auto-expands via search (#556)", async () => {
    let currentSettings: HarnessSettings = { ...baseSettings };
    const updateSettings = vi.fn(async (patch: Partial<HarnessSettings>) => {
      currentSettings = { ...currentSettings, ...patch };
      useHarnessStore.setState({ settings: currentSettings });
    });

    useHarnessStore.setState({
      settingsModalOpen: true,
      settingsFocusSection: null,
      settings: currentSettings,
      authStatus: "unauthenticated",
      currentUser: null,
      skills: [],
      memories: [],
      traceStorageStats: null,
      updateSettings: updateSettings as never,
      loadTraceStorageStats: vi.fn(async () => {}),
      clearTracePayloads: vi.fn(async () => {}),
      refreshCustomizeAssets: vi.fn(async () => {})
    });

    render(<SettingsModal />);
    fireEvent.click(screen.getByTestId("settings-nav-session"));

    // 上下文压缩默认展开；自动归档与执行追踪默认折叠且带实时摘要
    expect(screen.getByTestId("save-compaction-settings-btn")).toBeTruthy();
    const archiveToggle = screen.getByTestId("settings-auto-archive-toggle");
    const traceToggle = screen.getByTestId("settings-trace-toggle");
    expect(archiveToggle.getAttribute("aria-expanded")).toBe("false");
    expect(traceToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("auto-archive-days-input")).toBeNull();
    expect(screen.queryByTestId("trace-full-toggle")).toBeNull();
    expect(screen.getByTestId("settings-auto-archive-summary").textContent).toBe("已关闭 · 14 天");
    expect(screen.getByTestId("settings-trace-summary").textContent).toContain("轻量摘要");

    // 展开自动归档并保存后，摘要实时更新
    fireEvent.click(archiveToggle);
    expect(archiveToggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByTestId("auto-archive-enabled-toggle"));
    fireEvent.change(screen.getByTestId("auto-archive-days-input"), { target: { value: "21" } });
    fireEvent.click(screen.getByTestId("save-auto-archive-btn"));
    // 展开态不重复显示摘要；保存后收起可见最新摘要 (#556, #639)
    expect(screen.queryByTestId("settings-auto-archive-summary")).toBeNull();
    fireEvent.click(archiveToggle);
    await waitFor(() => {
      expect(screen.getByTestId("settings-auto-archive-summary").textContent).toContain("已开启 · 21 天");
    });
    fireEvent.click(archiveToggle);

    // 关闭弹窗并重开，自动归档保持已展开记忆态，执行追踪仍保持收起
    act(() => {
      useHarnessStore.getState().setModalOpen("settings", false);
    });
    act(() => {
      useHarnessStore.getState().setModalOpen("settings", true);
    });
    fireEvent.click(screen.getByTestId("settings-nav-session"));
    expect(screen.getByTestId("settings-auto-archive-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("settings-trace-toggle").getAttribute("aria-expanded")).toBe("false");

    // 通过设置搜索定位到「执行追踪与分析」时自动展开
    const searchInput = screen.getByLabelText("搜索设置");
    fireEvent.change(searchInput, { target: { value: "执行追踪" } });
    const traceHit = await screen.findByTestId("settings-search-hit-session-trace");
    fireEvent.click(traceHit);

    await waitFor(() => {
      expect(screen.getByTestId("settings-trace-toggle").getAttribute("aria-expanded")).toBe("true");
      expect(screen.getByTestId("trace-full-toggle")).toBeTruthy();
    });
  });
});
