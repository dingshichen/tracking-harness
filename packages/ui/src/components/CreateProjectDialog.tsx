import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Folder, FolderOpen, Plus, Trash2, X } from "lucide-react";
import {
  deriveProjectNameFromPath,
  normalizeProjectPathKey,
  type Project
} from "@tracking-harness/protocol";
import { Badge, Button, Input } from "../primitives/index.js";

export interface CreateProjectDialogProps {
  open: boolean;
  onClose: () => void;
  onPickFolder?: () => Promise<string | null>;
  onSubmit: (input: { name: string; directoryPaths: string[] }) => Promise<Project>;
  onCreated?: (project: Project) => void | Promise<void>;
}

/**
 * 轻量新建项目弹窗：支持自定义项目名称与关联 0~N 个本地工作目录（首个目录自动预填项目名）。
 * @author ding.shichen
 */
export const CreateProjectDialog: React.FC<CreateProjectDialogProps> = ({
  open,
  onClose,
  onPickFolder,
  onSubmit,
  onCreated
}) => {
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [directories, setDirectories] = useState<string[]>([]);
  const [manualPathDraft, setManualPathDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setName("");
    setNameTouched(false);
    setDirectories([]);
    setManualPathDraft("");
    setSubmitting(false);
    setError(null);
    queueMicrotask(() => {
      nameInputRef.current?.focus();
    });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const appendDirectory = (rawPath: string) => {
    const trimmed = rawPath.trim();
    const key = normalizeProjectPathKey(trimmed);
    if (!trimmed || !key) return;
    setDirectories((prev) => {
      if (prev.some((item) => normalizeProjectPathKey(item) === key)) {
        return prev;
      }
      return [...prev, trimmed];
    });
    if (!nameTouched && !name.trim()) {
      setName(deriveProjectNameFromPath(trimmed));
    }
    setError(null);
  };

  const handlePickDirectory = async () => {
    if (!onPickFolder || submitting) return;
    try {
      const picked = await onPickFolder();
      if (picked) {
        appendDirectory(picked);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddManualPath = () => {
    const trimmed = manualPathDraft.trim();
    if (!trimmed) return;
    appendDirectory(trimmed);
    setManualPathDraft("");
  };

  const handleRemoveDirectory = (targetPath: string) => {
    const targetKey = normalizeProjectPathKey(targetPath);
    setDirectories((prev) => prev.filter((item) => normalizeProjectPathKey(item) !== targetKey));
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const finalName = name.trim();
    if (!finalName) {
      setError("请输入项目名称。");
      nameInputRef.current?.focus();
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const created = await onSubmit({
        name: finalName,
        directoryPaths: directories
      });
      await onCreated?.(created);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const dialog = (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-scrim p-4"
      data-testid="create-project-dialog-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="新建项目"
        data-testid="create-project-dialog"
        className="w-full max-w-md rounded-2xl border border-strong bg-elevated p-5 shadow-popover"
      >
        <div className="mb-4 flex items-center justify-between gap-3">
          <h3 className="text-sm font-semibold text-fg">新建项目</h3>
          <button
            type="button"
            aria-label="关闭弹窗"
            disabled={submitting}
            onClick={onClose}
            className="rounded-lg p-1 text-fg-muted transition hover:bg-hover hover:text-fg disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleCreate(e)} className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="new-project-name-input" className="block text-xs font-medium text-fg">
              项目名称
            </label>
            <Input
              ref={nameInputRef}
              id="new-project-name-input"
              data-testid="create-project-name-input"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setNameTouched(true);
                if (error) setError(null);
              }}
              placeholder="输入自定义项目名称"
              disabled={submitting}
            />
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-fg">关联工作目录（可选）</span>
              {onPickFolder && (
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  disabled={submitting}
                  data-testid="create-project-pick-dir-btn"
                  onClick={() => void handlePickDirectory()}
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span>选择文件夹</span>
                </Button>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <Input
                value={manualPathDraft}
                data-testid="create-project-manual-path-input"
                onChange={(e) => setManualPathDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleAddManualPath();
                  }
                }}
                placeholder="输入本地目录路径后按回车添加"
                disabled={submitting}
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={submitting || !manualPathDraft.trim()}
                data-testid="create-project-add-path-btn"
                onClick={handleAddManualPath}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>添加</span>
              </Button>
            </div>

            {directories.length > 0 && (
              <div className="slim-scroll max-h-40 space-y-1 overflow-y-auto rounded-xl border border-subtle bg-sidebar p-1.5">
                {directories.map((dirPath, idx) => (
                  <div
                    key={normalizeProjectPathKey(dirPath) || dirPath}
                    className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Folder className="h-3.5 w-3.5 shrink-0 text-fg-secondary" />
                      <span className="font-code truncate text-fg" title={dirPath}>
                        {dirPath}
                      </span>
                      {idx === 0 && (
                        <Badge tone="accent" size="xs" className="shrink-0">
                          主目录
                        </Badge>
                      )}
                    </div>
                    <button
                      type="button"
                      aria-label={`移除目录 ${dirPath}`}
                      disabled={submitting}
                      onClick={() => handleRemoveDirectory(dirPath)}
                      className="shrink-0 rounded-md p-1 text-fg-muted transition hover:bg-hover hover:text-danger"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {error && (
            <div className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={submitting}
              onClick={onClose}
            >
              取消
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={submitting || !name.trim()}
              data-testid="create-project-submit-btn"
            >
              {submitting ? "创建中..." : "创建项目"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(dialog, document.body) : dialog;
};
