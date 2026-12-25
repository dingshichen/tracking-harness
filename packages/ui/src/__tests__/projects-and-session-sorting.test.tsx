// @vitest-environment happy-dom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { EnvironmentInfo, Project, SessionSummary } from "@tracking-harness/protocol";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { GitBranchPopover } from "../components/GitBranchPopover.js";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { ProjectSettingsSection } from "../components/ProjectSettingsSection.js";
import { WorkspaceFolderPopover } from "../components/WorkspaceFolderPopover.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

const SAMPLE_PROJECTS: Project[] = [
  {
    id: "proj_alpha",
    name: "核心工程",
    directories: [
      {
        id: "dir_a1",
        path: "/repo/alpha-main",
        isPrimary: true,
        sortOrder: 0,
        addedAt: "2026-12-20T00:00:00.000Z"
      },
      {
        id: "dir_a2",
        path: "/repo/alpha-shared",
        isPrimary: false,
        sortOrder: 1,
        addedAt: "2026-12-20T01:00:00.000Z"
      }
    ],
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T01:00:00.000Z",
    lastUsedAt: "2026-12-24T10:00:00.000Z"
  },
  {
    id: "proj_beta",
    name: "数据分析",
    directories: [
      {
        id: "dir_b1",
        path: "/repo/beta",
        isPrimary: true,
        sortOrder: 0,
        addedAt: "2026-12-21T00:00:00.000Z"
      }
    ],
    createdAt: "2026-12-21T00:00:00.000Z",
    updatedAt: "2026-12-21T00:00:00.000Z",
    lastUsedAt: "2026-12-23T10:00:00.000Z"
  }
];

const GIT_ENV: EnvironmentInfo = {
  hostLabel: "This computer",
  mode: "local",
  platform: "win32 (x64)",
  workspaceRoots: ["/repo/alpha-main"],
  activeRoot: "/repo/alpha-main",
  isGitRepo: true,
  gitRepoRoot: "/repo/alpha-main",
  gitBranch: "main",
  vncAvailable: false
};

describe("Projects UI: selector popover, branch button, settings manager & sidebar sorting", () => {
  beforeEach(() => {
    cleanup();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders cloud, no-project, searchable project list with gear button, and create project dialog without branch submenu", async () => {
    const onSelectProject = vi.fn().mockResolvedValue(undefined);
    const onManageProject = vi.fn();
    const onCreateProject = vi.fn().mockResolvedValue({
      id: "proj_new",
      name: "新项目",
      directories: [],
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z"
    } satisfies Project);

    render(
      <WorkspaceFolderPopover
        environment={GIT_ENV}
        sessions={[]}
        recentWorkspaceRoots={[]}
        projects={SAMPLE_PROJECTS}
        pendingSessionProjectId="proj_alpha"
        isRunning={false}
        canSwitchCloud
        isCloudMode={false}
        canCrossSwitch
        onSelectCloud={vi.fn().mockResolvedValue(undefined)}
        onSelectProject={onSelectProject}
        onCreateProject={onCreateProject}
        onManageProject={onManageProject}
        onMountFolder={vi.fn().mockResolvedValue(undefined)}
        onOpenFolder={vi.fn()}
        onToast={vi.fn()}
      />
    );

    const trigger = screen.getByTestId("composer-workspace-btn");
    expect(trigger.textContent).toContain("核心工程");
    fireEvent.click(trigger);

    expect(screen.getByTestId("workspace-cloud-option")).toBeTruthy();
    expect(screen.getByTestId("workspace-no-project-option")).toBeTruthy();
    expect(screen.queryByTestId("workspace-branch-trigger")).toBeNull();

    // 点击项目行右侧齿轮按钮直接跳转个人设置管理该项目
    fireEvent.click(screen.getByTestId("workspace-project-settings-btn-proj_alpha"));
    expect(onManageProject).toHaveBeenCalledWith("proj_alpha");

    // 重新打开并切换到无项目
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("workspace-no-project-option"));
    await waitFor(() => {
      expect(onSelectProject).toHaveBeenCalledWith(null);
    });

    // 重新打开并点击新建项目弹窗创建空项目
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("workspace-create-project-btn"));
    const nameInput = screen.getByTestId("create-project-name-input");
    fireEvent.change(nameInput, { target: { value: "新项目" } });
    fireEvent.click(screen.getByTestId("create-project-submit-btn"));
    await waitFor(() => {
      expect(onCreateProject).toHaveBeenCalledWith({ name: "新项目", directoryPaths: [] });
      expect(onSelectProject).toHaveBeenCalledWith("proj_new");
    });
  });

  it("renders standalone GitBranchPopover and checks out selected branch", async () => {
    const onListGitBranches = vi.fn().mockResolvedValue({
      isGitRepo: true,
      currentBranch: "main",
      branches: [
        { name: "main", current: true },
        { name: "feat/projects", current: false }
      ]
    });
    const onCheckoutGitBranch = vi.fn().mockResolvedValue(undefined);

    render(
      <GitBranchPopover
        environment={GIT_ENV}
        isRunning={false}
        onListGitBranches={onListGitBranches}
        onCheckoutGitBranch={onCheckoutGitBranch}
        onToast={vi.fn()}
      />
    );

    const branchBtn = screen.getByTestId("composer-branch-btn");
    expect(branchBtn.textContent).toContain("main");
    fireEvent.click(branchBtn);

    const targetOption = await screen.findByText("feat/projects");
    fireEvent.click(targetOption);
    await waitFor(() => {
      expect(onCheckoutGitBranch).toHaveBeenCalledWith("feat/projects");
    });
  });

  it("supports renaming, directory removal, primary switch, and project deletion in ProjectSettingsSection", async () => {
    const refreshProjects = vi.fn().mockResolvedValue(SAMPLE_PROJECTS);
    const renameProject = vi.fn().mockResolvedValue({ ...SAMPLE_PROJECTS[0]!, name: "改名工程" });
    const removeProjectDirectory = vi.fn().mockResolvedValue({
      ...SAMPLE_PROJECTS[0]!,
      directories: [SAMPLE_PROJECTS[0]!.directories[0]!]
    });
    const deleteProject = vi.fn().mockResolvedValue({ deleted: true, detachedSessionCount: 1 });

    useHarnessStore.setState({
      projects: SAMPLE_PROJECTS,
      projectsLoading: false,
      localSessions: [
        {
          id: "s1",
          title: "会话一",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo/alpha-main",
          projectId: "proj_alpha",
          lastSeq: 1,
          createdAt: "2026-12-24T00:00:00.000Z",
          updatedAt: "2026-12-24T00:00:00.000Z"
        }
      ],
      settingsFocusProjectId: "proj_alpha",
      refreshProjects,
      renameProject,
      removeProjectDirectory,
      deleteProject,
      showToast: vi.fn()
    });

    render(<ProjectSettingsSection modalOpen />);

    // 因 settingsFocusProjectId 命中，proj_alpha 自动展开，可直接看到其关联目录
    expect(await screen.findByTestId("settings-project-dir-row-dir_a2")).toBeTruthy();

    // 删除附加目录
    fireEvent.click(screen.getByTestId("settings-project-dir-delete-btn-dir_a2"));
    await waitFor(() => {
      expect(removeProjectDirectory).toHaveBeenCalledWith("proj_alpha", { directoryId: "dir_a2" });
    });

    // 重命名项目
    fireEvent.click(screen.getByTestId("settings-project-rename-btn-proj_alpha"));
    const renameInput = screen.getByTestId("settings-project-rename-input-proj_alpha");
    fireEvent.change(renameInput, { target: { value: "改名工程" } });
    fireEvent.click(screen.getByTestId("settings-project-rename-save-proj_alpha"));
    await waitFor(() => {
      expect(renameProject).toHaveBeenCalledWith("proj_alpha", "改名工程");
    });

    // 删除项目弹窗确认
    fireEvent.click(screen.getByTestId("settings-project-delete-btn-proj_alpha"));
    expect(screen.getByTestId("delete-project-confirm-dialog")).toBeTruthy();
    fireEvent.click(screen.getByTestId("confirm-delete-project-btn"));
    await waitFor(() => {
      expect(deleteProject).toHaveBeenCalledWith("proj_alpha");
    });
  });

  it("switches sidebar session list between time sort and project grouped sort", () => {
    const createNewSession = vi.fn().mockResolvedValue(undefined);
    const sessions: SessionSummary[] = [
      {
        id: "s_alpha",
        title: "Alpha 任务",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/repo/alpha-main",
        projectId: "proj_alpha",
        lastSeq: 1,
        createdAt: "2026-12-25T09:00:00.000Z",
        updatedAt: "2026-12-25T09:00:00.000Z",
        lastUserMessageAt: "2026-12-25T09:00:00.000Z"
      },
      {
        id: "s_none",
        title: "自由问答",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/tmp/scratch/s_none",
        isScratchWorkspace: true,
        lastSeq: 1,
        createdAt: "2026-12-25T08:00:00.000Z",
        updatedAt: "2026-12-25T08:00:00.000Z",
        lastUserMessageAt: "2026-12-25T08:00:00.000Z"
      }
    ];

    useHarnessStore.setState({
      leftSidebarOpen: true,
      executionMode: "local-daemon",
      sessions,
      localSessions: sessions,
      cloudSessions: [],
      sessionOriginById: { s_alpha: "local", s_none: "local" },
      sessionGroups: [],
      localSessionGroups: [],
      cloudSessionGroups: [],
      projects: SAMPLE_PROJECTS,
      sessionSortMode: "time",
      createNewSession
    });

    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );

    // 切换到按项目分组排序
    fireEvent.click(screen.getByTestId("sidebar-sort-mode-project"));
    expect(useHarnessStore.getState().sessionSortMode).toBe("project");
    expect(screen.getByTestId("sidebar-project-group-proj_alpha")).toBeTruthy();
    expect(screen.getByTestId("sidebar-project-group-no_project")).toBeTruthy();

    // 点击项目分组标题的 + 按钮在该项目下直接新建会话
    fireEvent.click(screen.getByTestId("sidebar-project-group-add-proj_alpha"));
    expect(createNewSession).toHaveBeenCalledWith({
      targetMode: "local-daemon",
      projectId: "proj_alpha"
    });
  });
});
