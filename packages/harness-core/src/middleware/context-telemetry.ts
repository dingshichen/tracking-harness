import { createMiddleware } from "langchain";
import type {
  ContextAssetItem,
  ContextCategoryUsage,
  ContextSnapshot,
  HarnessEvent,
  MemoryFileSummary,
  SkillSummary
} from "@tracking-harness/protocol";
import { estimateMessagesTokens, estimateTextTokens } from "../utils/tokens.js";

export interface ContextTelemetryOptions {
  totalTokens: number;
  autocompactThresholdRatio?: number;
  autocompactBufferRatio: number;
  systemPromptText: string;
  mcpAssets: ContextAssetItem[];
  skills: SkillSummary[];
  memoryFiles: MemoryFileSummary[];
  systemToolDefsText: string;
  emit: (event: HarnessEvent) => void;
}

/**
 * 计算系统提示词、内置工具、MCP、Skills 与 Memory 文件的静态基线上下文占用。
 * @author ding.shichen
 */
export function computeStaticContextTokens(
  options: Pick<
    ContextTelemetryOptions,
    "systemPromptText" | "mcpAssets" | "skills" | "memoryFiles" | "systemToolDefsText"
  >
): number {
  const systemPromptTokens = estimateTextTokens(options.systemPromptText);
  const systemToolsTokens = estimateTextTokens(options.systemToolDefsText);
  const mcpTokens = options.mcpAssets.reduce((acc, item) => acc + item.tokens, 0);
  const skillsTokens = options.skills.reduce((acc, s) => acc + s.tokensEstimate, 0);
  const memoryTokens = options.memoryFiles.reduce((acc, m) => acc + m.tokensEstimate, 0);
  return systemPromptTokens + systemToolsTokens + mcpTokens + skillsTokens + memoryTokens;
}

export function buildContextSnapshot(
  messagesTokens: number,
  options: Omit<ContextTelemetryOptions, "emit">
): ContextSnapshot {
  const total = Math.max(1024, options.totalTokens);
  const thresholdRatio = Math.min(0.95, Math.max(0.4, options.autocompactThresholdRatio ?? 0.82));
  const thresholdTokens = Math.floor(total * thresholdRatio);
  const systemPromptTokens = estimateTextTokens(options.systemPromptText);
  const systemToolsTokens = estimateTextTokens(options.systemToolDefsText);
  const mcpTokens = options.mcpAssets.reduce((acc, item) => acc + item.tokens, 0);
  const skillsTokens = options.skills.reduce((acc, s) => acc + s.tokensEstimate, 0);
  const memoryTokens = options.memoryFiles.reduce((acc, m) => acc + m.tokensEstimate, 0);
  const autocompactTokens = Math.round(total * options.autocompactBufferRatio);

  const usedWithoutBuffer =
    messagesTokens +
    mcpTokens +
    systemToolsTokens +
    systemPromptTokens +
    skillsTokens +
    memoryTokens;
  const freeTokens = Math.max(0, total - usedWithoutBuffer - autocompactTokens);
  const usedTokens = usedWithoutBuffer;
  const reservedTokens = autocompactTokens;
  const allocatedTokens = Math.min(total, usedTokens + reservedTokens);

  const pct = (tokens: number): number => {
    if (tokens <= 0) return 0;
    const raw = (tokens / total) * 100;
    if (raw < 0.1) return Math.max(0.01, Number(raw.toFixed(2)));
    return Math.min(100, Number(raw.toFixed(1)));
  };

  const usedPercent = pct(usedTokens);
  const reservedPercent = pct(reservedTokens);
  const allocatedPercent = pct(allocatedTokens);
  const freePercent =
    freeTokens === 0 ? 0 : Number(Math.max(0, 100 - allocatedPercent).toFixed(1));

  const categories: ContextCategoryUsage[] = [
    {
      key: "messages",
      label: "Messages",
      tokens: messagesTokens,
      percent: pct(messagesTokens),
      color: "#C96442",
      detail: "Conversation history (user, assistant, tool messages)"
    },
    {
      key: "mcp_tools",
      label: "MCP tools",
      tokens: mcpTokens,
      percent: pct(mcpTokens),
      color: "#5A8F7B",
      detail: `${options.mcpAssets.length} active MCP tool definitions`
    },
    {
      key: "system_tools",
      label: "System tools",
      tokens: systemToolsTokens,
      percent: pct(systemToolsTokens),
      color: "#4F7CAC",
      detail: "Built-in Deep Agents filesystem, planning, shell, and browser tools"
    },
    {
      key: "system_prompt",
      label: "System prompt",
      tokens: systemPromptTokens,
      percent: pct(systemPromptTokens),
      color: "#8E7CC3",
      detail: "Core harness & user custom instructions"
    },
    {
      key: "skills",
      label: "Skills",
      tokens: skillsTokens,
      percent: pct(skillsTokens),
      color: "#D19A45",
      detail: `${options.skills.length} skill metadata headers`
    },
    {
      key: "memory_files",
      label: "Memory files",
      tokens: memoryTokens,
      percent: pct(memoryTokens),
      color: "#7C8B99",
      detail: `${options.memoryFiles.length} persistent AGENTS.md / memory entries`
    },
    {
      key: "autocompact_buffer",
      label: "Autocompact buffer",
      tokens: reservedTokens,
      percent: reservedPercent,
      color: "#A89F91",
      detail: "Reserved headroom for automatic summarization compaction"
    },
    {
      key: "free_space",
      label: "Free space",
      tokens: freeTokens,
      percent: freePercent,
      color: "#E4E1D8",
      detail: "Remaining unallocated context window"
    }
  ];

  return {
    usedTokens,
    totalTokens: total,
    usedPercent,
    reservedTokens,
    reservedPercent,
    allocatedTokens,
    allocatedPercent,
    freeTokens,
    freePercent,
    autocompactThresholdRatio: thresholdRatio,
    thresholdTokens,
    categories,
    mcpToolsList: options.mcpAssets,
    memoryFilesList: options.memoryFiles.map((m) => ({
      id: m.path,
      name: m.title,
      source: m.path,
      tokens: m.tokensEstimate
    })),
    skillsList: options.skills.map((s) => ({
      id: s.id,
      name: s.name,
      source: s.path,
      tokens: s.tokensEstimate
    }))
  };
}

/**
 * 自定义 LangChain middleware，计算分为 8 桶的白盒上下文遥测数据
 * 并在每轮模型调用时提供给 Right Inspector Context Monitor。
 */
export function createContextTelemetryMiddleware(options: ContextTelemetryOptions) {
  return createMiddleware({
    name: "ContextTelemetryMiddleware",
    beforeModel: (state) => {
      const msgTokens = estimateMessagesTokens(state.messages ?? []);
      const snapshot = buildContextSnapshot(msgTokens, options);
      options.emit({
        type: "context.snapshot",
        snapshot
      });
    },
    afterModel: (state) => {
      const msgTokens = estimateMessagesTokens(state.messages ?? []);
      const snapshot = buildContextSnapshot(msgTokens, options);
      options.emit({
        type: "context.snapshot",
        snapshot
      });
    }
  });
}
