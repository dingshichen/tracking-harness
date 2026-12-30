// @vitest-environment happy-dom
import React from "react";
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { HarnessSettingsSchema, type SessionSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

/**
 * #775 回归测试：工作台会话推理强度选择器与回显遵守 Gemini 3 Pro Preview 仅支持 LOW/HIGH 的版本限制，
 * 对历史保存的 medium 配置确定回显为 High，同时 Gemini 3.1 Pro 保留 Medium。
 *
 * @author ding.shichen
 */
describe("#775 Gemini 3 Pro Preview session reasoning effort UI echo", () => {
  it("hides Medium and echoes saved medium as High for gemini-3-pro-preview while preserving Medium for gemini-3.1-pro-preview", () => {
    const ts = "2026-12-30T08:00:00.000Z";
    const settings = HarnessSettingsSchema.parse({
      activeModelId: "prov-gm::gemini-3-pro-preview",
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
          id: "prov-gm::gemini-3-pro-preview",
          providerId: "prov-gm",
          provider: "google-genai",
          model: "gemini-3-pro-preview",
          label: "Gemini 3 Pro Preview",
          enabled: true,
          supportsReasoning: true,
          // 模拟旧版目录保存下来的含 medium 与 off 配置
          supportedReasoningEfforts: ["off", "low", "medium", "high"],
          reasoningEffort: "medium",
          contextWindowTokens: 1_048_576,
          maxOutputTokens: 65_536,
          temperature: 0.2,
          fallbackModels: []
        },
        {
          id: "prov-gm::gemini-3.1-pro-preview",
          providerId: "prov-gm",
          provider: "google-genai",
          model: "gemini-3.1-pro-preview",
          label: "Gemini 3.1 Pro Preview",
          enabled: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["low", "medium", "high"],
          reasoningEffort: "medium",
          contextWindowTokens: 1_048_576,
          maxOutputTokens: 65_536,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const session3Pro: SessionSummary = {
      id: "sess-gm-3-pro",
      title: "Gemini 3 Pro 会话",
      kind: "direct",
      workspaceRoot: "/workspace",
      status: "idle",
      modelId: "prov-gm::gemini-3-pro-preview",
      reasoningEffort: "medium",
      permissionMode: "auto",
      createdAt: ts,
      updatedAt: ts,
      lastSeq: 0
    };

    const session31Pro: SessionSummary = {
      id: "sess-gm-31-pro",
      title: "Gemini 3.1 Pro 会话",
      kind: "direct",
      workspaceRoot: "/workspace",
      status: "idle",
      modelId: "prov-gm::gemini-3.1-pro-preview",
      reasoningEffort: "medium",
      permissionMode: "auto",
      createdAt: ts,
      updatedAt: ts,
      lastSeq: 0
    };

    useHarnessStore.setState({
      authStatus: "authenticated",
      settings,
      sessions: [session3Pro, session31Pro],
      activeSessionId: session3Pro.id
    });

    const { rerender } = render(<WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />);

    const trigger = screen.getByTestId("session-reasoning-select");
    // 历史保存的 medium 在 gemini-3-pro-preview 下确定回显为 High - 高
    expect(trigger.textContent).toContain("High - 高");

    fireEvent.click(trigger);
    expect(screen.getByRole("option", { name: /Low - 低/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /High - 高/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /Medium - 中/ })).toBeNull();
    expect(screen.queryByRole("option", { name: /Off - 关闭/ })).toBeNull();
    fireEvent.click(trigger);

    // 切换到 gemini-3.1-pro-preview 会话，Medium - 中 正常回显且可选
    useHarnessStore.setState({ activeSessionId: session31Pro.id });
    rerender(<WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />);

    const trigger31 = screen.getByTestId("session-reasoning-select");
    expect(trigger31.textContent).toContain("Medium - 中");
    fireEvent.click(trigger31);
    expect(screen.getByRole("option", { name: /Medium - 中/ })).toBeTruthy();
  });
});
