import { z } from "zod";
import {
  DiscoveredModelSchema,
  LlmProviderIdSchema,
  PermissionModeSchema,
  ReasoningEffortSchema,
  RoutineDefinitionSchema,
  WorkspaceStorageStatsSchema
} from "./models.js";
import { SessionSummarySchema } from "./state-machine.js";

export const PlatformRoleSchema = z.enum(["platform_admin", "user"]);
export type PlatformRole = z.infer<typeof PlatformRoleSchema>;

export const OrgRoleSchema = z.enum(["org_admin", "auditor", "member"]);
export type OrgRole = z.infer<typeof OrgRoleSchema>;

export const UserStatusSchema = z.enum(["active", "disabled"]);
export type UserStatus = z.infer<typeof UserStatusSchema>;

export const ProviderScopeSchema = z.enum(["org", "personal"]);
export type ProviderScope = z.infer<typeof ProviderScopeSchema>;

export const ModelVisibilitySchema = z.enum(["org_all", "selected_users", "personal_only"]);
export type ModelVisibility = z.infer<typeof ModelVisibilitySchema>;

export const BillingSourceSchema = z.enum(["org", "personal_byok"]);
export type BillingSource = z.infer<typeof BillingSourceSchema>;

export const QuotaTargetTypeSchema = z.enum(["org", "user", "workspace", "model"]);
export type QuotaTargetType = z.infer<typeof QuotaTargetTypeSchema>;

export const QuotaPeriodSchema = z.enum(["monthly", "daily"]);
export type QuotaPeriod = z.infer<typeof QuotaPeriodSchema>;

export const SandboxStatusSchema = z.enum(["stopped", "starting", "running", "error"]);
export type SandboxStatus = z.infer<typeof SandboxStatusSchema>;

export const AuthUserSchema = z.object({
  id: z.string(),
  email: z.string().email(),
  displayName: z.string(),
  platformRole: PlatformRoleSchema,
  status: UserStatusSchema,
  lastLoginAt: z.string().nullable().optional(),
  createdAt: z.string()
});
export type AuthUser = z.infer<typeof AuthUserSchema>;

export const OrganizationSummarySchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  status: z.enum(["active", "suspended"]),
  defaultPermissionMode: PermissionModeSchema,
  allowedPermissionModes: z.array(PermissionModeSchema),
  maxSandboxes: z.number().int().positive(),
  maxRunningSandboxes: z.number().int().positive(),
  sandboxImage: z.string(),
  systemInstructionsPrefix: z.string(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type OrganizationSummary = z.infer<typeof OrganizationSummarySchema>;

export const OrgMembershipItemSchema = z.object({
  orgId: z.string(),
  orgSlug: z.string(),
  orgName: z.string(),
  role: OrgRoleSchema
});
export type OrgMembershipItem = z.infer<typeof OrgMembershipItemSchema>;

export const AuthStatusResponseSchema = z.object({
  initialized: z.boolean(),
  oidcEnabled: z.boolean().default(false),
  registrationAllowed: z.boolean().default(false)
});
export type AuthStatusResponse = z.infer<typeof AuthStatusResponseSchema>;

export const AuthBootstrapRequestSchema = z.object({
  orgName: z.string().trim().min(1).max(80),
  email: z.string().trim().email(),
  displayName: z.string().trim().min(1).max(80),
  password: z.string().min(8).max(128)
});
export type AuthBootstrapRequest = z.infer<typeof AuthBootstrapRequestSchema>;

export const AuthLoginRequestSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
  orgSlug: z.string().optional(),
  deviceLabel: z.string().max(120).optional()
});
export type AuthLoginRequest = z.infer<typeof AuthLoginRequestSchema>;

export const AuthRefreshRequestSchema = z.object({
  refreshToken: z.string().min(1),
  orgId: z.string().optional()
});
export type AuthRefreshRequest = z.infer<typeof AuthRefreshRequestSchema>;

export const AuthTokensResponseSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresInSec: z.number().int().positive(),
  user: AuthUserSchema,
  activeOrg: OrganizationSummarySchema,
  orgRole: OrgRoleSchema,
  organizations: z.array(OrgMembershipItemSchema)
});
export type AuthTokensResponse = z.infer<typeof AuthTokensResponseSchema>;

export const AuthMeResponseSchema = z.object({
  user: AuthUserSchema,
  activeOrg: OrganizationSummarySchema,
  orgRole: OrgRoleSchema,
  organizations: z.array(OrgMembershipItemSchema)
});
export type AuthMeResponse = z.infer<typeof AuthMeResponseSchema>;

export const WsTicketPurposeSchema = z.enum(["ws", "terminal", "sse", "vnc"]);
export type WsTicketPurpose = z.infer<typeof WsTicketPurposeSchema>;

export const WsTicketRequestSchema = z.object({
  purpose: WsTicketPurposeSchema,
  workspaceId: z.string().min(1),
  sessionId: z.string().optional()
});
export type WsTicketRequest = z.infer<typeof WsTicketRequestSchema>;

export const WsTicketResponseSchema = z.object({
  ticket: z.string(),
  expiresAt: z.string()
});
export type WsTicketResponse = z.infer<typeof WsTicketResponseSchema>;

export const AuthSessionSummarySchema = z.object({
  id: z.string(),
  userId: z.string(),
  activeOrgId: z.string(),
  deviceLabel: z.string(),
  ipAddress: z.string().nullable().optional(),
  userAgent: z.string().nullable().optional(),
  createdAt: z.string(),
  lastSeenAt: z.string(),
  expiresAt: z.string(),
  revokedAt: z.string().nullable().optional()
});
export type AuthSessionSummary = z.infer<typeof AuthSessionSummarySchema>;

export const OrgMemberSummarySchema = z.object({
  id: z.string(),
  orgId: z.string(),
  userId: z.string(),
  email: z.string().email(),
  displayName: z.string(),
  platformRole: PlatformRoleSchema,
  orgRole: OrgRoleSchema,
  userStatus: UserStatusSchema,
  memberStatus: UserStatusSchema,
  lastLoginAt: z.string().nullable().optional(),
  createdAt: z.string()
});
export type OrgMemberSummary = z.infer<typeof OrgMemberSummarySchema>;

export const CreateOrgUserInputSchema = z.object({
  email: z.string().trim().email(),
  displayName: z.string().trim().min(1).max(80),
  password: z.string().min(8).max(128),
  orgRole: OrgRoleSchema.default("member"),
  platformRole: PlatformRoleSchema.optional()
});
export type CreateOrgUserInput = z.infer<typeof CreateOrgUserInputSchema>;

export const UpdateOrgMemberInputSchema = z.object({
  displayName: z.string().trim().min(1).max(80).optional(),
  orgRole: OrgRoleSchema.optional(),
  status: UserStatusSchema.optional(),
  resetPassword: z.string().min(8).max(128).optional()
});
export type UpdateOrgMemberInput = z.infer<typeof UpdateOrgMemberInputSchema>;

export const WorkspaceSummarySchema = z.object({
  id: z.string(),
  orgId: z.string(),
  ownerUserId: z.string(),
  ownerEmail: z.string().optional(),
  ownerDisplayName: z.string().optional(),
  name: z.string(),
  status: z.enum(["active", "archived", "deleting"]),
  sandboxId: z.string().nullable().optional(),
  sandboxStatus: SandboxStatusSchema,
  sandboxImage: z.string().nullable().optional(),
  lastActiveAt: z.string().nullable().optional(),
  lastError: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type WorkspaceSummary = z.infer<typeof WorkspaceSummarySchema>;

export const CreateWorkspaceInputSchema = z.object({
  name: z.string().trim().min(1).max(80)
});
export type CreateWorkspaceInput = z.infer<typeof CreateWorkspaceInputSchema>;

export const ControlProviderSummarySchema = z.object({
  id: z.string(),
  orgId: z.string(),
  ownerUserId: z.string().nullable().optional(),
  scope: ProviderScopeSchema,
  name: z.string(),
  type: LlmProviderIdSchema,
  baseUrl: z.string().nullable().optional(),
  apiKeyMasked: z.string().nullable().optional(),
  apiKeyEnv: z.string().nullable().optional(),
  hasApiKey: z.boolean(),
  enabled: z.boolean(),
  remark: z.string().nullable().optional(),
  lastCheckedAt: z.string().nullable().optional(),
  lastCheckStatus: z.enum(["ok", "error"]).nullable().optional(),
  lastCheckLatencyMs: z.number().int().nonnegative().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type ControlProviderSummary = z.infer<typeof ControlProviderSummarySchema>;

export const ControlProviderUpsertInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  type: LlmProviderIdSchema,
  baseUrl: z.string().trim().optional(),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().trim().optional(),
  enabled: z.boolean().default(true),
  remark: z.string().max(500).optional()
});
export type ControlProviderUpsertInput = z.infer<typeof ControlProviderUpsertInputSchema>;

export const ProviderCheckResultSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  error: z.string().optional(),
  discoveredCount: z.number().int().nonnegative().optional()
});
export type ProviderCheckResult = z.infer<typeof ProviderCheckResultSchema>;

export const ControlModelSummarySchema = z.object({
  id: z.string(),
  providerId: z.string(),
  orgId: z.string(),
  ownerUserId: z.string().nullable().optional(),
  scope: ProviderScopeSchema,
  providerType: LlmProviderIdSchema,
  providerName: z.string(),
  modelKey: z.string(),
  label: z.string(),
  enabled: z.boolean(),
  reasoningEffort: ReasoningEffortSchema,
  contextWindowTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  temperature: z.number().min(0).max(2),
  fallbackModelIds: z.array(z.string()).default([]),
  inputPricePerMtok: z.number().nonnegative(),
  outputPricePerMtok: z.number().nonnegative(),
  currency: z.string().default("USD"),
  visibility: ModelVisibilitySchema,
  grantedUserIds: z.array(z.string()).optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type ControlModelSummary = z.infer<typeof ControlModelSummarySchema>;

export const ControlModelUpsertInputSchema = z.object({
  id: z.string().optional(),
  providerId: z.string(),
  modelKey: z.string().trim().min(1),
  label: z.string().trim().min(1),
  enabled: z.boolean().default(true),
  reasoningEffort: ReasoningEffortSchema.default("xhigh"),
  contextWindowTokens: z.number().int().positive().default(1_000_000),
  maxOutputTokens: z.number().int().positive().default(16_384),
  temperature: z.number().min(0).max(2).default(0.2),
  fallbackModelIds: z.array(z.string()).default([]),
  inputPricePerMtok: z.number().nonnegative().default(0),
  outputPricePerMtok: z.number().nonnegative().default(0),
  currency: z.string().default("USD"),
  visibility: ModelVisibilitySchema.optional(),
  grantedUserIds: z.array(z.string()).optional()
});
export type ControlModelUpsertInput = z.infer<typeof ControlModelUpsertInputSchema>;

export const OrgPolicyConfigSchema = z.object({
  defaultPermissionMode: PermissionModeSchema,
  allowedPermissionModes: z.array(PermissionModeSchema),
  systemInstructionsPrefix: z.string()
});
export type OrgPolicyConfig = z.infer<typeof OrgPolicyConfigSchema>;

export const EffectiveModelCatalogItemSchema = z.object({
  id: z.string(),
  providerId: z.string(),
  providerName: z.string(),
  providerType: LlmProviderIdSchema,
  scope: ProviderScopeSchema,
  modelKey: z.string(),
  label: z.string(),
  enabled: z.boolean(),
  reasoningEffort: ReasoningEffortSchema,
  contextWindowTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  temperature: z.number().min(0).max(2),
  fallbackModelIds: z.array(z.string()).default([])
});
export type EffectiveModelCatalogItem = z.infer<typeof EffectiveModelCatalogItemSchema>;

export const EffectiveCatalogResponseSchema = z.object({
  models: z.array(EffectiveModelCatalogItemSchema),
  policy: OrgPolicyConfigSchema,
  defaultModelId: z.string().optional()
});
export type EffectiveCatalogResponse = z.infer<typeof EffectiveCatalogResponseSchema>;

export const QuotaRuleSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  targetType: QuotaTargetTypeSchema,
  targetId: z.string(),
  period: QuotaPeriodSchema,
  maxCostUsd: z.number().nonnegative().nullable().optional(),
  maxTotalTokens: z.number().int().nonnegative().nullable().optional(),
  enabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type QuotaRule = z.infer<typeof QuotaRuleSchema>;

export const QuotaRuleUpsertInputSchema = z.object({
  id: z.string().optional(),
  targetType: QuotaTargetTypeSchema,
  targetId: z.string().min(1),
  period: QuotaPeriodSchema.default("monthly"),
  maxCostUsd: z.number().nonnegative().nullable().optional(),
  maxTotalTokens: z.number().int().nonnegative().nullable().optional(),
  enabled: z.boolean().default(true)
});
export type QuotaRuleUpsertInput = z.infer<typeof QuotaRuleUpsertInputSchema>;

export const UsageLogRecordSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  orgId: z.string(),
  userId: z.string(),
  userEmail: z.string().optional(),
  workspaceId: z.string(),
  sessionId: z.string().nullable().optional(),
  providerId: z.string(),
  modelId: z.string(),
  providerType: LlmProviderIdSchema,
  modelKey: z.string(),
  billingSource: BillingSourceSchema,
  callSource: z.enum(["interactive", "routine"]),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  latencyMs: z.number().int().nonnegative(),
  httpStatus: z.number().int(),
  status: z.enum(["ok", "error", "quota_rejected"]),
  errorCode: z.string().nullable().optional(),
  createdAt: z.string()
});
export type UsageLogRecord = z.infer<typeof UsageLogRecordSchema>;

export const UsageTotalsSchema = z.object({
  requests: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  orgCostUsd: z.number().nonnegative(),
  personalByokCostUsd: z.number().nonnegative(),
  orgTokens: z.number().int().nonnegative(),
  personalByokTokens: z.number().int().nonnegative()
});
export type UsageTotals = z.infer<typeof UsageTotalsSchema>;

export const UsageBreakdownItemSchema = z.object({
  key: z.string(),
  label: z.string(),
  requests: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative()
});
export type UsageBreakdownItem = z.infer<typeof UsageBreakdownItemSchema>;

export const UsageDashboardStatsSchema = z.object({
  range: z.enum(["today", "7d", "30d", "custom"]),
  from: z.string(),
  to: z.string(),
  totals: UsageTotalsSchema,
  byUser: z.array(UsageBreakdownItemSchema),
  byModel: z.array(UsageBreakdownItemSchema),
  byWorkspace: z.array(UsageBreakdownItemSchema),
  byDay: z.array(UsageBreakdownItemSchema)
});
export type UsageDashboardStats = z.infer<typeof UsageDashboardStatsSchema>;

export const AuditLogRecordSchema = z.object({
  id: z.string(),
  orgId: z.string().nullable().optional(),
  actorUserId: z.string().nullable().optional(),
  actorEmail: z.string().nullable().optional(),
  action: z.string(),
  targetType: z.string(),
  targetId: z.string().nullable().optional(),
  sourceIp: z.string().nullable().optional(),
  result: z.enum(["success", "denied", "failed"]),
  detailJson: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string()
});
export type AuditLogRecord = z.infer<typeof AuditLogRecordSchema>;

export const WorkspaceRuntimeDetailSchema = z.object({
  workspace: WorkspaceSummarySchema,
  health: z
    .object({
      ok: z.boolean(),
      mode: z.string().optional(),
      vncAvailable: z.boolean().optional()
    })
    .optional(),
  sessions: z.array(SessionSummarySchema),
  routines: z.array(RoutineDefinitionSchema),
  storageStats: WorkspaceStorageStatsSchema.optional()
});
export type WorkspaceRuntimeDetail = z.infer<typeof WorkspaceRuntimeDetailSchema>;

export const ModelHealthItemSchema = z.object({
  modelId: z.string(),
  label: z.string(),
  providerType: LlmProviderIdSchema,
  requests: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  successRate: z.number().min(0).max(1),
  avgLatencyMs: z.number().nonnegative()
});
export type ModelHealthItem = z.infer<typeof ModelHealthItemSchema>;

export const QuotaWarningItemSchema = z.object({
  quotaId: z.string(),
  targetType: QuotaTargetTypeSchema,
  targetId: z.string(),
  targetLabel: z.string(),
  period: QuotaPeriodSchema,
  usedCostUsd: z.number().nonnegative(),
  maxCostUsd: z.number().nullable().optional(),
  usedTokens: z.number().int().nonnegative(),
  maxTotalTokens: z.number().int().nullable().optional(),
  utilizationRatio: z.number().nonnegative()
});
export type QuotaWarningItem = z.infer<typeof QuotaWarningItemSchema>;

export const AdminOverviewStatsSchema = z.object({
  activeUsers: z.number().int().nonnegative(),
  totalUsers: z.number().int().nonnegative(),
  activeLoginSessions: z.number().int().nonnegative(),
  totalWorkspaces: z.number().int().nonnegative(),
  runningSandboxes: z.number().int().nonnegative(),
  errorSandboxes: z.number().int().nonnegative(),
  todayUsage: UsageTotalsSchema,
  monthUsage: UsageTotalsSchema,
  modelHealth: z.array(ModelHealthItemSchema),
  quotaWarnings: z.array(QuotaWarningItemSchema)
});
export type AdminOverviewStats = z.infer<typeof AdminOverviewStatsSchema>;

export const FetchProviderModelsResultSchema = z.object({
  models: z.array(DiscoveredModelSchema)
});
export type FetchProviderModelsResult = z.infer<typeof FetchProviderModelsResultSchema>;

export const ManagedRuntimeContextSchema = z.object({
  managed: z.boolean().default(true),
  allowLocalCustomProviders: z.boolean().default(false),
  llmGatewayBaseUrl: z.string().optional(),
  llmToken: z.string().optional(),
  tokenExpiresAt: z.string().optional(),
  models: z.array(EffectiveModelCatalogItemSchema).default([]),
  defaultModelId: z.string().optional(),
  policy: OrgPolicyConfigSchema.optional()
});
export type ManagedRuntimeContext = z.infer<typeof ManagedRuntimeContextSchema>;
