/**
 * 原生图片生成内置工具中间件（`generate_image`）：
 * 当可用模型列表中存在已启用且输出模态包含 `image` 的 Google Gemini / OpenAI 协议模型时动态挂载，
 * 统一支持 Gemini Native Image、Imagen `:predict` 与 OpenAI `/images/generations` & `/images/edits`，
 * 遵循中控配置的默认生图模型，生成的图片通过工作区文件系统落盘并发出 `file.produced` 终稿交付事件。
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
import { generateGeminiImages } from "../models/gemini-image-generator.js";
import { generateOpenAIImages } from "../models/openai-image-generator.js";
import type { ModelFactoryOptions } from "../models/provider-factory.js";
import { createId, normalizePosixPath } from "../utils/id.js";

export interface ImageGenerationTargetResolution {
  config: ModelConfig;
  factoryOptions: ModelFactoryOptions;
}

export interface ImageGenerationMiddlewareOptions {
  /** 当前会话/工作区可用的已启用生图模型候选列表（可含中控系统级默认模型）。 */
  availableImageModels: readonly ModelConfig[];
  /** 中控配置的组织级默认生图模型 ID（优先级高于当前主会话模型）。 */
  defaultModelId?: string;
  /** 当前主会话模型 ID（未配置组织默认生图模型且当前主模型支持生图时作为兜底）。 */
  preferredModelId?: string;
  /** 按模型 ID 解析实际执行目标（直连或中控网关 + 短期令牌解析器）。 */
  resolveTarget: (modelId: string) => ImageGenerationTargetResolution;
  /** 目标工作区文件系统驱动（用于读取参考图与写入生成图片）。 */
  fsDriver: IFileSystemDriver;
  /** 当 fsDriver 根已隔离在子目录（如 Worker `/work/<shortName>`）时，自动剥离重复工单前缀。 */
  stripVirtualPrefix?: string;
  /** 图片落盘后的事件通知回调（通常发射 `file.produced`）。 */
  onImageProduced: (info: {
    path: string;
    name: string;
    mimeType: string;
    sizeBytes: number;
    deliveryRole: ArtifactDeliveryRole;
    deliverableId?: string;
  }) => void;
  /** 获取当前运行的中止信号（可选）。 */
  getAbortSignal?: () => AbortSignal | undefined;
}

const IMAGE_GEN_PROVIDERS = new Set(["google-genai", "openai", "openai-responses"]);

const SENSITIVE_OR_TRAVERSAL_RE =
  /(^|\/)\.\.(\/|$)|(^|\/)\.git(\/|$)|(^|\/)\.env(\.|$)|(^|\/)\.ssh(\/|$)/i;

function extensionForMimeType(mimeType: string): string {
  const lower = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  switch (lower) {
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/svg+xml":
      return "svg";
    default:
      return "png";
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
  const ext = extensionForMimeType(mimeType);
  if (!validatedPath?.trim()) {
    return `/generated/image_${Date.now()}_${createId("img")}.${ext}`;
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

function resolveEffectiveAbortSignal(
  configSignal?: AbortSignal,
  runtimeSignal?: AbortSignal
): AbortSignal | undefined {
  if (configSignal && runtimeSignal) {
    return configSignal === runtimeSignal
      ? configSignal
      : AbortSignal.any([configSignal, runtimeSignal]);
  }
  return configSignal ?? runtimeSignal;
}

const IMAGE_GENERATION_ABORTED_RESULT = JSON.stringify({
  ok: false,
  error: "已取消图片生成。"
});

/**
 * 构建 `generate_image` 图片生成中间件；无可用 Gemini/Imagen 生图模型时返回空工具列表。
 *
 * @author ding.shichen
 */
export function createImageGenerationMiddleware(options: ImageGenerationMiddlewareOptions) {
  const imageModels = options.availableImageModels.filter(
    (m) =>
      m.enabled &&
      IMAGE_GEN_PROVIDERS.has(m.provider) &&
      resolveModelOutputModalities(m).includes("image")
  );
  if (imageModels.length === 0) {
    return createMiddleware({
      name: "ImageGenerationMiddleware",
      tools: []
    });
  }

  const resolvedDefaultModel =
    (options.defaultModelId && imageModels.find((m) => m.id === options.defaultModelId)) ||
    (options.preferredModelId && imageModels.find((m) => m.id === options.preferredModelId)) ||
    imageModels[0]!;
  const modelSummary = imageModels.map((m) => `${m.id} (${m.label})`).join(", ");

  const generateImageTool = tool(
    async (input, config) => {
      const signal = resolveEffectiveAbortSignal(config?.signal, options.getAbortSignal?.());
      try {
        if (signal?.aborted) {
          return IMAGE_GENERATION_ABORTED_RESULT;
        }
        const chosenId = input.model_id?.trim() || resolvedDefaultModel.id;
        if (!imageModels.some((m) => m.id === chosenId)) {
          return JSON.stringify({
            ok: false,
            error: `指定的生图模型不可用或未启用：${chosenId}。可用模型：${modelSummary}`
          });
        }

        // 在调用上游供应商之前先静态校验并归一化显式输出路径，避免因路径受限或非法产生无效计费请求
        const validatedOutputPath =
          input.output_path !== undefined && input.output_path.trim()
            ? await resolveSafeMediaVirtualPath(input.output_path, options.fsDriver, {
                mode: "write",
                stripVirtualPrefix: options.stripVirtualPrefix
              })
            : undefined;

        const referenceImages: Array<{ mimeType: string; base64Data: string; filename?: string }> =
          [];
        for (const refPath of input.reference_image_paths ?? []) {
          if (signal?.aborted) {
            return IMAGE_GENERATION_ABORTED_RESULT;
          }
          const safeRef = await resolveSafeMediaVirtualPath(refPath, options.fsDriver, {
            mode: "read",
            stripVirtualPrefix: options.stripVirtualPrefix
          });
          let bytes: Uint8Array | null = null;
          if (options.fsDriver.readBinary) {
            bytes = await options.fsDriver.readBinary(safeRef).catch(() => null);
          }
          if (signal?.aborted) {
            return IMAGE_GENERATION_ABORTED_RESULT;
          }
          if (!bytes || bytes.byteLength === 0) {
            return JSON.stringify({
              ok: false,
              error: `无法读取参考图片：${safeRef}`
            });
          }
          const mimeType = inferImageMimeTypeFromFilename(safeRef) || "image/png";
          const filename = safeRef.split("/").pop() || undefined;
          referenceImages.push({
            mimeType,
            base64Data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
              "base64"
            ),
            ...(filename ? { filename } : {})
          });
        }

        if (signal?.aborted) {
          return IMAGE_GENERATION_ABORTED_RESULT;
        }

        const resolved = options.resolveTarget(chosenId);
        const result =
          resolved.config.provider === "google-genai"
            ? await generateGeminiImages(
                resolved.config,
                {
                  prompt: input.prompt,
                  aspectRatio: input.aspect_ratio,
                  resolution: input.resolution,
                  count: input.count,
                  referenceImages,
                  signal
                },
                resolved.factoryOptions
              )
            : await generateOpenAIImages(
                resolved.config,
                {
                  prompt: input.prompt,
                  aspectRatio: input.aspect_ratio,
                  resolution: input.resolution,
                  quality: input.quality,
                  count: input.count,
                  referenceImages,
                  signal
                },
                resolved.factoryOptions
              );

        if (signal?.aborted) {
          return IMAGE_GENERATION_ABORTED_RESULT;
        }

        if (result.images.length === 0) {
          return JSON.stringify({
            ok: false,
            error: result.text || "模型未返回任何图片数据。",
            model: result.model
          });
        }

        const deliveryRole: ArtifactDeliveryRole = input.delivery_role ?? "final";
        const deliverableId = input.deliverable_id?.trim() || undefined;
        const saved: Array<{ path: string; name: string; mimeType: string; sizeBytes: number }> = [];
        const failed: Array<{ path: string; error: string }> = [];

        for (let i = 0; i < result.images.length; i += 1) {
          if (signal?.aborted) {
            return IMAGE_GENERATION_ABORTED_RESULT;
          }
          const img = result.images[i]!;
          const outPath = buildOutputPath(validatedOutputPath, i, result.images.length, img.mimeType);
          const bytes = Buffer.from(img.base64Data, "base64");
          const useBinaryWrite = typeof options.fsDriver.writeBinary === "function";
          const fallbackText = useBinaryWrite
            ? ""
            : `[base64:${img.mimeType}]\n${img.base64Data}`;
          let writeError: string | undefined;
          try {
            const writeRes = useBinaryWrite
              ? await options.fsDriver.writeBinary!(outPath, bytes)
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
          if (signal?.aborted) {
            return IMAGE_GENERATION_ABORTED_RESULT;
          }
          const writtenSizeBytes = useBinaryWrite
            ? bytes.byteLength
            : Buffer.byteLength(fallbackText, "utf8");
          const name = outPath.split("/").pop() || outPath;
          options.onImageProduced({
            path: outPath,
            name,
            mimeType: img.mimeType,
            sizeBytes: writtenSizeBytes,
            deliveryRole,
            ...(deliverableId ? { deliverableId } : {})
          });
          saved.push({
            path: outPath,
            name,
            mimeType: img.mimeType,
            sizeBytes: writtenSizeBytes
          });
        }

        if (failed.length > 0) {
          const failureSummary = failed.map((item) => `${item.path}: ${item.error}`).join("；");
          return JSON.stringify({
            ok: false,
            ...(saved.length > 0 ? { partial: true } : {}),
            model: result.model,
            ...(result.text ? { text: result.text } : {}),
            images: saved,
            failed,
            error:
              saved.length > 0
                ? `部分生成图片写入工作区失败（成功 ${saved.length} 张，失败 ${failed.length} 张）：${failureSummary}。上游图片生成已完成，请勿无条件重试生成请求，请先检查输出路径或磁盘空间。`
                : `写入生成图片失败（共 ${failed.length} 张）：${failureSummary}。上游图片生成已完成，请先修正输出路径或磁盘空间问题，避免盲目重复提交生成请求。`
          });
        }

        return JSON.stringify({
          ok: true,
          model: result.model,
          ...(result.text ? { text: result.text } : {}),
          images: saved
        });
      } catch (err) {
        if (signal?.aborted) {
          return IMAGE_GENERATION_ABORTED_RESULT;
        }
        return JSON.stringify({
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    },
    {
      name: "generate_image",
      description: `Generate or edit images using configured Google Gemini / OpenAI image models (default: ${resolvedDefaultModel.id} (${resolvedDefaultModel.label}); available: ${modelSummary}) and save them into the workspace. Omit model_id to use the configured default model. Supports optional workspace reference_image_paths for image editing.`,
      schema: z.object({
        prompt: z.string().min(1),
        model_id: z.string().min(1).optional(),
        aspect_ratio: z.string().min(1).optional(),
        resolution: z.string().min(1).optional(),
        quality: z.enum(["low", "medium", "high", "standard", "hd", "auto"]).optional(),
        count: z.number().int().min(1).max(16).optional(),
        reference_image_paths: z.array(z.string().min(1)).optional(),
        output_path: z.string().min(1).optional(),
        delivery_role: ArtifactDeliveryRoleSchema.optional(),
        deliverable_id: z.string().min(1).optional()
      })
    }
  );

  return createMiddleware({
    name: "ImageGenerationMiddleware",
    tools: [generateImageTool]
  });
}
