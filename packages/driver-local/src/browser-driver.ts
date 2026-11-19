import type {
  BrowserActionResult,
  BrowserBlockerInfo,
  IBrowserDriver
} from "@tracking-harness/protocol";

export class LocalPlaywrightBrowserDriver implements IBrowserDriver {
  readonly isGuiCapable = false;
  private browser: import("playwright").Browser | null = null;
  private page: import("playwright").Page | null = null;

  constructor(private readonly headless = true) {}

  getVncEndpoint(): string | undefined {
    return undefined;
  }

  private async ensurePage(): Promise<import("playwright").Page> {
    if (this.page && !this.page.isClosed()) return this.page;
    const pw = await import("playwright");
    this.browser = await pw.chromium.launch({ headless: this.headless });
    const ctx = await this.browser.newContext({ viewport: { width: 1366, height: 860 } });
    this.page = await ctx.newPage();
    return this.page;
  }

  async navigate(url: string): Promise<BrowserActionResult> {
    const page = await this.ensurePage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const blocker = await this.detectBlocker();
    const title = await page.title();
    const text = (await page.innerText("body").catch(() => "")).slice(0, 4000);
    return {
      url: page.url(),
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

  async close(): Promise<void> {
    await this.browser?.close().catch(() => {});
    this.browser = null;
    this.page = null;
  }
}
