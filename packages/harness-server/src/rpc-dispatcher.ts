import {
  JsonRpcRequestSchema,
  RpcMethodSchemas,
  type IFileSystemDriver,
  type IHarnessDriver,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type RpcMethodName
} from "@tracking-harness/protocol";
import type { HarnessEngine } from "@tracking-harness/harness-core";
import type { PtyManager } from "./pty-manager.js";

async function resolveRpcFs(driver: IHarnessDriver, sessionId?: string): Promise<IFileSystemDriver> {
  if (sessionId) {
    const session = await driver.persistence.sessions.get(sessionId);
    if (session && session.workspaceRoot !== driver.fs.getRootPath() && driver.fs.withRootPath) {
      return driver.fs.withRootPath(session.workspaceRoot);
    }
  }
  return driver.fs;
}

export interface RpcDispatcherDeps {
  engine: HarnessEngine;
  driver: IHarnessDriver;
  ptyManager?: PtyManager;
  onRoutineChanged?: () => Promise<void> | void;
  clientContext?: {
    clientId?: string;
    deviceLabel?: string;
  };
}

export async function dispatchJsonRpc(
  rawBody: unknown,
  deps: RpcDispatcherDeps
): Promise<JsonRpcResponse> {
  const parsedReq = JsonRpcRequestSchema.safeParse(rawBody);
  if (!parsedReq.success) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32600,
        message: "Invalid JSON-RPC 2.0 Request",
        data: parsedReq.error.flatten()
      }
    };
  }

  const req: JsonRpcRequest = parsedReq.data;
  const method = req.method as RpcMethodName;
  const methodSchema = RpcMethodSchemas[method];
  if (!methodSchema) {
    return {
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` }
    };
  }

  const parsedParams = methodSchema.params.safeParse(req.params);
  if (!parsedParams.success) {
    return {
      jsonrpc: "2.0",
      id: req.id,
      error: {
        code: -32602,
        message: `Invalid params for ${req.method}`,
        data: parsedParams.error.flatten()
      }
    };
  }

  try {
    const result = await executeRpcMethod(method, parsedParams.data, deps);
    return {
      jsonrpc: "2.0",
      id: req.id,
      result
    };
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id: req.id,
      error: {
        code: -32000,
        message: err instanceof Error ? err.message : String(err)
      }
    };
  }
}

async function executeRpcMethod(
  method: RpcMethodName,
  params: unknown,
  deps: RpcDispatcherDeps
): Promise<unknown> {
  const { engine, driver } = deps;

  switch (method) {
    case "session.create":
      return engine.createSession(params as Parameters<HarnessEngine["createSession"]>[0]);
    case "session.list":
      return engine.listSessions();
    case "session.search":
      return engine.searchSessions(
        params as Parameters<HarnessEngine["searchSessions"]>[0]
      );
    case "session.update":
      return engine.updateSession(params as Parameters<HarnessEngine["updateSession"]>[0]);
    case "session.delete": {
      const p = params as {
        sessionId: string;
        removeWorktree?: boolean;
        forceRemoveWorktree?: boolean;
        deleteWorktreeBranch?: boolean;
      };
      if (p.removeWorktree && !p.forceRemoveWorktree) {
        const status = await engine.getSessionWorktreeStatus(p.sessionId);
        if (status.hasWorktree && status.existsOnDisk && status.dirty) {
          throw new Error(
            `Worktree 存在 ${status.dirtyCount} 项未提交变更，请先提交、合并或勾选强制清理后再移除。`
          );
        }
      }
      deps.ptyManager?.closeSession(p.sessionId);
      return engine.deleteSession(p.sessionId, {
        removeWorktree: p.removeWorktree,
        forceRemoveWorktree: p.forceRemoveWorktree,
        deleteWorktreeBranch: p.deleteWorktreeBranch
      });
    }
    case "session.worktreeStatus": {
      const p = params as { sessionId: string };
      return engine.getSessionWorktreeStatus(p.sessionId);
    }
    case "session.cleanupWorktree": {
      const p = params as { sessionId: string; force: boolean; deleteBranch: boolean };
      if (!p.force) {
        const status = await engine.getSessionWorktreeStatus(p.sessionId);
        if (status.hasWorktree && status.existsOnDisk && status.dirty) {
          throw new Error(
            `Worktree 存在 ${status.dirtyCount} 项未提交变更，请先提交、合并或勾选强制清理后再移除。`
          );
        }
      }
      deps.ptyManager?.closeSession(p.sessionId);
      return engine.cleanupSessionWorktree(p);
    }
    case "sessionGroup.list":
      return engine.listSessionGroups();
    case "sessionGroup.create": {
      return engine.createSessionGroup(
        params as Parameters<HarnessEngine["createSessionGroup"]>[0]
      );
    }
    case "sessionGroup.rename": {
      const p = params as { groupId: string; name: string };
      return engine.renameSessionGroup(p.groupId, p.name);
    }
    case "sessionGroup.update": {
      return engine.updateSessionGroup(
        params as Parameters<HarnessEngine["updateSessionGroup"]>[0]
      );
    }
    case "sessionGroup.delete": {
      const p = params as { groupId: string };
      return engine.deleteSessionGroup(p.groupId);
    }
    case "session.get": {
      const p = params as { sessionId: string; afterSeq?: number };
      return engine.getSessionDetail(p.sessionId, p.afterSeq ?? 0);
    }
    case "session.send": {
      const p = params as Parameters<HarnessEngine["sendMessage"]>[0];
      return engine.sendMessage({
        ...p,
        clientId: p.clientId ?? deps.clientContext?.clientId,
        deviceLabel: p.deviceLabel ?? deps.clientContext?.deviceLabel
      });
    }
    case "session.steer": {
      const p = params as {
        sessionId: string;
        content: string;
        clientId?: string;
        deviceLabel?: string;
      };
      return engine.steerTurn(p.sessionId, p.content, {
        clientId: p.clientId ?? deps.clientContext?.clientId,
        deviceLabel: p.deviceLabel ?? deps.clientContext?.deviceLabel
      });
    }
    case "session.abort": {
      const p = params as { sessionId: string; clientId?: string; deviceLabel?: string };
      return engine.abortRun(p.sessionId, {
        clientId: p.clientId ?? deps.clientContext?.clientId,
        deviceLabel: p.deviceLabel ?? deps.clientContext?.deviceLabel
      });
    }
    case "session.resumeApproval": {
      const p = params as Parameters<HarnessEngine["resumeApproval"]>[0];
      return engine.resumeApproval({
        ...p,
        clientId: p.clientId ?? deps.clientContext?.clientId,
        deviceLabel: p.deviceLabel ?? deps.clientContext?.deviceLabel
      });
    }
    case "session.resumeClarification": {
      const p = params as Parameters<HarnessEngine["resumeClarification"]>[0];
      return engine.resumeClarification({
        ...p,
        clientId: p.clientId ?? deps.clientContext?.clientId,
        deviceLabel: p.deviceLabel ?? deps.clientContext?.deviceLabel
      });
    }
    case "session.resumeTakeover": {
      const p = params as Parameters<HarnessEngine["resumeTakeover"]>[0];
      return engine.resumeTakeover({
        ...p,
        clientId: p.clientId ?? deps.clientContext?.clientId,
        deviceLabel: p.deviceLabel ?? deps.clientContext?.deviceLabel
      });
    }
    case "session.takeoverControl":
      return engine.takeoverSessionControl(
        params as Parameters<HarnessEngine["takeoverSessionControl"]>[0]
      );
    case "session.releaseControl":
      return engine.releaseSessionControl(
        params as Parameters<HarnessEngine["releaseSessionControl"]>[0]
      );
    case "session.sideChat":
      return engine.runSideChat(params as Parameters<HarnessEngine["runSideChat"]>[0]);
    case "session.submitDiffComments": {
      const p = params as {
        sessionId: string;
        comments: Parameters<HarnessEngine["submitDiffComments"]>[1];
      };
      return engine.submitDiffComments(p.sessionId, p.comments);
    }
    case "session.updateMode":
      return engine.updateSessionMode(params as Parameters<HarnessEngine["updateSessionMode"]>[0]);
    case "session.compact":
      return engine.compactSession(params as Parameters<HarnessEngine["compactSession"]>[0]);
    case "session.editAndResend":
      return engine.editAndResendMessage(
        params as Parameters<HarnessEngine["editAndResendMessage"]>[0]
      );
    case "session.regenerate":
      return engine.regenerateMessage(
        params as Parameters<HarnessEngine["regenerateMessage"]>[0]
      );
    case "session.fork":
      return engine.forkSession(params as Parameters<HarnessEngine["forkSession"]>[0]);
    case "session.rewind":
      return engine.rewindSession(params as Parameters<HarnessEngine["rewindSession"]>[0]);
    case "session.export":
      return engine.exportSession(params as Parameters<HarnessEngine["exportSession"]>[0]);
    case "session.runAutoArchive":
      return engine.runAutoArchive();

    case "workspace.mount": {
      const p = params as { sessionId?: string; rootPath: string };
      return engine.mountWorkspace(p.sessionId, p.rootPath);
    }
    case "workspace.contextPreview": {
      const p =
        (params as { modelId?: string; workspaceRoot?: string; groupId?: string } | undefined) ??
        {};
      return engine.getBaselineContextPreview(p);
    }
    case "workspace.tree": {
      const p = params as { sessionId?: string; rootPath?: string; maxDepth?: number };
      const fsDriver = await resolveRpcFs(driver, p.sessionId);
      return fsDriver.tree(p.rootPath ?? "/", p.maxDepth ?? 3);
    }
    case "workspace.readFile": {
      const p = params as { sessionId?: string; path: string; offset?: number; limit?: number };
      const fsDriver = await resolveRpcFs(driver, p.sessionId);
      const content = await fsDriver.read(p.path, p.offset, p.limit);
      return { path: p.path, content };
    }
    case "workspace.writeFile": {
      const p = params as { sessionId?: string; path: string; content: string };
      const fsDriver = await resolveRpcFs(driver, p.sessionId);
      const result = await fsDriver.write(p.path, p.content);
      if (result.error || !result.path) {
        throw new Error(result.error ?? `Failed to write workspace file: ${p.path}`);
      }
      return { path: result.path };
    }
    case "workspace.env": {
      const p = (params as { sessionId?: string } | undefined) ?? {};
      if (p.sessionId) {
        const s = await driver.persistence.sessions.get(p.sessionId);
        if (s) return driver.env.getEnvironmentInfo(s.workspaceRoot);
      }
      return driver.env.getEnvironmentInfo(driver.fs.getRootPath());
    }
    case "workspace.gitBranches": {
      const p = (params as { sessionId?: string } | undefined) ?? {};
      return engine.listGitBranches(p.sessionId);
    }
    case "workspace.checkoutBranch": {
      const p = params as { sessionId?: string; branch: string };
      return engine.checkoutGitBranch(p.sessionId, p.branch);
    }
    case "workspace.storageStats": {
      if (driver.env.getStorageStats) {
        return driver.env.getStorageStats(driver.fs.getRootPath());
      }
      return {
        workspaceBytes: 0,
        dataBytes: 0,
        dbBytes: 0,
        browserProfileBytes: 0,
        memoriesBytes: 0,
        skillsBytes: 0,
        fileCount: 0,
        collectedAt: new Date().toISOString()
      };
    }

    case "mcp.list": {
      const settings = await engine.getSettings();
      return settings.mcpServers;
    }
    case "mcp.toggle": {
      const p = params as { id: string; enabled: boolean };
      return engine.toggleMcpServer(p.id, p.enabled);
    }
    case "mcp.test": {
      return engine.testMcpServer(params as Parameters<HarnessEngine["testMcpServer"]>[0]);
    }

    case "skills.list":
      return engine.listSkills();
    case "skills.read":
      return engine.readSkillFile(params as { id?: string; path?: string });
    case "skills.toggle": {
      const p = params as { id: string; enabled: boolean };
      return engine.toggleSkill(p.id, p.enabled);
    }
    case "memories.list":
      return engine.listMemoryFiles();
    case "memories.read": {
      const p = params as { path: string };
      return engine.readMemoryFile(p.path);
    }
    case "memories.write": {
      const p = params as { path: string; content: string };
      return engine.writeMemoryFile(p.path, p.content);
    }
    case "memories.toggle": {
      const p = params as { path: string; enabled: boolean };
      return engine.toggleMemoryFile(p.path, p.enabled);
    }

    case "routine.list":
      return driver.persistence.routines.list();
    case "routine.upsert": {
      const saved = await driver.persistence.routines.upsert(
        params as Parameters<typeof driver.persistence.routines.upsert>[0]
      );
      await deps.onRoutineChanged?.();
      return saved;
    }
    case "routine.delete": {
      const p = params as { id: string };
      const deleted = await driver.persistence.routines.delete(p.id);
      await deps.onRoutineChanged?.();
      return { deleted };
    }
    case "routine.trigger": {
      const p = params as { id: string; trigger: "cron" | "webhook" | "manual" };
      const routine = await driver.persistence.routines.get(p.id);
      if (!routine) throw new Error(`Routine not found: ${p.id}`);
      return engine.triggerRoutine(routine, p.trigger);
    }

    case "settings.get":
      return engine.getSettings();
    case "settings.update":
      return engine.updateSettings(params as Parameters<HarnessEngine["updateSettings"]>[0]);
    case "provider.fetchModels":
      return engine.fetchProviderModels(
        params as Parameters<HarnessEngine["fetchProviderModels"]>[0]
      );
    case "modelCatalog.list":
      return engine.listModelCatalog(
        params as Parameters<HarnessEngine["listModelCatalog"]>[0]
      );
    case "modelCatalog.sync":
      return engine.syncModelCatalog();
    case "modelCatalog.match":
      return engine.matchModelCatalog(
        params as Parameters<HarnessEngine["matchModelCatalog"]>[0]
      );

    case "preset.list":
      return driver.persistence.settings.listPresets();
    case "preset.save":
      return driver.persistence.settings.savePreset(
        params as Parameters<typeof driver.persistence.settings.savePreset>[0]
      );
    case "preset.delete": {
      const p = params as { id: string };
      const deleted = await driver.persistence.settings.deletePreset(p.id);
      return { deleted };
    }
    case "terminal.list": {
      const p = params as { sessionId: string };
      return deps.ptyManager?.list(p.sessionId) ?? [];
    }
    case "terminal.create": {
      if (!deps.ptyManager) {
        throw new Error("Terminal PTY manager is unavailable");
      }
      const p = params as {
        sessionId: string;
        terminalId?: string;
        title?: string;
        cwd?: string;
        cols?: number;
        rows?: number;
      };
      return deps.ptyManager.createOrReuse(p);
    }
    case "terminal.rename": {
      if (!deps.ptyManager) {
        throw new Error("Terminal PTY manager is unavailable");
      }
      const p = params as { sessionId: string; terminalId: string; title: string };
      return deps.ptyManager.rename(p.sessionId, p.terminalId, p.title);
    }
    case "terminal.close": {
      const p = params as { sessionId: string; terminalId: string };
      const closed = deps.ptyManager ? deps.ptyManager.close(p.sessionId, p.terminalId) : false;
      return { closed };
    }
    case "usage.localSummary": {
      const p = (params as { range?: "today" | "7d" | "30d" } | undefined) ?? {};
      return engine.getLocalUsageSummary(p.range ?? "30d");
    }
    case "trace.listRuns": {
      const p = params as { sessionId: string };
      return engine.listTraceRuns(p.sessionId);
    }
    case "trace.getRun": {
      const p = params as { sessionId: string; runId: string };
      return engine.getTraceRunDetail(p.sessionId, p.runId);
    }
    case "trace.getSpanPayload": {
      const p = params as { sessionId: string; spanId: string };
      return engine.getTraceSpanPayload(p.sessionId, p.spanId);
    }
    case "trace.stats": {
      return engine.getTraceStorageStats();
    }
    case "trace.clearPayloads": {
      return engine.clearTracePayloads();
    }
  }
}
