import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, Code, Copy, Download, Eye, FolderDown, Loader2, MoreHorizontal, Share2, X } from "lucide-react";
import { Button, DropdownButton, Select } from "../primitives/index.js";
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
  const [paneWidth, setPaneWidth] = useState<number | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const ctxMenu = useOptionalContextMenu();
  const paneRef = useRef<HTMLElement>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const savedTimerRef = useRef<number | null>(null);

  const active =
    artifacts.find((a) => a.artifactId === activeArtifactId) ??
    artifacts[artifacts.length - 1];
  const hasActive = Boolean(active && activeArtifactId);

  const versions = active
    ? artifacts
        .filter((a) => a.title === active.title)
        .slice()
        .sort((a, b) => a.version - b.version)
    : [];

  const compactThreshold = versions.length > 1 ? 420 : 360;
  const isCompactHeader =
    paneWidth !== null && paneWidth > 0 && paneWidth < compactThreshold;

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    };
  }, []);

  useLayoutEffect(() => {
    if (!hasActive) {
      setPaneWidth(null);
      return;
    }
    const el = paneRef.current;
    if (!el) return;

    const measure = (rawWidth?: number) => {
      const width = Math.round(
        typeof rawWidth === "number" && rawWidth > 0
          ? rawWidth
          : el.getBoundingClientRect().width
      );
      if (width > 0) {
        setPaneWidth((prev) => (prev === width ? prev : width));
      }
    };

    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      measure(entry?.contentRect?.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasActive]);

  useEffect(() => {
    setMoreMenuOpen(false);
  }, [active?.artifactId, isCompactHeader]);

  if (!active || !activeArtifactId) return null;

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
      ref={paneRef}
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
      className="@container flex h-full w-[44%] min-w-0 max-w-full flex-col bg-elevated border-l border-subtle"
    >
      <header
        data-testid="artifact-pane-header"
        className={`flex h-11 shrink-0 flex-nowrap items-center justify-between gap-1.5 ${isCompactHeader ? "px-2" : "px-2.5"} border-b border-subtle`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span
            role="heading"
            aria-level={2}
            aria-label={active.title}
            title={active.title}
            data-testid="artifact-header-title"
            className="min-w-0 flex-1 truncate text-[13px] font-medium"
          >
            {active.title}
          </span>
          {versions.length > 1 && (
            <Select
              aria-label="产物版本"
              controlSize="xs"
              surface="sidebar"
              alignWidth="content"
              value={active.artifactId}
              onValueChange={(val) => openArtifact(val)}
              className="shrink-0 py-0.5"
              options={versions.map((v) => ({
                value: v.artifactId,
                label: formatVersionLabel(v)
              }))}
            />
          )}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <div
            className="mr-0.5 flex shrink-0 rounded-lg p-0.5 text-[11px] bg-hover"
          >
            <Button
              variant="ghost"
              size="xs"
              aria-pressed={tab === "preview"}
              onClick={() => setTab("preview")}
              className={`gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 font-normal ${
                tab === "preview" ? "bg-elevated text-fg hover:bg-elevated" : "bg-transparent"
              }`}
            >
              <Eye className="hidden h-3 w-3 2xl:inline" />
              <span>预览</span>
            </Button>
            <Button
              variant="ghost"
              size="xs"
              aria-pressed={tab === "code"}
              onClick={() => setTab("code")}
              className={`gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 font-normal ${
                tab === "code" ? "bg-elevated text-fg hover:bg-elevated" : "bg-transparent"
              }`}
            >
              <Code className="hidden h-3 w-3 2xl:inline" />
              <span>代码</span>
            </Button>
          </div>
          <Button
            variant="ghost"
            size="iconXs"
            title="复制产物"
            aria-label="复制产物"
            onClick={() => void handleCopy()}
            className="text-fg"
          >
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          </Button>
          {isCompactHeader ? (
            <DropdownButton
              data-testid="artifact-more-actions-btn"
              menuTestId="artifact-more-actions-menu"
              menuAriaLabel="更多产物操作"
              title="更多产物操作"
              aria-label="更多产物操作"
              variant="ghost"
              size="iconXs"
              hideChevron
              open={moreMenuOpen}
              onOpenChange={setMoreMenuOpen}
              placement="bottom-end"
              triggerClassName="text-fg"
              icon={<MoreHorizontal className="h-3.5 w-3.5" />}
              items={[
                {
                  id: "artifact-save-workspace",
                  label: savingWorkspace ? "保存中..." : "保存到工作区",
                  testId: "artifact-menu-save-workspace-btn",
                  disabled: savingWorkspace,
                  icon: savingWorkspace ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : savedWorkspace ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <FolderDown className="h-3.5 w-3.5" />
                  ),
                  onSelect: () => void handleSaveToWorkspace()
                },
                ...(authStatus === "authenticated"
                  ? [
                      {
                        id: "artifact-share",
                        label: "组织内只读分享",
                        testId: "artifact-menu-share-btn",
                        icon: <Share2 className="h-3.5 w-3.5" />,
                        onSelect: () => openShareModal("artifact", active.artifactId)
                      }
                    ]
                  : []),
                {
                  id: "artifact-export",
                  label: "导出产物",
                  testId: "artifact-menu-export-btn",
                  icon: <Download className="h-3.5 w-3.5" />,
                  onSelect: handleDownload
                }
              ]}
            />
          ) : (
            <>
              <Button
                variant="ghost"
                size="iconXs"
                title="保存到工作区"
                aria-label="保存到工作区"
                disabled={savingWorkspace}
                onClick={() => void handleSaveToWorkspace()}
                className="text-fg"
              >
                {savingWorkspace ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : savedWorkspace ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <FolderDown className="h-3.5 w-3.5" />
                )}
              </Button>
              {authStatus === "authenticated" && (
                <Button
                  variant="ghost"
                  size="iconXs"
                  data-testid="artifact-share-btn"
                  title="分享"
                  aria-label="分享产物"
                  onClick={() => openShareModal("artifact", active.artifactId)}
                  className="text-fg"
                >
                  <Share2 className="h-3.5 w-3.5" />
                </Button>
              )}
              <Button
                variant="ghost"
                size="iconXs"
                title="导出产物"
                aria-label="导出产物"
                onClick={handleDownload}
                className="text-fg"
              >
                <Download className="h-3.5 w-3.5" />
              </Button>
            </>
          )}
          <Button
            variant="ghost"
            size="iconXs"
            title="关闭产物面板"
            aria-label="关闭产物面板"
            onClick={() => openArtifact(null)}
            className="text-fg"
          >
            <X className="h-3.5 w-3.5" />
          </Button>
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
            className="h-full w-full rounded-lg border-0 bg-canvas"
            style={{ colorScheme: theme }}
          />
        ) : active.kind === "code" || active.kind === "json" ? (
          <CodeBlock code={active.content} language={active.language || active.kind} />
        ) : (
          <article
            className="font-editorial min-w-0 break-words leading-7 text-fg text-artifact-prose"
          >
            <MarkdownContent content={active.content} />
          </article>
        )}
      </div>
    </section>
  );
};
