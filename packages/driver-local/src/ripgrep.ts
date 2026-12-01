/**
 * 基于官方 ripgrep（`rg`）的共享正则搜索、忽略规则与文件枚举引擎。
 * 同时供本地驱动（`driver-local`）与沙箱驱动（`driver-sandbox`）复用，禁止在缺少 `rg` 时静默退化为 JS 子串扫描。
 *
 * @author ding.shichen
 */
import { spawn, spawnSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  FileEntryInfo,
  GlobSearchOptions,
  GlobSearchResult,
  GrepMatch,
  GrepSearchOptions,
  GrepSearchResult
} from "@tracking-harness/protocol";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_GREP_MAX_MATCHES = 200;
export const DEFAULT_GREP_MAX_FILESIZE = "512K";
export const DEFAULT_GREP_MAX_LINE_CHARS = 500;
export const DEFAULT_GLOB_MAX_RESULTS = 500;

/**
 * 与 `grep` / `glob` 共用的默认忽略目录/文件 glob 规则。
 * 放在用户正规则 `-g` 之后传入 `rg`，保证产物和依赖目录默认被跳过（同时继续尊重 `.gitignore`）。
 */
export const DEFAULT_RG_IGNORE_GLOBS: readonly string[] = [
  "!.git/**",
  "!node_modules/**",
  "!dist/**",
  "!target/**",
  "!.vite/**",
  "!.next/**",
  "!__pycache__/**",
  "!coverage/**",
  "!**/*.db",
  "!**/*.db-shm",
  "!**/*.db-wal"
];

let cachedRgPath: string | null = null;

function isExecutableFile(candidate: string): boolean {
  try {
    const st = fsSync.statSync(candidate);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") {
      fsSync.accessSync(candidate, fsSync.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function collectWinGetRgCandidates(): string[] {
  if (process.platform !== "win32") return [];
  const localAppData =
    process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  const pkgRoot = path.join(localAppData, "Microsoft", "WinGet", "Packages");
  const found: string[] = [];
  try {
    if (!fsSync.existsSync(pkgRoot)) return found;
    for (const pkgEntry of fsSync.readdirSync(pkgRoot)) {
      if (!pkgEntry.toLowerCase().includes("ripgrep")) continue;
      const pkgDir = path.join(pkgRoot, pkgEntry);
      for (const sub of fsSync.readdirSync(pkgDir)) {
        const direct = path.join(pkgDir, sub, "rg.exe");
        if (fsSync.existsSync(direct)) {
          found.push(direct);
        }
      }
      const rootRg = path.join(pkgDir, "rg.exe");
      if (fsSync.existsSync(rootRg)) {
        found.push(rootRg);
      }
    }
  } catch {
    // 忽略受限目录
  }
  return found;
}

/**
 * 解析可用的官方 ripgrep (`rg`) 二进制路径。
 * 优先级：显式环境变量 `HARNESS_RG_PATH` -> 应用随附二进制目录 -> 系统 PATH 与常见安装目录。
 * 若全部不可用则直接抛出显式错误，绝不降级为 JS 子串扫描。
 *
 * @author ding.shichen
 */
export function resolveRipgrepBinary(): string {
  const overridePath = process.env.HARNESS_RG_PATH?.trim();
  if (overridePath) {
    const resolved = path.resolve(overridePath);
    if (!isExecutableFile(resolved)) {
      throw new Error(
        `未找到可用的 ripgrep 二进制（HARNESS_RG_PATH="${overridePath}" 无效或不可执行）。请安装官方 ripgrep (rg) 或修正 HARNESS_RG_PATH。`
      );
    }
    return resolved;
  }

  if (cachedRgPath && isExecutableFile(cachedRgPath)) {
    return cachedRgPath;
  }

  const exeName = process.platform === "win32" ? "rg.exe" : "rg";
  const platformTag = `${process.platform}-${process.arch}`;
  const bundledCandidates = [
    path.resolve(__dirname, "..", "bin", platformTag, exeName),
    path.resolve(__dirname, "..", "bin", exeName),
    path.resolve(__dirname, "..", "..", "bin", platformTag, exeName),
    path.resolve(__dirname, "..", "..", "vendor", "rg", platformTag, exeName),
    path.resolve(process.cwd(), "resources", "bin", platformTag, exeName),
    path.resolve(process.cwd(), "resources", "bin", exeName)
  ];
  for (const candidate of bundledCandidates) {
    if (isExecutableFile(candidate)) {
      cachedRgPath = candidate;
      return candidate;
    }
  }

  const whichCmd = process.platform === "win32" ? "where.exe" : "which";
  const whichRes = spawnSync(whichCmd, ["rg"], { encoding: "utf8", windowsHide: true });
  if (whichRes.status === 0 && whichRes.stdout) {
    for (const line of whichRes.stdout.split(/\r?\n/)) {
      const candidate = line.trim();
      if (candidate && isExecutableFile(candidate)) {
        cachedRgPath = candidate;
        return candidate;
      }
    }
  }

  const home = os.homedir();
  const knownCandidates = [
    ...(process.platform === "win32"
      ? [
          ...collectWinGetRgCandidates(),
          path.join(home, "scoop", "shims", "rg.exe"),
          path.join(home, ".cargo", "bin", "rg.exe"),
          "C:\\ProgramData\\chocolatey\\bin\\rg.exe",
          "C:\\Program Files\\ripgrep\\rg.exe"
        ]
      : [
          "/usr/bin/rg",
          "/usr/local/bin/rg",
          "/opt/homebrew/bin/rg",
          path.join(home, ".cargo", "bin", "rg")
        ])
  ];

  for (const candidate of knownCandidates) {
    if (isExecutableFile(candidate)) {
      cachedRgPath = candidate;
      return candidate;
    }
  }

  throw new Error(
    "未检测到官方 ripgrep (`rg`) 二进制，无法执行 grep/glob 搜索。请安装 ripgrep（Linux: apt install ripgrep / macOS: brew install ripgrep / Windows: winget install BurntSushi.ripgrep.MSVC）或通过 HARNESS_RG_PATH 指定二进制路径。"
  );
}

/**
 * 重置二进制路径缓存（仅供测试使用）。
 * @author ding.shichen
 */
export function resetRipgrepBinaryCache(): void {
  cachedRgPath = null;
}

function normalizeUserGlobPattern(rawGlob: string): string {
  const posix = rawGlob.trim().replaceAll("\\", "/");
  if (!posix) return "";
  if (posix.startsWith("!")) {
    return posix;
  }
  if (posix.includes("/") && !posix.startsWith("/") && !posix.startsWith("**/")) {
    return `/${posix}`;
  }
  return posix;
}

function formatRipgrepRegexError(stderrText: string, pattern: string): string {
  const cleaned = stderrText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" | ");
  return (
    `grep 正则表达式无效（pattern: "${pattern}"）：${cleaned || "ripgrep 正则解析失败"}。` +
    `请检查并修正正则语法；如需匹配字面特殊字符（如括号、方括号、点号、星号），请使用反斜杠转义（例如 "\\(" 或 "\\."）。`
  );
}

/**
 * 调用官方 `rg` 执行正则搜索（默认尊重 `.gitignore` 与共用忽略规则；显式指定单个文件路径时仍可搜该文件）。
 *
 * @author ding.shichen
 */
export async function runRipgrepSearch(params: {
  rgBin?: string;
  targetAbs: string;
  targetRelPosix: string;
  pattern: string;
  glob?: string | null;
  options?: GrepSearchOptions;
}): Promise<GrepSearchResult> {
  const { targetAbs, targetRelPosix, pattern, glob, options } = params;
  if (!pattern) {
    return {
      matches: [],
      truncated: false,
      error: "grep 参数 pattern 不能为空，请提供非空正则表达式。"
    };
  }

  let rgBin: string;
  try {
    rgBin = params.rgBin ?? resolveRipgrepBinary();
  } catch (err) {
    return {
      matches: [],
      truncated: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }

  const stat = await fs.stat(targetAbs).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Target path does not exist or cannot be accessed: ${targetRelPosix} (${msg})`);
  });

  const maxMatches = Math.max(1, options?.maxMatches ?? DEFAULT_GREP_MAX_MATCHES);
  const args: string[] = [
    "--json",
    "--no-messages",
    "--max-filesize",
    DEFAULT_GREP_MAX_FILESIZE
  ];

  const isSingleFile = stat.isFile();
  if (isSingleFile) {
    // 显式指向具体文件时允许搜索即便被 .gitignore 忽略的该文件
    args.push("--no-ignore");
  } else {
    if (options?.includeIgnored) {
      args.push("--no-ignore");
    } else {
      // 非 git 目录（如临时工作区）也强制读取 .gitignore
      args.push("--no-require-git");
    }
    if (glob && glob.trim()) {
      const normalizedGlob = normalizeUserGlobPattern(glob);
      if (normalizedGlob) {
        args.push("-g", normalizedGlob);
      }
    }
    if (!options?.includeIgnored) {
      for (const ignoreGlob of DEFAULT_RG_IGNORE_GLOBS) {
        args.push("-g", ignoreGlob);
      }
    }
  }

  args.push("--", pattern);
  if (isSingleFile) {
    args.push(targetAbs);
  }

  return new Promise<GrepSearchResult>((resolve) => {
    const child = spawn(rgBin, args, {
      cwd: isSingleFile ? path.dirname(targetAbs) : targetAbs,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });

    const matches: GrepMatch[] = [];
    let truncated = false;
    let settled = false;
    let stdoutBuffer = "";
    let stderrText = "";

    const basePrefix = targetRelPosix === "/" ? "" : targetRelPosix.replace(/\/+$/, "");

    const processLine = (line: string) => {
      if (!line.trim() || truncated) return;
      let parsed: {
        type?: string;
        data?: {
          path?: { text?: string };
          lines?: { text?: string };
          line_number?: number;
        };
      };
      try {
        parsed = JSON.parse(line) as typeof parsed;
      } catch {
        return;
      }
      if (parsed.type !== "match" || !parsed.data) return;

      const rawFilePath = parsed.data.path?.text ?? "";
      const normalizedSub = rawFilePath.replaceAll("\\", "/").replace(/^\.?\//, "");
      const matchPath = isSingleFile
        ? targetRelPosix
        : `${basePrefix}/${normalizedSub}`.replace(/\/+/g, "/");
      const rawLineText = (parsed.data.lines?.text ?? "").replace(/\r?\n$/, "");
      const text =
        rawLineText.length > DEFAULT_GREP_MAX_LINE_CHARS
          ? rawLineText.slice(0, DEFAULT_GREP_MAX_LINE_CHARS)
          : rawLineText;

      matches.push({
        path: matchPath.startsWith("/") ? matchPath : `/${matchPath}`,
        line: parsed.data.line_number ?? 1,
        text
      });

      if (matches.length >= maxMatches) {
        truncated = true;
        try {
          child.kill();
        } catch {
          // 忽略已退出进程
        }
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuffer += chunk.toString("utf8");
      let idx = stdoutBuffer.indexOf("\n");
      while (idx >= 0) {
        const line = stdoutBuffer.slice(0, idx);
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        processLine(line);
        idx = stdoutBuffer.indexOf("\n");
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
      if (stderrText.length > 4096) {
        stderrText = stderrText.slice(0, 4096);
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      resolve({
        matches: [],
        truncated: false,
        error: `调用 ripgrep 失败：${err.message}`
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (stdoutBuffer.trim() && !truncated) {
        processLine(stdoutBuffer);
      }

      if (truncated) {
        resolve({ matches, truncated: true });
        return;
      }

      // rg: 0 = 有匹配, 1 = 无匹配, 2 = 报错（含非法正则/无法读取等）
      if (code === 0 || code === 1) {
        resolve({ matches, truncated: false });
        return;
      }

      resolve({
        matches: [],
        truncated: false,
        error: formatRipgrepRegexError(stderrText, pattern)
      });
    });
  });
}

/**
 * 调用官方 `rg --files` 执行 glob 文件枚举，与 `grep` 共用同一套 `.gitignore` 与默认忽略规则，
 * 返回包含真实 `size` / `isDir` / `modifiedAt` 且按修改时间倒序排列的条目，并在超限时提供截断标记。
 *
 * @author ding.shichen
 */
export async function runRipgrepGlob(params: {
  rgBin?: string;
  targetAbs: string;
  targetRelPosix: string;
  pattern: string;
  options?: GlobSearchOptions;
}): Promise<GlobSearchResult> {
  const { targetAbs, targetRelPosix, pattern, options } = params;
  const rgBin = params.rgBin ?? resolveRipgrepBinary();
  const limit = Math.max(1, options?.limit ?? DEFAULT_GLOB_MAX_RESULTS);

  const stat = await fs.stat(targetAbs);
  if (!stat.isDirectory()) {
    throw new Error(`Glob base path is not a directory: ${targetRelPosix}`);
  }

  const args: string[] = ["--files", "--no-messages", "--no-require-git"];
  const normalizedPattern = normalizeUserGlobPattern(pattern);
  if (normalizedPattern && normalizedPattern !== "**/*" && normalizedPattern !== "**") {
    args.push("-g", normalizedPattern);
  }
  for (const ignoreGlob of DEFAULT_RG_IGNORE_GLOBS) {
    args.push("-g", ignoreGlob);
  }

  const relFiles = await new Promise<string[]>((resolve, reject) => {
    const child = spawn(rgBin, args, {
      cwd: targetAbs,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      reject(new Error(`调用 ripgrep 枚举文件失败：${err.message}`));
    });
    child.on("close", (code) => {
      if (code === 0 || code === 1) {
        const list = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        resolve(list);
        return;
      }
      reject(new Error(`glob 模式 "${pattern}" 执行失败：${stderr.trim() || `rg exit ${code}`}`));
    });
  });

  const basePrefix = targetRelPosix === "/" ? "" : targetRelPosix.replace(/\/+$/, "");
  const withStats = await Promise.all(
    relFiles.map(async (relRaw) => {
      const normalizedRel = relRaw.replaceAll("\\", "/").replace(/^\.?\//, "");
      const fullAbs = path.join(targetAbs, relRaw);
      const st = await fs.stat(fullAbs).catch(() => null);
      if (!st) return null;
      const entryPath = `${basePrefix}/${normalizedRel}`.replace(/\/+/g, "/");
      return {
        entry: {
          path: entryPath.startsWith("/") ? entryPath : `/${entryPath}`,
          name: path.posix.basename(normalizedRel),
          isDir: st.isDirectory(),
          size: st.isDirectory() ? 0 : st.size,
          modifiedAt: st.mtime.toISOString()
        } satisfies FileEntryInfo,
        mtimeMs: st.mtimeMs
      };
    })
  );

  const valid = withStats.filter((item): item is NonNullable<typeof item> => item !== null);
  valid.sort((a, b) => b.mtimeMs - a.mtimeMs || a.entry.path.localeCompare(b.entry.path));

  const totalCount = valid.length;
  const truncated = totalCount > limit;
  return {
    entries: valid.slice(0, limit).map((item) => item.entry),
    truncated,
    totalCount
  };
}
