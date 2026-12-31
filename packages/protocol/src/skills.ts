import { normalizeToolRulePatternList } from "./models.js";

/**
 * 技能目录导入限制常量（前后端与沙箱驱动共享单一事实来源）。
 * @author ding.shichen
 */
export const MAX_SKILL_IMPORT_FILES = 500;
export const MAX_SKILL_IMPORT_SINGLE_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_SKILL_IMPORT_TOTAL_BYTES = 50 * 1024 * 1024;

/**
 * 保留给工作台内置动作的斜杠命令名集合（不作为技能 ID 匹配）。
 * @author ding.shichen
 */
export const BUILTIN_SLASH_COMMAND_NAMES: ReadonlySet<string> = new Set([
  "new",
  "compact",
  "side",
  "mode",
  "routines",
  "auto",
  "manual",
  "accept_edits",
  "plan",
  "bypass_permissions"
]);

/**
 * 归一化 SKILL.md 文本：剥离 UTF-8 BOM 并统一将 CRLF / CR 换行转换为 LF。
 * @author ding.shichen
 */
export function normalizeSkillMarkdownText(content: string): string {
  return content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

/**
 * 剥离 YAML 标量末尾在引号之外的 `#` 行内注释并修剪空白。
 * @author ding.shichen
 */
function stripYamlInlineComment(raw: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === "'") {
      if (ch === "'") {
        if (raw[i + 1] === "'") {
          i += 1;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

/**
 * 检查字符串是否被一对完整的首尾引号包裹且中间未提前闭合。
 */
function unwrapWholeQuotedScalar(trimmed: string): string | null {
  if (trimmed.length < 2) return null;
  const quote = trimmed[0];
  if (quote !== '"' && quote !== "'") return null;

  for (let i = 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote === '"') {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') {
        return i === trimmed.length - 1 ? trimmed.slice(1, -1) : null;
      }
    } else if (ch === "'") {
      if (trimmed[i + 1] === "'") {
        i += 1;
        continue;
      }
      return i === trimmed.length - 1 ? trimmed.slice(1, -1) : null;
    }
  }
  return null;
}

/**
 * 解析单个或逗号/空格分隔的 `allowed-tools` 标量文本为去重保序的工具名列表。
 * 兼容整串引号包裹（如 `"read_file, grep"`）、多引号项、混排逗号/空格与 YAML 空值（`null` / `~`）。
 * @author ding.shichen
 */
export function parseSkillAllowedToolsScalar(rawValue: string): string[] {
  const cleaned = stripYamlInlineComment(rawValue);
  if (!cleaned || /^(?:null|~)$/i.test(cleaned)) {
    return [];
  }

  const wholeUnquoted = unwrapWholeQuotedScalar(cleaned);
  const source = wholeUnquoted !== null ? wholeUnquoted.trim() : cleaned;
  if (!source) {
    return [];
  }

  const tokens: string[] = [];
  let i = 0;
  while (i < source.length) {
    while (i < source.length && (source[i] === "," || /\s/.test(source[i]!))) {
      i += 1;
    }
    if (i >= source.length) break;

    const ch = source[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let buf = "";
      while (i < source.length) {
        const cur = source[i]!;
        if (quote === '"') {
          if (cur === "\\" && i + 1 < source.length) {
            buf += source[i + 1]!;
            i += 2;
            continue;
          }
          if (cur === '"') {
            i += 1;
            break;
          }
          buf += cur;
          i += 1;
        } else {
          if (cur === "'" && source[i + 1] === "'") {
            buf += "'";
            i += 2;
            continue;
          }
          if (cur === "'") {
            i += 1;
            break;
          }
          buf += cur;
          i += 1;
        }
      }
      const trimmedToken = buf.trim();
      if (trimmedToken) {
        tokens.push(trimmedToken);
      }
      continue;
    }

    const start = i;
    while (i < source.length && source[i] !== "," && !/\s/.test(source[i]!)) {
      i += 1;
    }
    const rawToken = source.slice(start, i).trim();
    if (rawToken && !/^(?:null|~)$/i.test(rawToken)) {
      tokens.push(rawToken);
    }
  }

  return normalizeToolRulePatternList(tokens);
}

/**
 * 解析 SKILL.md 顶部 YAML Frontmatter 中的 `allowed-tools` 字段。
 * 兼容 YAML 块列表（`- item`）、内联数组（`[a, b]`）、块标量（`>` / `|`）以及逗号/空格分隔字符串；
 * 仅解析文件开头的 frontmatter，未声明或结果为空时返回 `undefined`。
 * @author ding.shichen
 */
export function parseSkillFrontmatterAllowedTools(content: string): string[] | undefined {
  const normalized = normalizeSkillMarkdownText(content);
  const fmMatch = normalized.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
  if (!fmMatch) {
    return undefined;
  }

  const lines = (fmMatch[1] ?? "").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const keyMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!keyMatch) continue;

    const key = (keyMatch[1] ?? "").toLowerCase();
    if (key !== "allowed-tools") continue;

    const rawAfterColon = keyMatch[2] ?? "";
    const rawValue = stripYamlInlineComment(rawAfterColon);

    // 1. YAML 折叠/字面块标量（> / >- / | / |-）
    const blockMatch = rawValue.match(/^([>|])([+-]?\d*|\d*[+-]?)$/);
    if (blockMatch) {
      const blockLines: string[] = [];
      let baseIndent: number | null = null;
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        const sub = lines[j] ?? "";
        if (sub.trim() === "") {
          blockLines.push("");
          continue;
        }
        const indentMatch = sub.match(/^(\s+)/);
        if (!indentMatch) {
          break;
        }
        const indent = (indentMatch[1] ?? "").length;
        if (baseIndent === null) {
          baseIndent = indent;
        }
        if (indent < baseIndent) {
          break;
        }
        blockLines.push(sub.slice(baseIndent).trim());
      }
      const parsed = parseSkillAllowedToolsScalar(blockLines.filter(Boolean).join(" "));
      return parsed.length > 0 ? parsed : undefined;
    }

    // 2. YAML 内联数组（支持单行与跨行 [ ... ]）
    if (rawValue.startsWith("[")) {
      const flowParts: string[] = [rawValue];
      let j = i;
      let combined = rawValue;
      while (!combined.includes("]") && j + 1 < lines.length) {
        j += 1;
        flowParts.push(stripYamlInlineComment(lines[j] ?? ""));
        combined = flowParts.join(" ");
      }
      const closeIdx = combined.indexOf("]");
      const inner = closeIdx >= 0 ? combined.slice(1, closeIdx) : combined.slice(1);
      const parsed = parseSkillAllowedToolsScalar(inner);
      return parsed.length > 0 ? parsed : undefined;
    }

    // 3. 单行标量字符串（逗号或空格分隔）
    if (rawValue) {
      const parsed = parseSkillAllowedToolsScalar(rawValue);
      return parsed.length > 0 ? parsed : undefined;
    }

    // 4. YAML 块列表（`- tool`）
    const listItems: string[] = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const sub = lines[j] ?? "";
      if (/^\s*(?:#.*)?$/.test(sub)) {
        continue;
      }
      const itemMatch = sub.match(/^\s*-\s*(.*)$/);
      if (!itemMatch) {
        break;
      }
      const parsedItem = parseSkillAllowedToolsScalar(itemMatch[1] ?? "");
      listItems.push(...parsedItem);
    }
    const normalizedList = normalizeToolRulePatternList(listItems);
    return normalizedList.length > 0 ? normalizedList : undefined;
  }

  return undefined;
}

/**
 * 从用户消息开头提取潜在的 `/<skillId>` 显式技能调用 token（排除内置斜杠命令与 `/path/to/file` 路径）。
 * @author ding.shichen
 */
export function extractLeadingSlashSkillToken(content: string): string | null {
  const trimmed = content.trimStart();
  const match = trimmed.match(/^\/([^\s/]+)(?=\s|$)/);
  if (!match?.[1]) {
    return null;
  }
  const token = match[1].trim();
  if (!token || BUILTIN_SLASH_COMMAND_NAMES.has(token.toLowerCase())) {
    return null;
  }
  return token;
}
