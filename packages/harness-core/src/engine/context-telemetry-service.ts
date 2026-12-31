import {
  resolveEffectiveModelConfig,
  type ContextAssetItem,
  type ContextSnapshot,
  type HarnessSettings,
  type IHarnessDriver,
  type PermissionMode,
  type SessionSummary
} from "@tracking-harness/protocol";
import { buildContextSnapshot } from "../middleware/context-telemetry.js";
import type { McpConnectorService } from "./mcp-connector-service.js";
import {
  buildSystemPrompt,
  getActiveSystemToolDefsText,
  normalizeWorkspaceOverrideKey,
  resolveSessionGroupContext
} from "./prompt-and-turn-input.js";
import type { SessionRuntimeState } from "./session-runtime-state.js";
import type { SettingsAndPolicyService } from "./settings-and-policy-service.js";
import type { SkillsAndMemoryService } from "./skills-and-memory-service.js";

/**
 * 负责白盒上下文预算预览与会话配置变更后的 `ContextSnapshot` 增量对比刷新。
 *
 * @author ding.shichen
 */
export class ContextTelemetryService {
  private readonly driver: IHarnessDriver;
  private readonly runtimeState: SessionRuntimeState;
  private readonly settingsService: SettingsAndPolicyService;
  private readonly mcpService: McpConnectorService;
  private readonly skillsAndMemoryService: SkillsAndMemoryService;

  constructor(deps: {
    driver: IHarnessDriver;
    runtimeState: SessionRuntimeState;
    settingsService: SettingsAndPolicyService;
    mcpService: McpConnectorService;
    skillsAndMemoryService: SkillsAndMemoryService;
  }) {
    this.driver = deps.driver;
    this.runtimeState = deps.runtimeState;
    this.settingsService = deps.settingsService;
    this.mcpService = deps.mcpService;
    this.skillsAndMemoryService = deps.skillsAndMemoryService;
  }

  /**
   * 生成尚未落库或无活跃会话时的白盒上下文预算预览快照。
   *
   * @author ding.shichen
   */
  async getBaselineContextPreview(input: {
    modelId?: string;
    workspaceRoot?: string;
    groupId?: string;
    permissionMode?: PermissionMode;
  } = {}): Promise<ContextSnapshot> {
    const workspaceRoot = input.workspaceRoot || this.driver.fs.getRootPath();
    const settings = await this.settingsService.getRawSettings(workspaceRoot);
    const resolvedModel = resolveEffectiveModelConfig(settings, input.modelId || undefined);
    const [{ skills, memoryFiles }, groupCtx] = await Promise.all([
      this.skillsAndMemoryService.loadActiveSkillsAndMemories(workspaceRoot, settings),
      resolveSessionGroupContext(this.driver, input.groupId, workspaceRoot)
    ]);
    const mcpAssets = this.mcpService.resolveCachedMcpAssetsForSettings(settings);
    const managedCtx = this.settingsService.getManagedContext();

    return buildContextSnapshot(0, {
      totalTokens: resolvedModel?.contextWindowTokens ?? 1_000_000,
      autocompactThresholdRatio: settings.autocompactThresholdRatio,
      autocompactBufferRatio: settings.autocompactBufferRatio,
      systemPromptText: buildSystemPrompt(managedCtx, settings, groupCtx, {
        includeReferences: false,
        permissionMode: input.permissionMode ?? settings.permissionMode
      }),
      mcpAssets,
      skills,
      memoryFiles,
      groupName: groupCtx.group?.name,
      groupInstructionsActive: Boolean(groupCtx.instructions),
      groupReferences: groupCtx.referenceAssets,
      systemToolDefsText: getActiveSystemToolDefsText(managedCtx)
    });
  }

  /**
   * 为尚未产生消息回合的空会话生成初始白盒上下文预算快照。
   *
   * @author ding.shichen
   */
  buildBaselineContextSnapshot(session: SessionSummary): Promise<ContextSnapshot> {
    return this.getBaselineContextPreview({
      modelId: session.modelId,
      workspaceRoot: session.workspaceRoot,
      groupId: session.groupId,
      permissionMode: session.permissionMode
    });
  }

  /**
   * 当全局设置（如压缩阈值、Buffer 比例、系统提示词、技能/记忆/MCP/插件开关或模型）或分组配置变化后，
   * 根据会话已有的最新快照重算白盒上下文指标并保证遥测同步。
   *
   * @author ding.shichen
   */
  async recomputeContextSnapshot(
    session: SessionSummary,
    settings: HarnessSettings,
    previous: ContextSnapshot
  ): Promise<ContextSnapshot> {
    const effectiveSettings =
      normalizeWorkspaceOverrideKey(session.workspaceRoot) ===
      normalizeWorkspaceOverrideKey(this.driver.fs.getRootPath())
        ? settings
        : await this.settingsService.getRawSettings(session.workspaceRoot);
    const resolvedModel = resolveEffectiveModelConfig(
      effectiveSettings,
      session.modelId || undefined
    );
    const [{ skills, memoryFiles }, groupCtx] = await Promise.all([
      this.skillsAndMemoryService.loadActiveSkillsAndMemories(
        session.workspaceRoot,
        effectiveSettings
      ),
      resolveSessionGroupContext(this.driver, session.groupId, session.workspaceRoot)
    ]);
    const messagesTokens = previous.categories.find((c) => c.key === "messages")?.tokens ?? 0;
    const mcpAssets = this.mcpService.resolveCachedMcpAssetsForSettings(
      effectiveSettings,
      previous.mcpToolsList
    );
    const managedCtx = this.settingsService.getManagedContext();

    return buildContextSnapshot(messagesTokens, {
      totalTokens: resolvedModel?.contextWindowTokens ?? previous.totalTokens,
      autocompactThresholdRatio: effectiveSettings.autocompactThresholdRatio,
      autocompactBufferRatio: effectiveSettings.autocompactBufferRatio,
      systemPromptText: buildSystemPrompt(managedCtx, effectiveSettings, groupCtx, {
        includeReferences: false,
        permissionMode: session.permissionMode
      }),
      mcpAssets,
      skills,
      memoryFiles,
      groupName: groupCtx.group?.name,
      groupInstructionsActive: Boolean(groupCtx.instructions),
      groupReferences: groupCtx.referenceAssets,
      systemToolDefsText: getActiveSystemToolDefsText(managedCtx)
    });
  }

  /** 重新估算上下文；分类和素材都没变时返回原快照，避免刷出无意义事件。 */
  async recomputeContextSnapshotIfNeeded(
    session: SessionSummary,
    settings: HarnessSettings,
    previous: ContextSnapshot
  ): Promise<ContextSnapshot> {
    const next = await this.recomputeContextSnapshot(session, settings, previous);
    const assetListChanged = (a: ContextAssetItem[], b: ContextAssetItem[]) =>
      a.length !== b.length ||
      a.some((item, idx) => item.id !== b[idx]?.id || item.tokens !== b[idx]?.tokens);
    const catTokens = (snap: ContextSnapshot, key: ContextSnapshot["categories"][number]["key"]) =>
      snap.categories.find((c) => c.key === key)?.tokens ?? 0;
    const changed =
      previous.autocompactThresholdRatio !== next.autocompactThresholdRatio ||
      previous.thresholdTokens !== next.thresholdTokens ||
      previous.reservedTokens !== next.reservedTokens ||
      previous.reservedPercent !== next.reservedPercent ||
      previous.totalTokens !== next.totalTokens ||
      previous.usedTokens !== next.usedTokens ||
      catTokens(previous, "system_prompt") !== catTokens(next, "system_prompt") ||
      catTokens(previous, "memory_files") !== catTokens(next, "memory_files") ||
      assetListChanged(previous.mcpToolsList ?? [], next.mcpToolsList ?? []) ||
      assetListChanged(previous.skillsList ?? [], next.skillsList ?? []) ||
      assetListChanged(previous.memoryFilesList ?? [], next.memoryFilesList ?? []) ||
      assetListChanged(previous.groupReferencesList ?? [], next.groupReferencesList ?? []);
    return changed ? next : previous;
  }

  /** 刷新一个空闲会话的上下文快照，正在跑或还没开始的会话先不动。 */
  async refreshSingleSessionContextSnapshot(
    session: SessionSummary,
    settings: HarnessSettings
  ): Promise<void> {
    if (session.isArchived || session.status === "running" || session.lastSeq <= 0) {
      return;
    }
    let latestSnapshot: ContextSnapshot | undefined;
    if (this.driver.persistence.events.readLatestByType) {
      const latest = await this.driver.persistence.events.readLatestByType(
        session.id,
        "context.snapshot"
      );
      if (latest?.event.type === "context.snapshot") {
        latestSnapshot = latest.event.snapshot;
      }
    } else {
      const events = await this.driver.persistence.events.readAfter(session.id, 0);
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i]!.event;
        if (ev.type === "context.snapshot") {
          latestSnapshot = ev.snapshot;
          break;
        }
      }
    }
    if (!latestSnapshot) return;
    const next = await this.recomputeContextSnapshotIfNeeded(session, settings, latestSnapshot);
    if (next !== latestSnapshot) {
      await this.runtimeState.emitEvent(session.id, "telemetry", {
        type: "context.snapshot",
        snapshot: next
      });
      await this.runtimeState.flushEmits(session.id);
    }
  }

  /** 设置或分组配置变化后，刷新目标会话（默认全量会话）中仍可展示上下文的快照。 */
  async refreshSessionContextSnapshots(
    settings: HarnessSettings,
    targetSessions?: readonly SessionSummary[]
  ): Promise<void> {
    const sessions = targetSessions ?? (await this.driver.persistence.sessions.list());
    for (const session of sessions) {
      await this.refreshSingleSessionContextSnapshot(session, settings);
    }
  }
}
