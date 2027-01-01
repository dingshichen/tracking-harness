import { describe, expect, it, vi } from "vitest";
import {
  createInternalPolicy,
  createInternalScope,
  Engine,
  key,
  MemoryRepositories,
  type Candidate,
  type DomainEvent,
  type OutboundMessage,
  type ReplyStatus,
  type Trigger
} from "../index.js";

/**
 * 领域引擎周期推进 evaluateDue 仅查询待唤醒工单回归测试 (#860)。
 * @author ding.shichen
 */
describe("Engine.evaluateDue wakeable ticket selection (#860)", () => {
  it("uses wakeableIds without calling tickets.active() while preserving wake recovery and eval timeout", async () => {
    const repo = new MemoryRepositories();
    let nowMs = Date.parse("2026-12-30T00:00:00.000Z");
    let paused = false;
    const evalTimeoutMs = 60_000;

    const candidates: Candidate[] = [];
    const launches: Array<{ ticketId: string; assignmentId: string }> = [];
    const outboxMap = new Map<string, { msg: OutboundMessage; status: ReplyStatus }>();
    const events: DomainEvent[] = [];

    const engine = new Engine({
      repo,
      policy: () => createInternalPolicy({ version: "v1", paused, evalTimeoutMs }),
      scope: createInternalScope(),
      assessor: {
        request: (_tx, c) => {
          candidates.push(c);
        }
      },
      executor: {
        start: (_tx, t, a) => {
          launches.push({ ticketId: t.id, assignmentId: a.id });
        },
        deliver: () => {},
        stop: () => {}
      },
      outbox: {
        send: (_tx, msg) => {
          if (!outboxMap.has(msg.id)) {
            outboxMap.set(msg.id, { msg, status: "pending" });
          }
        },
        status: (_tx, id) => outboxMap.get(id)?.status,
        withdraw: () => {}
      },
      now: () => new Date(nowMs).toISOString(),
      emit: (ev) => events.push(ev)
    });

    const makeTrigger = (id: string, threadId: string, text: string): Trigger => ({
      id,
      source: "chat",
      threads: [{ source: "chat", id: threadId }],
      actor: { source: "chat", id: "user_1", name: "张三" },
      human: true,
      addressed: "direct",
      channel: {
        source: "chat",
        thread: `chat:${threadId}`,
        address: { sessionId: "sess_1", threadRootId: threadId.split(":")[1] ?? threadId }
      },
      conversation: { id: "sess_1", kind: "bot_dm", label: "Bot DM" },
      text,
      at: new Date(nowMs).toISOString(),
      meta: {}
    });

    // 1. 创建一个运行中工单，随后结束它；在 paused 期间发入人类追问，形成已结束且有未投递输入的待唤醒工单
    const t1 = makeTrigger(key("chat", "bot_1", "m1"), "sess_1:root_1", "帮我整理报表");
    await engine.receive(t1);
    await engine.evaluateDue();
    expect(candidates).toHaveLength(1);
    const dec = await engine.decide(t1.id, {
      kind: "accept",
      title: "整理报表",
      scope: "整理报表",
      reason: "明确请求"
    });
    const ticketId = dec.ticketId!;
    const firstAsg = launches[0]!.assignmentId;
    await engine.assignmentStarted(ticketId, firstAsg);
    await engine.report(ticketId, { state: "ready", summary: "已完成" });

    // 暂停期间收到同一话题人类新消息 -> 挂入 undelivered 但暂不唤醒
    paused = true;
    nowMs += 1_000;
    const t2 = makeTrigger(key("chat", "bot_1", "m2"), "sess_1:root_1", "顺便补充二季度数据");
    await engine.receive(t2);
    const beforeResume = await repo.tickets.get(ticketId);
    expect(beforeResume?.ended).toBeDefined();
    expect(beforeResume?.undelivered.length).toBeGreaterThan(0);

    // 再投递一个新话题，使其进入评估并模拟超时
    paused = false;
    nowMs += 1_000;
    const t3 = makeTrigger(key("chat", "bot_1", "m3"), "sess_1:root_2", "看看线上日志");
    await engine.receive(t3);

    const activeSpy = vi.spyOn(repo.tickets, "active");
    const wakeableSpy = vi.spyOn(repo.tickets, "wakeableIds");

    await engine.evaluateDue();

    // 周期推进走 wakeableIds，不再扫描 tickets.active()
    expect(activeSpy).not.toHaveBeenCalled();
    expect(wakeableSpy).toHaveBeenCalledTimes(1);

    // 遗漏投递的已结束工单被恢复唤醒
    const afterResume = await repo.tickets.get(ticketId);
    expect(afterResume?.ended).toBeUndefined();
    expect(launches).toHaveLength(2);
    expect(events.some((e) => e.type === "ticket.resumed" && e.data.ticketId === ticketId)).toBe(true);

    // 新话题开始评估后送达并超过 evalTimeoutMs，再次 evaluateDue 应触发评估超时收敛
    expect(candidates).toHaveLength(2);
    const eval2 = candidates[1]!.evalId;
    await engine.candidateDelivered(eval2);
    nowMs += evalTimeoutMs + 5_000;
    await engine.evaluateDue();

    expect(activeSpy).not.toHaveBeenCalled();
    const afterTimeoutThread = await repo.threads.get("chat:sess_1:root_2");
    expect(afterTimeoutThread?.evaluating?.id).toBeDefined();
    expect(afterTimeoutThread?.evaluating?.id).not.toBe(eval2);
    expect(candidates).toHaveLength(3);
  });
});
