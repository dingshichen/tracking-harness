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
  const deniedTools = catalog?.policy.deniedTools;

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
        <PanelCard title={models?.length ? `已授权的组织模型 (${models.length})` : "已授权的组织模型"}>
          {models?.length ? (
            <div className="space-y-2">
              {models.map((m) => (
                <div
                  key={m.id}
                  className="space-y-1.5 rounded-xl bg-sidebar px-3 py-2.5 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Cpu className="h-3.5 w-3.5 shrink-0 text-accent" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-medium">{m.label}</span>
                        <span className="font-code truncate text-[11px] text-fg-muted">
                          {m.providerName} · {m.modelKey}
                        </span>
                      </div>
                    </div>
                  </div>
                  <ModelSpecSummary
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
              className="py-3 text-xs text-fg-muted"
            >
              {loading && !catalog ? "加载中..." : "暂未获得组织模型授权"}
            </div>
          )}
        </PanelCard>

        <PanelCard title="组织安全策略摘要">
          {catalog ? (
            <div className="space-y-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-sidebar px-3 py-2.5">
                <span className="flex shrink-0 items-center gap-1.5 text-fg-secondary">
                  <Shield className="h-3.5 w-3.5 text-accent" />
                  <span>允许权限模式</span>
                </span>
                <div className="flex flex-wrap justify-end gap-1.5">
                  {catalog.policy.allowedPermissionModes.map((mode) => {
                    const isDefault = mode === catalog.policy.defaultPermissionMode;
                    return (
                      <StatusBadge
                        key={mode}
                        tone={isDefault ? "accent" : "neutral"}
                        label={
                          isDefault
                            ? `${formatPermissionModeLabel(mode)}（默认）`
                            : formatPermissionModeLabel(mode)
                        }
                      />
                    );
                  })}
                </div>
              </div>
              {deniedTools?.length ? (
                <div className="rounded-xl px-3 py-2 bg-sidebar">
                  <div className="mb-1 text-[11px] text-fg-muted">
                    组织强制禁用工具（不可被个人放行）
                  </div>
                  <div className="flex flex-wrap gap-1" data-testid="my-resources-denied-tools">
                    {deniedTools.map((pattern) => (
                      <StatusBadge key={pattern} tone="danger" label={pattern} />
                    ))}
                  </div>
                </div>
              ) : null}
              {catalog.policy.systemInstructionsPrefix && (
                <div className="rounded-xl px-3 py-2 bg-sidebar">
                  <div className="mb-1 text-[11px] text-fg-muted">
                    组织统一系统指令
                  </div>
                  <div className="font-code text-[11px] whitespace-pre-wrap">
                    {catalog.policy.systemInstructionsPrefix}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="py-3 text-xs text-fg-muted">
              {loading ? "加载中..." : "暂无组织安全策略信息"}
            </div>
          )}
        </PanelCard>
      </div>
    </div>
  );
};
