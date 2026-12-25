import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from "react";
import { createPortal } from "react-dom";
import type { AttachmentRef, SkillSummary } from "@tracking-harness/protocol";
import {
  computeSegmentsTokenSignature,
  parseComposerInlineSegments,
  removeInlineTokenRange,
  type InlineComposerSegment
} from "./composer-inline-tokens.js";
import { InlineTokenChip, type InlineTokenChipSegment } from "./InlineTokenChip.js";

const ZERO_WIDTH_SPACE = "\u200B";
const MAX_UNDO_HISTORY = 60;
const DELETE_INPUT_TYPES = new Set([
  "deleteContentBackward",
  "deleteContentForward",
  "deleteByCut",
  "deleteByDrag",
  "deleteWordBackward",
  "deleteWordForward",
  "deleteHardLineBackward",
  "deleteHardLineForward",
  "deleteSoftLineBackward",
  "deleteSoftLineForward",
  "deleteEntireSoftLine"
]);

export interface InlineComposerEditorHandle {
  focus: (moveCaretToEnd?: boolean) => void;
  getCaretOffset: () => number;
  setCaretOffset: (offset: number) => void;
  getSelectionRange: () => { start: number; end: number };
  setSelectionRange: (start: number, end: number) => void;
  selectAll: () => void;
  getElement: () => HTMLDivElement | null;
  getValue: () => string;
  replaceRange: (start: number, end: number, replacement: string) => void;
}

export interface InlineComposerEditorProps {
  value: string;
  onChange: (nextValue: string, nextCaretOffset?: number) => void;
  onCaretChange?: (caretOffset: number) => void;
  onSubmitKey?: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  onComposingEnter?: () => void;
  onCompositionChange?: (composing: boolean) => void;
  onContextMenu?: (e: React.MouseEvent<HTMLDivElement>) => void;
  onPreviewFile?: (path: string, name: string) => void;
  placeholder?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  ariaLabel?: string;
  sendShortcut?: "enter" | "ctrl_enter";
  submitMode?: "enter" | "ctrlEnter" | "none";
  skills?: readonly SkillSummary[];
  directoryPaths?: ReadonlySet<string>;
  attachments?: readonly AttachmentRef[];
  isCloudImSession?: boolean;
  isGroupChatSession?: boolean;
  participantNames?: readonly string[];
  className?: string;
  "data-testid"?: string;
}

interface PortalEntry {
  key: string;
  host: HTMLSpanElement;
  segment: InlineTokenChipSegment;
}

interface UndoSnapshot {
  value: string;
  caret: number;
}

function stripZeroWidth(text: string): string {
  return text.includes(ZERO_WIDTH_SPACE) ? text.replaceAll(ZERO_WIDTH_SPACE, "") : text;
}

function isTokenHostNode(node: Node): boolean {
  return (
    node.nodeType === Node.ELEMENT_NODE &&
    (node as HTMLElement).getAttribute("data-inline-token-host") === "true"
  );
}

function isTrailingBrNode(node: Node): boolean {
  return (
    node.nodeType === Node.ELEMENT_NODE &&
    (node as HTMLElement).tagName === "BR" &&
    (node as HTMLElement).getAttribute("data-trailing-br") === "true"
  );
}

/**
 * 将编辑器 DOM 序列化为标准纯文本（芯片节点还原为 data-raw，自动剔除零宽占位符与尾随占位 BR）。
 * @author ding.shichen
 */
export function serializeEditorDom(root: HTMLElement): string {
  let out = "";
  const walk = (container: Node) => {
    const children = Array.from(container.childNodes);
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i]!;
      if (child.nodeType === Node.TEXT_NODE) {
        out += stripZeroWidth(child.textContent ?? "");
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as HTMLElement;
      if (isTokenHostNode(el)) {
        out += el.getAttribute("data-raw") ?? "";
        continue;
      }
      if (el.tagName === "BR") {
        if (!isTrailingBrNode(el)) {
          out += "\n";
        }
        continue;
      }
      if (el.tagName === "DIV" || el.tagName === "P") {
        if (out.length > 0 && !out.endsWith("\n")) {
          out += "\n";
        }
        walk(el);
        continue;
      }
      walk(el);
    }
  };
  walk(root);
  return out;
}

/**
 * 规整编辑器 DOM 序列化结果：识别浏览器在清空 contenteditable 后自动插入的占位 `<br>` / `<div><br></div>`，
 * 避免将其误判为真实换行 `\n` 导致空输入框被撑成两行并遮蔽占位符。
 * @author ding.shichen
 */
export function readNormalizedEditorText(
  root: HTMLElement,
  previousValue: string,
  inputType?: string
): { text: string; rawSerialized: string } {
  const rawSerialized = serializeEditorDom(root);
  if (rawSerialized === "\n") {
    const hasTokenHost = Boolean(root.querySelector('[data-inline-token-host="true"]'));
    const hasText = stripZeroWidth(root.textContent ?? "").length > 0;
    const hasOwnTrailingBr = Boolean(root.querySelector('br[data-trailing-br="true"]'));
    const isLineBreakInput =
      inputType === "insertLineBreak" || inputType === "insertParagraph";
    const isDeletionInput = inputType ? DELETE_INPUT_TYPES.has(inputType) : false;

    if (
      !hasTokenHost &&
      !hasText &&
      !hasOwnTrailingBr &&
      !isLineBreakInput &&
      (!previousValue.includes("\n") || isDeletionInput)
    ) {
      return { text: "", rawSerialized };
    }
  }
  return { text: rawSerialized, rawSerialized };
}

/**
 * 计算某个 DOM 节点子树对应的纯文本长度。
 */
function measureNodeRawLength(node: Node): number {
  if (node.nodeType === Node.TEXT_NODE) {
    return stripZeroWidth(node.textContent ?? "").length;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return 0;
  const el = node as HTMLElement;
  if (isTokenHostNode(el)) {
    return (el.getAttribute("data-raw") ?? "").length;
  }
  if (el.tagName === "BR") {
    return isTrailingBrNode(el) ? 0 : 1;
  }
  let total = 0;
  for (const child of Array.from(el.childNodes)) {
    total += measureNodeRawLength(child);
  }
  return total;
}

/**
 * 将 DOM (container, offset) 边界点换算为纯文本字符偏移量。
 */
function resolveDomPointToTextOffset(
  root: HTMLElement,
  targetNode: Node,
  targetOffset: number
): number {
  if (!root.contains(targetNode) && targetNode !== root) {
    return serializeEditorDom(root).length;
  }

  let acc = 0;
  let found = false;

  const walk = (node: Node) => {
    if (found) return;
    if (node === targetNode) {
      if (node.nodeType === Node.TEXT_NODE) {
        const raw = node.textContent ?? "";
        const prefix = raw.slice(0, Math.max(0, Math.min(targetOffset, raw.length)));
        acc += stripZeroWidth(prefix).length;
        found = true;
        return;
      }
      if (isTokenHostNode(node)) {
        if (targetOffset > 0) {
          acc += ((node as HTMLElement).getAttribute("data-raw") ?? "").length;
        }
        found = true;
        return;
      }
      const children = Array.from(node.childNodes);
      const limit = Math.max(0, Math.min(targetOffset, children.length));
      for (let i = 0; i < limit; i += 1) {
        acc += measureNodeRawLength(children[i]!);
      }
      found = true;
      return;
    }

    if (node.nodeType === Node.TEXT_NODE) {
      acc += stripZeroWidth(node.textContent ?? "").length;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (isTokenHostNode(el)) {
      if (el.contains(targetNode)) {
        // 选区落入不可编辑芯片内部时统一归拢到芯片末尾
        acc += (el.getAttribute("data-raw") ?? "").length;
        found = true;
        return;
      }
      acc += (el.getAttribute("data-raw") ?? "").length;
      return;
    }
    if (el.tagName === "BR") {
      if (!isTrailingBrNode(el)) {
        acc += 1;
      }
      return;
    }
    for (const child of Array.from(el.childNodes)) {
      if (found) break;
      walk(child);
    }
  };

  walk(root);
  return acc;
}

/**
 * 将纯文本偏移量换算回扁平 DOM 中的 (node, offset) 边界点。
 */
function resolveTextOffsetToDomPoint(
  root: HTMLElement,
  textOffset: number
): { node: Node; offset: number } {
  const clamped = Math.max(0, textOffset);
  let acc = 0;
  const children = Array.from(root.childNodes);

  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]!;
    if (child.nodeType === Node.TEXT_NODE) {
      const raw = child.textContent ?? "";
      const cleanLen = stripZeroWidth(raw).length;
      if (clamped <= acc + cleanLen) {
        const targetClean = clamped - acc;
        let seenClean = 0;
        let domIdx = 0;
        while (domIdx < raw.length && seenClean < targetClean) {
          if (raw[domIdx] !== ZERO_WIDTH_SPACE) {
            seenClean += 1;
          }
          domIdx += 1;
        }
        // 若停在纯哨兵文本节点开头，尽量跳过前导 \u200B 使光标紧贴芯片后方输入
        if (targetClean === 0 && raw === ZERO_WIDTH_SPACE) {
          domIdx = 1;
        }
        return { node: child, offset: domIdx };
      }
      acc += cleanLen;
      continue;
    }

    if (isTokenHostNode(child)) {
      const len = ((child as HTMLElement).getAttribute("data-raw") ?? "").length;
      if (clamped <= acc) {
        return { node: root, offset: i };
      }
      if (clamped < acc + len) {
        return { node: root, offset: i + 1 };
      }
      acc += len;
      if (clamped === acc) {
        // 优先落入紧随其后的 Text 节点，提升浏览器光标渲染稳定性
        const nextSibling = children[i + 1];
        if (nextSibling && nextSibling.nodeType === Node.TEXT_NODE) {
          const nextRaw = nextSibling.textContent ?? "";
          return {
            node: nextSibling,
            offset: nextRaw.startsWith(ZERO_WIDTH_SPACE) ? 1 : 0
          };
        }
        return { node: root, offset: i + 1 };
      }
      continue;
    }

    if (child.nodeType === Node.ELEMENT_NODE && (child as HTMLElement).tagName === "BR") {
      if (isTrailingBrNode(child)) {
        return { node: root, offset: i };
      }
      if (clamped <= acc) {
        return { node: root, offset: i };
      }
      acc += 1;
      if (clamped === acc) {
        const nextSibling = children[i + 1];
        if (nextSibling && nextSibling.nodeType === Node.TEXT_NODE) {
          return { node: nextSibling, offset: 0 };
        }
        return { node: root, offset: i + 1 };
      }
    }
  }

  // 末尾回退：若最后一个节点是尾随 BR，光标落在它之前
  if (children.length > 0 && isTrailingBrNode(children[children.length - 1]!)) {
    return { node: root, offset: children.length - 1 };
  }
  return { node: root, offset: children.length };
}

function getDomSelectionOffsets(root: HTMLElement): { start: number; end: number } | null {
  const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
  if (!sel || typeof sel.getRangeAt !== "function" || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) && range.startContainer !== root) {
    return null;
  }
  const start = resolveDomPointToTextOffset(root, range.startContainer, range.startOffset);
  const end = range.collapsed
    ? start
    : resolveDomPointToTextOffset(root, range.endContainer, range.endOffset);
  return start <= end ? { start, end } : { start: end, end: start };
}

function setDomSelectionOffsets(root: HTMLElement, start: number, end = start): void {
  const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
  if (!sel || typeof sel.removeAllRanges !== "function" || typeof sel.addRange !== "function") {
    return;
  }
  try {
    const startPt = resolveTextOffsetToDomPoint(root, start);
    const endPt = end === start ? startPt : resolveTextOffsetToDomPoint(root, end);
    const range = document.createRange();
    range.setStart(startPt.node, startPt.offset);
    range.setEnd(endPt.node, endPt.offset);
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {
    // 忽略极端 DOM 尚未挂载时的 Range 异常
  }
}

/**
 * 构建扁平 DOM 节点列表（Text / br / 复用芯片宿主 span），并生成对应的 React Portal 列表。
 */
function buildDesiredDomNodes(
  segments: readonly InlineComposerSegment[],
  hostPool: Map<string, HTMLSpanElement>
): { nodes: Node[]; portals: PortalEntry[] } {
  const nodes: Node[] = [];
  const portals: PortalEntry[] = [];
  const seenCounts = new Map<string, number>();

  const appendTextWithLineBreaks = (text: string) => {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const part = lines[i]!;
      if (part.length > 0) {
        nodes.push(document.createTextNode(part));
      }
      if (i < lines.length - 1) {
        nodes.push(document.createElement("br"));
      }
    }
  };

  for (let idx = 0; idx < segments.length; idx += 1) {
    const seg = segments[idx]!;
    if (seg.type === "text") {
      appendTextWithLineBreaks(seg.text);
      continue;
    }

    // 若前一个节点也是芯片，补一个零宽文本节点作为光标可落位的哨兵
    const prevNode = nodes[nodes.length - 1];
    if (!prevNode || isTokenHostNode(prevNode)) {
      nodes.push(document.createTextNode(ZERO_WIDTH_SPACE));
    }

    const baseKey = `${seg.type}:${seg.raw}`;
    const count = seenCounts.get(baseKey) ?? 0;
    seenCounts.set(baseKey, count + 1);
    const key = `${baseKey}#${count}`;

    let host = hostPool.get(key);
    if (!host) {
      host = document.createElement("span");
      host.setAttribute("contenteditable", "false");
      host.setAttribute("data-inline-token-host", "true");
      host.className = "inline-block align-baseline mx-[1px] my-[1px]";
      hostPool.set(key, host);
    }
    host.setAttribute("data-inline-token-type", seg.type);
    host.setAttribute("data-raw", seg.raw);
    host.setAttribute("data-token-start", String(seg.start));
    host.setAttribute("data-token-end", String(seg.end));

    nodes.push(host);
    portals.push({ key, host, segment: seg });
  }

  // 若末尾是芯片或普通换行 BR，补哨兵节点使光标在行尾/新行可见
  const lastNode = nodes[nodes.length - 1];
  if (lastNode && isTokenHostNode(lastNode)) {
    nodes.push(document.createTextNode(ZERO_WIDTH_SPACE));
  } else if (
    lastNode &&
    lastNode.nodeType === Node.ELEMENT_NODE &&
    (lastNode as HTMLElement).tagName === "BR"
  ) {
    const trailingBr = document.createElement("br");
    trailingBr.setAttribute("data-trailing-br", "true");
    nodes.push(trailingBr);
  }

  return { nodes, portals };
}

function arePortalListsEqual(a: readonly PortalEntry[], b: readonly PortalEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const pa = a[i]!;
    const pb = b[i]!;
    if (pa.key !== pb.key || pa.host !== pb.host) return false;
    if (pa.segment.raw !== pb.segment.raw || pa.segment.start !== pb.segment.start) return false;
    if (
      pa.segment.type === "file" &&
      pb.segment.type === "file" &&
      (pa.segment.disambiguatedDir !== pb.segment.disambiguatedDir ||
        pa.segment.isDirectory !== pb.segment.isDirectory ||
        pa.segment.name !== pb.segment.name ||
        pa.segment.isAttachment !== pb.segment.isAttachment ||
        pa.segment.mimeType !== pb.segment.mimeType)
    ) {
      return false;
    }
    if (
      pa.segment.type === "slash" &&
      pb.segment.type === "slash" &&
      (pa.segment.label !== pb.segment.label || pa.segment.description !== pb.segment.description)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 受控内联芯片富输入框：底层保持纯文本单一真相源，视图层以零依赖 contenteditable + React Portal
 * 渲染行首斜杠指令芯片、任意位置 `@` 文件/目录芯片与群聊 `@成员` 芯片，支持原子退格、撤销、IME 与剪贴板还原。
 * @author ding.shichen
 */
export const InlineComposerEditor = forwardRef<
  InlineComposerEditorHandle,
  InlineComposerEditorProps
>(
  (
    {
      value,
      onChange,
      onCaretChange,
      onSubmitKey,
      onComposingEnter,
      onCompositionChange,
      onContextMenu,
      onPreviewFile,
      placeholder = "",
      disabled = false,
      autoFocus = false,
      ariaLabel,
      sendShortcut = "enter",
      submitMode = "enter",
      skills,
      directoryPaths,
      attachments,
      isCloudImSession = false,
      isGroupChatSession = false,
      participantNames,
      className = "",
      "data-testid": testId = "composer-input"
    },
    ref
  ) => {
    const editorRef = useRef<HTMLDivElement>(null);
    const isComposingRef = useRef(false);
    const caretOffsetRef = useRef<number>(value.length);
    const pendingCaretRef = useRef<{ start: number; end: number } | null>(null);
    const pendingMoveCaretToEndRef = useRef(false);
    const lastTokenSignatureRef = useRef<string>("");
    const hostPoolRef = useRef<Map<string, HTMLSpanElement>>(new Map());
    const undoStackRef = useRef<UndoSnapshot[]>([]);
    const redoStackRef = useRef<UndoSnapshot[]>([]);
    const [caretState, setCaretState] = useState<number>(value.length);
    const [isFocused, setIsFocused] = useState(false);
    const [portals, setPortals] = useState<PortalEntry[]>([]);
    const lastInternalValueRef = useRef<string>(value);

    const pushUndoSnapshot = useCallback((snapshot: UndoSnapshot) => {
      const stack = undoStackRef.current;
      const top = stack[stack.length - 1];
      if (top && top.value === snapshot.value && top.caret === snapshot.caret) {
        return;
      }
      stack.push(snapshot);
      if (stack.length > MAX_UNDO_HISTORY) {
        stack.shift();
      }
      redoStackRef.current = [];
    }, []);

    const updateCaretState = useCallback(
      (nextOffset: number) => {
        const clamped = Math.max(0, nextOffset);
        caretOffsetRef.current = clamped;
        setCaretState((prev) => (prev === clamped ? prev : clamped));
        onCaretChange?.(clamped);
      },
      [onCaretChange]
    );

    const effectiveCaretForParse = useMemo(() => {
      if (!isFocused) return null;
      if (pendingMoveCaretToEndRef.current) {
        return value.length;
      }
      if (value !== lastInternalValueRef.current) {
        const pendingEnd = pendingCaretRef.current?.end;
        return pendingEnd !== undefined ? Math.min(pendingEnd, value.length) : value.length;
      }
      return Math.min(caretState, value.length);
    }, [isFocused, value, caretState]);

    const segments = useMemo(
      () =>
        parseComposerInlineSegments(value, {
          mode: "editor",
          activeCaretOffset: effectiveCaretForParse,
          skills,
          directoryPaths,
          attachments,
          isCloudImSession,
          isGroupChatSession,
          participantNames
        }),
      [
        value,
        effectiveCaretForParse,
        skills,
        directoryPaths,
        attachments,
        isCloudImSession,
        isGroupChatSession,
        participantNames
      ]
    );

    const tokenSignature = useMemo(
      () => computeSegmentsTokenSignature(segments),
      [segments]
    );

    const applyValueChange = useCallback(
      (nextValue: string, nextCaret: number, recordUndo = true) => {
        if (recordUndo && nextValue !== value) {
          pushUndoSnapshot({ value, caret: caretOffsetRef.current });
        }
        lastInternalValueRef.current = nextValue;
        pendingCaretRef.current = { start: nextCaret, end: nextCaret };
        caretOffsetRef.current = nextCaret;
        setCaretState(nextCaret);
        onChange(nextValue, nextCaret);
        onCaretChange?.(nextCaret);
      },
      [value, onChange, onCaretChange, pushUndoSnapshot]
    );

    const handleRemoveSegment = useCallback(
      (seg: InlineTokenChipSegment) => {
        if (disabled) return;
        const { nextText, nextCaret } = removeInlineTokenRange(value, seg.start, seg.end);
        applyValueChange(nextText, nextCaret, true);
        editorRef.current?.focus({ preventScroll: true });
      },
      [disabled, value, applyValueChange]
    );

    // 仅在外部文本变更或内联 Token 结构签名变化（且不在 IME 组合中）时同步 DOM，连续打字零干扰
    useLayoutEffect(() => {
      const el = editorRef.current;
      if (!el || isComposingRef.current) return;

      const currentSerialized = serializeEditorDom(el);
      const needsRebuild =
        currentSerialized !== value || lastTokenSignatureRef.current !== tokenSignature;

      if (!needsRebuild) {
        if (pendingMoveCaretToEndRef.current && document.activeElement === el) {
          pendingMoveCaretToEndRef.current = false;
          pendingCaretRef.current = null;
          setDomSelectionOffsets(el, value.length, value.length);
          caretOffsetRef.current = value.length;
          setCaretState((prev) => (prev === value.length ? prev : value.length));
        } else if (pendingCaretRef.current && document.activeElement === el) {
          const start = Math.min(pendingCaretRef.current.start, value.length);
          const end = Math.min(pendingCaretRef.current.end, value.length);
          pendingCaretRef.current = null;
          setDomSelectionOffsets(el, start, end);
          caretOffsetRef.current = end;
          setCaretState((prev) => (prev === end ? prev : end));
        }
        return;
      }

      const wasFocused = document.activeElement === el;
      const moveToEnd = pendingMoveCaretToEndRef.current;
      pendingMoveCaretToEndRef.current = false;
      const savedSel = moveToEnd
        ? { start: value.length, end: value.length }
        : pendingCaretRef.current ??
          (wasFocused && value === lastInternalValueRef.current
            ? getDomSelectionOffsets(el)
            : { start: value.length, end: value.length });
      pendingCaretRef.current = null;

      const { nodes, portals: nextPortals } = buildDesiredDomNodes(segments, hostPoolRef.current);

      // 安全地替换直接子节点（复用宿主 span，不清空其内部 Portal 内容）
      const activeHosts = new Set(nextPortals.map((p) => p.host));
      while (el.firstChild) {
        el.removeChild(el.firstChild);
      }
      for (const node of nodes) {
        el.appendChild(node);
      }
      // 清理已不再使用的宿主缓存，释放内存
      for (const [key, host] of hostPoolRef.current.entries()) {
        if (!activeHosts.has(host)) {
          hostPoolRef.current.delete(key);
        }
      }

      lastTokenSignatureRef.current = tokenSignature;
      setPortals((prev) => (arePortalListsEqual(prev, nextPortals) ? prev : nextPortals));

      if (wasFocused) {
        const targetStart = Math.min(savedSel?.start ?? value.length, value.length);
        const targetEnd = Math.min(savedSel?.end ?? targetStart, value.length);
        setDomSelectionOffsets(el, targetStart, targetEnd);
        caretOffsetRef.current = targetEnd;
        setCaretState((prev) => (prev === targetEnd ? prev : targetEnd));
      } else {
        caretOffsetRef.current = value.length;
        setCaretState((prev) => (prev === value.length ? prev : value.length));
      }
      lastInternalValueRef.current = value;
    }, [value, segments, tokenSignature]);

    useEffect(() => {
      if (autoFocus && !disabled) {
        editorRef.current?.focus({ preventScroll: true });
      }
    }, [autoFocus, disabled]);

    // 监听文档 selectionchange，同步光标位置以支持中段 `@` 补全与离开未闭合词时自动芯片化
    useEffect(() => {
      const onSelectionChange = () => {
        const el = editorRef.current;
        if (!el || isComposingRef.current) return;
        if (document.activeElement !== el) return;
        const range = getDomSelectionOffsets(el);
        if (!range) return;
        if (range.end !== caretOffsetRef.current) {
          updateCaretState(range.end);
        }
      };
      document.addEventListener("selectionchange", onSelectionChange);
      return () => document.removeEventListener("selectionchange", onSelectionChange);
    }, [updateCaretState]);

    useImperativeHandle(
      ref,
      () => ({
        focus: (moveCaretToEnd = false) => {
          const el = editorRef.current;
          if (!el || disabled) return;
          el.focus({ preventScroll: true });
          if (moveCaretToEnd) {
            pendingCaretRef.current = null;
            pendingMoveCaretToEndRef.current = true;
            const currentLen = serializeEditorDom(el).length;
            setDomSelectionOffsets(el, currentLen, currentLen);
            updateCaretState(currentLen);
          }
        },
        getCaretOffset: () => {
          const el = editorRef.current;
          if (el && document.activeElement === el) {
            const sel = getDomSelectionOffsets(el);
            if (sel) return sel.end;
          }
          return Math.min(caretOffsetRef.current, value.length);
        },
        setCaretOffset: (offset: number) => {
          const clamped = Math.max(0, offset);
          pendingMoveCaretToEndRef.current = false;
          pendingCaretRef.current = { start: clamped, end: clamped };
          const el = editorRef.current;
          if (el && document.activeElement === el) {
            const liveLen = serializeEditorDom(el).length;
            setDomSelectionOffsets(el, Math.min(clamped, liveLen), Math.min(clamped, liveLen));
          }
          updateCaretState(clamped);
        },
        getSelectionRange: () => {
          const el = editorRef.current;
          if (el) {
            const sel = getDomSelectionOffsets(el);
            if (sel) return sel;
          }
          const pos = Math.min(caretOffsetRef.current, value.length);
          return { start: pos, end: pos };
        },
        setSelectionRange: (start: number, end: number) => {
          const s = Math.max(0, Math.min(start, value.length));
          const e = Math.max(s, Math.min(end, value.length));
          pendingCaretRef.current = { start: s, end: e };
          const el = editorRef.current;
          if (el) {
            el.focus({ preventScroll: true });
            setDomSelectionOffsets(el, s, e);
          }
          updateCaretState(e);
        },
        selectAll: () => {
          const el = editorRef.current;
          if (!el) return;
          el.focus({ preventScroll: true });
          setDomSelectionOffsets(el, 0, value.length);
          updateCaretState(value.length);
        },
        getElement: () => editorRef.current,
        getValue: () => value,
        replaceRange: (start: number, end: number, replacement: string) => {
          const s = Math.max(0, Math.min(start, value.length));
          const e = Math.max(s, Math.min(end, value.length));
          const nextValue = value.slice(0, s) + replacement + value.slice(e);
          const nextCaret = s + replacement.length;
          applyValueChange(nextValue, nextCaret, true);
        }
      }),
      [disabled, value, updateCaretState, applyValueChange]
    );

    const handleInput = (e: React.FormEvent<HTMLDivElement>) => {
      const el = editorRef.current;
      if (!el || disabled) return;
      if (isComposingRef.current) {
        return;
      }
      const nativeEvent = e.nativeEvent;
      const inputType =
        nativeEvent && "inputType" in nativeEvent && typeof nativeEvent.inputType === "string"
          ? nativeEvent.inputType
          : undefined;
      const { text: nextText, rawSerialized } = readNormalizedEditorText(el, value, inputType);
      const sel = nextText === "" && rawSerialized !== "" ? null : getDomSelectionOffsets(el);
      const nextCaret = sel ? Math.min(sel.end, nextText.length) : nextText.length;

      // 若浏览器在空编辑器中遗留占位 <br> 且受控 value 本就为空，直接清理 DOM 防止 React 跳过重建
      if (nextText === "" && rawSerialized !== "" && value === "") {
        while (el.firstChild) {
          el.removeChild(el.firstChild);
        }
        if (document.activeElement === el) {
          setDomSelectionOffsets(el, 0, 0);
        }
      }

      if (nextText !== value) {
        pushUndoSnapshot({ value, caret: caretOffsetRef.current });
      }
      lastInternalValueRef.current = nextText;
      pendingCaretRef.current = { start: nextCaret, end: nextCaret };
      caretOffsetRef.current = nextCaret;
      setCaretState(nextCaret);
      onChange(nextText, nextCaret);
      onCaretChange?.(nextCaret);
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (disabled) return;
      const el = editorRef.current;
      const composing =
        e.nativeEvent.isComposing || isComposingRef.current || e.keyCode === 229;

      // 撤销 / 重做（支持芯片原子删除后的快速恢复）
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !composing) {
        const keyLower = e.key.toLowerCase();
        if (keyLower === "z" && !e.shiftKey) {
          const prev = undoStackRef.current.pop();
          if (prev) {
            e.preventDefault();
            redoStackRef.current.push({ value, caret: caretOffsetRef.current });
            applyValueChange(prev.value, prev.caret, false);
            return;
          }
        } else if ((keyLower === "z" && e.shiftKey) || keyLower === "y") {
          const next = redoStackRef.current.pop();
          if (next) {
            e.preventDefault();
            undoStackRef.current.push({ value, caret: caretOffsetRef.current });
            applyValueChange(next.value, next.caret, false);
            return;
          }
        }
      }

      // 原子 Backspace / Delete：选区覆盖全文或芯片时受控删除，光标紧贴芯片边沿时整块移除（避免浏览器遗留占位 <br>）
      if ((e.key === "Backspace" || e.key === "Delete") && !composing && el) {
        const sel = getDomSelectionOffsets(el);
        if (sel && sel.start !== sel.end) {
          const coversAll = sel.start === 0 && sel.end >= value.length;
          const touchesToken = segments.some(
            (seg) => seg.type !== "text" && seg.start < sel.end && seg.end > sel.start
          );
          if (coversAll || touchesToken) {
            e.preventDefault();
            const nextText = value.slice(0, sel.start) + value.slice(sel.end);
            applyValueChange(nextText, sel.start, true);
            return;
          }
        } else if (sel && sel.start === sel.end) {
          const targetSeg =
            e.key === "Backspace"
              ? segments.find((seg) => seg.type !== "text" && seg.end === sel.start)
              : segments.find((seg) => seg.type !== "text" && seg.start === sel.start);
          if (targetSeg) {
            e.preventDefault();
            const { nextText, nextCaret } = removeInlineTokenRange(
              value,
              targetSeg.start,
              targetSeg.end
            );
            applyValueChange(nextText, nextCaret, true);
            return;
          }
        }
      }

      if (e.key === "Enter") {
        if (composing) {
          onComposingEnter?.();
          return;
        }
        const wantsSubmit =
          submitMode === "enter"
            ? !e.shiftKey
            : submitMode === "ctrlEnter"
              ? e.ctrlKey || e.metaKey
              : !e.shiftKey && (sendShortcut !== "ctrl_enter" || e.ctrlKey || e.metaKey);

        if (wantsSubmit) {
          e.preventDefault();
          if (!e.repeat) {
            onSubmitKey?.(e);
          }
          return;
        }

        // 受控插入纯文本换行符，屏蔽各浏览器 contenteditable 换行插入 <div>/<p> 的差异
        e.preventDefault();
        const sel = el ? getDomSelectionOffsets(el) : null;
        const start = sel?.start ?? value.length;
        const end = sel?.end ?? value.length;
        const nextText = value.slice(0, start) + "\n" + value.slice(end);
        applyValueChange(nextText, start + 1, true);
      }
    };

    const handleCopyOrCut = (e: React.ClipboardEvent<HTMLDivElement>, isCut: boolean) => {
      const el = editorRef.current;
      if (!el) return;
      const sel = getDomSelectionOffsets(el);
      if (!sel || sel.start === sel.end) return;
      const selectedRaw = value.slice(sel.start, sel.end);
      e.preventDefault();
      e.clipboardData.setData("text/plain", selectedRaw);
      if (isCut && !disabled) {
        const nextText = value.slice(0, sel.start) + value.slice(sel.end);
        applyValueChange(nextText, sel.start, true);
      }
    };

    const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
      if (disabled) return;
      // 若包含图片/文件载荷则交给外层 useComposerAttachments 处理，不在此消费
      const items = e.clipboardData?.items;
      if (items) {
        for (const item of Array.from(items)) {
          if (item.kind === "file") {
            return;
          }
        }
      }
      const plain = e.clipboardData?.getData("text/plain");
      if (plain === undefined || plain === null) return;
      e.preventDefault();
      const normalized = plain.replace(/\r\n?/g, "\n");
      const el = editorRef.current;
      const sel = el ? getDomSelectionOffsets(el) : null;
      const start = sel?.start ?? value.length;
      const end = sel?.end ?? value.length;
      const nextText = value.slice(0, start) + normalized + value.slice(end);
      applyValueChange(nextText, start + normalized.length, true);
    };

    const showPlaceholder = value.length === 0 && Boolean(placeholder);

    return (
      <div className="relative min-w-0 flex-1">
        {showPlaceholder && (
          <span
            aria-hidden="true"
            data-testid="composer-placeholder"
            className="pointer-events-none absolute inset-x-0 top-0 select-none truncate py-1.5 text-[14.5px] leading-[1.68] text-fg-muted"
          >
            {placeholder}
          </span>
        )}
        <div
          ref={editorRef}
          role="textbox"
          aria-multiline="true"
          aria-label={ariaLabel}
          aria-placeholder={placeholder || undefined}
          aria-disabled={disabled ? "true" : undefined}
          tabIndex={disabled ? -1 : 0}
          contentEditable={!disabled}
          suppressContentEditableWarning
          spellCheck={false}
          data-testid={testId}
          data-raw-value={value}
          data-placeholder={placeholder}
          data-send-shortcut={sendShortcut}
          onInput={handleInput}
          onFocus={() => setIsFocused(true)}
          onBlur={() => setIsFocused(false)}
          onKeyDown={handleKeyDown}
          onCopy={(e) => handleCopyOrCut(e, false)}
          onCut={(e) => handleCopyOrCut(e, true)}
          onPaste={handlePaste}
          onCompositionStart={() => {
            isComposingRef.current = true;
            onCompositionChange?.(true);
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
            onCompositionChange?.(false);
            // 组合输入完成后立即把最终文本同步给状态并检查新闭合 token
            queueMicrotask(() => {
              const el = editorRef.current;
              if (!el || disabled) return;
              const { text: nextText, rawSerialized } = readNormalizedEditorText(el, value);
              const sel = nextText === "" && rawSerialized !== "" ? null : getDomSelectionOffsets(el);
              const nextCaret = sel ? Math.min(sel.end, nextText.length) : nextText.length;
              if (nextText === "" && rawSerialized !== "" && value === "") {
                while (el.firstChild) {
                  el.removeChild(el.firstChild);
                }
                if (document.activeElement === el) {
                  setDomSelectionOffsets(el, 0, 0);
                }
              }
              pendingCaretRef.current = { start: nextCaret, end: nextCaret };
              caretOffsetRef.current = nextCaret;
              setCaretState(nextCaret);
              onChange(nextText, nextCaret);
              onCaretChange?.(nextCaret);
            });
          }}
          onContextMenu={onContextMenu}
          className={`slim-scroll min-h-[34px] max-h-40 w-full overflow-y-auto whitespace-pre-wrap break-words bg-transparent py-1.5 text-[14.5px] leading-[1.68] text-fg outline-none ${
            disabled ? "cursor-not-allowed" : "cursor-text"
          } ${className}`}
        />
        {portals.map((entry) =>
          createPortal(
            <InlineTokenChip
              segment={entry.segment}
              editable={!disabled}
              onRemove={() => handleRemoveSegment(entry.segment)}
              onPreviewFile={onPreviewFile}
            />,
            entry.host,
            entry.key
          )
        )}
      </div>
    );
  }
);

InlineComposerEditor.displayName = "InlineComposerEditor";
