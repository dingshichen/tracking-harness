import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalPlaywrightBrowserDriver } from "../browser-driver.js";
import { LocalFileSystemDriver } from "../fs-driver.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

describe("LocalFileSystemDriver symlink escape protection (#648)", () => {
  it("blocks reading, writing, listing, and plan-mode writes through symlinks pointing outside workspace", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-local-symlink-"));
    cleanups.push(() => fs.rm(baseDir, { recursive: true, force: true }));

    const workspaceDir = path.join(baseDir, "workspace");
    const outsideDir = path.join(baseDir, "outside");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    const secretFile = path.join(outsideDir, "secret.txt");
    await fs.writeFile(secretFile, "TOP_SECRET_HOST_CONTENT", "utf8");
    await fs.writeFile(path.join(workspaceDir, "normal.txt"), "safe-content", "utf8");

    // 目录符号链接（Windows 使用 junction 无需特权，POSIX 使用 dir symlink）
    const linkDir = path.join(workspaceDir, "escape-dir");
    await fs.symlink(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");

    // 模拟 plan 模式下的 `/plans` 指向工作区外目录
    const plansLink = path.join(workspaceDir, "plans");
    await fs.symlink(outsideDir, plansLink, process.platform === "win32" ? "junction" : "dir");

    const driver = new LocalFileSystemDriver(workspaceDir);

    // 1. 正常文件可读可写
    expect(await driver.read("/normal.txt")).toContain("safe-content");

    // 2. 经目录符号链接读取外部文件被拦截
    await expect(driver.read("/escape-dir/secret.txt")).rejects.toThrow(/symlink escape/i);
    await expect(driver.readRaw("/escape-dir/secret.txt")).rejects.toThrow(/symlink escape/i);
    await expect(driver.readBinary("/escape-dir/secret.txt")).rejects.toThrow(/symlink escape/i);

    // 3. 经目录符号链接列目录与 tree 被拦截，且根列目录不暴露逃逸软链
    await expect(driver.lsInfo("/escape-dir")).rejects.toThrow(/symlink escape/i);
    await expect(driver.tree("/escape-dir")).rejects.toThrow(/symlink escape/i);
    const rootEntries = await driver.lsInfo("/");
    expect(rootEntries.some((e) => e.name === "escape-dir")).toBe(false);
    expect(rootEntries.some((e) => e.name === "plans")).toBe(false);
    expect(rootEntries.some((e) => e.name === "normal.txt")).toBe(true);

    // 4. 经目录符号链接写入（包括 plan 模式的 `/plans/escape.md`）被拦截，且外部目录未新增文件
    const writeRes = await driver.write("/escape-dir/pwned.txt", "evil");
    expect(writeRes.error).toMatch(/symlink/i);
    const planWriteRes = await driver.write("/plans/evil-plan.md", "# hacked");
    expect(planWriteRes.error).toMatch(/symlink/i);
    await expect(fs.access(path.join(outsideDir, "pwned.txt"))).rejects.toThrow();
    await expect(fs.access(path.join(outsideDir, "evil-plan.md"))).rejects.toThrow();

    // 5. 若当前系统允许创建文件符号链接，也验证直接文件符号链接逃逸被拦截
    const fileLink = path.join(workspaceDir, "secret-link.txt");
    try {
      await fs.symlink(secretFile, fileLink, "file");
      await expect(driver.read("/secret-link.txt")).rejects.toThrow(/symlink escape/i);
      const editRes = await driver.edit("/secret-link.txt", "TOP_SECRET", "PWNED");
      expect(editRes.error).toMatch(/symlink/i);
      expect(await fs.readFile(secretFile, "utf8")).toBe("TOP_SECRET_HOST_CONTENT");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EPERM") {
        throw err;
      }
    }
  });
});

describe("LocalPlaywrightBrowserDriver protocol & process leak protection (#667)", () => {
  function createMockBrowserFactory() {
    let launchCount = 0;
    const browserClosures: number[] = [];

    const factory = async () => {
      const idx = ++launchCount;
      let connected = true;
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
          goto: async (targetUrl: string) => {
            p.currentUrl = targetUrl;
          },
          url: () => p.currentUrl,
          title: async () => "Test Page",
          innerText: async () => "hello",
          content: async () => "<html><body>hello</body></html>",
          locator: () => ({ count: async () => 0 })
        };
        pages.push(p);
        return p;
      };

      const context = {
        pages: () => pages,
        newPage: async () => makePage(),
        close: async () => {
          for (const p of pages) p.closed = true;
        }
      };

      const browser = {
        isConnected: () => connected,
        newContext: async () => context,
        close: async () => {
          connected = false;
          browserClosures.push(idx);
        },
        _disconnectWithoutClose: () => {
          connected = false;
        },
        _pages: pages
      };

      return browser as unknown as import("playwright").Browser;
    };

    return { factory, getLaunchCount: () => launchCount, browserClosures };
  }

  it("rejects file:// and javascript: URLs before launching browser", async () => {
    const launchSpy = vi.fn();
    const driver = new LocalPlaywrightBrowserDriver({
      headless: true,
      launchBrowser: launchSpy
    });

    await expect(driver.navigate("file:///etc/passwd")).rejects.toThrow(/不允许访问协议/);
    await expect(driver.navigate("javascript:alert(1)")).rejects.toThrow(/不允许访问协议/);
    expect(launchSpy).not.toHaveBeenCalled();
  });

  it("reuses surviving browser when page closes, deduplicates concurrent launches, and closes old browser before relaunch", async () => {
    const mock = createMockBrowserFactory();
    const launchedBrowsers: Array<{ _disconnectWithoutClose: () => void; _pages: Array<{ closed: boolean }> }> = [];
    const driver = new LocalPlaywrightBrowserDriver({
      headless: true,
      launchBrowser: async () => {
        const br = await mock.factory();
        launchedBrowsers.push(br as never);
        return br;
      }
    });

    // 1. 并发导航只启动 1 个浏览器实例（connectPromise 单飞锁）
    const [r1, r2] = await Promise.all([
      driver.navigate("https://example.com/a"),
      driver.navigate("https://example.com/b")
    ]);
    expect(r1.url).toContain("https://example.com");
    expect(r2.url).toContain("https://example.com");
    expect(mock.getLaunchCount()).toBe(1);

    // 2. 页面关闭时优先复用存活浏览器新建页面，绝不泄漏新进程
    launchedBrowsers[0]!._pages[0]!.closed = true;
    const r3 = await driver.navigate("https://example.com/c");
    expect(r3.url).toBe("https://example.com/c");
    expect(mock.getLaunchCount()).toBe(1);

    // 3. 当旧浏览器断连且页面关闭时，重建前必须先 close 旧实例再启动新实例
    for (const p of launchedBrowsers[0]!._pages) p.closed = true;
    launchedBrowsers[0]!._disconnectWithoutClose();
    // 让复用 context.newPage 也抛错以触发完整重建
    await driver.close();
    const r4 = await driver.navigate("https://example.com/d");
    expect(r4.url).toBe("https://example.com/d");
    expect(mock.getLaunchCount()).toBe(2);
    expect(mock.browserClosures).toContain(1);
  });
});
