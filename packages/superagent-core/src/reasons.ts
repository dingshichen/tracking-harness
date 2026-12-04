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

export type ReasonCode = keyof typeof REASONS;

export interface Reason {
  code: ReasonCode | (string & {});
  values?: Record<string, string>;
  triggerId?: string;
}

export const said = (text: string): Reason => ({ code: "said", values: { text } });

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
