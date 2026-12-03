import {
  BUILTIN_MODEL_CATALOG,
  fetchExternalModelCatalog,
  matchCatalogModels,
  queryModelCatalog
} from "@tracking-harness/harness-core";
import type {
  LlmProviderId,
  ModelCatalogEntry,
  ModelCatalogListQuery,
  ModelCatalogMatchResult,
  ModelCatalogResponse,
  ModelCatalogSource,
  ModelCatalogSyncSourceStatus,
  ModelCatalogSyncStatus,
  ReasoningEffort
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase, PgQueryable } from "../db/client.js";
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
  return {
    id: row.id,
    vendor: row.vendor,
    vendorName: row.vendor_name,
    modelKey: row.model_key,
    name: row.name,
    aliases: parseJsonArray<string>(row.aliases),
    suggestedProviderTypes: parseJsonArray<LlmProviderId>(row.suggested_provider_types),
    supportsVision: Boolean(row.supports_vision),
    inputModalities: parseJsonArray<string>(row.input_modalities),
    outputModalities: ["text"],
    supportsImageGeneration: Boolean(row.supports_image_generation),
    supportsVideoGeneration: Boolean(row.supports_video_generation),
    contextWindowTokens: Number(row.context_window_tokens),
    maxOutputTokens: Number(row.max_output_tokens),
    supportsReasoning: Boolean(row.supports_reasoning),
    supportedReasoningEfforts: parseJsonArray<ReasoningEffort>(row.supported_reasoning_efforts),
    defaultReasoningEffort: row.default_reasoning_effort ?? undefined,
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
      await tx.query(
        `INSERT INTO cc_model_catalog
         (id, vendor, vendor_name, model_key, name, aliases, suggested_provider_types,
          supports_vision, supports_image_generation, supports_video_generation, input_modalities, context_window_tokens, max_output_tokens,
          supports_reasoning, supported_reasoning_efforts, default_reasoning_effort,
          input_price_per_mtok, output_price_per_mtok, source, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11::jsonb,$12,$13,$14,$15::jsonb,$16,$17,$18,$19,$20)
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
          entry.supportsVision,
          Boolean(entry.supportsImageGeneration),
          Boolean(entry.supportsVideoGeneration),
          JSON.stringify(entry.inputModalities),
          entry.contextWindowTokens,
          entry.maxOutputTokens,
          entry.supportsReasoning,
          JSON.stringify(entry.supportedReasoningEfforts),
          entry.supportsReasoning ? (entry.defaultReasoningEffort ?? null) : null,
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

  async listCatalog(query?: ModelCatalogListQuery): Promise<ModelCatalogResponse> {
    const { entries, syncStatus } = await this.getAllEntries();
    return queryModelCatalog(entries, query, syncStatus);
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

    await this.db.transaction(async (tx) => {
      await this.upsertEntries(tx, entries);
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
          syncStatus.lastSyncedAt,
          syncStatus.status,
          entries.length,
          JSON.stringify(syncStatus.sources),
          syncStatus.error ?? null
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
            result: syncStatus.status === "error" ? "failed" : "success",
            detail: {
              status: syncStatus.status,
              totalModels: entries.length,
              sources: syncStatus.sources
            }
          },
          tx
        );
      }
    });

    return { syncStatus, total: entries.length };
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
