import type {
  BrowserActionResult,
  BrowserBlockerInfo,
  BrowserTakeoverChannelInfo,
  IBrowserDriver
} from "@tracking-harness/protocol";

export interface RemoteBrowserLeaseScope {
  scopeKind: "bot" | "session_space" | "user_workspace";
  scopeId: string;
  ticketId?: string;
  sessionId?: string;
  callbackToken?: string;
}

export interface RemoteCdpBrowserDriverOptions {
  controlPlaneUrl: string;
  internalToken?: string;
  scope?: RemoteBrowserLeaseScope;
  heartbeatIntervalMs?: number;
  idleReleaseMs?: number;
  fetchImpl?: typeof fetch;
  connectOverCdp?: (
    wsEndpoint: string,
    options?: { headers?: Record<string, string> }
  ) => Promise<import("playwright").Browser>;
}

interface AcquiredLeaseResponse {
  leaseId: string;
  cdpWsUrl: string;
  vncUrl?: string;
  channel?: "vnc" | "cdp_screencast";
  expiresAt?: string;
}

/**
 * 校验浏览器导航目标 URL 协议合法性，严禁导航至 file://、chrome://、javascript: 等危险本地协议。
 * @author ding.shichen
 */
export function assertSafeBrowserNavigationUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("URL 不能为空。");
  }
  if (trimmed === "about:blank") return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的 URL：${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`不允许访问协议 ${parsed.protocol}，仅支持 http/https 网页地址。`);
  }
  return parsed.toString();
}

/**
 * 通用页面阻塞检测（验证码 / 扫码登录 / 密码登录 / MFA），供远程与本地浏览器驱动共享。
 * @author ding.shichen
 */
export async function detectPageBlocker(
  page: import("playwright").Page | null
): Promise<BrowserBlockerInfo> {
  if (!page || page.isClosed()) {
    return { blocked: false, url: "about:blank" };
  }
  const url = page.url();
  const html = (await page.content().catch(() => "")).toLowerCase();
  if (
    html.includes("cf-turnstile") ||
    html.includes("g-recaptcha") ||
    html.includes("hcaptcha") ||
    html.includes("geetest") ||
    html.includes("verify you are human") ||
    html.includes("just a moment")
  ) {
    return {
      blocked: true,
      reason: "captcha",
      url,
      message: "检测到人机验证或反爬挑战，需要人工接管处理。"
    };
  }
  if (
    html.includes("two-factor") ||
    html.includes("authenticator app") ||
    html.includes("one-time code") ||
    html.includes("双重验证") ||
    html.includes("两步验证") ||
    html.includes("短信验证码")
  ) {
    return {
      blocked: true,
      reason: "mfa",
      url,
      message: "检测到双重验证（MFA），需要人工接管输入验证码。"
    };
  }
  const hasPasswordInput = (await page.locator('input[type="password"]').count().catch(() => 0)) > 0;
  const hasQrLoginHint =
    html.includes("扫码登录") ||
    html.includes("二维码登录") ||
    html.includes("scan qr") ||
    html.includes("qrcode-login") ||
    html.includes("qr-login");
  if (hasPasswordInput || hasQrLoginHint) {
    return {
      blocked: true,
      reason: "login",
      url,
      message: hasQrLoginHint
        ? "检测到扫码登录页面，请通过远程浏览器接管完成扫码登录。"
        : "检测到交互式登录页面，请通过远程浏览器接管完成登录。"
    };
  }
  return { blocked: false, url };
}

/**
 * 独立弹性浏览器池远程 CDP 驱动（RemoteCdpBrowserDriver）：
 * - 轻量执行沙箱本身零本地 Chromium / X11 / VNC 依赖；
 * - 首次调用浏览器工具时懒向中控租借 Browser Pool 槽位，经中控内网 CDP 代理操控有头 Chromium；
 * - 触发人工接管时原地开启该槽位 VNC 并锁定不释放，接管结束后自动关闭 VNC 并持久化最新登录态；
 * - 支持 withLeaseScope() 为同一 Bot 的多个并发工单派生独立浏览器租约，彻底消除 Profile 锁冲突。
 * @author ding.shichen
 */
export class RemoteCdpBrowserDriver implements IBrowserDriver {
  readonly isGuiCapable = true;

  private readonly controlPlaneUrl: string;
  private readonly internalToken?: string;
  private readonly scope: RemoteBrowserLeaseScope;
  private readonly heartbeatIntervalMs: number;
  private readonly idleReleaseMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly connectOverCdp?: (
    wsEndpoint: string,
    options?: { headers?: Record<string, string> }
  ) => Promise<import("playwright").Browser>;

  private browser: import("playwright").Browser | null = null;
  private context: import("playwright").BrowserContext | null = null;
  private page: import("playwright").Page | null = null;
  private leaseId: string | null = null;
  private cdpWsUrl: string | null = null;
  private vncUrl: string | undefined;
  private channel: "vnc" | "cdp_screencast" = "vnc";
  private inTakeover = false;
  private takeoverStarting = false;
  private pendingTakeoverCancel: "resumed" | "aborted" | null = null;
  private sessionEpoch = 0;
  private lastActivityMs = Date.now();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private connectPromise: Promise<import("playwright").Page> | null = null;

  constructor(options: RemoteCdpBrowserDriverOptions) {
    this.controlPlaneUrl = options.controlPlaneUrl.replace(/\/+$/, "");
    this.internalToken = options.internalToken?.trim() || undefined;
    this.scope = options.scope ?? {
      scopeKind: "session_space",
      scopeId: process.env.SANDBOX_ID ?? "sandbox-default"
    };
    this.heartbeatIntervalMs = Math.max(5_000, options.heartbeatIntervalMs ?? 60_000);
    this.idleReleaseMs = Math.max(15_000, options.idleReleaseMs ?? 300_000);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.connectOverCdp = options.connectOverCdp;
  }

  withLeaseScope(scope: RemoteBrowserLeaseScope): IBrowserDriver {
    return new RemoteCdpBrowserDriver({
      controlPlaneUrl: this.controlPlaneUrl,
      internalToken: this.internalToken,
      scope,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      idleReleaseMs: this.idleReleaseMs,
      fetchImpl: this.fetchImpl,
      connectOverCdp: this.connectOverCdp
    });
  }

  getVncEndpoint(): string | undefined {
    return this.vncUrl;
  }

  getTakeoverInfo(): BrowserTakeoverChannelInfo | undefined {
    if (!this.leaseId && !this.vncUrl) return undefined;
    return {
      channel: this.channel,
      ...(this.leaseId ? { leaseId: this.leaseId } : {}),
      ...(this.vncUrl ? { vncUrl: this.vncUrl } : {})
    };
  }

  isTakeoverActive(): boolean {
    return this.inTakeover;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json"
    };
    if (this.scope.callbackToken) {
      headers["x-superagent-callback-token"] = this.scope.callbackToken;
    }
    if (this.internalToken) {
      headers["x-harness-internal-token"] = this.internalToken;
    }
    return headers;
  }

  private async postControl<T>(endpointPath: string, body: Record<string, unknown>): Promise<T> {
    const res = await this.fetchImpl(`${this.controlPlaneUrl}${endpointPath}`, {
      method: "POST",
      headers: this.buildHeaders(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000)
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }
    if (!res.ok) {
      const msg =
        parsed && typeof parsed === "object" && "error" in parsed
          ? String((parsed as { error?: unknown }).error ?? `HTTP ${res.status}`)
          : `HTTP ${res.status}: ${text.slice(0, 200)}`;
      throw new Error(`Browser pool request failed (${endpointPath}): ${msg}`);
    }
    return parsed as T;
  }

  private startMaintenanceTimers(): void {
    this.stopMaintenanceTimers();
    this.heartbeatTimer = setInterval(() => {
      if (!this.leaseId) {
        this.stopMaintenanceTimers();
        return;
      }
      void this.postControl(`/internal/browser/leases/${encodeURIComponent(this.leaseId)}/heartbeat`, {
        inTakeover: this.inTakeover || this.takeoverStarting
      }).catch(() => {});
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();

    this.idleTimer = setInterval(() => {
      if (!this.leaseId) {
        this.stopMaintenanceTimers();
        return;
      }
      if (this.inTakeover || this.takeoverStarting) return;
      if (Date.now() - this.lastActivityMs >= this.idleReleaseMs) {
        void this.close().catch(() => {});
      }
    }, Math.min(this.heartbeatIntervalMs, 30_000));
    this.idleTimer.unref?.();
  }

  private stopMaintenanceTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private bindContextPageTracking(ctx: import("playwright").BrowserContext): void {
    if (typeof ctx.on !== "function") return;
    ctx.on("page", (newPage) => {
      if (this.context !== ctx) return;
      this.page = newPage;
      if (typeof newPage.once === "function") {
        newPage.once("close", () => {
          if (this.page === newPage && this.context === ctx) {
            const remaining = ctx.pages().filter((p) => !p.isClosed());
            this.page = remaining[remaining.length - 1] ?? null;
          }
        });
      }
    });
  }

  private async attachBrowserOverCdp(
    cdpWsUrl: string,
    expectedEpoch: number
  ): Promise<import("playwright").Page> {
    const authHeaders: Record<string, string> = {};
    if (this.scope.callbackToken) {
      authHeaders["x-superagent-callback-token"] = this.scope.callbackToken;
    }
    if (this.internalToken) {
      authHeaders["x-harness-internal-token"] = this.internalToken;
    }
    const browser = this.connectOverCdp
      ? await this.connectOverCdp(cdpWsUrl, { headers: authHeaders })
      : await (
          await import("playwright")
        ).chromium.connectOverCDP(cdpWsUrl, { headers: authHeaders });

    if (expectedEpoch !== this.sessionEpoch) {
      await browser.close().catch(() => {});
      throw new Error("浏览器驱动已关闭，已取消过期连接。");
    }

    this.browser = browser;
    const contexts = browser.contexts();
    const ctx =
      contexts[0] ?? (await browser.newContext({ viewport: { width: 1366, height: 840 } }));
    if (expectedEpoch !== this.sessionEpoch) {
      this.browser = null;
      await browser.close().catch(() => {});
      throw new Error("浏览器驱动已关闭，已取消过期连接。");
    }
    this.context = ctx;
    this.bindContextPageTracking(ctx);
    const pages = ctx.pages().filter((p) => !p.isClosed());
    const page = pages[pages.length - 1] ?? (await ctx.newPage());
    if (expectedEpoch !== this.sessionEpoch) {
      this.browser = null;
      this.context = null;
      await browser.close().catch(() => {});
      throw new Error("浏览器驱动已关闭，已取消过期连接。");
    }
    this.page = page;
    this.lastActivityMs = Date.now();
    this.startMaintenanceTimers();
    return this.page;
  }

  private isBrowserConnected(): boolean {
    if (!this.browser) return false;
    if (typeof this.browser.isConnected === "function") {
      return this.browser.isConnected();
    }
    return true;
  }

  private async ensurePage(): Promise<import("playwright").Page> {
    this.lastActivityMs = Date.now();
    if (this.page && !this.page.isClosed() && this.isBrowserConnected()) {
      return this.page;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    const epoch = this.sessionEpoch;
    this.connectPromise = (async () => {
      // 1. 若租约与 CDP 连接仍存活，只是页面标签被关闭，直接复用当前上下文打开新页，绝不重复申请租约
      if (this.leaseId && this.context && this.isBrowserConnected()) {
        try {
          const pages = this.context.pages().filter((p) => !p.isClosed());
          this.page = pages[pages.length - 1] ?? (await this.context.newPage());
          this.lastActivityMs = Date.now();
          return this.page;
        } catch {
          // 降级进入重连路径
        }
      }

      // 2. 若租约仍在但 CDP 连接断开（如控制面蓝绿切流），先尝试按原 cdpWsUrl 原地重连同一槽位
      if (this.leaseId && this.cdpWsUrl) {
        const prevBrowser = this.browser;
        const reconnectUrl = this.cdpWsUrl;
        this.browser = null;
        this.context = null;
        this.page = null;
        await prevBrowser?.close().catch(() => {});
        if (epoch !== this.sessionEpoch) {
          throw new Error("浏览器驱动已关闭，已取消重连。");
        }
        try {
          return await this.attachBrowserOverCdp(reconnectUrl, epoch);
        } catch (reconnectErr) {
          if (epoch !== this.sessionEpoch) {
            throw reconnectErr;
          }
          // 原租约或槽位已不可达：先显式释放旧租约防止泄漏，再重新申请新租约
          const staleLeaseId = this.leaseId;
          this.leaseId = null;
          this.cdpWsUrl = null;
          this.vncUrl = undefined;
          this.inTakeover = false;
          this.stopMaintenanceTimers();
          if (staleLeaseId) {
            await this.postControl(
              `/internal/browser/leases/${encodeURIComponent(staleLeaseId)}/release`,
              {}
            ).catch(() => {});
          }
        }
      }

      if (epoch !== this.sessionEpoch) {
        throw new Error("浏览器驱动已关闭，已取消申请租约。");
      }

      // 3. 首次使用或旧租约不可恢复时，向中控申请新浏览器槽位租约
      const lease = await this.postControl<AcquiredLeaseResponse>(
        "/internal/browser/leases/acquire",
        {
          scopeKind: this.scope.scopeKind,
          scopeId: this.scope.scopeId,
          ...(this.scope.ticketId ? { ticketId: this.scope.ticketId } : {}),
          ...(this.scope.sessionId ? { sessionId: this.scope.sessionId } : {})
        }
      );

      // 若在等待 /acquire 期间驱动已被关闭，立刻释放刚拿到的新租约防止租约复活泄漏
      if (epoch !== this.sessionEpoch) {
        await this.postControl(
          `/internal/browser/leases/${encodeURIComponent(lease.leaseId)}/release`,
          {}
        ).catch(() => {});
        throw new Error("浏览器驱动已关闭，已释放并发申请的租约。");
      }

      this.leaseId = lease.leaseId;
      this.cdpWsUrl = lease.cdpWsUrl;
      this.vncUrl = lease.vncUrl;
      this.channel = lease.channel ?? "vnc";

      try {
        return await this.attachBrowserOverCdp(lease.cdpWsUrl, epoch);
      } catch (err) {
        const failedLeaseId = lease.leaseId;
        if (this.leaseId === failedLeaseId) {
          this.leaseId = null;
          this.cdpWsUrl = null;
          this.vncUrl = undefined;
          this.stopMaintenanceTimers();
        }
        await this.postControl(
          `/internal/browser/leases/${encodeURIComponent(failedLeaseId)}/release`,
          {}
        ).catch(() => {});
        throw err;
      }
    })().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  async navigate(url: string): Promise<BrowserActionResult> {
    const safeUrl = assertSafeBrowserNavigationUrl(url);
    const page = await this.ensurePage();
    await page.goto(safeUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    this.lastActivityMs = Date.now();
    const blocker = await this.detectBlocker();
    const screenshot = blocker.blocked
      ? (await page.screenshot({ type: "jpeg", quality: 80 })).toString("base64")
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
    this.lastActivityMs = Date.now();
    const blocker = await this.detectBlocker();
    return {
      url: page.url(),
      title: await page.title().catch(() => ""),
      textSummary: `已点击元素 ${selector}`,
      blocker: blocker.blocked ? blocker : undefined
    };
  }

  async type(selector: string, text: string): Promise<BrowserActionResult> {
    const page = await this.ensurePage();
    await page.fill(selector, text, { timeout: 10_000 });
    this.lastActivityMs = Date.now();
    return {
      url: page.url(),
      title: await page.title().catch(() => ""),
      textSummary: `已在 ${selector} 中输入文本`
    };
  }

  async scroll(deltaY: number, deltaX = 0): Promise<BrowserActionResult> {
    const page = await this.ensurePage();
    await page.mouse.wheel(deltaX, deltaY);
    this.lastActivityMs = Date.now();
    return {
      url: page.url(),
      title: await page.title().catch(() => ""),
      textSummary: `已滚动页面 (deltaX=${deltaX}, deltaY=${deltaY})`
    };
  }

  async pressKey(key: string): Promise<BrowserActionResult> {
    const page = await this.ensurePage();
    await page.keyboard.press(key);
    this.lastActivityMs = Date.now();
    const blocker = await this.detectBlocker();
    return {
      url: page.url(),
      title: await page.title().catch(() => ""),
      textSummary: `已按下按键 ${key}`,
      blocker: blocker.blocked ? blocker : undefined
    };
  }

  async waitFor(ms: number): Promise<BrowserActionResult> {
    const page = await this.ensurePage();
    const clamped = Math.max(100, Math.min(10_000, Math.trunc(ms)));
    await page.waitForTimeout(clamped);
    this.lastActivityMs = Date.now();
    return {
      url: page.url(),
      title: await page.title().catch(() => ""),
      textSummary: `已等待 ${clamped}ms`
    };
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
    this.lastActivityMs = Date.now();
    const format = options?.format ?? "jpeg";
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
    this.lastActivityMs = Date.now();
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

  async beginTakeover(
    reason: "captcha" | "login" | "mfa" | "manual",
    url?: string
  ): Promise<{
    leaseId?: string;
    vncUrl?: string;
    channel?: "vnc" | "cdp_screencast";
    screenshotBase64?: string;
    expiresAt?: string;
  }> {
    this.takeoverStarting = true;
    this.pendingTakeoverCancel = null;
    try {
      const page = await this.ensurePage();
      const epoch = this.sessionEpoch;
      const targetLeaseId = this.leaseId;
      if (!targetLeaseId) {
        throw new Error("无法开启人工接管：当前浏览器驱动未持有有效租约。");
      }
      const currentUrl = url?.trim() || page.url();
      const shot = await this.screenshot({ format: "jpeg", quality: 75 }).catch(() => undefined);
      if (epoch !== this.sessionEpoch || this.leaseId !== targetLeaseId || this.pendingTakeoverCancel) {
        throw new Error("人工接管在启动阶段已被取消或关闭。");
      }
      this.lastActivityMs = Date.now();
      let opened: {
        leaseId: string;
        vncUrl?: string;
        channel?: "vnc" | "cdp_screencast";
        expiresAt?: string;
      };
      try {
        opened = await this.postControl<{
          leaseId: string;
          vncUrl?: string;
          channel?: "vnc" | "cdp_screencast";
          expiresAt?: string;
        }>(`/internal/browser/leases/${encodeURIComponent(targetLeaseId)}/takeover/open`, {
          reason,
          url: currentUrl
        });
      } catch (err) {
        this.inTakeover = false;
        throw err;
      }
      // 若在 /takeover/open 耗时期间收到 endTakeover 或 close，立即补关接管防止卡死 inTakeover=true
      if (epoch !== this.sessionEpoch || this.leaseId !== targetLeaseId || this.pendingTakeoverCancel) {
        const cancelResolution = this.pendingTakeoverCancel ?? "aborted";
        this.inTakeover = false;
        await this.postControl(
          `/internal/browser/leases/${encodeURIComponent(targetLeaseId)}/takeover/close`,
          { resolution: cancelResolution }
        ).catch(() => {});
        throw new Error("人工接管在开启期间已被取消或驱动已关闭。");
      }
      this.inTakeover = true;
      if (opened.vncUrl) {
        this.vncUrl = opened.vncUrl;
      }
      if (opened.channel) {
        this.channel = opened.channel;
      }
      return {
        leaseId: opened.leaseId || targetLeaseId,
        vncUrl: this.vncUrl,
        channel: this.channel,
        screenshotBase64: shot?.base64,
        expiresAt: opened.expiresAt
      };
    } finally {
      this.takeoverStarting = false;
      this.pendingTakeoverCancel = null;
    }
  }

  async endTakeover(resolution: "resumed" | "aborted"): Promise<void> {
    if (this.takeoverStarting) {
      this.pendingTakeoverCancel = resolution;
    }
    const wasInTakeover = this.inTakeover;
    this.inTakeover = false;
    this.lastActivityMs = Date.now();
    if (!this.leaseId || !wasInTakeover) return;
    await this.postControl(
      `/internal/browser/leases/${encodeURIComponent(this.leaseId)}/takeover/close`,
      { resolution }
    ).catch(() => {});
  }

  async close(): Promise<void> {
    this.sessionEpoch += 1;
    if (this.takeoverStarting) {
      this.pendingTakeoverCancel = "aborted";
    }
    this.stopMaintenanceTimers();
    this.inTakeover = false;
    const activeLeaseId = this.leaseId;
    this.leaseId = null;
    this.cdpWsUrl = null;
    this.vncUrl = undefined;
    this.page = null;
    this.context = null;
    const activeBrowser = this.browser;
    this.browser = null;
    // 先通知中控释放租约（让槽位在浏览器仍存活时完整导出 storageState 落库），再断开本地 CDP 连接
    if (activeLeaseId) {
      await this.postControl(
        `/internal/browser/leases/${encodeURIComponent(activeLeaseId)}/release`,
        {}
      ).catch(() => {});
    }
    if (activeBrowser) {
      await activeBrowser.close().catch(() => {});
    }
  }
}
