/**
 * 标准 Unified Diff 解析器与并排视图（Split）行对齐工具。
 * 过滤 Index / === / --- / +++ / diff --git 等补丁元数据头，精确追踪变更前后的真实文件行号。
 *
 * @author ding.shichen
 */

export interface ParsedDiffLine {
  kind: "context" | "add" | "del";
  oldLine: number | null;
  newLine: number | null;
  content: string;
  raw: string;
  noNewlineAtEof?: boolean;
}

export interface ParsedDiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  context: string;
  lines: ParsedDiffLine[];
}

export interface ParsedUnifiedDiff {
  hunks: ParsedDiffHunk[];
  notice?: string;
}

export interface SplitDiffRow {
  left: ParsedDiffLine | null;
  right: ParsedDiffLine | null;
}

export interface DiffCommentTarget {
  line: number;
  side: "before" | "after";
}

/**
 * 解析代码行的批注目标（行号与变更前后侧）：
 * - 并排视图左侧严格绑定 `oldLine` + `"before"`；
 * - 并排视图右侧严格绑定 `newLine` + `"after"`；
 * - 内联视图删除行绑定 `oldLine` + `"before"`，其余绑定 `newLine` + `"after"`。
 *
 * @author ding.shichen
 */
export function resolveDiffCommentTarget(
  line: ParsedDiffLine,
  viewSide?: "left" | "right"
): DiffCommentTarget | null {
  if (viewSide === "left") {
    return line.oldLine !== null ? { line: line.oldLine, side: "before" } : null;
  }
  if (viewSide === "right") {
    return line.newLine !== null ? { line: line.newLine, side: "after" } : null;
  }
  if (line.kind === "del") {
    return line.oldLine !== null ? { line: line.oldLine, side: "before" } : null;
  }
  return line.newLine !== null ? { line: line.newLine, side: "after" } : null;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;

function isPatchMetadataLine(line: string): boolean {
  return (
    line.startsWith("Index: ") ||
    /^={4,}$/.test(line) ||
    line.startsWith("diff --git ") ||
    line.startsWith("index ") ||
    line.startsWith("new file mode ") ||
    line.startsWith("deleted file mode ") ||
    line.startsWith("old mode ") ||
    line.startsWith("new mode ") ||
    line.startsWith("similarity index ") ||
    line.startsWith("dissimilarity index ") ||
    line.startsWith("rename from ") ||
    line.startsWith("rename to ") ||
    line.startsWith("copy from ") ||
    line.startsWith("copy to ") ||
    line.startsWith("--- ") ||
    line === "---" ||
    line.startsWith("+++ ") ||
    line === "+++"
  );
}

/**
 * 解析标准 Unified Diff 文本为结构化 hunk 列表，分离文件元数据与代码行号。
 */
export function parseUnifiedDiff(patch: string): ParsedUnifiedDiff {
  if (!patch || !patch.trim()) {
    return { hunks: [] };
  }

  const normalized = patch.replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const hunks: ParsedDiffHunk[] = [];
  let currentHunk: ParsedDiffHunk | null = null;
  let oldCursor = 0;
  let newCursor = 0;
  let oldRem = 0;
  let newRem = 0;
  let notice: string | undefined;

  for (const line of rawLines) {
    const hunkMatch = line.match(HUNK_HEADER_RE);
    if (hunkMatch) {
      const oldStart = Number.parseInt(hunkMatch[1]!, 10);
      const oldCount = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3]!, 10);
      const newCount = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      const context = (hunkMatch[5] ?? "").trim();

      currentHunk = {
        header: line,
        oldStart,
        oldCount,
        newStart,
        newCount,
        context,
        lines: []
      };
      hunks.push(currentHunk);
      oldCursor = oldStart;
      newCursor = newStart;
      oldRem = oldCount;
      newRem = newCount;
      continue;
    }

    if (!currentHunk) {
      if (/^Binary files .* differ$/i.test(line) || /^GIT binary patch$/i.test(line)) {
        notice = line;
      }
      continue;
    }

    if (line.startsWith("\\")) {
      if (currentHunk.lines.length > 0) {
        currentHunk.lines[currentHunk.lines.length - 1]!.noNewlineAtEof = true;
      }
      continue;
    }

    if (oldRem <= 0 && newRem <= 0) {
      if (isPatchMetadataLine(line) || line === "") {
        currentHunk = null;
        continue;
      }
      currentHunk = null;
      continue;
    }

    if (line.startsWith("+")) {
      currentHunk.lines.push({
        kind: "add",
        oldLine: null,
        newLine: newCursor,
        content: line.slice(1),
        raw: line
      });
      newCursor += 1;
      newRem = Math.max(0, newRem - 1);
    } else if (line.startsWith("-")) {
      currentHunk.lines.push({
        kind: "del",
        oldLine: oldCursor,
        newLine: null,
        content: line.slice(1),
        raw: line
      });
      oldCursor += 1;
      oldRem = Math.max(0, oldRem - 1);
    } else if (line.startsWith(" ")) {
      currentHunk.lines.push({
        kind: "context",
        oldLine: oldCursor,
        newLine: newCursor,
        content: line.slice(1),
        raw: line
      });
      oldCursor += 1;
      newCursor += 1;
      oldRem = Math.max(0, oldRem - 1);
      newRem = Math.max(0, newRem - 1);
    } else if (line === "" && oldRem > 0 && newRem > 0) {
      // 兼容部分补丁生成器裁剪空白上下文行前导空格的情况
      currentHunk.lines.push({
        kind: "context",
        oldLine: oldCursor,
        newLine: newCursor,
        content: "",
        raw: " "
      });
      oldCursor += 1;
      newCursor += 1;
      oldRem -= 1;
      newRem -= 1;
    } else if (line !== "") {
      currentHunk.lines.push({
        kind: "context",
        oldLine: oldCursor,
        newLine: newCursor,
        content: line,
        raw: line
      });
      oldCursor += 1;
      newCursor += 1;
      oldRem = Math.max(0, oldRem - 1);
      newRem = Math.max(0, newRem - 1);
    }
  }

  // 兜底：当上游仅给出无 @@ 头的极简 +/- 文本时，过滤文件头后按单 hunk 展示真实行号
  if (hunks.length === 0 && !notice) {
    const contentLines = rawLines.filter((line) => line !== "" && !isPatchMetadataLine(line));
    if (contentLines.length > 0) {
      let fallbackOld = 1;
      let fallbackNew = 1;
      const lines: ParsedDiffLine[] = [];
      for (const line of contentLines) {
        if (line.startsWith("\\")) {
          if (lines.length > 0) {
            lines[lines.length - 1]!.noNewlineAtEof = true;
          }
          continue;
        }
        if (line.startsWith("+")) {
          lines.push({
            kind: "add",
            oldLine: null,
            newLine: fallbackNew,
            content: line.slice(1),
            raw: line
          });
          fallbackNew += 1;
        } else if (line.startsWith("-")) {
          lines.push({
            kind: "del",
            oldLine: fallbackOld,
            newLine: null,
            content: line.slice(1),
            raw: line
          });
          fallbackOld += 1;
        } else {
          lines.push({
            kind: "context",
            oldLine: fallbackOld,
            newLine: fallbackNew,
            content: line.startsWith(" ") ? line.slice(1) : line,
            raw: line
          });
          fallbackOld += 1;
          fallbackNew += 1;
        }
      }
      if (lines.length > 0) {
        const oldCount = Math.max(0, fallbackOld - 1);
        const newCount = Math.max(0, fallbackNew - 1);
        hunks.push({
          header: `@@ -${oldCount > 0 ? 1 : 0},${oldCount} +${newCount > 0 ? 1 : 0},${newCount} @@`,
          oldStart: oldCount > 0 ? 1 : 0,
          oldCount,
          newStart: newCount > 0 ? 1 : 0,
          newCount,
          context: "",
          lines
        });
      }
    }
  }

  return notice ? { hunks, notice } : { hunks };
}

/**
 * 将单个 hunk 内的连续删改行对齐配对，生成并排（Split）视图渲染行。
 */
export function buildSplitRows(lines: ParsedDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let idx = 0;

  while (idx < lines.length) {
    const current = lines[idx]!;
    if (current.kind === "context") {
      rows.push({ left: current, right: current });
      idx += 1;
      continue;
    }

    const dels: ParsedDiffLine[] = [];
    while (idx < lines.length && lines[idx]!.kind === "del") {
      dels.push(lines[idx]!);
      idx += 1;
    }

    const adds: ParsedDiffLine[] = [];
    while (idx < lines.length && lines[idx]!.kind === "add") {
      adds.push(lines[idx]!);
      idx += 1;
    }

    const pairCount = Math.max(dels.length, adds.length);
    for (let k = 0; k < pairCount; k += 1) {
      rows.push({
        left: dels[k] ?? null,
        right: adds[k] ?? null
      });
    }
  }

  return rows;
}
