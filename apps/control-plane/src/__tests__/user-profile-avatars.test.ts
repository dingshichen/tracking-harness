import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type {
  AuthMeResponse,
  AuthTokensResponse,
  AuthUser,
  BotAvatarUploadResponse,
  BotDetail,
  OrgDirectoryMember,
  OrgDirectoryMembersPage,
  SessionDetail,
  SessionSummary
} from "@tracking-harness/protocol";
import { hashPassword } from "../db/crypto.js";
import {
  registerCloudBotCleanup,
  rpcCall,
  SAMPLE_PNG_BASE64,
  setupSuperagentCluster
} from "./helpers/cloud-bots-helpers.js";

/**
 * 成员个人头像全链路集成测试：
 * 覆盖 0022 静态 DDL 守卫、未设头像保持 undefined、预置/上传头像设置与改名保留、
 * 魔数/大小校验、未绑定草稿与跨组织 ACL 隔离、通讯录/一对一/群聊/历史消息同步及恢复默认清理。
 * @author ding.shichen
 */

registerCloudBotCleanup();

describe("Member profile avatars across directory, user_dm, group & messages (#404)", () => {
  it("enforces static DDL guard for 0022_user_avatars.sql", async () => {
    const migrationsDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../migrations"
    );
    const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
    expect(files).toContain("0022_user_avatars.sql");

    const sql22 = await fs.readFile(path.join(migrationsDir, "0022_user_avatars.sql"), "utf8");
    expect(sql22).toContain("ding.shichen");
    expect(sql22).toContain("cc_user_avatars");
    expect(sql22).toContain("avatar_kind");
    expect(sql22).toContain("avatar_preset_id");
    expect(sql22).toContain("avatar_color");
    expect(sql22).toContain("avatar_asset_id");
    expect(sql22).not.toMatch(/\bPREPARE\b/i);
    expect(sql22).not.toMatch(/\bEXECUTE\b/i);
    expect(sql22).not.toMatch(/\bDO\s+\$\$/i);
  });

  it("persists preset/upload avatars, enforces org ACL, syncs directory/sessions/messages, and clears back to default", async () => {
    const { baseUrl, db, alice, bob } = await setupSuperagentCluster();

    // 构造跨组织隔离账号 charlie，用于验证跨组织成员无法读取其他组织成员个人上传头像
    const charliePasswordHash = await hashPassword("CrossOrgPass123!");
    await db.query(
      `INSERT INTO cc_organizations (id, slug, name) VALUES ('org_other_404', 'org-other-404', 'Other Org')`
    );
    await db.query(
      `INSERT INTO cc_users (id, email, display_name, password_hash, platform_role, status)
       VALUES ('usr_charlie_404', 'charlie@other.test', '跨组织成员', $1, 'user', 'active')`,
      [charliePasswordHash]
    );
    await db.query(
      `INSERT INTO cc_org_memberships (id, org_id, user_id, role, status)
       VALUES ('mem_charlie_404', 'org_other_404', 'usr_charlie_404', 'member', 'active')`
    );
    await db.query(
      `INSERT INTO cc_auth_identities (id, user_id, provider_type, issuer, subject)
       VALUES ('idp_charlie_404', 'usr_charlie_404', 'password', 'local', 'charlie@other.test')`
    );
    const charlieLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "charlie@other.test", password: "CrossOrgPass123!" })
    });
    expect(charlieLoginRes.status).toBe(200);
    const charlie = (await charlieLoginRes.json()) as AuthTokensResponse;

    // 1. 初始未设置头像时，/api/auth/me、通讯录与会话参与者均不带 avatar
    const initialMeRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(initialMeRes.status).toBe(200);
    const initialMe = (await initialMeRes.json()) as AuthMeResponse;
    expect(initialMe.user.avatar).toBeUndefined();

    const initialDirRes = await fetch(`${baseUrl}/api/me/org-members`, {
      headers: { Authorization: `Bearer ${bob.accessToken}` }
    });
    expect(initialDirRes.status).toBe(200);
    const initialDir = (await initialDirRes.json()) as OrgDirectoryMember[];
    expect(initialDir.find((m) => m.userId === alice.user.id)?.avatar).toBeUndefined();

    const userDm = await rpcCall<SessionSummary>(baseUrl, bob.accessToken, "session.create", {
      kind: "user_dm",
      peerUserId: alice.user.id
    });
    expect(
      userDm.participants?.find((p) => p.type === "user" && p.id === alice.user.id)?.avatar
    ).toBeUndefined();

    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "头像联动群",
      participantUserIds: [bob.user.id],
      participantBotIds: []
    });
    expect(
      group.participants?.find((p) => p.type === "user" && p.id === alice.user.id)?.avatar
    ).toBeUndefined();

    // 先由 alice 发送一条根消息和一条话题回复，后续验证历史消息也能随头像变更水合更新
    const rootMsg = await rpcCall<{ messageId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: group.id,
        content: "大家好，先同步一下初始消息"
      }
    );
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: group.id,
      content: "话题补充说明",
      replyToMessageId: rootMsg.messageId,
      replyMode: "thread"
    });
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: userDm.id,
      content: "一对一初始消息"
    });

    // 2. 设置预置头像，并在随后仅改显示名称时保留原头像
    const emptyPatchRes = await fetch(`${baseUrl}/api/me/profile`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({})
    });
    expect(emptyPatchRes.status).toBe(400);

    const presetRes = await fetch(`${baseUrl}/api/me/profile`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        avatar: { kind: "preset", presetId: "compass", color: "ocean" }
      })
    });
    expect(presetRes.status).toBe(200);
    const presetUser = (await presetRes.json()) as AuthUser;
    expect(presetUser.avatar).toEqual({
      kind: "preset",
      presetId: "compass",
      color: "ocean"
    });

    const renameOnlyRes = await fetch(`${baseUrl}/api/me/profile`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({ displayName: "张三新名" })
    });
    expect(renameOnlyRes.status).toBe(200);
    const renamedUser = (await renameOnlyRes.json()) as AuthUser;
    expect(renamedUser.displayName).toBe("张三新名");
    expect(renamedUser.avatar).toEqual({
      kind: "preset",
      presetId: "compass",
      color: "ocean"
    });

    // 3. 上传校验与未绑定草稿 ACL
    const badMimeRes = await fetch(`${baseUrl}/api/user-avatars`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        contentBase64: Buffer.from("<svg></svg>").toString("base64"),
        mimeType: "image/svg+xml"
      })
    });
    expect(badMimeRes.status).toBe(400);

    const spoofedMagicRes = await fetch(`${baseUrl}/api/user-avatars`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        contentBase64: Buffer.from("not-a-real-png").toString("base64"),
        mimeType: "image/png"
      })
    });
    expect(spoofedMagicRes.status).toBe(400);

    const oversizedRes = await fetch(`${baseUrl}/api/user-avatars`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        contentBase64: Buffer.alloc(2 * 1024 * 1024 + 16, 0xff).toString("base64"),
        mimeType: "image/png"
      })
    });
    expect(oversizedRes.status).toBe(400);

    const uploadRes = await fetch(`${baseUrl}/api/user-avatars`, {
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
    expect(uploadRes.status).toBe(200);
    const uploaded = (await uploadRes.json()) as BotAvatarUploadResponse;
    expect(uploaded.avatarId).toMatch(/^uavt_/);
    expect(uploaded.url).toBe(`/api/user-avatars/${uploaded.avatarId}`);

    // 未保存绑定前：本人可预览、未登录 401、同组织他人 403 且不能窃绑
    const ownerDraftRes = await fetch(`${baseUrl}${uploaded.url}`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(ownerDraftRes.status).toBe(200);

    const unauthDraftRes = await fetch(`${baseUrl}${uploaded.url}`);
    expect(unauthDraftRes.status).toBe(401);

    const bobDraftRes = await fetch(`${baseUrl}${uploaded.url}`, {
      headers: { Authorization: `Bearer ${bob.accessToken}` }
    });
    expect(bobDraftRes.status).toBe(403);

    const bobStealBindRes = await fetch(`${baseUrl}/api/me/profile`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bob.accessToken}`
      },
      body: JSON.stringify({ avatar: { kind: "upload", avatarId: uploaded.avatarId } })
    });
    expect(bobStealBindRes.status).toBe(403);

    // 4. alice 保存绑定上传头像后，同组织可读、跨组织 403，且所有目录/会话/消息同步展示
    const bindUploadRes = await fetch(`${baseUrl}/api/me/profile`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({ avatar: { kind: "upload", avatarId: uploaded.avatarId } })
    });
    expect(bindUploadRes.status).toBe(200);
    const boundUser = (await bindUploadRes.json()) as AuthUser;
    expect(boundUser.avatar).toEqual({
      kind: "upload",
      avatarId: uploaded.avatarId,
      url: uploaded.url
    });

    const bobReadBoundRes = await fetch(`${baseUrl}${uploaded.url}`, {
      headers: { Authorization: `Bearer ${bob.accessToken}` }
    });
    expect(bobReadBoundRes.status).toBe(200);
    expect(bobReadBoundRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(bobReadBoundRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(bobReadBoundRes.headers.get("cache-control")).toBe("private, no-store");

    const charlieCrossOrgRes = await fetch(`${baseUrl}${uploaded.url}`, {
      headers: { Authorization: `Bearer ${charlie.accessToken}` }
    });
    expect(charlieCrossOrgRes.status).toBe(403);

    // 通讯录全量与分页接口同步返回上传头像
    const dirAllRes = await fetch(`${baseUrl}/api/me/org-members`, {
      headers: { Authorization: `Bearer ${bob.accessToken}` }
    });
    expect(dirAllRes.status).toBe(200);
    const dirAll = (await dirAllRes.json()) as OrgDirectoryMember[];
    expect(dirAll.find((m) => m.userId === alice.user.id)).toEqual({
      userId: alice.user.id,
      displayName: "张三新名",
      avatar: boundUser.avatar
    });

    const dirPageRes = await fetch(
      `${baseUrl}/api/me/org-members?paginated=1&excludeSelf=1&query=${encodeURIComponent("张三")}`,
      { headers: { Authorization: `Bearer ${bob.accessToken}` } }
    );
    expect(dirPageRes.status).toBe(200);
    const dirPage = (await dirPageRes.json()) as OrgDirectoryMembersPage;
    expect(dirPage.items).toEqual([
      {
        userId: alice.user.id,
        displayName: "张三新名",
        avatar: boundUser.avatar
      }
    ]);

    // session.list / session.get / session.thread / bot.create 均同步最新头像与名字
    const bobSessions = await rpcCall<SessionSummary[]>(baseUrl, bob.accessToken, "session.list");
    const bobDmInList = bobSessions.find((s) => s.id === userDm.id);
    const bobGroupInList = bobSessions.find((s) => s.id === group.id);
    expect(
      bobDmInList?.participants?.find((p) => p.type === "user" && p.id === alice.user.id)?.avatar
    ).toEqual(boundUser.avatar);
    expect(
      bobGroupInList?.participants?.find((p) => p.type === "user" && p.id === alice.user.id)?.avatar
    ).toEqual(boundUser.avatar);

    const groupDetail = await rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(
      groupDetail.session.participants?.find((p) => p.type === "user" && p.id === alice.user.id)
        ?.avatar
    ).toEqual(boundUser.avatar);
    const groupUserEvt = groupDetail.events.find(
      (e) => e.event.type === "message.user" && e.event.messageId === rootMsg.messageId
    );
    expect(groupUserEvt?.event.type).toBe("message.user");
    if (groupUserEvt?.event.type === "message.user") {
      expect(groupUserEvt.event.sender).toEqual({
        kind: "user",
        id: alice.user.id,
        name: "张三新名",
        avatar: boundUser.avatar
      });
    }

    const threadDetail = await rpcCall<{
      rootEvent: SessionDetail["events"][number] | null;
      events: SessionDetail["events"];
    }>(baseUrl, bob.accessToken, "session.thread.get", {
      sessionId: group.id,
      rootMessageId: rootMsg.messageId
    });
    expect(threadDetail.rootEvent?.event.type).toBe("message.user");
    if (threadDetail.rootEvent?.event.type === "message.user") {
      expect(threadDetail.rootEvent.event.sender?.avatar).toEqual(boundUser.avatar);
    }

    const createdBot = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "头像测试Bot", instructions: "测试" }
    );
    expect(
      createdBot.session.participants?.find((p) => p.type === "user" && p.id === alice.user.id)
        ?.avatar
    ).toEqual(boundUser.avatar);

    // 5. 恢复默认头像（avatar: null）后，回收上传资源且全链路清除 avatar 字段
    const clearRes = await fetch(`${baseUrl}/api/me/profile`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({ avatar: null })
    });
    expect(clearRes.status).toBe(200);
    const clearedUser = (await clearRes.json()) as AuthUser;
    expect(clearedUser.avatar).toBeUndefined();

    const deletedAssetRes = await fetch(`${baseUrl}${uploaded.url}`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(deletedAssetRes.status).toBe(404);

    const afterClearMeRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    const afterClearMe = (await afterClearMeRes.json()) as AuthMeResponse;
    expect(afterClearMe.user.avatar).toBeUndefined();

    const afterClearDirRes = await fetch(`${baseUrl}/api/me/org-members`, {
      headers: { Authorization: `Bearer ${bob.accessToken}` }
    });
    const afterClearDir = (await afterClearDirRes.json()) as OrgDirectoryMember[];
    expect(afterClearDir.find((m) => m.userId === alice.user.id)?.avatar).toBeUndefined();

    const afterClearGroup = await rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(
      afterClearGroup.session.participants?.find(
        (p) => p.type === "user" && p.id === alice.user.id
      )?.avatar
    ).toBeUndefined();
    const afterClearEvt = afterClearGroup.events.find(
      (e) => e.event.type === "message.user" && e.event.messageId === rootMsg.messageId
    );
    if (afterClearEvt?.event.type === "message.user") {
      expect(afterClearEvt.event.sender?.avatar).toBeUndefined();
    }
  }, 30_000);
});
