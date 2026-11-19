import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxPlaywrightGuiDriver, SandboxShellDriver, SandboxVolumeFsDriver } from "../index.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await fs.rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("driver-sandbox", () => {
  it("isolates shared volume FS and executes shell commands", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-"));
    tmpDirs.push(dir);

    const fsDriver = new SandboxVolumeFsDriver(dir);
    await fsDriver.write("/bot/report.md", "# Bot Output\nStatus: OK\n");
    expect(await fsDriver.read("/bot/report.md")).toContain("Status: OK");

    await expect(fsDriver.read("../../etc/passwd")).rejects.toThrow(/traversal denied/);

    const shell = new SandboxShellDriver(dir);
    const res = await shell.execute("node -e \"console.log('sandbox-ok')\"");
    expect(res.exitCode).toBe(0);
    expect(res.output.trim()).toBe("sandbox-ok");
  });

  it("exposes GUI takeover capability and noVNC endpoint", () => {
    const browser = new SandboxPlaywrightGuiDriver({
      vncEndpoint: "ws://sandbox-1:6080"
    });
    expect(browser.isGuiCapable).toBe(true);
    expect(browser.getVncEndpoint()).toBe("ws://sandbox-1:6080");
  });
});
