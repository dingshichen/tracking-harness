import {
  BUILTIN_MODEL_CATALOG,
  fetchExternalModelCatalog,
  matchCatalogModels
} from "@tracking-harness/harness-core";
import {
  normalizeModalities,
  pickDefaultReasoningEffort,
  sortUniqueReasoningEfforts,
  type LlmProviderId,
  type ModelCatalogEntry,
  type ModelCatalogListQuery,
  type ModelCatalogMatchResult,
  type ModelCatalogResponse,
  type ModelCatalogSource,
  type ModelCatalogSyncSourceStatus,
  type ModelCatalogSyncStatus,
  type ModelCatalogVendorSummary,
  type ModelModality,
  type ReasoningEffort
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase, PgQueryable } from "../db/client.js";
import { escapeSqlLikePattern } from "../db/pagination.js";
import { toIso, toNullableIso, toNum } from "../errors.js";
import type { AuditService } from "./audit-service.js";

interface CatalogRow extends Record<string, unknown> {
  id: string;
  vendor: string;
  vendor_name: string;
  model_key: string;
  name: string;
  aliases: unknown;
  suggested_provider_types: unknown;
  supports_vision: boolean;
  supports_image_generation?: boolean;
  supports_video_generation?: boolean;
  input_modalities: unknown;
  output_modalities?: unknown;
  context_window_tokens: number;
  max_output_tokens: number;
  supports_reasoning: boolean;
  supported_reasoning_efforts: unknown;
  default_reasoning_effort: ReasoningEffort | null;
  input_price_per_mtok: unknown;
  output_price_per_mtok: unknown;
  source: ModelCatalogSource;
  updated_at: unknown;
}

interface SyncStateRow extends Record<string, unknown> {
  id: string;
  last_synced_at: unknown;
  status: ModelCatalogSyncStatus["status"];
  total_models: number;
  sources_json: unknown;
  last_error: string | null;
}

function parseJsonArray<T = string>(val: unknown): T[] {
  if (Array.isArray(val)) return val as T[];
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function mapCatalogRow(row: CatalogRow): ModelCatalogEntry {
  const inputFallback: ModelModality[] = row.supports_vision ? ["text", "image"] : ["text"];
  const outputFallback: ModelModality[] = ["text"];
  if (row.supports_image_generation) outputFallback.push("image");
  if (row.supports_video_generation) outputFallback.push("video");
  const inputModalities = normalizeModalities(
    parseJsonArray<string>(row.input_modalities),
    inputFallback
  );
  const outputModalities = normalizeModalities(
    parseJsonArray<string>(row.output_modalities),
    outputFallback
  );
  const supportsReasoning = Boolean(row.supports_reasoning);
  const supportedReasoningEfforts = supportsReasoning
    ? sortUniqueReasoningEfforts(parseJsonArray<ReasoningEffort>(row.supported_reasoning_efforts))
    : [];
  const defaultReasoningEffort = supportsReasoning
    ? pickDefaultReasoningEffort(
        supportedReasoningEfforts,
        row.default_reasoning_effort ?? undefined
      )
    : undefined;

  return {
    id: row.id,
    vendor: row.vendor,
    vendorName: row.vendor_name,
    modelKey: row.model_key,
    name: row.name,
    aliases: parseJsonArray<string>(row.aliases),
    suggestedProviderTypes: parseJsonArray<LlmProviderId>(row.suggested_provider_types),
    supportsVision: inputModalities.includes("image"),
    inputModalities,
    outputModalities,
    supportsImageGeneration: outputModalities.includes("image"),
    supportsVideoGeneration: outputModalities.includes("video"),
    contextWindowTokens: Number(row.context_window_tokens),
    maxOutputTokens: Number(row.max_output_tokens),
    supportsReasoning,
    supportedReasoningEfforts,
    defaultReasoningEffort,
    inputPricePerMtok: toNum(row.input_price_per_mtok),
    outputPricePerMtok: toNum(row.output_price_per_mtok),
    source: row.source || "builtin",
    updatedAt: toIso(row.updated_at)
  };
}

function mapSyncStateRow(row?: SyncStateRow): ModelCatalogSyncStatus {
  if (!row) {
    return {
      lastSyncedAt: null,
      status: "idle",
      totalModels: 0,
      sources: [],
      error: null
    };
  }
  return {
    lastSyncedAt: toNullableIso(row.last_synced_at),
    status: row.status,
    totalModels: Number(row.total_models ?? 0),
    sources: parseJsonArray<ModelCatalogSyncSourceStatus>(row.sources_json),
    error: row.last_error
  };
}

/**
 * 知名大模型元数据目录服务：负责内置目录预置、外部权威源同步入库、查询与模糊匹配。
 * @author ding.shichen
 */
export class ModelCatalogService {
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private seeded = false;

  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly audit: AuditService,
    private readonly options: { fetchImpl?: typeof fetch } = {}
  ) {}

  private async upsertEntries(tx: PgQueryable, entries: ModelCatalogEntry[]): Promise<void> {
    for (const entry of entries) {
      const inputModalities = normalizeModalities(
        entry.inputModalities,
        entry.supportsVision ? ["text", "image"] : ["text"]
      );
      const outputFallback: ModelModality[] = ["text"];
      if (entry.supportsImageGeneration) outputFallback.push("image");
      if (entry.supportsVideoGeneration) outputFallback.push("video");
      const outputModalities = normalizeModalities(entry.outputModalities, outputFallback);
      const supportsVision = inputModalities.includes("image");
      const supportsImageGeneration = outputModalities.includes("image");
      const supportsVideoGeneration = outputModalities.includes("video");
      const supportedEfforts = entry.supportsReasoning
        ? sortUniqueReasoningEfforts(entry.supportedReasoningEfforts)
        : [];
      const defaultEffort = entry.supportsReasoning
        ? (pickDefaultReasoningEffort(supportedEfforts, entry.defaultReasoningEffort) ?? null)
        : null;

      await tx.query(
        `INSERT INTO cc_model_catalog
         (id, vendor, vendor_name, model_key, name, aliases, suggested_provider_types,
          supports_vision, supports_image_generation, supports_video_generation, input_modalities, output_modalities,
          context_window_tokens, max_output_tokens,
          supports_reasoning, supported_reasoning_efforts, default_reasoning_effort,
          input_price_per_mtok, output_price_per_mtok, source, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11::jsonb,$12::jsonb,$13,$14,$15,$16::jsonb,$17,$18,$19,$20,$21)
         ON CONFLICT (id) DO UPDATE SET
           vendor = EXCLUDED.vendor,
           vendor_name = EXCLUDED.vendor_name,
           model_key = EXCLUDED.model_key,
           name = EXCLUDED.name,
           aliases = EXCLUDED.aliases,
           suggested_provider_types = EXCLUDED.suggested_provider_types,
           supports_vision = EXCLUDED.supports_vision,
           supports_image_generation = EXCLUDED.supports_image_generation,
           supports_video_generation = EXCLUDED.supports_video_generation,
           input_modalities = EXCLUDED.input_modalities,
           output_modalities = EXCLUDED.output_modalities,
           context_window_tokens = EXCLUDED.context_window_tokens,
           max_output_tokens = EXCLUDED.max_output_tokens,
           supports_reasoning = EXCLUDED.supports_reasoning,
           supported_reasoning_efforts = EXCLUDED.supported_reasoning_efforts,
           default_reasoning_effort = EXCLUDED.default_reasoning_effort,
           input_price_per_mtok = EXCLUDED.input_price_per_mtok,
           output_price_per_mtok = EXCLUDED.output_price_per_mtok,
           source = EXCLUDED.source,
           updated_at = EXCLUDED.updated_at`,
        [
          entry.id,
          entry.vendor,
          entry.vendorName,
          entry.modelKey,
          entry.name,
          JSON.stringify(entry.aliases),
          JSON.stringify(entry.suggestedProviderTypes),
          supportsVision,
          supportsImageGeneration,
          supportsVideoGeneration,
          JSON.stringify(inputModalities),
          JSON.stringify(outputModalities),
          entry.contextWindowTokens,
          entry.maxOutputTokens,
          entry.supportsReasoning,
          JSON.stringify(supportedEfforts),
          defaultEffort,
          entry.inputPricePerMtok,
          entry.outputPricePerMtok,
          entry.source,
          entry.updatedAt
        ]
      );
    }
  }

  async ensureSeeded(): Promise<void> {
    if (this.seeded) return;
    const countRes = await this.db.query<{ cnt: string | number }>(
      "SELECT COUNT(*)::text AS cnt FROM cc_model_catalog"
    );
    const count = Number(countRes.rows[0]?.cnt ?? 0);
    if (count === 0) {
      await this.db.transaction(async (tx) => {
        await this.upsertEntries(tx, BUILTIN_MODEL_CATALOG);
        await tx.query(
          `INSERT INTO cc_model_catalog_sync_state
           (id, last_synced_at, status, total_models, sources_json, last_error)
           VALUES ('default', NULL, 'idle', $1, '[]'::jsonb, NULL)
           ON CONFLICT (id) DO NOTHING`,
          [BUILTIN_MODEL_CATALOG.length]
        );
      });
    }
    this.seeded = true;
  }

  async getAllEntries(): Promise<{ entries: ModelCatalogEntry[]; syncStatus: ModelCatalogSyncStatus }> {
    await this.ensureSeeded();
    const [rowsRes, stateRes] = await Promise.all([
      this.db.query<CatalogRow>("SELECT * FROM cc_model_catalog ORDER BY vendor ASC, name ASC"),
      this.db.query<SyncStateRow>("SELECT * FROM cc_model_catalog_sync_state WHERE id = 'default'")
    ]);
    const entries = rowsRes.rows.map(mapCatalogRow);
    const syncStatus = mapSyncStateRow(stateRes.rows[0]);
    if (syncStatus.totalModels === 0 && entries.length > 0) {
      syncStatus.totalModels = entries.length;
    }
    return { entries, syncStatus };
  }

  /**
   * 在数据库层执行关键词、厂商、协议、输入/输出模态与推理能力筛选及 LIMIT/OFFSET 服务端分页。
   * @author ding.shichen
   */
  async listCatalog(query?: ModelCatalogListQuery): Promise<ModelCatalogResponse> {
    await this.ensureSeeded();

    const clauses: string[] = [];
    const params: unknown[] = [];

    const vendorFilter = query?.vendor?.trim();
    if (vendorFilter) {
      params.push(vendorFilter.toLowerCase());
      clauses.push(`LOWER(vendor) = $${params.length}`);
    }

    if (query?.providerType) {
      params.push(JSON.stringify([query.providerType]));
      clauses.push(`suggested_provider_types @> $${params.length}::jsonb`);
    }

    const requiredInputs = normalizeModalities(
      [...(query?.inputModalities ?? []), ...(query?.visionOnly ? (["image"] as const) : [])],
      []
    );
    if (requiredInputs.length > 0) {
      params.push(JSON.stringify(requiredInputs));
      clauses.push(`input_modalities @> $${params.length}::jsonb`);
    }

    const requiredOutputs = normalizeModalities(query?.outputModalities, []);
    if (requiredOutputs.length > 0) {
      params.push(JSON.stringify(requiredOutputs));
      clauses.push(`output_modalities @> $${params.length}::jsonb`);
    }

    if (query?.reasoningOnly) {
      clauses.push("supports_reasoning = TRUE");
    }

    const kw = query?.query?.trim();
    if (kw) {
      params.push(`%${escapeSqlLikePattern(kw)}%`);
      const p = `$${params.length}`;
      clauses.push(
        `(id ILIKE ${p} ESCAPE '\\' OR model_key ILIKE ${p} ESCAPE '\\' OR name ILIKE ${p} ESCAPE '\\' OR vendor ILIKE ${p} ESCAPE '\\' OR vendor_name ILIKE ${p} ESCAPE '\\' OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(aliases) AS alias_val WHERE alias_val ILIKE ${p} ESCAPE '\\'))`
      );
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rowParams = [...params];
    let limitOffsetSql = "";
    if (query?.limit !== undefined) {
      rowParams.push(query.limit);
      limitOffsetSql += ` LIMIT $${rowParams.length}`;
    }
    if (query?.offset !== undefined && query.offset > 0) {
      rowParams.push(query.offset);
      limitOffsetSql += ` OFFSET $${rowParams.length}`;
    }

    const [vendorsRes, stateRes, countRes, rowsRes] = await Promise.all([
      this.db.query<{ vendor: string; vendor_name: string; cnt: string | number }>(
        `SELECT vendor, MIN(vendor_name) AS vendor_name, COUNT(*)::int AS cnt
         FROM cc_model_catalog
         GROUP BY vendor
         ORDER BY cnt DESC, vendor ASC`
      ),
      this.db.query<SyncStateRow>("SELECT * FROM cc_model_catalog_sync_state WHERE id = 'default'"),
      this.db.query<{ cnt: string | number }>(
        `SELECT COUNT(*)::int AS cnt FROM cc_model_catalog ${whereSql}`,
        params
      ),
      this.db.query<CatalogRow>(
        `SELECT * FROM cc_model_catalog ${whereSql} ORDER BY vendor ASC, name ASC, id ASC${limitOffsetSql}`,
        rowParams
      )
    ]);

    const vendors: ModelCatalogVendorSummary[] = vendorsRes.rows.map((r) => ({
      id: r.vendor,
      name: r.vendor_name,
      count: Number(r.cnt ?? 0)
    }));
    const catalogTotal = vendors.reduce((sum, v) => sum + v.count, 0);
    const syncStatus = mapSyncStateRow(stateRes.rows[0]);
    if (syncStatus.totalModels === 0 && catalogTotal > 0) {
      syncStatus.totalModels = catalogTotal;
    }

    return {
      items: rowsRes.rows.map(mapCatalogRow),
      total: Number(countRes.rows[0]?.cnt ?? 0),
      vendors,
      syncStatus
    };
  }

  async matchCatalog(
    modelKey: string,
    providerType?: LlmProviderId,
    limit = 5
  ): Promise<ModelCatalogMatchResult[]> {
    const { entries } = await this.getAllEntries();
    return matchCatalogModels(entries, modelKey, providerType, limit);
  }

  async syncCatalog(ctx?: {
    orgId?: string;
    actorUserId?: string;
    actorEmail?: string;
    sourceIp?: string;
  }): Promise<{ syncStatus: ModelCatalogSyncStatus; total: number }> {
    await this.ensureSeeded();
    const { entries, syncStatus } = await fetchExternalModelCatalog({
      fetchImpl: this.options.fetchImpl
    });

    const isAllFailed = syncStatus.status === "error";

    const persisted = await this.db.transaction(async (tx) => {
      const existingStateRes = await tx.query<SyncStateRow>(
        "SELECT * FROM cc_model_catalog_sync_state WHERE id = 'default'"
      );
      const existingState = mapSyncStateRow(existingStateRes.rows[0]);

      if (!isAllFailed) {
        await this.upsertEntries(tx, entries);
      }

      const totalRes = await tx.query<{ cnt: string | number }>(
        "SELECT COUNT(*)::int AS cnt FROM cc_model_catalog"
      );
      const effectiveTotal = Number(totalRes.rows[0]?.cnt ?? entries.length);
      const effectiveLastSyncedAt = isAllFailed
        ? existingState.lastSyncedAt
        : syncStatus.lastSyncedAt;

      const finalSyncStatus: ModelCatalogSyncStatus = {
        lastSyncedAt: effectiveLastSyncedAt,
        status: syncStatus.status,
        totalModels: effectiveTotal,
        sources: syncStatus.sources,
        error: syncStatus.error ?? null
      };

      await tx.query(
        `INSERT INTO cc_model_catalog_sync_state
         (id, last_synced_at, status, total_models, sources_json, last_error, updated_at)
         VALUES ('default', $1, $2, $3, $4::jsonb, $5, NOW())
         ON CONFLICT (id) DO UPDATE SET
           last_synced_at = EXCLUDED.last_synced_at,
           status = EXCLUDED.status,
           total_models = EXCLUDED.total_models,
           sources_json = EXCLUDED.sources_json,
           last_error = EXCLUDED.last_error,
           updated_at = NOW()`,
        [
          finalSyncStatus.lastSyncedAt,
          finalSyncStatus.status,
          finalSyncStatus.totalModels,
          JSON.stringify(finalSyncStatus.sources),
          finalSyncStatus.error ?? null
        ]
      );
      if (ctx?.orgId && ctx.actorUserId) {
        await this.audit.record(
          {
            orgId: ctx.orgId,
            actorUserId: ctx.actorUserId,
            actorEmail: ctx.actorEmail,
            action: "model_catalog.sync",
            targetType: "model_catalog",
            targetId: "default",
            sourceIp: ctx.sourceIp,
            result: finalSyncStatus.status === "error" ? "failed" : "success",
            detail: {
              status: finalSyncStatus.status,
              totalModels: effectiveTotal,
              sources: finalSyncStatus.sources
            }
          },
          tx
        );
      }

      return { syncStatus: finalSyncStatus, total: effectiveTotal };
    });

    return persisted;
  }

  startPeriodicSync(intervalMs = 24 * 60 * 60 * 1000): void {
    if (this.syncTimer) return;
    this.syncTimer = setInterval(() => {
      void this.syncCatalog().catch(() => {});
    }, intervalMs);
    this.syncTimer.unref?.();
  }

  stopPeriodicSync(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }
}
