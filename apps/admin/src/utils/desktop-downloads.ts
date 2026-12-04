const DOWNLOADS = {
  windows: { label: "Windows 客户端", filename: "tracking-harness-windows.exe" },
  macos: { label: "macOS 客户端", filename: "tracking-harness-macos.dmg" }
};

export function resolveDesktopDownload(userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent) {
  if (/android|mobile|iphone|ipad|ipod/i.test(userAgent)) return null;
  const download = /Windows NT/i.test(userAgent) ? DOWNLOADS.windows
    : /Macintosh|Mac OS/i.test(userAgent) ? DOWNLOADS.macos : null;
  return download && {
    label: download.label,
    url: `/downloads/desktop/latest/${download.filename}`
  };
}
