import {
  CompositeBackend,
  StateBackend,
  StoreBackend,
  type EditResult,
  type ExecuteResponse,
  type FileData,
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
import type { IFileSystemDriver, IShellDriver } from "@tracking-harness/protocol";
import { normalizePosixPath } from "../utils/id.js";

/**
 * Bridges platform-agnostic IFileSystemDriver + IShellDriver to Deep Agents SandboxBackendProtocolV2.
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

/**
 * Builds the composite Deep Agents backend:
 * - default: DriverSandboxBackend (workspace FS + shell execution)
 * - /memories/: persistent LangGraph StoreBackend (cross-thread memory & AGENTS.md)
 * - /scratch/: ephemeral thread-scoped StateBackend
 */
export function createHarnessCompositeBackend(
  fsDriver: IFileSystemDriver,
  shellDriver: IShellDriver,
  store?: BaseStore
): CompositeBackend {
  const workspaceBackend = new DriverSandboxBackend(fsDriver, shellDriver);
  const storeBackend = store
    ? new StoreBackend({
        store,
        namespace: ["tracking_harness", "memories"]
      })
    : new StateBackend();

  return new CompositeBackend(workspaceBackend, {
    "/memories/": storeBackend,
    "/scratch/": new StateBackend()
  });
}
