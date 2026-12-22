import { UserError } from "./errors.js";
import { key } from "./ids.js";
import { latestAssignment, liveTicket, ticketOutcome, type ChannelRef, type Ticket, type Trigger } from "./model.js";
import { EnginePart } from "./part.js";
import type { ReplyStatus, TxRepositories } from "./ports.js";
import { checkedImText } from "./text.js";

/**
 * 回复门禁与 Outbox 幂等写入：严格按 acknowledgement / answer / result / attention 规则校验对外发言。
 * @author ding.shichen
 */

/**
 * 一次对外发言请求。
 * 确认必须绑定工单与来源消息；回答、结果和待人工决定可按工单或 Trigger 定位。
 */
export type ReplyRequest =
  | { purpose: "acknowledgement"; ticketId: string; triggerId: string; text: string }
  | {
      purpose: "answer" | "result" | "attention";
      ticketId?: string;
      triggerId?: string;
      /** attention 时必须与工单当前问题完全一致。 */
      question?: string;
      text: string;
    };

/** 幂等回复句柄。reused 表示该 ID 此前已经入过 Outbox。 */
export interface Reply {
  id: string;
  status: ReplyStatus;
  /** 本次没有新写入，而是复用了已有出站记录。 */
  reused: boolean;
}

/** 对外发言门禁。所有正文先经过即时消息词数校验。 */
export class Replies extends EnginePart {
  /** 按用途分发到确认或正式回复。 */
  async reply(tx: TxRepositories, request: ReplyRequest): Promise<Reply> {
    return request.purpose === "acknowledgement"
      ? this.acknowledge(tx, request)
      : this.deliverReply(tx, request);
  }

  /** 接单时向人类来源发送一次确认。无渠道或非人类则跳过。 */
  async acknowledgeAccepted(tx: TxRepositories, ticketId: string, trigger: Trigger, text: string): Promise<void> {
    if (!trigger.channel || !trigger.human) return;
    const cleanText = checkedImText(text);
    await this.options.outbox.send(tx, {
      id: key("ack", trigger.id),
      channel: trigger.channel,
      text: cleanText,
      kind: "acknowledgement",
      ticketId
    });
  }

  /** Router 通过 `answer` 决定直接回答简单问题时，强制绑定该候选 Trigger 的来源渠道并校验 IM 100 词上限。 */
  async answerDirect(tx: TxRepositories, trigger: Trigger, text: string): Promise<Reply> {
    if (!trigger.human || !trigger.channel) {
      throw new UserError("answerRequiresDirectChannel");
    }
    const cleanText = checkedImText(text);
    const id = key("direct-answer", trigger.id);
    const existing = await this.options.outbox.status(tx, id);
    if (!existing) {
      await this.options.outbox.send(tx, {
        id,
        channel: trigger.channel,
        text: cleanText,
        kind: "reply"
      });
    }
    const status = (await this.options.outbox.status(tx, id)) ?? "pending";
    return { id, status, reused: existing !== undefined };
  }

  /** 撤回尚未发出的待人工决定通知。问题被替换或清除时调用。 */
  async withdrawAttention(tx: TxRepositories, attentionId: string): Promise<void> {
    await this.options.outbox.withdraw(tx, key("attention-reply", attentionId));
  }

  /** 校验确认对象是已触达本工单的人类消息，并以 Trigger 为幂等键发送。 */
  private async acknowledge(
    tx: TxRepositories,
    request: Extract<ReplyRequest, { purpose: "acknowledgement" }>
  ): Promise<Reply> {
    const ticket = await this.require(tx, request.ticketId);
    if (!liveTicket(ticket)) throw new UserError("ackEnded");
    const trigger = await tx.triggers.get(request.triggerId);
    if (!trigger) throw new UserError("unknownTrigger");
    if (!(await this.reaches(tx, ticket, trigger, false))) throw new UserError("notReached");
    if (!trigger.channel) throw new UserError("ackNoChannel");
    const id = key("ack", trigger.id);
    const existing = await this.options.outbox.status(tx, id);
    if (!existing && !trigger.human) throw new UserError("ackNotPerson");
    if (!existing) {
      const cleanText = checkedImText(request.text);
      await this.options.outbox.send(tx, {
        id,
        channel: trigger.channel,
        text: cleanText,
        kind: "acknowledgement",
        ticketId: ticket.id
      });
    }
    await this.takeUp(tx, ticket.id, trigger.id);
    const status = (await this.options.outbox.status(tx, id)) ?? "pending";
    return { id, status, reused: existing !== undefined };
  }

  /**
   * 发送回答、结果或待人工决定。
   * result 要求工单已就绪或已结束；answer 要求 Worker 先提交过该回答。
   */
  private async deliverReply(
    tx: TxRepositories,
    request: Exclude<ReplyRequest, { purpose: "acknowledgement" }>
  ): Promise<Reply> {
    const trigger = request.triggerId ? await tx.triggers.get(request.triggerId) : undefined;
    if (request.triggerId && !trigger) throw new UserError("unknownTrigger");

    let ticket: Ticket | undefined;
    if (request.ticketId) {
      ticket = await this.require(tx, request.ticketId);
    } else if (trigger) {
      const all = await tx.tickets.list();
      const matched: Ticket[] = [];
      for (const item of all) {
        if (await this.reaches(tx, item, trigger)) {
          matched.push(item);
        }
      }
      const satisfiesPurpose = (item: Ticket): boolean => {
        if (request.purpose === "answer") {
          return Boolean(item.answers?.includes(trigger.id));
        }
        if (request.purpose === "attention") {
          return Boolean(item.attention && item.attention.question === request.question);
        }
        const outcome = ticketOutcome(item);
        const reported = Boolean(liveTicket(item) && latestAssignment(item)?.report?.state === "ready");
        return outcome === "merged" || outcome === "completed" || outcome === "dropped" || reported;
      };
      const rank = (item: Ticket): number => {
        const live = liveTicket(item);
        const fit = satisfiesPurpose(item);
        if (live && fit) return 3;
        if (!live && fit) return 2;
        if (live) return 1;
        return 0;
      };
      matched.sort((a, b) => {
        const diff = rank(b) - rank(a);
        if (diff !== 0) return diff;
        return b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt);
      });
      ticket = matched[0];
    }

    if (request.purpose === "result") {
      const outcome = ticket && ticketOutcome(ticket);
      const reported = Boolean(ticket && liveTicket(ticket) && latestAssignment(ticket)?.report?.state === "ready");
      const ready = outcome === "merged" || outcome === "completed" || outcome === "dropped" || reported;
      if (!ticket || !ready) throw new UserError("notReady");
    }

    const attention = request.purpose === "attention" ? ticket?.attention : undefined;
    if (request.purpose === "attention" && (!attention || attention.question !== request.question)) {
      throw new UserError("notAttention");
    }
    if (request.purpose === "answer" && !trigger?.human) throw new UserError("notQuestion");

    const cleanText = checkedImText(request.text);
    const id = attention
      ? key("attention-reply", attention.id)
      : key("reply", trigger?.id ?? ticket?.id ?? "", cleanText);
    const existing = await this.options.outbox.status(tx, id);
    const answerReady = Boolean(ticket && trigger && ticket.answers?.includes(trigger.id));
    if (request.purpose === "answer" && !answerReady && !existing) throw new UserError("noAnswer");

    const asker = attention?.triggerId ? await tx.triggers.get(attention.triggerId) : undefined;
    const channel =
      request.purpose === "answer"
        ? trigger!.channel
        : asker?.channel ?? (ticket ? await this.sourceChannel(tx, ticket) : undefined);
    if (!channel) throw new UserError("noChannel");

    if (!existing) {
      await this.options.outbox.send(tx, {
        id,
        channel,
        text: cleanText,
        kind: request.purpose === "attention" ? "attention" : "reply",
        ...(ticket ? { ticketId: ticket.id } : {}),
        ...(attention ? { attentionId: attention.id, question: attention.question } : {})
      });
    }

    if (request.purpose === "answer" && ticket && trigger && ticket.answers?.includes(trigger.id)) {
      ticket.answers = ticket.answers.filter((item) => item !== trigger.id);
      await tx.tickets.save(ticket);
    }

    const status = (await this.options.outbox.status(tx, id)) ?? "pending";
    return { id, status, reused: existing !== undefined };
  }

  /** 回复渠道优先取起源 Trigger，否则取工单上的第一个渠道。 */
  private async sourceChannel(tx: TxRepositories, ticket: Ticket): Promise<ChannelRef | undefined> {
    const src = await this.source(tx, ticket);
    return src?.channel ?? ticket.channels[0];
  }
}
