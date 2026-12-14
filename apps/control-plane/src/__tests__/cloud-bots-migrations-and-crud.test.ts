import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { key } from "@tracking-harness/superagent-core";
import type {
  AuthTokensResponse,
  BotAvatarUploadResponse,
  BotDetail,
  BotSummary,
  SessionDetail,
  SessionSummary
} from "@tracking-harness/protocol";
import {
  registerCloudBotCleanup,
  rpcCall,
  waitForCondition,
  setupSuperagentCluster,
  SAMPLE_PNG_BASE64
} from "./helpers/cloud-bots-helpers.js";

registerCloudBotCleanup();

describe("Super-agent Cloud Bot migrations, CRUD, avatars & admin governance", () => {
  it("enforces static DDL migration guard across all migration files including 0017", async () => {
    const migrationsDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../migrations"
    );
    const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
    expect(files).toContain("0017_superagent_engine.sql");
    expect(files).toContain("0018_user_dm_sessions.sql");
    expect(files).toContain("0019_bot_admin_status.sql");
    expect(files).toContain("0020_cloud_one_click_connections.sql");
    expect(files).toContain("0023_chat_message_search.sql");
    expect(files).toContain("0027_remove_bot_sharing.sql");
    expect(files).toContain("0035_sa_triggers_group_addressing.sql");

    for (const file of files) {
      const sql = await fs.readFile(path.join(migrationsDir, file), "utf8");
      expect(sql).not.toMatch(/\bPREPARE\b/i);
      expect(sql).not.toMatch(/\bEXECUTE\b/i);
      expect(sql).not.toMatch(/\bDO\s+\$\$/i);
      // Expand-Contract：禁止在 Expand 阶段直接 DROP 旧表 cc_bot_inbox / cc_bot_decisions
      expect(sql).not.toMatch(/\bDROP\s+TABLE\b.*\bcc_bot_(?:inbox|decisions)\b/i);
    }

    const sql17 = await fs.readFile(path.join(migrationsDir, "0017_superagent_engine.sql"), "utf8");
    expect(sql17).toContain("ding.shichen");
    expect(sql17).toContain("sa_tickets");
    expect(sql17).toContain("sa_effects");
    expect(sql17).toContain("sa_outbox");
    expect(sql17).toContain("uq_cc_cloud_sessions_bot_dm");

    const sql18 = await fs.readFile(path.join(migrationsDir, "0018_user_dm_sessions.sql"), "utf8");
    expect(sql18).toContain("ding.shichen");
    expect(sql18).toContain("user_dm");
    expect(sql18).toContain("uq_cc_cloud_sessions_user_dm_pair");
    expect(sql18).toContain("cleared_before_seq");
    expect(sql18).toContain("cc_chat_attachments");

    const sql19 = await fs.readFile(path.join(migrationsDir, "0019_bot_admin_status.sql"), "utf8");
    expect(sql19).toContain("ding.shichen");
    expect(sql19).toContain("status");
    expect(sql19).toContain("disabled_at");
    expect(sql19).toContain("disabled_by_user_id");

    const sql20 = await fs.readFile(
      path.join(migrationsDir, "0020_cloud_one_click_connections.sql"),
      "utf8"
    );
    expect(sql20).toContain("ding.shichen");
    expect(sql20).toContain("provider_id");
    expect(sql20).toContain("auth_method");
    expect(sql20).toContain("account_login");
    expect(sql20).toContain("loopback_uri");

    const sql23 = await fs.readFile(
      path.join(migrationsDir, "0023_chat_message_search.sql"),
      "utf8"
    );
    expect(sql23).toContain("ding.shichen");
    expect(sql23).toContain("event_type");
    expect(sql23).toContain("search_text");
    expect(sql23).toContain("idx_cc_chat_events_searchable");

    const sql35 = await fs.readFile(
      path.join(migrationsDir, "0035_sa_triggers_group_addressing.sql"),
      "utf8"
    );
    expect(sql35).toContain("ding.shichen");
    expect(sql35).toContain("sa_triggers_addressed_check");
    expect(sql35).toContain("'all'");
    expect(sql35).toContain("'open'");
  });

  it("supports Router/Worker org model stratification, Bot CRUD/sharing/avatar ACL, idempotent DM creation, and P0 group/preference fixes", async () => {
    const { baseUrl, adminAuth, org, workerModel, routerModel, alice, bob, db } =
      await setupSuperagentCluster();

    expect(org.botModelId).toBe(workerModel.id);
    expect(org.botRouterModelId).toBe(routerModel.id);
    expect(org.botRouterReasoningEffort).toBe("low");
    expect(org.botMaxWorkers).toBe(4);

    // 越界 botMaxWorkers 校验
    const badOrgRes = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ botMaxWorkers: 99 })
    });
    expect(badOrgRes.status).toBe(400);

    // 上传自定义头像
    const avatarRes = await fetch(`${baseUrl}/api/bot-avatars`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        contentBase64: SAMPLE_PNG_BASE64,
        mimeType: "image/png"
      })
    });
    expect(avatarRes.status).toBe(200);
    const uploadedAvatar = (await avatarRes.json()) as BotAvatarUploadResponse;

    // 张三创建 Bot
    const created = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      {
        name: "研发助手",
        instructions: "负责排查构建与测试问题",
        avatar: { kind: "upload", avatarId: uploadedAvatar.avatarId }
      }
    );
    expect(created.bot.name).toBe("研发助手");
    expect(created.bot.isOwner).toBe(true);
    expect(created.session.kind).toBe("bot_dm");

    // 李四看不到张三的 Bot 且无法访问其头像，也无法私聊或拉入群聊
    const bobBotsBefore = await rpcCall<BotSummary[]>(baseUrl, bob.accessToken, "bot.list");
    expect(bobBotsBefore).toHaveLength(0);
    const bobAvatarDenied = await fetch(`${baseUrl}${uploadedAvatar.url}`, {
      headers: { Authorization: `Bearer ${bob.accessToken}` }
    });
    expect(bobAvatarDenied.status).toBe(403);
    await expect(
      rpcCall(baseUrl, bob.accessToken, "bot.get", { botId: created.bot.id })
    ).rejects.toThrow(/无权/);
    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.create", { kind: "bot_dm", botId: created.bot.id })
    ).rejects.toThrow(/仅 Bot 创建者|无权/);
    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.create", {
        kind: "group",
        title: "越权拉群",
        participantBotIds: [created.bot.id]
      })
    ).rejects.toThrow(/无权/);

    // #423: bot.update 不再接受 shareScope / sharedUserIds，显式返回参数无效错误
    await expect(
      rpcCall(baseUrl, alice.accessToken, "bot.update", {
        botId: created.bot.id,
        shareScope: "users",
        sharedUserIds: [bob.user.id]
      })
    ).rejects.toThrow(/参数无效/);

    // Bot 私聊不可直接 session.delete
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.delete", { sessionId: created.bot.dmSessionId })
    ).rejects.toThrow(/不可单独删除/);

    // 群聊权限与个人置顶/归档隔离（P0）：由所属人拉入群聊后，李四在群内可查看该 Bot 头像，但仍不能私聊该 Bot
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "核心研发群",
      participantUserIds: [bob.user.id],
      participantBotIds: [created.bot.id]
    });
    const bobAvatarInGroup = await fetch(`${baseUrl}${uploadedAvatar.url}`, {
      headers: { Authorization: `Bearer ${bob.accessToken}` }
    });
    expect(bobAvatarInGroup.status).toBe(200);
    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.create", { kind: "bot_dm", botId: created.bot.id })
    ).rejects.toThrow(/仅 Bot 创建者|无权/);

    // 普通成员（李四）不能改群名、不能解散群聊
    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.update", {
        sessionId: group.id,
        title: "李四擅自改名"
      })
    ).rejects.toThrow(/群主/);
    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.delete", { sessionId: group.id })
    ).rejects.toThrow(/群主/);

    // 张三置顶群聊不影响李四的置顶状态
    await rpcCall(baseUrl, alice.accessToken, "session.update", {
      sessionId: group.id,
      isPinned: true
    });
    const aliceList = await rpcCall<SessionSummary[]>(baseUrl, alice.accessToken, "session.list");
    const bobList = await rpcCall<SessionSummary[]>(baseUrl, bob.accessToken, "session.list");
    expect(aliceList.find((s) => s.id === group.id)?.isPinned).toBe(true);
    expect(bobList.find((s) => s.id === group.id)?.isPinned).toBe(false);

    // 群主可以正常解散群聊，Bot 创建者可级联删除 Bot
    const delGroup = await rpcCall<{ deleted: boolean }>(
      baseUrl,
      alice.accessToken,
      "session.delete",
      { sessionId: group.id }
    );
    expect(delGroup.deleted).toBe(true);

    const delBot = await rpcCall<{ deleted: boolean }>(baseUrl, alice.accessToken, "bot.delete", {
      botId: created.bot.id
    });
    expect(delBot.deleted).toBe(true);
  }, 30_000);

  it("reports unavailable organization Bot models in both private and group chats (#366)", async () => {
    const { baseUrl, db, org, alice, bob } = await setupSuperagentCluster();
    const { bot } = await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
      name: "周报助手",
      instructions: "整理周报"
    });
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "周报群",
      participantUserIds: [bob.user.id],
      participantBotIds: [bot.id]
    });
    await db.query("UPDATE cc_organizations SET bot_model_id = NULL, bot_router_model_id = NULL WHERE id = $1", [org.id]);
    await db.query("UPDATE cc_models SET enabled = FALSE WHERE org_id = $1", [org.id]);

    for (const sessionId of [bot.dmSessionId, group.id]) {
      await rpcCall(baseUrl, alice.accessToken, "session.send", { sessionId, content: "@周报助手请看一下" });
      const result = await waitForCondition(
        () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId }),
        (detail) => detail.events.some(({ event }) => event.type === "bot.notice" && event.reason === "run_failed")
      );
      expect(result.events.map(({ event }) => event)).toContainEqual(expect.objectContaining({
        type: "bot.notice",
        reason: "run_failed",
        content: expect.stringContaining("尚未配置可用的 Bot 运行模型")
      }));
    }
  }, 30_000);

  it("supports preset/upload/preset avatar switching (#340) and commits bot.delete DB cleanup before slow sandbox teardown (#342)", async () => {
    const { baseUrl, sandboxManager, alice } = await setupSuperagentCluster();

    // #340: 上传 PNG -> 创建上传头像 Bot -> 切回预置头像后旧头像资源被回收 -> 再创建预置头像 Bot
    const avatarRes = await fetch(`${baseUrl}/api/bot-avatars`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        contentBase64: SAMPLE_PNG_BASE64,
        mimeType: "image/png"
      })
    });
    expect(avatarRes.status).toBe(200);
    const uploadedAvatar = (await avatarRes.json()) as BotAvatarUploadResponse;

    const uploadBot = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      {
        name: "头像切换助手",
        instructions: "测试头像往返切换",
        avatar: { kind: "upload", avatarId: uploadedAvatar.avatarId }
      }
    );
    expect(uploadBot.bot.avatar).toEqual({
      kind: "upload",
      avatarId: uploadedAvatar.avatarId,
      url: uploadedAvatar.url
    });

    const revertedBot = await rpcCall<BotDetail>(baseUrl, alice.accessToken, "bot.update", {
      botId: uploadBot.bot.id,
      avatar: { kind: "preset", presetId: "feather", color: "sage" }
    });
    expect(revertedBot.avatar).toEqual({
      kind: "preset",
      presetId: "feather",
      color: "sage"
    });
    const staleAvatarRes = await fetch(`${baseUrl}${uploadedAvatar.url}`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(staleAvatarRes.status).toBe(404);

    // #342: 模拟沙箱清理尚未完成，bot.delete 已先提交数据库删除，并发 bot.list 与建群立即不可见且拒收已删 Bot
    const origRemoveSandbox = sandboxManager.removeSandbox.bind(sandboxManager);
    let releaseTeardown!: () => void;
    const teardownGate = new Promise<void>((resolve) => {
      releaseTeardown = resolve;
    });
    sandboxManager.removeSandbox = async (spaceId: string, purgeVolumes?: boolean) => {
      await teardownGate;
      return origRemoveSandbox(spaceId, purgeVolumes);
    };

    const deletePromise = rpcCall<{ deleted: boolean }>(
      baseUrl,
      alice.accessToken,
      "bot.delete",
      { botId: uploadBot.bot.id }
    );

    const botsDuringTeardown = await waitForCondition(
      () => rpcCall<BotSummary[]>(baseUrl, alice.accessToken, "bot.list"),
      (list) => !list.some((b) => b.id === uploadBot.bot.id),
      5_000
    );
    expect(botsDuringTeardown.some((b) => b.id === uploadBot.bot.id)).toBe(false);

    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.create", {
        kind: "group",
        title: "已删 Bot 拦截群",
        participantUserIds: [],
        participantBotIds: [uploadBot.bot.id]
      })
    ).rejects.toThrow();

    releaseTeardown();
    const deleteRes = await deletePromise;
    expect(deleteRes.deleted).toBe(true);
  }, 30_000);

  it("supports admin org-wide Bot listing, read-only profile isolation, RBAC, admin disable/enable enforcement, and admin cascade delete (#373)", async () => {
    const { baseUrl, adminAuth, alice, bob, db, sandboxManager } = await setupSuperagentCluster();

    // 额外创建一个只读审计员用于 RBAC 校验
    const createAuditorRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "auditor@sa.test",
        displayName: "王审计",
        password: "AuditorPassword123!",
        orgRole: "auditor"
      })
    });
    expect(createAuditorRes.status).toBe(201);
    const auditorLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "auditor@sa.test", password: "AuditorPassword123!" })
    });
    expect(auditorLogin.status).toBe(200);
    const auditorAuth = (await auditorLogin.json()) as AuthTokensResponse;

    // 1. Alice 创建 2 只 Bot，Bob 创建 1 只 Bot
    const botA1 = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "发布巡检官",
        instructions: "负责核对发布清单与构建产物。"
      })
    ).bot;
    await new Promise((r) => setTimeout(r, 25));
    const botA2 = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "文档小助手",
        instructions: "整理接口变更摘要。"
      })
    ).bot;
    await new Promise((r) => setTimeout(r, 25));
    const botB1 = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, bob.accessToken, "bot.create", {
        name: "值班管家",
        instructions: "跟进值班告警。"
      })
    ).bot;

    // 给 botA1 写入长期记忆；Alice 建群拉入 Bob 与 botA1，再由 Bob 将自己的 botB1 拉入群聊
    await db.query("UPDATE cc_bots SET memory_content = $1 WHERE id = $2", [
      "绝密长期记忆正文：不应在中控接口泄漏",
      botA1.id
    ]);
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "联调协同群",
      participantUserIds: [bob.user.id],
      participantBotIds: [botA1.id]
    });
    await rpcCall<SessionSummary>(baseUrl, bob.accessToken, "session.updateParticipants", {
      sessionId: group.id,
      addBotIds: [botB1.id]
    });

    // 2. /api/admin/users 返回精确 botCount，普通成员通讯录 /api/org/members 不暴露该字段
    const adminUsersRes = await fetch(`${baseUrl}/api/admin/users?limit=20&offset=0`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(adminUsersRes.status).toBe(200);
    const adminUsersJson = (await adminUsersRes.json()) as {
      items: Array<{ userId: string; botCount?: number }>;
    };
    expect(adminUsersJson.items.find((m) => m.userId === alice.user.id)?.botCount).toBe(2);
    expect(adminUsersJson.items.find((m) => m.userId === bob.user.id)?.botCount).toBe(1);
    expect(adminUsersJson.items.find((m) => m.userId === auditorAuth.user.id)?.botCount).toBe(0);

    const orgDirRes = await fetch(`${baseUrl}/api/me/org-members?limit=20&offset=0`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(orgDirRes.status).toBe(200);
    const orgDirJson = (await orgDirRes.json()) as { items: Array<Record<string, unknown>> };
    for (const item of orgDirJson.items) {
      expect(item).not.toHaveProperty("botCount");
    }

    // 3. 普通成员无权访问 /api/admin/bots*
    const memberListBotsRes = await fetch(`${baseUrl}/api/admin/bots`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(memberListBotsRes.status).toBe(403);
    const memberProfileRes = await fetch(`${baseUrl}/api/admin/bots/${botA1.id}`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(memberProfileRes.status).toBe(403);

    // 4. 管理员与审计员均可分页查看组织内全部 Bot（默认最新排序），支持名称搜索与所属人筛选
    const page1Res = await fetch(`${baseUrl}/api/admin/bots?limit=2&offset=0`, {
      headers: { Authorization: `Bearer ${auditorAuth.accessToken}` }
    });
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      items: Array<{
        id: string;
        name: string;
        ownerUserId: string;
        ownerBotCount: number;
        status: string;
        healthIssue: string | null;
      }>;
      total: number;
    };
    expect(page1.total).toBe(3);
    expect(page1.items.map((x) => x.id)).toEqual([botB1.id, botA2.id]);
    expect(page1.items[0]!.ownerBotCount).toBe(1);
    expect(page1.items[1]!.ownerBotCount).toBe(2);
    expect(page1.items[0]!.healthIssue).toBeNull();

    const filterAliceRes = await fetch(
      `${baseUrl}/api/admin/bots?ownerUserId=${encodeURIComponent(alice.user.id)}&query=${encodeURIComponent("巡检")}`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(filterAliceRes.status).toBe(200);
    const filterAlice = (await filterAliceRes.json()) as {
      items: Array<{ id: string; ownerBotCount: number }>;
      total: number;
    };
    expect(filterAlice.total).toBe(1);
    expect(filterAlice.items[0]!.id).toBe(botA1.id);
    expect(filterAlice.items[0]!.ownerBotCount).toBe(2);

    // 5. 资料查看仅返回名称/所属人/职责等基础字段，绝不暴露长期记忆或引擎字段
    const profileRes = await fetch(`${baseUrl}/api/admin/bots/${botA1.id}`, {
      headers: { Authorization: `Bearer ${auditorAuth.accessToken}` }
    });
    expect(profileRes.status).toBe(200);
    const profile = (await profileRes.json()) as Record<string, unknown>;
    expect(profile.name).toBe("发布巡检官");
    expect(profile.ownerUserId).toBe(alice.user.id);
    expect(profile.ownerBotCount).toBe(2);
    expect(profile.instructions).toBe("负责核对发布清单与构建产物。");
    expect(profile).not.toHaveProperty("shareScope");
    expect(profile).not.toHaveProperty("memoryContent");
    expect(profile).not.toHaveProperty("runtimeSpaceId");
    expect(profile).not.toHaveProperty("dmSessionId");
    expect(JSON.stringify(profile)).not.toContain("绝密长期记忆正文");

    // 6. 审计员不可执行停用/启用/删除
    expect(
      (
        await fetch(`${baseUrl}/api/admin/bots/${botA1.id}/disable`, {
          method: "POST",
          headers: { Authorization: `Bearer ${auditorAuth.accessToken}` }
        })
      ).status
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/api/admin/bots/${botA1.id}/enable`, {
          method: "POST",
          headers: { Authorization: `Bearer ${auditorAuth.accessToken}` }
        })
      ).status
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/api/admin/bots/${botA1.id}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${auditorAuth.accessToken}` }
        })
      ).status
    ).toBe(403);

    // 7. 管理员停用 botA1：成员侧不再可见/可聊/可改/可拉群，群内 @botA1 不再处理，创建者不能自解
    const disableRes = await fetch(`${baseUrl}/api/admin/bots/${botA1.id}/disable`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(disableRes.status).toBe(200);
    const disabledProfile = (await disableRes.json()) as { status: string; disabledAt: string | null };
    expect(disabledProfile.status).toBe("disabled");
    expect(disabledProfile.disabledAt).toBeTruthy();

    // 成员侧 bot.list 与 session.list 不再出现 botA1 与其私聊
    const aliceBotsDisabled = await rpcCall<BotSummary[]>(baseUrl, alice.accessToken, "bot.list");
    expect(aliceBotsDisabled.map((b) => b.id)).toEqual([botA2.id]);
    const bobBotsDisabled = await rpcCall<BotSummary[]>(baseUrl, bob.accessToken, "bot.list");
    expect(bobBotsDisabled.map((b) => b.id)).toEqual([botB1.id]);

    const aliceSessionsDisabled = await rpcCall<SessionSummary[]>(
      baseUrl,
      alice.accessToken,
      "session.list"
    );
    expect(aliceSessionsDisabled.some((s) => s.id === botA1.dmSessionId)).toBe(false);

    // 创建者不能查看、修改、发私聊消息或拉入新群
    await expect(
      rpcCall(baseUrl, alice.accessToken, "bot.get", { botId: botA1.id })
    ).rejects.toThrow(/停用/);
    await expect(
      rpcCall(baseUrl, alice.accessToken, "bot.update", { botId: botA1.id, name: "试图自解" })
    ).rejects.toThrow(/停用/);
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.create", { kind: "bot_dm", botId: botA1.id })
    ).rejects.toThrow(/停用/);
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.send", {
        sessionId: botA1.dmSessionId,
        content: "停用后尝试私聊"
      })
    ).rejects.toThrow(/停用/);
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.create", {
        kind: "group",
        title: "包含已停用 Bot 的群",
        participantBotIds: [botA1.id]
      })
    ).rejects.toThrow(/停用/);

    // 群内 @发布巡检官 不会为 botA1 生成 Trigger 或回复，而 @值班管家 正常工作
    const groupMentionDisabled = await rpcCall<{ messageId: string }>(
      baseUrl,
      bob.accessToken,
      "session.send",
      {
        sessionId: group.id,
        content: "@发布巡检官 [sa-answer] 请核对一下"
      }
    );
    await new Promise((r) => setTimeout(r, 450));
    const disabledTriggers = await db.query<{ id: string }>(
      "SELECT id FROM sa_triggers WHERE bot_id = $1 AND id = $2",
      [botA1.id, key("chat", botA1.id, groupMentionDisabled.messageId)]
    );
    expect(disabledTriggers.rows).toHaveLength(0);

    // 管理员按状态筛选「已停用」仅命中 botA1
    const disabledListRes = await fetch(`${baseUrl}/api/admin/bots?status=disabled`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(disabledListRes.status).toBe(200);
    const disabledList = (await disabledListRes.json()) as {
      items: Array<{ id: string; status: string }>;
      total: number;
    };
    expect(disabledList.total).toBe(1);
    expect(disabledList.items[0]!.id).toBe(botA1.id);

    // 8. 管理员重新启用 botA1：成员侧与群内交互恢复正常
    const enableRes = await fetch(`${baseUrl}/api/admin/bots/${botA1.id}/enable`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(enableRes.status).toBe(200);
    const enabledProfile = (await enableRes.json()) as { status: string; disabledAt: string | null };
    expect(enabledProfile.status).toBe("active");
    expect(enabledProfile.disabledAt).toBeNull();

    const aliceBotsEnabled = await rpcCall<BotSummary[]>(baseUrl, alice.accessToken, "bot.list");
    expect(aliceBotsEnabled.map((b) => b.id)).toEqual([botA1.id, botA2.id]);
    const reopenedDm = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "bot_dm",
      botId: botA1.id
    });
    expect(reopenedDm.id).toBe(botA1.dmSessionId);

    // 9. 验证异常沙箱或投递出错时返回 healthIssue，正常时为 null（设置未来 due_at 模拟退避重试中，避免被后台 80ms effects 轮询消费）
    await db.query(
      `INSERT INTO sa_effects (bot_id, kind, key, payload, last_error, due_at)
       VALUES ($1, 'delivery', 'err_test', '{}'::jsonb, '投递失败测试', NOW() + INTERVAL '10 minutes')
       ON CONFLICT (bot_id, kind, key) DO UPDATE
       SET last_error = EXCLUDED.last_error, due_at = EXCLUDED.due_at`,
      [botA2.id]
    );
    const errListRes = await fetch(`${baseUrl}/api/admin/bots?query=${encodeURIComponent("文档小助手")}`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    const errList = (await errListRes.json()) as {
      items: Array<{ id: string; healthIssue: string | null }>;
    };
    expect(errList.items[0]!.healthIssue).toBe("error");
    await db.query("DELETE FROM sa_effects WHERE bot_id = $1 AND key = 'err_test'", [botA2.id]);

    // 10. 管理员代为删除 Alice 的 botA1：不可恢复、私聊删除、群聊中移出
    const deleteRes = await fetch(`${baseUrl}/api/admin/bots/${botA1.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toEqual({ deleted: true });

    expect(
      (
        await fetch(`${baseUrl}/api/admin/bots/${botA1.id}`, {
          headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
        })
      ).status
    ).toBe(404);

    // 一对一对话已删除，群聊成员中已移出 botA1
    const dmLeft = await db.query<{ id: string }>(
      "SELECT id FROM cc_cloud_sessions WHERE bot_id = $1 AND kind = 'bot_dm'",
      [botA1.id]
    );
    expect(dmLeft.rows).toHaveLength(0);

    const groupAfterDel = await rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(groupAfterDel.session.participants?.some((p) => p.type === "bot" && p.id === botA1.id)).toBe(
      false
    );
    expect(groupAfterDel.session.participants?.some((p) => p.type === "bot" && p.id === botB1.id)).toBe(
      true
    );

    // 审计日志已记录 bot.disable / bot.enable / bot.delete
    const auditLogsRes = await fetch(`${baseUrl}/api/admin/audit-logs?targetType=bot&limit=20`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(auditLogsRes.status).toBe(200);
    const auditLogs = (await auditLogsRes.json()) as { items: Array<{ action: string; targetId: string }> };
    const actionsForBotA1 = auditLogs.items
      .filter((l) => l.targetId === botA1.id)
      .map((l) => l.action);
    expect(actionsForBotA1).toContain("bot.disable");
    expect(actionsForBotA1).toContain("bot.enable");
    expect(actionsForBotA1).toContain("bot.delete");
    void sandboxManager;
  }, 40_000);

  it("disables a member's active bots on member disable without auto-restoring them on member re-enable (#380)", async () => {
    const { baseUrl, adminAuth, alice, bob, db } = await setupSuperagentCluster();

    // 1. Alice 创建 3 只 Bot，Bob 创建 1 只 Bot
    const botA1 = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "共享巡检官",
        instructions: "核对线上发布清单。"
      })
    ).bot;
    await new Promise((r) => setTimeout(r, 20));
    const botA2 = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "私人笔记助手",
        instructions: "整理会议纪要。"
      })
    ).bot;
    await new Promise((r) => setTimeout(r, 20));
    const botA3 = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "历史归档助手",
        instructions: "此前已手动停用。"
      })
    ).bot;
    await new Promise((r) => setTimeout(r, 20));
    const botB1 = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, bob.accessToken, "bot.create", {
        name: "Bob 协同助手",
        instructions: "负责值班响应。"
      })
    ).bot;

    // Alice 建群拉入 Bob 与 botA1，Bob 将自己的 botB1 加入群聊
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "成员禁用联动群",
      participantUserIds: [bob.user.id],
      participantBotIds: [botA1.id]
    });
    await rpcCall<SessionSummary>(baseUrl, bob.accessToken, "session.updateParticipants", {
      sessionId: group.id,
      addBotIds: [botB1.id]
    });

    // 在禁用 Alice 之前，先由管理员单独停用 botA3，记录其 disabledAt
    const preDisableA3Res = await fetch(`${baseUrl}/api/admin/bots/${botA3.id}/disable`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(preDisableA3Res.status).toBe(200);
    const preDisabledA3 = (await preDisableA3Res.json()) as { disabledAt: string | null };
    expect(preDisabledA3.disabledAt).toBeTruthy();

    // 校验 /api/admin/users 返回准确 botCount 与 activeBotCount，普通成员目录不暴露这两个字段
    const usersBeforeRes = await fetch(`${baseUrl}/api/admin/users?limit=20&offset=0`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(usersBeforeRes.status).toBe(200);
    const usersBefore = (await usersBeforeRes.json()) as {
      items: Array<{ userId: string; botCount?: number; activeBotCount?: number }>;
    };
    const aliceRowBefore = usersBefore.items.find((m) => m.userId === alice.user.id);
    const bobRowBefore = usersBefore.items.find((m) => m.userId === bob.user.id);
    expect(aliceRowBefore?.botCount).toBe(3);
    expect(aliceRowBefore?.activeBotCount).toBe(2);
    expect(bobRowBefore?.botCount).toBe(1);
    expect(bobRowBefore?.activeBotCount).toBe(1);

    const dirRes = await fetch(`${baseUrl}/api/me/org-members?limit=20&offset=0`, {
      headers: { Authorization: `Bearer ${bob.accessToken}` }
    });
    expect(dirRes.status).toBe(200);
    const dirJson = (await dirRes.json()) as { items: Array<Record<string, unknown>> };
    for (const item of dirJson.items) {
      expect(item).not.toHaveProperty("botCount");
      expect(item).not.toHaveProperty("activeBotCount");
    }

    // 2. 管理员禁用 Alice：其名下此前活跃的 botA1、botA2 一并停用；botA3 不覆写原停用记录；Bob 的 botB1 不受影响
    const disableAliceRes = await fetch(`${baseUrl}/api/admin/users/${alice.user.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ status: "disabled" })
    });
    expect(disableAliceRes.status).toBe(200);
    const disabledAlice = (await disableAliceRes.json()) as {
      userStatus: string;
      botCount?: number;
      activeBotCount?: number;
    };
    expect(disabledAlice.userStatus).toBe("disabled");
    expect(disabledAlice.botCount).toBe(3);
    expect(disabledAlice.activeBotCount).toBe(0);

    // 核对中控 Bot 名单按所属人与「已停用」筛选可看到 Alice 全部 3 只 Bot
    const aliceDisabledBotsRes = await fetch(
      `${baseUrl}/api/admin/bots?ownerUserId=${encodeURIComponent(alice.user.id)}&status=disabled`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(aliceDisabledBotsRes.status).toBe(200);
    const aliceDisabledBots = (await aliceDisabledBotsRes.json()) as {
      items: Array<{ id: string; status: string }>;
      total: number;
    };
    expect(aliceDisabledBots.total).toBe(3);
    expect(aliceDisabledBots.items.map((b) => b.id).sort()).toEqual(
      [botA1.id, botA2.id, botA3.id].sort()
    );

    // 核对 botA3 的 disabledAt 保持原值且未产生重复 bot.disable 审计，botA1/botA2 记录了 owner_disabled 原因
    const botA3ProfileAfterRes = await fetch(`${baseUrl}/api/admin/bots/${botA3.id}`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    const botA3ProfileAfter = (await botA3ProfileAfterRes.json()) as { disabledAt: string | null };
    expect(botA3ProfileAfter.disabledAt).toBe(preDisabledA3.disabledAt);

    const runtimePausedRes = await db.query<{ bot_id: string; paused: boolean }>(
      "SELECT bot_id, paused FROM sa_bot_runtime WHERE bot_id = ANY($1::text[])",
      [[botA1.id, botA2.id, botB1.id]]
    );
    const pausedMap = new Map(runtimePausedRes.rows.map((r) => [r.bot_id, r.paused]));
    expect(pausedMap.get(botA1.id)).toBe(true);
    expect(pausedMap.get(botA2.id)).toBe(true);
    expect(pausedMap.get(botB1.id)).toBe(false);

    const auditLogsRes = await fetch(`${baseUrl}/api/admin/audit-logs?targetType=bot&limit=30`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(auditLogsRes.status).toBe(200);
    const auditLogs = (await auditLogsRes.json()) as {
      items: Array<{ action: string; targetId: string; detailJson?: Record<string, unknown> }>;
    };
    const botA1Disables = auditLogs.items.filter(
      (l) => l.targetId === botA1.id && l.action === "bot.disable"
    );
    const botA2Disables = auditLogs.items.filter(
      (l) => l.targetId === botA2.id && l.action === "bot.disable"
    );
    const botA3Disables = auditLogs.items.filter(
      (l) => l.targetId === botA3.id && l.action === "bot.disable"
    );
    expect(botA1Disables).toHaveLength(1);
    expect(botA1Disables[0]?.detailJson?.reason).toBe("owner_disabled");
    expect(botA2Disables).toHaveLength(1);
    expect(botA2Disables[0]?.detailJson?.reason).toBe("owner_disabled");
    expect(botA3Disables).toHaveLength(1);

    // Bob 侧只保留自己的 botB1；群聊中 @共享巡检官 不再生成 Trigger，Bob 自己的 botB1 仍正常
    const bobBotsAfterDisable = await rpcCall<BotSummary[]>(baseUrl, bob.accessToken, "bot.list");
    expect(bobBotsAfterDisable.map((b) => b.id)).toEqual([botB1.id]);

    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.create", { kind: "bot_dm", botId: botA1.id })
    ).rejects.toThrow(/仅 Bot 创建者|无权/);

    const groupMention = await rpcCall<{ messageId: string }>(
      baseUrl,
      bob.accessToken,
      "session.send",
      {
        sessionId: group.id,
        content: "@共享巡检官 [sa-answer] 请核对状态"
      }
    );
    await new Promise((r) => setTimeout(r, 450));
    const triggersAfterDisable = await db.query<{ id: string }>(
      "SELECT id FROM sa_triggers WHERE bot_id = $1 AND id = $2",
      [botA1.id, key("chat", botA1.id, groupMention.messageId)]
    );
    expect(triggersAfterDisable.rows).toHaveLength(0);

    // 3. 管理员重新启用 Alice：其名下 Bot 保持停用，不会自动恢复，创建者不能自行解开
    const reenableAliceRes = await fetch(`${baseUrl}/api/admin/users/${alice.user.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ status: "active" })
    });
    expect(reenableAliceRes.status).toBe(200);
    const reenabledAlice = (await reenableAliceRes.json()) as {
      userStatus: string;
      botCount?: number;
      activeBotCount?: number;
    };
    expect(reenabledAlice.userStatus).toBe("active");
    expect(reenabledAlice.botCount).toBe(3);
    expect(reenabledAlice.activeBotCount).toBe(0);

    const aliceReloginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@sa.test", password: "MemberPassword123!" })
    });
    expect(aliceReloginRes.status).toBe(200);
    const aliceReauthed = (await aliceReloginRes.json()) as AuthTokensResponse;

    const aliceBotsAfterReenable = await rpcCall<BotSummary[]>(
      baseUrl,
      aliceReauthed.accessToken,
      "bot.list"
    );
    expect(aliceBotsAfterReenable.map((b) => b.id)).toEqual([]);

    await expect(
      rpcCall(baseUrl, aliceReauthed.accessToken, "bot.get", { botId: botA1.id })
    ).rejects.toThrow(/停用/);
    await expect(
      rpcCall(baseUrl, aliceReauthed.accessToken, "bot.update", {
        botId: botA1.id,
        name: "尝试自行恢复"
      })
    ).rejects.toThrow(/停用/);
    await expect(
      rpcCall(baseUrl, aliceReauthed.accessToken, "session.send", {
        sessionId: botA1.dmSessionId,
        content: "重启用后尝试私聊"
      })
    ).rejects.toThrow(/停用/);
    await expect(
      rpcCall(baseUrl, aliceReauthed.accessToken, "session.create", { kind: "bot_dm", botId: botA1.id })
    ).rejects.toThrow(/停用/);

    // 4. 管理员手动重新启用 botA1 后恢复正常，botA2 仍停用，activeBotCount 更新为 1
    const enableBotA1Res = await fetch(`${baseUrl}/api/admin/bots/${botA1.id}/enable`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(enableBotA1Res.status).toBe(200);

    const aliceBotsAfterBotEnable = await rpcCall<BotSummary[]>(
      baseUrl,
      aliceReauthed.accessToken,
      "bot.list"
    );
    expect(aliceBotsAfterBotEnable.map((b) => b.id)).toEqual([botA1.id]);
    const reopenedOwnerDm = await rpcCall<SessionSummary>(
      baseUrl,
      aliceReauthed.accessToken,
      "session.create",
      {
        kind: "bot_dm",
        botId: botA1.id
      }
    );
    expect(reopenedOwnerDm.id).toBe(botA1.dmSessionId);

    const usersAfterBotEnableRes = await fetch(`${baseUrl}/api/admin/users?limit=20&offset=0`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    const usersAfterBotEnable = (await usersAfterBotEnableRes.json()) as {
      items: Array<{ userId: string; botCount?: number; activeBotCount?: number }>;
    };
    const aliceRowFinal = usersAfterBotEnable.items.find((m) => m.userId === alice.user.id);
    expect(aliceRowFinal?.botCount).toBe(3);
    expect(aliceRowFinal?.activeBotCount).toBe(1);
  }, 40_000);

  it("removes bot sharing, hard-deletes legacy non-owner bot_dm via migration 0027, blocks non-owner DM/invite, and preserves group chat mentions (#423)", async () => {
    const { baseUrl, db, org, alice, bob } = await setupSuperagentCluster();

    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "研发值班官", instructions: "协助排查线上问题" }
    );
    expect(bot).not.toHaveProperty("shareScope");
    expect(bot).not.toHaveProperty("sharedUserIds");

    // 1. 模拟升级前历史库数据：share_scope='org'、cc_bot_shares、非所属人 bot_dm 会话、指针、记忆与 Super-agent 运行态记录
    const legacyBobDmId = "sess_legacy_bob_dm_423";
    await db.query("UPDATE cc_bots SET share_scope = 'org' WHERE id = $1", [bot.id]);
    await db.query(
      "INSERT INTO cc_bot_shares (bot_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [bot.id, bob.user.id]
    );
    await db.query(
      `INSERT INTO cc_cloud_sessions (id, org_id, owner_user_id, title, kind, bot_id, session_status, space_status)
       VALUES ($1, $2, $3, $4, 'bot_dm', $5, 'idle', 'stopped')`,
      [legacyBobDmId, org.id, bob.user.id, bot.name, bot.id]
    );
    await db.query(
      `INSERT INTO cc_session_participants (session_id, participant_type, participant_id, added_by_user_id)
       VALUES ($1, 'user', $2, $2), ($1, 'bot', $3, $2)`,
      [legacyBobDmId, bob.user.id, bot.id]
    );
    await db.query(
      `INSERT INTO cc_user_cloud_preferences (org_id, user_id, last_active_session_id, last_session_updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (org_id, user_id) DO UPDATE SET last_active_session_id = EXCLUDED.last_active_session_id`,
      [org.id, bob.user.id, legacyBobDmId]
    );
    await db.query(
      `INSERT INTO cc_bot_memories (bot_id, scope_type, scope_id, memory_content)
       VALUES ($1, 'user_dm', $2, '所属人记忆'), ($1, 'user_dm', $3, '历史被分享人记忆')`,
      [bot.id, alice.user.id, bob.user.id]
    );
    const legacyTriggerId = `trig_legacy_423`;
    await db.query(
      `INSERT INTO sa_triggers (id, bot_id, source, actor_id, human, addressed, conversation_id, text, value, at)
       VALUES ($1, $2, 'chat', $3, TRUE, 'direct', $4, '旧私聊消息', '{}'::jsonb, NOW())`,
      [legacyTriggerId, bot.id, bob.user.id, legacyBobDmId]
    );
    await db.query(
      `INSERT INTO sa_threads (bot_id, thread_key) VALUES ($1, $2)`,
      [bot.id, `chat:${legacyBobDmId}`]
    );
    await db.query(
      `INSERT INTO sa_outbox (id, bot_id, channel, kind, text, status)
       VALUES ('out_legacy_423', $1, $2::jsonb, 'reply', '旧回复', 'pending')`,
      [
        bot.id,
        JSON.stringify({
          source: "chat",
          thread: `chat:${legacyBobDmId}`,
          address: { sessionId: legacyBobDmId }
        })
      ]
    );

    // 即使在执行 0027 迁移之前，应用层也必须彻底屏蔽非所属人私聊列表、搜索、详情、深链与发送
    const bobSessionsBeforeMig = await rpcCall<SessionSummary[]>(
      baseUrl,
      bob.accessToken,
      "session.list"
    );
    expect(bobSessionsBeforeMig.some((s) => s.id === legacyBobDmId)).toBe(false);
    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.get", { sessionId: legacyBobDmId })
    ).rejects.toThrow(/无权访问/);
    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: legacyBobDmId,
        content: "尝试续聊旧私聊"
      })
    ).rejects.toThrow(/无权访问/);
    const resolveDenied = await fetch(
      `${baseUrl}/api/me/cloud-sessions/resolve?sessionId=${encodeURIComponent(legacyBobDmId)}`,
      { headers: { Authorization: `Bearer ${bob.accessToken}` } }
    );
    expect(resolveDenied.status).toBe(403);

    // 2. 执行静态迁移 0027：清空分享记录、重置 share_scope、硬删除历史非所属人 bot_dm 与其关联数据，保留所属人数据
    const migrationSql = await fs.readFile(
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../migrations/0027_remove_bot_sharing.sql"
      ),
      "utf8"
    );
    if (db.exec) {
      await db.exec(migrationSql);
    } else {
      await db.query(migrationSql);
    }

    const shareRows = await db.query<{ bot_id: string }>("SELECT bot_id FROM cc_bot_shares");
    expect(shareRows.rows).toHaveLength(0);
    const botScopeRow = await db.query<{ share_scope: string }>(
      "SELECT share_scope FROM cc_bots WHERE id = $1",
      [bot.id]
    );
    expect(botScopeRow.rows[0]?.share_scope).toBe("private");
    const bobDmLeft = await db.query<{ id: string }>(
      "SELECT id FROM cc_cloud_sessions WHERE id = $1",
      [legacyBobDmId]
    );
    expect(bobDmLeft.rows).toHaveLength(0);
    const ownerDmLeft = await db.query<{ id: string }>(
      "SELECT id FROM cc_cloud_sessions WHERE id = $1",
      [bot.dmSessionId]
    );
    expect(ownerDmLeft.rows).toHaveLength(1);
    const bobPref = await db.query<{ last_active_session_id: string | null }>(
      "SELECT last_active_session_id FROM cc_user_cloud_preferences WHERE org_id = $1 AND user_id = $2",
      [org.id, bob.user.id]
    );
    expect(bobPref.rows[0]?.last_active_session_id).toBeNull();
    const memRows = await db.query<{ scope_id: string }>(
      "SELECT scope_id FROM cc_bot_memories WHERE bot_id = $1 AND scope_type = 'user_dm'",
      [bot.id]
    );
    expect(memRows.rows.map((r) => r.scope_id)).toEqual([alice.user.id]);
    const triggerLeft = await db.query<{ id: string }>(
      "SELECT id FROM sa_triggers WHERE id = $1",
      [legacyTriggerId]
    );
    expect(triggerLeft.rows).toHaveLength(0);
    const outboxLeft = await db.query<{ id: string }>(
      "SELECT id FROM sa_outbox WHERE id = 'out_legacy_423'"
    );
    expect(outboxLeft.rows).toHaveLength(0);

    // 3. 所属人将自己的 Bot 拉进群聊后，非所属人可在群里 @ 点名并收到回复，但仍不能私聊或把别人的 Bot 拉进其他群
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "值班协同群",
      participantUserIds: [bob.user.id],
      participantBotIds: [bot.id]
    });
    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.create", { kind: "bot_dm", botId: bot.id })
    ).rejects.toThrow(/仅 Bot 创建者|无权/);

    const otherGroup = await rpcCall<SessionSummary>(baseUrl, bob.accessToken, "session.create", {
      kind: "group",
      title: "李四自建群",
      participantUserIds: [alice.user.id]
    });
    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.updateParticipants", {
        sessionId: otherGroup.id,
        addBotIds: [bot.id]
      })
    ).rejects.toThrow(/无权/);

    await rpcCall(baseUrl, bob.accessToken, "session.send", {
      sessionId: group.id,
      content: "@研发值班官 [sa-answer] 帮我看下今日发布状态"
    });
    const groupDetail = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
          sessionId: group.id
        }),
      (detail) =>
        detail.events.some(
          (env) => env.event.type === "message.completed" && env.event.sender?.id === bot.id
        )
    );
    expect(
      groupDetail.events.some(
        (env) => env.event.type === "message.completed" && env.event.sender?.id === bot.id
      )
    ).toBe(true);
  }, 40_000);

  it("prunes unattached bot avatar drafts per uploader to at most 10 without touching bound avatars or other users (#460)", async () => {
    const { baseUrl, db, alice, bob } = await setupSuperagentCluster();

    const uploadDraft = async (token: string): Promise<BotAvatarUploadResponse> => {
      const res = await fetch(`${baseUrl}/api/bot-avatars`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          contentBase64: SAMPLE_PNG_BASE64,
          mimeType: "image/png"
        })
      });
      expect(res.status).toBe(200);
      return (await res.json()) as BotAvatarUploadResponse;
    };

    // 1. Alice 先上传并绑定一张头像到真实 Bot，确保已绑定头像绝不受草稿修剪影响
    const boundUpload = await uploadDraft(alice.accessToken);
    const { bot } = await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
      name: "头像保留助手",
      instructions: "验证已绑定头像不受草稿修剪影响",
      avatar: { kind: "upload", avatarId: boundUpload.avatarId }
    });
    expect(bot.avatar?.kind).toBe("upload");

    // 2. Bob 上传 1 张未绑定草稿，验证按上传者隔离不受 Alice 修剪影响
    const bobDraft = await uploadDraft(bob.accessToken);

    // 3. Alice 连续上传 15 张未绑定草稿（按顺序隔开时间戳，保证淘汰顺序可断言）
    const aliceDrafts: BotAvatarUploadResponse[] = [];
    for (let i = 0; i < 15; i += 1) {
      const uploaded = await uploadDraft(alice.accessToken);
      aliceDrafts.push(uploaded);
      await db.query("UPDATE cc_bot_avatars SET created_at = $1 WHERE id = $2", [
        new Date(Date.now() - (20 - i) * 1000).toISOString(),
        uploaded.avatarId
      ]);
    }

    // 4. 数据库校验：Alice 未绑定草稿严格封顶 10 条；已绑定头像与 Bob 草稿均完好
    const aliceUnattached = await db.query<{ id: string }>(
      `SELECT id FROM cc_bot_avatars
       WHERE owner_user_id = $1 AND bot_id IS NULL
       ORDER BY created_at ASC`,
      [alice.user.id]
    );
    expect(aliceUnattached.rows).toHaveLength(10);
    const remainingIds = new Set(aliceUnattached.rows.map((r) => r.id));
    for (const evicted of aliceDrafts.slice(0, 5)) {
      expect(remainingIds.has(evicted.avatarId)).toBe(false);
    }
    for (const kept of aliceDrafts.slice(5)) {
      expect(remainingIds.has(kept.avatarId)).toBe(true);
    }

    // 5. 接口可访问性校验：最早被淘汰草稿 404，最新草稿、已绑定头像与 Bob 草稿均 200
    const evictedRes = await fetch(`${baseUrl}${aliceDrafts[0]!.url}`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(evictedRes.status).toBe(404);

    const latestRes = await fetch(`${baseUrl}${aliceDrafts[aliceDrafts.length - 1]!.url}`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(latestRes.status).toBe(200);

    const boundRes = await fetch(`${baseUrl}${boundUpload.url}`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(boundRes.status).toBe(200);

    const bobDraftRes = await fetch(`${baseUrl}${bobDraft.url}`, {
      headers: { Authorization: `Bearer ${bob.accessToken}` }
    });
    expect(bobDraftRes.status).toBe(200);
  }, 30_000);
});
