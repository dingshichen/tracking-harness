import React, { useEffect, useRef, useState } from "react";
import { Database, Film, Image, Mic, RefreshCw, RotateCcw, Search, Sparkles, Type, Video, Volume2, X } from "lucide-react";
import {
  MODEL_MODALITIES,
  MODEL_MODALITY_LABELS,
  type ModelCatalogEntry,
  type ModelCatalogSyncStatus,
  type ModelCatalogVendorSummary,
  type ModelModality
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button, Input, Select, Switch } from "@tracking-harness/ui/primitives";
import { formatCatalogSyncStatusLabel } from "../utils/labels.js";
import { PanelCard, TableEmptyState, TablePagination, formatDateTime } from "./AdminPrimitives.js";
import { ModelSpecSummary } from "./ModelSpecSummary.js";

const PAGE_SIZE = 25;

const INPUT_ICONS: Record<ModelModality, React.ComponentType<{ className?: string }>> = {
  text: Type,
  image: Image,
  audio: Mic,
  video: Video
};

const OUTPUT_ICONS: Record<ModelModality, React.ComponentType<{ className?: string }>> = {
  text: Type,
  image: Image,
  audio: Volume2,
  video: Film
};

export interface ModelCatalogBrowserProps {
  client: AdminControlCenterClient;
  syncStatus: ModelCatalogSyncStatus | null;
  refreshVersion?: number;
  onSyncStatusChange?: (status: ModelCatalogSyncStatus) => void;
  canWrite?: boolean;
  syncingCatalog?: boolean;
  onSyncCatalog?: () => void;
}

/**
 * 标准模型目录浏览器：基于服务端 LIMIT/OFFSET 分页与条件筛选，支持关键词、厂商、输入/输出模态与推理能力组合检索。
 * @author ding.shichen
 */
export const ModelCatalogBrowser: React.FC<ModelCatalogBrowserProps> = ({
  client,
  syncStatus,
  refreshVersion = 0,
  onSyncStatusChange,
  canWrite = false,
  syncingCatalog = false,
  onSyncCatalog
}) => {
  const [items, setItems] = useState<ModelCatalogEntry[]>([]);
  const [total, setTotal] = useState<number>(0);
  const [vendors, setVendors] = useState<ModelCatalogVendorSummary[]>([]);
  const [localSyncStatus, setLocalSyncStatus] = useState<ModelCatalogSyncStatus | null>(syncStatus);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [keyword, setKeyword] = useState("");
  const [appliedKeyword, setAppliedKeyword] = useState("");
  const [vendorFilter, setVendorFilter] = useState("");
  const [inputFilter, setInputFilter] = useState<ModelModality[]>([]);
  const [outputFilter, setOutputFilter] = useState<ModelModality[]>([]);
  const [reasoningOnly, setReasoningOnly] = useState(false);
  const [page, setPage] = useState(1);

  const reqSeqRef = useRef(0);
  const onSyncStatusChangeRef = useRef(onSyncStatusChange);
  onSyncStatusChangeRef.current = onSyncStatusChange;

  useEffect(() => {
    if (syncStatus) {
      setLocalSyncStatus(syncStatus);
    }
  }, [syncStatus]);

  useEffect(() => {
    const trimmed = keyword.trim();
    if (trimmed === appliedKeyword) return;
    const timer = setTimeout(() => {
      setAppliedKeyword(trimmed);
      setPage(1);
    }, 150);
    return () => clearTimeout(timer);
  }, [keyword, appliedKeyword]);

  useEffect(() => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);

    const run = async () => {
      try {
        const res = await client.listModelCatalog({
          ...(appliedKeyword ? { query: appliedKeyword } : {}),
          ...(vendorFilter ? { vendor: vendorFilter } : {}),
          ...(inputFilter.length > 0 ? { inputModalities: inputFilter } : {}),
          ...(outputFilter.length > 0 ? { outputModalities: outputFilter } : {}),
          ...(reasoningOnly ? { reasoningOnly: true } : {}),
          limit: PAGE_SIZE,
          offset: (page - 1) * PAGE_SIZE
        });
        if (seq !== reqSeqRef.current) return;

        const nextItems = Array.isArray(res.items) ? res.items : [];
        const nextTotal = typeof res.total === "number" ? res.total : nextItems.length;
        if (nextItems.length === 0 && page > 1 && nextTotal > 0) {
          setPage(Math.max(1, Math.ceil(nextTotal / PAGE_SIZE)));
          return;
        }
        setItems(nextItems);
        setTotal(nextTotal);
        setVendors(Array.isArray(res.vendors) ? res.vendors : []);
        if (res.syncStatus) {
          setLocalSyncStatus(res.syncStatus);
          onSyncStatusChangeRef.current?.(res.syncStatus);
        }
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    };

    void run();
  }, [
    client,
    appliedKeyword,
    vendorFilter,
    inputFilter,
    outputFilter,
    reasoningOnly,
    page,
    refreshVersion
  ]);

  const effectiveSyncStatus = localSyncStatus ?? syncStatus;
  const catalogTotalCount =
    effectiveSyncStatus?.totalModels && effectiveSyncStatus.totalModels > 0
      ? effectiveSyncStatus.totalModels
      : vendors.reduce((sum, v) => sum + v.count, 0) || total;

  const hasFilters =
    Boolean(keyword.trim()) ||
    Boolean(appliedKeyword) ||
    Boolean(vendorFilter) ||
    inputFilter.length > 0 ||
    outputFilter.length > 0 ||
    reasoningOnly;

  const toggleModality = (
    current: ModelModality[],
    setter: React.Dispatch<React.SetStateAction<ModelModality[]>>,
    mod: ModelModality
  ) => {
    setPage(1);
    setter(
      current.includes(mod)
        ? current.filter((m) => m !== mod)
        : MODEL_MODALITIES.filter((m) => m === mod || current.includes(m))
    );
  };

  const resetFilters = () => {
    setKeyword("");
    setAppliedKeyword("");
    setVendorFilter("");
    setInputFilter([]);
    setOutputFilter([]);
    setReasoningOnly(false);
    setPage(1);
  };

  return (
    <div className="space-y-3" data-testid="admin-model-catalog-browser">
      <PanelCard>
        <div className="space-y-3 text-xs">
          {/* 顶部同步状态摘要与筛选重置 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-secondary">
              <Database className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
              <span>
                共 <strong className="text-fg">{catalogTotalCount}</strong> 个标准模型
                {hasFilters ? ` · 当前命中 ${total} 个` : ""}
              </span>
              {effectiveSyncStatus?.lastSyncedAt ? (
                <span className="text-fg-muted">
                  · 同步于 {formatDateTime(effectiveSyncStatus.lastSyncedAt)}（
                  {formatCatalogSyncStatusLabel(effectiveSyncStatus.status)}）
                </span>
              ) : (
                <span className="text-fg-muted">· 内置快照</span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
              {hasFilters && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={resetFilters}
                  className="gap-1 font-normal text-fg-secondary"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>重置筛选</span>
                </Button>
              )}
              {canWrite && onSyncCatalog && (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  data-testid="admin-catalog-sync-btn"
                  disabled={syncingCatalog}
                  onClick={onSyncCatalog}
                  className="gap-1.5 whitespace-nowrap"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${syncingCatalog ? "animate-spin" : ""}`} />
                  <span>{syncingCatalog ? "同步中..." : "同步标准目录"}</span>
                </Button>
              )}
            </div>
          </div>

          {/* 关键词与厂商 */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_220px]">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setAppliedKeyword(keyword.trim());
                setPage(1);
              }}
              className="relative"
            >
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-muted" />
              <Input
                type="text"
                surface="composer"
                controlSize="md"
                fullWidth
                aria-label="搜索标准模型目录"
                data-testid="admin-catalog-search-input"
                placeholder="搜索模型名称、模型 ID、厂商或别名..."
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                className={`pl-8 ${keyword ? "pr-7" : "pr-3"}`}
              />
              {keyword && (
                <button
                  type="button"
                  aria-label="清空目录搜索"
                  onClick={() => {
                    setKeyword("");
                    setAppliedKeyword("");
                    setPage(1);
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </form>
            <Select
              aria-label="按厂商筛选标准模型目录"
              surface="composer"
              controlSize="md"
              fullWidth
              value={vendorFilter}
              onValueChange={(val) => {
                setVendorFilter(val);
                setPage(1);
              }}
              options={[
                { value: "", label: `全部厂商（${vendors.length}）` },
                ...vendors.map((v) => ({
                  value: v.id,
                  label: `${v.name}（${v.count}）`
                }))
              ]}
            />
          </div>

          {/* 输入模态 / 输出模态 / 推理能力组合筛选 */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-subtle pt-2.5">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按输入模态筛选">
              <span className="text-[11px] text-fg-muted">输入模态</span>
              {MODEL_MODALITIES.map((mod) => {
                const active = inputFilter.includes(mod);
                const Icon = INPUT_ICONS[mod];
                return (
                  <button
                    key={`filter-in-${mod}`}
                    type="button"
                    aria-pressed={active}
                    data-testid={`admin-catalog-filter-input-${mod}`}
                    onClick={() => toggleModality(inputFilter, setInputFilter, mod)}
                    className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                      active
                        ? "bg-accent text-on-solid"
                        : "bg-sidebar text-fg-secondary hover:bg-hover"
                    }`}
                  >
                    <Icon className="h-3 w-3" aria-hidden="true" />
                    <span>{MODEL_MODALITY_LABELS[mod]}</span>
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按输出模态筛选">
              <span className="text-[11px] text-fg-muted">输出模态</span>
              {MODEL_MODALITIES.map((mod) => {
                const active = outputFilter.includes(mod);
                const Icon = OUTPUT_ICONS[mod];
                return (
                  <button
                    key={`filter-out-${mod}`}
                    type="button"
                    aria-pressed={active}
                    data-testid={`admin-catalog-filter-output-${mod}`}
                    onClick={() => toggleModality(outputFilter, setOutputFilter, mod)}
                    className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                      active
                        ? "bg-accent text-on-solid"
                        : "bg-sidebar text-fg-secondary hover:bg-hover"
                    }`}
                  >
                    <Icon className="h-3 w-3" aria-hidden="true" />
                    <span>{MODEL_MODALITY_LABELS[mod]}</span>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-2">
              <Sparkles className="h-3.5 w-3.5 text-fg-muted" aria-hidden="true" />
              <span className="text-[11px] text-fg-secondary">仅看推理模型</span>
              <Switch
                aria-label="仅看推理模型"
                data-testid="admin-catalog-filter-reasoning"
                checked={reasoningOnly}
                onCheckedChange={(checked) => {
                  setReasoningOnly(checked);
                  setPage(1);
                }}
              />
            </div>
          </div>
        </div>
      </PanelCard>

      {error && (
        <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      <PanelCard>
        {loading && items.length === 0 ? (
          <div className="py-10 text-center text-xs text-fg-muted">加载标准模型目录中...</div>
        ) : items.length === 0 ? (
          <TableEmptyState
            testId="admin-catalog-empty"
            isFiltered={hasFilters}
            emptyMessage="暂无标准模型目录数据"
            onResetFilters={resetFilters}
          />
        ) : (
          <>
            <div className="divide-y divide-subtle" data-testid="admin-catalog-list">
              {items.map((entry) => {
                const pricingText =
                  entry.inputPricePerMtok > 0 || entry.outputPricePerMtok > 0
                    ? `$${entry.inputPricePerMtok}/$${entry.outputPricePerMtok} /Mtok`
                    : null;
                return (
                  <div
                    key={entry.id}
                    data-testid={`admin-catalog-row-${entry.id}`}
                    className="flex flex-col gap-1.5 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-fg">{entry.name}</span>
                        <span className="text-[11px] text-fg-muted">{entry.vendorName}</span>
                        <span className="font-code text-[11px] text-fg-muted">{entry.modelKey}</span>
                      </div>
                      <ModelSpecSummary
                        surface="card"
                        inputModalities={entry.inputModalities}
                        outputModalities={entry.outputModalities}
                        supportsVision={entry.supportsVision}
                        supportsImageGeneration={entry.supportsImageGeneration}
                        supportsVideoGeneration={entry.supportsVideoGeneration}
                        supportsReasoning={entry.supportsReasoning}
                        supportedReasoningEfforts={entry.supportedReasoningEfforts}
                        defaultReasoningEffort={entry.defaultReasoningEffort}
                        contextWindowTokens={entry.contextWindowTokens}
                        maxOutputTokens={entry.maxOutputTokens}
                        pricingText={pricingText}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <TablePagination
              page={page}
              pageSize={PAGE_SIZE}
              total={total}
              itemCount={items.length}
              loading={loading}
              onPageChange={setPage}
              testId="admin-catalog-pagination"
            />
          </>
        )}
      </PanelCard>
    </div>
  );
};
