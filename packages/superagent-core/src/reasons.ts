/**
 * 决策、过滤、结束派工的结构化原因码表。
 * @author ding.shichen
 */
export const REASONS = {
  said: "{text}",
  timeout: "Assessment timed out",
  policyChanged: "Policy changed during assessment",
  noAdmissible: "No admissible trigger",
  startedTicket: "Already started ticket {ticket}",
  acceptedBefore: "Trigger {trigger} was accepted before",
  routed: "Routed to ticket {ticket}",
  explicitRouted: "Explicit request from an allowed sender routed by the router",
  directAnswered: "Answered directly by the router from existing context",
  humanStop: "Human asked to stop",
  forwarded: "Forwarded to the worker of the Ticket already on this Thread",
  senderNotMember: "The sender is not allowed to use this bot in this conversation",
  retried: "Retried by a person",
  hostRestarted: "Super-agent host restarted",
  stopUnknown: "Stop target is unknown or already ended",
  stopNotExplicit: "A stop needs an explicit request from an allowed sender",
  ignoredFromCard: "Ignored from its card",
  notHuman: "Ignored non-human message",
  noMention: "Group message did not address this bot"
} as const;

/** REASONS 的键。Reason.code 也允许尚未登记的扩展码。 */
export type ReasonCode = keyof typeof REASONS;

/** 结构化原因。code 对应模板，values 填入 `{name}` 占位符。 */
export interface Reason {
  /** 原因码。未知码渲染时原样输出。 */
  code: ReasonCode | (string & {});
  /** 模板插值。 */
  values?: Record<string, string>;
  /** 该原因所针对的 Trigger，渲染时作为前缀。 */
  triggerId?: string;
}

/** 用自由文本构造 `said` 原因。 */
export const said = (text: string): Reason => ({ code: "said", values: { text } });

/** 把原因渲染成可读文本。多条以分号连接，并带上 triggerId 前缀。 */
export function reasonText(reasons: readonly Reason[] | Reason | undefined): string {
  const list = Array.isArray(reasons) ? reasons : reasons ? [reasons] : [];
  return list
    .map((reason) => {
      const template: string = REASONS[reason.code as ReasonCode] ?? reason.code;
      const text = template.replace(/\{(\w+)\}/g, (match, name: string) => reason.values?.[name] ?? match);
      return reason.triggerId ? `${reason.triggerId}: ${text}` : text;
    })
    .join("; ");
}
