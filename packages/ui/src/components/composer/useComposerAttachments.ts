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
  resolveClientForOrigin,
  resolveSessionOrigin
} from "../../store/helpers/unified-desktop.js";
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
import { registerLocalAttachmentMediaPreview } from "../../utils/local-media-preview-cache.js";

function isInsideVncViewport(node: EventTarget | null): boolean {
  return node instanceof Element && Boolean(node.closest('[data-testid="novnc-viewport-root"]'));
}

function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "AbortError") return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  return false;
}

function waitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new DOMException("已取消上传", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException("已取消上传", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (!signal.aborted) resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        if (!signal.aborted) reject(err);
      }
    );
  });
}

function hasExplicitFileName(rawName: string | undefined): boolean {
  const trimmed = (rawName ?? "").trim();
  return Boolean(trimmed && trimmed !== "." && trimmed !== ".." && trimmed.toLowerCase() !== "blob");
}

function estimateBase64Bytes(contentBase64: string): number {
  const cleaned = contentBase64.replace(/\s+/g, "");
  if (!cleaned || /^=+$/.test(cleaned)) return 0;
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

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
  const uploadControllersRef = useRef<Map<string, Set<AbortController>>>(new Map());
  const seenSessionsRef = useRef<Set<string>>(new Set());

  const cancelUploadsForKey = useCallback((originKey: string) => {
    const controllers = uploadControllersRef.current.get(originKey);
    if (controllers) {
      uploadControllersRef.current.delete(originKey);
      for (const ctrl of controllers) {
        if (!ctrl.signal.aborted) {
          ctrl.abort();
        }
      }
    }
    setUploadingBySession((prev) => {
      if (!(originKey in prev)) return prev;
      const next = { ...prev };
      delete next[originKey];
      return next;
    });
  }, []);

  const cancelCurrentSessionUploads = useCallback(() => {
    cancelUploadsForKey(currentSessionKey);
  }, [cancelUploadsForKey, currentSessionKey]);

  // 组件卸载时中止全部尚未完成的附件上传批次
  useEffect(() => {
    return () => {
      for (const controllers of uploadControllersRef.current.values()) {
        for (const ctrl of controllers) {
          if (!ctrl.signal.aborted) ctrl.abort();
        }
      }
      uploadControllersRef.current.clear();
    };
  }, []);

  // 监听会话列表：一旦正在上传的目标会话被删除，自动中止其后台上传队列
  useEffect(() => {
    const collectKnownIds = (state: ReturnType<typeof useHarnessStore.getState>): Set<string> => {
      const ids = new Set<string>();
      for (const s of state.sessions) ids.add(s.id);
      for (const s of state.localSessions) ids.add(s.id);
      for (const s of state.cloudSessions) ids.add(s.id);
      if (state.activeEphemeralSession?.id) ids.add(state.activeEphemeralSession.id);
      return ids;
    };

    for (const id of collectKnownIds(useHarnessStore.getState())) {
      seenSessionsRef.current.add(id);
    }

    return useHarnessStore.subscribe((state) => {
      const present = collectKnownIds(state);
      for (const id of present) {
        seenSessionsRef.current.add(id);
      }
      for (const originKey of Array.from(uploadControllersRef.current.keys())) {
        if (originKey === "__none__") continue;
        if (
          seenSessionsRef.current.has(originKey) &&
          !present.has(originKey) &&
          state.activeSessionId !== originKey
        ) {
          cancelUploadsForKey(originKey);
        }
      }
    });
  }, [cancelUploadsForKey]);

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

  const resolveUploadClient = (sessionId: string | null): HarnessRpcClient => {
    const state = useHarnessStore.getState();
    const origin = resolveSessionOrigin(state, sessionId);
    return resolveClientForOrigin(state, origin) ?? client;
  };

  const getTargetPendingAttachments = (sessionId: string | null): AttachmentRef[] => {
    const state = useHarnessStore.getState();
    if (!sessionId || sessionId === state.activeSessionId) {
      return state.pendingAttachments;
    }
    return state.sessionDrafts[sessionId]?.pendingAttachments ?? [];
  };

  const notifyDuplicates = (duplicateNames: string[]) => {
    if (duplicateNames.length === 0) return;
    const uniqueNames = Array.from(new Set(duplicateNames));
    useHarnessStore
      .getState()
      .showToast(`已忽略重复附件：${uniqueNames.join("、")}`);
  };

  const uploadAttachmentBatch = async <T,>(
    items: T[],
    resolvePayload: (
      item: T,
      activeClient: HarnessRpcClient
    ) => Promise<{ name: string; contentBase64: string; mimeType?: string; localFile?: File }>,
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
    if (effectiveSessionId) {
      const s = useHarnessStore.getState();
      if (
        s.sessions.some((item) => item.id === effectiveSessionId) ||
        s.localSessions.some((item) => item.id === effectiveSessionId) ||
        s.cloudSessions.some((item) => item.id === effectiveSessionId)
      ) {
        seenSessionsRef.current.add(effectiveSessionId);
      }
    }

    const originKey = effectiveSessionId ?? "__none__";
    const controller = new AbortController();
    let bucket = uploadControllersRef.current.get(originKey);
    if (!bucket) {
      bucket = new Set();
      uploadControllersRef.current.set(originKey, bucket);
    }
    bucket.add(controller);

    setUploadError(null);
    let remainingCount = items.length;
    setUploadingBySession((prev) => ({
      ...prev,
      [originKey]: (prev[originKey] ?? 0) + items.length
    }));
    const decrementCount = (delta: number) => {
      if (delta <= 0) return;
      remainingCount = Math.max(0, remainingCount - delta);
      setUploadingBySession((prev) => {
        const nextCount = Math.max(0, (prev[originKey] ?? 0) - delta);
        if (nextCount === 0) {
          if (!(originKey in prev)) return prev;
          const next = { ...prev };
          delete next[originKey];
          return next;
        }
        return { ...prev, [originKey]: nextCount };
      });
    };

    const failures: string[] = [...preflightFailures];
    try {
      for (const item of items) {
        if (controller.signal.aborted) break;
        try {
          const activeClient = resolveUploadClient(effectiveSessionId);
          const payload = await waitWithAbort(
            resolvePayload(item, activeClient),
            controller.signal
          );
          if (controller.signal.aborted) break;
          const { localFile, ...uploadPayload } = payload;
          const latestClient = resolveUploadClient(effectiveSessionId);
          const ref = await waitWithAbort(
            latestClient.uploadFile({
              ...uploadPayload,
              ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {})
            }),
            controller.signal
          );
          if (controller.signal.aborted) break;
          registerLocalAttachmentMediaPreview(ref, {
            file: localFile,
            contentBase64: uploadPayload.contentBase64,
            mimeType: uploadPayload.mimeType ?? ref.mimeType
          });
          addPendingAttachment(ref, effectiveSessionId);
        } catch (err) {
          if (controller.signal.aborted || isAbortError(err)) {
            break;
          }
          const reason = formatUploadFailureReason(err);
          failures.push(`${getItemName(item)}（${reason}）`);
        } finally {
          decrementCount(1);
        }
      }
    } finally {
      if (remainingCount > 0) {
        decrementCount(remainingCount);
      }
      const currentBucket = uploadControllersRef.current.get(originKey);
      if (currentBucket) {
        currentBucket.delete(controller);
        if (currentBucket.size === 0) {
          uploadControllersRef.current.delete(originKey);
        }
      }
    }
    if (
      !controller.signal.aborted &&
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
    const existingPending = getTargetPendingAttachments(originSessionId);
    const seenBatchKeys = new Set<string>();
    const duplicateNames: string[] = [];
    const dedupedFiles: Array<{ file: File; idx: number }> = [];

    files.forEach((file, idx) => {
      const explicitName = hasExplicitFileName(file.name);
      const resolvedName = resolveBrowserUploadFileName(file, { now: batchNow, index: idx });
      const isDuplicateExisting =
        explicitName &&
        existingPending.some(
          (att) =>
            att.name === resolvedName &&
            (att.sizeBytes === undefined || att.sizeBytes === file.size)
        );
      const batchKey = explicitName
        ? `named::${resolvedName}::${file.size}`
        : `unnamed::${file.type}::${file.size}::${file.lastModified}`;
      if (isDuplicateExisting || seenBatchKeys.has(batchKey)) {
        duplicateNames.push(explicitName ? resolvedName : "剪贴板文件");
        return;
      }
      seenBatchKeys.add(batchKey);
      dedupedFiles.push({ file, idx });
    });

    if (duplicateNames.length > 0) {
      notifyDuplicates(duplicateNames);
    }

    if (dedupedFiles.length === 0 && preflightFailures.length === 0) {
      return;
    }

    await uploadAttachmentBatch(
      dedupedFiles,
      async ({ file, idx }) => {
        const prepared = await prepareBrowserFileForUpload(file, { now: batchNow, index: idx });
        return { ...prepared, localFile: file };
      },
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

    const existingPending = getTargetPendingAttachments(originSessionId);
    const seenBatchKeys = new Set<string>();
    const duplicateNames: string[] = [];
    const dedupedFiles: WorkspaceAttachmentSource[] = [];

    for (const item of files) {
      const name =
        item.name?.trim() ||
        item.path.split(/[\\/]/).filter(Boolean).pop() ||
        item.path;
      const key = `${item.path.trim()}::${name}`;
      const isDuplicateExisting = existingPending.some((att) => att.name === name);
      if (isDuplicateExisting || seenBatchKeys.has(key)) {
        duplicateNames.push(name);
        continue;
      }
      seenBatchKeys.add(key);
      dedupedFiles.push(item);
    }

    if (duplicateNames.length > 0) {
      notifyDuplicates(duplicateNames);
    }
    if (dedupedFiles.length === 0) return;

    await uploadAttachmentBatch(
      dedupedFiles,
      (item, activeClient) =>
        prepareWorkspaceFileForUpload(activeClient, item, {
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
    const originSessionId = getEffectiveSessionId();
    if (!canStartAttachmentUpload(originSessionId)) {
      return;
    }
    if (platformBridge.pickFiles) {
      setUploadError(null);
      try {
        const picked = await platformBridge.pickFiles();
        const existingPending = getTargetPendingAttachments(originSessionId);
        const seenBatch = new Set<string>();
        const duplicateNames: string[] = [];
        const dedupedPicked = picked.filter((f) => {
          const decodedBytes = estimateBase64Bytes(f.contentBase64);
          const isDuplicateExisting = existingPending.some(
            (att) =>
              att.name === f.name &&
              (att.sizeBytes === undefined || att.sizeBytes === decodedBytes)
          );
          const batchKey = `${f.name}::${decodedBytes}`;
          if (isDuplicateExisting || seenBatch.has(batchKey)) {
            duplicateNames.push(f.name);
            return false;
          }
          seenBatch.add(batchKey);
          return true;
        });
        if (duplicateNames.length > 0) {
          notifyDuplicates(duplicateNames);
        }
        if (dedupedPicked.length === 0) return;
        await uploadAttachmentBatch(
          dedupedPicked,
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

  // Ctrl/Cmd+U 唤起文件上传（阻止浏览器默认“查看源代码”，模态弹窗或远程接管视口内不劫持）
  const pickFilesRef = useRef(handlePickFiles);
  pickFilesRef.current = handlePickFiles;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "u") {
        if (
          document.querySelector('[data-modal-backdrop="true"]') ||
          isInsideVncViewport(e.target) ||
          isInsideVncViewport(document.activeElement)
        ) {
          return;
        }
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
    cancelCurrentSessionUploads,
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
