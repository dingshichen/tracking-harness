import { tool } from "@langchain/core/tools";
import { createMiddleware } from "langchain";
import { z } from "zod";
import type {
  BackgroundTaskOutputStream,
  PermissionMode
} from "@tracking-harness/protocol";
import type { SessionBackgroundTaskManager } from "../engine/background-task-manager.js";

/** 启动后台子代理时注入的执行回调。 */
export type RunBackgroundSubagentFn = (input: {
  subagentType: "explore" | "general-purpose" | "code-reviewer";
  prompt: string;
  signal: AbortSignal;
  onProgress: (line: string, stepDelta?: number) => void;
  onOutput: (stream: BackgroundTaskOutputStream, chunk: string) => void;
}) => Promise<string>;

export interface BackgroundTaskMiddlewareOptions {
  sessionId: string;
  manager: SessionBackgroundTaskManager;
  getPermissionMode?: () => PermissionMode;
  runSubagent?: RunBackgroundSubagentFn;
}

/**
 * 交互式会话后台任务工具中间件：
 * 提供 `bg_subagent`（后台子代理）、`bg_output`（按需查日志）、`bg_stop`（停止后台任务）与 `bg_list`（查看列表）。
 * 配合增强版 `execute`（支持 `run_in_background` / `wait_ms`），构建事件驱动的零轮询后台任务工作流。
 *
 * @author ding.shichen
 */
export function createBackgroundTaskMiddleware(options: BackgroundTaskMiddlewareOptions) {
  const { sessionId, manager, getPermissionMode, runSubagent } = options;

  const bgSubagentTool = runSubagent
    ? tool(
        async (input, runtime) => {
          const mode = getPermissionMode?.() ?? "auto";
          const subagentType = input.subagent_type ?? "explore";
          if (mode === "plan" && subagentType !== "explore") {
            return JSON.stringify({
              error: `当前处于「规划」模式，仅允许启动只读 explore 后台子代理，已阻止「${subagentType}」。`
            });
          }
          try {
            const task = manager.startSubagentTask({
              sessionId,
              description: input.description,
              prompt: input.prompt,
              subagentType,
              toolCallId: runtime?.toolCall?.id,
              timeoutMs:
                typeof input.timeout_minutes === "number"
                  ? Math.round(input.timeout_minutes * 60_000)
                  : undefined,
              runSubagent: (prompt, signal, hooks) =>
                runSubagent({
                  subagentType,
                  prompt,
                  signal,
                  onProgress: hooks.onProgress,
                  onOutput: hooks.onOutput
                })
            });
            return JSON.stringify({
              task_id: task.taskId,
              kind: task.kind,
              subagent_type: task.subagentType,
              label: task.label,
              status: task.status,
              message:
                "后台子代理已启动，完成后系统会自动推送结果通知，请勿循环轮询；你可以继续处理其他工作或先向用户说明进展。"
            });
          } catch (err) {
            return JSON.stringify({
              error: err instanceof Error ? err.message : String(err)
            });
          }
        },
        {
          name: "bg_subagent",
          description:
            "Asynchronously launches an isolated background subagent (`explore`, `code-reviewer`, or `general-purpose`) without blocking the current turn. Returns immediately with `task_id`; completion results are pushed automatically via `<background-task-notification>`. Do not poll in a loop. Note: background subagents run non-interactively (cannot prompt for approval). In `prompt`, always refer to enabled skills via virtual `/skills/<skill_id>/...` paths for file tools, `run_skill_script(skill_id, script_path, args)` for executing skill scripts, and workspace-relative paths for workspace inputs/outputs—never pass physical disk paths like `/data/skills/...`.",
          schema: z.object({
            description: z
              .string()
              .trim()
              .min(1)
              .max(120)
              .describe("Short human-readable title shown in the Background Tasks panel."),
            prompt: z
              .string()
              .trim()
              .min(1)
              .describe(
                "Complete, self-contained instructions for the background subagent. Use virtual `/skills/<skill_id>/...` paths for file tools, `run_skill_script` for skill scripts, and workspace-relative paths for inputs/outputs (do not mix physical disk paths like `/data/skills/...`)."
              ),
            subagent_type: z
              .enum(["explore", "general-purpose", "code-reviewer"])
              .optional()
              .default("explore")
              .describe("Subagent specialization: `explore` (read-only codebase search, default), `code-reviewer`, or `general-purpose`."),
            timeout_minutes: z
              .number()
              .min(1)
              .max(30)
              .optional()
              .describe("Optional timeout in minutes (default 10, max 30).")
          })
        }
      )
    : null;

  const bgOutputTool = tool(
    async (input) => {
      try {
        const page = await manager.readOutput(sessionId, input.task_id, {
          ...(input.offset_chars !== undefined ? { offsetChars: input.offset_chars } : {}),
          ...(input.limit_chars !== undefined ? { limitChars: input.limit_chars } : {}),
          ...(input.tail_chars !== undefined ? { tailChars: input.tail_chars } : {}),
          ...(input.wait_ms !== undefined ? { waitMs: input.wait_ms } : {})
        });
        return JSON.stringify({
          task_id: page.taskId,
          status: page.status,
          total_chars: page.totalChars,
          start_offset: page.startOffset,
          end_offset: page.endOffset,
          ...(page.availableStartOffset !== undefined
            ? { available_start_offset: page.availableStartOffset }
            : {}),
          has_more: page.hasMore,
          content: page.content
        });
      } catch (err) {
        return JSON.stringify({
          error: err instanceof Error ? err.message : String(err)
        });
      }
    },
    {
      name: "bg_output",
      description:
        "Reads logs/output of a background task by `task_id` (supports tail reading or character offset pagination). Do NOT call this in a polling loop waiting for completion—the runtime automatically pushes `<background-task-notification>` when a task finishes. Use this only to read full/paginated logs after completion or to inspect startup logs of a long-running service.",
      schema: z.object({
        task_id: z.string().trim().min(1).describe("The background task ID returned by `execute` or `bg_subagent`."),
        tail_chars: z
          .number()
          .int()
          .min(256)
          .max(131_072)
          .optional()
          .describe("Read the last N characters of output (default when offset_chars is omitted)."),
        offset_chars: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Start reading from this 0-based character offset."),
        limit_chars: z
          .number()
          .int()
          .min(256)
          .max(131_072)
          .optional()
          .describe("Maximum characters to return when using offset_chars (default 32768)."),
        wait_ms: z
          .number()
          .int()
          .min(100)
          .max(30_000)
          .optional()
          .describe("Optional brief wait (ms) for new output from a running service; avoid repeated polling.")
      })
    }
  );

  const bgStopTool = tool(
    async (input) => {
      const res = await manager.stopTask(sessionId, input.task_id, { stoppedByUser: false });
      return JSON.stringify({
        task_id: input.task_id,
        stopped: res.stopped,
        status: res.task?.status ?? "not_found"
      });
    },
    {
      name: "bg_stop",
      description:
        "Stops a running background shell command or background subagent by `task_id`.",
      schema: z.object({
        task_id: z.string().trim().min(1).describe("The background task ID to terminate.")
      })
    }
  );

  const bgListTool = tool(
    async () => {
      const tasks = manager.listTasks(sessionId).map((t) => ({
        task_id: t.taskId,
        kind: t.kind,
        ...(t.subagentType ? { subagent_type: t.subagentType } : {}),
        label: t.label,
        status: t.status,
        started_at: t.startedAt,
        ...(t.endedAt ? { ended_at: t.endedAt } : {}),
        ...(t.durationMs !== undefined ? { duration_ms: t.durationMs } : {}),
        ...(t.exitCode !== undefined ? { exit_code: t.exitCode } : {}),
        ...(t.latestLine ? { latest_line: t.latestLine } : {}),
        ...(t.totalOutputChars !== undefined ? { total_output_chars: t.totalOutputChars } : {})
      }));
      return JSON.stringify({ tasks });
    },
    {
      name: "bg_list",
      description:
        "Lists all background tasks started in the current session with their current status and summary.",
      schema: z.object({})
    }
  );

  const tools = [
    ...(bgSubagentTool ? [bgSubagentTool] : []),
    bgOutputTool,
    bgStopTool,
    bgListTool
  ];

  return createMiddleware({
    name: "BackgroundTaskMiddleware",
    tools
  });
}
