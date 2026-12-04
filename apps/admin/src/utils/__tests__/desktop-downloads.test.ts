import { describe, expect, it } from "vitest";
import {
  resolveDesktopDownloadLabel,
  resolveDesktopDownloadPlatform,
  resolveDesktopDownloadUrl
} from "../desktop-downloads.js";

describe("desktop downloads", () => {
  it.each([
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "windows"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)", "macos"],
    ["Mozilla/5.0 (X11; Linux x86_64)", "linux"],
    ["Mozilla/5.0 (Linux; Android 14; Pixel 8)", "windows"]
  ])("识别 %s 为 %s", (userAgent, platform) => {
    expect(resolveDesktopDownloadPlatform(userAgent)).toBe(platform);
  });

  it("生成稳定的同源下载路径和中文文案", () => {
    expect(resolveDesktopDownloadUrl("macos")).toBe(
      "/downloads/desktop/latest/tracking-harness-macos.dmg"
    );
    expect(resolveDesktopDownloadLabel("linux")).toBe("Linux 客户端");
  });
});
