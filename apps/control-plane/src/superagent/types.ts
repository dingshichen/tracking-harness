import crypto from "node:crypto";
import type { ChannelRef, ScopeResult } from "@tracking-harness/superagent-core";

/**
 * 中控 Super-agent 运行时内部类型与沙箱回调 HMAC 鉴权工具。
 * @author ding.shichen
 */
export type EffectKind =
  | "assessment"
  | "launch"
  | "delivery"
  | "relay"
  | "notice"
  | "reply"
  | "stop";

export interface EffectPayloads {
  assessment: { evalId: string; triggerId: string; threadKey: string };
  launch: { ticketId: string; assignmentId: string };
  delivery: { ticketId: string };
  relay: { requestId: string; text: string };
  notice: { requestId: string; text: string };
  reply: { outboxId: string };
  stop: { ticketId: string; assignmentId: string; reason: string };
}

export interface EffectRow extends Record<string, unknown> {
  bot_id: string;
  kind: EffectKind;
  key: string;
  payload: unknown;
  seq: string | number;
  generation: number;
  attempts: number;
  last_error: string | null;
  due_at: unknown;
  lease_owner: string | null;
  lease_expires_at: unknown;
}

export interface OutboxRow extends Record<string, unknown> {
  id: string;
  seq?: number | string | null;
  bot_id: string;
  ticket_id: string | null;
  channel: unknown;
  kind: "acknowledgement" | "reply" | "attention" | "notice";
  text: string;
  attention_id: string | null;
  question: string | null;
  status: "pending" | "sent" | "dropped";
  order_key: string | null;
  attempts: number;
  sent_at: unknown;
  dropped_reason: string | null;
  created_at: unknown;
}

/** 抛出 LaterError 表示暂时不可执行（如 Worker 槽位满或前序 Outbox 等待），不计失败次数，延后重试。 */
export class LaterError extends Error {
  constructor(
    readonly delayMs: number,
    message = "Deferred"
  ) {
    super(message);
    this.name = "LaterError";
  }
}

/** 可插拔信源插件接口（本期实现 chat / routine，预留 GitHub / 飞书扩展）。 */
export interface SourceKind {
  readonly id: string;
  scope(meta: Record<string, unknown>): ScopeResult;
  deliverChannel?(input: {
    botId: string;
    channel: ChannelRef;
    kind: "acknowledgement" | "reply" | "attention" | "notice";
    text: string;
    ticketId?: string;
    attentionId?: string;
    question?: string;
  }): Promise<{ ok: true } | { ok: false; permanent: boolean; reason: string }>;
}

export function signSuperagentCallbackToken(
  secret: string,
  botId: string,
  runtimeSpaceId: string
): string {
  const payload = `${botId}:${runtimeSpaceId}`;
  const mac = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${Buffer.from(payload, "utf8").toString("base64url")}.${mac}`;
}

export function verifySuperagentCallbackToken(
  secret: string,
  expectedBotId: string,
  provided: string | undefined,
  expectedRuntimeSpaceId?: string
): boolean {
  if (!provided) return false;
  const parts = provided.split(".");
  if (parts.length !== 2) return false;
  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig) return false;
  let payload: string;
  try {
    payload = Buffer.from(payloadB64, "base64url").toString("utf8");
  } catch {
    return false;
  }
  const sepIdx = payload.indexOf(":");
  if (sepIdx <= 0) return false;
  const botId = payload.slice(0, sepIdx);
  const runtimeSpaceId = payload.slice(sepIdx + 1);
  if (botId !== expectedBotId) return false;
  if (expectedRuntimeSpaceId && runtimeSpaceId !== expectedRuntimeSpaceId) return false;
  const expectedMac = crypto.createHmac("sha256", secret).update(payload).digest();
  let providedMac: Buffer;
  try {
    providedMac = Buffer.from(sig, "base64url");
  } catch {
    return false;
  }
  if (expectedMac.length !== providedMac.length) return false;
  return crypto.timingSafeEqual(expectedMac, providedMac);
}
