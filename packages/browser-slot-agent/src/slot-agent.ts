import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import {
  startLocalEgressSsrfProxy,
  type DnsLookupFn,
  type LocalEgressSsrfProxy
} from "./ssrf-guard.js";

const STORAGE_SENTINEL_KEY = "__th_ss_init__";

/** Playwright StorageState 通用 JSON 结构（含 Cookies、localStorage 与 IndexedDB）。 */
export interface BrowserStorageState {
  cookies: Array<Record<string, unknown>>;
  origins: Array<Record<string, unknown>>;
}

/** 无鉴权健康探针摘要（严禁暴露 leaseId 等租户/业务敏感信息）。 */
export interface BrowserSlotHealthSnapshot {
  ok: boolean;
  slotId: string;
  status: "idle" | "leased" | "takeover";
  vncActive: boolean;
  xvfbActive: boolean;
  sessionsServed: number;
  rssBytes: number;
  startedAt: string;
}

/** 需鉴权的槽位详细状态快照（供控制平面内部对账使用）。 */
export interface BrowserSlotStatusSnapshot extends BrowserSlotHealthSnapshot {
  leaseId: string | null;
}

export interface BrowserSlotProcessController {
  ensureXvfb(display: string, width: number, height: number): Promise<void>;
  startVnc(display: string, vncPort: number, novncPort: number): Promise<void>;
  stopVnc(): Promise<void>;
  stopAll(): Promise<void>;
  isXvfbRunning(): boolean;
  isVncRunning(): boolean;
}

export interface BrowserSlotSessionHandle {
  /** 仅限槽位容器本机回环可达的 Chromium CDP WebSocket 地址（127.0.0.1）。 */
  cdpWsUrl: string;
  exportStorageState(): Promise<BrowserStorageState>;
  close(): Promise<void>;
}

export interface BrowserSlotLauncher {
  launch(input: {
    display: string;
    cdpPort: number;
    width: number;
    height: number;
    storageState?: BrowserStorageState;
    headless?: boolean;
    blockedLocalPorts?: readonly number[];
  }): Promise<BrowserSlotSessionHandle>;
}

export interface BrowserSlotAgentOptions {
  slotId?: string;
  host?: string;
  port?: number;
  display?: string;
  cdpPort?: number;
  vncPort?: number;
  novncPort?: number;
  internalToken?: string;
  /** 仅允许在非回环监听地址下跳过内部 Token 校验（默认 false，生产环境强制 fail-closed）。 */
  allowUnauthenticated?: boolean;
  advertiseHost?: string;
  /** 可选自定义本机 noVNC 上游 WebSocket 地址（主要用于自动化测试）。 */
  localVncWsUrl?: string;
  processController?: BrowserSlotProcessController;
  browserLauncher?: BrowserSlotLauncher;
}

export interface PlaywrightBrowserSlotLauncherOptions {
  headless?: boolean;
  allowlistHosts?: readonly string[];
  upstreamProxyUrl?: string;
  dnsLookup?: DnsLookupFn;
  blockedLocalPorts?: readonly number[];
  /** 禁用内置 SSRF 出网代理（仅限极特殊离线排障；生产默认始终开启）。 */
  disableEgressSsrfProxy?: boolean;
}

const MAX_PENDING_WS_BYTES = 1024 * 1024;

function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

function getRawDataByteLength(data: WebSocket.RawData): number {
  if (typeof data === "string") return Buffer.byteLength(data, "utf8");
  if (Buffer.isBuffer(data)) return data.length;
  if (Array.isArray(data)) return data.reduce((sum, b) => sum + b.length, 0);
  return data.byteLength;
}

function timingSafeTokenMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function waitForTcpPort(port: number, host = "127.0.0.1", timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const sock = net.createConnection({ port, host });
      sock.once("connect", () => {
        sock.destroy();
        resolve(true);
      });
      sock.once("error", () => {
        sock.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for TCP port ${host}:${port}`);
}

async function waitForCdpWebSocketUrl(cdpPort: number, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, {
        signal: AbortSignal.timeout(1_500)
      });
      if (res.ok) {
        const json = (await res.json()) as { webSocketDebuggerUrl?: string };
        if (typeof json.webSocketDebuggerUrl === "string" && json.webSocketDebuggerUrl.trim()) {
          return json.webSocketDebuggerUrl.trim();
        }
      }
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(
    `Timed out waiting for Chromium CDP endpoint on port ${cdpPort}: ${String(lastErr ?? "")}`
  );
}

async function killChildGracefully(proc: ChildProcess | null, timeoutMs = 3_000): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.killed) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      done();
    }, timeoutMs);
    proc.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    try {
      proc.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      done();
    }
  });
}

function sanitizeExportedStorageState(raw: BrowserStorageState | undefined): BrowserStorageState {
  const cookies = Array.isArray(raw?.cookies) ? raw.cookies : [];
  const rawOrigins = Array.isArray(raw?.origins) ? raw.origins : [];
  const origins: Array<Record<string, unknown>> = [];
  for (const item of rawOrigins) {
    if (!item || typeof item !== "object") continue;
    const lsRaw = Array.isArray(item.localStorage) ? item.localStorage : [];
    const localStorage = lsRaw.filter(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        (entry as { name?: unknown }).name !== STORAGE_SENTINEL_KEY
    );
    const idbRaw = Array.isArray(item.indexedDB) ? item.indexedDB : [];
    if (localStorage.length > 0 || idbRaw.length > 0) {
      origins.push({
        ...item,
        localStorage,
        ...(Array.isArray(item.indexedDB) ? { indexedDB: idbRaw } : {})
      });
    }
  }
  return { cookies, origins };
}

/**
 * 将历史 storageState（Cookies + localStorage + IndexedDB）无损注入持久化上下文：
 * - 优先使用 Playwright 1.65+ 原生 `context.setStorageState()`：内部以本地空页面拦截预热全部历史 Origin
 *   （避免未重访的历史 Origin 在下次导出时被抹除），并完整解码 IndexedDB `valueEncoded`/`keyEncoded`/`keyPathArray`；
 * - 仅在极少数不支持原生 API 的环境下回退到 Cookie + localStorage 恢复。
 * @author ding.shichen
 */
async function restoreStorageStateToContext(
  context: import("playwright").BrowserContext,
  storageState: BrowserStorageState
): Promise<void> {
  const cleaned = sanitizeExportedStorageState(storageState);
  if (cleaned.cookies.length === 0 && cleaned.origins.length === 0) return;

  const nativeSetStorageState = (
    context as unknown as {
      setStorageState?: (state: BrowserStorageState) => Promise<void>;
    }
  ).setStorageState;
  if (typeof nativeSetStorageState === "function") {
    try {
      await nativeSetStorageState.call(context, cleaned);
      return;
    } catch {
      // 某些历史脏条目格式异常时回退到逐项容错注入
    }
  }

  if (cleaned.cookies.length > 0) {
    const validCookies = cleaned.cookies.filter(
      (c) =>
        c &&
        typeof c === "object" &&
        typeof c.name === "string" &&
        typeof c.value === "string" &&
        (typeof c.url === "string" || typeof c.domain === "string")
    );
    if (validCookies.length > 0) {
      await context.addCookies(validCookies as never).catch(() => {});
    }
  }

  const origins = cleaned.origins.filter(
    (o) => o && typeof o === "object" && typeof o.origin === "string" && o.origin.length > 0
  );
  if (origins.length === 0) return;

  await context.addInitScript(
    (payload: { origins: Array<Record<string, unknown>>; sentinel: string }) => {
      try {
        const g = globalThis as unknown as {
          location?: { origin?: string };
          localStorage?: {
            getItem(key: string): string | null;
            setItem(key: string, value: string): void;
          };
        };
        const currentOrigin = g.location?.origin;
        const ls = g.localStorage;
        if (!currentOrigin || !ls) return;
        const matched = payload.origins.find((o) => o.origin === currentOrigin);
        if (!matched) return;
        if (ls.getItem(payload.sentinel) === "1") return;
        const lsItems = Array.isArray(matched.localStorage) ? matched.localStorage : [];
        for (const entry of lsItems) {
          if (
            entry &&
            typeof entry === "object" &&
            typeof (entry as { name?: unknown }).name === "string" &&
            typeof (entry as { value?: unknown }).value === "string"
          ) {
            const name = (entry as { name: string }).name;
            const value = (entry as { value: string }).value;
            if (name !== payload.sentinel && ls.getItem(name) === null) {
              ls.setItem(name, value);
            }
          }
        }
        ls.setItem(payload.sentinel, "1");
      } catch {
        // 忽略受限页面的存储异常
      }
    },
    { origins, sentinel: STORAGE_SENTINEL_KEY }
  );
}

/**
 * 槽位内原生图形与按需 VNC 进程控制器：
 * - 平时仅按需启动轻量 Xvfb；
 * - 人类接管时原地对同一 DISPLAY 拉起仅绑定 127.0.0.1 的 x11vnc + websockify；
 * - 接管结束立即销毁 VNC 推流进程，保留 Chromium 页面现场。
 * @author ding.shichen
 */
export class DefaultBrowserSlotProcessController implements BrowserSlotProcessController {
  private xvfbProc: ChildProcess | null = null;
  private xvfbDisplay: string | null = null;
  private xvfbSize: { width: number; height: number } | null = null;
  private vncProc: ChildProcess | null = null;
  private websockifyProc: ChildProcess | null = null;

  isXvfbRunning(): boolean {
    return Boolean(this.xvfbProc && this.xvfbProc.exitCode === null && !this.xvfbProc.killed);
  }

  isVncRunning(): boolean {
    return Boolean(
      this.vncProc &&
        this.vncProc.exitCode === null &&
        this.websockifyProc &&
        this.websockifyProc.exitCode === null
    );
  }

  private extractDisplayNumber(display: string): string | null {
    const match = /^:(\d+)/.exec(display.trim());
    return match ? match[1]! : null;
  }

  async ensureXvfb(display: string, width: number, height: number): Promise<void> {
    if (
      this.isXvfbRunning() &&
      this.xvfbDisplay === display &&
      this.xvfbSize?.width === width &&
      this.xvfbSize?.height === height
    ) {
      return;
    }
    if (this.isXvfbRunning()) {
      await this.stopAll();
    }

    const displayNum = this.extractDisplayNumber(display);
    if (displayNum !== null) {
      await fs.rm(`/tmp/.X${displayNum}-lock`, { force: true }).catch(() => {});
      await fs.rm(`/tmp/.X11-unix/X${displayNum}`, { force: true }).catch(() => {});
    }

    let spawnError: Error | null = null;
    const proc = spawn(
      "/usr/bin/Xvfb",
      [display, "-screen", "0", `${width}x${height}x24`, "-ac", "-nolisten", "tcp"],
      { stdio: "ignore" }
    );
    proc.on("error", (err) => {
      spawnError = err;
      if (this.xvfbProc === proc) {
        this.xvfbProc = null;
        this.xvfbDisplay = null;
        this.xvfbSize = null;
      }
    });
    proc.once("exit", () => {
      if (this.xvfbProc === proc) {
        this.xvfbProc = null;
        this.xvfbDisplay = null;
        this.xvfbSize = null;
      }
    });
    this.xvfbProc = proc;
    this.xvfbDisplay = display;
    this.xvfbSize = { width, height };

    if (displayNum !== null) {
      const sockPath = `/tmp/.X11-unix/X${displayNum}`;
      const deadline = Date.now() + 5_000;
      let ready = false;
      while (Date.now() < deadline) {
        if (spawnError) throw spawnError;
        if (!this.isXvfbRunning()) break;
        const exists = await fs
          .access(sockPath)
          .then(() => true)
          .catch(() => false);
        if (exists) {
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      if (!ready) {
        await this.stopAll().catch(() => {});
        throw new Error(`Xvfb failed to become ready on display ${display}`);
      }
      return;
    }

    await new Promise((r) => setTimeout(r, 250));
    if (spawnError) throw spawnError;
    if (!this.isXvfbRunning()) {
      throw new Error("Xvfb failed to start");
    }
  }

  async startVnc(display: string, vncPort: number, novncPort: number): Promise<void> {
    if (this.isVncRunning()) return;
    await this.stopVnc();

    try {
      let vncSpawnError: Error | null = null;
      const vnc = spawn(
        "/usr/bin/x11vnc",
        [
          "-display",
          display,
          "-forever",
          "-shared",
          "-rfbport",
          String(vncPort),
          "-nopw",
          "-localhost",
          "-noxdamage"
        ],
        { stdio: "ignore" }
      );
      vnc.on("error", (err) => {
        vncSpawnError = err;
        if (this.vncProc === vnc) this.vncProc = null;
      });
      vnc.once("exit", () => {
        if (this.vncProc === vnc) this.vncProc = null;
      });
      this.vncProc = vnc;
      await waitForTcpPort(vncPort, "127.0.0.1", 6_000);
      if (vncSpawnError) throw vncSpawnError;

      // 显式仅绑定 127.0.0.1，严禁对外暴露无鉴权 6080 端口；外部流量须经 14320 鉴权 WS 反代进入
      let wsSpawnError: Error | null = null;
      const ws = spawn(
        "/usr/bin/websockify",
        ["--web=/usr/share/novnc/", `127.0.0.1:${novncPort}`, `127.0.0.1:${vncPort}`],
        { stdio: "ignore" }
      );
      ws.on("error", (err) => {
        wsSpawnError = err;
        if (this.websockifyProc === ws) this.websockifyProc = null;
      });
      ws.once("exit", () => {
        if (this.websockifyProc === ws) this.websockifyProc = null;
      });
      this.websockifyProc = ws;
      await waitForTcpPort(novncPort, "127.0.0.1", 6_000);
      if (wsSpawnError) throw wsSpawnError;
    } catch (err) {
      await this.stopVnc().catch(() => {});
      throw err;
    }
  }

  async stopVnc(): Promise<void> {
    const ws = this.websockifyProc;
    const vnc = this.vncProc;
    this.websockifyProc = null;
    this.vncProc = null;
    await Promise.allSettled([killChildGracefully(ws, 2_000), killChildGracefully(vnc, 2_000)]);
  }

  async stopAll(): Promise<void> {
    await this.stopVnc();
    const xvfb = this.xvfbProc;
    this.xvfbProc = null;
    this.xvfbDisplay = null;
    this.xvfbSize = null;
    await killChildGracefully(xvfb, 2_000);
  }
}

/**
 * 默认 Playwright 持久化上下文 Chromium 启动器：
 * - 仅在 127.0.0.1 暴露 CDP（不依赖无效的 --remote-debugging-address=0.0.0.0）；
 * - 使用每租约独占临时 userDataDir 的 launchPersistentContext，保证 connectOverCDP 下 contexts()[0] 与新标签页完全共享登录态；
 * - 内置 127.0.0.1 强制出网 SSRF 安全代理（含 --proxy-bypass-list=<-loopback>），全量阻断 302 跳转、JS 跳转与 DNS 重绑定；
 * - 导出 storageState 时支持 IndexedDB，并自动过滤哨兵键。
 * @author ding.shichen
 */
export class PlaywrightBrowserSlotLauncher implements BrowserSlotLauncher {
  private readonly options: PlaywrightBrowserSlotLauncherOptions;

  constructor(options: PlaywrightBrowserSlotLauncherOptions = {}) {
    this.options = options;
  }

  async launch(input: {
    display: string;
    cdpPort: number;
    width: number;
    height: number;
    storageState?: BrowserStorageState;
    headless?: boolean;
    blockedLocalPorts?: readonly number[];
  }): Promise<BrowserSlotSessionHandle> {
    const pw = await import("playwright");
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-browser-slot-"));
    let egressProxy: LocalEgressSsrfProxy | null = null;
    let context: import("playwright").BrowserContext | null = null;

    try {
      if (!this.options.disableEgressSsrfProxy) {
        const blockedLocalPorts = [
          input.cdpPort,
          ...(this.options.blockedLocalPorts ?? []),
          ...(input.blockedLocalPorts ?? [])
        ];
        egressProxy = await startLocalEgressSsrfProxy({
          allowlistHosts: this.options.allowlistHosts,
          dnsLookup: this.options.dnsLookup,
          upstreamProxyUrl: this.options.upstreamProxyUrl ?? process.env.BROWSER_EGRESS_HTTP_PROXY,
          blockedLocalPorts
        });
      }

      const headless = input.headless ?? this.options.headless ?? false;
      const args = [
        `--remote-debugging-port=${input.cdpPort}`,
        `--window-size=${input.width},${input.height}`,
        "--window-position=0,0",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
        "--no-first-run",
        "--no-default-browser-check",
        ...(egressProxy
          ? [
              `--proxy-server=${egressProxy.proxyUrl}`,
              "--proxy-bypass-list=<-loopback>",
              "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
              "--webrtc-ip-handling-policy=disable_non_proxied_udp"
            ]
          : [])
      ];

      context = await pw.chromium.launchPersistentContext(userDataDir, {
        headless,
        viewport: { width: input.width, height: input.height },
        env: { ...process.env, DISPLAY: input.display },
        args
      });

      if (input.storageState) {
        await restoreStorageStateToContext(context, input.storageState);
      }

      if (context.pages().length === 0) {
        await context.newPage();
      }

      const cdpWsUrl = await waitForCdpWebSocketUrl(input.cdpPort, 15_000);
      const activeContext = context;

      return {
        cdpWsUrl,
        exportStorageState: async () => {
          let raw: BrowserStorageState | undefined;
          try {
            raw = (await activeContext.storageState({
              indexedDB: true
            } as never)) as unknown as BrowserStorageState;
          } catch {
            raw = (await activeContext.storageState()) as unknown as BrowserStorageState;
          }
          return sanitizeExportedStorageState(raw);
        },
        close: async () => {
          await activeContext.close().catch(() => {});
          await egressProxy?.close().catch(() => {});
          await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
        }
      };
    } catch (err) {
      await context?.close().catch(() => {});
      await egressProxy?.close().catch(() => {});
      await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = 8 * 1024 * 1024
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("Request body exceeds maximum size");
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

function rejectUpgrade(socket: import("node:stream").Duplex, statusCode: number, text: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`
    );
  } catch {
    // ignore
  }
  socket.destroy();
}

/**
 * 独立弹性浏览器池槽位代理服务（browser-slot-agent）：
 * - 容器内仅 14320 端口对外暴露，CDP (9222) 与 noVNC (6080) 均收口至 127.0.0.1；
 * - 通过 14320 端口上的强鉴权 WebSocket 反代（/internal/cdp/:leaseId 与 /internal/vnc/:leaseId）统一承载流量；
 * - 管理单槽位懒启动 Xvfb、有头 Chromium 持久化会话、登录态注入/导出与按需 VNC 接管。
 * @author ding.shichen
 */
export class BrowserSlotAgent {
  private readonly slotId: string;
  private readonly host: string;
  private readonly port: number;
  private readonly display: string;
  private readonly cdpPort: number;
  private readonly vncPort: number;
  private readonly novncPort: number;
  private readonly internalToken?: string;
  private readonly allowUnauthenticated: boolean;
  private readonly advertiseHost: string;
  private readonly localVncWsUrl?: string;
  private readonly processController: BrowserSlotProcessController;
  private readonly browserLauncher: BrowserSlotLauncher;
  private readonly startedAt = new Date().toISOString();

  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private activeLeaseId: string | null = null;
  private activeSession: BrowserSlotSessionHandle | null = null;
  private sessionsServed = 0;
  private opLock: Promise<void> = Promise.resolve();
  private readonly activeCdpCleanups = new Set<() => void>();
  private readonly activeVncCleanups = new Set<() => void>();

  constructor(options: BrowserSlotAgentOptions = {}) {
    this.slotId =
      options.slotId ?? process.env.BROWSER_SLOT_ID ?? `slot-${crypto.randomBytes(4).toString("hex")}`;
    this.host = options.host ?? process.env.BROWSER_SLOT_HOST ?? "0.0.0.0";
    this.port = options.port ?? Number(process.env.BROWSER_SLOT_PORT ?? 14320);
    this.display = options.display ?? process.env.DISPLAY ?? ":99";
    this.cdpPort = options.cdpPort ?? Number(process.env.BROWSER_SLOT_CDP_PORT ?? 9222);
    this.vncPort = options.vncPort ?? Number(process.env.BROWSER_SLOT_VNC_PORT ?? 5900);
    this.novncPort = options.novncPort ?? Number(process.env.BROWSER_SLOT_NOVNC_PORT ?? 6080);
    this.internalToken =
      (options.internalToken ?? process.env.BROWSER_SLOT_INTERNAL_TOKEN)?.trim() || undefined;
    this.allowUnauthenticated = options.allowUnauthenticated === true;
    this.advertiseHost =
      options.advertiseHost ?? process.env.BROWSER_SLOT_ADVERTISE_HOST ?? "127.0.0.1";
    this.localVncWsUrl = options.localVncWsUrl?.trim() || undefined;
    this.processController = options.processController ?? new DefaultBrowserSlotProcessController();
    this.browserLauncher = options.browserLauncher ?? new PlaywrightBrowserSlotLauncher();
  }

  private getBoundPort(): number {
    const addr = this.server?.address();
    if (typeof addr === "object" && addr && typeof addr.port === "number" && addr.port > 0) {
      return addr.port;
    }
    return this.port;
  }

  private buildProxyCdpUrl(leaseId: string): string {
    return `ws://${this.advertiseHost}:${this.getBoundPort()}/internal/cdp/${encodeURIComponent(leaseId)}`;
  }

  private buildProxyVncUrl(leaseId: string): string {
    return `ws://${this.advertiseHost}:${this.getBoundPort()}/internal/vnc/${encodeURIComponent(leaseId)}`;
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opLock.then(fn, fn);
    this.opLock = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private closeAllVncTunnels(): void {
    for (const fn of [...this.activeVncCleanups]) {
      fn();
    }
    this.activeVncCleanups.clear();
  }

  private closeAllCdpTunnels(): void {
    for (const fn of [...this.activeCdpCleanups]) {
      fn();
    }
    this.activeCdpCleanups.clear();
  }

  getHealth(): BrowserSlotHealthSnapshot {
    const vncActive = this.processController.isVncRunning();
    const status: BrowserSlotHealthSnapshot["status"] = this.activeLeaseId
      ? vncActive
        ? "takeover"
        : "leased"
      : "idle";
    return {
      ok: true,
      slotId: this.slotId,
      status,
      vncActive,
      xvfbActive: this.processController.isXvfbRunning(),
      sessionsServed: this.sessionsServed,
      rssBytes: process.memoryUsage().rss,
      startedAt: this.startedAt
    };
  }

  getStatus(): BrowserSlotStatusSnapshot {
    return {
      ...this.getHealth(),
      leaseId: this.activeLeaseId
    };
  }

  private checkAuth(req: IncomingMessage): boolean {
    if (!this.internalToken) return true;
    const raw = req.headers["x-browser-slot-token"];
    const provided = Array.isArray(raw) ? raw[0] : raw;
    if (!provided || typeof provided !== "string") return false;
    return timingSafeTokenMatch(this.internalToken, provided.trim());
  }

  private handleUpgrade(
    req: IncomingMessage,
    socket: import("node:stream").Duplex,
    head: Buffer
  ): void {
    if (!this.wss) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }
    if (!this.checkAuth(req)) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }

    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
    const cdpMatch = /^\/internal\/cdp\/([^/]+)$/.exec(urlPath);
    const vncMatch = /^\/internal\/vnc\/([^/]+)$/.exec(urlPath);

    if (!cdpMatch && !vncMatch) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    const targetLeaseId = decodeURIComponent((cdpMatch ?? vncMatch)![1]!);
    if (!this.activeLeaseId || !this.activeSession) {
      rejectUpgrade(socket, 404, "No Active Session");
      return;
    }
    if (targetLeaseId !== this.activeLeaseId) {
      rejectUpgrade(socket, 409, "Lease Mismatch");
      return;
    }

    let upstreamUrl: string;
    let tunnelSet: Set<() => void>;
    if (cdpMatch) {
      upstreamUrl = this.activeSession.cdpWsUrl;
      tunnelSet = this.activeCdpCleanups;
    } else {
      if (!this.processController.isVncRunning()) {
        rejectUpgrade(socket, 409, "Takeover Not Active");
        return;
      }
      upstreamUrl = this.localVncWsUrl ?? `ws://127.0.0.1:${this.novncPort}`;
      tunnelSet = this.activeVncCleanups;
    }

    const expectedSession = this.activeSession;
    this.wss.handleUpgrade(req, socket, head, (clientWs) => {
      // 二次校验：防止 upgrade 握手回调期间发生租约切换或接管关闭
      if (
        this.activeLeaseId !== targetLeaseId ||
        this.activeSession !== expectedSession ||
        (vncMatch && !this.processController.isVncRunning())
      ) {
        clientWs.close(4409, "Session state changed");
        return;
      }

      const pending: Array<{ data: WebSocket.RawData; isBinary: boolean }> = [];
      let pendingBytes = 0;
      let closed = false;
      let upstream: WebSocket | null = null;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        tunnelSet.delete(cleanup);
        try {
          if (upstream && upstream.readyState === WebSocket.OPEN) upstream.close();
          else if (upstream && upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
        } catch {
          // ignore
        }
        try {
          if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
        } catch {
          // ignore
        }
      };
      tunnelSet.add(cleanup);

      clientWs.on("message", (data, isBinary) => {
        if (upstream && upstream.readyState === WebSocket.OPEN) {
          upstream.send(data, { binary: isBinary });
        } else if (!closed) {
          pendingBytes += getRawDataByteLength(data);
          if (pendingBytes > MAX_PENDING_WS_BYTES) {
            cleanup();
            return;
          }
          pending.push({ data, isBinary });
        }
      });
      clientWs.on("close", cleanup);
      clientWs.on("error", cleanup);

      try {
        const subprotocols = clientWs.protocol ? [clientWs.protocol] : undefined;
        upstream = subprotocols ? new WebSocket(upstreamUrl, subprotocols) : new WebSocket(upstreamUrl);
      } catch {
        cleanup();
        return;
      }

      upstream.on("open", () => {
        while (pending.length > 0 && upstream?.readyState === WebSocket.OPEN) {
          const frame = pending.shift()!;
          upstream.send(frame.data, { binary: frame.isBinary });
        }
      });
      upstream.on("message", (data, isBinary) => {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(data, { binary: isBinary });
        }
      });
      upstream.on("close", cleanup);
      upstream.on("error", cleanup);
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";

    if (method === "GET" && urlPath === "/internal/health") {
      sendJson(res, 200, this.getHealth());
      return;
    }

    if (!this.checkAuth(req)) {
      sendJson(res, 401, { error: "Unauthorized browser slot request" });
      return;
    }

    if (method === "GET" && urlPath === "/internal/status") {
      sendJson(res, 200, this.getStatus());
      return;
    }

    try {
      if (method === "POST" && urlPath === "/internal/session/open") {
        const body = await readJsonBody(req);
        const leaseId = typeof body.leaseId === "string" ? body.leaseId.trim() : "";
        if (!leaseId) {
          sendJson(res, 400, { error: "leaseId is required" });
          return;
        }
        const width =
          typeof body.width === "number" && body.width >= 640 ? Math.trunc(body.width) : 1366;
        const height =
          typeof body.height === "number" && body.height >= 480 ? Math.trunc(body.height) : 840;
        const storageState =
          body.storageState && typeof body.storageState === "object"
            ? (body.storageState as BrowserStorageState)
            : undefined;
        const force = body.force === true;

        const result = await this.withLock(async () => {
          if (this.activeLeaseId && this.activeLeaseId !== leaseId) {
            if (!force) {
              return { conflict: true as const, currentLeaseId: this.activeLeaseId };
            }
            this.closeAllVncTunnels();
            this.closeAllCdpTunnels();
            await this.processController.stopVnc();
            await this.activeSession?.close().catch(() => {});
            this.activeSession = null;
            this.activeLeaseId = null;
          }
          if (this.activeLeaseId === leaseId && this.activeSession) {
            return {
              conflict: false as const,
              leaseId,
              cdpWsUrl: this.buildProxyCdpUrl(leaseId),
              status: this.processController.isVncRunning() ? "takeover" : "leased"
            };
          }

          await this.processController.ensureXvfb(this.display, width, height);
          const session = await this.browserLauncher.launch({
            display: this.display,
            cdpPort: this.cdpPort,
            width,
            height,
            storageState,
            blockedLocalPorts: [this.cdpPort, this.vncPort, this.novncPort, this.getBoundPort()]
          });
          this.activeLeaseId = leaseId;
          this.activeSession = session;
          this.sessionsServed += 1;
          return {
            conflict: false as const,
            leaseId,
            cdpWsUrl: this.buildProxyCdpUrl(leaseId),
            status: "leased"
          };
        });

        if (result.conflict) {
          sendJson(res, 409, {
            error: `Slot already leased by ${result.currentLeaseId}`,
            currentLeaseId: result.currentLeaseId
          });
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && urlPath === "/internal/takeover/open") {
        const body = await readJsonBody(req);
        const leaseId = typeof body.leaseId === "string" ? body.leaseId.trim() : "";
        if (!leaseId) {
          sendJson(res, 400, { error: "leaseId is required" });
          return;
        }
        const result = await this.withLock(async () => {
          if (!this.activeLeaseId || !this.activeSession) {
            return { error: "No active browser session in slot", status: 404 as const };
          }
          if (leaseId !== this.activeLeaseId) {
            return { error: "leaseId mismatch", status: 409 as const };
          }
          await this.processController.startVnc(this.display, this.vncPort, this.novncPort);
          return {
            status: 200 as const,
            leaseId: this.activeLeaseId,
            vncWsUrl: this.buildProxyVncUrl(this.activeLeaseId),
            vncActive: true
          };
        });
        if ("error" in result) {
          sendJson(res, result.status, { error: result.error });
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && urlPath === "/internal/takeover/close") {
        const body = await readJsonBody(req);
        const leaseId = typeof body.leaseId === "string" ? body.leaseId.trim() : "";
        if (!leaseId) {
          sendJson(res, 400, { error: "leaseId is required" });
          return;
        }
        const result = await this.withLock(async () => {
          if (this.activeLeaseId && leaseId !== this.activeLeaseId) {
            return { error: "leaseId mismatch", status: 409 as const };
          }
          this.closeAllVncTunnels();
          await this.processController.stopVnc();
          const storageState = this.activeSession
            ? await this.activeSession.exportStorageState().catch(() => undefined)
            : undefined;
          return {
            status: 200 as const,
            leaseId: this.activeLeaseId,
            vncActive: false,
            ...(storageState ? { storageState } : {})
          };
        });
        if ("error" in result) {
          sendJson(res, result.status, { error: result.error });
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && urlPath === "/internal/session/export-state") {
        const body = await readJsonBody(req);
        const leaseId = typeof body.leaseId === "string" ? body.leaseId.trim() : "";
        if (!leaseId) {
          sendJson(res, 400, { error: "leaseId is required" });
          return;
        }
        const result = await this.withLock(async () => {
          if (!this.activeLeaseId || !this.activeSession) {
            return { error: "No active browser session", status: 404 as const };
          }
          if (leaseId !== this.activeLeaseId) {
            return { error: "leaseId mismatch", status: 409 as const };
          }
          const storageState = await this.activeSession.exportStorageState();
          return { status: 200 as const, leaseId: this.activeLeaseId, storageState };
        });
        if ("error" in result) {
          sendJson(res, result.status, { error: result.error });
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && urlPath === "/internal/session/close") {
        const body = await readJsonBody(req);
        const leaseId = typeof body.leaseId === "string" ? body.leaseId.trim() : "";
        const force = body.force === true;
        if (!force && !leaseId) {
          sendJson(res, 400, { error: "leaseId is required unless force=true" });
          return;
        }
        const result = await this.withLock(async () => {
          if (!force && this.activeLeaseId && leaseId !== this.activeLeaseId) {
            return { error: "leaseId mismatch", status: 409 as const };
          }
          this.closeAllVncTunnels();
          this.closeAllCdpTunnels();
          await this.processController.stopVnc();
          const storageState = this.activeSession
            ? await this.activeSession.exportStorageState().catch(() => undefined)
            : undefined;
          await this.activeSession?.close().catch(() => {});
          const closedLeaseId = this.activeLeaseId;
          this.activeSession = null;
          this.activeLeaseId = null;
          return {
            status: 200 as const,
            leaseId: closedLeaseId,
            sessionsServed: this.sessionsServed,
            ...(storageState ? { storageState } : {})
          };
        });
        if ("error" in result) {
          sendJson(res, result.status, { error: result.error });
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  async listen(): Promise<{ host: string; port: number; url: string }> {
    if (!this.internalToken && !this.allowUnauthenticated && !isLoopbackBindHost(this.host)) {
      throw new Error(
        `BrowserSlotAgent refuses to bind non-loopback address (${this.host}) without BROWSER_SLOT_INTERNAL_TOKEN.`
      );
    }
    if (this.server) {
      const boundPort = this.getBoundPort();
      return {
        host: this.host,
        port: boundPort,
        url: `http://${this.host === "0.0.0.0" ? "127.0.0.1" : this.host}:${boundPort}`
      };
    }
    this.wss = new WebSocketServer({ noServer: true });
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.port, this.host, () => resolve());
    });
    const boundPort = this.getBoundPort();
    const hostDisplay = this.host === "0.0.0.0" ? "127.0.0.1" : this.host;
    return { host: this.host, port: boundPort, url: `http://${hostDisplay}:${boundPort}` };
  }

  async close(): Promise<void> {
    await this.withLock(async () => {
      this.closeAllVncTunnels();
      this.closeAllCdpTunnels();
      await this.processController.stopAll().catch(() => {});
      await this.activeSession?.close().catch(() => {});
      this.activeSession = null;
      this.activeLeaseId = null;
    });
    if (this.wss) {
      const wss = this.wss;
      this.wss = null;
      wss.close();
    }
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
}
