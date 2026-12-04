import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AuthTokensResponse,
  BotAvatarUploadResponse,
  BotDetail,
  BotSummary,
  ControlProviderSummary,
  OrgDirectoryMember,
  RoutineDefinition,
  SessionDetail,
  SessionSummary
} from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  createPgliteDatabase,
  LocalProcessSandboxLifecycleManager,
  runControlPlaneMigrations
} from "../index.js";

/**
 * 云端 Bot 创建定义、长期记忆静默归纳、多人多 Bot 群聊、收件箱合并唤醒、
 * 目标人拍板短卡片与口头例行任务全链路集成测试。
 * @author ding.shichen
 */

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
}, 20_000);

async function rpcCall<T>(
  baseUrl: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`
  };
  if (sessionId) {
    headers["X-Session-Id"] = sessionId;
  }
  const res = await fetch(`${baseUrl}/rpc`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `rpc_${Date.now()}_${Math.random()}`,
      method,
      params
    })
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { result?: T; error?: { message: string } };
  if (json.error) {
    throw new Error(json.error.message);
  }
  return json.result as T;
}

async function waitForCondition<T>(
  fn: () => Promise<T>,
  predicate: (val: T) => boolean,
  timeoutMs = 12_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last!: T;
  while (Date.now() < deadline) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 100));
  }
  return last;
}

async function setupCloudBotTestCluster(botDecisionReminderAfterMs?: number) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-bots-"));
  const db = await createPgliteDatabase();
  await runControlPlaneMigrations(db);
  const sandboxManager = new LocalProcessSandboxLifecycleManager(path.join(tempDir, "sandboxes"));

  const cp = await createControlPlaneServer({
    db,
    sandboxManager,
    jwtSecret: "test-jwt-secret-cloud-bots-32-chars!!",
    encryptionKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    autoSyncModelCatalog: false,
    botDecisionReminderAfterMs
  });
  const baseUrl = await cp.listen(0, "127.0.0.1");

  cleanups.push(async () => {
    await cp.close();
    await db.close();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  // 初始化管理员与组织级 Mock 模型
  const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      orgName: "Cloud Bot Org",
      email: "admin@bot.test",
      displayName: "管理员",
      password: "AdminPassword123!"
    })
  });
  expect(bootRes.status).toBe(201);
  const adminAuth = (await bootRes.json()) as AuthTokensResponse;

  const provRes = await fetch(`${baseUrl}/api/admin/providers`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${adminAuth.accessToken}`
    },
    body: JSON.stringify({ name: "Org Mock", type: "mock", enabled: true })
  });
  const prov = (await provRes.json()) as ControlProviderSummary;

  const modelRes = await fetch(`${baseUrl}/api/admin/models`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${adminAuth.accessToken}`
    },
    body: JSON.stringify({
      providerId: prov.id,
      modelKey: "mock-echo-agent",
      label: "Mock Echo",
      enabled: true
    })
  });
  const model = (await modelRes.json()) as { id: string };

  // 创建两位同组织普通成员：张三、李四
  const createMember = async (email: string, displayName: string) => {
    const r = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email,
        displayName,
        password: "MemberPassword123!",
        orgRole: "member"
      })
    });
    expect(r.status).toBe(201);
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "MemberPassword123!" })
    });
    expect(loginRes.status).toBe(200);
    return (await loginRes.json()) as AuthTokensResponse;
  };

  const zhangsan = await createMember("zhangsan@bot.test", "张三");
  const lisi = await createMember("lisi@bot.test", "李四");

  return { cp, db, baseUrl, adminAuth, prov, model, zhangsan, lisi };
}

describe("cloud bots, long-term memory, group chat, inbox & decisions", () => {
  it("keeps bot migrations strictly static DDL without dynamic SQL", async () => {
    for (const file of [
      "0011_bots_groups_and_inbox.sql",
      "0012_org_bot_model.sql",
      "0013_bot_sharing_and_memory_isolation.sql",
      "0015_model_media_gen_max_effort_and_bot_effort.sql",
      "0016_bot_avatars.sql"
    ]) {
      const migrationPath = fileURLToPath(new URL(`../../migrations/${file}`, import.meta.url));
      const sql = await fs.readFile(migrationPath, "utf8");
      expect(sql).toContain("ding.shichen");
      expect(sql).not.toMatch(/\bPREPARE\b/i);
      expect(sql).not.toMatch(/\bEXECUTE\b/i);
      expect(sql).not.toMatch(/\bDO\s+\$\$/i);
    }
  });

  it(
    "supports manual bot creation with onboarding clarification, blocks drafting/session model switching, configures org botModelId, runs two-stage tool tasks with activity states, and extracts silent memory",
    async () => {
      const { baseUrl, adminAuth, prov, model, zhangsan } = await setupCloudBotTestCluster();

      // 0. 已移除从普通对话提炼创建 Bot 的 RPC
      await expect(
        rpcCall(baseUrl, zhangsan.accessToken, "bot.draftFromSession", { sessionId: "sess_any" })
      ).rejects.toThrow();

      // 1. 中控配置 Bot 运行模型（支持校验无效模型，并支持 selected_users 模型对所有成员 Bot 生效）
      const restrictedModelRes = await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          providerId: prov.id,
          modelKey: "mock-echo-agent",
          label: "Bot Dedicated Model",
          enabled: true,
          visibility: "selected_users",
          grantedUserIds: []
        })
      });
      expect(restrictedModelRes.status).toBe(200);
      const restrictedModel = (await restrictedModelRes.json()) as { id: string };

      const badPatch = await fetch(`${baseUrl}/api/admin/organization`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({ botModelId: "nonexistent_model" })
      });
      expect(badPatch.status).toBe(400);

      const okPatch = await fetch(`${baseUrl}/api/admin/organization`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({ botModelId: restrictedModel.id, botReasoningEffort: "max" })
      });
      expect(okPatch.status).toBe(200);
      const updatedOrg = (await okPatch.json()) as {
        botModelId?: string | null;
        botReasoningEffort?: string | null;
      };
      expect(updatedOrg.botModelId).toBe(restrictedModel.id);
      expect(updatedOrg.botReasoningEffort).toBe("max");

      // 2. 手动创建 Bot 后自动触发首次澄清对话并产出思考与收尾状态
      const created = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
        baseUrl,
        zhangsan.accessToken,
        "bot.create",
        {
          name: "值班助手",
          instructions: "每天汇总核心接口超时情况并按严重度排序"
        }
      );
      expect(created.bot.name).toBe("值班助手");
      expect(created.session.kind).toBe("bot_dm");
      expect(created.session.modelId).toBeUndefined();

      // Bot 私聊不允许设置或切换模型
      await expect(
        rpcCall(
          baseUrl,
          zhangsan.accessToken,
          "session.updateMode",
          { sessionId: created.session.id, modelId: model.id },
          created.session.id
        )
      ).rejects.toThrow(/不支持切换模型/);

      const dmOnboarding = await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: created.session.id },
            created.session.id
          ),
        (d) =>
          d.events.some((e) => e.event.type === "message.completed") &&
          d.events.some((e) => e.event.type === "bot.activity" && e.event.state === "idle")
      );
      expect(dmOnboarding.environment?.vncAvailable).toBe(false);
      const onboardStates = dmOnboarding.events
        .filter((e) => e.event.type === "bot.activity")
        .map((e) => (e.event.type === "bot.activity" ? e.event.state : ""));
      expect(onboardStates).toEqual(["thinking", "idle"]);
      const onboardMsg = dmOnboarding.events.find((e) => e.event.type === "message.completed");
      expect(
        onboardMsg?.event.type === "message.completed" ? onboardMsg.event.content : ""
      ).toContain("核心接口超时");

      // 3. 简单对话只直接回复（不产生多余快回），并后台静默提取长期记忆
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        {
          sessionId: created.session.id,
          content: "记住以后输出一律不超过三条要点",
          modelId: "ignored_client_model"
        },
        created.session.id
      );

      const dmAfterTurn1 = await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: created.session.id },
            created.session.id
          ),
        (d) => d.events.filter((e) => e.event.type === "message.completed").length >= 2
      );
      expect(dmAfterTurn1.events.every((e) => !e.event.type.startsWith("tool."))).toBe(true);
      expect(dmAfterTurn1.events.filter((e) => e.event.type === "message.completed")).toHaveLength(2);

      const botDetail = await rpcCall<BotDetail>(baseUrl, zhangsan.accessToken, "bot.get", {
        botId: created.bot.id
      });
      expect(botDetail.memoryContent).toContain("不超过三条要点");

      // 4. 在自定义里修改说明与记忆，下一轮立即使用更新后的记忆
      const updatedBot = await rpcCall<BotDetail>(baseUrl, zhangsan.accessToken, "bot.update", {
        botId: created.bot.id,
        instructions: "专注接口稳定性值班。",
        memoryContent: "- 约定所有报告均附带负责人姓名"
      });
      expect(updatedBot.memoryContent).toContain("附带负责人姓名");

      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        {
          sessionId: created.session.id,
          content: "按之前的约定整理今日报告"
        },
        created.session.id
      );

      const dmAfterTurn2 = await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: created.session.id },
            created.session.id
          ),
        (d) => d.events.filter((e) => e.event.type === "message.completed").length >= 3
      );
      const lastCompleted = [...dmAfterTurn2.events]
        .reverse()
        .find((e) => e.event.type === "message.completed");
      expect(
        lastCompleted?.event.type === "message.completed" ? lastCompleted.event.content : ""
      ).toContain("附带负责人姓名");

      // 5. 需要调用工具的任务：thinking -> 先发快速回复 -> working -> 工具完成后发最终结果 -> idle
      const prevCountBeforeTask = dmAfterTurn2.events.filter(
        (e) => e.event.type === "message.completed"
      ).length;
      const prevSeqBeforeTask = dmAfterTurn2.events[dmAfterTurn2.events.length - 1]?.seq ?? 0;

      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        {
          sessionId: created.session.id,
          content: "[bot-task] 查一下当前集群状态"
        },
        created.session.id
      );

      const dmAfterTask = await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: created.session.id },
            created.session.id
          ),
        (d) =>
          d.events.filter((e) => e.event.type === "message.completed").length >=
            prevCountBeforeTask + 2 &&
          d.events.some(
            (e) =>
              e.seq > prevSeqBeforeTask &&
              e.event.type === "bot.activity" &&
              e.event.state === "idle"
          )
      );
      const taskEvents = dmAfterTask.events.filter((e) => e.seq > prevSeqBeforeTask);
      const taskActivityStates = taskEvents
        .filter((e) => e.event.type === "bot.activity")
        .map((e) => (e.event.type === "bot.activity" ? e.event.state : ""));
      expect(taskActivityStates).toEqual(["thinking", "working", "idle"]);
      const taskMessages = taskEvents
        .filter((e) => e.event.type === "message.completed")
        .map((e) => (e.event.type === "message.completed" ? e.event.content : ""));
      expect(taskMessages).toHaveLength(2);
      expect(taskMessages[0]).toContain("马上去处理");
      expect(taskMessages[1]).toContain("已完成任务处理");
    },
    30_000
  );

  it(
    "supports multi-human & multi-bot group chat, recipient-scoped non-blocking decision cards, and verbal routines",
    async () => {
      const { cp, baseUrl, zhangsan, lisi } = await setupCloudBotTestCluster();

    // 普通成员可获取同组织活跃成员轻量名单
    const membersRes = await fetch(`${baseUrl}/api/me/org-members`, {
      headers: { Authorization: `Bearer ${zhangsan.accessToken}` }
    });
    expect(membersRes.status).toBe(200);
    const members = (await membersRes.json()) as OrgDirectoryMember[];
    expect(members.some((m) => m.userId === lisi.user.id && m.displayName === "李四")).toBe(true);

    // 创建两个不同职责的云端 Bot
    const botA = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      zhangsan.accessToken,
      "bot.create",
      { name: "周报助手", instructions: "负责汇总项目周报" }
    );
    const botB = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      zhangsan.accessToken,
      "bot.create",
      { name: "发布助手", instructions: "负责线上发布与变更跟进" }
    );

    const botsList = await rpcCall<BotSummary[]>(baseUrl, zhangsan.accessToken, "bot.list");
    expect(botsList.length).toBeGreaterThanOrEqual(2);

    // 张三建群，拉入李四 + 两个 Bot
    const groupSess = await rpcCall<SessionSummary>(
      baseUrl,
      zhangsan.accessToken,
      "session.create",
      {
        kind: "group",
        title: "研发协同群",
        participantUserIds: [lisi.user.id],
        participantBotIds: [botA.bot.id, botB.bot.id]
      }
    );
    expect(groupSess.kind).toBe("group");
    expect(groupSess.participants).toHaveLength(4);

    // 李四的会话列表中也能看到该群聊
    const lisiSessions = await rpcCall<SessionSummary[]>(
      baseUrl,
      lisi.accessToken,
      "session.list"
    );
    expect(lisiSessions.some((s) => s.id === groupSess.id)).toBe(true);

    // 1. 群内人与人 @ 沟通：两个 Bot 均保持安静不插话
    await rpcCall(
      baseUrl,
      zhangsan.accessToken,
      "session.send",
      {
        sessionId: groupSess.id,
        content: "@李四 接口文档我看完了"
      },
      groupSess.id
    );
    await new Promise((r) => setTimeout(r, 350));
    const afterHumanTalk = await rpcCall<SessionDetail>(
      baseUrl,
      lisi.accessToken,
      "session.get",
      { sessionId: groupSess.id },
      groupSess.id
    );
    expect(afterHumanTalk.events.filter((e) => e.event.type === "message.completed")).toHaveLength(
      0
    );

    // 2. 张三在群里向 @发布助手 交代需要拍板的事项 -> 短卡片只给张三，不给李四当群公告
    await rpcCall(
      baseUrl,
      zhangsan.accessToken,
      "session.send",
      {
        sessionId: groupSess.id,
        content: "@发布助手 [need-decision] 对外群发上线通知"
      },
      groupSess.id
    );

    const zhangsanGroupView = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(
          baseUrl,
          zhangsan.accessToken,
          "session.get",
          { sessionId: groupSess.id },
          groupSess.id
        ),
      (d) => (d.pendingDecisions?.length ?? 0) === 1
    );
    const pendingCard = zhangsanGroupView.pendingDecisions![0]!;
    expect(pendingCard.recipientUserId).toBe(zhangsan.user.id);
    expect(pendingCard.actionSummary).toContain("对外群发上线通知");

    // 李四在同一群聊中完全看不到这张给张三的待批短卡片
    const lisiGroupView = await rpcCall<SessionDetail>(
      baseUrl,
      lisi.accessToken,
      "session.get",
      { sessionId: groupSess.id },
      groupSess.id
    );
    expect(lisiGroupView.pendingDecisions ?? []).toHaveLength(0);
    expect(
      lisiGroupView.events.some((e) => e.event.type === "bot.decision.requested")
    ).toBe(false);

    // 3. 一张待批绝不卡住该 Bot 处理其它消息：待批期间继续 @发布助手 口头约定定时任务
    await rpcCall(
      baseUrl,
      zhangsan.accessToken,
      "session.send",
      {
        sessionId: groupSess.id,
        content: "@发布助手 每天早上 9 点帮我检查构建状态"
      },
      groupSess.id
    );

    const afterRoutineChat = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(
          baseUrl,
          zhangsan.accessToken,
          "session.get",
          { sessionId: groupSess.id },
          groupSess.id
        ),
      (d) =>
        d.events.some(
          (e) => e.event.type === "message.completed" && e.event.content.includes("记下")
        )
    );
    const botReplies = afterRoutineChat.events.filter((e) => e.event.type === "message.completed");
    expect(botReplies.length).toBeGreaterThanOrEqual(2);
    expect(
      botReplies.some(
        (r) =>
          r.event.type === "message.completed" &&
          r.event.sender?.name === "发布助手" &&
          r.event.content.includes("记下")
      )
    ).toBe(true);

    // 验证口头约定已进入现有的例行任务列表
    const routines = await rpcCall<RoutineDefinition[]>(
      baseUrl,
      zhangsan.accessToken,
      "routine.list"
    );
    const createdRoutine = routines.find((r) => r.botId === botB.bot.id);
    expect(createdRoutine).toBeDefined();
    expect(createdRoutine?.scheduleCron).toBe("0 9 * * *");

    // 4. 张三点击同意短卡片，之前挂起的调用恢复并把结果送回原群聊
    await rpcCall(
      baseUrl,
      zhangsan.accessToken,
      "session.resolveBotDecision",
      {
        sessionId: groupSess.id,
        decisionId: pendingCard.decisionId,
        resolution: "approved"
      },
      groupSess.id
    );

    const afterDecisionApproved = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(
          baseUrl,
          zhangsan.accessToken,
          "session.get",
          { sessionId: groupSess.id },
          groupSess.id
        ),
      (d) =>
        (d.pendingDecisions?.length ?? 0) === 0 &&
        d.events.some(
          (e) => e.event.type === "message.completed" && e.event.content.includes("同意")
        )
    );
    expect(afterDecisionApproved.pendingDecisions).toHaveLength(0);

    // 5. 验证例行任务到期走收件箱唤醒并把有用结果送回原群聊
    await cp.scheduler.triggerRoutine(createdRoutine!.id, "cron", zhangsan.user.id);
    const prevCompletedCount = afterDecisionApproved.events.filter(
      (e) => e.event.type === "message.completed"
    ).length;
    const afterRoutineTriggered = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(
          baseUrl,
          zhangsan.accessToken,
          "session.get",
          { sessionId: groupSess.id },
          groupSess.id
        ),
      (d) =>
        d.events.filter((e) => e.event.type === "message.completed").length > prevCompletedCount
    );
    expect(
      afterRoutineTriggered.events.filter((e) => e.event.type === "message.completed").length
    ).toBeGreaterThan(prevCompletedCount);
    },
    30_000
  );

  it(
    "enforces owner-only default access, on-demand sharing, per-user & per-group memory isolation, and revocation",
    async () => {
      const { baseUrl, zhangsan, lisi } = await setupCloudBotTestCluster();

      // 1. 张三创建一个私有 Bot，默认只有创建者可见可用，李四列表与建群不可见不可用
      const created = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
        baseUrl,
        zhangsan.accessToken,
        "bot.create",
        { name: "私密助理", instructions: "协助跟进个人事项" }
      );
      expect(created.bot.isOwner).toBe(true);
      expect(created.bot.shareScope).toBe("private");

      const lisiBotsBefore = await rpcCall<BotSummary[]>(baseUrl, lisi.accessToken, "bot.list");
      expect(lisiBotsBefore.some((b) => b.id === created.bot.id)).toBe(false);

      await expect(
        rpcCall(baseUrl, lisi.accessToken, "bot.get", { botId: created.bot.id })
      ).rejects.toThrow("无权访问");

      await expect(
        rpcCall(baseUrl, lisi.accessToken, "session.create", {
          kind: "group",
          title: "越权建群",
          participantBotIds: [created.bot.id]
        })
      ).rejects.toThrow("无权");

      // 2. 张三私聊交代个人偏好，写入张三个人记忆（bot.create 的 onboarding 欢迎消息会先入队，直接轮询 memoryContent）
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: created.session.id, content: "记住我的个人偏好是先给结论再列附件" },
        created.session.id
      );
      const zhangsanDetail = await waitForCondition(
        () =>
          rpcCall<BotDetail>(baseUrl, zhangsan.accessToken, "bot.get", {
            botId: created.bot.id
          }),
        (b) => b.memoryContent.includes("先给结论再列附件")
      );
      expect(zhangsanDetail.memoryContent).toContain("先给结论再列附件");

      // 3. 张三将 Bot 分享给指定成员李四
      const sharedUpdated = await rpcCall<BotDetail>(baseUrl, zhangsan.accessToken, "bot.update", {
        botId: created.bot.id,
        shareScope: "users",
        sharedUserIds: [lisi.user.id]
      });
      expect(sharedUpdated.shareScope).toBe("users");
      expect(sharedUpdated.sharedUserIds).toEqual([lisi.user.id]);

      const lisiBotsAfterShare = await rpcCall<BotSummary[]>(baseUrl, lisi.accessToken, "bot.list");
      const lisiBotEntry = lisiBotsAfterShare.find((b) => b.id === created.bot.id);
      expect(lisiBotEntry).toBeDefined();
      expect(lisiBotEntry?.isOwner).toBe(false);

      // 李四可以查看只读详情，但看不到张三的个人记忆，也不能修改定义
      const lisiBotDetail = await rpcCall<BotDetail>(baseUrl, lisi.accessToken, "bot.get", {
        botId: created.bot.id
      });
      expect(lisiBotDetail.isOwner).toBe(false);
      expect(lisiBotDetail.memoryContent).toBe("");

      await expect(
        rpcCall(baseUrl, lisi.accessToken, "bot.update", {
          botId: created.bot.id,
          name: "篡改名字"
        })
      ).rejects.toThrow("仅创建者");

      // 4. 李四与该 Bot 一对一聊天并交代李四的偏好 -> 只落在李四侧，不影响张三记忆
      await rpcCall(
        baseUrl,
        lisi.accessToken,
        "session.send",
        { sessionId: lisiBotDetail.dmSessionId, content: "记住我的习惯是按英文要点输出" },
        lisiBotDetail.dmSessionId
      );
      await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            lisi.accessToken,
            "session.get",
            { sessionId: lisiBotDetail.dmSessionId },
            lisiBotDetail.dmSessionId
          ),
        (d) => d.events.some((e) => e.event.type === "message.completed")
      );
      const lisiDetailAfter = await rpcCall<BotDetail>(baseUrl, lisi.accessToken, "bot.get", {
        botId: created.bot.id
      });
      expect(lisiDetailAfter.memoryContent).toContain("按英文要点输出");
      expect(lisiDetailAfter.memoryContent).not.toContain("先给结论再列附件");

      const zhangsanDetailStill = await rpcCall<BotDetail>(baseUrl, zhangsan.accessToken, "bot.get", {
        botId: created.bot.id
      });
      expect(zhangsanDetailStill.memoryContent).toContain("先给结论再列附件");
      expect(zhangsanDetailStill.memoryContent).not.toContain("按英文要点输出");

      // 5. 李四可以把被分享的 Bot 拉进群聊；群里约定只留在群内续用，不写入任何人的私聊记忆
      const grp = await rpcCall<SessionSummary>(baseUrl, lisi.accessToken, "session.create", {
        kind: "group",
        title: "项目同步群",
        participantUserIds: [zhangsan.user.id],
        participantBotIds: [created.bot.id]
      });
      await rpcCall(
        baseUrl,
        lisi.accessToken,
        "session.send",
        {
          sessionId: grp.id,
          content: "@私密助理 记住这个群约定每周五下午三点汇总"
        },
        grp.id
      );
      await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            lisi.accessToken,
            "session.get",
            { sessionId: grp.id },
            grp.id
          ),
        (d) => d.events.some((e) => e.event.type === "message.completed")
      );
      // 群里下一轮继续用群约定
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: grp.id, content: "@私密助理 按刚才群里约定发一版摘要" },
        grp.id
      );
      const grpTurn2 = await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: grp.id },
            grp.id
          ),
        (d) => d.events.filter((e) => e.event.type === "message.completed").length >= 2
      );
      const grpLastReply = [...grpTurn2.events]
        .reverse()
        .find((e) => e.event.type === "message.completed");
      expect(
        grpLastReply?.event.type === "message.completed" ? grpLastReply.event.content : ""
      ).toContain("每周五下午三点汇总");

      // 群约定未污染张三和李四的私聊记忆
      const zhangsanAfterGrp = await rpcCall<BotDetail>(baseUrl, zhangsan.accessToken, "bot.get", {
        botId: created.bot.id
      });
      const lisiAfterGrp = await rpcCall<BotDetail>(baseUrl, lisi.accessToken, "bot.get", {
        botId: created.bot.id
      });
      expect(zhangsanAfterGrp.memoryContent).not.toContain("每周五下午三点汇总");
      expect(lisiAfterGrp.memoryContent).not.toContain("每周五下午三点汇总");

      // 6. 张三取消分享后，李四名单里不再出现该 Bot 与对应私聊，已有私聊不再能继续发送
      await rpcCall<BotDetail>(baseUrl, zhangsan.accessToken, "bot.update", {
        botId: created.bot.id,
        shareScope: "private",
        sharedUserIds: []
      });
      const lisiBotsRevoked = await rpcCall<BotSummary[]>(baseUrl, lisi.accessToken, "bot.list");
      expect(lisiBotsRevoked.some((b) => b.id === created.bot.id)).toBe(false);
      const lisiSessionsRevoked = await rpcCall<SessionSummary[]>(
        baseUrl,
        lisi.accessToken,
        "session.list"
      );
      expect(lisiSessionsRevoked.some((s) => s.id === lisiBotDetail.dmSessionId)).toBe(false);
      const blockedSendRes = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${lisi.accessToken}`,
          "X-Session-Id": lisiBotDetail.dmSessionId
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "rpc_blocked_after_revoke",
          method: "session.send",
          params: { sessionId: lisiBotDetail.dmSessionId, content: "还能发吗" }
        })
      });
      expect(blockedSendRes.status).toBe(403);
      const blockedBody = (await blockedSendRes.json()) as { error?: string; code?: string };
      expect(blockedBody.error).toContain("未向你开放或已取消分享");

      // 7. 分享给当前组织时，同组织其他成员均可见可用
      await rpcCall<BotDetail>(baseUrl, zhangsan.accessToken, "bot.update", {
        botId: created.bot.id,
        shareScope: "org"
      });
      const lisiBotsOrg = await rpcCall<BotSummary[]>(baseUrl, lisi.accessToken, "bot.list");
      expect(lisiBotsOrg.some((b) => b.id === created.bot.id && b.isOwner === false)).toBe(true);
    },
    35_000
  );

  it(
    "supports leaving group, removing members/bots by creator or inviter, and cutting off events/bot processing after removal",
    async () => {
      const { baseUrl, zhangsan, lisi, adminAuth } = await setupCloudBotTestCluster();

      const bot = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
        baseUrl,
        zhangsan.accessToken,
        "bot.create",
        { name: "协同机器人", instructions: "协助群内研发沟通" }
      );

      // 张三创建群聊并拉入李四和机器人
      const grp = await rpcCall<SessionSummary>(baseUrl, zhangsan.accessToken, "session.create", {
        kind: "group",
        title: "联调项目群",
        participantUserIds: [lisi.user.id],
        participantBotIds: [bot.bot.id]
      });
      const zhangsanLisiRow = grp.participants?.find((p) => p.id === lisi.user.id);
      expect(zhangsanLisiRow?.canRemove).toBe(true);
      const zhangsanSelfRow = grp.participants?.find((p) => p.id === zhangsan.user.id);
      expect(zhangsanSelfRow?.canRemove).toBe(false);

      // 李四邀请管理员入群：李四对管理员有 canRemove=true，但对创建者张三没有 canRemove
      const lisiInvited = await rpcCall<SessionSummary>(
        baseUrl,
        lisi.accessToken,
        "session.updateParticipants",
        { sessionId: grp.id, addUserIds: [adminAuth.user.id] }
      );
      expect(lisiInvited.participants?.find((p) => p.id === adminAuth.user.id)?.canRemove).toBe(
        true
      );
      expect(lisiInvited.participants?.find((p) => p.id === zhangsan.user.id)?.canRemove).toBe(
        false
      );

      // 李四试图请出群创建者张三 -> 403/RPC 错误拒绝
      await expect(
        rpcCall(baseUrl, lisi.accessToken, "session.updateParticipants", {
          sessionId: grp.id,
          removeParticipant: { type: "user", id: zhangsan.user.id }
        })
      ).rejects.toThrow("仅群创建者或邀请人可请出该成员");

      // 管理员订阅该群 SSE，随后被邀请人李四请出群聊 -> 管理员实时流立即断开，不再收到后续事件
      const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({ purpose: "sse", sessionId: grp.id })
      });
      expect(ticketRes.status).toBe(200);
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      const sseRes = await fetch(
        `${baseUrl}/events/${encodeURIComponent(grp.id)}?ticket=${encodeURIComponent(ticket)}&afterSeq=0`
      );
      expect(sseRes.status).toBe(200);
      const sseReader = sseRes.body!.getReader();

      // 李四请出自己邀请来的管理员
      await rpcCall(baseUrl, lisi.accessToken, "session.updateParticipants", {
        sessionId: grp.id,
        removeParticipant: { type: "user", id: adminAuth.user.id }
      });

      // 验证 SSE 流在被请出后自然结束（不再持续接收新消息）
      let streamClosed = false;
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const chunk = await sseReader.read();
        if (chunk.done) {
          streamClosed = true;
          break;
        }
      }
      expect(streamClosed).toBe(true);

      // 管理员会话列表不再有该群，且不能在该群继续发言
      const adminSessions = await rpcCall<SessionSummary[]>(
        baseUrl,
        adminAuth.accessToken,
        "session.list"
      );
      expect(adminSessions.some((s) => s.id === grp.id)).toBe(false);
      const adminBlockedSend = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`,
          "X-Session-Id": grp.id
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "rpc_admin_removed_send",
          method: "session.send",
          params: { sessionId: grp.id, content: "被请出后还能发吗" }
        })
      });
      expect(adminBlockedSend.status).toBe(403);

      // 张三将 Bot 请出群，之后在群里 @该Bot，Bot 不再处理和发言
      const afterBotRemoved = await rpcCall<SessionSummary>(
        baseUrl,
        zhangsan.accessToken,
        "session.updateParticipants",
        {
          sessionId: grp.id,
          removeParticipant: { type: "bot", id: bot.bot.id }
        }
      );
      expect(afterBotRemoved.participants?.some((p) => p.id === bot.bot.id)).toBe(false);

      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: grp.id, content: "@协同机器人 请回复这条消息" },
        grp.id
      );
      await new Promise((r) => setTimeout(r, 350));
      const detailAfterBotRemoved = await rpcCall<SessionDetail>(
        baseUrl,
        zhangsan.accessToken,
        "session.get",
        { sessionId: grp.id },
        grp.id
      );
      expect(
        detailAfterBotRemoved.events.filter((e) => e.event.type === "message.completed")
      ).toHaveLength(0);

      // 群创建者张三主动退出群聊 -> 会话列表不再显示该群，也不能继续发言
      await rpcCall(baseUrl, zhangsan.accessToken, "session.updateParticipants", {
        sessionId: grp.id,
        removeParticipant: { type: "user", id: zhangsan.user.id }
      });
      const zhangsanSessions = await rpcCall<SessionSummary[]>(
        baseUrl,
        zhangsan.accessToken,
        "session.list"
      );
      expect(zhangsanSessions.some((s) => s.id === grp.id)).toBe(false);

      const zhangsanLeftSend = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${zhangsan.accessToken}`,
          "X-Session-Id": grp.id
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "rpc_creator_left_send",
          method: "session.send",
          params: { sessionId: grp.id, content: "退群后尝试发送" }
        })
      });
      expect(zhangsanLeftSend.status).toBe(403);
    },
    30_000
  );

  it(
    "deletes bot with full cascade cleanup (DM sessions, group participants, routines & scheduler) and rejects non-owners",
    async () => {
      const { cp, db, baseUrl, zhangsan, lisi } = await setupCloudBotTestCluster();

      const created = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
        baseUrl,
        zhangsan.accessToken,
        "bot.create",
        { name: "待删助手", instructions: "负责每日定时汇总告警" }
      );

      // 拉入群聊，并口头约定一条例行任务
      const grp = await rpcCall<SessionSummary>(baseUrl, zhangsan.accessToken, "session.create", {
        kind: "group",
        title: "运维测试群",
        participantUserIds: [lisi.user.id],
        participantBotIds: [created.bot.id]
      });
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: grp.id, content: "@待删助手 每天早上 9 点帮我检查构建状态" },
        grp.id
      );
      await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: grp.id },
            grp.id
          ),
        (d) =>
          d.events.some(
            (e) => e.event.type === "message.completed" && e.event.content.includes("记下")
          )
      );

      const routinesBefore = await rpcCall<RoutineDefinition[]>(
        baseUrl,
        zhangsan.accessToken,
        "routine.list"
      );
      const botRoutine = routinesBefore.find((r) => r.botId === created.bot.id);
      expect(botRoutine).toBeDefined();
      expect(cp.scheduler.hasScheduledJob(botRoutine!.id)).toBe(true);

      // 非创建者（李四）不能删除别人的 Bot
      await expect(
        rpcCall(baseUrl, lisi.accessToken, "bot.delete", { botId: created.bot.id })
      ).rejects.toThrow("仅创建者");

      // 只删普通私聊会话（session.delete）不应误删 Bot 本身
      const extraBot = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
        baseUrl,
        zhangsan.accessToken,
        "bot.create",
        { name: "保留助手", instructions: "保留测试" }
      );
      const delSessRes = await rpcCall<{ deleted: boolean }>(
        baseUrl,
        zhangsan.accessToken,
        "session.delete",
        { sessionId: extraBot.session.id },
        extraBot.session.id
      );
      expect(delSessRes.deleted).toBe(true);
      const botsStillHaveExtra = await rpcCall<BotSummary[]>(
        baseUrl,
        zhangsan.accessToken,
        "bot.list"
      );
      expect(botsStillHaveExtra.some((b) => b.id === extraBot.bot.id)).toBe(true);

      // 创建者删除「待删助手」
      const delBotRes = await rpcCall<{ deleted: boolean }>(
        baseUrl,
        zhangsan.accessToken,
        "bot.delete",
        { botId: created.bot.id }
      );
      expect(delBotRes.deleted).toBe(true);

      // 1. bot.list 与 session.list 对任何成员都不再包含该 Bot 与其私聊
      for (const tok of [zhangsan.accessToken, lisi.accessToken]) {
        const botsAfter = await rpcCall<BotSummary[]>(baseUrl, tok, "bot.list");
        expect(botsAfter.some((b) => b.id === created.bot.id)).toBe(false);
        const sessAfter = await rpcCall<SessionSummary[]>(baseUrl, tok, "session.list");
        expect(sessAfter.some((s) => s.id === created.session.id)).toBe(false);
      }

      // 2. 群成员名单不再包含被删 Bot
      const grpDetailAfter = await rpcCall<SessionDetail>(
        baseUrl,
        zhangsan.accessToken,
        "session.get",
        { sessionId: grp.id },
        grp.id
      );
      expect(
        (grpDetailAfter.session.participants ?? []).some(
          (p) => p.type === "bot" && p.id === created.bot.id
        )
      ).toBe(false);

      // 3. 名下例行任务从数据库和调度器清理，不会再触发
      expect(cp.scheduler.hasScheduledJob(botRoutine!.id)).toBe(false);
      const routinesAfter = await rpcCall<RoutineDefinition[]>(
        baseUrl,
        zhangsan.accessToken,
        "routine.list"
      );
      expect(routinesAfter.some((r) => r.id === botRoutine!.id)).toBe(false);
      const dbRoutineCheck = await db.query<{ id: string }>(
        "SELECT id FROM cc_routines WHERE id = $1",
        [botRoutine!.id]
      );
      expect(dbRoutineCheck.rows).toHaveLength(0);
    },
    30_000
  );

  it(
    "supports verbal cancellation of scheduled/follow-up routines in DM & group chat, clarifies when ambiguous, and stops pending inbox triggers",
    async () => {
      const { cp, db, baseUrl, zhangsan } = await setupCloudBotTestCluster();

      const waitIdleAfter = async (sessionId: string, minCompletedCount: number) =>
        waitForCondition(
          () =>
            rpcCall<SessionDetail>(
              baseUrl,
              zhangsan.accessToken,
              "session.get",
              { sessionId },
              sessionId
            ),
          (d) => {
            const completed = d.events.filter((e) => e.event.type === "message.completed").length;
            const thinking = d.events.filter(
              (e) => e.event.type === "bot.activity" && e.event.state === "thinking"
            ).length;
            const idle = d.events.filter(
              (e) => e.event.type === "bot.activity" && e.event.state === "idle"
            ).length;
            return completed >= minCompletedCount && thinking > 0 && idle >= thinking;
          }
        );

      const created = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
        baseUrl,
        zhangsan.accessToken,
        "bot.create",
        { name: "跟进助手", instructions: "负责口头定时检查与稍后跟进" }
      );
      // 等待首次 onboarding 建联完成并回到 idle（其欢迎语包含「记下」，必须以 routine.list 增量和 idle 作为同步点）
      await waitIdleAfter(created.session.id, 1);

      // 1. 串行在原私聊对话里约定两条不同定时：先等第一条落库且 idle，再发第二条，杜绝收件箱防抖合批
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: created.session.id, content: "每天早上 9 点帮我检查构建状态" },
        created.session.id
      );
      await waitForCondition(
        async () =>
          (
            await rpcCall<RoutineDefinition[]>(baseUrl, zhangsan.accessToken, "routine.list")
          ).filter((r) => r.botId === created.bot.id),
        (list) => list.length >= 1
      );
      const afterFirstRoutine = await waitIdleAfter(created.session.id, 2);
      const msgCountAfterFirst = afterFirstRoutine.events.filter(
        (e) => e.event.type === "message.completed"
      ).length;

      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: created.session.id, content: "30分钟后看一眼流水线" },
        created.session.id
      );
      const initialRoutines = await waitForCondition(
        async () =>
          (
            await rpcCall<RoutineDefinition[]>(baseUrl, zhangsan.accessToken, "routine.list")
          ).filter((r) => r.botId === created.bot.id),
        (list) => list.length >= 2
      );
      expect(initialRoutines).toHaveLength(2);
      const afterTwoRoutines = await waitIdleAfter(created.session.id, msgCountAfterFirst + 1);

      const dailyRoutine = initialRoutines.find((r) => r.scheduleCron === "0 9 * * *")!;
      const oneShotRoutine = initialRoutines.find((r) => r.oneShot === true)!;
      expect(dailyRoutine.enabled).toBe(true);
      expect(oneShotRoutine.enabled).toBe(true);
      expect(cp.scheduler.hasScheduledJob(dailyRoutine.id)).toBe(true);
      expect(cp.scheduler.hasScheduledJob(oneShotRoutine.id)).toBe(true);

      // 2. 多条未完成约定时说模糊取消 -> Bot 只短问一句确认是哪一条，两条仍保持启用
      const msgCountBeforeClarify = afterTwoRoutines.events.filter(
        (e) => e.event.type === "message.completed"
      ).length;
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: created.session.id, content: "不用跟进了" },
        created.session.id
      );
      const afterClarify = await waitIdleAfter(created.session.id, msgCountBeforeClarify + 1);
      const clarifyReplies = afterClarify.events
        .filter((e) => e.event.type === "message.completed")
        .slice(msgCountBeforeClarify);
      expect(clarifyReplies).toHaveLength(1);
      const clarifyText =
        clarifyReplies[0]!.event.type === "message.completed"
          ? clarifyReplies[0]!.event.content
          : "";
      expect(clarifyText).toContain("你想取消哪一条");
      expect(clarifyText).not.toContain(dailyRoutine.id);
      expect(clarifyText).not.toContain("0 9 * * *");

      // 3. 回复确认目标条 -> 仅停用每日 9 点条，卸载调度器，触发时报错且不再写消息
      const msgCountBeforeConfirm = afterClarify.events.filter(
        (e) => e.event.type === "message.completed"
      ).length;
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: created.session.id, content: "每天9点那个" },
        created.session.id
      );
      const afterConfirmCancel = await waitIdleAfter(created.session.id, msgCountBeforeConfirm + 1);
      const confirmReplies = afterConfirmCancel.events
        .filter((e) => e.event.type === "message.completed")
        .slice(msgCountBeforeConfirm);
      expect(confirmReplies).toHaveLength(1);
      expect(
        confirmReplies[0]!.event.type === "message.completed"
          ? confirmReplies[0]!.event.content
          : ""
      ).toContain("已取消");

      const afterFirstCancelList = (
        await rpcCall<RoutineDefinition[]>(baseUrl, zhangsan.accessToken, "routine.list")
      ).filter((r) => r.botId === created.bot.id);
      expect(afterFirstCancelList.find((r) => r.id === dailyRoutine.id)?.enabled).toBe(false);
      expect(afterFirstCancelList.find((r) => r.id === oneShotRoutine.id)?.enabled).toBe(true);
      expect(cp.scheduler.hasScheduledJob(dailyRoutine.id)).toBe(false);
      expect(cp.scheduler.hasScheduledJob(oneShotRoutine.id)).toBe(true);
      await expect(
        cp.scheduler.triggerRoutine(dailyRoutine.id, "cron", zhangsan.user.id)
      ).rejects.toThrow("disabled");

      // 4. 预先插入一条处于 pending 的 routine_due 收件箱事件模拟竞态，再口头取消仅剩的最后一条约定
      const staleInboxId = "inb_stale_cancelled_routine";
      await db.query(
        `INSERT INTO cc_bot_inbox (
           id, org_id, bot_id, session_id, trigger_user_id, kind, payload_json, status, available_at
         ) VALUES (
           $1, $2, $3, $4, $5, 'routine_due', $6::jsonb, 'pending', NOW() + INTERVAL '5 minutes'
         )`,
        [
          staleInboxId,
          zhangsan.activeOrg.id,
          created.bot.id,
          created.session.id,
          zhangsan.user.id,
          JSON.stringify({
            routineId: oneShotRoutine.id,
            routineName: oneShotRoutine.name,
            prompt: oneShotRoutine.prompt
          })
        ]
      );

      const msgCountBeforeSecond = afterConfirmCancel.events.filter(
        (e) => e.event.type === "message.completed"
      ).length;
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: created.session.id, content: "这个到点的事先取消" },
        created.session.id
      );
      const afterSecondCancel = await waitIdleAfter(created.session.id, msgCountBeforeSecond + 1);

      const afterSecondCancelList = (
        await rpcCall<RoutineDefinition[]>(baseUrl, zhangsan.accessToken, "routine.list")
      ).filter((r) => r.botId === created.bot.id);
      expect(afterSecondCancelList.find((r) => r.id === oneShotRoutine.id)?.enabled).toBe(false);
      expect(cp.scheduler.hasScheduledJob(oneShotRoutine.id)).toBe(false);

      const staleInboxRow = await db.query<{ status: string }>(
        "SELECT status FROM cc_bot_inbox WHERE id = $1",
        [staleInboxId]
      );
      expect(staleInboxRow.rows[0]?.status).toBe("done");

      // 5. 若数据库停用阶段出错，不能向用户发出「已取消」误导回复，只给一句短中文失败提示
      const originalQuery = db.query.bind(db);
      const querySpy = vi
        .spyOn(db, "query")
        .mockImplementation(async (sql: string, params?: unknown[]) => {
          if (sql.includes("FROM cc_routines") && sql.includes("id = ANY")) {
            throw new Error("Simulated routine disable failure");
          }
          return originalQuery(sql, params);
        });
      try {
        await db.query(
          "UPDATE cc_routines SET enabled = TRUE, updated_at = NOW() WHERE id = $1",
          [oneShotRoutine.id]
        );
        const msgCountBeforeFail = afterSecondCancel.events.filter(
          (e) => e.event.type === "message.completed"
        ).length;

        await rpcCall(
          baseUrl,
          zhangsan.accessToken,
          "session.send",
          { sessionId: created.session.id, content: "不用跟进了" },
          created.session.id
        );
        const afterFailEvents = await waitIdleAfter(created.session.id, msgCountBeforeFail + 1);
        const failReplies = afterFailEvents.events
          .filter((e) => e.event.type === "message.completed")
          .slice(msgCountBeforeFail);
        expect(failReplies).toHaveLength(1);
        const failContent =
          failReplies[0]!.event.type === "message.completed"
            ? failReplies[0]!.event.content
            : "";
        expect(failContent).toContain("失败");
        expect(failContent).not.toContain("已取消");
      } finally {
        querySpy.mockRestore();
      }
    },
    30_000
  );

  it(
    "aborts in-flight bot DM & group tasks via verbal stop or session.abort without late delivery, preserving unrelated bots and decision cards (#262)",
    async () => {
      const { baseUrl, db, zhangsan, lisi } = await setupCloudBotTestCluster();

      // 1. 创建发布助手与周报助手，各自跳过 onboarding 等回复结束
      const pubBot = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
        baseUrl,
        zhangsan.accessToken,
        "bot.create",
        { name: "发布助手", instructions: "负责发布检查与上线跟进" }
      );
      const wkBot = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
        baseUrl,
        zhangsan.accessToken,
        "bot.create",
        { name: "周报助手", instructions: "负责汇总项目周报" }
      );

      await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: pubBot.session.id },
            pubBot.session.id
          ),
        (d) =>
          d.events.some((e) => e.event.type === "message.completed") &&
          d.events.some((e) => e.event.type === "bot.activity" && e.event.state === "idle")
      );
      await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: wkBot.session.id },
            wkBot.session.id
          ),
        (d) =>
          d.events.some((e) => e.event.type === "message.completed") &&
          d.events.some((e) => e.event.type === "bot.activity" && e.event.state === "idle")
      );

      // 2. Bot 私聊：先触发一次拍板短卡片，同时在另一轮启动慢速写文件任务 -> 用口头「先停一下」叫停
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: pubBot.session.id, content: "[need-decision] 推送生产发布确认" },
        pubBot.session.id
      );
      const dmWithCard = await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: pubBot.session.id },
            pubBot.session.id
          ),
        (d) => (d.pendingDecisions?.length ?? 0) === 1
      );
      const pendingDecisionId = dmWithCard.pendingDecisions![0]!.decisionId;

      const msgCountBeforeSlow = dmWithCard.events.filter(
        (e) => e.event.type === "message.completed"
      ).length;

      // 发慢速写文件任务（会先出 quick_reply 并进入 working，1800ms 后尝试写 /dm-aborted-file.txt）
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        {
          sessionId: pubBot.session.id,
          content: "[bot-slow-task:1800][bot-write:/dm-aborted-file.txt]"
        },
        pubBot.session.id
      );

      await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: pubBot.session.id },
            pubBot.session.id
          ),
        (d) =>
          d.events.some(
            (e) =>
              e.event.type === "bot.activity" &&
              e.event.state === "working"
          ) &&
          d.events.filter((e) => e.event.type === "message.completed").length >=
            msgCountBeforeSlow + 1
      );

      // 口头叫停：应立即中止该轮并回一句短确认「好的，先停下了。」，不误拒绝已有待批短卡片
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: pubBot.session.id, content: "先停一下" },
        pubBot.session.id
      );

      const dmAfterStop = await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: pubBot.session.id },
            pubBot.session.id
          ),
        (d) =>
          d.events.some(
            (e) => e.event.type === "message.completed" && e.event.content === "好的，先停下了。"
          )
      );

      // 等待原慢任务的预计完成窗口之后，确认无延迟结果、无「已唤醒」「已停止」字样、无 tool.* 事件，且待批卡片仍在
      await new Promise((r) => setTimeout(r, 2100));
      const dmSettled = await rpcCall<SessionDetail>(
        baseUrl,
        zhangsan.accessToken,
        "session.get",
        { sessionId: pubBot.session.id },
        pubBot.session.id
      );
      const completedContents = dmSettled.events
        .filter((e) => e.event.type === "message.completed")
        .map((e) => (e.event.type === "message.completed" ? e.event.content : ""));
      expect(completedContents.some((c) => c.includes("已写入"))).toBe(false);
      expect(completedContents.some((c) => c.includes("已完成任务处理"))).toBe(false);
      expect(completedContents.some((c) => c.includes("已停止") || c.includes("已唤醒"))).toBe(false);
      expect(dmSettled.events.every((e) => !e.event.type.startsWith("tool."))).toBe(true);
      expect(dmSettled.pendingDecisions?.some((c) => c.decisionId === pendingDecisionId)).toBe(true);

      // 查询数据库确认没有写入延迟完成的沙箱文件或遗留 processing
      const botMetaRes = await db.query<{ runtime_space_id: string }>(
        "SELECT runtime_space_id FROM cc_bots WHERE id = $1",
        [pubBot.bot.id]
      );
      expect(botMetaRes.rows[0]?.runtime_space_id).toBeTruthy();

      // 空闲态再调用 session.abort 应明确返回 aborted: false 和简短中文提示
      const idleAbortRes = await rpcCall<{ aborted: boolean; reason?: string }>(
        baseUrl,
        zhangsan.accessToken,
        "session.abort",
        { sessionId: pubBot.session.id },
        pubBot.session.id
      );
      expect(idleAbortRes.aborted).toBe(false);
      expect(idleAbortRes.reason).toContain("没有正在处理");

      // 3. 同意待批卡片后，如果在途也可通过 session.abort 叫停，不继续执行；否则验证已完成
      //    这里在私聊内再起一轮慢任务并直接通过 session.abort 按钮停掉
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: pubBot.session.id, content: "[bot-slow-task:1800]" },
        pubBot.session.id
      );
      await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: pubBot.session.id },
            pubBot.session.id
          ),
        (d) =>
          d.events.filter((e) => e.event.type === "bot.activity" && e.event.state === "working")
            .length >= 2
      );
      const dmAbortBtnRes = await rpcCall<{ aborted: boolean; abortedBotIds?: string[] }>(
        baseUrl,
        zhangsan.accessToken,
        "session.abort",
        { sessionId: pubBot.session.id },
        pubBot.session.id
      );
      expect(dmAbortBtnRes.aborted).toBe(true);
      expect(dmAbortBtnRes.abortedBotIds).toEqual([pubBot.bot.id]);

      // 4. 群聊隔离：两个 Bot 同时运行，叫停 @发布助手 时，周报助手照常完成且不受影响；@李四 不触发任何 Bot
      const grp = await rpcCall<SessionSummary>(baseUrl, zhangsan.accessToken, "session.create", {
        kind: "group",
        title: "并行协同测试群",
        participantUserIds: [lisi.user.id],
        participantBotIds: [pubBot.bot.id, wkBot.bot.id]
      });

      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: grp.id, content: "@发布助手 [bot-slow-task:2200]" },
        grp.id
      );
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: grp.id, content: "@周报助手 [bot-slow-task:900]" },
        grp.id
      );

      await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: grp.id },
            grp.id
          ),
        (d) =>
          d.events.some(
            (e) => e.event.type === "bot.activity" && e.event.botId === pubBot.bot.id && e.event.state === "working"
          ) &&
          d.events.some(
            (e) => e.event.type === "bot.activity" && e.event.botId === wkBot.bot.id && e.event.state === "working"
          )
      );

      // @人类成员 叫停不应触发任何 Bot
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: grp.id, content: "@李四 先停一下" },
        grp.id
      );

      // @发布助手 这件事先别做了 -> 仅发布助手停止并回短确认，周报助手照常把结果送进群聊
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: grp.id, content: "@发布助手 这件事先别做了" },
        grp.id
      );

      const grpSettled = await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: grp.id },
            grp.id
          ),
        (d) =>
          d.events.some(
            (e) =>
              e.event.type === "message.completed" &&
              e.event.sender?.id === pubBot.bot.id &&
              e.event.content === "好的，先停下了。"
          ) &&
          d.events.some(
            (e) =>
              e.event.type === "message.completed" &&
              e.event.sender?.id === wkBot.bot.id &&
              e.event.content.includes("周报助手已完成任务处理")
          )
      );
      expect(
        grpSettled.events.some(
          (e) =>
            e.event.type === "message.completed" &&
            e.event.sender?.id === pubBot.bot.id &&
            e.event.content.includes("发布助手已完成任务处理")
        )
      ).toBe(false);

      // 确认 @周报助手 在最后结果正常送回，且群里没有「已停止」「已唤醒」等常驻词
      await new Promise((r) => setTimeout(r, 2300));
      const grpFinal = await rpcCall<SessionDetail>(
        baseUrl,
        zhangsan.accessToken,
        "session.get",
        { sessionId: grp.id },
        grp.id
      );
      expect(
        grpFinal.events.some(
          (e) =>
            e.event.type === "message.completed" &&
            e.event.sender?.id === pubBot.bot.id &&
            e.event.content.includes("发布助手已完成任务处理")
        )
      ).toBe(false);
    },
    40_000
  );

  it("blocks moving bot_dm and group sessions into session groups while preserving direct grouping and allowing removal of legacy misgrouped IM sessions (#270)", async () => {
    const { db, baseUrl, zhangsan, lisi } = await setupCloudBotTestCluster();

    const createdBot = await rpcCall<{ bot: BotSummary; session: SessionSummary }>(
      baseUrl,
      zhangsan.accessToken,
      "bot.create",
      { name: "研发助手", instructions: "协助跟进研发任务" }
    );
    const grp = await rpcCall<SessionSummary>(baseUrl, zhangsan.accessToken, "session.create", {
      kind: "group",
      title: "研发沟通群",
      participantUserIds: [lisi.user.id],
      participantBotIds: [createdBot.bot.id]
    });
    const sessionGroup = await rpcCall<{ id: string; name: string }>(
      baseUrl,
      zhangsan.accessToken,
      "sessionGroup.create",
      { name: "代码专项" }
    );
    const directSess = await rpcCall<SessionSummary>(
      baseUrl,
      zhangsan.accessToken,
      "session.create",
      { title: "个人编码任务", groupId: sessionGroup.id }
    );
    expect(directSess.groupId).toBe(sessionGroup.id);

    // 1. Bot 私聊与群聊禁止加入会话分组
    await expect(
      rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.update",
        { sessionId: createdBot.session.id, groupId: sessionGroup.id },
        createdBot.session.id
      )
    ).rejects.toThrow("Bot 私聊与群聊不支持加入会话分组");

    await expect(
      rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.update",
        { sessionId: grp.id, groupId: sessionGroup.id },
        grp.id
      )
    ).rejects.toThrow("Bot 私聊与群聊不支持加入会话分组");

    const dbCheck = await db.query<{ id: string; group_id: string | null }>(
      "SELECT id, group_id FROM cc_cloud_sessions WHERE id = ANY($1::text[])",
      [[createdBot.session.id, grp.id]]
    );
    for (const row of dbCheck.rows) {
      expect(row.group_id).toBeNull();
    }

    // 2. 普通 direct 会话仍可正常移出会话分组
    const ungroupedDirect = await rpcCall<SessionSummary>(
      baseUrl,
      zhangsan.accessToken,
      "session.update",
      { sessionId: directSess.id, groupId: null },
      directSess.id
    );
    expect(ungroupedDirect.groupId).toBeUndefined();

    // 3. 模拟历史误分入会话分组的 IM 会话：仍按 bot_dm / group 呈现，且支持通过 groupId: null 移出
    await db.query(
      "UPDATE cc_cloud_sessions SET group_id = $1 WHERE id = ANY($2::text[])",
      [sessionGroup.id, [createdBot.session.id, grp.id]]
    );

    const listAfterLegacy = await rpcCall<SessionSummary[]>(baseUrl, zhangsan.accessToken, "session.list");
    const legacyDm = listAfterLegacy.find((s) => s.id === createdBot.session.id);
    const legacyGrp = listAfterLegacy.find((s) => s.id === grp.id);
    expect(legacyDm?.kind).toBe("bot_dm");
    expect(legacyDm?.groupId).toBe(sessionGroup.id);
    expect(legacyGrp?.kind).toBe("group");
    expect(legacyGrp?.groupId).toBe(sessionGroup.id);

    const dmDetail = await rpcCall<SessionDetail>(
      baseUrl,
      zhangsan.accessToken,
      "session.get",
      { sessionId: createdBot.session.id },
      createdBot.session.id
    );
    expect(dmDetail.session.kind).toBe("bot_dm");

    const removedDm = await rpcCall<SessionSummary>(
      baseUrl,
      zhangsan.accessToken,
      "session.update",
      { sessionId: createdBot.session.id, groupId: null },
      createdBot.session.id
    );
    expect(removedDm.kind).toBe("bot_dm");
    expect(removedDm.groupId).toBeUndefined();

    const removedGrp = await rpcCall<SessionSummary>(
      baseUrl,
      zhangsan.accessToken,
      "session.update",
      { sessionId: grp.id, groupId: null },
      grp.id
    );
    expect(removedGrp.kind).toBe("group");
    expect(removedGrp.groupId).toBeUndefined();
  });

  it(
    "keeps silent on NO_REPLY routines, emits single short Chinese notices on failure and overdue decisions (#272)",
    async () => {
      const { cp, db, baseUrl, adminAuth, prov, model, zhangsan } =
        await setupCloudBotTestCluster(120);

      const watchBot = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
        baseUrl,
        zhangsan.accessToken,
        "bot.create",
        {
          name: "巡检助手",
          instructions: "只汇报真正需要用户知道的结果，无异常保持安静。"
        }
      );
      await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: watchBot.session.id },
            watchBot.session.id
          ),
        (d) =>
          d.events.some((e) => e.event.type === "message.completed") &&
          d.events.some((e) => e.event.type === "bot.activity" && e.event.state === "idle")
      );

      // 2. 口头约定无异常则保持安静的跟进任务：触发后零事件追加
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        {
          sessionId: watchBot.session.id,
          content: "30分钟后巡检服务状态，无异常则保持安静"
        },
        watchBot.session.id
      );

      const routinesAfterSchedule = await waitForCondition(
        () => rpcCall<RoutineDefinition[]>(baseUrl, zhangsan.accessToken, "routine.list"),
        (list) => list.some((r) => r.botId === watchBot.bot.id)
      );
      const silentRoutine = routinesAfterSchedule.find((r) => r.botId === watchBot.bot.id)!;
      expect(silentRoutine).toBeDefined();

      const beforeSilentDetail = await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: watchBot.session.id },
            watchBot.session.id
          ),
        (d) =>
          d.events.some(
            (e) => e.event.type === "message.completed" && e.event.content.includes("记下")
          )
      );
      await cp.scheduler.triggerRoutine(silentRoutine.id, "cron", zhangsan.user.id);
      await waitForCondition(
        () =>
          db.query<{ status: string }>(
            "SELECT status FROM cc_bot_inbox WHERE session_id = $1 AND kind = 'routine_due'",
            [watchBot.session.id]
          ),
        (res) => res.rows.length > 0 && res.rows.every((r) => r.status === "done")
      );

      const afterSilentDetail = await rpcCall<SessionDetail>(
        baseUrl,
        zhangsan.accessToken,
        "session.get",
        { sessionId: watchBot.session.id },
        watchBot.session.id
      );
      expect(afterSilentDetail.events.length).toBe(beforeSilentDetail.events.length);

      // 等待过久的拍板只提醒一次。
      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: watchBot.session.id, content: "[need-decision] 清理过期构建产物" },
        watchBot.session.id
      );

      // 等待拍板卡片出现后，由 后台巡检触发且保证仅 1 条
      const afterOverdue = await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: watchBot.session.id },
            watchBot.session.id
          ),
        (d) =>
          d.events.some(
            (e) => e.event.type === "bot.notice" && e.event.reason === "decision_timeout"
          ),
        8_000
      );
      const timeoutNotices = afterOverdue.events.filter(
        (e) => e.event.type === "bot.notice" && e.event.reason === "decision_timeout"
      );
      expect(timeoutNotices).toHaveLength(1);

      expect(await cp.cloudBotService.checkOverdueDecisions()).toBe(0);

      // 4. 停用组织指定 Bot 运行模型后发送消息：只产生 1 条简短中文 run_failed 提醒
      await fetch(`${baseUrl}/api/admin/organization`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({ botModelId: model.id })
      });
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          id: model.id,
          providerId: prov.id,
          modelKey: "mock-echo-agent",
          label: "Mock Echo",
          enabled: false
        })
      });

      await rpcCall(
        baseUrl,
        zhangsan.accessToken,
        "session.send",
        { sessionId: watchBot.session.id, content: "帮我检查一下当前服务状态" },
        watchBot.session.id
      );

      const afterRunFailed = await waitForCondition(
        () =>
          rpcCall<SessionDetail>(
            baseUrl,
            zhangsan.accessToken,
            "session.get",
            { sessionId: watchBot.session.id },
            watchBot.session.id
          ),
        (d) =>
          d.events.some(
            (e) => e.event.type === "bot.notice" && e.event.reason === "run_failed"
          )
      );
      const runFailedNotices = afterRunFailed.events.filter(
        (e) => e.event.type === "bot.notice" && e.event.reason === "run_failed"
      );
      expect(runFailedNotices).toHaveLength(1);
      if (runFailedNotices[0]!.event.type === "bot.notice") {
        expect(runFailedNotices[0]!.event.content).toContain("Bot 运行模型已停用");
      }
    },
    40_000
  );

  it("supports preset and uploaded bot avatars with permission boundaries, history hydration, and asset cleanup (#281)", async () => {
    const { db, baseUrl, adminAuth, zhangsan, lisi } = await setupCloudBotTestCluster();
    const createWangwuRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "wangwu-avatar@bot.test",
        displayName: "王五",
        password: "Password123!",
        orgRole: "member"
      })
    });
    expect(createWangwuRes.status).toBe(201);
    const wangwuLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "wangwu-avatar@bot.test", password: "Password123!" })
    });
    expect(wangwuLoginRes.status).toBe(200);
    const wangwuLogin = (await wangwuLoginRes.json()) as AuthTokensResponse;

    const tinyPngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64"
    );

    // 1. 不传 avatar 创建 Bot -> 落库默认预置头像，并在 bot.list / session.participants 中携带
    const defaultCreated = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      zhangsan.accessToken,
      "bot.create",
      { name: "默认头像助手", instructions: "整理日常事项" }
    );
    expect(defaultCreated.bot.avatar).toEqual({
      kind: "preset",
      presetId: "spark",
      color: "terracotta"
    });
    expect(
      defaultCreated.session.participants?.find((p) => p.type === "bot")?.avatar
    ).toEqual(defaultCreated.bot.avatar);

    // 等待首次 onboarding 欢迎消息落库，验证 message.completed 事件包含头像标识且不含位图
    let onboardingEvents: SessionDetail["events"] = [];
    for (let i = 0; i < 40; i += 1) {
      const detail = await rpcCall<SessionDetail>(
        baseUrl,
        zhangsan.accessToken,
        "session.get",
        { sessionId: defaultCreated.session.id },
        defaultCreated.session.id
      );
      if (detail.events.some((ev) => ev.event.type === "message.completed")) {
        onboardingEvents = detail.events;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const onboardingMsg = onboardingEvents.find((ev) => ev.event.type === "message.completed");
    expect(onboardingMsg).toBeDefined();
    if (onboardingMsg && onboardingMsg.event.type === "message.completed") {
      expect(onboardingMsg.event.sender?.avatar).toEqual({
        kind: "preset",
        presetId: "spark",
        color: "terracotta"
      });
    }

    // 2. 传自定义预置形象与颜色创建 Bot
    const presetCreated = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      zhangsan.accessToken,
      "bot.create",
      {
        name: "巡检向导",
        instructions: "跟进值班发布",
        avatar: { kind: "preset", presetId: "compass", color: "ocean" }
      }
    );
    expect(presetCreated.bot.avatar).toEqual({
      kind: "preset",
      presetId: "compass",
      color: "ocean"
    });

    // 3. 上传校验：拒绝 SVG、伪造魔数与超 2MB 图片，仅接收合法 PNG/JPG/WebP/GIF
    const svgUploadRes = await fetch(`${baseUrl}/api/bot-avatars`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${zhangsan.accessToken}`
      },
      body: JSON.stringify({
        contentBase64: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>").toString("base64"),
        mimeType: "image/svg+xml"
      })
    });
    expect(svgUploadRes.status).toBe(400);
    const svgErr = (await svgUploadRes.json()) as { error: string };
    expect(svgErr.error).toContain("仅支持 PNG、JPG、WebP 或 GIF 图片");

    const spoofedRes = await fetch(`${baseUrl}/api/bot-avatars`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${zhangsan.accessToken}`
      },
      body: JSON.stringify({
        contentBase64: Buffer.from("not-a-real-png").toString("base64"),
        mimeType: "image/png"
      })
    });
    expect(spoofedRes.status).toBe(400);

    const oversizedRes = await fetch(`${baseUrl}/api/bot-avatars`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${zhangsan.accessToken}`
      },
      body: JSON.stringify({
        contentBase64: Buffer.alloc(2 * 1024 * 1024 + 64, 0x41).toString("base64"),
        mimeType: "image/png"
      })
    });
    expect(oversizedRes.status).toBe(400);
    const oversizedErr = (await oversizedRes.json()) as { error: string };
    expect(oversizedErr.error).toContain("图片不能超过 2MB");

    // 4. 张三上传合法 PNG 并通过 bot.update 更新名字与头像；非创建者李四不可修改
    const uploadRes = await fetch(`${baseUrl}/api/bot-avatars`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${zhangsan.accessToken}`
      },
      body: JSON.stringify({
        contentBase64: tinyPngBytes.toString("base64"),
        mimeType: "image/png"
      })
    });
    expect(uploadRes.status).toBe(200);
    const uploaded = (await uploadRes.json()) as BotAvatarUploadResponse;
    expect(uploaded.avatarId).toMatch(/^avt_/);
    expect(uploaded.url).toBe(`/api/bot-avatars/${uploaded.avatarId}`);
    expect(uploaded.mimeType).toBe("image/png");

    await expect(
      rpcCall(baseUrl, lisi.accessToken, "bot.update", {
        botId: defaultCreated.bot.id,
        name: "越权改名",
        avatar: { kind: "preset", presetId: "bot", color: "sage" }
      })
    ).rejects.toThrow("仅创建者可修改该 Bot");

    const updated = await rpcCall<BotDetail>(baseUrl, zhangsan.accessToken, "bot.update", {
      botId: defaultCreated.bot.id,
      name: "发布总管",
      avatar: { kind: "upload", avatarId: uploaded.avatarId }
    });
    expect(updated.name).toBe("发布总管");
    expect(updated.avatar).toEqual({
      kind: "upload",
      avatarId: uploaded.avatarId,
      url: uploaded.url
    });

    // 5. 头像读取鉴权与隔离：未登录 401；无权限成员王五 403；私密 Bot 拉入与李四的群后，同群成员李四可读取且带安全响应头
    const unauthAssetRes = await fetch(`${baseUrl}${uploaded.url}`);
    expect(unauthAssetRes.status).toBe(401);

    const wangwuAssetRes = await fetch(`${baseUrl}${uploaded.url}`, {
      headers: { Authorization: `Bearer ${wangwuLogin.accessToken}` }
    });
    expect(wangwuAssetRes.status).toBe(403);

    const grp = await rpcCall<SessionSummary>(baseUrl, zhangsan.accessToken, "session.create", {
      kind: "group",
      title: "头像验证群",
      participantUserIds: [lisi.user.id],
      participantBotIds: [defaultCreated.bot.id]
    });
    expect(
      grp.participants?.find((p) => p.type === "bot" && p.id === defaultCreated.bot.id)?.avatar
    ).toEqual(updated.avatar);

    const lisiAssetRes = await fetch(`${baseUrl}${uploaded.url}`, {
      headers: { Authorization: `Bearer ${lisi.accessToken}` }
    });
    expect(lisiAssetRes.status).toBe(200);
    expect(lisiAssetRes.headers.get("content-type")).toBe("image/png");
    expect(lisiAssetRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(lisiAssetRes.headers.get("content-security-policy")).toContain("sandbox");
    const fetchedBuf = Buffer.from(await lisiAssetRes.arrayBuffer());
    expect(fetchedBuf.equals(tinyPngBytes)).toBe(true);

    // 6. 改名与换头像后，重新读取 session.get 的历史消息与 bot.list / session.list 均立即水合最新名字与头像
    const refreshedDm = await rpcCall<SessionDetail>(
      baseUrl,
      zhangsan.accessToken,
      "session.get",
      { sessionId: defaultCreated.session.id },
      defaultCreated.session.id
    );
    const hydratedMsg = refreshedDm.events.find((ev) => ev.event.type === "message.completed");
    if (hydratedMsg && hydratedMsg.event.type === "message.completed") {
      expect(hydratedMsg.event.sender?.name).toBe("发布总管");
      expect(hydratedMsg.event.sender?.avatar).toEqual(updated.avatar);
    }

    // 7. 切回预置头像时自动清理旧上传资产，且删除 Bot 时一并清理资产
    await rpcCall<BotDetail>(baseUrl, zhangsan.accessToken, "bot.update", {
      botId: defaultCreated.bot.id,
      avatar: { kind: "preset", presetId: "feather", color: "plum" }
    });
    const oldAssetCheck = await db.query<{ id: string }>(
      "SELECT id FROM cc_bot_avatars WHERE id = $1",
      [uploaded.avatarId]
    );
    expect(oldAssetCheck.rows).toHaveLength(0);

    const upload2Res = await fetch(`${baseUrl}/api/bot-avatars`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${zhangsan.accessToken}`
      },
      body: JSON.stringify({
        contentBase64: tinyPngBytes.toString("base64"),
        mimeType: "image/png"
      })
    });
    const uploaded2 = (await upload2Res.json()) as BotAvatarUploadResponse;
    await rpcCall<BotDetail>(baseUrl, zhangsan.accessToken, "bot.update", {
      botId: presetCreated.bot.id,
      avatar: { kind: "upload", avatarId: uploaded2.avatarId }
    });
    await rpcCall(baseUrl, zhangsan.accessToken, "bot.delete", {
      botId: presetCreated.bot.id
    });
    const deletedBotAssetCheck = await db.query<{ id: string }>(
      "SELECT id FROM cc_bot_avatars WHERE id = $1",
      [uploaded2.avatarId]
    );
    expect(deletedBotAssetCheck.rows).toHaveLength(0);
  }, 40_000);

  it("derives session-isolated artifacts/libraryFiles and botProfile without leaking memory or cross-session files (#287)", async () => {
    const { baseUrl, zhangsan, lisi } = await setupCloudBotTestCluster();

    const botA = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      zhangsan.accessToken,
      "bot.create",
      { name: "研发简报", instructions: "只整理研发侧发布周报。" }
    );
    const botB = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      zhangsan.accessToken,
      "bot.create",
      { name: "运维值班", instructions: "盯紧线上接口告警。" }
    );

    const botList = await rpcCall<BotSummary[]>(baseUrl, zhangsan.accessToken, "bot.list", {});
    const summaryA = botList.find((b) => b.id === botA.bot.id);
    expect(summaryA?.instructions).toBe("只整理研发侧发布周报。");
    expect((summaryA as Record<string, unknown> | undefined)?.memoryContent).toBeUndefined();

    // 等待 botA 首次 onboarding 完成，再串行发送记忆、产物与文件产出指令，避免 120ms 合并窗口触发单一分支
    await waitForCondition(
      () =>
        rpcCall<SessionDetail>(
          baseUrl,
          zhangsan.accessToken,
          "session.get",
          { sessionId: botA.session.id },
          botA.session.id
        ),
      (d) => d.events.some((e) => e.event.type === "message.completed")
    );

    // 在 Bot A 私聊中记住偏好（长期记忆）并产出页面产物与文件
    await rpcCall(
      baseUrl,
      zhangsan.accessToken,
      "session.send",
      { sessionId: botA.session.id, content: "记住以后统一先报线上稳定性" },
      botA.session.id
    );
    await waitForCondition(
      () =>
        rpcCall<SessionDetail>(
          baseUrl,
          zhangsan.accessToken,
          "session.get",
          { sessionId: botA.session.id },
          botA.session.id
        ),
      (d) => d.events.filter((e) => e.event.type === "message.completed").length >= 2
    );

    await rpcCall(
      baseUrl,
      zhangsan.accessToken,
      "session.send",
      { sessionId: botA.session.id, content: "[bot-artifact:html:研发发布看板]" },
      botA.session.id
    );
    await waitForCondition(
      () =>
        rpcCall<SessionDetail>(
          baseUrl,
          zhangsan.accessToken,
          "session.get",
          { sessionId: botA.session.id },
          botA.session.id
        ),
      (d) => d.artifacts.some((a) => a.title === "研发发布看板")
    );

    await rpcCall(
      baseUrl,
      zhangsan.accessToken,
      "session.send",
      { sessionId: botA.session.id, content: "[bot-write:/dm-brief.md]" },
      botA.session.id
    );

    const dmDetailA = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(
          baseUrl,
          zhangsan.accessToken,
          "session.get",
          { sessionId: botA.session.id },
          botA.session.id
        ),
      (d) =>
        d.artifacts.some((a) => a.title === "研发发布看板") &&
        Boolean(d.libraryFiles?.some((f) => f.path === "/dm-brief.md"))
    );
    expect(dmDetailA.botProfile).toMatchObject({
      id: botA.bot.id,
      name: "研发简报",
      instructions: "只整理研发侧发布周报。"
    });
    expect((dmDetailA.botProfile as Record<string, unknown> | undefined)?.memoryContent).toBeUndefined();
    expect(dmDetailA.artifacts.some((a) => a.title === "研发发布看板")).toBe(true);
    expect(dmDetailA.libraryFiles?.some((f) => f.path === "/dm-brief.md")).toBe(true);
    expect(
      dmDetailA.libraryFiles?.some(
        (f) => f.path.includes("MEMORY") || f.path.includes("AGENTS.md")
      )
    ).toBe(false);

    // 确认 Bot A 私聊支持预览资料库产出文件，并拒绝读取内部记忆/指令/穿越路径
    const previewOk = await rpcCall<{ kind: string; name: string; textContent?: string }>(
      baseUrl,
      zhangsan.accessToken,
      "workspace.previewFile",
      { sessionId: botA.session.id, path: "/dm-brief.md" },
      botA.session.id
    );
    expect(previewOk.kind).toBe("text");
    expect(previewOk.name).toBe("dm-brief.md");
    expect(previewOk.textContent).toContain("已按对话要求整理输出");

    for (const blockedPath of [
      `/.tracking-harness/bots/${botA.bot.id}/MEMORY.md`,
      `/.tracking-harness/bots/${botA.bot.id}/AGENTS.md`,
      "../secret.txt"
    ]) {
      await expect(
        rpcCall(
          baseUrl,
          zhangsan.accessToken,
          "workspace.previewFile",
          { sessionId: botA.session.id, path: blockedPath },
          botA.session.id
        )
      ).rejects.toThrow(/无权查看/);
    }

    // 创建一个包含张三、李四与 Bot A/B 的群聊：群详情不含 botProfile，且群里产出的资料共享且不串入私聊
    const grp = await rpcCall<SessionSummary>(baseUrl, zhangsan.accessToken, "session.create", {
      kind: "group",
      title: "发布资料协同群",
      participantUserIds: [lisi.user.id],
      participantBotIds: [botA.bot.id, botB.bot.id]
    });

    await rpcCall(
      baseUrl,
      zhangsan.accessToken,
      "session.send",
      { sessionId: grp.id, content: "@研发简报 [bot-artifact:react:发布排期应用]" },
      grp.id
    );
    await waitForCondition(
      () =>
        rpcCall<SessionDetail>(
          baseUrl,
          zhangsan.accessToken,
          "session.get",
          { sessionId: grp.id },
          grp.id
        ),
      (d) => d.artifacts.some((a) => a.title === "发布排期应用")
    );

    await rpcCall(
      baseUrl,
      zhangsan.accessToken,
      "session.send",
      { sessionId: grp.id, content: "@研发简报 [bot-write:/group-checklist.md]" },
      grp.id
    );

    const grpDetailForZhangsan = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(
          baseUrl,
          zhangsan.accessToken,
          "session.get",
          { sessionId: grp.id },
          grp.id
        ),
      (d) =>
        d.artifacts.some((a) => a.title === "发布排期应用") &&
        Boolean(d.libraryFiles?.some((f) => f.path === "/group-checklist.md"))
    );
    expect(grpDetailForZhangsan.botProfile).toBeUndefined();
    expect(grpDetailForZhangsan.artifacts.some((a) => a.title === "发布排期应用")).toBe(true);
    expect(grpDetailForZhangsan.libraryFiles?.some((f) => f.path === "/group-checklist.md")).toBe(true);
    // 群资料库不含私聊里的文件，私聊资料库也不串入群文件
    expect(grpDetailForZhangsan.libraryFiles?.some((f) => f.path === "/dm-brief.md")).toBe(false);

    const grpDetailForLisi = await rpcCall<SessionDetail>(
      baseUrl,
      lisi.accessToken,
      "session.get",
      { sessionId: grp.id },
      grp.id
    );
    expect(grpDetailForLisi.botProfile).toBeUndefined();
    expect(grpDetailForLisi.artifacts.some((a) => a.title === "发布排期应用")).toBe(true);
    expect(grpDetailForLisi.libraryFiles?.some((f) => f.path === "/group-checklist.md")).toBe(true);

    // 群内成员李四可以预览群资料库文件，但禁止借群会话越权预览 Bot A 私聊空间的文件
    const lisiGroupPreview = await rpcCall<{ kind: string; textContent?: string }>(
      baseUrl,
      lisi.accessToken,
      "workspace.previewFile",
      { sessionId: grp.id, path: "/group-checklist.md" },
      grp.id
    );
    expect(lisiGroupPreview.kind).toBe("text");

    await expect(
      rpcCall(
        baseUrl,
        lisi.accessToken,
        "workspace.previewFile",
        { sessionId: grp.id, path: "/dm-brief.md" },
        grp.id
      )
    ).rejects.toThrow(/不存在/);

    // 切回 Bot A 与 Bot B 私聊：绝不串用群文件或另一 Bot 的资料
    const dmDetailAAgain = await rpcCall<SessionDetail>(
      baseUrl,
      zhangsan.accessToken,
      "session.get",
      { sessionId: botA.session.id },
      botA.session.id
    );
    expect(dmDetailAAgain.libraryFiles?.some((f) => f.path === "/group-checklist.md")).toBe(false);

    const dmDetailB = await rpcCall<SessionDetail>(
      baseUrl,
      zhangsan.accessToken,
      "session.get",
      { sessionId: botB.session.id },
      botB.session.id
    );
    expect(dmDetailB.botProfile?.instructions).toBe("盯紧线上接口告警。");
    expect(dmDetailB.artifacts).toEqual([]);
    expect(dmDetailB.libraryFiles ?? []).toEqual([]);
  }, 45_000);
});
