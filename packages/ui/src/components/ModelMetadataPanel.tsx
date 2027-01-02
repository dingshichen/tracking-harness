import React, { useMemo, useState } from "react";
import {
  Database,
  Film,
  Image,
  Link2,
  Loader2,
  Mic,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Type,
  Unlink,
  Video,
  Volume2
} from "lucide-react";
import {
  MODEL_MODALITIES,
  MODEL_MODALITY_LABELS,
  REASONING_EFFORTS,
  formatContextWindowTokens,
  pickDefaultReasoningEffort,
  resolveModelDisplayedReasoningEffort,
  resolveModelInputModalities,
  resolveModelOutputModalities,
  resolveModelSupportedReasoningEfforts,
  sortUniqueReasoningEfforts,
  type LlmProviderId,
  type ModelCatalogEntry,
  type ModelCatalogSyncStatus,
  type ModelConfig,
  type ModelModality,
  type ReasoningEffort
} from "@tracking-harness/protocol";
import { Select, Switch } from "../primitives/index.js";
import { formatReasoningEffortLabel } from "../utils/labels.js";

const ALL_EFFORTS: readonly ReasoningEffort[] = REASONING_EFFORTS;

const INPUT_MODALITY_ICONS: Record<ModelModality, React.ComponentType<{ className?: string }>> = {
  text: Type,
  image: Image,
  audio: Mic,
  video: Video
};

const OUTPUT_MODALITY_ICONS: Record<ModelModality, React.ComponentType<{ className?: string }>> = {
  text: Type,
  image: Image,
  audio: Volume2,
  video: Film
};

function findBestLocalCatalogMatch(
  catalog: ModelCatalogEntry[],
  rawModelKey: string,
  providerType: LlmProviderId
): ModelCatalogEntry | undefined {
  const kw = rawModelKey.trim().toLowerCase();
  if (!kw) return undefined;
  const tail = kw.includes("/") ? kw.slice(kw.lastIndexOf("/") + 1) : kw;
  const normalized = tail
    .replace(/:(free|thinking|extended|beta|latest)$/g, "")
    .replace(/-\d{8}$/, "")
    .replace(/-\d{4}-\d{2}-\d{2}$/, "")
    .replace(/@\d{8}$/, "");

  const exact = catalog.find(
    (item) =>
      item.id.toLowerCase() === kw ||
      item.modelKey.toLowerCase() === kw ||
      item.aliases.some((a) => a.toLowerCase() === kw)
  );
  if (exact) return exact;

  const byNormalized = catalog.filter(
    (item) =>
      item.modelKey.toLowerCase() === normalized ||
      item.aliases.some((a) => a.toLowerCase() === normalized)
  );
  if (byNormalized.length > 0) {
    return (
      byNormalized.find((item) => item.suggestedProviderTypes.includes(providerType)) ??
      byNormalized[0]
    );
  }
  return undefined;
}

/**
 * 知名大模型元数据目录同步状态栏。
 * @author ding.shichen
 */
export const ModelCatalogSyncBar: React.FC<{
  catalogCount: number;
  syncStatus: ModelCatalogSyncStatus | null;
  syncing: boolean;
  onSync: () => Promise<void> | void;
}> = ({ catalogCount, syncStatus, syncing, onSync }) => {
  const [notice, setNotice] = useState<string | null>(null);

  const handleSyncClick = async () => {
    setNotice(null);
    try {
      await onSync();
      setNotice("目录已同步");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-subtle bg-sidebar px-3 py-2 text-[11px]">
      <div className="flex items-center gap-2 text-fg-secondary">
        <Database className="h-3.5 w-3.5 shrink-0 text-accent" />
        <span>
          已知模型目录：<strong>{syncStatus?.totalModels || catalogCount}</strong>
          {syncStatus?.lastSyncedAt
            ? ` · 同步于 ${new Date(syncStatus.lastSyncedAt).toLocaleString("zh-CN")}`
            : " · 内置快照"}
          {notice ? ` · ${notice}` : ""}
        </span>
      </div>
      <button
        type="button"
        aria-label="同步模型目录"
        disabled={syncing}
        onClick={() => void handleSyncClick()}
        className="flex items-center gap-1 rounded-lg border border-subtle bg-elevated px-2.5 py-1 text-[11px] font-medium hover:bg-hover disabled:opacity-50"
      >
        {syncing ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
        <span>{syncing ? "正在同步..." : "同步目录"}</span>
      </button>
    </div>
  );
};

/**
 * 统一展示模型输入/输出模态图标、最大上下文、推理支持与关联目录徽标。
 * @author ding.shichen
 */
export const ModelCapabilityBadges: React.FC<{
  inputModalities?: readonly unknown[] | null;
  outputModalities?: readonly unknown[] | null;
  supportsVision?: boolean;
  supportsImageGeneration?: boolean;
  supportsVideoGeneration?: boolean;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
  supportsReasoning?: boolean;
  supportedReasoningEfforts?: ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort | null;
  catalogModelId?: string | null;
}> = ({
  inputModalities,
  outputModalities,
  supportsVision,
  supportsImageGeneration,
  supportsVideoGeneration,
  contextWindowTokens,
  maxOutputTokens,
  supportsReasoning,
  supportedReasoningEfforts,
  defaultReasoningEffort,
  catalogModelId
}) => {
  const inputs = resolveModelInputModalities({ inputModalities, supportsVision });
  const outputs = resolveModelOutputModalities({
    outputModalities,
    supportsImageGeneration,
    supportsVideoGeneration
  });
  const inputTitle = `输入模态：${inputs.map((m) => MODEL_MODALITY_LABELS[m]).join("、")}`;
  const outputTitle = `输出模态：${outputs.map((m) => MODEL_MODALITY_LABELS[m]).join("、")}`;

  const reasoningLabel =
    supportedReasoningEfforts && supportedReasoningEfforts.length > 0
      ? supportedReasoningEfforts.map((eff) => formatReasoningEffortLabel(eff)).join("/")
      : "支持推理";
  const reasoningTitle = supportsReasoning
    ? [
        `支持推理（${reasoningLabel}）`,
        defaultReasoningEffort ? `默认：${formatReasoningEffortLabel(defaultReasoningEffort)}` : null
      ]
        .filter(Boolean)
        .join(" · ")
    : undefined;

  return (
    <div className="flex flex-wrap items-center gap-1 text-[10px]">
      <span
        title={inputTitle}
        aria-label={inputTitle}
        className="inline-flex items-center gap-1 rounded bg-sidebar px-1.5 py-0.5 text-fg-secondary"
      >
        <span className="text-fg-muted">输入</span>
        {inputs.map((mod) => {
          const Icon = INPUT_MODALITY_ICONS[mod];
          return <Icon key={`in-${mod}`} className="h-2.5 w-2.5" aria-hidden="true" />;
        })}
      </span>

      <span
        title={outputTitle}
        aria-label={outputTitle}
        className="inline-flex items-center gap-1 rounded bg-sidebar px-1.5 py-0.5 text-fg-secondary"
      >
        <span className="text-fg-muted">输出</span>
        {outputs.map((mod) => {
          const Icon = OUTPUT_MODALITY_ICONS[mod];
          return <Icon key={`out-${mod}`} className="h-2.5 w-2.5" aria-hidden="true" />;
        })}
      </span>

      {contextWindowTokens && (
        <span
          title={`上下文窗口：${contextWindowTokens.toLocaleString("zh-CN")} Token`}
          className="font-code rounded bg-sidebar px-1.5 py-0.5 text-fg-secondary"
        >
          上下文 {formatContextWindowTokens(contextWindowTokens)}
        </span>
      )}
      {maxOutputTokens && (
        <span
          title={`最大输出：${maxOutputTokens.toLocaleString("zh-CN")} Token`}
          className="font-code rounded bg-sidebar px-1.5 py-0.5 text-fg-muted"
        >
          最大输出 {formatContextWindowTokens(maxOutputTokens)}
        </span>
      )}
      {supportsReasoning && (
        <span
          title={reasoningTitle}
          className="inline-flex items-center gap-0.5 rounded bg-accent-soft px-1.5 py-0.5 text-accent"
        >
          <Sparkles className="h-2.5 w-2.5" />
          <span>{reasoningLabel}</span>
        </span>
      )}
      {catalogModelId && (
        <span className="font-code inline-flex items-center gap-0.5 rounded bg-sidebar px-1.5 py-0.5 text-fg-muted">
          <Link2 className="h-2.5 w-2.5" />
          <span>{catalogModelId}</span>
        </span>
      )}
    </div>
  );
};

export interface CustomModelSubmitPayload {
  model: string;
  label?: string;
  catalogModelId: string | null;
  inputModalities: ModelModality[];
  outputModalities: ModelModality[];
  supportsVision: boolean;
  supportsImageGeneration: boolean;
  supportsVideoGeneration: boolean;
  contextWindowTokens: number;
  maxOutputTokens: number;
  supportsReasoning: boolean;
  supportedReasoningEfforts: ReasoningEffort[];
  reasoningEffortWireMap?: ModelConfig["reasoningEffortWireMap"];
  reasoningEffort: ReasoningEffort;
  enabled: boolean;
}

/**
 * 本地/自定义模型配置编辑器：支持搜索关联知名模型自动带出输入/输出模态、推理与上下文参数，并支持用户自由覆写。
 * @author ding.shichen
 */
export const CustomModelEditorForm: React.FC<{
  mode: "create" | "edit";
  providerName: string;
  providerType: LlmProviderId;
  catalog: ModelCatalogEntry[];
  initialModel?: ModelConfig;
  onSubmit: (payload: CustomModelSubmitPayload) => Promise<void> | void;
  onCancel?: () => void;
}> = ({ mode, providerName, providerType, catalog, initialModel, onSubmit, onCancel }) => {
  const initialInputs = resolveModelInputModalities({
    inputModalities: initialModel?.inputModalities,
    supportsVision: initialModel?.supportsVision
  });
  const initialOutputs = resolveModelOutputModalities({
    outputModalities: initialModel?.outputModalities,
    supportsImageGeneration: initialModel?.supportsImageGeneration,
    supportsVideoGeneration: initialModel?.supportsVideoGeneration
  });
  const initialSupportsReasoning = Boolean(initialModel?.supportsReasoning);
  const initialEfforts = initialSupportsReasoning
    ? resolveModelSupportedReasoningEfforts({
        provider: initialModel?.provider ?? providerType,
        model: initialModel?.model,
        supportsReasoning: true,
        supportedReasoningEfforts:
          initialModel?.supportedReasoningEfforts &&
          initialModel.supportedReasoningEfforts.length > 0
            ? initialModel.reasoningEffort &&
              !initialModel.supportedReasoningEfforts.includes(initialModel.reasoningEffort)
              ? [...initialModel.supportedReasoningEfforts, initialModel.reasoningEffort]
              : initialModel.supportedReasoningEfforts
            : ["low", "medium", "high"]
      })
    : [];

  const [modelKey, setModelKey] = useState(initialModel?.model ?? "");
  const [label, setLabel] = useState(initialModel?.label ?? "");
  const [catalogModelId, setCatalogModelId] = useState<string | null>(
    initialModel?.catalogModelId ?? null
  );
  const [inputModalities, setInputModalities] = useState<ModelModality[]>(initialInputs);
  const [outputModalities, setOutputModalities] = useState<ModelModality[]>(initialOutputs);
  const [contextWindowTokens, setContextWindowTokens] = useState<number>(
    initialModel?.contextWindowTokens ?? 128_000
  );
  const [maxOutputTokens, setMaxOutputTokens] = useState<number>(
    initialModel?.maxOutputTokens ?? 16_384
  );
  const [supportsReasoning, setSupportsReasoning] = useState<boolean>(initialSupportsReasoning);
  const [supportedEfforts, setSupportedEfforts] = useState<ReasoningEffort[]>(initialEfforts);
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(
    initialSupportsReasoning
      ? (resolveModelDisplayedReasoningEffort({
          provider: initialModel?.provider ?? providerType,
          model: initialModel?.model,
          supportsReasoning: true,
          supportedReasoningEfforts: initialEfforts,
          reasoningEffort: initialModel?.reasoningEffort
        }) ??
          pickDefaultReasoningEffort(initialEfforts, initialModel?.reasoningEffort) ??
          "high")
      : (initialModel?.reasoningEffort ?? "off")
  );
  const [advancedOpen, setAdvancedOpen] = useState(mode === "edit");
  const [catalogSearch, setCatalogSearch] = useState("");
  const [vendorFilter, setVendorFilter] = useState("");
  const [busy, setBusy] = useState(false);

  const vendors = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of catalog) {
      if (!map.has(item.vendor)) map.set(item.vendor, item.vendorName);
    }
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [catalog]);

  const filteredCatalog = useMemo(() => {
    const kw = catalogSearch.trim().toLowerCase();
    return catalog
      .filter((item) => {
        if (vendorFilter && item.vendor !== vendorFilter) return false;
        if (!kw) return true;
        return (
          item.id.toLowerCase().includes(kw) ||
          item.modelKey.toLowerCase().includes(kw) ||
          item.name.toLowerCase().includes(kw) ||
          item.vendorName.toLowerCase().includes(kw) ||
          item.aliases.some((a) => a.toLowerCase().includes(kw))
        );
      })
      .slice(0, 120);
  }, [catalog, catalogSearch, vendorFilter]);

  const linkedCatalogEntry = useMemo(
    () => (catalogModelId ? catalog.find((c) => c.id === catalogModelId) : undefined),
    [catalog, catalogModelId]
  );

  const recommendedMatch = useMemo(() => {
    if (catalogModelId) return undefined;
    return findBestLocalCatalogMatch(catalog, modelKey, providerType);
  }, [catalog, catalogModelId, modelKey, providerType]);

  const applyCatalogPreset = (entry: ModelCatalogEntry) => {
    setCatalogModelId(entry.id);
    setInputModalities(resolveModelInputModalities(entry));
    setOutputModalities(resolveModelOutputModalities(entry));
    setContextWindowTokens(entry.contextWindowTokens);
    setMaxOutputTokens(entry.maxOutputTokens);
    setSupportsReasoning(entry.supportsReasoning);
    const nextEfforts: ReasoningEffort[] = entry.supportsReasoning
      ? sortUniqueReasoningEfforts(
          entry.supportedReasoningEfforts.length > 0
            ? entry.supportedReasoningEfforts
            : ["low", "medium", "high"]
        )
      : [];
    setSupportedEfforts(nextEfforts);
    if (entry.supportsReasoning) {
      setReasoningEffort(
        pickDefaultReasoningEffort(nextEfforts, entry.defaultReasoningEffort) ?? "high"
      );
    }
    if (!label.trim()) {
      setLabel(entry.name);
    }
    setAdvancedOpen(true);
  };

  const toggleInputModality = (mod: ModelModality) => {
    const exists = inputModalities.includes(mod);
    if (exists && inputModalities.length <= 1) return;
    setInputModalities(
      exists
        ? inputModalities.filter((m) => m !== mod)
        : MODEL_MODALITIES.filter((m) => m === mod || inputModalities.includes(m))
    );
  };

  const toggleOutputModality = (mod: ModelModality) => {
    const exists = outputModalities.includes(mod);
    if (exists && outputModalities.length <= 1) return;
    setOutputModalities(
      exists
        ? outputModalities.filter((m) => m !== mod)
        : MODEL_MODALITIES.filter((m) => m === mod || outputModalities.includes(m))
    );
  };

  const toggleEffort = (effort: ReasoningEffort) => {
    const exists = supportedEfforts.includes(effort);
    if (exists && supportedEfforts.length <= 1) return;
    const next = exists
      ? supportedEfforts.filter((e) => e !== effort)
      : ALL_EFFORTS.filter((e) => e === effort || supportedEfforts.includes(e));
    setSupportedEfforts(next);
    if (!next.includes(reasoningEffort)) {
      setReasoningEffort(pickDefaultReasoningEffort(next) ?? next[next.length - 1] ?? "high");
    }
  };

  const submitForm = async () => {
    const cleanModel = modelKey.trim();
    if (!cleanModel) return;
    setBusy(true);
    try {
      const normalizedEfforts = supportsReasoning
        ? sortUniqueReasoningEfforts(
            supportedEfforts.length > 0 ? supportedEfforts : ["low", "medium", "high"]
          )
        : [];
      const activeEffort = supportsReasoning
        ? (pickDefaultReasoningEffort(normalizedEfforts, reasoningEffort) ?? "high")
        : "off";

      await onSubmit({
        model: cleanModel,
        label: label.trim() || cleanModel,
        catalogModelId: catalogModelId || null,
        inputModalities,
        outputModalities,
        supportsVision: inputModalities.includes("image"),
        supportsImageGeneration: outputModalities.includes("image"),
        supportsVideoGeneration: outputModalities.includes("video"),
        contextWindowTokens: Math.max(1024, Math.floor(Number(contextWindowTokens) || 128_000)),
        maxOutputTokens: Math.max(256, Math.floor(Number(maxOutputTokens) || 16_384)),
        supportsReasoning,
        supportedReasoningEfforts: normalizedEfforts,
        ...(supportsReasoning && initialModel?.reasoningEffortWireMap
          ? { reasoningEffortWireMap: initialModel.reasoningEffortWireMap }
          : {}),
        reasoningEffort: activeEffort,
        enabled: initialModel?.enabled ?? true
      });
      if (mode === "create") {
        setModelKey("");
        setLabel("");
        setCatalogModelId(null);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 rounded-lg border border-subtle bg-elevated p-2 text-[11px]">
      <div className="flex flex-wrap items-center gap-1.5">
        <input
          type="text"
          aria-label={
            mode === "create"
              ? `为 ${providerName} 添加自定义模型`
              : `编辑模型 ID ${modelKey}`
          }
          placeholder="手动输入模型 ID（例如 gpt-4o、my-proxy/claude-sonnet）"
          value={modelKey}
          disabled={mode === "edit"}
          onChange={(e) => setModelKey(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && modelKey.trim()) {
              e.preventDefault();
              void submitForm();
            }
          }}
          className="font-code min-w-[180px] flex-1 rounded-lg bg-sidebar px-2.5 py-1 outline-none disabled:opacity-60"
        />

        {mode === "create" && (
          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            className="rounded-lg bg-sidebar px-2 py-1 text-fg-secondary hover:bg-hover"
          >
            {advancedOpen ? "收起选项" : "关联目录与参数"}
          </button>
        )}

        <button
          type="button"
          disabled={busy || !modelKey.trim()}
          onClick={() => void submitForm()}
          className={`flex items-center gap-1 rounded-lg border border-subtle px-2.5 py-1 font-medium hover:bg-hover disabled:opacity-40 ${
            mode === "edit" ? "bg-accent text-on-solid" : "bg-sidebar text-fg"
          }`}
        >
          {mode === "create" && <Plus className="h-3 w-3" />}
          <span>{mode === "edit" ? "保存" : "添加"}</span>
        </button>

        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg px-2 py-1 text-fg-secondary hover:bg-hover"
          >
            取消
          </button>
        )}
      </div>

      {recommendedMatch && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-accent-soft px-2.5 py-1">
          <span>
            已匹配已知模型：<strong>{recommendedMatch.name}</strong>（上下文{" "}
            {formatContextWindowTokens(recommendedMatch.contextWindowTokens)}）
          </span>
          <button
            type="button"
            onClick={() => applyCatalogPreset(recommendedMatch)}
            className="rounded bg-accent px-2 py-0.5 font-medium text-on-solid"
          >
            关联并自动填充
          </button>
        </div>
      )}

      {(advancedOpen || mode === "edit") && (
        <div className="space-y-2 border-t border-subtle pt-1.5">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <Select
              aria-label="按厂商筛选目录"
              surface="sidebar"
              controlSize="xs"
              fullWidth
              value={vendorFilter}
              onValueChange={(val) => setVendorFilter(val)}
              options={[
                { value: "", label: `全部厂商（${catalog.length}）` },
                ...vendors.map((v) => ({ value: v.id, label: v.name }))
              ]}
            />
            <input
              type="text"
              aria-label="搜索已知模型"
              placeholder="搜索已知模型..."
              value={catalogSearch}
              onChange={(e) => setCatalogSearch(e.target.value)}
              className="rounded-lg bg-sidebar px-2 py-1 outline-none"
            />
            <Select
              aria-label={`为 ${providerName} 关联已知模型`}
              surface="sidebar"
              controlSize="xs"
              fullWidth
              value={catalogModelId ?? ""}
              onValueChange={(id) => {
                if (!id) {
                  setCatalogModelId(null);
                  return;
                }
                const found = catalog.find((c) => c.id === id);
                if (found) applyCatalogPreset(found);
              }}
              options={[
                { value: "", label: "不关联已知模型（自定义）" },
                ...filteredCatalog.map((item) => ({
                  value: item.id,
                  label: `${item.vendorName} / ${item.name}（${formatContextWindowTokens(item.contextWindowTokens)}${
                    item.supportsReasoning ? " · 推理" : ""
                  }）`
                }))
              ]}
            />
          </div>

          {linkedCatalogEntry && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px]">
              <span className="text-fg-secondary">
                已关联：<strong>{linkedCatalogEntry.name}</strong>（{linkedCatalogEntry.id}）
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => applyCatalogPreset(linkedCatalogEntry)}
                  className="inline-flex items-center gap-1 rounded bg-sidebar px-1.5 py-0.5 hover:bg-hover"
                >
                  <RotateCcw className="h-2.5 w-2.5" />
                  <span>从目录重新填充</span>
                </button>
                <button
                  type="button"
                  onClick={() => setCatalogModelId(null)}
                  className="inline-flex items-center gap-1 rounded bg-sidebar px-1.5 py-0.5 hover:bg-hover"
                >
                  <Unlink className="h-2.5 w-2.5" />
                  <span>取消关联</span>
                </button>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div>
              <label className="mb-0.5 block text-[10px] text-fg-muted">显示名称</label>
              <input
                type="text"
                aria-label="模型显示名称"
                placeholder={modelKey || "显示名称"}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                className="w-full rounded bg-sidebar px-2 py-1 outline-none"
              />
            </div>
            <div>
              <label className="mb-0.5 block text-[10px] text-fg-muted">
                上下文窗口（{formatContextWindowTokens(contextWindowTokens)}）
              </label>
              <input
                type="number"
                min={1024}
                step={1}
                aria-label="最大上下文 Token 数"
                value={contextWindowTokens}
                onChange={(e) => setContextWindowTokens(Number(e.target.value))}
                className="font-code w-full rounded bg-sidebar px-2 py-1 outline-none"
              />
            </div>
            <div>
              <label className="mb-0.5 block text-[10px] text-fg-muted">
                最大输出（{formatContextWindowTokens(maxOutputTokens)}）
              </label>
              <input
                type="number"
                min={256}
                step={1}
                aria-label="最大输出 Token 数"
                value={maxOutputTokens}
                onChange={(e) => setMaxOutputTokens(Number(e.target.value))}
                className="font-code w-full rounded bg-sidebar px-2 py-1 outline-none"
              />
            </div>
          </div>

          <div className="space-y-1.5 rounded-lg bg-sidebar px-2 py-1.5">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="输入模态">
              <span className="text-fg-muted">输入模态：</span>
              {MODEL_MODALITIES.map((mod) => {
                const active = inputModalities.includes(mod);
                const Icon = INPUT_MODALITY_ICONS[mod];
                return (
                  <button
                    key={`local-in-${mod}`}
                    type="button"
                    aria-label={`输入模态：${MODEL_MODALITY_LABELS[mod]}`}
                    aria-pressed={active}
                    disabled={active && inputModalities.length <= 1}
                    onClick={() => toggleInputModality(mod)}
                    className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium disabled:cursor-not-allowed ${
                      active ? "bg-accent text-on-solid" : "bg-elevated text-fg-secondary"
                    }`}
                  >
                    <Icon className="h-2.5 w-2.5" aria-hidden="true" />
                    <span>{MODEL_MODALITY_LABELS[mod]}</span>
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="输出模态">
              <span className="text-fg-muted">输出模态：</span>
              {MODEL_MODALITIES.map((mod) => {
                const active = outputModalities.includes(mod);
                const Icon = OUTPUT_MODALITY_ICONS[mod];
                return (
                  <button
                    key={`local-out-${mod}`}
                    type="button"
                    aria-label={`输出模态：${MODEL_MODALITY_LABELS[mod]}`}
                    aria-pressed={active}
                    disabled={active && outputModalities.length <= 1}
                    onClick={() => toggleOutputModality(mod)}
                    className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium disabled:cursor-not-allowed ${
                      active ? "bg-accent text-on-solid" : "bg-elevated text-fg-secondary"
                    }`}
                  >
                    <Icon className="h-2.5 w-2.5" aria-hidden="true" />
                    <span>{MODEL_MODALITY_LABELS[mod]}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 rounded-lg bg-sidebar px-2 py-1.5">
            <span className="inline-flex items-center gap-1.5">
              <Sparkles className="h-3 w-3 text-fg-secondary" />
              <span>支持推理</span>
            </span>
            <Switch
              aria-label="支持推理"
              checked={supportsReasoning}
              onCheckedChange={(checked) => {
                setSupportsReasoning(checked);
                if (checked && supportedEfforts.length === 0) {
                  setSupportedEfforts(["low", "medium", "high"]);
                  setReasoningEffort("high");
                }
              }}
            />
          </div>

          {supportsReasoning && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-sidebar px-2 py-1.5">
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-fg-muted">推理档位：</span>
                {ALL_EFFORTS.map((eff) => {
                  const active = supportedEfforts.includes(eff);
                  return (
                    <button
                      key={eff}
                      type="button"
                      aria-pressed={active}
                      disabled={active && supportedEfforts.length <= 1}
                      onClick={() => toggleEffort(eff)}
                      className={`rounded px-1.5 py-0.5 text-[10.5px] font-medium disabled:cursor-not-allowed ${
                        active ? "bg-accent text-on-solid" : "bg-elevated text-fg-secondary"
                      }`}
                    >
                      {formatReasoningEffortLabel(eff)}
                    </button>
                  );
                })}
              </div>
              <div className="flex items-center gap-1">
                <span className="text-fg-muted">默认：</span>
                <Select
                  aria-label="默认推理深度"
                  surface="elevated"
                  controlSize="xs"
                  alignWidth="content"
                  value={reasoningEffort}
                  onValueChange={(val) => setReasoningEffort(val as ReasoningEffort)}
                  className="py-0.5"
                  options={(supportedEfforts.length > 0 ? supportedEfforts : ALL_EFFORTS).map((eff) => ({
                    value: eff,
                    label: eff === "off" ? "关闭（快速）" : formatReasoningEffortLabel(eff)
                  }))}
                />
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
