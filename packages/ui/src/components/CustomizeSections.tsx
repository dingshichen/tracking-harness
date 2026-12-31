import React, { useEffect, useRef, useState } from "react";
import { Check, Eye, EyeOff, FileText, Loader2, Pencil, Plus, Save, Trash2, Upload, X } from "lucide-react";
import {
  DEFAULT_BOT_AVATAR,
  MAX_SKILL_IMPORT_FILES,
  MAX_SKILL_IMPORT_SINGLE_FILE_BYTES,
  MAX_SKILL_IMPORT_TOTAL_BYTES,
  type AssetScope,
  type BotAvatar,
  type MemoryFileSummary,
  type SkillImportFileEntry,
  type SkillSummary
} from "@tracking-harness/protocol";
import { isUnifiedDesktopMode, useHarnessStore } from "../store/useHarnessStore.js";
import { useScopedConfigData } from "./ConfigScopeSwitch.js";
import { Badge, Switch } from "../primitives/index.js";
import {
  BotAvatarPicker,
  BotAvatarView,
  normalizeBotAvatarError,
  toBotAvatarInput
} from "./BotAvatar.js";

function estimateDraftTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    parts.push(String.fromCharCode(...chunk));
  }
  return btoa(parts.join(""));
}

function formatImportBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${bytes} B`;
}

const CLIENT_SKILL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function validateClientSkillId(rawId: string): string | null {
  const trimmed = rawId.trim();
  if (!trimmed) {
    return "请输入技能标识（仅允许字母、数字、点、下划线与连字符）。";
  }
  if (
    trimmed.includes("\0") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed === "." ||
    trimmed.endsWith(".") ||
    !CLIENT_SKILL_ID_PATTERN.test(trimmed)
  ) {
    return "技能标识包含非法字符或路径穿越，仅允许字母、数字、点、下划线与连字符。";
  }
  return null;
}

function buildNewSkillTemplate(id: string, displayName: string, description: string): string {
  const safeName = displayName.trim() || id.trim() || "my-skill";
  const trimmedDesc = description.trim();
  const heading = displayName.trim() || id.trim() || safeName;
  return [
    "---",
    `name: ${safeName}`,
    `description: ${trimmedDesc}`,
    "---",
    "",
    `# ${heading}`,
    ""
  ].join("\n");
}

const ScopeBadge: React.FC<{ scope?: AssetScope }> = ({ scope = "project" }) => (
  <Badge
    tone="elevated"
    size="xs"
    className={`border-strong ${
      scope === "global" ? "border-dashed text-fg-secondary" : "text-fg"
    }`}
  >
    {scope === "global" ? "全局" : "项目"}
  </Badge>
);

const StatusBadge: React.FC<{ enabled: boolean }> = ({ enabled }) => (
  <Badge
    tone={enabled ? "soft" : "elevated"}
    size="xs"
    className={enabled ? "" : "border-0 text-fg-muted"}
  >
    {enabled ? "已启用" : "已关闭"}
  </Badge>
);

const ToggleSwitch: React.FC<{
  enabled: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onToggle: () => void;
}> = ({ enabled, disabled = false, ariaLabel, onToggle }) => (
  <Switch
    checked={enabled}
    disabled={disabled}
    aria-label={ariaLabel}
    onCheckedChange={() => onToggle()}
  />
);

const MEMORY_QUICK_TEMPLATES: Array<{
  path: string;
  title: string;
  scope: AssetScope;
  template: string;
}> = [
  {
    path: "/memories/AGENTS.md",
    title: "项目 AGENTS.md",
    scope: "project",
    template: "# AGENTS.md\n\n- 保持改动聚焦，并在结束前运行测试验证。\n"
  },
  {
    path: "/memories/MEMORY.md",
    title: "工作区记忆",
    scope: "project",
    template: "# 工作区记忆\n\n在此记录持久化的仓库说明与开发规范。\n"
  }
];

/**
 * Customize 弹窗内的 Skills 分组启停、只读预览与新建/编辑/导入面板。
 * @author ding.shichen
 */
export const CustomizeSkillsSection: React.FC<{
  modalOpen: boolean;
  highlightedAnchor?: string | null;
  onDirtyChange?: (dirty: boolean) => void;
}> = ({ modalOpen, highlightedAnchor = null, onDirtyChange }) => {
  const { toggleSkill, readSkillContent, writeSkill, importSkill, deleteSkill, showToast } =
    useHarnessStore();
  const { skills } = useScopedConfigData();
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [confirmDeleteSkillId, setConfirmDeleteSkillId] = useState<string | null>(null);
  const [expandedSkillId, setExpandedSkillId] = useState<string | null>(null);
  const [previewCache, setPreviewCache] = useState<
    Record<string, { content: string; allowedTools?: string[] }>
  >({});
  const [previewLoadingId, setPreviewLoadingId] = useState<string | null>(null);
  const [skillError, setSkillError] = useState<string | null>(null);

  const [creatorPanel, setCreatorPanel] = useState<"none" | "create" | "import">("none");
  const [creatorScope, setCreatorScope] = useState<AssetScope>("project");
  const [newSkillId, setNewSkillId] = useState("");
  const [newSkillDisplayName, setNewSkillDisplayName] = useState("");
  const [newSkillDescription, setNewSkillDescription] = useState("");
  const [newSkillContent, setNewSkillContent] = useState(() => buildNewSkillTemplate("", "", ""));
  const [newContentEdited, setNewContentEdited] = useState(false);
  const [submittingCreate, setSubmittingCreate] = useState(false);

  const [importSkillId, setImportSkillId] = useState("");
  const [importOverwrite, setImportOverwrite] = useState(false);
  const [importFiles, setImportFiles] = useState<SkillImportFileEntry[]>([]);
  const [importTotalBytes, setImportTotalBytes] = useState(0);
  const [submittingImport, setSubmittingImport] = useState(false);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const [editingSkillId, setEditingSkillId] = useState<string | null>(null);
  const [editLoadingId, setEditLoadingId] = useState<string | null>(null);
  const [editOriginalContent, setEditOriginalContent] = useState("");
  const [editDraftContent, setEditDraftContent] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);

  const isSkillEditDirty = Boolean(editingSkillId && editDraftContent !== editOriginalContent);
  const isSkillCreateDirty = Boolean(
    creatorPanel === "create" &&
      (newSkillId.trim() || newSkillDisplayName.trim() || newSkillDescription.trim() || newContentEdited)
  );
  const isSkillsDirty = isSkillEditDirty || isSkillCreateDirty;

  useEffect(() => {
    onDirtyChange?.(isSkillsDirty);
  }, [isSkillsDirty, onDirtyChange]);

  useEffect(() => {
    if (!modalOpen) {
      setExpandedSkillId(null);
      setPreviewCache({});
      setPreviewLoadingId(null);
      setSkillError(null);
      setCreatorPanel("none");
      setCreatorScope("project");
      setNewSkillId("");
      setNewSkillDisplayName("");
      setNewSkillDescription("");
      setNewSkillContent(buildNewSkillTemplate("", "", ""));
      setNewContentEdited(false);
      setImportSkillId("");
      setImportOverwrite(false);
      setImportFiles([]);
      setImportTotalBytes(0);
      setEditingSkillId(null);
      setEditLoadingId(null);
      setEditDraftContent("");
      setSavingEdit(false);
    }
  }, [modalOpen]);

  const projectSkills = skills.filter((sk) => sk.scope !== "global");
  const globalSkills = skills.filter((sk) => sk.scope === "global");
  const enabledSkills = skills.filter((sk) => sk.enabled !== false);
  const activeTokens = enabledSkills.reduce((acc, sk) => acc + sk.tokensEstimate, 0);

  const syncTemplateIfUntouched = (nextId: string, nextName: string, nextDesc: string) => {
    if (!newContentEdited) {
      setNewSkillContent(buildNewSkillTemplate(nextId, nextName, nextDesc));
    }
  };

  const handleToggleSkill = async (skill: SkillSummary) => {
    if (busyIds[skill.id]) return;
    setSkillError(null);
    setBusyIds((prev) => ({ ...prev, [skill.id]: true }));
    try {
      await toggleSkill(skill.id, skill.enabled === false);
    } catch (err) {
      setSkillError(
        `切换 Skill「${skill.name}」状态失败：${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setBusyIds((prev) => ({ ...prev, [skill.id]: false }));
    }
  };

  const handleTogglePreview = async (skill: SkillSummary) => {
    if (expandedSkillId === skill.id) {
      setExpandedSkillId(null);
      return;
    }
    setSkillError(null);
    setEditingSkillId((cur) => (cur === skill.id ? null : cur));
    setExpandedSkillId(skill.id);
    if (previewCache[skill.id] !== undefined) {
      return;
    }
    setPreviewLoadingId(skill.id);
    try {
      const res = await readSkillContent({ id: skill.id, path: skill.path });
      setPreviewCache((prev) => ({
        ...prev,
        [skill.id]: { content: res.content, allowedTools: res.allowedTools }
      }));
    } catch (err) {
      setSkillError(
        `读取「${skill.name}」的 SKILL.md 失败：${
          err instanceof Error ? err.message : String(err)
        }`
      );
      setExpandedSkillId(null);
    } finally {
      setPreviewLoadingId((cur) => (cur === skill.id ? null : cur));
    }
  };

  const handleOpenEdit = async (skill: SkillSummary) => {
    if (editingSkillId === skill.id) {
      setEditingSkillId(null);
      return;
    }
    setSkillError(null);
    setExpandedSkillId((cur) => (cur === skill.id ? null : cur));
    setEditingSkillId(skill.id);
    setEditLoadingId(skill.id);
    try {
      const res = await readSkillContent({ id: skill.id, path: skill.path });
      setPreviewCache((prev) => ({
        ...prev,
        [skill.id]: { content: res.content, allowedTools: res.allowedTools }
      }));
      setEditOriginalContent(res.content);
      setEditDraftContent(res.content);
    } catch (err) {
      setSkillError(
        `读取「${skill.name}」的 SKILL.md 失败：${
          err instanceof Error ? err.message : String(err)
        }`
      );
      setEditingSkillId(null);
    } finally {
      setEditLoadingId((cur) => (cur === skill.id ? null : cur));
    }
  };

  const handleSaveEditedSkill = async (skill: SkillSummary) => {
    if (savingEdit) return;
    if (!editDraftContent.trim()) {
      setSkillError("SKILL.md 内容不能为空。");
      return;
    }
    setSkillError(null);
    setSavingEdit(true);
    try {
      const saved = await writeSkill({
        id: skill.id,
        scope: skill.scope ?? "project",
        content: editDraftContent,
        mode: "edit"
      });
      setPreviewCache((prev) => ({
        ...prev,
        [skill.id]: { content: editDraftContent, allowedTools: saved.allowedTools }
      }));
      setEditingSkillId(null);
      setEditOriginalContent("");
      showToast(`已保存技能「${saved.name}」。`);
    } catch (err) {
      setSkillError(
        `保存技能「${skill.name}」失败：${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setSavingEdit(false);
    }
  };

  const handleCreateSkill = async () => {
    if (submittingCreate) return;
    const idErr = validateClientSkillId(newSkillId);
    if (idErr) {
      setSkillError(idErr);
      return;
    }
    if (!newSkillContent.trim()) {
      setSkillError("SKILL.md 内容不能为空。");
      return;
    }
    setSkillError(null);
    setSubmittingCreate(true);
    const trimmedId = newSkillId.trim();
    try {
      const saved = await writeSkill({
        id: trimmedId,
        scope: creatorScope,
        content: newSkillContent,
        mode: "create"
      });
      setPreviewCache((prev) => ({
        ...prev,
        [saved.id]: { content: newSkillContent, allowedTools: saved.allowedTools }
      }));
      setCreatorPanel("none");
      setNewSkillId("");
      setNewSkillDisplayName("");
      setNewSkillDescription("");
      setNewSkillContent(buildNewSkillTemplate("", "", ""));
      setNewContentEdited(false);
      showToast(`已创建技能「${saved.name}」。`);
    } catch (err) {
      setSkillError(
        `创建技能失败：${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setSubmittingCreate(false);
    }
  };

  const handleImportDirectorySelected = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setSkillError(null);

    try {
      const rawFiles = Array.from(fileList);
      if (rawFiles.length > MAX_SKILL_IMPORT_FILES) {
        setImportFiles([]);
        setImportTotalBytes(0);
        setSkillError(`导入文件数量超过上限（最多 ${MAX_SKILL_IMPORT_FILES} 个）。`);
        return;
      }

      const relPaths = rawFiles.map((file) => {
        const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        return rel.replace(/^\/+/, "");
      });

      if (relPaths.some((p) => p.includes("\\") || p.includes("\0"))) {
        setSkillError("导入文件路径包含非法字符或路径穿越，已拒绝。");
        return;
      }

      const firstSegments = new Set(
        relPaths.map((p) => (p.includes("/") ? p.split("/")[0] ?? "" : ""))
      );
      const sharedRoot =
        firstSegments.size === 1 && !firstSegments.has("")
          ? Array.from(firstSegments)[0]!
          : "";

      const innerPaths: string[] = [];
      let declaredTotalBytes = 0;
      for (let i = 0; i < rawFiles.length; i++) {
        const rawRel = relPaths[i]!;
        const innerRel =
          sharedRoot && rawRel.startsWith(`${sharedRoot}/`)
            ? rawRel.slice(sharedRoot.length + 1)
            : rawRel;
        const segments = innerRel.split("/");
        if (!innerRel || segments.some((s) => !s || s === "." || s === "..")) {
          setSkillError("导入文件路径包含非法字符或路径穿越，已拒绝。");
          return;
        }
        const fileSize = rawFiles[i]!.size;
        if (typeof fileSize === "number" && Number.isFinite(fileSize)) {
          if (fileSize > MAX_SKILL_IMPORT_SINGLE_FILE_BYTES) {
            setImportFiles([]);
            setImportTotalBytes(0);
            setSkillError(`导入文件「${innerRel}」超过单文件大小上限（50 MB）。`);
            return;
          }
          declaredTotalBytes += fileSize;
          if (declaredTotalBytes > MAX_SKILL_IMPORT_TOTAL_BYTES) {
            setImportFiles([]);
            setImportTotalBytes(0);
            setSkillError("导入技能目录总大小超过上限（50 MB）。");
            return;
          }
        }
        innerPaths.push(innerRel);
      }

      if (!innerPaths.some((p) => p === "SKILL.md")) {
        setImportFiles([]);
        setImportTotalBytes(0);
        setSkillError("导入的技能目录缺少顶层 SKILL.md 文件。");
        return;
      }

      const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
      const utf8Encoder = new TextEncoder();
      const entries: SkillImportFileEntry[] = [];
      let actualTotalBytes = 0;
      for (let i = 0; i < rawFiles.length; i++) {
        const file = rawFiles[i]!;
        const innerRel = innerPaths[i]!;
        if (typeof file.arrayBuffer === "function") {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const fileBytes = bytes.byteLength;
          if (fileBytes > MAX_SKILL_IMPORT_SINGLE_FILE_BYTES) {
            setImportFiles([]);
            setImportTotalBytes(0);
            setSkillError(`导入文件「${innerRel}」超过单文件大小上限（50 MB）。`);
            return;
          }
          actualTotalBytes += fileBytes;
          if (actualTotalBytes > MAX_SKILL_IMPORT_TOTAL_BYTES) {
            setImportFiles([]);
            setImportTotalBytes(0);
            setSkillError("导入技能目录总大小超过上限（50 MB）。");
            return;
          }
          const hasNullByte = bytes.includes(0);
          if (!hasNullByte) {
            try {
              const text = utf8Decoder.decode(bytes);
              entries.push({ relativePath: innerRel, content: text });
              continue;
            } catch {
              // 非法 UTF-8 序列回退至 Base64 无损传输
            }
          }
          entries.push({
            relativePath: innerRel,
            content: uint8ArrayToBase64(bytes),
            encoding: "base64"
          });
        } else {
          const content = await file.text();
          const fileBytes = utf8Encoder.encode(content).byteLength;
          if (fileBytes > MAX_SKILL_IMPORT_SINGLE_FILE_BYTES) {
            setImportFiles([]);
            setImportTotalBytes(0);
            setSkillError(`导入文件「${innerRel}」超过单文件大小上限（50 MB）。`);
            return;
          }
          actualTotalBytes += fileBytes;
          if (actualTotalBytes > MAX_SKILL_IMPORT_TOTAL_BYTES) {
            setImportFiles([]);
            setImportTotalBytes(0);
            setSkillError("导入技能目录总大小超过上限（50 MB）。");
            return;
          }
          entries.push({ relativePath: innerRel, content });
        }
      }

      setImportFiles(entries);
      setImportTotalBytes(actualTotalBytes);
      if (sharedRoot && !importSkillId.trim()) {
        setImportSkillId(sharedRoot);
      }
    } catch (err) {
      setSkillError(
        `读取导入目录失败：${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      if (importInputRef.current) {
        importInputRef.current.value = "";
      }
    }
  };

  const handleConfirmImport = async () => {
    if (submittingImport) return;
    const idErr = validateClientSkillId(importSkillId);
    if (idErr) {
      setSkillError(idErr);
      return;
    }
    if (importFiles.length === 0) {
      setSkillError("请先选择包含 SKILL.md 的本地技能目录。");
      return;
    }
    if (!importFiles.some((f) => f.relativePath === "SKILL.md")) {
      setSkillError("导入的技能目录缺少顶层 SKILL.md 文件。");
      return;
    }
    setSkillError(null);
    setSubmittingImport(true);
    try {
      const saved = await importSkill({
        id: importSkillId.trim(),
        scope: creatorScope,
        files: importFiles,
        overwrite: importOverwrite
      });
      const manifest = importFiles.find((f) => f.relativePath === "SKILL.md");
      if (manifest && manifest.encoding !== "base64") {
        setPreviewCache((prev) => ({
          ...prev,
          [saved.id]: { content: manifest.content, allowedTools: saved.allowedTools }
        }));
      }
      setCreatorPanel("none");
      setImportSkillId("");
      setImportFiles([]);
      setImportTotalBytes(0);
      setImportOverwrite(false);
      showToast(`已导入技能「${saved.name}」。`);
    } catch (err) {
      setSkillError(
        `导入技能失败：${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setSubmittingImport(false);
    }
  };

  const renderSkillGroup = (title: string, groupItems: SkillSummary[]) => {
    if (groupItems.length === 0) return null;
    return (
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
          <span className="text-[11px] font-semibold text-fg-secondary">
            {title}（{groupItems.length}）
          </span>
        </div>
        <div className="space-y-1.5">
          {groupItems.map((sk) => {
            const isEnabled = sk.enabled !== false;
            const isExpanded = expandedSkillId === sk.id;
            const isEditing = editingSkillId === sk.id;
            const isLoadingPreview = previewLoadingId === sk.id;
            const isLoadingEdit = editLoadingId === sk.id;
            const isBusy = Boolean(busyIds[sk.id]);
            const effectiveAllowedTools = previewCache[sk.id]?.allowedTools ?? sk.allowedTools;
            return (
              <div
                key={sk.id}
                data-testid={`skill-item-${sk.id}`}
                className="rounded-xl px-3 py-2.5 bg-sidebar border border-subtle"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className={`min-w-0 flex-1 ${isEnabled ? "" : "opacity-65"}`}>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium">{sk.name}</span>
                      <ScopeBadge scope={sk.scope} />
                      <span className="font-code text-[10px] text-fg-muted">
                        {sk.tokensEstimate} Token
                      </span>
                    </div>
                    {sk.description?.trim() && (
                      <div
                        data-testid={`skill-description-${sk.id}`}
                        className="mt-1 line-clamp-2 break-words text-[11px] text-fg-secondary"
                      >
                        {sk.description}
                      </div>
                    )}
                    {effectiveAllowedTools && effectiveAllowedTools.length > 0 && (
                      <div
                        data-testid={`skill-allowed-tools-${sk.id}`}
                        className="mt-1.5 flex flex-wrap items-center gap-1"
                      >
                        <span className="text-[10px] text-fg-muted">允许工具：</span>
                        {effectiveAllowedTools.map((toolName) => (
                          <span
                            key={toolName}
                            className="font-code rounded-md border border-subtle bg-elevated px-1.5 py-0.5 text-[10px] text-fg-secondary"
                          >
                            {toolName}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={isEditing && savingEdit}
                      aria-label={isExpanded ? `收起 ${sk.name} 的 SKILL.md` : `预览 ${sk.name} 的 SKILL.md`}
                      onClick={() => void handleTogglePreview(sk)}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium hover:bg-hover disabled:opacity-50 bg-elevated border border-subtle text-fg-secondary"
                    >
                      {isExpanded ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                      <span>{isExpanded ? "收起" : "预览"}</span>
                    </button>
                    <button
                      type="button"
                      disabled={isEditing && savingEdit}
                      aria-label={`编辑 ${sk.name} 的 SKILL.md`}
                      onClick={() => void handleOpenEdit(sk)}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium hover:bg-hover disabled:opacity-50 bg-elevated border border-subtle text-fg-secondary"
                    >
                      <Pencil className="h-3 w-3" />
                      <span>编辑</span>
                    </button>
                    {confirmDeleteSkillId === sk.id ? (
                      <>
                        <button
                          type="button"
                          disabled={isBusy}
                          aria-label={`确认删除 Skill ${sk.name}`}
                          onClick={async () => {
                            if (busyIds[sk.id]) return;
                            setBusyIds((prev) => ({ ...prev, [sk.id]: true }));
                            setSkillError(null);
                            try {
                              const deleted = await deleteSkill(sk.id, sk.scope);
                              setConfirmDeleteSkillId(null);
                              if (deleted) {
                                if (editingSkillId === sk.id) {
                                  setEditingSkillId(null);
                                  setEditOriginalContent("");
                                }
                                if (expandedSkillId === sk.id) setExpandedSkillId(null);
                                showToast(`已删除技能「${sk.name}」。`);
                              } else {
                                setSkillError(`未找到可删除的技能「${sk.name}」。`);
                              }
                            } catch (err) {
                              setSkillError(
                                `删除技能「${sk.name}」失败：${err instanceof Error ? err.message : String(err)}`
                              );
                            } finally {
                              setBusyIds((prev) => ({ ...prev, [sk.id]: false }));
                            }
                          }}
                          className="rounded-lg bg-danger px-2 py-1 text-[11px] font-medium text-on-solid disabled:opacity-50"
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteSkillId(null)}
                          className="rounded-lg border border-subtle bg-elevated px-2 py-1 text-[11px] text-fg-secondary hover:bg-hover"
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        aria-label={`删除 Skill ${sk.name}`}
                        title="删除"
                        onClick={() => setConfirmDeleteSkillId(sk.id)}
                        className="inline-flex items-center rounded-lg border border-subtle bg-elevated p-1 text-fg-muted hover:bg-hover hover:text-danger disabled:opacity-50"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                    <ToggleSwitch
                      enabled={isEnabled}
                      disabled={isBusy}
                      ariaLabel={`${isEnabled ? "停用" : "启用"} Skill ${sk.name}`}
                      onToggle={() => void handleToggleSkill(sk)}
                    />
                  </div>
                </div>

                {isExpanded && !isEditing && (
                  <div
                    data-testid={`skill-preview-${sk.id}`}
                    className="mt-2.5 rounded-lg p-2.5 bg-composer border border-subtle"
                  >
                    <div className="mb-1.5 flex items-center justify-between gap-2 text-[10px] text-fg-muted">
                      <span className="font-code truncate">{sk.path}</span>
                      <span>只读预览</span>
                    </div>
                    {isLoadingPreview ? (
                      <div className="flex items-center gap-1.5 py-2 text-[11px] text-fg-muted">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>正在加载 SKILL.md...</span>
                      </div>
                    ) : (
                      <pre className="font-code slim-scroll max-h-56 overflow-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-fg">
                        {previewCache[sk.id]?.content ?? ""}
                      </pre>
                    )}
                  </div>
                )}

                {isEditing && (
                  <div
                    data-testid={`skill-editor-${sk.id}`}
                    className="mt-2.5 space-y-2 rounded-lg p-2.5 bg-composer border border-subtle"
                  >
                    <div className="flex items-center justify-between gap-2 text-[10px] text-fg-muted">
                      <span className="font-code truncate">{sk.path}</span>
                      <button
                        type="button"
                        aria-label={`关闭 ${sk.name} 编辑面板`}
                        onClick={() => setEditingSkillId(null)}
                        className="rounded-md p-1 hover:bg-hover text-fg-muted"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                    {isLoadingEdit ? (
                      <div className="flex items-center gap-1.5 py-2 text-[11px] text-fg-muted">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>正在加载 SKILL.md...</span>
                      </div>
                    ) : (
                      <>
                        <textarea
                          rows={8}
                          aria-label={`编辑 ${sk.name} 的 SKILL.md 内容`}
                          value={editDraftContent}
                          disabled={savingEdit}
                          onChange={(e) => setEditDraftContent(e.target.value)}
                          className="font-code w-full rounded-lg p-2.5 text-[11px] leading-relaxed outline-none disabled:opacity-60 bg-elevated border border-strong text-fg"
                        />
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-code text-[10px] text-fg-muted">
                            {editDraftContent.length} 字符 · 约 {estimateDraftTokens(editDraftContent)} Token
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={savingEdit}
                              onClick={() => setEditingSkillId(null)}
                              className="rounded-lg px-2.5 py-1 text-[11px] font-medium hover:bg-hover bg-elevated border border-subtle"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              disabled={savingEdit || editDraftContent === editOriginalContent}
                              onClick={() => void handleSaveEditedSkill(sk)}
                              className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium text-on-solid disabled:opacity-60 bg-accent"
                            >
                              {savingEdit ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Save className="h-3 w-3" />
                              )}
                              <span>{savingEdit ? "正在保存..." : "保存技能"}</span>
                            </button>
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <section
      data-setting-anchor="customize-skills"
      className={`space-y-2 ${highlightedAnchor === "customize-skills" ? "rounded-xl p-2 -mx-2 ring-2 ring-accent/50 transition" : ""}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-semibold">已发现 Skills（{skills.length}）</div>
        <div className="flex flex-wrap items-center gap-2">
          {skills.length > 0 && (
            <div className="font-code text-[11px] text-fg-muted">
              已启用 {enabledSkills.length} 个 · {activeTokens} Token
            </div>
          )}
          <button
            type="button"
            aria-label="新建技能"
            onClick={() => {
              setSkillError(null);
              setCreatorScope("project");
              setCreatorPanel((cur) => (cur === "create" ? "none" : "create"));
            }}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium hover:bg-hover bg-sidebar border border-subtle text-fg-secondary"
          >
            <Plus className="h-3 w-3" />
            <span>新建技能</span>
          </button>
          <button
            type="button"
            aria-label="导入技能"
            onClick={() => {
              setSkillError(null);
              setCreatorScope("project");
              setCreatorPanel((cur) => (cur === "import" ? "none" : "import"));
            }}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium hover:bg-hover bg-sidebar border border-subtle text-fg-secondary"
          >
            <Upload className="h-3 w-3" />
            <span>导入技能</span>
          </button>
        </div>
      </div>

      {skillError && (
        <div
          role="alert"
          className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-[11px] text-diff-del-fg"
        >
          {skillError}
        </div>
      )}

      {creatorPanel === "create" && (
        <div
          data-testid="skill-create-panel"
          className="space-y-2.5 rounded-xl p-3 bg-composer border border-subtle"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-fg">新建技能</span>
            <div className="flex items-center gap-1.5">
              <div className="inline-flex rounded-lg border border-subtle bg-sidebar p-0.5">
                <button
                  type="button"
                  onClick={() => setCreatorScope("project")}
                  className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${
                    creatorScope === "project" ? "bg-accent text-on-solid" : "text-fg-secondary hover:bg-hover"
                  }`}
                >
                  项目
                </button>
                <button
                  type="button"
                  onClick={() => setCreatorScope("global")}
                  className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${
                    creatorScope === "global" ? "bg-accent text-on-solid" : "text-fg-secondary hover:bg-hover"
                  }`}
                >
                  全局
                </button>
              </div>
              <button
                type="button"
                aria-label="关闭新建技能面板"
                onClick={() => setCreatorPanel("none")}
                className="rounded-md p-1 hover:bg-hover text-fg-muted"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <label className="space-y-1 text-[11px]">
              <span className="block text-fg-secondary">技能标识</span>
              <input
                type="text"
                aria-label="技能标识"
                placeholder="例如：my-skill"
                value={newSkillId}
                disabled={submittingCreate}
                onChange={(e) => {
                  const next = e.target.value;
                  setNewSkillId(next);
                  syncTemplateIfUntouched(next, newSkillDisplayName, newSkillDescription);
                }}
                className="font-code w-full rounded-lg border border-strong bg-elevated px-2.5 py-1 text-[11px] text-fg outline-none disabled:opacity-60"
              />
            </label>
            <label className="space-y-1 text-[11px]">
              <span className="block text-fg-secondary">显示名称（可选）</span>
              <input
                type="text"
                aria-label="技能显示名称"
                placeholder="例如：代码审查助手"
                value={newSkillDisplayName}
                disabled={submittingCreate}
                onChange={(e) => {
                  const next = e.target.value;
                  setNewSkillDisplayName(next);
                  syncTemplateIfUntouched(newSkillId, next, newSkillDescription);
                }}
                className="w-full rounded-lg border border-strong bg-elevated px-2.5 py-1 text-[11px] text-fg outline-none disabled:opacity-60"
              />
            </label>
            <label className="space-y-1 text-[11px]">
              <span className="block text-fg-secondary">简短描述（可选）</span>
              <input
                type="text"
                aria-label="技能简短描述"
                placeholder="一句话概括用途"
                value={newSkillDescription}
                disabled={submittingCreate}
                onChange={(e) => {
                  const next = e.target.value;
                  setNewSkillDescription(next);
                  syncTemplateIfUntouched(newSkillId, newSkillDisplayName, next);
                }}
                className="w-full rounded-lg border border-strong bg-elevated px-2.5 py-1 text-[11px] text-fg outline-none disabled:opacity-60"
              />
            </label>
          </div>

          <div className="space-y-1">
            <span className="block text-[11px] text-fg-secondary">SKILL.md 正文</span>
            <textarea
              rows={7}
              aria-label="新建技能 SKILL.md 编辑器"
              value={newSkillContent}
              disabled={submittingCreate}
              onChange={(e) => {
                setNewContentEdited(true);
                setNewSkillContent(e.target.value);
              }}
              className="font-code w-full rounded-lg p-2.5 text-[11px] leading-relaxed outline-none disabled:opacity-60 bg-elevated border border-strong text-fg"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-code text-[10px] text-fg-muted">
              {newSkillContent.length} 字符 · 约 {estimateDraftTokens(newSkillContent)} Token
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={submittingCreate}
                onClick={() => setCreatorPanel("none")}
                className="rounded-lg px-2.5 py-1 text-[11px] font-medium hover:bg-hover bg-elevated border border-subtle"
              >
                取消
              </button>
              <button
                type="button"
                disabled={submittingCreate}
                onClick={() => void handleCreateSkill()}
                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium text-on-solid disabled:opacity-60 bg-accent"
              >
                {submittingCreate ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Save className="h-3 w-3" />
                )}
                <span>{submittingCreate ? "正在创建..." : "创建技能"}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {creatorPanel === "import" && (
        <div
          data-testid="skill-import-panel"
          className="space-y-2.5 rounded-xl p-3 bg-composer border border-subtle"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-fg">导入技能目录</span>
            <div className="flex items-center gap-1.5">
              <div className="inline-flex rounded-lg border border-subtle bg-sidebar p-0.5">
                <button
                  type="button"
                  onClick={() => setCreatorScope("project")}
                  className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${
                    creatorScope === "project" ? "bg-accent text-on-solid" : "text-fg-secondary hover:bg-hover"
                  }`}
                >
                  项目
                </button>
                <button
                  type="button"
                  onClick={() => setCreatorScope("global")}
                  className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${
                    creatorScope === "global" ? "bg-accent text-on-solid" : "text-fg-secondary hover:bg-hover"
                  }`}
                >
                  全局
                </button>
              </div>
              <button
                type="button"
                aria-label="关闭导入技能面板"
                onClick={() => setCreatorPanel("none")}
                className="rounded-md p-1 hover:bg-hover text-fg-muted"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <input
            ref={importInputRef}
            type="file"
            multiple
            aria-label="选择要导入的技能目录"
            className="hidden"
            {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
            onChange={(e) => void handleImportDirectorySelected(e.target.files)}
          />

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="space-y-1 text-[11px]">
              <span className="block text-fg-secondary">目标技能标识</span>
              <input
                type="text"
                aria-label="导入技能标识"
                placeholder="选择目录后自动识别或手动输入"
                value={importSkillId}
                disabled={submittingImport}
                onChange={(e) => setImportSkillId(e.target.value)}
                className="font-code w-full rounded-lg border border-strong bg-elevated px-2.5 py-1 text-[11px] text-fg outline-none disabled:opacity-60"
              />
            </label>
            <div className="flex items-end gap-2">
              <button
                type="button"
                disabled={submittingImport}
                onClick={() => importInputRef.current?.click()}
                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium hover:bg-hover bg-elevated border border-subtle text-fg-secondary"
              >
                <Upload className="h-3 w-3" />
                <span>选择本地目录</span>
              </button>
              {importFiles.length > 0 && (
                <span className="font-code text-[11px] text-fg-muted">
                  已选 {importFiles.length} 个文件（{formatImportBytes(importTotalBytes)}）
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex cursor-pointer items-center gap-2 text-[11px] text-fg-secondary">
              <Switch
                aria-label="覆盖同名技能"
                checked={importOverwrite}
                disabled={submittingImport}
                onCheckedChange={setImportOverwrite}
              />
              <span>覆盖同名技能</span>
            </label>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={submittingImport}
                onClick={() => setCreatorPanel("none")}
                className="rounded-lg px-2.5 py-1 text-[11px] font-medium hover:bg-hover bg-elevated border border-subtle"
              >
                取消
              </button>
              <button
                type="button"
                disabled={submittingImport}
                onClick={() => void handleConfirmImport()}
                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium text-on-solid disabled:opacity-60 bg-accent"
              >
                {submittingImport ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Check className="h-3 w-3" />
                )}
                <span>{submittingImport ? "正在导入..." : "确认导入"}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {skills.length === 0 ? (
        creatorPanel === "none" && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-subtle px-3 py-4 text-xs text-fg-muted">
            <span>还没有技能</span>
            <button
              type="button"
              onClick={() => setCreatorPanel("create")}
              className="inline-flex items-center gap-1 rounded-lg border border-subtle bg-elevated px-2.5 py-1 text-[11px] font-medium text-fg hover:bg-hover"
            >
              <Plus className="h-3 w-3" />
              <span>新建技能</span>
            </button>
          </div>
        )
      ) : (
        <div className="space-y-3">
          {renderSkillGroup("项目级作用域", projectSkills)}
          {renderSkillGroup("全局作用域", globalSkills)}
        </div>
      )}
    </section>
  );
};

/**
 * Customize 弹窗内的 Memory 文件在线查看、编辑保存与按文件启停面板。
 * @author ding.shichen
 */
export const CustomizeMemorySection: React.FC<{
  modalOpen: boolean;
  highlightedAnchor?: string | null;
  onDirtyChange?: (dirty: boolean) => void;
}> = ({ modalOpen, highlightedAnchor = null, onDirtyChange }) => {
  const { toggleMemoryFile, readMemoryFile, writeMemoryFile, deleteMemoryFile, showToast } =
    useHarnessStore();
  const { memories } = useScopedConfigData();
  const [busyPaths, setBusyPaths] = useState<Record<string, boolean>>({});
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [editorMode, setEditorMode] = useState<"view" | "edit">("view");
  const [loadedContent, setLoadedContent] = useState<string>("");
  const [draftContent, setDraftContent] = useState<string>("");
  const [activeTitle, setActiveTitle] = useState<string>("");
  const [loadingRead, setLoadingRead] = useState(false);
  const [savingWrite, setSavingWrite] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);

  const isMemoryDirty = Boolean(activePath && editorMode === "edit" && draftContent !== loadedContent);

  useEffect(() => {
    onDirtyChange?.(isMemoryDirty);
  }, [isMemoryDirty, onDirtyChange]);

  useEffect(() => {
    if (!modalOpen) {
      setActivePath(null);
      setEditorMode("view");
      setLoadedContent("");
      setDraftContent("");
      setActiveTitle("");
      setLoadingRead(false);
      setSavingWrite(false);
      setMemoryError(null);
      setConfirmDeletePath(null);
    }
  }, [modalOpen]);

  const enabledMemories = memories.filter((m) => m.enabled !== false);
  const activeTokens = enabledMemories.reduce((acc, m) => acc + m.tokensEstimate, 0);
  const missingTemplates = MEMORY_QUICK_TEMPLATES.filter(
    (tpl) => !memories.some((m) => m.path === tpl.path)
  );

  const handleToggleMemory = async (mem: MemoryFileSummary) => {
    if (busyPaths[mem.path]) return;
    setMemoryError(null);
    setBusyPaths((prev) => ({ ...prev, [mem.path]: true }));
    try {
      await toggleMemoryFile(mem.path, mem.enabled === false);
    } catch (err) {
      setMemoryError(
        `切换记忆文件「${mem.title}」状态失败：${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setBusyPaths((prev) => ({ ...prev, [mem.path]: false }));
    }
  };

  const openMemoryPanel = async (mem: MemoryFileSummary, mode: "view" | "edit") => {
    if (activePath === mem.path && editorMode === mode) {
      setActivePath(null);
      return;
    }
    setMemoryError(null);
    setActivePath(mem.path);
    setActiveTitle(mem.title);
    setEditorMode(mode);
    setLoadingRead(true);
    try {
      const res = await readMemoryFile(mem.path);
      setLoadedContent(res.content);
      setDraftContent(res.content);
    } catch (err) {
      setMemoryError(
        `加载「${mem.title}」失败：${err instanceof Error ? err.message : String(err)}`
      );
      setActivePath(null);
    } finally {
      setLoadingRead(false);
    }
  };

  const openTemplateCreator = (tpl: (typeof MEMORY_QUICK_TEMPLATES)[number]) => {
    setMemoryError(null);
    setActivePath(tpl.path);
    setActiveTitle(tpl.title);
    setLoadedContent("");
    setDraftContent(tpl.template);
    setEditorMode("edit");
    setLoadingRead(false);
  };

  const handleSaveMemory = async () => {
    if (!activePath || savingWrite) return;
    setSavingWrite(true);
    setMemoryError(null);
    try {
      await writeMemoryFile(activePath, draftContent);
      setLoadedContent(draftContent);
      setEditorMode("view");
      showToast(`已保存记忆文件（${activePath}）。`);
    } catch (err) {
      setMemoryError(
        `保存「${activeTitle || activePath}」失败：${
          err instanceof Error ? err.message : String(err)
        }`
      );
    } finally {
      setSavingWrite(false);
    }
  };

  const renderMemoryPanel = (targetPath: string, title: string) => (
    <div
      data-testid={`memory-panel-${targetPath}`}
      className="mt-2.5 rounded-lg p-2.5 bg-composer border border-subtle"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="font-code truncate text-[10px] text-fg-muted">
          {targetPath}
        </span>
        <div className="flex items-center gap-1.5">
          {editorMode === "view" && !loadingRead && (
            <button
              type="button"
              aria-label={`编辑 ${title} 内容`}
              onClick={() => {
                setDraftContent(loadedContent);
                setEditorMode("edit");
              }}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium hover:bg-hover bg-elevated border border-subtle"
            >
              <Pencil className="h-3 w-3" />
              <span>编辑</span>
            </button>
          )}
          <button
            type="button"
            aria-label={`关闭 ${title} 面板`}
            onClick={() => setActivePath(null)}
            className="rounded-md p-1 hover:bg-hover text-fg-muted"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      </div>

      {loadingRead ? (
        <div className="flex items-center gap-1.5 py-2 text-[11px] text-fg-muted">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span>正在加载记忆文件...</span>
        </div>
      ) : editorMode === "edit" ? (
        <div className="space-y-2">
          <textarea
            rows={7}
            aria-label={`${title} 记忆编辑器`}
            value={draftContent}
            disabled={savingWrite}
            onChange={(e) => setDraftContent(e.target.value)}
            className="font-code w-full rounded-lg p-2.5 text-[11px] leading-relaxed outline-none disabled:opacity-60 bg-elevated border border-strong text-fg"
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-code text-[10px] text-fg-muted">
              {draftContent.length} 字符 · 约 {estimateDraftTokens(draftContent)} Token
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={savingWrite}
                onClick={() => {
                  if (memories.some((m) => m.path === targetPath)) {
                    setDraftContent(loadedContent);
                    setEditorMode("view");
                  } else {
                    setActivePath(null);
                  }
                }}
                className="rounded-lg px-2.5 py-1 text-[11px] font-medium hover:bg-hover bg-elevated border border-subtle"
              >
                取消
              </button>
              <button
                type="button"
                disabled={savingWrite || (memories.some((m) => m.path === targetPath) && draftContent === loadedContent)}
                onClick={() => void handleSaveMemory()}
                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium text-on-solid disabled:opacity-60 bg-accent"
              >
                {savingWrite ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                <span>{savingWrite ? "正在保存..." : "保存记忆"}</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <pre
          className="font-code slim-scroll max-h-56 overflow-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-fg"
        >
          {loadedContent || "（空文件）"}
        </pre>
      )}
    </div>
  );

  const activeTemplateCreation =
    activePath && !memories.some((m) => m.path === activePath)
      ? missingTemplates.find((t) => t.path === activePath)
      : undefined;

  return (
    <section
      data-setting-anchor="customize-memory"
      className={`space-y-2 ${highlightedAnchor === "customize-memory" ? "rounded-xl p-2 -mx-2 ring-2 ring-accent/50 transition" : ""}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-semibold">记忆文件（{memories.length}）</div>
        <div className="flex flex-wrap items-center gap-2">
          {memories.length > 0 && (
            <span className="font-code text-[11px] text-fg-muted">
              已启用 {enabledMemories.length} 个 · {activeTokens} Token
            </span>
          )}
          {missingTemplates.map((tpl) => (
            <button
              key={tpl.path}
              type="button"
              onClick={() => openTemplateCreator(tpl)}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium hover:bg-hover bg-sidebar border border-subtle text-fg-secondary"
            >
              <Plus className="h-3 w-3" />
              <span>创建 {tpl.path.split("/").pop()}</span>
            </button>
          ))}
        </div>
      </div>

      {memoryError && (
        <div
          role="alert"
          className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-[11px] text-diff-del-fg"
        >
          {memoryError}
        </div>
      )}

      {activeTemplateCreation && renderMemoryPanel(activeTemplateCreation.path, activeTemplateCreation.title)}

      {memories.length === 0 ? (
        !activeTemplateCreation && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-subtle px-3 py-4 text-xs text-fg-muted">
            <span>还没有记忆文件</span>
            {missingTemplates[0] && (
              <button
                type="button"
                onClick={() => openTemplateCreator(missingTemplates[0]!)}
                className="inline-flex items-center gap-1 rounded-lg border border-subtle bg-elevated px-2.5 py-1 text-[11px] font-medium text-fg hover:bg-hover"
              >
                <Plus className="h-3 w-3" />
                <span>创建 {missingTemplates[0].title}</span>
              </button>
            )}
          </div>
        )
      ) : (
        <div className="space-y-1.5">
          {memories.map((m) => {
            const isEnabled = m.enabled !== false;
            const isBusy = Boolean(busyPaths[m.path]);
            const isOpen = activePath === m.path;
            return (
              <div
                key={m.path}
                data-testid={`memory-item-${m.path}`}
                className="rounded-xl px-3 py-2.5 bg-sidebar border border-subtle"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className={`min-w-0 flex-1 ${isEnabled ? "" : "opacity-65"}`}>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <FileText className="h-3.5 w-3.5 shrink-0 text-fg-muted" />
                      <span className="truncate font-medium">{m.title}</span>
                      <ScopeBadge scope={m.scope} />
                      <span
                        className="font-code text-[10px] text-fg-muted"
                      >
                        {m.tokensEstimate} Token
                      </span>
                    </div>
                    <div className="font-code mt-0.5 truncate text-[10px] text-fg-muted">
                      {m.path}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      aria-label={
                        isOpen && editorMode === "view" ? `收起 ${m.title}` : `查看 ${m.title}`
                      }
                      onClick={() => void openMemoryPanel(m, "view")}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium hover:bg-hover bg-elevated border border-subtle text-fg-secondary"
                    >
                      {isOpen && editorMode === "view" ? (
                        <EyeOff className="h-3 w-3" />
                      ) : (
                        <Eye className="h-3 w-3" />
                      )}
                      <span>{isOpen && editorMode === "view" ? "收起" : "查看"}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`编辑 ${m.title}`}
                      onClick={() => void openMemoryPanel(m, "edit")}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium hover:bg-hover bg-elevated border border-subtle text-fg-secondary"
                    >
                      <Pencil className="h-3 w-3" />
                      <span>编辑</span>
                    </button>
                    {confirmDeletePath === m.path ? (
                      <>
                        <button
                          type="button"
                          disabled={isBusy}
                          aria-label={`确认删除记忆文件 ${m.title}`}
                          onClick={async () => {
                            if (busyPaths[m.path]) return;
                            setBusyPaths((prev) => ({ ...prev, [m.path]: true }));
                            setMemoryError(null);
                            try {
                              const deleted = await deleteMemoryFile(m.path);
                              setConfirmDeletePath(null);
                              if (deleted) {
                                if (activePath === m.path) setActivePath(null);
                                showToast(`已删除记忆文件（${m.path}）。`);
                              } else {
                                setMemoryError(`未找到可删除的记忆文件（${m.path}）。`);
                              }
                            } catch (err) {
                              setMemoryError(
                                `删除记忆文件「${m.title}」失败：${err instanceof Error ? err.message : String(err)}`
                              );
                            } finally {
                              setBusyPaths((prev) => ({ ...prev, [m.path]: false }));
                            }
                          }}
                          className="rounded-lg bg-danger px-2 py-1 text-[11px] font-medium text-on-solid disabled:opacity-50"
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeletePath(null)}
                          className="rounded-lg border border-subtle bg-elevated px-2 py-1 text-[11px] text-fg-secondary hover:bg-hover"
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        aria-label={`删除记忆文件 ${m.title}`}
                        title="删除"
                        onClick={() => setConfirmDeletePath(m.path)}
                        className="inline-flex items-center rounded-lg border border-subtle bg-elevated p-1 text-fg-muted hover:bg-hover hover:text-danger disabled:opacity-50"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                    <ToggleSwitch
                      enabled={isEnabled}
                      disabled={isBusy}
                      ariaLabel={`${isEnabled ? "停用" : "启用"}记忆文件 ${m.title}`}
                      onToggle={() => void handleToggleMemory(m)}
                    />
                  </div>
                </div>

                {isOpen && renderMemoryPanel(m.path, m.title)}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};

/**
 * 云端模式下按需打开查看与修改指定 Bot 的职责说明与长期记忆。
 * @author ding.shichen
 */
export const CustomizeBotsSection: React.FC<{ modalOpen: boolean }> = ({ modalOpen }) => {
  const {
    executionMode,
    platformBridge,
    currentUser,
    authStatus,
    bots,
    sessions,
    activeSessionId,
    customizeTargetBotId,
    cloudConnections,
    loadCloudConnections,
    refreshCloudBotsAndMembers,
    getCloudBotDetail,
    updateCloudBot,
    deleteCloudBot,
    getCloudBotBrowserProfile,
    clearCloudBotBrowserProfile
  } = useHarnessStore();
  const canManageCloudBots =
    executionMode === "cloud" || isUnifiedDesktopMode({ platformBridge, currentUser, authStatus });

  const [expanded, setExpanded] = useState(false);
  const [selectedBotId, setSelectedBotId] = useState<string>("");
  const [nameDraft, setNameDraft] = useState("");
  const [avatarDraft, setAvatarDraft] = useState<BotAvatar>(DEFAULT_BOT_AVATAR);
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [instructionsDraft, setInstructionsDraft] = useState("");
  const [memoryDraft, setMemoryDraft] = useState("");
  const [allowOwnerConnectionsDraft, setAllowOwnerConnectionsDraft] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [savingBot, setSavingBot] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deletingBot, setDeletingBot] = useState(false);
  const [browserProfile, setBrowserProfile] = useState<{
    hasProfile: boolean;
    cookieCount: number;
    originCount: number;
    lastTakeoverAt?: string | null;
  } | null>(null);
  const [clearingBrowserProfile, setClearingBrowserProfile] = useState(false);
  const [confirmingClearProfile, setConfirmingClearProfile] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const wasModalOpenRef = useRef(false);
  const lastTargetBotIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!modalOpen || !canManageCloudBots) {
      wasModalOpenRef.current = false;
      lastTargetBotIdRef.current = null;
      setAvatarPickerOpen(false);
      setAvatarUploading(false);
      setLoadingDetail(false);
      setConfirmingDelete(false);
      setConfirmingClearProfile(false);
      setFeedback(null);
      return;
    }
    const justOpened = !wasModalOpenRef.current;
    const targetChanged = customizeTargetBotId !== lastTargetBotIdRef.current;
    wasModalOpenRef.current = true;
    lastTargetBotIdRef.current = customizeTargetBotId;

    if (!justOpened && !targetChanged) {
      return;
    }

    void refreshCloudBotsAndMembers();
    void loadCloudConnections();
    if (customizeTargetBotId) {
      setSelectedBotId(customizeTargetBotId);
      setExpanded(true);
      return;
    }
    if (justOpened) {
      const activeSess = sessionsRef.current.find((s) => s.id === activeSessionIdRef.current);
      if (activeSess?.kind === "bot_dm" && activeSess.botId) {
        setSelectedBotId(activeSess.botId);
        setExpanded(true);
      }
    }
  }, [
    modalOpen,
    canManageCloudBots,
    customizeTargetBotId,
    refreshCloudBotsAndMembers
  ]);

  const ownedBots = bots.filter((b) => b.isOwner !== false);
  const firstBotId = ownedBots[0]?.id ?? "";
  const effectiveBotId = ownedBots.some((b) => b.id === selectedBotId)
    ? selectedBotId
    : customizeTargetBotId && ownedBots.some((b) => b.id === customizeTargetBotId)
      ? customizeTargetBotId
      : firstBotId;

  useEffect(() => {
    if (!modalOpen || !expanded || !canManageCloudBots) return;
    if (!effectiveBotId) return;
    if (effectiveBotId !== selectedBotId) {
      setSelectedBotId(effectiveBotId);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    setConfirmingDelete(false);
    setConfirmingClearProfile(false);
    setAvatarPickerOpen(false);
    setFeedback(null);
    setBrowserProfile(null);
    void getCloudBotBrowserProfile?.(effectiveBotId).then((prof) => {
      if (!cancelled) setBrowserProfile(prof);
    });
    void getCloudBotDetail(effectiveBotId)
      .then((detail) => {
        if (cancelled) return;
        setNameDraft(detail.name);
        setAvatarDraft(detail.avatar ?? DEFAULT_BOT_AVATAR);
        setInstructionsDraft(detail.instructions);
        setMemoryDraft(detail.memoryContent);
        setAllowOwnerConnectionsDraft(detail.allowOwnerConnections !== false);
      })
      .catch((err) => {
        if (cancelled) return;
        setFeedback({
          ok: false,
          text: normalizeBotAvatarError(err, "读取失败，请稍后重试")
        });
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    modalOpen,
    expanded,
    canManageCloudBots,
    effectiveBotId,
    selectedBotId,
    getCloudBotDetail,
    getCloudBotBrowserProfile
  ]);

  if (!canManageCloudBots) return null;

  const selectedBot = ownedBots.find((b) => b.id === selectedBotId);

  const handleSaveBot = async () => {
    if (!selectedBotId || savingBot || deletingBot || avatarUploading) return;
    setSavingBot(true);
    setFeedback(null);
    try {
      const updated = await updateCloudBot({
        botId: selectedBotId,
        name: nameDraft.trim() || undefined,
        instructions: instructionsDraft,
        memoryContent: memoryDraft,
        avatar: toBotAvatarInput(avatarDraft),
        allowOwnerConnections: allowOwnerConnectionsDraft
      });
      if (updated.avatar) {
        setAvatarDraft(updated.avatar);
      }
      setAvatarPickerOpen(false);
      setAllowOwnerConnectionsDraft(updated.allowOwnerConnections !== false);
      setFeedback({ ok: true, text: "已保存" });
    } catch (err) {
      setFeedback({
        ok: false,
        text: normalizeBotAvatarError(err, "保存失败，请稍后重试")
      });
    } finally {
      setSavingBot(false);
    }
  };

  const handleDeleteBot = async () => {
    if (!selectedBotId || deletingBot) return;
    setDeletingBot(true);
    setFeedback(null);
    try {
      await deleteCloudBot(selectedBotId);
      setConfirmingDelete(false);
      setAvatarPickerOpen(false);
      setSelectedBotId("");
    } catch (err) {
      setConfirmingDelete(false);
      setFeedback({
        ok: false,
        text: err instanceof Error ? err.message : "删除失败，请稍后重试。"
      });
    } finally {
      setDeletingBot(false);
    }
  };

  return (
    <section
      data-testid="customize-cloud-bots-section"
      className="pt-3 border-t border-subtle"
    >
      <div className="flex items-center justify-between">
        <button
          type="button"
          data-testid="customize-bots-toggle-btn"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex items-center gap-1.5 text-sm font-semibold text-fg hover:opacity-85"
        >
          <span>Bot 说明与记忆</span>
          <span className="text-xs font-normal text-fg-muted">
            {expanded ? "收起" : "打开"}
          </span>
        </button>
      </div>

      {expanded && (
        <div className="mt-2.5 space-y-3">
          {ownedBots.length === 0 ? (
            <div className="rounded-xl px-3 py-2.5 text-xs bg-sidebar border border-subtle text-fg-muted">
              还没有 Bot
            </div>
          ) : (
            <>
              {ownedBots.length > 1 && (
                <div className="flex flex-wrap gap-1.5">
                  {ownedBots.map((b) => {
                    const isSelected = b.id === selectedBotId;
                    return (
                      <button
                        key={b.id}
                        type="button"
                        data-testid={`customize-select-bot-${b.id}`}
                        disabled={savingBot || deletingBot || avatarUploading}
                        onClick={() => {
                          setSelectedBotId(b.id);
                          setAvatarPickerOpen(false);
                        }}
                        className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition disabled:opacity-60 ${
                          isSelected
                            ? "bg-active text-fg border border-strong"
                            : "bg-sidebar text-fg-secondary border border-subtle hover:bg-hover"
                        }`}
                      >
                        <BotAvatarView avatar={b.avatar} name={b.name} size="xs" />
                        <span>{b.name}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              {loadingDetail ? (
                <div className="py-3 text-xs text-fg-muted">加载中...</div>
              ) : (
                <div className="space-y-3 rounded-xl p-3 bg-sidebar border border-subtle">
                  <div className="flex items-start gap-3">
                    <button
                      type="button"
                      data-testid="customize-bot-avatar-trigger"
                      aria-label="头像"
                      aria-expanded={avatarPickerOpen}
                      disabled={savingBot || deletingBot || avatarUploading}
                      onClick={() => setAvatarPickerOpen((prev) => !prev)}
                      className={`shrink-0 rounded-full transition hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        avatarPickerOpen ? "ring-2 ring-accent" : ""
                      }`}
                    >
                      <BotAvatarView
                        avatar={avatarDraft}
                        name={nameDraft || selectedBot?.name || "Bot"}
                        size="lg"
                        testId="customize-bot-avatar-preview"
                      />
                    </button>
                    <div className="min-w-0 flex-1 space-y-3">
                      <div>
                        <label className="mb-1 block text-xs font-medium text-fg-secondary">
                          名字
                        </label>
                        <input
                          type="text"
                          data-testid="customize-bot-name-input"
                          value={nameDraft}
                          onChange={(e) => {
                            setNameDraft(e.target.value);
                            setFeedback(null);
                          }}
                          className="w-full rounded-xl px-3 py-1.5 text-xs outline-none bg-composer border border-subtle text-fg"
                        />
                      </div>
                      {avatarPickerOpen && (
                        <BotAvatarPicker
                          value={avatarDraft}
                          surfaceClassName="bg-composer"
                          disabled={savingBot || deletingBot}
                          onChange={(next) => {
                            setAvatarDraft(next);
                            setFeedback(null);
                          }}
                          onUploadingChange={setAvatarUploading}
                          onError={(msg) => setFeedback(msg ? { ok: false, text: msg } : null)}
                        />
                      )}
                      <div>
                        <label className="mb-1 block text-xs font-medium text-fg-secondary">
                          说明
                        </label>
                        <textarea
                          rows={3}
                          data-testid="customize-bot-instructions-input"
                          value={instructionsDraft}
                          onChange={(e) => {
                            setInstructionsDraft(e.target.value);
                            setFeedback(null);
                          }}
                          className="w-full resize-none rounded-xl p-2.5 text-xs outline-none bg-composer border border-subtle text-fg"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs font-medium text-fg-secondary">
                          记忆
                        </label>
                        <textarea
                          rows={4}
                          data-testid="customize-bot-memory-input"
                          value={memoryDraft}
                          onChange={(e) => {
                            setMemoryDraft(e.target.value);
                            setFeedback(null);
                          }}
                          className="w-full resize-none rounded-xl p-2.5 text-xs outline-none bg-composer border border-subtle text-fg"
                        />
                      </div>
                    </div>
                  </div>
                  {(() => {
                    const githubConn = cloudConnections.find((c) => c.id === "github");
                    const githubConnected = Boolean(githubConn?.connected);
                    const githubExpired = githubConn?.status === "expired";
                    return (
                      <div
                        data-testid="customize-bot-connections-section"
                        className="flex items-center justify-between gap-3 border-t border-subtle pt-3"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-medium text-fg">共享 GitHub 连接</div>
                          <div
                            data-testid="customize-bot-github-status"
                            className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] text-fg-secondary"
                          >
                            <span className="truncate">
                              {githubConnected
                                ? githubConn?.accountLabel
                                  ? `GitHub · ${githubConn.accountLabel}`
                                  : "GitHub · 已连接"
                                : githubExpired
                                  ? "GitHub · 授权已失效"
                                  : "GitHub · 未连接"}
                            </span>
                            {!githubConnected && (
                              <button
                                type="button"
                                data-testid="customize-connect-github-btn"
                                onClick={() => useHarnessStore.getState().openSettings("mcp")}
                                className="shrink-0 text-[11px] font-medium text-accent hover:underline"
                              >
                                {githubExpired ? "重新连接" : "去连接"}
                              </button>
                            )}
                          </div>
                        </div>
                        <Switch
                          checked={githubConnected ? allowOwnerConnectionsDraft : false}
                          disabled={savingBot || deletingBot || !githubConnected}
                          aria-label="共享 GitHub 连接"
                          data-testid="customize-bot-allow-connections-toggle"
                          onCheckedChange={(checked) => {
                            if (!githubConnected) return;
                            setAllowOwnerConnectionsDraft(checked);
                            setFeedback(null);
                          }}
                        />
                      </div>
                    );
                  })()}
                  <div
                    data-testid="customize-bot-browser-profile-section"
                    className="space-y-2 border-t border-subtle pt-3"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-medium text-fg">浏览器登录态</div>
                        <div
                          data-testid="customize-bot-browser-profile-status"
                          className="mt-0.5 truncate text-[11px] text-fg-secondary"
                        >
                          {browserProfile?.hasProfile
                            ? `已保存 ${browserProfile.cookieCount} 项 Cookie · ${browserProfile.originCount} 个站点${
                                browserProfile.lastTakeoverAt
                                  ? ` · 最近接管 ${new Date(browserProfile.lastTakeoverAt).toLocaleString("zh-CN")}`
                                  : ""
                              }`
                            : "暂无保存的网站登录态"}
                        </div>
                      </div>
                      {!confirmingClearProfile && (
                        <button
                          type="button"
                          data-testid="customize-bot-clear-browser-profile-btn"
                          disabled={
                            !selectedBotId ||
                            clearingBrowserProfile ||
                            savingBot ||
                            deletingBot ||
                            !browserProfile?.hasProfile
                          }
                          onClick={() => {
                            setFeedback(null);
                            setConfirmingClearProfile(true);
                          }}
                          className="shrink-0 rounded-lg border border-subtle bg-composer px-2.5 py-1 text-xs text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-50"
                        >
                          清除登录态
                        </button>
                      )}
                    </div>
                    {confirmingClearProfile && (
                      <div
                        data-testid="customize-bot-clear-browser-profile-confirm"
                        className="flex items-center justify-between gap-2 rounded-xl border border-subtle bg-composer px-3 py-2 text-xs"
                      >
                        <span className="min-w-0 flex-1 text-fg">
                          确认清除该 Bot 已保存的网站登录态？清除后下次访问受保护站点需重新扫码或登录。
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={clearingBrowserProfile}
                            onClick={() => setConfirmingClearProfile(false)}
                            className="rounded-lg px-2.5 py-1 text-xs text-fg-secondary hover:bg-hover disabled:opacity-60"
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            data-testid="customize-bot-clear-browser-profile-confirm-btn"
                            disabled={clearingBrowserProfile}
                            onClick={async () => {
                              if (!selectedBotId || clearingBrowserProfile) return;
                              setClearingBrowserProfile(true);
                              setFeedback(null);
                              try {
                                const ok = await clearCloudBotBrowserProfile(selectedBotId);
                                if (ok) {
                                  setBrowserProfile({
                                    hasProfile: false,
                                    cookieCount: 0,
                                    originCount: 0,
                                    lastTakeoverAt: null
                                  });
                                  setConfirmingClearProfile(false);
                                } else {
                                  setConfirmingClearProfile(false);
                                  setFeedback({ ok: false, text: "清除浏览器登录态失败，请稍后重试。" });
                                }
                              } finally {
                                setClearingBrowserProfile(false);
                              }
                            }}
                            className="rounded-lg bg-danger/10 px-2.5 py-1 text-xs font-medium text-danger hover:opacity-85 disabled:opacity-60"
                          >
                            {clearingBrowserProfile ? "清除中..." : "确认清除"}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="space-y-2">
                    {confirmingDelete && (
                      <div
                        data-testid="customize-bot-delete-confirm"
                        className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs bg-composer border border-subtle"
                      >
                        <span className="min-w-0 flex-1 text-fg">
                          确认永久删除 Bot「{nameDraft.trim() || selectedBot?.name || "该 Bot"}」？删除后不可恢复，所在群聊中的该 Bot 会一并移出。
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            data-testid="customize-bot-delete-cancel-btn"
                            disabled={deletingBot}
                            onClick={() => setConfirmingDelete(false)}
                            className="rounded-lg px-2.5 py-1 text-xs text-fg-secondary hover:bg-hover disabled:opacity-60"
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            data-testid="customize-bot-delete-confirm-btn"
                            disabled={deletingBot}
                            onClick={() => void handleDeleteBot()}
                            className="rounded-lg px-2.5 py-1 text-xs font-medium text-danger bg-danger/10 hover:opacity-85 disabled:opacity-60"
                          >
                            {deletingBot ? "删除中..." : "确认删除"}
                          </button>
                        </div>
                      </div>
                    )}
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        {!confirmingDelete && (
                          <button
                            type="button"
                            data-testid="customize-bot-delete-btn"
                            disabled={savingBot || deletingBot || avatarUploading}
                            onClick={() => {
                              setFeedback(null);
                              setConfirmingDelete(true);
                            }}
                            className="rounded-lg px-2 py-1 text-xs text-fg-muted hover:text-danger hover:bg-hover disabled:opacity-60"
                          >
                            删除 Bot
                          </button>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        {feedback && (
                          <span
                            role={feedback.ok ? "status" : "alert"}
                            data-testid="customize-bot-feedback"
                            className={`text-xs ${feedback.ok ? "text-fg-secondary" : "text-danger"}`}
                          >
                            {feedback.text}
                          </span>
                        )}
                        <button
                          type="button"
                          data-testid="customize-bot-save-btn"
                          disabled={savingBot || deletingBot || avatarUploading || !nameDraft.trim()}
                          onClick={() => void handleSaveBot()}
                          className="rounded-xl px-3 py-1.5 text-xs font-medium text-on-solid disabled:opacity-60 bg-accent"
                        >
                          {savingBot ? "保存中..." : "保存"}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
};
