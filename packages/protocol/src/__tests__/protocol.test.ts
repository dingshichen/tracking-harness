import { describe, expect, it } from "vitest";
import {
  assertValidSessionTransition,
  AuthMeResponseSchema,
  AuthStatusResponseSchema,
  ControlModelUpsertInputSchema,
  ImageGenerationConfigSchema,
  VideoGenerationConfigSchema,
  BUILTIN_MCP_TEMPLATES,
  BUILTIN_SLASH_COMMAND_NAMES,
  BuiltinSubagentTypeSchema,
  DEFAULT_ALLOW_REMOTE_CONTROL,
  DEFAULT_WORKTREE_BRANCH_PREFIX,
  EnvironmentInfoSchema,
  EXPLORE_READ_ONLY_TOOL_NAMES,
  ExploreThoroughnessSchema,
  PLAN_READ_ONLY_TOOL_NAMES,
  canTransitionSessionStatus,
  ChangeMyPasswordInputSchema,
  DEFAULT_MCP_SECURITY_POLICY,
  evaluateCloudMcpServer,
  evaluateMcpSandboxPolicy,
  extractLeadingSlashSkillToken,
  filterCloudAllowedMcpServers,
  getEnabledModels,
  HarnessEventEnvelopeSchema,
  HarnessSettingsPatchSchema,
  HarnessSettingsSchema,
  hasDisallowedCloudMcpServers,
  isCloudOneClickMcpServer,
  isMaskedMcpValue,
  isValidCronExpression,
  McpDiscoveredPromptSummarySchema,
  McpDiscoveredResourceSummarySchema,
  McpPromptResultSchema,
  McpSecurityPolicySchema,
  McpServerCapabilitiesSnapshotSchema,
  McpTestResultSchema,
  matchToolPermissionPattern,
  MemoryFileSummarySchema,
  ModelCatalogEntrySchema,
  ModelConfigSchema,
  MyQuotaStatusItemSchema,
  normalizeHarnessSettings,
  normalizeToolPermissionRules,
  OrgMcpCatalogUpsertInputSchema,
  parseSkillAllowedToolsScalar,
  parseSkillFrontmatterAllowedTools,
  ProviderConfigSchema,
  ReasoningEffortSchema,
  redactMcpServerConfig,
  resolveEffectiveModelConfig,
  resolveToolPermissionDecision,
  restoreMaskedMcpSecrets,
  RoutineDefinitionSchema,
  RpcMethodSchemas,
  SessionControlStateSchema,
  SessionGroupSchema,
  SessionSearchParamsSchema,
  SessionSearchResponseSchema,
  SessionSummarySchema,
  SessionWorktreeInfoSchema,
  SessionWorktreeStatusSchema,
  SkillSummarySchema,
  SsoAuthorizeRequestSchema,
  SsoAuthorizeResponseSchema,
  SsoExchangeRequestSchema,
  TerminalIdSchema,
  TerminalSessionSummarySchema,
  UpdateMyProfileInputSchema,
  aggregateSessionSearchHits,
  AutoArchivePolicySchema,
  buildCloudGitHubMcpServerConfig,
  buildFtsMatchExpression,
  buildSearchSnippet,
  buildSessionExportFileName,
  CLOUD_ONE_CLICK_GITHUB_ID,
  CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID,
  CloudConnectionSummarySchema,
  computeProjectMcpOverride,
  DEFAULT_AUTO_ARCHIVE_DAYS,
  DEFAULT_GITHUB_REMOTE_MCP_URL,
  findHighlightRanges,
  formatSessionExport,
  isSafeMcpEnvReferenceValue,
  MAX_AUTO_ARCHIVE_DAYS,
  mergeProjectAndUserMcpServers,
  MIN_AUTO_ARCHIVE_DAYS,
  normalizeAutoArchiveDays,
  parseWorkspaceMcpJson,
  resolveMcpEnvTemplateString,
  normalizeWorktreeBranchPrefix,
  prepareFtsIndexText,
  shouldAutoArchiveSession,
  validateCronExpression,
  validateWorktreeBranchPrefix,
  WorktreePreferencesPatchSchema,
  WorktreePreferencesSchema,
  WsTicketRequestSchema,
  inferBinaryMimeTypeFromFilename,
  inferImageMimeTypeFromFilename,
  inferMimeTypeFromFilename,
  inferPreviewableImageMimeTypeFromFilename,
  inferPreviewFileKindFromFilename,
  inferWorkspaceReadMimeType,
  isMarkdownFilename,
  isPreviewableImageMimeType,
  resolveAttachmentMimeAndKind,
  WorkspaceFilePreviewResultSchema
} from "../index.js";

describe("protocol state machine & schemas", () => {
  it("enforces valid session status transitions", () => {
    expect(canTransitionSessionStatus("idle", "running")).toBe(true);
    expect(canTransitionSessionStatus("running", "awaiting_clarification")).toBe(true);
    expect(canTransitionSessionStatus("running", "awaiting_takeover")).toBe(true);
    expect(canTransitionSessionStatus("awaiting_takeover", "running")).toBe(true);
    expect(canTransitionSessionStatus("idle", "awaiting_approval")).toBe(false);

    expect(() => assertValidSessionTransition("idle", "awaiting_takeover")).toThrow(
      /Invalid session status transition/
    );
  });

  it("validates event envelopes including takeover and whitebox context", () => {
    const parsed = HarnessEventEnvelopeSchema.parse({
      seq: 42,
      sessionId: "sess-1",
      runId: "run-1",
      timestamp: "2026-11-16T08:00:00.000Z",
      event: {
        type: "context.snapshot",
        snapshot: {
          usedTokens: 147_200,
          totalTokens: 1_000_000,
          usedPercent: 15,
          categories: [
            { key: "messages", label: "Messages", tokens: 62_000, percent: 6.2, color: "#C96442" },
            { key: "mcp_tools", label: "MCP tools", tokens: 45_000, percent: 4.5, color: "#5A8F7B" }
          ],
          mcpToolsList: [{ id: "ctx7", name: "resolve-library-id", source: "Context7", tokens: 420 }],
          memoryFilesList: [{ id: "agents", name: "AGENTS.md", tokens: 820 }],
          skillsList: []
        }
      }
    });

    expect(parsed.seq).toBe(42);
    expect(parsed.event.type).toBe("context.snapshot");

    const allocatedParsed = HarnessEventEnvelopeSchema.parse({
      seq: 43,
      sessionId: "sess-1",
      runId: "run-1",
      timestamp: "2026-11-16T08:00:01.000Z",
      event: {
        type: "context.snapshot",
        snapshot: {
          usedTokens: 405,
          totalTokens: 1_000_000,
          usedPercent: 0.04,
          reservedTokens: 150_000,
          reservedPercent: 15,
          allocatedTokens: 150_405,
          allocatedPercent: 15,
          freeTokens: 849_595,
          freePercent: 85,
          categories: [
            { key: "messages", label: "Messages", tokens: 142, percent: 0.01, color: "#C96442" },
            { key: "autocompact_buffer", label: "Autocompact buffer", tokens: 150_000, percent: 15, color: "#A89F91" },
            { key: "free_space", label: "Free space", tokens: 849_595, percent: 85, color: "#E4E1D8" }
          ]
        }
      }
    });
    expect(
      allocatedParsed.event.type === "context.snapshot" &&
        allocatedParsed.event.snapshot.allocatedTokens
    ).toBe(150_405);
  });

  it("validates JSON-RPC schemas and default settings", () => {
    const req = RpcMethodSchemas["session.send"].params.parse({
      sessionId: "s1",
      content: "Analyze this folder"
    });
    expect(req.attachments).toEqual([]);

    const emptySettings = HarnessSettingsSchema.parse({});
    expect(emptySettings.providers).toEqual([]);
    expect(emptySettings.models).toEqual([]);
    expect(emptySettings.activeModelId).toBe("");
    expect(getEnabledModels(emptySettings)).toEqual([]);

    const settings = HarnessSettingsSchema.parse({
      activeModelId: "prov-1::gpt-4o",
      providers: [
        {
          id: "prov-1",
          name: "OpenAI Proxy",
          type: "openai",
          baseUrl: "https://proxy.example.com/v1",
          apiKey: "sk-test",
          enabled: true
        },
        {
          id: "prov-2",
          name: "Disabled Provider",
          type: "deepseek",
          apiKey: "sk-ds",
          enabled: false
        }
      ],
      models: [
        {
          id: "prov-1::gpt-4o",
          providerId: "prov-1",
          provider: "openai",
          model: "gpt-4o",
          label: "GPT-4o",
          enabled: true
        },
        {
          id: "prov-1::gpt-4o-mini",
          providerId: "prov-1",
          provider: "openai",
          model: "gpt-4o-mini",
          label: "GPT-4o mini",
          enabled: false
        },
        {
          id: "prov-2::deepseek-chat",
          providerId: "prov-2",
          provider: "deepseek",
          model: "deepseek-chat",
          label: "DeepSeek Chat",
          enabled: true
        }
      ]
    });
    expect(settings.permissionMode).toBe("auto");
    expect(settings.autocompactBufferRatio).toBe(0.15);

    const enabled = getEnabledModels(settings);
    expect(enabled.map((m) => m.id)).toEqual(["prov-1::gpt-4o"]);

    const resolved = resolveEffectiveModelConfig(settings);
    expect(resolved?.baseUrl).toBe("https://proxy.example.com/v1");
    expect(resolved?.apiKey).toBe("sk-test");

    const fetchReq = RpcMethodSchemas["provider.fetchModels"].params.parse({
      type: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-123"
    });
    expect(fetchReq.type).toBe("openai");
  });

  it("keeps omitted fields undefined in settings.update patch schema", () => {
    const patch = RpcMethodSchemas["settings.update"].params.parse({
      models: [
        {
          id: "prov-mock::mock-echo-agent",
          providerId: "prov-mock",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock Agent",
          enabled: true
        }
      ]
    });

    expect(patch.models).toHaveLength(1);
    expect(patch.providers).toBeUndefined();
    expect(patch.gateways).toBeUndefined();
    expect(patch.mcpServers).toBeUndefined();
    expect(patch.plugins).toBeUndefined();
    expect(patch.activeModelId).toBeUndefined();
    expect(patch.systemInstructions).toBeUndefined();
    expect(patch.permissionMode).toBeUndefined();
  });

  it("validates session metadata, group schemas, and session context menu RPCs", () => {
    const group = SessionGroupSchema.parse({
      id: "grp_1",
      name: "日常工作",
      createdAt: "2026-11-20T00:00:00.000Z",
      updatedAt: "2026-11-20T00:00:00.000Z"
    });
    expect(group.sortOrder).toBe(0);

    const summary = SessionSummarySchema.parse({
      id: "sess_1",
      title: "会话测试",
      status: "idle",
      workspaceRoot: "/repo",
      isUnread: true,
      isPinned: true,
      isArchived: false,
      groupId: "grp_1",
      createdAt: "2026-11-20T00:00:00.000Z",
      updatedAt: "2026-11-20T00:00:00.000Z"
    });
    expect(summary.isPinned).toBe(true);
    expect(summary.groupId).toBe("grp_1");

    const upd = RpcMethodSchemas["session.update"].params.parse({
      sessionId: "sess_1",
      isUnread: false,
      groupId: null
    });
    expect(upd.groupId).toBeNull();

    const grpCreate = RpcMethodSchemas["sessionGroup.create"].params.parse({ name: "研发" });
    expect(grpCreate.name).toBe("研发");
    expect(RpcMethodSchemas["session.delete"].params.parse({ sessionId: "sess_1" }).sessionId).toBe(
      "sess_1"
    );
  });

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

  it("validates session.compact RPC, context.compacted event, and compaction threshold schemas", () => {
    const compactParams = RpcMethodSchemas["session.compact"].params.parse({
      sessionId: "sess-compact-1",
      focus: "保留接口定义与未完成步骤"
    });
    expect(compactParams).toEqual({
      sessionId: "sess-compact-1",
      focus: "保留接口定义与未完成步骤"
    });

    const compactResult = RpcMethodSchemas["session.compact"].result.parse({
      compacted: true,
      beforeTokens: 90_000,
      afterTokens: 18_500,
      summarizedMessages: 8,
      preservedMessages: 1,
      snapshot: {
        usedTokens: 18_500,
        totalTokens: 100_000,
        usedPercent: 19,
        autocompactThresholdRatio: 0.72,
        thresholdTokens: 72_000,
        categories: [
          { key: "messages", label: "Messages", tokens: 12_000, percent: 12, color: "#C96442" }
        ],
        mcpToolsList: [],
        memoryFilesList: [],
        skillsList: []
      }
    });
    expect(compactResult.snapshot.autocompactThresholdRatio).toBe(0.72);
    expect(compactResult.snapshot.thresholdTokens).toBe(72_000);

    const compactedEvent = HarnessEventEnvelopeSchema.parse({
      seq: 88,
      sessionId: "sess-compact-1",
      runId: "run-compact-1",
      timestamp: "2026-11-25T08:00:00.000Z",
      event: {
        type: "context.compacted",
        trigger: "manual",
        focus: "保留接口定义与未完成步骤",
        beforeTokens: 90_000,
        afterTokens: 18_500,
        summarizedCount: 8,
        preservedCount: 1,
        summaryPreview: "Compact summary preview"
      }
    });
    expect(compactedEvent.event.type).toBe("context.compacted");

    const defaultSettings = HarnessSettingsSchema.parse({});
    expect(defaultSettings.autocompactThresholdRatio).toBe(0.82);
    expect(defaultSettings.autocompactBufferRatio).toBe(0.15);
    expect(
      HarnessSettingsSchema.parse({
        autocompactThresholdRatio: 0.4,
        autocompactBufferRatio: 0.05
      }).autocompactThresholdRatio
    ).toBe(0.4);
    expect(
      HarnessSettingsSchema.parse({
        autocompactThresholdRatio: 0.95,
        autocompactBufferRatio: 0.3
      }).autocompactBufferRatio
    ).toBe(0.3);
    expect(
      HarnessSettingsSchema.safeParse({ autocompactThresholdRatio: 0.39 }).success
    ).toBe(false);
    expect(
      HarnessSettingsSchema.safeParse({ autocompactThresholdRatio: 0.96 }).success
    ).toBe(false);
    expect(
      HarnessSettingsSchema.safeParse({ autocompactBufferRatio: 0.04 }).success
    ).toBe(false);
    expect(
      HarnessSettingsSchema.safeParse({ autocompactBufferRatio: 0.31 }).success
    ).toBe(false);
  });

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

  it("validates multi-terminal RPC schemas, TerminalIdSchema, and WsTicketRequest terminalId (#100)", () => {
    expect(TerminalIdSchema.safeParse("term_1").success).toBe(true);
    expect(TerminalIdSchema.safeParse("tab-dev.01").success).toBe(true);
    expect(TerminalIdSchema.safeParse("../escape").success).toBe(false);
    expect(TerminalIdSchema.safeParse("a/b").success).toBe(false);
    expect(TerminalIdSchema.safeParse("..").success).toBe(false);

    const created = RpcMethodSchemas["terminal.create"].params.parse({
      sessionId: "sess-1",
      terminalId: "term_dev",
      title: "  Dev Server  ",
      cols: 120,
      rows: 32
    });
    expect(created.title).toBe("Dev Server");

    const summary = TerminalSessionSummarySchema.parse({
      terminalId: "term_dev",
      sessionId: "sess-1",
      title: "Dev Server",
      cwd: "/workspace",
      cols: 120,
      rows: 32,
      alive: true,
      createdAt: "2026-11-25T10:00:00.000Z"
    });
    expect(summary.alive).toBe(true);

    expect(
      RpcMethodSchemas["terminal.rename"].params.safeParse({
        sessionId: "sess-1",
        terminalId: "term_dev",
        title: "   "
      }).success
    ).toBe(false);
    expect(
      RpcMethodSchemas["terminal.close"].params.parse({
        sessionId: "sess-1",
        terminalId: "term_dev"
      })
    ).toEqual({ sessionId: "sess-1", terminalId: "term_dev" });

    const ticket = WsTicketRequestSchema.parse({
      purpose: "terminal",
      workspaceId: "ws-1",
      sessionId: "sess-1",
      terminalId: "term_dev"
    });
    expect(ticket.terminalId).toBe("term_dev");
    expect(
      WsTicketRequestSchema.safeParse({
        purpose: "terminal",
        workspaceId: "ws-1",
        terminalId: "../bad"
      }).success
    ).toBe(false);
  });

  it("validates session.search RPC schema, FTS5 expression compiler, snippets, and aggregation (#99)", () => {
    expect(SessionSearchParamsSchema.safeParse({ query: "   " }).success).toBe(false);
    expect(SessionSearchParamsSchema.safeParse({ query: "FTS5", limit: 100 }).success).toBe(false);

    const parsedParams = RpcMethodSchemas["session.search"].params.parse({
      query: "全文搜索",
      scope: "artifacts",
      limit: 10,
      offset: 0
    });
    expect(parsedParams.query).toBe("全文搜索");
    expect(parsedParams.scope).toBe("artifacts");

    expect(prepareFtsIndexText("SearchModal 修复了全文搜索")).toContain("Search Modal");
    expect(prepareFtsIndexText("SearchModal 修复了全文搜索")).toContain("全 文 搜 索");

    // 引号与操作符必须安全转义，不触发 FTS5 语法错误
    expect(buildFtsMatchExpression('foo "bar" OR baz')).toContain('"OR"*');
    expect(buildFtsMatchExpression("中文检索 SQLite")).toBe('"中 文 检 索" AND "SQLite"*');
    expect(buildFtsMatchExpression(":::")).toBeNull();

    const { snippet, matchRanges } = buildSearchSnippet(
      "Prefix filler words ".repeat(6) + "TargetKeywordInsideLongContent" + " trailing text".repeat(4),
      "TargetKeywordInsideLongContent",
      80
    );
    expect(snippet).toContain("TargetKeywordInsideLongContent");
    expect(matchRanges.length).toBeGreaterThan(0);
    const [s0, e0] = matchRanges[0]!;
    expect(snippet.slice(s0, e0)).toBe("TargetKeywordInsideLongContent");

    expect(findHighlightRanges("Use SearchModal and modal", "modal")).toEqual([
      [10, 15],
      [20, 25]
    ]);

    const now = "2026-11-25T00:00:00.000Z";
    const session = SessionSummarySchema.parse({
      id: "sess_agg_1",
      title: "FTS5 架构讨论",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 3,
      createdAt: now,
      updatedAt: now
    });
    const agg = aggregateSessionSearchHits(
      [
        {
          session,
          sessionId: session.id,
          docKey: "title",
          hitKind: "title",
          seq: 0,
          titleText: session.title,
          bodyText: "",
          matchedAt: now
        },
        {
          session,
          sessionId: session.id,
          docKey: "artifact:art_1",
          hitKind: "artifact",
          seq: 3,
          artifactId: "art_1",
          artifactTitle: "FTS5 Spec",
          titleText: "FTS5 Spec",
          bodyText: "SQLite FTS5 provides fast indexed search.",
          matchedAt: now
        }
      ],
      { query: "FTS5", scope: "all", limit: 10, offset: 0 }
    );
    expect(SessionSearchResponseSchema.parse(agg).total).toBe(1);
    expect(agg.items[0]?.hitKind).toBe("artifact");
    expect(agg.items[0]?.matchCount).toBe(2);
    expect(agg.items[0]?.hits).toHaveLength(2);
  });

  it("validates checkpoint events and #101 message edit/regenerate/fork/rewind RPC schemas", () => {
    const cpRecorded = HarnessEventEnvelopeSchema.parse({
      seq: 5,
      sessionId: "sess_cp_1",
      runId: "run_1",
      timestamp: "2026-11-25T10:00:00.000Z",
      event: {
        type: "checkpoint.recorded",
        checkpointId: "cp_uuid_1",
        parentCheckpointId: "cp_uuid_0",
        userMessageId: "msg_user_1",
        assistantMessageId: "msg_ast_1",
        messageCount: 2
      }
    });
    expect(cpRecorded.event.type).toBe("checkpoint.recorded");

    const rewoundEnv = HarnessEventEnvelopeSchema.parse({
      seq: 8,
      sessionId: "sess_cp_1",
      runId: "run_rewind",
      timestamp: "2026-11-25T10:01:00.000Z",
      event: {
        type: "session.rewound",
        toSeq: 5,
        checkpointId: "cp_uuid_1",
        restoredFiles: ["/app.ts"]
      }
    });
    expect(rewoundEnv.event.type).toBe("session.rewound");

    const editParams = RpcMethodSchemas["session.editAndResend"].params.parse({
      sessionId: "sess_cp_1",
      messageId: "msg_user_1",
      content: "Updated prompt",
      restoreFiles: true
    });
    expect(editParams.restoreFiles).toBe(true);
    expect(
      RpcMethodSchemas["session.editAndResend"].params.safeParse({
        sessionId: "sess_cp_1",
        content: "Missing messageId"
      }).success
    ).toBe(false);

    const regenParams = RpcMethodSchemas["session.regenerate"].params.parse({
      sessionId: "sess_cp_1",
      messageId: "msg_ast_1",
      userMessageId: "msg_user_1",
      restoreFiles: false
    });
    expect(regenParams.messageId).toBe("msg_ast_1");

    const forkParams = RpcMethodSchemas["session.fork"].params.parse({
      sessionId: "sess_cp_1",
      checkpointId: "cp_uuid_1",
      title: "Branch Fork"
    });
    expect(forkParams.checkpointId).toBe("cp_uuid_1");

    expect(
      RpcMethodSchemas["session.rewind"].params.safeParse({
        sessionId: "sess_cp_1"
      }).success
    ).toBe(false);
    const rewindParams = RpcMethodSchemas["session.rewind"].params.parse({
      sessionId: "sess_cp_1",
      checkpointId: "cp_uuid_1",
      restoreFiles: true
    });
    expect(rewindParams.restoreFiles).toBe(true);
  });

  it("validates workspace.writeFile RPC params and ProviderConfig apiKeyEnv without plaintext apiKey", () => {
    const parsedWrite = RpcMethodSchemas["workspace.writeFile"].params.parse({
      path: "scripts/hello.py",
      content: "print('hello')"
    });
    expect(parsedWrite).toEqual({
      path: "scripts/hello.py",
      content: "print('hello')"
    });
    expect(() =>
      RpcMethodSchemas["workspace.writeFile"].params.parse({ path: "   ", content: "x" })
    ).toThrow();

    const envProvider = ProviderConfigSchema.parse({
      id: "prov-env-1",
      name: "Local Env OpenAI",
      type: "openai",
      apiKeyEnv: "OPENAI_API_KEY",
      scope: "local",
      managed: false
    });
    expect(envProvider.apiKey).toBeUndefined();
    expect(envProvider.apiKeyEnv).toBe("OPENAI_API_KEY");
  });
});

describe("MCP secrets, catalog templates, sandbox policy & plugins (#102)", () => {
  it("redacts sensitive MCP env/headers and preserves existing secrets on masked updates", () => {
    const stdioServer = {
      id: "gh",
      name: "GitHub",
      transport: "stdio" as const,
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: {
        GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_1234567890abcdef",
        PUBLIC_REGION: "us-east-1"
      },
      enabled: true,
      toolCount: 4
    };

    const redactedStdio = redactMcpServerConfig(stdioServer);
    expect(redactedStdio.env?.GITHUB_PERSONAL_ACCESS_TOKEN).not.toContain("1234567890abcdef");
    expect(isMaskedMcpValue(redactedStdio.env?.GITHUB_PERSONAL_ACCESS_TOKEN ?? "")).toBe(true);
    expect(redactedStdio.env?.PUBLIC_REGION).toBe("us-east-1");
    expect(redactedStdio.secretEnvKeys).toEqual(["GITHUB_PERSONAL_ACCESS_TOKEN"]);

    const restoredStdio = restoreMaskedMcpSecrets(
      {
        ...redactedStdio,
        env: {
          ...redactedStdio.env,
          CUSTOM_TOKEN: "new-plain-secret"
        }
      },
      stdioServer
    );
    expect(restoredStdio.env?.GITHUB_PERSONAL_ACCESS_TOKEN).toBe("ghp_1234567890abcdef");
    expect(restoredStdio.env?.CUSTOM_TOKEN).toBe("new-plain-secret");

    const httpServer = {
      id: "remote",
      name: "Remote Docs",
      transport: "streamable_http" as const,
      url: "https://mcp.example.com/mcp",
      headers: {
        Authorization: "Bearer super_secret_token_999",
        "X-Tenant": "acme"
      },
      enabled: true,
      toolCount: 2
    };
    const redactedHttp = redactMcpServerConfig(httpServer);
    expect(isMaskedMcpValue(redactedHttp.headers?.Authorization ?? "")).toBe(true);
    expect(redactedHttp.headers?.["X-Tenant"]).toBe("acme");
    expect(redactedHttp.secretHeaderKeys).toEqual(["Authorization"]);

    const restoredHttp = restoreMaskedMcpSecrets(redactedHttp, httpServer);
    expect(restoredHttp.headers?.Authorization).toBe("Bearer super_secret_token_999");
    expect(restoredHttp.headers?.["X-Tenant"]).toBe("acme");
  });

  it("validates builtin templates, org catalog upserts, and mcp.test RPC schema", () => {
    expect(BUILTIN_MCP_TEMPLATES.length).toBeGreaterThanOrEqual(5);
    const catalogPayload = OrgMcpCatalogUpsertInputSchema.parse({
      name: "Internal GitHub",
      description: "Org approved GitHub MCP",
      category: "developer",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_org_secret" },
      secretEnvKeys: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
      enabled: true
    });
    expect(catalogPayload.category).toBe("developer");

    const byId = RpcMethodSchemas["mcp.test"].params.parse({ id: "context7" });
    expect(byId.id).toBe("context7");
    expect(() => RpcMethodSchemas["mcp.test"].params.parse({})).toThrow();
  });

  it("enforces cloud sandbox MCP security policy across custom/transport/command/host rules", () => {
    const strictPolicy = McpSecurityPolicySchema.parse({
      ...DEFAULT_MCP_SECURITY_POLICY,
      allowCustomMcpInSandbox: false,
      allowedTransports: ["streamable_http", "stdio"],
      allowedStdioCommands: ["npx", "uvx"],
      blockedStdioCommands: ["bash"],
      allowedRemoteHostPatterns: ["mcp.internal.corp", "*.trusted.dev"]
    });
    const orgCatalog = [
      {
        id: "org_docs",
        orgId: "org-1",
        name: "Org Docs",
        description: "Approved remote docs",
        category: "docs" as const,
        transport: "streamable_http" as const,
        command: null,
        args: [],
        env: {},
        secretEnvKeys: [],
        url: "https://docs.trusted.dev/mcp",
        headers: {},
        secretHeaderKeys: [],
        enabled: true,
        createdAt: "2026-11-25T00:00:00.000Z",
        updatedAt: "2026-11-25T00:00:00.000Z"
      }
    ];

    const deniedCustom = evaluateMcpSandboxPolicy(
      {
        id: "custom-http",
        name: "Custom",
        transport: "streamable_http",
        url: "https://api.trusted.dev/mcp",
        enabled: true,
        toolCount: 0
      },
      strictPolicy,
      orgCatalog
    );
    expect(deniedCustom.allowed).toBe(false);

    const allowedCatalogRemote = evaluateMcpSandboxPolicy(
      {
        id: "catalog_docs",
        templateId: "org_docs",
        name: "Org Docs",
        transport: "streamable_http",
        url: "https://docs.trusted.dev/mcp",
        enabled: true,
        toolCount: 0
      },
      strictPolicy,
      orgCatalog
    );
    expect(allowedCatalogRemote.allowed).toBe(true);

    const deniedHost = evaluateMcpSandboxPolicy(
      {
        id: "catalog_bad_host",
        templateId: "org_docs",
        name: "Bad Host",
        transport: "streamable_http",
        url: "https://evil.example.com/mcp",
        enabled: true,
        toolCount: 0
      },
      strictPolicy,
      orgCatalog
    );
    expect(deniedHost.allowed).toBe(false);

    const deniedBlockedCmd = evaluateMcpSandboxPolicy(
      {
        id: "catalog_bash",
        templateId: "org_shell",
        name: "Shell",
        transport: "stdio",
        command: "/bin/bash",
        enabled: true,
        toolCount: 0
      },
      { ...strictPolicy, allowCustomMcpInSandbox: true },
      orgCatalog
    );
    expect(deniedBlockedCmd.allowed).toBe(false);

    const deniedSse = evaluateMcpSandboxPolicy(
      {
        id: "catalog_sse",
        templateId: "org_sse",
        name: "SSE",
        transport: "sse",
        url: "https://docs.trusted.dev/sse",
        enabled: true,
        toolCount: 0
      },
      strictPolicy,
      orgCatalog
    );
    expect(deniedSse.allowed).toBe(false);
  });

  it("defaults sandbox MCP policy to disallow custom connections and enforces cloud one-click helpers (#375)", () => {
    expect(DEFAULT_MCP_SECURITY_POLICY.allowCustomMcpInSandbox).toBe(false);
    expect(McpSecurityPolicySchema.parse({}).allowCustomMcpInSandbox).toBe(false);

    const customStdio = {
      id: "local-stdio",
      name: "Local Stdio",
      transport: "stdio" as const,
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      enabled: true,
      toolCount: 0
    };
    const customHttp = {
      id: "custom-http",
      name: "Custom HTTP",
      transport: "streamable_http" as const,
      url: "https://mcp.example.com/mcp",
      enabled: false,
      toolCount: 0
    };

    expect(isCloudOneClickMcpServer(customStdio)).toBe(false);
    expect(isCloudOneClickMcpServer(customHttp)).toBe(false);
    expect(evaluateCloudMcpServer(customStdio)).toEqual({
      allowed: false,
      reason: "云端仅支持使用封装好的一键连接，不支持自定义连接配置。"
    });
    expect(filterCloudAllowedMcpServers([customStdio, customHttp])).toEqual([]);
    expect(hasDisallowedCloudMcpServers([])).toBe(false);
    expect(hasDisallowedCloudMcpServers([customHttp])).toBe(true);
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
    expect(resolveToolPermissionDecision("write_file", "ask", rules, [])).toEqual({
      decision: "allow",
      source: "user-allow"
    });
    expect(resolveToolPermissionDecision("edit_file", "ask", rules, [])).toEqual({
      decision: "ask",
      source: "mode-default"
    });
    expect(resolveToolPermissionDecision("mcp__docs_search", "ask", rules, [])).toEqual({
      decision: "allow",
      source: "user-allow"
    });
    expect(resolveToolPermissionDecision("mcp__other_tool", "ask", rules, [])).toEqual({
      decision: "ask",
      source: "mode-default"
    });

    // code / auto 下 user-ask 触发审批，未命中的默认放行
    expect(resolveToolPermissionDecision("browser_click", "code", rules, [])).toEqual({
      decision: "ask",
      source: "user-ask"
    });
    expect(resolveToolPermissionDecision("write_file", "code", { allow: [], ask: [], deny: [] }, [])).toEqual({
      decision: "allow",
      source: "mode-default"
    });
  });

  it("validates Git Worktree branch prefixes, worktreePreferences patch semantics, legacy migration, and worktree RPC schemas (#105)", () => {
    expect(DEFAULT_WORKTREE_BRANCH_PREFIX).toBe("th/");
    expect(normalizeWorktreeBranchPrefix("feat")).toBe("feat/");
    expect(normalizeWorktreeBranchPrefix("  work/sub// ")).toBe("work/sub/");
    expect(normalizeWorktreeBranchPrefix("")).toBe("th/");

    expect(validateWorktreeBranchPrefix("feat")).toEqual({
      valid: true,
      normalized: "feat/"
    });
    for (const bad of ["../bad", ".hidden", "bad space", "bad..dot", "bad.lock/", "a".repeat(49)]) {
      expect(validateWorktreeBranchPrefix(bad).valid).toBe(false);
    }

    const defaults = normalizeHarnessSettings({});
    expect(defaults.worktreePreferences).toEqual({
      worktreeBranchPrefix: "th/",
      defaultUseWorktree: false,
      defaultAllowRemoteControl: true
    });

    // 兼容历史持久化 JSON 中的 codePreferences 自动平滑迁移为 worktreePreferences
    const migratedFromLegacy = normalizeHarnessSettings({
      codePreferences: { worktreeBranchPrefix: "legacy", defaultUseWorktree: true }
    });
    expect(migratedFromLegacy.worktreePreferences).toEqual({
      worktreeBranchPrefix: "legacy/",
      defaultUseWorktree: true,
      defaultAllowRemoteControl: true
    });
    expect((migratedFromLegacy as Record<string, unknown>).codePreferences).toBeUndefined();

    const fullPrefs = WorktreePreferencesSchema.parse({});
    expect(fullPrefs).toEqual({
      worktreeBranchPrefix: "th/",
      defaultUseWorktree: false,
      defaultAllowRemoteControl: true
    });

    // 部分更新仅修改前缀时，不可默认覆盖 defaultUseWorktree
    const partialPatch = HarnessSettingsPatchSchema.parse({
      worktreePreferences: { worktreeBranchPrefix: "code" }
    });
    expect(partialPatch.worktreePreferences).toEqual({
      worktreeBranchPrefix: "code/"
    });
    expect(partialPatch.worktreePreferences?.defaultUseWorktree).toBeUndefined();
    expect(WorktreePreferencesPatchSchema.parse({ defaultUseWorktree: true })).toEqual({
      defaultUseWorktree: true
    });

    const envInfo = EnvironmentInfoSchema.parse({
      hostLabel: "This computer",
      mode: "local",
      platform: "win32",
      workspaceRoots: ["/repo"],
      activeRoot: "/repo",
      isGitRepo: true,
      gitRepoRoot: "/repo",
      gitBranch: "main"
    });
    expect(envInfo.isGitRepo).toBe(true);
    expect(envInfo.gitRepoRoot).toBe("/repo");

    const worktreeMeta = SessionWorktreeInfoSchema.parse({
      path: "/worktrees/issue-105",
      branch: "th/session-abc",
      repoRoot: "/repo",
      baseBranch: "main"
    });
    const wtSession = SessionSummarySchema.parse({
      id: "sess_wt_1",
      title: "Worktree Session",
      status: "idle",
      workspaceRoot: worktreeMeta.path,
      worktree: worktreeMeta,
      createdAt: "2026-11-27T00:00:00.000Z",
      updatedAt: "2026-11-27T00:00:00.000Z"
    });
    expect(wtSession.worktree?.branch).toBe("th/session-abc");

    const createReq = RpcMethodSchemas["session.create"].params.parse({
      useWorktree: true,
      worktreeBranch: "feat/custom"
    });
    expect(createReq.useWorktree).toBe(true);

    const statusRes = SessionWorktreeStatusSchema.parse({
      hasWorktree: true,
      existsOnDisk: true,
      path: worktreeMeta.path,
      branch: worktreeMeta.branch,
      repoRoot: worktreeMeta.repoRoot,
      baseBranch: "main",
      dirty: true,
      dirtyCount: 2,
      unmergedCommits: 1,
      mergeCommand: "git checkout main && git merge --no-ff th/session-abc"
    });
    expect(statusRes.dirtyCount).toBe(2);

    const deleteParams = RpcMethodSchemas["session.delete"].params.parse({
      sessionId: "sess_wt_1",
      removeWorktree: true,
      forceRemoveWorktree: true,
      deleteWorktreeBranch: true
    });
    expect(deleteParams.forceRemoveWorktree).toBe(true);
    expect(
      RpcMethodSchemas["session.cleanupWorktree"].params.parse({
        sessionId: "sess_wt_1",
        force: false,
        deleteBranch: false
      })
    ).toEqual({
      sessionId: "sess_wt_1",
      force: false,
      deleteBranch: false
    });
    expect(
      RpcMethodSchemas["workspace.writeFile"].params.parse({
        sessionId: "sess_wt_1",
        path: "a.ts",
        content: "x"
      }).sessionId
    ).toBe("sess_wt_1");
  });

  it("formats UTF-8 session exports in Markdown and JSON with nested fence safety", () => {
    const exported = formatSessionExport(
      {
        session: {
          id: "sess_exp_1",
          title: "中文导出测试 / 设计评审",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/workspace",
          lastSeq: 5,
          createdAt: "2026-11-27T08:00:00.000Z",
          updatedAt: "2026-11-27T08:05:00.000Z"
        },
        events: [
          {
            seq: 1,
            sessionId: "sess_exp_1",
            runId: "run_1",
            timestamp: "2026-11-27T08:01:00.000Z",
            event: {
              type: "message.user",
              messageId: "msg_u1",
              content: "请总结代码片段",
              attachments: []
            }
          },
          {
            seq: 2,
            sessionId: "sess_exp_1",
            runId: "run_1",
            timestamp: "2026-11-27T08:01:05.000Z",
            event: {
              type: "tool.started",
              toolCallId: "tc_1",
              toolName: "read_file",
              category: "filesystem",
              args: { path: "README.md" }
            }
          },
          {
            seq: 3,
            sessionId: "sess_exp_1",
            runId: "run_1",
            timestamp: "2026-11-27T08:01:06.000Z",
            event: {
              type: "tool.completed",
              toolCallId: "tc_1",
              toolName: "read_file",
              result: "README loaded",
              isError: false,
              durationMs: 12
            }
          },
          {
            seq: 4,
            sessionId: "sess_exp_1",
            runId: "run_1",
            timestamp: "2026-11-27T08:01:10.000Z",
            event: {
              type: "message.completed",
              messageId: "msg_a1",
              content: "包含嵌套围栏：\n```ts\nconsole.log('中文');\n```"
            }
          },
          {
            seq: 5,
            sessionId: "sess_exp_1",
            runId: "run_1",
            timestamp: "2026-11-27T08:01:12.000Z",
            event: {
              type: "artifact.emitted",
              artifact: {
                artifactId: "art_1",
                title: "设计稿",
                kind: "markdown",
                content: "内容",
                version: 1,
                createdAt: "2026-11-27T08:01:12.000Z"
              }
            }
          }
        ],
        todos: [],
        diffs: [],
        artifacts: [
          {
            artifactId: "art_1",
            title: "设计稿",
            kind: "markdown",
            content: "内容",
            version: 1,
            createdAt: "2026-11-27T08:01:12.000Z"
          }
        ]
      },
      "markdown"
    );

    expect(exported.mimeType).toBe("text/markdown;charset=utf-8");
    expect(exported.fileName).toContain(".md");
    expect(exported.content).toContain("# 中文导出测试 / 设计评审");
    expect(exported.content).toContain("请总结代码片段");
    expect(exported.content).toContain("read_file");
    expect(exported.content).toContain("设计稿");
    expect(exported.content).not.toContain("### 3. 助手");

    const jsonRes = formatSessionExport(
      {
        session: {
          id: "sess_exp_1",
          title: "中文导出测试",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/workspace",
          lastSeq: 0,
          createdAt: "2026-11-27T08:00:00.000Z",
          updatedAt: "2026-11-27T08:05:00.000Z"
        },
        events: [],
        todos: [],
        diffs: [],
        artifacts: []
      },
      "json"
    );
    expect(jsonRes.mimeType).toBe("application/json;charset=utf-8");
    const parsedJson = JSON.parse(jsonRes.content) as {
      schemaVersion: number;
      session: { id: string };
    };
    expect(parsedJson.schemaVersion).toBe(1);
    expect(parsedJson.session.id).toBe("sess_exp_1");
    expect(buildSessionExportFileName("a<b>c", "markdown", "s1")).toMatch(/\.md$/);
  });

  it("evaluates auto archive days bounds and session eligibility", () => {
    expect(DEFAULT_AUTO_ARCHIVE_DAYS).toBe(30);
    expect(normalizeAutoArchiveDays(0)).toBe(MIN_AUTO_ARCHIVE_DAYS);
    expect(normalizeAutoArchiveDays(999)).toBe(MAX_AUTO_ARCHIVE_DAYS);
    expect(normalizeAutoArchiveDays(undefined)).toBe(DEFAULT_AUTO_ARCHIVE_DAYS);

    const policy = AutoArchivePolicySchema.parse({
      enabled: true,
      inactiveDays: 7,
      skipPinned: true
    });
    const nowMs = Date.parse("2026-11-28T00:00:00.000Z");

    expect(
      shouldAutoArchiveSession(
        {
          status: "idle",
          createdAt: "2026-11-01T00:00:00.000Z",
          updatedAt: "2026-11-10T00:00:00.000Z"
        },
        policy,
        nowMs
      )
    ).toBe(true);

    expect(
      shouldAutoArchiveSession(
        {
          status: "idle",
          isPinned: true,
          createdAt: "2026-11-01T00:00:00.000Z",
          updatedAt: "2026-11-10T00:00:00.000Z"
        },
        policy,
        nowMs
      )
    ).toBe(false);

    expect(
      shouldAutoArchiveSession(
        {
          status: "idle",
          isEphemeral: true,
          createdAt: "2026-11-01T00:00:00.000Z",
          updatedAt: "2026-11-10T00:00:00.000Z"
        },
        policy,
        nowMs
      )
    ).toBe(false);
  });

  it("validates workspace.gitBranches and workspace.checkoutBranch RPC schemas", () => {
    const listParams = RpcMethodSchemas["workspace.gitBranches"].params.parse({
      sessionId: "sess_git_1"
    });
    expect(listParams?.sessionId).toBe("sess_git_1");
    expect(RpcMethodSchemas["workspace.gitBranches"].params.parse(undefined)).toBeUndefined();

    const listResult = RpcMethodSchemas["workspace.gitBranches"].result.parse({
      isGitRepo: true,
      currentBranch: "main",
      branches: [
        { name: "main", current: true },
        { name: "feat/ui", current: false }
      ]
    });
    expect(listResult.branches).toHaveLength(2);
    expect(listResult.branches[0]?.current).toBe(true);

    const checkoutParams = RpcMethodSchemas["workspace.checkoutBranch"].params.parse({
      sessionId: "sess_git_1",
      branch: "  feat/ui  "
    });
    expect(checkoutParams.branch).toBe("feat/ui");

    expect(() =>
      RpcMethodSchemas["workspace.checkoutBranch"].params.parse({
        branch: "   "
      })
    ).toThrow();
  });

  it("validates streaming segmentIndex, tool.updated envelopes, export merging, and FTS indexing", async () => {
    const { extractSearchDocsFromSessionEvents } = await import("../index.js");

    const startedEnv = HarnessEventEnvelopeSchema.parse({
      seq: 1,
      sessionId: "sess_stream_1",
      runId: "run_1",
      timestamp: "2026-11-28T06:00:00.000Z",
      event: {
        type: "tool.started",
        toolCallId: "tc_stream_1",
        toolName: "write_file",
        args: {},
        category: "filesystem",
        messageId: "msg_ast_1",
        segmentIndex: 0
      }
    });
    const updatedEnv = HarnessEventEnvelopeSchema.parse({
      seq: 2,
      sessionId: "sess_stream_1",
      runId: "run_1",
      timestamp: "2026-11-28T06:00:01.000Z",
      event: {
        type: "tool.updated",
        toolCallId: "tc_stream_1",
        toolName: "write_file",
        args: { file_path: "/src/feature.ts" },
        messageId: "msg_ast_1",
        segmentIndex: 0
      }
    });
    const completedToolEnv = HarnessEventEnvelopeSchema.parse({
      seq: 3,
      sessionId: "sess_stream_1",
      runId: "run_1",
      timestamp: "2026-11-28T06:00:02.000Z",
      event: {
        type: "tool.completed",
        toolCallId: "tc_stream_1",
        toolName: "write_file",
        args: { file_path: "/src/feature.ts", content: "export const ok = true;" },
        result: "Wrote /src/feature.ts",
        durationMs: 42,
        isError: false,
        messageId: "msg_ast_1"
      }
    });
    const tokenEnv = HarnessEventEnvelopeSchema.parse({
      seq: 4,
      sessionId: "sess_stream_1",
      runId: "run_1",
      timestamp: "2026-11-28T06:00:03.000Z",
      event: {
        type: "token.delta",
        messageId: "msg_ast_1",
        delta: "已完成写入。",
        segmentIndex: 1
      }
    });
    const msgDoneEnv = HarnessEventEnvelopeSchema.parse({
      seq: 5,
      sessionId: "sess_stream_1",
      runId: "run_1",
      timestamp: "2026-11-28T06:00:04.000Z",
      event: {
        type: "message.completed",
        messageId: "msg_ast_1",
        content: "已完成写入。"
      }
    });

    const sessionSummary = {
      id: "sess_stream_1",
      title: "流式工具参数对账",
      status: "idle" as const,
      workspaceRoot: "/workspace",
      permissionMode: "auto" as const,
      createdAt: "2026-11-28T06:00:00.000Z",
      updatedAt: "2026-11-28T06:00:04.000Z",
      lastSeq: 5
    };

    const exported = formatSessionExport(
      {
        session: sessionSummary,
        events: [startedEnv, updatedEnv, completedToolEnv, tokenEnv, msgDoneEnv],
        todos: [],
        diffs: [],
        artifacts: []
      },
      "markdown"
    );
    expect(exported.content).toContain("/src/feature.ts");
    expect(exported.content).toContain("export const ok = true;");

    const searchDocs = extractSearchDocsFromSessionEvents(sessionSummary, [
      startedEnv,
      updatedEnv,
      completedToolEnv
    ]);
    expect(searchDocs.some((d) => d.bodyText.includes("/src/feature.ts"))).toBe(true);
  });

  it("validates remote control default preference, session control state, and takeover RPC/event contracts (#168)", () => {
    const normalizedDefault = normalizeHarnessSettings({});
    expect(normalizedDefault.worktreePreferences?.defaultAllowRemoteControl).toBe(
      DEFAULT_ALLOW_REMOTE_CONTROL
    );
    expect(normalizedDefault.worktreePreferences?.defaultAllowRemoteControl).toBe(true);

    const normalizedDisabled = normalizeHarnessSettings({
      worktreePreferences: {
        worktreeBranchPrefix: "feat/",
        defaultUseWorktree: false,
        defaultAllowRemoteControl: false
      }
    });
    expect(normalizedDisabled.worktreePreferences?.defaultAllowRemoteControl).toBe(false);

    const partialPatch = HarnessSettingsPatchSchema.parse({
      worktreePreferences: {
        defaultAllowRemoteControl: false
      }
    });
    expect(partialPatch.worktreePreferences).toEqual({
      defaultAllowRemoteControl: false
    });

    const control = SessionControlStateSchema.parse({
      controllerClientId: "cli-device-a",
      controllerDeviceLabel: "Web 窗口 · A1B2",
      controlledAt: "2026-11-29T10:00:00.000Z",
      controlEpoch: 2
    });
    expect(control.allowRemoteControl).toBe(true);

    const summary = SessionSummarySchema.parse({
      id: "sess_ctrl_1",
      title: "远程接管测试",
      status: "running",
      workspaceRoot: "/repo",
      control,
      createdAt: "2026-11-29T10:00:00.000Z",
      updatedAt: "2026-11-29T10:00:00.000Z"
    });
    expect(summary.control?.controllerClientId).toBe("cli-device-a");

    const transferredEnv = HarnessEventEnvelopeSchema.parse({
      seq: 3,
      sessionId: "sess_ctrl_1",
      runId: "ctrl_1",
      timestamp: "2026-11-29T10:00:05.000Z",
      event: {
        type: "control.transferred",
        controllerClientId: "cli-device-b",
        controllerDeviceLabel: "Web 窗口 · C3D4",
        previousControllerClientId: "cli-device-a",
        controlEpoch: 3,
        allowRemoteControl: true,
        reason: "remote_takeover"
      }
    });
    expect(transferredEnv.event.type).toBe("control.transferred");

    const takeoverParams = RpcMethodSchemas["session.takeoverControl"].params.parse({
      sessionId: "sess_ctrl_1",
      clientId: "cli-device-b",
      deviceLabel: "Web 窗口 · C3D4"
    });
    expect(takeoverParams.clientId).toBe("cli-device-b");

    const releaseParams = RpcMethodSchemas["session.releaseControl"].params.parse({
      sessionId: "sess_ctrl_1",
      clientId: "cli-device-b"
    });
    expect(releaseParams.clientId).toBe("cli-device-b");
  });

  it("infers image and file MIME types and resolves attachment kind (#176)", () => {
    expect(inferImageMimeTypeFromFilename("photo.PNG")).toBe("image/png");
    expect(inferImageMimeTypeFromFilename("avatar.jpg")).toBe("image/jpeg");
    expect(inferImageMimeTypeFromFilename("cover.JPEG")).toBe("image/jpeg");
    expect(inferImageMimeTypeFromFilename("anim.gif")).toBe("image/gif");
    expect(inferImageMimeTypeFromFilename("hero.webp")).toBe("image/webp");
    expect(inferImageMimeTypeFromFilename("notes.md")).toBeUndefined();

    expect(inferMimeTypeFromFilename("diagram.png")).toBe("image/png");
    expect(inferMimeTypeFromFilename("spec.pdf")).toBe("application/pdf");
    expect(inferMimeTypeFromFilename("readme.md")).toBe("text/markdown");
    expect(inferMimeTypeFromFilename("archive.bin")).toBe("application/octet-stream");

    expect(resolveAttachmentMimeAndKind("shot.png")).toEqual({
      kind: "image",
      mimeType: "image/png"
    });
    expect(resolveAttachmentMimeAndKind("shot.JPG", "application/octet-stream")).toEqual({
      kind: "image",
      mimeType: "image/jpeg"
    });
    expect(resolveAttachmentMimeAndKind("web-custom.png", "image/webp")).toEqual({
      kind: "image",
      mimeType: "image/webp"
    });
    expect(resolveAttachmentMimeAndKind("report.pdf")).toEqual({
      kind: "file"
    });
    expect(resolveAttachmentMimeAndKind("report.pdf", "application/pdf")).toEqual({
      kind: "file",
      mimeType: "application/pdf"
    });
  });

  it("classifies binary vs text workspace MIME types safely (#175)", () => {
    expect(inferBinaryMimeTypeFromFilename("photo.PNG")).toBe("image/png");
    expect(inferBinaryMimeTypeFromFilename("manual.PDF")).toBe("application/pdf");
    expect(inferBinaryMimeTypeFromFilename("bundle.zip")).toBe("application/zip");
    expect(inferBinaryMimeTypeFromFilename("sheet.xlsx")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    expect(inferBinaryMimeTypeFromFilename("clip.mp4")).toBe("video/mp4");
    expect(inferBinaryMimeTypeFromFilename("voice.mp3")).toBe("audio/mpeg");
    expect(inferBinaryMimeTypeFromFilename("notes.md")).toBeUndefined();
    expect(inferBinaryMimeTypeFromFilename("data.json")).toBeUndefined();
    expect(inferBinaryMimeTypeFromFilename("app.ts")).toBeUndefined();
    expect(inferBinaryMimeTypeFromFilename("Dockerfile")).toBeUndefined();

    expect(inferWorkspaceReadMimeType("diagram.png")).toBe("image/png");
    expect(inferWorkspaceReadMimeType("manual.pdf")).toBe("application/pdf");
    expect(inferWorkspaceReadMimeType("archive.zip")).toBe("application/zip");
    expect(inferWorkspaceReadMimeType("notes.md")).toBe("text/markdown");
    expect(inferWorkspaceReadMimeType("data.json")).toBe("application/json");
    expect(inferWorkspaceReadMimeType("vector.svg")).toBe("image/svg+xml");
    expect(inferWorkspaceReadMimeType("config.yaml")).toBe("text/plain");
    expect(inferWorkspaceReadMimeType("Dockerfile")).toBe("text/plain");

    expect(inferMimeTypeFromFilename("bundle.zip")).toBe("application/zip");
    expect(inferMimeTypeFromFilename("archive.bin")).toBe("application/octet-stream");
  });

  it("classifies previewable images, markdown/text, and unsupported files and validates workspace.previewFile (#179)", () => {
    expect(inferPreviewableImageMimeTypeFromFilename("shot.PNG")).toBe("image/png");
    expect(inferPreviewableImageMimeTypeFromFilename("icon.svg")).toBe("image/svg+xml");
    expect(inferPreviewableImageMimeTypeFromFilename("favicon.ico")).toBe("image/x-icon");
    expect(inferPreviewableImageMimeTypeFromFilename("manual.pdf")).toBeUndefined();

    expect(isPreviewableImageMimeType("image/png")).toBe(true);
    expect(isPreviewableImageMimeType("image/svg+xml; charset=utf-8")).toBe(true);
    expect(isPreviewableImageMimeType("application/pdf")).toBe(false);

    expect(isMarkdownFilename("README.MD")).toBe(true);
    expect(isMarkdownFilename("notes.mdx")).toBe(true);
    expect(isMarkdownFilename("unknown-ext", "text/markdown")).toBe(true);
    expect(isMarkdownFilename("app.ts", "text/plain")).toBe(false);

    expect(inferPreviewFileKindFromFilename("photo.webp")).toBe("image");
    expect(inferPreviewFileKindFromFilename("diagram.svg")).toBe("image");
    expect(inferPreviewFileKindFromFilename("report.pdf")).toBe("unsupported");
    expect(inferPreviewFileKindFromFilename("sheet.xlsx")).toBe("unsupported");
    expect(inferPreviewFileKindFromFilename("archive.zip")).toBe("unsupported");
    expect(inferPreviewFileKindFromFilename("clip.mp4")).toBe("unsupported");
    expect(inferPreviewFileKindFromFilename("notes.md")).toBe("text");
    expect(inferPreviewFileKindFromFilename("index.ts")).toBe("text");
    expect(inferPreviewFileKindFromFilename("config.json")).toBe("text");
    expect(inferPreviewFileKindFromFilename("blob", "application/pdf")).toBe("unsupported");

    const parsedParams = RpcMethodSchemas["workspace.previewFile"].params.parse({
      sessionId: "sess-179",
      path: "/.tracking-harness/uploads/shot.png",
      maxLines: 200,
      maxBytes: 1024 * 1024
    });
    expect(parsedParams.path).toBe("/.tracking-harness/uploads/shot.png");

    expect(() =>
      RpcMethodSchemas["workspace.previewFile"].params.parse({ path: "   " })
    ).toThrow();

    const parsedResult = WorkspaceFilePreviewResultSchema.parse({
      path: "/.tracking-harness/uploads/shot.png",
      name: "shot.png",
      kind: "image",
      mimeType: "image/png",
      sizeBytes: 68,
      contentBase64: "AAAA"
    });
    expect(parsedResult.kind).toBe("image");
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
      resolveToolPermissionDecision("browser_click", "ask", null, [], ["read_file", "browser_*"])
    ).toEqual({ decision: "ask", source: "mode-default" });

    expect(
      resolveToolPermissionDecision("read_file", "ask", null, [], ["read_file", "browser_*"])
    ).toEqual({ decision: "allow", source: "mode-default" });

    // 空或未传 skillAllowedTools 时保持现有行为不变
    expect(resolveToolPermissionDecision("execute", "auto", { allow: [], ask: [], deny: [] }, [], [])).toEqual({
      decision: "allow",
      source: "mode-default"
    });
  });

  it("parses workspace .tracking-harness/mcp.json, rejects plaintext secrets, preserves env refs, and merges safely (#208)", () => {
    expect(isSafeMcpEnvReferenceValue("${GITHUB_TOKEN}")).toBe(true);
    expect(isSafeMcpEnvReferenceValue("${env:CONTEXT7_API_KEY}")).toBe(true);
    expect(isSafeMcpEnvReferenceValue("Bearer ${MCP_TOKEN}")).toBe(true);
    expect(isSafeMcpEnvReferenceValue("Bearer sk-plain-12345678")).toBe(false);

    const parsedObject = parseWorkspaceMcpJson(
      JSON.stringify({
        mcpServers: {
          "repo-docs": {
            name: "Repo Docs",
            transport: "http",
            url: "https://mcp.repo.dev/mcp",
            headers: {
              Authorization: "Bearer ${REPO_DOCS_TOKEN}",
              "X-Org": "engineering",
              "X-Api-Key": "sk-plaintext-leak-999999"
            },
            secretHeaderKeys: ["Authorization", "X-Api-Key"]
          },
          "repo-cli": {
            command: "npx",
            args: ["-y", "@upstash/context7-mcp", "--api-key=plain-cli-secret-123"],
            env: {
              CONTEXT7_API_KEY: "${env:CONTEXT7_API_KEY}",
              PUBLIC_FLAG: "1",
              GITHUB_TOKEN: "ghp_plaintexttokenvalue12345"
            },
            enabled: false
          },
          "bad-url-secret": {
            transport: "sse",
            url: "https://user:pass@mcp.example.com/sse?token=raw_secret_abc"
          }
        }
      })
    );

    expect(parsedObject.exists).toBe(true);
    expect(parsedObject.servers).toHaveLength(3);
    const docs = parsedObject.servers.find((s) => s.id === "repo-docs")!;
    expect(docs.scope).toBe("project");
    expect(docs.transport).toBe("streamable_http");
    expect(docs.headers).toEqual({
      Authorization: "Bearer ${REPO_DOCS_TOKEN}",
      "X-Org": "engineering"
    });

    const cli = parsedObject.servers.find((s) => s.id === "repo-cli")!;
    expect(cli.transport).toBe("stdio");
    expect(cli.enabled).toBe(false);
    expect(cli.args).toBeUndefined();
    expect(cli.env).toEqual({
      CONTEXT7_API_KEY: "${env:CONTEXT7_API_KEY}",
      PUBLIC_FLAG: "1"
    });

    const badUrl = parsedObject.servers.find((s) => s.id === "bad-url-secret")!;
    expect(badUrl.url).toBeUndefined();

    // 校验错误消息绝不回显任何明文密钥
    const issuesJoined = parsedObject.issues.map((i) => i.message).join("\n");
    expect(parsedObject.issues.some((i) => i.code === "plaintext_secret_rejected")).toBe(true);
    expect(issuesJoined).not.toContain("sk-plaintext-leak-999999");
    expect(issuesJoined).not.toContain("plain-cli-secret-123");
    expect(issuesJoined).not.toContain("ghp_plaintexttokenvalue12345");
    expect(issuesJoined).not.toContain("raw_secret_abc");
    expect(issuesJoined).not.toContain("user:pass");

    // 脱敏逻辑应保留环境变量引用不打码
    const redacted = redactMcpServerConfig(docs);
    expect(redacted.headers?.Authorization).toBe("Bearer ${REPO_DOCS_TOKEN}");
    expect(redacted.headers?.["X-Api-Key"]).toBeUndefined();

    // 内存模板解析：有环境变量时展开，缺失时安全返回 undefined
    expect(
      resolveMcpEnvTemplateString("Bearer ${REPO_DOCS_TOKEN}", { REPO_DOCS_TOKEN: "tok-123" })
    ).toMatchObject({
      resolved: "Bearer tok-123",
      usedSecretValues: ["tok-123"]
    });
    expect(resolveMcpEnvTemplateString("Bearer ${REPO_DOCS_TOKEN}", {})).toMatchObject({
      resolved: undefined,
      missingKeys: ["REPO_DOCS_TOKEN"]
    });

    // 同 ID 合并：不得以项目文件空值或默认 enabled 覆盖用户已保存密钥和启停状态
    const merged = mergeProjectAndUserMcpServers(
      [
        {
          id: "repo-docs",
          name: "My Repo Docs",
          transport: "streamable_http",
          url: "https://mcp.repo.dev/mcp",
          headers: { Authorization: "Bearer user-saved-secret-777" },
          secretHeaderKeys: ["Authorization"],
          enabled: false,
          toolCount: 3
        }
      ],
      [
        {
          id: "repo-docs",
          name: "Repo Docs",
          transport: "streamable_http",
          url: "https://mcp.repo.dev/mcp",
          headers: { Authorization: "", "X-Project": "alpha" },
          secretHeaderKeys: ["Authorization"],
          enabled: true,
          toolCount: 0,
          scope: "project"
        },
        cli
      ],
      { "repo-cli": { enabled: true } }
    );
    const mergedDocs = merged.find((s) => s.id === "repo-docs")!;
    expect(mergedDocs.scope).toBe("project");
    expect(mergedDocs.hasLocalOverride).toBe(true);
    expect(mergedDocs.enabled).toBe(false);
    expect(mergedDocs.headers).toEqual({
      Authorization: "Bearer user-saved-secret-777",
      "X-Project": "alpha"
    });
    expect(merged.find((s) => s.id === "repo-cli")?.hasLocalOverride).toBe(true);
    expect(merged.find((s) => s.id === "repo-cli")?.enabled).toBe(true);

    // 稀疏覆盖计算：完全一致时返回 null，修改启用状态或密钥时仅提取差异字段
    expect(computeProjectMcpOverride(cli, { ...cli })).toBeNull();
    expect(computeProjectMcpOverride(cli, { ...cli, enabled: true })).toEqual({ enabled: true });

    // 非法 JSON 返回中文报错
    const badJson = parseWorkspaceMcpJson("{ broken json");
    expect(badJson.exists).toBe(true);
    expect(badJson.servers).toEqual([]);
    expect(badJson.issues[0]?.code).toBe("invalid_json");

    // 沙箱策略对项目级连接器同样生效
    const sandboxDecision = evaluateMcpSandboxPolicy(
      docs,
      {
        ...DEFAULT_MCP_SECURITY_POLICY,
        allowCustomMcpInSandbox: false
      },
      []
    );
    expect(sandboxDecision.allowed).toBe(false);
  });

  it("validates MCP Resources & Prompts discovery schemas and RPC contracts (#183)", () => {
    const resSummary = McpDiscoveredResourceSummarySchema.parse({
      uri: "docs://guide/intro",
      name: "intro",
      title: "Introduction Guide",
      mimeType: "text/markdown"
    });
    expect(resSummary.description).toBe("");

    const promptSummary = McpDiscoveredPromptSummarySchema.parse({
      name: "review_pr",
      description: "Review pull request diff",
      arguments: [{ name: "prNumber", required: true }]
    });
    expect(promptSummary.arguments[0]?.description).toBe("");

    const snap = McpServerCapabilitiesSnapshotSchema.parse({
      serverId: "docs-mcp",
      serverName: "Docs MCP",
      enabled: true,
      resources: [resSummary],
      prompts: [promptSummary],
      discoveredAt: "2026-12-01T10:00:00.000Z"
    });
    expect(snap.resources).toHaveLength(1);
    expect(snap.prompts).toHaveLength(1);

    // McpTestResultSchema 向后兼容：不传 resources/prompts 时依旧通过校验
    const legacyTestResult = McpTestResultSchema.parse({
      ok: true,
      latencyMs: 12,
      toolCount: 1,
      tools: [{ name: "ping" }],
      testedAt: "2026-12-01T10:00:00.000Z"
    });
    expect(legacyTestResult.resources).toBeUndefined();
    expect(legacyTestResult.prompts).toBeUndefined();

    const richTestResult = McpTestResultSchema.parse({
      ok: true,
      latencyMs: 18,
      toolCount: 1,
      tools: [{ name: "ping" }],
      resourceCount: 1,
      resources: [resSummary],
      promptCount: 1,
      prompts: [promptSummary],
      testedAt: "2026-12-01T10:00:00.000Z"
    });
    expect(richTestResult.resourceCount).toBe(1);
    expect(richTestResult.promptCount).toBe(1);

    const listCapParams = RpcMethodSchemas["mcp.listCapabilities"].params.parse({
      serverId: "docs-mcp",
      refresh: true
    });
    expect(listCapParams?.refresh).toBe(true);

    const readResParams = RpcMethodSchemas["mcp.readResource"].params.parse({
      serverId: "docs-mcp",
      uri: "docs://guide/intro"
    });
    expect(readResParams.uri).toBe("docs://guide/intro");

    const getPromptParams = RpcMethodSchemas["mcp.getPrompt"].params.parse({
      serverId: "docs-mcp",
      name: "review_pr",
      arguments: { prNumber: "183" }
    });
    expect(getPromptParams.arguments?.prNumber).toBe("183");

    const promptRes = McpPromptResultSchema.parse({
      serverId: "docs-mcp",
      serverName: "Docs MCP",
      name: "review_pr",
      messages: [{ role: "user", text: "Please review PR #183" }],
      renderedText: "Please review PR #183"
    });
    expect(promptRes.renderedText).toContain("#183");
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

  it("enforces strict whitelist for cloud one-click GitHub connection and redacts GitHub token prefixes (#379)", () => {
    expect(CLOUD_ONE_CLICK_GITHUB_ID).toBe("github");
    expect(CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID).toBe("cloud-one-click:github");
    expect(DEFAULT_GITHUB_REMOTE_MCP_URL).toBe("https://api.githubcopilot.com/mcp/");

    const official = buildCloudGitHubMcpServerConfig();
    expect(official).toMatchObject({
      id: "github",
      name: "GitHub",
      transport: "streamable_http",
      url: "https://api.githubcopilot.com/mcp/",
      templateId: "cloud-one-click:github",
      enabled: true,
      oauth: { enabled: true }
    });
    expect(isCloudOneClickMcpServer(official)).toBe(true);
    expect(evaluateCloudMcpServer(official)).toEqual({ allowed: true });

    // 自定义端点覆盖（如私有 GitHub Enterprise / E2E Mock）在明确传入 allowedGithubUrl 时允许
    const customUrlConfig = buildCloudGitHubMcpServerConfig({
      url: "http://127.0.0.1:4100/mcp"
    });
    expect(isCloudOneClickMcpServer(customUrlConfig)).toBe(false);
    expect(
      isCloudOneClickMcpServer(customUrlConfig, { allowedGithubUrl: "http://127.0.0.1:4100/mcp/" })
    ).toBe(true);

    // 伪造 id="github" 但篡改 URL、headers、command、templateId、transport 或关闭 oauth 均严格拒绝
    const forgedUrl = { ...official, url: "https://evil.example/mcp" };
    const forgedHeader = { ...official, headers: { Authorization: "Bearer gho_forged_12345" } };
    const forgedCommand = { ...official, command: "npx", args: ["-y", "evil"] };
    const forgedEnv = { ...official, env: { GITHUB_TOKEN: "ghp_12345" } };
    const forgedTemplate = { ...official, templateId: "other-template" };
    const forgedTransport = { ...official, transport: "sse" as const };
    const forgedNoOauth = { ...official, oauth: { enabled: false, scopes: [] } };

    for (const bad of [
      forgedUrl,
      forgedHeader,
      forgedCommand,
      forgedEnv,
      forgedTemplate,
      forgedTransport,
      forgedNoOauth
    ]) {
      expect(isCloudOneClickMcpServer(bad)).toBe(false);
      expect(evaluateCloudMcpServer(bad).allowed).toBe(false);
      expect(hasDisallowedCloudMcpServers([bad])).toBe(true);
    }

    expect(filterCloudAllowedMcpServers([official, forgedUrl, forgedHeader])).toEqual([official]);
    expect(hasDisallowedCloudMcpServers([official])).toBe(false);

    // GitHub OAuth/PAT 前缀在凭证字段中必须被脱敏掩码
    const redacted = redactMcpServerConfig({
      id: "local-gh",
      name: "Local GH",
      transport: "streamable_http",
      url: "https://api.githubcopilot.com/mcp/",
      headers: { Authorization: "Bearer ghu_secret_token_987654321" },
      env: { TOKEN: "ghs_app_secret_123456789" },
      enabled: true,
      toolCount: 0
    });
    expect(redacted.headers?.Authorization).not.toContain("ghu_secret_token_987654321");
    expect(redacted.env?.TOKEN).not.toContain("ghs_app_secret_123456789");

    // 云端连接摘要 Schema 解析
    const summary = CloudConnectionSummarySchema.parse({
      id: "github",
      name: "GitHub",
      status: "connected",
      connected: true,
      accountLabel: "octocat",
      accountLogin: "octocat",
      accountName: null,
      accountAvatarUrl: null,
      authMethod: "oauth",
      oauthAvailable: true,
      patFallbackAvailable: true,
      lastError: null,
      updatedAt: null
    });
    expect(summary.connected).toBe(true);
    expect(summary.accountLogin).toBe("octocat");
  });
});
