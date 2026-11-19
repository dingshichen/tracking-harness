import { HumanMessage } from "@langchain/core/messages";
import { createMiddleware } from "langchain";
import type { HarnessEvent } from "@tracking-harness/protocol";

export interface SteerQueueItem {
  steerId: string;
  content: string;
}

export class SteeringMailbox {
  private readonly queues = new Map<string, SteerQueueItem[]>();

  enqueue(sessionId: string, item: SteerQueueItem): void {
    const list = this.queues.get(sessionId) ?? [];
    list.push(item);
    this.queues.set(sessionId, list);
  }

  drain(sessionId: string): SteerQueueItem[] {
    const items = this.queues.get(sessionId) ?? [];
    if (items.length > 0) {
      this.queues.delete(sessionId);
    }
    return items;
  }

  clear(sessionId: string): void {
    this.queues.delete(sessionId);
  }
}

/**
 * Injects mid-flight user steering directives into the next model invocation
 * without aborting or restarting the active LangGraph thread.
 */
export function createSteeringMiddleware(
  sessionId: string,
  mailbox: SteeringMailbox,
  emit: (event: HarnessEvent) => void
) {
  return createMiddleware({
    name: "SteeringMiddleware",
    beforeModel: (state) => {
      const pending = mailbox.drain(sessionId);
      if (pending.length === 0) return;

      const injectedMessages = pending.map((item) => {
        emit({
          type: "steer.accepted",
          steerId: item.steerId,
          content: item.content
        });
        return new HumanMessage(`[User Steering Directive]: ${item.content}`);
      });

      return {
        messages: [...(state.messages ?? []), ...injectedMessages]
      };
    }
  });
}
