import { describe, expect, it } from "vitest";
import { MODEL_MODALITIES } from "@tracking-harness/protocol";
import {
  BUILTIN_MODEL_CATALOG,
  enrichDiscoveredModels,
  fetchExternalModelCatalog,
  parseModelsDevCatalog,
  parseOpenRouterCatalog,
  queryModelCatalog
} from "../index.js";

describe("model catalog modalities normalization & multi-source explicit merge (#618)", () => {
  it("keeps every builtin catalog entry strictly valid across modalities and reasoning efforts", () => {
    const allowedSet = new Set<string>(MODEL_MODALITIES);
    for (const entry of BUILTIN_MODEL_CATALOG) {
      expect(entry.inputModalities.length).toBeGreaterThan(0);
      expect(entry.outputModalities.length).toBeGreaterThan(0);
      for (const m of entry.inputModalities) {
        expect(allowedSet.has(m)).toBe(true);
      }
      for (const m of entry.outputModalities) {
        expect(allowedSet.has(m)).toBe(true);
      }
      expect(entry.supportsVision).toBe(entry.inputModalities.includes("image"));
      expect(Boolean(entry.supportsImageGeneration)).toBe(entry.outputModalities.includes("image"));
      expect(Boolean(entry.supportsVideoGeneration)).toBe(entry.outputModalities.includes("video"));
      if (entry.supportsReasoning) {
        expect(entry.supportedReasoningEfforts.length).toBeGreaterThan(0);
        expect(entry.defaultReasoningEffort).toBeDefined();
        expect(entry.supportedReasoningEfforts).toContain(entry.defaultReasoningEffort);
      } else {
        expect(entry.supportedReasoningEfforts).toEqual([]);
        expect(entry.defaultReasoningEffort).toBeUndefined();
      }
    }
  });

  it("normalizes non-standard modalities and prioritizes explicit external annotations over inferred defaults", async () => {
    const nowIso = "2026-12-20T00:00:00.000Z";
    const devEntries = parseModelsDevCatalog(
      {
        google: {
          id: "google",
          name: "Google",
          models: {
            "gemini-omni-test": {
              id: "gemini-omni-test",
              name: "Gemini Omni Test",
              modalities: {
                input: ["text", "image", "audio", "video", "pdf", "file"],
                output: ["text", "audio", "embeddings"]
              },
              limit: { context: 1_000_000, output: 65_536 },
              reasoning: true
            }
          }
        }
      },
      nowIso
    );
    expect(devEntries[0]?.inputModalities).toEqual(["text", "image", "audio", "video"]);
    expect(devEntries[0]?.outputModalities).toEqual(["text", "audio"]);

    const orEntries = parseOpenRouterCatalog(
      {
        data: [
          {
            id: "openai/pure-image-only",
            name: "Pure Image Only",
            architecture: {
              input_modalities: ["text", "image", "file"],
              output_modalities: ["image"]
            },
            context_length: 32_000,
            top_provider: { max_completion_tokens: 4_096 },
            reasoning: {
              supported_efforts: ["none", "low", "medium", "high"],
              default_effort: "medium"
            }
          }
        ]
      },
      nowIso
    );
    expect(orEntries[0]?.inputModalities).toEqual(["text", "image"]);
    expect(orEntries[0]?.outputModalities).toEqual(["image"]);
    expect(orEntries[0]?.supportsImageGeneration).toBe(true);
    expect(orEntries[0]?.supportedReasoningEfforts).toEqual(["off", "low", "medium", "high"]);
    expect(orEntries[0]?.defaultReasoningEffort).toBe("medium");

    // 端到端双源同步：models.dev 缺省 output 与推断 defaultReasoningEffort 不得覆盖 OpenRouter 的显式标注
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("models.dev")) {
        return new Response(
          JSON.stringify({
            openai: {
              id: "openai",
              name: "OpenAI",
              models: {
                "gpt-5": {
                  id: "gpt-5",
                  name: "GPT-5",
                  modalities: { input: ["text", "image", "pdf"] },
                  limit: { context: 400_000, output: 128_000 },
                  reasoning: true
                },
                "sora-2": {
                  id: "sora-2",
                  name: "Sora 2",
                  modalities: { input: ["text", "image"] },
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
              id: "openai/gpt-5",
              name: "GPT-5",
              architecture: {
                input_modalities: ["text", "image", "audio"],
                output_modalities: ["text"]
              },
              context_length: 400_000,
              top_provider: { max_completion_tokens: 128_000 },
              reasoning: {
                supported_efforts: ["off", "low", "medium", "high", "xhigh"],
                default_effort: "medium"
              }
            },
            {
              id: "openai/sora-2",
              name: "Sora 2",
              architecture: {
                input_modalities: ["text", "image"],
                output_modalities: ["video"]
              },
              context_length: 16_000,
              top_provider: { max_completion_tokens: 4_096 }
            }
          ]
        }),
        { status: 200 }
      );
    };

    const synced = await fetchExternalModelCatalog({ fetchImpl: mockFetch });
    const gpt5 = synced.entries.find((e) => e.id === "openai/gpt-5");
    expect(gpt5?.inputModalities).toEqual(["text", "image", "audio"]);
    expect(gpt5?.outputModalities).toEqual(["text"]);
    expect(gpt5?.defaultReasoningEffort).toBe("medium");
    expect(gpt5?.supportedReasoningEfforts).toEqual(["off", "low", "medium", "high", "xhigh"]);

    // sora-2 在 models.dev 无 output 字段（推断 text），在 OpenRouter 显式标注 ["video"]，不得被推断的 "text" 污染
    const sora = synced.entries.find((e) => e.id === "openai/sora-2");
    expect(sora?.outputModalities).toEqual(["video"]);
    expect(sora?.supportsVideoGeneration).toBe(true);

    // queryModelCatalog 按输入/输出模态与推理组合筛选
    const videoRes = queryModelCatalog(
      synced.entries,
      { outputModalities: ["video"] },
      synced.syncStatus
    );
    expect(videoRes.items.map((i) => i.id)).toContain("openai/sora-2");
    expect(videoRes.items.map((i) => i.id)).not.toContain("openai/gpt-5");

    const audioReasoningRes = queryModelCatalog(
      synced.entries,
      { inputModalities: ["audio"], reasoningOnly: true },
      synced.syncStatus
    );
    expect(audioReasoningRes.items.map((i) => i.id)).toContain("openai/gpt-5");

    // enrichDiscoveredModels 透传输入/输出模态与默认思考强度
    const enriched = enrichDiscoveredModels(
      [{ model: "sora-2", label: "Sora 2" }],
      synced.entries,
      "openai"
    );
    expect(enriched[0]?.inputModalities).toEqual(["text", "image"]);
    expect(enriched[0]?.outputModalities).toEqual(["video"]);
    expect(enriched[0]?.supportsVideoGeneration).toBe(true);
  });
});
