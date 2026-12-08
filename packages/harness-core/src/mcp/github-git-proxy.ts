import crypto from "node:crypto";
import http from "node:http";
import { Readable } from "node:stream";
import {
  DEFAULT_GITHUB_GIT_BASE_URL,
  type IShellDriver,
  type ShellExecuteOptions,
  type ShellExecuteResult
} from "@tracking-harness/protocol";
import { redactSensitiveText } from "../trace/redaction.js";

/** 为一条 GitHub Git 代理登记动态认证、失效上报和上游地址。 */
export interface GitHubGitProxyRouteOptions {
  /** 动态解析当前用户 GitHub 认证头（如 `Bearer xxx`），仅在代理进程内存中使用。 */
  resolveAuthHeader: () => Promise<string | null>;
  /** 当上游 GitHub 返回 401 时上报授权失效。 */
  reportExpired?: (reason: string) => Promise<void>;
  /** 上游 GitHub Git 源站（默认 `https://github.com`，测试或企业版可覆写）。 */
  upstreamBaseUrl?: string;
  /** 可选自定义 fetch 实现（用于单测拦截）。 */
  fetchImpl?: typeof fetch;
}

/** 已登记的本地 Git 代理地址，用完后调用 `dispose` 释放这条路由。 */
export interface GitHubGitProxyRouteHandle {
  routeKey: string;
  /** 形如 `http://127.0.0.1:<port>/gh-git/<routeKey>`（不含尾斜杠）。 */
  proxyBaseUrl: string;
  dispose: () => Promise<void>;
}

interface ActiveGitProxyRoute {
  resolveAuthHeader: () => Promise<string | null>;
  reportExpired?: (reason: string) => Promise<void>;
  upstreamBaseUrl: string;
  upstreamOrigin: string;
  fetchImpl: typeof fetch;
}

const ALLOWED_GIT_PATH_RE =
  /^\/gh-git\/([a-f0-9]{32,64})\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?(?:\.git)?)\/(info\/refs|git-upload-pack|git-receive-pack)$/;
const ALLOWED_GIT_SERVICES = new Set(["git-upload-pack", "git-receive-pack"]);
const FORWARDED_REQ_HEADERS = [
  "accept",
  "content-type",
  "content-encoding",
  "git-protocol",
  "accept-encoding"
] as const;
const BLOCKED_RESP_HEADERS = new Set([
  "set-cookie",
  "authorization",
  "proxy-authorization",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length"
]);

function hasUnsafeRawPath(rawUrl: string): boolean {
  const pathPart = rawUrl.split("?")[0] ?? "";
  if (
    !pathPart ||
    pathPart.includes("..") ||
    pathPart.includes("\\") ||
    pathPart.includes("@") ||
    pathPart.includes("\0") ||
    /%2e|%2f|%5c|%00|%40/i.test(pathPart)
  ) {
    return true;
  }
  return false;
}

function normalizeUpstreamGitBaseUrl(raw?: string): { baseUrl: string; origin: string } {
  const candidate = (raw?.trim() || DEFAULT_GITHUB_GIT_BASE_URL).replace(/\/+$/, "");
  const parsed = new URL(candidate);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported GitHub git upstream protocol: ${parsed.protocol}`);
  }
  return {
    baseUrl: `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`,
    origin: parsed.origin
  };
}

function extractRawTokenFromAuthHeader(authHeader: string | null): string | null {
  if (!authHeader) return null;
  const trimmed = authHeader.trim();
  if (!trimmed) return null;
  const stripped = trimmed.replace(/^(?:Bearer|token)\s+/i, "").trim();
  return stripped || null;
}

async function readIncomingBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks);
}

/**
 * 进程内回环 Git Smart HTTP 认证代理：
 * - 仅监听 `127.0.0.1` 临时端口，严格按单次 Run / Bot Worker 生命周期注册与注销一次性随机路由；
 * - 仅放行 Git Smart HTTP 协议路径（`info/refs`、`git-upload-pack`、`git-receive-pack`），阻断任意 API/SSRF 反射；
 * - 认证凭据仅在 `harness-core` 主进程内存按需向中控解析并注入上游请求，沙箱 Shell 子进程与文件系统全程零明文 Token。
 *
 * @author ding.shichen
 */
export class GitHubGitProxy {
  private server: http.Server | null = null;
  private listenPromise: Promise<number> | null = null;
  private boundPort: number | null = null;
  private readonly routes = new Map<string, ActiveGitProxyRoute>();

  /** 确保本机回环代理已经监听，多个路由共用同一个临时端口。 */
  private async ensureListening(): Promise<number> {
    if (this.boundPort !== null && this.server?.listening) {
      return this.boundPort;
    }
    if (this.listenPromise) {
      return this.listenPromise;
    }
    this.listenPromise = new Promise<number>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });
      server.on("error", (err) => {
        if (this.server === server) {
          this.server = null;
          this.boundPort = null;
        }
        this.listenPromise = null;
        reject(err);
      });
      server.listen(0, "127.0.0.1", () => {
        server.unref();
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          server.close();
          this.listenPromise = null;
          reject(new Error("Failed to bind loopback GitHub Git proxy"));
          return;
        }
        this.server = server;
        this.boundPort = addr.port;
        this.listenPromise = null;
        resolve(addr.port);
      });
    });
    return this.listenPromise;
  }

  /** 所有路由都释放后关闭监听，避免空代理一直占着端口。 */
  private async maybeStopServerIfIdle(): Promise<void> {
    if (this.routes.size > 0 || !this.server) return;
    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    this.listenPromise = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  /** 为一次运行登记随机路由，调用方拿到的地址里不包含 GitHub 凭据。 */
  async registerRoute(options: GitHubGitProxyRouteOptions): Promise<GitHubGitProxyRouteHandle> {
    const { baseUrl, origin } = normalizeUpstreamGitBaseUrl(options.upstreamBaseUrl);
    const routeKey = crypto.randomBytes(24).toString("hex");
    this.routes.set(routeKey, {
      resolveAuthHeader: options.resolveAuthHeader,
      reportExpired: options.reportExpired,
      upstreamBaseUrl: baseUrl,
      upstreamOrigin: origin,
      fetchImpl: options.fetchImpl ?? fetch
    });

    let port: number;
    try {
      port = await this.ensureListening();
    } catch (err) {
      this.routes.delete(routeKey);
      throw err;
    }

    let disposed = false;
    return {
      routeKey,
      proxyBaseUrl: `http://127.0.0.1:${port}/gh-git/${routeKey}`,
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        this.routes.delete(routeKey);
        await this.maybeStopServerIfIdle();
      }
    };
  }

  /** 清掉全部路由并关闭代理，进程退出或引擎停止时使用。 */
  async close(): Promise<void> {
    this.routes.clear();
    await this.maybeStopServerIfIdle();
  }

  /** 只转发合法的 Git 读写路径，并在上游拒绝认证时上报失效。 */
  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const rawUrl = req.url ?? "";
    if (hasUnsafeRawPath(rawUrl)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }

    const match = ALLOWED_GIT_PATH_RE.exec(parsedUrl.pathname);
    if (!match) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden: non-Git path");
      return;
    }

    const [, routeKey, owner, repo, gitEndpoint] = match;
    if (!routeKey || !owner || !repo || !gitEndpoint || owner === "." || owner === ".." || repo === "." || repo === "..") {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    const route = this.routes.get(routeKey);
    if (!route) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Route expired");
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (gitEndpoint === "info/refs") {
      if (method !== "GET") {
        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Method Not Allowed");
        return;
      }
      const service = parsedUrl.searchParams.get("service");
      if (service && !ALLOWED_GIT_SERVICES.has(service)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden Git service");
        return;
      }
    } else if (method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    let rawToken: string | null = null;
    try {
      const authHeader = await route.resolveAuthHeader();
      rawToken = extractRawTokenFromAuthHeader(authHeader);
    } catch {
      rawToken = null;
    }

    if (!rawToken) {
      res.writeHead(401, {
        "Content-Type": "text/plain; charset=utf-8",
        "WWW-Authenticate": 'Basic realm="GitHub"'
      });
      res.end("GitHub connection is unavailable or expired");
      return;
    }

    const basicAuth = `Basic ${Buffer.from(`x-access-token:${rawToken}`, "utf8").toString("base64")}`;
    const headers: Record<string, string> = {
      Authorization: basicAuth,
      "User-Agent":
        typeof req.headers["user-agent"] === "string" && req.headers["user-agent"].trim()
          ? req.headers["user-agent"].trim()
          : "git/tracking-harness-proxy"
    };
    for (const key of FORWARDED_REQ_HEADERS) {
      const val = req.headers[key];
      if (typeof val === "string" && val.trim()) {
        headers[key] = val;
      }
    }

    const body = method === "POST" ? await readIncomingBody(req) : undefined;
    let targetUrl = `${route.upstreamBaseUrl}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${gitEndpoint}${parsedUrl.search}`;

    try {
      let upstreamResp: Response | null = null;
      // 最多跟随 2 次同源重定向（如仓库无 .git 后缀跳转 .git），绝不向第三方主机泄露凭据
      for (let hop = 0; hop < 3; hop += 1) {
        upstreamResp = await route.fetchImpl(targetUrl, {
          method,
          headers,
          body: body ? new Uint8Array(body) : undefined,
          redirect: "manual"
        });
        if (
          upstreamResp.status >= 300 &&
          upstreamResp.status < 400 &&
          upstreamResp.headers.get("location")
        ) {
          const nextUrl = new URL(upstreamResp.headers.get("location")!, targetUrl);
          if (nextUrl.origin !== route.upstreamOrigin) {
            res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Blocked cross-origin Git redirect");
            return;
          }
          targetUrl = nextUrl.toString();
          continue;
        }
        break;
      }

      if (!upstreamResp) {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Upstream GitHub response unavailable");
        return;
      }

      if (upstreamResp.status === 401) {
        await route.reportExpired?.("GitHub Git HTTP 认证失败 (401)").catch(() => {});
      }

      const outHeaders: Record<string, string> = {};
      upstreamResp.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (!BLOCKED_RESP_HEADERS.has(lower)) {
          outHeaders[lower] = value;
        }
      });
      res.writeHead(upstreamResp.status, outHeaders);

      if (upstreamResp.body) {
        const nodeStream = Readable.fromWeb(
          upstreamResp.body as Parameters<typeof Readable.fromWeb>[0]
        );
        nodeStream.on("error", () => {
          if (!res.writableEnded) res.end();
        });
        nodeStream.pipe(res);
      } else {
        const buf = Buffer.from(await upstreamResp.arrayBuffer());
        res.end(buf);
      }
    } catch (err) {
      const safeMsg = redactSensitiveText(err instanceof Error ? err.message : String(err));
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      }
      if (!res.writableEnded) {
        res.end(`GitHub Git proxy error: ${safeMsg}`);
      }
    }
  }
}

/**
 * 构造不覆盖宿主现有 `GIT_CONFIG_*` 的追加环境变量，将 `https://github.com/` 临时重定向至回环代理。
 * 保留 `git@github.com:` 与 `ssh://` 原状，不影响开发者本机 SSH Key。
 *
 * @author ding.shichen
 */
export function buildGitHubProxyEnv(
  proxyBaseUrl: string,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  extraEnv?: Readonly<Record<string, string>>
): Record<string, string> {
  const mergedInput: Record<string, string | undefined> = { ...baseEnv, ...extraEnv };
  const rawCount = mergedInput.GIT_CONFIG_COUNT;
  const parsedCount = rawCount ? Number.parseInt(rawCount, 10) : 0;
  const startIdx = Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : 0;
  const cleanProxy = proxyBaseUrl.replace(/\/+$/, "");

  const out: Record<string, string> = {
    ...(extraEnv ?? {}),
    GIT_TERMINAL_PROMPT: extraEnv?.GIT_TERMINAL_PROMPT ?? "0",
    GIT_CONFIG_COUNT: String(startIdx + 1),
    [`GIT_CONFIG_KEY_${startIdx}`]: `url.${cleanProxy}/.insteadOf`,
    [`GIT_CONFIG_VALUE_${startIdx}`]: "https://github.com/"
  };
  return out;
}

/**
 * 包装底层 `IShellDriver`，为本次 Run / Worker 注入零明文 GitHub Git 回环代理环境并对命令输出执行凭据脱敏。
 *
 * @author ding.shichen
 */
export function wrapShellDriverWithGitHubProxy(
  baseShell: IShellDriver,
  proxyBaseUrl: string
): IShellDriver {
  return {
    id: baseShell.id,
    async execute(command: string, options: ShellExecuteOptions = {}): Promise<ShellExecuteResult> {
      const nextEnv = buildGitHubProxyEnv(proxyBaseUrl, process.env, options.env);
      const result = await baseShell.execute(command, {
        ...options,
        env: nextEnv,
        ...(options.onOutput
          ? {
              onOutput: (stream, chunk) => {
                options.onOutput?.(stream, redactSensitiveText(chunk));
              }
            }
          : {})
      });
      return {
        ...result,
        output: redactSensitiveText(result.output)
      };
    },
    ...(baseShell.spawnPty ? { spawnPty: baseShell.spawnPty.bind(baseShell) } : {})
  };
}
