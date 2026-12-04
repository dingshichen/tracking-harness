import { describe, expect, it } from "vitest";
import { MemorySaver } from "@langchain/langgraph";
import type {
  HarnessEventEnvelope,
  IHarnessDriver
} from "@tracking-harness/protocol";
import {
  DeterministicMockChatModel,
  extractAndMergeBotMemory,
  extractExplicitlyAddressedBots,
  isBotStopDirective,
  routeGroupMessageToBots,
  runCloudBotInvocation
} from "../index.js";

/**
 * 云端 Bot 引擎调用、静默长期记忆提取、群聊点名路由、非阻塞拍板挂起恢复与口头例行任务单测。
 * @author ding.shichen
 */

function createInMemorySandboxDriver() {
  const files = new Map<string, string>();
  const eventsBySession = new Map<string, HarnessEventEnvelope[]>();
  const checkpointer = new MemorySaver();

  const driver: IHarnessDriver = {
    mode: "sandbox",
    fs: {
      id: "mem-fs",
      getRootPath: () => "/workspace",
      setRootPath: async () => {},
      lsInfo: async () => [],
      read: async (filePath) => files.get(filePath) ?? "",
      readRaw: async (filePath) => {
        const content = files.get(filePath);
        if (content === undefined) {
          throw new Error(`ENOENT: ${filePath}`);
        }
        return {
          content: content.split("\n"),
          createdAt: new Date().toISOString(),
          modifiedAt: new Date().toISOString()
        };
      },
      write: async (filePath, content) => {
        files.set(filePath, content);
        return { path: filePath };
      },
      edit: async (filePath, oldStr, newStr) => {
        const cur = files.get(filePath) ?? "";
        files.set(filePath, cur.replace(oldStr, newStr));
        return { path: filePath, occurrences: 1 };
      },
      globInfo: async () => [],
      grepRaw: async () => [],
      exists: async (filePath) => files.has(filePath),
      tree: async () => []
    },
    shell: {
      id: "mem-shell",
      execute: async (command) => ({
        output: `executed: ${command}`,
        exitCode: 0,
        truncated: false
      })
    },
    persistence: {
      checkpointer,
      kvStore: {
        get: async () => null,
        put: async () => {},
        delete: async () => {},
        list: async () => []
      },
      sessions: {
        create: async () => {
          throw new Error("not used");
        },
        get: async () => null,
        list: async () => [],
        update: async () => {
          throw new Error("not used");
        },
        setStatus: async () => {
          throw new Error("not used");
        },
        delete: async () => false
      },
      sessionGroups: {
        list: async () => [],
        get: async () => null,
        create: async () => {
          throw new Error("not used");
        },
        rename: async () => {
          throw new Error("not used");
        },
        update: async () => {
          throw new Error("not used");
        },
        delete: async () => false
      },
      events: {
        append: async (sessionId, runId, event) => {
          const list = eventsBySession.get(sessionId) ?? [];
          const env: HarnessEventEnvelope = {
            seq: list.length + 1,
            sessionId,
            runId,
            timestamp: new Date().toISOString(),
            event
          };
          list.push(env);
          eventsBySession.set(sessionId, list);
          return env;
        },
        readAfter: async (sessionId, afterSeq) =>
          (eventsBySession.get(sessionId) ?? []).filter((e) => e.seq > (afterSeq ?? 0)),
        truncateAfter: async () => ({ deletedCount: 0, nextSeqBase: 0 }),
        subscribe: () => () => {}
      },
      routines: {
        list: async () => [],
        get: async () => null,
        upsert: async (r) => r,
        delete: async () => false
      },
      settings: {
        get: async () => null,
        save: async (s) => s,
        listPresets: async () => [],
        savePreset: async (p) => p,
        deletePreset: async () => false
      },
      close: async () => {}
    },
    env: {
      getEnvironmentInfo: async () => ({
        hostLabel: "Cloud Sandbox",
        mode: "sandbox",
        platform: "linux-container",
        workspaceRoots: ["/workspace"],
        activeRoot: "/workspace",
        vncAvailable: false
      }),
      listSkills: async () => [],
      readSkillFile: async () => null,
      listMemoryFiles: async () => [],
      readMemoryFile: async () => null,
      writeMemoryFile: async () => {
        throw new Error("not used");
      }
    },
    close: async () => {}
  };

  return { driver, files, eventsBySession };
}

describe("group-router & cloud bot invocation runner", () => {
  it("routes group messages strictly to mentioned or clearly addressed bots without interrupting human chatter", () => {
    const bots = [
      { id: "bot_weekly", name: "周报助手", instructions: "负责汇总每周进展与周报" },
      { id: "bot_deploy", name: "发布值班", instructions: "负责线上发布检查与回滚跟进" }
    ];
    const humans = ["张三", "李四"];

    expect(
      routeGroupMessageToBots({
        content: "@发布值班 帮我看一下今晚的发布窗口",
        bots,
        humanNames: humans
      })
    ).toEqual(["bot_deploy"]);

    expect(
      routeGroupMessageToBots({
        content: "@李四 你那边接口联调完了吗？",
        bots,
        humanNames: humans
      })
    ).toEqual([]);

    expect(
      routeGroupMessageToBots({
        content: "好的收到，辛苦了！",
        bots,
        humanNames: humans
      })
    ).toEqual([]);

    expect(
      routeGroupMessageToBots({
        content: "请帮我汇总一下这周的周报进展",
        bots,
        humanNames: humans
      })
    ).toEqual(["bot_weekly"]);

    // 口头取消路由：单 Bot 群可唤醒；多 Bot 群带 activeRoutineHints 或追问上下文时准确归属；@人类仍保持静默
    expect(
      routeGroupMessageToBots({
        content: "这个到点的事先取消",
        bots: [bots[0]!],
        humanNames: humans
      })
    ).toEqual(["bot_weekly"]);

    expect(
      routeGroupMessageToBots({
        content: "每天9点检查构建那个不用跟进了",
        bots: [
          { ...bots[0]! },
          { ...bots[1]!, activeRoutineHints: ["每日 9:00 例行检查 每天早上 9 点检查构建"] }
        ],
        humanNames: humans
      })
    ).toEqual(["bot_deploy"]);

    expect(
      routeGroupMessageToBots({
        content: "第一条",
        bots,
        humanNames: humans,
        lastPromptingBotId: "bot_deploy"
      })
    ).toEqual(["bot_deploy"]);

    expect(
      routeGroupMessageToBots({
        content: "@张三 取消吧",
        bots,
        humanNames: humans,
        lastPromptingBotId: "bot_deploy"
      })
    ).toEqual([]);
  });

  it("loads bot instructions into cross-turn memory, silently extracts durable memory, and reuses it on later turns", async () => {
    const { driver, files } = createInMemorySandboxDriver();
    const model = new DeterministicMockChatModel({ disableReasoning: true });

    const turn1 = await runCloudBotInvocation(
      {
        invocationId: "inv_mem_1",
        sessionId: "sess_dm_1",
        sessionKind: "bot_dm",
        botId: "bot_1",
        botName: "纪要助手",
        instructions: "协助整理项目会议纪要。",
        memoryContent: "",
        triggerKind: "message",
        history: [],
        incomingText: "记住以后纪要一律按结论先行、待办附负责人的格式整理"
      },
      {
        driver,
        resolveChatModel: async () => model
      }
    );

    expect(turn1.status).toBe("completed");
    expect(turn1.updatedMemoryContent).toContain("结论先行");
    expect(files.get("/.tracking-harness/bots/bot_1/AGENTS.md")).toContain(
      "协助整理项目会议纪要"
    );

    const sessionEvents = await driver.persistence.events.readAfter("sess_dm_1", 0);
    expect(sessionEvents).toHaveLength(0);

    const noChange = await extractAndMergeBotMemory({
      model,
      botName: "纪要助手",
      instructions: "协助整理项目会议纪要。",
      existingMemory: turn1.updatedMemoryContent!,
      userText: "好的谢谢"
    });
    expect(noChange).toBeNull();

    const turn2 = await runCloudBotInvocation(
      {
        invocationId: "inv_mem_2",
        sessionId: "sess_dm_1",
        sessionKind: "bot_dm",
        botId: "bot_1",
        botName: "纪要助手",
        instructions: "协助整理项目会议纪要。",
        memoryContent: turn1.updatedMemoryContent!,
        triggerKind: "message",
        history: [],
        incomingText: "按之前的约定帮我整理今天的评审记录"
      },
      {
        driver,
        resolveChatModel: async () => model
      }
    );

    expect(turn2.status).toBe("completed");
    expect(turn2.replyContent).toContain("结论先行");
  });

  it("suspends only the pending decision invocation without blocking other work, then resumes cleanly", async () => {
    const { driver } = createInMemorySandboxDriver();
    const model = new DeterministicMockChatModel({ disableReasoning: true });

    const pendingRes = await runCloudBotInvocation(
      {
        invocationId: "inv_dec_a",
        sessionId: "sess_dm_2",
        sessionKind: "bot_dm",
        botId: "bot_ops",
        botName: "运维助手",
        instructions: "协助处理日常运维任务",
        memoryContent: "",
        triggerKind: "message",
        history: [],
        incomingText: "[need-decision] 清理生产缓存集群"
      },
      {
        driver,
        resolveChatModel: async () => model
      }
    );

    expect(pendingRes.status).toBe("decision_requested");
    expect(pendingRes.decision?.actionSummary).toContain("清理生产缓存集群");
    expect(pendingRes.decision?.consequence).toBeTruthy();

    const parallelRes = await runCloudBotInvocation(
      {
        invocationId: "inv_other_b",
        sessionId: "sess_dm_2",
        sessionKind: "bot_dm",
        botId: "bot_ops",
        botName: "运维助手",
        instructions: "协助处理日常运维任务",
        memoryContent: "",
        triggerKind: "message",
        history: [],
        incomingText: "顺便查一下当前网关状态"
      },
      {
        driver,
        resolveChatModel: async () => model
      }
    );
    expect(parallelRes.status).toBe("completed");
    expect(parallelRes.quickReplyContent).toContain("马上去处理");
    expect(parallelRes.replyContent).toContain("运维助手已完成任务处理");

    const resumedRes = await runCloudBotInvocation(
      {
        invocationId: "inv_dec_a",
        sessionId: "sess_dm_2",
        sessionKind: "bot_dm",
        botId: "bot_ops",
        botName: "运维助手",
        instructions: "协助处理日常运维任务",
        memoryContent: "",
        triggerKind: "decision_resume",
        history: [],
        incomingText: "",
        resumeDecision: {
          decisionId: "dec_1",
          resolution: "approved"
        }
      },
      {
        driver,
        resolveChatModel: async () => model
      }
    );
    expect(resumedRes.status).toBe("completed");
    expect(resumedRes.replyContent).toContain("同意");
  });

  it("supports silent NO_REPLY on no-op checks, verbal routine scheduling, onboarding clarification, and two-stage tool tasks", async () => {
    const { driver } = createInMemorySandboxDriver();
    const model = new DeterministicMockChatModel({ disableReasoning: true });

    const silentRes = await runCloudBotInvocation(
      {
        invocationId: "inv_silent_1",
        sessionId: "sess_dm_3",
        sessionKind: "bot_dm",
        botId: "bot_watch",
        botName: "巡检助手",
        instructions: "定时巡检异常",
        memoryContent: "",
        triggerKind: "routine_due",
        history: [],
        incomingText: "检查构建状态，无异常则保持安静"
      },
      {
        driver,
        resolveChatModel: async () => model
      }
    );
    expect(silentRes.status).toBe("silent");
    expect(silentRes.replyContent).toBeUndefined();

    const onboardingRes = await runCloudBotInvocation(
      {
        invocationId: "inv_onboard_1",
        sessionId: "sess_dm_3",
        sessionKind: "bot_dm",
        botId: "bot_watch",
        botName: "巡检助手",
        instructions: "每天帮我汇总构建和接口告警",
        memoryContent: "",
        triggerKind: "onboarding",
        history: [],
        incomingText: ""
      },
      {
        driver,
        resolveChatModel: async () => model
      }
    );
    expect(onboardingRes.status).toBe("completed");
    expect(onboardingRes.replyContent).toContain("巡检助手");
    expect(onboardingRes.replyContent).toContain("每天帮我汇总构建和接口告警");
    expect(onboardingRes.replyContent).toContain("？");

    const simpleQuickReplies: string[] = [];
    const simpleRes = await runCloudBotInvocation(
      {
        invocationId: "inv_simple_1",
        sessionId: "sess_dm_3",
        sessionKind: "bot_dm",
        botId: "bot_watch",
        botName: "巡检助手",
        instructions: "定时巡检异常",
        memoryContent: "",
        triggerKind: "message",
        history: [],
        incomingText: "好的收到，帮我简述一下你的职责"
      },
      {
        driver,
        resolveChatModel: async () => model,
        onQuickReply: (c) => {
          simpleQuickReplies.push(c);
        }
      }
    );
    expect(simpleQuickReplies).toHaveLength(0);
    expect(simpleRes.status).toBe("completed");
    expect(simpleRes.quickReplyContent).toBeUndefined();

    const taskQuickReplies: string[] = [];
    const taskActivities: string[] = [];
    const taskRes = await runCloudBotInvocation(
      {
        invocationId: "inv_task_1",
        sessionId: "sess_dm_3",
        sessionKind: "bot_dm",
        botId: "bot_watch",
        botName: "巡检助手",
        instructions: "定时巡检异常",
        memoryContent: "",
        triggerKind: "message",
        history: [],
        incomingText: "[bot-task] 查一下当前服务健康"
      },
      {
        driver,
        resolveChatModel: async () => model,
        onQuickReply: (c) => {
          taskQuickReplies.push(c);
        },
        onActivityChange: (s) => {
          taskActivities.push(s);
        }
      }
    );
    expect(taskQuickReplies).toHaveLength(1);
    expect(taskActivities).toContain("working");
    expect(taskRes.status).toBe("completed");
    expect(taskRes.quickReplyContent).toBe(taskQuickReplies[0]);
    expect(taskRes.replyContent).toContain("已完成任务处理");

    const schedQuickReplies: string[] = [];
    const schedRes = await runCloudBotInvocation(
      {
        invocationId: "inv_sched_1",
        sessionId: "sess_dm_3",
        sessionKind: "bot_dm",
        botId: "bot_watch",
        botName: "巡检助手",
        instructions: "定时巡检异常",
        memoryContent: "",
        triggerKind: "message",
        history: [],
        incomingText: "每天早上 9 点帮我看一眼错误日志"
      },
      {
        driver,
        resolveChatModel: async () => model,
        onQuickReply: (c) => {
          schedQuickReplies.push(c);
        }
      }
    );
    expect(schedQuickReplies).toHaveLength(1);
    expect(schedRes.status).toBe("completed");
    expect(schedRes.scheduledRoutines).toHaveLength(1);
    expect(schedRes.scheduledRoutines[0]?.scheduleCron).toBe("0 9 * * *");
    expect(schedRes.replyContent).toContain("记下");
  });

  it("isolates memory files inside the bot sandbox by memoryScopeKey", async () => {
    const { driver, files } = createInMemorySandboxDriver();
    const model = new DeterministicMockChatModel({ disableReasoning: true });

    const resA = await runCloudBotInvocation(
      {
        invocationId: "inv_scope_a",
        sessionId: "sess_dm_a",
        sessionKind: "bot_dm",
        botId: "bot_shared",
        botName: "协同助手",
        instructions: "协助工作",
        memoryContent: "",
        memoryScopeKey: "user_a",
        triggerKind: "message",
        history: [],
        incomingText: "记住用户 A 偏好简洁表格"
      },
      { driver, resolveChatModel: async () => model }
    );
    expect(resA.updatedMemoryContent).toContain("简洁表格");
    expect(files.get("/.tracking-harness/bots/bot_shared/MEMORY_user_a.md")).toContain("简洁表格");

    const resB = await runCloudBotInvocation(
      {
        invocationId: "inv_scope_b",
        sessionId: "sess_dm_b",
        sessionKind: "bot_dm",
        botId: "bot_shared",
        botName: "协同助手",
        instructions: "协助工作",
        memoryContent: "",
        memoryScopeKey: "user_b",
        triggerKind: "message",
        history: [],
        incomingText: "记住用户 B 偏好长段总结"
      },
      { driver, resolveChatModel: async () => model }
    );
    expect(resB.updatedMemoryContent).toContain("长段总结");
    expect(files.get("/.tracking-harness/bots/bot_shared/MEMORY_user_b.md")).toContain("长段总结");
    expect(files.get("/.tracking-harness/bots/bot_shared/MEMORY_user_a.md")).not.toContain("长段总结");
  });

  it("recognizes verbal stop directives strictly without false positives on questions or memories", () => {
    const botNames = ["发布助手", "周报助手"];
    expect(isBotStopDirective("先停一下", botNames)).toBe(true);
    expect(isBotStopDirective("这件事先别做了", botNames)).toBe(true);
    expect(isBotStopDirective("@发布助手 先别查了", botNames)).toBe(true);
    expect(isBotStopDirective("发布助手，停止当前任务", botNames)).toBe(true);
    expect(isBotStopDirective("stop", botNames)).toBe(true);

    expect(isBotStopDirective("先停一下行不行？", botNames)).toBe(false);
    expect(isBotStopDirective("记住以后不要超过三条", botNames)).toBe(false);
    expect(isBotStopDirective("帮我查一下什么时候可以停止部署", botNames)).toBe(false);
    expect(isBotStopDirective("@发布助手 帮我看看线上接口", botNames)).toBe(false);

    const addressed = extractExplicitlyAddressedBots({
      content: "@发布助手 这件事先别做了",
      bots: [
        { id: "bot_pub", name: "发布助手" },
        { id: "bot_wk", name: "周报助手" }
      ],
      humanNames: ["张三"]
    });
    expect(addressed.mentionedBotIds).toEqual(["bot_pub"]);
    expect(addressed.mentionedHumanCount).toBe(0);
  });

  it("cancels in-flight bot invocation cleanly via AbortSignal without writing files or returning results", async () => {
    const { driver, files } = createInMemorySandboxDriver();
    const model = new DeterministicMockChatModel({ disableReasoning: true });

    const preAc = new AbortController();
    preAc.abort();
    const preRes = await runCloudBotInvocation(
      {
        invocationId: "inv_pre_abort",
        sessionId: "sess_dm_abort",
        sessionKind: "bot_dm",
        botId: "bot_1",
        botName: "运维助手",
        instructions: "协助运维",
        memoryContent: "",
        triggerKind: "message",
        history: [],
        incomingText: "[bot-slow-task:2000][bot-write:/pre-aborted.txt]"
      },
      {
        driver,
        resolveChatModel: async () => model,
        signal: preAc.signal
      }
    );
    expect(preRes.status).toBe("aborted");
    expect(files.has("/pre-aborted.txt")).toBe(false);

    const ac = new AbortController();
    const runPromise = runCloudBotInvocation(
      {
        invocationId: "inv_live_abort",
        sessionId: "sess_dm_abort",
        sessionKind: "bot_dm",
        botId: "bot_1",
        botName: "运维助手",
        instructions: "协助运维",
        memoryContent: "",
        triggerKind: "message",
        history: [],
        incomingText: "[bot-slow-task:1200][bot-write:/aborted-output.txt] 记住以后不再写这个文件"
      },
      {
        driver,
        resolveChatModel: async () => model,
        signal: ac.signal
      }
    );

    setTimeout(() => ac.abort(), 120);
    const liveRes = await runPromise;
    expect(liveRes.status).toBe("aborted");
    expect(liveRes.replyContent).toBeUndefined();
    expect(liveRes.updatedMemoryContent).toBeUndefined();
    expect(liveRes.scheduledRoutines).toEqual([]);
    expect(files.has("/aborted-output.txt")).toBe(false);
  }, 15_000);

  it("cancels active verbal routines in conversation cleanly and asks a short clarifying question only when ambiguous", async () => {
    const { driver } = createInMemorySandboxDriver();
    const model = new DeterministicMockChatModel({ disableReasoning: true });

    const singleRoutine = {
      id: "rtn_single_1",
      name: "稍后跟进检查",
      prompt: "30分钟后看一眼构建",
      runAt: "2026-12-03T15:00:00.000Z",
      oneShot: true
    };
    const singleQuickReplies: string[] = [];
    const singleCancelRes = await runCloudBotInvocation(
      {
        invocationId: "inv_cancel_single",
        sessionId: "sess_dm_cancel",
        sessionKind: "bot_dm",
        botId: "bot_watch",
        botName: "巡检助手",
        instructions: "定时巡检异常",
        memoryContent: "- 始终简洁回复",
        triggerKind: "message",
        history: [],
        incomingText: "不用跟进了",
        activeRoutines: [singleRoutine]
      },
      {
        driver,
        resolveChatModel: async () => model,
        onQuickReply: (c) => {
          singleQuickReplies.push(c);
        }
      }
    );
    expect(singleQuickReplies).toHaveLength(0);
    expect(singleCancelRes.status).toBe("completed");
    expect(singleCancelRes.cancelledRoutineIds).toEqual(["rtn_single_1"]);
    expect(singleCancelRes.scheduledRoutines).toEqual([]);
    expect(singleCancelRes.updatedMemoryContent).toBeUndefined();
    expect(singleCancelRes.replyContent).toContain("已取消");

    const multiRoutines = [
      {
        id: "rtn_daily_9",
        name: "每日 9:00 例行检查",
        prompt: "每天早上 9 点看一眼错误日志",
        scheduleCron: "0 9 * * *",
        oneShot: false
      },
      {
        id: "rtn_followup_30",
        name: "稍后跟进检查",
        prompt: "30分钟后看一眼构建",
        runAt: "2026-12-03T15:00:00.000Z",
        oneShot: true
      }
    ];

    // 精准指代某一条（包含「每天早上 9 点」但表达为取消，绝不能误触发 schedule_bot_routine）
    const targetedRes = await runCloudBotInvocation(
      {
        invocationId: "inv_cancel_targeted",
        sessionId: "sess_dm_cancel",
        sessionKind: "bot_dm",
        botId: "bot_watch",
        botName: "巡检助手",
        instructions: "定时巡检异常",
        memoryContent: "",
        triggerKind: "message",
        history: [],
        incomingText: "每天早上 9 点那个检查取消吧",
        activeRoutines: multiRoutines
      },
      { driver, resolveChatModel: async () => model }
    );
    expect(targetedRes.scheduledRoutines).toEqual([]);
    expect(targetedRes.cancelledRoutineIds).toEqual(["rtn_daily_9"]);
    expect(targetedRes.replyContent).toContain("已取消");

    // 模糊取消时只短问一句确认哪一条，不猜、不列内部 ID 或 Cron
    const ambiguousQuickReplies: string[] = [];
    const ambiguousRes = await runCloudBotInvocation(
      {
        invocationId: "inv_cancel_ambiguous",
        sessionId: "sess_dm_cancel",
        sessionKind: "bot_dm",
        botId: "bot_watch",
        botName: "巡检助手",
        instructions: "定时巡检异常",
        memoryContent: "",
        triggerKind: "message",
        history: [],
        incomingText: "这个到点的事先取消",
        activeRoutines: multiRoutines
      },
      {
        driver,
        resolveChatModel: async () => model,
        onQuickReply: (c) => {
          ambiguousQuickReplies.push(c);
        }
      }
    );
    expect(ambiguousQuickReplies).toHaveLength(0);
    expect(ambiguousRes.cancelledRoutineIds).toBeUndefined();
    expect(ambiguousRes.replyContent).toContain("你想取消哪一条");
    expect(ambiguousRes.replyContent).not.toContain("rtn_daily_9");
    expect(ambiguousRes.replyContent).not.toContain("0 9 * * *");

    // 紧接着回复确认后，仅取消用户指定的这一条
    const followUpConfirmRes = await runCloudBotInvocation(
      {
        invocationId: "inv_cancel_followup_confirm",
        sessionId: "sess_dm_cancel",
        sessionKind: "bot_dm",
        botId: "bot_watch",
        botName: "巡检助手",
        instructions: "定时巡检异常",
        memoryContent: "",
        triggerKind: "message",
        history: [
          { role: "user", content: "这个到点的事先取消" },
          { role: "assistant", content: ambiguousRes.replyContent! }
        ],
        incomingText: "每天9点那个",
        activeRoutines: multiRoutines
      },
      { driver, resolveChatModel: async () => model }
    );
    expect(followUpConfirmRes.cancelledRoutineIds).toEqual(["rtn_daily_9"]);
    expect(followUpConfirmRes.replyContent).toContain("已取消");

    // 对话里没有任何待执行约定时，给一句简短中文提示
    const emptyRes = await runCloudBotInvocation(
      {
        invocationId: "inv_cancel_empty",
        sessionId: "sess_dm_cancel",
        sessionKind: "bot_dm",
        botId: "bot_watch",
        botName: "巡检助手",
        instructions: "定时巡检异常",
        memoryContent: "",
        triggerKind: "message",
        history: [],
        incomingText: "不用跟进了",
        activeRoutines: []
      },
      { driver, resolveChatModel: async () => model }
    );
    expect(emptyRes.cancelledRoutineIds).toBeUndefined();
    expect(emptyRes.replyContent).toContain("没有待执行的定时或跟进约定");
  });

  it("keeps quiet with NO_REPLY on routine_due when nothing to report, delivers useful result on routine_due without re-scheduling, and omits desktop/browser tools", async () => {
    const { driver } = createInMemorySandboxDriver();
    const model = new DeterministicMockChatModel({ modelName: "mock-echo-agent" });

    // 1. 口头约定「30分钟后巡检服务状态，无异常则保持安静」在 message 阶段应先落库 routine，不被误静音
    const scheduleSilentRes = await runCloudBotInvocation(
      {
        invocationId: "inv_schedule_silent_272",
        sessionId: "sess_dm_272",
        sessionKind: "bot_dm",
        botId: "bot_watch_272",
        botName: "巡检助手",
        instructions: "只汇报真正需要用户知道的结果，无事保持安静。",
        memoryContent: "",
        triggerKind: "message",
        history: [],
        incomingText: "30分钟后巡检服务状态，无异常则保持安静"
      },
      { driver, resolveChatModel: async () => model }
    );
    expect(scheduleSilentRes.status).toBe("completed");
    expect(scheduleSilentRes.scheduledRoutines).toHaveLength(1);
    const silentRoutineSpec = scheduleSilentRes.scheduledRoutines[0]!;

    // 2. 到点唤醒执行该 routine_due 时，因无事可报必须以 status: "silent" 安静收尾，不发任何结果也不重复调度
    const dueSilentRes = await runCloudBotInvocation(
      {
        invocationId: "inv_due_silent_272",
        sessionId: "sess_dm_272",
        sessionKind: "bot_dm",
        botId: "bot_watch_272",
        botName: "巡检助手",
        instructions: "只汇报真正需要用户知道的结果，无事保持安静。",
        memoryContent: "",
        triggerKind: "routine_due",
        history: [],
        incomingText: silentRoutineSpec.prompt
      },
      { driver, resolveChatModel: async () => model }
    );
    expect(dueSilentRes.status).toBe("silent");
    expect(dueSilentRes.replyContent).toBeUndefined();
    expect(dueSilentRes.scheduledRoutines).toEqual([]);

    // 3. 有结果可报的定时任务（如「每天早上 9 点帮我查一下版本构建结果」）在 routine_due 时必须产出结果且绝不重调度
    const scheduleResultRes = await runCloudBotInvocation(
      {
        invocationId: "inv_schedule_res_272",
        sessionId: "sess_grp_272",
        sessionKind: "group",
        botId: "bot_watch_272",
        botName: "巡检助手",
        instructions: "汇报构建与发布进展。",
        memoryContent: "",
        triggerKind: "message",
        history: [],
        incomingText: "[张三]: @巡检助手 每天早上 9 点帮我查一下版本构建结果"
      },
      { driver, resolveChatModel: async () => model }
    );
    expect(scheduleResultRes.status).toBe("completed");
    expect(scheduleResultRes.scheduledRoutines).toHaveLength(1);
    const resultRoutineSpec = scheduleResultRes.scheduledRoutines[0]!;

    const dueResultRes = await runCloudBotInvocation(
      {
        invocationId: "inv_due_result_272",
        sessionId: "sess_grp_272",
        sessionKind: "group",
        botId: "bot_watch_272",
        botName: "巡检助手",
        instructions: "汇报构建与发布进展。",
        memoryContent: "",
        triggerKind: "routine_due",
        history: [],
        incomingText: resultRoutineSpec.prompt
      },
      { driver, resolveChatModel: async () => model }
    );
    expect(dueResultRes.status).toBe("completed");
    expect(dueResultRes.scheduledRoutines).toEqual([]);
    expect(dueResultRes.replyContent).toContain("巡检助手已完成任务处理");
    expect(dueResultRes.replyContent).not.toContain("已唤醒");
    expect(dueResultRes.replyContent).not.toContain("正在整理记忆");

    // 4. 确认挂载给云端 Bot 的工具集不包含任何虚拟桌面/浏览器工具
    const boundToolNames: string[] = [];
    const inspectModel = new DeterministicMockChatModel({ modelName: "mock-echo-agent" });
    const origBind = inspectModel.bindTools.bind(inspectModel);
    inspectModel.bindTools = (tools) => {
      for (const t of tools) {
        const name = (t as { name?: string }).name;
        if (name) boundToolNames.push(name);
      }
      return origBind(tools);
    };
    await runCloudBotInvocation(
      {
        invocationId: "inv_tool_audit_272",
        sessionId: "sess_dm_272",
        sessionKind: "bot_dm",
        botId: "bot_watch_272",
        botName: "巡检助手",
        instructions: "巡检",
        memoryContent: "",
        triggerKind: "message",
        history: [],
        incomingText: "帮我查一下版本"
      },
      { driver, resolveChatModel: async () => inspectModel }
    );
    expect(boundToolNames.some((n) => n.startsWith("browser_") || n.includes("desktop"))).toBe(false);
  });

  it("collects emitted artifacts and workspace producedFiles while excluding AGENTS/MEMORY assets (#287)", async () => {
    const { driver, files } = createInMemorySandboxDriver();
    const model = new DeterministicMockChatModel({ disableReasoning: true });

    const artifactRes = await runCloudBotInvocation(
      {
        invocationId: "inv_art_287",
        sessionId: "sess_dm_287",
        sessionKind: "bot_dm",
        botId: "bot_lib_287",
        botName: "产出助手",
        instructions: "输出报表与页面",
        memoryContent: "",
        triggerKind: "message",
        history: [],
        incomingText: "[bot-artifact:html:发布看板]"
      },
      { driver, resolveChatModel: async () => model }
    );
    expect(artifactRes.status).toBe("completed");
    expect(artifactRes.artifacts).toHaveLength(1);
    expect(artifactRes.artifacts?.[0]?.title).toBe("发布看板");
    expect(artifactRes.artifacts?.[0]?.kind).toBe("html");
    expect(artifactRes.producedFiles).toBeUndefined();

    const writeRes = await runCloudBotInvocation(
      {
        invocationId: "inv_write_287",
        sessionId: "sess_dm_287",
        sessionKind: "bot_dm",
        botId: "bot_lib_287",
        botName: "产出助手",
        instructions: "输出报表与页面",
        memoryContent: "",
        triggerKind: "message",
        history: [],
        incomingText: "[bot-write:/reports/weekly.md]"
      },
      { driver, resolveChatModel: async () => model }
    );
    expect(writeRes.status).toBe("completed");
    expect(files.has("/reports/weekly.md")).toBe(true);
    expect(writeRes.producedFiles).toHaveLength(1);
    expect(writeRes.producedFiles?.[0]).toMatchObject({
      path: "/reports/weekly.md",
      name: "weekly.md",
      category: "page",
      botId: "bot_lib_287"
    });
    expect(
      writeRes.producedFiles?.some(
        (f) => f.path.includes("AGENTS.md") || f.path.includes("MEMORY")
      )
    ).toBe(false);
  });
});
