import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_PRESET_IDS,
  DEFAULT_BOT_AVATAR,
  type BotAvatar,
  type BotAvatarColor,
  type BotAvatarPresetId,
  type BotDetail,
  type BotShareScope,
  type BotSummary,
  type HarnessEventEnvelope
} from "@tracking-harness/protocol";
import { toIso } from "../errors.js";

/**
 * 云端 Bot 与聊天存储共享行类型、头像校验与可见性过滤工具。
 * @author ding.shichen
 */
export interface BotRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  owner_user_id: string;
  name: string;
  instructions: string;
  memory_content: string;
  dm_session_id: string;
  runtime_space_id: string;
  share_scope?: BotShareScope;
  allow_owner_connections?: boolean;
  avatar_kind?: "preset" | "upload";
  avatar_preset_id?: string | null;
  avatar_color?: string | null;
  avatar_asset_id?: string | null;
  status?: "active" | "disabled";
  disabled_at?: unknown;
  disabled_by_user_id?: string | null;
  created_at: unknown;
  updated_at: unknown;
}

/**
 * 判断 Bot 是否已被组织管理员停用。
 * @author ding.shichen
 */
export function isBotDisabled(row: { status?: string | null }): boolean {
  return row.status === "disabled";
}

export interface BotAvatarRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  owner_user_id: string;
  bot_id: string | null;
  mime_type: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  byte_size: number;
  data_base64: string;
  created_at: unknown;
}

export interface ChatSessionRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  owner_user_id: string;
  title: string;
  kind: "direct" | "bot_dm" | "user_dm" | "group";
  bot_id: string | null;
  dm_pair_key?: string | null;
  last_message_preview: string | null;
  last_seq?: number | null;
  is_unread?: boolean;
  is_pinned?: boolean;
  is_archived?: boolean;
  is_muted?: boolean;
  created_at: unknown;
  updated_at: unknown;
}

export interface ChatEventRow extends Record<string, unknown> {
  session_id: string;
  seq: number;
  run_id: string;
  message_id?: string | null;
  thread_root_id?: string | null;
  timestamp: unknown;
  event_json: unknown;
}

export const BOT_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const BOT_AVATAR_ID_RE = /^avt_[a-zA-Z0-9_-]{8,80}$/;
export const USER_AVATAR_ID_RE = /^uavt_[a-zA-Z0-9_-]{8,80}$/;
export const BOT_AVATAR_PRESET_SET = new Set<string>(BOT_AVATAR_PRESET_IDS);
export const BOT_AVATAR_COLOR_SET = new Set<string>(BOT_AVATAR_COLORS);
export const BOT_AVATAR_DECLARED_MIMES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif"
]);

export function parseJsonValue<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw as T;
}

/**
 * 生成组织内两位用户一对一私聊的确定性配对键（按字典序排序拼接，消除方向性重复）。
 * @author ding.shichen
 */
export function buildUserDmPairKey(userIdA: string, userIdB: string): string {
  const a = userIdA.trim();
  const b = userIdB.trim();
  return a <= b ? `${a}:${b}` : `${b}:${a}`;
}

export function formatMessagePreview(text: string, senderName?: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (!oneLine) return "";
  const full = senderName ? `${senderName}：${oneLine}` : oneLine;
  return full.slice(0, 120);
}

export function detectBotAvatarMime(
  buffer: Buffer
): "image/png" | "image/jpeg" | "image/webp" | "image/gif" | null {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buffer.length >= 6 &&
    buffer.subarray(0, 6).toString("ascii") === "GIF87a"
  ) {
    return "image/gif";
  }
  if (
    buffer.length >= 6 &&
    buffer.subarray(0, 6).toString("ascii") === "GIF89a"
  ) {
    return "image/gif";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

export function buildBotAvatarUrl(avatarId: string): string {
  return `/api/bot-avatars/${encodeURIComponent(avatarId)}`;
}

export function buildUserAvatarUrl(avatarId: string): string {
  return `/api/user-avatars/${encodeURIComponent(avatarId)}`;
}

/**
 * 将数据库中的用户头像列映射为标准轻量头像结构；未设置时返回 undefined，以便界面退回首字圆标。
 * @author ding.shichen
 */
export function mapUserAvatar(row: {
  avatar_kind?: string | null;
  avatar_preset_id?: string | null;
  avatar_color?: string | null;
  avatar_asset_id?: string | null;
}): BotAvatar | undefined {
  if (row.avatar_kind === "upload" && row.avatar_asset_id) {
    return {
      kind: "upload",
      avatarId: row.avatar_asset_id,
      url: buildUserAvatarUrl(row.avatar_asset_id)
    };
  }
  if (
    row.avatar_kind === "preset" &&
    row.avatar_preset_id &&
    BOT_AVATAR_PRESET_SET.has(row.avatar_preset_id) &&
    row.avatar_color &&
    BOT_AVATAR_COLOR_SET.has(row.avatar_color)
  ) {
    return {
      kind: "preset",
      presetId: row.avatar_preset_id as BotAvatarPresetId,
      color: row.avatar_color as BotAvatarColor
    };
  }
  return undefined;
}

export function mapBotAvatar(row: {
  avatar_kind?: string | null;
  avatar_preset_id?: string | null;
  avatar_color?: string | null;
  avatar_asset_id?: string | null;
}): BotAvatar {
  if (row.avatar_kind === "upload" && row.avatar_asset_id) {
    return {
      kind: "upload",
      avatarId: row.avatar_asset_id,
      url: buildBotAvatarUrl(row.avatar_asset_id)
    };
  }
  const presetId =
    row.avatar_preset_id && BOT_AVATAR_PRESET_SET.has(row.avatar_preset_id)
      ? (row.avatar_preset_id as BotAvatarPresetId)
      : DEFAULT_BOT_AVATAR.presetId;
  const color =
    row.avatar_color && BOT_AVATAR_COLOR_SET.has(row.avatar_color)
      ? (row.avatar_color as BotAvatarColor)
      : DEFAULT_BOT_AVATAR.color;
  return { kind: "preset", presetId, color };
}

export function mapBotSummary(
  row: BotRow,
  dmSessionIdOverride?: string,
  viewerUserId?: string,
  sharedUserIds?: string[]
): BotSummary {
  const isOwner = viewerUserId ? row.owner_user_id === viewerUserId : undefined;
  return {
    id: row.id,
    name: row.name,
    avatar: mapBotAvatar(row),
    instructions: row.instructions ?? "",
    dmSessionId: dmSessionIdOverride ?? row.dm_session_id,
    ...(isOwner !== undefined ? { isOwner } : {}),
    ...(isOwner === true
      ? { allowOwnerConnections: row.allow_owner_connections !== false }
      : {}),
    shareScope: row.share_scope ?? "private",
    ...(sharedUserIds ? { sharedUserIds } : {}),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export function mapBotDetail(
  row: BotRow,
  dmSessionIdOverride?: string,
  viewerUserId?: string,
  sharedUserIds?: string[]
): BotDetail {
  return {
    ...mapBotSummary(row, dmSessionIdOverride, viewerUserId, sharedUserIds),
    instructions: row.instructions ?? "",
    memoryContent: row.memory_content ?? ""
  };
}

export function isEventVisibleToUser(envelope: HarnessEventEnvelope, userId: string): boolean {
  if (envelope.event.type === "bot.notice" && envelope.event.recipientUserId) {
    return envelope.event.recipientUserId === userId;
  }
  if (
    envelope.event.type === "bot.attention.requested" &&
    envelope.event.attention.recipientUserId
  ) {
    return envelope.event.attention.recipientUserId === userId;
  }
  return true;
}
