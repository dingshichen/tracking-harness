import { describe, expect, it } from "vitest";
import {
  assertValidSessionTransition,
  DEFAULT_ALLOW_REMOTE_CONTROL,
  canTransitionSessionStatus,
  getEnabledModels,
  HarnessEventEnvelopeSchema,
  HarnessSettingsPatchSchema,
  HarnessSettingsSchema,
  normalizeHarnessSettings,
  resolveEffectiveModelConfig,
  RpcMethodSchemas,
  SessionControlStateSchema,
  SessionGroupSchema,
  SessionSearchParamsSchema,
  SessionSearchResponseSchema,
  SessionSummarySchema,
  TerminalIdSchema,
  TerminalSessionSummarySchema,
  aggregateSessionSearchHits,
  AutoArchivePolicySchema,
  buildFtsMatchExpression,
  buildSearchSnippet,
  buildSessionExportFileName,
  DEFAULT_AUTO_ARCHIVE_DAYS,
  findHighlightRanges,
  formatSessionExport,
  MAX_AUTO_ARCHIVE_DAYS,
  MIN_AUTO_ARCHIVE_DAYS,
  normalizeAutoArchiveDays,
  prepareFtsIndexText,
  shouldAutoArchiveSession,
  sortClarifyingOptions,
  normalizeClarifyingQuestions,
  WsTicketRequestSchema
} from "../index.js";

describe("protocol session state machine, events & RPC schemas", () => {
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
    expect(editParams.skillId).toBeUndefined();
    expect(
      RpcMethodSchemas["session.editAndResend"].params.parse({
        sessionId: "sess_cp_1",
        messageId: "msg_user_1",
        content: "Switch skill",
        skillId: "demo"
      }).skillId
    ).toBe("demo");
    expect(
      RpcMethodSchemas["session.editAndResend"].params.parse({
        sessionId: "sess_cp_1",
        messageId: "msg_user_1",
        content: "Clear skill",
        skillId: null
      }).skillId
    ).toBeNull();
    expect(
      RpcMethodSchemas["session.editAndResend"].params.safeParse({
        sessionId: "sess_cp_1",
        messageId: "msg_user_1",
        content: "Blank skill",
        skillId: "   "
      }).success
    ).toBe(false);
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

    // 验证跨消息重复 tool.started 在导出时同回合按 toolCallId 去重 (#415)
    const dupStartedEnv = HarnessEventEnvelopeSchema.parse({
      seq: 6,
      sessionId: "sess_stream_1",
      runId: "run_1",
      timestamp: "2026-11-28T06:00:05.000Z",
      event: {
        type: "tool.started",
        toolCallId: "tc_stream_1",
        toolName: "write_file",
        args: { file_path: "/src/feature.ts" },
        category: "filesystem",
        messageId: "msg_ast_dup"
      }
    });
    const dupDoneEnv = HarnessEventEnvelopeSchema.parse({
      seq: 7,
      sessionId: "sess_stream_1",
      runId: "run_1",
      timestamp: "2026-11-28T06:00:06.000Z",
      event: {
        type: "tool.completed",
        toolCallId: "tc_stream_1",
        toolName: "write_file",
        result: "ok",
        durationMs: 10,
        isError: false,
        messageId: "msg_ast_dup"
      }
    });
    const jsonExported = formatSessionExport(
      {
        session: sessionSummary,
        events: [startedEnv, dupStartedEnv, dupDoneEnv, msgDoneEnv],
        todos: [],
        diffs: [],
        artifacts: []
      },
      "json"
    );
    const parsedExport = JSON.parse(jsonExported.content) as {
      toolCalls: Array<{ toolCallId: string; status: string }>;
    };
    expect(parsedExport.toolCalls.filter((t) => t.toolCallId === "tc_stream_1")).toHaveLength(1);
    expect(parsedExport.toolCalls[0]?.status).toBe("complete");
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

  it("places recommended clarifying options at the top while preserving relative order (#481)", () => {
    const rawOptions = [
      { id: "opt-a", label: "Option A" },
      { id: "opt-b", label: "Option B", recommended: false },
      { id: "opt-c", label: "Option C", recommended: true },
      { id: "opt-d", label: "Option D" },
      { id: "opt-e", label: "Option E", recommended: true }
    ];
    const sorted = sortClarifyingOptions(rawOptions);
    expect(sorted.map((o) => o.id)).toEqual(["opt-c", "opt-e", "opt-a", "opt-b", "opt-d"]);
    // 不可变：不得原地改动输入数组顺序
    expect(rawOptions.map((o) => o.id)).toEqual(["opt-a", "opt-b", "opt-c", "opt-d", "opt-e"]);

    // 无推荐选项时严格保留原顺序
    const plainOptions = [
      { id: "x", label: "X" },
      { id: "y", label: "Y" }
    ];
    expect(sortClarifyingOptions(plainOptions).map((o) => o.id)).toEqual(["x", "y"]);

    const normalizedQuestions = normalizeClarifyingQuestions([
      {
        id: "q1",
        question: "Pick storage",
        multiSelect: false,
        allowFreeText: true,
        options: [
          { id: "sqlite", label: "SQLite" },
          { id: "postgres", label: "PostgreSQL", recommended: true }
        ]
      },
      {
        id: "q2",
        question: "Pick regions",
        multiSelect: true,
        allowFreeText: false,
        options: [
          { id: "us", label: "US" },
          { id: "cn", label: "CN", recommended: true },
          { id: "eu", label: "EU", recommended: true }
        ]
      }
    ]);
    expect(normalizedQuestions[0]!.options.map((o) => o.id)).toEqual(["postgres", "sqlite"]);
    expect(normalizedQuestions[1]!.options.map((o) => o.id)).toEqual(["cn", "eu", "us"]);
  });

  it("validates subagent.delta event envelopes for reasoning and text channels", () => {
    const reasoningEnv = HarnessEventEnvelopeSchema.parse({
      seq: 101,
      sessionId: "sess-sub",
      runId: "run-sub",
      timestamp: "2026-12-15T09:00:00.000Z",
      event: {
        type: "subagent.delta",
        parentToolCallId: "tc_task_1",
        channel: "reasoning",
        delta: "先检索右侧边栏组件",
        messageId: "msg_ast_1",
        stepKey: "tools:1:step-1"
      }
    });
    expect(reasoningEnv.event.type).toBe("subagent.delta");
    if (reasoningEnv.event.type === "subagent.delta") {
      expect(reasoningEnv.event.parentToolCallId).toBe("tc_task_1");
      expect(reasoningEnv.event.channel).toBe("reasoning");
    }

    const textEnv = HarnessEventEnvelopeSchema.parse({
      seq: 102,
      sessionId: "sess-sub",
      runId: "run-sub",
      timestamp: "2026-12-15T09:00:01.000Z",
      event: {
        type: "subagent.delta",
        parentToolCallId: "tc_task_1",
        channel: "text",
        delta: "已定位 RightInspector.tsx"
      }
    });
    expect(textEnv.event.type).toBe("subagent.delta");
  });
});
