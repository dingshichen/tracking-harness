/**
 * 受控 Skill 脚本解析与执行辅助模块，以及跨主代理/前台子代理/后台子代理/Worker 一致的路径规范上下文生成器。
 *
 * 设计要点：
 * 1) 按 `skill_id` 与相对脚本路径由驱动侧解析真实脚本（保留同名优先级、目录结构、同级依赖文件与相对导入）；
 * 2) 通过 `argv` 数组执行（`shell: false`），天然免疫空格路径、引号与命令注入，避免对 Shell 命令做全局字符串替换；
 * 3) 工作目录 `cwd` 保持为当前会话工作区根目录，使工作区输入输出文件直接可被文件工具读取；
 * 4) 统一生成主代理、前台 `task`、后台 `bg_subagent` 与 Super-agent Worker 的路径规范与委派上下文，消除虚拟路径与磁盘路径混用。
 *
 * @author ding.shichen
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  ResolvedSkillFile,
  ShellExecuteOptions,
  SkillSummary
} from "@tracking-harness/protocol";

/** 仅解析当前会话已启用 Skill 内部文件的受控解析器。 */
export type SkillScriptResolver = (
  skillId: string,
  relativeScriptPath: string
) => Promise<ResolvedSkillFile | null>;

/** `run_skill_script` 工具解析后的可执行调用载荷。 */
export interface PreparedSkillScriptInvocation {
  resolved: ResolvedSkillFile;
  /** 可读且安全引用后的回退命令串（供日志展示、审批卡与不支持 argv 的 mock 驱动使用） */
  command: string;
  /** 结构化进程启动参数（真实本地/沙箱 Shell 驱动以 `shell: false` 执行） */
  argv: NonNullable<ShellExecuteOptions["argv"]>;
  /** 注入给脚本定位自身 Skill 根目录的只读辅助环境变量 */
  env: Record<string, string>;
}

const SAFE_INTERPRETER_NAME_RE = /^[A-Za-z0-9._-]+$/;
const DISALLOWED_INLINE_EVAL_FLAGS = new Set([
  "-c",
  "/c",
  "-e",
  "--eval",
  "-p",
  "--print",
  "-command",
  "-encodedcommand",
  "-enc"
]);

let cachedPythonExecutable: string | null | undefined;
let cachedNodeExecutable: string | undefined;

function probeExecutableWorks(bin: string, probeArgs: readonly string[]): boolean {
  try {
    const res = spawnSync(bin, [...probeArgs], {
      stdio: "ignore",
      timeout: 3_000,
      windowsHide: true
    });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

function resolveDefaultPythonExecutable(): string {
  if (cachedPythonExecutable !== undefined) {
    return cachedPythonExecutable ?? (process.platform === "win32" ? "python" : "python3");
  }
  const candidates =
    process.platform === "win32" ? ["python", "python3", "py"] : ["python3", "python"];
  for (const candidate of candidates) {
    const probeArgs = candidate === "py" ? ["-3", "-c", "import sys"] : ["-c", "import sys"];
    if (probeExecutableWorks(candidate, probeArgs)) {
      cachedPythonExecutable = candidate;
      return candidate;
    }
  }
  cachedPythonExecutable = null;
  return process.platform === "win32" ? "python" : "python3";
}

function resolveDefaultNodeExecutable(): string {
  if (cachedNodeExecutable !== undefined) {
    return cachedNodeExecutable;
  }
  if (probeExecutableWorks("node", ["--version"])) {
    cachedNodeExecutable = "node";
    return cachedNodeExecutable;
  }
  cachedNodeExecutable = process.execPath || "node";
  return cachedNodeExecutable;
}

function resolveDefaultPowerShellExecutable(): string {
  if (probeExecutableWorks("pwsh", ["-NoProfile", "-Command", "exit 0"])) {
    return "pwsh";
  }
  return "powershell";
}

/** 安全格式化单个参数用于可读命令展示与无 argv 支持的回退执行。 */
export function quoteShellToken(token: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    if (token === "") return '""';
    if (!/[\s"&|<>^()%!]/.test(token)) return token;
    return `"${token.replace(/(["\\])/g, "\\$1")}"`;
  }
  if (token === "") return "''";
  if (/^[A-Za-z0-9_./:=+-]+$/.test(token)) return token;
  return `'${token.replace(/'/g, "'\\''")}'`;
}

/** 将可执行文件与参数数组组装为安全引用的回退命令行字符串。 */
export function formatQuotedCommand(
  file: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform
): string {
  return [file, ...args].map((part) => quoteShellToken(part, platform)).join(" ");
}

async function resolveInterpreterForScript(
  fileAbs: string,
  explicitInterpreter?: string
): Promise<{ file: string; prefixArgs: string[] } | { error: string }> {
  if (explicitInterpreter !== undefined && explicitInterpreter.trim() !== "") {
    const clean = explicitInterpreter.trim();
    if (!SAFE_INTERPRETER_NAME_RE.test(clean) || clean === "." || clean === "..") {
      return {
        error: `Invalid interpreter '${explicitInterpreter}'. Pass a plain executable name such as 'python3', 'node', 'bash', or 'pwsh' (no path separators, whitespace, or shell syntax).`
      };
    }
    return { file: clean, prefixArgs: [] };
  }

  const ext = path.extname(fileAbs).toLowerCase();
  switch (ext) {
    case ".py": {
      const pyBin = resolveDefaultPythonExecutable();
      return pyBin === "py"
        ? { file: "py", prefixArgs: ["-3"] }
        : { file: pyBin, prefixArgs: [] };
    }
    case ".js":
    case ".mjs":
    case ".cjs":
      return { file: resolveDefaultNodeExecutable(), prefixArgs: [] };
    case ".ts":
    case ".mts":
    case ".cts":
      return { file: "tsx", prefixArgs: [] };
    case ".sh":
      return { file: process.platform === "win32" ? "bash" : "/bin/bash", prefixArgs: [] };
    case ".ps1":
      return {
        file: resolveDefaultPowerShellExecutable(),
        prefixArgs: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]
      };
    case ".rb":
      return { file: "ruby", prefixArgs: [] };
    case ".pl":
      return { file: "perl", prefixArgs: [] };
    case ".php":
      return { file: "php", prefixArgs: [] };
    case ".r":
      return { file: "Rscript", prefixArgs: [] };
    default: {
      if (process.platform !== "win32") {
        const stat = await fs.stat(fileAbs).catch(() => null);
        if (stat && (stat.mode & 0o111) !== 0) {
          return { file: fileAbs, prefixArgs: [] };
        }
      }
      return {
        error: `Cannot infer interpreter for script '${path.basename(fileAbs)}'. Specify the 'interpreter' parameter explicitly (e.g., 'python3', 'node', 'bash').`
      };
    }
  }
}

/**
 * 校验参数并由驱动侧解析目标已启用 Skill 脚本，组装可直接执行的 `argv` 与环境上下文。
 *
 * @author ding.shichen
 */
export async function prepareSkillScriptInvocation(input: {
  skillId: string;
  scriptPath: string;
  args?: readonly string[];
  interpreter?: string;
  interpreterArgs?: readonly string[];
  resolver: SkillScriptResolver;
}): Promise<PreparedSkillScriptInvocation | { error: string }> {
  const skillId = input.skillId.trim();
  const scriptPath = input.scriptPath.trim();
  if (!skillId) {
    return { error: "Error: 'skill_id' is required." };
  }
  if (!scriptPath) {
    return { error: "Error: 'script_path' is required." };
  }

  const interpreterArgs = (input.interpreterArgs ?? []).map((a) => String(a));
  for (const flag of interpreterArgs) {
    if (flag.includes("\0")) {
      return { error: "Error: 'interpreter_args' contains invalid NUL byte." };
    }
    if (DISALLOWED_INLINE_EVAL_FLAGS.has(flag.trim().toLowerCase())) {
      return {
        error: `Error: Inline evaluation flag '${flag}' is not allowed in run_skill_script. Run the bundled script file directly.`
      };
    }
  }

  const scriptArgs = (input.args ?? []).map((a) => String(a));
  for (const arg of scriptArgs) {
    if (arg.includes("\0")) {
      return { error: "Error: 'args' contains invalid NUL byte." };
    }
  }

  const resolved = await input.resolver(skillId, scriptPath);
  if (!resolved) {
    const cleanSkillId = skillId
      .replace(/^\/+/, "")
      .replace(/\/+$/, "")
      .replace(/^skills\//, "");
    const unprefixedVirtualPrefix = `skills/${cleanSkillId}/`;
    if (!scriptPath.startsWith("/") && scriptPath.startsWith(unprefixedVirtualPrefix)) {
      const strippedRel = scriptPath.slice(unprefixedVirtualPrefix.length);
      return {
        error: `Error: Skill script '${scriptPath}' was not found as a relative path inside skill '${cleanSkillId}'. Note: virtual skill paths must start with a leading slash ('/${scriptPath}'), or pass the path relative to the skill root ('${strippedRel}').`
      };
    }
    return {
      error: `Error: Skill script not found or skill '${skillId}' is disabled/unavailable (requested script_path: '${scriptPath}'). Inspect available enabled skills with ls('/skills/') and pass a valid relative script_path such as 'scripts/run.py'.`
    };
  }

  const runtime = await resolveInterpreterForScript(resolved.fileAbs, input.interpreter);
  if ("error" in runtime) {
    return { error: `Error: ${runtime.error}` };
  }

  const isDirectExecutable = runtime.file === resolved.fileAbs;
  const argvArgs = isDirectExecutable
    ? [...scriptArgs]
    : [...runtime.prefixArgs, ...interpreterArgs, resolved.fileAbs, ...scriptArgs];

  return {
    resolved,
    argv: {
      file: runtime.file,
      args: argvArgs
    },
    command: formatQuotedCommand(runtime.file, argvArgs),
    env: {
      HARNESS_SKILL_ID: resolved.skillId,
      HARNESS_SKILL_DIR: resolved.realSkillRootAbs
    }
  };
}

const SHELL_MISSING_FILE_ERROR_RE =
  /no such file or directory|cannot open file|cannot find module|module_not_found|enoent|not found|找不到指定的文件|找不到指定的路径|无法打开/i;

const VIRTUAL_SKILL_PATH_IN_CMD_RE =
  /(?:^|[\s"'=:(])(\/skills\/([A-Za-z0-9._-]+)\/([^\s"'`;&|<>)]+))/;

/**
 * 当 `execute` 命令因直接传入虚拟路径 `/skills/<skill_id>/...` 报文件不存在时，返回精准纠正提示；
 * 不对 Shell 命令做任何全局字符串替换。
 *
 * @author ding.shichen
 */
export function buildVirtualSkillShellFailureHint(
  command: string,
  output: string
): string | null {
  if (!command.includes("/skills/")) return null;
  if (!SHELL_MISSING_FILE_ERROR_RE.test(output)) return null;
  const match = command.match(VIRTUAL_SKILL_PATH_IN_CMD_RE);
  if (!match) return null;
  const fullVirtualPath = match[1] ?? "/skills/...";
  const skillId = match[2] ?? "<skill_id>";
  const relScriptPath = match[3] ?? "<script_path>";
  return `[Hint] '${fullVirtualPath}' is a virtual path accessible ONLY to filesystem tools (ls/read_file/glob/grep), NOT a real host/sandbox filesystem path for shell commands. To run a bundled script from an enabled skill, call run_skill_script(skill_id="${skillId}", script_path="${relScriptPath}", args=[...]) instead.`;
}

export interface SkillAndPathContextOptions {
  /** 当前会话工作区根目录（Shell 默认 cwd，对应文件工具 `/`） */
  workspaceRoot: string;
  /** 当前会话已启用的 Skills 列表 */
  skills: readonly Pick<SkillSummary, "id" | "path">[];
  /** 当前代理是否具备 Shell/脚本执行能力（explore/plan/code-reviewer 为 false） */
  canExecute: boolean;
  /** 当前代理是否已挂载 `run_skill_script` 工具 */
  hasSkillScriptTool: boolean;
  /** 是否为子代理（主代理会额外包含委派路径交接约定） */
  isSubagent?: boolean;
}

/**
 * 生成主代理、前台 `task`、后台 `bg_subagent` 与 Super-agent Worker 共享一致的路径规范与当前回合上下文。
 * 注意：绝不暴露 Skill 的宿主机/沙箱真实物理路径，仅暴露虚拟路径与受控脚本入口。
 *
 * @author ding.shichen
 */
export function buildSkillAndPathContextSection(options: SkillAndPathContextOptions): string {
  const lines: string[] = [
    "[Workspace & Skill Path Conventions]",
    `- Filesystem tools (\`ls\`, \`read_file\`, \`write_file\`, \`edit_file\`, \`delete\`, \`glob\`, \`grep\`) use virtual paths rooted at \`/\` (the workspace root, e.g. \`/src/index.ts\`). Do NOT prepend \`/workspace\` or pass host/sandbox disk paths (such as \`/data/skills/...\`).`
  ];

  if (options.canExecute) {
    lines.push(
      `- Shell working directory (\`cwd\`): \`${options.workspaceRoot}\` (mapped to \`/\` in filesystem tools). Use workspace-relative paths (e.g. \`input.csv\`, \`out/result.txt\`) for shell/script inputs and outputs; files created under \`cwd\` are immediately readable via filesystem tools at \`/<relative_path>\`.`
    );
  }

  if (options.skills.length > 0) {
    const virtualPrefixes = options.skills
      .slice(0, 20)
      .map((s) => `\`/skills/${s.id}/\``)
      .join(", ");
    lines.push(
      `- Enabled skills are mounted read-only at \`/skills/<skill_id>/...\` for filesystem tools ONLY (active prefixes: ${virtualPrefixes}${options.skills.length > 20 ? ", ..." : ""}).`
    );
    if (options.canExecute && options.hasSkillScriptTool) {
      lines.push(
        `- IMPORTANT (Skill scripts): Even though the skill catalog mentions absolute \`/skills/...\` paths, \`/skills/\` does NOT exist in the real shell filesystem. NEVER pass \`/skills/...\` directly to \`execute\`, and NEVER search for or hardcode disk paths like \`/data/skills/...\`. Always execute bundled scripts via \`run_skill_script(skill_id="<id>", script_path="<relative_path>", args=[...])\`, which resolves the enabled skill safely with project-over-global precedence, preserves relative imports and sibling assets, and runs with the workspace root as \`cwd\`.`
      );
    } else if (options.canExecute) {
      lines.push(
        `- \`/skills/...\` is a virtual path visible ONLY to filesystem tools and does NOT exist on disk for shell commands in \`execute\`.`
      );
    } else {
      lines.push(
        `- Always inspect enabled skills using their virtual \`/skills/<skill_id>/...\` paths with \`ls\`, \`read_file\`, \`glob\`, and \`grep\`, never physical disk paths.`
      );
    }
  }

  if (!options.isSubagent) {
    lines.push(
      `- Subagent delegation (\`task\` / \`bg_subagent\`): always pass virtual \`/skills/<skill_id>/...\` paths for file inspection, \`run_skill_script\` (\`skill_id\` + relative \`script_path\`) for script execution, and workspace-relative paths for workspace inputs/outputs. NEVER mix physical disk paths (like \`/data/skills/...\`) into delegation prompts.`
    );
  }

  return lines.join("\n");
}
