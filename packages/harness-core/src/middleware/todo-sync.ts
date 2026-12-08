import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { StateSchema } from "@langchain/langgraph";
import { TODO_LIST_MIDDLEWARE_SYSTEM_PROMPT, createMiddleware, todoListMiddleware } from "langchain";
import { z } from "zod";
import type { TodoItem } from "@tracking-harness/protocol";

const DEFAULT_TOOL_COUNT_KEY = "__all__";
const EXEMPT_TOOL_COUNT_PREFIX = "__exempt__:";
const BLOCKED_STREAK_KEY = "__blocked_streak__";
const WRITE_TODOS_TOOL_NAME = "write_todos";
const UPDATED_TODO_LIST_PREFIX = "Updated todo list to ";

/**
 * 增强后的执行计划（`write_todos`）系统提示词：
 * 保留 LangChain 默认说明，同时显式要求阶段推进时及时同步（允许与业务工具同回合并发调用一次 `write_todos`）
 * 并在最终答复前核销全部已创建的待办项，避免页面进度卡死在第一项。
 * @author ding.shichen
 */
export const HARNESS_TODO_LIST_SYSTEM_PROMPT = `${TODO_LIST_MIDDLEWARE_SYSTEM_PROMPT}

## Real-Time Synchronization Requirements

- Treat the todo list as a live status board visible to the user throughout execution.
- Whenever you complete a step or transition to the next step, call \`write_todos\` immediately to mark finished items \`completed\` and the active item \`in_progress\`.
- You MAY call \`write_todos\` once in the same turn alongside your next action tool call(s) (e.g., \`read_file\`, \`grep\`, \`edit_file\`, \`execute\`) so status stays synchronized without wasting an extra round-trip — just never call \`write_todos\` twice in the same turn.
- Before delivering your final answer, make sure every item in the todo list accurately reflects final completion (\`completed\`, or remove items that are no longer relevant). Do not leave finished work stuck in \`in_progress\` or \`pending\`.`;

/**
 * 规范化外部/图状态中的原始待办数组为协议标准的 `TodoItem[]`。
 * 兼容 `"done"`、`"in-progress"`、`"canceled"` 等模型或 Profile 偶发变体。
 * @author ding.shichen
 */
export function normalizeRawTodos(raw: unknown): TodoItem[] | null {
  if (!Array.isArray(raw)) return null;
  const items: TodoItem[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const content = typeof rec.content === "string" ? rec.content.trim() : "";
    if (!content) continue;

    const rawStatus = typeof rec.status === "string" ? rec.status.trim().toLowerCase() : "";
    let status: TodoItem["status"] = "pending";
    if (rawStatus === "completed" || rawStatus === "done") {
      status = "completed";
    } else if (
      rawStatus === "in_progress" ||
      rawStatus === "in-progress" ||
      rawStatus === "running"
    ) {
      status = "in_progress";
    } else if (rawStatus === "cancelled" || rawStatus === "canceled") {
      status = "cancelled";
    }

    const id =
      typeof rec.id === "string" && rec.id.trim().length > 0 ? rec.id.trim() : `todo_${items.length}`;
    const activeForm =
      typeof rec.activeForm === "string" && rec.activeForm.trim().length > 0
        ? rec.activeForm.trim()
        : undefined;

    items.push({
      id,
      content,
      status,
      ...(activeForm ? { activeForm } : {})
    });
  }
  return items;
}

/**
 * 从 LangGraph `updates` 流节点值中提取最新的 `TodoItem[]`。
 * 同时兼容单对象 `{ todos }`、`Command({ update: { todos } })` 以及并发工具返回的数组结构。
 * @author ding.shichen
 */
export function extractTodosFromUpdateValue(nodeVal: unknown): TodoItem[] | null {
  if (!nodeVal || typeof nodeVal !== "object") return null;

  if (Array.isArray(nodeVal)) {
    let latest: TodoItem[] | null = null;
    for (const item of nodeVal) {
      const extracted = extractTodosFromUpdateValue(item);
      if (extracted !== null) {
        latest = extracted;
      }
    }
    return latest;
  }

  const rec = nodeVal as Record<string, unknown>;
  if ("todos" in rec) {
    return normalizeRawTodos(rec.todos);
  }
  if ("update" in rec && rec.update && typeof rec.update === "object") {
    return extractTodosFromUpdateValue(rec.update);
  }
  return null;
}

/**
 * 从成功执行的 `write_todos` 工具返回消息或其已解析参数中兜底提取 `TodoItem[]`。
 * @author ding.shichen
 */
export function extractTodosFromWriteTodosToolCompletion(
  toolMsg: Pick<ToolMessage, "name" | "status" | "content">,
  resolvedArgs?: Record<string, unknown>
): TodoItem[] | null {
  if (toolMsg.name !== WRITE_TODOS_TOOL_NAME || toolMsg.status === "error") {
    return null;
  }

  if (typeof toolMsg.content === "string" && toolMsg.content.startsWith(UPDATED_TODO_LIST_PREFIX)) {
    const rawJson = toolMsg.content.slice(UPDATED_TODO_LIST_PREFIX.length).trim();
    try {
      const parsed = JSON.parse(rawJson);
      const normalized = normalizeRawTodos(parsed);
      if (normalized !== null) return normalized;
    } catch {
      // 回退至已解析的工具调用参数
    }
  }

  if (resolvedArgs && "todos" in resolvedArgs) {
    return normalizeRawTodos(resolvedArgs.todos);
  }
  return null;
}

/**
 * 计算待办列表的稳定序列化签名，用于避免重复发射内容完全相同的 `todo.updated` 事件。
 * @author ding.shichen
 */
export function serializeTodosSignature(items: readonly TodoItem[]): string {
  return JSON.stringify(
    items.map((item) => ({
      id: item.id,
      content: item.content,
      status: item.status,
      activeForm: item.activeForm ?? null
    }))
  );
}

/**
 * 判断待办列表中是否仍包含未终结项（`in_progress` 或 `pending`）。
 * @author ding.shichen
 */
export function hasIncompleteTodos(items: readonly TodoItem[]): boolean {
  return items.some((item) => item.status === "in_progress" || item.status === "pending");
}

/**
 * 在一次任务回合正常完成（无中断挂起、未中止、无异常且已输出最终答复）时，
 * 将残留的 `in_progress` / `pending` 待办项收敛为 `completed`，保留已完成的项和已取消的项不变。
 * 若列表为空或不存在未终结项，返回 `null` 表示无需更新。
 * @author ding.shichen
 */
export function reconcileTodosOnRunCompletion(items: readonly TodoItem[]): TodoItem[] | null {
  if (items.length === 0 || !hasIncompleteTodos(items)) {
    return null;
  }
  return items.map((item) =>
    item.status === "in_progress" || item.status === "pending"
      ? { ...item, status: "completed" }
      : item
  );
}

function getMessageType(msg: BaseMessage): string {
  const rec = msg as unknown as { getType?: () => string; _getType?: () => string };
  return rec.getType?.() ?? rec._getType?.() ?? "";
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (block && typeof block === "object" && "text" in block) {
        return typeof (block as { text?: unknown }).text === "string"
          ? (block as { text: string }).text
          : "";
      }
      return "";
    })
    .join("\n");
}

interface TodoDriftMetrics {
  stepsSinceLastUpdate: number;
  toolCallsSinceLastUpdate: number;
  hitToolCallLimit: boolean;
}

/**
 * 基于当前回合消息流计算距离最近一次成功 `write_todos` 已推进的业务工具轮次与工具调用次数。
 * @author ding.shichen
 */
export function analyzeTodoDriftSinceLastUpdate(messages: readonly BaseMessage[]): TodoDriftMetrics {
  let stepsSinceLastUpdate = 0;
  let toolCallsSinceLastUpdate = 0;
  let hitToolCallLimit = false;

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg) continue;
    const msgType = getMessageType(msg);

    if (msgType === "human" || HumanMessage.isInstance(msg)) {
      break;
    }

    if (msgType === "tool" || ToolMessage.isInstance(msg)) {
      const toolMsg = msg as ToolMessage;
      if (toolMsg.name === WRITE_TODOS_TOOL_NAME && toolMsg.status !== "error") {
        break;
      }
      const text = extractMessageText(toolMsg.content);
      if (/Tool call limit exceeded/i.test(text)) {
        hitToolCallLimit = true;
      }
      continue;
    }

    if (msgType === "ai" || AIMessage.isInstance(msg)) {
      const aiMsg = msg as AIMessage;
      const toolCalls = Array.isArray(aiMsg.tool_calls) ? aiMsg.tool_calls : [];
      if (toolCalls.length === 0) continue;
      const nonTodoCalls = toolCalls.filter((tc) => tc.name !== WRITE_TODOS_TOOL_NAME);
      if (nonTodoCalls.length > 0) {
        stepsSinceLastUpdate += 1;
        toolCallsSinceLastUpdate += nonTodoCalls.length;
      }
      if (toolCalls.some((tc) => tc.name === WRITE_TODOS_TOOL_NAME)) {
        // 如果同一条 AI 消息里包含了 write_todos，但前面没遇到成功 ToolMessage，继续向下检查即可；
        // 若确实是最新调用但报错了，不归零。
      }
    }
  }

  return {
    stepsSinceLastUpdate,
    toolCallsSinceLastUpdate,
    hitToolCallLimit
  };
}

/**
 * 从消息历史中倒序提取最近一次成功执行的 `write_todos` 工具结果所对应的待办清单。
 * 用于在未声明 `todos` stateSchema 的中间件（如限流中间件）中感知当前待办状态。
 * @author ding.shichen
 */
export function extractLatestTodosFromMessages(messages: readonly BaseMessage[]): TodoItem[] | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg) continue;
    if (getMessageType(msg) === "tool" || ToolMessage.isInstance(msg)) {
      const toolMsg = msg as ToolMessage;
      if (toolMsg.name !== WRITE_TODOS_TOOL_NAME || toolMsg.status === "error") continue;
      const extracted = extractTodosFromWriteTodosToolCompletion(toolMsg);
      if (extracted !== null) return extracted;
    }
  }
  return null;
}

function resolveCurrentTodos(
  state: unknown,
  messages: readonly BaseMessage[]
): TodoItem[] {
  const stateRec = state as { todos?: unknown } | undefined;
  const fromState = normalizeRawTodos(stateRec?.todos);
  if (fromState !== null && fromState.length > 0) {
    return fromState;
  }
  const fromMessages = extractLatestTodosFromMessages(messages);
  if (fromMessages !== null) {
    return fromMessages;
  }
  return fromState ?? [];
}

function formatTodoSnapshotLines(todos: readonly TodoItem[]): string {
  return todos
    .map((item, idx) => `${idx + 1}. [${item.status}] ${item.content}`)
    .join("\n");
}

/** 执行计划落后于实际工具调用多久后，提醒模型先同步待办。 */
export interface TodoProgressMiddlewareOptions {
  /** 连续多少轮业务工具步骤未更新执行计划后注入瞬态同步提醒，默认 2。 */
  reminderAfterModelSteps?: number;
  /** 累计多少次业务工具调用未更新执行计划后注入瞬态同步提醒，默认 4。 */
  reminderAfterToolCalls?: number;
}

function buildTodoDriftReminder(
  request: {
    tools?: readonly unknown[];
    state?: unknown;
    messages?: readonly BaseMessage[];
    systemMessage?: unknown;
  },
  reminderAfterModelSteps: number,
  reminderAfterToolCalls: number
): string | null {
  const hasWriteTodosTool =
    !Array.isArray(request.tools) ||
    request.tools.some(
      (tool) =>
        typeof tool === "object" &&
        tool !== null &&
        "name" in tool &&
        (tool as { name?: unknown }).name === WRITE_TODOS_TOOL_NAME
    );
  if (!hasWriteTodosTool || !request.systemMessage) {
    return null;
  }

  const messages = Array.isArray(request.messages) ? request.messages : [];
  const todos = resolveCurrentTodos(request.state, messages);
  if (todos.length === 0 || !hasIncompleteTodos(todos)) {
    return null;
  }

  const drift = analyzeTodoDriftSinceLastUpdate(messages);
  const shouldRemind =
    drift.hitToolCallLimit ||
    drift.stepsSinceLastUpdate >= reminderAfterModelSteps ||
    drift.toolCallsSinceLastUpdate >= reminderAfterToolCalls;

  if (!shouldRemind) {
    return null;
  }

  const snapshotBlock = formatTodoSnapshotLines(todos);
  return drift.hitToolCallLimit
    ? `\n\n[Live Execution Plan Sync Reminder]\nAction tool calls have reached the per-run limit, but your execution plan still has unfinished items:\n${snapshotBlock}\nNote: \`write_todos\` is exempt from the action tool limit. Call \`write_todos\` once now to mark completed items \`completed\` (or remove obsolete items) before writing your final answer.`
    : `\n\n[Live Execution Plan Sync Reminder]\nYour live execution plan has not been updated for ${drift.stepsSinceLastUpdate} tool step(s) (${drift.toolCallsSinceLastUpdate} tool call(s)). Current items:\n${snapshotBlock}\nIf any step has finished or work has moved to the next step, call \`write_todos\` right now (you may batch it once in the same turn alongside your next action tool call) to update completed items to \`completed\` and the active item to \`in_progress\`. Before giving your final answer, reconcile all finished items to \`completed\`.`;
}

/**
 * 基于 LangChain `todoListMiddleware` 封装的增强版实时执行计划中间件：
 * - 复用官方 `write_todos` 工具、`todos` 状态槽位与并发调用守卫；
 * - 注入强化后的实时同步系统指令；
 * - 凭借自身 `todos` 状态槽位与消息历史兜底，在模型连续多轮工具调用未更新计划或触达业务工具限额时，
 *   瞬态向本次请求的 `systemMessage` 追加当前计划快照与同步提醒，不污染持久化对话历史。
 * @author ding.shichen
 */
export function createHarnessTodoListMiddleware(options: TodoProgressMiddlewareOptions = {}) {
  const reminderAfterModelSteps = Math.max(1, options.reminderAfterModelSteps ?? 2);
  const reminderAfterToolCalls = Math.max(1, options.reminderAfterToolCalls ?? 4);
  const baseMiddleware = todoListMiddleware({
    systemPrompt: HARNESS_TODO_LIST_SYSTEM_PROMPT
  });
  const innerWrapModelCall = baseMiddleware.wrapModelCall;
  if (typeof innerWrapModelCall === "function") {
    baseMiddleware.wrapModelCall = ((request, handler) => {
      const reminderText = buildTodoDriftReminder(
        request,
        reminderAfterModelSteps,
        reminderAfterToolCalls
      );
      if (!reminderText) {
        return innerWrapModelCall(request, handler);
      }
      return innerWrapModelCall(request, (enrichedRequest) =>
        handler({
          ...enrichedRequest,
          systemMessage: enrichedRequest.systemMessage
            ? enrichedRequest.systemMessage.concat(reminderText)
            : enrichedRequest.systemMessage
        })
      );
    }) as typeof innerWrapModelCall;
  }
  return baseMiddleware;
}

/**
 * 独立挂载的实时执行计划防漂移中间件（适合在已有 `todoListMiddleware` 之外单独组合使用）。
 * @author ding.shichen
 */
export function createTodoProgressMiddleware(options: TodoProgressMiddlewareOptions = {}) {
  const reminderAfterModelSteps = Math.max(1, options.reminderAfterModelSteps ?? 2);
  const reminderAfterToolCalls = Math.max(1, options.reminderAfterToolCalls ?? 4);

  return createMiddleware({
    name: "TodoProgressMiddleware",
    wrapModelCall: (request, handler) => {
      const reminderText = buildTodoDriftReminder(
        request,
        reminderAfterModelSteps,
        reminderAfterToolCalls
      );
      if (!reminderText || !request.systemMessage) {
        return handler(request);
      }
      return handler({
        ...request,
        systemMessage: request.systemMessage.concat(reminderText)
      });
    }
  });
}

/** 工具次数限制：整段会话、单次回合，以及对更新待办这类元工具的单独保护。 */
export interface HarnessToolCallLimitOptions {
  /** 整个会话线程累计允许的业务工具调用上限。 */
  threadLimit?: number;
  /** 单次运行回合允许的业务工具调用上限。 */
  runLimit?: number;
  /** 豁免计入业务工具限额的元工具名列表，默认 `["write_todos"]`。 */
  exemptToolNames?: readonly string[];
  /** 单次运行回合内单个豁免工具的防死循环保护上限，默认 40。 */
  exemptRunLimit?: number;
}

const toolCallLimitStateSchema = new StateSchema({
  threadToolCallCount: z.record(z.string(), z.number()).default({}),
  runToolCallCount: z.record(z.string(), z.number()).default({})
});

function buildToolLimitFallbackAssistantMessage(params: {
  hitThreadLimit: boolean;
  hitRunLimit: boolean;
  threadLimit?: number;
  runLimit?: number;
  blockedExemptNames: readonly string[];
}): AIMessage {
  if (params.hitThreadLimit) {
    return new AIMessage({
      content: `当前会话累计工具调用次数已达到上限（${params.threadLimit} 次），已停止继续执行工具。请根据现有结果继续，或新建会话后处理后续任务。`
    });
  }
  if (params.hitRunLimit) {
    return new AIMessage({
      content: `本轮任务的工具调用次数已达到上限（${params.runLimit} 次），已停止继续执行工具。请发送下一条消息以在当前会话中继续剩余步骤。`
    });
  }
  const exemptNames = Array.from(new Set(params.blockedExemptNames)).join("、") || WRITE_TODOS_TOOL_NAME;
  return new AIMessage({
    content: `本轮工具「${exemptNames}」调用次数已达到保护上限，已停止继续调用。`
  });
}

/**
 * 支持元工具豁免的工具调用限流中间件：
 * - 业务工具受 `threadLimit` / `runLimit` 约束，超限时通过 `exitBehavior: "continue"` 模式注入错误 `ToolMessage`；
 * - 若同一轮内所有待执行工具均被限流拦截，通过 `jumpTo: "model"` 把错误信息与预算提醒交回模型完成收尾（若模型仍连续忽略则兜底跳转 `end` 并返回可读提示）；
 * - 在 `beforeAgent` 与 `afterAgent` 均重置单轮计数，避免上一轮中断或异常报错后残留计数挤压新回合配额；
 * - `write_todos` 等纯进度同步元工具不消耗业务工具配额，在业务工具达到上限后仍允许执行以完成计划状态同步（同时受独立的 `exemptRunLimit` 防死循环保护）。
 * @author ding.shichen
 */
export function createToolCallLimitMiddleware(options: HarnessToolCallLimitOptions) {
  if (options.threadLimit === undefined && options.runLimit === undefined) {
    throw new Error("At least one limit must be specified (threadLimit or runLimit)");
  }
  if (
    options.threadLimit !== undefined &&
    options.runLimit !== undefined &&
    options.runLimit > options.threadLimit
  ) {
    throw new Error(
      `runLimit (${options.runLimit}) cannot exceed threadLimit (${options.threadLimit}).`
    );
  }

  const exemptTools = new Set(options.exemptToolNames ?? [WRITE_TODOS_TOOL_NAME]);
  const exemptRunLimit = Math.max(1, options.exemptRunLimit ?? 40);

  return createMiddleware({
    name: "ToolCallLimitMiddleware",
    stateSchema: toolCallLimitStateSchema,
    beforeAgent: () => ({ runToolCallCount: {} }),
    wrapModelCall: (request, handler) => {
      if (!request.systemMessage) {
        return handler(request);
      }
      const stateRec = request.state as
        | {
            threadToolCallCount?: Record<string, number>;
            runToolCallCount?: Record<string, number>;
          }
        | undefined;
      const currentThreadCount = stateRec?.threadToolCallCount?.[DEFAULT_TOOL_COUNT_KEY] ?? 0;
      const currentRunCount = stateRec?.runToolCallCount?.[DEFAULT_TOOL_COUNT_KEY] ?? 0;
      const hitThread =
        options.threadLimit !== undefined && currentThreadCount >= options.threadLimit;
      const hitRun = options.runLimit !== undefined && currentRunCount >= options.runLimit;
      if (!hitThread && !hitRun) {
        return handler(request);
      }
      const messages = Array.isArray(request.messages) ? request.messages : [];
      const currentTodos = resolveCurrentTodos(request.state, messages);
      const canStillSyncTodos =
        exemptTools.has(WRITE_TODOS_TOOL_NAME) && hasIncompleteTodos(currentTodos);
      const todoNote = canStillSyncTodos
        ? " You may still call `write_todos` once to reconcile open plan items before writing your final answer."
        : "";
      const limitNote = hitThread
        ? `\n\n[Tool Call Budget Exhausted]\nThis session has reached its cumulative action tool limit (${currentThreadCount}/${options.threadLimit}). Do NOT call any action tools.${todoNote} Summarize your completed work, verified findings, and remaining steps directly.`
        : `\n\n[Tool Call Budget Exhausted]\nThis run has reached its per-run action tool limit (${currentRunCount}/${options.runLimit}). Do NOT call any action tools.${todoNote} Summarize your completed work, verified findings, and remaining steps so the user can continue in a follow-up message.`;
      return handler({
        ...request,
        systemMessage: request.systemMessage.concat(limitNote)
      });
    },
    afterModel: {
      canJumpTo: ["model", "end"],
      hook: (state) => {
        const messages = Array.isArray(state.messages) ? state.messages : [];
        if (messages.length === 0) return;

        let lastAiIdx = -1;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const msg = messages[i];
          if (msg && (AIMessage.isInstance(msg) || getMessageType(msg) === "ai")) {
            lastAiIdx = i;
            break;
          }
        }
        if (lastAiIdx < 0) return;
        const lastAiMsg = messages[lastAiIdx] as AIMessage;
        if (!Array.isArray(lastAiMsg.tool_calls) || lastAiMsg.tool_calls.length === 0) {
          return;
        }

        const answeredIdsAfterLastAi = new Set<string>();
        for (let i = lastAiIdx + 1; i < messages.length; i += 1) {
          const msg = messages[i];
          if (msg && (ToolMessage.isInstance(msg) || getMessageType(msg) === "tool")) {
            const callId = (msg as ToolMessage).tool_call_id;
            if (typeof callId === "string" && callId) {
              answeredIdsAfterLastAi.add(callId);
            }
          }
        }
        const pendingToolCalls = lastAiMsg.tool_calls.filter(
          (tc) => !(typeof tc.id === "string" && tc.id && answeredIdsAfterLastAi.has(tc.id))
        );
        if (pendingToolCalls.length === 0) {
          return;
        }

        const threadCounts: Record<string, number> = {
          ...(state.threadToolCallCount ?? {})
        };
        const runCounts: Record<string, number> = {
          ...(state.runToolCallCount ?? {})
        };

        let currentThreadCount = threadCounts[DEFAULT_TOOL_COUNT_KEY] ?? 0;
        let currentRunCount = runCounts[DEFAULT_TOOL_COUNT_KEY] ?? 0;

        const blockedActionCalls: Array<{ id?: string; name: string }> = [];
        const blockedExemptCalls: Array<{ id?: string; name: string }> = [];
        let allowedActionCount = 0;
        let anyAllowed = false;
        let hitThreadLimit = false;
        let hitRunLimit = false;

        for (const toolCall of pendingToolCalls) {
          if (exemptTools.has(toolCall.name)) {
            const exemptKey = `${EXEMPT_TOOL_COUNT_PREFIX}${toolCall.name}`;
            const currentExemptCount = runCounts[exemptKey] ?? 0;
            if (currentExemptCount + 1 > exemptRunLimit) {
              blockedExemptCalls.push(toolCall);
              runCounts[exemptKey] = currentExemptCount + 1;
            } else {
              runCounts[exemptKey] = currentExemptCount + 1;
              anyAllowed = true;
            }
            continue;
          }

          const exceededThread =
            options.threadLimit !== undefined && currentThreadCount + 1 > options.threadLimit;
          const exceededRun =
            options.runLimit !== undefined && currentRunCount + 1 > options.runLimit;
          if (exceededThread || exceededRun) {
            blockedActionCalls.push(toolCall);
            if (exceededThread) hitThreadLimit = true;
            if (exceededRun) hitRunLimit = true;
          } else {
            currentThreadCount += 1;
            currentRunCount += 1;
            allowedActionCount += 1;
            anyAllowed = true;
          }
        }

        threadCounts[DEFAULT_TOOL_COUNT_KEY] = currentThreadCount;
        runCounts[DEFAULT_TOOL_COUNT_KEY] = currentRunCount + blockedActionCalls.length;

        if (blockedActionCalls.length === 0 && blockedExemptCalls.length === 0) {
          runCounts[BLOCKED_STREAK_KEY] = 0;
          if (anyAllowed) {
            return {
              threadToolCallCount: threadCounts,
              runToolCallCount: runCounts
            };
          }
          return;
        }

        if (allowedActionCount > 0) {
          runCounts[BLOCKED_STREAK_KEY] = 0;
        }

        const currentTodos = resolveCurrentTodos(state, messages);
        const hasOpenTodos =
          exemptTools.has(WRITE_TODOS_TOOL_NAME) && hasIncompleteTodos(currentTodos);
        const limitDetail = hitThreadLimit
          ? `thread limit: ${options.threadLimit}`
          : `run limit: ${options.runLimit}`;
        const actionLimitMessage = hasOpenTodos
          ? `Tool call limit exceeded (${limitDetail}) for action tools. Do not make additional action tool calls; you may still call \`write_todos\` once to reconcile your execution plan before writing your final answer.`
          : `Tool call limit exceeded (${limitDetail}). Do not make additional tool calls; summarize your verified findings and remaining steps directly.`;

        const artificialMessages: ToolMessage[] = [
          ...blockedActionCalls.map(
            (tc) =>
              new ToolMessage({
                content: actionLimitMessage,
                tool_call_id: tc.id ?? "",
                name: tc.name,
                status: "error"
              })
          ),
          ...blockedExemptCalls.map(
            (tc) =>
              new ToolMessage({
                content: `Tool call limit exceeded. Do not call '${tc.name}' again.`,
                tool_call_id: tc.id ?? "",
                name: tc.name,
                status: "error"
              })
          )
        ];

        if (anyAllowed) {
          return {
            threadToolCallCount: threadCounts,
            runToolCallCount: runCounts,
            messages: artificialMessages
          };
        }

        // 当本步所有待执行工具都被拦截时，ReactAgent 默认路由会因无 pending 工具调用而直接退出图执行；
        // 首次全拦截时显式 jumpTo: "model"，让模型消费错误提示并完成总结或收尾；
        // 若模型仍连续无视限流提示继续发起受限调用，则兜底返回中文说明并结束本次执行防止死循环。
        const nextStreak = (runCounts[BLOCKED_STREAK_KEY] ?? 0) + 1;
        runCounts[BLOCKED_STREAK_KEY] = nextStreak;
        if (nextStreak === 1) {
          return {
            threadToolCallCount: threadCounts,
            runToolCallCount: runCounts,
            messages: artificialMessages,
            jumpTo: "model"
          };
        }

        const fallbackAiMsg = buildToolLimitFallbackAssistantMessage({
          hitThreadLimit,
          hitRunLimit,
          threadLimit: options.threadLimit,
          runLimit: options.runLimit,
          blockedExemptNames: blockedExemptCalls.map((tc) => tc.name)
        });
        return {
          threadToolCallCount: threadCounts,
          runToolCallCount: runCounts,
          messages: [...artificialMessages, fallbackAiMsg],
          jumpTo: "end"
        };
      }
    },
    afterAgent: () => ({ runToolCallCount: {} })
  });
}
