import { enrichDiscoveredModels, fetchProviderModels } from "@tracking-harness/harness-core";
import {
  filterModelsByModalities,
  ImageGenerationConfigSchema,
  normalizeModalities,
  normalizeReasoningEffortWireMap,
  pickDefaultReasoningEffort,
  ReasoningEffortWireMapSchema,
  resolveModelInputModalities,
  resolveModelOutputModalities,
  sortUniqueReasoningEfforts,
  VideoGenerationConfigSchema,
  type ControlModelSummary,
  type ControlModelUpsertInput,
  type ControlProviderSummary,
  type ControlProviderUpsertInput,
  type DiscoveredModel,
  type EffectiveCatalogResponse,
  type EffectiveModelCatalogItem,
  type ImageGenerationConfig,
  type LlmProviderId,
  type ModelModality,
  type ModelModalityFilter,
  type ModelVisibility,
  type OrgPolicyConfig,
  type PlatformRole,
  type ProviderCheckResult,
  type ProviderScope,
  type ReasoningEffort,
  type ReasoningEffortWireMap,
  type VideoGenerationConfig
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase } from "../db/client.js";
import { decryptSecret, encryptSecret, maskApiKey } from "../db/crypto.js";
import { HttpError, newId, toIso, toNullableIso, toNum } from "../errors.js";
import type { AuditService } from "./audit-service.js";
import {
  assertAllowedProviderApiKeyEnvName,
  assertProviderApiKeyEnvAllowed,
  resolveSafeProviderEnv
} from "./env-secret-policy.js";
import type { ModelCatalogService } from "./model-catalog-service.js";
import type { OrgUserService } from "./org-user-service.js";

interface ProviderRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  owner_user_id: string | null;
  scope: ProviderScope;
  name: string;
  type: LlmProviderId;
  base_url: string | null;
  api_key_encrypted: string | null;
  api_key_masked: string | null;
  api_key_env: string | null;
  key_version: number;
  enabled: boolean;
  remark: string | null;
  last_checked_at: unknown;
  last_check_status: "ok" | "error" | null;
  last_check_latency_ms: number | null;
  created_at: unknown;
  updated_at: unknown;
}

interface ModelRow extends Record<string, unknown> {
  id: string;
  provider_id: string;
  org_id: string;
  owner_user_id: string | null;
  scope: ProviderScope;
  provider_type: LlmProviderId;
  provider_name: string;
  model_key: string;
  label: string;
  enabled: boolean;
  catalog_model_id: string | null;
  input_modalities?: unknown;
  output_modalities?: unknown;
  supports_vision: boolean;
  supports_image_generation: boolean;
  image_generation_config: unknown;
  supports_video_generation: boolean;
  video_generation_config: unknown;
  supports_reasoning: boolean;
  supported_reasoning_efforts: unknown;
  reasoning_effort_wire_map?: unknown;
  reasoning_effort: ReasoningEffort;
  context_window_tokens: number;
  max_output_tokens: number;
  temperature: number;
  fallback_model_ids: unknown;
  input_price_per_mtok: unknown;
  output_price_per_mtok: unknown;
  currency: string;
  visibility: ModelVisibility;
  created_at: unknown;
  updated_at: unknown;
}

export interface ResolvedGatewayModel {
  model: ControlModelSummary;
  provider: ControlProviderSummary;
  apiKey: string | undefined;
}

function mapProviderRow(row: ProviderRow): ControlProviderSummary {
  return {
    id: row.id,
    orgId: row.org_id,
    ownerUserId: row.owner_user_id,
    scope: row.scope,
    name: row.name,
    type: row.type,
    baseUrl: row.base_url,
    apiKeyMasked: row.api_key_masked,
    apiKeyEnv: row.api_key_env,
    hasApiKey: Boolean(row.api_key_encrypted || row.api_key_env),
    enabled: Boolean(row.enabled),
    remark: row.remark,
    lastCheckedAt: toNullableIso(row.last_checked_at),
    lastCheckStatus: row.last_check_status,
    lastCheckLatencyMs: row.last_check_latency_ms,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

function parseFallbackIds(val: unknown): string[] {
  if (Array.isArray(val)) return val.map(String);
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseSupportedEfforts(val: unknown): ReasoningEffort[] {
  const valid = new Set<ReasoningEffort>(["off", "low", "medium", "high", "xhigh", "max"]);
  const raw = Array.isArray(val)
    ? val
    : typeof val === "string"
      ? (() => {
          try {
            const parsed = JSON.parse(val);
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        })()
      : [];
  return raw.filter((item): item is ReasoningEffort => typeof item === "string" && valid.has(item as ReasoningEffort));
}

function parseReasoningEffortWireMap(val: unknown): ReasoningEffortWireMap | undefined {
  const parsed = parseJsonConfig<ReasoningEffortWireMap>(val, ReasoningEffortWireMapSchema);
  return normalizeReasoningEffortWireMap(parsed);
}

function parseJsonConfig<T>(
  raw: unknown,
  schema: { safeParse: (val: unknown) => { success: boolean; data?: T } }
): T | null {
  if (raw == null) return null;
  let obj: unknown = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) return null;
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const parsed = schema.safeParse(obj);
  return parsed.success && parsed.data ? parsed.data : null;
}

function parseModalitiesColumn(
  raw: unknown,
  fallback: readonly ModelModality[]
): ModelModality[] {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? (() => {
          try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        })()
      : [];
  return normalizeModalities(arr, fallback);
}

function mapModelRow(row: ModelRow, grantedUserIds?: string[]): ControlModelSummary {
  const inputFallback: ModelModality[] = row.supports_vision ? ["text", "image"] : ["text"];
  const outputFallback: ModelModality[] = ["text"];
  if (row.supports_image_generation) outputFallback.push("image");
  if (row.supports_video_generation) outputFallback.push("video");
  const inputModalities = parseModalitiesColumn(row.input_modalities, inputFallback);
  const outputModalities = parseModalitiesColumn(row.output_modalities, outputFallback);
  const supportsVision = inputModalities.includes("image");
  const supportsImageGeneration = outputModalities.includes("image");
  const supportsVideoGeneration = outputModalities.includes("video");
  return {
    id: row.id,
    providerId: row.provider_id,
    orgId: row.org_id,
    ownerUserId: row.owner_user_id,
    scope: row.scope,
    providerType: row.provider_type,
    providerName: row.provider_name,
    modelKey: row.model_key,
    label: row.label,
    enabled: Boolean(row.enabled),
    catalogModelId: row.catalog_model_id ?? null,
    inputModalities,
    outputModalities,
    supportsVision,
    supportsImageGeneration,
    imageGenerationConfig: supportsImageGeneration
      ? parseJsonConfig<ImageGenerationConfig>(row.image_generation_config, ImageGenerationConfigSchema)
      : null,
    supportsVideoGeneration,
    videoGenerationConfig: supportsVideoGeneration
      ? parseJsonConfig<VideoGenerationConfig>(row.video_generation_config, VideoGenerationConfigSchema)
      : null,
    supportsReasoning: Boolean(row.supports_reasoning),
    supportedReasoningEfforts: sortUniqueReasoningEfforts(
      parseSupportedEfforts(row.supported_reasoning_efforts)
    ),
    ...(parseReasoningEffortWireMap(row.reasoning_effort_wire_map)
      ? { reasoningEffortWireMap: parseReasoningEffortWireMap(row.reasoning_effort_wire_map) }
      : {}),
    reasoningEffort: row.reasoning_effort,
    contextWindowTokens: Number(row.context_window_tokens),
    maxOutputTokens: Number(row.max_output_tokens),
    temperature: Number(row.temperature),
    fallbackModelIds: parseFallbackIds(row.fallback_model_ids),
    inputPricePerMtok: toNum(row.input_price_per_mtok),
    outputPricePerMtok: toNum(row.output_price_per_mtok),
    currency: row.currency || "USD",
    visibility: row.visibility,
    grantedUserIds,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

/**
 * 组织托管与个人 BYOK 供应商、加密密钥保管、上游模型发现与目录授权服务。
 * @author ding.shichen
 */
export class ProviderModelService {
  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly audit: AuditService,
    private readonly orgUserService: OrgUserService,
    private readonly options: {
      encryptionKey?: string;
      envLookup?: (key: string) => string | undefined;
      fetchImpl?: typeof fetch;
      modelCatalogService?: ModelCatalogService;
    } = {}
  ) {}

  private resolveEnv(key: string): string | undefined {
    return resolveSafeProviderEnv(key, this.options.envLookup);
  }

  private decryptProviderKey(row: ProviderRow): string | undefined {
    if (row.api_key_encrypted) {
      return decryptSecret(row.api_key_encrypted, this.options.encryptionKey);
    }
    if (row.api_key_env) {
      return this.resolveEnv(row.api_key_env);
    }
    return undefined;
  }

  async listProviders(options: {
    orgId: string;
    scope: ProviderScope;
    ownerUserId?: string;
  }): Promise<ControlProviderSummary[]> {
    const res =
      options.scope === "org"
        ? await this.db.query<ProviderRow>(
            "SELECT * FROM cc_providers WHERE org_id = $1 AND scope = 'org' ORDER BY created_at DESC",
            [options.orgId]
          )
        : await this.db.query<ProviderRow>(
            "SELECT * FROM cc_providers WHERE org_id = $1 AND scope = 'personal' AND owner_user_id = $2 ORDER BY created_at DESC",
            [options.orgId, options.ownerUserId!]
          );
    return res.rows.map(mapProviderRow);
  }

  async getProviderRowOrThrow(providerId: string): Promise<ProviderRow> {
    const res = await this.db.query<ProviderRow>("SELECT * FROM cc_providers WHERE id = $1", [
      providerId
    ]);
    const row = res.rows[0];
    if (!row) {
      throw new HttpError(404, "PROVIDER_NOT_FOUND", `Provider not found: ${providerId}`);
    }
    return row;
  }

  private assertProviderOwnership(
    row: ProviderRow,
    ctx: { orgId: string; scope: ProviderScope; ownerUserId?: string }
  ): void {
    if (row.org_id !== ctx.orgId || row.scope !== ctx.scope) {
      throw new HttpError(403, "PROVIDER_ACCESS_DENIED", "Provider access denied.");
    }
    if (ctx.scope === "personal" && row.owner_user_id !== ctx.ownerUserId) {
      throw new HttpError(403, "PROVIDER_ACCESS_DENIED", "You can only manage your own personal providers.");
    }
  }

  async createProvider(
    ctx: {
      orgId: string;
      scope: ProviderScope;
      ownerUserId?: string;
      actorUserId: string;
      actorEmail: string;
      actorPlatformRole?: PlatformRole;
      sourceIp?: string;
    },
    input: ControlProviderUpsertInput
  ): Promise<ControlProviderSummary> {
    const id = newId("prov");
    const rawKey = input.apiKey?.trim() || "";
    const encryptedKey = rawKey ? encryptSecret(rawKey, this.options.encryptionKey) : null;
    const masked = rawKey ? maskApiKey(rawKey) : null;
    const baseUrl = input.baseUrl?.trim() || null;
    const rawApiKeyEnv = ctx.scope === "org" ? input.apiKeyEnv?.trim() || null : null;
    const apiKeyEnv = rawApiKeyEnv
      ? assertProviderApiKeyEnvAllowed(rawApiKeyEnv, { platformRole: ctx.actorPlatformRole })
      : null;

    const res = await this.db.query<ProviderRow>(
      `INSERT INTO cc_providers
       (id, org_id, owner_user_id, scope, name, type, base_url, api_key_encrypted, api_key_masked, api_key_env, enabled, remark)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [
        id,
        ctx.orgId,
        ctx.scope === "personal" ? ctx.ownerUserId! : null,
        ctx.scope,
        input.name.trim(),
        input.type,
        baseUrl,
        encryptedKey,
        masked,
        apiKeyEnv,
        input.enabled ?? true,
        input.remark?.trim() || null
      ]
    );

    await this.audit.record({
      orgId: ctx.orgId,
      actorUserId: ctx.actorUserId,
      actorEmail: ctx.actorEmail,
      action: ctx.scope === "org" ? "provider.org.create" : "provider.personal.create",
      targetType: "provider",
      targetId: id,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: { name: input.name, type: input.type, scope: ctx.scope }
    });

    return mapProviderRow(res.rows[0]!);
  }

  async updateProvider(
    ctx: {
      orgId: string;
      scope: ProviderScope;
      ownerUserId?: string;
      actorUserId: string;
      actorEmail: string;
      actorPlatformRole?: PlatformRole;
      sourceIp?: string;
    },
    providerId: string,
    patch: Partial<ControlProviderUpsertInput>
  ): Promise<ControlProviderSummary> {
    const existing = await this.getProviderRowOrThrow(providerId);
    this.assertProviderOwnership(existing, ctx);

    const nextType = patch.type ?? existing.type;
    const nextName = patch.name?.trim() || existing.name;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const nextRemark =
      patch.remark !== undefined ? patch.remark.trim() || null : existing.remark;

    let nextBaseUrl =
      patch.baseUrl !== undefined ? patch.baseUrl.trim() || null : existing.base_url;
    let apiKeyEncrypted = existing.api_key_encrypted;
    let apiKeyMasked = existing.api_key_masked;
    let keyVersion = existing.key_version;
    let nextApiKeyEnv = ctx.scope === "org" ? existing.api_key_env : null;

    if (nextType === "mock") {
      nextBaseUrl = null;
      if (apiKeyEncrypted !== null) {
        keyVersion += 1;
      }
      apiKeyEncrypted = null;
      apiKeyMasked = null;
      nextApiKeyEnv = null;
    } else {
      const hasNewDirectKey = patch.apiKey !== undefined && patch.apiKey.trim() !== "";
      const explicitlyClearedDirectKey = patch.apiKey !== undefined && patch.apiKey.trim() === "";
      const trimmedEnvPatch =
        ctx.scope === "org" && patch.apiKeyEnv !== undefined
          ? patch.apiKeyEnv.trim() || null
          : undefined;
      if (trimmedEnvPatch) {
        assertProviderApiKeyEnvAllowed(trimmedEnvPatch, { platformRole: ctx.actorPlatformRole });
      }

      if (hasNewDirectKey) {
        apiKeyEncrypted = encryptSecret(patch.apiKey!.trim(), this.options.encryptionKey);
        apiKeyMasked = maskApiKey(patch.apiKey!.trim());
        keyVersion += 1;
        if (ctx.scope === "org") {
          nextApiKeyEnv = trimmedEnvPatch !== undefined ? trimmedEnvPatch : null;
        }
      } else {
        if (ctx.scope === "org" && trimmedEnvPatch !== undefined) {
          nextApiKeyEnv = trimmedEnvPatch;
        }
        const switchedToEnv = Boolean(
          ctx.scope === "org" && trimmedEnvPatch !== undefined && trimmedEnvPatch !== null
        );
        if (explicitlyClearedDirectKey || switchedToEnv) {
          if (apiKeyEncrypted !== null) {
            keyVersion += 1;
          }
          apiKeyEncrypted = null;
          apiKeyMasked = null;
        }
      }
    }

    // 防止普通组织管理员通过篡改已绑定 apiKeyEnv 的供应商 baseUrl/type 将服务端环境变量外泄至自定义地址
    if (
      ctx.scope === "org" &&
      nextApiKeyEnv &&
      (nextBaseUrl !== existing.base_url || nextType !== existing.type) &&
      ctx.actorPlatformRole !== "platform_admin"
    ) {
      throw new HttpError(
        403,
        "PLATFORM_ADMIN_REQUIRED",
        "仅平台管理员可修改使用服务端环境变量密钥的供应商地址或类型。"
      );
    }

    const endpointOrCredChanged =
      nextType !== existing.type ||
      nextBaseUrl !== existing.base_url ||
      keyVersion !== existing.key_version ||
      nextApiKeyEnv !== existing.api_key_env;

    const res = await this.db.query<ProviderRow>(
      `UPDATE cc_providers
       SET name = $1,
           type = $2,
           base_url = $3,
           api_key_encrypted = $4,
           api_key_masked = $5,
           api_key_env = $6,
           key_version = $7,
           enabled = $8,
           remark = $9,
           last_checked_at = CASE WHEN $10 THEN NULL ELSE last_checked_at END,
           last_check_status = CASE WHEN $10 THEN NULL ELSE last_check_status END,
           last_check_latency_ms = CASE WHEN $10 THEN NULL ELSE last_check_latency_ms END,
           updated_at = NOW()
       WHERE id = $11
       RETURNING *`,
      [
        nextName,
        nextType,
        nextBaseUrl,
        apiKeyEncrypted,
        apiKeyMasked,
        nextApiKeyEnv,
        keyVersion,
        nextEnabled,
        nextRemark,
        endpointOrCredChanged,
        providerId
      ]
    );

    await this.audit.record({
      orgId: ctx.orgId,
      actorUserId: ctx.actorUserId,
      actorEmail: ctx.actorEmail,
      action: ctx.scope === "org" ? "provider.org.update" : "provider.personal.update",
      targetType: "provider",
      targetId: providerId,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: {
        name: nextName,
        type: nextType,
        enabled: nextEnabled,
        rotatedKey: Boolean(patch.apiKey?.trim()),
        clearedKey: existing.api_key_encrypted !== null && apiKeyEncrypted === null,
        apiKeyEnv: nextApiKeyEnv
      }
    });

    return mapProviderRow(res.rows[0]!);
  }

  async deleteProvider(
    ctx: {
      orgId: string;
      scope: ProviderScope;
      ownerUserId?: string;
      actorUserId: string;
      actorEmail: string;
      sourceIp?: string;
    },
    providerId: string
  ): Promise<boolean> {
    const existing = await this.getProviderRowOrThrow(providerId);
    this.assertProviderOwnership(existing, ctx);
    await this.db.query("DELETE FROM cc_providers WHERE id = $1", [providerId]);
    await this.audit.record({
      orgId: ctx.orgId,
      actorUserId: ctx.actorUserId,
      actorEmail: ctx.actorEmail,
      action: ctx.scope === "org" ? "provider.org.delete" : "provider.personal.delete",
      targetType: "provider",
      targetId: providerId,
      sourceIp: ctx.sourceIp,
      result: "success"
    });
    return true;
  }

  async fetchModelsForProvider(
    ctx: { orgId: string; scope: ProviderScope; ownerUserId?: string; actorPlatformRole?: PlatformRole },
    input: {
      providerId?: string;
      type?: LlmProviderId;
      baseUrl?: string;
      apiKey?: string;
      apiKeyEnv?: string;
    }
  ): Promise<DiscoveredModel[]> {
    let existing: ProviderRow | undefined;
    if (input.providerId) {
      existing = await this.getProviderRowOrThrow(input.providerId);
      this.assertProviderOwnership(existing, ctx);
    }

    const type = input.type ?? existing?.type;
    if (!type) {
      throw new HttpError(400, "PROVIDER_TYPE_REQUIRED", "Provider type is required.");
    }

    const explicitApiKeyEnv = ctx.scope === "org" ? input.apiKeyEnv?.trim() || undefined : undefined;
    if (explicitApiKeyEnv) {
      assertProviderApiKeyEnvAllowed(explicitApiKeyEnv, { platformRole: ctx.actorPlatformRole });
    }

    const baseUrl = input.baseUrl?.trim() || existing?.base_url || undefined;
    const inheritedApiKeyEnv =
      ctx.scope === "org" && !explicitApiKeyEnv && !input.apiKey?.trim()
        ? existing?.api_key_env || undefined
        : undefined;
    if (inheritedApiKeyEnv) {
      assertAllowedProviderApiKeyEnvName(inheritedApiKeyEnv);
      const overriddenBaseUrl =
        Boolean(input.baseUrl?.trim()) && input.baseUrl!.trim() !== (existing?.base_url ?? "");
      const overriddenType = Boolean(input.type) && input.type !== existing?.type;
      if ((overriddenBaseUrl || overriddenType) && ctx.actorPlatformRole !== "platform_admin") {
        throw new HttpError(
          403,
          "PLATFORM_ADMIN_REQUIRED",
          "仅平台管理员可在使用服务端环境变量密钥时指定自定义供应商地址。"
        );
      }
    }

    const apiKey =
      input.apiKey?.trim() || (existing ? this.decryptProviderKey(existing) : undefined);
    const apiKeyEnv = explicitApiKeyEnv ?? inheritedApiKeyEnv;

    const discovered = await fetchProviderModels(
      { type, baseUrl, apiKey, apiKeyEnv },
      {
        envLookup: (k) => this.resolveEnv(k),
        fetchImpl: this.options.fetchImpl
      }
    );
    if (!this.options.modelCatalogService) {
      return discovered;
    }
    const { entries } = await this.options.modelCatalogService.getAllEntries();
    return enrichDiscoveredModels(discovered, entries, type);
  }

  async checkProviderConnectivity(
    ctx: { orgId: string; scope: ProviderScope; ownerUserId?: string; actorPlatformRole?: PlatformRole },
    providerId: string
  ): Promise<ProviderCheckResult> {
    const existing = await this.getProviderRowOrThrow(providerId);
    this.assertProviderOwnership(existing, ctx);

    const startedAt = Date.now();
    try {
      const models = await this.fetchModelsForProvider(ctx, { providerId });
      const latencyMs = Math.max(1, Date.now() - startedAt);
      await this.db.query(
        `UPDATE cc_providers
         SET last_checked_at = NOW(), last_check_status = 'ok', last_check_latency_ms = $1
         WHERE id = $2`,
        [latencyMs, providerId]
      );
      return { ok: true, latencyMs, discoveredCount: models.length };
    } catch (err) {
      const latencyMs = Math.max(1, Date.now() - startedAt);
      await this.db.query(
        `UPDATE cc_providers
         SET last_checked_at = NOW(), last_check_status = 'error', last_check_latency_ms = $1
         WHERE id = $2`,
        [latencyMs, providerId]
      );
      return {
        ok: false,
        latencyMs,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  async listModels(options: {
    orgId: string;
    scope: ProviderScope;
    ownerUserId?: string;
    filter?: ModelModalityFilter;
  }): Promise<ControlModelSummary[]> {
    const res =
      options.scope === "org"
        ? await this.db.query<ModelRow>(
            `SELECT m.*, p.type AS provider_type, p.name AS provider_name
             FROM cc_models m
             JOIN cc_providers p ON p.id = m.provider_id
             WHERE m.org_id = $1 AND m.scope = 'org'
             ORDER BY m.created_at DESC`,
            [options.orgId]
          )
        : await this.db.query<ModelRow>(
            `SELECT m.*, p.type AS provider_type, p.name AS provider_name
             FROM cc_models m
             JOIN cc_providers p ON p.id = m.provider_id
             WHERE m.org_id = $1 AND m.scope = 'personal' AND m.owner_user_id = $2
             ORDER BY m.created_at DESC`,
            [options.orgId, options.ownerUserId!]
          );

    if (res.rows.length === 0) return [];
    const modelIds = res.rows.map((r) => r.id);
    const grantsRes = await this.db.query<{ model_id: string; user_id: string }>(
      "SELECT model_id, user_id FROM cc_model_grants WHERE model_id = ANY($1::text[])",
      [modelIds]
    );
    const grantsMap = new Map<string, string[]>();
    for (const g of grantsRes.rows) {
      const arr = grantsMap.get(g.model_id) ?? [];
      arr.push(g.user_id);
      grantsMap.set(g.model_id, arr);
    }

    const mapped = res.rows.map((r) => mapModelRow(r, grantsMap.get(r.id) ?? []));
    return options.filter ? filterModelsByModalities(mapped, options.filter) : mapped;
  }

  async upsertModel(
    ctx: {
      orgId: string;
      scope: ProviderScope;
      ownerUserId?: string;
      actorUserId: string;
      actorEmail: string;
      sourceIp?: string;
    },
    input: ControlModelUpsertInput
  ): Promise<ControlModelSummary> {
    const provider = await this.getProviderRowOrThrow(input.providerId);
    this.assertProviderOwnership(provider, ctx);

    const visibility: ModelVisibility =
      ctx.scope === "personal" ? "personal_only" : (input.visibility ?? "org_all");
    const id = input.id?.trim() || newId("mdl");

    const savedId = await this.db.transaction(async (tx) => {
      const existingByKey = await tx.query<{ id: string }>(
        "SELECT id FROM cc_models WHERE provider_id = $1 AND model_key = $2",
        [provider.id, input.modelKey.trim()]
      );
      const targetId = input.id?.trim() || existingByKey.rows[0]?.id || id;

      const inputModalities = resolveModelInputModalities(input);
      const outputModalities = resolveModelOutputModalities(input);
      const supportsVision = inputModalities.includes("image");
      const supportsImageGeneration = outputModalities.includes("image");
      const imageGenConfigJson =
        supportsImageGeneration && input.imageGenerationConfig
          ? JSON.stringify(input.imageGenerationConfig)
          : null;
      const supportsVideoGeneration = outputModalities.includes("video");
      const videoGenConfigJson =
        supportsVideoGeneration && input.videoGenerationConfig
          ? JSON.stringify(input.videoGenerationConfig)
          : null;

      const supportsReasoning = Boolean(input.supportsReasoning);
      const supportedReasoningEfforts = supportsReasoning
        ? sortUniqueReasoningEfforts(
            input.supportedReasoningEfforts && input.supportedReasoningEfforts.length > 0
              ? input.supportedReasoningEfforts
              : input.reasoningEffort
                ? [input.reasoningEffort]
                : ["low", "medium", "high"]
          )
        : [];
      if (
        supportsReasoning &&
        input.reasoningEffort !== undefined &&
        !supportedReasoningEfforts.includes(input.reasoningEffort)
      ) {
        throw new HttpError(
          400,
          "VALIDATION_ERROR",
          "默认思考强度必须位于支持的思考强度档位范围内。"
        );
      }
      const reasoningEffort: ReasoningEffort = supportsReasoning
        ? (pickDefaultReasoningEffort(supportedReasoningEfforts, input.reasoningEffort) ?? "high")
        : (input.reasoningEffort ?? "off");
      const reasoningEffortWireMap = supportsReasoning
        ? normalizeReasoningEffortWireMap(input.reasoningEffortWireMap)
        : undefined;
      const reasoningEffortWireMapJson = reasoningEffortWireMap
        ? JSON.stringify(reasoningEffortWireMap)
        : null;

      await tx.query(
        `INSERT INTO cc_models
         (id, provider_id, org_id, owner_user_id, scope, model_key, label, enabled,
          catalog_model_id, input_modalities, output_modalities,
          supports_vision, supports_image_generation, image_generation_config,
          supports_video_generation, video_generation_config, supports_reasoning, supported_reasoning_efforts,
          reasoning_effort_wire_map, reasoning_effort, context_window_tokens, max_output_tokens, temperature, fallback_model_ids,
          input_price_per_mtok, output_price_per_mtok, currency, visibility)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14::jsonb,$15,$16::jsonb,$17,$18::jsonb,$19::jsonb,$20,$21,$22,$23,$24::jsonb,$25,$26,$27,$28)
         ON CONFLICT (provider_id, model_key) DO UPDATE SET
           label = EXCLUDED.label,
           enabled = EXCLUDED.enabled,
           catalog_model_id = EXCLUDED.catalog_model_id,
           input_modalities = EXCLUDED.input_modalities,
           output_modalities = EXCLUDED.output_modalities,
           supports_vision = EXCLUDED.supports_vision,
           supports_image_generation = EXCLUDED.supports_image_generation,
           image_generation_config = EXCLUDED.image_generation_config,
           supports_video_generation = EXCLUDED.supports_video_generation,
           video_generation_config = EXCLUDED.video_generation_config,
           supports_reasoning = EXCLUDED.supports_reasoning,
           supported_reasoning_efforts = EXCLUDED.supported_reasoning_efforts,
           reasoning_effort_wire_map = EXCLUDED.reasoning_effort_wire_map,
           reasoning_effort = EXCLUDED.reasoning_effort,
           context_window_tokens = EXCLUDED.context_window_tokens,
           max_output_tokens = EXCLUDED.max_output_tokens,
           temperature = EXCLUDED.temperature,
           fallback_model_ids = EXCLUDED.fallback_model_ids,
           input_price_per_mtok = EXCLUDED.input_price_per_mtok,
           output_price_per_mtok = EXCLUDED.output_price_per_mtok,
           currency = EXCLUDED.currency,
           visibility = EXCLUDED.visibility,
           updated_at = NOW()`,
        [
          targetId,
          provider.id,
          ctx.orgId,
          ctx.scope === "personal" ? ctx.ownerUserId! : null,
          ctx.scope,
          input.modelKey.trim(),
          input.label.trim(),
          input.enabled ?? true,
          input.catalogModelId?.trim() || null,
          JSON.stringify(inputModalities),
          JSON.stringify(outputModalities),
          supportsVision,
          supportsImageGeneration,
          imageGenConfigJson,
          supportsVideoGeneration,
          videoGenConfigJson,
          supportsReasoning,
          JSON.stringify(supportedReasoningEfforts),
          reasoningEffortWireMapJson,
          reasoningEffort,
          input.contextWindowTokens ?? 1_000_000,
          input.maxOutputTokens ?? 16_384,
          input.temperature ?? 0.2,
          JSON.stringify(input.fallbackModelIds ?? []),
          ctx.scope === "org" ? (input.inputPricePerMtok ?? 0) : 0,
          ctx.scope === "org" ? (input.outputPricePerMtok ?? 0) : 0,
          input.currency || "USD",
          visibility
        ]
      );

      if (ctx.scope === "org" && input.grantedUserIds !== undefined) {
        await tx.query("DELETE FROM cc_model_grants WHERE model_id = $1", [targetId]);
        for (const uid of Array.from(new Set(input.grantedUserIds))) {
          await tx.query(
            `INSERT INTO cc_model_grants (id, model_id, org_id, user_id)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (model_id, user_id) DO NOTHING`,
            [newId("mgrant"), targetId, ctx.orgId, uid]
          );
        }
      }

      await this.audit.record(
        {
          orgId: ctx.orgId,
          actorUserId: ctx.actorUserId,
          actorEmail: ctx.actorEmail,
          action: ctx.scope === "org" ? "model.org.upsert" : "model.personal.upsert",
          targetType: "model",
          targetId,
          sourceIp: ctx.sourceIp,
          result: "success",
          detail: { modelKey: input.modelKey, enabled: input.enabled, visibility }
        },
        tx
      );

      return targetId;
    });

    const all = await this.listModels({
      orgId: ctx.orgId,
      scope: ctx.scope,
      ownerUserId: ctx.ownerUserId
    });
    const found = all.find((m) => m.id === savedId);
    if (!found) throw new HttpError(404, "MODEL_NOT_FOUND", "Failed to load saved model.");
    return found;
  }

  async deleteModel(
    ctx: {
      orgId: string;
      scope: ProviderScope;
      ownerUserId?: string;
      actorUserId: string;
      actorEmail: string;
      sourceIp?: string;
    },
    modelId: string
  ): Promise<boolean> {
    const res = await this.db.query<{
      id: string;
      org_id: string;
      scope: ProviderScope;
      owner_user_id: string | null;
    }>("SELECT id, org_id, scope, owner_user_id FROM cc_models WHERE id = $1", [modelId]);
    const row = res.rows[0];
    if (!row) return false;
    if (row.org_id !== ctx.orgId || row.scope !== ctx.scope) {
      throw new HttpError(403, "MODEL_ACCESS_DENIED", "Model access denied.");
    }
    if (ctx.scope === "personal" && row.owner_user_id !== ctx.ownerUserId) {
      throw new HttpError(403, "MODEL_ACCESS_DENIED", "You can only delete your own personal models.");
    }
    await this.db.query("DELETE FROM cc_models WHERE id = $1", [modelId]);
    await this.audit.record({
      orgId: ctx.orgId,
      actorUserId: ctx.actorUserId,
      actorEmail: ctx.actorEmail,
      action: ctx.scope === "org" ? "model.org.delete" : "model.personal.delete",
      targetType: "model",
      targetId: modelId,
      sourceIp: ctx.sourceIp,
      result: "success"
    });
    return true;
  }

  /**
   * 仅汇总「组织授权模型」，生成供工作台及沙箱使用的有效目录（不再包含个人 BYOK 模型）。
   * @author ding.shichen
   */
  async getEffectiveCatalog(
    orgId: string,
    userId: string,
    filter?: ModelModalityFilter
  ): Promise<EffectiveCatalogResponse> {
    const [policy, orgModelsRes, orgDefaultsRes] = await Promise.all([
      this.orgUserService.getOrgPolicy(orgId),
      this.db.query<ModelRow>(
        `SELECT m.*, p.type AS provider_type, p.name AS provider_name
         FROM cc_models m
         JOIN cc_providers p ON p.id = m.provider_id
         WHERE m.org_id = $1
           AND m.scope = 'org'
           AND m.enabled = TRUE
           AND p.enabled = TRUE
           AND (
             m.visibility = 'org_all'
             OR (
               m.visibility = 'selected_users'
               AND EXISTS (
                 SELECT 1 FROM cc_model_grants g
                 WHERE g.model_id = m.id AND g.user_id = $2
               )
             )
           )
         ORDER BY m.created_at ASC`,
        [orgId, userId]
      ),
      this.db.query<{
        auto_permission_classifier_model_id: string | null;
        default_image_model_id: string | null;
        default_video_model_id: string | null;
      }>(
        `SELECT auto_permission_classifier_model_id,
                default_image_model_id,
                default_video_model_id
         FROM cc_organizations
         WHERE id = $1`,
        [orgId]
      )
    ]);

    const toEffectiveItem = (row: ModelRow): EffectiveModelCatalogItem => {
      const inputFallback: ModelModality[] = row.supports_vision ? ["text", "image"] : ["text"];
      const outputFallback: ModelModality[] = ["text"];
      if (row.supports_image_generation) outputFallback.push("image");
      if (row.supports_video_generation) outputFallback.push("video");
      const inputModalities = parseModalitiesColumn(row.input_modalities, inputFallback);
      const outputModalities = parseModalitiesColumn(row.output_modalities, outputFallback);
      const supportsVision = inputModalities.includes("image");
      const supportsImageGeneration = outputModalities.includes("image");
      const supportsVideoGeneration = outputModalities.includes("video");
      return {
        id: row.id,
        providerId: row.provider_id,
        providerName: row.provider_name,
        providerType: row.provider_type,
        scope: row.scope,
        modelKey: row.model_key,
        label: row.label,
        enabled: Boolean(row.enabled),
        catalogModelId: row.catalog_model_id ?? null,
        inputModalities,
        outputModalities,
        supportsVision,
        supportsImageGeneration,
        imageGenerationConfig: supportsImageGeneration
          ? parseJsonConfig<ImageGenerationConfig>(row.image_generation_config, ImageGenerationConfigSchema)
          : null,
        supportsVideoGeneration,
        videoGenerationConfig: supportsVideoGeneration
          ? parseJsonConfig<VideoGenerationConfig>(row.video_generation_config, VideoGenerationConfigSchema)
          : null,
        supportsReasoning: Boolean(row.supports_reasoning),
        supportedReasoningEfforts: sortUniqueReasoningEfforts(
          parseSupportedEfforts(row.supported_reasoning_efforts)
        ),
        ...(parseReasoningEffortWireMap(row.reasoning_effort_wire_map)
          ? { reasoningEffortWireMap: parseReasoningEffortWireMap(row.reasoning_effort_wire_map) }
          : {}),
        reasoningEffort: row.reasoning_effort,
        contextWindowTokens: Number(row.context_window_tokens),
        maxOutputTokens: Number(row.max_output_tokens),
        temperature: Number(row.temperature),
        fallbackModelIds: parseFallbackIds(row.fallback_model_ids)
      };
    };

    const allModels = orgModelsRes.rows.map(toEffectiveItem);
    const models = filter ? filterModelsByModalities(allModels, filter) : allModels;

    const defaultsRow = orgDefaultsRes.rows[0];
    const mediaProviders = new Set<LlmProviderId>([
      "google-genai",
      "openai",
      "openai-responses"
    ]);
    const visibleById = new Map<string, EffectiveModelCatalogItem>(
      allModels.map((item) => [item.id, item])
    );
    const systemModelsById = new Map<string, EffectiveModelCatalogItem>();

    const resolveOrgRoleModel = async (
      configuredId: string | null | undefined,
      validate?: (item: EffectiveModelCatalogItem) => boolean
    ): Promise<string | null> => {
      const trimmed = configuredId?.trim();
      if (!trimmed) return null;
      let item = visibleById.get(trimmed) ?? systemModelsById.get(trimmed) ?? null;
      const alreadyVisible = visibleById.has(trimmed);
      if (!item) {
        item = await this.getEffectiveModelById(orgId, trimmed);
      }
      if (!item || !item.enabled) return null;
      if (validate && !validate(item)) return null;
      if (!alreadyVisible) {
        systemModelsById.set(item.id, item);
      }
      return item.id;
    };

    const [
      autoPermissionClassifierModelId,
      defaultImageModelId,
      defaultVideoModelId
    ] = await Promise.all([
      resolveOrgRoleModel(defaultsRow?.auto_permission_classifier_model_id),
      resolveOrgRoleModel(
        defaultsRow?.default_image_model_id,
        (item) =>
          mediaProviders.has(item.providerType) &&
          resolveModelOutputModalities(item).includes("image")
      ),
      resolveOrgRoleModel(
        defaultsRow?.default_video_model_id,
        (item) =>
          mediaProviders.has(item.providerType) &&
          resolveModelOutputModalities(item).includes("video")
      )
    ]);
    const systemModels = Array.from(systemModelsById.values());

    return {
      models,
      policy: policy as OrgPolicyConfig,
      defaultModelId: models[0]?.id,
      autoPermissionClassifierModelId,
      defaultImageModelId,
      defaultVideoModelId,
      ...(systemModels.length > 0 ? { systemModels } : {})
    };
  }

  /**
   * 按组织与模型 ID 查询已启用的组织托管模型条目（用于中控统一 Bot 模型等系统级上下文补充）。
   * @author ding.shichen
   */
  async getEffectiveModelById(
    orgId: string,
    modelId: string
  ): Promise<EffectiveModelCatalogItem | null> {
    const res = await this.db.query<ModelRow>(
      `SELECT m.*, p.type AS provider_type, p.name AS provider_name
       FROM cc_models m
       JOIN cc_providers p ON p.id = m.provider_id
       WHERE m.org_id = $1
         AND m.id = $2
         AND m.scope = 'org'
         AND m.enabled = TRUE
         AND p.enabled = TRUE
       LIMIT 1`,
      [orgId, modelId]
    );
    const row = res.rows[0];
    if (!row) return null;
    const inputFallback: ModelModality[] = row.supports_vision ? ["text", "image"] : ["text"];
    const outputFallback: ModelModality[] = ["text"];
    if (row.supports_image_generation) outputFallback.push("image");
    if (row.supports_video_generation) outputFallback.push("video");
    const inputModalities = parseModalitiesColumn(row.input_modalities, inputFallback);
    const outputModalities = parseModalitiesColumn(row.output_modalities, outputFallback);
    const supportsVision = inputModalities.includes("image");
    const supportsImageGeneration = outputModalities.includes("image");
    const supportsVideoGeneration = outputModalities.includes("video");
    return {
      id: row.id,
      providerId: row.provider_id,
      providerName: row.provider_name,
      providerType: row.provider_type,
      scope: row.scope,
      modelKey: row.model_key,
      label: row.label,
      enabled: Boolean(row.enabled),
      catalogModelId: row.catalog_model_id ?? null,
      inputModalities,
      outputModalities,
      supportsVision,
      supportsImageGeneration,
      imageGenerationConfig: supportsImageGeneration
        ? parseJsonConfig<ImageGenerationConfig>(row.image_generation_config, ImageGenerationConfigSchema)
        : null,
      supportsVideoGeneration,
      videoGenerationConfig: supportsVideoGeneration
        ? parseJsonConfig<VideoGenerationConfig>(row.video_generation_config, VideoGenerationConfigSchema)
        : null,
      supportsReasoning: Boolean(row.supports_reasoning),
      supportedReasoningEfforts: sortUniqueReasoningEfforts(
        parseSupportedEfforts(row.supported_reasoning_efforts)
      ),
      ...(parseReasoningEffortWireMap(row.reasoning_effort_wire_map)
        ? { reasoningEffortWireMap: parseReasoningEffortWireMap(row.reasoning_effort_wire_map) }
        : {}),
      reasoningEffort: row.reasoning_effort,
      contextWindowTokens: Number(row.context_window_tokens),
      maxOutputTokens: Number(row.max_output_tokens),
      temperature: Number(row.temperature),
      fallbackModelIds: parseFallbackIds(row.fallback_model_ids)
    };
  }

  /**
   * 解析当前组织所有 Bot 统一使用的运行模型 ID 与推理强度配置：
   * 若中控已指定 `bot_model_id`，严格校验其可用性；若未指定，则回退至组织下首个已启用模型。
   * @author ding.shichen
   */
  async resolveOrgBotModelConfig(
    orgId: string
  ): Promise<{ modelId: string; reasoningEffort?: ReasoningEffort }> {
    const orgRes = await this.db.query<{
      bot_model_id: string | null;
      bot_reasoning_effort: ReasoningEffort | null;
    }>("SELECT bot_model_id, bot_reasoning_effort FROM cc_organizations WHERE id = $1", [orgId]);
    const configuredId = orgRes.rows[0]?.bot_model_id?.trim() || null;
    const configuredEffort = orgRes.rows[0]?.bot_reasoning_effort ?? undefined;
    if (configuredId) {
      const checkRes = await this.db.query<{
        id: string;
        enabled: boolean;
        provider_enabled: boolean;
      }>(
        `SELECT m.id, m.enabled, p.enabled AS provider_enabled
         FROM cc_models m
         JOIN cc_providers p ON p.id = m.provider_id
         WHERE m.id = $1 AND m.org_id = $2 AND m.scope = 'org'`,
        [configuredId, orgId]
      );
      const found = checkRes.rows[0];
      if (!found || !found.enabled || !found.provider_enabled) {
        throw new HttpError(
          400,
          "BOT_MODEL_DISABLED",
          "中控配置的 Bot 运行模型已停用，请在中控管理台重新指定。"
        );
      }
      return {
        modelId: found.id,
        ...(configuredEffort ? { reasoningEffort: configuredEffort } : {})
      };
    }

    const fallbackRes = await this.db.query<{ id: string }>(
      `SELECT m.id
       FROM cc_models m
       JOIN cc_providers p ON p.id = m.provider_id
       WHERE m.org_id = $1
         AND m.scope = 'org'
         AND m.enabled = TRUE
         AND p.enabled = TRUE
       ORDER BY m.created_at ASC
       LIMIT 1`,
      [orgId]
    );
    const fallbackId = fallbackRes.rows[0]?.id;
    if (!fallbackId) {
      throw new HttpError(
        400,
        "BOT_MODEL_NOT_CONFIGURED",
        "当前尚未配置可用的 Bot 运行模型，请在中控管理台配置供应商与 Bot 运行模型。"
      );
    }
    return {
      modelId: fallbackId,
      ...(configuredEffort ? { reasoningEffort: configuredEffort } : {})
    };
  }

  /**
   * 解析当前组织的 Super-agent Router/Worker 模型分层与单 Bot 并发槽位配置：
   * 未指定 Router 模型时自动回退至 Worker 模型（即组织 `bot_model_id` 或首个已启用组织模型）。
   * @author ding.shichen
   */
  async resolveOrgBotRoleModels(orgId: string): Promise<{
    router: { modelId: string; reasoningEffort?: ReasoningEffort };
    worker: { modelId: string; reasoningEffort?: ReasoningEffort };
    maxWorkers: number;
  }> {
    const worker = await this.resolveOrgBotModelConfig(orgId);
    const orgRes = await this.db.query<{
      bot_router_model_id: string | null;
      bot_router_reasoning_effort: ReasoningEffort | null;
      bot_max_workers: number | null;
    }>(
      `SELECT bot_router_model_id, bot_router_reasoning_effort, bot_max_workers
       FROM cc_organizations WHERE id = $1`,
      [orgId]
    );
    const row = orgRes.rows[0];
    const maxWorkers = Math.min(16, Math.max(1, Number(row?.bot_max_workers ?? 3)));
    const routerModelId = row?.bot_router_model_id?.trim() || null;
    const routerEffort = row?.bot_router_reasoning_effort ?? undefined;
    if (!routerModelId) {
      return {
        router: {
          modelId: worker.modelId,
          ...(routerEffort ?? worker.reasoningEffort
            ? { reasoningEffort: routerEffort ?? worker.reasoningEffort }
            : {})
        },
        worker,
        maxWorkers
      };
    }
    const checkRes = await this.db.query<{
      id: string;
      enabled: boolean;
      provider_enabled: boolean;
    }>(
      `SELECT m.id, m.enabled, p.enabled AS provider_enabled
       FROM cc_models m
       JOIN cc_providers p ON p.id = m.provider_id
       WHERE m.id = $1 AND m.org_id = $2 AND m.scope = 'org'`,
      [routerModelId, orgId]
    );
    const found = checkRes.rows[0];
    if (!found || !found.enabled || !found.provider_enabled) {
      throw new HttpError(
        400,
        "BOT_MODEL_DISABLED",
        "中控配置的 Router 模型已停用，请在中控管理台重新指定。"
      );
    }
    return {
      router: {
        modelId: found.id,
        ...(routerEffort ? { reasoningEffort: routerEffort } : {})
      },
      worker,
      maxWorkers
    };
  }

  /**
   * 解析当前组织所有 Bot 统一使用的运行模型 ID（向后兼容便捷方法）。
   * @author ding.shichen
   */
  async resolveOrgBotModelId(orgId: string): Promise<string> {
    const resolved = await this.resolveOrgBotModelConfig(orgId);
    return resolved.modelId;
  }

  /**
   * 仅供中控 LLM 网关内部使用：校验用户对指定组织模型的使用权限，并解密供应商上游 API Key。
   * @author ding.shichen
   */
  async resolveGatewayModel(
    orgId: string,
    userId: string,
    modelId: string
  ): Promise<ResolvedGatewayModel> {
    const modelRes = await this.db.query<ModelRow>(
      `SELECT m.*, p.type AS provider_type, p.name AS provider_name
       FROM cc_models m
       JOIN cc_providers p ON p.id = m.provider_id
       WHERE m.id = $1 AND m.org_id = $2`,
      [modelId, orgId]
    );
    const mRow = modelRes.rows[0];
    if (!mRow) {
      throw new HttpError(404, "MODEL_NOT_FOUND", `Model not found in organization: ${modelId}`);
    }
    if (!mRow.enabled) {
      throw new HttpError(403, "MODEL_DISABLED", `Model "${mRow.label}" is disabled.`);
    }

    const pRow = await this.getProviderRowOrThrow(mRow.provider_id);
    if (!pRow.enabled) {
      throw new HttpError(403, "PROVIDER_DISABLED", `Provider "${pRow.name}" is disabled.`);
    }

    if (mRow.scope === "personal") {
      throw new HttpError(
        403,
        "PERSONAL_MODEL_DISABLED",
        "Personal BYOK models are disabled on Control Center. Configure custom providers locally on Desktop."
      );
    } else if (mRow.visibility === "selected_users") {
      const grantRes = await this.db.query<{ id: string }>(
        "SELECT id FROM cc_model_grants WHERE model_id = $1 AND user_id = $2",
        [modelId, userId]
      );
      if (!grantRes.rows[0]) {
        const orgSystemModelRes = await this.db.query<{
          bot_model_id: string | null;
          bot_router_model_id: string | null;
          auto_permission_classifier_model_id: string | null;
          default_image_model_id: string | null;
          default_video_model_id: string | null;
        }>(
          `SELECT bot_model_id,
                  bot_router_model_id,
                  auto_permission_classifier_model_id,
                  default_image_model_id,
                  default_video_model_id
           FROM cc_organizations
           WHERE id = $1`,
          [orgId]
        );
        const orgRow = orgSystemModelRes.rows[0];
        const allowedOrgSystemModel =
          orgRow?.bot_model_id === modelId ||
          orgRow?.bot_router_model_id === modelId ||
          orgRow?.auto_permission_classifier_model_id === modelId ||
          orgRow?.default_image_model_id === modelId ||
          orgRow?.default_video_model_id === modelId;
        if (!allowedOrgSystemModel) {
          throw new HttpError(
            403,
            "MODEL_ACCESS_DENIED",
            `Model "${mRow.label}" is not granted to this user.`
          );
        }
      }
    }

    const apiKey = this.decryptProviderKey(pRow);
    return {
      model: mapModelRow(mRow),
      provider: mapProviderRow(pRow),
      apiKey
    };
  }
}
