import React, { useEffect, useState } from "react";
import { GitBranch, Loader2 } from "lucide-react";
import {
  DEFAULT_ALLOW_REMOTE_CONTROL,
  DEFAULT_WORKTREE_BRANCH_PREFIX,
  validateWorktreeBranchPrefix
} from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { Badge, Button, Card, Input, Switch } from "../primitives/index.js";

/**
 * Settings 弹窗内的「Git Worktree 隔离偏好」分区：
 * 配置在 Git 仓库下新建对话时的独立 Git Worktree 分支前缀与默认隔离开关。
 * @author ding.shichen
 */
export const WorktreePreferencesSection: React.FC<{
  sectionRef?: React.RefObject<HTMLElement | null>;
  prefixInputRef?: React.RefObject<HTMLInputElement | null>;
  embedded?: boolean;
  highlightedAnchor?: string | null;
}> = ({ sectionRef, prefixInputRef, embedded = false, highlightedAnchor = null }) => {
  const { settings, settingsModalOpen, updateSettings } = useHarnessStore();
  const savedPrefix =
    settings?.worktreePreferences?.worktreeBranchPrefix ?? DEFAULT_WORKTREE_BRANCH_PREFIX;
  const savedDefaultUse = Boolean(settings?.worktreePreferences?.defaultUseWorktree);
  const savedAllowRemoteControl =
    settings?.worktreePreferences?.defaultAllowRemoteControl ?? DEFAULT_ALLOW_REMOTE_CONTROL;

  const [prefixDraft, setPrefixDraft] = useState(savedPrefix);
  const [defaultUseDraft, setDefaultUseDraft] = useState(savedDefaultUse);
  const [allowRemoteControlDraft, setAllowRemoteControlDraft] = useState(savedAllowRemoteControl);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!settingsModalOpen) {
      setFeedback(null);
      return;
    }
    setPrefixDraft(savedPrefix);
    setDefaultUseDraft(savedDefaultUse);
    setAllowRemoteControlDraft(savedAllowRemoteControl);
  }, [settingsModalOpen, savedPrefix, savedDefaultUse, savedAllowRemoteControl]);

  if (!settings) return null;

  const validation = validateWorktreeBranchPrefix(prefixDraft);
  const hasChanges =
    validation.normalized !== savedPrefix ||
    defaultUseDraft !== savedDefaultUse ||
    allowRemoteControlDraft !== savedAllowRemoteControl;
  const isDefault =
    validation.normalized === DEFAULT_WORKTREE_BRANCH_PREFIX &&
    !defaultUseDraft &&
    allowRemoteControlDraft === DEFAULT_ALLOW_REMOTE_CONTROL;

  const handleSave = async () => {
    if (busy || !validation.valid) return;
    setBusy(true);
    setFeedback(null);
    try {
      setPrefixDraft(validation.normalized);
      await updateSettings({
        worktreePreferences: {
          worktreeBranchPrefix: validation.normalized,
          defaultUseWorktree: defaultUseDraft,
          defaultAllowRemoteControl: allowRemoteControlDraft
        }
      });
      setFeedback({
        ok: true,
        text: `Git Worktree 与接管偏好已保存：分支前缀 ${validation.normalized}，新建会话${defaultUseDraft ? "默认启用" : "按需启用"}独立 Worktree，${allowRemoteControlDraft ? "默认允许" : "默认关闭"}远程接管。`
      });
    } catch (err) {
      setFeedback({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setBusy(false);
    }
  };

  const handleResetDefaults = async () => {
    if (busy) return;
    setPrefixDraft(DEFAULT_WORKTREE_BRANCH_PREFIX);
    setDefaultUseDraft(false);
    setAllowRemoteControlDraft(DEFAULT_ALLOW_REMOTE_CONTROL);
    if (
      savedPrefix === DEFAULT_WORKTREE_BRANCH_PREFIX &&
      savedDefaultUse === false &&
      savedAllowRemoteControl === DEFAULT_ALLOW_REMOTE_CONTROL
    ) {
      setFeedback({
        ok: true,
        text: `当前已处于默认配置（前缀 ${DEFAULT_WORKTREE_BRANCH_PREFIX}，按需启用 Worktree，默认允许远程接管）。`
      });
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      await updateSettings({
        worktreePreferences: {
          worktreeBranchPrefix: DEFAULT_WORKTREE_BRANCH_PREFIX,
          defaultUseWorktree: false,
          defaultAllowRemoteControl: DEFAULT_ALLOW_REMOTE_CONTROL
        }
      });
      setFeedback({
        ok: true,
        text: `已恢复默认配置（分支前缀 ${DEFAULT_WORKTREE_BRANCH_PREFIX}，默认允许远程接管）。`
      });
    } catch (err) {
      setFeedback({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      data-testid="settings-worktree-preferences-section"
      data-setting-anchor="worktree-preferences"
      className={`${
        embedded
          ? "space-y-3 outline-none"
          : "space-y-3 pt-4 outline-none border-t border-subtle"
      } ${highlightedAnchor === "worktree-preferences" ? "rounded-xl p-2 -mx-2 ring-2 ring-accent/50 transition" : ""}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          {!embedded ? (
            <h3 className="flex items-center gap-1.5 text-sm font-semibold">
              <GitBranch className="h-3.5 w-3.5 text-accent" />
              <span>Git Worktree 隔离偏好</span>
            </h3>
          ) : (
            <h3 className="text-xs font-semibold text-fg">隔离策略与分支前缀</h3>
          )}
          <p className="mt-0.5 text-[11px] text-fg-secondary">
            配置在 Git 仓库下新建对话时的独立分支前缀、默认隔离策略及远程接管默认开关。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="secondary"
            size="xs"
            disabled={busy || isDefault}
            onClick={() => void handleResetDefaults()}
            className="px-2.5 py-1.5 text-fg-secondary disabled:opacity-45"
          >
            恢复默认策略
          </Button>
          <Button
            variant="primary"
            size="xs"
            data-testid="save-worktree-preferences-btn"
            disabled={busy || !validation.valid || !hasChanges}
            onClick={() => void handleSave()}
            className="px-3 py-1.5 disabled:opacity-45"
          >
            {busy && <Loader2 className="h-3 w-3 animate-spin" />}
            <span>保存偏好</span>
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Card variant="sidebar" padding="sm" className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="worktree-prefix-input"
              className="text-xs font-medium text-fg"
            >
              Git Worktree 默认分支前缀
            </label>
            <Badge tone="elevated" size="xs" mono className="border-0 text-fg-muted">
              默认 {DEFAULT_WORKTREE_BRANCH_PREFIX}
            </Badge>
          </div>
          <Input
            ref={prefixInputRef}
            id="worktree-prefix-input"
            data-testid="worktree-prefix-input"
            type="text"
            aria-label="Git Worktree 默认分支前缀"
            aria-invalid={!validation.valid}
            aria-describedby={!validation.valid ? "worktree-prefix-error" : undefined}
            placeholder={DEFAULT_WORKTREE_BRANCH_PREFIX}
            value={prefixDraft}
            disabled={busy}
            onChange={(e) => {
              setPrefixDraft(e.target.value);
              if (feedback) setFeedback(null);
            }}
            fullWidth
            className={`font-code ${validation.valid ? "border-subtle" : "border-diff-del-fg"}`}
          />
          {!validation.valid && validation.error ? (
            <p
              id="worktree-prefix-error"
              role="alert"
              data-testid="worktree-prefix-error"
              className="text-[10.5px] leading-snug text-diff-del-fg"
            >
              {validation.error}
            </p>
          ) : (
            <p className="text-[10.5px] leading-snug text-fg-muted">
              示例分支：
              <code className="font-code ml-1 text-fg-secondary">
                {validation.normalized}session-a1b2c3d4
              </code>
            </p>
          )}
        </Card>

        <Card
          variant="sidebar"
          padding="sm"
          className="flex items-start justify-between gap-3"
        >
          <div className="min-w-0 space-y-1">
            <div className="text-xs font-medium text-fg">
              新建会话默认启用独立 Worktree
            </div>
            <p className="text-[10.5px] leading-snug text-fg-muted">
              当挂载了 Git 仓库时，新建对话默认开启独立目录与隔离分支，避免多会话并发修改互相覆盖。
            </p>
          </div>
          <Switch
            checked={defaultUseDraft}
            disabled={busy}
            aria-label="新建会话默认启用独立 Git Worktree"
            data-testid="default-worktree-toggle"
            onCheckedChange={(next) => {
              setDefaultUseDraft(next);
              if (feedback) setFeedback(null);
            }}
          />
        </Card>

        <Card
          variant="sidebar"
          padding="sm"
          className="flex items-start justify-between gap-3 sm:col-span-2"
        >
          <div className="min-w-0 space-y-1">
            <div className="text-xs font-medium text-fg">
              新建会话默认允许远程接管
            </div>
            <p className="text-[10.5px] leading-snug text-fg-muted">
              开启后，运行中的会话可从其他设备或窗口查看状态并确认接管。
            </p>
          </div>
          <Switch
            checked={allowRemoteControlDraft}
            disabled={busy}
            aria-label="新建会话默认允许远程接管"
            data-testid="default-remote-control-toggle"
            onCheckedChange={(next) => {
              setAllowRemoteControlDraft(next);
              if (feedback) setFeedback(null);
            }}
          />
        </Card>
      </div>

      {feedback && (
        <div
          role="status"
          data-testid="worktree-preferences-feedback"
          className={`rounded-lg px-2.5 py-1.5 text-[11px] ${
            feedback.ok ? "bg-accent-soft text-fg" : "bg-danger/10 text-diff-del-fg"
          }`}
        >
          {feedback.text}
        </div>
      )}
    </section>
  );
};
