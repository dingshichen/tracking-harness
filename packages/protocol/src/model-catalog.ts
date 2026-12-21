import { z } from "zod";
import {
  LlmProviderIdSchema,
  ModelModalitySchema,
  normalizeModalities,
  ReasoningEffortSchema
} from "./models.js";

/**
 * 模型元数据目录数据源枚举 Schema。
 * @author ding.shichen
 */
export const ModelCatalogSourceSchema = z.enum([
  "models.dev",
  "openrouter",
  "merged",
  "builtin"
]);
/**
 * 模型元数据目录数据源类型。
 * @author ding.shichen
 */
export type ModelCatalogSource = z.infer<typeof ModelCatalogSourceSchema>;

/**
 * 知名大模型标准元数据条目 Schema（用于同步与配置关联自动填充）。
 * @author ding.shichen
 */
export const ModelCatalogEntrySchema = z.object({
  id: z.string(),
  vendor: z.string(),
  vendorName: z.string(),
  modelKey: z.string(),
  name: z.string(),
  aliases: z.array(z.string()).default([]),
  suggestedProviderTypes: z.array(LlmProviderIdSchema).default([]),
  supportsVision: z.boolean().default(false),
  inputModalities: z.preprocess(
    (val) => (val === undefined ? undefined : normalizeModalities(val, ["text"])),
    z.array(ModelModalitySchema).min(1).default(["text"])
  ),
  outputModalities: z.preprocess(
    (val) => (val === undefined ? undefined : normalizeModalities(val, ["text"])),
    z.array(ModelModalitySchema).min(1).default(["text"])
  ),
  supportsImageGeneration: z.boolean().optional(),
  supportsVideoGeneration: z.boolean().optional(),
  contextWindowTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  supportsReasoning: z.boolean().default(false),
  supportedReasoningEfforts: z.array(ReasoningEffortSchema).default([]),
  defaultReasoningEffort: ReasoningEffortSchema.optional(),
  inputPricePerMtok: z.number().nonnegative().default(0),
  outputPricePerMtok: z.number().nonnegative().default(0),
  source: ModelCatalogSourceSchema.default("builtin"),
  updatedAt: z.string()
});
/**
 * 知名大模型标准元数据条目类型。
 * @author ding.shichen
 */
export type ModelCatalogEntry = z.infer<typeof ModelCatalogEntrySchema>;

/**
 * 单个外部数据源同步状态 Schema。
 * @author ding.shichen
 */
export const ModelCatalogSyncSourceStatusSchema = z.object({
  name: z.string(),
  ok: z.boolean(),
  count: z.number().int().nonnegative(),
  error: z.string().optional()
});
/**
 * 单个外部数据源同步状态类型。
 * @author ding.shichen
 */
export type ModelCatalogSyncSourceStatus = z.infer<typeof ModelCatalogSyncSourceStatusSchema>;

/**
 * 知名大模型目录同步整体状态 Schema。
 * @author ding.shichen
 */
export const ModelCatalogSyncStatusSchema = z.object({
  lastSyncedAt: z.string().nullable(),
  status: z.enum(["idle", "syncing", "ok", "partial", "error"]),
  totalModels: z.number().int().nonnegative(),
  sources: z.array(ModelCatalogSyncSourceStatusSchema).default([]),
  error: z.string().nullable().optional()
});
/**
 * 知名大模型目录同步整体状态类型。
 * @author ding.shichen
 */
export type ModelCatalogSyncStatus = z.infer<typeof ModelCatalogSyncStatusSchema>;

/**
 * 知名大模型目录厂商分组统计条目 Schema。
 * @author ding.shichen
 */
export const ModelCatalogVendorSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  count: z.number().int().nonnegative()
});
/**
 * 知名大模型目录厂商分组统计条目类型。
 * @author ding.shichen
 */
export type ModelCatalogVendorSummary = z.infer<typeof ModelCatalogVendorSummarySchema>;

/**
 * 知名大模型目录查询请求参数 Schema。
 * @author ding.shichen
 */
export const ModelCatalogListQuerySchema = z.object({
  query: z.string().optional(),
  vendor: z.string().optional(),
  providerType: LlmProviderIdSchema.optional(),
  inputModalities: z.array(ModelModalitySchema).optional(),
  outputModalities: z.array(ModelModalitySchema).optional(),
  visionOnly: z.boolean().optional(),
  reasoningOnly: z.boolean().optional(),
  limit: z.number().int().positive().max(2000).optional(),
  offset: z.number().int().nonnegative().optional()
});
/**
 * 知名大模型目录查询请求参数类型。
 * @author ding.shichen
 */
export type ModelCatalogListQuery = z.infer<typeof ModelCatalogListQuerySchema>;

/**
 * 知名大模型目录查询响应 Schema。
 * @author ding.shichen
 */
export const ModelCatalogResponseSchema = z.object({
  items: z.array(ModelCatalogEntrySchema),
  total: z.number().int().nonnegative(),
  vendors: z.array(ModelCatalogVendorSummarySchema),
  syncStatus: ModelCatalogSyncStatusSchema
});
/**
 * 知名大模型目录查询响应类型。
 * @author ding.shichen
 */
export type ModelCatalogResponse = z.infer<typeof ModelCatalogResponseSchema>;

/**
 * 知名大模型模糊匹配单条推荐结果 Schema。
 * @author ding.shichen
 */
export const ModelCatalogMatchResultSchema = z.object({
  entry: ModelCatalogEntrySchema,
  score: z.number().min(0).max(100),
  reason: z.string()
});
/**
 * 知名大模型模糊匹配单条推荐结果类型。
 * @author ding.shichen
 */
export type ModelCatalogMatchResult = z.infer<typeof ModelCatalogMatchResultSchema>;
