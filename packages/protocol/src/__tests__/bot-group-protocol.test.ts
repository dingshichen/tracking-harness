import { describe, expect, it } from "vitest";
import {
  ActiveBotRoutineSummarySchema,
  BotAvatarInputSchema,
  BotAvatarSchema,
  BotAvatarUploadResponseSchema,
  BotDecisionCardSchema,
  BotDetailSchema,
  DEFAULT_BOT_AVATAR,
  HarnessEventSchema,
  InternalBotAbortRequestSchema,
  InternalBotAbortResponseSchema,
  InternalBotInvokeRequestSchema,
  InternalBotInvokeResponseSchema,
  MessageSenderSchema,
  OrgDirectoryMemberSchema,
  OrganizationSummarySchema,
  RoutineDefinitionSchema,
  RpcMethodSchemas,
  SessionBotProfileSchema,
  SessionDetailSchema,
  SessionLibraryFileRecordSchema,
  SessionParticipantSchema,
  SessionSummarySchema,
  classifyLibraryCategoryFromArtifactKind,
  classifyLibraryCategoryFromPath,
  isExcludedLibraryFilePath
} from "../index.js";

/**
 * 云端 Bot、群聊会话、非阻塞拍板短卡片与例行任务扩展协议契约测试。
 * @author ding.shichen
 */
describe("cloud bot & group chat protocol contracts", () => {
  it("keeps SessionSummarySchema backward compatible while supporting bot_dm and group kinds", () => {
    const legacy = SessionSummarySchema.parse({
      id: "sess_legacy",
      title: "普通会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 3,
      createdAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-02T10:05:00.000Z"
    });
    expect(legacy.kind).toBeUndefined();

    const group = SessionSummarySchema.parse({
      id: "sess_grp_1",
      title: "产品发布群",
      kind: "group",
      lastMessagePreview: "周报助手：本周发布计划已汇总",
      participants: [
        { type: "user", id: "usr_1", name: "张三" },
        { type: "bot", id: "bot_1", name: "周报助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 8,
      createdAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-02T10:08:00.000Z"
    });
    expect(group.kind).toBe("group");
    expect(group.participants).toHaveLength(2);
    expect(group.lastMessagePreview).toContain("周报助手");
  });

  it("validates BotDetailSchema, BotDecisionCardSchema, and OrgDirectoryMemberSchema", () => {
    const bot = BotDetailSchema.parse({
      id: "bot_1",
      name: "值班助手",
      dmSessionId: "sess_dm_1",
      instructions: "负责跟进每日告警与构建结果。",
      memoryContent: "- 默认只汇报失败构建",
      createdAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-02T10:00:00.000Z"
    });
    expect(bot.name).toBe("值班助手");

    const card = BotDecisionCardSchema.parse({
      decisionId: "dec_1",
      sessionId: "sess_grp_1",
      botId: "bot_1",
      botName: "值班助手",
      invocationId: "inv_1",
      recipientUserId: "usr_1",
      actionSummary: "执行回滚发布脚本",
      consequence: "线上服务将回退至上一稳定版本",
      status: "pending",
      createdAt: "2026-12-02T10:10:00.000Z"
    });
    expect(card.recipientUserId).toBe("usr_1");

    const member = OrgDirectoryMemberSchema.parse({
      userId: "usr_2",
      displayName: "李四"
    });
    expect(member.displayName).toBe("李四");

    const memberWithAvatar = OrgDirectoryMemberSchema.parse({
      userId: "usr_3",
      displayName: "王五",
      avatar: { kind: "preset", presetId: "compass", color: "ocean" }
    });
    expect(memberWithAvatar.avatar?.kind).toBe("preset");
  });

  it("supports one-shot follow-up fields on RoutineDefinitionSchema and bot RPC schemas", () => {
    const oneShotRoutine = RoutineDefinitionSchema.parse({
      id: "rtn_follow_1",
      name: "30分钟后跟进构建",
      prompt: "检查流水线是否通过，无异常保持安静",
      runAt: "2026-12-02T12:00:00.000Z",
      oneShot: true,
      botId: "bot_1",
      targetSessionId: "sess_dm_1",
      enabled: true
    });
    expect(oneShotRoutine.oneShot).toBe(true);
    expect(oneShotRoutine.botId).toBe("bot_1");

    const createBotParams = RpcMethodSchemas["bot.create"].params.parse({
      name: "周报助手",
      instructions: "每周五汇总团队进展"
    });
    expect(createBotParams.name).toBe("周报助手");

    const resolveDecisionParams = RpcMethodSchemas["session.resolveBotDecision"].params.parse({
      sessionId: "sess_dm_1",
      decisionId: "dec_1",
      resolution: "approved"
    });
    expect(resolveDecisionParams.resolution).toBe("approved");

    const decisionEvent = HarnessEventSchema.parse({
      type: "bot.decision.requested",
      decision: {
        decisionId: "dec_2",
        sessionId: "sess_dm_1",
        botId: "bot_1",
        botName: "周报助手",
        invocationId: "inv_2",
        recipientUserId: "usr_1",
        actionSummary: "发送周报汇总",
        consequence: "全组成员将收到本周汇总消息",
        status: "pending",
        createdAt: "2026-12-02T10:15:00.000Z"
      }
    });
    expect(decisionEvent.type).toBe("bot.decision.requested");

    expect("bot.draftFromSession" in RpcMethodSchemas).toBe(false);

    const activityEvent = HarnessEventSchema.parse({
      type: "bot.activity",
      botId: "bot_1",
      botName: "周报助手",
      invocationId: "inv_2",
      state: "working"
    });
    expect(activityEvent.type).toBe("bot.activity");

    const onboardingReq = InternalBotInvokeRequestSchema.parse({
      invocationId: "inv_onboard_1",
      sessionId: "sess_dm_1",
      sessionKind: "bot_dm",
      botId: "bot_1",
      botName: "周报助手",
      instructions: "每天整理工作周报",
      triggerKind: "onboarding"
    });
    expect(onboardingReq.triggerKind).toBe("onboarding");
    expect(onboardingReq.activeRoutines).toBeUndefined();

    const activeSummary = ActiveBotRoutineSummarySchema.parse({
      id: "rtn_1",
      name: "每日 9:00 例行检查",
      prompt: "检查构建状态",
      scheduleCron: "0 9 * * *",
      oneShot: false
    });
    expect(activeSummary.id).toBe("rtn_1");

    const cancelReq = InternalBotInvokeRequestSchema.parse({
      invocationId: "inv_cancel_1",
      sessionId: "sess_dm_1",
      sessionKind: "bot_dm",
      botId: "bot_1",
      botName: "周报助手",
      triggerKind: "message",
      incomingText: "不用跟进了",
      activeRoutines: [activeSummary]
    });
    expect(cancelReq.activeRoutines).toHaveLength(1);

    const legacyResp = InternalBotInvokeResponseSchema.parse({
      status: "completed",
      replyContent: "收到"
    });
    expect(legacyResp.cancelledRoutineIds).toBeUndefined();

    const cancelResp = InternalBotInvokeResponseSchema.parse({
      status: "completed",
      replyContent: "好的，已取消。",
      cancelledRoutineIds: ["rtn_1"]
    });
    expect(cancelResp.cancelledRoutineIds).toEqual(["rtn_1"]);

    const orgWithBotModel = OrganizationSummarySchema.parse({
      id: "org_1",
      slug: "acme",
      name: "Acme",
      status: "active",
      defaultPermissionMode: "auto",
      allowedPermissionModes: ["auto"],
      maxRunningSessionSpaces: 5,
      maxRetainedSessionSpaces: 10,
      sessionSpaceRetentionDays: 30,
      sandboxImage: "img:latest",
      systemInstructionsPrefix: "",
      botModelId: "model_bot_1",
      botReasoningEffort: "max",
      createdAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-02T10:00:00.000Z"
    });
    expect(orgWithBotModel.botModelId).toBe("model_bot_1");
    expect(orgWithBotModel.botReasoningEffort).toBe("max");

    const abortParams = RpcMethodSchemas["session.abort"].params.parse({
      sessionId: "sess_grp_1",
      botId: "bot_1",
      invocationId: "inv_9"
    });
    expect(abortParams.botId).toBe("bot_1");
    const abortRes = RpcMethodSchemas["session.abort"].result.parse({
      aborted: true,
      abortedBotIds: ["bot_1"]
    });
    expect(abortRes.abortedBotIds).toEqual(["bot_1"]);

    const abortNotice = HarnessEventSchema.parse({
      type: "bot.notice",
      noticeId: "ntc_abort_1",
      botId: "bot_1",
      botName: "周报助手",
      content: "未能确认停止当前任务，已拦截本次结果送回。",
      reason: "abort_failed"
    });
    expect(abortNotice.type).toBe("bot.notice");

    const internalAbortReq = InternalBotAbortRequestSchema.parse({
      invocationId: "inv_9",
      sessionId: "sess_grp_1",
      botId: "bot_1"
    });
    expect(internalAbortReq.invocationId).toBe("inv_9");
    expect(() => InternalBotAbortRequestSchema.parse({})).toThrow();

    const internalAbortRes = InternalBotAbortResponseSchema.parse({
      aborted: true,
      abortedInvocationIds: ["inv_9"]
    });
    expect(internalAbortRes.aborted).toBe(true);

    const abortedInvokeRes = InternalBotInvokeResponseSchema.parse({
      status: "aborted"
    });
    expect(abortedInvokeRes.status).toBe("aborted");
  });

  it("validates BotAvatar schemas, optional avatar in bot.create/update, and lightweight participant/sender fields (#281)", () => {
    const presetAvatar = BotAvatarSchema.parse(DEFAULT_BOT_AVATAR);
    expect(presetAvatar).toEqual({
      kind: "preset",
      presetId: "spark",
      color: "terracotta"
    });

    const uploadAvatar = BotAvatarSchema.parse({
      kind: "upload",
      avatarId: "avt_1234567890",
      url: "/api/bot-avatars/avt_1234567890"
    });
    expect(uploadAvatar.kind).toBe("upload");

    // 传入带 url 的完整 BotAvatar 给 BotAvatarInputSchema 也能安全剥离 url 并校验通过
    const uploadInput = BotAvatarInputSchema.parse(uploadAvatar);
    expect(uploadInput).toEqual({ kind: "upload", avatarId: "avt_1234567890" });

    expect(() =>
      BotAvatarSchema.parse({ kind: "preset", presetId: "unknown_icon", color: "terracotta" })
    ).toThrow();
    expect(() =>
      BotAvatarSchema.parse({ kind: "preset", presetId: "bot", color: "neon_pink" })
    ).toThrow();

    const uploadResp = BotAvatarUploadResponseSchema.parse({
      avatarId: "avt_1234567890",
      url: "/api/bot-avatars/avt_1234567890",
      mimeType: "image/png",
      byteSize: 128
    });
    expect(uploadResp.mimeType).toBe("image/png");

    // bot.create 省略 avatar 时正常通过，携带预置或上传头像时保留 avatar
    const createWithoutAvatar = RpcMethodSchemas["bot.create"].params.parse({
      name: "默认头像助手",
      instructions: "处理常规事务"
    });
    expect(createWithoutAvatar.avatar).toBeUndefined();

    const createWithPreset = RpcMethodSchemas["bot.create"].params.parse({
      name: "航海助手",
      instructions: "汇总每日船期",
      avatar: { kind: "preset", presetId: "compass", color: "ocean" }
    });
    expect(createWithPreset.avatar).toEqual({
      kind: "preset",
      presetId: "compass",
      color: "ocean"
    });

    const updateWithUpload = RpcMethodSchemas["bot.update"].params.parse({
      botId: "bot_1",
      name: "新名字",
      avatar: { kind: "upload", avatarId: "avt_abc12345", url: "/api/bot-avatars/avt_abc12345" }
    });
    expect(updateWithUpload.avatar).toEqual({ kind: "upload", avatarId: "avt_abc12345" });

    const participant = SessionParticipantSchema.parse({
      type: "bot",
      id: "bot_1",
      name: "航海助手",
      avatar: uploadAvatar
    });
    expect(participant.avatar).toEqual(uploadAvatar);

    const sender = MessageSenderSchema.parse({
      kind: "bot",
      id: "bot_1",
      name: "航海助手",
      avatar: presetAvatar
    });
    expect(sender.avatar).toEqual(presetAvatar);
  });

  it("validates Bot/group library records, SessionBotProfile, bot.file.produced events, and exclusion filters (#287)", () => {
    const profile = SessionBotProfileSchema.parse({
      id: "bot_1",
      name: "周报助手",
      instructions: "汇总每周重点进展"
    });
    expect(profile.instructions).toBe("汇总每周重点进展");

    const fileRec = SessionLibraryFileRecordSchema.parse({
      fileId: "file_1",
      path: "/reports/weekly.md",
      name: "weekly.md",
      category: "page",
      botId: "bot_1",
      mimeType: "text/markdown",
      sizeBytes: 256,
      createdAt: "2026-12-03T10:00:00.000Z"
    });
    expect(fileRec.category).toBe("page");

    const fileEvt = HarnessEventSchema.parse({
      type: "bot.file.produced",
      file: fileRec
    });
    expect(fileEvt.type).toBe("bot.file.produced");

    const detail = SessionDetailSchema.parse({
      session: {
        id: "sess_dm_1",
        title: "周报助手",
        kind: "bot_dm",
        botId: "bot_1",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "",
        lastSeq: 1,
        createdAt: "2026-12-03T10:00:00.000Z",
        updatedAt: "2026-12-03T10:00:00.000Z"
      },
      events: [],
      todos: [],
      diffs: [],
      artifacts: [],
      botProfile: profile,
      libraryFiles: [fileRec]
    });
    expect(detail.botProfile?.instructions).toBe("汇总每周重点进展");
    expect(detail.libraryFiles).toHaveLength(1);

    const invokeRes = InternalBotInvokeResponseSchema.parse({
      status: "completed",
      replyContent: "已完成",
      artifacts: [
        {
          artifactId: "art_1",
          title: "版本看板",
          kind: "html",
          content: "<h1>OK</h1>",
          version: 1,
          createdAt: "2026-12-03T10:00:00.000Z"
        }
      ],
      producedFiles: [fileRec]
    });
    expect(invokeRes.artifacts).toHaveLength(1);
    expect(invokeRes.producedFiles).toHaveLength(1);

    // 严格排除记忆文件、指令文件、内部目录及穿越路径
    expect(isExcludedLibraryFilePath("/.tracking-harness/bots/bot_1/MEMORY.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/.tracking-harness/bots/bot_1/MEMORY_user_1.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/.tracking-harness/bots/bot_1/AGENTS.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/memories/MEMORY.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/skills/demo/SKILL.md")).toBe(true);
    expect(isExcludedLibraryFilePath("/MEMORY_group_1.md")).toBe(true);
    expect(isExcludedLibraryFilePath("../etc/passwd")).toBe(true);

    expect(isExcludedLibraryFilePath("/reports/weekly.md")).toBe(false);
    expect(isExcludedLibraryFilePath("/dashboard.html")).toBe(false);
    expect(isExcludedLibraryFilePath("/app.tsx")).toBe(false);
    expect(isExcludedLibraryFilePath("/data.json")).toBe(false);

    expect(classifyLibraryCategoryFromPath("/dashboard.html")).toBe("page");
    expect(classifyLibraryCategoryFromPath("/weekly.md")).toBe("page");
    expect(classifyLibraryCategoryFromPath("/widget.tsx")).toBe("app");
    expect(classifyLibraryCategoryFromPath("/report.json")).toBe("file");
    expect(classifyLibraryCategoryFromArtifactKind("html")).toBe("page");
    expect(classifyLibraryCategoryFromArtifactKind("react")).toBe("app");
    expect(classifyLibraryCategoryFromArtifactKind("code")).toBe("file");
  });
});
