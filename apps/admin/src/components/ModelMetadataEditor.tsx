import React, { useMemo, useState } from "react";
import { Eye, Link2, RotateCcw, Sparkles, Unlink } from "lucide-react";
import type {
  ControlModelUpsertInput,
  LlmProviderId,
  ModelCatalogEntry,
  ReasoningEffort
} from "@tracking-harness/protocol";

const ALL_EFFORTS: ReasoningEffort[] = ["low", "medium", "high", "xhigh"];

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
 * 组织模型元数据编辑器：支持搜索关联知名大模型自动填充能力参数，并支持用户自由覆写任意字段。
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
  const [inputPrice, setInputPrice] = useState<string>(
    String(initialValue?.inputPricePerMtok ?? 0)
  );
  const [outputPrice, setOutputPrice] = useState<string>(
    String(initialValue?.outputPricePerMtok ?? 0)
  );

  const [catalogSearch, setCatalogSearch] = useState("");
  const [vendorFilter, setVendorFilter] = useState("");
  const [saving, setSaving] = useState(false);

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
    return findBestCatalogMatch(catalog, modelKey, providerType);
  }, [catalog, catalogModelId, modelKey, providerType]);

  const applyCatalogPreset = (entry: ModelCatalogEntry) => {
    setCatalogModelId(entry.id);
    setSupportsVision(entry.supportsVision);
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
    if (!next.includes(reasoningEffort)) {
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
      const activeEffort =
        supportsReasoning && normalizedEfforts.includes(reasoningEffort)
          ? reasoningEffort
          : (normalizedEfforts[normalizedEfforts.length - 1] ?? "high");

      await onSubmit({
        ...(initialValue?.id ? { id: initialValue.id } : {}),
        providerId,
        modelKey: cleanKey,
        label: label.trim() || cleanKey,
        enabled: initialValue?.enabled ?? true,
        catalogModelId: catalogModelId || null,
        supportsVision,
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
      if (mode === "create") {
        setModelKey("");
        setLabel("");
        setCatalogModelId(null);
      }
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
      data-testid={mode === "create" ? `admin-add-model-form-${providerId}` : `admin-edit-model-form-${initialValue?.id ?? ""}`}
      className="space-y-2.5 rounded-xl p-3 text-xs"
      style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
    >
      <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
        <div>
          <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
            模型 ID (Model Key)
          </label>
          <input
            type="text"
            aria-label={mode === "create" ? `Model ID for ${providerId}` : `Edit Model ID ${modelKey}`}
            placeholder="如 my-proxy/claude-sonnet-4-5 或 gpt-4o"
            value={modelKey}
            disabled={mode === "edit"}
            onChange={(e) => setModelKey(e.target.value)}
            required
            className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none disabled:opacity-60"
            style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
          />
        </div>
        <div>
          <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
            显示名称
          </label>
          <input
            type="text"
            aria-label={mode === "create" ? `Display Label for ${providerId}` : `Edit Display Label ${modelKey}`}
            placeholder="留空默认与模型 ID 一致"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            className="w-full rounded-lg px-2.5 py-1.5 outline-none"
            style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
          />
        </div>
      </div>

      {/* 关联知名大模型 */}
      <div
        className="space-y-2 rounded-lg p-2.5"
        style={{ backgroundColor: "var(--bg-sidebar)", border: "1px solid var(--border-subtle)" }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium">
            <Link2 className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
            <span>关联已知大模型（自动填充读图 / 上下文 / 推理强度）</span>
          </div>
          {linkedCatalogEntry && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => applyCatalogPreset(linkedCatalogEntry)}
                className="flex items-center gap-1 rounded px-2 py-0.5 text-[11px] hover:bg-[var(--bg-hover)]"
                style={{ backgroundColor: "var(--bg-elevated)" }}
              >
                <RotateCcw className="h-3 w-3" />
                <span>按关联模型重置</span>
              </button>
              <button
                type="button"
                onClick={() => setCatalogModelId(null)}
                className="flex items-center gap-1 rounded px-2 py-0.5 text-[11px] hover:bg-[var(--bg-hover)]"
                style={{ backgroundColor: "var(--bg-elevated)" }}
              >
                <Unlink className="h-3 w-3" />
                <span>解除关联</span>
              </button>
            </div>
          )}
        </div>

        {recommendedMatch && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[11px]"
            style={{ backgroundColor: "var(--accent-soft)" }}
          >
            <span>
              检测到匹配模型：<strong>{recommendedMatch.name}</strong> ({recommendedMatch.vendorName} ·{" "}
              {Math.round(recommendedMatch.contextWindowTokens / 1000)}K ctx)
            </span>
            <button
              type="button"
              onClick={() => applyCatalogPreset(recommendedMatch)}
              className="rounded px-2 py-0.5 font-medium text-white"
              style={{ backgroundColor: "var(--accent)" }}
            >
              一键关联填充
            </button>
          </div>
        )}

        <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
          <select
            aria-label="筛选知名模型厂商"
            value={vendorFilter}
            onChange={(e) => setVendorFilter(e.target.value)}
            className="rounded-lg px-2 py-1.5 text-[11px] outline-none"
            style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
          >
            <option value="">全部厂商 ({catalog.length})</option>
            {vendors.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
          <input
            type="text"
            aria-label="搜索知名模型"
            placeholder="搜索知名模型名或 ID..."
            value={catalogSearch}
            onChange={(e) => setCatalogSearch(e.target.value)}
            className="rounded-lg px-2.5 py-1.5 text-[11px] outline-none"
            style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
          />
          <select
            aria-label="选择关联知名模型"
            value={catalogModelId ?? ""}
            onChange={(e) => {
              const id = e.target.value;
              if (!id) {
                setCatalogModelId(null);
                return;
              }
              const found = catalog.find((c) => c.id === id);
              if (found) applyCatalogPreset(found);
            }}
            className="rounded-lg px-2 py-1.5 text-[11px] outline-none"
            style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
          >
            <option value="">不关联（完全自定义）</option>
            {filteredCatalog.map((item) => (
              <option key={item.id} value={item.id}>
                {item.vendorName} / {item.name} ({Math.round(item.contextWindowTokens / 1000)}K
                {item.supportsVision ? " · 读图" : ""}
                {item.supportsReasoning ? " · 推理" : ""})
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* 能力与参数自定义覆写区 */}
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <div>
          <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
            最大上下文 (Tokens)
          </label>
          <input
            type="number"
            min={1024}
            step={1}
            aria-label="最大上下文长度"
            value={contextWindowTokens}
            onChange={(e) => setContextWindowTokens(Number(e.target.value))}
            className="font-code w-full rounded-lg px-2 py-1.5 outline-none"
            style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
          />
        </div>
        <div>
          <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
            最大输出 (Tokens)
          </label>
          <input
            type="number"
            min={256}
            step={1}
            aria-label="最大输出长度"
            value={maxOutputTokens}
            onChange={(e) => setMaxOutputTokens(Number(e.target.value))}
            className="font-code w-full rounded-lg px-2 py-1.5 outline-none"
            style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
          />
        </div>
        <div>
          <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
            输入定价 ($/Mtok)
          </label>
          <input
            type="number"
            step="0.01"
            min="0"
            aria-label="输入$/Mtok"
            value={inputPrice}
            onChange={(e) => setInputPrice(e.target.value)}
            className="font-code w-full rounded-lg px-2 py-1.5 outline-none"
            style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
          />
        </div>
        <div>
          <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
            输出定价 ($/Mtok)
          </label>
          <input
            type="number"
            step="0.01"
            min="0"
            aria-label="输出$/Mtok"
            value={outputPrice}
            onChange={(e) => setOutputPrice(e.target.value)}
            className="font-code w-full rounded-lg px-2 py-1.5 outline-none"
            style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-4 pt-1">
        <label className="flex cursor-pointer items-center gap-1.5 text-[11px]">
          <input
            type="checkbox"
            aria-label="支持读图 (Vision)"
            checked={supportsVision}
            onChange={(e) => setSupportsVision(e.target.checked)}
          />
          <Eye className="h-3.5 w-3.5" />
          <span>支持读图 (Vision)</span>
        </label>

        <label className="flex cursor-pointer items-center gap-1.5 text-[11px]">
          <input
            type="checkbox"
            aria-label="支持推理 (Reasoning)"
            checked={supportsReasoning}
            onChange={(e) => {
              const checked = e.target.checked;
              setSupportsReasoning(checked);
              if (checked && supportedEfforts.length === 0) {
                setSupportedEfforts(["low", "medium", "high"]);
                setReasoningEffort("high");
              }
            }}
          />
          <Sparkles className="h-3.5 w-3.5" />
          <span>支持深度推理 (Reasoning)</span>
        </label>
      </div>

      {supportsReasoning && (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg px-2.5 py-2"
          style={{ backgroundColor: "var(--bg-sidebar)" }}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
              支持的推理强度：
            </span>
            {ALL_EFFORTS.map((eff) => {
              const active = supportedEfforts.includes(eff);
              return (
                <button
                  key={eff}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggleEffort(eff)}
                  className="rounded px-2 py-0.5 text-[11px] font-medium transition"
                  style={{
                    backgroundColor: active ? "var(--accent)" : "var(--bg-elevated)",
                    color: active ? "#fff" : "var(--text-secondary)"
                  }}
                >
                  {eff}
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
              默认档位：
            </span>
            <select
              aria-label="默认推理强度"
              value={reasoningEffort}
              onChange={(e) => setReasoningEffort(e.target.value as ReasoningEffort)}
              className="rounded px-2 py-0.5 text-[11px] outline-none"
              style={{ backgroundColor: "var(--bg-elevated)" }}
            >
              <option value="off">off (快速关闭思考)</option>
              {(supportedEfforts.length > 0 ? supportedEfforts : ALL_EFFORTS).map((eff) => (
                <option key={eff} value={eff}>
                  {eff}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      <div className="flex justify-end gap-2 pt-1">
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)]"
          >
            取消
          </button>
        )}
        <button
          type="button"
          onClick={() => void submitMetadata()}
          disabled={saving || !modelKey.trim()}
          className="rounded-lg px-3 py-1.5 font-medium text-white disabled:opacity-50"
          style={{ backgroundColor: "var(--accent)" }}
        >
          {saving ? "保存中..." : submitLabel ?? (mode === "edit" ? "保存参数" : "添加模型")}
        </button>
      </div>
    </form>
  );
};
