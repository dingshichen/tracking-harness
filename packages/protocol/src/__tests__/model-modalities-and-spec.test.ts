import { describe, expect, it } from "vitest";
import {
  ControlModelUpsertInputSchema,
  ModelCatalogEntrySchema,
  filterModelsByModalities,
  formatContextWindowTokens,
  modelSupportsModalities,
  normalizeModalities,
  resolveModelInputModalities,
  resolveModelOutputModalities
} from "../index.js";

describe("model modalities, reasoning effort validation & formatters (#618)", () => {
  it("normalizes modalities strictly to text/image/audio/video and drops pdf/file/embeddings", () => {
    expect(
      normalizeModalities(["video", "PDF", "file", "vision", "speech", "embeddings", "text", "image"])
    ).toEqual(["text", "image", "audio", "video"]);
    expect(normalizeModalities(["pdf", "document"], ["text"])).toEqual(["text"]);
    expect(normalizeModalities(["pdf"], [])).toEqual([]);
    expect(normalizeModalities("audio,image,pdf", [])).toEqual(["image", "audio"]);
  });

  it("smoothly maps legacy capability booleans to input/output modalities", () => {
    expect(resolveModelInputModalities({ supportsVision: false })).toEqual(["text"]);
    expect(resolveModelInputModalities({ supportsVision: true })).toEqual(["text", "image"]);
    expect(
      resolveModelInputModalities({ inputModalities: ["audio"], supportsVision: false })
    ).toEqual(["audio"]);

    expect(resolveModelOutputModalities({})).toEqual(["text"]);
    expect(resolveModelOutputModalities({ supportsImageGeneration: true })).toEqual([
      "text",
      "image"
    ]);
    expect(
      resolveModelOutputModalities({
        supportsImageGeneration: true,
        supportsVideoGeneration: true
      })
    ).toEqual(["text", "image", "video"]);
    expect(
      resolveModelOutputModalities({ outputModalities: ["image"], supportsImageGeneration: true })
    ).toEqual(["image"]);
  });

  it("filters models by required input/output modalities and reasoning support with AND semantics", () => {
    const models = [
      {
        id: "text-only",
        supportsVision: false,
        supportsReasoning: false
      },
      {
        id: "omni-reasoning",
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text", "image"],
        supportsReasoning: true
      },
      {
        id: "pure-image-gen",
        inputModalities: ["text"],
        outputModalities: ["image"],
        supportsReasoning: false
      },
      {
        id: "legacy-video-gen",
        supportsVision: true,
        supportsVideoGeneration: true,
        supportsReasoning: false
      }
    ];

    expect(
      filterModelsByModalities(models, { inputModalities: ["text", "audio"] }).map((m) => m.id)
    ).toEqual(["omni-reasoning"]);
    expect(
      filterModelsByModalities(models, { outputModalities: ["image"] }).map((m) => m.id)
    ).toEqual(["omni-reasoning", "pure-image-gen"]);
    expect(
      filterModelsByModalities(models, { outputModalities: ["video"] }).map((m) => m.id)
    ).toEqual(["legacy-video-gen"]);
    expect(
      filterModelsByModalities(models, {
        inputModalities: ["image"],
        supportsReasoning: true
      }).map((m) => m.id)
    ).toEqual(["omni-reasoning"]);
    expect(
      modelSupportsModalities(models[2]!, { outputModalities: ["text"] })
    ).toBe(false);
  });

  it("enforces default reasoning effort within supportedReasoningEfforts including off", () => {
    const rejectedOff = ControlModelUpsertInputSchema.safeParse({
      providerId: "prov-1",
      modelKey: "o3",
      label: "o3",
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high"],
      reasoningEffort: "off"
    });
    expect(rejectedOff.success).toBe(false);

    const rejectedMax = ControlModelUpsertInputSchema.safeParse({
      providerId: "prov-1",
      modelKey: "o3",
      label: "o3",
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high"],
      reasoningEffort: "max"
    });
    expect(rejectedMax.success).toBe(false);

    const rejectedEmptyEfforts = ControlModelUpsertInputSchema.safeParse({
      providerId: "prov-1",
      modelKey: "o3",
      label: "o3",
      supportsReasoning: true,
      supportedReasoningEfforts: []
    });
    expect(rejectedEmptyEfforts.success).toBe(false);

    const acceptedHybrid = ControlModelUpsertInputSchema.safeParse({
      providerId: "prov-1",
      modelKey: "claude-sonnet-4-5",
      label: "Claude Sonnet 4.5",
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      supportsReasoning: true,
      supportedReasoningEfforts: ["off", "low", "medium", "high"],
      reasoningEffort: "off"
    });
    expect(acceptedHybrid.success).toBe(true);

    const acceptedPureImage = ControlModelUpsertInputSchema.safeParse({
      providerId: "prov-1",
      modelKey: "imagen-4",
      label: "Imagen 4",
      inputModalities: ["text"],
      outputModalities: ["image"],
      supportsReasoning: false
    });
    expect(acceptedPureImage.success).toBe(true);

    const cleanedCatalog = ModelCatalogEntrySchema.parse({
      id: "google/gemini-3-pro",
      vendor: "google",
      vendorName: "Google",
      modelKey: "gemini-3-pro",
      name: "Gemini 3 Pro",
      inputModalities: ["text", "image", "audio", "video", "pdf"],
      outputModalities: ["text", "file"],
      contextWindowTokens: 1_048_576,
      maxOutputTokens: 65_536,
      updatedAt: "2026-12-20T00:00:00.000Z"
    });
    expect(cleanedCatalog.inputModalities).toEqual(["text", "image", "audio", "video"]);
    expect(cleanedCatalog.outputModalities).toEqual(["text"]);
  });

  it("formats context window tokens into human-readable K/M units", () => {
    expect(formatContextWindowTokens(128_000)).toBe("128K");
    expect(formatContextWindowTokens(200_000)).toBe("200K");
    expect(formatContextWindowTokens(1_000_000)).toBe("1M");
    expect(formatContextWindowTokens(1_048_576)).toBe("1M");
    expect(formatContextWindowTokens(1_500_000)).toBe("1.5M");
    expect(formatContextWindowTokens(2_097_152)).toBe("2.1M");
    expect(formatContextWindowTokens(512)).toBe("512");
    expect(formatContextWindowTokens(null)).toBe("—");
  });
});
