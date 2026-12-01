/**
 * 严格字符串替换与 UTF-8 编码校验工具：
 * 与 Deep Agents `performStringReplacement` 语义严格对齐，拒绝多处命中时静默只改第一处，
 * 拒绝非合法 UTF-8 文件或含畸形孤立代理项/NUL 字节的写入。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import type { EditFileResult } from "@tracking-harness/protocol";

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

/**
 * 检测字符串是否包含会破坏文本文件的 NUL 字节或孤立 UTF-16 代理项。
 *
 * @author ding.shichen
 */
export function validateSafeUtf8Text(text: string, label = "内容"): string | null {
  if (text.includes("\u0000")) {
    return `${label}包含非法 NUL (\\x00) 控制字节，已拒绝写入以避免破坏文件。`;
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (Number.isNaN(next) || next < 0xdc00 || next > 0xdfff) {
        return `${label}包含非法的孤立 UTF-16 高代理项字符，已拒绝写入。`;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return `${label}包含非法的孤立 UTF-16 低代理项字符，已拒绝写入。`;
    }
  }
  return null;
}

/**
 * 在内存中执行严格字符串替换（0 次命中或非 `replaceAll` 多处命中必须失败并返回可操作引导）。
 *
 * @author ding.shichen
 */
export function performStrictStringReplacement(
  existing: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  displayPath: string
): { updated: string; occurrences: number } | { error: string } {
  const oldValidationError = validateSafeUtf8Text(oldString, "old_string");
  if (oldValidationError) {
    return { error: oldValidationError };
  }
  const newValidationError = validateSafeUtf8Text(newString, "new_string");
  if (newValidationError) {
    return { error: newValidationError };
  }

  if (existing === "" && oldString === "") {
    return { updated: newString, occurrences: 0 };
  }
  if (oldString === "") {
    return {
      error: `Error: old_string cannot be empty when '${displayPath}' already has content.`
    };
  }

  const parts = existing.split(oldString);
  const occurrences = parts.length - 1;
  if (occurrences === 0) {
    return {
      error:
        `Error: String not found in '${displayPath}'. ` +
        `Please call read_file to verify the exact text, indentation, and line endings before retrying.`
    };
  }
  if (occurrences > 1 && !replaceAll) {
    return {
      error:
        `Error: String has multiple occurrences (appears ${occurrences} times) in '${displayPath}'. ` +
        `Use replace_all=true to replace all instances, or provide more surrounding context in old_string so the match is unique.`
    };
  }

  return {
    updated: parts.join(newString),
    occurrences
  };
}

/**
 * 读取并严格校验 UTF-8 文件后执行唯一匹配/全部替换编辑。
 *
 * @author ding.shichen
 */
export async function editTextFileStrict(
  absPath: string,
  relPosix: string,
  oldString: string,
  newString: string,
  replaceAll = false
): Promise<EditFileResult> {
  const rawBuf = await fs.readFile(absPath);
  for (let i = 0; i < Math.min(rawBuf.byteLength, 8192); i += 1) {
    if (rawBuf[i] === 0x00) {
      return {
        error: `Error: '${relPosix}' contains NUL bytes and appears to be binary; refusing text edit.`
      };
    }
  }

  let existing: string;
  try {
    existing = utf8FatalDecoder.decode(rawBuf);
  } catch {
    return {
      error: `Error: '${relPosix}' is not valid UTF-8 encoded text; refusing edit to prevent file corruption.`
    };
  }

  const result = performStrictStringReplacement(
    existing,
    oldString,
    newString,
    replaceAll,
    relPosix
  );
  if ("error" in result) {
    return { error: result.error };
  }

  await fs.writeFile(absPath, result.updated, "utf8");
  return { path: relPosix, occurrences: result.occurrences };
}
