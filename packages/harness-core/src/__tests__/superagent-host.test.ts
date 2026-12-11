import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MemorySaver } from "@langchain/langgraph";
import type { IFileSystemDriver, IHarnessDriver, ManagedRuntimeContext } from "@tracking-harness/protocol";
import type {
  SandboxCloudConnection,
  SuperagentCallbackConfig,
  SuperagentFactEvent,
  SuperagentToolCallRequest
} from "@tracking-harness/superagent-core";
import {
  DriverSandboxBackend,
  normalizeWorkspaceVirtualPath
} from "../backends/driver-backend-adapter.js";
import { resolveDeliverableFileForFs } from "../engine/event-history.js";
import { DeterministicMockChatModel } from "../models/mock-model.js";
import { SteeringMailbox } from "../middleware/steering.js";
import { SuperagentAgentHost } from "../superagent/agent-host.js";
import { SuperagentBackgroundJobManager } from "../superagent/background-jobs.js";
import { createWorkerTools, resolveWorkerDeliverablePath } from "../superagent/tools.js";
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

  it("strips duplicated /work/<shortName> prefix on worker writes while preserving legacy nested reads", async () => {
    const store = new Map<string, string>();
    const makeFs = (rootPath: string): IFileSystemDriver => {
      const toKey = (p: string) => {
        const clean = p.replaceAll("\\", "/").replace(/^\/+/, "");
        return path.posix.join(rootPath.replaceAll("\\", "/"), clean);
      };
      return {
        id: "mem-fs",
        getRootPath: () => rootPath,
        withRootPath: (nextRoot: string) => makeFs(nextRoot),
        exists: async (p: string) => store.has(toKey(p)),
        stat: async (p: string) => {
          const key = toKey(p);
          const content = store.get(key);
          if (content === undefined) {
            const err = new Error(`ENOENT: ${key}`) as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          }
          return {
            path: p.startsWith("/") ? p : `/${p}`,
            name: path.posix.basename(key),
            isDir: false,
            size: Buffer.byteLength(content, "utf8"),
            modifiedAt: new Date().toISOString()
          };
        },
        read: async (p: string) => store.get(toKey(p)) ?? "",
        readRaw: async (p: string) => {
          const content = store.get(toKey(p));
          if (content === undefined) {
            const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          }
          const now = new Date().toISOString();
          return { content: content.split("\n"), createdAt: now, modifiedAt: now };
        },
        write: async (p: string, content: string) => {
          const norm = p.startsWith("/") ? p : `/${p}`;
          store.set(toKey(norm), content);
          return { path: norm };
        },
        edit: async (p: string, oldStr: string, newStr: string) => {
          const norm = p.startsWith("/") ? p : `/${p}`;
          const key = toKey(norm);
          const cur = store.get(key);
          if (cur === undefined) return { error: "not found" };
          store.set(key, cur.replace(oldStr, newStr));
          return { path: norm, occurrences: 1 };
        },
        lsInfo: async () => [],
        globInfo: async () => [],
        grepRaw: async () => [],
        delete: async (p: string) => {
          store.delete(toKey(p));
        }
      } as unknown as IFileSystemDriver;
    };

    const rootFs = makeFs("/workspace");
    const workerFs = rootFs.withRootPath!("/workspace/work/ux-inspiration-push");
    const shell = createFakeDriver().shell;
    const backend = new DriverSandboxBackend(workerFs, shell, {
      stripVirtualPrefix: "/work/ux-inspiration-push"
    });

    // 1. 写入带 work/<shortName> 前缀的路径时自动剥离，避免双重嵌套
    const writeRes = await backend.write("work/ux-inspiration-push/history.md", "# 第1期\n");
    expect(writeRes.error).toBeUndefined();
    expect(writeRes.path).toBe("/history.md");
    expect(store.has("/workspace/work/ux-inspiration-push/history.md")).toBe(true);
    expect(store.has("/workspace/work/ux-inspiration-push/work/ux-inspiration-push/history.md")).toBe(false);

    // 2. 写入带 /workspace/work/<shortName> 前缀同样落盘到标准位置
    const writeRes2 = await backend.write("/workspace/work/ux-inspiration-push/notes.md", "notes");
    expect(writeRes2.path).toBe("/notes.md");
    expect(store.has("/workspace/work/ux-inspiration-push/notes.md")).toBe(true);

    // 3. 当标准位置不存在、但磁盘留有历史双重嵌套文件时，读取与 deliver_file 仍能兼容命中
    store.delete("/workspace/work/ux-inspiration-push/history.md");
    store.set(
      "/workspace/work/ux-inspiration-push/work/ux-inspiration-push/history.md",
      "# 历史嵌套台账\n"
    );
    const readNorm = await normalizeWorkspaceVirtualPath("/work/ux-inspiration-push/history.md", workerFs, {
      allowWorkspaceAlias: true,
      stripVirtualPrefix: "/work/ux-inspiration-push"
    });
    expect(readNorm).toBe("/work/ux-inspiration-push/history.md");

    const delivLegacy = await resolveDeliverableFileForFs(
      workerFs,
      "/work/ux-inspiration-push/history.md",
      { stripWorkPrefix: "/work/ux-inspiration-push", title: "查重台账" }
    );
    expect("error" in delivLegacy).toBe(false);
    if (!("error" in delivLegacy)) {
      expect(delivLegacy.path).toBe("/work/ux-inspiration-push/history.md");
    }
  });

  it("validates sa_report deliverables against sandbox files and reports real workspace paths", async () => {
    const store = new Map<string, string>();
    const makeFs = (rootPath: string): IFileSystemDriver => {
      const toKey = (p: string) => {
        const clean = p.replaceAll("\\", "/").replace(/^\/+/, "");
        return path.posix.join(rootPath.replaceAll("\\", "/"), clean);
      };
      return {
        id: "mem-fs",
        getRootPath: () => rootPath,
        withRootPath: (nextRoot: string) => makeFs(nextRoot),
        exists: async (p: string) => store.has(toKey(p)),
        stat: async (p: string) => {
          const key = toKey(p);
          const content = store.get(key);
          if (content === undefined) {
            const err = new Error(`ENOENT: ${key}`) as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          }
          return {
            path: p.startsWith("/") ? p : `/${p}`,
            name: path.posix.basename(key),
            isDir: false,
            size: Buffer.byteLength(content, "utf8"),
            modifiedAt: new Date().toISOString()
          };
        },
        read: async (p: string) => store.get(toKey(p)) ?? "",
        readRaw: async (p: string) => {
          const content = store.get(toKey(p));
          if (content === undefined) {
            const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          }
          const now = new Date().toISOString();
          return { content: content.split("\n"), createdAt: now, modifiedAt: now };
        },
        write: async (p: string, content: string) => {
          const norm = p.startsWith("/") ? p : `/${p}`;
          store.set(toKey(norm), content);
          return { path: norm };
        },
        edit: async () => ({ error: "unused" }),
        lsInfo: async () => [],
        globInfo: async () => [],
        grepRaw: async () => [],
        delete: async () => {}
      } as unknown as IFileSystemDriver;
    };

    const driver = {
      ...createFakeDriver(),
      fs: makeFs("/workspace")
    } as unknown as IHarnessDriver;

    // 1. 仅存在历史嵌套文件时，解析返回真实可预览的双重嵌套全局路径
    store.set(
      "/workspace/work/ux-inspiration-push/work/ux-inspiration-push/history.md",
      "# 历史记录"
    );
    const legacyResolved = await resolveWorkerDeliverablePath(
      driver,
      "work/ux-inspiration-push",
      "work/ux-inspiration-push/history.md"
    );
    expect(legacyResolved).toEqual({
      path: "/work/ux-inspiration-push/work/ux-inspiration-push/history.md"
    });

    // 2. 标准路径存在时优先解析为标准全局路径
    store.set("/workspace/work/ux-inspiration-push/history.md", "# 标准记录");
    const stdResolved = await resolveWorkerDeliverablePath(
      driver,
      "work/ux-inspiration-push",
      "/work/ux-inspiration-push/history.md"
    );
    expect(stdResolved).toEqual({
      path: "/work/ux-inspiration-push/history.md"
    });

    // 3. sa_report 申报不存在的交付物时直接报错拦截，不回调中控也不标记已汇报
    const callToolSpy = vi.fn(
      async (_cb: SuperagentCallbackConfig, _req: SuperagentToolCallRequest) => ({ reported: true })
    );
    const onReportSubmitted = vi.fn();
    const tools = createWorkerTools({
      callback: baseCallback,
      ticketId: "tkt_report_check",
      assignmentId: "asg_report_check",
      sessionId: "sa-worker-tkt_report_check",
      workDirRelative: "work/ux-inspiration-push",
      client: {
        callTool: callToolSpy,
        emitFact: vi.fn(async () => {})
      } as never,
      driver,
      bgJobs: new SuperagentBackgroundJobManager(),
      runSubagent: async () => "",
      onJobComplete: () => {},
      onReportSubmitted
    });
    const saReportTool = tools.find((t) => t.name === "sa_report")!;

    const missingOut = String(
      await saReportTool.invoke({
        state: "ready",
        summary: "交付缺失文件",
        deliverables: [{ path: "/work/ux-inspiration-push/missing.md", title: "不存在的文件" }]
      })
    );
    expect(missingOut).toContain("不存在或无法读取");
    expect(callToolSpy).not.toHaveBeenCalled();
    expect(onReportSubmitted).not.toHaveBeenCalled();

    // 4. 申报真实存在的交付物时自动规整路径并正常提交
    await saReportTool.invoke({
      state: "ready",
      summary: "交付标准文件",
      deliverables: [{ path: "history.md", title: "UX 灵感分享查重台账" }]
    });
    expect(callToolSpy).toHaveBeenCalledTimes(1);
    expect(callToolSpy.mock.calls[0]?.[1]).toMatchObject({
      tool: "sa_report",
      args: {
        state: "ready",
        deliverables: [
          {
            path: "/work/ux-inspiration-push/history.md",
            title: "UX 灵感分享查重台账"
          }
        ]
      }
    });
    expect(onReportSubmitted).toHaveBeenCalledTimes(1);

    // 5. SuperagentAgentHost.onFileWritten 始终基于 workPrefix 拼接 sessionFs 相对路径
    const emittedFacts: SuperagentFactEvent[] = [];
    const mailbox = new SteeringMailbox();
    const host = new SuperagentAgentHost({
      driver,
      mailbox,
      callbackClient: {
        callTool: async () => ({ ok: true }),
        emitFact: async (_cb: SuperagentCallbackConfig, fact: SuperagentFactEvent) => {
          emittedFacts.push(fact);
        }
      } as never,
      resolveModelForSession: async () => ({
        model: new DeterministicMockChatModel({ modelName: "mock-router" }),
        contextWindowTokens: 128_000
      }),
      buildWorkerAgent: async (input) => ({
        invoke: async () => {
          input.onFileWritten?.({
            path: "/history.md",
            sizeBytes: 12,
            deliveryRole: "final"
          });
          input.onFileWritten?.({
            path: "/work/ux-inspiration-push/history.md",
            sizeBytes: 12,
            deliveryRole: "final"
          });
          return { messages: [] };
        }
      })
    });

    await host.launchWorker({
      botId: "bot_path_emit",
      ticketId: "tkt_path_emit",
      assignmentId: "asg_path_emit",
      sessionId: "sa-worker-tkt_path_emit",
      shortName: "ux-inspiration-push",
      title: "验证上报路径拼接",
      messageId: "msg_path_emit",
      text: JSON.stringify({ ticket_id: "tkt_path_emit", trigger: { trigger_id: "trg_1", text: "go" } }),
      callback: baseCallback
    });
    await waitUntil(() => host.getActiveCount() === 0, 5000);

    const fileFacts = emittedFacts
      .filter((f) => f.fact === "worker.file.produced")
      .map((f) => (f as Extract<SuperagentFactEvent, { fact: "worker.file.produced" }>).file.path);
    expect(fileFacts).toEqual([
      "/work/ux-inspiration-push/history.md",
      "/work/ux-inspiration-push/work/ux-inspiration-push/history.md"
    ]);
  });

  it("infers real deliverable files from sa_report ready summary when no explicit final deliverable was emitted and flushes pending file facts first (#473)", async () => {
    const store = new Map<string, string>([
      ["/workspace/work/write-bot-txt/bot.txt", "bot-ok\n"],
      ["/workspace/work/write-bot-txt/MEMORY.md", "# internal memory"],
      ["/workspace/work/write-bot-txt/draft.md", "# scratch draft"]
    ]);
    const makeFs = (rootPath: string): IFileSystemDriver => {
      const toKey = (p: string) => {
        const clean = p.replaceAll("\\", "/").replace(/^\/+/, "");
        return path.posix.join(rootPath.replaceAll("\\", "/"), clean);
      };
      return {
        id: "mem-fs-473",
        getRootPath: () => rootPath,
        withRootPath: (nextRoot: string) => makeFs(nextRoot),
        exists: async (p: string) => store.has(toKey(p)),
        stat: async (p: string) => {
          const key = toKey(p);
          const content = store.get(key);
          if (content === undefined) {
            const err = new Error(`ENOENT: ${key}`) as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          }
          return {
            path: p.startsWith("/") ? p : `/${p}`,
            name: path.posix.basename(key),
            isDir: false,
            size: Buffer.byteLength(content, "utf8"),
            modifiedAt: new Date().toISOString()
          };
        },
        read: async (p: string) => store.get(toKey(p)) ?? "",
        readRaw: async (p: string) => {
          const content = store.get(toKey(p));
          if (content === undefined) {
            const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          }
          const now = new Date().toISOString();
          return { content: content.split("\n"), createdAt: now, modifiedAt: now };
        },
        write: async (p: string, content: string) => {
          const norm = p.startsWith("/") ? p : `/${p}`;
          store.set(toKey(norm), content);
          return { path: norm };
        },
        edit: async () => ({ error: "unused" }),
        lsInfo: async () => [],
        globInfo: async () => [],
        grepRaw: async () => [],
        delete: async () => {}
      } as unknown as IFileSystemDriver;
    };
    const driver = {
      ...createFakeDriver(),
      fs: makeFs("/workspace")
    } as unknown as IHarnessDriver;

    // 1. 未显式申报 deliverables 也无显式 final 交付时，自动从 summary 提取磁盘存在的 bot.txt，
    //    并过滤掉 URL、不存在的文件与受排除的 MEMORY.md。
    const callToolSpy = vi.fn(
      async (_cb: SuperagentCallbackConfig, _req: SuperagentToolCallRequest) => ({ reported: true })
    );
    const toolsNoFinal = createWorkerTools({
      callback: baseCallback,
      ticketId: "tkt_473_infer",
      assignmentId: "asg_473_infer",
      sessionId: "sa-worker-tkt_473_infer",
      workDirRelative: "work/write-bot-txt",
      client: {
        callTool: callToolSpy,
        emitFact: vi.fn(async () => {})
      } as never,
      driver,
      bgJobs: new SuperagentBackgroundJobManager(),
      runSubagent: async () => "",
      onJobComplete: () => {},
      hasExplicitFinalDeliverable: () => false,
      onReportSubmitted: () => {}
    });
    const saReportInfer = toolsNoFinal.find((t) => t.name === "sa_report")!;
    await saReportInfer.invoke({
      state: "ready",
      summary:
        "已写入 `bot.txt` 并用 `cat work/write-bot-txt/bot.txt` 核对内容；参考 https://example.com/fake.txt，忽略 missing.txt 与 MEMORY.md。"
    });
    expect(callToolSpy).toHaveBeenCalledTimes(1);
    expect(callToolSpy.mock.calls[0]?.[1]).toMatchObject({
      tool: "sa_report",
      args: {
        state: "ready",
        deliverables: [{ path: "/work/write-bot-txt/bot.txt" }]
      }
    });

    // 2. 若本轮已有显式 final 交付物，则不从 summary 自动晋升中间草稿 draft.md（保护 #388 语义）
    callToolSpy.mockClear();
    const toolsWithFinal = createWorkerTools({
      callback: baseCallback,
      ticketId: "tkt_473_explicit",
      assignmentId: "asg_473_explicit",
      sessionId: "sa-worker-tkt_473_explicit",
      workDirRelative: "work/write-bot-txt",
      client: {
        callTool: callToolSpy,
        emitFact: vi.fn(async () => {})
      } as never,
      driver,
      bgJobs: new SuperagentBackgroundJobManager(),
      runSubagent: async () => "",
      onJobComplete: () => {},
      hasExplicitFinalDeliverable: () => true,
      onReportSubmitted: () => {}
    });
    const saReportExplicit = toolsWithFinal.find((t) => t.name === "sa_report")!;
    await saReportExplicit.invoke({
      state: "ready",
      summary: "已完成最终交付，过程草稿保留在 draft.md。"
    });
    expect(callToolSpy).toHaveBeenCalledTimes(1);
    expect((callToolSpy.mock.calls[0]?.[1]?.args as { deliverables?: unknown }).deliverables).toBeUndefined();

    // 3. SuperagentAgentHost 端到端：write_file 触发慢速 intermediate 回调后立即 sa_report(ready)，
    //    确保 intermediate 回调先落完再发 sa_report（且自动附带 deliverables），避免事件乱序覆盖终稿
    const sequence: string[] = [];
    let reportedArgs: Record<string, unknown> | undefined;
    const mailbox = new SteeringMailbox();
    const host = new SuperagentAgentHost({
      driver,
      mailbox,
      callbackClient: {
        callTool: async (_cb: SuperagentCallbackConfig, req: SuperagentToolCallRequest) => {
          sequence.push(`tool:${req.tool}`);
          if (req.tool === "sa_report") {
            reportedArgs = req.args;
          }
          return { reported: true };
        },
        emitFact: async (_cb: SuperagentCallbackConfig, fact: SuperagentFactEvent) => {
          if (fact.fact === "worker.file.produced") {
            await new Promise((r) => setTimeout(r, 30));
            sequence.push(`fact:${fact.fact}:${fact.file.deliveryRole ?? "intermediate"}`);
          }
        }
      } as never,
      resolveModelForSession: async () => ({
        model: new DeterministicMockChatModel({ modelName: "mock-worker" }),
        contextWindowTokens: 128_000
      }),
      buildWorkerAgent: async (input) => ({
        invoke: async () => {
          input.onFileWritten?.({
            path: "/bot.txt",
            sizeBytes: 7,
            deliveryRole: "intermediate"
          });
          const reportTool = input.extraTools.find((t) => t.name === "sa_report")!;
          await reportTool.invoke({
            state: "ready",
            summary: "已写入 work/write-bot-txt/bot.txt，内容为 bot-ok。"
          });
          return { messages: [] };
        }
      })
    });

    await host.launchWorker({
      botId: "bot_473_order",
      ticketId: "tkt_473_order",
      assignmentId: "asg_473_order",
      sessionId: "sa-worker-tkt_473_order",
      shortName: "write-bot-txt",
      title: "写入 bot.txt",
      messageId: "msg_473_order",
      text: JSON.stringify({ ticket_id: "tkt_473_order", trigger: { trigger_id: "trg_473", text: "写入 bot.txt" } }),
      callback: baseCallback
    });
    await waitUntil(() => host.getActiveCount() === 0, 5000);

    expect(sequence).toEqual([
      "fact:worker.file.produced:intermediate",
      "tool:sa_report"
    ]);
    expect(reportedArgs).toMatchObject({
      state: "ready",
      deliverables: [{ path: "/work/write-bot-txt/bot.txt" }]
    });
  });
});
