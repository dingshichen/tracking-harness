import { describe, expect, it, vi } from "vitest";
import { MemorySaver } from "@langchain/langgraph";
import type { IHarnessDriver } from "@tracking-harness/protocol";
import type {
  SuperagentCallbackConfig,
  SuperagentFactEvent,
  SuperagentToolCallRequest
} from "@tracking-harness/superagent-core";
import { DeterministicMockChatModel } from "../../models/mock-model.js";
import { SteeringMailbox } from "../../middleware/steering.js";
import { SuperagentAgentHost } from "../agent-host.js";
import { SuperagentBackgroundJobManager } from "../background-jobs.js";
import { createWorkerTools } from "../tools.js";

/**
 * Issue #676 沙箱宿主状态机回归测试：
 * 1. sa_report 回调中控失败时不得触发 onReportSubmitted()，且 turn.ended 的 hadReport 为 false；
 * 2. steeringMiddleware.onConsumed 发出的 inputs.read 纳入 pendingFactPromises，确保先于 sa_report 与 turn.ended 完成。
 * @author ding.shichen
 */
function createMinimalDriver(): IHarnessDriver {
  return {
    mode: "local",
    fs: {
      getRootPath: () => "/tmp/sa-host-676-test",
      read: async () => "",
      readRaw: async () => ({ content: [""] }),
      write: async (p: string) => ({ path: p }),
      edit: async (p: string) => ({ path: p, occurrences: 1 }),
      lsInfo: async () => [],
      globInfo: async () => [],
      grepRaw: async () => [],
      stat: async () => null,
      delete: async () => {}
    },
    shell: {
      execute: async (command: string) => ({ exitCode: 0, output: `ran:${command}` })
    },
    env: {
      getInfo: async () => ({
        hostLabel: "test",
        mode: "local",
        platform: "win32",
        workspaceRoots: ["/tmp/sa-host-676-test"],
        activeRoot: "/tmp/sa-host-676-test",
        vncAvailable: false
      }),
      listSkills: async () => [],
      listMemoryFiles: async () => []
    },
    persistence: {
      sessions: {
        get: async () => null,
        list: async () => [],
        create: async () => {
          throw new Error("unused");
        },
        update: async () => {
          throw new Error("unused");
        },
        delete: async () => {}
      },
      events: {
        append: async () => {
          throw new Error("unused");
        },
        readAfter: async () => []
      },
      settings: {
        get: async () => null,
        set: async () => {}
      },
      kvStore: {
        get: async () => null,
        put: async () => {},
        delete: async () => {},
        list: async () => []
      },
      checkpointer: new MemorySaver()
    },
    close: async () => {}
  } as unknown as IHarnessDriver;
}

const baseCallback: SuperagentCallbackConfig = {
  baseUrl: "http://127.0.0.1:17721",
  token: "test-token",
  botId: "bot_676",
  botName: "研发助手",
  botInstructions: "排查并修复问题",
  botMemory: ""
};

async function waitUntil(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("waitUntil timed out");
}

describe("Issue #676 SuperagentAgentHost & worker tools regressions", () => {
  it("does not invoke onReportSubmitted or mark hadReport=true when sa_report fails on control plane", async () => {
    const driver = createMinimalDriver();
    const onReportSubmitted = vi.fn();
    const callTool = vi.fn(async () => {
      throw new Error("Control plane rejected sa_report: invalid state");
    });

    const tools = createWorkerTools({
      callback: baseCallback,
      ticketId: "tkt_fail_report",
      assignmentId: "asg_fail_report",
      sessionId: "sa-worker-tkt_fail_report",
      workDirRelative: "work/fail-report",
      client: {
        callTool,
        emitFact: vi.fn(async () => {})
      },
      driver,
      bgJobs: new SuperagentBackgroundJobManager(),
      runSubagent: async () => "",
      onJobComplete: () => {},
      onReportSubmitted
    });

    const saReport = tools.find((t) => t.name === "sa_report")!;
    const out = String(
      await saReport.invoke({
        state: "ready",
        summary: "尝试汇报但被中控拒绝"
      })
    );
    expect(out).toContain("Control plane rejected sa_report");
    expect(onReportSubmitted).not.toHaveBeenCalled();

    // 端到端通过 SuperagentAgentHost 验证：sa_report 被拒后 turn.ended 的 hadReport 必须为 false
    const facts: SuperagentFactEvent[] = [];
    const mailbox = new SteeringMailbox();
    const host = new SuperagentAgentHost({
      driver,
      mailbox,
      callbackClient: {
        callTool: async (_cb: SuperagentCallbackConfig, req: SuperagentToolCallRequest) => {
          if (req.tool === "sa_report") {
            throw new Error("HTTP 400: questionWithResult");
          }
          return { ok: true };
        },
        emitFact: async (_cb: SuperagentCallbackConfig, fact: SuperagentFactEvent) => {
          facts.push(fact);
        }
      },
      resolveModelForSession: async () => ({
        model: new DeterministicMockChatModel({ modelName: "mock-worker" }),
        contextWindowTokens: 128_000
      }),
      buildWorkerAgent: async (input) => ({
        invoke: async () => {
          const reportTool = input.extraTools.find((t) => t.name === "sa_report")!;
          const res = String(
            await reportTool.invoke({
              state: "ready",
              summary: "测试失败汇报"
            })
          );
          expect(res).toContain("questionWithResult");
          return { messages: [] };
        }
      })
    });

    await host.launchWorker({
      botId: "bot_676",
      ticketId: "tkt_fail_host",
      assignmentId: "asg_fail_host",
      sessionId: "sa-worker-tkt_fail_host",
      shortName: "fail-host",
      title: "汇报失败兜底测试",
      messageId: "msg_fail_host",
      text: JSON.stringify({
        ticket_id: "tkt_fail_host",
        trigger: { trigger_id: "trg_fail", text: "go" }
      }),
      callback: baseCallback
    });

    await waitUntil(() => host.getActiveCount() === 0);
    const turnEnded = facts.find(
      (f): f is Extract<SuperagentFactEvent, { fact: "turn.ended" }> =>
        f.fact === "turn.ended" && f.ticketId === "tkt_fail_host"
    );
    expect(turnEnded).toBeDefined();
    expect(turnEnded?.hadReport).toBe(false);
  });

  it("tracks steeringMiddleware.onConsumed inputs.read in pendingFactPromises and flushes before sa_report and turn.ended", async () => {
    const driver = createMinimalDriver();
    const mailbox = new SteeringMailbox();
    const sequence: string[] = [];

    const host = new SuperagentAgentHost({
      driver,
      mailbox,
      callbackClient: {
        callTool: async (_cb: SuperagentCallbackConfig, req: SuperagentToolCallRequest) => {
          sequence.push(`tool:${req.tool}`);
          return { reported: true };
        },
        emitFact: async (_cb: SuperagentCallbackConfig, fact: SuperagentFactEvent) => {
          if (fact.fact === "inputs.read") {
            await new Promise((r) => setTimeout(r, 40));
            sequence.push(`fact:inputs.read:${fact.inputIds.join(",")}`);
          } else if (fact.fact === "turn.ended") {
            sequence.push(`fact:turn.ended:hadReport=${String(fact.hadReport)}`);
          }
        }
      },
      resolveModelForSession: async () => ({
        model: new DeterministicMockChatModel({ modelName: "mock-worker" }),
        contextWindowTokens: 128_000
      }),
      buildWorkerAgent: async (input) => ({
        invoke: async () => {
          // 模拟回合中途有新人类跟进进入 steer 队列并被 steeringMiddleware 消费
          mailbox.enqueue(input.sessionId, {
            steerId: "input:inp_steer_676",
            content: "请顺便把版本号也改了",
            mode: "steer",
            source: "superagent",
            inputId: "inp_steer_676",
            rawMessage: true
          });
          const mw = input.steeringMiddleware as {
            beforeModel?: (state: { messages: unknown[] }) => Promise<unknown> | unknown;
          };
          await mw.beforeModel?.({ messages: [] });

          // 消费后立即提交 sa_report(ready)：必须等待慢速 inputs.read flush 完成后才发 sa_report
          const reportTool = input.extraTools.find((t) => t.name === "sa_report")!;
          await reportTool.invoke({
            state: "ready",
            summary: "已一并处理版本变更"
          });
          return { messages: [] };
        }
      })
    });

    await host.launchWorker({
      botId: "bot_676",
      ticketId: "tkt_steer_flush",
      assignmentId: "asg_steer_flush",
      sessionId: "sa-worker-tkt_steer_flush",
      shortName: "steer-flush",
      title: "验证 inputs.read 先于 sa_report 落盘",
      messageId: "msg_steer_flush",
      text: JSON.stringify({
        ticket_id: "tkt_steer_flush",
        trigger: { trigger_id: "trg_steer", text: "开始执行" }
      }),
      callback: baseCallback
    });

    await waitUntil(() => host.getActiveCount() === 0);
    expect(sequence).toEqual([
      "fact:inputs.read:inp_steer_676",
      "tool:sa_report",
      "fact:turn.ended:hadReport=true"
    ]);
  });
});
