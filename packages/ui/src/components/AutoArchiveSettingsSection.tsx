import React, { useEffect, useState } from "react";
import { Archive, Loader2 } from "lucide-react";
import {
  DEFAULT_AUTO_ARCHIVE_DAYS,
  MAX_AUTO_ARCHIVE_DAYS,
  MIN_AUTO_ARCHIVE_DAYS,
  normalizeAutoArchiveDays
} from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";

/**
 * Settings 弹窗内的「自动归档策略」分区：
 * 配置超过指定天数无活动时自动归档普通对话，并支持跳过置顶对话。
 *
 * @author ding.shichen
 */
export const AutoArchiveSettingsSection: React.FC<{
  sectionRef?: React.RefObject<HTMLElement | null>;
  daysInputRef?: React.RefObject<HTMLInputElement | null>;
}> = ({ sectionRef, daysInputRef }) => {
  const { settings, settingsModalOpen, updateSettings } = useHarnessStore();
  const savedEnabled = Boolean(settings?.autoArchivePolicy?.enabled);
  const savedDays = normalizeAutoArchiveDays(settings?.autoArchivePolicy?.inactiveDays);
  const savedSkipPinned = settings?.autoArchivePolicy?.skipPinned ?? true;

  const [enabledDraft, setEnabledDraft] = useState(savedEnabled);
  const [daysDraft, setDaysDraft] = useState(String(savedDays));
  const [skipPinnedDraft, setSkipPinnedDraft] = useState(savedSkipPinned);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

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

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      data-testid="settings-auto-archive-section"
      className="space-y-3 pt-4 outline-none"
      style={{ borderTop: "1px solid var(--border-subtle)" }}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-1.5 text-sm font-semibold">
            <Archive className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
            <span>自动归档策略</span>
          </h3>
          <p className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
            超过指定天数无活动的普通对话将在启动或策略保存时自动移入已归档列表，临时会话不参与归档。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            data-testid="reset-auto-archive-btn"
            disabled={busy || isDefault}
            onClick={() => void handleResetDefaults()}
            className="rounded-lg px-2.5 py-1.5 text-[11px] font-medium hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
            style={{
              backgroundColor: "var(--bg-elevated)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-secondary)"
            }}
          >
            恢复默认归档
          </button>
          <button
            type="button"
            data-testid="save-auto-archive-btn"
            disabled={busy || !hasChanges || !isDaysValid}
            onClick={() => void handleSave()}
            className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-medium text-white disabled:cursor-not-allowed disabled:opacity-45"
            style={{ backgroundColor: "var(--accent)" }}
          >
            {busy && <Loader2 className="h-3 w-3 animate-spin" />}
            <span>保存归档策略</span>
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
          <label className="flex cursor-pointer items-start gap-2.5">
            <input
              type="checkbox"
              data-testid="auto-archive-enabled-toggle"
              checked={enabledDraft}
              onChange={(e) => {
                setEnabledDraft(e.target.checked);
                if (feedback) setFeedback(null);
              }}
              className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
            />
            <span className="min-w-0">
              <span className="block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
                超过指定天数无活动自动归档
              </span>
              <span className="mt-0.5 block text-[11px]" style={{ color: "var(--text-muted)" }}>
                开启后可随时在侧栏「已归档」中恢复对话，取消归档后会刷新活跃时间避免立即再次归档。
              </span>
            </span>
          </label>

          <label className="flex cursor-pointer items-center gap-2 pt-1">
            <input
              type="checkbox"
              data-testid="auto-archive-skip-pinned-checkbox"
              checked={skipPinnedDraft}
              onChange={(e) => {
                setSkipPinnedDraft(e.target.checked);
                if (feedback) setFeedback(null);
              }}
              className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
            />
            <span className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
              跳过已置顶对话
            </span>
          </label>
        </div>

        <div
          className="rounded-xl p-3"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: "1px solid var(--border-subtle)"
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="auto-archive-days-input"
              className="text-xs font-medium"
              style={{ color: "var(--text-primary)" }}
            >
              无活动天数阈值
            </label>
            <div className="flex items-center gap-1.5">
              <input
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
                className="font-code w-20 rounded-lg px-2 py-1 text-right text-xs outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  border: isDaysValid
                    ? "1px solid var(--border-subtle)"
                    : "1px solid var(--diff-del-fg)",
                  color: "var(--text-primary)"
                }}
              />
              <span className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                天
              </span>
            </div>
          </div>
          <p className="mt-1.5 text-[11px]" style={{ color: "var(--text-muted)" }}>
            允许范围：{MIN_AUTO_ARCHIVE_DAYS}–{MAX_AUTO_ARCHIVE_DAYS} 天（默认{" "}
            {DEFAULT_AUTO_ARCHIVE_DAYS} 天）。
          </p>
          {!isDaysValid && (
            <div
              data-testid="auto-archive-days-error"
              role="alert"
              className="mt-1.5 text-[11px]"
              style={{ color: "var(--diff-del-fg)" }}
            >
              请输入 {MIN_AUTO_ARCHIVE_DAYS} 至 {MAX_AUTO_ARCHIVE_DAYS} 之间的整数天数。
            </div>
          )}
        </div>
      </div>

      {feedback && (
        <div
          data-testid="auto-archive-feedback"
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
