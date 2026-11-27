import React, { useEffect, useState } from "react";
import { GitBranch, Loader2 } from "lucide-react";
import {
  DEFAULT_WORKTREE_BRANCH_PREFIX,
  validateWorktreeBranchPrefix
} from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";

/**
 * Settings 弹窗内的「Git Worktree 隔离偏好」分区：
 * 配置在 Git 仓库下新建对话时的独立 Git Worktree 分支前缀与默认隔离开关。
 * @author ding.shichen
 */
export const WorktreePreferencesSection: React.FC<{
  sectionRef?: React.RefObject<HTMLElement | null>;
  prefixInputRef?: React.RefObject<HTMLInputElement | null>;
}> = ({ sectionRef, prefixInputRef }) => {
  const { settings, settingsModalOpen, updateSettings } = useHarnessStore();
  const savedPrefix =
    settings?.worktreePreferences?.worktreeBranchPrefix ?? DEFAULT_WORKTREE_BRANCH_PREFIX;
  const savedDefaultUse = Boolean(settings?.worktreePreferences?.defaultUseWorktree);

  const [prefixDraft, setPrefixDraft] = useState(savedPrefix);
  const [defaultUseDraft, setDefaultUseDraft] = useState(savedDefaultUse);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!settingsModalOpen) {
      setFeedback(null);
      return;
    }
    setPrefixDraft(savedPrefix);
    setDefaultUseDraft(savedDefaultUse);
  }, [settingsModalOpen, savedPrefix, savedDefaultUse]);

  if (!settings) return null;

  const validation = validateWorktreeBranchPrefix(prefixDraft);
  const hasChanges =
    validation.normalized !== savedPrefix || defaultUseDraft !== savedDefaultUse;
  const isDefault =
    validation.normalized === DEFAULT_WORKTREE_BRANCH_PREFIX && !defaultUseDraft;

  const handleSave = async () => {
    if (busy || !validation.valid) return;
    setBusy(true);
    setFeedback(null);
    try {
      setPrefixDraft(validation.normalized);
      await updateSettings({
        worktreePreferences: {
          worktreeBranchPrefix: validation.normalized,
          defaultUseWorktree: defaultUseDraft
        }
      });
      setFeedback({
        ok: true,
        text: `Git Worktree 隔离偏好已保存：分支前缀 ${validation.normalized}，新建会话${defaultUseDraft ? "默认启用" : "按需手动启用"}独立 Git Worktree。`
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
    if (
      savedPrefix === DEFAULT_WORKTREE_BRANCH_PREFIX &&
      savedDefaultUse === false
    ) {
      setFeedback({
        ok: true,
        text: `当前已处于默认配置（前缀 ${DEFAULT_WORKTREE_BRANCH_PREFIX}，按需启用）。`
      });
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      await updateSettings({
        worktreePreferences: {
          worktreeBranchPrefix: DEFAULT_WORKTREE_BRANCH_PREFIX,
          defaultUseWorktree: false
        }
      });
      setFeedback({
        ok: true,
        text: `已恢复默认 Git Worktree 偏好（分支前缀 ${DEFAULT_WORKTREE_BRANCH_PREFIX}）。`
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
      className="space-y-3 pt-4 outline-none"
      style={{ borderTop: "1px solid var(--border-subtle)" }}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-1.5 text-sm font-semibold">
            <GitBranch className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
            <span>Git Worktree 隔离偏好</span>
          </h3>
          <p className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
            配置在 Git 仓库下新建对话时的独立 Git Worktree 分支前缀与默认隔离策略。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            disabled={busy || isDefault}
            onClick={() => void handleResetDefaults()}
            className="rounded-lg px-2.5 py-1.5 text-[11px] font-medium hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
            style={{
              backgroundColor: "var(--bg-elevated)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-secondary)"
            }}
          >
            恢复默认策略
          </button>
          <button
            type="button"
            data-testid="save-worktree-preferences-btn"
            disabled={busy || !validation.valid || !hasChanges}
            onClick={() => void handleSave()}
            className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-medium text-white disabled:cursor-not-allowed disabled:opacity-45"
            style={{ backgroundColor: "var(--accent)" }}
          >
            {busy && <Loader2 className="h-3 w-3 animate-spin" />}
            <span>保存偏好</span>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div
          className="space-y-2 rounded-xl p-3"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: "1px solid var(--border-subtle)"
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="worktree-prefix-input"
              className="text-xs font-medium"
              style={{ color: "var(--text-primary)" }}
            >
              Git Worktree 默认分支前缀
            </label>
            <span
              className="font-code rounded px-1.5 py-0.5 text-[10px]"
              style={{
                backgroundColor: "var(--bg-elevated)",
                color: "var(--text-muted)"
              }}
            >
              默认 {DEFAULT_WORKTREE_BRANCH_PREFIX}
            </span>
          </div>
          <input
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
            className="font-code w-full rounded-lg px-2.5 py-1.5 text-xs outline-none disabled:opacity-60"
            style={{
              backgroundColor: "var(--bg-elevated)",
              border: validation.valid
                ? "1px solid var(--border-subtle)"
                : "1px solid var(--diff-del-fg)",
              color: "var(--text-primary)"
            }}
          />
          {!validation.valid && validation.error ? (
            <p
              id="worktree-prefix-error"
              role="alert"
              data-testid="worktree-prefix-error"
              className="text-[10.5px] leading-snug"
              style={{ color: "var(--diff-del-fg)" }}
            >
              {validation.error}
            </p>
          ) : (
            <p className="text-[10.5px] leading-snug" style={{ color: "var(--text-muted)" }}>
              示例分支：
              <code className="font-code ml-1" style={{ color: "var(--text-secondary)" }}>
                {validation.normalized}session-a1b2c3d4
              </code>
            </p>
          )}
        </div>

        <div
          className="flex items-start justify-between gap-3 rounded-xl p-3"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: "1px solid var(--border-subtle)"
          }}
        >
          <div className="min-w-0 space-y-1">
            <div className="text-xs font-medium" style={{ color: "var(--text-primary)" }}>
              新建会话默认启用独立 Worktree
            </div>
            <p className="text-[10.5px] leading-snug" style={{ color: "var(--text-muted)" }}>
              当挂载了 Git 仓库时，新建对话默认开启独立目录与隔离分支，避免多会话并发修改互相覆盖。
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={defaultUseDraft}
            aria-label="新建会话默认启用独立 Git Worktree"
            data-testid="default-worktree-toggle"
            disabled={busy}
            onClick={() => {
              setDefaultUseDraft((v) => !v);
              if (feedback) setFeedback(null);
            }}
            className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition disabled:opacity-60"
            style={{
              backgroundColor: defaultUseDraft ? "var(--accent)" : "var(--border-strong)"
            }}
          >
            <span
              className={`h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${
                defaultUseDraft ? "translate-x-4" : "translate-x-0"
              }`}
            />
          </button>
        </div>
      </div>

      {feedback && (
        <div
          role="status"
          data-testid="worktree-preferences-feedback"
          className={`rounded-lg px-2.5 py-1.5 text-[11px] ${
            feedback.ok ? "" : "bg-red-500/10"
          }`}
          style={
            feedback.ok
              ? { backgroundColor: "var(--accent-soft)", color: "var(--text-primary)" }
              : { color: "var(--diff-del-fg)" }
          }
        >
          {feedback.text}
        </div>
      )}
    </section>
  );
};
