import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  AttachmentRef,
  AuthTokensResponse,
  BotDetail,
  SessionDetail,
  SessionSummary
} from "@tracking-harness/protocol";
import { registerCloudBotCleanup, rpcCall, setupSuperagentCluster, SAMPLE_PNG_BASE64 } from "./helpers/cloud-bots-helpers.js";

registerCloudBotCleanup();

describe("Super-agent Cloud Bot contacts directory, user_dm & IM history isolation", () => {
  it("supports cloud contacts paginated org directory, idempotent user_dm chat, one-sided delete history, and attachment preview (#350)", async () => {
    const { baseUrl, adminAuth, alice, bob, db } = await setupSuperagentCluster();

    // 新增两位组织成员（余记者、禁用成员）以验证分页、搜索与排除已禁用/自己
    const createMember = async (email: string, displayName: string, status: "active" | "disabled" = "active") => {
      const createRes = await fetch(`${baseUrl}/api/admin/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          email,
          displayName,
          password: "UserPass123!",
          orgRole: "member"
        })
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { userId: string; displayName: string };
      if (status === "disabled") {
        const patchRes = await fetch(`${baseUrl}/api/admin/users/${created.userId}`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminAuth.accessToken}`
          },
          body: JSON.stringify({ status: "disabled" })
        });
        expect(patchRes.status).toBe(200);
      }
      return created;
    };

    const yu = await createMember("yu@test.local", "余记者");
    const lin = await createMember("lin@test.local", "林清和");
    const disabledUser = await createMember("left@test.local", "已离开成员", "disabled");

    // 1. 兼容旧数组契约：不带分页参数时返回全量活跃成员数组，且不含已禁用成员、不暴露邮箱/角色
    const legacyRes = await fetch(`${baseUrl}/api/me/org-members`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(legacyRes.status).toBe(200);
    const legacyList = (await legacyRes.json()) as Array<Record<string, unknown>>;
    expect(Array.isArray(legacyList)).toBe(true);
    expect(legacyList.some((m) => m.userId === disabledUser.userId)).toBe(false);
    expect(legacyList.every((m) => !("email" in m) && !("orgRole" in m) && !("status" in m))).toBe(true);

    // 2. 服务端分页与按姓名搜索（excludeSelf=1 排除自己，绝不搜邮箱）
    const page1Res = await fetch(
      `${baseUrl}/api/me/org-members?paginated=1&excludeSelf=1&limit=2&offset=0`,
      { headers: { Authorization: `Bearer ${alice.accessToken}` } }
    );
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      items: Array<{ userId: string; displayName: string }>;
      total: number;
    };
    expect(page1.total).toBe(4); // admin + bob + yu + lin（不含 alice 自己与 disabledUser）
    expect(page1.items).toHaveLength(2);
    expect(page1.items.some((m) => m.userId === alice.user.id)).toBe(false);

    const page2Res = await fetch(
      `${baseUrl}/api/me/org-members?paginated=1&excludeSelf=1&limit=2&offset=2`,
      { headers: { Authorization: `Bearer ${alice.accessToken}` } }
    );
    const page2 = (await page2Res.json()) as {
      items: Array<{ userId: string; displayName: string }>;
      total: number;
    };
    expect(page2.items).toHaveLength(2);
    const allPagedIds = new Set([...page1.items, ...page2.items].map((m) => m.userId));
    expect(allPagedIds.size).toBe(4);
    expect(allPagedIds.has(yu.userId)).toBe(true);
    expect(allPagedIds.has(lin.userId)).toBe(true);
    expect(allPagedIds.has(disabledUser.userId)).toBe(false);

    const searchRes = await fetch(
      `${baseUrl}/api/me/org-members?paginated=1&excludeSelf=1&query=${encodeURIComponent("余记者")}`,
      { headers: { Authorization: `Bearer ${alice.accessToken}` } }
    );
    const searchPage = (await searchRes.json()) as {
      items: Array<{ userId: string; displayName: string }>;
      total: number;
    };
    expect(searchPage.total).toBe(1);
    expect(searchPage.items[0]?.userId).toBe(yu.userId);

    // 按邮箱搜不到，避免侧信道泄露邮箱
    const emailSearchRes = await fetch(
      `${baseUrl}/api/me/org-members?paginated=1&excludeSelf=1&query=${encodeURIComponent("yu@test.local")}`,
      { headers: { Authorization: `Bearer ${alice.accessToken}` } }
    );
    const emailSearchPage = (await emailSearchRes.json()) as { items: unknown[]; total: number };
    expect(emailSearchPage.total).toBe(0);

    // 3. 禁止自聊 & 禁止向已禁用成员发起一对一
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.create", {
        kind: "user_dm",
        peerUserId: alice.user.id
      })
    ).rejects.toThrow(/不能与自己/);
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.create", {
        kind: "user_dm",
        peerUserId: disabledUser.userId
      })
    ).rejects.toThrow();

    // 4. 并发发起 user_dm 幂等唯一，且首条消息前对方侧栏不出现空会话
    const [dmA1, dmA2] = await Promise.all([
      rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
        kind: "user_dm",
        peerUserId: bob.user.id
      }),
      rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
        kind: "user_dm",
        peerUserId: bob.user.id
      })
    ]);
    expect(dmA1.id).toBe(dmA2.id);
    expect(dmA1.kind).toBe("user_dm");
    expect(dmA1.title).toBe("李四");

    const countPair = await db.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM cc_cloud_sessions WHERE kind = 'user_dm' AND id = $1",
      [dmA1.id]
    );
    expect(Number(countPair.rows[0]?.cnt)).toBe(1);

    const bobSessionsBeforeMsg = await rpcCall<SessionSummary[]>(
      baseUrl,
      bob.accessToken,
      "session.list",
      {}
    );
    expect(bobSessionsBeforeMsg.some((s) => s.id === dmA1.id)).toBe(false);

    // 5. Alice 上传文本附件并发送第一条消息 -> Bob 侧栏立即显现（标题为「张三」且带未读），且双方均可预览附件
    const uploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: dmA1.id,
        name: "纪要.md",
        mimeType: "text/markdown",
        contentBase64: Buffer.from("# 下午纪要\n请确认进展", "utf8").toString("base64")
      })
    });
    expect(uploadRes.status).toBe(200);
    const uploadedAtt = (await uploadRes.json()) as {
      id: string;
      name: string;
      path: string;
      mimeType: string;
      kind: string;
      sizeBytes: number;
    };
    expect(uploadedAtt.path).toContain("/chat-attachments/");

    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: dmA1.id,
      content: "纪要你那边方便看一下吗？",
      attachments: [uploadedAtt]
    });

    const bobSessionsAfterMsg = await rpcCall<SessionSummary[]>(
      baseUrl,
      bob.accessToken,
      "session.list",
      {}
    );
    const bobDmRow = bobSessionsAfterMsg.find((s) => s.id === dmA1.id);
    expect(bobDmRow).toBeTruthy();
    expect(bobDmRow?.title).toBe("张三");
    expect(bobDmRow?.isUnread).toBe(true);
    expect(bobDmRow?.lastMessagePreview).toBe("纪要你那边方便看一下吗？");

    const bobDetail = await rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
      sessionId: dmA1.id
    });
    expect(bobDetail.session.title).toBe("张三");
    expect(bobDetail.events).toHaveLength(1);
    expect(bobDetail.libraryFiles?.some((f) => f.path === uploadedAtt.path)).toBe(true);

    const bobPreview = await rpcCall<{ kind: string; textContent?: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.previewFile",
      { sessionId: dmA1.id, path: uploadedAtt.path }
    );
    expect(bobPreview.kind).toBe("text");
    expect(bobPreview.textContent).toContain("下午纪要");

    // 6. user_dm 不可重命名，也不可加入分组
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.update", {
        sessionId: dmA1.id,
        title: "改名测试"
      })
    ).rejects.toThrow();

    // 7. Bob 回复 -> Alice 单向删除记录 -> Bob 历史完好，Alice 列表隐藏且重新点开后历史已清空
    await rpcCall(baseUrl, bob.accessToken, "session.send", {
      sessionId: dmA1.id,
      content: "下午把那份纪要发我就行",
      attachments: []
    });

    const delRes = await rpcCall<{ deleted: boolean }>(
      baseUrl,
      alice.accessToken,
      "session.delete",
      { sessionId: dmA1.id }
    );
    expect(delRes.deleted).toBe(true);

    const aliceListAfterDel = await rpcCall<SessionSummary[]>(
      baseUrl,
      alice.accessToken,
      "session.list",
      {}
    );
    expect(aliceListAfterDel.some((s) => s.id === dmA1.id)).toBe(false);

    // Bob 侧历史完全不受影响
    const bobDetailAfterAliceDel = await rpcCall<SessionDetail>(
      baseUrl,
      bob.accessToken,
      "session.get",
      { sessionId: dmA1.id }
    );
    expect(bobDetailAfterAliceDel.events).toHaveLength(2);

    // Alice 再次从通讯录点开 Bob：恢复到同一会话但看不到清空前的旧消息与旧附件
    const reopenedByAlice = await rpcCall<SessionSummary>(
      baseUrl,
      alice.accessToken,
      "session.create",
      { kind: "user_dm", peerUserId: bob.user.id }
    );
    expect(reopenedByAlice.id).toBe(dmA1.id);
    expect(reopenedByAlice.lastMessagePreview).toBeUndefined();

    const aliceDetailAfterReopen = await rpcCall<SessionDetail>(
      baseUrl,
      alice.accessToken,
      "session.get",
      { sessionId: dmA1.id }
    );
    expect(aliceDetailAfterReopen.events).toHaveLength(0);
    expect(aliceDetailAfterReopen.libraryFiles ?? []).toHaveLength(0);
    await expect(
      rpcCall(baseUrl, alice.accessToken, "workspace.previewFile", {
        sessionId: dmA1.id,
        path: uploadedAtt.path
      })
    ).rejects.toThrow();

    // Bob 再次发新消息：Alice 仅收到新消息并重新标记未读
    await rpcCall(baseUrl, bob.accessToken, "session.send", {
      sessionId: dmA1.id,
      content: "新的讨论开始",
      attachments: []
    });
    const aliceDetailNewMsg = await rpcCall<SessionDetail>(
      baseUrl,
      alice.accessToken,
      "session.get",
      { sessionId: dmA1.id }
    );
    expect(aliceDetailNewMsg.events).toHaveLength(1);
    expect(
      aliceDetailNewMsg.events[0]?.event.type === "message.user"
        ? aliceDetailNewMsg.events[0].event.content
        : ""
    ).toBe("新的讨论开始");

    // 确认对方未被从组织移除，仍留在通讯录中
    const postDeleteDirRes = await fetch(
      `${baseUrl}/api/me/org-members?paginated=1&excludeSelf=1&query=${encodeURIComponent("李四")}`,
      { headers: { Authorization: `Bearer ${alice.accessToken}` } }
    );
    const postDeleteDir = (await postDeleteDirRes.json()) as {
      items: Array<{ userId: string }>;
      total: number;
    };
    expect(postDeleteDir.total).toBe(1);
    expect(postDeleteDir.items[0]?.userId).toBe(bob.user.id);
  }, 30_000);

  it("supports idempotent bot_dm resolution, group/IM workspace.readFile & previewFile, clearedBeforeSeq isolation, and cross-session forwarding (#362)", async () => {
    const { baseUrl, adminAuth, alice, bob } = await setupSuperagentCluster();

    // 1. Alice 创建私有 Bot：Alice 通过 session.create(bot_dm) 幂等获取同一私聊会话，无权限成员被拒绝
    const createdBot = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      {
        name: "转发验证 Bot",
        instructions: "验证 bot_dm 幂等与跨会话转发",
        visibility: "private"
      }
    );
    const botDm1 = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "bot_dm",
      botId: createdBot.bot.id
    });
    const botDm2 = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "bot_dm",
      botId: createdBot.bot.id
    });
    expect(botDm1.id).toBe(createdBot.session.id);
    expect(botDm2.id).toBe(createdBot.session.id);
    expect(botDm1.kind).toBe("bot_dm");

    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.create", {
        kind: "bot_dm",
        botId: createdBot.bot.id
      })
    ).rejects.toThrow();

    // 2. 创建含 Bob 与 Bot 的群聊；Alice 上传 PNG 附件并发送后，Bob 与 Alice 均可 previewFile 与 readFile(base64)
    const groupSession = await rpcCall<SessionSummary>(
      baseUrl,
      alice.accessToken,
      "session.create",
      {
        kind: "group",
        title: "产物转发群",
        participantUserIds: [bob.user.id],
        participantBotIds: [createdBot.bot.id]
      }
    );

    const uploadGroupRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: groupSession.id,
        name: "chart-362.png",
        mimeType: "image/png",
        contentBase64: SAMPLE_PNG_BASE64
      })
    });
    expect(uploadGroupRes.status).toBe(200);
    const groupAtt = (await uploadGroupRes.json()) as AttachmentRef;

    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: groupSession.id,
      content: "请查收群聊截图",
      attachments: [groupAtt]
    });

    const bobGroupPreview = await rpcCall<{ kind: string; contentBase64?: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.previewFile",
      { sessionId: groupSession.id, path: groupAtt.path }
    );
    expect(bobGroupPreview.kind).toBe("image");
    expect(bobGroupPreview.contentBase64).toBe(SAMPLE_PNG_BASE64);

    const bobGroupRead = await rpcCall<{
      encoding: string;
      content: string;
      contentBase64?: string;
      mimeType?: string;
    }>(baseUrl, bob.accessToken, "workspace.readFile", {
      sessionId: groupSession.id,
      path: groupAtt.path,
      encoding: "base64"
    });
    expect(bobGroupRead.encoding).toBe("base64");
    expect(bobGroupRead.contentBase64).toBe(SAMPLE_PNG_BASE64);

    // 非群成员（新建组织成员）不可读取该群附件
    const outsiderRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "outsider362@test.local",
        displayName: "外人",
        password: "UserPass123!",
        orgRole: "member"
      })
    });
    expect(outsiderRes.status).toBe(201);
    const outsiderLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "outsider362@test.local", password: "UserPass123!" })
    });
    const outsiderAuth = (await outsiderLogin.json()) as AuthTokensResponse;
    await expect(
      rpcCall(baseUrl, outsiderAuth.accessToken, "workspace.readFile", {
        sessionId: groupSession.id,
        path: groupAtt.path,
        encoding: "base64"
      })
    ).rejects.toThrow();

    // 3. 将群内附件通过 readFile -> /upload -> session.send 转发至与 Bob 的 user_dm 与 Bot 私聊，并校验 target previewFile
    const userDm = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "user_dm",
      peerUserId: bob.user.id
    });
    const forwardUploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: userDm.id,
        name: groupAtt.name,
        mimeType: bobGroupRead.mimeType ?? "image/png",
        contentBase64: bobGroupRead.contentBase64
      })
    });
    expect(forwardUploadRes.status).toBe(200);
    const forwardedAtt = (await forwardUploadRes.json()) as AttachmentRef;
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: userDm.id,
      content: "",
      attachments: [forwardedAtt]
    });

    const bobDmRead = await rpcCall<{ encoding: string; contentBase64?: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.readFile",
      { sessionId: userDm.id, path: forwardedAtt.path, encoding: "base64" }
    );
    expect(bobDmRead.contentBase64).toBe(SAMPLE_PNG_BASE64);

    // 4. Alice 单向删除 user_dm 后，不可再读取 clearedBeforeSeq 之前的历史附件；Bob 仍可读取
    await rpcCall(baseUrl, alice.accessToken, "session.delete", { sessionId: userDm.id });
    await expect(
      rpcCall(baseUrl, alice.accessToken, "workspace.readFile", {
        sessionId: userDm.id,
        path: forwardedAtt.path,
        encoding: "base64"
      })
    ).rejects.toThrow();
    const bobStillReads = await rpcCall<{ contentBase64?: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.readFile",
      { sessionId: userDm.id, path: forwardedAtt.path, encoding: "base64" }
    );
    expect(bobStillReads.contentBase64).toBe(SAMPLE_PNG_BASE64);
  }, 30_000);

  it("excludes disabled bots and disabled members from group participants and locks existing user_dm to read-only while preserving history (#381)", async () => {
    const { baseUrl, adminAuth, alice, bob } = await setupSuperagentCluster();

    const createCarolRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "carol381@test.local",
        displayName: "王五",
        password: "UserPass123!",
        orgRole: "member"
      })
    });
    expect(createCarolRes.status).toBe(201);
    const carolLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "carol381@test.local", password: "UserPass123!" })
    });
    expect(carolLoginRes.status).toBe(200);
    const carol = (await carolLoginRes.json()) as AuthTokensResponse;

    const botA = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "值班助手A",
        instructions: "协助值班"
      })
    ).bot;
    await rpcCall(baseUrl, alice.accessToken, "bot.update", {
      botId: botA.id,
      shareScope: "org"
    });
    const botB = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, bob.accessToken, "bot.create", {
        name: "Bob助手B",
        instructions: "协助核对"
      })
    ).bot;
    await rpcCall(baseUrl, bob.accessToken, "bot.update", {
      botId: botB.id,
      shareScope: "org"
    });

    // 由 Bob 发起与 Alice 的一对一，并互发消息与附件
    const userDm = await rpcCall<SessionSummary>(baseUrl, bob.accessToken, "session.create", {
      kind: "user_dm",
      peerUserId: alice.user.id
    });
    const dmUploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bob.accessToken}`
      },
      body: JSON.stringify({
        sessionId: userDm.id,
        name: "bob-history.png",
        mimeType: "image/png",
        contentBase64: SAMPLE_PNG_BASE64
      })
    });
    expect(dmUploadRes.status).toBe(200);
    const dmAtt = (await dmUploadRes.json()) as AttachmentRef;

    await rpcCall(baseUrl, bob.accessToken, "session.send", {
      sessionId: userDm.id,
      content: "Bob 私聊历史记录",
      attachments: [dmAtt]
    });
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: userDm.id,
      content: "Alice 收到历史记录"
    });

    // 建群拉入 Alice、Bob、王五、botA、botB，并产生历史消息
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "停用成员与Bot隔离群",
      participantUserIds: [bob.user.id, carol.user.id],
      participantBotIds: [botA.id, botB.id]
    });
    await rpcCall(baseUrl, bob.accessToken, "session.send", {
      sessionId: group.id,
      content: "Bob 在群里的历史发言"
    });

    // 停用 botA 并禁用 Bob（同时连带停用 botB）
    const disableBotRes = await fetch(`${baseUrl}/api/admin/bots/${botA.id}/disable`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(disableBotRes.status).toBe(200);
    const disableBobRes = await fetch(`${baseUrl}/api/admin/users/${bob.user.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ status: "disabled" })
    });
    expect(disableBobRes.status).toBe(200);

    // 1) session.list：停用 Bot 私聊消失；群成员不含停用 Bot 与禁用成员；已有 user_dm 保留且标 readOnly=true 且标题仍为 Bob 姓名「李四」
    const aliceSessions = await rpcCall<SessionSummary[]>(baseUrl, alice.accessToken, "session.list");
    expect(aliceSessions.some((s) => s.kind === "bot_dm" && (s.botId === botA.id || s.botId === botB.id))).toBe(false);

    const listedGroup = aliceSessions.find((s) => s.id === group.id);
    expect(listedGroup).toBeTruthy();
    expect(listedGroup?.participants?.map((p) => `${p.type}:${p.id}`).sort()).toEqual(
      [`user:${alice.user.id}`, `user:${carol.user.id}`].sort()
    );

    const listedUserDm = aliceSessions.find((s) => s.id === userDm.id);
    expect(listedUserDm).toBeTruthy();
    expect(listedUserDm?.title).toBe("李四");
    expect(listedUserDm?.readOnly).toBe(true);
    expect(listedUserDm?.participants?.map((p) => p.id)).toEqual([alice.user.id]);

    // 2) session.get：群聊与 user_dm 均完整保留历史消息与附件预览，同时成员列表不含禁用对象
    const groupDetail = await rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(groupDetail.session.participants?.map((p) => `${p.type}:${p.id}`).sort()).toEqual(
      [`user:${alice.user.id}`, `user:${carol.user.id}`].sort()
    );
    expect(
      groupDetail.events.some(
        (env) => env.event.type === "message.user" && env.event.content === "Bob 在群里的历史发言"
      )
    ).toBe(true);

    const dmDetail = await rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
      sessionId: userDm.id
    });
    expect(dmDetail.session.title).toBe("李四");
    expect(dmDetail.session.readOnly).toBe(true);
    expect(dmDetail.session.participants?.map((p) => p.id)).toEqual([alice.user.id]);
    expect(
      dmDetail.events.some(
        (env) => env.event.type === "message.user" && env.event.content === "Bob 私聊历史记录"
      )
    ).toBe(true);

    const dmPreview = await rpcCall<{ kind: string; contentBase64?: string }>(
      baseUrl,
      alice.accessToken,
      "workspace.previewFile",
      { sessionId: userDm.id, path: dmAtt.path }
    );
    expect(dmPreview.kind).toBe("image");
    expect(dmPreview.contentBase64).toBe(SAMPLE_PNG_BASE64);

    // 3) 拒绝向对方已禁用的 user_dm 发送新消息或上传新附件，拒绝拉入禁用成员/停用 Bot
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.send", {
        sessionId: userDm.id,
        content: "禁用后不应发出"
      })
    ).rejects.toThrow(/无法发送新消息/);

    const blockedUploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: userDm.id,
        name: "blocked.png",
        mimeType: "image/png",
        contentBase64: SAMPLE_PNG_BASE64
      })
    });
    expect(blockedUploadRes.status).toBe(403);

    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.updateParticipants", {
        sessionId: group.id,
        addUserIds: [bob.user.id]
      })
    ).rejects.toThrow(/已禁用/);
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.updateParticipants", {
        sessionId: group.id,
        addBotIds: [botA.id]
      })
    ).rejects.toThrow(/停用/);
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.create", {
        kind: "user_dm",
        peerUserId: bob.user.id
      })
    ).rejects.toThrow();

    // 4) 管理员重新启用 Bob 后，已有 user_dm 解除只读且群成员自动恢复 Bob（停用的 Bot 仍排除）
    const enableBobRes = await fetch(`${baseUrl}/api/admin/users/${bob.user.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ status: "active" })
    });
    expect(enableBobRes.status).toBe(200);

    const restoredDetail = await rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
      sessionId: userDm.id
    });
    expect(restoredDetail.session.readOnly).toBeUndefined();
    expect(restoredDetail.session.participants?.map((p) => p.id).sort()).toEqual(
      [alice.user.id, bob.user.id].sort()
    );
    const restoredGroup = await rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(restoredGroup.session.participants?.map((p) => `${p.type}:${p.id}`).sort()).toEqual(
      [`user:${alice.user.id}`, `user:${bob.user.id}`, `user:${carol.user.id}`].sort()
    );
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: userDm.id,
      content: "恢复启用后正常发送"
    });
  }, 40_000);
});
