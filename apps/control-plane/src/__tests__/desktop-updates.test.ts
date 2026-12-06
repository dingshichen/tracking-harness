import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createControlPlaneServer, type ControlPlaneInstance } from "../server.js";

const BUMP_SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../scripts/bump-desktop-version.mjs"
);

const tempDirs: string[] = [];
const servers: ControlPlaneInstance[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop();
    if (srv) await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("Desktop Updates Control Plane Routes", () => {
  it("returns 204 when no desktop release has been published yet", async () => {
    const releaseDir = await makeTempDir("th-desktop-updates-empty-");
    const cp = await createControlPlaneServer({
      pgliteDir: "memory://",
      autoSyncModelCatalog: false,
      autoSandboxUpgradeLoop: false,
      desktopReleaseDir: releaseDir
    });
    servers.push(cp);

    const res = await cp.app.inject({
      method: "GET",
      url: "/api/desktop/updates/latest.json"
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers["cache-control"]).toBe("no-store");
  }, 15_000);

  it("serves Tauri updater manifest with dynamic origin URLs and streams installer safely", async () => {
    const releaseDir = await makeTempDir("th-desktop-updates-valid-");
    const releaseId = "v0.1.2-20261206-083000-abcdef123456-1234";
    const relFolder = path.join(releaseDir, "releases", releaseId);
    const latestFolder = path.join(releaseDir, "latest");
    await fs.mkdir(relFolder, { recursive: true });
    await fs.mkdir(latestFolder, { recursive: true });

    const installerBytes = Buffer.from("FAKE_NSIS_INSTALLER_PAYLOAD_0_1_2");
    const fileName = "tracking-harness-windows-0.1.2-setup.exe";
    await fs.writeFile(path.join(relFolder, fileName), installerBytes);

    const manifest = {
      version: "0.1.2",
      pubDate: "2026-12-06T08:30:00Z",
      notes: "新增客户端自动更新模式与手动更新按钮",
      releaseId,
      sourceRevision: "0123456789abcdef0123456789abcdef01234567",
      platforms: {
        "windows-x86_64": {
          fileName,
          signature: "dW50cnVzdGVkIGNvbW1lbnQ6IGZha2Utc2lnCg==",
          sha256: "abc123",
          size: installerBytes.length
        },
        "darwin-aarch64": {
          fileName: "tracking-harness-darwin-0.1.2.app.tar.gz",
          signature: "bWFjLXNpZwo=",
          sha256: "def456",
          size: 42
        }
      }
    };
    await fs.writeFile(path.join(latestFolder, "latest.json"), JSON.stringify(manifest), "utf8");

    const cp = await createControlPlaneServer({
      pgliteDir: "memory://",
      autoSyncModelCatalog: false,
      autoSandboxUpgradeLoop: false,
      desktopReleaseDir: releaseDir
    });
    servers.push(cp);

    const res = await cp.app.inject({
      method: "GET",
      url: "/api/desktop/updates/latest.json",
      headers: {
        host: "172.31.128.29:17721",
        "x-forwarded-proto": "http"
      }
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const payload = res.json() as {
      version: string;
      notes: string;
      pub_date: string;
      platforms: Record<string, { signature: string; url: string }>;
    };
    expect(payload.version).toBe("0.1.2");
    expect(payload.notes).toBe("新增客户端自动更新模式与手动更新按钮");
    expect(payload.pub_date).toBe("2026-12-06T08:30:00Z");
    expect(payload.platforms["windows-x86_64"]).toEqual({
      signature: "dW50cnVzdGVkIGNvbW1lbnQ6IGZha2Utc2lnCg==",
      url: `http://172.31.128.29:17721/api/desktop/updates/files/${releaseId}/${fileName}`
    });
    expect(payload.platforms["darwin-aarch64"]?.url).toBe(
      `http://172.31.128.29:17721/api/desktop/updates/files/${releaseId}/tracking-harness-darwin-0.1.2.app.tar.gz`
    );

    const downloadRes = await cp.app.inject({
      method: "GET",
      url: `/api/desktop/updates/files/${releaseId}/${fileName}`
    });
    expect(downloadRes.statusCode).toBe(200);
    expect(downloadRes.headers["content-type"]).toBe("application/octet-stream");
    expect(downloadRes.rawPayload.equals(installerBytes)).toBe(true);

    // 路径穿越与非法后缀必须被拒绝
    const traversalRes = await cp.app.inject({
      method: "GET",
      url: "/api/desktop/updates/files/..%2F..%2Fetc/passwd.exe"
    });
    expect(traversalRes.statusCode).toBe(400);

    const badExtRes = await cp.app.inject({
      method: "GET",
      url: `/api/desktop/updates/files/${releaseId}/latest.json`
    });
    expect(badExtRes.statusCode).toBe(400);
  }, 15_000);
});

describe("Desktop Version Bump Script", () => {
  it("parses, compares, bumps, and syncs all desktop version manifests via CLI", async () => {
    const fakeRepo = await makeTempDir("th-bump-version-");
    await fs.mkdir(path.join(fakeRepo, "apps/desktop/src-tauri"), { recursive: true });
    await fs.writeFile(
      path.join(fakeRepo, "apps/desktop/package.json"),
      JSON.stringify({ name: "@tracking-harness/desktop", version: "0.1.0" }, null, 2),
      "utf8"
    );
    await fs.writeFile(
      path.join(fakeRepo, "apps/desktop/src-tauri/tauri.conf.json"),
      JSON.stringify({ productName: "Tracking Harness", version: "0.1.0" }, null, 2),
      "utf8"
    );
    await fs.writeFile(
      path.join(fakeRepo, "apps/desktop/src-tauri/Cargo.toml"),
      `[package]\nname = "tracking-harness-desktop"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\ntauri = "2"\n`,
      "utf8"
    );
    await fs.writeFile(
      path.join(fakeRepo, "apps/desktop/src-tauri/Cargo.lock"),
      `[[package]]\nname = "tracking-harness-desktop"\nversion = "0.1.0"\ndependencies = []\n`,
      "utf8"
    );

    const runBump = (args: string[]) =>
      execFileSync(process.execPath, [BUMP_SCRIPT_PATH, "--root", fakeRepo, ...args], {
        encoding: "utf8"
      }).trim();

    expect(runBump(["--current"])).toBe("0.1.0");
    expect(runBump(["--bump", "patch"])).toBe("0.1.1");
    expect(runBump(["--current"])).toBe("0.1.1");
    expect(runBump(["--bump", "minor"])).toBe("0.2.0");
    expect(runBump(["--version", "1.0.0"])).toBe("1.0.0");

    const pkg = JSON.parse(
      await fs.readFile(path.join(fakeRepo, "apps/desktop/package.json"), "utf8")
    ) as { version: string };
    const tauri = JSON.parse(
      await fs.readFile(path.join(fakeRepo, "apps/desktop/src-tauri/tauri.conf.json"), "utf8")
    ) as { version: string };
    const cargo = await fs.readFile(
      path.join(fakeRepo, "apps/desktop/src-tauri/Cargo.toml"),
      "utf8"
    );
    const lockText = await fs.readFile(
      path.join(fakeRepo, "apps/desktop/src-tauri/Cargo.lock"),
      "utf8"
    );
    expect(pkg.version).toBe("1.0.0");
    expect(tauri.version).toBe("1.0.0");
    expect(cargo).toContain('version = "1.0.0"');
    expect(lockText).toContain('version = "1.0.0"');

    // 拒绝降级与 Windows 超限数字段
    expect(() => runBump(["--version", "0.9.9"])).toThrow();
    expect(() => runBump(["--version", "1.0.70000"])).toThrow();
  });
});
