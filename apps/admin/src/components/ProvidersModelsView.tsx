import React, { useEffect, useRef, useState } from "react";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  Film,
  Image as ImageIcon,
  KeyRound,
  MoreHorizontal,
  Pencil,
  Plus,
  Power,
  PowerOff,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
  Users,
  Zap
} from "lucide-react";
import {
  pickDefaultReasoningEffort,
  resolveModelInputModalities,
  resolveModelOutputModalities,
  type ControlModelSummary,
  type ControlModelUpsertInput,
  type ControlProviderSummary,
  type ControlProviderUpsertInput,
  type DiscoveredModel,
  type LlmProviderId,
  type ModelCatalogEntry,
  type ModelCatalogSyncStatus,
  type ModelVisibility,
  type OrganizationSummary,
  type OrgMemberSummary,
  type ProviderCheckResult,
  type ReasoningEffort
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button, DropdownButton, Input, Select, Switch } from "@tracking-harness/ui/primitives";
import {
  formatModelVisibilityLabel,
  formatProviderTypeLabel,
  formatReasoningEffortLabel
} from "../utils/labels.js";
import {
  AdminModal,
  PanelCard,
  StatusBadge,
  formatContextWindow,
  useBusyGuard
} from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";
import { ModelCatalogBrowser } from "./ModelCatalogBrowser.js";
import { ModelMetadataEditor } from "./ModelMetadataEditor.js";
import { ModelSpecSummary } from "./ModelSpecSummary.js";
import { OrgProviderEditorForm } from "./OrgProviderEditorForm.js";

const PROVIDER_TYPES: Array<{ id: LlmProviderId; label: string; placeholderUrl: string }> = [
  { id: "openai", label: "OpenAI Completions 协议", placeholderUrl: "https://api.openai.com/v1" },
  { id: "openai-responses", label: "OpenAI Responses 协议", placeholderUrl: "https://api.openai.com/v1" },
  { id: "anthropic", label: "Anthropic", placeholderUrl: "https://api.anthropic.com" },
  { id: "google-genai", label: "Google Gemini 协议", placeholderUrl: "https://generativelanguage.googleapis.com" },
  { id: "deepseek", label: "DeepSeek", placeholderUrl: "https://api.deepseek.com" },
  { id: "mock", label: "Mock（离线测试）", placeholderUrl: "离线 Mock 无需地址" }
];

const DEFAULT_FALLBACK_EFFORTS: ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
const MEDIA_GENERATION_PROVIDER_TYPES = new Set<LlmProviderId>([
  "google-genai",
  "openai",
  "openai-responses"
]);

type ModelModalState =
  | { mode: "create"; provider: ControlProviderSummary }
  | { mode: "edit"; provider: ControlProviderSummary; model: ControlModelSummary };

function getModelAllowedEfforts(model: ControlModelSummary | null): ReasoningEffort[] {
  if (!model || !model.supportsReasoning) return [];
  return model.supportedReasoningEfforts && model.supportedReasoningEfforts.length > 0
    ? model.supportedReasoningEfforts
    : DEFAULT_FALLBACK_EFFORTS;
}

/**
 * 组织级模型供应商与授权目录治理视图：加密托管密钥（列表仅返脱敏掩码）、连通性检测、拉取并发布模型及定价/可见范围。
 * @author ding.shichen
 */
export const ProvidersModelsView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
}> = ({ client, canWrite }) => {
  const toast = useAdminToast();

  const [providers, setProviders] = useState<ControlProviderSummary[]>([]);
  const [models, setModels] = useState<ControlModelSummary[]>([]);
  const [members, setMembers] = useState<OrgMemberSummary[]>([]);
  const [org, setOrg] = useState<OrganizationSummary | null>(null);
  const [botModelDraft, setBotModelDraft] = useState("");
  const [botReasoningEffortDraft, setBotReasoningEffortDraft] = useState("");
  const [botRouterModelDraft, setBotRouterModelDraft] = useState("");
  const [botRouterReasoningEffortDraft, setBotRouterReasoningEffortDraft] = useState("");
  const [botMaxWorkersDraft, setBotMaxWorkersDraft] = useState("3");
  const [savingBotModel, setSavingBotModel] = useState(false);
  const [autoClassifierModelDraft, setAutoClassifierModelDraft] = useState("");
  const [defaultImageModelDraft, setDefaultImageModelDraft] = useState("");
  const [defaultVideoModelDraft, setDefaultVideoModelDraft] = useState("");
  const [savingSessionMediaModels, setSavingSessionMediaModels] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [pName, setPName] = useState("");
  const [pType, setPType] = useState<LlmProviderId>("openai");
  const [pBaseUrl, setPBaseUrl] = useState("");
  const [pApiKey, setPApiKey] = useState("");
  const [pEnv, setPEnv] = useState("");
  const [savingProvider, setSavingProvider] = useState(false);

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [botModelExpandedOverride, setBotModelExpandedOverride] = useState<boolean | null>(null);
  const [sessionMediaExpandedOverride, setSessionMediaExpandedOverride] = useState<boolean | null>(
    null
  );
  const [checkResults, setCheckResults] = useState<Record<string, ProviderCheckResult>>({});
  const [discoveredByProvider, setDiscoveredByProvider] = useState<Record<string, DiscoveredModel[]>>({});

  const [catalogEntries, setCatalogEntries] = useState<ModelCatalogEntry[]>([]);
  const [catalogEntriesVersion, setCatalogEntriesVersion] = useState<number>(-1);
  const [catalogSyncStatus, setCatalogSyncStatus] = useState<ModelCatalogSyncStatus | null>(null);
  const [catalogRefreshVersion, setCatalogRefreshVersion] = useState(0);
  const [syncingCatalog, setSyncingCatalog] = useState(false);
  const [activeSubTab, setActiveSubTab] = useState<"providers" | "catalog">("providers");
  const [editingProvider, setEditingProvider] = useState<ControlProviderSummary | null>(null);
  const [modelModal, setModelModal] = useState<ModelModalState | null>(null);
  const [membersModalModelId, setMembersModalModelId] = useState<string | null>(null);
  const [membersDraftIds, setMembersDraftIds] = useState<string[]>([]);
  const [savingMembersGrant, setSavingMembersGrant] = useState(false);
  const [confirmDeleteProviderId, setConfirmDeleteProviderId] = useState<string | null>(null);
  const [confirmDeleteModelId, setConfirmDeleteModelId] = useState<string | null>(null);
  const providerBusy = useBusyGuard();
  const modelBusy = useBusyGuard();

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const [provs, mods, mems, catalogSummary, orgRes] = await Promise.all([
        client.listProviders(),
        client.listModels(),
        client.listUsers(),
        client.listModelCatalog({ limit: 1 }).catch(() => null),
        typeof client.getOrganization === "function"
          ? client.getOrganization().catch(() => null)
          : Promise.resolve(null)
      ]);
      setProviders(provs);
      setModels(mods);
      setMembers(mems);
      if (orgRes) {
        setOrg(orgRes);
        setBotModelDraft(orgRes.botModelId ?? "");
        setBotReasoningEffortDraft(orgRes.botReasoningEffort ?? "");
        setBotRouterModelDraft(orgRes.botRouterModelId ?? "");
        setBotRouterReasoningEffortDraft(orgRes.botRouterReasoningEffort ?? "");
        setBotMaxWorkersDraft(String(orgRes.botMaxWorkers ?? 3));
        setAutoClassifierModelDraft(orgRes.autoPermissionClassifierModelId ?? "");
        setDefaultImageModelDraft(orgRes.defaultImageModelId ?? "");
        setDefaultVideoModelDraft(orgRes.defaultVideoModelId ?? "");
      }
      if (catalogSummary?.syncStatus) {
        setCatalogSyncStatus({
          ...catalogSummary.syncStatus,
          totalModels:
            catalogSummary.syncStatus.totalModels > 0
              ? catalogSummary.syncStatus.totalModels
              : catalogSummary.total
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 按需分页加载完整标准目录，供新增/编辑模型弹窗关联自动填充使用（消除 2000 条硬截断）
  useEffect(() => {
    if (!modelModal || catalogEntriesVersion === catalogRefreshVersion) return;
    let cancelled = false;
    const loadAllCatalogForEditor = async () => {
      const PAGE_SIZE = 500;
      const MAX_PAGES = 20;
      const collected: ModelCatalogEntry[] = [];
      const seen = new Set<string>();
      let offset = 0;
      try {
        for (let i = 0; i < MAX_PAGES; i += 1) {
          const res = await client.listModelCatalog({ limit: PAGE_SIZE, offset });
          if (cancelled) return;
          const batch = Array.isArray(res.items) ? res.items : [];
          let added = 0;
          for (const item of batch) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              collected.push(item);
              added += 1;
            }
          }
          const total = typeof res.total === "number" ? res.total : collected.length;
          if (batch.length === 0 || added === 0 || collected.length >= total || batch.length < PAGE_SIZE) {
            break;
          }
          offset += batch.length;
        }
        if (!cancelled) {
          setCatalogEntries(collected);
          setCatalogEntriesVersion(catalogRefreshVersion);
        }
      } catch {
        // 忽略目录加载失败，允许管理员手填模型参数
      }
    };
    void loadAllCatalogForEditor();
    return () => {
      cancelled = true;
    };
  }, [client, modelModal, catalogRefreshVersion, catalogEntriesVersion]);

  const confirmDeleteModelBusy = confirmDeleteModelId
    ? modelBusy.isBusy(confirmDeleteModelId)
    : false;

  useEffect(() => {
    if (!confirmDeleteModelId || confirmDeleteModelBusy) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        setConfirmDeleteModelId(null);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [confirmDeleteModelId, confirmDeleteModelBusy]);

  const confirmDeleteProviderBusy = confirmDeleteProviderId
    ? providerBusy.isBusy(confirmDeleteProviderId)
    : false;

  useEffect(() => {
    if (!confirmDeleteProviderId || confirmDeleteProviderBusy) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        setConfirmDeleteProviderId(null);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [confirmDeleteProviderId, confirmDeleteProviderBusy]);

  const closeCreateProviderModal = () => {
    if (savingProvider) return;
    setFormOpen(false);
  };

  const handleCreateProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite) return;
    setSavingProvider(true);
    setError(null);
    try {
      const created = await client.createProvider({
        name: pName.trim() || `组织 ${formatProviderTypeLabel(pType)}`,
        type: pType,
        baseUrl: pBaseUrl.trim() || undefined,
        apiKey: pApiKey.trim() || undefined,
        apiKeyEnv: pEnv.trim() || undefined,
        enabled: true
      });
      setFormOpen(false);
      setPName("");
      setPBaseUrl("");
      setPApiKey("");
      setPEnv("");
      setExpanded((prev) => ({ ...prev, [created.id]: true }));
      await load();
      toast.success(`已添加组织供应商「${created.name}」`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    } finally {
      setSavingProvider(false);
    }
  };

  const handleCheck = async (providerId: string) => {
    const provName = providers.find((p) => p.id === providerId)?.name ?? providerId;
    await providerBusy.run(providerId, async () => {
      setError(null);
      try {
        const res = await client.checkProvider(providerId);
        setCheckResults((prev) => ({ ...prev, [providerId]: res }));
        if (res.ok) {
          toast.success(`供应商「${provName}」连通正常（${res.latencyMs}ms）`);
        } else {
          toast.error(res.error || `供应商「${provName}」连通性检测失败`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      }
    });
  };

  const handleFetchModels = async (providerId: string) => {
    const provName = providers.find((p) => p.id === providerId)?.name ?? providerId;
    await providerBusy.run(providerId, async () => {
      setError(null);
      try {
        const res = await client.fetchProviderModels({ providerId });
        setDiscoveredByProvider((prev) => ({ ...prev, [providerId]: res.models }));
        setExpanded((prev) => ({ ...prev, [providerId]: true }));
        toast.success(`已从「${provName}」拉取 ${res.models.length} 个上游模型`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      }
    });
  };

  const handleOpenEditProvider = (prov: ControlProviderSummary) => {
    if (!canWrite) return;
    setFormOpen(false);
    setConfirmDeleteProviderId(null);
    setEditingProvider(prov);
  };

  const handleUpdateProvider = async (patch: Partial<ControlProviderUpsertInput>) => {
    if (!canWrite || !editingProvider) return;
    const targetId = editingProvider.id;
    setError(null);
    try {
      const updated = await client.updateProvider(targetId, patch);
      setCheckResults((prev) => {
        if (!(targetId in prev)) return prev;
        const next = { ...prev };
        delete next[targetId];
        return next;
      });
      setDiscoveredByProvider((prev) => {
        if (!(targetId in prev)) return prev;
        const next = { ...prev };
        delete next[targetId];
        return next;
      });
      setEditingProvider(null);
      await load();
      toast.success(`已更新组织供应商「${updated.name}」`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
      throw err;
    }
  };

  const handleToggleProviderEnabled = async (prov: ControlProviderSummary) => {
    if (!canWrite) return;
    await providerBusy.run(prov.id, async () => {
      setError(null);
      try {
        const nextEnabled = !prov.enabled;
        const updated = await client.updateProvider(prov.id, { enabled: nextEnabled });
        await load();
        toast.success(`已${updated.enabled ? "启用" : "停用"}组织供应商「${updated.name}」`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      }
    });
  };

  const handleDeleteProvider = async (providerId: string) => {
    if (!canWrite) return;
    const targetName = providers.find((p) => p.id === providerId)?.name ?? providerId;
    await providerBusy.run(providerId, async () => {
      setError(null);
      try {
        await client.deleteProvider(providerId);
        setConfirmDeleteProviderId((prev) => (prev === providerId ? null : prev));
        if (editingProvider?.id === providerId) setEditingProvider(null);
        if (modelModal?.provider.id === providerId) setModelModal(null);
        await load();
        toast.success(`已删除组织供应商「${targetName}」`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      }
    });
  };

  const handleSyncCatalog = async () => {
    if (!canWrite) return;
    setSyncingCatalog(true);
    setError(null);
    try {
      const res = await client.syncModelCatalog();
      setCatalogSyncStatus(res.syncStatus);
      setCatalogRefreshVersion((v) => v + 1);
      const errorDetail = res.syncStatus.error?.trim();
      if (res.syncStatus.status === "error") {
        toast.error(
          errorDetail
            ? `标准模型目录同步失败：${errorDetail}`
            : "标准模型目录同步失败，已保留历史有效目录。"
        );
      } else if (res.syncStatus.status === "partial") {
        toast.warn(
          errorDetail
            ? `部分同步成功，当前共 ${res.total} 个标准模型（${errorDetail}）`
            : `部分同步成功，当前共 ${res.total} 个标准模型`
        );
      } else {
        toast.success(`已同步 ${res.total} 个标准模型元数据`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    } finally {
      setSyncingCatalog(false);
    }
  };

  const handlePublishDiscoveredModel = async (providerId: string, dm: DiscoveredModel) => {
    if (!canWrite) return;
    setError(null);
    try {
      const supportsReasoning = dm.supportsReasoning ?? false;
      const supportedEfforts = supportsReasoning
        ? dm.supportedReasoningEfforts && dm.supportedReasoningEfforts.length > 0
          ? dm.supportedReasoningEfforts
          : (["low", "medium", "high"] as ReasoningEffort[])
        : [];
      const inputModalities = resolveModelInputModalities(dm);
      const outputModalities = resolveModelOutputModalities(dm);
      await client.upsertModel({
        providerId,
        modelKey: dm.model,
        label: dm.label || dm.model,
        enabled: true,
        catalogModelId: dm.catalogModelId ?? null,
        inputModalities,
        outputModalities,
        supportsVision: inputModalities.includes("image"),
        supportsImageGeneration: outputModalities.includes("image"),
        imageGenerationConfig: dm.imageGenerationConfig ?? null,
        supportsVideoGeneration: outputModalities.includes("video"),
        videoGenerationConfig: dm.videoGenerationConfig ?? null,
        supportsReasoning,
        supportedReasoningEfforts: supportedEfforts,
        ...(supportsReasoning && dm.reasoningEffortWireMap
          ? { reasoningEffortWireMap: dm.reasoningEffortWireMap }
          : {}),
        reasoningEffort: supportsReasoning
          ? (pickDefaultReasoningEffort(supportedEfforts, dm.defaultReasoningEffort) ?? "high")
          : "off",
        contextWindowTokens: dm.contextWindowTokens ?? 128_000,
        maxOutputTokens: dm.maxOutputTokens ?? 16_384,
        temperature: 0.2,
        fallbackModelIds: [],
        inputPricePerMtok: dm.inputPricePerMtok ?? 0,
        outputPricePerMtok: dm.outputPricePerMtok ?? 0,
        currency: "USD",
        visibility: "org_all"
      });
      await load();
      toast.success(`已发布模型「${dm.label || dm.model}」到组织目录`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    }
  };

  const handleSaveModelMetadata = async (input: ControlModelUpsertInput) => {
    if (!canWrite) return;
    setError(null);
    try {
      const isEdit = Boolean(input.id);
      await client.upsertModel(input);
      setModelModal(null);
      await load();
      toast.success(
        isEdit
          ? `已更新模型「${input.label || input.modelKey}」参数`
          : `已发布模型「${input.label || input.modelKey}」到组织目录`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    }
  };

  const handleUpdateModelVisibility = async (
    m: ControlModelSummary,
    visibility: ModelVisibility,
    grantedUserIds?: string[]
  ) => {
    if (!canWrite) return;
    await modelBusy.run(m.id, async () => {
      setError(null);
      try {
        await client.upsertModel({
          id: m.id,
          providerId: m.providerId,
          modelKey: m.modelKey,
          label: m.label,
          enabled: m.enabled,
          catalogModelId: m.catalogModelId ?? null,
          inputModalities: resolveModelInputModalities(m),
          outputModalities: resolveModelOutputModalities(m),
          supportsVision: m.supportsVision,
          supportsImageGeneration: m.supportsImageGeneration ?? false,
          imageGenerationConfig: m.imageGenerationConfig ?? null,
          supportsVideoGeneration: m.supportsVideoGeneration ?? false,
          videoGenerationConfig: m.videoGenerationConfig ?? null,
          supportsReasoning: m.supportsReasoning,
          supportedReasoningEfforts: m.supportedReasoningEfforts,
          ...(m.reasoningEffortWireMap ? { reasoningEffortWireMap: m.reasoningEffortWireMap } : {}),
          reasoningEffort: m.reasoningEffort,
          contextWindowTokens: m.contextWindowTokens,
          maxOutputTokens: m.maxOutputTokens,
          temperature: m.temperature,
          fallbackModelIds: m.fallbackModelIds,
          inputPricePerMtok: m.inputPricePerMtok,
          outputPricePerMtok: m.outputPricePerMtok,
          currency: m.currency,
          visibility,
          grantedUserIds: grantedUserIds ?? m.grantedUserIds
        });
        await load();
        toast.success(`已更新模型「${m.label}」可见范围`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      }
    });
  };

  const handleToggleModelEnabled = async (m: ControlModelSummary) => {
    if (!canWrite) return;
    await modelBusy.run(m.id, async () => {
      setError(null);
      try {
        const nextEnabled = !m.enabled;
        await client.upsertModel({
          id: m.id,
          providerId: m.providerId,
          modelKey: m.modelKey,
          label: m.label,
          enabled: nextEnabled,
          catalogModelId: m.catalogModelId ?? null,
          inputModalities: resolveModelInputModalities(m),
          outputModalities: resolveModelOutputModalities(m),
          supportsVision: m.supportsVision,
          supportsImageGeneration: m.supportsImageGeneration ?? false,
          imageGenerationConfig: m.imageGenerationConfig ?? null,
          supportsVideoGeneration: m.supportsVideoGeneration ?? false,
          videoGenerationConfig: m.videoGenerationConfig ?? null,
          supportsReasoning: m.supportsReasoning,
          supportedReasoningEfforts: m.supportedReasoningEfforts,
          ...(m.reasoningEffortWireMap ? { reasoningEffortWireMap: m.reasoningEffortWireMap } : {}),
          reasoningEffort: m.reasoningEffort,
          contextWindowTokens: m.contextWindowTokens,
          maxOutputTokens: m.maxOutputTokens,
          temperature: m.temperature,
          fallbackModelIds: m.fallbackModelIds,
          inputPricePerMtok: m.inputPricePerMtok,
          outputPricePerMtok: m.outputPricePerMtok,
          currency: m.currency,
          visibility: m.visibility,
          grantedUserIds: m.grantedUserIds
        });
        await load();
        toast.success(`已${nextEnabled ? "启用" : "停用"}模型「${m.label}」`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      }
    });
  };

  const handleDeleteModel = async (modelId: string) => {
    if (!canWrite) return;
    const targetName = models.find((m) => m.id === modelId)?.label ?? modelId;
    await modelBusy.run(modelId, async () => {
      setError(null);
      try {
        await client.deleteModel(modelId);
        setConfirmDeleteModelId((prev) => (prev === modelId ? null : prev));
        if (modelModal?.mode === "edit" && modelModal.model.id === modelId) {
          setModelModal(null);
        }
        await load();
        toast.success(`已移除模型「${targetName}」`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      }
    });
  };

  const enabledProviderIds = new Set(providers.filter((p) => p.enabled).map((p) => p.id));
  const enabledOrgModels = models.filter(
    (m) => m.enabled && enabledProviderIds.has(m.providerId)
  );
  const enabledImageModels = enabledOrgModels.filter(
    (m) =>
      MEDIA_GENERATION_PROVIDER_TYPES.has(m.providerType) &&
      resolveModelOutputModalities(m).includes("image")
  );
  const enabledVideoModels = enabledOrgModels.filter(
    (m) =>
      MEDIA_GENERATION_PROVIDER_TYPES.has(m.providerType) &&
      resolveModelOutputModalities(m).includes("video")
  );
  const configuredAutoClassifierModel = org?.autoPermissionClassifierModelId
    ? enabledOrgModels.find((m) => m.id === org.autoPermissionClassifierModelId) ?? null
    : null;
  const configuredDefaultImageModel = org?.defaultImageModelId
    ? enabledImageModels.find((m) => m.id === org.defaultImageModelId) ?? null
    : null;
  const configuredDefaultVideoModel = org?.defaultVideoModelId
    ? enabledVideoModels.find((m) => m.id === org.defaultVideoModelId) ?? null
    : null;
  const invalidSessionMediaLabels = [
    ...(org?.autoPermissionClassifierModelId && !configuredAutoClassifierModel
      ? ["自动模式判定模型"]
      : []),
    ...(org?.defaultImageModelId && !configuredDefaultImageModel ? ["默认生成图片模型"] : []),
    ...(org?.defaultVideoModelId && !configuredDefaultVideoModel ? ["默认生成视频模型"] : [])
  ];
  const configuredBotModel = org?.botModelId
    ? enabledOrgModels.find((m) => m.id === org.botModelId) ?? null
    : null;
  const configuredRouterModel = org?.botRouterModelId
    ? enabledOrgModels.find((m) => m.id === org.botRouterModelId) ?? null
    : null;
  const isConfiguredBotModelInvalid = Boolean(org?.botModelId && !configuredBotModel);
  const isConfiguredRouterModelInvalid = Boolean(org?.botRouterModelId && !configuredRouterModel);
  const effectiveBotDraftModel = botModelDraft
    ? enabledOrgModels.find((m) => m.id === botModelDraft) ?? null
    : enabledOrgModels[0] ?? null;
  const botAllowedEfforts = getModelAllowedEfforts(effectiveBotDraftModel);
  const botSupportsReasoning = Boolean(effectiveBotDraftModel?.supportsReasoning);

  const effectiveRouterDraftModel = botRouterModelDraft
    ? enabledOrgModels.find((m) => m.id === botRouterModelDraft) ?? null
    : effectiveBotDraftModel;
  const routerAllowedEfforts = getModelAllowedEfforts(effectiveRouterDraftModel);
  const routerSupportsReasoning = Boolean(effectiveRouterDraftModel?.supportsReasoning);

  const parsedMaxWorkers = Number.parseInt(botMaxWorkersDraft, 10);
  const isMaxWorkersValid =
    Number.isFinite(parsedMaxWorkers) && parsedMaxWorkers >= 1 && parsedMaxWorkers <= 16;

  const handleBotModelChange = (nextModelId: string) => {
    setBotModelDraft(nextModelId);
    const nextModel = nextModelId
      ? enabledOrgModels.find((m) => m.id === nextModelId) ?? null
      : enabledOrgModels[0] ?? null;
    if (!nextModel?.supportsReasoning) {
      setBotReasoningEffortDraft("");
      return;
    }
    const nextEfforts = getModelAllowedEfforts(nextModel);
    if (
      botReasoningEffortDraft &&
      botReasoningEffortDraft !== "off" &&
      !nextEfforts.includes(botReasoningEffortDraft as ReasoningEffort)
    ) {
      setBotReasoningEffortDraft("");
    }
  };

  const handleRouterModelChange = (nextModelId: string) => {
    setBotRouterModelDraft(nextModelId);
    const nextModel = nextModelId
      ? enabledOrgModels.find((m) => m.id === nextModelId) ?? null
      : effectiveBotDraftModel;
    if (!nextModel?.supportsReasoning) {
      setBotRouterReasoningEffortDraft("");
      return;
    }
    const nextEfforts = getModelAllowedEfforts(nextModel);
    if (
      botRouterReasoningEffortDraft &&
      botRouterReasoningEffortDraft !== "off" &&
      !nextEfforts.includes(botRouterReasoningEffortDraft as ReasoningEffort)
    ) {
      setBotRouterReasoningEffortDraft("");
    }
  };

  const handleSaveBotModel = async () => {
    if (!canWrite || savingBotModel) return;
    if (!isMaxWorkersValid) {
      toast.error("并行任务上限需在 1 至 16 之间");
      return;
    }
    setSavingBotModel(true);
    setError(null);
    try {
      const nextBotModelId = botModelDraft.trim() || null;
      const nextBotReasoningEffort: ReasoningEffort | null = botSupportsReasoning
        ? (botReasoningEffortDraft.trim() as ReasoningEffort) || null
        : null;
      const nextRouterModelId = botRouterModelDraft.trim() || null;
      const nextRouterReasoningEffort: ReasoningEffort | null = routerSupportsReasoning
        ? (botRouterReasoningEffortDraft.trim() as ReasoningEffort) || null
        : null;
      const updatedOrg = await client.updateOrganization({
        botModelId: nextBotModelId,
        botReasoningEffort: nextBotReasoningEffort,
        botRouterModelId: nextRouterModelId,
        botRouterReasoningEffort: nextRouterReasoningEffort,
        botMaxWorkers: parsedMaxWorkers
      });
      setOrg(updatedOrg);
      setBotModelDraft(updatedOrg.botModelId ?? "");
      setBotReasoningEffortDraft(updatedOrg.botReasoningEffort ?? "");
      setBotRouterModelDraft(updatedOrg.botRouterModelId ?? "");
      setBotRouterReasoningEffortDraft(updatedOrg.botRouterReasoningEffort ?? "");
      setBotMaxWorkersDraft(String(updatedOrg.botMaxWorkers ?? parsedMaxWorkers));
      const picked = models.find((m) => m.id === updatedOrg.botModelId);
      const effortNote = updatedOrg.botReasoningEffort
        ? `（推理强度：${formatReasoningEffortLabel(updatedOrg.botReasoningEffort)}）`
        : "";
      toast.success(
        updatedOrg.botModelId && picked
          ? `已更新 Bot 运行配置：执行模型「${picked.label}」${effortNote}`
          : `已更新 Bot 运行配置：自动回退首个已启用模型${effortNote}`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    } finally {
      setSavingBotModel(false);
    }
  };

  const botModelDirty =
    (org?.botModelId ?? "") !== botModelDraft ||
    (org?.botReasoningEffort ?? "") !== botReasoningEffortDraft ||
    (org?.botRouterModelId ?? "") !== botRouterModelDraft ||
    (org?.botRouterReasoningEffort ?? "") !== botRouterReasoningEffortDraft ||
    String(org?.botMaxWorkers ?? 3) !== botMaxWorkersDraft.trim();

  const handleSaveSessionMediaModels = async () => {
    if (!canWrite || savingSessionMediaModels) return;
    setSavingSessionMediaModels(true);
    setError(null);
    try {
      const updatedOrg = await client.updateOrganization({
        autoPermissionClassifierModelId: autoClassifierModelDraft.trim() || null,
        defaultImageModelId: defaultImageModelDraft.trim() || null,
        defaultVideoModelId: defaultVideoModelDraft.trim() || null
      });
      setOrg(updatedOrg);
      setAutoClassifierModelDraft(updatedOrg.autoPermissionClassifierModelId ?? "");
      setDefaultImageModelDraft(updatedOrg.defaultImageModelId ?? "");
      setDefaultVideoModelDraft(updatedOrg.defaultVideoModelId ?? "");
      toast.success("已更新会话与媒体默认模型配置");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    } finally {
      setSavingSessionMediaModels(false);
    }
  };

  const sessionMediaModelsDirty =
    (org?.autoPermissionClassifierModelId ?? "") !== autoClassifierModelDraft ||
    (org?.defaultImageModelId ?? "") !== defaultImageModelDraft ||
    (org?.defaultVideoModelId ?? "") !== defaultVideoModelDraft;

  const hasEnabledOrgModels = enabledOrgModels.length > 0;
  const prevHasEnabledModelsRef = useRef(hasEnabledOrgModels);
  useEffect(() => {
    if (!prevHasEnabledModelsRef.current && hasEnabledOrgModels) {
      setBotModelExpandedOverride(null);
      setSessionMediaExpandedOverride(null);
    }
    prevHasEnabledModelsRef.current = hasEnabledOrgModels;
  }, [hasEnabledOrgModels]);
  const botModelExpanded =
    botModelExpandedOverride ??
    (hasEnabledOrgModels || isConfiguredBotModelInvalid || isConfiguredRouterModelInvalid);
  const sessionMediaExpanded =
    sessionMediaExpandedOverride ?? (hasEnabledOrgModels || invalidSessionMediaLabels.length > 0);
  const showHeaderAddProviderBtn =
    canWrite && activeSubTab === "providers" && providers.length > 0;
  const botReasoningDisabledReason = !hasEnabledOrgModels
    ? "请先添加并启用组织模型"
    : !botSupportsReasoning
      ? "当前模型不支持深度推理"
      : undefined;
  const routerReasoningDisabledReason = !hasEnabledOrgModels
    ? "请先添加并启用组织模型"
    : !routerSupportsReasoning
      ? "当前模型不支持深度推理"
      : undefined;

  const botModelCardNode = (
    <PanelCard
      data-testid="admin-bot-model-card"
      headerNoMargin={!botModelExpanded}
      header={
        <button
          type="button"
          data-testid="admin-bot-model-header-toggle"
          aria-expanded={botModelExpanded}
          onClick={() => setBotModelExpandedOverride(!botModelExpanded)}
          className="group -ml-1.5 flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-xl px-1.5 py-1 text-left transition hover:bg-hover/60"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="shrink-0 text-fg-muted group-hover:text-fg" aria-hidden="true">
              {botModelExpanded ? (
                <ChevronDown className="h-4 w-4" />
              ) : (
                <ChevronRight className="h-4 w-4" />
              )}
            </span>
            <h2 className="whitespace-nowrap text-sm font-semibold">Bot 运行模型</h2>
            {!botModelExpanded && !hasEnabledOrgModels && (
              <span className="text-[11px] font-normal text-fg-muted">
                暂无已启用模型 · 添加供应商并启用模型后可配置
              </span>
            )}
            {isConfiguredBotModelInvalid && (
              <StatusBadge tone="warn" label="当前指定的执行模型已停用，请重新选择" />
            )}
            {isConfiguredRouterModelInvalid && (
              <StatusBadge tone="warn" label="当前指定的调度模型已停用，请重新选择" />
            )}
          </div>
        </button>
      }
    >
      {botModelExpanded && (
        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_240px]">
            <div className="space-y-1">
              <label className="flex h-4 items-center gap-1.5 text-[11px] font-medium leading-4 text-fg-secondary">
                <Bot className="h-3.5 w-3.5 shrink-0 text-accent" />
                <span>执行模型</span>
              </label>
              <Select
                aria-label="Bot 运行模型"
                data-testid="admin-bot-model-select"
                title={!hasEnabledOrgModels ? "请先添加并启用组织模型" : undefined}
                surface="composer"
                controlSize="md"
                fullWidth
                disabled={!canWrite || savingBotModel || !hasEnabledOrgModels}
                value={botModelDraft}
                onValueChange={handleBotModelChange}
                options={[
                  {
                    value: "",
                    label: hasEnabledOrgModels
                      ? "未指定（默认使用首个已启用模型）"
                      : "请先添加并启用组织模型"
                  },
                  ...enabledOrgModels.map((m) => ({
                    value: m.id,
                    label: `${m.providerName} · ${m.label} (${m.modelKey})`
                  }))
                ]}
              />
            </div>
            <div className="space-y-1">
              <label className="flex h-4 items-center text-[11px] font-medium leading-4 text-fg-secondary">
                执行推理强度
              </label>
              <Select
                aria-label="Bot 推理强度"
                data-testid="admin-bot-reasoning-effort-select"
                title={botReasoningDisabledReason}
                surface="composer"
                controlSize="md"
                fullWidth
                disabled={!canWrite || savingBotModel || !botSupportsReasoning}
                value={botSupportsReasoning ? botReasoningEffortDraft : ""}
                onValueChange={setBotReasoningEffortDraft}
                options={
                  botSupportsReasoning
                    ? [
                        {
                          value: "",
                          label: effectiveBotDraftModel
                            ? `跟随模型默认（${formatReasoningEffortLabel(effectiveBotDraftModel.reasoningEffort)}）`
                            : "跟随模型默认"
                        },
                        { value: "off", label: "关闭（快速）" },
                        ...botAllowedEfforts
                          .filter((eff) => eff !== "off")
                          .map((eff) => ({
                            value: eff,
                            label: formatReasoningEffortLabel(eff)
                          }))
                      ]
                    : [{ value: "", label: botReasoningDisabledReason ?? "当前模型不支持深度推理" }]
                }
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_240px]">
            <div className="space-y-1">
              <label className="flex h-4 items-center gap-1.5 text-[11px] font-medium leading-4 text-fg-secondary">
                <Zap className="h-3.5 w-3.5 shrink-0 text-fg-muted" />
                <span>调度模型</span>
              </label>
              <Select
                aria-label="Bot 调度模型"
                data-testid="admin-bot-router-model-select"
                title={!hasEnabledOrgModels ? "请先添加并启用组织模型" : undefined}
                surface="composer"
                controlSize="md"
                fullWidth
                disabled={!canWrite || savingBotModel || !hasEnabledOrgModels}
                value={botRouterModelDraft}
                onValueChange={handleRouterModelChange}
                options={[
                  {
                    value: "",
                    label: hasEnabledOrgModels ? "跟随执行模型" : "请先添加并启用组织模型"
                  },
                  ...enabledOrgModels.map((m) => ({
                    value: m.id,
                    label: `${m.providerName} · ${m.label} (${m.modelKey})`
                  }))
                ]}
              />
            </div>
            <div className="space-y-1">
              <label className="flex h-4 items-center text-[11px] font-medium leading-4 text-fg-secondary">
                调度推理强度
              </label>
              <Select
                aria-label="Bot 调度推理强度"
                data-testid="admin-bot-router-reasoning-effort-select"
                title={routerReasoningDisabledReason}
                surface="composer"
                controlSize="md"
                fullWidth
                disabled={!canWrite || savingBotModel || !routerSupportsReasoning}
                value={routerSupportsReasoning ? botRouterReasoningEffortDraft : ""}
                onValueChange={setBotRouterReasoningEffortDraft}
                options={
                  routerSupportsReasoning
                    ? [
                        {
                          value: "",
                          label: effectiveRouterDraftModel
                            ? `跟随模型默认（${formatReasoningEffortLabel(effectiveRouterDraftModel.reasoningEffort)}）`
                            : "跟随模型默认"
                        },
                        { value: "off", label: "关闭（快速）" },
                        ...routerAllowedEfforts
                          .filter((eff) => eff !== "off")
                          .map((eff) => ({
                            value: eff,
                            label: formatReasoningEffortLabel(eff)
                          }))
                      ]
                    : [{ value: "", label: routerReasoningDisabledReason ?? "当前模型不支持深度推理" }]
                }
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-subtle pt-3">
            <div className="flex items-center gap-2.5">
              <span className="shrink-0 text-fg-secondary">单 Bot 并行上限</span>
              <div className="w-24">
                <Input
                  type="number"
                  min={1}
                  max={16}
                  aria-label="单 Bot 并行任务上限"
                  data-testid="admin-bot-max-workers-input"
                  disabled={!canWrite || savingBotModel}
                  value={botMaxWorkersDraft}
                  onChange={(e) => setBotMaxWorkersDraft(e.target.value)}
                />
              </div>
              <span className="text-fg-muted">1–16 个并发任务</span>
            </div>
            {canWrite && (
              <Button
                type="button"
                variant="primary"
                size="md"
                data-testid="admin-bot-model-save-btn"
                disabled={savingBotModel || !botModelDirty || !isMaxWorkersValid}
                onClick={() => void handleSaveBotModel()}
                className="px-3 py-1.5"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{savingBotModel ? "保存中..." : "保存"}</span>
              </Button>
            )}
          </div>
        </div>
      )}
    </PanelCard>
  );

  const sessionMediaModelsCardNode = (
    <PanelCard
      data-testid="admin-session-media-models-card"
      headerNoMargin={!sessionMediaExpanded}
      header={
        <button
          type="button"
          data-testid="admin-session-media-models-header-toggle"
          aria-expanded={sessionMediaExpanded}
          onClick={() => setSessionMediaExpandedOverride(!sessionMediaExpanded)}
          className="group -ml-1.5 flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-xl px-1.5 py-1 text-left transition hover:bg-hover/60"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="shrink-0 text-fg-muted group-hover:text-fg" aria-hidden="true">
              {sessionMediaExpanded ? (
                <ChevronDown className="h-4 w-4" />
              ) : (
                <ChevronRight className="h-4 w-4" />
              )}
            </span>
            <h2 className="whitespace-nowrap text-sm font-semibold">会话与媒体默认模型</h2>
            {!sessionMediaExpanded && !hasEnabledOrgModels && (
              <span className="text-[11px] font-normal text-fg-muted">
                暂无已启用模型 · 添加供应商并启用模型后可配置
              </span>
            )}
            {invalidSessionMediaLabels.length > 0 && (
              <StatusBadge
                tone="warn"
                label={`${invalidSessionMediaLabels.join("、")}已失效或不可用，请重新选择`}
              />
            )}
          </div>
        </button>
      }
    >
      {sessionMediaExpanded && (
        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
            <div className="space-y-1">
              <label className="flex h-4 items-center gap-1.5 text-[11px] font-medium leading-4 text-fg-secondary">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-accent" />
                <span>自动模式判定模型</span>
              </label>
              <Select
                aria-label="自动模式判定模型"
                data-testid="admin-auto-classifier-model-select"
                surface="composer"
                controlSize="md"
                fullWidth
                disabled={!canWrite || savingSessionMediaModels}
                value={autoClassifierModelDraft}
                onValueChange={setAutoClassifierModelDraft}
                options={[
                  {
                    value: "",
                    label: "未指定（跟随当前会话模型）"
                  },
                  ...enabledOrgModels.map((m) => ({
                    value: m.id,
                    label: `${m.providerName} · ${m.label} (${m.modelKey})`
                  }))
                ]}
              />
            </div>

            <div className="space-y-1">
              <label className="flex h-4 items-center gap-1.5 text-[11px] font-medium leading-4 text-fg-secondary">
                <ImageIcon className="h-3.5 w-3.5 shrink-0 text-fg-muted" />
                <span>默认生成图片模型</span>
              </label>
              <Select
                aria-label="默认生成图片模型"
                data-testid="admin-default-image-model-select"
                surface="composer"
                controlSize="md"
                fullWidth
                disabled={!canWrite || savingSessionMediaModels}
                value={defaultImageModelDraft}
                onValueChange={setDefaultImageModelDraft}
                options={[
                  {
                    value: "",
                    label:
                      enabledImageModels.length > 0
                        ? "未指定（自动选取可用生图模型）"
                        : "暂无已启用的生图模型"
                  },
                  ...enabledImageModels.map((m) => ({
                    value: m.id,
                    label: `${m.providerName} · ${m.label} (${m.modelKey})`
                  }))
                ]}
              />
            </div>

            <div className="space-y-1">
              <label className="flex h-4 items-center gap-1.5 text-[11px] font-medium leading-4 text-fg-secondary">
                <Film className="h-3.5 w-3.5 shrink-0 text-fg-muted" />
                <span>默认生成视频模型</span>
              </label>
              <Select
                aria-label="默认生成视频模型"
                data-testid="admin-default-video-model-select"
                surface="composer"
                controlSize="md"
                fullWidth
                disabled={!canWrite || savingSessionMediaModels}
                value={defaultVideoModelDraft}
                onValueChange={setDefaultVideoModelDraft}
                options={[
                  {
                    value: "",
                    label:
                      enabledVideoModels.length > 0
                        ? "未指定（自动选取可用生视频模型）"
                        : "暂无已启用的生视频模型"
                  },
                  ...enabledVideoModels.map((m) => ({
                    value: m.id,
                    label: `${m.providerName} · ${m.label} (${m.modelKey})`
                  }))
                ]}
              />
            </div>
          </div>

          {canWrite && (
            <div className="flex items-center justify-end border-t border-subtle pt-3">
              <Button
                type="button"
                variant="primary"
                size="md"
                data-testid="admin-session-media-models-save-btn"
                disabled={savingSessionMediaModels || !sessionMediaModelsDirty}
                onClick={() => void handleSaveSessionMediaModels()}
                className="px-3 py-1.5"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{savingSessionMediaModels ? "保存中..." : "保存"}</span>
              </Button>
            </div>
          )}
        </div>
      )}
    </PanelCard>
  );

  return (
    <div className="space-y-4" data-testid="admin-providers-view">
      <div
        data-testid="admin-providers-header"
        className="flex flex-wrap items-center justify-between gap-2 lg:flex-nowrap"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-3 lg:flex-nowrap">
          <h1 className="font-editorial shrink-0 whitespace-nowrap text-xl font-semibold">
            供应商与模型
          </h1>
          <div
            role="tablist"
            aria-label="模型管理视图切换"
            className="inline-flex shrink-0 items-center whitespace-nowrap rounded-xl border border-subtle bg-sidebar p-0.5 text-xs"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeSubTab === "providers"}
              data-testid="admin-models-tab-providers"
              onClick={() => setActiveSubTab("providers")}
              className={`whitespace-nowrap rounded-lg px-3 py-1 font-medium transition ${
                activeSubTab === "providers"
                  ? "bg-elevated text-fg shadow-xs"
                  : "text-fg-secondary hover:text-fg"
              }`}
            >
              组织供应商与模型
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeSubTab === "catalog"}
              data-testid="admin-models-tab-catalog"
              onClick={() => setActiveSubTab("catalog")}
              className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1 font-medium transition ${
                activeSubTab === "catalog"
                  ? "bg-elevated text-fg shadow-xs"
                  : "text-fg-secondary hover:text-fg"
              }`}
            >
              <span>标准模型目录</span>
              <span className="font-code text-[10.5px] text-fg-muted">
                {catalogSyncStatus?.totalModels ?? catalogEntries.length}
              </span>
            </button>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
          <Button
            variant="secondary"
            size="md"
            onClick={() => {
              if (activeSubTab === "catalog") {
                setCatalogRefreshVersion((v) => v + 1);
              } else {
                void load();
              }
            }}
            className="shrink-0 whitespace-nowrap px-3 py-1.5 font-normal"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </Button>
          {showHeaderAddProviderBtn && (
            <Button
              type="button"
              variant="primary"
              size="md"
              data-testid="admin-providers-add-btn"
              aria-expanded={formOpen}
              onClick={() => setFormOpen(true)}
              className="shrink-0 whitespace-nowrap"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新增组织供应商</span>
            </Button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      {activeSubTab === "catalog" ? (
        <ModelCatalogBrowser
          client={client}
          syncStatus={catalogSyncStatus}
          refreshVersion={catalogRefreshVersion}
          onSyncStatusChange={(nextStatus) => setCatalogSyncStatus(nextStatus)}
          canWrite={canWrite}
          syncingCatalog={syncingCatalog}
          onSyncCatalog={() => void handleSyncCatalog()}
        />
      ) : (
        <>
      {loading && providers.length === 0 ? (
        <PanelCard data-testid="admin-providers-loading">
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-fg-muted">
            <RefreshCw className="h-3.5 w-3.5 animate-spin" />
            <span>正在加载组织供应商与模型目录...</span>
          </div>
        </PanelCard>
      ) : (
        <>
          {hasEnabledOrgModels && botModelCardNode}
          {hasEnabledOrgModels && sessionMediaModelsCardNode}

          {providers.length === 0 ? (
        <PanelCard data-testid="admin-providers-empty">
          <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-accent-soft text-accent">
              <KeyRound className="h-5 w-5" />
            </div>
            <div className="max-w-md text-sm font-semibold">尚未配置任何组织供应商</div>
            {canWrite && (
              <Button
                type="button"
                variant="primary"
                size="md"
                data-testid="admin-providers-empty-add-btn"
                aria-expanded={formOpen}
                onClick={() => setFormOpen(true)}
                className="shrink-0 whitespace-nowrap"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>新增组织供应商</span>
              </Button>
            )}
          </div>
        </PanelCard>
      ) : (
        <div className="space-y-3">
          {providers.map((prov) => {
            const isExp = expanded[prov.id] ?? true;
            const provModels = models.filter((m) => m.providerId === prov.id);
            const check = checkResults[prov.id];
            const discovered = discoveredByProvider[prov.id] ?? [];
            const provBusy = providerBusy.isBusy(prov.id);

            const metaSegments = [
              prov.baseUrl || null,
              prov.apiKeyMasked ? prov.apiKeyMasked : prov.apiKeyEnv ? `环境变量:${prov.apiKeyEnv}` : null,
              prov.remark || null
            ].filter(Boolean) as string[];

            return (
              <PanelCard
                key={prov.id}
                data-testid={`admin-provider-card-${prov.id}`}
                headerNoMargin={!isExp}
                header={
                  <button
                    type="button"
                    data-testid={`admin-provider-header-${prov.id}`}
                    aria-expanded={isExp}
                    aria-label={`${isExp ? "折叠" : "展开"}供应商 ${prov.name}`}
                    onClick={() => setExpanded((p) => ({ ...p, [prov.id]: !isExp }))}
                    className="group -ml-1.5 flex w-full min-w-0 cursor-pointer flex-col items-start gap-1 rounded-xl px-1.5 py-1 text-left text-xs transition hover:bg-hover/60"
                  >
                    <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
                      <span className="shrink-0 text-fg-muted group-hover:text-fg" aria-hidden="true">
                        {isExp ? (
                          <ChevronDown className="h-4 w-4" />
                        ) : (
                          <ChevronRight className="h-4 w-4" />
                        )}
                      </span>
                      <KeyRound className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                      <span className="font-semibold text-fg">{prov.name}</span>
                      <StatusBadge tone="neutral" label={formatProviderTypeLabel(prov.type)} />
                      <span className="text-[11px] text-fg-muted">{provModels.length} 个模型</span>
                      {!prov.enabled && <StatusBadge tone="neutral" label="已停用" />}
                      {check && (
                        <StatusBadge
                          tone={check.ok ? "success" : "danger"}
                          label={check.ok ? `连通 ${check.latencyMs}ms` : check.error || "失败"}
                        />
                      )}
                    </div>
                    {metaSegments.length > 0 && (
                      <div
                        className="font-code flex w-full items-center gap-1.5 truncate pl-6 text-[11px] text-fg-muted"
                        title={metaSegments.join(" · ")}
                      >
                        {metaSegments.map((seg, idx) => (
                          <React.Fragment key={`${prov.id}-meta-${idx}`}>
                            {idx > 0 && <span aria-hidden="true">·</span>}
                            <span className="truncate">{seg}</span>
                          </React.Fragment>
                        ))}
                      </div>
                    )}
                  </button>
                }
                actions={
                  canWrite ? (
                    <div
                      className="flex shrink-0 items-center gap-1.5 whitespace-nowrap"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {confirmDeleteProviderId === prov.id ? (
                        <div
                          className="inline-flex items-center gap-1.5 whitespace-nowrap"
                          data-testid={`provider-delete-confirm-${prov.id}`}
                        >
                          <Button
                            variant="dangerSolid"
                            size="xs"
                            disabled={provBusy}
                            aria-label={`确认删除供应商 ${prov.name}`}
                            onClick={() => void handleDeleteProvider(prov.id)}
                            className="gap-1 whitespace-nowrap"
                          >
                            <Trash2 className="h-3 w-3" />
                            <span>确认删除</span>
                          </Button>
                          <Button
                            variant="secondary"
                            size="xs"
                            disabled={provBusy}
                            onClick={() => setConfirmDeleteProviderId(null)}
                            className="whitespace-nowrap font-normal"
                          >
                            取消
                          </Button>
                        </div>
                      ) : (
                        <>
                          <Button
                            variant="secondary"
                            size="xs"
                            disabled={provBusy}
                            onClick={() => void handleCheck(prov.id)}
                            className="shrink-0 gap-1 whitespace-nowrap font-normal"
                          >
                            <Zap className="h-3 w-3" />
                            <span>测速</span>
                          </Button>
                          <DropdownButton
                            variant="secondary"
                            size="xs"
                            hideChevron
                            disabled={provBusy}
                            placement="bottom-end"
                            data-testid={`admin-provider-more-${prov.id}`}
                            menuTestId={`admin-provider-more-menu-${prov.id}`}
                            aria-label={`更多操作 ${prov.name}`}
                            menuAriaLabel={`供应商 ${prov.name} 更多操作`}
                            triggerClassName="shrink-0 gap-1 whitespace-nowrap font-normal"
                            icon={<MoreHorizontal className="h-3.5 w-3.5" />}
                            label="更多"
                            groups={[
                              {
                                id: "ops",
                                items: [
                                  {
                                    id: "fetch-models",
                                    label: "拉取模型",
                                    icon: <Download className="h-3.5 w-3.5" />,
                                    disabled: provBusy,
                                    testId: `admin-provider-fetch-btn-${prov.id}`,
                                    onSelect: () => void handleFetchModels(prov.id)
                                  },
                                  {
                                    id: "edit",
                                    label: "编辑",
                                    ariaLabel: `编辑供应商 ${prov.name}`,
                                    icon: <Pencil className="h-3.5 w-3.5" />,
                                    disabled: provBusy,
                                    testId: `admin-provider-edit-btn-${prov.id}`,
                                    onSelect: () => handleOpenEditProvider(prov)
                                  },
                                  {
                                    id: "toggle",
                                    label: prov.enabled ? "停用" : "启用",
                                    icon: prov.enabled ? (
                                      <PowerOff className="h-3.5 w-3.5" />
                                    ) : (
                                      <Power className="h-3.5 w-3.5" />
                                    ),
                                    disabled: provBusy,
                                    testId: `admin-provider-toggle-btn-${prov.id}`,
                                    onSelect: () => void handleToggleProviderEnabled(prov)
                                  }
                                ]
                              },
                              {
                                id: "danger",
                                items: [
                                  {
                                    id: "delete",
                                    label: "删除供应商",
                                    ariaLabel: `删除供应商 ${prov.name}`,
                                    icon: <Trash2 className="h-3.5 w-3.5" />,
                                    tone: "danger",
                                    disabled: provBusy,
                                    testId: `admin-provider-delete-btn-${prov.id}`,
                                    onSelect: () => setConfirmDeleteProviderId(prov.id)
                                  }
                                ]
                              }
                            ]}
                          />
                        </>
                      )}
                    </div>
                  ) : undefined
                }
              >
                {isExp && (
                  <div className="space-y-3 border-t border-subtle pt-2.5">
                    {discovered.length > 0 && canWrite && (
                      <div className="rounded-xl bg-sidebar p-2.5 text-xs">
                        <div className="mb-1.5 text-[11px] font-medium text-fg-secondary">
                          从上游发现 {discovered.length} 个模型
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {discovered.map((dm) => {
                            const exists = provModels.some((m) => m.modelKey === dm.model);
                            return (
                              <button
                                key={dm.model}
                                type="button"
                                disabled={exists}
                                onClick={() => void handlePublishDiscoveredModel(prov.id, dm)}
                                className="flex items-center gap-1 rounded-lg border border-subtle bg-elevated px-2 py-1 text-[11px] hover:bg-hover disabled:opacity-50"
                              >
                                {exists ? (
                                  <Check className="h-3 w-3 text-success" />
                                ) : (
                                  <Plus className="h-3 w-3" />
                                )}
                                <span>{dm.label || dm.model}</span>
                                {dm.contextWindowTokens && (
                                  <span className="font-code opacity-70">
                                    {formatContextWindow(dm.contextWindowTokens)}
                                  </span>
                                )}
                                {dm.supportsVision && <span className="opacity-70">· 读图</span>}
                                {dm.supportsReasoning && <span className="opacity-70">· 推理</span>}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-fg-secondary">
                        已发布模型 ({provModels.length})
                      </span>
                      {canWrite && (
                        <Button
                          variant="primary"
                          size="xs"
                          data-testid={`admin-provider-add-model-btn-${prov.id}`}
                          onClick={() => setModelModal({ mode: "create", provider: prov })}
                          className="gap-1 px-2.5 py-1"
                        >
                          <Plus className="h-3 w-3" />
                          <span>新增模型</span>
                        </Button>
                      )}
                    </div>

                    {provModels.length === 0 ? (
                      <div className="rounded-xl bg-sidebar px-3 py-4 text-center text-[11px] text-fg-muted">
                        {canWrite
                          ? "该供应商暂未发布模型"
                          : "该供应商暂未发布模型"}
                      </div>
                    ) : (
                      <div className="divide-y divide-subtle rounded-xl border border-subtle bg-sidebar">
                        {provModels.map((m) => {
                          const modBusy = modelBusy.isBusy(m.id);
                          const pricingText = `$${m.inputPricePerMtok}/$${m.outputPricePerMtok} /Mtok`;
                          const grantedCount = m.grantedUserIds?.length ?? 0;
                          const extraText = !canWrite
                            ? formatModelVisibilityLabel(m.visibility)
                            : m.visibility === "selected_users"
                              ? `已授权 ${grantedCount} 人`
                              : null;
                          const assignedRoles = [
                            ...(org?.botModelId === m.id ? ["Bot 执行"] : []),
                            ...(org?.botRouterModelId === m.id ? ["Bot 调度"] : []),
                            ...(org?.autoPermissionClassifierModelId === m.id ? ["自动判定"] : []),
                            ...(org?.defaultImageModelId === m.id ? ["默认生图"] : []),
                            ...(org?.defaultVideoModelId === m.id ? ["默认生视频"] : [])
                          ];
                          const visibleRoles = assignedRoles.slice(0, 2);
                          const overflowRoles = assignedRoles.slice(2);

                          return (
                            <div
                              key={m.id}
                              data-testid={`admin-model-row-${m.id}`}
                              className={`flex items-center justify-between gap-4 px-3 py-2.5 text-xs ${
                                m.enabled ? "" : "opacity-65"
                              }`}
                            >
                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-medium text-fg">{m.label}</span>
                                  <span className="font-code text-[11px] text-fg-muted">
                                    {m.modelKey}
                                  </span>
                                  {!canWrite && !m.enabled && <StatusBadge tone="neutral" label="已停用" />}
                                  {visibleRoles.map((roleLabel) => (
                                    <StatusBadge key={roleLabel} tone="accent" label={roleLabel} />
                                  ))}
                                  {overflowRoles.length > 0 && (
                                    <span
                                      title={assignedRoles.join("、")}
                                      className="rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent"
                                    >
                                      +{overflowRoles.length}
                                    </span>
                                  )}
                                </div>
                                <ModelSpecSummary
                                  surface="inset"
                                  inputModalities={m.inputModalities}
                                  outputModalities={m.outputModalities}
                                  supportsVision={m.supportsVision}
                                  supportsImageGeneration={m.supportsImageGeneration}
                                  supportsVideoGeneration={m.supportsVideoGeneration}
                                  supportsReasoning={m.supportsReasoning}
                                  supportedReasoningEfforts={m.supportedReasoningEfforts}
                                  defaultReasoningEffort={m.supportsReasoning ? m.reasoningEffort : null}
                                  contextWindowTokens={m.contextWindowTokens}
                                  maxOutputTokens={m.maxOutputTokens}
                                  pricingText={pricingText}
                                  extraText={extraText}
                                />
                              </div>

                              {canWrite && (
                                <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
                                  {confirmDeleteModelId === m.id ? (
                                    <div
                                      className="inline-flex items-center gap-1.5 whitespace-nowrap"
                                      data-testid={`model-delete-confirm-${m.id}`}
                                    >
                                      <Button
                                        variant="dangerSolid"
                                        size="xs"
                                        disabled={modBusy}
                                        aria-label={`确认删除模型 ${m.label}`}
                                        onClick={() => void handleDeleteModel(m.id)}
                                        className="gap-1 whitespace-nowrap"
                                      >
                                        <Trash2 className="h-3 w-3" />
                                        <span>确认删除</span>
                                      </Button>
                                      <Button
                                        variant="secondary"
                                        size="xs"
                                        disabled={modBusy}
                                        onClick={() => setConfirmDeleteModelId(null)}
                                        className="whitespace-nowrap font-normal"
                                      >
                                        取消
                                      </Button>
                                    </div>
                                  ) : (
                                    <>
                                      <Select
                                        aria-label={`${m.modelKey} 可见范围`}
                                        surface="elevated"
                                        controlSize="xs"
                                        alignWidth="content"
                                        disabled={modBusy}
                                        value={m.visibility}
                                        onValueChange={(val) =>
                                          void handleUpdateModelVisibility(m, val as ModelVisibility)
                                        }
                                        options={[
                                          { value: "org_all", label: "全员可见" },
                                          { value: "selected_users", label: "指定成员可见" }
                                        ]}
                                      />

                                      <Switch
                                        checked={m.enabled}
                                        disabled={modBusy}
                                        aria-label={`${m.enabled ? "停用" : "启用"}模型 ${m.label}`}
                                        title={m.enabled ? "已启用，点击停用" : "已停用，点击启用"}
                                        onCheckedChange={() => void handleToggleModelEnabled(m)}
                                      />

                                      <DropdownButton
                                        variant="secondary"
                                        size="xs"
                                        hideChevron
                                        disabled={modBusy}
                                        placement="bottom-end"
                                        data-testid={`admin-model-more-${m.id}`}
                                        menuTestId={`admin-model-more-menu-${m.id}`}
                                        aria-label={`更多操作 ${m.label}`}
                                        menuAriaLabel={`模型 ${m.label} 更多操作`}
                                        triggerClassName="shrink-0 gap-1 whitespace-nowrap font-normal"
                                        icon={<MoreHorizontal className="h-3.5 w-3.5" />}
                                        label="更多"
                                        groups={[
                                          {
                                            id: "ops",
                                            items: [
                                              {
                                                id: "edit",
                                                label: "编辑",
                                                ariaLabel: `编辑模型 ${m.label}`,
                                                icon: <Pencil className="h-3.5 w-3.5" />,
                                                disabled: modBusy,
                                                testId: `admin-model-edit-btn-${m.id}`,
                                                onSelect: () =>
                                                  setModelModal({ mode: "edit", provider: prov, model: m })
                                              },
                                              ...(m.visibility === "selected_users"
                                                ? [
                                                    {
                                                      id: "members",
                                                      label: `指定成员（${grantedCount}）`,
                                                      ariaLabel: `${m.modelKey} 授权成员`,
                                                      icon: <Users className="h-3.5 w-3.5" />,
                                                      disabled: modBusy,
                                                      testId: `admin-model-members-btn-${m.id}`,
                                                      onSelect: () => {
                                                        setMembersDraftIds(m.grantedUserIds ?? []);
                                                        setMembersModalModelId(m.id);
                                                      }
                                                    }
                                                  ]
                                                : [])
                                            ]
                                          },
                                          {
                                            id: "danger",
                                            items: [
                                              {
                                                id: "delete",
                                                label: "删除模型",
                                                ariaLabel: `移除模型 ${m.label}`,
                                                icon: <Trash2 className="h-3.5 w-3.5" />,
                                                tone: "danger",
                                                disabled: modBusy,
                                                testId: `admin-model-delete-btn-${m.id}`,
                                                onSelect: () => setConfirmDeleteModelId(m.id)
                                              }
                                            ]
                                          }
                                        ]}
                                      />
                                    </>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </PanelCard>
            );
          })}
        </div>
      )}
          {!hasEnabledOrgModels && botModelCardNode}
          {!hasEnabledOrgModels && sessionMediaModelsCardNode}
        </>
      )}
        </>
      )}

      {canWrite && (
        <AdminModal
          open={formOpen}
          data-testid="admin-create-provider-modal"
          title="添加组织级模型供应商"
          onClose={closeCreateProviderModal}
        >
          <form
            id="admin-create-provider-form"
            onSubmit={(e) => void handleCreateProvider(e)}
            className="space-y-4 text-xs"
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-fg-secondary">协议类型</label>
                <Select
                  aria-label="组织供应商协议类型"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  value={pType}
                  onValueChange={(val) => setPType(val as LlmProviderId)}
                  options={PROVIDER_TYPES.map((t) => ({ value: t.id, label: t.label }))}
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-fg-secondary">供应商显示名</label>
                <Input
                  type="text"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  aria-label="组织供应商名称"
                  placeholder="例如：公司 OpenAI 主线路"
                  value={pName}
                  onChange={(e) => setPName(e.target.value)}
                  required
                />
              </div>
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[11px] font-medium text-fg-secondary">Base URL（可选）</label>
                <Input
                  type="text"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  aria-label="组织供应商 Base URL"
                  placeholder={PROVIDER_TYPES.find((t) => t.id === pType)?.placeholderUrl}
                  value={pBaseUrl}
                  onChange={(e) => setPBaseUrl(e.target.value)}
                  className="font-code"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-fg-secondary">API Key</label>
                <Input
                  type="password"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  aria-label="组织供应商 API Key"
                  placeholder="sk-..."
                  value={pApiKey}
                  onChange={(e) => setPApiKey(e.target.value)}
                  className="font-code"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-fg-secondary">或中控环境变量名</label>
                <Input
                  type="text"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  aria-label="组织供应商 API Key 环境变量"
                  placeholder="OPENAI_API_KEY"
                  value={pEnv}
                  onChange={(e) => setPEnv(e.target.value)}
                  className="font-code"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t border-subtle pt-3">
              <Button
                type="button"
                variant="secondary"
                size="md"
                disabled={savingProvider}
                onClick={closeCreateProviderModal}
              >
                取消
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="md"
                disabled={savingProvider}
              >
                {savingProvider ? "保存中..." : "保存供应商"}
              </Button>
            </div>
          </form>
        </AdminModal>
      )}

      {canWrite && editingProvider && (
        <AdminModal
          open
          data-testid="admin-provider-editor-modal"
          title={`编辑组织供应商 · ${editingProvider.name}`}
          subtitle={formatProviderTypeLabel(editingProvider.type)}
          onClose={() => setEditingProvider(null)}
        >
          <OrgProviderEditorForm
            key={editingProvider.id}
            provider={editingProvider}
            onSubmit={handleUpdateProvider}
            onCancel={() => setEditingProvider(null)}
          />
        </AdminModal>
      )}

      {canWrite && modelModal && (
        <AdminModal
          open
          data-testid="admin-model-editor-modal"
          title={
            modelModal.mode === "create"
              ? `新增模型 · ${modelModal.provider.name}`
              : `编辑模型 · ${modelModal.model.label}`
          }
          subtitle={`${formatProviderTypeLabel(modelModal.provider.type)}`}
          onClose={() => setModelModal(null)}
        >
          <ModelMetadataEditor
            key={
              modelModal.mode === "create"
                ? `create-${modelModal.provider.id}`
                : `edit-${modelModal.model.id}`
            }
            mode={modelModal.mode}
            providerId={modelModal.provider.id}
            providerType={modelModal.provider.type}
            catalog={catalogEntries}
            initialValue={
              modelModal.mode === "edit"
                ? {
                    id: modelModal.model.id,
                    providerId: modelModal.model.providerId,
                    modelKey: modelModal.model.modelKey,
                    label: modelModal.model.label,
                    enabled: modelModal.model.enabled,
                    catalogModelId: modelModal.model.catalogModelId ?? null,
                    inputModalities: resolveModelInputModalities(modelModal.model),
                    outputModalities: resolveModelOutputModalities(modelModal.model),
                    supportsVision: modelModal.model.supportsVision,
                    supportsImageGeneration: modelModal.model.supportsImageGeneration ?? false,
                    imageGenerationConfig: modelModal.model.imageGenerationConfig ?? null,
                    supportsVideoGeneration: modelModal.model.supportsVideoGeneration ?? false,
                    videoGenerationConfig: modelModal.model.videoGenerationConfig ?? null,
                    supportsReasoning: modelModal.model.supportsReasoning,
                    supportedReasoningEfforts: modelModal.model.supportedReasoningEfforts,
                    ...(modelModal.model.reasoningEffortWireMap
                      ? { reasoningEffortWireMap: modelModal.model.reasoningEffortWireMap }
                      : {}),
                    reasoningEffort: modelModal.model.reasoningEffort,
                    contextWindowTokens: modelModal.model.contextWindowTokens,
                    maxOutputTokens: modelModal.model.maxOutputTokens,
                    temperature: modelModal.model.temperature,
                    fallbackModelIds: modelModal.model.fallbackModelIds,
                    inputPricePerMtok: modelModal.model.inputPricePerMtok,
                    outputPricePerMtok: modelModal.model.outputPricePerMtok,
                    currency: modelModal.model.currency,
                    visibility: modelModal.model.visibility,
                    grantedUserIds: modelModal.model.grantedUserIds
                  }
                : undefined
            }
            onSubmit={handleSaveModelMetadata}
            onCancel={() => setModelModal(null)}
          />
        </AdminModal>
      )}

      {canWrite && membersModalModelId && (() => {
        const targetModel = models.find((item) => item.id === membersModalModelId);
        if (!targetModel) return null;
        return (
          <AdminModal
            open
            data-testid="admin-model-members-modal"
            title={`指定授权成员 · ${targetModel.label}`}
            subtitle={targetModel.modelKey}
            onClose={() => {
              if (!savingMembersGrant) setMembersModalModelId(null);
            }}
          >
            <div className="space-y-3 text-xs">
              {members.length === 0 ? (
                <div className="py-6 text-center text-fg-muted">暂无可授权成员</div>
              ) : (
                <div className="max-h-72 divide-y divide-subtle overflow-y-auto rounded-xl border border-subtle bg-sidebar">
                  {members.map((mem) => {
                    const checked = membersDraftIds.includes(mem.userId);
                    return (
                      <div
                        key={mem.userId}
                        className="flex items-center justify-between gap-3 px-3 py-2"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-fg">{mem.displayName}</div>
                          <div className="font-code truncate text-[11px] text-fg-muted">
                            {mem.email}
                          </div>
                        </div>
                        <Switch
                          checked={checked}
                          disabled={savingMembersGrant}
                          aria-label={`授权成员 ${mem.email}`}
                          onCheckedChange={(nextChecked) => {
                            setMembersDraftIds((prev) =>
                              nextChecked
                                ? prev.includes(mem.userId)
                                  ? prev
                                  : [...prev, mem.userId]
                                : prev.filter((id) => id !== mem.userId)
                            );
                          }}
                        />
                      </div>
                    );
                  })}
                </div>
              )}
              <div className="flex justify-end gap-2 border-t border-subtle pt-3">
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  disabled={savingMembersGrant}
                  onClick={() => setMembersModalModelId(null)}
                >
                  取消
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="md"
                  disabled={savingMembersGrant}
                  onClick={async () => {
                    setSavingMembersGrant(true);
                    try {
                      await handleUpdateModelVisibility(
                        targetModel,
                        "selected_users",
                        membersDraftIds
                      );
                      setMembersModalModelId(null);
                    } finally {
                      setSavingMembersGrant(false);
                    }
                  }}
                >
                  {savingMembersGrant ? "保存中..." : "保存授权"}
                </Button>
              </div>
            </div>
          </AdminModal>
        );
      })()}
    </div>
  );
};
