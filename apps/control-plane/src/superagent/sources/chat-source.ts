import type { AttachmentRef, BotTicketAttention } from "@tracking-harness/protocol";
import { key, type ChannelRef, type Trigger } from "@tracking-harness/superagent-core";
import type { ControlPlaneDatabase } from "../../db/client.js";
import { newId } from "../../errors.js";
import type { BotDirectoryService } from "../../chat/bot-directory-service.js";
import type { ChatEventStore } from "../../chat/chat-event-store.js";
import {
  formatMessagePreview,
  isBotDisabled,
  mapBotAvatar,
  type BotRow,
  type ChatSessionRow
} from "../../chat/types.js";
import type { OutboxChannelDeliverer } from "../outbox.js";

/**
 * 内部聊天信源（ChatSource）与聊天写侧渠道（ChatChannel）：
 * - 将私聊/群聊中的每条消息按会话内各 Bot 成员视角转化为确定性 Trigger；
 * - 群聊仅显式 @Bot 或直接回复该 Bot 的消息标记 addressed='mention'（不依赖脆弱的中文关键词正则）；
 * - 写侧将 Outbox 消息落入 cc_chat_events（带 threadRootId、ticketId），并在 attention 时同步发出结构化提问卡片事件。
 * @author ding.shichen
 */
function escapesRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mentionedNames(content: string, participantNames: string[]): Set<string> {
  if (!content.includes("@")) return new Set();
  const names = [...new Set([...participantNames, "所有人"].map((name) => name.trim()).filter(Boolean))];
  // 先取同一 @ 后匹配的最长成员名，再判断词尾，避免把长名回退为短名。
  const alternatives = names.sort((a, b) => b.length - a.length).map(escapesRegex).join("|");
  const mentions = new Set<string>();
  for (const match of content.matchAll(new RegExp(`@(${alternatives})`, "gi"))) {
    const name = match[1]!.toLowerCase();
    const tail = content.slice(match.index + match[0].length);
    if (/^(?:$|[\s,，。！？!?:：;；)）\]】])/.test(tail) || (name !== "所有人" && /^\p{Script=Han}/u.test(tail))) {
      mentions.add(name);
    }
  }
  return mentions;
}

export async function buildChatTriggersForMessage(params: {
  db: ControlPlaneDatabase;
  session: ChatSessionRow;
  messageId: string;
  threadRootId: string;
  replyToMessageId?: string;
  replyTargetBotId?: string;
  sender: { userId: string; displayName: string };
  content: string;
  attachments: AttachmentRef[];
  timestamp: string;
}): Promise<Array<{ botId: string; trigger: Trigger }>> {
  const { db, session, messageId, threadRootId, replyToMessageId, replyTargetBotId, sender, content, attachments, timestamp } = params;

  let bots: Pick<BotRow, "id" | "name">[] = [];
  let mentions = new Set<string>();
  if (session.kind === "bot_dm" && session.bot_id) {
    const res = await db.query<Pick<BotRow, "id" | "name">>(
      "SELECT id, name FROM cc_bots WHERE id = $1 AND status = 'active' LIMIT 1",
      [session.bot_id]
    );
    bots = res.rows;
  } else if (session.kind === "group") {
    const res = await db.query<{ id: string; name: string; participant_type: "user" | "bot" }>(
      `SELECT p.participant_id AS id, p.participant_type, COALESCE(b.name, u.display_name) AS name
       FROM cc_session_participants p
       LEFT JOIN cc_bots b ON p.participant_type = 'bot' AND b.id = p.participant_id AND b.status = 'active'
       LEFT JOIN cc_users u ON p.participant_type = 'user' AND u.id = p.participant_id AND u.status = 'active'
       LEFT JOIN cc_org_memberships m
         ON p.participant_type = 'user' AND m.org_id = $2 AND m.user_id = p.participant_id AND m.status = 'active'
       WHERE p.session_id = $1 AND (b.id IS NOT NULL OR (u.id IS NOT NULL AND m.user_id IS NOT NULL))`,
      [session.id, session.org_id]
    );
    bots = res.rows.filter((p) => p.participant_type === "bot");
    if (bots.length > 0) mentions = mentionedNames(content, res.rows.map((p) => p.name));
  }

  if (bots.length === 0) return [];

  const threadId = `${session.id}:${threadRootId}`;
  const conversationLabel =
    session.kind === "bot_dm" ? `${sender.displayName}的私聊` : `群聊「${session.title}」`;
  const triggerAttachments = attachments.map((a) => ({
    id: a.id,
    name: a.name,
    ...(a.mimeType ? { mimeType: a.mimeType } : {}),
    ...(a.sizeBytes !== undefined ? { sizeBytes: a.sizeBytes } : {}),
    ...(a.path ? { path: a.path } : {})
  }));

  return bots.map((bot) => {
    let addressed: "direct" | "mention" | undefined;
    if (session.kind === "bot_dm") {
      addressed = "direct";
    } else if (
      mentions.has(bot.name.trim().toLowerCase()) ||
      (replyTargetBotId !== undefined && replyTargetBotId === bot.id)
    ) {
      addressed = "mention";
    }

    const trigger: Trigger = {
      id: key("chat", bot.id, messageId),
      source: "chat",
      threads: [{ source: "chat", id: threadId }],
      actor: { source: "chat", id: sender.userId, name: sender.displayName },
      human: true,
      ...(addressed ? { addressed } : {}),
      at: timestamp,
      text: content,
      channel: {
        source: "chat",
        thread: `chat:${threadId}`,
        address: {
          sessionId: session.id,
          threadRootId,
          replyToMessageId: messageId
        }
      },
      conversation: {
        id: session.id,
        kind: session.kind === "group" ? "group" : "bot_dm",
        label: conversationLabel
      },
      ...(triggerAttachments.length > 0 ? { attachments: triggerAttachments } : {}),
      meta: {
        messageId,
        threadRootId,
        ...(replyToMessageId ? { replyToMessageId } : {}),
        sessionKind: session.kind
      }
    };
    return { botId: bot.id, trigger };
  });
}

export function createChatChannelDeliverer(deps: {
  db: ControlPlaneDatabase;
  eventStore: ChatEventStore;
  botDirectory: BotDirectoryService;
  getTicketAttentionMeta: (
    botId: string,
    ticketId: string
  ) => Promise<{ title?: string; recipientUserId?: string }>;
}): OutboxChannelDeliverer {
  return async (input) => {
    const sessionId = input.channel.address.sessionId;
    if (!sessionId) {
      return { ok: false, permanent: true, reason: "Missing sessionId in channel address" };
    }

    const sessRes = await deps.db.query<ChatSessionRow>(
      "SELECT * FROM cc_cloud_sessions WHERE id = $1 LIMIT 1",
      [sessionId]
    );
    const session = sessRes.rows[0];
    if (!session) {
      return { ok: false, permanent: true, reason: "Session deleted" };
    }

    const bot = await deps.botDirectory.getBotRow(input.botId);
    if (!bot) {
      return { ok: false, permanent: true, reason: "Bot deleted" };
    }
    if (isBotDisabled(bot)) {
      return { ok: false, permanent: true, reason: "Bot disabled by admin" };
    }

    if (session.kind === "group") {
      const partRes = await deps.db.query<{ participant_id: string }>(
        `SELECT participant_id FROM cc_session_participants
         WHERE session_id = $1 AND participant_type = 'bot' AND participant_id = $2
         LIMIT 1`,
        [session.id, bot.id]
      );
      if (!partRes.rows[0]) {
        return { ok: false, permanent: true, reason: "Bot removed from group" };
      }
    }

    const threadRootId = input.channel.address.threadRootId || undefined;
    const replyToMessageId = input.channel.address.replyToMessageId || threadRootId;
    const runId = newId("run");
    const messageId = newId("msg_bot");
    const sender = {
      kind: "bot" as const,
      id: bot.id,
      name: bot.name,
      avatar: mapBotAvatar(bot)
    };
    const previewText =
      session.kind === "group"
        ? formatMessagePreview(input.text, bot.name)
        : formatMessagePreview(input.text);

    if (input.kind === "attention" && input.ticketId && input.attentionId && input.question) {
      const meta = await deps.getTicketAttentionMeta(bot.id, input.ticketId);
      const ticketTitle = meta.title ?? "任务确认";
      const attention: BotTicketAttention = {
        id: input.attentionId,
        ticketId: input.ticketId,
        ticketTitle,
        botId: bot.id,
        botName: bot.name,
        sessionId: session.id,
        ...(meta.recipientUserId ? { recipientUserId: meta.recipientUserId } : {}),
        ...(threadRootId ? { threadRootId } : {}),
        question: input.question,
        createdAt: new Date().toISOString()
      };
      await deps.eventStore.append(
        session.id,
        runId,
        {
          type: "bot.attention.requested",
          attention
        },
        {
          previewText: formatMessagePreview(input.text, session.kind === "group" ? bot.name : undefined),
          threadRootId
        }
      );
      return { ok: true };
    }

    await deps.eventStore.append(
      session.id,
      runId,
      {
        type: "message.completed",
        messageId,
        content: input.text,
        sender,
        ...(threadRootId ? { threadRootId } : {}),
        ...(replyToMessageId ? { replyToMessageId } : {}),
        ...(input.ticketId ? { ticketId: input.ticketId } : {})
      },
      {
        previewText,
        messageId,
        threadRootId
      }
    );

    return { ok: true };
  };
}
