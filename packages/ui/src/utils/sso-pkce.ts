import type { SsoClientType } from "@tracking-harness/protocol";

const PENDING_SSO_STORAGE_KEY = "tracking-harness:pending-sso";
const PENDING_SSO_TTL_MS = 10 * 60 * 1000;

export interface PendingBrowserSsoRecord {
  state: string;
  codeVerifier: string;
  redirectUri: string;
  clientType: SsoClientType;
  controlCenterUrl: string;
  deviceLabel: string;
  createdAt: number;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/**
 * 生成高熵 URL-safe Base64 随机串（用于 PKCE code_verifier 与 state）。
 * @author ding.shichen
 */
export function generateRandomBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

/**
 * 生成符合 RFC 7636 的 PKCE code_verifier（43-128 字符）。
 * @author ding.shichen
 */
export function generateCodeVerifier(): string {
  return generateRandomBase64Url(48);
}

/**
 * 计算 PKCE S256 code_challenge = BASE64URL(SHA256(ASCII(code_verifier)))。
 * @author ding.shichen
 */
export async function computeCodeChallengeS256(codeVerifier: string): Promise<string> {
  const encoded = new TextEncoder().encode(codeVerifier);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded);
  return bytesToBase64Url(new Uint8Array(digest));
}

/**
 * 从中控 API 地址推导默认中控门户网页地址（优先读取显式配置与后端返回）。
 * @author ding.shichen
 */
export function resolveControlCenterPortalUrl(params: {
  bridgePortalUrl?: string | null;
  statusPortalUrl?: string | null;
  controlCenterUrl: string;
}): string {
  const explicit = params.bridgePortalUrl?.trim() || params.statusPortalUrl?.trim();
  if (explicit) {
    return explicit.replace(/\/+$/, "");
  }
  try {
    const parsed = new URL(params.controlCenterUrl);
    return `${parsed.protocol}//${parsed.hostname}:15175`;
  } catch {
    return "http://127.0.0.1:15175";
  }
}

/**
 * 组装浏览器中控门户 SSO 授权地址（仅携带 PKCE code_challenge 与 state，不带任何令牌）。
 * @author ding.shichen
 */
export function buildSsoAuthorizeUrl(params: {
  portalUrl: string;
  clientType: SsoClientType;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  deviceLabel?: string;
}): string {
  const url = new URL(`${params.portalUrl.replace(/\/+$/, "")}/sso/authorize`);
  url.searchParams.set("client", params.clientType);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", params.state);
  if (params.deviceLabel?.trim()) {
    url.searchParams.set("device_label", params.deviceLabel.trim());
  }
  return url.toString();
}

/**
 * 判断当前浏览器页面 URL 是否为 SSO 登录回调页（/auth/callback）。
 * @author ding.shichen
 */
export function isSsoCallbackLocation(loc?: Pick<Location, "pathname" | "search"> | null): boolean {
  if (!loc) return false;
  if (loc.pathname !== "/auth/callback") return false;
  const sp = new URLSearchParams(loc.search);
  return Boolean(sp.get("state") && (sp.get("code") || sp.get("error")));
}

export function savePendingBrowserSso(record: PendingBrowserSsoRecord): void {
  if (typeof window === "undefined") return;
  try {
    const raw = window.sessionStorage.getItem(PENDING_SSO_STORAGE_KEY);
    const list: PendingBrowserSsoRecord[] = raw ? JSON.parse(raw) : [];
    const now = Date.now();
    const fresh = list.filter(
      (item) =>
        item &&
        typeof item.state === "string" &&
        now - item.createdAt < PENDING_SSO_TTL_MS &&
        item.state !== record.state
    );
    fresh.push(record);
    window.sessionStorage.setItem(PENDING_SSO_STORAGE_KEY, JSON.stringify(fresh.slice(-5)));
  } catch {
    // 忽略受限存储异常
  }
}

export function consumePendingBrowserSso(state: string): PendingBrowserSsoRecord | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(PENDING_SSO_STORAGE_KEY);
    if (!raw) return null;
    const list: PendingBrowserSsoRecord[] = JSON.parse(raw);
    const now = Date.now();
    const found = list.find(
      (item) =>
        item &&
        item.state === state &&
        now - item.createdAt < PENDING_SSO_TTL_MS
    );
    const remaining = list.filter(
      (item) =>
        item &&
        item.state !== state &&
        now - item.createdAt < PENDING_SSO_TTL_MS
    );
    if (remaining.length === 0) {
      window.sessionStorage.removeItem(PENDING_SSO_STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(PENDING_SSO_STORAGE_KEY, JSON.stringify(remaining));
    }
    return found ?? null;
  } catch {
    return null;
  }
}
