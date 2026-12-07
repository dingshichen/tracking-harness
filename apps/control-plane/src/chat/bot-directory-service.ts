import crypto from "node:crypto";
import {
  DEFAULT_BOT_AVATAR,
  type AdminBotHealthIssue,
  type AdminBotProfile,
  type AdminBotStatus,
  type AdminBotSummary,
  type BotAvatar,
  type BotAvatarInput,
  type BotAvatarUploadResponse,
  type BotDetail,
  type BotShareScope,
  type BotSummary,
  type SessionSummary
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase, PgQueryable } from "../db/client.js";
import { escapeSqlLikePattern, parsePaginationParams } from "../db/pagination.js";
import { HttpError, newId, toIso, toNullableIso } from "../errors.js";
import type { ISandboxLifecycleManager } from "../sandbox-manager.js";
import type { AuditService } from "../services/audit-service.js";
import type { ChatEventStore } from "./chat-event-store.js";
import {
  BOT_AVATAR_COLOR_SET,
  BOT_AVATAR_DECLARED_MIMES,
  BOT_AVATAR_ID_RE,
  BOT_AVATAR_MAX_BYTES,
  BOT_AVATAR_PRESET_SET,
  buildBotAvatarUrl,
  detectBotAvatarMime,
  isBotDisabled,
  mapBotAvatar,
  mapBotDetail,
  mapBotSummary,
  type BotAvatarRow,
  type BotRow,
  type ChatSessionRow
} from "./types.js";

/**
 * 云端 Bot 目录、头像、分享权限、组织级管理员治理与全局长期记忆管理服务。
 * 修复原有表名错误（cc_user_cloud_preferences）与并发重复创建私聊会话竞态。
 * @author ding.shichen
 */
export interface BotDirectoryHooks {
  onBotDisabled?: (botId: string, dmSessionIds: string[], routineIds: string[]) => Promise<void> | void;
  onBotDeleted?: (botId: string, dmSessionIds: string[], routineIds: string[]) => Promise<void> | void;
  onSessionsRevoked?: (sessionIds: string[], userIds: string[]) => void;
}

export class BotDirectoryService {
  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly sandboxManager: ISandboxLifecycleManager,
    private readonly audit: AuditService,
    private readonly eventStore: ChatEventStore,
    private readonly hooks?: BotDirectoryHooks
  ) {}

  async getBotRow(botId: string): Promise<BotRow | null> {
    const res = await this.db.query<BotRow>("SELECT * FROM cc_bots WHERE id = $1 LIMIT 1", [botId]);
    return res.rows[0] ?? null;
  }

  async canUserAccessBot(bot: BotRow, userId: string): Promise<boolean> {
    if (bot.owner_user_id === userId) return true;
    const scope: BotShareScope = bot.share_scope ?? "private";
    if (scope === "org") return true;
    if (scope === "users") {
      const res = await this.db.query<{ user_id: string }>(
        "SELECT user_id FROM cc_bot_shares WHERE bot_id = $1 AND user_id = $2 LIMIT 1",
        [bot.id, userId]
      );
      return Boolean(res.rows[0]);
    }
    return false;
  }

  async listBotSharedUserIds(botId: string): Promise<string[]> {
    const res = await this.db.query<{ user_id: string }>(
      "SELECT user_id FROM cc_bot_shares WHERE bot_id = $1 ORDER BY created_at ASC",
      [botId]
    );
    return res.rows.map((r) => r.user_id);
  }

  /**
   * 原子幂等确保用户在指定 Bot 下拥有唯一私聊会话（利用 uq_cc_cloud_sessions_bot_dm 唯一索引消除并发重复创建）。
   */
  async ensureUserBotDmSession(orgId: string, userId: string, bot: BotRow): Promise<string> {
    if (bot.owner_user_id === userId) {
      return bot.dm_session_id;
    }
    const existing = await this.db.query<{ id: string }>(
      `SELECT id FROM cc_cloud_sessions
       WHERE org_id = $1 AND kind = 'bot_dm' AND bot_id = $2 AND owner_user_id = $3
       LIMIT 1`,
      [orgId, bot.id, userId]
    );
    if (existing.rows[0]) {
      return existing.rows[0].id;
    }

    const candidateId = newId("sess");
    return this.db.transaction(async (tx) => {
      const ins = await tx.query<{ id: string }>(
        `INSERT INTO cc_cloud_sessions (
           id, org_id, owner_user_id, title, kind, bot_id, session_status, space_status
         ) VALUES ($1, $2, $3, $4, 'bot_dm', $5, 'idle', 'stopped')
         ON CONFLICT (bot_id, owner_user_id) WHERE kind = 'bot_dm' DO NOTHING
         RETURNING id`,
        [candidateId, orgId, userId, bot.name, bot.id]
      );
      const dmId =
        ins.rows[0]?.id ??
        (
          await tx.query<{ id: string }>(
            `SELECT id FROM cc_cloud_sessions
             WHERE bot_id = $1 AND owner_user_id = $2 AND kind = 'bot_dm'
             LIMIT 1`,
            [bot.id, userId]
          )
        ).rows[0]!.id;

      await tx.query(
        `INSERT INTO cc_session_participants (session_id, participant_type, participant_id, added_by_user_id)
         VALUES ($1, 'user', $2, $2), ($1, 'bot', $3, $2)
         ON CONFLICT DO NOTHING`,
        [dmId, userId, bot.id]
      );
      return dmId;
    });
  }

  async listBots(orgId: string, userId: string): Promise<BotSummary[]> {
    const res = await this.db.query<BotRow>(
      `SELECT b.*
       FROM cc_bots b
       WHERE b.org_id = $1
         AND b.status = 'active'
         AND (
           b.owner_user_id = $2
           OR b.share_scope = 'org'
           OR (
             b.share_scope = 'users'
             AND EXISTS (
               SELECT 1 FROM cc_bot_shares s
               WHERE s.bot_id = b.id AND s.user_id = $2
             )
           )
         )
       ORDER BY (b.owner_user_id = $2) DESC, b.created_at ASC`,
      [orgId, userId]
    );
    if (res.rows.length === 0) return [];

    // 批量查询已有私聊会话与分享名单，避免 N+1 查询
    const botIds = res.rows.map((r) => r.id);
    const [dmRes, shareRes] = await Promise.all([
      this.db.query<{ bot_id: string; id: string }>(
        `SELECT bot_id, id FROM cc_cloud_sessions
         WHERE org_id = $1 AND kind = 'bot_dm' AND owner_user_id = $2 AND bot_id = ANY($3::text[])`,
        [orgId, userId, botIds]
      ),
      this.db.query<{ bot_id: string; user_id: string }>(
        `SELECT bot_id, user_id FROM cc_bot_shares WHERE bot_id = ANY($1::text[]) ORDER BY created_at ASC`,
        [botIds]
      )
    ]);
    const dmMap = new Map(dmRes.rows.map((r) => [r.bot_id, r.id]));
    const sharesMap = new Map<string, string[]>();
    for (const s of shareRes.rows) {
      const list = sharesMap.get(s.bot_id) ?? [];
      list.push(s.user_id);
      sharesMap.set(s.bot_id, list);
    }

    const out: BotSummary[] = [];
    for (const row of res.rows) {
      const dmId =
        row.owner_user_id === userId
          ? row.dm_session_id
          : dmMap.get(row.id) ?? (await this.ensureUserBotDmSession(orgId, userId, row));
      const sharedUserIds =
        row.owner_user_id === userId ? (sharesMap.get(row.id) ?? []) : undefined;
      out.push(mapBotSummary(row, dmId, userId, sharedUserIds));
    }
    return out;
  }

  async getBot(orgId: string, userId: string, botId: string): Promise<BotDetail> {
    const res = await this.db.query<BotRow>(
      "SELECT * FROM cc_bots WHERE id = $1 AND org_id = $2 LIMIT 1",
      [botId, orgId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new HttpError(404, "BOT_NOT_FOUND", "未找到对应的 Bot。");
    }
    if (!(await this.canUserAccessBot(row, userId))) {
      throw new HttpError(403, "FORBIDDEN", "无权访问该 Bot。");
    }
    if (isBotDisabled(row)) {
      throw new HttpError(403, "BOT_DISABLED", "该 Bot 已被组织管理员停用。");
    }
    const dmSessionId = await this.ensureUserBotDmSession(orgId, userId, row);
    const sharedUserIds =
      row.owner_user_id === userId ? await this.listBotSharedUserIds(row.id) : undefined;
    return mapBotDetail(row, dmSessionId, userId, sharedUserIds);
  }

  async updateBotMemory(botId: string, content: string): Promise<void> {
    const clean = content.slice(0, 4000);
    await this.db.query(
      "UPDATE cc_bots SET memory_content = $1, updated_at = NOW() WHERE id = $2",
      [clean, botId]
    );
  }

  async uploadBotAvatar(
    orgId: string,
    owner: { userId: string; email: string },
    input: { contentBase64: string; mimeType?: string }
  ): Promise<BotAvatarUploadResponse> {
    const raw = (input.contentBase64 ?? "").trim();
    if (!raw) {
      throw new HttpError(400, "EMPTY_AVATAR", "请提供有效的头像图片内容。");
    }
    let declaredMime = input.mimeType?.trim().toLowerCase();
    let payload = raw;
    const dataUrlMatch = raw.match(/^data:([^;]+);base64,([\s\S]+)$/i);
    if (dataUrlMatch) {
      declaredMime = declaredMime || dataUrlMatch[1]?.trim().toLowerCase();
      payload = dataUrlMatch[2] ?? "";
    }
    if (declaredMime && !BOT_AVATAR_DECLARED_MIMES.has(declaredMime)) {
      throw new HttpError(400, "UNSUPPORTED_AVATAR_TYPE", "头像仅支持 PNG、JPEG、WebP 或 GIF 图片。");
    }
    const cleanBase64 = payload.replace(/\s+/g, "");
    if (!cleanBase64 || !/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
      throw new HttpError(400, "INVALID_AVATAR_ENCODING", "头像图片编码无效。");
    }
    const buffer = Buffer.from(cleanBase64, "base64");
    if (buffer.length === 0) {
      throw new HttpError(400, "EMPTY_AVATAR", "头像图片内容不能为空。");
    }
    if (buffer.length > BOT_AVATAR_MAX_BYTES) {
      throw new HttpError(400, "AVATAR_TOO_LARGE", "头像图片不能超过 2 MB。");
    }
    const detectedMime = detectBotAvatarMime(buffer);
    if (!detectedMime) {
      throw new HttpError(400, "INVALID_AVATAR_IMAGE", "无法识别图片格式，请上传 PNG、JPEG、WebP 或 GIF。");
    }

    const avatarId = `avt_${crypto.randomBytes(16).toString("hex")}`;
    await this.db.query(
      `INSERT INTO cc_bot_avatars (id, org_id, owner_user_id, bot_id, mime_type, byte_size, data_base64)
       VALUES ($1, $2, $3, NULL, $4, $5, $6)`,
      [avatarId, orgId, owner.userId, detectedMime, buffer.length, buffer.toString("base64")]
    );
    return {
      avatarId,
      url: buildBotAvatarUrl(avatarId),
      mimeType: detectedMime,
      byteSize: buffer.length
    };
  }

  async getBotAvatarAsset(
    orgId: string,
    viewerUserId: string,
    avatarId: string,
    options?: { allowOrgAdminOrAuditor?: boolean }
  ): Promise<{ mimeType: string; buffer: Buffer }> {
    const cleanId = avatarId.trim();
    if (!BOT_AVATAR_ID_RE.test(cleanId)) {
      throw new HttpError(404, "AVATAR_NOT_FOUND", "未找到对应的 Bot 头像。");
    }
    const res = await this.db.query<BotAvatarRow>(
      "SELECT * FROM cc_bot_avatars WHERE id = $1 AND org_id = $2 LIMIT 1",
      [cleanId, orgId]
    );
    const asset = res.rows[0];
    if (!asset) {
      throw new HttpError(404, "AVATAR_NOT_FOUND", "未找到对应的 Bot 头像。");
    }
    if (!options?.allowOrgAdminOrAuditor) {
      if (!asset.bot_id) {
        if (asset.owner_user_id !== viewerUserId) {
          throw new HttpError(403, "FORBIDDEN", "无权查看该头像。");
        }
      } else {
        const bot = await this.getBotRow(asset.bot_id);
        if (!bot) throw new HttpError(404, "AVATAR_NOT_FOUND", "未找到对应的 Bot 头像。");
        let allowed = await this.canUserAccessBot(bot, viewerUserId);
        if (!allowed) {
          const coGroupRes = await this.db.query<{ present: number }>(
            `SELECT 1 AS present
             FROM cc_session_participants pu
             JOIN cc_session_participants pb
               ON pb.session_id = pu.session_id
              AND pb.participant_type = 'bot'
              AND pb.participant_id = $2
             WHERE pu.participant_type = 'user' AND pu.participant_id = $1
             LIMIT 1`,
            [viewerUserId, bot.id]
          );
          allowed = Boolean(coGroupRes.rows[0]);
        }
        if (!allowed) {
          throw new HttpError(403, "FORBIDDEN", "无权查看该头像。");
        }
      }
    }
    return { mimeType: asset.mime_type, buffer: Buffer.from(asset.data_base64, "base64") };
  }

  async createBot(
    orgId: string,
    owner: { userId: string; email: string; displayName: string; avatar?: BotAvatar },
    input: {
      name: string;
      instructions?: string;
      avatar?: BotAvatarInput;
      allowOwnerConnections?: boolean;
    }
  ): Promise<{ bot: BotDetail; session: SessionSummary }> {
    const name = input.name.trim();
    if (!name) {
      throw new HttpError(400, "INVALID_BOT_NAME", "Bot 名称不能为空。");
    }
    const instructions = (input.instructions ?? "").trim();
    const allowOwnerConnections = input.allowOwnerConnections !== false;
    const botId = newId("bot");
    const dmSessionId = newId("sess");
    const safeBot = botId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
    const runtimeSpaceId = `bot_rt_${safeBot}`;

    const { botRow, sessionRow } = await this.db.transaction(async (tx) => {
      const resolvedAvatar = await this.resolveAvatarForWrite(tx, orgId, owner.userId, null, input.avatar);
      const botRes = await tx.query<BotRow>(
        `INSERT INTO cc_bots (
           id, org_id, owner_user_id, name, instructions, memory_content,
           dm_session_id, runtime_space_id, allow_owner_connections,
           avatar_kind, avatar_preset_id, avatar_color, avatar_asset_id
         ) VALUES ($1, $2, $3, $4, $5, '', $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [
          botId,
          orgId,
          owner.userId,
          name,
          instructions,
          dmSessionId,
          runtimeSpaceId,
          allowOwnerConnections,
          resolvedAvatar.avatarKind,
          resolvedAvatar.avatarPresetId,
          resolvedAvatar.avatarColor,
          resolvedAvatar.avatarAssetId
        ]
      );
      if (resolvedAvatar.avatarKind === "upload" && resolvedAvatar.avatarAssetId) {
        await tx.query(
          "UPDATE cc_bot_avatars SET bot_id = $1 WHERE id = $2 AND org_id = $3",
          [botId, resolvedAvatar.avatarAssetId, orgId]
        );
      }

      const sessRes = await tx.query<ChatSessionRow>(
        `INSERT INTO cc_cloud_sessions (
           id, org_id, owner_user_id, title, kind, bot_id, session_status, space_status
         ) VALUES ($1, $2, $3, $4, 'bot_dm', $5, 'idle', 'stopped')
         RETURNING *`,
        [dmSessionId, orgId, owner.userId, name, botId]
      );

      await tx.query(
        `INSERT INTO cc_session_participants (session_id, participant_type, participant_id, added_by_user_id)
         VALUES ($1, 'user', $2, $2), ($1, 'bot', $3, $2)
         ON CONFLICT DO NOTHING`,
        [dmSessionId, owner.userId, botId]
      );

      await tx.query(
        `INSERT INTO sa_bot_runtime (bot_id, router_session_id, policy_version, paused)
         VALUES ($1, 'sa-router', 'v1', FALSE)
         ON CONFLICT (bot_id) DO NOTHING`,
        [botId]
      );

      return { botRow: botRes.rows[0]!, sessionRow: sessRes.rows[0]! };
    });

    await this.audit.record({
      orgId,
      actorUserId: owner.userId,
      actorEmail: owner.email,
      action: "bot.create",
      targetType: "bot",
      targetId: botId,
      result: "success",
      detail: { name, dmSessionId, runtimeSpaceId }
    });

    const sessionSummary: SessionSummary = {
      id: sessionRow.id,
      title: sessionRow.title,
      kind: "bot_dm",
      botId,
      participants: [
        {
          type: "user",
          id: owner.userId,
          name: owner.displayName,
          ...(owner.avatar ? { avatar: owner.avatar } : {})
        },
        { type: "bot", id: botId, name, avatar: mapBotAvatar(botRow) }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 0,
      isUnread: false,
      isPinned: false,
      isArchived: false,
      isMuted: false,
      createdAt: toIso(sessionRow.created_at),
      updatedAt: toIso(sessionRow.updated_at)
    };

    return {
      bot: mapBotDetail(botRow, dmSessionId, owner.userId, []),
      session: sessionSummary
    };
  }

  async updateBot(
    orgId: string,
    actor: { userId: string; email: string },
    botId: string,
    patch: {
      name?: string;
      instructions?: string;
      memoryContent?: string;
      avatar?: BotAvatarInput;
      allowOwnerConnections?: boolean;
      shareScope?: BotShareScope;
      sharedUserIds?: string[];
    }
  ): Promise<BotDetail> {
    const existing = await this.getBotRow(botId);
    if (!existing || existing.org_id !== orgId) {
      throw new HttpError(404, "BOT_NOT_FOUND", "未找到对应的 Bot。");
    }
    if (existing.owner_user_id !== actor.userId) {
      throw new HttpError(403, "FORBIDDEN", "只有 Bot 创建者可以修改定义、头像、记忆与分享设置。");
    }
    if (isBotDisabled(existing)) {
      throw new HttpError(403, "BOT_DISABLED", "该 Bot 已被组织管理员停用，无法修改。");
    }

    const nextShareScope: BotShareScope = patch.shareScope ?? existing.share_scope ?? "private";
    const shouldUpdateShares = patch.shareScope !== undefined || patch.sharedUserIds !== undefined;
    let normalizedShareUserIds: string[] = [];
    if (nextShareScope === "users") {
      if (patch.sharedUserIds !== undefined) {
        normalizedShareUserIds = Array.from(
          new Set(
            patch.sharedUserIds
              .map((id) => id.trim())
              .filter((id) => Boolean(id) && id !== actor.userId)
          )
        );
      } else {
        normalizedShareUserIds = await this.listBotSharedUserIds(botId);
      }
      if (normalizedShareUserIds.length > 0) {
        const memberCheck = await this.db.query<{ user_id: string }>(
          `SELECT user_id FROM cc_org_memberships
           WHERE org_id = $1 AND status = 'active' AND user_id = ANY($2::text[])`,
          [orgId, normalizedShareUserIds]
        );
        if (memberCheck.rows.length !== normalizedShareUserIds.length) {
          throw new HttpError(400, "INVALID_SHARED_USERS", "部分分享成员不属于当前组织或已禁用。");
        }
      }
    }

    const sets: string[] = ["updated_at = NOW()"];
    const values: unknown[] = [];
    if (patch.name !== undefined) {
      const cleanName = patch.name.trim();
      if (!cleanName) throw new HttpError(400, "INVALID_BOT_NAME", "Bot 名称不能为空。");
      values.push(cleanName);
      sets.push(`name = $${values.length}`);
    }
    if (patch.instructions !== undefined) {
      values.push(patch.instructions.trim());
      sets.push(`instructions = $${values.length}`);
    }
    if (patch.memoryContent !== undefined) {
      values.push(patch.memoryContent.slice(0, 4000));
      sets.push(`memory_content = $${values.length}`);
    }
    if (patch.shareScope !== undefined) {
      values.push(nextShareScope);
      sets.push(`share_scope = $${values.length}`);
    }
    if (patch.allowOwnerConnections !== undefined) {
      values.push(Boolean(patch.allowOwnerConnections));
      sets.push(`allow_owner_connections = $${values.length}`);
    }

    const updated = await this.db.transaction(async (tx) => {
      const txSets = [...sets];
      const txValues = [...values];
      let resolvedAvatar:
        | {
            avatarKind: "preset" | "upload";
            avatarPresetId: string;
            avatarColor: string;
            avatarAssetId: string | null;
          }
        | undefined;
      if (patch.avatar !== undefined) {
        resolvedAvatar = await this.resolveAvatarForWrite(
          tx,
          orgId,
          actor.userId,
          botId,
          patch.avatar
        );
        txValues.push(resolvedAvatar.avatarKind);
        txSets.push(`avatar_kind = $${txValues.length}`);
        txValues.push(resolvedAvatar.avatarPresetId);
        txSets.push(`avatar_preset_id = $${txValues.length}`);
        txValues.push(resolvedAvatar.avatarColor);
        txSets.push(`avatar_color = $${txValues.length}`);
        txValues.push(resolvedAvatar.avatarAssetId);
        txSets.push(`avatar_asset_id = $${txValues.length}`);
      }

      txValues.push(botId, orgId);
      const updatedRes = await tx.query<BotRow>(
        `UPDATE cc_bots SET ${txSets.join(", ")}
         WHERE id = $${txValues.length - 1} AND org_id = $${txValues.length}
         RETURNING *`,
        txValues
      );
      if (resolvedAvatar) {
        if (resolvedAvatar.avatarKind === "upload" && resolvedAvatar.avatarAssetId) {
          await tx.query(
            "UPDATE cc_bot_avatars SET bot_id = $1 WHERE id = $2 AND org_id = $3",
            [botId, resolvedAvatar.avatarAssetId, orgId]
          );
          await tx.query(
            "DELETE FROM cc_bot_avatars WHERE bot_id = $1 AND id <> $2",
            [botId, resolvedAvatar.avatarAssetId]
          );
        } else {
          await tx.query("DELETE FROM cc_bot_avatars WHERE bot_id = $1", [botId]);
        }
      }

      if (shouldUpdateShares) {
        await tx.query("DELETE FROM cc_bot_shares WHERE bot_id = $1", [botId]);
        if (nextShareScope === "users" && normalizedShareUserIds.length > 0) {
          for (const targetUid of normalizedShareUserIds) {
            await tx.query(
              `INSERT INTO cc_bot_shares (bot_id, user_id)
               VALUES ($1, $2) ON CONFLICT DO NOTHING`,
              [botId, targetUid]
            );
          }
        }
      }

      if (patch.name !== undefined) {
        await tx.query(
          "UPDATE cc_cloud_sessions SET title = $1, updated_at = NOW() WHERE kind = 'bot_dm' AND bot_id = $2",
          [patch.name.trim(), botId]
        );
      }

      return updatedRes.rows[0]!;
    });

    // 取消分享后清理已撤销用户的私聊订阅与最近会话指针（修复表名 cc_user_cloud_preferences）
    if (shouldUpdateShares) {
      const otherDmRes = await this.db.query<{ id: string; owner_user_id: string }>(
        `SELECT id, owner_user_id FROM cc_cloud_sessions
         WHERE org_id = $1 AND kind = 'bot_dm' AND bot_id = $2 AND owner_user_id <> $3`,
        [orgId, botId, actor.userId]
      );
      const revokedSessionIds: string[] = [];
      const revokedUsers: string[] = [];
      for (const dmRow of otherDmRes.rows) {
        if (!(await this.canUserAccessBot(updated, dmRow.owner_user_id))) {
          revokedSessionIds.push(dmRow.id);
          revokedUsers.push(dmRow.owner_user_id);
          this.eventStore.revokeSessionSubscriber(dmRow.id, dmRow.owner_user_id);
        }
      }
      if (revokedSessionIds.length > 0) {
        await this.db.query(
          `UPDATE cc_user_cloud_preferences
           SET last_active_session_id = NULL, updated_at = NOW()
           WHERE org_id = $1 AND last_active_session_id = ANY($2::text[])`,
          [orgId, revokedSessionIds]
        );
        this.hooks?.onSessionsRevoked?.(revokedSessionIds, revokedUsers);
      }
    }

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "bot.update",
      targetType: "bot",
      targetId: botId,
      result: "success",
      detail: {
        updatedFields: Object.keys(patch).filter(
          (k) => patch[k as keyof typeof patch] !== undefined
        )
      }
    });

    const dmSessionId = await this.ensureUserBotDmSession(orgId, actor.userId, updated);
    const sharedUserIds = await this.listBotSharedUserIds(botId);
    return mapBotDetail(updated, dmSessionId, actor.userId, sharedUserIds);
  }

  async deleteBot(
    orgId: string,
    actor: { userId: string; email: string; sourceIp?: string },
    botId: string,
    options?: { allowOrgAdmin?: boolean }
  ): Promise<{ deleted: boolean }> {
    const row = await this.getBotRow(botId);
    if (!row || row.org_id !== orgId) {
      return { deleted: false };
    }
    if (!options?.allowOrgAdmin && row.owner_user_id !== actor.userId) {
      throw new HttpError(403, "FORBIDDEN", "只有 Bot 创建者可以删除该 Bot。");
    }

    const [dmRes, routineRes] = await Promise.all([
      this.db.query<{ id: string }>(
        "SELECT id FROM cc_cloud_sessions WHERE org_id = $1 AND kind = 'bot_dm' AND bot_id = $2",
        [orgId, row.id]
      ),
      this.db.query<{ id: string }>(
        "SELECT id FROM cc_routines WHERE org_id = $1 AND bot_id = $2",
        [orgId, row.id]
      )
    ]);
    const dmSessionIds = dmRes.rows.map((r) => r.id);
    const routineIds = routineRes.rows.map((r) => r.id);

    if (dmSessionIds.length > 0) {
      const dmPartRes = await this.db.query<{ session_id: string; participant_id: string }>(
        `SELECT session_id, participant_id FROM cc_session_participants
         WHERE session_id = ANY($1::text[]) AND participant_type = 'user'`,
        [dmSessionIds]
      );
      for (const p of dmPartRes.rows) {
        this.eventStore.revokeSessionSubscriber(p.session_id, p.participant_id);
      }
    }

    await this.hooks?.onBotDeleted?.(row.id, dmSessionIds, routineIds);

    await this.db.transaction(async (tx) => {
      await tx.query("DELETE FROM cc_routines WHERE org_id = $1 AND bot_id = $2", [orgId, row.id]);
      await tx.query(
        "DELETE FROM cc_session_participants WHERE participant_type = 'bot' AND participant_id = $1",
        [row.id]
      );
      if (dmSessionIds.length > 0) {
        await tx.query(
          `UPDATE cc_user_cloud_preferences
           SET last_active_session_id = NULL, updated_at = NOW()
           WHERE org_id = $1 AND last_active_session_id = ANY($2::text[])`,
          [orgId, dmSessionIds]
        );
        await tx.query("DELETE FROM cc_cloud_sessions WHERE id = ANY($1::text[])", [dmSessionIds]);
      }
      await tx.query(
        "DELETE FROM cc_cloud_sessions WHERE org_id = $1 AND kind = 'bot_dm' AND bot_id = $2",
        [orgId, row.id]
      );
      await tx.query("DELETE FROM cc_bot_avatars WHERE bot_id = $1", [row.id]);
      await tx.query("DELETE FROM cc_bots WHERE id = $1 AND org_id = $2", [row.id, orgId]);
    });

    await this.sandboxManager.removeSandbox?.(row.runtime_space_id).catch(() => {});
    if (!this.sandboxManager.removeSandbox) {
      await this.sandboxManager.stopSandbox(row.runtime_space_id).catch(() => {});
    }

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "bot.delete",
      targetType: "bot",
      targetId: row.id,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: {
        name: row.name,
        ownerUserId: row.owner_user_id,
        removedDmSessions: dmSessionIds.length,
        deletedByAdmin: Boolean(options?.allowOrgAdmin && row.owner_user_id !== actor.userId)
      }
    });

    return { deleted: true };
  }

  /**
   * 中控管理后台分页检索组织内全部 Bot 名单（默认按最新创建排序，支持按名称与所属人/状态筛选）。
   * 仅返回治理与名单所需基础字段，绝不返回长期记忆或运行空间/模型等引擎字段。
   * @author ding.shichen
   */
  async listOrgBotsPaginated(
    orgId: string,
    query: {
      query?: string;
      ownerUserId?: string;
      status?: AdminBotStatus;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<{ items: AdminBotSummary[]; total: number }> {
    const clauses = ["b.org_id = $1"];
    const params: unknown[] = [orgId];

    if (query.query?.trim()) {
      params.push(`%${escapeSqlLikePattern(query.query.trim())}%`);
      clauses.push(`b.name ILIKE $${params.length} ESCAPE '\\'`);
    }
    if (query.ownerUserId?.trim()) {
      params.push(query.ownerUserId.trim());
      clauses.push(`b.owner_user_id = $${params.length}`);
    }
    if (query.status === "active" || query.status === "disabled") {
      params.push(query.status);
      clauses.push(`b.status = $${params.length}`);
    }

    const whereSql = `WHERE ${clauses.join(" AND ")}`;
    const countRes = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM cc_bots b
       ${whereSql}`,
      params
    );
    const total = Number(countRes.rows[0]?.cnt ?? 0);

    const { limit, offset } = parsePaginationParams(
      { limit: query.limit, offset: query.offset },
      { limit: 20, maxLimit: 100 }
    );
    params.push(limit, offset);

    type AdminBotRow = BotRow & {
      owner_display_name: string;
      owner_email: string;
      owner_bot_count: number | string;
    };
    const res = await this.db.query<AdminBotRow>(
      `SELECT b.id, b.org_id, b.owner_user_id, b.name, b.runtime_space_id,
              b.avatar_kind, b.avatar_preset_id, b.avatar_color, b.avatar_asset_id,
              b.status, b.created_at, b.updated_at,
              u.display_name AS owner_display_name,
              u.email AS owner_email,
              COALESCE(ob.owner_bot_count, 0)::int AS owner_bot_count
       FROM cc_bots b
       JOIN cc_users u ON u.id = b.owner_user_id
       LEFT JOIN (
         SELECT owner_user_id, COUNT(*)::int AS owner_bot_count
         FROM cc_bots
         WHERE org_id = $1
         GROUP BY owner_user_id
       ) ob ON ob.owner_user_id = b.owner_user_id
       ${whereSql}
       ORDER BY b.created_at DESC, b.id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const activeBotIds = res.rows.filter((r) => !isBotDisabled(r)).map((r) => r.id);
    const healthMap = await this.resolveAdminBotsHealthIssues(res.rows, activeBotIds);

    return {
      items: res.rows.map((row) => ({
        id: row.id,
        orgId: row.org_id,
        name: row.name,
        avatar: mapBotAvatar(row),
        ownerUserId: row.owner_user_id,
        ownerDisplayName: row.owner_display_name || row.owner_email || row.owner_user_id,
        ownerEmail: row.owner_email,
        ownerBotCount: Number(row.owner_bot_count ?? 0),
        status: isBotDisabled(row) ? "disabled" : "active",
        healthIssue: healthMap.get(row.id) ?? null,
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at)
      })),
      total
    };
  }

  /**
   * 中控管理后台查看单个 Bot 只读资料（仅名称、所属人、职责与可见范围，绝不暴露长期记忆与引擎字段）。
   * @author ding.shichen
   */
  async getOrgBotProfile(orgId: string, botId: string): Promise<AdminBotProfile> {
    type AdminBotProfileRow = BotRow & {
      owner_display_name: string;
      owner_email: string;
      owner_bot_count: number | string;
    };
    const res = await this.db.query<AdminBotProfileRow>(
      `SELECT b.id, b.org_id, b.owner_user_id, b.name, b.instructions, b.share_scope,
              b.runtime_space_id, b.avatar_kind, b.avatar_preset_id, b.avatar_color, b.avatar_asset_id,
              b.status, b.disabled_at, b.created_at, b.updated_at,
              u.display_name AS owner_display_name,
              u.email AS owner_email,
              COALESCE(ob.owner_bot_count, 0)::int AS owner_bot_count
       FROM cc_bots b
       JOIN cc_users u ON u.id = b.owner_user_id
       LEFT JOIN (
         SELECT owner_user_id, COUNT(*)::int AS owner_bot_count
         FROM cc_bots
         WHERE org_id = $1
         GROUP BY owner_user_id
       ) ob ON ob.owner_user_id = b.owner_user_id
       WHERE b.id = $2 AND b.org_id = $1
       LIMIT 1`,
      [orgId, botId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new HttpError(404, "BOT_NOT_FOUND", "未找到对应的 Bot。");
    }

    const healthMap = await this.resolveAdminBotsHealthIssues(
      [row],
      isBotDisabled(row) ? [] : [row.id]
    );

    return {
      id: row.id,
      orgId: row.org_id,
      name: row.name,
      avatar: mapBotAvatar(row),
      ownerUserId: row.owner_user_id,
      ownerDisplayName: row.owner_display_name || row.owner_email || row.owner_user_id,
      ownerEmail: row.owner_email,
      ownerBotCount: Number(row.owner_bot_count ?? 0),
      status: isBotDisabled(row) ? "disabled" : "active",
      healthIssue: healthMap.get(row.id) ?? null,
      instructions: row.instructions ?? "",
      shareScope: row.share_scope ?? "private",
      disabledAt: isBotDisabled(row) ? toNullableIso(row.disabled_at) : null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at)
    };
  }

  /**
   * 组织管理员代为停用或重新启用 Bot。
   * 停用后成员侧不再可见/可聊，群聊不处理其新消息，且创建者不可自行解开。
   * @author ding.shichen
   */
  async setBotStatusAsAdmin(
    orgId: string,
    actor: { userId: string; email: string; sourceIp?: string },
    botId: string,
    status: AdminBotStatus
  ): Promise<AdminBotProfile> {
    const row = await this.getBotRow(botId);
    if (!row || row.org_id !== orgId) {
      throw new HttpError(404, "BOT_NOT_FOUND", "未找到对应的 Bot。");
    }

    if (status === "disabled") {
      await this.disableBotRowAsAdmin(orgId, actor, row);
    } else {
      await this.db.transaction(async (tx) => {
        await tx.query(
          `UPDATE cc_bots
           SET status = 'active',
               disabled_at = NULL,
               disabled_by_user_id = NULL,
               updated_at = NOW()
           WHERE id = $1 AND org_id = $2`,
          [row.id, orgId]
        );
        await tx.query(
          `UPDATE sa_bot_runtime
           SET paused = FALSE, updated_at = NOW()
           WHERE bot_id = $1`,
          [row.id]
        );
      });

      await this.audit.record({
        orgId,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        action: "bot.enable",
        targetType: "bot",
        targetId: row.id,
        sourceIp: actor.sourceIp,
        result: "success",
        detail: { name: row.name, ownerUserId: row.owner_user_id }
      });
    }

    return this.getOrgBotProfile(orgId, row.id);
  }

  /**
   * 禁用成员时将其名下仍在运作（active）的 Bot 一并停用，效果与管理员手动停用完全一致；
   * 此前已停用的 Bot 保持原状不重复处理或覆写 disabled_at。
   * @author ding.shichen
   */
  async disableActiveBotsByOwnerAsAdmin(
    orgId: string,
    ownerUserId: string,
    actor: { userId: string; email: string; sourceIp?: string }
  ): Promise<string[]> {
    const res = await this.db.query<BotRow>(
      `SELECT * FROM cc_bots
       WHERE org_id = $1 AND owner_user_id = $2 AND status = 'active'
       ORDER BY created_at ASC, id ASC`,
      [orgId, ownerUserId]
    );
    const disabledIds: string[] = [];
    // 顺序逐只处理以兼容 PGlite 单连接事务串行约束
    for (const row of res.rows) {
      const disabled = await this.disableBotRowAsAdmin(orgId, actor, row, {
        skipIfAlreadyDisabled: true,
        auditDetail: { reason: "owner_disabled" }
      });
      if (disabled) {
        disabledIds.push(row.id);
      }
    }
    return disabledIds;
  }

  private async disableBotRowAsAdmin(
    orgId: string,
    actor: { userId: string; email: string; sourceIp?: string },
    row: BotRow,
    options?: {
      skipIfAlreadyDisabled?: boolean;
      auditDetail?: Record<string, unknown>;
    }
  ): Promise<boolean> {
    const dmRes = await this.db.query<{ id: string }>(
      "SELECT id FROM cc_cloud_sessions WHERE org_id = $1 AND kind = 'bot_dm' AND bot_id = $2",
      [orgId, row.id]
    );
    const dmSessionIds = dmRes.rows.map((r) => r.id);

    const { transitioned, routineIds } = await this.db.transaction(async (tx) => {
      if (options?.skipIfAlreadyDisabled) {
        const upd = await tx.query<{ id: string }>(
          `UPDATE cc_bots
           SET status = 'disabled',
               disabled_at = COALESCE(disabled_at, NOW()),
               disabled_by_user_id = $1,
               updated_at = NOW()
           WHERE id = $2 AND org_id = $3 AND status = 'active'
           RETURNING id`,
          [actor.userId, row.id, orgId]
        );
        if (upd.rows.length === 0) {
          return { transitioned: false, routineIds: [] as string[] };
        }
      } else {
        await tx.query(
          `UPDATE cc_bots
           SET status = 'disabled',
               disabled_at = COALESCE(disabled_at, NOW()),
               disabled_by_user_id = $1,
               updated_at = NOW()
           WHERE id = $2 AND org_id = $3`,
          [actor.userId, row.id, orgId]
        );
      }
      await tx.query(
        `UPDATE sa_bot_runtime
         SET paused = TRUE, updated_at = NOW()
         WHERE bot_id = $1`,
        [row.id]
      );
      const routineRes = await tx.query<{ id: string }>(
        "SELECT id FROM cc_routines WHERE org_id = $1 AND bot_id = $2",
        [orgId, row.id]
      );
      const collectedRoutineIds = routineRes.rows.map((r) => r.id);
      await tx.query(
        `UPDATE cc_routines
         SET enabled = FALSE,
             webhook_enabled = FALSE,
             updated_at = NOW()
         WHERE org_id = $1 AND bot_id = $2
           AND (enabled = TRUE OR webhook_enabled = TRUE)`,
        [orgId, row.id]
      );
      if (dmSessionIds.length > 0) {
        await tx.query(
          `UPDATE cc_user_cloud_preferences
           SET last_active_session_id = NULL, updated_at = NOW()
           WHERE org_id = $1 AND last_active_session_id = ANY($2::text[])`,
          [orgId, dmSessionIds]
        );
      }
      return { transitioned: true, routineIds: collectedRoutineIds };
    });

    if (!transitioned) {
      return false;
    }

    if (dmSessionIds.length > 0) {
      const dmPartRes = await this.db.query<{ session_id: string; participant_id: string }>(
        `SELECT session_id, participant_id FROM cc_session_participants
         WHERE session_id = ANY($1::text[]) AND participant_type = 'user'`,
        [dmSessionIds]
      );
      for (const p of dmPartRes.rows) {
        this.eventStore.revokeSessionSubscriber(p.session_id, p.participant_id);
      }
    }

    await this.hooks?.onBotDisabled?.(row.id, dmSessionIds, routineIds);
    await this.sandboxManager.stopSandbox(row.runtime_space_id).catch(() => {});

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "bot.disable",
      targetType: "bot",
      targetId: row.id,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: {
        name: row.name,
        ownerUserId: row.owner_user_id,
        ...(options?.auditDetail ?? {})
      }
    });
    return true;
  }

  /**
   * 组织管理员代为永久删除 Bot（与创建者删除效果一致：级联移除私聊对话与群聊成员）。
   * @author ding.shichen
   */
  async deleteBotAsAdmin(
    orgId: string,
    actor: { userId: string; email: string; sourceIp?: string },
    botId: string
  ): Promise<{ deleted: boolean }> {
    return this.deleteBot(orgId, actor, botId, { allowOrgAdmin: true });
  }

  private async resolveAdminBotsHealthIssues(
    rows: Array<{ id: string; runtime_space_id: string; status?: string | null }>,
    activeBotIds: string[]
  ): Promise<Map<string, AdminBotHealthIssue | null>> {
    const out = new Map<string, AdminBotHealthIssue | null>();
    if (activeBotIds.length === 0) {
      return out;
    }

    const [sandboxes, errRes] = await Promise.all([
      this.sandboxManager.listSandboxes().catch(() => []),
      this.db
        .query<{ bot_id: string }>(
          `SELECT DISTINCT bot_id FROM sa_effects
           WHERE bot_id = ANY($1::text[]) AND last_error IS NOT NULL
           UNION
           SELECT DISTINCT bot_id FROM sa_tickets
           WHERE bot_id = ANY($1::text[]) AND ended IS NULL AND delivery_error IS NOT NULL`,
          [activeBotIds]
        )
        .catch(() => ({ rows: [] as Array<{ bot_id: string }> }))
    ]);

    const sandboxBySpace = new Map(sandboxes.map((s) => [s.workspaceId, s]));
    const erroredBots = new Set(errRes.rows.map((r) => r.bot_id));

    for (const row of rows) {
      if (isBotDisabled(row)) {
        out.set(row.id, null);
        continue;
      }
      const sb = sandboxBySpace.get(row.runtime_space_id);
      if (sb?.status === "error") {
        out.set(row.id, "offline");
      } else if (erroredBots.has(row.id)) {
        out.set(row.id, "error");
      } else {
        out.set(row.id, null);
      }
    }
    return out;
  }

  private async resolveAvatarForWrite(
    tx: PgQueryable,
    orgId: string,
    ownerUserId: string,
    targetBotId: string | null,
    avatarInput?: BotAvatarInput
  ): Promise<{
    avatarKind: "preset" | "upload";
    avatarPresetId: string;
    avatarColor: string;
    avatarAssetId: string | null;
  }> {
    if (!avatarInput) {
      return {
        avatarKind: "preset",
        avatarPresetId: DEFAULT_BOT_AVATAR.presetId,
        avatarColor: DEFAULT_BOT_AVATAR.color,
        avatarAssetId: null
      };
    }
    if (avatarInput.kind === "preset") {
      if (!BOT_AVATAR_PRESET_SET.has(avatarInput.presetId)) {
        throw new HttpError(400, "INVALID_AVATAR_PRESET", "无效的 Bot 预置头像。");
      }
      if (!BOT_AVATAR_COLOR_SET.has(avatarInput.color)) {
        throw new HttpError(400, "INVALID_AVATAR_COLOR", "无效的 Bot 头像色调。");
      }
      return {
        avatarKind: "preset",
        avatarPresetId: avatarInput.presetId,
        avatarColor: avatarInput.color,
        avatarAssetId: null
      };
    }
    const cleanAssetId = avatarInput.avatarId.trim();
    if (!BOT_AVATAR_ID_RE.test(cleanAssetId)) {
      throw new HttpError(400, "INVALID_AVATAR_ID", "无效的 Bot 头像资源标识。");
    }
    const assetRes = await tx.query<BotAvatarRow>(
      "SELECT * FROM cc_bot_avatars WHERE id = $1 AND org_id = $2 LIMIT 1",
      [cleanAssetId, orgId]
    );
    const asset = assetRes.rows[0];
    if (!asset) {
      throw new HttpError(404, "AVATAR_NOT_FOUND", "未找到上传的头像资源，请重新上传。");
    }
    const ownedUnattached = asset.bot_id === null && asset.owner_user_id === ownerUserId;
    const sameBotAsset = targetBotId !== null && asset.bot_id === targetBotId;
    if (!ownedUnattached && !sameBotAsset) {
      throw new HttpError(403, "FORBIDDEN", "无权绑定该头像资源。");
    }
    return {
      avatarKind: "upload",
      avatarPresetId: DEFAULT_BOT_AVATAR.presetId,
      avatarColor: DEFAULT_BOT_AVATAR.color,
      avatarAssetId: cleanAssetId
    };
  }
}
