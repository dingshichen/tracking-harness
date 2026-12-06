import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach } from "vitest";
import { HarnessSettingsSchema, type HarnessSettings } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../../bridge/platform-bridge.js";
import { useHarnessStore } from "../../store/useHarnessStore.js";

/**
 * 云端工作台手动创建 Bot、禁用 Bot/群聊切模型、思考与任务处理状态栏、非阻塞拍板短卡片及自定义说明/记忆测试。
 * @author ding.shichen
 */

export const defaultBridge = createBrowserPlatformBridge({
  defaultServerUrl: "http://127.0.0.1:17721",
  defaultControlCenterUrl: "http://127.0.0.1:17721"
});

export const baseSettings: HarnessSettings = HarnessSettingsSchema.parse({
  activeModelId: "m1",
  permissionMode: "auto",
  providers: [
    {
      id: "p1",
      name: "Org OpenAI",
      type: "openai",
      enabled: true,
      managed: true
    }
  ],
  models: [
    {
      id: "m1",
      providerId: "p1",
      providerName: "Org OpenAI",
      provider: "openai",
      model: "gpt-5.2",
      label: "GPT-5.2",
      enabled: true,
      supportsVision: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high"],
      reasoningEffort: "high",
      contextWindowTokens: 128_000,
      maxOutputTokens: 16_384,
      temperature: 0.2,
      fallbackModels: [],
      managed: true
    }
  ],
  mcpServers: [],
  plugins: []
});

export function registerCloudBotWorkbenchHooks(): void {
  beforeEach(() => {
      useHarnessStore.setState({
        executionMode: "local-daemon",
        authStatus: "authenticated",
        connected: true,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: false,
        openPanels: [],
        activeArtifactId: null,
        activeDiffId: null,
        todos: [],
        compactions: [],
        searchModalOpen: false,
        customizeModalOpen: false,
        routinesModalOpen: false,
        settingsModalOpen: false,
        shareModalOpen: false,
        sessions: [],
        sessionGroups: [],
        activeSessionId: null,
        messages: [],
        bots: [],
        orgMembers: [],
        botRouterStates: [],
        sessionTickets: [],
        pendingBotAttentions: [],
        dismissedAttentionIds: {},
        activeThreadRootId: null,
        activeThreadRootEvent: null,
        activeThreadEvents: [],
        activeThreadTickets: [],
        activeThreadLoading: false,
        selectedTicketDetail: null,
        selectedTicketLoading: false,
        pendingInterrupt: null
      });
    });
  
  afterEach(() => {
      cleanup();
    });
}
