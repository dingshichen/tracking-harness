/**
 * Skills discovery, YAML frontmatter parsing, and safe file reading helpers.
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  normalizeSkillMarkdownText,
  parseSkillFrontmatterAllowedTools,
  type AssetScope,
  type FileEntryInfo,
  type SkillSummary
} from "@tracking-harness/protocol";

export interface ParsedSkillFrontmatter {
  name?: string;
  description?: string;
  allowedTools?: string[];
}

export interface ResolveSkillDirsOptions {
  workspaceRoot: string;
  homeDir?: string;
  extraDirs?: string[];
  extraDirsScope?: AssetScope;
}

export interface ScopedSkillDirectory {
  dir: string;
  scope: AssetScope;
}

function unquoteYamlScalar(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * 归一化 SKILL.md 文本：剥离 UTF-8 BOM 并统一将 CRLF / CR 换行转换为 LF。
 *
 * @author ding.shichen
 */
export function normalizeSkillText(content: string): string {
  return normalizeSkillMarkdownText(content);
}

function normalizeDisplayName(raw?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = unquoteYamlScalar(raw).replace(/\s+/g, " ").trim();
  return cleaned || undefined;
}

/**
 * 解析 SKILL.md 的 YAML Frontmatter，兼容单行与 `>` / `>-` / `|` / `|-` 多行折叠/字面块标量。
 *
 * @author ding.shichen
 */
export function parseSkillFrontmatter(content: string): ParsedSkillFrontmatter {
  const normalized = normalizeSkillText(content);
  const fmMatch = normalized.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
  if (!fmMatch) {
    const descMatch = normalized.match(/description:\s*(.+)/i);
    const nameMatch = normalized.match(/^name:\s*(.+)$/im);
    const fallbackName = normalizeDisplayName(nameMatch?.[1]);
    const fallbackDesc = descMatch?.[1] ? unquoteYamlScalar(descMatch[1]) : undefined;
    return {
      ...(fallbackName ? { name: fallbackName } : {}),
      ...(fallbackDesc ? { description: fallbackDesc } : {})
    };
  }

  const frontmatterBody = fmMatch[1] ?? "";
  const lines = frontmatterBody.split("\n");
  const result: ParsedSkillFrontmatter = {};

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const keyMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!keyMatch) continue;

    const key = (keyMatch[1] ?? "").toLowerCase();
    const rawValue = (keyMatch[2] ?? "").trim();
    if (key !== "name" && key !== "description") continue;

    const blockMatch = rawValue.match(/^([>|])([+-]?\d*|\d*[+-]?)$/);
    if (blockMatch) {
      const style = blockMatch[1];
      const blockLines: string[] = [];
      let baseIndent: number | null = null;
      let j = i + 1;

      for (; j < lines.length; j++) {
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
        blockLines.push(sub.slice(baseIndent));
      }

      i = j - 1;

      while (blockLines.length > 0 && blockLines[blockLines.length - 1] === "") {
        blockLines.pop();
      }

      let parsedValue: string;
      if (style === ">") {
        const paragraphs: string[] = [];
        let current: string[] = [];
        for (const bl of blockLines) {
          if (bl.trim() === "") {
            if (current.length > 0) {
              paragraphs.push(current.join(" "));
              current = [];
            }
          } else {
            current.push(bl.trim());
          }
        }
        if (current.length > 0) {
          paragraphs.push(current.join(" "));
        }
        parsedValue = paragraphs.join("\n").trim();
      } else {
        parsedValue = blockLines.join("\n").trim();
      }

      if (key === "name") {
        const cleanName = parsedValue.replace(/\s+/g, " ").trim();
        if (cleanName) {
          result.name = cleanName;
        }
      } else if (parsedValue) {
        result.description = parsedValue;
      }
    } else if (rawValue) {
      if (key === "name") {
        const cleanName = normalizeDisplayName(rawValue);
        if (cleanName) {
          result.name = cleanName;
        }
      } else {
        const scalar = unquoteYamlScalar(rawValue);
        if (scalar) {
          result.description = scalar;
        }
      }
    }
  }

  if (!result.description) {
    const fallbackDesc = normalized.match(/description:\s*(.+)/i);
    if (fallbackDesc?.[1]) {
      result.description = unquoteYamlScalar(fallbackDesc[1]);
    }
  }

  const allowedTools = parseSkillFrontmatterAllowedTools(normalized);
  if (allowedTools && allowedTools.length > 0) {
    result.allowedTools = allowedTools;
  }

  return result;
}

/**
 * 按优先级生成带作用域标记的技能搜索目录列表：工作区项目目录优先于用户全局目录，`.tracking-harness/skills` 优先于 `.agents/skills`。
 *
 * @author ding.shichen
 */
export function resolveScopedSkillDirectories(options: ResolveSkillDirsOptions): ScopedSkillDirectory[] {
  const homeDir = options.homeDir ?? os.homedir();
  const extraScope: AssetScope = options.extraDirsScope ?? "global";
  const candidates: ScopedSkillDirectory[] = [
    { dir: path.join(options.workspaceRoot, ".tracking-harness", "skills"), scope: "project" },
    { dir: path.join(options.workspaceRoot, ".agents", "skills"), scope: "project" },
    ...(options.extraDirs ?? []).map((dir) => ({ dir, scope: extraScope })),
    { dir: path.join(homeDir, ".tracking-harness", "skills"), scope: "global" },
    { dir: path.join(homeDir, ".agents", "skills"), scope: "global" }
  ];

  const seen = new Set<string>();
  const resolved: ScopedSkillDirectory[] = [];
  for (const item of candidates) {
    const abs = path.resolve(item.dir);
    if (seen.has(abs)) continue;
    seen.add(abs);
    resolved.push({ dir: abs, scope: item.scope });
  }
  return resolved;
}

/**
 * 按优先级生成技能搜索目录列表：工作区目录优先于全局/用户目录，`.tracking-harness/skills` 优先于 `.agents/skills`。
 *
 * @author ding.shichen
 */
export function resolveSkillDirectories(options: ResolveSkillDirsOptions): string[] {
  return resolveScopedSkillDirectories(options).map((item) => item.dir);
}

async function isSkillDirectoryEntry(baseDir: string, entryName: string, isDir: boolean, isSymlink: boolean): Promise<boolean> {
  if (isDir) return true;
  if (!isSymlink) return false;
  const stat = await fs.stat(path.join(baseDir, entryName)).catch(() => null);
  return stat?.isDirectory() ?? false;
}

function normalizeScopedDirs(dirs: ReadonlyArray<string | ScopedSkillDirectory>): ScopedSkillDirectory[] {
  return dirs.map((entry) =>
    typeof entry === "string" ? { dir: entry, scope: "project" } : entry
  );
}

/**
 * 从按优先级排列的目录中收集可用技能（按技能目录名去重，保留首个命中目录及对应作用域）。
 *
 * @author ding.shichen
 */
export async function collectSkillsFromDirectories(
  dirs: ReadonlyArray<string | ScopedSkillDirectory>,
  defaultDescription = "Local workspace skill"
): Promise<SkillSummary[]> {
  const skills: SkillSummary[] = [];
  const seenIds = new Set<string>();

  for (const { dir: baseDir, scope } of normalizeScopedDirs(dirs)) {
    const entries = await fs.readdir(baseDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (seenIds.has(entry.name)) continue;
      const validDir = await isSkillDirectoryEntry(
        baseDir,
        entry.name,
        entry.isDirectory(),
        entry.isSymbolicLink()
      );
      if (!validDir) continue;

      const skillMd = path.join(baseDir, entry.name, "SKILL.md");
      const content = await fs.readFile(skillMd, "utf8").catch(() => null);
      if (!content) continue;

      const meta = parseSkillFrontmatter(content);
      const displayName = meta.name?.replace(/\s+/g, " ").trim() || entry.name;
      seenIds.add(entry.name);
      skills.push({
        id: entry.name,
        name: displayName,
        description: meta.description || defaultDescription,
        path: `/skills/${entry.name}/SKILL.md`,
        scope,
        enabled: true,
        tokensEstimate: Math.ceil(content.length / 4),
        ...(meta.allowedTools && meta.allowedTools.length > 0
          ? { allowedTools: meta.allowedTools }
          : {})
      });
    }
  }

  return skills;
}

function isPathInsideRoot(rootPath: string, candidatePath: string): boolean {
  const rel = path.relative(rootPath, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function parseSkillVirtualSubpath(
  relativePath: string
): { skillId: string; subSegments: string[] } | null {
  if (!relativePath || relativePath.includes("\0") || relativePath.includes("\\")) {
    return null;
  }
  const trimmed = relativePath.replace(/^\/+/, "");
  const withoutPrefix = trimmed.startsWith("skills/") ? trimmed.slice("skills/".length) : trimmed;
  const segments = withoutPrefix.split("/").filter(Boolean);
  if (segments.length < 1 || segments.some((seg) => seg === "." || seg === "..")) {
    return null;
  }
  const [skillId, ...subSegments] = segments;
  if (!skillId) {
    return null;
  }
  return { skillId, subSegments };
}

async function resolveFirstSkillRoot(
  dirs: ReadonlyArray<string | ScopedSkillDirectory>,
  skillId: string
): Promise<{ skillRoot: string; realSkillRoot: string } | null> {
  for (const { dir: baseDir } of normalizeScopedDirs(dirs)) {
    const skillRoot = path.join(baseDir, skillId);
    const hasSkillMd = await fs.stat(path.join(skillRoot, "SKILL.md")).catch(() => null);
    if (!hasSkillMd?.isFile()) {
      continue;
    }

    const realBaseDir = await fs.realpath(baseDir).catch(() => null);
    const realSkillRoot = await fs.realpath(skillRoot).catch(() => null);
    if (!realBaseDir || !realSkillRoot) {
      return null;
    }
    return { skillRoot, realSkillRoot };
  }
  return null;
}

/**
 * 安全列举虚拟技能路径 `/skills/<skillId>/...` 下的直接子目录与文件条目，拒绝路径穿越与符号链接逃逸。
 *
 * @author ding.shichen
 */
export async function listSkillEntriesFromDirectories(
  dirs: ReadonlyArray<string | ScopedSkillDirectory>,
  relativePath: string
): Promise<FileEntryInfo[] | null> {
  const parsed = parseSkillVirtualSubpath(relativePath);
  if (!parsed) {
    return null;
  }
  const { skillId, subSegments } = parsed;
  const resolvedRoot = await resolveFirstSkillRoot(dirs, skillId);
  if (!resolvedRoot) {
    return null;
  }
  const { skillRoot, realSkillRoot } = resolvedRoot;

  const targetDir = path.resolve(skillRoot, ...subSegments);
  if (!isPathInsideRoot(skillRoot, targetDir)) {
    return null;
  }
  const realTargetDir = await fs.realpath(targetDir).catch(() => null);
  if (!realTargetDir || !isPathInsideRoot(realSkillRoot, realTargetDir)) {
    return null;
  }
  const targetStat = await fs.stat(realTargetDir).catch(() => null);
  if (!targetStat?.isDirectory()) {
    return null;
  }

  const dirEntries = await fs.readdir(realTargetDir, { withFileTypes: true }).catch(() => null);
  if (!dirEntries) {
    return null;
  }

  const baseVirtualPrefix =
    subSegments.length > 0 ? `/${skillId}/${subSegments.join("/")}` : `/${skillId}`;
  const results: FileEntryInfo[] = [];

  for (const entry of dirEntries) {
    const candidateChild = path.join(realTargetDir, entry.name);
    const realChild = await fs.realpath(candidateChild).catch(() => null);
    if (!realChild || !isPathInsideRoot(realSkillRoot, realChild)) {
      continue;
    }
    const childStat = await fs.stat(realChild).catch(() => null);
    if (!childStat) {
      continue;
    }
    const isDir = childStat.isDirectory();
    if (!isDir && !childStat.isFile()) {
      continue;
    }
    results.push({
      path: `${baseVirtualPrefix}/${entry.name}${isDir ? "/" : ""}`,
      name: entry.name,
      isDir,
      size: isDir ? 0 : childStat.size,
      modifiedAt: childStat.mtime.toISOString()
    });
  }

  results.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return results;
}

/**
 * 安全读取虚拟路径 `/skills/<skillId>/...` 对应的真实文件内容，防路径穿越，并遵循技能覆盖优先级。
 *
 * @author ding.shichen
 */
export async function readSkillFileFromDirectories(
  dirs: ReadonlyArray<string | ScopedSkillDirectory>,
  relativePath: string
): Promise<string | null> {
  const parsed = parseSkillVirtualSubpath(relativePath);
  if (!parsed || parsed.subSegments.length === 0) {
    return null;
  }
  const { skillId, subSegments } = parsed;
  const resolvedRoot = await resolveFirstSkillRoot(dirs, skillId);
  if (!resolvedRoot) {
    return null;
  }
  const { skillRoot, realSkillRoot } = resolvedRoot;

  const targetPath = path.resolve(skillRoot, ...subSegments);
  if (!isPathInsideRoot(skillRoot, targetPath)) {
    return null;
  }

  const realTarget = await fs.realpath(targetPath).catch(() => null);
  if (!realTarget || !isPathInsideRoot(realSkillRoot, realTarget)) {
    return null;
  }

  const targetStat = await fs.stat(realTarget).catch(() => null);
  if (!targetStat?.isFile()) {
    return null;
  }

  const content = await fs.readFile(realTarget, "utf8").catch(() => null);
  return content === null ? null : normalizeSkillText(content);
}
