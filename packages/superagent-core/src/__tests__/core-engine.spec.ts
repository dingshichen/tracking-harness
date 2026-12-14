import { describe, expect, it } from "vitest";
import {
  buildCandidateCard,
  checkedImText,
  createInternalPolicy,
  createInternalScope,
  Engine,
  IM_WORDS,
  key,
  MemoryRepositories,
  RECOVERY_NOTE,
  ticketCardState,
  ticketStage,
  UserError,
  wordCount,
  type Candidate,
  type DomainEvent,
  type OutboundMessage,
  type ReplyStatus,
  type Trigger
} from "../index.js";

function createTestHarness(opts?: { paused?: boolean; evalTimeoutMs?: number }) {
  const repo = new MemoryRepositories();
  let nowMs = Date.parse("2026-12-04T00:00:00.000Z");
  let policyVersion = "v1";
  let paused = opts?.paused ?? false;
  const evalTimeoutMs = opts?.evalTimeoutMs ?? 120_000;

  const candidates: Candidate[] = [];
  const releasedEvals: string[] = [];
  const launches: { ticketId: string; assignmentId: string }[] = [];
  const deliveries: { ticketId: string; assignmentId: string }[] = [];
  const stops: { ticketId: string; assignmentId: string; reason: string }[] = [];
  const outboxMap = new Map<string, { msg: OutboundMessage; status: ReplyStatus }>();
  const events: DomainEvent[] = [];

  const engine = new Engine({
    repo,
    policy: () => createInternalPolicy({ version: policyVersion, paused, evalTimeoutMs }),
    scope: createInternalScope(),
    assessor: {
      request: (_tx, c) => {
        candidates.push(c);
      },
      release: (_tx, evalId) => {
        releasedEvals.push(evalId);
      }
    },
    executor: {
      start: (_tx, t, a) => {
        launches.push({ ticketId: t.id, assignmentId: a.id });
      },
      deliver: (_tx, t, a) => {
        deliveries.push({ ticketId: t.id, assignmentId: a.id });
      },
      stop: (_tx, t, a, reason) => {
        stops.push({ ticketId: t.id, assignmentId: a.id, reason });
      }
    },
    outbox: {
      send: (_tx, msg) => {
        if (!outboxMap.has(msg.id)) {
          outboxMap.set(msg.id, { msg, status: "pending" });
        }
      },
      status: (_tx, id) => outboxMap.get(id)?.status,
      withdraw: (_tx, id) => {
        const entry = outboxMap.get(id);
        if (entry && entry.status === "pending") outboxMap.delete(id);
      }
    },
    now: () => new Date(nowMs).toISOString(),
    emit: (ev) => events.push(ev)
  });

  const tick = (deltaMs: number) => {
    nowMs += deltaMs;
  };

  let seq = 0;
  const makeTrigger = (overrides: Partial<Trigger> = {}): Trigger => {
    seq += 1;
    const threadId = overrides.threads?.[0]?.id ?? `sess_1:msg_${seq}`;
    const source = overrides.source ?? "chat";
    return {
      id: overrides.id ?? key("chat", "bot_1", `msg_${seq}`),
      source,
      threads: overrides.threads ?? [{ source, id: threadId }],
      actor: overrides.actor ?? { source, id: "user_a", name: "张三" },
      human: overrides.human ?? true,
      addressed: "addressed" in overrides ? overrides.addressed : "direct",
      at: overrides.at ?? new Date(nowMs).toISOString(),
      text: overrides.text ?? `消息 ${seq}`,
      channel:
        "channel" in overrides
          ? overrides.channel
          : { source, thread: `${source}:${threadId}`, address: { sessionId: "sess_1", threadRootId: `msg_${seq}` } },
      conversation: overrides.conversation ?? { id: "sess_1", kind: "bot_dm", label: "张三的私聊" },
      meta: overrides.meta ?? {}
    };
  };

  const settleExecutor = async () => {
    while (launches.length > 0 || deliveries.length > 0) {
      const launch = launches.shift();
      if (launch) {
        await engine.assignmentStarted(launch.ticketId, launch.assignmentId);
      }
      const delivery = deliveries.shift();
      if (delivery) {
        const ticket = await repo.tickets.get(delivery.ticketId);
        if (ticket && ticket.undelivered.length > 0) {
          await engine.inputsDelivered(ticket.id, delivery.assignmentId, [...ticket.undelivered]);
        }
      }
    }
  };

  return {
    repo,
    engine,
    candidates,
    releasedEvals,
    launches,
    deliveries,
    stops,
    outboxMap,
    events,
    tick,
    makeTrigger,
    settleExecutor,
    setPaused: (p: boolean) => {
      paused = p;
    },
    setPolicyVersion: (v: string) => {
      policyVersion = v;
    }
  };
}

describe("@tracking-harness/superagent-core domain engine", () => {
  it("serializes evals per thread and batches triggers arriving while an eval runs", async () => {
    const h = createTestHarness();
    const sharedThread = [{ source: "chat", id: "sess_1:root_1" }];

    const t1 = h.makeTrigger({ threads: sharedThread, text: "帮我检查日志" });
    expect(await h.engine.receive(t1)).toBe("stored");
    expect(await h.engine.receive(t1)).toBe("duplicate");

    await h.engine.evaluateDue();
    expect(h.candidates).toHaveLength(1);
    expect(h.candidates[0]!.triggers.map((t) => t.id)).toEqual([t1.id]);

    // 评估进行中再到达两条消息，先进入 pending 防抖队列
    h.tick(1000);
    const t2 = h.makeTrigger({ threads: sharedThread, text: "顺便看看报错堆栈" });
    h.tick(1000);
    const t3 = h.makeTrigger({ threads: sharedThread, text: "最好给出修复建议" });
    await h.engine.receive(t2);
    await h.engine.receive(t3);
    await h.engine.evaluateDue();
    expect(h.candidates).toHaveLength(1);

    // 第一轮评估 ignore 结束后，下一轮评估把 t2、t3 合并成一批
    await h.engine.decide(t1.id, { kind: "ignore", reason: "先等补充" });
    await h.engine.evaluateDue();
    expect(h.candidates).toHaveLength(2);
    expect(h.candidates[1]!.triggers.map((t) => t.id)).toEqual([t2.id, t3.id]);
  });

  it("atomically creates ticket, subscription, acknowledgement, and fans out followups directly to worker", async () => {
    const h = createTestHarness();
    const thread = [{ source: "chat", id: "sess_1:root_a" }];
    const t1 = h.makeTrigger({ threads: thread, text: "帮我写一份架构总结" });
    await h.engine.receive(t1);
    await h.engine.evaluateDue();

    const dec = await h.engine.decide(t1.id, {
      kind: "accept",
      title: "编写架构总结",
      scope: "整理当前仓库架构并输出总结",
      reason: "explicitRouted",
      acknowledgement: "收到，我马上整理架构总结。"
    });
    expect(dec.kind).toBe("accept");
    expect(dec.ticketId).toBeDefined();
    const ticketId = dec.ticketId!;

    // 确认消息已进入 Outbox
    const ackEntry = h.outboxMap.get(key("ack", t1.id));
    expect(ackEntry?.msg.text).toBe("收到，我马上整理架构总结。");
    expect(h.launches).toHaveLength(1);
    await h.settleExecutor();

    // 同一话题内的后续人类消息直通 Worker，不进入 Eval
    h.tick(2000);
    const t2 = h.makeTrigger({ threads: thread, addressed: undefined, text: "再补上数据流图" });
    await h.engine.receive(t2);
    await h.engine.evaluateDue();
    expect(h.candidates).toHaveLength(1); // 没有新候选卡发给 Router
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.ticketId).toBe(ticketId);

    // Router 不可对已被 Worker 认领的跟进执行 accept，但可执行 stop
    await expect(
      h.engine.decide(t2.id, {
        kind: "accept",
        title: "重复单",
        scope: "重复",
        reason: "dup"
      })
    ).rejects.toThrow(UserError);

    // Worker 交回超出范围的消息后，才重新进入 Router 评估
    const queued = await h.engine.handback(ticketId, t2.id, "需要新开设计任务");
    expect(queued).toBe(true);
    await h.engine.evaluateDue();
    expect(h.candidates).toHaveLength(2);
    expect(h.candidates[1]!.triggers[0]!.id).toBe(t2.id);
  });

  it("supports direct router answer without creating a worker and enforces IM word limit", async () => {
    const h = createTestHarness();
    const t1 = h.makeTrigger({ text: "你好，你能做什么？" });
    await h.engine.receive(t1);
    await h.engine.evaluateDue();

    // 超长文本被 100 词硬上限拒绝
    const longWords = Array.from({ length: IM_WORDS + 10 }, (_, i) => `word${i}`).join(" ");
    await expect(h.engine.decide(t1.id, { kind: "answer", text: longWords })).rejects.toThrow(UserError);

    // 简短答复直接写入 Outbox 且不启动 Worker
    const dec = await h.engine.decide(t1.id, { kind: "answer", text: "你好，我可以帮你查代码、改缺陷并并行推进多个任务。" });
    expect(dec.kind).toBe("answer");
    expect(dec.ticketId).toBeUndefined();
    expect(h.launches).toHaveLength(0);
    expect(h.outboxMap.get(key("direct-answer", t1.id))?.msg.text).toContain("并行推进");
  });

  it("wakes ended ticket on human message, ignores bot messages, and blocks human-stopped tickets", async () => {
    const h = createTestHarness();
    const thread = [{ source: "chat", id: "sess_g:root_1" }];
    const t1 = h.makeTrigger({
      threads: thread,
      addressed: "mention",
      conversation: { id: "sess_g", kind: "group", label: "研发群" },
      text: "@助手 查一下构建失败原因"
    });
    await h.engine.receive(t1);
    await h.engine.evaluateDue();
    const dec = await h.engine.decide(t1.id, {
      kind: "accept",
      title: "排查构建失败",
      scope: "排查构建失败",
      reason: "explicitRouted"
    });
    const ticketId = dec.ticketId!;
    await h.settleExecutor();

    // Worker 报告 ready，无 follows 时自动结束为 completed
    const afterReady = await h.engine.report(ticketId, { state: "ready", summary: "已定位是依赖缺失。" });
    expect(afterReady.ended?.outcome).toBe("completed");
    expect(ticketCardState(afterReady)).toBe("completed");

    // 其他 Bot 在该话题发消息不会唤醒已结束的 Ticket
    h.tick(1000);
    const botMsg = h.makeTrigger({
      threads: thread,
      human: false,
      addressed: undefined,
      actor: { source: "chat", id: "bot_other", name: "测试Bot" },
      text: "收到"
    });
    await h.engine.receive(botMsg);
    expect((await h.repo.tickets.get(ticketId))!.ended?.outcome).toBe("completed");
    expect(h.launches).toHaveLength(0);

    // 人类在话题里继续回复 → 自动唤醒同一个 Ticket，无需 Eval
    h.tick(1000);
    const humanFollow = h.makeTrigger({ threads: thread, addressed: undefined, text: "能顺便给出修复补丁吗？" });
    await h.engine.receive(humanFollow);
    const resumed = (await h.repo.tickets.get(ticketId))!;
    expect(resumed.ended).toBeUndefined();
    expect(resumed.assignments).toHaveLength(2);
    expect(h.launches).toHaveLength(1);
    await h.settleExecutor();

    // 人工停止后撤销授权，再有消息也不唤醒，而是走新 Eval
    await h.engine.stopTicket(ticketId, "不需要了");
    expect((await h.repo.tickets.get(ticketId))!.ended?.outcome).toBe("stopped");
    h.tick(1000);
    const afterStop = h.makeTrigger({ threads: thread, addressed: "mention", text: "@助手 重新做一下" });
    await h.engine.receive(afterStop);
    await h.engine.evaluateDue();
    expect((await h.repo.tickets.get(ticketId))!.ended?.outcome).toBe("stopped");
    expect(h.candidates).toHaveLength(2);
  });

  it("handles eval timeout requeues up to 2 times then marks unavailable, and shifts deadline across pause", async () => {
    const h = createTestHarness({ evalTimeoutMs: 10_000 });
    const t1 = h.makeTrigger({ text: "测试超时" });
    await h.engine.receive(t1);
    await h.engine.evaluateDue();
    expect(h.candidates).toHaveLength(1);

    // 未送达前不过期
    h.tick(20_000);
    await h.engine.evaluateDue();
    expect(h.candidates).toHaveLength(1);

    // 送达后开始计时；暂停 30 秒再恢复，deadline 顺延不误超时
    await h.engine.candidateDelivered(h.candidates[0]!.evalId);
    h.tick(5_000);
    h.setPaused(true);
    await h.engine.evaluateDue();
    h.tick(30_000);
    h.setPaused(false);
    await h.engine.evaluateDue();
    expect(h.releasedEvals).toHaveLength(0);

    // 连续超时 2 次重排，第 3 次记 unavailable
    for (let i = 0; i < 3; i += 1) {
      h.tick(12_000);
      await h.engine.evaluateDue();
      if (i < 2) {
        expect(h.candidates).toHaveLength(i + 2);
        await h.engine.candidateDelivered(h.candidates.at(-1)!.evalId);
      }
    }
    const decisions = await h.repo.decisions.byThread(`chat:${t1.threads[0]!.id}`);
    expect(decisions[0]?.kind).toBe("unavailable");
    expect(decisions[0]?.reason[0]?.code).toBe("timeout");
  });

  it("handles attention question, reply gating, retry, and restart recovery", async () => {
    const h = createTestHarness();
    const t1 = h.makeTrigger({ text: "帮我重构登录模块" });
    await h.engine.receive(t1);
    await h.engine.evaluateDue();
    const dec = await h.engine.decide(t1.id, {
      kind: "accept",
      title: "重构登录模块",
      scope: "重构登录模块",
      reason: "explicitRouted"
    });
    const ticketId = dec.ticketId!;
    await h.settleExecutor();

    // Worker 尚未 ready 时，Router 不能发 result
    await expect(
      h.engine.reply({ purpose: "result", ticketId, text: "完成了" })
    ).rejects.toThrow(UserError);

    // Worker 提出结构化问题（attention）
    const withQ = await h.engine.report(ticketId, {
      state: "progress",
      summary: "需要确认是否兼容旧 Token",
      question: "是否需要保留旧版 JWT 兼容？",
      askedBy: t1.id
    });
    expect(ticketStage(withQ)).toEqual({ stage: "person", action: "answer" });
    expect(withQ.attention?.question).toBe("是否需要保留旧版 JWT 兼容？");

    // Router 必须原样复制 question 才可通过 attention 门禁
    await expect(
      h.engine.reply({ purpose: "attention", ticketId, question: "随便改写的问题", text: "确认一下" })
    ).rejects.toThrow(UserError);
    const sentQ = await h.engine.reply({
      purpose: "attention",
      ticketId,
      question: "是否需要保留旧版 JWT 兼容？",
      text: "需要你确认：是否需要保留旧版 JWT 兼容？"
    });
    expect(sentQ.reused).toBe(false);

    // 主机重启中断忙碌中的 Assignment → 以 RECOVERY_NOTE 启动新 Assignment
    const runningAid = withQ.assignments.at(-1)!.id;
    await h.engine.assignmentInterrupted(ticketId, runningAid);
    const restarted = (await h.repo.tickets.get(ticketId))!;
    expect(restarted.assignments).toHaveLength(2);
    expect(restarted.inputs.some((i) => i.kind === "text" && i.text === RECOVERY_NOTE)).toBe(true);

    // 汇报 failed（保留问题时 person/answer 优先；清除问题后变为 person/failed）→ 允许重试
    await h.settleExecutor();
    const failedWithQ = await h.engine.report(ticketId, { state: "failed", summary: "编译失败" });
    expect(ticketCardState(failedWithQ)).toBe("person/answer");
    const failed = await h.engine.report(ticketId, { state: "failed", summary: "编译失败", question: null });
    expect(ticketCardState(failed)).toBe("person/failed");
    const retried = await h.engine.retryTicket(ticketId);
    expect(retried.assignments).toHaveLength(3);
  });

  it("filters unaddressed group messages via Fast Path gate without invoking router", async () => {
    const h = createTestHarness();
    const casual = h.makeTrigger({
      addressed: undefined,
      conversation: { id: "sess_g", kind: "group", label: "日常群" },
      text: "中午吃什么？"
    });
    await h.engine.receive(casual);
    await h.engine.evaluateDue();
    expect(h.candidates).toHaveLength(0);
    const decisions = await h.repo.decisions.byThread(`chat:${casual.threads[0]!.id}`);
    expect(decisions[0]?.kind).toBe("ignore");
    expect(decisions[0]?.reason[0]?.code).toBe("noMention");
  });

  it("builds bounded candidate cards and checks Chinese/English word count", async () => {
    expect(wordCount("你好世界 hello world")).toBeGreaterThanOrEqual(3);
    expect(checkedImText("已修复完成，请查看。")).toBe("已修复完成，请查看。");

    const h = createTestHarness();
    const longText = "甲".repeat(800);
    const t1 = h.makeTrigger({ text: longText });
    await h.engine.receive(t1);
    await h.engine.evaluateDue();
    const card = buildCandidateCard({
      candidate: h.candidates[0]!,
      dispositions: new Map()
    });
    expect(card.text.length).toBe(600);
    expect(card.chars).toBe(800);
    expect(card.read).toBe(`trigger/${t1.id}`);
    expect(card.addressed).toBe("direct");
  });

  it("admits group @all ('all') and open ('open') triggers with explicit strength and scoped candidate guidance", async () => {
    const h = createTestHarness();
    const mentionAll = h.makeTrigger({
      addressed: "all",
      conversation: { id: "sess_g_all", kind: "group", label: "群聊「研发群」" },
      text: "@所有人 请各自汇总今天的风险项"
    });
    const openTask = h.makeTrigger({
      addressed: "open",
      conversation: { id: "sess_g_all", kind: "group", label: "群聊「研发群」" },
      text: "谁能帮忙排查一下今天的登录报错？"
    });
    const openChatter = h.makeTrigger({
      addressed: "open",
      conversation: { id: "sess_g_all", kind: "group", label: "群聊「研发群」" },
      text: "中午一起去食堂吧"
    });

    await h.engine.receive(mentionAll);
    await h.engine.receive(openTask);
    await h.engine.receive(openChatter);
    await h.engine.evaluateDue();

    expect(h.candidates).toHaveLength(3);
    const allCard = buildCandidateCard({
      candidate: h.candidates.find((c) => c.triggers[0]?.id === mentionAll.id)!,
      dispositions: new Map()
    });
    expect(allCard.addressed).toBe("all");
    expect(allCard.strength).toBe("explicit");
    expect(allCard.next_action).toContain("@所有人");

    const openCard = buildCandidateCard({
      candidate: h.candidates.find((c) => c.triggers[0]?.id === openTask.id)!,
      dispositions: new Map()
    });
    expect(openCard.addressed).toBe("open");
    expect(openCard.strength).toBe("explicit");
    expect(openCard.next_action).toContain("开放消息");

    // 均允许 Router 执行完整的 accept / answer / ignore 动作
    const acceptAll = await h.engine.decide(mentionAll.id, {
      kind: "accept",
      title: "汇总今日风险项",
      scope: "整理当前项目的发布风险项",
      reason: "全员广播涉及本 Bot 职责",
      acknowledgement: "收到，我来整理风险项。"
    });
    expect(acceptAll.kind).toBe("accept");
    expect(acceptAll.mandate?.basis).toMatchObject({ via: "addressed", addressed: "all" });

    const acceptOpen = await h.engine.decide(openTask.id, {
      kind: "accept",
      title: "排查登录报错",
      scope: "检查并定位今天的登录报错",
      reason: "开放求助契合本 Bot 职责"
    });
    expect(acceptOpen.kind).toBe("accept");
    expect(acceptOpen.mandate?.basis).toMatchObject({ via: "addressed", addressed: "open" });

    const ignoreOpen = await h.engine.decide(openChatter.id, {
      kind: "ignore",
      reason: "群内日常闲聊，无需介入"
    });
    expect(ignoreOpen.kind).toBe("ignore");
  });
});
