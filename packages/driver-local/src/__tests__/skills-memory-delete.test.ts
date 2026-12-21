/**
 * Skills 与记忆文件安全删除回归测试（Issue #635）。
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  deleteMemoryFileFromCandidates,
  deleteSkillFromScopedDirectories,
  type MemoryFileCandidate,
  type ScopedSkillDirectory
} from "../index.js";

const tempRoots: string[] = [];

async function makeTempRoot(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => {}))
  );
});

describe("skills.delete and memories.delete security (#635)", () => {
  it("deletes valid skill directory inside writable scope and rejects traversal/symlink", async () => {
    const root = await makeTempRoot("th-skill-del-");
    const skillsBase = path.join(root, ".tracking-harness", "skills");
    const outsideDir = path.join(root, "outside-secret");
    await fs.mkdir(path.join(skillsBase, "valid-skill"), { recursive: true });
    await fs.writeFile(path.join(skillsBase, "valid-skill", "SKILL.md"), "# valid\n", "utf8");
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, "SKILL.md"), "# secret\n", "utf8");

    const dirs: ScopedSkillDirectory[] = [{ dir: skillsBase, scope: "project" }];

    // 正常删除
    const deleted = await deleteSkillFromScopedDirectories(dirs, "valid-skill", "project");
    expect(deleted).toBe(true);
    await expect(fs.access(path.join(skillsBase, "valid-skill"))).rejects.toThrow();

    // 不存在返回 false
    expect(await deleteSkillFromScopedDirectories(dirs, "missing-skill", "project")).toBe(false);

    // 路径穿越拒绝
    await expect(deleteSkillFromScopedDirectories(dirs, "../outside-secret", "project")).rejects.toThrow();

    // 符号链接目录拒绝
    const linkPath = path.join(skillsBase, "linked-skill");
    await fs.symlink(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
    await expect(deleteSkillFromScopedDirectories(dirs, "linked-skill", "project")).rejects.toThrow();
    await expect(fs.access(path.join(outsideDir, "SKILL.md"))).resolves.toBeUndefined();
  });

  it("deletes whitelisted memory file and rejects unauthorized/traversal paths", async () => {
    const root = await makeTempRoot("th-mem-del-");
    const agentsPath = path.join(root, "AGENTS.md");
    await fs.writeFile(agentsPath, "# rules\n", "utf8");

    const candidates: MemoryFileCandidate[] = [
      {
        absPath: agentsPath,
        allowedRoot: root,
        virtualPath: "/memories/AGENTS.md",
        title: "Project AGENTS.md",
        scope: "project"
      }
    ];

    expect(await deleteMemoryFileFromCandidates(candidates, "/memories/AGENTS.md")).toBe(true);
    await expect(fs.access(agentsPath)).rejects.toThrow();

    // 二次删除不存在返回 false
    expect(await deleteMemoryFileFromCandidates(candidates, "/memories/AGENTS.md")).toBe(false);

    // 未在白名单/路径穿越拒绝
    await expect(deleteMemoryFileFromCandidates(candidates, "/memories/../etc/passwd")).rejects.toThrow();
    await expect(deleteMemoryFileFromCandidates(candidates, "/memories/UNKNOWN.md")).rejects.toThrow();
  });
});
