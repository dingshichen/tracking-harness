import path from "node:path";
import { tool } from "@langchain/core/tools";
import {
  isExcludedLibraryFilePath,
  normalizeLibraryFilePath,
  type IFileSystemDriver,
  type IHarnessDriver,
  type IShellDriver
} from "@tracking-harness/protocol";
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
import { resolveFsForRoot } from "../engine/prompt-and-turn-input.js";
import type {
  BackgroundJobCompletion,
  SuperagentBackgroundJobManager
} from "./background-jobs.js";
import type { SuperagentCallbackClient } from "./callback-client.js";

/**
 * 探测文件系统中目标路径是否为真实存在的非目录文件。
 * @author ding.shichen
 */
async function probeExistingFile(
  fsDriver: IFileSystemDriver,
  targetPath: string
): Promise<"file" | "dir" | "missing"> {
  if (fsDriver.stat) {
    try {
      const st = await fsDriver.stat(targetPath);
      if (st) {
        return st.isDir ? "dir" : "file";
      }
    } catch {
      return "missing";
    }
  }
  if (fsDriver.exists) {
    try {
      const ok = await fsDriver.exists(targetPath);
      return ok ? "file" : "missing";
    } catch {
      return "missing";
    }
  }
  try {
    await fsDriver.readRaw(targetPath);
    return "file";
  } catch {
    return "missing";
  }
}

/**
 * 校验并解析 Worker `sa_report.deliverables` 申报的文件路径，返回真实存在于沙箱磁盘的 `/workspace` 相对路径。
 * @author ding.shichen
 */
export async function resolveWorkerDeliverablePath(
  driver: IHarnessDriver,
  workDirRelative: string,
  rawPath: string
): Promise<{ path: string } | { error: string }> {
  const workPrefix = normalizeLibraryFilePath(workDirRelative);
  const rawRoot = driver.fs.getRootPath();
  const workDirPath =
    rawRoot.startsWith("/") && !/^\/[A-Za-z]:/.test(rawRoot)
      ? path.posix.resolve(rawRoot, workDirRelative.replaceAll("\\", "/"))
      : path.resolve(rawRoot, workDirRelative);
  const sessionFs = resolveFsForRoot(driver, workDirPath);

  const rootPosix = driver.fs.getRootPath().replaceAll("\\", "/").replace(/\/+$/, "");
  let candidateInput = rawPath.replaceAll("\\", "/").trim();
  if (
    rootPosix &&
    rootPosix !== "/" &&
    (candidateInput === rootPosix || candidateInput.startsWith(`${rootPosix}/`))
  ) {
    candidateInput = candidateInput.slice(rootPosix.length) || "/";
  }
  let rawNorm = normalizeLibraryFilePath(candidateInput);
  if (rawNorm.startsWith("/workspace/")) {
    rawNorm = normalizeLibraryFilePath(rawNorm.slice("/workspace".length));
  }
  if (!rawNorm || rawNorm === "/" || isExcludedLibraryFilePath(rawNorm)) {
    return { error: `路径 ${rawPath} 无效或属于内部受保护目录，无法作为交付物。` };
  }

  const probes: Array<{ fs: IFileSystemDriver; probePath: string; workspacePath: string }> = [];
  const seen = new Set<string>();
  const addProbe = (fs: IFileSystemDriver, probePath: string, workspacePath: string) => {
    const cleanWs = normalizeLibraryFilePath(workspacePath);
    const key = `${fs.getRootPath()}::${probePath}::${cleanWs}`;
    if (!cleanWs || isExcludedLibraryFilePath(cleanWs) || seen.has(key)) return;
    seen.add(key);
    probes.push({ fs, probePath, workspacePath: cleanWs });
  };

  if (workPrefix && workPrefix !== "/" && rawNorm.startsWith(`${workPrefix}/`)) {
    const stripped = normalizeLibraryFilePath(rawNorm.slice(workPrefix.length));
    addProbe(sessionFs, stripped, `${workPrefix}${stripped}`);
    addProbe(sessionFs, rawNorm, `${workPrefix}${rawNorm}`);
    addProbe(driver.fs, rawNorm, rawNorm);
  } else if (rawNorm.startsWith("/work/")) {
    addProbe(driver.fs, rawNorm, rawNorm);
    if (workPrefix && workPrefix !== "/") {
      addProbe(sessionFs, rawNorm, `${workPrefix}${rawNorm}`);
    }
  } else {
    if (workPrefix && workPrefix !== "/") {
      addProbe(sessionFs, rawNorm, `${workPrefix}${rawNorm}`);
    }
    addProbe(driver.fs, rawNorm, rawNorm);
  }

  let sawDir = false;
  for (const probe of probes) {
    const kind = await probeExistingFile(probe.fs, probe.probePath);
    if (kind === "file") {
      return { path: probe.workspacePath };
    }
    if (kind === "dir") {
      sawDir = true;
    }
  }

  if (sawDir) {
    return { error: `路径 ${rawPath} 是目录，无法作为文件交付。` };
  }
  return { error: `交付物文件 ${rawPath} 不存在或无法读取，请先写入文件或核对路径后再调用 sa_report。` };
}

const URL_STRIP_RE = /(?:https?|ftp|mailto):\/\/\S+|mailto:\S+/gi;
const BACKTICK_SPAN_RE = /`([^`\r\n]{1,300})`/g;
const PATH_TOKEN_RE =
  /(?:(?:\.{1,2}|\/)?(?:[\u4e00-\u9fa5A-Za-z0-9_.-]+\/)+[\u4e00-\u9fa5A-Za-z0-9_.-]+|(?:\.{1,2}\/|\/)?[\u4e00-\u9fa5A-Za-z0-9_-][\u4e00-\u9fa5A-Za-z0-9_.-]*\.[A-Za-z][A-Za-z0-9]{0,11})/g;
const LEADING_PUNCT_RE = /^[("'“‘「『【（<\[,:;]+/;
const TRAILING_PUNCT_RE = /[)"'”’」』】）>\],:;。，！？!?]+$/;

function sanitizeSummaryPathCandidate(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(LEADING_PUNCT_RE, "")
    .replace(TRAILING_PUNCT_RE, "")
    .replace(/^\.\//, "");
  if (!cleaned || cleaned.length > 300) return null;
  if (cleaned.includes("..") || cleaned.includes("://")) return null;
  if (/^\d+(?:\.\d+)+$/.test(cleaned)) return null;
  return cleaned;
}

/**
 * 从 Worker 的 ready 汇报摘要中提取潜在文件路径候选（自动剔除 URL 与标点）。
 * 所有候选均须经过 `resolveWorkerDeliverablePath` 的真实磁盘核验与排除目录过滤。
 * @author ding.shichen
 */
export function extractCandidateDeliverablePathsFromSummary(summary: string): string[] {
  const stripped = summary.replace(URL_STRIP_RE, " ");
  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const cleaned = sanitizeSummaryPathCandidate(raw);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    candidates.push(cleaned);
  };

  for (const match of stripped.matchAll(BACKTICK_SPAN_RE)) {
    const inner = match[1]?.trim();
    if (!inner) continue;
    if (!/\s/.test(inner)) {
      push(inner);
      continue;
    }
    for (const part of inner.split(/\s+/)) {
      for (const token of part.matchAll(PATH_TOKEN_RE)) {
        if (token[0]) push(token[0]);
      }
    }
  }

  for (const match of stripped.matchAll(PATH_TOKEN_RE)) {
    if (match[0]) push(match[0]);
  }

  return candidates;
}

/**
 * Router 与 Worker 工具集定义。所有领域变更均经由回调客户端发往中控 Engine（唯一写者）。
 * @author ding.shichen
 */
function formatToolResult(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** 一次领域工具调用的耗时和成败，用于诊断，不包含参数里的敏感内容。 */
export interface SuperagentToolCallTrace {
  tool: string;
  ok: boolean;
  durationMs: number;
  summary?: string;
  error?: string;
}

/** 创建 Router 可调用的领域工具，所有写入最终都回到中控。 */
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

/** 创建 Worker 的汇报、后台作业和交付工具，并限制它只能操作自己的工单。 */
export function createWorkerTools(deps: {
  callback: SuperagentCallbackConfig;
  ticketId: string;
  assignmentId: string;
  sessionId: string;
  workDirRelative: string;
  workDirPath?: string;
  client: SuperagentCallbackClient;
  driver: IHarnessDriver;
  prepareShell?: () => Promise<{
    shellDriver: IShellDriver;
    dispose?: () => Promise<void>;
  }>;
  bgJobs: SuperagentBackgroundJobManager;
  runSubagent: (prompt: string, signal: AbortSignal, description?: string) => Promise<string>;
  onJobComplete: (completion: BackgroundJobCompletion) => void;
  onBeforeReport?: () => Promise<void>;
  hasExplicitFinalDeliverable?: () => boolean;
  onReportSubmitted: () => void;
  signal?: AbortSignal;
  onToolCall?: (trace: SuperagentToolCallTrace) => void;
}) {
  const invoke = async (
    toolName: string,
    args: Record<string, unknown>,
    options?: { onSuccess?: () => void }
  ) => {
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
      options?.onSuccess?.();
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
        await deps.onBeforeReport?.();
        let nextArgs = args;
        if (args.state === "ready" && args.deliverables?.length) {
          const resolvedDeliverables: NonNullable<typeof args.deliverables> = [];
          const errors: string[] = [];
          for (const item of args.deliverables) {
            const resolved = await resolveWorkerDeliverablePath(
              deps.driver,
              deps.workDirRelative,
              item.path
            );
            if ("error" in resolved) {
              errors.push(resolved.error);
            } else {
              resolvedDeliverables.push({
                ...item,
                path: resolved.path
              });
            }
          }
          if (errors.length > 0) {
            return JSON.stringify({
              error: errors.join("；")
            });
          }
          nextArgs = {
            ...args,
            deliverables: resolvedDeliverables
          };
        } else if (
          args.state === "ready" &&
          (!args.deliverables || args.deliverables.length === 0) &&
          !deps.hasExplicitFinalDeliverable?.()
        ) {
          // 兜底：若 Worker 完成任务时未显式申报 deliverables 也未发过 final 交付物，
          // 则从 summary 中提取真实存在且非排除名单的文件路径补齐交付，避免用户点名要的文件缺失于资料库。
          const inferred: NonNullable<typeof args.deliverables> = [];
          const seenPaths = new Set<string>();
          for (const candidate of extractCandidateDeliverablePathsFromSummary(args.summary)) {
            if (inferred.length >= 20) break;
            const resolved = await resolveWorkerDeliverablePath(
              deps.driver,
              deps.workDirRelative,
              candidate
            );
            if (!("error" in resolved) && !seenPaths.has(resolved.path)) {
              seenPaths.add(resolved.path);
              inferred.push({ path: resolved.path });
            }
          }
          if (inferred.length > 0) {
            nextArgs = {
              ...args,
              deliverables: inferred
            };
          }
        }
        return invoke("sa_report", nextArgs, {
          onSuccess: () => deps.onReportSubmitted()
        });
      },
      {
        name: "sa_report",
        description:
          "向 Router 汇报当前任务状态（progress/ready/blocked/failed/dropped）；state='ready' 时若产出了交给用户的文件请通过 deliverables 申报真实路径，可选提交需人拍板的 human_action 问题。",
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
            workDirPath: deps.workDirPath,
            command: args.command,
            timeoutMinutes: args.timeout_minutes,
            driver: deps.driver,
            prepareShell: deps.prepareShell,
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
          runSubagent: (subPrompt, subSignal) =>
            deps.runSubagent(subPrompt, subSignal, args.description),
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
          "异步启动耗时命令（kind=shell）或独立子调查任务（kind=subagent，绑定当前工单隔离目录、文件/命令工具与已启用 Skill），立即返回 started，完成后结果会自动投递回本会话。",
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
