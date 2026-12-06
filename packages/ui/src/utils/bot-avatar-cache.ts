import type { ControlCenterClient } from "../client/control-center-client.js";
import { arrayBufferToBase64 } from "./file-encoding.js";

/**
 * 云端 Bot 上传头像前端认证缓存与并发去重加载工具。
 * 同一头像 URL 在同一中控基址下只发起一次认证请求，并在登出时统一释放 ObjectURL。
 * @author ding.shichen
 */

const resolvedUrlCache = new Map<string, string>();
const inflightLoads = new Map<string, Promise<string | null>>();
const createdObjectUrls = new Set<string>();
let cacheGeneration = 0;

function makeCacheKey(baseUrl: string, avatarUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}|${avatarUrl}`;
}

export function getCachedBotAvatarUrl(baseUrl: string, avatarUrl: string): string | null {
  if (!avatarUrl) return null;
  if (avatarUrl.startsWith("data:") || avatarUrl.startsWith("blob:")) {
    return avatarUrl;
  }
  return resolvedUrlCache.get(makeCacheKey(baseUrl, avatarUrl)) ?? null;
}

export function seedBotAvatarCache(baseUrl: string, avatarUrl: string, resolvedSrc: string): void {
  if (!avatarUrl || !resolvedSrc) return;
  const key = makeCacheKey(baseUrl, avatarUrl);
  const existing = resolvedUrlCache.get(key);
  if (
    existing &&
    existing !== resolvedSrc &&
    createdObjectUrls.has(existing) &&
    typeof URL !== "undefined" &&
    typeof URL.revokeObjectURL === "function"
  ) {
    URL.revokeObjectURL(existing);
    createdObjectUrls.delete(existing);
  }
  resolvedUrlCache.set(key, resolvedSrc);
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  const buf =
    typeof blob.arrayBuffer === "function"
      ? await blob.arrayBuffer()
      : await new Response(blob).arrayBuffer();
  const base64 = arrayBufferToBase64(buf);
  const mime = blob.type || "image/png";
  return `data:${mime};base64,${base64}`;
}

export async function loadBotAvatarUrl(
  client: ControlCenterClient,
  avatarUrl: string
): Promise<string | null> {
  if (!avatarUrl) return null;
  if (avatarUrl.startsWith("data:") || avatarUrl.startsWith("blob:")) {
    return avatarUrl;
  }
  if (
    !avatarUrl.startsWith("/api/bot-avatars/") &&
    !avatarUrl.startsWith("/api/user-avatars/")
  ) {
    return null;
  }

  const baseUrl = client.getBaseUrl();
  const key = makeCacheKey(baseUrl, avatarUrl);
  const cached = resolvedUrlCache.get(key);
  if (cached) {
    return cached;
  }

  const inflight = inflightLoads.get(key);
  if (inflight) {
    return inflight;
  }

  const generation = cacheGeneration;
  const promise = (async () => {
    try {
      const blob = await client.fetchBotAvatarBlob(avatarUrl);
      if (!blob || generation !== cacheGeneration) return null;
      let resolved: string;
      if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        resolved = URL.createObjectURL(blob);
        createdObjectUrls.add(resolved);
      } else {
        resolved = await blobToDataUrl(blob);
      }
      if (generation !== cacheGeneration) return null;
      resolvedUrlCache.set(key, resolved);
      return resolved;
    } catch {
      return null;
    } finally {
      if (generation === cacheGeneration) inflightLoads.delete(key);
    }
  })();

  inflightLoads.set(key, promise);
  return promise;
}

export function clearBotAvatarCache(): void {
  cacheGeneration++;
  if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    for (const objectUrl of createdObjectUrls) {
      URL.revokeObjectURL(objectUrl);
    }
  }
  createdObjectUrls.clear();
  resolvedUrlCache.clear();
  inflightLoads.clear();
}
