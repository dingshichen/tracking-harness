import { describe, expect, it } from "vitest";
import { HarnessEngine } from "../index.js";
import {
  createInMemoryDriver,
  enableMockProviderAndModel,
  waitForStatus
} from "./helpers/harness-core-helpers.js";

/**
 * 验证 HarnessEngine 仅在真实用户发消息时更新 `lastUserMessageAt`，
 * 非用户消息事件、元数据修改与 fork 历史事件拷贝均不会篡改该排序时间戳。
 * @author ding.shichen
 */
describe("HarnessEngine lastUserMessageAt semantics (#735)", () => {
  it("updates lastUserMessageAt only on message.user and ignores metadata updates and assistant events", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const session = await engine.createSession({ title: "排序语义测试" });
    expect(session.lastUserMessageAt).toBeUndefined();

    // 1. 发送消息后记录 lastUserMessageAt，并应与 message.user 事件时间戳一致
    await engine.sendMessage({ sessionId: session.id, content: "你好" });
    await waitForStatus(engine, session.id, "idle");

    const detail = await engine.getSessionDetail(session.id);
    const userEvt = detail.events.find((e) => e.event.type === "message.user");
    expect(userEvt).toBeDefined();
    expect(detail.session.lastUserMessageAt).toBe(userEvt?.timestamp);

    const recordedTs = detail.session.lastUserMessageAt;

    // 2. 重命名 / 置顶 / 取消置顶 / 归档 / 取消归档均不应改变 lastUserMessageAt
    await new Promise((r) => setTimeout(r, 15));
    await engine.updateSession({ sessionId: session.id, title: "重命名后的会话" });
    await engine.updateSession({ sessionId: session.id, isPinned: true });
    await engine.updateSession({ sessionId: session.id, isPinned: false });
    await engine.updateSession({ sessionId: session.id, isArchived: true });
    await engine.updateSession({ sessionId: session.id, isArchived: false });

    const afterMeta = await driver.persistence.sessions.get(session.id);
    expect(afterMeta?.lastUserMessageAt).toBe(recordedTs);
    // 取消归档仍然允许更新 updatedAt（保留原有语义）
    expect(Date.parse(afterMeta!.updatedAt)).toBeGreaterThanOrEqual(Date.parse(recordedTs!));
  });

  it("preserves source lastUserMessageAt timestamp when forking instead of overwriting with now", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const source = await engine.createSession({ title: "源会话" });
    await engine.sendMessage({ sessionId: source.id, content: "历史消息" });
    await waitForStatus(engine, source.id, "idle");

    const beforeFork = await engine.getSessionDetail(source.id);
    const sourceUserTs = beforeFork.session.lastUserMessageAt;
    expect(sourceUserTs).toBeDefined();

    await new Promise((r) => setTimeout(r, 25));
    const forked = await engine.forkSession({ sessionId: source.id, title: "分支会话" });
    const afterFork = await driver.persistence.sessions.get(forked.session.id);

    expect(afterFork?.lastUserMessageAt).toBe(sourceUserTs);
    expect(Date.parse(afterFork!.createdAt)).toBeGreaterThan(Date.parse(sourceUserTs!));
  });
});
