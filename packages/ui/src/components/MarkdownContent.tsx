/**
 * Editorial-grade Markdown renderer for assistant prose, side chat, and Artifacts preview.
 * Supports headings, bold, italic, strikethrough, links, lists (nested & task), blockquotes,
 * tables, horizontal rules, inline code, and fenced code blocks with copy feedback.
 *
 * @author ding.shichen
 */
import React, { useEffect, useRef, useState } from "react";
import { Check, Copy, ImageOff } from "lucide-react";
import { findHighlightRanges, MENTION_ALL_NAME } from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";

type BlockNode =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: "paragraph"; text: string }
  | { type: "code"; lang: string; code: string }
  | { type: "blockquote"; blocks: BlockNode[] }
  | { type: "list"; ordered: boolean; start: number; items: ListItemNode[] }
  | { type: "table"; headers: string[]; alignments: Array<"left" | "center" | "right">; rows: string[][] }
  | { type: "hr" };

interface ListItemNode {
  text: string;
  checked?: boolean;
  children: BlockNode[];
}

export interface CodeBlockProps {
  code: string;
  language?: string;
  compact?: boolean;
  hideCopyButton?: boolean;
  highlightQuery?: string | null;
}

/**
 * 将文本中的搜索关键词渲染为高亮 mark 标签；无查询词或无命中时原样返回。
 * @author ding.shichen
 */
export function renderHighlightedPlainText(
  text: string,
  highlightQuery: string | null | undefined,
  keyPrefix: string
): React.ReactNode {
  const q = highlightQuery?.trim();
  if (!text || !q) return text;
  const ranges = findHighlightRanges(text, q);
  if (ranges.length === 0) return text;
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  ranges.forEach(([start, end], idx) => {
    const safeStart = Math.max(cursor, Math.min(start, text.length));
    const safeEnd = Math.max(safeStart, Math.min(end, text.length));
    if (safeStart > cursor) {
      nodes.push(
        <React.Fragment key={`${keyPrefix}-t-${idx}`}>{text.slice(cursor, safeStart)}</React.Fragment>
      );
    }
    if (safeEnd > safeStart) {
      nodes.push(
        <mark
          key={`${keyPrefix}-m-${idx}`}
          data-testid="search-keyword-highlight"
          className="rounded-sm bg-accent-soft px-0.5 font-medium text-accent"
        >
          {text.slice(safeStart, safeEnd)}
        </mark>
      );
    }
    cursor = safeEnd;
  });
  if (cursor < text.length) {
    nodes.push(<React.Fragment key={`${keyPrefix}-tail`}>{text.slice(cursor)}</React.Fragment>);
  }
  return nodes;
}

const MENTION_PRECEDING_DISALLOWED_RE = /[a-z0-9._+-]/i;
const MENTION_AFTER_BOUNDARY_RE = /^(?:$|[\s,，。！？!?:：;；)）\]】])|^\p{Script=Han}/u;

function renderPlainWithMentionsAndHighlight(
  text: string,
  keyPrefix: string,
  opts?: {
    highlightQuery?: string | null;
    mentionRegex?: RegExp | null;
  }
): React.ReactNode {
  const mentionRegex = opts?.mentionRegex ?? null;
  const highlightQuery = opts?.highlightQuery;
  if (!mentionRegex || !text.includes("@")) {
    return renderHighlightedPlainText(text, highlightQuery, keyPrefix);
  }
  mentionRegex.lastIndex = 0;
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = mentionRegex.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (start > 0 && MENTION_PRECEDING_DISALLOWED_RE.test(text[start - 1]!)) {
      continue;
    }
    if (!MENTION_AFTER_BOUNDARY_RE.test(text.slice(end))) {
      continue;
    }
    if (start > cursor) {
      nodes.push(
        <React.Fragment key={`${keyPrefix}-mt-${idx}`}>
          {renderHighlightedPlainText(text.slice(cursor, start), highlightQuery, `${keyPrefix}-mt-${idx}`)}
        </React.Fragment>
      );
    }
    nodes.push(
      <span
        key={`${keyPrefix}-mn-${idx}`}
        data-testid="im-mention-highlight"
        className="mx-[1px] inline-flex items-center rounded-md border border-accent/20 bg-accent-soft px-1.5 py-[1px] align-baseline text-[0.92em] font-medium leading-[1.35] text-status-accent-fg"
      >
        {renderHighlightedPlainText(match[0], highlightQuery, `${keyPrefix}-mn-${idx}`)}
      </span>
    );
    cursor = end;
    idx += 1;
  }
  if (idx === 0) {
    return renderHighlightedPlainText(text, highlightQuery, keyPrefix);
  }
  if (cursor < text.length) {
    nodes.push(
      <React.Fragment key={`${keyPrefix}-mtail`}>
        {renderHighlightedPlainText(text.slice(cursor), highlightQuery, `${keyPrefix}-mtail`)}
      </React.Fragment>
    );
  }
  return nodes;
}

function buildMentionHighlightRegex(mentionNames?: readonly string[]): RegExp | null {
  if (!mentionNames || mentionNames.length === 0) return null;
  const normalized = Array.from(
    new Set(
      [...mentionNames, MENTION_ALL_NAME]
        .map((n) => n.trim())
        .filter(Boolean)
    )
  ).sort((a, b) => b.length - a.length);
  if (normalized.length === 0) return null;
  const escaped = normalized
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return new RegExp(`@(${escaped})`, "gi");
}

/**
 * Renders a monospace code block with language badge and one-click clipboard copy button.
 */
export const CodeBlock: React.FC<CodeBlockProps> = ({
  code,
  language = "",
  compact = false,
  hideCopyButton = false,
  highlightQuery
}) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ctxMenu = useOptionalContextMenu();
  const insertIntoComposer = useHarnessStore((s) => s.insertIntoComposer);
  const setModalOpen = useHarnessStore((s) => s.setModalOpen);
  const sendSideChat = useHarnessStore((s) => s.sendSideChat);
  const showToast = useHarnessStore((s) => s.showToast);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(code, showToast, "已复制代码块");
    if (ok) {
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <div
      onContextMenu={(e) => {
        if (!ctxMenu) return;
        const selected = window.getSelection()?.toString().trim() ?? "";
        const fenced = `\`\`\`${language}\n${code}\n\`\`\`\n`;
        ctxMenu.openContextMenu(e, [
          ...(selected
            ? [
                {
                  id: "code-copy-sel",
                  label: "复制选中内容",
                  shortcut: "Ctrl+C",
                  onSelect: () => {
                    void copyTextToClipboard(selected, showToast);
                  }
                }
              ]
            : []),
          {
            id: "code-copy-all",
            label: "复制整段代码",
            onSelect: () => {
              void handleCopy();
            }
          },
          {
            id: "code-insert-composer",
            label: "插入代码到输入框",
            onSelect: () => {
              insertIntoComposer(fenced, "append");
              showToast("已插入代码到输入框");
            }
          },
          { id: "code-div-1", type: "divider" },
          {
            id: "code-explain-side",
            label: "在侧边对话中解释此代码",
            shortcut: "Ctrl+;",
            onSelect: () => {
              setModalOpen("sideChat", true);
              void sendSideChat(`请简要解释以下 ${language || "代码"} 的作用：\n\n${fenced}`);
            }
          }
        ]);
      }}
      className="overflow-hidden rounded-xl bg-sidebar border border-subtle"
    >
      <div
        className="flex items-center justify-between px-3 py-1.5 text-[11px] border-b border-subtle text-fg-muted"
      >
        <span className={language ? "font-code lowercase" : "font-ui text-fg-muted"}>
          {language || "代码"}
        </span>
        {!hideCopyButton && (
          <button
            type="button"
            aria-label={copied ? "已复制代码" : "复制代码"}
            title="复制代码"
            onClick={() => void handleCopy()}
            className={`flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] transition hover:bg-hover ${copied ? "text-diff-add-fg" : "text-fg-secondary"}`}
          >
            {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        )}
      </div>
      <pre
        // 长行不折行但保留可见横滑（.slim-scroll），静止时能看到滚动条且可滚到行尾（Issue #21）
        className="font-code slim-scroll overflow-x-auto leading-relaxed text-fg"
        style={{ padding: compact ? "0.625rem" : "0.75rem", fontSize: compact
            ? "calc(11.5px * var(--prose-font-scale, 0.875))"
            : "calc(12.5px * var(--prose-font-scale, 0.875))" }}
      >
        <code>{renderHighlightedPlainText(code, highlightQuery, "codeblock")}</code>
      </pre>
    </div>
  );
};

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9]/.test(ch));
}

export function sanitizeHref(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("#")) return trimmed;
  if (trimmed.startsWith("/")) {
    // 显式拒绝 `//evil.com` 与 `/\evil.com` 协议相对外链，仅允许站内单斜杠路径
    if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) return null;
    return trimmed;
  }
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

export function sanitizeImageSrc(rawUrl: string): string | null {
  const safeHref = sanitizeHref(rawUrl);
  if (!safeHref) return null;
  if (safeHref.startsWith("/")) return safeHref;
  if (/^https?:\/\//i.test(safeHref)) return safeHref;
  return null;
}

function InlineImage({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (failed) {
    return (
      <span
        role="img"
        aria-label={alt || "图片加载失败"}
        data-testid="markdown-image-fallback"
        className="inline-flex items-center gap-1.5 rounded-md border border-subtle bg-sidebar px-2 py-0.5 align-middle text-xs text-fg-secondary"
      >
        <ImageOff className="h-3.5 w-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
        <span>{alt || "图片加载失败"}</span>
      </span>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="my-1 inline-block max-h-[420px] max-w-full rounded-lg border border-subtle bg-sidebar object-contain align-middle"
    />
  );
}

const WEBSITE_START_RE = /https?:\/\/|www\./gi;
const WEBSITE_RE = /(?:https?:\/\/|www\.(?=[\p{L}\p{N}]))[^\s<>"'`\\{}|，。！？；：、（）《》〈〉【】「」『』“”‘’]+/iyu;

function parseWebsiteAt(text: string, start: number) {
  if (start > 0 && /[\w@./\\-]/.test(text[start - 1]!)) return null;
  WEBSITE_RE.lastIndex = start;
  const candidate = WEBSITE_RE.exec(text)?.[0];
  if (!candidate) return null;

  // 保留 URL 中成对的括号（包括 IPv6 地址），不吞掉正文的右括号。
  let parens = 0;
  let brackets = 0;
  let end = 0;
  for (; end < candidate.length; end += 1) {
    const ch = candidate[end];
    if (ch === "(") parens += 1;
    else if (ch === "[") brackets += 1;
    else if ((ch === ")" && --parens < 0) || (ch === "]" && --brackets < 0)) break;
  }
  const label = candidate.slice(0, end).replace(/[.,!?;:]+$/, "");
  const href = sanitizeHref(/^www\./i.test(label) ? `https://${label}` : label);
  return href ? { label, href, endIdx: start + label.length } : null;
}

function InlineLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="wrap-anywhere underline underline-offset-2 transition hover:opacity-80 text-accent decoration-accent"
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

export function LinkifiedText({
  text,
  highlightQuery
}: {
  text: string;
  highlightQuery?: string | null;
}) {
  const parts: React.ReactNode[] = [];
  let end = 0;
  let linkIdx = 0;
  for (const { index } of text.matchAll(WEBSITE_START_RE)) {
    if (index < end) continue;
    const link = parseWebsiteAt(text, index);
    if (!link) continue;
    const before = text.slice(end, index);
    if (before) {
      parts.push(
        <React.Fragment key={`lt-${linkIdx}`}>
          {renderHighlightedPlainText(before, highlightQuery, `lt-${linkIdx}`)}
        </React.Fragment>
      );
    }
    parts.push(
      <InlineLink key={`la-${index}`} href={link.href}>
        {renderHighlightedPlainText(link.label, highlightQuery, `la-${linkIdx}`)}
      </InlineLink>
    );
    end = link.endIdx;
    linkIdx += 1;
  }
  const tail = text.slice(end);
  return (
    <>
      {parts}
      {tail ? renderHighlightedPlainText(tail, highlightQuery, "lt-tail") : null}
    </>
  );
}

function findClosingDelimiter(
  text: string,
  startIdx: number,
  delim: string,
  requireWordBoundary: boolean
): number {
  let i = startIdx;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "`") {
      // Skip over inline code spans so delimiters inside code are ignored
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
      const prev = text[i - 1];
      const next = text[i + delim.length];
      // For single * or _, do not match inside ** or __
      if (delim.length === 1 && next === delim) {
        i += 2;
        continue;
      }
      if (prev && /\s/.test(prev)) {
        i += delim.length;
        continue;
      }
      if (requireWordBoundary && isWordChar(next)) {
        i += delim.length;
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
  // Strip optional link title like `https://example.com "Title"`
  const urlOnly = rawInner.replace(/\s+["'][^"']*["']\s*$/, "").replace(/^<(.+)>$/, "$1");
  return { label, url: urlOnly, endIdx: urlEnd };
}

interface RenderInlineOptions {
  highlightQuery?: string | null;
  mentionRegex?: RegExp | null;
}

/**
 * Parses inline Markdown (inline code, links, bold, italic, strikethrough, escapes, line breaks)
 * into React nodes without using innerHTML.
 */
function renderInline(
  text: string,
  keyPrefix: string,
  allowLinks = true,
  inlineOpts?: RenderInlineOptions
): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let plain = "";
  let i = 0;
  let nodeKey = 0;

  const flushPlain = () => {
    if (plain) {
      const k = `${keyPrefix}-p-${nodeKey++}`;
      const rendered = renderPlainWithMentionsAndHighlight(plain, k, inlineOpts);
      if (typeof rendered === "string") {
        out.push(rendered);
      } else {
        out.push(<React.Fragment key={k}>{rendered}</React.Fragment>);
      }
      plain = "";
    }
  };

  while (i < text.length) {
    const ch = text[i]!;

    // Backslash escape for ASCII punctuation
    if (ch === "\\" && i + 1 < text.length && /[\\`*_[\]{}()#+\-.!~|>]/.test(text[i + 1]!)) {
      plain += text[i + 1];
      i += 2;
      continue;
    }

    // Explicit line break inside paragraph
    if (ch === "\n") {
      flushPlain();
      out.push(<br key={`${keyPrefix}-br-${nodeKey++}`} />);
      i += 1;
      continue;
    }

    // Inline code span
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
        const k = `${keyPrefix}-code-${nodeKey++}`;
        out.push(
          <code
            key={k}
            className="font-code rounded-md px-1.5 py-0.5 text-[0.84em] bg-hover border border-subtle text-fg"
          >
            {renderHighlightedPlainText(codeText, inlineOpts?.highlightQuery, k)}
          </code>
        );
        i = closeIdx + tickCount;
        continue;
      }
      plain += text.slice(i, i + tickCount);
      i += tickCount;
      continue;
    }

    // Image ![alt](url)
    if (ch === "!" && text[i + 1] === "[") {
      const image = parseLinkAt(text, i + 1);
      if (image) {
        const safeSrc = sanitizeImageSrc(image.url);
        flushPlain();
        const k = `${keyPrefix}-img-${nodeKey++}`;
        if (safeSrc) {
          out.push(<InlineImage key={k} src={safeSrc} alt={image.label} />);
        } else if (image.label) {
          out.push(
            <span
              key={k}
              role="img"
              aria-label={image.label}
              data-testid="markdown-image-fallback"
              className="inline-flex items-center gap-1.5 rounded-md border border-subtle bg-sidebar px-2 py-0.5 align-middle text-xs text-fg-secondary"
            >
              <ImageOff className="h-3.5 w-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
              <span>{image.label}</span>
            </span>
          );
        }
        i = image.endIdx;
        continue;
      }
    }

    // Link [label](url)
    if (allowLinks && ch === "[") {
      const link = parseLinkAt(text, i);
      if (link) {
        const safeHref = sanitizeHref(link.url);
        if (safeHref) {
          flushPlain();
          const k = `${keyPrefix}-a-${nodeKey++}`;
          out.push(<InlineLink key={k} href={safeHref}>{renderInline(link.label, k, false, inlineOpts)}</InlineLink>);
          i = link.endIdx;
          continue;
        }
      }
    }

    if (allowLinks && /[hHwW<]/.test(ch)) {
      const angled = ch === "<";
      const link = parseWebsiteAt(text, angled ? i + 1 : i);
      if (link && (!angled || text[link.endIdx] === ">")) {
        flushPlain();
        const k = `${keyPrefix}-a-${nodeKey++}`;
        out.push(
          <InlineLink key={k} href={link.href}>
            {renderHighlightedPlainText(link.label, inlineOpts?.highlightQuery, k)}
          </InlineLink>
        );
        i = link.endIdx + Number(angled);
        continue;
      }
    }

    // Strikethrough ~~text~~
    if (text.startsWith("~~", i) && text[i + 2] && !/\s/.test(text[i + 2]!)) {
      const closeIdx = findClosingDelimiter(text, i + 2, "~~", false);
      if (closeIdx >= 0) {
        flushPlain();
        const k = `${keyPrefix}-del-${nodeKey++}`;
        out.push(<del key={k}>{renderInline(text.slice(i + 2, closeIdx), k, allowLinks, inlineOpts)}</del>);
        i = closeIdx + 2;
        continue;
      }
    }

    // Bold + Italic ***text*** or ___text___
    if (text.startsWith("***", i) && text[i + 3] && !/\s/.test(text[i + 3]!)) {
      const closeIdx = findClosingDelimiter(text, i + 3, "***", false);
      if (closeIdx >= 0) {
        flushPlain();
        const k = `${keyPrefix}-bi-${nodeKey++}`;
        out.push(
          <strong key={k} className="font-semibold">
            <em>{renderInline(text.slice(i + 3, closeIdx), k, allowLinks, inlineOpts)}</em>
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
      const closeIdx = findClosingDelimiter(text, i + 3, "___", true);
      if (closeIdx >= 0) {
        flushPlain();
        const k = `${keyPrefix}-bi-${nodeKey++}`;
        out.push(
          <strong key={k} className="font-semibold">
            <em>{renderInline(text.slice(i + 3, closeIdx), k, allowLinks, inlineOpts)}</em>
          </strong>
        );
        i = closeIdx + 3;
        continue;
      }
    }

    // Bold **text** or __text__
    if (text.startsWith("**", i) && text[i + 2] && !/\s/.test(text[i + 2]!)) {
      const closeIdx = findClosingDelimiter(text, i + 2, "**", false);
      if (closeIdx >= 0) {
        flushPlain();
        const k = `${keyPrefix}-b-${nodeKey++}`;
        out.push(
          <strong key={k} className="font-semibold">
            {renderInline(text.slice(i + 2, closeIdx), k, allowLinks, inlineOpts)}
          </strong>
        );
        i = closeIdx + 2;
        continue;
      }
    }
    if (
      text.startsWith("__", i) &&
      !isWordChar(text[i - 1]) &&
      text[i + 2] &&
      !/\s/.test(text[i + 2]!)
    ) {
      const closeIdx = findClosingDelimiter(text, i + 2, "__", true);
      if (closeIdx >= 0) {
        flushPlain();
        const k = `${keyPrefix}-b-${nodeKey++}`;
        out.push(
          <strong key={k} className="font-semibold">
            {renderInline(text.slice(i + 2, closeIdx), k, allowLinks, inlineOpts)}
          </strong>
        );
        i = closeIdx + 2;
        continue;
      }
    }

    // Italic *text* or _text_ (respecting word boundaries for _ so snake_case stays literal)
    if (ch === "*" && text[i + 1] !== "*" && text[i + 1] && !/\s/.test(text[i + 1]!)) {
      const closeIdx = findClosingDelimiter(text, i + 1, "*", false);
      if (closeIdx >= 0) {
        flushPlain();
        const k = `${keyPrefix}-i-${nodeKey++}`;
        out.push(
          <em key={k} className="italic">
            {renderInline(text.slice(i + 1, closeIdx), k, allowLinks, inlineOpts)}
          </em>
        );
        i = closeIdx + 1;
        continue;
      }
    }
    if (
      ch === "_" &&
      text[i + 1] !== "_" &&
      !isWordChar(text[i - 1]) &&
      text[i + 1] &&
      !/\s/.test(text[i + 1]!)
    ) {
      const closeIdx = findClosingDelimiter(text, i + 1, "_", true);
      if (closeIdx >= 0) {
        flushPlain();
        const k = `${keyPrefix}-i-${nodeKey++}`;
        out.push(
          <em key={k} className="italic">
            {renderInline(text.slice(i + 1, closeIdx), k, allowLinks, inlineOpts)}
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

const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const HR_RE = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const HEADING_RE = /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*$/;
const BLOCKQUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const UL_RE = /^(\s*)([-*+])\s+(.*)$/;
const OL_RE = /^(\s*)(\d+)\.\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$|^\s*\|\s*:?-{3,}:?\s*\|\s*$/;

function isListLine(line: string): boolean {
  return UL_RE.test(line) || OL_RE.test(line);
}

function hasUnescapedTrailingPipe(line: string): boolean {
  if (!line.endsWith("|")) return false;
  let backslashes = 0;
  for (let i = line.length - 2; i >= 0 && line[i] === "\\"; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 0;
}

export function splitTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (hasUnescapedTrailingPipe(trimmed)) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  let i = 0;

  while (i < trimmed.length) {
    const ch = trimmed[i]!;

    // 跳过反引号行内代码段（支持单反引号与多反引号），保护其中的 `|` 不拆列，
    // 同时按 GFM 表格约定把代码段内的转义 `\|` 还原为 `|`。
    if (ch === "`") {
      let tickCount = 0;
      while (trimmed[i + tickCount] === "`") tickCount += 1;
      const closeIdx = findClosingBackticks(trimmed, i + tickCount, tickCount);
      if (closeIdx >= 0) {
        const spanEnd = closeIdx + tickCount;
        current += trimmed.slice(i, i + tickCount);
        let j = i + tickCount;
        while (j < closeIdx) {
          if (trimmed[j] === "\\" && trimmed[j + 1] === "|") {
            current += "|";
            j += 2;
          } else {
            current += trimmed[j];
            j += 1;
          }
        }
        current += trimmed.slice(closeIdx, spanEnd);
        i = spanEnd;
        continue;
      }
      current += trimmed.slice(i, i + tickCount);
      i += tickCount;
      continue;
    }

    // 处理反斜杠转义：`\|` 还原为 `|` 不拆列；`\\` 保留供后续 inline 渲染，避免 `\\|` 误吞列分隔符。
    if (ch === "\\" && i + 1 < trimmed.length) {
      const next = trimmed[i + 1]!;
      if (next === "|") {
        current += "|";
      } else {
        current += ch + next;
      }
      i += 2;
      continue;
    }

    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(sepLine: string): Array<"left" | "center" | "right"> {
  return splitTableCells(sepLine).map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

function isBlockStarter(lines: string[], idx: number): boolean {
  const line = lines[idx] ?? "";
  if (!line.trim()) return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (isListLine(line)) return true;
  if (
    line.includes("|") &&
    idx + 1 < lines.length &&
    TABLE_SEP_RE.test(lines[idx + 1] ?? "")
  ) {
    return true;
  }
  return false;
}

function parseListBlock(
  lines: string[],
  startIdx: number
): { block: Extract<BlockNode, { type: "list" }>; nextIdx: number } {
  const firstLine = lines[startIdx]!;
  const ulMatch = firstLine.match(UL_RE);
  const olMatch = firstLine.match(OL_RE);
  const ordered = Boolean(olMatch);
  const baseIndent = (ulMatch ? ulMatch[1] : olMatch![1])!.length;
  const start = olMatch ? Number(olMatch[2]) : 1;
  const items: ListItemNode[] = [];
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      // Continue list only if the next non-blank line is another list item at the same level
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
        // Peek ahead to see if indented content or nested list continues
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
      if (!isBlockStarter(lines, i)) {
        textLines.push(cont.trim());
        i += 1;
        continue;
      }
      break;
    }

    items.push({
      text: textLines.join("\n"),
      checked,
      children: nestedLines.length > 0 ? parseBlocks(nestedLines.join("\n")) : []
    });
  }

  return {
    block: { type: "list", ordered, start, items },
    nextIdx: i
  };
}

/**
 * Parses a Markdown string into an ordered AST of structural blocks.
 */
function parseBlocks(markdown: string): BlockNode[] {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const blocks: BlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 1. Fenced code block (``` or ~~~), also tolerant of unclosed streaming blocks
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

    // 2. Horizontal rule (checked before unordered list so `---` isn't treated as a list)
    if (HR_RE.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // 3. Heading (# .. ######)
    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      const level = headingMatch[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
      const rawHeading = (headingMatch[2] ?? "").replace(/\s+#+\s*$/, "").trim();
      blocks.push({ type: "heading", level, text: rawHeading });
      i += 1;
      continue;
    }

    // 4. Blockquote (> ...)
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const bq = lines[i]!.match(BLOCKQUOTE_RE);
        if (!bq) break;
        quoteLines.push(bq[1]!);
        i += 1;
      }
      blocks.push({ type: "blockquote", blocks: parseBlocks(quoteLines.join("\n")) });
      continue;
    }

    // 5. GFM pipe table
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!)) {
      const headers = splitTableCells(line);
      const alignments = parseTableAlignments(lines[i + 1]!);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i]!;
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        rows.push(splitTableCells(rowLine));
        i += 1;
      }
      blocks.push({ type: "table", headers, alignments, rows });
      continue;
    }

    // 6. Ordered or unordered list
    if (isListLine(line)) {
      const parsed = parseListBlock(lines, i);
      blocks.push(parsed.block);
      i = parsed.nextIdx;
      continue;
    }

    // 7. Paragraph
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push({ type: "paragraph", text: paraLines.join("\n") });
  }

  return blocks;
}

const HEADING_CLASSES: Record<1 | 2 | 3 | 4 | 5 | 6, string> = {
  1: "font-editorial text-[1.45em] font-semibold leading-[1.3] tracking-[-0.015em] pt-1",
  2: "font-editorial text-[1.24em] font-semibold leading-[1.35] tracking-[-0.01em] pt-0.5",
  3: "font-editorial text-[1.1em] font-semibold leading-[1.4]",
  4: "font-editorial text-[1.02em] font-semibold leading-[1.45]",
  5: "font-editorial text-[0.95em] font-semibold leading-[1.45]",
  6: "font-editorial text-[0.9em] font-semibold uppercase tracking-wide leading-[1.45]"
};

function renderBlocks(
  blocks: BlockNode[],
  compact: boolean,
  keyPrefix: string,
  inlineOpts?: RenderInlineOptions
): React.ReactNode[] {
  return blocks.map((block, idx) => {
    const k = `${keyPrefix}-${idx}`;
    switch (block.type) {
      case "heading": {
        const Tag = `h${block.level}` as const;
        return (
          <Tag
            key={k}
            className={`${HEADING_CLASSES[block.level]} text-fg`}
          >
            {renderInline(block.text, k, true, inlineOpts)}
          </Tag>
        );
      }
      case "paragraph":
        return (
          <p
            key={k}
            className={`font-editorial ${compact ? "leading-relaxed" : "leading-[1.72]"} text-fg`}
          >
            {renderInline(block.text, k, true, inlineOpts)}
          </p>
        );
      case "code":
        return (
          <CodeBlock
            key={k}
            code={block.code}
            language={block.lang}
            compact={compact}
            highlightQuery={inlineOpts?.highlightQuery}
          />
        );
      case "hr":
        return (
          <hr
            key={k}
            className="my-3 border-0 border-t border-subtle"
          />
        );
      case "blockquote":
        return (
          <blockquote
            key={k}
            className="font-editorial space-y-2 border-l-[3px] border-l-accent py-0.5 pl-3.5 text-fg-secondary"
          >
            {renderBlocks(block.blocks, compact, k, inlineOpts)}
          </blockquote>
        );
      case "list": {
        const ListTag = block.ordered ? "ol" : "ul";
        return (
          <ListTag
            key={k}
            start={block.ordered && block.start !== 1 ? block.start : undefined}
            className={`font-editorial space-y-1.5 pl-6 ${
              block.ordered ? "list-decimal" : "list-disc"
            } ${compact ? "leading-relaxed" : "leading-[1.68]"} text-fg`}
          >
            {block.items.map((item, itemIdx) => {
              const itemKey = `${k}-li-${itemIdx}`;
              return (
                <li key={itemKey} className={item.checked !== undefined ? "list-none -ml-4" : undefined}>
                  {item.checked !== undefined ? (
                    <span className="inline-flex items-start gap-2">
                      <span
                        role="img"
                        aria-label={item.checked ? "已完成任务" : "未完成任务"}
                        data-task-checked={item.checked ? "true" : "false"}
                        className={`mt-[0.3em] inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] border transition-colors ${
                          item.checked
                            ? "border-accent bg-accent text-on-solid"
                            : "border-strong bg-elevated text-transparent"
                        }`}
                      >
                        {item.checked && <Check className="h-2.5 w-2.5 stroke-[3]" aria-hidden="true" />}
                      </span>
                      <span className={item.checked ? "text-fg-secondary" : undefined}>
                        {renderInline(item.text, itemKey, true, inlineOpts)}
                      </span>
                    </span>
                  ) : (
                    renderInline(item.text, itemKey, true, inlineOpts)
                  )}
                  {item.children.length > 0 && (
                    <div className="mt-1.5 space-y-1.5">
                      {renderBlocks(item.children, compact, itemKey, inlineOpts)}
                    </div>
                  )}
                </li>
              );
            })}
          </ListTag>
        );
      }
      case "table":
        return (
          <div
            key={k}
            className="slim-scroll overflow-x-auto rounded-xl border border-subtle"
          >
            <table
              className="font-ui w-full border-collapse text-left"
              style={{ fontSize: "calc(13px * var(--prose-font-scale, 0.875))" }}
            >
              <thead>
                <tr className="bg-sidebar">
                  {block.headers.map((h, hIdx) => (
                    <th
                      key={`${k}-th-${hIdx}`}
                      className="px-3 py-2 font-semibold text-fg border-b border-subtle"
                      style={{ textAlign: block.alignments[hIdx] ?? "left" }}
                    >
                      {renderInline(h, `${k}-th-${hIdx}`, true, inlineOpts)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rIdx) => (
                  <tr
                    key={`${k}-tr-${rIdx}`}
                    className={`${rIdx > 0 ? "border-t border-subtle" : ""}`}
                  >
                    {block.headers.map((_, cIdx) => (
                      <td
                        key={`${k}-td-${rIdx}-${cIdx}`}
                        className="px-3 py-2 text-fg"
                        style={{ textAlign: block.alignments[cIdx] ?? "left" }}
                      >
                        {renderInline(row[cIdx] ?? "", `${k}-td-${rIdx}-${cIdx}`, true, inlineOpts)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
    }
  });
}

export interface MarkdownContentProps {
  content: string;
  compact?: boolean;
  className?: string;
  highlightQuery?: string | null;
  mentionNames?: readonly string[];
}

/**
 * Renders Markdown text with editorial serif typography, warm light/dark contrast,
 * and monospace code blocks with copy support.
 */
export const MarkdownContent: React.FC<MarkdownContentProps> = ({
  content,
  compact = false,
  className = "",
  highlightQuery,
  mentionNames
}) => {
  if (!content.trim()) return null;
  const blocks = parseBlocks(content);
  const inlineOpts: RenderInlineOptions | undefined =
    highlightQuery?.trim() || (mentionNames && mentionNames.length > 0)
      ? {
          highlightQuery: highlightQuery?.trim() || null,
          mentionRegex: buildMentionHighlightRegex(mentionNames)
        }
      : undefined;
  return (
    <div className={`${compact ? "space-y-2" : "space-y-3"} ${className}`.trim()}>
      {renderBlocks(blocks, compact, "md", inlineOpts)}
    </div>
  );
};
