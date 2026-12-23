import React, { useEffect, useState } from "react";
import { Archive, CheckCircle2, ChevronDown, ChevronRight, Loader2, X } from "lucide-react";
import {
  DEFAULT_AUTO_ARCHIVE_DAYS,
  MAX_AUTO_ARCHIVE_DAYS,
  MIN_AUTO_ARCHIVE_DAYS,
  normalizeAutoArchiveDays
} from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { useScopedConfigData } from "./ConfigScopeSwitch.js";
import { Button, Card, Input, Switch } from "../primitives/index.js";

/**
 * Settings 弹窗内的「自动归档策略」分区：
 * 配置超过指定天数无活动时自动归档普通对话，并支持跳过置顶对话。
 *
 * @author ding.shichen
 */
export const AutoArchiveSettingsSection: React.FC<{
  sectionRef?: React.RefObject<HTMLElement | null>;
  daysInputRef?: React.RefObject<HTMLInputElement | null>;
  embedded?: boolean;
  highlightedAnchor?: string | null;
  collapsible?: boolean;
  expanded?: boolean;
  onExpandedChange?: (next: boolean) => void;
}> = ({
  sectionRef,
  daysInputRef,
  embedded = false,
  highlightedAnchor = null,
  collapsible = false,
  expanded,
  onExpandedChange
}) => {
  const { settingsModalOpen, updateSettings } = useHarnessStore();
  const { settings } = useScopedConfigData();
  const savedEnabled = Boolean(settings?.autoArchivePolicy?.enabled);
  const savedDays = normalizeAutoArchiveDays(settings?.autoArchivePolicy?.inactiveDays);
  const savedSkipPinned = settings?.autoArchivePolicy?.skipPinned ?? true;

  const [internalExpanded, setInternalExpanded] = useState(false);
  const isExpanded = !collapsible ? true : (expanded ?? internalExpanded);
  const setExpandedState = (next: boolean) => {
    if (onExpandedChange) {
      onExpandedChange(next);
    } else {
      setInternalExpanded(next);
    }
  };

  const [enabledDraft, setEnabledDraft] = useState(savedEnabled);
  const [daysDraft, setDaysDraft] = useState(String(savedDays));
  const [skipPinnedDraft, setSkipPinnedDraft] = useState(savedSkipPinned);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!feedback?.ok) return;
    const timer = window.setTimeout(() => {
      setFeedback(null);
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  useEffect(() => {
    if (!settingsModalOpen) {
      setFeedback(null);
      return;
    }
    setEnabledDraft(savedEnabled);
    setDaysDraft(String(savedDays));
    setSkipPinnedDraft(savedSkipPinned);
  }, [settingsModalOpen, savedEnabled, savedDays, savedSkipPinned]);

  if (!settings) return null;

  const trimmedDays = daysDraft.trim();
  const parsedDays = /^\d+$/.test(trimmedDays) ? Number.parseInt(trimmedDays, 10) : Number.NaN;
  const isDaysValid =
    Number.isInteger(parsedDays) &&
    parsedDays >= MIN_AUTO_ARCHIVE_DAYS &&
    parsedDays <= MAX_AUTO_ARCHIVE_DAYS;

  const hasChanges =
    enabledDraft !== savedEnabled ||
    skipPinnedDraft !== savedSkipPinned ||
    (isDaysValid ? parsedDays !== savedDays : true);

  const isDefault =
    !enabledDraft &&
    skipPinnedDraft === true &&
    isDaysValid &&
    parsedDays === DEFAULT_AUTO_ARCHIVE_DAYS;

  const handleSave = async () => {
    if (busy || !isDaysValid) return;
    setBusy(true);
    setFeedback(null);
    try {
      await updateSettings({
        autoArchivePolicy: {
          enabled: enabledDraft,
          inactiveDays: parsedDays,
          skipPinned: skipPinnedDraft
        }
      });
      setFeedback({
        ok: true,
        text: enabledDraft
          ? `自动归档策略已保存：超过 ${parsedDays} 天无活动自动归档${skipPinnedDraft ? "（跳过置顶对话）" : ""}。`
          : `自动归档策略已保存：当前已关闭（保留阈值 ${parsedDays} 天）。`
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
    setEnabledDraft(false);
    setDaysDraft(String(DEFAULT_AUTO_ARCHIVE_DAYS));
    setSkipPinnedDraft(true);
    if (
      savedEnabled === false &&
      savedDays === DEFAULT_AUTO_ARCHIVE_DAYS &&
      savedSkipPinned === true
    ) {
      setFeedback({
        ok: true,
        text: `当前已处于默认策略（已关闭，阈值 ${DEFAULT_AUTO_ARCHIVE_DAYS} 天，跳过置顶）。`
      });
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      await updateSettings({
        autoArchivePolicy: {
          enabled: false,
          inactiveDays: DEFAULT_AUTO_ARCHIVE_DAYS,
          skipPinned: true
        }
      });
      setFeedback({
        ok: true,
        text: `已恢复默认自动归档策略（已关闭，阈值 ${DEFAULT_AUTO_ARCHIVE_DAYS} 天）。`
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

  const statusSummary = savedEnabled
    ? `已开启 · ${savedDays} 天${savedSkipPinned ? " · 跳过置顶" : ""}`
    : `已关闭 · ${savedDays} 天`;

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      data-testid="settings-auto-archive-section"
      data-setting-anchor="session-auto-archive"
      className={`${
        embedded
          ? "space-y-3 pt-5 outline-none border-t border-subtle"
          : "space-y-3 pt-4 outline-none border-t border-subtle"
      } ${highlightedAnchor === "session-auto-archive" ? "rounded-xl p-2 -mx-2 ring-2 ring-accent/50 transition" : ""}`}
    >
      {collapsible ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            data-testid="settings-auto-archive-toggle"
            aria-expanded={isExpanded}
            aria-controls="settings-auto-archive-panel"
            onClick={() => setExpandedState(!isExpanded)}
            className="flex min-w-0 flex-1 items-center justify-between gap-3 rounded-lg py-0.5 text-left transition hover:opacity-85"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h3 className="flex items-center gap-1.5 text-sm font-semibold text-fg">
                <Archive className="h-3.5 w-3.5 text-accent" />
                <span>自动归档策略</span>
              </h3>
              {!isExpanded && (
                <span
                  data-testid="settings-auto-archive-summary"
                  className="text-[11px] font-normal text-fg-muted"
                >
                  {statusSummary}
                </span>
              )}
            </div>
            {isExpanded ? (
              <ChevronDown className="h-4 w-4 shrink-0 text-fg-muted" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-4 w-4 shrink-0 text-fg-muted" aria-hidden="true" />
            )}
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold">
              <Archive className="h-3.5 w-3.5 text-accent" />
              <span>自动归档策略</span>
            </h3>
          </div>
        </div>
      )}

      {isExpanded && (
        <div id="settings-auto-archive-panel" className="space-y-3">
          <Card variant="sidebar" padding="none" className="divide-y divide-subtle">
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <span className="min-w-0 text-xs font-medium text-fg">
                超过指定天数无活动自动归档
              </span>
              <Switch
                checked={enabledDraft}
                data-testid="auto-archive-enabled-toggle"
                aria-label="超过指定天数无活动自动归档"
                onCheckedChange={(checked) => {
                  setEnabledDraft(checked);
                  if (feedback) setFeedback(null);
                }}
              />
            </div>

            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <span className="text-xs text-fg-secondary">
                跳过已置顶对话
              </span>
              <Switch
                checked={skipPinnedDraft}
                data-testid="auto-archive-skip-pinned-checkbox"
                aria-label="跳过已置顶对话"
                onCheckedChange={(checked) => {
                  setSkipPinnedDraft(checked);
                  if (feedback) setFeedback(null);
                }}
              />
            </div>

            <div className="px-3.5 py-2.5">
              <div className="flex items-center justify-between gap-3">
                <label
                  htmlFor="auto-archive-days-input"
                  className="text-xs font-medium text-fg"
                >
                  无活动天数阈值
                </label>
                <div className="flex items-center gap-1.5">
                  <Input
                    ref={daysInputRef}
                    id="auto-archive-days-input"
                    type="number"
                    inputMode="numeric"
                    min={MIN_AUTO_ARCHIVE_DAYS}
                    max={MAX_AUTO_ARCHIVE_DAYS}
                    step={1}
                    data-testid="auto-archive-days-input"
                    value={daysDraft}
                    onChange={(e) => {
                      setDaysDraft(e.target.value);
                      if (feedback) setFeedback(null);
                    }}
                    aria-label="无活动天数阈值"
                    controlSize="xs"
                    className={`font-code w-20 text-right text-xs focus-visible:ring-2 focus-visible:ring-accent ${
                      isDaysValid ? "border-subtle" : "border-diff-del-fg"
                    }`}
                  />
                  <span className="text-[11px] text-fg-secondary">
                    天
                  </span>
                </div>
              </div>
              {!isDaysValid && (
                <div
                  data-testid="auto-archive-days-error"
                  role="alert"
                  className="mt-1.5 text-[11px] text-diff-del-fg"
                >
                  请输入 {MIN_AUTO_ARCHIVE_DAYS} 至 {MAX_AUTO_ARCHIVE_DAYS} 之间的整数天数。
                </div>
              )}
            </div>
          </Card>

          <div
            data-testid="auto-archive-actions-bar"
            className="flex flex-wrap items-center justify-end gap-2"
          >
            <Button
              variant="secondary"
              size="xs"
              data-testid="reset-auto-archive-btn"
              disabled={busy || isDefault}
              onClick={() => void handleResetDefaults()}
              className="px-2.5 py-1.5 text-fg-secondary disabled:opacity-45"
            >
              恢复默认归档
            </Button>
            <Button
              variant="primary"
              size="xs"
              data-testid="save-auto-archive-btn"
              disabled={busy || !hasChanges || !isDaysValid}
              onClick={() => void handleSave()}
              className="px-3 py-1.5 disabled:opacity-45"
            >
              {busy && <Loader2 className="h-3 w-3 animate-spin" />}
              <span>保存归档策略</span>
            </Button>
          </div>

          {feedback && (
            <div
              role="status"
              aria-live="polite"
              data-testid="auto-archive-feedback"
              className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] ${
                feedback.ok
                  ? "border-success/25 bg-status-success-bg text-status-success-fg"
                  : "border-danger/25 bg-status-danger-bg text-danger"
              }`}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                {feedback.ok && <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                <span>{feedback.text}</span>
              </span>
              <button
                type="button"
                aria-label="关闭提示"
                onClick={() => setFeedback(null)}
                className="shrink-0 rounded p-0.5 opacity-75 transition hover:opacity-100"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
