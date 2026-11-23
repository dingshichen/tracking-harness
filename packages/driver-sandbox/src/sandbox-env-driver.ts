import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  EnvironmentInfo,
  IEnvMetadataDriver,
  MemoryFileSummary,
  SkillSummary,
  WorkspaceStorageStats
} from "@tracking-harness/protocol";

const execFileAsync = promisify(execFile);

async function measureDirStats(dirPath: string): Promise<{ bytes: number; fileCount: number }> {
  let bytes = 0;
  let fileCount = 0;
  const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      const sub = await measureDirStats(full);
      bytes += sub.bytes;
      fileCount += sub.fileCount;
    } else if (entry.isFile()) {
      const st = await fs.stat(full).catch(() => null);
      if (st) {
        bytes += st.size;
        fileCount += 1;
      }
    }
  }
  return { bytes, fileCount };
}

async function measureFileBytes(filePath: string): Promise<number> {
  const st = await fs.stat(filePath).catch(() => null);
  return st?.isFile() ? st.size : 0;
}

export class SandboxEnvMetadataDriver implements IEnvMetadataDriver {
  constructor(
    private readonly sandboxId: string,
    private readonly dataDir = "/data",
    private readonly dbPath = path.join(dataDir, "harness.db")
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
      // 不是 git 仓库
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

  /**
   * 统计沙箱工作区与持久化数据卷（SQLite、浏览器配置、记忆与技能目录）容量。
   * @author ding.shichen
   */
  async getStorageStats(workspaceRoot: string): Promise<WorkspaceStorageStats> {
    const resolvedWs = path.resolve(workspaceRoot);
    const resolvedData = path.resolve(this.dataDir);
    const [wsStats, dataStats, browserStats, memoriesStats, skillsStats, dbMain, dbWal, dbShm] =
      await Promise.all([
        measureDirStats(resolvedWs),
        measureDirStats(resolvedData),
        measureDirStats(path.join(resolvedData, "browser-profile")),
        measureDirStats(path.join(resolvedData, "memories")),
        measureDirStats(path.join(resolvedData, "skills")),
        this.dbPath !== ":memory:" ? measureFileBytes(this.dbPath) : Promise.resolve(0),
        this.dbPath !== ":memory:" ? measureFileBytes(`${this.dbPath}-wal`) : Promise.resolve(0),
        this.dbPath !== ":memory:" ? measureFileBytes(`${this.dbPath}-shm`) : Promise.resolve(0)
      ]);

    return {
      workspaceBytes: wsStats.bytes,
      dataBytes: dataStats.bytes,
      dbBytes: dbMain + dbWal + dbShm,
      browserProfileBytes: browserStats.bytes,
      memoriesBytes: memoriesStats.bytes,
      skillsBytes: skillsStats.bytes,
      fileCount: wsStats.fileCount + dataStats.fileCount,
      collectedAt: new Date().toISOString()
    };
  }
}
