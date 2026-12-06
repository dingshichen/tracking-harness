import React from "react";
import { Check, ChevronRight, Globe, Shield } from "lucide-react";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { ModelCapabilityBadges } from "./ModelMetadataPanel.js";
import { LocalProvidersManager } from "./LocalProvidersManager.js";
import { formatReasoningEffortLabel } from "../utils/labels.js";

/**
 * 中控认证模式下的模型与供应商管理分区：
 * 1) 组织管理员下发的托管模型（Web 与 Desktop 共有，只读展示，经中控网关调用）；
 * 2) 本地直连自定义供应商（仅 Desktop Local Daemon 模式可见，配置存本机 SQLite，直连上游不经过中控）。
 * @author ding.shichen
 */
export const ControlCenterProvidersSection: React.FC<{
  highlightedAnchor?: string | null;
}> = ({ highlightedAnchor = null }) => {
  const {
    executionMode,
    settings,
    effectiveCatalog,
    myUsageDashboard,
    openSettings,
    setActiveModel
  } = useHarnessStore();

  const isLocalDaemon = executionMode === "local-daemon";

  const orgModels = (effectiveCatalog?.models ?? []).filter((m) => m.scope === "org");

  return (
    <div className="space-y-5" data-testid="control-center-providers-section">
      {/* 1. Organization Managed Models (Read-Only, Routed via Control Center Gateway) */}
      <section
        data-setting-anchor="providers-org-models"
        className={`space-y-2.5 ${highlightedAnchor === "providers-org-models" ? "rounded-xl p-2 -mx-2 ring-2 ring-accent/50 transition" : ""}`}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="flex items-center gap-1.5 text-sm font-semibold">
              <Shield className="h-3.5 w-3.5 text-accent" />
              <span>组织托管模型</span>
            </h3>
            <p className="mt-0.5 text-[11px] text-fg-secondary">
              由所属组织统一提供并计量。API Key 加密托管于中控系统，所有请求均通过中控网关路由。
            </p>
          </div>
          {myUsageDashboard && (
            <button
              type="button"
              data-testid="providers-org-usage-pill"
              aria-label="查看近 30 天组织用量与配额"
              title="打开账户与用量面板"
              onClick={() => openSettings("usage")}
              className="font-code inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2.5 py-1 text-[10.5px] transition hover:bg-hover bg-sidebar text-fg-secondary border border-subtle"
            >
              <span>近 30 天组织：{myUsageDashboard.totals.orgTokens.toLocaleString("zh-CN")} Token</span>
              <ChevronRight className="h-3 w-3" />
            </button>
          )}
        </div>

        {orgModels.length === 0 ? (
          <div
            className="rounded-xl px-3.5 py-3 text-[11px] bg-sidebar border border-dashed border-strong text-fg-muted"
          >
            {isLocalDaemon
              ? "暂未向你分配组织模型，请联系组织管理员发布模型，或在下方添加本地直连自定义供应商。"
              : "暂未向你分配组织模型，请联系组织管理员发布模型。"}
          </div>
        ) : (
          <div className="space-y-1.5">
            {orgModels.map((m) => {
              const isActive = settings?.activeModelId === m.id;
              return (
                <div
                  key={m.id}
                  data-testid={`org-model-item-${m.id}`}
                  className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 bg-sidebar border border-subtle"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium">{m.label}</span>
                      <span
                        className="font-code rounded px-1.5 py-0.5 text-[10px] bg-elevated text-fg-secondary"
                      >
                        {m.providerName} · 组织网关
                      </span>
                    </div>
                    <div className="font-code truncate text-[10px] text-fg-muted">
                      {m.modelKey}
                      {m.supportsReasoning ? ` · ${formatReasoningEffortLabel(m.reasoningEffort)}` : ""}
                    </div>
                    <div className="mt-1">
                      <ModelCapabilityBadges
                        supportsVision={m.supportsVision}
                        contextWindowTokens={m.contextWindowTokens}
                        maxOutputTokens={m.maxOutputTokens}
                        supportsReasoning={m.supportsReasoning}
                        supportedReasoningEfforts={m.supportedReasoningEfforts}
                        catalogModelId={m.catalogModelId}
                      />
                    </div>
                  </div>
                  {isActive ? (
                    <span
                      className="flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium bg-accent-soft text-accent"
                    >
                      <Check className="h-3 w-3" />
                      <span>使用中</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void setActiveModel(m.id)}
                      className="shrink-0 rounded-lg px-2.5 py-1 text-[11px] hover:bg-hover bg-elevated text-fg-secondary"
                    >
                      使用
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 1.5 Organization Managed Web Tools (Read-Only, Proxied via Control Center) */}
      {effectiveCatalog?.webTools && (
        <section
          data-testid="org-web-tools-summary"
          data-setting-anchor="providers-org-web-tools"
          className={`space-y-2 pt-3 border-t border-subtle ${highlightedAnchor === "providers-org-web-tools" ? "rounded-xl p-2 -mx-2 ring-2 ring-accent/50 transition" : ""}`}
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="flex items-center gap-1.5 text-sm font-semibold">
                <Globe className="h-3.5 w-3.5 text-accent" />
                <span>组织联网工具</span>
              </h3>
              <p className="mt-0.5 text-[11px] text-fg-secondary">
                由组织中控统一配置并代理执行网页搜索与抓取，无需本地配置任何密钥。
              </p>
            </div>
            <span
              className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium border border-subtle ${effectiveCatalog.webTools.enabled ? "bg-accent-soft" : "bg-sidebar"} ${effectiveCatalog.webTools.enabled ? "text-accent" : "text-fg-muted"}`}
            >
              {effectiveCatalog.webTools.enabled ? "已启用" : "未开启"}
            </span>
          </div>

          <div
            data-testid="org-web-tools-grid"
            className="grid gap-2.5 text-[11px] sm:grid-cols-2"
          >
            <div
              data-testid="org-web-tools-search-card"
              className="flex min-w-0 items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 bg-sidebar border border-subtle"
            >
              <span className="shrink-0 text-fg-secondary">网页搜索</span>
              <span
                title={
                  effectiveCatalog.webTools.searchEnabled
                    ? effectiveCatalog.webTools.searchProviderName || "已开放"
                    : "未开放"
                }
                className={`min-w-0 truncate font-medium ${effectiveCatalog.webTools.searchEnabled ? "text-fg" : "text-fg-muted"}`}
              >
                {effectiveCatalog.webTools.searchEnabled
                  ? effectiveCatalog.webTools.searchProviderName || "已开放"
                  : "未开放"}
              </span>
            </div>
            <div
              data-testid="org-web-tools-fetch-card"
              className="flex min-w-0 items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 bg-sidebar border border-subtle"
            >
              <span className="shrink-0 text-fg-secondary">网页抓取</span>
              <span
                title={
                  effectiveCatalog.webTools.fetchEnabled
                    ? effectiveCatalog.webTools.fetchProviderName || "已开放"
                    : "未开放"
                }
                className={`min-w-0 truncate font-medium ${effectiveCatalog.webTools.fetchEnabled ? "text-fg" : "text-fg-muted"}`}
              >
                {effectiveCatalog.webTools.fetchEnabled
                  ? effectiveCatalog.webTools.fetchProviderName || "已开放"
                  : "未开放"}
              </span>
            </div>
          </div>
        </section>
      )}

      {/* 2. Local Custom Providers (Desktop Local Daemon Only · Direct Upstream Calls) */}
      {isLocalDaemon && settings && (
        <LocalProvidersManager
          mode="control-center-local"
          highlightedAnchor={highlightedAnchor}
        />
      )}
    </div>
  );
};
