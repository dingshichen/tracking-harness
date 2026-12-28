import {
  DEFAULT_MCP_SECURITY_POLICY,
  McpSecurityPolicySchema,
  normalizeAllowedPermissionModes,
  normalizePermissionMode,
  normalizeToolRulePatternList,
  resolveModelOutputModalities,
  type CreateOrgUserInput,
  type LlmProviderId,
  type McpSecurityPolicy,
  type OrganizationSummary,
  type OrgDirectoryMember,
  type OrgMemberSummary,
  type OrgPolicyConfig,
  type OrgRole,
  type PermissionMode,
  type PlatformRole,
  type ReasoningEffort,
  type UpdateOrgMemberInput,
  type UserStatus
} from "@tracking-harness/protocol";
import type { AuthService } from "../auth/auth-service.js";
import { mapOrgRow } from "../auth/auth-service.js";
import { mapUserAvatar } from "../chat/types.js";
import type { ControlPlaneDatabase } from "../db/client.js";
import { escapeSqlLikePattern, parsePaginationParams } from "../db/pagination.js";
import { hashPassword } from "../db/crypto.js";
import { HttpError, newId, toIso, toNullableIso } from "../errors.js";
import type { AuditService } from "./audit-service.js";

const SANDBOX_IMAGE_REF_RE =
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;

/**
 * 校验组织沙箱镜像格式与可选白名单前缀（CONTROL_PLANE_ALLOWED_SANDBOX_IMAGE_PREFIXES），
 * 防止非法镜像引用或不受信任镜像在 Docker 宿主机运行。
 * @author ding.shichen
 */
export function validateSandboxImage(
  rawImage: string,
  allowedPrefixesEnv = process.env.CONTROL_PLANE_ALLOWED_SANDBOX_IMAGE_PREFIXES
): string {
  const image = rawImage.trim();
  if (!image || image.length > 255 || image.startsWith("-") || !SANDBOX_IMAGE_REF_RE.test(image)) {
    throw new HttpError(
      400,
      "INVALID_SANDBOX_IMAGE",
      "沙箱镜像格式无效，仅允许合法的容器镜像名称、标签或 sha256 摘要。"
    );
  }
  const prefixes = (allowedPrefixesEnv ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (prefixes.length > 0) {
    const matched = prefixes.some((prefix) => {
      if (image === prefix) return true;
      if (prefix.endsWith("/")) return image.startsWith(prefix);
      return (
        image.startsWith(`${prefix}/`) ||
        image.startsWith(`${prefix}:`) ||
        image.startsWith(`${prefix}@`)
      );
    });
    if (!matched) {
      throw new HttpError(
        400,
        "SANDBOX_IMAGE_NOT_ALLOWED",
        "沙箱镜像不在平台允许的镜像前缀白名单内。"
      );
    }
  }
  return image;
}

interface MemberRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  user_id: string;
  email: string;
  display_name: string;
  platform_role: PlatformRole;
  org_role: OrgRole;
  user_status: UserStatus;
  member_status: UserStatus;
  bot_count?: number | string | null;
  active_bot_count?: number | string | null;
  last_login_at: unknown;
  created_at: unknown;
}

const MEMBER_BOT_COUNT_JOIN_SQL = `LEFT JOIN (
         SELECT owner_user_id,
                COUNT(*)::int AS bot_count,
                COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0)::int AS active_bot_count
         FROM cc_bots
         WHERE org_id = $1
         GROUP BY owner_user_id
       ) bc ON bc.owner_user_id = m.user_id`;

function mapMemberRow(row: MemberRow): OrgMemberSummary {
  return {
    id: row.id,
    orgId: row.org_id,
    userId: row.user_id,
    email: row.email,
    displayName: row.display_name,
    platformRole: row.platform_role,
    orgRole: row.org_role,
    userStatus: row.user_status,
    memberStatus: row.member_status,
    botCount: Number(row.bot_count ?? 0),
    activeBotCount: Number(row.active_bot_count ?? 0),
    lastLoginAt: toNullableIso(row.last_login_at),
    createdAt: toIso(row.created_at)
  };
}

/**
 * 成员被禁用时传递给后置回调的上下文信息。
 * @author ding.shichen
 */
export interface UserDisabledContext {
  orgId: string;
  scope: "global" | "org";
  actor: { userId: string; email: string; sourceIp?: string };
}

export interface UpdateOrganizationInput {
  name?: string;
  defaultPermissionMode?: PermissionMode;
  allowedPermissionModes?: PermissionMode[];
  confirmBypassPermissions?: boolean;
  deniedTools?: string[];
  maxSandboxes?: number;
  maxRunningSandboxes?: number;
  maxRunningSessionSpaces?: number;
  maxRetainedSessionSpaces?: number;
  sessionSpaceRetentionDays?: number;
  sessionSpaceIdleTimeoutMinutes?: number;
  sandboxImage?: string;
  systemInstructionsPrefix?: string;
  botModelId?: string | null;
  botReasoningEffort?: ReasoningEffort | null;
  botRouterModelId?: string | null;
  botRouterReasoningEffort?: ReasoningEffort | null;
  botMaxWorkers?: number;
  autoPermissionClassifierModelId?: string | null;
  defaultImageModelId?: string | null;
  defaultVideoModelId?: string | null;
  maxBrowserSlots?: number;
  browserLeaseIdleTimeoutSec?: number;
  browserTakeoverTimeoutSec?: number;
  mcpPolicy?: McpSecurityPolicy;
}

/**
 * 组织、成员与策略配置服务。
 * @author ding.shichen
 */
export class OrgUserService {
  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly audit: AuditService,
    private readonly authService: AuthService,
    private onUserDisabled?: (userId: string, context: UserDisabledContext) => void | Promise<void>
  ) {}

  setUserDisabledHandler(
    handler: (userId: string, context: UserDisabledContext) => void | Promise<void>
  ): void {
    this.onUserDisabled = handler;
  }

  async getOrganization(orgId: string): Promise<OrganizationSummary> {
    const res = await this.db.query("SELECT * FROM cc_organizations WHERE id = $1", [orgId]);
    const row = res.rows[0];
    if (!row) throw new HttpError(404, "ORG_NOT_FOUND", "Organization not found.");
    return mapOrgRow(row as never);
  }

  async getOrgPolicy(orgId: string): Promise<OrgPolicyConfig> {
    const org = await this.getOrganization(orgId);
    return {
      defaultPermissionMode: org.defaultPermissionMode,
      allowedPermissionModes: org.allowedPermissionModes,
      deniedTools: org.deniedTools ?? [],
      systemInstructionsPrefix: org.systemInstructionsPrefix,
      mcpPolicy: org.mcpPolicy ?? DEFAULT_MCP_SECURITY_POLICY
    };
  }

  async updateOrganization(
    orgId: string,
    patch: UpdateOrganizationInput,
    actor: { userId: string; email: string; sourceIp?: string }
  ): Promise<OrganizationSummary> {
    const current = await this.getOrganization(orgId);
    const normalizedPatchAllowed =
      patch.allowedPermissionModes && patch.allowedPermissionModes.length > 0
        ? normalizeAllowedPermissionModes(patch.allowedPermissionModes)
        : [];
    const nextAllowed =
      normalizedPatchAllowed.length > 0
        ? normalizedPatchAllowed
        : current.allowedPermissionModes;
    let nextDefault =
      patch.defaultPermissionMode !== undefined
        ? normalizePermissionMode(patch.defaultPermissionMode)
        : current.defaultPermissionMode;
    if (!nextAllowed.includes(nextDefault)) {
      nextDefault = nextAllowed[0]!;
    }
    const wasBypassAllowed = current.allowedPermissionModes.includes("bypass_permissions");
    const willBypassBeAllowed = nextAllowed.includes("bypass_permissions");
    const enablingBypassPermissions =
      (!wasBypassAllowed && willBypassBeAllowed) ||
      (current.defaultPermissionMode !== "bypass_permissions" &&
        nextDefault === "bypass_permissions" &&
        !wasBypassAllowed);

    if (enablingBypassPermissions && patch.confirmBypassPermissions !== true) {
      await this.audit.record({
        orgId,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        action: "org.update",
        targetType: "organization",
        targetId: orgId,
        sourceIp: actor.sourceIp,
        result: "denied",
        detail: {
          reason: "bypass_permissions_confirmation_required",
          orgName: current.name,
          previousDefaultPermissionMode: current.defaultPermissionMode,
          previousAllowedPermissionModes: current.allowedPermissionModes,
          defaultPermissionMode: nextDefault,
          allowedPermissionModes: nextAllowed,
          bypassPermissionsConfirmed: false,
          confirmationResult: "rejected"
        }
      });
      throw new HttpError(
        400,
        "BYPASS_PERMISSIONS_CONFIRMATION_REQUIRED",
        "启用「跳过权限」模式前必须完成组织范围与工具执行风险确认。"
      );
    }
    const nextDeniedTools =
      patch.deniedTools !== undefined
        ? normalizeToolRulePatternList(patch.deniedTools)
        : (current.deniedTools ?? []);

    const nextName = patch.name?.trim() || current.name;
    const nextMaxRetainedSpaces =
      patch.maxRetainedSessionSpaces ??
      patch.maxSandboxes ??
      current.maxRetainedSessionSpaces;
    const nextMaxRunningSpaces = Math.min(
      patch.maxRunningSessionSpaces ??
        patch.maxRunningSandboxes ??
        current.maxRunningSessionSpaces,
      nextMaxRetainedSpaces
    );
    const nextRetentionDays =
      patch.sessionSpaceRetentionDays ?? current.sessionSpaceRetentionDays;
    const nextIdleTimeoutMinutes = Math.min(
      10080,
      Math.max(
        5,
        Math.trunc(
          patch.sessionSpaceIdleTimeoutMinutes ?? current.sessionSpaceIdleTimeoutMinutes ?? 30
        )
      )
    );
    const nextMaxSandboxes = nextMaxRetainedSpaces;
    const nextMaxRunning = nextMaxRunningSpaces;
    const nextImage =
      patch.sandboxImage !== undefined ? validateSandboxImage(patch.sandboxImage) : current.sandboxImage;
    const nextPrefix =
      patch.systemInstructionsPrefix !== undefined
        ? patch.systemInstructionsPrefix
        : current.systemInstructionsPrefix;
    const nextMcpPolicy = patch.mcpPolicy
      ? McpSecurityPolicySchema.parse(patch.mcpPolicy)
      : (current.mcpPolicy ?? DEFAULT_MCP_SECURITY_POLICY);

    let nextBotModelId: string | null = current.botModelId ?? null;
    if (patch.botModelId !== undefined) {
      const candidateId = typeof patch.botModelId === "string" ? patch.botModelId.trim() : "";
      if (!candidateId) {
        nextBotModelId = null;
      } else {
        const modelCheck = await this.db.query<{
          id: string;
          enabled: boolean;
          provider_enabled: boolean;
        }>(
          `SELECT m.id, m.enabled, p.enabled AS provider_enabled
           FROM cc_models m
           JOIN cc_providers p ON p.id = m.provider_id
           WHERE m.id = $1 AND m.org_id = $2 AND m.scope = 'org'`,
          [candidateId, orgId]
        );
        const foundModel = modelCheck.rows[0];
        if (!foundModel || !foundModel.enabled || !foundModel.provider_enabled) {
          throw new HttpError(400, "INVALID_BOT_MODEL", "所选 Bot 运行模型不存在或未启用。");
        }
        nextBotModelId = foundModel.id;
      }
    }

    let nextBotReasoningEffort: ReasoningEffort | null = current.botReasoningEffort ?? null;
    if (patch.botReasoningEffort !== undefined) {
      nextBotReasoningEffort = patch.botReasoningEffort ?? null;
    }

    let nextBotRouterModelId: string | null = current.botRouterModelId ?? null;
    if (patch.botRouterModelId !== undefined) {
      const candidateId =
        typeof patch.botRouterModelId === "string" ? patch.botRouterModelId.trim() : "";
      if (!candidateId) {
        nextBotRouterModelId = null;
      } else {
        const modelCheck = await this.db.query<{
          id: string;
          enabled: boolean;
          provider_enabled: boolean;
        }>(
          `SELECT m.id, m.enabled, p.enabled AS provider_enabled
           FROM cc_models m
           JOIN cc_providers p ON p.id = m.provider_id
           WHERE m.id = $1 AND m.org_id = $2 AND m.scope = 'org'`,
          [candidateId, orgId]
        );
        const foundModel = modelCheck.rows[0];
        if (!foundModel || !foundModel.enabled || !foundModel.provider_enabled) {
          throw new HttpError(400, "INVALID_BOT_MODEL", "所选 Router 模型不存在或未启用。");
        }
        nextBotRouterModelId = foundModel.id;
      }
    }

    let nextBotRouterReasoningEffort: ReasoningEffort | null =
      current.botRouterReasoningEffort ?? null;
    if (patch.botRouterReasoningEffort !== undefined) {
      nextBotRouterReasoningEffort = patch.botRouterReasoningEffort ?? null;
    }

    const nextBotMaxWorkers =
      patch.botMaxWorkers !== undefined
        ? Math.min(16, Math.max(1, Math.trunc(patch.botMaxWorkers)))
        : (current.botMaxWorkers ?? 3);

    const mediaSupportedProviders = new Set<LlmProviderId>([
      "google-genai",
      "openai",
      "openai-responses"
    ]);
    const parseOutputModalitiesJson = (raw: unknown): unknown[] | null => {
      if (Array.isArray(raw)) return raw;
      if (typeof raw === "string" && raw.trim()) {
        try {
          const parsed = JSON.parse(raw);
          return Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
      return null;
    };

    const resolveOrgModelForRole = async (
      candidateRaw: string | null,
      role: "auto_classifier" | "default_image" | "default_video"
    ): Promise<string | null> => {
      const candidateId = typeof candidateRaw === "string" ? candidateRaw.trim() : "";
      if (!candidateId) return null;
      const modelCheck = await this.db.query<{
        id: string;
        enabled: boolean;
        provider_enabled: boolean;
        provider_type: LlmProviderId;
        output_modalities: unknown;
        supports_image_generation: boolean;
        supports_video_generation: boolean;
      }>(
        `SELECT m.id,
                m.enabled,
                p.enabled AS provider_enabled,
                p.type AS provider_type,
                m.output_modalities,
                m.supports_image_generation,
                m.supports_video_generation
         FROM cc_models m
         JOIN cc_providers p ON p.id = m.provider_id
         WHERE m.id = $1 AND m.org_id = $2 AND m.scope = 'org'`,
        [candidateId, orgId]
      );
      const found = modelCheck.rows[0];
      if (!found || !found.enabled || !found.provider_enabled) {
        if (role === "auto_classifier") {
          throw new HttpError(
            400,
            "INVALID_AUTO_CLASSIFIER_MODEL",
            "所选自动模式判定模型不存在或未启用。"
          );
        }
        if (role === "default_image") {
          throw new HttpError(
            400,
            "INVALID_DEFAULT_IMAGE_MODEL",
            "所选默认生图模型不存在或未启用。"
          );
        }
        throw new HttpError(
          400,
          "INVALID_DEFAULT_VIDEO_MODEL",
          "所选默认生视频模型不存在或未启用。"
        );
      }

      if (role === "default_image") {
        const outputModalities = resolveModelOutputModalities({
          outputModalities: parseOutputModalitiesJson(found.output_modalities),
          supportsImageGeneration: found.supports_image_generation,
          supportsVideoGeneration: found.supports_video_generation
        });
        if (!outputModalities.includes("image")) {
          throw new HttpError(
            400,
            "INVALID_DEFAULT_IMAGE_MODEL",
            "所选模型未开启图片输出能力，无法设为默认生图模型。"
          );
        }
        if (!mediaSupportedProviders.has(found.provider_type)) {
          throw new HttpError(
            400,
            "INVALID_DEFAULT_IMAGE_MODEL",
            "当前仅支持 Google Gemini 或 OpenAI 协议模型作为默认生图模型。"
          );
        }
      }

      if (role === "default_video") {
        const outputModalities = resolveModelOutputModalities({
          outputModalities: parseOutputModalitiesJson(found.output_modalities),
          supportsImageGeneration: found.supports_image_generation,
          supportsVideoGeneration: found.supports_video_generation
        });
        if (!outputModalities.includes("video")) {
          throw new HttpError(
            400,
            "INVALID_DEFAULT_VIDEO_MODEL",
            "所选模型未开启视频输出能力，无法设为默认生视频模型。"
          );
        }
        if (!mediaSupportedProviders.has(found.provider_type)) {
          throw new HttpError(
            400,
            "INVALID_DEFAULT_VIDEO_MODEL",
            "当前仅支持 Google Gemini 或 OpenAI 协议模型作为默认生视频模型。"
          );
        }
      }

      return found.id;
    };

    const nextAutoPermissionClassifierModelId: string | null =
      patch.autoPermissionClassifierModelId !== undefined
        ? await resolveOrgModelForRole(patch.autoPermissionClassifierModelId, "auto_classifier")
        : (current.autoPermissionClassifierModelId ?? null);

    const nextDefaultImageModelId: string | null =
      patch.defaultImageModelId !== undefined
        ? await resolveOrgModelForRole(patch.defaultImageModelId, "default_image")
        : (current.defaultImageModelId ?? null);

    const nextDefaultVideoModelId: string | null =
      patch.defaultVideoModelId !== undefined
        ? await resolveOrgModelForRole(patch.defaultVideoModelId, "default_video")
        : (current.defaultVideoModelId ?? null);

    const nextMaxBrowserSlots =
      patch.maxBrowserSlots !== undefined
        ? Math.min(100, Math.max(0, Math.trunc(patch.maxBrowserSlots)))
        : (current.maxBrowserSlots ?? 5);

    const nextBrowserLeaseIdleTimeoutSec =
      patch.browserLeaseIdleTimeoutSec !== undefined
        ? Math.min(3600, Math.max(30, Math.trunc(patch.browserLeaseIdleTimeoutSec)))
        : (current.browserLeaseIdleTimeoutSec ?? 300);

    const nextBrowserTakeoverTimeoutSec =
      patch.browserTakeoverTimeoutSec !== undefined
        ? Math.min(3600, Math.max(60, Math.trunc(patch.browserTakeoverTimeoutSec)))
        : (current.browserTakeoverTimeoutSec ?? 600);

    const res = await this.db.query(
      `UPDATE cc_organizations
       SET name = $1,
           default_permission_mode = $2,
           allowed_permission_modes = $3::text[],
           denied_tools = $4::text[],
           max_sandboxes = $5,
           max_running_sandboxes = $6,
           max_running_session_spaces = $7,
           max_retained_session_spaces = $8,
           session_space_retention_days = $9,
           session_space_idle_timeout_minutes = $10,
           sandbox_image = $11,
           system_instructions_prefix = $12,
           mcp_policy_json = $13::jsonb,
           bot_model_id = $14,
           bot_reasoning_effort = $15,
           bot_router_model_id = $16,
           bot_router_reasoning_effort = $17,
           bot_max_workers = $18,
           auto_permission_classifier_model_id = $19,
           default_image_model_id = $20,
           default_video_model_id = $21,
           max_browser_slots = $22,
           browser_lease_idle_timeout_sec = $23,
           browser_takeover_timeout_sec = $24,
           updated_at = NOW()
       WHERE id = $25
       RETURNING *`,
      [
        nextName,
        nextDefault,
        nextAllowed,
        nextDeniedTools,
        nextMaxSandboxes,
        nextMaxRunning,
        nextMaxRunningSpaces,
        nextMaxRetainedSpaces,
        nextRetentionDays,
        nextIdleTimeoutMinutes,
        nextImage,
        nextPrefix,
        JSON.stringify(nextMcpPolicy),
        nextBotModelId,
        nextBotReasoningEffort,
        nextBotRouterModelId,
        nextBotRouterReasoningEffort,
        nextBotMaxWorkers,
        nextAutoPermissionClassifierModelId,
        nextDefaultImageModelId,
        nextDefaultVideoModelId,
        nextMaxBrowserSlots,
        nextBrowserLeaseIdleTimeoutSec,
        nextBrowserTakeoverTimeoutSec,
        orgId
      ]
    );
    const updated = mapOrgRow(res.rows[0] as never);

    const confirmationResult = enablingBypassPermissions ? "confirmed" : "not_required";
    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "org.update",
      targetType: "organization",
      targetId: orgId,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: {
        ...(patch as unknown as Record<string, unknown>),
        orgName: updated.name,
        previousDefaultPermissionMode: current.defaultPermissionMode,
        previousAllowedPermissionModes: current.allowedPermissionModes,
        defaultPermissionMode: updated.defaultPermissionMode,
        allowedPermissionModes: updated.allowedPermissionModes,
        bypassPermissionsConfirmed: enablingBypassPermissions ? true : false,
        confirmationResult
      }
    });
    return updated;
  }

  async listMembers(orgId: string): Promise<OrgMemberSummary[]> {
    const res = await this.db.query<MemberRow>(
      `SELECT m.id, m.org_id, m.user_id, u.email, u.display_name,
              u.platform_role, m.role AS org_role,
              u.status AS user_status, m.status AS member_status,
              COALESCE(bc.bot_count, 0)::int AS bot_count,
              COALESCE(bc.active_bot_count, 0)::int AS active_bot_count,
              u.last_login_at, m.created_at
       FROM cc_org_memberships m
       JOIN cc_users u ON u.id = m.user_id
       ${MEMBER_BOT_COUNT_JOIN_SQL}
       WHERE m.org_id = $1
       ORDER BY m.created_at DESC, m.id DESC`,
      [orgId]
    );
    return res.rows.map(mapMemberRow);
  }

  /**
   * 校验用户是否属于指定组织成员（轻量单行查询，避免拉取全量成员列表）。
   * @author ding.shichen
   */
  async hasMember(orgId: string, userId: string): Promise<boolean> {
    const res = await this.db.query<{ ok: number }>(
      "SELECT 1 AS ok FROM cc_org_memberships WHERE org_id = $1 AND user_id = $2 LIMIT 1",
      [orgId, userId]
    );
    return res.rows.length > 0;
  }

  /**
   * 查询指定组织成员的平台角色；若该用户不属于目标组织则返回 null。
   * @author ding.shichen
   */
  async getMemberPlatformRole(orgId: string, userId: string): Promise<PlatformRole | null> {
    const res = await this.db.query<{ platform_role: PlatformRole }>(
      `SELECT u.platform_role
       FROM cc_org_memberships m
       JOIN cc_users u ON u.id = m.user_id
       WHERE m.org_id = $1 AND m.user_id = $2
       LIMIT 1`,
      [orgId, userId]
    );
    return res.rows[0]?.platform_role ?? null;
  }

  /**
   * 服务端分页检索组织成员列表（默认按创建时间从新到旧排序，支持邮箱/名称模糊搜索与角色/状态过滤）。
   * @author ding.shichen
   */
  async listMembersPaginated(
    orgId: string,
    query: {
      query?: string;
      role?: OrgRole;
      status?: UserStatus;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<{ items: OrgMemberSummary[]; total: number }> {
    const clauses = ["m.org_id = $1"];
    const params: unknown[] = [orgId];

    if (query.query?.trim()) {
      params.push(`%${escapeSqlLikePattern(query.query.trim())}%`);
      const p = `$${params.length}`;
      clauses.push(`(u.email ILIKE ${p} ESCAPE '\\' OR u.display_name ILIKE ${p} ESCAPE '\\')`);
    }
    if (query.role) {
      params.push(query.role);
      clauses.push(`m.role = $${params.length}`);
    }
    if (query.status) {
      params.push(query.status);
      clauses.push(`u.status = $${params.length}`);
    }

    const whereSql = `WHERE ${clauses.join(" AND ")}`;
    const countRes = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM cc_org_memberships m
       JOIN cc_users u ON u.id = m.user_id
       ${whereSql}`,
      params
    );
    const total = Number(countRes.rows[0]?.cnt ?? 0);

    const { limit, offset } = parsePaginationParams(
      { limit: query.limit, offset: query.offset },
      { limit: 20, maxLimit: 100 }
    );
    params.push(limit, offset);

    const res = await this.db.query<MemberRow>(
      `SELECT m.id, m.org_id, m.user_id, u.email, u.display_name,
              u.platform_role, m.role AS org_role,
              u.status AS user_status, m.status AS member_status,
              COALESCE(bc.bot_count, 0)::int AS bot_count,
              COALESCE(bc.active_bot_count, 0)::int AS active_bot_count,
              u.last_login_at, m.created_at
       FROM cc_org_memberships m
       JOIN cc_users u ON u.id = m.user_id
       ${MEMBER_BOT_COUNT_JOIN_SQL}
       ${whereSql}
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    return {
      items: res.rows.map(mapMemberRow),
      total
    };
  }

  /**
   * 面向同组织已认证成员返回活跃成员轻量名单（含 userId、displayName 与可选个人头像，供云端建群与拉成员使用）。
   * @author ding.shichen
   */
  async listDirectoryMembers(orgId: string): Promise<OrgDirectoryMember[]> {
    const res = await this.db.query<{
      user_id: string;
      display_name: string;
      avatar_kind: string | null;
      avatar_preset_id: string | null;
      avatar_color: string | null;
      avatar_asset_id: string | null;
    }>(
      `SELECT m.user_id, u.display_name,
              u.avatar_kind, u.avatar_preset_id, u.avatar_color, u.avatar_asset_id
       FROM cc_org_memberships m
       JOIN cc_users u ON u.id = m.user_id
       WHERE m.org_id = $1
         AND m.status = 'active'
         AND u.status = 'active'
       ORDER BY m.created_at ASC, m.user_id ASC`,
      [orgId]
    );
    return res.rows.map((r) => {
      const avatar = mapUserAvatar(r);
      return {
        userId: r.user_id,
        displayName: r.display_name || r.user_id,
        ...(avatar ? { avatar } : {})
      };
    });
  }

  /**
   * 面向同组织已认证成员返回服务端分页的活跃成员轻量目录（供云端通讯录检索与翻页使用，不暴露邮箱、角色或状态）。
   * @author ding.shichen
   */
  async listDirectoryMembersPaginated(
    orgId: string,
    query: {
      query?: string;
      excludeUserId?: string;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<{ items: OrgDirectoryMember[]; total: number }> {
    const clauses = [
      "m.org_id = $1",
      "m.status = 'active'",
      "u.status = 'active'"
    ];
    const params: unknown[] = [orgId];

    if (query.excludeUserId?.trim()) {
      params.push(query.excludeUserId.trim());
      clauses.push(`m.user_id <> $${params.length}`);
    }
    if (query.query?.trim()) {
      params.push(`%${escapeSqlLikePattern(query.query.trim())}%`);
      clauses.push(`u.display_name ILIKE $${params.length} ESCAPE '\\'`);
    }

    const whereSql = `WHERE ${clauses.join(" AND ")}`;
    const countRes = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM cc_org_memberships m
       JOIN cc_users u ON u.id = m.user_id
       ${whereSql}`,
      params
    );
    const total = Number(countRes.rows[0]?.cnt ?? 0);

    const { limit, offset } = parsePaginationParams(
      { limit: query.limit, offset: query.offset },
      { limit: 30, maxLimit: 100 }
    );
    params.push(limit, offset);

    const res = await this.db.query<{
      user_id: string;
      display_name: string;
      avatar_kind: string | null;
      avatar_preset_id: string | null;
      avatar_color: string | null;
      avatar_asset_id: string | null;
    }>(
      `SELECT m.user_id, u.display_name,
              u.avatar_kind, u.avatar_preset_id, u.avatar_color, u.avatar_asset_id
       FROM cc_org_memberships m
       JOIN cc_users u ON u.id = m.user_id
       ${whereSql}
       ORDER BY m.created_at ASC, m.user_id ASC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    return {
      items: res.rows.map((r) => {
        const avatar = mapUserAvatar(r);
        return {
          userId: r.user_id,
          displayName: r.display_name || r.user_id,
          ...(avatar ? { avatar } : {})
        };
      }),
      total
    };
  }

  async createUser(
    orgId: string,
    input: CreateOrgUserInput,
    actor: { userId: string; email: string; platformRole: PlatformRole; sourceIp?: string }
  ): Promise<OrgMemberSummary> {
    const normalizedEmail = input.email.trim().toLowerCase();
    const passwordHash = await hashPassword(input.password);
    const targetPlatformRole: PlatformRole =
      actor.platformRole === "platform_admin" && input.platformRole
        ? input.platformRole
        : "user";

    const member = await this.db.transaction(async (tx) => {
      const existingUserRes = await tx.query<{ id: string }>(
        "SELECT id FROM cc_users WHERE email = $1",
        [normalizedEmail]
      );
      if (existingUserRes.rows[0]) {
        throw new HttpError(409, "EMAIL_EXISTS", `User with email ${normalizedEmail} already exists.`);
      }

      const userId = newId("usr");
      const memId = newId("mem");
      const idpId = newId("idp");

      await tx.query(
        `INSERT INTO cc_users (id, email, display_name, password_hash, platform_role, status)
         VALUES ($1, $2, $3, $4, $5, 'active')`,
        [userId, normalizedEmail, input.displayName.trim(), passwordHash, targetPlatformRole]
      );
      await tx.query(
        `INSERT INTO cc_auth_identities (id, user_id, provider_type, issuer, subject)
         VALUES ($1, $2, 'password', 'local', $3)`,
        [idpId, userId, normalizedEmail]
      );
      await tx.query(
        `INSERT INTO cc_org_memberships (id, org_id, user_id, role, status)
         VALUES ($1, $2, $3, $4, 'active')`,
        [memId, orgId, userId, input.orgRole]
      );

      await this.audit.record(
        {
          orgId,
          actorUserId: actor.userId,
          actorEmail: actor.email,
          action: "user.create",
          targetType: "user",
          targetId: userId,
          sourceIp: actor.sourceIp,
          result: "success",
          detail: { email: normalizedEmail, orgRole: input.orgRole }
        },
        tx
      );

      const res = await tx.query<MemberRow>(
        `SELECT m.id, m.org_id, m.user_id, u.email, u.display_name,
                u.platform_role, m.role AS org_role,
                u.status AS user_status, m.status AS member_status,
                u.last_login_at, m.created_at
         FROM cc_org_memberships m
         JOIN cc_users u ON u.id = m.user_id
         WHERE m.id = $1`,
        [memId]
      );
      return mapMemberRow(res.rows[0]!);
    });

    return member;
  }

  async updateMember(
    orgId: string,
    targetUserId: string,
    patch: UpdateOrgMemberInput,
    actor: { userId: string; email: string; platformRole?: PlatformRole; sourceIp?: string }
  ): Promise<OrgMemberSummary> {
    let wasDisabled = false;
    let disableScope: "global" | "org" = "global";
    let passwordWasReset = false;
    const actorIsPlatformAdmin = actor.platformRole === "platform_admin";
    let deniedAudit: {
      reason: string;
      statusCode: number;
      code: string;
      message: string;
    } | null = null;

    const updated = await this.db.transaction(async (tx) => {
      const currentRes = await tx.query<MemberRow>(
        `SELECT m.id, m.org_id, m.user_id, u.email, u.display_name,
                u.platform_role, m.role AS org_role,
                u.status AS user_status, m.status AS member_status,
                u.last_login_at, m.created_at
         FROM cc_org_memberships m
         JOIN cc_users u ON u.id = m.user_id
         WHERE m.org_id = $1 AND m.user_id = $2`,
        [orgId, targetUserId]
      );
      const current = currentRes.rows[0];
      if (!current) {
        throw new HttpError(404, "MEMBER_NOT_FOUND", "组织成员不存在。");
      }

      // 防纵向提权：普通组织管理员禁止修改平台管理员的密码、状态、角色或停用其成员资格
      if (current.platform_role === "platform_admin" && !actorIsPlatformAdmin) {
        deniedAudit = {
          reason: "platform_admin_target_protected",
          statusCode: 403,
          code: "PLATFORM_ADMIN_PROTECTED",
          message: "仅平台管理员可修改平台管理员账号信息、密码或组织权限。"
        };
        return null;
      }

      // 防自锁：不允许操作者停用或调整当前自身账号的组织角色
      const isSelf = targetUserId === actor.userId;
      if (
        isSelf &&
        (patch.status === "disabled" ||
          (patch.orgRole !== undefined && patch.orgRole !== current.org_role))
      ) {
        throw new HttpError(
          400,
          "SELF_LOCKOUT_FORBIDDEN",
          "不允许停用或调整当前登录账号的组织角色。"
        );
      }

      // 保护：不允许停用或降级组织内最后一个活跃管理员
      const leavingAdmin =
        current.org_role === "org_admin" &&
        ((patch.orgRole && patch.orgRole !== "org_admin") || patch.status === "disabled");
      if (leavingAdmin) {
        const adminsRes = await tx.query<{ cnt: string | number }>(
          `SELECT COUNT(*)::int AS cnt
           FROM cc_org_memberships m
           JOIN cc_users u ON u.id = m.user_id
           WHERE m.org_id = $1 AND m.role = 'org_admin' AND m.status = 'active' AND u.status = 'active' AND m.user_id <> $2`,
          [orgId, targetUserId]
        );
        if (Number(adminsRes.rows[0]?.cnt ?? 0) === 0) {
          throw new HttpError(
            400,
            "LAST_ORG_ADMIN",
            "不允许停用或降级组织内最后一个活跃管理员。"
          );
        }
      }

      // 多组织隔离：非平台管理员不得对归属其他组织的成员执行全局账号级操作（重置全局密码、全局停用、修改全局显示名）
      const otherOrgsRes = await tx.query<{ cnt: string | number }>(
        "SELECT COUNT(*)::int AS cnt FROM cc_org_memberships WHERE user_id = $1 AND org_id <> $2",
        [targetUserId, orgId]
      );
      const belongsToOtherOrgs = Number(otherOrgsRes.rows[0]?.cnt ?? 0) > 0;
      const orgScopedOnly = !actorIsPlatformAdmin && belongsToOtherOrgs;

      if (orgScopedOnly) {
        if (patch.resetPassword) {
          deniedAudit = {
            reason: "cross_org_user_password_reset_forbidden",
            statusCode: 403,
            code: "CROSS_ORG_USER_PROTECTED",
            message: "该成员同时归属其他组织，仅平台管理员可重置其全局登录密码。"
          };
          return null;
        }
        if (patch.displayName !== undefined && patch.displayName.trim() !== current.display_name) {
          deniedAudit = {
            reason: "cross_org_user_profile_update_forbidden",
            statusCode: 403,
            code: "CROSS_ORG_USER_PROTECTED",
            message: "该成员同时归属其他组织，仅平台管理员可修改其全局显示名称。"
          };
          return null;
        }
      }

      if (
        !orgScopedOnly &&
        (patch.displayName !== undefined || patch.status !== undefined || patch.resetPassword)
      ) {
        const sets: string[] = ["updated_at = NOW()"];
        const params: unknown[] = [];
        if (patch.displayName !== undefined) {
          params.push(patch.displayName.trim());
          sets.push(`display_name = $${params.length}`);
        }
        if (patch.status !== undefined) {
          params.push(patch.status);
          sets.push(`status = $${params.length}`);
          if (patch.status === "disabled") {
            wasDisabled = true;
            disableScope = "global";
          }
        }
        if (patch.resetPassword) {
          const hashed = await hashPassword(patch.resetPassword);
          params.push(hashed);
          sets.push(`password_hash = $${params.length}`);
          passwordWasReset = true;
        }
        params.push(targetUserId);
        await tx.query(`UPDATE cc_users SET ${sets.join(", ")} WHERE id = $${params.length}`, params);
      } else if (orgScopedOnly && patch.status === "disabled") {
        wasDisabled = true;
        disableScope = "org";
      }

      if (patch.orgRole !== undefined || patch.status !== undefined) {
        const mSets: string[] = ["updated_at = NOW()"];
        const mParams: unknown[] = [];
        if (patch.orgRole !== undefined) {
          mParams.push(patch.orgRole);
          mSets.push(`role = $${mParams.length}`);
        }
        if (patch.status !== undefined) {
          mParams.push(patch.status);
          mSets.push(`status = $${mParams.length}`);
        }
        mParams.push(orgId, targetUserId);
        await tx.query(
          `UPDATE cc_org_memberships SET ${mSets.join(", ")} WHERE org_id = $${mParams.length - 1} AND user_id = $${mParams.length}`,
          mParams
        );
      }

      if (wasDisabled || passwordWasReset) {
        if (disableScope === "org" && !passwordWasReset) {
          await this.authService.revokeUserSessionsForOrg(
            targetUserId,
            orgId,
            { userId: actor.userId, email: actor.email, orgId, sourceIp: actor.sourceIp },
            tx
          );
        } else {
          await this.authService.revokeAllUserSessions(
            targetUserId,
            { userId: actor.userId, email: actor.email, orgId, sourceIp: actor.sourceIp },
            tx
          );
        }
      }

      await this.audit.record(
        {
          orgId,
          actorUserId: actor.userId,
          actorEmail: actor.email,
          action: "user.update",
          targetType: "user",
          targetId: targetUserId,
          sourceIp: actor.sourceIp,
          result: "success",
          detail: {
            orgRole: patch.orgRole,
            status: patch.status,
            passwordReset: Boolean(patch.resetPassword),
            scope: orgScopedOnly ? "org" : "global"
          }
        },
        tx
      );

      return this.queryMemberSummary(tx, orgId, targetUserId);
    });

    if (deniedAudit) {
      const denied = deniedAudit as {
        reason: string;
        statusCode: number;
        code: string;
        message: string;
      };
      await this.audit.record({
        orgId,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        action: "user.update",
        targetType: "user",
        targetId: targetUserId,
        sourceIp: actor.sourceIp,
        result: "denied",
        detail: {
          reason: denied.reason,
          orgRole: patch.orgRole,
          status: patch.status,
          passwordReset: Boolean(patch.resetPassword)
        }
      });
      throw new HttpError(denied.statusCode, denied.code, denied.message);
    }

    if (wasDisabled) {
      await this.onUserDisabled?.(targetUserId, { orgId, scope: disableScope, actor });
      return this.queryMemberSummary(this.db, orgId, targetUserId);
    }
    return updated!;
  }

  private async queryMemberSummary(
    db: { query: ControlPlaneDatabase["query"] },
    orgId: string,
    userId: string
  ): Promise<OrgMemberSummary> {
    const res = await db.query<MemberRow>(
      `SELECT m.id, m.org_id, m.user_id, u.email, u.display_name,
              u.platform_role, m.role AS org_role,
              u.status AS user_status, m.status AS member_status,
              COALESCE(bc.bot_count, 0)::int AS bot_count,
              COALESCE(bc.active_bot_count, 0)::int AS active_bot_count,
              u.last_login_at, m.created_at
       FROM cc_org_memberships m
       JOIN cc_users u ON u.id = m.user_id
       ${MEMBER_BOT_COUNT_JOIN_SQL}
       WHERE m.org_id = $1 AND m.user_id = $2`,
      [orgId, userId]
    );
    return mapMemberRow(res.rows[0]!);
  }
}
