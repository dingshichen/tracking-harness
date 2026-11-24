import { tool } from "@langchain/core/tools";
import { createMiddleware } from "langchain";
import { z } from "zod";
import type { HarnessEvent, HarnessEventEnvelope } from "@tracking-harness/protocol";
import { createId, nowIso } from "../utils/id.js";

/**
 * 从会话既有持久化事件流中按产物标题重建最大版本号映射，
 * 用于在跨回合或守护进程重启后继续保持版本号严格单调递增。
 *
 * @author ding.shichen
 */
export function buildArtifactVersionMap(events: readonly HarnessEventEnvelope[]): Map<string, number> {
  const versions = new Map<string, number>();
  for (const env of events) {
    if (env.event.type !== "artifact.emitted") continue;
    const { title, version } = env.event.artifact;
    const prev = versions.get(title) ?? 0;
    if (version > prev) {
      versions.set(title, version);
    }
  }
  return versions;
}

/**
 * 注册 `emit_artifact` 工具，用于发布结构化 Artifacts
 * （Markdown、HTML、React、SVG、Chart、Code）到分屏 Preview/Code 面板。
 */
export function createArtifactEmitterMiddleware(
  emit: (event: HarnessEvent) => void,
  initialVersions?: ReadonlyMap<string, number> | Record<string, number>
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
      // 按标题与 UI 版本下拉框一致聚合计数，确保同名跨类型产物也严格单调递增（v1 -> v2 -> v3）
      const key = input.title;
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
          createdAt: nowIso()
        }
      });
      return JSON.stringify({
        artifactId,
        title: input.title,
        version: nextVersion
      });
    },
    {
      name: "emit_artifact",
      description:
        "Publish a structured visual or code artifact (markdown report, interactive html, react component, svg diagram, chart json, or code file) to the UI Artifacts panel.",
      schema: z.object({
        title: z.string(),
        kind: z.enum(["markdown", "html", "react", "svg", "chart", "code", "json"]),
        language: z.string().optional(),
        content: z.string(),
        filePath: z.string().optional()
      })
    }
  );

  return createMiddleware({
    name: "ArtifactEmitterMiddleware",
    tools: [emitArtifactTool]
  });
}
