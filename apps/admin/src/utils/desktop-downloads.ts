import type { PlatformKind } from "@tracking-harness/ui";

export type DesktopDownloadPlatform = Exclude<PlatformKind, "web">;

const DESKTOP_DOWNLOAD_FILENAMES: Record<DesktopDownloadPlatform, string> = {
  windows: "tracking-harness-windows.exe",
  macos: "tracking-harness-macos.dmg",
  linux: "tracking-harness-linux.AppImage"
};

/**
 * 根据浏览器 User-Agent 选择桌面安装包平台；未知桌面环境回退 Windows。
 * @author ding.shichen
 */
export function resolveDesktopDownloadPlatform(userAgent?: string): DesktopDownloadPlatform {
  const ua = (userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "")).toLowerCase();
  if (ua.includes("mac os") || ua.includes("macintosh")) return "macos";
  if (ua.includes("linux") && !/android|mobile|iphone|ipad|ipod/.test(ua)) return "linux";
  return "windows";
}

export function resolveDesktopDownloadUrl(
  platform: DesktopDownloadPlatform = resolveDesktopDownloadPlatform()
): string {
  return `/downloads/desktop/latest/${DESKTOP_DOWNLOAD_FILENAMES[platform]}`;
}

export function resolveDesktopDownloadLabel(
  platform: DesktopDownloadPlatform = resolveDesktopDownloadPlatform()
): string {
  const labels: Record<DesktopDownloadPlatform, string> = {
    windows: "Windows 客户端",
    macos: "macOS 客户端",
    linux: "Linux 客户端"
  };
  return labels[platform];
}
