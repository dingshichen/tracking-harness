import { describe, expect, it, vi } from "vitest";
import type { HarnessEventEnvelope } from "@tracking-harness/protocol";
import { buildContextSnapshot, HarnessEngine } from "../index.js";
import { createInMemoryDriver, enableMockProviderAndModel } from "./helpers/harness-core-helpers.js";

/**
 * 回归测试（#846 & #848）：
 * - #846：冷启动首次 `listSessions` 通过批量类型检索恢复控制权，绝不调用全量 `readAfter`；
 *   第二次 `listSessions` 命中进程内缓存零查询；保留控制权、释放语义与运行中后台任务计数。
 * - #848：保存、重命名或删除单个本地会话分组时，仅失效受影响分组的 Agent 缓存并仅刷新该分组会话上下文，
 *   绝不读取无关分组历史事件或清空其他分组的 Agent 缓存。
 * @author ding.shichen
 */

function makeMinimalSnapshot(groupName?: string) {
  return buildContextSnapshot(400, {
    totalTokens: 200_000,
    autocompactThresholdRatio: 0.85,
    autocompactBufferRatio: 0.15,
    systemPromptText: "base prompt",
    skills: [],
    mcpAssets: [],
    memoryFiles: [],
    systemToolDefsText: "",
    ...(groupName ? { groupName } : {})
  });
}

describe("Session list cold start (#846) and scoped session group updates (#848)", () => {
  it("cold-start listSessions restores control via batch lookup without scanning full histories (#846)", async () => {
    const driver = createInMemoryDriver();
    const eventsBySession = new Map<string, HarnessEventEnvelope[]>();
    const origAppend = driver.persistence.events.append;

    driver.persistence.events.append = async (sessionId, runId, event) => {
      const env = await origAppend(sessionId, runId, event);
      const list = eventsBySession.get(sessionId) ?? [];
      list.push(env);
      eventsBySession.set(sessionId, list);
      return env;
    };

    const readLatestSpy = vi.fn(
      async (sessionId: string, eventType: HarnessEventEnvelope["event"]["type"]) => {
        const list = eventsBySession.get(sessionId) ?? [];
        for (let i = list.length - 1; i >= 0; i -= 1) {
          if (list[i]!.event.type === eventType) return list[i]!;
        }
        return null;
      }
    );
    driver.persistence.events.readLatestByType = readLatestSpy;

    const readBatchSpy = vi.fn(
      async (sessionIds: readonly string[], eventType: HarnessEventEnvelope["event"]["type"]) => {
        const out = new Map<string, HarnessEventEnvelope>();
        for (const sid of sessionIds) {
          const list = eventsBySession.get(sid) ?? [];
          for (let i = list.length - 1; i >= 0; i -= 1) {
            if (list[i]!.event.type === eventType) {
              out.set(sid, list[i]!);
              break;
            }
          }
        }
        return out;
      }
    );
    driver.persistence.events.readLatestByTypeBatch = readBatchSpy;

    // 预造 25 个会话，每个 200 条历史事件，其中前 5 个含 control.transferred
    for (let i = 0; i < 25; i += 1) {
      const sid = `sess_cold_${i}`;
      await driver.persistence.sessions.create({
        id: sid,
        title: `Cold Session ${i}`,
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/workspace",
        lastSeq: 0,
        createdAt: "2026-12-30T00:00:00.000Z",
        updatedAt: "2026-12-30T00:00:00.000Z"
      });
      for (let seq = 1; seq <= 200; seq += 1) {
        await driver.persistence.events.append(sid, "run_hist", {
          type: "token.delta",
          messageId: `msg_${i}`,
          delta: "x"
        });
      }
      if (i < 5) {
        await driver.persistence.events.append(sid, "ctrl_run", {
          type: "control.transferred",
          controllerClientId: `dev_${i}`,
          controllerDeviceLabel: `Mac-${i}`,
          controlEpoch: 3,
          allowRemoteControl: true,
          reason: "session_started"
        });
      }
      await driver.persistence.sessions.update(sid, { lastSeq: i < 5 ? 201 : 200 });
    }

    // 模拟冷启动：重新构造新的 HarnessEngine 实例
    const engine = new HarnessEngine({ driver });
    const runtimeState = (
      engine as unknown as {
        runtimeState: { getSessionActiveBackgroundTaskCount: (id: string) => number };
      }
    ).runtimeState;
    runtimeState.getSessionActiveBackgroundTaskCount = (id: string) =>
      id === "sess_cold_0" ? 2 : 0;

    const readAfterSpy = vi.spyOn(driver.persistence.events, "readAfter");
    readLatestSpy.mockClear();
    readBatchSpy.mockClear();

    // 首次 listSessions：0 次 readAfter，仅 1 次批量查询，控制权与后台任务数完整恢复
    const firstList = await engine.listSessions();
    expect(firstList).toHaveLength(25);
    expect(readAfterSpy).toHaveBeenCalledTimes(0);
    expect(readLatestSpy).toHaveBeenCalledTimes(0);
    expect(readBatchSpy).toHaveBeenCalledTimes(1);

    const s0 = firstList.find((s) => s.id === "sess_cold_0")!;
    expect(s0.control?.controllerClientId).toBe("dev_0");
    expect(s0.control?.controlEpoch).toBe(3);
    expect(s0.runningBackgroundTaskCount).toBe(2);

    const s10 = firstList.find((s) => s.id === "sess_cold_10")!;
    expect(s10.control).toBeUndefined();
    expect(s10.runningBackgroundTaskCount).toBe(0);

    // 第二次 listSessions：全部命中缓存，零数据库事件读取
    readAfterSpy.mockClear();
    readLatestSpy.mockClear();
    readBatchSpy.mockClear();
    const secondList = await engine.listSessions();
    expect(secondList).toHaveLength(25);
    expect(readAfterSpy).toHaveBeenCalledTimes(0);
    expect(readLatestSpy).toHaveBeenCalledTimes(0);
    expect(readBatchSpy).toHaveBeenCalledTimes(0);

    // 释放控制权后，再次 listSessions 不应重新扫描历史复活控制权
    const released = await engine.releaseSessionControl({
      sessionId: "sess_cold_0",
      clientId: "dev_0"
    });
    expect(released.released).toBe(true);
    const afterRelease = await engine.listSessions();
    expect(afterRelease.find((s) => s.id === "sess_cold_0")?.control).toBeUndefined();
    expect(readAfterSpy).toHaveBeenCalledTimes(0);
    expect(readBatchSpy).toHaveBeenCalledTimes(0);
  });

  it("updateSessionGroup / renameSessionGroup / deleteSessionGroup only invalidate and refresh affected group sessions (#848)", async () => {
    const driver = createInMemoryDriver();
    const eventsBySession = new Map<string, HarnessEventEnvelope[]>();
    const origAppend = driver.persistence.events.append;
    driver.persistence.events.append = async (sessionId, runId, event) => {
      const env = await origAppend(sessionId, runId, event);
      const list = eventsBySession.get(sessionId) ?? [];
      list.push(env);
      eventsBySession.set(sessionId, list);
      return env;
    };

    const readLatestSpy = vi.fn(
      async (sessionId: string, eventType: HarnessEventEnvelope["event"]["type"]) => {
        const list = eventsBySession.get(sessionId) ?? [];
        for (let i = list.length - 1; i >= 0; i -= 1) {
          if (list[i]!.event.type === eventType) return list[i]!;
        }
        return null;
      }
    );
    driver.persistence.events.readLatestByType = readLatestSpy;

    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const groupA = await engine.createSessionGroup({
      name: "分组 A",
      description: "初始简介 A"
    });
    const groupB = await engine.createSessionGroup({
      name: "分组 B",
      description: "初始简介 B"
    });

    // 构造 25 个有历史的空闲会话：仅 1 个属于 groupA，24 个属于 groupB 或未分组
    const targetSession = await engine.createSession({ title: "目标分组会话", groupId: groupA.id });
    const otherSessionIds: string[] = [];
    for (let i = 0; i < 24; i += 1) {
      const s = await engine.createSession({
        title: `无关会话 ${i}`,
        groupId: i < 12 ? groupB.id : undefined
      });
      otherSessionIds.push(s.id);
    }

    const allIds = [targetSession.id, ...otherSessionIds];
    for (const sid of allIds) {
      await driver.persistence.events.append(sid, "run_ctx", {
        type: "context.snapshot",
        snapshot: makeMinimalSnapshot(sid === targetSession.id ? "分组 A" : "分组 B")
      });
      for (let k = 0; k < 50; k += 1) {
        await driver.persistence.events.append(sid, "run_ctx", {
          type: "token.delta",
          messageId: `m_${sid}`,
          delta: "d"
        });
      }
      await driver.persistence.sessions.update(sid, { lastSeq: 51 });
    }

    // 预置 activeAgents 缓存：包含目标会话和两个无关会话
    const activeAgents = (
      engine as unknown as { runtimeState: { activeAgents: Map<string, unknown> } }
    ).runtimeState.activeAgents;
    const otherCachedA = otherSessionIds[0]!;
    const otherCachedB = otherSessionIds[15]!;
    activeAgents.set(targetSession.id, { dummy: "target" });
    activeAgents.set(otherCachedA, { dummy: "other-group-b" });
    activeAgents.set(otherCachedB, { dummy: "ungrouped" });

    const readAfterSpy = vi.spyOn(driver.persistence.events, "readAfter");
    readLatestSpy.mockClear();

    // 1. updateSessionGroup 只影响 groupA 下的 1 个会话
    await engine.updateSessionGroup({
      groupId: groupA.id,
      description: "更新后简介 A",
      systemInstructions: "请始终用要点输出架构设计结论"
    });

    expect(activeAgents.has(targetSession.id)).toBe(false);
    expect(activeAgents.has(otherCachedA)).toBe(true);
    expect(activeAgents.has(otherCachedB)).toBe(true);

    expect(readAfterSpy).toHaveBeenCalledTimes(0);
    expect(readLatestSpy).toHaveBeenCalledTimes(1);
    expect(readLatestSpy).toHaveBeenCalledWith(targetSession.id, "context.snapshot");

    // 2. renameSessionGroup 仅失效 groupA 缓存，不碰其他分组缓存
    activeAgents.set(targetSession.id, { dummy: "target-again" });
    readAfterSpy.mockClear();
    readLatestSpy.mockClear();

    await engine.renameSessionGroup(groupA.id, "分组 A-重命名");
    expect(activeAgents.has(targetSession.id)).toBe(false);
    expect(activeAgents.has(otherCachedA)).toBe(true);
    expect(activeAgents.has(otherCachedB)).toBe(true);
    expect(readAfterSpy).toHaveBeenCalledTimes(0);

    // 3. deleteSessionGroup 仅失效并刷新原属于 groupA 的会话，不碰其他 24 个会话
    activeAgents.set(targetSession.id, { dummy: "target-before-delete" });
    readAfterSpy.mockClear();
    readLatestSpy.mockClear();

    const delRes = await engine.deleteSessionGroup(groupA.id);
    expect(delRes.deleted).toBe(true);
    expect(activeAgents.has(targetSession.id)).toBe(false);
    expect(activeAgents.has(otherCachedA)).toBe(true);
    expect(activeAgents.has(otherCachedB)).toBe(true);
    expect(readAfterSpy).toHaveBeenCalledTimes(0);
    expect(readLatestSpy).toHaveBeenCalledTimes(1);
    expect(readLatestSpy).toHaveBeenCalledWith(targetSession.id, "context.snapshot");
  });
});
