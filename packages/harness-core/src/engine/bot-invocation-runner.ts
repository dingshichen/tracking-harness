import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { tool } from "@langchain/core/tools";
import { Command, MemorySaver } from "@langchain/langgraph";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import { createAgent } from "langchain";
import { z } from "zod";
import type {
  IHarnessDriver,
  InternalBotDraftRequest,
  InternalBotDraftResponse,
  InternalBotInvokeRequest,
  InternalBotInvokeResponse,
  ReasoningEffort,
  ScheduledBotRoutineSpec
} from "@tracking-harness/protocol";
import {
  BOT_SILENT_REPLY_TOKEN,
  createCloudBotTools,
  isSilentBotReply,
  type BotDecisionInterruptPayload
} from "../middleware/bot-tools.js";
import { extractAndMergeBotMemory } from "./bot-memory-extractor.js";
import { extractTextContent } from "../utils/tokens.js";

/**
 * 云端 Bot 轻量沙箱单次调用与恢复执行器。
 * - 将 Bot 定义写入跨轮记忆中的用户说明文件，每轮加载；
 * - 将长期记忆独立持久化于记忆文件并在每轮注入；
 * - 按 `invocationId` 隔离 LangGraph `thread_id`，保证拍板短卡片挂起时不卡住该 Bot 处理其它事；
 * - 不挂载虚拟电脑或桌面浏览器工具，屏蔽中间工具步骤，支持 `NO_REPLY` 安静收尾。
 *
 * @author ding.shichen
 */

export interface BotModelResolverInput {
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  sessionId: string;
  runId: string;
  callSource: "interactive" | "routine";
}

export interface RunCloudBotInvocationDeps {
  driver: IHarnessDriver;
  resolveChatModel: (input: BotModelResolverInput) => Promise<BaseChatModel>;
}

function sanitizeBotSegment(botId: string): string {
  return botId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "default_bot";
}

function buildBotMemoryFilePath(botId: string, memoryScopeKey?: string): string {
  const safeId = sanitizeBotSegment(botId);
  if (!memoryScopeKey) {
    return `/.tracking-harness/bots/${safeId}/MEMORY.md`;
  }
  const safeScope = sanitizeBotSegment(memoryScopeKey);
  return `/.tracking-harness/bots/${safeId}/MEMORY_${safeScope}.md`;
}

async function syncAndReadBotMemoryAssets(
  driver: IHarnessDriver,
  botId: string,
  instructions: string,
  memoryContent: string,
  memoryScopeKey?: string
): Promise<{ loadedInstructions: string; loadedMemory: string; memoryPath: string }> {
  const safeId = sanitizeBotSegment(botId);
  const instructionsPath = `/.tracking-harness/bots/${safeId}/AGENTS.md`;
  const memoryPath = buildBotMemoryFilePath(botId, memoryScopeKey);

  await driver.fs.write(instructionsPath, instructions);
  await driver.fs.write(memoryPath, memoryContent);

  const [instRaw, memRaw] = await Promise.all([
    driver.fs.readRaw(instructionsPath).catch(() => ({ content: [instructions] })),
    driver.fs.readRaw(memoryPath).catch(() => ({ content: [memoryContent] }))
  ]);

  return {
    loadedInstructions: instRaw.content.join("\n").trim(),
    loadedMemory: memRaw.content.join("\n").trim(),
    memoryPath
  };
}

function createLightweightWorkspaceTools(driver: IHarnessDriver) {
  const readFileTool = tool(
    async ({ filePath }) => {
      try {
        const text = await driver.fs.read(filePath);
        return text.slice(0, 16_000);
      } catch (err) {
        return `读取失败：${err instanceof Error ? err.message : String(err)}`;
      }
    },
    {
      name: "read_file",
      description: "读取当前工作空间内的文本文件",
      schema: z.object({
        filePath: z.string().min(1)
      })
    }
  );

  const writeFileTool = tool(
    async ({ filePath, content }) => {
      const res = await driver.fs.write(filePath, content);
      if (res.error) return `写入失败：${res.error}`;
      return `已写入 ${res.path ?? filePath}`;
    },
    {
      name: "write_file",
      description: "向当前工作空间写入文本文件",
      schema: z.object({
        filePath: z.string().min(1),
        content: z.string()
      })
    }
  );

  const executeCommandTool = tool(
    async ({ command }) => {
      const res = await driver.shell.execute(command, { timeoutMs: 30_000 });
      return `exit=${res.exitCode ?? -1}\n${(res.output ?? "").trim().slice(0, 8_000)}`;
    },
    {
      name: "execute",
      description: "在轻量无桌面运行环境中执行非交互式命令",
      schema: z.object({
        command: z.string().min(1)
      })
    }
  );

  return [readFileTool, writeFileTool, executeCommandTool];
}

function buildBotSystemPrompt(params: {
  botName: string;
  sessionKind: "bot_dm" | "group";
  triggerKind: "message" | "routine_due" | "decision_resume";
  loadedInstructions: string;
  loadedMemory: string;
}): string {
  const parts = [
    "[Cloud Bot Runtime]",
    `你是「${params.botName}」。像即时通讯里的可靠搭档一样直接办事与回话，语言使用自然克制的简体中文。`,
    "不要解释自己的运行机制、不要输出「已唤醒」「正在整理记忆」或工具执行流水。",
    params.sessionKind === "group"
      ? `当前在多人与 Bot 协同的群聊中：只针对点名你或向你交代的事项简洁回复；若消息与你无关或无需补充有效结果，严格只输出 ${BOT_SILENT_REPLY_TOKEN}。`
      : "",
    params.triggerKind === "routine_due"
      ? `当前为到点例行检查或跟进唤醒：仅当有对用户有用的结果、新进展或异常需要告知时才输出简洁结论；若一切正常无需打扰用户，严格只输出 ${BOT_SILENT_REPLY_TOKEN}。`
      : "",
    "当用户在对话里口头约定「到点做某事」或「过一阵再看一眼 / 稍后跟进」时，调用 `schedule_bot_routine` 登记，并用一句简短的话答应即可，不要罗列参数或操作步骤。",
    "当遇到不可逆操作、对外发送或必须由人拍板决定时，调用 `request_bot_decision`，只写清要批准什么和关键后果。",
    params.loadedInstructions
      ? `[Cross-Turn Bot User Instructions]\n${params.loadedInstructions}`
      : "",
    params.loadedMemory
      ? `[Bot Long-Term Memory]\n${params.loadedMemory}`
      : ""
  ];

  return parts.filter(Boolean).join("\n\n");
}

function extractDecisionInterrupt(result: unknown): BotDecisionInterruptPayload | null {
  if (!result || typeof result !== "object") return null;
  const interrupts = (result as { __interrupt__?: Array<{ value?: unknown }> }).__interrupt__;
  if (!Array.isArray(interrupts) || interrupts.length === 0) return null;
  for (const item of interrupts) {
    const val = item?.value;
    if (val && typeof val === "object" && (val as { kind?: unknown }).kind === "bot_decision") {
      const payload = val as BotDecisionInterruptPayload;
      if (payload.actionSummary && payload.consequence) {
        return {
          kind: "bot_decision",
          actionSummary: String(payload.actionSummary).trim(),
          consequence: String(payload.consequence).trim()
        };
      }
    }
  }
  return null;
}

function extractLastAssistantReply(messages: BaseMessage[] | undefined): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg instanceof AIMessage || msg?.getType() === "ai") {
      const text = extractTextContent(msg.content).trim();
      if (text) return text;
    }
  }
  return "";
}

/**
 * 执行单次云端 Bot 调用或恢复已拍板的挂起调用。
 * @author ding.shichen
 */
export async function runCloudBotInvocation(
  req: InternalBotInvokeRequest,
  deps: RunCloudBotInvocationDeps
): Promise<InternalBotInvokeResponse> {
  const { loadedInstructions, loadedMemory, memoryPath } = await syncAndReadBotMemoryAssets(
    deps.driver,
    req.botId,
    req.instructions,
    req.memoryContent,
    req.memoryScopeKey
  );

  const model = await deps.resolveChatModel({
    modelId: req.modelId,
    reasoningEffort: req.reasoningEffort,
    sessionId: req.sessionId,
    runId: req.invocationId,
    callSource: req.triggerKind === "routine_due" ? "routine" : "interactive"
  });

  const collector: { scheduledRoutines: ScheduledBotRoutineSpec[] } = {
    scheduledRoutines: []
  };

  const botTools = createCloudBotTools(collector);
  const workspaceTools = createLightweightWorkspaceTools(deps.driver);
  const systemPrompt = buildBotSystemPrompt({
    botName: req.botName,
    sessionKind: req.sessionKind,
    triggerKind: req.triggerKind,
    loadedInstructions,
    loadedMemory
  });

  const checkpointer =
    (deps.driver.persistence.checkpointer as BaseCheckpointSaver | undefined) ??
    new MemorySaver();

  const agent = createAgent({
    model,
    tools: [...botTools, ...workspaceTools],
    systemPrompt,
    checkpointer
  });

  const threadConfig = {
    configurable: {
      thread_id: `bot_inv_${req.invocationId}`
    }
  };

  let stateResult: unknown;
  if (req.triggerKind === "decision_resume" && req.resumeDecision) {
    stateResult = await agent.invoke(
      new Command({ resume: req.resumeDecision }),
      threadConfig
    );
  } else {
    const historyMessages: BaseMessage[] = req.history.slice(-24).map((item) => {
      if (item.role === "user") {
        const prefix =
          req.sessionKind === "group" && item.sender?.name
            ? `[${item.sender.name}]: `
            : "";
        return new HumanMessage(`${prefix}${item.content}`);
      }
      const prefix =
        req.sessionKind === "group" && item.sender?.name
          ? `[${item.sender.name}]: `
          : "";
      return new AIMessage(`${prefix}${item.content}`);
    });

    const promptText = req.incomingText.trim();
    stateResult = await agent.invoke(
      {
        messages: [...historyMessages, new HumanMessage(promptText || "请继续处理。")]
      },
      threadConfig
    );
  }

  const decisionInterrupt = extractDecisionInterrupt(stateResult);
  if (decisionInterrupt) {
    return {
      status: "decision_requested",
      decision: {
        actionSummary: decisionInterrupt.actionSummary,
        consequence: decisionInterrupt.consequence
      },
      scheduledRoutines: collector.scheduledRoutines
    };
  }

  const outMessages = (stateResult as { messages?: BaseMessage[] } | undefined)?.messages;
  const rawReply = extractLastAssistantReply(outMessages);

  if (isSilentBotReply(rawReply) && collector.scheduledRoutines.length === 0) {
    return {
      status: "silent",
      scheduledRoutines: []
    };
  }

  const replyContent = isSilentBotReply(rawReply)
    ? "好，已记下安排。"
    : rawReply;

  let updatedMemoryContent: string | undefined;
  if (req.triggerKind === "message" && req.incomingText.trim()) {
    const mergedMemory = await extractAndMergeBotMemory({
      model,
      botName: req.botName,
      instructions: loadedInstructions,
      existingMemory: loadedMemory,
      userText: req.incomingText,
      assistantReply: replyContent
    });
    if (mergedMemory !== null && mergedMemory !== loadedMemory) {
      updatedMemoryContent = mergedMemory;
      await deps.driver.fs.write(memoryPath, mergedMemory);
    }
  }

  return {
    status: "completed",
    replyContent,
    scheduledRoutines: collector.scheduledRoutines,
    ...(updatedMemoryContent !== undefined ? { updatedMemoryContent } : {})
  };
}

function buildHeuristicBotDraft(req: InternalBotDraftRequest): InternalBotDraftResponse {
  const userLines = req.history
    .filter((m) => m.role === "user")
    .map((m) => m.content.trim())
    .filter(Boolean);

  const rawTitle = (req.sessionTitle ?? "").trim();
  let suggestedName =
    rawTitle && rawTitle !== "新对话" && rawTitle.length <= 20
      ? rawTitle.replace(/^(关于|讨论|处理)/, "").trim()
      : "";
  if (!suggestedName) {
    const firstLine = userLines[0] ?? "";
    const matchedName = firstLine.match(/(?:叫|名为|创建|做个)「?([^」\s，,。！!？?]{2,12})」?/);
    suggestedName = matchedName?.[1]?.trim() || "协作助手";
  }
  if (!suggestedName.endsWith("助手") && suggestedName.length <= 6 && suggestedName === "协作") {
    suggestedName = "协作助手";
  }

  const keyRules = userLines.slice(-4).map((line) => line.replace(/\s+/g, " ").slice(0, 120));
  const draftInstructions =
    keyRules.length > 0
      ? keyRules.join("\n")
      : "按对话中约定的职责处理日常事项，有明确进展或结果时直接同步。";

  return {
    suggestedName: suggestedName.slice(0, 32),
    draftInstructions
  };
}

/**
 * 从当前普通云端会话消息中提炼可改的 Bot 名字与职责约定短稿。
 * @author ding.shichen
 */
export async function draftCloudBotFromHistory(
  req: InternalBotDraftRequest,
  deps: {
    resolveChatModel: (modelId?: string) => Promise<BaseChatModel | null>;
  }
): Promise<InternalBotDraftResponse> {
  if (req.history.length === 0) {
    return buildHeuristicBotDraft(req);
  }

  try {
    const model = await deps.resolveChatModel(req.modelId);
    if (!model || model._llmType() === "deterministic-mock") {
      return buildHeuristicBotDraft(req);
    }

    const transcript = req.history
      .slice(-16)
      .map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.content.trim()}`)
      .join("\n");

    const res = await model.invoke([
      new HumanMessage(
        [
          "[Bot Draft Extractor]",
          "请把下面这场对话里已经说清的职责与约定收成一段可直接给用户确认修改的 Bot 定义短稿。",
          "严格按 JSON 输出：{\"suggestedName\": \"简短中文名字（2-10字）\", \"draftInstructions\": \"2到4句精炼中文职责与做事约定\"}，不要加代码块围栏或多余解释。",
          "",
          transcript
        ].join("\n")
      )
    ]);

    const raw = extractTextContent(res.content)
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();
    const parsed = JSON.parse(raw) as {
      suggestedName?: unknown;
      draftInstructions?: unknown;
    };
    if (
      typeof parsed.suggestedName === "string" &&
      parsed.suggestedName.trim() &&
      typeof parsed.draftInstructions === "string" &&
      parsed.draftInstructions.trim()
    ) {
      return {
        suggestedName: parsed.suggestedName.trim().slice(0, 80),
        draftInstructions: parsed.draftInstructions.trim()
      };
    }
  } catch {
    // 降级使用启发式提炼
  }

  return buildHeuristicBotDraft(req);
}
