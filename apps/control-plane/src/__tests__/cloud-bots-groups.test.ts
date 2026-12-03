import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AuthTokensResponse,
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

async function setupCloudBotTestCluster() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-bots-"));
  const db = await createPgliteDatabase();
  await runControlPlaneMigrations(db);
  const sandboxManager = new LocalProcessSandboxLifecycleManager(path.join(tempDir, "sandboxes"));

  const cp = await createControlPlaneServer({
    db,
    sandboxManager,
    jwtSecret: "test-jwt-secret-cloud-bots-32-chars!!",
    encryptionKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    autoSyncModelCatalog: false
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

  await fetch(`${baseUrl}/api/admin/models`, {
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

  return { cp, db, baseUrl, adminAuth, zhangsan, lisi };
}

describe("cloud bots, long-term memory, group chat, inbox & decisions", () => {
  it("keeps 0011_bots_groups_and_inbox.sql strictly static DDL without dynamic SQL", async () => {
    const migrationPath = fileURLToPath(
      new URL("../../migrations/0011_bots_groups_and_inbox.sql", import.meta.url)
    );
    const sql = await fs.readFile(migrationPath, "utf8");
    expect(sql).toContain("ding.shichen");
    expect(sql).not.toMatch(/\bPREPARE\b/i);
    expect(sql).not.toMatch(/\bEXECUTE\b/i);
    expect(sql).not.toMatch(/\bDO\s+\$\$/i);
  });

  it(
    "supports creating bot, drafting from session, silent memory extraction, and editing in customize",
    async () => {
      const { baseUrl, zhangsan } = await setupCloudBotTestCluster();

    // 1. 普通云端对话后原位提炼可修改短稿并创建 Bot
    const directSess = await rpcCall<SessionSummary>(
      baseUrl,
      zhangsan.accessToken,
      "session.create",
      { title: "值班汇总约定" }
    );
    await rpcCall(
      baseUrl,
      zhangsan.accessToken,
      "session.send",
      { sessionId: directSess.id, content: "帮我每天汇总核心接口超时情况并按严重度排序" },
      directSess.id
    );
    await waitForCondition(
      () =>
        rpcCall<SessionDetail>(
          baseUrl,
          zhangsan.accessToken,
          "session.get",
          { sessionId: directSess.id },
          directSess.id
        ),
      (d) => d.session.status === "idle" && d.events.some((e) => e.event.type === "message.completed")
    );

    const draft = await rpcCall<{ suggestedName: string; draftInstructions: string }>(
      baseUrl,
      zhangsan.accessToken,
      "bot.draftFromSession",
      { sessionId: directSess.id },
      directSess.id
    );
    expect(draft.suggestedName).toBeTruthy();
    expect(draft.draftInstructions).toContain("核心接口超时");

    const created = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      zhangsan.accessToken,
      "bot.create",
      {
        name: "值班助手",
        instructions: draft.draftInstructions,
        sourceSessionId: directSess.id
      }
    );
    expect(created.bot.name).toBe("值班助手");
    expect(created.session.kind).toBe("bot_dm");

    // 2. 验证默认无虚拟桌面画面（vncAvailable === false）
    const dmDetailBefore = await rpcCall<SessionDetail>(
      baseUrl,
      zhangsan.accessToken,
      "session.get",
      { sessionId: created.session.id },
      created.session.id
    );
    expect(dmDetailBefore.environment?.vncAvailable).toBe(false);

    // 3. 在一对一对话里交代偏好，后台静默提取长期记忆且后续轮次生效
    await rpcCall(
      baseUrl,
      zhangsan.accessToken,
      "session.send",
      {
        sessionId: created.session.id,
        content: "记住以后输出一律不超过三条要点"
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
      (d) => d.events.some((e) => e.event.type === "message.completed")
    );
    // 事件流不产生任何工具步骤或记忆整理动态流
    expect(dmAfterTurn1.events.every((e) => !e.event.type.startsWith("tool."))).toBe(true);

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
      (d) => d.events.filter((e) => e.event.type === "message.completed").length >= 2
    );
    const lastCompleted = [...dmAfterTurn2.events]
      .reverse()
      .find((e) => e.event.type === "message.completed");
    expect(
      lastCompleted?.event.type === "message.completed" ? lastCompleted.event.content : ""
    ).toContain("附带负责人姓名");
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
      (d) => d.events.some((e) => e.event.type === "message.completed")
    );
    const botReplies = afterRoutineChat.events.filter((e) => e.event.type === "message.completed");
    expect(botReplies.length).toBeGreaterThanOrEqual(1);
    const routineReply = botReplies[0]!;
    if (routineReply.event.type === "message.completed") {
      expect(routineReply.event.sender?.name).toBe("发布助手");
      expect(routineReply.event.content).toContain("记下");
    }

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
});
