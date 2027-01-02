/**
 * Google Gemini Native Image（`:generateContent`）与 Imagen（`:predict`）原生生图客户端。
 *
 * - 支持中控网关透明代理（`createResilientGatewayFetch` + `x-goog-api-key` 短时令牌续期与重试）；
 * - 支持自定义 Gemini 中转站（非中控遇 401/403 自动回退 `Authorization: Bearer`）；
 * - 支持 Gemini Native Image 参考图编辑与 `aspectRatio` / `imageSize` 控制。
 *
 * @author ding.shichen
 */
import type { ModelConfig } from "@tracking-harness/protocol";
import { isExpiredLlmGatewayTokenErrorText } from "../utils/gateway-token.js";
import { createResilientGatewayFetch } from "../utils/resilient-gateway-fetch.js";
import type {
  GeminiGenerateContentRequest,
  GeminiGenerateContentResponse,
  GeminiImageConfig,
  GeminiPart,
  ImagenPredictRequest,
  ImagenPredictResponse
} from "./gemini-api-types.js";
import { buildGeminiEndpointUrl, GeminiApiError } from "./gemini-chat-model.js";
import {
  resolveGeminiDirectEndpointConfig,
  type ModelFactoryOptions
} from "./provider-factory.js";

export interface GeminiGeneratedImage {
  mimeType: string;
  base64Data: string;
}

export interface GeminiImageGenerationInput {
  prompt: string;
  aspectRatio?: string;
  resolution?: string;
  count?: number;
  referenceImages?: Array<{ mimeType: string; base64Data: string }>;
  signal?: AbortSignal;
}

export interface GeminiImageGenerationResult {
  images: GeminiGeneratedImage[];
  text?: string;
  model: string;
  usageMetadata?: GeminiGenerateContentResponse["usageMetadata"];
}

/** 判断模型 ID 是否为 Imagen 系列（走 `:predict` 端点）。 */
export function isImagenModel(modelKey: string): boolean {
  const clean = modelKey.trim().replace(/^models\//, "");
  return /^imagen-/i.test(clean);
}

function resolveApiKey(config: ModelConfig, options: ModelFactoryOptions): string | undefined {
  const direct = config.apiKey?.trim();
  if (direct) return direct;
  const envName = config.apiKeyEnv?.trim();
  if (!envName) return undefined;
  return options.envLookup?.(envName)?.trim() || undefined;
}

function parseErrorFromResponse(rawText: string, status: number): GeminiApiError {
  let code: string | undefined;
  let message = `Google Gemini image generation failed (HTTP ${status})`;
  if (rawText.trim()) {
    try {
      const parsed = JSON.parse(rawText) as {
        error?: { code?: number; status?: string; message?: string };
      };
      if (parsed?.error) {
        code = parsed.error.status ?? (parsed.error.code !== undefined ? String(parsed.error.code) : undefined);
        if (parsed.error.message) {
          message = `[${status}] ${parsed.error.message}`;
        }
      }
    } catch {
      message = `[${status}] ${rawText.slice(0, 400)}`;
    }
  }
  return new GeminiApiError(message, { status, code });
}

/**
 * 调用 Google Gemini Native Image 或 Imagen 端点生成图片。
 *
 * @author ding.shichen
 */
export async function generateGeminiImages(
  config: ModelConfig,
  input: GeminiImageGenerationInput,
  options: ModelFactoryOptions = {}
): Promise<GeminiImageGenerationResult> {
  const apiKey = resolveApiKey(config, options);
  if (!apiKey) {
    throw new Error(`Missing API key for Google Gemini image model ${config.model}`);
  }
  const rawBaseUrl = config.baseUrl?.trim().replace(/\/+$/, "") || undefined;
  const viaControlPlaneGateway = Boolean(options.gatewayRetry || options.resolveGatewayToken);
  const directEndpoint = resolveGeminiDirectEndpointConfig(
    rawBaseUrl,
    options.fetchImpl ?? globalThis.fetch,
    viaControlPlaneGateway
  );
  const baseUrl = directEndpoint.baseUrl;
  const fetchImpl =
    options.gatewayRetry || options.resolveGatewayToken
      ? createResilientGatewayFetch(options.fetchImpl ?? globalThis.fetch, {
          ...(options.gatewayRetry ? {} : { maxRetries: 0 }),
          ...(options.resolveGatewayToken
            ? {
                resolveAuthToken: options.resolveGatewayToken,
                authHeaderMode: "x-goog-api-key"
              }
            : {})
        })
      : (directEndpoint.fetchImpl ?? options.fetchImpl ?? globalThis.fetch);

  const maxAllowed = Math.max(1, Math.min(16, config.imageGenerationConfig?.maxCount ?? 4));
  const requestedCount = Math.max(1, Math.min(maxAllowed, Math.floor(input.count ?? 1)));
  const aspectRatio = input.aspectRatio?.trim() || config.imageGenerationConfig?.defaultAspectRatio;
  const resolution = input.resolution?.trim() || config.imageGenerationConfig?.defaultResolution;

  const postJson = async (url: string, body: unknown): Promise<Response> => {
    const baseHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(options.extraHeaders ?? {})
    };
    const serialized = JSON.stringify(body);
    let res = await fetchImpl(url, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "x-goog-api-key": apiKey
      },
      body: serialized,
      ...(input.signal ? { signal: input.signal } : {})
    });
    if (
      !res.ok &&
      (res.status === 401 || res.status === 403) &&
      !viaControlPlaneGateway &&
      Boolean(baseUrl)
    ) {
      const errText = await res.clone().text().catch(() => "");
      if (!isExpiredLlmGatewayTokenErrorText(errText)) {
        res = await fetchImpl(url, {
          method: "POST",
          headers: {
            ...baseHeaders,
            Authorization: `Bearer ${apiKey}`
          },
          body: serialized,
          ...(input.signal ? { signal: input.signal } : {})
        });
      }
    }
    if (!res.ok) {
      const rawText = await res.text().catch(() => "");
      throw parseErrorFromResponse(rawText, res.status);
    }
    return res;
  };

  if (isImagenModel(config.model)) {
    const url = buildGeminiEndpointUrl({
      baseUrl,
      model: config.model,
      action: "predict"
    });
    const reqBody: ImagenPredictRequest = {
      instances: [{ prompt: input.prompt }],
      parameters: {
        sampleCount: requestedCount,
        ...(aspectRatio ? { aspectRatio } : {})
      }
    };
    const res = await postJson(url, reqBody);
    const data = (await res.json()) as ImagenPredictResponse;
    if (data.error) {
      throw new GeminiApiError(
        data.error.message || "Imagen predict error",
        {
          status: typeof data.error.code === "number" ? data.error.code : undefined,
          code: data.error.status
        }
      );
    }
    const images: GeminiGeneratedImage[] = [];
    for (const item of data.predictions ?? []) {
      if (typeof item.bytesBase64Encoded === "string" && item.bytesBase64Encoded.trim()) {
        images.push({
          mimeType: item.mimeType?.trim() || "image/png",
          base64Data: item.bytesBase64Encoded.replace(/\s+/g, "")
        });
      }
    }
    return {
      images,
      model: config.model
    };
  }

  // Gemini Native Image (:generateContent)
  const url = buildGeminiEndpointUrl({
    baseUrl,
    model: config.model,
    action: "generateContent"
  });
  const imageConfig: GeminiImageConfig = {};
  if (aspectRatio) imageConfig.aspectRatio = aspectRatio;
  if (resolution && /^(?:1K|2K|4K)$/i.test(resolution)) {
    imageConfig.imageSize = resolution.toUpperCase();
  }

  const userParts: GeminiPart[] = [{ text: input.prompt }];
  for (const ref of input.referenceImages ?? []) {
    if (ref.base64Data && ref.mimeType) {
      userParts.push({
        inlineData: {
          mimeType: ref.mimeType,
          data: ref.base64Data.replace(/\s+/g, "")
        }
      });
    }
  }

  const reqBody: GeminiGenerateContentRequest = {
    contents: [{ role: "user", parts: userParts }],
    generationConfig: {
      responseModalities: ["TEXT", "IMAGE"],
      ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {})
    }
  };

  const images: GeminiGeneratedImage[] = [];
  const textNotes: string[] = [];
  let lastUsage: GeminiGenerateContentResponse["usageMetadata"] | undefined;

  for (let round = 0; round < requestedCount && images.length < requestedCount; round += 1) {
    const res = await postJson(url, reqBody);
    const data = (await res.json()) as GeminiGenerateContentResponse;
    if (data.error) {
      throw new GeminiApiError(
        data.error.message || "Gemini image generation error",
        {
          status: typeof data.error.code === "number" ? data.error.code : undefined,
          code: data.error.status
        }
      );
    }
    if (data.usageMetadata) {
      lastUsage = data.usageMetadata;
    }
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    for (const part of parts) {
      if (part.thought === true) continue;
      if (part.inlineData?.data) {
        images.push({
          mimeType: part.inlineData.mimeType || "image/png",
          base64Data: part.inlineData.data.replace(/\s+/g, "")
        });
      } else if (typeof part.text === "string" && part.text.trim()) {
        textNotes.push(part.text.trim());
      }
    }
    // 单次请求已产出至少 1 张且未要求多张时直接结束
    if (requestedCount === 1) break;
  }

  return {
    images: images.slice(0, requestedCount),
    ...(textNotes.length > 0 ? { text: textNotes.join("\n") } : {}),
    model: config.model,
    ...(lastUsage ? { usageMetadata: lastUsage } : {})
  };
}
