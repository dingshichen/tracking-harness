import type { Mandate, Thread, Ticket, Trigger } from "./model.js";
import type { GateResult, Policy, ScopeResult, SourceScope } from "./ports.js";

/**
 * 内部信源（chat / routine）的程序层准入 Gate（Fast Path）与默认策略。
 * 架构保留 explicit / inferred / ignore 三档结构，后续接入 GitHub/飞书与主动策略时可直接扩展。
 * @author ding.shichen
 */

/** 内部信源准入的可选上下文，例如校验发送者是否仍可使用该 Bot。 */
export interface InternalGateContext {
  /** 返回 false 时拒绝该用户在该会话中的消息。 */
  canUseBot?: (userId: string, conversationId: string) => boolean;
}

/**
 * 聊天消息准入。
 * 非人类或无使用权时拒绝；私聊直发（direct）、群聊显式点名/回复（mention）、群聊 @所有人（all）、
 * 群聊无定向开放消息（open），或话题上已有工单时，按 explicit 放行。
 */
export function chatGate(
  trigger: Trigger,
  ctx?: InternalGateContext,
  ticketsOnThread: readonly Ticket[] = []
): GateResult {
  if (!trigger.human) {
    return { admissible: false, reason: "notHuman" };
  }
  if (ctx?.canUseBot && !ctx.canUseBot(trigger.actor.id, trigger.conversation.id)) {
    return { admissible: false, reason: "senderNotMember" };
  }
  if (trigger.addressed) {
    return {
      admissible: true,
      strength: "explicit",
      basis: {
        via: "addressed",
        addressed: trigger.addressed,
        source: trigger.source,
        row: trigger.conversation.kind,
        conversationId: trigger.conversation.id,
        sender: trigger.actor.id
      }
    };
  }
  // 话题上已有任务工单时（例如 Worker 将超出原任务范围的跟进交回 Router），允许作为明确跟进进入评估。
  if (ticketsOnThread.length > 0) {
    return {
      admissible: true,
      strength: "explicit",
      basis: {
        via: "followup",
        source: trigger.source,
        row: trigger.conversation.kind,
        conversationId: trigger.conversation.id,
        sender: trigger.actor.id
      }
    };
  }
  return { admissible: false, reason: "noMention" };
}

/** 例行任务一律按 explicit 放行，授权依据记为 routine。 */
export function routineGate(trigger: Trigger): GateResult {
  const routineId = typeof trigger.meta.routineId === "string" ? trigger.meta.routineId : trigger.id;
  return {
    admissible: true,
    strength: "explicit",
    basis: {
      via: "routine",
      routineId,
      source: "routine",
      row: "routine",
      conversationId: trigger.conversation.id,
      sender: trigger.actor.id
    }
  };
}

/** 默认内部信源范围：监听 chat 与 routine，私聊标记为 observed。 */
export function createInternalScope(): SourceScope {
  return {
    scope(input): ScopeResult {
      if (input.source === "chat") {
        return {
          listened: true,
          observed: input.conversation.kind === "bot_dm",
          row: input.conversation.kind
        };
      }
      if (input.source === "routine") {
        return { listened: true, observed: true, row: "routine" };
      }
      return { listened: false, reason: "unsupportedSource" };
    }
  };
}

/** 构造本期默认策略。不接受 inferred，评估超时默认 120 秒。 */
export function createInternalPolicy(options?: {
  /** 策略版本，默认 v1。 */
  version?: string;
  /** 是否暂停评估与唤醒。 */
  paused?: boolean;
  /** 评估超时毫秒数，默认 120_000。 */
  evalTimeoutMs?: number;
  /** 成员资格校验，同时用于授权再校验。 */
  canUseBot?: (userId: string, conversationId: string) => boolean;
}): Policy {
  const version = options?.version ?? "v1";
  const paused = options?.paused ?? false;
  const evalTimeoutMs = options?.evalTimeoutMs ?? 120_000;
  return {
    version,
    paused,
    evalTimeoutMs,
    gate(trigger: Trigger, _thread: Thread, tickets: readonly Ticket[]): GateResult {
      if (trigger.source === "routine") {
        return routineGate(trigger);
      }
      return chatGate(trigger, { canUseBot: options?.canUseBot }, tickets);
    },
    revalidate(mandate: Mandate): boolean {
      if (mandate.basis.via === "routine") return true;
      if (!options?.canUseBot) return true;
      const legacyRow =
        mandate.basis.row && !["bot_dm", "group", "routine"].includes(mandate.basis.row)
          ? mandate.basis.row
          : "";
      return options.canUseBot(mandate.actor.id, mandate.basis.conversationId ?? legacyRow);
    },
    admitsInferred(): boolean {
      // 本期不启用主动/投机执行，仅接受 explicit 强度的请求。
      return false;
    }
  };
}
