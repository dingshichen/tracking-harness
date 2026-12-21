import { z } from "zod";
import type { HarnessEventEnvelope } from "./events.js";
import { SessionKindSchema } from "./models.js";
import {
  resolveConversationSortTimestamp,
  SessionStatusSchema,
  type SessionSummary
} from "./state-machine.js";

/**
 * 会话全文搜索过滤范围枚举 Schema。
 * @author ding.shichen
 */
export const SessionSearchScopeSchema = z.enum([
  "all",
  "title",
  "messages",
  "tools",
  "artifacts"
]);
/**
 * 会话全文搜索过滤范围类型。
 * @author ding.shichen
 */
export type SessionSearchScope = z.infer<typeof SessionSearchScopeSchema>;

/**
 * 会话全文搜索命中的内容来源类型枚举 Schema。
 * @author ding.shichen
 */
export const SessionSearchHitKindSchema = z.enum([
  "title",
  "user_message",
  "assistant_message",
  "tool_output",
  "artifact"
]);
/**
 * 会话全文搜索命中的内容来源类型。
 * @author ding.shichen
 */
export type SessionSearchHitKind = z.infer<typeof SessionSearchHitKindSchema>;

/**
 * `session.search` JSON-RPC 请求参数校验 Schema。
 * @author ding.shichen
 */
export const SessionSearchParamsSchema = z.object({
  query: z.string().trim().min(1).max(200),
  scope: SessionSearchScopeSchema.optional(),
  groupId: z.string().optional(),
  workspaceRoot: z.string().optional(),
  includeArchived: z.boolean().optional(),
  limit: z.number().int().positive().max(50).optional(),
  offset: z.number().int().nonnegative().optional()
});
/**
 * `session.search` JSON-RPC 请求参数类型。
 * @author ding.shichen
 */
export type SessionSearchParams = z.infer<typeof SessionSearchParamsSchema>;

/**
 * 文本高亮区间元组 `[start, end)`，对应 `snippet` 内的字符偏移。
 * @author ding.shichen
 */
export const SearchMatchRangeSchema = z.tuple([
  z.number().int().nonnegative(),
  z.number().int().positive()
]);
/**
 * 文本高亮区间元组类型。
 * @author ding.shichen
 */
export type SearchMatchRange = z.infer<typeof SearchMatchRangeSchema>;

/**
 * 单条会话内部的次级命中详情（用于同一会话同时命中消息与 Artifact 时展示与定位）。
 * @author ding.shichen
 */
export const SessionSearchSubHitSchema = z.object({
  hitKind: SessionSearchHitKindSchema,
  seq: z.number().int().nonnegative().optional(),
  messageId: z.string().optional(),
  artifactId: z.string().optional(),
  artifactTitle: z.string().optional(),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  snippet: z.string(),
  matchRanges: z.array(SearchMatchRangeSchema),
  matchedAt: z.string()
});
/**
 * 单条会话内部次级命中详情类型。
 * @author ding.shichen
 */
export type SessionSearchSubHit = z.infer<typeof SessionSearchSubHitSchema>;

/**
 * 按会话聚合的搜索结果条目数据结构 Schema。
 * @author ding.shichen
 */
export const SessionSearchResultItemSchema = z.object({
  sessionId: z.string(),
  sessionTitle: z.string(),
  sessionStatus: SessionStatusSchema,
  isPinned: z.boolean().optional(),
  isArchived: z.boolean().optional(),
  groupId: z.string().optional(),
  kind: SessionKindSchema.optional(),
  createdAt: z.string().optional(),
  lastUserMessageAt: z.string().optional(),
  updatedAt: z.string(),
  hitKind: SessionSearchHitKindSchema,
  seq: z.number().int().nonnegative().optional(),
  messageId: z.string().optional(),
  artifactId: z.string().optional(),
  artifactTitle: z.string().optional(),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  snippet: z.string(),
  matchRanges: z.array(SearchMatchRangeSchema),
  matchedAt: z.string(),
  matchCount: z.number().int().positive(),
  hits: z.array(SessionSearchSubHitSchema).optional()
});
/**
 * 按会话聚合的搜索结果条目类型。
 * @author ding.shichen
 */
export type SessionSearchResultItem = z.infer<typeof SessionSearchResultItemSchema>;

/**
 * `session.search` JSON-RPC 响应数据结构 Schema。
 * @author ding.shichen
 */
export const SessionSearchResponseSchema = z.object({
  query: z.string(),
  items: z.array(SessionSearchResultItemSchema),
  total: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
  hasMore: z.boolean()
});
/**
 * `session.search` JSON-RPC 响应类型。
 * @author ding.shichen
 */
export type SessionSearchResponse = z.infer<typeof SessionSearchResponseSchema>;

const CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/g;
const HAS_CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;
const SEGMENT_SPLIT_RE =
  /([\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]+|[a-zA-Z0-9]+)/g;

/**
 * 折叠连续空白字符为单空格并去除首尾空白，保持索引与展示文本一致。
 * @author ding.shichen
 */
export function normalizeSearchWhitespace(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/**
 * 将用户搜索词按空白拆分为非空查询词列表（去重且保留顺序）。
 * @author ding.shichen
 */
export function tokenizeSearchTerms(query: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of query.trim().split(/\s+/)) {
    const clean = part.trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(clean);
  }
  return out;
}

/**
 * 判断候选文本是否同时包含所有空白分隔的查询词（大小写不敏感）。
 * @author ding.shichen
 */
export function matchesSearchText(haystack: string, query: string): boolean {
  const terms = tokenizeSearchTerms(query);
  if (terms.length === 0) return false;
  const lower = haystack.toLowerCase();
  return terms.every((term) => lower.includes(term.toLowerCase()));
}

/**
 * 为 SQLite FTS5 `unicode61` 预处理索引文本：
 * 1. 对中日韩（CJK）字符逐字空格切分，使任意长度中文词组均可通过 FTS5 精确短语检索；
 * 2. 附加驼峰命名拆分后的子词，支持 `Modal` 命中 `SearchModal`。
 * @author ding.shichen
 */
export function prepareFtsIndexText(raw: string): string {
  const cleaned = normalizeSearchWhitespace(raw);
  if (!cleaned) return "";

  const spacedCjk = cleaned.replace(CJK_CHAR_RE, " $& ").replace(/\s+/g, " ").trim();

  const extraTokens: string[] = [];
  const asciiWords = cleaned.match(/[A-Za-z0-9]{3,}/g) ?? [];
  for (const word of asciiWords) {
    const split = word
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .trim();
    if (split !== word) {
      extraTokens.push(split);
    }
  }

  return extraTokens.length > 0 ? `${spacedCjk}\n${extraTokens.join(" ")}` : spacedCjk;
}

/**
 * 将用户检索词安全编译为 SQLite FTS5 `MATCH` 表达式；
 * 避免引号、操作符或保留关键字导致 FTS5 语法异常。若无可用词元则返回 `null`（交由子串回退处理）。
 * @author ding.shichen
 */
export function buildFtsMatchExpression(query: string): string | null {
  const terms = tokenizeSearchTerms(query);
  if (terms.length === 0) return null;

  const clauses: string[] = [];
  for (const term of terms) {
    const matches = term.match(SEGMENT_SPLIT_RE);
    if (!matches) continue;
    for (const seg of matches) {
      if (HAS_CJK_RE.test(seg)) {
        const chars = Array.from(seg);
        if (chars.length === 1) {
          clauses.push(`"${chars[0]}"`);
        } else {
          clauses.push(`"${chars.join(" ")}"`);
        }
      } else {
        const escaped = seg.replace(/"/g, "\"\"");
        clauses.push(`"${escaped}"*`);
      }
    }
  }

  return clauses.length > 0 ? clauses.join(" AND ") : null;
}

/**
 * 在展示文本中查找所有命中的高亮区间 `[start, end)`（不重叠、升序合并），
 * 仅返回字符索引供前端纯文本渲染 `<mark>`，杜绝 HTML 注入风险。
 * @author ding.shichen
 */
export function findHighlightRanges(text: string, query: string): SearchMatchRange[] {
  if (!text) return [];
  const trimmedQuery = query.trim();
  if (!trimmedQuery) return [];

  const needles = [trimmedQuery, ...tokenizeSearchTerms(trimmedQuery)]
    .map((n) => n.toLowerCase())
    .filter((n, idx, arr) => n.length > 0 && arr.indexOf(n) === idx)
    .sort((a, b) => b.length - a.length);

  const lower = text.toLowerCase();
  const rawRanges: SearchMatchRange[] = [];

  for (const needle of needles) {
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(needle, from);
      if (idx === -1) break;
      rawRanges.push([idx, idx + needle.length]);
      from = idx + needle.length;
    }
  }

  if (rawRanges.length === 0) return [];
  rawRanges.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : b[1] - a[1]));

  const merged: SearchMatchRange[] = [];
  for (const [start, end] of rawRanges) {
    const prev = merged[merged.length - 1];
    if (!prev) {
      merged.push([start, end]);
    } else if (start <= prev[1]) {
      prev[1] = Math.max(prev[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

/**
 * 围绕首个命中词裁剪上下文摘要窗口并计算精确的高亮字符区间。
 * @author ding.shichen
 */
export function buildSearchSnippet(
  rawText: string,
  query: string,
  maxLen = 160
): { snippet: string; matchRanges: SearchMatchRange[] } {
  const normalized = normalizeSearchWhitespace(rawText);
  if (!normalized) {
    return { snippet: "", matchRanges: [] };
  }
  if (normalized.length <= maxLen) {
    return {
      snippet: normalized,
      matchRanges: findHighlightRanges(normalized, query)
    };
  }

  const allRanges = findHighlightRanges(normalized, query);
  const anchor = allRanges[0]?.[0] ?? 0;
  const lead = Math.min(48, Math.floor(maxLen * 0.3));

  let start = Math.max(0, anchor - lead);
  let end = Math.min(normalized.length, start + maxLen);
  if (end - start < maxLen) {
    start = Math.max(0, end - maxLen);
  }

  // 若起点恰好落在空白附近且不越过命中锚点，向后对齐词首提升摘要可读性
  if (start > 0 && anchor - start > 6) {
    const nextSpace = normalized.indexOf(" ", start);
    if (nextSpace > start && nextSpace < anchor && nextSpace - start <= 14) {
      start = nextSpace + 1;
      end = Math.min(normalized.length, start + maxLen);
    }
  }

  const slice = normalized.slice(start, end).trim();
  const snippet = `${start > 0 ? "..." : ""}${slice}${end < normalized.length ? "..." : ""}`;
  return {
    snippet,
    matchRanges: findHighlightRanges(snippet, query)
  };
}

/** 单条待索引的会话检索文档记录（由持久化事件流或内存事件重建）。 */
export interface IndexedSessionDocRecord {
  sessionId: string;
  docKey: string;
  hitKind: SessionSearchHitKind;
  seq: number;
  messageId?: string;
  artifactId?: string;
  artifactTitle?: string;
  toolCallId?: string;
  toolName?: string;
  titleText: string;
  bodyText: string;
  matchedAt: string;
}

/** 带所属会话与可选相关性得分的搜索候选文档。 */
export interface SearchableSessionDoc extends IndexedSessionDocRecord {
  session: SessionSummary;
  ftsScore?: number;
}

const MAX_TOOL_BODY_CHARS = 64 * 1024;

/**
 * 裁剪工具输出索引文本上限，避免超大日志撑爆 SQLite FTS 索引。
 * @author ding.shichen
 */
export function capIndexedBodyText(raw: string, maxChars = MAX_TOOL_BODY_CHARS): string {
  if (raw.length <= maxChars) return raw;
  return raw.slice(0, maxChars);
}

/**
 * 判断检索命中来源是否符合请求的 `scope` 过滤范围。
 * @author ding.shichen
 */
export function hitKindMatchesScope(
  hitKind: SessionSearchHitKind,
  scope: SessionSearchScope = "all"
): boolean {
  switch (scope) {
    case "all":
      return true;
    case "title":
      return hitKind === "title";
    case "messages":
      return hitKind === "user_message" || hitKind === "assistant_message";
    case "tools":
      return hitKind === "tool_output";
    case "artifacts":
      return hitKind === "artifact";
  }
}

/**
 * 返回指定 `scope` 允许匹配的 `hitKind` 列表（用于 SQL `IN (...)` 过滤）。
 * @author ding.shichen
 */
export function getHitKindsForScope(scope: SessionSearchScope = "all"): SessionSearchHitKind[] {
  switch (scope) {
    case "title":
      return ["title"];
    case "messages":
      return ["user_message", "assistant_message"];
    case "tools":
      return ["tool_output"];
    case "artifacts":
      return ["artifact"];
    case "all":
    default:
      return ["title", "user_message", "assistant_message", "tool_output", "artifact"];
  }
}

/**
 * 将单个会话的摘要与有序事件流重建为标准化的检索文档集合，
 * 供 SQLite 启动回填与内存驱动检索兜底共用。
 * @author ding.shichen
 */
export function extractSearchDocsFromSessionEvents(
  session: SessionSummary,
  events: readonly HarnessEventEnvelope[]
): IndexedSessionDocRecord[] {
  const docs = new Map<string, IndexedSessionDocRecord>();
  const deltaAstMap = new Map<
    string,
    { text: string; reasoning: string; seq: number; matchedAt: string }
  >();
  const completedAstIds = new Set<string>();
  const toolMap = new Map<
    string,
    { toolName: string; argsText: string; outputChunks: string[]; resultText: string; seq: number; matchedAt: string }
  >();

  docs.set("title", {
    sessionId: session.id,
    docKey: "title",
    hitKind: "title",
    seq: 0,
    titleText: session.title,
    bodyText: "",
    matchedAt: session.updatedAt || session.createdAt
  });

  for (const env of events) {
    const ev = env.event;
    switch (ev.type) {
      case "message.user": {
        const attachmentNames = ev.attachments?.map((a) => a.name).filter(Boolean).join(" ") ?? "";
        const bodyText = [ev.content, attachmentNames].filter(Boolean).join("\n");
        docs.set(`user:${ev.messageId}`, {
          sessionId: session.id,
          docKey: `user:${ev.messageId}`,
          hitKind: "user_message",
          seq: env.seq,
          messageId: ev.messageId,
          titleText: "",
          bodyText,
          matchedAt: env.timestamp
        });
        break;
      }
      case "token.delta": {
        const cur = deltaAstMap.get(ev.messageId) ?? {
          text: "",
          reasoning: "",
          seq: env.seq,
          matchedAt: env.timestamp
        };
        cur.text += ev.delta;
        cur.seq = env.seq;
        cur.matchedAt = env.timestamp;
        deltaAstMap.set(ev.messageId, cur);
        break;
      }
      case "reasoning.delta": {
        const cur = deltaAstMap.get(ev.messageId) ?? {
          text: "",
          reasoning: "",
          seq: env.seq,
          matchedAt: env.timestamp
        };
        cur.reasoning += ev.delta;
        cur.seq = env.seq;
        cur.matchedAt = env.timestamp;
        deltaAstMap.set(ev.messageId, cur);
        break;
      }
      case "message.completed": {
        completedAstIds.add(ev.messageId);
        const bodyText = [ev.content, ev.reasoning].filter(Boolean).join("\n");
        docs.set(`assistant:${ev.messageId}`, {
          sessionId: session.id,
          docKey: `assistant:${ev.messageId}`,
          hitKind: "assistant_message",
          seq: env.seq,
          messageId: ev.messageId,
          titleText: "",
          bodyText,
          matchedAt: env.timestamp
        });
        break;
      }
      case "tool.started": {
        const argsText =
          ev.args && Object.keys(ev.args).length > 0 ? JSON.stringify(ev.args) : "";
        toolMap.set(ev.toolCallId, {
          toolName: ev.toolName,
          argsText,
          outputChunks: [],
          resultText: "",
          seq: env.seq,
          matchedAt: env.timestamp
        });
        break;
      }
      case "tool.updated": {
        const cur = toolMap.get(ev.toolCallId) ?? {
          toolName: ev.toolName ?? "tool",
          argsText: "",
          outputChunks: [],
          resultText: "",
          seq: env.seq,
          matchedAt: env.timestamp
        };
        if (ev.toolName) cur.toolName = ev.toolName;
        if (ev.args && Object.keys(ev.args).length > 0) {
          cur.argsText = JSON.stringify(ev.args);
        }
        cur.seq = env.seq;
        cur.matchedAt = env.timestamp;
        toolMap.set(ev.toolCallId, cur);
        break;
      }
      case "tool.output": {
        const cur = toolMap.get(ev.toolCallId) ?? {
          toolName: "tool",
          argsText: "",
          outputChunks: [],
          resultText: "",
          seq: env.seq,
          matchedAt: env.timestamp
        };
        if (ev.chunk) {
          cur.outputChunks.push(ev.chunk);
        }
        cur.seq = env.seq;
        cur.matchedAt = env.timestamp;
        toolMap.set(ev.toolCallId, cur);
        break;
      }
      case "tool.completed": {
        const cur = toolMap.get(ev.toolCallId) ?? {
          toolName: ev.toolName,
          argsText: "",
          outputChunks: [],
          resultText: "",
          seq: env.seq,
          matchedAt: env.timestamp
        };
        cur.toolName = ev.toolName || cur.toolName;
        if (ev.args && Object.keys(ev.args).length > 0) {
          cur.argsText = JSON.stringify(ev.args);
        }
        cur.resultText = ev.result ?? "";
        cur.seq = env.seq;
        cur.matchedAt = env.timestamp;
        toolMap.set(ev.toolCallId, cur);
        break;
      }
      case "artifact.emitted": {
        if (ev.artifact.deliveryRole === "intermediate") {
          break;
        }
        const titleText = [ev.artifact.title, ev.artifact.filePath].filter(Boolean).join(" ");
        docs.set(`artifact:${ev.artifact.artifactId}`, {
          sessionId: session.id,
          docKey: `artifact:${ev.artifact.artifactId}`,
          hitKind: "artifact",
          seq: env.seq,
          artifactId: ev.artifact.artifactId,
          artifactTitle: ev.artifact.title,
          titleText,
          bodyText: ev.artifact.content,
          matchedAt: ev.artifact.createdAt || env.timestamp
        });
        break;
      }
    }
  }

  for (const [messageId, delta] of deltaAstMap.entries()) {
    if (completedAstIds.has(messageId)) continue;
    const bodyText = [delta.text, delta.reasoning].filter(Boolean).join("\n");
    if (!bodyText.trim()) continue;
    docs.set(`assistant:${messageId}`, {
      sessionId: session.id,
      docKey: `assistant:${messageId}`,
      hitKind: "assistant_message",
      seq: delta.seq,
      messageId,
      titleText: "",
      bodyText,
      matchedAt: delta.matchedAt
    });
  }

  for (const [toolCallId, tool] of toolMap.entries()) {
    const outputJoined = tool.outputChunks.join("");
    const bodyParts = [tool.argsText];
    if (tool.resultText) {
      bodyParts.push(tool.resultText);
    } else if (outputJoined) {
      bodyParts.push(outputJoined);
    }
    const bodyText = capIndexedBodyText(bodyParts.filter(Boolean).join("\n"));
    docs.set(`tool:${toolCallId}`, {
      sessionId: session.id,
      docKey: `tool:${toolCallId}`,
      hitKind: "tool_output",
      seq: tool.seq,
      toolCallId,
      toolName: tool.toolName,
      titleText: tool.toolName,
      bodyText,
      matchedAt: tool.matchedAt
    });
  }

  return Array.from(docs.values());
}

const HIT_KIND_PRIORITY_BONUS: Record<SessionSearchHitKind, number> = {
  artifact: 6,
  assistant_message: 5,
  user_message: 4,
  tool_output: 3,
  title: 2
};

/**
 * 过滤、评分、生成上下文摘要并按会话聚合分页，输出标准 `SessionSearchResponse`。
 * @author ding.shichen
 */
export function aggregateSessionSearchHits(
  candidates: readonly SearchableSessionDoc[],
  params: SessionSearchParams
): SessionSearchResponse {
  const query = params.query.trim();
  const scope: SessionSearchScope = params.scope ?? "all";
  const includeArchived = params.includeArchived ?? true;
  const limit = params.limit ?? 20;
  const offset = params.offset ?? 0;

  if (!query) {
    return { query: "", items: [], total: 0, limit, offset, hasMore: false };
  }

  const queryLower = query.toLowerCase();

  type RankedHit = {
    session: SessionSummary;
    subHit: SessionSearchSubHit;
    score: number;
    seq: number;
  };

  const grouped = new Map<string, { session: SessionSummary; hits: RankedHit[] }>();

  for (const doc of candidates) {
    const s = doc.session;
    if (!includeArchived && s.isArchived) continue;
    if (params.groupId !== undefined && s.groupId !== params.groupId) continue;
    if (params.workspaceRoot && s.workspaceRoot !== params.workspaceRoot) continue;
    if (!hitKindMatchesScope(doc.hitKind, scope)) continue;

    const combined = `${doc.titleText}\n${doc.bodyText}`;
    if (!matchesSearchText(combined, query)) continue;

    let displaySource = doc.bodyText;
    if (doc.hitKind === "title") {
      displaySource = doc.titleText;
    } else if (doc.hitKind === "artifact") {
      displaySource = matchesSearchText(doc.bodyText, query)
        ? doc.bodyText
        : [doc.artifactTitle ?? doc.titleText, doc.bodyText].filter(Boolean).join(" — ");
    } else if (doc.hitKind === "tool_output") {
      displaySource = matchesSearchText(doc.bodyText, query)
        ? doc.bodyText
        : [doc.toolName ?? doc.titleText, doc.bodyText].filter(Boolean).join(": ");
    }

    const { snippet, matchRanges } = buildSearchSnippet(displaySource, query);

    let score = HIT_KIND_PRIORITY_BONUS[doc.hitKind];
    if (typeof doc.ftsScore === "number" && Number.isFinite(doc.ftsScore)) {
      // SQLite FTS5 bm25() 越小（越负）代表相关度越高
      score += Math.max(0, -doc.ftsScore) * 4;
    }
    if (doc.titleText.toLowerCase().includes(queryLower)) {
      score += 8;
    }
    if (doc.bodyText.toLowerCase().includes(queryLower)) {
      score += 4;
    }

    const subHit: SessionSearchSubHit = {
      hitKind: doc.hitKind,
      seq: doc.seq,
      ...(doc.messageId ? { messageId: doc.messageId } : {}),
      ...(doc.artifactId ? { artifactId: doc.artifactId } : {}),
      ...(doc.artifactTitle ? { artifactTitle: doc.artifactTitle } : {}),
      ...(doc.toolCallId ? { toolCallId: doc.toolCallId } : {}),
      ...(doc.toolName ? { toolName: doc.toolName } : {}),
      snippet,
      matchRanges,
      matchedAt: doc.matchedAt
    };

    const bucket = grouped.get(s.id) ?? { session: s, hits: [] };
    bucket.hits.push({ session: s, subHit, score, seq: doc.seq });
    grouped.set(s.id, bucket);
  }

  const rankedSessions = Array.from(grouped.values()).map(({ session, hits }) => {
    hits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.seq - a.seq;
    });

    const primary = hits[0]!.subHit;
    const sessionScore = hits[0]!.score + Math.min(hits.length - 1, 5) * 0.5;
    const item: SessionSearchResultItem = {
      sessionId: session.id,
      sessionTitle: session.title,
      sessionStatus: session.status,
      isPinned: Boolean(session.isPinned),
      isArchived: Boolean(session.isArchived),
      ...(session.groupId ? { groupId: session.groupId } : {}),
      ...(session.kind ? { kind: session.kind } : {}),
      ...(session.createdAt ? { createdAt: session.createdAt } : {}),
      ...(session.lastUserMessageAt ? { lastUserMessageAt: session.lastUserMessageAt } : {}),
      updatedAt: session.updatedAt,
      hitKind: primary.hitKind,
      seq: primary.seq,
      ...(primary.messageId ? { messageId: primary.messageId } : {}),
      ...(primary.artifactId ? { artifactId: primary.artifactId } : {}),
      ...(primary.artifactTitle ? { artifactTitle: primary.artifactTitle } : {}),
      ...(primary.toolCallId ? { toolCallId: primary.toolCallId } : {}),
      ...(primary.toolName ? { toolName: primary.toolName } : {}),
      snippet: primary.snippet,
      matchRanges: primary.matchRanges,
      matchedAt: primary.matchedAt,
      matchCount: hits.length,
      hits: hits.slice(0, 3).map((h) => h.subHit)
    };
    return { item, sessionScore, session };
  });

  rankedSessions.sort((a, b) => {
    if (b.sessionScore !== a.sessionScore) return b.sessionScore - a.sessionScore;
    if (Boolean(b.session.isPinned) !== Boolean(a.session.isPinned)) {
      return b.session.isPinned ? 1 : -1;
    }
    return (
      resolveConversationSortTimestamp(b.session) - resolveConversationSortTimestamp(a.session)
    );
  });

  const total = rankedSessions.length;
  const items = rankedSessions.slice(offset, offset + limit).map((entry) => entry.item);
  return {
    query,
    items,
    total,
    limit,
    offset,
    hasMore: offset + items.length < total
  };
}

