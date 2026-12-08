import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  performStrictStringReplacement,
  validateSafeUtf8Text,
  type EditFileResult,
  type PrepareTextFileMutation,
  type WriteFileResult
} from "@tracking-harness/protocol";

export { performStrictStringReplacement, validateSafeUtf8Text };

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const fileWrites = new Map<string, Promise<unknown>>();

export function textFileRevision(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export async function queueFileWrite<T>(absPath: string, write: () => Promise<T>): Promise<T> {
  const key = process.platform === "win32" ? absPath.toLowerCase() : absPath;
  const pending = (fileWrites.get(key) ?? Promise.resolve()).catch(() => {}).then(write);
  fileWrites.set(key, pending);
  try {
    return await pending;
  } finally {
    if (fileWrites.get(key) === pending) fileWrites.delete(key);
  }
}

/** 在队列内校验并写回实际读取的版本，避免同文件读改写互相覆盖。 */
export function mutateTextFile(
  absPath: string,
  relPosix: string,
  prepare: PrepareTextFileMutation
): Promise<WriteFileResult> {
  const changed = { error: `Error: '${relPosix}' changed on disk. Call read_file again before retrying.` };
  return queueFileWrite(absPath, async () => {
    const handle = await fs.open(absPath, "r").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    let snapshot: Parameters<PrepareTextFileMutation>[0] = null;
    if (handle) {
      try {
        const before = textFileRevision(await handle.stat({ bigint: true }));
        const bytes = await handle.readFile();
        if (textFileRevision(await handle.stat({ bigint: true })) !== before) return changed;
        if (bytes.includes(0)) {
          return { error: `Error: '${relPosix}' contains NUL bytes. Refusing text edit.` };
        }
        try {
          snapshot = { content: utf8FatalDecoder.decode(bytes), revision: before };
        } catch {
          return { error: `Error: '${relPosix}' is not valid UTF-8. Refusing text edit.` };
        }
      } finally {
        await handle.close();
      }
    }

    const next = prepare(snapshot);
    if ("error" in next) return next;
    const validationError = validateSafeUtf8Text(next.content);
    if (validationError) return { error: validationError };
    if (snapshot && next.content === snapshot.content) {
      next.onCommit?.(snapshot.revision);
      return { path: relPosix };
    }
    if (!snapshot) await fs.mkdir(path.dirname(absPath), { recursive: true });
    const writer = await fs.open(absPath, snapshot ? "r+" : "wx").catch((error: NodeJS.ErrnoException) => {
      if (error.code === (snapshot ? "ENOENT" : "EEXIST")) return null;
      throw error;
    });
    if (!writer) return changed;
    let revision: string | undefined;
    try {
      if (snapshot && textFileRevision(await writer.stat({ bigint: true })) !== snapshot.revision) return changed;
      const bytes = Buffer.from(next.content, "utf8");
      await writer.writeFile(bytes);
      if (snapshot) await writer.truncate(bytes.length);
      if (next.onCommit) revision = textFileRevision(await writer.stat({ bigint: true }));
    } finally {
      await writer.close();
    }
    if (revision) next.onCommit?.(revision);
    return { path: relPosix };
  });
}

export async function editTextFileStrict(
  absPath: string,
  relPosix: string,
  oldString: string,
  newString: string,
  replaceAll = false
): Promise<EditFileResult> {
  let occurrences = 0;
  const result = await mutateTextFile(absPath, relPosix, (snapshot) => {
    if (!snapshot) return { error: `Error: File '${relPosix}' not found.` };
    const replacement = performStrictStringReplacement(snapshot.content, oldString, newString, replaceAll, relPosix);
    if ("error" in replacement) return replacement;
    occurrences = replacement.occurrences;
    return { content: replacement.updated };
  });
  return result.error ? result : { ...result, occurrences };
}
