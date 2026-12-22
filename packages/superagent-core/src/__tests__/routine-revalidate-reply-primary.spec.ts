import { describe, expect, it, vi } from "vitest";
import {
  buildCandidateCard,
  createInternalPolicy,
  createInternalScope,
  Engine,
  followupOwners,
  key,
  MemoryRepositories,
  resolvePrimaryTrigger,
  UserError,
  type Candidate,
  type OutboundMessage,
  type ReplyStatus,
  type Trigger
} from "../index.js";

/**
 * Issue #676 回归测试：
 * 1. Routine 活跃期扇出后不再重复入队评估/建单；
 * 2. MandateBasis 保留真实 conversationId 供 createInternalPolicy.revalidate 校验；
 * 3. 多消息合并批次 Candidate 显式透传 primaryTriggerId，候选卡优先展示 primary；
 * 4. Replies.deliverReply 封闭 !ticket answer 绕过门禁并优先匹配活跃工单；
 * 5. Tickets.readBefore 使用 <= 避免同毫秒已消费人类跟进幽灵重排。
 * @author ding.shichen
 */
function createHarness(opts?: {
  canUseBot?: (userId: string, conversationId: string) => boolean;
}) {
  const repo = new MemoryRepositories();
  let nowMs = Date.parse("2026-12-22T09:00:00.000Z");

  const candidates: Candidate[] = [];
  const launches: { ticketId: string; assignmentId: string }[] = [];
  const deliveries: { ticketId: string; assignmentId: string }[] = [];
  const outboxMap = new Map<string, { msg: OutboundMessage; status: ReplyStatus }>();

  const engine = new Engine({
    repo,
    policy: () => createInternalPolicy({ version: "v1", paused: false, canUseBot: opts?.canUseBot }),
    scope: createInternalScope(),
    assessor: {
      request: (_tx, candidate) => {
        candidates.push(candidate);
      }
    },
    executor: {
      start: (_tx, ticket, assignment) => {
        launches.push({ ticketId: ticket.id, assignmentId: assignment.id });
      },
      deliver: (_tx, ticket, assignment) => {
        deliveries.push({ ticketId: ticket.id, assignmentId: assignment.id });
      },
      stop: () => {}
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
    now: () => new Date(nowMs).toISOString()
  });

  const tick = (deltaMs: number) => {
    nowMs += deltaMs;
  };

  let seq = 0;
  const makeTrigger = (overrides: Partial<Trigger> = {}): Trigger => {
    seq += 1;
    const source = overrides.source ?? "chat";
    const threadId = overrides.threads?.[0]?.id ?? `sess_1:msg_${seq}`;
    return {
      id: overrides.id ?? key(source, "bot_1", `msg_${seq}`),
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
          : {
              source: "chat",
              thread: `${source}:${threadId}`,
              address: { sessionId: "sess_1", threadRootId: `msg_${seq}` }
            },
      conversation: overrides.conversation ?? {
        id: "sess_1",
        kind: "bot_dm",
        label: "张三的私聊"
      },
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
    launches,
    deliveries,
    outboxMap,
    tick,
    makeTrigger,
    settleExecutor
  };
}

describe("Issue #676 superagent-core regressions", () => {
  it("fans out routine trigger to live subscribed ticket without requeuing for duplicate ticket creation", async () => {
    const h = createHarness();
    const routineThread = [{ source: "routine", id: "rtn_daily" }];

    const r1 = h.makeTrigger({
      id: key("routine", "rtn_daily", "2026-12-22T09:00:00.000Z"),
      source: "routine",
      threads: routineThread,
      actor: { source: "routine", id: "user_owner", name: "例行调度" },
      human: false,
      addressed: "direct",
      text: "[例行任务「巡检」到点触发]\n检查构建状态",
      conversation: { id: "sess_dm_1", kind: "routine", label: "例行任务「巡检」" },
      meta: { routineId: "rtn_daily", oneShot: false }
    });

    await h.engine.receive(r1);
    await h.engine.evaluateDue();
    expect(h.candidates).toHaveLength(1);

    const dec = await h.engine.decide(r1.id, {
      kind: "accept",
      title: "执行巡检",
      scope: "巡检构建状态",
      reason: "explicitRouted"
    });
    const t1Id = dec.ticketId!;
    await h.settleExecutor();

    // T1 仍存活时，下一次周期 Routine 到点：应扇出到 T1，不进入评估队列，且阻止 Router 重复建单
    h.tick(60_000);
    const r2 = h.makeTrigger({
      id: key("routine", "rtn_daily", "2026-12-22T09:01:00.000Z"),
      source: "routine",
      threads: routineThread,
      actor: { source: "routine", id: "user_owner", name: "例行调度" },
      human: false,
      addressed: "direct",
      text: "[例行任务「巡检」到点触发]\n检查构建状态",
      conversation: { id: "sess_dm_1", kind: "routine", label: "例行任务「巡检」" },
      meta: { routineId: "rtn_daily", oneShot: false }
    });

    await h.engine.receive(r2);
    await h.engine.evaluateDue();

    expect(h.candidates).toHaveLength(1);
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.ticketId).toBe(t1Id);
    expect(await followupOwners(r2, h.repo)).toEqual([t1Id]);
    await expect(
      h.engine.decide(r2.id, {
        kind: "accept",
        title: "重复并行巡检单",
        scope: "重复",
        reason: "dup"
      })
    ).rejects.toThrow(UserError);

    // 其他非人类信源（如其他 Bot 的 chat 消息）不受影响，仍不归入 followupOwners
    const otherBotMsg = h.makeTrigger({
      source: "chat",
      threads: routineThread,
      human: false,
      addressed: undefined,
      actor: { source: "chat", id: "bot_other", name: "其他助手" },
      text: "收到"
    });
    await h.engine.receive(otherBotMsg);
    expect(await followupOwners(otherBotMsg, h.repo)).toEqual([]);

    // 当 T1 汇报 ready 正常结束后，下次 Routine 到点不再被已结束工单吞掉，应正常进入评估队列
    await h.settleExecutor();
    await h.engine.report(t1Id, { state: "ready", summary: "本次巡检完成" });
    h.tick(60_000);
    const r3 = h.makeTrigger({
      id: key("routine", "rtn_daily", "2026-12-22T09:02:00.000Z"),
      source: "routine",
      threads: routineThread,
      actor: { source: "routine", id: "user_owner", name: "例行调度" },
      human: false,
      addressed: "direct",
      text: "[例行任务「巡检」到点触发]\n新一轮巡检",
      conversation: { id: "sess_dm_1", kind: "routine", label: "例行任务「巡检」" },
      meta: { routineId: "rtn_daily", oneShot: false }
    });
    await h.engine.receive(r3);
    await h.engine.evaluateDue();
    expect(h.candidates).toHaveLength(2);
    expect(h.candidates[1]!.primaryTriggerId).toBe(r3.id);
  });

  it("preserves real conversationId in MandateBasis and passes it to createInternalPolicy.revalidate", async () => {
    let allowed = true;
    const canUseBot = vi.fn((_userId: string, _conversationId: string) => allowed);
    const h = createHarness({ canUseBot });
    const groupThread = [{ source: "chat", id: "sess_group_real_42:root_1" }];

    const t1 = h.makeTrigger({
      threads: groupThread,
      addressed: "mention",
      actor: { source: "chat", id: "user_alice", name: "Alice" },
      conversation: { id: "sess_group_real_42", kind: "group", label: "群聊「研发群」" },
      text: "@助手 排查一下 CI 失败"
    });

    await h.engine.receive(t1);
    await h.engine.evaluateDue();
    const dec = await h.engine.decide(t1.id, {
      kind: "accept",
      title: "排查 CI 失败",
      scope: "排查 CI 失败",
      reason: "explicitRouted"
    });
    const ticketId = dec.ticketId!;
    expect(dec.mandate?.basis).toMatchObject({
      via: "addressed",
      row: "group",
      conversationId: "sess_group_real_42"
    });
    await h.settleExecutor();
    await h.engine.report(ticketId, { state: "ready", summary: "已排查完成" });

    // 撤销该用户在该真实会话中的权限后，唤醒与挂接再校验必须传入真实 conversationId 而非 "group"
    canUseBot.mockClear();
    allowed = false;

    h.tick(2000);
    const follow = h.makeTrigger({
      threads: groupThread,
      addressed: undefined,
      actor: { source: "chat", id: "user_alice", name: "Alice" },
      conversation: { id: "sess_group_real_42", kind: "group", label: "群聊「研发群」" },
      text: "再顺便看下日志"
    });
    await h.engine.receive(follow);

    expect(canUseBot).toHaveBeenCalledWith("user_alice", "sess_group_real_42");
    expect(canUseBot).not.toHaveBeenCalledWith("user_alice", "group");
    expect((await h.repo.tickets.get(ticketId))?.ended?.outcome).toBe("completed");

    // 恢复权限后，revalidate 传真实 conversationId 并成功唤醒工单
    canUseBot.mockClear();
    allowed = true;
    h.tick(2000);
    const followAllowed = h.makeTrigger({
      threads: groupThread,
      addressed: undefined,
      actor: { source: "chat", id: "user_alice", name: "Alice" },
      conversation: { id: "sess_group_real_42", kind: "group", label: "群聊「研发群」" },
      text: "现在可以继续看了"
    });
    await h.engine.receive(followAllowed);

    expect(canUseBot).toHaveBeenCalledWith("user_alice", "sess_group_real_42");
    expect((await h.repo.tickets.get(ticketId))?.ended).toBeUndefined();
  });

  it("propagates primaryTriggerId in Candidate so buildCandidateCard displays @Bot instead of trailing chatter", async () => {
    const h = createHarness();
    const groupThread = [{ source: "chat", id: "sess_grp_batch:root_1" }];

    // 先触发一轮占住 evaluating，使后续两条消息合批进入 pending
    const blocker = h.makeTrigger({
      threads: groupThread,
      addressed: "mention",
      conversation: { id: "sess_grp_batch", kind: "group", label: "群聊「产品群」" },
      text: "@助手 第一条消息"
    });
    await h.engine.receive(blocker);
    await h.engine.evaluateDue();

    // 同一批中先发 @Bot 点名，紧跟一条群聊普通开放插话与一条未点名插话
    h.tick(1000);
    const mentionBot = h.makeTrigger({
      threads: groupThread,
      addressed: "mention",
      conversation: { id: "sess_grp_batch", kind: "group", label: "群聊「产品群」" },
      text: "@助手 帮我总结一下今天的发布变更"
    });
    h.tick(1000);
    const openChatter = h.makeTrigger({
      threads: groupThread,
      addressed: "open",
      actor: { source: "chat", id: "user_b", name: "李四" },
      conversation: { id: "sess_grp_batch", kind: "group", label: "群聊「产品群」" },
      text: "中午吃面吧"
    });
    h.tick(1000);
    const unaddressed = h.makeTrigger({
      threads: groupThread,
      addressed: undefined,
      actor: { source: "chat", id: "user_c", name: "王五" },
      conversation: { id: "sess_grp_batch", kind: "group", label: "群聊「产品群」" },
      text: "@李四 好的"
    });

    await h.engine.receive(mentionBot);
    await h.engine.receive(openChatter);
    await h.engine.receive(unaddressed);

    // 结束第一轮，启动第二轮合并评估
    await h.engine.decide(blocker.id, { kind: "ignore", reason: "忽略第一条" });
    await h.engine.evaluateDue();

    expect(h.candidates).toHaveLength(2);
    const batchCandidate = h.candidates[1]!;
    expect(batchCandidate.triggers.map((t) => t.id)).toEqual([
      mentionBot.id,
      openChatter.id,
      unaddressed.id
    ]);
    expect(batchCandidate.primaryTriggerId).toBe(mentionBot.id);
    expect(resolvePrimaryTrigger(batchCandidate).id).toBe(mentionBot.id);

    const card = buildCandidateCard({
      candidate: batchCandidate,
      dispositions: new Map()
    });
    expect(card.trigger_id).toBe(mentionBot.id);
    expect(card.text).toContain("帮我总结一下今天的发布变更");
    expect(card.addressed).toBe("mention");
    expect(card.next_action).toContain("使用 sa_route 决定");
    expect(card.next_action).not.toContain("开放消息");
    expect(card.batch?.map((b) => b.trigger_id)).toEqual([openChatter.id, unaddressed.id]);
  });

  it("blocks purpose='answer' without a matching ticket and prefers active tickets when resolving by triggerId", async () => {
    const h = createHarness();
    const thread = [{ source: "chat", id: "sess_reply:root_1" }];

    // 1. 尚无工单时，Router 试图直接用 sa_reply(purpose='answer') 绕过 sa_route 审计 -> 必须拒绝
    const unrouted = h.makeTrigger({
      threads: thread,
      text: "直接回答我一下"
    });
    await h.engine.receive(unrouted);
    await expect(
      h.engine.reply({
        purpose: "answer",
        triggerId: unrouted.id,
        text: "未经路由直接回复"
      })
    ).rejects.toThrow(UserError);

    // 2. 在同话题先建工单 T1 并人工停止，随后新消息建工单 T2（活跃）
    await h.engine.evaluateDue();
    const d1 = await h.engine.decide(unrouted.id, {
      kind: "accept",
      title: "历史旧工单",
      scope: "旧任务",
      reason: "explicitRouted"
    });
    const t1Id = d1.ticketId!;
    await h.settleExecutor();
    await h.engine.stopTicket(t1Id, "人工停止旧单");

    h.tick(2000);
    const q2 = h.makeTrigger({
      threads: thread,
      addressed: "mention",
      text: "@助手 帮我查新问题"
    });
    await h.engine.receive(q2);
    await h.engine.evaluateDue();
    const d2 = await h.engine.decide(q2.id, {
      kind: "accept",
      title: "当前活跃工单",
      scope: "查新问题",
      reason: "explicitRouted"
    });
    const t2Id = d2.ticketId!;
    await h.settleExecutor();

    // T2 通过 sa_report 提交了对 q2 的回答（同话题下 T1 在 tickets.list() 排在前面且同样 reaches q2）
    await h.engine.report(t2Id, {
      state: "progress",
      summary: "已查到原因",
      answers: q2.id
    });

    // 仅传 triggerId（不传 ticketId）调用 purpose='answer'，必须命中活跃工单 T2 而非旧工单 T1
    const reply = await h.engine.reply({
      purpose: "answer",
      triggerId: q2.id,
      text: "已经查到新问题原因，是缓存未刷新。"
    });
    expect(reply.reused).toBe(false);
    expect(h.outboxMap.get(reply.id)?.msg.ticketId).toBe(t2Id);

    // 同样地，T2 发起 attention 提问后，仅传 triggerId 调用 purpose='attention' 也优先命中活跃工单 T2
    await h.engine.report(t2Id, {
      state: "progress",
      summary: "等待确认",
      question: "是否允许清空线上缓存？",
      askedBy: q2.id
    });
    const attReply = await h.engine.reply({
      purpose: "attention",
      triggerId: q2.id,
      question: "是否允许清空线上缓存？",
      text: "需要你确认：是否允许清空线上缓存？"
    });
    expect(attReply.reused).toBe(false);
    expect(h.outboxMap.get(attReply.id)?.msg.ticketId).toBe(t2Id);
  });

  it("treats same-millisecond inputsRead + report(ready) as read without ghost-requeuing followups", async () => {
    const h = createHarness();
    const thread = [{ source: "chat", id: "sess_same_ms:root_1" }];

    const t1 = h.makeTrigger({ threads: thread, text: "帮我生成报表" });
    await h.engine.receive(t1);
    await h.engine.evaluateDue();
    const dec = await h.engine.decide(t1.id, {
      kind: "accept",
      title: "生成报表",
      scope: "生成报表",
      reason: "explicitRouted"
    });
    const ticketId = dec.ticketId!;
    await h.settleExecutor();

    // 人类发跟进 t2 并直通给 T1
    h.tick(1000);
    const t2 = h.makeTrigger({ threads: thread, addressed: undefined, text: "加上同比列" });
    await h.engine.receive(t2);
    await h.settleExecutor();

    const ticket = (await h.repo.tickets.get(ticketId))!;
    const followupInput = ticket.inputs.find((i) => i.kind === "trigger" && i.triggerId === t2.id)!;

    // 不推进时钟（同毫秒！）：先记录 inputsRead，紧接着同毫秒 report(ready) 结束工单
    await h.engine.inputsRead(ticketId, [followupInput.id]);
    await h.engine.report(ticketId, { state: "ready", summary: "已生成带同比列的报表。" });

    // 推进评估循环：t2 已被消费，绝不可被 letGo 幽灵重排给 Router
    await h.engine.evaluateDue();
    expect(h.candidates).toHaveLength(1);
    const threadState = await h.repo.threads.get(`chat:${thread[0]!.id}`);
    expect(threadState?.pending).toEqual([]);
  });
});
