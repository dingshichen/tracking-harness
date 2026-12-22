import path from "node:path";
import {
  aggregateSessionSearchHits,
  extractSearchDocsFromSessionEvents,
  formatSessionExport,
  getPermissionModeLabel,
  normalizePermissionMode,
  shouldAutoArchiveSession,
  type EnvironmentInfo,
  type GitBranchList,
  type HarnessSettings,
  type IHarnessDriver,
  type PermissionMode,
  type ReasoningEffort,
  type SearchableSessionDoc,
  type SessionDetail,
  type SessionExportFormat,
  type SessionExportResult,
  type SessionGroup,
  type SessionGroupReference,
  type SessionGroupUpdatePatch,
  type SessionSearchParams,
  type SessionSearchResponse,
  type SessionSummary,
  type SessionWorktreeInfo,
  type SessionWorktreeStatus
} from "@tracking-harness/protocol";
import { createId, nowIso } from "../utils/id.js";
import type { ContextTelemetryService } from "./context-telemetry-service.js";
import { reconstructSessionDetail } from "./event-history.js";
import {
  normalizeSessionGroupReferences,
  normalizeWorkspaceOverrideKey
} from "./prompt-and-turn-input.js";
import type { SessionControlAndInterruptManager } from "./session-control-and-interrupts.js";
import type { SessionRuntimeState } from "./session-runtime-state.js";
import type { SettingsAndPolicyService } from "./settings-and-policy-service.js";

/**
 * 管理会话全生命周期 CRUD、自动归档、FTS5/内存搜索、导出、分组管理、工作区挂载与 Git 分支/Worktree 操作。
 *
 * @author ding.shichen
 */
export class SessionAndWorkspaceService {
  private readonly driver: IHarnessDriver;
  private readonly runtimeState: SessionRuntimeState;
  private readonly settingsService: SettingsAndPolicyService;
  private readonly contextService: ContextTelemetryService;
  private readonly controlManager: SessionControlAndInterruptManager;

  constructor(deps: {
    driver: IHarnessDriver;
    runtimeState: SessionRuntimeState;
    settingsService: SettingsAndPolicyService;
    contextService: ContextTelemetryService;
    controlManager: SessionControlAndInterruptManager;
  }) {
    this.driver = deps.driver;
    this.runtimeState = deps.runtimeState;
    this.settingsService = deps.settingsService;
    this.contextService = deps.contextService;
    this.controlManager = deps.controlManager;
  }

  /** 创建会话，可同时指定工作区、权限模式、模型和独立 worktree。 */
  async createSession(input: {
    id?: string;
    title?: string;
    workspaceRoot?: string;
    permissionMode?: PermissionMode;
    modelId?: string;
    reasoningEffort?: ReasoningEffort;
    groupId?: string;
    useWorktree?: boolean;
    worktreeBranch?: string;
    isEphemeral?: boolean;
  } = {}): Promise<SessionSummary> {
    const settings = await this.settingsService.getRawSettings();
    const now = nowIso();
    const isEphemeral = Boolean(input.isEphemeral);
    const baseWorkspaceRoot = input.workspaceRoot?.trim() || this.driver.fs.getRootPath();

    if (!isEphemeral && input.groupId) {
      const group = await this.driver.persistence.sessionGroups.get(input.groupId);
      if (!group) {
        throw new Error(`Session group not found: ${input.groupId}`);
      }
    }

    if (input.permissionMode) {
      this.settingsService.assertPermissionModeAllowed(input.permissionMode);
    }

    const requestedId = input.id?.trim();
    if (
      requestedId !== undefined &&
      (!requestedId ||
        requestedId.length > 128 ||
        requestedId === "." ||
        requestedId === ".." ||
        !/^[a-zA-Z0-9._-]+$/.test(requestedId))
    ) {
      throw new Error("无效的会话标识。");
    }
    const sessionId = requestedId || createId("sess");
    let worktreeInfo: SessionWorktreeInfo | undefined;
    let resolvedWorkspaceRoot = baseWorkspaceRoot;

    if (!isEphemeral && input.useWorktree) {
      if (!this.driver.env.createGitWorktree) {
        throw new Error("当前运行驱动不支持创建独立 Git Worktree。");
      }
      worktreeInfo = await this.driver.env.createGitWorktree({
        workspaceRoot: baseWorkspaceRoot,
        sessionId,
        title: input.title?.trim(),
        branchPrefix: settings.worktreePreferences?.worktreeBranchPrefix,
        branchName: input.worktreeBranch
      });
      resolvedWorkspaceRoot = worktreeInfo.path;
    } else if (baseWorkspaceRoot && baseWorkspaceRoot !== this.driver.fs.getRootPath()) {
      await this.driver.fs.setRootPath(baseWorkspaceRoot);
      resolvedWorkspaceRoot = this.driver.fs.getRootPath();
    }

    const summary: SessionSummary = {
      id: sessionId,
      title: input.title?.trim() || (isEphemeral ? "临时对话" : "新对话"),
      status: "idle",
      permissionMode: normalizePermissionMode(input.permissionMode ?? settings.permissionMode),
      workspaceRoot: resolvedWorkspaceRoot,
      modelId: (input.modelId || settings.activeModelId) || undefined,
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
      lastSeq: 0,
      isUnread: false,
      isPinned: false,
      isArchived: false,
      ...(isEphemeral ? { isEphemeral: true } : {}),
      ...(!isEphemeral && input.groupId ? { groupId: input.groupId } : {}),
      ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
      createdAt: now,
      updatedAt: now
    };
    try {
      return await this.driver.persistence.sessions.create(summary);
    } catch (err) {
      if (worktreeInfo && this.driver.env.removeGitWorktree) {
        await this.driver.env
          .removeGitWorktree({ worktree: worktreeInfo, force: true, deleteBranch: true })
          .catch(() => {});
      }
      throw err;
    }
  }

  /**
   * 对超过无活动天数的普通历史会话自动应用归档策略，返回本次归档的会话 ID 列表。
   *
   * @author ding.shichen
   */
  async applyAutoArchivePolicy(
    explicitSettings?: HarnessSettings,
    nowMs: number = Date.now()
  ): Promise<string[]> {
    const settings = explicitSettings ?? (await this.settingsService.getRawSettings());
    const policy = settings.autoArchivePolicy;
    if (!policy?.enabled) return [];

    const allSessions = await this.driver.persistence.sessions.list();
    const archivedIds: string[] = [];
    for (const s of allSessions) {
      if (!shouldAutoArchiveSession(s, policy, nowMs)) continue;
      try {
        await this.driver.persistence.sessions.update(s.id, { isArchived: true });
        archivedIds.push(s.id);
      } catch {
        // 忽略并发删除导致的单条归档异常
      }
    }
    return archivedIds;
  }

  /**
   * 立即执行一次历史会话自动归档评估并返回归档数量与受影响会话 ID。
   *
   * @author ding.shichen
   */
  async runAutoArchive(): Promise<{ archivedCount: number; archivedSessionIds: string[] }> {
    const archivedSessionIds = await this.applyAutoArchivePolicy();
    return {
      archivedCount: archivedSessionIds.length,
      archivedSessionIds
    };
  }

  /**
   * 将指定会话完整对话记录、工具调用摘要与 Artifact 索引导出为 UTF-8 Markdown 或结构化 JSON。
   *
   * @author ding.shichen
   */
  async exportSession(input: {
    sessionId: string;
    format: SessionExportFormat;
  }): Promise<SessionExportResult> {
    const detail = await this.getSessionDetail(input.sessionId, 0);
    return formatSessionExport(detail, input.format);
  }

  /**
   * 清理当前持久化实例中遗留的全部企业合规临时会话及其事件、搜索索引与检查点历史。
   *
   * @author ding.shichen
   */
  async purgeEphemeralSessions(): Promise<number> {
    const all = await this.driver.persistence.sessions.list();
    const ephemeralSessions = all.filter((s) => s.isEphemeral);
    for (const session of ephemeralSessions) {
      const sid = session.id;
      this.runtimeState.deletedSessionIds.add(sid);
      if (
        (this.controlManager.getPendingInterrupt(sid)?.kind === "takeover" ||
          session.status === "awaiting_takeover") &&
        this.driver.browser?.isTakeoverActive?.()
      ) {
        await this.driver.browser.endTakeover?.("aborted").catch(() => {});
      }
      this.runtimeState.clearSessionCaches(sid, {
        abortIfRunning: true,
        stopBackgroundTasks: true,
        clearRoutineRunId: true,
        clearActiveTracer: true
      });
      await this.runtimeState.flushEmits(sid);
      this.runtimeState.emitQueues.delete(sid);
      await this.runtimeState.deleteCheckpointerThread(sid);
      await this.driver.persistence.sessions.delete(sid).catch(() => false);
    }
    const repoPurged = (await this.driver.persistence.sessions.purgeEphemeral?.()) ?? 0;
    return Math.max(ephemeralSessions.length, repoPurged);
  }

  /** 列出可见会话，先应用自动归档，再补上实时控制和中断状态。 */
  async listSessions(): Promise<SessionSummary[]> {
    await this.applyAutoArchivePolicy().catch(() => []);
    const list = await this.driver.persistence.sessions.list();
    const visible = list.filter((s) => !s.isEphemeral);
    return Promise.all(visible.map((s) => this.controlManager.enrichSessionSummary(s)));
  }

  /**
   * 全文检索当前工作区/持久化实例内的历史会话标题、消息正文、工具输出与 Artifact 内容。
   * 优先走驱动层 SQLite FTS5 原生检索，未实现的内存驱动自动回退至事件流检索。
   *
   * @author ding.shichen
   */
  async searchSessions(params: SessionSearchParams): Promise<SessionSearchResponse> {
    if (this.driver.persistence.searchSessions) {
      return this.driver.persistence.searchSessions(params);
    }

    const sessions = (await this.driver.persistence.sessions.list()).filter(
      (s) => !s.isEphemeral
    );
    const docs: SearchableSessionDoc[] = [];
    for (const session of sessions) {
      if (params.includeArchived === false && session.isArchived) continue;
      if (params.groupId !== undefined && session.groupId !== params.groupId) continue;
      if (params.workspaceRoot && session.workspaceRoot !== params.workspaceRoot) continue;
      const events = await this.driver.persistence.events.readAfter(session.id, 0);
      for (const rec of extractSearchDocsFromSessionEvents(session, events)) {
        docs.push({ ...rec, session });
      }
    }
    return aggregateSessionSearchHits(docs, params);
  }

  /**
   * 更新会话标题、未读、置顶、归档或所属分组等元数据，保持时间轴 updatedAt 稳定。
   *
   * @author ding.shichen
   */
  async updateSession(input: {
    sessionId: string;
    title?: string;
    isUnread?: boolean;
    isPinned?: boolean;
    isArchived?: boolean;
    groupId?: string | null;
  }): Promise<SessionSummary> {
    const session = await this.driver.persistence.sessions.get(input.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }
    if (
      session.isEphemeral &&
      (input.isPinned === true ||
        input.isArchived === true ||
        (typeof input.groupId === "string" && input.groupId.length > 0))
    ) {
      throw new Error("临时会话不支持置顶、归档或移动到分组。");
    }
    let nextTitle: string | undefined;
    if (input.title !== undefined) {
      const trimmed = input.title.trim();
      if (!trimmed) {
        throw new Error("Session title cannot be empty");
      }
      nextTitle = trimmed;
    }
    if (typeof input.groupId === "string" && input.groupId.length > 0) {
      const group = await this.driver.persistence.sessionGroups.get(input.groupId);
      if (!group) {
        throw new Error(`Session group not found: ${input.groupId}`);
      }
    }
    const unarchiving = Boolean(session.isArchived) && input.isArchived === false;
    const groupChanged =
      !session.isEphemeral &&
      input.groupId !== undefined &&
      (input.groupId || undefined) !== session.groupId;
    const updated = await this.driver.persistence.sessions.update(input.sessionId, {
      ...(nextTitle !== undefined ? { title: nextTitle } : {}),
      ...(input.isUnread !== undefined ? { isUnread: input.isUnread } : {}),
      ...(input.isPinned !== undefined ? { isPinned: input.isPinned } : {}),
      ...(input.isArchived !== undefined ? { isArchived: input.isArchived } : {}),
      ...(!session.isEphemeral && input.groupId !== undefined ? { groupId: input.groupId } : {}),
      ...(unarchiving ? { updatedAt: nowIso() } : {})
    });
    if (groupChanged) {
      this.runtimeState.activeAgents.delete(input.sessionId);
      if (updated.lastSeq > 0) {
        await this.contextService.refreshSingleSessionContextSnapshot(
          updated,
          await this.settingsService.getRawSettings()
        );
      }
    }
    return updated;
  }

  /**
   * 检查指定会话绑定的独立 Git Worktree 实时状态与未提交/未合并情况。
   *
   * @author ding.shichen
   */
  async getSessionWorktreeStatus(sessionId: string): Promise<SessionWorktreeStatus> {
    const session = await this.driver.persistence.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (!session.worktree) {
      return {
        hasWorktree: false,
        existsOnDisk: false,
        dirty: false,
        dirtyCount: 0,
        unmergedCommits: 0
      };
    }
    if (!this.driver.env.inspectGitWorktree) {
      return {
        hasWorktree: true,
        existsOnDisk: false,
        path: session.worktree.path,
        branch: session.worktree.branch,
        repoRoot: session.worktree.repoRoot,
        baseBranch: session.worktree.baseBranch,
        dirty: false,
        dirtyCount: 0,
        unmergedCommits: 0
      };
    }
    return this.driver.env.inspectGitWorktree(session.worktree);
  }

  /**
   * 安全清理会话绑定的独立 Git Worktree，并将该会话还原绑定至主仓库根目录。
   *
   * @author ding.shichen
   */
  async cleanupSessionWorktree(input: {
    sessionId: string;
    force?: boolean;
    deleteBranch?: boolean;
  }): Promise<{ removed: boolean; branchDeleted: boolean; session: SessionSummary }> {
    const session = await this.driver.persistence.sessions.get(input.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }
    if (this.runtimeState.isSessionBusy(input.sessionId) || session.status === "running") {
      throw new Error("当前会话正在运行中，请等待完成或先停止后再清理 Git Worktree。");
    }
    if (!session.worktree) {
      return { removed: false, branchDeleted: false, session };
    }
    if (!this.driver.env.removeGitWorktree) {
      throw new Error("当前运行驱动不支持清理 Git Worktree。");
    }

    const worktree = session.worktree;
    const removeRes = await this.driver.env.removeGitWorktree({
      worktree,
      force: Boolean(input.force),
      deleteBranch: Boolean(input.deleteBranch)
    });

    this.runtimeState.activeAgents.delete(input.sessionId);
    this.runtimeState.sessionReadTrackers.delete(input.sessionId);
    const updated = await this.driver.persistence.sessions.update(input.sessionId, {
      workspaceRoot: worktree.repoRoot,
      worktree: null,
      updatedAt: nowIso()
    });
    return {
      removed: removeRes.removed,
      branchDeleted: removeRes.branchDeleted,
      session: updated
    };
  }

  /**
   * 中止并彻底删除会话及其关联事件和检查点状态，可选安全清理关联 Git Worktree。
   *
   * @author ding.shichen
   */
  async deleteSession(
    sessionId: string,
    options: {
      removeWorktree?: boolean;
      forceRemoveWorktree?: boolean;
      deleteWorktreeBranch?: boolean;
    } = {}
  ): Promise<{
    deleted: boolean;
    wasEphemeral?: boolean;
    worktreeRemoved?: boolean;
    worktreeError?: string;
  }> {
    const existing = await this.driver.persistence.sessions.get(sessionId);
    const wasEphemeral = Boolean(existing?.isEphemeral);
    const shouldRemoveWorktree = Boolean(
      options.removeWorktree && existing?.worktree && this.driver.env.removeGitWorktree
    );

    if (
      shouldRemoveWorktree &&
      existing?.worktree &&
      !options.forceRemoveWorktree &&
      this.driver.env.inspectGitWorktree
    ) {
      const status = await this.driver.env.inspectGitWorktree(existing.worktree);
      if (status.existsOnDisk && status.dirty) {
        throw new Error(
          `Worktree 存在 ${status.dirtyCount} 项未提交变更，请先提交、合并或勾选强制清理后再移除。`
        );
      }
    }

    this.runtimeState.deletedSessionIds.add(sessionId);
    if (
      (this.controlManager.getPendingInterrupt(sessionId)?.kind === "takeover" ||
        existing?.status === "awaiting_takeover") &&
      this.driver.browser?.isTakeoverActive?.()
    ) {
      await this.driver.browser.endTakeover?.("aborted").catch(() => {});
    }
    this.runtimeState.clearSessionCaches(sessionId, {
      abortIfRunning: true,
      stopBackgroundTasks: true,
      clearRoutineRunId: true,
      clearActiveTracer: true
    });
    await this.runtimeState.flushEmits(sessionId);
    this.runtimeState.emitQueues.delete(sessionId);

    let worktreeRemoved: boolean | undefined;
    if (shouldRemoveWorktree && existing?.worktree && this.driver.env.removeGitWorktree) {
      try {
        const res = await this.driver.env.removeGitWorktree({
          worktree: existing.worktree,
          force: Boolean(options.forceRemoveWorktree),
          deleteBranch: Boolean(options.deleteWorktreeBranch)
        });
        worktreeRemoved = res.removed;
      } catch (err) {
        this.runtimeState.deletedSessionIds.delete(sessionId);
        throw err;
      }
    }

    await this.runtimeState.deleteCheckpointerThread(sessionId);
    this.runtimeState.sessionMemoryPlanFiles?.delete(sessionId);
    await this.driver.env.deleteSessionPlans?.(sessionId).catch(() => {});
    const deleted = await this.driver.persistence.sessions.delete(sessionId);
    return {
      deleted,
      ...(wasEphemeral ? { wasEphemeral: true } : {}),
      ...(worktreeRemoved !== undefined ? { worktreeRemoved } : {})
    };
  }

  /** 返回全部会话分组，顺序沿用持久化里的排序。 */
  async listSessionGroups(): Promise<SessionGroup[]> {
    return this.driver.persistence.sessionGroups.list();
  }

  /** 新建分组，可带项目说明和参考资料；只给名字时也能创建。 */
  async createSessionGroup(
    input:
      | string
      | {
          name: string;
          description?: string;
          systemInstructions?: string;
          references?: SessionGroupReference[];
        }
  ): Promise<SessionGroup> {
    const rawName = typeof input === "string" ? input : input.name;
    const trimmed = rawName.trim();
    if (!trimmed) {
      throw new Error("Session group name cannot be empty");
    }
    const existing = await this.driver.persistence.sessionGroups.list();
    const now = nowIso();
    const description =
      typeof input === "string" ? undefined : input.description?.trim() || undefined;
    const systemInstructions =
      typeof input === "string" ? undefined : input.systemInstructions?.trim() || undefined;
    const references =
      typeof input === "string" ? undefined : normalizeSessionGroupReferences(input.references);
    const group: SessionGroup = {
      id: createId("grp"),
      name: trimmed,
      ...(description ? { description } : {}),
      ...(systemInstructions ? { systemInstructions } : {}),
      ...(references && references.length > 0 ? { references } : {}),
      sortOrder: existing.length,
      createdAt: now,
      updatedAt: now
    };
    return this.driver.persistence.sessionGroups.create(group);
  }

  /** 重命名分组，并让已装配的代理下次按新名称重建。 */
  async renameSessionGroup(groupId: string, name: string): Promise<SessionGroup> {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error("Session group name cannot be empty");
    }
    const updated = await this.driver.persistence.sessionGroups.rename(groupId, trimmed);
    this.runtimeState.activeAgents.clear();
    return updated;
  }

  /**
   * 更新分组级轻量 Project 配置（名称、简介、专属指令与关联参考资料），并同步刷新受影响会话的上下文快照。
   *
   * @author ding.shichen
   */
  async updateSessionGroup(input: {
    groupId: string;
    name?: string;
    description?: string;
    systemInstructions?: string;
    references?: SessionGroupReference[];
  }): Promise<SessionGroup> {
    const patch: SessionGroupUpdatePatch = {
      updatedAt: nowIso()
    };
    if (input.name !== undefined) {
      const trimmed = input.name.trim();
      if (!trimmed) {
        throw new Error("Session group name cannot be empty");
      }
      patch.name = trimmed;
    }
    if (input.description !== undefined) {
      patch.description = input.description.trim();
    }
    if (input.systemInstructions !== undefined) {
      patch.systemInstructions = input.systemInstructions.trim();
    }
    if (input.references !== undefined) {
      patch.references = normalizeSessionGroupReferences(input.references);
    }
    const updated = await this.driver.persistence.sessionGroups.update(input.groupId, patch);
    this.runtimeState.activeAgents.clear();
    await this.contextService.refreshSessionContextSnapshots(
      await this.settingsService.getRawSettings()
    );
    return updated;
  }

  /** 删除分组，并刷新仍引用它的会话上下文。 */
  async deleteSessionGroup(groupId: string): Promise<{ deleted: boolean }> {
    const deleted = await this.driver.persistence.sessionGroups.delete(groupId);
    if (deleted) {
      this.runtimeState.activeAgents.clear();
      await this.contextService.refreshSessionContextSnapshots(
        await this.settingsService.getRawSettings()
      );
    }
    return { deleted };
  }

  /** 组装会话详情；`afterSeq` 大于 0 时只返回增量事件，不重算整段上下文。 */
  async getSessionDetail(sessionId: string, afterSeq = 0): Promise<SessionDetail> {
    const rawSession = await this.driver.persistence.sessions.get(sessionId);
    if (!rawSession) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const events = await this.driver.persistence.events.readAfter(sessionId, afterSeq);
    const allEvents =
      afterSeq > 0 ? await this.driver.persistence.events.readAfter(sessionId, 0) : events;
    const session = await this.controlManager.enrichSessionSummary(rawSession, allEvents);
    const environment = await this.driver.env.getEnvironmentInfo(session.workspaceRoot);
    const detail = reconstructSessionDetail(session, events, environment);
    if (afterSeq === 0) {
      if (!detail.context) {
        detail.context = await this.contextService.buildBaselineContextSnapshot(session);
      } else {
        const settings = await this.settingsService.getRawSettings();
        detail.context = await this.contextService.recomputeContextSnapshotIfNeeded(
          session,
          settings,
          detail.context
        );
      }
    }
    return detail;
  }

  /** 切换会话的权限模式、模型或推理强度，并立刻丢掉旧的代理实例。 */
  async updateSessionMode(input: {
    sessionId: string;
    permissionMode?: PermissionMode;
    modelId?: string;
    reasoningEffort?: ReasoningEffort | null;
  }): Promise<SessionSummary> {
    const normalizedMode =
      input.permissionMode !== undefined ? normalizePermissionMode(input.permissionMode) : undefined;
    if (normalizedMode) {
      this.settingsService.assertPermissionModeAllowed(normalizedMode);
    }
    const session = await this.driver.persistence.sessions.get(input.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }
    const previousMode = normalizePermissionMode(session.permissionMode);
    const nextMode = normalizedMode ?? previousMode;
    this.runtimeState.activeAgents.delete(input.sessionId);
    this.runtimeState.sessionLivePermissionModes.set(input.sessionId, nextMode);
    const updated = await this.driver.persistence.sessions.update(input.sessionId, {
      permissionMode: nextMode,
      modelId: input.modelId ?? session.modelId,
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
      updatedAt: nowIso()
    });
    if (nextMode !== previousMode) {
      await this.runtimeState.emitEvent(input.sessionId, "mode", {
        type: "session.permission_mode_changed",
        permissionMode: nextMode,
        previousPermissionMode: previousMode,
        reason: `执行模式已切换为「${getPermissionModeLabel(nextMode)}」`
      });
    }
    return updated;
  }

  /** 把工作区根目录切到新路径；指定会话时同步更新它的环境和 worktree 关联。 */
  async mountWorkspace(sessionId: string | undefined, rootPath: string): Promise<EnvironmentInfo> {
    const prevRoot = this.driver.fs.getRootPath();
    await this.driver.fs.setRootPath(rootPath);
    const resolvedRoot = this.driver.fs.getRootPath();
    if (sessionId) {
      const existing = await this.driver.persistence.sessions.get(sessionId);
      if (existing) {
        const normalizedResolved = path.resolve(resolvedRoot);
        const normalizedWorktree = existing.worktree?.path
          ? path.resolve(existing.worktree.path)
          : "";
        const keepWorktree = Boolean(
          normalizedWorktree &&
            (process.platform === "win32"
              ? normalizedWorktree.toLowerCase() === normalizedResolved.toLowerCase()
              : normalizedWorktree === normalizedResolved)
        );
        await this.driver.persistence.sessions.update(sessionId, {
          workspaceRoot: resolvedRoot,
          ...(existing.worktree && !keepWorktree ? { worktree: null } : {}),
          updatedAt: nowIso()
        });
      }
      this.runtimeState.activeAgents.delete(sessionId);
      this.runtimeState.sessionReadTrackers.delete(sessionId);
    }
    if (
      !sessionId ||
      normalizeWorkspaceOverrideKey(prevRoot) !== normalizeWorkspaceOverrideKey(resolvedRoot)
    ) {
      // 仅失效非运行中的 Agent 缓存，绝不清空其他并行运行中会话的读追踪状态
      for (const sid of Array.from(this.runtimeState.activeAgents.keys())) {
        if (
          sid === sessionId ||
          (!this.runtimeState.activeAbortControllers.has(sid) &&
            !this.runtimeState.startingRuns.has(sid))
        ) {
          this.runtimeState.activeAgents.delete(sid);
        }
      }
    }
    return this.driver.env.getEnvironmentInfo(resolvedRoot);
  }

  /**
   * 列出当前工作区或指定会话目录的 Git 本地分支列表。
   *
   * @author ding.shichen
   */
  async listGitBranches(sessionId?: string): Promise<GitBranchList> {
    const session = sessionId ? await this.driver.persistence.sessions.get(sessionId) : undefined;
    const targetRoot = session ? session.workspaceRoot : this.driver.fs.getRootPath();
    if (this.driver.env.listGitBranches) {
      return this.driver.env.listGitBranches(targetRoot);
    }
    const env = await this.driver.env.getEnvironmentInfo(targetRoot);
    const isGitRepo = Boolean(env.isGitRepo || env.gitBranch);
    return {
      isGitRepo,
      ...(env.gitBranch ? { currentBranch: env.gitBranch } : {}),
      branches: env.gitBranch ? [{ name: env.gitBranch, current: true }] : []
    };
  }

  /**
   * 在当前工作区或指定会话目录切换 Git 本地分支，并失效对应的 Agent 缓存。
   *
   * @author ding.shichen
   */
  async checkoutGitBranch(
    sessionId: string | undefined,
    branch: string
  ): Promise<EnvironmentInfo> {
    let targetRoot = this.driver.fs.getRootPath();
    if (sessionId) {
      const session = await this.driver.persistence.sessions.get(sessionId);
      if (!session) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      if (this.runtimeState.isSessionBusy(sessionId) || session.status === "running") {
        throw new Error("当前会话正在运行，请等待完成或先停止后再切换分支。");
      }
      targetRoot = session.workspaceRoot;
    }

    if (!this.driver.env.checkoutGitBranch) {
      throw new Error("当前运行驱动不支持切换 Git 分支。");
    }

    const env = await this.driver.env.checkoutGitBranch(targetRoot, branch);
    if (sessionId) {
      this.runtimeState.activeAgents.delete(sessionId);
      this.runtimeState.sessionReadTrackers.delete(sessionId);
    } else {
      this.runtimeState.sessionReadTrackers.clear();
    }
    return env;
  }
}
