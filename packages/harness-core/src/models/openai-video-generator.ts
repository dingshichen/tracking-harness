/**
 * OpenAI 协议异步视频生成客户端（`POST /videos` + `GET /videos/:id` 轮询 + `GET /videos/:id/content` 下载）。
 *
 * - 支持 `openai` 与 `openai-responses` 协议模型，兼容官方 Sora API、中转站与中控透明网关；
 * - 无参考图走 JSON `POST /videos`，含首帧参考图走 `multipart/form-data`（`input_reference`）；
 * - 轮询阶段复用 `createResilientGatewayFetch` 支持中控短期令牌无感续期与 `AbortSignal` 取消。
 *
 * @author ding.shichen
 */
import type { ModelConfig } from "@tracking-harness/protocol";
import { createResilientGatewayFetch, sleepWithAbort } from "../utils/resilient-gateway-fetch.js";
import type { ModelFactoryOptions } from "./provider-factory.js";

export interface OpenAIGeneratedVideo {
  mimeType: string;
  bytes: Uint8Array;
}

export interface OpenAIVideoGenerationInput {
  prompt: string;
  aspectRatio?: string;
  resolution?: string;
  durationSeconds?: number;
  referenceImage?: { mimeType: string; base64Data: string; filename?: string };
  signal?: AbortSignal;
  pollIntervalMs?: number;
  timeoutMs?: number;
  sleepImpl?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
}

export interface OpenAIVideoGenerationResult {
  videos: OpenAIGeneratedVideo[];
  model: string;
  jobId?: string;
}

interface OpenAIVideoJobResponse {
  id?: string;
  status?: string;
  error?: {
    message?: string;
    code?: string;
  } | null;
  url?: string;
}

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_VIDEO_POLL_INTERVAL_MS = 5_000;
const DEFAULT_VIDEO_TIMEOUT_MS = 10 * 60_000;

function resolveApiKey(config: ModelConfig, options: ModelFactoryOptions): string | undefined {
  const direct = config.apiKey?.trim();
  if (direct) return direct;
  const envName = config.apiKeyEnv?.trim();
  if (!envName) return undefined;
  return options.envLookup?.(envName)?.trim() || undefined;
}

function resolveOpenAIVideoSize(aspectRatio?: string, resolution?: string): string | undefined {
  const rawRes = resolution?.trim();
  if (rawRes && /^\d{3,4}x\d{3,4}$/i.test(rawRes)) {
    return rawRes.toLowerCase();
  }
  const ar = aspectRatio?.trim();
  const isHighRes = rawRes?.toLowerCase() === "1080p" || rawRes?.toLowerCase() === "4k";
  if (ar === "9:16" || ar === "3:4" || ar === "2:3") {
    return isHighRes ? "1024x1792" : "720x1280";
  }
  if (ar === "16:9" || ar === "4:3" || ar === "3:2" || ar === "21:9") {
    return isHighRes ? "1792x1024" : "1280x720";
  }
  if (ar === "1:1") {
    return "1024x1024";
  }
  if (isHighRes) return "1792x1024";
  if (rawRes?.toLowerCase() === "720p") return "1280x720";
  return undefined;
}

function parseOpenAIVideoError(rawText: string, status: number): Error {
  let msg = `OpenAI video generation failed (HTTP ${status})`;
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

function extensionFromMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
  if (lower.includes("webp")) return "webp";
  return "png";
}

/**
 * 调用 OpenAI `/videos` 异步接口生成视频并下载二进制内容。
 *
 * @author ding.shichen
 */
export async function generateOpenAIVideos(
  config: ModelConfig,
  input: OpenAIVideoGenerationInput,
  options: ModelFactoryOptions = {}
): Promise<OpenAIVideoGenerationResult> {
  const apiKey = resolveApiKey(config, options);
  if (!apiKey) {
    throw new Error(`Missing API key for OpenAI video model ${config.model}`);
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

  const sleepImpl = input.sleepImpl ?? sleepWithAbort;
  const pollIntervalMs = Math.max(0, input.pollIntervalMs ?? DEFAULT_VIDEO_POLL_INTERVAL_MS);
  const timeoutMs = Math.max(1_000, input.timeoutMs ?? DEFAULT_VIDEO_TIMEOUT_MS);

  const size = resolveOpenAIVideoSize(
    input.aspectRatio || config.videoGenerationConfig?.defaultAspectRatio,
    input.resolution || config.videoGenerationConfig?.defaultResolution
  );
  const durationSeconds =
    input.durationSeconds ?? config.videoGenerationConfig?.defaultDurationSeconds;

  const baseHeaders: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${apiKey}`,
    ...(options.extraHeaders ?? {})
  };

  let submitRes: Response;
  if (input.referenceImage) {
    const form = new FormData();
    form.append("model", config.model);
    form.append("prompt", input.prompt);
    if (size) form.append("size", size);
    if (durationSeconds !== undefined) form.append("seconds", String(Math.round(durationSeconds)));
    const bytes = Buffer.from(input.referenceImage.base64Data.replace(/\s+/g, ""), "base64");
    const mime = input.referenceImage.mimeType || "image/png";
    const fileName = input.referenceImage.filename || `reference.${extensionFromMime(mime)}`;
    form.append("input_reference", new Blob([bytes], { type: mime }), fileName);

    submitRes = await fetchImpl(`${baseUrl}/videos`, {
      method: "POST",
      headers: baseHeaders,
      body: form,
      ...(input.signal ? { signal: input.signal } : {})
    });
  } else {
    const payload: Record<string, unknown> = {
      model: config.model,
      prompt: input.prompt
    };
    if (size) payload.size = size;
    if (durationSeconds !== undefined) payload.seconds = String(Math.round(durationSeconds));

    submitRes = await fetchImpl(`${baseUrl}/videos`, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload),
      ...(input.signal ? { signal: input.signal } : {})
    });
  }

  if (!submitRes.ok) {
    const rawText = await submitRes.text().catch(() => "");
    throw parseOpenAIVideoError(rawText, submitRes.status);
  }

  let job = (await submitRes.json()) as OpenAIVideoJobResponse;
  const jobId = job.id?.trim();
  if (!jobId) {
    throw new Error("OpenAI 视频生成未返回任务 ID，无法查询进度。");
  }

  const deadline = Date.now() + timeoutMs;
  const isTerminalDone = (status?: string) => {
    const s = status?.trim().toLowerCase();
    return s === "completed" || s === "succeeded";
  };
  const isTerminalFailed = (status?: string) => {
    const s = status?.trim().toLowerCase();
    return s === "failed" || s === "cancelled" || s === "canceled" || s === "expired";
  };

  while (!isTerminalDone(job.status)) {
    if (isTerminalFailed(job.status)) {
      throw new Error(job.error?.message || `OpenAI 视频生成失败（状态：${job.status}）`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`视频生成超时（超过 ${Math.round(timeoutMs / 1000)} 秒）。`);
    }
    await sleepImpl(pollIntervalMs, input.signal);
    const pollRes = await fetchImpl(`${baseUrl}/videos/${encodeURIComponent(jobId)}`, {
      method: "GET",
      headers: baseHeaders,
      ...(input.signal ? { signal: input.signal } : {})
    });
    if (!pollRes.ok) {
      const rawText = await pollRes.text().catch(() => "");
      throw parseOpenAIVideoError(rawText, pollRes.status);
    }
    job = (await pollRes.json()) as OpenAIVideoJobResponse;
  }

  const contentRes = await fetchImpl(`${baseUrl}/videos/${encodeURIComponent(jobId)}/content`, {
    method: "GET",
    headers: {
      ...baseHeaders,
      Accept: "video/mp4, application/octet-stream, */*"
    },
    ...(input.signal ? { signal: input.signal } : {})
  });
  if (!contentRes.ok) {
    const rawText = await contentRes.text().catch(() => "");
    throw parseOpenAIVideoError(rawText, contentRes.status);
  }
  const mimeType = contentRes.headers.get("content-type")?.split(";")[0]?.trim() || "video/mp4";
  const bytes = new Uint8Array(await contentRes.arrayBuffer());

  return {
    videos: bytes.byteLength > 0 ? [{ mimeType, bytes }] : [],
    model: config.model,
    jobId
  };
}
