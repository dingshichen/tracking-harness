import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useAui } from "@assistant-ui/react";
import type { AttachmentRef } from "@tracking-harness/protocol";
import type { IPlatformBridge } from "../../bridge/platform-bridge.js";
import type { HarnessRpcClient } from "../../client/harness-client.js";
import {
  isBotOrGroupSession,
  resolveActiveSession,
  useHarnessStore
} from "../../store/useHarnessStore.js";
import {
  extractFilesFromClipboardData,
  extractFilesFromDataTransfer,
  formatUploadFailureReason,
  hasDraggableFiles,
  prepareBrowserFileForUpload,
  preparePickedLocalFileForUpload,
  prepareWorkspaceFileForUpload,
  resolveBrowserUploadFileName,
  shouldPreventPasteDefault,
  type WorkspaceAttachmentSource
} from "../../utils/attachment-upload.js";

export interface ComposerAttachmentIngress {
  uploadBrowserFiles: (
    files: File[],
    options?: { preflightFailures?: string[]; originSessionId?: string | null }
  ) => Promise<void>;
  uploadWorkspaceFiles: (
    files: WorkspaceAttachmentSource[],
    options?: { originSessionId?: string | null }
  ) => Promise<void>;
}

interface UseComposerAttachmentsParams {
  platformBridge: IPlatformBridge;
  client: HarnessRpcClient;
  activeSessionId: string | null;
  currentSessionKey: string;
  isSessionReadOnly: boolean;
  isCloudOfflineReadOnly: boolean;
  isRemoteReadOnly: boolean;
  awaitingKind: string;
  isDropTargetActive: boolean;
  dropZoneManagedByParent: boolean;
  attachmentIngressRef?: React.MutableRefObject<ComposerAttachmentIngress | null>;
  addPendingAttachment: (att: AttachmentRef, targetSessionId?: string | null) => void;
  sendMessage: (
    content: string,
    replyMeta?: {
      replyToMessageId?: string;
      replyMode?: "quote" | "thread";
      replyPreview?: {
        messageId: string;
        senderName: string;
        snippet: string;
      };
    }
  ) => Promise<boolean>;
  closePlusMenu: () => void;
  setComposerText: (next: string) => void;
  focusComposerInput: (moveCaretToEnd?: boolean) => void;
}

/**
 * 统一封装附件上传队列、拖拽/粘贴处理、Ctrl/Cmd+U 快捷键及纯附件发送逻辑。
 * @author ding.shichen
 */
export function useComposerAttachments({
  platformBridge,
  client,
  activeSessionId,
  currentSessionKey,
  isSessionReadOnly,
  isCloudOfflineReadOnly,
  isRemoteReadOnly,
  awaitingKind,
  isDropTargetActive,
  dropZoneManagedByParent,
  attachmentIngressRef,
  addPendingAttachment,
  sendMessage,
  closePlusMenu,
  setComposerText,
  focusComposerInput
}: UseComposerAttachmentsParams) {
  const aui = useAui();
  const [uploadingBySession, setUploadingBySession] = useState<Record<string, number>>({});
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [localDragActive, setLocalDragActive] = useState(false);
  const localDragDepthRef = useRef(0);
  const uploadingCount = uploadingBySession[currentSessionKey] ?? 0;
  const [sendingAttachmentsBySession, setSendingAttachmentsBySession] = useState<
    Record<string, boolean>
  >({});
  const sendingAttachmentsRef = useRef<Set<string>>(new Set());
  const isSendingAttachmentsOnly = Boolean(sendingAttachmentsBySession[currentSessionKey]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setUploadError(null);
    localDragDepthRef.current = 0;
    setLocalDragActive(false);
  }, [activeSessionId]);

  const getEffectiveSessionId = () => {
    const state = useHarnessStore.getState();
    return state.loadingSessionId
      ? (state.composerDraftSessionId ?? state.activeSessionId)
      : state.activeSessionId;
  };

  const uploadAttachmentBatch = async <T,>(
    items: T[],
    resolvePayload: (item: T) => Promise<{ name: string; contentBase64: string; mimeType?: string }>,
    getItemName: (item: T) => string,
    originSessionId: string | null = getEffectiveSessionId(),
    preflightFailures: string[] = []
  ) => {
    if (items.length === 0) {
      if (preflightFailures.length > 0 && getEffectiveSessionId() === originSessionId) {
        setUploadError(`上传失败：${preflightFailures.join("；")}`);
      }
      return;
    }
    let effectiveSessionId = originSessionId;
    const uploadStoreState = useHarnessStore.getState();
    const isAuthenticatedCloudUpload =
      uploadStoreState.environment?.mode === "sandbox" ||
      (uploadStoreState.executionMode === "cloud" &&
        (uploadStoreState.authStatus === "authenticated" || Boolean(uploadStoreState.currentUser)));
    if (!effectiveSessionId && isAuthenticatedCloudUpload) {
      try {
        effectiveSessionId = await useHarnessStore.getState().ensureActiveSession();
      } catch (err) {
        const reason = formatUploadFailureReason(err);
        setUploadError(`上传失败：${reason}`);
        return;
      }
      if (!effectiveSessionId) {
        setUploadError("上传失败：未能创建云端会话空间。");
        return;
      }
    }
    const originKey = effectiveSessionId ?? "__none__";
    setUploadError(null);
    setUploadingBySession((prev) => ({
      ...prev,
      [originKey]: (prev[originKey] ?? 0) + items.length
    }));
    const failures: string[] = [...preflightFailures];
    for (const item of items) {
      try {
        const payload = await resolvePayload(item);
        const ref = await client.uploadFile({
          ...payload,
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {})
        });
        addPendingAttachment(ref, effectiveSessionId);
      } catch (err) {
        const reason = formatUploadFailureReason(err);
        failures.push(`${getItemName(item)}（${reason}）`);
      } finally {
        setUploadingBySession((prev) => {
          const nextCount = Math.max(0, (prev[originKey] ?? 0) - 1);
          if (nextCount === 0) {
            if (!(originKey in prev)) return prev;
            const next = { ...prev };
            delete next[originKey];
            return next;
          }
          return { ...prev, [originKey]: nextCount };
        });
      }
    }
    if (
      failures.length > 0 &&
      (getEffectiveSessionId() === effectiveSessionId || getEffectiveSessionId() === originSessionId)
    ) {
      setUploadError(`上传失败：${failures.join("；")}`);
    }
  };

  const canStartAttachmentUpload = (originSessionId: string | null): boolean => {
    if (isSessionReadOnly) {
      return false;
    }
    if (isCloudOfflineReadOnly) {
      if (getEffectiveSessionId() === originSessionId) {
        setUploadError("当前网络已离线，恢复连接后再上传附件。");
      }
      return false;
    }
    if (isRemoteReadOnly && awaitingKind !== "takeover") {
      if (getEffectiveSessionId() === originSessionId) {
        setUploadError("当前会话正由其他设备控制，请先接管此会话后再上传附件。");
      }
      return false;
    }
    return true;
  };

  const uploadBrowserFiles = async (
    files: File[],
    options?: { preflightFailures?: string[]; originSessionId?: string | null }
  ) => {
    const preflightFailures = options?.preflightFailures ?? [];
    if (files.length === 0 && preflightFailures.length === 0) return;
    const originSessionId =
      options?.originSessionId !== undefined ? options.originSessionId : getEffectiveSessionId();

    if (!canStartAttachmentUpload(originSessionId)) return;

    const batchNow = Date.now();
    const indexedFiles = files.map((file, idx) => ({ file, idx }));
    await uploadAttachmentBatch(
      indexedFiles,
      ({ file, idx }) => prepareBrowserFileForUpload(file, { now: batchNow, index: idx }),
      ({ file, idx }) => resolveBrowserUploadFileName(file, { now: batchNow, index: idx }),
      originSessionId,
      preflightFailures
    );
  };

  const uploadWorkspaceFiles = async (
    files: WorkspaceAttachmentSource[],
    options?: { originSessionId?: string | null }
  ) => {
    if (files.length === 0) return;
    const originSessionId =
      options?.originSessionId !== undefined
        ? options.originSessionId
        : useHarnessStore.getState().activeSessionId;

    if (!canStartAttachmentUpload(originSessionId)) return;

    await uploadAttachmentBatch(
      files,
      (item) =>
        prepareWorkspaceFileForUpload(client, item, {
          sessionId: originSessionId ?? undefined
        }),
      (item) =>
        item.name?.trim() ||
        item.path.split(/[\\/]/).filter(Boolean).pop() ||
        item.path,
      originSessionId
    );
  };

  const uploadBrowserFilesRef = useRef(uploadBrowserFiles);
  uploadBrowserFilesRef.current = uploadBrowserFiles;
  const uploadWorkspaceFilesRef = useRef(uploadWorkspaceFiles);
  uploadWorkspaceFilesRef.current = uploadWorkspaceFiles;
  useLayoutEffect(() => {
    if (!attachmentIngressRef) return;
    attachmentIngressRef.current = {
      uploadBrowserFiles: (files, options) => uploadBrowserFilesRef.current(files, options),
      uploadWorkspaceFiles: (files, options) => uploadWorkspaceFilesRef.current(files, options)
    };
    return () => {
      attachmentIngressRef.current = null;
    };
  }, [attachmentIngressRef]);

  const handlePickFiles = async () => {
    closePlusMenu();
    if (isSessionReadOnly) {
      return;
    }
    if (platformBridge.pickFiles) {
      const originSessionId = getEffectiveSessionId();
      setUploadError(null);
      try {
        const picked = await platformBridge.pickFiles();
        await uploadAttachmentBatch(
          picked,
          async (f) => preparePickedLocalFileForUpload(f),
          (f) => f.name,
          originSessionId
        );
      } catch (err) {
        if (getEffectiveSessionId() === originSessionId) {
          const reason = formatUploadFailureReason(err);
          setUploadError(`选择文件失败：${reason || "未知错误"}`);
        }
      }
      return;
    }
    fileInputRef.current?.click();
  };

  const handleBrowserFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const originSessionId = getEffectiveSessionId();
    const inputEl = e.currentTarget ?? e.target;
    const files = Array.from(inputEl.files ?? []);
    inputEl.value = "";
    await uploadBrowserFiles(files, { originSessionId });
  };

  // Ctrl/Cmd+U 唤起文件上传（阻止浏览器默认“查看源代码”）
  const pickFilesRef = useRef(handlePickFiles);
  pickFilesRef.current = handlePickFiles;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "u") {
        e.preventDefault();
        void pickFilesRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const submitAttachmentsOnlyMessage = useCallback(async () => {
    const sessionKey = useHarnessStore.getState().activeSessionId ?? "__none__";
    if (sendingAttachmentsRef.current.has(sessionKey)) return;
    const rawInput = aui.composer.getState().text;
    if (rawInput) {
      setComposerText("");
    }
    sendingAttachmentsRef.current.add(sessionKey);
    setSendingAttachmentsBySession((prev) => ({ ...prev, [sessionKey]: true }));
    try {
      const state = useHarnessStore.getState();
      const replyTarget =
        isBotOrGroupSession(resolveActiveSession(state)) ? state.composerReplyTarget : null;
      const ok = await sendMessage(
        "",
        replyTarget
          ? {
              replyToMessageId: replyTarget.messageId,
              replyMode: "quote",
              replyPreview: replyTarget
            }
          : undefined
      );
      if (!ok && rawInput && !aui.composer.getState().text) {
        setComposerText(rawInput);
      }
    } finally {
      sendingAttachmentsRef.current.delete(sessionKey);
      setSendingAttachmentsBySession((prev) => {
        if (!(sessionKey in prev)) return prev;
        const next = { ...prev };
        delete next[sessionKey];
        return next;
      });
      focusComposerInput();
    }
  }, [aui, focusComposerInput, sendMessage, setComposerText]);

  const effectiveDropActive = Boolean(isDropTargetActive || localDragActive);

  const handleLocalDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (dropZoneManagedByParent || !hasDraggableFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    localDragDepthRef.current += 1;
    setLocalDragActive(true);
  };

  const handleLocalDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (dropZoneManagedByParent || !hasDraggableFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = "copy";
    }
    if (!localDragActive) {
      setLocalDragActive(true);
    }
  };

  const handleLocalDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (dropZoneManagedByParent || (!localDragActive && localDragDepthRef.current === 0)) return;
    localDragDepthRef.current = Math.max(0, localDragDepthRef.current - 1);
    const related = e.relatedTarget as Node | null;
    if (localDragDepthRef.current === 0 || !related || !e.currentTarget.contains(related)) {
      localDragDepthRef.current = 0;
      setLocalDragActive(false);
    }
  };

  const handleLocalDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (dropZoneManagedByParent) return;
    localDragDepthRef.current = 0;
    setLocalDragActive(false);
    if (!hasDraggableFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    const extracted = extractFilesFromDataTransfer(e.dataTransfer);
    if (extracted.hasAttachmentPayload) {
      void uploadBrowserFiles(extracted.files, { preflightFailures: extracted.failures });
    }
  };

  const handleLocalPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (dropZoneManagedByParent) return;
    const target = e.target;
    const isComposerInput =
      target instanceof Element && Boolean(target.closest('[data-testid="composer-input"]'));
    const isOtherEditable =
      !isComposerInput &&
      (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement);
    if (isOtherEditable) return;
    const extracted = extractFilesFromClipboardData(e.clipboardData);
    if (!extracted.hasAttachmentPayload) return;
    if (shouldPreventPasteDefault(e.clipboardData, extracted, isComposerInput)) {
      e.preventDefault();
    }
    void uploadBrowserFiles(extracted.files, { preflightFailures: extracted.failures });
  };

  return {
    fileInputRef,
    uploadingCount,
    uploadError,
    setUploadError,
    sendingAttachmentsRef,
    isSendingAttachmentsOnly,
    effectiveDropActive,
    handlePickFiles,
    handleBrowserFileChange,
    submitAttachmentsOnlyMessage,
    handleLocalDragEnter,
    handleLocalDragOver,
    handleLocalDragLeave,
    handleLocalDrop,
    handleLocalPaste
  };
}
