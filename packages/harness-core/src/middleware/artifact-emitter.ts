import { tool } from "@langchain/core/tools";
import { createMiddleware } from "langchain";
import { z } from "zod";
import type { HarnessEvent } from "@tracking-harness/protocol";
import { createId, nowIso } from "../utils/id.js";

/**
 * Registers the `emit_artifact` tool to publish structured Artifacts
 * (Markdown, HTML, React, SVG, Chart, Code) into the split-screen Preview/Code pane.
 */
export function createArtifactEmitterMiddleware(emit: (event: HarnessEvent) => void) {
  const versionMap = new Map<string, number>();

  const emitArtifactTool = tool(
    async (input) => {
      const key = `${input.kind}:${input.title}`;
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
