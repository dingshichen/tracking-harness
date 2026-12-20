import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  AuthTokensResponse,
  ControlModelSummary,
  ControlProviderSummary,
  EffectiveCatalogResponse,
  ModelCatalogResponse
} from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  createPgliteDatabase,
  LocalProcessSandboxLifecycleManager,
  runControlPlaneMigrations
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

describe("apps/control-plane model modalities, catalog sync & filtering (#618)", () => {
  it("persists synced modalities/default effort without overwriting manual org models, validates effort range, and filters models by modalities", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-618-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);

    const externalFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("models.dev")) {
        return new Response(
          JSON.stringify({
            google: {
              id: "google",
              name: "Google",
              models: {
                "gemini-2.5-pro": {
                  id: "gemini-2.5-pro",
                  name: "Gemini 2.5 Pro",
                  modalities: {
                    input: ["text", "image", "audio", "video", "pdf"],
                    output: ["text"]
                  },
                  limit: { context: 1_048_576, output: 65_536 },
                  reasoning: true
                },
                "veo-3": {
                  id: "veo-3",
                  name: "Veo 3",
                  modalities: {
                    input: ["text", "image"],
                    output: ["video"]
                  },
                  limit: { context: 16_000, output: 4_096 },
                  reasoning: false
                }
              }
            }
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "google/gemini-2.5-pro",
              name: "Gemini 2.5 Pro",
              architecture: {
                input_modalities: ["text", "image", "audio", "video", "file"],
                output_modalities: ["text"]
              },
              context_length: 1_048_576,
              top_provider: { max_completion_tokens: 65_536 },
              reasoning: {
                supported_efforts: ["off", "low", "medium", "high"],
                default_effort: "medium"
              }
            },
            {
              id: "openai/gpt-image-1",
              name: "GPT Image 1",
              architecture: {
                input_modalities: ["text", "image"],
                output_modalities: ["image"]
              },
              context_length: 32_000,
              top_provider: { max_completion_tokens: 4_096 }
            }
          ]
        }),
        { status: 200 }
      );
    };

    const cp = await createControlPlaneServer({
      sandboxManager: manager,
      fetchImpl: externalFetch
    });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 1. 初始化组织管理员
    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Modality Lab",
          email: "admin@modality.local",
          displayName: "Admin",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${boot.accessToken}`
    };

    // 2. 创建供应商与手动配置的组织模型（关联 google/gemini-2.5-pro，但管理员自定义了上下文与模态）
    const prov = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "Org Multi-Modal",
          type: "google-genai",
          apiKey: "sk-test-modality"
        })
      })
    ).json()) as ControlProviderSummary;

    const manualModelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "gemini-2.5-pro",
        label: "管理员自定义 Gemini",
        catalogModelId: "google/gemini-2.5-pro",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        supportsReasoning: true,
        supportedReasoningEfforts: ["off", "low", "high"],
        reasoningEffort: "low",
        contextWindowTokens: 256_000,
        maxOutputTokens: 16_384,
        inputPricePerMtok: 9.9,
        outputPricePerMtok: 19.9
      })
    });
    expect(manualModelRes.status).toBe(200);
    const manualModel = (await manualModelRes.json()) as ControlModelSummary;
    expect(manualModel.inputModalities).toEqual(["text", "image"]);
    expect(manualModel.outputModalities).toEqual(["text"]);
    expect(manualModel.supportsVision).toBe(true);
    expect(manualModel.reasoningEffort).toBe("low");

    // 3. 越界默认思考强度（不在 supportedReasoningEfforts 内）必须返回 400
    const invalidEffortRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "o3-strict",
        label: "O3 Strict",
        inputModalities: ["text"],
        outputModalities: ["text"],
        supportsReasoning: true,
        supportedReasoningEfforts: ["low", "medium", "high"],
        reasoningEffort: "off"
      })
    });
    expect(invalidEffortRes.status).toBe(400);

    // 4. 创建纯生图输出模型（不含 text 输出）与旧布尔字段兼容模型
    const imageGenRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "gpt-image-1",
        label: "纯生图模型",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        supportsReasoning: false,
        imageGenerationConfig: { defaultResolution: "1024x1024" }
      })
    });
    expect(imageGenRes.status).toBe(200);
    const imageGenModel = (await imageGenRes.json()) as ControlModelSummary;
    expect(imageGenModel.outputModalities).toEqual(["image"]);
    expect(imageGenModel.supportsImageGeneration).toBe(true);

    const legacyBoolRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "legacy-video",
        label: "旧布尔生视频模型",
        supportsVision: true,
        supportsVideoGeneration: true,
        supportsReasoning: false
      })
    });
    expect(legacyBoolRes.status).toBe(200);
    const legacyBoolModel = (await legacyBoolRes.json()) as ControlModelSummary;
    expect(legacyBoolModel.inputModalities).toEqual(["text", "image"]);
    expect(legacyBoolModel.outputModalities).toEqual(["text", "video"]);

    // 5. 触发互联网目录同步，校验完整落库（含 output_modalities、4 模态归一化、显式 defaultReasoningEffort）
    const syncRes = await fetch(`${baseUrl}/api/admin/model-catalog/sync`, {
      method: "POST",
      headers: { Authorization: `Bearer ${boot.accessToken}` }
    });
    expect(syncRes.status).toBe(200);

    const syncedCatalog = (await (
      await fetch(`${baseUrl}/api/model-catalog?limit=2000`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ModelCatalogResponse;

    const syncedGemini = syncedCatalog.items.find((i) => i.id === "google/gemini-2.5-pro");
    expect(syncedGemini?.inputModalities).toEqual(["text", "image", "audio", "video"]);
    expect(syncedGemini?.outputModalities).toEqual(["text"]);
    expect(syncedGemini?.defaultReasoningEffort).toBe("medium");
    expect(syncedGemini?.supportedReasoningEfforts).toEqual(["off", "low", "medium", "high"]);

    const syncedVeo = syncedCatalog.items.find((i) => i.id === "google/veo-3");
    expect(syncedVeo?.outputModalities).toEqual(["video"]);
    expect(syncedVeo?.supportsVideoGeneration).toBe(true);

    const syncedGptImg = syncedCatalog.items.find((i) => i.id === "openai/gpt-image-1");
    expect(syncedGptImg?.outputModalities).toEqual(["image"]);
    expect(syncedGptImg?.supportsImageGeneration).toBe(true);

    // 6. 目录同步不得静默覆盖管理员手工配置的组织模型
    const adminModels = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ControlModelSummary[];
    const afterSyncManual = adminModels.find((m) => m.id === manualModel.id);
    expect(afterSyncManual?.inputModalities).toEqual(["text", "image"]);
    expect(afterSyncManual?.reasoningEffort).toBe("low");
    expect(afterSyncManual?.contextWindowTokens).toBe(256_000);
    expect(afterSyncManual?.inputPricePerMtok).toBe(9.9);

    // 7. 目录与可用模型均支持按输入/输出模态与推理组合筛选，且拒绝非法模态 pdf
    const catVideoFilter = (await (
      await fetch(`${baseUrl}/api/model-catalog?outputModalities=video`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ModelCatalogResponse;
    expect(catVideoFilter.items.map((i) => i.id)).toContain("google/veo-3");
    expect(catVideoFilter.items.every((i) => i.outputModalities.includes("video"))).toBe(true);

    const invalidModalityRes = await fetch(`${baseUrl}/api/model-catalog?inputModalities=pdf`, {
      headers: { Authorization: `Bearer ${boot.accessToken}` }
    });
    expect(invalidModalityRes.status).toBe(400);

    const filteredAdminModels = (await (
      await fetch(`${baseUrl}/api/admin/models?outputModalities=image`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ControlModelSummary[];
    expect(filteredAdminModels.map((m) => m.modelKey)).toEqual(["gpt-image-1"]);

    const filteredMeCatalog = (await (
      await fetch(`${baseUrl}/api/me/catalog?inputModalities=text,image&supportsReasoning=true`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as EffectiveCatalogResponse;
    expect(filteredMeCatalog.models.map((m) => m.modelKey)).toEqual(["gemini-2.5-pro"]);
  }, 30_000);

  it("backfills legacy cc_models and cleans pdf from cc_model_catalog cleanly during migration 0037", async () => {
    const db = await createPgliteDatabase();
    cleanups.push(() => db.close());
    await runControlPlaneMigrations(db);

    const cols = await db.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_name IN ('cc_models', 'cc_model_catalog')
         AND column_name IN ('input_modalities', 'output_modalities')
       ORDER BY table_name, column_name`
    );
    expect(cols.rows).toEqual([
      { table_name: "cc_model_catalog", column_name: "input_modalities" },
      { table_name: "cc_model_catalog", column_name: "output_modalities" },
      { table_name: "cc_models", column_name: "input_modalities" },
      { table_name: "cc_models", column_name: "output_modalities" }
    ]);
  }, 30_000);
});
