import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type {
  BotDetail,
  SessionDetail,
  SessionSearchResponse,
  SessionSummary
} from "@tracking-harness/protocol";
import {
  registerCloudBotCleanup,
  rpcCall,
  setupSuperagentCluster,
  waitForCondition
} from "./helpers/cloud-bots-helpers.js";

/**
 * 云端 Bot 私聊、群聊与成员一对一历史消息内容检索与窗口回放集成测试 (#401)。
 * @author ding.shichen
 */

registerCloudBotCleanup();

describe("Cloud chat historical message search & locate (#401)", () => {
  it("indexes and searches historical messages & attachment names across bot_dm, group, and user_dm while enforcing ACL, archive, clear watermark, and internal exclusions", async () => {
    const { baseUrl, adminAuth, cp, db, alice, bob } = await setupSuperagentCluster();
    const orch = cp.superagentOrchestrator!;

    // 1. 创建 Bot（bot_dm）、群聊（group）、成员一对一（user_dm）及工作台直聊会话
    const botCreated = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "架构评审助手", instructions: "协助评审技术方案" }
    );
    const botDmId = botCreated.session.id;

    const groupSession = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "季度研发协同群",
      participantUserIds: [bob.user.id],
      participantBotIds: [botCreated.bot.id]
    });

    const userDmSession = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "user_dm",
      peerUserId: bob.user.id
    });

    // 在 bot_dm 写入早期用户消息（含附件名与不可搜内部路径）、早期 Bot 回复（含不可搜 reasoning），再写入新消息覆盖 lastMessagePreview
    const botHistUserEnv = await orch.eventStore.append(
      botDmId,
      "run_bot_1",
      {
        type: "message.user",
        messageId: "msg_bot_hist_user",
        content: "早期私聊需求：请核对 BotHistAlpha401 鉴权链路设计",
        attachments: [
          {
            id: "att_bot_1",
            name: "鉴权链路清单-BotAttach401.md",
            path: "/.tracking-harness/uploads/secret-internal-upload-path-999/file.md",
            kind: "file"
          }
        ],
        sender: { kind: "user", id: alice.user.id, name: alice.user.displayName },
        threadRootId: "msg_bot_hist_user"
      },
      {
        previewText: "早期私聊需求",
        senderUserId: alice.user.id,
        messageId: "msg_bot_hist_user",
        threadRootId: "msg_bot_hist_user"
      }
    );

    const botHistAstEnv = await orch.eventStore.append(
      botDmId,
      "run_bot_1",
      {
        type: "message.completed",
        messageId: "msg_bot_hist_ast",
        content: "已核对完成：BotReplyBeta401 网关签名已对齐",
        reasoning: "InternalReasoningProbe401 不应被搜索命中",
        sender: { kind: "bot", id: botCreated.bot.id, name: botCreated.bot.name },
        threadRootId: "msg_bot_hist_user",
        replyToMessageId: "msg_bot_hist_user"
      },
      {
        previewText: "已核对完成",
        messageId: "msg_bot_hist_ast",
        threadRootId: "msg_bot_hist_user"
      }
    );

    // 写入各类内部/中间事件：工具输出、中间文件、记忆文件、中间草稿产物、Router 状态与私密 Notice
    await orch.eventStore.append(botDmId, "run_bot_1", {
      type: "tool.completed",
      toolCallId: "tc_internal_401",
      toolName: "execute",
      result: "InternalToolOutputSecret401",
      durationMs: 12,
      isError: false
    });
    await orch.eventStore.append(botDmId, "run_bot_1", {
      type: "bot.file.produced",
      ticketId: "tkt_internal_401",
      file: {
        fileId: "file_internal_401",
        path: "/work/t/InternalDraftFile401.md",
        name: "InternalDraftFile401.md",
        category: "file",
        deliveryRole: "intermediate",
        source: "bot_produced",
        createdAt: new Date().toISOString()
      }
    });
    await orch.eventStore.append(botDmId, "run_bot_1", {
      type: "artifact.emitted",
      ticketId: "tkt_internal_401",
      artifact: {
        artifactId: "art_intermediate_401",
        title: "IntermediateArtifactProbe401",
        kind: "markdown",
        content: "IntermediateArtifactBody401",
        deliveryRole: "intermediate",
        version: 1,
        createdAt: new Date().toISOString()
      }
    });
    await orch.eventStore.append(botDmId, "run_bot_1", {
      type: "artifact.emitted",
      ticketId: "tkt_internal_401",
      artifact: {
        artifactId: "art_excluded_path_401",
        title: "MemoryPathProbe401",
        kind: "markdown",
        content: "MemoryPathBody401",
        filePath: "/memories/MEMORY.md",
        deliveryRole: "final",
        version: 1,
        createdAt: new Date().toISOString()
      }
    });
    // 先 final 后被改标 intermediate 撤回的交付物也不可搜出
    await orch.eventStore.append(botDmId, "run_bot_1", {
      type: "artifact.emitted",
      ticketId: "tkt_downgrade_401",
      artifact: {
        artifactId: "art_revoked_v1",
        deliverableId: "del_revoked_401",
        title: "RevokedDeliverable401",
        kind: "markdown",
        content: "RevokedDeliverableContent401",
        deliveryRole: "final",
        version: 1,
        createdAt: new Date().toISOString()
      }
    });
    await orch.eventStore.append(botDmId, "run_bot_1", {
      type: "artifact.emitted",
      ticketId: "tkt_downgrade_401",
      artifact: {
        artifactId: "art_revoked_v2",
        deliverableId: "del_revoked_401",
        title: "RevokedDeliverable401",
        kind: "markdown",
        content: "RevokedDeliverableContent401",
        deliveryRole: "intermediate",
        version: 2,
        createdAt: new Date().toISOString()
      }
    });
    // 真正的终稿结构化产物应当可搜出
    const validFinalArtifactEnv = await orch.eventStore.append(botDmId, "run_bot_1", {
      type: "artifact.emitted",
      ticketId: "tkt_final_401",
      artifact: {
        artifactId: "art_valid_final_401",
        deliverableId: "del_valid_401",
        title: "架构终稿交付单",
        kind: "markdown",
        content: "包含 FinalArtifactProbe401 的正式方案说明",
        deliveryRole: "final",
        version: 1,
        createdAt: new Date().toISOString()
      }
    });
    await orch.eventStore.append(botDmId, "run_bot_1", {
      type: "bot.notice",
      noticeId: "ntc_401",
      botId: botCreated.bot.id,
      botName: botCreated.bot.name,
      reason: "system",
      content: "InternalBotNoticeProbe401",
      recipientUserId: alice.user.id
    });

    // 写入最新消息彻底覆盖 bot_dm 的 lastMessagePreview
    await orch.eventStore.append(
      botDmId,
      "run_bot_2",
      {
        type: "message.user",
        messageId: "msg_bot_tail",
        content: "最新日常寒暄消息 TailMarkerBot",
        attachments: [],
        sender: { kind: "user", id: alice.user.id, name: alice.user.displayName },
        threadRootId: "msg_bot_tail"
      },
      {
        previewText: "最新日常寒暄消息 TailMarkerBot",
        senderUserId: alice.user.id,
        messageId: "msg_bot_tail",
        threadRootId: "msg_bot_tail"
      }
    );

    // 在 group 写入早期消息并用最新消息覆盖 lastMessagePreview
    const grpHistEnv = await orch.eventStore.append(
      groupSession.id,
      "run_grp_1",
      {
        type: "message.user",
        messageId: "msg_grp_hist_1",
        content: "群聊历史决议：GroupHistGamma401 下周一上线灰度",
        attachments: [
          {
            id: "att_grp_1",
            name: "灰度排期表-GroupAttach401.xlsx",
            path: "/chat-attachments/att_grp_1/file.xlsx",
            kind: "file"
          }
        ],
        sender: { kind: "user", id: bob.user.id, name: bob.user.displayName },
        threadRootId: "msg_grp_hist_1"
      },
      {
        previewText: "李四：群聊历史决议",
        senderUserId: bob.user.id,
        messageId: "msg_grp_hist_1",
        threadRootId: "msg_grp_hist_1"
      }
    );
    await orch.eventStore.append(
      groupSession.id,
      "run_grp_2",
      {
        type: "message.user",
        messageId: "msg_grp_tail",
        content: "群聊最新确认收到 TailMarkerGroup",
        attachments: [],
        sender: { kind: "user", id: alice.user.id, name: alice.user.displayName },
        threadRootId: "msg_grp_tail"
      },
      {
        previewText: "张三：群聊最新确认收到 TailMarkerGroup",
        senderUserId: alice.user.id,
        messageId: "msg_grp_tail",
        threadRootId: "msg_grp_tail"
      }
    );

    // 在 user_dm 通过真实 session.send 写入早期消息和后续消息
    const dmFirst = await rpcCall<{ messageId: string }>(baseUrl, bob.accessToken, "session.send", {
      sessionId: userDmSession.id,
      content: "一对一早期沟通：UserDmHistDelta401 接口契约已发邮箱"
    });
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: userDmSession.id,
      content: "一对一最新确认 TailMarkerUserDm"
    });

    // 2. 验证历史消息正文、Bot 回复与已发附件名均可命中且返回准确 messageId 与 seq
    const botHistRes = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "BotHistAlpha401", scope: "all" }
    );
    expect(botHistRes.total).toBe(1);
    expect(botHistRes.items[0]).toMatchObject({
      sessionId: botDmId,
      hitKind: "user_message",
      messageId: "msg_bot_hist_user",
      seq: botHistUserEnv.seq
    });
    expect(botHistRes.items[0]!.matchRanges.length).toBeGreaterThan(0);

    const botAstRes = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "botreplybeta401", scope: "messages" }
    );
    expect(botAstRes.total).toBe(1);
    expect(botAstRes.items[0]).toMatchObject({
      sessionId: botDmId,
      hitKind: "assistant_message",
      messageId: "msg_bot_hist_ast",
      seq: botHistAstEnv.seq
    });

    const botAttRes = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "BotAttach401", scope: "messages" }
    );
    expect(botAttRes.total).toBe(1);
    expect(botAttRes.items[0]?.messageId).toBe("msg_bot_hist_user");

    const grpHistRes = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "GroupHistGamma401", scope: "all" }
    );
    expect(grpHistRes.total).toBe(1);
    expect(grpHistRes.items[0]).toMatchObject({
      sessionId: groupSession.id,
      hitKind: "user_message",
      messageId: "msg_grp_hist_1",
      seq: grpHistEnv.seq
    });

    const grpAttRes = await rpcCall<SessionSearchResponse>(
      baseUrl,
      bob.accessToken,
      "session.search",
      { query: "GroupAttach401" }
    );
    expect(grpAttRes.total).toBe(1);
    expect(grpAttRes.items[0]).toMatchObject({
      sessionId: groupSession.id,
      messageId: "msg_grp_hist_1"
    });

    const dmHistRes = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "UserDmHistDelta401" }
    );
    expect(dmHistRes.total).toBe(1);
    expect(dmHistRes.items[0]).toMatchObject({
      sessionId: userDmSession.id,
      hitKind: "user_message",
      messageId: dmFirst.messageId
    });

    // user_dm 按对方名称视角搜索标题
    const dmTitleForAlice = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "李四", scope: "title" }
    );
    expect(dmTitleForAlice.items.some((i) => i.sessionId === userDmSession.id && i.hitKind === "title")).toBe(true);

    // 3. 验证内部内容、中间产物、屏蔽路径、撤回交付物与私密 Notice 不可被搜出
    for (const secretProbe of [
      "secret-internal-upload-path-999",
      "InternalReasoningProbe401",
      "InternalToolOutputSecret401",
      "InternalDraftFile401",
      "IntermediateArtifactBody401",
      "MemoryPathBody401",
      "RevokedDeliverableContent401",
      "InternalBotNoticeProbe401"
    ]) {
      const leak = await rpcCall<SessionSearchResponse>(baseUrl, alice.accessToken, "session.search", {
        query: secretProbe,
        scope: "all",
        includeArchived: true
      });
      expect(leak.total, `探针 ${secretProbe} 不应被搜索命中`).toBe(0);
    }

    // tools scope 不应返回任何聊天事件
    const toolsScopeRes = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "BotHistAlpha401", scope: "tools" }
    );
    expect(toolsScopeRes.total).toBe(0);

    // 终稿结构化产物可在 all 与 artifacts scope 中命中并定位到 seq
    const finalArtRes = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "FinalArtifactProbe401", scope: "artifacts" }
    );
    expect(finalArtRes.total).toBe(1);
    expect(finalArtRes.items[0]).toMatchObject({
      sessionId: botDmId,
      hitKind: "artifact",
      artifactId: "art_valid_final_401",
      seq: validFinalArtifactEnv.seq
    });

    // 4. 验证个人归档开关（includeArchived）及群成员之间独立隔离
    await rpcCall(baseUrl, alice.accessToken, "session.update", {
      sessionId: groupSession.id,
      isArchived: true
    });
    const aliceExcludeArch = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "GroupHistGamma401", includeArchived: false }
    );
    expect(aliceExcludeArch.total).toBe(0);

    const aliceIncludeDefault = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "GroupHistGamma401" }
    );
    expect(aliceIncludeDefault.total).toBe(1);

    const bobStillActive = await rpcCall<SessionSearchResponse>(
      baseUrl,
      bob.accessToken,
      "session.search",
      { query: "GroupHistGamma401", includeArchived: false }
    );
    expect(bobStillActive.total).toBe(1);

    // 5. 验证跨用户隔离：Bob 无法搜出 Alice 私聊 Bot 的消息
    const bobCrossBot = await rpcCall<SessionSearchResponse>(
      baseUrl,
      bob.accessToken,
      "session.search",
      { query: "BotHistAlpha401" }
    );
    expect(bobCrossBot.total).toBe(0);

    // 6. 验证 user_dm 单向删除聊天记录（cleared_before_seq）隔离
    await rpcCall(baseUrl, alice.accessToken, "session.delete", { sessionId: userDmSession.id });
    const aliceAfterClear = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "UserDmHistDelta401" }
    );
    expect(aliceAfterClear.total).toBe(0);

    const bobAfterAliceClear = await rpcCall<SessionSearchResponse>(
      baseUrl,
      bob.accessToken,
      "session.search",
      { query: "UserDmHistDelta401" }
    );
    expect(bobAfterAliceClear.total).toBe(1);

    // 清空后再发新消息，清空方重新可见且可搜出新消息，但仍搜不出旧消息
    await rpcCall(baseUrl, bob.accessToken, "session.send", {
      sessionId: userDmSession.id,
      content: "清空后的新协作消息 UserDmPostClear401"
    });
    const aliceAfterNew = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "UserDmPostClear401" }
    );
    expect(aliceAfterNew.total).toBe(1);
    const aliceStillNoOld = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "UserDmHistDelta401" }
    );
    expect(aliceStillNoOld.total).toBe(0);

    // 7. 验证超过 300 条事件的会话，命中早期历史消息后 session.get({ includeSeq }) 能加载到目标消息
    for (let i = 1; i <= 320; i += 1) {
      await orch.eventStore.append(groupSession.id, `run_fill_${i}`, {
        type: "message.user",
        messageId: `msg_fill_${i}`,
        content: `批量填充第 ${i} 条消息`,
        attachments: [],
        sender: { kind: "user", id: bob.user.id, name: bob.user.displayName },
        threadRootId: `msg_fill_${i}`
      });
    }
    const defaultDetail = await rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
      sessionId: groupSession.id
    });
    expect(defaultDetail.events.some((e) => e.seq === grpHistEnv.seq)).toBe(false);

    const locatedDetail = await rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
      sessionId: groupSession.id,
      includeSeq: grpHistEnv.seq
    });
    expect(locatedDetail.events.some((e) => e.seq === grpHistEnv.seq)).toBe(true);
    expect(
      locatedDetail.events.some(
        (e) => e.event.type === "message.user" && e.event.messageId === "msg_grp_hist_1"
      )
    ).toBe(true);

    // 8. 验证 0023 静态迁移回填 SQL 对存量数据（置空后重建）幂等生效
    await db.query(
      "UPDATE cc_chat_events SET event_type = NULL, search_text = NULL WHERE session_id = $1",
      [botDmId]
    );
    const sql21Path = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../migrations/0023_chat_message_search.sql"
    );
    const sql21 = await fs.readFile(sql21Path, "utf8");
    await db.exec!(sql21);

    const afterBackfill = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "BotHistAlpha401" }
    );
    expect(afterBackfill.total).toBe(1);
    const afterBackfillAtt = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "BotAttach401" }
    );
    expect(afterBackfillAtt.total).toBe(1);
    const afterBackfillLeak = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "InternalDraftFile401" }
    );
    expect(afterBackfillLeak.total).toBe(0);

    // 9. 验证管理员停用 Bot 后，Bot 私聊历史不再出现在搜索结果中
    const disableBotRes = await fetch(
      `${baseUrl}/api/admin/bots/${encodeURIComponent(botCreated.bot.id)}/disable`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminAuth.accessToken}`
        }
      }
    );
    expect(disableBotRes.status).toBe(200);
    const afterDisable = await rpcCall<SessionSearchResponse>(
      baseUrl,
      alice.accessToken,
      "session.search",
      { query: "BotHistAlpha401" }
    );
    expect(afterDisable.total).toBe(0);

    // 10. 验证空白 query 遵循协议返回 -32602
    const invalidRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "invalid_search",
        method: "session.search",
        params: { query: "   " }
      })
    });
    const invalidJson = (await invalidRes.json()) as { error?: { code: number } };
    expect(invalidJson.error?.code).toBe(-32602);
  }, 30_000);

  it("merges and paginates direct workbench sessions with cloud chat sessions cleanly (#401)", async () => {
    const { baseUrl, alice, bob } = await setupSuperagentCluster();

    const directSession = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      title: "Workbench Mixed Search Session"
    });
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: directSession.id,
      content: "工作台直聊探针 MixedSearchProbe401"
    });
    await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId: directSession.id }),
      (detail) => detail.session.status === "idle",
      10_000
    );

    const dmSession = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "user_dm",
      peerUserId: bob.user.id
    });
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: dmSession.id,
      content: "一对一消息探针 MixedSearchProbe401"
    });

    const page1 = await rpcCall<SessionSearchResponse>(baseUrl, alice.accessToken, "session.search", {
      query: "MixedSearchProbe401",
      limit: 1,
      offset: 0
    });
    expect(page1.total).toBe(2);
    expect(page1.items).toHaveLength(1);
    expect(page1.hasMore).toBe(true);

    const page2 = await rpcCall<SessionSearchResponse>(baseUrl, alice.accessToken, "session.search", {
      query: "MixedSearchProbe401",
      limit: 1,
      offset: 1
    });
    expect(page2.total).toBe(2);
    expect(page2.items).toHaveLength(1);
    expect(page2.hasMore).toBe(false);

    const ids = new Set([page1.items[0]!.sessionId, page2.items[0]!.sessionId]);
    expect(ids).toEqual(new Set([directSession.id, dmSession.id]));
  }, 25_000);
});
