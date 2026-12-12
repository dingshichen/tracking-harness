import dns from "node:dns/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";

/**
 * 浏览器出网 SSRF 安全校验与本地强制代理：
 * - 统一识别 IPv4 私网/回环/元数据/保留段与 IPv6（含 IPv4-mapped 各种压缩/展开写法）；
 * - 执行 DNS 解析并校验全部解析 IP，直接按校验通过的 IP 建连，从根源阻断 302 跳转、JS 跳转与 DNS Rebinding。
 * @author ding.shichen
 */

export class BrowserSsrfBlockedError extends Error {
  readonly code: "INVALID_BROWSER_URL" | "DISALLOWED_BROWSER_PROTOCOL" | "BROWSER_SSRF_BLOCKED";
  readonly statusCode: number;

  constructor(
    statusCode: number,
    code: "INVALID_BROWSER_URL" | "DISALLOWED_BROWSER_PROTOCOL" | "BROWSER_SSRF_BLOCKED",
    message: string
  ) {
    super(message);
    this.name = "BrowserSsrfBlockedError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function buildAllowlistSet(extraAllowlistHosts?: readonly string[]): Set<string> {
  const envAllow = (process.env.BROWSER_SSRF_ALLOWLIST_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return new Set([
    ...envAllow,
    ...(extraAllowlistHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean)
  ]);
}

function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function isRestrictedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (
    !Number.isInteger(a) ||
    !Number.isInteger(b) ||
    !Number.isInteger(c) ||
    !Number.isInteger(d) ||
    a < 0 ||
    a > 255 ||
    b < 0 ||
    b > 255 ||
    c < 0 ||
    c > 255 ||
    d < 0 ||
    d > 255
  ) {
    return true;
  }
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10.0.0.0/8 (RFC1918)
    a === 127 || // 127.0.0.0/8 (Loopback)
    (a === 169 && b === 254) || // 169.254.0.0/16 (Link-local & Cloud Metadata)
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 (RFC1918)
    (a === 192 && b === 168) || // 192.168.0.0/16 (RFC1918)
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 (CGNAT / Shared)
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF Protocol / TEST-NET-1
    (a === 198 && (b === 18 || b === 19)) || // Benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // Multicast & Reserved (224.0.0.0/4, 240.0.0.0/4)
  );
}

/** 将合法 IPv6 展开为 8 个 16-bit 整数，支持压缩 `::` 与尾部 IPv4 点分格式。 */
function parseIpv6Hextets(rawIp: string): number[] | null {
  const withoutZone = rawIp.split("%")[0] ?? rawIp;
  const lower = withoutZone.toLowerCase();
  if (net.isIP(lower) !== 6) return null;

  let working = lower;
  const lastColon = working.lastIndexOf(":");
  const tail = lastColon >= 0 ? working.slice(lastColon + 1) : "";
  if (tail.includes(".")) {
    const v4Parts = tail.split(".").map((n) => Number(n));
    if (v4Parts.length !== 4 || v4Parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((v4Parts[0]! << 8) | v4Parts[1]!).toString(16);
    const lo = ((v4Parts[2]! << 8) | v4Parts[3]!).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;

  const full = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right];
  if (full.length !== 8) return null;
  const nums = full.map((part) => Number.parseInt(part, 16));
  if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

/**
 * 判断 IPv4 / IPv6 地址是否属于内网、回环、元数据或保留地址段（含 IPv4-mapped IPv6 如 ::ffff:7f00:1）。
 * @author ding.shichen
 */
export function isRestrictedIpAddress(rawIp: string): boolean {
  const cleaned = normalizeHostname(rawIp.split("%")[0] ?? rawIp);
  const ipType = net.isIP(cleaned);
  if (ipType === 4) {
    const [a, b, c, d] = cleaned.split(".").map((n) => Number(n));
    return isRestrictedIpv4Octets(a!, b!, c!, d!);
  }
  if (ipType === 6) {
    const h = parseIpv6Hextets(cleaned);
    if (!h) return true;
    const allZero = h.every((x) => x === 0);
    if (allZero) return true; // ::
    const isLoopback = h.slice(0, 7).every((x) => x === 0) && h[7] === 1;
    if (isLoopback) return true; // ::1

    // IPv4-mapped (::ffff:0:0/96)、IPv4-compatible (::/96，RFC 4291 已废弃)、IPv4-translated (::ffff:0:0:0/96) 或 NAT64 (64:ff9b::/96)
    const isV4Compatible = h.slice(0, 6).every((x) => x === 0);
    if (isV4Compatible) return true;
    const isV4Mapped = h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff;
    const isV4Translated = h.slice(0, 4).every((x) => x === 0) && h[4] === 0xffff && h[5] === 0;
    const isNat64 = h[0] === 0x0064 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0);
    // RFC 8215 本地 NAT64 (64:ff9b:1::/48) 与 Teredo (2001:0000::/32)
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true;
    if (h[0] === 0x2001 && h[1] === 0x0000) return true;
    if (isV4Mapped || isV4Translated || isNat64) {
      const a = (h[6]! >> 8) & 0xff;
      const b = h[6]! & 0xff;
      const c = (h[7]! >> 8) & 0xff;
      const d = h[7]! & 0xff;
      return isRestrictedIpv4Octets(a, b, c, d);
    }

    // 6to4 (2002::/16) 内嵌 IPv4
    if (h[0] === 0x2002) {
      const a = (h[1]! >> 8) & 0xff;
      const b = h[1]! & 0xff;
      const c = (h[2]! >> 8) & 0xff;
      const d = h[2]! & 0xff;
      return isRestrictedIpv4Octets(a, b, c, d);
    }

    // ULA fc00::/7
    if ((h[0]! & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10 & Site-local fec0::/10
    if ((h[0]! & 0xffc0) === 0xfe80 || (h[0]! & 0xffc0) === 0xfec0) return true;
    // Multicast ff00::/8
    if ((h[0]! & 0xff00) === 0xff00) return true;
    // Cloud AWS IPv6 metadata fd00:ec2::254 已包含在 ULA 中，显式覆盖文档段 2001:db8::/32
    if (h[0] === 0x2001 && h[1] === 0x0db8) return true;
    return false;
  }
  return false;
}

export function isRestrictedHostname(rawHostname: string): boolean {
  const hostname = normalizeHostname(rawHostname);
  if (!hostname) return true;
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname === "control-plane" ||
    hostname === "th-postgres" ||
    hostname === "th-edge" ||
    hostname === "metadata.google.internal" ||
    hostname.startsWith("th-sandbox-") ||
    hostname.startsWith("th-browser-") ||
    hostname.startsWith("th-control-plane-")
  ) {
    return true;
  }
  return false;
}

/**
 * 同步校验 URL 协议、主机名与字面量 IP 安全性。
 * @author ding.shichen
 */
export function assertSafeBrowserUrl(
  rawUrl: string,
  extraAllowlistHosts?: readonly string[]
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new BrowserSsrfBlockedError(400, "INVALID_BROWSER_URL", "浏览器目标地址不能为空。");
  }
  if (trimmed === "about:blank") return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BrowserSsrfBlockedError(400, "INVALID_BROWSER_URL", "无效的浏览器 URL 地址。");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BrowserSsrfBlockedError(
      400,
      "DISALLOWED_BROWSER_PROTOCOL",
      `不允许浏览器访问 ${parsed.protocol} 协议。`
    );
  }
  const hostname = normalizeHostname(parsed.hostname);
  const allowSet = buildAllowlistSet(extraAllowlistHosts);
  if (allowSet.has(hostname)) {
    return parsed.toString();
  }
  if (isRestrictedHostname(hostname)) {
    throw new BrowserSsrfBlockedError(
      403,
      "BROWSER_SSRF_BLOCKED",
      `安全策略禁止浏览器访问内网或受保护主机：${hostname}`
    );
  }
  if (net.isIP(hostname) !== 0 && isRestrictedIpAddress(hostname)) {
    throw new BrowserSsrfBlockedError(
      403,
      "BROWSER_SSRF_BLOCKED",
      `安全策略禁止浏览器访问私网或元数据 IP：${hostname}`
    );
  }
  return parsed.toString();
}

export type DnsLookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  return dns.lookup(hostname, { all: true, verbatim: true });
};

function isLoopbackIpAddress(rawIp: string): boolean {
  const cleaned = normalizeHostname(rawIp.split("%")[0] ?? rawIp);
  const ipType = net.isIP(cleaned);
  if (ipType === 4) {
    return cleaned.startsWith("127.");
  }
  if (ipType === 6) {
    const h = parseIpv6Hextets(cleaned);
    if (!h) return false;
    if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return true;
    if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) {
      return ((h[6]! >> 8) & 0xff) === 127;
    }
  }
  return false;
}

function isHostAllowlisted(
  allowSet: ReadonlySet<string>,
  hostname: string,
  port?: number
): boolean {
  if (allowSet.has(hostname)) return true;
  if (typeof port === "number" && port > 0) {
    if (allowSet.has(`${hostname}:${port}`)) return true;
    if (net.isIP(hostname) === 6 && allowSet.has(`[${hostname}]:${port}`)) return true;
  }
  return false;
}

function formatHostForAuthority(address: string, family: number): string {
  return family === 6 ? `[${address}]` : address;
}

/**
 * 解析目标主机并校验全部解析出的 IP，返回可直接建连的已验证安全 IP（防止 DNS 重绑定）。
 * @author ding.shichen
 */
export async function resolveAndAssertSafeHost(
  rawHostname: string,
  options?: {
    allowlistHosts?: readonly string[];
    dnsLookup?: DnsLookupFn;
    port?: number;
  }
): Promise<{ address: string; family: number; hostname: string }> {
  const hostname = normalizeHostname(rawHostname);
  if (!hostname) {
    throw new BrowserSsrfBlockedError(400, "INVALID_BROWSER_URL", "目标主机名不能为空。");
  }
  const allowSet = buildAllowlistSet(options?.allowlistHosts);
  const allowed = isHostAllowlisted(allowSet, hostname, options?.port);

  const ipType = net.isIP(hostname);
  if (ipType !== 0) {
    if (!allowed && isRestrictedIpAddress(hostname)) {
      throw new BrowserSsrfBlockedError(
        403,
        "BROWSER_SSRF_BLOCKED",
        `安全策略禁止浏览器访问私网或元数据 IP：${hostname}`
      );
    }
    return { address: hostname, family: ipType, hostname };
  }

  if (!allowed && isRestrictedHostname(hostname)) {
    throw new BrowserSsrfBlockedError(
      403,
      "BROWSER_SSRF_BLOCKED",
      `安全策略禁止浏览器访问内网或受保护主机：${hostname}`
    );
  }

  const lookup = options?.dnsLookup ?? defaultDnsLookup;
  const records = await lookup(hostname);
  if (!records || records.length === 0) {
    throw new BrowserSsrfBlockedError(403, "BROWSER_SSRF_BLOCKED", `无法解析目标域名：${hostname}`);
  }
  if (!allowed) {
    for (const rec of records) {
      if (isRestrictedIpAddress(rec.address)) {
        throw new BrowserSsrfBlockedError(
          403,
          "BROWSER_SSRF_BLOCKED",
          `域名 ${hostname} 解析到了受保护的内网或元数据 IP（${rec.address}），已阻断访问。`
        );
      }
    }
  }
  const chosen = records.find((r) => r.family === 4) ?? records[0]!;
  return { address: chosen.address, family: chosen.family, hostname };
}

export interface LocalEgressSsrfProxy {
  readonly port: number;
  readonly proxyUrl: string;
  readonly blockedTargets: string[];
  close(): Promise<void>;
}

function parseConnectAuthority(raw: string): { host: string; port: number } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end < 0) return null;
    const host = trimmed.slice(1, end);
    const portStr = trimmed.slice(end + 1).replace(/^:/, "");
    const port = portStr ? Number(portStr) : 443;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host, port };
  }
  const idx = trimmed.lastIndexOf(":");
  if (idx < 0) return { host: trimmed, port: 443 };
  const host = trimmed.slice(0, idx);
  const port = Number(trimmed.slice(idx + 1));
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

const MAX_BLOCKED_TARGETS_HISTORY = 100;
const MAX_BLOCKED_TARGET_CHARS = 512;

function buildUpstreamProxyAuthHeader(upstreamProxy: URL): string | undefined {
  if (!upstreamProxy.username && !upstreamProxy.password) return undefined;
  const raw = `${decodeURIComponent(upstreamProxy.username)}:${decodeURIComponent(upstreamProxy.password)}`;
  return `Basic ${Buffer.from(raw, "utf8").toString("base64")}`;
}

/**
 * 槽位进程内置的本地强制出网 SSRF 安全代理（仅绑定 127.0.0.1）：
 * Chromium 通过 `--proxy-server=http://127.0.0.1:<port>` 与 `--proxy-bypass-list=<-loopback>`
 * 将所有 HTTP、HTTPS CONNECT、HTTP 302 跳转、JS 跳转与子资源全部经由本代理校验后按已验证 IP 出网；
 * 即使白名单放行回环主机，仍硬阻断访问槽位内部敏感端口（CDP/VNC/noVNC/Slot/Proxy 自身）。
 * @author ding.shichen
 */
export async function startLocalEgressSsrfProxy(options?: {
  allowlistHosts?: readonly string[];
  dnsLookup?: DnsLookupFn;
  upstreamProxyUrl?: string;
  blockedLocalPorts?: readonly number[];
}): Promise<LocalEgressSsrfProxy> {
  const blockedTargets: string[] = [];
  const recordBlocked = (target: string) => {
    if (blockedTargets.length >= MAX_BLOCKED_TARGETS_HISTORY) {
      blockedTargets.shift();
    }
    blockedTargets.push(target.slice(0, MAX_BLOCKED_TARGET_CHARS));
  };

  const blockedLocalPorts = new Set<number>(
    (options?.blockedLocalPorts ?? []).filter((p) => Number.isInteger(p) && p > 0 && p <= 65535)
  );
  const activeSockets = new Set<net.Socket>();
  const trackSocket = (sock: net.Socket) => {
    activeSockets.add(sock);
    sock.once("close", () => activeSockets.delete(sock));
  };

  const upstreamProxy = options?.upstreamProxyUrl?.trim()
    ? new URL(options.upstreamProxyUrl.trim())
    : null;
  const upstreamProxyAuth = upstreamProxy ? buildUpstreamProxyAuthHeader(upstreamProxy) : undefined;

  const assertNotBlockedLocalService = (resolvedAddress: string, port: number) => {
    if (isLoopbackIpAddress(resolvedAddress) && blockedLocalPorts.has(port)) {
      throw new BrowserSsrfBlockedError(
        403,
        "BROWSER_SSRF_BLOCKED",
        `安全策略禁止浏览器访问槽位本机受保护服务端口：${resolvedAddress}:${port}`
      );
    }
  };

  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const rawUrl = req.url ?? "";
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Invalid proxy request URL");
        return;
      }
      // 非 CONNECT 明文代理仅允许 http:，禁止 https: 明文降级转发
      if (parsed.protocol !== "http:") {
        recordBlocked(rawUrl);
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Blocked protocol");
        return;
      }
      const targetPort = Number(parsed.port || 80);
      if (!Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Invalid target port");
        return;
      }
      let resolved: { address: string; family: number; hostname: string };
      try {
        resolved = await resolveAndAssertSafeHost(parsed.hostname, {
          allowlistHosts: options?.allowlistHosts,
          dnsLookup: options?.dnsLookup,
          port: targetPort
        });
        assertNotBlockedLocalService(resolved.address, targetPort);
      } catch (err) {
        recordBlocked(rawUrl);
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(err instanceof Error ? err.message : "SSRF Blocked");
        return;
      }

      const headers: http.OutgoingHttpHeaders = { ...req.headers };
      delete headers["proxy-connection"];
      delete headers["proxy-authorization"];
      headers.host = parsed.host;
      if (upstreamProxy && upstreamProxyAuth) {
        headers["proxy-authorization"] = upstreamProxyAuth;
      }

      // 即使走 upstreamProxy，也使用已验证的 resolved.address 替代原始域名，防止上游二次 DNS 解析触发 Rebinding
      const resolvedAuthorityHost = formatHostForAuthority(resolved.address, resolved.family);
      const upstreamUrlByIp = `http://${resolvedAuthorityHost}${parsed.port ? `:${parsed.port}` : ""}${parsed.pathname}${parsed.search}`;

      const reqHost = upstreamProxy ? upstreamProxy.hostname : resolved.address;
      const reqPort = upstreamProxy
        ? Number(upstreamProxy.port || (upstreamProxy.protocol === "https:" ? 443 : 80))
        : targetPort;
      const reqPath = upstreamProxy ? upstreamUrlByIp : `${parsed.pathname}${parsed.search}`;

      const upReq = http.request(
        {
          host: reqHost,
          port: reqPort,
          ...(upstreamProxy ? {} : { family: resolved.family }),
          method: req.method,
          path: reqPath,
          headers,
          timeout: 30_000
        },
        (upRes) => {
          if (!res.headersSent) {
            res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          }
          upRes.on("error", () => {
            if (!res.destroyed) res.destroy();
          });
          upRes.pipe(res);
        }
      );
      upReq.on("timeout", () => upReq.destroy(new Error("Upstream request timeout")));
      upReq.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Upstream connection error");
        } else if (!res.destroyed) {
          res.destroy();
        }
      });
      req.on("error", () => upReq.destroy());
      res.on("close", () => {
        if (!res.writableEnded) upReq.destroy();
      });
      req.pipe(upReq);
    })();
  });

  server.on("connect", (req, clientSocket, head) => {
    trackSocket(clientSocket as net.Socket);
    void (async () => {
      const authority = parseConnectAuthority(req.url ?? "");
      if (!authority) {
        clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        clientSocket.destroy();
        return;
      }
      let resolved: { address: string; family: number; hostname: string };
      try {
        resolved = await resolveAndAssertSafeHost(authority.host, {
          allowlistHosts: options?.allowlistHosts,
          dnsLookup: options?.dnsLookup,
          port: authority.port
        });
        assertNotBlockedLocalService(resolved.address, authority.port);
      } catch {
        recordBlocked(`https://${authority.host}:${authority.port}`);
        clientSocket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nSSRF Blocked");
        clientSocket.destroy();
        return;
      }

      const resolvedAuthority = `${formatHostForAuthority(resolved.address, resolved.family)}:${authority.port}`;

      if (upstreamProxy) {
        const upPort = Number(
          upstreamProxy.port || (upstreamProxy.protocol === "https:" ? 443 : 80)
        );
        const connectHeaders: http.OutgoingHttpHeaders = {
          host: resolvedAuthority
        };
        if (upstreamProxyAuth) {
          connectHeaders["proxy-authorization"] = upstreamProxyAuth;
        }
        const upReq = http.request({
          host: upstreamProxy.hostname,
          port: upPort,
          method: "CONNECT",
          path: resolvedAuthority,
          headers: connectHeaders,
          timeout: 30_000
        });
        upReq.on("connect", (upRes, upSocket, upHead) => {
          trackSocket(upSocket);
          if (upRes.statusCode !== 200 || clientSocket.destroyed) {
            if (!clientSocket.destroyed) {
              clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
              clientSocket.destroy();
            }
            upSocket.destroy();
            return;
          }
          upSocket.setTimeout(60_000, () => upSocket.destroy());
          (clientSocket as net.Socket).setTimeout?.(60_000, () => clientSocket.destroy());
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head && head.length > 0) upSocket.write(head);
          if (upHead && upHead.length > 0) clientSocket.write(upHead);
          upSocket.pipe(clientSocket);
          clientSocket.pipe(upSocket);
          upSocket.on("error", () => clientSocket.destroy());
          clientSocket.on("error", () => upSocket.destroy());
          upSocket.on("close", () => {
            if (!clientSocket.destroyed) clientSocket.destroy();
          });
          clientSocket.on("close", () => {
            if (!upSocket.destroyed) upSocket.destroy();
          });
        });
        upReq.on("timeout", () => upReq.destroy(new Error("Upstream CONNECT timeout")));
        upReq.on("error", () => {
          if (!clientSocket.destroyed) {
            clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
            clientSocket.destroy();
          }
        });
        clientSocket.on("close", () => upReq.destroy());
        upReq.end();
        return;
      }

      const upSocket = net.connect(
        { host: resolved.address, port: authority.port, family: resolved.family },
        () => {
          if (clientSocket.destroyed) {
            upSocket.destroy();
            return;
          }
          upSocket.setTimeout(60_000, () => upSocket.destroy());
          (clientSocket as net.Socket).setTimeout?.(60_000, () => clientSocket.destroy());
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head && head.length > 0) upSocket.write(head);
          upSocket.pipe(clientSocket);
          clientSocket.pipe(upSocket);
        }
      );
      trackSocket(upSocket);
      upSocket.on("error", () => {
        if (!clientSocket.destroyed) {
          clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
          clientSocket.destroy();
        }
      });
      clientSocket.on("error", () => {
        if (!upSocket.destroyed) upSocket.destroy();
      });
      upSocket.on("close", () => {
        if (!clientSocket.destroyed) clientSocket.destroy();
      });
      clientSocket.on("close", () => {
        if (!upSocket.destroyed) upSocket.destroy();
      });
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  if (port > 0) {
    // 禁止页面自环访问代理端口本身
    blockedLocalPorts.add(port);
  }

  return {
    port,
    proxyUrl: `http://127.0.0.1:${port}`,
    blockedTargets,
    close: async () => {
      for (const sock of [...activeSockets]) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
      activeSockets.clear();
      try {
        server.closeAllConnections?.();
      } catch {
        // ignore
      }
      await Promise.race([
        new Promise<void>((resolve) => server.close(() => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref?.())
      ]);
    }
  };
}
