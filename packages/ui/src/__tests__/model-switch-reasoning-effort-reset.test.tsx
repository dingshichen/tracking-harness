// @vitest-environment happy-dom
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { HarnessSettingsSchema, type SessionSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

/**
 * #790 回归测试：空会话（草稿态）与已创建会话从支持「关闭推理」的 gemini-2.5-flash
 * 切换至不支持「关闭推理」的 gemini-3-pro-preview 时，自动重置不兼容的 off 覆盖并恢复新模型默认档（High），
 * 保持选择器、会话记录与出站参数一致。
 *
 * @author ding.shichen
 */
describe("#790 session reasoning effort reconciliation on model switch", () => {
  function buildTwoGeminiSettings() {
    return HarnessSettingsSchema.parse({
      activeModelId: "prov-gm::gemini-2.5-flash",
      providers: [
        {
          id: "prov-gm",
          name: "Google Gemini",
          type: "google-genai",
          apiKey: "gm-test",
          enabled: true
        }
      ],
      models: [
        {
          id: "prov-gm::gemini-2.5-flash",
          providerId: "prov-gm",
          provider: "google-genai",
          model: "gemini-2.5-flash",
          label: "Gemini 2.5 Flash",
          enabled: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["off", "low", "medium", "high"],
          reasoningEffort: "medium",
          contextWindowTokens: 1_048_576,
          maxOutputTokens: 65_536,
          temperature: 0.2,
          fallbackModels: []
        },
        {
          id: "prov-gm::gemini-3-pro-preview",
          providerId: "prov-gm",
          provider: "google-genai",
          model: "gemini-3-pro-preview",
          label: "Gemini 3 Pro Preview",
          enabled: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["low", "high"],
          reasoningEffort: "high",
          contextWindowTokens: 1_048_576,
          maxOutputTokens: 65_536,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });
  }

  it("resets incompatible pendingSessionReasoningEffort='off' in draft session when switching to gemini-3-pro-preview", async () => {
    const settings = buildTwoGeminiSettings();
    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    const mockClient = {
      call: vi.fn(async (method: string, params: Record<string, unknown>) => {
        rpcCalls.push({ method, params });
        if (method === "settings.update") {
          const prev = useHarnessStore.getState().settings ?? settings;
          return { ...prev, ...params };
        }
        return {};
      })
    };

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      authStatus: "authenticated",
      settings,
      sessions: [],
      activeSessionId: null,
      pendingSessionReasoningEffort: "off",
      client: mockClient as never,
      localClient: mockClient as never,
      cloudClient: mockClient as never
    });

    const { rerender } = render(<WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />);
    expect(screen.getByTestId("session-reasoning-select").textContent).toContain("Off - 关闭");

    await act(async () => {
      await useHarnessStore.getState().setActiveModel("prov-gm::gemini-3-pro-preview");
    });
    rerender(<WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />);

    expect(useHarnessStore.getState().pendingSessionReasoningEffort).toBeNull();
    expect(screen.getByTestId("session-reasoning-select").textContent).toContain("High - 高");
  });

  it("resets incompatible session reasoningEffort='off' via session.updateMode while preserving supported effort='low'", async () => {
    const ts = "2026-12-30T08:00:00.000Z";
    const settings = buildTwoGeminiSettings();
    const sessOff: SessionSummary = {
      id: "sess-switch-off",
      title: "Switch Off Session",
      kind: "direct",
      workspaceRoot: "/workspace",
      status: "idle",
      modelId: "prov-gm::gemini-2.5-flash",
      reasoningEffort: "off",
      permissionMode: "auto",
      createdAt: ts,
      updatedAt: ts,
      lastSeq: 0
    };
    const sessLow: SessionSummary = {
      id: "sess-switch-low",
      title: "Switch Low Session",
      kind: "direct",
      workspaceRoot: "/workspace",
      status: "idle",
      modelId: "prov-gm::gemini-2.5-flash",
      reasoningEffort: "low",
      permissionMode: "auto",
      createdAt: ts,
      updatedAt: ts,
      lastSeq: 0
    };

    const updateModePayloads: Array<Record<string, unknown>> = [];
    const mockClient = {
      call: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "settings.update") {
          const prev = useHarnessStore.getState().settings ?? settings;
          return { ...prev, ...params };
        }
        if (method === "session.updateMode") {
          updateModePayloads.push(params);
          const current = useHarnessStore
            .getState()
            .sessions.find((s) => s.id === params.sessionId)!;
          return {
            ...current,
            ...(params.modelId !== undefined ? { modelId: params.modelId as string } : {}),
            reasoningEffort:
              params.reasoningEffort === null
                ? undefined
                : ((params.reasoningEffort as SessionSummary["reasoningEffort"]) ??
                  current.reasoningEffort)
          };
        }
        return {};
      })
    };

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      authStatus: "authenticated",
      settings,
      sessions: [sessOff, sessLow],
      activeSessionId: sessOff.id,
      client: mockClient as never,
      localClient: mockClient as never,
      cloudClient: mockClient as never
    });

    const { rerender } = render(<WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />);
    expect(screen.getByTestId("session-reasoning-select").textContent).toContain("Off - 关闭");

    // 切换 sessOff 到 gemini-3-pro-preview：off 不被支持 -> 显式重置为 null，回显 High - 高
    await act(async () => {
      await useHarnessStore.getState().setActiveModel("prov-gm::gemini-3-pro-preview");
    });
    rerender(<WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />);

    expect(updateModePayloads[0]).toEqual({
      sessionId: sessOff.id,
      modelId: "prov-gm::gemini-3-pro-preview",
      reasoningEffort: null
    });
    const updatedOff = useHarnessStore.getState().sessions.find((s) => s.id === sessOff.id);
    expect(updatedOff?.reasoningEffort).toBeUndefined();
    expect(screen.getByTestId("session-reasoning-select").textContent).toContain("High - 高");

    // 切换 sessLow 到 gemini-3-pro-preview：low 被支持 -> 保留 low，回显 Low - 低
    useHarnessStore.setState({ activeSessionId: sessLow.id });
    await act(async () => {
      await useHarnessStore.getState().setActiveModel("prov-gm::gemini-3-pro-preview");
    });
    rerender(<WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />);

    expect(updateModePayloads[1]).toEqual({
      sessionId: sessLow.id,
      modelId: "prov-gm::gemini-3-pro-preview"
    });
    const updatedLow = useHarnessStore.getState().sessions.find((s) => s.id === sessLow.id);
    expect(updatedLow?.reasoningEffort).toBe("low");
    expect(screen.getByTestId("session-reasoning-select").textContent).toContain("Low - 低");
  });
});
