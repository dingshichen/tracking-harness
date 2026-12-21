// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ControlModelSummary, ControlProviderSummary } from "@tracking-harness/protocol";
import {
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession
} from "../api/admin-client.js";
import { App } from "../App.js";
import {
  makeMockAdminClient,
  makeOrg,
  makeTokens,
  now,
  readCustomSelectOptions,
  registerAdminCleanup,
  selectCustomSelectOption
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

/**
 * 中控管理台「供应商与模型 -> 会话与媒体默认模型」卡片交互、候选过滤、保存与失效提醒回归测试。
 *
 * @author ding.shichen
 */
describe("apps/admin session & media default models card", () => {
  it("filters image/video candidates by output modality & provider, saves org config, and shows invalid warning", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-session-media"
    });

    const providers: ControlProviderSummary[] = [
      {
        id: "prov-openai",
        orgId: "org-1",
        ownerUserId: null,
        scope: "org",
        name: "Org OpenAI",
        type: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKeyMasked: "sk-o...1234",
        apiKeyEnv: null,
        hasApiKey: true,
        enabled: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: "prov-gemini",
        orgId: "org-1",
        ownerUserId: null,
        scope: "org",
        name: "Org Gemini",
        type: "google-genai",
        baseUrl: "https://generativelanguage.googleapis.com",
        apiKeyMasked: "AIza...9999",
        apiKeyEnv: null,
        hasApiKey: true,
        enabled: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: "prov-anthropic",
        orgId: "org-1",
        ownerUserId: null,
        scope: "org",
        name: "Org Anthropic",
        type: "anthropic",
        baseUrl: "https://api.anthropic.com",
        apiKeyMasked: "sk-a...5678",
        apiKeyEnv: null,
        hasApiKey: true,
        enabled: true,
        createdAt: now,
        updatedAt: now
      }
    ];

    const models: ControlModelSummary[] = [
      {
        id: "mdl-fast",
        orgId: "org-1",
        ownerUserId: null,
        scope: "org",
        providerId: "prov-openai",
        providerType: "openai",
        providerName: "Org OpenAI",
        modelKey: "gpt-5-nano",
        label: "GPT-5 Nano",
        enabled: true,
        inputModalities: ["text"],
        outputModalities: ["text"],
        supportsVision: false,
        supportsImageGeneration: false,
        supportsVideoGeneration: false,
        supportsReasoning: false,
        supportedReasoningEfforts: [],
        reasoningEffort: "off",
        contextWindowTokens: 128_000,
        maxOutputTokens: 16_384,
        temperature: 0.2,
        fallbackModelIds: [],
        inputPricePerMtok: 0.1,
        outputPricePerMtok: 0.4,
        currency: "USD",
        visibility: "org_all",
        grantedUserIds: [],
        createdAt: now,
        updatedAt: now
      },
      {
        id: "mdl-img",
        orgId: "org-1",
        ownerUserId: null,
        scope: "org",
        providerId: "prov-openai",
        providerType: "openai",
        providerName: "Org OpenAI",
        modelKey: "gpt-image-1",
        label: "GPT Image 1",
        enabled: true,
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        supportsVision: true,
        supportsImageGeneration: true,
        supportsVideoGeneration: false,
        supportsReasoning: false,
        supportedReasoningEfforts: [],
        reasoningEffort: "off",
        contextWindowTokens: 32_768,
        maxOutputTokens: 4_096,
        temperature: 0.2,
        fallbackModelIds: [],
        inputPricePerMtok: 5,
        outputPricePerMtok: 40,
        currency: "USD",
        visibility: "selected_users",
        grantedUserIds: [],
        createdAt: now,
        updatedAt: now
      },
      {
        id: "mdl-vid",
        orgId: "org-1",
        ownerUserId: null,
        scope: "org",
        providerId: "prov-gemini",
        providerType: "google-genai",
        providerName: "Org Gemini",
        modelKey: "veo-3.0-generate-001",
        label: "Veo 3.0",
        enabled: true,
        inputModalities: ["text", "image"],
        outputModalities: ["video"],
        supportsVision: true,
        supportsImageGeneration: false,
        supportsVideoGeneration: true,
        supportsReasoning: false,
        supportedReasoningEfforts: [],
        reasoningEffort: "off",
        contextWindowTokens: 8_192,
        maxOutputTokens: 4_096,
        temperature: 0.2,
        fallbackModelIds: [],
        inputPricePerMtok: 0,
        outputPricePerMtok: 0,
        currency: "USD",
        visibility: "org_all",
        grantedUserIds: [],
        createdAt: now,
        updatedAt: now
      },
      {
        id: "mdl-claude-unsupported",
        orgId: "org-1",
        ownerUserId: null,
        scope: "org",
        providerId: "prov-anthropic",
        providerType: "anthropic",
        providerName: "Org Anthropic",
        modelKey: "claude-sonnet-4-5",
        label: "Claude Sonnet",
        enabled: true,
        inputModalities: ["text", "image"],
        outputModalities: ["text", "image"],
        supportsVision: true,
        supportsImageGeneration: true,
        supportsVideoGeneration: false,
        supportsReasoning: true,
        supportedReasoningEfforts: ["low", "high"],
        reasoningEffort: "high",
        contextWindowTokens: 200_000,
        maxOutputTokens: 16_384,
        temperature: 0.2,
        fallbackModelIds: [],
        inputPricePerMtok: 3,
        outputPricePerMtok: 15,
        currency: "USD",
        visibility: "org_all",
        grantedUserIds: [],
        createdAt: now,
        updatedAt: now
      }
    ];

    let currentOrg = {
      ...makeOrg(),
      autoPermissionClassifierModelId: "mdl-deleted-old",
      defaultImageModelId: null,
      defaultVideoModelId: null
    };

    const updateOrgSpy = vi.fn(async (patch) => {
      currentOrg = { ...currentOrg, ...patch };
      return currentOrg;
    });

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      getOrganization: vi.fn(async () => currentOrg),
      updateOrganization: updateOrgSpy,
      listProviders: vi.fn(async () => providers),
      listModels: vi.fn(async () => models)
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByText("供应商与模型"));

    const card = await screen.findByTestId("admin-session-media-models-card");
    // 失效配置提示仅显示告警，不复述正常已选值
    expect(card.textContent).toContain("自动模式判定模型已失效或不可用");

    const classifierSelect = within(card).getByTestId("admin-auto-classifier-model-select");
    const imageSelect = within(card).getByTestId("admin-default-image-model-select");
    const videoSelect = within(card).getByTestId("admin-default-video-model-select");
    const saveBtn = within(card).getByTestId(
      "admin-session-media-models-save-btn"
    ) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);

    // 验证生图/生视频下拉按输出模态与协议精确过滤（排除纯文本模型和 Anthropic 模型）
    const imgOptionValues = readCustomSelectOptions(imageSelect).map((o) => o.value);
    expect(imgOptionValues).toEqual(["", "mdl-img"]);

    const vidOptionValues = readCustomSelectOptions(videoSelect).map((o) => o.value);
    expect(vidOptionValues).toEqual(["", "mdl-vid"]);

    selectCustomSelectOption(classifierSelect, "mdl-fast");
    selectCustomSelectOption(imageSelect, "mdl-img");
    selectCustomSelectOption(videoSelect, "mdl-vid");

    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(updateOrgSpy).toHaveBeenCalledWith({
        autoPermissionClassifierModelId: "mdl-fast",
        defaultImageModelId: "mdl-img",
        defaultVideoModelId: "mdl-vid"
      });
    });

    expect((await screen.findByTestId("admin-toast-viewport")).textContent).toContain(
      "已更新会话与媒体默认模型配置"
    );
    expect(card.textContent).not.toContain("已失效或不可用");
  });
});
