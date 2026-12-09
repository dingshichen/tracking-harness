/**
 * 过程抽屉内思考文本的 Markdown 规范化与轻量渲染组件：
 * - 修复模型思考原文相邻小节粘连成 `****` 及直接铺出 Markdown 星号的问题；
 * - 严格保留技术通配符、路径 glob 与算术符号（如 `browser_*`、`packages/**\/*.ts`、`src/*.ts`、`2 ** 8 = 256`）；
 * - 采用低对比度柔和语义样式渲染，不使用 `<pre>` 标签，兼容实时流式与历史回放。
 *
 * @author ding.shichen
 */
import React from "react";
import { useHarnessStore } from "../../store/useHarnessStore.js";

type ReasoningBlockNode =
  | { type: "heading"; text: string }
  | { type: "paragraph"; text: string }
  | { type: "code"; lang: string; code: string }
  | { type: "blockquote"; blocks: ReasoningBlockNode[] }
  | { type: "list"; ordered: boolean; start: number; items: ReasoningListItemNode[] }
  | { type: "hr" };

interface ReasoningListItemNode {
  text: string;
  checked?: boolean;
  children: ReasoningBlockNode[];
}

const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const HR_RE = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*$/;
const BLOCKQUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const UL_RE = /^(\s*)([-*+])\s+(.*)$/;
const OL_RE = /^(\s*)(\d+)\.\s+(.*)$/;

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9]/.test(ch));
}

function isWildcardBoundaryChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_/\\]/.test(ch));
}

function isGlobDoubleStarAt(text: string, idx: number): boolean {
  if (!text.startsWith("**", idx)) return false;
  const prev = text[idx - 1];
  const next = text[idx + 2];
  return prev === "/" || prev === "\\" || next === "/" || next === "\\";
}

function findClosingBackticks(text: string, startIdx: number, count: number): number {
  let i = startIdx;
  while (i < text.length) {
    if (text[i] === "`") {
      let run = 0;
      while (text[i + run] === "`") run += 1;
      if (run === count) return i;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

function pickSentinelPrefix(text: string): string {
  let prefix = "\uE000THCODE";
  while (text.includes(prefix)) {
    prefix += "_";
  }
  return prefix;
}

function maskInlineCodeInSegment(segment: string): {
  masked: string;
  restore: (value: string) => string;
} {
  const prefix = pickSentinelPrefix(segment);
  const spans: string[] = [];
  let masked = "";
  let i = 0;

  while (i < segment.length) {
    const ch = segment[i]!;
    if (ch === "\\" && i + 1 < segment.length) {
      masked += segment.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 0;
      while (segment[i + tickLen] === "`") tickLen += 1;
      const closeIdx = findClosingBackticks(segment, i + tickLen, tickLen);
      if (closeIdx >= 0 && !segment.slice(i + tickLen, closeIdx).includes("\n")) {
        const rawSpan = segment.slice(i, closeIdx + tickLen);
        const token = `${prefix}${spans.length}\uE001`;
        spans.push(rawSpan);
        masked += token;
        i = closeIdx + tickLen;
        continue;
      }
      masked += segment.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }
    masked += ch;
    i += 1;
  }

  return {
    masked,
    restore: (value: string) => {
      if (spans.length === 0) return value;
      let out = value;
      for (let idx = 0; idx < spans.length; idx += 1) {
        out = out.replaceAll(`${prefix}${idx}\uE001`, spans[idx]!);
      }
      return out;
    }
  };
}

function normalizeOutsideFenceSegment(segment: string): string {
  if (!segment) return segment;
  const { masked, restore } = maskInlineCodeInSegment(segment);
  const normalized = masked
    // 1. 拆分相邻小节粘连的 `**小节一****小节二**`（排除 `/**` glob）
    .replace(/([^\s*/])\*\*\*\*(?=[^\s*/])/g, "$1**\n\n**")
    // 2. 拆分行尾已关闭后紧接下段开头的半截粘连（如流式 `**小节一****`）
    .replace(/([^\s*/])\*\*\*\*$/gm, "$1**\n\n**")
    // 3. 拆分空白夹住的孤立 `****`
    .replace(/([ \t]+)\*{4,}([ \t]+)/g, "\n\n")
    // 4. 拆分句末标点后紧接的独立加粗小节标题
    .replace(/([。！？.!?])(\*\*[^*\n]+\*\*(?=\n|$))/g, "$1\n\n$2")
    // 5. 将仅含空白字符的空行规整为空行并收束连续多余空行
    .replace(/\n[ \t]+\n/g, "\n\n")
    .replace(/\n{3,}/g, "\n\n");
  return restore(normalized);
}

/**
 * 规范化思考原文 Markdown：拆开粘连的 `****` 与紧贴句末标点的独立加粗小节标题，
 * 同时完整保留围栏代码块、行内代码跨度与路径 glob 中的原始星号。
 *
 * @author ding.shichen
 */
export function normalizeReasoningMarkdown(raw: string): string {
  if (!raw) return "";
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let plainBuffer: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  const flushPlain = () => {
    if (plainBuffer.length === 0) return;
    out.push(normalizeOutsideFenceSegment(plainBuffer.join("\n")));
    plainBuffer = [];
  };

  for (const line of lines) {
    if (!inFence) {
      const openMatch = line.match(FENCE_OPEN_RE);
      if (openMatch) {
        flushPlain();
        inFence = true;
        fenceChar = openMatch[2]![0]!;
        fenceLen = openMatch[2]!.length;
        out.push(line);
        continue;
      }
      plainBuffer.push(line);
    } else {
      out.push(line);
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
    }
  }

  flushPlain();
  return out.join("\n");
}

function findClosingDoubleDelim(
  text: string,
  startIdx: number,
  delim: "**" | "__",
  options: { allowLooseEndWhitespace?: boolean; stopAtNewline?: boolean } = {}
): number {
  const { allowLooseEndWhitespace = false, stopAtNewline = false } = options;
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i]!;
    if (stopAtNewline && ch === "\n") {
      return -1;
    }
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 0;
      while (text[i + tickLen] === "`") tickLen += 1;
      const closeTick = findClosingBackticks(text, i + tickLen, tickLen);
      if (closeTick >= 0) {
        i = closeTick + tickLen;
        continue;
      }
      i += tickLen;
      continue;
    }
    if (text.startsWith(delim, i)) {
      if (delim === "**" && isGlobDoubleStarAt(text, i)) {
        i += 2;
        continue;
      }
      const prev = text[i - 1];
      const next = text[i + 2];
      if (delim === "__" && isWordChar(next)) {
        i += 2;
        continue;
      }
      if (!allowLooseEndWhitespace && prev && /\s/.test(prev)) {
        i += 2;
        continue;
      }
      if (i > startIdx) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function findClosingTripleDelim(text: string, startIdx: number, delim: "***" | "___"): number {
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 0;
      while (text[i + tickLen] === "`") tickLen += 1;
      const closeTick = findClosingBackticks(text, i + tickLen, tickLen);
      if (closeTick >= 0) {
        i = closeTick + tickLen;
        continue;
      }
      i += tickLen;
      continue;
    }
    if (text.startsWith(delim, i)) {
      if (delim === "***" && (text[i - 1] === "/" || text[i + 3] === "/")) {
        i += 3;
        continue;
      }
      const prev = text[i - 1];
      const next = text[i + 3];
      if (delim === "___" && isWordChar(next)) {
        i += 3;
        continue;
      }
      if (prev && /\s/.test(prev)) {
        i += 3;
        continue;
      }
      if (i > startIdx) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function findClosingSingleDelim(text: string, startIdx: number, delim: "*" | "_"): number {
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 0;
      while (text[i + tickLen] === "`") tickLen += 1;
      const closeTick = findClosingBackticks(text, i + tickLen, tickLen);
      if (closeTick >= 0) {
        i = closeTick + tickLen;
        continue;
      }
      i += tickLen;
      continue;
    }
    if (ch === delim) {
      const prev = text[i - 1];
      const next = text[i + 1];
      if (next === delim || prev === delim) {
        i += 2;
        continue;
      }
      if (delim === "*" && (isWildcardBoundaryChar(next) || prev === "/" || prev === "\\" || prev === "_")) {
        i += 1;
        continue;
      }
      if (delim === "_" && isWordChar(next)) {
        i += 1;
        continue;
      }
      if (prev && /\s/.test(prev)) {
        i += 1;
        continue;
      }
      if (i > startIdx) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function findClosingTildeStrike(text: string, startIdx: number): number {
  let i = startIdx;
  while (i < text.length) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === "`") {
      let tickLen = 0;
      while (text[i + tickLen] === "`") tickLen += 1;
      const closeTick = findClosingBackticks(text, i + tickLen, tickLen);
      if (closeTick >= 0) {
        i = closeTick + tickLen;
        continue;
      }
      i += tickLen;
      continue;
    }
    if (text.startsWith("~~", i)) {
      const prev = text[i - 1];
      if (prev && /\s/.test(prev)) {
        i += 2;
        continue;
      }
      if (i > startIdx) return i;
    }
    i += 1;
  }
  return -1;
}

function sanitizeHref(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") || trimmed.startsWith("#")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

function parseLinkAt(
  text: string,
  startIdx: number
): { label: string; url: string; endIdx: number } | null {
  if (text[startIdx] !== "[") return null;
  let depth = 1;
  let i = startIdx + 1;
  while (i < text.length && depth > 0) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "[") depth += 1;
    else if (text[i] === "]") depth -= 1;
    i += 1;
  }
  if (depth !== 0 || text[i] !== "(") return null;
  const label = text.slice(startIdx + 1, i - 1);
  let urlEnd = i + 1;
  let parenDepth = 1;
  while (urlEnd < text.length && parenDepth > 0) {
    if (text[urlEnd] === "\\") {
      urlEnd += 2;
      continue;
    }
    if (text[urlEnd] === "(") parenDepth += 1;
    else if (text[urlEnd] === ")") parenDepth -= 1;
    urlEnd += 1;
  }
  if (parenDepth !== 0) return null;
  const rawInner = text.slice(i + 1, urlEnd - 1).trim();
  const urlOnly = rawInner.replace(/\s+["'][^"']*["']\s*$/, "").replace(/^<(.+)>$/, "$1");
  return { label, url: urlOnly, endIdx: urlEnd };
}

function InlineReasoningLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="wrap-anywhere text-fg-secondary underline underline-offset-2 transition-colors hover:text-fg"
      onClick={(event) => {
        const { platformBridge, showToast } = useHarnessStore.getState();
        if (!platformBridge?.isDesktop || !platformBridge.openExternalUrl || !/^https?:\/\//i.test(href)) return;
        event.preventDefault();
        void platformBridge.openExternalUrl(new URL(href).href).catch(() => showToast("无法打开链接"));
      }}
    >
      {children}
    </a>
  );
}

/**
 * 解析思考文本的行内 Markdown 节点（行内代码、加粗、斜体、删除线、链接、换行），
 * 同时处理流式未闭合 `**` 与保护技术词（`browser_*`、`packages/**\/*.ts`、`2 ** 8 = 256`）。
 */
function renderReasoningInline(text: string, keyPrefix: string, allowLinks = true): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let plain = "";
  let i = 0;
  let nodeKey = 0;

  const flushPlain = () => {
    if (plain) {
      out.push(plain);
      plain = "";
    }
  };

  while (i < text.length) {
    const ch = text[i]!;

    // 反斜杠转义 ASCII 标点
    if (ch === "\\" && i + 1 < text.length && /[\\`*_[\]{}()#+\-.!~|>]/.test(text[i + 1]!)) {
      plain += text[i + 1];
      i += 2;
      continue;
    }

    // 段内换行
    if (ch === "\n") {
      flushPlain();
      out.push(<br key={`${keyPrefix}-br-${nodeKey++}`} />);
      i += 1;
      continue;
    }

    // 行内代码跨度
    if (ch === "`") {
      let tickCount = 0;
      while (text[i + tickCount] === "`") tickCount += 1;
      const closeIdx = findClosingBackticks(text, i + tickCount, tickCount);
      if (closeIdx >= 0) {
        let codeText = text.slice(i + tickCount, closeIdx);
        if (codeText.length >= 2 && codeText.startsWith(" ") && codeText.endsWith(" ") && codeText.trim()) {
          codeText = codeText.slice(1, -1);
        }
        flushPlain();
        out.push(
          <code
            key={`${keyPrefix}-code-${nodeKey++}`}
            className="font-code rounded bg-hover px-1 py-0.5 text-[11px] text-fg-secondary"
          >
            {codeText}
          </code>
        );
        i = closeIdx + tickCount;
        continue;
      }
      plain += text.slice(i, i + tickCount);
      i += tickCount;
      continue;
    }

    // 链接 [label](url)
    if (allowLinks && ch === "[") {
      const link = parseLinkAt(text, i);
      if (link) {
        const safeHref = sanitizeHref(link.url);
        if (safeHref) {
          flushPlain();
          const k = `${keyPrefix}-a-${nodeKey++}`;
          out.push(
            <InlineReasoningLink key={k} href={safeHref}>
              {renderReasoningInline(link.label, k, false)}
            </InlineReasoningLink>
          );
          i = link.endIdx;
          continue;
        }
      }
    }

    // 删除线 ~~text~~
    if (text.startsWith("~~", i) && text[i + 2] && !/\s/.test(text[i + 2]!)) {
      const closeIdx = findClosingTildeStrike(text, i + 2);
      if (closeIdx >= 0) {
        flushPlain();
        const k = `${keyPrefix}-del-${nodeKey++}`;
        out.push(<del key={k}>{renderReasoningInline(text.slice(i + 2, closeIdx), k, allowLinks)}</del>);
        i = closeIdx + 2;
        continue;
      }
    }

    // 粗斜体 ***text*** 或 ___text___
    if (
      text.startsWith("***", i) &&
      text[i - 1] !== "/" &&
      text[i + 3] &&
      !/[\s*/]/.test(text[i + 3]!)
    ) {
      const closeIdx = findClosingTripleDelim(text, i + 3, "***");
      if (closeIdx >= 0) {
        flushPlain();
        const k = `${keyPrefix}-bi-${nodeKey++}`;
        out.push(
          <strong key={k} className="font-medium text-fg-secondary">
            <em className="italic">{renderReasoningInline(text.slice(i + 3, closeIdx), k, allowLinks)}</em>
          </strong>
        );
        i = closeIdx + 3;
        continue;
      }
    }
    if (
      text.startsWith("___", i) &&
      !isWordChar(text[i - 1]) &&
      text[i + 3] &&
      !/\s/.test(text[i + 3]!)
    ) {
      const closeIdx = findClosingTripleDelim(text, i + 3, "___");
      if (closeIdx >= 0) {
        flushPlain();
        const k = `${keyPrefix}-bi-${nodeKey++}`;
        out.push(
          <strong key={k} className="font-medium text-fg-secondary">
            <em className="italic">{renderReasoningInline(text.slice(i + 3, closeIdx), k, allowLinks)}</em>
          </strong>
        );
        i = closeIdx + 3;
        continue;
      }
    }

    // 加粗 **text**（包含 glob 保护、容错尾空格闭合与流式未闭合兜底）
    if (text.startsWith("**", i)) {
      if (isGlobDoubleStarAt(text, i)) {
        plain += "**";
        i += 2;
        continue;
      }

      const prev = text[i - 1];
      const next = text[i + 2];

      if (next && !/[\s*]/.test(next)) {
        let closeIdx = findClosingDoubleDelim(text, i + 2, "**", { stopAtNewline: false });
        if (closeIdx < 0) {
          closeIdx = findClosingDoubleDelim(text, i + 2, "**", {
            allowLooseEndWhitespace: true,
            stopAtNewline: true
          });
        }
        if (closeIdx >= 0) {
          const inner = text.slice(i + 2, closeIdx);
          if (inner.trim()) {
            flushPlain();
            const k = `${keyPrefix}-b-${nodeKey++}`;
            out.push(
              <strong key={k} className="font-medium text-fg-secondary">
                {renderReasoningInline(inner.trim(), k, allowLinks)}
              </strong>
            );
          }
          i = closeIdx + 2;
          continue;
        }

        // 流式尚未闭合的 `**小节标题`：延续到本行末尾按加粗渲染，避免露出原始 `**`
        const nextNl = text.indexOf("\n", i + 2);
        const lineEnd = nextNl >= 0 ? nextNl : text.length;
        const inner = text.slice(i + 2, lineEnd);
        if (inner.trim()) {
          flushPlain();
          const k = `${keyPrefix}-bs-${nodeKey++}`;
          out.push(
            <strong key={k} className="font-medium text-fg-secondary">
              {renderReasoningInline(inner, k, allowLinks)}
            </strong>
          );
        }
        i = lineEnd;
        continue;
      }

      // 宽松格式 `** 小节 **`（首尾均有空格但同行内存在闭合 `**`）
      if (next && /[ \t]/.test(next)) {
        const looseClose = findClosingDoubleDelim(text, i + 2, "**", {
          allowLooseEndWhitespace: true,
          stopAtNewline: true
        });
        if (looseClose > i + 2) {
          const inner = text.slice(i + 2, looseClose).trim();
          if (inner) {
            flushPlain();
            const k = `${keyPrefix}-bl-${nodeKey++}`;
            out.push(
              <strong key={k} className="font-medium text-fg-secondary">
                {renderReasoningInline(inner, k, allowLinks)}
              </strong>
            );
            i = looseClose + 2;
            continue;
          }
        }
        // 算术幂运算符（如 `2 ** 8 = 256`）：两侧为空白且后续存在非空内容时按字面保留
        if (prev && /[ \t]/.test(prev) && text.slice(i + 2).trim().length > 0) {
          plain += "**";
          i += 2;
          continue;
        }
      }

      // 其余孤立残留的 `**` 直接剥离，避免界面暴露星号源码
      i += 2;
      continue;
    }

    // 加粗 __text__
    if (
      text.startsWith("__", i) &&
      !isWordChar(text[i - 1]) &&
      text[i + 2] &&
      !/\s/.test(text[i + 2]!)
    ) {
      const closeIdx = findClosingDoubleDelim(text, i + 2, "__");
      if (closeIdx >= 0) {
        flushPlain();
        const k = `${keyPrefix}-bu-${nodeKey++}`;
        out.push(
          <strong key={k} className="font-medium text-fg-secondary">
            {renderReasoningInline(text.slice(i + 2, closeIdx), k, allowLinks)}
          </strong>
        );
        i = closeIdx + 2;
        continue;
      }
    }

    // 斜体 *text*（保护 `browser_*`、`src/*.ts`、`2 * 3` 等通配符与表达式）
    if (
      ch === "*" &&
      text[i - 1] !== "*" &&
      !isWildcardBoundaryChar(text[i - 1]) &&
      text[i + 1] &&
      !/[\s*/\\.]/.test(text[i + 1]!)
    ) {
      const closeIdx = findClosingSingleDelim(text, i + 1, "*");
      if (closeIdx >= 0) {
        flushPlain();
        const k = `${keyPrefix}-i-${nodeKey++}`;
        out.push(
          <em key={k} className="italic">
            {renderReasoningInline(text.slice(i + 1, closeIdx), k, allowLinks)}
          </em>
        );
        i = closeIdx + 1;
        continue;
      }
    }

    // 斜体 _text_（保护 `foo_bar_baz` 等标识符）
    if (
      ch === "_" &&
      text[i + 1] !== "_" &&
      !isWordChar(text[i - 1]) &&
      text[i + 1] &&
      !/\s/.test(text[i + 1]!)
    ) {
      const closeIdx = findClosingSingleDelim(text, i + 1, "_");
      if (closeIdx >= 0) {
        flushPlain();
        const k = `${keyPrefix}-iu-${nodeKey++}`;
        out.push(
          <em key={k} className="italic">
            {renderReasoningInline(text.slice(i + 1, closeIdx), k, allowLinks)}
          </em>
        );
        i = closeIdx + 1;
        continue;
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
  return out;
}

function extractStandaloneBoldHeading(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("**") && !isGlobDoubleStarAt(trimmed, 0) && trimmed.length >= 5) {
    let closeIdx = findClosingDoubleDelim(trimmed, 2, "**", { stopAtNewline: true });
    if (closeIdx < 0) {
      closeIdx = findClosingDoubleDelim(trimmed, 2, "**", {
        allowLooseEndWhitespace: true,
        stopAtNewline: true
      });
    }
    if (closeIdx >= 2 && closeIdx === trimmed.length - 2) {
      const inner = trimmed.slice(2, closeIdx).trim();
      return inner.length > 0 ? inner : null;
    }
  }

  if (trimmed.startsWith("__") && trimmed.length >= 5) {
    const closeIdx = findClosingDoubleDelim(trimmed, 2, "__", { stopAtNewline: true });
    if (closeIdx >= 2 && closeIdx === trimmed.length - 2) {
      const inner = trimmed.slice(2, closeIdx).trim();
      return inner.length > 0 ? inner : null;
    }
  }

  return null;
}

function isListLine(line: string): boolean {
  return UL_RE.test(line) || OL_RE.test(line);
}

function isReasoningBlockStarter(lines: string[], idx: number): boolean {
  const line = lines[idx] ?? "";
  if (!line.trim()) return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (extractStandaloneBoldHeading(line) !== null) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (isListLine(line)) return true;
  return false;
}

function parseReasoningListBlock(
  lines: string[],
  startIdx: number
): { block: Extract<ReasoningBlockNode, { type: "list" }>; nextIdx: number } {
  const firstLine = lines[startIdx]!;
  const ulMatch = firstLine.match(UL_RE);
  const olMatch = firstLine.match(OL_RE);
  const ordered = Boolean(olMatch);
  const baseIndent = (ulMatch ? ulMatch[1] : olMatch![1])!.length;
  const start = olMatch ? Number(olMatch[2]) : 1;
  const items: ReasoningListItemNode[] = [];
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      let lookAhead = i + 1;
      while (lookAhead < lines.length && !lines[lookAhead]!.trim()) lookAhead += 1;
      if (lookAhead >= lines.length) break;
      const nextLine = lines[lookAhead]!;
      const nextMatch = ordered ? nextLine.match(OL_RE) : nextLine.match(UL_RE);
      if (nextMatch && nextMatch[1]!.length === baseIndent) {
        i = lookAhead;
        continue;
      }
      break;
    }

    if (HR_RE.test(line)) break;

    const match = ordered ? line.match(OL_RE) : line.match(UL_RE);
    if (!match || match[1]!.length !== baseIndent) {
      break;
    }

    let rawText = match[3]!;
    let checked: boolean | undefined;
    if (!ordered) {
      const taskMatch = rawText.match(/^\[([ xX])\]\s+(.*)$/);
      if (taskMatch) {
        checked = taskMatch[1]!.toLowerCase() === "x";
        rawText = taskMatch[2]!;
      }
    }

    i += 1;
    const textLines = [rawText];
    const nestedLines: string[] = [];

    while (i < lines.length) {
      const cont = lines[i]!;
      if (!cont.trim()) {
        let look = i + 1;
        while (look < lines.length && !lines[look]!.trim()) look += 1;
        if (look < lines.length) {
          const after = lines[look]!;
          const afterIndent = after.match(/^(\s*)/)?.[1]?.length ?? 0;
          if (afterIndent > baseIndent) {
            nestedLines.push("");
            i += 1;
            continue;
          }
        }
        break;
      }

      const indent = cont.match(/^(\s*)/)?.[1]?.length ?? 0;
      const otherList = isListLine(cont);
      if (otherList && indent <= baseIndent) break;
      if (indent > baseIndent && (otherList || nestedLines.length > 0)) {
        nestedLines.push(cont.slice(Math.min(indent, baseIndent + 2)));
        i += 1;
        continue;
      }
      if (!isReasoningBlockStarter(lines, i)) {
        textLines.push(cont.trim());
        i += 1;
        continue;
      }
      break;
    }

    items.push({
      text: textLines.join("\n"),
      checked,
      children: nestedLines.length > 0 ? parseReasoningBlocks(nestedLines.join("\n")) : []
    });
  }

  return {
    block: { type: "list", ordered, start, items },
    nextIdx: i
  };
}

function parseReasoningBlocks(markdown: string): ReasoningBlockNode[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReasoningBlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fenceOpen = line.match(FENCE_OPEN_RE);
    if (fenceOpen) {
      const fence = fenceOpen[2]!;
      const fenceChar = fence[0]!;
      const fenceLen = fence.length;
      const lang = (fenceOpen[3] ?? "").trim().split(/\s+/)[0] ?? "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i]!;
        const closeMatch = cur.match(/^\s*(`{3,}|~{3,})\s*$/);
        if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
          i += 1;
          break;
        }
        codeLines.push(cur);
        i += 1;
      }
      blocks.push({ type: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      const rawHeading = (headingMatch[2] ?? "").replace(/\s+#+\s*$/, "").trim();
      const unwrapped = extractStandaloneBoldHeading(rawHeading) ?? rawHeading;
      if (unwrapped) {
        blocks.push({ type: "heading", text: unwrapped });
      }
      i += 1;
      continue;
    }

    const boldHeading = extractStandaloneBoldHeading(line);
    if (boldHeading !== null) {
      blocks.push({ type: "heading", text: boldHeading });
      i += 1;
      continue;
    }

    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const bq = lines[i]!.match(BLOCKQUOTE_RE);
        if (!bq) break;
        quoteLines.push(bq[1]!);
        i += 1;
      }
      blocks.push({ type: "blockquote", blocks: parseReasoningBlocks(quoteLines.join("\n")) });
      continue;
    }

    if (isListLine(line)) {
      const parsed = parseReasoningListBlock(lines, i);
      blocks.push(parsed.block);
      i = parsed.nextIdx;
      continue;
    }

    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isReasoningBlockStarter(lines, i)) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push({ type: "paragraph", text: paraLines.join("\n") });
  }

  return blocks;
}

function renderReasoningBlocks(blocks: ReasoningBlockNode[], keyPrefix: string): React.ReactNode[] {
  return blocks.map((block, idx) => {
    const k = `${keyPrefix}-${idx}`;
    switch (block.type) {
      case "heading":
        return (
          <p key={k} className="pt-1 leading-snug first:pt-0">
            <strong className="font-medium text-fg-secondary">
              {renderReasoningInline(block.text, k)}
            </strong>
          </p>
        );
      case "paragraph":
        return (
          <p key={k} className="leading-relaxed">
            {renderReasoningInline(block.text, k)}
          </p>
        );
      case "code":
        return (
          <div
            key={k}
            data-code-lang={block.lang || undefined}
            className="font-code slim-scroll overflow-x-auto whitespace-pre rounded-md border border-subtle bg-sidebar px-2 py-1.5 text-[11px] leading-relaxed text-fg-secondary"
          >
            <code>{block.code}</code>
          </div>
        );
      case "hr":
        return <hr key={k} className="my-1.5 border-0 border-t border-subtle" />;
      case "blockquote":
        return (
          <blockquote
            key={k}
            className="space-y-1 border-l-2 border-subtle pl-2.5 text-fg-muted"
          >
            {renderReasoningBlocks(block.blocks, k)}
          </blockquote>
        );
      case "list": {
        const ListTag = block.ordered ? "ol" : "ul";
        return (
          <ListTag
            key={k}
            start={block.ordered && block.start !== 1 ? block.start : undefined}
            className={`space-y-0.5 pl-4 ${
              block.ordered ? "list-decimal" : "list-disc"
            } leading-relaxed`}
          >
            {block.items.map((item, itemIdx) => {
              const itemKey = `${k}-li-${itemIdx}`;
              return (
                <li
                  key={itemKey}
                  className={item.checked !== undefined ? "-ml-4 list-none" : undefined}
                >
                  {item.checked !== undefined ? (
                    <span className="inline-flex items-baseline gap-1.5">
                      <input
                        type="checkbox"
                        checked={item.checked}
                        readOnly
                        tabIndex={-1}
                        aria-label={item.checked ? "已完成任务" : "未完成任务"}
                        className="h-3 w-3 translate-y-[1.5px] accent-accent"
                      />
                      <span>{renderReasoningInline(item.text, itemKey)}</span>
                    </span>
                  ) : (
                    renderReasoningInline(item.text, itemKey)
                  )}
                  {item.children.length > 0 && (
                    <div className="mt-0.5 space-y-0.5">
                      {renderReasoningBlocks(item.children, itemKey)}
                    </div>
                  )}
                </li>
              );
            })}
          </ListTag>
        );
      }
    }
  });
}

export interface AgentReasoningContentProps {
  reasoning: string;
}

/**
 * 展开过程抽屉顶部的思考内容渲染容器：按规范化后的 Markdown 结构输出柔和分段与加粗标题，
 * 避免直接暴露原始 `**` / `****` 星号源码。
 *
 * @author ding.shichen
 */
export const AgentReasoningContent: React.FC<AgentReasoningContentProps> = ({ reasoning }) => {
  const normalized = normalizeReasoningMarkdown(reasoning);
  if (!normalized.trim()) return null;
  const blocks = parseReasoningBlocks(normalized);
  if (blocks.length === 0) return null;

  return (
    <div
      data-testid="agent-reasoning-content"
      className="space-y-1.5 break-words py-0.5 leading-relaxed text-fg-muted"
    >
      {renderReasoningBlocks(blocks, "reasoning")}
    </div>
  );
};
