import React, { useState } from "react";
import {
  AlertCircle,
  BookOpen,
  Eye,
  FileText,
  Loader2,
  RefreshCw,
  Send,
  Sparkles,
  X
} from "lucide-react";
import type {
  McpDiscoveredPromptSummary,
  McpDiscoveredResourceSummary,
  McpResourceContentBlock,
  McpServerConfig
} from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";

export interface McpCapabilitiesPanelProps {
  server: McpServerConfig;
  compact?: boolean;
  onPromptApplied?: () => void;
}

/**
 * 展示单个 MCP 连接器已发现的 Resources 与 Prompts，并提供资源按需预览及 Prompt 一键应用能力。
 * @author ding.shichen
 */
export const McpCapabilitiesPanel: React.FC<McpCapabilitiesPanelProps> = ({
  server,
  compact = false,
  onPromptApplied
}) => {
  const {
    executionMode,
    mcpCapabilitiesByServer,
    mcpCapabilitiesLoadingByServer,
    loadMcpCapabilities,
    readMcpResource,
    applyMcpPrompt,
    showToast
  } = useHarnessStore();
  const isCloudMode = executionMode === "cloud";

  const snapshot = mcpCapabilitiesByServer[server.id];
  const loading = Boolean(mcpCapabilitiesLoadingByServer[server.id]);

  const [activePromptName, setActivePromptName] = useState<string | null>(null);
  const [promptArgsDraft, setPromptArgsDraft] = useState<Record<string, string>>({});
  const [promptError, setPromptError] = useState<string | null>(null);
  const [applyingPromptKey, setApplyingPromptKey] = useState<string | null>(null);

  const [previewUri, setPreviewUri] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewBlocks, setPreviewBlocks] = useState<McpResourceContentBlock[] | null>(null);

  const resources = snapshot?.resources ?? [];
  const prompts = snapshot?.prompts ?? [];
  const hasAnyError = Boolean(
    snapshot?.error || snapshot?.resourcesError || snapshot?.promptsError
  );
  const isEmpty = !loading && snapshot && resources.length === 0 && prompts.length === 0 && !hasAnyError;

  const handleRefresh = async () => {
    try {
      await loadMcpCapabilities(server.id, true);
    } catch {
      // 错误状态已由 store 写入 snapshot.error
    }
  };

  const handlePreviewResource = async (res: McpDiscoveredResourceSummary) => {
    if (previewUri === res.uri && !previewLoading) {
      setPreviewUri(null);
      setPreviewBlocks(null);
      setPreviewError(null);
      return;
    }
    setPreviewUri(res.uri);
    setPreviewLoading(true);
    setPreviewError(null);
    setPreviewBlocks(null);
    try {
      const result = await readMcpResource(server.id, res.uri);
      setPreviewBlocks(result.contents);
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleTriggerPrompt = async (
    prompt: McpDiscoveredPromptSummary,
    mode: "fill" | "send",
    explicitArgs?: Record<string, string>
  ) => {
    const hasArgs = prompt.arguments.length > 0;
    if (hasArgs && explicitArgs === undefined) {
      setActivePromptName((prev) => (prev === prompt.name ? null : prompt.name));
      setPromptArgsDraft((prev) => {
        const next: Record<string, string> = {};
        for (const arg of prompt.arguments) {
          next[arg.name] = prev[arg.name] ?? "";
        }
        return next;
      });
      setPromptError(null);
      return;
    }

    if (hasArgs) {
      const missing = prompt.arguments.filter(
        (arg) => arg.required && !(explicitArgs?.[arg.name] ?? "").trim()
      );
      if (missing.length > 0) {
        setPromptError(`请填写必填参数：${missing.map((a) => a.name).join("、")}`);
        return;
      }
    }

    const filteredArgs: Record<string, string> = {};
    if (explicitArgs) {
      for (const [k, v] of Object.entries(explicitArgs)) {
        if (v !== "") {
          filteredArgs[k] = v;
        }
      }
    }

    setPromptError(null);
    setApplyingPromptKey(`${prompt.name}:${mode}`);
    try {
      await applyMcpPrompt({
        serverId: server.id,
        name: prompt.name,
        displayName: prompt.title || prompt.name,
        ...(Object.keys(filteredArgs).length > 0 ? { arguments: filteredArgs } : {}),
        mode
      });
      setActivePromptName(null);
      onPromptApplied?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setPromptError(msg);
      showToast(`应用提示词失败：${msg}`);
    } finally {
      setApplyingPromptKey(null);
    }
  };

  return (
    <div
      data-testid={compact ? `inspector-mcp-capabilities-${server.id}` : `mcp-capabilities-${server.id}`}
      className={`space-y-2 rounded-lg border border-subtle bg-elevated ${
        compact ? "p-2 text-[11px]" : "p-2.5 text-[11px]"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-fg-secondary">
          <BookOpen className="h-3 w-3 shrink-0 text-accent" />
          <span className="truncate">
            资源与提示词
            {snapshot
              ? ` · ${resources.length} 资源 / ${prompts.length} 提示词`
              : ""}
          </span>
        </div>
        <button
          type="button"
          title="刷新资源与提示词"
          aria-label={`${isCloudMode ? "刷新连接" : "刷新连接器"} ${server.name} 的资源与提示词`}
          disabled={loading || !server.enabled}
          onClick={() => void handleRefresh()}
          className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] hover:bg-hover disabled:opacity-50 text-fg-secondary"
        >
          {loading ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <RefreshCw className="h-3 w-3" />
          )}
          <span>刷新</span>
        </button>
      </div>

      {loading && !snapshot && (
        <div className="flex items-center gap-1.5 py-1 text-fg-muted">
          <Loader2 className="h-3 w-3 animate-spin" />
          <span>正在加载...</span>
        </div>
      )}

      {snapshot?.error && (
        <div
          role="alert"
          data-testid={`mcp-cap-error-${server.id}`}
          className="flex items-start gap-1.5 rounded-md bg-status-danger-bg px-2 py-1.5 text-status-danger-fg"
        >
          <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
          <span className="min-w-0 break-words">{snapshot.error}</span>
        </div>
      )}

      {snapshot?.resourcesError && (
        <div
          role="alert"
          data-testid={`mcp-resources-error-${server.id}`}
          className="flex items-start gap-1.5 rounded-md bg-status-danger-bg px-2 py-1.5 text-status-danger-fg"
        >
          <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
          <span className="min-w-0 break-words">资源加载失败：{snapshot.resourcesError}</span>
        </div>
      )}

      {resources.length > 0 && (
        <div className="space-y-1">
          <div className="text-[10.5px] font-semibold text-fg-secondary">
            资源（{resources.length}）
          </div>
          <div className="space-y-1">
            {resources.map((res) => {
              const isPreviewOpen = previewUri === res.uri;
              return (
                <div
                  key={res.uri}
                  data-testid={`mcp-resource-item-${server.id}`}
                  className="rounded-md border border-subtle bg-sidebar px-2 py-1.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1">
                        <FileText className="h-3 w-3 shrink-0 text-fg-muted" />
                        <span className="truncate font-medium text-fg">
                          {res.title || res.name}
                        </span>
                        {res.isTemplate && (
                          <span className="rounded bg-elevated px-1 py-0.5 text-[9.5px] text-fg-muted border border-subtle">
                            模板
                          </span>
                        )}
                      </div>
                      <div
                        title={res.uri}
                        className="font-code mt-0.5 truncate text-[10px] text-fg-muted"
                      >
                        {res.uri}
                      </div>
                      {res.description && (
                        <div className="mt-0.5 line-clamp-2 text-[10.5px] text-fg-secondary">
                          {res.description}
                        </div>
                      )}
                    </div>
                    {!res.isTemplate && (
                      <button
                        type="button"
                        aria-label={`预览资源 ${res.title || res.name}`}
                        onClick={() => void handlePreviewResource(res)}
                        className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] hover:bg-hover bg-elevated text-fg-secondary border border-subtle"
                      >
                        {isPreviewOpen ? (
                          <X className="h-2.5 w-2.5" />
                        ) : (
                          <Eye className="h-2.5 w-2.5" />
                        )}
                        <span>{isPreviewOpen ? "收起" : "查看"}</span>
                      </button>
                    )}
                  </div>

                  {isPreviewOpen && (
                    <div
                      data-testid={`mcp-resource-preview-${server.id}`}
                      className="mt-1.5 rounded border border-subtle bg-canvas p-2 text-[10.5px]"
                    >
                      {previewLoading ? (
                        <div className="flex items-center gap-1 text-fg-muted">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          <span>正在读取...</span>
                        </div>
                      ) : previewError ? (
                        <div className="text-status-danger-fg break-words">{previewError}</div>
                      ) : previewBlocks && previewBlocks.length > 0 ? (
                        <div className="space-y-1.5">
                          {previewBlocks.map((block, idx) =>
                            typeof block.text === "string" ? (
                              <pre
                                key={`${block.uri}-${idx}`}
                                className="font-code max-h-32 overflow-y-auto whitespace-pre-wrap break-words text-[10px] text-fg"
                              >
                                {block.text.length > 800
                                  ? `${block.text.slice(0, 800)}...`
                                  : block.text}
                              </pre>
                            ) : (
                              <div
                                key={`${block.uri}-${idx}`}
                                className="text-[10px] text-fg-muted"
                              >
                                二进制资源（{block.mimeType ?? "未知类型"} · {block.sizeBytes ?? 0} B）
                              </div>
                            )
                          )}
                        </div>
                      ) : (
                        <div className="text-fg-muted">暂无内容</div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {snapshot?.promptsError && (
        <div
          role="alert"
          data-testid={`mcp-prompts-error-${server.id}`}
          className="flex items-start gap-1.5 rounded-md bg-status-danger-bg px-2 py-1.5 text-status-danger-fg"
        >
          <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
          <span className="min-w-0 break-words">提示词加载失败：{snapshot.promptsError}</span>
        </div>
      )}

      {prompts.length > 0 && (
        <div className="space-y-1">
          <div className="text-[10.5px] font-semibold text-fg-secondary">
            提示词（{prompts.length}）
          </div>
          <div className="space-y-1">
            {prompts.map((prompt) => {
              const hasArgs = prompt.arguments.length > 0;
              const isArgsOpen = activePromptName === prompt.name;
              const busyFill = applyingPromptKey === `${prompt.name}:fill`;
              const busySend = applyingPromptKey === `${prompt.name}:send`;
              const anyBusy = busyFill || busySend;

              return (
                <div
                  key={prompt.name}
                  data-testid={`mcp-prompt-item-${server.id}-${prompt.name}`}
                  className="rounded-md border border-subtle bg-sidebar px-2 py-1.5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1">
                        <Sparkles className="h-3 w-3 shrink-0 text-accent" />
                        <span className="truncate font-medium text-fg">
                          {prompt.title || prompt.name}
                        </span>
                        {hasArgs && (
                          <span className="font-code rounded bg-elevated px-1 py-0.5 text-[9.5px] text-fg-muted border border-subtle">
                            {prompt.arguments.length} 个参数
                          </span>
                        )}
                      </div>
                      {prompt.description && (
                        <div className="mt-0.5 line-clamp-2 text-[10.5px] text-fg-secondary">
                          {prompt.description}
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {hasArgs ? (
                        <button
                          type="button"
                          aria-label={`配置并应用提示词 ${prompt.name}`}
                          disabled={!server.enabled || anyBusy}
                          onClick={() => void handleTriggerPrompt(prompt, "fill")}
                          className="rounded px-2 py-0.5 text-[10.5px] font-medium hover:bg-hover bg-elevated text-accent border border-subtle disabled:opacity-50"
                        >
                          {isArgsOpen ? "收起" : "应用"}
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            data-testid={`mcp-prompt-fill-${server.id}-${prompt.name}`}
                            aria-label={`将提示词 ${prompt.name} 填入输入框`}
                            disabled={!server.enabled || anyBusy}
                            onClick={() => void handleTriggerPrompt(prompt, "fill", {})}
                            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10.5px] font-medium hover:bg-hover bg-elevated text-fg border border-subtle disabled:opacity-50"
                          >
                            {busyFill && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
                            <span>填入输入框</span>
                          </button>
                          <button
                            type="button"
                            data-testid={`mcp-prompt-send-${server.id}-${prompt.name}`}
                            aria-label={`应用并发送提示词 ${prompt.name}`}
                            disabled={!server.enabled || anyBusy}
                            onClick={() => void handleTriggerPrompt(prompt, "send", {})}
                            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10.5px] font-medium text-on-solid bg-accent disabled:opacity-50"
                          >
                            {busySend ? (
                              <Loader2 className="h-2.5 w-2.5 animate-spin" />
                            ) : (
                              <Send className="h-2.5 w-2.5" />
                            )}
                            <span>发送</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {hasArgs && isArgsOpen && (
                    <div className="mt-2 space-y-1.5 border-t border-subtle pt-1.5">
                      {prompt.arguments.map((arg) => (
                        <div key={arg.name} className="space-y-0.5">
                          <label className="block text-[10px] text-fg-secondary">
                            <span className="font-code">{arg.name}</span>
                            {arg.required && <span className="text-status-danger-fg"> *</span>}
                            {arg.description ? ` · ${arg.description}` : ""}
                          </label>
                          <input
                            type="text"
                            aria-label={`提示词 ${prompt.name} 参数 ${arg.name}`}
                            placeholder={arg.description || arg.name}
                            value={promptArgsDraft[arg.name] ?? ""}
                            onChange={(e) => {
                              const val = e.target.value;
                              setPromptArgsDraft((prev) => ({ ...prev, [arg.name]: val }));
                              if (promptError) setPromptError(null);
                            }}
                            className="w-full rounded border border-subtle bg-canvas px-2 py-1 text-[11px] text-fg outline-none"
                          />
                        </div>
                      ))}

                      {promptError && (
                        <div className="text-[10.5px] text-status-danger-fg">{promptError}</div>
                      )}

                      <div className="flex flex-wrap items-center justify-end gap-1.5 pt-0.5">
                        <button
                          type="button"
                          aria-label={`取消参数填写 ${prompt.name}`}
                          onClick={() => {
                            setActivePromptName(null);
                            setPromptError(null);
                          }}
                          className="rounded px-2 py-0.5 text-[10.5px] hover:bg-hover text-fg-secondary"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          data-testid={`mcp-prompt-fill-${server.id}-${prompt.name}`}
                          aria-label={`将提示词 ${prompt.name} 填入输入框`}
                          disabled={!server.enabled || anyBusy}
                          onClick={() => void handleTriggerPrompt(prompt, "fill", promptArgsDraft)}
                          className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10.5px] font-medium hover:bg-hover bg-elevated text-fg border border-subtle disabled:opacity-50"
                        >
                          {busyFill && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
                          <span>填入输入框</span>
                        </button>
                        <button
                          type="button"
                          data-testid={`mcp-prompt-send-${server.id}-${prompt.name}`}
                          aria-label={`应用并发送提示词 ${prompt.name}`}
                          disabled={!server.enabled || anyBusy}
                          onClick={() => void handleTriggerPrompt(prompt, "send", promptArgsDraft)}
                          className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10.5px] font-medium text-on-solid bg-accent disabled:opacity-50"
                        >
                          {busySend ? (
                            <Loader2 className="h-2.5 w-2.5 animate-spin" />
                          ) : (
                            <Send className="h-2.5 w-2.5" />
                          )}
                          <span>发送</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {isEmpty && (
        <div className="py-0.5 text-[10.5px] text-fg-muted">暂无可用资源或提示词</div>
      )}
    </div>
  );
};
