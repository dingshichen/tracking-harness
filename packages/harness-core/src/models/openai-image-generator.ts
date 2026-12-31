/**
 * OpenAI 协议原生生图与图生图编辑客户端（`/images/generations` 与 `/images/edits`）。
 *
 * - 支持 `openai` 与 `openai-responses` 协议模型，兼容官方接口、中转站与中控透明网关；
 * - 无参考图走 JSON `POST /images/generations`，含参考图走 `multipart/form-data` `POST /images/edits`；
 * - 兼容 `b64_json` 与临时 `url` 两种返回形式，自动根据宽高比与画质配置映射 `size` / `quality`。
 *
 * @author ding.shichen
 */
import type { ModelConfig } from "@tracking-harness/protocol";
import { createResilientGatewayFetch } from "../utils/resilient-gateway-fetch.js";
import type { ModelFactoryOptions } from "./provider-factory.js";

export interface OpenAIGeneratedImage {
  mimeType: string;
  base64Data: string;
  revisedPrompt?: string;
}

export interface OpenAIImageGenerationInput {
  prompt: string;
  aspectRatio?: string;
  resolution?: string;
  quality?: string;
  count?: number;
  referenceImages?: Array<{ mimeType: string; base64Data: string; filename?: string }>;
  signal?: AbortSignal;
}

export interface OpenAIImageGenerationResult {
  images: OpenAIGeneratedImage[];
  text?: string;
  model: string;
}

interface OpenAIImageApiResponse {
  data?: Array<{
    b64_json?: string;
    url?: string;
    revised_prompt?: string;
  }>;
  output_format?: string;
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
}

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

function resolveApiKey(config: ModelConfig, options: ModelFactoryOptions): string | undefined {
  const direct = config.apiKey?.trim();
  if (direct) return direct;
  const envName = config.apiKeyEnv?.trim();
  if (!envName) return undefined;
  return options.envLookup?.(envName)?.trim() || undefined;
}

function isGptImageFamily(modelKey: string): boolean {
  return /^gpt-image-/i.test(modelKey.trim());
}

function isDallE3(modelKey: string): boolean {
  return /^dall-e-3/i.test(modelKey.trim());
}

const PIXEL_SIZE_RE = /^\d{3,4}x\d{3,4}$/i;

function resolveOpenAIImageSize(
  modelKey: string,
  aspectRatio?: string,
  resolution?: string
): string | undefined {
  const rawRes = resolution?.trim();
  if (rawRes && PIXEL_SIZE_RE.test(rawRes)) {
    return rawRes.toLowerCase();
  }
  const ar = aspectRatio?.trim();
  if (!ar) return undefined;
  if (isDallE3(modelKey)) {
    if (ar === "16:9" || ar === "3:2" || ar === "4:3" || ar === "21:9") return "1792x1024";
    if (ar === "9:16" || ar === "2:3" || ar === "3:4") return "1024x1792";
    return "1024x1024";
  }
  if (isGptImageFamily(modelKey)) {
    if (ar === "16:9" || ar === "3:2" || ar === "4:3" || ar === "21:9") return "1536x1024";
    if (ar === "9:16" || ar === "2:3" || ar === "3:4") return "1024x1536";
    return "1024x1024";
  }
  if (ar === "1:1") return "1024x1024";
  if (ar === "16:9" || ar === "3:2" || ar === "4:3" || ar === "21:9") return "1536x1024";
  if (ar === "9:16" || ar === "2:3" || ar === "3:4") return "1024x1536";
  return undefined;
}

/**
 * 按优先级合并单次请求与模型默认尺寸：
 * 显式像素分辨率 > 显式宽高比 > 模型默认分辨率/默认宽高比，防止默认像素尺寸覆盖本次指定的宽高比。
 *
 * @author ding.shichen
 */
function resolveOpenAIImageSizeForRequest(
  modelKey: string,
  explicitAspectRatio?: string,
  explicitResolution?: string,
  defaultAspectRatio?: string,
  defaultResolution?: string
): string | undefined {
  const reqAr = explicitAspectRatio?.trim() || undefined;
  const reqRes = explicitResolution?.trim() || undefined;
  if (reqRes && PIXEL_SIZE_RE.test(reqRes)) {
    return reqRes.toLowerCase();
  }
  if (reqAr) {
    return resolveOpenAIImageSize(modelKey, reqAr, reqRes);
  }
  return resolveOpenAIImageSize(modelKey, defaultAspectRatio, reqRes ?? defaultResolution);
}

function resolveOpenAIImageQuality(modelKey: string, rawQuality?: string): string | undefined {
  const q = rawQuality?.trim().toLowerCase();
  if (!q) return undefined;
  if (isGptImageFamily(modelKey)) {
    if (q === "hd") return "high";
    if (q === "standard") return "medium";
    if (q === "low" || q === "medium" || q === "high" || q === "auto") return q;
    return undefined;
  }
  if (isDallE3(modelKey)) {
    if (q === "high") return "hd";
    if (q === "low" || q === "medium") return "standard";
    if (q === "hd" || q === "standard") return q;
    return undefined;
  }
  return q;
}

function parseOpenAIError(rawText: string, status: number): Error {
  let msg = `OpenAI image generation failed (HTTP ${status})`;
  if (rawText.trim()) {
    try {
      const parsed = JSON.parse(rawText) as { error?: { message?: string } };
      if (parsed?.error?.message) {
        msg = `[${status}] ${parsed.error.message}`;
      } else {
        msg = `[${status}] ${rawText.slice(0, 400)}`;
      }
    } catch {
      msg = `[${status}] ${rawText.slice(0, 400)}`;
    }
  }
  return new Error(msg);
}

function inferOutputMimeType(outputFormat?: string): string {
  const lower = outputFormat?.trim().toLowerCase();
  if (lower === "jpeg" || lower === "jpg") return "image/jpeg";
  if (lower === "webp") return "image/webp";
  return "image/png";
}

function extensionFromMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
  if (lower.includes("webp")) return "webp";
  return "png";
}

/**
 * 调用 OpenAI 协议生图或参考图编辑端点生成图片。
 *
 * @author ding.shichen
 */
export async function generateOpenAIImages(
  config: ModelConfig,
  input: OpenAIImageGenerationInput,
  options: ModelFactoryOptions = {}
): Promise<OpenAIImageGenerationResult> {
  const apiKey = resolveApiKey(config, options);
  if (!apiKey) {
    throw new Error(`Missing API key for OpenAI image model ${config.model}`);
  }
  const baseUrl = (config.baseUrl?.trim() || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, "");
  const rawFetch = options.fetchImpl ?? globalThis.fetch;
  const fetchImpl =
    options.gatewayRetry || options.resolveGatewayToken
      ? createResilientGatewayFetch(rawFetch, {
          ...(options.gatewayRetry ? {} : { maxRetries: 0 }),
          ...(options.resolveGatewayToken
            ? {
                resolveAuthToken: options.resolveGatewayToken,
                authHeaderMode: "bearer"
              }
            : {})
        })
      : rawFetch;

  const maxAllowed = Math.max(1, Math.min(16, config.imageGenerationConfig?.maxCount ?? 4));
  const requestedCount = Math.max(1, Math.min(maxAllowed, Math.floor(input.count ?? 1)));
  const size = resolveOpenAIImageSizeForRequest(
    config.model,
    input.aspectRatio,
    input.resolution,
    config.imageGenerationConfig?.defaultAspectRatio,
    config.imageGenerationConfig?.defaultResolution
  );
  const quality = resolveOpenAIImageQuality(
    config.model,
    input.quality || config.imageGenerationConfig?.defaultQuality
  );

  const hasReferences = Boolean(input.referenceImages && input.referenceImages.length > 0);
  const baseHeaders: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${apiKey}`,
    ...(options.extraHeaders ?? {})
  };

  let res: Response;
  if (hasReferences) {
    const form = new FormData();
    form.append("model", config.model);
    form.append("prompt", input.prompt);
    form.append("n", String(requestedCount));
    if (size) form.append("size", size);
    if (quality) form.append("quality", quality);
    if (!isGptImageFamily(config.model)) {
      form.append("response_format", "b64_json");
    }
    const refs = input.referenceImages ?? [];
    const fieldName = refs.length > 1 ? "image[]" : "image";
    refs.forEach((ref, idx) => {
      const bytes = Buffer.from(ref.base64Data.replace(/\s+/g, ""), "base64");
      const ext = extensionFromMime(ref.mimeType || "image/png");
      const fileName = ref.filename || `reference_${idx + 1}.${ext}`;
      const blob = new Blob([bytes], { type: ref.mimeType || "image/png" });
      form.append(fieldName, blob, fileName);
    });
    res = await fetchImpl(`${baseUrl}/images/edits`, {
      method: "POST",
      headers: baseHeaders,
      body: form,
      ...(input.signal ? { signal: input.signal } : {})
    });
  } else {
    const payload: Record<string, unknown> = {
      model: config.model,
      prompt: input.prompt,
      n: requestedCount
    };
    if (size) payload.size = size;
    if (quality) payload.quality = quality;
    if (!isGptImageFamily(config.model)) {
      payload.response_format = "b64_json";
    }
    res = await fetchImpl(`${baseUrl}/images/generations`, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload),
      ...(input.signal ? { signal: input.signal } : {})
    });
  }

  if (!res.ok) {
    const rawText = await res.text().catch(() => "");
    throw parseOpenAIError(rawText, res.status);
  }

  const data = (await res.json()) as OpenAIImageApiResponse;
  if (data.error?.message) {
    throw new Error(data.error.message);
  }

  const defaultMime = inferOutputMimeType(data.output_format);
  const images: OpenAIGeneratedImage[] = [];
  const notes: string[] = [];

  for (const item of data.data ?? []) {
    if (item.revised_prompt?.trim()) {
      notes.push(item.revised_prompt.trim());
    }
    if (typeof item.b64_json === "string" && item.b64_json.trim()) {
      images.push({
        mimeType: defaultMime,
        base64Data: item.b64_json.replace(/\s+/g, ""),
        ...(item.revised_prompt ? { revisedPrompt: item.revised_prompt } : {})
      });
      continue;
    }
    if (typeof item.url === "string" && item.url.trim()) {
      const downloadRes = await rawFetch(item.url.trim(), {
        method: "GET",
        ...(input.signal ? { signal: input.signal } : {})
      });
      if (!downloadRes.ok) {
        throw new Error(`下载 OpenAI 生成图片失败（HTTP ${downloadRes.status}）`);
      }
      const mimeType =
        downloadRes.headers.get("content-type")?.split(";")[0]?.trim() || defaultMime;
      const buf = Buffer.from(await downloadRes.arrayBuffer());
      if (buf.byteLength > 0) {
        images.push({
          mimeType,
          base64Data: buf.toString("base64"),
          ...(item.revised_prompt ? { revisedPrompt: item.revised_prompt } : {})
        });
      }
    }
  }

  return {
    images: images.slice(0, requestedCount),
    ...(notes.length > 0 ? { text: notes.join("\n") } : {}),
    model: config.model
  };
}
