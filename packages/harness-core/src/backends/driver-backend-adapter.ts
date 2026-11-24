import {
  CompositeBackend,
  StateBackend,
  StoreBackend,
  type BackendProtocolV2,
  type EditResult,
  type ExecuteResponse,
  type FileData,
  type FileDownloadResponse,
  type FileInfo,
  type GlobResult,
  type GrepMatch,
  type GrepResult,
  type LsResult,
  type ReadRawResult,
  type ReadResult,
  type SandboxBackendProtocolV2,
  type WriteResult
} from "deepagents/browser";
import type { BaseStore } from "@langchain/langgraph-checkpoint";
import type { IFileSystemDriver, IShellDriver, SkillSummary } from "@tracking-harness/protocol";
import { normalizePosixPath } from "../utils/id.js";

/**
 * 将平台无关的 IFileSystemDriver 和 IShellDriver 接入 Deep Agents SandboxBackendProtocolV2。
 */
export class DriverSandboxBackend implements SandboxBackendProtocolV2 {
  readonly id: string;

  constructor(
    private readonly fsDriver: IFileSystemDriver,
    private readonly shellDriver: IShellDriver
  ) {
    this.id = `${fsDriver.id}:${shellDriver.id}`;
  }

  async ls(dirPath: string): Promise<LsResult> {
    try {
      const normalized = normalizePosixPath(dirPath);
      const entries = await this.fsDriver.lsInfo(normalized);
      const files: FileInfo[] = entries.map((e) => ({
        path: e.path,
        is_dir: e.isDir,
        size: e.size,
        modified_at: e.modifiedAt
      }));
      return { files };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async read(filePath: string, offset = 0, limit = 500): Promise<ReadResult> {
    try {
      const normalized = normalizePosixPath(filePath);
      const text = await this.fsDriver.read(normalized, offset, limit);
      const lines = text.split("\n");
      return {
        content: text,
        mimeType: "text/plain",
        startLine: offset + 1,
        endLine: offset + lines.length
      };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async readRaw(filePath: string): Promise<ReadRawResult> {
    try {
      const normalized = normalizePosixPath(filePath);
      const raw = await this.fsDriver.readRaw(normalized);
      const data: FileData = {
        content: raw.content.join("\n"),
        mimeType: "text/plain",
        created_at: raw.createdAt,
        modified_at: raw.modifiedAt
      };
      return { data };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async write(filePath: string, content: string): Promise<WriteResult> {
    const normalized = normalizePosixPath(filePath);
    const res = await this.fsDriver.write(normalized, content);
    return {
      error: res.error,
      path: res.path ?? normalized,
      filesUpdate: null
    };
  }

  async edit(
    filePath: string,
    oldString: string,
    newString: string,
    replaceAll = false
  ): Promise<EditResult> {
    const normalized = normalizePosixPath(filePath);
    const res = await this.fsDriver.edit(normalized, oldString, newString, replaceAll);
    return {
      error: res.error,
      path: res.path ?? normalized,
      occurrences: res.occurrences,
      filesUpdate: null
    };
  }

  async grep(
    pattern: string,
    path?: string | null,
    glob?: string | null,
    maxCount?: number | null
  ): Promise<GrepResult> {
    try {
      const res = await this.fsDriver.grepRaw(pattern, path ?? "/", glob ?? null);
      if (typeof res === "string") {
        return { error: res };
      }
      const mapped: GrepMatch[] = res.map((m) => ({
        path: m.path,
        line: m.line,
        text: m.text
      }));
      if (maxCount && mapped.length > maxCount) {
        return { matches: mapped.slice(0, maxCount), truncated: true };
      }
      return { matches: mapped };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async glob(pattern: string, path = "/"): Promise<GlobResult> {
    try {
      const entries = await this.fsDriver.globInfo(pattern, normalizePosixPath(path));
      const files: FileInfo[] = entries.map((e) => ({
        path: e.path,
        is_dir: e.isDir,
        size: e.size,
        modified_at: e.modifiedAt
      }));
      return { files };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async execute(command: string): Promise<ExecuteResponse> {
    const result = await this.shellDriver.execute(command, {
      cwd: this.fsDriver.getRootPath()
    });
    return {
      output: result.output,
      exitCode: result.exitCode,
      truncated: result.truncated
    };
  }
}

export interface SkillsBackendSource {
  listSkills: () => Promise<SkillSummary[]>;
  readSkillFile: (relativePath: string) => Promise<string | null>;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^/?${escaped.replace(/^\/+/, "")}$`);
}

/**
 * 虚拟只读 /skills/ 后端，将工作区与用户目录中聚合发现的技能以虚拟路径暴露给 Deep Agents。
 *
 * @author ding.shichen
 */
export class SkillVirtualBackend implements BackendProtocolV2 {
  private readonly encoder = new TextEncoder();

  constructor(private readonly source: SkillsBackendSource) {}

  async ls(dirPath: string): Promise<LsResult> {
    try {
      const normalized = normalizePosixPath(dirPath);
      const skills = await this.source.listSkills();

      if (normalized === "/" || normalized === "") {
        const files: FileInfo[] = skills.map((s) => ({
          path: `/${s.id}/`,
          is_dir: true
        }));
        return { files };
      }

      const segments = normalized.split("/").filter(Boolean);
      const skill = skills.find((s) => s.id === segments[0]);
      if (!skill) {
        return { error: `Skill directory not found: ${normalized}` };
      }

      if (segments.length === 1) {
        return {
          files: [
            {
              path: `/${skill.id}/SKILL.md`,
              is_dir: false,
              size: Math.max(1, skill.tokensEstimate * 4)
            }
          ]
        };
      }

      return { files: [] };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async read(filePath: string, offset = 0, limit = 500): Promise<ReadResult> {
    try {
      const normalized = normalizePosixPath(filePath);
      const text = await this.source.readSkillFile(normalized);
      if (text === null) {
        return { error: `Skill file not found: ${normalized}` };
      }
      const allLines = text.split("\n");
      const sliced = allLines.slice(offset, offset + limit);
      return {
        content: sliced.join("\n"),
        mimeType: "text/markdown",
        startLine: offset + 1,
        endLine: offset + sliced.length
      };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async readRaw(filePath: string): Promise<ReadRawResult> {
    try {
      const normalized = normalizePosixPath(filePath);
      const text = await this.source.readSkillFile(normalized);
      if (text === null) {
        return { error: `Skill file not found: ${normalized}` };
      }
      const now = new Date().toISOString();
      const data: FileData = {
        content: text,
        mimeType: "text/markdown",
        created_at: now,
        modified_at: now
      };
      return { data };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async downloadFiles(paths: string[]): Promise<FileDownloadResponse[]> {
    return Promise.all(
      paths.map(async (rawPath): Promise<FileDownloadResponse> => {
        try {
          const normalized = normalizePosixPath(rawPath);
          const text = await this.source.readSkillFile(normalized);
          if (text === null) {
            return { path: rawPath, content: null, error: "file_not_found" };
          }
          return {
            path: rawPath,
            content: this.encoder.encode(text),
            error: null
          };
        } catch {
          return { path: rawPath, content: null, error: "invalid_path" };
        }
      })
    );
  }

  async write(filePath: string): Promise<WriteResult> {
    return {
      error: "Skills directory is read-only",
      path: normalizePosixPath(filePath),
      filesUpdate: null
    };
  }

  async edit(filePath: string): Promise<EditResult> {
    return {
      error: "Skills directory is read-only",
      path: normalizePosixPath(filePath),
      occurrences: 0,
      filesUpdate: null
    };
  }

  async grep(
    pattern: string,
    targetPath?: string | null,
    glob?: string | null,
    maxCount?: number | null
  ): Promise<GrepResult> {
    try {
      const skills = await this.source.listSkills();
      const normalizedTarget = targetPath ? normalizePosixPath(targetPath) : "/";
      const targetSeg = normalizedTarget.split("/").filter(Boolean)[0];
      const regex = new RegExp(pattern, "i");
      const globRegex = glob ? globToRegExp(glob) : null;
      const matches: GrepMatch[] = [];

      for (const skill of skills) {
        if (targetSeg && skill.id !== targetSeg) continue;
        const virtualPath = `/${skill.id}/SKILL.md`;
        if (globRegex && !globRegex.test(virtualPath)) continue;
        const content = await this.source.readSkillFile(virtualPath);
        if (!content) continue;

        const lines = content.split("\n");
        for (let idx = 0; idx < lines.length; idx++) {
          const lineText = lines[idx] ?? "";
          if (regex.test(lineText)) {
            matches.push({
              path: virtualPath,
              line: idx + 1,
              text: lineText
            });
            if (maxCount && matches.length >= maxCount) {
              return { matches, truncated: true };
            }
          }
        }
      }

      return { matches };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async glob(pattern: string, targetPath = "/"): Promise<GlobResult> {
    try {
      const skills = await this.source.listSkills();
      const normalizedBase = normalizePosixPath(targetPath).replace(/\/+$/, "");
      const regex = globToRegExp(pattern);
      const files: FileInfo[] = [];

      for (const skill of skills) {
        const virtualPath = `/${skill.id}/SKILL.md`;
        if (normalizedBase && !virtualPath.startsWith(`${normalizedBase}/`) && virtualPath !== normalizedBase) {
          continue;
        }
        const rel = normalizedBase ? virtualPath.slice(normalizedBase.length) : virtualPath;
        if (regex.test(virtualPath) || regex.test(rel)) {
          files.push({
            path: virtualPath,
            is_dir: false,
            size: Math.max(1, skill.tokensEstimate * 4)
          });
        }
      }

      return { files };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
}

/**
 * 构建组合式 Deep Agents backend：
 * - default：DriverSandboxBackend（工作区文件系统 + shell 执行）
 * - /memories/：持久化的 LangGraph StoreBackend（跨线程记忆和 AGENTS.md）
 * - /scratch/：线程级临时 StateBackend
 * - /skills/：聚合发现的只读虚拟技能目录（可选）
 */
export function createHarnessCompositeBackend(
  fsDriver: IFileSystemDriver,
  shellDriver: IShellDriver,
  store?: BaseStore,
  skillsSource?: SkillsBackendSource
): CompositeBackend {
  const workspaceBackend = new DriverSandboxBackend(fsDriver, shellDriver);
  const storeBackend = store
    ? new StoreBackend({
        store,
        namespace: ["tracking_harness", "memories"]
      })
    : new StateBackend();

  const routes: Record<string, BackendProtocolV2> = {
    "/memories/": storeBackend,
    "/scratch/": new StateBackend()
  };

  if (skillsSource) {
    routes["/skills/"] = new SkillVirtualBackend(skillsSource);
  }

  return new CompositeBackend(workspaceBackend, routes);
}
