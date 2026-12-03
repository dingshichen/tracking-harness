import React, { useMemo, useState } from "react";
import { Eye, Film, Image, Link2, RotateCcw, Sparkles, Unlink } from "lucide-react";
import type {
  ControlModelUpsertInput,
  ImageGenerationConfig,
  ImageGenerationQuality,
  LlmProviderId,
  ModelCatalogEntry,
  ReasoningEffort,
  VideoGenerationConfig
} from "@tracking-harness/protocol";
import { Button, Select, Switch } from "@tracking-harness/ui/primitives";
import { formatImageQualityLabel, formatReasoningEffortLabel } from "../utils/labels.js";

const ALL_EFFORTS: ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

const IMAGE_RESOLUTION_OPTIONS = [
  { value: "", label: "不指定" },
  { value: "1024x1024", label: "1024×1024" },
  { value: "1536x1024", label: "1536×1024（横向）" },
  { value: "1024x1536", label: "1024×1536（纵向）" },
  { value: "2K", label: "2K" },
  { value: "4K", label: "4K" }
];

const IMAGE_ASPECT_RATIO_OPTIONS = [
  { value: "", label: "不指定" },
  { value: "1:1", label: "1:1" },
  { value: "16:9", label: "16:9" },
  { value: "9:16", label: "9:16" },
  { value: "4:3", label: "4:3" },
  { value: "3:4", label: "3:4" }
];

const IMAGE_QUALITY_OPTIONS: Array<{ value: "" | ImageGenerationQuality; label: string }> = [
  { value: "", label: "不指定" },
  { value: "low", label: formatImageQualityLabel("low") },
  { value: "medium", label: formatImageQualityLabel("medium") },
  { value: "high", label: formatImageQualityLabel("high") },
  { value: "standard", label: formatImageQualityLabel("standard") },
  { value: "hd", label: formatImageQualityLabel("hd") }
];

const VIDEO_RESOLUTION_OPTIONS = [
  { value: "", label: "不指定" },
  { value: "480p", label: "480p" },
  { value: "720p", label: "720p" },
  { value: "1080p", label: "1080p" },
  { value: "4K", label: "4K" }
];

const VIDEO_ASPECT_RATIO_OPTIONS = [
  { value: "", label: "不指定" },
  { value: "16:9", label: "16:9" },
  { value: "9:16", label: "9:16" },
  { value: "1:1", label: "1:1" },
  { value: "4:3", label: "4:3" },
  { value: "3:4", label: "3:4" }
];

function findBestCatalogMatch(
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

function buildImageGenerationConfig(draft: {
  resolution: string;
  aspectRatio: string;
  quality: string;
  maxCount: string;
}): ImageGenerationConfig | null {
  const cfg: ImageGenerationConfig = {};
  if (draft.resolution.trim()) cfg.defaultResolution = draft.resolution.trim();
  if (draft.aspectRatio.trim()) cfg.defaultAspectRatio = draft.aspectRatio.trim();
  if (draft.quality.trim()) cfg.defaultQuality = draft.quality.trim() as ImageGenerationQuality;
  const parsedCount = Math.floor(Number(draft.maxCount));
  if (draft.maxCount.trim() && Number.isFinite(parsedCount) && parsedCount >= 1) {
    cfg.maxCount = Math.min(16, parsedCount);
  }
  return Object.keys(cfg).length > 0 ? cfg : null;
}

function buildVideoGenerationConfig(draft: {
  resolution: string;
  aspectRatio: string;
  durationSeconds: string;
  fps: string;
}): VideoGenerationConfig | null {
  const cfg: VideoGenerationConfig = {};
  if (draft.resolution.trim()) cfg.defaultResolution = draft.resolution.trim();
  if (draft.aspectRatio.trim()) cfg.defaultAspectRatio = draft.aspectRatio.trim();
  const parsedDuration = Math.floor(Number(draft.durationSeconds));
  if (draft.durationSeconds.trim() && Number.isFinite(parsedDuration) && parsedDuration >= 1) {
    cfg.defaultDurationSeconds = Math.min(600, parsedDuration);
  }
  const parsedFps = Math.floor(Number(draft.fps));
  if (draft.fps.trim() && Number.isFinite(parsedFps) && parsedFps >= 1) {
    cfg.defaultFps = Math.min(120, parsedFps);
  }
  return Object.keys(cfg).length > 0 ? cfg : null;
}

export interface ModelMetadataEditorProps {
  mode: "create" | "edit";
  providerId: string;
  providerType: LlmProviderId;
  catalog: ModelCatalogEntry[];
  initialValue?: Partial<ControlModelUpsertInput>;
  submitLabel?: string;
  onSubmit: (input: ControlModelUpsertInput) => Promise<void> | void;
  onCancel?: () => void;
}

/**
 * 组织模型元数据编辑器：单列竖排布局，支持本地搜索过滤关联已知大模型、最高推理强度与生图/生视频参数配置。
 * @author ding.shichen
 */
export const ModelMetadataEditor: React.FC<ModelMetadataEditorProps> = ({
  mode,
  providerId,
  providerType,
  catalog,
  initialValue,
  submitLabel,
  onSubmit,
  onCancel
}) => {
  const [modelKey, setModelKey] = useState(initialValue?.modelKey ?? "");
  const [label, setLabel] = useState(initialValue?.label ?? "");
  const [catalogModelId, setCatalogModelId] = useState<string | null>(
    initialValue?.catalogModelId ?? null
  );
  const [supportsVision, setSupportsVision] = useState<boolean>(
    initialValue?.supportsVision ?? false
  );
  const [contextWindowTokens, setContextWindowTokens] = useState<number>(
    initialValue?.contextWindowTokens ?? 128_000
  );
  const [maxOutputTokens, setMaxOutputTokens] = useState<number>(
    initialValue?.maxOutputTokens ?? 16_384
  );
  const [supportsReasoning, setSupportsReasoning] = useState<boolean>(
    initialValue?.supportsReasoning ?? false
  );
  const [supportedEfforts, setSupportedEfforts] = useState<ReasoningEffort[]>(
    initialValue?.supportedReasoningEfforts && initialValue.supportedReasoningEfforts.length > 0
      ? initialValue.supportedReasoningEfforts
      : initialValue?.supportsReasoning
        ? ["low", "medium", "high"]
        : []
  );
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(
    initialValue?.reasoningEffort ?? "high"
  );
  const [supportsImageGeneration, setSupportsImageGeneration] = useState<boolean>(
    initialValue?.supportsImageGeneration ?? false
  );
  const [imgResolution, setImgResolution] = useState<string>(
    initialValue?.imageGenerationConfig?.defaultResolution ?? ""
  );
  const [imgAspectRatio, setImgAspectRatio] = useState<string>(
    initialValue?.imageGenerationConfig?.defaultAspectRatio ?? ""
  );
  const [imgQuality, setImgQuality] = useState<string>(
    initialValue?.imageGenerationConfig?.defaultQuality ?? ""
  );
  const [imgMaxCount, setImgMaxCount] = useState<string>(
    initialValue?.imageGenerationConfig?.maxCount != null
      ? String(initialValue.imageGenerationConfig.maxCount)
      : ""
  );
  const [supportsVideoGeneration, setSupportsVideoGeneration] = useState<boolean>(
    initialValue?.supportsVideoGeneration ?? false
  );
  const [vidResolution, setVidResolution] = useState<string>(
    initialValue?.videoGenerationConfig?.defaultResolution ?? ""
  );
  const [vidAspectRatio, setVidAspectRatio] = useState<string>(
    initialValue?.videoGenerationConfig?.defaultAspectRatio ?? ""
  );
  const [vidDurationSeconds, setVidDurationSeconds] = useState<string>(
    initialValue?.videoGenerationConfig?.defaultDurationSeconds != null
      ? String(initialValue.videoGenerationConfig.defaultDurationSeconds)
      : ""
  );
  const [vidFps, setVidFps] = useState<string>(
    initialValue?.videoGenerationConfig?.defaultFps != null
      ? String(initialValue.videoGenerationConfig.defaultFps)
      : ""
  );
  const [inputPrice, setInputPrice] = useState<string>(
    String(initialValue?.inputPricePerMtok ?? 0)
  );
  const [outputPrice, setOutputPrice] = useState<string>(
    String(initialValue?.outputPricePerMtok ?? 0)
  );
  const [saving, setSaving] = useState(false);

  const linkedCatalogEntry = useMemo(
    () => (catalogModelId ? catalog.find((c) => c.id === catalogModelId) : undefined),
    [catalog, catalogModelId]
  );

  const recommendedMatch = useMemo(() => {
    if (catalogModelId) return undefined;
    return findBestCatalogMatch(catalog, modelKey, providerType);
  }, [catalog, catalogModelId, modelKey, providerType]);

  const catalogOptions = useMemo(
    () => [
      { value: "", label: "不关联（完全自定义）", searchKeywords: "custom 自定义 不关联" },
      ...catalog.map((item) => ({
        value: item.id,
        label: `${item.vendorName} / ${item.name} (${Math.round(item.contextWindowTokens / 1000)}K${
          item.supportsVision ? " · 读图" : ""
        }${item.supportsReasoning ? " · 推理" : ""}${
          item.supportsImageGeneration ? " · 生图" : ""
        }${item.supportsVideoGeneration ? " · 生视频" : ""})`,
        searchKeywords: `${item.vendorName} ${item.vendor} ${item.name} ${item.id} ${item.modelKey} ${item.aliases.join(" ")}`
      }))
    ],
    [catalog]
  );

  const applyCatalogPreset = (entry: ModelCatalogEntry) => {
    setCatalogModelId(entry.id);
    setSupportsVision(entry.supportsVision);
    if (entry.supportsImageGeneration !== undefined) {
      setSupportsImageGeneration(entry.supportsImageGeneration);
    }
    if (entry.supportsVideoGeneration !== undefined) {
      setSupportsVideoGeneration(entry.supportsVideoGeneration);
    }
    setContextWindowTokens(entry.contextWindowTokens);
    setMaxOutputTokens(entry.maxOutputTokens);
    setSupportsReasoning(entry.supportsReasoning);
    const nextEfforts: ReasoningEffort[] = entry.supportsReasoning
      ? entry.supportedReasoningEfforts.length > 0
        ? [...entry.supportedReasoningEfforts]
        : ["low", "medium", "high"]
      : [];
    setSupportedEfforts(nextEfforts);
    if (entry.supportsReasoning) {
      setReasoningEffort(
        entry.defaultReasoningEffort && nextEfforts.includes(entry.defaultReasoningEffort)
          ? entry.defaultReasoningEffort
          : (nextEfforts[nextEfforts.length - 1] ?? "high")
      );
    }
    setInputPrice(String(entry.inputPricePerMtok));
    setOutputPrice(String(entry.outputPricePerMtok));
    if (!label.trim()) {
      setLabel(entry.name);
    }
  };

  const toggleEffort = (effort: ReasoningEffort) => {
    const exists = supportedEfforts.includes(effort);
    if (exists && supportedEfforts.length <= 1) return;
    const next = exists
      ? supportedEfforts.filter((e) => e !== effort)
      : ALL_EFFORTS.filter((e) => e === effort || supportedEfforts.includes(e));
    setSupportedEfforts(next);
    if (reasoningEffort !== "off" && !next.includes(reasoningEffort)) {
      setReasoningEffort(next[next.length - 1] ?? "high");
    }
  };

  const submitMetadata = async () => {
    const cleanKey = modelKey.trim();
    if (!cleanKey || saving) return;
    setSaving(true);
    try {
      const normalizedEfforts = supportsReasoning
        ? supportedEfforts.length > 0
          ? supportedEfforts
          : (["low", "medium", "high"] as ReasoningEffort[])
        : [];
      const activeEffort = supportsReasoning
        ? reasoningEffort === "off" || normalizedEfforts.includes(reasoningEffort)
          ? reasoningEffort
          : (normalizedEfforts[normalizedEfforts.length - 1] ?? "high")
        : "high";

      await onSubmit({
        ...(initialValue?.id ? { id: initialValue.id } : {}),
        providerId,
        modelKey: cleanKey,
        label: label.trim() || cleanKey,
        enabled: initialValue?.enabled ?? true,
        catalogModelId: catalogModelId || null,
        supportsVision,
        supportsImageGeneration,
        imageGenerationConfig: supportsImageGeneration
          ? buildImageGenerationConfig({
              resolution: imgResolution,
              aspectRatio: imgAspectRatio,
              quality: imgQuality,
              maxCount: imgMaxCount
            })
          : null,
        supportsVideoGeneration,
        videoGenerationConfig: supportsVideoGeneration
          ? buildVideoGenerationConfig({
              resolution: vidResolution,
              aspectRatio: vidAspectRatio,
              durationSeconds: vidDurationSeconds,
              fps: vidFps
            })
          : null,
        supportsReasoning,
        supportedReasoningEfforts: normalizedEfforts,
        reasoningEffort: activeEffort,
        contextWindowTokens: Math.max(1024, Math.floor(Number(contextWindowTokens) || 128_000)),
        maxOutputTokens: Math.max(256, Math.floor(Number(maxOutputTokens) || 16_384)),
        temperature: initialValue?.temperature ?? 0.2,
        fallbackModelIds: initialValue?.fallbackModelIds ?? [],
        inputPricePerMtok: Math.max(0, Number(inputPrice) || 0),
        outputPricePerMtok: Math.max(0, Number(outputPrice) || 0),
        currency: initialValue?.currency ?? "USD",
        visibility: initialValue?.visibility ?? "org_all",
        grantedUserIds: initialValue?.grantedUserIds
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitMetadata();
  };

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      data-testid={
        mode === "create"
          ? `admin-add-model-form-${providerId}`
          : `admin-edit-model-form-${initialValue?.id ?? ""}`
      }
      className="space-y-4 text-xs"
    >
      {/* 基础信息 */}
      <div className="space-y-3">
        <div className="text-[11px] font-semibold text-fg-secondary">基础信息</div>

        <div>
          <label className="mb-1 block text-[11px] text-fg-secondary">模型 ID</label>
          <input
            type="text"
            aria-label={mode === "create" ? `为 ${providerId} 添加模型 ID` : `编辑模型 ID ${modelKey}`}
            placeholder="例如 my-proxy/claude-sonnet-4-5 或 gpt-4o"
            value={modelKey}
            disabled={mode === "edit"}
            onChange={(e) => setModelKey(e.target.value)}
            required
            className="font-code w-full rounded-xl border border-subtle bg-composer px-3 py-2 text-xs outline-none disabled:opacity-60"
          />
        </div>

        <div>
          <label className="mb-1 block text-[11px] text-fg-secondary">显示名称</label>
          <input
            type="text"
            aria-label={mode === "create" ? `为 ${providerId} 设置显示名称` : `编辑显示名称 ${modelKey}`}
            placeholder="留空默认与模型 ID 一致"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            className="w-full rounded-xl border border-subtle bg-composer px-3 py-2 text-xs outline-none"
          />
        </div>
      </div>

      {/* 关联已知大模型 */}
      <div className="space-y-2.5 rounded-xl border border-subtle bg-sidebar p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium">
            <Link2 className="h-3.5 w-3.5 text-accent" />
            <span>关联已知大模型</span>
          </div>
          {linkedCatalogEntry && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => applyCatalogPreset(linkedCatalogEntry)}
                className="flex items-center gap-1 rounded-lg bg-elevated px-2 py-0.5 text-[11px] hover:bg-hover"
              >
                <RotateCcw className="h-3 w-3" />
                <span>按关联模型重置</span>
              </button>
              <button
                type="button"
                onClick={() => setCatalogModelId(null)}
                className="flex items-center gap-1 rounded-lg bg-elevated px-2 py-0.5 text-[11px] hover:bg-hover"
              >
                <Unlink className="h-3 w-3" />
                <span>解除关联</span>
              </button>
            </div>
          )}
        </div>

        {recommendedMatch && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-accent-soft px-2.5 py-1.5 text-[11px]">
            <span>
              检测到匹配模型：<strong>{recommendedMatch.name}</strong> ({recommendedMatch.vendorName} ·{" "}
              {Math.round(recommendedMatch.contextWindowTokens / 1000)}K 上下文)
            </span>
            <Button
              variant="primary"
              size="xs"
              onClick={() => applyCatalogPreset(recommendedMatch)}
              className="rounded py-0.5"
            >
              一键关联填充
            </Button>
          </div>
        )}

        <Select
          aria-label="选择关联知名模型"
          surface="composer"
          controlSize="md"
          fullWidth
          searchable
          searchPlaceholder="输入厂商、模型名或 ID 过滤..."
          searchAriaLabel="过滤关联已知大模型"
          searchEmptyText="未找到匹配的已知模型"
          value={catalogModelId ?? ""}
          onValueChange={(id) => {
            if (!id) {
              setCatalogModelId(null);
              return;
            }
            const found = catalog.find((c) => c.id === id);
            if (found) applyCatalogPreset(found);
          }}
          options={catalogOptions}
        />
      </div>

      {/* 上下文与定价（竖排） */}
      <div className="space-y-3">
        <div className="text-[11px] font-semibold text-fg-secondary">上下文与定价</div>

        <div>
          <label className="mb-1 block text-[11px] text-fg-secondary">最大上下文 Token</label>
          <input
            type="number"
            min={1024}
            step={1}
            aria-label="最大上下文长度"
            value={contextWindowTokens}
            onChange={(e) => setContextWindowTokens(Number(e.target.value))}
            className="font-code w-full rounded-xl border border-subtle bg-composer px-3 py-2 text-xs outline-none"
          />
        </div>

        <div>
          <label className="mb-1 block text-[11px] text-fg-secondary">最大输出 Token</label>
          <input
            type="number"
            min={256}
            step={1}
            aria-label="最大输出长度"
            value={maxOutputTokens}
            onChange={(e) => setMaxOutputTokens(Number(e.target.value))}
            className="font-code w-full rounded-xl border border-subtle bg-composer px-3 py-2 text-xs outline-none"
          />
        </div>

        <div>
          <label className="mb-1 block text-[11px] text-fg-secondary">输入定价 ($/Mtok)</label>
          <input
            type="number"
            step="0.01"
            min="0"
            aria-label="输入$/Mtok"
            value={inputPrice}
            onChange={(e) => setInputPrice(e.target.value)}
            className="font-code w-full rounded-xl border border-subtle bg-composer px-3 py-2 text-xs outline-none"
          />
        </div>

        <div>
          <label className="mb-1 block text-[11px] text-fg-secondary">输出定价 ($/Mtok)</label>
          <input
            type="number"
            step="0.01"
            min="0"
            aria-label="输出$/Mtok"
            value={outputPrice}
            onChange={(e) => setOutputPrice(e.target.value)}
            className="font-code w-full rounded-xl border border-subtle bg-composer px-3 py-2 text-xs outline-none"
          />
        </div>
      </div>

      {/* 模型能力与参数（竖排） */}
      <div className="space-y-2.5">
        <div className="text-[11px] font-semibold text-fg-secondary">模型能力与参数</div>

        <div className="flex items-center justify-between gap-3 rounded-xl border border-subtle bg-sidebar px-3 py-2.5">
          <div className="flex items-center gap-2 text-xs">
            <Eye className="h-3.5 w-3.5 text-fg-secondary" />
            <span>支持读图</span>
          </div>
          <Switch
            aria-label="支持读图"
            checked={supportsVision}
            onCheckedChange={setSupportsVision}
          />
        </div>

        <div className="space-y-3 rounded-xl border border-subtle bg-sidebar px-3 py-2.5">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs">
              <Sparkles className="h-3.5 w-3.5 text-fg-secondary" />
              <span>支持深度推理</span>
            </div>
            <Switch
              aria-label="支持深度推理"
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
            <div className="space-y-3 border-t border-subtle pt-2.5">
              <div>
                <div className="mb-1.5 text-[11px] text-fg-secondary">支持的推理强度</div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {ALL_EFFORTS.map((eff) => {
                    const active = supportedEfforts.includes(eff);
                    return (
                      <button
                        key={eff}
                        type="button"
                        aria-pressed={active}
                        onClick={() => toggleEffort(eff)}
                        className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                          active
                            ? "bg-accent text-on-solid"
                            : "bg-elevated text-fg-secondary hover:bg-hover"
                        }`}
                      >
                        {formatReasoningEffortLabel(eff)}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <label className="mb-1 block text-[11px] text-fg-secondary">默认推理强度</label>
                <Select
                  aria-label="默认推理强度"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  value={reasoningEffort}
                  onValueChange={(val) => setReasoningEffort(val as ReasoningEffort)}
                  options={[
                    { value: "off", label: "关闭（快速）" },
                    ...(supportedEfforts.length > 0 ? supportedEfforts : ALL_EFFORTS).map((eff) => ({
                      value: eff,
                      label: formatReasoningEffortLabel(eff)
                    }))
                  ]}
                />
              </div>
            </div>
          )}
        </div>

        {/* 生图能力与参数 */}
        <div className="space-y-3 rounded-xl border border-subtle bg-sidebar px-3 py-2.5">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs">
              <Image className="h-3.5 w-3.5 text-fg-secondary" />
              <span>支持生图</span>
            </div>
            <Switch
              aria-label="支持生图"
              checked={supportsImageGeneration}
              onCheckedChange={setSupportsImageGeneration}
            />
          </div>

          {supportsImageGeneration && (
            <div className="space-y-3 border-t border-subtle pt-2.5">
              <div>
                <label className="mb-1 block text-[11px] text-fg-secondary">生图默认分辨率</label>
                <Select
                  aria-label="生图默认分辨率"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  value={imgResolution}
                  onValueChange={setImgResolution}
                  options={IMAGE_RESOLUTION_OPTIONS}
                />
              </div>

              <div>
                <label className="mb-1 block text-[11px] text-fg-secondary">生图默认宽高比</label>
                <Select
                  aria-label="生图默认宽高比"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  value={imgAspectRatio}
                  onValueChange={setImgAspectRatio}
                  options={IMAGE_ASPECT_RATIO_OPTIONS}
                />
              </div>

              <div>
                <label className="mb-1 block text-[11px] text-fg-secondary">生图默认画质</label>
                <Select
                  aria-label="生图默认画质"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  value={imgQuality}
                  onValueChange={setImgQuality}
                  options={IMAGE_QUALITY_OPTIONS}
                />
              </div>

              <div>
                <label className="mb-1 block text-[11px] text-fg-secondary">单次最大生成张数</label>
                <input
                  type="number"
                  min={1}
                  max={16}
                  step={1}
                  placeholder="1 - 16，留空默认"
                  aria-label="单次最大生图张数"
                  value={imgMaxCount}
                  onChange={(e) => setImgMaxCount(e.target.value)}
                  className="font-code w-full rounded-xl border border-subtle bg-composer px-3 py-2 text-xs outline-none"
                />
              </div>
            </div>
          )}
        </div>

        {/* 生视频能力与参数 */}
        <div className="space-y-3 rounded-xl border border-subtle bg-sidebar px-3 py-2.5">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs">
              <Film className="h-3.5 w-3.5 text-fg-secondary" />
              <span>支持生视频</span>
            </div>
            <Switch
              aria-label="支持生视频"
              checked={supportsVideoGeneration}
              onCheckedChange={setSupportsVideoGeneration}
            />
          </div>

          {supportsVideoGeneration && (
            <div className="space-y-3 border-t border-subtle pt-2.5">
              <div>
                <label className="mb-1 block text-[11px] text-fg-secondary">生视频默认分辨率</label>
                <Select
                  aria-label="生视频默认分辨率"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  value={vidResolution}
                  onValueChange={setVidResolution}
                  options={VIDEO_RESOLUTION_OPTIONS}
                />
              </div>

              <div>
                <label className="mb-1 block text-[11px] text-fg-secondary">生视频默认宽高比</label>
                <Select
                  aria-label="生视频默认宽高比"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  value={vidAspectRatio}
                  onValueChange={setVidAspectRatio}
                  options={VIDEO_ASPECT_RATIO_OPTIONS}
                />
              </div>

              <div>
                <label className="mb-1 block text-[11px] text-fg-secondary">生视频默认时长（秒）</label>
                <input
                  type="number"
                  min={1}
                  max={600}
                  step={1}
                  placeholder="1 - 600，留空默认"
                  aria-label="生视频默认时长"
                  value={vidDurationSeconds}
                  onChange={(e) => setVidDurationSeconds(e.target.value)}
                  className="font-code w-full rounded-xl border border-subtle bg-composer px-3 py-2 text-xs outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block text-[11px] text-fg-secondary">生视频默认帧率（FPS）</label>
                <input
                  type="number"
                  min={1}
                  max={120}
                  step={1}
                  placeholder="1 - 120，留空默认"
                  aria-label="生视频默认帧率"
                  value={vidFps}
                  onChange={(e) => setVidFps(e.target.value)}
                  className="font-code w-full rounded-xl border border-subtle bg-composer px-3 py-2 text-xs outline-none"
                />
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="flex justify-end gap-2 border-t border-subtle pt-3">
        {onCancel && (
          <Button variant="ghost" size="sm" onClick={onCancel} className="px-3 font-normal text-fg">
            取消
          </Button>
        )}
        <Button
          variant="primary"
          size="sm"
          onClick={() => void submitMetadata()}
          disabled={saving || !modelKey.trim()}
          className="px-4"
        >
          {saving ? "保存中..." : submitLabel ?? (mode === "edit" ? "保存参数" : "添加模型")}
        </Button>
      </div>
    </form>
  );
};
