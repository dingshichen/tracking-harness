import { describe, expect, it } from "vitest";
import {
  getPermissionModeLabel,
  HarnessEventSchema,
  HarnessSettingsSchema,
  normalizeAllowedPermissionModes,
  normalizePermissionMode,
  PERMISSION_MODE_METADATA,
  PERMISSION_MODES,
  PermissionModeSchema,
  resolveToolPermissionDecision,
  RpcMethodSchemas,
  SessionSummarySchema
} from "../index.js";

describe("Claude Desktop 5-mode permission protocol & decision matrix (#414)", () => {
  it("exposes 5 canonical modes in Claude Desktop order with Chinese metadata and legacy compatibility", () => {
    expect(PERMISSION_MODES).toEqual([
      "auto",
      "manual",
      "accept_edits",
      "plan",
      "bypass_permissions"
    ]);
    expect(PERMISSION_MODE_METADATA.map((m) => m.value)).toEqual(PERMISSION_MODES);
    expect(PERMISSION_MODE_METADATA.map((m) => m.label)).toEqual([
      "自动",
      "手动确认",
      "自动接受编辑",
      "规划",
      "跳过权限"
    ]);
    expect(PERMISSION_MODE_METADATA.map((m) => m.shortcutKey)).toEqual(["1", "2", "3", "4", "5"]);
    expect(PERMISSION_MODE_METADATA[0]?.recommended).toBe(true);
    expect(PERMISSION_MODE_METADATA[4]?.dangerous).toBe(true);

    // 兼容历史值 ask -> manual、code -> accept_edits
    expect(PermissionModeSchema.parse("ask")).toBe("manual");
    expect(PermissionModeSchema.parse("code")).toBe("accept_edits");
    expect(PermissionModeSchema.parse("BYPASS_PERMISSIONS")).toBe("bypass_permissions");
    expect(() => PermissionModeSchema.parse("unknown_mode")).toThrow();

    expect(normalizePermissionMode("ask")).toBe("manual");
    expect(normalizePermissionMode("code")).toBe("accept_edits");
    expect(normalizePermissionMode("invalid", "plan")).toBe("plan");
    expect(normalizeAllowedPermissionModes(["code", "ask", "auto", "ask", "bad"])).toEqual([
      "auto",
      "manual",
      "accept_edits"
    ]);

    expect(getPermissionModeLabel("ask")).toBe("手动确认");
    expect(getPermissionModeLabel("code")).toBe("自动接受编辑");
    expect(getPermissionModeLabel("bypass_permissions")).toBe("跳过权限");

    const parsedSettings = HarnessSettingsSchema.parse({ permissionMode: "ask" });
    expect(parsedSettings.permissionMode).toBe("manual");

    const parsedSession = SessionSummarySchema.parse({
      id: "sess_1",
      title: "Legacy",
      status: "idle",
      permissionMode: "code",
      workspaceRoot: "/",
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T00:00:00.000Z"
    });
    expect(parsedSession.permissionMode).toBe("accept_edits");
  });

  it("enforces strict tool permission boundaries across manual, accept_edits, plan, auto, and bypass_permissions", () => {
    // 1. manual: 只读与 web_search/web_fetch 放行，其余写/删/执行/浏览器/MCP 全部询问
    expect(resolveToolPermissionDecision("read_file", "manual")).toEqual({
      decision: "allow",
      source: "mode-default"
    });
    expect(resolveToolPermissionDecision("web_search", "manual")).toEqual({
      decision: "allow",
      source: "mode-default"
    });
    for (const tool of [
      "write_file",
      "edit_file",
      "delete",
      "execute",
      "browser_navigate",
      "browser_click",
      "browser_type",
      "github__create_issue"
    ]) {
      expect(resolveToolPermissionDecision(tool, "manual")).toEqual({
        decision: "ask",
        source: "mode-default"
      });
    }

    // 2. accept_edits: 自动放行 write_file / edit_file，但 delete / execute / 浏览器 / MCP 仍需审批
    expect(resolveToolPermissionDecision("write_file", "accept_edits")).toEqual({
      decision: "allow",
      source: "mode-default"
    });
    expect(resolveToolPermissionDecision("edit_file", "accept_edits")).toEqual({
      decision: "allow",
      source: "mode-default"
    });
    for (const tool of ["delete", "execute", "browser_navigate", "browser_click", "github__create_issue"]) {
      expect(resolveToolPermissionDecision(tool, "accept_edits")).toEqual({
        decision: "ask",
        source: "mode-default"
      });
    }

    // 3. plan: 阻断浏览器写交互与外部非只读 MCP，放行只读 MCP 资源读取，execute 需审批
    expect(resolveToolPermissionDecision("browser_navigate", "plan")).toEqual({
      decision: "deny",
      source: "plan-readonly"
    });
    expect(resolveToolPermissionDecision("github__create_issue", "plan")).toEqual({
      decision: "deny",
      source: "plan-readonly"
    });
    expect(resolveToolPermissionDecision("docs__read_mcp_resource", "plan")).toEqual({
      decision: "allow",
      source: "mode-default"
    });
    expect(resolveToolPermissionDecision("execute", "plan")).toEqual({
      decision: "ask",
      source: "mode-default"
    });

    // 4. bypass_permissions: 跳过模式默认审批与个人 ask 规则，但绝不可绕过 orgDeniedTools / user-deny / skill allowed-tools
    expect(
      resolveToolPermissionDecision("execute", "bypass_permissions", { ask: ["execute"] }, [])
    ).toEqual({
      decision: "allow",
      source: "bypass-permissions"
    });
    expect(
      resolveToolPermissionDecision("delete", "bypass_permissions", { allow: ["*"] }, ["delete"])
    ).toEqual({
      decision: "deny",
      source: "organization"
    });
    expect(
      resolveToolPermissionDecision("execute", "bypass_permissions", { deny: ["execute"] }, [])
    ).toEqual({
      decision: "deny",
      source: "user-deny"
    });
    expect(
      resolveToolPermissionDecision("execute", "bypass_permissions", null, [], ["read_file"])
    ).toEqual({
      decision: "deny",
      source: "skill-allowed-tools"
    });

    // 5. sessionAllowedTools 跳过本会话重复询问，但不能突破 plan 写外设保护或 deny 规则
    expect(
      resolveToolPermissionDecision("execute", "manual", { ask: ["execute"] }, [], null, new Set(["execute"]))
    ).toEqual({
      decision: "allow",
      source: "session-allow"
    });
    expect(
      resolveToolPermissionDecision("browser_navigate", "plan", null, [], null, new Set(["browser_navigate"]))
    ).toEqual({
      decision: "deny",
      source: "plan-readonly"
    });
  });

  it("validates extended approval.requested, session.permission_mode_changed, and session.resumeApproval schemas", () => {
    const planApprovalEv = HarnessEventSchema.parse({
      type: "approval.requested",
      interruptId: "int_plan_1",
      toolName: "exit_plan_mode",
      args: { title: "重构方案", summary: "步骤 1" },
      description: "请审阅计划",
      kind: "plan",
      planTitle: "重构方案",
      planFilePath: "/plans/refactor.md",
      planContent: "# 重构方案\n\n- 步骤 1",
      suggestSwitchMode: "accept_edits",
      availableTargetModes: ["auto", "accept_edits", "manual"]
    });
    expect(planApprovalEv.type).toBe("approval.requested");

    const modeChangedEv = HarnessEventSchema.parse({
      type: "session.permission_mode_changed",
      permissionMode: "accept_edits",
      previousPermissionMode: "plan",
      reason: "计划已批准"
    });
    expect(modeChangedEv.type).toBe("session.permission_mode_changed");

    const resumeParams = RpcMethodSchemas["session.resumeApproval"].params.parse({
      sessionId: "sess_1",
      interruptId: "int_1",
      decision: "approve",
      rememberForSession: true,
      switchPermissionMode: "code"
    });
    expect(resumeParams.switchPermissionMode).toBe("accept_edits");
    expect(resumeParams.rememberForSession).toBe(true);
  });
});
