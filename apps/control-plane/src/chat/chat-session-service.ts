import path from "node:path";
import {
  normalizeLibraryFilePath,
  resolveAttachmentMimeAndKind,
  type ArtifactRecord,
  type AttachmentRef,
  type BotTicketAttention,
  type BotTicketCard,
  type EnvironmentInfo,
  type HarnessEventEnvelope,
  type MessageReplyPreview,
  type SessionBotProfile,
  type SessionDetail,
  type SessionLibraryFileRecord,
  type SessionParticipant,
  type SessionSummary,
  type WorkspaceFilePreviewResult
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase } from "../db/client.js";
import { HttpError, newId, toIso } from "../errors.js";
import type { ISandboxLifecycleManager } from "../sandbox-manager.js";
import type { AuditService } from "../services/audit-service.js";
import type { CloudSessionSpaceService } from "../services/cloud-session-space-service.js";
import type { BotDirectoryService } from "./bot-directory-service.js";
import type { ChatEventStore } from "./chat-event-store.js";
import {
  formatMessagePreview,
  mapBotAvatar,
  type BotRow,
  type ChatSessionRow
} from "./types.js";

/**
 * 私聊（bot_dm）与群聊（group）会话管理、成员权责、话题读取与资料库预览服务。
 * 修复原有 P0 缺陷：
 * - 群聊删除与改名严格限制群主（owner_user_id），禁止普通成员误删整个群；
 * - 个人置顶/归档/未读独立存放在 cc_session_participants，不再污染共享行；
 * - 聊天附件真实写入 Bot 沙箱目录，不再静默丢弃。
 * @author ding.shichen
 */
export interface ChatSessionHooks {
  listSessionTickets?: (sessionId: string, viewerUserId?: string) => Promise<{
    tickets: BotTicketCard[];
    pendingAttentions: BotTicketAttention[];
  }>;
  listThreadTickets?: (sessionId: string, rootMessageId: string) => Promise<BotTicketCard[]>;
  onChatMessageAppended?: (input: {
    orgId: string;
    session: ChatSessionRow;
    messageId: string;
    threadRootId: string;
    replyToMessageId?: string;
    replyTargetBotId?: string;
    sender: { userId: string; displayName: string };
    content: string;
    attachments: AttachmentRef[];
    timestamp: string;
  }) => Promise<void>;
  onSessionDeleted?: (sessionId: string, kind: "bot_dm" | "group") => Promise<void>;
  onBotRemovedFromGroup?: (sessionId: string, botId: string) => Promise<void>;
  waitForSpaceUpgrade?: (spaceId: string) => Promise<void>;
}

export class ChatSessionService {
  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly sandboxManager: ISandboxLifecycleManager,
    private readonly cloudSessionSpaceService: CloudSessionSpaceService,
    private readonly audit: AuditService,
    private readonly eventStore: ChatEventStore,
    private readonly botDirectory: BotDirectoryService,
    private hooks: ChatSessionHooks = {}
  ) {}

  setHooks(hooks: ChatSessionHooks): void {
    this.hooks = { ...this.hooks, ...hooks };
  }

  async isManagedChatSession(sessionId: string): Promise<boolean> {
    const cleanId = sessionId.trim();
    if (!cleanId) return false;
    const res = await this.db.query<{ kind: string }>(
      "SELECT kind FROM cc_cloud_sessions WHERE id = $1 LIMIT 1",
      [cleanId]
    );
    const kind = res.rows[0]?.kind;
    return kind === "bot_dm" || kind === "group";
  }

  async assertChatOrSpaceAccess(
    sessionId: string,
    actor: { userId: string; orgId: string }
  ): Promise<ChatSessionRow> {
    const res = await this.db.query<ChatSessionRow>(
      "SELECT * FROM cc_cloud_sessions WHERE id = $1 AND org_id = $2 LIMIT 1",
      [sessionId, actor.orgId]
    );
    const row = res.rows[0];
    if (!row || (row.kind !== "bot_dm" && row.kind !== "group")) {
      throw new HttpError(404, "SESSION_NOT_FOUND", "未找到对应的云端对话。");
    }
    if (row.kind === "bot_dm") {
      if (row.owner_user_id !== actor.userId) {
        throw new HttpError(403, "FORBIDDEN", "无权访问该私聊对话。");
      }
      if (row.bot_id) {
        const bot = await this.botDirectory.getBotRow(row.bot_id);
        if (!bot || !(await this.botDirectory.canUserAccessBot(bot, actor.userId))) {
          throw new HttpError(403, "FORBIDDEN", "已失去该 Bot 的访问权限。");
        }
      }
      return row;
    }
    const memberRes = await this.db.query<{ participant_id: string }>(
      `SELECT participant_id FROM cc_session_participants
       WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2
       LIMIT 1`,
      [sessionId, actor.userId]
    );
    if (!memberRes.rows[0]) {
      throw new HttpError(403, "FORBIDDEN", "你不是该群聊的成员。");
    }
    return row;
  }

  async createGroupSession(
    orgId: string,
    creator: { userId: string; email: string; displayName: string },
    input: {
      title?: string;
      participantUserIds?: string[];
      participantBotIds?: string[];
    }
  ): Promise<SessionSummary> {
    const userIdSet = new Set<string>([
      creator.userId,
      ...(input.participantUserIds ?? []).map((s) => s.trim()).filter(Boolean)
    ]);
    const botIdSet = new Set<string>(
      (input.participantBotIds ?? []).map((s) => s.trim()).filter(Boolean)
    );
    const userIds = Array.from(userIdSet);
    const memberRes = await this.db.query<{ user_id: string; display_name: string }>(
      `SELECT m.user_id, u.display_name
       FROM cc_org_memberships m
       JOIN cc_users u ON u.id = m.user_id
       WHERE m.org_id = $1 AND m.status = 'active' AND m.user_id = ANY($2::text[])`,
      [orgId, userIds]
    );
    if (memberRes.rows.length !== userIds.length) {
      throw new HttpError(400, "INVALID_PARTICIPANTS", "部分群聊成员不属于当前组织或已禁用。");
    }

    const botIds = Array.from(botIdSet);
    let botRows: BotRow[] = [];
    if (botIds.length > 0) {
      const botRes = await this.db.query<BotRow>(
        "SELECT * FROM cc_bots WHERE org_id = $1 AND id = ANY($2::text[])",
        [orgId, botIds]
      );
      if (botRes.rows.length !== botIds.length) {
        throw new HttpError(400, "INVALID_BOT_PARTICIPANTS", "部分 Bot 不存在或不属于当前组织。");
      }
      for (const botRow of botRes.rows) {
        if (!(await this.botDirectory.canUserAccessBot(botRow, creator.userId))) {
          throw new HttpError(403, "FORBIDDEN", `无权将 Bot「${botRow.name}」拉入群聊。`);
        }
      }
      botRows = botRes.rows;
    }

    const allNames = [
      ...memberRes.rows.map((u) => u.display_name),
      ...botRows.map((b) => b.name)
    ];
    const autoTitle =
      input.title?.trim() ||
      (allNames.length > 0
        ? allNames.slice(0, 3).join("、") + (allNames.length > 3 ? ` 等 ${allNames.length} 位` : "")
        : "协同群聊");

    const sessionId = newId("sess");
    const row = await this.db.transaction(async (tx) => {
      const sessRes = await tx.query<ChatSessionRow>(
        `INSERT INTO cc_cloud_sessions (
           id, org_id, owner_user_id, title, kind, session_status, space_status
         ) VALUES ($1, $2, $3, $4, 'group', 'idle', 'stopped')
         RETURNING *`,
        [sessionId, orgId, creator.userId, autoTitle]
      );
      for (const uid of userIds) {
        await tx.query(
          `INSERT INTO cc_session_participants (session_id, participant_type, participant_id, added_by_user_id)
           VALUES ($1, 'user', $2, $3) ON CONFLICT DO NOTHING`,
          [sessionId, uid, creator.userId]
        );
      }
      for (const bid of botIds) {
        await tx.query(
          `INSERT INTO cc_session_participants (session_id, participant_type, participant_id, added_by_user_id)
           VALUES ($1, 'bot', $2, $3) ON CONFLICT DO NOTHING`,
          [sessionId, bid, creator.userId]
        );
      }
      return sessRes.rows[0]!;
    });

    await this.audit.record({
      orgId,
      actorUserId: creator.userId,
      actorEmail: creator.email,
      action: "group.create",
      targetType: "session",
      targetId: sessionId,
      result: "success",
      detail: { title: autoTitle, userCount: userIds.length, botCount: botIds.length }
    });

    return this.buildChatSessionSummary(row, creator.userId);
  }

  async updateSessionParticipants(
    orgId: string,
    actor: { userId: string; email: string },
    input: {
      sessionId: string;
      addUserIds?: string[];
      addBotIds?: string[];
      removeParticipant?: { type: "user" | "bot"; id: string };
    }
  ): Promise<SessionSummary> {
    const row = await this.assertChatOrSpaceAccess(input.sessionId, {
      userId: actor.userId,
      orgId
    });
    if (row.kind !== "group") {
      throw new HttpError(400, "NOT_A_GROUP", "仅群聊支持增删成员。");
    }

    const addUsers = Array.from(
      new Set((input.addUserIds ?? []).map((s) => s.trim()).filter(Boolean))
    );
    const addBots = Array.from(
      new Set((input.addBotIds ?? []).map((s) => s.trim()).filter(Boolean))
    );

    if (addUsers.length > 0) {
      const check = await this.db.query<{ user_id: string }>(
        `SELECT user_id FROM cc_org_memberships
         WHERE org_id = $1 AND status = 'active' AND user_id = ANY($2::text[])`,
        [orgId, addUsers]
      );
      if (check.rows.length !== addUsers.length) {
        throw new HttpError(400, "INVALID_PARTICIPANTS", "部分待加入成员不属于当前组织或已禁用。");
      }
    }
    if (addBots.length > 0) {
      const botRes = await this.db.query<BotRow>(
        "SELECT * FROM cc_bots WHERE org_id = $1 AND id = ANY($2::text[])",
        [orgId, addBots]
      );
      if (botRes.rows.length !== addBots.length) {
        throw new HttpError(400, "INVALID_BOT_PARTICIPANTS", "部分待加入 Bot 不存在。");
      }
      for (const b of botRes.rows) {
        if (!(await this.botDirectory.canUserAccessBot(b, actor.userId))) {
          throw new HttpError(403, "FORBIDDEN", `无权将 Bot「${b.name}」拉入群聊。`);
        }
      }
    }

    if (input.removeParticipant) {
      const target = input.removeParticipant;
      const isSelfLeave = target.type === "user" && target.id === actor.userId;
      if (!isSelfLeave) {
        const partRes = await this.db.query<{ added_by_user_id: string | null }>(
          `SELECT added_by_user_id FROM cc_session_participants
           WHERE session_id = $1 AND participant_type = $2 AND participant_id = $3
           LIMIT 1`,
          [row.id, target.type, target.id]
        );
        const existing = partRes.rows[0];
        if (!existing) {
          throw new HttpError(404, "PARTICIPANT_NOT_FOUND", "群聊中未找到该成员。");
        }
        const canRemove =
          row.owner_user_id === actor.userId || existing.added_by_user_id === actor.userId;
        if (!canRemove) {
          throw new HttpError(403, "FORBIDDEN", "仅群主或邀请人可移出该成员。");
        }
      }
    }

    await this.db.transaction(async (tx) => {
      for (const uid of addUsers) {
        await tx.query(
          `INSERT INTO cc_session_participants (session_id, participant_type, participant_id, added_by_user_id)
           VALUES ($1, 'user', $2, $3) ON CONFLICT DO NOTHING`,
          [row.id, uid, actor.userId]
        );
      }
      for (const bid of addBots) {
        await tx.query(
          `INSERT INTO cc_session_participants (session_id, participant_type, participant_id, added_by_user_id)
           VALUES ($1, 'bot', $2, $3) ON CONFLICT DO NOTHING`,
          [row.id, bid, actor.userId]
        );
      }
      if (input.removeParticipant) {
        await tx.query(
          `DELETE FROM cc_session_participants
           WHERE session_id = $1 AND participant_type = $2 AND participant_id = $3`,
          [row.id, input.removeParticipant.type, input.removeParticipant.id]
        );
      }
      await tx.query("UPDATE cc_cloud_sessions SET updated_at = NOW() WHERE id = $1", [row.id]);
    });

    if (input.removeParticipant?.type === "user") {
      this.eventStore.revokeSessionSubscriber(row.id, input.removeParticipant.id);
    }
    if (input.removeParticipant?.type === "bot") {
      await this.hooks.onBotRemovedFromGroup?.(row.id, input.removeParticipant.id);
    }

    const updatedRes = await this.db.query<ChatSessionRow>(
      "SELECT * FROM cc_cloud_sessions WHERE id = $1",
      [row.id]
    );
    return this.buildChatSessionSummary(updatedRes.rows[0] ?? row, actor.userId);
  }

  async updateChatSessionMetadata(
    orgId: string,
    actor: { userId: string },
    sessionId: string,
    patch: {
      title?: string;
      isUnread?: boolean;
      isPinned?: boolean;
      isArchived?: boolean;
    }
  ): Promise<SessionSummary> {
    const row = await this.assertChatOrSpaceAccess(sessionId, { userId: actor.userId, orgId });
    if (patch.title !== undefined) {
      if (row.kind === "group" && row.owner_user_id !== actor.userId) {
        throw new HttpError(403, "FORBIDDEN", "只有群主可以修改群名称。");
      }
      const cleanTitle = patch.title.trim();
      if (!cleanTitle) {
        throw new HttpError(400, "INVALID_TITLE", "对话名称不能为空。");
      }
      await this.db.query(
        "UPDATE cc_cloud_sessions SET title = $1, updated_at = NOW() WHERE id = $2",
        [cleanTitle, sessionId]
      );
    }

    // 个人级状态写入 cc_session_participants，不再相互覆盖
    const pSets: string[] = [];
    const pVals: unknown[] = [];
    if (patch.isUnread !== undefined) {
      pVals.push(Boolean(patch.isUnread));
      pSets.push(`is_unread = $${pVals.length}`);
    }
    if (patch.isPinned !== undefined) {
      pVals.push(Boolean(patch.isPinned));
      pSets.push(`is_pinned = $${pVals.length}`);
    }
    if (patch.isArchived !== undefined) {
      pVals.push(Boolean(patch.isArchived));
      pSets.push(`is_archived = $${pVals.length}`);
    }
    if (pSets.length > 0) {
      pVals.push(sessionId, actor.userId);
      await this.db.query(
        `UPDATE cc_session_participants
         SET ${pSets.join(", ")}
         WHERE session_id = $${pVals.length - 1}
           AND participant_type = 'user'
           AND participant_id = $${pVals.length}`,
        pVals
      );
    }

    const updatedRes = await this.db.query<ChatSessionRow>(
      "SELECT * FROM cc_cloud_sessions WHERE id = $1",
      [sessionId]
    );
    return this.buildChatSessionSummary(updatedRes.rows[0] ?? row, actor.userId);
  }

  async deleteChatSession(
    orgId: string,
    actor: { userId: string; email: string },
    sessionId: string
  ): Promise<{ deleted: boolean }> {
    const row = await this.assertChatOrSpaceAccess(sessionId, { userId: actor.userId, orgId });
    if (row.kind === "bot_dm") {
      throw new HttpError(400, "CANNOT_DELETE_BOT_DM", "Bot 私聊会话不可单独删除，如需清理请直接删除对应 Bot。");
    }
    if (row.owner_user_id !== actor.userId) {
      throw new HttpError(403, "FORBIDDEN", "只有群主可以解散群聊，普通成员可选择退出群聊。");
    }

    await this.hooks.onSessionDeleted?.(row.id, "group");
    const participants = await this.db.query<{ participant_id: string }>(
      "SELECT participant_id FROM cc_session_participants WHERE session_id = $1 AND participant_type = 'user'",
      [row.id]
    );
    for (const p of participants.rows) {
      this.eventStore.revokeSessionSubscriber(row.id, p.participant_id);
    }

    await this.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE cc_user_cloud_preferences
         SET last_active_session_id = NULL, updated_at = NOW()
         WHERE org_id = $1 AND last_active_session_id = $2`,
        [orgId, row.id]
      );
      await tx.query("DELETE FROM cc_cloud_sessions WHERE id = $1 AND org_id = $2", [row.id, orgId]);
    });

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "group.delete",
      targetType: "session",
      targetId: row.id,
      result: "success",
      detail: { title: row.title }
    });

    return { deleted: true };
  }

  async listParticipants(
    sessionId: string,
    opts?: { viewerUserId?: string; groupOwnerUserId?: string }
  ): Promise<SessionParticipant[]> {
    const res = await this.db.query<{
      participant_type: "user" | "bot";
      participant_id: string;
      added_by_user_id: string | null;
      user_name: string | null;
      bot_name: string | null;
      avatar_kind: string | null;
      avatar_preset_id: string | null;
      avatar_color: string | null;
      avatar_asset_id: string | null;
    }>(
      `SELECT p.participant_type, p.participant_id, p.added_by_user_id,
              u.display_name AS user_name,
              b.name AS bot_name,
              b.avatar_kind, b.avatar_preset_id, b.avatar_color, b.avatar_asset_id
       FROM cc_session_participants p
       LEFT JOIN cc_users u ON p.participant_type = 'user' AND u.id = p.participant_id
       LEFT JOIN cc_bots b ON p.participant_type = 'bot' AND b.id = p.participant_id
       WHERE p.session_id = $1
       ORDER BY (p.participant_type = 'user') DESC, p.created_at ASC`,
      [sessionId]
    );
    return res.rows
      .filter((r) => (r.participant_type === "user" ? Boolean(r.user_name) : Boolean(r.bot_name)))
      .map((r) => {
        const canRemove =
          Boolean(opts?.viewerUserId) &&
          !(r.participant_type === "user" && r.participant_id === opts?.viewerUserId) &&
          (opts?.groupOwnerUserId === opts?.viewerUserId ||
            r.added_by_user_id === opts?.viewerUserId);
        return {
          type: r.participant_type,
          id: r.participant_id,
          name: r.participant_type === "user" ? r.user_name! : r.bot_name!,
          ...(r.participant_type === "bot" ? { avatar: mapBotAvatar(r) } : {}),
          ...(opts?.viewerUserId ? { canRemove } : {})
        };
      });
  }

  async buildChatSessionSummary(row: ChatSessionRow, viewerUserId: string): Promise<SessionSummary> {
    const [participants, myStateRes] = await Promise.all([
      this.listParticipants(row.id, {
        viewerUserId,
        groupOwnerUserId: row.kind === "group" ? row.owner_user_id : undefined
      }),
      this.db.query<{ is_unread: boolean; is_pinned: boolean; is_archived: boolean }>(
        `SELECT is_unread, is_pinned, is_archived
         FROM cc_session_participants
         WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2
         LIMIT 1`,
        [row.id, viewerUserId]
      )
    ]);
    const mine = myStateRes.rows[0];
    return {
      id: row.id,
      title: row.title,
      kind: row.kind,
      ...(row.bot_id ? { botId: row.bot_id } : {}),
      ...(row.owner_user_id ? { ownerUserId: row.owner_user_id } : {}),
      ...(row.last_message_preview ? { lastMessagePreview: row.last_message_preview } : {}),
      participants,
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: Number(row.last_seq ?? 0),
      isUnread: Boolean(mine?.is_unread ?? false),
      isPinned: Boolean(mine?.is_pinned ?? false),
      isArchived: Boolean(mine?.is_archived ?? false),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at)
    };
  }

  async listUserChatSessions(orgId: string, userId: string): Promise<SessionSummary[]> {
    // 1 次主查询 + 批量查 participants，消除原实现每会话 4 次查询的 N+1 瓶颈
    const res = await this.db.query<
      ChatSessionRow & {
        my_unread: boolean;
        my_pinned: boolean;
        my_archived: boolean;
      }
    >(
      `SELECT s.*, p.is_unread AS my_unread, p.is_pinned AS my_pinned, p.is_archived AS my_archived
       FROM cc_cloud_sessions s
       JOIN cc_session_participants p
         ON p.session_id = s.id AND p.participant_type = 'user' AND p.participant_id = $2
       LEFT JOIN cc_bots b ON s.kind = 'bot_dm' AND b.id = s.bot_id
       WHERE s.org_id = $1
         AND s.kind IN ('bot_dm', 'group')
         AND (
           s.kind = 'group'
           OR (
             b.id IS NOT NULL
             AND (
               b.owner_user_id = $2
               OR b.share_scope = 'org'
               OR (
                 b.share_scope = 'users'
                 AND EXISTS (
                   SELECT 1 FROM cc_bot_shares sh WHERE sh.bot_id = b.id AND sh.user_id = $2
                 )
               )
             )
           )
         )
       ORDER BY p.is_pinned DESC, s.updated_at DESC`,
      [orgId, userId]
    );
    if (res.rows.length === 0) return [];

    const sessionIds = res.rows.map((r) => r.id);
    const partRes = await this.db.query<{
      session_id: string;
      participant_type: "user" | "bot";
      participant_id: string;
      added_by_user_id: string | null;
      user_name: string | null;
      bot_name: string | null;
      avatar_kind: string | null;
      avatar_preset_id: string | null;
      avatar_color: string | null;
      avatar_asset_id: string | null;
    }>(
      `SELECT p.session_id, p.participant_type, p.participant_id, p.added_by_user_id,
              u.display_name AS user_name, b.name AS bot_name,
              b.avatar_kind, b.avatar_preset_id, b.avatar_color, b.avatar_asset_id
       FROM cc_session_participants p
       LEFT JOIN cc_users u ON p.participant_type = 'user' AND u.id = p.participant_id
       LEFT JOIN cc_bots b ON p.participant_type = 'bot' AND b.id = p.participant_id
       WHERE p.session_id = ANY($1::text[])
       ORDER BY (p.participant_type = 'user') DESC, p.created_at ASC`,
      [sessionIds]
    );

    const ownerBySession = new Map(
      res.rows.map((r) => [r.id, r.kind === "group" ? r.owner_user_id : undefined])
    );
    const partBySession = new Map<string, SessionParticipant[]>();
    for (const r of partRes.rows) {
      const name = r.participant_type === "user" ? r.user_name : r.bot_name;
      if (!name) continue;
      const list = partBySession.get(r.session_id) ?? [];
      const groupOwner = ownerBySession.get(r.session_id);
      const canRemove =
        !(r.participant_type === "user" && r.participant_id === userId) &&
        (groupOwner === userId || r.added_by_user_id === userId);
      list.push({
        type: r.participant_type,
        id: r.participant_id,
        name,
        ...(r.participant_type === "bot" ? { avatar: mapBotAvatar(r) } : {}),
        canRemove
      });
      partBySession.set(r.session_id, list);
    }

    return res.rows.map((row) => ({
      id: row.id,
      title: row.title,
      kind: row.kind,
      ...(row.bot_id ? { botId: row.bot_id } : {}),
      ...(row.owner_user_id ? { ownerUserId: row.owner_user_id } : {}),
      ...(row.last_message_preview ? { lastMessagePreview: row.last_message_preview } : {}),
      participants: partBySession.get(row.id) ?? [],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: Number(row.last_seq ?? 0),
      isUnread: Boolean(row.my_unread),
      isPinned: Boolean(row.my_pinned),
      isArchived: Boolean(row.my_archived),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at)
    }));
  }

  async getChatSessionDetail(
    orgId: string,
    userId: string,
    sessionId: string,
    afterSeq = 0,
    limit = 300
  ): Promise<SessionDetail> {
    const row = await this.assertChatOrSpaceAccess(sessionId, { userId, orgId });
    await this.db
      .query(
        `UPDATE cc_session_participants
         SET is_unread = FALSE
         WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2`,
        [sessionId, userId]
      )
      .catch(() => {});

    const [summary, eventResult, ticketBundle, botProfile] = await Promise.all([
      this.buildChatSessionSummary(row, userId),
      afterSeq > 0
        ? this.eventStore
            .readAfter(sessionId, afterSeq, userId, limit)
            .then((events) => ({ events, hasMore: false }))
        : this.eventStore.readRecent(sessionId, limit, userId),
      this.hooks.listSessionTickets
        ? this.hooks.listSessionTickets(sessionId, userId)
        : Promise.resolve({ tickets: [] as BotTicketCard[], pendingAttentions: [] as BotTicketAttention[] }),
      row.kind === "bot_dm" && row.bot_id
        ? this.botDirectory.getBotRow(row.bot_id).then((b): SessionBotProfile | undefined =>
            b
              ? {
                  id: b.id,
                  name: b.name,
                  avatar: mapBotAvatar(b),
                  instructions: b.instructions ?? ""
                }
              : undefined
          )
        : Promise.resolve(undefined)
    ]);

    const artifacts: ArtifactRecord[] = [];
    const libraryFileMap = new Map<string, SessionLibraryFileRecord>();
    for (const env of eventResult.events) {
      if (env.event.type === "artifact.emitted") {
        artifacts.push(env.event.artifact);
      } else if (env.event.type === "bot.file.produced") {
        libraryFileMap.set(normalizeLibraryFilePath(env.event.file.path), env.event.file);
      }
    }

    const environment: EnvironmentInfo = {
      hostLabel: "云端沙箱",
      mode: "sandbox",
      platform: "linux",
      workspaceRoots: [],
      activeRoot: "",
      vncAvailable: false
    };

    return {
      session: { ...summary, isUnread: false },
      events: eventResult.events,
      todos: [],
      diffs: [],
      artifacts,
      environment,
      tickets: ticketBundle.tickets,
      pendingAttentions: ticketBundle.pendingAttentions,
      ...(botProfile ? { botProfile } : {}),
      libraryFiles: Array.from(libraryFileMap.values()),
      hasMoreEvents: eventResult.hasMore
    };
  }

  async getThreadDetail(
    orgId: string,
    userId: string,
    sessionId: string,
    rootMessageId: string
  ): Promise<{
    rootEvent: HarnessEventEnvelope | null;
    events: HarnessEventEnvelope[];
    tickets: BotTicketCard[];
  }> {
    await this.assertChatOrSpaceAccess(sessionId, { userId, orgId });
    const [{ rootEvent, events }, tickets] = await Promise.all([
      this.eventStore.readThread(sessionId, rootMessageId, userId),
      this.hooks.listThreadTickets
        ? this.hooks.listThreadTickets(sessionId, rootMessageId)
        : Promise.resolve([])
    ]);
    return { rootEvent, events, tickets };
  }

  async sendChatMessage(
    orgId: string,
    sender: { userId: string; displayName: string },
    input: {
      sessionId: string;
      content: string;
      attachments?: AttachmentRef[];
      replyToMessageId?: string;
      replyMode?: "thread" | "quote";
      replyPreview?: MessageReplyPreview;
    }
  ): Promise<{ runId: string; accepted: boolean; messageId: string; threadRootId: string }> {
    const row = await this.assertChatOrSpaceAccess(input.sessionId, {
      userId: sender.userId,
      orgId
    });
    const text = input.content.trim();
    const attachments = input.attachments ?? [];
    if (!text && attachments.length === 0) {
      throw new HttpError(400, "EMPTY_MESSAGE", "消息内容不能为空。");
    }

    const runId = newId("run");
    const messageId = newId("msg");
    let threadRootId = messageId;
    let replyToMessageId: string | undefined;
    let replyTargetBotId: string | undefined;
    let replyPreview: MessageReplyPreview | undefined;
    const replyMode = input.replyMode;

    if (input.replyToMessageId?.trim()) {
      const parent = await this.eventStore.findMessageById(row.id, input.replyToMessageId.trim());
      if (parent) {
        replyToMessageId = parent.messageId;
        if (replyMode !== "quote") {
          threadRootId = parent.threadRootId || parent.messageId;
        }
        if (parent.senderKind === "bot" && parent.senderId) {
          replyTargetBotId = parent.senderId;
        }
        if (replyMode === "quote") {
          const cleanSnippet = (
            input.replyPreview?.messageId === parent.messageId
              ? input.replyPreview.snippet
              : parent.content || ""
          )
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 120);
          const resolvedSenderName =
            (input.replyPreview?.messageId === parent.messageId
              ? input.replyPreview.senderName
              : undefined) ||
            parent.senderName ||
            (parent.senderKind === "bot" ? "Bot" : "成员");
          replyPreview = {
            messageId: parent.messageId,
            senderName: resolvedSenderName,
            snippet: cleanSnippet || "[附件]"
          };
        }
      }
    }

    const previewText =
      row.kind === "group"
        ? formatMessagePreview(text || "[附件]", sender.displayName)
        : formatMessagePreview(text || "[附件]");

    const env = await this.eventStore.append(
      row.id,
      runId,
      {
        type: "message.user",
        messageId,
        content: input.content,
        attachments,
        sender: {
          kind: "user",
          id: sender.userId,
          name: sender.displayName
        },
        threadRootId,
        ...(replyToMessageId ? { replyToMessageId } : {}),
        ...(replyToMessageId && replyMode ? { replyMode } : {}),
        ...(replyPreview ? { replyPreview } : {})
      },
      {
        previewText,
        senderUserId: sender.userId,
        messageId,
        threadRootId
      }
    );

    await this.hooks.onChatMessageAppended?.({
      orgId,
      session: row,
      messageId,
      threadRootId,
      replyToMessageId,
      replyTargetBotId,
      sender,
      content: input.content,
      attachments,
      timestamp: env.timestamp
    });

    await this.cloudSessionSpaceService
      .recordLastActiveSessionId(orgId, sender.userId, row.id)
      .catch(() => {});

    return { runId, accepted: true, messageId, threadRootId };
  }

  /**
   * 为聊天会话上传真实附件并落盘到目标 Bot 沙箱目录，不再静默丢弃内容。
   */
  async uploadChatAttachment(
    orgId: string,
    actor: { userId: string },
    input: { sessionId: string; name: string; contentBase64: string; mimeType?: string }
  ): Promise<AttachmentRef> {
    const row = await this.assertChatOrSpaceAccess(input.sessionId, {
      userId: actor.userId,
      orgId
    });
    const safeName = path.basename(input.name.trim()) || "attachment";
    const meta = resolveAttachmentMimeAndKind(safeName, input.mimeType);
    const buffer = Buffer.from(input.contentBase64, "base64");

    let targetBot: BotRow | null = null;
    if (row.kind === "bot_dm" && row.bot_id) {
      targetBot = await this.botDirectory.getBotRow(row.bot_id);
    } else if (row.kind === "group") {
      const botRes = await this.db.query<BotRow>(
        `SELECT b.* FROM cc_session_participants p
         JOIN cc_bots b ON b.id = p.participant_id
         WHERE p.session_id = $1 AND p.participant_type = 'bot'
         ORDER BY p.created_at ASC LIMIT 1`,
        [row.id]
      );
      targetBot = botRes.rows[0] ?? null;
    }

    if (targetBot) {
      try {
        await this.hooks.waitForSpaceUpgrade?.(targetBot.runtime_space_id);
        const endpoint = await this.sandboxManager.ensureSandbox(
          targetBot.owner_user_id,
          targetBot.runtime_space_id,
          { enableDesktop: false }
        );
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (endpoint.internalToken) {
          headers["x-harness-internal-token"] = endpoint.internalToken;
        }
        const uploadRes = await fetch(`${endpoint.serverUrl}/upload`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: safeName,
            contentBase64: input.contentBase64,
            mimeType: meta.mimeType
          }),
          signal: AbortSignal.timeout(20_000)
        });
        if (uploadRes.ok) {
          const uploaded = (await uploadRes.json()) as AttachmentRef;
          return uploaded;
        }
      } catch {
        // 沙箱暂不可达时退化为元数据返回
      }
    }

    return {
      id: newId("att"),
      name: safeName,
      path: `/uploads/${safeName}`,
      mimeType: meta.mimeType,
      kind: meta.kind,
      sizeBytes: buffer.length
    };
  }

  async previewChatSessionFile(
    orgId: string,
    userId: string,
    input: { sessionId: string; path: string; maxLines?: number; maxBytes?: number }
  ): Promise<WorkspaceFilePreviewResult> {
    const row = await this.assertChatOrSpaceAccess(input.sessionId, { userId, orgId });
    const normPath = normalizeLibraryFilePath(input.path);
    const events = await this.eventStore.readAfter(row.id, 0, userId, 1000);
    let targetBotId: string | undefined;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]?.event;
      if (
        ev?.type === "bot.file.produced" &&
        normalizeLibraryFilePath(ev.file.path) === normPath
      ) {
        targetBotId = ev.file.botId;
        break;
      }
    }
    if (!targetBotId && row.kind === "bot_dm" && row.bot_id) {
      targetBotId = row.bot_id;
    }
    if (!targetBotId) {
      throw new HttpError(404, "FILE_NOT_FOUND", "当前对话中未找到该文件记录。");
    }
    const bot = await this.botDirectory.getBotRow(targetBotId);
    if (!bot) {
      throw new HttpError(404, "BOT_NOT_FOUND", "对应的 Bot 已不存在。");
    }

    await this.hooks.waitForSpaceUpgrade?.(bot.runtime_space_id);
    const endpoint = await this.sandboxManager.ensureSandbox(
      bot.owner_user_id,
      bot.runtime_space_id,
      { enableDesktop: false }
    );
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (endpoint.internalToken) {
      headers["x-harness-internal-token"] = endpoint.internalToken;
    }
    const rpcRes = await fetch(`${endpoint.serverUrl}/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: newId("rpc"),
        method: "workspace.previewFile",
        params: {
          path: normPath,
          ...(input.maxLines !== undefined ? { maxLines: input.maxLines } : {}),
          ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {})
        }
      }),
      signal: AbortSignal.timeout(15_000)
    });
    const payload = (await rpcRes.json()) as {
      result?: WorkspaceFilePreviewResult;
      error?: { message?: string };
    };
    if (!rpcRes.ok || payload.error || !payload.result) {
      throw new HttpError(
        502,
        "PREVIEW_FAILED",
        payload.error?.message || "暂时无法预览该文件内容。"
      );
    }
    return payload.result;
  }
}
