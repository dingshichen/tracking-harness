import React, { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, FileText, Folder, RefreshCw, X } from "lucide-react";
import type { WorkspaceTreeNode } from "@tracking-harness/protocol";
import { resolveActiveSession, useHarnessStore } from "../store/useHarnessStore.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";

const TreeNodeItem: React.FC<{
  node: WorkspaceTreeNode;
  depth: number;
  onSelectFile: (path: string) => void;
  onRefresh: () => void;
}> = ({ node, depth, onSelectFile, onRefresh }) => {
  const [open, setOpen] = useState(depth < 1);
  const ctxMenu = useOptionalContextMenu();
  const insertIntoComposer = useHarnessStore((s) => s.insertIntoComposer);
  const showToast = useHarnessStore((s) => s.showToast);

  if (node.kind === "directory") {
    return (
      <div>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          onContextMenu={(e) => {
            if (!ctxMenu) return;
            ctxMenu.openContextMenu(e, [
              {
                id: "ft-dir-toggle",
                label: open ? "收起文件夹" : "展开文件夹",
                onSelect: () => setOpen((v) => !v)
              },
              {
                id: "ft-dir-mention",
                label: "在对话中引用 (@路径)",
                onSelect: () => {
                  insertIntoComposer(`@${node.path} `, "append");
                  showToast("已引用路径到输入框");
                }
              },
              {
                id: "ft-dir-copy",
                label: "复制相对路径",
                onSelect: () => {
                  void copyTextToClipboard(node.path, showToast, "已复制文件路径");
                }
              },
              { id: "ft-dir-div", type: "divider" },
              {
                id: "ft-dir-refresh",
                label: "刷新文件树",
                onSelect: onRefresh
              }
            ]);
          }}
          style={{ paddingLeft: `${8 + depth * 12}px` }}
          className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs hover:bg-[var(--bg-hover)]"
        >
          {open ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
          <Folder className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--text-secondary)" }} />
          <span className="truncate">{node.name}</span>
        </button>
        {open &&
          (node.children ?? []).map((child) => (
            <TreeNodeItem
              key={child.path}
              node={child}
              depth={depth + 1}
              onSelectFile={onSelectFile}
              onRefresh={onRefresh}
            />
          ))}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onSelectFile(node.path)}
      onContextMenu={(e) => {
        if (!ctxMenu) return;
        ctxMenu.openContextMenu(e, [
          {
            id: "ft-file-preview",
            label: "预览文件内容",
            onSelect: () => onSelectFile(node.path)
          },
          {
            id: "ft-file-mention",
            label: "在对话中引用 (@路径)",
            onSelect: () => {
              insertIntoComposer(`@${node.path} `, "append");
              showToast("已引用路径到输入框");
            }
          },
          {
            id: "ft-file-copy",
            label: "复制相对路径",
            onSelect: () => {
              void copyTextToClipboard(node.path, showToast, "已复制文件路径");
            }
          },
          { id: "ft-file-div", type: "divider" },
          {
            id: "ft-file-refresh",
            label: "刷新文件树",
            onSelect: onRefresh
          }
        ]);
      }}
      style={{ paddingLeft: `${22 + depth * 12}px` }}
      className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs hover:bg-[var(--bg-hover)]"
    >
      <FileText className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--text-muted)" }} />
      <span className="truncate">{node.name}</span>
    </button>
  );
};

export const FileTreePane: React.FC = () => {
  const {
    workspaceTree,
    activeSessionId,
    sessions,
    activeEphemeralSession,
    refreshWorkspaceTree,
    togglePanel,
    client
  } = useHarnessStore();
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [previewText, setPreviewText] = useState<string>("");
  const ctxMenu = useOptionalContextMenu();
  const activeSession = resolveActiveSession({
    sessions,
    activeSessionId,
    activeEphemeralSession
  });
  const worktreeSessionId = activeSession?.worktree ? activeSession.id : undefined;

  // 每次展开打开文件浏览器或切换 Worktree 会话时主动拉取最新目录树
  useEffect(() => {
    setPreviewPath(null);
    void refreshWorkspaceTree();
  }, [refreshWorkspaceTree, activeSessionId, activeSession?.worktree?.path]);

  const handleSelectFile = async (filePath: string) => {
    setPreviewPath(filePath);
    try {
      const res = await client.call(
        "workspace.readFile",
        worktreeSessionId
          ? { sessionId: worktreeSessionId, path: filePath, limit: 200 }
          : { path: filePath, limit: 200 }
      );
      setPreviewText(res.content);
    } catch (err) {
      setPreviewText(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section
      aria-label="文件浏览"
      onContextMenu={(e) => {
        if (!ctxMenu) return;
        ctxMenu.openContextMenu(e, [
          {
            id: "ft-bg-refresh",
            label: "刷新文件树",
            onSelect: () => {
              void refreshWorkspaceTree();
            }
          },
          {
            id: "ft-bg-close",
            label: "关闭文件浏览器",
            onSelect: () => togglePanel("files")
          }
        ]);
      }}
      className="flex h-full w-72 shrink-0 flex-col"
      style={{
        backgroundColor: "var(--bg-sidebar)",
        borderRight: "1px solid var(--border-subtle)"
      }}
    >
      <header
        className="flex h-10 items-center justify-between px-3 text-xs"
        style={{ borderBottom: "1px solid var(--border-subtle)" }}
      >
        <span className="font-semibold">文件</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title="刷新文件树"
            aria-label="刷新文件树"
            onClick={() => void refreshWorkspaceTree()}
            className="rounded p-1 hover:bg-[var(--bg-hover)]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="关闭文件浏览"
            aria-label="关闭文件浏览"
            onClick={() => togglePanel("files")}
            className="rounded p-1 hover:bg-[var(--bg-hover)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      <div className="slim-scroll flex-1 overflow-y-auto p-1.5">
        {workspaceTree.length === 0 ? (
          <div className="py-6 text-center text-xs" style={{ color: "var(--text-muted)" }}>
            工作区暂无文件。
          </div>
        ) : (
          workspaceTree.map((node) => (
            <TreeNodeItem
              key={node.path}
              node={node}
              depth={0}
              onSelectFile={(p) => void handleSelectFile(p)}
              onRefresh={() => {
                void refreshWorkspaceTree();
              }}
            />
          ))
        )}
      </div>

      {previewPath && (
        <div
          className="flex h-52 flex-col"
          style={{ borderTop: "1px solid var(--border-subtle)", backgroundColor: "var(--bg-elevated)" }}
        >
          <div className="flex items-center justify-between px-2.5 py-1 text-[11px]" style={{ borderBottom: "1px solid var(--border-subtle)" }}>
            <span className="font-code truncate">{previewPath}</span>
            <button
              type="button"
              title="关闭文件预览"
              aria-label="关闭文件预览"
              onClick={() => setPreviewPath(null)}
            >
              <X className="h-3 w-3" />
            </button>
          </div>
          <pre className="font-code slim-scroll flex-1 overflow-auto p-2.5 text-[11px] leading-relaxed">
            {previewText}
          </pre>
        </div>
      )}
    </section>
  );
};
