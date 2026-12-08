/**
 * 增强型文件系统中间件（替换 Deep Agents 默认 `FilesystemMiddleware`）：
 * 1) `read_file` 实施流式分层读取护栏、`PARTIAL view` 续读指引、PDF 按页渲染及图片缩放压缩；
 * 2) `edit_file` 禁止将 `PARTIAL view` 当作已完整读取，并结合底层驱动实施严格唯一匹配与 UTF-8 校验；
 * 3) `grep` / `glob` 使用 ripgrep 正则引擎、共用 `.gitignore` 忽略规则及明确截断标记；
 * 4) 保持与 Deep Agents `DiffTrackerMiddleware`、`ToolPermissionMiddleware`、`plan` 模式路径权限的完整兼容。
 *
 * @author ding.shichen
 */
import { Command } from "@langchain/langgraph";
import { ToolMessage } from "@langchain/core/messages";
import { tool, type DynamicStructuredTool } from "@langchain/core/tools";
import {
  CompositeBackend,
  createFilesystemMiddleware,
  resolveBackend,
  type BackendProtocolV2,
  type FilesystemPermission,
  type FsToolName,
  type GrepMatch
} from "deepagents/browser";
import {
  ArtifactDeliveryRoleSchema,
  inferBinaryMimeTypeFromFilename,
  type ArtifactDeliveryRole,
  type ReadTextWindowResult
} from "@tracking-harness/protocol";
import { z } from "zod";
import {
  DriverSandboxBackend,
  resolveDriverSandboxBackend
} from "../backends/driver-backend-adapter.js";
import { prepareImageForModel, preparePdfForModel } from "../backends/media-file-reader.js";
import { normalizePosixPath } from "../utils/id.js";

const DEFAULT_READ_LINES = 500;
const DEFAULT_GREP_LIMIT = 200;

interface FileReadRecord {
  fullRead: boolean;
  hasExplicitSlice: boolean;
  onlyAutoPartial: boolean;
  ranges: Array<{ start: number; end: number }>;
}

/**
 * 追踪单个运行上下文中文件的读取完整性，防止模型基于未续读的 `PARTIAL view` 盲改文件。
 *
 * @author ding.shichen
 */
export class FileReadStateTracker {
  private readonly records = new Map<string, FileReadRecord>();

  recordFullRead(filePath: string): void {
    this.records.set(filePath, {
      fullRead: true,
      hasExplicitSlice: false,
      onlyAutoPartial: false,
      ranges: []
    });
  }

  recordPartialRead(
    filePath: string,
    startLine: number,
    endLine: number,
    explicitPagination: boolean
  ): void {
    const prev = this.records.get(filePath);
    if (prev?.fullRead) {
      return;
    }
    const nextRanges = [...(prev?.ranges ?? [])];
    if (explicitPagination && endLine >= startLine) {
      nextRanges.push({ start: startLine, end: endLine });
    }
    const hasExplicitSlice = Boolean(prev?.hasExplicitSlice || explicitPagination);
    this.records.set(filePath, {
      fullRead: false,
      hasExplicitSlice,
      onlyAutoPartial: !hasExplicitSlice,
      ranges: nextRanges
    });
  }

  invalidate(filePath: string): void {
    this.records.delete(filePath);
  }

  getRecord(filePath: string): FileReadRecord | undefined {
    return this.records.get(filePath);
  }
}

function normalizeFilePathInput(input: unknown): unknown {
  if (typeof input === "object" && input !== null && "path" in input && !("file_path" in input)) {
    const { path, ...rest } = input as Record<string, unknown>;
    return {
      ...rest,
      file_path: path
    };
  }
  return input;
}

function makeToolError(toolCallId: string | undefined, toolName: string, content: string): ToolMessage {
  return new ToolMessage({
    content,
    name: toolName,
    tool_call_id: toolCallId ?? "",
    status: "error"
  });
}

function matchPermissionGlob(targetPath: string, pattern: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "__DOUBLE_STAR_SLASH__")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/__DOUBLE_STAR_SLASH__/g, "(?:.*/)?")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^${escaped}$`).test(targetPath);
}

function checkFsPermission(
  permissions: readonly FilesystemPermission[] | undefined,
  operation: "read" | "write",
  canonicalPath: string
): string | null {
  if (!permissions || permissions.length === 0) return null;
  for (const rule of permissions) {
    if (!rule.operations.includes(operation)) continue;
    if (rule.paths.some((pattern) => matchPermissionGlob(canonicalPath, pattern))) {
      if ((rule.mode ?? "allow") === "deny") {
        return `Error: permission denied for ${operation} on ${canonicalPath}`;
      }
      return null;
    }
  }
  return null;
}

function resolveRouteTarget(
  backend: BackendProtocolV2,
  targetPath: string
): { routedBackend: BackendProtocolV2; routedPath: string } {
  const normalized = normalizePosixPath(targetPath);
  if (CompositeBackend.isInstance(backend)) {
    const [routedBackend, routedPath] = backend.resolveBackendForPath(normalized);
    return { routedBackend, routedPath };
  }
  return { routedBackend: backend, routedPath: normalized };
}

/**
 * 通过底层工作区后端将工具入参路径统一转换为规范虚拟路径，确保权限校验、读状态追踪与路由命中同一口径。
 *
 * @author ding.shichen
 */
async function resolveCanonicalToolPath(
  backend: BackendProtocolV2,
  rawPath: string,
  options?: { allowWorkspaceAlias?: boolean }
): Promise<string> {
  const { routedBackend } = resolveRouteTarget(backend, "/");
  const driverBackend =
    resolveDriverSandboxBackend(routedBackend) ?? resolveDriverSandboxBackend(backend);
  if (driverBackend) {
    return driverBackend.normalizePath(rawPath, options);
  }
  return normalizePosixPath(rawPath);
}

function formatLineNumberedWindow(content: string, startLine: number): string {
  if (!content) return "";
  const lines = content.split("\n");
  return lines.map((line, idx) => `${startLine + idx}\t${line}`).join("\n");
}

function formatReadWindowOutput(filePath: string, win: ReadTextWindowResult, requestedLimit: number): string {
  if (win.fileSizeBytes === 0 && win.content === "") {
    return "System reminder: File exists but has empty contents";
  }

  const sizeKb = (win.fileSizeBytes / 1024).toFixed(1);
  const body = formatLineNumberedWindow(win.content, win.startLine);

  if (!win.partial) {
    return `@@ lines ${win.startLine}-${win.endLine} | ${sizeKb} KB | complete @@\n${body}`;
  }

  const headerParts = [
    `[PARTIAL VIEW]`,
    `lines ${win.startLine}-${win.endLine}${win.totalLines !== undefined ? ` of ${win.totalLines}` : ""}`,
    `${sizeKb} KB`
  ];
  if (win.truncatedByBudget) {
    headerParts.push("truncated by size/token budget");
  }

  const nextHints: string[] = [];
  if (win.hasMore && win.nextOffset !== undefined) {
    nextHints.push(
      `To continue reading, call read_file with offset=${win.nextOffset} and limit=${requestedLimit}.`
    );
  }
  if (win.truncatedByBudget) {
    nextHints.push(
      "If remaining context allows reading more at once, pass allow_large=true (still capped at hard safety limits)."
    );
  }
  nextHints.push(
    "This PARTIAL view is NOT treated as having read the full file for edit_file; read the target section explicitly with offset/limit or allow_large=true before editing."
  );

  return `@@ ${headerParts.join(" | ")} @@\n${body}\n\n${nextHints.join(" ")}`;
}

function formatGrepMatchesOutput(
  matches: readonly GrepMatch[],
  outputMode: "files_with_matches" | "content" | "count"
): string {
  if (outputMode === "files_with_matches") {
    return Array.from(new Set(matches.map((m) => m.path))).join("\n");
  }
  if (outputMode === "count") {
    const counts = new Map<string, number>();
    for (const m of matches) {
      counts.set(m.path, (counts.get(m.path) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([file, count]) => `${file}: ${count}`)
      .join("\n");
  }
  return matches.map((m) => `${m.path}:${m.line}: ${m.text}`).join("\n");
}

function doesEditTargetFallInRanges(
  fileContent: string,
  oldString: string,
  ranges: readonly { start: number; end: number }[]
): boolean {
  if (!oldString || ranges.length === 0) return false;
  const idx = fileContent.indexOf(oldString);
  if (idx < 0) return true; // 交给 edit 报精确未找到错误
  const startLine = fileContent.slice(0, idx).split(/\r?\n/).length;
  const spanLines = oldString.split(/\r?\n/).length;
  const endLine = startLine + spanLines - 1;
  return ranges.some((r) => startLine >= r.start && endLine <= r.end);
}

export interface FileWrittenNotification {
  path: string;
  sizeBytes: number;
  deliveryRole: ArtifactDeliveryRole;
  deliverableId?: string;
  toolCallId?: string;
}

export interface EnhancedFilesystemMiddlewareOptions {
  backend: BackendProtocolV2 | ((runtime: unknown) => BackendProtocolV2);
  permissions?: FilesystemPermission[];
  getPermissions?: () => readonly FilesystemPermission[] | undefined;
  tools?: FsToolName[];
  grepMaxCount?: number;
  readTracker?: FileReadStateTracker;
  onFileWritten?: (info: FileWrittenNotification) => void;
}

const READ_FILE_DESC = [
  "Reads a file from the filesystem with built-in size, token, and media guardrails.",
  "- Text files: returns up to 500 lines (and <= 256KB / 25,000 tokens by default). Large files return a `[PARTIAL VIEW]` with `offset`/`limit` continuation instructions instead of loading the entire file into memory.",
  "- Pass `allow_large=true` only when remaining context budget is sufficient (still enforced with hard memory limits).",
  "- A `[PARTIAL VIEW]` is NOT treated as having read the entire file for `edit_file`; read the target section explicitly with `offset`/`limit` or read the full file first.",
  "- PDF files: short PDFs (<= 10 pages and <= 4MB) can be read whole; longer PDFs require `pages` (e.g. `\"1-5\"`, max 20 pages per call).",
  "- Images: automatically downscaled and compressed to fit model limits; oversized files return actionable resize guidance."
].join("\n");

const WRITE_FILE_DESC = [
  "Writes content to a file. Creates the file if it does not exist; overwrites it if it does.",
  "- For existing files, strongly prefer `edit_file` over `write_file` so diffs remain minimal and verifiable.",
  "- Defaults to `delivery_role=\"intermediate\"` (working scratch/code files stay quiet without surfacing deliverable cards). Set `delivery_role=\"final\"` only when the file itself is a deliverable to present to the user, and reuse `deliverable_id` across revisions.",
  "- Rejects malformed encoding or NUL bytes."
].join("\n");

const EDIT_FILE_DESC = [
  "Performs exact, strict string replacements in files.",
  "- You MUST read the file first with `read_file`; a `[PARTIAL VIEW]` cannot be treated as having read the whole file.",
  "- Strict matching (no fuzzy whitespace matching): when `replace_all=false` (default), `old_string` MUST match exactly 1 time. Zero matches or multiple matches fail with guidance to inspect context or set `replace_all=true`.",
  "- Rejects non-UTF-8 files and malformed encoding."
].join("\n");

const GREP_DESC = [
  "Searches file contents using the official ripgrep (`rg`) regular expression engine.",
  "- Supports full ripgrep regex syntax in `pattern`; invalid regex returns an actionable syntax diagnostic rather than empty results.",
  "- Respects `.gitignore` and shares ignore rules (`node_modules`, `.git`, `dist`, etc.) with `glob`. When `path` points directly to a specific file, that file is still searched even if gitignored.",
  "- Paths are virtual paths rooted at `/` (the workspace root, e.g. `/` or `/src`), NOT `/workspace` or host filesystem paths.",
  "- Always prefer `grep` over running `rg` through `execute`."
].join("\n");

const GLOB_DESC = [
  "Finds files matching a glob pattern, sorted by modification time (most recent first).",
  "- Shares the exact same `.gitignore` and ignore rules as `grep`.",
  "- Base `path` is a virtual path rooted at `/` (the workspace root), NOT `/workspace` or host filesystem paths.",
  "- Returns a truncation notice when results exceed the limit."
].join("\n");

const EXECUTE_DESC = [
  "Executes a shell command in the workspace/sandbox and returns combined stdout/stderr with exit code.",
  "- MUST NOT be used as a substitute for `grep` (`rg`/`grep`) or `glob` (`find`). Use the `grep` and `glob` tools directly for code and file search.",
  "- Use `read_file` rather than `cat`/`head`/`tail`."
].join("\n");

/**
 * 构建带搜索、分层读取护栏与严格编辑语义的增强型 `FilesystemMiddleware`。
 *
 * @author ding.shichen
 */
export function createEnhancedFilesystemMiddleware(
  options: EnhancedFilesystemMiddlewareOptions
) {
  const tracker = options.readTracker ?? new FileReadStateTracker();
  const resolvePermissions = (): readonly FilesystemPermission[] | undefined =>
    options.getPermissions ? options.getPermissions() : options.permissions;
  // 底层 createFilesystemMiddleware 禁止在支持 execute 的 CompositeBackend 上接收含 "/**" 的路径规则；
  // 所有文件读写/编辑/删除权限均由本增强中间件的 checkFsPermission 统一强制校验，配合上层 execute 审批规则。
  const baseMiddleware = createFilesystemMiddleware({
    backend: options.backend as never,
    permissions: [],
    tools: options.tools,
    grepMaxCount: options.grepMaxCount ?? DEFAULT_GREP_LIMIT
  });

  const baseTools = (baseMiddleware.tools ?? []) as DynamicStructuredTool[];
  const baseByName = new Map<string, DynamicStructuredTool>();
  for (const t of baseTools) {
    baseByName.set(t.name, t);
  }

  const baseWriteTool = baseByName.get("write_file");
  const baseEditTool = baseByName.get("edit_file");
  const baseExecuteTool = baseByName.get("execute");

  const enhancedReadTool = tool(
    async (input, runtime) => {
      const resolvedBackend = await resolveBackend(options.backend as never, runtime as never);
      const {
        file_path,
        offset: requestedOffset,
        limit: requestedLimit,
        allow_large = false,
        pages
      } = input;

      const normalizedPath = await resolveCanonicalToolPath(resolvedBackend, file_path, {
        allowWorkspaceAlias: true
      });
      const permErr = checkFsPermission(resolvePermissions(), "read", normalizedPath);
      if (permErr) {
        return makeToolError(runtime.toolCall?.id, "read_file", permErr);
      }
      const { routedBackend, routedPath } = resolveRouteTarget(resolvedBackend, normalizedPath);
      const driverBackend = resolveDriverSandboxBackend(routedBackend);
      const binaryMime = inferBinaryMimeTypeFromFilename(normalizedPath);

      if (binaryMime) {
        let rawBytes: Uint8Array | null = null;
        try {
          if (driverBackend) {
            rawBytes = await driverBackend.readBinaryBytes(routedPath);
          }
          if (!rawBytes) {
            const rawRes = await resolvedBackend.read(normalizedPath, 0, 1);
            if (rawRes.error) {
              return makeToolError(runtime.toolCall?.id, "read_file", `Error: ${rawRes.error}`);
            }
            const c = rawRes.content;
            if (ArrayBuffer.isView(c)) {
              rawBytes = new Uint8Array(c.buffer, c.byteOffset, c.byteLength);
            } else if (typeof c === "string") {
              rawBytes = Buffer.from(c, "utf8");
            } else if (c && typeof c === "object") {
              rawBytes = new Uint8Array(Object.values(c as Record<string, number>));
            }
          }
        } catch (err) {
          return makeToolError(
            runtime.toolCall?.id,
            "read_file",
            `Error: ${err instanceof Error ? err.message : String(err)}`
          );
        }

        if (!rawBytes) {
          return makeToolError(
            runtime.toolCall?.id,
            "read_file",
            `Error: Failed to read binary content for '${normalizedPath}'.`
          );
        }

        if (binaryMime === "application/pdf") {
          const pdfResult = await preparePdfForModel({
            rawBytes,
            filePath: normalizedPath,
            pages
          });
          if (!pdfResult.ok) {
            return makeToolError(runtime.toolCall?.id, "read_file", pdfResult.error);
          }
          return pdfResult.blocks;
        }

        if (binaryMime.startsWith("image/")) {
          const imgResult = await prepareImageForModel(rawBytes, binaryMime, normalizedPath);
          if (!imgResult.ok) {
            return makeToolError(runtime.toolCall?.id, "read_file", imgResult.error);
          }
          return imgResult.blocks;
        }

        if (rawBytes.byteLength > 10 * 1024 * 1024) {
          return makeToolError(
            runtime.toolCall?.id,
            "read_file",
            `Error: Binary file '${normalizedPath}' (${(rawBytes.byteLength / (1024 * 1024)).toFixed(1)}MB) exceeds 10MB limit.`
          );
        }
        return [
          {
            type: "file",
            mimeType: binaryMime,
            data: Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength).toString(
              "base64"
            ),
            metadata: {
              filename: normalizedPath.split("/").pop() || "attachment.bin"
            }
          }
        ];
      }

      const explicitPagination = requestedOffset !== undefined || requestedLimit !== undefined;
      const offset = requestedOffset ?? 0;
      const limit = requestedLimit ?? DEFAULT_READ_LINES;

      let windowRes: ReadTextWindowResult;
      try {
        if (driverBackend) {
          windowRes = await driverBackend.readWindow(routedPath, {
            offset,
            limit,
            allowLarge: allow_large
          });
        } else {
          const readRes = await resolvedBackend.read(normalizedPath, offset, limit + 1);
          if (readRes.error) {
            return makeToolError(runtime.toolCall?.id, "read_file", `Error: ${readRes.error}`);
          }
          const text = typeof readRes.content === "string" ? readRes.content : "";
          const lines = text.split("\n");
          const hasMore = lines.length > limit;
          const sliced = hasMore ? lines.slice(0, limit) : lines;
          const joined = sliced.join("\n");
          windowRes = {
            content: joined,
            startLine: offset + 1,
            endLine: joined === "" && offset === 0 ? 0 : offset + sliced.length,
            ...(hasMore ? { nextOffset: offset + sliced.length } : {}),
            hasMore,
            partial: offset > 0 || hasMore,
            truncatedByBudget: false,
            fileSizeBytes: Buffer.byteLength(joined, "utf8")
          };
        }
      } catch (err) {
        return makeToolError(
          runtime.toolCall?.id,
          "read_file",
          `Error: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      if (!windowRes.partial) {
        tracker.recordFullRead(normalizedPath);
      } else {
        tracker.recordPartialRead(
          normalizedPath,
          windowRes.startLine,
          windowRes.endLine,
          explicitPagination
        );
      }

      return [
        {
          type: "text",
          text: formatReadWindowOutput(normalizedPath, windowRes, limit)
        }
      ];
    },
    {
      name: "read_file",
      description: READ_FILE_DESC,
      schema: z.preprocess(
        normalizeFilePathInput,
        z.object({
          file_path: z
            .string()
            .describe("Virtual path rooted at `/` (workspace root, e.g., '/src/index.ts'; do not prepend '/workspace' or host drive paths)"),
          offset: z.coerce
            .number()
            .int()
            .min(0)
            .optional()
            .describe("Line offset to start reading from (0-indexed)"),
          limit: z.coerce
            .number()
            .int()
            .positive()
            .optional()
            .describe("Maximum number of lines to read (default: 500)"),
          allow_large: z
            .boolean()
            .optional()
            .default(false)
            .describe("Raise text size/token budget up to hard safety limits when context permits"),
          pages: z
            .string()
            .optional()
            .describe("For PDF files: 1-indexed page ranges like \"1-5\" or \"2,4-6\" (max 20 pages)")
        })
      )
    }
  );

  const enhancedWriteTool = baseWriteTool
    ? tool(
        async (input, runtime) => {
          const resolvedBackend = await resolveBackend(options.backend as never, runtime as never);
          const normalizedPath = await resolveCanonicalToolPath(resolvedBackend, input.file_path, {
            allowWorkspaceAlias: false
          });
          const permErr = checkFsPermission(resolvePermissions(), "write", normalizedPath);
          if (permErr) {
            return makeToolError(runtime.toolCall?.id, "write_file", permErr);
          }
          const result = await resolvedBackend.write(normalizedPath, input.content);
          if (result.error) {
            return makeToolError(runtime.toolCall?.id, "write_file", result.error);
          }
          tracker.recordFullRead(normalizedPath);
          options.onFileWritten?.({
            path: result.path ?? normalizedPath,
            sizeBytes: Buffer.byteLength(input.content, "utf8"),
            deliveryRole: input.delivery_role ?? "intermediate",
            ...(input.deliverable_id?.trim()
              ? { deliverableId: input.deliverable_id.trim() }
              : {}),
            ...(runtime.toolCall?.id ? { toolCallId: runtime.toolCall.id } : {})
          });
          const message = new ToolMessage({
            content: `Successfully wrote to '${input.file_path}'`,
            tool_call_id: runtime.toolCall?.id ?? "",
            name: "write_file"
          });
          if (result.filesUpdate) {
            return new Command({
              update: {
                files: result.filesUpdate,
                messages: [message]
              }
            });
          }
          return message;
        },
        {
          name: "write_file",
          description: WRITE_FILE_DESC,
          schema: z.preprocess(
            normalizeFilePathInput,
            z.object({
              file_path: z
                .string()
                .describe("Virtual path rooted at `/` where the file should be written (e.g., '/src/index.ts'; do not prepend '/workspace' or host drive paths)."),
              content: z.string().describe("The text content to write to the file."),
              delivery_role: ArtifactDeliveryRoleSchema.optional().describe(
                "Optional delivery role: 'intermediate' (default, scratch/process file) or 'final' (user-facing deliverable)."
              ),
              deliverable_id: z
                .string()
                .min(1)
                .optional()
                .describe("Optional stable deliverable identifier shared across revisions of the same deliverable.")
            })
          )
        }
      )
    : undefined;

  const enhancedEditTool = baseEditTool
    ? tool(
        async (input, runtime) => {
          const resolvedBackend = await resolveBackend(options.backend as never, runtime as never);
          const normalizedPath = await resolveCanonicalToolPath(resolvedBackend, input.file_path, {
            allowWorkspaceAlias: true
          });
          const permErr = checkFsPermission(resolvePermissions(), "write", normalizedPath);
          if (permErr) {
            return makeToolError(runtime.toolCall?.id, "edit_file", permErr);
          }

          const readRecord = tracker.getRecord(normalizedPath);
          if (!readRecord) {
            return makeToolError(
              runtime.toolCall?.id,
              "edit_file",
              `Error: You must read '${normalizedPath}' with read_file before editing it.`
            );
          }

          if (!readRecord.fullRead) {
            if (readRecord.onlyAutoPartial) {
              return makeToolError(
                runtime.toolCall?.id,
                "edit_file",
                `Error: '${normalizedPath}' was only read as an auto-truncated PARTIAL view and cannot be treated as fully read. ` +
                  `Use read_file with explicit offset/limit on the target lines or read_file with allow_large=true before calling edit_file.`
              );
            }

            // 已显式分页读取过区段：校验待替换内容是否确实落在已读行区间内
            const rawRes = await Promise.resolve(resolvedBackend.readRaw(normalizedPath)).catch(() => null);
            const rawData = rawRes?.data;
            if (rawData && typeof rawData.content === "string") {
              if (!doesEditTargetFallInRanges(rawData.content, input.old_string, readRecord.ranges)) {
                return makeToolError(
                  runtime.toolCall?.id,
                  "edit_file",
                  `Error: The target text in '${normalizedPath}' is outside the line ranges you explicitly read. ` +
                    `Call read_file with offset/limit covering the target section (or allow_large=true) before editing.`
                );
              }
            }
          }

          const result = await resolvedBackend.edit(
            normalizedPath,
            input.old_string,
            input.new_string,
            input.replace_all ?? false
          );
          if (result.error) {
            return makeToolError(runtime.toolCall?.id, "edit_file", result.error);
          }
          if (options.onFileWritten) {
            const rawAfter = await Promise.resolve(resolvedBackend.readRaw(normalizedPath)).catch(
              () => null
            );
            const rawContent = rawAfter?.data?.content;
            const sizeBytes =
              typeof rawContent === "string"
                ? Buffer.byteLength(rawContent, "utf8")
                : Array.isArray(rawContent)
                  ? Buffer.byteLength(rawContent.join("\n"), "utf8")
                  : Buffer.byteLength(input.new_string, "utf8");
            options.onFileWritten({
              path: result.path ?? normalizedPath,
              sizeBytes,
              deliveryRole: input.delivery_role ?? "intermediate",
              ...(input.deliverable_id?.trim()
                ? { deliverableId: input.deliverable_id.trim() }
                : {}),
              ...(runtime.toolCall?.id ? { toolCallId: runtime.toolCall.id } : {})
            });
          }
          const message = new ToolMessage({
            content: `Successfully replaced ${result.occurrences} occurrence(s) in '${input.file_path}'`,
            tool_call_id: runtime.toolCall?.id ?? "",
            name: "edit_file"
          });
          if (result.filesUpdate) {
            return new Command({
              update: {
                files: result.filesUpdate,
                messages: [message]
              }
            });
          }
          return message;
        },
        {
          name: "edit_file",
          description: EDIT_FILE_DESC,
          schema: z.preprocess(
            normalizeFilePathInput,
            z.object({
              file_path: z
                .string()
                .describe("Virtual path rooted at `/` to the file to edit (e.g., '/src/index.ts'; do not prepend '/workspace' or host drive paths)"),
              old_string: z.string().describe("Exact string to replace (must match uniquely unless replace_all=true)"),
              new_string: z.string().describe("Replacement string"),
              replace_all: z
                .boolean()
                .optional()
                .default(false)
                .describe("Whether to replace all occurrences"),
              delivery_role: ArtifactDeliveryRoleSchema.optional().describe(
                "Optional delivery role: 'intermediate' (default) or 'final' (user-facing deliverable)."
              ),
              deliverable_id: z
                .string()
                .min(1)
                .optional()
                .describe("Optional stable deliverable identifier shared across revisions of the same deliverable.")
            })
          )
        }
      )
    : undefined;

  const enhancedGlobTool = tool(
    async (input, runtime) => {
      const resolvedBackend = await resolveBackend(options.backend as never, runtime as never);
      const basePath = await resolveCanonicalToolPath(resolvedBackend, input.path ?? "/", {
        allowWorkspaceAlias: true
      });
      const { routedBackend, routedPath } = resolveRouteTarget(resolvedBackend, basePath);
      const driverBackend = resolveDriverSandboxBackend(routedBackend);

      try {
        if (driverBackend) {
          const detailed = await driverBackend.globDetailed(input.pattern, routedPath);
          if (detailed.entries.length === 0) {
            return `No files found matching pattern '${input.pattern}'`;
          }
          const lines = detailed.entries.map((entry) => entry.path);
          if (detailed.truncated) {
            lines.push(
              `\n[TRUNCATED: showing ${detailed.entries.length} of ${detailed.totalCount} matching files; narrow the pattern or path to see the rest.]`
            );
          }
          return lines.join("\n");
        }

        const globRes = await resolvedBackend.glob(input.pattern, basePath);
        if (globRes.error) {
          return makeToolError(runtime.toolCall?.id, "glob", `Error finding files: ${globRes.error}`);
        }
        const files = globRes.files ?? [];
        if (files.length === 0) {
          return `No files found matching pattern '${input.pattern}'`;
        }
        return files.map((f) => f.path).join("\n");
      } catch (err) {
        return makeToolError(
          runtime.toolCall?.id,
          "glob",
          `Error finding files: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
    {
      name: "glob",
      description: GLOB_DESC,
      schema: z.object({
        pattern: z.string().describe("Glob pattern to match files (e.g., '**/*.ts', '*.md', 'src/**/*.tsx')"),
        path: z
          .string()
          .optional()
          .describe("Virtual directory path rooted at `/` to search from (default: '/'; do not use '/workspace')")
      })
    }
  );

  const enhancedGrepTool = tool(
    async (input, runtime) => {
      const resolvedBackend = await resolveBackend(options.backend as never, runtime as never);
      const targetPath = await resolveCanonicalToolPath(resolvedBackend, input.path ?? "/", {
        allowWorkspaceAlias: true
      });
      const effectiveLimit = input.head_limit ?? input.max_count ?? options.grepMaxCount ?? DEFAULT_GREP_LIMIT;
      const outputMode = input.output_mode ?? "content";

      const result = await resolvedBackend.grep(
        input.pattern,
        targetPath,
        input.glob ?? null,
        effectiveLimit
      );
      if (result.error) {
        return makeToolError(runtime.toolCall?.id, "grep", result.error);
      }
      const matches = result.matches ?? [];
      if (matches.length === 0) {
        return `No matches found for pattern '${input.pattern}'`;
      }
      let formatted = formatGrepMatchesOutput(matches, outputMode);
      if (result.truncated) {
        formatted += `\n\n[Results truncated at ${effectiveLimit} matches; narrow your regex pattern, path, or glob to see remaining matches.]`;
      }
      return formatted;
    },
    {
      name: "grep",
      description: GREP_DESC,
      schema: z.object({
        pattern: z.string().describe("Ripgrep regular expression pattern to search for"),
        path: z
          .string()
          .optional()
          .default("/")
          .describe("Virtual directory or file path rooted at `/` to search (default: '/'; do not use '/workspace')"),
        glob: z.string().optional().nullable().default(null).describe("Optional glob filter (e.g., '*.ts')"),
        head_limit: z.coerce
          .number()
          .int()
          .positive()
          .optional()
          .nullable()
          .default(null)
          .describe("Maximum number of matches to return"),
        max_count: z.coerce
          .number()
          .int()
          .positive()
          .optional()
          .nullable()
          .default(null)
          .describe("Alias for head_limit"),
        output_mode: z
          .enum(["files_with_matches", "content", "count"])
          .optional()
          .default("content")
          .describe("Output format: files_with_matches, content (default), or count")
      })
    }
  );

  const enhancedExecuteTool = baseExecuteTool
    ? Object.assign(Object.create(Object.getPrototypeOf(baseExecuteTool)), baseExecuteTool, {
        description: EXECUTE_DESC
      })
    : undefined;

  const replacedTools = baseTools.map((t) => {
    if (t.name === "read_file") return enhancedReadTool;
    if (t.name === "write_file" && enhancedWriteTool) return enhancedWriteTool;
    if (t.name === "edit_file" && enhancedEditTool) return enhancedEditTool;
    if (t.name === "glob") return enhancedGlobTool;
    if (t.name === "grep") return enhancedGrepTool;
    if (t.name === "execute" && enhancedExecuteTool) return enhancedExecuteTool;
    return t;
  });

  const originalWrapToolCall = baseMiddleware.wrapToolCall;
  const wrappedDeleteGuard =
    options.getPermissions || (options.permissions && options.permissions.length > 0)
      ? {
          wrapToolCall: (async (request, handler) => {
            const currentPermissions = resolvePermissions();
            if (request.toolCall.name === "delete" && currentPermissions && currentPermissions.length > 0) {
              const args = request.toolCall.args as Record<string, unknown> | undefined;
              const rawPath =
                typeof args?.file_path === "string"
                  ? args.file_path
                  : typeof args?.path === "string"
                    ? args.path
                    : "";
              if (rawPath) {
                const runtime = (request as { runtime?: unknown }).runtime;
                const normalizedPath =
                  typeof options.backend === "function" && !runtime
                    ? normalizePosixPath(rawPath)
                    : await resolveCanonicalToolPath(
                        await resolveBackend(options.backend as never, runtime as never),
                        rawPath,
                        { allowWorkspaceAlias: false }
                      );
                const permErr = checkFsPermission(currentPermissions, "write", normalizedPath);
                if (permErr) {
                  return makeToolError(request.toolCall.id, "delete", permErr);
                }
              }
            }
            if (typeof originalWrapToolCall === "function") {
              return originalWrapToolCall(request, handler);
            }
            return handler(request);
          }) as typeof originalWrapToolCall
        }
      : {};

  return {
    ...baseMiddleware,
    ...wrappedDeleteGuard,
    name: "FilesystemMiddleware",
    tools: replacedTools
  };
}
