import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_SKILL_IMPORT_SINGLE_FILE_BYTES,
  MAX_SKILL_IMPORT_TOTAL_BYTES
} from "@tracking-harness/protocol";
import { writeSkillToScopedDirectories } from "../skills-loader.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "th-skill-import-limits-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

/**
 * 技能目录导入体积上限（50 MB）与 Base64 二进制资源无损落盘回归测试。
 * @author ding.shichen
 */
describe("skills.import 50MB 上限与二进制文件支持", () => {
  it("允许导入超过原 2MB 上限的大文本与 Base64 二进制资源并原样落盘", async () => {
    const skillsBase = await makeTempDir();
    const scopedDirs = [{ dir: skillsBase, scope: "project" as const }];

    expect(MAX_SKILL_IMPORT_TOTAL_BYTES).toBe(50 * 1024 * 1024);
    expect(MAX_SKILL_IMPORT_SINGLE_FILE_BYTES).toBe(50 * 1024 * 1024);

    // 3 MB 文本参考文件 + 256 KB 含 NUL 字节的二进制模板（远超旧版 512 KB 单文件与 2 MB 总上限）
    const largeRefText = "A".repeat(3 * 1024 * 1024);
    const binaryAsset = Buffer.alloc(256 * 1024);
    binaryAsset[0] = 0x89;
    binaryAsset[1] = 0x50;
    binaryAsset[2] = 0x4e;
    binaryAsset[3] = 0x47;
    binaryAsset[4] = 0x00;
    binaryAsset[binaryAsset.length - 1] = 0xff;

    const saved = await writeSkillToScopedDirectories(scopedDirs, {
      id: "large-skill-pack",
      scope: "project",
      files: [
        {
          relativePath: "SKILL.md",
          content: "---\nname: large-skill-pack\ndescription: Large assets skill\n---\n\n# Large Skill"
        },
        {
          relativePath: "references/handbook.md",
          content: largeRefText
        },
        {
          relativePath: "assets/sample.bin",
          content: binaryAsset.toString("base64"),
          encoding: "base64"
        }
      ]
    });

    expect(saved.id).toBe("large-skill-pack");
    expect(saved.description).toBe("Large assets skill");

    const writtenRef = await fs.readFile(
      path.join(skillsBase, "large-skill-pack", "references", "handbook.md"),
      "utf8"
    );
    expect(writtenRef.length).toBe(largeRefText.length);

    const writtenBin = await fs.readFile(
      path.join(skillsBase, "large-skill-pack", "assets", "sample.bin")
    );
    expect(writtenBin.equals(binaryAsset)).toBe(true);
  });

  it("拒绝超过 50 MB 上限的单文件或目录总大小并返回 50 MB 中文提示", async () => {
    const skillsBase = await makeTempDir();
    const scopedDirs = [{ dir: skillsBase, scope: "project" as const }];

    // 两个各 26 MB 的文件合计 52 MB，单文件未超限但总大小超过 50 MB
    const partA = "x".repeat(26 * 1024 * 1024);
    const partB = "y".repeat(26 * 1024 * 1024);

    await expect(
      writeSkillToScopedDirectories(scopedDirs, {
        id: "over-total-50mb",
        scope: "project",
        files: [
          { relativePath: "SKILL.md", content: "# Too Big" },
          { relativePath: "data/part-a.txt", content: partA },
          { relativePath: "data/part-b.txt", content: partB }
        ]
      })
    ).rejects.toThrow("导入技能目录总大小超过上限（50 MB）。");

    // 单文件超过 50 MB
    const singleOver = "z".repeat(50 * 1024 * 1024 + 16);
    await expect(
      writeSkillToScopedDirectories(scopedDirs, {
        id: "over-single-50mb",
        scope: "project",
        files: [
          { relativePath: "SKILL.md", content: "# Too Big Single" },
          { relativePath: "data/huge.txt", content: singleOver }
        ]
      })
    ).rejects.toThrow("超过单文件大小上限（50 MB）");
  });
});
