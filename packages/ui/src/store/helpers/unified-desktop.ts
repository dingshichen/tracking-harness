import {
  getEnabledModels,
  type EffectiveCatalogResponse,
  type EnvironmentInfo,
  type EnvironmentPreset,
  type HarnessSettings,
  type MemoryFileSummary,
  type RoutineDefinition,
  type SessionGroup,
  type SessionSummary,
  type SkillSummary,
  type WorkspaceTreeNode
} from "@tracking-harness/protocol";
import { canSwitchCloudExecutionMode } from "../../bridge/platform-bridge.js";
import type { HarnessRpcClient } from "../../client/harness-client.js";
import type { HarnessUiState, SessionOrigin } from "../types.js";

/**
 * 判断当前是否处于桌面端统一本机+云端合并视图模式。
 * Web 端以及未开启云端会话支持的桌面单机环境保持原有单端模式不变。
 * @author ding.shichen
 */
export function isUnifiedDesktopMode(
  state: Pick<HarnessUiState, "platformBridge" | "currentUser" | "authStatus">
): boolean {
  return Boolean(
    canSwitchCloudExecutionMode(state.platformBridge) &&
      (state.authStatus === "authenticated" || Boolean(state.currentUser))
  );
}

/**
 * 解析会话时间戳（毫秒），用于跨端统一按最近更新时间倒序排序。
 * @author ding.shichen
 */
export function resolveSessionSortTimestamp(session: Pick<SessionSummary, "updatedAt" | "createdAt">): number {
  const ts = Date.parse(session.updatedAt || session.createdAt || "");
  return Number.isFinite(ts) ? ts : 0;
}

/**
 * 按最近更新时间倒序排序会话列表。
 * @author ding.shichen
 */
export function sortSessionsChronologically(list: readonly SessionSummary[]): SessionSummary[] {
  return [...list].sort((a, b) => resolveSessionSortTimestamp(b) - resolveSessionSortTimestamp(a));
}

/**
 * 合并本机与云端会话池并构建来源映射表，统一按时间倒序排列。
 * @author ding.shichen
 */
export function mergeUnifiedSessions(
  localSessions: readonly SessionSummary[],
  cloudSessions: readonly SessionSummary[]
): {
  sessions: SessionSummary[];
  sessionOriginById: Record<string, SessionOrigin>;
} {
  const byId = new Map<string, { session: SessionSummary; origin: SessionOrigin }>();

  for (const item of localSessions) {
    if (!item || item.isEphemeral) continue;
    byId.set(item.id, { session: item, origin: "local" });
  }
  for (const item of cloudSessions) {
    if (!item || item.isEphemeral) continue;
    const existing = byId.get(item.id);
    if (
      !existing ||
      resolveSessionSortTimestamp(item) >= resolveSessionSortTimestamp(existing.session)
    ) {
      byId.set(item.id, { session: item, origin: "cloud" });
    }
  }

  const sessionOriginById: Record<string, SessionOrigin> = {};
  const merged: SessionSummary[] = [];
  for (const [id, entry] of byId.entries()) {
    sessionOriginById[id] = entry.origin;
    merged.push(entry.session);
  }

  return {
    sessions: sortSessionsChronologically(merged),
    sessionOriginById
  };
}

/**
 * 合并本机与云端自定义会话分组并构建来源映射表。
 * @author ding.shichen
 */
export function mergeUnifiedSessionGroups(
  localGroups: readonly SessionGroup[],
  cloudGroups: readonly SessionGroup[]
): {
  sessionGroups: SessionGroup[];
  sessionGroupOriginById: Record<string, SessionOrigin>;
} {
  const sessionGroupOriginById: Record<string, SessionOrigin> = {};
  const merged: SessionGroup[] = [];
  const seen = new Set<string>();

  for (const group of localGroups) {
    if (!group || seen.has(group.id)) continue;
    seen.add(group.id);
    sessionGroupOriginById[group.id] = "local";
    merged.push(group);
  }
  for (const group of cloudGroups) {
    if (!group || seen.has(group.id)) continue;
    seen.add(group.id);
    sessionGroupOriginById[group.id] = "cloud";
    merged.push(group);
  }

  return {
    sessionGroups: merged,
    sessionGroupOriginById
  };
}

/**
 * 解析指定会话归属来源（local / cloud）。
 * @author ding.shichen
 */
export function resolveSessionOrigin(
  state: Pick<
    HarnessUiState,
    | "platformBridge"
    | "currentUser"
    | "authStatus"
    | "executionMode"
    | "sessionOriginById"
    | "localSessions"
    | "cloudSessions"
  >,
  sessionId?: string | null
): SessionOrigin {
  if (!isUnifiedDesktopMode(state)) {
    return state.executionMode === "cloud" ? "cloud" : "local";
  }
  if (sessionId) {
    const mapped = state.sessionOriginById[sessionId];
    if (mapped) return mapped;
    if (state.cloudSessions.some((s) => s.id === sessionId)) return "cloud";
    if (state.localSessions.some((s) => s.id === sessionId)) return "local";
  }
  return state.executionMode === "cloud" ? "cloud" : "local";
}

/**
 * 解析指定自定义分组归属来源（local / cloud）。
 * @author ding.shichen
 */
export function resolveGroupOrigin(
  state: Pick<
    HarnessUiState,
    | "platformBridge"
    | "currentUser"
    | "authStatus"
    | "executionMode"
    | "sessionGroupOriginById"
    | "localSessionGroups"
    | "cloudSessionGroups"
  >,
  groupId?: string | null
): SessionOrigin {
  if (!isUnifiedDesktopMode(state)) {
    return state.executionMode === "cloud" ? "cloud" : "local";
  }
  if (groupId) {
    const mapped = state.sessionGroupOriginById[groupId];
    if (mapped) return mapped;
    if (state.cloudSessionGroups.some((g) => g.id === groupId)) return "cloud";
    if (state.localSessionGroups.some((g) => g.id === groupId)) return "local";
  }
  return state.executionMode === "cloud" ? "cloud" : "local";
}

/**
 * 根据来源返回对应 RPC 客户端句柄。
 * @author ding.shichen
 */
export function resolveClientForOrigin(
  state: Pick<
    HarnessUiState,
    "platformBridge" | "currentUser" | "authStatus" | "client" | "localClient" | "cloudClient"
  >,
  origin: SessionOrigin
): HarnessRpcClient {
  if (!isUnifiedDesktopMode(state)) {
    return state.client;
  }
  return origin === "cloud"
    ? (state.cloudClient ?? state.client)
    : (state.localClient ?? state.client);
}

/**
 * 根据运行模式返回对应 RPC 客户端句柄。
 * @author ding.shichen
 */
export function resolveClientForMode(
  state: Pick<
    HarnessUiState,
    "platformBridge" | "currentUser" | "authStatus" | "client" | "localClient" | "cloudClient"
  >,
  mode: "local-daemon" | "cloud"
): HarnessRpcClient {
  return resolveClientForOrigin(state, mode === "cloud" ? "cloud" : "local");
}

/**
 * 解析配置弹窗（自定义 / 例行任务 / 设置）当前应读写哪一端的配置。
 * @author ding.shichen
 */
export function resolveActiveConfigMode(
  state: Pick<
    HarnessUiState,
    | "platformBridge"
    | "currentUser"
    | "authStatus"
    | "executionMode"
    | "configTargetMode"
    | "settingsModalOpen"
    | "customizeModalOpen"
    | "routinesModalOpen"
  >,
  explicitTargetMode?: "local-daemon" | "cloud"
): "local-daemon" | "cloud" {
  if (!isUnifiedDesktopMode(state)) {
    return state.executionMode;
  }
  if (explicitTargetMode) {
    return explicitTargetMode;
  }
  if (state.settingsModalOpen || state.customizeModalOpen || state.routinesModalOpen) {
    return state.configTargetMode;
  }
  return state.executionMode;
}

/**
 * 更新指定端的会话池并在统一桌面模式下重新合并排序。
 * @author ding.shichen
 */
export function buildSessionPoolUpdatePatch(
  state: HarnessUiState,
  origin: SessionOrigin,
  updater: (list: SessionSummary[]) => SessionSummary[]
): Partial<HarnessUiState> {
  if (!isUnifiedDesktopMode(state)) {
    const nextSessions = updater(state.sessions);
    return { sessions: nextSessions };
  }
  const nextLocal =
    origin === "local"
      ? updater(state.localSessions).filter((item) => !item.isEphemeral)
      : state.localSessions;
  const nextCloud =
    origin === "cloud"
      ? updater(state.cloudSessions).filter((item) => !item.isEphemeral)
      : state.cloudSessions;
  const { sessions, sessionOriginById } = mergeUnifiedSessions(nextLocal, nextCloud);
  return {
    localSessions: nextLocal,
    cloudSessions: nextCloud,
    sessions,
    sessionOriginById
  };
}

/**
 * 更新指定端的自定义分组池并在统一桌面模式下重新合并。
 * @author ding.shichen
 */
export function buildGroupPoolUpdatePatch(
  state: HarnessUiState,
  origin: SessionOrigin,
  updater: (list: SessionGroup[]) => SessionGroup[]
): Partial<HarnessUiState> {
  if (!isUnifiedDesktopMode(state)) {
    return { sessionGroups: updater(state.sessionGroups) };
  }
  const nextLocal = origin === "local" ? updater(state.localSessionGroups) : state.localSessionGroups;
  const nextCloud = origin === "cloud" ? updater(state.cloudSessionGroups) : state.cloudSessionGroups;
  const { sessionGroups, sessionGroupOriginById } = mergeUnifiedSessionGroups(nextLocal, nextCloud);
  return {
    localSessionGroups: nextLocal,
    cloudSessionGroups: nextCloud,
    sessionGroups,
    sessionGroupOriginById
  };
}

/**
 * 按目标运行模式构造双端配置资产更新补丁；若目标端正好等于当前活跃会话端，同步更新主工作台顶层字段。
 * @author ding.shichen
 */
export function buildScopedAssetsPatch(
  state: Pick<HarnessUiState, "platformBridge" | "currentUser" | "authStatus" | "executionMode">,
  mode: "local-daemon" | "cloud",
  assets: {
    settings?: HarnessSettings | null;
    skills?: SkillSummary[];
    memories?: MemoryFileSummary[];
    routines?: RoutineDefinition[];
    presets?: EnvironmentPreset[];
    environment?: EnvironmentInfo | null;
    workspaceTree?: WorkspaceTreeNode[];
  }
): Partial<HarnessUiState> {
  const patch: Partial<HarnessUiState> = {};
  const syncTopLevel = !isUnifiedDesktopMode(state) || state.executionMode === mode;

  if (assets.settings !== undefined) {
    if (mode === "local-daemon") patch.localSettings = assets.settings;
    else patch.cloudSettings = assets.settings;
    if (syncTopLevel) patch.settings = assets.settings;
  }
  if (assets.skills !== undefined) {
    if (mode === "local-daemon") patch.localSkills = assets.skills;
    else patch.cloudSkills = assets.skills;
    if (syncTopLevel) patch.skills = assets.skills;
  }
  if (assets.memories !== undefined) {
    if (mode === "local-daemon") patch.localMemories = assets.memories;
    else patch.cloudMemories = assets.memories;
    if (syncTopLevel) patch.memories = assets.memories;
  }
  if (assets.routines !== undefined) {
    if (mode === "local-daemon") patch.localRoutines = assets.routines;
    else patch.cloudRoutines = assets.routines;
    if (syncTopLevel) patch.routines = assets.routines;
  }
  if (assets.presets !== undefined) {
    if (mode === "local-daemon") patch.localPresets = assets.presets;
    else patch.cloudPresets = assets.presets;
    if (syncTopLevel) patch.presets = assets.presets;
  }
  if (assets.environment !== undefined) {
    if (mode === "local-daemon") patch.localEnvironment = assets.environment;
    if (syncTopLevel) patch.environment = assets.environment;
  }
  if (assets.workspaceTree !== undefined) {
    if (mode === "local-daemon") patch.localWorkspaceTree = assets.workspaceTree;
    if (syncTopLevel) patch.workspaceTree = assets.workspaceTree;
  }

  return patch;
}

/**
 * 切到云端草稿环境时校验当前选中模型是否在云端可用，若不可用则回退到首个云端可用模型。
 * @author ding.shichen
 */
export function resolveCloudFallbackModel(
  cloudSettings: HarnessSettings | null,
  currentModelId: string | undefined,
  effectiveCatalog: EffectiveCatalogResponse | null
): { modelId: string; modelLabel: string; switched: boolean } | null {
  const enabledCloudModels = getEnabledModels(cloudSettings);
  if (enabledCloudModels.length > 0) {
    const matched = currentModelId
      ? enabledCloudModels.find((m) => m.id === currentModelId)
      : undefined;
    if (matched) {
      return { modelId: matched.id, modelLabel: matched.label, switched: false };
    }
    const cloudPreferred = cloudSettings?.activeModelId
      ? enabledCloudModels.find((m) => m.id === cloudSettings.activeModelId)
      : undefined;
    const fallback = cloudPreferred ?? enabledCloudModels[0]!;
    return {
      modelId: fallback.id,
      modelLabel: fallback.label,
      switched: Boolean(currentModelId && currentModelId !== fallback.id)
    };
  }
  const catalogModels = effectiveCatalog?.models ?? [];
  if (catalogModels.length > 0) {
    const matched = currentModelId
      ? catalogModels.find((m) => m.id === currentModelId)
      : undefined;
    if (matched) {
      return { modelId: matched.id, modelLabel: matched.label, switched: false };
    }
    const fallback = catalogModels[0]!;
    return {
      modelId: fallback.id,
      modelLabel: fallback.label,
      switched: Boolean(currentModelId && currentModelId !== fallback.id)
    };
  }
  return null;
}
