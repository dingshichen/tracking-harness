import { describe, expect, it } from "vitest";
import {
  BUILTIN_SLASH_COMMAND_NAMES,
  extractLeadingSlashSkillToken,
  HarnessEventEnvelopeSchema,
  HarnessSettingsPatchSchema,
  MemoryFileSummarySchema,
  normalizeHarnessSettings,
  parseSkillAllowedToolsScalar,
  parseSkillFrontmatterAllowedTools,
  resolveToolPermissionDecision,
  RpcMethodSchemas,
  SkillSummarySchema
} from "../index.js";

describe("protocol skills & memory schemas", () => {
  it("validates scoped SkillSummary, MemoryFileSummary, disabled settings, and #98 RPC schemas", () => {
    const skill = SkillSummarySchema.parse({
      id: "demo",
      name: "demo",
      description: "Demo skill",
      path: "/skills/demo/SKILL.md",
      scope: "global"
    });
    expect(skill.scope).toBe("global");
    expect(skill.enabled).toBe(true);

    const mem = MemoryFileSummarySchema.parse({
      path: "/memories/AGENTS.md",
      title: "Project AGENTS.md",
      tokensEstimate: 42
    });
    expect(mem.scope).toBe("project");
    expect(mem.enabled).toBe(true);

    const settings = normalizeHarnessSettings({
      disabledSkillIds: ["s1", "s1"],
      disabledMemoryPaths: ["/memories/AGENTS.md", "/memories/AGENTS.md"]
    });
    expect(settings.disabledSkillIds).toEqual(["s1"]);
    expect(settings.disabledMemoryPaths).toEqual(["/memories/AGENTS.md"]);

    const patch = HarnessSettingsPatchSchema.parse({
      disabledSkillIds: ["s2"]
    });
    expect(patch.disabledSkillIds).toEqual(["s2"]);
    expect(patch.disabledMemoryPaths).toBeUndefined();

    expect(RpcMethodSchemas["skills.read"].params.safeParse({}).success).toBe(false);
    expect(RpcMethodSchemas["skills.read"].params.safeParse({ id: "demo" }).success).toBe(true);
    expect(
      RpcMethodSchemas["skills.toggle"].params.safeParse({ id: "demo", enabled: false }).success
    ).toBe(true);
    expect(
      RpcMethodSchemas["memories.write"].params.safeParse({
        path: "/memories/AGENTS.md",
        content: "# Updated"
      }).success
    ).toBe(true);
    expect(
      RpcMethodSchemas["memories.toggle"].params.safeParse({
        path: "/memories/AGENTS.md",
        enabled: false
      }).success
    ).toBe(true);
  });

  it("parses SKILL.md allowed-tools frontmatter, validates RPC/event schemas, and enforces permission precedence (#207)", () => {
    // 1. YAML 块列表、内联数组、逗号/空格字符串、引号、块标量、空值与正文隔离
    expect(
      parseSkillFrontmatterAllowedTools(
        [
          "---",
          "name: safe-reader",
          "description: Read only helper",
          "allowed-tools:",
          "  - read_file # inline comment",
          '  - "grep"',
          "  - 'ls'",
          "  - read_file",
          "---",
          "# Body",
          "allowed-tools: execute, delete"
        ].join("\n")
      )
    ).toEqual(["read_file", "grep", "ls"]);

    expect(
      parseSkillFrontmatterAllowedTools(
        [
          "---",
          "name: inline-skill",
          'allowed-tools: ["read_file", "browser_*", grep]',
          "---",
          "Body"
        ].join("\n")
      )
    ).toEqual(["read_file", "browser_*", "grep"]);

    expect(
      parseSkillFrontmatterAllowedTools(
        [
          "---",
          "name: scalar-skill",
          'allowed-tools: "read_file, write_file grep"',
          "---",
          "Body"
        ].join("\n")
      )
    ).toEqual(["read_file", "write_file", "grep"]);

    expect(
      parseSkillFrontmatterAllowedTools(
        [
          "---",
          "name: block-scalar-skill",
          "allowed-tools: >-",
          "  read_file, grep",
          "  glob",
          "---",
          "Body"
        ].join("\n")
      )
    ).toEqual(["read_file", "grep", "glob"]);

    expect(
      parseSkillFrontmatterAllowedTools(
        ["---", "name: empty-skill", "allowed-tools: []", "---", "Body"].join("\n")
      )
    ).toBeUndefined();
    expect(
      parseSkillFrontmatterAllowedTools(
        ["---", "name: null-skill", "allowed-tools: null", "---", "Body"].join("\n")
      )
    ).toBeUndefined();
    expect(parseSkillFrontmatterAllowedTools("allowed-tools: execute")).toBeUndefined();
    expect(parseSkillAllowedToolsScalar('"read_file" "grep", ls')).toEqual([
      "read_file",
      "grep",
      "ls"
    ]);

    // 2. 前缀 /<skillId> 提取与内置斜杠命令隔离
    expect(BUILTIN_SLASH_COMMAND_NAMES.has("compact")).toBe(true);
    for (const cmd of ["auto", "manual", "accept_edits", "plan", "bypass_permissions", "mode"]) {
      expect(BUILTIN_SLASH_COMMAND_NAMES.has(cmd)).toBe(true);
      expect(extractLeadingSlashSkillToken(`/${cmd} 附带说明`)).toBeNull();
    }
    expect(extractLeadingSlashSkillToken("/safe-reader 请检查日志")).toBe("safe-reader");
    expect(extractLeadingSlashSkillToken("  /safe-reader")).toBe("safe-reader");
    expect(extractLeadingSlashSkillToken("/compact 保留关键结论")).toBeNull();
    expect(extractLeadingSlashSkillToken("/etc/hosts 检查文件")).toBeNull();
    expect(extractLeadingSlashSkillToken("普通文本 /safe-reader")).toBeNull();

    // 3. Schema 校验
    const skillWithTools = SkillSummarySchema.parse({
      id: "safe-reader",
      name: "safe-reader",
      description: "Read only",
      path: "/skills/safe-reader/SKILL.md",
      allowedTools: ["read_file", "grep"]
    });
    expect(skillWithTools.allowedTools).toEqual(["read_file", "grep"]);
    expect(
      SkillSummarySchema.parse({
        id: "open-skill",
        name: "open-skill",
        description: "Open",
        path: "/skills/open-skill/SKILL.md"
      }).allowedTools
    ).toBeUndefined();

    expect(
      RpcMethodSchemas["skills.read"].result.parse({
        id: "safe-reader",
        path: "/skills/safe-reader/SKILL.md",
        content: "# Body",
        allowedTools: ["read_file"]
      }).allowedTools
    ).toEqual(["read_file"]);

    expect(
      RpcMethodSchemas["session.send"].params.parse({
        sessionId: "sess-1",
        content: "/safe-reader check",
        skillId: "safe-reader"
      }).skillId
    ).toBe("safe-reader");

    const userEnv = HarnessEventEnvelopeSchema.parse({
      seq: 1,
      sessionId: "sess-1",
      runId: "run-1",
      timestamp: new Date().toISOString(),
      event: {
        type: "message.user",
        messageId: "m1",
        content: "/safe-reader check",
        attachments: [],
        skillId: "safe-reader"
      }
    });
    expect(userEnv.event.type === "message.user" && userEnv.event.skillId).toBe("safe-reader");

    // 4. 权限裁决优先级：组织黑名单 > 用户拒绝 > 技能允许白名单 > 用户审批/允许/模式默认
    expect(
      resolveToolPermissionDecision(
        "write_file",
        "auto",
        { allow: ["*"], ask: [], deny: [] },
        ["write_file"],
        ["read_file", "write_file"]
      )
    ).toEqual({ decision: "deny", source: "organization" });

    expect(
      resolveToolPermissionDecision(
        "read_file",
        "auto",
        { allow: ["*"], ask: [], deny: ["read_file"] },
        [],
        ["read_file", "grep"]
      )
    ).toEqual({ decision: "deny", source: "user-deny" });

    expect(
      resolveToolPermissionDecision(
        "execute",
        "auto",
        { allow: ["*", "execute"], ask: [], deny: [] },
        [],
        ["read_file", "browser_*"]
      )
    ).toEqual({ decision: "deny", source: "skill-allowed-tools" });

    expect(
      resolveToolPermissionDecision("browser_click", "manual", null, [], ["read_file", "browser_*"])
    ).toEqual({ decision: "ask", source: "mode-default" });

    expect(
      resolveToolPermissionDecision("read_file", "manual", null, [], ["read_file", "browser_*"])
    ).toEqual({ decision: "allow", source: "mode-default" });

    // 空或未传 skillAllowedTools 时保持现有行为不变
    expect(resolveToolPermissionDecision("execute", "auto", { allow: [], ask: [], deny: [] }, [], [])).toEqual({
      decision: "allow",
      source: "mode-default"
    });
  });

  it("validates skills.write and skills.import RPC schemas (#181)", () => {
    expect(
      RpcMethodSchemas["skills.write"].params.safeParse({
        id: "proj-skill",
        scope: "project",
        content: "---\nname: proj-skill\n---\n\n# Guide",
        mode: "create"
      }).success
    ).toBe(true);
    expect(
      RpcMethodSchemas["skills.write"].params.safeParse({
        id: "   ",
        content: "abc"
      }).success
    ).toBe(false);

    expect(
      RpcMethodSchemas["skills.import"].params.safeParse({
        id: "imported-skill",
        scope: "global",
        files: [{ relativePath: "SKILL.md", content: "# Imported" }],
        overwrite: true
      }).success
    ).toBe(true);
    expect(
      RpcMethodSchemas["skills.import"].params.safeParse({
        id: "imported-skill",
        files: []
      }).success
    ).toBe(false);
  });
});
