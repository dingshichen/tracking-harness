import { UserError } from "./errors.js";

/**
 * 即时通讯消息词数统计与上限校验（中文采用 Intl.Segmenter 分词，对齐 dsh-superagent 100 词硬上限）。
 * @author ding.shichen
 */
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });

export const IM_WORDS = 100;
export const NOTE_WORDS = 30;

export function wordCount(text: string): number {
  let count = 0;
  for (const segment of segmenter.segment(text)) {
    if (segment.isWordLike) count += 1;
  }
  return count;
}

export function checkedImText(text: string, limit = IM_WORDS): string {
  const trimmed = text.trim();
  const count = wordCount(trimmed);
  if (count > limit) {
    throw new UserError("imTooLong", { count: String(count), limit: String(limit) });
  }
  return trimmed;
}

export function sanitizeShortName(raw: string | undefined, fallbackPrefix = "task"): string {
  const cleaned = (raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
  return cleaned || fallbackPrefix;
}
