import { createTwoFilesPatch, structuredPatch } from "diff";
import { createMiddleware } from "langchain";
import type { HarnessEvent, IFileSystemDriver } from "@tracking-harness/protocol";
import { normalizeWorkspaceVirtualPath } from "../backends/driver-backend-adapter.js";
import { createId, nowIso } from "../utils/id.js";

async function readFullFileSnapshot(
  fsDriver: IFileSystemDriver,
  targetPath: string
): Promise<{ exists: boolean; content: string }> {
  try {
    const exists = await fsDriver.exists(targetPath);
    if (!exists) {
      return { exists: false, content: "" };
    }
    try {
      const raw = await fsDriver.readRaw(targetPath);
      return { exists: true, content: raw.content.join("\n") };
    } catch {
      return { exists: true, content: await fsDriver.read(targetPath, 0, 5000) };
    }
  } catch {
    return { exists: false, content: "" };
  }
}

/**
 * 封装 `write_file` 和 `edit_file` 工具调用，以记录准确的逐行 Diff
 * （`+additions -deletions` + unified patch + existedBefore），用于行内审查、Diff 评论与检查点文件回退还原。
 */
export function createDiffTrackerMiddleware(
  fsDriver: IFileSystemDriver,
  emit: (event: HarnessEvent) => void
) {
  return createMiddleware({
    name: "DiffTrackerMiddleware",
    wrapToolCall: async (request, handler) => {
      const name = request.toolCall.name;
      if (name !== "write_file" && name !== "edit_file") {
        return handler(request);
      }

      const rawPath =
        (request.toolCall.args?.file_path as string | undefined) ??
        (request.toolCall.args?.path as string | undefined);

      if (!rawPath) {
        return handler(request);
      }

      const targetPath = await normalizeWorkspaceVirtualPath(rawPath, fsDriver, {
        allowWorkspaceAlias: name === "edit_file"
      });
      // `/plans/**`、`/memories/**`、`/scratch/**`、`/skills/**` 属于工作区外虚拟挂载路由，不记入工作区代码 Diff
      if (
        targetPath === "/plans" ||
        targetPath.startsWith("/plans/") ||
        targetPath === "/memories" ||
        targetPath.startsWith("/memories/") ||
        targetPath === "/scratch" ||
        targetPath.startsWith("/scratch/") ||
        targetPath === "/skills" ||
        targetPath.startsWith("/skills/")
      ) {
        return handler(request);
      }
      const beforeSnap = await readFullFileSnapshot(fsDriver, targetPath);
      const beforeContent = beforeSnap.content;

      const toolMessage = await handler(request);

      const afterSnap = await readFullFileSnapshot(fsDriver, targetPath);
      const afterContent = afterSnap.exists ? afterSnap.content : beforeContent;

      if (afterContent !== beforeContent || (!beforeSnap.exists && afterSnap.exists)) {
        const patchObj = structuredPatch(
          targetPath,
          targetPath,
          beforeContent,
          afterContent,
          "before",
          "after"
        );
        let additions = 0;
        let deletions = 0;
        for (const hunk of patchObj.hunks) {
          for (const line of hunk.lines) {
            if (line.startsWith("+")) additions += 1;
            else if (line.startsWith("-")) deletions += 1;
          }
        }
        const patch = createTwoFilesPatch(
          targetPath,
          targetPath,
          beforeContent,
          afterContent,
          "before",
          "after"
        );
        emit({
          type: "diff.recorded",
          diff: {
            diffId: createId("diff"),
            filePath: targetPath,
            additions,
            deletions,
            patch,
            beforeContent,
            afterContent,
            existedBefore: beforeSnap.exists,
            timestamp: nowIso()
          }
        });
      }

      return toolMessage;
    }
  });
}
