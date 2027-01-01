import path from "node:path";
import {
  aggregateSessionSearchHits,
  classifyLibraryCategoryFromPath,
  collapseLatestFinalFiles,
  filterFinalArtifacts,
  hitKindMatchesScope,
  inferPreviewFileKindFromFilename,
  isExcludedLibraryFilePath,
  isFinalArtifact,
  matchesSearchText,
  normalizeLibraryFilePath,
  resolveArtifactDeliverableKey,
  resolveAttachmentMimeAndKind,
  resolveEffectiveFileMimeType,
  tokenizeSearchTerms,
  XLSX_MIME_TYPE,
  type ArtifactRecord,
  type AttachmentRef,
  type BotTicketAttention,
  type BotTicketCard,
  type EnvironmentInfo,
  type HarnessEvent,
  type HarnessEventEnvelope,
  type MessageReplyPreview,
  type SearchableSessionDoc,
  type SessionBotProfile,
  type SessionDetail,
  type SessionLibraryFileRecord,
  type SessionParticipant,
  type SessionSearchParams,
  type SessionSearchResponse,
  type SessionSummary,
  type WorkspaceFilePreviewResult
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase } from "../db/client.js";
import {
  DEFAULT_SPREADSHEET_PREVIEW_MAX_BYTES,
  parseXlsxPreview
} from "@tracking-harness/harness-server";
import { HttpError, newId, toIso } from "../errors.js";
import type { ISandboxLifecycleManager } from "../sandbox-manager.js";
import type { AuditService } from "../services/audit-service.js";
import type { CloudSessionSpaceService } from "../services/cloud-session-space-service.js";
import type { BotDirectoryService } from "./bot-directory-service.js";
import type { ChatEventStore } from "./chat-event-store.js";
import {
  buildUserDmPairKey,
  formatMessagePreview,
  isBotDisabled,
  mapBotAvatar,
  mapUserAvatar,
  parseJsonValue,
  type BotRow,
  type ChatSessionRow
} from "./types.js";

const CHAT_ATTACHMENT_MAX_BYTES = 100 * 1024 * 1024;
export const CHAT_ATTACHMENT_PATH_RE = /^\/chat-attachments\/(att_[a-zA-Z0-9_-]+)\//;
const TEXT_PREVIEW_EXT_RE =
  /\.(?:txt|md|markdown|mdx|json|jsonl|yaml|yml|toml|ini|env|csv|tsv|xml|html|htm|css|scss|less|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|c|cc|cpp|h|hpp|sh|bash|zsh|ps1|sql|log|svg)$/i;

export function isTextPreviewableAttachment(name: string, mimeType: string): boolean {
  const cleanMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    cleanMime.startsWith("text/") ||
    cleanMime === "application/json" ||
    cleanMime === "application/xml" ||
    cleanMime === "application/javascript" ||
    cleanMime === "application/typescript" ||
    cleanMime === "application/x-yaml" ||
    cleanMime === "application/yaml" ||
    cleanMime === "image/svg+xml"
  ) {
    return true;
  }
  return TEXT_PREVIEW_EXT_RE.test(name);
}

interface RawSessionParticipantRow extends Record<string, unknown> {
  session_id: string;
  participant_type: "user" | "bot";
  participant_id: string;
  added_by_user_id: string | null;
  user_name: string | null;
  user_avatar_kind: string | null;
  user_avatar_preset_id: string | null;
  user_avatar_color: string | null;
  user_avatar_asset_id: string | null;
  user_status: string | null;
  member_status: string | null;
  bot_name: string | null;
  bot_status: string | null;
  avatar_kind: string | null;
  avatar_preset_id: string | null;
  avatar_color: string | null;
  avatar_asset_id: string | null;
}

function isActiveParticipantRow(r: RawSessionParticipantRow): boolean {
  if (r.participant_type === "user") {
    return Boolean(r.user_name) && r.user_status === "active" && r.member_status === "active";
  }
  return Boolean(r.bot_name) && r.bot_status === "active";
}

function resolveUserDmPeerRow(
  rawRows: readonly RawSessionParticipantRow[],
  viewerUserId: string
): RawSessionParticipantRow | undefined {
  return rawRows.find((r) => r.participant_type === "user" && r.participant_id !== viewerUserId);
}

function resolveChatSessionTitle(
  row: ChatSessionRow,
  rawRows: readonly RawSessionParticipantRow[],
  viewerUserId: string
): string {
  if (row.kind === "user_dm") {
    const peer = resolveUserDmPeerRow(rawRows, viewerUserId);
    if (peer?.user_name) {
      return peer.user_name;
    }
  }
  return row.title;
}

function isUserDmReadOnly(
  row: ChatSessionRow,
  rawRows: readonly RawSessionParticipantRow[],
  viewerUserId: string
): boolean {
  if (row.kind !== "user_dm") return false;
  const peer = resolveUserDmPeerRow(rawRows, viewerUserId);
  return !peer || !isActiveParticipantRow(peer);
}

function mapActiveParticipants(
  rawRows: readonly RawSessionParticipantRow[],
  opts?: { viewerUserId?: string; groupOwnerUserId?: string; alwaysIncludeCanRemove?: boolean }
): SessionParticipant[] {
  return rawRows.filter(isActiveParticipantRow).map((r) => {
    const canRemove =
      Boolean(opts?.groupOwnerUserId) &&
      Boolean(opts?.viewerUserId) &&
      !(r.participant_type === "user" && r.participant_id === opts?.viewerUserId) &&
      (opts?.groupOwnerUserId === opts?.viewerUserId ||
        r.added_by_user_id === opts?.viewerUserId);
    return {
      type: r.participant_type,
      id: r.participant_id,
      name: r.participant_type === "user" ? r.user_name! : r.bot_name!,
      ...(r.participant_type === "bot"
        ? { avatar: mapBotAvatar(r) }
        : {
            avatar: mapUserAvatar({
              avatar_kind: r.user_avatar_kind,
              avatar_preset_id: r.user_avatar_preset_id,
              avatar_color: r.user_avatar_color,
              avatar_asset_id: r.user_avatar_asset_id
            })
          }),
      ...(opts?.alwaysIncludeCanRemove || opts?.viewerUserId ? { canRemove } : {})
    };
  });
}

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
    return kind === "bot_dm" || kind === "user_dm" || kind === "group";
  }

  async getParticipantClearedBeforeSeq(sessionId: string, userId: string): Promise<number> {
    const res = await this.db.query<{ cleared_before_seq: number | null }>(
      `SELECT cleared_before_seq
       FROM cc_session_participants
       WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2
       LIMIT 1`,
      [sessionId, userId]
    );
    return Math.max(0, Number(res.rows[0]?.cleared_before_seq ?? 0));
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
    if (!row || (row.kind !== "bot_dm" && row.kind !== "user_dm" && row.kind !== "group")) {
      throw new HttpError(404, "SESSION_NOT_FOUND", "未找到对应的云端对话。");
    }
    if (row.kind === "bot_dm") {
      if (row.owner_user_id !== actor.userId) {
        throw new HttpError(403, "BOT_DM_REVOKED", "无权访问该私聊对话。");
      }
      if (row.bot_id) {
        const bot = await this.botDirectory.getBotRow(row.bot_id);
        if (!bot || bot.owner_user_id !== actor.userId) {
          throw new HttpError(403, "BOT_DM_REVOKED", "无权访问该私聊对话。");
        }
        if (isBotDisabled(bot)) {
          throw new HttpError(403, "BOT_DISABLED", "该 Bot 已被组织管理员停用，无法继续对话。");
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
      throw new HttpError(
        403,
        "FORBIDDEN",
        row.kind === "user_dm" ? "无权访问该私聊对话。" : "你不是该群聊的成员。"
      );
    }
    return row;
  }

  /**
   * 幂等打开当前用户自有 Bot 的一对一会话（bot_dm）；非所属人禁止发起或打开私聊。
   * @author ding.shichen
   */
  async openOrCreateBotDmSession(
    orgId: string,
    actor: { userId: string },
    botId: string
  ): Promise<SessionSummary> {
    const cleanBotId = botId.trim();
    if (!cleanBotId) {
      throw new HttpError(400, "INVALID_BOT_ID", "缺少 Bot 标识。");
    }
    const bot = await this.botDirectory.getBotRow(cleanBotId);
    if (!bot || bot.org_id !== orgId) {
      throw new HttpError(404, "BOT_NOT_FOUND", "未找到对应的 Bot。");
    }
    if (bot.owner_user_id !== actor.userId) {
      throw new HttpError(403, "FORBIDDEN", "仅 Bot 创建者可与其一对一对话。");
    }
    if (isBotDisabled(bot)) {
      throw new HttpError(403, "BOT_DISABLED", "该 Bot 已被组织管理员停用，无法发起对话。");
    }
    const dmSessionId = await this.botDirectory.ensureUserBotDmSession(orgId, actor.userId, bot);
    const dmRowRes = await this.db.query<ChatSessionRow>(
      "SELECT * FROM cc_cloud_sessions WHERE id = $1 AND org_id = $2 LIMIT 1",
      [dmSessionId, orgId]
    );
    const dmRow = dmRowRes.rows[0];
    if (!dmRow) {
      throw new HttpError(404, "SESSION_NOT_FOUND", "未找到对应的 Bot 私聊会话。");
    }
    return this.buildChatSessionSummary(dmRow, actor.userId);
  }

  /**
   * 幂等打开或创建同组织内两位活跃成员的一对一即时通讯会话（user_dm）。
   * 首次新建尚未发送消息前，仅对发起方可见；对方将在收到首条消息或主动打开时显现。
   * @author ding.shichen
   */
  async openOrCreateUserDmSession(
    orgId: string,
    actor: { userId: string; email: string; displayName: string },
    peerUserId: string
  ): Promise<SessionSummary> {
    const cleanPeerId = peerUserId.trim();
    if (!cleanPeerId) {
      throw new HttpError(400, "INVALID_PARTICIPANTS", "缺少对话成员标识。");
    }
    if (cleanPeerId === actor.userId) {
      throw new HttpError(400, "INVALID_PARTICIPANTS", "不能与自己发起一对一对话。");
    }

    const peerRes = await this.db.query<{ user_id: string; display_name: string }>(
      `SELECT m.user_id, u.display_name
       FROM cc_org_memberships m
       JOIN cc_users u ON u.id = m.user_id
       WHERE m.org_id = $1
         AND m.user_id = $2
         AND m.status = 'active'
         AND u.status = 'active'
       LIMIT 1`,
      [orgId, cleanPeerId]
    );
    const peer = peerRes.rows[0];
    if (!peer) {
      throw new HttpError(404, "MEMBER_NOT_FOUND", "未找到可对话的组织成员。");
    }

    const pairKey = buildUserDmPairKey(actor.userId, cleanPeerId);
    const peerName = peer.display_name || peer.user_id;

    const { row, created } = await this.db.transaction(async (tx) => {
      const existingRes = await tx.query<ChatSessionRow>(
        `SELECT * FROM cc_cloud_sessions
         WHERE org_id = $1 AND kind = 'user_dm' AND dm_pair_key = $2
         LIMIT 1`,
        [orgId, pairKey]
      );
      let sessionRow = existingRes.rows[0];
      let isNew = false;

      if (!sessionRow) {
        const newSessionId = newId("sess");
        const insertedRes = await tx.query<ChatSessionRow>(
          `INSERT INTO cc_cloud_sessions (
             id, org_id, owner_user_id, title, kind, dm_pair_key, session_status, space_status
           ) VALUES ($1, $2, $3, $4, 'user_dm', $5, 'idle', 'stopped')
           ON CONFLICT (org_id, dm_pair_key) WHERE kind = 'user_dm' AND dm_pair_key IS NOT NULL DO NOTHING
           RETURNING *`,
          [newSessionId, orgId, actor.userId, peerName, pairKey]
        );
        if (insertedRes.rows[0]) {
          sessionRow = insertedRes.rows[0];
          isNew = true;
        } else {
          const fallbackRes = await tx.query<ChatSessionRow>(
            `SELECT * FROM cc_cloud_sessions
             WHERE org_id = $1 AND kind = 'user_dm' AND dm_pair_key = $2
             LIMIT 1`,
            [orgId, pairKey]
          );
          sessionRow = fallbackRes.rows[0]!;
        }
      }

      await tx.query(
        `INSERT INTO cc_session_participants (
           session_id, participant_type, participant_id, added_by_user_id, is_hidden, is_archived
         ) VALUES ($1, 'user', $2, $3, FALSE, FALSE)
         ON CONFLICT (session_id, participant_type, participant_id)
         DO UPDATE SET is_hidden = FALSE, is_archived = FALSE`,
        [sessionRow.id, actor.userId, actor.userId]
      );

      await tx.query(
        `INSERT INTO cc_session_participants (
           session_id, participant_type, participant_id, added_by_user_id, is_hidden
         ) VALUES ($1, 'user', $2, $3, $4)
         ON CONFLICT (session_id, participant_type, participant_id) DO NOTHING`,
        [sessionRow.id, cleanPeerId, actor.userId, isNew]
      );

      return { row: sessionRow, created: isNew };
    });

    if (created) {
      await this.audit.record({
        orgId,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        action: "user_dm.create",
        targetType: "session",
        targetId: row.id,
        result: "success",
        detail: { peerUserId: cleanPeerId }
      });
    }

    return this.buildChatSessionSummary(row, actor.userId);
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
       WHERE m.org_id = $1 AND m.status = 'active' AND u.status = 'active' AND m.user_id = ANY($2::text[])`,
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
        if (isBotDisabled(botRow)) {
          throw new HttpError(403, "BOT_DISABLED", `Bot「${botRow.name}」已被组织管理员停用，无法加入群聊。`);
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
        `SELECT m.user_id
         FROM cc_org_memberships m
         JOIN cc_users u ON u.id = m.user_id
         WHERE m.org_id = $1 AND m.status = 'active' AND u.status = 'active' AND m.user_id = ANY($2::text[])`,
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
        if (isBotDisabled(b)) {
          throw new HttpError(403, "BOT_DISABLED", `Bot「${b.name}」已被组织管理员停用，无法加入群聊。`);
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
      isMuted?: boolean;
    }
  ): Promise<SessionSummary> {
    const row = await this.assertChatOrSpaceAccess(sessionId, { userId: actor.userId, orgId });
    if (patch.title !== undefined) {
      if (row.kind === "bot_dm" || row.kind === "user_dm") {
        throw new HttpError(400, "INVALID_TITLE", "一对一私聊不支持重命名。");
      }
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
    if (patch.isMuted !== undefined) {
      pVals.push(Boolean(patch.isMuted));
      pSets.push(`is_muted = $${pVals.length}`);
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
    if (row.kind === "user_dm") {
      const currentSeq = Math.max(0, Number(row.last_seq ?? 0));
      this.eventStore.revokeSessionSubscriber(row.id, actor.userId);
      await this.db.transaction(async (tx) => {
        await tx.query(
          `UPDATE cc_session_participants
           SET is_hidden = TRUE,
               cleared_before_seq = GREATEST(cleared_before_seq, $3),
               is_unread = FALSE,
               is_pinned = FALSE,
               is_archived = FALSE
           WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2`,
          [row.id, actor.userId, currentSeq]
        );
        await tx.query(
          `UPDATE cc_user_cloud_preferences
           SET last_active_session_id = NULL, updated_at = NOW()
           WHERE org_id = $1 AND user_id = $2 AND last_active_session_id = $3`,
          [orgId, actor.userId, row.id]
        );
      });
      await this.audit.record({
        orgId,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        action: "user_dm.delete_history",
        targetType: "session",
        targetId: row.id,
        result: "success",
        detail: { clearedBeforeSeq: currentSeq }
      });
      return { deleted: true };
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

  private async queryRawParticipants(sessionIds: string[]): Promise<RawSessionParticipantRow[]> {
    if (sessionIds.length === 0) return [];
    const res = await this.db.query<RawSessionParticipantRow>(
      `SELECT p.session_id, p.participant_type, p.participant_id, p.added_by_user_id,
              u.display_name AS user_name,
              u.avatar_kind AS user_avatar_kind,
              u.avatar_preset_id AS user_avatar_preset_id,
              u.avatar_color AS user_avatar_color,
              u.avatar_asset_id AS user_avatar_asset_id,
              u.status AS user_status,
              m.status AS member_status,
              b.name AS bot_name,
              b.status AS bot_status,
              b.avatar_kind, b.avatar_preset_id, b.avatar_color, b.avatar_asset_id
       FROM cc_session_participants p
       JOIN cc_cloud_sessions s ON s.id = p.session_id
       LEFT JOIN cc_users u ON p.participant_type = 'user' AND u.id = p.participant_id
       LEFT JOIN cc_org_memberships m
         ON p.participant_type = 'user' AND m.org_id = s.org_id AND m.user_id = p.participant_id
       LEFT JOIN cc_bots b ON p.participant_type = 'bot' AND b.id = p.participant_id
       WHERE p.session_id = ANY($1::text[])
       ORDER BY (p.participant_type = 'user') DESC, p.created_at ASC`,
      [sessionIds]
    );
    return res.rows;
  }

  private async isUserDmPeerActive(
    orgId: string,
    sessionId: string,
    viewerUserId: string
  ): Promise<boolean> {
    const res = await this.db.query<{ user_id: string }>(
      `SELECT p.participant_id AS user_id
       FROM cc_session_participants p
       JOIN cc_users u ON u.id = p.participant_id
       JOIN cc_org_memberships m ON m.org_id = $1 AND m.user_id = p.participant_id
       WHERE p.session_id = $2
         AND p.participant_type = 'user'
         AND p.participant_id <> $3
         AND u.status = 'active'
         AND m.status = 'active'
       LIMIT 1`,
      [orgId, sessionId, viewerUserId]
    );
    return Boolean(res.rows[0]);
  }

  async listParticipants(
    sessionId: string,
    opts?: { viewerUserId?: string; groupOwnerUserId?: string }
  ): Promise<SessionParticipant[]> {
    const rawRows = await this.queryRawParticipants([sessionId]);
    return mapActiveParticipants(rawRows, opts);
  }

  async buildChatSessionSummary(row: ChatSessionRow, viewerUserId: string): Promise<SessionSummary> {
    const [rawRows, myStateRes] = await Promise.all([
      this.queryRawParticipants([row.id]),
      this.db.query<{
        is_unread: boolean;
        is_pinned: boolean;
        is_archived: boolean;
        is_muted: boolean;
        cleared_before_seq: number | null;
      }>(
        `SELECT is_unread, is_pinned, is_archived, is_muted, cleared_before_seq
         FROM cc_session_participants
         WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2
         LIMIT 1`,
        [row.id, viewerUserId]
      )
    ]);
    const participants = mapActiveParticipants(rawRows, {
      viewerUserId,
      groupOwnerUserId: row.kind === "group" ? row.owner_user_id : undefined
    });
    const readOnly = isUserDmReadOnly(row, rawRows, viewerUserId);
    const mine = myStateRes.rows[0];
    const lastSeq = Number(row.last_seq ?? 0);
    const clearedBeforeSeq = Math.max(0, Number(mine?.cleared_before_seq ?? 0));
    const visiblePreview =
      lastSeq > clearedBeforeSeq && row.last_message_preview ? row.last_message_preview : undefined;
    return {
      id: row.id,
      title: resolveChatSessionTitle(row, rawRows, viewerUserId),
      kind: row.kind,
      ...(row.bot_id ? { botId: row.bot_id } : {}),
      ...(row.owner_user_id ? { ownerUserId: row.owner_user_id } : {}),
      ...(visiblePreview ? { lastMessagePreview: visiblePreview } : {}),
      participants,
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq,
      ...(readOnly ? { readOnly: true } : {}),
      isUnread: Boolean(mine?.is_unread ?? false),
      isPinned: Boolean(mine?.is_pinned ?? false),
      isArchived: Boolean(mine?.is_archived ?? false),
      isMuted: Boolean(mine?.is_muted ?? false),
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
        my_muted: boolean;
        my_cleared_before_seq: number | null;
      }
    >(
      `SELECT s.*, p.is_unread AS my_unread, p.is_pinned AS my_pinned,
              p.is_archived AS my_archived, p.is_muted AS my_muted,
              p.cleared_before_seq AS my_cleared_before_seq
       FROM cc_cloud_sessions s
       JOIN cc_session_participants p
         ON p.session_id = s.id AND p.participant_type = 'user' AND p.participant_id = $2
       LEFT JOIN cc_bots b ON s.kind = 'bot_dm' AND b.id = s.bot_id
       WHERE s.org_id = $1
         AND s.kind IN ('bot_dm', 'user_dm', 'group')
         AND p.is_hidden = FALSE
           AND (
             s.kind IN ('group', 'user_dm')
             OR (
               b.id IS NOT NULL
               AND b.status = 'active'
               AND b.owner_user_id = $2
               AND s.owner_user_id = $2
             )
           )
       ORDER BY p.is_pinned DESC, s.updated_at DESC`,
      [orgId, userId]
    );
    if (res.rows.length === 0) return [];

    const sessionIds = res.rows.map((r) => r.id);
    const partRows = await this.queryRawParticipants(sessionIds);

    const rawBySession = new Map<string, RawSessionParticipantRow[]>();
    for (const r of partRows) {
      const bucket = rawBySession.get(r.session_id) ?? [];
      bucket.push(r);
      rawBySession.set(r.session_id, bucket);
    }

    return res.rows.map((row) => {
      const rawRows = rawBySession.get(row.id) ?? [];
      const participants = mapActiveParticipants(rawRows, {
        viewerUserId: userId,
        groupOwnerUserId: row.kind === "group" ? row.owner_user_id : undefined,
        alwaysIncludeCanRemove: true
      });
      const readOnly = isUserDmReadOnly(row, rawRows, userId);
      const lastSeq = Number(row.last_seq ?? 0);
      const clearedBeforeSeq = Math.max(0, Number(row.my_cleared_before_seq ?? 0));
      const visiblePreview =
        lastSeq > clearedBeforeSeq && row.last_message_preview ? row.last_message_preview : undefined;
      return {
        id: row.id,
        title: resolveChatSessionTitle(row, rawRows, userId),
        kind: row.kind,
        ...(row.bot_id ? { botId: row.bot_id } : {}),
        ...(row.owner_user_id ? { ownerUserId: row.owner_user_id } : {}),
        ...(visiblePreview ? { lastMessagePreview: visiblePreview } : {}),
        participants,
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "",
        lastSeq,
        ...(readOnly ? { readOnly: true } : {}),
        isUnread: Boolean(row.my_unread),
        isPinned: Boolean(row.my_pinned),
        isArchived: Boolean(row.my_archived),
        isMuted: Boolean(row.my_muted),
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at)
      };
    });
  }

  private async filterMissingBotFiles(
    row: ChatSessionRow,
    files: SessionLibraryFileRecord[]
  ): Promise<SessionLibraryFileRecord[]> {
    const pathsByBot = new Map<string, string[]>();
    for (const file of files) {
      if (CHAT_ATTACHMENT_PATH_RE.test(normalizeLibraryFilePath(file.path))) continue;
      const botId = file.botId ?? row.bot_id;
      if (!botId) continue;
      const paths = pathsByBot.get(botId) ?? [];
      paths.push(file.path);
      pathsByBot.set(botId, paths);
    }

    const missingByBot = new Map<string, Set<string>>();
    await Promise.all(Array.from(pathsByBot, async ([botId, paths]) => {
      try {
        const bot = await this.botDirectory.getBotRow(botId);
        if (!bot) {
          missingByBot.set(botId, new Set(paths));
          return;
        }
        if (isBotDisabled(bot)) {
          return;
        }
        // 查询资料库不唤醒已停止的沙箱；只在明确不存在时移除条目。
        const endpoint = await this.sandboxManager.getSandbox(bot.runtime_space_id);
        if (endpoint?.status !== "running") return;
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (endpoint.internalToken) headers["x-harness-internal-token"] = endpoint.internalToken;
        const response = await fetch(`${endpoint.serverUrl}/internal/superagent/files/check`, {
          method: "POST",
          headers,
          body: JSON.stringify(paths),
          signal: AbortSignal.timeout(2_000)
        });
        if (!response.ok) return;
        const payload = (await response.json()) as { missingPaths?: string[] };
        if (Array.isArray(payload.missingPaths)) {
          missingByBot.set(botId, new Set(payload.missingPaths));
        }
      } catch {
        // 沙箱暂不可达或正在升级时，保留历史记录。
      }
    }));
    return files.filter((file) => !missingByBot.get(file.botId ?? row.bot_id ?? "")?.has(file.path));
  }

  /**
   * 检索当前用户可见的 Bot 私聊、群聊与成员一对一会话标题、历史消息正文、已发附件名及终稿产物。
   * 严格过滤归档选项、成员隔离与清空水位，不索引内部工具日志或中间草稿文件。
   * @author ding.shichen
   */
  async searchUserChatSessions(
    orgId: string,
    userId: string,
    params: SessionSearchParams
  ): Promise<SessionSearchResponse> {
    const query = params.query.trim();
    const scope = params.scope ?? "all";
    const includeArchived = params.includeArchived ?? true;
    const limit = Math.max(1, Math.min(params.limit ?? 20, 50));
    const offset = Math.max(0, params.offset ?? 0);

    if (!query || params.groupId !== undefined || Boolean(params.workspaceRoot)) {
      return { query, items: [], total: 0, limit, offset, hasMore: false };
    }

    const sessions = await this.listUserChatSessions(orgId, userId);
    const eligibleSessions = sessions.filter((s) => includeArchived || !s.isArchived);
    if (eligibleSessions.length === 0) {
      return { query, items: [], total: 0, limit, offset, hasMore: false };
    }

    const sessionById = new Map(eligibleSessions.map((s) => [s.id, s]));
    const candidates: SearchableSessionDoc[] = [];

    if (hitKindMatchesScope("title", scope)) {
      for (const s of eligibleSessions) {
        if (!matchesSearchText(s.title, query)) continue;
        candidates.push({
          session: s,
          sessionId: s.id,
          docKey: "title",
          hitKind: "title",
          seq: 0,
          titleText: s.title,
          bodyText: "",
          matchedAt: s.updatedAt || s.createdAt
        });
      }
    }

    const eventTypes: string[] = [];
    if (hitKindMatchesScope("user_message", scope)) {
      eventTypes.push("message.user");
    }
    if (hitKindMatchesScope("assistant_message", scope)) {
      eventTypes.push("message.completed");
    }
    if (hitKindMatchesScope("artifact", scope)) {
      eventTypes.push("artifact.emitted");
    }
    if (hitKindMatchesScope("task", scope)) {
      eventTypes.push("bot.ticket.updated");
    }

    const terms = tokenizeSearchTerms(query);
    if (eventTypes.length > 0 && terms.length > 0) {
      const matchedEnvelopes = await this.eventStore.searchEvents({
        sessionIds: eligibleSessions.map((s) => s.id),
        eventTypes,
        terms,
        viewerUserId: userId,
        limit: 500
      });

      const artifactDeliverableTargets = new Map<string, { sessionId: string; deliverableKey: string }>();
      for (const env of matchedEnvelopes) {
        if (env.event.type !== "artifact.emitted") continue;
        if (!sessionById.has(env.sessionId)) continue;
        const art = env.event.artifact;
        if (!isFinalArtifact(art)) continue;
        if (art.filePath && isExcludedLibraryFilePath(art.filePath)) continue;
        const deliverableKey = resolveArtifactDeliverableKey(art);
        const pairKey = `${env.sessionId}\0${deliverableKey}`;
        if (!artifactDeliverableTargets.has(pairKey)) {
          artifactDeliverableTargets.set(pairKey, {
            sessionId: env.sessionId,
            deliverableKey
          });
        }
      }

      const validFinalDeliverableKeysBySession = new Map<string, Set<string>>();
      if (artifactDeliverableTargets.size > 0) {
        const targetSessionIds: string[] = [];
        const targetDeliverableKeys: string[] = [];
        for (const target of artifactDeliverableTargets.values()) {
          targetSessionIds.push(target.sessionId);
          targetDeliverableKeys.push(target.deliverableKey);
        }
        // 仅校验命中产物涉及的 (session_id, deliverable_key) 最新交付状态，避免传输不相关产物或任何正文
        const artStatusRows = await this.db.query<{
          session_id: string;
          deliverable_key: string;
          delivery_role: string | null;
        }>(
          `SELECT DISTINCT ON (e.session_id, target.deliverable_key)
             e.session_id,
             target.deliverable_key,
             e.event_json->'artifact'->>'deliveryRole' AS delivery_role
           FROM UNNEST($1::text[], $2::text[]) AS target(session_id, deliverable_key)
           JOIN cc_session_participants p
             ON p.session_id = target.session_id
            AND p.participant_type = 'user'
            AND p.participant_id = $3
           JOIN cc_chat_events e
             ON e.session_id = target.session_id
            AND e.event_type = 'artifact.emitted'
            AND e.seq > COALESCE(p.cleared_before_seq, 0)
            AND (
              CASE
                WHEN NULLIF(BTRIM(COALESCE(e.event_json->'artifact'->>'deliverableId', ''), E' \\t\\r\\n'), '') IS NOT NULL
                  THEN 'id:' || BTRIM(e.event_json->'artifact'->>'deliverableId', E' \\t\\r\\n')
                ELSE 'title:' || COALESCE(e.event_json->'artifact'->>'title', '')
              END
            ) = target.deliverable_key
           ORDER BY e.session_id, target.deliverable_key, e.seq DESC`,
          [targetSessionIds, targetDeliverableKeys, userId]
        );
        for (const row of artStatusRows.rows) {
          if (row.delivery_role === "intermediate") continue;
          let keySet = validFinalDeliverableKeysBySession.get(row.session_id);
          if (!keySet) {
            keySet = new Set<string>();
            validFinalDeliverableKeysBySession.set(row.session_id, keySet);
          }
          keySet.add(row.deliverable_key);
        }
      }

      for (const env of matchedEnvelopes) {
        const session = sessionById.get(env.sessionId);
        if (!session) continue;
        const ev = env.event;

        if (ev.type === "message.user") {
          const attachmentNames = (ev.attachments ?? [])
            .map((a) => a.name.trim())
            .filter(Boolean)
            .join(" ");
          const bodyText = [ev.content, attachmentNames].filter(Boolean).join("\n");
          if (!bodyText.trim()) continue;
          candidates.push({
            session,
            sessionId: session.id,
            docKey: `user:${ev.messageId}`,
            hitKind: "user_message",
            seq: env.seq,
            messageId: ev.messageId,
            titleText: "",
            bodyText,
            matchedAt: env.timestamp
          });
        } else if (ev.type === "message.completed") {
          const attachmentNames = (ev.attachments ?? [])
            .map((a) => a.name.trim())
            .filter(Boolean)
            .join(" ");
          const bodyText = [ev.content, attachmentNames].filter(Boolean).join("\n");
          if (!bodyText.trim()) continue;
          candidates.push({
            session,
            sessionId: session.id,
            docKey: `assistant:${ev.messageId}`,
            hitKind: "assistant_message",
            seq: env.seq,
            messageId: ev.messageId,
            titleText: "",
            bodyText,
            matchedAt: env.timestamp
          });
        } else if (ev.type === "artifact.emitted") {
          if (!isFinalArtifact(ev.artifact)) continue;
          if (ev.artifact.filePath && isExcludedLibraryFilePath(ev.artifact.filePath)) continue;
          const validKeys = validFinalDeliverableKeysBySession.get(session.id);
          if (!validKeys || !validKeys.has(resolveArtifactDeliverableKey(ev.artifact))) continue;
          candidates.push({
            session,
            sessionId: session.id,
            docKey: `artifact:${ev.artifact.artifactId}`,
            hitKind: "artifact",
            seq: env.seq,
            artifactId: ev.artifact.artifactId,
            artifactTitle: ev.artifact.title,
            ...(ev.ticketId || ev.artifact.ticketId
              ? { ticketId: ev.ticketId ?? ev.artifact.ticketId }
              : {}),
            ...(ev.artifact.botId ? { botId: ev.artifact.botId } : {}),
            titleText: ev.artifact.title,
            bodyText: ev.artifact.content,
            matchedAt: ev.artifact.createdAt || env.timestamp
          });
        } else if (ev.type === "bot.ticket.updated") {
          const ticket = ev.ticket;
          const decisionSummary = [
            ticket.ended?.reason,
            ticket.blockedReason,
            ticket.attention?.question,
            ticket.preview
          ]
            .map((v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : ""))
            .find(Boolean)
            ?.slice(0, 160);
          const bodyText = [
            ticket.title,
            ticket.botName,
            ticket.preview,
            ticket.blockedReason,
            ticket.attention?.question,
            ticket.ended?.reason
          ]
            .filter(Boolean)
            .join("\n");
          candidates.push({
            session,
            sessionId: session.id,
            docKey: `task:${ticket.ticketId}`,
            hitKind: "task",
            seq: env.seq,
            ticketId: ticket.ticketId,
            ticketState: ticket.state,
            botId: ticket.botId,
            botName: ticket.botName,
            ...(decisionSummary ? { decisionSummary } : {}),
            titleText: ticket.title,
            bodyText,
            matchedAt: ticket.updatedAt || env.timestamp
          });
        }
      }
    }

    return aggregateSessionSearchHits(candidates, {
      ...params,
      query,
      scope,
      includeArchived,
      limit,
      offset
    });
  }

  async getChatSessionDetail(
    orgId: string,
    userId: string,
    sessionId: string,
    afterSeq = 0,
    limit = 300,
    includeSeq?: number
  ): Promise<SessionDetail> {
    return this.loadChatSessionDetail(orgId, userId, sessionId, {
      afterSeq,
      limit,
      includeSeq,
      markAsRead: true,
      loadAllEvents: false
    });
  }

  /**
   * 以只读方式加载完整会话详情用于导出：
   * - 不清除当前用户的未读标记，保留 summary 中的真实 isUnread 状态；
   * - 分页读取该用户可见的全部历史事件（仍尊重单方清空水位），不截断在最近 300 条。
   * @author ding.shichen
   */
  async getChatSessionDetailForExport(
    orgId: string,
    userId: string,
    sessionId: string
  ): Promise<SessionDetail> {
    return this.loadChatSessionDetail(orgId, userId, sessionId, {
      afterSeq: 0,
      limit: 300,
      markAsRead: false,
      loadAllEvents: true
    });
  }

  private async loadChatSessionDetail(
    orgId: string,
    userId: string,
    sessionId: string,
    options: {
      afterSeq: number;
      limit: number;
      includeSeq?: number;
      markAsRead: boolean;
      loadAllEvents: boolean;
    }
  ): Promise<SessionDetail> {
    const row = await this.assertChatOrSpaceAccess(sessionId, { userId, orgId });
    const clearedBeforeSeq = await this.getParticipantClearedBeforeSeq(sessionId, userId);
    if (options.markAsRead) {
      await this.db
        .query(
          `UPDATE cc_session_participants
           SET is_unread = FALSE
           WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2`,
          [sessionId, userId]
        )
        .catch(() => {});
    }

    const [summary, eventResult, ticketBundle, botProfile] = await Promise.all([
      this.buildChatSessionSummary(row, userId),
      options.loadAllEvents
        ? this.eventStore
            .readAllVisible(sessionId, userId, clearedBeforeSeq)
            .then((events) => ({ events, hasMore: false }))
        : options.afterSeq > 0
          ? this.eventStore
              .readAfter(sessionId, options.afterSeq, userId, options.limit, clearedBeforeSeq)
              .then((events) => ({ events, hasMore: false }))
          : this.eventStore.readRecent(
              sessionId,
              options.limit,
              userId,
              clearedBeforeSeq,
              options.includeSeq
            ),
      row.kind !== "user_dm" && this.hooks.listSessionTickets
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

    const rawArtifacts: ArtifactRecord[] = [];
    const rawLibraryFiles: SessionLibraryFileRecord[] = [];
    for (const env of eventResult.events) {
      if (env.event.type === "artifact.emitted") {
        rawArtifacts.push(env.event.artifact);
      } else if (env.event.type === "bot.file.produced") {
        const normPath = normalizeLibraryFilePath(env.event.file.path);
        if (!normPath || isExcludedLibraryFilePath(normPath)) continue;
        rawLibraryFiles.push({
          ...env.event.file,
          path: normPath,
          source: env.event.file.source ?? "bot_produced"
        });
      } else if (env.event.type === "message.user") {
        for (const att of env.event.attachments ?? []) {
          const normPath = normalizeLibraryFilePath(att.path);
          if (!normPath || isExcludedLibraryFilePath(normPath)) continue;
          rawLibraryFiles.push({
            fileId: att.id,
            path: normPath,
            name: att.name,
            category: classifyLibraryCategoryFromPath(att.name, att.mimeType),
            ...(att.mimeType ? { mimeType: att.mimeType } : {}),
            ...(att.sizeBytes !== undefined ? { sizeBytes: att.sizeBytes } : {}),
            deliveryRole: "final",
            source: "user_upload",
            createdAt: env.timestamp
          });
        }
      }
    }

    const artifacts = filterFinalArtifacts(rawArtifacts);
    const libraryFiles = collapseLatestFinalFiles(rawLibraryFiles);

    const environment: EnvironmentInfo = {
      hostLabel: "云端沙箱",
      mode: "sandbox",
      platform: "linux",
      workspaceRoots: [],
      activeRoot: "",
      vncAvailable: false
    };

    return {
      session: options.markAsRead ? { ...summary, isUnread: false } : summary,
      events: eventResult.events,
      todos: [],
      diffs: [],
      artifacts,
      environment,
      tickets: ticketBundle.tickets,
      pendingAttentions: ticketBundle.pendingAttentions,
      ...(botProfile ? { botProfile } : {}),
      libraryFiles: row.kind === "user_dm" ? libraryFiles : await this.filterMissingBotFiles(row, libraryFiles),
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
    const row = await this.assertChatOrSpaceAccess(sessionId, { userId, orgId });
    const clearedBeforeSeq = await this.getParticipantClearedBeforeSeq(sessionId, userId);
    const [{ rootEvent, events }, tickets] = await Promise.all([
      this.eventStore.readThread(sessionId, rootMessageId, userId, clearedBeforeSeq),
      row.kind !== "user_dm" && this.hooks.listThreadTickets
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
    if (row.kind === "user_dm") {
      const peerActive = await this.isUserDmPeerActive(orgId, row.id, sender.userId);
      if (!peerActive) {
        throw new HttpError(403, "PEER_DISABLED", "对方已停用，无法发送新消息。");
      }
    }
    const text = input.content.trim();
    const attachments = input.attachments ?? [];
    if (!text && attachments.length === 0) {
      throw new HttpError(400, "EMPTY_MESSAGE", "消息内容不能为空。");
    }
    const validatedAttachments = await this.validateAndNormalizeChatAttachments(
      orgId,
      row,
      sender.userId,
      attachments
    );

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

    if (row.kind === "user_dm") {
      await this.db
        .query(
          `UPDATE cc_session_participants
           SET is_hidden = FALSE
           WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2`,
          [row.id, sender.userId]
        )
        .catch(() => {});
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
        attachments: validatedAttachments,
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

    if (row.kind !== "user_dm") {
      await this.hooks.onChatMessageAppended?.({
        orgId,
        session: row,
        messageId,
        threadRootId,
        replyToMessageId,
        replyTargetBotId,
        sender,
        content: input.content,
        attachments: validatedAttachments,
        timestamp: env.timestamp
      });
    }

    await this.cloudSessionSpaceService
      .recordLastActiveSessionId(orgId, sender.userId, row.id)
      .catch(() => {});

    return { runId, accepted: true, messageId, threadRootId };
  }

  /**
   * 为聊天会话上传真实附件：
   * - Bot 私聊（bot_dm）优先写入对应 Bot 沙箱 `/.tracking-harness/uploads/...`，不可达时回退库表；
   * - 群聊（group）与人与人私聊（user_dm）属于会话级资产，直接存入 `cc_chat_attachments`（不写入任何 Bot 私有工作区，也不唤醒 Bot 沙箱）。
   * @author ding.shichen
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
    if (row.kind === "user_dm") {
      const peerActive = await this.isUserDmPeerActive(orgId, row.id, actor.userId);
      if (!peerActive) {
        throw new HttpError(403, "PEER_DISABLED", "对方已停用，无法发送新消息。");
      }
    }
    const rawBaseName = path.basename(input.name.trim());
    if (rawBaseName === "." || rawBaseName === "..") {
      throw new HttpError(400, "INVALID_UPLOAD", "文件名无效，无法上传附件。");
    }
    const safeName = rawBaseName || "attachment";
    const meta = resolveAttachmentMimeAndKind(safeName, input.mimeType);
    const buffer = Buffer.from(input.contentBase64, "base64");
    if (buffer.length === 0) {
      throw new HttpError(400, "INVALID_UPLOAD", "附件内容不能为空。");
    }
    if (buffer.length > CHAT_ATTACHMENT_MAX_BYTES) {
      throw new HttpError(413, "ATTACHMENT_TOO_LARGE", "文件体积超过 100 MB 上限。");
    }

    let targetBot: BotRow | null = null;
    if (row.kind === "bot_dm" && row.bot_id) {
      targetBot = await this.botDirectory.getBotRow(row.bot_id);
    }

    let sandboxUploaded: AttachmentRef | null = null;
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
          signal: AbortSignal.timeout(120_000)
        });
        if (uploadRes.ok) {
          const uploaded = (await uploadRes.json()) as AttachmentRef;
          const attId = typeof uploaded.id === "string" ? uploaded.id.trim() : "";
          const normPath = normalizeLibraryFilePath(uploaded.path);
          if (attId && normPath) {
            const safeSize =
              typeof uploaded.sizeBytes === "number" &&
              Number.isFinite(uploaded.sizeBytes) &&
              uploaded.sizeBytes > 0 &&
              uploaded.sizeBytes <= CHAT_ATTACHMENT_MAX_BYTES
                ? Math.trunc(uploaded.sizeBytes)
                : buffer.length;
            sandboxUploaded = {
              ...uploaded,
              id: attId,
              name: safeName,
              path: normPath,
              kind: uploaded.kind === "image" || uploaded.kind === "file" ? uploaded.kind : meta.kind,
              mimeType:
                typeof uploaded.mimeType === "string" && uploaded.mimeType.trim()
                  ? uploaded.mimeType.trim()
                  : meta.mimeType,
              sizeBytes: safeSize
            };
          }
        }
      } catch {
        // 沙箱暂不可达时回退写入会话附件表
      }
    }

    if (sandboxUploaded) {
      await this.recordBotDmSandboxUpload(orgId, row.id, actor.userId, sandboxUploaded);
      return sandboxUploaded;
    }

    const attId = newId("att");
    const storagePath = `/chat-attachments/${attId}/${safeName}`;
    await this.db.query(
      `INSERT INTO cc_chat_attachments (
         id, org_id, session_id, uploader_user_id, name, mime_type, kind, byte_size, data_base64
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        attId,
        orgId,
        row.id,
        actor.userId,
        safeName,
        meta.mimeType,
        meta.kind,
        buffer.length,
        input.contentBase64
      ]
    );

    return {
      id: attId,
      name: safeName,
      path: storagePath,
      mimeType: meta.mimeType,
      kind: meta.kind,
      sizeBytes: buffer.length
    };
  }

  /**
   * 持久化登记 bot_dm 通过沙箱 /upload 成功写入的附件元数据，
   * 支持跨进程重启、蓝绿换槽与高频上传下的发送校验，避免重复落盘文件内容。
   * @author ding.shichen
   */
  private async recordBotDmSandboxUpload(
    orgId: string,
    sessionId: string,
    uploaderUserId: string,
    attachment: AttachmentRef
  ): Promise<void> {
    const attId = attachment.id.trim();
    const normPath = normalizeLibraryFilePath(attachment.path);
    if (!attId || !normPath) return;
    const resolved = resolveAttachmentMimeAndKind(attachment.name, attachment.mimeType);
    const kind =
      attachment.kind === "image" || attachment.kind === "file" ? attachment.kind : resolved.kind;
    const mimeType =
      typeof attachment.mimeType === "string" && attachment.mimeType.trim()
        ? attachment.mimeType.trim()
        : resolved.mimeType;
    const safeSize =
      typeof attachment.sizeBytes === "number" &&
      Number.isFinite(attachment.sizeBytes) &&
      attachment.sizeBytes > 0 &&
      attachment.sizeBytes <= CHAT_ATTACHMENT_MAX_BYTES
        ? Math.trunc(attachment.sizeBytes)
        : 1;

    await this.db.query(
      `INSERT INTO cc_bot_dm_sandbox_uploads (
         id, org_id, session_id, uploader_user_id, name, path, mime_type, kind, byte_size
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (session_id, id) DO NOTHING`,
      [attId, orgId, sessionId, uploaderUserId, attachment.name, normPath, mimeType, kind, safeSize]
    );
  }

  private async findBotDmSandboxUploads(
    orgId: string,
    sessionId: string,
    uploaderUserId: string,
    attIds: readonly string[]
  ): Promise<Map<string, AttachmentRef>> {
    const byKey = new Map<string, AttachmentRef>();
    if (attIds.length === 0) return byKey;
    const res = await this.db.query<{
      id: string;
      name: string;
      path: string;
      mime_type: string;
      kind: "image" | "file";
      byte_size: number;
    }>(
      `SELECT id, name, path, mime_type, kind, byte_size
       FROM cc_bot_dm_sandbox_uploads
       WHERE org_id = $1
         AND session_id = $2
         AND uploader_user_id = $3
         AND id = ANY($4::text[])`,
      [orgId, sessionId, uploaderUserId, Array.from(attIds)]
    );
    for (const item of res.rows) {
      const attId = item.id.trim();
      const normPath = normalizeLibraryFilePath(item.path);
      if (!attId || !normPath || isExcludedLibraryFilePath(normPath)) continue;
      byKey.set(`${attId}::${normPath}`, {
        id: attId,
        kind: item.kind,
        name: item.name,
        path: normPath,
        mimeType: item.mime_type,
        sizeBytes: item.byte_size
      });
    }
    return byKey;
  }

  /**
   * 校验发送消息携带的附件引用是否真实属于当前会话：
   * - `/chat-attachments/att_...` 必须命中当前组织与会话的 `cc_chat_attachments` 且路径严格匹配（他人上传需已在可见历史中）；
   * - 非 `/chat-attachments/` 路径仅允许引用当前会话可见事件中的 Bot 产物，或 `bot_dm` 通过 `/upload` 上传并持久化登记的沙箱附件。
   * @author ding.shichen
   */
  private async validateAndNormalizeChatAttachments(
    orgId: string,
    row: ChatSessionRow,
    senderUserId: string,
    attachments: readonly AttachmentRef[]
  ): Promise<AttachmentRef[]> {
    if (attachments.length === 0) return [];
    const createInvalidAttachmentError = () =>
      new HttpError(400, "INVALID_ATTACHMENT", "包含无效或不属于当前对话的附件引用。");

    const parsedItems: Array<{ attId: string; normPath: string; isChatAttachment: boolean }> = [];
    const chatAttIds = new Set<string>();
    const nonChatAttIds = new Set<string>();

    for (const att of attachments) {
      const attId = typeof att.id === "string" ? att.id.trim() : "";
      const normPath = normalizeLibraryFilePath(att.path);
      if (!attId || !normPath) {
        throw createInvalidAttachmentError();
      }
      const match = CHAT_ATTACHMENT_PATH_RE.exec(normPath);
      if (match?.[1]) {
        if (match[1] !== attId) {
          throw createInvalidAttachmentError();
        }
        chatAttIds.add(attId);
        parsedItems.push({ attId, normPath, isChatAttachment: true });
      } else {
        nonChatAttIds.add(attId);
        parsedItems.push({ attId, normPath, isChatAttachment: false });
      }
    }

    const dbAttById = new Map<
      string,
      {
        id: string;
        uploader_user_id: string;
        name: string;
        mime_type: string;
        kind: "image" | "file";
        byte_size: number;
      }
    >();
    let hasForeignUploaderChatAtt = false;
    if (chatAttIds.size > 0) {
      const attRes = await this.db.query<{
        id: string;
        uploader_user_id: string;
        name: string;
        mime_type: string;
        kind: "image" | "file";
        byte_size: number;
      }>(
        `SELECT id, uploader_user_id, name, mime_type, kind, byte_size
         FROM cc_chat_attachments
         WHERE org_id = $1 AND session_id = $2 AND id = ANY($3::text[])`,
        [orgId, row.id, Array.from(chatAttIds)]
      );
      for (const item of attRes.rows) {
        dbAttById.set(item.id, item);
        if (item.uploader_user_id !== senderUserId) {
          hasForeignUploaderChatAtt = true;
        }
      }
    }

    const persistedBotDmUploadsByKey =
      row.kind === "bot_dm" && nonChatAttIds.size > 0
        ? await this.findBotDmSandboxUploads(orgId, row.id, senderUserId, Array.from(nonChatAttIds))
        : new Map<string, AttachmentRef>();

    const hasUnresolvedNonChatAttachment = parsedItems.some(
      (item) =>
        !item.isChatAttachment &&
        !persistedBotDmUploadsByKey.has(`${item.attId}::${item.normPath}`)
    );

    const visibleChatAttachmentKeys = new Set<string>();
    const visibleBotDeliverablesByKey = new Map<string, AttachmentRef>();
    const visibleBotDmUploadsByKey = new Map<string, AttachmentRef>();

    if (hasForeignUploaderChatAtt || hasUnresolvedNonChatAttachment) {
      const clearedBeforeSeq = await this.getParticipantClearedBeforeSeq(row.id, senderUserId);
      const fileRefEvents = await this.eventStore.readFileReferenceEvents(
        row.id,
        senderUserId,
        clearedBeforeSeq
      );
      for (const env of fileRefEvents) {
        const ev = env.event;
        if (ev.type === "bot.file.produced") {
          const p = normalizeLibraryFilePath(ev.file.path);
          const fid = ev.file.fileId?.trim();
          if (!ev.file.botId || !p || !fid || isExcludedLibraryFilePath(p)) continue;
          const fileName = ev.file.name || path.basename(p);
          const resolved = resolveAttachmentMimeAndKind(fileName, ev.file.mimeType);
          visibleBotDeliverablesByKey.set(`${fid}::${p}`, {
            id: fid,
            kind: resolved.kind,
            name: fileName,
            path: p,
            ...(resolved.mimeType ? { mimeType: resolved.mimeType } : {}),
            ...(ev.file.sizeBytes !== undefined ? { sizeBytes: ev.file.sizeBytes } : {})
          });
        } else if (ev.type === "message.completed") {
          for (const item of ev.attachments ?? []) {
            const itemId = typeof item.id === "string" ? item.id.trim() : "";
            const p = normalizeLibraryFilePath(item.path);
            if (!itemId || !p) continue;
            visibleChatAttachmentKeys.add(`${itemId}::${p}`);
            if (ev.sender?.kind === "bot" && ev.sender.id && !isExcludedLibraryFilePath(p)) {
              visibleBotDeliverablesByKey.set(`${itemId}::${p}`, {
                ...item,
                id: itemId,
                path: p
              });
            }
          }
        } else if (ev.type === "message.user") {
          for (const item of ev.attachments ?? []) {
            const itemId = typeof item.id === "string" ? item.id.trim() : "";
            const p = normalizeLibraryFilePath(item.path);
            if (!itemId || !p) continue;
            visibleChatAttachmentKeys.add(`${itemId}::${p}`);
            if (
              row.kind === "bot_dm" &&
              p.startsWith("/.tracking-harness/uploads/") &&
              !isExcludedLibraryFilePath(p)
            ) {
              visibleBotDmUploadsByKey.set(`${itemId}::${p}`, {
                ...item,
                id: itemId,
                path: p
              });
            }
          }
        }
      }
    }

    const normalized: AttachmentRef[] = [];
    for (const parsed of parsedItems) {
      if (parsed.isChatAttachment) {
        const dbRow = dbAttById.get(parsed.attId);
        if (!dbRow) {
          throw createInvalidAttachmentError();
        }
        const expectedPath = normalizeLibraryFilePath(`/chat-attachments/${dbRow.id}/${dbRow.name}`);
        if (parsed.normPath !== expectedPath) {
          throw createInvalidAttachmentError();
        }
        if (
          dbRow.uploader_user_id !== senderUserId &&
          !visibleChatAttachmentKeys.has(`${dbRow.id}::${expectedPath}`)
        ) {
          throw createInvalidAttachmentError();
        }
        normalized.push({
          id: dbRow.id,
          kind: dbRow.kind,
          name: dbRow.name,
          path: expectedPath,
          mimeType: dbRow.mime_type,
          sizeBytes: dbRow.byte_size
        });
        continue;
      }

      if (row.kind === "user_dm" || isExcludedLibraryFilePath(parsed.normPath)) {
        throw createInvalidAttachmentError();
      }
      const key = `${parsed.attId}::${parsed.normPath}`;
      const botDeliverable = visibleBotDeliverablesByKey.get(key);
      if (botDeliverable) {
        normalized.push(botDeliverable);
        continue;
      }
      if (row.kind === "bot_dm") {
        const uploaded =
          persistedBotDmUploadsByKey.get(key) ?? visibleBotDmUploadsByKey.get(key);
        if (uploaded) {
          normalized.push(uploaded);
          continue;
        }
      }
      throw createInvalidAttachmentError();
    }
    return normalized;
  }

  private async loadAuthorizedChatAttachment(
    orgId: string,
    userId: string,
    sessionId: string,
    attId: string,
    normPath: string,
    clearedBeforeSeq: number
  ): Promise<{
    id: string;
    uploader_user_id: string;
    name: string;
    mime_type: string;
    kind: "image" | "file";
    byte_size: number;
    data_base64: string;
  }> {
    const attRes = await this.db.query<{
      id: string;
      uploader_user_id: string;
      name: string;
      mime_type: string;
      kind: "image" | "file";
      byte_size: number;
      data_base64: string;
    }>(
      `SELECT id, uploader_user_id, name, mime_type, kind, byte_size, data_base64
       FROM cc_chat_attachments
       WHERE id = $1 AND org_id = $2 AND session_id = $3
       LIMIT 1`,
      [attId, orgId, sessionId]
    );
    const att = attRes.rows[0];
    if (!att) {
      throw new HttpError(404, "FILE_NOT_FOUND", "当前对话中未找到该文件记录。");
    }
    const expectedPath = normalizeLibraryFilePath(`/chat-attachments/${att.id}/${att.name}`);
    if (normPath !== expectedPath) {
      throw new HttpError(404, "FILE_NOT_FOUND", "当前对话中未找到该文件记录。");
    }
    const matchesAttachment = (attachments?: readonly AttachmentRef[]) =>
      (attachments ?? []).some(
        (item) => item.id === att.id && normalizeLibraryFilePath(item.path) === expectedPath
      );
    if (clearedBeforeSeq > 0 || att.uploader_user_id !== userId) {
      const visibleEvents = await this.eventStore.readFileReferenceEvents(
        sessionId,
        userId,
        clearedBeforeSeq
      );
      const isInVisibleEvents = visibleEvents.some(
        (env) =>
          (env.event.type === "message.user" || env.event.type === "message.completed") &&
          matchesAttachment(env.event.attachments)
      );
      if (!isInVisibleEvents) {
        if (att.uploader_user_id !== userId) {
          throw new HttpError(404, "FILE_NOT_FOUND", "当前对话中未找到该文件记录。");
        }
        const allEvents = await this.eventStore.readFileReferenceEvents(sessionId, userId, 0);
        const wasSentBeforeClear = allEvents.some(
          (env) =>
            env.seq <= clearedBeforeSeq &&
            (env.event.type === "message.user" || env.event.type === "message.completed") &&
            matchesAttachment(env.event.attachments)
        );
        if (wasSentBeforeClear) {
          throw new HttpError(404, "FILE_NOT_FOUND", "当前对话中未找到该文件记录。");
        }
      }
    }
    return att;
  }

  /**
   * 校验并规范化会话文件访问路径，与「资料库」共用 `isExcludedLibraryFilePath` 屏蔽规则，
   * 在触发附件查库或沙箱探测/唤醒前直接拒绝非法、穿越及内部受限路径。
   * @author ding.shichen
   */
  private normalizeAccessibleSessionFilePath(rawPath: string): string {
    const normPath = normalizeLibraryFilePath(rawPath);
    if (!normPath || isExcludedLibraryFilePath(rawPath) || isExcludedLibraryFilePath(normPath)) {
      throw new HttpError(404, "FILE_NOT_FOUND", "当前对话中未找到该文件记录。");
    }
    return normPath;
  }

  private async resolveCandidateBotsForFile(
    row: ChatSessionRow,
    userId: string,
    normPath: string,
    clearedBeforeSeq: number
  ): Promise<Array<{ botId: string; authoritative: boolean }>> {
    if (!normPath || isExcludedLibraryFilePath(normPath)) {
      return [];
    }
    const events = await this.eventStore.readFileReferenceEvents(row.id, userId, clearedBeforeSeq);
    const candidates: Array<{ botId: string; authoritative: boolean }> = [];
    const seenBotIds = new Set<string>();
    const pushBot = (id: string | null | undefined, authoritative: boolean) => {
      if (id && !seenBotIds.has(id)) {
        seenBotIds.add(id);
        candidates.push({ botId: id, authoritative });
      }
    };

    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]?.event;
      if (!ev) continue;
      if (ev.type === "bot.file.produced" && normalizeLibraryFilePath(ev.file.path) === normPath) {
        pushBot(ev.file.botId, true);
      } else if (
        ev.type === "message.completed" &&
        ev.sender?.kind === "bot" &&
        (ev.attachments ?? []).some((att) => normalizeLibraryFilePath(att.path) === normPath)
      ) {
        pushBot(ev.sender.id, true);
      }
    }

    if (row.kind === "bot_dm" && row.bot_id) {
      pushBot(row.bot_id, true);
    }
    return candidates;
  }

  private async callBotSandboxRpc<TResult>(
    bot: BotRow,
    method: string,
    params: Record<string, unknown>,
    failureCode: string,
    failureMessage: string,
    options: { allowWake: boolean }
  ): Promise<TResult | null> {
    if (isBotDisabled(bot)) {
      throw new HttpError(403, "BOT_DISABLED", "该文件所属 Bot 已停用，暂无法访问。");
    }
    let endpoint;
    if (options.allowWake) {
      await this.hooks.waitForSpaceUpgrade?.(bot.runtime_space_id);
      endpoint = await this.sandboxManager.ensureSandbox(
        bot.owner_user_id,
        bot.runtime_space_id,
        { enableDesktop: false }
      );
    } else {
      endpoint = await this.sandboxManager.getSandbox(bot.runtime_space_id);
      if (endpoint?.status !== "running") {
        return null;
      }
    }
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
        method,
        params
      }),
      signal: AbortSignal.timeout(15_000)
    });
    const payload = (await rpcRes.json()) as {
      result?: TResult;
      error?: { message?: string };
    };
    if (!rpcRes.ok || payload.error || !payload.result) {
      throw new HttpError(
        502,
        failureCode,
        payload.error?.message || failureMessage
      );
    }
    return payload.result;
  }

  /**
   * 兼容历史版本因 Worker 重复拼接 `/work/<shortName>` 导致的同任务目录双重嵌套路径，
   * 严格限定在原已授权任务目录 `/work/<shortName>/` 内部回退探测。
   * @author ding.shichen
   */
  private resolveLegacyNestedWorkPath(normPath: string): string | null {
    const match = /^\/work\/([^/]+)\/(.+)$/.exec(normPath);
    if (!match) return null;
    const [, shortName, rest] = match;
    if (!shortName || !rest) return null;
    if (rest === `work/${shortName}` || rest.startsWith(`work/${shortName}/`)) {
      return null;
    }
    return `/work/${shortName}/work/${shortName}/${rest}`;
  }

  private async executeBotSandboxFileRpc<TResult>(
    row: ChatSessionRow,
    userId: string,
    normPath: string,
    clearedBeforeSeq: number,
    method: string,
    params: Record<string, unknown>,
    failureCode: string,
    failureMessage: string
  ): Promise<TResult> {
    if (!normPath || isExcludedLibraryFilePath(normPath)) {
      throw new HttpError(404, "FILE_NOT_FOUND", "当前对话中未找到该文件记录。");
    }
    const candidates = await this.resolveCandidateBotsForFile(
      row,
      userId,
      normPath,
      clearedBeforeSeq
    );
    if (candidates.length === 0) {
      throw new HttpError(404, "FILE_NOT_FOUND", "当前对话中未找到该文件记录。");
    }

    let lastErr: unknown = null;
    let sawDisabledBot = false;
    let sawStoppedFallback = false;
    for (const candidate of candidates) {
      const bot = await this.botDirectory.getBotRow(candidate.botId);
      if (!bot) continue;
      if (isBotDisabled(bot)) {
        sawDisabledBot = true;
        continue;
      }
      try {
        const res = await this.callBotSandboxRpc<TResult>(
          bot,
          method,
          params,
          failureCode,
          failureMessage,
          { allowWake: candidate.authoritative }
        );
        if (res === null) {
          sawStoppedFallback = true;
          continue;
        }
        return res;
      } catch (err) {
        const legacyNestedPath = this.resolveLegacyNestedWorkPath(normPath);
        const isNotFoundErr =
          err instanceof HttpError &&
          (err.message.includes("文件不存在或已被移除") ||
            /\bENOENT\b/i.test(err.message) ||
            /no such file or directory/i.test(err.message));
        if (legacyNestedPath && isNotFoundErr) {
          try {
            const fallbackRes = await this.callBotSandboxRpc<TResult>(
              bot,
              method,
              { ...params, path: legacyNestedPath },
              failureCode,
              failureMessage,
              { allowWake: candidate.authoritative }
            );
            if (fallbackRes !== null) {
              return fallbackRes;
            }
          } catch {
            // 回退路径仍不存在时保留原始错误
          }
        }
        lastErr = err;
      }
    }
    if (lastErr instanceof HttpError) {
      throw lastErr;
    }
    if (sawDisabledBot && !sawStoppedFallback) {
      throw new HttpError(403, "BOT_DISABLED", "该文件所属 Bot 已停用，暂无法访问。");
    }
    if (sawStoppedFallback) {
      throw new HttpError(404, "FILE_NOT_FOUND", "当前对话中未找到可用的文件记录。");
    }
    throw new HttpError(404, "BOT_NOT_FOUND", "对应的 Bot 已不存在。");
  }

  async previewChatSessionFile(
    orgId: string,
    userId: string,
    input: { sessionId: string; path: string; maxLines?: number; maxBytes?: number }
  ): Promise<WorkspaceFilePreviewResult> {
    const row = await this.assertChatOrSpaceAccess(input.sessionId, { userId, orgId });
    const normPath = this.normalizeAccessibleSessionFilePath(input.path);
    const clearedBeforeSeq = await this.getParticipantClearedBeforeSeq(row.id, userId);

    const attMatch = CHAT_ATTACHMENT_PATH_RE.exec(normPath);
    if (attMatch?.[1]) {
      const att = await this.loadAuthorizedChatAttachment(
        orgId,
        userId,
        row.id,
        attMatch[1],
        normPath,
        clearedBeforeSeq
      );
      if (att.kind === "image") {
        return {
          path: normPath,
          name: att.name,
          kind: "image",
          mimeType: att.mime_type,
          sizeBytes: att.byte_size,
          contentBase64: att.data_base64
        };
      }
      if (inferPreviewFileKindFromFilename(att.name, att.mime_type) === "spreadsheet") {
        const buf = Buffer.from(att.data_base64, "base64");
        const maxFileBytes = Math.min(
          input.maxBytes ?? DEFAULT_SPREADSHEET_PREVIEW_MAX_BYTES,
          DEFAULT_SPREADSHEET_PREVIEW_MAX_BYTES
        );
        const parsed = parseXlsxPreview(buf, {
          maxFileBytes,
          maxParseDurationMs: 500,
          maxXmlNodes: 200_000,
          maxSharedStrings: 50_000
        });
        if (!parsed.ok) {
          return {
            path: normPath,
            name: att.name,
            kind: "unsupported",
            mimeType: att.mime_type || XLSX_MIME_TYPE,
            sizeBytes: att.byte_size,
            reason: parsed.reason
          };
        }
        return {
          path: normPath,
          name: att.name,
          kind: "spreadsheet",
          mimeType: att.mime_type || XLSX_MIME_TYPE,
          sizeBytes: att.byte_size,
          spreadsheet: parsed.data,
          truncated: parsed.truncated
        };
      }
      if (isTextPreviewableAttachment(att.name, att.mime_type)) {
        const buf = Buffer.from(att.data_base64, "base64");
        const maxBytes = Math.min(2 * 1024 * 1024, Math.max(1024, input.maxBytes ?? 512 * 1024));
        const maxLines = Math.min(5000, Math.max(1, input.maxLines ?? 1000));
        let truncated = buf.length > maxBytes;
        let text = buf.subarray(0, maxBytes).toString("utf8");
        const lines = text.split(/\r?\n/);
        if (lines.length > maxLines) {
          text = lines.slice(0, maxLines).join("\n");
          truncated = true;
        }
        return {
          path: normPath,
          name: att.name,
          kind: "text",
          mimeType: att.mime_type,
          sizeBytes: att.byte_size,
          textContent: text,
          truncated
        };
      }
      return {
        path: normPath,
        name: att.name,
        kind: "unsupported",
        mimeType: att.mime_type,
        sizeBytes: att.byte_size,
        reason: "暂不支持预览此文件类型。"
      };
    }

    return this.executeBotSandboxFileRpc<WorkspaceFilePreviewResult>(
      row,
      userId,
      normPath,
      clearedBeforeSeq,
      "workspace.previewFile",
      {
        path: normPath,
        ...(input.maxLines !== undefined ? { maxLines: input.maxLines } : {}),
        ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {})
      },
      "PREVIEW_FAILED",
      "暂时无法预览该文件内容。"
    );
  }

  /**
   * 读取云端 IM 会话中可见附件或 Bot 产出文件的原始内容，供跨会话转发与下载复用。
   * @author ding.shichen
   */
  async readChatSessionFile(
    orgId: string,
    userId: string,
    input: { sessionId: string; path: string; encoding?: "utf8" | "base64" }
  ): Promise<{
    path: string;
    content: string;
    encoding?: "utf8" | "base64";
    contentBase64?: string;
    mimeType?: string;
    sizeBytes?: number;
  }> {
    const row = await this.assertChatOrSpaceAccess(input.sessionId, { userId, orgId });
    const normPath = this.normalizeAccessibleSessionFilePath(input.path);
    const clearedBeforeSeq = await this.getParticipantClearedBeforeSeq(row.id, userId);

    const attMatch = CHAT_ATTACHMENT_PATH_RE.exec(normPath);
    if (attMatch?.[1]) {
      const att = await this.loadAuthorizedChatAttachment(
        orgId,
        userId,
        row.id,
        attMatch[1],
        normPath,
        clearedBeforeSeq
      );
      if (att.byte_size > CHAT_ATTACHMENT_MAX_BYTES) {
        throw new HttpError(413, "ATTACHMENT_TOO_LARGE", "文件体积超过 100 MB 上限，无法读取。");
      }
      const resolvedMimeType = resolveEffectiveFileMimeType(att.name, att.mime_type);
      if (input.encoding === "utf8") {
        return {
          path: normPath,
          content: Buffer.from(att.data_base64, "base64").toString("utf8"),
          encoding: "utf8",
          mimeType: resolvedMimeType,
          sizeBytes: att.byte_size
        };
      }
      return {
        path: normPath,
        content: att.data_base64,
        encoding: "base64",
        contentBase64: att.data_base64,
        mimeType: resolvedMimeType,
        sizeBytes: att.byte_size
      };
    }

    const res = await this.executeBotSandboxFileRpc<{
      path: string;
      content: string;
      encoding?: "utf8" | "base64";
      contentBase64?: string;
      mimeType?: string;
      sizeBytes?: number;
    }>(
      row,
      userId,
      normPath,
      clearedBeforeSeq,
      "workspace.readFile",
      {
        path: normPath,
        encoding: input.encoding ?? "base64"
      },
      "READ_FAILED",
      "暂时无法读取该文件内容。"
    );
    return {
      ...res,
      mimeType: resolveEffectiveFileMimeType(res.path || normPath, res.mimeType)
    };
  }
}
