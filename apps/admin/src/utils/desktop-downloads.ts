const WINDOWS_DOWNLOAD = {
  label: "Windows 客户端",
  url: "/downloads/desktop/latest/tracking-harness-windows.exe"
};

export function resolveDesktopDownload(userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent) {
  return /Windows NT/i.test(userAgent) ? WINDOWS_DOWNLOAD : null;
}
