import { describe, expect, it, vi } from "vitest";
import { MemorySaver } from "@langchain/langgraph";
import type { IHarnessDriver, ManagedRuntimeContext } from "@tracking-harness/protocol";
import type {
  SandboxCloudConnection,
  SuperagentCallbackConfig,
  SuperagentFactEvent,
  SuperagentToolCallRequest
} from "@tracking-harness/superagent-core";
import { DeterministicMockChatModel } from "../models/mock-model.js";
import { SteeringMailbox } from "../middleware/steering.js";
import { SuperagentAgentHost } from "../superagent/agent-host.js";
import { createAgent } from "langchain";

function createFakeDriver(): IHarnessDriver {
  const files = new Map<string, string>();
  return {
    mode: "local",
    fs: {
      getRootPath: () => "/tmp/sa-host-test",
      read: async (p: string) => files.get(p) ?? "",
      readRaw: async (p: string) => ({ content: (files.get(p) ?? "").split("\n") }),
      write: async (p: string, content: string) => {
        files.set(p, content);
        return { path: p };
      },
      edit: async (p: string, oldStr: string, newStr: string) => {
        const cur = files.get(p) ?? "";
        files.set(p, cur.replace(oldStr, newStr));
        return { path: p, occurrences: 1 };
      },
      lsInfo: async () => [],
      globInfo: async () => [],
      grepRaw: async () => [],
      stat: async () => null,
      delete: async (p: string) => {
        files.delete(p);
      }
    },
    shell: {
      execute: async (command: string, opts?: { signal?: AbortSignal }) => {
        await new Promise((r) => setTimeout(r, 40));
        if (opts?.signal?.aborted) throw new Error("Aborted");
        return { exitCode: 0, output: `ran:${command}` };
      }
    },
    env: {
      getInfo: async () => ({
        hostLabel: "test",
        mode: "local",
        platform: "win32",
        workspaceRoots: ["/tmp/sa-host-test"],
        activeRoot: "/tmp/sa-host-test",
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
  botId: "bot_test",
  botName: "研发助手",
  botInstructions: "专注排查和修复问题",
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

describe("SuperagentAgentHost", () => {
  it("batches queued steer messages into router and keeps inject silent without triggering a turn", async () => {
    const toolCalls: SuperagentToolCallRequest[] = [];
    const facts: SuperagentFactEvent[] = [];
    const mailbox = new SteeringMailbox();
    const driver = createFakeDriver();

    const host = new SuperagentAgentHost({
      driver,
      mailbox,
      callbackClient: {
        callTool: async (_cfg, req) => {
          toolCalls.push(req);
          return { ok: true };
        },
        emitFact: async (_cfg, fact) => {
          facts.push(fact);
        }
      },
      resolveModelForSession: async () => ({
        model: new DeterministicMockChatModel({ modelName: "mock-router" }),
        contextWindowTokens: 128_000
      }),
      buildWorkerAgent: async () => ({ invoke: async () => ({ messages: [] }) })
    });

    // inject 不唤醒 Router
    await host.deliverToRouter({
      botId: "bot_test",
      sessionId: "sa-router",
      messageId: "notice_1",
      mode: "inject",
      text: JSON.stringify({ kind: "notice", summary: "工单已结束" }),
      callback: baseCallback
    });
    expect(host.getActiveCount()).toBe(0);
    expect(toolCalls).toHaveLength(0);

    // 幂等去重
    const dup = await host.deliverToRouter({
      botId: "bot_test",
      sessionId: "sa-router",
      messageId: "notice_1",
      mode: "inject",
      text: "duplicate",
      callback: baseCallback
    });
    expect(dup.deduplicated).toBe(true);

    // steer 投递候选卡，Router 调用 sa_route 并在结束后恢复 idle
    await host.deliverToRouter({
      botId: "bot_test",
      sessionId: "sa-router",
      messageId: "cand_1",
      mode: "steer",
      text: JSON.stringify({
        kind: "candidate",
        trigger_id: "trg_1",
        text: "你好",
        conversation: { id: "s1", kind: "bot_dm", label: "私聊" }
      }),
      callback: baseCallback
    });

    await waitUntil(() => toolCalls.some((c) => c.tool === "sa_route") && host.getActiveCount() === 0);
    expect(toolCalls[0]?.args).toMatchObject({
      decisions: [{ kind: "answer", trigger_id: "trg_1" }]
    });
    expect(facts.some((f) => f.fact === "router.state" && f.state === "thinking")).toBe(true);
    expect(facts.some((f) => f.fact === "router.state" && f.state === "idle")).toBe(true);
  });

  it("isolates ManagedRuntimeContext per worker session and runs async bg_start without blocking", async () => {
    const toolCalls: SuperagentToolCallRequest[] = [];
    const facts: SuperagentFactEvent[] = [];
    const seenTokens = new Map<string, string | undefined>();
    const mailbox = new SteeringMailbox();
    const driver = createFakeDriver();

    const host = new SuperagentAgentHost({
      driver,
      mailbox,
      callbackClient: {
        callTool: async (_cfg, req) => {
          toolCalls.push(req);
          return { ok: true };
        },
        emitFact: async (_cfg, fact) => {
          facts.push(fact);
        }
      },
      resolveModelForSession: async (input) => {
        seenTokens.set(input.sessionId, input.managedContext?.llmToken);
        return {
          model: new DeterministicMockChatModel({ modelName: "mock-worker" }),
          contextWindowTokens: 128_000
        };
      },
      buildWorkerAgent: async (input) => {
        seenTokens.set(input.sessionId, input.managedContext?.llmToken);
        const model = new DeterministicMockChatModel({ modelName: "mock-worker" });
        const agent = createAgent({
          model,
          tools: input.extraTools,
          systemPrompt: input.systemPrompt,
          checkpointer: driver.persistence.checkpointer as MemorySaver,
          middleware: [input.steeringMiddleware as never]
        });
        return {
          invoke: (arg, cfg) =>
            (agent as unknown as { invoke: (i: unknown, c?: unknown) => Promise<unknown> }).invoke(
              arg,
              cfg
            )
        };
      }
    });

    const ctxA: ManagedRuntimeContext = {
      managed: true,
      allowLocalCustomProviders: false,
      llmToken: "token-user-A",
      models: []
    };
    const ctxB: ManagedRuntimeContext = {
      managed: true,
      allowLocalCustomProviders: false,
      llmToken: "token-user-B",
      models: []
    };

    // 同时启动两个不同用户的 Worker：A 执行异步后台任务 [sa-bg]，B 执行普通任务
    await Promise.all([
      host.launchWorker(
        {
          botId: "bot_test",
          ticketId: "tkt_A",
          assignmentId: "asg_A",
          sessionId: "sa-worker-tkt_A",
          shortName: "task-a",
          title: "后台命令测试",
          messageId: "launch_A",
          text: JSON.stringify({
            ticket_id: "tkt_A",
            title: "后台命令测试",
            trigger: { trigger_id: "trg_A", text: "[sa-bg] 跑一下慢命令" }
          }),
          callback: baseCallback
        },
        ctxA
      ),
      host.launchWorker(
        {
          botId: "bot_test",
          ticketId: "tkt_B",
          assignmentId: "asg_B",
          sessionId: "sa-worker-tkt_B",
          shortName: "task-b",
          title: "普通任务 B",
          messageId: "launch_B",
          text: JSON.stringify({
            ticket_id: "tkt_B",
            title: "普通任务 B",
            trigger: { trigger_id: "trg_B", text: "普通执行" }
          }),
          callback: baseCallback
        },
        ctxB
      )
    ]);

    // 等待 A 的 bg_start 完成后自动唤醒并汇报 ready，以及 B 汇报 ready
    await waitUntil(
      () =>
        toolCalls.some((c) => c.ticketId === "tkt_A" && c.tool === "sa_report") &&
        toolCalls.some((c) => c.ticketId === "tkt_B" && c.tool === "sa_report") &&
        host.getActiveCount() === 0,
      6000
    );

    expect(seenTokens.get("sa-worker-tkt_A")).toBe("token-user-A");
    expect(seenTokens.get("sa-worker-tkt_B")).toBe("token-user-B");

    const reportA = toolCalls.find((c) => c.ticketId === "tkt_A" && c.tool === "sa_report");
    expect(reportA?.args.state).toBe("ready");
    expect(String(reportA?.args.summary)).toContain("后台任务完成");
    expect(facts.some((f) => f.fact === "turn.ended" && f.ticketId === "tkt_A" && f.hadReport)).toBe(true);
    expect(vi.fn()).toBeDefined();
  });

  it("stops an in-flight thinking Router turn via stopRouter and returns router.state idle (#339)", async () => {
    const facts: SuperagentFactEvent[] = [];
    const mailbox = new SteeringMailbox();
    const driver = createFakeDriver();

    let abortSignalSeen = false;
    let modelEntered = false;
    class SlowRouterMockModel extends DeterministicMockChatModel {
      override bindTools() {
        return this;
      }
      override _generate(
        _messages: unknown[],
        options: this["ParsedCallOptions"]
      ): Promise<never> {
        modelEntered = true;
        const sig = (options as { signal?: AbortSignal } | undefined)?.signal;
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            abortSignalSeen = true;
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          };
          if (sig?.aborted) {
            onAbort();
            return;
          }
          sig?.addEventListener("abort", onAbort, { once: true });
        });
      }
    }
    const slowModel = new SlowRouterMockModel({ modelName: "mock-router" });

    const host = new SuperagentAgentHost({
      driver,
      mailbox,
      callbackClient: {
        callTool: async () => ({ ok: true }),
        emitFact: async (_cfg, fact) => {
          facts.push(fact);
        }
      },
      resolveModelForSession: async () => ({
        model: slowModel,
        contextWindowTokens: 128_000
      }),
      buildWorkerAgent: async () => ({ invoke: async () => ({ messages: [] }) })
    });

    await host.deliverToRouter({
      botId: "bot_test",
      sessionId: "sa-router",
      messageId: "candidate:eval_slow_1",
      mode: "steer",
      text: JSON.stringify({
        kind: "candidate",
        trigger_id: "trg_slow",
        text: "帮我查一下",
        conversation: { id: "sess_slow", kind: "bot_dm", label: "私聊" }
      }),
      callback: baseCallback
    });

    await waitUntil(() => modelEntered && facts.some((f) => f.fact === "router.state" && f.state === "thinking"));
    const stopRes = await host.stopRouter({
      botId: "bot_test",
      sessionId: "sa-router",
      evalIds: ["eval_slow_1"],
      chatSessionId: "sess_slow"
    });
    expect(stopRes.stopped).toBe(true);
    expect(abortSignalSeen).toBe(true);
    expect(host.getActiveCount()).toBe(0);
    expect(facts.some((f) => f.fact === "router.state" && f.state === "idle")).toBe(true);
  });

  it("isolates per-worker cloud connections between owned Bot and shared Bot on launch and deliver (#379)", async () => {
    const seenConnections = new Map<string, unknown[][]>();
    const mailbox = new SteeringMailbox();
    const driver = createFakeDriver();
    const host = new SuperagentAgentHost({
      driver,
      mailbox,
      callbackClient: {
        callTool: async () => ({ ok: true }),
        emitFact: async () => {}
      },
      resolveModelForSession: async () => ({
        model: new DeterministicMockChatModel({ modelName: "mock-worker" }),
        contextWindowTokens: 128_000
      }),
      buildWorkerAgent: async (input) => {
        const list = seenConnections.get(input.sessionId) ?? [];
        list.push(input.connections ?? []);
        seenConnections.set(input.sessionId, list);
        const model = new DeterministicMockChatModel({ modelName: "mock-worker" });
        const agent = createAgent({
          model,
          tools: input.extraTools,
          systemPrompt: input.systemPrompt,
          checkpointer: driver.persistence.checkpointer as MemorySaver,
          middleware: [input.steeringMiddleware as never]
        });
        return {
          invoke: (arg, cfg) =>
            (agent as unknown as { invoke: (i: unknown, c?: unknown) => Promise<unknown> }).invoke(
              arg,
              cfg
            )
        };
      }
    });

    const ownerConnections: SandboxCloudConnection[] = [
      {
        id: "github",
        name: "GitHub",
        transport: "streamable_http",
        url: "https://api.githubcopilot.com/mcp/",
        templateId: "cloud-one-click:github",
        enabled: true,
        oauth: { enabled: true, scopes: ["repo"] }
      }
    ];

    await host.launchWorker({
      botId: "bot_379",
      ticketId: "tkt_owner",
      assignmentId: "asg_owner",
      sessionId: "sa-worker-tkt_owner",
      shortName: "owner-gh",
      title: "自有任务",
      messageId: "launch_owner",
      text: JSON.stringify({
        ticket_id: "tkt_owner",
        title: "自有任务",
        trigger: { trigger_id: "trg_owner", text: "检查仓库" }
      }),
      connections: ownerConnections,
      callback: baseCallback
    });

    await host.launchWorker({
      botId: "bot_379",
      ticketId: "tkt_shared",
      assignmentId: "asg_shared",
      sessionId: "sa-worker-tkt_shared",
      shortName: "shared-no-gh",
      title: "分享任务",
      messageId: "launch_shared",
      text: JSON.stringify({
        ticket_id: "tkt_shared",
        title: "分享任务",
        trigger: { trigger_id: "trg_shared", text: "仅做文本总结" }
      }),
      connections: [],
      callback: baseCallback
    });

    await waitUntil(() => host.getActiveCount() === 0, 6000);
    expect(seenConnections.get("sa-worker-tkt_owner")).toEqual([
      [
        expect.objectContaining({
          id: "github",
          name: "GitHub",
          transport: "streamable_http",
          url: "https://api.githubcopilot.com/mcp/",
          templateId: "cloud-one-click:github"
        })
      ]
    ]);
    expect(seenConnections.get("sa-worker-tkt_shared")).toEqual([[]]);

    // deliverToWorker 后，若请求转为含他人跟进而清空 connections，新建或续接实例不得继承旧连接
    await host.deliverToWorker({
      botId: "bot_379",
      ticketId: "tkt_owner",
      assignmentId: "asg_owner",
      sessionId: "sa-worker-tkt_owner",
      messages: [
        {
          messageId: "deliver_non_owner",
          inputId: "inp_non_owner_379",
          mode: "steer",
          text: JSON.stringify({
            ticket_id: "tkt_owner",
            trigger: { trigger_id: "trg_followup", text: "第三方继续追问" }
          })
        }
      ],
      connections: [],
      callback: baseCallback
    });
    await waitUntil(() => host.getActiveCount() === 0, 6000);
    expect(seenConnections.get("sa-worker-tkt_owner")?.at(-1)).toEqual([]);
  });
});
