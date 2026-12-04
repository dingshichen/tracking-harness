import crypto from "node:crypto";
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { tool } from "@langchain/core/tools";
import { Command, MemorySaver } from "@langchain/langgraph";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import { createAgent } from "langchain";
import { z } from "zod";
import {
  classifyLibraryCategoryFromPath,
  inferMimeTypeFromFilename,
  isExcludedLibraryFilePath,
  normalizeLibraryFilePath,
  type ActiveBotRoutineSummary,
  type ArtifactRecord,
  type IHarnessDriver,
  type InternalBotInvokeRequest,
  type InternalBotInvokeResponse,
  type ReasoningEffort,
  type ScheduledBotRoutineSpec,
  type SessionLibraryFileRecord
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
 * - 创建 Bot 后首次建联（`onboarding`）根据定义主动向用户澄清具体工作细节；
 * - 对话消息（`message`）先分流简单对话与需要工具的任务：简单对话直接回复，工具任务先快速回话再执行至完成；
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
  onQuickReply?: (content: string) => Promise<void> | void;
  onActivityChange?: (state: "thinking" | "working") => Promise<void> | void;
  signal?: AbortSignal;
}

export function createAbortError(message = "Aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  if (e.name === "AbortError" || e.code === "ABORT_ERR" || e.code === "ERR_ABORTED") {
    return true;
  }
  if (typeof e.message === "string") {
    const lower = e.message.toLowerCase();
    return lower === "aborted" || lower.includes("abort") || lower.includes("cancelled");
  }
  return false;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

type BotTriageDecision =
  | { mode: "silent" }
  | { mode: "direct_reply"; reply: string }
  | { mode: "tool_task"; quickReply: string }
  | { mode: "instant_tool" };

const DEFAULT_TOOL_TASK_QUICK_REPLY = "好的，我马上去处理，稍等一下。";

function formatActiveRoutinesSection(activeRoutines?: ActiveBotRoutineSummary[]): string {
  if (!activeRoutines || activeRoutines.length === 0) return "";
  const lines = activeRoutines.map((r) => {
    const schedule = r.scheduleCron
      ? `cron(${r.scheduleCron})`
      : r.runAt
        ? `one_shot(${r.runAt})`
        : r.oneShot
          ? "one_shot"
          : "scheduled";
    const promptPreview = r.prompt.replace(/\s+/g, " ").trim().slice(0, 120);
    return `- id=${r.id} | name=${r.name} | schedule=${schedule} | prompt=${promptPreview}`;
  });
  return `[Active Conversation Routines]\n${lines.join("\n")}`;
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

function createLightweightWorkspaceTools(
  driver: IHarnessDriver,
  botId: string,
  collector: {
    artifacts: ArtifactRecord[];
    producedFiles: Map<string, SessionLibraryFileRecord>;
    artifactVersions: Map<string, number>;
  },
  signal?: AbortSignal
) {
  const readFileTool = tool(
    async ({ filePath }) => {
      throwIfAborted(signal);
      try {
        const text = await driver.fs.read(filePath);
        throwIfAborted(signal);
        return text.slice(0, 16_000);
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) {
          throw createAbortError();
        }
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
      throwIfAborted(signal);
      const res = await driver.fs.write(filePath, content);
      throwIfAborted(signal);
      if (res.error) return `写入失败：${res.error}`;
      const writtenPath = normalizeLibraryFilePath(res.path ?? filePath);
      if (writtenPath && !isExcludedLibraryFilePath(writtenPath)) {
        const name = writtenPath.split("/").pop() || writtenPath;
        const mimeType = inferMimeTypeFromFilename(name);
        collector.producedFiles.set(writtenPath, {
          fileId: `file_${crypto.randomBytes(8).toString("hex")}`,
          path: writtenPath,
          name,
          category: classifyLibraryCategoryFromPath(writtenPath, mimeType),
          botId,
          mimeType,
          sizeBytes: Buffer.byteLength(content, "utf8"),
          createdAt: new Date().toISOString()
        });
      }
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

  const emitArtifactTool = tool(
    async (input) => {
      throwIfAborted(signal);
      const nextVersion = (collector.artifactVersions.get(input.title) ?? 0) + 1;
      collector.artifactVersions.set(input.title, nextVersion);
      const artifactId = `art_${crypto.randomBytes(8).toString("hex")}`;
      const cleanFilePath = input.filePath ? normalizeLibraryFilePath(input.filePath) : undefined;
      collector.artifacts.push({
        artifactId,
        title: input.title,
        kind: input.kind,
        ...(input.language ? { language: input.language } : {}),
        content: input.content,
        version: nextVersion,
        ...(cleanFilePath ? { filePath: cleanFilePath } : {}),
        createdAt: new Date().toISOString()
      });
      return `已生成「${input.title}」`;
    },
    {
      name: "emit_artifact",
      description: "发布结构化页面、报告、图表或代码产物（Markdown、HTML、React、SVG、Chart、Code、JSON）",
      schema: z.object({
        title: z.string().min(1),
        kind: z.enum(["markdown", "html", "react", "svg", "chart", "code", "json"]),
        language: z.string().optional(),
        content: z.string(),
        filePath: z.string().optional()
      })
    }
  );

  const executeCommandTool = tool(
    async ({ command }) => {
      throwIfAborted(signal);
      const res = await driver.shell.execute(command, { timeoutMs: 30_000, signal });
      throwIfAborted(signal);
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

  return [readFileTool, writeFileTool, emitArtifactTool, executeCommandTool];
}

function buildOnboardingPrompts(params: {
  botName: string;
  loadedInstructions: string;
}): { systemPrompt: string; userPrompt: string } {
  const hasInstructions = Boolean(params.loadedInstructions.trim());
  const systemPrompt = [
    "[Cloud Bot Onboarding]",
    `你是「${params.botName}」。用户刚刚手动创建了你并打开了对话框，这是你们的第一次沟通。`,
    "请像即时通讯里靠谱的同事或搭档一样，用自然、简洁、真诚的简体中文开场。",
    hasInstructions
      ? "先用一句话简短确认你已经了解用户创建时填写的职责方向，然后围绕其中还不够具体的关键细节提出 2 到 4 个聚焦、好回答的澄清问题（例如具体负责的对象/范围、信息或文件来源、期望输出格式与标准、执行或汇报频率、需要提前拍板确认的边界），帮用户把工作内容聊具体。"
      : "用户创建时尚未填写具体职责。先简短打个招呼，请用户具体说说希望你帮他做什么事情、参考哪些资料、输出形式和频率有什么要求。",
    "不要解释内部机制、不要提及工具名或文件名，只用中文自然提问。"
  ]
    .concat(
      params.loadedInstructions
        ? [`[Cross-Turn Bot User Instructions]\n${params.loadedInstructions}`]
        : []
    )
    .join("\n\n");

  const userPrompt = hasInstructions
    ? `我刚创建了你（名字：${params.botName}），初始职责定义如下：\n${params.loadedInstructions}\n\n请向我进一步澄清我要你具体做什么。`
    : `我刚创建了你（名字：${params.botName}），还没有写具体职责，请和我聊聊具体要做什么。`;

  return { systemPrompt, userPrompt };
}

function buildTriageSystemPrompt(params: {
  botName: string;
  sessionKind: "bot_dm" | "group";
  loadedInstructions: string;
  loadedMemory: string;
  activeRoutines?: ActiveBotRoutineSummary[];
}): string {
  const activeRoutinesSection = formatActiveRoutinesSection(params.activeRoutines);
  const parts = [
    "[Cloud Bot Triage]",
    `你是「${params.botName}」。请先判断用户这条消息属于「无需插话」「简单直接对话」「即时轻量工具确认」还是「需要调用工具处理任务」。`,
    "你当前可用的工具有：read_file（读取工作空间文件）、write_file（写入工作空间文件）、emit_artifact（生成页面/应用/图表/代码产物）、execute（执行命令）、schedule_bot_routine（约定定时/周期/稍后跟进）、cancel_bot_routine（取消或停下当前对话里已约定的定时或跟进）、request_bot_decision（重要或不可逆操作需用户拍板）。",
    params.sessionKind === "group"
      ? `当前在多人与 Bot 协同的群聊中：只针对点名你或明确交给你的事项回应；若与你无关或无需插话，返回 {"mode":"silent"}。`
      : "",
    "判断规则：",
    "1. 如果只需自然聊天、回答常识或基于已有对话/记忆即可回答的问题、文本润色、或者继续和用户澄清具体工作内容，属于简单对话：返回 {\"mode\":\"direct_reply\",\"reply\":\"自然克制的简体中文直接回复\"}。",
    "2. 如果用户在取消或停下此前约定的定时/跟进（或正在回答上一轮「你想取消哪一条」的确认），属于即时轻量工具确认：返回 {\"mode\":\"instant_tool\"}（跳过「马上去处理」先行回话，直接执行后给一句短确认或短问）。",
    "3. 如果必须调用其他工具（例如读写文件、执行命令、检查代码/日志、登记新的定时或稍后跟进、发起拍板确认）才能完成任务，属于工具任务：返回 {\"mode\":\"tool_task\",\"quickReply\":\"一句简短自然的中文先回话，表示已收到并马上去做，绝不编造还没查到的结果\"}。",
    "严格只输出一行合法 JSON，不要加代码块围栏或多余说明。",
    params.loadedInstructions
      ? `[Cross-Turn Bot User Instructions]\n${params.loadedInstructions}`
      : "",
    params.loadedMemory ? `[Bot Long-Term Memory]\n${params.loadedMemory}` : "",
    activeRoutinesSection
  ];
  return parts.filter(Boolean).join("\n\n");
}

function parseTriageDecision(rawText: string): BotTriageDecision {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  if (isSilentBotReply(cleaned)) {
    return { mode: "silent" };
  }

  const candidateJson = (() => {
    if (cleaned.startsWith("{") && cleaned.endsWith("}")) return cleaned;
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return cleaned.slice(start, end + 1);
    }
    return "";
  })();

  if (candidateJson) {
    try {
      const parsed = JSON.parse(candidateJson) as {
        mode?: unknown;
        reply?: unknown;
        quickReply?: unknown;
      };
      if (parsed.mode === "silent") {
        return { mode: "silent" };
      }
      if (parsed.mode === "instant_tool") {
        return { mode: "instant_tool" };
      }
      if (parsed.mode === "tool_task") {
        const quickReply =
          typeof parsed.quickReply === "string" && parsed.quickReply.trim()
            ? parsed.quickReply.trim()
            : DEFAULT_TOOL_TASK_QUICK_REPLY;
        return { mode: "tool_task", quickReply };
      }
      if (parsed.mode === "direct_reply") {
        const reply = typeof parsed.reply === "string" ? parsed.reply.trim() : "";
        if (!reply || isSilentBotReply(reply)) {
          return { mode: "silent" };
        }
        return { mode: "direct_reply", reply };
      }
    } catch {
      // 非 JSON 按纯文本直接回复兜底
    }
  }

  return {
    mode: "direct_reply",
    reply: cleaned
  };
}

function buildBotSystemPrompt(params: {
  botName: string;
  sessionKind: "bot_dm" | "group";
  triggerKind: "message" | "routine_due" | "decision_resume";
  loadedInstructions: string;
  loadedMemory: string;
  activeRoutines?: ActiveBotRoutineSummary[];
  quickReplySent?: string;
}): string {
  const activeRoutinesSection = formatActiveRoutinesSection(params.activeRoutines);
  const parts = [
    "[Cloud Bot Runtime]",
    `你是「${params.botName}」。像即时通讯里的可靠搭档一样直接办事与回话，语言使用自然克制的简体中文。`,
    "不要解释自己的运行机制、不要输出「已唤醒」「正在整理记忆」或工具执行流水。",
    "如果用户刚刚创建你或正在澄清工作需求且仍有关键细节未明确，主动简洁地追问把事项聊具体；一旦需求已清晰则直接动手办理。",
    params.quickReplySent
      ? `你刚才已经先简短回复了用户：「${params.quickReplySent}」。现在请直接调用需要的工具完成任务，完成后只输出最终结果，不要重复刚才那句开场白。`
      : "",
    params.sessionKind === "group"
      ? `当前在多人与 Bot 协同的群聊中：只针对点名你或向你交代的事项简洁回复；若消息与你无关或无需补充有效结果，严格只输出 ${BOT_SILENT_REPLY_TOKEN}。`
      : "",
    params.triggerKind === "routine_due"
      ? `当前为到点例行检查或跟进唤醒：仅当有对用户有用的结果、新进展或异常需要告知时才输出简洁结论；若一切正常无需打扰用户，严格只输出 ${BOT_SILENT_REPLY_TOKEN}。`
      : "",
    "当用户在对话里口头约定「到点做某事」或「过一阵再看一眼 / 稍后跟进」时，调用 `schedule_bot_routine` 登记，并用一句简短的话答应即可，不要罗列参数或操作步骤。",
    "当用户在原对话里口头取消或停下某条已约定的定时或跟进（如「不用跟进了」「这个到点的事先取消」）时，调用 `cancel_bot_routine`；若能唯一对上目标则传入对应 `routineId` 或 `targetHint`，取消后只回一句简短自然的中文确认。若当前有多条未完成约定且对不上用户指代哪一条，不要猜测取消，只用一句简短的中文追问确认是哪一条，不要列长表或展示内部 ID / Cron / 机制说明。失败时只给一句简短中文原因。",
    "当遇到不可逆操作、对外发送或必须由人拍板决定时，调用 `request_bot_decision`，只写清要批准什么和关键后果。",
    params.loadedInstructions
      ? `[Cross-Turn Bot User Instructions]\n${params.loadedInstructions}`
      : "",
    params.loadedMemory ? `[Bot Long-Term Memory]\n${params.loadedMemory}` : "",
    activeRoutinesSection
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

function toHistoryMessages(req: InternalBotInvokeRequest): BaseMessage[] {
  return req.history.slice(-24).map((item) => {
    const prefix =
      req.sessionKind === "group" && item.sender?.name ? `[${item.sender.name}]: ` : "";
    if (item.role === "user") {
      return new HumanMessage(`${prefix}${item.content}`);
    }
    return new AIMessage(`${prefix}${item.content}`);
  });
}

/**
 * 执行单次云端 Bot 调用或恢复已拍板的挂起调用；支持外部 AbortSignal 立即中断执行并阻断后续副作用。
 * @author ding.shichen
 */
export async function runCloudBotInvocation(
  req: InternalBotInvokeRequest,
  deps: RunCloudBotInvocationDeps
): Promise<InternalBotInvokeResponse> {
  const signal = deps.signal;
  if (signal?.aborted) {
    return { status: "aborted", scheduledRoutines: [] };
  }

  try {
    const { loadedInstructions, loadedMemory, memoryPath } = await syncAndReadBotMemoryAssets(
      deps.driver,
      req.botId,
      req.instructions,
      req.memoryContent,
      req.memoryScopeKey
    );
    throwIfAborted(signal);

    const model = await deps.resolveChatModel({
      modelId: req.modelId,
      reasoningEffort: req.reasoningEffort,
      sessionId: req.sessionId,
      runId: req.invocationId,
      callSource: req.triggerKind === "routine_due" ? "routine" : "interactive"
    });
    throwIfAborted(signal);

    // 创建 Bot 后首次建联澄清：根据创建时的名称与职责定义主动发问，把工作内容聊具体
    if (req.triggerKind === "onboarding") {
      const { systemPrompt, userPrompt } = buildOnboardingPrompts({
        botName: req.botName,
        loadedInstructions
      });
      const res = await model.invoke(
        [new SystemMessage(systemPrompt), new HumanMessage(userPrompt)],
        signal ? { signal } : undefined
      );
      throwIfAborted(signal);
      const rawText = extractTextContent(res.content).trim();
      const replyContent =
        rawText && !isSilentBotReply(rawText)
          ? rawText
          : `你好，我是${req.botName}。方便先具体聊聊你希望我负责哪些事项、输出有什么要求吗？`;
      return {
        status: "completed",
        replyContent,
        scheduledRoutines: []
      };
    }

    const historyMessages = toHistoryMessages(req);
    const promptText = req.incomingText.trim() || "请继续处理。";
    let quickReplySent: string | undefined;

    // 对话消息两阶段分流：先识别简单对话 vs 需要工具的任务；工具任务先快回一句，再进入工作态执行
    if (req.triggerKind === "message") {
      const triageSystemPrompt = buildTriageSystemPrompt({
        botName: req.botName,
        sessionKind: req.sessionKind,
        loadedInstructions,
        loadedMemory,
        activeRoutines: req.activeRoutines
      });
      const triageRes = await model.invoke(
        [new SystemMessage(triageSystemPrompt), ...historyMessages, new HumanMessage(promptText)],
        signal ? { signal } : undefined
      );
      throwIfAborted(signal);
      const triage = parseTriageDecision(extractTextContent(triageRes.content));

      if (triage.mode === "silent") {
        return {
          status: "silent",
          scheduledRoutines: []
        };
      }

      if (triage.mode === "direct_reply") {
        let updatedMemoryContent: string | undefined;
        if (req.incomingText.trim()) {
          const mergedMemory = await extractAndMergeBotMemory({
            model,
            botName: req.botName,
            instructions: loadedInstructions,
            existingMemory: loadedMemory,
            userText: req.incomingText,
            assistantReply: triage.reply,
            signal
          });
          throwIfAborted(signal);
          if (mergedMemory !== null && mergedMemory !== loadedMemory) {
            updatedMemoryContent = mergedMemory;
            await deps.driver.fs.write(memoryPath, mergedMemory);
          }
        }
        throwIfAborted(signal);
        return {
          status: "completed",
          replyContent: triage.reply,
          scheduledRoutines: [],
          ...(updatedMemoryContent !== undefined ? { updatedMemoryContent } : {})
        };
      }

      if (triage.mode === "tool_task") {
        quickReplySent = triage.quickReply;
        throwIfAborted(signal);
        await deps.onQuickReply?.(quickReplySent);
        throwIfAborted(signal);
        await deps.onActivityChange?.("working");
        throwIfAborted(signal);
      }
    }

    const collector: {
      scheduledRoutines: ScheduledBotRoutineSpec[];
      cancelledRoutineIds: string[];
      activeRoutines: ActiveBotRoutineSummary[];
      artifacts: ArtifactRecord[];
      producedFiles: Map<string, SessionLibraryFileRecord>;
      artifactVersions: Map<string, number>;
    } = {
      scheduledRoutines: [],
      cancelledRoutineIds: [],
      activeRoutines: req.activeRoutines ?? [],
      artifacts: [],
      producedFiles: new Map(),
      artifactVersions: new Map()
    };

    const botTools = createCloudBotTools(collector, signal);
    const workspaceTools = createLightweightWorkspaceTools(
      deps.driver,
      req.botId,
      collector,
      signal
    );
    const systemPrompt = buildBotSystemPrompt({
      botName: req.botName,
      sessionKind: req.sessionKind,
      triggerKind:
        req.triggerKind === "decision_resume"
          ? "decision_resume"
          : req.triggerKind === "routine_due"
            ? "routine_due"
            : "message",
      loadedInstructions,
      loadedMemory,
      activeRoutines: req.activeRoutines,
      quickReplySent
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
      },
      ...(signal ? { signal } : {})
    };

    let stateResult: unknown;
    if (req.triggerKind === "decision_resume" && req.resumeDecision) {
      stateResult = await agent.invoke(
        new Command({ resume: req.resumeDecision }),
        threadConfig
      );
    } else {
      stateResult = await agent.invoke(
        {
          messages: [...historyMessages, new HumanMessage(promptText)]
        },
        threadConfig
      );
    }
    throwIfAborted(signal);

    const decisionInterrupt = extractDecisionInterrupt(stateResult);
    if (decisionInterrupt) {
      return {
        status: "decision_requested",
        ...(quickReplySent ? { quickReplyContent: quickReplySent } : {}),
        decision: {
          actionSummary: decisionInterrupt.actionSummary,
          consequence: decisionInterrupt.consequence
        },
        scheduledRoutines: collector.scheduledRoutines,
        ...(collector.cancelledRoutineIds.length > 0
          ? { cancelledRoutineIds: collector.cancelledRoutineIds }
          : {})
      };
    }

    const outMessages = (stateResult as { messages?: BaseMessage[] } | undefined)?.messages;
    const rawReply = extractLastAssistantReply(outMessages);

    if (
      isSilentBotReply(rawReply) &&
      collector.scheduledRoutines.length === 0 &&
      collector.cancelledRoutineIds.length === 0 &&
      !quickReplySent
    ) {
      return {
        status: "silent",
        scheduledRoutines: []
      };
    }

    const replyContent = isSilentBotReply(rawReply)
      ? collector.scheduledRoutines.length > 0
        ? "好，已记下安排。"
        : collector.cancelledRoutineIds.length > 0
          ? "好的，已取消这条约定。"
          : "已处理完成。"
      : rawReply;

    let updatedMemoryContent: string | undefined;
    const skipMemoryForCancelOnly =
      collector.cancelledRoutineIds.length > 0 && collector.scheduledRoutines.length === 0;
    if (req.triggerKind === "message" && req.incomingText.trim() && !skipMemoryForCancelOnly) {
      const mergedMemory = await extractAndMergeBotMemory({
        model,
        botName: req.botName,
        instructions: loadedInstructions,
        existingMemory: loadedMemory,
        userText: req.incomingText,
        assistantReply: replyContent,
        signal
      });
      throwIfAborted(signal);
      if (mergedMemory !== null && mergedMemory !== loadedMemory) {
        updatedMemoryContent = mergedMemory;
        await deps.driver.fs.write(memoryPath, mergedMemory);
      }
    }
    throwIfAborted(signal);

    const producedFiles = Array.from(collector.producedFiles.values());

    return {
      status: "completed",
      ...(quickReplySent ? { quickReplyContent: quickReplySent } : {}),
      replyContent,
      scheduledRoutines: collector.scheduledRoutines,
      ...(collector.cancelledRoutineIds.length > 0
        ? { cancelledRoutineIds: collector.cancelledRoutineIds }
        : {}),
      ...(updatedMemoryContent !== undefined ? { updatedMemoryContent } : {}),
      ...(collector.artifacts.length > 0 ? { artifacts: collector.artifacts } : {}),
      ...(producedFiles.length > 0 ? { producedFiles } : {})
    };
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) {
      return {
        status: "aborted",
        scheduledRoutines: []
      };
    }
    throw err;
  }
}
