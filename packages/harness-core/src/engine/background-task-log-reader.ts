import fs from "node:fs/promises";

const SCAN_CHUNK_BYTES = 64 * 1024;
const CHECKPOINT_STRIDE_BYTES = 64 * 1024;
const TAIL_SIGNATURE_BYTES = 64;
const MAX_CACHED_INDEXES = 128;

interface DiskLogCheckpoint {
  byteOffset: number;
  charOffset: number;
}

interface DiskLogIndex {
  ino?: number;
  mtimeMs?: number;
  sizeBytes: number;
  totalChars: number;
  /** 按 byteOffset 与 charOffset 严格单调递增，首位始终为 { byteOffset: 0, charOffset: 0 } */
  checkpoints: DiskLogCheckpoint[];
  /** 已索引末尾的最近若干字节指纹，用于校验磁盘文件是否纯追加而非覆写 */
  tailSignature?: {
    byteOffset: number;
    bytes: Buffer;
  };
}

export interface DiskLogWindowRequest {
  offsetChars?: number;
  limitChars: number;
  tailChars?: number;
}

export interface DiskLogWindowResult {
  content: string;
  totalChars: number;
  startOffset: number;
  endOffset: number;
}

/**
 * 在非文件末尾的 UTF-8 字节块中寻找最大的安全切分长度，避免把多字节 UTF-8 字符截断在块边界。
 * 返回的 `safeLen` 保证 `[0, safeLen)` 独立按 UTF-8 解码与完整文件解码结果完全一致。
 *
 * @author ding.shichen
 */
export function findSafeUtf8SplitLength(buf: Buffer, length: number): number {
  if (length <= 0) return 0;
  let idx = length - 1;
  let trailingCont = 0;
  while (idx >= 0 && trailingCont < 3 && (buf[idx]! & 0xc0) === 0x80) {
    idx -= 1;
    trailingCont += 1;
  }
  if (idx < 0) return length;
  const lead = buf[idx]!;
  const avail = length - idx;
  if (lead >= 0xc2 && lead <= 0xdf) return avail < 2 ? idx : length;
  if (lead >= 0xe0 && lead <= 0xef) return avail < 3 ? idx : length;
  if (lead >= 0xf0 && lead <= 0xf4) return avail < 4 ? idx : length;
  return length;
}

function isPureAscii(buf: Buffer, length: number): boolean {
  for (let i = 0; i < length; i += 1) {
    if (buf[i]! >= 0x80) return false;
  }
  return true;
}

function updateTailSignature(
  prev: DiskLogIndex["tailSignature"],
  chunk: Buffer,
  chunkStartByteOffset: number
): DiskLogIndex["tailSignature"] {
  if (chunk.byteLength === 0) return prev;
  if (chunk.byteLength >= TAIL_SIGNATURE_BYTES) {
    const start = chunk.byteLength - TAIL_SIGNATURE_BYTES;
    return {
      byteOffset: chunkStartByteOffset + start,
      bytes: Buffer.from(chunk.subarray(start))
    };
  }
  if (!prev) {
    return {
      byteOffset: chunkStartByteOffset,
      bytes: Buffer.from(chunk)
    };
  }
  const combined = Buffer.concat([prev.bytes, chunk]);
  if (combined.byteLength <= TAIL_SIGNATURE_BYTES) {
    return {
      byteOffset: prev.byteOffset,
      bytes: combined
    };
  }
  const drop = combined.byteLength - TAIL_SIGNATURE_BYTES;
  return {
    byteOffset: prev.byteOffset + drop,
    bytes: Buffer.from(combined.subarray(drop))
  };
}

function computeWindowBounds(
  totalChars: number,
  req: DiskLogWindowRequest
): { startOffset: number; endOffset: number } {
  if (typeof req.tailChars === "number" && req.tailChars > 0) {
    const tail = Math.min(262_144, Math.max(256, req.tailChars));
    return {
      startOffset: Math.max(0, totalChars - tail),
      endOffset: totalChars
    };
  }
  if (typeof req.offsetChars === "number" && req.offsetChars >= 0) {
    const startOffset = Math.min(totalChars, Math.max(0, req.offsetChars));
    return {
      startOffset,
      endOffset: Math.min(totalChars, startOffset + req.limitChars)
    };
  }
  if (totalChars > req.limitChars) {
    return {
      startOffset: Math.max(0, totalChars - req.limitChars),
      endOffset: totalChars
    };
  }
  return { startOffset: 0, endOffset: totalChars };
}

function findCheckpointAtOrBefore(
  checkpoints: readonly DiskLogCheckpoint[],
  targetCharOffset: number
): DiskLogCheckpoint {
  let lo = 0;
  let hi = checkpoints.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (checkpoints[mid]!.charOffset <= targetCharOffset) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return checkpoints[lo] ?? { byteOffset: 0, charOffset: 0 };
}

/**
 * 后台任务磁盘日志的按需窗口读取器：
 * - 为每个日志文件维护稀疏的 UTF-8 字节偏移 ↔ UTF-16 字符偏移检查点索引（LRU 限制容量）；
 * - 实时追加写入时同步推进索引，常规尾读仅读取末尾必要字节，空增量读零文件读取，增量读仅读取新增字节；
 * - 进程重启或读取冷文件时以固定 64 KiB 缓冲流式建立索引并在单趟内捕获请求窗口，严禁将整份大日志一次性读入内存。
 *
 * @author ding.shichen
 */
export class BackgroundTaskDiskLogReader {
  private readonly indexCache = new Map<string, DiskLogIndex>();

  private getCachedIndex(filePath: string): DiskLogIndex | undefined {
    const existing = this.indexCache.get(filePath);
    if (!existing) return undefined;
    // LRU 刷新
    this.indexCache.delete(filePath);
    this.indexCache.set(filePath, existing);
    return existing;
  }

  private setCachedIndex(filePath: string, index: DiskLogIndex): void {
    this.indexCache.delete(filePath);
    this.indexCache.set(filePath, index);
    while (this.indexCache.size > MAX_CACHED_INDEXES) {
      const oldestKey = this.indexCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.indexCache.delete(oldestKey);
    }
  }

  /** 移除单个日志或指定目录前缀下的全部缓存索引。 */
  invalidate(filePathOrDirPrefix: string): void {
    if (this.indexCache.delete(filePathOrDirPrefix)) {
      return;
    }
    for (const key of Array.from(this.indexCache.keys())) {
      if (key.startsWith(filePathOrDirPrefix)) {
        this.indexCache.delete(key);
      }
    }
  }

  clear(): void {
    this.indexCache.clear();
  }

  /**
   * 当管理器亲自向日志文件追加一块 UTF-8 数据时同步推进内存索引，
   * 使后续尾读、空增量读和增量读无需重新扫描文件前段。
   *
   * @author ding.shichen
   */
  recordAppendedChunk(
    filePath: string,
    chunkBytes: Buffer,
    chunkUtf16Chars: number,
    options?: { createIfMissing?: boolean }
  ): void {
    if (chunkBytes.byteLength === 0) return;
    let index = this.getCachedIndex(filePath);
    if (!index) {
      if (!options?.createIfMissing) return;
      index = {
        sizeBytes: 0,
        totalChars: 0,
        checkpoints: [{ byteOffset: 0, charOffset: 0 }]
      };
    }
    const chunkStartByte = index.sizeBytes;
    const chunkStartChar = index.totalChars;
    let lastCp = index.checkpoints[index.checkpoints.length - 1]!;

    // 若单次追加体积超过检查点步长，同步切分补齐中间稀疏检查点，避免中段分页回退大范围扫描
    if (chunkBytes.byteLength >= CHECKPOINT_STRIDE_BYTES) {
      let localPos = 0;
      let runningByte = chunkStartByte;
      let runningChar = chunkStartChar;
      while (localPos < chunkBytes.byteLength) {
        const remaining = chunkBytes.byteLength - localPos;
        const stepMax = Math.min(SCAN_CHUNK_BYTES, remaining);
        const isLast = localPos + stepMax >= chunkBytes.byteLength;
        const stepBuf = chunkBytes.subarray(localPos, localPos + stepMax);
        const safeLen = isLast ? stepMax : findSafeUtf8SplitLength(stepBuf, stepMax);
        const advance = safeLen > 0 ? safeLen : stepMax;
        const part = chunkBytes.subarray(localPos, localPos + advance);
        const partChars = isPureAscii(part, advance) ? advance : part.toString("utf8").length;
        localPos += advance;
        runningByte += advance;
        runningChar += partChars;
        if (runningByte - lastCp.byteOffset >= CHECKPOINT_STRIDE_BYTES) {
          lastCp = { byteOffset: runningByte, charOffset: runningChar };
          index.checkpoints.push(lastCp);
        }
      }
      index.sizeBytes = runningByte;
      index.totalChars = runningChar;
    } else {
      index.sizeBytes = chunkStartByte + chunkBytes.byteLength;
      index.totalChars = chunkStartChar + chunkUtf16Chars;
      if (index.sizeBytes - lastCp.byteOffset >= CHECKPOINT_STRIDE_BYTES) {
        index.checkpoints.push({
          byteOffset: index.sizeBytes,
          charOffset: index.totalChars
        });
      }
    }

    // 文件刚被写入，清除旧 mtime 以便下一次读取用 tailSignature 验证后刷新 stat 缓存
    index.mtimeMs = undefined;
    index.tailSignature = updateTailSignature(index.tailSignature, chunkBytes, chunkStartByte);
    this.setCachedIndex(filePath, index);
  }

  /**
   * 按 UTF-16 字符游标读取磁盘日志窗口；文件不存在或不可读时返回 `null` 供上层回退到内存缓冲。
   *
   * @author ding.shichen
   */
  async readWindow(
    filePath: string,
    req: DiskLogWindowRequest
  ): Promise<DiskLogWindowResult | null> {
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(filePath);
    } catch {
      this.indexCache.delete(filePath);
      return null;
    }

    const fileSize = stat.size;
    const cached = this.getCachedIndex(filePath);

    // 极速路径：文件尺寸、inode 与修改时间完全未变 -> 无需打开文件即可服务空增量读
    if (
      cached &&
      cached.sizeBytes === fileSize &&
      cached.ino === stat.ino &&
      cached.mtimeMs !== undefined &&
      cached.mtimeMs === stat.mtimeMs
    ) {
      const { startOffset, endOffset } = computeWindowBounds(cached.totalChars, req);
      if (startOffset >= endOffset) {
        return {
          content: "",
          totalChars: cached.totalChars,
          startOffset,
          endOffset
        };
      }
      const fh = await fs.open(filePath, "r");
      try {
        const content = await this.readSliceWithIndex(fh, fileSize, cached, startOffset, endOffset);
        return { content, totalChars: cached.totalChars, startOffset, endOffset };
      } finally {
        await fh.close();
      }
    }

    const fh = await fs.open(filePath, "r");
    try {
      if (cached && cached.sizeBytes <= fileSize) {
        const sigMatches = await this.verifyTailSignature(fh, cached);
        if (sigMatches) {
          if (cached.sizeBytes === fileSize) {
            cached.ino = stat.ino;
            cached.mtimeMs = stat.mtimeMs;
            const { startOffset, endOffset } = computeWindowBounds(cached.totalChars, req);
            const content =
              startOffset >= endOffset
                ? ""
                : await this.readSliceWithIndex(fh, fileSize, cached, startOffset, endOffset);
            return { content, totalChars: cached.totalChars, startOffset, endOffset };
          }

          // 文件纯追加增长：仅流式读取新增区间 [cached.sizeBytes, fileSize)
          const oldTotalChars = cached.totalChars;
          const captureWindow =
            typeof req.offsetChars === "number" &&
            req.offsetChars >= oldTotalChars &&
            !(typeof req.tailChars === "number" && req.tailChars > 0)
              ? {
                  startOffset: req.offsetChars,
                  endOffset: req.offsetChars + req.limitChars
                }
              : undefined;

          const captured = await this.scanRangeIntoIndex(
            fh,
            cached,
            cached.sizeBytes,
            fileSize,
            captureWindow
          );
          cached.ino = stat.ino;
          cached.mtimeMs = stat.mtimeMs;
          this.setCachedIndex(filePath, cached);

          const { startOffset, endOffset } = computeWindowBounds(cached.totalChars, req);
          if (startOffset >= endOffset) {
            return { content: "", totalChars: cached.totalChars, startOffset, endOffset };
          }
          if (
            captureWindow &&
            captured !== undefined &&
            startOffset === captureWindow.startOffset &&
            endOffset <= captureWindow.endOffset
          ) {
            return {
              content: captured.slice(0, endOffset - startOffset),
              totalChars: cached.totalChars,
              startOffset,
              endOffset
            };
          }
          const content = await this.readSliceWithIndex(fh, fileSize, cached, startOffset, endOffset);
          return { content, totalChars: cached.totalChars, startOffset, endOffset };
        }
      }

      // 冷文件或已被截断/覆写：以固定 64 KiB 缓冲流式建立稀疏索引并在单趟内捕获目标窗口
      const freshIndex: DiskLogIndex = {
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        sizeBytes: 0,
        totalChars: 0,
        checkpoints: [{ byteOffset: 0, charOffset: 0 }]
      };

      const isExplicitOffset =
        typeof req.offsetChars === "number" &&
        req.offsetChars >= 0 &&
        !(typeof req.tailChars === "number" && req.tailChars > 0);
      const wantedTailChars =
        typeof req.tailChars === "number" && req.tailChars > 0
          ? Math.min(262_144, Math.max(256, req.tailChars))
          : !isExplicitOffset
            ? req.limitChars
            : undefined;

      const captured = await this.scanRangeIntoIndex(
        fh,
        freshIndex,
        0,
        fileSize,
        isExplicitOffset
          ? {
              startOffset: req.offsetChars!,
              endOffset: req.offsetChars! + req.limitChars
            }
          : undefined,
        wantedTailChars
      );
      freshIndex.ino = stat.ino;
      freshIndex.mtimeMs = stat.mtimeMs;
      this.setCachedIndex(filePath, freshIndex);

      const { startOffset, endOffset } = computeWindowBounds(freshIndex.totalChars, req);
      if (startOffset >= endOffset) {
        return { content: "", totalChars: freshIndex.totalChars, startOffset, endOffset };
      }
      if (captured !== undefined) {
        if (wantedTailChars !== undefined) {
          const wantedLen = endOffset - startOffset;
          if (captured.length >= wantedLen) {
            return {
              content: captured.slice(captured.length - wantedLen),
              totalChars: freshIndex.totalChars,
              startOffset,
              endOffset
            };
          }
        } else if (isExplicitOffset) {
          return {
            content: captured.slice(0, endOffset - startOffset),
            totalChars: freshIndex.totalChars,
            startOffset,
            endOffset
          };
        }
      }
      const content = await this.readSliceWithIndex(
        fh,
        fileSize,
        freshIndex,
        startOffset,
        endOffset
      );
      return { content, totalChars: freshIndex.totalChars, startOffset, endOffset };
    } finally {
      await fh.close();
    }
  }

  private async verifyTailSignature(
    fh: fs.FileHandle,
    index: DiskLogIndex
  ): Promise<boolean> {
    if (index.sizeBytes === 0 || !index.tailSignature) {
      return index.sizeBytes === 0;
    }
    const sig = index.tailSignature;
    const probe = Buffer.allocUnsafe(sig.bytes.byteLength);
    let totalRead = 0;
    while (totalRead < sig.bytes.byteLength) {
      const { bytesRead } = await fh.read(
        probe,
        totalRead,
        sig.bytes.byteLength - totalRead,
        sig.byteOffset + totalRead
      );
      if (bytesRead <= 0) return false;
      totalRead += bytesRead;
    }
    return probe.equals(sig.bytes);
  }

  /**
   * 从 `startByte` 到 `endByte` 以固定 64 KiB 缓冲流式扫描 UTF-8 日志并更新稀疏检查点。
   * 可选在单趟扫描过程中顺带捕获精确的 `[startOffset, endOffset)` 区间或末尾 `wantedTailChars` 字符。
   */
  private async scanRangeIntoIndex(
    fh: fs.FileHandle,
    index: DiskLogIndex,
    startByte: number,
    endByte: number,
    captureRange?: { startOffset: number; endOffset: number },
    wantedTailChars?: number
  ): Promise<string | undefined> {
    const chunkBuf = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
    let carryoverLen = 0;
    let filePos = startByte;
    let runningByteOffset = startByte;
    let runningCharOffset = index.totalChars;

    const rangeParts: string[] = [];
    let tailBuffer = "";
    const tailCaptureByteThreshold =
      wantedTailChars !== undefined ? Math.max(startByte, endByte - (3 * wantedTailChars + 16)) : Infinity;

    while (filePos < endByte || carryoverLen > 0) {
      let validLen = carryoverLen;
      if (filePos < endByte) {
        const toRead = Math.min(SCAN_CHUNK_BYTES - carryoverLen, endByte - filePos);
        const { bytesRead } = await fh.read(chunkBuf, carryoverLen, toRead, filePos);
        if (bytesRead <= 0) {
          filePos = endByte;
        } else {
          filePos += bytesRead;
          validLen += bytesRead;
        }
      }
      if (validLen === 0) break;

      const isEof = filePos >= endByte;
      const safeLen = isEof ? validLen : findSafeUtf8SplitLength(chunkBuf, validLen);
      if (safeLen === 0 && !isEof) {
        carryoverLen = validLen;
        continue;
      }

      const sliceBuf = chunkBuf.subarray(0, safeLen);
      const chunkStartByte = runningByteOffset;
      const chunkStartChar = runningCharOffset;

      let decodedText: string | undefined;
      let chunkChars: number;
      if (isPureAscii(sliceBuf, safeLen)) {
        chunkChars = safeLen;
      } else {
        decodedText = sliceBuf.toString("utf8");
        chunkChars = decodedText.length;
      }

      const chunkEndByte = chunkStartByte + safeLen;
      const chunkEndChar = chunkStartChar + chunkChars;

      // 单趟捕获指定偏移窗口
      if (
        captureRange &&
        chunkEndChar > captureRange.startOffset &&
        chunkStartChar < captureRange.endOffset
      ) {
        const text = decodedText ?? sliceBuf.toString("utf8");
        const localStart = Math.max(0, captureRange.startOffset - chunkStartChar);
        const localEnd = Math.min(chunkChars, captureRange.endOffset - chunkStartChar);
        if (localEnd > localStart) {
          rangeParts.push(text.slice(localStart, localEnd));
        }
      }

      // 单趟捕获尾部字符（仅在靠近文件末尾的最后 <= 3*tail + 16 字节内才解码分配字符串）
      if (wantedTailChars !== undefined && chunkEndByte > tailCaptureByteThreshold) {
        const text = decodedText ?? sliceBuf.toString("utf8");
        tailBuffer += text;
        if (tailBuffer.length > wantedTailChars * 2) {
          tailBuffer = tailBuffer.slice(tailBuffer.length - wantedTailChars);
        }
      }

      index.tailSignature = updateTailSignature(index.tailSignature, sliceBuf, chunkStartByte);
      runningByteOffset = chunkEndByte;
      runningCharOffset = chunkEndChar;

      const lastCp = index.checkpoints[index.checkpoints.length - 1]!;
      if (runningByteOffset - lastCp.byteOffset >= CHECKPOINT_STRIDE_BYTES) {
        index.checkpoints.push({
          byteOffset: runningByteOffset,
          charOffset: runningCharOffset
        });
      }

      carryoverLen = validLen - safeLen;
      if (carryoverLen > 0) {
        chunkBuf.copy(chunkBuf, 0, safeLen, validLen);
      }
    }

    index.sizeBytes = runningByteOffset;
    index.totalChars = runningCharOffset;

    if (captureRange) {
      return rangeParts.join("");
    }
    if (wantedTailChars !== undefined) {
      return tailBuffer.length > wantedTailChars
        ? tailBuffer.slice(tailBuffer.length - wantedTailChars)
        : tailBuffer;
    }
    return undefined;
  }

  /**
   * 借助已校验的稀疏检查点索引，只读取目标 UTF-16 字符区间所需的最小字节范围。
   */
  private async readSliceWithIndex(
    fh: fs.FileHandle,
    fileSize: number,
    index: DiskLogIndex,
    startOffset: number,
    endOffset: number
  ): Promise<string> {
    if (startOffset >= endOffset || fileSize === 0) return "";
    const wantedChars = endOffset - startOffset;

    // 尾部读取极速路径：任意 K 个 UTF-16 码元在 UTF-8 中至多占 3*K 字节，
    // 从末尾向前多读 16 字节可完全吸收起始处可能被截断的最多 3 个续字节。
    if (endOffset === index.totalChars) {
      const maxTailBytes = 3 * wantedChars + 16;
      const readStart = Math.max(0, fileSize - maxTailBytes);
      const readLen = fileSize - readStart;
      const buf = Buffer.allocUnsafe(readLen);
      let got = 0;
      while (got < readLen) {
        const { bytesRead } = await fh.read(buf, got, readLen - got, readStart + got);
        if (bytesRead <= 0) break;
        got += bytesRead;
      }
      const decoded = buf.subarray(0, got).toString("utf8");
      if (readStart === 0) {
        return decoded.slice(startOffset, endOffset);
      }
      return decoded.length > wantedChars
        ? decoded.slice(decoded.length - wantedChars)
        : decoded;
    }

    // 任意中段分页路径：二分定位最近检查点（距目标至多 64 KiB），只流式读到 endOffset 即止
    const cp = findCheckpointAtOrBefore(index.checkpoints, startOffset);
    const chunkBuf = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
    let carryoverLen = 0;
    let filePos = cp.byteOffset;
    let curChar = cp.charOffset;
    const parts: string[] = [];

    while ((filePos < fileSize || carryoverLen > 0) && curChar < endOffset) {
      let validLen = carryoverLen;
      if (filePos < fileSize) {
        const toRead = Math.min(SCAN_CHUNK_BYTES - carryoverLen, fileSize - filePos);
        const { bytesRead } = await fh.read(chunkBuf, carryoverLen, toRead, filePos);
        if (bytesRead <= 0) {
          filePos = fileSize;
        } else {
          filePos += bytesRead;
          validLen += bytesRead;
        }
      }
      if (validLen === 0) break;

      const isEof = filePos >= fileSize;
      const safeLen = isEof ? validLen : findSafeUtf8SplitLength(chunkBuf, validLen);
      if (safeLen === 0 && !isEof) {
        carryoverLen = validLen;
        continue;
      }

      const sliceBuf = chunkBuf.subarray(0, safeLen);
      let decodedText: string | undefined;
      let chunkChars: number;
      if (isPureAscii(sliceBuf, safeLen)) {
        chunkChars = safeLen;
      } else {
        decodedText = sliceBuf.toString("utf8");
        chunkChars = decodedText.length;
      }

      const nextChar = curChar + chunkChars;
      if (nextChar > startOffset && curChar < endOffset) {
        const text = decodedText ?? sliceBuf.toString("utf8");
        const localStart = Math.max(0, startOffset - curChar);
        const localEnd = Math.min(chunkChars, endOffset - curChar);
        if (localEnd > localStart) {
          parts.push(text.slice(localStart, localEnd));
        }
      }

      curChar = nextChar;
      carryoverLen = validLen - safeLen;
      if (carryoverLen > 0) {
        chunkBuf.copy(chunkBuf, 0, safeLen, validLen);
      }
    }

    return parts.join("");
  }
}
