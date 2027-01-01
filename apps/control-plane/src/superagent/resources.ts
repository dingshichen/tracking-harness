import {
  ASSIGNMENTS_PAGE_SIZE,
  INPUTS_PAGE_SIZE,
  assignmentLine,
  decisionCard,
  decisionDetails,
  inputLine,
  inputResource,
  key,
  latestReport,
  newestPage,
  textPage,
  threadCard,
  threadKey,
  ticketCard,
  ticketDetails,
  triggerCard,
  type Repositories,
  type Ticket,
  type Trigger
} from "@tracking-harness/superagent-core";
import { normalizeLibraryFilePath, resolveRoutineTimezone } from "@tracking-harness/protocol";
import { HttpError } from "../errors.js";
import type { ControlPlaneDatabase } from "../db/client.js";
import type { ChatEventStore } from "../chat/chat-event-store.js";
import {
  CHAT_ATTACHMENT_PATH_RE,
  isTextPreviewableAttachment
} from "../chat/chat-session-service.js";

/**
 * 链式召回（Chain of Recall）资源图读取器（sa_read 工具后端）：
 * - 支持 tickets / threads / triggers / ticket/<id> / thread/<key> / trigger/<id> / decision/<id> / conversation/<sid> / routines；
 * - 严格校验 Worker 可见性边界（Worker 仅可读取本工单、其订阅话题与触达它的触发消息）；
 * - 文本分页默认 4000、上限 8000 字符；列表默认 20、上限 50 项。
 * @author ding.shichen
 */
const DEFAULT_TEXT_LIMIT = 4000;
const MAX_TEXT_LIMIT = 8000;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 50;

export async function readSuperagentResource(params: {
  db: ControlPlaneDatabase;
  chatEvents: ChatEventStore;
  repo: Repositories;
  botId: string;
  role: "router" | "worker";
  workerTicketId?: string;
  resource: string;
  offset?: number;
  limit?: number;
}): Promise<unknown> {
  const { db, chatEvents, repo, botId, role, workerTicketId } = params;
  const resource = params.resource.trim().replace(/^\/+|\/+$/g, "");
  const offset = Math.max(0, params.offset ?? 0);
  const textLimit = Math.min(MAX_TEXT_LIMIT, Math.max(1, params.limit ?? DEFAULT_TEXT_LIMIT));
  const listLimit = Math.min(MAX_LIST_LIMIT, Math.max(1, params.limit ?? DEFAULT_LIST_LIMIT));
  const isWorker = role === "worker";

  const assertWorkerTicketVisible = async (targetTicketId: string): Promise<Ticket> => {
    if (isWorker && workerTicketId !== targetTicketId) {
      throw new Error("无权访问其他工单的资源。");
    }
    const ticket = await repo.tickets.get(targetTicketId);
    if (!ticket) throw new Error(`未找到工单：${targetTicketId}`);
    return ticket;
  };

  const assertWorkerThreadVisible = async (tKey: string): Promise<void> => {
    if (!isWorker) return;
    const thread = await repo.threads.get(tKey);
    if (!thread || !workerTicketId || !thread.subscriptions.includes(workerTicketId)) {
      throw new Error("无权访问未订阅的话题资源。");
    }
  };

  if (resource === "tickets") {
    const all = isWorker && workerTicketId
      ? (await repo.tickets.get(workerTicketId)) ? [(await repo.tickets.get(workerTicketId))!] : []
      : await repo.tickets.list();
    return {
      resource,
      total: all.length,
      items: all.slice(offset, offset + listLimit).map(ticketCard),
      ...(offset + listLimit < all.length ? { next_offset: offset + listLimit } : {})
    };
  }

  if (resource === "threads") {
    if (isWorker) throw new Error("Worker 仅可读取本工单关联话题。");
    const all = await repo.threads.list();
    return {
      resource,
      total: all.length,
      items: all
        .slice(offset, offset + listLimit)
        .map((t) => threadCard(t, String(t.meta.label ?? t.key))),
      ...(offset + listLimit < all.length ? { next_offset: offset + listLimit } : {})
    };
  }

  if (resource === "routines") {
    if (isWorker) throw new Error("仅 Router 可查询例行任务列表。");
    const res = await db.query<{
      id: string;
      name: string;
      prompt: string;
      schedule_cron: string | null;
      schedule_timezone: string | null;
      run_at: unknown;
      one_shot: boolean;
      target_session_id: string | null;
    }>(
      `SELECT id, name, prompt, schedule_cron, schedule_timezone, run_at, one_shot, target_session_id
       FROM cc_routines
       WHERE bot_id = $1 AND enabled = TRUE
       ORDER BY created_at DESC`,
      [botId]
    );
    return {
      resource,
      items: res.rows.map((r) => ({
        routine_id: r.id,
        name: r.name,
        prompt: r.prompt.slice(0, 200),
        schedule_cron: r.schedule_cron,
        schedule_timezone: r.schedule_cron ? resolveRoutineTimezone(r.schedule_timezone) : null,
        run_at: r.run_at ? String(r.run_at) : null,
        one_shot: Boolean(r.one_shot),
        session_id: r.target_session_id
      }))
    };
  }

  if (resource.startsWith("attachment/")) {
    const attId = resource.slice("attachment/".length).trim();
    if (!attId) throw new Error("缺少附件标识。");

    let expectedSessionId: string | undefined;
    if (isWorker && workerTicketId) {
      const ticket = await repo.tickets.get(workerTicketId);
      if (!ticket) throw new Error("无权读取该附件资源。");
      const candidateTriggerIds = new Set<string>(ticket.origin.triggerIds);
      for (const inp of ticket.inputs) {
        if (inp.kind === "trigger" || inp.kind === "resumed") {
          candidateTriggerIds.add(inp.triggerId);
        }
      }
      for (const tid of candidateTriggerIds) {
        const trig = await repo.triggers.get(tid);
        if (!trig?.attachments?.length) continue;
        const hit = trig.attachments.some(
          (a) => a.id === attId || (a.path && CHAT_ATTACHMENT_PATH_RE.exec(a.path)?.[1] === attId)
        );
        if (hit) {
          expectedSessionId = trig.channel?.address?.sessionId || trig.conversation.id;
          break;
        }
      }
    } else {
      const trigRes = await db.query<{ payload: string }>(
        `SELECT payload FROM sa_triggers WHERE bot_id = $1 ORDER BY at DESC LIMIT 200`,
        [botId]
      );
      for (const row of trigRes.rows) {
        try {
          const trig = JSON.parse(row.payload) as Trigger;
          const hit = trig.attachments?.some(
            (a) => a.id === attId || (a.path && CHAT_ATTACHMENT_PATH_RE.exec(a.path)?.[1] === attId)
          );
          if (hit) {
            expectedSessionId = trig.channel?.address?.sessionId || trig.conversation.id;
            break;
          }
        } catch {
          // ignore malformed trigger payload
        }
      }
    }

    if (!expectedSessionId) {
      throw new Error(`无权访问或未找到附件：${attId}`);
    }

    const attRes = await db.query<{
      id: string;
      name: string;
      mime_type: string;
      kind: "image" | "file";
      byte_size: number;
      data_base64: string;
    }>(
      `SELECT id, name, mime_type, kind, byte_size, data_base64
       FROM cc_chat_attachments
       WHERE id = $1 AND session_id = $2
       LIMIT 1`,
      [attId, expectedSessionId]
    );
    const att = attRes.rows[0];
    if (!att) {
      throw new Error(`未找到附件记录：${attId}`);
    }
    if (isTextPreviewableAttachment(att.name, att.mime_type)) {
      const text = Buffer.from(att.data_base64, "base64").toString("utf8");
      return {
        ...textPage(resource, text, offset, textLimit),
        attachment_id: att.id,
        name: att.name,
        mime_type: att.mime_type,
        size_bytes: att.byte_size
      };
    }
    return {
      resource,
      attachment_id: att.id,
      name: att.name,
      kind: att.kind,
      mime_type: att.mime_type,
      size_bytes: att.byte_size,
      note: "二进制或图片附件已同步至 Worker 工作区 /attachments/ 目录。"
    };
  }

  if (resource.startsWith("trigger/")) {
    const triggerId = resource.slice("trigger/".length);
    const trigger = await repo.triggers.get(triggerId);
    if (!trigger) throw new Error(`未找到触发消息：${triggerId}`);
    if (isWorker && workerTicketId) {
      const ticket = await repo.tickets.get(workerTicketId);
      const disp = await repo.triggers.disposition(triggerId);
      const visible =
        ticket?.origin.triggerIds.includes(triggerId) ||
        disp?.fanout.includes(workerTicketId) ||
        ticket?.inputs.some((i) => i.kind === "trigger" && i.triggerId === triggerId);
      if (!visible) throw new Error("无权读取未触达本工单的消息。");
    }
    const disp = await repo.triggers.disposition(triggerId);
    const page = textPage(resource, trigger.text, offset, textLimit);
    let projectedAttachments:
      | Array<
          NonNullable<Trigger["attachments"]>[number] & {
            original_path?: string;
            staged?: boolean;
          }
        >
      | undefined = trigger.attachments;
    if (isWorker && workerTicketId && trigger.attachments?.length) {
      const stagedRes = await db.query<{
        attachment_id: string;
        original_path: string;
        local_path: string;
      }>(
        `SELECT attachment_id, original_path, local_path
         FROM sa_ticket_staged_attachments
         WHERE bot_id = $1 AND ticket_id = $2`,
        [botId, workerTicketId]
      );
      if (stagedRes.rows.length > 0) {
        const byIdAndOrig = new Map<string, string>();
        const byOrig = new Map<string, string>();
        for (const row of stagedRes.rows) {
          const normOrig = normalizeLibraryFilePath(row.original_path);
          if (!normOrig || !row.local_path) continue;
          byIdAndOrig.set(`${row.attachment_id}::${normOrig}`, row.local_path);
          if (!byOrig.has(normOrig)) {
            byOrig.set(normOrig, row.local_path);
          }
        }
        projectedAttachments = trigger.attachments.map((att) => {
          const origPath = att.path;
          const normOrig = origPath ? normalizeLibraryFilePath(origPath) : "";
          const stagedLocal =
            (normOrig && att.id ? byIdAndOrig.get(`${att.id}::${normOrig}`) : undefined) ??
            (normOrig ? byOrig.get(normOrig) : undefined);
          if (!stagedLocal) {
            return att;
          }
          return {
            ...att,
            path: stagedLocal,
            ...(origPath && origPath !== stagedLocal ? { original_path: origPath } : {}),
            staged: true
          };
        });
      }
    }
    return {
      ...page,
      trigger_id: trigger.id,
      source: trigger.source,
      from: trigger.actor.name || trigger.actor.id,
      conversation: trigger.conversation,
      thread: trigger.threads[0] ? threadKey(trigger.threads[0]) : "",
      at: trigger.at,
      ...(projectedAttachments?.length ? { attachments: projectedAttachments } : {}),
      ...(!isWorker && disp ? { disposition: disp } : {})
    };
  }

  if (resource.startsWith("thread/")) {
    const tKey = resource.slice("thread/".length);
    await assertWorkerThreadVisible(tKey);
    const thread = await repo.threads.get(tKey);
    if (!thread) throw new Error(`未找到话题：${tKey}`);
    const trigRows = await db.query<{ trigger_id: string }>(
      `SELECT trigger_id FROM sa_trigger_threads
       WHERE bot_id = $1 AND thread_key = $2
       ORDER BY at ASC
       OFFSET $3 LIMIT $4`,
      [botId, tKey, offset, listLimit]
    );
    const triggers: Trigger[] = [];
    for (const r of trigRows.rows) {
      const t = await repo.triggers.get(r.trigger_id);
      if (t) triggers.push(t);
    }
    const tickets: Ticket[] = [];
    for (const tid of thread.subscriptions) {
      if (isWorker && tid !== workerTicketId) continue;
      const t = await repo.tickets.get(tid);
      if (t) tickets.push(t);
    }
    const decisions = isWorker ? [] : (await repo.decisions.byThread(tKey)).slice(0, 5);
    return {
      ...threadCard(thread, String(thread.meta.label ?? thread.key)),
      tickets: tickets.map(ticketCard),
      ...(!isWorker ? { decisions: decisions.map(decisionCard) } : {}),
      triggers: triggers.map((t) => triggerCard(t)),
      ...(trigRows.rows.length === listLimit ? { next_offset: offset + listLimit } : {})
    };
  }

  if (resource.startsWith("decision/")) {
    if (isWorker) throw new Error("Worker 无权读取决策记录。");
    const decisionId = resource.slice("decision/".length);
    const decision = await repo.decisions.get(decisionId);
    if (!decision) throw new Error(`未找到决策记录：${decisionId}`);
    return decisionDetails(decision);
  }

  if (resource.startsWith("conversation/")) {
    if (isWorker) throw new Error("Worker 请通过话题 thread/* 读取所属对话消息。");
    const sessionId = resource.slice("conversation/".length).trim();
    if (!sessionId) {
      throw new HttpError(400, "INVALID_SESSION_ID", "会话 ID 不能为空。");
    }
    const accessRow = await db.query<{ id: string }>(
      `SELECT s.id
       FROM cc_cloud_sessions s
       JOIN cc_bots b ON b.id = $2
       WHERE s.id = $1
         AND s.org_id = b.org_id
         AND (
           (s.kind = 'bot_dm' AND s.bot_id = $2)
           OR (
             s.kind = 'group'
             AND EXISTS (
               SELECT 1 FROM cc_session_participants p
               WHERE p.session_id = s.id
                 AND p.participant_type = 'bot'
                 AND p.participant_id = $2
             )
           )
         )
       LIMIT 1`,
      [sessionId, botId]
    );
    if (!accessRow.rows[0]) {
      throw new HttpError(403, "FORBIDDEN", "无权读取该会话消息。");
    }
    const { events } = await chatEvents.readRecent(sessionId, listLimit);
    return {
      resource,
      session_id: sessionId,
      messages: events
        .filter((e) => e.event.type === "message.user" || e.event.type === "message.completed")
        .map((e) => {
          const ev = e.event as {
            type: string;
            messageId: string;
            content: string;
            sender?: { kind: string; name: string };
            threadRootId?: string;
          };
          return {
            seq: e.seq,
            message_id: ev.messageId,
            thread_root_id: ev.threadRootId,
            sender: ev.sender?.name ?? ev.type,
            at: e.timestamp,
            text: ev.content.slice(0, 400)
          };
        })
    };
  }

  if (resource.startsWith("ticket/")) {
    const rest = resource.slice("ticket/".length);
    const parts = rest.split("/");
    const ticketId = parts[0]!;
    const sub = parts[1];
    const subId = parts[2];
    const ticket = await assertWorkerTicketVisible(ticketId);

    if (!sub) {
      const subRows = await db.query<{ thread_key: string; context: boolean; bound: boolean }>(
        `SELECT thread_key, context, bound FROM sa_subscriptions WHERE bot_id = $1 AND ticket_id = $2`,
        [botId, ticket.id]
      );
      const batch: Trigger[] = [];
      for (const tid of ticket.origin.triggerIds) {
        if (tid === ticket.origin.triggerId) continue;
        const trig = await repo.triggers.get(tid);
        if (trig) batch.push(trig);
      }
      return ticketDetails(
        ticket,
        subRows.rows.map((r) => ({
          thread: r.thread_key,
          ...(r.context ? { context: true as const } : {}),
          ...(r.bound ? { bound: true as const } : {})
        })),
        batch,
        isWorker
      );
    }

    if (sub === "assignment") {
      return textPage(resource, ticket.execution?.assignment ?? ticket.mandate.scope, offset, textLimit);
    }
    if (sub === "result") {
      const rep = latestReport(ticket);
      return textPage(resource, rep?.summary ?? "", offset, textLimit);
    }
    if (sub === "report" && subId) {
      const asg = ticket.assignments.find((a) => a.id === subId);
      return textPage(resource, asg?.report?.summary ?? "", offset, textLimit);
    }
    if (sub === "assignments") {
      return newestPage(
        ticket.assignments,
        offset,
        ASSIGNMENTS_PAGE_SIZE,
        (item) => assignmentLine(ticket, item),
        `ticket/${ticket.id}/assignments`
      );
    }
    if (sub === "inputs") {
      return newestPage(
        ticket.inputs,
        offset,
        INPUTS_PAGE_SIZE,
        (item) => inputLine(ticket, item),
        `ticket/${ticket.id}/inputs`
      );
    }
    if (sub === "input" && subId) {
      const matched = ticket.inputs.find((inp) => key(inp.id) === subId || inp.id === subId);
      if (!matched) throw new Error(`未找到输入记录：${subId}`);
      const content =
        matched.kind === "text" || matched.kind === "note"
          ? matched.text
          : JSON.stringify(matched);
      return textPage(resource, content, offset, textLimit);
    }
    if (sub === "transcript") {
      return {
        resource,
        items: ticket.assignments.map((a) => ({
          assignment_id: a.id,
          state: a.state,
          report: a.report
        }))
      };
    }
  }

  throw new Error(`未知资源路径：${resource}`);
}
