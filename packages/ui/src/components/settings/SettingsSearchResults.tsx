import React from "react";
import { ArrowRight, Search } from "lucide-react";
import type { SearchMatchRange } from "@tracking-harness/protocol";
import {
  getSettingsMenuMeta,
  type SettingsSearchHit
} from "./settings-registry.js";

function renderHighlightedText(text: string, ranges: readonly SearchMatchRange[]): React.ReactNode {
  if (!text) return null;
  if (ranges.length === 0) return text;

  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  ranges.forEach(([start, end], idx) => {
    const safeStart = Math.max(cursor, Math.min(start, text.length));
    const safeEnd = Math.max(safeStart, Math.min(end, text.length));
    if (safeStart > cursor) {
      nodes.push(<React.Fragment key={`t-${idx}`}>{text.slice(cursor, safeStart)}</React.Fragment>);
    }
    if (safeEnd > safeStart) {
      nodes.push(
        <mark
          key={`m-${idx}`}
          className="rounded-sm bg-accent-soft px-0.5 font-medium text-accent"
        >
          {text.slice(safeStart, safeEnd)}
        </mark>
      );
    }
    cursor = safeEnd;
  });
  if (cursor < text.length) {
    nodes.push(<React.Fragment key="tail">{text.slice(cursor)}</React.Fragment>);
  }
  return nodes;
}

export interface SettingsSearchResultsProps {
  query: string;
  hits: readonly SettingsSearchHit[];
  activeIndex: number;
  isCloudMode?: boolean;
  onHoverIndex: (index: number) => void;
  onSelectHit: (hit: SettingsSearchHit) => void;
  onClearSearch: () => void;
}

/**
 * 设置搜索结果面板：展示跨分类命中项的路径面包屑、高亮片段并支持点击或回车跳转直达。
 *
 * @author ding.shichen
 */
export const SettingsSearchResults: React.FC<SettingsSearchResultsProps> = ({
  query,
  hits,
  activeIndex,
  isCloudMode = false,
  onHoverIndex,
  onSelectHit,
  onClearSearch
}) => {
  const cleanQuery = query.trim();

  return (
    <div data-testid="settings-search-results" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-subtle pb-3">
        <div>
          <h3 className="text-sm font-semibold text-fg">
            搜索“{cleanQuery}”
          </h3>
          <p className="mt-0.5 text-[11px] text-fg-secondary" role="status" aria-live="polite">
            找到 {hits.length} 项匹配设置，点击或按 Enter 跳转到对应分类。
          </p>
        </div>
        <button
          type="button"
          data-testid="settings-search-reset-btn"
          onClick={onClearSearch}
          className="rounded-lg border border-subtle bg-sidebar px-2.5 py-1 text-[11px] font-medium text-fg-secondary transition hover:bg-hover hover:text-fg"
        >
          清除搜索
        </button>
      </div>

      {hits.length === 0 ? (
        <div
          data-testid="settings-search-empty"
          className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-strong bg-sidebar/50 px-4 py-10 text-center"
        >
          <Search className="h-5 w-5 text-fg-muted" aria-hidden="true" />
          <div className="text-xs font-medium text-fg">
            未找到与“{cleanQuery}”相关的设置项
          </div>
          <p className="text-[11px] text-fg-muted">
            可尝试搜索「主题」「字号」「压缩」「归档」「权限」「Worktree」「{isCloudMode ? "连接" : "MCP"}」「插件」「配额」。
          </p>
          <button
            type="button"
            onClick={onClearSearch}
            className="mt-1 rounded-lg bg-elevated px-3 py-1.5 text-[11px] font-medium text-fg border border-subtle transition hover:bg-hover"
          >
            返回设置分类
          </button>
        </div>
      ) : (
        <div className="space-y-1.5">
          {hits.map((hit, idx) => {
            const menuMeta = getSettingsMenuMeta(hit.menuId, { isCloudMode });
            const Icon = menuMeta.Icon;
            const selected = idx === activeIndex;
            return (
              <button
                key={hit.id}
                type="button"
                data-testid={`settings-search-hit-${hit.id}`}
                onMouseEnter={() => onHoverIndex(idx)}
                onClick={() => onSelectHit(hit)}
                className={`flex w-full items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-left transition ${
                  selected
                    ? "border-accent bg-hover"
                    : "border-subtle bg-sidebar/60 hover:bg-hover"
                }`}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Icon className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                    <span className="truncate text-xs font-semibold text-fg">
                      {renderHighlightedText(hit.title, hit.titleRanges)}
                    </span>
                    {hit.badge && (
                      <span className="rounded px-1.5 py-0.5 text-[10px] font-medium bg-accent-soft text-accent">
                        {hit.badge}
                      </span>
                    )}
                    <span className="rounded bg-elevated px-1.5 py-0.5 text-[10px] text-fg-muted border border-subtle">
                      {hit.groupLabel} · {hit.menuLabel}
                    </span>
                  </div>
                  <div className="truncate pl-5 text-[11px] text-fg-secondary">
                    {renderHighlightedText(hit.description, hit.descriptionRanges)}
                  </div>
                </div>
                <ArrowRight className="h-3.5 w-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
