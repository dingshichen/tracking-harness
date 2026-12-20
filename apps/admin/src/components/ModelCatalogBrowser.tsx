import React, { useMemo, useState } from "react";
import { Database, Film, Image, Mic, RefreshCw, RotateCcw, Search, Sparkles, Type, Video, Volume2 } from "lucide-react";
import {
  MODEL_MODALITIES,
  MODEL_MODALITY_LABELS,
  filterModelsByModalities,
  type ModelCatalogEntry,
  type ModelCatalogSyncStatus,
  type ModelModality
} from "@tracking-harness/protocol";
import { Button, Input, Select, Switch } from "@tracking-harness/ui/primitives";
import { formatCatalogSyncStatusLabel } from "../utils/labels.js";
import { PanelCard, TablePagination, formatDateTime } from "./AdminPrimitives.js";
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
  entries: ModelCatalogEntry[];
  syncStatus: ModelCatalogSyncStatus | null;
  canWrite: boolean;
  syncing: boolean;
  onSync: () => Promise<void> | void;
}

/**
 * 标准模型目录浏览器：支持关键词搜索、按厂商/输入模态/输出模态/是否支持推理组合筛选与分页展示。
 * @author ding.shichen
 */
export const ModelCatalogBrowser: React.FC<ModelCatalogBrowserProps> = ({
  entries,
  syncStatus,
  canWrite,
  syncing,
  onSync
}) => {
  const [keyword, setKeyword] = useState("");
  const [vendorFilter, setVendorFilter] = useState("");
  const [inputFilter, setInputFilter] = useState<ModelModality[]>([]);
  const [outputFilter, setOutputFilter] = useState<ModelModality[]>([]);
  const [reasoningOnly, setReasoningOnly] = useState(false);
  const [page, setPage] = useState(1);

  const vendors = useMemo(() => {
    const counts = new Map<string, { id: string; name: string; count: number }>();
    for (const item of entries) {
      const cur = counts.get(item.vendor) ?? {
        id: item.vendor,
        name: item.vendorName,
        count: 0
      };
      cur.count += 1;
      counts.set(item.vendor, cur);
    }
    return Array.from(counts.values()).sort((a, b) => b.count - a.count);
  }, [entries]);

  const filteredEntries = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    const byModality = filterModelsByModalities(entries, {
      ...(inputFilter.length > 0 ? { inputModalities: inputFilter } : {}),
      ...(outputFilter.length > 0 ? { outputModalities: outputFilter } : {}),
      ...(reasoningOnly ? { supportsReasoning: true } : {})
    });
    return byModality.filter((item) => {
      if (vendorFilter && item.vendor !== vendorFilter) return false;
      if (!kw) return true;
      return (
        item.id.toLowerCase().includes(kw) ||
        item.modelKey.toLowerCase().includes(kw) ||
        item.name.toLowerCase().includes(kw) ||
        item.vendor.toLowerCase().includes(kw) ||
        item.vendorName.toLowerCase().includes(kw) ||
        item.aliases.some((a) => a.toLowerCase().includes(kw))
      );
    });
  }, [entries, keyword, vendorFilter, inputFilter, outputFilter, reasoningOnly]);

  const totalPages = Math.max(1, Math.ceil(filteredEntries.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = useMemo(
    () => filteredEntries.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filteredEntries, safePage]
  );

  const hasFilters =
    Boolean(keyword.trim()) ||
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
          {/* 顶部同步摘要与检索栏 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-secondary">
              <Database className="h-3.5 w-3.5 text-accent" />
              <span>
                共 <strong className="text-fg">{entries.length}</strong> 个标准模型
                {hasFilters ? ` · 当前命中 ${filteredEntries.length} 个` : ""}
              </span>
              {syncStatus?.lastSyncedAt ? (
                <span className="text-fg-muted">
                  · 同步于 {formatDateTime(syncStatus.lastSyncedAt)}（
                  {formatCatalogSyncStatusLabel(syncStatus.status)}）
                </span>
              ) : (
                <span className="text-fg-muted">· 内置快照</span>
              )}
            </div>
            <div className="flex items-center gap-2">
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
              {canWrite && (
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  disabled={syncing}
                  onClick={() => void onSync()}
                  className="gap-1 font-normal"
                >
                  <RefreshCw className={`h-3 w-3 ${syncing ? "animate-spin" : ""}`} />
                  <span>{syncing ? "同步中..." : "同步目录"}</span>
                </Button>
              )}
            </div>
          </div>

          {/* 关键词与厂商 */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_220px]">
            <div className="relative">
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
                onChange={(e) => {
                  setKeyword(e.target.value);
                  setPage(1);
                }}
                className="pl-8"
              />
            </div>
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

      <PanelCard>
        {pageItems.length === 0 ? (
          <div
            data-testid="admin-catalog-empty"
            className="py-10 text-center text-xs text-fg-muted"
          >
            没有符合当前筛选条件的标准模型
          </div>
        ) : (
          <>
            <div className="divide-y divide-subtle" data-testid="admin-catalog-list">
              {pageItems.map((entry) => {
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
              page={safePage}
              pageSize={PAGE_SIZE}
              total={filteredEntries.length}
              itemCount={pageItems.length}
              onPageChange={setPage}
              testId="admin-catalog-pagination"
            />
          </>
        )}
      </PanelCard>
    </div>
  );
};
