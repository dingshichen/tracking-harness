import { ToolMessage } from "@langchain/core/messages";
import { createMiddleware } from "langchain";
import {
  resolveToolPermissionDecision,
  type PermissionMode,
  type ToolPermissionRules
} from "@tracking-harness/protocol";

export interface ToolPermissionMiddlewareOptions {
  permissionMode: PermissionMode;
  rules?: Partial<ToolPermissionRules> | null;
  orgDeniedTools?: readonly string[] | null;
  skillAllowedTools?: readonly string[] | null;
  activeSkillName?: string | null;
}

/**
 * 细粒度工具级权限拦截中间件：
 * 1) 在 `wrapModelCall` 阶段隐藏所有命中的禁用工具（含组织强制黑名单、用户拒绝规则与显式选中技能的 `allowed-tools` 约束）；
 * 2) 在 `wrapToolCall` 阶段（位于 HITL 之前）对任何强行或幻觉触发的越权工具直接返回拒绝消息，
 *    确保组织禁用策略、用户 Denylist 与技能工具约束绝不被审批或本地配置绕过。
 *
 * @author ding.shichen
 */
export function createToolPermissionMiddleware(options: ToolPermissionMiddlewareOptions) {
  return createMiddleware({
    name: "ToolPermissionMiddleware",
    wrapModelCall: (request, handler) => {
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
          options.permissionMode,
          options.rules,
          options.orgDeniedTools,
          options.skillAllowedTools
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
      const resolved = resolveToolPermissionDecision(
        name,
        options.permissionMode,
        options.rules,
        options.orgDeniedTools,
        options.skillAllowedTools
      );
      if (resolved.decision === "deny") {
        const reason =
          resolved.source === "organization"
            ? `Error: Tool "${name}" is blocked by organization security policy.`
            : resolved.source === "skill-allowed-tools"
              ? options.activeSkillName
                ? `工具「${name}」不在技能「${options.activeSkillName}」的允许工具列表内，已拒绝调用。`
                : `工具「${name}」不在当前技能的允许工具列表内，已拒绝调用。`
              : `Error: Tool "${name}" is blocked by tool permission denylist.`;
        return new ToolMessage({
          tool_call_id: request.toolCall.id ?? "",
          name,
          status: "error",
          content: reason
        });
      }
      return handler(request);
    }
  });
}
