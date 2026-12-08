/**
 * 二进制媒体文件（PDF 与图片）受控读取、页区间渲染及模型预算压缩工具。
 *
 * @author ding.shichen
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

/** 原始图片超过这个大小就不再尝试送进模型。 */
export const MAX_RAW_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MB 硬上限
/** 压缩后真正允许放进模型请求的图片大小。 */
export const MAX_IMAGE_PAYLOAD_BYTES = 2 * 1024 * 1024; // 送入模型图片预算 2 MB
/** 送进模型前，图片长边会被压到不超过这个像素。 */
export const MAX_IMAGE_DIMENSION = 1568; // 送入模型长边像素上限

/** 页数和体积都很小的 PDF 才允许整份直接读取。 */
export const MAX_INLINE_PDF_PAGES = 10; // 短 PDF 整读页数上限
/** 短 PDF 整份读取的体积上限，超过后必须改按页读取。 */
export const MAX_INLINE_PDF_BYTES = 4 * 1024 * 1024; // 短 PDF 整读体积上限 4 MB
/** 一次按页区间读取 PDF 时最多渲染的页数。 */
export const MAX_PDF_PAGES_PER_REQUEST = 20; // 按页区间单次最多渲染页数

/** 准备好交给模型的一张图片或一份文件内容。 */
export type MediaBlock =
  | { type: "image"; mimeType: string; data: string }
  | { type: "file"; mimeType: string; data: string; metadata?: { filename?: string } };

/** 媒体读取成功时返回的模型内容块，以及压缩或分页提示。 */
export interface MediaReadOutcome {
  ok: true;
  blocks: MediaBlock[];
  notices: string[];
}

/** 媒体无法按当前限制读取时返回的可读错误。 */
export interface MediaReadError {
  ok: false;
  error: string;
}

/** 媒体读取的统一结果，调用方先看 `ok` 再决定展示内容或错误。 */
export type MediaReadResult = MediaReadOutcome | MediaReadError;

interface ImageDimensions {
  width: number;
  height: number;
}

function bytesMatch(buf: Uint8Array, offset: number, sig: readonly number[]): boolean {
  if (offset + sig.length > buf.byteLength) return false;
  for (let i = 0; i < sig.length; i += 1) {
    if (buf[offset + i] !== sig[i]) return false;
  }
  return true;
}

/**
 * 解析常见图片格式（PNG / JPEG / GIF / WebP）的像素宽高。
 *
 * @author ding.shichen
 */
export function parseImageDimensions(bytes: Uint8Array, mimeType: string): ImageDimensions | null {
  if (mimeType === "image/png" || bytesMatch(bytes, 0, [0x89, 0x50, 0x4e, 0x47])) {
    if (bytes.byteLength < 24) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (mimeType === "image/gif" || bytesMatch(bytes, 0, [0x47, 0x49, 0x46, 0x38])) {
    if (bytes.byteLength < 10) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (mimeType === "image/jpeg" || bytesMatch(bytes, 0, [0xff, 0xd8, 0xff])) {
    let offset = 2;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    while (offset + 4 <= bytes.byteLength) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1]!;
      offset += 2;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (offset + 2 > bytes.byteLength) break;
      const segLen = view.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > bytes.byteLength) break;
      // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 7 <= bytes.byteLength) {
        const height = view.getUint16(offset + 3, false);
        const width = view.getUint16(offset + 5, false);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += segLen;
    }
    return null;
  }

  if (
    mimeType === "image/webp" ||
    (bytesMatch(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
      bytesMatch(bytes, 8, [0x57, 0x45, 0x42, 0x50]))
  ) {
    if (bytes.byteLength < 30) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (chunk === "VP8X") {
      const w = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const h = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return { width: w, height: h };
    }
    if (chunk === "VP8 " && bytesMatch(bytes, 23, [0x9d, 0x01, 0x2a])) {
      const w = view.getUint16(26, true) & 0x3fff;
      const h = view.getUint16(28, true) & 0x3fff;
      return { width: w, height: h };
    }
    if (chunk === "VP8L" && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >> 14) & 0x3fff) + 1;
      return { width: w, height: h };
    }
  }

  return null;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.byteLength);
  out.writeUInt32BE(data.byteLength, 0);
  out.write(type, 4, 4, "ascii");
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  const crc = crc32(out.subarray(4, 8 + data.byteLength));
  out.writeUInt32BE(crc, 8 + data.byteLength);
  return out;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface DecodedPng {
  width: number;
  height: number;
  colorType: number;
  channels: number;
  pixels: Uint8Array;
}

function decodeStandardPng(bytes: Uint8Array): DecodedPng | null {
  if (!bytesMatch(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatParts: Uint8Array[] = [];

  while (offset + 12 <= bytes.byteLength) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) return null;
    const chunkData = bytes.subarray(dataStart, dataEnd);

    if (type === "IHDR") {
      if (length < 13) return null;
      const cView = new DataView(chunkData.buffer, chunkData.byteOffset, chunkData.byteLength);
      width = cView.getUint32(0, false);
      height = cView.getUint32(4, false);
      bitDepth = chunkData[8]!;
      colorType = chunkData[9]!;
      const compression = chunkData[10]!;
      const filterMethod = chunkData[11]!;
      interlace = chunkData[12]!;
      if (compression !== 0 || filterMethod !== 0 || interlace !== 0 || bitDepth !== 8) {
        return null;
      }
    } else if (type === "IDAT") {
      idatParts.push(chunkData);
    } else if (type === "IEND") {
      break;
    }

    offset = dataEnd + 4;
  }

  const channelsByType: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const channels = channelsByType[colorType];
  if (!channels || width <= 0 || height <= 0 || idatParts.length === 0) {
    return null;
  }

  let rawScanlines: Buffer;
  try {
    rawScanlines = zlib.inflateSync(Buffer.concat(idatParts));
  } catch {
    return null;
  }

  const stride = width * channels;
  const expectedLen = (stride + 1) * height;
  if (rawScanlines.byteLength < expectedLen) {
    return null;
  }

  const pixels = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filterType = rawScanlines[rowStart]!;
    const outRow = y * stride;
    const prevRow = (y - 1) * stride;

    for (let x = 0; x < stride; x += 1) {
      const rawVal = rawScanlines[rowStart + 1 + x]!;
      const left = x >= channels ? pixels[outRow + x - channels]! : 0;
      const up = y > 0 ? pixels[prevRow + x]! : 0;
      const upLeft = y > 0 && x >= channels ? pixels[prevRow + x - channels]! : 0;

      let recon = rawVal;
      if (filterType === 1) recon = (rawVal + left) & 0xff;
      else if (filterType === 2) recon = (rawVal + up) & 0xff;
      else if (filterType === 3) recon = (rawVal + ((left + up) >> 1)) & 0xff;
      else if (filterType === 4) recon = (rawVal + paethPredictor(left, up, upLeft)) & 0xff;
      else if (filterType !== 0) return null;

      pixels[outRow + x] = recon;
    }
  }

  return { width, height, colorType, channels, pixels };
}

function resizePixelsBox(
  decoded: DecodedPng,
  targetWidth: number,
  targetHeight: number
): Uint8Array {
  const { width, height, channels, pixels } = decoded;
  if (targetWidth === width && targetHeight === height) {
    return pixels;
  }
  const out = new Uint8Array(targetWidth * targetHeight * channels);
  const scaleX = width / targetWidth;
  const scaleY = height / targetHeight;

  for (let ty = 0; ty < targetHeight; ty += 1) {
    const sy0 = Math.floor(ty * scaleY);
    const sy1 = Math.min(height - 1, Math.max(sy0, Math.ceil((ty + 1) * scaleY) - 1));
    for (let tx = 0; tx < targetWidth; tx += 1) {
      const sx0 = Math.floor(tx * scaleX);
      const sx1 = Math.min(width - 1, Math.max(sx0, Math.ceil((tx + 1) * scaleX) - 1));
      const count = (sy1 - sy0 + 1) * (sx1 - sx0 + 1);
      const outBase = (ty * targetWidth + tx) * channels;

      for (let c = 0; c < channels; c += 1) {
        let sum = 0;
        for (let sy = sy0; sy <= sy1; sy += 1) {
          for (let sx = sx0; sx <= sx1; sx += 1) {
            sum += pixels[(sy * width + sx) * channels + c]!;
          }
        }
        out[outBase + c] = Math.round(sum / count);
      }
    }
  }
  return out;
}

function encodePng(
  width: number,
  height: number,
  colorType: number,
  channels: number,
  pixels: Uint8Array
): Uint8Array {
  const stride = width * channels;
  const scanlines = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const srcStart = y * stride;
    scanlines[rowStart] = 1; // Sub filter 提升高分辨率图像压缩比
    for (let x = 0; x < stride; x += 1) {
      const cur = pixels[srcStart + x]!;
      const left = x >= channels ? pixels[srcStart + x - channels]! : 0;
      scanlines[rowStart + 1 + x] = (cur - left) & 0xff;
    }
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4, );
  ihdr[8] = 8; // bitDepth
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(scanlines, { level: 9 });
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const full = Buffer.concat([
    signature,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", new Uint8Array(0))
  ]);
  return new Uint8Array(full.buffer, full.byteOffset, full.byteLength);
}

async function runExternalCommand(
  cmd: string,
  args: string[],
  timeoutMs = 20_000
): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string; enoent: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // 忽略
      }
      resolve({ ok: false, code: null, stdout, stderr: `${stderr}\nCommand timed out`, enoent: false });
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const code = (err as NodeJS.ErrnoException).code;
      resolve({ ok: false, code: null, stdout, stderr: err.message, enoent: code === "ENOENT" });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout, stderr, enoent: false });
    });
  });
}

async function tryExternalImageResize(
  bytes: Uint8Array,
  mimeType: string,
  maxDim: number
): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  const ext =
    mimeType === "image/jpeg"
      ? ".jpg"
      : mimeType === "image/webp"
        ? ".webp"
        : mimeType === "image/gif"
          ? ".gif"
          : ".png";
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-img-"));
  const inPath = path.join(tmpDir, `input${ext}`);
  const outExt = mimeType === "image/png" ? ".png" : ".jpg";
  const outMime = outExt === ".png" ? "image/png" : "image/jpeg";
  const outPath = path.join(tmpDir, `output${outExt}`);
  try {
    await fs.writeFile(inPath, bytes);
    // 依次尝试 ImageMagick (`magick`) 与 `ffmpeg`
    const magickRes = await runExternalCommand("magick", [
      inPath,
      "-resize",
      `${maxDim}x${maxDim}>`,
      "-strip",
      "-quality",
      "85",
      outPath
    ]);
    if (magickRes.ok) {
      const outBuf = await fs.readFile(outPath).catch(() => null);
      if (outBuf && outBuf.byteLength > 0) {
        return {
          bytes: new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength),
          mimeType: outMime
        };
      }
    }

    const ffmpegRes = await runExternalCommand("ffmpeg", [
      "-y",
      "-i",
      inPath,
      "-vf",
      `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`,
      "-q:v",
      "4",
      outPath
    ]);
    if (ffmpegRes.ok) {
      const outBuf = await fs.readFile(outPath).catch(() => null);
      if (outBuf && outBuf.byteLength > 0) {
        return {
          bytes: new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength),
          mimeType: outMime
        };
      }
    }
    return null;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 将图片按模型预算（长边 <= 1568px，体积 <= 2 MB）进行缩放压缩。
 * 超出原始硬上限（20 MB）或无法压缩至预算内时返回可操作错误，引导先缩小图片后再读取。
 *
 * @author ding.shichen
 */
export async function prepareImageForModel(
  rawBytes: Uint8Array,
  mimeType: string,
  filePath: string
): Promise<MediaReadResult> {
  if (rawBytes.byteLength > MAX_RAW_IMAGE_BYTES) {
    const mb = (rawBytes.byteLength / (1024 * 1024)).toFixed(1);
    return {
      ok: false,
      error:
        `Error: Image '${filePath}' is too large (${mb}MB exceeds ${MAX_RAW_IMAGE_BYTES / (1024 * 1024)}MB raw limit). ` +
        `Please resize or compress the image before reading it.`
    };
  }

  const dims = parseImageDimensions(rawBytes, mimeType);
  const maxSide = dims ? Math.max(dims.width, dims.height) : 0;
  const needsResize = Boolean(dims && maxSide > MAX_IMAGE_DIMENSION);
  const needsSizeReduction = rawBytes.byteLength > MAX_IMAGE_PAYLOAD_BYTES;

  if (!needsResize && !needsSizeReduction) {
    return {
      ok: true,
      blocks: [
        {
          type: "image",
          mimeType,
          data: Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength).toString(
            "base64"
          )
        }
      ],
      notices: []
    };
  }

  // 优先走内置纯 TS PNG 无损缩放压缩管线
  if (mimeType === "image/png") {
    const decoded = decodeStandardPng(rawBytes);
    if (decoded) {
      let targetDim = MAX_IMAGE_DIMENSION;
      let compressedBytes: Uint8Array | null = null;
      let finalW = decoded.width;
      let finalH = decoded.height;

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const curMax = Math.max(decoded.width, decoded.height);
        const scale = curMax > targetDim ? targetDim / curMax : 1;
        finalW = Math.max(1, Math.round(decoded.width * scale));
        finalH = Math.max(1, Math.round(decoded.height * scale));
        const resizedPixels = resizePixelsBox(decoded, finalW, finalH);
        const candidate = encodePng(finalW, finalH, decoded.colorType, decoded.channels, resizedPixels);
        compressedBytes = candidate;
        if (candidate.byteLength <= MAX_IMAGE_PAYLOAD_BYTES) {
          break;
        }
        targetDim = Math.max(512, Math.floor(targetDim * 0.65));
      }

      if (compressedBytes && compressedBytes.byteLength <= MAX_IMAGE_PAYLOAD_BYTES) {
        return {
          ok: true,
          blocks: [
            {
              type: "image",
              mimeType: "image/png",
              data: Buffer.from(
                compressedBytes.buffer,
                compressedBytes.byteOffset,
                compressedBytes.byteLength
              ).toString("base64")
            }
          ],
          notices: [
            `Compressed PNG from ${decoded.width}x${decoded.height} (${rawBytes.byteLength}B) to ${finalW}x${finalH} (${compressedBytes.byteLength}B).`
          ]
        };
      }
    }
  }

  const externalResized = await tryExternalImageResize(rawBytes, mimeType, MAX_IMAGE_DIMENSION);
  if (externalResized && externalResized.bytes.byteLength <= MAX_IMAGE_PAYLOAD_BYTES) {
    return {
      ok: true,
      blocks: [
        {
          type: "image",
          mimeType: externalResized.mimeType,
          data: Buffer.from(
            externalResized.bytes.buffer,
            externalResized.bytes.byteOffset,
            externalResized.bytes.byteLength
          ).toString("base64")
        }
      ],
      notices: [
        `Compressed image (${rawBytes.byteLength}B -> ${externalResized.bytes.byteLength}B) to fit model budget.`
      ]
    };
  }

  const dimLabel = dims ? `${dims.width}x${dims.height}` : "unknown dimensions";
  const mb = (rawBytes.byteLength / (1024 * 1024)).toFixed(2);
  return {
    ok: false,
    error:
      `Error: Image '${filePath}' (${dimLabel}, ${mb}MB) exceeds the model budget ` +
      `(max ${MAX_IMAGE_DIMENSION}px on longest side and ${MAX_IMAGE_PAYLOAD_BYTES / (1024 * 1024)}MB payload) and could not be auto-compressed. ` +
      `Please downscale or compress the image first (for example to PNG/JPEG under ${MAX_IMAGE_DIMENSION}px and 2MB) and retry.`
  };
}

/**
 * 解析 PDF 页区间字符串（如 `"1-5"`、`"3"`、`"1-3,6-8"`），校验页码合法性及单次上限。
 *
 * @author ding.shichen
 */
export function parsePdfPageRanges(
  pagesSpec: string,
  totalPages?: number
): { pages: number[] } | { error: string } {
  const cleaned = pagesSpec.trim();
  if (!cleaned) {
    return { error: "Error: pages parameter cannot be empty. Provide a range like \"1-5\" or \"3\"." };
  }

  const parts = cleaned.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    return { error: `Error: Invalid pages range "${pagesSpec}". Use formats like "1-5" or "1-3,7".` };
  }

  const pageSet = new Set<number>();
  for (const part of parts) {
    const rangeMatch = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const start = Number.parseInt(rangeMatch[1]!, 10);
      const end = Number.parseInt(rangeMatch[2]!, 10);
      if (start < 1 || end < start) {
        return {
          error: `Error: Invalid page range "${part}" in "${pagesSpec}". Start page must be >= 1 and <= end page.`
        };
      }
      if (totalPages !== undefined && end > totalPages) {
        return {
          error: `Error: Page range "${part}" exceeds total pages (${totalPages}). Specify pages within 1-${totalPages}.`
        };
      }
      if (end - start + 1 > MAX_PDF_PAGES_PER_REQUEST) {
        return {
          error: `Error: Requested page range "${part}" exceeds the maximum ${MAX_PDF_PAGES_PER_REQUEST} pages per read. Narrow the range (e.g., "1-5").`
        };
      }
      for (let p = start; p <= end; p += 1) {
        pageSet.add(p);
      }
      continue;
    }

    const singleMatch = part.match(/^(\d+)$/);
    if (singleMatch) {
      const page = Number.parseInt(singleMatch[1]!, 10);
      if (page < 1) {
        return { error: `Error: Page number "${part}" must be >= 1.` };
      }
      if (totalPages !== undefined && page > totalPages) {
        return {
          error: `Error: Page ${page} exceeds total pages (${totalPages}). Specify pages within 1-${totalPages}.`
        };
      }
      pageSet.add(page);
      continue;
    }

    return {
      error: `Error: Invalid pages syntax "${part}" in "${pagesSpec}". Use e.g. "1-5" or "2,4-6".`
    };
  }

  const sorted = Array.from(pageSet).sort((a, b) => a - b);
  if (sorted.length > MAX_PDF_PAGES_PER_REQUEST) {
    return {
      error:
        `Error: Requested ${sorted.length} PDF pages total, exceeding the ${MAX_PDF_PAGES_PER_REQUEST}-page limit per read_file call. ` +
        `Split into smaller ranges (e.g., pages="1-10", then pages="11-20").`
    };
  }
  return { pages: sorted };
}

/**
 * 轻量估算 PDF 总页数（优先解析非 `/Type /Pages` 的 `/Type /Page` 对象，避免依赖外部命令即可校验）。
 *
 * @author ding.shichen
 */
export function estimatePdfPageCountFromBytes(bytes: Uint8Array): number | undefined {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  const matches = text.match(/\/Type\s*\/Page\b(?!s)/g);
  if (matches && matches.length > 0) {
    return matches.length;
  }
  const countMatches = text.match(/\/Count\s+(\d+)/g);
  if (countMatches && countMatches.length > 0) {
    let maxCount = 0;
    for (const m of countMatches) {
      const num = Number.parseInt(m.replace(/\/Count\s+/, ""), 10);
      if (Number.isFinite(num) && num > maxCount) {
        maxCount = num;
      }
    }
    return maxCount > 0 ? maxCount : undefined;
  }
  return undefined;
}

async function detectPdfPageCount(pdfPath: string, bytes: Uint8Array): Promise<number | undefined> {
  const infoRes = await runExternalCommand("pdfinfo", [pdfPath], 8_000);
  if (infoRes.ok) {
    const match = infoRes.stdout.match(/^Pages:\s*(\d+)/im);
    if (match?.[1]) {
      const count = Number.parseInt(match[1], 10);
      if (Number.isFinite(count) && count > 0) return count;
    }
  }
  return estimatePdfPageCountFromBytes(bytes);
}

function groupContiguousPages(pages: readonly number[]): Array<{ start: number; end: number }> {
  if (pages.length === 0) return [];
  const ranges: Array<{ start: number; end: number }> = [];
  let start = pages[0]!;
  let prev = pages[0]!;
  for (let i = 1; i < pages.length; i += 1) {
    const cur = pages[i]!;
    if (cur === prev + 1) {
      prev = cur;
    } else {
      ranges.push({ start, end: prev });
      start = cur;
      prev = cur;
    }
  }
  ranges.push({ start, end: prev });
  return ranges;
}

/**
 * 读取 PDF 文档：
 * - 短文档（<= 10 页且 <= 4 MB）且未指定 `pages` 时直接返回 PDF 多模态块；
 * - 超过 10 页未指定 `pages` 时引导传入页区间（如 `"1-5"`）；
 * - 指定 `pages` 时调用 `pdftoppm` 渲染为 PNG 并压缩后返回图像块；缺少 `pdftoppm` 时返回可操作错误。
 *
 * @author ding.shichen
 */
export async function preparePdfForModel(params: {
  rawBytes: Uint8Array;
  filePath: string;
  pages?: string;
  pdftoppmCommand?: string;
}): Promise<MediaReadResult> {
  const { rawBytes, filePath, pages, pdftoppmCommand = "pdftoppm" } = params;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-pdf-"));
  const tmpPdfPath = path.join(tmpDir, "doc.pdf");

  try {
    await fs.writeFile(tmpPdfPath, rawBytes);
    const totalPages = await detectPdfPageCount(tmpPdfPath, rawBytes);

    if (!pages || !pages.trim()) {
      if (
        (totalPages === undefined || totalPages <= MAX_INLINE_PDF_PAGES) &&
        rawBytes.byteLength <= MAX_INLINE_PDF_BYTES
      ) {
        return {
          ok: true,
          blocks: [
            {
              type: "file",
              mimeType: "application/pdf",
              data: Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength).toString(
                "base64"
              ),
              metadata: {
                filename: path.posix.basename(filePath) || "document.pdf"
              }
            }
          ],
          notices: []
        };
      }

      const pageHint =
        totalPages !== undefined ? `${totalPages} pages` : `${(rawBytes.byteLength / (1024 * 1024)).toFixed(1)}MB`;
      return {
        ok: false,
        error:
          `Error: PDF '${filePath}' (${pageHint}) exceeds the inline limit (max ${MAX_INLINE_PDF_PAGES} pages and ${MAX_INLINE_PDF_BYTES / (1024 * 1024)}MB). ` +
          `Pass the \`pages\` parameter to read specific page ranges (e.g., pages="1-5", up to ${MAX_PDF_PAGES_PER_REQUEST} pages per call).`
      };
    }

    const parsed = parsePdfPageRanges(pages, totalPages);
    if ("error" in parsed) {
      return { ok: false, error: parsed.error };
    }

    const segments = groupContiguousPages(parsed.pages);
    const renderedBlocks: MediaBlock[] = [];
    const notices: string[] = [];

    for (let idx = 0; idx < segments.length; idx += 1) {
      const seg = segments[idx]!;
      const outPrefix = path.join(tmpDir, `page-seg-${idx}`);
      const renderRes = await runExternalCommand(pdftoppmCommand, [
        "-png",
        "-r",
        "150",
        "-f",
        String(seg.start),
        "-l",
        String(seg.end),
        tmpPdfPath,
        outPrefix
      ]);

      if (renderRes.enoent) {
        return {
          ok: false,
          error:
            `Error: Cannot render PDF pages for '${filePath}' because \`pdftoppm\` (poppler-utils) is not installed or not in PATH. ` +
            `Install poppler-utils (Linux: apt install poppler-utils / macOS: brew install poppler / Windows: poppler) ` +
            `or, if the PDF is <= ${MAX_INLINE_PDF_PAGES} pages and <= ${MAX_INLINE_PDF_BYTES / (1024 * 1024)}MB, omit \`pages\` to read it inline.`
        };
      }
      if (!renderRes.ok) {
        return {
          ok: false,
          error:
            `Error: pdftoppm failed while rendering pages ${seg.start}-${seg.end} of '${filePath}': ${renderRes.stderr.trim() || `exit code ${renderRes.code}`}. ` +
            `Verify the page range is within the document bounds and retry with a smaller range.`
        };
      }

      const files = (await fs.readdir(tmpDir))
        .filter((name) => name.startsWith(`page-seg-${idx}-`) && name.endsWith(".png"))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

      for (const file of files) {
        const pngBuf = await fs.readFile(path.join(tmpDir, file));
        const compressed = await prepareImageForModel(
          new Uint8Array(pngBuf.buffer, pngBuf.byteOffset, pngBuf.byteLength),
          "image/png",
          `${filePath}#${file}`
        );
        if (!compressed.ok) {
          return compressed;
        }
        renderedBlocks.push(...compressed.blocks);
        notices.push(...compressed.notices);
      }
    }

    if (renderedBlocks.length === 0) {
      return {
        ok: false,
        error:
          `Error: No PDF pages were rendered for '${filePath}' with pages="${pages}". ` +
          `Check the page range (1-indexed) and try again.`
      };
    }

    return { ok: true, blocks: renderedBlocks, notices };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
