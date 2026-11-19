import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  EnvironmentInfo,
  IEnvMetadataDriver,
  MemoryFileSummary,
  SkillSummary
} from "@tracking-harness/protocol";

const execFileAsync = promisify(execFile);

export class SandboxEnvMetadataDriver implements IEnvMetadataDriver {
  constructor(
    private readonly sandboxId: string,
    private readonly dataDir = "/data"
  ) {}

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
      const { stdout: stOut } = await execFileAsync("git", ["status", "--porcelain"], {
        cwd: resolved,
        timeout: 3000
      });
      gitDirtyCount = stOut.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
    } catch {
      // Not a git repo
    }

    return {
      hostLabel: `Cloud Sandbox (${this.sandboxId})`,
      mode: "sandbox",
      platform: "linux-container",
      workspaceRoots: [resolved],
      activeRoot: resolved,
      gitBranch,
      gitDirtyCount,
      sandboxId: this.sandboxId,
      vncAvailable: true
    };
  }

  async listSkills(workspaceRoot: string): Promise<SkillSummary[]> {
    const dirs = [
      path.join(workspaceRoot, ".tracking-harness", "skills"),
      path.join(this.dataDir, "skills")
    ];
    const out: SkillSummary[] = [];
    for (const dir of dirs) {
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const body = await fs.readFile(path.join(dir, entry.name, "SKILL.md"), "utf8").catch(() => null);
        if (!body) continue;
        const desc = body.match(/description:\s*(.+)/i)?.[1]?.trim() ?? "Sandbox skill";
        out.push({
          id: entry.name,
          name: entry.name,
          description: desc,
          path: `/skills/${entry.name}/SKILL.md`,
          enabled: true,
          tokensEstimate: Math.ceil(body.length / 4)
        });
      }
    }
    return out;
  }

  async listMemoryFiles(workspaceRoot: string): Promise<MemoryFileSummary[]> {
    const candidates = [
      { abs: path.join(workspaceRoot, "AGENTS.md"), vpath: "/memories/AGENTS.md", title: "Project AGENTS.md" },
      { abs: path.join(this.dataDir, "memories", "AGENTS.md"), vpath: "/memories/SANDBOX_AGENTS.md", title: "Persistent Bot Memory" }
    ];
    const items: MemoryFileSummary[] = [];
    for (const c of candidates) {
      const body = await fs.readFile(c.abs, "utf8").catch(() => null);
      if (!body) continue;
      items.push({
        path: c.vpath,
        title: c.title,
        tokensEstimate: Math.max(1, Math.ceil(body.length / 4))
      });
    }
    return items;
  }
}
