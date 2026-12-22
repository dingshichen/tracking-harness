import { describe, expect, it } from "vitest";
import {
  AuthMeResponseSchema,
  AuthStatusResponseSchema,
  AuthUserSchema,
  ControlModelUpsertInputSchema,
  ControlProviderUpsertInputSchema,
  DEFAULT_ROUTINE_TIMEZONE,
  ImageGenerationConfigSchema,
  VideoGenerationConfigSchema,
  BuiltinSubagentTypeSchema,
  EXPLORE_READ_ONLY_TOOL_NAMES,
  ExploreThoroughnessSchema,
  LlmProviderIdSchema,
  PLAN_READ_ONLY_TOOL_NAMES,
  ChangeMyPasswordInputSchema,
  formatRoutineTimezoneLabel,
  isValidCronExpression,
  isValidCronTimezone,
  matchToolPermissionPattern,
  ModelCatalogEntrySchema,
  ModelConfigSchema,
  MyQuotaStatusItemSchema,
  QuotaRuleUpsertInputSchema,
  normalizeToolPermissionRules,
  ReasoningEffortSchema,
  resolveRoutineTimezone,
  resolveToolPermissionDecision,
  RoutineDefinitionSchema,
  RpcMethodSchemas,
  SessionSummarySchema,
  SsoAuthorizeRequestSchema,
  SsoAuthorizeResponseSchema,
  SsoExchangeRequestSchema,
  UpdateMyProfileInputSchema,
  UsageLogRecordSchema,
  validateCronExpression,
  validateCronTimezone
} from "../index.js";

describe("protocol control center, models, routines & permissions schemas", () => {
  it("validates cron expressions and rejects invalid scheduleCron in RoutineDefinitionSchema", () => {
    for (const validExpr of ["0 9 * * *", "*/5 * * * *", "0 0 9 * * *", "@daily", " 0 9 * * * "]) {
      expect(isValidCronExpression(validExpr)).toBe(true);
      const parsed = RoutineDefinitionSchema.parse({
        id: "rtn_ok",
        name: "Valid Routine",
        prompt: "Check health",
        scheduleCron: validExpr
      });
      expect(parsed.scheduleCron).toBe(validExpr.trim());
    }

    const manualRoutine = RoutineDefinitionSchema.parse({
      id: "rtn_manual",
      name: "Manual Routine",
      prompt: "Run on demand"
    });
    expect(manualRoutine.scheduleCron).toBeUndefined();

    for (const invalidExpr of [
      "not a cron at all",
      "* * * *",
      "* * * * * * * *",
      "99 * * * *",
      "2026-01-01T00:00:00Z",
      "",
      "   "
    ]) {
      const check = validateCronExpression(invalidExpr);
      expect(check.valid).toBe(false);
      expect(check.error).toBeTruthy();
      if (invalidExpr.trim()) {
        expect(check.error).toContain("Invalid cron expression");
        expect(check.error).toContain("0 9 * * *");
        expect(check.error).not.toMatch(/configuration entry|illegal characters|CronPattern/i);
      }

      const parsed = RpcMethodSchemas["routine.upsert"].params.safeParse({
        id: "rtn_bad",
        name: "Bad Routine",
        prompt: "Should reject",
        scheduleCron: invalidExpr
      });
      expect(parsed.success).toBe(false);
    }

    // 时区默认值、格式化与 IANA 时区校验 (#409)
    expect(DEFAULT_ROUTINE_TIMEZONE).toBe("Asia/Shanghai");
    expect(resolveRoutineTimezone(undefined)).toBe("Asia/Shanghai");
    expect(resolveRoutineTimezone(null)).toBe("Asia/Shanghai");
    expect(resolveRoutineTimezone("")).toBe("Asia/Shanghai");
    expect(resolveRoutineTimezone("  ")).toBe("Asia/Shanghai");
    expect(resolveRoutineTimezone(" UTC ")).toBe("UTC");

    expect(formatRoutineTimezoneLabel(undefined)).toBe("北京时间");
    expect(formatRoutineTimezoneLabel("Asia/Shanghai")).toBe("北京时间");
    expect(formatRoutineTimezoneLabel("UTC")).toBe("UTC");

    for (const validTz of ["Asia/Shanghai", "UTC", "America/New_York", " Asia/Tokyo "]) {
      expect(isValidCronTimezone(validTz)).toBe(true);
      const parsedTz = RoutineDefinitionSchema.parse({
        id: "rtn_tz_ok",
        name: "TZ Routine",
        prompt: "Check timezone",
        scheduleCron: "0 9 * * *",
        scheduleTimezone: validTz
      });
      expect(parsedTz.scheduleTimezone).toBe(validTz.trim());
    }

    for (const invalidTz of ["Not/A_Zone", "GMT+8", "", "   "]) {
      const check = validateCronTimezone(invalidTz);
      expect(check.valid).toBe(false);
      expect(check.error).toBeTruthy();

      const parsedTz = RpcMethodSchemas["routine.upsert"].params.safeParse({
        id: "rtn_tz_bad",
        name: "Bad TZ Routine",
        prompt: "Should reject invalid tz",
        scheduleCron: "0 9 * * *",
        scheduleTimezone: invalidTz
      });
      expect(parsedTz.success).toBe(false);
    }
  });

  it("validates model catalog schemas, supports off fast mode and max effort, media generation configs, and preserves backward compatibility", () => {
    expect(ReasoningEffortSchema.options).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
    expect(ReasoningEffortSchema.safeParse("minimal").success).toBe(false);

    const imgCfg = ImageGenerationConfigSchema.parse({
      defaultResolution: "1024x1024",
      defaultAspectRatio: "1:1",
      defaultQuality: "hd",
      maxCount: 4
    });
    expect(imgCfg.maxCount).toBe(4);
    expect(ImageGenerationConfigSchema.safeParse({ maxCount: 32 }).success).toBe(false);

    const vidCfg = VideoGenerationConfigSchema.parse({
      defaultResolution: "1080p",
      defaultAspectRatio: "16:9",
      defaultDurationSeconds: 10,
      defaultFps: 30
    });
    expect(vidCfg.defaultDurationSeconds).toBe(10);
    expect(VideoGenerationConfigSchema.safeParse({ defaultDurationSeconds: 999 }).success).toBe(false);

    const mediaModel = ControlModelUpsertInputSchema.parse({
      providerId: "prov-1",
      modelKey: "gpt-image-1",
      label: "GPT Image 1",
      reasoningEffort: "max",
      supportsImageGeneration: true,
      imageGenerationConfig: imgCfg,
      supportsVideoGeneration: true,
      videoGenerationConfig: vidCfg
    });
    expect(mediaModel.reasoningEffort).toBe("max");
    expect(mediaModel.supportsImageGeneration).toBe(true);
    expect(mediaModel.imageGenerationConfig?.defaultResolution).toBe("1024x1024");
    expect(mediaModel.supportsVideoGeneration).toBe(true);
    expect(mediaModel.videoGenerationConfig?.defaultFps).toBe(30);

    const legacyModel = ModelConfigSchema.parse({
      id: "prov-1::legacy",
      providerId: "prov-1",
      provider: "openai",
      model: "gpt-4o",
      label: "Legacy GPT-4o"
    });
    expect(legacyModel.enabled).toBe(true);
    expect(legacyModel.supportsVision).toBeUndefined();
    expect(legacyModel.supportsReasoning).toBeUndefined();

    expect(LlmProviderIdSchema.options).toContain("openai");
    expect(LlmProviderIdSchema.options).toContain("openai-responses");
    const responsesProv = ControlProviderUpsertInputSchema.parse({
      name: "Org OpenAI Responses",
      type: "openai-responses",
      baseUrl: "https://api.openai.com/v1"
    });
    expect(responsesProv.type).toBe("openai-responses");
    const responsesModel = ModelConfigSchema.parse({
      id: "prov-resp::gpt-5",
      providerId: "prov-resp",
      provider: "openai-responses",
      model: "gpt-5",
      label: "GPT-5 Responses"
    });
    expect(responsesModel.provider).toBe("openai-responses");

    const catalogEntry = ModelCatalogEntrySchema.parse({
      id: "anthropic/claude-sonnet-4-5",
      vendor: "anthropic",
      vendorName: "Anthropic",
      modelKey: "claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      supportsVision: true,
      contextWindowTokens: 200_000,
      maxOutputTokens: 64_000,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
      defaultReasoningEffort: "high",
      updatedAt: "2026-11-25T00:00:00.000Z"
    });
    expect(catalogEntry.supportsVision).toBe(true);
    expect(catalogEntry.supportedReasoningEfforts).toHaveLength(4);

    expect(
      RpcMethodSchemas["modelCatalog.match"].params.parse({
        modelKey: "my-proxy/claude-sonnet-4-5",
        providerType: "anthropic"
      }).limit
    ).toBeUndefined();
    expect(RpcMethodSchemas["modelCatalog.list"].params.parse({ visionOnly: true })).toEqual({
      visionOnly: true
    });
  });

  it("validates SSO PKCE and self-service profile/password/quota schemas", () => {
    const status = AuthStatusResponseSchema.parse({
      initialized: true,
      portalUrl: "http://127.0.0.1:17722"
    });
    expect(status.portalUrl).toBe("http://127.0.0.1:17722");

    const challenge = "a".repeat(43);
    const authReq = SsoAuthorizeRequestSchema.parse({
      clientType: "desktop",
      redirectUri: "http://127.0.0.1:54321/auth/callback",
      codeChallenge: challenge,
      state: "state-token-1234",
      deviceLabel: "Desktop (windows)"
    });
    expect(authReq.codeChallengeMethod).toBe("S256");

    const authResp = SsoAuthorizeResponseSchema.parse({
      code: "sso_" + "f".repeat(32),
      state: "state-token-1234",
      redirectUri: "http://127.0.0.1:54321/auth/callback",
      expiresInSec: 120
    });
    expect(authResp.expiresInSec).toBe(120);

    const exchReq = SsoExchangeRequestSchema.parse({
      code: "sso_" + "f".repeat(32),
      codeVerifier: "v".repeat(64),
      redirectUri: "http://127.0.0.1:54321/auth/callback",
      clientType: "desktop"
    });
    expect(exchReq.clientType).toBe("desktop");

    expect(
      SsoAuthorizeRequestSchema.safeParse({
        clientType: "web",
        redirectUri: "not-a-url",
        codeChallenge: "short",
        state: "bad"
      }).success
    ).toBe(false);

    const profile = UpdateMyProfileInputSchema.parse({ displayName: "  普通成员  " });
    expect(profile.displayName).toBe("普通成员");
    expect(UpdateMyProfileInputSchema.safeParse({ displayName: "   " }).success).toBe(false);

    const pwd = ChangeMyPasswordInputSchema.parse({
      currentPassword: "OldPassword1!",
      newPassword: "NewStrongPassword2!"
    });
    expect(pwd.revokeOtherSessions).toBe(false);
    expect(
      ChangeMyPasswordInputSchema.safeParse({
        currentPassword: "Old",
        newPassword: "123"
      }).success
    ).toBe(false);

    const quota = MyQuotaStatusItemSchema.parse({
      quotaId: "q-1",
      targetType: "user",
      targetId: "usr-1",
      period: "monthly",
      usedCostUsd: 1.5,
      maxCostUsd: 10,
      usedTokens: 12000,
      maxTotalTokens: null,
      utilizationRatio: 0.15
    });
    expect(quota.utilizationRatio).toBe(0.15);

    expect(AuthMeResponseSchema.shape.currentSessionId).toBeDefined();
  });

  it("supports session-level reasoningEffort overrides (including off) and tool permission rule precedence", () => {
    const sendOff = RpcMethodSchemas["session.send"].params.parse({
      sessionId: "sess_1",
      content: "quick answer",
      reasoningEffort: "off"
    });
    expect(sendOff.reasoningEffort).toBe("off");

    const resetMode = RpcMethodSchemas["session.updateMode"].params.parse({
      sessionId: "sess_1",
      reasoningEffort: null
    });
    expect(resetMode.reasoningEffort).toBeNull();

    const sess = SessionSummarySchema.parse({
      id: "sess_1",
      title: "Fast mode",
      status: "idle",
      workspaceRoot: "/repo",
      reasoningEffort: "off",
      createdAt: "2026-11-26T00:00:00.000Z",
      updatedAt: "2026-11-26T00:00:00.000Z"
    });
    expect(sess.reasoningEffort).toBe("off");

    const rules = normalizeToolPermissionRules({
      allow: [" write_file ", "mcp__docs_*", "write_file"],
      ask: ["browser_*"],
      deny: ["execute"]
    });
    expect(rules).toEqual({
      allow: ["write_file", "mcp__docs_*"],
      ask: ["browser_*"],
      deny: ["execute"]
    });
    expect(matchToolPermissionPattern("mcp__docs_search", "mcp__docs_*")).toBe(true);
    expect(matchToolPermissionPattern("read_file", "mcp__docs_*")).toBe(false);

    // 组织黑名单优先级最高，无法被用户 allowlist 或 auto 模式绕过
    expect(
      resolveToolPermissionDecision("write_file", "auto", { allow: ["write_file", "*"] }, ["write_file"])
    ).toEqual({ decision: "deny", source: "organization" });

    // 用户 deny 高于 allow
    expect(
      resolveToolPermissionDecision("execute", "auto", { allow: ["execute"], deny: ["execute"] }, [])
    ).toEqual({ decision: "deny", source: "user-deny" });

    // ask 模式下 allowlist 放行，未配置工具按默认策略询问
    expect(resolveToolPermissionDecision("write_file", "manual", rules, [])).toEqual({
      decision: "allow",
      source: "user-allow"
    });
    expect(resolveToolPermissionDecision("edit_file", "manual", rules, [])).toEqual({
      decision: "ask",
      source: "mode-default"
    });
    expect(resolveToolPermissionDecision("mcp__docs_search", "manual", rules, [])).toEqual({
      decision: "allow",
      source: "user-allow"
    });
    expect(resolveToolPermissionDecision("mcp__other_tool", "manual", rules, [])).toEqual({
      decision: "ask",
      source: "mode-default"
    });

    // code / auto 下 user-ask 触发审批，未命中的默认放行
    expect(resolveToolPermissionDecision("browser_click", "accept_edits", rules, [])).toEqual({
      decision: "ask",
      source: "user-ask"
    });
    expect(resolveToolPermissionDecision("write_file", "accept_edits", { allow: [], ask: [], deny: [] }, [])).toEqual({
      decision: "allow",
      source: "mode-default"
    });
  });

  it("defines read-only explore tool allowlist and thoroughness schemas (#243)", () => {
    expect([...EXPLORE_READ_ONLY_TOOL_NAMES]).toEqual(["ls", "read_file", "glob", "grep"]);
    expect(ExploreThoroughnessSchema.parse("quick")).toBe("quick");
    expect(ExploreThoroughnessSchema.parse("medium")).toBe("medium");
    expect(ExploreThoroughnessSchema.parse("very thorough")).toBe("very thorough");
    expect(ExploreThoroughnessSchema.safeParse("unlimited").success).toBe(false);

    expect(BuiltinSubagentTypeSchema.parse("general-purpose")).toBe("general-purpose");
    expect(BuiltinSubagentTypeSchema.parse("explore")).toBe("explore");
    expect(BuiltinSubagentTypeSchema.parse("code-reviewer")).toBe("code-reviewer");
    expect(BuiltinSubagentTypeSchema.safeParse("unknown-agent").success).toBe(false);
  });

  it("defines read-only plan subagent allowlist and builtin type (#247)", () => {
    expect([...PLAN_READ_ONLY_TOOL_NAMES]).toEqual(["ls", "read_file", "glob", "grep"]);
    expect(BuiltinSubagentTypeSchema.parse("plan")).toBe("plan");
  });

  it("supports optional avatar on AuthUserSchema and flexible profile updates (#404)", () => {
    const userWithPreset = AuthUserSchema.parse({
      id: "usr_404",
      email: "user404@example.com",
      displayName: "林清和",
      avatar: { kind: "preset", presetId: "compass", color: "ocean" },
      platformRole: "user",
      status: "active",
      createdAt: "2026-12-06T00:00:00.000Z"
    });
    expect(userWithPreset.avatar).toEqual({
      kind: "preset",
      presetId: "compass",
      color: "ocean"
    });

    const userWithoutAvatar = AuthUserSchema.parse({
      id: "usr_404_empty",
      email: "empty@example.com",
      displayName: "未设头像",
      platformRole: "user",
      status: "active",
      createdAt: "2026-12-06T00:00:00.000Z"
    });
    expect(userWithoutAvatar.avatar).toBeUndefined();

    expect(UpdateMyProfileInputSchema.parse({ displayName: " 张三 " })).toEqual({
      displayName: "张三"
    });
    expect(
      UpdateMyProfileInputSchema.parse({
        avatar: { kind: "preset", presetId: "feather", color: "sage" }
      })
    ).toEqual({
      avatar: { kind: "preset", presetId: "feather", color: "sage" }
    });
    expect(
      UpdateMyProfileInputSchema.parse({
        avatar: { kind: "upload", avatarId: "uavt_12345678" }
      })
    ).toEqual({
      avatar: { kind: "upload", avatarId: "uavt_12345678" }
    });
    expect(UpdateMyProfileInputSchema.parse({ avatar: null })).toEqual({ avatar: null });
    expect(
      UpdateMyProfileInputSchema.parse({
        displayName: "李四",
        avatar: { kind: "preset", presetId: "spark", color: "terracotta" }
      })
    ).toEqual({
      displayName: "李四",
      avatar: { kind: "preset", presetId: "spark", color: "terracotta" }
    });

    expect(UpdateMyProfileInputSchema.safeParse({}).success).toBe(false);
    expect(UpdateMyProfileInputSchema.safeParse({ displayName: "   " }).success).toBe(false);
  });

  it("validates QuotaRuleUpsertInputSchema requires non-empty targetId and at least one limit (#612)", () => {
    expect(
      QuotaRuleUpsertInputSchema.safeParse({
        targetType: "org",
        targetId: "org-1",
        period: "monthly",
        maxCostUsd: null,
        maxTotalTokens: null,
        enabled: true
      }).success
    ).toBe(false);

    expect(
      QuotaRuleUpsertInputSchema.safeParse({
        targetType: "org",
        targetId: "org-1",
        period: "daily"
      }).success
    ).toBe(false);

    expect(
      QuotaRuleUpsertInputSchema.safeParse({
        targetType: "user",
        targetId: "   ",
        period: "monthly",
        maxCostUsd: 50
      }).success
    ).toBe(false);

    const costOnly = QuotaRuleUpsertInputSchema.parse({
      targetType: "org",
      targetId: " org-1 ",
      period: "monthly",
      maxCostUsd: 100,
      maxTotalTokens: null,
      enabled: false
    });
    expect(costOnly.targetId).toBe("org-1");
    expect(costOnly.maxCostUsd).toBe(100);
    expect(costOnly.enabled).toBe(false);

    const tokenOnly = QuotaRuleUpsertInputSchema.parse({
      targetType: "model",
      targetId: "mdl-1",
      period: "daily",
      maxCostUsd: null,
      maxTotalTokens: 50000
    });
    expect(tokenOnly.maxTotalTokens).toBe(50000);
    expect(tokenOnly.enabled).toBe(true);
  });

  it("validates optional nullable reasoningEffort in UsageLogRecordSchema (#733)", () => {
    const baseLog = {
      id: "ul_1",
      requestId: "req_1",
      orgId: "org_1",
      userId: "u_1",
      workspaceId: "ws_1",
      providerId: "prov_1",
      modelId: "mdl_1",
      providerType: "openai" as const,
      modelKey: "gpt-5",
      billingSource: "org" as const,
      callSource: "interactive" as const,
      inputTokens: 100,
      outputTokens: 50,
      cachedInputTokens: 0,
      reasoningTokens: 10,
      totalTokens: 150,
      costUsd: 0.01,
      latencyMs: 120,
      httpStatus: 200,
      status: "ok" as const,
      createdAt: "2026-12-21T00:00:00.000Z"
    };

    for (const effort of ["off", "low", "medium", "high", "xhigh", "max"] as const) {
      expect(UsageLogRecordSchema.parse({ ...baseLog, reasoningEffort: effort }).reasoningEffort).toBe(
        effort
      );
    }
    expect(UsageLogRecordSchema.parse({ ...baseLog, reasoningEffort: null }).reasoningEffort).toBeNull();
    expect(UsageLogRecordSchema.parse(baseLog).reasoningEffort).toBeUndefined();
    expect(UsageLogRecordSchema.safeParse({ ...baseLog, reasoningEffort: "ultra" }).success).toBe(
      false
    );
  });
});
