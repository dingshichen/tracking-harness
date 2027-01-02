/**
 * Google Gemini Veo 异步视频生成客户端（`:predictLongRunning` + Operation 轮询 + 安全下载）。
 *
 * - 支持中控网关透明代理（`createResilientGatewayFetch` + `x-goog-api-key` 短期令牌动态续期，长轮询不因 TTL 过期失败）；
 * - 托管模式下将上游返回的文件下载 URI（`/v1beta/files/...`）安全重写到中控网关路径，避免沙箱直接接触上游 API Key；
 * - 兼容直接返回 `bytesBase64Encoded` 或 `video.uri` 两种结果格式。
 *
 * @author ding.shichen
 */
import type { ModelConfig } from "@tracking-harness/protocol";
import { isExpiredLlmGatewayTokenErrorText } from "../utils/gateway-token.js";
import { createResilientGatewayFetch, sleepWithAbort } from "../utils/resilient-gateway-fetch.js";
import type {
  VeoOperationResponse,
  VeoPredictLongRunningRequest,
  VeoPredictParameters
} from "./gemini-api-types.js";
import { buildGeminiEndpointUrl, GeminiApiError } from "./gemini-chat-model.js";
import {
  resolveGeminiDirectEndpointConfig,
  type ModelFactoryOptions
} from "./provider-factory.js";

export interface GeminiGeneratedVideo {
  mimeType: string;
  bytes: Uint8Array;
}

export interface GeminiVideoGenerationInput {
  prompt: string;
  aspectRatio?: string;
  resolution?: string;
  durationSeconds?: number;
  referenceImage?: { mimeType: string; base64Data: string };
  signal?: AbortSignal;
  pollIntervalMs?: number;
  timeoutMs?: number;
  sleepImpl?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
}

export interface GeminiVideoGenerationResult {
  videos: GeminiGeneratedVideo[];
  model: string;
  operationName?: string;
}

const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
const DEFAULT_VIDEO_POLL_INTERVAL_MS = 5_000;
const DEFAULT_VIDEO_TIMEOUT_MS = 10 * 60_000;

function resolveApiKey(config: ModelConfig, options: ModelFactoryOptions): string | undefined {
  const direct = config.apiKey?.trim();
  if (direct) return direct;
  const envName = config.apiKeyEnv?.trim();
  if (!envName) return undefined;
  return options.envLookup?.(envName)?.trim() || undefined;
}

function parseGeminiError(rawText: string, status: number): GeminiApiError {
  let code: string | undefined;
  let message = `Google Gemini video generation failed (HTTP ${status})`;
  if (rawText.trim()) {
    try {
      const parsed = JSON.parse(rawText) as {
        error?: { code?: number; status?: string; message?: string };
      };
      if (parsed?.error) {
        code =
          parsed.error.status ??
          (parsed.error.code !== undefined ? String(parsed.error.code) : undefined);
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

function buildGeminiOperationUrl(baseUrl: string | undefined, operationName: string): string {
  const cleanBase = (baseUrl?.trim() || DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, "");
  const cleanName = operationName.trim().replace(/^\/+/, "");
  if (/^v\d+(?:beta|alpha)?\//i.test(cleanName)) {
    const baseVerMatch = cleanBase.match(/\/(v\d+(?:beta|alpha)?)$/i);
    if (baseVerMatch?.[1]) {
      const stripped = cleanName.replace(new RegExp(`^${baseVerMatch[1]}\\/`, "i"), "");
      return `${cleanBase}/${stripped}`;
    }
    return `${cleanBase}/${cleanName}`;
  }
  if (/\/v\d+(?:beta|alpha)?$/i.test(cleanBase)) {
    return `${cleanBase}/${cleanName}`;
  }
  return `${cleanBase}/v1beta/${cleanName}`;
}

function rewriteVideoDownloadUrlForGateway(
  rawUri: string,
  baseUrl: string | undefined,
  viaControlPlaneGateway: boolean
): { url: string; attachAuth: boolean } {
  const trimmed = rawUri.trim();
  if (!viaControlPlaneGateway) {
    // 直连模式下，仅在目标 URI 与配置的 Gemini 基址（或官方域名）同源时附加 API Key
    try {
      const parsed = new URL(trimmed);
      const expectedOrigin = new URL(baseUrl?.trim() || DEFAULT_GEMINI_BASE_URL).origin;
      return {
        url: trimmed,
        attachAuth: parsed.origin === expectedOrigin
      };
    } catch {
      return { url: trimmed, attachAuth: false };
    }
  }

  // 托管网关模式下，将上游 /v1beta/files/... 或 /v1/files/... 路径重写回中控网关代理下载
  const cleanBase = (baseUrl?.trim() || "").replace(/\/+$/, "");
  if (cleanBase) {
    try {
      const parsed = new URL(trimmed);
      const pathMatch = parsed.pathname.match(/\/(v\d+(?:beta|alpha)?\/files\/.+)$/i);
      const relativeMatch = parsed.pathname.match(/\/(files\/.+)$/i);
      const search = new URLSearchParams(parsed.search);
      search.delete("key");
      const qs = search.toString();
      if (pathMatch?.[1]) {
        return {
          url: `${cleanBase}/${pathMatch[1]}${qs ? `?${qs}` : ""}`,
          attachAuth: true
        };
      }
      if (relativeMatch?.[1]) {
        return {
          url: `${cleanBase}/v1beta/${relativeMatch[1]}${qs ? `?${qs}` : ""}`,
          attachAuth: true
        };
      }
    } catch {
      // 非完整 URL 时按相对路径处理
      const cleanRel = trimmed.replace(/^\/+/, "");
      if (cleanRel) {
        return {
          url: `${cleanBase}/${cleanRel}`,
          attachAuth: true
        };
      }
    }
  }
  return { url: trimmed, attachAuth: false };
}

/**
 * 调用 Google Gemini Veo 异步接口生成视频并下载结果字节。
 *
 * @author ding.shichen
 */
export async function generateGeminiVideos(
  config: ModelConfig,
  input: GeminiVideoGenerationInput,
  options: ModelFactoryOptions = {}
): Promise<GeminiVideoGenerationResult> {
  const apiKey = resolveApiKey(config, options);
  if (!apiKey) {
    throw new Error(`Missing API key for Google Gemini video model ${config.model}`);
  }
  const rawBaseUrl = config.baseUrl?.trim().replace(/\/+$/, "") || undefined;
  const viaControlPlaneGateway = Boolean(options.gatewayRetry || options.resolveGatewayToken);
  const rawFetch = options.fetchImpl ?? globalThis.fetch;
  const directEndpoint = resolveGeminiDirectEndpointConfig(
    rawBaseUrl,
    rawFetch,
    viaControlPlaneGateway
  );
  const baseUrl = directEndpoint.baseUrl;
  const fetchImpl =
    options.gatewayRetry || options.resolveGatewayToken
      ? createResilientGatewayFetch(rawFetch, {
          ...(options.gatewayRetry ? {} : { maxRetries: 0 }),
          ...(options.resolveGatewayToken
            ? {
                resolveAuthToken: options.resolveGatewayToken,
                authHeaderMode: "x-goog-api-key"
              }
            : {})
        })
      : (directEndpoint.fetchImpl ?? rawFetch);

  const sleepImpl = input.sleepImpl ?? sleepWithAbort;
  const pollIntervalMs = Math.max(0, input.pollIntervalMs ?? DEFAULT_VIDEO_POLL_INTERVAL_MS);
  const timeoutMs = Math.max(1_000, input.timeoutMs ?? DEFAULT_VIDEO_TIMEOUT_MS);

  const sendRequest = async (
    url: string,
    init: { method: "GET" | "POST"; body?: string; accept?: string; attachAuth?: boolean }
  ): Promise<Response> => {
    const attachAuth = init.attachAuth !== false;
    const baseHeaders: Record<string, string> = {
      Accept: init.accept ?? "application/json",
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(attachAuth ? (options.extraHeaders ?? {}) : {})
    };
    const headers: Record<string, string> = {
      ...baseHeaders,
      ...(attachAuth ? { "x-goog-api-key": apiKey } : {})
    };
    let res = await (attachAuth ? fetchImpl : rawFetch)(url, {
      method: init.method,
      headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(input.signal ? { signal: input.signal } : {})
    });
    if (
      attachAuth &&
      !res.ok &&
      (res.status === 401 || res.status === 403) &&
      !viaControlPlaneGateway &&
      Boolean(baseUrl)
    ) {
      const errText = await res.clone().text().catch(() => "");
      if (!isExpiredLlmGatewayTokenErrorText(errText)) {
        res = await fetchImpl(url, {
          method: init.method,
          headers: {
            ...baseHeaders,
            Authorization: `Bearer ${apiKey}`
          },
          ...(init.body !== undefined ? { body: init.body } : {}),
          ...(input.signal ? { signal: input.signal } : {})
        });
      }
    }
    if (!res.ok) {
      const rawText = await res.text().catch(() => "");
      throw parseGeminiError(rawText, res.status);
    }
    return res;
  };

  const aspectRatio = input.aspectRatio?.trim() || config.videoGenerationConfig?.defaultAspectRatio;
  const resolution = input.resolution?.trim() || config.videoGenerationConfig?.defaultResolution;
  const durationSeconds =
    input.durationSeconds ?? config.videoGenerationConfig?.defaultDurationSeconds;

  const parameters: VeoPredictParameters = {
    sampleCount: 1,
    ...(aspectRatio ? { aspectRatio } : {}),
    ...(resolution ? { resolution } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {})
  };
  const reqBody: VeoPredictLongRunningRequest = {
    instances: [
      {
        prompt: input.prompt,
        ...(input.referenceImage
          ? {
              image: {
                bytesBase64Encoded: input.referenceImage.base64Data.replace(/\s+/g, ""),
                mimeType: input.referenceImage.mimeType || "image/png"
              }
            }
          : {})
      }
    ],
    ...(Object.keys(parameters).length > 0 ? { parameters } : {})
  };

  const submitUrl = buildGeminiEndpointUrl({
    baseUrl,
    model: config.model,
    action: "predictLongRunning"
  });
  const submitRes = await sendRequest(submitUrl, {
    method: "POST",
    body: JSON.stringify(reqBody)
  });
  let operation = (await submitRes.json()) as VeoOperationResponse;
  if (operation.error) {
    throw new GeminiApiError(operation.error.message || "Veo video generation error", {
      status: typeof operation.error.code === "number" ? operation.error.code : undefined,
      code: operation.error.status
    });
  }

  const operationName = operation.name?.trim();
  const deadline = Date.now() + timeoutMs;
  while (operation.done !== true) {
    if (!operationName) {
      throw new GeminiApiError("Veo 未返回异步操作标识（operation.name），无法轮询生成状态。");
    }
    if (Date.now() >= deadline) {
      throw new GeminiApiError(`视频生成超时（超过 ${Math.round(timeoutMs / 1000)} 秒）。`);
    }
    await sleepImpl(pollIntervalMs, input.signal);
    const pollUrl = buildGeminiOperationUrl(baseUrl, operationName);
    const pollRes = await sendRequest(pollUrl, { method: "GET" });
    operation = (await pollRes.json()) as VeoOperationResponse;
    if (operation.error) {
      throw new GeminiApiError(operation.error.message || "Veo video generation failed", {
        status: typeof operation.error.code === "number" ? operation.error.code : undefined,
        code: operation.error.status
      });
    }
  }

  const samples = [
    ...(operation.response?.generateVideoResponse?.generatedSamples ?? []),
    ...(operation.response?.generatedVideos ?? [])
  ];
  const videos: GeminiGeneratedVideo[] = [];

  for (const sample of samples) {
    const vid = sample.video;
    if (!vid) continue;
    if (typeof vid.bytesBase64Encoded === "string" && vid.bytesBase64Encoded.trim()) {
      videos.push({
        mimeType: vid.mimeType?.trim() || "video/mp4",
        bytes: Buffer.from(vid.bytesBase64Encoded.replace(/\s+/g, ""), "base64")
      });
      continue;
    }
    if (typeof vid.uri === "string" && vid.uri.trim()) {
      const target = rewriteVideoDownloadUrlForGateway(vid.uri, baseUrl, viaControlPlaneGateway);
      const downloadRes = await sendRequest(target.url, {
        method: "GET",
        accept: "video/mp4, application/octet-stream, */*",
        attachAuth: target.attachAuth
      });
      const mimeType =
        downloadRes.headers.get("content-type")?.split(";")[0]?.trim() ||
        vid.mimeType?.trim() ||
        "video/mp4";
      const buf = new Uint8Array(await downloadRes.arrayBuffer());
      if (buf.byteLength > 0) {
        videos.push({ mimeType, bytes: buf });
      }
    }
  }

  // 兼容部分中转直接将视频放在 response.predictions 中
  if (videos.length === 0) {
    for (const pred of operation.response?.predictions ?? []) {
      if (typeof pred.bytesBase64Encoded === "string" && pred.bytesBase64Encoded.trim()) {
        videos.push({
          mimeType: pred.mimeType?.trim() || "video/mp4",
          bytes: Buffer.from(pred.bytesBase64Encoded.replace(/\s+/g, ""), "base64")
        });
      } else if (typeof pred.uri === "string" && pred.uri.trim()) {
        const target = rewriteVideoDownloadUrlForGateway(pred.uri, baseUrl, viaControlPlaneGateway);
        const downloadRes = await sendRequest(target.url, {
          method: "GET",
          accept: "video/mp4, application/octet-stream, */*",
          attachAuth: target.attachAuth
        });
        const mimeType =
          downloadRes.headers.get("content-type")?.split(";")[0]?.trim() ||
          pred.mimeType?.trim() ||
          "video/mp4";
        const buf = new Uint8Array(await downloadRes.arrayBuffer());
        if (buf.byteLength > 0) {
          videos.push({ mimeType, bytes: buf });
        }
      }
    }
  }

  if (videos.length === 0) {
    const filteredReasons = operation.response?.generateVideoResponse?.raiMediaFilteredReasons;
    if (filteredReasons && filteredReasons.length > 0) {
      throw new GeminiApiError(`视频生成被安全策略过滤：${filteredReasons.join("；")}`);
    }
  }

  return {
    videos,
    model: config.model,
    ...(operationName ? { operationName } : {})
  };
}
