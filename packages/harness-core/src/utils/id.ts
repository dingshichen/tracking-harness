export function createId(prefix = "id"): string {
  const uuid =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${uuid}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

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
