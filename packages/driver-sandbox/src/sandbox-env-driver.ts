import os from "node:os";
import path from "node:path";
import {
  checkoutGitBranch as checkoutLocalGitBranch,
  collectMemoryFilesFromCandidates,
  collectSkillsFromDirectories,
  createDiskSessionPlanStorage,
  createGitWorktree as createLocalGitWorktree,
  deleteDiskSessionPlans,
  deleteMemoryFileFromCandidates,
  deleteSkillFromScopedDirectories,
  detectGitContext,
  inspectGitWorktree as inspectLocalGitWorktree,
  listGitBranches as listLocalGitBranches,
  listResolvedSkillRootsFromDirectories,
  listSkillEntriesFromDirectories,
  loadWorkspaceMcpConfigFromRoot,
  measureDirStats,
  measureSqliteDbBytes,
  readMemoryFileFromCandidates,
  readSkillFileFromDirectories,
  removeGitWorktree as removeLocalGitWorktree,
  resolveScopedSkillDirectories,
  resolveSkillFilePathFromDirectories,
  writeMemoryFileToCandidates,
  writeSkillToScopedDirectories,
  type MemoryFileCandidate,
  type ScopedSkillDirectory
} from "@tracking-harness/driver-local";
import type {
  AssetScope,
  CreateGitWorktreeOptions,
  EnvironmentInfo,
  FileEntryInfo,
  GitBranchList,
  IEnvMetadataDriver,
  MemoryFileSummary,
  RemoveGitWorktreeOptions,
  RemoveGitWorktreeResult,
  ResolvedSkillFile,
  ResolvedSkillRoot,
  SessionPlanStorageHandle,
  SessionWorktreeInfo,
  SessionWorktreeStatus,
  SkillSummary,
  WorkspaceMcpLoadResult,
  WorkspaceStorageStats,
  WriteSkillFileInput
} from "@tracking-harness/protocol";

export class SandboxEnvMetadataDriver implements IEnvMetadataDriver {
  constructor(
    private readonly sandboxId: string,
    private readonly dataDir = "/data",
    private readonly dbPath = path.join(dataDir, "harness.db"),
    private readonly homeDir = os.homedir(),
    private readonly vncAvailable = true
  ) {}

  async getEnvironmentInfo(activeRoot: string): Promise<EnvironmentInfo> {
    const resolved = path.resolve(activeRoot);
    const gitCtx = await detectGitContext(resolved);

    return {
      hostLabel: `Cloud Sandbox (${this.sandboxId})`,
      mode: "sandbox",
      platform: "linux-container",
      workspaceRoots: [resolved],
      activeRoot: resolved,
      isGitRepo: gitCtx.isGitRepo,
      gitRepoRoot: gitCtx.repoRoot,
      gitBranch: gitCtx.gitBranch,
      gitDirtyCount: gitCtx.gitDirtyCount,
      sandboxId: this.sandboxId,
      vncAvailable: this.vncAvailable
    };
  }

  async createGitWorktree(options: CreateGitWorktreeOptions): Promise<SessionWorktreeInfo> {
    return createLocalGitWorktree(options, {
      dataDir: this.dataDir,
      homeDir: this.homeDir,
      useTempDir: this.dbPath === ":memory:" && !this.dataDir
    });
  }

  async inspectGitWorktree(worktree: SessionWorktreeInfo): Promise<SessionWorktreeStatus> {
    return inspectLocalGitWorktree(worktree);
  }

  async removeGitWorktree(options: RemoveGitWorktreeOptions): Promise<RemoveGitWorktreeResult> {
    return removeLocalGitWorktree(options);
  }

  async listGitBranches(workspaceRoot: string): Promise<GitBranchList> {
    return listLocalGitBranches(workspaceRoot);
  }

  async checkoutGitBranch(workspaceRoot: string, branch: string): Promise<EnvironmentInfo> {
    await checkoutLocalGitBranch(workspaceRoot, branch);
    return this.getEnvironmentInfo(workspaceRoot);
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

  async listSkillEntries(workspaceRoot: string, relativePath: string): Promise<FileEntryInfo[] | null> {
    return listSkillEntriesFromDirectories(this.getSkillDirs(workspaceRoot), relativePath);
  }

  private getWritableSkillDirs(workspaceRoot: string): ScopedSkillDirectory[] {
    const resolvedWs = path.resolve(workspaceRoot);
    const resolvedData = path.resolve(this.dataDir);
    return [
      { dir: path.join(resolvedWs, ".tracking-harness", "skills"), scope: "project" },
      { dir: path.join(resolvedWs, ".agents", "skills"), scope: "project" },
      { dir: path.join(resolvedData, "skills"), scope: "global" }
    ];
  }

  async readSkillFile(workspaceRoot: string, relativePath: string): Promise<string | null> {
    return readSkillFileFromDirectories(this.getSkillDirs(workspaceRoot), relativePath);
  }

  async listResolvedSkillRoots(workspaceRoot: string): Promise<ResolvedSkillRoot[]> {
    return listResolvedSkillRootsFromDirectories(this.getSkillDirs(workspaceRoot));
  }

  async resolveSkillFilePath(
    workspaceRoot: string,
    skillId: string,
    relativePath: string
  ): Promise<ResolvedSkillFile | null> {
    return resolveSkillFilePathFromDirectories(
      this.getSkillDirs(workspaceRoot),
      skillId,
      relativePath
    );
  }

  async writeSkillFile(workspaceRoot: string, input: WriteSkillFileInput): Promise<SkillSummary> {
    return writeSkillToScopedDirectories(
      this.getWritableSkillDirs(workspaceRoot),
      input,
      "Sandbox skill"
    );
  }

  async deleteSkill(workspaceRoot: string, id: string, scope?: AssetScope): Promise<boolean> {
    return deleteSkillFromScopedDirectories(this.getWritableSkillDirs(workspaceRoot), id, scope);
  }

  async listMemoryFiles(workspaceRoot: string): Promise<MemoryFileSummary[]> {
    return collectMemoryFilesFromCandidates(this.getMemoryCandidates(workspaceRoot));
  }

  async loadWorkspaceMcpConfig(workspaceRoot: string): Promise<WorkspaceMcpLoadResult> {
    return loadWorkspaceMcpConfigFromRoot(workspaceRoot);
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

  async deleteMemoryFile(workspaceRoot: string, memoryPath: string): Promise<boolean> {
    return deleteMemoryFileFromCandidates(this.getMemoryCandidates(workspaceRoot), memoryPath);
  }

  getDataDir(): string | undefined {
    if (this.dbPath === ":memory:" && (!this.dataDir || this.dataDir === "/data")) {
      return undefined;
    }
    return this.dataDir ? path.resolve(this.dataDir) : undefined;
  }

  getSessionPlanStorage(
    sessionId: string,
    workspaceRoot?: string
  ): SessionPlanStorageHandle | undefined {
    const resolvedData = this.getDataDir();
    if (!resolvedData) return undefined;
    return createDiskSessionPlanStorage({
      dataDir: resolvedData,
      sessionId,
      homeDir: this.homeDir,
      workspaceRoot
    });
  }

  async deleteSessionPlans(sessionId: string): Promise<boolean> {
    const resolvedData = this.getDataDir();
    if (!resolvedData) return false;
    return deleteDiskSessionPlans(resolvedData, sessionId);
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
