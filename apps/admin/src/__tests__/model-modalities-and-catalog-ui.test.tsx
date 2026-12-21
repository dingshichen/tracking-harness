// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  ControlModelSummary,
  ModelCatalogEntry,
  ModelCatalogListQuery,
  ModelModality
} from "@tracking-harness/protocol";
import {
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession
} from "../api/admin-client.js";
import { App } from "../App.js";
import {
  makeMockAdminClient,
  makeTokens,
  now,
  readCustomSelectOptions,
  registerAdminCleanup
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

describe("apps/admin model modalities editor & standard model catalog tab (#618)", () => {
  it("switches to standard model catalog tab, filters by input/output modalities and reasoning, and refills edited model safely", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-618"
    });

    const catalogItems: ModelCatalogEntry[] = [
      {
        id: "google/gemini-2.5-pro",
        vendor: "google",
        vendorName: "Google",
        modelKey: "gemini-2.5-pro",
        name: "Gemini 2.5 Pro",
        aliases: [],
        suggestedProviderTypes: ["google-genai", "openai"],
        supportsVision: true,
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text"],
        supportsImageGeneration: false,
        supportsVideoGeneration: false,
        contextWindowTokens: 1_048_576,
        maxOutputTokens: 65_536,
        supportsReasoning: true,
        supportedReasoningEfforts: ["off", "low", "medium", "high"],
        defaultReasoningEffort: "medium",
        inputPricePerMtok: 1.25,
        outputPricePerMtok: 10,
        source: "merged",
        updatedAt: now
      },
      {
        id: "google/imagen-4",
        vendor: "google",
        vendorName: "Google",
        modelKey: "imagen-4",
        name: "Imagen 4",
        aliases: [],
        suggestedProviderTypes: ["google-genai"],
        supportsVision: false,
        inputModalities: ["text"],
        outputModalities: ["image"],
        supportsImageGeneration: true,
        supportsVideoGeneration: false,
        contextWindowTokens: 8_192,
        maxOutputTokens: 4_096,
        supportsReasoning: false,
        supportedReasoningEfforts: [],
        inputPricePerMtok: 0,
        outputPricePerMtok: 0,
        source: "openrouter",
        updatedAt: now
      }
    ];

    const existingModel: ControlModelSummary = {
      id: "m-edit-618",
      providerId: "prov-org-1",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      providerType: "openai",
      providerName: "Enterprise OpenAI",
      modelKey: "gemini-2.5-pro",
      label: "团队定制名称",
      enabled: true,
      catalogModelId: "google/gemini-2.5-pro",
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportsVision: false,
      supportsImageGeneration: false,
      imageGenerationConfig: null,
      supportsVideoGeneration: false,
      videoGenerationConfig: null,
      supportsReasoning: false,
      supportedReasoningEfforts: [],
      reasoningEffort: "off",
      contextWindowTokens: 128_000,
      maxOutputTokens: 8_192,
      temperature: 0.2,
      fallbackModelIds: [],
      inputPricePerMtok: 5,
      outputPricePerMtok: 20,
      currency: "USD",
      visibility: "org_all",
      createdAt: now,
      updatedAt: now
    };

    const upsertModelSpy = vi.fn(async (input) => ({
      ...existingModel,
      ...input,
      reasoningEffort: input.reasoningEffort ?? "off"
    }));

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listModels: vi.fn(async () => [existingModel]),
      listModelCatalog: vi.fn(async (params?: ModelCatalogListQuery) => {
        const filtered = catalogItems.filter((item) => {
          if (params?.vendor && item.vendor !== params.vendor) return false;
          if (params?.reasoningOnly && !item.supportsReasoning) return false;
          if (
            params?.inputModalities?.length &&
            !params.inputModalities.every((m: ModelModality) => item.inputModalities.includes(m))
          ) {
            return false;
          }
          if (
            params?.outputModalities?.length &&
            !params.outputModalities.every((m: ModelModality) => item.outputModalities.includes(m))
          ) {
            return false;
          }
          return true;
        });
        const offset = params?.offset ?? 0;
        const limit = params?.limit ?? filtered.length;
        return {
          items: filtered.slice(offset, offset + limit),
          total: filtered.length,
          vendors: [{ id: "google", name: "Google", count: 2 }],
          syncStatus: {
            lastSyncedAt: now,
            status: "ok" as const,
            totalModels: catalogItems.length,
            sources: []
          }
        };
      }),
      upsertModel: upsertModelSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("供应商与模型"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-providers-view")).toBeTruthy();
    });

    // 1. 切换到「标准模型目录」Tab 并验证输入/输出模态与推理组合筛选（服务端筛选）
    fireEvent.click(screen.getByTestId("admin-models-tab-catalog"));
    const catalogBrowser = await screen.findByTestId("admin-model-catalog-browser");
    await waitFor(() => {
      expect(within(catalogBrowser).getByTestId("admin-catalog-row-google/gemini-2.5-pro")).toBeTruthy();
      expect(within(catalogBrowser).getByTestId("admin-catalog-row-google/imagen-4")).toBeTruthy();
    });

    // 按输出模态「图像」筛选 -> 仅命中 Imagen 4
    fireEvent.click(within(catalogBrowser).getByTestId("admin-catalog-filter-output-image"));
    await waitFor(() => {
      expect(within(catalogBrowser).queryByTestId("admin-catalog-row-google/gemini-2.5-pro")).toBeNull();
      expect(within(catalogBrowser).getByTestId("admin-catalog-row-google/imagen-4")).toBeTruthy();
    });

    // 取消输出图像筛选，改为输入语音 + 仅看推理 -> 仅命中 Gemini 2.5 Pro
    fireEvent.click(within(catalogBrowser).getByTestId("admin-catalog-filter-output-image"));
    fireEvent.click(within(catalogBrowser).getByTestId("admin-catalog-filter-input-audio"));
    fireEvent.click(within(catalogBrowser).getByTestId("admin-catalog-filter-reasoning"));
    await waitFor(() => {
      const geminiRow = within(catalogBrowser).getByTestId("admin-catalog-row-google/gemini-2.5-pro");
      expect(geminiRow.textContent).toContain("1M 上下文 / 66K 输出");
      expect(within(catalogBrowser).queryByTestId("admin-catalog-row-google/imagen-4")).toBeNull();
    });

    // 2. 切回「组织供应商与模型」编辑已有模型，验证「从目录重新填充」与输出图像/视频专属配置动态显隐
    fireEvent.click(screen.getByTestId("admin-models-tab-providers"));
    const modelRow = await screen.findByTestId("admin-model-row-m-edit-618");
    fireEvent.click(within(modelRow).getByTestId("admin-model-more-m-edit-618"));
    fireEvent.click(screen.getByTestId("admin-model-edit-btn-m-edit-618"));

    const modal = await screen.findByTestId("admin-model-editor-modal");
    const editForm = within(modal).getByTestId("admin-edit-model-form-m-edit-618");

    // 初始未勾选输出图像/视频，专属参数区块隐藏
    expect(within(editForm).queryByTestId("admin-model-image-gen-config")).toBeNull();
    expect(within(editForm).queryByTestId("admin-model-video-gen-config")).toBeNull();

    // 等待按需加载的目录就绪后点击「从目录重新填充」
    const refillBtn = await within(editForm).findByTestId("admin-model-refill-catalog-btn");
    fireEvent.click(refillBtn);
    expect(
      within(editForm).getByTestId("admin-model-input-modality-audio").getAttribute("aria-pressed")
    ).toBe("true");
    expect(
      within(editForm).getByTestId("admin-model-input-modality-video").getAttribute("aria-pressed")
    ).toBe("true");
    expect((within(editForm).getByLabelText("编辑显示名称 gemini-2.5-pro") as HTMLInputElement).value).toBe(
      "团队定制名称"
    );

    // 验证「默认思考强度」仅包含当前已选的 4 个档位（不含 xhigh/max）
    const defaultEffortSelect = within(editForm).getByLabelText("默认思考强度") as HTMLButtonElement;
    const effortValues = readCustomSelectOptions(defaultEffortSelect).map((o) => o.value);
    expect(effortValues).toEqual(["off", "low", "medium", "high"]);

    // 勾选输出图像 -> 展开生图参数；再次取消 -> 隐藏
    fireEvent.click(within(editForm).getByTestId("admin-model-output-modality-image"));
    expect(within(editForm).getByTestId("admin-model-image-gen-config")).toBeTruthy();
    fireEvent.click(within(editForm).getByTestId("admin-model-output-modality-image"));
    expect(within(editForm).queryByTestId("admin-model-image-gen-config")).toBeNull();

    fireEvent.click(within(editForm).getByRole("button", { name: "保存参数" }));
    await waitFor(() => {
      expect(upsertModelSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "m-edit-618",
          label: "团队定制名称",
          inputModalities: ["text", "image", "audio", "video"],
          outputModalities: ["text"],
          supportsVision: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["off", "low", "medium", "high"],
          reasoningEffort: "medium",
          contextWindowTokens: 1_048_576,
          maxOutputTokens: 65_536
        })
      );
    });
  });
});
