import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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

import {
  checkoutGitBranch as checkoutLocalGitBranch,
  createGitWorktree as createLocalGitWorktree,
  detectGitContext,
  inspectGitWorktree as inspectLocalGitWorktree,
  listGitBranches as listLocalGitBranches,
  removeGitWorktree as removeLocalGitWorktree
} from "./git-worktree.js";
import {
  collectMemoryFilesFromCandidates,
  deleteMemoryFileFromCandidates,
  readMemoryFileFromCandidates,
  writeMemoryFileToCandidates,
  type MemoryFileCandidate
} from "./memory-loader.js";
import {
  createDiskSessionPlanStorage,
  deleteDiskSessionPlans
} from "./session-plan-storage.js";
import {
  collectSkillsFromDirectories,
  deleteSkillFromScopedDirectories,
  listResolvedSkillRootsFromDirectories,
  listSkillEntriesFromDirectories,
  readSkillFileFromDirectories,
  resolveScopedSkillDirectories,
  resolveSkillFilePathFromDirectories,
  writeSkillToScopedDirectories,
  type ScopedSkillDirectory
} from "./skills-loader.js";
import {
  isPathSameOrInside,
  measureDirStats,
  measureFileBytes,
  measureSqliteDbBytes
} from "./storage-stats.js";
import { loadWorkspaceMcpConfigFromRoot } from "./workspace-mcp-loader.js";

export interface LocalEnvMetadataOptions {
  hostLabel?: string;
  mode?: "local" | "sandbox";
  sandboxId?: string;
}

export class LocalEnvMetadataDriver implements IEnvMetadataDriver {
  constructor(
    private readonly homeDir: string = os.homedir(),
    private readonly dbPath?: string,
    private readonly dataDir?: string,
    private readonly envOptions: LocalEnvMetadataOptions = {}
  ) {}

  async getEnvironmentInfo(activeRoot: string): Promise<EnvironmentInfo> {
    const resolved = path.resolve(activeRoot);
    const gitCtx = await detectGitContext(resolved);

    const mode = this.envOptions.mode ?? "local";
    const hostLabel =
      this.envOptions.hostLabel ??
      (mode === "sandbox"
        ? this.envOptions.sandboxId
          ? `Cloud Sandbox (${this.envOptions.sandboxId})`
          : "Cloud Sandbox"
        : "This computer");

    return {
      hostLabel,
      mode,
      platform: `${os.platform()} (${os.arch()})`,
      workspaceRoots: [resolved],
      activeRoot: resolved,
      isGitRepo: gitCtx.isGitRepo,
      gitRepoRoot: gitCtx.repoRoot,
      gitBranch: gitCtx.gitBranch,
      gitDirtyCount: gitCtx.gitDirtyCount,
      ...(this.envOptions.sandboxId ? { sandboxId: this.envOptions.sandboxId } : {}),
      vncAvailable: false
    };
  }

  async createGitWorktree(options: CreateGitWorktreeOptions): Promise<SessionWorktreeInfo> {
    const useTempDir = this.dbPath === ":memory:" && !this.dataDir;
    return createLocalGitWorktree(options, {
      dataDir: this.dataDir,
      homeDir: this.homeDir,
      useTempDir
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

  private getMemoryCandidates(workspaceRoot: string): MemoryFileCandidate[] {
    const resolvedWs = path.resolve(workspaceRoot);
    const resolvedHome = path.resolve(this.homeDir);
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
        absPath: path.join(resolvedHome, ".tracking-harness", "AGENTS.md"),
        allowedRoot: resolvedHome,
        virtualPath: "/memories/USER_AGENTS.md",
        title: "Global User Memory",
        scope: "global"
      }
    ];
  }

  private getSkillDirs(workspaceRoot: string): ScopedSkillDirectory[] {
    if (this.envOptions.mode === "sandbox") {
      return resolveScopedSkillDirectories({
        workspaceRoot,
        homeDir: this.homeDir,
        extraDirs: [path.join(this.resolveEffectiveDataDir(), "skills")],
        extraDirsScope: "global"
      });
    }
    return resolveScopedSkillDirectories({
      workspaceRoot,
      homeDir: this.homeDir
    });
  }

  private getWritableSkillDirs(workspaceRoot: string): ScopedSkillDirectory[] {
    if (this.envOptions.mode === "sandbox") {
      const resolvedWs = path.resolve(workspaceRoot);
      const resolvedData = this.resolveEffectiveDataDir();
      return [
        { dir: path.join(resolvedWs, ".tracking-harness", "skills"), scope: "project" },
        { dir: path.join(resolvedWs, ".agents", "skills"), scope: "project" },
        { dir: path.join(resolvedData, "skills"), scope: "global" }
      ];
    }
    return this.getSkillDirs(workspaceRoot);
  }

  async listSkills(workspaceRoot: string): Promise<SkillSummary[]> {
    return collectSkillsFromDirectories(this.getSkillDirs(workspaceRoot), "Local workspace skill");
  }

  async listSkillEntries(workspaceRoot: string, relativePath: string): Promise<FileEntryInfo[] | null> {
    return listSkillEntriesFromDirectories(this.getSkillDirs(workspaceRoot), relativePath);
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
      "Local workspace skill"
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
    if (this.dataDir) return path.resolve(this.dataDir);
    if (this.dbPath === ":memory:") return undefined;
    if (this.dbPath) {
      return path.dirname(path.resolve(this.dbPath));
    }
    return path.join(path.resolve(this.homeDir), ".tracking-harness");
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

  private resolveScratchBaseDir(): string {
    const resolvedData = this.getDataDir();
    if (resolvedData) {
      return path.join(resolvedData, "scratch");
    }
    return path.join(os.tmpdir(), "tracking-harness-scratch");
  }

  private resolveSafeSessionScratchPath(sessionId: string): string {
    const safeId = sessionId.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
    if (!safeId || safeId === "." || safeId === "..") {
      throw new Error("无效的会话标识，无法分配临时工作空间。");
    }
    const baseDir = path.resolve(this.resolveScratchBaseDir());
    const target = path.resolve(baseDir, safeId);
    const basePrefix = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
    if (!target.startsWith(basePrefix)) {
      throw new Error("会话临时工作空间路径非法。");
    }
    return target;
  }

  async getSessionScratchDir(sessionId: string): Promise<string> {
    const target = this.resolveSafeSessionScratchPath(sessionId);
    await fs.mkdir(target, { recursive: true });
    return target;
  }

  async deleteSessionScratchDir(sessionId: string): Promise<boolean> {
    try {
      const target = this.resolveSafeSessionScratchPath(sessionId);
      await fs.rm(target, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }

  private resolveEffectiveDataDir(): string {
    if (this.dataDir) return path.resolve(this.dataDir);
    if (this.dbPath && this.dbPath !== ":memory:") {
      return path.dirname(path.resolve(this.dbPath));
    }
    return path.join(path.resolve(this.homeDir), ".tracking-harness");
  }

  private formatDisplayDbPath(resolvedWs: string): string | undefined {
    if (!this.dbPath) return undefined;
    if (this.dbPath === ":memory:") return ":memory:";
    const resolvedDb = path.resolve(this.dbPath);
    if (isPathSameOrInside(resolvedWs, resolvedDb)) {
      return path.relative(resolvedWs, resolvedDb).replaceAll("\\", "/") || path.basename(resolvedDb);
    }
    const resolvedHome = path.resolve(this.homeDir);
    if (isPathSameOrInside(resolvedHome, resolvedDb)) {
      const rel = path.relative(resolvedHome, resolvedDb).replaceAll("\\", "/");
      return rel ? `~/${rel}` : resolvedDb.replaceAll("\\", "/");
    }
    return resolvedDb.replaceAll("\\", "/");
  }

  /**
   * 统计本地模式工作区目录、持久化数据目录、SQLite 数据库（含 WAL/SHM）、记忆与技能占用。
   * 当数据目录位于工作区根目录内部（如 local-process 模式）时自动去重避免文件数翻倍。
   * @author ding.shichen
   */
  async getStorageStats(workspaceRoot: string): Promise<WorkspaceStorageStats> {
    const resolvedWs = path.resolve(workspaceRoot);
    const resolvedData = this.resolveEffectiveDataDir();
    const skillDirs = resolveScopedSkillDirectories({
      workspaceRoot: resolvedWs,
      homeDir: this.homeDir,
      extraDirs: [path.join(resolvedData, "skills")]
    }).map((item) => item.dir);
    const memoryFileCandidates = Array.from(
      new Set([
        path.resolve(resolvedWs, "AGENTS.md"),
        path.resolve(resolvedWs, ".tracking-harness", "MEMORY.md"),
        path.resolve(this.homeDir, ".tracking-harness", "AGENTS.md")
      ])
    );

    const [wsStats, dataStats, browserStats, memoriesDirStats, dbBytes, memoryFileSizes, skillDirStats] =
      await Promise.all([
        measureDirStats(resolvedWs),
        measureDirStats(resolvedData),
        measureDirStats(path.join(resolvedData, "browser-profile")),
        measureDirStats(path.join(resolvedData, "memories")),
        measureSqliteDbBytes(this.dbPath),
        Promise.all(memoryFileCandidates.map((p) => measureFileBytes(p))),
        Promise.all(skillDirs.map((dir) => measureDirStats(dir)))
      ]);

    const dataInWs = isPathSameOrInside(resolvedWs, resolvedData);
    const hasFileDb = Boolean(this.dbPath && this.dbPath !== ":memory:");
    const dbInData = hasFileDb && isPathSameOrInside(resolvedData, this.dbPath!);
    const dbInWs = hasFileDb && isPathSameOrInside(resolvedWs, this.dbPath!);

    const dataBytes = dataStats.bytes + (dbInData ? 0 : dbBytes);
    const workspaceBytes = wsStats.bytes;
    const dbExtraFileCount = hasFileDb && !dbInData && !dbInWs && dbBytes > 0 ? 1 : 0;
    const fileCount =
      (dataInWs ? wsStats.fileCount : wsStats.fileCount + dataStats.fileCount) + dbExtraFileCount;

    const memoriesBytes =
      memoriesDirStats.bytes + memoryFileSizes.reduce((acc, size) => acc + size, 0);
    const skillsBytes = skillDirStats.reduce((acc, item) => acc + item.bytes, 0);

    return {
      workspaceBytes,
      dataBytes,
      dbBytes,
      browserProfileBytes: browserStats.bytes,
      memoriesBytes,
      skillsBytes,
      fileCount,
      dbPath: this.formatDisplayDbPath(resolvedWs),
      collectedAt: new Date().toISOString()
    };
  }
}
