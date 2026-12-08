import { tool } from "@langchain/core/tools";
import { createMiddleware } from "langchain";
import { z } from "zod";
import {
  ArtifactDeliveryRoleSchema,
  type HarnessEvent,
  type HarnessEventEnvelope
} from "@tracking-harness/protocol";
import { createId, nowIso } from "../utils/id.js";

function resolveVersionMapKey(title: string, deliverableId?: string): string {
  const id = deliverableId?.trim();
  return id ? `id:${id}` : title;
}

/**
 * 从会话既有持久化事件流中按稳定交付身份（优先 `deliverableId`，无则回退标题）重建最大版本号映射，
 * 用于在跨回合或守护进程重启后继续保持版本号严格单调递增。
 *
 * @author ding.shichen
 */
export function buildArtifactVersionMap(events: readonly HarnessEventEnvelope[]): Map<string, number> {
  const versions = new Map<string, number>();
  for (const env of events) {
    if (env.event.type !== "artifact.emitted") continue;
    const { title, version, deliverableId } = env.event.artifact;
    const key = resolveVersionMapKey(title, deliverableId);
    const prev = versions.get(key) ?? 0;
    if (version > prev) {
      versions.set(key, version);
    }
  }
  return versions;
}

/** 产物中间件把已有文件登记为最终交付物时调用的校验回调。 */
export interface ArtifactEmitterMiddlewareOptions {
  /**
   * 显式将工作区/任务目录中已存在的文件声明为本回合交付终稿（`deliveryRole: "final"`）。
   */
  onDeliverFile?: (input: {
    filePath: string;
    deliverableId?: string;
    title?: string;
  }) => Promise<
    | { path: string; name: string; sizeBytes?: number; mimeType?: string }
    | { error: string }
  >;
}

/**
 * 注册 `emit_artifact`（与可选 `deliver_file`）工具，用于发布结构化交付物与标记终稿交付文件。
 */
export function createArtifactEmitterMiddleware(
  emit: (event: HarnessEvent) => void,
  initialVersions?: ReadonlyMap<string, number> | Record<string, number>,
  options?: ArtifactEmitterMiddlewareOptions
) {
  const versionMap = new Map<string, number>();
  if (initialVersions instanceof Map) {
    for (const [k, v] of initialVersions) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) {
        versionMap.set(k, v);
      }
    }
  } else if (initialVersions && typeof initialVersions === "object") {
    for (const [k, v] of Object.entries(initialVersions)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) {
        versionMap.set(k, v);
      }
    }
  }

  const emitArtifactTool = tool(
    async (input) => {
      // 优先按稳定 deliverableId 聚合版本号（兼容跨版本改标题）；无 deliverableId 时按标题聚合
      const deliverableId = input.deliverable_id?.trim() || undefined;
      const deliveryRole = input.delivery_role ?? "final";
      const key = resolveVersionMapKey(input.title, deliverableId);
      const nextVersion = (versionMap.get(key) ?? 0) + 1;
      versionMap.set(key, nextVersion);
      const artifactId = createId("art");
      emit({
        type: "artifact.emitted",
        artifact: {
          artifactId,
          title: input.title,
          kind: input.kind,
          language: input.language,
          content: input.content,
          version: nextVersion,
          filePath: input.filePath,
          deliveryRole,
          ...(deliverableId ? { deliverableId } : {}),
          createdAt: nowIso()
        }
      });
      return JSON.stringify({
        artifactId,
        title: input.title,
        version: nextVersion,
        deliveryRole,
        ...(deliverableId ? { deliverableId } : {})
      });
    },
    {
      name: "emit_artifact",
      description:
        "Publish a structured visual or code artifact (markdown report, interactive html, react component, svg diagram, chart json, or code file) to the UI Artifacts panel. Set delivery_role='intermediate' for scratch drafts that should not appear as deliverable cards; reuse deliverable_id when revising the same deliverable.",
      schema: z.object({
        title: z.string(),
        kind: z.enum(["markdown", "html", "react", "svg", "chart", "code", "json"]),
        language: z.string().optional(),
        content: z.string(),
        filePath: z.string().optional(),
        delivery_role: ArtifactDeliveryRoleSchema.optional(),
        deliverable_id: z.string().min(1).optional()
      })
    }
  );

  const tools = [emitArtifactTool];

  if (options?.onDeliverFile) {
    const onDeliverFile = options.onDeliverFile;
    const deliverFileTool = tool(
      async (input) => {
        const deliverableId = input.deliverable_id?.trim() || undefined;
        const res = await onDeliverFile({
          filePath: input.file_path,
          ...(deliverableId ? { deliverableId } : {}),
          ...(input.title?.trim() ? { title: input.title.trim() } : {})
        });
        return JSON.stringify(res);
      },
      {
        name: "deliver_file",
        description:
          "Mark an existing workspace file (for example, a generated document, spreadsheet, image, or page) as a final deliverable for the user in this turn. Reuse the same deliverable_id when replacing an earlier version of the same deliverable.",
        schema: z.object({
          file_path: z.string().min(1),
          deliverable_id: z.string().min(1).optional(),
          title: z.string().min(1).optional()
        })
      }
    );
    tools.push(deliverFileTool as never);
  }

  return createMiddleware({
    name: "ArtifactEmitterMiddleware",
    tools
  });
}
