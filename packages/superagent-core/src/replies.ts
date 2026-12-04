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
export type ReplyRequest =
  | { purpose: "acknowledgement"; ticketId: string; triggerId: string; text: string }
  | {
      purpose: "answer" | "result" | "attention";
      ticketId?: string;
      triggerId?: string;
      question?: string;
      text: string;
    };

export interface Reply {
  id: string;
  status: ReplyStatus;
  reused: boolean;
}

export class Replies extends EnginePart {
  async reply(tx: TxRepositories, request: ReplyRequest): Promise<Reply> {
    return request.purpose === "acknowledgement"
      ? this.acknowledge(tx, request)
      : this.deliverReply(tx, request);
  }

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

  async withdrawAttention(tx: TxRepositories, attentionId: string): Promise<void> {
    await this.options.outbox.withdraw(tx, key("attention-reply", attentionId));
  }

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
      for (const item of all) {
        if (await this.reaches(tx, item, trigger)) {
          ticket = item;
          break;
        }
      }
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
    const answerReady = !ticket || !trigger || Boolean(ticket.answers?.includes(trigger.id));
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

  private async sourceChannel(tx: TxRepositories, ticket: Ticket): Promise<ChannelRef | undefined> {
    const src = await this.source(tx, ticket);
    return src?.channel ?? ticket.channels[0];
  }
}
