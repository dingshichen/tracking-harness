import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxShellDriver } from "../sandbox-shell-driver.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await fs.rm(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("SandboxShellDriver spawnPty resilience & process tree cleanup (#675)", () => {
  it("validates cwd existence and rejects missing or file cwd without crashing", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-pty-guard-"));
    tmpDirs.push(root);
    const driver = new SandboxShellDriver(root);

    await expect(driver.spawnPty({ cwd: path.join(root, "deleted-dir") })).rejects.toThrow(
      /终端工作目录不存在/
    );

    const filePath = path.join(root, "file.txt");
    await fs.writeFile(filePath, "not-a-dir", "utf8");
    await expect(driver.spawnPty({ cwd: filePath })).rejects.toThrow(/不是有效目录/);
  });

  it("ignores writes after kill/exit without unhandled EPIPE and kills descendant process tree", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-pty-tree-"));
    tmpDirs.push(root);
    const driver = new SandboxShellDriver(root);

    const pty = await driver.spawnPty({ cwd: root, cols: 100, rows: 30 });
    let exited = false;
    const exitPromise = new Promise<void>((resolve) => {
      pty.onExit(() => {
        exited = true;
        resolve();
      });
    });

    const markerPath = path.join(root, "sbx-pty-orphan-marker.txt");
    const cmd =
      process.platform === "win32"
        ? `node -e "setTimeout(()=>require('fs').writeFileSync('sbx-pty-orphan-marker.txt','orphan'),1200)"\r\n`
        : `node -e "setTimeout(()=>require('fs').writeFileSync('sbx-pty-orphan-marker.txt','orphan'),1200)" &\n`;
    pty.write(cmd);

    await new Promise((r) => setTimeout(r, 250));
    pty.kill();

    expect(() => {
      pty.write("echo after-kill-1\n");
      pty.write("echo after-kill-2\n");
    }).not.toThrow();

    await Promise.race([
      exitPromise,
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error("pty exit timeout")), 5_000))
    ]);
    expect(exited).toBe(true);
    expect(() => pty.write("echo after-exit\n")).not.toThrow();

    await new Promise((r) => setTimeout(r, 1_300));
    await expect(fs.access(markerPath)).rejects.toThrow();
  }, 15_000);
});
