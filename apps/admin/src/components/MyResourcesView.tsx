import React, { useEffect, useState } from "react";
import { Cpu, RefreshCw, Shield } from "lucide-react";
import type { EffectiveCatalogResponse } from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button } from "@tracking-harness/ui/primitives";
import {
  formatPermissionModeLabel,
  formatReasoningEffortLabel
} from "../utils/labels.js";
import { PanelCard, StatusBadge } from "./AdminPrimitives.js";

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

  return (
    <div className="space-y-4" data-testid="portal-my-resources-view">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="font-editorial text-xl font-semibold">我的模型与策略</h1>
          <p className="text-xs text-fg-secondary">
            查看当前组织为您授权的托管模型目录与安全策略基线。
          </p>
        </div>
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
        <PanelCard title={`已授权的组织模型 (${catalog?.models.length ?? 0})`}>
          {!catalog || catalog.models.length === 0 ? (
            <div className="py-4 text-center text-xs text-fg-muted">
              暂未分配可用组织模型，请联系组织管理员
            </div>
          ) : (
            <div className="space-y-2">
              {catalog.models.map((m) => (
                <div
                  key={m.id}
                  className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs bg-sidebar"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Cpu className="h-3.5 w-3.5 shrink-0 text-accent" />
                    <div className="min-w-0">
                      <div className="truncate font-medium">{m.label}</div>
                      <div className="font-code truncate text-[11px] text-fg-muted">
                        {m.providerName} · {m.modelKey}
                      </div>
                    </div>
                  </div>
                  <div className="font-code shrink-0 text-[11px] text-fg-secondary">
                    {Math.round(m.contextWindowTokens / 1000)}K · 推理：{formatReasoningEffortLabel(m.reasoningEffort)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </PanelCard>

        <PanelCard title="组织安全策略摘要">
          {catalog ? (
            <div className="space-y-2.5 text-xs">
              <div className="flex items-center justify-between rounded-xl px-3 py-2 bg-sidebar">
                <span className="flex items-center gap-1.5 text-fg-secondary">
                  <Shield className="h-3.5 w-3.5 text-accent" />
                  <span>默认权限模式</span>
                </span>
                <StatusBadge tone="accent" label={formatPermissionModeLabel(catalog.policy.defaultPermissionMode)} />
              </div>
              <div className="flex items-center justify-between rounded-xl px-3 py-2 bg-sidebar">
                <span className="text-fg-secondary">允许权限模式</span>
                <div className="flex flex-wrap gap-1">
                  {catalog.policy.allowedPermissionModes.map((mode) => (
                    <StatusBadge key={mode} tone="neutral" label={formatPermissionModeLabel(mode)} />
                  ))}
                </div>
              </div>
              <div className="rounded-xl px-3 py-2 bg-sidebar">
                <div className="mb-1 text-[11px] text-fg-muted">
                  组织强制禁用工具（不可被个人放行）
                </div>
                {(catalog.policy.deniedTools?.length ?? 0) > 0 ? (
                  <div className="flex flex-wrap gap-1" data-testid="my-resources-denied-tools">
                    {(catalog.policy.deniedTools ?? []).map((pattern) => (
                      <StatusBadge key={pattern} tone="danger" label={pattern} />
                    ))}
                  </div>
                ) : (
                  <span className="text-fg-muted">未配置强制禁用工具</span>
                )}
              </div>
              {catalog.policy.systemInstructionsPrefix && (
                <div className="rounded-xl px-3 py-2 bg-sidebar">
                  <div className="mb-1 text-[11px] text-fg-muted">
                    组织统一系统指令前缀
                  </div>
                  <div className="font-code text-[11px] whitespace-pre-wrap">
                    {catalog.policy.systemInstructionsPrefix}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="py-4 text-center text-xs text-fg-muted">
              暂无策略信息
            </div>
          )}
        </PanelCard>
      </div>
    </div>
  );
};
