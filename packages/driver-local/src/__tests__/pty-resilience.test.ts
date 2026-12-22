import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalShellDriver } from "../index.js";
import { makeTempWorkspace, registerDriverCleanup } from "./helpers/driver-local-helpers.js";

registerDriverCleanup();

describe("LocalShellDriver spawnPty resilience & process tree cleanup (#675)", () => {
  it("validates cwd existence and rejects missing or file cwd without crashing the process", async () => {
    const root = await makeTempWorkspace();
    const driver = new LocalShellDriver(root);

    const missingDir = path.join(root, "does-not-exist-worktree");
    await expect(driver.spawnPty({ cwd: missingDir })).rejects.toThrow(/终端工作目录不存在/);

    const filePath = path.join(root, "plain-file.txt");
    await fs.writeFile(filePath, "not a directory", "utf8");
    await expect(driver.spawnPty({ cwd: filePath })).rejects.toThrow(/不是有效目录/);
  });

  it("ignores writes after PTY kill/exit without unhandled EPIPE and terminates child process tree", async () => {
    const root = await makeTempWorkspace();
    const driver = new LocalShellDriver(root);

    const pty = await driver.spawnPty({ cwd: root, cols: 100, rows: 30 });
    let exited = false;
    const exitPromise = new Promise<void>((resolve) => {
      pty.onExit(() => {
        exited = true;
        resolve();
      });
    });

    const markerPath = path.join(root, "pty-orphan-marker.txt");
    const cmd =
      process.platform === "win32"
        ? `node -e "setTimeout(()=>require('fs').writeFileSync('pty-orphan-marker.txt','orphan'),1200)"\r\n`
        : `node -e "setTimeout(()=>require('fs').writeFileSync('pty-orphan-marker.txt','orphan'),1200)" &\n`;
    pty.write(cmd);

    await new Promise((r) => setTimeout(r, 250));
    pty.kill();

    // 紧接 kill 之后反复写入不得触发未捕获 EPIPE
    expect(() => {
      pty.write("echo after-kill-1\n");
      pty.write("echo after-kill-2\n");
    }).not.toThrow();

    await Promise.race([
      exitPromise,
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error("pty exit timeout")), 5_000))
    ]);
    expect(exited).toBe(true);

    // 退出后再次写入仍然安全无异常
    expect(() => pty.write("echo after-exit\n")).not.toThrow();

    // 等待超过子进程定时写文件时间，确认子进程树已一并回收，无孤儿落盘
    await new Promise((r) => setTimeout(r, 1_300));
    await expect(fs.access(markerPath)).rejects.toThrow();
  }, 15_000);
});
