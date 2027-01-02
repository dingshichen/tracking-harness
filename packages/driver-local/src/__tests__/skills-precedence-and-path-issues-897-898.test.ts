/**
 * Issues #897 & #898 回归测试：
 * - #897：同名项目 Skill 的 SKILL.md 为空（0 字节或仅空白）时，发现列表、根目录列表、清单读取、
 *         目录枚举与脚本解析统一选中同一个有效来源（全局版），并在项目版恢复有效内容后统一切回项目版；
 * - #898：`resolveSkillFilePathFromDirectories` 严格区分带前导 `/` 的 `/skills/<id>/...` 虚拟路径
 *         与 Skill 内真实相对路径 `skills/<id>/...`，同时兼容 `./` 相对段并持续阻断 `..` 穿越与跨 Skill 引用。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectSkillsFromDirectories,
  listResolvedSkillRootsFromDirectories,
  listSkillEntriesFromDirectories,
  readSkillFileFromDirectories,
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

describe("Issue #897: Skill 来源一致性（空 SKILL.md 回退与恢复）", () => {
  it("selects global source consistently across discovery, root listing, manifest read, entry listing, and script resolution when project SKILL.md is empty or whitespace-only", async () => {
    const root = await makeTempDir("th-skill-897-");
    const projectSkillsDir = path.join(root, "project-skills");
    const globalSkillsDir = path.join(root, "global-skills");

    await fs.mkdir(path.join(projectSkillsDir, "demo", "scripts"), { recursive: true });
    await fs.mkdir(path.join(globalSkillsDir, "demo", "scripts"), { recursive: true });
    await fs.mkdir(path.join(globalSkillsDir, "global-only", "scripts"), { recursive: true });

    // 项目版 SKILL.md 为 0 字节，全局版有效
    await fs.writeFile(path.join(projectSkillsDir, "demo", "SKILL.md"), "", "utf8");
    await fs.writeFile(
      path.join(projectSkillsDir, "demo", "scripts", "demo.js"),
      "console.log('project');\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(projectSkillsDir, "demo", "scripts", "project-only.js"),
      "console.log('project-only');\n",
      "utf8"
    );

    await fs.writeFile(
      path.join(globalSkillsDir, "demo", "SKILL.md"),
      "# Global demo\nUse global script.\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(globalSkillsDir, "demo", "scripts", "demo.js"),
      "console.log('global');\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(globalSkillsDir, "demo", "scripts", "global-only.js"),
      "console.log('global-only');\n",
      "utf8"
    );

    await fs.writeFile(
      path.join(globalSkillsDir, "global-only", "SKILL.md"),
      "# Only Global\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(globalSkillsDir, "global-only", "scripts", "run.js"),
      "console.log('only');\n",
      "utf8"
    );

    const dirs = [
      { dir: projectSkillsDir, scope: "project" as const },
      { dir: globalSkillsDir, scope: "global" as const }
    ];

    // 1. 0 字节项目清单：所有入口必须统一选中 global
    const skills = await collectSkillsFromDirectories(dirs);
    const demoSummary = skills.find((s) => s.id === "demo");
    expect(demoSummary?.scope).toBe("global");

    const roots = await listResolvedSkillRootsFromDirectories(dirs);
    const demoRoot = roots.find((r) => r.skillId === "demo");
    expect(demoRoot?.scope).toBe("global");
    expect(demoRoot?.skillRootAbs).toBe(path.resolve(globalSkillsDir, "demo"));

    const manifestText = await readSkillFileFromDirectories(dirs, "/demo/SKILL.md");
    expect(manifestText).toContain("# Global demo");

    const scriptContent = await readSkillFileFromDirectories(dirs, "/demo/scripts/demo.js");
    expect(scriptContent).toContain("global");
    expect(scriptContent).not.toContain("project");

    const scriptEntries = await listSkillEntriesFromDirectories(dirs, "/demo/scripts");
    expect(scriptEntries?.map((e) => e.name)).toEqual(["demo.js", "global-only.js"]);

    const resolvedScript = await resolveSkillFilePathFromDirectories(dirs, "demo", "scripts/demo.js");
    expect(resolvedScript?.scope).toBe("global");
    expect(await fs.readFile(resolvedScript!.fileAbs, "utf8")).toContain("global");

    // 2. 仅空白/BOM 项目清单：同样统一选中 global
    await fs.writeFile(path.join(projectSkillsDir, "demo", "SKILL.md"), "\uFEFF  \r\n\t \n", "utf8");
    expect((await collectSkillsFromDirectories(dirs)).find((s) => s.id === "demo")?.scope).toBe("global");
    expect((await listResolvedSkillRootsFromDirectories(dirs)).find((r) => r.skillId === "demo")?.scope).toBe("global");
    expect((await resolveSkillFilePathFromDirectories(dirs, "demo", "scripts/demo.js"))?.scope).toBe("global");

    // 3. 仅全局存在技能正常解析
    expect((await resolveSkillFilePathFromDirectories(dirs, "global-only", "scripts/run.js"))?.scope).toBe("global");

    // 4. 项目版 SKILL.md 恢复有效内容后：所有入口统一切回 project
    await fs.writeFile(
      path.join(projectSkillsDir, "demo", "SKILL.md"),
      "---\nname: demo\ndescription: project override\n---\n# Project demo\n",
      "utf8"
    );
    expect((await collectSkillsFromDirectories(dirs)).find((s) => s.id === "demo")?.scope).toBe("project");
    expect((await listResolvedSkillRootsFromDirectories(dirs)).find((r) => r.skillId === "demo")?.scope).toBe("project");
    expect(await readSkillFileFromDirectories(dirs, "/demo/SKILL.md")).toContain("# Project demo");
    expect((await listSkillEntriesFromDirectories(dirs, "/demo/scripts"))?.map((e) => e.name)).toEqual([
      "demo.js",
      "project-only.js"
    ]);
    const restoredScript = await resolveSkillFilePathFromDirectories(dirs, "demo", "scripts/demo.js");
    expect(restoredScript?.scope).toBe("project");
    expect(await fs.readFile(restoredScript!.fileAbs, "utf8")).toContain("project");
  });
});

describe("Issue #898: 严格区分相对路径与 /skills 虚拟路径并兼容 ./", () => {
  it("resolves nested skills/<id>/... relative paths, /skills/<id>/... virtual paths, and ./ segments without confusion", async () => {
    const root = await makeTempDir("th-skill-898-");
    const skillsDir = path.join(root, "skills");
    const demoDir = path.join(skillsDir, "demo");
    const otherDir = path.join(skillsDir, "other");

    await fs.mkdir(path.join(demoDir, "scripts"), { recursive: true });
    await fs.mkdir(path.join(demoDir, "skills", "demo", "scripts"), { recursive: true });
    await fs.mkdir(path.join(otherDir, "scripts"), { recursive: true });

    await fs.writeFile(path.join(demoDir, "SKILL.md"), "# Demo\n", "utf8");
    await fs.writeFile(path.join(demoDir, "scripts", "demo.js"), "console.log('global');\n", "utf8");
    await fs.writeFile(
      path.join(demoDir, "scripts", "only-top.js"),
      "console.log('only-top');\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(demoDir, "skills", "demo", "scripts", "demo.js"),
      "console.log('nested');\n",
      "utf8"
    );

    await fs.writeFile(path.join(otherDir, "SKILL.md"), "# Other\n", "utf8");
    await fs.writeFile(path.join(otherDir, "scripts", "demo.js"), "console.log('other');\n", "utf8");

    const dirs = [{ dir: skillsDir, scope: "project" as const }];

    // 文件工具读取嵌套路径
    const readNested = await readSkillFileFromDirectories(dirs, "/demo/skills/demo/scripts/demo.js");
    expect(readNested).toContain("nested");

    // 1. 无前导斜杠的相对路径 skills/demo/scripts/demo.js -> 命中嵌套文件
    const resolvedNested = await resolveSkillFilePathFromDirectories(
      dirs,
      "demo",
      "skills/demo/scripts/demo.js"
    );
    expect(resolvedNested).not.toBeNull();
    expect(resolvedNested?.relativePath).toBe("skills/demo/scripts/demo.js");
    expect(resolvedNested?.virtualPath).toBe("/skills/demo/skills/demo/scripts/demo.js");
    expect(await fs.readFile(resolvedNested!.fileAbs, "utf8")).toContain("nested");

    // 2. 带前导斜杠的明确虚拟路径 /skills/demo/scripts/demo.js -> 命中顶层 scripts/demo.js
    const resolvedVirtual = await resolveSkillFilePathFromDirectories(
      dirs,
      "demo",
      "/skills/demo/scripts/demo.js"
    );
    expect(resolvedVirtual).not.toBeNull();
    expect(resolvedVirtual?.relativePath).toBe("scripts/demo.js");
    expect(resolvedVirtual?.virtualPath).toBe("/skills/demo/scripts/demo.js");
    expect(await fs.readFile(resolvedVirtual!.fileAbs, "utf8")).toContain("global");

    // 3. 兼容 ./scripts/demo.js 与 scripts/./demo.js 以及 ./skills/demo/scripts/demo.js
    const resolvedDot = await resolveSkillFilePathFromDirectories(dirs, "demo", "./scripts/demo.js");
    expect(resolvedDot).not.toBeNull();
    expect(resolvedDot?.relativePath).toBe("scripts/demo.js");
    expect(await fs.readFile(resolvedDot!.fileAbs, "utf8")).toContain("global");

    const resolvedMidDot = await resolveSkillFilePathFromDirectories(
      dirs,
      "demo",
      "scripts/./demo.js"
    );
    expect(resolvedMidDot?.relativePath).toBe("scripts/demo.js");

    const resolvedDotNested = await resolveSkillFilePathFromDirectories(
      dirs,
      "demo",
      "./skills/demo/scripts/demo.js"
    );
    expect(resolvedDotNested?.relativePath).toBe("skills/demo/scripts/demo.js");
    expect(await fs.readFile(resolvedDotNested!.fileAbs, "utf8")).toContain("nested");

    // 4. 无前导斜杠 skills/demo/scripts/only-top.js（嵌套路径不存在）绝不静默误选 scripts/only-top.js
    expect(
      await resolveSkillFilePathFromDirectories(dirs, "demo", "skills/demo/scripts/only-top.js")
    ).toBeNull();

    // 5. 保留父目录穿越和跨 Skill 校验
    expect(await resolveSkillFilePathFromDirectories(dirs, "demo", "../other/scripts/demo.js")).toBeNull();
    expect(await resolveSkillFilePathFromDirectories(dirs, "demo", "./../other/scripts/demo.js")).toBeNull();
    expect(await resolveSkillFilePathFromDirectories(dirs, "demo", "/skills/other/scripts/demo.js")).toBeNull();
    expect(await resolveSkillFilePathFromDirectories(dirs, "demo", "/skills/demo/../other/scripts/demo.js")).toBeNull();
    expect(await resolveSkillFilePathFromDirectories(dirs, "demo", ".")).toBeNull();
    expect(await resolveSkillFilePathFromDirectories(dirs, "demo", "./")).toBeNull();
  });
});
