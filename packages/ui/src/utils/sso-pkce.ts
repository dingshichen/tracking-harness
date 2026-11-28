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
  returnSearch?: string;
  createdAt: number;
}

/**
 * 从当前 URL 查询串提取同页 SSO 回调后需要保留的白名单深链参数（session / workspace / share）。
 * @author ding.shichen
 */
export function extractSafeReturnSearch(search: string): string | undefined {
  try {
    const incoming = new URLSearchParams(search);
    const kept = new URLSearchParams();
    for (const key of ["session", "workspace", "share"]) {
      const value = incoming.get(key)?.trim();
      if (value) {
        kept.set(key, value);
      }
    }
    const serialized = kept.toString();
    return serialized ? `?${serialized}` : undefined;
  } catch {
    return undefined;
  }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/**
 * 纯 TypeScript FIPS 180-4 SHA-256 实现，供非安全上下文（如内网 HTTP 访问缺少 crypto.subtle）降级使用。
 * @author ding.shichen
 */
function sha256Fallback(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

/**
 * 生成高熵 URL-safe Base64 随机串（用于 PKCE code_verifier 与 state）。
 * @author ding.shichen
 */
export function generateRandomBase64Url(byteLength = 32): string {
  if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== "function") {
    throw new Error("当前运行环境不支持浏览器加密随机数接口（crypto.getRandomValues）。");
  }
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
 * 在非安全上下文（如内网 HTTP 访问）缺少 crypto.subtle 时自动回退到纯 JS SHA-256。
 * @author ding.shichen
 */
export async function computeCodeChallengeS256(codeVerifier: string): Promise<string> {
  const encoded = new TextEncoder().encode(codeVerifier);
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === "function") {
    const digest = await subtle.digest("SHA-256", encoded);
    return bytesToBase64Url(new Uint8Array(digest));
  }
  return bytesToBase64Url(sha256Fallback(encoded));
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
    return `${parsed.protocol}//${parsed.hostname}:17722`;
  } catch {
    return "http://127.0.0.1:17722";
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
