import { inferMimeTypeFromFilename } from "@tracking-harness/protocol";

export interface LocalAttachmentMediaEntry {
  kind: "image" | "video";
  /** 图片 data/blob URL，或视频抽取的首帧 PNG/JPEG data URL */
  thumbnailUrl?: string;
  /** 本地可直接播放的视频 Blob URL */
  videoUrl?: string;
  mimeType?: string;
  /** 创建的需要回收的 object URLs */
  objectUrls: string[];
  createdAt: number;
}

const MAX_LOCAL_MEDIA_ENTRIES = 48;
const VIDEO_POSTER_TIMEOUT_MS = 3500;

const VIDEO_EXT_RE = /\.(?:mp4|m4v|webm|mov|avi|mkv|mpeg|mpg|flv|wmv|3gpp|ogv)$/i;

const entriesByKey = new Map<string, LocalAttachmentMediaEntry>();
const keysByEntry = new Map<LocalAttachmentMediaEntry, Set<string>>();
const entryOrder: LocalAttachmentMediaEntry[] = [];
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // 忽略单个订阅方异常，防止影响其他卡片更新
    }
  }
}

function revokeEntry(entry: LocalAttachmentMediaEntry): void {
  for (const url of entry.objectUrls) {
    try {
      if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(url);
      }
    } catch {
      // 忽略回收异常
    }
  }
  entry.objectUrls = [];
  const keys = keysByEntry.get(entry);
  if (keys) {
    for (const k of keys) {
      if (entriesByKey.get(k) === entry) {
        entriesByKey.delete(k);
      }
    }
    keysByEntry.delete(entry);
  }
}

function evictOverflowEntries(): void {
  while (entryOrder.length > MAX_LOCAL_MEDIA_ENTRIES) {
    const oldest = entryOrder.shift();
    if (oldest) {
      revokeEntry(oldest);
    }
  }
}

function normalizeLookupKeys(target: { id?: string | null; path?: string | null }): string[] {
  const keys: string[] = [];
  const id = target.id?.trim();
  if (id) keys.push(`id:${id}`);
  const rawPath = target.path?.replaceAll("\\", "/").trim();
  if (rawPath) {
    const normalized = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
    keys.push(`path:${normalized}`);
  }
  return keys;
}

function bindEntryKeys(entry: LocalAttachmentMediaEntry, keys: string[]): void {
  let keySet = keysByEntry.get(entry);
  if (!keySet) {
    keySet = new Set<string>();
    keysByEntry.set(entry, keySet);
  }
  for (const key of keys) {
    const prev = entriesByKey.get(key);
    if (prev && prev !== entry) {
      const prevKeys = keysByEntry.get(prev);
      prevKeys?.delete(key);
      if (!prevKeys || prevKeys.size === 0) {
        const idx = entryOrder.indexOf(prev);
        if (idx >= 0) entryOrder.splice(idx, 1);
        revokeEntry(prev);
      }
    }
    entriesByKey.set(key, entry);
    keySet.add(key);
  }
  if (!entryOrder.includes(entry)) {
    entryOrder.push(entry);
    evictOverflowEntries();
  }
}

function decodeBase64ToBlob(contentBase64: string, mimeType: string): Blob | null {
  try {
    const cleaned = contentBase64.replace(/\s+/g, "");
    if (!cleaned) return null;
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mimeType });
  } catch {
    return null;
  }
}

function createSafeObjectUrl(blob: Blob): string | null {
  try {
    if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      return null;
    }
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

/**
 * 尝试使用离屏 `<video>` 与 `<canvas>` 抽取本地视频首帧缩略图。
 * 在无编解码器或测试环境（jsdom）下静默降级返回 null，不抛出异常。
 *
 * @author ding.shichen
 */
async function extractVideoPosterDataUrl(videoUrl: string): Promise<string | null> {
  if (typeof document === "undefined" || typeof HTMLVideoElement === "undefined") {
    return null;
  }
  return new Promise<string | null>((resolve) => {
    let settled = false;
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "metadata";

    const finish = (result: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.onloadeddata = null;
      video.onseeked = null;
      video.onerror = null;
      try {
        video.pause();
        video.removeAttribute("src");
        video.load();
      } catch {
        // 忽略清理异常
      }
      resolve(result);
    };

    const captureFrame = () => {
      try {
        const vw = video.videoWidth || 0;
        const vh = video.videoHeight || 0;
        if (vw <= 0 || vh <= 0) {
          finish(null);
          return;
        }
        const maxEdge = 240;
        const scale = Math.min(1, maxEdge / Math.max(vw, vh));
        const cw = Math.max(1, Math.round(vw * scale));
        const ch = Math.max(1, Math.round(vh * scale));
        const canvas = document.createElement("canvas");
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext?.("2d");
        if (!ctx) {
          finish(null);
          return;
        }
        ctx.drawImage(video, 0, 0, cw, ch);
        const dataUrl = canvas.toDataURL("image/jpeg", 0.82);
        finish(dataUrl && dataUrl.startsWith("data:image/") ? dataUrl : null);
      } catch {
        finish(null);
      }
    };

    const timer = setTimeout(() => finish(null), VIDEO_POSTER_TIMEOUT_MS);

    video.onerror = () => finish(null);
    video.onseeked = captureFrame;
    video.onloadeddata = () => {
      try {
        if (Number.isFinite(video.duration) && video.duration > 0.15) {
          video.currentTime = Math.min(0.1, video.duration / 4);
        } else {
          captureFrame();
        }
      } catch {
        captureFrame();
      }
    };

    try {
      video.src = videoUrl;
    } catch {
      finish(null);
    }
  });
}

/**
 * 判断附件或文件是否为视频类型（优先识别 MIME，兜底扩展名）。
 *
 * @author ding.shichen
 */
export function isVideoAttachment(target: {
  name?: string;
  path?: string;
  mimeType?: string;
}): boolean {
  const cleanMime = target.mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (cleanMime.startsWith("video/")) return true;
  const candidate = target.name?.trim() || target.path?.trim() || "";
  if (!candidate) return false;
  if (VIDEO_EXT_RE.test(candidate)) return true;
  const inferred = inferMimeTypeFromFilename(candidate);
  return inferred.startsWith("video/");
}

/**
 * 订阅本地媒体预览缓存变化（例如视频首帧异步抽取完成），返回取消订阅函数。
 *
 * @author ding.shichen
 */
export function subscribeLocalMediaPreview(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 根据附件 ID 或路径读取当次浏览器会话内的本地媒体预览缓存。
 *
 * @author ding.shichen
 */
export function getLocalAttachmentMediaPreview(target: {
  id?: string | null;
  path?: string | null;
}): LocalAttachmentMediaEntry | null {
  for (const key of normalizeLookupKeys(target)) {
    const found = entriesByKey.get(key);
    if (found) return found;
  }
  return null;
}

/**
 * 注册本次上传的图片或视频本地预览缓存：
 * - 图片立即缓存本地预览 URL（零延迟渲染缩略图）；
 * - 视频立即缓存本地播放 Blob URL，并异步抽取首帧缩略图回填。
 *
 * @author ding.shichen
 */
export function registerLocalAttachmentMediaPreview(
  target: {
    id?: string;
    path?: string;
    name?: string;
    kind?: string;
    mimeType?: string;
  },
  source: {
    file?: File;
    contentBase64?: string;
    mimeType?: string;
  }
): void {
  const keys = normalizeLookupKeys(target);
  if (keys.length === 0) return;

  const effectiveMime =
    source.mimeType?.split(";")[0]?.trim().toLowerCase() ||
    target.mimeType?.split(";")[0]?.trim().toLowerCase() ||
    source.file?.type?.split(";")[0]?.trim().toLowerCase() ||
    (target.name ? inferMimeTypeFromFilename(target.name) : "");

  const isImg = target.kind === "image" || effectiveMime.startsWith("image/");
  const isVid =
    !isImg &&
    isVideoAttachment({
      name: target.name ?? source.file?.name,
      path: target.path,
      mimeType: effectiveMime
    });

  if (!isImg && !isVid) return;

  if (isImg) {
    let thumbnailUrl: string | undefined;
    const objectUrls: string[] = [];
    if (source.contentBase64 && effectiveMime.startsWith("image/")) {
      thumbnailUrl = `data:${effectiveMime};base64,${source.contentBase64}`;
    } else if (source.file) {
      const objUrl = createSafeObjectUrl(source.file);
      if (objUrl) {
        thumbnailUrl = objUrl;
        objectUrls.push(objUrl);
      }
    }
    if (!thumbnailUrl) return;
    const entry: LocalAttachmentMediaEntry = {
      kind: "image",
      thumbnailUrl,
      mimeType: effectiveMime || undefined,
      objectUrls,
      createdAt: Date.now()
    };
    bindEntryKeys(entry, keys);
    notifyListeners();
    return;
  }

  // 视频：生成本次会话可用的 Blob URL 并异步抽帧
  const blob =
    source.file ??
    (source.contentBase64
      ? decodeBase64ToBlob(source.contentBase64, effectiveMime || "video/mp4")
      : null);
  if (!blob) return;
  const videoUrl = createSafeObjectUrl(blob);
  if (!videoUrl) return;

  const entry: LocalAttachmentMediaEntry = {
    kind: "video",
    videoUrl,
    mimeType: effectiveMime || blob.type || "video/mp4",
    objectUrls: [videoUrl],
    createdAt: Date.now()
  };
  bindEntryKeys(entry, keys);
  notifyListeners();

  void extractVideoPosterDataUrl(videoUrl).then((poster) => {
    if (!poster) return;
    // 确保条目仍存活（未被清理或淘汰）
    if (!keysByEntry.has(entry)) return;
    entry.thumbnailUrl = poster;
    notifyListeners();
  });
}

/**
 * 清理全部本地媒体预览缓存并回收 Blob URL（用于测试隔离或登出清理）。
 *
 * @author ding.shichen
 */
export function clearLocalMediaPreviewCache(): void {
  while (entryOrder.length > 0) {
    const entry = entryOrder.pop();
    if (entry) {
      revokeEntry(entry);
    }
  }
  entriesByKey.clear();
  keysByEntry.clear();
}
