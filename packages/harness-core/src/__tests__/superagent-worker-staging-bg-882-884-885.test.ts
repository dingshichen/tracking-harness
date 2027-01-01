import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { MemorySaver } from "@langchain/langgraph";
import type { IFileSystemDriver, IHarnessDriver } from "@tracking-harness/protocol";
import { TestSandboxFsDriver as SandboxVolumeFsDriver } from "./helpers/real-sandbox-fs-helper.js";
import type {
  SuperagentCallbackConfig,
  SuperagentFactEvent
} from "@tracking-harness/superagent-core";
import { DriverSandboxBackend } from "../backends/driver-backend-adapter.js";
import { SteeringMailbox } from "../middleware/steering.js";
import {
  SuperagentAgentHost,
  WorkerAttachmentStagingError,
  type BuildWorkerAgentInput
} from "../superagent/agent-host.js";
import {
  SuperagentBackgroundJobManager,
  type BackgroundJobCompletion
} from "../superagent/background-jobs.js";

/**
 * Issues #882 / #884 / #885 回归测试：
 * - #882: 工单附件落盘失败（同名普通文件占坑、磁盘写入错误、多附件部分成功、追加消息）阻断启动/投递并抛可重试错误；
 * - #884: `bg_start(kind="subagent")` 绑定当前工单隔离目录、文件工具与 Skill，支持读取随机文件内容并支持 `bg_stop` 取消；
 * - #885: `SuperagentBackgroundJobManager` 的 `full_log_path` 返回工单相对路径 `.jobs/<id>.log`（文件工具与 Shell 均可用），
 *         日志写入失败时不返回虚假地址，保留任务原状态并单独标记日志不可用。
 *
 * @author ding.shichen
 */

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "th-worker-bg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

const baseCallback: SuperagentCallbackConfig = {
  baseUrl: "http://127.0.0.1:17721",
  token: "test-token",
  botId: "bot_test_882",
  botName: "测试助手",
  botInstructions: "测试",
  botMemory: ""
};

function createDriverWithFs(fsDriver: IFileSystemDriver, extra?: Partial<IHarnessDriver>): IHarnessDriver {
  return {
    mode: "sandbox",
    fs: fsDriver,
    shell: {
      id: "test-shell",
      execute: async (command: string, opts?: { cwd?: string; signal?: AbortSignal }) => {
        if (opts?.signal?.aborted) throw new Error("Aborted");
        if (command.startsWith("check-file ")) {
          const target = command.slice("check-file ".length).trim();
          const abs = path.resolve(opts?.cwd ?? fsDriver.getRootPath(), target);
          try {
            const content = await fs.readFile(abs, "utf8");
            return { exitCode: 0, output: `EXISTS:${content.length}`, truncated: false };
          } catch (err) {
            return {
              exitCode: 1,
              output: `MISSING:${err instanceof Error ? err.message : String(err)}`,
              truncated: false
            };
          }
        }
        return { exitCode: 0, output: `ok:${command}`, truncated: false };
      }
    },
    env: {
      getInfo: async () => ({
        hostLabel: "sandbox",
        mode: "sandbox",
        platform: process.platform,
        workspaceRoots: [fsDriver.getRootPath()],
        activeRoot: fsDriver.getRootPath(),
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
    close: async () => {},
    ...extra
  } as unknown as IHarnessDriver;
}

async function waitUntil(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("waitUntil timed out");
}

describe("#882 工单附件落盘失败阻断 Worker 启动与追加投递", () => {
  it("fails launchWorker without starting worker or emitting assignment.started when 'attachments' is a regular file", async () => {
    const sandboxRoot = await createTempDir();
    const demoDir = path.join(sandboxRoot, "work", "demo");
    await fs.mkdir(demoDir, { recursive: true });
    // 制造与暂存目录同名的普通文件，触发 ENOTDIR
    await fs.writeFile(path.join(demoDir, "attachments"), "not-a-directory", "utf8");

    const fsDriver = new SandboxVolumeFsDriver(sandboxRoot);
    const driver = createDriverWithFs(fsDriver);
    const facts: SuperagentFactEvent[] = [];
    let invoked = false;

    const host = new SuperagentAgentHost({
      driver,
      mailbox: new SteeringMailbox(),
      callbackClient: {
        callTool: async () => ({}),
        emitFact: async (_cb, ev) => {
          facts.push(ev);
        }
      },
      resolveModelForSession: async () => {
        throw new Error("unused");
      },
      buildWorkerAgent: async () => ({
        invoke: async () => {
          invoked = true;
          return { messages: [] };
        }
      })
    });

    await expect(
      host.launchWorker({
        botId: "bot_test_882",
        ticketId: "tkt_1",
        assignmentId: "asg_1",
        sessionId: "sa-worker-tkt_1",
        shortName: "demo",
        title: "Demo",
        messageId: "msg_1",
        text: "inspect /attachments/x.txt",
        attachments: [
          {
            id: "att_x",
            name: "x.txt",
            localPath: "/attachments/x.txt",
            contentBase64: Buffer.from("a", "utf8").toString("base64")
          }
        ],
        callback: baseCallback
      })
    ).rejects.toBeInstanceOf(WorkerAttachmentStagingError);

    expect(invoked).toBe(false);
    expect(facts.some((f) => f.fact === "assignment.started")).toBe(false);
    expect(await fsDriver.exists("work/demo/attachments/x.txt")).toBe(false);
  });

  it("rolls back partial writes on multi-attachment failure and blocks deliverToWorker on write error", async () => {
    const sandboxRoot = await createTempDir();
    const baseFs = new SandboxVolumeFsDriver(sandboxRoot);
    let failOnSecond = true;

    const flakyFs: IFileSystemDriver = Object.assign(
      Object.create(Object.getPrototypeOf(baseFs)),
      baseFs,
      {
        writeBinary: async (filePath: string, content: Uint8Array) => {
          if (failOnSecond && filePath.endsWith("second.txt")) {
            return { error: "ENOSPC: no space left on device" };
          }
          return baseFs.writeBinary(filePath, content);
        }
      }
    );

    const driver = createDriverWithFs(flakyFs);
    const facts: SuperagentFactEvent[] = [];
    let workerTurnCount = 0;

    const host = new SuperagentAgentHost({
      driver,
      mailbox: new SteeringMailbox(),
      callbackClient: {
        callTool: async () => ({}),
        emitFact: async (_cb, ev) => {
          facts.push(ev);
        }
      },
      resolveModelForSession: async () => {
        throw new Error("unused");
      },
      buildWorkerAgent: async () => ({
        invoke: async () => {
          workerTurnCount += 1;
          return { messages: [new AIMessage("done")] };
        }
      })
    });

    // 多附件部分成功 -> 回滚第一个文件并拒绝启动
    await expect(
      host.launchWorker({
        botId: "bot_test_882",
        ticketId: "tkt_multi",
        assignmentId: "asg_multi",
        sessionId: "sa-worker-tkt_multi",
        shortName: "multi",
        title: "Multi",
        messageId: "msg_multi",
        text: "check both",
        attachments: [
          {
            id: "att_1",
            name: "first.txt",
            localPath: "/attachments/first.txt",
            contentBase64: Buffer.from("one", "utf8").toString("base64")
          },
          {
            id: "att_2",
            name: "second.txt",
            localPath: "/attachments/second.txt",
            contentBase64: Buffer.from("two", "utf8").toString("base64")
          }
        ],
        callback: baseCallback
      })
    ).rejects.toThrow(/ENOSPC/);

    // 第一个新写文件已被回滚清理
    expect(await baseFs.exists("work/multi/attachments/first.txt")).toBe(false);
    expect(workerTurnCount).toBe(0);

    // 正常启动无附件 Worker 后，追加消息时落盘失败应阻断投递且不发 inputs.delivered
    await host.launchWorker({
      botId: "bot_test_882",
      ticketId: "tkt_multi",
      assignmentId: "asg_multi",
      sessionId: "sa-worker-tkt_multi",
      shortName: "multi",
      title: "Multi",
      messageId: "msg_init",
      text: "init",
      callback: baseCallback
    });
    await waitUntil(() => workerTurnCount === 1);

    await expect(
      host.deliverToWorker({
        botId: "bot_test_882",
        ticketId: "tkt_multi",
        assignmentId: "asg_multi",
        sessionId: "sa-worker-tkt_multi",
        messages: [{ messageId: "msg_add", inputId: "inp_add", text: "see /attachments/second.txt", mode: "steer" }],
        attachments: [
          {
            id: "att_2",
            name: "second.txt",
            localPath: "/attachments/second.txt",
            contentBase64: Buffer.from("two", "utf8").toString("base64")
          }
        ],
        callback: baseCallback
      })
    ).rejects.toBeInstanceOf(WorkerAttachmentStagingError);

    expect(facts.some((f) => f.fact === "inputs.delivered")).toBe(false);

    // 修复磁盘后重试追加消息成功，且支持沙箱直传附件 sandboxSourcePath
    failOnSecond = false;
    await baseFs.writeBinary(
      "/.tracking-harness/uploads/100_note.txt",
      Buffer.from("sandbox-dm-upload-content", "utf8")
    );
    const delivered = await host.deliverToWorker({
      botId: "bot_test_882",
      ticketId: "tkt_multi",
      assignmentId: "asg_multi",
      sessionId: "sa-worker-tkt_multi",
      messages: [{ messageId: "msg_add_ok", inputId: "inp_add_ok", text: "see both", mode: "steer" }],
      attachments: [
        {
          id: "att_2",
          name: "second.txt",
          localPath: "/attachments/second.txt",
          contentBase64: Buffer.from("two", "utf8").toString("base64")
        },
        {
          id: "att_dm",
          name: "note.txt",
          localPath: "/attachments/att_dm_note.txt",
          sandboxSourcePath: "/.tracking-harness/uploads/100_note.txt"
        }
      ],
      callback: baseCallback
    });
    expect(delivered.accepted).toBe(true);
    expect(await baseFs.read("work/multi/attachments/att_dm_note.txt")).toBe(
      "sandbox-dm-upload-content"
    );

    // 越界的 sandboxSourcePath（试图跨工单复制）必须被拒绝
    await expect(
      host.deliverToWorker({
        botId: "bot_test_882",
        ticketId: "tkt_multi",
        assignmentId: "asg_multi",
        sessionId: "sa-worker-tkt_multi",
        messages: [{ messageId: "msg_bad_src", inputId: "inp_bad_src", text: "escape", mode: "steer" }],
        attachments: [
          {
            id: "att_bad",
            name: "secret.txt",
            localPath: "/attachments/att_bad_secret.txt",
            sandboxSourcePath: "/work/other/secret.txt"
          }
        ],
        callback: baseCallback
      })
    ).rejects.toBeInstanceOf(WorkerAttachmentStagingError);

    await host.shutdownAll(500);
  });
});

describe("#884 bg_start(kind='subagent') 绑定工单文件与 Skill 并支持取消", () => {
  class SubagentToolUsingModel extends BaseChatModel {
    boundToolNames: string[] = [];
    receivedSystemPrompt = "";
    private step = 0;

    constructor(private readonly holdUntilAbort = false) {
      super({});
    }

    _llmType(): string {
      return "subagent-tool-probe";
    }

    override bindTools(tools: Array<{ name?: string; function?: { name?: string } }>) {
      this.boundToolNames = tools
        .map((t) => t.name ?? t.function?.name ?? "")
        .filter(Boolean);
      return this as never;
    }

    async _generate(
      messages: BaseMessage[],
      options?: { signal?: AbortSignal }
    ): Promise<ChatResult> {
      const sysMsg = messages.find((m) => m.getType?.() === "system");
      if (sysMsg && !this.receivedSystemPrompt) {
        this.receivedSystemPrompt =
          typeof sysMsg.content === "string" ? sysMsg.content : JSON.stringify(sysMsg.content);
      }

      if (this.holdUntilAbort) {
        await new Promise<void>((_resolve, reject) => {
          const sig = options?.signal;
          if (sig?.aborted) {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
            return;
          }
          sig?.addEventListener(
            "abort",
            () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            },
            { once: true }
          );
        });
      }

      this.step += 1;
      if (this.step === 1) {
        return {
          generations: [
            {
              text: "",
              message: new AIMessage({
                content: "",
                tool_calls: [
                  {
                    id: "sub_call_1",
                    name: "read_file",
                    args: { file_path: "/report.md" },
                    type: "tool_call"
                  },
                  {
                    id: "sub_call_2",
                    name: "read_file",
                    args: { file_path: "/skills/demo/SKILL.md" },
                    type: "tool_call"
                  }
                ]
              })
            }
          ]
        };
      }

      const toolTexts = messages
        .filter((m) => m instanceof ToolMessage || m.getType?.() === "tool")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
      return {
        generations: [
          {
            text: `SUB_RESULT:${toolTexts.join(" | ")}`,
            message: new AIMessage({ content: `SUB_RESULT:${toolTexts.join(" | ")}` })
          }
        ]
      };
    }
  }

  it("equips bg_start(kind='subagent') with current ticket filesystem tools, enabled skills, and cancellation", async () => {
    const sandboxRoot = await createTempDir();
    const demoDir = path.join(sandboxRoot, "work", "demo");
    await fs.mkdir(demoDir, { recursive: true });
    const randomToken = `rnd_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    await fs.writeFile(path.join(demoDir, "report.md"), `TOKEN=${randomToken}`, "utf8");

    const fsDriver = new SandboxVolumeFsDriver(sandboxRoot);
    const driver = createDriverWithFs(fsDriver, {
      env: {
        getEnvironmentInfo: async () => ({
          mode: "sandbox",
          hostLabel: "sandbox",
          platform: process.platform,
          workspaceRoots: [sandboxRoot],
          activeRoot: sandboxRoot,
          vncAvailable: false
        }),
        listSkills: async () => [
          {
            id: "demo",
            name: "demo",
            description: "Demo skill",
            scope: "project",
            enabled: true,
            tokensEstimate: 20,
            path: "/skills/demo/SKILL.md"
          }
        ],
        readSkillFile: async (_root: string, rel: string) =>
          rel.includes("demo") && rel.includes("SKILL.md")
            ? "---\nname: demo\ndescription: Demo skill\n---\nSKILL_MARKER_884\n"
            : null,
        listMemoryFiles: async () => []
      } as unknown as IHarnessDriver["env"]
    });

    const readModel = new SubagentToolUsingModel(false);
    const mailbox = new SteeringMailbox();
    let capturedTools: BuildWorkerAgentInput["extraTools"] = [];
    const seenMessages: string[] = [];

    const host = new SuperagentAgentHost({
      driver,
      mailbox,
      callbackClient: {
        callTool: async () => ({}),
        emitFact: async () => {}
      },
      resolveModelForSession: async () => ({
        model: readModel,
        contextWindowTokens: 128_000
      }),
      buildWorkerAgent: async (input) => {
        capturedTools = input.extraTools;
        return {
          invoke: async (payload) => {
            for (const m of payload.messages) {
              seenMessages.push(typeof m.content === "string" ? m.content : JSON.stringify(m.content));
            }
            return { messages: [new AIMessage("ack")] };
          }
        };
      }
    });

    await host.launchWorker({
      botId: "bot_test_882",
      ticketId: "tkt_bg_sub",
      assignmentId: "asg_bg_sub",
      sessionId: "sa-worker-tkt_bg_sub",
      shortName: "demo",
      title: "BG Subagent",
      messageId: "msg_bg_1",
      text: "start",
      callback: baseCallback
    });
    await waitUntil(() => capturedTools.length > 0);

    const bgStart = capturedTools.find((t) => t.name === "bg_start")!;
    const bgStop = capturedTools.find((t) => t.name === "bg_stop")!;
    const bgList = capturedTools.find((t) => t.name === "bg_list")!;

    const startRes = JSON.parse(
      String(
        await bgStart.invoke({
          kind: "subagent",
          description: "Read ticket report and skill",
          prompt: "read /report.md and /skills/demo/SKILL.md"
        })
      )
    ) as { job_id: string; status: string };
    expect(startRes.status).toBe("started");

    await waitUntil(() => seenMessages.some((m) => m.includes("background_job_completed")));

    expect(readModel.boundToolNames).toContain("read_file");
    expect(readModel.boundToolNames).toContain("ls");
    expect(readModel.boundToolNames).toContain("grep");
    expect(readModel.receivedSystemPrompt).toContain("/skills/");

    const completionMsg = seenMessages.find((m) => m.includes("background_job_completed"))!;
    const completion = JSON.parse(completionMsg) as { status: string; output: string };
    expect(completion.status).toBe("completed");
    expect(completion.output).toContain(randomToken);
    expect(completion.output).toContain("SKILL_MARKER_884");

    // 验证取消行为
    const hangingHost = new SuperagentAgentHost({
      driver,
      mailbox: new SteeringMailbox(),
      callbackClient: { callTool: async () => ({}), emitFact: async () => {} },
      resolveModelForSession: async () => ({
        model: new SubagentToolUsingModel(true),
        contextWindowTokens: 128_000
      }),
      buildWorkerAgent: async (input) => {
        capturedTools = input.extraTools;
        return { invoke: async () => ({ messages: [new AIMessage("ack")] }) };
      }
    });
    await hangingHost.launchWorker({
      botId: "bot_test_882",
      ticketId: "tkt_bg_cancel",
      assignmentId: "asg_bg_cancel",
      sessionId: "sa-worker-tkt_bg_cancel",
      shortName: "demo",
      title: "Cancel",
      messageId: "msg_bg_2",
      text: "start",
      callback: baseCallback
    });
    await waitUntil(() => capturedTools.some((t) => t.name === "bg_start"));
    const cancelStart = capturedTools.find((t) => t.name === "bg_start")!;
    const cancelStop = capturedTools.find((t) => t.name === "bg_stop")!;
    const cancelList = capturedTools.find((t) => t.name === "bg_list")!;

    const startedCancel = JSON.parse(
      String(
        await cancelStart.invoke({
          kind: "subagent",
          description: "Long task",
          prompt: "wait forever"
        })
      )
    ) as { job_id: string };
    const stopRes = JSON.parse(String(await cancelStop.invoke({ job_id: startedCancel.job_id }))) as {
      stopped: boolean;
      status: string;
    };
    expect(stopRes.stopped).toBe(true);
    expect(stopRes.status).toBe("stopped");

    const listRes = JSON.parse(String(await cancelList.invoke({}))) as {
      jobs: Array<{ jobId: string; status: string }>;
    };
    expect(listRes.jobs.find((j) => j.jobId === startedCancel.job_id)?.status).toBe("stopped");

    // 避免 unused lint
    expect(bgStop).toBeDefined();
    expect(bgList).toBeDefined();

    await host.shutdownAll(500);
    await hangingHost.shutdownAll(500);
  });
});

describe("#885 Bot 后台任务 full_log_path 工单相对路径与写入失败处理", () => {
  it("returns .jobs/<id>.log readable by both worker read_file and shell cwd, handles short output, and marks unavailable when log write fails", async () => {
    const sandboxRoot = await createTempDir();
    const okDir = path.join(sandboxRoot, "work", "ok");
    const badDir = path.join(sandboxRoot, "work", "bad");
    await fs.mkdir(okDir, { recursive: true });
    await fs.mkdir(badDir, { recursive: true });
    // 在 bad 工单根创建同名普通文件 .jobs 制造 ENOTDIR
    await fs.writeFile(path.join(badDir, ".jobs"), "conflict-file", "utf8");

    const longText = "0".repeat(6000) + "END_MARKER";
    const botRootFs = new SandboxVolumeFsDriver(sandboxRoot);
    const driver = createDriverWithFs(botRootFs, {
      shell: {
        id: "long-shell",
        execute: async (cmd: string, opts?: { cwd?: string }) => {
          if (cmd === "long-cmd") {
            return { exitCode: 0, output: longText, truncated: false };
          }
          if (cmd === "short-cmd") {
            return { exitCode: 0, output: "short-ok", truncated: false };
          }
          if (cmd.startsWith("test -f ")) {
            const rel = cmd.slice("test -f ".length).trim();
            const abs = path.resolve(opts?.cwd ?? sandboxRoot, rel);
            const content = await fs.readFile(abs, "utf8");
            return { exitCode: 0, output: content, truncated: false };
          }
          return { exitCode: 0, output: "", truncated: false };
        }
      }
    });

    const mgr = new SuperagentBackgroundJobManager();
    const completions: BackgroundJobCompletion[] = [];

    // 1. Shell 长输出 -> 返回 .jobs/<id>.log，Worker 文件工具和 Shell cwd 都可读
    mgr.startShellJob({
      sessionId: "s_ok",
      workDirRelative: "work/ok",
      workDirPath: okDir,
      command: "long-cmd",
      driver,
      onComplete: (c) => completions.push(c)
    });
    await waitUntil(() => completions.length === 1);
    const shellLong = JSON.parse(completions[0]!.messageText) as {
      status: string;
      exit_code: number;
      full_log_path?: string;
      total_chars?: number;
    };
    expect(shellLong.status).toBe("completed");
    expect(shellLong.exit_code).toBe(0);
    expect(shellLong.full_log_path).toMatch(/^\.jobs\/bg_.*\.log$/);
    expect(shellLong.total_chars).toBe(longText.length);

    const workerFs = botRootFs.withRootPath(okDir);
    const workerBackend = new DriverSandboxBackend(workerFs, driver.shell, {
      stripVirtualPrefix: "/work/ok"
    });
    const readViaTool = await workerBackend.read(shellLong.full_log_path!);
    expect(readViaTool.error).toBeUndefined();
    expect(readViaTool.content).toBe(longText);

    const readViaShell = await workerBackend.execute(`test -f ${shellLong.full_log_path!}`);
    expect(readViaShell.exitCode).toBe(0);
    expect(readViaShell.output).toBe(longText);

    // 2. Shell 短输出 -> 不生成 full_log_path 或 full_log_unavailable
    mgr.startShellJob({
      sessionId: "s_ok",
      workDirRelative: "work/ok",
      workDirPath: okDir,
      command: "short-cmd",
      driver,
      onComplete: (c) => completions.push(c)
    });
    await waitUntil(() => completions.length === 2);
    const shellShort = JSON.parse(completions[1]!.messageText) as Record<string, unknown>;
    expect(shellShort.status).toBe("completed");
    expect(shellShort.full_log_path).toBeUndefined();
    expect(shellShort.full_log_unavailable).toBeUndefined();

    // 3. Shell 长输出但 .jobs 是普通文件 -> 保留 completed & exit_code=0，不返回 full_log_path，单独标记不可用
    mgr.startShellJob({
      sessionId: "s_bad",
      workDirRelative: "work/bad",
      workDirPath: badDir,
      command: "long-cmd",
      driver,
      onComplete: (c) => completions.push(c)
    });
    await waitUntil(() => completions.length === 3);
    const shellBad = JSON.parse(completions[2]!.messageText) as Record<string, unknown>;
    expect(shellBad.status).toBe("completed");
    expect(shellBad.exit_code).toBe(0);
    expect(shellBad.full_log_path).toBeUndefined();
    expect(shellBad.full_log_unavailable).toBe(true);
    expect(typeof shellBad.full_log_error).toBe("string");
    expect(completions[2]!.job.logPath).toBeUndefined();

    // 4. Subagent 长输出成功与写入失败
    mgr.startSubagentJob({
      sessionId: "s_ok",
      workDirRelative: "work/ok",
      description: "long subagent",
      prompt: "go",
      driver,
      runSubagent: async () => longText,
      onComplete: (c) => completions.push(c)
    });
    await waitUntil(() => completions.length === 4);
    const subOk = JSON.parse(completions[3]!.messageText) as Record<string, unknown>;
    expect(subOk.status).toBe("completed");
    expect(String(subOk.full_log_path)).toMatch(/^\.jobs\/bg_.*\.log$/);

    mgr.startSubagentJob({
      sessionId: "s_bad",
      workDirRelative: "work/bad",
      description: "long subagent bad log",
      prompt: "go",
      driver,
      runSubagent: async () => longText,
      onComplete: (c) => completions.push(c)
    });
    await waitUntil(() => completions.length === 5);
    const subBad = JSON.parse(completions[4]!.messageText) as Record<string, unknown>;
    expect(subBad.status).toBe("completed");
    expect(subBad.full_log_path).toBeUndefined();
    expect(subBad.full_log_unavailable).toBe(true);
    expect(typeof subBad.full_log_error).toBe("string");
  });
});
