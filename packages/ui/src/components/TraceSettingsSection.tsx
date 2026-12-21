import React, { useEffect, useState } from "react";
import { Activity, ChevronDown, ChevronRight, Loader2, Trash2 } from "lucide-react";
import {
  DEFAULT_TRACE_AUTO_RESET_HOURS,
  DEFAULT_TRACE_MAX_STORAGE_MB,
  normalizeTracePolicy,
  resolveEffectiveTraceLevel,
  type TraceAutoResetHours
} from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { useScopedConfigData } from "./ConfigScopeSwitch.js";
import { Badge, Button, Card, Select, Switch } from "../primitives/index.js";
import { formatBytesCompact, formatTraceLevelLabel } from "../utils/labels.js";

/**
 * Settings 弹窗内的「执行追踪与分析」分区：
 * 默认常驻「轻量摘要」，支持一键开启「深度追踪」、设置自动回退时长与清理大体积载荷。
 *
 * @author ding.shichen
 */
export const TraceSettingsSection: React.FC<{
  sectionRef?: React.RefObject<HTMLElement | null>;
  embedded?: boolean;
  highlightedAnchor?: string | null;
  collapsible?: boolean;
  expanded?: boolean;
  onExpandedChange?: (next: boolean) => void;
}> = ({
  sectionRef,
  embedded = false,
  highlightedAnchor = null,
  collapsible = false,
  expanded,
  onExpandedChange
}) => {
  const {
    settingsModalOpen,
    traceStorageStats,
    updateSettings,
    loadTraceStorageStats,
    clearTracePayloads
  } = useHarnessStore();
  const { settings, effectiveMode } = useScopedConfigData();

  const [internalExpanded, setInternalExpanded] = useState(false);
  const isExpanded = !collapsible ? true : (expanded ?? internalExpanded);
  const setExpandedState = (next: boolean) => {
    if (onExpandedChange) {
      onExpandedChange(next);
    } else {
      setInternalExpanded(next);
    }
  };

  const [busy, setBusy] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!settingsModalOpen) {
      setFeedback(null);
      return;
    }
    void loadTraceStorageStats();
  }, [settingsModalOpen, effectiveMode, loadTraceStorageStats]);

  if (!settings) return null;

  const policy = normalizeTracePolicy(settings.tracePolicy);
  const effective = resolveEffectiveTraceLevel(policy);
  const isFullEnabled = effective.level === "full" && policy.enabled;

  const handleToggleFullTrace = async (nextEnabled: boolean) => {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      await updateSettings({
        tracePolicy: {
          ...policy,
          enabled: nextEnabled,
          enabledAt: nextEnabled ? new Date().toISOString() : null
        }
      });
      await loadTraceStorageStats();
      setFeedback({
        ok: true,
        text: nextEnabled
          ? `已开启深度追踪（将在新发起的任务中捕获完整提示词与工具输入输出）。`
          : "已切回轻量摘要模式，新任务仅记录调用次数、耗时、Token 与短预览。"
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

  const handleAutoResetChange = async (hours: TraceAutoResetHours) => {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      await updateSettings({
        tracePolicy: {
          ...policy,
          autoResetHours: hours
        }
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

  const handleToggleEchoStdout = async (nextEcho: boolean) => {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      await updateSettings({
        tracePolicy: {
          ...policy,
          echoDetailToStdout: nextEcho
        }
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

  const handleClearPayloads = async () => {
    if (clearing) return;
    setClearing(true);
    setFeedback(null);
    try {
      await clearTracePayloads();
      setFeedback({
        ok: true,
        text: "已清理详细追踪大体积文本，历史耗时与调用次数摘要已保留。"
      });
    } catch (err) {
      setFeedback({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setClearing(false);
    }
  };

  const payloadBytes = traceStorageStats?.payloadBytes ?? 0;
  const maxStorageBytes =
    traceStorageStats?.maxStorageBytes ??
    (policy.maxStorageMb || DEFAULT_TRACE_MAX_STORAGE_MB) * 1024 * 1024;
  const fullSpanCount = traceStorageStats?.fullSpanCount ?? 0;
  const runCount = traceStorageStats?.runCount ?? 0;

  const traceModeLabel = formatTraceLevelLabel(isFullEnabled ? "full" : "summary");
  const autoResetLabel =
    policy.autoResetHours === 0
      ? "保持开启"
      : policy.autoResetHours === 2
        ? "2 小时后自动关闭"
        : policy.autoResetHours === 168
          ? "7 天后自动关闭"
          : "24 小时后自动关闭";
  const traceSummaryExtra = isFullEnabled
    ? autoResetLabel
    : payloadBytes > 0
      ? `已用 ${formatBytesCompact(payloadBytes)}`
      : null;

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      data-testid="settings-trace-section"
      data-setting-anchor="session-trace"
      className={`${
        embedded
          ? "space-y-3 pt-5 outline-none border-t border-subtle"
          : "space-y-3 pt-4 outline-none border-t border-subtle"
      } ${highlightedAnchor === "session-trace" ? "rounded-xl p-2 -mx-2 ring-2 ring-accent/50 transition" : ""}`}
    >
      {collapsible ? (
        <button
          type="button"
          data-testid="settings-trace-toggle"
          aria-expanded={isExpanded}
          aria-controls="settings-trace-panel"
          onClick={() => setExpandedState(!isExpanded)}
          className="flex w-full items-center justify-between gap-3 rounded-lg py-0.5 text-left transition hover:opacity-85"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-fg">
              <Activity className="h-3.5 w-3.5 text-accent" />
              <span>执行追踪与分析</span>
            </h3>
            <span
              data-testid="settings-trace-summary"
              className="inline-flex flex-wrap items-center gap-1.5 text-[11px] font-normal text-fg-muted"
            >
              <Badge
                tone={isFullEnabled ? "accent" : "neutral"}
                size="xs"
                pill
                data-testid="trace-mode-badge"
              >
                {traceModeLabel}
              </Badge>
              {traceSummaryExtra && <span>· {traceSummaryExtra}</span>}
            </span>
          </div>
          {isExpanded ? (
            <ChevronDown className="h-4 w-4 shrink-0 text-fg-muted" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0 text-fg-muted" aria-hidden="true" />
          )}
        </button>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h3 className="flex items-center gap-1.5 text-sm font-semibold">
                <Activity className="h-3.5 w-3.5 text-accent" />
                <span>执行追踪与分析</span>
              </h3>
              <Badge
                tone={isFullEnabled ? "accent" : "neutral"}
                size="xs"
                pill
                data-testid="trace-mode-badge"
              >
                {traceModeLabel}
              </Badge>
            </div>
          </div>
        </div>
      )}

      {isExpanded && (
      <div id="settings-trace-panel" className="space-y-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Card variant="sidebar" padding="sm" className="space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 text-xs font-medium text-fg">开启深度追踪</div>
            <Switch
              checked={isFullEnabled}
              disabled={busy}
              aria-label="开启深度追踪"
              data-testid="trace-full-toggle"
              onCheckedChange={(next) => void handleToggleFullTrace(next)}
            />
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-subtle pt-2.5">
            <label htmlFor="trace-auto-reset-select" className="text-[11px] text-fg-secondary">
              自动关闭保护
            </label>
            <Select
              id="trace-auto-reset-select"
              aria-label="深度追踪自动关闭保护"
              data-testid="trace-auto-reset-select"
              controlSize="xs"
              disabled={busy}
              value={String(policy.autoResetHours ?? DEFAULT_TRACE_AUTO_RESET_HOURS)}
              onChange={(e) =>
                void handleAutoResetChange(Number(e.target.value) as TraceAutoResetHours)
              }
            >
              <option value="2">2 小时后自动关闭</option>
              <option value="24">24 小时后自动关闭</option>
              <option value="168">7 天后自动关闭</option>
              <option value="0">保持开启</option>
            </Select>
          </div>

          {isFullEnabled && effective.expiresAt && (
            <div className="text-[10.5px] text-fg-muted">
              预计自动回退时间：{new Date(effective.expiresAt).toLocaleString("zh-CN")}
            </div>
          )}

          <div className="flex items-center justify-between gap-3 border-t border-subtle pt-2.5">
            <div className="min-w-0 text-[11px] font-medium text-fg">同步输出详情至服务控制台</div>
            <Switch
              checked={Boolean(policy.echoDetailToStdout)}
              disabled={busy}
              aria-label="同步输出详情至服务控制台"
              data-testid="trace-echo-stdout-toggle"
              onCheckedChange={(next) => void handleToggleEchoStdout(next)}
            />
          </div>
        </Card>

        <Card variant="sidebar" padding="sm" className="flex flex-col justify-between space-y-2.5">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-fg">详细载荷存储占用</span>
              <span
                className="font-code text-[11px] text-fg-secondary"
                data-testid="trace-storage-usage-text"
              >
                {formatBytesCompact(payloadBytes)} / {formatBytesCompact(maxStorageBytes)}
              </span>
            </div>
            <p className="text-[11px] text-fg-muted">
              累计 {runCount} 轮执行记录 · {fullSpanCount} 个详细节点
            </p>
            {traceStorageStats?.traceLogPath && (
              <div
                className="font-code truncate rounded-md bg-elevated px-2 py-1 text-[10.5px] text-fg-secondary border border-subtle"
                title={traceStorageStats.traceLogPath}
              >
                服务日志：{traceStorageStats.traceLogPath}
              </div>
            )}
          </div>

          <div className="flex justify-end gap-1.5 pt-1">
            {confirmClear ? (
              <>
                <Button
                  variant="dangerSolid"
                  size="xs"
                  data-testid="clear-trace-payloads-confirm-btn"
                  disabled={clearing}
                  onClick={() => {
                    setConfirmClear(false);
                    void handleClearPayloads();
                  }}
                >
                  确认清理
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={clearing}
                  onClick={() => setConfirmClear(false)}
                >
                  取消
                </Button>
              </>
            ) : (
              <Button
                variant="secondary"
                size="xs"
                data-testid="clear-trace-payloads-btn"
                disabled={clearing || payloadBytes === 0}
                onClick={() => setConfirmClear(true)}
                className="text-fg-secondary disabled:opacity-45"
              >
                {clearing ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Trash2 className="h-3 w-3" />
                )}
                <span>清理详细记录</span>
              </Button>
            )}
          </div>
        </Card>
      </div>

      {feedback && (
        <div
          role="status"
          data-testid="trace-settings-feedback"
          className={`rounded-lg px-2.5 py-1.5 text-[11px] ${
            feedback.ok ? "bg-accent-soft text-fg" : "bg-danger/10 text-diff-del-fg"
          }`}
        >
          {feedback.text}
        </div>
      )}
      </div>
      )}
    </section>
  );
};
