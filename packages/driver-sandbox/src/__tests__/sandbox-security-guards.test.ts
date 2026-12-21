import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxPlaywrightGuiDriver } from "../playwright-gui-driver.js";
import { SandboxVolumeFsDriver } from "../volume-fs-driver.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

describe("SandboxVolumeFsDriver root lock & symlink escape protection (#648, #665)", () => {
  it("locks allowedBaseRoot against setRootPath/withRootPath escape and blocks external symlinks", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-sec-"));
    cleanups.push(() => fs.rm(baseDir, { recursive: true, force: true }));

    const workspaceDir = path.join(baseDir, "workspace");
    const outsideDir = path.join(baseDir, "data-private");
    await fs.mkdir(path.join(workspaceDir, "sub"), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, "harness.db"), "SECRET_SQLITE_BYTES", "utf8");

    const fsDriver = new SandboxVolumeFsDriver(workspaceDir);

    // 1. 严禁 setRootPath / withRootPath 逃逸出初始挂载根
    await expect(fsDriver.setRootPath(outsideDir)).rejects.toThrow(/escape denied/i);
    await expect(fsDriver.setRootPath(path.parse(workspaceDir).root)).rejects.toThrow(
      /escape denied/i
    );
    expect(() => fsDriver.withRootPath(outsideDir)).toThrow(/escape denied/i);

    // 允许在 allowedBaseRoot 内部切子目录，但子目录实例仍然不能跳出原始 allowedBaseRoot
    const subDriver = fsDriver.withRootPath(path.join(workspaceDir, "sub"));
    expect(() => subDriver.withRootPath!(outsideDir)).toThrow(/escape denied/i);

    // 2. 符号链接逃逸读写与列目录拦截
    const linkDir = path.join(workspaceDir, "leak");
    await fs.symlink(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");

    await expect(fsDriver.read("/leak/harness.db")).rejects.toThrow(/symlink escape/i);
    await expect(fsDriver.lsInfo("/leak")).rejects.toThrow(/symlink escape/i);
    const writeRes = await fsDriver.write("/leak/evil.txt", "boom");
    expect(writeRes.error).toMatch(/symlink/i);
    await expect(fs.access(path.join(outsideDir, "evil.txt"))).rejects.toThrow();

    // 根列目录自动过滤指向外部的软链
    const entries = await fsDriver.lsInfo("/");
    expect(entries.some((e) => e.name === "leak")).toBe(false);
    expect(entries.some((e) => e.name === "sub")).toBe(true);
  });
});

describe("SandboxPlaywrightGuiDriver recovery & profile lock protection (#667)", () => {
  it("reuses surviving persistent context when page closes and closes dead context before relaunching", async () => {
    const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-gui-profile-"));
    cleanups.push(() => fs.rm(profileDir, { recursive: true, force: true }));

    let activeContexts = 0;
    let launchCount = 0;
    let firstContextBroken = false;
    const allPages: Array<{ closed: boolean }> = [];

    const driver = new SandboxPlaywrightGuiDriver({
      profileDir,
      headless: true,
      launchPersistentContext: async () => {
        // 模拟 Persistent Profile SingletonLock：如果前一个上下文未关闭就再次启动，直接报错！
        if (activeContexts > 0) {
          throw new Error("SingletonLock: profile directory is already locked");
        }
        activeContexts += 1;
        launchCount += 1;
        const ctxIndex = launchCount;
        const pages: Array<{
          closed: boolean;
          currentUrl: string;
          isClosed: () => boolean;
          goto: (url: string) => Promise<void>;
          url: () => string;
          title: () => Promise<string>;
          innerText: () => Promise<string>;
          content: () => Promise<string>;
          locator: () => { count: () => Promise<number> };
        }> = [];

        const makePage = () => {
          const p = {
            closed: false,
            currentUrl: "about:blank",
            isClosed: () => p.closed,
            goto: async (u: string) => {
              p.currentUrl = u;
            },
            url: () => p.currentUrl,
            title: async () => "GUI Page",
            innerText: async () => "ok",
            content: async () => "<html><body>ok</body></html>",
            locator: () => ({ count: async () => 0 })
          };
          pages.push(p);
          allPages.push(p);
          return p;
        };

        makePage();
        return {
          pages: () => pages,
          newPage: async () => {
            if (ctxIndex === 1 && firstContextBroken) {
              throw new Error("Target browser context has been closed");
            }
            return makePage();
          },
          close: async () => {
            activeContexts = Math.max(0, activeContexts - 1);
            for (const p of pages) p.closed = true;
          }
        } as unknown as import("playwright").BrowserContext;
      }
    });

    await expect(driver.navigate("file:///etc/passwd")).rejects.toThrow(/不允许访问协议/);
    expect(launchCount).toBe(0);

    // 1. 并发启动去重
    await Promise.all([
      driver.navigate("https://example.com/1"),
      driver.navigate("https://example.com/2")
    ]);
    expect(launchCount).toBe(1);

    // 2. 页面关闭后优先复用当前 context 新建页面，不触发 SingletonLock
    allPages[0]!.closed = true;
    const reused = await driver.navigate("https://example.com/3");
    expect(reused.url).toBe("https://example.com/3");
    expect(launchCount).toBe(1);

    // 3. 上下文异常失效时，重建前必须先关闭旧 context 释放 Profile 锁再重新启动
    for (const p of allPages) p.closed = true;
    firstContextBroken = true;
    const recovered = await driver.navigate("https://example.com/4");
    expect(recovered.url).toBe("https://example.com/4");
    expect(launchCount).toBe(2);
    expect(activeContexts).toBe(1);

    await driver.close();
    expect(activeContexts).toBe(0);
  });
});
