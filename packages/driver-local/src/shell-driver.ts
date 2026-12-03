import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import type {
  IShellDriver,
  PtyHandle,
  ShellExecuteOptions,
  ShellExecuteResult
} from "@tracking-harness/protocol";

const MAX_OUTPUT_CHARS = 64_000;

/**
 * 终止命令子进程及其衍生子进程树，避免取消或超时后孤儿进程继续写入文件或发起请求。
 * @author ding.shichen
 */
function killProcessTree(pid: number | undefined, fallbackKill: () => void): void {
  if (!pid) {
    fallbackKill();
    return;
  }
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true
      });
      return;
    }
    try {
      process.kill(-pid, "SIGTERM");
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

    return new Promise((resolve) => {
      const child = spawn(command, {
        cwd,
        shell: true,
        detached: process.platform !== "win32",
        env: { ...process.env, ...options.env },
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
        resolve({ output, exitCode: code, truncated });
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        resolve({ output: `${output}\n${err.message}`, exitCode: 1, truncated });
      });
    });
  }

  async spawnPty(options: { cwd?: string; cols?: number; rows?: number } = {}): Promise<PtyHandle> {
    const cwd = options.cwd ?? this.defaultCwd;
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
      env: { ...process.env, TERM: "xterm-256color" },
      windowsHide: true
    });

    const dataListeners = new Set<(data: string) => void>();
    const exitListeners = new Set<(code: number) => void>();

    child.stdout?.on("data", (buf: Buffer) => {
      const str = buf.toString("utf8");
      dataListeners.forEach((cb) => cb(str));
    });
    child.stderr?.on("data", (buf: Buffer) => {
      const str = buf.toString("utf8");
      dataListeners.forEach((cb) => cb(str));
    });
    child.on("exit", (code) => {
      exitListeners.forEach((cb) => cb(code ?? 0));
    });

    return {
      id: `pty_${crypto.randomUUID()}`,
      write: (data: string) => {
        if (!child.killed) {
          child.stdin?.write(data);
        }
      },
      resize: () => {
        // 基于管道的 shell 会妥善忽略 TIOCSWINSZ
      },
      kill: () => {
        if (child.killed || child.exitCode !== null || child.signalCode !== null) return;
        try {
          if (process.platform === "win32") {
            child.kill();
          } else {
            // POSIX 交互式 shell 会忽略 SIGTERM，先发 SIGHUP 并在超时后 SIGKILL 兜底释放资源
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
