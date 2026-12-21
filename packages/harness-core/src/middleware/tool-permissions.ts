import { HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { interrupt } from "@langchain/langgraph";
import { createMiddleware } from "langchain";
import {
  FILE_EDIT_TOOLS,
  resolveToolPermissionDecision,
  type PermissionMode,
  type ToolPermissionRules
} from "@tracking-harness/protocol";
import { extractTextContent } from "../utils/tokens.js";
import { evaluateAutoToolPermission } from "./auto-permission-classifier.js";

/** 这次审批是被固定规则、自动分类、权限模式还是用户自定义规则拦住的。 */
export type ToolApprovalRiskSource =
  | "static_rule"
  | "llm_classifier"
  | "classifier_fallback"
  | "mode_policy"
  | "user_rule";

/** 暂停工具前交给界面的审批内容：做什么、为什么要确认、能不能记住选择。 */
export interface ToolApprovalInterruptPayload {
  kind: "tool_approval";
  toolName: string;
  args: Record<string, unknown>;
  description: string;
  riskReason?: string;
  riskSource: ToolApprovalRiskSource;
  canAllowForSession: boolean;
  suggestSwitchMode?: PermissionMode;
}

/** 用户处理审批后交回图的决定，可以顺便改参数、记住选择或切换模式。 */
export interface ToolApprovalResumePayload {
  decision: "approve" | "edit" | "reject";
  editedArgs?: Record<string, unknown>;
  note?: string;
  rememberForSession?: boolean;
  switchPermissionMode?: PermissionMode;
}

/** 权限中间件读取当前模式、规则、技能白名单和审批回调的入口。 */
export interface ToolPermissionMiddlewareOptions {
  permissionMode?: PermissionMode;
  getPermissionMode?: () => PermissionMode;
  rules?: Partial<ToolPermissionRules> | null;
  getRules?: () => Partial<ToolPermissionRules> | null | undefined;
  orgDeniedTools?: readonly string[] | null;
  skillAllowedTools?: readonly string[] | null;
  activeSkillName?: string | null;
  getSessionAllowedTools?: () => ReadonlySet<string> | undefined;
  getAllowedPermissionModes?: () => readonly PermissionMode[] | undefined;
  approvalCache?: Map<string, ToolApprovalInterruptPayload>;
  classifierModel?: BaseChatModel | null;
  classifierTimeoutMs?: number;
  enableInteractiveApproval?: boolean;
  onToolArgsEdited?: (toolCallId: string, args: Record<string, unknown>) => void;
  onApprovalGranted?: (info: {
    toolName: string;
    rememberForSession?: boolean;
    switchPermissionMode?: PermissionMode;
  }) => Promise<void> | void;
}

function extractRecentUserGoal(state: unknown): string | undefined {
  const messages = (state as { messages?: readonly BaseMessage[] } | undefined)?.messages;
  if (!messages || messages.length === 0) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg && (HumanMessage.isInstance(msg) || msg.getType?.() === "human")) {
      const text = extractTextContent(msg.content).trim();
      if (text) return text.slice(0, 600);
    }
  }
  return undefined;
}

function buildStaticApprovalReason(
  mode: PermissionMode,
  source: "user-ask" | "mode-default"
): string {
  if (source === "user-ask") {
    return "命中个人「始终询问」工具规则，需人工确认后执行。";
  }
  switch (mode) {
    case "manual":
      return "当前为「手动确认」模式，执行变更或外部操作前需人工确认。";
    case "accept_edits":
      return "当前为「自动接受编辑」模式，除文件编辑外的操作需人工确认。";
    case "plan":
      return "当前为「规划」模式，执行 Shell 命令需人工确认。";
    default:
      return "该操作需要人工审批确认后方可执行。";
  }
}

function buildDenyMessage(
  name: string,
  source: string,
  activeSkillName?: string | null
): string {
  if (source === "organization") {
    return `Error: Tool "${name}" is blocked by organization security policy.`;
  }
  if (source === "skill-allowed-tools") {
    return activeSkillName
      ? `工具「${name}」不在技能「${activeSkillName}」的允许工具列表内，已拒绝调用。`
      : `工具「${name}」不在当前技能的允许工具列表内，已拒绝调用。`;
  }
  if (source === "plan-readonly") {
    return `当前处于「规划」模式，已阻止具有外部副作用的工具「${name}」。请仅进行只读调研并在 /plans/** 编写计划，完成后调用 exit_plan_mode 提交审核。`;
  }
  return `Error: Tool "${name}" is blocked by tool permission denylist.`;
}

function getCallCacheKey(toolCall: { id?: string; name: string; args?: unknown }): string {
  if (toolCall.id && toolCall.id.trim()) {
    return toolCall.id;
  }
  try {
    return `${toolCall.name}:${JSON.stringify(toolCall.args ?? {})}`;
  } catch {
    return toolCall.name;
  }
}

/**
 * 细粒度动态工具权限与审批拦截中间件：
 * 1) 在 `wrapModelCall` 阶段动态按当前权限模式隐藏命中禁用策略的工具（组织黑名单、用户黑名单、技能白名单、规划模式外部副作用工具）；
 * 2) 在 `wrapToolCall` 阶段实时执行 5 档模式权限判定 + `auto` 双层混合分类器评估；
 * 3) 需要人工审批时通过 LangGraph `interrupt()` 暂停并携带风险原因、会话级允许与切换模式建议，
 *    恢复后支持批准、编辑参数、拒绝原因反馈以及会话级/模式级热生效。
 *
 * @author ding.shichen
 */
export function createToolPermissionMiddleware(options: ToolPermissionMiddlewareOptions) {
  const resolveMode = (): PermissionMode =>
    options.getPermissionMode?.() ?? options.permissionMode ?? "auto";
  const resolveRules = (): Partial<ToolPermissionRules> | null | undefined =>
    options.getRules ? options.getRules() : options.rules;

  // 按 toolCallId 缓存需要审批的 payload，优先复用引擎级会话缓存，确保 resume 重建中间件时 100% 确定性进入同一 interrupt 且不重复调用 LLM 分类器。
  const pendingApprovalPayloads =
    options.approvalCache ?? new Map<string, ToolApprovalInterruptPayload>();

  return createMiddleware({
    name: "ToolPermissionMiddleware",
    wrapModelCall: (request, handler) => {
      const currentMode = resolveMode();
      const currentRules = resolveRules();
      const sessionAllowed = options.getSessionAllowedTools?.();
      const filteredTools = request.tools?.filter((tool) => {
        if (
          typeof tool !== "object" ||
          tool === null ||
          !("name" in tool) ||
          typeof tool.name !== "string"
        ) {
          return true;
        }
        const resolved = resolveToolPermissionDecision(
          tool.name,
          currentMode,
          currentRules,
          options.orgDeniedTools,
          options.skillAllowedTools,
          sessionAllowed
        );
        return resolved.decision !== "deny";
      });
      return handler({
        ...request,
        tools: filteredTools
      });
    },
    wrapToolCall: async (request, handler) => {
      const name = request.toolCall.name;
      const args =
        request.toolCall.args &&
        typeof request.toolCall.args === "object" &&
        !Array.isArray(request.toolCall.args)
          ? (request.toolCall.args as Record<string, unknown>)
          : {};
      const currentMode = resolveMode();
      const currentRules = resolveRules();
      const sessionAllowed = options.getSessionAllowedTools?.();
      const callKey = getCallCacheKey(request.toolCall);

      const resolved = resolveToolPermissionDecision(
        name,
        currentMode,
        currentRules,
        options.orgDeniedTools,
        options.skillAllowedTools,
        sessionAllowed
      );
      if (resolved.decision === "deny") {
        pendingApprovalPayloads.delete(callKey);
        return new ToolMessage({
          tool_call_id: request.toolCall.id ?? "",
          name,
          status: "error",
          content: buildDenyMessage(name, resolved.source, options.activeSkillName)
        });
      }

      let approvalPayload = pendingApprovalPayloads.get(callKey);

      if (!approvalPayload && options.enableInteractiveApproval === false) {
        if (resolved.decision === "ask") {
          pendingApprovalPayloads.delete(callKey);
          return new ToolMessage({
            tool_call_id: request.toolCall.id ?? "",
            name,
            status: "error",
            content: `当前为非交互后台执行环境，工具「${name}」需要人工审批，已拒绝自动放行，请回到主会话发起审批。`
          });
        }
        if (
          resolved.decision === "allow" &&
          currentMode === "auto" &&
          resolved.source === "mode-default"
        ) {
          const classification = await evaluateAutoToolPermission({
            toolName: name,
            args,
            recentUserGoal: extractRecentUserGoal(request.state),
            classifierModel: options.classifierModel,
            timeoutMs: options.classifierTimeoutMs
          });
          if (classification.decision === "ask") {
            pendingApprovalPayloads.delete(callKey);
            return new ToolMessage({
              tool_call_id: request.toolCall.id ?? "",
              name,
              status: "error",
              content:
                classification.reason ??
                `当前为非交互后台执行环境，智能权限评估判定工具「${name}」存在潜在风险，已拒绝自动放行，请回到主会话发起审批。`
            });
          }
        }
      }

      if (!approvalPayload && options.enableInteractiveApproval !== false) {
        if (resolved.decision === "ask") {
          const allowedModes = options.getAllowedPermissionModes?.();
          const canSuggestAcceptEdits =
            currentMode === "manual" &&
            FILE_EDIT_TOOLS.has(name) &&
            (!allowedModes || allowedModes.length === 0 || allowedModes.includes("accept_edits"));
          const riskSource: ToolApprovalRiskSource =
            resolved.source === "user-ask" ? "user_rule" : "mode_policy";
          const riskReason = buildStaticApprovalReason(
            currentMode,
            resolved.source === "user-ask" ? "user-ask" : "mode-default"
          );
          approvalPayload = {
            kind: "tool_approval",
            toolName: name,
            args,
            description: `Approve execution of ${name}?`,
            riskReason,
            riskSource,
            canAllowForSession: currentMode !== "plan",
            ...(canSuggestAcceptEdits ? { suggestSwitchMode: "accept_edits" } : {})
          };
        } else if (
          resolved.decision === "allow" &&
          currentMode === "auto" &&
          resolved.source === "mode-default"
        ) {
          const classification = await evaluateAutoToolPermission({
            toolName: name,
            args,
            recentUserGoal: extractRecentUserGoal(request.state),
            classifierModel: options.classifierModel,
            timeoutMs: options.classifierTimeoutMs
          });
          if (classification.decision === "ask") {
            approvalPayload = {
              kind: "tool_approval",
              toolName: name,
              args,
              description: `Auto 模式风险拦截：${name}`,
              riskReason:
                classification.reason ??
                "智能权限评估判定该操作存在潜在风险，已升级为人工审批。",
              riskSource: classification.source,
              canAllowForSession: true
            };
          }
        }

        if (approvalPayload) {
          pendingApprovalPayloads.set(callKey, approvalPayload);
        }
      }

      if (approvalPayload) {
        const resumeRaw = interrupt(approvalPayload) as ToolApprovalResumePayload | undefined;
        pendingApprovalPayloads.delete(callKey);

        if (!resumeRaw || resumeRaw.decision === "reject") {
          const rejectNote = resumeRaw?.note?.trim();
          return new ToolMessage({
            tool_call_id: request.toolCall.id ?? "",
            name,
            status: "error",
            content: rejectNote
              ? `用户拒绝了工具「${name}」的执行。用户反馈：${rejectNote}`
              : `Rejected by user: tool "${name}" was not approved.`
          });
        }

        if (resumeRaw.rememberForSession || resumeRaw.switchPermissionMode) {
          await options.onApprovalGranted?.({
            toolName: name,
            rememberForSession: resumeRaw.rememberForSession,
            switchPermissionMode: resumeRaw.switchPermissionMode
          });
        }

        if (
          resumeRaw.decision === "edit" &&
          resumeRaw.editedArgs &&
          typeof resumeRaw.editedArgs === "object"
        ) {
          if (request.toolCall.id) {
            options.onToolArgsEdited?.(request.toolCall.id, resumeRaw.editedArgs);
          }
          return handler({
            ...request,
            toolCall: {
              ...request.toolCall,
              args: resumeRaw.editedArgs
            }
          });
        }
      }

      return handler(request);
    }
  });
}
