import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Folder,
  FolderOpen,
  Pencil,
  Plus,
  Star,
  Trash2,
  X
} from "lucide-react";
import {
  getProjectPrimaryDirectory,
  type Project
} from "@tracking-harness/protocol";
import { Badge, Button, Card, Input } from "../primitives/index.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { CreateProjectDialog } from "./CreateProjectDialog.js";

export interface ProjectSettingsSectionProps {
  modalOpen: boolean;
  highlightedAnchor?: string | null;
}

/**
 * 个人设置中的「项目管理」面板：支持新建、重命名、删除项目，以及管理项目关联的多工作目录与主目录。
 * @author ding.shichen
 */
export const ProjectSettingsSection: React.FC<ProjectSettingsSectionProps> = ({
  modalOpen,
  highlightedAnchor = null
}) => {
  const {
    projects,
    projectsLoading,
    localSessions,
    sessions,
    platformBridge,
    settingsFocusProjectId,
    clearSettingsFocusProjectId,
    refreshProjects,
    createProject,
    renameProject,
    deleteProject,
    addProjectDirectory,
    removeProjectDirectory,
    setProjectPrimaryDirectory,
    showToast
  } = useHarnessStore();

  const [expandedProjectIds, setExpandedProjectIds] = useState<Record<string, boolean>>({});
  const [focusedProjectHighlightId, setFocusedProjectHighlightId] = useState<string | null>(null);
  const [editingNameProjectId, setEditingNameProjectId] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [manualPathByProject, setManualPathByProject] = useState<Record<string, string>>({});
  const [busyProjectId, setBusyProjectId] = useState<string | null>(null);
  const [confirmDeleteProject, setConfirmDeleteProject] = useState<Project | null>(null);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    if (!modalOpen) return;
    void refreshProjects();
  }, [modalOpen, refreshProjects]);

  useEffect(() => {
    if (!modalOpen || !settingsFocusProjectId) return;
    const targetId = settingsFocusProjectId;
    setExpandedProjectIds((prev) => ({ ...prev, [targetId]: true }));
    setFocusedProjectHighlightId(targetId);
    clearSettingsFocusProjectId();
    queueMicrotask(() => {
      cardRefs.current[targetId]?.scrollIntoView?.({ block: "nearest" });
    });
    const timer = window.setTimeout(() => {
      setFocusedProjectHighlightId((cur) => (cur === targetId ? null : cur));
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [modalOpen, settingsFocusProjectId, clearSettingsFocusProjectId, projects.length]);

  const sessionCountByProjectId = useMemo(() => {
    const counts = new Map<string, number>();
    const source = localSessions.length > 0 ? localSessions : sessions;
    for (const s of source) {
      if (s.isEphemeral || !s.projectId) continue;
      counts.set(s.projectId, (counts.get(s.projectId) ?? 0) + 1);
    }
    return counts;
  }, [localSessions, sessions]);

  const toggleExpand = (projectId: string) => {
    setExpandedProjectIds((prev) => ({ ...prev, [projectId]: !prev[projectId] }));
  };

  const startRename = (project: Project) => {
    setEditingNameProjectId(project.id);
    setNameDraft(project.name);
    setErrorBanner(null);
  };

  const commitRename = async (project: Project) => {
    const trimmed = nameDraft.trim();
    if (!trimmed) {
      setErrorBanner("项目名称不能为空。");
      return;
    }
    if (trimmed === project.name) {
      setEditingNameProjectId(null);
      return;
    }
    setBusyProjectId(project.id);
    setErrorBanner(null);
    try {
      await renameProject(project.id, trimmed);
      setEditingNameProjectId(null);
      showToast(`项目已重命名为「${trimmed}」`);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyProjectId(null);
    }
  };

  const handleAddDirectoryPath = async (projectId: string, rawPath: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    setBusyProjectId(projectId);
    setErrorBanner(null);
    try {
      await addProjectDirectory(projectId, trimmed);
      setManualPathByProject((prev) => ({ ...prev, [projectId]: "" }));
      showToast("已添加关联工作目录");
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyProjectId(null);
    }
  };

  const handlePickDirectory = async (projectId: string) => {
    if (!platformBridge?.pickFolder) return;
    try {
      const picked = await platformBridge.pickFolder();
      if (picked) {
        await handleAddDirectoryPath(projectId, picked);
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveDirectory = async (projectId: string, directoryId: string) => {
    setBusyProjectId(projectId);
    setErrorBanner(null);
    try {
      await removeProjectDirectory(projectId, { directoryId });
      showToast("已移除关联工作目录");
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyProjectId(null);
    }
  };

  const handleSetPrimaryDirectory = async (projectId: string, directoryId: string) => {
    setBusyProjectId(projectId);
    setErrorBanner(null);
    try {
      await setProjectPrimaryDirectory(projectId, { directoryId });
      showToast("已更新项目主目录");
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyProjectId(null);
    }
  };

  const handleConfirmDeleteProject = async () => {
    if (!confirmDeleteProject) return;
    const target = confirmDeleteProject;
    setBusyProjectId(target.id);
    setErrorBanner(null);
    try {
      const res = await deleteProject(target.id);
      setConfirmDeleteProject(null);
      if (res.detachedSessionCount > 0) {
        showToast(
          `已删除项目「${target.name}」，${res.detachedSessionCount} 条历史会话已转为无项目`
        );
      } else {
        showToast(`已删除项目「${target.name}」`);
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyProjectId(null);
    }
  };

  return (
    <section
      data-setting-anchor="projects-manager"
      data-testid="settings-projects-section"
      className={`space-y-4 ${
        highlightedAnchor === "projects-manager" ? "rounded-xl ring-2 ring-accent/50 p-1" : ""
      }`}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="text-xs text-fg-secondary">
          共 {projects.length} 个项目
        </div>
        <Button
          type="button"
          variant="primary"
          size="xs"
          data-testid="settings-create-project-btn"
          onClick={() => setCreateDialogOpen(true)}
        >
          <Plus className="h-3.5 w-3.5" />
          <span>新建项目</span>
        </Button>
      </div>

      {errorBanner && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
          <span>{errorBanner}</span>
          <button
            type="button"
            aria-label="关闭错误提示"
            onClick={() => setErrorBanner(null)}
            className="rounded p-0.5 hover:bg-hover"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {projectsLoading && projects.length === 0 ? (
        <div className="rounded-xl border border-subtle bg-sidebar px-4 py-8 text-center text-xs text-fg-muted">
          正在加载项目列表...
        </div>
      ) : projects.length === 0 ? (
        <div className="rounded-xl border border-dashed border-subtle bg-sidebar px-4 py-8 text-center">
          <div className="text-xs font-medium text-fg">暂无项目</div>
          <div className="mt-1 text-[11px] text-fg-muted">
            创建项目以关联一个或多个本地工作目录
          </div>
          <div className="mt-3">
            <Button
              type="button"
              variant="secondary"
              size="xs"
              onClick={() => setCreateDialogOpen(true)}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新建项目</span>
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-2.5">
          {projects.map((project) => {
            const expanded = Boolean(expandedProjectIds[project.id]);
            const isEditingName = editingNameProjectId === project.id;
            const isBusy = busyProjectId === project.id;
            const isHighlighted = focusedProjectHighlightId === project.id;
            const primaryDir = getProjectPrimaryDirectory(project);
            const sessionCount = sessionCountByProjectId.get(project.id) ?? 0;
            const manualPath = manualPathByProject[project.id] ?? "";

            return (
              <div
                key={project.id}
                ref={(el) => {
                  cardRefs.current[project.id] = el;
                }}
                data-testid={`settings-project-card-${project.id}`}
                className={isHighlighted ? "rounded-xl ring-2 ring-accent/60 transition" : undefined}
              >
                <Card padding="none" className="overflow-hidden">
                  <div
                    role="button"
                    tabIndex={0}
                    aria-expanded={expanded}
                    onClick={() => {
                      if (!isEditingName) toggleExpand(project.id);
                    }}
                    onKeyDown={(e) => {
                      if (isEditingName) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        toggleExpand(project.id);
                      }
                    }}
                    className="flex cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 transition hover:bg-hover/60"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <ChevronDown
                        className={`h-3.5 w-3.5 shrink-0 text-fg-muted transition-transform ${
                          expanded ? "" : "-rotate-90"
                        }`}
                      />
                      <Folder className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                      {isEditingName ? (
                        <div
                          className="flex min-w-0 flex-1 items-center gap-1.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <Input
                            value={nameDraft}
                            data-testid={`settings-project-rename-input-${project.id}`}
                            aria-label="编辑项目名称"
                            autoFocus
                            disabled={isBusy}
                            onChange={(e) => setNameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                                e.preventDefault();
                                void commitRename(project);
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                setEditingNameProjectId(null);
                              }
                            }}
                            className="h-7 text-xs"
                          />
                          <Button
                            type="button"
                            variant="primary"
                            size="xs"
                            disabled={isBusy || !nameDraft.trim()}
                            data-testid={`settings-project-rename-save-${project.id}`}
                            onClick={() => void commitRename(project)}
                          >
                            <Check className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            disabled={isBusy}
                            onClick={() => setEditingNameProjectId(null)}
                          >
                            <X className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      ) : (
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-semibold text-fg">
                            {project.name}
                          </div>
                          {!expanded && primaryDir && (
                            <div
                              className="font-code truncate text-[11px] text-fg-muted"
                              title={primaryDir.path}
                            >
                              {primaryDir.path}
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    <div
                      className="flex shrink-0 items-center gap-1.5 whitespace-nowrap"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Badge tone="neutral" size="xs">
                        {project.directories.length > 0
                          ? `${project.directories.length} 个目录`
                          : "无目录"}
                      </Badge>
                      {sessionCount > 0 && (
                        <Badge tone="neutral" size="xs">
                          {sessionCount} 条会话
                        </Badge>
                      )}
                      {!isEditingName && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          aria-label={`重命名项目 ${project.name}`}
                          title="重命名"
                          disabled={isBusy}
                          data-testid={`settings-project-rename-btn-${project.id}`}
                          onClick={() => startRename(project)}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        aria-label={`删除项目 ${project.name}`}
                        title="删除项目"
                        disabled={isBusy}
                        data-testid={`settings-project-delete-btn-${project.id}`}
                        onClick={() => setConfirmDeleteProject(project)}
                        className="text-fg-muted hover:text-danger"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>

                  {expanded && (
                    <div className="space-y-3 border-t border-subtle bg-sidebar/50 px-3.5 py-3">
                      <div className="space-y-1.5">
                        <div className="text-[11px] font-medium text-fg-secondary">
                          关联工作目录
                        </div>
                        {project.directories.length === 0 ? (
                          <div className="rounded-lg border border-dashed border-subtle px-3 py-2 text-[11px] text-fg-muted">
                            暂未关联工作目录（会话将在隔离临时空间中运行）
                          </div>
                        ) : (
                          <div className="space-y-1">
                            {project.directories.map((dir) => {
                              const isPrimary = primaryDir?.id === dir.id;
                              return (
                                <div
                                  key={dir.id}
                                  data-testid={`settings-project-dir-row-${dir.id}`}
                                  className="flex items-center justify-between gap-2 rounded-lg border border-subtle bg-elevated px-2.5 py-1.5"
                                >
                                  <div className="flex min-w-0 flex-1 items-center gap-2">
                                    <Folder
                                      className="h-3.5 w-3.5 shrink-0 text-fg-secondary"
                                      aria-hidden="true"
                                    />
                                    <span
                                      className="font-code min-w-0 truncate text-[11.5px] text-fg"
                                      title={dir.path}
                                    >
                                      {dir.path}
                                    </span>
                                    {isPrimary && (
                                      <Badge tone="accent" size="xs" className="shrink-0">
                                        主目录
                                      </Badge>
                                    )}
                                  </div>
                                  <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
                                    {!isPrimary && (
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="xs"
                                        disabled={isBusy}
                                        data-testid={`settings-project-dir-primary-btn-${dir.id}`}
                                        onClick={() =>
                                          void handleSetPrimaryDirectory(project.id, dir.id)
                                        }
                                      >
                                        <Star className="h-3 w-3" />
                                        <span>设为主目录</span>
                                      </Button>
                                    )}
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="xs"
                                      aria-label={`删除工作目录 ${dir.path}`}
                                      title="移除目录"
                                      disabled={isBusy}
                                      data-testid={`settings-project-dir-delete-btn-${dir.id}`}
                                      onClick={() =>
                                        void handleRemoveDirectory(project.id, dir.id)
                                      }
                                      className="text-fg-muted hover:text-danger"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </Button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5">
                        <Input
                          value={manualPath}
                          disabled={isBusy}
                          data-testid={`settings-project-add-dir-input-${project.id}`}
                          onChange={(e) =>
                            setManualPathByProject((prev) => ({
                              ...prev,
                              [project.id]: e.target.value
                            }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                              e.preventDefault();
                              void handleAddDirectoryPath(project.id, manualPath);
                            }
                          }}
                          placeholder="输入要关联的本地目录路径"
                          className="h-8 text-xs"
                        />
                        <Button
                          type="button"
                          variant="secondary"
                          size="xs"
                          disabled={isBusy || !manualPath.trim()}
                          data-testid={`settings-project-add-dir-btn-${project.id}`}
                          onClick={() => void handleAddDirectoryPath(project.id, manualPath)}
                        >
                          <Plus className="h-3.5 w-3.5" />
                          <span>添加</span>
                        </Button>
                        {platformBridge?.pickFolder && (
                          <Button
                            type="button"
                            variant="secondary"
                            size="xs"
                            disabled={isBusy}
                            data-testid={`settings-project-pick-dir-btn-${project.id}`}
                            onClick={() => void handlePickDirectory(project.id)}
                          >
                            <FolderOpen className="h-3.5 w-3.5" />
                            <span>浏览</span>
                          </Button>
                        )}
                      </div>
                    </div>
                  )}
                </Card>
              </div>
            );
          })}
        </div>
      )}

      {confirmDeleteProject && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-scrim p-4"
          data-testid="delete-project-confirm-dialog"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !busyProjectId) {
              setConfirmDeleteProject(null);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="确认删除项目"
            className="w-full max-w-sm rounded-2xl border border-strong bg-elevated p-5 shadow-popover"
          >
            <h4 className="text-sm font-semibold text-fg">删除项目</h4>
            <p className="mt-2 text-xs leading-relaxed text-fg-secondary">
              确定要删除项目「{confirmDeleteProject.name}」吗？
              {(sessionCountByProjectId.get(confirmDeleteProject.id) ?? 0) > 0
                ? `该项目下的 ${sessionCountByProjectId.get(confirmDeleteProject.id)} 条历史会话将被保留并自动转为「无项目」，不会删除对话记录或本地目录文件。`
                : "不会删除任何本地目录或文件。"}
            </p>
            <div className="mt-4 flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={Boolean(busyProjectId)}
                onClick={() => setConfirmDeleteProject(null)}
              >
                取消
              </Button>
              <Button
                type="button"
                variant="danger"
                size="sm"
                disabled={Boolean(busyProjectId)}
                data-testid="confirm-delete-project-btn"
                onClick={() => void handleConfirmDeleteProject()}
              >
                {busyProjectId ? "删除中..." : "确认删除"}
              </Button>
            </div>
          </div>
        </div>
      )}

      <CreateProjectDialog
        open={createDialogOpen}
        onClose={() => setCreateDialogOpen(false)}
        onPickFolder={platformBridge?.pickFolder ? () => platformBridge.pickFolder!() : undefined}
        onSubmit={async ({ name, directoryPaths }) => createProject({ name, directoryPaths })}
        onCreated={(created) => {
          setExpandedProjectIds((prev) => ({ ...prev, [created.id]: true }));
          showToast(`已创建项目：${created.name}`);
        }}
      />
    </section>
  );
};
