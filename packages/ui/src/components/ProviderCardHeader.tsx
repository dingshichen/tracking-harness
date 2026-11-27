import React from "react";
import { ChevronDown, ChevronRight, Loader2, Pencil, RefreshCw, Trash2 } from "lucide-react";
import type { ProviderConfig } from "@tracking-harness/protocol";

export interface ProviderCardHeaderProps {
  provider: ProviderConfig;
  protocolLabel: string;
  enabledCount: number;
  totalCount: number;
  isExpanded: boolean;
  isFetching: boolean;
  ariaSubject: "provider" | "custom provider";
  onToggleExpand: () => void;
  onToggleEnabled: (enabled: boolean) => void;
  onFetchModels: () => void;
  onEdit: () => void;
  onDelete: () => void;
}

/**
 * 渲染模型供应商卡片头部：左侧支持名称截断与环境变量徽章优雅折行，右侧操作栏固定右上角对齐。
 * @author ding.shichen
 */
export const ProviderCardHeader: React.FC<ProviderCardHeaderProps> = ({
  provider,
  protocolLabel,
  enabledCount,
  totalCount,
  isExpanded,
  isFetching,
  ariaSubject,
  onToggleExpand,
  onToggleEnabled,
  onFetchModels,
  onEdit,
  onDelete
}) => {
  return (
    <div
      data-testid="provider-card-header"
      className="flex items-start justify-between gap-3"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <div className="flex h-[26px] shrink-0 items-center gap-2">
          <button
            type="button"
            aria-label={`${isExpanded ? "Collapse" : "Expand"} ${ariaSubject} ${provider.name}`}
            title={isExpanded ? `Collapse ${ariaSubject}` : `Expand ${ariaSubject}`}
            onClick={onToggleExpand}
            className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
          >
            {isExpanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </button>

          <input
            type="checkbox"
            aria-label={`Enable ${ariaSubject} ${provider.name}`}
            checked={provider.enabled !== false}
            onChange={(e) => onToggleEnabled(e.target.checked)}
          />
        </div>

        <div
          data-testid="provider-card-meta"
          className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 pt-[3px]"
        >
          <span className="max-w-full truncate font-semibold leading-5" title={provider.name}>
            {provider.name}
          </span>

          <span
            className="font-code shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px]"
            style={{
              backgroundColor: "var(--bg-elevated)",
              color: "var(--text-secondary)"
            }}
          >
            {protocolLabel}
          </span>

          {provider.apiKeyEnv && (
            <span
              className="font-code max-w-full truncate rounded px-1.5 py-0.5 text-[10px]"
              style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
              title={`API key resolved from process.env.${provider.apiKeyEnv}`}
            >
              env:{provider.apiKeyEnv}
            </span>
          )}

          <span
            className="font-code shrink-0 whitespace-nowrap text-[11px] tabular-nums"
            style={{
              color: enabledCount > 0 ? "var(--accent)" : "var(--text-muted)"
            }}
          >
            {enabledCount}/{totalCount} enabled
          </span>
        </div>
      </div>

      <div
        data-testid="provider-card-actions"
        className="ml-auto flex shrink-0 items-center gap-1.5"
      >
        <button
          type="button"
          aria-label={`Fetch models for ${provider.name}`}
          disabled={isFetching}
          onClick={onFetchModels}
          className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2.5 py-1 text-[11px] font-medium text-white disabled:opacity-50"
          style={{ backgroundColor: "var(--accent)" }}
        >
          {isFetching ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <RefreshCw className="h-3 w-3" />
          )}
          <span>{isFetching ? "Fetching..." : "Fetch Models"}</span>
        </button>

        <button
          type="button"
          title={`Edit ${ariaSubject}`}
          aria-label={`Edit ${ariaSubject} ${provider.name}`}
          onClick={onEdit}
          className="shrink-0 rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
        >
          <Pencil className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          title={`Delete ${ariaSubject}`}
          aria-label={`Delete ${ariaSubject} ${provider.name}`}
          onClick={onDelete}
          className="shrink-0 rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
};
