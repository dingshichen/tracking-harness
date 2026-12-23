import React, { useEffect, useState } from "react";
import { CheckCircle2, Loader2, SlidersHorizontal, X } from "lucide-react";
import { isUnifiedDesktopMode, useHarnessStore } from "../../store/useHarnessStore.js";
import { Button } from "../../primitives/index.js";
import { useScopedConfigData } from "../ConfigScopeSwitch.js";
import { CustomizeMemorySection, CustomizeSkillsSection } from "../CustomizeSections.js";
import { LocalProvidersManager } from "../LocalProvidersManager.js";

/**
 * 右侧面板统一标题栏。
 *
 * @author ding.shichen
 */
export const SettingsPanelHeader: React.FC<{
  title: string;
  actions?: React.ReactNode;
}> = ({ title, actions }) => (
  <div className="mb-4 flex items-center justify-between gap-3 border-b border-subtle pb-3">
    <h3 className="text-sm font-semibold text-fg">{title}</h3>
    {actions}
  </div>
);

/**
 * 非中控模式下的独立模型供应商与模型列表管理面板。
 *
 * @author ding.shichen
 */
export const StandaloneProvidersPanel: React.FC<{
  modalOpen: boolean;
  onOpenGateway: () => void;
  highlightedAnchor?: string | null;
}> = ({ modalOpen, onOpenGateway, highlightedAnchor = null }) => {
  const hasSettings = useHarnessStore((s) => Boolean(s.settings));

  if (!hasSettings) {
    return (
      <Button type="button" variant="secondary" size="xs" onClick={onOpenGateway}>
        网关与连接
      </Button>
    );
  }

  return (
    <div
      data-setting-anchor="providers-local-custom"
      className={highlightedAnchor === "providers-local-custom" ? "rounded-xl ring-2 ring-accent/50 transition" : undefined}
    >
      <LocalProvidersManager mode="standalone" modalOpen={modalOpen} />
    </div>
  );
};

/**
 * 上下文压缩策略配置面板。
 *
 * @author ding.shichen
 */
export const CompactionSettingsPanel: React.FC<{
  modalOpen: boolean;
  sectionRef?: React.RefObject<HTMLElement | null>;
  thresholdSliderRef?: React.RefObject<HTMLInputElement | null>;
  highlightedAnchor?: string | null;
}> = ({ modalOpen, sectionRef, thresholdSliderRef, highlightedAnchor = null }) => {
  const { updateSettings } = useHarnessStore();
  const { settings } = useScopedConfigData();
  const [thresholdPctDraft, setThresholdPctDraft] = useState(82);
  const [bufferPctDraft, setBufferPctDraft] = useState(15);
  const [compactionBusy, setCompactionBusy] = useState(false);
  const [compactionFeedback, setCompactionFeedback] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  useEffect(() => {
    if (!compactionFeedback?.ok) return;
    const timer = window.setTimeout(() => {
      setCompactionFeedback(null);
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [compactionFeedback]);

  useEffect(() => {
    if (!modalOpen) {
      setCompactionFeedback(null);
    }
  }, [modalOpen]);

  useEffect(() => {
    if (!settings) return;
    setThresholdPctDraft(Math.round((settings.autocompactThresholdRatio ?? 0.82) * 100));
    setBufferPctDraft(Math.round((settings.autocompactBufferRatio ?? 0.15) * 100));
  }, [
    modalOpen,
    settings?.autocompactThresholdRatio,
    settings?.autocompactBufferRatio
  ]);

  if (!settings) return null;

  const savedThresholdPct = Math.round((settings.autocompactThresholdRatio ?? 0.82) * 100);
  const savedBufferPct = Math.round((settings.autocompactBufferRatio ?? 0.15) * 100);
  const clampedThresholdPct = Number.isFinite(thresholdPctDraft)
    ? Math.min(95, Math.max(40, Math.round(thresholdPctDraft)))
    : savedThresholdPct;
  const clampedBufferPct = Number.isFinite(bufferPctDraft)
    ? Math.min(30, Math.max(5, Math.round(bufferPctDraft)))
    : savedBufferPct;
  const hasCompactionChanges =
    clampedThresholdPct !== savedThresholdPct ||
    clampedBufferPct !== savedBufferPct;
  const isDefaultCompaction =
    clampedThresholdPct === 82 && clampedBufferPct === 15;

  const handleSaveCompactionSettings = async () => {
    setCompactionBusy(true);
    setCompactionFeedback(null);
    try {
      const nextThresholdRatio = Number((clampedThresholdPct / 100).toFixed(2));
      const nextBufferRatio = Number((clampedBufferPct / 100).toFixed(2));
      setThresholdPctDraft(clampedThresholdPct);
      setBufferPctDraft(clampedBufferPct);
      await updateSettings({
        autocompactThresholdRatio: nextThresholdRatio,
        autocompactBufferRatio: nextBufferRatio
      });
      setCompactionFeedback({
        ok: true,
        text: `压缩策略已更新：达到 ${clampedThresholdPct}% 时自动压缩，预留缓冲 ${clampedBufferPct}%。`
      });
    } catch (err) {
      setCompactionFeedback({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setCompactionBusy(false);
    }
  };

  const handleResetCompactionDefaults = async () => {
    setThresholdPctDraft(82);
    setBufferPctDraft(15);
    if (savedThresholdPct === 82 && savedBufferPct === 15) {
      setCompactionFeedback({ ok: true, text: "当前已处于默认阈值（82% / 15%）。" });
      return;
    }
    setCompactionBusy(true);
    setCompactionFeedback(null);
    try {
      await updateSettings({
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15
      });
      setCompactionFeedback({
        ok: true,
        text: "已恢复默认压缩策略（阈值 82% / 预留 15%）。"
      });
    } catch (err) {
      setCompactionFeedback({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setCompactionBusy(false);
    }
  };

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      data-testid="settings-compaction-section"
      data-setting-anchor="session-compaction"
      className={`space-y-3 outline-none ${highlightedAnchor === "session-compaction" ? "rounded-xl p-2 -mx-2 ring-2 ring-accent/50 transition" : ""}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold">
            <SlidersHorizontal className="h-3.5 w-3.5 text-accent" />
            <span>上下文压缩</span>
          </h3>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <button
            type="button"
            disabled={compactionBusy || isDefaultCompaction}
            onClick={() => void handleResetCompactionDefaults()}
            className="whitespace-nowrap rounded-lg px-2.5 py-1.5 text-[11px] font-medium hover:bg-hover disabled:cursor-not-allowed disabled:opacity-45 bg-elevated border border-subtle text-fg-secondary"
          >
            恢复默认
          </button>
          <button
            type="button"
            data-testid="save-compaction-settings-btn"
            disabled={compactionBusy || !hasCompactionChanges}
            onClick={() => void handleSaveCompactionSettings()}
            className="flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-[11px] font-medium text-on-solid disabled:cursor-not-allowed disabled:opacity-45 bg-accent"
          >
            {compactionBusy && <Loader2 className="h-3 w-3 animate-spin" />}
            <span>保存压缩设置</span>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-2 rounded-xl p-3 bg-sidebar border border-subtle">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="compaction-threshold-input"
              className="text-xs font-medium text-fg"
            >
              自动压缩阈值
            </label>
            <div className="flex items-center gap-1">
              <input
                id="compaction-threshold-input"
                type="number"
                aria-label="自动压缩阈值数值（%）"
                min={40}
                max={95}
                step={1}
                value={thresholdPctDraft}
                onChange={(e) => {
                  setThresholdPctDraft(Number(e.target.value));
                  if (compactionFeedback) setCompactionFeedback(null);
                }}
                onBlur={() => setThresholdPctDraft(clampedThresholdPct)}
                className="font-code w-14 rounded-md px-1.5 py-0.5 text-right text-xs outline-none bg-elevated border border-subtle text-fg"
              />
              <span className="font-code text-xs text-fg-muted">%</span>
            </div>
          </div>
          <input
            ref={thresholdSliderRef}
            type="range"
            aria-label="自动压缩阈值（%）"
            min={40}
            max={95}
            step={1}
            value={clampedThresholdPct}
            onChange={(e) => {
              setThresholdPctDraft(Number(e.target.value));
              if (compactionFeedback) setCompactionFeedback(null);
            }}
            className="w-full accent-accent"
          />
          <p className="text-[10.5px] leading-snug text-fg-muted">
            当活跃上下文占用达到 {clampedThresholdPct}% 时自动触发摘要压缩（范围 40%–95%）。
          </p>
        </div>

        <div className="space-y-2 rounded-xl p-3 bg-sidebar border border-subtle">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="compaction-buffer-input"
              className="text-xs font-medium text-fg"
            >
              自动压缩预留缓冲
            </label>
            <div className="flex items-center gap-1">
              <input
                id="compaction-buffer-input"
                type="number"
                aria-label="自动压缩预留缓冲数值（%）"
                min={5}
                max={30}
                step={1}
                value={bufferPctDraft}
                onChange={(e) => {
                  setBufferPctDraft(Number(e.target.value));
                  if (compactionFeedback) setCompactionFeedback(null);
                }}
                onBlur={() => setBufferPctDraft(clampedBufferPct)}
                className="font-code w-14 rounded-md px-1.5 py-0.5 text-right text-xs outline-none bg-elevated border border-subtle text-fg"
              />
              <span className="font-code text-xs text-fg-muted">%</span>
            </div>
          </div>
          <input
            type="range"
            aria-label="自动压缩预留缓冲（%）"
            min={5}
            max={30}
            step={1}
            value={clampedBufferPct}
            onChange={(e) => {
              setBufferPctDraft(Number(e.target.value));
              if (compactionFeedback) setCompactionFeedback(null);
            }}
            className="w-full accent-accent"
          />
          <p className="text-[10.5px] leading-snug text-fg-muted">
            在上下文监控中预留 {clampedBufferPct}% 空间用于摘要生成与回复输出（范围 5%–30%）。
          </p>
        </div>
      </div>

      {clampedThresholdPct + clampedBufferPct > 100 && (
        <div className="rounded-lg px-2.5 py-1.5 text-[11px] bg-sidebar border border-strong text-fg-secondary">
          提示：阈值（{clampedThresholdPct}%）+ 预留缓冲（{clampedBufferPct}%）已超过 100%，建议将阈值调低至 {100 - clampedBufferPct}% 以下，以便在进入预留区前触发自动压缩。
        </div>
      )}

      {compactionFeedback && (
        <div
          role="status"
          aria-live="polite"
          data-testid="compaction-settings-feedback"
          className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] ${
            compactionFeedback.ok
              ? "border-success/25 bg-status-success-bg text-status-success-fg"
              : "border-danger/25 bg-status-danger-bg text-danger"
          }`}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            {compactionFeedback.ok && <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            <span>{compactionFeedback.text}</span>
          </span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => setCompactionFeedback(null)}
            className="shrink-0 rounded p-0.5 opacity-75 transition hover:opacity-100"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      )}
    </section>
  );
};

/**
 * 网关与连接信息面板：中控模式展示只读连接摘要，非中控模式支持手动切换远程网关或守护进程地址。
 *
 * @author ding.shichen
 */
export const GatewayConnectionPanel: React.FC<{
  modalOpen: boolean;
  highlightedAnchor?: string | null;
}> = ({ modalOpen, highlightedAnchor = null }) => {
  const {
    authStatus,
    currentUser,
    activeOrg,
    controlCenterUrl,
    executionMode,
    platformBridge,
    setServerUrl
  } = useHarnessStore();
  const isControlCenterMode = authStatus === "authenticated" && Boolean(currentUser);

  const [gatewayInput, setGatewayInput] = useState("");
  const [gatewayBusy, setGatewayBusy] = useState(false);
  const [gatewayFeedback, setGatewayFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!modalOpen) {
      setGatewayFeedback(null);
    }
  }, [modalOpen]);

  const handleConnectGateway = async () => {
    const url = gatewayInput.trim();
    if (!url) return;
    setGatewayBusy(true);
    setGatewayFeedback(null);
    await setServerUrl(url);
    setGatewayBusy(false);
    const { connected, connectionError } = useHarnessStore.getState();
    if (connected) {
      setGatewayFeedback({ ok: true, text: `已连接到 ${url}` });
      setGatewayInput("");
    } else {
      setGatewayFeedback({ ok: false, text: `连接失败：${connectionError ?? "未知错误"}` });
    }
  };

  if (isControlCenterMode) {
    const isDesktopLocalCapable =
      executionMode === "local-daemon" ||
      isUnifiedDesktopMode({ platformBridge, currentUser, authStatus });
    return (
      <section
        data-testid="settings-gateway-section"
        data-setting-anchor="gateway-connection"
        className={`space-y-2.5 rounded-xl border border-subtle bg-sidebar p-3.5 text-xs ${
          highlightedAnchor === "gateway-connection" ? "ring-2 ring-accent/50 transition" : ""
        }`}
      >
        <div className="font-semibold text-fg">
          {isDesktopLocalCapable
            ? "本地守护进程与中控认证"
            : "中控连接（云端沙箱）"}
        </div>
        <div className="grid grid-cols-1 gap-2 text-[11px] text-fg-secondary sm:grid-cols-2">
          <div>
            所属组织：<strong className="text-fg">{activeOrg?.name}</strong>
          </div>
          {!isDesktopLocalCapable ? (
            <div>
              运行环境：<strong className="text-fg">云端沙箱</strong>
            </div>
          ) : (
            <div>
              运行环境：<strong className="text-fg">本地守护进程</strong>
            </div>
          )}
          <div className="sm:col-span-2 truncate font-code">
            中控地址：{controlCenterUrl}
          </div>
          {isDesktopLocalCapable && (
            <div className="sm:col-span-2 truncate font-code">
              本地守护进程：{platformBridge?.localDaemonUrl || platformBridge?.defaultServerUrl}
            </div>
          )}
        </div>
      </section>
    );
  }

  return (
    <section
      data-testid="settings-gateway-section"
      data-setting-anchor="gateway-connection"
      className={`space-y-2.5 rounded-xl border border-subtle bg-sidebar p-3.5 ${
        highlightedAnchor === "gateway-connection" ? "ring-2 ring-accent/50 transition" : ""
      }`}
    >
      <div className="font-semibold text-fg">连接远程网关 / 本地守护进程</div>
      <div className="flex gap-2">
        <input
          type="text"
          aria-label="网关或本地守护进程地址"
          value={gatewayInput}
          onChange={(e) => {
            setGatewayInput(e.target.value);
            setGatewayFeedback(null);
          }}
          placeholder="http://127.0.0.1:14310 或 https://..."
          className="font-code flex-1 rounded-lg px-2.5 py-1.5 outline-none bg-elevated border border-subtle text-fg"
        />
        <button
          type="button"
          disabled={gatewayBusy}
          onClick={() => void handleConnectGateway()}
          className="rounded-lg px-3 py-1.5 font-medium text-on-solid disabled:opacity-60 bg-accent"
        >
          {gatewayBusy ? "正在连接..." : "连接"}
        </button>
      </div>
      {gatewayFeedback && (
        <div
          role="status"
          className={`text-[12px] ${gatewayFeedback.ok ? "text-fg-secondary" : "text-danger"}`}
        >
          {gatewayFeedback.text}
        </div>
      )}
    </section>
  );
};

/**
 * 设置页内的「指令与记忆」面板：自定义系统指令 + 记忆文件管理。
 *
 * @author ding.shichen
 */
export const InstructionsAndMemoryPanel: React.FC<{
  modalOpen: boolean;
  highlightedAnchor?: string | null;
}> = ({ modalOpen, highlightedAnchor = null }) => {
  const { updateSettings } = useHarnessStore();
  const { settings } = useScopedConfigData();
  const savedInstructions = settings?.systemInstructions ?? "";
  const [instructions, setInstructions] = useState(savedInstructions);
  const [saving, setSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    setInstructions(savedInstructions);
    if (!modalOpen) {
      setSaveFeedback(null);
    }
  }, [modalOpen, savedInstructions]);

  const handleSave = async () => {
    setSaving(true);
    setSaveFeedback(null);
    try {
      await updateSettings({ systemInstructions: instructions });
      setSaveFeedback({ ok: true, text: "已保存" });
    } catch (err) {
      setSaveFeedback({
        ok: false,
        text: `保存失败：${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5" data-testid="settings-instructions-panel">
      <section
        data-testid="settings-instructions-section"
        data-setting-anchor="customize-instructions"
        className={`space-y-2 ${highlightedAnchor === "customize-instructions" ? "rounded-xl p-2 -mx-2 ring-2 ring-accent/50 transition" : ""}`}
      >
        <label
          htmlFor="settings-system-instructions"
          className="block font-semibold text-fg"
        >
          自定义系统指令
        </label>
        <textarea
          id="settings-system-instructions"
          rows={4}
          value={instructions}
          onChange={(e) => {
            setInstructions(e.target.value);
            setSaveFeedback(null);
          }}
          placeholder="定义编码规范、回复风格或领域约束..."
          className="w-full rounded-xl p-3 outline-none bg-composer border border-subtle text-fg"
        />
        <div className="flex items-center justify-end gap-2">
          {saveFeedback && (
            <span
              role="status"
              data-testid="settings-instructions-feedback"
              className={`text-[12px] ${saveFeedback.ok ? "text-fg-secondary" : "text-danger"}`}
            >
              {saveFeedback.text}
            </span>
          )}
          <button
            type="button"
            data-testid="settings-instructions-save-btn"
            disabled={saving || !settings}
            onClick={() => void handleSave()}
            className="rounded-xl px-3 py-1.5 font-medium text-on-solid disabled:opacity-60 bg-accent"
          >
            {saving ? "正在保存..." : "保存指令"}
          </button>
        </div>
      </section>

      <div className="border-t border-subtle pt-4">
        <CustomizeMemorySection modalOpen={modalOpen} highlightedAnchor={highlightedAnchor} />
      </div>
    </div>
  );
};

/**
 * 设置页内的「Skills」面板。
 *
 * @author ding.shichen
 */
export const SkillsSettingsPanel: React.FC<{
  modalOpen: boolean;
  highlightedAnchor?: string | null;
}> = ({ modalOpen, highlightedAnchor = null }) => (
  <div data-testid="settings-skills-section">
    <CustomizeSkillsSection modalOpen={modalOpen} highlightedAnchor={highlightedAnchor} />
  </div>
);
