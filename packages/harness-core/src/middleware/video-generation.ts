/**
 * 原生视频生成内置工具中间件（`generate_video`）：
 * 当可用模型列表中存在已启用且输出模态包含 `video` 的 Google Gemini / OpenAI 协议模型时动态挂载，
 * 统一支持 Google Gemini Veo（`:predictLongRunning` 异步轮询与下载）与 OpenAI `/videos` 异步视频生成，
 * 遵循中控配置的默认生视频模型，生成的视频落盘至工作区并发出 `file.produced` 终稿交付事件。
 *
 * @author ding.shichen
 */
import { tool } from "@langchain/core/tools";
import { createMiddleware } from "langchain";
import { z } from "zod";
import {
  ArtifactDeliveryRoleSchema,
  inferImageMimeTypeFromFilename,
  resolveModelOutputModalities,
  type ArtifactDeliveryRole,
  type IFileSystemDriver,
  type ModelConfig
} from "@tracking-harness/protocol";
import { normalizeWorkspaceVirtualPath } from "../backends/driver-backend-adapter.js";
import { generateGeminiVideos } from "../models/gemini-video-generator.js";
import { generateOpenAIVideos } from "../models/openai-video-generator.js";
import type { ModelFactoryOptions } from "../models/provider-factory.js";
import { createId, normalizePosixPath } from "../utils/id.js";

export interface VideoGenerationTargetResolution {
  config: ModelConfig;
  factoryOptions: ModelFactoryOptions;
}

export interface VideoGenerationMiddlewareOptions {
  /** 当前会话/工作区可用的已启用生视频模型候选列表（可含中控系统级默认模型）。 */
  availableVideoModels: readonly ModelConfig[];
  /** 中控配置的组织级默认生视频模型 ID（优先级高于当前主会话模型）。 */
  defaultModelId?: string;
  /** 当前主会话模型 ID（未配置组织默认生视频模型且主模型支持生视频时作为兜底）。 */
  preferredModelId?: string;
  /** 按模型 ID 解析实际执行目标（直连或中控网关 + 短期令牌解析器）。 */
  resolveTarget: (modelId: string) => VideoGenerationTargetResolution;
  /** 目标工作区文件系统驱动（用于读取首帧参考图与写入生成视频）。 */
  fsDriver: IFileSystemDriver;
  /** 当 fsDriver 根已隔离在子目录（如 Worker `/work/<shortName>`）时，自动剥离重复工单前缀。 */
  stripVirtualPrefix?: string;
  /** 视频落盘后的事件通知回调（通常发射 `file.produced`）。 */
  onVideoProduced: (info: {
    path: string;
    name: string;
    mimeType: string;
    sizeBytes: number;
    deliveryRole: ArtifactDeliveryRole;
    deliverableId?: string;
  }) => void;
  /** 获取当前运行的中止信号（可选）。 */
  getAbortSignal?: () => AbortSignal | undefined;
  /** 轮询间隔毫秒数（可选，测试可注入 0）。 */
  pollIntervalMs?: number;
  /** 轮询总超时毫秒数（可选）。 */
  timeoutMs?: number;
  /** 自定义 sleep 实现（可选，供测试注入）。 */
  sleepImpl?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
}

const VIDEO_GEN_PROVIDERS = new Set(["google-genai", "openai", "openai-responses"]);

const SENSITIVE_OR_TRAVERSAL_RE =
  /(^|\/)\.\.(\/|$)|(^|\/)\.git(\/|$)|(^|\/)\.env(\.|$)|(^|\/)\.ssh(\/|$)/i;

function extensionForVideoMime(mimeType: string): string {
  const lower = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  switch (lower) {
    case "video/webm":
      return "webm";
    case "video/quicktime":
      return "mov";
    default:
      return "mp4";
  }
}

async function resolveSafeMediaVirtualPath(
  rawPath: string,
  fsDriver: Pick<IFileSystemDriver, "getRootPath" | "exists">,
  options: { mode: "read" | "write"; stripVirtualPrefix?: string }
): Promise<string> {
  const trimmed = rawPath.trim().replaceAll("\\", "/");
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error(`非法路径：${rawPath}`);
  }
  if (SENSITIVE_OR_TRAVERSAL_RE.test(trimmed)) {
    throw new Error(`禁止访问受限或越界路径：${rawPath}`);
  }
  const normalized = await normalizeWorkspaceVirtualPath(trimmed, fsDriver, {
    allowWorkspaceAlias: options.mode === "read",
    ...(options.stripVirtualPrefix ? { stripVirtualPrefix: options.stripVirtualPrefix } : {})
  });
  if (/^\/?[A-Za-z]:(?:\/|$)/.test(normalized)) {
    throw new Error(`非法路径：${rawPath}`);
  }
  if (SENSITIVE_OR_TRAVERSAL_RE.test(normalized)) {
    throw new Error(`禁止访问受限或越界路径：${rawPath}`);
  }
  if (options.mode === "write" && normalized === "/") {
    throw new Error(`非法路径：${rawPath}`);
  }
  return normalized;
}

function buildOutputPath(
  validatedPath: string | undefined,
  index: number,
  total: number,
  mimeType: string
): string {
  const ext = extensionForVideoMime(mimeType);
  if (!validatedPath?.trim()) {
    return `/generated/video_${Date.now()}_${createId("vid")}.${ext}`;
  }
  const safe = normalizePosixPath(validatedPath);
  if (total <= 1) {
    return safe;
  }
  const dotIdx = safe.lastIndexOf(".");
  const slashIdx = safe.lastIndexOf("/");
  if (dotIdx > slashIdx) {
    return `${safe.slice(0, dotIdx)}_${index + 1}${safe.slice(dotIdx)}`;
  }
  return `${safe}_${index + 1}.${ext}`;
}

/**
 * 构建 `generate_video` 视频生成中间件；无可用 Gemini Veo / OpenAI 生视频模型时返回空工具列表。
 *
 * @author ding.shichen
 */
export function createVideoGenerationMiddleware(options: VideoGenerationMiddlewareOptions) {
  const videoModels = options.availableVideoModels.filter(
    (m) =>
      m.enabled &&
      VIDEO_GEN_PROVIDERS.has(m.provider) &&
      resolveModelOutputModalities(m).includes("video")
  );
  if (videoModels.length === 0) {
    return createMiddleware({
      name: "VideoGenerationMiddleware",
      tools: []
    });
  }

  const resolvedDefaultModel =
    (options.defaultModelId && videoModels.find((m) => m.id === options.defaultModelId)) ||
    (options.preferredModelId && videoModels.find((m) => m.id === options.preferredModelId)) ||
    videoModels[0]!;
  const modelSummary = videoModels.map((m) => `${m.id} (${m.label})`).join(", ");

  const generateVideoTool = tool(
    async (input) => {
      try {
        const chosenId = input.model_id?.trim() || resolvedDefaultModel.id;
        if (!videoModels.some((m) => m.id === chosenId)) {
          return JSON.stringify({
            ok: false,
            error: `指定的生视频模型不可用或未启用：${chosenId}。可用模型：${modelSummary}`
          });
        }

        // 在提交上游视频生成请求之前先静态校验并归一化显式输出路径，避免无效请求与计费
        const validatedOutputPath =
          input.output_path !== undefined && input.output_path.trim()
            ? await resolveSafeMediaVirtualPath(input.output_path, options.fsDriver, {
                mode: "write",
                stripVirtualPrefix: options.stripVirtualPrefix
              })
            : undefined;

        let referenceImage: { mimeType: string; base64Data: string; filename?: string } | undefined;
        if (input.reference_image_path?.trim()) {
          const safeRef = await resolveSafeMediaVirtualPath(
            input.reference_image_path,
            options.fsDriver,
            {
              mode: "read",
              stripVirtualPrefix: options.stripVirtualPrefix
            }
          );
          let bytes: Uint8Array | null = null;
          if (options.fsDriver.readBinary) {
            bytes = await options.fsDriver.readBinary(safeRef).catch(() => null);
          }
          if (!bytes || bytes.byteLength === 0) {
            return JSON.stringify({
              ok: false,
              error: `无法读取参考图片：${safeRef}`
            });
          }
          const mimeType = inferImageMimeTypeFromFilename(safeRef) || "image/png";
          const filename = safeRef.split("/").pop() || undefined;
          referenceImage = {
            mimeType,
            base64Data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
              "base64"
            ),
            ...(filename ? { filename } : {})
          };
        }

        const resolved = options.resolveTarget(chosenId);
        const signal = options.getAbortSignal?.();
        const result =
          resolved.config.provider === "google-genai"
            ? await generateGeminiVideos(
                resolved.config,
                {
                  prompt: input.prompt,
                  aspectRatio: input.aspect_ratio,
                  resolution: input.resolution,
                  durationSeconds: input.duration_seconds,
                  referenceImage,
                  signal,
                  pollIntervalMs: options.pollIntervalMs,
                  timeoutMs: options.timeoutMs,
                  sleepImpl: options.sleepImpl
                },
                resolved.factoryOptions
              )
            : await generateOpenAIVideos(
                resolved.config,
                {
                  prompt: input.prompt,
                  aspectRatio: input.aspect_ratio,
                  resolution: input.resolution,
                  durationSeconds: input.duration_seconds,
                  referenceImage,
                  signal,
                  pollIntervalMs: options.pollIntervalMs,
                  timeoutMs: options.timeoutMs,
                  sleepImpl: options.sleepImpl
                },
                resolved.factoryOptions
              );

        if (result.videos.length === 0) {
          return JSON.stringify({
            ok: false,
            error: "模型未返回任何视频数据。",
            model: result.model
          });
        }

        const deliveryRole: ArtifactDeliveryRole = input.delivery_role ?? "final";
        const deliverableId = input.deliverable_id?.trim() || undefined;
        const saved: Array<{ path: string; name: string; mimeType: string; sizeBytes: number }> = [];
        const failed: Array<{ path: string; error: string }> = [];

        for (let i = 0; i < result.videos.length; i += 1) {
          if (signal?.aborted) {
            return JSON.stringify({
              ok: false,
              aborted: true,
              error: "视频生成已取消。"
            });
          }
          const vid = result.videos[i]!;
          const outPath = buildOutputPath(validatedOutputPath, i, result.videos.length, vid.mimeType);
          const buf = Buffer.from(vid.bytes.buffer, vid.bytes.byteOffset, vid.bytes.byteLength);
          const useBinaryWrite = typeof options.fsDriver.writeBinary === "function";
          const fallbackText = useBinaryWrite
            ? ""
            : `[base64:${vid.mimeType}]\n${buf.toString("base64")}`;
          let writeError: string | undefined;
          try {
            const writeRes = useBinaryWrite
              ? await options.fsDriver.writeBinary!(outPath, buf)
              : await options.fsDriver.write(outPath, fallbackText);
            if (writeRes && typeof writeRes === "object" && "error" in writeRes && writeRes.error) {
              writeError = String(writeRes.error);
            }
          } catch (writeErr) {
            writeError = writeErr instanceof Error ? writeErr.message : String(writeErr);
          }
          if (writeError) {
            failed.push({ path: outPath, error: writeError });
            continue;
          }
          const writtenSizeBytes = useBinaryWrite
            ? buf.byteLength
            : Buffer.byteLength(fallbackText, "utf8");
          const name = outPath.split("/").pop() || outPath;
          options.onVideoProduced({
            path: outPath,
            name,
            mimeType: vid.mimeType,
            sizeBytes: writtenSizeBytes,
            deliveryRole,
            ...(deliverableId ? { deliverableId } : {})
          });
          saved.push({
            path: outPath,
            name,
            mimeType: vid.mimeType,
            sizeBytes: writtenSizeBytes
          });
        }

        if (failed.length > 0) {
          const failureSummary = failed.map((item) => `${item.path}: ${item.error}`).join("；");
          return JSON.stringify({
            ok: false,
            ...(saved.length > 0 ? { partial: true } : {}),
            model: result.model,
            videos: saved,
            failed,
            error:
              saved.length > 0
                ? `部分生成视频写入工作区失败（成功 ${saved.length} 个，失败 ${failed.length} 个）：${failureSummary}。上游视频生成已完成，请勿无条件重试生成请求，请先检查输出路径或磁盘空间。`
                : `写入生成视频失败（共 ${failed.length} 个）：${failureSummary}。上游视频生成已完成，请先修正输出路径或磁盘空间问题，避免盲目重复提交生成请求。`
          });
        }

        return JSON.stringify({
          ok: true,
          model: result.model,
          videos: saved
        });
      } catch (err) {
        return JSON.stringify({
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    },
    {
      name: "generate_video",
      description: `Generate videos using configured Google Gemini Veo / OpenAI video models (default: ${resolvedDefaultModel.id} (${resolvedDefaultModel.label}); available: ${modelSummary}) and save them into the workspace. Omit model_id to use the configured default model. Supports optional workspace reference_image_path for image-to-video generation.`,
      schema: z.object({
        prompt: z.string().min(1),
        model_id: z.string().min(1).optional(),
        aspect_ratio: z.string().min(1).optional(),
        resolution: z.string().min(1).optional(),
        duration_seconds: z.number().int().min(1).max(600).optional(),
        reference_image_path: z.string().min(1).optional(),
        output_path: z.string().min(1).optional(),
        delivery_role: ArtifactDeliveryRoleSchema.optional(),
        deliverable_id: z.string().min(1).optional()
      })
    }
  );

  return createMiddleware({
    name: "VideoGenerationMiddleware",
    tools: [generateVideoTool]
  });
}
