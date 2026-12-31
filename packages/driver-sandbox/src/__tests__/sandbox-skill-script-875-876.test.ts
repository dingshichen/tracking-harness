/**
 * #875 & #876 沙箱驱动回归测试：
 * 验证 `SandboxEnvMetadataDriver` 的 `listResolvedSkillRoots` / `resolveSkillFilePath` 优先级解析，
 * 以及 `SandboxShellDriver` 的 `options.argv` 直接执行（空格路径与特殊参数免疫 Shell 解析）。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxEnvMetadataDriver, SandboxShellDriver } from "../index.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await fs.rm(tmpDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("SandboxEnvMetadataDriver & SandboxShellDriver skill script support (#875 / #876)", () => {
  it("resolves global /data/skills and project overrides and executes scripts via argv safely", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-skill-875-"));
    tmpDirs.push(base);
    const workspaceRoot = path.join(base, "workspace");
    const dataDir = path.join(base, "data");
    const homeDir = path.join(base, "home");

    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.mkdir(path.join(dataDir, "skills", "demo", "scripts", "my dir"), { recursive: true });
    await fs.mkdir(homeDir, { recursive: true });

    await fs.writeFile(
      path.join(dataDir, "skills", "demo", "SKILL.md"),
      "---\nname: demo\ndescription: Sandbox global demo\n---\n# Demo\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(dataDir, "skills", "demo", "scripts", "my dir", "run.mjs"),
      [
        "import fs from 'node:fs';",
        "fs.writeFileSync('sbx-out.txt', `${process.argv[2]}|${process.env.HARNESS_SKILL_ID}`, 'utf8');",
        "console.log('SBX_ARGV_OK');"
      ].join("\n"),
      "utf8"
    );

    const env = new SandboxEnvMetadataDriver("sbx-875", dataDir, ":memory:", homeDir, false);
    const roots = await env.listResolvedSkillRoots(workspaceRoot);
    expect(roots.find((r) => r.skillId === "demo")?.scope).toBe("global");

    const resolved = await env.resolveSkillFilePath(
      workspaceRoot,
      "demo",
      "scripts/my dir/run.mjs"
    );
    expect(resolved).not.toBeNull();
    expect(resolved?.virtualPath).toBe("/skills/demo/scripts/my dir/run.mjs");

    const shell = new SandboxShellDriver(workspaceRoot);
    const res = await shell.execute("ignored-when-argv-used", {
      cwd: workspaceRoot,
      argv: {
        file: process.execPath,
        args: [resolved!.fileAbs, "arg with space & $VAR"]
      },
      env: { HARNESS_SKILL_ID: resolved!.skillId }
    });
    expect(res.exitCode).toBe(0);
    expect(res.output).toContain("SBX_ARGV_OK");
    expect(await fs.readFile(path.join(workspaceRoot, "sbx-out.txt"), "utf8")).toBe(
      "arg with space & $VAR|demo"
    );
  });
});
