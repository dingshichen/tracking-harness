import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  IShellDriver,
  PtyHandle,
  ShellExecuteOptions,
  ShellExecuteResult
} from "@tracking-harness/protocol";

const MAX_OUTPUT_CHARS = 64_000;
const MAX_POWERSHELL_ENCODED_COMMAND_CHARS = 24_000;

function isExistingFile(filePath: string): boolean {
  try {
    return fsSync.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * 查找 Windows 上可用于执行多行命令的 PowerShell 可执行文件（优先 `pwsh.exe`，回退系统内置 `powershell.exe`）。
 * `cmd.exe /c` 会在首个换行符处静默截断命令并返回 0，因此多行命令必须交由 PowerShell 完整执行；
 * 若未找到可用可执行文件则返回 `null`，由调用方在启动前显式报错。
 *
 * @author ding.shichen
 */
export function resolveWindowsMultilineShell(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.HARNESS_WINDOWS_MULTILINE_SHELL;
  if (override !== undefined) {
    const trimmed = override.trim();
    if (!trimmed || trimmed.toLowerCase() === "none") {
      return null;
    }
    return isExistingFile(trimmed) ? trimmed : null;
  }

  const pathVar = env.PATH ?? env.Path ?? "";
  const pathDirs = pathVar
    .split(path.delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);

  for (const exe of ["pwsh.exe", "powershell.exe"]) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, exe);
      if (isExistingFile(candidate)) {
        return candidate;
      }
    }
  }

  const programFiles = env.ProgramFiles ?? env.PROGRAMFILES;
  if (programFiles) {
    const pwshDefault = path.join(programFiles, "PowerShell", "7", "pwsh.exe");
    if (isExistingFile(pwshDefault)) {
      return pwshDefault;
    }
  }

  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir;
  if (systemRoot) {
    const winPsDefault = path.join(
      systemRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe"
    );
    if (isExistingFile(winPsDefault)) {
      return winPsDefault;
    }
  }

  return null;
}

function buildWindowsPowerShellMultilineScript(command: string): string {
  const normalizedCommand = command.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return [
    "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}",
    "$global:LASTEXITCODE = 0",
    normalizedCommand,
    "$__th_last_ok = $?",
    "if ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    "if (-not $__th_last_ok) { exit 1 }"
  ].join("\n");
}

/**
 * 终止命令子进程及其衍生子进程树，避免取消、超时或关终端后孤儿进程继续写入文件或占用端口。
 * @author ding.shichen
 */
function killProcessTree(
  pid: number | undefined,
  fallbackKill: () => void,
  primarySignal: NodeJS.Signals = "SIGTERM"
): void {
  if (!pid) {
    fallbackKill();
    return;
  }
  try {
    if (process.platform === "win32") {
      const res = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true
      });
      if (res.error || (res.status !== null && res.status !== 0)) {
        fallbackKill();
      }
      return;
    }
    try {
      process.kill(-pid, primarySignal);
    } catch {
      fallbackKill();
    }
    const forceTimer = setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // 忽略已退出进程组
      }
    }, 250);
    forceTimer.unref?.();
  } catch {
    fallbackKill();
  }
}

export class LocalShellDriver implements IShellDriver {
  readonly id = "local-shell";

  constructor(private readonly defaultCwd: string) {}

  async execute(
    command: string,
    options: ShellExecuteOptions = {}
  ): Promise<ShellExecuteResult> {
    if (options.signal?.aborted) {
      return {
        output: "[Aborted]",
        exitCode: 130,
        truncated: false
      };
    }
    const cwd = options.cwd ?? this.defaultCwd;
    const timeoutMs = options.timeoutMs ?? 60_000;
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...options.env };
    const isWindowsMultiline = process.platform === "win32" && /[\r\n]/.test(command);

    let spawnTarget: { file: string; args?: string[]; shell: boolean } = {
      file: command,
      shell: true
    };
    let tempScriptPath: string | undefined;

    if (options.argv) {
      spawnTarget = {
        file: options.argv.file,
        args: [...options.argv.args],
        shell: false
      };
    } else if (isWindowsMultiline) {
      const psBin = resolveWindowsMultilineShell(mergedEnv);
      if (!psBin) {
        return {
          output:
            "Error: Windows default shell (cmd.exe) cannot safely execute multi-line commands (it truncates at the first newline), and no PowerShell executable (pwsh.exe / powershell.exe) was found. Pass a single-line command or ensure PowerShell is available.",
          exitCode: 1,
          truncated: false
        };
      }
      const script = buildWindowsPowerShellMultilineScript(command);
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      if (encoded.length <= MAX_POWERSHELL_ENCODED_COMMAND_CHARS) {
        spawnTarget = {
          file: psBin,
          args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
          shell: false
        };
      } else {
        tempScriptPath = path.join(
          os.tmpdir(),
          `th-ps-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.ps1`
        );
        // UTF-8 BOM 确保 Windows PowerShell 5.1 与 pwsh 7 均按 UTF-8 解析临时脚本
        await fs.writeFile(tempScriptPath, `\uFEFF${script}`, "utf8");
        spawnTarget = {
          file: psBin,
          args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", tempScriptPath],
          shell: false
        };
      }
    }

    const cleanupTempScript = () => {
      if (!tempScriptPath) return;
      const toRemove = tempScriptPath;
      tempScriptPath = undefined;
      void fs.unlink(toRemove).catch(() => {});
    };

    return new Promise((resolve) => {
      const child = spawnTarget.args
        ? spawn(spawnTarget.file, spawnTarget.args, {
            cwd,
            shell: spawnTarget.shell,
            detached: process.platform !== "win32",
            env: mergedEnv,
            windowsHide: true
          })
        : spawn(spawnTarget.file, {
            cwd,
            shell: spawnTarget.shell,
            detached: process.platform !== "win32",
            env: mergedEnv,
            windowsHide: true
          });

      let output = "";
      let truncated = false;
      let settled = false;

      const appendChunk = (stream: "stdout" | "stderr", buf: Buffer) => {
        const text = buf.toString("utf8");
        options.onOutput?.(stream, text);
        if (output.length + text.length <= MAX_OUTPUT_CHARS) {
          output += text;
        } else {
          const remaining = MAX_OUTPUT_CHARS - output.length;
          if (remaining > 0) output += text.slice(0, remaining);
          truncated = true;
        }
      };

      child.stdout?.on("data", (d: Buffer) => appendChunk("stdout", d));
      child.stderr?.on("data", (d: Buffer) => appendChunk("stderr", d));

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", onAbort);
        killProcessTree(child.pid, () => {
          try {
            child.kill("SIGTERM");
          } catch {
            // 忽略已退出进程
          }
        });
        cleanupTempScript();
        resolve({
          output: `${output}\n[Timed out after ${timeoutMs}ms]`,
          exitCode: 124,
          truncated
        });
      }, timeoutMs);

      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        killProcessTree(child.pid, () => {
          try {
            child.kill("SIGTERM");
          } catch {
            // 忽略已退出进程
          }
        });
        cleanupTempScript();
        resolve({
          output: `${output}\n[Aborted]`,
          exitCode: 130,
          truncated
        });
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        cleanupTempScript();
        resolve({ output, exitCode: code, truncated });
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        cleanupTempScript();
        resolve({ output: `${output}\n${err.message}`, exitCode: 1, truncated });
      });
    });
  }

  async spawnPty(options: { cwd?: string; cols?: number; rows?: number } = {}): Promise<PtyHandle> {
    const cwd = options.cwd ?? this.defaultCwd;
    let cwdStat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      cwdStat = await fs.stat(cwd);
    } catch {
      throw new Error(`终端工作目录不存在或无法访问：${cwd}`);
    }
    if (!cwdStat.isDirectory()) {
      throw new Error(`终端工作目录不是有效目录：${cwd}`);
    }

    const shellBin =
      process.platform === "win32"
        ? "powershell.exe"
        : process.env.SHELL || "/bin/bash";
    const shellArgs =
      process.platform === "win32"
        ? ["-NoLogo", "-NoExit"]
        : ["-i"];

    const child = spawn(shellBin, shellArgs, {
      cwd,
      detached: process.platform !== "win32",
      env: { ...process.env, TERM: "xterm-256color" },
      windowsHide: true
    });

    const dataListeners = new Set<(data: string) => void>();
    const exitListeners = new Set<(code: number) => void>();
    let exited = false;
    let killRequested = false;

    const notifyExit = (code: number) => {
      if (exited) return;
      exited = true;
      exitListeners.forEach((cb) => cb(code));
    };

    child.stdout?.on("data", (buf: Buffer) => {
      const str = buf.toString("utf8");
      dataListeners.forEach((cb) => cb(str));
    });
    child.stderr?.on("data", (buf: Buffer) => {
      const str = buf.toString("utf8");
      dataListeners.forEach((cb) => cb(str));
    });
    child.stdout?.on("error", () => {
      // 忽略子进程关闭期间的管道错误
    });
    child.stderr?.on("error", () => {
      // 忽略子进程关闭期间的管道错误
    });
    child.stdin?.on("error", () => {
      // 吞掉子进程退出瞬间写入触发的 EPIPE / ERR_STREAM_DESTROYED，防止击穿守护进程
    });
    child.on("error", (err) => {
      const msg = `[终端进程异常] ${err.message}\r\n`;
      dataListeners.forEach((cb) => cb(msg));
      notifyExit(1);
    });
    child.on("exit", (code) => {
      notifyExit(code ?? 0);
    });

    return {
      id: `pty_${crypto.randomUUID()}`,
      write: (data: string) => {
        if (
          exited ||
          child.killed ||
          child.exitCode !== null ||
          child.signalCode !== null ||
          !child.stdin ||
          child.stdin.destroyed ||
          child.stdin.writableEnded ||
          !child.stdin.writable
        ) {
          return;
        }
        try {
          child.stdin.write(data, (err) => {
            void err;
          });
        } catch {
          // 忽略子进程退出瞬间的同步写入错误
        }
      },
      resize: () => {
        // 基于管道的 shell 会妥善忽略 TIOCSWINSZ
      },
      kill: () => {
        if (killRequested || exited || child.exitCode !== null || child.signalCode !== null) {
          return;
        }
        killRequested = true;
        try {
          child.stdin?.end();
        } catch {
          // 忽略已关闭标准输入
        }
        // 通过独立进程组 + killProcessTree 回收完整子进程树；POSIX 交互式 shell 优先发 SIGHUP
        killProcessTree(
          child.pid,
          () => {
            try {
              if (process.platform === "win32") {
                child.kill();
              } else {
                child.kill("SIGHUP");
                const forceTimer = setTimeout(() => {
                  if (child.exitCode === null && child.signalCode === null) {
                    try {
                      child.kill("SIGKILL");
                    } catch {
                      // 忽略已退出进程异常
                    }
                  }
                }, 250);
                forceTimer.unref?.();
              }
            } catch {
              // 忽略已退出进程异常
            }
          },
          "SIGHUP"
        );
      },
      onData: (cb) => {
        dataListeners.add(cb);
        return () => dataListeners.delete(cb);
      },
      onExit: (cb) => {
        exitListeners.add(cb);
        return () => exitListeners.delete(cb);
      }
    };
  }
}
