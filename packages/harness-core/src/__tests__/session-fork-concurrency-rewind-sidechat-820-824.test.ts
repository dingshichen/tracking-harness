import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySaver } from "@langchain/langgraph";
import type { HarnessSettings, IHarnessDriver } from "@tracking-harness/protocol";
import { HarnessEngine } from "../index.js";
import {
  createInMemoryDriver,
  enableMockProviderAndModel,
  waitForStatus
} from "./helpers/harness-core-helpers.js";

let sseCompletionSeq = 0;

function createSseToolCallResponse(
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
): Response {
  const completionId = `chatcmpl-tool-${++sseCompletionSeq}`;
  const chunks = [
    `data: ${JSON.stringify({
      id: completionId,
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: toolCalls.map((tc, index) => ({
              index,
              id: tc.id,
              type: "function",
              function: {
                name: tc.name,
                arguments: JSON.stringify(tc.arguments)
              }
            }))
          },
          finish_reason: null
        }
      ]
    })}\n\n`,
    `data: ${JSON.stringify({
      id: completionId,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 12, completion_tokens: 10, total_tokens: 22 }
    })}\n\n`,
    "data: [DONE]\n\n"
  ];
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" }
  });
}

function createSseChatResponse(content: string): Response {
  const completionId = `chatcmpl-text-${++sseCompletionSeq}`;
  const chunks = [
    `data: ${JSON.stringify({
      id: completionId,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }]
    })}\n\n`,
    `data: ${JSON.stringify({
      id: completionId,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }
    })}\n\n`,
    "data: [DONE]\n\n"
  ];
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" }
  });
}

function makeOpenAiProviderSettings(modelId = "prov-openai::gpt-5-mini"): Partial<HarnessSettings> {
  return {
    activeModelId: modelId,
    providers: [
      {
        id: "prov-openai",
        name: "Mock OpenAI Upstream",
        type: "openai",
        enabled: true,
        baseUrl: "http://127.0.0.1:19999/v1",
        apiKey: "sk-test-local"
      }
    ],
    models: [
      {
        id: modelId,
        providerId: "prov-openai",
        provider: "openai",
        model: "gpt-5-mini",
        label: "GPT-5 Mini Reasoning",
        enabled: true,
        supportsReasoning: true,
        reasoningEffort: "high",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4096,
        temperature: 0.2,
        fallbackModels: []
      }
    ]
  };
}

describe("Issues #820-#824: 分叉配置、变更互斥、文件还原冲突与侧边对话上下文/排空", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("#820 分叉无项目会话时保留 reasoningEffort、isScratchWorkspace 并分配隔离临时目录", async () => {
    const scratchBase = await fs.mkdtemp(path.join(os.tmpdir(), "th-issue-820-"));
    tempDirs.push(scratchBase);

    const baseDriver = createInMemoryDriver();
    const driver: IHarnessDriver = {
      ...baseDriver,
      env: {
        ...baseDriver.env,
        getSessionScratchDir: async (sessionId: string) => {
          const dir = path.join(scratchBase, sessionId);
          await fs.mkdir(dir, { recursive: true });
          return dir;
        },
        deleteSessionScratchDir: async (sessionId: string) => {
          await fs.rm(path.join(scratchBase, sessionId), { recursive: true, force: true });
          return true;
        }
      }
    };

    const engine = new HarnessEngine({ driver });
    await engine.updateSettings(makeOpenAiProviderSettings());

    const source = await engine.createSession({
      title: "无项目推理测试",
      projectId: null,
      modelId: "prov-openai::gpt-5-mini",
      reasoningEffort: "off"
    });
    expect(source.isScratchWorkspace).toBe(true);
    expect(source.reasoningEffort).toBe("off");
    expect(source.workspaceRoot).toBe(path.join(scratchBase, source.id));

    // 在源会话临时目录写入文件，验证分支拿到初始拷贝且后续写入彼此隔离
    await fs.writeFile(path.join(source.workspaceRoot, "note.txt"), "source-initial", "utf8");

    const forked = await engine.forkSession({
      sessionId: source.id,
      title: "无项目分支"
    });

    expect(forked.session.modelId).toBe(source.modelId);
    expect(forked.session.reasoningEffort).toBe("off");
    expect(forked.session.isScratchWorkspace).toBe(true);
    expect(forked.session.workspaceRoot).toBe(path.join(scratchBase, forked.session.id));
    expect(forked.session.workspaceRoot).not.toBe(source.workspaceRoot);

    // 校验分支目录已保留初始文件，且在分支目录写入不会影响源会话目录
    expect(await fs.readFile(path.join(forked.session.workspaceRoot, "note.txt"), "utf8")).toBe(
      "source-initial"
    );
    await fs.writeFile(path.join(forked.session.workspaceRoot, "note.txt"), "fork-mutated", "utf8");
    await fs.writeFile(path.join(forked.session.workspaceRoot, "fork-only.txt"), "branch", "utf8");

    expect(await fs.readFile(path.join(source.workspaceRoot, "note.txt"), "utf8")).toBe(
      "source-initial"
    );
    await expect(fs.stat(path.join(source.workspaceRoot, "fork-only.txt"))).rejects.toThrow();

    // 当驱动不支持 getSessionScratchDir 时，共享原目录但仍保留 isScratchWorkspace 与 reasoningEffort
    const sharedDriver = createInMemoryDriver();
    const sharedEngine = new HarnessEngine({ driver: sharedDriver });
    await sharedEngine.updateSettings(makeOpenAiProviderSettings());
    const sharedSource = await sharedEngine.createSession({
      projectId: null,
      modelId: "prov-openai::gpt-5-mini",
      reasoningEffort: "off"
    });
    const sharedForked = await sharedEngine.forkSession({ sessionId: sharedSource.id });
    expect(sharedForked.session.workspaceRoot).toBe(sharedSource.workspaceRoot);
    expect(sharedForked.session.isScratchWorkspace).toBe(true);
    expect(sharedForked.session.reasoningEffort).toBe("off");
  });

  it("#821 并发 regenerate / editAndResend / rewind 在读取历史前原子互斥，仅允许单个请求进入", async () => {
    const checkpointer = new MemorySaver();
    const baseDriver = createInMemoryDriver();

    let pauseReads = false;
    const readWaiters: Array<() => void> = [];
    let readEnteredCount = 0;

    const driver: IHarnessDriver = {
      ...baseDriver,
      persistence: {
        ...baseDriver.persistence,
        checkpointer,
        events: {
          ...baseDriver.persistence.events,
          readAfter: async (sessionId, afterSeq) => {
            if (pauseReads) {
              readEnteredCount += 1;
              await new Promise<void>((resolve) => {
                readWaiters.push(resolve);
              });
            }
            return baseDriver.persistence.events.readAfter(sessionId, afterSeq);
          }
        }
      }
    };

    const releasePausedReads = () => {
      pauseReads = false;
      while (readWaiters.length > 0) {
        readWaiters.shift()?.();
      }
    };

    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const session = await engine.createSession({ title: "Concurrent Mutation Guard #821" });
    await engine.sendMessage({ sessionId: session.id, content: "first turn prompt" });
    await waitForStatus(engine, session.id, "idle");

    const detail1 = await engine.getSessionDetail(session.id);
    const cp1 = detail1.checkpoints![0]!;
    const userMsgId = cp1.userMessageId!;
    const assistantMsgId = cp1.assistantMessageId!;

    // 1. 同一会话并发两次 regenerateMessage：第一个暂停在 readAfter 时，第二个必须被立即拒绝
    pauseReads = true;
    readEnteredCount = 0;
    const regenA = engine.regenerateMessage({
      sessionId: session.id,
      messageId: assistantMsgId,
      userMessageId: userMsgId
    });
    const regenB = engine.regenerateMessage({
      sessionId: session.id,
      messageId: assistantMsgId,
      userMessageId: userMsgId
    });

    const regenBResult = await regenB.then(
      (v) => ({ ok: true as const, value: v }),
      (e) => ({ ok: false as const, error: e })
    );
    expect(regenBResult.ok).toBe(false);
    expect(String((regenBResult as { error: unknown }).error)).toMatch(/当前回合仍在运行/);
    expect(readEnteredCount).toBeLessThanOrEqual(1);

    releasePausedReads();
    const regenAResult = await regenA;
    expect(regenAResult.accepted).toBe(true);
    expect(regenAResult.runId).toBeTruthy();
    await waitForStatus(engine, session.id, "idle");

    // 2. regenerateMessage 与 editAndResendMessage 并发：仅允许一个进入
    const detail2 = await engine.getSessionDetail(session.id);
    const cp2 = detail2.checkpoints![0]!;
    pauseReads = true;
    readEnteredCount = 0;

    const pRegen = engine.regenerateMessage({
      sessionId: session.id,
      messageId: cp2.assistantMessageId!,
      userMessageId: cp2.userMessageId!
    });
    const pEdit = engine.editAndResendMessage({
      sessionId: session.id,
      messageId: cp2.userMessageId!,
      content: "concurrent edited prompt"
    });

    const editOutcome = await pEdit.then(
      (v) => ({ ok: true as const, value: v }),
      (e) => ({ ok: false as const, error: e })
    );
    expect(editOutcome.ok).toBe(false);
    expect(String((editOutcome as { error: unknown }).error)).toMatch(/当前回合仍在运行/);

    releasePausedReads();
    expect((await pRegen).accepted).toBe(true);
    await waitForStatus(engine, session.id, "idle");

    // 3. rewindSession 与 regenerateMessage / editAndResendMessage 并发：回退持锁期间拒绝其他变更
    const detail3 = await engine.getSessionDetail(session.id);
    const cp3 = detail3.checkpoints![0]!;
    pauseReads = true;
    readEnteredCount = 0;

    const pRewind = engine.rewindSession({
      sessionId: session.id,
      beforeMessageId: cp3.userMessageId!,
      restoreFiles: false
    });
    const pRegenDuringRewind = engine.regenerateMessage({
      sessionId: session.id,
      messageId: cp3.assistantMessageId!,
      userMessageId: cp3.userMessageId!
    });
    const pEditDuringRewind = engine.editAndResendMessage({
      sessionId: session.id,
      messageId: cp3.userMessageId!,
      content: "edit during rewind"
    });

    await expect(pRegenDuringRewind).rejects.toThrow(/当前回合仍在运行/);
    await expect(pEditDuringRewind).rejects.toThrow(/当前回合仍在运行/);

    releasePausedReads();
    const rewindRes = await pRewind;
    expect(rewindRes.rewound).toBe(true);

    // 互斥锁释放后，后续发送可正常执行
    const nextSend = await engine.sendMessage({
      sessionId: session.id,
      content: "post-rewind clean turn"
    });
    expect(nextSend.accepted).toBe(true);
    await waitForStatus(engine, session.id, "idle");
  });

  it("#822 还原文件前校验当前磁盘内容：外部编辑过的文件（普通修改与新建文件）均保留并报告冲突", async () => {
    const driver = createInMemoryDriver();
    await driver.fs.write("/edited-conflict.txt", "original");
    await driver.fs.write("/clean-edit.txt", "clean-before");
    await driver.fs.write("/deleted-outside.txt", "before-delete");

    // 通过受控 OpenAI SSE 工具调用流真实触发 read_file -> edit_file 与 write_file，经 DiffTrackerMiddleware 落库 diff.recorded
    let toolSeq = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role?: string; content?: unknown; name?: string }>;
      };
      const msgs = body.messages ?? [];
      let lastUserIdx = -1;
      let lastUserText = "";
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        if (msgs[i]?.role === "user") {
          lastUserIdx = i;
          lastUserText =
            typeof msgs[i]!.content === "string"
              ? (msgs[i]!.content as string)
              : JSON.stringify(msgs[i]!.content);
          break;
        }
      }
      const turnToolMessages = msgs.slice(lastUserIdx + 1).filter((m) => m.role === "tool");

      const editTasks: Record<string, { file: string; oldStr: string; newStr: string }> = {
        "edit /edited-conflict.txt": {
          file: "/edited-conflict.txt",
          oldStr: "original",
          newStr: "agent edit"
        },
        "edit /clean-edit.txt": {
          file: "/clean-edit.txt",
          oldStr: "clean-before",
          newStr: "agent clean edit"
        },
        "edit /deleted-outside.txt": {
          file: "/deleted-outside.txt",
          oldStr: "before-delete",
          newStr: "agent touched"
        }
      };
      const writeTasks: Record<string, { file: string; content: string }> = {
        "create /created-conflict.txt": {
          file: "/created-conflict.txt",
          content: "agent created"
        },
        "create /clean-created.txt": {
          file: "/clean-created.txt",
          content: "agent clean created"
        }
      };

      const editTask = editTasks[lastUserText];
      if (editTask) {
        if (turnToolMessages.length === 0) {
          toolSeq += 1;
          return createSseToolCallResponse([
            { id: `call_read_${toolSeq}`, name: "read_file", arguments: { file_path: editTask.file } }
          ]);
        }
        if (turnToolMessages.length === 1) {
          toolSeq += 1;
          return createSseToolCallResponse([
            {
              id: `call_edit_${toolSeq}`,
              name: "edit_file",
              arguments: {
                file_path: editTask.file,
                old_string: editTask.oldStr,
                new_string: editTask.newStr
              }
            }
          ]);
        }
        return createSseChatResponse(`已更新 ${editTask.file}`);
      }

      const writeTask = writeTasks[lastUserText];
      if (writeTask) {
        if (turnToolMessages.length === 0) {
          toolSeq += 1;
          return createSseToolCallResponse([
            {
              id: `call_write_${toolSeq}`,
              name: "write_file",
              arguments: {
                file_path: writeTask.file,
                content: writeTask.content
              }
            }
          ]);
        }
        return createSseChatResponse(`已新建 ${writeTask.file}`);
      }

      return createSseChatResponse("done");
    };

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl }
    });
    await engine.updateSettings(makeOpenAiProviderSettings());

    const session = await engine.createSession({
      title: "Rewind Conflict Guard #822",
      permissionMode: "accept_edits"
    });

    await engine.sendMessage({ sessionId: session.id, content: "edit /edited-conflict.txt" });
    await waitForStatus(engine, session.id, "idle");
    const afterTurn1 = await engine.getSessionDetail(session.id);
    const turn1UserMsgId = afterTurn1.checkpoints![0]!.userMessageId!;
    expect(await driver.fs.read("/edited-conflict.txt")).toBe("agent edit");

    await engine.sendMessage({ sessionId: session.id, content: "create /created-conflict.txt" });
    await waitForStatus(engine, session.id, "idle");
    expect(await driver.fs.read("/created-conflict.txt")).toBe("agent created");

    await engine.sendMessage({ sessionId: session.id, content: "edit /clean-edit.txt" });
    await waitForStatus(engine, session.id, "idle");
    expect(await driver.fs.read("/clean-edit.txt")).toBe("agent clean edit");

    await engine.sendMessage({ sessionId: session.id, content: "create /clean-created.txt" });
    await waitForStatus(engine, session.id, "idle");
    expect(await driver.fs.read("/clean-created.txt")).toBe("agent clean created");

    await engine.sendMessage({ sessionId: session.id, content: "edit /deleted-outside.txt" });
    await waitForStatus(engine, session.id, "idle");
    expect(await driver.fs.read("/deleted-outside.txt")).toBe("agent touched");

    // 确认全部 diff.recorded 已落库
    const rawEvents = await driver.persistence.events.readAfter(session.id, 0);
    const recordedPaths = rawEvents
      .filter((e) => e.event.type === "diff.recorded")
      .map((e) => (e.event.type === "diff.recorded" ? e.event.diff.filePath : ""));
    expect(recordedPaths).toContain("/edited-conflict.txt");
    expect(recordedPaths).toContain("/created-conflict.txt");
    expect(recordedPaths).toContain("/clean-edit.txt");
    expect(recordedPaths).toContain("/clean-created.txt");
    expect(recordedPaths).toContain("/deleted-outside.txt");

    // 模拟用户在编辑器中于 Harness 外部保存了后续修改与删除
    await driver.fs.write("/edited-conflict.txt", "new edit made outside Harness");
    await driver.fs.write("/created-conflict.txt", "user extended new file outside Harness");
    await driver.fs.delete!("/deleted-outside.txt");

    // 回退到第 1 回合用户消息之前并开启 restoreFiles
    const rewindRes = await engine.rewindSession({
      sessionId: session.id,
      beforeMessageId: turn1UserMsgId,
      restoreFiles: true
    });

    expect(rewindRes.rewound).toBe(true);

    // 外部修改过的普通文件：保留外部内容，不进入 restoredFiles，进入 failedFiles
    expect(await driver.fs.read("/edited-conflict.txt")).toBe("new edit made outside Harness");
    expect(rewindRes.restoredFiles).not.toContain("/edited-conflict.txt");
    expect(rewindRes.failedFiles.some((f) => f.filePath === "/edited-conflict.txt")).toBe(true);

    // 外部修改过的新建文件：保留文件与内容（不被删除），不进入 restoredFiles，进入 failedFiles
    expect(await driver.fs.exists("/created-conflict.txt")).toBe(true);
    expect(await driver.fs.read("/created-conflict.txt")).toBe(
      "user extended new file outside Harness"
    );
    expect(rewindRes.restoredFiles).not.toContain("/created-conflict.txt");
    expect(rewindRes.failedFiles.some((f) => f.filePath === "/created-conflict.txt")).toBe(true);

    // 外部删除的既有文件：不凭空复活，进入 failedFiles
    expect(await driver.fs.exists("/deleted-outside.txt")).toBe(false);
    expect(rewindRes.restoredFiles).not.toContain("/deleted-outside.txt");
    expect(rewindRes.failedFiles.some((f) => f.filePath === "/deleted-outside.txt")).toBe(true);

    // 未被外部改动的文件：照常还原和删除
    expect(await driver.fs.read("/clean-edit.txt")).toBe("clean-before");
    expect(rewindRes.restoredFiles).toContain("/clean-edit.txt");
    expect(await driver.fs.exists("/clean-created.txt")).toBe(false);
    expect(rewindRes.restoredFiles).toContain("/clean-created.txt");
  });

  it("#823 侧边对话追问时携带上一轮侧边问答历史，且保持主线程消息隔离", async () => {
    const capturedBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    let callIdx = 0;

    const fetchImpl: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      capturedBodies.push(parsed);
      callIdx += 1;
      if (callIdx === 1) {
        return createSseChatResponse("主会话已确认项目代号 Atlas。");
      }
      if (callIdx === 2) {
        return createSseChatResponse("这轮侧边回答中的名称是 Zephyr-9000。");
      }
      return createSseChatResponse("上一条回答中的名称是 Zephyr-9000。");
    };

    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl }
    });
    await engine.updateSettings(makeOpenAiProviderSettings());

    const session = await engine.createSession({ title: "Side Chat Multi-turn #823" });
    await engine.sendMessage({ sessionId: session.id, content: "主会话上下文：项目 Atlas" });
    await waitForStatus(engine, session.id, "idle");

    // 侧边第 1 问
    const firstSide = await engine.runSideChat({
      sessionId: session.id,
      sideChatId: "side_1",
      prompt: "请给出一个可识别的名称"
    });
    expect(firstSide.answer).toContain("Zephyr-9000");

    // 侧边第 2 问（携带上一轮侧边问答历史）
    const secondSide = await engine.runSideChat({
      sessionId: session.id,
      sideChatId: "side_2",
      prompt: "重复你上一条回答中的名称",
      history: [
        { role: "user", content: "请给出一个可识别的名称" },
        { role: "assistant", content: firstSide.answer }
      ]
    });
    expect(secondSide.answer).toContain("Zephyr-9000");

    // 检查第二次侧边模型请求包含：主会话历史 + 上一轮侧边问题 + 上一轮侧边答案 + 本轮追问
    expect(capturedBodies).toHaveLength(3);
    const secondSideMsgs = capturedBodies[2]!.messages.map((m) => ({
      role: m.role,
      text: typeof m.content === "string" ? m.content : JSON.stringify(m.content)
    }));
    const mainIdx = secondSideMsgs.findIndex(
      (m) => m.role === "user" && m.text.includes("主会话上下文：项目 Atlas")
    );
    const sideQ1Idx = secondSideMsgs.findIndex(
      (m) => m.role === "user" && m.text.includes("请给出一个可识别的名称")
    );
    const sideA1Idx = secondSideMsgs.findIndex(
      (m) => m.role === "assistant" && m.text.includes("Zephyr-9000")
    );
    const sideQ2Idx = secondSideMsgs.findIndex(
      (m) => m.role === "user" && m.text.includes("重复你上一条回答中的名称")
    );

    expect(mainIdx).toBeGreaterThanOrEqual(0);
    expect(sideQ1Idx).toBeGreaterThan(mainIdx);
    expect(sideA1Idx).toBeGreaterThan(sideQ1Idx);
    expect(sideQ2Idx).toBeGreaterThan(sideA1Idx);

    // 侧边消息不会污染主会话事件中的 message.user / message.completed
    const detail = await engine.getSessionDetail(session.id);
    const mainMessages = detail.events.filter(
      (e) => e.event.type === "message.user" || e.event.type === "message.completed"
    );
    expect(mainMessages.every((e) => !JSON.stringify(e.event).includes("Zephyr-9000"))).toBe(true);
  });

  it("#824 侧边模型请求在途期间计入活动统计并阻塞 waitForIdle，在完成、失败与取消后均正确归零", async () => {
    const upstreamControl: {
      release: (() => void) | null;
      onEntered: (() => void) | null;
      failNext: boolean;
    } = {
      release: null,
      onEntered: null,
      failNext: false
    };

    const fetchImpl: typeof fetch = async (_url, init) => {
      upstreamControl.onEntered?.();
      if (upstreamControl.failNext) {
        return new Response(JSON.stringify({ error: { message: "bad request" } }), {
          status: 400,
          headers: { "content-type": "application/json" }
        });
      }
      await new Promise<void>((resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
          return;
        }
        const onAbort = () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        upstreamControl.release = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
      });
      return createSseChatResponse("侧边异步回答完成");
    };

    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl }
    });
    await engine.updateSettings(makeOpenAiProviderSettings());
    const session = await engine.createSession({ title: "Side Chat In-Flight #824" });

    // 1. 正常执行在途期间必须报告忙碌并阻塞 waitForIdle
    const enteredPromise = new Promise<void>((resolve) => {
      upstreamControl.onEntered = resolve;
    });
    const sidePromise = engine.runSideChat({
      sessionId: session.id,
      sideChatId: "side_inflight_1",
      prompt: "slow side question"
    });
    await enteredPromise;

    const snapBusy = engine.getActivitySnapshot();
    expect(snapBusy.busy).toBe(true);
    expect(snapBusy.activeRuns).toBe(1);
    expect(snapBusy.activeSideChats).toBe(1);
    expect(snapBusy.busyReasons).toContain("side_chat");
    expect(engine.hasInFlightExecution()).toBe(true);
    expect(await engine.waitForIdle(20)).toBe(false);

    // 释放模拟上游，确认原侧边请求正常返回答案且排空恢复空闲
    upstreamControl.release?.();
    const sideRes = await sidePromise;
    expect(sideRes.answer).toBe("侧边异步回答完成");

    const snapIdle = engine.getActivitySnapshot();
    expect(snapIdle.busy).toBe(false);
    expect(snapIdle.activeRuns).toBe(0);
    expect(snapIdle.activeSideChats).toBe(0);
    expect(await engine.waitForIdle(20)).toBe(true);

    // 2. 失败路径释放计数
    upstreamControl.failNext = true;
    await expect(
      engine.runSideChat({
        sessionId: session.id,
        sideChatId: "side_fail_1",
        prompt: "fail side question"
      })
    ).rejects.toThrow();
    upstreamControl.failNext = false;
    expect(engine.getActivitySnapshot().busy).toBe(false);
    expect(engine.getActivitySnapshot().activeSideChats).toBe(0);
    expect(await engine.waitForIdle(20)).toBe(true);

    // 3. 取消路径释放计数
    const abortController = new AbortController();
    const enteredCancel = new Promise<void>((resolve) => {
      upstreamControl.onEntered = resolve;
    });
    const cancelPromise = engine.runSideChat({
      sessionId: session.id,
      sideChatId: "side_cancel_1",
      prompt: "cancel side question",
      signal: abortController.signal
    });
    await enteredCancel;
    expect(engine.getActivitySnapshot().activeSideChats).toBe(1);
    abortController.abort();
    await expect(cancelPromise).rejects.toThrow();
    expect(engine.getActivitySnapshot().busy).toBe(false);
    expect(engine.getActivitySnapshot().activeSideChats).toBe(0);
    expect(await engine.waitForIdle(20)).toBe(true);
  });
});
