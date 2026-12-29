import { describe, expect, it } from "vitest";
import {
  aggregateSessionSearchHits,
  extractSearchDocsFromSessionEvents,
  SessionSearchParamsSchema,
  type HarnessEventEnvelope,
  type SearchableSessionDoc,
  type SessionSummary
} from "../index.js";

function makeSession(overrides: Partial<SessionSummary>): SessionSummary {
  return {
    id: "sess_1",
    title: "默认对话",
    status: "idle",
    permissionMode: "auto",
    workspaceRoot: "/workspace",
    lastSeq: 10,
    createdAt: "2026-12-28T08:00:00.000Z",
    updatedAt: "2026-12-28T09:00:00.000Z",
    ...overrides
  };
}

describe("任务、计划、Diff 与项目级统一检索协议 (#755)", () => {
  it("从事件流统一提取消息、计划、任务、产物、Diff 和工具执行并按多维条件筛选", () => {
    const sessProjA = makeSession({
      id: "sess_proj_a",
      title: "支付网关重构",
      projectId: "proj_pay",
      botId: "bot_arch",
      status: "idle",
      updatedAt: new Date().toISOString()
    });
    const sessProjB = makeSession({
      id: "sess_proj_b",
      title: "营销落地页",
      projectId: "proj_mkt",
      botId: "bot_design",
      status: "error",
      updatedAt: "2025-01-01T00:00:00.000Z"
    });

    const eventsA: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: sessProjA.id,
        runId: "run_1",
        timestamp: new Date().toISOString(),
        event: {
          type: "approval.requested",
          interruptId: "plan_pay_1",
          kind: "plan",
          toolName: "exit_plan_mode",
          args: {},
          description: "采用幂等重试方案重构网关",
          planTitle: "支付幂等重构计划",
          planContent: "步骤1：引入幂等键校验\n步骤2：灰度切换流量",
          allowedDecisions: ["approve", "reject"]
        }
      },
      {
        seq: 2,
        sessionId: sessProjA.id,
        runId: "run_1",
        timestamp: new Date().toISOString(),
        event: {
          type: "bot.ticket.updated",
          ticket: {
            ticketId: "tkt_pay_1",
            botId: "bot_arch",
            botName: "架构助手",
            title: "压测支付回调接口",
            shortName: "stress-pay",
            state: "completed",
            strength: "explicit",
            canRetry: false,
            preview: "P99 稳定在 45ms，零错误",
            ended: {
              at: new Date().toISOString(),
              by: "executor",
              outcome: "completed",
              reason: "支付压测通过，可推进灰度发布"
            },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        }
      },
      {
        seq: 3,
        sessionId: sessProjA.id,
        runId: "run_1",
        timestamp: new Date().toISOString(),
        event: {
          type: "diff.recorded",
          diff: {
            diffId: "diff_pay_1",
            filePath: "src/payment/idempotency.ts",
            additions: 24,
            deletions: 3,
            patch: "+ export function verifyPaymentIdempotencyKey() {}",
            timestamp: new Date().toISOString()
          }
        }
      },
      {
        seq: 4,
        sessionId: sessProjA.id,
        runId: "run_1",
        timestamp: new Date().toISOString(),
        event: {
          type: "artifact.emitted",
          artifact: {
            artifactId: "art_pay_1",
            title: "支付重构验收报告",
            kind: "markdown",
            content: "最终结论：支付重构方案全部达标。",
            version: 1,
            createdAt: new Date().toISOString()
          }
        }
      }
    ];

    const eventsB: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: sessProjB.id,
        runId: "run_2",
        timestamp: "2025-01-01T00:00:00.000Z",
        event: {
          type: "bot.ticket.updated",
          ticket: {
            ticketId: "tkt_mkt_fail",
            botId: "bot_design",
            botName: "设计助手",
            title: "支付图标导出",
            shortName: "export-icon",
            state: "person/failed",
            strength: "explicit",
            canRetry: true,
            preview: "渲染超时",
            blockedReason: "导出脚本超时失败",
            createdAt: "2025-01-01T00:00:00.000Z",
            updatedAt: "2025-01-01T00:00:00.000Z"
          }
        }
      }
    ];

    const docsA: SearchableSessionDoc[] = extractSearchDocsFromSessionEvents(
      sessProjA,
      eventsA
    ).map((d) => ({ ...d, session: sessProjA }));
    const docsB: SearchableSessionDoc[] = extractSearchDocsFromSessionEvents(
      sessProjB,
      eventsB
    ).map((d) => ({ ...d, session: sessProjB }));
    const allDocs = [...docsA, ...docsB];

    // 校验新参数 schema
    const parsed = SessionSearchParamsSchema.parse({
      query: "支付",
      scope: "tasks",
      projectId: "proj_pay",
      botId: "bot_arch",
      dateRange: "7d",
      outcome: "completed"
    });
    expect(parsed.scope).toBe("tasks");

    // 1. 按计划范围检索
    const planRes = aggregateSessionSearchHits(allDocs, { query: "幂等", scope: "plans" });
    expect(planRes.total).toBe(1);
    expect(planRes.items[0]?.hitKind).toBe("plan");
    expect(planRes.items[0]?.planId).toBe("plan_pay_1");

    // 2. 按 Diff 范围检索
    const diffRes = aggregateSessionSearchHits(allDocs, {
      query: "verifyPaymentIdempotencyKey",
      scope: "diffs"
    });
    expect(diffRes.total).toBe(1);
    expect(diffRes.items[0]?.hitKind).toBe("diff");
    expect(diffRes.items[0]?.diffId).toBe("diff_pay_1");

    // 3. 按任务范围 + 结果筛选 + 项目筛选，验证返回任务结论
    const taskCompleted = aggregateSessionSearchHits(allDocs, {
      query: "支付",
      scope: "tasks",
      projectId: "proj_pay",
      outcome: "completed"
    });
    expect(taskCompleted.total).toBe(1);
    expect(taskCompleted.items[0]?.ticketId).toBe("tkt_pay_1");
    expect(taskCompleted.items[0]?.decisionSummary).toContain("支付压测通过");

    // 4. 按失败结果与 Bot 筛选
    const taskFailed = aggregateSessionSearchHits(allDocs, {
      query: "支付",
      scope: "tasks",
      botId: "bot_design",
      outcome: "failed"
    });
    expect(taskFailed.total).toBe(1);
    expect(taskFailed.items[0]?.sessionId).toBe("sess_proj_b");
    expect(taskFailed.items[0]?.decisionSummary).toContain("导出脚本超时失败");

    // 5. 按日期范围（近 7 天）自动排除 2025 年旧记录
    const recentOnly = aggregateSessionSearchHits(allDocs, {
      query: "支付",
      scope: "tasks",
      dateRange: "7d"
    });
    expect(recentOnly.items.map((i) => i.sessionId)).toEqual(["sess_proj_a"]);
  });
});
