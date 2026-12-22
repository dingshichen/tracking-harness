/**
 * 规划模式（`plan`）完整闭环中间件：
 * - 在 `plan` 模式下向主代理注册并暴露 `exit_plan_mode` 工具（非 `plan` 模式下在模型侧隐藏且调用时拒绝）；
 * - 模型调研并编写方案（如写入 `/plans/**`）后调用 `exit_plan_mode`，自动读取计划文件内容并通过 LangGraph `interrupt()` 弹出计划审批卡；
 * - 用户批准并选定目标执行模式后，在同一运行中热切换会话权限模式并继续执行；
 * - 用户拒绝并填写反馈意见时，保持 `plan` 模式并将修改意见交回模型继续修订计划。
 *
 * @author ding.shichen
 */
import { ToolMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { interrupt } from "@langchain/langgraph";
import { createMiddleware } from "langchain";
import { z } from "zod";
import {
  getPermissionModeLabel,
  normalizePermissionMode,
  PERMISSION_MODES,
  type PermissionMode
} from "@tracking-harness/protocol";

/** 规划完成后请求用户审批并切到执行模式的工具名。 */
export const EXIT_PLAN_MODE_TOOL_NAME = "exit_plan_mode" as const;

const PREFERRED_EXECUTION_MODES: readonly PermissionMode[] = [
  "auto",
  "accept_edits",
  "manual",
  "bypass_permissions"
];

/** 计划审批卡需要展示的标题、正文、计划文件和可选执行模式。 */
export interface PlanApprovalInterruptPayload {
  kind: "plan_approval";
  toolName: typeof EXIT_PLAN_MODE_TOOL_NAME;
  args: Record<string, unknown>;
  description: string;
  planTitle: string;
  planFilePath?: string;
  planContent: string;
  suggestSwitchMode: PermissionMode;
  availableTargetModes: PermissionMode[];
}

/** 用户批准或退回计划时带回的决定、目标模式和修改意见。 */
export interface PlanApprovalResumePayload {
  decision: "approve" | "edit" | "reject";
  switchPermissionMode?: PermissionMode;
  note?: string;
}

/** 规划中间件读取当前模式、读取计划文件、格式化展示路径，以及批准后切换模式的回调。 */
export interface PlanModeMiddlewareOptions {
  getPermissionMode: () => PermissionMode;
  getAllowedPermissionModes?: () => readonly PermissionMode[] | undefined;
  readPlanFile?: (planFilePath: string) => Promise<string | null>;
  formatPlanFilePath?: (planFilePath: string) => string;
  onPlanApproved?: (targetMode: PermissionMode) => Promise<void> | void;
}

const ExitPlanModeInputSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .describe("Concise title of the proposed implementation plan"),
  summary: z
    .string()
    .trim()
    .min(1)
    .max(24_000)
    .describe("Complete or concise Markdown summary of the plan for user review"),
  plan_file_path: z
    .string()
    .trim()
    .optional()
    .describe("Optional virtual path to the written plan file under /plans/** (e.g. /plans/feature.md)")
});

function resolveAvailableTargetModes(
  allowedModes?: readonly PermissionMode[]
): PermissionMode[] {
  const allowedSet =
    allowedModes && allowedModes.length > 0
      ? new Set(allowedModes)
      : new Set<PermissionMode>(PERMISSION_MODES);
  const nonPlan = PREFERRED_EXECUTION_MODES.filter(
    (mode) => mode !== "plan" && allowedSet.has(mode)
  );
  if (nonPlan.length > 0) {
    return nonPlan;
  }
  return ["auto"];
}

function getToolName(toolObj: unknown): string | null {
  if (typeof toolObj === "object" && toolObj !== null && "name" in toolObj) {
    const name = (toolObj as { name?: unknown }).name;
    return typeof name === "string" ? name : null;
  }
  return null;
}

/**
 * 构建规划模式退出审批中间件与 `exit_plan_mode` 内置工具。
 * @author ding.shichen
 */
export function createPlanModeMiddleware(options: PlanModeMiddlewareOptions) {
  const exitPlanModeTool = tool(
    async (input) => {
      if (options.getPermissionMode() !== "plan") {
        return "当前会话不处于规划模式，无需调用 exit_plan_mode。";
      }

      const availableTargetModes = resolveAvailableTargetModes(
        options.getAllowedPermissionModes?.()
      );
      const suggestSwitchMode = availableTargetModes[0] ?? "auto";

      let planContent = input.summary;
      const planFilePath = input.plan_file_path?.trim() || undefined;
      const displayPlanFilePath =
        planFilePath && options.formatPlanFilePath
          ? options.formatPlanFilePath(planFilePath)
          : planFilePath;
      if (planFilePath && options.readPlanFile) {
        try {
          const loaded = await options.readPlanFile(planFilePath);
          if (loaded && loaded.trim()) {
            planContent = loaded.trim().slice(0, 32_000);
          }
        } catch {
          // 计划文件读取失败时回退使用参数中的 summary 正文
        }
      }

      const payload: PlanApprovalInterruptPayload = {
        kind: "plan_approval",
        toolName: EXIT_PLAN_MODE_TOOL_NAME,
        args: {
          title: input.title,
          summary: input.summary,
          ...(planFilePath ? { plan_file_path: planFilePath } : {})
        },
        description: `请审阅实施计划「${input.title}」，批准后将切换执行模式并开始实施。`,
        planTitle: input.title,
        ...(displayPlanFilePath ? { planFilePath: displayPlanFilePath } : {}),
        planContent,
        suggestSwitchMode,
        availableTargetModes
      };

      const resumeRaw = interrupt(payload) as PlanApprovalResumePayload | undefined;
      if (!resumeRaw || resumeRaw.decision === "reject") {
        const feedback = resumeRaw?.note?.trim();
        return feedback
          ? `用户未批准当前计划，要求先按以下意见修订（继续保持规划模式）：${feedback}。请修订计划后再次调用 exit_plan_mode 提交审核。`
          : "用户未批准当前计划，请保持规划模式，根据用户诉求重新完善方案后再调用 exit_plan_mode 提交审核。";
      }

      const requestedTarget = resumeRaw.switchPermissionMode
        ? normalizePermissionMode(resumeRaw.switchPermissionMode, suggestSwitchMode)
        : suggestSwitchMode;
      const targetMode = availableTargetModes.includes(requestedTarget)
        ? requestedTarget
        : suggestSwitchMode;

      await options.onPlanApproved?.(targetMode);
      const targetLabel = getPermissionModeLabel(targetMode);
      return `计划「${input.title}」已获用户批准，当前执行模式已切换为「${targetLabel}」（${targetMode}）。你现在可以直接修改工作区文件并按已批准的计划开始实施。`;
    },
    {
      name: EXIT_PLAN_MODE_TOOL_NAME,
      description:
        "Available ONLY in `plan` mode. Present the completed implementation plan (summary and optional `/plans/**` file path) for explicit user approval so the session can transition out of planning mode into an execution mode.",
      schema: ExitPlanModeInputSchema
    }
  );

  return createMiddleware({
    name: "PlanModeMiddleware",
    tools: [exitPlanModeTool],
    wrapModelCall: (request, handler) => {
      if (options.getPermissionMode() === "plan") {
        return handler(request);
      }
      const filteredTools = request.tools?.filter(
        (toolObj) => getToolName(toolObj) !== EXIT_PLAN_MODE_TOOL_NAME
      );
      return handler({
        ...request,
        tools: filteredTools
      });
    },
    wrapToolCall: async (request, handler) => {
      if (
        request.toolCall.name === EXIT_PLAN_MODE_TOOL_NAME &&
        options.getPermissionMode() !== "plan"
      ) {
        return new ToolMessage({
          tool_call_id: request.toolCall.id ?? "",
          name: EXIT_PLAN_MODE_TOOL_NAME,
          status: "error",
          content: "当前会话不处于规划模式，无法调用 exit_plan_mode。"
        });
      }
      return handler(request);
    }
  });
}
