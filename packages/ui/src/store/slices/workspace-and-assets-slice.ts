import {
  getEnabledModels,
  getProjectPrimaryDirectory,
  type ArtifactRecord,
  type AssetScope,
  type GitBranchList,
  type McpServerConfig,
  type PluginConfig,
  type Project,
  type RoutineDefinition,
  type SkillImportFileEntry,
  type SkillSummary
} from "@tracking-harness/protocol";
import type { HarnessRpcClient } from "../../client/harness-client.js";
import {
  resolveArtifactWorkspacePath
} from "../../utils/artifact-export.js";
import {
  mergeRecentWorkspaceRoots,
  normalizeWorkspacePathKey
} from "../../utils/preferences.js";
import type {
  HarnessStoreSlice,
  HarnessUiState
} from "../types.js";
import {
  isEnvironmentGitRepo,
  isAwaitingInterruptStatus
} from "../selectors.js";
import {
  storeRuntime
} from "../runtime-context.js";
import {
  ensureActiveSessionId
} from "../helpers/session-cache-and-drafts.js";
import {
  needsLocalDaemonRuntimeContextRefresh,
  refreshBaselineContext,
  buildPresetFromCurrentState,
  syncPresetMcpConnectors
} from "../helpers/auth-and-takeover-helpers.js";
import {
  buildScopedAssetsPatch,
  buildSessionPoolUpdatePatch,
  isUnifiedDesktopMode,
  resolveActiveConfigMode,
  resolveClientForMode
} from "../helpers/unified-desktop.js";

type WorkspaceAndAssetsSliceKeys =
  | "todos"
  | "diffs"
  | "artifacts"
  | "contextSnapshot"
  | "environment"
  | "localEnvironment"
  | "skills"
  | "localSkills"
  | "cloudSkills"
  | "memories"
  | "localMemories"
  | "cloudMemories"
  | "presets"
  | "localPresets"
  | "cloudPresets"
  | "activePresetId"
  | "routines"
  | "localRoutines"
  | "cloudRoutines"
  | "workspaceTree"
  | "localWorkspaceTree"
  | "projects"
  | "projectsLoading"
  | "mcpCapabilitiesByServer"
  | "mcpCapabilitiesLoadingByServer"
  | "mountFolder"
  | "refreshProjects"
  | "createProject"
  | "renameProject"
  | "deleteProject"
  | "addProjectDirectory"
  | "removeProjectDirectory"
  | "setProjectPrimaryDirectory"
  | "selectSessionProject"
  | "listGitBranches"
  | "checkoutGitBranch"
  | "refreshSettings"
  | "refreshCustomizeAssets"
  | "toggleSkill"
  | "readSkillContent"
  | "writeSkill"
  | "importSkill"
  | "deleteSkill"
  | "toggleMemoryFile"
  | "readMemoryFile"
  | "writeMemoryFile"
  | "deleteMemoryFile"
  | "toggleMcpServer"
  | "testMcpServer"
  | "loadMcpCapabilities"
  | "readMcpResource"
  | "getMcpPrompt"
  | "applyMcpPrompt"
  | "togglePlugin"
  | "upsertPlugin"
  | "deletePlugin"
  | "upsertMcpServer"
  | "deleteMcpServer"
  | "savePreset"
  | "renamePreset"
  | "updatePresetFromCurrent"
  | "applyPreset"
  | "deletePreset"
  | "saveArtifactToWorkspace"
  | "upsertRoutine"
  | "deleteRoutine"
  | "triggerRoutine";

/**
 * 云端模式下在执行写入型资产操作（导入/新建技能、写入记忆）前，确保目标云端会话空间已就绪：
 * - 当前处于云端新会话草稿态（activeSessionId 为空）时，自动实例化草稿会话，避免中控返回“请先创建或选择会话”；
 * - 桌面统一模式下若主画布位于本机端、但在弹窗中切到「云端」写入资产，则在云端创建会话并显式返回其 sessionId。
 * @author ding.shichen
 */
async function ensureCloudSessionForAssetWrite(
  get: () => HarnessUiState,
  set: (partial: Partial<HarnessUiState> | ((s: HarnessUiState) => Partial<HarnessUiState>)) => void,
  targetMode: "local-daemon" | "cloud",
  targetClient: HarnessRpcClient
): Promise<string | undefined> {
  if (targetMode !== "cloud") {
    return undefined;
  }
  const state = get();
  const isAuthenticatedCloud =
    state.environment?.mode === "sandbox" ||
    state.authStatus === "authenticated" ||
    Boolean(state.currentUser);
  if (!isAuthenticatedCloud) {
    return undefined;
  }

  const unified = isUnifiedDesktopMode(state);
  if (!unified || state.executionMode === "cloud") {
    if (state.activeSessionId) {
      return undefined;
    }
    const createdId = await ensureActiveSessionId(get, set);
    if (!createdId) {
      throw new Error("未能创建云端会话空间，请稍后重试。");
    }
    return undefined;
  }

  const cloudSettings = state.cloudSettings ?? state.settings;
  const enabledModels = getEnabledModels(cloudSettings);
  const preferredModelId =
    cloudSettings?.activeModelId && enabledModels.some((m) => m.id === cloudSettings.activeModelId)
      ? cloudSettings.activeModelId
      : enabledModels[0]?.id;
  const created = await targetClient.call("session.create", {
    modelId: preferredModelId || undefined
  });
  set((s) => ({
    ...buildSessionPoolUpdatePatch(s, "cloud", (list) => [
      created,
      ...list.filter((item) => item.id !== created.id)
    ]),
    cloudLastActiveSessionId: created.id
  }));
  return created.id;
}

export const createWorkspaceAndAssetsSlice: HarnessStoreSlice<WorkspaceAndAssetsSliceKeys> = (set, get) => ({
  todos: [],

  diffs: [],

  artifacts: [],

  contextSnapshot: null,

  environment: null,

  localEnvironment: null,

  skills: [],

  localSkills: [],

  cloudSkills: [],

  memories: [],

  localMemories: [],

  cloudMemories: [],

  presets: [],

  localPresets: [],

  cloudPresets: [],

  activePresetId: null,

  routines: [],

  localRoutines: [],

  cloudRoutines: [],

  workspaceTree: [],

  localWorkspaceTree: [],

  projects: [],

  projectsLoading: false,

  mcpCapabilitiesByServer: {},

  mcpCapabilitiesLoadingByServer: {},

  mountFolder: async (rootPath: string) => {
    const { client, activeSessionId, executionMode, environment, authStatus, currentUser } = get();
    const isCloudMode =
      environment?.mode === "sandbox" ||
      (executionMode === "cloud" && (authStatus === "authenticated" || Boolean(currentUser)));
    if (isCloudMode) {
      throw new Error("云端会话不支持切换工作目录。");
    }
    storeRuntime.workspaceMountSeq += 1;
    const env = await client.call(
      "workspace.mount",
      activeSessionId ? { sessionId: activeSessionId, rootPath } : { rootPath }
    );
    const [treeRes, skillsRes, memoriesRes, settingsRes] = await Promise.all([
      client
        .call(
          "workspace.tree",
          activeSessionId ? { sessionId: activeSessionId, maxDepth: 3 } : { maxDepth: 3 }
        )
        .catch(() => null),
      client.call("skills.list").catch(() => null),
      client.call("memories.list").catch(() => null),
      client.call("settings.get").catch(() => null)
    ]);
    const mountedRoot = env.gitRepoRoot || env.activeRoot || rootPath;
    const nextWorkspaceRoot = env.activeRoot || rootPath;
    const nextWorkspaceKey = normalizeWorkspacePathKey(nextWorkspaceRoot);
    set((s) => ({
      connected: true,
      connectionError: null,
      ...buildScopedAssetsPatch(s, "local-daemon", {
        environment: env,
        workspaceTree: Array.isArray(treeRes) ? treeRes : s.workspaceTree,
        skills: Array.isArray(skillsRes) ? skillsRes : s.skills,
        memories: Array.isArray(memoriesRes) ? memoriesRes : s.memories,
        ...(settingsRes && Array.isArray(settingsRes.mcpServers) ? { settings: settingsRes } : {})
      }),
      recentWorkspaceRoots: mergeRecentWorkspaceRoots(
        s.recentWorkspaceRoots,
        mountedRoot ? [mountedRoot] : []
      ),
      activePresetId: null,
      ...(activeSessionId
        ? {
            ...buildSessionPoolUpdatePatch(s, "local", (list) =>
              list.map((item) => {
                if (item.id !== activeSessionId) return item;
                const keepWorktree =
                  Boolean(item.worktree) &&
                  Boolean(nextWorkspaceKey) &&
                  normalizeWorkspacePathKey(item.worktree!.path) === nextWorkspaceKey;
                return {
                  ...item,
                  workspaceRoot: nextWorkspaceRoot,
                  worktree: keepWorktree ? item.worktree : undefined
                };
              })
            ),
            ...(s.activeEphemeralSession?.id === activeSessionId
              ? {
                  activeEphemeralSession: {
                    ...s.activeEphemeralSession,
                    workspaceRoot: nextWorkspaceRoot
                  }
                }
              : {})
          }
        : {}),
      ...(s.activeSessionId === null
        ? {
            pendingSessionWorkspaceRoot: nextWorkspaceRoot,
            pendingSessionUseWorktree: isEnvironmentGitRepo(env)
              ? Boolean(s.settings?.worktreePreferences?.defaultUseWorktree)
              : false
          }
        : {})
    }));
    await refreshBaselineContext(get, set);
  },

  refreshProjects: async () => {
    const state = get();
    const localClient = isUnifiedDesktopMode(state)
      ? resolveClientForMode(state, "local-daemon")
      : state.executionMode === "cloud"
        ? null
        : state.client;
    if (!localClient || typeof localClient.call !== "function") {
      return state.projects;
    }
    set({ projectsLoading: true });
    try {
      const list = await localClient.call("project.list");
      const normalized = Array.isArray(list) ? list : [];
      set({ projects: normalized, projectsLoading: false });
      return normalized;
    } catch {
      set({ projectsLoading: false });
      return get().projects;
    }
  },

  createProject: async (input) => {
    const state = get();
    const localClient = isUnifiedDesktopMode(state)
      ? resolveClientForMode(state, "local-daemon")
      : state.client;
    const created = await localClient.call("project.create", {
      name: input.name,
      ...(input.directoryPaths && input.directoryPaths.length > 0
        ? { directoryPaths: input.directoryPaths }
        : {})
    });
    const nextList = await localClient.call("project.list").catch(() => null);
    set((s) => ({
      projects: Array.isArray(nextList)
        ? nextList
        : [created, ...s.projects.filter((p) => p.id !== created.id)]
    }));
    return created;
  },

  renameProject: async (projectId, name) => {
    const state = get();
    const localClient = isUnifiedDesktopMode(state)
      ? resolveClientForMode(state, "local-daemon")
      : state.client;
    const updated = await localClient.call("project.update", { projectId, name });
    set((s) => ({
      projects: s.projects.map((p) => (p.id === updated.id ? updated : p))
    }));
    return updated;
  },

  deleteProject: async (projectId) => {
    const state = get();
    const localClient = isUnifiedDesktopMode(state)
      ? resolveClientForMode(state, "local-daemon")
      : state.client;
    const res = await localClient.call("project.delete", { projectId });
    const [nextProjects, nextSessions] = await Promise.all([
      localClient.call("project.list").catch(() => null),
      localClient.call("session.list").catch(() => null)
    ]);
    set((s) => {
      const detachedPending = s.pendingSessionProjectId === projectId;
      const sessionsPatch = Array.isArray(nextSessions)
        ? buildSessionPoolUpdatePatch(s, "local", () =>
            nextSessions.filter((item) => !item.isEphemeral)
          )
        : buildSessionPoolUpdatePatch(s, "local", (list) =>
            list.map((item) =>
              item.projectId === projectId
                ? { ...item, projectId: undefined, isScratchWorkspace: true }
                : item
            )
          );
      return {
        projects: Array.isArray(nextProjects)
          ? nextProjects
          : s.projects.filter((p) => p.id !== projectId),
        ...sessionsPatch,
        ...(detachedPending
          ? {
              pendingSessionProjectId: null,
              pendingSessionWorkspaceRoot: null,
              pendingSessionUseWorktree: false,
              workspaceTree: []
            }
          : {})
      };
    });
    const after = get();
    const active = after.activeSessionId
      ? after.sessions.find((s) => s.id === after.activeSessionId)
      : undefined;
    if (active && active.isScratchWorkspace) {
      set((s) => buildScopedAssetsPatch(s, "local-daemon", { workspaceTree: [] }));
    }
    return res;
  },

  addProjectDirectory: async (projectId, dirPath, options) => {
    const state = get();
    const localClient = isUnifiedDesktopMode(state)
      ? resolveClientForMode(state, "local-daemon")
      : state.client;
    const updated = await localClient.call("project.addDirectory", {
      projectId,
      path: dirPath,
      ...(options?.isPrimary !== undefined ? { isPrimary: options.isPrimary } : {})
    });
    const nextSessions = await localClient.call("session.list").catch(() => null);
    set((s) => ({
      projects: s.projects.map((p) => (p.id === updated.id ? updated : p)),
      ...(Array.isArray(nextSessions)
        ? buildSessionPoolUpdatePatch(s, "local", () =>
            nextSessions.filter((item) => !item.isEphemeral)
          )
        : {})
    }));
    const after = get();
    const active = after.activeSessionId
      ? after.sessions.find((s) => s.id === after.activeSessionId)
      : undefined;
    const isTargetingThisProject =
      active?.projectId === projectId ||
      (after.activeSessionId === null && after.pendingSessionProjectId === projectId);
    const primaryDir = getProjectPrimaryDirectory(updated);
    if (isTargetingThisProject && primaryDir && after.executionMode !== "cloud") {
      await get().mountFolder(primaryDir.path).catch(() => {});
    }
    return updated;
  },

  removeProjectDirectory: async (projectId, target) => {
    const state = get();
    const localClient = isUnifiedDesktopMode(state)
      ? resolveClientForMode(state, "local-daemon")
      : state.client;
    const updated = await localClient.call("project.removeDirectory", {
      projectId,
      ...(target.directoryId ? { directoryId: target.directoryId } : {}),
      ...(target.path ? { path: target.path } : {})
    });
    const nextSessions = await localClient.call("session.list").catch(() => null);
    set((s) => ({
      projects: s.projects.map((p) => (p.id === updated.id ? updated : p)),
      ...(Array.isArray(nextSessions)
        ? buildSessionPoolUpdatePatch(s, "local", () =>
            nextSessions.filter((item) => !item.isEphemeral)
          )
        : {})
    }));
    const after = get();
    const active = after.activeSessionId
      ? after.sessions.find((s) => s.id === after.activeSessionId)
      : undefined;
    const isTargetingThisProject =
      active?.projectId === projectId ||
      (after.activeSessionId === null && after.pendingSessionProjectId === projectId);
    if (isTargetingThisProject && after.executionMode !== "cloud") {
      const nextPrimary = getProjectPrimaryDirectory(updated);
      if (nextPrimary) {
        await get().mountFolder(nextPrimary.path).catch(() => {});
      } else {
        set((s) => ({
          ...buildScopedAssetsPatch(s, "local-daemon", { workspaceTree: [] }),
          ...(s.activeSessionId === null
            ? { pendingSessionWorkspaceRoot: null, pendingSessionUseWorktree: false }
            : {})
        }));
      }
    }
    return updated;
  },

  setProjectPrimaryDirectory: async (projectId, target) => {
    const state = get();
    const localClient = isUnifiedDesktopMode(state)
      ? resolveClientForMode(state, "local-daemon")
      : state.client;
    const updated = await localClient.call("project.setPrimaryDirectory", {
      projectId,
      ...(target.directoryId ? { directoryId: target.directoryId } : {}),
      ...(target.path ? { path: target.path } : {})
    });
    const nextSessions = await localClient.call("session.list").catch(() => null);
    set((s) => ({
      projects: s.projects.map((p) => (p.id === updated.id ? updated : p)),
      ...(Array.isArray(nextSessions)
        ? buildSessionPoolUpdatePatch(s, "local", () =>
            nextSessions.filter((item) => !item.isEphemeral)
          )
        : {})
    }));
    const after = get();
    const active = after.activeSessionId
      ? after.sessions.find((s) => s.id === after.activeSessionId)
      : undefined;
    const isTargetingThisProject =
      active?.projectId === projectId ||
      (after.activeSessionId === null && after.pendingSessionProjectId === projectId);
    const nextPrimary = getProjectPrimaryDirectory(updated);
    if (isTargetingThisProject && nextPrimary && after.executionMode !== "cloud") {
      await get().mountFolder(nextPrimary.path).catch(() => {});
    }
    return updated;
  },

  selectSessionProject: async (projectId) => {
    const state = get();
    const unified = isUnifiedDesktopMode(state);
    const isCloudMode =
      state.environment?.mode === "sandbox" ||
      (state.executionMode === "cloud" &&
        (state.authStatus === "authenticated" || Boolean(state.currentUser)));

    if (isCloudMode) {
      if (!unified) {
        throw new Error("云端会话不支持切换本地项目。");
      }
      if (state.activeSessionId) {
        throw new Error("已有消息的云端会话不可切换到本地项目，请新建对话。");
      }
      await get().createNewSession({ targetMode: "local-daemon", projectId });
      return;
    }

    const localClient = unified ? resolveClientForMode(state, "local-daemon") : state.client;
    const { activeSessionId } = get();

    if (activeSessionId && get().activeEphemeralSession?.id !== activeSessionId) {
      storeRuntime.workspaceMountSeq += 1;
      const res = await localClient.call("session.setProject", {
        sessionId: activeSessionId,
        projectId
      });
      const updatedSession = res.session;
      const env = res.environment;
      const isScratch = Boolean(updatedSession.isScratchWorkspace);
      const [treeRes, skillsRes, memoriesRes, settingsRes, nextProjects] = await Promise.all([
        isScratch
          ? Promise.resolve([] as import("@tracking-harness/protocol").WorkspaceTreeNode[])
          : localClient
              .call("workspace.tree", { sessionId: activeSessionId, maxDepth: 3 })
              .catch(() => null),
        localClient.call("skills.list").catch(() => null),
        localClient.call("memories.list").catch(() => null),
        localClient.call("settings.get").catch(() => null),
        localClient.call("project.list").catch(() => null)
      ]);
      set((s) => ({
        connected: true,
        connectionError: null,
        ...(Array.isArray(nextProjects) ? { projects: nextProjects } : {}),
        ...buildScopedAssetsPatch(s, "local-daemon", {
          environment: env,
          workspaceTree: Array.isArray(treeRes) ? treeRes : s.workspaceTree,
          skills: Array.isArray(skillsRes) ? skillsRes : s.skills,
          memories: Array.isArray(memoriesRes) ? memoriesRes : s.memories,
          ...(settingsRes && Array.isArray(settingsRes.mcpServers) ? { settings: settingsRes } : {})
        }),
        ...buildSessionPoolUpdatePatch(s, "local", (list) =>
          list.map((item) => (item.id === updatedSession.id ? updatedSession : item))
        )
      }));
      await refreshBaselineContext(get, set);
      return;
    }

    // 空草稿会话切换目标项目 / 无项目
    if (projectId === null) {
      set((s) => ({
        pendingSessionProjectId: null,
        pendingSessionWorkspaceRoot: null,
        pendingSessionUseWorktree: false,
        activePresetId: null,
        ...buildScopedAssetsPatch(s, "local-daemon", {
          workspaceTree: []
        })
      }));
      await refreshBaselineContext(get, set);
      return;
    }

    const project =
      get().projects.find((p) => p.id === projectId) ??
      (await get().refreshProjects()).find((p) => p.id === projectId);
    if (!project) {
      throw new Error("未找到指定项目。");
    }

    const primaryDir = getProjectPrimaryDirectory(project);
    if (!primaryDir) {
      set((s) => ({
        pendingSessionProjectId: project.id,
        pendingSessionWorkspaceRoot: null,
        pendingSessionUseWorktree: false,
        activePresetId: null,
        ...buildScopedAssetsPatch(s, "local-daemon", {
          workspaceTree: []
        })
      }));
      await refreshBaselineContext(get, set);
      return;
    }

    storeRuntime.workspaceMountSeq += 1;
    const env = await localClient.call("workspace.mount", { rootPath: primaryDir.path });
    const [treeRes, skillsRes, memoriesRes, settingsRes] = await Promise.all([
      localClient.call("workspace.tree", { maxDepth: 3 }).catch(() => null),
      localClient.call("skills.list").catch(() => null),
      localClient.call("memories.list").catch(() => null),
      localClient.call("settings.get").catch(() => null)
    ]);
    const nextWorkspaceRoot = env.activeRoot || primaryDir.path;
    set((s) => ({
      connected: true,
      connectionError: null,
      pendingSessionProjectId: project.id,
      pendingSessionWorkspaceRoot: nextWorkspaceRoot,
      pendingSessionUseWorktree: isEnvironmentGitRepo(env)
        ? Boolean((settingsRes ?? s.settings)?.worktreePreferences?.defaultUseWorktree)
        : false,
      activePresetId: null,
      ...buildScopedAssetsPatch(s, "local-daemon", {
        environment: env,
        workspaceTree: Array.isArray(treeRes) ? treeRes : s.workspaceTree,
        skills: Array.isArray(skillsRes) ? skillsRes : s.skills,
        memories: Array.isArray(memoriesRes) ? memoriesRes : s.memories,
        ...(settingsRes && Array.isArray(settingsRes.mcpServers) ? { settings: settingsRes } : {})
      })
    }));
    await refreshBaselineContext(get, set);
  },

  listGitBranches: async () => {
    const { client, activeSessionId, environment } = get();
    const fallback = (): GitBranchList => {
      const isGitRepo = isEnvironmentGitRepo(environment);
      const currentBranch = environment?.gitBranch;
      return {
        isGitRepo,
        ...(currentBranch ? { currentBranch } : {}),
        branches: currentBranch ? [{ name: currentBranch, current: true }] : []
      };
    };
    if (!client || typeof client.call !== "function") {
      return fallback();
    }
    try {
      const res = await client.call(
        "workspace.gitBranches",
        activeSessionId ? { sessionId: activeSessionId } : undefined
      );
      if (res && typeof res.isGitRepo === "boolean" && Array.isArray(res.branches)) {
        return res;
      }
      return fallback();
    } catch {
      return fallback();
    }
  },

  checkoutGitBranch: async (branch: string) => {
    const { client, activeSessionId } = get();
    const env = await client.call(
      "workspace.checkoutBranch",
      activeSessionId ? { sessionId: activeSessionId, branch } : { branch }
    );
    const [tree, skills, memories, latestSettings] = await Promise.all([
      client.call(
        "workspace.tree",
        activeSessionId ? { sessionId: activeSessionId, maxDepth: 3 } : { maxDepth: 3 }
      ),
      client.call("skills.list"),
      client.call("memories.list"),
      client.call("settings.get").catch(() => null)
    ]);
    set((s) =>
      buildScopedAssetsPatch(s, "local-daemon", {
        environment: env,
        workspaceTree: tree,
        skills,
        memories,
        ...(latestSettings && Array.isArray(latestSettings.mcpServers)
          ? { settings: latestSettings }
          : {})
      })
    );
    await refreshBaselineContext(get, set);
  },

  refreshSettings: async () => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const targetClient = resolveClientForMode(state, targetMode);
    if (!targetClient || typeof targetClient.call !== "function") return;
    try {
      const latest = await targetClient.call("settings.get");
      if (latest && Array.isArray(latest.mcpServers)) {
        set((s) => buildScopedAssetsPatch(s, targetMode, { settings: latest }));
      }
    } catch {
      // 忽略离线或测试简化 mock 场景下的静默刷新失败
    }
  },

  refreshCustomizeAssets: async () => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const targetClient = resolveClientForMode(state, targetMode);
    if (!targetClient || typeof targetClient.call !== "function") return;
    try {
      const [skillsRes, memoriesRes] = await Promise.all([
        targetClient.call("skills.list"),
        targetClient.call("memories.list")
      ]);
      set((s) =>
        buildScopedAssetsPatch(s, targetMode, {
          ...(Array.isArray(skillsRes) ? { skills: skillsRes } : {}),
          ...(Array.isArray(memoriesRes) ? { memories: memoriesRes } : {})
        })
      );
    } catch {
      // 忽略离线或测试简化 mock 场景下的静默刷新失败
    }
  },

  toggleSkill: async (id: string, enabled: boolean) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const targetClient = resolveClientForMode(state, targetMode);
    const updated = await targetClient.call("skills.toggle", { id, enabled });
    set((s) => {
      const currentSettings = isUnifiedDesktopMode(s)
        ? (targetMode === "cloud" ? s.cloudSettings : s.localSettings) ?? s.settings
        : s.settings;
      const currentSkills = isUnifiedDesktopMode(s)
        ? targetMode === "cloud"
          ? s.cloudSkills
          : s.localSkills
        : s.skills;
      const nextDisabled = new Set(currentSettings?.disabledSkillIds ?? []);
      if (enabled) nextDisabled.delete(id);
      else nextDisabled.add(id);
      return buildScopedAssetsPatch(s, targetMode, {
        skills: currentSkills.map((item) =>
          item.id === id ? { ...item, ...updated, enabled } : item
        ),
        settings: currentSettings
          ? { ...currentSettings, disabledSkillIds: Array.from(nextDisabled) }
          : currentSettings
      });
    });
    if (!isUnifiedDesktopMode(get()) || get().executionMode === targetMode) {
      await refreshBaselineContext(get, set);
    }
    return updated;
  },

  readSkillContent: async (input: { id?: string; path?: string }) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    return resolveClientForMode(state, targetMode).call("skills.read", input);
  },

  writeSkill: async (input: {
    id: string;
    scope?: AssetScope;
    content: string;
    mode?: "create" | "edit";
  }) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const initialClient = resolveClientForMode(state, targetMode);
    const explicitSessionId = await ensureCloudSessionForAssetWrite(
      get,
      set,
      targetMode,
      initialClient
    );
    const targetClient = resolveClientForMode(get(), targetMode);
    const writeParams = {
      id: input.id,
      scope: input.scope ?? "project",
      content: input.content,
      ...(input.mode ? { mode: input.mode } : {})
    };
    const saved = explicitSessionId
      ? await targetClient.call("skills.write", writeParams, true, explicitSessionId)
      : await targetClient.call("skills.write", writeParams);
    let latestSkills: SkillSummary[] | null = null;
    try {
      const listed = explicitSessionId
        ? await targetClient.call("skills.list", undefined, true, explicitSessionId)
        : await targetClient.call("skills.list");
      if (Array.isArray(listed)) {
        latestSkills = listed;
      }
    } catch {
      latestSkills = null;
    }
    set((s) => {
      const currentSkills = isUnifiedDesktopMode(s)
        ? targetMode === "cloud"
          ? s.cloudSkills
          : s.localSkills
        : s.skills;
      if (latestSkills) {
        return buildScopedAssetsPatch(s, targetMode, { skills: latestSkills });
      }
      const exists = currentSkills.some((item) => item.id === saved.id);
      return buildScopedAssetsPatch(s, targetMode, {
        skills: exists
          ? currentSkills.map((item) => (item.id === saved.id ? saved : item))
          : [...currentSkills, saved]
      });
    });
    if (!isUnifiedDesktopMode(get()) || get().executionMode === targetMode) {
      await refreshBaselineContext(get, set);
    }
    return saved;
  },

  importSkill: async (input: {
    id: string;
    scope?: AssetScope;
    files: SkillImportFileEntry[];
    overwrite?: boolean;
  }) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const initialClient = resolveClientForMode(state, targetMode);
    const explicitSessionId = await ensureCloudSessionForAssetWrite(
      get,
      set,
      targetMode,
      initialClient
    );
    const targetClient = resolveClientForMode(get(), targetMode);
    const importParams = {
      id: input.id,
      scope: input.scope ?? "project",
      files: input.files,
      ...(input.overwrite !== undefined ? { overwrite: input.overwrite } : {})
    };
    const saved = explicitSessionId
      ? await targetClient.call("skills.import", importParams, true, explicitSessionId)
      : await targetClient.call("skills.import", importParams);
    let latestSkills: SkillSummary[] | null = null;
    try {
      const listed = explicitSessionId
        ? await targetClient.call("skills.list", undefined, true, explicitSessionId)
        : await targetClient.call("skills.list");
      if (Array.isArray(listed)) {
        latestSkills = listed;
      }
    } catch {
      latestSkills = null;
    }
    set((s) => {
      const currentSkills = isUnifiedDesktopMode(s)
        ? targetMode === "cloud"
          ? s.cloudSkills
          : s.localSkills
        : s.skills;
      if (latestSkills) {
        return buildScopedAssetsPatch(s, targetMode, { skills: latestSkills });
      }
      const exists = currentSkills.some((item) => item.id === saved.id);
      return buildScopedAssetsPatch(s, targetMode, {
        skills: exists
          ? currentSkills.map((item) => (item.id === saved.id ? saved : item))
          : [...currentSkills, saved]
      });
    });
    if (!isUnifiedDesktopMode(get()) || get().executionMode === targetMode) {
      await refreshBaselineContext(get, set);
    }
    return saved;
  },

  deleteSkill: async (id: string, scope?: AssetScope) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const targetClient = resolveClientForMode(state, targetMode);
    const res = await targetClient.call("skills.delete", {
      id,
      ...(scope ? { scope } : {})
    });
    if (res.deleted) {
      set((s) => {
        const currentSkills = isUnifiedDesktopMode(s)
          ? targetMode === "cloud"
            ? s.cloudSkills
            : s.localSkills
          : s.skills;
        const currentSettings = isUnifiedDesktopMode(s)
          ? targetMode === "cloud"
            ? s.cloudSettings
            : s.localSettings
          : s.settings;
        const nextSkills = currentSkills.filter((item) => item.id !== id);
        const nextSettings = currentSettings
          ? {
              ...currentSettings,
              disabledSkillIds: (currentSettings.disabledSkillIds ?? []).filter((x) => x !== id)
            }
          : currentSettings;
        return buildScopedAssetsPatch(s, targetMode, {
          skills: nextSkills,
          ...(nextSettings ? { settings: nextSettings } : {})
        });
      });
      if (!isUnifiedDesktopMode(get()) || get().executionMode === targetMode) {
        await refreshBaselineContext(get, set);
      }
    }
    return res.deleted;
  },

  toggleMemoryFile: async (path: string, enabled: boolean) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const targetClient = resolveClientForMode(state, targetMode);
    const updated = await targetClient.call("memories.toggle", { path, enabled });
    set((s) => {
      const currentSettings = isUnifiedDesktopMode(s)
        ? (targetMode === "cloud" ? s.cloudSettings : s.localSettings) ?? s.settings
        : s.settings;
      const currentMemories = isUnifiedDesktopMode(s)
        ? targetMode === "cloud"
          ? s.cloudMemories
          : s.localMemories
        : s.memories;
      const nextDisabled = new Set(currentSettings?.disabledMemoryPaths ?? []);
      if (enabled) nextDisabled.delete(path);
      else nextDisabled.add(path);
      return buildScopedAssetsPatch(s, targetMode, {
        memories: currentMemories.map((item) =>
          item.path === path ? { ...item, ...updated, enabled } : item
        ),
        settings: currentSettings
          ? { ...currentSettings, disabledMemoryPaths: Array.from(nextDisabled) }
          : currentSettings
      });
    });
    if (!isUnifiedDesktopMode(get()) || get().executionMode === targetMode) {
      await refreshBaselineContext(get, set);
    }
    return updated;
  },

  readMemoryFile: async (path: string) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    return resolveClientForMode(state, targetMode).call("memories.read", { path });
  },

  writeMemoryFile: async (path: string, content: string) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const initialClient = resolveClientForMode(state, targetMode);
    const explicitSessionId = await ensureCloudSessionForAssetWrite(
      get,
      set,
      targetMode,
      initialClient
    );
    const targetClient = resolveClientForMode(get(), targetMode);
    const saved = explicitSessionId
      ? await targetClient.call("memories.write", { path, content }, true, explicitSessionId)
      : await targetClient.call("memories.write", { path, content });
    set((s) => {
      const currentMemories = isUnifiedDesktopMode(s)
        ? targetMode === "cloud"
          ? s.cloudMemories
          : s.localMemories
        : s.memories;
      const exists = currentMemories.some((item) => item.path === saved.path);
      const memories = exists
        ? currentMemories.map((item) => (item.path === saved.path ? saved : item))
        : [...currentMemories, saved];
      return buildScopedAssetsPatch(s, targetMode, { memories });
    });
    if (!isUnifiedDesktopMode(get()) || get().executionMode === targetMode) {
      await refreshBaselineContext(get, set);
    }
    return saved;
  },

  deleteMemoryFile: async (path: string) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const targetClient = resolveClientForMode(state, targetMode);
    const res = await targetClient.call("memories.delete", { path });
    if (res.deleted) {
      set((s) => {
        const currentMemories = isUnifiedDesktopMode(s)
          ? targetMode === "cloud"
            ? s.cloudMemories
            : s.localMemories
          : s.memories;
        const currentSettings = isUnifiedDesktopMode(s)
          ? targetMode === "cloud"
            ? s.cloudSettings
            : s.localSettings
          : s.settings;
        const nextMemories = currentMemories.filter((item) => item.path !== path);
        const nextSettings = currentSettings
          ? {
              ...currentSettings,
              disabledMemoryPaths: (currentSettings.disabledMemoryPaths ?? []).filter(
                (x) => x !== path
              )
            }
          : currentSettings;
        return buildScopedAssetsPatch(s, targetMode, {
          memories: nextMemories,
          ...(nextSettings ? { settings: nextSettings } : {})
        });
      });
      if (!isUnifiedDesktopMode(get()) || get().executionMode === targetMode) {
        await refreshBaselineContext(get, set);
      }
    }
    return res.deleted;
  },

  toggleMcpServer: async (id: string, enabled: boolean) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const targetClient = resolveClientForMode(state, targetMode);
    await targetClient.call("mcp.toggle", { id, enabled });
    const settings = await targetClient.call("settings.get");
    set((s) => {
      const nextCaps = { ...s.mcpCapabilitiesByServer };
      if (!enabled) {
        delete nextCaps[id];
      }
      return {
        ...buildScopedAssetsPatch(s, targetMode, { settings }),
        activePresetId: null,
        mcpCapabilitiesByServer: nextCaps
      };
    });
    if (!isUnifiedDesktopMode(get()) || get().executionMode === targetMode) {
      await refreshBaselineContext(get, set);
    }
  },

  testMcpServer: async (input: { id?: string; server?: McpServerConfig }) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const targetClient = resolveClientForMode(state, targetMode);
    const result = await targetClient.call("mcp.test", input);
    if (!input.server && input.id) {
      const targetId = input.id;
      let latestSettings = isUnifiedDesktopMode(get())
        ? (targetMode === "cloud" ? get().cloudSettings : get().localSettings) ?? get().settings
        : get().settings;
      try {
        latestSettings = await targetClient.call("settings.get");
      } catch {
        // 忽略离线或测试简化 mock
      }
      const matchedSrv = latestSettings?.mcpServers?.find((srv) => srv.id === targetId);
      set((s) => {
        const nextCaps = { ...s.mcpCapabilitiesByServer };
        if (result.ok) {
          nextCaps[targetId] = {
            serverId: targetId,
            serverName: matchedSrv?.name ?? targetId,
            enabled: matchedSrv?.enabled ?? true,
            resources: result.resources ?? [],
            prompts: result.prompts ?? [],
            ...(result.resourcesError ? { resourcesError: result.resourcesError } : {}),
            ...(result.promptsError ? { promptsError: result.promptsError } : {}),
            discoveredAt: result.testedAt
          };
        } else if (result.error) {
          const prev = nextCaps[targetId];
          nextCaps[targetId] = {
            serverId: targetId,
            serverName: matchedSrv?.name ?? prev?.serverName ?? targetId,
            enabled: matchedSrv?.enabled ?? prev?.enabled ?? true,
            resources: prev?.resources ?? [],
            prompts: prev?.prompts ?? [],
            error: result.error,
            discoveredAt: result.testedAt
          };
        }
        const nextWarnings = result.ok
          ? s.mcpWarnings.filter((w) => w.serverId !== targetId)
          : result.error
            ? s.mcpWarnings.map((w) =>
                w.serverId === targetId ? { ...w, error: result.error! } : w
              )
            : s.mcpWarnings;
        return {
          ...(latestSettings ? buildScopedAssetsPatch(s, targetMode, { settings: latestSettings }) : {}),
          mcpCapabilitiesByServer: nextCaps,
          mcpWarnings: nextWarnings
        };
      });
      if (!isUnifiedDesktopMode(get()) || get().executionMode === targetMode) {
        await refreshBaselineContext(get, set);
      }
    }
    return result;
  },

  loadMcpCapabilities: async (serverId?: string, refresh = false) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const targetClient = resolveClientForMode(state, targetMode);
    if (serverId) {
      set((s) => ({
        mcpCapabilitiesLoadingByServer: {
          ...s.mcpCapabilitiesLoadingByServer,
          [serverId]: true
        }
      }));
    }
    try {
      const list = await targetClient.call("mcp.listCapabilities", {
        ...(serverId ? { serverId } : {}),
        ...(refresh ? { refresh } : {})
      });
      set((s) => {
        const nextCaps = { ...s.mcpCapabilitiesByServer };
        for (const snap of list) {
          nextCaps[snap.serverId] = snap;
        }
        const nextLoading = { ...s.mcpCapabilitiesLoadingByServer };
        if (serverId) {
          nextLoading[serverId] = false;
        }
        return {
          mcpCapabilitiesByServer: nextCaps,
          mcpCapabilitiesLoadingByServer: nextLoading
        };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (serverId) {
        const scopedSettings = isUnifiedDesktopMode(get())
          ? (targetMode === "cloud" ? get().cloudSettings : get().localSettings) ?? get().settings
          : get().settings;
        const srv = scopedSettings?.mcpServers?.find((item) => item.id === serverId);
        set((s) => ({
          mcpCapabilitiesLoadingByServer: {
            ...s.mcpCapabilitiesLoadingByServer,
            [serverId]: false
          },
          mcpCapabilitiesByServer: {
            ...s.mcpCapabilitiesByServer,
            [serverId]: {
              serverId,
              serverName: srv?.name ?? serverId,
              enabled: srv?.enabled ?? true,
              resources: s.mcpCapabilitiesByServer[serverId]?.resources ?? [],
              prompts: s.mcpCapabilitiesByServer[serverId]?.prompts ?? [],
              error: msg,
              discoveredAt: new Date().toISOString()
            }
          }
        }));
      }
      throw err;
    }
  },

  readMcpResource: async (serverId: string, uri: string) => {
    const state = get();
    const targetClient = resolveClientForMode(state, resolveActiveConfigMode(state));
    return targetClient.call("mcp.readResource", { serverId, uri });
  },

  getMcpPrompt: async (input: {
    serverId: string;
    name: string;
    arguments?: Record<string, string>;
  }) => {
    const state = get();
    const targetClient = resolveClientForMode(state, resolveActiveConfigMode(state));
    return targetClient.call("mcp.getPrompt", input);
  },

  applyMcpPrompt: async ({
    serverId,
    name,
    displayName,
    arguments: promptArgs,
    mode = "fill"
  }: {
    serverId: string;
    name: string;
    displayName?: string;
    arguments?: Record<string, string>;
    mode?: "fill" | "send";
  }) => {
    const state = get();
    const targetClient = resolveClientForMode(state, resolveActiveConfigMode(state));
    const res = await targetClient.call("mcp.getPrompt", {
      serverId,
      name,
      ...(promptArgs && Object.keys(promptArgs).length > 0 ? { arguments: promptArgs } : {})
    });
    const label = displayName?.trim() || res.name;
    const text = res.renderedText.trim();
    if (!text) {
      get().showToast(`提示词「${label}」内容为空`);
      return res;
    }
    set({ settingsModalOpen: false, customizeModalOpen: false });
    if (mode === "send") {
      const cur = get();
      if (
        cur.activeSessionStatus === "running" ||
        isAwaitingInterruptStatus(cur.activeSessionStatus) ||
        cur.pendingInterrupt !== null
      ) {
        cur.insertIntoComposer(text, "replace");
        cur.showToast(`当前会话忙碌，已将提示词「${label}」填入输入框`);
        return res;
      }
      const sent = await cur.sendMessage(text);
      if (sent) {
        get().showToast(`已发送提示词「${label}」`);
      } else {
        get().insertIntoComposer(text, "replace");
        get().showToast(`已将提示词「${label}」填入输入框`);
      }
      return res;
    }
    get().insertIntoComposer(text, "replace");
    get().showToast(`已将提示词「${label}」填入输入框`);
    return res;
  },

  togglePlugin: async (id: string, enabled: boolean) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const settings = isUnifiedDesktopMode(state)
      ? (targetMode === "cloud" ? state.cloudSettings : state.localSettings) ?? state.settings
      : state.settings;
    if (!settings) return;
    const nextPlugins = (settings.plugins ?? []).map((p) =>
      p.id === id ? { ...p, enabled } : p
    );
    await get().updateSettings({ plugins: nextPlugins });
  },

  upsertPlugin: async (plugin: PluginConfig) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const settings = isUnifiedDesktopMode(state)
      ? (targetMode === "cloud" ? state.cloudSettings : state.localSettings) ?? state.settings
      : state.settings;
    if (!settings) return;
    const existing = settings.plugins ?? [];
    const exists = existing.some((p) => p.id === plugin.id);
    const nextPlugins = exists
      ? existing.map((p) => (p.id === plugin.id ? plugin : p))
      : [...existing, plugin];
    await get().updateSettings({ plugins: nextPlugins });
  },

  deletePlugin: async (pluginId: string) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const settings = isUnifiedDesktopMode(state)
      ? (targetMode === "cloud" ? state.cloudSettings : state.localSettings) ?? state.settings
      : state.settings;
    if (!settings) return;
    const nextPlugins = (settings.plugins ?? []).filter((p) => p.id !== pluginId);
    await get().updateSettings({ plugins: nextPlugins });
  },

  upsertMcpServer: async (server: McpServerConfig) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const settings = isUnifiedDesktopMode(state)
      ? (targetMode === "cloud" ? state.cloudSettings : state.localSettings) ?? state.settings
      : state.settings;
    if (!settings) return;
    const existing = settings.mcpServers ?? [];
    const exists = existing.some((s) => s.id === server.id);
    const nextMcpServers = exists
      ? existing.map((s) => (s.id === server.id ? server : s))
      : [...existing, server];
    await get().updateSettings({ mcpServers: nextMcpServers });
    set((s) => {
      const nextCaps = { ...s.mcpCapabilitiesByServer };
      delete nextCaps[server.id];
      return { mcpCapabilitiesByServer: nextCaps };
    });
  },

  deleteMcpServer: async (serverId: string) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const settings = isUnifiedDesktopMode(state)
      ? (targetMode === "cloud" ? state.cloudSettings : state.localSettings) ?? state.settings
      : state.settings;
    if (!settings) return;
    const nextMcpServers = (settings.mcpServers ?? []).filter((s) => s.id !== serverId);
    await get().updateSettings({ mcpServers: nextMcpServers });
    set((s) => {
      const nextCaps = { ...s.mcpCapabilitiesByServer };
      delete nextCaps[serverId];
      return { mcpCapabilitiesByServer: nextCaps };
    });
  },

  savePreset: async (name: string) => {
    const state = get();
    const { client, presets } = state;
    const trimmedName = name.trim() || "默认工作区";
    const existing = presets.find((p) => p.name.trim() === trimmedName);
    const preset = buildPresetFromCurrentState(state, {
      id: existing?.id ?? `preset_${Date.now()}`,
      name: trimmedName,
      createdAt: existing?.createdAt ?? new Date().toISOString()
    });
    const saved = await client.call("preset.save", preset);
    set((s) => {
      const nextPresets = [saved, ...s.presets.filter((p) => p.id !== saved.id)];
      return {
        ...buildScopedAssetsPatch(s, resolveActiveConfigMode(s), { presets: nextPresets }),
        activePresetId: saved.id
      };
    });
    get().showToast(`已保存环境预设「${saved.name}」`);
    return saved;
  },

  renamePreset: async (presetId: string, name: string) => {
    const state = get();
    const { client, presets } = state;
    const target = presets.find((p) => p.id === presetId);
    if (!target) {
      throw new Error("未找到指定的环境预设。");
    }
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error("预设名称不能为空。");
    }
    if (presets.some((p) => p.id !== presetId && p.name.trim() === trimmed)) {
      throw new Error("已存在同名的环境预设。");
    }
    if (target.name === trimmed) {
      return target;
    }
    const saved = await client.call("preset.save", {
      ...target,
      name: trimmed
    });
    set((s) => {
      const nextPresets = s.presets.map((p) => (p.id === saved.id ? saved : p));
      return buildScopedAssetsPatch(s, resolveActiveConfigMode(s), { presets: nextPresets });
    });
    get().showToast(`已重命名环境预设「${saved.name}」`);
    return saved;
  },

  updatePresetFromCurrent: async (presetId: string) => {
    const state = get();
    const { client, presets } = state;
    const target = presets.find((p) => p.id === presetId);
    if (!target) {
      throw new Error("未找到指定的环境预设。");
    }
    const updated = buildPresetFromCurrentState(state, {
      id: target.id,
      name: target.name,
      createdAt: target.createdAt
    });
    const saved = await client.call("preset.save", updated);
    set((s) => {
      const nextPresets = s.presets.map((p) => (p.id === saved.id ? saved : p));
      return {
        ...buildScopedAssetsPatch(s, resolveActiveConfigMode(s), { presets: nextPresets }),
        activePresetId: saved.id
      };
    });
    get().showToast(`已更新环境预设「${saved.name}」`);
    return saved;
  },

  applyPreset: async (presetId: string, options?: { silentToast?: boolean }) => {
    const { presets } = get();
    const preset = presets.find((p) => p.id === presetId);
    if (!preset) {
      throw new Error("未找到指定的环境预设。");
    }

    try {
      const targetRoot = preset.workspaceRoots.find((r) => Boolean(r && r.trim()));
      const currentRoot = get().environment?.activeRoot ?? "";
      if (
        targetRoot &&
        currentRoot.replaceAll("\\", "/") !== targetRoot.replaceAll("\\", "/")
      ) {
        await get().mountFolder(targetRoot);
      }

      const activeSession = get().sessions.find((item) => item.id === get().activeSessionId);
      const currentMode =
        activeSession?.permissionMode ??
        get().pendingSessionPermissionMode ??
        get().settings?.permissionMode ??
        "auto";
      if (currentMode !== preset.permissionMode) {
        await get().setPermissionMode(preset.permissionMode);
      }

      await syncPresetMcpConnectors(get, set, preset);

      set((s) => ({
        activePresetId: preset.id,
        ...(s.activeSessionId === null && targetRoot
          ? { pendingSessionWorkspaceRoot: targetRoot }
          : {})
      }));
      get().showToast(`已应用环境预设「${preset.name}」`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!options?.silentToast) {
        get().showToast(`应用环境预设失败：${msg}`);
      }
      throw error;
    }
  },

  deletePreset: async (presetId: string, options?: { silentToast?: boolean }) => {
    const { client, presets } = get();
    const target = presets.find((p) => p.id === presetId);
    try {
      await client.call("preset.delete", { id: presetId });
      set((s) => {
        const nextPresets = s.presets.filter((p) => p.id !== presetId);
        return {
          ...buildScopedAssetsPatch(s, resolveActiveConfigMode(s), { presets: nextPresets }),
          activePresetId: s.activePresetId === presetId ? null : s.activePresetId
        };
      });
      get().showToast(target ? `已删除环境预设「${target.name}」` : "已删除环境预设");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!options?.silentToast) {
        get().showToast(`删除环境预设失败：${msg}`);
      }
      throw error;
    }
  },

  saveArtifactToWorkspace: async (artifact: ArtifactRecord, targetPath?: string) => {
    const { client, activeSessionId, sessions, showToast } = get();
    const activeSession = sessions.find((s) => s.id === activeSessionId);
    const pathToSave = targetPath?.trim() || resolveArtifactWorkspacePath(artifact);
    try {
      const res = await client.call(
        "workspace.writeFile",
        activeSession?.worktree
          ? { sessionId: activeSession.id, path: pathToSave, content: artifact.content }
          : { path: pathToSave, content: artifact.content }
      );
      await get().refreshWorkspaceTree();
      showToast(`已保存到工作区：${res.path}`);
      return res.path;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      showToast(`保存到工作区失败：${msg}`);
      throw error;
    }
  },

  upsertRoutine: async (routine: RoutineDefinition) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const targetClient = resolveClientForMode(state, targetMode);
    const saved = await targetClient.call("routine.upsert", routine);
    const routines = await targetClient.call("routine.list");
    set((s) => buildScopedAssetsPatch(s, targetMode, { routines }));
    return saved;
  },

  deleteRoutine: async (id: string) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    const targetClient = resolveClientForMode(state, targetMode);
    await targetClient.call("routine.delete", { id });
    const routines = await targetClient.call("routine.list");
    set((s) => buildScopedAssetsPatch(s, targetMode, { routines }));
  },

  triggerRoutine: async (id: string) => {
    const state = get();
    const targetMode = resolveActiveConfigMode(state);
    if (targetMode === "local-daemon" && needsLocalDaemonRuntimeContextRefresh(state)) {
      await get().syncLocalDaemonRuntimeContext();
    }
    const targetClient = resolveClientForMode(get(), targetMode);
    const res = await targetClient.call("routine.trigger", { id, trigger: "manual" });
    const sessions = await targetClient.call("session.list");
    const targetOrigin = targetMode === "cloud" ? "cloud" : "local";
    set((s) => ({
      ...buildSessionPoolUpdatePatch(s, targetOrigin, () =>
        sessions.filter((item) => !item.isEphemeral)
      ),
      routinesModalOpen: false
    }));
    await get().selectSession(res.sessionId, true, undefined, { origin: targetOrigin });
  }
});
