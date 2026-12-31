/**
 * Skills discovery, YAML frontmatter parsing, and safe file reading helpers.
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  MAX_SKILL_IMPORT_FILES,
  MAX_SKILL_IMPORT_SINGLE_FILE_BYTES,
  MAX_SKILL_IMPORT_TOTAL_BYTES,
  normalizeSkillMarkdownText,
  parseSkillFrontmatterAllowedTools,
  type AssetScope,
  type FileEntryInfo,
  type ResolvedSkillFile,
  type ResolvedSkillRoot,
  type SkillSummary,
  type WriteSkillFileInput
} from "@tracking-harness/protocol";
import { isPathSameOrInside } from "./storage-stats.js";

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
    const realBaseDir = await fs.realpath(baseDir).catch(() => null);
    if (!realBaseDir) continue;
    const entries = (await fs.readdir(baseDir, { withFileTypes: true }).catch(() => [])).sort(
      (a, b) => a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      if (seenIds.has(entry.name)) continue;
      const validDir = await isSkillDirectoryEntry(
        baseDir,
        entry.name,
        entry.isDirectory(),
        entry.isSymbolicLink()
      );
      if (!validDir) continue;

      const candidateRoot = path.join(baseDir, entry.name);
      const realSkillRoot = await fs.realpath(candidateRoot).catch(() => null);
      if (
        !realSkillRoot ||
        realSkillRoot === realBaseDir ||
        !isPathInsideRoot(realBaseDir, realSkillRoot)
      ) {
        continue;
      }

      const skillMd = path.join(realSkillRoot, "SKILL.md");
      const realSkillMd = await fs.realpath(skillMd).catch(() => null);
      if (
        !realSkillMd ||
        !isPathInsideRoot(realSkillRoot, realSkillMd) ||
        !isPathInsideRoot(realBaseDir, realSkillMd)
      ) {
        continue;
      }
      const skillMdStat = await fs.stat(realSkillMd).catch(() => null);
      if (!skillMdStat?.isFile()) continue;

      const content = await fs.readFile(realSkillMd, "utf8").catch(() => null);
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
): Promise<{ skillRoot: string; realSkillRoot: string; scope: AssetScope } | null> {
  for (const { dir: baseDir, scope } of normalizeScopedDirs(dirs)) {
    const realBaseDir = await fs.realpath(baseDir).catch(() => null);
    if (!realBaseDir) {
      continue;
    }

    const skillRoot = path.join(baseDir, skillId);
    const realSkillRoot = await fs.realpath(skillRoot).catch(() => null);
    if (
      !realSkillRoot ||
      realSkillRoot === realBaseDir ||
      !isPathInsideRoot(realBaseDir, realSkillRoot)
    ) {
      continue;
    }

    const skillMdPath = path.join(realSkillRoot, "SKILL.md");
    const realSkillMd = await fs.realpath(skillMdPath).catch(() => null);
    if (
      !realSkillMd ||
      !isPathInsideRoot(realSkillRoot, realSkillMd) ||
      !isPathInsideRoot(realBaseDir, realSkillMd)
    ) {
      continue;
    }
    const hasSkillMd = await fs.stat(realSkillMd).catch(() => null);
    if (!hasSkillMd?.isFile()) {
      continue;
    }

    return { skillRoot, realSkillRoot, scope };
  }
  return null;
}

/**
 * 按目录优先级列出全部生效技能的物理根目录（同目录名仅保留最高优先级命中），供运行时安全识别混用路径。
 *
 * @author ding.shichen
 */
export async function listResolvedSkillRootsFromDirectories(
  dirs: ReadonlyArray<string | ScopedSkillDirectory>
): Promise<ResolvedSkillRoot[]> {
  const roots: ResolvedSkillRoot[] = [];
  const seenIds = new Set<string>();

  for (const { dir: baseDir, scope } of normalizeScopedDirs(dirs)) {
    const realBaseDir = await fs.realpath(baseDir).catch(() => null);
    if (!realBaseDir) continue;
    const entries = (await fs.readdir(baseDir, { withFileTypes: true }).catch(() => [])).sort(
      (a, b) => a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      if (seenIds.has(entry.name)) continue;
      const validDir = await isSkillDirectoryEntry(
        baseDir,
        entry.name,
        entry.isDirectory(),
        entry.isSymbolicLink()
      );
      if (!validDir) continue;

      const candidateRoot = path.resolve(baseDir, entry.name);
      const realSkillRoot = await fs.realpath(candidateRoot).catch(() => null);
      if (
        !realSkillRoot ||
        realSkillRoot === realBaseDir ||
        !isPathInsideRoot(realBaseDir, realSkillRoot)
      ) {
        continue;
      }

      const skillMd = path.join(realSkillRoot, "SKILL.md");
      const realSkillMd = await fs.realpath(skillMd).catch(() => null);
      if (
        !realSkillMd ||
        !isPathInsideRoot(realSkillRoot, realSkillMd) ||
        !isPathInsideRoot(realBaseDir, realSkillMd)
      ) {
        continue;
      }
      const skillMdStat = await fs.stat(realSkillMd).catch(() => null);
      if (!skillMdStat?.isFile()) continue;

      seenIds.add(entry.name);
      roots.push({
        skillId: entry.name,
        scope,
        skillRootAbs: candidateRoot,
        realSkillRootAbs: realSkillRoot
      });
    }
  }

  return roots;
}

function normalizeSkillIdInput(rawSkillId: string): string | null {
  const trimmed = rawSkillId.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\\")) {
    return null;
  }
  const stripped = trimmed.replace(/^\/+/, "").replace(/\/+$/, "");
  const withoutPrefix = stripped.startsWith("skills/")
    ? stripped.slice("skills/".length)
    : stripped;
  if (
    !withoutPrefix ||
    withoutPrefix.includes("/") ||
    withoutPrefix === "." ||
    withoutPrefix === ".."
  ) {
    return null;
  }
  return withoutPrefix;
}

function parseRelativePathInsideSkill(skillId: string, rawRelativePath: string): string[] | null {
  const trimmed = rawRelativePath.trim();
  if (
    !trimmed ||
    trimmed.includes("\0") ||
    trimmed.includes("\\") ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    return null;
  }
  const withoutLeading = trimmed.replace(/^\/+/, "");
  let sub = withoutLeading;
  if (sub.startsWith("skills/")) {
    const afterSkills = sub.slice("skills/".length);
    const parts = afterSkills.split("/").filter(Boolean);
    if (parts[0] !== skillId || parts.length < 2) {
      return null;
    }
    sub = parts.slice(1).join("/");
  }
  const segments = sub.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === "." || seg === "..")) {
    return null;
  }
  return segments;
}

/**
 * 按技能标识与相对路径安全解析生效技能内的真实文件路径，严格保留同名覆盖优先级并防止符号链接逃逸。
 *
 * @author ding.shichen
 */
export async function resolveSkillFilePathFromDirectories(
  dirs: ReadonlyArray<string | ScopedSkillDirectory>,
  skillId: string,
  relativePath: string
): Promise<ResolvedSkillFile | null> {
  const cleanSkillId = normalizeSkillIdInput(skillId);
  if (!cleanSkillId) {
    return null;
  }
  const subSegments = parseRelativePathInsideSkill(cleanSkillId, relativePath);
  if (!subSegments) {
    return null;
  }

  const resolvedRoot = await resolveFirstSkillRoot(dirs, cleanSkillId);
  if (!resolvedRoot) {
    return null;
  }
  const { skillRoot, realSkillRoot, scope } = resolvedRoot;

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

  const relPosix = subSegments.join("/");
  return {
    skillId: cleanSkillId,
    scope,
    skillRootAbs: path.resolve(skillRoot),
    realSkillRootAbs: realSkillRoot,
    fileAbs: realTarget,
    relativePath: relPosix,
    virtualPath: `/skills/${cleanSkillId}/${relPosix}`
  };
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

const SKILL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_IMPORT_FILES = MAX_SKILL_IMPORT_FILES;
const MAX_IMPORT_SINGLE_FILE_BYTES = MAX_SKILL_IMPORT_SINGLE_FILE_BYTES;
const MAX_IMPORT_TOTAL_BYTES = MAX_SKILL_IMPORT_TOTAL_BYTES;
const INVALID_WIN_CHAR_RE = /[<>:"|?*\x00-\x1F]/;

/**
 * 校验并规范化技能目录标识（禁止路径分隔符、控制字符、空白与路径穿越）。
 *
 * @author ding.shichen
 */
export function validateSkillId(rawId: string): string {
  const trimmed = rawId.trim();
  if (!trimmed) {
    throw new Error("技能标识不能为空。");
  }
  if (
    trimmed.includes("\0") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed === "." ||
    trimmed.endsWith(".") ||
    INVALID_WIN_CHAR_RE.test(trimmed) ||
    !SKILL_ID_PATTERN.test(trimmed)
  ) {
    throw new Error("技能标识包含非法字符或路径穿越，仅允许字母、数字、点、下划线与连字符。");
  }
  return trimmed;
}

/**
 * 校验技能导入条目的相对路径（仅允许正斜杠分段的相对路径，严禁 `..`、盘符或绝对路径）。
 *
 * @author ding.shichen
 */
export function validateImportRelativePath(rawPath: string): string[] {
  if (
    !rawPath ||
    rawPath.includes("\0") ||
    rawPath.includes("\\") ||
    rawPath.startsWith("/") ||
    /^[A-Za-z]:/.test(rawPath)
  ) {
    throw new Error("导入文件路径包含非法字符或路径穿越，已拒绝。");
  }
  const segments = rawPath.split("/");
  if (
    segments.length === 0 ||
    segments.some(
      (seg) =>
        !seg ||
        seg === "." ||
        seg === ".." ||
        seg.endsWith(".") ||
        INVALID_WIN_CHAR_RE.test(seg)
    )
  ) {
    throw new Error("导入文件路径包含非法字符或路径穿越，已拒绝。");
  }
  return segments;
}

async function assertSafeWritableDir(
  allowedRoot: string,
  targetDir: string
): Promise<{ realRoot: string; realTargetDir: string }> {
  await fs.mkdir(allowedRoot, { recursive: true });
  const realRoot = await fs.realpath(allowedRoot);
  const rel = path.relative(allowedRoot, targetDir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("目标技能目录超出允许边界，已拒绝。");
  }

  let cursor = allowedRoot;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    const existing = await fs.lstat(cursor).catch(() => null);
    if (existing) {
      const realCursor = await fs.realpath(cursor);
      if (!isPathSameOrInside(realRoot, realCursor)) {
        throw new Error("目标技能目录存在符号链接越权逃逸，已拒绝。");
      }
    }
  }

  await fs.mkdir(targetDir, { recursive: true });
  const realTargetDir = await fs.realpath(targetDir);
  if (!isPathSameOrInside(realRoot, realTargetDir)) {
    throw new Error("目标技能目录超出允许边界，已拒绝。");
  }
  return { realRoot, realTargetDir };
}

async function assertSafeWritableTargetFile(realSkillRoot: string, targetFile: string): Promise<void> {
  const existing = await fs.lstat(targetFile).catch(() => null);
  if (!existing) {
    return;
  }
  if (existing.isSymbolicLink()) {
    const realTarget = await fs.realpath(targetFile).catch(() => null);
    if (!realTarget || !isPathSameOrInside(realSkillRoot, realTarget)) {
      throw new Error("目标技能文件存在非法符号链接越权，已拒绝。");
    }
  }
  const targetStat = await fs.stat(targetFile).catch(() => null);
  if (targetStat?.isDirectory()) {
    throw new Error("目标路径为目录而非文件，无法写入。");
  }
}

async function findExistingSkillDir(
  dirs: ReadonlyArray<ScopedSkillDirectory>,
  skillId: string
): Promise<string | null> {
  for (const { dir: baseDir } of dirs) {
    const skillMd = path.join(baseDir, skillId, "SKILL.md");
    const st = await fs.stat(skillMd).catch(() => null);
    if (st?.isFile()) {
      return baseDir;
    }
  }
  return null;
}

/**
 * 在约定作用域的技能根目录中安全创建、编辑或导入技能，防路径穿越与符号链接逃逸。
 *
 * @author ding.shichen
 */
export async function writeSkillToScopedDirectories(
  dirs: ReadonlyArray<string | ScopedSkillDirectory>,
  input: WriteSkillFileInput,
  defaultDescription = "Local workspace skill"
): Promise<SkillSummary> {
  const skillId = validateSkillId(input.id);
  const scope: AssetScope = input.scope === "global" ? "global" : "project";
  const scopedDirs = normalizeScopedDirs(dirs).filter((item) => item.scope === scope);
  if (scopedDirs.length === 0) {
    throw new Error("当前运行时未配置该作用域的可写技能目录。");
  }

  const existingBaseDir = await findExistingSkillDir(scopedDirs, skillId);
  let targetSkillMdPath = "";
  let savedSkillMdContent = "";

  if (Array.isArray(input.files)) {
    if (input.files.length === 0) {
      throw new Error("导入的技能目录不能为空。");
    }
    if (input.files.length > MAX_IMPORT_FILES) {
      throw new Error(`导入文件数量超过上限（最多 ${MAX_IMPORT_FILES} 个）。`);
    }

    const deduped = new Map<
      string,
      { segments: string[]; encoding: "utf8" | "base64"; content: string; decodedBuffer?: Buffer }
    >();
    let totalBytes = 0;

    for (const entry of input.files) {
      const segments = validateImportRelativePath(entry.relativePath);
      const key = segments.join("/");
      const rawContent = typeof entry.content === "string" ? entry.content : "";
      const encoding = entry.encoding === "base64" ? "base64" : "utf8";
      const decodedBuffer = encoding === "base64" ? Buffer.from(rawContent, "base64") : undefined;
      const fileBytes = decodedBuffer ? decodedBuffer.byteLength : Buffer.byteLength(rawContent, "utf8");
      if (fileBytes > MAX_IMPORT_SINGLE_FILE_BYTES) {
        throw new Error(`导入文件「${key}」超过单文件大小上限（50 MB）。`);
      }
      totalBytes += fileBytes;
      if (totalBytes > MAX_IMPORT_TOTAL_BYTES) {
        throw new Error("导入技能目录总大小超过上限（50 MB）。");
      }
      deduped.set(key, { segments, encoding, content: rawContent, decodedBuffer });
    }

    const skillManifest = deduped.get("SKILL.md");
    if (!skillManifest) {
      throw new Error("导入的技能目录缺少顶层 SKILL.md 文件。");
    }
    const manifestRawText =
      skillManifest.encoding === "base64" && skillManifest.decodedBuffer
        ? skillManifest.decodedBuffer.toString("utf8")
        : skillManifest.content;
    const normalizedManifest = normalizeSkillText(manifestRawText);
    if (!normalizedManifest.trim()) {
      throw new Error("SKILL.md 内容不能为空。");
    }

    if (existingBaseDir && !input.overwrite) {
      throw new Error(`当前作用域已存在技能「${skillId}」，请更换标识或启用覆盖导入。`);
    }

    const targetBaseDir = existingBaseDir ?? scopedDirs[0]!.dir;
    const skillRoot = path.join(targetBaseDir, skillId);

    // 1. 批内路径冲突预检：禁止同一批次中某路径既作为文件又作为另一文件的父目录
    for (const item of deduped.values()) {
      for (let i = 1; i < item.segments.length; i += 1) {
        const parentKey = item.segments.slice(0, i).join("/");
        if (deduped.has(parentKey)) {
          throw new Error("目标路径为目录而非文件，无法写入。");
        }
      }
    }

    // 2. 磁盘无副作用预检：在修改任何现有文件或创建目录前，校验所有目标路径与已有目录/文件及符号链接的合法性
    const relSkillRoot = path.relative(targetBaseDir, skillRoot);
    if (relSkillRoot.startsWith("..") || path.isAbsolute(relSkillRoot)) {
      throw new Error("目标技能目录超出允许边界，已拒绝。");
    }
    const existingBaseStat = await fs.lstat(targetBaseDir).catch(() => null);
    const existingSkillRootStat = existingBaseStat
      ? await fs.lstat(skillRoot).catch(() => null)
      : null;
    if (existingBaseStat && existingSkillRootStat) {
      const realBaseRoot = await fs.realpath(targetBaseDir);
      const realExistingSkillRoot = await fs.realpath(skillRoot).catch(() => null);
      if (!realExistingSkillRoot || !isPathSameOrInside(realBaseRoot, realExistingSkillRoot)) {
        throw new Error("目标技能目录存在符号链接越权逃逸，已拒绝。");
      }
      const resolvedSkillRootStat = await fs.stat(skillRoot).catch(() => null);
      if (!resolvedSkillRootStat?.isDirectory()) {
        throw new Error("目标技能路径为文件而非目录，无法写入。");
      }

      for (const item of deduped.values()) {
        const parentSegments = item.segments.slice(0, -1);
        let cursor = skillRoot;
        for (const seg of parentSegments) {
          cursor = path.join(cursor, seg);
          const cursorLstat = await fs.lstat(cursor).catch(() => null);
          if (!cursorLstat) {
            break;
          }
          const realCursor = await fs.realpath(cursor).catch(() => null);
          if (!realCursor || !isPathSameOrInside(realExistingSkillRoot, realCursor)) {
            throw new Error("目标技能目录存在符号链接越权逃逸，已拒绝。");
          }
          const cursorStat = await fs.stat(cursor).catch(() => null);
          if (!cursorStat?.isDirectory()) {
            throw new Error("父级路径已存在同名文件，无法创建目录。");
          }
        }
        const targetFile = path.join(skillRoot, ...item.segments);
        await assertSafeWritableTargetFile(realExistingSkillRoot, targetFile);
      }
    }

    // 3. 带备份与失败回滚的提交写入，确保任一步失败后原技能目录保持完整一致
    const skillRootExisted = Boolean(existingSkillRootStat);
    const fileBackups = new Map<string, Buffer>();
    const createdFiles: string[] = [];
    const createdDirs: string[] = [];
    const { realTargetDir: realSkillRoot } = await assertSafeWritableDir(targetBaseDir, skillRoot);

    try {
      for (const [relKey, item] of deduped.entries()) {
        const parentSegments = item.segments.slice(0, -1);
        if (parentSegments.length > 0) {
          let cursor = skillRoot;
          for (const seg of parentSegments) {
            cursor = path.join(cursor, seg);
            const exists = await fs.lstat(cursor).catch(() => null);
            if (!exists) {
              createdDirs.push(cursor);
            }
          }
          const parentDir = path.join(skillRoot, ...parentSegments);
          await assertSafeWritableDir(skillRoot, parentDir);
        }
        const targetFile = path.join(skillRoot, ...item.segments);
        await assertSafeWritableTargetFile(realSkillRoot, targetFile);
        const existingTarget = await fs.lstat(targetFile).catch(() => null);
        if (existingTarget) {
          if (!fileBackups.has(targetFile)) {
            fileBackups.set(targetFile, await fs.readFile(targetFile));
          }
        } else {
          createdFiles.push(targetFile);
        }
        if (relKey === "SKILL.md") {
          await fs.writeFile(targetFile, normalizedManifest, "utf8");
          targetSkillMdPath = targetFile;
          savedSkillMdContent = normalizedManifest;
        } else if (item.encoding === "base64" && item.decodedBuffer) {
          await fs.writeFile(targetFile, item.decodedBuffer);
        } else {
          await fs.writeFile(targetFile, item.content, "utf8");
        }
      }
    } catch (err) {
      for (const [backupPath, originalBytes] of fileBackups.entries()) {
        await fs.writeFile(backupPath, originalBytes).catch(() => {});
      }
      for (const newFile of createdFiles) {
        await fs.unlink(newFile).catch(() => {});
      }
      for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
        await fs.rmdir(createdDirs[i]!).catch(() => {});
      }
      if (!skillRootExisted) {
        await fs.rm(skillRoot, { recursive: true, force: true }).catch(() => {});
      }
      throw err;
    }
  } else {
    if (typeof input.content !== "string") {
      throw new Error("SKILL.md 内容不能为空。");
    }
    const normalizedContent = normalizeSkillText(input.content);
    if (!normalizedContent.trim()) {
      throw new Error("SKILL.md 内容不能为空。");
    }

    const mode = input.mode ?? (existingBaseDir ? "edit" : "create");
    if (mode === "create" && existingBaseDir) {
      throw new Error(`当前作用域已存在技能「${skillId}」，请直接编辑或更换技能标识。`);
    }
    if (mode === "edit" && !existingBaseDir) {
      throw new Error(`当前作用域未找到可编辑的技能「${skillId}」。`);
    }

    const targetBaseDir = existingBaseDir ?? scopedDirs[0]!.dir;
    const skillRoot = path.join(targetBaseDir, skillId);
    const { realTargetDir: realSkillRoot } = await assertSafeWritableDir(targetBaseDir, skillRoot);
    targetSkillMdPath = path.join(skillRoot, "SKILL.md");
    await assertSafeWritableTargetFile(realSkillRoot, targetSkillMdPath);
    await fs.writeFile(targetSkillMdPath, normalizedContent, "utf8");
    savedSkillMdContent = normalizedContent;
  }

  const finalText = targetSkillMdPath
    ? normalizeSkillText(await fs.readFile(targetSkillMdPath, "utf8"))
    : savedSkillMdContent;
  const meta = parseSkillFrontmatter(finalText);
  return {
    id: skillId,
    name: skillId,
    description: meta.description || defaultDescription,
    path: `/skills/${skillId}/SKILL.md`,
    scope,
    enabled: true,
    tokensEstimate: Math.ceil(finalText.length / 4),
    ...(meta.allowedTools && meta.allowedTools.length > 0
      ? { allowedTools: meta.allowedTools }
      : {})
  };
}

/**
 * 在可写技能作用域目录白名单内安全删除指定技能目录。
 * 严格校验单段 skillId，拒绝符号链接目录及越界路径。
 *
 * @author ding.shichen
 */
export async function deleteSkillFromScopedDirectories(
  dirs: readonly ScopedSkillDirectory[],
  id: string,
  scope?: AssetScope
): Promise<boolean> {
  const skillId = validateSkillId(id);
  const candidates = scope ? dirs.filter((entry) => entry.scope === scope) : dirs;
  let deletedAny = false;

  for (const entry of candidates) {
    const resolvedBase = path.resolve(entry.dir);
    const realBase = await fs.realpath(resolvedBase).catch(() => null);
    if (!realBase) continue;

    const targetDir = path.join(resolvedBase, skillId);
    const stat = await fs.lstat(targetDir).catch(() => null);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new Error(`拒绝删除符号链接技能目录：${skillId}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`目标技能路径不是目录：${skillId}`);
    }

    const realTarget = await fs.realpath(targetDir).catch(() => null);
    if (!realTarget || realTarget === realBase || !isPathSameOrInside(realBase, realTarget)) {
      throw new Error(`技能目录越界，拒绝删除：${skillId}`);
    }

    await fs.rm(realTarget, { recursive: true, force: false });
    deletedAny = true;
    break;
  }

  return deletedAny;
}
