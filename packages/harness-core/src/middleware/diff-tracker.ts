import { createTwoFilesPatch, structuredPatch } from "diff";
import { createMiddleware } from "langchain";
import type { HarnessEvent, IFileSystemDriver } from "@tracking-harness/protocol";
import { createId, normalizePosixPath, nowIso } from "../utils/id.js";

/**
 * Wraps `write_file` and `edit_file` tool calls to record accurate line-level diffs
 * (`+additions -deletions` + unified patch) for inline review & diff comments.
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

      const targetPath = normalizePosixPath(rawPath);
      let beforeContent = "";
      try {
        if (await fsDriver.exists(targetPath)) {
          beforeContent = await fsDriver.read(targetPath, 0, 5000);
        }
      } catch {
        beforeContent = "";
      }

      const toolMessage = await handler(request);

      let afterContent = "";
      try {
        if (await fsDriver.exists(targetPath)) {
          afterContent = await fsDriver.read(targetPath, 0, 5000);
        }
      } catch {
        afterContent = beforeContent;
      }

      if (afterContent !== beforeContent) {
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
            timestamp: nowIso()
          }
        });
      }

      return toolMessage;
    }
  });
}
