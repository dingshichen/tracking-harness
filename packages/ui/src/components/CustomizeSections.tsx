import React, { useEffect, useState } from "react";
import { Check, Eye, EyeOff, FileText, Loader2, Pencil, Plus, Save, X } from "lucide-react";
import type { AssetScope, MemoryFileSummary, SkillSummary } from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";

function estimateDraftTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

const ScopeBadge: React.FC<{ scope?: AssetScope }> = ({ scope = "project" }) => (
  <span
    className="rounded px-1.5 py-0.5 text-[10px] font-medium"
    style={
      scope === "global"
        ? {
            backgroundColor: "var(--bg-elevated)",
            color: "var(--text-secondary)",
            border: "1px dashed var(--border-strong)"
          }
        : {
            backgroundColor: "var(--bg-elevated)",
            color: "var(--text-primary)",
            border: "1px solid var(--border-strong)"
          }
    }
  >
    {scope === "global" ? "全局" : "项目"}
  </span>
);

const StatusBadge: React.FC<{ enabled: boolean }> = ({ enabled }) => (
  <span
    className="rounded px-1.5 py-0.5 text-[10px] font-medium"
    style={
      enabled
        ? { backgroundColor: "var(--accent-soft)", color: "var(--accent)" }
        : { backgroundColor: "var(--bg-elevated)", color: "var(--text-muted)" }
    }
  >
    {enabled ? "已启用" : "已关闭"}
  </span>
);

const ToggleSwitch: React.FC<{
  enabled: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onToggle: () => void;
}> = ({ enabled, disabled = false, ariaLabel, onToggle }) => (
  <button
    type="button"
    role="switch"
    aria-checked={enabled}
    aria-label={ariaLabel}
    disabled={disabled}
    onClick={onToggle}
    className="relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
    style={{
      backgroundColor: enabled ? "var(--accent)" : "var(--bg-hover)",
      border: "1px solid var(--border-strong)"
    }}
  >
    <span
      className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform ${
        enabled ? "translate-x-4" : "translate-x-0"
      }`}
    />
  </button>
);

const MEMORY_QUICK_TEMPLATES: Array<{
  path: string;
  title: string;
  scope: AssetScope;
  template: string;
}> = [
  {
    path: "/memories/AGENTS.md",
    title: "项目 AGENTS.md",
    scope: "project",
    template: "# AGENTS.md\n\n- 保持改动聚焦，并在结束前运行测试验证。\n"
  },
  {
    path: "/memories/MEMORY.md",
    title: "工作区记忆",
    scope: "project",
    template: "# 工作区记忆\n\n在此记录持久化的仓库说明与开发规范。\n"
  }
];

/**
 * Customize 弹窗内的 Skills 分组启停与 SKILL.md 只读预览面板。
 * @author ding.shichen
 */
export const CustomizeSkillsSection: React.FC<{ modalOpen: boolean }> = ({ modalOpen }) => {
  const { skills, toggleSkill, readSkillContent } = useHarnessStore();
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [expandedSkillId, setExpandedSkillId] = useState<string | null>(null);
  const [previewCache, setPreviewCache] = useState<Record<string, string>>({});
  const [previewLoadingId, setPreviewLoadingId] = useState<string | null>(null);
  const [skillError, setSkillError] = useState<string | null>(null);

  useEffect(() => {
    if (!modalOpen) {
      setExpandedSkillId(null);
      setPreviewCache({});
      setPreviewLoadingId(null);
      setSkillError(null);
    }
  }, [modalOpen]);

  const projectSkills = skills.filter((sk) => sk.scope !== "global");
  const globalSkills = skills.filter((sk) => sk.scope === "global");
  const enabledSkills = skills.filter((sk) => sk.enabled !== false);
  const activeTokens = enabledSkills.reduce((acc, sk) => acc + sk.tokensEstimate, 0);

  const handleToggleSkill = async (skill: SkillSummary) => {
    if (busyIds[skill.id]) return;
    setSkillError(null);
    setBusyIds((prev) => ({ ...prev, [skill.id]: true }));
    try {
      await toggleSkill(skill.id, skill.enabled === false);
    } catch (err) {
      setSkillError(
        `切换 Skill「${skill.name}」状态失败：${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setBusyIds((prev) => ({ ...prev, [skill.id]: false }));
    }
  };

  const handleTogglePreview = async (skill: SkillSummary) => {
    if (expandedSkillId === skill.id) {
      setExpandedSkillId(null);
      return;
    }
    setSkillError(null);
    setExpandedSkillId(skill.id);
    if (previewCache[skill.id] !== undefined) {
      return;
    }
    setPreviewLoadingId(skill.id);
    try {
      const res = await readSkillContent({ id: skill.id, path: skill.path });
      setPreviewCache((prev) => ({ ...prev, [skill.id]: res.content }));
    } catch (err) {
      setSkillError(
        `读取「${skill.name}」的 SKILL.md 失败：${
          err instanceof Error ? err.message : String(err)
        }`
      );
      setExpandedSkillId(null);
    } finally {
      setPreviewLoadingId((cur) => (cur === skill.id ? null : cur));
    }
  };

  const renderSkillGroup = (title: string, hint: string, groupItems: SkillSummary[]) => {
    if (groupItems.length === 0) return null;
    return (
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
          <span className="text-[11px] font-semibold" style={{ color: "var(--text-secondary)" }}>
            {title}（{groupItems.length}）
          </span>
          <span className="font-code text-[10px]" style={{ color: "var(--text-muted)" }}>
            {hint}
          </span>
        </div>
        <div className="space-y-1.5">
          {groupItems.map((sk) => {
            const isEnabled = sk.enabled !== false;
            const isExpanded = expandedSkillId === sk.id;
            const isLoadingPreview = previewLoadingId === sk.id;
            const isBusy = Boolean(busyIds[sk.id]);
            return (
              <div
                key={sk.id}
                data-testid={`skill-item-${sk.id}`}
                className="rounded-xl px-3 py-2.5"
                style={{
                  backgroundColor: "var(--bg-sidebar)",
                  border: "1px solid var(--border-subtle)"
                }}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className={`min-w-0 flex-1 ${isEnabled ? "" : "opacity-65"}`}>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium">{sk.name}</span>
                      <ScopeBadge scope={sk.scope} />
                      <StatusBadge enabled={isEnabled} />
                      <span
                        className="font-code text-[10px]"
                        style={{ color: "var(--text-muted)" }}
                      >
                        {sk.tokensEstimate} Token
                      </span>
                    </div>
                    <div className="mt-1 break-words text-[11px]" style={{ color: "var(--text-secondary)" }}>
                      {sk.description}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      aria-label={isExpanded ? `收起 ${sk.name} 的 SKILL.md` : `预览 ${sk.name} 的 SKILL.md`}
                      onClick={() => void handleTogglePreview(sk)}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        border: "1px solid var(--border-subtle)",
                        color: "var(--text-secondary)"
                      }}
                    >
                      {isExpanded ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                      <span>{isExpanded ? "收起" : "预览"}</span>
                    </button>
                    <ToggleSwitch
                      enabled={isEnabled}
                      disabled={isBusy}
                      ariaLabel={`${isEnabled ? "停用" : "启用"} Skill ${sk.name}`}
                      onToggle={() => void handleToggleSkill(sk)}
                    />
                  </div>
                </div>

                {isExpanded && (
                  <div
                    data-testid={`skill-preview-${sk.id}`}
                    className="mt-2.5 rounded-lg p-2.5"
                    style={{
                      backgroundColor: "var(--bg-composer)",
                      border: "1px solid var(--border-subtle)"
                    }}
                  >
                    <div
                      className="mb-1.5 flex items-center justify-between gap-2 text-[10px]"
                      style={{ color: "var(--text-muted)" }}
                    >
                      <span className="font-code truncate">{sk.path}</span>
                      <span>只读预览</span>
                    </div>
                    {isLoadingPreview ? (
                      <div className="flex items-center gap-1.5 py-2 text-[11px]" style={{ color: "var(--text-muted)" }}>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>正在加载 SKILL.md...</span>
                      </div>
                    ) : (
                      <pre
                        className="font-code slim-scroll max-h-56 overflow-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {previewCache[sk.id] ?? ""}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-semibold">已发现 Skills（{skills.length}）</div>
        {skills.length > 0 && (
          <div className="font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
            已启用 {enabledSkills.length} 个 · {activeTokens} Token
          </div>
        )}
      </div>

      {skillError && (
        <div
          role="alert"
          className="rounded-lg bg-red-500/10 px-2.5 py-1.5 text-[11px]"
          style={{ color: "var(--diff-del-fg)" }}
        >
          {skillError}
        </div>
      )}

      {skills.length === 0 ? (
        <div style={{ color: "var(--text-muted)" }}>
          请将包含 <code>SKILL.md</code> 的目录放入{" "}
          <code>.tracking-harness/skills/</code>、<code>.agents/skills/</code> 或{" "}
          <code>~/.agents/skills/</code>。
        </div>
      ) : (
        <div className="space-y-3">
          {renderSkillGroup(
            "项目级作用域",
            ".tracking-harness/skills · .agents/skills",
            projectSkills
          )}
          {renderSkillGroup(
            "全局作用域",
            "~/.tracking-harness/skills · ~/.agents/skills",
            globalSkills
          )}
        </div>
      )}
    </section>
  );
};

/**
 * Customize 弹窗内的 Memory 文件在线查看、编辑保存与按文件启停面板。
 * @author ding.shichen
 */
export const CustomizeMemorySection: React.FC<{ modalOpen: boolean }> = ({ modalOpen }) => {
  const { memories, toggleMemoryFile, readMemoryFile, writeMemoryFile } = useHarnessStore();
  const [busyPaths, setBusyPaths] = useState<Record<string, boolean>>({});
  const [activePath, setActivePath] = useState<string | null>(null);
  const [editorMode, setEditorMode] = useState<"view" | "edit">("view");
  const [loadedContent, setLoadedContent] = useState<string>("");
  const [draftContent, setDraftContent] = useState<string>("");
  const [activeTitle, setActiveTitle] = useState<string>("");
  const [loadingRead, setLoadingRead] = useState(false);
  const [savingWrite, setSavingWrite] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [saveSuccessPath, setSaveSuccessPath] = useState<string | null>(null);

  useEffect(() => {
    if (!modalOpen) {
      setActivePath(null);
      setEditorMode("view");
      setLoadedContent("");
      setDraftContent("");
      setActiveTitle("");
      setLoadingRead(false);
      setSavingWrite(false);
      setMemoryError(null);
      setSaveSuccessPath(null);
    }
  }, [modalOpen]);

  const enabledMemories = memories.filter((m) => m.enabled !== false);
  const activeTokens = enabledMemories.reduce((acc, m) => acc + m.tokensEstimate, 0);
  const missingTemplates = MEMORY_QUICK_TEMPLATES.filter(
    (tpl) => !memories.some((m) => m.path === tpl.path)
  );

  const handleToggleMemory = async (mem: MemoryFileSummary) => {
    if (busyPaths[mem.path]) return;
    setMemoryError(null);
    setSaveSuccessPath(null);
    setBusyPaths((prev) => ({ ...prev, [mem.path]: true }));
    try {
      await toggleMemoryFile(mem.path, mem.enabled === false);
    } catch (err) {
      setMemoryError(
        `切换记忆文件「${mem.title}」状态失败：${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setBusyPaths((prev) => ({ ...prev, [mem.path]: false }));
    }
  };

  const openMemoryPanel = async (mem: MemoryFileSummary, mode: "view" | "edit") => {
    if (activePath === mem.path && editorMode === mode) {
      setActivePath(null);
      return;
    }
    setMemoryError(null);
    setSaveSuccessPath(null);
    setActivePath(mem.path);
    setActiveTitle(mem.title);
    setEditorMode(mode);
    setLoadingRead(true);
    try {
      const res = await readMemoryFile(mem.path);
      setLoadedContent(res.content);
      setDraftContent(res.content);
    } catch (err) {
      setMemoryError(
        `加载「${mem.title}」失败：${err instanceof Error ? err.message : String(err)}`
      );
      setActivePath(null);
    } finally {
      setLoadingRead(false);
    }
  };

  const openTemplateCreator = (tpl: (typeof MEMORY_QUICK_TEMPLATES)[number]) => {
    setMemoryError(null);
    setSaveSuccessPath(null);
    setActivePath(tpl.path);
    setActiveTitle(tpl.title);
    setLoadedContent("");
    setDraftContent(tpl.template);
    setEditorMode("edit");
    setLoadingRead(false);
  };

  const handleSaveMemory = async () => {
    if (!activePath || savingWrite) return;
    setSavingWrite(true);
    setMemoryError(null);
    setSaveSuccessPath(null);
    try {
      await writeMemoryFile(activePath, draftContent);
      setLoadedContent(draftContent);
      setEditorMode("view");
      setSaveSuccessPath(activePath);
    } catch (err) {
      setMemoryError(
        `保存「${activeTitle || activePath}」失败：${
          err instanceof Error ? err.message : String(err)
        }`
      );
    } finally {
      setSavingWrite(false);
    }
  };

  const renderMemoryPanel = (targetPath: string, title: string) => (
    <div
      data-testid={`memory-panel-${targetPath}`}
      className="mt-2.5 rounded-lg p-2.5"
      style={{
        backgroundColor: "var(--bg-composer)",
        border: "1px solid var(--border-subtle)"
      }}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="font-code truncate text-[10px]" style={{ color: "var(--text-muted)" }}>
          {targetPath}
        </span>
        <div className="flex items-center gap-1.5">
          {editorMode === "view" && !loadingRead && (
            <button
              type="button"
              aria-label={`编辑 ${title} 内容`}
              onClick={() => {
                setDraftContent(loadedContent);
                setEditorMode("edit");
                setSaveSuccessPath(null);
              }}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: "var(--bg-elevated)",
                border: "1px solid var(--border-subtle)"
              }}
            >
              <Pencil className="h-3 w-3" />
              <span>编辑</span>
            </button>
          )}
          <button
            type="button"
            aria-label={`关闭 ${title} 面板`}
            onClick={() => setActivePath(null)}
            className="rounded-md p-1 hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-muted)" }}
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      </div>

      {loadingRead ? (
        <div className="flex items-center gap-1.5 py-2 text-[11px]" style={{ color: "var(--text-muted)" }}>
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span>正在加载记忆文件...</span>
        </div>
      ) : editorMode === "edit" ? (
        <div className="space-y-2">
          <textarea
            rows={7}
            aria-label={`${title} 记忆编辑器`}
            value={draftContent}
            disabled={savingWrite}
            onChange={(e) => setDraftContent(e.target.value)}
            className="font-code w-full rounded-lg p-2.5 text-[11px] leading-relaxed outline-none disabled:opacity-60"
            style={{
              backgroundColor: "var(--bg-elevated)",
              border: "1px solid var(--border-strong)",
              color: "var(--text-primary)"
            }}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-code text-[10px]" style={{ color: "var(--text-muted)" }}>
              {draftContent.length} 字符 · 约 {estimateDraftTokens(draftContent)} Token
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={savingWrite}
                onClick={() => {
                  if (memories.some((m) => m.path === targetPath)) {
                    setDraftContent(loadedContent);
                    setEditorMode("view");
                  } else {
                    setActivePath(null);
                  }
                }}
                className="rounded-lg px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  border: "1px solid var(--border-subtle)"
                }}
              >
                取消
              </button>
              <button
                type="button"
                disabled={savingWrite}
                onClick={() => void handleSaveMemory()}
                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium text-white disabled:opacity-60"
                style={{ backgroundColor: "var(--accent)" }}
              >
                {savingWrite ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                <span>{savingWrite ? "正在保存..." : "保存记忆"}</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <pre
          className="font-code slim-scroll max-h-56 overflow-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed"
          style={{ color: "var(--text-primary)" }}
        >
          {loadedContent || "（空文件）"}
        </pre>
      )}
    </div>
  );

  const activeTemplateCreation =
    activePath && !memories.some((m) => m.path === activePath)
      ? missingTemplates.find((t) => t.path === activePath)
      : undefined;

  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-semibold">记忆文件（{memories.length}）</div>
        <div className="flex flex-wrap items-center gap-2">
          {memories.length > 0 && (
            <span className="font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
              已启用 {enabledMemories.length} 个 · {activeTokens} Token
            </span>
          )}
          {missingTemplates.map((tpl) => (
            <button
              key={tpl.path}
              type="button"
              onClick={() => openTemplateCreator(tpl)}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: "var(--bg-sidebar)",
                border: "1px solid var(--border-subtle)",
                color: "var(--text-secondary)"
              }}
            >
              <Plus className="h-3 w-3" />
              <span>创建 {tpl.path.split("/").pop()}</span>
            </button>
          ))}
        </div>
      </div>

      {memoryError && (
        <div
          role="alert"
          className="rounded-lg bg-red-500/10 px-2.5 py-1.5 text-[11px]"
          style={{ color: "var(--diff-del-fg)" }}
        >
          {memoryError}
        </div>
      )}

      {saveSuccessPath && (
        <div
          role="status"
          className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px]"
          style={{
            backgroundColor: "rgba(34, 197, 94, 0.12)",
            border: "1px solid rgba(34, 197, 94, 0.3)",
            color: "var(--text-primary)"
          }}
        >
          <Check className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
          <span>已保存记忆文件（{saveSuccessPath}）。</span>
        </div>
      )}

      {activeTemplateCreation && renderMemoryPanel(activeTemplateCreation.path, activeTemplateCreation.title)}

      {memories.length === 0 ? (
        !activeTemplateCreation && (
          <div style={{ color: "var(--text-muted)" }}>
            在工作区根目录创建 <code>AGENTS.md</code> 即可注入持久化团队记忆。
          </div>
        )
      ) : (
        <div className="space-y-1.5">
          {memories.map((m) => {
            const isEnabled = m.enabled !== false;
            const isBusy = Boolean(busyPaths[m.path]);
            const isOpen = activePath === m.path;
            return (
              <div
                key={m.path}
                data-testid={`memory-item-${m.path}`}
                className="rounded-xl px-3 py-2.5"
                style={{
                  backgroundColor: "var(--bg-sidebar)",
                  border: "1px solid var(--border-subtle)"
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className={`min-w-0 flex-1 ${isEnabled ? "" : "opacity-65"}`}>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <FileText className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--text-muted)" }} />
                      <span className="truncate font-medium">{m.title}</span>
                      <ScopeBadge scope={m.scope} />
                      <StatusBadge enabled={isEnabled} />
                      <span
                        className="font-code text-[10px]"
                        style={{ color: "var(--text-muted)" }}
                      >
                        {m.tokensEstimate} Token
                      </span>
                    </div>
                    <div className="font-code mt-0.5 truncate text-[10px]" style={{ color: "var(--text-muted)" }}>
                      {m.path}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      aria-label={
                        isOpen && editorMode === "view" ? `收起 ${m.title}` : `查看 ${m.title}`
                      }
                      onClick={() => void openMemoryPanel(m, "view")}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        border: "1px solid var(--border-subtle)",
                        color: "var(--text-secondary)"
                      }}
                    >
                      {isOpen && editorMode === "view" ? (
                        <EyeOff className="h-3 w-3" />
                      ) : (
                        <Eye className="h-3 w-3" />
                      )}
                      <span>{isOpen && editorMode === "view" ? "收起" : "查看"}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`编辑 ${m.title}`}
                      onClick={() => void openMemoryPanel(m, "edit")}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        border: "1px solid var(--border-subtle)",
                        color: "var(--text-secondary)"
                      }}
                    >
                      <Pencil className="h-3 w-3" />
                      <span>编辑</span>
                    </button>
                    <ToggleSwitch
                      enabled={isEnabled}
                      disabled={isBusy}
                      ariaLabel={`${isEnabled ? "停用" : "启用"}记忆文件 ${m.title}`}
                      onToggle={() => void handleToggleMemory(m)}
                    />
                  </div>
                </div>

                {isOpen && renderMemoryPanel(m.path, m.title)}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
