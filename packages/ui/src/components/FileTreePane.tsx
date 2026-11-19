import React, { useState } from "react";
import { ChevronDown, ChevronRight, FileText, Folder, RefreshCw, X } from "lucide-react";
import type { WorkspaceTreeNode } from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";

const TreeNodeItem: React.FC<{
  node: WorkspaceTreeNode;
  depth: number;
  onSelectFile: (path: string) => void;
}> = ({ node, depth, onSelectFile }) => {
  const [open, setOpen] = useState(depth < 1);

  if (node.kind === "directory") {
    return (
      <div>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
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
            />
          ))}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onSelectFile(node.path)}
      style={{ paddingLeft: `${22 + depth * 12}px` }}
      className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs hover:bg-[var(--bg-hover)]"
    >
      <FileText className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--text-muted)" }} />
      <span className="truncate">{node.name}</span>
    </button>
  );
};

export const FileTreePane: React.FC = () => {
  const { workspaceTree, refreshWorkspaceTree, togglePanel, client } = useHarnessStore();
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [previewText, setPreviewText] = useState<string>("");

  const handleSelectFile = async (filePath: string) => {
    setPreviewPath(filePath);
    try {
      const res = await client.call("workspace.readFile", { path: filePath, limit: 200 });
      setPreviewText(res.content);
    } catch (err) {
      setPreviewText(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section
      aria-label="File Explorer"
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
        <span className="font-semibold">Files</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title="Refresh files"
            onClick={() => void refreshWorkspaceTree()}
            className="rounded p-1 hover:bg-[var(--bg-hover)]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => togglePanel("files")}
            className="rounded p-1 hover:bg-[var(--bg-hover)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      <div className="slim-scroll flex-1 overflow-y-auto p-1.5">
        {workspaceTree.map((node) => (
          <TreeNodeItem
            key={node.path}
            node={node}
            depth={0}
            onSelectFile={(p) => void handleSelectFile(p)}
          />
        ))}
      </div>

      {previewPath && (
        <div
          className="flex h-52 flex-col"
          style={{ borderTop: "1px solid var(--border-subtle)", backgroundColor: "var(--bg-elevated)" }}
        >
          <div className="flex items-center justify-between px-2.5 py-1 text-[11px]" style={{ borderBottom: "1px solid var(--border-subtle)" }}>
            <span className="font-code truncate">{previewPath}</span>
            <button type="button" onClick={() => setPreviewPath(null)}>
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
