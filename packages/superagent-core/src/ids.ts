import { createHash } from "node:crypto";

/**
 * 基于输入值生成确定性 32 位十六进制内容寻址 ID，用于 Trigger、Eval、Decision、Ticket、Input 与 Outbox 幂等去重。
 * @author ding.shichen
 */
export function key(...values: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 32);
}
