import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeSkillToScopedDirectories } from "../skills-loader.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "th-skill-import-835-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Issue #835: 覆盖导入 Skill 冲突预检与失败原子回滚", () => {
  it("覆盖导入后续文件与已有目录同名冲突时报错，且原有 SKILL.md 与引用文件保持原版不被替换", async () => {
    const skillsBase = await makeTempDir();
    const scopedDirs = [{ dir: skillsBase, scope: "project" as const }];

    const originalSkillMd = [
      "---",
      "name: round5-probe",
      "description: original",
      "---",
      "",
      "# Original Body"
    ].join("\n");
    const originalLegacyRef = "# Legacy Reference\nkeep-me-intact\n";

    const first = await writeSkillToScopedDirectories(scopedDirs, {
      id: "round5-probe",
      scope: "project",
      files: [
        { relativePath: "SKILL.md", content: originalSkillMd },
        { relativePath: "references/legacy.md", content: originalLegacyRef }
      ]
    });
    expect(first.description).toBe("original");

    const replacementSkillMd = [
      "---",
      "name: round5-probe",
      "description: replacement",
      "---",
      "",
      "# Replacement Body"
    ].join("\n");

    // 第二次以 overwrite: true 导入，先给 SKILL.md 再给与原目录 references 同名的普通文件
    await expect(
      writeSkillToScopedDirectories(scopedDirs, {
        id: "round5-probe",
        scope: "project",
        overwrite: true,
        files: [
          { relativePath: "SKILL.md", content: replacementSkillMd },
          { relativePath: "references", content: "conflicting file content" }
        ]
      })
    ).rejects.toThrow("目标路径为目录而非文件，无法写入");

    // 校验原 SKILL.md 未被替换，原引用文件仍完好
    const actualSkillMd = await fs.readFile(
      path.join(skillsBase, "round5-probe", "SKILL.md"),
      "utf8"
    );
    const actualLegacyRef = await fs.readFile(
      path.join(skillsBase, "round5-probe", "references", "legacy.md"),
      "utf8"
    );
    expect(actualSkillMd).toBe(originalSkillMd);
    expect(actualLegacyRef).toBe(originalLegacyRef);
  });

  it("覆盖导入后续文件的父级目录与已有普通文件冲突时报错，且原技能文件完好无损", async () => {
    const skillsBase = await makeTempDir();
    const scopedDirs = [{ dir: skillsBase, scope: "project" as const }];

    const originalSkillMd = "---\ndescription: original-v1\n---\n# v1\n";
    await writeSkillToScopedDirectories(scopedDirs, {
      id: "file-vs-dir-probe",
      scope: "project",
      files: [
        { relativePath: "SKILL.md", content: originalSkillMd },
        { relativePath: "notes", content: "original-notes-file" }
      ]
    });

    await expect(
      writeSkillToScopedDirectories(scopedDirs, {
        id: "file-vs-dir-probe",
        scope: "project",
        overwrite: true,
        files: [
          { relativePath: "SKILL.md", content: "---\ndescription: replacement-v2\n---\n# v2\n" },
          { relativePath: "notes/sub.md", content: "nested under existing file" }
        ]
      })
    ).rejects.toThrow("父级路径已存在同名文件，无法创建目录");

    expect(
      await fs.readFile(path.join(skillsBase, "file-vs-dir-probe", "SKILL.md"), "utf8")
    ).toBe(originalSkillMd);
    expect(
      await fs.readFile(path.join(skillsBase, "file-vs-dir-probe", "notes"), "utf8")
    ).toBe("original-notes-file");
  });

  it("单次导入批次内存在文件与目录路径互撞时在写入前拒绝，不产生脏文件", async () => {
    const skillsBase = await makeTempDir();
    const scopedDirs = [{ dir: skillsBase, scope: "project" as const }];

    await expect(
      writeSkillToScopedDirectories(scopedDirs, {
        id: "intra-batch-conflict",
        scope: "project",
        files: [
          { relativePath: "SKILL.md", content: "---\ndescription: batch\n---\n# batch\n" },
          { relativePath: "docs", content: "as file" },
          { relativePath: "docs/readme.md", content: "as nested file" }
        ]
      })
    ).rejects.toThrow("目标路径为目录而非文件，无法写入");

    const exists = await fs
      .lstat(path.join(skillsBase, "intra-batch-conflict"))
      .catch(() => null);
    expect(exists).toBeNull();
  });
});
