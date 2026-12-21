import { describe, expect, it, vi } from "vitest";
import { ToolMessage } from "@langchain/core/messages";
import {
  ACCEPT_EDITS_APPROVAL_TOOLS,
  MANUAL_DEFAULT_APPROVAL_TOOLS,
  resolveToolPermissionDecision
} from "@tracking-harness/protocol";
import { createToolPermissionMiddleware } from "../middleware/tool-permissions.js";
import { createExploreReadOnlyGuardMiddleware } from "../engine/explore-subagent.js";

describe("subagent permission middleware fail-closed security (#646)", () => {
  it("requires approval for bg_subagent in manual and accept_edits modes", () => {
    expect(MANUAL_DEFAULT_APPROVAL_TOOLS.has("bg_subagent")).toBe(true);
    expect(ACCEPT_EDITS_APPROVAL_TOOLS.has("bg_subagent")).toBe(true);
    expect(resolveToolPermissionDecision("bg_subagent", "manual").decision).toBe("ask");
    expect(resolveToolPermissionDecision("bg_subagent", "accept_edits").decision).toBe("ask");
    expect(resolveToolPermissionDecision("bg_subagent", "bypass_permissions").decision).toBe("allow");
  });

  it("denies ask-decision tools when enableInteractiveApproval is false instead of silently allowing", async () => {
    const mw = createToolPermissionMiddleware({
      getPermissionMode: () => "manual",
      rules: { allow: [], ask: [], deny: [] },
      enableInteractiveApproval: false
    });
    const handler = vi.fn(async () => new ToolMessage({ tool_call_id: "c1", name: "execute", content: "executed" }));
    const res = await (mw as unknown as {
      wrapToolCall: (req: unknown, next: unknown) => Promise<unknown>;
    }).wrapToolCall(
      {
        toolCall: { id: "c1", name: "execute", args: { command: "echo hi" } },
        state: { messages: [] }
      },
      handler
    );

    expect(handler).not.toHaveBeenCalled();
    expect(res).toBeInstanceOf(ToolMessage);
    expect((res as ToolMessage).status).toBe("error");
    expect(String((res as ToolMessage).content)).toContain("非交互后台执行环境");
    expect(String((res as ToolMessage).content)).toContain("execute");
  });

  it("denies user ask rules when enableInteractiveApproval is false even in auto mode", async () => {
    const mw = createToolPermissionMiddleware({
      getPermissionMode: () => "auto",
      rules: { allow: [], ask: ["read_file"], deny: [] },
      enableInteractiveApproval: false
    });
    const handler = vi.fn(async () => new ToolMessage({ tool_call_id: "c2", name: "read_file", content: "secret" }));
    const res = await (mw as unknown as {
      wrapToolCall: (req: unknown, next: unknown) => Promise<unknown>;
    }).wrapToolCall(
      {
        toolCall: { id: "c2", name: "read_file", args: { file_path: "/README.md" } },
        state: { messages: [] }
      },
      handler
    );

    expect(handler).not.toHaveBeenCalled();
    expect(res).toBeInstanceOf(ToolMessage);
    expect((res as ToolMessage).status).toBe("error");
  });

  it("enforces skillAllowedTools in explore read-only guard middleware", async () => {
    const mw = createExploreReadOnlyGuardMiddleware({
      skillAllowedTools: ["read_file"],
      activeSkillName: "readonly-audit"
    });
    const handler = vi.fn(async () => new ToolMessage({ tool_call_id: "c3", name: "grep", content: "matches" }));
    const res = await (mw as unknown as {
      wrapToolCall: (req: unknown, next: unknown) => Promise<unknown>;
    }).wrapToolCall(
      {
        toolCall: { id: "c3", name: "grep", args: { pattern: "foo" } },
        state: { messages: [] }
      },
      handler
    );

    expect(handler).not.toHaveBeenCalled();
    expect(res).toBeInstanceOf(ToolMessage);
    expect((res as ToolMessage).status).toBe("error");
    expect(String((res as ToolMessage).content)).toContain("readonly-audit");
  });

  it("allows orgDeniedTools to be enforced under bypass_permissions in non-interactive mode", async () => {
    const mw = createToolPermissionMiddleware({
      permissionMode: "bypass_permissions",
      orgDeniedTools: ["execute"],
      enableInteractiveApproval: false
    });
    const handler = vi.fn(async () => new ToolMessage({ tool_call_id: "c4", name: "execute", content: "ok" }));
    const res = await (mw as unknown as {
      wrapToolCall: (req: unknown, next: unknown) => Promise<unknown>;
    }).wrapToolCall(
      {
        toolCall: { id: "c4", name: "execute", args: { command: "ls" } },
        state: { messages: [] }
      },
      handler
    );

    expect(handler).not.toHaveBeenCalled();
    expect(res).toBeInstanceOf(ToolMessage);
    expect((res as ToolMessage).status).toBe("error");
    expect(String((res as ToolMessage).content)).toContain("execute");
  });
});
