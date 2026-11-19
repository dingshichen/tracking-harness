import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  EnvironmentInfo,
  IEnvMetadataDriver,
  MemoryFileSummary,
  SkillSummary
} from "@tracking-harness/protocol";

const execFileAsync = promisify(execFile);

export class LocalEnvMetadataDriver implements IEnvMetadataDriver {
  async getEnvironmentInfo(activeRoot: string): Promise<EnvironmentInfo> {
    const resolved = path.resolve(activeRoot);
    let gitBranch: string | undefined;
    let gitDirtyCount: number | undefined;

    try {
      const { stdout: branchOut } = await execFileAsync(
        "git",
        ["rev-parse", "--abbrev-ref", "HEAD"],
        { cwd: resolved, timeout: 3000 }
      );
      gitBranch = branchOut.trim() || undefined;

      const { stdout: statusOut } = await execFileAsync(
        "git",
        ["status", "--porcelain"],
        { cwd: resolved, timeout: 3000 }
      );
      const lines = statusOut.split(/\r?\n/).filter((l) => l.trim().length > 0);
      gitDirtyCount = lines.length;
    } catch {
      // Not a git repository
    }

    return {
      hostLabel: "This computer",
      mode: "local",
      platform: `${os.platform()} (${os.arch()})`,
      workspaceRoots: [resolved],
      activeRoot: resolved,
      gitBranch,
      gitDirtyCount,
      vncAvailable: false
    };
  }

  async listSkills(workspaceRoot: string): Promise<SkillSummary[]> {
    const dirs = [
      path.join(workspaceRoot, ".tracking-harness", "skills"),
      path.join(os.homedir(), ".tracking-harness", "skills")
    ];
    const skills: SkillSummary[] = [];

    for (const baseDir of dirs) {
      const entries = await fs.readdir(baseDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const skillMd = path.join(baseDir, entry.name, "SKILL.md");
        const content = await fs.readFile(skillMd, "utf8").catch(() => null);
        if (!content) continue;
        const descMatch = content.match(/description:\s*(.+)/i);
        skills.push({
          id: entry.name,
          name: entry.name,
          description: descMatch?.[1]?.trim() ?? "Local workspace skill",
          path: `/skills/${entry.name}/SKILL.md`,
          enabled: true,
          tokensEstimate: Math.ceil(content.length / 4)
        });
      }
    }
    return skills;
  }

  async listMemoryFiles(workspaceRoot: string): Promise<MemoryFileSummary[]> {
    const candidates = [
      { path: path.join(workspaceRoot, "AGENTS.md"), virtualPath: "/memories/AGENTS.md", title: "Project AGENTS.md" },
      { path: path.join(workspaceRoot, ".tracking-harness", "MEMORY.md"), virtualPath: "/memories/MEMORY.md", title: "Workspace Memory" },
      { path: path.join(os.homedir(), ".tracking-harness", "AGENTS.md"), virtualPath: "/memories/USER_AGENTS.md", title: "Global User Memory" }
    ];

    const items: MemoryFileSummary[] = [];
    for (const c of candidates) {
      const st = await fs.stat(c.path).catch(() => null);
      if (!st?.isFile()) continue;
      const content = await fs.readFile(c.path, "utf8").catch(() => "");
      items.push({
        path: c.virtualPath,
        title: c.title,
        tokensEstimate: Math.max(1, Math.ceil(content.length / 4)),
        updatedAt: st.mtime.toISOString()
      });
    }
    return items;
  }
}
