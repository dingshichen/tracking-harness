import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  collectMemoryFilesFromCandidates,
  collectSkillsFromDirectories,
  measureDirStats,
  measureSqliteDbBytes,
  readMemoryFileFromCandidates,
  readSkillFileFromDirectories,
  resolveScopedSkillDirectories,
  writeMemoryFileToCandidates,
  type MemoryFileCandidate,
  type ScopedSkillDirectory
} from "@tracking-harness/driver-local";
import type {
  EnvironmentInfo,
  IEnvMetadataDriver,
  MemoryFileSummary,
  SkillSummary,
  WorkspaceStorageStats
} from "@tracking-harness/protocol";

const execFileAsync = promisify(execFile);

export class SandboxEnvMetadataDriver implements IEnvMetadataDriver {
  constructor(
    private readonly sandboxId: string,
    private readonly dataDir = "/data",
    private readonly dbPath = path.join(dataDir, "harness.db"),
    private readonly homeDir = os.homedir()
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

  private getSkillDirs(workspaceRoot: string): ScopedSkillDirectory[] {
    return resolveScopedSkillDirectories({
      workspaceRoot,
      homeDir: this.homeDir,
      extraDirs: [path.join(this.dataDir, "skills")],
      extraDirsScope: "global"
    });
  }

  private getMemoryCandidates(workspaceRoot: string): MemoryFileCandidate[] {
    const resolvedWs = path.resolve(workspaceRoot);
    const resolvedData = path.resolve(this.dataDir);
    return [
      {
        absPath: path.join(resolvedWs, "AGENTS.md"),
        allowedRoot: resolvedWs,
        virtualPath: "/memories/AGENTS.md",
        title: "Project AGENTS.md",
        scope: "project"
      },
      {
        absPath: path.join(resolvedWs, ".tracking-harness", "MEMORY.md"),
        allowedRoot: resolvedWs,
        virtualPath: "/memories/MEMORY.md",
        title: "Workspace Memory",
        scope: "project"
      },
      {
        absPath: path.join(resolvedData, "memories", "AGENTS.md"),
        allowedRoot: resolvedData,
        virtualPath: "/memories/SANDBOX_AGENTS.md",
        title: "Persistent Bot Memory",
        scope: "global"
      }
    ];
  }

  async listSkills(workspaceRoot: string): Promise<SkillSummary[]> {
    return collectSkillsFromDirectories(this.getSkillDirs(workspaceRoot), "Sandbox skill");
  }

  async readSkillFile(workspaceRoot: string, relativePath: string): Promise<string | null> {
    return readSkillFileFromDirectories(this.getSkillDirs(workspaceRoot), relativePath);
  }

  async listMemoryFiles(workspaceRoot: string): Promise<MemoryFileSummary[]> {
    return collectMemoryFilesFromCandidates(this.getMemoryCandidates(workspaceRoot));
  }

  async readMemoryFile(workspaceRoot: string, memoryPath: string): Promise<string | null> {
    return readMemoryFileFromCandidates(this.getMemoryCandidates(workspaceRoot), memoryPath);
  }

  async writeMemoryFile(
    workspaceRoot: string,
    memoryPath: string,
    content: string
  ): Promise<MemoryFileSummary> {
    return writeMemoryFileToCandidates(this.getMemoryCandidates(workspaceRoot), memoryPath, content);
  }

  /**
   * 统计沙箱工作区与持久化数据卷（SQLite、浏览器配置、记忆与技能目录）容量。
   * @author ding.shichen
   */
  async getStorageStats(workspaceRoot: string): Promise<WorkspaceStorageStats> {
    const resolvedWs = path.resolve(workspaceRoot);
    const resolvedData = path.resolve(this.dataDir);
    const [wsStats, dataStats, browserStats, memoriesStats, skillsStats, dbBytes] =
      await Promise.all([
        measureDirStats(resolvedWs),
        measureDirStats(resolvedData),
        measureDirStats(path.join(resolvedData, "browser-profile")),
        measureDirStats(path.join(resolvedData, "memories")),
        measureDirStats(path.join(resolvedData, "skills")),
        measureSqliteDbBytes(this.dbPath)
      ]);

    return {
      workspaceBytes: wsStats.bytes,
      dataBytes: dataStats.bytes,
      dbBytes,
      browserProfileBytes: browserStats.bytes,
      memoriesBytes: memoriesStats.bytes,
      skillsBytes: skillsStats.bytes,
      fileCount: wsStats.fileCount + dataStats.fileCount,
      dbPath: this.dbPath,
      collectedAt: new Date().toISOString()
    };
  }
}
