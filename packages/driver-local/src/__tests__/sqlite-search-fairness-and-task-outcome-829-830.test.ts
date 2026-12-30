import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  aggregateSessionSearchHits,
  extractSearchDocsFromSessionEvents
} from "@tracking-harness/protocol";
import {
  createTrackedDriver,
  makeTempWorkspace,
  registerDriverCleanup
} from "./helpers/driver-local-helpers.js";

registerDriverCleanup();

describe("SQLite 全文搜索会话公平性 (#829) 与任务状态映射一致性 (#830)", () => {
  it("#829 长会话的 500 条高相关命中不会挤掉其他命中会话，且 total 与分页准确", async () => {
    const root = await makeTempWorkspace();
    const dbPath = path.join(root, ".tracking-harness", "search-fairness-829.db");
    const driver = createTrackedDriver({
      workspaceRoot: root,
      dbPath,
      enableBrowser: false
    });

    try {
      const t1 = "2026-12-01T10:00:00.000Z";
      const t2 = "2026-12-01T11:00:00.000Z";
      await driver.persistence.sessions.create({
        id: "sess-long-a",
        title: "超长会话 A",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: root,
        lastSeq: 0,
        createdAt: t1,
        updatedAt: t1
      });
      await driver.persistence.sessions.create({
        id: "sess-short-b",
        title: "短会话 B",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: root,
        lastSeq: 0,
        createdAt: t2,
        updatedAt: t2
      });

      // 会话 A 写入 500 条仅含 "quasar" 的高 BM25 密度消息
      for (let i = 0; i < 500; i += 1) {
        await driver.persistence.events.append("sess-long-a", `run-a-${i}`, {
          type: "message.user",
          messageId: `ma-${i}`,
          content: "quasar",
          attachments: []
        });
      }

      // 会话 B 写入 1 条含 "quasar" 且伴随大量额外文字（BM25 得分低于纯 "quasar"）的消息
      await driver.persistence.events.append("sess-short-b", "run-b-1", {
        type: "message.user",
        messageId: "mb-1",
        content:
          "这是一条包含更多背景描述、工程说明与上下文信息的长文本消息，用于验证 quasar 与 NebulaUnique 在长会话存在时依然能被检索召回。",
        attachments: []
      });

      // 在 messages 范围搜索 quasar：两个会话都必须被召回
      const fullRes = await driver.persistence.searchSessions!({
        query: "quasar",
        scope: "messages"
      });
      expect(fullRes.total).toBe(2);
      expect(fullRes.hasMore).toBe(false);
      expect(new Set(fullRes.items.map((item) => item.sessionId))).toEqual(
        new Set(["sess-long-a", "sess-short-b"])
      );

      // 分页校验：total 准确且可翻出两个不同会话
      const page1 = await driver.persistence.searchSessions!({
        query: "quasar",
        scope: "messages",
        limit: 1,
        offset: 0
      });
      expect(page1.total).toBe(2);
      expect(page1.items).toHaveLength(1);
      expect(page1.hasMore).toBe(true);

      const page2 = await driver.persistence.searchSessions!({
        query: "quasar",
        scope: "messages",
        limit: 1,
        offset: 1
      });
      expect(page2.total).toBe(2);
      expect(page2.items).toHaveLength(1);
      expect(page2.hasMore).toBe(false);
      expect(page2.items[0]?.sessionId).not.toBe(page1.items[0]?.sessionId);

      // 确认结合 B 独有词检索也正常命中 B
      const uniqueB = await driver.persistence.searchSessions!({
        query: "quasar NebulaUnique",
        scope: "messages"
      });
      expect(uniqueB.total).toBe(1);
      expect(uniqueB.items[0]?.sessionId).toBe("sess-short-b");
    } finally {
      await driver.close();
    }
  }, 20_000);

  it("#829 中缀子串回退路径同样按会话公平保留候选", async () => {
    const root = await makeTempWorkspace();
    const dbPath = path.join(root, ".tracking-harness", "search-infix-fairness-829.db");
    const driver = createTrackedDriver({
      workspaceRoot: root,
      dbPath,
      enableBrowser: false
    });

    try {
      const t1 = "2026-12-01T10:00:00.000Z";
      const t2 = "2026-12-01T09:00:00.000Z";
      await driver.persistence.sessions.create({
        id: "sess-infix-long",
        title: "中缀长会话",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: root,
        lastSeq: 0,
        createdAt: t1,
        updatedAt: t1
      });
      await driver.persistence.sessions.create({
        id: "sess-infix-other",
        title: "中缀较早会话",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: root,
        lastSeq: 0,
        createdAt: t2,
        updatedAt: t2
      });

      // 会话 A 写入 320 条含中缀子串的记录（超过旧 LIMIT 300）
      for (let i = 0; i < 320; i += 1) {
        await driver.persistence.events.append("sess-infix-long", `run-il-${i}`, {
          type: "message.user",
          messageId: `mil-${i}`,
          content: `prefix_zzqwertyy_suffix_${i}`,
          attachments: []
        });
      }
      await driver.persistence.events.append("sess-infix-other", "run-io-1", {
        type: "message.user",
        messageId: "mio-1",
        content: "another_zzqwertyy_payload",
        attachments: []
      });

      const res = await driver.persistence.searchSessions!({
        query: "zzqwertyy",
        scope: "messages"
      });
      expect(res.total).toBe(2);
      expect(new Set(res.items.map((item) => item.sessionId))).toEqual(
        new Set(["sess-infix-long", "sess-infix-other"])
      );
    } finally {
      await driver.close();
    }
  }, 20_000);

  it("#830 SQLite 任务检索根据后台任务自身状态映射 taskOutcome，覆盖进行中/失败/停止/完成且与事件重建路径一致", async () => {
    const root = await makeTempWorkspace();
    const dbPath = path.join(root, ".tracking-harness", "search-task-outcome-830.db");
    const driver = createTrackedDriver({
      workspaceRoot: root,
      dbPath,
      enableBrowser: false
    });

    try {
      const now = "2026-12-02T08:00:00.000Z";
      // 所有测试任务都挂载在已回到 idle 的父会话下，验证不会错误退回父会话状态 completed
      const cases = [
        {
          sessionId: "sess-bg-failed",
          taskId: "bg-failed-1",
          label: "OrbitProbe",
          eventType: "background_task.completed" as const,
          status: "failed" as const,
          expectedOutcome: "failed" as const
        },
        {
          sessionId: "sess-bg-stopped",
          taskId: "bg-stopped-1",
          label: "StoppedProbe",
          eventType: "background_task.completed" as const,
          status: "stopped" as const,
          expectedOutcome: "failed" as const
        },
        {
          sessionId: "sess-bg-running",
          taskId: "bg-running-1",
          label: "RunningProbe",
          eventType: "background_task.started" as const,
          status: "running" as const,
          expectedOutcome: "in_progress" as const
        },
        {
          sessionId: "sess-bg-completed",
          taskId: "bg-completed-1",
          label: "CompletedProbe",
          eventType: "background_task.completed" as const,
          status: "completed" as const,
          expectedOutcome: "completed" as const
        }
      ];

      for (const c of cases) {
        const session = await driver.persistence.sessions.create({
          id: c.sessionId,
          title: `父会话 ${c.label}`,
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: root,
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        });

        await driver.persistence.events.append(c.sessionId, `run-${c.taskId}`, {
          type: c.eventType,
          task: {
            taskId: c.taskId,
            sessionId: c.sessionId,
            kind: "shell",
            label: c.label,
            command: `run ${c.label}`,
            status: c.status,
            startedAt: now,
            ...(c.status !== "running" ? { endedAt: now } : {}),
            ...(c.status === "failed" ? { error: "exit code 1" } : {})
          }
        });

        // 1. 验证 SQLite 检索的 all / 目标 outcome / 非目标 outcome
        const allRes = await driver.persistence.searchSessions!({
          query: c.label,
          scope: "tasks",
          outcome: "all"
        });
        expect(allRes.total).toBe(1);
        expect(allRes.items[0]?.ticketState).toBe(c.status);
        expect(allRes.items[0]?.taskOutcome).toBe(c.expectedOutcome);

        const matchedRes = await driver.persistence.searchSessions!({
          query: c.label,
          scope: "tasks",
          outcome: c.expectedOutcome
        });
        expect(matchedRes.total).toBe(1);
        expect(matchedRes.items[0]?.sessionId).toBe(c.sessionId);

        for (const otherOutcome of ["completed", "in_progress", "failed", "blocked"] as const) {
          if (otherOutcome === c.expectedOutcome) continue;
          const unmatchedRes = await driver.persistence.searchSessions!({
            query: c.label,
            scope: "tasks",
            outcome: otherOutcome
          });
          expect(unmatchedRes.total).toBe(0);
        }

        // 2. 与事件流重建路径（extractSearchDocsFromSessionEvents + aggregateSessionSearchHits）逐字段核对一致
        const rawEvents = await driver.persistence.events.readAfter(c.sessionId, 0);
        const rebuiltDocs = extractSearchDocsFromSessionEvents(session, rawEvents).map((doc) => ({
          ...doc,
          session
        }));
        const rebuiltAll = aggregateSessionSearchHits(rebuiltDocs, {
          query: c.label,
          scope: "tasks",
          outcome: "all"
        });
        expect(rebuiltAll.items[0]?.ticketState).toBe(allRes.items[0]?.ticketState);
        expect(rebuiltAll.items[0]?.taskOutcome).toBe(allRes.items[0]?.taskOutcome);
      }

      // 3. 验证同一空闲会话下有大量已完成任务 + 1 条失败任务时，按 failed 过滤仍能命中该失败任务
      await driver.persistence.sessions.create({
        id: "sess-bg-mixed",
        title: "混合后台任务会话",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: root,
        lastSeq: 0,
        createdAt: now,
        updatedAt: now
      });
      for (let i = 0; i < 15; i += 1) {
        await driver.persistence.events.append("sess-bg-mixed", `run-mix-ok-${i}`, {
          type: "background_task.completed",
          task: {
            taskId: `bg-mix-ok-${i}`,
            sessionId: "sess-bg-mixed",
            kind: "shell",
            label: `MixTaskProbe ok ${i}`,
            status: "completed",
            startedAt: now,
            endedAt: now
          }
        });
      }
      await driver.persistence.events.append("sess-bg-mixed", "run-mix-fail", {
        type: "background_task.completed",
        task: {
          taskId: "bg-mix-fail-1",
          sessionId: "sess-bg-mixed",
          kind: "shell",
          label: "MixTaskProbe critical failure",
          status: "failed",
          error: "boom",
          startedAt: now,
          endedAt: now
        }
      });

      const mixedFailed = await driver.persistence.searchSessions!({
        query: "MixTaskProbe",
        scope: "tasks",
        outcome: "failed"
      });
      expect(mixedFailed.total).toBe(1);
      expect(mixedFailed.items[0]?.ticketId).toBe("bg-mix-fail-1");
      expect(mixedFailed.items[0]?.ticketState).toBe("failed");
      expect(mixedFailed.items[0]?.taskOutcome).toBe("failed");
    } finally {
      await driver.close();
    }
  });
});
