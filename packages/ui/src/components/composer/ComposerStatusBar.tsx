import React from "react";
import { Check } from "lucide-react";
import type {
  ContextSnapshot,
  EnvironmentInfo,
  GitBranchList,
  ModelConfig,
  PermissionMode,
  Project,
  ReasoningEffort,
  SessionSummary
} from "@tracking-harness/protocol";
import { Select } from "../../primitives/index.js";
import type { SettingsSection } from "../../store/useHarnessStore.js";
import { formatReasoningEffortBilingualLabel } from "../../utils/labels.js";
import { useOptionalContextMenu } from "../ContextMenu.js";
import { GitBranchPopover } from "../GitBranchPopover.js";
import { PermissionModeMenu } from "../PermissionModeMenu.js";
import { WorkspaceFolderPopover } from "../WorkspaceFolderPopover.js";
import { ContextRingGauge } from "./ContextRingGauge.js";

export interface ComposerStatusBarProps {
  isCloudImSession: boolean;
  isCloudMode: boolean;
  isScratchWorkspace?: boolean;
  isSessionReadOnly?: boolean;
  canSwitchCloud?: boolean;
  canCrossSwitch?: boolean;
  onSelectCloud?: () => Promise<void>;
  environment: EnvironmentInfo | null;
  activeSession: SessionSummary | undefined;
  sessions: SessionSummary[];
  recentWorkspaceRoots: string[];
  projects?: Project[];
  pendingSessionProjectId?: string | null | undefined;
  isRunning: boolean;
  onSelectProject?: (projectId: string | null) => Promise<void>;
  onCreateProject?: (input: { name: string; directoryPaths?: string[] }) => Promise<Project>;
  onManageProject?: (projectId: string) => void;
  onPickFolderPath?: () => Promise<string | null>;
  mountFolder: (folderPath: string) => Promise<void>;
  handlePickFolder: () => Promise<void>;
  listGitBranches: () => Promise<GitBranchList>;
  checkoutGitBranch: (branch: string) => Promise<void>;
  showToast: (msg: string) => void;
  focusComposerInput: (moveCaretToEnd?: boolean) => void;
  showWorktreeToggle: boolean;
  worktreeChecked: boolean;
  hasActiveSessionWorktree: boolean;
  pendingSessionUseWorktree: boolean;
  setPendingSessionUseWorktree: (v: boolean) => void;
  openSettings: (section?: SettingsSection, options?: { projectId?: string | null }) => void;
  enabledModels: ModelConfig[];
  modelGroups: Array<{ label: string; models: ModelConfig[] }>;
  activeModel: ModelConfig | undefined;
  statusMenu: null | "model" | "effort" | "permission";
  setStatusMenu: React.Dispatch<React.SetStateAction<null | "model" | "effort" | "permission">>;
  setActiveModel: (id: string) => Promise<void>;
  effortOptions: ReasoningEffort[];
  sessionEffort: ReasoningEffort | undefined;
  sessionEffortOverride: ReasoningEffort | null | undefined;
  setSessionReasoningEffort: (effort: ReasoningEffort | null) => Promise<void>;
  sessionPermissionMode: PermissionMode;
  allowedPermissionModes: PermissionMode[] | undefined;
  setPermissionMode: (mode: PermissionMode) => Promise<void>;
  contextSnapshot: ContextSnapshot | null;
  rightInspectorOpen: boolean;
  sideChatOpen: boolean;
  toggleRightInspector: () => void;
}

/**
 * 输入框底部微状态栏（目录挂载/Git 分支切换、独立 Worktree 开关、模型与推理深度选择、权限模式与上下文预算圆环）。
 * @author ding.shichen
 */
export const ComposerStatusBar: React.FC<ComposerStatusBarProps> = ({
  isCloudImSession,
  isCloudMode,
  isScratchWorkspace = false,
  isSessionReadOnly = false,
  canSwitchCloud = false,
  canCrossSwitch = false,
  onSelectCloud,
  environment,
  activeSession,
  sessions,
  recentWorkspaceRoots,
  projects,
  pendingSessionProjectId,
  isRunning,
  onSelectProject,
  onCreateProject,
  onManageProject,
  onPickFolderPath,
  mountFolder,
  handlePickFolder,
  listGitBranches,
  checkoutGitBranch,
  showToast,
  focusComposerInput,
  showWorktreeToggle,
  worktreeChecked,
  hasActiveSessionWorktree,
  pendingSessionUseWorktree,
  setPendingSessionUseWorktree,
  openSettings,
  enabledModels,
  modelGroups,
  activeModel,
  statusMenu,
  setStatusMenu,
  setActiveModel,
  effortOptions,
  sessionEffort,
  sessionEffortOverride,
  setSessionReasoningEffort,
  sessionPermissionMode,
  allowedPermissionModes,
  setPermissionMode,
  contextSnapshot,
  rightInspectorOpen,
  sideChatOpen,
  toggleRightInspector
}) => {
  const ctxMenu = useOptionalContextMenu();

  if (isCloudImSession) return null;

  return (
    <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 px-2 text-[11px] text-fg-muted">
      <div className="mr-auto flex min-w-0 items-center gap-2">
        {(!isCloudMode || canSwitchCloud) && (
          <WorkspaceFolderPopover
            environment={environment}
            activeSession={activeSession}
            sessions={sessions}
            recentWorkspaceRoots={recentWorkspaceRoots}
            projects={projects}
            pendingSessionProjectId={pendingSessionProjectId}
            isRunning={isRunning}
            canSwitchCloud={canSwitchCloud}
            isCloudMode={isCloudMode}
            canCrossSwitch={canCrossSwitch}
            onSelectCloud={onSelectCloud}
            onSelectProject={onSelectProject}
            onCreateProject={onCreateProject}
            onManageProject={onManageProject}
            onPickFolderPath={onPickFolderPath}
            onMountFolder={mountFolder}
            onOpenFolder={handlePickFolder}
            onToast={showToast}
            onCloseFocusRestore={() => focusComposerInput()}
          />
        )}

        {!isCloudMode && !isScratchWorkspace && (
          <GitBranchPopover
            environment={environment}
            isRunning={isRunning}
            onListGitBranches={listGitBranches}
            onCheckoutGitBranch={checkoutGitBranch}
            onToast={showToast}
            onCloseFocusRestore={() => focusComposerInput()}
          />
        )}

        {showWorktreeToggle && (
          <button
            type="button"
            role="checkbox"
            aria-checked={worktreeChecked}
            aria-label="Worktree"
            data-testid="composer-worktree-toggle"
            disabled={hasActiveSessionWorktree}
            title={
              hasActiveSessionWorktree && activeSession?.worktree
                ? activeSession.worktree.branch
                : undefined
            }
            onClick={() => {
              if (hasActiveSessionWorktree) return;
              setPendingSessionUseWorktree(!pendingSessionUseWorktree);
            }}
            onContextMenu={(e) => {
              if (hasActiveSessionWorktree || !ctxMenu) return;
              ctxMenu.openContextMenu(e, [
                {
                  id: "toggle-worktree",
                  label: pendingSessionUseWorktree ? "关闭 Worktree" : "开启 Worktree",
                  onSelect: () => setPendingSessionUseWorktree(!pendingSessionUseWorktree)
                },
                {
                  id: "worktree-settings",
                  label: "修改 Worktree 分支前缀...",
                  onSelect: () => openSettings("worktree")
                }
              ]);
            }}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[11px] transition ${
              worktreeChecked ? "text-fg" : "text-fg-secondary"
            } ${
              hasActiveSessionWorktree
                ? "cursor-default opacity-80"
                : "cursor-pointer hover:bg-hover hover:text-fg"
            }`}
          >
            <span
              aria-hidden="true"
              className={`flex h-3.5 w-3.5 items-center justify-center rounded-[4px] border-[1.5px] transition-colors text-on-solid ${
                worktreeChecked
                  ? "border-accent bg-accent"
                  : "border-strong bg-transparent"
              }`}
            >
              {worktreeChecked && <Check className="h-2.5 w-2.5 stroke-[2.75]" />}
            </span>
            <span>Worktree</span>
          </button>
        )}
      </div>

      {enabledModels.length > 0 && (
        <Select
          variant="ghost"
          hideChevron
          placement="top-start"
          alignWidth="content"
          menuLayout="adaptive"
          open={statusMenu === "model"}
          onOpenChange={(next) =>
            setStatusMenu((cur) => (next ? "model" : cur === "model" ? null : cur))
          }
          aria-label="当前模型"
          value={activeModel?.id ?? ""}
          placeholder="选择模型"
          disabled={isSessionReadOnly}
          className="px-0 py-0 text-[11px] font-normal hover:bg-transparent"
          groups={modelGroups.map((group) => ({
            label: modelGroups.length > 1 ? group.label : undefined,
            options: group.models.map((m) => ({ value: m.id, label: m.label }))
          }))}
          onValueChange={(id) => void setActiveModel(id)}
        />
      )}

      {activeModel && activeModel.supportsReasoning !== false && (
        <Select
          variant="subtle"
          hideChevron
          placement="top-start"
          alignWidth="content"
          open={statusMenu === "effort"}
          onOpenChange={(next) =>
            setStatusMenu((cur) => (next ? "effort" : cur === "effort" ? null : cur))
          }
          aria-label="会话推理深度"
          data-testid="session-reasoning-select"
          value={sessionEffort ?? ""}
          placeholder={
            sessionEffort ? formatReasoningEffortBilingualLabel(sessionEffort) : "推理强度"
          }
          disabled={isSessionReadOnly || effortOptions.length === 0}
          className="text-[11px] font-normal"
          options={effortOptions.map((effort) => ({
            value: effort,
            label: formatReasoningEffortBilingualLabel(effort, { includeHint: true }),
            triggerLabel: formatReasoningEffortBilingualLabel(effort)
          }))}
          onValueChange={(val) => {
            const override = val === activeModel.reasoningEffort ? null : (val as ReasoningEffort);
            if (override !== (sessionEffortOverride ?? null)) {
              void setSessionReasoningEffort(override);
            }
          }}
        />
      )}

      <PermissionModeMenu
        open={statusMenu === "permission"}
        onOpenChange={(next) => {
          if (isSessionReadOnly) return;
          setStatusMenu((cur) => (next ? "permission" : cur === "permission" ? null : cur));
        }}
        value={sessionPermissionMode}
        allowedModes={allowedPermissionModes}
        disabled={isSessionReadOnly}
        onValueChange={(mode) => void setPermissionMode(mode)}
      />

      <ContextRingGauge
        snapshot={contextSnapshot}
        rightInspectorOpen={rightInspectorOpen && !sideChatOpen}
        onClick={toggleRightInspector}
      />
    </div>
  );
};
