import { performStrictStringReplacement, type ReadTextWindowResult } from "@tracking-harness/protocol";

interface LineRange { start: number; end: number }
interface FileReadRecord {
  revision: string;
  ranges: LineRange[];
  totalLines?: number;
}

type TextSnapshot = { content: string; revision: string };

/** 按文件版本累积实际返回的完整行，不能用旧版本的行号授权新版本。 */
export class FileReadStateTracker {
  private readonly records = new Map<string, FileReadRecord>();
  private readonly writes = new Map<string, Promise<unknown>>();

  recordWindow(filePath: string, window: ReadTextWindowResult): void {
    if (!window.revision) return;
    const prior = this.records.get(filePath);
    const sameVersion = prior?.revision === window.revision ? prior : undefined;
    const ranges = [...(sameVersion?.ranges ?? [])];
    const end = window.endLine - Number(window.incompleteLastLine === true);
    if (end >= window.startLine) ranges.push({ start: window.startLine, end });
    const merged: LineRange[] = [];
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
      const last = merged.at(-1);
      if (last && range.start <= last.end + 1) last.end = Math.max(last.end, range.end);
      else merged.push({ ...range });
    }
    this.records.set(filePath, {
      revision: window.revision,
      ranges: merged,
      totalLines: window.totalLines ?? sameVersion?.totalLines ?? (!window.partial ? window.endLine : undefined)
    });
  }

  recordFull(filePath: string, revision: string, content: string): void {
    const totalLines = content === "" ? 0 : content.split("\n").length;
    this.records.set(filePath, { revision, totalLines, ranges: totalLines ? [{ start: 1, end: totalLines }] : [] });
  }

  prepareOverwrite(filePath: string): (snapshot: TextSnapshot | null) => string | undefined {
    // 覆盖只基于提交调用时已掌握的版本，不自动接受排队期间其他 ToolCall 的变更。
    const record = this.records.get(filePath);
    return (snapshot) => {
      if (this.records.get(filePath)?.revision !== record?.revision) {
        return changed(filePath);
      }
      if (record && record.revision !== snapshot?.revision) return changed(filePath);
      if (snapshot && (!record || !hasReadWholeFile(record))) {
        return `Error: Read all of '${filePath}' with read_file before overwriting, or use edit_file for a partial change.`;
      }
    };
  }

  prepareEdit(filePath: string, snapshot: TextSnapshot | null, oldText: string, newText: string, replaceAll: boolean):
    { error: string } | { updated: string; occurrences: number; onCommit: (revision: string) => void } {
    const record = this.records.get(filePath);
    if (!record) return { error: `Error: You must read '${filePath}' with read_file before editing it.` };
    if (!snapshot || record.revision !== snapshot.revision) return { error: changed(filePath) };

    const { content } = snapshot;
    // read_file 以 LF 展示行；精确匹配时恢复 CRLF 文件的行尾。
    if (!content.includes(oldText) && oldText.includes("\n") && !oldText.includes("\r") && content.includes("\r\n")) {
      oldText = oldText.replaceAll("\n", "\r\n");
    }
    if (/\r\n/.test(content) && !/(?<!\r)\n/.test(content)) {
      newText = newText.replace(/(?<!\r)\n/g, "\r\n");
    }

    const full = hasReadWholeFile(record);
    const deltas = record.ranges.map(() => 0);
    const newlineDelta = (newText.match(/\n/g)?.length ?? 0) - (oldText.match(/\n/g)?.length ?? 0);
    let scanned = 0;
    let line = 1;
    const advanceTo = (offset: number) => {
      while (scanned < offset) {
        if (content.charCodeAt(scanned) === 10) line += 1;
        scanned += 1;
      }
      return line;
    };
    const replacement = performStrictStringReplacement(content, oldText, newText, replaceAll, filePath,
      full ? undefined : (offset) => {
        const start = advanceTo(offset);
        const end = advanceTo(offset + oldText.length);
        const range = record.ranges.findIndex((r) => r.start <= start && end <= r.end);
        if (range < 0) {
          return `Error: The target text in '${filePath}' is outside the line ranges you read. Call read_file with offset=${start - 1} and limit=${end - start + 1}.`;
        }
        deltas[range]! += newlineDelta;
      }
    );
    if ("error" in replacement) return replacement;
    return {
      ...replacement,
      onCommit: (revision: string) => {
        if (full) {
          this.recordFull(filePath, revision, replacement.updated);
          return;
        }
        let shift = 0;
        const ranges = record.ranges.map((range, i) => {
          const start = range.start + shift;
          shift += deltas[i]!;
          return { start, end: range.end + shift };
        });
        this.records.set(filePath, {
          revision, ranges, totalLines: record.totalLines === undefined ? undefined : record.totalLines + shift
        });
      }
    };
  }

  // 虚拟后端没有共享文件驱动；同会话内先完成一次读改写，再开始下一次。
  async queueWrite<T>(filePath: string, mutate: () => Promise<T>): Promise<T> {
    const pending = (this.writes.get(filePath) ?? Promise.resolve()).catch(() => {}).then(mutate);
    this.writes.set(filePath, pending);
    try {
      return await pending;
    } finally {
      if (this.writes.get(filePath) === pending) this.writes.delete(filePath);
    }
  }
}

function hasReadWholeFile(record: FileReadRecord): boolean {
  return record.totalLines === 0 || (record.totalLines !== undefined && record.ranges[0]?.start === 1 &&
    record.ranges[0].end >= record.totalLines);
}

function changed(filePath: string): string {
  return `Error: '${filePath}' changed on disk. Call read_file again before retrying.`;
}
