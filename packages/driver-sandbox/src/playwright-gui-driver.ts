import fs from "node:fs/promises";
import type {
  BrowserActionResult,
  BrowserBlockerInfo,
  IBrowserDriver
} from "@tracking-harness/protocol";

export interface SandboxPlaywrightGuiOptions {
  profileDir?: string;
  vncEndpoint?: string;
  display?: string;
  headless?: boolean;
}

/**
 * Headed Playwright GUI browser driver running inside the Xvfb + x11vnc + websockify
 * cloud sandbox so users can visually take over via noVNC when hitting CAPTCHA/login gates.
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
    const page = await this.ensurePage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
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
    return { url: page.url(), title, content, blocker };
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
      html.includes("verify you are human") ||
      html.includes("just a moment")
    ) {
      return {
        blocked: true,
        reason: "captcha",
        url,
        message: "CAPTCHA or anti-bot gate detected; human takeover via noVNC requested."
      };
    }
    if ((await this.page.locator('input[type="password"]').count().catch(() => 0)) > 0) {
      return {
        blocked: true,
        reason: "login",
        url,
        message: "Interactive login page detected; sign in via remote desktop takeover."
      };
    }
    return { blocked: false, url };
  }

  async close(): Promise<void> {
    await this.context?.close().catch(() => {});
    this.context = null;
    this.page = null;
  }
}
