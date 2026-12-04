import { HumanMessage } from "@langchain/core/messages";
import { createMiddleware } from "langchain";
import type { HarnessEvent } from "@tracking-harness/protocol";

/**
 * 会话级消息投递邮箱：支持普通对话 steer，以及 Super-agent 的 steer（下一模型步合并批处理）/ queue（下一回合）/ inject（仅写历史）。
 * @author ding.shichen
 */
export type DeliveryMode = "steer" | "queue" | "inject";

export interface SteerQueueItem {
  steerId: string;
  content: string;
  mode?: DeliveryMode;
  source?: "user" | "superagent";
  /** Super-agent Input ID，用于向中控上报 inputs.read。 */
  inputId?: string;
  /** 为 true 时直接作为原样消息注入，不拼接 `[User Steering Directive]:` 前缀。 */
  rawMessage?: boolean;
}

export class SteeringMailbox {
  private readonly stepQueues = new Map<string, SteerQueueItem[]>();
  private readonly turnQueues = new Map<string, SteerQueueItem[]>();

  enqueue(sessionId: string, item: SteerQueueItem): void {
    const mode = item.mode ?? "steer";
    if (mode === "queue") {
      const list = this.turnQueues.get(sessionId) ?? [];
      if (!list.some((x) => x.steerId === item.steerId)) {
        list.push(item);
        this.turnQueues.set(sessionId, list);
      }
      return;
    }
    const list = this.stepQueues.get(sessionId) ?? [];
    if (!list.some((x) => x.steerId === item.steerId)) {
      list.push(item);
      this.stepQueues.set(sessionId, list);
    }
  }

  drain(sessionId: string): SteerQueueItem[] {
    const items = this.stepQueues.get(sessionId) ?? [];
    if (items.length > 0) {
      this.stepQueues.delete(sessionId);
    }
    return items;
  }

  drainNextTurn(sessionId: string): SteerQueueItem[] {
    const items = this.turnQueues.get(sessionId) ?? [];
    if (items.length > 0) {
      this.turnQueues.delete(sessionId);
    }
    return items;
  }

  hasPendingStep(sessionId: string): boolean {
    return (this.stepQueues.get(sessionId)?.length ?? 0) > 0;
  }

  hasPendingTurn(sessionId: string): boolean {
    return (this.turnQueues.get(sessionId)?.length ?? 0) > 0;
  }

  has(sessionId: string, steerId: string): boolean {
    return (
      (this.stepQueues.get(sessionId)?.some((x) => x.steerId === steerId) ?? false) ||
      (this.turnQueues.get(sessionId)?.some((x) => x.steerId === steerId) ?? false)
    );
  }

  remove(sessionId: string, steerIds: readonly string[]): void {
    if (steerIds.length === 0) return;
    const set = new Set(steerIds);
    const step = this.stepQueues.get(sessionId);
    if (step) {
      const next = step.filter((item) => !set.has(item.steerId));
      if (next.length > 0) this.stepQueues.set(sessionId, next);
      else this.stepQueues.delete(sessionId);
    }
    const turn = this.turnQueues.get(sessionId);
    if (turn) {
      const next = turn.filter((item) => !set.has(item.steerId));
      if (next.length > 0) this.turnQueues.set(sessionId, next);
      else this.turnQueues.delete(sessionId);
    }
  }

  clear(sessionId: string): void {
    this.stepQueues.delete(sessionId);
    this.turnQueues.delete(sessionId);
  }
}

/**
 * 将执行中到达的 steer 消息在下一模型调用前合并注入上下文（同时支撑普通会话 steering 与 Super-agent Router 批处理）。
 * @author ding.shichen
 */
export function createSteeringMiddleware(
  sessionId: string,
  mailbox: SteeringMailbox,
  emit: (event: HarnessEvent) => void,
  options?: {
    onConsumed?: (items: SteerQueueItem[]) => void;
  }
) {
  return createMiddleware({
    name: "SteeringMiddleware",
    beforeModel: (state) => {
      const pending = mailbox.drain(sessionId);
      if (pending.length === 0) return;

      const injectedMessages = pending.map((item) => {
        if (!item.rawMessage) {
          emit({
            type: "steer.accepted",
            steerId: item.steerId,
            content: item.content
          });
          return new HumanMessage(`[User Steering Directive]: ${item.content}`);
        }
        return new HumanMessage(item.content);
      });

      options?.onConsumed?.(pending);

      return {
        messages: [...(state.messages ?? []), ...injectedMessages]
      };
    }
  });
}
