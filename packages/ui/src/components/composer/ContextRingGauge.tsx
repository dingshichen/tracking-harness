import React from "react";
import type { ContextSnapshot } from "@tracking-harness/protocol";
import {
  deriveContextMetrics,
  formatCompactTokens,
  formatContextPercent
} from "../../utils/context-metrics.js";

/**
 * 底部上下文预算圆环指示器（展示已分配、活跃已用、自动压缩预留与可用空间明细）。
 * @author ding.shichen
 */
export const ContextRingGauge: React.FC<{
  percent?: number;
  snapshot?: ContextSnapshot | null;
  rightInspectorOpen?: boolean;
  onClick?: () => void;
}> = ({ percent, snapshot, rightInspectorOpen = true, onClick }) => {
  const r = 7;
  const c = 2 * Math.PI * r;
  const metrics = snapshot ? deriveContextMetrics(snapshot) : null;

  const activePct = metrics ? metrics.usedPercent : Math.max(0, Math.min(100, percent ?? 0));
  const allocatedPct = metrics ? metrics.allocatedPercent : activePct;
  const activeTokens = metrics?.usedTokens ?? 0;

  const allocatedVisual = Math.min(
    100,
    Math.max(allocatedPct, metrics && metrics.allocatedTokens > 0 ? 2 : 0)
  );
  const activeVisual = Math.min(
    allocatedVisual,
    Math.max(activePct, activeTokens > 0 ? 3 : 0)
  );

  const allocatedOffset = c - (allocatedVisual / 100) * c;
  const activeOffset = c - (activeVisual / 100) * c;

  const allocatedText = metrics
    ? formatContextPercent(metrics.allocatedPercent, metrics.allocatedTokens)
    : formatContextPercent(activePct);
  const activeText = metrics
    ? formatContextPercent(metrics.usedPercent, metrics.usedTokens)
    : formatContextPercent(activePct);
  const bufferText = metrics
    ? formatContextPercent(metrics.reservedPercent, metrics.reservedTokens)
    : "0%";
  const freeText = metrics
    ? formatContextPercent(metrics.freePercent, metrics.freeTokens)
    : `${Math.max(0, Number((100 - activePct).toFixed(1)))}%`;

  const inspectorToggleHint = rightInspectorOpen
    ? "点击收起上下文检视"
    : "点击展开上下文检视";

  const label = metrics
    ? `上下文：已分配 ${allocatedText}（${formatCompactTokens(metrics.allocatedTokens)} / ${formatCompactTokens(metrics.totalTokens)}）· 活跃已用 ${formatCompactTokens(metrics.usedTokens)}（${activeText}）· 预留缓冲 ${formatCompactTokens(metrics.reservedTokens)}（${bufferText}）· 可用空间 ${formatCompactTokens(metrics.freeTokens)}（${freeText}）· ${inspectorToggleHint}`
    : `上下文已用 ${activeText} · ${inspectorToggleHint}`;

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      data-testid="context-ring-gauge"
      data-allocated-percent={allocatedPct}
      data-used-percent={activePct}
      className="group relative inline-flex items-center justify-center rounded-md p-0.5 transition hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
        <circle
          cx="10"
          cy="10"
          r={r}
          fill="none"
          stroke="var(--border-strong)"
          strokeWidth="2.5"
        />
        {allocatedVisual > 0 && (
          <circle
            cx="10"
            cy="10"
            r={r}
            fill="none"
            stroke="var(--text-muted)"
            strokeOpacity="0.65"
            strokeWidth="2.5"
            strokeDasharray={c}
            strokeDashoffset={allocatedOffset}
            strokeLinecap="round"
            transform="rotate(-90 10 10)"
          />
        )}
        {activeVisual > 0 && (
          <circle
            cx="10"
            cy="10"
            r={r}
            fill="none"
            stroke="var(--accent)"
            strokeWidth="2.5"
            strokeDasharray={c}
            strokeDashoffset={activeOffset}
            strokeLinecap="round"
            transform="rotate(-90 10 10)"
          />
        )}
      </svg>

      {metrics && (
        <div
          role="tooltip"
          className="font-code pointer-events-none absolute right-0 bottom-full z-30 mb-2 hidden w-60 rounded-xl p-2.5 text-left text-[11px] group-hover:block group-focus-visible:block bg-elevated border border-strong text-fg shadow-popover"
        >
          <div className="mb-1.5 flex items-baseline justify-between font-semibold">
            <span>上下文预算</span>
            <span>已分配 {allocatedText}</span>
          </div>
          <div className="space-y-0.5 text-[10.5px] text-fg-secondary">
            <div className="flex justify-between">
              <span>活跃已用</span>
              <span>
                {formatCompactTokens(metrics.usedTokens)}（{activeText}）
              </span>
            </div>
            <div className="flex justify-between">
              <span>自动压缩预留</span>
              <span>
                {formatCompactTokens(metrics.reservedTokens)}（{bufferText}）
              </span>
            </div>
            <div className="flex justify-between">
              <span>可用空间</span>
              <span>
                {formatCompactTokens(metrics.freeTokens)}（{freeText}）
              </span>
            </div>
          </div>
          <div
            className="mt-1.5 pt-1 text-[10px] border-t border-subtle text-fg-muted"
          >
            {inspectorToggleHint}
          </div>
        </div>
      )}
    </button>
  );
};
