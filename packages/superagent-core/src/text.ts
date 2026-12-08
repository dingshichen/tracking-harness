import { UserError } from "./errors.js";

/**
 * 即时通讯消息词数统计与上限校验（中文采用 Intl.Segmenter 分词，对齐 dsh-superagent 100 词硬上限）。
 * @author ding.shichen
 */
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });

/** 即时消息正文的词数硬上限。 */
export const IM_WORDS = 100;
/** 工单备注的词数上限。 */
export const NOTE_WORDS = 30;

/** 按词统计正文。中文走分词器，空白不计为词。 */
export function wordCount(text: string): number {
  let count = 0;
  for (const segment of segmenter.segment(text)) {
    if (segment.isWordLike) count += 1;
  }
  return count;
}

/** 裁剪首尾空白并校验词数，超限抛出 imTooLong。 */
export function checkedImText(text: string, limit = IM_WORDS): string {
  const trimmed = text.trim();
  const count = wordCount(trimmed);
  if (count > limit) {
    throw new UserError("imTooLong", { count: String(count), limit: String(limit) });
  }
  return trimmed;
}

/** 把短名规范为小写连字符形式，截断到 32 字符；空结果回退到 fallbackPrefix。 */
export function sanitizeShortName(raw: string | undefined, fallbackPrefix = "task"): string {
  const cleaned = (raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
  return cleaned || fallbackPrefix;
}
