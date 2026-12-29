import React, { useEffect, useState } from "react";
import { Cpu, RefreshCw, Shield } from "lucide-react";
import type { EffectiveCatalogResponse } from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button } from "@tracking-harness/ui/primitives";
import { formatPermissionModeLabel } from "../utils/labels.js";
import { PanelCard, StatusBadge } from "./AdminPrimitives.js";
import { ModelSpecSummary } from "./ModelSpecSummary.js";

/**
 * 面向所有登录用户的「我的可用组织模型与安全策略」自助视图。
 * @author ding.shichen
 */
export const MyResourcesView: React.FC<{
  client: AdminControlCenterClient;
}> = ({ client }) => {
  const [catalog, setCatalog] = useState<EffectiveCatalogResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const cat = await client.getMyCatalog();
      setCatalog(cat);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const models = catalog?.models;
  const deniedTools = catalog?.policy.deniedTools ?? [];
  const systemInstructions = catalog?.policy.systemInstructionsPrefix?.trim() ?? "";

  return (
    <div className="space-y-4" data-testid="portal-my-resources-view">
      <div className="flex items-center justify-between">
        <h1 className="font-editorial text-xl font-semibold">我的模型与策略</h1>
        <Button
          variant="secondary"
          size="md"
          onClick={() => void load()}
          className="px-3 py-1.5 font-normal"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>刷新</span>
        </Button>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <PanelCard
          title={models?.length ? `已授权的组织模型（${models.length}）` : "已授权的组织模型"}
        >
          {models?.length ? (
            <div data-testid="my-resources-models-list" className="divide-y divide-subtle">
              {models.map((m) => (
                <div
                  key={m.id}
                  data-testid={`my-resources-model-row-${m.id}`}
                  className="space-y-1.5 py-3 text-xs first:pt-0 last:pb-0"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Cpu className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-medium text-fg">{m.label}</span>
                        <span className="font-code truncate text-[11px] text-fg-muted">
                          {m.providerName} · {m.modelKey}
                        </span>
                      </div>
                    </div>
                  </div>
                  <ModelSpecSummary
                    surface="card"
                    inputModalities={m.inputModalities}
                    outputModalities={m.outputModalities}
                    supportsVision={m.supportsVision}
                    supportsImageGeneration={m.supportsImageGeneration}
                    supportsVideoGeneration={m.supportsVideoGeneration}
                    supportsReasoning={m.supportsReasoning}
                    supportedReasoningEfforts={m.supportedReasoningEfforts}
                    defaultReasoningEffort={m.supportsReasoning ? m.reasoningEffort : null}
                    contextWindowTokens={m.contextWindowTokens}
                    maxOutputTokens={m.maxOutputTokens}
                  />
                </div>
              ))}
            </div>
          ) : (
            <div
              data-testid="my-resources-models-empty"
              className="flex flex-col items-center justify-center gap-2 py-8 text-center text-xs"
            >
              {loading && !catalog ? (
                <span className="text-fg-muted">加载中...</span>
              ) : (
                <>
                  <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-sidebar text-fg-muted">
                    <Cpu className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <div className="font-medium text-fg">暂未获得组织模型授权</div>
                  <p className="max-w-xs text-[11px] leading-relaxed text-fg-muted">
                    可联系组织管理员为你分配模型权限，或在工作台设置中配置个人 BYOK 供应商。
                  </p>
                </>
              )}
            </div>
          )}
        </PanelCard>

        <PanelCard title="组织安全策略摘要">
          {catalog ? (() => {
            const defaultMode = catalog.policy.defaultPermissionMode;
            const allowedModes = catalog.policy.allowedPermissionModes;
            const hasBypassRisk =
              allowedModes.includes("bypass_permissions") && defaultMode !== "bypass_permissions";
            const secondaryModes = allowedModes.filter(
              (mode) => mode !== defaultMode && mode !== "bypass_permissions"
            );

            return (
              <dl
                data-testid="my-resources-policy-list"
                className="divide-y divide-subtle text-xs"
              >
                <div
                  data-testid="my-resources-permission-modes"
                  className="flex flex-col gap-2 py-3 first:pt-0 sm:flex-row sm:items-start sm:justify-between"
                >
                  <dt className="flex shrink-0 items-center gap-1.5 text-fg-secondary">
                    <Shield className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                    <span>允许权限模式</span>
                  </dt>
                  <dd className="flex flex-col items-start gap-1.5 sm:items-end">
                    <div className="flex flex-wrap items-center gap-1.5 sm:justify-end">
                      <StatusBadge
                        tone={defaultMode === "bypass_permissions" ? "danger" : "accent"}
                        label={`${formatPermissionModeLabel(defaultMode)}（默认）`}
                      />
                      {hasBypassRisk && (
                        <StatusBadge
                          tone="danger"
                          label={formatPermissionModeLabel("bypass_permissions")}
                        />
                      )}
                    </div>
                    {secondaryModes.length > 0 && (
                      <div
                        data-testid="my-resources-secondary-modes"
                        className="text-[11px] text-fg-secondary sm:text-right"
                      >
                        其他允许：{secondaryModes.map((m) => formatPermissionModeLabel(m)).join(" · ")}
                      </div>
                    )}
                  </dd>
                </div>

                <div
                  data-testid="my-resources-denied-tools-row"
                  className="flex flex-col gap-1.5 py-3 sm:flex-row sm:items-start sm:justify-between"
                >
                  <dt className="shrink-0 text-fg-secondary">强制禁用工具</dt>
                  <dd className="sm:text-right">
                    {deniedTools.length > 0 ? (
                      <div
                        className="flex flex-wrap gap-1 sm:justify-end"
                        data-testid="my-resources-denied-tools"
                      >
                        {deniedTools.map((pattern) => (
                          <StatusBadge key={pattern} tone="danger" label={pattern} />
                        ))}
                      </div>
                    ) : (
                      <span
                        data-testid="my-resources-denied-tools-empty"
                        className="text-fg-muted"
                      >
                        未限制
                      </span>
                    )}
                  </dd>
                </div>

                <div
                  data-testid="my-resources-system-instructions-row"
                  className="flex flex-col gap-1.5 py-3 last:pb-0 sm:flex-row sm:items-start sm:justify-between"
                >
                  <dt className="shrink-0 text-fg-secondary">统一系统指令</dt>
                  <dd className="min-w-0 sm:max-w-[70%] sm:text-right">
                    {systemInstructions ? (
                      <div
                        data-testid="my-resources-system-instructions"
                        className="font-code border-l-2 border-subtle pl-2.5 text-left text-[11px] whitespace-pre-wrap text-fg"
                      >
                        {systemInstructions}
                      </div>
                    ) : (
                      <span
                        data-testid="my-resources-system-instructions-empty"
                        className="text-fg-muted"
                      >
                        未配置
                      </span>
                    )}
                  </dd>
                </div>
              </dl>
            );
          })() : (
            <div className="py-8 text-center text-xs text-fg-muted">
              {loading ? "加载中..." : "暂无组织安全策略信息"}
            </div>
          )}
        </PanelCard>
      </div>
    </div>
  );
};
