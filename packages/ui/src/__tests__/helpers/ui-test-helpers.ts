import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, vi } from "vitest";
import { useHarnessStore } from "../../store/useHarnessStore.js";
import {
  clearAllSessionBuckets,
  DEFAULT_SESSION_BUCKET_CACHE_TTL_MS,
  setSessionBucketCacheTtlMs
} from "../../utils/session-memory-cache.js";

export function getCustomSelectListbox(trigger: HTMLElement): HTMLElement {
  const listboxId = trigger.getAttribute("aria-controls");
  const listbox = listboxId ? document.getElementById(listboxId) : screen.getByRole("listbox");
  if (!listbox) {
    throw new Error(`未找到自定义下拉列表: ${trigger.getAttribute("aria-label") ?? ""}`);
  }
  return listbox;
}

export function selectCustomSelectOption(trigger: HTMLElement, value: string): void {
  if (trigger.getAttribute("aria-expanded") !== "true") {
    fireEvent.click(trigger);
  }
  const listbox = getCustomSelectListbox(trigger);
  const option = Array.from(listbox.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
    (el) => el.dataset.value === value
  );
  if (!option) {
    throw new Error(`未找到下拉选项 data-value="${value}"`);
  }
  fireEvent.click(option);
}

export function readCustomSelectOptions(
  trigger: HTMLElement
): Array<{ value: string; text: string; disabled: boolean }> {
  const wasOpen = trigger.getAttribute("aria-expanded") === "true";
  if (!wasOpen) {
    fireEvent.click(trigger);
  }
  const listbox = getCustomSelectListbox(trigger);
  const items = Array.from(listbox.querySelectorAll<HTMLButtonElement>('[role="option"]')).map(
    (el) => ({
      value: el.dataset.value ?? "",
      text: el.textContent?.trim() ?? "",
      disabled: el.disabled
    })
  );
  if (!wasOpen) {
    fireEvent.click(trigger);
  }
  return items;
}

/**
 * 读取主对话输入框（contenteditable 内联编辑器或原生 textarea）的原始纯文本值。
 * @author ding.shichen
 */
export function getComposerInputValue(el?: HTMLElement | null): string {
  const target = el ?? screen.getByTestId("composer-input");
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    return target.value;
  }
  return target.getAttribute("data-raw-value") ?? target.textContent ?? "";
}

/**
 * 读取主对话输入框的占位符文案。
 * @author ding.shichen
 */
export function getComposerPlaceholder(el?: HTMLElement | null): string {
  const target = el ?? screen.getByTestId("composer-input");
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    return target.placeholder;
  }
  return target.getAttribute("data-placeholder") ?? "";
}

/**
 * 向主对话输入框写入纯文本并派发输入事件，自动兼容 contenteditable 内联编辑器与 textarea。
 * @author ding.shichen
 */
export function setComposerInputValue(el: HTMLElement, nextValue: string): void {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    fireEvent.change(el, { target: { value: nextValue } });
    return;
  }
  el.focus();
  // 清空已有子节点后按纯文本重建，触发 onInput 同步受控状态与内联芯片解析
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
  if (nextValue) {
    const lines = nextValue.split("\n");
    lines.forEach((line, idx) => {
      if (line) {
        el.appendChild(document.createTextNode(line));
      }
      if (idx < lines.length - 1) {
        el.appendChild(document.createElement("br"));
      }
    });
  }
  try {
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  } catch {
    // happy-dom 极端选区场景容错
  }
  fireEvent.input(el);
}

export const REAL_INIT = useHarnessStore.getState().init;
export const REAL_SHOW_TOAST = useHarnessStore.getState().showToast;
export const REAL_SET_ACTIVE_MODEL = useHarnessStore.getState().setActiveModel;
export const REAL_FETCH = globalThis.fetch;

/**
 * 注册工作台 UI 单测共享生命周期：禁用未 mock 的网络请求、隔离本机 14310 守护进程，
 * 并在每个用例后重置 Zustand 共享状态、内存缓存与窗口尺寸。
 * @author ding.shichen
 */
export function registerUiWorkbenchHooks(): void {
  const ORIGINAL_FETCH = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (/^https?:\/\/(?:127\.0\.0\.1|localhost):14310(?:\/|$)/.test(url)) {
      return Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:14310"));
    }
    return ORIGINAL_FETCH.call(globalThis, input, init);
  }) as typeof fetch;
  if (typeof window !== "undefined" && window.fetch !== globalThis.fetch) {
    window.fetch = globalThis.fetch;
  }

  beforeEach(() => {
    useHarnessStore.setState({ executionMode: "local-daemon" });
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError("Network requests are disabled in UI unit tests");
    }) as unknown as typeof fetch;
  });

  afterAll(() => {
    globalThis.fetch = REAL_FETCH;
  });

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      executionMode: "local-daemon",
      authStatus: "unauthenticated",
      currentUser: null,
      cloudLastActiveSessionId: null,
      activeWorkspaceId: null,
      platformBridge: null,
      searchModalOpen: false,
      customizeModalOpen: false,
      routinesModalOpen: false,
      settingsModalOpen: false,
      settingsFocusSection: null,
      shareModalOpen: false,
      shareTargetArtifactId: null,
      sharedPreviewOpen: false,
      sharedPreviewDetail: null,
      sharedPreviewError: null,
      orgShares: [],
      mcpOAuthConnections: [],
      sideChatOpen: false,
      sideChatMessages: [],
      sideChatLoading: false,
      sideChatModelWarning: false,
      openPanels: [],
      expandedWorkbenchPane: null,
      activeArtifactId: null,
      activeSubagentId: null,
      subagentRuns: [],
      activePlanId: null,
      planRecords: [],
      planApprovalDraft: null,
      sessionsLoading: false,
      isShowingCachedBucket: false,
      backgroundRefreshError: null,
      loadingSessionId: null,
      sessionLoadError: null,
      activeSessionSpaceStatus: null,
      activeSessionSnapshotUnavailable: false,
      wakingSessionSpace: false,
      modelCatalog: [],
      setActiveModel: REAL_SET_ACTIVE_MODEL
    });
    clearAllSessionBuckets();
    setSessionBucketCacheTtlMs(DEFAULT_SESSION_BUCKET_CACHE_TTL_MS);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
  });
}
