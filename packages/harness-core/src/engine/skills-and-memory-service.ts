import {
  parseSkillFrontmatterAllowedTools,
  type AssetScope,
  type HarnessSettings,
  type IHarnessDriver,
  type MemoryFileSummary,
  type SkillImportFileEntry,
  type SkillSummary
} from "@tracking-harness/protocol";
import type { SessionRuntimeState } from "./session-runtime-state.js";
import type { SettingsAndPolicyService } from "./settings-and-policy-service.js";

/**
 * 负责 Skills 技能与 Memory 记忆文件的发现、安全读取、在线创建/导入/编辑、启停开关及上下文刷新触发。
 *
 * @author ding.shichen
 */
export class SkillsAndMemoryService {
  private readonly driver: IHarnessDriver;
  private readonly runtimeState: SessionRuntimeState;
  private readonly settingsService: SettingsAndPolicyService;
  private onRefreshContextSnapshots?: (settings: HarnessSettings) => Promise<void>;

  constructor(deps: {
    driver: IHarnessDriver;
    runtimeState: SessionRuntimeState;
    settingsService: SettingsAndPolicyService;
  }) {
    this.driver = deps.driver;
    this.runtimeState = deps.runtimeState;
    this.settingsService = deps.settingsService;
  }

  bindHooks(hooks: {
    onRefreshContextSnapshots: (settings: HarnessSettings) => Promise<void>;
  }): void {
    this.onRefreshContextSnapshots = hooks.onRefreshContextSnapshots;
  }

  /** 取出当前工作区真正会注入代理的技能和记忆，已停用的不包含在内。 */
  async loadActiveSkillsAndMemories(
    workspaceRoot: string,
    settings: HarnessSettings
  ): Promise<{ skills: SkillSummary[]; memoryFiles: MemoryFileSummary[] }> {
    const disabledSkills = new Set(settings.disabledSkillIds ?? []);
    const disabledMemories = new Set(settings.disabledMemoryPaths ?? []);
    const [allSkills, allMemories] = await Promise.all([
      this.driver.env.listSkills(workspaceRoot),
      this.driver.env.listMemoryFiles(workspaceRoot)
    ]);
    return {
      skills: allSkills.filter((s) => s.enabled !== false && !disabledSkills.has(s.id)),
      memoryFiles: allMemories.filter((m) => m.enabled !== false && !disabledMemories.has(m.path))
    };
  }

  /**
   * 列出当前工作区可用技能，并按设置中的禁用列表标注启停状态。
   *
   * @author ding.shichen
   */
  async listSkills(workspaceRoot = this.driver.fs.getRootPath()): Promise<SkillSummary[]> {
    const [settings, discovered] = await Promise.all([
      this.settingsService.getRawSettings(),
      this.driver.env.listSkills(workspaceRoot)
    ]);
    const disabledSet = new Set(settings.disabledSkillIds ?? []);
    return discovered.map((skill) => ({
      ...skill,
      scope: skill.scope ?? "project",
      enabled: skill.enabled !== false && !disabledSet.has(skill.id)
    }));
  }

  /**
   * 安全读取指定技能的 SKILL.md 内容用于前端详情预览。
   *
   * @author ding.shichen
   */
  async readSkillFile(input: {
    id?: string;
    path?: string;
  }): Promise<{ id: string; path: string; content: string; allowedTools?: string[] }> {
    if (!this.driver.env.readSkillFile) {
      throw new Error("Reading skill files is not supported by the active driver.");
    }
    const workspaceRoot = this.driver.fs.getRootPath();
    const rawTarget = input.path?.trim() || input.id?.trim() || "";
    if (!rawTarget || rawTarget.includes("\0") || rawTarget.includes("\\")) {
      throw new Error("Invalid skill identifier or path.");
    }
    const trimmed = rawTarget.replace(/^\/+/, "");
    const withoutPrefix = trimmed.startsWith("skills/") ? trimmed.slice("skills/".length) : trimmed;
    const segments = withoutPrefix.split("/").filter(Boolean);
    if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
      throw new Error("Path traversal is not allowed in skill paths.");
    }
    const skillId = segments[0]!;
    const virtualPath =
      segments.length === 1 ? `/skills/${skillId}/SKILL.md` : `/skills/${segments.join("/")}`;
    const content = await this.driver.env.readSkillFile(workspaceRoot, virtualPath);
    if (content === null) {
      throw new Error(`Skill file not found: ${virtualPath}`);
    }
    const isSkillManifest =
      segments.length === 1 || segments[segments.length - 1] === "SKILL.md";
    const allowedTools = isSkillManifest
      ? parseSkillFrontmatterAllowedTools(content)
      : undefined;
    return {
      id: skillId,
      path: virtualPath,
      content,
      ...(allowedTools && allowedTools.length > 0 ? { allowedTools } : {})
    };
  }

  /**
   * 切换指定技能的启用/禁用状态，并立即刷新活跃会话上下文快照。
   *
   * @author ding.shichen
   */
  async toggleSkill(id: string, enabled: boolean): Promise<SkillSummary> {
    const discovered = await this.driver.env.listSkills(this.driver.fs.getRootPath());
    const target = discovered.find((item) => item.id === id);
    if (!target) {
      throw new Error(`Skill not found: ${id}`);
    }
    const settings = await this.settingsService.getRawSettings();
    const nextDisabled = new Set(settings.disabledSkillIds ?? []);
    if (enabled) {
      nextDisabled.delete(id);
    } else {
      nextDisabled.add(id);
    }
    await this.settingsService.updateSettings({ disabledSkillIds: Array.from(nextDisabled) });
    return {
      ...target,
      scope: target.scope ?? "project",
      enabled
    };
  }

  /**
   * 在指定作用域创建或编辑技能的 SKILL.md，清除 Agent 缓存并同步刷新上下文快照。
   *
   * @author ding.shichen
   */
  async writeSkill(input: {
    id: string;
    scope?: AssetScope;
    content: string;
    mode?: "create" | "edit";
  }): Promise<SkillSummary> {
    if (!this.driver.env.writeSkillFile) {
      throw new Error("当前驱动不支持创建或编辑技能。");
    }
    const saved = await this.driver.env.writeSkillFile(this.driver.fs.getRootPath(), {
      id: input.id,
      scope: input.scope ?? "project",
      content: input.content,
      mode: input.mode
    });
    const settings = await this.settingsService.getRawSettings();
    const enabled = !(settings.disabledSkillIds ?? []).includes(saved.id);
    this.runtimeState.activeAgents.clear();
    await this.onRefreshContextSnapshots?.(settings);
    return {
      ...saved,
      scope: saved.scope ?? input.scope ?? "project",
      enabled
    };
  }

  /**
   * 在指定作用域导入包含 SKILL.md 的本地技能目录，清除 Agent 缓存并同步刷新上下文快照。
   *
   * @author ding.shichen
   */
  async importSkill(input: {
    id: string;
    scope?: AssetScope;
    files: SkillImportFileEntry[];
    overwrite?: boolean;
  }): Promise<SkillSummary> {
    if (!this.driver.env.writeSkillFile) {
      throw new Error("当前驱动不支持导入技能目录。");
    }
    const saved = await this.driver.env.writeSkillFile(this.driver.fs.getRootPath(), {
      id: input.id,
      scope: input.scope ?? "project",
      files: input.files,
      overwrite: input.overwrite
    });
    const settings = await this.settingsService.getRawSettings();
    const enabled = !(settings.disabledSkillIds ?? []).includes(saved.id);
    this.runtimeState.activeAgents.clear();
    await this.onRefreshContextSnapshots?.(settings);
    return {
      ...saved,
      scope: saved.scope ?? input.scope ?? "project",
      enabled
    };
  }

  /**
   * 列出当前工作区与全局记忆文件，并按设置中的禁用列表标注启停状态。
   *
   * @author ding.shichen
   */
  async listMemoryFiles(workspaceRoot = this.driver.fs.getRootPath()): Promise<MemoryFileSummary[]> {
    const [settings, discovered] = await Promise.all([
      this.settingsService.getRawSettings(),
      this.driver.env.listMemoryFiles(workspaceRoot)
    ]);
    const disabledSet = new Set(settings.disabledMemoryPaths ?? []);
    return discovered.map((mem) => ({
      ...mem,
      scope: mem.scope ?? "project",
      enabled: mem.enabled !== false && !disabledSet.has(mem.path)
    }));
  }

  /**
   * 读取指定虚拟记忆文件的完整正文及元数据（遵循宿主路径边界校验）。
   *
   * @author ding.shichen
   */
  async readMemoryFile(memoryPath: string): Promise<{
    path: string;
    title: string;
    scope: "project" | "global";
    enabled: boolean;
    content: string;
    tokensEstimate: number;
    updatedAt?: string;
  }> {
    if (!this.driver.env.readMemoryFile) {
      throw new Error("Reading memory files is not supported by the active driver.");
    }
    const workspaceRoot = this.driver.fs.getRootPath();
    const [content, items] = await Promise.all([
      this.driver.env.readMemoryFile(workspaceRoot, memoryPath),
      this.listMemoryFiles(workspaceRoot)
    ]);
    if (content === null) {
      throw new Error(`Memory file not found or access denied: ${memoryPath}`);
    }
    const meta = items.find((item) => item.path === memoryPath);
    return {
      path: meta?.path ?? memoryPath,
      title: meta?.title ?? memoryPath,
      scope: meta?.scope ?? "project",
      enabled: meta?.enabled ?? true,
      content,
      tokensEstimate: meta?.tokensEstimate ?? (content ? Math.max(1, Math.ceil(content.length / 4)) : 0),
      updatedAt: meta?.updatedAt
    };
  }

  /**
   * 在线编辑并安全保存指定记忆文件，随后清除 Agent 缓存并同步刷新白盒上下文遥测。
   *
   * @author ding.shichen
   */
  async writeMemoryFile(memoryPath: string, content: string): Promise<MemoryFileSummary> {
    if (!this.driver.env.writeMemoryFile) {
      throw new Error("Writing memory files is not supported by the active driver.");
    }
    const saved = await this.driver.env.writeMemoryFile(
      this.driver.fs.getRootPath(),
      memoryPath,
      content
    );
    const settings = await this.settingsService.getRawSettings();
    const enabled = !(settings.disabledMemoryPaths ?? []).includes(saved.path);
    this.runtimeState.activeAgents.clear();
    await this.onRefreshContextSnapshots?.(settings);
    return {
      ...saved,
      scope: saved.scope ?? "project",
      enabled
    };
  }

  /**
   * 切换指定记忆文件的启用/禁用状态，并立即同步活跃会话上下文快照。
   *
   * @author ding.shichen
   */
  async toggleMemoryFile(memoryPath: string, enabled: boolean): Promise<MemoryFileSummary> {
    const discovered = await this.driver.env.listMemoryFiles(this.driver.fs.getRootPath());
    const target = discovered.find((item) => item.path === memoryPath);
    if (!target) {
      throw new Error(`Memory file not found: ${memoryPath}`);
    }
    const settings = await this.settingsService.getRawSettings();
    const nextDisabled = new Set(settings.disabledMemoryPaths ?? []);
    if (enabled) {
      nextDisabled.delete(memoryPath);
    } else {
      nextDisabled.add(memoryPath);
    }
    await this.settingsService.updateSettings({ disabledMemoryPaths: Array.from(nextDisabled) });
    return {
      ...target,
      scope: target.scope ?? "project",
      enabled
    };
  }

  /**
   * 安全删除指定技能并清理设置中的禁用残留，随后失效 Agent 缓存并同步上下文快照。
   *
   * @author ding.shichen
   */
  async deleteSkill(id: string, scope?: AssetScope): Promise<{ deleted: boolean }> {
    if (!this.driver.env.deleteSkill) {
      throw new Error("Deleting skills is not supported by the active driver.");
    }
    const deleted = await this.driver.env.deleteSkill(this.driver.fs.getRootPath(), id, scope);
    if (deleted) {
      const settings = await this.settingsService.getRawSettings();
      const prevDisabled = settings.disabledSkillIds ?? [];
      if (prevDisabled.includes(id)) {
        await this.settingsService.updateSettings({
          disabledSkillIds: prevDisabled.filter((item) => item !== id)
        });
      }
      this.runtimeState.activeAgents.clear();
      await this.onRefreshContextSnapshots?.(await this.settingsService.getRawSettings());
    }
    return { deleted };
  }

  /**
   * 安全删除指定白名单记忆文件并清理设置中的禁用残留，随后失效 Agent 缓存并同步上下文快照。
   *
   * @author ding.shichen
   */
  async deleteMemoryFile(memoryPath: string): Promise<{ deleted: boolean }> {
    if (!this.driver.env.deleteMemoryFile) {
      throw new Error("Deleting memory files is not supported by the active driver.");
    }
    const deleted = await this.driver.env.deleteMemoryFile(
      this.driver.fs.getRootPath(),
      memoryPath
    );
    if (deleted) {
      const settings = await this.settingsService.getRawSettings();
      const prevDisabled = settings.disabledMemoryPaths ?? [];
      if (prevDisabled.includes(memoryPath)) {
        await this.settingsService.updateSettings({
          disabledMemoryPaths: prevDisabled.filter((item) => item !== memoryPath)
        });
      }
      this.runtimeState.activeAgents.clear();
      await this.onRefreshContextSnapshots?.(await this.settingsService.getRawSettings());
    }
    return { deleted };
  }
}
