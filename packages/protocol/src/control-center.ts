import { z } from "zod";
import { ArtifactRecordSchema } from "./events.js";
import { McpSecurityPolicySchema, OrgMcpCatalogItemSchema } from "./mcp.js";
import {
  BotAvatarInputSchema,
  BotAvatarSchema,
  DiscoveredModelSchema,
  ImageGenerationConfigSchema,
  LlmProviderIdSchema,
  McpServerConfigSchema,
  ModelModalitySchema,
  PermissionModeSchema,
  ReasoningEffortSchema,
  ReasoningEffortWireMapSchema,
  RoutineDefinitionSchema,
  TerminalIdSchema,
  VideoGenerationConfigSchema,
  WorkspaceStorageStatsSchema
} from "./models.js";
import { SessionSummarySchema } from "./state-machine.js";
import {
  BotTicketAssignmentSummarySchema,
  BotTicketCardSchema,
  BotTicketDetailSchema
} from "./superagent.js";
import {
  ManagedWebToolsRuntimeConfigSchema,
  OrgWebToolsSettingsSchema
} from "./web-tools.js";

/**
 * 平台级用户角色枚举 Schema（平台管理员 / 普通用户）。
 * @author ding.shichen
 */
export const PlatformRoleSchema = z.enum(["platform_admin", "user"]);
/**
 * 平台级用户角色类型。
 * @author ding.shichen
 */
export type PlatformRole = z.infer<typeof PlatformRoleSchema>;

/**
 * 组织内用户角色枚举 Schema（组织管理员 / 审计员 / 普通成员）。
 * @author ding.shichen
 */
export const OrgRoleSchema = z.enum(["org_admin", "auditor", "member"]);
/**
 * 组织内用户角色类型。
 * @author ding.shichen
 */
export type OrgRole = z.infer<typeof OrgRoleSchema>;

/**
 * 用户账号状态枚举 Schema。
 * @author ding.shichen
 */
export const UserStatusSchema = z.enum(["active", "disabled"]);
/**
 * 用户账号状态类型。
 * @author ding.shichen
 */
export type UserStatus = z.infer<typeof UserStatusSchema>;

/**
 * 供应商作用域枚举 Schema（组织级托管 / 个人级 BYOK）。
 * @author ding.shichen
 */
export const ProviderScopeSchema = z.enum(["org", "personal"]);
/**
 * 供应商作用域类型。
 * @author ding.shichen
 */
export type ProviderScope = z.infer<typeof ProviderScopeSchema>;

/**
 * 模型可见范围枚举 Schema（全员可见 / 指定用户可见 / 仅个人可见）。
 * @author ding.shichen
 */
export const ModelVisibilitySchema = z.enum(["org_all", "selected_users", "personal_only"]);
/**
 * 模型可见范围类型。
 * @author ding.shichen
 */
export type ModelVisibility = z.infer<typeof ModelVisibilitySchema>;

/**
 * 计费来源枚举 Schema（组织托管 / 个人 BYOK）。
 * @author ding.shichen
 */
export const BillingSourceSchema = z.enum(["org", "personal_byok"]);
/**
 * 计费来源类型。
 * @author ding.shichen
 */
export type BillingSource = z.infer<typeof BillingSourceSchema>;

/**
 * 配额限制目标类型枚举 Schema（组织 / 用户 / 工作区 / 模型）。
 * @author ding.shichen
 */
export const QuotaTargetTypeSchema = z.enum(["org", "user", "workspace", "model"]);
/**
 * 配额限制目标类型。
 * @author ding.shichen
 */
export type QuotaTargetType = z.infer<typeof QuotaTargetTypeSchema>;

/**
 * 配额统计周期枚举 Schema（按月 / 按日）。
 * @author ding.shichen
 */
export const QuotaPeriodSchema = z.enum(["monthly", "daily"]);
/**
 * 配额统计周期类型。
 * @author ding.shichen
 */
export type QuotaPeriod = z.infer<typeof QuotaPeriodSchema>;

/**
 * 沙箱容器运行状态枚举 Schema。
 * @author ding.shichen
 */
export const SandboxStatusSchema = z.enum(["stopped", "starting", "running", "error"]);
/**
 * 沙箱容器运行状态类型。
 * @author ding.shichen
 */
export type SandboxStatus = z.infer<typeof SandboxStatusSchema>;

/**
 * 已认证用户信息数据结构 Schema。
 * @author ding.shichen
 */
export const AuthUserSchema = z.object({
  id: z.string(),
  email: z.string().email(),
  displayName: z.string(),
  avatar: BotAvatarSchema.optional(),
  platformRole: PlatformRoleSchema,
  status: UserStatusSchema,
  lastLoginAt: z.string().nullable().optional(),
  createdAt: z.string()
});
/**
 * 已认证用户信息类型。
 * @author ding.shichen
 */
export type AuthUser = z.infer<typeof AuthUserSchema>;

/**
 * 组织摘要信息与默认策略配置数据结构 Schema。
 * @author ding.shichen
 */
export const OrganizationSummarySchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  status: z.enum(["active", "suspended"]),
  defaultPermissionMode: PermissionModeSchema,
  allowedPermissionModes: z.array(PermissionModeSchema),
  deniedTools: z.array(z.string()).optional(),
  maxRunningSessionSpaces: z.number().int().positive(),
  maxRetainedSessionSpaces: z.number().int().positive(),
  sessionSpaceRetentionDays: z.number().int().positive(),
  sessionSpaceIdleTimeoutMinutes: z.number().int().min(5).max(10080).optional(),
  maxSandboxes: z.number().int().positive().optional(),
  maxRunningSandboxes: z.number().int().positive().optional(),
  sandboxImage: z.string(),
  systemInstructionsPrefix: z.string(),
  botModelId: z.string().nullable().optional(),
  botReasoningEffort: ReasoningEffortSchema.nullable().optional(),
  botRouterModelId: z.string().nullable().optional(),
  botRouterReasoningEffort: ReasoningEffortSchema.nullable().optional(),
  botMaxWorkers: z.number().int().min(1).max(16).optional(),
  autoPermissionClassifierModelId: z.string().nullable().optional(),
  defaultImageModelId: z.string().nullable().optional(),
  defaultVideoModelId: z.string().nullable().optional(),
  maxBrowserSlots: z.number().int().min(0).max(100).optional(),
  browserLeaseIdleTimeoutSec: z.number().int().min(30).max(3600).optional(),
  browserTakeoverTimeoutSec: z.number().int().min(60).max(3600).optional(),
  mcpPolicy: McpSecurityPolicySchema.optional(),
  webToolsConfig: OrgWebToolsSettingsSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
/**
 * 组织摘要信息类型。
 * @author ding.shichen
 */
export type OrganizationSummary = z.infer<typeof OrganizationSummarySchema>;

/**
 * 用户所属组织成员关系条目数据结构 Schema。
 * @author ding.shichen
 */
export const OrgMembershipItemSchema = z.object({
  orgId: z.string(),
  orgSlug: z.string(),
  orgName: z.string(),
  role: OrgRoleSchema
});
/**
 * 用户所属组织成员关系条目类型。
 * @author ding.shichen
 */
export type OrgMembershipItem = z.infer<typeof OrgMembershipItemSchema>;

/**
 * 中控认证初始化状态响应数据结构 Schema。
 * @author ding.shichen
 */
export const AuthStatusResponseSchema = z.object({
  initialized: z.boolean(),
  oidcEnabled: z.boolean().default(false),
  registrationAllowed: z.boolean().default(false),
  portalUrl: z.string().optional(),
  ssoAllowedRedirectOrigins: z.array(z.string()).optional()
});
/**
 * 中控认证初始化状态响应类型。
 * @author ding.shichen
 */
export type AuthStatusResponse = z.infer<typeof AuthStatusResponseSchema>;

/**
 * 首次初始化组织与管理员账号请求数据结构 Schema。
 * @author ding.shichen
 */
export const AuthBootstrapRequestSchema = z.object({
  orgName: z.string().trim().min(1).max(80),
  email: z.string().trim().email(),
  displayName: z.string().trim().min(1).max(80),
  password: z.string().min(8).max(128)
});
/**
 * 首次初始化组织与管理员账号请求类型。
 * @author ding.shichen
 */
export type AuthBootstrapRequest = z.infer<typeof AuthBootstrapRequestSchema>;

/**
 * 用户登录请求数据结构 Schema。
 * @author ding.shichen
 */
export const AuthLoginRequestSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
  orgSlug: z.string().optional(),
  deviceLabel: z.string().max(120).optional()
});
/**
 * 用户登录请求类型。
 * @author ding.shichen
 */
export type AuthLoginRequest = z.infer<typeof AuthLoginRequestSchema>;

/**
 * 刷新访问令牌或切换激活组织请求数据结构 Schema。
 * @author ding.shichen
 */
export const AuthRefreshRequestSchema = z.object({
  refreshToken: z.string().min(1),
  orgId: z.string().optional()
});
/**
 * 刷新访问令牌或切换激活组织请求类型。
 * @author ding.shichen
 */
export type AuthRefreshRequest = z.infer<typeof AuthRefreshRequestSchema>;

/**
 * 登录/刷新令牌成功响应数据结构 Schema。
 * @author ding.shichen
 */
export const AuthTokensResponseSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresInSec: z.number().int().positive(),
  user: AuthUserSchema,
  activeOrg: OrganizationSummarySchema,
  orgRole: OrgRoleSchema,
  organizations: z.array(OrgMembershipItemSchema)
});
/**
 * 登录/刷新令牌成功响应类型。
 * @author ding.shichen
 */
export type AuthTokensResponse = z.infer<typeof AuthTokensResponseSchema>;

/**
 * 当前登录用户上下文信息响应数据结构 Schema。
 * @author ding.shichen
 */
export const AuthMeResponseSchema = z.object({
  user: AuthUserSchema,
  activeOrg: OrganizationSummarySchema,
  orgRole: OrgRoleSchema,
  organizations: z.array(OrgMembershipItemSchema),
  currentSessionId: z.string().optional()
});
/**
 * 当前登录用户上下文信息响应类型。
 * @author ding.shichen
 */
export type AuthMeResponse = z.infer<typeof AuthMeResponseSchema>;

/**
 * 短期 WebSocket/SSE/VNC 一次性票据用途枚举 Schema。
 * @author ding.shichen
 */
export const WsTicketPurposeSchema = z.enum(["ws", "terminal", "sse", "vnc"]);
/**
 * 一次性连接票据用途类型。
 * @author ding.shichen
 */
export type WsTicketPurpose = z.infer<typeof WsTicketPurposeSchema>;

/**
 * 申请一次性连接票据请求数据结构 Schema。
 * @author ding.shichen
 */
export const WsTicketRequestSchema = z
  .object({
    purpose: WsTicketPurposeSchema,
    workspaceId: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
    terminalId: TerminalIdSchema.optional()
  })
  .refine((val) => Boolean(val.sessionId || val.workspaceId), {
    message: "sessionId or workspaceId is required"
  });
/**
 * 申请一次性连接票据请求类型。
 * @author ding.shichen
 */
export type WsTicketRequest = z.infer<typeof WsTicketRequestSchema>;

/**
 * 一次性连接票据响应数据结构 Schema。
 * @author ding.shichen
 */
export const WsTicketResponseSchema = z.object({
  ticket: z.string(),
  expiresAt: z.string()
});
/**
 * 一次性连接票据响应类型。
 * @author ding.shichen
 */
export type WsTicketResponse = z.infer<typeof WsTicketResponseSchema>;

/**
 * 用户登录会话摘要数据结构 Schema。
 * @author ding.shichen
 */
export const AuthSessionSummarySchema = z.object({
  id: z.string(),
  userId: z.string(),
  activeOrgId: z.string(),
  deviceLabel: z.string(),
  sessionKind: z.enum(["standard", "bootstrap"]).optional(),
  ipAddress: z.string().nullable().optional(),
  userAgent: z.string().nullable().optional(),
  createdAt: z.string(),
  lastSeenAt: z.string(),
  expiresAt: z.string(),
  revokedAt: z.string().nullable().optional(),
  canRevoke: z.boolean().optional()
});
/**
 * 用户登录会话摘要类型。
 * @author ding.shichen
 */
export type AuthSessionSummary = z.infer<typeof AuthSessionSummarySchema>;

/**
 * 组织成员摘要信息数据结构 Schema。
 * @author ding.shichen
 */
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
  botCount: z.number().int().nonnegative().optional(),
  activeBotCount: z.number().int().nonnegative().optional(),
  lastLoginAt: z.string().nullable().optional(),
  createdAt: z.string()
});
/**
 * 组织成员摘要信息类型。
 * @author ding.shichen
 */
export type OrgMemberSummary = z.infer<typeof OrgMemberSummarySchema>;

/**
 * 管理员创建组织用户入参数据结构 Schema。
 * @author ding.shichen
 */
export const CreateOrgUserInputSchema = z.object({
  email: z.string().trim().email(),
  displayName: z.string().trim().min(1).max(80),
  password: z.string().min(8).max(128),
  orgRole: OrgRoleSchema.default("member"),
  platformRole: PlatformRoleSchema.optional()
});
/**
 * 管理员创建组织用户入参类型。
 * @author ding.shichen
 */
export type CreateOrgUserInput = z.infer<typeof CreateOrgUserInputSchema>;

/**
 * 更新组织成员信息入参数据结构 Schema。
 * @author ding.shichen
 */
export const UpdateOrgMemberInputSchema = z.object({
  displayName: z.string().trim().min(1).max(80).optional(),
  orgRole: OrgRoleSchema.optional(),
  status: UserStatusSchema.optional(),
  resetPassword: z.string().min(8).max(128).optional()
});
/**
 * 更新组织成员信息入参类型。
 * @author ding.shichen
 */
export type UpdateOrgMemberInput = z.infer<typeof UpdateOrgMemberInputSchema>;

/**
 * 同组织普通成员可见的轻量成员目录项数据结构 Schema（供云端建群与拉成员使用，不暴露管理后台敏感字段）。
 * @author ding.shichen
 */
export const OrgDirectoryMemberSchema = z.object({
  userId: z.string().min(1),
  displayName: z.string().min(1),
  avatar: BotAvatarSchema.optional()
});
/**
 * 同组织轻量成员目录项类型。
 * @author ding.shichen
 */
export type OrgDirectoryMember = z.infer<typeof OrgDirectoryMemberSchema>;

/**
 * 同组织普通成员可见的轻量成员目录服务端分页响应 Schema（供云端通讯录按需检索与翻页使用）。
 * @author ding.shichen
 */
export const OrgDirectoryMembersPageSchema = z.object({
  items: z.array(OrgDirectoryMemberSchema),
  total: z.number().int().nonnegative()
});
/**
 * 同组织轻量成员目录服务端分页响应类型。
 * @author ding.shichen
 */
export type OrgDirectoryMembersPage = z.infer<typeof OrgDirectoryMembersPageSchema>;

/**
 * 中控托管工作区摘要信息数据结构 Schema。
 * @author ding.shichen
 */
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
  lastActiveSessionId: z.string().nullable().optional(),
  lastSessionUpdatedAt: z.string().nullable().optional(),
  lastError: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
/**
 * 中控托管工作区摘要信息类型。
 * @author ding.shichen
 */
export type WorkspaceSummary = z.infer<typeof WorkspaceSummarySchema>;

/**
 * 创建工作区入参数据结构 Schema。
 * @author ding.shichen
 */
export const CreateWorkspaceInputSchema = z.object({
  name: z.string().trim().min(1).max(80)
});
/**
 * 创建工作区入参类型。
 * @author ding.shichen
 */
export type CreateWorkspaceInput = z.infer<typeof CreateWorkspaceInputSchema>;

/**
 * 更新云端工作区跨设备恢复偏好（记录当前工作区最后活跃的云端会话 ID）。
 * @author ding.shichen
 */
export const UpdateWorkspacePreferencesInputSchema = z.object({
  lastActiveSessionId: z.string().trim().min(1).max(128).nullable()
});
/**
 * 更新云端工作区跨设备恢复偏好入参类型。
 * @author ding.shichen
 */
export type UpdateWorkspacePreferencesInput = z.infer<
  typeof UpdateWorkspacePreferencesInputSchema
>;

/**
 * 云端跨设备恢复偏好（按账号+组织记录最后活跃的云端会话 ID）。
 * @author ding.shichen
 */
export const CloudPreferencesSchema = z.object({
  orgId: z.string(),
  userId: z.string(),
  lastActiveSessionId: z.string().nullable(),
  lastSessionUpdatedAt: z.string().nullable().optional()
});
export type CloudPreferences = z.infer<typeof CloudPreferencesSchema>;

/**
 * 更新云端跨设备恢复偏好入参数据结构 Schema。
 * @author ding.shichen
 */
export const UpdateCloudPreferencesInputSchema = z.object({
  lastActiveSessionId: z.string().trim().min(1).max(128).nullable()
});
export type UpdateCloudPreferencesInput = z.infer<typeof UpdateCloudPreferencesInputSchema>;

/**
 * 云端会话隔离空间运行状态枚举 Schema。
 * @author ding.shichen
 */
export const CloudSessionSpaceStatusSchema = z.enum([
  "stopped",
  "starting",
  "running",
  "error",
  "purged"
]);
export type CloudSessionSpaceStatus = z.infer<typeof CloudSessionSpaceStatusSchema>;

/**
 * 云端会话隔离空间平滑升级状态枚举 Schema。
 * @author ding.shichen
 */
export const SandboxUpgradeStateSchema = z.enum(["current", "pending", "upgrading", "failed"]);
export type SandboxUpgradeState = z.infer<typeof SandboxUpgradeStateSchema>;

/**
 * 云端会话与独立隔离空间台账摘要数据结构 Schema。
 * @author ding.shichen
 */
export const CloudSessionSpaceSummarySchema = z.object({
  sessionId: z.string(),
  orgId: z.string(),
  ownerUserId: z.string(),
  ownerEmail: z.string().optional(),
  ownerDisplayName: z.string().optional(),
  title: z.string(),
  sessionStatus: z.string(),
  spaceId: z.string(),
  spaceStatus: CloudSessionSpaceStatusSchema,
  sandboxId: z.string().nullable().optional(),
  sandboxImage: z.string().nullable().optional(),
  sandboxImageId: z.string().nullable().optional(),
  targetSandboxImageId: z.string().nullable().optional(),
  upgradeState: SandboxUpgradeStateSchema.optional(),
  upgradeRequestedAt: z.string().nullable().optional(),
  upgradeError: z.string().nullable().optional(),
  activeWorkCount: z.number().int().nonnegative().optional(),
  busyReasons: z.array(z.string()).optional(),
  lastActiveAt: z.string().nullable().optional(),
  lastError: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type CloudSessionSpaceSummary = z.infer<typeof CloudSessionSpaceSummarySchema>;

/**
 * 云端会话深链解析响应数据结构 Schema。
 * @author ding.shichen
 */
export const CloudSessionResolveResponseSchema = z.object({
  sessionId: z.string(),
  title: z.string(),
  status: z.string(),
  workspaceId: z.string().optional(),
  workspaceName: z.string().optional()
});
/**
 * 云端会话深链解析响应类型。
 * @author ding.shichen
 */
export type CloudSessionResolveResponse = z.infer<
  typeof CloudSessionResolveResponseSchema
>;

/**
 * 中控托管模型供应商摘要信息数据结构 Schema（密钥仅返回脱敏掩码）。
 * @author ding.shichen
 */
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
/**
 * 中控托管模型供应商摘要信息类型。
 * @author ding.shichen
 */
export type ControlProviderSummary = z.infer<typeof ControlProviderSummarySchema>;

/**
 * 中控新增或更新模型供应商入参数据结构 Schema。
 * @author ding.shichen
 */
export const ControlProviderUpsertInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  type: LlmProviderIdSchema,
  baseUrl: z.string().trim().optional(),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().trim().optional(),
  enabled: z.boolean().default(true),
  remark: z.string().max(500).optional()
});
/**
 * 中控新增或更新模型供应商入参类型。
 * @author ding.shichen
 */
export type ControlProviderUpsertInput = z.infer<typeof ControlProviderUpsertInputSchema>;

/**
 * 供应商连通性检测结果数据结构 Schema。
 * @author ding.shichen
 */
export const ProviderCheckResultSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  error: z.string().optional(),
  discoveredCount: z.number().int().nonnegative().optional()
});
/**
 * 供应商连通性检测结果类型。
 * @author ding.shichen
 */
export type ProviderCheckResult = z.infer<typeof ProviderCheckResultSchema>;

/**
 * 中控托管模型配置摘要数据结构 Schema。
 * @author ding.shichen
 */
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
  catalogModelId: z.string().nullable().optional(),
  inputModalities: z.array(ModelModalitySchema).min(1).optional(),
  outputModalities: z.array(ModelModalitySchema).min(1).optional(),
  supportsVision: z.boolean().optional(),
  supportsImageGeneration: z.boolean().optional(),
  imageGenerationConfig: ImageGenerationConfigSchema.nullable().optional(),
  supportsVideoGeneration: z.boolean().optional(),
  videoGenerationConfig: VideoGenerationConfigSchema.nullable().optional(),
  supportsReasoning: z.boolean().optional(),
  supportedReasoningEfforts: z.array(ReasoningEffortSchema).optional(),
  reasoningEffortWireMap: ReasoningEffortWireMapSchema.optional(),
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
/**
 * 中控托管模型配置摘要类型。
 * @author ding.shichen
 */
export type ControlModelSummary = z.infer<typeof ControlModelSummarySchema>;

/**
 * 中控新增或更新模型配置入参数据结构 Schema。
 * @author ding.shichen
 */
export const ControlModelUpsertInputSchema = z
  .object({
    id: z.string().optional(),
    providerId: z.string(),
    modelKey: z.string().trim().min(1),
    label: z.string().trim().min(1),
    enabled: z.boolean().default(true),
    catalogModelId: z.string().nullable().optional(),
    inputModalities: z.array(ModelModalitySchema).min(1).optional(),
    outputModalities: z.array(ModelModalitySchema).min(1).optional(),
    supportsVision: z.boolean().optional(),
    supportsImageGeneration: z.boolean().optional(),
    imageGenerationConfig: ImageGenerationConfigSchema.nullable().optional(),
    supportsVideoGeneration: z.boolean().optional(),
    videoGenerationConfig: VideoGenerationConfigSchema.nullable().optional(),
    supportsReasoning: z.boolean().optional(),
    supportedReasoningEfforts: z.array(ReasoningEffortSchema).optional(),
    reasoningEffortWireMap: ReasoningEffortWireMapSchema.optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
    contextWindowTokens: z.number().int().positive().default(1_000_000),
    maxOutputTokens: z.number().int().positive().default(16_384),
    temperature: z.number().min(0).max(2).default(0.2),
    fallbackModelIds: z.array(z.string()).default([]),
    inputPricePerMtok: z.number().nonnegative().default(0),
    outputPricePerMtok: z.number().nonnegative().default(0),
    currency: z.string().default("USD"),
    visibility: ModelVisibilitySchema.optional(),
    grantedUserIds: z.array(z.string()).optional()
  })
  .superRefine((val, ctx) => {
    if (!val.supportsReasoning) return;
    if (val.supportedReasoningEfforts !== undefined && val.supportedReasoningEfforts.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["supportedReasoningEfforts"],
        message: "启用推理能力时至少需要配置 1 个支持的思考强度档位"
      });
      return;
    }
    if (
      val.reasoningEffort !== undefined &&
      val.supportedReasoningEfforts &&
      val.supportedReasoningEfforts.length > 0 &&
      !val.supportedReasoningEfforts.includes(val.reasoningEffort)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["reasoningEffort"],
        message: "默认思考强度必须位于支持的思考强度档位范围内"
      });
    }
  });
/**
 * 中控新增或更新模型配置入参类型。
 * @author ding.shichen
 */
export type ControlModelUpsertInput = z.infer<typeof ControlModelUpsertInputSchema>;

/**
 * 组织级安全与行为策略配置数据结构 Schema。
 * @author ding.shichen
 */
export const OrgPolicyConfigSchema = z.object({
  defaultPermissionMode: PermissionModeSchema,
  allowedPermissionModes: z.array(PermissionModeSchema),
  deniedTools: z.array(z.string()).optional(),
  systemInstructionsPrefix: z.string(),
  mcpPolicy: McpSecurityPolicySchema.optional()
});
/**
 * 组织级安全与行为策略配置类型。
 * @author ding.shichen
 */
export type OrgPolicyConfig = z.infer<typeof OrgPolicyConfigSchema>;

/**
 * 当前用户实际可用的模型目录条目数据结构 Schema。
 * @author ding.shichen
 */
export const EffectiveModelCatalogItemSchema = z.object({
  id: z.string(),
  providerId: z.string(),
  providerName: z.string(),
  providerType: LlmProviderIdSchema,
  scope: ProviderScopeSchema,
  modelKey: z.string(),
  label: z.string(),
  enabled: z.boolean(),
  catalogModelId: z.string().nullable().optional(),
  inputModalities: z.array(ModelModalitySchema).min(1).optional(),
  outputModalities: z.array(ModelModalitySchema).min(1).optional(),
  supportsVision: z.boolean().optional(),
  supportsImageGeneration: z.boolean().optional(),
  imageGenerationConfig: ImageGenerationConfigSchema.nullable().optional(),
  supportsVideoGeneration: z.boolean().optional(),
  videoGenerationConfig: VideoGenerationConfigSchema.nullable().optional(),
  supportsReasoning: z.boolean().optional(),
  supportedReasoningEfforts: z.array(ReasoningEffortSchema).optional(),
  reasoningEffortWireMap: ReasoningEffortWireMapSchema.optional(),
  reasoningEffort: ReasoningEffortSchema,
  contextWindowTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  temperature: z.number().min(0).max(2),
  fallbackModelIds: z.array(z.string()).default([])
});
/**
 * 当前用户实际可用的模型目录条目类型。
 * @author ding.shichen
 */
export type EffectiveModelCatalogItem = z.infer<typeof EffectiveModelCatalogItemSchema>;

/**
 * 当前用户生效模型目录与组织策略响应数据结构 Schema。
 * @author ding.shichen
 */
export const EffectiveCatalogResponseSchema = z.object({
  models: z.array(EffectiveModelCatalogItemSchema),
  policy: OrgPolicyConfigSchema,
  defaultModelId: z.string().optional(),
  autoPermissionClassifierModelId: z.string().nullable().optional(),
  defaultImageModelId: z.string().nullable().optional(),
  defaultVideoModelId: z.string().nullable().optional(),
  systemModels: z.array(EffectiveModelCatalogItemSchema).optional(),
  mcpCatalog: z.array(OrgMcpCatalogItemSchema).optional(),
  webTools: ManagedWebToolsRuntimeConfigSchema.optional()
});
/**
 * 当前用户生效模型目录与组织策略响应类型。
 * @author ding.shichen
 */
export type EffectiveCatalogResponse = z.infer<typeof EffectiveCatalogResponseSchema>;

/**
 * LLM 用量配额限制规则数据结构 Schema。
 * @author ding.shichen
 */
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
/**
 * LLM 用量配额限制规则类型。
 * @author ding.shichen
 */
export type QuotaRule = z.infer<typeof QuotaRuleSchema>;

/**
 * 新增或更新配额限制规则入参数据结构 Schema。
 * @author ding.shichen
 */
export const QuotaRuleUpsertInputSchema = z
  .object({
    id: z.string().optional(),
    targetType: z.enum(["org", "user", "model"]),
    targetId: z.string().trim().min(1, "目标对象不能为空"),
    period: QuotaPeriodSchema.default("monthly"),
    maxCostUsd: z.number().finite().nonnegative().nullable().optional(),
    maxTotalTokens: z.number().int().nonnegative().nullable().optional(),
    enabled: z.boolean().default(true)
  })
  .refine(
    (val) =>
      (val.maxCostUsd !== null && val.maxCostUsd !== undefined) ||
      (val.maxTotalTokens !== null && val.maxTotalTokens !== undefined),
    {
      message: "费用上限与 Token 上限至少需要填写一项",
      path: ["maxCostUsd"]
    }
  );
/**
 * 新增或更新配额限制规则入参类型。
 * @author ding.shichen
 */
export type QuotaRuleUpsertInput = z.infer<typeof QuotaRuleUpsertInputSchema>;

/**
 * 单次 LLM 调用用量明细日志数据结构 Schema。
 * @author ding.shichen
 */
export const UsageLogRecordSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  orgId: z.string(),
  userId: z.string(),
  userEmail: z.string().optional(),
  workspaceId: z.string(),
  sessionId: z.string().nullable().optional(),
  runId: z.string().nullable().optional(),
  providerId: z.string(),
  modelId: z.string(),
  providerType: LlmProviderIdSchema,
  modelKey: z.string(),
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
  billingSource: BillingSourceSchema,
  callSource: z.enum(["interactive", "routine"]),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  cacheCreationInputTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  latencyMs: z.number().int().nonnegative(),
  ttftMs: z.number().int().nonnegative().nullable().optional(),
  httpStatus: z.number().int(),
  status: z.enum(["ok", "error", "quota_rejected"]),
  errorCode: z.string().nullable().optional(),
  createdAt: z.string()
});
/**
 * 单次 LLM 调用用量明细日志类型。
 * @author ding.shichen
 */
export type UsageLogRecord = z.infer<typeof UsageLogRecordSchema>;

/**
 * LLM 用量汇总统计指标数据结构 Schema。
 * @author ding.shichen
 */
export const UsageTotalsSchema = z.object({
  requests: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  orgCostUsd: z.number().nonnegative(),
  personalByokCostUsd: z.number().nonnegative(),
  orgTokens: z.number().int().nonnegative(),
  personalByokTokens: z.number().int().nonnegative(),
  totalRequests: z.number().int().nonnegative().optional(),
  errorRequests: z.number().int().nonnegative().optional(),
  quotaRejectedRequests: z.number().int().nonnegative().optional()
});
/**
 * LLM 用量汇总统计指标类型。
 * @author ding.shichen
 */
export type UsageTotals = z.infer<typeof UsageTotalsSchema>;

/**
 * 按维度聚合的用量分组统计条目数据结构 Schema。
 * @author ding.shichen
 */
export const UsageBreakdownItemSchema = z.object({
  key: z.string(),
  label: z.string(),
  displayLabel: z.string().optional(),
  providerName: z.string().optional(),
  isActive: z.boolean().optional(),
  requests: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative()
});
/**
 * 按维度聚合的用量分组统计条目类型。
 * @author ding.shichen
 */
export type UsageBreakdownItem = z.infer<typeof UsageBreakdownItemSchema>;

/**
 * 管理台用量看板聚合统计数据结构 Schema。
 * @author ding.shichen
 */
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
/**
 * 管理台用量看板聚合统计类型。
 * @author ding.shichen
 */
export type UsageDashboardStats = z.infer<typeof UsageDashboardStatsSchema>;

/**
 * 单日 Token 消耗热力图统计条目数据结构 Schema（按请求指定时区日历日聚合）。
 * @author ding.shichen
 */
export const UsageHeatmapDaySchema = z.object({
  date: z.string(),
  requests: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  cacheCreationInputTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  realTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative()
});
/**
 * 单日 Token 消耗热力图统计条目类型。
 * @author ding.shichen
 */
export type UsageHeatmapDay = z.infer<typeof UsageHeatmapDaySchema>;

/**
 * 中控个人 Token 消耗热力图响应数据结构 Schema。
 * @author ding.shichen
 */
export const UsageHeatmapResponseSchema = z.object({
  timezone: z.string(),
  earliestDate: z.string().nullable(),
  days: z.array(UsageHeatmapDaySchema)
});
/**
 * 中控个人 Token 消耗热力图响应类型。
 * @author ding.shichen
 */
export type UsageHeatmapResponse = z.infer<typeof UsageHeatmapResponseSchema>;

/**
 * 审计日志记录数据结构 Schema。
 * @author ding.shichen
 */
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
/**
 * 审计日志记录类型。
 * @author ding.shichen
 */
export type AuditLogRecord = z.infer<typeof AuditLogRecordSchema>;

/**
 * 云端会话空间运行时巡检详情数据结构 Schema。
 * @author ding.shichen
 */
export const CloudSessionSpaceRuntimeDetailSchema = z.object({
  space: CloudSessionSpaceSummarySchema,
  health: z
    .object({
      ok: z.boolean(),
      status: z.string().optional(),
      mode: z.string().optional(),
      vncAvailable: z.boolean().optional()
    })
    .optional(),
  sessions: z.array(SessionSummarySchema),
  routines: z.array(RoutineDefinitionSchema),
  storageStats: WorkspaceStorageStatsSchema.optional()
});
export type CloudSessionSpaceRuntimeDetail = z.infer<typeof CloudSessionSpaceRuntimeDetailSchema>;

/**
 * 工作区运行时详情数据结构 Schema（含健康检查、会话列表、自动化任务与存储统计）。
 * @author ding.shichen
 */
export const WorkspaceRuntimeDetailSchema = z.object({
  workspace: WorkspaceSummarySchema,
  health: z
    .object({
      ok: z.boolean(),
      status: z.string().optional(),
      mode: z.string().optional(),
      vncAvailable: z.boolean().optional()
    })
    .optional(),
  sessions: z.array(SessionSummarySchema),
  routines: z.array(RoutineDefinitionSchema),
  storageStats: WorkspaceStorageStatsSchema.optional()
});
/**
 * 工作区运行时详情类型。
 * @author ding.shichen
 */
export type WorkspaceRuntimeDetail = z.infer<typeof WorkspaceRuntimeDetailSchema>;

/**
 * 模型健康度统计条目数据结构 Schema。
 * @author ding.shichen
 */
export const ModelHealthItemSchema = z.object({
  modelId: z.string(),
  label: z.string(),
  providerType: LlmProviderIdSchema,
  requests: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  successRate: z.number().min(0).max(1),
  avgLatencyMs: z.number().nonnegative()
});
/**
 * 模型健康度统计条目类型。
 * @author ding.shichen
 */
export type ModelHealthItem = z.infer<typeof ModelHealthItemSchema>;

/**
 * 配额使用率告警条目数据结构 Schema。
 * @author ding.shichen
 */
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
/**
 * 配额使用率告警条目类型。
 * @author ding.shichen
 */
export type QuotaWarningItem = z.infer<typeof QuotaWarningItemSchema>;

/**
 * 组织级 Bot 运行态总览统计数据结构 Schema。
 * @author ding.shichen
 */
export const AdminBotsOverviewSchema = z.object({
  totalBots: z.number().int().nonnegative(),
  activeBots: z.number().int().nonnegative(),
  disabledBots: z.number().int().nonnegative(),
  workingBots: z.number().int().nonnegative(),
  errorBots: z.number().int().nonnegative(),
  offlineBots: z.number().int().nonnegative(),
  runningTickets: z.number().int().nonnegative(),
  queuedTickets: z.number().int().nonnegative(),
  attentionTickets: z.number().int().nonnegative(),
  errorTickets: z.number().int().nonnegative(),
  failedEffects: z.number().int().nonnegative(),
  pendingEffects: z.number().int().nonnegative()
});
export type AdminBotsOverview = z.infer<typeof AdminBotsOverviewSchema>;

/**
 * 管理控制台总览统计数据结构 Schema。
 * @author ding.shichen
 */
export const AdminOverviewStatsSchema = z.object({
  activeUsers: z.number().int().nonnegative(),
  totalUsers: z.number().int().nonnegative(),
  activeLoginSessions: z.number().int().nonnegative(),
  runningSessionSpaces: z.number().int().nonnegative(),
  retainedSessionSpaces: z.number().int().nonnegative(),
  errorSessionSpaces: z.number().int().nonnegative(),
  totalWorkspaces: z.number().int().nonnegative().optional(),
  runningSandboxes: z.number().int().nonnegative().optional(),
  errorSandboxes: z.number().int().nonnegative().optional(),
  todayUsage: UsageTotalsSchema,
  monthUsage: UsageTotalsSchema,
  modelHealth: z.array(ModelHealthItemSchema),
  modelHealthPeriod: z.enum(["today", "month"]).optional(),
  quotaWarnings: z.array(QuotaWarningItemSchema),
  botsSummary: AdminBotsOverviewSchema.optional()
});
/**
 * 管理控制台总览统计类型。
 * @author ding.shichen
 */
export type AdminOverviewStats = z.infer<typeof AdminOverviewStatsSchema>;

/**
 * 拉取供应商可用模型列表响应数据结构 Schema。
 * @author ding.shichen
 */
export const FetchProviderModelsResultSchema = z.object({
  models: z.array(DiscoveredModelSchema)
});
/**
 * 拉取供应商可用模型列表响应类型。
 * @author ding.shichen
 */
export type FetchProviderModelsResult = z.infer<typeof FetchProviderModelsResultSchema>;

/**
 * 中控下发给运行时的托管上下文数据结构 Schema（含 LLM 代理地址、临时令牌与生效目录）。
 * @author ding.shichen
 */
export const ManagedRuntimeContextSchema = z.object({
  managed: z.boolean().default(true),
  allowLocalCustomProviders: z.boolean().default(false),
  llmGatewayBaseUrl: z.string().optional(),
  mcpOAuthGatewayBaseUrl: z.string().optional(),
  llmToken: z.string().optional(),
  tokenExpiresAt: z.string().optional(),
  models: z.array(EffectiveModelCatalogItemSchema).default([]),
  defaultModelId: z.string().optional(),
  autoPermissionClassifierModelId: z.string().nullable().optional(),
  defaultImageModelId: z.string().nullable().optional(),
  defaultVideoModelId: z.string().nullable().optional(),
  systemModels: z.array(EffectiveModelCatalogItemSchema).optional(),
  policy: OrgPolicyConfigSchema.optional(),
  mcpCatalog: z.array(OrgMcpCatalogItemSchema).optional(),
  webTools: ManagedWebToolsRuntimeConfigSchema.optional(),
  cloudConnections: z.array(McpServerConfigSchema).optional(),
  cloudOneClickEndpoints: z.record(z.string(), z.string()).optional()
});
/**
 * 中控下发给运行时的托管上下文类型。
 * @author ding.shichen
 */
export type ManagedRuntimeContext = z.infer<typeof ManagedRuntimeContextSchema>;

/**
 * 统一浏览器单点登录客户端类型枚举 Schema。
 * @author ding.shichen
 */
export const SsoClientTypeSchema = z.enum(["desktop", "web"]);
/**
 * 统一浏览器单点登录客户端类型。
 * @author ding.shichen
 */
export type SsoClientType = z.infer<typeof SsoClientTypeSchema>;

/**
 * 浏览器中控门户签发一次性 SSO 授权码请求数据结构 Schema。
 * @author ding.shichen
 */
export const SsoAuthorizeRequestSchema = z.object({
  clientType: SsoClientTypeSchema,
  redirectUri: z.string().url(),
  codeChallenge: z.string().min(43).max(128),
  codeChallengeMethod: z.literal("S256").default("S256"),
  state: z.string().min(8).max(256),
  deviceLabel: z.string().max(120).optional(),
  orgId: z.string().optional()
});
/**
 * 浏览器中控门户签发一次性 SSO 授权码请求类型。
 * @author ding.shichen
 */
export type SsoAuthorizeRequest = z.infer<typeof SsoAuthorizeRequestSchema>;

/**
 * 浏览器中控门户签发一次性 SSO 授权码响应数据结构 Schema。
 * @author ding.shichen
 */
export const SsoAuthorizeResponseSchema = z.object({
  code: z.string(),
  state: z.string(),
  redirectUri: z.string().url(),
  expiresInSec: z.number().int().positive()
});
/**
 * 浏览器中控门户签发一次性 SSO 授权码响应类型。
 * @author ding.shichen
 */
export type SsoAuthorizeResponse = z.infer<typeof SsoAuthorizeResponseSchema>;

/**
 * 客户端/Web 使用一次性授权码 + PKCE Verifier 换取会话令牌请求数据结构 Schema。
 * @author ding.shichen
 */
export const SsoExchangeRequestSchema = z.object({
  code: z.string().min(16),
  codeVerifier: z.string().min(43).max(128),
  redirectUri: z.string().url(),
  clientType: SsoClientTypeSchema,
  deviceLabel: z.string().max(120).optional()
});
/**
 * 客户端/Web 使用一次性授权码换取会话令牌请求类型。
 * @author ding.shichen
 */
export type SsoExchangeRequest = z.infer<typeof SsoExchangeRequestSchema>;

/**
 * 普通用户更新个人资料请求数据结构 Schema。
 * @author ding.shichen
 */
export const UpdateMyProfileInputSchema = z
  .object({
    displayName: z.string().trim().min(1).max(80).optional(),
    avatar: BotAvatarInputSchema.nullable().optional()
  })
  .refine((val) => val.displayName !== undefined || val.avatar !== undefined, {
    message: "At least one profile field is required."
  });
/**
 * 普通用户更新个人资料请求类型。
 * @author ding.shichen
 */
export type UpdateMyProfileInput = z.infer<typeof UpdateMyProfileInputSchema>;

/**
 * 普通用户修改个人登录密码请求数据结构 Schema。
 * @author ding.shichen
 */
export const ChangeMyPasswordInputSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8).max(128),
  revokeOtherSessions: z.boolean().default(false)
});
/**
 * 普通用户修改个人登录密码请求类型。
 * @author ding.shichen
 */
export type ChangeMyPasswordInput = z.infer<typeof ChangeMyPasswordInputSchema>;

/**
 * 当前登录用户适用的配额与用量进度条目数据结构 Schema。
 * @author ding.shichen
 */
export const MyQuotaStatusItemSchema = z.object({
  quotaId: z.string(),
  targetType: z.enum(["org", "user"]),
  targetId: z.string(),
  period: QuotaPeriodSchema,
  periodTimeZone: z.string().optional(),
  usedCostUsd: z.number().nonnegative(),
  maxCostUsd: z.number().nullable().optional(),
  usedTokens: z.number().int().nonnegative(),
  maxTotalTokens: z.number().int().nullable().optional(),
  utilizationRatio: z.number().nonnegative()
});
/**
 * 当前登录用户适用的配额与用量进度条目类型。
 * @author ding.shichen
 */
export type MyQuotaStatusItem = z.infer<typeof MyQuotaStatusItemSchema>;

/**
 * 组织内受控只读分享类型枚举 Schema（会话 / Artifact 产物）。
 * @author ding.shichen
 */
export const OrgShareKindSchema = z.enum(["session", "artifact"]);
export type OrgShareKind = z.infer<typeof OrgShareKindSchema>;

/**
 * 组织内受控只读分享状态枚举 Schema。
 * @author ding.shichen
 */
export const OrgShareStatusSchema = z.enum(["active", "revoked"]);
export type OrgShareStatus = z.infer<typeof OrgShareStatusSchema>;

/**
 * 分享快照中的工具调用脱敏摘要 Schema。
 * @author ding.shichen
 */
export const OrgShareToolCallSummarySchema = z.object({
  toolName: z.string(),
  status: z.enum(["running", "complete"]),
  durationMs: z.number().nonnegative().optional(),
  isError: z.boolean().optional(),
  resultPreview: z.string().optional()
});
export type OrgShareToolCallSummary = z.infer<typeof OrgShareToolCallSummarySchema>;

/**
 * 分享快照中的单条消息记录 Schema。
 * @author ding.shichen
 */
export const OrgShareMessageSnapshotSchema = z.object({
  id: z.string(),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  createdAt: z.string(),
  toolCalls: z.array(OrgShareToolCallSummarySchema).optional()
});
export type OrgShareMessageSnapshot = z.infer<typeof OrgShareMessageSnapshotSchema>;

/**
 * 组织内受控只读分享快照负载 Schema（按 kind 区分会话或单个 Artifact）。
 * @author ding.shichen
 */
export const OrgShareSnapshotPayloadSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("session"),
    sessionTitle: z.string(),
    workspaceRoot: z.string().optional(),
    messages: z.array(OrgShareMessageSnapshotSchema),
    artifacts: z.array(ArtifactRecordSchema).default([])
  }),
  z.object({
    kind: z.literal("artifact"),
    artifact: ArtifactRecordSchema
  })
]);
export type OrgShareSnapshotPayload = z.infer<typeof OrgShareSnapshotPayloadSchema>;

/**
 * 创建组织内受控只读分享请求 Schema。
 * @author ding.shichen
 */
export const CreateOrgShareInputSchema = z.object({
  kind: OrgShareKindSchema,
  title: z.string().trim().min(1).max(200),
  sourceWorkspaceId: z.string().optional(),
  sourceSessionId: z.string().optional(),
  sourceArtifactId: z.string().optional(),
  expiresInHours: z.number().int().min(1).max(720).nullable().optional(),
  snapshot: OrgShareSnapshotPayloadSchema
});
export type CreateOrgShareInput = z.infer<typeof CreateOrgShareInputSchema>;

/**
 * 组织内受控只读分享摘要信息 Schema。
 * @author ding.shichen
 */
export const OrgShareSummarySchema = z.object({
  id: z.string(),
  orgId: z.string(),
  creatorUserId: z.string(),
  creatorEmail: z.string(),
  creatorDisplayName: z.string(),
  kind: OrgShareKindSchema,
  title: z.string(),
  sourceWorkspaceId: z.string().nullable().optional(),
  sourceSessionId: z.string().nullable().optional(),
  sourceArtifactId: z.string().nullable().optional(),
  status: OrgShareStatusSchema,
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  viewCount: z.number().int().nonnegative(),
  lastViewedAt: z.string().nullable(),
  isExpired: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type OrgShareSummary = z.infer<typeof OrgShareSummarySchema>;

/**
 * 组织内受控只读分享完整详情 Schema（含只读快照内容）。
 * @author ding.shichen
 */
export const OrgShareDetailSchema = OrgShareSummarySchema.extend({
  snapshot: OrgShareSnapshotPayloadSchema
});
export type OrgShareDetail = z.infer<typeof OrgShareDetailSchema>;

/**
 * 远程 MCP OAuth 2.0 授权状态枚举 Schema。
 * @author ding.shichen
 */
export const McpOAuthStatusSchema = z.enum(["pending", "connected", "expired", "revoked", "error"]);
export type McpOAuthStatus = z.infer<typeof McpOAuthStatusSchema>;

/**
 * 远程 MCP OAuth 2.0 连接托管摘要 Schema（严禁返回明文令牌或密钥）。
 * @author ding.shichen
 */
export const McpOAuthConnectionSummarySchema = z.object({
  id: z.string(),
  orgId: z.string(),
  userId: z.string(),
  mcpServerId: z.string(),
  serverName: z.string(),
  serverUrl: z.string(),
  authorizationUrl: z.string(),
  tokenUrl: z.string(),
  clientId: z.string(),
  hasClientSecret: z.boolean(),
  scopes: z.array(z.string()).default([]),
  tokenType: z.string(),
  tokenMasked: z.string().nullable(),
  hasAccessToken: z.boolean(),
  hasRefreshToken: z.boolean(),
  expiresAt: z.string().nullable(),
  status: McpOAuthStatusSchema,
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type McpOAuthConnectionSummary = z.infer<typeof McpOAuthConnectionSummarySchema>;

/**
 * 发起远程 MCP OAuth 2.0 PKCE 授权流程请求 Schema。
 * @author ding.shichen
 */
export const StartMcpOAuthInputSchema = z.object({
  mcpServerId: z.string().trim().min(1).max(80),
  serverName: z.string().trim().min(1).max(120),
  serverUrl: z.string().trim().url(),
  authorizationUrl: z.string().trim().url(),
  tokenUrl: z.string().trim().url(),
  clientId: z.string().trim().min(1).max(200),
  clientSecret: z.string().trim().max(500).optional(),
  scopes: z.array(z.string().trim().min(1)).default([]),
  redirectUri: z.string().trim().url(),
  clientType: SsoClientTypeSchema.default("web"),
  openerOrigin: z.string().trim().url().optional(),
  loopbackUri: z.string().trim().url().optional()
});
export type StartMcpOAuthInput = z.infer<typeof StartMcpOAuthInputSchema>;

/**
 * 发起远程 MCP OAuth 2.0 授权流程响应 Schema。
 * @author ding.shichen
 */
export const StartMcpOAuthResponseSchema = z.object({
  connection: McpOAuthConnectionSummarySchema,
  authorizeUrl: z.string().url(),
  state: z.string(),
  expiresAt: z.string()
});
export type StartMcpOAuthResponse = z.infer<typeof StartMcpOAuthResponseSchema>;

/**
 * 完成远程 MCP OAuth 2.0 授权码回调换取令牌请求 Schema。
 * @author ding.shichen
 */
export const CompleteMcpOAuthCallbackInputSchema = z.object({
  state: z.string().trim().min(8),
  code: z.string().trim().min(1)
});
export type CompleteMcpOAuthCallbackInput = z.infer<typeof CompleteMcpOAuthCallbackInputSchema>;

/**
 * 云端受控一键连接提供商标识枚举 Schema。
 * @author ding.shichen
 */
export const CloudConnectionProviderIdSchema = z.enum(["github"]);
export type CloudConnectionProviderId = z.infer<typeof CloudConnectionProviderIdSchema>;

/**
 * 云端一键连接状态枚举 Schema。
 * @author ding.shichen
 */
export const CloudConnectionStatusSchema = z.enum([
  "disconnected",
  "pending",
  "connected",
  "expired",
  "error"
]);
export type CloudConnectionStatus = z.infer<typeof CloudConnectionStatusSchema>;

/**
 * 云端一键连接认证方式枚举 Schema（官方 OAuth 或个人访问令牌退路）。
 * @author ding.shichen
 */
export const CloudConnectionAuthMethodSchema = z.enum(["oauth", "pat"]);
export type CloudConnectionAuthMethod = z.infer<typeof CloudConnectionAuthMethodSchema>;

/**
 * 面向前端展示的云端一键连接摘要 Schema（严禁返回任何令牌、掩码、客户端凭据或内部端点 URL）。
 * @author ding.shichen
 */
export const CloudConnectionSummarySchema = z.object({
  id: CloudConnectionProviderIdSchema,
  name: z.string(),
  status: CloudConnectionStatusSchema,
  connected: z.boolean(),
  accountLabel: z.string().nullable(),
  accountLogin: z.string().nullable(),
  accountName: z.string().nullable(),
  accountAvatarUrl: z.string().nullable(),
  authMethod: CloudConnectionAuthMethodSchema.nullable(),
  oauthAvailable: z.boolean(),
  patFallbackAvailable: z.boolean(),
  lastError: z.string().nullable(),
  updatedAt: z.string().nullable()
});
export type CloudConnectionSummary = z.infer<typeof CloudConnectionSummarySchema>;

/**
 * 发起云端一键连接 OAuth 授权流程请求 Schema（无客户端编号或地址参数）。
 * @author ding.shichen
 */
export const StartCloudConnectionOAuthInputSchema = z.object({
  clientType: SsoClientTypeSchema.default("web"),
  loopbackUri: z.string().trim().url().optional(),
  openerOrigin: z.string().trim().url().optional()
});
export type StartCloudConnectionOAuthInput = z.infer<typeof StartCloudConnectionOAuthInputSchema>;

/**
 * 发起云端一键连接 OAuth 授权流程响应 Schema。
 * @author ding.shichen
 */
export const StartCloudConnectionOAuthResponseSchema = z.object({
  connection: CloudConnectionSummarySchema,
  authorizeUrl: z.string().url(),
  state: z.string(),
  expiresAt: z.string()
});
export type StartCloudConnectionOAuthResponse = z.infer<typeof StartCloudConnectionOAuthResponseSchema>;

/**
 * 完成云端一键连接 OAuth 授权码回调换取令牌请求 Schema。
 * @author ding.shichen
 */
export const CompleteCloudConnectionOAuthInputSchema = z.object({
  state: z.string().trim().min(8),
  code: z.string().trim().min(1)
});
export type CompleteCloudConnectionOAuthInput = z.infer<typeof CompleteCloudConnectionOAuthInputSchema>;

/**
 * 使用个人访问令牌连接云端受控服务的退路请求 Schema。
 * @author ding.shichen
 */
export const ConnectCloudConnectionPatInputSchema = z.object({
  token: z.string().trim().min(8).max(512)
});
export type ConnectCloudConnectionPatInput = z.infer<typeof ConnectCloudConnectionPatInputSchema>;

/**
 * 跨终端运行中/待处理云端会话摘要条目数据结构 Schema。
 * @author ding.shichen
 */
export const ActiveCloudSessionItemSchema = z.object({
  workspaceId: z.string().optional(),
  workspaceName: z.string().optional(),
  session: SessionSummarySchema
});
/**
 * 跨工作区运行中/待处理云端会话摘要条目类型。
 * @author ding.shichen
 */
export type ActiveCloudSessionItem = z.infer<typeof ActiveCloudSessionItemSchema>;

/**
 * 沙箱守护进程运行态与忙碌原因探测响应 Schema（GET /internal/status）。
 * @author ding.shichen
 */
export const SandboxRuntimeStatusSchema = z.object({
  ok: z.boolean(),
  mode: z.enum(["local", "sandbox"]).optional(),
  draining: z.boolean(),
  busy: z.boolean(),
  busyReasons: z.array(z.string()).default([]),
  activeRuns: z.number().int().nonnegative(),
  startingRuns: z.number().int().nonnegative(),
  activeSideChats: z.number().int().nonnegative().default(0).optional(),
  activeBotInvocations: z.number().int().nonnegative(),
  activeBackgroundTasks: z.number().int().nonnegative().default(0).optional(),
  pendingInterrupts: z.number().int().nonnegative(),
  activePtys: z.number().int().nonnegative(),
  attachedPtySockets: z.number().int().nonnegative().optional(),
  activeSseStreams: z.number().int().nonnegative(),
  activeWsConnections: z.number().int().nonnegative(),
  lastActivityAt: z.string().optional(),
  lastPtyActivityAt: z.string().nullable().optional(),
  idleSec: z.number().nonnegative().optional(),
  buildVersion: z.string().optional(),
  startedAt: z.string(),
  uptimeSec: z.number().nonnegative()
});
export type SandboxRuntimeStatus = z.infer<typeof SandboxRuntimeStatusSchema>;

/**
 * 中控实例运行生命周期状态枚举 Schema。
 * @author ding.shichen
 */
export const ControlPlaneLifecycleStateSchema = z.enum([
  "starting",
  "ready",
  "draining",
  "stopping"
]);
export type ControlPlaneLifecycleState = z.infer<typeof ControlPlaneLifecycleStateSchema>;

/**
 * 中控单实例生命周期、蓝绿槽位与在途任务实时遥测 Schema（GET /internal/ops/status）。
 * @author ding.shichen
 */
export const ControlPlaneLifecycleStatusSchema = z.object({
  instanceId: z.string(),
  slot: z.string(),
  state: ControlPlaneLifecycleStateSchema,
  schedulerLeader: z.boolean(),
  sandboxUpgraderLeader: z.boolean().optional(),
  sandboxIdleReaperLeader: z.boolean().optional(),
  inFlightHttp: z.number().int().nonnegative(),
  inFlightLlmStreams: z.number().int().nonnegative(),
  inFlightWebTools: z.number().int().nonnegative(),
  inFlightBotRuns: z.number().int().nonnegative(),
  inFlightRoutineTriggers: z.number().int().nonnegative(),
  activeWsConnections: z.number().int().nonnegative(),
  activeSseConnections: z.number().int().nonnegative(),
  activeTerminalConnections: z.number().int().nonnegative(),
  activeVncConnections: z.number().int().nonnegative(),
  canStopSafely: z.boolean(),
  startedAt: z.string(),
  drainingSince: z.string().nullable().optional()
});
export type ControlPlaneLifecycleStatus = z.infer<typeof ControlPlaneLifecycleStatusSchema>;

/**
 * 组织级云端沙箱零打断滚动升级进度汇总 Schema。
 * @author ding.shichen
 */
export const SandboxRolloutSummarySchema = z.object({
  targetImage: z.string(),
  targetImageId: z.string().nullable(),
  totalSpaces: z.number().int().nonnegative(),
  currentCount: z.number().int().nonnegative(),
  upgradedCount: z.number().int().nonnegative(),
  pendingBusyCount: z.number().int().nonnegative(),
  upgradingCount: z.number().int().nonnegative(),
  stoppedOutdatedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  botSpacesOutdatedCount: z.number().int().nonnegative(),
  lastScanAt: z.string().nullable().optional()
});
export type SandboxRolloutSummary = z.infer<typeof SandboxRolloutSummarySchema>;

/**
 * 单个云端会话空间触发平滑升级的结果 Schema。
 * @author ding.shichen
 */
export const SingleSpaceUpgradeResultSchema = z.object({
  sessionId: z.string(),
  spaceId: z.string(),
  outcome: z.enum(["upgraded", "queued_pending", "already_current", "failed"]),
  busyReasons: z.array(z.string()).default([]),
  targetImageId: z.string().nullable().optional(),
  error: z.string().optional()
});
export type SingleSpaceUpgradeResult = z.infer<typeof SingleSpaceUpgradeResultSchema>;

/**
 * 中控台 Bot 治理状态枚举 Schema（正常 / 已停用）。
 * @author ding.shichen
 */
export const AdminBotStatusSchema = z.enum(["active", "disabled"]);
export type AdminBotStatus = z.infer<typeof AdminBotStatusSchema>;

/**
 * 中控台 Bot 异常健康标记枚举 Schema（仅在出错或掉线时出现，健康时为 null）。
 * @author ding.shichen
 */
export const AdminBotHealthIssueSchema = z.enum(["error", "offline"]);
export type AdminBotHealthIssue = z.infer<typeof AdminBotHealthIssueSchema>;

/**
 * 中控台 Bot 运行态摘要数据结构 Schema（用于名单页快速洞察哪些 Bot 在工作及故障概要）。
 * @author ding.shichen
 */
export const AdminBotRuntimeSummarySchema = z.object({
  sandboxStatus: SandboxStatusSchema,
  isWorking: z.boolean(),
  routerRunning: z.boolean(),
  activeTicketCount: z.number().int().nonnegative(),
  workingTicketCount: z.number().int().nonnegative(),
  queuedTicketCount: z.number().int().nonnegative(),
  attentionTicketCount: z.number().int().nonnegative(),
  errorTicketCount: z.number().int().nonnegative(),
  completedTicketCount: z.number().int().nonnegative().optional(),
  deliverableCount: z.number().int().nonnegative().optional(),
  currentTaskTitle: z.string().nullable().optional(),
  currentTaskState: z.string().nullable().optional(),
  failedEffectCount: z.number().int().nonnegative(),
  pendingEffectCount: z.number().int().nonnegative(),
  droppedOutboxCount: z.number().int().nonnegative(),
  activeRoutineCount: z.number().int().nonnegative(),
  lastError: z.string().nullable().optional(),
  lastErrorAt: z.string().nullable().optional(),
  lastActivityAt: z.string().nullable().optional()
});
export type AdminBotRuntimeSummary = z.infer<typeof AdminBotRuntimeSummarySchema>;

/**
 * 中控台组织内 Bot 名单摘要数据结构 Schema。
 * @author ding.shichen
 */
export const AdminBotSummarySchema = z.object({
  id: z.string().min(1),
  orgId: z.string().min(1),
  name: z.string().min(1),
  avatar: BotAvatarSchema.optional(),
  instructionsSummary: z.string().optional(),
  ownerUserId: z.string().min(1),
  ownerDisplayName: z.string().min(1),
  ownerEmail: z.string(),
  ownerBotCount: z.number().int().nonnegative(),
  status: AdminBotStatusSchema,
  healthIssue: AdminBotHealthIssueSchema.nullable().optional(),
  runtime: AdminBotRuntimeSummarySchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type AdminBotSummary = z.infer<typeof AdminBotSummarySchema>;

/**
 * 中控台组织内 Bot 轻量筛选项数据结构 Schema（供跨 Bot 任务筛选下拉全量加载，不受分页与名单筛选限制）。
 * @author ding.shichen
 */
export const AdminBotOptionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  ownerUserId: z.string().min(1),
  ownerDisplayName: z.string().min(1),
  ownerEmail: z.string(),
  status: AdminBotStatusSchema
});
export type AdminBotOption = z.infer<typeof AdminBotOptionSchema>;

/**
 * 中控台 Bot 只读资料详情数据结构 Schema（基础资料接口保持向后兼容，不包含长期记忆与引擎字段）。
 * @author ding.shichen
 */
export const AdminBotProfileSchema = AdminBotSummarySchema.extend({
  instructions: z.string().default(""),
  disabledAt: z.string().nullable().optional()
});
export type AdminBotProfile = z.infer<typeof AdminBotProfileSchema>;

/**
 * 沙箱侧 Super-agent 最近运行轨迹事件 Schema（内存环形缓冲，严格脱敏）。
 * @author ding.shichen
 */
export const BotSandboxTraceEventSchema = z.object({
  id: z.string().min(1),
  at: z.string(),
  role: z.enum(["router", "worker", "background_job"]),
  level: z.enum(["info", "warn", "error"]),
  botId: z.string().min(1),
  sessionId: z.string().min(1),
  ticketId: z.string().optional(),
  assignmentId: z.string().optional(),
  event: z.string().min(1),
  summary: z.string(),
  detail: z.string().optional()
});
export type BotSandboxTraceEvent = z.infer<typeof BotSandboxTraceEventSchema>;

/**
 * 沙箱侧 Worker 后台命令/子代理作业明细 Schema。
 * @author ding.shichen
 */
export const BotSandboxBackgroundJobSchema = z.object({
  jobId: z.string().min(1),
  sessionId: z.string().min(1),
  ticketId: z.string().optional(),
  kind: z.enum(["shell", "subagent"]),
  label: z.string(),
  status: z.enum(["running", "completed", "failed", "stopped"]),
  startedAt: z.string(),
  endedAt: z.string().optional(),
  exitCode: z.number().int().optional(),
  logPath: z.string().optional(),
  outputPreview: z.string().optional(),
  error: z.string().optional()
});
export type BotSandboxBackgroundJob = z.infer<typeof BotSandboxBackgroundJobSchema>;

/**
 * 沙箱侧 Super-agent 实时运行与诊断快照 Schema（对应 `/internal/superagent/diagnostics`）。
 * @author ding.shichen
 */
export const BotSandboxDiagnosticsSchema = z.object({
  reachable: z.boolean(),
  sandboxStatus: SandboxStatusSchema,
  mode: z.string().optional(),
  checkedAt: z.string(),
  error: z.string().optional(),
  routers: z.array(
    z.object({
      botId: z.string().min(1),
      sessionId: z.string().min(1),
      running: z.boolean(),
      modelId: z.string().optional(),
      queuedCount: z.number().int().nonnegative().default(0),
      lastError: z.string().optional(),
      lastErrorAt: z.string().optional()
    })
  ),
  workers: z.array(
    z.object({
      botId: z.string().min(1),
      ticketId: z.string().min(1),
      assignmentId: z.string().min(1),
      sessionId: z.string().min(1),
      shortName: z.string().optional(),
      title: z.string().optional(),
      running: z.boolean(),
      settling: z.boolean(),
      modelId: z.string().optional(),
      runningJobs: z.number().int().nonnegative().default(0),
      lastError: z.string().optional(),
      lastErrorAt: z.string().optional()
    })
  ),
  backgroundJobs: z.array(BotSandboxBackgroundJobSchema),
  recentEvents: z.array(BotSandboxTraceEventSchema)
});
export type BotSandboxDiagnostics = z.infer<typeof BotSandboxDiagnosticsSchema>;

/**
 * 中控台 Bot 任务工单列表项 Schema。
 * @author ding.shichen
 */
export const AdminBotTicketItemSchema = BotTicketCardSchema.extend({
  botOwnerDisplayName: z.string(),
  botOwnerEmail: z.string(),
  botStatus: AdminBotStatusSchema,
  assignmentCount: z.number().int().nonnegative(),
  undeliveredCount: z.number().int().nonnegative(),
  deliveryError: z
    .object({
      error: z.string(),
      at: z.string()
    })
    .nullable()
    .optional(),
  lastAssignmentReport: BotTicketAssignmentSummarySchema.shape.report.nullable().optional()
});
export type AdminBotTicketItem = z.infer<typeof AdminBotTicketItemSchema>;

/**
 * 中控台 Bot 副作用队列（sa_effects）项 Schema。
 * @author ding.shichen
 */
export const AdminBotEffectKindSchema = z.enum([
  "assessment",
  "launch",
  "delivery",
  "relay",
  "notice",
  "reply",
  "stop"
]);
export type AdminBotEffectKind = z.infer<typeof AdminBotEffectKindSchema>;

export const AdminBotEffectItemSchema = z.object({
  botId: z.string().min(1),
  kind: AdminBotEffectKindSchema,
  key: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).default({}),
  seq: z.number().int().nonnegative(),
  generation: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  exhausted: z.boolean(),
  lastError: z.string().nullable().optional(),
  dueAt: z.string(),
  leaseOwner: z.string().nullable().optional(),
  leaseExpiresAt: z.string().nullable().optional()
});
export type AdminBotEffectItem = z.infer<typeof AdminBotEffectItemSchema>;

/**
 * 中控台 Bot 发件箱（sa_outbox）项 Schema。
 * @author ding.shichen
 */
export const AdminBotOutboxItemSchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  ticketId: z.string().nullable().optional(),
  kind: z.enum(["acknowledgement", "reply", "attention", "notice"]),
  text: z.string(),
  question: z.string().nullable().optional(),
  status: z.enum(["pending", "sent", "dropped"]),
  attempts: z.number().int().nonnegative(),
  sentAt: z.string().nullable().optional(),
  droppedReason: z.string().nullable().optional(),
  createdAt: z.string()
});
export type AdminBotOutboxItem = z.infer<typeof AdminBotOutboxItemSchema>;

/**
 * 中控台 Bot Router 决策（sa_decisions）项 Schema。
 * @author ding.shichen
 */
export const AdminBotDecisionItemSchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  threadKey: z.string(),
  kind: z.enum(["ignore", "accept", "answer", "stop", "unavailable"]),
  reason: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  ticketId: z.string().nullable().optional(),
  at: z.string()
});
export type AdminBotDecisionItem = z.infer<typeof AdminBotDecisionItemSchema>;

/**
 * 中控台 Bot 绑定的例行任务项 Schema。
 * @author ding.shichen
 */
export const AdminBotRoutineItemSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  prompt: z.string(),
  scheduleCron: z.string().nullable().optional(),
  scheduleTimezone: z.string().nullable().optional(),
  webhookEnabled: z.boolean(),
  enabled: z.boolean(),
  lastRunAt: z.string().nullable().optional(),
  nextRunAt: z.string().nullable().optional(),
  lastStatus: z.string()
});
export type AdminBotRoutineItem = z.infer<typeof AdminBotRoutineItemSchema>;

/**
 * 中控台 Bot 产物库条目 Schema（统一聚合结构化产物与沙箱生成文件）。
 * @author ding.shichen
 */
export const AdminBotDeliverableItemSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["artifact", "file"]),
  title: z.string().min(1),
  deliveryRole: z.enum(["final", "intermediate"]),
  ticketId: z.string().nullable().optional(),
  ticketTitle: z.string().nullable().optional(),
  sessionId: z.string().nullable().optional(),
  artifactKind: z.enum(["markdown", "html", "react", "svg", "chart", "code", "json"]).optional(),
  language: z.string().optional(),
  content: z.string().optional(),
  version: z.number().int().positive().optional(),
  filePath: z.string().optional(),
  fileCategory: z.string().optional(),
  mimeType: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  createdAt: z.string()
});
export type AdminBotDeliverableItem = z.infer<typeof AdminBotDeliverableItemSchema>;

/**
 * 中控台代理下载 Bot 沙箱文件响应 Schema。
 * @author ding.shichen
 */
export const AdminBotDeliverableDownloadResultSchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1),
  content: z.string(),
  encoding: z.enum(["utf8", "base64"]),
  mimeType: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional()
});
export type AdminBotDeliverableDownloadResult = z.infer<
  typeof AdminBotDeliverableDownloadResultSchema
>;

/**
 * 中控台单个 Bot 完整运行态与故障排查详情 Schema（含透明审计数据：长期记忆、工单、产物、队列、发件箱、决策、LLM 日志与沙箱诊断）。
 * @author ding.shichen
 */
export const AdminBotRuntimeDetailSchema = z.object({
  profile: AdminBotProfileSchema,
  memoryContent: z.string().default(""),
  runtimeSpaceId: z.string().min(1),
  dmSessionId: z.string().min(1),
  allowOwnerConnections: z.boolean(),
  runtimeConfig: z.object({
    routerSessionId: z.string(),
    policyVersion: z.string(),
    paused: z.boolean(),
    maxWorkers: z.number().int().positive(),
    routerModelId: z.string().nullable().optional(),
    workerModelId: z.string().nullable().optional(),
    updatedAt: z.string().nullable().optional()
  }),
  runtime: AdminBotRuntimeSummarySchema,
  tickets: z.array(AdminBotTicketItemSchema),
  deliverables: z.array(AdminBotDeliverableItemSchema).optional(),
  effects: z.array(AdminBotEffectItemSchema),
  outbox: z.array(AdminBotOutboxItemSchema),
  decisions: z.array(AdminBotDecisionItemSchema),
  routines: z.array(AdminBotRoutineItemSchema),
  llmLogs: z.array(UsageLogRecordSchema),
  sandboxDiagnostics: BotSandboxDiagnosticsSchema
});
export type AdminBotRuntimeDetail = z.infer<typeof AdminBotRuntimeDetailSchema>;

/**
 * 中控台管理员透明视角单工单排障详情 Schema。
 * @author ding.shichen
 */
export const AdminBotTicketDetailSchema = BotTicketDetailSchema.extend({
  botOwnerDisplayName: z.string(),
  botOwnerEmail: z.string(),
  botStatus: AdminBotStatusSchema,
  undeliveredCount: z.number().int().nonnegative(),
  relatedEffects: z.array(AdminBotEffectItemSchema),
  relatedOutbox: z.array(AdminBotOutboxItemSchema)
});
export type AdminBotTicketDetail = z.infer<typeof AdminBotTicketDetailSchema>;

/**
 * 实时聊天系统通知触发类型枚举 Schema（不与工作台任务通知混淆）。
 * @author ding.shichen
 */
export const ChatNotificationKindSchema = z.enum([
  "group_message",
  "group_mention",
  "user_dm_message",
  "bot_reply",
  "bot_result"
]);
/**
 * 实时聊天系统通知触发类型。
 * @author ding.shichen
 */
export type ChatNotificationKind = z.infer<typeof ChatNotificationKindSchema>;

/**
 * 用户级实时聊天系统通知事件数据结构 Schema（仅包含发送人、会话与类型元数据，不包含消息正文）。
 * @author ding.shichen
 */
export const ChatNotificationEventSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  sessionKind: z.enum(["bot_dm", "user_dm", "group"]),
  sessionTitle: z.string(),
  seq: z.number().int().positive(),
  kind: ChatNotificationKindSchema,
  senderKind: z.enum(["user", "bot"]),
  senderId: z.string().min(1),
  senderName: z.string().min(1),
  mentioned: z.boolean().default(false),
  isMuted: z.boolean().default(false),
  timestamp: z.string()
});
/**
 * 用户级实时聊天系统通知事件类型。
 * @author ding.shichen
 */
export type ChatNotificationEvent = z.infer<typeof ChatNotificationEventSchema>;

/**
 * 独立弹性浏览器池槽位状态枚举 Schema。
 * @author ding.shichen
 */
export const BrowserSlotStatusSchema = z.enum([
  "warming",
  "idle",
  "leased",
  "takeover",
  "draining",
  "error"
]);
export type BrowserSlotStatus = z.infer<typeof BrowserSlotStatusSchema>;

/**
 * 浏览器池作用域类型 Schema。
 * @author ding.shichen
 */
export const BrowserLeaseScopeKindSchema = z.enum(["bot", "session_space", "user_workspace"]);
export type BrowserLeaseScopeKind = z.infer<typeof BrowserLeaseScopeKindSchema>;

/**
 * 独立弹性浏览器池单个槽位摘要 Schema。
 * @author ding.shichen
 */
export const BrowserPoolSlotSummarySchema = z.object({
  slotId: z.string().min(1),
  containerId: z.string().optional(),
  status: BrowserSlotStatusSchema,
  image: z.string().optional(),
  imageId: z.string().nullable().optional(),
  leaseId: z.string().nullable().optional(),
  orgId: z.string().nullable().optional(),
  userId: z.string().nullable().optional(),
  scopeKind: BrowserLeaseScopeKindSchema.nullable().optional(),
  scopeId: z.string().nullable().optional(),
  ticketId: z.string().nullable().optional(),
  takeoverActive: z.boolean().default(false),
  takeoverReason: z.enum(["captcha", "login", "mfa", "manual"]).nullable().optional(),
  takeoverUrl: z.string().nullable().optional(),
  sessionsServed: z.number().int().nonnegative().default(0),
  rssBytes: z.number().int().nonnegative().optional(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable().optional(),
  expiresAt: z.string().nullable().optional()
});
export type BrowserPoolSlotSummary = z.infer<typeof BrowserPoolSlotSummarySchema>;

/**
 * 独立弹性浏览器池全局/组织运行态势摘要 Schema。
 * @author ding.shichen
 */
export const BrowserPoolStatusSummarySchema = z.object({
  enabled: z.boolean(),
  mode: z.enum(["docker", "local", "disabled"]),
  targetImage: z.string().optional(),
  warmTarget: z.number().int().nonnegative(),
  maxSlots: z.number().int().nonnegative(),
  orgMaxSlots: z.number().int().nonnegative(),
  totalSlots: z.number().int().nonnegative(),
  idleSlots: z.number().int().nonnegative(),
  leasedSlots: z.number().int().nonnegative(),
  takeoverSlots: z.number().int().nonnegative(),
  errorSlots: z.number().int().nonnegative(),
  slots: z.array(BrowserPoolSlotSummarySchema)
});
export type BrowserPoolStatusSummary = z.infer<typeof BrowserPoolStatusSummarySchema>;

/**
 * 加密持久化浏览器登录态只读元数据 Schema（严禁含明文 Cookie/Token）。
 * @author ding.shichen
 */
export const BrowserProfileSummarySchema = z.object({
  scopeKind: BrowserLeaseScopeKindSchema,
  scopeId: z.string().min(1),
  hasProfile: z.boolean(),
  cookieCount: z.number().int().nonnegative().default(0),
  originCount: z.number().int().nonnegative().default(0),
  lastTakeoverAt: z.string().nullable().optional(),
  updatedAt: z.string().nullable().optional()
});
export type BrowserProfileSummary = z.infer<typeof BrowserProfileSummarySchema>;

/**
 * 人类提交 Bot 浏览器人工接管结果输入 Schema。
 * @author ding.shichen
 */
export const BotBrowserTakeoverResolveInputSchema = z.object({
  leaseId: z.string().min(1).optional(),
  resolution: z.enum(["resumed", "aborted"]),
  note: z.string().max(1000).optional()
});
export type BotBrowserTakeoverResolveInput = z.infer<typeof BotBrowserTakeoverResolveInputSchema>;
