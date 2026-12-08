/**
 * 文本文件分层流式读取护栏：
 * 禁止将超大文件整份读入内存后再切片，按字节与估算 Token 预算流式逐块扫描，
 * 并返回是否截断及 `offset`/`limit` 续读信息。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { textFileRevision } from "./file-edit.js";
import type { ReadTextWindowOptions, ReadTextWindowResult } from "@tracking-harness/protocol";

export const DEFAULT_READ_LIMIT_LINES = 500;
export const DEFAULT_READ_MAX_BYTES = 256 * 1024; // 256 KB
export const DEFAULT_READ_MAX_TOKENS = 25_000;
export const DEFAULT_READ_MAX_CHARS = DEFAULT_READ_MAX_TOKENS * 4; // 100,000 chars

export const ALLOW_LARGE_HARD_MAX_BYTES = 8 * 1024 * 1024; // 8 MB 硬上限
export const ALLOW_LARGE_HARD_MAX_TOKENS = 200_000;
export const ALLOW_LARGE_HARD_MAX_CHARS = ALLOW_LARGE_HARD_MAX_TOKENS * 4; // 800,000 chars
export const ALLOW_LARGE_HARD_MAX_LINES = 20_000;

const STREAM_CHUNK_SIZE = 64 * 1024;

function normalizeLineText(raw: string): string {
  return raw.endsWith("\r") ? raw.slice(0, -1) : raw;
}

/**
 * 流式窗口读取工作区/沙箱文本文件，防止超大文件一次性加载入内存。
 *
 * @author ding.shichen
 */
export async function readTextFileWindow(
  absPath: string,
  options: ReadTextWindowOptions = {}
): Promise<ReadTextWindowResult> {
  const fh = await fs.open(absPath, "r");
  try {
    const stat = await fh.stat({ bigint: true });
    const revision = textFileRevision(stat);
    const size = Number(stat.size);
    if (stat.isDirectory()) {
      throw new Error(`Cannot read directory as text file: ${absPath}`);
    }

    const allowLarge = options.allowLarge === true;
    const rejectBinary = options.rejectBinary !== false;
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const requestedLimit =
      options.limit !== undefined
        ? Math.max(1, Math.floor(options.limit))
        : allowLarge
          ? ALLOW_LARGE_HARD_MAX_LINES
          : DEFAULT_READ_LIMIT_LINES;
    const effectiveLimit = allowLarge
      ? Math.min(requestedLimit, ALLOW_LARGE_HARD_MAX_LINES)
      : requestedLimit;

    const maxOutputBytes = allowLarge ? ALLOW_LARGE_HARD_MAX_BYTES : DEFAULT_READ_MAX_BYTES;
    const maxOutputChars = allowLarge ? ALLOW_LARGE_HARD_MAX_CHARS : DEFAULT_READ_MAX_CHARS;

    if (size === 0) {
      return {
        content: "",
        startLine: 1,
        endLine: 0,
        hasMore: false,
        partial: offset > 0,
        truncatedByBudget: false,
        fileSizeBytes: 0,
        totalLines: 0,
        revision
      };
    }

    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(STREAM_CHUNK_SIZE);

    let currentLineIndex = 0;
    let pendingLine = "";
    let collectedBytes = 0;
    let collectedChars = 0;
    let truncatedByBudget = false;
    let incompleteLastLine = false;
    let reachedEof = false;
    let checkedFirstChunk = false;
    const collectedLines: string[] = [];

    const pushCompletedLine = (rawLine: string): boolean => {
      const line = normalizeLineText(rawLine);
      const idx = currentLineIndex;
      currentLineIndex += 1;

      if (idx < offset) {
        return true;
      }

      if (collectedLines.length >= effectiveLimit) {
        return false;
      }

      const lineBytes = Buffer.byteLength(line, "utf8") + (collectedLines.length > 0 ? 1 : 0);
      const lineChars = line.length + (collectedLines.length > 0 ? 1 : 0);

      // 若单行自身极端庞大，也确保不会突破硬内存预算；至少在首个收集行时保留安全前缀
      if (
        collectedBytes + lineBytes > maxOutputBytes ||
        collectedChars + lineChars > maxOutputChars
      ) {
        if (collectedLines.length === 0) {
          incompleteLastLine = true;
          const safeCharCap = Math.max(256, maxOutputChars);
          collectedLines.push(line.slice(0, safeCharCap));
          collectedBytes += Buffer.byteLength(collectedLines[0]!, "utf8");
          collectedChars += collectedLines[0]!.length;
        }
        truncatedByBudget = true;
        return false;
      }

      collectedLines.push(line);
      collectedBytes += lineBytes;
      collectedChars += lineChars;
      return true;
    };

    let position = 0;
    let stopReading = false;
    let endedWithNewline = false;

    while (!stopReading) {
      const { bytesRead } = await fh.read(buffer, 0, STREAM_CHUNK_SIZE, position);
      if (bytesRead === 0) {
        if (endedWithNewline && !stopReading) {
          if (!pushCompletedLine("")) break;
        }
        reachedEof = true;
        break;
      }
      position += bytesRead;
      const chunk = buffer.subarray(0, bytesRead);

      if (!checkedFirstChunk) {
        checkedFirstChunk = true;
        if (rejectBinary) {
          const scanLen = Math.min(chunk.byteLength, 8192);
          for (let i = 0; i < scanLen; i += 1) {
            if (chunk[i] === 0x00) {
              throw new Error(
                "检测到二进制文件内容（包含 NUL 字节），不能作为文本读取。请使用专用媒体工具或检查文件格式。"
              );
            }
          }
        }
      }

      const decoded = decoder.write(chunk);
      let cursor = 0;
      while (true) {
        const nlIdx = decoded.indexOf("\n", cursor);
        if (nlIdx < 0) {
          const rest = decoded.slice(cursor);
          if (rest.length > 0) {
            endedWithNewline = false;
          }
          pendingLine += rest;
          if (
            currentLineIndex >= offset &&
            collectedLines.length === 0 &&
            pendingLine.length > maxOutputChars
          ) {
            // 超长无换行单行保护：立即截断避免单行把内存打爆
            const safeSlice = pendingLine.slice(0, maxOutputChars);
            collectedLines.push(safeSlice);
            truncatedByBudget = true;
            incompleteLastLine = true;
            stopReading = true;
          }
          break;
        }
        const fullLine = pendingLine + decoded.slice(cursor, nlIdx);
        pendingLine = "";
        cursor = nlIdx + 1;
        endedWithNewline = true;
        if (!pushCompletedLine(fullLine)) {
          stopReading = true;
          break;
        }
      }

      if (!stopReading && position >= size) {
        const trailing = decoder.end();
        const finalLine = pendingLine + trailing;
        pendingLine = "";
        if (finalLine.length > 0 || endedWithNewline) {
          if (!pushCompletedLine(finalLine)) {
            stopReading = true;
            break;
          }
        }
        reachedEof = true;
        break;
      }
    }

    if (textFileRevision(await fh.stat({ bigint: true })) !== revision) {
      throw new Error("File changed during read. Call read_file again.");
    }
    const hasMore = !reachedEof;
    const startLine = offset + 1;
    const endLine = collectedLines.length > 0 ? offset + collectedLines.length : offset;
    const partial = offset > 0 || hasMore;

    return {
      content: collectedLines.join("\n"),
      startLine,
      endLine,
      ...(hasMore ? { nextOffset: endLine } : {}),
      hasMore,
      partial,
      truncatedByBudget,
      fileSizeBytes: size,
      ...(incompleteLastLine ? { incompleteLastLine } : {}),
      revision,
      ...(reachedEof ? { totalLines: currentLineIndex } : {})
    };
  } finally {
    await fh.close();
  }
}
