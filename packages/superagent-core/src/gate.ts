import type { Mandate, Thread, Ticket, Trigger } from "./model.js";
import type { GateResult, Policy, ScopeResult, SourceScope } from "./ports.js";

/**
 * 内部信源（chat / routine）的程序层准入 Gate（Fast Path）与默认策略。
 * 架构保留 explicit / inferred / ignore 三档结构，后续接入 GitHub/飞书与主动策略时可直接扩展。
 * @author ding.shichen
 */
export interface InternalGateContext {
  canUseBot?: (userId: string, conversationId: string) => boolean;
}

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
        sender: trigger.actor.id
      }
    };
  }
  return { admissible: false, reason: "noMention" };
}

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
      sender: trigger.actor.id
    }
  };
}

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

export function createInternalPolicy(options?: {
  version?: string;
  paused?: boolean;
  evalTimeoutMs?: number;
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
      return options.canUseBot(mandate.actor.id, mandate.basis.row ?? "");
    },
    admitsInferred(): boolean {
      // 本期不启用主动/投机执行，仅接受 explicit 强度的请求。
      return false;
    }
  };
}
