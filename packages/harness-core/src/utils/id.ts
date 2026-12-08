/** 生成带前缀的随机编号，环境没有随机 UUID 时退回时间与随机串。 */
export function createId(prefix = "id"): string {
  const uuid =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${uuid}`;
}

/** 返回当前 UTC 时间的 ISO 字符串，事件和记录统一用它记时间。 */
export function nowIso(): string {
  return new Date().toISOString();
}

/** 把路径收成以 `/` 开头的虚拟路径，并消掉 `.` 与可回退的 `..`。 */
export function normalizePosixPath(input: string): string {
  const slashed = input.replaceAll("\\", "/");
  const prefixed = slashed.startsWith("/") ? slashed : `/${slashed}`;
  const parts: string[] = [];
  for (const segment of prefixed.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return `/${parts.join("/")}`;
}
