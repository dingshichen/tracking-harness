import {
  BUILTIN_SLASH_COMMAND_NAMES,
  MENTION_ALL_NAME,
  normalizePermissionMode,
  type AttachmentRef,
  type SkillSummary,
  type WorkspaceTreeNode
} from "@tracking-harness/protocol";
import { MODE_SLASH_RE, SLASH_COMMANDS } from "./composer-command-utils.js";

export interface InlineTextSegment {
  type: "text";
  text: string;
  start: number;
  end: number;
}

export interface InlineSlashSegment {
  type: "slash";
  /** 对应的原始纯文本片段（不含尾随空格） */
  raw: string;
  command: string;
  kind: "builtin" | "skill";
  label: string;
  description?: string;
  start: number;
  end: number;
}

export interface InlineFileSegment {
  type: "file";
  /** 对应的原始纯文本片段（如 @/packages/ui/src/components/ComposerDock.tsx 或 @/.tracking-harness/uploads/...） */
  raw: string;
  /** 规范化工作区相对路径（如 /packages/ui/src/components/ComposerDock.tsx） */
  path: string;
  /** 精简文件名或目录名（如 ComposerDock.tsx；命中附件时展示附件友好文件名） */
  name: string;
  /** 同名文件自动消歧父目录（仅当同条消息存在多个不同路径但同名文件时有值） */
  disambiguatedDir?: string;
  isDirectory: boolean;
  /** 命中待发送附件或消息附件时标记为附件引用 */
  isAttachment?: boolean;
  attachmentId?: string;
  mimeType?: string;
  start: number;
  end: number;
}

export interface InlineMentionSegment {
  type: "mention";
  raw: string;
  name: string;
  isAll: boolean;
  start: number;
  end: number;
}

export type InlineComposerSegment =
  | InlineTextSegment
  | InlineSlashSegment
  | InlineFileSegment
  | InlineMentionSegment;

export interface ParseInlineSegmentsOptions {
  /** editor 模式会跳过光标正在输入未闭合的 token；display 模式用于已发送消息气泡 */
  mode?: "editor" | "display";
  /** 编辑器当前纯文本光标偏移（仅 editor 模式使用） */
  activeCaretOffset?: number | null;
  skills?: readonly SkillSummary[];
  directoryPaths?: ReadonlySet<string>;
  /** 当前待发送附件或当前消息携带的附件，用于把 `@/<uploadPath>` 渲染为友好文件名芯片 */
  attachments?: readonly AttachmentRef[];
  isCloudImSession?: boolean;
  isGroupChatSession?: boolean;
  participantNames?: readonly string[];
}

export interface ActiveAtTrigger {
  /** `@` 符号在纯文本中的起始下标 */
  start: number;
  /** 当前光标偏移（替换结束下标） */
  end: number;
  /** `@` 之后的查询字符串 */
  query: string;
}

const FILE_MENTION_RE = /@(\/[^\s@，。！？；：、（）【】《》「」『』]+)/g;
const DISALLOWED_PRECEDING_CHAR_RE = /[a-z0-9._+-]/i;
const MENTION_BOUNDARY_AFTER_RE = /^(?:$|[\s,，。！？!?:：;；)）\]】])|^\p{Script=Han}/u;
const UPLOAD_PATH_PREFIX_RE = /^\/(?:\.tracking-harness\/uploads|chat-attachments)\//;
const UPLOAD_STAMP_PREFIX_RE = /^\d{10,}_(?:[a-z0-9]+_)?/i;

function normalizeMentionPath(rawPath: string): string {
  const cleaned = rawPath.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!cleaned || cleaned === "/") return "/";
  return cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
}

function buildAttachmentByPathMap(
  attachments?: readonly AttachmentRef[]
): Map<string, AttachmentRef> {
  const map = new Map<string, AttachmentRef>();
  if (!attachments || attachments.length === 0) return map;
  for (const att of attachments) {
    if (!att.path) continue;
    map.set(normalizeMentionPath(att.path), att);
  }
  return map;
}

function stripUploadTimestampPrefix(filename: string): string {
  const stripped = filename.replace(UPLOAD_STAMP_PREFIX_RE, "");
  return stripped || filename;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 递归提取工作区目录树中所有目录路径集合，用于区分 `@` 引用为文件夹还是文件。
 * @author ding.shichen
 */
export function extractDirectoryPathSet(nodes: readonly WorkspaceTreeNode[]): Set<string> {
  const dirs = new Set<string>();
  const walk = (list: readonly WorkspaceTreeNode[]) => {
    for (const node of list) {
      if (node.kind === "directory") {
        dirs.add(node.path.replace(/\/+$/, "") || "/");
      }
      if (node.children && node.children.length > 0) {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return dirs;
}

/**
 * 将工作区相对路径拆分为文件名和父目录路径，供芯片与补全菜单两段式展示。
 * @author ding.shichen
 */
export function splitFilePathForDisplay(rawPath: string): {
  name: string;
  parentDir: string;
} {
  const cleaned = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!cleaned || cleaned === "/") {
    return { name: "/", parentDir: "" };
  }
  const withoutLeading = cleaned.replace(/^\/+/, "");
  const lastSlash = withoutLeading.lastIndexOf("/");
  if (lastSlash < 0) {
    return { name: withoutLeading, parentDir: "" };
  }
  return {
    name: withoutLeading.slice(lastSlash + 1),
    parentDir: withoutLeading.slice(0, lastSlash)
  };
}

/**
 * 在纯文本指定光标偏移处检测当前活跃的 `@` 提及触发词（支持句子中段触发，自动排除邮箱）。
 * @author ding.shichen
 */
export function findActiveAtTrigger(
  text: string,
  caretOffset: number
): ActiveAtTrigger | null {
  const clamped = Math.max(0, Math.min(caretOffset, text.length));
  const before = text.slice(0, clamped);
  const match = before.match(/@([^\s@]*)$/);
  if (!match || match.index === undefined) return null;
  const atIndex = match.index;
  if (atIndex > 0 && DISALLOWED_PRECEDING_CHAR_RE.test(before[atIndex - 1]!)) {
    return null;
  }
  return {
    start: atIndex,
    end: clamped,
    query: match[1] ?? ""
  };
}

/**
 * 判断光标是否位于某个 token 尾部且尚未闭合（例如用户正在输入 `@/src/Comp` 或 `/comp`）。
 */
function isUnclosedAtCaret(
  text: string,
  tokenStart: number,
  tokenEnd: number,
  activeCaretOffset: number | null | undefined
): boolean {
  if (activeCaretOffset == null) return false;
  if (activeCaretOffset < tokenStart || activeCaretOffset > tokenEnd) return false;
  const nextChar = text[tokenEnd];
  // 若紧跟空白符或已闭合标点，且光标不在 token 内部字符之间，则视为已闭合
  if (activeCaretOffset === tokenEnd && nextChar !== undefined && /\s/.test(nextChar)) {
    return false;
  }
  return true;
}

/**
 * 解析行首已闭合的斜杠命令或技能 token。
 */
function parseLeadingSlashSegment(
  text: string,
  options: ParseInlineSegmentsOptions
): InlineSlashSegment | null {
  if (options.isCloudImSession || !text.startsWith("/")) return null;
  const mode = options.mode ?? "editor";
  const caret = mode === "editor" ? options.activeCaretOffset : null;

  // 1) /mode <permissionMode>
  const modeLineMatch = text.match(/^(\/mode\s+([^\s]+))(\s|$)/i);
  if (modeLineMatch && MODE_SLASH_RE.test(modeLineMatch[1]!)) {
    const raw = modeLineMatch[1]!;
    const hasTrailingSpace = Boolean(modeLineMatch[3]);
    const end = raw.length;
    if (mode === "editor" && (!hasTrailingSpace || isUnclosedAtCaret(text, 0, end, caret))) {
      return null;
    }
    const modeArg = modeLineMatch[2]!;
    const normalized = normalizePermissionMode(modeArg);
    return {
      type: "slash",
      raw,
      command: raw,
      kind: "builtin",
      label: `/mode ${normalized}`,
      description: "切换权限模式",
      start: 0,
      end
    };
  }

  // 2) 单段 /<token>（不含二级斜杠，避免误匹配 /usr/bin 这类路径）
  const tokenMatch = text.match(/^(\/([^\s/]+))(\s|$)/);
  if (!tokenMatch?.[1] || !tokenMatch[2]) return null;
  const raw = tokenMatch[1];
  const token = tokenMatch[2];
  const hasTrailingSpace = Boolean(tokenMatch[3]);
  const end = raw.length;

  // 编辑态必须通过尾随空格闭合，避免打字筛选时提前锁定成芯片
  if (mode === "editor") {
    if (!hasTrailingSpace) return null;
    if (caret != null && caret <= end) return null;
  }

  const lowerToken = token.toLowerCase();
  if (BUILTIN_SLASH_COMMAND_NAMES.has(lowerToken)) {
    // `/mode ` 后通常等待从下拉选择具体模式，不单独把 `/mode` 变成芯片
    if (lowerToken === "mode") return null;
    const def = SLASH_COMMANDS.find((c) => c.cmd.trim().toLowerCase() === `/${lowerToken}`);
    return {
      type: "slash",
      raw,
      command: `/${lowerToken}`,
      kind: "builtin",
      label: `/${lowerToken}`,
      description: def?.desc,
      start: 0,
      end
    };
  }

  // 3) 已启用的 Skill
  const matchedSkill = (options.skills ?? []).find(
    (sk) => sk.id === token && (mode === "display" || sk.enabled !== false)
  );
  if (matchedSkill) {
    return {
      type: "slash",
      raw,
      command: `/${matchedSkill.id}`,
      kind: "skill",
      label: matchedSkill.id,
      description:
        matchedSkill.name && matchedSkill.name !== matchedSkill.id
          ? `${matchedSkill.name}${matchedSkill.description ? ` · ${matchedSkill.description}` : ""}`
          : matchedSkill.description || undefined,
      start: 0,
      end
    };
  }

  return null;
}

/**
 * 对同一消息内不同路径但同名（basename 相同）的文件芯片计算最短唯一父目录消歧提示。
 */
function applyFileNameDisambiguation(segments: InlineComposerSegment[]): void {
  const fileSegments = segments.filter((s): s is InlineFileSegment => s.type === "file");
  if (fileSegments.length < 2) return;

  const byName = new Map<string, Set<string>>();
  for (const seg of fileSegments) {
    const key = seg.name.toLowerCase();
    const bucket = byName.get(key) ?? new Set<string>();
    bucket.add(seg.path);
    byName.set(key, bucket);
  }

  const disambiguatedByPath = new Map<string, string>();
  for (const [, pathSet] of byName) {
    if (pathSet.size < 2) continue;
    const paths = Array.from(pathSet);
    const parentPartsByPath = paths.map((p) => {
      const { parentDir } = splitFilePathForDisplay(p);
      return parentDir ? parentDir.split("/").filter(Boolean) : [];
    });

    for (let i = 0; i < paths.length; i += 1) {
      const parts = parentPartsByPath[i]!;
      if (parts.length === 0) continue;
      let chosen = parts.join("/");
      for (let depth = 1; depth <= parts.length; depth += 1) {
        const candidate = parts.slice(parts.length - depth).join("/");
        const conflicts = parentPartsByPath.some((other, j) => {
          if (j === i) return false;
          const otherCandidate = other.slice(Math.max(0, other.length - depth)).join("/");
          return otherCandidate.toLowerCase() === candidate.toLowerCase();
        });
        if (!conflicts) {
          chosen = candidate;
          break;
        }
      }
      disambiguatedByPath.set(paths[i]!, chosen);
    }
  }

  for (const seg of fileSegments) {
    const dir = disambiguatedByPath.get(seg.path);
    if (dir) {
      seg.disambiguatedDir = dir;
    }
  }
}

/**
 * 将输入框或用户消息纯文本解析为交错的纯文本段与内联芯片段（行首斜杠指令 / `@` 文件目录 / 群聊 `@成员`）。
 * 保证所有 segment 拼接原始文本后与原字符串 100% 字节级一致。
 * @author ding.shichen
 */
export function parseComposerInlineSegments(
  text: string,
  options: ParseInlineSegmentsOptions = {}
): InlineComposerSegment[] {
  if (!text) return [];
  const mode = options.mode ?? "editor";
  const caret = mode === "editor" ? options.activeCaretOffset : null;
  const segments: InlineComposerSegment[] = [];
  let cursor = 0;

  // 1) 行首斜杠指令 / 技能
  const leadingSlash = parseLeadingSlashSegment(text, options);
  if (leadingSlash) {
    segments.push(leadingSlash);
    cursor = leadingSlash.end;
  }

  // 2) 同时收集群聊 `@成员` 与 `@/<path>` 文件/附件候选区间，按起始下标顺序归并（保证零重叠、字节级一致）
  const attachmentByPath = buildAttachmentByPathMap(options.attachments);
  const candidateTokens: Array<InlineFileSegment | InlineMentionSegment> = [];

  // 2a) `@/<path>` 文件与已上传附件引用（支持非 IM 会话全量工作区路径，以及 IM 会话中的附件路径）
  if (text.includes("@/")) {
    const dirSet = options.directoryPaths;
    FILE_MENTION_RE.lastIndex = cursor;
    let match: RegExpExecArray | null;
    while ((match = FILE_MENTION_RE.exec(text)) !== null) {
      const raw = match[0];
      const rawPath = match[1]!;
      const start = match.index;
      const end = start + raw.length;

      if (start > 0 && DISALLOWED_PRECEDING_CHAR_RE.test(text[start - 1]!)) {
        continue;
      }
      if (rawPath === "/") continue;

      if (mode === "editor" && isUnclosedAtCaret(text, start, end, caret)) {
        continue;
      }

      const normalizedPath = normalizeMentionPath(rawPath);
      const matchedAtt = attachmentByPath.get(normalizedPath);
      const isUploadLikePath = UPLOAD_PATH_PREFIX_RE.test(normalizedPath);

      // IM 会话仅解析已知附件路径或上传目录路径，避免把普通文本中的 `/foo` 误判为工作区文件
      if (options.isCloudImSession && !matchedAtt && !isUploadLikePath) {
        continue;
      }

      const isDirectory =
        !matchedAtt &&
        (rawPath.endsWith("/") || Boolean(dirSet && dirSet.has(normalizedPath)));
      const { name: baseName } = splitFilePathForDisplay(normalizedPath);
      const displayName = matchedAtt
        ? matchedAtt.name
        : isUploadLikePath
          ? stripUploadTimestampPrefix(baseName)
          : baseName;

      candidateTokens.push({
        type: "file",
        raw,
        path: normalizedPath,
        name: displayName,
        isDirectory,
        ...(matchedAtt || isUploadLikePath ? { isAttachment: true } : {}),
        ...(matchedAtt ? { attachmentId: matchedAtt.id } : {}),
        ...(matchedAtt?.mimeType
          ? { mimeType: matchedAtt.mimeType }
          : matchedAtt?.kind === "image"
            ? { mimeType: "image/*" }
            : {}),
        start,
        end
      });
    }
  }

  // 2b) 群聊 `@成员` / `@所有人`
  if (options.isGroupChatSession) {
    const normalizedParticipants = (options.participantNames ?? [])
      .map((n) => n.trim())
      .filter(Boolean);
    const hasLiteralAll = normalizedParticipants.some((n) => n.toLowerCase() === "all");
    const names = [
      ...new Set([
        ...normalizedParticipants,
        MENTION_ALL_NAME,
        ...(hasLiteralAll ? [] : ["all"])
      ])
    ];
    if (names.length > 0 && text.includes("@")) {
      const alternatives = names
        .sort((a, b) => b.length - a.length)
        .map(escapeRegex)
        .join("|");
      const re = new RegExp(`@(${alternatives})`, "gi");
      re.lastIndex = cursor;
      let match: RegExpExecArray | null;
      while ((match = re.exec(text)) !== null) {
        const start = match.index;
        const end = start + match[0].length;
        if (start > 0 && DISALLOWED_PRECEDING_CHAR_RE.test(text[start - 1]!)) {
          continue;
        }
        const tail = text.slice(end);
        if (!MENTION_BOUNDARY_AFTER_RE.test(tail)) {
          continue;
        }
        if (mode === "editor" && caret != null && caret >= start && caret <= end) {
          const nextCh = text[end];
          if (!(caret === end && nextCh !== undefined && /\s/.test(nextCh))) {
            continue;
          }
        }
        const matchedName = match[1]!;
        const isAll =
          matchedName === MENTION_ALL_NAME ||
          (!hasLiteralAll && matchedName.toLowerCase() === "all");
        candidateTokens.push({
          type: "mention",
          raw: match[0],
          name: isAll ? MENTION_ALL_NAME : matchedName,
          isAll,
          start,
          end
        });
      }
    }
  }

  // 按起点排序，同起点优先文件/附件芯片，避免交叉重叠
  candidateTokens.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    if (a.type !== b.type) return a.type === "file" ? -1 : 1;
    return b.end - a.end;
  });

  for (const tok of candidateTokens) {
    if (tok.start < cursor) continue;
    if (tok.start > cursor) {
      segments.push({
        type: "text",
        text: text.slice(cursor, tok.start),
        start: cursor,
        end: tok.start
      });
    }
    segments.push(tok);
    cursor = tok.end;
  }

  if (cursor < text.length) {
    segments.push({
      type: "text",
      text: text.slice(cursor),
      start: cursor,
      end: text.length
    });
  }

  applyFileNameDisambiguation(segments);
  return segments;
}

/**
 * 从输入框纯文本中同步移除指向指定附件路径的所有 `@<path>` 提及（含紧随的一枚分隔空格）。
 * 用于在用户删除上方待发送附件小卡片时，避免正文留下悬空引用。
 * @author ding.shichen
 */
export function removeAttachmentMentionFromText(
  text: string,
  attachmentPath: string
): { nextText: string; removedCount: number } {
  if (!text || !attachmentPath.trim()) {
    return { nextText: text, removedCount: 0 };
  }
  const normalizedTarget = normalizeMentionPath(attachmentPath);
  const ranges: Array<{ start: number; end: number }> = [];
  FILE_MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FILE_MENTION_RE.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (start > 0 && DISALLOWED_PRECEDING_CHAR_RE.test(text[start - 1]!)) {
      continue;
    }
    if (normalizeMentionPath(match[1]!) === normalizedTarget) {
      ranges.push({ start, end });
    }
  }
  if (ranges.length === 0) {
    return { nextText: text, removedCount: 0 };
  }
  let nextText = text;
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const range = ranges[i]!;
    nextText = removeInlineTokenRange(nextText, range.start, range.end).nextText;
  }
  return { nextText, removedCount: ranges.length };
}

/**
 * 移除文本中指定区间的内联 token，并自动清理紧随其后的一枚多余分隔空格。
 * @author ding.shichen
 */
export function removeInlineTokenRange(
  text: string,
  start: number,
  end: number
): { nextText: string; nextCaret: number } {
  const safeStart = Math.max(0, Math.min(start, text.length));
  const safeEnd = Math.max(safeStart, Math.min(end, text.length));
  let cutEnd = safeEnd;
  if (text[cutEnd] === " ") {
    cutEnd += 1;
  }
  const nextText = text.slice(0, safeStart) + text.slice(cutEnd);
  return { nextText, nextCaret: safeStart };
}

/**
 * 为 segments 生成稳定的结构签名，用于在普通连续打字时跳过不必要的 DOM 重建。
 */
export function computeSegmentsTokenSignature(segments: readonly InlineComposerSegment[]): string {
  const parts: string[] = [];
  for (const seg of segments) {
    if (seg.type === "text") continue;
    if (seg.type === "file") {
      parts.push(
        `f:${seg.start}:${seg.end}:${seg.raw}:${seg.name}:${seg.isDirectory ? 1 : 0}:${seg.isAttachment ? 1 : 0}:${seg.disambiguatedDir ?? ""}`
      );
    } else if (seg.type === "slash") {
      parts.push(`s:${seg.start}:${seg.end}:${seg.raw}:${seg.kind}:${seg.label}`);
    } else {
      parts.push(`m:${seg.start}:${seg.end}:${seg.raw}:${seg.isAll ? 1 : 0}`);
    }
  }
  return parts.join("|");
}
