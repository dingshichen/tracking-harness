import { describe, expect, it } from "vitest";
import { resolveDesktopDownload } from "../desktop-downloads.js";

describe("desktop downloads", () => {
  it.each([
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Windows", "windows.exe"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)", "macOS", "macos.dmg"]
  ])("按 %s 选择可下载的桌面客户端", (userAgent, platform, file) => {
    expect(resolveDesktopDownload(userAgent)).toEqual({
      label: `${platform} 客户端`,
      url: `/downloads/desktop/latest/tracking-harness-${file}`
    });
  });

  it.each([
    "Mozilla/5.0 (X11; Linux x86_64)",
    "Mozilla/5.0 (Linux; Android 14; Pixel 8)",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
    ""
  ])("不对不支持的平台 %s 提供下载", (userAgent) => {
    expect(resolveDesktopDownload(userAgent)).toBeNull();
  });
});
