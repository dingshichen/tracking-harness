import fs from "node:fs/promises";
import type {
  BrowserActionResult,
  BrowserBlockerInfo,
  IBrowserDriver
} from "@tracking-harness/protocol";
import { assertSafeBrowserNavigationUrl, detectPageBlocker } from "./remote-cdp-browser-driver.js";

export interface SandboxPlaywrightGuiOptions {
  profileDir?: string;
  vncEndpoint?: string;
  display?: string;
  headless?: boolean;
}

/**
 * 运行在 Xvfb + x11vnc + websockify 中的有头 Playwright GUI 浏览器驱动
 * 云端沙箱；遇到 CAPTCHA 或登录验证时，用户可通过 noVNC 接管浏览器。
 */
export class SandboxPlaywrightGuiDriver implements IBrowserDriver {
  readonly isGuiCapable = true;
  private context: import("playwright").BrowserContext | null = null;
  private page: import("playwright").Page | null = null;
  private readonly profileDir: string;
  private readonly vncEndpoint: string;
  private readonly display: string;
  private readonly headless: boolean;

  constructor(options: SandboxPlaywrightGuiOptions = {}) {
    this.profileDir = options.profileDir ?? process.env.SANDBOX_BROWSER_PROFILE ?? "/data/browser-profile";
    this.vncEndpoint = options.vncEndpoint ?? process.env.SANDBOX_VNC_WS_URL ?? "ws://127.0.0.1:6080";
    this.display = options.display ?? process.env.DISPLAY ?? ":99";
    this.headless = options.headless ?? false;
  }

  getVncEndpoint(): string | undefined {
    return this.vncEndpoint;
  }

  private async ensurePage(): Promise<import("playwright").Page> {
    if (this.page && !this.page.isClosed()) return this.page;
    await fs.mkdir(this.profileDir, { recursive: true });
    const pw = await import("playwright");
    this.context = await pw.chromium.launchPersistentContext(this.profileDir, {
      headless: this.headless,
      viewport: { width: 1366, height: 840 },
      env: { ...process.env, DISPLAY: this.display },
      args: ["--no-sandbox", "--disable-dev-shm-usage"]
    });
    this.page = this.context.pages()[0] ?? (await this.context.newPage());
    return this.page;
  }

  async navigate(url: string): Promise<BrowserActionResult> {
    const safeUrl = assertSafeBrowserNavigationUrl(url);
    const page = await this.ensurePage();
    await page.goto(safeUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const blocker = await this.detectBlocker();
    const screenshot = blocker.blocked
      ? (await page.screenshot({ type: "png" })).toString("base64")
      : undefined;
    return {
      url: page.url(),
      title: await page.title().catch(() => ""),
      textSummary: (await page.innerText("body").catch(() => "")).slice(0, 4000),
      screenshotBase64: screenshot,
      blocker: blocker.blocked ? blocker : undefined
    };
  }

  async click(selector: string): Promise<BrowserActionResult> {
    const page = await this.ensurePage();
    await page.click(selector, { timeout: 10_000 });
    const blocker = await this.detectBlocker();
    return {
      url: page.url(),
      textSummary: `Clicked ${selector}`,
      blocker: blocker.blocked ? blocker : undefined
    };
  }

  async type(selector: string, text: string): Promise<BrowserActionResult> {
    const page = await this.ensurePage();
    await page.fill(selector, text, { timeout: 10_000 });
    return { url: page.url(), textSummary: `Typed into ${selector}` };
  }

  async scroll(deltaY: number, deltaX = 0): Promise<BrowserActionResult> {
    const page = await this.ensurePage();
    await page.mouse.wheel(deltaX, deltaY);
    return { url: page.url(), textSummary: `Scrolled (${deltaX}, ${deltaY})` };
  }

  async pressKey(key: string): Promise<BrowserActionResult> {
    const page = await this.ensurePage();
    await page.keyboard.press(key);
    const blocker = await this.detectBlocker();
    return {
      url: page.url(),
      textSummary: `Pressed ${key}`,
      blocker: blocker.blocked ? blocker : undefined
    };
  }

  async waitFor(ms: number): Promise<BrowserActionResult> {
    const page = await this.ensurePage();
    const clamped = Math.max(100, Math.min(10_000, Math.trunc(ms)));
    await page.waitForTimeout(clamped);
    return { url: page.url(), textSummary: `Waited ${clamped}ms` };
  }

  async screenshot(options?: {
    fullPage?: boolean;
    format?: "png" | "jpeg";
    quality?: number;
  }): Promise<{
    base64: string;
    url: string;
    title?: string;
    mimeType?: "image/png" | "image/jpeg";
  }> {
    const page = await this.ensurePage();
    const format = options?.format ?? "png";
    const buf =
      format === "jpeg"
        ? await page.screenshot({
            type: "jpeg",
            quality: options?.quality ?? 80,
            fullPage: options?.fullPage === true
          })
        : await page.screenshot({
            type: "png",
            fullPage: options?.fullPage === true
          });
    return {
      base64: buf.toString("base64"),
      url: page.url(),
      title: await page.title().catch(() => ""),
      mimeType: format === "jpeg" ? "image/jpeg" : "image/png"
    };
  }

  async snapshot(): Promise<{
    url: string;
    title: string;
    content: string;
    blocker: BrowserBlockerInfo;
  }> {
    const page = await this.ensurePage();
    const [title, content, blocker] = await Promise.all([
      page.title().catch(() => ""),
      page.innerText("body").catch(() => ""),
      this.detectBlocker()
    ]);
    return { url: page.url(), title, content, blocker };
  }

  async detectBlocker(): Promise<BrowserBlockerInfo> {
    return detectPageBlocker(this.page);
  }

  async close(): Promise<void> {
    await this.context?.close().catch(() => {});
    this.context = null;
    this.page = null;
  }
}
