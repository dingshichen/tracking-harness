import { describe, expect, it } from "vitest";
import {
  BotAvatarInputSchema,
  BotAvatarSchema,
  BotAvatarUploadResponseSchema,
  BotDetailSchema,
  BotTicketAttentionSchema,
  BotTicketCardSchema,
  BotTicketDetailSchema,
  DEFAULT_BOT_AVATAR,
  HarnessEventSchema,
  MENTION_ALL_NAME,
  OrgDirectoryMemberSchema,
  OrgDirectoryMembersPageSchema,
  OrganizationSummarySchema,
  RoutineDefinitionSchema,
  RpcMethodSchemas,
  SessionBotProfileSchema,
  SessionDetailSchema,
  SessionKindSchema,
  SessionSummarySchema,
  classifyLibraryCategoryFromArtifactKind,
  classifyLibraryCategoryFromPath,
  collapseLatestFinalArtifacts,
  collapseLatestFinalFiles,
  extractMentionedNames,
  filterFinalArtifacts,
  isExcludedLibraryFilePath,
  isFinalArtifact,
  isFinalProducedFile
} from "../index.js";

/**
 * Super-agent 云端 Bot、群聊话题、工单与 Attention 协议契约测试。
 * @author ding.shichen
 */
describe("superagent bot & group chat protocol contracts", () => {
  it("supports bot_dm and group session summaries with backward compatibility", () => {
    const legacy = SessionSummarySchema.parse({
      id: "sess_legacy",
      title: "普通会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 3,
      createdAt: "2026-12-04T00:00:00.000Z",
      updatedAt: "2026-12-04T00:05:00.000Z"
    });
    expect(legacy.kind).toBeUndefined();

    const group = SessionSummarySchema.parse({
      id: "sess_grp_1",
      title: "产品研发群",
      kind: "group",
      lastMessagePreview: "值班助手：已提交修复方案",
      participants: [
        { type: "user", id: "usr_1", name: "张三" },
        { type: "bot", id: "bot_1", name: "值班助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 8,
      createdAt: "2026-12-04T00:00:00.000Z",
      updatedAt: "2026-12-04T00:08:00.000Z"
    });
    expect(group.kind).toBe("group");
    expect(group.participants).toHaveLength(2);
  });

  it("validates Super-agent ticket cards, details, attention items, and events", () => {
    const ticket = BotTicketCardSchema.parse({
      ticketId: "tkt_1",
      botId: "bot_1",
      botName: "研发助手",
      sessionId: "sess_1",
      threadRootId: "msg_1",
      title: "修复登录白屏",
      shortName: "fix-login-blank",
      state: "person/answer",
      strength: "explicit",
      canRetry: false,
      preview: "需要确认是否兼容旧 Token",
      attention: {
        id: "att_1",
        question: "是否保留旧版 JWT 兼容？",
        triggerId: "trg_1"
      },
      createdAt: "2026-12-04T00:00:00.000Z",
      updatedAt: "2026-12-04T00:02:00.000Z"
    });
    expect(ticket.state).toBe("person/answer");

    const detail = BotTicketDetailSchema.parse({
      ...ticket,
      scope: "修复登录页白屏问题",
      requestedBy: "张三",
      originTriggerId: "trg_1",
      threads: [{ thread: "chat:sess_1:msg_1" }],
      assignments: [
        {
          id: "asg_1",
          state: "running",
          createdAt: "2026-12-04T00:00:00.000Z",
          report: {
            state: "progress",
            summary: "等待确认兼容策略",
            at: "2026-12-04T00:02:00.000Z"
          }
        }
      ]
    });
    expect(detail.assignments).toHaveLength(1);

    const attention = BotTicketAttentionSchema.parse({
      id: "att_1",
      ticketId: "tkt_1",
      ticketTitle: "修复登录白屏",
      botId: "bot_1",
      botName: "研发助手",
      sessionId: "sess_1",
      threadRootId: "msg_1",
      question: "是否保留旧版 JWT 兼容？",
      createdAt: "2026-12-04T00:02:00.000Z"
    });
    expect(attention.question).toContain("JWT");

    const ticketEv = HarnessEventSchema.parse({ type: "bot.ticket.updated", ticket });
    const attEv = HarnessEventSchema.parse({ type: "bot.attention.requested", attention });
    const routerEv = HarnessEventSchema.parse({
      type: "bot.router.state",
      botId: "bot_1",
      botName: "研发助手",
      state: "thinking"
    });
    const msgEv = HarnessEventSchema.parse({
      type: "message.user",
      messageId: "msg_2",
      content: "保留兼容",
      threadRootId: "msg_1",
      replyToMessageId: "msg_1"
    });
    expect(ticketEv.type).toBe("bot.ticket.updated");
    expect(attEv.type).toBe("bot.attention.requested");
    expect(routerEv.type).toBe("bot.router.state");
    expect(msgEv.type).toBe("message.user");
  });

  it("supports Router/Worker model separation and max workers in OrganizationSummarySchema", () => {
    const org = OrganizationSummarySchema.parse({
      id: "org_1",
      slug: "default",
      name: "默认组织",
      status: "active",
      defaultPermissionMode: "auto",
      allowedPermissionModes: ["auto", "manual"],
      maxRunningSessionSpaces: 5,
      maxRetainedSessionSpaces: 20,
      sessionSpaceRetentionDays: 30,
      sandboxImage: "tracking-harness:latest",
      systemInstructionsPrefix: "",
      botModelId: "mdl_worker",
      botReasoningEffort: "high",
      botRouterModelId: "mdl_router",
      botRouterReasoningEffort: "low",
      botMaxWorkers: 4,
      createdAt: "2026-12-04T00:00:00.000Z",
      updatedAt: "2026-12-04T00:00:00.000Z"
    });
    expect(org.botRouterModelId).toBe("mdl_router");
    expect(org.botMaxWorkers).toBe(4);
  });

  it("validates Super-agent RPC methods, avatars, and library classification", () => {
    expect(
      RpcMethodSchemas["session.send"].params.parse({
        sessionId: "sess_1",
        content: "继续",
        replyToMessageId: "msg_1"
      }).replyToMessageId
    ).toBe("msg_1");
    expect(
      RpcMethodSchemas["bot.ticket.list"].params.parse({ botId: "bot_1" }).botId
    ).toBe("bot_1");
    expect(
      RpcMethodSchemas["session.thread.get"].params.parse({
        sessionId: "sess_1",
        rootMessageId: "msg_1"
      }).rootMessageId
    ).toBe("msg_1");

    expect(BotAvatarSchema.parse(DEFAULT_BOT_AVATAR).kind).toBe("preset");
    expect(
      BotAvatarInputSchema.parse({ kind: "upload", avatarId: "avt_12345678" }).kind
    ).toBe("upload");
    expect(
      BotAvatarUploadResponseSchema.parse({
        avatarId: "avt_12345678",
        url: "/api/bot-avatars/avt_12345678",
        mimeType: "image/png",
        byteSize: 1024
      }).byteSize
    ).toBe(1024);

    expect(
      BotDetailSchema.parse({
        id: "bot_1",
        name: "值班助手",
        dmSessionId: "sess_dm_1",
        createdAt: "2026-12-04T00:00:00.000Z",
        updatedAt: "2026-12-04T00:00:00.000Z"
      }).memoryContent
    ).toBe("");
    expect(
      SessionBotProfileSchema.parse({ id: "bot_1", name: "值班助手" }).instructions
    ).toBe("");
    expect(
      OrgDirectoryMemberSchema.parse({ userId: "u1", displayName: "张三" }).userId
    ).toBe("u1");
    expect(
      OrgDirectoryMembersPageSchema.parse({
        items: [{ userId: "u1", displayName: "张三" }],
        total: 12
      })
    ).toEqual({
      items: [{ userId: "u1", displayName: "张三" }],
      total: 12
    });
    expect(SessionKindSchema.parse("user_dm")).toBe("user_dm");
    expect(
      RpcMethodSchemas["session.create"].params.parse({
        kind: "user_dm",
        peerUserId: "usr_peer_1"
      })
    ).toEqual({
      kind: "user_dm",
      peerUserId: "usr_peer_1"
    });
    expect(
      SessionSummarySchema.parse({
        id: "sess_user_dm_1",
        title: "余记者",
        kind: "user_dm",
        participants: [
          { type: "user", id: "usr_self", name: "我" },
          { type: "user", id: "usr_yu", name: "余记者" }
        ],
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "",
        lastSeq: 1,
        createdAt: "2026-12-05T00:00:00.000Z",
        updatedAt: "2026-12-05T00:00:00.000Z"
      }).kind
    ).toBe("user_dm");
    expect(
      SessionSummarySchema.parse({
        id: "sess_user_dm_ro",
        title: "已停用成员",
        kind: "user_dm",
        participants: [{ type: "user", id: "usr_self", name: "我" }],
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "",
        lastSeq: 2,
        readOnly: true,
        createdAt: "2026-12-05T00:00:00.000Z",
        updatedAt: "2026-12-05T00:00:00.000Z"
      }).readOnly
    ).toBe(true);
    expect(
      RoutineDefinitionSchema.parse({
        id: "rtn_1",
        name: "日报",
        prompt: "总结日报",
        botId: "bot_1",
        targetSessionId: "sess_dm_1",
        enabled: true
      }).botId
    ).toBe("bot_1");
    expect(
      SessionDetailSchema.parse({
        session: {
          id: "sess_1",
          title: "私聊",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "",
          lastSeq: 0,
          createdAt: "2026-12-04T00:00:00.000Z",
          updatedAt: "2026-12-04T00:00:00.000Z"
        },
        events: [],
        todos: [],
        diffs: [],
        artifacts: [],
        tickets: [],
        pendingAttentions: [],
        hasMoreEvents: false
      }).hasMoreEvents
    ).toBe(false);

    expect(classifyLibraryCategoryFromPath("/report.md")).toBe("page");
    expect(classifyLibraryCategoryFromArtifactKind("html")).toBe("page");
    expect(isExcludedLibraryFilePath("/.tracking-harness/bots/b1/MEMORY.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/.tracking-harness/uploads/1730000_spec.txt")).toBe(false);
    expect(isExcludedLibraryFilePath("/.tracking-harness/harness.db")).toBe(true);
    expect(
      isExcludedLibraryFilePath("/.tracking-harness/uploads/../bots/b1/MEMORY.md")
    ).toBe(true);
    expect(isExcludedLibraryFilePath("/work/task1/.tracking-harness/uploads/spec.txt")).toBe(
      true
    );
    expect(isExcludedLibraryFilePath("/memories/MEMORY.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/memories/notes.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/workspace/memories/notes.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/skills/my-skill/SKILL.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/skills/my-skill/references/policy.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/workspace/skills/my-skill/references/policy.md")).toBe(
      true
    );
    expect(isExcludedLibraryFilePath("/.agents/skills/my-skill/SKILL.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/.agents/skills/my-skill/references/guide.md")).toBe(true);
    expect(
      isExcludedLibraryFilePath("/workspace/.agents/skills/my-skill/references/guide.md")
    ).toBe(true);
    expect(isExcludedLibraryFilePath("/work/t1/MEMORY.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/work/t1/MEMORY.md.")).toBe(true);
    expect(isExcludedLibraryFilePath("/memories./notes.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/.tracking-harness./uploads/1730000_spec.txt")).toBe(true);
    expect(isExcludedLibraryFilePath("/work/t1/AGENTS.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/work/t1/CLAUDE.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/work/t1/SKILL.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/work/t1/memory_profile.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/work/t1/cache.sqlite")).toBe(true);
    expect(isExcludedLibraryFilePath("/work/t1/harness.db-wal")).toBe(true);
    expect(isExcludedLibraryFilePath("/work/t1/../../memories/MEMORY.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/work/./report.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/chat-attachments/att_1/../../memories/MEMORY.md")).toBe(
      true
    );
    expect(isExcludedLibraryFilePath("C:/Users/secret.txt")).toBe(true);
    expect(isExcludedLibraryFilePath("/C:/Users/secret.txt")).toBe(true);
    expect(isExcludedLibraryFilePath("")).toBe(true);
    expect(isExcludedLibraryFilePath("/")).toBe(true);
    expect(isExcludedLibraryFilePath("/work/report.md\0")).toBe(true);
    expect(isExcludedLibraryFilePath("/work/t1/report.md")).toBe(false);
    expect(isExcludedLibraryFilePath("/workspace/report.md")).toBe(false);
    expect(isExcludedLibraryFilePath("/chat-attachments/att_123/release-checklist.md")).toBe(
      false
    );

    // #362 协议扩展校验：message.completed.attachments 与 bot.file.produced.ticketId
    const completedEv = HarnessEventSchema.parse({
      type: "message.completed",
      messageId: "msg_ast_362",
      content: "请查看附带报告。",
      attachments: [
        {
          id: "att_362_1",
          kind: "file",
          name: "report.md",
          path: "/work/t1/report.md",
          mimeType: "text/markdown",
          sizeBytes: 256
        }
      ],
      ticketId: "tkt_362"
    });
    expect(completedEv.type === "message.completed" && completedEv.attachments).toHaveLength(1);

    const producedEv = HarnessEventSchema.parse({
      type: "bot.file.produced",
      ticketId: "tkt_362",
      file: {
        fileId: "file_362_1",
        path: "/work/t1/chart.svg",
        name: "chart.svg",
        category: "page",
        botId: "bot_1",
        ticketId: "tkt_362",
        mimeType: "image/svg+xml",
        sizeBytes: 512,
        createdAt: "2026-12-05T00:00:00.000Z"
      }
    });
    expect(producedEv.type === "bot.file.produced" && producedEv.ticketId).toBe("tkt_362");
    expect(producedEv.type === "bot.file.produced" && producedEv.file.ticketId).toBe("tkt_362");

    // #388 终稿与中间文件标记、稳定交付身份收敛（不靠文件名猜测）
    const fileEv = HarnessEventSchema.parse({
      type: "file.produced",
      messageId: "msg_ast_388",
      file: {
        fileId: "file_388_1",
        path: "/tmp-draft.md",
        name: "tmp-draft.md",
        category: "page",
        deliveryRole: "final",
        deliverableId: "deliv_388",
        source: "bot_produced",
        createdAt: "2026-12-06T00:00:00.000Z"
      }
    });
    expect(fileEv.type === "file.produced" && fileEv.file.deliveryRole).toBe("final");

    const scratchArtifact = {
      artifactId: "art_scratch",
      title: "final-report-lookalike",
      kind: "markdown" as const,
      content: "scratch",
      version: 1,
      deliveryRole: "intermediate" as const,
      deliverableId: "deliv_scratch",
      createdAt: "2026-12-06T00:00:00.000Z"
    };
    const v1Final = {
      artifactId: "art_v1",
      title: "tmp-v1",
      kind: "html" as const,
      content: "<h1>v1</h1>",
      version: 1,
      deliveryRole: "final" as const,
      deliverableId: "deliv_board",
      createdAt: "2026-12-06T00:01:00.000Z"
    };
    const v2FinalRenamed = {
      artifactId: "art_v2",
      title: "最终经营看板",
      kind: "html" as const,
      content: "<h1>v2</h1>",
      version: 2,
      deliveryRole: "final" as const,
      deliverableId: "deliv_board",
      createdAt: "2026-12-06T00:02:00.000Z"
    };
    const otherFinal = {
      artifactId: "art_other",
      title: "接口文档",
      kind: "markdown" as const,
      content: "# API",
      version: 1,
      deliveryRole: "final" as const,
      deliverableId: "deliv_api",
      createdAt: "2026-12-06T00:03:00.000Z"
    };

    expect(isFinalArtifact(scratchArtifact)).toBe(false);
    expect(isFinalArtifact(v1Final)).toBe(true);
    expect(
      collapseLatestFinalArtifacts([scratchArtifact, v1Final, v2FinalRenamed, otherFinal]).map(
        (a) => a.artifactId
      )
    ).toEqual(["art_v2", "art_other"]);
    expect(
      filterFinalArtifacts([scratchArtifact, v1Final, v2FinalRenamed, otherFinal]).map(
        (a) => a.artifactId
      )
    ).toEqual(["art_v1", "art_v2", "art_other"]);
    // 若同一 deliverableId 先标 final 后被撤回为 intermediate，应一并收起
    expect(
      collapseLatestFinalArtifacts([
        v1Final,
        { ...v2FinalRenamed, deliveryRole: "intermediate" as const }
      ])
    ).toEqual([]);

    const collapsedFiles = collapseLatestFinalFiles([
      {
        fileId: "f_upload",
        path: "/.tracking-harness/uploads/user-spec.md",
        name: "user-spec.md",
        category: "page" as const,
        deliveryRole: "intermediate" as const,
        source: "user_upload" as const,
        createdAt: "2026-12-06T00:00:00.000Z"
      },
      {
        fileId: "f_scratch",
        path: "/final-lookalike.md",
        name: "final-lookalike.md",
        category: "page" as const,
        deliveryRole: "intermediate" as const,
        deliverableId: "deliv_tmp",
        source: "bot_produced" as const,
        createdAt: "2026-12-06T00:01:00.000Z"
      },
      {
        fileId: "f_v1",
        path: "/tmp-draft.md",
        name: "tmp-draft.md",
        category: "page" as const,
        deliveryRole: "final" as const,
        deliverableId: "deliv_doc",
        source: "bot_produced" as const,
        createdAt: "2026-12-06T00:02:00.000Z"
      },
      {
        fileId: "f_v2",
        path: "/q4-final.md",
        name: "q4-final.md",
        category: "page" as const,
        deliveryRole: "final" as const,
        deliverableId: "deliv_doc",
        source: "bot_produced" as const,
        createdAt: "2026-12-06T00:03:00.000Z"
      },
      {
        fileId: "f_other",
        path: "/metrics.csv",
        name: "metrics.csv",
        category: "file" as const,
        deliveryRole: "final" as const,
        deliverableId: "deliv_csv",
        source: "bot_produced" as const,
        createdAt: "2026-12-06T00:04:00.000Z"
      }
    ]);
    expect(isFinalProducedFile({ deliveryRole: "intermediate", source: "user_upload" })).toBe(true);
    expect(isFinalProducedFile({ deliveryRole: "intermediate", source: "bot_produced" })).toBe(false);
    expect(collapsedFiles.map((f) => f.fileId)).toEqual(["f_upload", "f_v2", "f_other"]);
  });

  it("rejects removed shareScope and sharedUserIds fields in bot.update params (#423)", () => {
    const valid = RpcMethodSchemas["bot.update"].params.safeParse({
      botId: "bot_1",
      name: "研发助手",
      allowOwnerConnections: true
    });
    expect(valid.success).toBe(true);

    const withShareScope = RpcMethodSchemas["bot.update"].params.safeParse({
      botId: "bot_1",
      shareScope: "org"
    });
    expect(withShareScope.success).toBe(false);

    const withSharedUsers = RpcMethodSchemas["bot.update"].params.safeParse({
      botId: "bot_1",
      sharedUserIds: ["usr_2"]
    });
    expect(withSharedUsers.success).toBe(false);
  });

  it("parses group @所有人 / @all mentions with Chinese boundary, email isolation, and literal All precedence", () => {
    const members = ["张三", "助手", "助手二", "company"];

    expect([...extractMentionedNames("@所有人 请同步一下进度", members)]).toEqual([MENTION_ALL_NAME]);
    expect([...extractMentionedNames("@所有人请看一下这份文档", members)]).toEqual([MENTION_ALL_NAME]);
    expect([...extractMentionedNames("@all 请核对今天发布清单", members)]).toEqual([MENTION_ALL_NAME]);
    expect([...extractMentionedNames("@ALL请看下", members)]).toEqual([MENTION_ALL_NAME]);
    expect([...extractMentionedNames("@all_bot @allow 不算全员", members)]).toEqual([]);
    expect([...extractMentionedNames("联系邮箱 ops@company.com 或 dev@all.com", members)]).toEqual([]);
    expect([...extractMentionedNames("请问@助手二 怎么看", members)]).toEqual(["助手二"]);
    expect([...extractMentionedNames("@所有人 尤其是 @助手 请优先看", members)].sort()).toEqual(
      ["助手", MENTION_ALL_NAME].sort()
    );

    // 若群内存在名为 All 的真实成员，@all 命中该成员而不误归一化为「所有人」
    expect([...extractMentionedNames("@All 请看下", ["All", "张三"])]).toEqual(["all"]);
    expect([...extractMentionedNames("@所有人 请看下", ["All", "张三"])]).toEqual([MENTION_ALL_NAME]);

    // 若群内存在更长前缀成员「所有人员」，按长度降序优先命中成员名而不误触发「所有人」
    expect([...extractMentionedNames("@所有人员 请确认", ["所有人员", "张三"])]).toEqual(["所有人员"]);

    // Issue #676：中文顿号、连续 @、波浪号、右书名号/引号等中文边界符均可正确拆分多个点名成员
    expect([...extractMentionedNames("@张三、@李四 请看", ["张三", "李四", "助手"])].sort()).toEqual(
      ["张三", "李四"].sort()
    );
    expect([...extractMentionedNames("@张三、李四 请看", ["张三", "李四", "助手"])]).toEqual(["张三"]);
    expect([...extractMentionedNames("@张三@李四 请看", ["张三", "李四", "助手"])].sort()).toEqual(
      ["张三", "李四"].sort()
    );
    expect([...extractMentionedNames("@张三～请核对，还有「@李四」也看一下", ["张三", "李四"])].sort()).toEqual(
      ["张三", "李四"].sort()
    );
  });
});
