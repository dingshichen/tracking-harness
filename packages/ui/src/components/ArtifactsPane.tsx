import React, { useEffect, useRef, useState } from "react";
import { Check, Code, Copy, Download, Eye, FolderDown, Loader2, Share2, X } from "lucide-react";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { buildArtifactExportFileName } from "../utils/artifact-export.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";
import { CodeBlock, MarkdownContent } from "./MarkdownContent.js";

export const ArtifactsPane: React.FC = () => {
  const {
    authStatus,
    artifacts,
    activeArtifactId,
    openArtifact,
    openShareModal,
    insertIntoComposer,
    saveArtifactToWorkspace,
    showToast,
    theme
  } = useHarnessStore();
  const [tab, setTab] = useState<"preview" | "code">("preview");
  const [copied, setCopied] = useState(false);
  const [savingWorkspace, setSavingWorkspace] = useState(false);
  const [savedWorkspace, setSavedWorkspace] = useState(false);
  const ctxMenu = useOptionalContextMenu();
  const copiedTimerRef = useRef<number | null>(null);
  const savedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    };
  }, []);

  const active =
    artifacts.find((a) => a.artifactId === activeArtifactId) ??
    artifacts[artifacts.length - 1];
  if (!active || !activeArtifactId) return null;

  const versions = artifacts
    .filter((a) => a.title === active.title)
    .slice()
    .sort((a, b) => a.version - b.version);

  const versionCounts = new Map<number, number>();
  for (const item of versions) {
    versionCounts.set(item.version, (versionCounts.get(item.version) ?? 0) + 1);
  }
  const versionSeen = new Map<string, number>();
  const formatVersionLabel = (v: (typeof versions)[number]): string => {
    if ((versionCounts.get(v.version) ?? 0) <= 1) {
      return `v${v.version}`;
    }
    const kindKey = `${v.version}:${v.kind}`;
    const seenIdx = (versionSeen.get(kindKey) ?? 0) + 1;
    versionSeen.set(kindKey, seenIdx);
    const sameKindCount = versions.filter(
      (item) => item.version === v.version && item.kind === v.kind
    ).length;
    return sameKindCount > 1 ? `v${v.version} (${v.kind} #${seenIdx})` : `v${v.version} (${v.kind})`;
  };

  const handleCopy = async () => {
    await navigator.clipboard?.writeText(active.content);
    setCopied(true);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
  };

  const handleDownload = () => {
    const fileName = buildArtifactExportFileName(active);
    const blob = new Blob([active.content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    link.click();
    URL.revokeObjectURL(url);
  };

  const handleSaveToWorkspace = async () => {
    if (savingWorkspace) return;
    setSavingWorkspace(true);
    try {
      await saveArtifactToWorkspace(active);
      setSavedWorkspace(true);
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
      savedTimerRef.current = window.setTimeout(() => setSavedWorkspace(false), 1500);
    } catch {
      // 错误提示已由 store saveArtifactToWorkspace 统一抛出 Toast
    } finally {
      setSavingWorkspace(false);
    }
  };

  return (
    <section
      aria-label="产物预览"
      onContextMenu={(e) => {
        if (!ctxMenu) return;
        const selected = window.getSelection()?.toString().trim() ?? "";
        ctxMenu.openContextMenu(e, [
          ...(selected
            ? [
                {
                  id: "art-copy-sel",
                  label: "复制选中内容",
                  shortcut: "Ctrl+C",
                  onSelect: () => {
                    void copyTextToClipboard(selected, showToast);
                  }
                },
                {
                  id: "art-quote-sel",
                  label: "引用到输入框",
                  onSelect: () => {
                    insertIntoComposer(`> ${selected.replace(/\n/g, "\n> ")}\n\n`, "append");
                  }
                },
                { id: "art-div-sel", type: "divider" as const }
              ]
            : []),
          {
            id: "art-copy",
            label: "复制产物内容",
            onSelect: () => {
              void handleCopy();
            }
          },
          {
            id: "art-save-workspace",
            label: "保存到工作区文件",
            onSelect: () => {
              void handleSaveToWorkspace();
            }
          },
          {
            id: "art-export",
            label: "导出产物文件",
            onSelect: handleDownload
          },
          {
            id: "art-toggle-tab",
            label: tab === "preview" ? "切换到源码视图" : "切换到预览视图",
            onSelect: () => setTab((cur) => (cur === "preview" ? "code" : "preview"))
          },
          { id: "art-div-1", type: "divider" },
          {
            id: "art-close",
            label: "关闭产物面板",
            onSelect: () => openArtifact(null)
          }
        ]);
      }}
      className="@container flex h-full w-[44%] min-w-0 max-w-full flex-col"
      style={{
        backgroundColor: "var(--bg-elevated)",
        borderLeft: "1px solid var(--border-subtle)"
      }}
    >
      <header
        data-testid="artifact-pane-header"
        className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-x-1.5 gap-y-1 px-2.5 py-1 @[350px]:h-11 @[350px]:flex-nowrap @[350px]:py-0"
        style={{ borderBottom: "1px solid var(--border-subtle)" }}
      >
        <div className="flex min-w-[min(100%,150px)] flex-1 items-center gap-1.5 @[350px]:min-w-0">
          <span
            role="heading"
            aria-level={2}
            aria-label={active.title}
            title={active.title}
            data-testid="artifact-header-title"
            className="min-w-0 truncate text-[13px] font-medium"
          >
            {active.title}
          </span>
          {versions.length > 1 && (
            <select
              aria-label="产物版本"
              value={active.artifactId}
              onChange={(e) => openArtifact(e.target.value)}
              className="shrink-0 rounded px-1.5 py-0.5 text-xs"
              style={{ backgroundColor: "var(--bg-hover)" }}
            >
              {versions.map((v) => (
                <option key={v.artifactId} value={v.artifactId}>
                  {formatVersionLabel(v)}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <div
            className="mr-0.5 flex shrink-0 rounded-lg p-0.5 text-[11px]"
            style={{ backgroundColor: "var(--bg-hover)" }}
          >
            <button
              type="button"
              aria-pressed={tab === "preview"}
              onClick={() => setTab("preview")}
              className="flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5"
              style={{
                backgroundColor: tab === "preview" ? "var(--bg-elevated)" : "transparent"
              }}
            >
              <Eye className="hidden h-3 w-3 2xl:inline" />
              <span>预览</span>
            </button>
            <button
              type="button"
              aria-pressed={tab === "code"}
              onClick={() => setTab("code")}
              className="flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5"
              style={{
                backgroundColor: tab === "code" ? "var(--bg-elevated)" : "transparent"
              }}
            >
              <Code className="hidden h-3 w-3 2xl:inline" />
              <span>代码</span>
            </button>
          </div>
          <button
            type="button"
            title="复制产物"
            aria-label="复制产物"
            onClick={() => void handleCopy()}
            className="rounded-lg p-1 hover:bg-[var(--bg-hover)]"
          >
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            title="保存到工作区"
            aria-label="保存到工作区"
            disabled={savingWorkspace}
            onClick={() => void handleSaveToWorkspace()}
            className="rounded-lg p-1 hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            {savingWorkspace ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : savedWorkspace ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <FolderDown className="h-3.5 w-3.5" />
            )}
          </button>
          {authStatus === "authenticated" && (
            <button
              type="button"
              data-testid="artifact-share-btn"
              title="在组织内只读分享此产物"
              aria-label="在组织内只读分享此产物"
              onClick={() => openShareModal("artifact", active.artifactId)}
              className="rounded-lg p-1 hover:bg-[var(--bg-hover)]"
            >
              <Share2 className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            title="导出产物"
            aria-label="导出产物"
            onClick={handleDownload}
            className="rounded-lg p-1 hover:bg-[var(--bg-hover)]"
          >
            <Download className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="关闭产物面板"
            aria-label="关闭产物面板"
            onClick={() => openArtifact(null)}
            className="rounded-lg p-1 hover:bg-[var(--bg-hover)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      <div
        data-testid="artifacts-preview-body"
        className="slim-scroll min-h-0 min-w-0 flex-1 overflow-auto p-4"
      >
        {tab === "code" ? (
          <pre className="font-code whitespace-pre-wrap break-words text-xs leading-relaxed">
            {active.content}
          </pre>
        ) : active.kind === "html" || active.kind === "svg" ? (
          <iframe
            title={active.title}
            sandbox="allow-scripts"
            srcDoc={active.content}
            className="h-full w-full rounded-lg border-0"
            style={{
              backgroundColor: "var(--bg-canvas)",
              colorScheme: theme
            }}
          />
        ) : active.kind === "code" || active.kind === "json" ? (
          <CodeBlock code={active.content} language={active.language || active.kind} />
        ) : (
          <article
            className="font-editorial min-w-0 break-words leading-7"
            style={{
              color: "var(--text-primary)",
              fontSize: "var(--artifact-prose-font-size, 15px)"
            }}
          >
            <MarkdownContent content={active.content} />
          </article>
        )}
      </div>
    </section>
  );
};
