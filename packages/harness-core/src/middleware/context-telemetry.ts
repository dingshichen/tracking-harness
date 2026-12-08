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

/** 计算上下文占用时需要的窗口、提示词、素材清单和快照事件出口。 */
export interface ContextTelemetryOptions {
  totalTokens: number;
  autocompactThresholdRatio?: number;
  autocompactBufferRatio: number;
  systemPromptText: string;
  mcpAssets: ContextAssetItem[];
  skills: SkillSummary[];
  memoryFiles: MemoryFileSummary[];
  groupName?: string;
  groupInstructionsActive?: boolean;
  groupReferences?: ContextAssetItem[];
  systemToolDefsText: string;
  emit: (event: HarnessEvent) => void;
}

/**
 * 计算系统提示词、内置工具、MCP、Skills、Memory 与分组参考资料的静态基线上下文占用。
 * @author ding.shichen
 */
export function computeStaticContextTokens(
  options: Pick<
    ContextTelemetryOptions,
    | "systemPromptText"
    | "mcpAssets"
    | "skills"
    | "memoryFiles"
    | "groupReferences"
    | "systemToolDefsText"
  >
): number {
  const systemPromptTokens = estimateTextTokens(options.systemPromptText);
  const systemToolsTokens = estimateTextTokens(options.systemToolDefsText);
  const mcpTokens = options.mcpAssets.reduce((acc, item) => acc + item.tokens, 0);
  const skillsTokens = options.skills.reduce((acc, s) => acc + s.tokensEstimate, 0);
  const memoryTokens = options.memoryFiles.reduce((acc, m) => acc + m.tokensEstimate, 0);
  const groupRefsTokens = (options.groupReferences ?? []).reduce((acc, r) => acc + r.tokens, 0);
  return systemPromptTokens + systemToolsTokens + mcpTokens + skillsTokens + memoryTokens + groupRefsTokens;
}

/** 把消息和静态素材折算成界面上的上下文分类快照。 */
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
  const groupReferences = options.groupReferences ?? [];
  const groupRefsTokens = groupReferences.reduce((acc, r) => acc + r.tokens, 0);
  const memoryTokens =
    options.memoryFiles.reduce((acc, m) => acc + m.tokensEstimate, 0) + groupRefsTokens;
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
      label: "对话消息",
      tokens: messagesTokens,
      percent: pct(messagesTokens),
      color: "#C96442",
      detail: "当前会话历史消息（用户、助手及工具消息）"
    },
    {
      key: "mcp_tools",
      label: "MCP 工具",
      tokens: mcpTokens,
      percent: pct(mcpTokens),
      color: "#5A8F7B",
      detail: `已激活的 ${options.mcpAssets.length} 个 MCP 工具定义`
    },
    {
      key: "system_tools",
      label: "系统工具",
      tokens: systemToolsTokens,
      percent: pct(systemToolsTokens),
      color: "#4F7CAC",
      detail: "内置文件系统、任务规划、终端与浏览器工具"
    },
    {
      key: "system_prompt",
      label: "系统提示词",
      tokens: systemPromptTokens,
      percent: pct(systemPromptTokens),
      color: "#8E7CC3",
      detail: options.groupInstructionsActive
        ? `核心运行时提示词、分组「${options.groupName ?? "当前分组"}」专属指令与用户全局指令`
        : "核心运行时提示词与用户自定义指令"
    },
    {
      key: "skills",
      label: "Skills",
      tokens: skillsTokens,
      percent: pct(skillsTokens),
      color: "#D19A45",
      detail: `${options.skills.length} 条 Skill 元数据摘要`
    },
    {
      key: "memory_files",
      label: "记忆文件",
      tokens: memoryTokens,
      percent: pct(memoryTokens),
      color: "#7C8B99",
      detail:
        groupReferences.length > 0
          ? `${options.memoryFiles.length} 条记忆条目与 ${groupReferences.length} 条分组参考资料`
          : `${options.memoryFiles.length} 条持久化 AGENTS.md / 记忆条目`
    },
    {
      key: "autocompact_buffer",
      label: "自动压缩预留",
      tokens: reservedTokens,
      percent: reservedPercent,
      color: "#A89F91",
      detail: "为自动摘要压缩预留的上下文安全缓冲区"
    },
    {
      key: "free_space",
      label: "可用空间",
      tokens: freeTokens,
      percent: freePercent,
      color: "#E4E1D8",
      detail: "当前剩余未分配的上下文窗口容量"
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
    })),
    groupReferencesList: groupReferences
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
