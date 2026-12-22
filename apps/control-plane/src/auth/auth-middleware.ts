import type { FastifyInstance, FastifyRequest } from "fastify";
import type { OrgRole } from "@tracking-harness/protocol";
import { HttpError } from "../errors.js";
import type { AuthenticatedContext, AuthService } from "./auth-service.js";

export type TrustProxySetting = boolean | number | string | string[];

interface ParsedTrustProxyConfig {
  mode: "disabled" | "hops" | "allowlist";
  hops: number;
  allowLoopback: boolean;
  trustedIps: Set<string>;
}

const serverTrustProxyMap = new WeakMap<FastifyInstance, ParsedTrustProxyConfig>();

const DISABLED_TRUST_PROXY: ParsedTrustProxyConfig = {
  mode: "disabled",
  hops: 0,
  allowLoopback: false,
  trustedIps: new Set()
};

function normalizeIpLiteral(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  let value = raw.trim();
  if (!value) return undefined;
  if (value.startsWith("[") && value.includes("]")) {
    value = value.slice(1, value.indexOf("]"));
  }
  if (value.toLowerCase().startsWith("::ffff:")) {
    const v4 = value.slice(7);
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(v4)) {
      return v4;
    }
  }
  return value;
}

function isLoopbackIp(ip: string): boolean {
  const normalized = normalizeIpLiteral(ip)?.toLowerCase() ?? "";
  return normalized === "127.0.0.1" || normalized === "::1" || normalized.startsWith("127.");
}

/**
 * 解析受信任代理配置（CONTROL_PLANE_TRUST_PROXY 或 ControlPlaneOptions.trustProxy）：
 * - false / "false" / "0" / 未配置：关闭，绝不信任 X-Forwarded-* 头；
 * - true / "true"：等价于 1 跳受信任反代（取 X-Forwarded-For 最右侧第 1 跳追加的客户端 IP）；
 * - 正整数 N：按 N 跳受信任反代从右侧剥离代理跳数；
 * - "loopback" 或逗号分隔的受信任代理 IP 列表：仅当直连对端在受信任列表内时从右向左解析 X-Forwarded-For。
 * @author ding.shichen
 */
export function parseTrustProxyConfig(setting?: TrustProxySetting): ParsedTrustProxyConfig {
  const effective =
    setting !== undefined ? setting : process.env.CONTROL_PLANE_TRUST_PROXY?.trim();
  if (effective === undefined || effective === false || effective === 0 || effective === "") {
    return DISABLED_TRUST_PROXY;
  }
  if (effective === true) {
    return { mode: "hops", hops: 1, allowLoopback: false, trustedIps: new Set() };
  }
  if (typeof effective === "number") {
    if (!Number.isFinite(effective) || effective <= 0) return DISABLED_TRUST_PROXY;
    return { mode: "hops", hops: Math.trunc(effective), allowLoopback: false, trustedIps: new Set() };
  }
  const tokens = Array.isArray(effective)
    ? effective.map((t) => t.trim()).filter(Boolean)
    : effective
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
  if (tokens.length === 0) return DISABLED_TRUST_PROXY;
  if (tokens.length === 1) {
    const single = tokens[0]!.toLowerCase();
    if (single === "false" || single === "0" || single === "off" || single === "none") {
      return DISABLED_TRUST_PROXY;
    }
    if (single === "true" || single === "on") {
      return { mode: "hops", hops: 1, allowLoopback: false, trustedIps: new Set() };
    }
    if (/^\d+$/.test(single)) {
      const hops = Number.parseInt(single, 10);
      return hops > 0
        ? { mode: "hops", hops, allowLoopback: false, trustedIps: new Set() }
        : DISABLED_TRUST_PROXY;
    }
  }
  let allowLoopback = false;
  const trustedIps = new Set<string>();
  for (const token of tokens) {
    if (token.toLowerCase() === "loopback") {
      allowLoopback = true;
    } else {
      const norm = normalizeIpLiteral(token);
      if (norm) trustedIps.add(norm);
    }
  }
  if (!allowLoopback && trustedIps.size === 0) {
    return DISABLED_TRUST_PROXY;
  }
  return { mode: "allowlist", hops: 0, allowLoopback, trustedIps };
}

export function registerServerTrustProxy(
  app: FastifyInstance,
  setting?: TrustProxySetting
): void {
  serverTrustProxyMap.set(app, parseTrustProxyConfig(setting));
}

function getTrustProxyConfig(req: FastifyRequest): ParsedTrustProxyConfig {
  const srv = (req as { server?: FastifyInstance }).server;
  if (srv && serverTrustProxyMap.has(srv)) {
    return serverTrustProxyMap.get(srv)!;
  }
  return parseTrustProxyConfig();
}

function isTrustedPeer(peerIp: string | undefined, cfg: ParsedTrustProxyConfig): boolean {
  if (cfg.mode === "disabled") return false;
  if (cfg.mode === "hops") return true;
  if (!peerIp) return false;
  if (cfg.allowLoopback && isLoopbackIp(peerIp)) return true;
  return cfg.trustedIps.has(peerIp);
}

export function extractBearerToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    return token || null;
  }
  return null;
}

/**
 * 唯一收口的真实客户端 IP 提取函数：
 * 默认绝不采信未经验证的 X-Forwarded-For；仅当实例显式开启受信任代理配置时按跳数或受信任代理白名单解析。
 * @author ding.shichen
 */
export function extractClientIp(req: FastifyRequest): string | undefined {
  const peerIp = normalizeIpLiteral(req.socket?.remoteAddress) || normalizeIpLiteral(req.ip);
  const cfg = getTrustProxyConfig(req);
  if (cfg.mode === "disabled") {
    return peerIp;
  }

  const rawFwd = req.headers["x-forwarded-for"];
  const fwdHeader = Array.isArray(rawFwd) ? rawFwd.join(",") : rawFwd;
  if (typeof fwdHeader !== "string" || !fwdHeader.trim()) {
    return peerIp;
  }

  const chain = fwdHeader
    .split(",")
    .map((part) => normalizeIpLiteral(part))
    .filter((part): part is string => Boolean(part));
  if (chain.length === 0) {
    return peerIp;
  }

  if (cfg.mode === "hops") {
    // 经过 N 跳受信任反代时，从右侧剥离 N-1 个内部代理地址，防止客户端伪造左侧 XFF 污染源 IP
    const idx = Math.max(0, chain.length - cfg.hops);
    return chain[idx] ?? peerIp;
  }

  // allowlist 模式：先确认直连 socket 对端是受信任代理，再从右向左跳过受信任代理 IP
  if (!isTrustedPeer(peerIp, cfg)) {
    return peerIp;
  }
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const candidate = chain[i]!;
    if (!isTrustedPeer(candidate, cfg)) {
      return candidate;
    }
  }
  return chain[0] ?? peerIp;
}

/**
 * 在仅信任配置受信任代理的前提下解析请求协议（未开启受信任代理时忽略 X-Forwarded-Proto）。
 * @author ding.shichen
 */
export function extractRequestProto(req: FastifyRequest): string {
  const cfg = getTrustProxyConfig(req);
  const peerIp = normalizeIpLiteral(req.socket?.remoteAddress) || normalizeIpLiteral(req.ip);
  if (isTrustedPeer(peerIp, cfg)) {
    const rawProto = req.headers["x-forwarded-proto"];
    const first = (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(",")[0]?.trim();
    if (first === "https" || first === "http") {
      return first;
    }
  }
  return req.protocol === "https" ? "https" : "http";
}

export async function requireAuth(
  req: FastifyRequest,
  authService: AuthService
): Promise<AuthenticatedContext> {
  const token = extractBearerToken(req);
  if (!token) {
    throw new HttpError(401, "UNAUTHORIZED", "Authentication required. Missing Bearer token.");
  }
  return authService.verifyAccessToken(token, extractClientIp(req));
}

export function assertOrgRole(ctx: AuthenticatedContext, allowed: OrgRole[]): void {
  if (ctx.user.platformRole === "platform_admin") return;
  if (!allowed.includes(ctx.orgRole)) {
    throw new HttpError(403, "FORBIDDEN", "Insufficient organization permissions.");
  }
}

export function isAdminOrAuditor(ctx: AuthenticatedContext): boolean {
  return (
    ctx.user.platformRole === "platform_admin" ||
    ctx.orgRole === "org_admin" ||
    ctx.orgRole === "auditor"
  );
}

export function isOrgAdmin(ctx: AuthenticatedContext): boolean {
  return ctx.user.platformRole === "platform_admin" || ctx.orgRole === "org_admin";
}
