import type { HarnessEventEnvelope } from "@tracking-harness/protocol";

const ACTIVE_EVENT_CHUNK_SIZE = 64;

/**
 * 活动会话事件流的不可变分块追加日志：
 * - 通过 `baseRef` 锚定 `state.activeEvents` 的数组引用，一旦会话切换、回退或测试重置了 `activeEvents`，
 *   旧的追加日志会自动失效，不会串入其他会话的历史；
 * - 流式增量（`token.delta` / `reasoning.delta` 等）只向固定大小（64）的尾块追加，
 *   单条写入工作量严格 O(1) 摊还，完全避免复制整段历史 `activeEvents`。
 *
 * @author ding.shichen
 */
export interface ActiveEventAppendLog {
  readonly baseRef: readonly HarnessEventEnvelope[];
  readonly chunks: readonly (readonly HarnessEventEnvelope[])[];
  readonly tail: readonly HarnessEventEnvelope[];
}

export interface ActiveEventLogStateView {
  readonly activeEvents: readonly HarnessEventEnvelope[];
  readonly activeEventAppendLog?: ActiveEventAppendLog | null;
}

/**
 * 以不可变、O(1) 摊还开销将单条实时事件追加到活动会话的事件日志中，不复制 `state.activeEvents`。
 *
 * @author ding.shichen
 */
export function appendActiveEventLog(
  state: ActiveEventLogStateView,
  env: HarnessEventEnvelope
): ActiveEventAppendLog {
  const log = state.activeEventAppendLog;
  if (!log || log.baseRef !== state.activeEvents) {
    return {
      baseRef: state.activeEvents,
      chunks: [],
      tail: [env]
    };
  }
  if (log.tail.length < ACTIVE_EVENT_CHUNK_SIZE) {
    return {
      baseRef: log.baseRef,
      chunks: log.chunks,
      tail: [...log.tail, env]
    };
  }
  return {
    baseRef: log.baseRef,
    chunks: [...log.chunks, log.tail],
    tail: [env]
  };
}

/**
 * 判断当前活动会话是否存在任意历史或实时追加的事件（O(1)）。
 *
 * @author ding.shichen
 */
export function hasActiveEvents(state: ActiveEventLogStateView): boolean {
  if (state.activeEvents.length > 0) return true;
  const log = state.activeEventAppendLog;
  if (!log || log.baseRef !== state.activeEvents) return false;
  return log.tail.length > 0 || log.chunks.length > 0;
}

/**
 * 将基础历史 `activeEvents` 与有效分块增量按序物化为完整连续数组（用于回退、会话切换缓存与本地导出）。
 *
 * @author ding.shichen
 */
export function collectActiveEvents(state: ActiveEventLogStateView): HarnessEventEnvelope[] {
  const log = state.activeEventAppendLog;
  if (!log || log.baseRef !== state.activeEvents) {
    return state.activeEvents as HarnessEventEnvelope[];
  }
  if (log.chunks.length === 0 && log.tail.length === 0) {
    return state.activeEvents as HarnessEventEnvelope[];
  }

  let total = state.activeEvents.length + log.tail.length;
  for (let i = 0; i < log.chunks.length; i += 1) {
    total += log.chunks[i]!.length;
  }

  const merged = new Array<HarnessEventEnvelope>(total);
  let offset = 0;
  for (let i = 0; i < state.activeEvents.length; i += 1) {
    merged[offset++] = state.activeEvents[i]!;
  }
  for (let i = 0; i < log.chunks.length; i += 1) {
    const chunk = log.chunks[i]!;
    for (let j = 0; j < chunk.length; j += 1) {
      merged[offset++] = chunk[j]!;
    }
  }
  for (let i = 0; i < log.tail.length; i += 1) {
    merged[offset++] = log.tail[i]!;
  }
  return merged;
}
