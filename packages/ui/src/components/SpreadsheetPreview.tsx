import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, FileSpreadsheet, X } from "lucide-react";
import type {
  SpreadsheetMergeRange,
  SpreadsheetPreviewData,
  SpreadsheetSheetPreview
} from "@tracking-harness/protocol";
import {
  formatSpreadsheetSheetAsTsv,
  indexToSpreadsheetColLabel
} from "../utils/file-preview.js";

const NUMERIC_CELL_RE = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$/;

function isNumericDisplayValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return NUMERIC_CELL_RE.test(trimmed);
}

interface MergeLookup {
  anchors: Map<string, { rowSpan: number; colSpan: number }>;
  covered: Set<string>;
}

function buildMergeLookup(merges?: readonly SpreadsheetMergeRange[]): MergeLookup {
  const anchors = new Map<string, { rowSpan: number; colSpan: number }>();
  const covered = new Set<string>();
  if (!merges || merges.length === 0) {
    return { anchors, covered };
  }
  for (const m of merges) {
    const key = `${m.startRow}:${m.startCol}`;
    if (covered.has(key)) continue;
    const rowSpan = Math.max(1, m.endRow - m.startRow + 1);
    const colSpan = Math.max(1, m.endCol - m.startCol + 1);
    anchors.set(key, { rowSpan, colSpan });
    for (let r = m.startRow; r <= m.endRow; r += 1) {
      for (let c = m.startCol; c <= m.endCol; c += 1) {
        if (r === m.startRow && c === m.startCol) continue;
        covered.add(`${r}:${c}`);
      }
    }
  }
  return { anchors, covered };
}

function buildTruncationHint(
  data: SpreadsheetPreviewData,
  sheet: SpreadsheetSheetPreview
): string | null {
  const parts: string[] = [];
  if (sheet.truncatedRows || sheet.truncatedCols) {
    const shownRows = sheet.rows.length;
    const shownCols = sheet.rows.reduce((max, row) => Math.max(max, row.length), 0);
    const dimParts: string[] = [];
    if (sheet.truncatedRows) {
      dimParts.push(`前 ${shownRows} / ${sheet.totalRows} 行`);
    }
    if (sheet.truncatedCols) {
      dimParts.push(`前 ${shownCols} / ${sheet.totalCols} 列`);
    }
    parts.push(`当前展示${dimParts.join("、")}`);
  }
  if (data.truncatedSheets) {
    parts.push(`仅展示前 ${data.sheets.length} / ${data.totalSheets} 个工作表`);
  }
  if (parts.length === 0) return null;
  return `${parts.join("，")}，完整内容请下载查看。`;
}

export interface SpreadsheetPreviewProps {
  data: SpreadsheetPreviewData;
  /** 文件树底部内联等小空间场景启用紧凑排布。 */
  compact?: boolean;
  /** 外部可选的整表复制回调；返回 false 时不显示「已复制」状态。 */
  onCopySheet?: (tsv: string, sheetName: string) => boolean | void | Promise<boolean | void>;
  /** 外部可选的单元格复制回调；返回 false 时不显示「已复制」状态。 */
  onCopyCell?: (value: string, cellRef: string) => boolean | void | Promise<boolean | void>;
  className?: string;
}

/**
 * 统一只读 `.xlsx` 电子表格在线预览组件，支持多工作表切换、冻结行列标头、
 * 合并单元格渲染、选中单元格查看与 TSV 复制，适配工作台、IM 右栏、文件树与中控管理台。
 *
 * @author ding.shichen
 */
export const SpreadsheetPreview: React.FC<SpreadsheetPreviewProps> = ({
  data,
  compact = false,
  onCopySheet,
  onCopyCell,
  className = ""
}) => {
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [selectedCell, setSelectedCell] = useState<{
    row: number;
    col: number;
    value: string;
  } | null>(null);
  const [copiedSheet, setCopiedSheet] = useState(false);
  const [copiedCell, setCopiedCell] = useState(false);
  const sheetCopyTimerRef = useRef<number | null>(null);
  const cellCopyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setActiveSheetIdx(0);
    setSelectedCell(null);
  }, [data]);

  useEffect(() => {
    setSelectedCell(null);
  }, [activeSheetIdx]);

  useEffect(() => {
    return () => {
      if (sheetCopyTimerRef.current !== null) window.clearTimeout(sheetCopyTimerRef.current);
      if (cellCopyTimerRef.current !== null) window.clearTimeout(cellCopyTimerRef.current);
    };
  }, []);

  const safeIdx =
    data.sheets.length > 0 ? Math.min(activeSheetIdx, data.sheets.length - 1) : 0;
  const activeSheet = data.sheets[safeIdx] ?? null;

  const colCount = useMemo(() => {
    if (!activeSheet || activeSheet.rows.length === 0) return 0;
    return activeSheet.rows.reduce((max, row) => Math.max(max, row.length), 0);
  }, [activeSheet]);

  const mergeLookup = useMemo(
    () => buildMergeLookup(activeSheet?.merges),
    [activeSheet?.merges]
  );

  if (!activeSheet) {
    return (
      <div
        data-testid="spreadsheet-preview-empty"
        className={`flex min-h-[160px] flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-subtle bg-sidebar px-4 py-8 text-center text-xs text-fg-secondary ${className}`.trim()}
      >
        <FileSpreadsheet className="h-6 w-6 text-fg-muted" aria-hidden="true" />
        <span>当前工作簿不包含可预览的工作表</span>
      </div>
    );
  }

  const truncationHint = buildTruncationHint(data, activeSheet);
  const colHeaders = Array.from({ length: colCount }, (_, idx) =>
    indexToSpreadsheetColLabel(idx)
  );
  const selectedCellRef = selectedCell
    ? `${indexToSpreadsheetColLabel(selectedCell.col)}${selectedCell.row + 1}`
    : null;

  const handleCopySheetClick = async () => {
    if (!onCopySheet) return;
    const tsv = formatSpreadsheetSheetAsTsv(activeSheet);
    try {
      const result = await onCopySheet(tsv, activeSheet.name);
      if (result === false) return;
      setCopiedSheet(true);
      if (sheetCopyTimerRef.current !== null) window.clearTimeout(sheetCopyTimerRef.current);
      sheetCopyTimerRef.current = window.setTimeout(() => setCopiedSheet(false), 1500);
    } catch {
      // 复制失败时不误置「已复制」
    }
  };

  const handleCopySelectedCell = async () => {
    if (!selectedCell || !selectedCellRef) return;
    try {
      if (onCopyCell) {
        const result = await onCopyCell(selectedCell.value, selectedCellRef);
        if (result === false) return;
      } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(selectedCell.value);
      } else {
        return;
      }
      setCopiedCell(true);
      if (cellCopyTimerRef.current !== null) window.clearTimeout(cellCopyTimerRef.current);
      cellCopyTimerRef.current = window.setTimeout(() => setCopiedCell(false), 1500);
    } catch {
      // 复制失败时不误置「已复制」
    }
  };

  return (
    <div
      data-testid="spreadsheet-preview"
      data-compact={compact ? "true" : "false"}
      className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-subtle bg-canvas text-fg ${className}`.trim()}
    >
      {/* 顶部维度与操作栏 */}
      <div
        className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-subtle bg-sidebar ${
          compact ? "px-2 py-1 text-[10.5px]" : "px-3 py-1.5 text-[11px]"
        }`}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-fg-secondary">
          <span data-testid="spreadsheet-sheet-meta" className="tabular-nums">
            {data.totalSheets > 1 ? `共 ${data.totalSheets} 个工作表 · ` : ""}
            {activeSheet.totalRows} 行 × {activeSheet.totalCols} 列
          </span>
          {truncationHint && !compact && (
            <span
              data-testid="spreadsheet-truncation-notice"
              className="truncate text-fg-muted"
              title={truncationHint}
            >
              {truncationHint}
            </span>
          )}
        </div>

        {onCopySheet && !compact && activeSheet.rows.length > 0 && (
          <button
            type="button"
            data-testid="spreadsheet-copy-sheet-btn"
            aria-label="复制当前工作表"
            onClick={() => void handleCopySheetClick()}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-subtle bg-elevated px-2 py-0.5 text-[11px] text-fg-secondary transition hover:bg-hover hover:text-fg"
          >
            {copiedSheet ? (
              <Check className="h-3 w-3 text-accent" aria-hidden="true" />
            ) : (
              <Copy className="h-3 w-3" aria-hidden="true" />
            )}
            <span>{copiedSheet ? "已复制" : "复制表格"}</span>
          </button>
        )}
      </div>

      {/* 选中单元格详情条（点击单元格后按需显示，方便查阅长内容） */}
      {!compact && selectedCell && selectedCellRef && (
        <div
          data-testid="spreadsheet-formula-bar"
          className="flex shrink-0 items-center gap-2 border-b border-subtle bg-elevated px-3 py-1.5 text-xs"
        >
          <span className="font-code shrink-0 rounded border border-subtle bg-sidebar px-1.5 py-0.5 text-[11px] font-medium text-fg-secondary">
            {selectedCellRef}
          </span>
          <span
            data-testid="spreadsheet-formula-bar-value"
            className="min-w-0 flex-1 whitespace-pre-wrap break-words text-xs text-fg"
          >
            {selectedCell.value || "（空单元格）"}
          </span>
          {selectedCell.value && (
            <button
              type="button"
              aria-label={`复制单元格 ${selectedCellRef}`}
              onClick={() => void handleCopySelectedCell()}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-fg-secondary transition hover:bg-hover hover:text-fg"
            >
              {copiedCell ? (
                <Check className="h-3 w-3 text-accent" aria-hidden="true" />
              ) : (
                <Copy className="h-3 w-3" aria-hidden="true" />
              )}
              <span>{copiedCell ? "已复制" : "复制"}</span>
            </button>
          )}
          <button
            type="button"
            aria-label="收起单元格详情"
            onClick={() => setSelectedCell(null)}
            className="shrink-0 cursor-pointer rounded p-0.5 text-fg-muted transition hover:bg-hover hover:text-fg"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* 表格滚动视口 */}
      {activeSheet.rows.length === 0 || colCount === 0 ? (
        <div
          data-testid="spreadsheet-sheet-empty"
          className="flex min-h-[120px] flex-1 flex-col items-center justify-center gap-1.5 px-4 py-8 text-xs text-fg-muted"
        >
          <span>当前工作表为空</span>
        </div>
      ) : (
        <div className="slim-scroll min-h-0 flex-1 overflow-auto bg-canvas">
          <table
            data-testid="spreadsheet-grid-table"
            className={`w-max min-w-full border-collapse text-left ${
              compact ? "text-[11px]" : "text-xs"
            }`}
          >
            <thead>
              <tr>
                <th
                  scope="col"
                  aria-label="行号"
                  className={`sticky left-0 top-0 z-20 border-b border-r border-subtle bg-sidebar text-center font-normal text-fg-muted select-none ${
                    compact ? "w-8 min-w-8 px-1 py-1" : "w-10 min-w-10 px-1.5 py-1.5"
                  }`}
                />
                {colHeaders.map((colLabel) => (
                  <th
                    key={colLabel}
                    scope="col"
                    className={`sticky top-0 z-10 border-b border-r border-subtle bg-sidebar text-center font-medium text-fg-secondary select-none last:border-r-0 ${
                      compact ? "min-w-[72px] px-2 py-1" : "min-w-[96px] px-2.5 py-1.5"
                    }`}
                  >
                    {colLabel}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {activeSheet.rows.map((row, rIdx) => (
                <tr key={rIdx} className="group/row">
                  <th
                    scope="row"
                    className={`sticky left-0 z-10 border-b border-r border-subtle bg-sidebar text-right font-normal tabular-nums text-fg-muted select-none ${
                      compact ? "px-1.5 py-1" : "px-2 py-1.5"
                    }`}
                  >
                    {rIdx + 1}
                  </th>
                  {colHeaders.map((_, cIdx) => {
                    const key = `${rIdx}:${cIdx}`;
                    if (mergeLookup.covered.has(key)) {
                      return null;
                    }
                    const span = mergeLookup.anchors.get(key);
                    const value = row[cIdx] ?? "";
                    const isSelected =
                      selectedCell?.row === rIdx && selectedCell?.col === cIdx;
                    const numeric = isNumericDisplayValue(value);

                    return (
                      <td
                        key={key}
                        role={compact ? undefined : "gridcell"}
                        aria-selected={compact ? undefined : isSelected}
                        tabIndex={compact ? undefined : 0}
                        rowSpan={span && span.rowSpan > 1 ? span.rowSpan : undefined}
                        colSpan={span && span.colSpan > 1 ? span.colSpan : undefined}
                        title={value || undefined}
                        onClick={
                          compact
                            ? undefined
                            : () => setSelectedCell({ row: rIdx, col: cIdx, value })
                        }
                        onKeyDown={
                          compact
                            ? undefined
                            : (e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  setSelectedCell({ row: rIdx, col: cIdx, value });
                                } else if (e.key === "Escape") {
                                  setSelectedCell(null);
                                }
                              }
                        }
                        className={`border-b border-r border-subtle align-top outline-none last:border-r-0 ${
                          compact
                            ? "max-w-[180px] truncate px-2 py-1"
                            : "max-w-[320px] cursor-pointer whitespace-pre-wrap break-words px-2.5 py-1.5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
                        } ${numeric ? "text-right tabular-nums" : "text-left"} ${
                          isSelected
                            ? "bg-accent-soft text-fg ring-1 ring-inset ring-accent"
                            : rIdx === 0
                              ? "bg-elevated font-medium text-fg group-hover/row:bg-hover"
                              : "bg-canvas text-fg group-hover/row:bg-hover"
                        }`}
                      >
                        {value}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* 紧凑模式截断提示 */}
      {truncationHint && compact && (
        <div
          data-testid="spreadsheet-truncation-notice"
          className="shrink-0 truncate border-t border-subtle bg-sidebar px-2 py-1 text-[10px] text-fg-muted"
          title={truncationHint}
        >
          {truncationHint}
        </div>
      )}

      {/* 底部工作表标签切换栏 */}
      <div
        role="tablist"
        aria-label="工作表列表"
        data-testid="spreadsheet-sheet-tabs"
        className={`slim-scroll flex shrink-0 items-center gap-1 overflow-x-auto border-t border-subtle bg-sidebar ${
          compact ? "px-1.5 py-1" : "px-2 py-1"
        }`}
      >
        {data.sheets.map((sheet, idx) => {
          const isActive = idx === safeIdx;
          return (
            <button
              key={`${sheet.name}-${idx}`}
              type="button"
              role="tab"
              aria-selected={isActive}
              data-testid={`spreadsheet-sheet-tab-${idx}`}
              onClick={() => setActiveSheetIdx(idx)}
              className={`shrink-0 cursor-pointer whitespace-nowrap rounded-md transition ${
                compact ? "px-2 py-0.5 text-[10.5px]" : "px-2.5 py-1 text-xs"
              } ${
                isActive
                  ? "bg-elevated font-medium text-fg shadow-xs ring-1 ring-subtle"
                  : "text-fg-secondary hover:bg-hover hover:text-fg"
              }`}
            >
              {sheet.name}
            </button>
          );
        })}
      </div>
    </div>
  );
};
