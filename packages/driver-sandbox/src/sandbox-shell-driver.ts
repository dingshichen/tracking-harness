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

export class SandboxShellDriver implements IShellDriver {
  readonly id = "sandbox-shell";

  constructor(private readonly workspaceRoot = "/workspace") {}

  async execute(
    command: string,
    options: ShellExecuteOptions = {}
  ): Promise<ShellExecuteResult> {
    if (options.signal?.aborted) {
      return { output: "[Aborted]", exitCode: 130, truncated: false };
    }
    const cwd = options.cwd ?? this.workspaceRoot;
    const timeoutMs = options.timeoutMs ?? 90_000;

    return new Promise((resolve) => {
      const child = spawn(command, {
        cwd,
        shell: process.platform === "win32" ? true : "/bin/bash",
        detached: process.platform !== "win32",
        env: { ...process.env, ...options.env },
        windowsHide: true
      });

      let output = "";
      let truncated = false;
      let settled = false;

      const append = (stream: "stdout" | "stderr", buf: Buffer) => {
        const text = buf.toString("utf8");
        options.onOutput?.(stream, text);
        if (output.length + text.length <= MAX_OUTPUT_CHARS) {
          output += text;
        } else {
          truncated = true;
        }
      };

      child.stdout?.on("data", (d: Buffer) => append("stdout", d));
      child.stderr?.on("data", (d: Buffer) => append("stderr", d));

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
        resolve({ output: `${output}\n[Timed out]`, exitCode: 124, truncated });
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
        resolve({ output: `${output}\n[Aborted]`, exitCode: 130, truncated });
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
    const shell = process.platform === "win32" ? "powershell.exe" : "/bin/bash";
    const child = spawn(shell, process.platform === "win32" ? ["-NoLogo", "-NoExit"] : ["-i"], {
      cwd: options.cwd ?? this.workspaceRoot,
      env: { ...process.env, TERM: "xterm-256color" },
      windowsHide: true
    });

    const dataListeners = new Set<(d: string) => void>();
    const exitListeners = new Set<(c: number) => void>();
    child.stdout?.on("data", (b: Buffer) => dataListeners.forEach((fn) => fn(b.toString("utf8"))));
    child.stderr?.on("data", (b: Buffer) => dataListeners.forEach((fn) => fn(b.toString("utf8"))));
    child.on("exit", (c) => exitListeners.forEach((fn) => fn(c ?? 0)));

    return {
      id: `pty_${crypto.randomUUID()}`,
      write: (d) => {
        if (!child.killed && child.exitCode === null && child.signalCode === null) {
          child.stdin?.write(d);
        }
      },
      resize: () => {},
      kill: () => {
        if (child.killed || child.exitCode !== null || child.signalCode !== null) return;
        try {
          if (process.platform === "win32") {
            child.kill();
          } else {
            // 容器内 bash -i 会忽略 SIGTERM，先发 SIGHUP 并用 SIGKILL 兜底确保释放进程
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
      onData: (fn) => {
        dataListeners.add(fn);
        return () => dataListeners.delete(fn);
      },
      onExit: (fn) => {
        exitListeners.add(fn);
        return () => exitListeners.delete(fn);
      }
    };
  }
}
