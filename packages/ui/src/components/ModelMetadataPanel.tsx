import React, { useMemo, useState } from "react";
import {
  Database,
  Eye,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Unlink
} from "lucide-react";
import type {
  LlmProviderId,
  ModelCatalogEntry,
  ModelCatalogSyncStatus,
  ModelConfig,
  ReasoningEffort
} from "@tracking-harness/protocol";

const ALL_EFFORTS: ReasoningEffort[] = ["low", "medium", "high", "xhigh"];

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
      setNotice("Catalog synced");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-[11px]"
      style={{ backgroundColor: "var(--bg-sidebar)", border: "1px solid var(--border-subtle)" }}
    >
      <div className="flex items-center gap-2" style={{ color: "var(--text-secondary)" }}>
        <Database className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
        <span>
          Known Models Catalog: <strong>{syncStatus?.totalModels || catalogCount}</strong>
          {syncStatus?.lastSyncedAt
            ? ` · Synced ${new Date(syncStatus.lastSyncedAt).toLocaleString()}`
            : " · Built-in snapshot"}
          {notice ? ` · ${notice}` : ""}
        </span>
      </div>
      <button
        type="button"
        aria-label="Sync Model Catalog"
        disabled={syncing}
        onClick={() => void handleSyncClick()}
        className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50"
        style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
      >
        {syncing ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
        <span>{syncing ? "Syncing..." : "Sync Catalog"}</span>
      </button>
    </div>
  );
};

/**
 * 统一展示模型读图、最大上下文、推理支持与关联目录徽标。
 * @author ding.shichen
 */
export const ModelCapabilityBadges: React.FC<{
  supportsVision?: boolean;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
  supportsReasoning?: boolean;
  supportedReasoningEfforts?: ReasoningEffort[];
  catalogModelId?: string | null;
}> = ({
  supportsVision,
  contextWindowTokens,
  maxOutputTokens,
  supportsReasoning,
  supportedReasoningEfforts,
  catalogModelId
}) => {
  return (
    <div className="flex flex-wrap items-center gap-1 text-[10px]">
      <span
        className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-medium"
        style={{
          backgroundColor: supportsVision ? "var(--accent-soft)" : "var(--bg-sidebar)",
          color: supportsVision ? "var(--accent)" : "var(--text-muted)"
        }}
      >
        {supportsVision && <Eye className="h-2.5 w-2.5" />}
        <span>{supportsVision ? "Vision" : "Text"}</span>
      </span>
      {contextWindowTokens && (
        <span
          className="font-code rounded px-1.5 py-0.5"
          style={{ backgroundColor: "var(--bg-sidebar)", color: "var(--text-secondary)" }}
        >
          ctx {Math.round(contextWindowTokens / 1000)}K
        </span>
      )}
      {maxOutputTokens && (
        <span
          className="font-code rounded px-1.5 py-0.5"
          style={{ backgroundColor: "var(--bg-sidebar)", color: "var(--text-muted)" }}
        >
          out {Math.round(maxOutputTokens / 1000)}K
        </span>
      )}
      {supportsReasoning && (
        <span
          className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5"
          style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
        >
          <Sparkles className="h-2.5 w-2.5" />
          <span>
            {supportedReasoningEfforts && supportedReasoningEfforts.length > 0
              ? supportedReasoningEfforts.join("/")
              : "Reasoning"}
          </span>
        </span>
      )}
      {catalogModelId && (
        <span
          className="font-code inline-flex items-center gap-0.5 rounded px-1.5 py-0.5"
          style={{ backgroundColor: "var(--bg-sidebar)", color: "var(--text-muted)" }}
        >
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
  supportsVision: boolean;
  contextWindowTokens: number;
  maxOutputTokens: number;
  supportsReasoning: boolean;
  supportedReasoningEfforts: ReasoningEffort[];
  reasoningEffort: ReasoningEffort;
  enabled: boolean;
}

/**
 * 本地/自定义模型配置编辑器：支持搜索关联知名模型自动带出能力参数，并支持用户自由覆写。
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
  const [modelKey, setModelKey] = useState(initialModel?.model ?? "");
  const [label, setLabel] = useState(initialModel?.label ?? "");
  const [catalogModelId, setCatalogModelId] = useState<string | null>(
    initialModel?.catalogModelId ?? null
  );
  const [supportsVision, setSupportsVision] = useState<boolean>(
    initialModel?.supportsVision ?? false
  );
  const [contextWindowTokens, setContextWindowTokens] = useState<number>(
    initialModel?.contextWindowTokens ?? 128_000
  );
  const [maxOutputTokens, setMaxOutputTokens] = useState<number>(
    initialModel?.maxOutputTokens ?? 16_384
  );
  const [supportsReasoning, setSupportsReasoning] = useState<boolean>(
    initialModel?.supportsReasoning ?? false
  );
  const [supportedEfforts, setSupportedEfforts] = useState<ReasoningEffort[]>(
    initialModel?.supportedReasoningEfforts && initialModel.supportedReasoningEfforts.length > 0
      ? initialModel.supportedReasoningEfforts
      : initialModel?.supportsReasoning
        ? ["low", "medium", "high"]
        : []
  );
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(
    initialModel?.reasoningEffort ?? "high"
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
    if (!label.trim()) {
      setLabel(entry.name);
    }
    setAdvancedOpen(true);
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

  const submitForm = async () => {
    const cleanModel = modelKey.trim();
    if (!cleanModel) return;
    setBusy(true);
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
        model: cleanModel,
        label: label.trim() || cleanModel,
        catalogModelId: catalogModelId || null,
        supportsVision,
        contextWindowTokens: Math.max(1024, Math.floor(Number(contextWindowTokens) || 128_000)),
        maxOutputTokens: Math.max(256, Math.floor(Number(maxOutputTokens) || 16_384)),
        supportsReasoning,
        supportedReasoningEfforts: normalizedEfforts,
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
    <div
      className="space-y-2 rounded-lg p-2 text-[11px]"
      style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <input
          type="text"
          aria-label={
            mode === "create"
              ? `Add custom model for ${providerName}`
              : `Edit model ID ${modelKey}`
          }
          placeholder="Add model ID manually (e.g. gpt-4o, my-proxy/claude-sonnet)"
          value={modelKey}
          disabled={mode === "edit"}
          onChange={(e) => setModelKey(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && modelKey.trim()) {
              e.preventDefault();
              void submitForm();
            }
          }}
          className="font-code min-w-[180px] flex-1 rounded-lg px-2.5 py-1 outline-none disabled:opacity-60"
          style={{ backgroundColor: "var(--bg-sidebar)" }}
        />

        {mode === "create" && (
          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            className="rounded-lg px-2 py-1 hover:bg-[var(--bg-hover)]"
            style={{ backgroundColor: "var(--bg-sidebar)", color: "var(--text-secondary)" }}
          >
            {advancedOpen ? "Hide Options" : "Link & Params"}
          </button>
        )}

        <button
          type="button"
          disabled={busy || !modelKey.trim()}
          onClick={() => void submitForm()}
          className="flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium hover:bg-[var(--bg-hover)] disabled:opacity-40"
          style={{
            backgroundColor: mode === "edit" ? "var(--accent)" : "var(--bg-sidebar)",
            color: mode === "edit" ? "#fff" : "var(--text-primary)",
            border: "1px solid var(--border-subtle)"
          }}
        >
          {mode === "create" && <Plus className="h-3 w-3" />}
          <span>{mode === "edit" ? "Save" : "Add"}</span>
        </button>

        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg px-2 py-1 hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            Cancel
          </button>
        )}
      </div>

      {recommendedMatch && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg px-2.5 py-1"
          style={{ backgroundColor: "var(--accent-soft)" }}
        >
          <span>
            Matched known model: <strong>{recommendedMatch.name}</strong> (
            {recommendedMatch.supportsVision ? "Vision" : "Text"} ·{" "}
            {Math.round(recommendedMatch.contextWindowTokens / 1000)}K ctx)
          </span>
          <button
            type="button"
            onClick={() => applyCatalogPreset(recommendedMatch)}
            className="rounded px-2 py-0.5 font-medium text-white"
            style={{ backgroundColor: "var(--accent)" }}
          >
            Link & Auto-Fill
          </button>
        </div>
      )}

      {(advancedOpen || mode === "edit") && (
        <div className="space-y-2 pt-1" style={{ borderTop: "1px solid var(--border-subtle)" }}>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <select
              aria-label="Filter catalog vendor"
              value={vendorFilter}
              onChange={(e) => setVendorFilter(e.target.value)}
              className="rounded-lg px-2 py-1 outline-none"
              style={{ backgroundColor: "var(--bg-sidebar)" }}
            >
              <option value="">All vendors ({catalog.length})</option>
              {vendors.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
            <input
              type="text"
              aria-label="Search known models"
              placeholder="Search known model..."
              value={catalogSearch}
              onChange={(e) => setCatalogSearch(e.target.value)}
              className="rounded-lg px-2 py-1 outline-none"
              style={{ backgroundColor: "var(--bg-sidebar)" }}
            />
            <select
              aria-label={`Link known model for ${providerName}`}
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
              className="rounded-lg px-2 py-1 outline-none"
              style={{ backgroundColor: "var(--bg-sidebar)" }}
            >
              <option value="">No linked model (custom)</option>
              {filteredCatalog.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.vendorName} / {item.name} ({Math.round(item.contextWindowTokens / 1000)}K
                  {item.supportsVision ? " · Vision" : ""}
                  {item.supportsReasoning ? " · Reasoning" : ""})
                </option>
              ))}
            </select>
          </div>

          {linkedCatalogEntry && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px]">
              <span style={{ color: "var(--text-secondary)" }}>
                Linked: <strong>{linkedCatalogEntry.name}</strong> ({linkedCatalogEntry.id})
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => applyCatalogPreset(linkedCatalogEntry)}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-[var(--bg-hover)]"
                  style={{ backgroundColor: "var(--bg-sidebar)" }}
                >
                  <RotateCcw className="h-2.5 w-2.5" />
                  <span>Reset</span>
                </button>
                <button
                  type="button"
                  onClick={() => setCatalogModelId(null)}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-[var(--bg-hover)]"
                  style={{ backgroundColor: "var(--bg-sidebar)" }}
                >
                  <Unlink className="h-2.5 w-2.5" />
                  <span>Unlink</span>
                </button>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div>
              <label className="mb-0.5 block text-[10px]" style={{ color: "var(--text-muted)" }}>
                Display Label
              </label>
              <input
                type="text"
                aria-label="Model display label"
                placeholder={modelKey || "Display name"}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                className="w-full rounded px-2 py-1 outline-none"
                style={{ backgroundColor: "var(--bg-sidebar)" }}
              />
            </div>
            <div>
              <label className="mb-0.5 block text-[10px]" style={{ color: "var(--text-muted)" }}>
                Max Context (Tokens)
              </label>
              <input
                type="number"
                min={1024}
                step={1}
                aria-label="Max context window tokens"
                value={contextWindowTokens}
                onChange={(e) => setContextWindowTokens(Number(e.target.value))}
                className="font-code w-full rounded px-2 py-1 outline-none"
                style={{ backgroundColor: "var(--bg-sidebar)" }}
              />
            </div>
            <div>
              <label className="mb-0.5 block text-[10px]" style={{ color: "var(--text-muted)" }}>
                Max Output (Tokens)
              </label>
              <input
                type="number"
                min={256}
                step={1}
                aria-label="Max output tokens"
                value={maxOutputTokens}
                onChange={(e) => setMaxOutputTokens(Number(e.target.value))}
                className="font-code w-full rounded px-2 py-1 outline-none"
                style={{ backgroundColor: "var(--bg-sidebar)" }}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                aria-label="Supports vision"
                checked={supportsVision}
                onChange={(e) => setSupportsVision(e.target.checked)}
              />
              <Eye className="h-3 w-3" />
              <span>Supports Vision (Image Reading)</span>
            </label>

            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                aria-label="Supports reasoning"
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
              <Sparkles className="h-3 w-3" />
              <span>Supports Reasoning</span>
            </label>
          </div>

          {supportsReasoning && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg px-2 py-1.5"
              style={{ backgroundColor: "var(--bg-sidebar)" }}
            >
              <div className="flex flex-wrap items-center gap-1">
                <span style={{ color: "var(--text-muted)" }}>Efforts:</span>
                {ALL_EFFORTS.map((eff) => {
                  const active = supportedEfforts.includes(eff);
                  return (
                    <button
                      key={eff}
                      type="button"
                      aria-pressed={active}
                      onClick={() => toggleEffort(eff)}
                      className="rounded px-1.5 py-0.5 text-[10.5px] font-medium"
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
              <div className="flex items-center gap-1">
                <span style={{ color: "var(--text-muted)" }}>Default:</span>
                <select
                  aria-label="Default reasoning effort"
                  value={reasoningEffort}
                  onChange={(e) => setReasoningEffort(e.target.value as ReasoningEffort)}
                  className="rounded px-1.5 py-0.5 outline-none"
                  style={{ backgroundColor: "var(--bg-elevated)" }}
                >
                  {(supportedEfforts.length > 0 ? supportedEfforts : ALL_EFFORTS).map((eff) => (
                    <option key={eff} value={eff}>
                      {eff}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
