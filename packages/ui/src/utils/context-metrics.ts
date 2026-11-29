import type { ContextSnapshot } from "@tracking-harness/protocol";

/** 进度条与图例的从左到右 / 从上到下顺序，对齐分类色块。 */
const CONTEXT_CATEGORY_ORDER = [
  "messages",
  "system_prompt",
  "skills",
  "system_tools",
  "mcp_tools",
  "memory_files",
  "autocompact_buffer",
  "free_space"
] as const;

const CONTEXT_CATEGORY_BAR_CLASS: Record<string, string> = {
  messages: "bg-ctx-messages",
  system_prompt: "bg-ctx-prompt",
  skills: "bg-ctx-skills",
  system_tools: "bg-ctx-tools",
  mcp_tools: "bg-ctx-mcp",
  memory_files: "bg-ctx-memory",
  autocompact_buffer: "bg-ctx-buffer",
  free_space: "bg-ctx-track"
};

/**
 * 上下文分类在进度条和图例上的语义色类名。未知分类落到轨道色。
 * @author ding.shichen
 */
export function contextCategoryBarClass(key: string): string {
  return CONTEXT_CATEGORY_BAR_CLASS[key] ?? "bg-ctx-track";
}

/**
 * 按进度条色块顺序排列分类；未知 key 保持在已知项之后。
 * @author ding.shichen
 */
export function orderContextCategories<T extends { key: string }>(categories: T[]): T[] {
  const rank = new Map<string, number>(CONTEXT_CATEGORY_ORDER.map((key, index) => [key, index]));
  return [...categories].sort((a, b) => (rank.get(a.key) ?? 99) - (rank.get(b.key) ?? 99));
}

export interface DerivedContextMetrics {
  totalTokens: number;
  usedTokens: number;
  usedPercent: number;
  reservedTokens: number;
  reservedPercent: number;
  allocatedTokens: number;
  allocatedPercent: number;
  freeTokens: number;
  freePercent: number;
}

/**
 * 将 token 数量格式化为紧凑字符串（如 405、147.2k、1M）。
 * @author ding.shichen
 */
export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(tokens);
}

/**
 * 格式化上下文占比；对非零但不足 0.1% 的项显示 `<0.1%` 避免与零占用混淆。
 * @author ding.shichen
 */
export function formatContextPercent(percent: number, tokens?: number): string {
  if ((tokens !== undefined && tokens <= 0) || (tokens === undefined && percent <= 0)) {
    return "0%";
  }
  if (percent < 0.1) {
    return "<0.1%";
  }
  return `${Number(percent.toFixed(1))}%`;
}

/**
 * 从 ContextSnapshot 派生口径统一的已用、缓冲区、已分配与剩余空间指标。
 * 兼容历史快照缺少新增字段的场景。
 * @author ding.shichen
 */
export function deriveContextMetrics(
  snapshot?: ContextSnapshot | null
): DerivedContextMetrics {
  if (!snapshot) {
    return {
      totalTokens: 1_000_000,
      usedTokens: 0,
      usedPercent: 0,
      reservedTokens: 0,
      reservedPercent: 0,
      allocatedTokens: 0,
      allocatedPercent: 0,
      freeTokens: 1_000_000,
      freePercent: 100
    };
  }

  const totalTokens = Math.max(1, snapshot.totalTokens);
  const bufferCat = snapshot.categories.find((c) => c.key === "autocompact_buffer");
  const freeCat = snapshot.categories.find((c) => c.key === "free_space");

  const calcPct = (tokens: number): number => {
    if (tokens <= 0) return 0;
    const raw = (tokens / totalTokens) * 100;
    if (raw < 0.1) return Math.max(0.01, Number(raw.toFixed(2)));
    return Math.min(100, Number(raw.toFixed(1)));
  };

  const usedTokens = snapshot.usedTokens;
  const reservedTokens = snapshot.reservedTokens ?? bufferCat?.tokens ?? 0;
  const allocatedTokens =
    snapshot.allocatedTokens ?? Math.min(totalTokens, usedTokens + reservedTokens);
  const freeTokens =
    snapshot.freeTokens ?? freeCat?.tokens ?? Math.max(0, totalTokens - allocatedTokens);

  const usedPercent =
    usedTokens > 0 && snapshot.usedPercent === 0 ? calcPct(usedTokens) : snapshot.usedPercent;
  const reservedPercent =
    snapshot.reservedPercent ?? bufferCat?.percent ?? calcPct(reservedTokens);
  const allocatedPercent = snapshot.allocatedPercent ?? calcPct(allocatedTokens);
  const freePercent =
    snapshot.freePercent ??
    freeCat?.percent ??
    (freeTokens === 0 ? 0 : Number(Math.max(0, 100 - allocatedPercent).toFixed(1)));

  return {
    totalTokens,
    usedTokens,
    usedPercent,
    reservedTokens,
    reservedPercent,
    allocatedTokens,
    allocatedPercent,
    freeTokens,
    freePercent
  };
}
