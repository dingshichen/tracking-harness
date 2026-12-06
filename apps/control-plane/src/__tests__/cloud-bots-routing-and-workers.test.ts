import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import type {
  AttachmentRef,
  BotDetail,
  BotSummary,
  BotTicketCard,
  BotTicketDetail,
  HarnessEventEnvelope,
  SessionDetail,
  SessionSummary
} from "@tracking-harness/protocol";
import { registerCloudBotCleanup, rpcCall, waitForCondition, setupSuperagentCluster } from "./helpers/cloud-bots-helpers.js";

registerCloudBotCleanup();

describe("Super-agent Cloud Bot routing, parallel workers, attention & routines", () => {
  it("handles Router direct answer, parallel Workers without blocking, thread fast-path followup, and Worker handback", async () => {
    const { baseUrl, alice } = await setupSuperagentCluster();

    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "架构助手", instructions: "高效并行处理任务" }
    );

    // 1. 简单问答：Router 直接 sa_route(answer) 回复，不派生工单
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[sa-answer] 你好，今天进展如何？"
    });
    const afterAnswer = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) =>
        d.events.some(
          (e) => e.event.type === "message.completed" && e.event.content.includes("收到：")
        )
    );
    expect(
      afterAnswer.events.some(
        (e) => e.event.type === "message.completed" && e.event.content.includes("收到：")
      )
    ).toBe(true);
    expect(afterAnswer.tickets ?? []).toHaveLength(0);

    // 2. 并行提交两个工作任务（一个慢任务 + 一个快任务），应各自派生独立工单且互不阻塞
    const send1 = await rpcCall<{ runId: string; messageId: string; threadRootId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: bot.dmSessionId,
        content: "[sa-slow:400] 帮我排查订单服务慢查询"
      }
    );
    const send2 = await rpcCall<{ runId: string; messageId: string; threadRootId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: bot.dmSessionId,
        content: "[sa-task] 帮我整理接口变更清单"
      }
    );

    const ticketsAfterBoth = await waitForCondition(
      () =>
        rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
          sessionId: bot.dmSessionId
        }),
      (list) => list.length >= 2 && list.every((t) => t.state === "completed")
    );
    expect(ticketsAfterBoth.length).toBe(2);
    expect(ticketsAfterBoth.every((t) => t.state === "completed")).toBe(true);

    // 检查工单详情与话题详情
    const ticket2 = ticketsAfterBoth.find((t) => t.threadRootId === send2.threadRootId)!;
    expect(ticket2).toBeDefined();
    const detail2 = await rpcCall<BotTicketDetail>(baseUrl, alice.accessToken, "bot.ticket.get", {
      botId: bot.id,
      ticketId: ticket2.ticketId
    });
    expect(detail2.assignments.length).toBeGreaterThanOrEqual(1);
    expect(detail2.assignments[0]?.report?.state).toBe("ready");

    // 3. 话题内追问快路径：带 replyToMessageId 直接路由给原 Worker（sa_ack + sa_report）
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      replyToMessageId: send2.messageId,
      content: "顺便补充鉴权字段说明"
    });
    const threadDetail = await waitForCondition(
      () =>
        rpcCall<{
          rootEvent: HarnessEventEnvelope | null;
          events: HarnessEventEnvelope[];
          tickets: BotTicketCard[];
        }>(baseUrl, alice.accessToken, "session.thread.get", {
          sessionId: bot.dmSessionId,
          rootMessageId: send2.threadRootId
        }),
      (td) =>
        td.events.some(
          (e) =>
            e.event.type === "message.completed" && e.event.content.includes("收到补充信息")
        )
    );
    expect(threadDetail.rootEvent).not.toBeNull();
    expect(threadDetail.tickets.some((t) => t.ticketId === ticket2.ticketId)).toBe(true);
    expect(
      threadDetail.events.some(
        (e) => e.event.type === "message.completed" && e.event.content.includes("收到补充信息")
      )
    ).toBe(true);

    // 4. Worker 退回（sa_handback）：在旧话题下发无关新任务标记 [sa-handback]，应回流 Router 并由 Router 承接
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      replyToMessageId: send1.messageId,
      content: "[sa-handback] 顺便帮我新建一个独立工单检查日志"
    });
    const afterHandback = await waitForCondition(
      () =>
        rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
          sessionId: bot.dmSessionId
        }),
      (list) => list.length >= 3
    );
    expect(afterHandback.length).toBeGreaterThanOrEqual(3);
  }, 35_000);

  it("handles Attention card question & thread reply resolution, async bg_start, files/artifacts, real upload, and group mention gate", async () => {
    const { baseUrl, db, tempDir, alice, bob } = await setupSuperagentCluster();

    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "运维助手", instructions: "处理变更审批与后台脚本" }
    );

    // 1. Attention 提问卡片闭环
    const attSend = await rpcCall<{ messageId: string; threadRootId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: bot.dmSessionId,
        content: "[sa-attention] 帮我执行数据库索引清理"
      }
    );
    const withAttention = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) => (d.pendingAttentions?.length ?? 0) > 0
    );
    const attention = withAttention.pendingAttentions?.[0];
    expect(attention).toBeDefined();
    expect(attention?.question).toContain("是否同意继续");
    expect(
      withAttention.tickets?.find((t) => t.ticketId === attention?.ticketId)?.state
    ).toBe("person/answer");

    // 人类在对应话题下回复同意 → 直达 Worker → 解除 Attention 并汇报 ready
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      replyToMessageId: attSend.threadRootId,
      content: "同意继续执行"
    });
    const afterResolved = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) =>
        (d.pendingAttentions?.length ?? 0) === 0 &&
        d.events.some(
          (e) =>
            e.event.type === "bot.attention.resolved" &&
            e.event.ticketId === attention?.ticketId
        ) &&
        d.tickets?.find((t) => t.ticketId === attention?.ticketId)?.state === "completed"
    );
    expect(afterResolved.pendingAttentions ?? []).toHaveLength(0);
    expect(
      afterResolved.tickets?.find((t) => t.ticketId === attention?.ticketId)?.state
    ).toBe("completed");

    // 2. 异步后台任务（bg_start → 完成后唤醒 Worker → 汇报交付）
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[sa-bg] 帮我跑后台构建脚本"
    });
    const afterBg = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) =>
        d.events.some(
          (e) => e.event.type === "message.completed" && e.event.content.includes("bg-job-ok")
        )
    );
    expect(
      afterBg.events.some(
        (e) => e.event.type === "message.completed" && e.event.content.includes("bg-job-ok")
      )
    ).toBe(true);

    // 3. 文件产出（bot.file.produced + previewFile）与 Artifact（artifact.emitted）
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[sa-write:/report.md] 帮我写入巡检报告"
    });
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[sa-artifact:markdown:巡检交付物] 帮我生成产物"
    });
    const afterAssets = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) =>
        (d.libraryFiles?.length ?? 0) > 0 &&
        (d.artifacts?.length ?? 0) > 0
    );
    const producedFile = afterAssets.libraryFiles?.[0];
    expect(producedFile?.path).toContain("report.md");
    expect(afterAssets.artifacts.some((a) => a.title === "巡检交付物")).toBe(true);

    const preview = await rpcCall<{ kind: string; textContent?: string }>(
      baseUrl,
      alice.accessToken,
      "workspace.previewFile",
      { sessionId: bot.dmSessionId, path: producedFile!.path }
    );
    expect(preview.kind).toBe("text");
    expect(preview.textContent).toContain("Super-agent Worker");

    const botSpace = await db.query<{ runtime_space_id: string }>(
      "SELECT runtime_space_id FROM cc_bots WHERE id = $1", [bot.id]
    );
    const deleteProducedFile = (filePath: string) =>
      fs.unlink(path.join(tempDir, "sandboxes", botSpace.rows[0]!.runtime_space_id, filePath));
    await deleteProducedFile(producedFile!.path);
    const afterDelete = await rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
      sessionId: bot.dmSessionId
    });
    expect(afterDelete.events.some(({ event }) => event.type === "bot.file.produced")).toBe(true);
    expect(afterDelete.libraryFiles).toEqual([]);
    expect(afterDelete.artifacts.some((artifact) => artifact.title === "巡检交付物")).toBe(true);

    // 4. 真实附件上传落盘到 Bot 沙箱
    const uploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`,
        "X-Session-Id": bot.dmSessionId
      },
      body: JSON.stringify({
        sessionId: bot.dmSessionId,
        name: "spec.txt",
        contentBase64: Buffer.from("hello superagent", "utf8").toString("base64"),
        mimeType: "text/plain"
      })
    });
    expect(uploadRes.status).toBe(200);
    const attachment = (await uploadRes.json()) as AttachmentRef;
    expect(attachment.name).toContain("spec.txt");
    expect(attachment.path).toContain(".tracking-harness/uploads/");

    // 5. 群聊门控：未 @Bot 保持静默；显式 @Bot 回复
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "发布协同群",
      participantUserIds: [bob.user.id],
      participantBotIds: [bot.id]
    });
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: group.id,
      content: "大家今天下午 3 点同步一下进度"
    });
    await new Promise((r) => setTimeout(r, 600));
    const groupAfterChatter = await rpcCall<SessionDetail>(
      baseUrl,
      alice.accessToken,
      "session.get",
      { sessionId: group.id }
    );
    expect(groupAfterChatter.events.some((e) => e.event.type === "message.completed")).toBe(false);

    await rpcCall(baseUrl, bob.accessToken, "session.send", {
      sessionId: group.id,
      content: `@${bot.name} [sa-answer] 确认一下今天发版窗口`
    });
    const groupAfterMention = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
          sessionId: group.id
        }),
      (d) => d.events.some((e) => e.event.type === "message.completed")
    );
    expect(groupAfterMention.events.some((e) => e.event.type === "message.completed")).toBe(true);

    await rpcCall(baseUrl, bob.accessToken, "session.send", {
      sessionId: group.id,
      content: `@${bot.name} [sa-write:/group-report.md] 生成群聊报告`
    });
    const readGroup = () => rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", { sessionId: group.id });
    const groupWithFile = await waitForCondition(readGroup, (detail) => Boolean(detail.libraryFiles?.length));
    expect(groupWithFile.libraryFiles?.[0]?.name).toBe("group-report.md");
    await deleteProducedFile(groupWithFile.libraryFiles![0]!.path);
    expect((await readGroup()).libraryFiles).toEqual([]);
  }, 40_000);

  it("supports manual stop, routine scheduling & due dispatch, atomic concurrent event seq, and WS subscribed ack", async () => {
    const { cp, baseUrl, alice, db } = await setupSuperagentCluster();

    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "调度助手", instructions: "负责定时与长耗时任务" }
    );

    // 1. 并发 12 次 append 事件不产生 seq 冲突且严格单调
    const appended = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        cp.superagentOrchestrator.eventStore.append(
          bot.dmSessionId,
          `run_conc_${idx}`,
          {
            type: "bot.notice",
            noticeId: `ntc_conc_${idx}`,
            botId: bot.id,
            botName: bot.name,
            reason: "system",
            content: `并发消息 #${idx}`
          },
          { markUnreadForUsers: false }
        )
      )
    );
    const seqs = appended.map((e) => e.seq).sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

    // 2. WebSocket 订阅回放 + subscribed 确认帧 + 实时推送
    const wsTicketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({ purpose: "ws", sessionId: bot.dmSessionId })
    });
    expect(wsTicketRes.status).toBe(200);
    const { ticket: wsTicket } = (await wsTicketRes.json()) as { ticket: string };

    const wsFrames: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(
      `${baseUrl.replace(/^http/, "ws")}/ws?ticket=${encodeURIComponent(wsTicket)}`
    );
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (buf) => {
      wsFrames.push(JSON.parse(buf.toString()) as Record<string, unknown>);
    });
    ws.send(JSON.stringify({ type: "subscribe", sessionId: bot.dmSessionId, afterSeq: 10 }));

    await waitForCondition(
      async () => wsFrames,
      (frames) => frames.some((f) => f.type === "subscribed")
    );
    const subAck = wsFrames.find((f) => f.type === "subscribed");
    expect(subAck?.sessionId).toBe(bot.dmSessionId);
    expect(subAck?.lastSeq).toBe(12);
    const replayedSeqs = wsFrames
      .filter((f) => f.type === "event")
      .map((f) => (f.envelope as HarnessEventEnvelope).seq);
    expect(replayedSeqs).toEqual([11, 12]);

    // 追加一条实时事件，WS 应立即收到
    await cp.superagentOrchestrator.eventStore.append(
      bot.dmSessionId,
      "run_live",
      {
        type: "bot.notice",
        noticeId: "ntc_live_1",
        botId: bot.id,
        botName: bot.name,
        reason: "system",
        content: "实时事件"
      },
      { markUnreadForUsers: false }
    );
    await waitForCondition(
      async () => wsFrames,
      (frames) =>
        frames.some(
          (f) => f.type === "event" && (f.envelope as HarnessEventEnvelope).seq === 13
        )
    );
    ws.close();

    // 3. 人工停止慢任务
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[sa-slow:4000] 帮我执行长时间压测"
    });
    const slowTickets = await waitForCondition(
      () =>
        rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
          sessionId: bot.dmSessionId
        }),
      (list) => list.some((t) => !t.ended)
    );
    const runningTicket = slowTickets.find((t) => !t.ended)!;
    const stoppedCard = await rpcCall<BotTicketCard>(
      baseUrl,
      alice.accessToken,
      "bot.ticket.stop",
      { botId: bot.id, ticketId: runningTicket.ticketId, reason: "测试手动中止" }
    );
    expect(stoppedCard.state).toBe("stopped");
    expect(stoppedCard.ended?.outcome).toBe("stopped");

    // 4. 口头例行任务调度 + 到期触发（RoutineSource → 派单完成）
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[sa-routine] 30 分钟后检查服务延迟"
    });
    const routineRow = await waitForCondition(
      async () => {
        const res = await db.query<{ id: string; name: string; prompt: string }>(
          "SELECT id, name, prompt FROM cc_routines WHERE bot_id = $1 LIMIT 1",
          [bot.id]
        );
        return res.rows[0] ?? null;
      },
      (r) => r !== null
    );
    expect(routineRow).not.toBeNull();

    // 手动触发该例行任务到期，验证进入 Super-agent Routine 派发链路
    await cp.superagentOrchestrator.enqueueRoutineDue({
      routineId: routineRow!.id,
      orgId: alice.activeOrg.id,
      ownerUserId: alice.user.id,
      botId: bot.id,
      targetSessionId: bot.dmSessionId,
      name: routineRow!.name,
      prompt: routineRow!.prompt,
      oneShot: true
    });
    const ticketsAfterRoutine = await waitForCondition(
      () =>
        rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
          botId: bot.id
        }),
      (list) => list.length >= 2 && list.some((t) => t.state === "completed")
    );
    expect(ticketsAfterRoutine.some((t) => t.state === "completed")).toBe(true);
  }, 35_000);

  it("isolates group attention cards and overdue reminders by recipientUserId (#327)", async () => {
    const { baseUrl, alice, bob } = await setupSuperagentCluster({
      botDecisionReminderAfterMs: 350
    });
    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "群聊协调助手", instructions: "处理群聊任务" }
    );
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "灰度审批群",
      participantUserIds: [bob.user.id],
      participantBotIds: [bot.id]
    });

    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: group.id,
      content: "@群聊协调助手 [sa-attention] 请确认生产灰度放量"
    });

    const aliceDet = await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId: group.id }),
      (det) =>
        (det.pendingAttentions?.length ?? 0) === 1 &&
        det.events.some((e) => e.event.type === "bot.attention.requested")
    );
    expect(aliceDet.pendingAttentions?.[0]?.recipientUserId).toBe(alice.user.id);
    expect(
      aliceDet.events.some(
        (e) =>
          e.event.type === "bot.attention.requested" &&
          e.event.attention.recipientUserId === alice.user.id
      )
    ).toBe(true);

    // 成员 B 看不到属于成员 A 的待回答卡片与历史/实时提醒事件
    const bobDetBefore = await rpcCall<SessionDetail>(
      baseUrl,
      bob.accessToken,
      "session.get",
      { sessionId: group.id }
    );
    expect(bobDetBefore.pendingAttentions ?? []).toHaveLength(0);
    expect(bobDetBefore.events.some((e) => e.event.type === "bot.attention.requested")).toBe(false);

    // 超过提醒阈值后，仅成员 A 收到「仍在等待确认」短提醒，成员 B 仍不可见
    const aliceReminded = await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId: group.id }),
      (det) =>
        det.events.some(
          (e) =>
            e.event.type === "bot.notice" && e.event.content.includes("仍在等待确认")
        )
    );
    expect(
      aliceReminded.events.filter(
        (e) => e.event.type === "bot.notice" && e.event.content.includes("仍在等待确认")
      )
    ).toHaveLength(1);

    const bobDetAfter = await rpcCall<SessionDetail>(
      baseUrl,
      bob.accessToken,
      "session.get",
      { sessionId: group.id }
    );
    expect(bobDetAfter.pendingAttentions ?? []).toHaveLength(0);
    expect(
      bobDetAfter.events.some(
        (e) => e.event.type === "bot.notice" && e.event.content.includes("仍在等待确认")
      )
    ).toBe(false);
  }, 30_000);

  it("retries failed [sa-fail] ticket to completion without stop/launch race and surfaces BOT_MODEL_DISABLED permanently (#327/#328)", async () => {
    const { baseUrl, adminAuth, prov, workerModel, routerModel, alice } =
      await setupSuperagentCluster();
    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "发布执行助手", instructions: "处理发布脚本与异常重试" }
    );

    // 1. 首次执行 [sa-fail] 进入 person/failed，手动重试后顺利完成（#328）
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[sa-fail] 执行生产发布校验脚本"
    });
    const failedTicket = await waitForCondition(
      async () => {
        const list = await rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
          sessionId: bot.dmSessionId
        });
        return list.find((t) => t.state === "person/failed") ?? null;
      },
      (t) => t !== null
    );
    expect(failedTicket?.canRetry).toBe(true);

    await rpcCall<BotTicketCard>(baseUrl, alice.accessToken, "bot.ticket.retry", {
      botId: bot.id,
      ticketId: failedTicket!.ticketId
    });
    const completedCard = await waitForCondition(
      async () => {
        const list = await rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
          sessionId: bot.dmSessionId
        });
        return list.find((t) => t.ticketId === failedTicket!.ticketId && t.state === "completed") ?? null;
      },
      (t) => t !== null
    );
    expect(completedCard?.state).toBe("completed");
    const retriedDetail = await rpcCall<BotTicketDetail>(
      baseUrl,
      alice.accessToken,
      "bot.ticket.get",
      { botId: bot.id, ticketId: failedTicket!.ticketId }
    );
    expect(retriedDetail.assignments.length).toBeGreaterThanOrEqual(2);

    // 2. Bot 模型停用时快速中止评估重试、发出一条 run_failed notice，且恢复模型后可继续对话（#327）
    const tempModelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "mock-router-disabled",
        label: "Disabled Mock Model",
        enabled: true
      })
    });
    expect(tempModelRes.status).toBe(200);
    const disabledModel = (await tempModelRes.json()) as { id: string };

    const setTempRes = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ botModelId: disabledModel.id, botRouterModelId: null })
    });
    expect(setTempRes.status).toBe(200);

    const disableModelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        id: disabledModel.id,
        providerId: prov.id,
        modelKey: "mock-router-disabled",
        label: "Disabled Mock Model",
        enabled: false
      })
    });
    expect(disableModelRes.status).toBe(200);

    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "整理本周故障总结"
    });
    const failedNoticeDet = await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId: bot.dmSessionId }),
      (det) =>
        det.events.some(
          (e) =>
            e.event.type === "bot.notice" &&
            e.event.reason === "run_failed" &&
            e.event.content.includes("Bot 运行模型已停用")
        )
    );
    expect(
      failedNoticeDet.events.filter(
        (e) => e.event.type === "bot.notice" && e.event.reason === "run_failed"
      )
    ).toHaveLength(1);

    // 恢复组织模型后应能立即响应下一条消息（评估状态未卡死）
    await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ botModelId: workerModel.id, botRouterModelId: routerModel.id })
    });
    const astBeforeRecover = failedNoticeDet.events.filter(
      (e) => e.event.type === "message.completed"
    ).length;
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "你好，请确认当前恢复正常了吗"
    });
    const recoveredDet = await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId: bot.dmSessionId }),
      (det) =>
        det.events.filter((e) => e.event.type === "message.completed").length > astBeforeRecover
    );
    expect(
      recoveredDet.events.filter((e) => e.event.type === "message.completed").length
    ).toBeGreaterThan(astBeforeRecover);
  }, 35_000);

  it("supports ticket readable labels (#334), selective session.abort & thinking router stop (#339), and permanent bot.delete group cleanup (#343)", async () => {
    const { baseUrl, alice, bob, db } = await setupSuperagentCluster();

    // #343: 张三创建两个 Bot 并共享 botA 给李四，再一起拉入群聊
    const createdA = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "待删共享助手", instructions: "协助清理验证" }
    );
    const createdB = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "保留群助手", instructions: "保留在群里" }
    );
    await rpcCall(baseUrl, alice.accessToken, "bot.update", {
      botId: createdA.bot.id,
      shareScope: "users",
      sharedUserIds: [bob.user.id]
    });
    const bobViewA = await rpcCall<BotDetail>(baseUrl, bob.accessToken, "bot.get", {
      botId: createdA.bot.id
    });
    expect(bobViewA.dmSessionId).toBeTruthy();

    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "清理验证群",
      participantUserIds: [bob.user.id],
      participantBotIds: [createdA.bot.id, createdB.bot.id]
    });
    expect(
      group.participants?.some((p) => p.type === "bot" && p.id === createdA.bot.id)
    ).toBe(true);

    // 非创建者李四无权删除 Bot
    await expect(
      rpcCall(baseUrl, bob.accessToken, "bot.delete", { botId: createdA.bot.id })
    ).rejects.toThrow();

    // 创建者张三永久删除 botA：双方私聊销毁，群成员移除 botA，botB 与群聊本身保留
    const delRes = await rpcCall<{ deleted: boolean; botId: string }>(
      baseUrl,
      alice.accessToken,
      "bot.delete",
      { botId: createdA.bot.id }
    );
    expect(delRes.deleted).toBe(true);

    const aliceBotsAfterDel = await rpcCall<BotSummary[]>(baseUrl, alice.accessToken, "bot.list");
    expect(aliceBotsAfterDel.some((b) => b.id === createdA.bot.id)).toBe(false);
    expect(aliceBotsAfterDel.some((b) => b.id === createdB.bot.id)).toBe(true);

    const aliceSessionsAfter = await rpcCall<SessionSummary[]>(
      baseUrl,
      alice.accessToken,
      "session.list"
    );
    expect(aliceSessionsAfter.some((s) => s.id === createdA.bot.dmSessionId)).toBe(false);
    const updatedGroup = aliceSessionsAfter.find((s) => s.id === group.id);
    expect(
      updatedGroup?.participants?.some((p) => p.type === "bot" && p.id === createdA.bot.id)
    ).toBe(false);
    expect(
      updatedGroup?.participants?.some((p) => p.type === "bot" && p.id === createdB.bot.id)
    ).toBe(true);

    const bobSessionsAfter = await rpcCall<SessionSummary[]>(
      baseUrl,
      bob.accessToken,
      "session.list"
    );
    expect(bobSessionsAfter.some((s) => s.id === bobViewA.dmSessionId)).toBe(false);

    // #334 & #339: 启动两个慢任务，校验详情可读标签与按 ticketId 选择性停止
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: createdB.bot.dmSessionId!,
      content: "[sa-slow:5000] 慢任务一：检查编译耗时"
    });
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: createdB.bot.dmSessionId!,
      content: "[sa-slow:5000] 慢任务二：检查测试耗时"
    });

    const runningTickets = await waitForCondition(
      () =>
        rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
          sessionId: createdB.bot.dmSessionId!
        }),
      (list) => list.filter((t) => t.state === "working" || t.state === "working/queued").length >= 2,
      20_000
    );
    expect(runningTickets.length).toBeGreaterThanOrEqual(2);
    const firstTicket = runningTickets[0]!;
    const secondTicket = runningTickets[1]!;

    // #334: bot.ticket.get 返回人类可读线程标题与 threadRootId；用户无显示名时不回落裸 ID
    const detail = await rpcCall<BotTicketDetail>(baseUrl, alice.accessToken, "bot.ticket.get", {
      botId: createdB.bot.id,
      ticketId: firstTicket.ticketId
    });
    expect(detail.requestedBy).toBe("张三");
    expect(detail.threads.length).toBeGreaterThan(0);
    expect(detail.threads[0]?.label).toBeTruthy();
    expect(detail.threads[0]?.threadRootId).toBeTruthy();

    const savedMandateRes = await db.query<{ mandate: Record<string, unknown> }>(
      "SELECT mandate FROM sa_tickets WHERE id = $1",
      [firstTicket.ticketId]
    );
    const origMandate = savedMandateRes.rows[0]!.mandate;
    await db.query(
      "UPDATE sa_tickets SET mandate = jsonb_set(mandate, '{actor}', (mandate->'actor') - 'name') WHERE id = $1",
      [firstTicket.ticketId]
    );
    await db.query("UPDATE cc_users SET display_name = '' WHERE id = $1", [alice.user.id]);
    const detailNoName = await rpcCall<BotTicketDetail>(
      baseUrl,
      alice.accessToken,
      "bot.ticket.get",
      { botId: createdB.bot.id, ticketId: firstTicket.ticketId }
    );
    expect(detailNoName.requestedBy).toBe("");
    await db.query("UPDATE sa_tickets SET mandate = $2::jsonb WHERE id = $1", [
      firstTicket.ticketId,
      JSON.stringify(origMandate)
    ]);
    await db.query("UPDATE cc_users SET display_name = '张三' WHERE id = $1", [alice.user.id]);

    // #339: session.abort 传 ticketId 只停止 firstTicket，secondTicket 继续保持运行
    const selectiveAbort = await rpcCall<{ aborted: boolean; abortedBotIds?: string[] }>(
      baseUrl,
      alice.accessToken,
      "session.abort",
      {
        sessionId: createdB.bot.dmSessionId!,
        botId: createdB.bot.id,
        ticketId: firstTicket.ticketId
      }
    );
    expect(selectiveAbort.aborted).toBe(true);

    const afterSelective = await waitForCondition(
      () =>
        rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
          sessionId: createdB.bot.dmSessionId!
        }),
      (list) => list.find((t) => t.ticketId === firstTicket.ticketId)?.state === "stopped"
    );
    expect(afterSelective.find((t) => t.ticketId === firstTicket.ticketId)?.state).toBe("stopped");
    const secondAfter = afterSelective.find((t) => t.ticketId === secondTicket.ticketId);
    expect(["working", "working/queued"]).toContain(secondAfter?.state);

    // 停止剩余运行中任务并确认发送带思考的短消息后，session.abort 可主动打断思考中的 Router
    await rpcCall(baseUrl, alice.accessToken, "session.abort", {
      sessionId: createdB.bot.dmSessionId!,
      botId: createdB.bot.id,
      ticketId: secondTicket.ticketId
    });

    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: createdB.bot.dmSessionId!,
      content: "[sa-slow:4000] 打断思考中的任务"
    });
    const routerAbort = await rpcCall<{ aborted: boolean; abortedBotIds?: string[] }>(
      baseUrl,
      alice.accessToken,
      "session.abort",
      { sessionId: createdB.bot.dmSessionId! }
    );
    expect(routerAbort.aborted).toBe(true);
  }, 45_000);
});
