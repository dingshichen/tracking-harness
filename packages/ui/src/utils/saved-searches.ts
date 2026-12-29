import type {
  SessionSearchDateRange,
  SessionSearchOutcome,
  SessionSearchScope,
  SessionStatus
} from "@tracking-harness/protocol";
import type { SearchSourceFilter } from "../store/types.js";

/**
 * 可保存和复用的搜索条件数据结构。
 * @author ding.shichen
 */
export interface SavedSearchPreset {
  id: string;
  label: string;
  query: string;
  scope: SessionSearchScope;
  projectId: string;
  botId: string;
  dateRange: SessionSearchDateRange;
  sessionStatus: "all" | SessionStatus;
  outcome: SessionSearchOutcome;
  includeArchived: boolean;
  sourceFilter: SearchSourceFilter;
  createdAt: string;
}

const STORAGE_KEY = "th.search.saved_presets.v1";
const MAX_SAVED_SEARCHES = 12;

export function buildSavedSearchDefaultLabel(input: {
  query: string;
  scopeLabel?: string;
  projectName?: string;
  botName?: string;
  outcomeLabel?: string;
}): string {
  const parts: string[] = [];
  if (input.query.trim()) parts.push(input.query.trim());
  if (input.projectName) parts.push(input.projectName);
  if (input.botName) parts.push(input.botName);
  if (input.scopeLabel && input.scopeLabel !== "全部") parts.push(input.scopeLabel);
  if (input.outcomeLabel && input.outcomeLabel !== "全部结果") parts.push(input.outcomeLabel);
  return parts.join(" · ") || "常用搜索";
}

export function loadSavedSearches(): SavedSearchPreset[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SavedSearchPreset =>
        Boolean(item && typeof item === "object" && typeof (item as SavedSearchPreset).id === "string")
    );
  } catch {
    return [];
  }
}

export function persistSavedSearches(items: readonly SavedSearchPreset[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(items.slice(0, MAX_SAVED_SEARCHES))
    );
  } catch {
    // 忽略存储配额限制
  }
}

export function upsertSavedSearch(
  existing: readonly SavedSearchPreset[],
  draft: Omit<SavedSearchPreset, "id" | "createdAt">
): SavedSearchPreset[] {
  const signature = JSON.stringify({
    query: draft.query.trim().toLowerCase(),
    scope: draft.scope,
    projectId: draft.projectId,
    botId: draft.botId,
    dateRange: draft.dateRange,
    sessionStatus: draft.sessionStatus,
    outcome: draft.outcome,
    includeArchived: draft.includeArchived,
    sourceFilter: draft.sourceFilter
  });
  const deduped = existing.filter((item) => {
    const itemSig = JSON.stringify({
      query: item.query.trim().toLowerCase(),
      scope: item.scope,
      projectId: item.projectId,
      botId: item.botId,
      dateRange: item.dateRange,
      sessionStatus: item.sessionStatus,
      outcome: item.outcome,
      includeArchived: item.includeArchived,
      sourceFilter: item.sourceFilter
    });
    return itemSig !== signature;
  });
  const created: SavedSearchPreset = {
    ...draft,
    id: `saved_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    createdAt: new Date().toISOString()
  };
  return [created, ...deduped].slice(0, MAX_SAVED_SEARCHES);
}
