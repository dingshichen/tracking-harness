import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import type {
  IShellDriver,
  PtyHandle,
  ShellExecuteOptions,
  ShellExecuteResult
} from "@tracking-harness/protocol";

const MAX_OUTPUT_CHARS = 64_000;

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
