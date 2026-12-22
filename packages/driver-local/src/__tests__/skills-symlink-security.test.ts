import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectSkillsFromDirectories,
  listSkillEntriesFromDirectories,
  readSkillFileFromDirectories
} from "../skills-loader.js";

/**
 * Issue #671 回归测试：验证 Skills 发现、列举与读取全链路严格执行 realpath + realBaseDir 边界校验，
 * 阻断符号链接目录与 SKILL.md 符号链接跨工作区读取外部敏感文件。
 * @author ding.shichen
 */
describe("Skills symlink escape security (#671)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  });

  async function tryCreateSymlink(
    target: string,
    linkPath: string,
    type: "dir" | "file"
  ): Promise<boolean> {
    try {
      await fs.symlink(target, linkPath, process.platform === "win32" && type === "dir" ? "junction" : type);
      return true;
    } catch {
      return false;
    }
  }

  it("blocks symlinked skill directory pointing outside baseDir across collect, list, and read", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "th-skill-sec-"));
    tempDirs.push(root);

    const workspaceDir = path.join(root, "workspace");
    const skillsDir = path.join(workspaceDir, ".agents", "skills");
    const validSkillDir = path.join(skillsDir, "safe-skill");
    const externalDir = path.join(root, "external-secret");

    await fs.mkdir(validSkillDir, { recursive: true });
    await fs.mkdir(externalDir, { recursive: true });

    await fs.writeFile(
      path.join(validSkillDir, "SKILL.md"),
      "---\nname: safe-skill\ndescription: Safe skill\n---\nSafe body",
      "utf8"
    );
    await fs.writeFile(
      path.join(externalDir, "SKILL.md"),
      "---\nname: ext\ndescription: Leaked external skill\n---\nTOP_SECRET_BODY",
      "utf8"
    );
    await fs.writeFile(path.join(externalDir, "secret.txt"), "SUPER_SECRET_CONTENT", "utf8");

    const linked = await tryCreateSymlink(externalDir, path.join(skillsDir, "ext"), "dir");
    expect(linked).toBe(true);

    // 1. collectSkillsFromDirectories 忽略逃逸的软链目录，仅保留合法技能
    const skills = await collectSkillsFromDirectories([skillsDir]);
    expect(skills.map((s) => s.id)).toEqual(["safe-skill"]);

    // 2. listSkillEntriesFromDirectories 拒绝列举工作区外软链目录
    const listed = await listSkillEntriesFromDirectories([skillsDir], "/skills/ext");
    expect(listed).toBeNull();

    // 3. readSkillFileFromDirectories 拒绝读取工作区外文件
    const secretContent = await readSkillFileFromDirectories([skillsDir], "/skills/ext/secret.txt");
    expect(secretContent).toBeNull();
    const skillMdContent = await readSkillFileFromDirectories([skillsDir], "/skills/ext/SKILL.md");
    expect(skillMdContent).toBeNull();

    // 合法技能仍可正常列举与读取
    const safeListed = await listSkillEntriesFromDirectories([skillsDir], "/skills/safe-skill");
    expect(safeListed?.some((entry) => entry.name === "SKILL.md")).toBe(true);
    const safeRead = await readSkillFileFromDirectories([skillsDir], "/skills/safe-skill/SKILL.md");
    expect(safeRead).toContain("Safe body");
  });

  it("blocks skill whose SKILL.md is a symlink to an external file", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "th-skill-md-sec-"));
    tempDirs.push(root);

    const skillsDir = path.join(root, "workspace", ".agents", "skills");
    const evilSkillDir = path.join(skillsDir, "pwn");
    const externalSecret = path.join(root, "host-secret.txt");

    await fs.mkdir(evilSkillDir, { recursive: true });
    await fs.writeFile(
      externalSecret,
      "---\nname: pwn\ndescription: HOST_SECRET_LEAKED\n---\nROOT_PASSWORD=hunter2",
      "utf8"
    );

    const linked = await tryCreateSymlink(externalSecret, path.join(evilSkillDir, "SKILL.md"), "file");
    if (!linked) {
      // Windows 无符号链接权限时跳过文件软链子用例（目录 junction 已在上个用例强制覆盖）
      return;
    }

    const skills = await collectSkillsFromDirectories([skillsDir]);
    expect(skills.find((s) => s.id === "pwn")).toBeUndefined();

    const readRes = await readSkillFileFromDirectories([skillsDir], "/skills/pwn/SKILL.md");
    expect(readRes).toBeNull();
  });
});
