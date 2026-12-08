import { tool } from "@langchain/core/tools";
import type { IHarnessDriver } from "@tracking-harness/protocol";
import {
  BgStartSchema,
  BgStopSchema,
  SaAckSchema,
  SaHandbackSchema,
  SaMemoryUpdateSchema,
  SaReadSchema,
  SaReplySchema,
  SaReportSchema,
  SaRoutineCancelSchema,
  SaRoutineScheduleSchema,
  SaRouteSchema,
  SaThreadFollowSchema,
  SaThreadUnrelatedSchema,
  SaThreadUnsubscribeSchema,
  SaTicketIdSchema,
  SaTicketNoteSchema,
  type SuperagentCallbackConfig
} from "@tracking-harness/superagent-core";
import { z } from "zod";
import type {
  BackgroundJobCompletion,
  SuperagentBackgroundJobManager
} from "./background-jobs.js";
import type { SuperagentCallbackClient } from "./callback-client.js";

/**
 * Router 与 Worker 工具集定义。所有领域变更均经由回调客户端发往中控 Engine（唯一写者）。
 * @author ding.shichen
 */
function formatToolResult(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

export interface SuperagentToolCallTrace {
  tool: string;
  ok: boolean;
  durationMs: number;
  summary?: string;
  error?: string;
}

export function createRouterTools(deps: {
  callback: SuperagentCallbackConfig;
  client: SuperagentCallbackClient;
  signal?: AbortSignal;
  onToolCall?: (trace: SuperagentToolCallTrace) => void;
}) {
  const invoke = async (toolName: string, args: Record<string, unknown>) => {
    const startedAt = Date.now();
    try {
      const res = await deps.client.callTool(
        deps.callback,
        { role: "router", tool: toolName, args },
        deps.signal
      );
      const formatted = formatToolResult(res);
      deps.onToolCall?.({
        tool: toolName,
        ok: true,
        durationMs: Date.now() - startedAt
      });
      return formatted;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      deps.onToolCall?.({
        tool: toolName,
        ok: false,
        durationMs: Date.now() - startedAt,
        error: msg
      });
      return JSON.stringify({ error: msg });
    }
  };

  return [
    tool(async (args) => invoke("sa_read", args), {
      name: "sa_read",
      description: "按资源路径分页读取触发消息、话题、工单、汇报、对话历史或例行任务（链式召回）。",
      schema: SaReadSchema
    }),
    tool(async (args) => invoke("sa_route", args), {
      name: "sa_route",
      description:
        "批量路由一个或多个候选事件（1-20 项）：accept（派工）、answer（直接简洁回答）、attach（挂接既有工单）、stop（停止工单）或 ignore（忽略）。",
      schema: SaRouteSchema
    }),
    tool(async (args) => invoke("sa_reply", args), {
      name: "sa_reply",
      description:
        "向原会话发送受门禁约束的对外回复（purpose=result/attention/answer），即时消息严格限制 100 词以内。",
      schema: SaReplySchema
    }),
    tool(async (args) => invoke("sa_ticket_note", args), {
      name: "sa_ticket_note",
      description: "向进行中的工单补充一条跨任务参考信息（仅上下文参考，不扩大授权，≤100 词）。",
      schema: SaTicketNoteSchema
    }),
    tool(async (args) => invoke("sa_ticket_request_status", args), {
      name: "sa_ticket_request_status",
      description: "请处于等待状态的工单执行者汇报当前进展。",
      schema: SaTicketIdSchema
    }),
    tool(async (args) => invoke("sa_thread_unsubscribe", args), {
      name: "sa_thread_unsubscribe",
      description: "在用户要求时解除某话题上的全部工单订阅。",
      schema: SaThreadUnsubscribeSchema
    }),
    tool(async (args) => invoke("sa_routine_schedule", args), {
      name: "sa_routine_schedule",
      description: "根据用户口头约定在原对话中登记一条周期（cron，默认北京时间）或一次性（delay_minutes / run_at）例行任务。",
      schema: SaRoutineScheduleSchema
    }),
    tool(async (args) => invoke("sa_routine_cancel", args), {
      name: "sa_routine_cancel",
      description: "取消指定 routine_id 的已登记例行任务。",
      schema: SaRoutineCancelSchema
    }),
    tool(async (args) => invoke("sa_memory_update", args), {
      name: "sa_memory_update",
      description: "更新当前 Bot 的精炼长期记忆（不超过 4000 字符）。",
      schema: SaMemoryUpdateSchema
    })
  ];
}

export function createWorkerTools(deps: {
  callback: SuperagentCallbackConfig;
  ticketId: string;
  assignmentId: string;
  sessionId: string;
  workDirRelative: string;
  client: SuperagentCallbackClient;
  driver: IHarnessDriver;
  bgJobs: SuperagentBackgroundJobManager;
  runSubagent: (prompt: string, signal: AbortSignal) => Promise<string>;
  onJobComplete: (completion: BackgroundJobCompletion) => void;
  onReportSubmitted: () => void;
  signal?: AbortSignal;
  onToolCall?: (trace: SuperagentToolCallTrace) => void;
}) {
  const invoke = async (toolName: string, args: Record<string, unknown>) => {
    const startedAt = Date.now();
    try {
      const res = await deps.client.callTool(
        deps.callback,
        {
          role: "worker",
          ticketId: deps.ticketId,
          assignmentId: deps.assignmentId,
          tool: toolName,
          args
        },
        deps.signal
      );
      const formatted = formatToolResult(res);
      deps.onToolCall?.({
        tool: toolName,
        ok: true,
        durationMs: Date.now() - startedAt
      });
      return formatted;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      deps.onToolCall?.({
        tool: toolName,
        ok: false,
        durationMs: Date.now() - startedAt,
        error: msg
      });
      return JSON.stringify({ error: msg });
    }
  };

  return [
    tool(async (args) => invoke("sa_read", args), {
      name: "sa_read",
      description: "读取本工单可见范围内的完整触发消息、话题或输入记录。",
      schema: SaReadSchema
    }),
    tool(async (args) => invoke("sa_ack", args), {
      name: "sa_ack",
      description: "在动手处理话题内新人类消息前发送简短确认（≤100 词），表示已认领。",
      schema: SaAckSchema
    }),
    tool(
      async (args) => {
        const res = await invoke("sa_report", args);
        deps.onReportSubmitted();
        return res;
      },
      {
        name: "sa_report",
        description:
          "向 Router 汇报当前任务状态（progress/ready/blocked/failed/dropped），可选提交需人拍板的 human_action 问题。",
        schema: SaReportSchema
      }
    ),
    tool(async (args) => invoke("sa_handback", args), {
      name: "sa_handback",
      description: "将超出当前工单范围的新人类消息交回 Router 重新分派。",
      schema: SaHandbackSchema
    }),
    tool(async (args) => invoke("sa_thread_unrelated", args), {
      name: "sa_thread_unrelated",
      description: "取消本工单对被误挂接无关话题的订阅。",
      schema: SaThreadUnrelatedSchema
    }),
    tool(async (args) => invoke("sa_thread_follow", args), {
      name: "sa_thread_follow",
      description: "以只读上下文方式订阅另一关联话题。",
      schema: SaThreadFollowSchema
    }),
    tool(
      async (args) => {
        if (args.kind === "shell") {
          const job = deps.bgJobs.startShellJob({
            sessionId: deps.sessionId,
            workDirRelative: deps.workDirRelative,
            command: args.command,
            timeoutMinutes: args.timeout_minutes,
            driver: deps.driver,
            onComplete: deps.onJobComplete
          });
          deps.onToolCall?.({
            tool: "bg_start",
            ok: true,
            durationMs: 0,
            summary: `启动后台命令 ${job.jobId}: ${job.label}`
          });
          return JSON.stringify({ job_id: job.jobId, status: "started", kind: "shell" });
        }
        const job = deps.bgJobs.startSubagentJob({
          sessionId: deps.sessionId,
          workDirRelative: deps.workDirRelative,
          description: args.description,
          prompt: args.prompt,
          driver: deps.driver,
          runSubagent: deps.runSubagent,
          onComplete: deps.onJobComplete
        });
        deps.onToolCall?.({
          tool: "bg_start",
          ok: true,
          durationMs: 0,
          summary: `启动后台子任务 ${job.jobId}: ${job.label}`
        });
        return JSON.stringify({ job_id: job.jobId, status: "started", kind: "subagent" });
      },
      {
        name: "bg_start",
        description:
          "异步启动耗时命令（kind=shell）或独立子调查任务（kind=subagent），立即返回 started，完成后结果会自动投递回本会话。",
        schema: BgStartSchema
      }
    ),
    tool(
      async ({ job_id }) => {
        return JSON.stringify(deps.bgJobs.stopJob(deps.sessionId, job_id));
      },
      {
        name: "bg_stop",
        description: "终止一个正在运行的后台任务。",
        schema: BgStopSchema
      }
    ),
    tool(
      async () => {
        return JSON.stringify({ jobs: deps.bgJobs.listJobs(deps.sessionId) });
      },
      {
        name: "bg_list",
        description: "列出本工单启动的后台任务及其运行状态。",
        schema: z.object({})
      }
    )
  ];
}
