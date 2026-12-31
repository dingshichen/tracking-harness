/**
 * #875 & #876 驱动层回归测试：
 * - 按目录优先级解析生效 Skill 根目录与内部脚本路径（同名项目覆盖全局、空格路径、防路径穿越与符号链接逃逸）；
 * - LocalShellDriver 与 SandboxShellDriver 通过 `options.argv` 直接执行含空格路径与特殊字符参数的脚本。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalEnvMetadataDriver,
  LocalShellDriver,
  listResolvedSkillRootsFromDirectories,
  resolveSkillFilePathFromDirectories
} from "../index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Skill 路径优先级解析与 argv 安全执行 (#875 / #876)", () => {
  it("preserves project-over-global precedence, handles spaces in paths, and blocks traversal/symlinks", async () => {
    const root = await makeTempDir("th-skill-resolve-");
    const workspaceRoot = path.join(root, "ws with space");
    const dataDir = path.join(root, "data dir");
    const homeDir = path.join(root, "home");
    const outsideFile = path.join(root, "secret.py");

    await fs.mkdir(path.join(workspaceRoot, ".tracking-harness", "skills", "demo", "scripts"), {
      recursive: true
    });
    await fs.mkdir(path.join(dataDir, "skills", "demo", "scripts"), { recursive: true });
    await fs.mkdir(path.join(dataDir, "skills", "global-only", "scripts", "sub dir"), {
      recursive: true
    });
    await fs.mkdir(homeDir, { recursive: true });
    await fs.writeFile(outsideFile, "print('outside')\n", "utf8");

    // 项目级与全局同名 demo
    await fs.writeFile(
      path.join(workspaceRoot, ".tracking-harness", "skills", "demo", "SKILL.md"),
      "---\nname: demo\ndescription: project demo\n---\n# Project Demo\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(workspaceRoot, ".tracking-harness", "skills", "demo", "scripts", "run.mjs"),
      "console.log('from-project');\n",
      "utf8"
    );

    await fs.writeFile(
      path.join(dataDir, "skills", "demo", "SKILL.md"),
      "---\nname: demo\ndescription: global demo\n---\n# Global Demo\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(dataDir, "skills", "demo", "scripts", "run.mjs"),
      "console.log('from-global');\n",
      "utf8"
    );

    // 全局独有技能（含空格子目录）
    await fs.writeFile(
      path.join(dataDir, "skills", "global-only", "SKILL.md"),
      "---\nname: global-only\ndescription: global only\n---\n# Global Only\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(dataDir, "skills", "global-only", "scripts", "sub dir", "tool script.mjs"),
      "console.log('from-global-only');\n",
      "utf8"
    );

    const envDriver = new LocalEnvMetadataDriver(homeDir, undefined, dataDir, {
      mode: "sandbox",
      sandboxId: "sb-test"
    });

    const roots = await envDriver.listResolvedSkillRoots(workspaceRoot);
    const demoRoot = roots.find((r) => r.skillId === "demo");
    const globalOnlyRoot = roots.find((r) => r.skillId === "global-only");

    expect(demoRoot?.scope).toBe("project");
    expect(demoRoot?.skillRootAbs).toBe(
      path.resolve(workspaceRoot, ".tracking-harness", "skills", "demo")
    );
    expect(globalOnlyRoot?.scope).toBe("global");
    expect(globalOnlyRoot?.skillRootAbs).toBe(path.resolve(dataDir, "skills", "global-only"));

    // 同名技能优先解析到项目级
    const resolvedDemo = await envDriver.resolveSkillFilePath(
      workspaceRoot,
      "demo",
      "scripts/run.mjs"
    );
    expect(resolvedDemo).not.toBeNull();
    expect(resolvedDemo?.scope).toBe("project");
    expect(resolvedDemo?.virtualPath).toBe("/skills/demo/scripts/run.mjs");
    expect(resolvedDemo?.fileAbs).toContain(".tracking-harness");

    // 兼容传入同 skillId 的 /skills/<id>/... 路径以及含空格子路径
    const resolvedSpace = await envDriver.resolveSkillFilePath(
      workspaceRoot,
      "global-only",
      "/skills/global-only/scripts/sub dir/tool script.mjs"
    );
    expect(resolvedSpace).not.toBeNull();
    expect(resolvedSpace?.virtualPath).toBe("/skills/global-only/scripts/sub dir/tool script.mjs");

    // 拒绝跨 skillId、路径穿越、反斜杠、目录路径与不存在文件
    expect(
      await envDriver.resolveSkillFilePath(workspaceRoot, "demo", "/skills/global-only/SKILL.md")
    ).toBeNull();
    expect(
      await envDriver.resolveSkillFilePath(workspaceRoot, "demo", "../../secret.py")
    ).toBeNull();
    expect(
      await envDriver.resolveSkillFilePath(workspaceRoot, "demo", "scripts\\run.mjs")
    ).toBeNull();
    expect(await envDriver.resolveSkillFilePath(workspaceRoot, "demo", "scripts")).toBeNull();
    expect(
      await envDriver.resolveSkillFilePath(workspaceRoot, "demo", "scripts/missing.mjs")
    ).toBeNull();

    // 符号链接逃逸校验（Windows 无管理员权限建 symlink 时跳过该断言）
    const linkPath = path.join(dataDir, "skills", "global-only", "scripts", "escape.py");
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideFile, linkPath);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      expect(
        await envDriver.resolveSkillFilePath(workspaceRoot, "global-only", "scripts/escape.py")
      ).toBeNull();
    }

    // 直接测试纯函数 listResolvedSkillRootsFromDirectories / resolveSkillFilePathFromDirectories
    const directRoots = await listResolvedSkillRootsFromDirectories([
      { dir: path.join(workspaceRoot, ".tracking-harness", "skills"), scope: "project" },
      { dir: path.join(dataDir, "skills"), scope: "global" }
    ]);
    expect(directRoots.map((r) => `${r.skillId}:${r.scope}`)).toEqual([
      "demo:project",
      "global-only:global"
    ]);
    expect(
      await resolveSkillFilePathFromDirectories(
        [{ dir: path.join(dataDir, "skills"), scope: "global" }],
        "demo",
        "scripts/run.mjs"
      )
    ).toMatchObject({ scope: "global", virtualPath: "/skills/demo/scripts/run.mjs" });
  });

  it("executes scripts via LocalShellDriver options.argv safely with spaces and shell metacharacters", async () => {
    const root = await makeTempDir("th-shell-argv-");
    const ws = path.join(root, "work dir");
    const scriptDir = path.join(root, "skill dir with spaces", "scripts");
    await fs.mkdir(ws, { recursive: true });
    await fs.mkdir(scriptDir, { recursive: true });

    const scriptFile = path.join(scriptDir, "echo args.mjs");
    await fs.writeFile(
      scriptFile,
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "const payload = {",
        "  cwd: process.cwd(),",
        "  args: process.argv.slice(2),",
        "  skillId: process.env.HARNESS_SKILL_ID || ''",
        "};",
        "fs.writeFileSync(path.join(process.cwd(), 'argv-result.json'), JSON.stringify(payload), 'utf8');",
        "console.log(JSON.stringify(payload));"
      ].join("\n"),
      "utf8"
    );

    const shell = new LocalShellDriver(ws);
    const weirdArg = "hello world & $(echo injected) 'quotes'";
    const res = await shell.execute("fallback-unused-when-argv-set", {
      cwd: ws,
      argv: {
        file: process.execPath,
        args: [scriptFile, "--msg", weirdArg]
      },
      env: { HARNESS_SKILL_ID: "demo-skill" }
    });

    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.output.trim()) as {
      cwd: string;
      args: string[];
      skillId: string;
    };
    expect(await fs.realpath(parsed.cwd)).toBe(await fs.realpath(ws));
    expect(parsed.args).toEqual(["--msg", weirdArg]);
    expect(parsed.skillId).toBe("demo-skill");

    const diskOut = JSON.parse(await fs.readFile(path.join(ws, "argv-result.json"), "utf8")) as {
      args: string[];
    };
    expect(diskOut.args).toEqual(["--msg", weirdArg]);
  });
});
