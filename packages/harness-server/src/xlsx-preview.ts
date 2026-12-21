import { inflateRawSync } from "node:zlib";
import type {
  SpreadsheetMergeRange,
  SpreadsheetPreviewData,
  SpreadsheetSheetPreview
} from "@tracking-harness/protocol";

/**
 * `.xlsx` 预览允许读取的原始文件体积上限（10 MB）。
 * @author ding.shichen
 */
export const DEFAULT_SPREADSHEET_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;
/**
 * `.xlsx` 预览默认最多解析的工作表数量。
 * @author ding.shichen
 */
export const DEFAULT_SPREADSHEET_MAX_SHEETS = 20;
/**
 * `.xlsx` 预览每个工作表默认最多展示行数。
 * @author ding.shichen
 */
export const DEFAULT_SPREADSHEET_MAX_ROWS = 200;
/**
 * `.xlsx` 预览每个工作表默认最多展示列数。
 * @author ding.shichen
 */
export const DEFAULT_SPREADSHEET_MAX_COLS = 50;

const MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_SHARED_STRINGS = 100_000;
const DEFAULT_MAX_XML_NODES = 500_000;
const DEFAULT_MAX_PARSE_DURATION_MS = 1_500;
const MAX_EXTRA_ROWS_TO_COUNT = 20_000;

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

export interface ParseXlsxPreviewOptions {
  maxSheets?: number;
  maxRows?: number;
  maxCols?: number;
  maxFileBytes?: number;
  maxEntryUncompressedBytes?: number;
  maxTotalUncompressedBytes?: number;
  maxSharedStrings?: number;
  maxXmlNodes?: number;
  maxParseDurationMs?: number;
}

export type ParseXlsxPreviewResult =
  | {
      ok: true;
      data: SpreadsheetPreviewData;
      truncated: boolean;
    }
  | {
      ok: false;
      code: "encrypted" | "too_large" | "invalid";
      reason: string;
    };

interface ZipEntryMeta {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

class XlsxLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XlsxLimitError";
  }
}

class XlsxInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XlsxInvalidError";
  }
}

function startsWithBytes(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.byteLength < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function readUInt16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8)) >>> 0;
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function readUInt64LEAsSafeNumber(bytes: Uint8Array, offset: number): number {
  const low = readUInt32LE(bytes, offset);
  const high = readUInt32LE(bytes, offset + 4);
  if (high > 0x1fffff) {
    throw new XlsxLimitError("表格解压后体积过大，暂不支持在线预览，请下载后查看。");
  }
  return high * 0x100000000 + low;
}

function normalizeZipPath(rawPath: string): string {
  const parts = rawPath.replaceAll("\\", "/").split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join("/");
}

function resolveWorkbookRelTarget(target: string): string {
  const cleaned = target.replaceAll("\\", "/").trim();
  if (!cleaned) return "";
  if (cleaned.startsWith("/")) {
    return normalizeZipPath(cleaned.slice(1));
  }
  return normalizeZipPath(`xl/${cleaned}`);
}

/**
 * 读取 ZIP Central Directory 并按需受控解压单个 XML 条目（基于 Node 内置 zlib，防御 Zip Bomb）。
 * @author ding.shichen
 */
class ControlledZipReader {
  private readonly bytes: Uint8Array;
  private readonly entries = new Map<string, ZipEntryMeta>();
  private readonly entriesLower = new Map<string, ZipEntryMeta>();
  private readonly maxEntryBytes: number;
  private readonly maxTotalBytes: number;
  private totalInflatedBytes = 0;
  private readonly decoder = new TextDecoder("utf-8");

  constructor(
    bytes: Uint8Array,
    maxEntryBytes = MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES,
    maxTotalBytes = MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES
  ) {
    this.bytes = bytes;
    this.maxEntryBytes = maxEntryBytes;
    this.maxTotalBytes = maxTotalBytes;
    this.parseCentralDirectory();
  }

  private parseCentralDirectory(): void {
    const len = this.bytes.byteLength;
    if (len < 22) {
      throw new XlsxInvalidError("Excel 文件格式损坏或不受支持，无法在线预览。");
    }

    const searchStart = Math.max(0, len - 65557);
    let eocdOffset = -1;
    for (let i = len - 22; i >= searchStart; i -= 1) {
      if (
        this.bytes[i] === 0x50 &&
        this.bytes[i + 1] === 0x4b &&
        this.bytes[i + 2] === 0x05 &&
        this.bytes[i + 3] === 0x06
      ) {
        const commentLen = readUInt16LE(this.bytes, i + 20);
        if (i + 22 + commentLen === len) {
          eocdOffset = i;
          break;
        }
      }
    }

    if (eocdOffset < 0) {
      throw new XlsxInvalidError("Excel 文件格式损坏或不受支持，无法在线预览。");
    }

    const totalEntries = readUInt16LE(this.bytes, eocdOffset + 10);
    const cdSize = readUInt32LE(this.bytes, eocdOffset + 12);
    const cdOffset = readUInt32LE(this.bytes, eocdOffset + 16);

    if (cdOffset + cdSize > len || cdOffset > eocdOffset) {
      throw new XlsxInvalidError("Excel 文件结构不完整，无法在线预览。");
    }

    let cursor = cdOffset;
    const cdEnd = cdOffset + cdSize;
    let parsedCount = 0;

    while (cursor + 46 <= cdEnd && parsedCount < Math.max(totalEntries, 10_000)) {
      const sig = readUInt32LE(this.bytes, cursor);
      if (sig !== 0x02014b50) {
        break;
      }
      const compressionMethod = readUInt16LE(this.bytes, cursor + 10);
      let compressedSize = readUInt32LE(this.bytes, cursor + 20);
      let uncompressedSize = readUInt32LE(this.bytes, cursor + 24);
      const fileNameLen = readUInt16LE(this.bytes, cursor + 28);
      const extraLen = readUInt16LE(this.bytes, cursor + 30);
      const commentLen = readUInt16LE(this.bytes, cursor + 32);
      let localHeaderOffset = readUInt32LE(this.bytes, cursor + 42);

      const nameStart = cursor + 46;
      const extraStart = nameStart + fileNameLen;
      const nextCursor = extraStart + extraLen + commentLen;
      if (nextCursor > cdEnd) {
        throw new XlsxInvalidError("Excel 文件目录损坏，无法在线预览。");
      }

      if (
        compressedSize === 0xffffffff ||
        uncompressedSize === 0xffffffff ||
        localHeaderOffset === 0xffffffff
      ) {
        let ex = extraStart;
        const exEnd = extraStart + extraLen;
        while (ex + 4 <= exEnd) {
          const headerId = readUInt16LE(this.bytes, ex);
          const dataSize = readUInt16LE(this.bytes, ex + 2);
          let fieldCursor = ex + 4;
          const fieldEnd = fieldCursor + dataSize;
          if (fieldEnd > exEnd) break;
          if (headerId === 0x0001) {
            if (uncompressedSize === 0xffffffff && fieldCursor + 8 <= fieldEnd) {
              uncompressedSize = readUInt64LEAsSafeNumber(this.bytes, fieldCursor);
              fieldCursor += 8;
            }
            if (compressedSize === 0xffffffff && fieldCursor + 8 <= fieldEnd) {
              compressedSize = readUInt64LEAsSafeNumber(this.bytes, fieldCursor);
              fieldCursor += 8;
            }
            if (localHeaderOffset === 0xffffffff && fieldCursor + 8 <= fieldEnd) {
              localHeaderOffset = readUInt64LEAsSafeNumber(this.bytes, fieldCursor);
            }
            break;
          }
          ex = fieldEnd;
        }
      }

      const rawName = this.decoder.decode(this.bytes.subarray(nameStart, nameStart + fileNameLen));
      const normalizedName = normalizeZipPath(rawName);
      if (normalizedName && !rawName.endsWith("/")) {
        const meta: ZipEntryMeta = {
          name: normalizedName,
          compressionMethod,
          compressedSize,
          uncompressedSize,
          localHeaderOffset
        };
        this.entries.set(normalizedName, meta);
        this.entriesLower.set(normalizedName.toLowerCase(), meta);
      }

      cursor = nextCursor;
      parsedCount += 1;
    }
  }

  has(entryPath: string): boolean {
    const normalized = normalizeZipPath(entryPath);
    return this.entries.has(normalized) || this.entriesLower.has(normalized.toLowerCase());
  }

  listPaths(): string[] {
    return Array.from(this.entries.keys());
  }

  readText(entryPath: string): string | null {
    const normalized = normalizeZipPath(entryPath);
    const meta = this.entries.get(normalized) ?? this.entriesLower.get(normalized.toLowerCase());
    if (!meta) return null;

    if (meta.uncompressedSize > this.maxEntryBytes) {
      throw new XlsxLimitError("表格内容解压后体积过大，暂不支持在线预览，请下载后查看。");
    }
    const remainingBudget = this.maxTotalBytes - this.totalInflatedBytes;
    if (remainingBudget <= 0 || meta.uncompressedSize > remainingBudget) {
      throw new XlsxLimitError("表格内容解压后体积过大，暂不支持在线预览，请下载后查看。");
    }

    const lfh = meta.localHeaderOffset;
    if (lfh + 30 > this.bytes.byteLength || readUInt32LE(this.bytes, lfh) !== 0x04034b50) {
      throw new XlsxInvalidError("Excel 文件条目损坏，无法在线预览。");
    }
    const lfhNameLen = readUInt16LE(this.bytes, lfh + 26);
    const lfhExtraLen = readUInt16LE(this.bytes, lfh + 28);
    const dataStart = lfh + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + meta.compressedSize;
    if (dataEnd > this.bytes.byteLength || dataStart < lfh) {
      throw new XlsxInvalidError("Excel 文件数据区不完整，无法在线预览。");
    }

    const payload = this.bytes.subarray(dataStart, dataEnd);
    const maxOutputLength = Math.min(this.maxEntryBytes, remainingBudget);

    let inflated: Uint8Array;
    if (meta.compressionMethod === 0) {
      if (payload.byteLength > maxOutputLength) {
        throw new XlsxLimitError("表格内容解压后体积过大，暂不支持在线预览，请下载后查看。");
      }
      inflated = payload;
    } else if (meta.compressionMethod === 8) {
      try {
        inflated = inflateRawSync(payload, { maxOutputLength });
      } catch (err) {
        const code =
          err && typeof err === "object" && "code" in err
            ? String((err as { code?: unknown }).code ?? "")
            : "";
        if (code === "ERR_BUFFER_TOO_LARGE" || code === "ERR_OUT_OF_RANGE") {
          throw new XlsxLimitError("表格内容解压后体积过大，暂不支持在线预览，请下载后查看。");
        }
        throw new XlsxInvalidError("Excel 文件压缩数据损坏，无法在线预览。");
      }
    } else {
      throw new XlsxInvalidError("Excel 文件使用了暂不支持的压缩方式，请下载后查看。");
    }

    this.totalInflatedBytes += inflated.byteLength;
    const text = this.decoder.decode(inflated);
    return text.startsWith("\uFEFF") ? text.slice(1) : text;
  }
}

function decodeXmlEntities(input: string): string {
  if (!input) return "";
  let out = input;
  if (out.includes("&")) {
    out = out.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, entity: string) => {
      switch (entity) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default: {
          if (entity.startsWith("#x") || entity.startsWith("#X")) {
            const cp = Number.parseInt(entity.slice(2), 16);
            if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
              return String.fromCodePoint(cp);
            }
          } else if (entity.startsWith("#")) {
            const cp = Number.parseInt(entity.slice(1), 10);
            if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
              return String.fromCodePoint(cp);
            }
          }
          return full;
        }
      }
    });
  }
  if (out.includes("_x")) {
    out = out.replace(/_x([0-9a-fA-F]{4})_/g, (full, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0xffff) {
        return String.fromCharCode(cp);
      }
      return full;
    });
  }
  return out;
}

interface XmlParseBudget {
  nodesVisited: number;
  maxNodes: number;
  deadlineMs: number;
}

function createXmlBudget(options?: ParseXlsxPreviewOptions): XmlParseBudget {
  return {
    nodesVisited: 0,
    maxNodes: Math.max(1_000, options?.maxXmlNodes ?? DEFAULT_MAX_XML_NODES),
    deadlineMs: Date.now() + Math.max(50, options?.maxParseDurationMs ?? DEFAULT_MAX_PARSE_DURATION_MS)
  };
}

function consumeXmlBudget(budget: XmlParseBudget): void {
  budget.nodesVisited += 1;
  if (budget.nodesVisited > budget.maxNodes) {
    throw new XlsxLimitError("Excel XML 节点数量超出预览安全上限，请下载后查看。");
  }
  if ((budget.nodesVisited & 0x7ff) === 0 && Date.now() > budget.deadlineMs) {
    throw new XlsxLimitError("Excel 文件解析超时，请下载后查看。");
  }
}

function extractLocalTagName(rawTagName: string): string {
  const colonIdx = rawTagName.indexOf(":");
  return colonIdx >= 0 ? rawTagName.slice(colonIdx + 1) : rawTagName;
}

function isXmlWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/**
 * 线性 O(N) 属性扫描器（无回溯正则），自动保留完整名与去除命名空间前缀的本地名。
 * @author ding.shichen
 */
function parseXmlAttributesLinear(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const len = rawAttrs.length;
  let i = 0;

  while (i < len) {
    while (i < len && isXmlWhitespace(rawAttrs.charCodeAt(i))) i += 1;
    if (i >= len) break;

    const keyStart = i;
    while (
      i < len &&
      !isXmlWhitespace(rawAttrs.charCodeAt(i)) &&
      rawAttrs.charCodeAt(i) !== 61 /* = */ &&
      rawAttrs.charCodeAt(i) !== 47 /* / */ &&
      rawAttrs.charCodeAt(i) !== 62 /* > */
    ) {
      i += 1;
    }
    const key = rawAttrs.slice(keyStart, i);
    while (i < len && isXmlWhitespace(rawAttrs.charCodeAt(i))) i += 1;
    if (i >= len || rawAttrs.charCodeAt(i) !== 61 /* = */) {
      i += 1;
      continue;
    }
    i += 1; // skip '='
    while (i < len && isXmlWhitespace(rawAttrs.charCodeAt(i))) i += 1;
    if (i >= len) break;

    const quote = rawAttrs.charCodeAt(i);
    let rawVal = "";
    if (quote === 34 /* " */ || quote === 39 /* ' */) {
      i += 1;
      const valStart = i;
      const closeIdx = rawAttrs.indexOf(quote === 34 ? '"' : "'", valStart);
      if (closeIdx < 0) {
        rawVal = rawAttrs.slice(valStart);
        i = len;
      } else {
        rawVal = rawAttrs.slice(valStart, closeIdx);
        i = closeIdx + 1;
      }
    } else {
      const valStart = i;
      while (i < len && !isXmlWhitespace(rawAttrs.charCodeAt(i))) i += 1;
      rawVal = rawAttrs.slice(valStart, i);
    }

    if (key) {
      const val = decodeXmlEntities(rawVal);
      attrs[key] = val;
      const colonIdx = key.indexOf(":");
      if (colonIdx > 0) {
        const localKey = key.slice(colonIdx + 1);
        if (!(localKey in attrs)) {
          attrs[localKey] = val;
        }
      }
    }
  }
  return attrs;
}

interface XmlScanHandlers {
  onOpenTag?: (localName: string, rawAttrs: string, selfClosing: boolean) => boolean | void;
  onCloseTag?: (localName: string) => boolean | void;
  onText?: (rawText: string) => boolean | void;
}

/**
 * 严格单遍线性 O(N) XML 词法扫描器：
 * 指针 `pos` 严格单调递增，彻底消除非贪婪跨标签正则回溯 ReDoS；
 * 统一兼容自闭合标签与成对标签，并按预算限制总节点与解析耗时。
 * @author ding.shichen
 */
function scanXmlLinear(xml: string, budget: XmlParseBudget, handlers: XmlScanHandlers): void {
  const len = xml.length;
  let pos = 0;

  while (pos < len) {
    const lt = xml.indexOf("<", pos);
    if (lt < 0) {
      if (pos < len && handlers.onText) {
        if (handlers.onText(xml.slice(pos)) === false) return;
      }
      return;
    }

    if (lt > pos && handlers.onText) {
      if (handlers.onText(xml.slice(pos, lt)) === false) return;
    }

    if (lt + 1 >= len) return;
    const nextCode = xml.charCodeAt(lt + 1);

    // 注释 <!-- ... -->、CDATA <![CDATA[ ... ]]>、DOCTYPE <!...>
    if (nextCode === 33 /* ! */) {
      if (xml.startsWith("<!--", lt)) {
        const end = xml.indexOf("-->", lt + 4);
        pos = end < 0 ? len : end + 3;
        continue;
      }
      if (xml.startsWith("<![CDATA[", lt)) {
        const end = xml.indexOf("]]>", lt + 9);
        const text = end < 0 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
        pos = end < 0 ? len : end + 3;
        if (handlers.onText && text) {
          if (handlers.onText(text) === false) return;
        }
        continue;
      }
      const end = xml.indexOf(">", lt + 2);
      pos = end < 0 ? len : end + 1;
      continue;
    }

    // 处理指令 <?...?>
    if (nextCode === 63 /* ? */) {
      const end = xml.indexOf("?>", lt + 2);
      pos = end < 0 ? len : end + 2;
      continue;
    }

    // 闭标签 </name>
    if (nextCode === 47 /* / */) {
      const gt = xml.indexOf(">", lt + 2);
      if (gt < 0) return;
      consumeXmlBudget(budget);
      const rawName = xml.slice(lt + 2, gt).trim();
      pos = gt + 1;
      if (rawName && handlers.onCloseTag) {
        if (handlers.onCloseTag(extractLocalTagName(rawName)) === false) return;
      }
      continue;
    }

    // 开标签 / 自闭合标签 <name ...> 或 <name .../>（线性跳过引号内的 '>'，防止属性内含 '>' 截断）
    let scan = lt + 1;
    let quote: number = 0;
    let gt = -1;
    while (scan < len) {
      const ch = xml.charCodeAt(scan);
      if (quote !== 0) {
        if (ch === quote) quote = 0;
      } else if (ch === 34 /* " */ || ch === 39 /* ' */) {
        quote = ch;
      } else if (ch === 62 /* > */) {
        gt = scan;
        break;
      }
      scan += 1;
    }
    if (gt < 0) return;

    consumeXmlBudget(budget);
    const selfClosing = gt > lt + 1 && xml.charCodeAt(gt - 1) === 47 /* / */;
    const innerEnd = selfClosing ? gt - 1 : gt;

    let nameEnd = lt + 1;
    while (nameEnd < innerEnd && !isXmlWhitespace(xml.charCodeAt(nameEnd))) {
      nameEnd += 1;
    }
    const rawName = xml.slice(lt + 1, nameEnd);
    const rawAttrs = nameEnd < innerEnd ? xml.slice(nameEnd, innerEnd) : "";
    pos = gt + 1;

    if (rawName && handlers.onOpenTag) {
      if (handlers.onOpenTag(extractLocalTagName(rawName), rawAttrs, selfClosing) === false) {
        return;
      }
    }
  }
}

function parseSharedStringsXml(
  xml: string | null,
  budget: XmlParseBudget,
  maxSharedStrings: number
): string[] {
  if (!xml) return [];
  const strings: string[] = [];
  let inSi = false;
  let rPhDepth = 0;
  let inText = false;
  let currentParts: string[] = [];

  scanXmlLinear(xml, budget, {
    onOpenTag(localName, _rawAttrs, selfClosing) {
      if (localName === "si") {
        if (strings.length >= maxSharedStrings) return false;
        if (selfClosing) {
          strings.push("");
          return;
        }
        inSi = true;
        rPhDepth = 0;
        inText = false;
        currentParts = [];
        return;
      }
      if (!inSi) return;
      if (localName === "rPh") {
        if (!selfClosing) rPhDepth += 1;
        return;
      }
      if (localName === "t" && rPhDepth === 0 && !selfClosing) {
        inText = true;
      }
    },
    onCloseTag(localName) {
      if (!inSi) return;
      if (localName === "t") {
        inText = false;
        return;
      }
      if (localName === "rPh") {
        if (rPhDepth > 0) rPhDepth -= 1;
        return;
      }
      if (localName === "si") {
        strings.push(currentParts.join(""));
        inSi = false;
        rPhDepth = 0;
        inText = false;
        currentParts = [];
        if (strings.length >= maxSharedStrings) return false;
      }
    },
    onText(rawText) {
      if (inSi && inText && rPhDepth === 0) {
        currentParts.push(decodeXmlEntities(rawText));
      }
    }
  });
  return strings;
}

type CellFormatKind =
  | { kind: "general" }
  | { kind: "date"; mode: "date" | "time" | "datetime" }
  | { kind: "percent"; decimals: number };

const BUILTIN_DATE_NUM_FMT_MODES: Record<number, "date" | "time" | "datetime"> = {
  14: "date",
  15: "date",
  16: "date",
  17: "date",
  18: "time",
  19: "time",
  20: "time",
  21: "time",
  22: "datetime",
  27: "date",
  28: "date",
  29: "date",
  30: "date",
  31: "date",
  32: "time",
  33: "time",
  34: "date",
  35: "date",
  36: "date",
  45: "time",
  46: "time",
  47: "time",
  50: "date",
  51: "date",
  52: "date",
  53: "date",
  54: "date",
  55: "time",
  56: "time",
  57: "date",
  58: "date"
};

function classifyNumFmt(numFmtId: number, customFormatCode?: string): CellFormatKind {
  if (numFmtId === 9) {
    return { kind: "percent", decimals: 0 };
  }
  if (numFmtId === 10) {
    return { kind: "percent", decimals: 2 };
  }
  const builtinDateMode = BUILTIN_DATE_NUM_FMT_MODES[numFmtId];
  if (builtinDateMode) {
    return { kind: "date", mode: builtinDateMode };
  }
  if (!customFormatCode) {
    return { kind: "general" };
  }

  // 只取正数分节并去除引号字面量、反斜杠转义与方括号颜色/区域标记
  const positiveSection = customFormatCode.split(";")[0] ?? "";
  const stripped = positiveSection
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[[^\]]*\]/g, "");

  if (stripped.includes("%")) {
    const dotIdx = stripped.indexOf(".");
    if (dotIdx < 0) return { kind: "percent", decimals: 0 };
    const fracPart = stripped.slice(dotIdx + 1);
    const digitsMatch = /^[0#]+/.exec(fracPart);
    return {
      kind: "percent",
      decimals: Math.min(6, digitsMatch ? digitsMatch[0].length : 0)
    };
  }

  const lower = stripped.toLowerCase();
  const hasDateToken = /[yd]/.test(lower) || /年|月|日/.test(stripped);
  const hasTimeToken = /[hs]/.test(lower) || /时|分|秒/.test(stripped);
  if (hasDateToken && hasTimeToken) {
    return { kind: "date", mode: "datetime" };
  }
  if (hasDateToken) {
    return { kind: "date", mode: "date" };
  }
  if (hasTimeToken) {
    return { kind: "date", mode: "time" };
  }
  return { kind: "general" };
}

function parseStylesXml(xml: string | null, budget: XmlParseBudget): CellFormatKind[] {
  if (!xml) return [];
  const customNumFmts = new Map<number, string>();
  const rawCellXfNumFmtIds: Array<number | null> = [];
  let inCellXfs = false;

  scanXmlLinear(xml, budget, {
    onOpenTag(localName, rawAttrs, selfClosing) {
      if (localName === "numFmt") {
        const attrs = parseXmlAttributesLinear(rawAttrs);
        const id = Number.parseInt(attrs.numFmtId ?? "", 10);
        if (Number.isFinite(id) && typeof attrs.formatCode === "string") {
          customNumFmts.set(id, attrs.formatCode);
        }
        return;
      }
      if (localName === "cellXfs") {
        if (!selfClosing) inCellXfs = true;
        return;
      }
      if (inCellXfs && localName === "xf") {
        const attrs = parseXmlAttributesLinear(rawAttrs);
        const numFmtId = Number.parseInt(attrs.numFmtId ?? "0", 10);
        rawCellXfNumFmtIds.push(Number.isFinite(numFmtId) ? numFmtId : null);
      }
    },
    onCloseTag(localName) {
      if (localName === "cellXfs") {
        inCellXfs = false;
      }
    }
  });

  return rawCellXfNumFmtIds.map((numFmtId) =>
    numFmtId === null ? { kind: "general" } : classifyNumFmt(numFmtId, customNumFmts.get(numFmtId))
  );
}

function pad2(num: number): string {
  return num < 10 ? `0${num}` : String(num);
}

function formatExcelSerialDate(
  serial: number,
  mode: "date" | "time" | "datetime",
  isDate1904: boolean
): string {
  if (!Number.isFinite(serial)) return String(serial);
  if (mode === "time" && serial >= 0 && serial < 1) {
    const totalSeconds = Math.round(serial * 86_400);
    const hours = Math.floor(totalSeconds / 3600) % 24;
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
  }

  const baseUtcMs = isDate1904
    ? Date.UTC(1904, 0, 1)
    : serial < 60
      ? Date.UTC(1899, 11, 31)
      : Date.UTC(1899, 11, 30);

  const wholeDays = Math.floor(serial);
  const fracDay = serial - wholeDays;
  const totalSeconds = Math.round(fracDay * 86_400);
  const dt = new Date(baseUtcMs + wholeDays * 86_400_000 + totalSeconds * 1_000);
  if (Number.isNaN(dt.getTime())) return String(serial);

  const datePart = `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
  const hours = dt.getUTCHours();
  const minutes = dt.getUTCMinutes();
  const seconds = dt.getUTCSeconds();
  const timePart = `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;

  if (mode === "time") {
    return timePart;
  }
  if (mode === "datetime" || (hours !== 0 || minutes !== 0 || seconds !== 0)) {
    return `${datePart} ${timePart}`;
  }
  return datePart;
}

function formatNumericCellValue(
  rawValue: string,
  styleIndex: number | undefined,
  styles: readonly CellFormatKind[],
  isDate1904: boolean
): string {
  const trimmed = rawValue.trim();
  if (!trimmed) return "";
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return trimmed;

  const fmt = styleIndex !== undefined ? styles[styleIndex] : undefined;
  if (fmt?.kind === "date") {
    return formatExcelSerialDate(num, fmt.mode, isDate1904);
  }
  if (fmt?.kind === "percent") {
    const pct = num * 100;
    return `${pct.toFixed(fmt.decimals)}%`;
  }
  // 仅清理 IEEE-754 二进制小数尾数噪音（如 0.30000000000000004 或 19.989999999999998），绝不截断 123456789012.34 等合法大额财务小数 (@author ding.shichen)
  if (trimmed.includes(".") && !/[eE]/.test(trimmed)) {
    const dotIdx = trimmed.indexOf(".");
    const fracPart = trimmed.slice(dotIdx + 1);
    const sigDigits = trimmed.replace(/^-/, "").replace(".", "").replace(/^0+/, "");
    if (
      sigDigits.length >= 15 &&
      fracPart.length >= 6 &&
      /(?:0{5,}\d|9{5,}\d)$/.test(fracPart)
    ) {
      const cleaned = Number(num.toPrecision(15));
      if (Number.isFinite(cleaned)) {
        return String(cleaned);
      }
    }
  }
  return trimmed;
}

function columnLettersToIndex(letters: string): number {
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    const code = letters.charCodeAt(i);
    const upper = code >= 97 && code <= 122 ? code - 32 : code;
    if (upper < 65 || upper > 90) return -1;
    col = col * 26 + (upper - 64);
  }
  return col - 1;
}

function parseCellRef(ref: string): { row: number; col: number } | null {
  const match = /^([A-Za-z]+)(\d+)$/.exec(ref.trim());
  if (!match) return null;
  const col = columnLettersToIndex(match[1]!);
  const row = Number.parseInt(match[2]!, 10) - 1;
  if (col < 0 || !Number.isFinite(row) || row < 0) return null;
  return { row, col };
}

function parseWorksheetXml(
  name: string,
  xml: string,
  sharedStrings: readonly string[],
  styles: readonly CellFormatKind[],
  isDate1904: boolean,
  maxRows: number,
  maxCols: number,
  budget: XmlParseBudget
): SpreadsheetSheetPreview {
  const rowMap = new Map<number, Map<number, string>>();
  const rawMergeRefs: string[] = [];
  let maxRowIdx = -1;
  let maxColIdx = -1;
  let lastRowIdx = -1;
  let extraRowsCounted = 0;

  let inSheetData = false;
  let inMergeCells = false;
  let inRow = false;
  let currentRowIdx = -1;
  let rowBeyondMax = false;
  let lastColIdx = -1;

  let inCell = false;
  let cellBeyondBounds = false;
  let cellColIdx = -1;
  let cellType = "n";
  let cellStyleIdx: number | undefined;
  let inV = false;
  let inF = false;
  let inIs = false;
  let inT = false;
  let rPhDepth = 0;
  let vParts: string[] = [];
  let fParts: string[] = [];
  let tParts: string[] = [];
  let hasV = false;
  let hasF = false;
  let stoppedRowScan = false;
  let dimensionMaxRowIdx = -1;
  let dimensionMaxColIdx = -1;

  const commitCell = () => {
    if (!inCell) return;
    inCell = false;
    inV = false;
    inF = false;
    inIs = false;
    inT = false;
    rPhDepth = 0;

    if (cellBeyondBounds) return;

    let displayValue = "";
    if (cellType === "inlineStr") {
      displayValue = tParts.join("");
    } else if (hasV) {
      const rawV = vParts.join("");
      switch (cellType) {
        case "s": {
          const ssIdx = Number.parseInt(rawV.trim(), 10);
          displayValue =
            Number.isFinite(ssIdx) && ssIdx >= 0 && ssIdx < sharedStrings.length
              ? sharedStrings[ssIdx]!
              : "";
          break;
        }
        case "b":
          displayValue =
            rawV.trim() === "1" || rawV.trim().toLowerCase() === "true" ? "TRUE" : "FALSE";
          break;
        case "str":
        case "e":
        case "d":
          displayValue = rawV;
          break;
        default:
          displayValue = formatNumericCellValue(rawV, cellStyleIdx, styles, isDate1904);
          break;
      }
    } else if (hasF) {
      const rawFormula = fParts.join("").trim();
      if (rawFormula) {
        displayValue = rawFormula.startsWith("=") ? rawFormula : `=${rawFormula}`;
      }
    }

    if (displayValue === "") return;

    if (currentRowIdx > maxRowIdx) maxRowIdx = currentRowIdx;
    if (cellColIdx > maxColIdx) maxColIdx = cellColIdx;

    if (currentRowIdx >= 0 && currentRowIdx < maxRows && cellColIdx >= 0 && cellColIdx < maxCols) {
      let rowCells = rowMap.get(currentRowIdx);
      if (!rowCells) {
        rowCells = new Map<number, string>();
        rowMap.set(currentRowIdx, rowCells);
      }
      rowCells.set(cellColIdx, displayValue);
    }
  };

  scanXmlLinear(xml, budget, {
    onOpenTag(localName, rawAttrs, selfClosing) {
      if (localName === "dimension") {
        const attrs = parseXmlAttributesLinear(rawAttrs);
        const ref = attrs.ref;
        if (ref) {
          const parts = ref.split(":");
          const endRef = parseCellRef(parts[parts.length - 1] ?? "");
          if (endRef) {
            dimensionMaxRowIdx = Math.max(dimensionMaxRowIdx, endRef.row);
            dimensionMaxColIdx = Math.max(dimensionMaxColIdx, endRef.col);
          }
        }
        return;
      }
      if (localName === "sheetData") {
        if (!selfClosing) inSheetData = true;
        return;
      }
      if (localName === "mergeCells") {
        if (!selfClosing) inMergeCells = true;
        return;
      }
      if (inMergeCells && localName === "mergeCell") {
        const attrs = parseXmlAttributesLinear(rawAttrs);
        if (attrs.ref) {
          rawMergeRefs.push(attrs.ref);
        }
        return;
      }
      if (!inSheetData) return;

      if (localName === "row") {
        if (stoppedRowScan) return;
        const attrs = rawAttrs ? parseXmlAttributesLinear(rawAttrs) : {};
        const parsedR = attrs.r ? Number.parseInt(attrs.r, 10) - 1 : NaN;
        const rowIdx = Number.isFinite(parsedR) && parsedR >= 0 ? parsedR : lastRowIdx + 1;
        lastRowIdx = rowIdx;
        if (rowIdx >= maxRows) {
          extraRowsCounted += 1;
          if (!selfClosing && rowIdx > maxRowIdx) {
            maxRowIdx = rowIdx;
          }
          if (extraRowsCounted > MAX_EXTRA_ROWS_TO_COUNT) {
            stoppedRowScan = true;
            if (dimensionMaxRowIdx > maxRowIdx) maxRowIdx = dimensionMaxRowIdx;
            if (dimensionMaxColIdx > maxColIdx) maxColIdx = dimensionMaxColIdx;
          }
        }
        if (selfClosing) return;
        inRow = true;
        currentRowIdx = rowIdx;
        rowBeyondMax = rowIdx >= maxRows;
        lastColIdx = -1;
        return;
      }

      if (!inRow || rowBeyondMax) {
        if (inRow && rowBeyondMax && !stoppedRowScan && localName === "c") {
          // 越界行仅做轻量列号统计，跳过值提取与格式化
          const attrs = rawAttrs ? parseXmlAttributesLinear(rawAttrs) : {};
          const parsedRef = attrs.r ? parseCellRef(attrs.r) : null;
          const colIdx = parsedRef ? parsedRef.col : lastColIdx + 1;
          lastColIdx = colIdx;
          if (!selfClosing && colIdx > maxColIdx) {
            maxColIdx = colIdx;
          }
        }
        return;
      }

      if (localName === "c") {
        if (inCell) commitCell();
        const attrs = rawAttrs ? parseXmlAttributesLinear(rawAttrs) : {};
        const parsedRef = attrs.r ? parseCellRef(attrs.r) : null;
        const colIdx = parsedRef ? parsedRef.col : lastColIdx + 1;
        lastColIdx = colIdx;
        if (selfClosing) return;

        inCell = true;
        cellColIdx = colIdx;
        cellBeyondBounds = colIdx >= maxCols;
        if (cellBeyondBounds && colIdx > maxColIdx) {
          maxColIdx = colIdx;
          if (currentRowIdx > maxRowIdx) maxRowIdx = currentRowIdx;
        }
        cellType = attrs.t ?? "n";
        const parsedStyle = attrs.s !== undefined ? Number.parseInt(attrs.s, 10) : NaN;
        cellStyleIdx = Number.isFinite(parsedStyle) ? parsedStyle : undefined;
        inV = false;
        inF = false;
        inIs = false;
        inT = false;
        rPhDepth = 0;
        vParts = [];
        fParts = [];
        tParts = [];
        hasV = false;
        hasF = false;
        return;
      }

      if (!inCell || cellBeyondBounds) return;

      if (localName === "v" && !selfClosing) {
        inV = true;
        hasV = true;
      } else if (localName === "f" && !selfClosing) {
        inF = true;
        hasF = true;
      } else if (localName === "is" && !selfClosing) {
        inIs = true;
      } else if (localName === "rPh" && !selfClosing) {
        rPhDepth += 1;
      } else if (localName === "t" && rPhDepth === 0 && !selfClosing && (inIs || cellType === "inlineStr")) {
        inT = true;
      }
    },
    onCloseTag(localName) {
      if (localName === "mergeCells") {
        inMergeCells = false;
        return;
      }
      if (localName === "sheetData") {
        if (inCell) commitCell();
        inRow = false;
        inSheetData = false;
        return;
      }
      if (!inSheetData) return;

      if (localName === "row") {
        if (inCell) commitCell();
        inRow = false;
        rowBeyondMax = false;
        return;
      }
      if (!inCell) return;

      if (localName === "c") {
        commitCell();
      } else if (localName === "v") {
        inV = false;
      } else if (localName === "f") {
        inF = false;
      } else if (localName === "is") {
        inIs = false;
      } else if (localName === "rPh") {
        if (rPhDepth > 0) rPhDepth -= 1;
      } else if (localName === "t") {
        inT = false;
      }
    },
    onText(rawText) {
      if (!inCell || cellBeyondBounds) return;
      if (inV) {
        vParts.push(decodeXmlEntities(rawText));
      } else if (inF) {
        fParts.push(decodeXmlEntities(rawText));
      } else if (inT && rPhDepth === 0) {
        tParts.push(decodeXmlEntities(rawText));
      }
    }
  });

  if (inCell) commitCell();

  const totalRows = maxRowIdx >= 0 ? maxRowIdx + 1 : 0;
  const totalCols = maxColIdx >= 0 ? maxColIdx + 1 : 0;
  const displayRows = Math.min(totalRows, maxRows);
  const displayCols = Math.min(totalCols, maxCols);

  const rows: string[][] = [];
  for (let r = 0; r < displayRows; r += 1) {
    const line = new Array<string>(displayCols).fill("");
    const cellMap = rowMap.get(r);
    if (cellMap) {
      for (const [c, val] of cellMap) {
        if (c < displayCols) {
          line[c] = val;
        }
      }
    }
    rows.push(line);
  }

  const merges: SpreadsheetMergeRange[] = [];
  if (displayRows > 0 && displayCols > 0) {
    for (const ref of rawMergeRefs) {
      const [startRaw, endRaw] = ref.split(":");
      if (!startRaw || !endRaw) continue;
      const start = parseCellRef(startRaw);
      const end = parseCellRef(endRaw);
      if (!start || !end) continue;

      const startRow = Math.min(start.row, end.row);
      const endRow = Math.max(start.row, end.row);
      const startCol = Math.min(start.col, end.col);
      const endCol = Math.max(start.col, end.col);

      if (startRow >= displayRows || startCol >= displayCols) continue;
      const clippedEndRow = Math.min(endRow, displayRows - 1);
      const clippedEndCol = Math.min(endCol, displayCols - 1);
      if (clippedEndRow === startRow && clippedEndCol === startCol) continue;

      merges.push({
        startRow,
        startCol,
        endRow: clippedEndRow,
        endCol: clippedEndCol
      });
    }
  }

  return {
    name,
    rows,
    totalRows,
    totalCols,
    truncatedRows: totalRows > maxRows,
    truncatedCols: totalCols > maxCols,
    ...(merges.length > 0 ? { merges } : {})
  };
}

interface WorkbookSheetEntry {
  name: string;
  targetPath: string;
  hidden: boolean;
}

function parseWorkbookSheets(
  zip: ControlledZipReader,
  budget: XmlParseBudget
): {
  sheets: WorkbookSheetEntry[];
  isDate1904: boolean;
} {
  const workbookXml = zip.readText("xl/workbook.xml");
  if (!workbookXml) {
    throw new XlsxInvalidError("Excel 文件缺少工作簿定义，无法在线预览。");
  }

  const relMap = new Map<string, { target: string; type: string }>();
  const relsXml = zip.readText("xl/_rels/workbook.xml.rels");
  if (relsXml) {
    scanXmlLinear(relsXml, budget, {
      onOpenTag(localName, rawAttrs) {
        if (localName !== "Relationship") return;
        const attrs = parseXmlAttributesLinear(rawAttrs);
        if (attrs.Id && attrs.Target) {
          relMap.set(attrs.Id, {
            target: resolveWorkbookRelTarget(attrs.Target),
            type: attrs.Type ?? ""
          });
        }
      }
    });
  }

  let isDate1904 = false;
  const parsedSheets: WorkbookSheetEntry[] = [];
  let fallbackIndex = 1;

  scanXmlLinear(workbookXml, budget, {
    onOpenTag(localName, rawAttrs) {
      if (localName === "workbookPr") {
        const attrs = parseXmlAttributesLinear(rawAttrs);
        isDate1904 = attrs.date1904 === "1" || attrs.date1904?.toLowerCase() === "true";
        return;
      }
      if (localName !== "sheet") return;
      const attrs = parseXmlAttributesLinear(rawAttrs);
      const name = attrs.name?.trim() || `Sheet${fallbackIndex}`;
      const relId = attrs["r:id"] ?? attrs.id;
      const rel = relId ? relMap.get(relId) : undefined;
      if (
        rel &&
        rel.type &&
        !rel.type.endsWith("/worksheet") &&
        !rel.target.includes("worksheets/")
      ) {
        fallbackIndex += 1;
        return;
      }
      const targetPath = rel?.target || `xl/worksheets/sheet${fallbackIndex}.xml`;
      if (zip.has(targetPath)) {
        parsedSheets.push({
          name,
          targetPath,
          hidden: attrs.state === "hidden" || attrs.state === "veryHidden"
        });
      }
      fallbackIndex += 1;
    }
  });

  if (parsedSheets.length === 0) {
    // 回退扫描 xl/worksheets/sheet*.xml
    const fallbackTargets = zip
      .listPaths()
      .filter((p) => /^xl\/worksheets\/[^/]+\.xml$/i.test(p))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    fallbackTargets.forEach((targetPath, idx) => {
      parsedSheets.push({
        name: `Sheet${idx + 1}`,
        targetPath,
        hidden: false
      });
    });
  }

  if (parsedSheets.length === 0) {
    throw new XlsxInvalidError("Excel 文件中未找到可预览的工作表。");
  }

  const visibleSheets = parsedSheets.filter((s) => !s.hidden);
  return {
    sheets: visibleSheets.length > 0 ? visibleSheets : parsedSheets,
    isDate1904
  };
}

/**
 * 在安全解压与行列截断边界内解析 `.xlsx`（OOXML）工作簿，供工作台与中控端统一渲染在线预览。
 * @author ding.shichen
 */
export function parseXlsxPreview(
  bytes: Uint8Array,
  options?: ParseXlsxPreviewOptions
): ParseXlsxPreviewResult {
  const maxFileBytes = options?.maxFileBytes ?? DEFAULT_SPREADSHEET_PREVIEW_MAX_BYTES;
  const maxSheets = Math.max(1, options?.maxSheets ?? DEFAULT_SPREADSHEET_MAX_SHEETS);
  const maxRows = Math.max(1, options?.maxRows ?? DEFAULT_SPREADSHEET_MAX_ROWS);
  const maxCols = Math.max(1, options?.maxCols ?? DEFAULT_SPREADSHEET_MAX_COLS);

  if (bytes.byteLength > maxFileBytes) {
    return {
      ok: false,
      code: "too_large",
      reason: "表格文件体积超出预览上限，请下载后查看。"
    };
  }

  if (startsWithBytes(bytes, OLE2_MAGIC)) {
    return {
      ok: false,
      code: "encrypted",
      reason: "该 Excel 文件已加密或受密码保护，暂不支持在线预览，请下载后查看。"
    };
  }

  try {
    const budget = createXmlBudget(options);
    const maxSharedStrings = Math.max(100, options?.maxSharedStrings ?? DEFAULT_MAX_SHARED_STRINGS);
    const zip = new ControlledZipReader(
      bytes,
      options?.maxEntryUncompressedBytes ?? MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES,
      options?.maxTotalUncompressedBytes ?? MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES
    );
    const { sheets: sheetEntries, isDate1904 } = parseWorkbookSheets(zip, budget);
    const sharedStrings = parseSharedStringsXml(
      zip.readText("xl/sharedStrings.xml"),
      budget,
      maxSharedStrings
    );
    const styles = parseStylesXml(zip.readText("xl/styles.xml"), budget);

    const totalSheets = sheetEntries.length;
    const truncatedSheets = totalSheets > maxSheets;
    const selectedEntries = sheetEntries.slice(0, maxSheets);

    const sheets: SpreadsheetSheetPreview[] = [];
    let anyTruncated = truncatedSheets;

    for (const entry of selectedEntries) {
      const sheetXml = zip.readText(entry.targetPath);
      if (!sheetXml) continue;
      const parsed = parseWorksheetXml(
        entry.name,
        sheetXml,
        sharedStrings,
        styles,
        isDate1904,
        maxRows,
        maxCols,
        budget
      );
      if (parsed.truncatedRows || parsed.truncatedCols) {
        anyTruncated = true;
      }
      sheets.push(parsed);
    }

    if (sheets.length === 0) {
      return {
        ok: false,
        code: "invalid",
        reason: "Excel 文件中未找到可预览的工作表。"
      };
    }

    return {
      ok: true,
      data: {
        sheets,
        totalSheets,
        ...(truncatedSheets ? { truncatedSheets: true } : {})
      },
      truncated: anyTruncated
    };
  } catch (err) {
    if (err instanceof XlsxLimitError) {
      return {
        ok: false,
        code: "too_large",
        reason: err.message
      };
    }
    if (err instanceof XlsxInvalidError) {
      return {
        ok: false,
        code: "invalid",
        reason: err.message
      };
    }
    return {
      ok: false,
      code: "invalid",
      reason: "Excel 文件格式损坏或不受支持，无法在线预览。"
    };
  }
}
