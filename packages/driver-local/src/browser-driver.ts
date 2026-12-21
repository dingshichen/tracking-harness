import {
  assertSafeBrowserNavigationUrl,
  type BrowserActionResult,
  type BrowserBlockerInfo,
  type IBrowserDriver
} from "@tracking-harness/protocol";

export interface LocalPlaywrightBrowserDriverOptions {
  headless?: boolean;
  /** 可选自定义浏览器启动器（供测试注入，避免启动真实 Chromium）。 */
  launchBrowser?: (headless: boolean) => Promise<import("playwright").Browser>;
}

export class LocalPlaywrightBrowserDriver implements IBrowserDriver {
  readonly isGuiCapable = false;
  private browser: import("playwright").Browser | null = null;
  private context: import("playwright").BrowserContext | null = null;
  private page: import("playwright").Page | null = null;
  private connectPromise: Promise<import("playwright").Page> | null = null;
  private readonly headless: boolean;
  private readonly launchBrowser?: (headless: boolean) => Promise<import("playwright").Browser>;

  constructor(optionsOrHeadless: boolean | LocalPlaywrightBrowserDriverOptions = true) {
    if (typeof optionsOrHeadless === "boolean") {
      this.headless = optionsOrHeadless;
    } else {
      this.headless = optionsOrHeadless.headless ?? true;
      this.launchBrowser = optionsOrHeadless.launchBrowser;
    }
  }

  getVncEndpoint(): string | undefined {
    return undefined;
  }

  private async ensurePage(): Promise<import("playwright").Page> {
    if (this.page && !this.page.isClosed()) return this.page;
    if (this.connectPromise) return this.connectPromise;

    let pending: Promise<import("playwright").Page> | null = null;
    pending = (async () => {
      try {
        if (this.page && !this.page.isClosed()) return this.page;

        // 优先复用存活的 BrowserContext 或 Browser 实例新建页面，避免泄漏孤儿 Chromium 进程 (@author ding.shichen)
        if (this.context) {
          try {
            const existing = this.context.pages().find((p) => !p.isClosed());
            this.page = existing ?? (await this.context.newPage());
            return this.page;
          } catch {
            // 上下文已失效，继续尝试复用 browser 或彻底关闭重建
          }
        }

        if (this.browser && this.browser.isConnected()) {
          try {
            this.context = await this.browser.newContext({ viewport: { width: 1366, height: 860 } });
            this.page = await this.context.newPage();
            return this.page;
          } catch {
            // 浏览器连接异常，先关闭再重建
          }
        }

        await this.closeInternal();

        const browser = this.launchBrowser
          ? await this.launchBrowser(this.headless)
          : await (await import("playwright")).chromium.launch({ headless: this.headless });
        this.browser = browser;
        this.context = await browser.newContext({ viewport: { width: 1366, height: 860 } });
        this.page = await this.context.newPage();
        return this.page;
      } catch (err) {
        await this.closeInternal();
        throw err;
      } finally {
        if (this.connectPromise === pending) {
          this.connectPromise = null;
        }
      }
    })();

    this.connectPromise = pending;
    return pending;
  }

  async navigate(url: string): Promise<BrowserActionResult> {
    const safeUrl = assertSafeBrowserNavigationUrl(url);
    const page = await this.ensurePage();
    await page.goto(safeUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const landedUrl = page.url();
    try {
      assertSafeBrowserNavigationUrl(landedUrl);
    } catch (err) {
      await page.goto("about:blank").catch(() => {});
      throw err;
    }
    const blocker = await this.detectBlocker();
    const title = await page.title();
    const text = (await page.innerText("body").catch(() => "")).slice(0, 4000);
    return {
      url: landedUrl,
      title,
      textSummary: text,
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
    return {
      url: page.url(),
      textSummary: `Filled ${selector}`
    };
  }

  async screenshot(): Promise<{ base64: string; url: string }> {
    const page = await this.ensurePage();
    const buf = await page.screenshot({ type: "png" });
    return { base64: buf.toString("base64"), url: page.url() };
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
    return {
      url: page.url(),
      title,
      content,
      blocker
    };
  }

  async detectBlocker(): Promise<BrowserBlockerInfo> {
    if (!this.page || this.page.isClosed()) {
      return { blocked: false, url: "about:blank" };
    }
    const url = this.page.url();
    const html = (await this.page.content().catch(() => "")).toLowerCase();
    if (
      html.includes("cf-turnstile") ||
      html.includes("g-recaptcha") ||
      html.includes("hcaptcha") ||
      html.includes("verify you are human")
    ) {
      return {
        blocked: true,
        reason: "captcha",
        url,
        message: "Detected CAPTCHA or anti-bot challenge requiring human takeover."
      };
    }
    if (
      (await this.page.locator('input[type="password"]').count().catch(() => 0)) > 0
    ) {
      return {
        blocked: true,
        reason: "login",
        url,
        message: "Detected password login form requiring user credentials."
      };
    }
    return { blocked: false, url };
  }

  private async closeInternal(): Promise<void> {
    const ctx = this.context;
    const br = this.browser;
    this.page = null;
    this.context = null;
    this.browser = null;
    await ctx?.close().catch(() => {});
    await br?.close().catch(() => {});
  }

  async close(): Promise<void> {
    this.connectPromise = null;
    await this.closeInternal();
  }
}
