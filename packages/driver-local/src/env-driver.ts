import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  EnvironmentInfo,
  IEnvMetadataDriver,
  MemoryFileSummary,
  SkillSummary,
  WorkspaceStorageStats
} from "@tracking-harness/protocol";

import {
  collectSkillsFromDirectories,
  readSkillFileFromDirectories,
  resolveSkillDirectories
} from "./skills-loader.js";
import {
  isPathSameOrInside,
  measureDirStats,
  measureFileBytes,
  measureSqliteDbBytes
} from "./storage-stats.js";

const execFileAsync = promisify(execFile);

export class LocalEnvMetadataDriver implements IEnvMetadataDriver {
  constructor(
    private readonly homeDir: string = os.homedir(),
    private readonly dbPath?: string,
    private readonly dataDir?: string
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

      const { stdout: statusOut } = await execFileAsync(
        "git",
        ["status", "--porcelain"],
        { cwd: resolved, timeout: 3000 }
      );
      const lines = statusOut.split(/\r?\n/).filter((l) => l.trim().length > 0);
      gitDirtyCount = lines.length;
    } catch {
      // 不是 git 仓库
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
    const dirs = resolveSkillDirectories({
      workspaceRoot,
      homeDir: this.homeDir
    });
    return collectSkillsFromDirectories(dirs, "Local workspace skill");
  }

  async readSkillFile(workspaceRoot: string, relativePath: string): Promise<string | null> {
    const dirs = resolveSkillDirectories({
      workspaceRoot,
      homeDir: this.homeDir
    });
    return readSkillFileFromDirectories(dirs, relativePath);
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
    const skillDirs = resolveSkillDirectories({
      workspaceRoot: resolvedWs,
      homeDir: this.homeDir,
      extraDirs: [path.join(resolvedData, "skills")]
    });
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
