import { afterEach, describe, expect, it, vi } from "vitest";
import type { BaseMessage } from "@langchain/core/messages";
import type { HarnessEventEnvelope, IEventLogStore, IHarnessDriver } from "@tracking-harness/protocol";
import { HarnessEngine } from "../index.js";
import {
  computeEffectiveSeqIntervalsDesc,
  readRecentEffectiveEventsForSideChat,
  resolveEffectiveEvents
} from "../engine/event-history.js";
import { createInMemoryDriver, enableMockProviderAndModel } from "./helpers/harness-core-helpers.js";
import * as providerFactory from "../models/provider-factory.js";

/**
 * 回归测试（#851）：
 * 验证 `session.sideChat` 通过 `readByTypes` 事件类型索引与有效区间从尾部按需读取最近 30 条主对话事件，
 * 不再调用 `readAfter` 全量读取早期工具历史，并完整保留回退排除、后台任务完成消息及图片附件恢复语义。
 *
 * @author ding.shichen
 */

afterEach(() => {
  vi.restoreAllMocks();
});

function createIndexedInMemoryDriver(binaryFiles: Map<string, Uint8Array>): {
  driver: IHarnessDriver;
  stats: { readAfterCalls: number; readByTypesCalls: number; rowsReturnedByIndex: number };
} {
  const base = createInMemoryDriver();
  const baseEvents = base.persistence.events;
  const stats = {
    readAfterCalls: 0,
    readByTypesCalls: 0,
    rowsReturnedByIndex: 0
  };
  const indexedBySession = new Map<string, HarnessEventEnvelope[]>();

  const indexedEvents: IEventLogStore = {
    append: async (sessionId, runId, event) => {
      const env = await baseEvents.append(sessionId, runId, event);
      const list = indexedBySession.get(sessionId) ?? [];
      list.push(env);
      indexedBySession.set(sessionId, list);
      return env;
    },
    readAfter: async (sessionId, afterSeq = 0) => {
      stats.readAfterCalls += 1;
      return baseEvents.readAfter(sessionId, afterSeq);
    },
    readByTypes: async (sessionId, eventTypes, options) => {
      stats.readByTypesCalls += 1;
      const typeSet = new Set(eventTypes);
      const afterSeq = options?.afterSeq ?? 0;
      const maxSeq = options?.maxSeqInclusive ?? Number.MAX_SAFE_INTEGER;
      const order = options?.order ?? "asc";
      const limit = options?.limit;
      const all = indexedBySession.get(sessionId) ?? [];
      const matched = all.filter(
        (env) => typeSet.has(env.event.type) && env.seq > afterSeq && env.seq <= maxSeq
      );
      matched.sort((a, b) => (order === "desc" ? b.seq - a.seq : a.seq - b.seq));
      const sliced = limit !== undefined ? matched.slice(0, Math.max(0, limit)) : matched;
      stats.rowsReturnedByIndex += sliced.length;
      return sliced;
    },
    subscribe: (sessionId, listener) => baseEvents.subscribe(sessionId, listener)
  };

  const driver: IHarnessDriver = {
    ...base,
    fs: {
      ...base.fs,
      readBinary: async (filePath: string) => {
        const normalized = filePath.startsWith("/") ? filePath : `/${filePath}`;
        const hit = binaryFiles.get(normalized);
        if (!hit) {
          throw new Error(`ENOENT: ${filePath}`);
        }
        return hit;
      }
    },
    persistence: {
      ...base.persistence,
      events: indexedEvents
    }
  };
  return { driver, stats };
}

describe("Issue #851: 侧边对话按事件种类与有效历史区间从尾部读取最近 30 条历史", () => {
  it("computeEffectiveSeqIntervalsDesc 精确计算嵌套与相邻回退后的存活区间", () => {
    const mkRewind = (seq: number, toSeq: number): HarnessEventEnvelope => ({
      seq,
      sessionId: "s",
      runId: "r",
      timestamp: "2026-12-30T00:00:00.000Z",
      event: { type: "session.rewound", toSeq, restoredFiles: [] }
    });

    expect(computeEffectiveSeqIntervalsDesc([])).toEqual([{ afterSeq: 0 }]);
    expect(computeEffectiveSeqIntervalsDesc([mkRewind(16, 10)])).toEqual([
      { afterSeq: 16 },
      { afterSeq: 0, maxSeqInclusive: 10 }
    ]);
    expect(computeEffectiveSeqIntervalsDesc([mkRewind(21, 18), mkRewind(16, 10)])).toEqual([
      { afterSeq: 21 },
      { afterSeq: 16, maxSeqInclusive: 18 },
      { afterSeq: 0, maxSeqInclusive: 10 }
    ]);
    expect(computeEffectiveSeqIntervalsDesc([mkRewind(21, 5), mkRewind(16, 10)])).toEqual([
      { afterSeq: 21 },
      { afterSeq: 0, maxSeqInclusive: 5 }
    ]);
    expect(computeEffectiveSeqIntervalsDesc([mkRewind(16, 10), mkRewind(10, 5)])).toEqual([
      { afterSeq: 16 },
      { afterSeq: 0, maxSeqInclusive: 5 }
    ]);
    expect(computeEffectiveSeqIntervalsDesc([mkRewind(16, 0)])).toEqual([{ afterSeq: 16 }]);
  });

  it("在 2,000 条早期工具事件后执行真实 runSideChat，不调用 readAfter 且仅传入最近 30 条有效历史（含回退、后台任务完成与图片附件）", async () => {
    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN38AAAAASUVORK5CYII=",
      "base64"
    );
    const binaryFiles = new Map<string, Uint8Array>([["/diagram.png", png1x1]]);
    const { driver, stats } = createIndexedInMemoryDriver(binaryFiles);

    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const curSettings = await engine.getSettings();
    await engine.updateSettings({
      models: curSettings.models.map((m) => ({
        ...m,
        inputModalities: ["text", "image"]
      }))
    });

    const session = await engine.createSession({ title: "SideChat Tail 851" });
    const now = "2026-12-30T00:00:00.000Z";

    // 1. 写入 2,000 条早期无关工具事件（不应在侧边对话时被读出）
    for (let i = 1; i <= 2000; i += 1) {
      await driver.persistence.events.append(session.id, "run_noise", {
        type: "tool.completed",
        toolCallId: `tc_${i}`,
        toolName: "read_file",
        result: `tool-output-${i}`,
        isError: false,
        durationMs: 2
      });
    }

    // 2. 写入早期存活主对话（含 1 条带图片附件的用户消息）
    const earlyUser = await driver.persistence.events.append(session.id, "run_early", {
      type: "message.user",
      messageId: "msg_early_img",
      content: "请看这张架构图",
      attachments: [
        {
          id: "att_img_1",
          kind: "image",
          name: "diagram.png",
          path: "/diagram.png",
          mimeType: "image/png",
          sizeBytes: png1x1.byteLength
        }
      ]
    });
    const earlyAssistant = await driver.persistence.events.append(session.id, "run_early", {
      type: "message.completed",
      messageId: "msg_early_reply",
      content: "已收到架构图"
    });

    // 3. 写入一段随后被回退撤销的历史（绝不能出现在侧边对话上下文里）
    await driver.persistence.events.append(session.id, "run_rewound", {
      type: "message.user",
      messageId: "msg_rewound_u",
      content: "SHOULD_BE_REWOUND_USER",
      attachments: []
    });
    await driver.persistence.events.append(session.id, "run_rewound", {
      type: "message.completed",
      messageId: "msg_rewound_a",
      content: "SHOULD_BE_REWOUND_ASSISTANT"
    });
    await driver.persistence.events.append(session.id, "run_rewind_op", {
      type: "session.rewound",
      toSeq: earlyAssistant.seq,
      restoredFiles: []
    });

    // 4. 写入 1 条正常完成的后台任务消息 + 2 条用户主动停止的后台任务消息
    await driver.persistence.events.append(session.id, "bg_ok", {
      type: "background_task.completed",
      stoppedByUser: false,
      task: {
        taskId: "bgt_ok_1",
        sessionId: session.id,
        kind: "shell",
        label: "build check",
        status: "completed",
        startedAt: now,
        endedAt: now,
        exitCode: 0,
        outputPreview: "build green",
        logAvailable: false
      }
    });
    for (let s = 1; s <= 2; s += 1) {
      await driver.persistence.events.append(session.id, `bg_stop_${s}`, {
        type: "background_task.completed",
        stoppedByUser: true,
        task: {
          taskId: `bgt_stopped_${s}`,
          sessionId: session.id,
          kind: "shell",
          label: `stopped task ${s}`,
          status: "stopped",
          startedAt: now,
          endedAt: now,
          logAvailable: false
        }
      });
    }

    // 5. 再写入 27 条最新主对话事件（与前面 earlyUser + earlyAssistant + bgt_ok_1 合计恰好 30 条）
    for (let i = 1; i <= 13; i += 1) {
      await driver.persistence.events.append(session.id, `run_tail_${i}`, {
        type: "message.user",
        messageId: `u_tail_${i}`,
        content: `tail user ${i}`,
        attachments: []
      });
      await driver.persistence.events.append(session.id, `run_tail_${i}`, {
        type: "message.completed",
        messageId: `a_tail_${i}`,
        content: `tail assistant ${i}`
      });
    }
    await driver.persistence.events.append(session.id, "run_tail_last", {
      type: "message.user",
      messageId: "u_tail_14",
      content: "tail user 14",
      attachments: []
    });

    // 拦截模型流以检查收到的精确上下文消息列表
    let capturedMessages: BaseMessage[] = [];
    const origCreateChatModel = providerFactory.createChatModel;
    vi.spyOn(providerFactory, "createChatModel").mockImplementation((...args) => {
      const realModel = origCreateChatModel(...args);
      return {
        ...realModel,
        stream: async (messages: BaseMessage[]) => {
          capturedMessages = messages;
          return (async function* () {
            yield { content: "side-chat-ok" };
          })();
        }
      } as unknown as ReturnType<typeof providerFactory.createChatModel>;
    });

    stats.readAfterCalls = 0;
    stats.readByTypesCalls = 0;
    stats.rowsReturnedByIndex = 0;

    const res = await engine.runSideChat({
      sessionId: session.id,
      sideChatId: "side_851",
      prompt: "总结最近进展"
    });

    expect(res.answer).toBe("side-chat-ok");
    // 严禁回退到全量 readAfter
    expect(stats.readAfterCalls).toBe(0);
    expect(stats.readByTypesCalls).toBeGreaterThan(0);
    // 索引读取的总事件数应远低于 2,000+ 全量日志
    expect(stats.rowsReturnedByIndex).toBeLessThan(60);

    // capturedMessages = [SystemMessage, ...30 main history messages, HumanMessage(prompt)]
    const mainHistory = capturedMessages.slice(1, -1);
    expect(mainHistory).toHaveLength(30);

    const serialized = JSON.stringify(mainHistory.map((m) => m.content));
    expect(serialized).not.toContain("SHOULD_BE_REWOUND_USER");
    expect(serialized).not.toContain("SHOULD_BE_REWOUND_ASSISTANT");
    expect(serialized).not.toContain("bgt_stopped_1");
    expect(serialized).not.toContain("bgt_stopped_2");
    expect(serialized).toContain("bgt_ok_1");
    expect(serialized).toContain("build green");

    // 第一条存活消息（带图片附件）恢复了 image_url 多模态块
    const firstMsgContent = mainHistory[0]?.content;
    expect(Array.isArray(firstMsgContent)).toBe(true);
    if (Array.isArray(firstMsgContent)) {
      expect(
        firstMsgContent.some(
          (part) =>
            typeof part === "object" &&
            part !== null &&
            (part as { type?: string }).type === "image_url" &&
            ((part as { image_url?: { url?: string } }).image_url?.url ?? "").startsWith(
              "data:image/png;base64,"
            )
        )
      ).toBe(true);
    }

    // 与全量 resolveEffectiveEvents 过滤结果逐条 seq 等价
    const viaTail = await readRecentEffectiveEventsForSideChat(
      driver.persistence.events,
      session.id,
      30
    );
    const allRaw = await driver.persistence.events.readAfter(session.id, 0);
    const viaFull = resolveEffectiveEvents(allRaw)
      .filter(
        (env) =>
          env.event.type === "message.user" ||
          env.event.type === "message.completed" ||
          (env.event.type === "background_task.completed" && !env.event.stoppedByUser)
      )
      .slice(-30);
    expect(viaTail.map((e) => e.seq)).toEqual(viaFull.map((e) => e.seq));
    expect(viaTail[0]?.seq).toBe(earlyUser.seq);
  });
});
