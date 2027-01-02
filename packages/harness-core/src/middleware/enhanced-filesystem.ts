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
  validateSafeUtf8Text,
  type ArtifactDeliveryRole,
  type BackgroundTaskRecord,
  type PrepareTextFileMutation,
  type ReadTextWindowResult,
  type ShellExecuteOptions,
  type ShellExecuteResult
} from "@tracking-harness/protocol";
import { z } from "zod";
import {
  DriverSandboxBackend,
  resolveDriverSandboxBackend,
  textContentRevision,
  windowFromText
} from "../backends/driver-backend-adapter.js";
import { prepareImageForModel, preparePdfForModel } from "../backends/media-file-reader.js";
import { normalizePosixPath } from "../utils/id.js";
import { FileReadStateTracker } from "./file-read-state.js";
import {
  buildVirtualSkillShellFailureHint,
  prepareSkillScriptInvocation,
  type SkillScriptResolver
} from "./skill-script-runner.js";

export { FileReadStateTracker };

const DEFAULT_READ_LINES = 500;
const DEFAULT_GREP_LIMIT = 200;

// Deep Agents 虚拟后端用字符串而非错误码返回文件不存在。
function isMissingFileError(error: string): boolean {
  return /^(?:ENOENT\b|(?:Error: )?(?:File '[^']+'|File) not found(?:$|:)|(?:Memory|Skill|Plan) file not found:)/i.test(error);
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

function extractRuntimeAbortSignal(runtime: unknown): AbortSignal | undefined {
  if (!runtime || typeof runtime !== "object") return undefined;
  const rec = runtime as {
    signal?: unknown;
    config?: { signal?: unknown };
  };
  if (rec.signal instanceof AbortSignal) return rec.signal;
  if (rec.config?.signal instanceof AbortSignal) return rec.config.signal;
  return undefined;
}

function createToolAbortError(): Error {
  const err = new Error("This operation was aborted");
  err.name = "AbortError";
  return err;
}

function isToolAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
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
 * 当入参为当前已启用 Skill 的物理磁盘路径且工作区无真实同名目录时：
 * - 只读操作安全映射至 `/skills/<skillId>/...`，经只读 `SkillVirtualBackend` 处理；
 * - 写/删操作返回明确的只读虚拟路径提示错误，避免在工作区误建同名目录。
 *
 * @author ding.shichen
 */
async function resolveCanonicalToolPathWithSkillGuard(
  backend: BackendProtocolV2,
  rawPath: string,
  options?: { allowWorkspaceAlias?: boolean; mode?: "read" | "write" }
): Promise<{ canonicalPath: string; skillDiskWriteError?: string }> {
  const { routedBackend } = resolveRouteTarget(backend, "/");
  const driverBackend =
    resolveDriverSandboxBackend(routedBackend) ?? resolveDriverSandboxBackend(backend);
  if (driverBackend) {
    const skillMatch = await driverBackend.resolveEnabledSkillVirtualPath(rawPath);
    if (skillMatch) {
      if (options?.mode === "write") {
        return {
          canonicalPath: skillMatch.virtualPath,
          skillDiskWriteError: `Error: '${rawPath}' resolves to read-only enabled skill '${skillMatch.skillId}' (virtual path: '${skillMatch.virtualPath}'). Skills are read-only; inspect them via '${skillMatch.virtualPath}' and write outputs to regular workspace paths (e.g., '/output.txt').`
        };
      }
      return { canonicalPath: skillMatch.virtualPath };
    }
    return {
      canonicalPath: await driverBackend.normalizePath(rawPath, {
        allowWorkspaceAlias: options?.allowWorkspaceAlias
      })
    };
  }
  return { canonicalPath: normalizePosixPath(rawPath) };
}

async function resolveCanonicalToolPath(
  backend: BackendProtocolV2,
  rawPath: string,
  options?: { allowWorkspaceAlias?: boolean }
): Promise<string> {
  const { canonicalPath } = await resolveCanonicalToolPathWithSkillGuard(backend, rawPath, {
    ...options,
    mode: "read"
  });
  return canonicalPath;
}

function formatLineNumberedWindow(content: string, startLine: number, endLine: number): string {
  if (endLine < startLine) return "";
  const lines = content.split("\n");
  return lines.map((line, idx) => `${startLine + idx}\t${line}`).join("\n");
}

function formatReadWindowOutput(win: ReadTextWindowResult, requestedLimit: number, allowLarge: boolean): string {
  if (win.fileSizeBytes === 0 && win.content === "") {
    return "System reminder: File exists but has empty contents";
  }

  const sizeKb = (win.fileSizeBytes / 1024).toFixed(1);
  const body = formatLineNumberedWindow(win.content, win.startLine, win.endLine);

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
  if (win.incompleteLastLine) {
    nextHints.push(`Line ${win.endLine} is incomplete and cannot be edited.`);
  }
  if (win.truncatedByBudget && !allowLarge) {
    nextHints.push(
      "If remaining context allows reading more at once, pass allow_large=true (still capped at hard safety limits)."
    );
  }
  nextHints.push(
    "Only complete lines returned by read_file can be edited. Read any missing lines before editing or overwriting."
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

/** 文件写完后通知上层的路径、大小和它是过程文件还是最终交付物。 */
export interface FileWrittenNotification {
  path: string;
  sizeBytes: number;
  deliveryRole: ArtifactDeliveryRole;
  deliverableId?: string;
  toolCallId?: string;
}

/** 增强版 `execute` 工具的执行委托签名（支持同步、显式后台、`wait_ms` 自动晋升后台与可选 `argv`/`env`）。 */
export type EnhancedExecuteHandler = (input: {
  command: string;
  argv?: ShellExecuteOptions["argv"];
  env?: Record<string, string>;
  runInBackground?: boolean;
  waitMs?: number;
  timeoutMs?: number;
  label?: string;
  toolCallId?: string;
  signal?: AbortSignal;
}) => Promise<
  | { mode: "sync"; result: ShellExecuteResult }
  | { mode: "background"; task: BackgroundTaskRecord }
>;

/** 文件系统工具使用的后端、权限、可读工具范围、技能脚本解析器和写入通知。 */
export interface EnhancedFilesystemMiddlewareOptions {
  backend: BackendProtocolV2 | ((runtime: unknown) => BackendProtocolV2);
  permissions?: FilesystemPermission[];
  getPermissions?: () => readonly FilesystemPermission[] | undefined;
  tools?: FsToolName[];
  grepMaxCount?: number;
  readTracker?: FileReadStateTracker;
  onFileWritten?: (info: FileWrittenNotification) => void;
  onExecute?: EnhancedExecuteHandler;
  /** 当前会话已启用 Skill 的受控脚本解析器；仅当同时启用 `execute` 工具时暴露 `run_skill_script`。 */
  skillScriptResolver?: SkillScriptResolver;
}

const LS_DESC = [
  "Lists files and directories at a virtual path rooted at `/` (the workspace root).",
  "- Use `/` or `/src` for workspace directories, and `/skills/<skill_id>/...` to inspect enabled skills (read-only).",
  "- Do NOT prepend `/workspace` or pass host/sandbox disk paths such as `/data/skills/...`."
].join("\n");

const READ_FILE_DESC = [
  "Reads a file from the filesystem with built-in size, token, and media guardrails.",
  "- Paths are virtual paths rooted at `/` (e.g. `/src/index.ts`, or `/skills/<skill_id>/SKILL.md` for read-only enabled skills); do NOT prepend `/workspace` or pass host/sandbox disk paths.",
  "- Text files: defaults to up to 500 lines and 256KB / 25,000 estimated tokens. Large files return a `[PARTIAL VIEW]` with `offset`/`limit` continuation instructions instead of loading the entire file into memory.",
  "- Pass `allow_large=true` only when remaining context budget is sufficient (still enforced with hard memory limits).",
  "- Only complete lines returned by `read_file` can be edited. Page again to read missing lines.",
  "- PDF files: short PDFs (<= 10 pages and <= 4MB) can be read whole; longer PDFs require `pages` (e.g. `\"1-5\"`, max 20 pages per call).",
  "- Images: automatically downscaled and compressed to fit model limits; oversized files return actionable resize guidance."
].join("\n");

const WRITE_FILE_DESC = [
  "Writes content to a file. Creates the file if it does not exist; overwrites it if it does.",
  "- New files need no read. Overwriting an existing file requires reading its entire current version; use `edit_file` for partial changes.",
  "- Regular workspace paths (e.g. `/probe.txt`, `/scripts/run.py`) write directly to the workspace filesystem and are immediately accessible from `execute` via workspace-relative paths (e.g. `probe.txt`, `scripts/run.py`).",
  "- `/scratch/` (and `/memories/`) are session-only virtual routes accessible ONLY to filesystem tools (`read_file`/`edit_file`/`write_file`) and are NOT visible to shell commands in `execute`. Write any script or data file that needs to be executed or read by shell commands to a regular workspace path instead of `/scratch/`.",
  "- Defaults to `delivery_role=\"intermediate\"` (working scratch/code files stay quiet without surfacing deliverable cards). Set `delivery_role=\"final\"` only when the file itself is a deliverable to present to the user, and reuse `deliverable_id` across revisions.",
  "- Rejects malformed encoding or NUL bytes."
].join("\n");

const EDIT_FILE_DESC = [
  "Performs exact, strict string replacements in files.",
  "- Read the target lines with `read_file` first. Re-read if the file changed outside this session.",
  "- Strict matching (no fuzzy whitespace matching): when `replace_all=false` (default), `old_string` MUST match exactly 1 time. Every replaced occurrence must be in the lines you read.",
  "- Rejects non-UTF-8 files and malformed encoding."
].join("\n");

const GREP_DESC = [
  "Searches file contents using the official ripgrep (`rg`) regular expression engine.",
  "- Supports full ripgrep regex syntax in `pattern`; invalid regex returns an actionable syntax diagnostic rather than empty results.",
  "- Respects `.gitignore` and shares ignore rules (`node_modules`, `.git`, `dist`, etc.) with `glob`. When `path` points directly to a specific file, that file is still searched even if gitignored.",
  "- Paths are virtual paths rooted at `/` (the workspace root, e.g. `/` or `/src`, or `/skills/<skill_id>/...` for enabled skills), NOT `/workspace` or host/sandbox disk paths.",
  "- Always prefer `grep` over running `rg` through `execute`."
].join("\n");

const GLOB_DESC = [
  "Finds files matching a glob pattern, sorted by modification time (most recent first).",
  "- Shares the exact same `.gitignore` and ignore rules as `grep`.",
  "- Base `path` is a virtual path rooted at `/` (the workspace root, or `/skills/<skill_id>/...` for enabled skills), NOT `/workspace` or host/sandbox disk paths.",
  "- Returns a truncation notice when results exceed the limit."
].join("\n");

const EXECUTE_DESC = [
  "Executes a shell command in the workspace/sandbox and returns combined stdout/stderr with exit code.",
  "- Runs with the workspace root as the current working directory. Shell commands can only access regular workspace files on disk (using workspace-relative paths) and CANNOT access virtual routes such as `/skills/`, `/scratch/`, or `/memories/`. Write custom scripts or data files needed by `execute` to a regular workspace path with `write_file`; to run a bundled script from an enabled skill, use `run_skill_script` instead of passing `/skills/...` to `execute`.",
  "- MUST NOT be used as a substitute for `grep` (`rg`/`grep`) or `glob` (`find`). Use the `grep` and `glob` tools directly for code and file search.",
  "- Use `read_file` rather than `cat`/`head`/`tail`.",
  "- For long-running commands (builds, full test suites, dev servers, scripts > 10s), pass `run_in_background=true` or set `wait_ms` (e.g. 5000-10000) so short commands return synchronously while slow commands seamlessly continue in the background and push `<background-task-notification>` upon completion (do NOT poll in a loop)."
].join("\n");

const RUN_SKILL_SCRIPT_DESC = [
  "Executes a bundled script belonging to an enabled skill without exposing or guessing physical disk paths.",
  "- Resolves `skill_id` and `script_path` (relative to the skill root, e.g. `scripts/run.py`) on the driver side with project-over-global precedence, preserving the skill directory layout, sibling assets, and relative imports.",
  "- Runs with the current workspace root as `cwd`, so workspace-relative input/output arguments (e.g. `data.csv`, `out/result.json`) read from and write directly to the workspace (immediately accessible to `read_file`/`ls` at `/out/result.json`).",
  "- Passes arguments as an explicit argv array (safe for paths with spaces and special characters). Infers the interpreter automatically from the file extension (`.py`, `.js`/`.mjs`/`.cjs`, `.sh`, `.ps1`, `.ts`, etc.) or accepts an explicit `interpreter` name."
].join("\n");

function isSessionVirtualScratchPath(
  normalizedPath: string,
  routedBackend: BackendProtocolV2
): boolean {
  return (
    !resolveDriverSandboxBackend(routedBackend) &&
    (normalizedPath === "/scratch" || normalizedPath.startsWith("/scratch/"))
  );
}

function formatSyncExecuteResult(
  toolCallId: string | undefined,
  result: ShellExecuteResult,
  options?: { toolName?: string; command?: string }
): string | ToolMessage {
  const { output, exitCode, truncated } = result;
  const toolName = options?.toolName ?? "execute";
  const parts: string[] = [];
  if (output) {
    parts.push(output);
  }
  if (truncated) {
    parts.push("[Output truncated]");
  }
  if (exitCode !== null && exitCode !== 0) {
    if (toolName === "execute" && options?.command) {
      const hint = buildVirtualSkillShellFailureHint(options.command, output);
      if (hint) {
        parts.push(hint);
      }
    }
    parts.push(`[Command exited with code ${exitCode}]`);
    return makeToolError(toolCallId, toolName, parts.join("\n"));
  }
  if (parts.length === 0) {
    parts.push("[Command succeeded with no output]");
  }
  return parts.join("\n");
}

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

  const baseLsTool = baseByName.get("ls");
  const baseWriteTool = baseByName.get("write_file");
  const baseEditTool = baseByName.get("edit_file");
  const baseExecuteTool = baseByName.get("execute");

  const decorateOutOfScopeError = (
    backend: BackendProtocolV2,
    rawPath: string,
    canonicalPath: string,
    message: string
  ): string => {
    const { routedBackend } = resolveRouteTarget(backend, canonicalPath);
    const driver = resolveDriverSandboxBackend(routedBackend);
    return driver ? driver.appendOutOfScopePathDiagnostic(rawPath, canonicalPath, message) : message;
  };

  const enhancedLsTool = baseLsTool
    ? tool(
        async (input, runtime) => {
          const rawInputPath = input.path ?? "/";
          try {
            const resolvedBackend = await resolveBackend(options.backend as never, runtime as never);
            const targetPath = await resolveCanonicalToolPath(resolvedBackend, rawInputPath, {
              allowWorkspaceAlias: true
            });
            const permErr = checkFsPermission(resolvePermissions(), "read", targetPath);
            if (permErr) {
              return makeToolError(runtime?.toolCall?.id, "ls", permErr);
            }
            const lsResult = await resolvedBackend.ls(targetPath);
            if (lsResult.error) {
              const decorated = decorateOutOfScopeError(
                resolvedBackend,
                rawInputPath,
                targetPath,
                lsResult.error
              );
              return makeToolError(runtime?.toolCall?.id, "ls", `Error: ${decorated}`);
            }
            const infos = (lsResult.files ?? []).filter(
              (info) =>
                !checkFsPermission(resolvePermissions(), "read", normalizePosixPath(info.path))
            );
            if (infos.length === 0) {
              return `No files found in ${targetPath}`;
            }
            const lines: string[] = [];
            for (const info of infos) {
              if (info.is_dir) {
                lines.push(`${info.path} (directory)`);
              } else {
                const size = info.size ? ` (${info.size} bytes)` : "";
                lines.push(`${info.path}${size}`);
              }
            }
            return lines.join("\n");
          } catch (err) {
            return makeToolError(
              runtime?.toolCall?.id,
              "ls",
              `Error: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        },
        {
          name: "ls",
          description: LS_DESC,
          schema: z.object({
            path: z
              .string()
              .optional()
              .default("/")
              .describe(
                "Virtual directory path rooted at `/` to list (default: `/`, or `/skills/<skill_id>/...` for enabled skills; do not pass `/workspace` or host disk paths)"
              )
          })
        }
      )
    : undefined;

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
              const decorated = decorateOutOfScopeError(
                resolvedBackend,
                file_path,
                normalizedPath,
                rawRes.error
              );
              return makeToolError(runtime?.toolCall?.id, "read_file", `Error: ${decorated}`);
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
          const msg = err instanceof Error ? err.message : String(err);
          const decorated = decorateOutOfScopeError(
            resolvedBackend,
            file_path,
            normalizedPath,
            msg
          );
          return makeToolError(runtime?.toolCall?.id, "read_file", `Error: ${decorated}`);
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

      const offset = requestedOffset ?? 0;
      const limit = requestedLimit ?? (allow_large ? 20_000 : DEFAULT_READ_LINES);
      const windowOptions = { offset, limit: requestedLimit, allowLarge: allow_large };
      let windowRes: ReadTextWindowResult;
      try {
        if (driverBackend) {
          windowRes = await driverBackend.readWindow(routedPath, windowOptions);
        } else {
          const raw = await routedBackend.readRaw(routedPath);
          if (raw.error || typeof raw.data?.content !== "string") {
            return makeToolError(runtime.toolCall?.id, "read_file", `Error: ${raw.error ?? "Cannot read text file"}`);
          }
          windowRes = windowFromText(raw.data.content, windowOptions);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const decorated = decorateOutOfScopeError(
          resolvedBackend,
          file_path,
          normalizedPath,
          msg
        );
        return makeToolError(runtime?.toolCall?.id, "read_file", `Error: ${decorated}`);
      }
      tracker.recordWindow(normalizedPath, windowRes);

      return [
        {
          type: "text",
          text: formatReadWindowOutput(windowRes, limit, allow_large)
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
            .describe("Maximum lines to read (default: 500, or up to 20,000 with allow_large)"),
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

  async function mutate(backend: BackendProtocolV2, filePath: string, prepare: PrepareTextFileMutation) {
    try {
      const { routedBackend, routedPath } = resolveRouteTarget(backend, filePath);
      const driver = resolveDriverSandboxBackend(routedBackend);
      if (driver?.fsDriver.mutateText) return await driver.mutateText(routedPath, prepare);

      return await tracker.queueWrite(filePath, async () => {
        const raw = await backend.readRaw(filePath);
        if (raw.error && !isMissingFileError(raw.error)) return { error: raw.error };
        const content = raw.data?.content;
        if (content !== undefined && typeof content !== "string") return { error: "Cannot edit binary content." };
        const next = prepare(typeof content === "string" ? { content, revision: textContentRevision(content) } : null);
        if ("error" in next) return next;
        const result = await backend.write(filePath, next.content);
        if (!result.error) next.onCommit?.(textContentRevision(next.content));
        return result;
      });
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  const enhancedWriteTool = baseWriteTool
    ? tool(
        async (input, runtime) => {
          const resolvedBackend = await resolveBackend(options.backend as never, runtime as never);
          const resolvedPath = await resolveCanonicalToolPathWithSkillGuard(
            resolvedBackend,
            input.file_path,
            {
              allowWorkspaceAlias: false,
              mode: "write"
            }
          );
          if (resolvedPath.skillDiskWriteError) {
            return makeToolError(runtime.toolCall?.id, "write_file", resolvedPath.skillDiskWriteError);
          }
          const normalizedPath = resolvedPath.canonicalPath;
          const checkOverwrite = tracker.prepareOverwrite(normalizedPath);
          const permErr = checkFsPermission(resolvePermissions(), "write", normalizedPath);
          if (permErr) {
            return makeToolError(runtime.toolCall?.id, "write_file", permErr);
          }
          const validationError = validateSafeUtf8Text(input.content);
          if (validationError) return makeToolError(runtime.toolCall?.id, "write_file", validationError);
          const readDenied = checkFsPermission(resolvePermissions(), "read", normalizedPath);
          if (readDenied) return makeToolError(runtime.toolCall?.id, "write_file", readDenied);
          const result = await mutate(resolvedBackend, normalizedPath, (snapshot) => {
            const error = checkOverwrite(snapshot);
            return error ? { error } : {
              content: input.content,
              onCommit: (revision) => tracker.recordFull(normalizedPath, revision, input.content)
            };
          });
          if (result.error) return makeToolError(runtime.toolCall?.id, "write_file", result.error);
          const { routedBackend: writeRoutedBackend } = resolveRouteTarget(resolvedBackend, normalizedPath);
          const writtenEventPath = resolveDriverSandboxBackend(writeRoutedBackend)
            ? (result.path ?? normalizedPath)
            : normalizedPath;
          options.onFileWritten?.({
            path: writtenEventPath,
            sizeBytes: Buffer.byteLength(input.content, "utf8"),
            deliveryRole: input.delivery_role ?? "intermediate",
            ...(input.deliverable_id?.trim()
              ? { deliverableId: input.deliverable_id.trim() }
              : {}),
            ...(runtime.toolCall?.id ? { toolCallId: runtime.toolCall.id } : {})
          });
          const isScratchVirtualWrite = isSessionVirtualScratchPath(
            normalizedPath,
            writeRoutedBackend
          );
          const message = new ToolMessage({
            content: isScratchVirtualWrite
              ? `Successfully wrote to '${input.file_path}' (Note: '/scratch/' is a session-only virtual file accessible to file tools like read_file/edit_file, NOT visible to shell commands in execute. To run or read a file from execute, write it to a regular workspace path such as '/script.py' and reference it using a relative path.)`
              : `Successfully wrote to '${input.file_path}'`,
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
          const resolvedPath = await resolveCanonicalToolPathWithSkillGuard(
            resolvedBackend,
            input.file_path,
            {
              allowWorkspaceAlias: true,
              mode: "write"
            }
          );
          if (resolvedPath.skillDiskWriteError) {
            return makeToolError(runtime.toolCall?.id, "edit_file", resolvedPath.skillDiskWriteError);
          }
          const normalizedPath = resolvedPath.canonicalPath;
          const permErr = checkFsPermission(resolvePermissions(), "write", normalizedPath);
          if (permErr) {
            return makeToolError(runtime.toolCall?.id, "edit_file", permErr);
          }

          const readDenied = checkFsPermission(resolvePermissions(), "read", normalizedPath);
          if (readDenied) return makeToolError(runtime.toolCall?.id, "edit_file", readDenied);
          let occurrences = 0;
          let sizeBytes = 0;
          const result = await mutate(resolvedBackend, normalizedPath, (snapshot) => {
            const replacement = tracker.prepareEdit(
              normalizedPath, snapshot, input.old_string, input.new_string, input.replace_all ?? false
            );
            if ("error" in replacement) return replacement;
            occurrences = replacement.occurrences;
            sizeBytes = Buffer.byteLength(replacement.updated, "utf8");
            return { content: replacement.updated, onCommit: replacement.onCommit };
          });
          if (result.error) return makeToolError(runtime.toolCall?.id, "edit_file", result.error);
          if (options.onFileWritten) {
            const { routedBackend: editRoutedBackend } = resolveRouteTarget(resolvedBackend, normalizedPath);
            const editedEventPath = resolveDriverSandboxBackend(editRoutedBackend)
              ? (result.path ?? normalizedPath)
              : normalizedPath;
            options.onFileWritten({
              path: editedEventPath,
              sizeBytes,
              deliveryRole: input.delivery_role ?? "intermediate",
              ...(input.deliverable_id?.trim()
                ? { deliverableId: input.deliverable_id.trim() }
                : {}),
              ...(runtime.toolCall?.id ? { toolCallId: runtime.toolCall.id } : {})
            });
          }
          const message = new ToolMessage({
            content: `Successfully replaced ${occurrences} occurrence(s) in '${input.file_path}'`,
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
      const routePrefix =
        routedBackend !== resolvedBackend && basePath !== routedPath
          ? routedPath === "/"
            ? basePath.replace(/\/+$/, "")
            : basePath.endsWith(routedPath)
              ? basePath.slice(0, basePath.length - routedPath.length)
              : ""
          : "";
      const detailedBackend =
        driverBackend ??
        (typeof (routedBackend as { globDetailed?: unknown }).globDetailed === "function"
          ? (routedBackend as unknown as {
              globDetailed: (
                pattern: string,
                path?: string
              ) => Promise<{
                entries: Array<{ path: string }>;
                truncated: boolean;
                totalCount: number;
              }>;
            })
          : null);

      try {
        if (detailedBackend) {
          const detailed = await detailedBackend.globDetailed(input.pattern, routedPath);
          const formatEntryPath = (p: string) =>
            routePrefix && !p.startsWith(`${routePrefix}/`) && p !== routePrefix
              ? `${routePrefix}${p.startsWith("/") ? p : `/${p}`}`
              : p;
          if (detailed.entries.length === 0) {
            if (detailed.truncated) {
              return `No files found matching pattern '${input.pattern}' within the scanned subset.\n[TRUNCATED: search reached the file/depth scan limit before finishing all files; narrow the path to a specific subdirectory.]`;
            }
            return `No files found matching pattern '${input.pattern}'`;
          }
          const lines = detailed.entries.map((entry) => formatEntryPath(entry.path));
          if (detailed.truncated) {
            const summary =
              detailed.totalCount > detailed.entries.length
                ? `showing ${detailed.entries.length} of ${detailed.totalCount} matching files`
                : `showing ${detailed.entries.length} matching file(s) from the scanned subset (file/depth scan limit reached)`;
            lines.push(
              `\n[TRUNCATED: ${summary}; narrow the pattern or path to see the rest.]`
            );
          }
          return lines.join("\n");
        }

        const globRes = await resolvedBackend.glob(input.pattern, basePath);
        if (globRes.error) {
          const decorated = decorateOutOfScopeError(
            resolvedBackend,
            input.path ?? "/",
            basePath,
            globRes.error
          );
          return makeToolError(runtime?.toolCall?.id, "glob", `Error finding files: ${decorated}`);
        }
        const files = globRes.files ?? [];
        const isGlobTruncated = Boolean((globRes as { truncated?: boolean }).truncated);
        if (files.length === 0) {
          if (isGlobTruncated) {
            return `No files found matching pattern '${input.pattern}' within the scanned subset.\n[TRUNCATED: search reached the file/depth scan limit before finishing all files; narrow the path to a specific subdirectory.]`;
          }
          return `No files found matching pattern '${input.pattern}'`;
        }
        const outLines = files.map((f) => f.path);
        if (isGlobTruncated) {
          outLines.push(
            `\n[TRUNCATED: search reached the file/depth scan limit; narrow the pattern or path to see remaining files.]`
          );
        }
        return outLines.join("\n");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const decorated = decorateOutOfScopeError(
          resolvedBackend,
          input.path ?? "/",
          basePath,
          msg
        );
        return makeToolError(runtime?.toolCall?.id, "glob", `Error finding files: ${decorated}`);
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
        const decorated = decorateOutOfScopeError(
          resolvedBackend,
          input.path ?? "/",
          targetPath,
          result.error
        );
        return makeToolError(runtime?.toolCall?.id, "grep", decorated);
      }
      const matches = result.matches ?? [];
      if (matches.length === 0) {
        if (result.truncated) {
          return `No matches found for pattern '${input.pattern}' within the scanned subset.\n\n[Results truncated: search reached the file/depth scan limit before finishing all files; narrow your path or glob to search a specific subdirectory.]`;
        }
        return `No matches found for pattern '${input.pattern}'`;
      }
      let formatted = formatGrepMatchesOutput(matches, outputMode);
      if (result.truncated) {
        formatted +=
          matches.length >= effectiveLimit
            ? `\n\n[Results truncated at ${effectiveLimit} matches; narrow your regex pattern, path, or glob to see remaining matches.]`
            : `\n\n[Results truncated: search reached the file/depth scan limit before scanning all files; narrow your path or glob to see remaining matches.]`;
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

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const enhancedExecuteTool: any = baseExecuteTool
    ? options.onExecute
      ? tool(
          async (input, runtime) => {
            const signal = extractRuntimeAbortSignal(runtime);
            try {
              if (!input.run_in_background && signal?.aborted) {
                throw createToolAbortError();
              }
              const outcome = await options.onExecute!({
                command: input.command,
                runInBackground: input.run_in_background,
                waitMs: input.wait_ms,
                timeoutMs: input.timeout_ms,
                label: input.label,
                toolCallId: runtime?.toolCall?.id,
                ...(signal ? { signal } : {})
              });
              if (outcome.mode === "background") {
                return JSON.stringify({
                  task_id: outcome.task.taskId,
                  kind: outcome.task.kind,
                  label: outcome.task.label,
                  status: outcome.task.status,
                  ...(outcome.task.autoBackgrounded ? { auto_backgrounded: true } : {}),
                  ...(outcome.task.latestLine ? { latest_line: outcome.task.latestLine } : {}),
                  message: outcome.task.autoBackgrounded
                    ? "命令运行超出同步等待窗口，已自动转入后台继续执行。任务完成后系统会自动推送结果通知，无需轮询。"
                    : "命令已在后台启动。任务完成后系统会自动推送结果通知，无需轮询；如需查看实时或完整日志可调用 bg_output，如需中止可调用 bg_stop。"
                });
              }
              if (signal?.aborted) {
                throw createToolAbortError();
              }
              return formatSyncExecuteResult(runtime?.toolCall?.id, outcome.result, {
                toolName: "execute",
                command: input.command
              });
            } catch (err) {
              if (isToolAbortError(err) || (!input.run_in_background && signal?.aborted)) {
                throw isToolAbortError(err) ? err : createToolAbortError();
              }
              return makeToolError(
                runtime?.toolCall?.id,
                "execute",
                err instanceof Error ? err.message : String(err)
              );
            }
          },
          {
            name: "execute",
            description: EXECUTE_DESC,
            schema: z.object({
              command: z.string().min(1).describe("The shell command to execute."),
              run_in_background: z
                .boolean()
                .optional()
                .default(false)
                .describe(
                  "Run asynchronously in background and return immediately with `task_id`; completion is pushed automatically."
                ),
              wait_ms: z
                .number()
                .int()
                .min(200)
                .max(60_000)
                .optional()
                .describe(
                  "Wait synchronously up to this many ms; if still running, seamlessly promote to a background task."
                ),
              timeout_ms: z
                .number()
                .int()
                .min(5_000)
                .max(1_800_000)
                .optional()
                .describe(
                  "Maximum execution timeout in ms (default 60s sync / 10m background, max 30m)."
                ),
              label: z
                .string()
                .max(80)
                .optional()
                .describe("Optional concise display label shown in the Background Tasks panel.")
            })
          }
        )
      : tool(
          async (input, runtime) => {
            const signal = extractRuntimeAbortSignal(runtime);
            try {
              if (signal?.aborted) {
                throw createToolAbortError();
              }
              const resolvedBackend = await resolveBackend(options.backend as never, runtime as never);
              const { routedBackend } = resolveRouteTarget(resolvedBackend, "/");
              const driverBackend =
                resolveDriverSandboxBackend(routedBackend) ??
                resolveDriverSandboxBackend(resolvedBackend);
              if (driverBackend) {
                const result = await driverBackend.execute(
                  input.command,
                  signal ? { signal } : undefined
                );
                if (signal?.aborted) {
                  throw createToolAbortError();
                }
                return formatSyncExecuteResult(runtime?.toolCall?.id, result, {
                  toolName: "execute",
                  command: input.command
                });
              }
              const candidateResolved = resolvedBackend as unknown as {
                execute?: (
                  command: string,
                  opts?: Pick<ShellExecuteOptions, "signal">
                ) => Promise<ShellExecuteResult>;
              };
              const candidateRouted = routedBackend as unknown as {
                execute?: (
                  command: string,
                  opts?: Pick<ShellExecuteOptions, "signal">
                ) => Promise<ShellExecuteResult>;
              };
              const sandboxBackend =
                typeof candidateResolved.execute === "function"
                  ? candidateResolved
                  : typeof candidateRouted.execute === "function"
                    ? candidateRouted
                    : null;
              if (!sandboxBackend?.execute) {
                return makeToolError(
                  runtime?.toolCall?.id,
                  "execute",
                  "Error: Shell execution is not available in this backend."
                );
              }
              const result = signal
                ? await sandboxBackend.execute(input.command, { signal })
                : await sandboxBackend.execute(input.command);
              if (signal?.aborted) {
                throw createToolAbortError();
              }
              return formatSyncExecuteResult(runtime?.toolCall?.id, result, {
                toolName: "execute",
                command: input.command
              });
            } catch (err) {
              if (isToolAbortError(err) || signal?.aborted) {
                throw isToolAbortError(err) ? err : createToolAbortError();
              }
              return makeToolError(
                runtime?.toolCall?.id,
                "execute",
                err instanceof Error ? err.message : String(err)
              );
            }
          },
          {
            name: "execute",
            description: EXECUTE_DESC,
            schema: z.object({
              command: z.string().min(1).describe("The shell command to execute.")
            })
          }
        )
    : undefined;

  const runSkillScriptSchema = z.object({
    skill_id: z
      .string()
      .trim()
      .min(1)
      .describe("Enabled skill identifier (e.g. 'demo' from '/skills/demo/SKILL.md')."),
    script_path: z
      .string()
      .trim()
      .min(1)
      .describe(
        "Relative script path inside the skill directory (e.g. 'scripts/run.py'; '/skills/<skill_id>/...' matching the same skill_id is also accepted)."
      ),
    args: z
      .array(z.string())
      .optional()
      .default([])
      .describe(
        "Optional argv arguments passed to the script (use workspace-relative paths for workspace inputs/outputs)."
      ),
    interpreter: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Optional executable name (e.g. 'python3', 'node', 'bash', 'pwsh'). Inferred from file extension when omitted."
      ),
    interpreter_args: z
      .array(z.string())
      .optional()
      .default([])
      .describe(
        "Optional flags passed to the interpreter before the script path (e.g. ['-u']). Inline eval flags like '-c'/'-e' are rejected."
      ),
    run_in_background: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Run asynchronously in background when supported and return immediately with `task_id`; completion is pushed automatically."
      ),
    wait_ms: z
      .number()
      .int()
      .min(200)
      .max(60_000)
      .optional()
      .describe(
        "Wait synchronously up to this many ms; if still running, seamlessly promote to a background task."
      ),
    timeout_ms: z
      .number()
      .int()
      .min(5_000)
      .max(1_800_000)
      .optional()
      .describe("Maximum execution timeout in ms (default 60s sync / 10m background, max 30m)."),
    label: z
      .string()
      .max(80)
      .optional()
      .describe("Optional concise display label shown in the Background Tasks panel.")
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const runSkillScriptTool: any =
    baseExecuteTool && options.skillScriptResolver
      ? tool(
          async (input, runtime) => {
            const signal = extractRuntimeAbortSignal(runtime);
            try {
              if (!input.run_in_background && signal?.aborted) {
                throw createToolAbortError();
              }
              const prepared = await prepareSkillScriptInvocation({
                skillId: input.skill_id,
                scriptPath: input.script_path,
                args: input.args,
                interpreter: input.interpreter,
                interpreterArgs: input.interpreter_args,
                resolver: options.skillScriptResolver!
              });
              if ("error" in prepared) {
                return makeToolError(runtime?.toolCall?.id, "run_skill_script", prepared.error);
              }
              if (!input.run_in_background && signal?.aborted) {
                throw createToolAbortError();
              }
              const defaultLabel =
                input.label?.trim() || `${prepared.resolved.skillId}/${prepared.resolved.relativePath}`;

              if (options.onExecute) {
                const outcome = await options.onExecute({
                  command: prepared.command,
                  argv: prepared.argv,
                  env: prepared.env,
                  runInBackground: input.run_in_background,
                  waitMs: input.wait_ms,
                  timeoutMs: input.timeout_ms,
                  label: defaultLabel,
                  toolCallId: runtime?.toolCall?.id,
                  ...(signal ? { signal } : {})
                });
                if (outcome.mode === "background") {
                  return JSON.stringify({
                    task_id: outcome.task.taskId,
                    kind: outcome.task.kind,
                    label: outcome.task.label,
                    status: outcome.task.status,
                    skill_id: prepared.resolved.skillId,
                    script_path: prepared.resolved.relativePath,
                    ...(outcome.task.autoBackgrounded ? { auto_backgrounded: true } : {}),
                    ...(outcome.task.latestLine ? { latest_line: outcome.task.latestLine } : {}),
                    message: outcome.task.autoBackgrounded
                      ? "技能脚本运行超出同步等待窗口，已自动转入后台继续执行。任务完成后系统会自动推送结果通知，无需轮询。"
                      : "技能脚本已在后台启动。任务完成后系统会自动推送结果通知，无需轮询；如需查看实时或完整日志可调用 bg_output，如需中止可调用 bg_stop。"
                  });
                }
                if (signal?.aborted) {
                  throw createToolAbortError();
                }
                return formatSyncExecuteResult(runtime?.toolCall?.id, outcome.result, {
                  toolName: "run_skill_script"
                });
              }

              const resolvedBackend = await resolveBackend(options.backend as never, runtime as never);
              if (signal?.aborted) {
                throw createToolAbortError();
              }
              const { routedBackend } = resolveRouteTarget(resolvedBackend, "/");
              const driverBackend =
                resolveDriverSandboxBackend(routedBackend) ??
                resolveDriverSandboxBackend(resolvedBackend);
              if (driverBackend) {
                const result = await driverBackend.execute(prepared.command, {
                  argv: prepared.argv,
                  env: prepared.env,
                  timeoutMs: input.timeout_ms,
                  ...(signal ? { signal } : {})
                });
                if (signal?.aborted) {
                  throw createToolAbortError();
                }
                return formatSyncExecuteResult(runtime?.toolCall?.id, result, {
                  toolName: "run_skill_script"
                });
              }

              const candidateResolved = resolvedBackend as unknown as {
                execute?: (
                  command: string,
                  opts?: Pick<ShellExecuteOptions, "argv" | "env" | "timeoutMs" | "signal">
                ) => Promise<ShellExecuteResult>;
              };
              const candidateRouted = routedBackend as unknown as {
                execute?: (
                  command: string,
                  opts?: Pick<ShellExecuteOptions, "argv" | "env" | "timeoutMs" | "signal">
                ) => Promise<ShellExecuteResult>;
              };
              const sandboxBackend =
                typeof candidateResolved.execute === "function"
                  ? candidateResolved
                  : typeof candidateRouted.execute === "function"
                    ? candidateRouted
                    : null;
              if (!sandboxBackend?.execute) {
                return makeToolError(
                  runtime?.toolCall?.id,
                  "run_skill_script",
                  "Error: Shell execution is not available in this backend."
                );
              }
              const result = signal
                ? await sandboxBackend.execute(prepared.command, {
                    argv: prepared.argv,
                    env: prepared.env,
                    timeoutMs: input.timeout_ms,
                    signal
                  })
                : await sandboxBackend.execute(prepared.command);
              if (signal?.aborted) {
                throw createToolAbortError();
              }
              return formatSyncExecuteResult(runtime?.toolCall?.id, result, {
                toolName: "run_skill_script"
              });
            } catch (err) {
              if (isToolAbortError(err) || (!input.run_in_background && signal?.aborted)) {
                throw isToolAbortError(err) ? err : createToolAbortError();
              }
              return makeToolError(
                runtime?.toolCall?.id,
                "run_skill_script",
                err instanceof Error ? err.message : String(err)
              );
            }
          },
          {
            name: "run_skill_script",
            description: RUN_SKILL_SCRIPT_DESC,
            schema: runSkillScriptSchema
          }
        )
      : undefined;

  const replacedTools = baseTools.map((t) => {
    if (t.name === "ls" && enhancedLsTool) return enhancedLsTool;
    if (t.name === "read_file") return enhancedReadTool;
    if (t.name === "write_file" && enhancedWriteTool) return enhancedWriteTool;
    if (t.name === "edit_file" && enhancedEditTool) return enhancedEditTool;
    if (t.name === "glob") return enhancedGlobTool;
    if (t.name === "grep") return enhancedGrepTool;
    if (t.name === "execute" && enhancedExecuteTool) return enhancedExecuteTool;
    return t;
  });
  const finalTools = runSkillScriptTool ? [...replacedTools, runSkillScriptTool] : replacedTools;

  const originalWrapToolCall = baseMiddleware.wrapToolCall;
  const wrappedDeleteGuard = {
    wrapToolCall: (async (request, handler) => {
      if (request.toolCall.name === "delete") {
        const currentPermissions = resolvePermissions();
        const args = request.toolCall.args as Record<string, unknown> | undefined;
        const rawPath =
          typeof args?.file_path === "string"
            ? args.file_path
            : typeof args?.path === "string"
              ? args.path
              : "";
        if (rawPath) {
          const runtime = (request as { runtime?: unknown }).runtime;
          const resolvedDelete =
            typeof options.backend === "function" && !runtime
              ? { canonicalPath: normalizePosixPath(rawPath) }
              : await resolveCanonicalToolPathWithSkillGuard(
                  await resolveBackend(options.backend as never, runtime as never),
                  rawPath,
                  { allowWorkspaceAlias: false, mode: "write" }
                );
          if (resolvedDelete.skillDiskWriteError) {
            return makeToolError(request.toolCall.id, "delete", resolvedDelete.skillDiskWriteError);
          }
          if (currentPermissions && currentPermissions.length > 0) {
            const permErr = checkFsPermission(
              currentPermissions,
              "write",
              resolvedDelete.canonicalPath
            );
            if (permErr) {
              return makeToolError(request.toolCall.id, "delete", permErr);
            }
          }
        }
      }
      if (typeof originalWrapToolCall === "function") {
        return originalWrapToolCall(request, handler);
      }
      return handler(request);
    }) as typeof originalWrapToolCall
  };

  return {
    ...baseMiddleware,
    ...wrappedDeleteGuard,
    name: "FilesystemMiddleware",
    tools: finalTools
  };
}
