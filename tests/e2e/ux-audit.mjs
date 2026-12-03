/**
 * 全栈 UX 与交互端到端 Playwright 采集套件。
 * 复用 packages/driver-local 已安装的 playwright，覆盖 Web 工作台、Control Plane 网关
 * 与 Desktop 渲染器 11 个关键交互状态与双主题/双视口高清截图，同时采集 DOM 布局、
 * 字体、控制台错误与网络异常遥测，供多模态 AI 对标 Claude / Codex / desktop-design.md 审视。
 *
 * @author ding.shichen
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..", "..");

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        out[key] = true;
      } else {
        out[key] = next;
        i += 1;
      }
    }
  }
  return out;
}

function loadPlaywright(repoRoot) {
  const candidates = [
    path.join(repoRoot, "packages", "driver-local", "package.json"),
    path.join(DEFAULT_REPO_ROOT, "packages", "driver-local", "package.json")
  ];
  for (const pkgPath of candidates) {
    if (fs.existsSync(pkgPath)) {
      const req = createRequire(pkgPath);
      return req("playwright");
    }
  }
  throw new Error("无法从 packages/driver-local 加载 playwright 依赖");
}

function loadWs(repoRoot) {
  const candidates = [
    path.join(repoRoot, "apps", "control-plane", "package.json"),
    path.join(DEFAULT_REPO_ROOT, "apps", "control-plane", "package.json")
  ];
  for (const pkgPath of candidates) {
    if (fs.existsSync(pkgPath)) {
      const req = createRequire(pkgPath);
      const mod = req("ws");
      return mod.WebSocket || mod;
    }
  }
  throw new Error("无法从 apps/control-plane 加载 ws 依赖");
}

/**
 * 选中自定义 Select 组件的指定 option value（基于 FloatingMenuPortal listbox）。
 * @author ding.shichen
 */
async function selectCustomOption(page, triggerLocator, value) {
  if ((await triggerLocator.getAttribute("aria-expanded")) !== "true") {
    await triggerLocator.click();
  }
  const listboxId = await triggerLocator.getAttribute("aria-controls");
  const listbox = listboxId
    ? page.locator(`#${listboxId}`)
    : page.locator('[data-floating-portal="true"] [role="listbox"]').last();
  await listbox.waitFor({ state: "visible", timeout: 5_000 });
  const option = listbox.locator(`[role="option"][data-value="${value}"]`);
  await option.waitFor({ state: "visible", timeout: 5_000 });
  await option.click();
}

/**
 * 读取自定义 Select 组件当前的所有选项（{ value, label, disabled }）。
 * @author ding.shichen
 */
async function readCustomOptions(page, triggerLocator) {
  const wasOpen = (await triggerLocator.getAttribute("aria-expanded")) === "true";
  if (!wasOpen) {
    await triggerLocator.click();
  }
  const listboxId = await triggerLocator.getAttribute("aria-controls");
  const listbox = listboxId
    ? page.locator(`#${listboxId}`)
    : page.locator('[data-floating-portal="true"] [role="listbox"]').last();
  await listbox.waitFor({ state: "visible", timeout: 5_000 });
  const options = await listbox.locator('[role="option"]').evaluateAll((els) =>
    els.map((el) => ({
      value: el.getAttribute("data-value") || "",
      label: (el.textContent || "").trim(),
      disabled: Boolean(el.disabled)
    }))
  );
  if (!wasOpen) {
    await triggerLocator.click();
  }
  return options;
}

async function collectDomTelemetry(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const body = document.body;
    const bodyStyle = getComputedStyle(body);
    const main = document.querySelector("main");
    const mainRect = main ? main.getBoundingClientRect() : null;
    const conversation = document.querySelector('[data-testid="main-conversation-column"]');
    const conversationRect = conversation ? conversation.getBoundingClientRect() : null;
    const composer = document.querySelector(
      '[data-testid="composer-input"], textarea[placeholder="输入 / 查看快捷命令"]'
    );
    const composerRect = composer ? composer.getBoundingClientRect() : null;
    const hitAtComposerCenter = composerRect
      ? document.elementFromPoint(composerRect.left + composerRect.width / 2, composerRect.top + composerRect.height / 2)
      : null;
    const left = document.querySelector('aside[aria-label="左侧导航栏"]');
    const right = document.querySelector('aside[aria-label="右侧检查器"]');
    const editorial = document.querySelector(".font-editorial");
    const buttonsWithoutLabel = Array.from(document.querySelectorAll("button"))
      .filter((btn) => {
        const rect = btn.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        const text = (btn.textContent || "").trim();
        const aria = (btn.getAttribute("aria-label") || "").trim();
        const title = (btn.getAttribute("title") || "").trim();
        return !text && !aria && !title;
      })
      .map((btn) => btn.outerHTML.slice(0, 120));

    // Issue #21：可见的长行代码块必须「完整换行」或「不折行但挂 .slim-scroll 且可横滑到行尾」，
    // 不允许静止时被 overflow:hidden 或无滚动条视口裁掉行尾。
    const clippedLongLinePres = Array.from(document.querySelectorAll("pre"))
      .filter((pre) => {
        const rect = pre.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        if (pre.scrollWidth <= pre.clientWidth + 1) return false;
        const style = getComputedStyle(pre);
        const wraps = style.whiteSpace.includes("wrap") || style.whiteSpace === "normal";
        if (wraps) return false;
        const scrollableX = style.overflowX === "auto" || style.overflowX === "scroll";
        return !(scrollableX && pre.classList.contains("slim-scroll"));
      })
      .map((pre) => (pre.textContent || "").trim().slice(0, 80));

    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      horizontalOverflowPx: Math.max(0, doc.scrollWidth - doc.clientWidth),
      darkTheme: doc.classList.contains("dark"),
      bgColor: bodyStyle.backgroundColor,
      fontFamily: bodyStyle.fontFamily,
      editorialFontFamily: editorial ? getComputedStyle(editorial).fontFamily : null,
      mainWidthPx: mainRect ? Math.round(mainRect.width) : 0,
      conversationWidthPx: conversationRect ? Math.round(conversationRect.width) : 0,
      conversationVisible: Boolean(conversationRect && conversationRect.width >= 420 && conversationRect.height > 0),
      composerVisible: Boolean(composerRect && composerRect.width > 0 && composerRect.height > 0 && composerRect.top >= 0 && composerRect.bottom <= window.innerHeight),
      composerUnobstructed: Boolean(composer && hitAtComposerCenter && composer.contains(hitAtComposerCenter)),
      leftSidebarWidthPx: left ? Math.round(left.getBoundingClientRect().width) : 0,
      rightInspectorWidthPx: right ? Math.round(right.getBoundingClientRect().width) : 0,
      unlabeledVisibleButtonsCount: buttonsWithoutLabel.length,
      unlabeledVisibleButtonsSample: buttonsWithoutLabel.slice(0, 5),
      clippedLongLinePreCount: clippedLongLinePres.length,
      clippedLongLinePreSample: clippedLongLinePres.slice(0, 5),
      faviconHref: document.querySelector('link[rel~="icon"]')?.getAttribute("href") ?? null,
      disconnectedBannerText:
        Array.from(document.querySelectorAll("header span"))
          .find((el) => (el.textContent || "").includes("已断开"))
          ?.textContent?.trim() ?? null
    };
  });
}

/**
 * Issue #21：断言对话区（Artifacts 面板除外）所有可见 <pre> 的长行可读——
 * 要么完整换行，要么不折行但挂 .slim-scroll、静止可见滚动条，且 scrollLeft 能滚到行尾、行尾文本完整。
 */
async function assertLongLinePresScrollable(page, contextLabel) {
  const checks = await page.evaluate(() => {
    const artifactPane = document.querySelector('section[aria-label="产物预览"]');
    return Array.from(document.querySelectorAll("pre"))
      .filter((pre) => {
        const rect = pre.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        if (artifactPane && artifactPane.contains(pre)) return false;
        return true;
      })
      .map((pre) => {
        const style = getComputedStyle(pre);
        const overflows = pre.scrollWidth > pre.clientWidth + 1;
        const wraps = style.whiteSpace.includes("wrap") || style.whiteSpace === "normal";
        const scrollableX = style.overflowX === "auto" || style.overflowX === "scroll";
        const hasSlimScroll = pre.classList.contains("slim-scroll");
        const prevScrollLeft = pre.scrollLeft;
        pre.scrollLeft = pre.scrollWidth;
        const maxScrollLeft = pre.scrollLeft;
        pre.scrollLeft = prevScrollLeft;
        const text = pre.textContent || "";
        return {
          sample: text.trim().slice(0, 60),
          tail: text.trim().slice(-40),
          overflows,
          wraps,
          scrollableX,
          hasSlimScroll,
          maxScrollLeft,
          expectedMaxScrollLeft: Math.max(0, pre.scrollWidth - pre.clientWidth),
          // 静止可见性：水平滚动条必须占据布局槽（offsetHeight > clientHeight），
          // overlay/隐藏式滚动条 gutter 为 0，静止时不可见（Issue #21 缺陷形态）
          scrollbarGutterPx: pre.offsetHeight - pre.clientHeight
        };
      });
  });
  for (const c of checks) {
    if (!c.overflows || c.wraps) continue;
    if (!c.scrollableX || !c.hasSlimScroll) {
      throw new Error(
        `${contextLabel}: 长行代码块被裁切且无可见横滑（scrollableX=${c.scrollableX}, slim-scroll=${c.hasSlimScroll}）: "${c.sample}"`
      );
    }
    if (c.maxScrollLeft < c.expectedMaxScrollLeft - 1) {
      throw new Error(
        `${contextLabel}: 代码块无法横滑到行尾（max=${c.maxScrollLeft}, expected=${c.expectedMaxScrollLeft}）: "${c.sample}"`
      );
    }
    if (c.scrollbarGutterPx <= 0) {
      throw new Error(
        `${contextLabel}: 代码块横滑滚动条静止不可见（gutter=${c.scrollbarGutterPx}px，overlay/隐藏式）: "${c.sample}"`
      );
    }
  }
  return checks;
}

/**
 * Issue #115：断言全局 Toast 停靠在顶栏下方安全区，与 ComposerDock（含模型选择器/状态栏）、
 * TerminalPane、LeftSidebar、RightInspector、SideChatDrawer 及 Desktop 窗口控件零交叠，且无横向溢出。
 * @author ding.shichen
 */
async function assertToastSafeArea(page, contextLabel) {
  const toast = page.getByTestId("workbench-toast");
  await toast.waitFor({ state: "visible", timeout: 4_000 });
  const check = await page.evaluate(() => {
    const doc = document.documentElement;
    const toastEl = document.querySelector('[data-testid="workbench-toast"]');
    const headerEl = document.querySelector("main > header");
    const composerDock = document.querySelector('[data-testid="composer-dock"]');
    const activeModelSelect = document.querySelector('[data-select-trigger="true"][aria-label="当前模型"]');
    const permSelect = document.querySelector('[data-select-trigger="true"][aria-label="执行权限模式"]');
    const contextRing = document.querySelector('[data-testid="context-ring-gauge"]');
    const terminal = document.querySelector('section[aria-label="终端"]');
    const leftSidebar = document.querySelector('aside[aria-label="左侧导航栏"]');
    const rightInspector = document.querySelector('aside[aria-label="右侧检查器"]');
    const sideChat = document.querySelector('aside[aria-label="侧边对话抽屉"]');
    const windowControls = document.querySelector('[data-testid="desktop-window-controls"]');

    const box = (el) => {
      const r = el?.getBoundingClientRect();
      return r && r.width > 0 && r.height > 0
        ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
        : null;
    };
    const overlaps = (a, b) => {
      if (!a || !b) return false;
      return !(a.right <= b.left + 0.5 || a.left >= b.right - 0.5 || a.bottom <= b.top + 0.5 || a.top >= b.bottom - 0.5);
    };

    const tb = box(toastEl);
    const hb = box(headerEl);
    const cdb = box(composerDock);
    const amb = box(activeModelSelect);
    const pmb = box(permSelect);
    const crb = box(contextRing);
    const termB = box(terminal);
    const leftB = box(leftSidebar);
    const rightB = box(rightInspector);
    const sideB = box(sideChat);
    const ctrlB = box(windowControls);
    const toastStyle = toastEl ? getComputedStyle(toastEl) : null;
    const compactDrawerBackdrop = document.querySelector(
      'button[aria-label="关闭紧凑导航栏"], button[aria-label="关闭紧凑检查器"]'
    );
    const hitAtModelSelect =
      activeModelSelect && amb
        ? document.elementFromPoint(amb.left + amb.width / 2, amb.top + amb.height / 2)
        : null;

    return {
      found: Boolean(tb),
      text: (toastEl?.textContent || "").trim(),
      position: toastStyle?.position ?? "",
      pointerEvents: toastStyle?.pointerEvents ?? "",
      horizontalOverflowPx: Math.max(0, doc.scrollWidth - doc.clientWidth),
      withinViewport: Boolean(
        tb &&
          tb.left >= 0 &&
          tb.right <= window.innerWidth + 0.5 &&
          tb.top >= 0 &&
          tb.bottom <= window.innerHeight + 0.5
      ),
      belowHeader: Boolean(tb && hb && tb.top >= hb.bottom - 0.5),
      overlapsHeader: overlaps(tb, hb),
      overlapsWindowControls: overlaps(tb, ctrlB),
      overlapsLeftSidebar: overlaps(tb, leftB),
      overlapsRightInspector: overlaps(tb, rightB),
      overlapsSideChat: overlaps(tb, sideB),
      composerFound: Boolean(cdb),
      overlapsComposerDock: overlaps(tb, cdb),
      overlapsActiveModel: overlaps(tb, amb),
      activeModelUnobstructed: Boolean(
        !activeModelSelect ||
          !amb ||
          (hitAtModelSelect &&
            (activeModelSelect === hitAtModelSelect ||
              activeModelSelect.contains(hitAtModelSelect) ||
              (compactDrawerBackdrop && compactDrawerBackdrop === hitAtModelSelect)))
      ),
      overlapsPermissionMode: overlaps(tb, pmb),
      overlapsContextRing: overlaps(tb, crb),
      overlapsTerminal: overlaps(tb, termB),
      hasContrastColor: Boolean(toastStyle && toastStyle.color !== toastStyle.backgroundColor),
      rects: { toast: tb, header: hb, composerDock: cdb, activeModel: amb, terminal: termB, windowControls: ctrlB }
    };
  });

  if (
    !check.found ||
    !check.text ||
    check.position !== "fixed" ||
    check.pointerEvents !== "none" ||
    check.horizontalOverflowPx > 0 ||
    !check.withinViewport ||
    !check.belowHeader ||
    check.overlapsHeader ||
    check.overlapsWindowControls ||
    check.overlapsLeftSidebar ||
    check.overlapsRightInspector ||
    check.overlapsSideChat ||
    !check.composerFound ||
    check.overlapsComposerDock ||
    check.overlapsActiveModel ||
    !check.activeModelUnobstructed ||
    check.overlapsPermissionMode ||
    check.overlapsContextRing ||
    check.overlapsTerminal ||
    !check.hasContrastColor
  ) {
    throw new Error(`${contextLabel}: Toast 位置/非遮挡校验失败: ${JSON.stringify(check)}`);
  }
  return check;
}

async function closeAnyModal(page) {
  const closeBtn = page.locator('button[aria-label="关闭弹窗"], div[role="dialog"] header button').first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click().catch(() => {});
    await page.waitForTimeout(150);
  }
}

/**
 * Issue #145：校验多面板并存时 Diff 审查顶栏标题与「内联 / 并排」切换按钮单行展示且无纵排折字。
 * @author ding.shichen
 */
async function assertDiffHeaderSingleLine(page, contextLabel) {
  const check = await page.evaluate(() => {
    const doc = document.documentElement;
    const pane = document.querySelector('section[aria-label="Diff 审查"]');
    const titleEl = pane?.querySelector('[data-testid="diff-pane-title"]');
    const modeGroup = pane?.querySelector('[role="group"][aria-label="Diff 视图模式"]');
    const buttons = modeGroup ? Array.from(modeGroup.querySelectorAll("button")) : [];
    const inlineBtn = buttons.find((btn) => (btn.textContent || "").trim() === "内联");
    const splitBtn = buttons.find((btn) => (btn.textContent || "").trim() === "并排");
    const conversation = document.querySelector('[data-testid="main-conversation-column"]');

    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        left: Math.round(r.left),
        right: Math.round(r.right),
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        width: Math.round(r.width),
        height: Math.round(r.height)
      };
    };

    const paneRect = box(pane);
    const titleRect = box(titleEl);
    const inlineRect = box(inlineBtn);
    const splitRect = box(splitBtn);
    const conversationRect = box(conversation);

    return {
      found: Boolean(pane && titleEl && inlineBtn && splitBtn),
      horizontalOverflowPx: Math.max(0, doc.scrollWidth - doc.clientWidth),
      conversationWidthPx: conversationRect?.width ?? 0,
      paneRect,
      titleRect,
      titleText: (titleEl?.textContent || "").trim(),
      titleWhiteSpace: titleEl ? getComputedStyle(titleEl).whiteSpace : "",
      inlineRect,
      inlineWhiteSpace: inlineBtn ? getComputedStyle(inlineBtn).whiteSpace : "",
      splitRect,
      splitWhiteSpace: splitBtn ? getComputedStyle(splitBtn).whiteSpace : ""
    };
  });

  if (
    !check.found ||
    check.horizontalOverflowPx > 0 ||
    check.conversationWidthPx < 420 ||
    !check.paneRect ||
    check.paneRect.width < 260 ||
    !check.titleRect ||
    check.titleRect.width <= 0 ||
    check.titleRect.height <= 0 ||
    check.titleRect.height > 32 ||
    check.titleWhiteSpace !== "nowrap" ||
    check.titleText !== "Diff 审查" ||
    check.titleRect.left < check.paneRect.left - 1 ||
    check.titleRect.right > check.paneRect.right + 1 ||
    !check.inlineRect ||
    !check.splitRect ||
    check.inlineWhiteSpace !== "nowrap" ||
    check.splitWhiteSpace !== "nowrap" ||
    check.inlineRect.height <= 0 ||
    check.inlineRect.height > 30 ||
    check.splitRect.height <= 0 ||
    check.splitRect.height > 30 ||
    check.inlineRect.right > check.paneRect.right + 1 ||
    check.splitRect.right > check.paneRect.right + 1 ||
    Math.abs(check.inlineRect.top - check.splitRect.top) > 2
  ) {
    throw new Error(`${contextLabel}: Diff 审查顶栏单行/宽度校验失败: ${JSON.stringify(check)}`);
  }
  return check;
}

async function sendPrompt(page, text) {
  await closeAnyModal(page);
  const input = page.locator('[data-testid="composer-input"]');
  await input.waitFor({ state: "visible", timeout: 10_000 });
  await input.click({ timeout: 8_000 });
  await input.fill(text);
  const sendBtn = page.locator('button[aria-label="发送消息"]');
  await sendBtn.click({ timeout: 8_000 });
}

/**
 * 在非 verbose 模式下临时展开所有已折叠的 AgentActivityBar，执行回调后精确恢复折叠态。
 * 使用唯一临时标记索引，避免多条消息复用 seg_act_0 时发生严格模式选择器冲突。
 * @author ding.shichen
 */
async function withExpandedActivityBars(page, fn) {
  const markedCount = await page.evaluate(() => {
    const toggles = Array.from(
      document.querySelectorAll(
        '[data-message-role="assistant"] [data-testid="agent-activity-toggle"][aria-expanded="false"]'
      )
    );
    toggles.forEach((btn, idx) => btn.setAttribute("data-e2e-temp-toggle", String(idx)));
    return toggles.length;
  });

  for (let i = 0; i < markedCount; i += 1) {
    const toggle = page.locator(`[data-e2e-temp-toggle="${i}"]`);
    if ((await toggle.getAttribute("aria-expanded").catch(() => null)) === "false") {
      await toggle.click();
    }
  }

  try {
    return await fn();
  } finally {
    for (let i = 0; i < markedCount; i += 1) {
      const toggle = page.locator(`[data-e2e-temp-toggle="${i}"]`);
      if ((await toggle.getAttribute("aria-expanded").catch(() => null)) === "true") {
        await toggle.click().catch(() => {});
      }
    }
    await page
      .evaluate(() => {
        document
          .querySelectorAll("[data-e2e-temp-toggle]")
          .forEach((el) => el.removeAttribute("data-e2e-temp-toggle"));
      })
      .catch(() => {});
  }
}

/** Issue #6：按助手回合校验徽章归属，避免全局计数被新增历史消息掩盖。 */
async function assertScopedMessagePills(page, { includeFile = false } = {}) {
  await page
    .locator('[data-message-role="assistant"] [data-pill-kind="artifact"]')
    .first()
    .waitFor({ state: "attached", timeout: 15_000 });
  if (includeFile) {
    await page
      .locator('[data-message-role="assistant"] [data-pill-kind="diff"]')
      .first()
      .waitFor({ state: "attached", timeout: 15_000 });
  }

  return withExpandedActivityBars(page, async () => {
    const rows = page.locator('[data-message-role="assistant"]');
    const rowForTool = (toolName) =>
      rows.filter({
        has: page.locator(`[data-tool-name="${toolName}"]`)
      });
    const todoRow = rowForTool("write_todos");
    const artifactRow = rowForTool("emit_artifact");
    await artifactRow.locator('[data-pill-kind="artifact"]').waitFor({ state: "attached", timeout: 15_000 });
    const telemetry = {
      assistantMessageCount: await rows.count(),
      todoArtifactPills: await todoRow.locator('[data-pill-kind="artifact"]').count(),
      todoDiffPills: await todoRow.locator('[data-pill-kind="diff"]').count(),
      artifactArtifactPills: await artifactRow.locator('[data-pill-kind="artifact"]').count(),
      artifactDiffPills: await artifactRow.locator('[data-pill-kind="diff"]').count(),
      fileArtifactPills: null,
      fileDiffPills: null,
      totalArtifactPills: await page.locator('[data-message-role="assistant"] [data-pill-kind="artifact"]').count()
    };
    if (includeFile) {
      const fileRow = rowForTool("write_file");
      await fileRow.locator('[data-pill-kind="diff"]').first().waitFor({ state: "attached", timeout: 15_000 });
      telemetry.fileArtifactPills = await fileRow.locator('[data-pill-kind="artifact"]').count();
      telemetry.fileDiffPills = await fileRow.locator('[data-pill-kind="diff"]').count();
    }
    const valid = telemetry.todoArtifactPills === 0 &&
      telemetry.todoDiffPills === 0 &&
      telemetry.artifactArtifactPills === 1 &&
      telemetry.artifactDiffPills === 0 &&
      telemetry.totalArtifactPills === 1 &&
      (!includeFile || (telemetry.fileArtifactPills === 0 && telemetry.fileDiffPills >= 1));
    if (!valid) {
      throw new Error(`Diff/Artifact 徽章跨消息重复或缺失: ${JSON.stringify(telemetry)}`);
    }
    return telemetry;
  });
}

async function assertLiveTodoVisibleAfterScroll(page) {
  const telemetry = await page.evaluate(() => {
    const root = document.querySelector("[data-live-todo-container]")?.parentElement;
    const viewport = root?.querySelector(":scope > .overflow-y-auto");
    const plan = root?.querySelector('[aria-label="实时执行计划"]');
    if (!(viewport instanceof HTMLElement) || !(plan instanceof HTMLElement)) {
      return { found: false, scrollable: false, fullyVisible: false, planCount: 0 };
    }
    viewport.scrollTop = viewport.scrollHeight;
    const rect = plan.getBoundingClientRect();
    const parent = root.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(plan);
    const textRects = Array.from(range.getClientRects());
    const sample = document.elementFromPoint(rect.left + rect.width / 2, rect.top + 12);
    return {
      found: true,
      scrollable: viewport.scrollHeight > viewport.clientHeight,
      fullyVisible: rect.top >= parent.top && rect.bottom <= parent.bottom,
      topmostVisible: sample !== null && (plan === sample || plan.contains(sample)),
      planCount: document.querySelectorAll('[aria-label="实时执行计划"]').length,
      textHeight: textRects.reduce((max, item) => Math.max(max, item.bottom), rect.top) - rect.top
    };
  });
  if (!telemetry.found || !telemetry.scrollable || !telemetry.fullyVisible || !telemetry.topmostVisible || telemetry.planCount !== 1) {
    throw new Error(`滚动到底部后执行清单不可见或被遮挡: ${JSON.stringify(telemetry)}`);
  }
  return telemetry;
}


async function assertLiveTodoDocked(page) {
  const dock = page.locator("[data-live-todo-container]");
  await dock.waitFor({ state: "visible", timeout: 15_000 });
  const telemetry = await dock.evaluate((el) => {
    const container = el.parentElement;
    return {
      outsideMessageViewport: !el.closest(".overflow-y-auto"),
      hasProgress: /已完成\s*\d+\/\d+/.test(el.textContent || ""),
      nextToComposer: container?.nextElementSibling?.querySelector('textarea[placeholder="输入 / 查看快捷命令"]') !== null
    };
  });
  if (!telemetry.outsideMessageViewport || !telemetry.hasProgress || !telemetry.nextToComposer) {
    throw new Error(`执行清单未固定在 Composer 上方或缺少进度计数: ${JSON.stringify(telemetry)}`);
  }
  await page.getByRole("button", { name: "收起执行计划" }).click();
  await dock.locator("[data-todo-list]").waitFor({ state: "hidden", timeout: 5_000 });
  await page.getByRole("button", { name: "展开执行计划" }).click();
  await dock.locator("[data-todo-list]").waitFor({ state: "visible", timeout: 5_000 });
  await page.evaluate(() => {
    const root = document.querySelector("[data-live-todo-container]")?.parentElement;
    const viewport = root?.querySelector(":scope > .overflow-y-auto");
    if (viewport instanceof HTMLElement) viewport.scrollTop = viewport.scrollHeight;
  });
  return telemetry;
}

async function runScenario(results, name, fn) {
  const startedAt = Date.now();
  try {
    const detail = await fn();
    results.push({
      name,
      ok: true,
      durationMs: Date.now() - startedAt,
      ...detail
    });
  } catch (err) {
    results.push({
      name,
      ok: false,
      durationMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = path.resolve(String(args["repo-root"] || DEFAULT_REPO_ROOT));
  const webUrl = String(args["web-url"] || "http://127.0.0.1:15193");
  const adminUrl = String(args["admin-url"] || "http://127.0.0.1:15195");
  const desktopUrl = String(args["desktop-url"] || "http://127.0.0.1:15194");
  const serverUrl = String(args["server-url"] || "http://127.0.0.1:14390");
  const controlPlaneUrl = String(args["control-plane-url"] || "http://127.0.0.1:14490");
  const outDir = path.resolve(String(args["out-dir"] || path.join(repoRoot, ".autopilot-artifacts", "e2e-latest")));
  fs.mkdirSync(outDir, { recursive: true });

  const { chromium } = loadPlaywright(repoRoot);
  async function launchChromiumSmart() {
    // Issue #21：Playwright headless 默认注入 --hide-scrollbars，会把所有滚动条
    // （含 .slim-scroll 定制条）隐藏，导致截图无法自审「静止可见横滑」。
    // 这里显式剔除该默认参数，让截图真实反映用户可见的滚动条状态。
    const noHideScrollbars = { ignoreDefaultArgs: ["--hide-scrollbars"] };
    const attempts = [
      process.env.PLAYWRIGHT_EXECUTABLE_PATH
        ? { headless: true, executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH, ...noHideScrollbars }
        : null,
      { headless: true, ...noHideScrollbars },
      { headless: true, channel: "chrome", ...noHideScrollbars },
      { headless: true, channel: "msedge", ...noHideScrollbars }
    ].filter(Boolean);
    const errors = [];
    for (const opts of attempts) {
      try {
        return await chromium.launch(opts);
      } catch (err) {
        errors.push(`${JSON.stringify(opts)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    throw new Error(`无法启动 Chromium/Chrome/Edge 浏览器:\n${errors.join("\n")}`);
  }
  const browser = await launchChromiumSmart();

  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const httpErrors = [];
  const scenarios = [];

  const attachListeners = (page, tag) => {
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push({ tag, text: msg.text() });
      }
    });
    page.on("pageerror", (err) => {
      pageErrors.push({ tag, message: err.message });
    });
    page.on("requestfailed", (req) => {
      const failure = req.failure()?.errorText || "unknown";
      // 忽略页面跳转或关闭导致的 SSE/WS 正常中止
      if (/ERR_ABORTED|NS_BINDING_ABORTED/i.test(failure)) return;
      failedRequests.push({ tag, url: req.url(), method: req.method(), failure });
    });
    page.on("response", (res) => {
      if (res.status() >= 400) {
        httpErrors.push({ tag, url: res.url(), status: res.status() });
      }
    });
  };

  const snap = async (page, filename) => {
    const filePath = path.join(outDir, filename);
    await page.screenshot({ path: filePath, fullPage: false });
    return filePath;
  };

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
    const page = await context.newPage();
    attachListeners(page, "web");

    const e2eCredentials = {
      orgName: "E2E Organization",
      displayName: "E2E Admin",
      email: "e2e-admin@tracking-harness.dev",
      password: "E2eStr0ngPassword!"
    };
    const e2eAuth = {
      accessToken: "",
      workspaceId: ""
    };

    // 0. Web 端统一浏览器单点登录与首次中控初始化
    await runScenario(scenarios, "00-web-control-center-login", async () => {
      await page.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
      const loginRoot = page.locator('[data-testid="control-center-login-view"]');
      await loginRoot.waitFor({ state: "visible", timeout: 15_000 });

      const ssoBtn = page.locator('[data-testid="sso-browser-login-btn"]');
      await ssoBtn.waitFor({ state: "visible", timeout: 10_000 });

      // 确认 Web 登录页不再内嵌邮箱/密码输入框
      if ((await page.locator('input[aria-label="密码"]').count()) !== 0) {
        throw new Error("Web 登录页不应内嵌密码表单，应引导至浏览器中控门户单点登录");
      }

      const loginTelemetry = await collectDomTelemetry(page);
      if (loginTelemetry.horizontalOverflowPx > 0 || loginTelemetry.unlabeledVisibleButtonsCount > 0) {
        throw new Error(`登录界面布局/无障碍遥测异常: ${JSON.stringify(loginTelemetry)}`);
      }
      const screenshot = await snap(page, "00-web-login-bootstrap.png");

      const [popupPage] = await Promise.all([
        page.context().waitForEvent("page", { timeout: 15_000 }),
        ssoBtn.click()
      ]);

      await popupPage.waitForLoadState("domcontentloaded", { timeout: 15_000 });
      await popupPage.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
      await popupPage.locator("h1:has-text('初始化中控中心')").waitFor({ state: "visible", timeout: 10_000 });
      await popupPage.locator('input[aria-label="组织名称"]').fill(e2eCredentials.orgName);
      await popupPage.locator('input[aria-label="管理员名称"]').fill(e2eCredentials.displayName);
      await popupPage.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
      await popupPage.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
      await popupPage.locator('button[type="submit"]').click();

      await page.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

      // 取得独立 API 调用凭证用于场景 10 / 10g 对中控网关进行验证
      const loginRes = await fetch(`${controlPlaneUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: e2eCredentials.email,
          password: e2eCredentials.password,
          deviceLabel: "E2E Verifier"
        })
      });
      if (!loginRes.ok) {
        throw new Error(`E2E Verifier 登录失败: HTTP ${loginRes.status}`);
      }
      const tokens = await loginRes.json();
      e2eAuth.accessToken = tokens.accessToken;

      const wsRes = await fetch(`${controlPlaneUrl}/api/me/workspaces`, {
        headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
      });
      const wsList = await wsRes.json();
      if (!Array.isArray(wsList) || wsList.length !== 0) {
        throw new Error(`登录后不应自动创建工作区，预期 /api/me/workspaces 返回 []，实际: ${JSON.stringify(wsList)}`);
      }
      const createWsLegacyRes = await fetch(`${controlPlaneUrl}/api/me/workspaces`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${e2eAuth.accessToken}`
        },
        body: JSON.stringify({ name: "Legacy Workspace Should 410" })
      });
      await createWsLegacyRes.body?.cancel().catch(() => {});
      if (createWsLegacyRes.status !== 410) {
        throw new Error(`POST /api/me/workspaces 应返回 410 WORKSPACES_REMOVED，实际: ${createWsLegacyRes.status}`);
      }
      e2eAuth.workspaceId = "";

      return { screenshot, isPortalView: true, loginTelemetry, workspaceId: e2eAuth.workspaceId };
    });

    // 1. 首屏浅色模式（1440x900）
    await runScenario(scenarios, "01-web-light-1440", async () => {
      await page.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 15_000 });
      await page.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 15_000 });
      await page.locator('[data-testid="inspector-context-toggle"]').waitFor({ state: "visible", timeout: 10_000 });
      await page.waitForTimeout(800);

      const rightSidebar = page.locator('aside[aria-label="右侧检查器"]');
      if ((await rightSidebar.locator('[data-testid="session-usage-summary"], section[aria-label="会话 Token 用量"]').count()) !== 0) {
        throw new Error("右侧检查器不应再展示「会话用量」板块");
      }
      if ((await rightSidebar.getByTestId("inspector-context-toggle").getAttribute("aria-expanded")) !== "false") {
        throw new Error("右侧检查器「上下文」板块默认应为折叠收起状态");
      }
      if ((await rightSidebar.getByTestId("inspector-mcp-toggle").getAttribute("aria-expanded")) !== "false") {
        throw new Error("右侧检查器「MCP 连接器」板块默认应为折叠收起状态");
      }
      await rightSidebar.getByTestId("inspector-context-toggle").click();
      await page.locator('[data-testid="context-breakdown-table"]').waitFor({ state: "visible", timeout: 10_000 });

      const initialSessionCount = await page
        .locator('aside[aria-label="左侧导航栏"] [data-session-id]')
        .count();
      if (initialSessionCount !== 0) {
        throw new Error(`冷启动初始会话数应为 0（未发消息不产生占位会话），实际为: ${initialSessionCount}`);
      }
      await page.locator('aside[aria-label="左侧导航栏"]').getByText("暂无对话记录", { exact: true }).waitFor({
        state: "visible",
        timeout: 5_000
      });
      const starterPromptCount = await page.locator("button[data-starter-prompt]").count();
      if (starterPromptCount !== 0) {
        throw new Error(`空会话欢迎页不应渲染示例问题卡片，实际为: ${starterPromptCount}`);
      }
      await page.locator("[data-welcome-model-setup]").waitFor({ state: "visible", timeout: 5_000 });

      // 空会话首屏即展示 8 行白盒上下文明细，且空资产清单展开有明确反馈与 aria-expanded
      const initialRowCount = await page.locator('[data-testid="context-breakdown-table"] [data-context-row]').count();
      if (initialRowCount !== 8) {
        throw new Error(`空会话首屏 Context 明细表行数应为 8，实际为 ${initialRowCount}`);
      }
      for (const [label, expectedText, panelId, forbiddenTexts] of [
        ["记忆文件", "暂未加载记忆文件", "context-assets-memory", ["AGENTS.md", ".tracking-harness/MEMORY.md"]],
        ["Skills", "暂未加载 Skills", "context-assets-skills", [".tracking-harness/skills/", ".agents/skills/", "~/.agents/skills/"]]
      ]) {
        const btn = rightSidebar.locator(`button:has-text("${label}")`);
        if ((await btn.getAttribute("aria-expanded")) !== "false") {
          throw new Error(`${label} 按钮初始 aria-expanded 应为 false`);
        }
        await btn.click();
        if ((await btn.getAttribute("aria-expanded")) !== "true") {
          throw new Error(`${label} 按钮点击后 aria-expanded 应为 true`);
        }
        const badgeCount = (await btn.locator("span").last().textContent())?.trim();
        if (badgeCount === "0") {
          const panel = rightSidebar.locator(`#${panelId}`);
          await panel.getByText(expectedText, { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
          await panel.getByRole("button", { name: "打开自定义设置" }).waitFor({ state: "visible", timeout: 3_000 });
          const panelText = await panel.innerText();
          for (const forbidden of forbiddenTexts) {
            if (panelText.includes(forbidden)) {
              throw new Error(`${label} 空态不应再展示路径教学 "${forbidden}"，实际文案: ${panelText}`);
            }
          }
        }
        await btn.click();
      }
      const telemetry = await collectDomTelemetry(page);
      if (!telemetry.faviconHref) {
        throw new Error('Web 首页缺少有效的 <link rel="icon"> favicon 配置');
      }
      const webWindowControls = await page
        .locator('[data-testid="desktop-window-controls"], button[aria-label="最小化"], button[aria-label="最大化"], button[aria-label="关闭窗口"]')
        .count();
      if (webWindowControls !== 0) {
        throw new Error(`Web 模式下不应渲染桌面窗口控制按钮，实际发现 ${webWindowControls} 个`);
      }

      // Issue #124 & #246: Web 云沙箱模式下 LeftSidebar 显示账号/组织且不含默认工作区，隐藏工作目录与工作区选择器
      const webIdentityCheck = await page.evaluate(() => {
        const trigger = document.querySelector('aside[aria-label="左侧导航栏"] [data-testid="sidebar-account-trigger"]');
        const nameEl = document.querySelector('[data-testid="sidebar-account-name"]');
        const envEl = document.querySelector('[data-testid="sidebar-environment-label"]');
        const inspector = document.querySelector('aside[aria-label="右侧检查器"]');
        const hostEl = document.querySelector('[data-testid="environment-host-label"]');
        const wsEl = document.querySelector('[data-testid="environment-workspace-label"]');
        return {
          triggerFound: Boolean(trigger),
          triggerTitle: trigger?.getAttribute("title") ?? "",
          triggerAriaLabel: trigger?.getAttribute("aria-label") ?? "",
          accountText: nameEl?.textContent?.trim() ?? "",
          accountTruncated: Boolean(nameEl && nameEl.scrollWidth > nameEl.clientWidth + 1),
          envLabelExists: Boolean(envEl),
          inspectorHasThisComputer: Boolean(inspector?.textContent?.includes("本机") || inspector?.textContent?.includes("This computer")),
          hostLabelText: hostEl?.textContent?.trim() ?? "",
          hostLabelTitle: hostEl?.getAttribute("title") ?? "",
          workspaceLabelExists: Boolean(wsEl),
          cloudWorkspaceBarCount: document.querySelectorAll('[data-testid="desktop-cloud-workspace-bar"]').length,
          composerWorkspaceBtnCount: document.querySelectorAll('[data-testid="composer-workspace-btn"]').length,
          composerWorktreeToggleCount: document.querySelectorAll('[data-testid="composer-worktree-toggle"]').length
        };
      });
      if (
        !webIdentityCheck.triggerFound ||
        !webIdentityCheck.triggerTitle.includes("E2E Admin") ||
        !webIdentityCheck.triggerTitle.includes(e2eCredentials.orgName) ||
        webIdentityCheck.triggerTitle.includes("默认工作区") ||
        !webIdentityCheck.triggerAriaLabel.includes("E2E Admin") ||
        webIdentityCheck.accountText !== "E2E Admin" ||
        webIdentityCheck.accountTruncated ||
        webIdentityCheck.envLabelExists ||
        webIdentityCheck.inspectorHasThisComputer ||
        !webIdentityCheck.hostLabelText.includes("云端沙箱") ||
        webIdentityCheck.workspaceLabelExists ||
        webIdentityCheck.cloudWorkspaceBarCount !== 0 ||
        webIdentityCheck.composerWorkspaceBtnCount !== 0 ||
        webIdentityCheck.composerWorktreeToggleCount !== 0
      ) {
        throw new Error(`Web 云沙箱底栏或右侧环境身份校验失败 (#124/#246): ${JSON.stringify(webIdentityCheck)}`);
      }

      const screenshot = await snap(page, "01-web-light-1440.png");
      return { screenshot, telemetry, initialSessionCount, starterPromptCount, webIdentityCheck };
    });

    // 2. 深色模式切换（1440x900）
    await runScenario(scenarios, "02-web-dark-1440", async () => {
      const darkBtn = page.locator('button[title="切换到深色主题"]');
      await darkBtn.click();
      await page.waitForTimeout(300);
      const telemetry = await collectDomTelemetry(page);
      if (!telemetry.darkTheme) {
        throw new Error("点击暗色主题按钮后 html.dark 未生效");
      }
      const screenshot = await snap(page, "02-web-dark-1440.png");
      // 刷新后深色主题必须保持，且原生控件 color-scheme 同步为 dark
      await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 10_000 });
      await page.locator('[data-testid="inspector-context-toggle"]').waitFor({ state: "visible", timeout: 10_000 });
      await page.waitForTimeout(300);
      const afterReload = await page.evaluate(() => ({
        dark: document.documentElement.classList.contains("dark"),
        colorScheme: getComputedStyle(document.documentElement).colorScheme,
        sessionCount: document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length
      }));
      if (!afterReload.dark || afterReload.colorScheme !== "dark") {
        throw new Error(`刷新后深色主题未保持: ${JSON.stringify(afterReload)}`);
      }
      if (afterReload.sessionCount !== 0) {
        throw new Error(`刷新后未发消息时初始会话数应仍为 0，实际为: ${afterReload.sessionCount}`);
      }
      // 切回浅色继续后续检查，保留两种主题覆盖
      await page.locator('button[title="切换到浅色主题"]').click();
      await page.waitForTimeout(200);
      return { screenshot, telemetry };
    });

    // 3. 验证 Web 端禁止自定义供应商，改由中控管理员下发组织 Mock 模型并在 Settings 启用使用
    await runScenario(scenarios, "03-settings-provider-mock", async () => {
      // 先校验无启用模型时 Side Chat 温和引导与直达 Settings（#66）
      await page.locator('button[title="打开侧边对话 (Ctrl+;)"]').click();
      const sideGuideDrawer = page.locator('aside[aria-label="侧边对话抽屉"]');
      await sideGuideDrawer.waitFor({ state: "visible", timeout: 5_000 });
      await sideGuideDrawer
        .getByText("当前暂未分配可用的组织模型，请联系管理员发布模型或打开设置查看。")
        .waitFor({ state: "visible", timeout: 5_000 });
      const guideInput = sideGuideDrawer.locator('input[aria-label="输入侧边追问"]');
      await guideInput.fill("Probe side chat without model");
      await guideInput.press("Enter");
      await page.waitForTimeout(150);
      const emptyVisible = await sideGuideDrawer
        .getByText("随时发起临时查证或追问，不会干扰当前主任务线程。")
        .isVisible();
      const hasProbeBubble = (await sideGuideDrawer.getByText("Probe side chat without model").count()) > 0;
      const draftPreserved = await guideInput.inputValue();
      if (!emptyVisible || hasProbeBubble || draftPreserved !== "Probe side chat without model") {
        throw new Error(
          `无模型时 Side Chat 未拦截提交或误清草稿: ${JSON.stringify({ emptyVisible, hasProbeBubble, draftPreserved })}`
        );
      }
      const noModelSideScreenshot = await snap(page, "03a-sidechat-nomodel-guide.png");
      await sideGuideDrawer.getByRole("button", { name: "打开设置", exact: true }).click();
      await page.locator('div[role="dialog"][aria-label="设置"]').waitFor({ state: "visible" });
      await closeAnyModal(page);
      await sideGuideDrawer.locator('button[aria-label="收起侧边对话"]').click();
      await sideGuideDrawer.waitFor({ state: "hidden", timeout: 3_000 });

      await page.locator('[data-welcome-model-setup] button[aria-label="前往设置配置模型"]').click();
      await page.locator('div[role="dialog"][aria-label="设置"]').waitFor({ state: "visible" });

      // Web 云端模式严禁出现自定义供应商入口
      const customSectionCount = await page.locator('[data-testid="local-custom-providers-section"]').count();
      const addCustomBtnCount = await page.locator('button:has-text("添加自定义供应商"), button:has-text("添加个人供应商"), button:has-text("Add Custom Provider"), button:has-text("Add Personal Provider")').count();
      if (customSectionCount !== 0 || addCustomBtnCount !== 0) {
        throw new Error(`Web 云端模式不应渲染自定义供应商入口: ${JSON.stringify({ customSectionCount, addCustomBtnCount })}`);
      }

      // 校验中控个人 BYOK API 返回 403
      const deniedPersonalRes = await fetch(`${controlPlaneUrl}/api/me/providers`, {
        headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
      });
      if (deniedPersonalRes.status !== 403) {
        throw new Error(`期望 /api/me/providers 返回 403，实际为 HTTP ${deniedPersonalRes.status}`);
      }

      // 通过中控管理员 API 发布组织级 Mock 供应商与模型
      const adminProvRes = await fetch(`${controlPlaneUrl}/api/admin/providers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${e2eAuth.accessToken}`
        },
        body: JSON.stringify({
          name: "Org Mock E2E",
          type: "mock",
          enabled: true
        })
      });
      if (!adminProvRes.ok) {
        throw new Error(`创建组织 Mock 供应商失败: HTTP ${adminProvRes.status}`);
      }
      const adminProv = await adminProvRes.json();

      const adminModelRes = await fetch(`${controlPlaneUrl}/api/admin/models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${e2eAuth.accessToken}`
        },
        body: JSON.stringify({
          providerId: adminProv.id,
          modelKey: "mock-echo-agent",
          label: "Mock Agent (Org Managed)",
          enabled: true,
          supportsVision: true,
          reasoningEffort: "xhigh",
          contextWindowTokens: 1000000,
          maxOutputTokens: 16384,
          temperature: 0.2,
          fallbackModelIds: [],
          visibility: "org_all"
        })
      });
      if (!adminModelRes.ok) {
        throw new Error(`创建组织 Mock 模型失败: HTTP ${adminModelRes.status}`);
      }
      const adminModel = await adminModelRes.json();

      // 刷新页面拉取中控下发组织模型，打开 Settings 验证只读组织模型展示
      await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 10_000 });
      await page.locator('button[title="设置"]').click();
      const settingsDlg03 = page.locator('div[role="dialog"][aria-label="设置"]');
      await settingsDlg03.waitFor({ state: "visible" });
      await settingsDlg03.getByTestId("settings-nav-providers").click();
      await page.locator(`[data-testid="org-model-item-${adminModel.id}"]`).waitFor({ state: "visible", timeout: 10_000 });

      await page.waitForTimeout(300);
      const webToolsLayoutCheck = await settingsDlg03.evaluate(() => {
        const searchCard = document.querySelector('[data-testid="org-web-tools-search-card"]');
        const fetchCard = document.querySelector('[data-testid="org-web-tools-fetch-card"]');
        if (!searchCard || !fetchCard) return null;
        const sr = searchCard.getBoundingClientRect();
        const fr = fetchCard.getBoundingClientRect();
        return {
          searchVisible: sr.width > 0 && sr.height > 0,
          fetchVisible: fr.width > 0 && fr.height > 0,
          gapPx: Math.round(fr.left - sr.right)
        };
      });
      if (
        !webToolsLayoutCheck ||
        !webToolsLayoutCheck.searchVisible ||
        !webToolsLayoutCheck.fetchVisible ||
        webToolsLayoutCheck.gapPx < 8
      ) {
        throw new Error(`03 组织联网工具双卡分隔校验失败: ${JSON.stringify(webToolsLayoutCheck)}`);
      }
      const screenshot = await snap(page, "03-settings-provider-mock.png");

      await closeAnyModal(page);
      await page.locator('[data-select-trigger="true"][aria-label="当前模型"]').waitFor({ state: "visible", timeout: 5_000 });
      await page.locator("[data-welcome-model-setup]").waitFor({ state: "hidden", timeout: 5_000 });

      // 欢迎页不再渲染示例问题快捷卡片
      const remainingStarterCount = await page.locator("button[data-starter-prompt]").count();
      if (remainingStarterCount !== 0) {
        throw new Error(`欢迎页不应再展示示例问题卡片，实际为: ${remainingStarterCount}`);
      }
      return { screenshot, noModelSideScreenshot };
    });

    // 3b. Settings MCP Connectors 全链路 CRUD、校验拦截、空态直达与双主题联动 (#53)
    await runScenario(scenarios, "03b-settings-mcp-connectors", async () => {
      try {
        // 1) Composer + -> Connectors > 空态直达入口
        await page.locator('button[aria-label="添加上下文"]').click();
        await page.getByRole("menuitem", { name: "连接器", exact: true }).click();
        const connectorsSubmenu = page.locator('[data-testid="composer-plus-submenu-connectors"]');
        await connectorsSubmenu.waitFor({ state: "visible", timeout: 3_000 });
        await connectorsSubmenu.getByText("暂未配置 MCP 连接器", { exact: true }).waitFor({
          state: "visible",
          timeout: 3_000
        });
        const emptyBounds = await page.evaluate(() => {
          const main = document.querySelector('[data-testid="composer-plus-menu"]');
          const sub = document.querySelector('[data-testid="composer-plus-submenu-connectors"]');
          const comp = document.querySelector('[data-testid="composer-capsule"]');
          if (!main || !sub || !comp) return { ok: false };
          const mr = main.getBoundingClientRect();
          const sr = sub.getBoundingClientRect();
          const cr = comp.getBoundingClientRect();
          return {
            ok: sr.bottom <= Math.min(mr.bottom, cr.top) + 0.5,
            subBottom: Math.round(sr.bottom),
            mainBottom: Math.round(mr.bottom),
            compTop: Math.round(cr.top)
          };
        });
        if (!emptyBounds.ok) {
          throw new Error(`03b 空态 Connectors 子菜单越界遮挡 Composer (#76): ${JSON.stringify(emptyBounds)}`);
        }
        await connectorsSubmenu.getByRole("menuitem", { name: "前往设置添加连接器", exact: true }).click();

        const dialog = page.locator('div[role="dialog"][aria-label="设置"]');
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await connectorsSubmenu.waitFor({ state: "hidden", timeout: 3_000 });
        const nameInput = dialog.locator('input[aria-label="MCP 连接器名称"]');
        await nameInput.waitFor({ state: "visible", timeout: 3_000 });
        const focusedFromPlus = await page.evaluate(
          () => document.activeElement?.getAttribute("aria-label") === "MCP 连接器名称"
        );
        if (!focusedFromPlus) {
          throw new Error("从 + -> Connectors 空态跳转 Settings 后未自动聚焦 MCP Connector Name 输入框");
        }
        await closeAnyModal(page);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });

        // 2) 右侧检查器 CONNECTORS 空态直达入口（默认折叠，先展开）
        const rightSidebar = page.locator('aside[aria-label="右侧检查器"]');
        const mcpToggle = rightSidebar.getByTestId("inspector-mcp-toggle");
        if ((await mcpToggle.getAttribute("aria-expanded")) !== "true") {
          await mcpToggle.click();
        }
        await rightSidebar.locator('button[aria-label="在设置中添加 MCP 连接器"]').click();
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await nameInput.waitFor({ state: "visible", timeout: 3_000 });
        const focusedFromInspector = await page.evaluate(
          () => document.activeElement?.getAttribute("aria-label") === "MCP 连接器名称"
        );
        if (!focusedFromInspector) {
          throw new Error("从右侧栏 CONNECTORS 空态跳转 Settings 后未自动聚焦 MCP Connector Name 输入框");
        }

        // 3) 校验拦截：非法 http(s) URL 不发送 settings.update
        let settingsUpdateCalls = 0;
        const onRpcReq = (req) => {
          if (req.url().endsWith("/rpc") && req.postData()?.includes('"settings.update"')) {
            settingsUpdateCalls += 1;
          }
        };
        page.on("request", onRpcReq);
        try {
          await selectCustomOption(
            page,
            dialog.locator('[data-select-trigger="true"][aria-label="MCP 传输方式"]'),
            "streamable_http"
          );
          await nameInput.fill("Invalid URL Probe");
          await dialog.locator('input[aria-label="MCP 服务器 URL"]').fill("ftp://invalid.local/mcp");
          await dialog.getByRole("button", { name: "保存连接器", exact: true }).click();
          const formErr = dialog.locator('[data-testid="mcp-form-error"]');
          await formErr.waitFor({ state: "visible", timeout: 3_000 });
          const errText = (await formErr.textContent()) || "";
          if (!errText.includes("http:// 或 https://")) {
            throw new Error(`非法 MCP URL 错误提示异常: ${errText}`);
          }
          if (settingsUpdateCalls > 0) {
            throw new Error(`前端校验未拦截非法 MCP URL，仍发出了 ${settingsUpdateCalls} 次 settings.update`);
          }
        } finally {
          page.off("request", onRpcReq);
        }

        // 4) 新增 stdio 与 streamable_http，并将后者编辑为 sse
        await selectCustomOption(
          page,
          dialog.locator('[data-select-trigger="true"][aria-label="MCP 传输方式"]'),
          "stdio"
        );
        await nameInput.fill("Context7 E2E");
        await dialog.locator('input[aria-label="MCP 描述"]').fill("Docs lookup MCP");
        await dialog.locator('input[aria-label="MCP 启动命令"]').fill("npx");
        await dialog.locator('input[aria-label="MCP 启动参数"]').fill("-y @upstash/context7-mcp");
        await dialog.getByRole("button", { name: "保存连接器", exact: true }).click();
        const c7Card = dialog.locator('[data-testid="mcp-item-context7-e2e"]');
        await c7Card.waitFor({ state: "visible", timeout: 5_000 });

        await dialog.getByRole("button", { name: "添加连接器", exact: true }).click();
        await nameInput.fill("Remote Docs");
        await selectCustomOption(
          page,
          dialog.locator('[data-select-trigger="true"][aria-label="MCP 传输方式"]'),
          "streamable_http"
        );
        await dialog.locator('input[aria-label="MCP 服务器 URL"]').fill("https://mcp.example.com/mcp");
        await dialog.getByRole("button", { name: "保存连接器", exact: true }).click();
        const remoteCard = dialog.locator('[data-testid="mcp-item-remote-docs"]');
        await remoteCard.waitFor({ state: "visible", timeout: 5_000 });

        await dialog.locator('button[aria-label="编辑连接器 Remote Docs"]').click();
        await nameInput.fill("Remote Docs SSE");
        await selectCustomOption(
          page,
          dialog.locator('[data-select-trigger="true"][aria-label="MCP 传输方式"]'),
          "sse"
        );
        await dialog.locator('input[aria-label="MCP 服务器 URL"]').fill("https://mcp.example.com/sse");
        await dialog.getByRole("button", { name: "更新连接器", exact: true }).click();
        await remoteCard.getByText("Remote Docs SSE", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        await remoteCard.getByText("SSE", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });

        await dialog.locator('[data-testid="settings-mcp-section"]').evaluate((el) => {
          el.scrollIntoView({ block: "center" });
        });
        await page.waitForTimeout(200);
        const lightTelemetry = await collectDomTelemetry(page);
        if (lightTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`Settings MCP 浅色模式存在无标签按钮: ${JSON.stringify(lightTelemetry.unlabeledVisibleButtonsSample)}`);
        }
        const screenshot = await snap(page, "03b-settings-mcp-connectors.png");

        // 5) 深色模式下检查 MCP 表单控件无泛白（select/input 不得为纯白背景）
        await closeAnyModal(page);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });
        await page.locator('button[title="切换到深色主题"]').click();
        await page.waitForTimeout(200);
        await rightSidebar.locator('button[aria-label="在设置中管理 MCP 连接器"]').click();
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByRole("button", { name: "添加连接器", exact: true }).click();
        await dialog.locator('[data-testid="settings-mcp-section"]').evaluate((el) => {
          el.scrollIntoView({ block: "center" });
        });
        await page.waitForTimeout(200);
        const darkControls = await dialog.evaluate(() => {
          const select = document.querySelector('[data-select-trigger="true"][aria-label="MCP 传输方式"]');
          const input = document.querySelector('input[aria-label="MCP 连接器名称"]');
          return {
            dark: document.documentElement.classList.contains("dark"),
            selectBg: select ? getComputedStyle(select).backgroundColor : "",
            inputBg: input ? getComputedStyle(input).backgroundColor : ""
          };
        });
        if (
          !darkControls.dark ||
          darkControls.selectBg === "rgb(255, 255, 255)" ||
          darkControls.inputBg === "rgb(255, 255, 255)"
        ) {
          throw new Error(`深色模式 Settings MCP 控件背景异常泛白: ${JSON.stringify(darkControls)}`);
        }
        const envEditorText = (await dialog.locator('[data-testid="mcp-env-editor"]').textContent()) || "";
        if (
          !envEditorText.includes("环境变量") ||
          envEditorText.includes("环境变量（env）") ||
          envEditorText.includes("HTTP 请求头（headers）")
        ) {
          throw new Error(`03c MCP 连接器表单标签残留双语重复拼写: ${envEditorText}`);
        }
        const darkScreenshot = await snap(page, "03c-settings-mcp-connectors-dark.png");
        await closeAnyModal(page);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });
        await page.locator('button[title="切换到浅色主题"]').click();
        await page.waitForTimeout(150);

        // 6) 页面重载校验 SQLite 持久化，随后验证 RightInspector 与 + 菜单联动启停
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await rightSidebar.waitFor({ state: "visible", timeout: 10_000 });
        if ((await mcpToggle.getAttribute("aria-expanded")) !== "true") {
          await mcpToggle.click();
        }
        const c7InspectorBtn = rightSidebar.locator('button[aria-label="切换连接器 Context7 E2E"]');
        const remoteInspectorBtn = rightSidebar.locator('button[aria-label="切换连接器 Remote Docs SSE"]');
        await c7InspectorBtn.waitFor({ state: "visible", timeout: 10_000 });
        await remoteInspectorBtn.waitFor({ state: "visible", timeout: 10_000 });
        await c7InspectorBtn.getByText("已启用", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });

        await c7InspectorBtn.click();
        await c7InspectorBtn.getByText("关闭", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });

        await page.locator('button[aria-label="添加上下文"]').click();
        await page.getByRole("menuitem", { name: "连接器", exact: true }).click();
        await connectorsSubmenu.waitFor({ state: "visible", timeout: 3_000 });
        const c7MenuBtn = connectorsSubmenu.locator('button[aria-label="切换连接器 Context7 E2E"]');
        await c7MenuBtn.getByText("关闭", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
        await c7MenuBtn.click();
        await c7MenuBtn.getByText("开启", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        await c7InspectorBtn.getByText("已启用", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });

        const syncGeom = await page.evaluate(() => {
          const mainMenu = document.querySelector('[data-testid="composer-plus-menu"]');
          const subMenu = document.querySelector('[data-testid="composer-plus-submenu-connectors"]');
          const composer = document.querySelector('[data-testid="composer-capsule"]');
          const sendBtn = document.querySelector('button[aria-label="发送消息"]');
          const textarea = document.querySelector('[data-testid="composer-input"]');
          if (!mainMenu || !subMenu || !composer) {
            return { found: false };
          }
          const mainRect = mainMenu.getBoundingClientRect();
          const subRect = subMenu.getBoundingClientRect();
          const composerRect = composer.getBoundingClientRect();
          const sendRect = sendBtn ? sendBtn.getBoundingClientRect() : null;
          const textareaRect = textarea ? textarea.getBoundingClientRect() : null;
          const hitSend = sendRect
            ? document.elementFromPoint(sendRect.left + sendRect.width / 2, sendRect.top + sendRect.height / 2)
            : null;
          const hitInput = textareaRect
            ? document.elementFromPoint(textareaRect.left + 20, textareaRect.top + textareaRect.height / 2)
            : null;
          return {
            found: true,
            subBottom: Math.round(subRect.bottom),
            mainBottom: Math.round(mainRect.bottom),
            composerTop: Math.round(composerRect.top),
            subAboveComposer: subRect.bottom <= Math.min(mainRect.bottom, composerRect.top) + 0.5,
            sendUnobstructed: Boolean(sendBtn && hitSend && (sendBtn === hitSend || sendBtn.contains(hitSend))),
            inputUnobstructed: Boolean(textarea && hitInput && (textarea === hitInput || textarea.contains(hitInput)))
          };
        });
        if (!syncGeom.found || !syncGeom.subAboveComposer || !syncGeom.sendUnobstructed || !syncGeom.inputUnobstructed) {
          throw new Error(`03b Connectors 子菜单遮挡 Composer 输入区或发送按钮 (#76): ${JSON.stringify(syncGeom)}`);
        }

        const syncTelemetry = await collectDomTelemetry(page);
        const syncScreenshot = await snap(page, "03d-mcp-connectors-sync.png");

        // 7) 通过 Manage Connectors in Settings 清理 E2E 临时连接器，恢复干净空态
        await connectorsSubmenu.getByRole("menuitem", { name: "前往设置管理连接器", exact: true }).click();
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.locator('button[aria-label="删除连接器 Context7 E2E"]').click();
        await c7Card.waitFor({ state: "detached", timeout: 5_000 });
        await dialog.locator('button[aria-label="删除连接器 Remote Docs SSE"]').click();
        await remoteCard.waitFor({ state: "detached", timeout: 5_000 });
        await closeAnyModal(page);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });
        await rightSidebar.locator('button[aria-label="在设置中添加 MCP 连接器"]').waitFor({
          state: "visible",
          timeout: 5_000
        });

        // 8) #102 MCP 模板目录预填、headers 脱敏编辑、实时连通测试与 Plugins 捆绑闭环
        let stubServer = null;
        let mcpAdvancedShot = null;
        let pluginsPanelShot = null;
        try {
          stubServer = http.createServer((req, res) => {
            if (req.headers.authorization !== "Bearer e2e-live-secret-99") {
              res.writeHead(401, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "Unauthorized" }));
              return;
            }
            if (req.method === "GET") {
              res.writeHead(405, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "GET disabled" }, id: null }));
              return;
            }
            const chunks = [];
            req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
              const raw = Buffer.concat(chunks).toString("utf8");
              const msg = raw ? JSON.parse(raw) : {};
              if (msg.method === "notifications/initialized" || msg.id === undefined) {
                res.writeHead(202);
                res.end();
                return;
              }
              if (msg.method === "initialize") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      protocolVersion: "2024-11-05",
                      capabilities: { tools: {} },
                      serverInfo: { name: "e2e-mcp-stub", version: "1.0.0" }
                    }
                  })
                );
                return;
              }
              if (msg.method === "tools/list") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      tools: [
                        {
                          name: "stub_ping",
                          description: "E2E live MCP probe tool",
                          inputSchema: { type: "object", properties: {} }
                        }
                      ]
                    }
                  })
                );
                return;
              }
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
            });
          });
          await new Promise((resolve) => stubServer.listen(0, "127.0.0.1", () => resolve()));
          const stubPort = stubServer.address().port;

          await rightSidebar.locator('button[aria-label="在设置中添加 MCP 连接器"]').click();
          await dialog.waitFor({ state: "visible", timeout: 5_000 });

          // 模板目录一键预填验证
          await dialog.locator('button[aria-label="浏览 MCP 模板"]').click();
          const tplPanel = dialog.locator('[data-testid="mcp-templates-panel"]');
          await tplPanel.waitFor({ state: "visible", timeout: 3_000 });
          await tplPanel.locator('button[aria-label="使用模板 Context7"]').click();
          const prefillName = await nameInput.inputValue();
          const prefillEnvKey = await dialog.locator('input[aria-label="环境变量名 1"]').inputValue();
          if (prefillName !== "Context7" || prefillEnvKey !== "CONTEXT7_API_KEY") {
            throw new Error(`#102 内置模板预填异常: name=${prefillName}, envKey=${prefillEnvKey}`);
          }

          // 切换 HTTP 连接器 + 添加敏感与普通 headers + 实时连通测试
          await selectCustomOption(
            page,
            dialog.locator('[data-select-trigger="true"][aria-label="MCP 传输方式"]'),
            "streamable_http"
          );
          await nameInput.fill("Stub Live E2E");
          await dialog.locator('input[aria-label="MCP 服务器 URL"]').fill(`http://127.0.0.1:${stubPort}/mcp`);
          await dialog.locator('button[aria-label="添加 MCP 请求头"]').click();
          await dialog.locator('input[aria-label="请求头名 1"]').fill("Authorization");
          await dialog.locator('input[aria-label="请求头值 1"]').fill("Bearer e2e-live-secret-99");
          await dialog.locator('button[aria-label="添加 MCP 请求头"]').click();
          await dialog.locator('input[aria-label="请求头名 2"]').fill("X-Tenant");
          await dialog.locator('input[aria-label="请求头值 2"]').fill("acme");

          await dialog.locator('[data-testid="mcp-test-connection-btn"]').click();
          const testResultBox = dialog.locator('[data-testid="mcp-test-result"]');
          await testResultBox.waitFor({ state: "visible", timeout: 10_000 });
          const testResultText = (await testResultBox.textContent()) || "";
          if (!testResultText.includes("1 个工具")) {
            throw new Error(`#102 MCP 表单内连通测试未返回 1 tool: ${testResultText}`);
          }
          await dialog.getByRole("button", { name: "保存连接器", exact: true }).click();
          const stubCard = dialog.locator('[data-testid="mcp-item-stub-live-e2e"]');
          await stubCard.waitFor({ state: "visible", timeout: 5_000 });

          // 编辑回显脱敏检验（Authorization 显示掩码，X-Tenant 保持 acme）
          await dialog.locator('button[aria-label="编辑连接器 Stub Live E2E"]').click();
          const maskedHeaderVal = await dialog.locator('input[aria-label="请求头值 1"]').inputValue();
          const plainHeaderVal = await dialog.locator('input[aria-label="请求头值 2"]').inputValue();
          if (maskedHeaderVal.includes("e2e-live-secret-99") || !maskedHeaderVal.includes("••••") || plainHeaderVal !== "acme") {
            throw new Error(`#102 MCP Headers 掩码回显异常: masked=${maskedHeaderVal}, plain=${plainHeaderVal}`);
          }
          await dialog.locator('[data-testid="settings-mcp-section"]').getByRole("button", { name: "取消", exact: true }).first().click();

          // 卡片刷新测试按钮 + 截图
          await dialog.locator('button[aria-label="测试连接器 Stub Live E2E"]').click();
          const stubToolBadge = stubCard.locator('[data-testid="mcp-tool-count-stub-live-e2e"]');
          await stubToolBadge.waitFor({ state: "visible", timeout: 10_000 });
          const stubBadgeText = (await stubToolBadge.textContent()) || "";
          if (!stubBadgeText.includes("1 个工具")) {
            throw new Error(`#102 卡片快捷测试后 toolCount 未更新: ${stubBadgeText}`);
          }
          // #183 仅提供 Tools 的连接器不应出现资源/提示词计数徽章或错误提示
          if (
            (await stubCard.locator('[data-testid="mcp-resource-count-stub-live-e2e"]').count()) !== 0 ||
            (await stubCard.locator('[data-testid="mcp-prompt-count-stub-live-e2e"]').count()) !== 0 ||
            (await stubCard.locator('[data-testid="mcp-status-error-stub-live-e2e"]').count()) !== 0
          ) {
            throw new Error("#183 仅提供 Tools 的连接器不应渲染资源/提示词计数或异常标识");
          }
          await dialog.locator('[data-testid="settings-mcp-section"]').evaluate((el) => {
            el.scrollIntoView({ block: "center" });
          });
          await page.waitForTimeout(150);
          const mcpAdvTelemetry = await collectDomTelemetry(page);
          if (mcpAdvTelemetry.unlabeledVisibleButtonsCount > 0 || mcpAdvTelemetry.horizontalOverflowPx > 0) {
            throw new Error(`#102 Settings MCP 扩展视图遥测异常: ${JSON.stringify(mcpAdvTelemetry)}`);
          }
          mcpAdvancedShot = await snap(page, "03b2-settings-mcp-templates-test.png");

          // Plugins 捆绑与启停同步闭环（切换至「插件」菜单）
          await dialog.getByTestId("settings-nav-plugins").click();
          const pluginsSection = dialog.locator('[data-testid="settings-plugins-section"]');
          await pluginsSection.evaluate((el) => el.scrollIntoView({ block: "center" }));
          await pluginsSection.locator('button[aria-label="添加插件"]').click();
          await pluginsSection.locator('input[aria-label="插件名称"]').fill("E2E Docs Suite");
          await pluginsSection.locator('input[aria-label="插件描述"]').fill("Bundles Stub Live E2E");
          await pluginsSection.locator('input[aria-label="包含连接器 Stub Live E2E"]').check();
          await pluginsSection.getByRole("button", { name: "保存插件", exact: true }).click();
          const pluginCard = pluginsSection.locator('[data-testid="plugin-item-e2e-docs-suite"]');
          await pluginCard.waitFor({ state: "visible", timeout: 5_000 });
          await pluginsSection.evaluate((el) => el.scrollIntoView({ block: "center" }));
          await page.waitForTimeout(150);
          const pluginsTelemetry = await collectDomTelemetry(page);
          if (pluginsTelemetry.unlabeledVisibleButtonsCount > 0 || pluginsTelemetry.horizontalOverflowPx > 0) {
            throw new Error(`#102 Settings Plugins 视图遥测异常: ${JSON.stringify(pluginsTelemetry)}`);
          }
          pluginsPanelShot = await snap(page, "03b3-settings-plugins-panel.png");

          await pluginsSection.locator('input[aria-label="启用插件 E2E Docs Suite"]').click();
          await dialog.getByTestId("settings-nav-mcp").click();
          await stubCard.locator('input[aria-label="启用连接器 Stub Live E2E"]').waitFor({ state: "visible", timeout: 5_000 });
          await page.waitForFunction(
            () => {
              const el = document.querySelector('input[aria-label="启用连接器 Stub Live E2E"]');
              return el instanceof HTMLInputElement && el.checked === false;
            },
            { timeout: 5_000 }
          );

          await dialog.getByTestId("settings-nav-plugins").click();
          await pluginsSection.locator('button[aria-label="删除插件 E2E Docs Suite"]').click();
          await pluginCard.waitFor({ state: "detached", timeout: 5_000 });
          await dialog.getByTestId("settings-nav-mcp").click();
          await dialog.locator('button[aria-label="删除连接器 Stub Live E2E"]').click();
          await stubCard.waitFor({ state: "detached", timeout: 5_000 });
          await closeAnyModal(page);
          await dialog.waitFor({ state: "hidden", timeout: 3_000 });
        } finally {
          if (stubServer) {
            await new Promise((resolve) => stubServer.close(() => resolve()));
          }
          await fetch(`${controlPlaneUrl}/rpc`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${e2eAuth.accessToken}`
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: "cleanup-mcp-plugins-e2e",
              method: "settings.update",
              params: { mcpServers: [], plugins: [] }
            })
          }).catch(() => {});
        }

        return {
          screenshot,
          darkScreenshot,
          syncScreenshot,
          mcpAdvancedShot,
          pluginsPanelShot,
          darkControls,
          telemetry: syncTelemetry
        };
      } finally {
        await closeAnyModal(page).catch(() => {});
        const lightSwitch = page.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click().catch(() => {});
        }
        await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "cleanup-mcp-e2e",
            method: "settings.update",
            params: { mcpServers: [] }
          })
        }).catch(() => {});
      }
    });

    // 3b4. #183 MCP Resources 与 Prompts 发现、设置/检查器展示、Prompt 一键应用及 Agent 资源读取闭环
    await runScenario(scenarios, "03b4-mcp-resources-prompts", async () => {
      const rpcRich = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        return json.result;
      };

      const existingSessionsBefore = (await rpcRich("session.list", {}, "183-before-sessions").catch(() => [])) || [];
      const existingIds = new Set(existingSessionsBefore.map((s) => s.id));
      let richStubServer = null;
      const readUris = [];

      try {
        richStubServer = http.createServer((req, res) => {
          if (req.method === "GET") {
            res.writeHead(405, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "GET disabled" }, id: null }));
            return;
          }
          const chunks = [];
          req.on("data", (c) => chunks.push(c));
          req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const msg = raw ? JSON.parse(raw) : {};
            if (msg.method === "notifications/initialized" || msg.id === undefined) {
              res.writeHead(202);
              res.end();
              return;
            }
            if (msg.method === "initialize") {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    protocolVersion: "2024-11-05",
                    capabilities: { tools: {}, resources: {}, prompts: {} },
                    serverInfo: { name: "e2e-rich-mcp-stub", version: "1.0.0" }
                  }
                })
              );
              return;
            }
            if (msg.method === "tools/list") {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    tools: [
                      {
                        name: "rich_ping",
                        description: "E2E rich MCP ping tool",
                        inputSchema: { type: "object", properties: {} }
                      }
                    ]
                  }
                })
              );
              return;
            }
            if (msg.method === "tools/call") {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { content: [{ type: "text", text: "rich-pong" }] }
                })
              );
              return;
            }
            if (msg.method === "resources/list") {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    resources: [
                      {
                        uri: "docs://release-notes",
                        name: "release-notes",
                        title: "发布说明",
                        description: "版本更新与关键变更记录",
                        mimeType: "text/markdown"
                      }
                    ]
                  }
                })
              );
              return;
            }
            if (msg.method === "resources/templates/list") {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    resourceTemplates: [
                      {
                        uriTemplate: "docs://guide/{slug}",
                        name: "guide-template",
                        title: "指南模板",
                        description: "按标识读取指南条目"
                      }
                    ]
                  }
                })
              );
              return;
            }
            if (msg.method === "resources/read") {
              const targetUri = String(msg.params?.uri || "");
              readUris.push(targetUri);
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    contents: [
                      {
                        uri: targetUri,
                        mimeType: "text/markdown",
                        text: `MCP-RESOURCE-E2E-183: 发布说明正文 (${targetUri})`
                      }
                    ]
                  }
                })
              );
              return;
            }
            if (msg.method === "prompts/list") {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    prompts: [
                      {
                        name: "summarize_release",
                        title: "总结发布说明",
                        description: "提取本次版本核心亮点",
                        arguments: []
                      },
                      {
                        name: "review_module",
                        title: "模块审查",
                        description: "按模块生成检查清单",
                        arguments: [{ name: "module", description: "模块名称", required: true }]
                      }
                    ]
                  }
                })
              );
              return;
            }
            if (msg.method === "prompts/get") {
              const pName = String(msg.params?.name || "");
              const pArgs = msg.params?.arguments || {};
              const text =
                pName === "review_module"
                  ? `请审查模块「${pArgs.module || "core"}」的边界与测试用例。`
                  : "请概括 MCP Resources 与 Prompts 的核心更新。";
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    description: "E2E prompt",
                    messages: [{ role: "user", content: { type: "text", text } }]
                  }
                })
              );
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
          });
        });

        await new Promise((resolve) => richStubServer.listen(0, "127.0.0.1", () => resolve()));
        const richPort = richStubServer.address().port;

        // 1) 在设置中新增支持 Resources & Prompts 的连接器并测试连通性
        await page.locator('button[title="设置"]').click();
        const dialog = page.locator('div[role="dialog"][aria-label="设置"]');
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByTestId("settings-nav-mcp").click();
        const mcpSection = dialog.getByTestId("settings-mcp-section");
        await mcpSection.getByRole("button", { name: "添加连接器", exact: true }).click();
        await selectCustomOption(
          page,
          dialog.locator('[data-select-trigger="true"][aria-label="MCP 传输方式"]'),
          "streamable_http"
        );
        await dialog.locator('input[aria-label="MCP 连接器名称"]').fill("Stub Rich E2E");
        await dialog.locator('input[aria-label="MCP 服务器 URL"]').fill(`http://127.0.0.1:${richPort}/mcp`);
        await dialog.locator('[data-testid="mcp-test-connection-btn"]').click();
        const testResBox = dialog.locator('[data-testid="mcp-test-result"]');
        await testResBox.waitFor({ state: "visible", timeout: 10_000 });
        const testResText = (await testResBox.textContent()) || "";
        if (!testResText.includes("1 个工具") || !testResText.includes("2 个资源") || !testResText.includes("2 个提示词")) {
          throw new Error(`#183 表单连通测试未完整展示 tools/resources/prompts 统计: ${testResText}`);
        }

        await dialog.getByRole("button", { name: "保存连接器", exact: true }).click();
        const richCard = dialog.locator('[data-testid="mcp-item-stub-rich-e2e"]');
        await richCard.waitFor({ state: "visible", timeout: 5_000 });

        // 2) 卡片快捷测试后自动展开展示 Resources & Prompts 详情
        await dialog.locator('button[aria-label="测试连接器 Stub Rich E2E"]').click();
        const capPanel = richCard.locator('[data-testid="mcp-capabilities-stub-rich-e2e"]');
        await capPanel.waitFor({ state: "visible", timeout: 10_000 });
        const capText = (await capPanel.textContent()) || "";
        if (!capText.includes("发布说明") || !capText.includes("总结发布说明")) {
          throw new Error(`#183 连接器详情未展示发现的 Resource/Prompt: ${capText}`);
        }

        await richCard.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await page.waitForTimeout(150);
        const capTelemetry = await collectDomTelemetry(page);
        if (capTelemetry.unlabeledVisibleButtonsCount > 0 || capTelemetry.horizontalOverflowPx > 0) {
          throw new Error(`#183 设置 MCP Resources & Prompts 视图遥测异常: ${JSON.stringify(capTelemetry)}`);
        }
        const screenshot = await snap(page, "03b4-settings-mcp-resources-prompts.png");

        // 3) 一键应用无参 Prompt 到输入框并关闭弹窗
        await capPanel.getByTestId("mcp-prompt-fill-stub-rich-e2e-summarize_release").click();
        await dialog.waitFor({ state: "hidden", timeout: 5_000 });
        const composerInput = page.locator('textarea[placeholder="输入 / 查看快捷命令"]');
        await page.waitForFunction(
          () => {
            const el = document.querySelector('textarea[placeholder="输入 / 查看快捷命令"]');
            return el instanceof HTMLTextAreaElement && el.value.includes("MCP Resources 与 Prompts");
          },
          { timeout: 5_000 }
        );
        const filledPromptValue = await composerInput.inputValue();

        // 4) 在右侧检查器中也能展开启用连接器查看 Resources & Prompts
        const rightSidebar = page.locator('aside[aria-label="右侧检查器"]');
        const inspMcpToggle = rightSidebar.getByTestId("inspector-mcp-toggle");
        if ((await inspMcpToggle.getAttribute("aria-expanded")) !== "true") {
          await inspMcpToggle.click();
        }
        await rightSidebar.getByTestId("inspector-mcp-cap-toggle-stub-rich-e2e").click();
        const inspCapPanel = rightSidebar.getByTestId("inspector-mcp-capabilities-stub-rich-e2e");
        await inspCapPanel.waitFor({ state: "visible", timeout: 10_000 });
        await inspMcpToggle.click();

        // 5) 在会话中调用 MCP Resource 读取工具并在助手回复中使用资源正文
        await sendPrompt(page, '[call-tool:read_mcp_resource:{"uri":"docs://release-notes"}] 读取 MCP 资源内容并总结');
        await page.locator('text=MCP-RESOURCE-E2E-183').first().waitFor({ state: "visible", timeout: 20_000 });
        if (!readUris.includes("docs://release-notes")) {
          throw new Error(`#183 Agent 未实际调用 MCP resources/read: readUris=${JSON.stringify(readUris)}`);
        }

        const postTelemetry = await collectDomTelemetry(page);
        return {
          screenshot,
          filledPromptValue,
          readUris,
          telemetry: postTelemetry,
          modalTelemetry: capTelemetry
        };
      } finally {
        await closeAnyModal(page).catch(() => {});
        const inspMcpToggle = page.locator('aside[aria-label="右侧检查器"]').getByTestId("inspector-mcp-toggle");
        if ((await inspMcpToggle.getAttribute("aria-expanded").catch(() => null)) === "true") {
          await inspMcpToggle.click().catch(() => {});
        }
        if (richStubServer) {
          await new Promise((resolve) => richStubServer.close(() => resolve()));
        }
        await rpcRich("settings.update", { mcpServers: [] }, "183-cleanup-mcp").catch(() => {});
        const sessionsAfter = (await rpcRich("session.list", {}, "183-after-sessions").catch(() => [])) || [];
        for (const sess of sessionsAfter) {
          if (!existingIds.has(sess.id)) {
            await rpcRich("session.delete", { sessionId: sess.id }, `183-del-${sess.id}`).catch(() => {});
          }
        }
        const newChatBtn = page.locator('aside[aria-label="左侧导航栏"]').getByRole("button", { name: "新建对话", exact: true });
        if (await newChatBtn.isVisible().catch(() => false)) {
          await newChatBtn.click().catch(() => {});
        }
        const composerInput = page.locator('textarea[placeholder="输入 / 查看快捷命令"]');
        if (await composerInput.isVisible().catch(() => false)) {
          await composerInput.fill("").catch(() => {});
        }
      }
    });

    // 3c. Web 端 Settings 外观与偏好分区（主题三态 / 字号 / 发送键 / 通知开关，且隐藏 Desktop 防休眠）
    await runScenario(scenarios, "03e-web-settings-appearance", async () => {
      await page.locator('button[title="设置"]').click();
      const dialog = page.locator('div[role="dialog"][aria-label="设置"]');
      await dialog.waitFor({ state: "visible", timeout: 5_000 });
      const appearance = dialog.locator('[data-testid="settings-appearance-section"]');
      await appearance.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await appearance.waitFor({ state: "visible", timeout: 5_000 });

      // 工作台顶部栏不应再显示独立的视图密度按钮
      const headerDensityCount = await page.locator('button[title="切换视图密度 (Ctrl+O)"]').count();
      if (headerDensityCount !== 0) {
        throw new Error(`顶部栏不应渲染独立视图密度按钮，实际数量=${headerDensityCount}`);
      }

      // Web 云端模式必须隐藏 Desktop 防休眠选项
      const sleepRowCount = await appearance.locator('[data-testid="desktop-prevent-sleep-row"]').count();
      if (sleepRowCount !== 0) {
        throw new Error(`Web 端不应渲染 Desktop 防休眠开关，实际数量=${sleepRowCount}`);
      }
      for (const id of [
        "theme-option-light",
        "theme-option-dark",
        "theme-option-system",
        "font-size-option-sm",
        "font-size-option-md",
        "font-size-option-lg",
        "font-size-option-xl",
        "view-density-option-summary",
        "view-density-option-normal",
        "view-density-option-verbose",
        "send-shortcut-option-enter",
        "send-shortcut-option-ctrl_enter",
        "setting-notifications-toggle"
      ]) {
        await appearance.getByTestId(id).waitFor({ state: "visible", timeout: 3_000 });
      }
      const normalChecked = await appearance
        .getByTestId("view-density-option-normal")
        .getAttribute("aria-checked");
      if (normalChecked !== "true") {
        throw new Error(`对话视图密度应默认选中「标准」(normal)，实际 aria-checked=${normalChecked}`);
      }
      const screenshot = await snap(page, "03e-web-settings-appearance.png");
      await closeAnyModal(page);
      await dialog.waitFor({ state: "hidden", timeout: 3_000 });
      return { screenshot };
    });

    // 3f. Web 工作台「账户与安全」及「用量与配额」菜单与深浅双主题校验 (#96)
    await runScenario(scenarios, "03f-settings-account-usage", async () => {
      try {
        await page.locator('button[title="设置"]').click();
        const dialog = page.locator('div[role="dialog"][aria-label="设置"]');
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.locator('[data-testid="settings-nav-account"]').click();
        await dialog.locator('[data-testid="account-usage-section"]').waitFor({ state: "visible", timeout: 8_000 });

        await dialog.locator('[data-testid="account-display-name"]').waitFor({ state: "visible", timeout: 5_000 });
        await dialog.locator('[data-testid^="auth-session-"]').first().waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
        const sessionCardsCount = await dialog.locator('[data-testid^="auth-session-"]').count();
        if (sessionCardsCount < 1) {
          throw new Error("活跃设备会话列表不应为空");
        }

        await dialog.locator('[data-testid="settings-nav-usage"]').click();
        await dialog.locator('[data-testid="kpi-org-tokens"]').waitFor({ state: "visible", timeout: 5_000 });
        await dialog.locator('[data-testid="usage-range-7d"]').click();
        await dialog.locator('[data-testid="usage-range-30d"]').click();

        const accountText = await dialog.innerText();
        if (!accountText.includes("组织网关") || accountText.includes(e2eAuth.accessToken)) {
          throw new Error(`用量看板内容异常或疑似泄露令牌: ${accountText.slice(0, 300)}`);
        }

        const dialogTelemetry = await collectDomTelemetry(page);
        if (dialogTelemetry.horizontalOverflowPx > 0 || dialogTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`03f 浅色模式遥测异常: ${JSON.stringify(dialogTelemetry)}`);
        }
        const lightScreenshot = await snap(page, "03f-settings-account-usage-light.png");

        await closeAnyModal(page);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });
        await page.locator('button[title="切换到深色主题"]').click();
        await page.waitForTimeout(200);

        await page.locator('button[title="设置"]').click();
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.locator('[data-testid="settings-nav-usage"]').click();
        await dialog.locator('[data-testid="account-usage-section"]').waitFor({ state: "visible", timeout: 8_000 });
        await page.waitForTimeout(200);

        const darkDialogTelemetry = await collectDomTelemetry(page);
        if (
          !darkDialogTelemetry.darkTheme ||
          darkDialogTelemetry.horizontalOverflowPx > 0 ||
          darkDialogTelemetry.unlabeledVisibleButtonsCount > 0
        ) {
          throw new Error(`03f 深色模式遥测异常: ${JSON.stringify(darkDialogTelemetry)}`);
        }
        const darkScreenshot = await snap(page, "03f-settings-account-usage-dark.png");

        await closeAnyModal(page);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });
        const lightSwitch = page.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click();
          await page.waitForTimeout(150);
        }
        const telemetry = await collectDomTelemetry(page);
        return {
          lightScreenshot,
          darkScreenshot,
          sessionCardsCount,
          telemetry,
          dialogTelemetry,
          darkDialogTelemetry
        };
      } finally {
        await closeAnyModal(page).catch(() => {});
        const lightSwitch = page.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click().catch(() => {});
        }
      }
    });

    // 4. 流式对话 + Composer 扩展浮层
    await runScenario(scenarios, "04-chat-streaming-composer", async () => {
      await sendPrompt(page, "Hello Tracking Harness, summarize current workspace design.");
      await page.locator('text=Deterministic Mock Agent').first().waitFor({ state: "visible", timeout: 15_000 });
      if ((await page.locator('[data-testid="message-token-usage"]').count()) !== 0) {
        throw new Error("对话消息下方不应再展示 message-token-usage");
      }
      if ((await page.locator('[data-testid="session-usage-summary"]').count()) !== 0) {
        throw new Error("右侧检查器不应再展示 session-usage-summary");
      }

      const composerAndMarkdown = await page.evaluate(() => {
        const textarea = document.querySelector('textarea[placeholder="输入 / 查看快捷命令"]');
        const main = document.querySelector("main");
        const strongTexts = Array.from(main?.querySelectorAll("strong") ?? []).map((el) =>
          (el.textContent || "").trim()
        );
        const mainText = main?.textContent || "";
        return {
          composerValue: textarea instanceof HTMLTextAreaElement ? textarea.value : null,
          composerFocused: textarea === document.activeElement,
          hasBoldMockAgent: strongTexts.includes("Deterministic Mock Agent"),
          hasRawAsterisks: mainText.includes("**Deterministic Mock Agent**")
        };
      });
      if (composerAndMarkdown.composerValue !== "") {
        throw new Error(`发送消息后 Composer 输入框未清空: ${JSON.stringify(composerAndMarkdown)}`);
      }
      if (!composerAndMarkdown.composerFocused) {
        throw new Error("点击发送按钮后 Composer 输入框未保持焦点");
      }
      if (!composerAndMarkdown.hasBoldMockAgent || composerAndMarkdown.hasRawAsterisks) {
        throw new Error(`Assistant 回复未正确渲染 Markdown 粗体: ${JSON.stringify(composerAndMarkdown)}`);
      }

      const ctxToggle = page.getByTestId("inspector-context-toggle");
      if ((await ctxToggle.getAttribute("aria-expanded")) !== "true") {
        await ctxToggle.click();
      }
      const contextConsistency = await page.evaluate(() => {
        const allocText =
          document.querySelector('[data-testid="context-allocated-summary"]')?.textContent?.trim() ?? "";
        const subText =
          document.querySelector('[data-testid="context-sub-summary"]')?.textContent?.trim() ?? "";
        const msgRowPctText =
          document
            .querySelector('[data-context-row="messages"] > span:last-child')
            ?.textContent?.trim() ?? "";
        const freeRowText =
          document.querySelector('[data-context-row="free_space"]')?.textContent?.trim() ?? "";
        const bufferSeg = document.querySelector('[data-context-segment="autocompact_buffer"]');
        const ring = document.querySelector('[data-testid="context-ring-gauge"]');
        return {
          allocText,
          subText,
          msgRowPctText,
          freeRowText,
          hasBufferSeg: Boolean(bufferSeg),
          ringAllocPct: ring?.getAttribute("data-allocated-percent") ?? "",
          ringLabel: ring?.getAttribute("aria-label") ?? ""
        };
      });
      if (
        !contextConsistency.allocText.includes("已分配") ||
        !contextConsistency.subText.includes("已用") ||
        !contextConsistency.subText.includes("预留") ||
        contextConsistency.msgRowPctText === "0%" ||
        !contextConsistency.hasBufferSeg ||
        !contextConsistency.ringLabel.includes(`已分配 ${contextConsistency.ringAllocPct}%`)
      ) {
        throw new Error(`上下文监控口径或环形图不一致: ${JSON.stringify(contextConsistency)}`);
      }

      await page.locator('button[aria-label="添加上下文"]').click();
      await page.waitForTimeout(250);
      const screenshot = await snap(page, "04-chat-streaming-composer.png");
      await page.locator('button[aria-label="添加上下文"]').click();
      const telemetry = await collectDomTelemetry(page);
      return { screenshot, telemetry, composerAndMarkdown };
    });

    // 4b. 浮层 Esc / 外部点击收起、Side Chat Esc 关闭、Ctrl+U 默认行为拦截
    await runScenario(scenarios, "04b-overlay-dismissal", async () => {
      const addBtn = page.locator('button[aria-label="添加上下文"]');
      const plusMenu = page.locator('[data-testid="composer-plus-menu"]');
      await addBtn.click();
      await plusMenu.waitFor({ state: "visible", timeout: 3_000 });
      if ((await plusMenu.getByText("添加文件夹").count()) !== 0) {
        throw new Error("Web 云端模式 + 菜单不应显示「添加文件夹」");
      }
      await page.locator('textarea[placeholder="输入 / 查看快捷命令"]').press("Escape");
      await plusMenu.waitFor({ state: "hidden", timeout: 3_000 });

      await addBtn.click();
      await plusMenu.waitFor({ state: "visible", timeout: 3_000 });
      await page.mouse.click(700, 20);
      await plusMenu.waitFor({ state: "hidden", timeout: 3_000 });

      await page.locator('button[title="打开侧边对话 (Ctrl+;)"]').click();
      await page.locator('aside[aria-label="侧边对话抽屉"]').waitFor({ state: "visible", timeout: 5_000 });
      await page.keyboard.press("Escape");
      await page.locator('aside[aria-label="侧边对话抽屉"]').waitFor({ state: "hidden", timeout: 3_000 });

      // dispatchEvent 返回 false 表示事件已被 preventDefault
      const ctrlUPrevented = await page.evaluate(
        () => !window.dispatchEvent(new KeyboardEvent("keydown", { key: "u", ctrlKey: true, cancelable: true }))
      );
      if (!ctrlUPrevented) throw new Error("Ctrl+U 未被拦截，浏览器默认行为仍会触发");
      const screenshot = await snap(page, "04b-overlay-dismissal.png");
      return { screenshot };
    });

    // 4c. 模态弹窗 aria-modal、初始焦点、Tab >= 30 次焦点圈定与关闭归还（Issue #25）
    await runScenario(scenarios, "04c-modal-focus-trap", async () => {
      const routinesBtn = page.locator('aside[aria-label="左侧导航栏"] button:has-text("例行任务")');
      await routinesBtn.focus();
      await routinesBtn.click();

      const dialog = page.locator('div[role="dialog"][aria-label="后台例行任务与自动化"]');
      await dialog.waitFor({ state: "visible", timeout: 5_000 });

      const openCheck = await page.evaluate(() => {
        const dlg = document.querySelector('div[role="dialog"][aria-label="后台例行任务与自动化"]');
        const root = document.getElementById("root");
        const active = document.activeElement;
        return {
          ariaModal: dlg?.getAttribute("aria-modal") ?? null,
          initialFocusInsideDialog: Boolean(dlg && active && dlg.contains(active) && active !== dlg),
          initialFocusLabel:
            active?.getAttribute("aria-label") || active?.getAttribute("placeholder") || active?.textContent?.trim() || "",
          rootInert: Boolean(root?.hasAttribute("inert")),
          rootAriaHidden: root?.getAttribute("aria-hidden") ?? null
        };
      });

      if (openCheck.ariaModal !== "true") {
        throw new Error(`Routines 弹窗缺少 aria-modal="true": ${JSON.stringify(openCheck)}`);
      }
      if (!openCheck.initialFocusInsideDialog) {
        throw new Error(`打开 Routines 弹窗后初始焦点未移入弹窗内: ${JSON.stringify(openCheck)}`);
      }
      if (!openCheck.rootInert || openCheck.rootAriaHidden !== "true") {
        throw new Error(`打开模态弹窗时背景 #root 未启用 inert/aria-hidden 隔离: ${JSON.stringify(openCheck)}`);
      }

      const visitedLabels = [];
      for (let step = 0; step < 35; step += 1) {
        await page.keyboard.press("Tab");
        const stepCheck = await page.evaluate(() => {
          const dlg = document.querySelector('div[role="dialog"][aria-label="后台例行任务与自动化"]');
          const active = document.activeElement;
          return {
            insideDialog: Boolean(dlg && active && dlg.contains(active)),
            label:
              active?.getAttribute("aria-label") ||
              active?.getAttribute("title") ||
              active?.textContent?.trim() ||
              active?.tagName ||
              ""
          };
        });
        if (!stepCheck.insideDialog) {
          throw new Error(`第 ${step + 1} 次按 Tab 后焦点逃逸出弹窗: ${JSON.stringify(stepCheck)}`);
        }
        visitedLabels.push(stepCheck.label);
      }

      for (let step = 0; step < 10; step += 1) {
        await page.keyboard.press("Shift+Tab");
        const inside = await page.evaluate(() => {
          const dlg = document.querySelector('div[role="dialog"][aria-label="后台例行任务与自动化"]');
          return Boolean(dlg && document.activeElement && dlg.contains(document.activeElement));
        });
        if (!inside) {
          throw new Error(`第 ${step + 1} 次按 Shift+Tab 后焦点逃逸出弹窗`);
        }
      }

      const browserPaneCount = await page.locator('section[aria-label="内置浏览器"]').count();
      if (browserPaneCount > 0) {
        throw new Error("模态弹窗打开期间背景 Built-in Browser 面板不应被误激活");
      }

      const screenshot = await snap(page, "04c-modal-focus-trap.png");

      // Esc 关闭并归还焦点给触发按钮
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden", timeout: 3_000 });
      const afterEsc = await page.evaluate(() => {
        const root = document.getElementById("root");
        return {
          rootInert: Boolean(root?.hasAttribute("inert")),
          rootAriaHidden: root?.getAttribute("aria-hidden") ?? null,
          activeText: document.activeElement?.textContent?.trim() || ""
        };
      });
      if (afterEsc.rootInert || afterEsc.rootAriaHidden !== null || !afterEsc.activeText.includes("例行任务")) {
        throw new Error(`Esc 关闭弹窗后背景未恢复或焦点未归还触发按钮: ${JSON.stringify(afterEsc)}`);
      }

      // 遮罩点击关闭与 Customize / Settings 弹窗初始焦点抽检
      await routinesBtn.click();
      await dialog.waitFor({ state: "visible", timeout: 3_000 });
      const dlgBox = await dialog.boundingBox();
      if (!dlgBox) throw new Error("无法获取 Routines 弹窗边界框");
      await page.mouse.click(Math.max(10, dlgBox.x - 24), dlgBox.y + 24);
      await dialog.waitFor({ state: "hidden", timeout: 3_000 });

      for (const [btnSelector, dlgLabel] of [
        ['aside[aria-label="左侧导航栏"] button:has-text("自定义")', "自定义指令、Skills 与记忆"],
        ['aside[aria-label="左侧导航栏"] button[title="设置"]', "设置"]
      ]) {
        await page.locator(btnSelector).click();
        const modal = page.locator(`div[role="dialog"][aria-label="${dlgLabel}"]`);
        await modal.waitFor({ state: "visible", timeout: 3_000 });
        const check = await page.evaluate((label) => {
          const dlg = document.querySelector(`div[role="dialog"][aria-label="${label}"]`);
          const active = document.activeElement;
          return {
            ariaModal: dlg?.getAttribute("aria-modal") ?? null,
            inside: Boolean(dlg && active && dlg.contains(active) && active !== dlg)
          };
        }, dlgLabel);
        if (check.ariaModal !== "true" || !check.inside) {
          throw new Error(`${dlgLabel} 弹窗 aria-modal 或初始焦点校验失败: ${JSON.stringify(check)}`);
        }
        await page.keyboard.press("Escape");
        await modal.waitFor({ state: "hidden", timeout: 3_000 });
      }

      return { screenshot, visitedCount: new Set(visitedLabels).size };
    });

    // 4d. 大文件(>=256KB) Base64 上传与目录挂载条键盘流/错误保留（Issue #60）
    await runScenario(scenarios, "04d-composer-upload-and-mount", async () => {
      const restoreDesktopWorkspace = async () => {
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await page.waitForTimeout(250);
        const leftSidebar = page.locator('aside[aria-label="左侧导航栏"]');
        if (!(await leftSidebar.isVisible().catch(() => false))) {
          const expandLeft = page.locator('button[aria-label="展开左侧导航栏"]');
          if (await expandLeft.isVisible().catch(() => false)) {
            await expandLeft.click().catch(() => {});
            await leftSidebar.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
          }
        }
        const rightInspector = page.locator('aside[aria-label="右侧检查器"]');
        if (!(await rightInspector.isVisible().catch(() => false))) {
          const expandRight = page.locator('button[aria-label="展开右侧检查器"]');
          if (await expandRight.isVisible().catch(() => false)) {
            await expandRight.click().catch(() => {});
            await rightInspector.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
          }
        }
        const lightSwitch = page.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click().catch(() => {});
          await page
            .waitForFunction(() => !document.documentElement.classList.contains("dark"), undefined, {
              timeout: 3_000
            })
            .catch(() => {});
        }
      };

      try {
        // 1) 上传 >=256KB 的二进制 PNG 文件，验证不发生调用栈溢出且成功生成附件胶囊
        const largeBytes = Buffer.alloc(280 * 1024);
        for (let i = 0; i < largeBytes.length; i += 1) {
          largeBytes[i] = (i * 31 + 17) & 0xff;
        }
        const fileInput = page.locator('input[aria-label="上传文件或图片"]');
        const [uploadRes] = await Promise.all([
          page.waitForResponse(
            (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
            { timeout: 15_000 }
          ),
          fileInput.setInputFiles({
            name: "large-screenshot-280kb.png",
            mimeType: "image/png",
            buffer: largeBytes
          })
        ]);
        if (uploadRes.status() !== 200) {
          throw new Error(`大文件上传返回非 200 状态码: HTTP ${uploadRes.status()}`);
        }
        const attachBar = page.locator('[data-testid="composer-attachments-bar"]');
        await attachBar.getByText("large-screenshot-280kb.png", { exact: true }).waitFor({
          state: "visible",
          timeout: 8_000
        });

        // 2) Web 云端模式隐藏工作目录选择器、Worktree 开关与 + 菜单「添加文件夹」(#246)
        if ((await page.locator('[data-testid="composer-workspace-btn"]').count()) !== 0) {
          throw new Error("Web 云端模式不应显示 composer-workspace-btn 目录选择器");
        }
        if ((await page.locator('[data-testid="composer-worktree-toggle"]').count()) !== 0) {
          throw new Error("Web 云端模式不应显示 composer-worktree-toggle");
        }
        await page.locator('button[aria-label="添加上下文"]').click();
        const plusMenu246 = page.locator('[data-testid="composer-plus-menu"]');
        await plusMenu246.waitFor({ state: "visible", timeout: 3_000 });
        if ((await plusMenu246.getByRole("menuitem", { name: "添加文件夹", exact: true }).count()) !== 0) {
          throw new Error("Web 云端模式 + 菜单不应显示「添加文件夹」");
        }
        await page.keyboard.press("Escape");
        await plusMenu246.waitFor({ state: "hidden", timeout: 3_000 });

        // 3) 云端直调 workspace.mount RPC 应明确拒绝
        const cloudMountRes = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "cloud-mount-reject-246",
            method: "workspace.mount",
            params: { rootPath: "/tmp" }
          })
        });
        const cloudMountJson = await cloudMountRes.json();
        if (
          cloudMountJson?.error?.code !== -32602 ||
          !String(cloudMountJson?.error?.message ?? "").includes("云端会话不支持切换工作目录")
        ) {
          throw new Error(`Web 云端 workspace.mount 应返回 -32602 拒绝，实际: ${JSON.stringify(cloudMountJson)}`);
        }

        const lightTelemetry = await collectDomTelemetry(page);
        if (lightTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(
            `Composer 上传附件态存在无标签按钮: ${JSON.stringify(lightTelemetry.unlabeledVisibleButtonsSample)}`
          );
        }
        const screenshot = await snap(page, "04d-composer-upload-mount-error.png");

        // 4) 切深色主题与 1024x768 紧凑视口检视布局，再完整恢复浅色 1440x900 与左右侧栏
        await page.locator('button[title="切换到深色主题"]').click();
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.waitForTimeout(250);
        const darkCompactTelemetry = await collectDomTelemetry(page);
        if (
          !darkCompactTelemetry.darkTheme ||
          darkCompactTelemetry.horizontalOverflowPx > 0 ||
          darkCompactTelemetry.unlabeledVisibleButtonsCount > 0
        ) {
          throw new Error(
            `深色 1024px 附件上传态布局或无障碍异常: ${JSON.stringify(darkCompactTelemetry)}`
          );
        }
        const darkScreenshot = await snap(page, "04e-composer-upload-mount-dark.png");
        await restoreDesktopWorkspace();

        // 清理待发附件避免影响后续对话回合场景，并校验移除按钮可访问名称与 title
        const removeBtn = attachBar.locator('button[aria-label="移除附件 large-screenshot-280kb.png"]');
        if (await removeBtn.isVisible().catch(() => false)) {
          const removeBtnTitle = await removeBtn.getAttribute("title");
          if (removeBtnTitle !== "移除附件 large-screenshot-280kb.png") {
            throw new Error(`附件移除按钮 title 异常: ${removeBtnTitle}`);
          }
          await removeBtn.click();
        }
        await attachBar.waitFor({ state: "hidden", timeout: 3_000 });

        return { screenshot, darkScreenshot, telemetry: lightTelemetry, darkCompactTelemetry };
      } finally {
        await restoreDesktopWorkspace();
      }
    });

    // 4f. 上下文自动/手动压缩闭环（Settings 阈值联动、/compact 聚焦压缩、RightInspector 立即压缩与续聊 #95）
    await runScenario(scenarios, "04f-context-compaction-loop", async () => {
      const rpcCall = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        return res.json();
      };

      const sidebar = page.locator('aside[aria-label="左侧导航栏"]');
      const beforeSessionIds = await page.evaluate(() =>
        Array.from(document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]')).map((el) =>
          el.getAttribute("data-session-id")
        )
      );
      let tempSessionId = "";

      try {
        const ctxToggle = page.getByTestId("inspector-context-toggle");
        if ((await ctxToggle.getAttribute("aria-expanded")) !== "true") {
          await ctxToggle.click();
        }
        await sidebar.getByRole("button", { name: "新建对话", exact: true }).click();
        await page.waitForFunction(
          (prevIds) => {
            const cur = Array.from(
              document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]')
            ).map((el) => el.getAttribute("data-session-id"));
            const btn = document.querySelector('[data-testid="compact-context-btn"]');
            return (
              cur.length === prevIds.length &&
              document.querySelectorAll('[data-message-role="user"]').length === 0 &&
              btn instanceof HTMLButtonElement &&
              btn.disabled
            );
          },
          beforeSessionIds,
          { timeout: 10_000 }
        );

        const thresholdLink = page.getByTestId("context-threshold-link");
        const compactBtn = page.getByTestId("compact-context-btn");
        await thresholdLink.waitFor({ state: "visible", timeout: 8_000 });
        if (!(await thresholdLink.textContent())?.includes("82%")) {
          throw new Error(`初始压缩阈值文本异常: ${await thresholdLink.textContent()}`);
        }
        if (!(await compactBtn.isDisabled())) {
          throw new Error("空历史会话时 立即压缩 按钮应处于禁用状态");
        }

        // 1) 从 RightInspector 快捷入口打开 Settings -> Context Compaction 并修改阈值/缓冲区
        await thresholdLink.click();
        const compactionSection = page.getByTestId("settings-compaction-section");
        await compactionSection.waitFor({ state: "visible", timeout: 5_000 });

        const thresholdInput = page.locator('input[aria-label="自动压缩阈值数值（%）"]');
        const bufferInput = page.locator('input[aria-label="自动压缩预留缓冲数值（%）"]');
        await thresholdInput.fill("68");
        await thresholdInput.blur();
        await bufferInput.fill("20");
        await bufferInput.blur();
        await page.getByTestId("save-compaction-settings-btn").click();
        await page.getByTestId("compaction-settings-feedback").waitFor({ state: "visible", timeout: 5_000 });
        const feedbackText = (await page.getByTestId("compaction-settings-feedback").textContent()) || "";
        if (!feedbackText.includes("68%") || !feedbackText.includes("20%")) {
          throw new Error(`Settings 保存压缩策略反馈文本异常: ${feedbackText}`);
        }
        const settingsScreenshot = await snap(page, "04f-settings-compaction-policy.png");
        await closeAnyModal(page);
        await page
          .locator('div[role="dialog"][aria-label="设置"]')
          .waitFor({ state: "hidden", timeout: 3_000 });

        // 验证 RightInspector 与后端预览快照阈值立即同步
        await page.waitForFunction(
          () => {
            const link = document.querySelector('[data-testid="context-threshold-link"]')?.textContent || "";
            const sub = document.querySelector('[data-testid="context-sub-summary"]')?.textContent || "";
            return link.includes("68%") && sub.includes("(20%)");
          },
          undefined,
          { timeout: 6_000 }
        );
        const previewAfterSettings = await rpcCall("workspace.contextPreview", {}, "compact-e2e-preview-settings");
        if (previewAfterSettings?.result?.autocompactThresholdRatio !== 0.68) {
          throw new Error(
            `修改设置后后端 workspace.contextPreview 阈值未同步: ${JSON.stringify(previewAfterSettings?.result)}`
          );
        }

        // 2) 发送一轮高负载历史对话，此时才落库创建会话，并确保压缩前后 Tokens 明显下降
        const heavyPayload = `Compaction E2E Baseline: ${"ArchitectureBoundaryRule ".repeat(90)}`;
        await sendPrompt(page, heavyPayload);
        await page.locator("text=Deterministic Mock Agent").first().waitFor({ state: "visible", timeout: 15_000 });
        await page.waitForFunction(
          (prevIds) => {
            const cur = Array.from(
              document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]')
            ).map((el) => el.getAttribute("data-session-id"));
            const btn = document.querySelector('[data-testid="compact-context-btn"]');
            return (
              cur.some((id) => id && !prevIds.includes(id)) &&
              btn instanceof HTMLButtonElement &&
              !btn.disabled
            );
          },
          beforeSessionIds,
          { timeout: 8_000 }
        );
        tempSessionId = await page.evaluate((prevIds) => {
          const cur = Array.from(
            document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]')
          ).map((el) => el.getAttribute("data-session-id"));
          return cur.find((id) => id && !prevIds.includes(id)) || "";
        }, beforeSessionIds);
        if (!tempSessionId) {
          throw new Error("发送首条消息后未生成用于上下文压缩验证的隔离会话");
        }

        const beforeDetail = await rpcCall("session.get", { sessionId: tempSessionId }, "compact-e2e-before");
        const beforeUsed = Number(beforeDetail?.result?.context?.usedTokens ?? 0);
        const beforeMsgTokens = Number(
          beforeDetail?.result?.context?.categories?.find((c) => c.key === "messages")?.tokens ?? 0
        );

        // 3) 验证 Composer 输入 / 弹出 /compact 命令提示并执行 /compact <focus>
        const composerInput = page.getByTestId("composer-input");
        await composerInput.click();
        await composerInput.fill("/");
        await page.locator('button:has-text("/compact")').first().waitFor({ state: "visible", timeout: 3_000 });
        await composerInput.fill("/compact Preserve ArchitectureBoundaryRule");
        await composerInput.press("Enter");

        const banner = page.getByTestId("chat-compaction-banner");
        const receipt = page.getByTestId("right-inspector-compaction-receipt");
        await banner.waitFor({ state: "visible", timeout: 12_000 });
        await receipt.waitFor({ state: "visible", timeout: 8_000 });
        const bannerText = (await banner.textContent()) || "";
        const receiptText = (await receipt.textContent()) || "";
        if (!bannerText.includes("上下文已手动压缩") || !bannerText.includes("Preserve ArchitectureBoundaryRule")) {
          throw new Error(`聊天压缩横幅内容异常: ${bannerText}`);
        }
        if (!receiptText.includes("最近压缩 (手动)")) {
          throw new Error(`RightInspector 压缩回执内容异常: ${receiptText}`);
        }

        const afterDetail = await rpcCall("session.get", { sessionId: tempSessionId }, "compact-e2e-after");
        const afterUsed = Number(afterDetail?.result?.context?.usedTokens ?? 0);
        const afterMsgTokens = Number(
          afterDetail?.result?.context?.categories?.find((c) => c.key === "messages")?.tokens ?? 0
        );
        if (!(afterMsgTokens < beforeMsgTokens && afterUsed < beforeUsed)) {
          throw new Error(
            `压缩后 Context Monitor 用量未明显下降: beforeUsed=${beforeUsed}, afterUsed=${afterUsed}, beforeMsg=${beforeMsgTokens}, afterMsg=${afterMsgTokens}`
          );
        }

        // 4) 验证压缩后继续发送新消息可正常完成多轮对话，并再次通过「立即压缩」按钮验证按钮可用性
        await sendPrompt(page, "Post-compaction continuation check");
        await page.waitForFunction(
          () => document.querySelectorAll('[data-message-role="assistant"]').length >= 2,
          undefined,
          { timeout: 15_000 }
        );
        await page.locator('[data-message-role="assistant"]').nth(1).locator("text=Deterministic Mock Agent").waitFor({
          state: "visible",
          timeout: 15_000
        });
        await page.waitForFunction(
          () => {
            const btn = document.querySelector('[data-testid="compact-context-btn"]');
            return btn instanceof HTMLButtonElement && !btn.disabled;
          },
          undefined,
          { timeout: 8_000 }
        );

        const [compactRpcRes] = await Promise.all([
          page.waitForResponse(
            (res) =>
              res.url().endsWith("/rpc") &&
              Boolean(res.request().postData()?.includes('"session.compact"')),
            { timeout: 15_000 }
          ),
          compactBtn.click()
        ]);
        if (!compactRpcRes.ok()) {
          throw new Error(`点击 立即压缩 按钮 RPC 响应异常: HTTP ${compactRpcRes.status()}`);
        }
        await page.waitForFunction(
          () => {
            const btn = document.querySelector('[data-testid="compact-context-btn"]');
            const rec = document.querySelector('[data-testid="right-inspector-compaction-receipt"]');
            return (
              btn instanceof HTMLButtonElement &&
              !btn.disabled &&
              Boolean(rec?.textContent?.includes("最近压缩 (手动)"))
            );
          },
          undefined,
          { timeout: 12_000 }
        );

        const telemetry = await collectDomTelemetry(page);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`上下文压缩后主界面出现横向溢出或无标签按钮: ${JSON.stringify(telemetry)}`);
        }
        const toastCheck = await assertToastSafeArea(page, "04g-context-compaction-after");
        const screenshot = await snap(page, "04g-context-compaction-after.png");
        return {
          screenshot,
          settingsScreenshot,
          beforeUsed,
          afterUsed,
          beforeMsgTokens,
          afterMsgTokens,
          telemetry,
          toastCheck
        };
      } finally {
        await closeAnyModal(page).catch(() => {});
        await rpcCall(
          "settings.update",
          { autocompactThresholdRatio: 0.82, autocompactBufferRatio: 0.15 },
          "compact-e2e-restore"
        ).catch(() => {});
        if (tempSessionId) {
          await rpcCall("session.delete", { sessionId: tempSessionId }, "compact-e2e-delete").catch(() => {});
        }
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
        await page.locator('aside[aria-label="左侧导航栏"] [data-session-id]').first().waitFor({
          state: "visible",
          timeout: 10_000
        }).catch(() => {});
        await page.locator('aside[aria-label="右侧检查器"]').waitFor({
          state: "visible",
          timeout: 10_000
        }).catch(() => {});
      }
    });

    // 4h. 会话全文搜索闭环（Ctrl+K 防抖检索 SQLite 消息/产物、范围过滤、高亮、双主题与直达定位 #99）
    await runScenario(scenarios, "04h-session-fulltext-search", async () => {
      const rpcCall = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        return res.json();
      };

      let sessSearchA = "";
      let sessSearchB = "";
      const restoreLightDesktop = async () => {
        await closeAnyModal(page).catch(() => {});
        await page.evaluate(() => {
          document.documentElement.classList.remove("dark");
        }).catch(() => {});
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await page.waitForTimeout(250);
        const leftSidebar = page.locator('aside[aria-label="左侧导航栏"]');
        if (!(await leftSidebar.isVisible().catch(() => false))) {
          const expandLeft = page.locator('button[aria-label="展开左侧导航栏"]');
          if (await expandLeft.isVisible().catch(() => false)) {
            await expandLeft.click().catch(() => {});
            await leftSidebar.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
          }
        }
        const rightInspector = page.locator('aside[aria-label="右侧检查器"]');
        if (!(await rightInspector.isVisible().catch(() => false))) {
          const expandRight = page.locator('button[aria-label="展开右侧检查器"]');
          if (await expandRight.isVisible().catch(() => false)) {
            await expandRight.click().catch(() => {});
            await rightInspector.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
          }
        }
        const lightBtn = page.locator('button[title="切换到浅色主题"]');
        if (await lightBtn.isVisible().catch(() => false)) {
          await lightBtn.click().catch(() => {});
          await page
            .waitForFunction(() => !document.documentElement.classList.contains("dark"), undefined, {
              timeout: 3_000
            })
            .catch(() => {});
        }
      };

      try {
        const createdA = await rpcCall(
          "session.create",
          { title: "全文搜索探针会话 Alpha" },
          "search-e2e-create-a"
        );
        sessSearchA = createdA?.result?.id || "";
        const createdB = await rpcCall(
          "session.create",
          { title: "常规对照会话 Beta" },
          "search-e2e-create-b"
        );
        sessSearchB = createdB?.result?.id || "";
        if (!sessSearchA || !sessSearchB) {
          throw new Error("创建全文搜索 E2E 测试会话失败");
        }

        await rpcCall(
          "session.send",
          { sessionId: sessSearchA, content: "[artifact] 检索探针向量索引 SearchProbeOmega" },
          "search-e2e-send-a"
        );
        await rpcCall(
          "session.send",
          { sessionId: sessSearchB, content: "Regular session without search marker" },
          "search-e2e-send-b"
        );

        const waitIdle = async (sid) => {
          const deadline = Date.now() + 12_000;
          while (Date.now() < deadline) {
            const det = await rpcCall("session.get", { sessionId: sid }, `search-wait-${sid}`);
            if (det?.result?.session?.status === "idle") return;
            await new Promise((r) => setTimeout(r, 80));
          }
          throw new Error(`等待会话 ${sid} 空闲超时`);
        };
        await Promise.all([waitIdle(sessSearchA), waitIdle(sessSearchB)]);

        // 重载并选中对照会话 B，确保随后点击搜索结果能真实切换回会话 A 并定位产物
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 10_000 });
        const rowB = page.locator(`aside[aria-label="左侧导航栏"] [data-session-id="${sessSearchB}"] button`).first();
        await rowB.waitFor({ state: "visible", timeout: 10_000 });
        await rowB.click();
        await page.locator("text=Regular session without search marker").first().waitFor({ state: "visible", timeout: 8_000 });

        // 通过 Ctrl+K 呼出 SearchModal
        await page.keyboard.press("Control+k");
        const dialog = page.locator('div[role="dialog"][aria-label="搜索对话"]');
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        const input = dialog.locator('[data-testid="search-modal-input"]');
        await input.fill("SearchProbeOmega");

        const resultCardA = dialog.locator(`[data-testid="search-result-${sessSearchA}"]`);
        await resultCardA.locator("mark", { hasText: "SearchProbeOmega" }).first().waitFor({ state: "visible", timeout: 8_000 });
        const markText = await resultCardA.locator("mark").first().textContent();
        if (markText !== "SearchProbeOmega") {
          throw new Error(`SearchModal 未正确高亮命中片段: mark=${markText}`);
        }
        const modalLightTelemetry = await collectDomTelemetry(page);
        if (modalLightTelemetry.horizontalOverflowPx > 0 || modalLightTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`SearchModal 浅色 1440px 遥测异常: ${JSON.stringify(modalLightTelemetry)}`);
        }
        const screenshot = await snap(page, "04h-session-fulltext-search-light.png");

        // 切换 Artifacts 范围过滤 + 中文检索
        await dialog.locator('[data-search-scope="artifacts"]').click();
        await input.fill("向量索引");
        await resultCardA.locator("mark", { hasText: "向量索引" }).first().waitFor({ state: "visible", timeout: 8_000 });
        const zhMark = await resultCardA.locator("mark", { hasText: "向量索引" }).first().textContent();
        if (zhMark !== "向量索引") {
          throw new Error(`SearchModal 中文全文检索高亮异常: mark=${zhMark}`);
        }

        // 在完整三栏 1440x900 浅色工作台下点击命中结果直达目标会话 A、打开匹配 Artifact 并高亮定位宿主消息
        await resultCardA.locator("button").first().click();
        await dialog.waitFor({ state: "hidden", timeout: 5_000 });
        await page.locator('[data-testid="artifact-header-title"]').waitFor({ state: "visible", timeout: 8_000 });
        const artTitle = (await page.locator('[data-testid="artifact-header-title"]').textContent()) || "";
        if (!artTitle.includes("Architecture Summary")) {
          throw new Error(`点击搜索产物命中后未打开目标 Artifact: ${artTitle}`);
        }
        await page.locator('[data-search-highlighted="true"]').waitFor({ state: "visible", timeout: 5_000 });
        const telemetry = await collectDomTelemetry(page);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0 || !telemetry.composerUnobstructed) {
          throw new Error(`搜索跳转定位后工作台遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const locateScreenshot = await snap(page, "04j-session-search-locate.png");

        // 重新呼出 SearchModal，在深色主题 1024x768 紧凑视口下复核弹窗响应式排版与对比度
        await page.keyboard.press("Control+k");
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.locator('[data-search-scope="artifacts"]').click();
        if ((await input.inputValue()) !== "向量索引") {
          await input.fill("向量索引");
        }
        await resultCardA.locator("mark", { hasText: "向量索引" }).first().waitFor({ state: "visible", timeout: 8_000 });

        await page.evaluate(() => {
          document.documentElement.classList.add("dark");
        });
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.waitForTimeout(200);
        const modalDarkCompactTelemetry = await collectDomTelemetry(page);
        if (modalDarkCompactTelemetry.horizontalOverflowPx > 0 || modalDarkCompactTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`SearchModal 深色 1024px 遥测异常: ${JSON.stringify(modalDarkCompactTelemetry)}`);
        }
        const darkScreenshot = await snap(page, "04i-session-fulltext-search-dark-1024.png");
        await restoreLightDesktop();

        return {
          screenshot,
          darkScreenshot,
          locateScreenshot,
          telemetry,
          modalLightTelemetry,
          modalDarkCompactTelemetry
        };
      } finally {
        await restoreLightDesktop();
        for (const sid of [sessSearchA, sessSearchB]) {
          if (sid) {
            await rpcCall("session.delete", { sessionId: sid }, `search-e2e-del-${sid}`).catch(() => {});
          }
        }
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
        await page.locator('aside[aria-label="左侧导航栏"] [data-session-id]').first().waitFor({
          state: "visible",
          timeout: 10_000
        }).catch(() => {});
        await page.locator('aside[aria-label="右侧检查器"]').waitFor({
          state: "visible",
          timeout: 10_000
        }).catch(() => {});
        if (
          !(await page.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false)) ||
          !(await page.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))
        ) {
          await restoreLightDesktop();
        }
      }
    });

    // 4k. 消息编辑重发、重新生成、会话分叉与检查点回合回退闭环 (#101)
    await runScenario(scenarios, "04k-message-edit-fork-rewind", async () => {
      const rpcCall = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        return res.json();
      };

      const waitIdle = async (sid) => {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const det = await rpcCall("session.get", { sessionId: sid }, `cp-wait-${sid}`);
          if (det?.result?.session?.status === "idle") return det.result;
          await new Promise((r) => setTimeout(r, 80));
        }
        throw new Error(`等待会话 ${sid} 空闲超时`);
      };

      const restoreLightDesktop = async () => {
        await closeAnyModal(page).catch(() => {});
        await page.evaluate(() => {
          document.documentElement.classList.remove("dark");
        }).catch(() => {});
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await page.waitForTimeout(250);
        const leftSidebar = page.locator('aside[aria-label="左侧导航栏"]');
        if (!(await leftSidebar.isVisible().catch(() => false))) {
          const expandLeft = page.locator('button[aria-label="展开左侧导航栏"]');
          if (await expandLeft.isVisible().catch(() => false)) {
            await expandLeft.click().catch(() => {});
            await leftSidebar.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
          }
        }
        const rightInspector = page.locator('aside[aria-label="右侧检查器"]');
        if (!(await rightInspector.isVisible().catch(() => false))) {
          const expandRight = page.locator('button[aria-label="展开右侧检查器"]');
          if (await expandRight.isVisible().catch(() => false)) {
            await expandRight.click().catch(() => {});
            await rightInspector.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
          }
        }
        const lightBtn = page.locator('button[title="切换到浅色主题"]');
        if (await lightBtn.isVisible().catch(() => false)) {
          await lightBtn.click().catch(() => {});
          await page
            .waitForFunction(() => !document.documentElement.classList.contains("dark"), undefined, {
              timeout: 3_000
            })
            .catch(() => {});
        }
      };

      let primarySessionId = "";
      const createdSessionIds = new Set();

      try {
        const created = await rpcCall(
          "session.create",
          { title: "Checkpoint Rewind E2E Primary" },
          "cp-e2e-create"
        );
        primarySessionId = created?.result?.id || "";
        if (!primarySessionId) {
          throw new Error("创建检查点回退 E2E 会话失败");
        }
        createdSessionIds.add(primarySessionId);

        // 第 1 回合与第 2 回合（第 2 回合写入工作区文件 /rewind-probe-101.txt）
        await rpcCall(
          "session.send",
          { sessionId: primarySessionId, content: "Turn one checkpoint probe alpha" },
          "cp-e2e-send-1"
        );
        await waitIdle(primarySessionId);

        await rpcCall(
          "session.send",
          { sessionId: primarySessionId, content: "[write:/rewind-probe-101.txt] turn two probe" },
          "cp-e2e-send-2"
        );
        const detTwo = await waitIdle(primarySessionId);
        if (!Array.isArray(detTwo.checkpoints) || detTwo.checkpoints.length < 2) {
          throw new Error(`期望至少 2 个回合检查点，实际：${JSON.stringify(detTwo.checkpoints)}`);
        }

        // 重载并打开目标会话，验证两条带检查点的消息及操作按钮布局
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 10_000 });
        const rowPrimary = page
          .locator(`aside[aria-label="左侧导航栏"] [data-session-id="${primarySessionId}"] button`)
          .first();
        await rowPrimary.waitFor({ state: "visible", timeout: 10_000 });
        await rowPrimary.click();

        await page
          .locator('[data-message-role="user"]', { hasText: "Turn one checkpoint probe alpha" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });
        await page
          .locator('[data-message-role="assistant"][data-checkpoint-id]')
          .nth(1)
          .waitFor({ state: "visible", timeout: 8_000 });

        const lightTelemetry = await collectDomTelemetry(page);
        if (lightTelemetry.horizontalOverflowPx > 0 || lightTelemetry.unlabeledVisibleButtonsCount > 0 || !lightTelemetry.composerUnobstructed) {
          throw new Error(`消息操作栏 1440px 浅色遥测异常: ${JSON.stringify(lightTelemetry)}`);
        }
        const actionsLightScreenshot = await snap(page, "04k-message-actions-light.png");

        // 0. 验证消息操作栏默认隐藏、悬停展示、复制按钮居首且助手消息移除重新生成/撤销/cp:/Token用量
        const actionVisibilityCheck = await page.evaluate(() => {
          const userActions = document.querySelector('[data-testid="user-message-actions"]');
          const assistantActions = document.querySelector('[data-testid="assistant-message-actions"]');
          const userOrder = Array.from(userActions?.querySelectorAll("button") ?? []).map((b) =>
            b.getAttribute("data-testid")
          );
          const assistantOrder = Array.from(assistantActions?.querySelectorAll("button") ?? []).map((b) =>
            b.getAttribute("data-testid")
          );
          return {
            userOpacity: userActions ? getComputedStyle(userActions).opacity : null,
            assistantOpacity: assistantActions ? getComputedStyle(assistantActions).opacity : null,
            userOrder,
            assistantOrder,
            regenerateCount: document.querySelectorAll('[data-message-role="assistant"] [data-testid="msg-action-regenerate"]').length,
            assistantRewindCount: document.querySelectorAll('[data-message-role="assistant"] [data-testid="msg-action-rewind"]').length,
            checkpointBadgeCount: document.querySelectorAll('[data-testid="msg-checkpoint-badge"]').length,
            tokenUsageCount: document.querySelectorAll('[data-testid="message-token-usage"]').length
          };
        });
        if (
          actionVisibilityCheck.userOpacity !== "0" ||
          actionVisibilityCheck.assistantOpacity !== "0" ||
          actionVisibilityCheck.userOrder[0] !== "msg-action-copy" ||
          actionVisibilityCheck.assistantOrder[0] !== "msg-action-copy" ||
          actionVisibilityCheck.regenerateCount !== 0 ||
          actionVisibilityCheck.assistantRewindCount !== 0 ||
          actionVisibilityCheck.checkpointBadgeCount !== 0 ||
          actionVisibilityCheck.tokenUsageCount !== 0
        ) {
          throw new Error(`消息操作栏默认状态或按钮精简校验异常: ${JSON.stringify(actionVisibilityCheck)}`);
        }

        // 1. 悬停第 1 条用户消息显示操作栏，点击编辑重发并勾选「回退对话并还原该回合文件变更」
        const firstUserRowInitial = page
          .locator('[data-message-role="user"]', { hasText: "Turn one checkpoint probe alpha" })
          .first();
        const firstUserMsgId = await firstUserRowInitial.getAttribute("data-user-message-id");
        if (!firstUserMsgId) {
          throw new Error("未找到第一条用户消息的 data-user-message-id");
        }
        const firstUserRow = page.locator(`[data-user-message-id="${firstUserMsgId}"]`).first();
        await firstUserRow.hover();
        await page.waitForFunction(
          (uid) => {
            const bar = document.querySelector(`[data-user-message-id="${uid}"] [data-testid="user-message-actions"]`);
            return Boolean(bar && getComputedStyle(bar).opacity === "1");
          },
          firstUserMsgId,
          { timeout: 3_000 }
        );
        await firstUserRow.locator('[data-testid="msg-action-edit"]').click();
        const editInput = firstUserRow.locator('[data-testid="user-message-edit-input"]');
        await editInput.waitFor({ state: "visible", timeout: 5_000 });
        await editInput.fill("Turn one edited prompt omega");
        await firstUserRow.locator('[data-testid="user-message-edit-submit"]').click();

        const dialog = page.locator('[data-testid="message-action-dialog"]');
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.locator('[data-testid="rewind-nonfile-warning"]').waitFor({ state: "visible", timeout: 3_000 });
        const dialogText = (await dialog.textContent()) || "";
        if (
          !dialogText.includes("仅回退对话") ||
          !dialogText.includes("回退对话并还原该回合文件变更") ||
          !dialogText.includes("rewind-probe-101.txt")
        ) {
          throw new Error(`回退确认弹窗缺少选项或受影响文件提示: ${dialogText}`);
        }
        const dialogTelemetry = await collectDomTelemetry(page);
        if (dialogTelemetry.horizontalOverflowPx > 0 || dialogTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`回退确认弹窗遥测异常: ${JSON.stringify(dialogTelemetry)}`);
        }
        const dialogScreenshot = await snap(page, "04k-rewind-dialog-light.png");

        await dialog.locator('[data-testid="rewind-mode-restore-files"]').click();
        await dialog.locator('[data-testid="message-action-confirm-btn"]').click();
        await dialog.waitFor({ state: "hidden", timeout: 8_000 });

        await waitIdle(primarySessionId);
        await page
          .locator('[data-message-role="user"]', { hasText: "Turn one edited prompt omega" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });
        await page.waitForFunction(
          () =>
            !Array.from(document.querySelectorAll('[data-message-role="user"]')).some((el) =>
              (el.textContent || "").includes("turn two probe")
            ),
          undefined,
          { timeout: 8_000 }
        );
        const probeAfterEdit = await rpcCall(
          "workspace.readFile",
          { path: "/rewind-probe-101.txt" },
          "cp-e2e-check-del-1"
        );
        if (!probeAfterEdit?.error) {
          throw new Error("勾选还原文件后新建文件 /rewind-probe-101.txt 仍存在");
        }

        // 2. 通过右键菜单重新生成助手回复并校验生成新 checkpointId
        const lastAssistantBeforeRegen = page
          .locator('[data-message-role="assistant"][data-checkpoint-id]')
          .last();
        await lastAssistantBeforeRegen.waitFor({ state: "visible", timeout: 8_000 });
        const cpBeforeRegen = await lastAssistantBeforeRegen.getAttribute("data-checkpoint-id");
        await lastAssistantBeforeRegen.click({ button: "right" });
        await page.locator('[role="menuitem"]', { hasText: "重新生成回复" }).click();
        await waitIdle(primarySessionId);
        await page.waitForFunction(
          (prevId) => {
            const nodes = Array.from(
              document.querySelectorAll('[data-message-role="assistant"][data-checkpoint-id]')
            );
            const last = nodes[nodes.length - 1];
            const nextId = last?.getAttribute("data-checkpoint-id");
            return Boolean(nextId && nextId !== prevId);
          },
          cpBeforeRegen,
          { timeout: 8_000 }
        );
        const lastAssistantAfterRegen = page.locator('[data-message-role="assistant"]').last();
        await lastAssistantAfterRegen.hover();

        // 3. Web 云端模式下隐藏「从此分叉」并拦截 session.fork RPC (#246)
        if ((await page.locator('[data-testid="msg-action-fork"]').count()) !== 0) {
          throw new Error("Web 云端模式不应渲染「从此分叉」按钮 (#246)");
        }
        const forkAfterRegenCp = await page
          .locator('[data-message-role="assistant"][data-checkpoint-id]')
          .last()
          .getAttribute("data-checkpoint-id");
        const cloudForkReject = await rpcCall(
          "session.fork",
          {
            sessionId: primarySessionId,
            ...(forkAfterRegenCp ? { checkpointId: forkAfterRegenCp } : {})
          },
          "cp-e2e-cloud-fork-reject"
        );
        if (
          cloudForkReject?.error?.code !== -32602 ||
          !String(cloudForkReject?.error?.message ?? "").includes("暂不支持从此分叉")
        ) {
          throw new Error(`Web 云端 session.fork 应被 -32602 拒绝，实际: ${JSON.stringify(cloudForkReject)}`);
        }

        // 4. 再次执行第 2 回合写入 /rewind-probe-2.txt，并悬停第 2 条用户消息点击「回退到此处前」+ 还原文件撤回并验证刷新不乱
        await rpcCall(
          "session.send",
          { sessionId: primarySessionId, content: "[write:/rewind-probe-2.txt] turn two second run" },
          "cp-e2e-send-2b"
        );
        await waitIdle(primarySessionId);
        const secondUserTurnRow = page
          .locator('[data-message-role="user"]', { hasText: "turn two second run" })
          .first();
        await secondUserTurnRow.waitFor({ state: "visible", timeout: 8_000 });
        await page
          .locator('[data-pill-kind="diff"]', { hasText: "rewind-probe-2.txt" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });
        await page
          .locator('[data-message-role="assistant"][data-checkpoint-id]')
          .nth(1)
          .waitFor({ state: "visible", timeout: 8_000 });

        await secondUserTurnRow.hover();
        const secondUserRewindBtn = secondUserTurnRow.locator('[data-testid="msg-action-rewind"]:not([disabled])');
        await secondUserRewindBtn.waitFor({ state: "visible", timeout: 5_000 });
        await secondUserRewindBtn.click();

        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.locator('[data-testid="rewind-mode-restore-files"]').click();
        await dialog.locator('[data-testid="message-action-confirm-btn"]').click();
        await dialog.waitFor({ state: "hidden", timeout: 8_000 });

        await waitIdle(primarySessionId);
        await page.waitForFunction(
          () =>
            !Array.from(document.querySelectorAll('[data-message-role="user"]')).some((el) =>
              (el.textContent || "").includes("turn two second run")
            ),
          undefined,
          { timeout: 8_000 }
        );
        const probe2AfterRewind = await rpcCall(
          "workspace.readFile",
          { path: "/rewind-probe-2.txt" },
          "cp-e2e-check-del-2"
        );
        if (!probe2AfterRewind?.error) {
          throw new Error("检查点回退并还原文件后 /rewind-probe-2.txt 仍存在");
        }

        // 刷新页面验证回退后事件日志回放与检查点状态一致性
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 10_000 });
        await rowPrimary.waitFor({ state: "visible", timeout: 10_000 });
        await rowPrimary.click();
        await page
          .locator('[data-message-role="user"]', { hasText: "Turn one edited prompt omega" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });
        if (
          (await page.locator('[data-message-role="user"]', { hasText: "turn two second run" }).count()) !== 0
        ) {
          throw new Error("页面刷新后已被回退的回合重新出现");
        }

        // 5. 深色主题 + 1024x768 紧凑视口巡检
        await page.evaluate(() => {
          document.documentElement.classList.add("dark");
        });
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.waitForTimeout(200);
        const darkCompactTelemetry = await collectDomTelemetry(page);
        if (
          darkCompactTelemetry.horizontalOverflowPx > 0 ||
          darkCompactTelemetry.unlabeledVisibleButtonsCount > 0
        ) {
          throw new Error(`消息操作栏 深色 1024px 遥测异常: ${JSON.stringify(darkCompactTelemetry)}`);
        }
        const actionsDarkScreenshot = await snap(page, "04k-message-actions-dark-1024.png");
        await restoreLightDesktop();

        return {
          actionsLightScreenshot,
          dialogScreenshot,
          actionsDarkScreenshot,
          lightTelemetry,
          dialogTelemetry,
          darkCompactTelemetry
        };
      } finally {
        await restoreLightDesktop();
        for (const sid of createdSessionIds) {
          await rpcCall("session.delete", { sessionId: sid }, `cp-e2e-del-${sid}`).catch(() => {});
        }
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
        await page
          .locator('aside[aria-label="左侧导航栏"] [data-session-id]')
          .first()
          .waitFor({ state: "visible", timeout: 10_000 })
          .catch(() => {});
      }
    });

    // 5. 澄清式卡片中断与点选恢复（含工具胶囊等待态、主输入框保护、后端互斥与刷新回放一致性 #68）
    await runScenario(scenarios, "05-clarify-card", async () => {
      let resumeClarificationCalls = 0;
      let blockedSendCalls = 0;
      let watchBlockedSend = false;
      const onRequest = (req) => {
        if (req.url().endsWith("/rpc") && req.postData()?.includes("session.resumeClarification")) {
          resumeClarificationCalls += 1;
        }
        if (watchBlockedSend && req.url().endsWith("/rpc") && req.postData()?.includes('"session.send"')) {
          blockedSendCalls += 1;
        }
      };
      page.on("request", onRequest);
      try {
        await sendPrompt(page, "[clarify] Generate a project UX audit report");
        await page.locator("text=Clarify task scope").waitFor({ state: "visible", timeout: 15_000 });

        // 5a. 工具胶囊必须处于 awaiting-input，不可误显绿色完成 CheckCircle2
        const clarifyCapsule = page.locator('[data-tool-name="request_clarification"]').last();
        await clarifyCapsule.waitFor({ state: "visible", timeout: 5_000 });
        const capsuleCheck = await clarifyCapsule.evaluate((el) => {
          const icon = el.querySelector("svg");
          const badge = el.querySelector('[data-testid="tool-call-awaiting-badge"]');
          return {
            statusAttr: el.getAttribute("data-tool-status"),
            badgeText: badge?.textContent?.trim() ?? null,
            iconColor: icon ? getComputedStyle(icon).color : ""
          };
        });
        if (
          capsuleCheck.statusAttr !== "awaiting-input" ||
          capsuleCheck.badgeText !== "等待输入" ||
          capsuleCheck.iconColor === "rgb(27, 127, 55)" ||
          capsuleCheck.iconColor === "rgb(126, 231, 135)"
        ) {
          throw new Error(`中断挂起期工具胶囊未呈现等待输入态: ${JSON.stringify(capsuleCheck)}`);
        }

        // 5b. 主输入框展示中断等待提示，输入普通消息时发送按钮禁用且按 Enter 不发出 session.send
        const guardBanner = page.locator('[data-testid="composer-interrupt-guard"]');
        await guardBanner.waitFor({ state: "visible", timeout: 5_000 });
        const composerInput = page.locator('[data-testid="composer-input"]');
        const guardPlaceholder = await composerInput.getAttribute("placeholder");
        if (guardPlaceholder !== "请先处理上方的待确认提示...") {
          throw new Error(`中断挂起期主输入框占位符异常: ${guardPlaceholder}`);
        }
        const sendBtn = page.locator('button[aria-label="发送消息"]');
        watchBlockedSend = true;
        await composerInput.fill("Attempt bypass while awaiting clarification");
        const sendDisabledWhileAwaiting = await sendBtn.isDisabled();
        if (!sendDisabledWhileAwaiting) {
          throw new Error("中断挂起期间输入普通消息时 Send 按钮未被禁用");
        }
        await composerInput.press("Enter");
        await page.waitForTimeout(200);
        watchBlockedSend = false;
        if (blockedSendCalls > 0) {
          throw new Error(`中断挂起期间按 Enter 不应触发 session.send RPC (calls=${blockedSendCalls})`);
        }
        await composerInput.fill("");

        // 5c. 验证后端 session.send 互斥拒绝且不破坏 awaiting_clarification 状态
        const rpcListRes = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: "clarify-mutex-list", method: "session.list", params: {} })
        }).then((r) => r.json());
        const activeSid = rpcListRes.result?.[0]?.id;
        if (!activeSid) throw new Error("澄清中断探测找不到活跃会话");
        const directReject = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "clarify-mutex-send",
            method: "session.send",
            params: { sessionId: activeSid, content: "bypass via direct rpc" }
          })
        }).then((r) => r.json());
        if (!directReject.error || directReject.result) {
          throw new Error(`awaiting_clarification 期间直调 session.send 未被拒绝: ${JSON.stringify(directReject)}`);
        }

        // 5d. 刷新回放后工具胶囊等待态、澄清卡片与主输入框保护必须完全一致
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator("text=Clarify task scope").waitFor({ state: "visible", timeout: 15_000 });
        const replayCapsuleStatus = await page
          .locator('[data-tool-name="request_clarification"]')
          .last()
          .getAttribute("data-tool-status");
        if (replayCapsuleStatus !== "awaiting-input") {
          throw new Error(`刷新回放后工具胶囊状态应为 awaiting-input，实际为: ${replayCapsuleStatus}`);
        }
        await page.locator('[data-testid="composer-interrupt-guard"]').waitFor({ state: "visible", timeout: 5_000 });

        const mdOption = page.locator('button[role="radio"]:has-text("Markdown Report")');
        const jsonOption = page.locator('button[role="radio"]:has-text("Structured JSON")');
        const continueBtn = page.getByRole("button", { name: "继续", exact: true });

        // 未选任何选项且无自定义输入时，必须禁止提交且不得发出 RPC
        const mdCheckedBefore = await mdOption.getAttribute("aria-checked");
        const jsonCheckedBefore = await jsonOption.getAttribute("aria-checked");
        const disabledBefore = await continueBtn.isDisabled();
        if (mdCheckedBefore !== "false" || jsonCheckedBefore !== "false" || !disabledBefore) {
          throw new Error(
            `澄清卡片初始未选态校验异常: md=${mdCheckedBefore}, json=${jsonCheckedBefore}, disabled=${disabledBefore}`
          );
        }
        await continueBtn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(150);
        if (resumeClarificationCalls > 0) {
          throw new Error(`未选中任何选项时不应发送 session.resumeClarification RPC (calls=${resumeClarificationCalls})`);
        }

        // 选择有效选项后高亮选中态并可点击 Continue 恢复
        await mdOption.click();
        await page.waitForTimeout(150);
        const mdCheckedAfter = await mdOption.getAttribute("aria-checked");
        const disabledAfter = await continueBtn.isDisabled();
        if (mdCheckedAfter !== "true" || disabledAfter) {
          throw new Error(
            `选中预设项后澄清卡片状态异常: mdChecked=${mdCheckedAfter}, disabledAfter=${disabledAfter}`
          );
        }
        const telemetry = await collectDomTelemetry(page);
        const screenshot = await snap(page, "05-clarify-card.png");
        await continueBtn.click();
        await page.locator("text=Clarify task scope").waitFor({ state: "hidden", timeout: 15_000 });
        await page
          .locator('[data-tool-name="request_clarification"][data-tool-status="awaiting-input"]')
          .waitFor({ state: "detached", timeout: 15_000 });
        const clarifyBar = page
          .locator('[data-testid="agent-activity-bar"]')
          .filter({ has: page.locator('[data-testid="agent-activity-step-count"]') })
          .last();
        await clarifyBar.waitFor({ state: "visible", timeout: 10_000 });
        await page.waitForFunction(
          () => {
            const bars = Array.from(
              document.querySelectorAll('[data-testid="agent-activity-bar"]')
            ).filter((el) => el.querySelector('[data-testid="agent-activity-step-count"]'));
            const last = bars[bars.length - 1];
            return last?.getAttribute("data-activity-state") === "complete";
          },
          undefined,
          { timeout: 15_000 }
        );
        const clarifyToggle = clarifyBar.locator('[data-testid="agent-activity-toggle"]');
        if ((await clarifyToggle.getAttribute("aria-expanded")) !== "true") {
          await clarifyToggle.click();
        }
        await clarifyBar
          .locator('[data-tool-name="request_clarification"][data-tool-status="complete"]')
          .last()
          .waitFor({ state: "attached", timeout: 5_000 });
        await clarifyToggle.click();
        await page
          .locator('textarea[placeholder="输入 / 查看快捷命令"]')
          .waitFor({ state: "visible", timeout: 10_000 });
        await page.waitForTimeout(300);
        return { screenshot, telemetry, capsuleCheck };
      } finally {
        page.off("request", onRequest);
      }
    });

    // 6. Live To-do 清单 + Artifacts 双栏预览面板
    await runScenario(scenarios, "06-artifact-and-todo", async () => {
      await closeAnyModal(page);
      const composerInput = page.locator('textarea[placeholder="输入 / 查看快捷命令"]');
      await composerInput.click({ timeout: 8_000 });
      await composerInput.fill("[todo] Plan architecture review");
      await composerInput.press("Enter");
      await page.locator('text=实时执行计划').waitFor({ state: "visible", timeout: 15_000 });
      const enterState = await page.evaluate(() => {
        const el = document.querySelector('textarea[placeholder="输入 / 查看快捷命令"]');
        return {
          value: el instanceof HTMLTextAreaElement ? el.value : null,
          focused: el === document.activeElement
        };
      });
      if (enterState.value !== "" || !enterState.focused) {
        throw new Error(`按 Enter 发送后 Composer 未清空或未保持焦点: ${JSON.stringify(enterState)}`);
      }
      await page.waitForTimeout(400);

      await sendPrompt(page, "[artifact] Produce architecture overview artifact");
      await page.locator('button:has-text("Architecture Summary")').first().waitFor({ state: "visible", timeout: 15_000 });
      await page.locator('section[aria-label="产物预览"] h1:has-text("System Overview")').waitFor({
        state: "visible",
        timeout: 10_000
      });
      await page.waitForTimeout(400);

      const artifactChecks = await page.evaluate(() => {
        const pane = document.querySelector('section[aria-label="产物预览"]');
        const inspector = document.querySelector('aside[aria-label="右侧检查器"]');
        const mainHeader = document.querySelector("main > header");
        const header = pane?.querySelector("header");
        const titleEl = pane?.querySelector("header [data-testid='artifact-header-title']") ?? pane?.querySelector("header span");
        const titleStyle = titleEl ? getComputedStyle(titleEl) : null;
        const paneRect = pane?.getBoundingClientRect() ?? null;
        const mainHeaderRect = mainHeader?.getBoundingClientRect() ?? null;
        const headerRect = header?.getBoundingClientRect() ?? null;
        const titleRect = titleEl?.getBoundingClientRect() ?? null;
        const headerButtons = Array.from(header?.querySelectorAll("button") ?? []);
        const h1 = pane?.querySelector("h1")?.textContent?.trim() ?? "";
        const codes = Array.from(pane?.querySelectorAll("code") ?? []).map((el) =>
          (el.textContent || "").trim()
        );
        const paneText = pane?.textContent || "";
        const textarea = document.querySelector('textarea[placeholder="输入 / 查看快捷命令"]');
        return {
          h1,
          codes,
          hasRawHeadingSyntax: paneText.includes("# System Overview"),
          hasRawCodeBackticks: paneText.includes("`harness-core`"),
          composerValue: textarea instanceof HTMLTextAreaElement ? textarea.value : null,
          rightInspectorVisible: Boolean(inspector && inspector.getBoundingClientRect().width > 0),
          headerTitle: {
            text: titleEl?.textContent?.trim() ?? "",
            titleAttr: titleEl?.getAttribute("title") ?? "",
            ariaLabel: titleEl?.getAttribute("aria-label") ?? "",
            role: titleEl?.getAttribute("role") ?? "",
            scrollWidth: titleEl ? titleEl.scrollWidth : 0,
            clientWidth: titleEl ? titleEl.clientWidth : 0,
            notTruncated: Boolean(titleEl && titleEl.clientWidth > 0 && titleEl.scrollWidth <= titleEl.clientWidth + 1),
            headerHeightPx: headerRect ? Math.round(headerRect.height) : 0,
            mainHeaderHeightPx: mainHeaderRect ? Math.round(mainHeaderRect.height) : 0,
            singleRowAligned: Boolean(
              headerRect &&
                mainHeaderRect &&
                headerRect.height <= 48 &&
                Math.abs(headerRect.height - mainHeaderRect.height) <= 4
            ),
            withinHeader: Boolean(
              headerRect &&
                paneRect &&
                titleRect &&
                titleRect.left >= paneRect.left - 0.5 &&
                titleRect.right <= headerRect.right + 0.5
            ),
            allButtonsVisible:
              headerButtons.length >= 5 &&
              headerButtons.every((btn) => {
                const r = btn.getBoundingClientRect();
                return Boolean(
                  paneRect && r.width > 0 && r.left >= paneRect.left - 0.5 && r.right <= paneRect.right + 0.5
                );
              }),
            textOverflow: titleStyle?.textOverflow ?? "",
            overflowX: titleStyle?.overflowX ?? "",
            whiteSpace: titleStyle?.whiteSpace ?? ""
          }
        };
      });
      if (
        artifactChecks.h1 !== "System Overview" ||
        !artifactChecks.codes.includes("harness-core") ||
        artifactChecks.hasRawHeadingSyntax ||
        artifactChecks.hasRawCodeBackticks ||
        artifactChecks.composerValue !== "" ||
        !artifactChecks.rightInspectorVisible ||
        artifactChecks.headerTitle.text !== "Architecture Summary" ||
        artifactChecks.headerTitle.titleAttr !== "Architecture Summary" ||
        artifactChecks.headerTitle.ariaLabel !== "Architecture Summary" ||
        artifactChecks.headerTitle.role !== "heading" ||
        !artifactChecks.headerTitle.notTruncated ||
        !artifactChecks.headerTitle.singleRowAligned ||
        !artifactChecks.headerTitle.withinHeader ||
        !artifactChecks.headerTitle.allButtonsVisible ||
        artifactChecks.headerTitle.textOverflow !== "ellipsis" ||
        artifactChecks.headerTitle.overflowX !== "hidden" ||
        artifactChecks.headerTitle.whiteSpace !== "nowrap"
      ) {
        throw new Error(`Artifacts Markdown 渲染、顶栏标题完整性或 Composer 清空校验失败: ${JSON.stringify(artifactChecks)}`);
      }

      // Issue #21：write_todos 的 Result summary 代码块长行必须能横滑读完（含 "structure" 与闭合结构）
      const longLineChecks = await assertLongLinePresScrollable(page, "06-artifact-and-todo");
      const todoSummary = longLineChecks.find((c) => c.sample.startsWith("Updated todo list to"));
      if (!todoSummary) {
        throw new Error(`未找到 write_todos 的 Result summary 代码块: ${JSON.stringify(longLineChecks.map((c) => c.sample))}`);
      }
      if (!todoSummary.tail.includes("]")) {
        throw new Error(`Result summary 代码块行尾闭合结构缺失: "${todoSummary.tail}"`);
      }
      if (!todoSummary.overflows) {
        throw new Error(`Result summary 代码块应为不折行长行（overflows=false 说明被换行或裁切）: ${JSON.stringify(todoSummary)}`);
      }
      // 实际滚到行尾后截图，供多模态自审确认 "structure" 剩余部分与闭合结构肉眼可读
      await page.evaluate(() => {
        const pre = Array.from(document.querySelectorAll("pre")).find((el) =>
          (el.textContent || "").startsWith("Updated todo list to")
        );
        if (pre) {
          pre.scrollLeft = pre.scrollWidth;
          pre.scrollIntoView({ block: "center" });
        }
      });
      await page.waitForTimeout(200);
      const scrolledScreenshot = await snap(page, "06b-codeblock-scrolled-end.png");

      const scopedPills = await assertScopedMessagePills(page);
      const liveTodo = await assertLiveTodoDocked(page);
      const telemetry = await collectDomTelemetry(page);
      const screenshot = await snap(page, "06-artifact-and-todo.png");
      return { screenshot, scrolledScreenshot, telemetry, artifactChecks, longLineChecks, scopedPills, liveTodo };
    });

    // 7. 行级 Diff 审查 + Code (</>) 多面板网格（深色模式下检视）
    await runScenario(scenarios, "07-diff-and-code-workbench", async () => {
      const longLineTail = "Write sample verification note with a long-line tail that must remain reachable";
      await sendPrompt(page, `[write:/autopilot-e2e-note.md] ${"long-line-".repeat(9)}${longLineTail}`);
      await page.locator('button:has-text("/autopilot-e2e-note.md")').first().waitFor({ state: "visible", timeout: 15_000 });
      await page.waitForTimeout(300);

      const scopedPills = await assertScopedMessagePills(page, { includeFile: true });
      const liveTodo = await assertLiveTodoDocked(page);

      // 收起上一场景遗留的 Artifacts 面板，确保 Code 工作台与 Diff 审查获得合理分屏宽度
      const closeArtifactBtn = page.locator('button[title="关闭产物面板"]');
      if (await closeArtifactBtn.isVisible().catch(() => false)) {
        await closeArtifactBtn.click();
      }

      await page.locator('button[title="切换到深色主题"]').click();
      await page.keyboard.press("Control+`");
      await page.waitForTimeout(250);
      // Issue #145：验证 1440px 统一工作台多面板下同时请求 Files + Diff + RightInspector / SideChatDrawer 时，
      // 自动按优先级收敛左侧导航栏，保全 FileTreePane 与 Diff 审查（>= 260px）共存且顶栏单行不折字、标题不消失
      const filesPane = page.locator('section[aria-label="文件浏览"]');
      const diffPane = page.locator('section[aria-label="Diff 审查"]');
      const leftNav = page.locator('aside[aria-label="左侧导航栏"]');
      if (!(await filesPane.isVisible().catch(() => false))) {
        await page.locator('button[title="打开/关闭文件浏览"]').click();
        await filesPane.waitFor({ state: "visible", timeout: 5_000 });
      }
      await page.locator('button[title="打开/关闭 Diff 审查"]').click();
      await diffPane.waitFor({ state: "visible", timeout: 8_000 });
      await leftNav.waitFor({ state: "hidden", timeout: 5_000 });
      await filesPane.waitFor({ state: "visible", timeout: 3_000 });
      await page.waitForTimeout(250);
      const codeDiffHeaderCheck = await assertDiffHeaderSingleLine(page, "07-code-files-diff-1440");

      await page.locator('button[title="打开侧边对话 (Ctrl+;)"]').click();
      const sideDrawer07 = page.locator('aside[aria-label="侧边对话抽屉"]');
      await sideDrawer07.waitFor({ state: "visible", timeout: 5_000 });
      await filesPane.waitFor({ state: "visible", timeout: 3_000 });
      await page.waitForTimeout(250);
      const sideChatDiffHeaderCheck = await assertDiffHeaderSingleLine(page, "07-diff-sidechat-1440");
      const diffSideChatScreenshot = await snap(page, "07e-diff-sidechat-multipanel.png");

      // 收起侧边对话并关闭 Files 后，左侧导航栏自动恢复内联展示，保持后续场景状态一致
      await sideDrawer07.locator('button[aria-label="收起侧边对话"]').click();
      await sideDrawer07.waitFor({ state: "hidden", timeout: 3_000 });
      await page.locator('button[title="打开/关闭文件浏览"]').click();
      await filesPane.waitFor({ state: "hidden", timeout: 3_000 });
      await leftNav.waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(250);

      await diffPane.waitFor({ state: "visible", timeout: 8_000 });

      const readLongLineScroll = async (mode) => diffPane.locator(`[data-diff-view="${mode}"]`).evaluate((container, { mode: viewMode, tail }) => {
        const code = Array.from(container.querySelectorAll("[data-diff-code]"))
          .find((el) => (el.textContent || "").includes(tail));
        if (!(code instanceof HTMLElement)) return { found: false };
        const scroller = viewMode === "inline" ? container : code;
        const style = getComputedStyle(code);
        const before = {
          clientWidth: scroller.clientWidth,
          scrollWidth: scroller.scrollWidth,
          minWidth: style.minWidth,
          flexBasis: style.flexBasis,
          whiteSpace: style.whiteSpace,
          overflowX: getComputedStyle(scroller).overflowX
        };
        scroller.scrollLeft = scroller.scrollWidth - scroller.clientWidth;
        const range = document.createRange();
        range.selectNodeContents(code);
        const tailRight = range.getBoundingClientRect().right;
        const scrollerRect = scroller.getBoundingClientRect();
        return {
          found: true,
          ...before,
          scrollLeft: scroller.scrollLeft,
          lineLength: (code.textContent || "").length,
          hasLineTail: (code.textContent || "").includes(tail),
          lineTailVisible: tailRight <= scrollerRect.right + 1 && tailRight >= scrollerRect.left
        };
      }, { mode, tail: longLineTail });
      const assertLongLineScroll = (checks, mode) => {
        if (
          !checks.found ||
          checks.lineLength < 120 ||
          !checks.hasLineTail ||
          checks.scrollWidth <= checks.clientWidth ||
          checks.scrollLeft <= 0 ||
          !checks.lineTailVisible ||
          checks.whiteSpace !== "pre" ||
          checks.overflowX !== "auto"
        ) {
          throw new Error(`${mode} Diff 长行无法横向滚动到行尾: ${JSON.stringify(checks)}`);
        }
      };

      const assertHeaderAndStickyInline = async (contextLabel, { expectedTitle, expectStickyScrolled = true, expectedSubmitText = null, expectCurrentFileBadge = false } = {}) => {
        const result = await diffPane.evaluate((pane, opts) => {
          const select = pane.querySelector('[data-select-trigger="true"][aria-label="选择变更文件"]');
          const selectRect = select ? select.getBoundingClientRect() : null;
          const submitBtn = pane.querySelector('button[data-testid="submit-inline-comments"]');
          const activeGroup = pane.querySelector('[data-comment-group][data-comment-group-active="true"]');
          const scroller = pane.querySelector('[data-diff-view="inline"]');
          const scrollerRect = scroller ? scroller.getBoundingClientRect() : null;
          const hunkText = pane.querySelector('[data-diff-hunk-header] [data-diff-hunk-text]');
          const hunkRect = hunkText ? hunkText.getBoundingClientRect() : null;
          const gutters = Array.from(pane.querySelectorAll('[data-diff-gutter]')).map((gutter) => {
            const gRect = gutter.getBoundingClientRect();
            const oldEl = gutter.querySelector('[data-col="old-line"]');
            const newEl = gutter.querySelector('[data-col="new-line"]');
            const oldRect = oldEl ? oldEl.getBoundingClientRect() : null;
            const newRect = newEl ? newEl.getBoundingClientRect() : null;
            const hit = newRect
              ? document.elementFromPoint(newRect.left + newRect.width / 2, newRect.top + newRect.height / 2)
              : null;
            const bgColor = getComputedStyle(gutter).backgroundColor;
            return {
              position: getComputedStyle(gutter).position,
              bgColor,
              gutterLeft: Math.round(gRect.left),
              oldLeft: oldRect ? Math.round(oldRect.left) : -1,
              newLeft: newRect ? Math.round(newRect.left) : -1,
              hitInsideGutter: Boolean(hit && (gutter === hit || gutter.contains(hit)))
            };
          });
          const listEl = pane.querySelector('[data-inline-comment-list]');
          const listRect = listEl ? listEl.getBoundingClientRect() : null;
          const commentTexts = Array.from(pane.querySelectorAll('span[data-inline-comment-text]')).map((el) => {
            const style = getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            return {
              text: (el.textContent || "").trim(),
              title: el.getAttribute("title") ?? "",
              whiteSpace: style.whiteSpace,
              textOverflow: style.textOverflow,
              scrollWidth: Math.round(el.scrollWidth),
              clientWidth: Math.round(el.clientWidth),
              height: Math.round(rect.height),
              scrollHeight: Math.round(el.scrollHeight),
              clientHeight: Math.round(el.clientHeight),
              clippedInList: Boolean(listRect && rect.bottom > listRect.bottom + 1)
            };
          });
          return {
            paneText: pane.textContent || "",
            selectWidthPx: selectRect ? Math.round(selectRect.width) : 0,
            selectTitle: select?.getAttribute("title") ?? null,
            submitText: submitBtn?.textContent?.trim() ?? null,
            activeGroupText: activeGroup?.textContent?.trim() ?? null,
            scrollLeft: scroller ? scroller.scrollLeft : 0,
            scrollWidth: scroller ? scroller.scrollWidth : 0,
            clientWidth: scroller ? scroller.clientWidth : 0,
            scrollerLeft: scrollerRect ? Math.round(scrollerRect.left) : 0,
            scrollerRight: scrollerRect ? Math.round(scrollerRect.right) : 0,
            hunkPosition: hunkText ? getComputedStyle(hunkText).position : null,
            hunkLeft: hunkRect ? Math.round(hunkRect.left) : -1,
            hunkRight: hunkRect ? Math.round(hunkRect.right) : -1,
            gutters,
            commentTexts
          };
        }, { expectedTitle, expectStickyScrolled, expectedSubmitText, expectCurrentFileBadge });

        for (const ct of result.commentTexts) {
          if (
            !ct.text ||
            ct.title !== ct.text ||
            ct.textOverflow === "ellipsis" ||
            ct.whiteSpace === "nowrap" ||
            ct.scrollWidth > ct.clientWidth + 2 ||
            ct.scrollHeight > ct.clientHeight + 2
          ) {
            throw new Error(`${contextLabel}: Diff 批注正文被截断或缺少完整 title: ${JSON.stringify(ct)}`);
          }
        }

        if (result.selectWidthPx < 140) {
          throw new Error(`${contextLabel}: 文件选择器宽度被挤压过窄 (${result.selectWidthPx}px < 140px): ${JSON.stringify(result)}`);
        }
        if (expectedTitle && result.selectTitle !== expectedTitle) {
          throw new Error(`${contextLabel}: 文件选择器 title tooltip 异常 (${result.selectTitle} !== ${expectedTitle})`);
        }
        if (result.paneText.includes("Wait for turn to finish") || result.paneText.includes("Current file")) {
          throw new Error(`${contextLabel}: Diff 审查面板存在未中文化的英文文案: ${JSON.stringify({ submitText: result.submitText, activeGroupText: result.activeGroupText })}`);
        }
        if (expectedSubmitText && !result.submitText?.includes(expectedSubmitText)) {
          throw new Error(`${contextLabel}: 提交按钮文案异常 (${result.submitText} !includes ${expectedSubmitText})`);
        }
        if (expectCurrentFileBadge && !result.activeGroupText?.includes("当前文件")) {
          throw new Error(`${contextLabel}: 活跃文件批注组缺少 "当前文件" 标识: ${result.activeGroupText}`);
        }
        if (expectStickyScrolled) {
          if (result.scrollLeft <= 0) {
            throw new Error(`${contextLabel}: Inline Diff 未处于横向滚动状态 (scrollLeft=${result.scrollLeft})`);
          }
          if (
            result.hunkPosition !== "sticky" ||
            result.hunkLeft < result.scrollerLeft - 2 ||
            result.hunkLeft > result.scrollerLeft + 24 ||
            result.hunkRight > result.scrollerRight + 2
          ) {
            throw new Error(`${contextLabel}: Hunk 标题横滑后未粘性保持在可视左边界内: ${JSON.stringify(result)}`);
          }
          if (result.gutters.length === 0) {
            throw new Error(`${contextLabel}: 未找到 [data-diff-gutter] 行号容器`);
          }
          for (const g of result.gutters) {
            const transparentBg = !g.bgColor || g.bgColor === "transparent" || /rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0(\.0+)?\s*\)/i.test(g.bgColor);
            if (
              g.position !== "sticky" ||
              transparentBg ||
              g.oldLeft < result.scrollerLeft - 2 ||
              g.oldLeft >= result.scrollerRight ||
              g.newLeft < result.scrollerLeft - 2 ||
              g.newLeft >= result.scrollerRight ||
              !g.hitInsideGutter
            ) {
              throw new Error(`${contextLabel}: Inline 行号 Gutter 横滑后未粘性固定或不透明: ${JSON.stringify({ scrollerLeft: result.scrollerLeft, scrollerRight: result.scrollerRight, gutter: g })}`);
            }
          }
        }
        return result;
      };

      const diffChecks = await diffPane.evaluate((pane) => {
        const hunkHeaders = Array.from(pane.querySelectorAll("[data-diff-hunk-header]")).map((el) =>
          (el.textContent || "").trim()
        );
        const rows = Array.from(pane.querySelectorAll("[data-diff-line-kind]"));
        const lineNumbers = rows.map((el) => el.getAttribute("data-new-line"));
        const rawNoise = rows
          .map((el) => el.textContent || "")
          .filter((txt) =>
            /Index:|={4,}|--- \/autopilot-e2e-note\.md|\+\+\+ \/autopilot-e2e-note\.md|@@ -0,0/.test(txt)
          );
        const codeStyles = Array.from(pane.querySelectorAll("[data-diff-code]")).map((el) => {
          const style = getComputedStyle(el);
          return { wordBreak: style.wordBreak, whiteSpace: style.whiteSpace };
        });
        return { hunkHeaders, lineNumbers, rawNoise, codeStyles };
      });
      diffChecks.inlineLongLine = await readLongLineScroll("inline");
      assertLongLineScroll(diffChecks.inlineLongLine, "Inline");
      diffChecks.inlineSticky = await assertHeaderAndStickyInline("07-inline-scrolled", {
        expectedTitle: "/autopilot-e2e-note.md",
        expectStickyScrolled: true
      });
      if (!diffChecks.hunkHeaders.includes("@@ -0,0 +1,3 @@")) {
        throw new Error(`Diff Review 未独立渲染 hunk 头: ${JSON.stringify(diffChecks)}`);
      }
      if (diffChecks.rawNoise.length > 0) {
        throw new Error(`Diff Review 代码行混入元数据头: ${JSON.stringify(diffChecks)}`);
      }
      if (JSON.stringify(diffChecks.lineNumbers) !== JSON.stringify(["1", "2", "3"])) {
        throw new Error(`Diff Review 真实新增行号应为 1..3，实际为: ${JSON.stringify(diffChecks)}`);
      }
      if (
        diffChecks.codeStyles.length !== 3 ||
        diffChecks.codeStyles.some((s) => s.wordBreak === "break-all" || s.whiteSpace !== "pre")
      ) {
        throw new Error(`Diff Review 代码行断词或空白样式异常: ${JSON.stringify(diffChecks)}`);
      }

      // Hunk 头不可点击批注
      await diffPane.locator("[data-diff-hunk-header]").first().click();
      if ((await diffPane.locator('input[placeholder^="添加第 "]').count()) !== 0) {
        throw new Error("点击 hunk 头不应弹出代码行内批注框");
      }

      // 第 1 行支持 Escape 取消与 Enter 添加真实行号批注
      const firstCodeRow = diffPane.locator('[data-diff-line-kind][data-new-line="1"]').first();
      await firstCodeRow.click();
      const commentInput = diffPane.locator('input[placeholder="添加第 1 行的批注..."]');
      await commentInput.waitFor({ state: "visible", timeout: 3_000 });
      await commentInput.fill("Temp draft comment");
      await commentInput.press("Escape");
      await commentInput.waitFor({ state: "hidden", timeout: 3_000 });

      await firstCodeRow.click();
      await commentInput.waitFor({ state: "visible", timeout: 3_000 });
      await commentInput.fill("Verify real line 1");
      await commentInput.press("Enter");
      await diffPane.getByText("/autopilot-e2e-note.md:1").waitFor({ state: "visible", timeout: 3_000 });
      await diffPane.locator('button[title="删除行内批注"]').first().click();
      await firstCodeRow.click();
      await commentInput.fill("running 期间应保留这条审查意见");
      await commentInput.press("Enter");
      await diffPane.locator('button[data-testid="submit-inline-comments"]').waitFor({ state: "visible", timeout: 5_000 });
      await diffPane.locator('span[data-inline-comment-text]:has-text("running 期间应保留这条审查意见")').waitFor({
        state: "visible", timeout: 5_000
      });

      const sessionsResult = await fetch(`${controlPlaneUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${e2eAuth.accessToken}`
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "diff-mutex-list", method: "session.list", params: {} })
      })
        .then((r) => r.json())
        .then((payload) => {
          if (payload.error) throw new Error(JSON.stringify(payload.error));
          return payload.result;
        });
      const activeSessionId = sessionsResult[0]?.id;
      if (!activeSessionId) throw new Error("运行中批注互斥探测找不到活跃会话");
      const rpc = async (method, params, id) => {
        const response = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        return response.json();
      };

      const sent = await rpc("session.send", {
        sessionId: activeSessionId,
        content: "[clarify] hold turn for diff comment mutex"
      }, "diff-mutex-send");
      if (sent.error) throw new Error(`启动批注互斥探测回合失败: ${JSON.stringify(sent.error)}`);
      let sessionStatus = "";
      let interruptId = "";
      for (let attempt = 0; attempt < 100 && !["running", "awaiting_clarification"].includes(sessionStatus); attempt += 1) {
        const detail = await rpc("session.get", { sessionId: activeSessionId, afterSeq: 0 }, `diff-mutex-status-${attempt}`);
        if (detail.error) throw new Error(`读取运行状态失败: ${JSON.stringify(detail.error)}`);
        sessionStatus = detail.result?.session?.status ?? "";
        const clarification = detail.result?.events?.find((event) =>
          event.runId === sent.result?.runId && event.event?.type === "clarification.requested"
        );
        interruptId = clarification?.event?.interruptId ?? "";
        if (!["running", "awaiting_clarification"].includes(sessionStatus)) await page.waitForTimeout(50);
      }
      if (!["running", "awaiting_clarification"].includes(sessionStatus)) {
        throw new Error(`批注互斥探测未进入活跃状态: ${sessionStatus}`);
      }
      const runningSubmit = diffPane.locator('button[data-testid="submit-inline-comments"]');
      await runningSubmit.waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForFunction(
        () => document.querySelector('section[aria-label="Diff 审查"] button[data-testid="submit-inline-comments"]')?.disabled === true,
        undefined,
        { timeout: 5_000 }
      ).catch(async (error) => {
        await snap(page, "07b-diff-comments-running-mutex-failure.png");
        throw new Error(`按钮运行态禁用超时: ${await runningSubmit.evaluate((button) => button.outerHTML)}; ${String(error)}`);
      });
      await runningSubmit.waitFor({ state: "visible", timeout: 5_000 });
      const runningSubmitDisabled = await runningSubmit.isDisabled();
      const runningButtonChecks = {
        disabled: runningSubmitDisabled,
        title: await runningSubmit.getAttribute("title"),
        commentPreserved: await diffPane.locator('span[data-inline-comment-text]:has-text("running 期间应保留这条审查意见")').count() === 1
      };
      const runningButtonDom = await diffPane.locator("header").innerText();
      if (!runningSubmitDisabled || !runningButtonChecks.commentPreserved) {
        await snap(page, "07b-diff-comments-running-mutex-failure.png");
        throw new Error(`运行中 Diff 提交按钮与批注保留异常: ${JSON.stringify({ ...runningButtonChecks, runningButtonDom })}`);
      }
      await runningSubmit.click({ force: true }).catch(() => {});
      const rejected = await rpc("session.submitDiffComments", {
        sessionId: activeSessionId,
        comments: [{ filePath: "/autopilot-e2e-note.md", line: 1, side: "after", comment: "不应创建第二个回合" }]
      }, "diff-mutex-reject");
      const mutexChecks = {
        runningSubmitDisabled,
        commentPreserved: await diffPane.locator('span[data-inline-comment-text]:has-text("running 期间应保留这条审查意见")').count() === 1,
        rejectionCode: rejected.error?.code,
        rejectionMessage: rejected.error?.message,
        secondRunRejected: !rejected.result
      };
      if (!runningSubmitDisabled || !mutexChecks.commentPreserved || !rejected.error || rejected.result) {
        throw new Error(`运行中 Diff 批注未正确互斥或丢失: ${JSON.stringify(mutexChecks)}`);
      }
      const runningHeaderAndSticky = await assertHeaderAndStickyInline("07b-running-mutex", {
        expectedTitle: "/autopilot-e2e-note.md",
        expectStickyScrolled: true,
        expectedSubmitText: "回合结束后可提交",
        expectCurrentFileBadge: true
      });
      const runningTelemetry = await collectDomTelemetry(page);
      const screenshot = await snap(page, "07b-diff-comments-running-mutex.png");
      for (let cleanupAttempt = 0; cleanupAttempt < 40; cleanupAttempt += 1) {
        const latest = await rpc("session.get", { sessionId: activeSessionId, afterSeq: 0 }, `diff-mutex-check-${cleanupAttempt}`);
        if (latest.error) throw new Error(`读取清理态会话失败: ${JSON.stringify(latest.error)}`);
        const curStatus = latest.result?.session?.status ?? "";
        if (curStatus === "idle") break;
        const clarEvt = latest.result?.events?.find((ev) =>
          ev.runId === sent.result?.runId && ev.event?.type === "clarification.requested"
        );
        const curInterruptId = clarEvt?.event?.interruptId ?? interruptId;
        if (curStatus === "awaiting_clarification" && curInterruptId) {
          const resumed = await rpc("session.resumeClarification", {
            sessionId: activeSessionId,
            interruptId: curInterruptId,
            answers: { output_format: "Markdown Report" }
          }, `diff-mutex-resume-${cleanupAttempt}`);
          if (resumed.error) throw new Error(`清理运行中批注探测回合失败: ${JSON.stringify(resumed.error)}`);
        } else if (curStatus === "running") {
          const aborted = await rpc("session.abort", { sessionId: activeSessionId }, `diff-mutex-abort-${cleanupAttempt}`);
          if (aborted.error) throw new Error(`清理运行中批注探测回合失败: ${JSON.stringify(aborted.error)}`);
        }
        await page.waitForTimeout(100);
      }
      await page.waitForFunction(
        () => {
          const submitBtn = document.querySelector('section[aria-label="Diff 审查"] button[data-testid="submit-inline-comments"]');
          const composer = document.querySelector('textarea[placeholder="输入 / 查看快捷命令"]');
          return submitBtn?.disabled === false && Boolean(composer) && !composer.disabled;
        },
        undefined,
        { timeout: 10_000 }
      ).catch(() => {});

      // Issue #26：跨文件批注按文件分组归属 + 删除按稳定 id 精确定位（probe5 / probe1 双顺序）
      const addFirstLineComment = async (text) => {
        const row = diffPane.locator('[data-diff-line-kind][data-new-line="1"]').first();
        await row.click();
        const input = diffPane.locator('input[placeholder="添加第 1 行的批注..."]');
        await input.waitFor({ state: "visible", timeout: 3_000 });
        await input.fill(text);
        await input.press("Enter");
        await diffPane.locator(`span[data-inline-comment-text]:has-text("${text}")`).waitFor({
          state: "visible", timeout: 5_000
        });
      };
      const readCommentGroups = () => diffPane.evaluate((pane) => {
        const groups = Array.from(pane.querySelectorAll("[data-comment-group]")).map((g) => ({
          file: g.getAttribute("data-comment-file"),
          active: g.getAttribute("data-comment-group-active") === "true",
          rows: Array.from(g.querySelectorAll("span[data-inline-comment-text]")).map((el) =>
            (el.textContent || "").trim()
          )
        }));
        const submitText =
          pane.querySelector('button[data-testid="submit-inline-comments"]')?.textContent?.trim() ?? "";
        return { groups, submitText };
      });

      // 生成第二个文件 beta 的 diff（mock write_file），等待选择器出现两个文件
      await sendPrompt(page, "[write:/autopilot-e2e-beta.md] Generate second file for cross-file comment probe");
      await page.waitForFunction(
        () =>
          document
            .querySelector('section[aria-label="Diff 审查"] [data-select-trigger="true"][aria-label="选择变更文件"]')
            ?.getAttribute("title")
            ?.includes("/autopilot-e2e-beta.md"),
        undefined,
        { timeout: 20_000 }
      );
      // 清空 mutex 探测遗留批注，保证跨文件计数从干净现场开始
      while ((await diffPane.locator('button[title="删除行内批注"]').count()) > 0) {
        await diffPane.locator('button[title="删除行内批注"]').first().click();
      }
      const fileSelect = diffPane.locator('[data-select-trigger="true"][aria-label="选择变更文件"]');
      const fileOptions = await readCustomOptions(page, fileSelect);
      const betaOptionValue = fileOptions.find((o) => o.label.includes("/autopilot-e2e-beta.md"))?.value;
      const alphaOptionValue = fileOptions.find((o) => o.label.includes("/autopilot-e2e-note.md"))?.value;
      if (!betaOptionValue || !alphaOptionValue) throw new Error("跨文件批注探测缺少 alpha/beta diff 选项");

      // probe5 顺序：先给 beta 加 KEEP，再切回 alpha 加 DELETE；alpha 组必须置顶带归属
      await selectCustomOption(page, fileSelect, betaOptionValue);
      await addFirstLineComment("KEEP: beta note must survive");
      await selectCustomOption(page, fileSelect, alphaOptionValue);
      await addFirstLineComment("DELETE: alpha note should be removed");
      await readLongLineScroll("inline");
      const crossFileHeaderAndSticky = await assertHeaderAndStickyInline("07c-cross-file-groups", {
        expectedTitle: "/autopilot-e2e-note.md",
        expectStickyScrolled: true,
        expectedSubmitText: "提交 2 条批注",
        expectCurrentFileBadge: true
      });
      const crossFileBefore = await readCommentGroups();
      const crossFileScreenshot = await snap(page, "07c-diff-comments-cross-file-groups.png");
      if (
        crossFileBefore.groups.length !== 2 ||
        crossFileBefore.groups[0].file !== "/autopilot-e2e-note.md" ||
        !crossFileBefore.groups[0].active ||
        crossFileBefore.groups[1].file !== "/autopilot-e2e-beta.md" ||
        crossFileBefore.groups[1].active ||
        !crossFileBefore.submitText.includes("提交 2 条批注")
      ) {
        throw new Error(`跨文件批注分组归属或计数异常: ${JSON.stringify(crossFileBefore)}`);
      }
      await diffPane.locator('button[aria-label="删除 /autopilot-e2e-note.md:1（变更后）的行内批注"]').click();
      const crossFileAfter = await readCommentGroups();
      if (
        crossFileAfter.groups.length !== 1 ||
        crossFileAfter.groups[0].file !== "/autopilot-e2e-beta.md" ||
        !crossFileAfter.groups[0].rows.some((t) => t.includes("KEEP: beta note must survive")) ||
        !crossFileAfter.submitText.includes("提交 1 条批注")
      ) {
        throw new Error(`probe5 删除 alpha 批注后误删他文件批注: ${JSON.stringify(crossFileAfter)}`);
      }

      // probe1 镜像顺序：清空后先 alpha KEEP 再 beta DELETE，查看 alpha 时删除 beta 那条
      await diffPane.locator('button[title="删除行内批注"]').first().click();
      await selectCustomOption(page, fileSelect, alphaOptionValue);
      await addFirstLineComment("KEEP: alpha note must survive");
      await selectCustomOption(page, fileSelect, betaOptionValue);
      await addFirstLineComment("DELETE: beta note should be removed");
      await selectCustomOption(page, fileSelect, alphaOptionValue);
      await diffPane.locator('button[aria-label="删除 /autopilot-e2e-beta.md:1（变更后）的行内批注"]').click();
      const crossFileMirror = await readCommentGroups();
      if (
        crossFileMirror.groups.length !== 1 ||
        crossFileMirror.groups[0].file !== "/autopilot-e2e-note.md" ||
        !crossFileMirror.groups[0].active ||
        !crossFileMirror.groups[0].rows.some((t) => t.includes("KEEP: alpha note must survive")) ||
        !crossFileMirror.submitText.includes("提交 1 条批注")
      ) {
        throw new Error(`probe1 镜像删除 beta 批注后误删他文件批注: ${JSON.stringify(crossFileMirror)}`);
      }

      // Issue #49：超长批注正文自动换行可读、不省略且保留完整 title 与精确删除
      const longReviewNote =
        "Long review note: keep backward compatibility for existing callers and validate https://example.com/long/unbroken/endpoint/segment_without_spaces before submit END_OF_LONG_NOTE";
      await addFirstLineComment(longReviewNote);
      const longCommentHeaderAndSticky = await assertHeaderAndStickyInline("07d-long-comment-wrap", {
        expectedTitle: "/autopilot-e2e-note.md",
        expectStickyScrolled: true,
        expectedSubmitText: "提交 2 条批注",
        expectCurrentFileBadge: true
      });
      const wrappedNote = longCommentHeaderAndSticky.commentTexts.find((ct) =>
        ct.text.includes("END_OF_LONG_NOTE")
      );
      if (!wrappedNote || wrappedNote.height <= 24 || wrappedNote.clippedInList) {
        throw new Error(`超长 Diff 批注未自动换行或被列表底缘裁切: ${JSON.stringify(longCommentHeaderAndSticky.commentTexts)}`);
      }
      const longCommentScreenshot = await snap(page, "07d-diff-long-comment-wrap.png");

      // 恢复单文件现场：清空批注并切回 note 文件，后续 Split 行号断言不受影响
      while ((await diffPane.locator('button[title="删除行内批注"]').count()) > 0) {
        await diffPane.locator('button[title="删除行内批注"]').first().click();
      }
      await selectCustomOption(page, fileSelect, alphaOptionValue);
      await page.waitForTimeout(200);
      const crossFileChecks = { crossFileBefore, crossFileAfter, crossFileMirror, wrappedNote };

      // 切换 Split 并排视图再切回 Inline 视图
      await diffPane.getByRole("button", { name: "并排", exact: true }).click();
      await diffPane.locator('[data-diff-view="split"]').waitFor({ state: "visible", timeout: 3_000 });
      const splitLineNumbers = await diffPane
        .locator('[data-split-side="right"][data-diff-line-kind]')
        .evaluateAll((els) => els.map((el) => el.getAttribute("data-new-line")));
      if (JSON.stringify(splitLineNumbers) !== JSON.stringify(["1", "2", "3"])) {
        throw new Error(`Split 并排视图右侧新增行号异常: ${JSON.stringify(splitLineNumbers)}`);
      }
      diffChecks.splitLongLine = await readLongLineScroll("split");
      assertLongLineScroll(diffChecks.splitLongLine, "Split");
      await diffPane.getByRole("button", { name: "内联", exact: true }).click();
      await page.waitForTimeout(300);

      const finalDiffHeaderCheck = await assertDiffHeaderSingleLine(page, "07-final-diff");
      const telemetry = await collectDomTelemetry(page);
      const finalScreenshot = await snap(page, "07-diff-and-code-workbench.png");
      return { screenshot, finalScreenshot, diffSideChatScreenshot, crossFileScreenshot, longCommentScreenshot, runningTelemetry, telemetry, diffChecks, codeDiffHeaderCheck, sideChatDiffHeaderCheck, finalDiffHeaderCheck, runningHeaderAndSticky, crossFileHeaderAndSticky, mutexChecks, crossFileChecks, scopedPills, liveTodo };
    });

    // 8. 无污染 Side Chat (Ctrl+;) + 视图折叠密度切换 (Ctrl+O) + FileTree 自动同步刷新
    await runScenario(scenarios, "08-sidechat-and-density", async () => {
      await page.locator('button[title="切换到浅色主题"]').click();
      // 打开 File Explorer 并关闭 Diff / Terminal，验证无需手动刷新即可看到刚写入的文件
      await page.locator('button[title="打开/关闭文件浏览"]').click();
      await page.locator('button[title="打开/关闭 Diff 审查"]').click();
      await page.keyboard.press("Control+`");

      const fileExplorer = page.locator('section[aria-label="文件浏览"]');
      await fileExplorer.waitFor({ state: "visible", timeout: 5_000 });
      await fileExplorer.getByText("autopilot-e2e-note.md", { exact: true }).waitFor({
        state: "visible",
        timeout: 8_000
      });

      await page.keyboard.press("Control+KeyO");
      await page.locator('button[title="打开侧边对话 (Ctrl+;)"]').click();
      await page.locator('aside[aria-label="侧边对话抽屉"]').waitFor({ state: "visible", timeout: 5_000 });
      await page.locator('textarea[placeholder="输入 / 查看快捷命令"]').fill("Layout draft must remain editable");
      const mainSend = page.getByRole("button", { name: "发送消息" });
      await mainSend.click();
      await page.locator('textarea[placeholder="输入 / 查看快捷命令"]').inputValue().then((value) => {
        if (value !== "") throw new Error("Side Chat 与 Files 同开时主发送按钮未成功提交草稿");
      });
      await page.locator('aside[aria-label="侧边对话抽屉"]').waitFor({ state: "visible", timeout: 3_000 });
      await page.keyboard.press("Control+`");
      await page.locator('section[aria-label="终端"]').waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(300);
      const telemetry = await collectDomTelemetry(page);
      const screenshot = await snap(page, "08-sidechat-and-density.png");
      if (telemetry.conversationWidthPx < 420 || !telemetry.composerVisible || !telemetry.composerUnobstructed) {
        throw new Error(`Files + Side Chat + Terminal 同开时主对话仍不可用: ${JSON.stringify(telemetry)}`);
      }

      // 终端：真实 PTY 随面板尺寸重排，浅/深主题材质一致，支持拖拽调高及清屏
      const terminal = page.locator('section[aria-label="终端"]');
      await terminal.waitFor({ state: "visible", timeout: 5_000 });
      await terminal.locator('span[role="status"][aria-label="终端连接：已连接"]').waitFor({
        state: "visible",
        timeout: 8_000
      });
      await page.waitForTimeout(300);
      const readTerminalTelemetry = () => terminal.evaluate((pane) => {
        const viewport = pane.querySelector(".xterm-viewport");
        const screen = pane.querySelector(".xterm-screen");
        const lines = Array.from(pane.querySelectorAll('.xterm-accessibility-tree [role="listitem"]'))
          .map((item) => item.textContent ?? "")
          .filter((line) => line !== "\u00a0" && line.length > 0);
        return {
          background: getComputedStyle(pane).backgroundColor,
          viewportClientWidth: viewport?.clientWidth ?? 0,
          viewportScrollWidth: viewport?.scrollWidth ?? 0,
          viewportClientHeight: viewport?.clientHeight ?? 0,
          viewportScrollHeight: viewport?.scrollHeight ?? 0,
          screenWidth: screen?.getBoundingClientRect().width ?? 0,
          viewportWidth: viewport?.getBoundingClientRect().width ?? 0,
          height: pane.getBoundingClientRect().height,
          lines,
          text: lines.join("")
        };
      });
      const terminalLight = await readTerminalTelemetry();
      if (terminalLight.background !== "rgb(243, 241, 234)") {
        throw new Error(`浅色终端应使用暖纸色背景: ${JSON.stringify(terminalLight)}`);
      }
      if (terminalLight.viewportScrollWidth > terminalLight.viewportClientWidth + 1) {
        throw new Error(`终端未随容器自适应，存在横向裁切: ${JSON.stringify(terminalLight)}`);
      }
      await page.locator('section[aria-label="文件浏览"] button[aria-label="关闭文件浏览"]').click();
      await page.waitForTimeout(250);
      const terminalResized = await readTerminalTelemetry();
      if (Math.abs(terminalResized.screenWidth - terminalResized.viewportWidth) > 20) {
        throw new Error(`侧栏开关后终端画布与容器尺寸失配: ${JSON.stringify(terminalResized)}`);
      }
      await page.locator('button[title="切换到深色主题"]').click();
      await page.waitForTimeout(250);
      const terminalDark = await readTerminalTelemetry();
      if (terminalDark.background !== "rgb(22, 21, 19)") {
        throw new Error(`深色终端背景未实时切换: ${JSON.stringify(terminalDark)}`);
      }
      await page.waitForFunction(
        () => {
          const pane = document.querySelector('section[aria-label="终端"]');
          if (!pane) return false;
          const items = Array.from(pane.querySelectorAll('.xterm-accessibility-tree [role="listitem"]'));
          const text = items
            .map((el) => el.textContent ?? "")
            .filter((line) => line !== "\u00a0")
            .join("");
          return /PS\s+[A-Za-z]:\\.*>|[$#>]\s*$/.test(text);
        },
        undefined,
        { timeout: 5_000 }
      );
      const terminalBeforeClear = await readTerminalTelemetry();
      const darkScreenshot = await snap(page, "08b-terminal-dark-resized.png");
      await terminal.locator('button[aria-label="清空终端"]').click();
      const separator = terminal.locator('[role="separator"][aria-label="调整终端高度"]');
      const handleBox = await separator.boundingBox();
      if (!handleBox) throw new Error("终端顶部拖拽手柄不可见");
      await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y - 32, { steps: 4 });
      await page.mouse.up();
      await separator.focus();
      await page.keyboard.press("ArrowUp");
      const terminalDragged = await readTerminalTelemetry();
      if (terminalDragged.height < terminalDark.height + 40) {
        throw new Error(`终端拖拽或键盘调高未生效: ${JSON.stringify({ terminalDark, terminalDragged })}`);
      }
      const expectedPrompt = terminalBeforeClear.text.trimEnd();
      if (!expectedPrompt || terminalDragged.text.trimEnd() !== expectedPrompt) {
        throw new Error(
          `终端清屏后提示符前缀或完整性丢失: ${JSON.stringify({
            before: terminalBeforeClear.lines,
            after: terminalDragged.lines
          })}`
        );
      }
      if (process.platform === "win32" && !terminalDragged.lines[0]?.startsWith("PS ")) {
        throw new Error(`终端清屏后首行缺少 PS 盘符前缀: ${JSON.stringify(terminalDragged.lines)}`);
      }
      await page.locator('button[title="切换到浅色主题"]').click();
      await page.waitForTimeout(200);
      const terminalLightScreenshot = await snap(page, "08c-terminal-light-resized.png");

      // 8c. Issue #100：Code 模式多终端标签并发创建、隔离输出缓冲、重命名与关闭销毁 PTY
      const readActiveTerminalText = () =>
        terminal.evaluate((pane) =>
          Array.from(pane.querySelectorAll('[data-terminal-active="true"] .xterm-accessibility-tree [role="listitem"]'))
            .map((el) => el.textContent ?? "")
            .filter((line) => line !== "\u00a0")
            .join("\n")
        );

      await terminal.locator('[data-terminal-active="true"]').click();
      await page.keyboard.type(`node -p "'TH_TERM_'+'ONE_100'"`);
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => {
          const items = Array.from(
            document.querySelectorAll(
              'section[aria-label="终端"] [data-terminal-active="true"] .xterm-accessibility-tree [role="listitem"]'
            )
          );
          return items.some((el) => (el.textContent ?? "").includes("TH_TERM_ONE_100"));
        },
        undefined,
        { timeout: 8_000 }
      );

      await terminal.locator('button[aria-label="新建终端"]').click();
      await page.waitForFunction(
        () =>
          document.querySelectorAll('section[aria-label="终端"] [role="tab"]').length === 2,
        undefined,
        { timeout: 5_000 }
      );
      await terminal.locator('span[role="status"][aria-label="终端连接：已连接"]').waitFor({
        state: "visible",
        timeout: 8_000
      });
      await page.waitForFunction(
        () => {
          const activePane = document.querySelector(
            'section[aria-label="终端"] [data-terminal-active="true"]'
          );
          if (!activePane) return false;
          const items = Array.from(
            activePane.querySelectorAll('.xterm-accessibility-tree [role="listitem"]')
          );
          const text = items
            .map((el) => el.textContent ?? "")
            .filter((line) => line !== "\u00a0")
            .join("");
          return /PS\s+[A-Za-z]:\\.*>|[$#>]\s*$/.test(text);
        },
        undefined,
        { timeout: 8_000 }
      );

      await terminal.locator('[data-terminal-active="true"]').click();
      await page.keyboard.type(`node -p "'TH_TERM_'+'TWO_100'"`);
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => {
          const items = Array.from(
            document.querySelectorAll(
              'section[aria-label="终端"] [data-terminal-active="true"] .xterm-accessibility-tree [role="listitem"]'
            )
          );
          return items.some((el) => (el.textContent ?? "").includes("TH_TERM_TWO_100"));
        },
        undefined,
        { timeout: 8_000 }
      );
      const tab2Text = await readActiveTerminalText();
      if (tab2Text.includes("TH_TERM_ONE_100")) {
        throw new Error(`新建第二个终端标签时错误串入了第一个终端的输出: ${tab2Text}`);
      }

      const secondTab = terminal.locator('[role="tab"]', { hasText: "终端 2" });
      await secondTab.dblclick();
      const renameInput = terminal.locator('input[aria-label="重命名 终端 2"]');
      await renameInput.waitFor({ state: "visible", timeout: 3_000 });
      await renameInput.fill("Dev Server");
      await renameInput.press("Enter");
      await terminal.locator('[role="tab"]', { hasText: "Dev Server" }).waitFor({
        state: "visible",
        timeout: 3_000
      });

      const multiTerminalLightScreenshot = await snap(page, "08g-terminal-multitabs-light.png");

      await terminal.locator('[role="tab"]', { hasText: "终端 1" }).click();
      await page.waitForTimeout(200);
      const tab1RestoredText = await readActiveTerminalText();
      if (!tab1RestoredText.includes("TH_TERM_ONE_100") || tab1RestoredText.includes("TH_TERM_TWO_100")) {
        throw new Error(`切回 Terminal 1 后未能独立保留其输出缓冲: ${tab1RestoredText}`);
      }

      await terminal.locator('button[aria-label="关闭 Dev Server"]').click();
      await page.waitForFunction(
        () =>
          document.querySelectorAll('section[aria-label="终端"] [role="tab"]').length === 1,
        undefined,
        { timeout: 5_000 }
      );
      await terminal.locator('span[role="status"][aria-label="终端连接：已连接"]').waitFor({
        state: "visible",
        timeout: 3_000
      });

      await sendPrompt(page, "/side Verify composer reset on slash side");
      const sideDrawer = page.locator('aside[aria-label="侧边对话抽屉"]');
      await sideDrawer.getByText("Verify composer reset on slash side", { exact: true }).waitFor({
        state: "visible",
        timeout: 10_000
      });
      await sideDrawer.locator("strong", { hasText: "Deterministic Mock Agent" }).first().waitFor({
        state: "visible",
        timeout: 15_000
      });
      const sideSlashCheck = await page.evaluate(() => {
        const el = document.querySelector('textarea[placeholder="输入 / 查看快捷命令"]');
        return {
          value: el instanceof HTMLTextAreaElement ? el.value : null,
          focused: el === document.activeElement
        };
      });
      if (sideSlashCheck.value !== "" || !sideSlashCheck.focused) {
        throw new Error(`执行 /side 指令后 Composer 未清空或未保持焦点: ${JSON.stringify(sideSlashCheck)}`);
      }

      // 8d. Side Chat 输入框语义标签、IME 防误提交、自动滚动到底部与顶栏清空重置 (#66)
      const sideInput = sideDrawer.locator('input[aria-label="输入侧边追问"]');
      await sideInput.waitFor({ state: "visible", timeout: 3_000 });
      await sideInput.fill("zhuyin-draft");
      await sideInput.evaluate((el) => {
        el.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            keyCode: 229,
            isComposing: true,
            bubbles: true,
            cancelable: true
          })
        );
      });
      await page.waitForTimeout(120);
      if ((await sideInput.inputValue()) !== "zhuyin-draft") {
        throw new Error("Side Chat 在 IME isComposing 期间按 Enter 误清除了输入草稿");
      }

      // 逐轮提交多条支线问题，待每轮完成再发下一轮，验证列表溢出后自动滚动至底部且顶栏出现清空按钮
      for (const [idx, followUp] of [
        "Follow-up side verification #2: summarize workspace rules",
        "Follow-up side verification #3: verify checkpoint isolation",
        "Follow-up side verification #4: confirm read-only main context",
        "Follow-up side verification #5: confirm auto-scroll reaches bottom"
      ].entries()) {
        await sideInput.fill(followUp);
        await sideInput.press("Enter");
        await sideDrawer.getByText(followUp, { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        const expectedCount = (idx + 2) * 2;
        await page.waitForFunction(
          (minCount) => {
            const list = document.querySelector('[data-testid="side-chat-messages"]');
            const clearBtn = document.querySelector('button[aria-label="清空侧边对话"]');
            if (!list || !clearBtn) return false;
            return list.children.length >= minCount && !list.textContent?.includes("思考中...");
          },
          expectedCount,
          { timeout: 20_000 }
        );
      }
      await page.waitForTimeout(350);
      const sideScrollMetrics = await sideDrawer.locator('[data-testid="side-chat-messages"]').evaluate((el) => ({
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight
      }));
      if (
        sideScrollMetrics.scrollHeight > sideScrollMetrics.clientHeight &&
        sideScrollMetrics.scrollTop + sideScrollMetrics.clientHeight < sideScrollMetrics.scrollHeight - 40
      ) {
        throw new Error(`Side Chat 新消息/流式更新后未自动滚动到底部: ${JSON.stringify(sideScrollMetrics)}`);
      }
      const sideFilledLightScreenshot = await snap(page, "08d-sidechat-filled-light.png");
      await page.locator('button[title="切换到深色主题"]').click();
      await page.waitForTimeout(200);
      const sideFilledDarkScreenshot = await snap(page, "08e-sidechat-filled-dark.png");
      await page.locator('button[title="切换到浅色主题"]').click();
      await page.waitForTimeout(200);

      const clearSideBtn = sideDrawer.locator('button[aria-label="清空侧边对话"]');
      await clearSideBtn.click();
      await sideDrawer
        .getByText("随时发起临时查证或追问，不会干扰当前主任务线程。")
        .waitFor({ state: "visible", timeout: 3_000 });
      if ((await clearSideBtn.count()) !== 0) {
        throw new Error("点击 Clear side chat 后未隐藏清空按钮");
      }

      // 8e. Issue #69 (情形 B)：Side Chat 打开且 rightInspectorOpen=true 时，ContextRingGauge 提示需按实际可见态展示
      // "Click to open Context Inspector"，且单击 ContextRingGauge / LeftSidebar 开关 / 顶栏展开按钮均立即关闭 Side Chat 并切回 RightInspector
      const ringGauge = page.getByTestId("context-ring-gauge");
      const ringLabelWhileSideChat = (await ringGauge.getAttribute("aria-label")) ?? "";
      if (
        !ringLabelWhileSideChat.includes("点击展开上下文检视") ||
        ringLabelWhileSideChat.includes("点击收起上下文检视")
      ) {
        throw new Error(`Side Chat 打开时 ContextRingGauge aria-label 未按实际可见态更新: ${ringLabelWhileSideChat}`);
      }
      await ringGauge.click();
      await sideDrawer.waitFor({ state: "hidden", timeout: 3_000 });
      const rightInspector = page.locator('aside[aria-label="右侧检查器"]');
      await rightInspector.waitFor({ state: "visible", timeout: 3_000 });
      const ringLabelAfterSwitch = (await ringGauge.getAttribute("aria-label")) ?? "";
      if (!ringLabelAfterSwitch.includes("点击收起上下文检视")) {
        throw new Error(`切回 RightInspector 后 ContextRingGauge aria-label 未更新: ${ringLabelAfterSwitch}`);
      }

      await page.locator('button[title="打开侧边对话 (Ctrl+;)"]').click();
      await sideDrawer.waitFor({ state: "visible", timeout: 3_000 });
      await page.locator('aside[aria-label="左侧导航栏"] button[title="打开/关闭右侧检查器"]').click();
      await sideDrawer.waitFor({ state: "hidden", timeout: 3_000 });
      await rightInspector.waitFor({ state: "visible", timeout: 3_000 });

      await page.locator('button[title="打开侧边对话 (Ctrl+;)"]').click();
      await sideDrawer.waitFor({ state: "visible", timeout: 3_000 });
      await page.getByRole("button", { name: "展开右侧检查器", exact: true }).click();
      await sideDrawer.waitFor({ state: "hidden", timeout: 3_000 });
      await rightInspector.waitFor({ state: "visible", timeout: 3_000 });
      const switchInspectorScreenshot = await snap(page, "08f-sidechat-switch-to-inspector.png");

      return {
        screenshot,
        telemetry,
        sideSlashCheck,
        sideScrollMetrics,
        sideFilledLightScreenshot,
        sideFilledDarkScreenshot,
        switchInspectorScreenshot,
        terminalLight,
        terminalResized,
        terminalDark,
        terminalDragged,
        darkScreenshot,
        terminalLightScreenshot,
        multiTerminalLightScreenshot
      };
    });

    // 9. 1024x768 紧凑屏布局审计
    await runScenario(scenarios, "09-compact-1024", async () => {
      // 收起 Files 与 Side Chat 浮层，专注检视 1024x768 三栏紧凑布局自适应效果
      if (await page.locator('section[aria-label="文件浏览"]').isVisible().catch(() => false)) {
        await page.locator('section[aria-label="文件浏览"] button[aria-label="关闭文件浏览"]').click();
      }
      if (await page.locator('aside[aria-label="侧边对话抽屉"]').isVisible().catch(() => false)) {
        await page.locator('aside[aria-label="侧边对话抽屉"] button[aria-label="收起侧边对话"]').click();
      }
      await page.setViewportSize({ width: 1024, height: 768 });
      await page.waitForTimeout(400);

      // Issue #39：1024px 紧凑屏折叠态下，顶栏内只能有唯一 1 个 Expand left sidebar（及对称的 Expand right inspector）
      const expandLeftBtn = page.getByRole("button", { name: "展开左侧导航栏", exact: true });
      const expandRightBtn = page.getByRole("button", { name: "展开右侧检查器", exact: true });
      const expandLeftCount = await expandLeftBtn.count();
      const expandRightCount = await expandRightBtn.count();
      if (expandLeftCount !== 1) {
        throw new Error(`1024px 紧凑屏 Expand left sidebar 按钮数量应为 1，实际为 ${expandLeftCount}`);
      }
      if (expandRightCount !== 1) {
        throw new Error(`1024px 紧凑屏 Expand right inspector 按钮数量应为 1，实际为 ${expandRightCount}`);
      }

      const [headerBox, leftToggleBox, rightToggleBox] = await Promise.all([
        page.locator("main > header").boundingBox(),
        expandLeftBtn.boundingBox(),
        expandRightBtn.boundingBox()
      ]);
      if (!headerBox || !leftToggleBox || !rightToggleBox) {
        throw new Error(`紧凑屏顶栏或展开按钮边界不可见: ${JSON.stringify({ headerBox, leftToggleBox, rightToggleBox })}`);
      }
      const leftInsideHeaderY =
        leftToggleBox.y >= headerBox.y - 0.5 &&
        leftToggleBox.y + leftToggleBox.height <= headerBox.y + headerBox.height + 0.5;
      const rightInsideHeaderY =
        rightToggleBox.y >= headerBox.y - 0.5 &&
        rightToggleBox.y + rightToggleBox.height <= headerBox.y + headerBox.height + 0.5;
      const leftCenterY = leftToggleBox.y + leftToggleBox.height / 2;
      const rightCenterY = rightToggleBox.y + rightToggleBox.height / 2;
      if (!leftInsideHeaderY || !rightInsideHeaderY || Math.abs(leftCenterY - rightCenterY) > 1.5) {
        throw new Error(
          `紧凑屏左右展开按钮未完全对齐在顶栏内: ${JSON.stringify({ headerBox, leftToggleBox, rightToggleBox })}`
        );
      }

      const [leftTitle, leftAria, rightTitle, rightAria] = await Promise.all([
        expandLeftBtn.getAttribute("title"),
        expandLeftBtn.getAttribute("aria-label"),
        expandRightBtn.getAttribute("title"),
        expandRightBtn.getAttribute("aria-label")
      ]);
      if (
        leftTitle !== "展开左侧导航栏" ||
        leftAria !== "展开左侧导航栏" ||
        rightTitle !== "展开右侧检查器" ||
        rightAria !== "展开右侧检查器"
      ) {
        throw new Error(
          `顶栏展开按钮缺少完整 title/aria-label: ${JSON.stringify({ leftTitle, leftAria, rightTitle, rightAria })}`
        );
      }

      // 验证点击唯一按钮可滑出覆盖式导航抽屉，点击遮罩可正常收起
      await expandLeftBtn.click();
      await page.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 5_000 });
      await page.locator('button[aria-label="关闭紧凑导航栏"]').click();
      await page.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "hidden", timeout: 5_000 });
      if ((await expandLeftBtn.count()) !== 1) {
        throw new Error("紧凑屏抽屉收起后 Expand left sidebar 数量应恢复为 1");
      }

      // Issue #21：Verbose 密度下 write_file 工具参数长行在 1024 宽必须保留可见横滑并可滚到行尾。
      // 场景 08 已按 Ctrl+O 从 normal 切到 verbose；这里读取主对话区 data-view-density 确认，避免隐式依赖。
      const mainCol = page.locator('[data-testid="main-conversation-column"]');
      const densityText = (await mainCol.getAttribute("data-view-density"))?.trim().toLowerCase() ?? "";
      if (densityText !== "verbose") {
        // normal -> verbose 一次；summary -> normal -> verbose 两次
        await page.keyboard.press("Control+KeyO");
        if (((await mainCol.getAttribute("data-view-density"))?.trim().toLowerCase() ?? "") !== "verbose") {
          await page.keyboard.press("Control+KeyO");
        }
      }
      const verboseCapsule = page.locator("span.font-code", { hasText: /^write_file$/ }).first();
      await verboseCapsule.waitFor({ state: "visible", timeout: 8_000 });
      const verboseLongLineChecks = await assertLongLinePresScrollable(page, "09-compact-1024 verbose");
      const verboseOverflowing = verboseLongLineChecks.filter((c) => c.overflows && !c.wraps);
      if (verboseOverflowing.length === 0) {
        throw new Error(
          `Verbose 工具参数应存在不折行长行用于横滑校验: ${JSON.stringify(verboseLongLineChecks.map((c) => c.sample))}`
        );
      }
      // 滚到 write_file 参数行尾并截图，供多模态自审确认 Prompt 后半段可读
      await page.evaluate(() => {
        const pres = Array.from(document.querySelectorAll("pre")).filter(
          (el) => el.scrollWidth > el.clientWidth + 1
        );
        for (const pre of pres) pre.scrollLeft = pre.scrollWidth;
        pres[0]?.scrollIntoView({ block: "center" });
      });
      await page.waitForTimeout(200);
      const verboseScrolledScreenshot = await snap(page, "09b-verbose-params-scrolled-end.png");

      const telemetry = await collectDomTelemetry(page);
      const screenshot = await snap(page, "09-compact-1024.png");

      // Issue #145：1024x768 紧凑视口下同时打开文件浏览与 Diff 审查并切至空会话欢迎页，确认图标与标题完整可见不被顶部裁切
      const closeTerminalBtn = page.locator('section[aria-label="终端"] button[aria-label="关闭终端"]');
      if (await closeTerminalBtn.isVisible().catch(() => false)) {
        await closeTerminalBtn.click();
        await page.locator('section[aria-label="终端"]').waitFor({ state: "hidden", timeout: 5_000 });
      }
      await expandLeftBtn.click();
      const compactLeftNav = page.locator('aside[aria-label="左侧导航栏"]');
      await compactLeftNav.waitFor({ state: "visible", timeout: 5_000 });
      await compactLeftNav.locator('button:has-text("新建对话")').click();
      const closeLeftOverlay = page.locator('button[aria-label="关闭紧凑导航栏"]');
      if (await closeLeftOverlay.isVisible().catch(() => false)) {
        await closeLeftOverlay.click();
      }
      await compactLeftNav.waitFor({ state: "hidden", timeout: 5_000 });

      await expandRightBtn.click();
      const compactInspector = page.locator('aside[aria-label="右侧检查器"]');
      await compactInspector.waitFor({ state: "visible", timeout: 5_000 });
      const compactFilesBtn = compactInspector.locator('button[title="打开/关闭文件浏览"]');
      const compactDiffBtn = compactInspector.locator('button[title="打开/关闭 Diff 审查"]');
      if ((await compactFilesBtn.getAttribute("aria-pressed")) !== "true") {
        await compactFilesBtn.click();
      }
      if ((await compactDiffBtn.getAttribute("aria-pressed")) !== "true") {
        await compactDiffBtn.click();
      }
      await page.locator('button[aria-label="关闭紧凑检查器"]').click();
      await compactInspector.waitFor({ state: "hidden", timeout: 5_000 });
      await page.waitForTimeout(300);

      await page.locator('section[aria-label="文件浏览"]').waitFor({ state: "visible", timeout: 5_000 });
      await page.locator('section[aria-label="Diff 审查"]').waitFor({ state: "visible", timeout: 5_000 });
      const compactEmptyDiffHeaderCheck = await assertDiffHeaderSingleLine(
        page,
        "09-compact-1024-empty-welcome-diff"
      );

      const assertWelcomeTopVisible = async (label) => {
        const welcomeCheck = await page.evaluate(() => {
          const mainCol = document.querySelector('[data-testid="main-conversation-column"]');
          const viewport = mainCol?.querySelector(".overflow-y-auto");
          const welcome = document.querySelector('[data-testid="empty-session-welcome"]');
          const icon = document.querySelector('[data-testid="empty-session-welcome-icon"]');
          const heading = welcome?.querySelector("h1");
          const vRect = viewport?.getBoundingClientRect();
          const iRect = icon?.getBoundingClientRect();
          const hRect = heading?.getBoundingClientRect();
          return {
            found: Boolean(viewport && welcome && icon && heading),
            scrollTop: viewport ? Math.round(viewport.scrollTop) : -1,
            headingText: (heading?.textContent || "").trim(),
            viewportRect: vRect
              ? { top: Math.round(vRect.top), bottom: Math.round(vRect.bottom), height: Math.round(vRect.height) }
              : null,
            iconRect: iRect
              ? { top: Math.round(iRect.top), bottom: Math.round(iRect.bottom), height: Math.round(iRect.height) }
              : null,
            headingRect: hRect
              ? { top: Math.round(hRect.top), bottom: Math.round(hRect.bottom), height: Math.round(hRect.height) }
              : null,
            iconVisible: Boolean(vRect && iRect && iRect.top >= vRect.top - 1 && iRect.bottom <= vRect.bottom + 1),
            headingVisible: Boolean(
              vRect && iRect && hRect && hRect.top >= iRect.bottom - 1 && hRect.bottom <= vRect.bottom + 1
            )
          };
        });
        if (
          !welcomeCheck.found ||
          welcomeCheck.scrollTop !== 0 ||
          welcomeCheck.headingText !== "今天想一起完成什么？" ||
          !welcomeCheck.iconVisible ||
          !welcomeCheck.headingVisible
        ) {
          throw new Error(`${label}: 1024x768 空会话欢迎页顶部可见性校验失败: ${JSON.stringify(welcomeCheck)}`);
        }
        return welcomeCheck;
      };

      const compactEmptyWelcomeCheck = await assertWelcomeTopVisible("09-compact-1024-empty-welcome");
      const emptyWelcomeScreenshot = await snap(page, "09c-compact-1024-empty-welcome.png");

      // 叠加终端进一步压缩主视口高度，确认欢迎页顶部仍不溢出裁切且 scrollTop 保持 0
      await page.keyboard.press("Control+`");
      await page.locator('section[aria-label="终端"]').waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(250);
      const compactEmptyWelcomeWithTerminalCheck = await assertWelcomeTopVisible(
        "09-compact-1024-empty-welcome-with-terminal"
      );
      await page.keyboard.press("Control+`");
      await page.locator('section[aria-label="终端"]').waitFor({ state: "hidden", timeout: 5_000 });

      // 清理临时开启的文件与 Diff 面板
      await page.locator('section[aria-label="Diff 审查"] button[aria-label="关闭 Diff 审查"]').click();
      await page.locator('section[aria-label="文件浏览"] button[aria-label="关闭文件浏览"]').click();

      return {
        screenshot,
        emptyWelcomeScreenshot,
        verboseScrolledScreenshot,
        telemetry,
        verboseLongLineChecks,
        compactEmptyDiffHeaderCheck,
        compactEmptyWelcomeCheck,
        compactEmptyWelcomeWithTerminalCheck,
        compactToggleCheck: { expandLeftCount, expandRightCount, headerBox, leftToggleBox, rightToggleBox }
      };
    });

    // 10. 刷新事件回放验证 + Control Plane 网关与 Routines 弹窗（含编辑/启停/Webhook URL 与开关校验 #77）
    await runScenario(scenarios, "10-web-control-plane-routines", async () => {
      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator("main").waitFor({ state: "visible", timeout: 10_000 });
        await page.waitForFunction(
          () =>
            document
              .querySelector('[data-testid="context-ring-gauge"]')
              ?.getAttribute("aria-label")
              ?.startsWith("上下文："),
          undefined,
          { timeout: 15_000 }
        );
        await page.waitForTimeout(300);
        if (!await page.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false)) {
          await page.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }

        // 打开 Routines 弹窗：校验 Webhook 默认关闭、关闭重开不沿用上次勾选，以及列表触发器标记与提示词摘要（Issue #47）
        const routinesBtn = page.locator('aside[aria-label="左侧导航栏"] button:has-text("例行任务")');
        await routinesBtn.click();
        const dialog = page.locator('div[role="dialog"][aria-label="后台例行任务与自动化"]');
        await dialog.waitFor({ state: "visible" });

        const webhookCheckbox = dialog.getByLabel("启用 Webhook 触发");
        if (await webhookCheckbox.isChecked()) {
          throw new Error("新建 Routine 表单中 Enable Webhook Trigger 应默认不勾选");
        }

        // 勾选后关闭再重开，默认值必须恢复未勾选
        await webhookCheckbox.check();
        if (!(await webhookCheckbox.isChecked())) {
          throw new Error("Enable Webhook Trigger 勾选后未生效");
        }
        await closeAnyModal(page);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });
        await routinesBtn.click();
        await dialog.waitFor({ state: "visible" });
        if (await webhookCheckbox.isChecked()) {
          throw new Error("关闭 Routines 弹窗再打开后，Enable Webhook Trigger 应恢复默认不勾选");
        }

        // 1) 未勾选 Webhook 创建一条 Routine：列表无 webhook on 标记且有提示词摘要
        await dialog.locator('input[aria-label="例行任务名称"]').fill("E2E Morning Check");
        await dialog.locator('textarea[aria-label="例行任务提示词"]').fill("Check repository health");
        await dialog.locator('button:has-text("添加例行任务")').click();
        const morningRow = dialog.locator('[data-testid^="routine-item-"]', { hasText: "E2E Morning Check" });
        await morningRow.waitFor({ state: "visible", timeout: 8_000 });
        if ((await morningRow.locator('[data-testid="routine-webhook-badge"]').count()) > 0) {
          throw new Error("未开启 Webhook 的 Routine 列表行不应显示 webhook on 标记");
        }
        const morningPrompt = (await morningRow.locator('[data-testid="routine-prompt-summary"]').textContent()) || "";
        if (!morningPrompt.includes("Check repository health")) {
          throw new Error(`Routine 列表行未显示提示词摘要: ${morningPrompt}`);
        }

        // 2) 显式勾选 Webhook 再创建一条 Routine：列表显示 webhook on 标记、Webhook URL 与提示词摘要，且表单重置为未勾选
        await webhookCheckbox.check();
        await dialog.locator('input[aria-label="例行任务名称"]').fill("E2E Webhook Triggered");
        await dialog.locator('textarea[aria-label="例行任务提示词"]').fill("Trigger CI check on external POST");
        await dialog.locator('button:has-text("添加例行任务")').click();
        const webhookRow = dialog.locator('[data-testid^="routine-item-"]', { hasText: "E2E Webhook Triggered" });
        await webhookRow.waitFor({ state: "visible", timeout: 8_000 });
        const badgeText = (await webhookRow.locator('[data-testid="routine-webhook-badge"]').textContent()) || "";
        if (!badgeText.includes("Webhook 已启用")) {
          throw new Error(`开启 Webhook 的 Routine 列表行应显示 webhook on 标记，实际为: ${badgeText}`);
        }
        const webhookPrompt = (await webhookRow.locator('[data-testid="routine-prompt-summary"]').textContent()) || "";
        if (!webhookPrompt.includes("Trigger CI check on external POST")) {
          throw new Error(`Webhook Routine 列表行未显示提示词摘要: ${webhookPrompt}`);
        }
        if (await webhookCheckbox.isChecked()) {
          throw new Error("成功添加 Routine 后，Enable Webhook Trigger 应重置为默认不勾选");
        }

        const routineListRes = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: "e2e-routine-list", method: "routine.list", params: {} })
        });
        const routineListJson = await routineListRes.json();
        const routinesSaved = Array.isArray(routineListJson.result) ? routineListJson.result : [];
        const savedMorning = routinesSaved.find((r) => r.name === "E2E Morning Check");
        const savedWebhook = routinesSaved.find((r) => r.name === "E2E Webhook Triggered");
        if (!savedMorning || savedMorning.webhookEnabled !== false) {
          throw new Error(`未勾选 Webhook 提交后后端 webhookEnabled 应为 false，实际: ${JSON.stringify(savedMorning)}`);
        }
        if (!savedWebhook || savedWebhook.webhookEnabled !== true) {
          throw new Error(`勾选 Webhook 提交后后端 webhookEnabled 应为 true，实际: ${JSON.stringify(savedWebhook)}`);
        }

        // 3) Webhook URL 展示与一键复制验证 (#77 / #246 云端不含 workspaceId)
        const webhookUrlCode = webhookRow.locator('[data-testid="routine-webhook-url"]');
        const displayedUrl = ((await webhookUrlCode.textContent()) || "").trim();
        if (!displayedUrl.includes(`/webhooks/${savedWebhook.id}`) || displayedUrl.includes("workspaceId=")) {
          throw new Error(`Webhook URL 展示格式异常: ${displayedUrl}`);
        }
        await webhookRow.getByRole("button", { name: "复制 E2E Webhook Triggered 的 Webhook URL" }).click();
        await webhookRow.getByText("已复制", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });

        // 4) 编辑 E2E Morning Check 并校验同 ID 原地更新 (#77)
        await morningRow.getByRole("button", { name: "编辑例行任务 E2E Morning Check" }).click();
        await dialog.locator('textarea[aria-label="例行任务提示词"]').fill("Check repository health daily");
        await dialog.getByRole("button", { name: "保存修改" }).click();
        await morningRow
          .locator('[data-testid="routine-prompt-summary"]', { hasText: "Check repository health daily" })
          .waitFor({ state: "visible", timeout: 5_000 });
        if ((await morningRow.getAttribute("data-testid")) !== `routine-item-${savedMorning.id}`) {
          throw new Error("编辑保存 Routine 后 ID 不应发生变更");
        }

        // 5) 暂停 E2E Webhook Triggered -> 展示 paused 徽章且 Webhook 返回 403；关闭 Webhook 的 E2E Morning Check 也返回 403；恢复后返回 200 (#77)
        await webhookRow.getByRole("button", { name: "暂停例行任务 E2E Webhook Triggered" }).click();
        await webhookRow.locator('[data-testid="routine-paused-badge"]').waitFor({ state: "visible", timeout: 5_000 });

        const pausedHookRes = await fetch(`${controlPlaneUrl}/webhooks/${savedWebhook.id}`, { method: "POST" });
        if (pausedHookRes.status !== 403) {
          throw new Error(`暂停态 Routine 的 Webhook 必须返回 403，实际: ${pausedHookRes.status}`);
        }
        const disabledHookRes = await fetch(`${controlPlaneUrl}/webhooks/${savedMorning.id}`, { method: "POST" });
        if (disabledHookRes.status !== 403) {
          throw new Error(`未勾选 Webhook 的 Routine 必须返回 403，实际: ${disabledHookRes.status}`);
        }

        await webhookRow.getByRole("button", { name: "启用例行任务 E2E Webhook Triggered" }).click();
        await webhookRow.locator('[data-testid="routine-paused-badge"]').waitFor({ state: "hidden", timeout: 5_000 });

        const screenshot = await snap(page, "10-web-control-plane-routines.png");
        await closeAnyModal(page);

        const resumedHookRes = await fetch(`${controlPlaneUrl}/webhooks/${savedWebhook.id}`, { method: "POST" });
        if (!resumedHookRes.ok) {
          throw new Error(`恢复启用且开启 Webhook 后 POST 触发应成功，实际 HTTP ${resumedHookRes.status}`);
        }
        const resumedHookJson = await resumedHookRes.json();
        if (!resumedHookJson?.ok || !resumedHookJson?.sessionId) {
          throw new Error(`恢复后的 Webhook 触发返回值异常: ${JSON.stringify(resumedHookJson)}`);
        }
        for (let i = 0; i < 20; i += 1) {
          const detailRes = await fetch(`${controlPlaneUrl}/rpc`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${e2eAuth.accessToken}`
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: `e2e-hook-sess-${i}`,
              method: "session.get",
              params: { sessionId: resumedHookJson.sessionId }
            })
          });
          const detailJson = await detailRes.json();
          if (detailJson?.result?.session?.status && detailJson.result.session.status !== "running") {
            break;
          }
          await page.waitForTimeout(100);
        }
        await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "e2e-hook-sess-cleanup",
            method: "session.delete",
            params: { sessionId: resumedHookJson.sessionId }
          })
        });

        // 校验 Control Plane 网关健康接口与 RPC 代理转发
        const cpHealthRes = await fetch(`${controlPlaneUrl}/health`);
        if (!cpHealthRes.ok) {
          throw new Error(`Control Plane /health 返回 HTTP ${cpHealthRes.status}`);
        }
        const cpHealth = await cpHealthRes.json();

        // 校验未携带凭证时中控网关严格拒绝 (401)
        const unauthRpcRes = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: "e2e-cp-unauth", method: "session.list", params: {} })
        });
        if (unauthRpcRes.status !== 401) {
          throw new Error(`未认证请求 Control Plane /rpc 应返回 401，实际为 ${unauthRpcRes.status}`);
        }

        const rpcRes = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: "e2e-cp-1", method: "session.list", params: {} })
        });
        if (!rpcRes.ok) {
          throw new Error(`Control Plane /rpc 代理返回 HTTP ${rpcRes.status}`);
        }
        const rpcJson = await rpcRes.json();
        if (rpcJson.error) {
          throw new Error(`Control Plane /rpc 返回 JSON-RPC 错误: ${JSON.stringify(rpcJson.error)}`);
        }
        return { screenshot, controlPlaneHealth: cpHealth };
      } finally {
        await closeAnyModal(page).catch(() => {});
      }
    });

    // 10b. Routines 非法 Cron 拦截（前端行内报错 + 协议 -32602 拒绝 + 网关存活）
    await runScenario(scenarios, "10b-routines-invalid-cron", async () => {
      let routineUpsertCalls = 0;
      const onRequest = (req) => {
        if (req.url().endsWith("/rpc") && req.postData()?.includes('"routine.upsert"')) {
          routineUpsertCalls += 1;
        }
      };
      page.on("request", onRequest);
      try {
        await page.locator('aside[aria-label="左侧导航栏"] button:has-text("例行任务")').click();
        const dialog = page.locator('div[role="dialog"][aria-label="后台例行任务与自动化"]');
        await dialog.waitFor({ state: "visible", timeout: 8_000 });
        if (await dialog.getByLabel("启用 Webhook 触发").isChecked()) {
          throw new Error("非法 Cron 场景打开 Routines 弹窗时，Enable Webhook Trigger 应默认不勾选");
        }

        await dialog.locator('input[aria-label="例行任务名称"]').fill("Invalid Cron Probe");
        const cronInput = dialog.locator('input[aria-label="Cron 表达式"]');
        await cronInput.fill("not a cron at all");
        await dialog.locator('textarea[aria-label="例行任务提示词"]').fill("Should be blocked");
        await dialog.locator('button:has-text("添加例行任务")').click();

        const cronErr = dialog.locator('[data-testid="routine-cron-error"]');
        await cronErr.waitFor({ state: "visible", timeout: 5_000 });
        const cronErrText = (await cronErr.textContent()) || "";
        if (
          !cronErrText.includes("Cron 表达式格式无效") ||
          !cronErrText.includes("0 9 * * *") ||
          cronErrText.includes("Invalid cron expression")
        ) {
          throw new Error(`非法 Cron 错误提示内容异常: ${cronErrText}`);
        }
        if (/configuration entry|illegal characters|CronPattern/i.test(cronErrText)) {
          throw new Error(`非法 Cron 错误提示不得直接暴露底层 croner 原文: ${cronErrText}`);
        }
        const layoutCheck = await dialog.evaluate((dlg) => {
          const nameLabel = dlg.querySelector('label[for="routine-name-input"]');
          const cronLabel = dlg.querySelector('label[for="routine-cron-input"]');
          const promptLabel = dlg.querySelector('label[for="routine-prompt-input"]');
          const nameEl = dlg.querySelector('input[aria-label="例行任务名称"]');
          const cronEl = dlg.querySelector('input[aria-label="Cron 表达式"]');
          const promptEl = dlg.querySelector('textarea[aria-label="例行任务提示词"]');
          const errEl = dlg.querySelector('[data-testid="routine-cron-error"]');
          if (!nameLabel || !cronLabel || !promptLabel || !nameEl || !cronEl || !promptEl || !errEl) return null;
          const nameRect = nameEl.getBoundingClientRect();
          const cronRect = cronEl.getBoundingClientRect();
          const promptRect = promptEl.getBoundingClientRect();
          const errRect = errEl.getBoundingClientRect();
          const labelVisible = (el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          return {
            labelsValid:
              labelVisible(nameLabel) &&
              labelVisible(cronLabel) &&
              labelVisible(promptLabel) &&
              nameLabel.textContent?.trim() === "任务名称" &&
              cronLabel.textContent?.trim() === "定时 Cron（可选）" &&
              promptLabel.textContent?.trim() === "任务提示词",
            topAligned: Math.abs(nameRect.top - cronRect.top) <= 1,
            heightAligned: Math.abs(nameRect.height - cronRect.height) <= 1,
            cronWidth: Math.round(cronRect.width),
            promptWidth: Math.round(promptRect.width),
            errWidth: Math.round(errRect.width),
            errOverflowsX: errEl.scrollWidth > errEl.clientWidth + 1,
            insideHalfGrid: Boolean(errEl.closest(".grid-cols-2"))
          };
        });
        if (
          !layoutCheck ||
          !layoutCheck.labelsValid ||
          !layoutCheck.topAligned ||
          !layoutCheck.heightAligned ||
          layoutCheck.insideHalfGrid ||
          layoutCheck.errOverflowsX ||
          layoutCheck.errWidth < layoutCheck.promptWidth - 2 ||
          layoutCheck.errWidth <= layoutCheck.cronWidth + 20
        ) {
          throw new Error(`非法 Cron 错误提示布局未占满表单宽度或破坏两列对齐: ${JSON.stringify(layoutCheck)}`);
        }
        if ((await dialog.locator("text=例行任务已添加。").count()) > 0) {
          throw new Error("非法 Cron 提交后不应展示 Routine added.");
        }
        if ((await dialog.locator("text=Invalid Cron Probe").count()) > 0) {
          throw new Error("非法 Cron 提交后不应将任务加入列表");
        }
        if (routineUpsertCalls > 0) {
          throw new Error(`前端校验未拦截非法 Cron，仍发出了 ${routineUpsertCalls} 次 routine.upsert RPC`);
        }

        const screenshot = await snap(page, "10b-routines-invalid-cron.png");

        // 修正为合法 Cron 后行内错误应立即消失
        await cronInput.fill("*/5 * * * *");
        await cronErr.waitFor({ state: "hidden", timeout: 3_000 });
        await closeAnyModal(page);

        // 校验协议层 -32602 拒绝且 Control Plane 网关仍健康存活
        const invalidRpcRes = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "e2e-cp-invalid-cron",
            method: "routine.upsert",
            params: {
              id: "rtn-e2e-invalid",
              name: "Invalid Cron Gateway Probe",
              prompt: "Should return -32602",
              scheduleCron: "not a cron at all",
              webhookEnabled: true,
              enabled: true,
              workspaceId: "default",
              lastStatus: "idle"
            }
          })
        });
        const invalidRpcJson = await invalidRpcRes.json();
        if (invalidRpcJson.error?.code !== -32602) {
          throw new Error(`routine.upsert 对非法 Cron 应返回 -32602，实际为: ${JSON.stringify(invalidRpcJson)}`);
        }

        await page.waitForTimeout(200);
        const cpAliveRes = await fetch(`${controlPlaneUrl}/health`);
        if (!cpAliveRes.ok) {
          throw new Error(`非法 Cron RPC 后 Control Plane /health 异常: HTTP ${cpAliveRes.status}`);
        }

        return { screenshot, cronErrText };
      } finally {
        page.off("request", onRequest);
        await closeAnyModal(page);
      }
    });

    // 10c. Built-in Browser 面板空态优先、导航/刷新/清除控制、iframe sandbox 隔离与双主题材质一致性（Issue #27 / #59）
    await runScenario(scenarios, "10c-builtin-browser-pane", async () => {
      const exampleMatcher = (url) => url.origin === "https://example.com";
      const probeUrl = `${webUrl}/__sandbox_probe.html`;
      let exampleRequestCount = 0;
      let probeHitCount = 0;
      const onExampleRequest = (req) => {
        if (req.url().startsWith("https://example.com")) {
          exampleRequestCount += 1;
        }
      };
      const exampleHandler = async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><html><body style='font-family:sans-serif;padding:16px'><h2>Example Preview</h2><p>Default sandboxed external preview.</p></body></html>"
        });
      };
      const probeHandler = async (route) => {
        probeHitCount += 1;
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html>
<html>
  <body style="font-family:sans-serif;padding:16px;color:#1f1e1d">
    <h2 style="margin:0 0 8px 0;font-size:15px">Same-Origin Sandbox Probe</h2>
    <p id="probe-result" style="font-family:monospace;font-size:12px">checking...</p>
    <script>
      let parentBlocked = false;
      let frameElementBlocked = false;
      try {
        void window.parent.document.title;
      } catch (_err) {
        parentBlocked = true;
      }
      try {
        if (window.frameElement) {
          window.frameElement.removeAttribute("sandbox");
        } else {
          frameElementBlocked = true;
        }
      } catch (_err) {
        frameElementBlocked = true;
      }
      document.getElementById("probe-result").textContent =
        "origin=" + window.origin +
        ";parentBlocked=" + parentBlocked +
        ";frameElementBlocked=" + frameElementBlocked;
    </script>
  </body>
</html>`
        });
      };

      page.on("request", onExampleRequest);
      await page.route(exampleMatcher, exampleHandler);
      await page.route(probeUrl, probeHandler);

      try {
        if (!(await page.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await page.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        if (!(await page.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          await page.locator('button[title="展开右侧检查器"]').click();
          await page.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
        }

        const toggleBtn = page.locator('button[title="打开/关闭内置浏览器 / noVNC"]');
        await toggleBtn.click();

        const browserPane = page.locator('section[aria-label="内置浏览器"]');
        await browserPane.waitFor({ state: "visible", timeout: 5_000 });

        const closeBtn = browserPane.getByRole("button", { name: /关闭内置浏览器/ });
        await closeBtn.waitFor({ state: "visible", timeout: 3_000 });
        const closeBtnAria = await closeBtn.getAttribute("aria-label");
        const closeBtnTitle = await closeBtn.getAttribute("title");
        if (closeBtnAria !== "关闭内置浏览器" || closeBtnTitle !== "关闭内置浏览器") {
          throw new Error(
            `Built-in Browser 关闭按钮缺少规范无障碍名称/title: aria=${closeBtnAria}, title=${closeBtnTitle}`
          );
        }

        const addressInput = browserPane.getByRole("textbox", { name: /浏览器地址/ });
        await addressInput.waitFor({ state: "visible", timeout: 3_000 });
        if ((await addressInput.getAttribute("type")) !== "url") {
          throw new Error("Built-in Browser 地址栏 input type 应为 url");
        }
        if ((await addressInput.getAttribute("aria-label")) !== "浏览器地址") {
          throw new Error("Built-in Browser 地址栏缺少 aria-label=\"Browser address\"");
        }
        const addressLabelInfo = await browserPane.evaluate((pane) => {
          const input = pane.querySelector('input[aria-label="浏览器地址"]');
          const id = input?.getAttribute("id") || "";
          const label = id ? pane.querySelector(`label[for="${id}"]`) : null;
          return {
            id,
            labelText: label?.textContent?.trim() ?? null,
            ariaInvalid: input?.getAttribute("aria-invalid") ?? null
          };
        });
        if (!addressLabelInfo.id || addressLabelInfo.labelText !== "浏览器地址" || addressLabelInfo.ariaInvalid !== "false") {
          throw new Error(`Built-in Browser 地址栏显式 label 或初始校验属性异常: ${JSON.stringify(addressLabelInfo)}`);
        }
        if ((await addressInput.inputValue()) !== "") {
          throw new Error(`Built-in Browser 首次打开地址栏应为空态，实际值: ${await addressInput.inputValue()}`);
        }

        // Issue #59：首次打开空态不应挂载 iframe 也不应自动请求 example.com
        await page.waitForTimeout(200);
        if (exampleRequestCount > 0) {
          throw new Error(`Built-in Browser 空态自动发起了 ${exampleRequestCount} 次外网 example.com 请求`);
        }
        if ((await browserPane.locator("iframe").count()) !== 0) {
          throw new Error("Built-in Browser 空态不应提前挂载 iframe");
        }
        const emptyState = browserPane.locator('[data-testid="browser-empty-state"]');
        await emptyState.waitFor({ state: "visible", timeout: 3_000 });
        const emptyStateText = (await emptyState.textContent()) ?? "";
        if (emptyStateText.includes("在上方地址栏输入") || emptyStateText.includes("已保护宿主会话与 Cookie")) {
          throw new Error(`Built-in Browser 空态仍存在教学或安全营销文案: ${emptyStateText}`);
        }
        await browserPane.locator('button[data-browser-preset="http://127.0.0.1:3000"]').waitFor({
          state: "visible",
          timeout: 3_000
        });

        const reloadBtn = browserPane.locator('button[aria-label="刷新页面"]');
        const clearBtn = browserPane.locator('button[aria-label="返回起始页"]');
        await reloadBtn.waitFor({ state: "visible", timeout: 3_000 });
        await clearBtn.waitFor({ state: "visible", timeout: 3_000 });
        if (!(await reloadBtn.isDisabled()) || !(await clearBtn.isDisabled())) {
          throw new Error("Built-in Browser 空态下刷新/返回空态按钮应为禁用状态");
        }

        const lightEmptyStyle = await browserPane.evaluate((pane) => {
          const vp = pane.querySelector('[data-testid="browser-viewport-container"]');
          const cs = vp ? getComputedStyle(vp) : null;
          return {
            hasBgWhiteClass: Boolean(pane.querySelector(".bg-white")),
            viewportBg: cs?.backgroundColor ?? null,
            colorScheme: cs?.colorScheme ?? null
          };
        });
        if (
          lightEmptyStyle.hasBgWhiteClass ||
          lightEmptyStyle.viewportBg !== "rgb(250, 249, 245)" ||
          lightEmptyStyle.colorScheme !== "light"
        ) {
          throw new Error(`Built-in Browser 浅色空态材质或 colorScheme 异常: ${JSON.stringify(lightEmptyStyle)}`);
        }

        const paneUnlabeledButtons = await browserPane.evaluate((pane) =>
          Array.from(pane.querySelectorAll("button"))
            .filter((btn) => {
              const rect = btn.getBoundingClientRect();
              if (rect.width === 0 || rect.height === 0) return false;
              const text = (btn.textContent || "").trim();
              const aria = (btn.getAttribute("aria-label") || "").trim();
              const title = (btn.getAttribute("title") || "").trim();
              return !text && !aria && !title;
            })
            .map((btn) => btn.outerHTML)
        );
        if (paneUnlabeledButtons.length > 0) {
          throw new Error(`Built-in Browser 面板存在无标签按钮: ${JSON.stringify(paneUnlabeledButtons)}`);
        }

        // 验证非法协议提交时触发无障碍错误关联，随后恢复正常导航
        await addressInput.fill("javascript:alert(1)");
        await browserPane.getByRole("button", { name: "前往", exact: true }).click();
        const alertEl = browserPane.getByRole("alert");
        await alertEl.waitFor({ state: "visible", timeout: 3_000 });
        const invalidDescribedBy = await addressInput.getAttribute("aria-describedby");
        const alertId = await alertEl.getAttribute("id");
        if ((await addressInput.getAttribute("aria-invalid")) !== "true" || !alertId || invalidDescribedBy !== alertId) {
          throw new Error(`Built-in Browser 非法 URL 错误无障碍关联异常: invalid=${await addressInput.getAttribute("aria-invalid")}, describedBy=${invalidDescribedBy}, alertId=${alertId}`);
        }
        if ((await browserPane.locator("iframe").count()) !== 0) {
          throw new Error("Built-in Browser 拦截非法协议后不应挂载 iframe");
        }

        // 导航到与工作台同源的探测页面，验证无 allow-same-origin 时确实无法访问宿主 DOM 或移除自身 sandbox
        await addressInput.fill(probeUrl);
        if ((await addressInput.getAttribute("aria-invalid")) !== "false") {
          throw new Error("Built-in Browser 重新输入合法 URL 后应清除 aria-invalid");
        }
        await browserPane.getByRole("button", { name: "前往", exact: true }).click();
        const iframe = browserPane.locator('iframe[title="内置浏览器"]');
        await iframe.waitFor({ state: "visible", timeout: 5_000 });
        const sandboxTokens = ((await iframe.getAttribute("sandbox")) || "")
          .split(/\s+/)
          .filter(Boolean);
        if (
          !sandboxTokens.includes("allow-scripts") ||
          !sandboxTokens.includes("allow-forms") ||
          sandboxTokens.includes("allow-same-origin")
        ) {
          throw new Error(`Built-in Browser iframe sandbox 存在不安全组合或缺失必要能力: ${JSON.stringify(sandboxTokens)}`);
        }
        await page.waitForFunction(
          (expected) =>
            document.querySelector('section[aria-label="内置浏览器"] iframe')?.getAttribute("src") === expected,
          probeUrl,
          { timeout: 5_000 }
        );
        const probeResultLocator = page
          .frameLocator('section[aria-label="内置浏览器"] iframe')
          .locator("#probe-result");
        await probeResultLocator.waitFor({ state: "visible", timeout: 8_000 });
        const probeText = ((await probeResultLocator.textContent()) || "").trim();
        if (probeText !== "origin=null;parentBlocked=true;frameElementBlocked=true") {
          throw new Error(`Built-in Browser 同源沙箱隔离未生效: "${probeText}"`);
        }

        // 校验刷新（Reload）功能可重新加载页面
        const hitsBeforeReload = probeHitCount;
        await reloadBtn.click();
        await page.waitForFunction(
          () => {
            const iframeEl = document.querySelector('section[aria-label="内置浏览器"] iframe');
            return Boolean(iframeEl);
          },
          undefined,
          { timeout: 5_000 }
        );
        await probeResultLocator.waitFor({ state: "visible", timeout: 8_000 });
        if (probeHitCount <= hitsBeforeReload) {
          throw new Error(`Built-in Browser 刷新按钮未触发重新加载 (${hitsBeforeReload} -> ${probeHitCount})`);
        }

        const telemetry = await collectDomTelemetry(page);
        if (telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`Built-in Browser 打开时存在无标签按钮: ${JSON.stringify(telemetry.unlabeledVisibleButtonsSample)}`);
        }
        if (telemetry.horizontalOverflowPx > 0 || !telemetry.composerVisible || !telemetry.composerUnobstructed) {
          throw new Error(`Built-in Browser 打开时页面布局异常: ${JSON.stringify(telemetry)}`);
        }
        const screenshot = await snap(page, "10c-builtin-browser-pane.png");

        // 切换深色主题验证 iframe colorScheme 跟随、返回空态与无纯白块材质一致性
        await page.locator('button[title="切换到深色主题"]').click();
        await page.waitForTimeout(200);
        const darkLoadedCheck = await browserPane.evaluate((pane) => {
          const iframeEl = pane.querySelector("iframe");
          const cs = iframeEl ? getComputedStyle(iframeEl) : null;
          return {
            hasBgWhiteClass: Boolean(pane.querySelector(".bg-white")),
            iframeBg: cs?.backgroundColor ?? null,
            iframeColorScheme: cs?.colorScheme ?? null
          };
        });
        if (
          darkLoadedCheck.hasBgWhiteClass ||
          darkLoadedCheck.iframeBg !== "rgb(28, 27, 25)" ||
          darkLoadedCheck.iframeColorScheme !== "dark"
        ) {
          throw new Error(`Built-in Browser 深色主题 iframe 样式异常: ${JSON.stringify(darkLoadedCheck)}`);
        }

        await clearBtn.click();
        await emptyState.waitFor({ state: "visible", timeout: 3_000 });
        if ((await browserPane.locator("iframe").count()) !== 0 || (await addressInput.inputValue()) !== "") {
          throw new Error("Built-in Browser 点击返回空态后未卸载 iframe 或清空地址栏");
        }
        const darkEmptyStyle = await browserPane.evaluate((pane) => {
          const vp = pane.querySelector('[data-testid="browser-viewport-container"]');
          const cs = vp ? getComputedStyle(vp) : null;
          return {
            hasBgWhiteClass: Boolean(pane.querySelector(".bg-white")),
            viewportBg: cs?.backgroundColor ?? null,
            colorScheme: cs?.colorScheme ?? null
          };
        });
        if (
          darkEmptyStyle.hasBgWhiteClass ||
          darkEmptyStyle.viewportBg !== "rgb(28, 27, 25)" ||
          darkEmptyStyle.colorScheme !== "dark"
        ) {
          throw new Error(`Built-in Browser 深色空态材质或 colorScheme 异常: ${JSON.stringify(darkEmptyStyle)}`);
        }

        const darkTelemetry = await collectDomTelemetry(page);
        if (!darkTelemetry.darkTheme || darkTelemetry.unlabeledVisibleButtonsCount > 0 || darkTelemetry.horizontalOverflowPx > 0) {
          throw new Error(`Built-in Browser 深色主题遥测异常: ${JSON.stringify(darkTelemetry)}`);
        }
        const darkScreenshot = await snap(page, "10d-builtin-browser-dark.png");
        await page.locator('button[title="切换到浅色主题"]').click();
        await page.waitForTimeout(150);

        // 1024x768 紧凑视口下打开 Built-in Browser 不应溢出或遮挡 Composer
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.waitForTimeout(250);
        const compactTelemetry = await collectDomTelemetry(page);
        if (
          compactTelemetry.unlabeledVisibleButtonsCount > 0 ||
          compactTelemetry.horizontalOverflowPx > 0 ||
          !compactTelemetry.composerVisible ||
          !compactTelemetry.composerUnobstructed
        ) {
          throw new Error(`Built-in Browser 1024x768 紧凑布局异常: ${JSON.stringify(compactTelemetry)}`);
        }
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(150);

        await closeBtn.click();
        await browserPane.waitFor({ state: "hidden", timeout: 3_000 });

        return {
          screenshot,
          darkScreenshot,
          telemetry,
          darkTelemetry,
          compactTelemetry,
          lightEmptyStyle,
          darkLoadedCheck,
          darkEmptyStyle,
          exampleRequestCount,
          probeHitCount,
          sandboxTokens,
          probeText
        };
      } finally {
        page.off("request", onExampleRequest);
        await page.unroute(exampleMatcher, exampleHandler).catch(() => {});
        await page.unroute(probeUrl, probeHandler).catch(() => {});
      }
    });

    // 10d. 沙箱遇验证码/登录时人工接管自动展示、无 VNC 退路、桌面切换与完成交还/取消流程（Issue #166）
    await runScenario(scenarios, "10d-human-takeover-flow", async () => {
      const rpc10d = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };
      const beforeSessions = await rpc10d("session.list", {}, "10d-before-list");
      const beforeSessionIds = new Set((beforeSessions || []).map((s) => s.id));
      const prevSessionId = await page.evaluate(() => {
        try {
          const raw = window.localStorage.getItem("tracking-harness:ui-prefs");
          return raw ? JSON.parse(raw).activeSessionId || null : null;
        } catch {
          return null;
        }
      });

      const resumePayloads = [];
      const onTakeoverRequest = (req) => {
        if (req.url().endsWith("/rpc") && req.postData()?.includes("session.resumeTakeover")) {
          try {
            const parsed = JSON.parse(req.postData() || "{}");
            resumePayloads.push(parsed.params ?? null);
          } catch {
            // 忽略非 JSON
          }
        }
      };
      page.on("request", onTakeoverRequest);

      try {
        if (!(await page.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await page.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        if (!(await page.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          await page.locator('button[title="展开右侧检查器"]').click();
          await page.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
        }

        const browserPane = page.locator('[data-testid="browser-takeover-pane"]');
        if (await browserPane.isVisible().catch(() => false)) {
          await page.locator('button[title="打开/关闭内置浏览器 / noVNC"]').click();
          await browserPane.waitFor({ state: "hidden", timeout: 3_000 });
        }

        const sidebar10d = page.locator('aside[aria-label="左侧导航栏"]');
        await sidebar10d.getByRole("button", { name: "新建对话", exact: true }).click();
        await page.waitForTimeout(200);

        // 1. 触发验证码接管：面板在原本关闭状态下必须自动弹出
        await sendPrompt(page, "[takeover] Verify captcha takeover handoff");
        await page
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });

        const reasonText = (await page.locator('[data-testid="takeover-reason-badge"]').textContent())?.trim();
        const urlText = (await page.locator('[data-testid="takeover-target-url"]').textContent())?.trim();
        if (reasonText !== "验证码" || urlText !== "https://example.com/login") {
          throw new Error(`人工接管上下文展示异常: reason=${reasonText}, url=${urlText}`);
        }
        if ((await page.locator('[data-testid="browser-empty-state"]').count()) > 0) {
          throw new Error("人工接管态下不得回退为内置浏览器普通空态");
        }
        if ((await page.locator('form[aria-label="浏览器导航栏"]').count()) > 0) {
          throw new Error("人工接管态下不得展示普通地址导航栏");
        }
        await page.locator('[data-testid="takeover-fallback-view"]').waitFor({ state: "visible", timeout: 5_000 });
        const guidanceText = (await page.locator('[data-testid="takeover-fallback-guidance"]').textContent())?.trim() || "";
        if (!guidanceText.includes("验证码")) {
          throw new Error(`无 VNC 退路缺少中文验证码原因: ${guidanceText}`);
        }
        if (guidanceText.includes("请按以下步骤接管") || guidanceText.includes("我已完成，交还 Agent")) {
          throw new Error(`人工接管回退卡片仍重复教学或按钮文案: ${guidanceText}`);
        }
        if (
          (await page.locator('[data-testid="inspector-takeover-alert"]').count()) > 0 ||
          (await page.locator('[data-testid="inspector-reopen-takeover-btn"]').count()) > 0
        ) {
          throw new Error("接管面板已打开时，右侧检查器不得再渲染重复接管提示或重开按钮");
        }

        // 2. 验证「浏览器画面」与「沙箱桌面」选项卡切换对等
        await page.locator('[data-testid="takeover-surface-desktop"]').click();
        const surfaceDesktop = await page
          .locator('[data-testid="browser-viewport-container"]')
          .getAttribute("data-takeover-surface");
        if (surfaceDesktop !== "desktop") {
          throw new Error(`切换沙箱桌面选项卡失败: data-takeover-surface=${surfaceDesktop}`);
        }
        await page.locator('[data-testid="takeover-surface-browser"]').click();
        const surfaceBrowser = await page
          .locator('[data-testid="browser-viewport-container"]')
          .getAttribute("data-takeover-surface");
        if (surfaceBrowser !== "browser") {
          throw new Error(`切回浏览器画面选项卡失败: data-takeover-surface=${surfaceBrowser}`);
        }

        // 3. 采集浅色与深色 After 截图并验证 DOM 遥测
        const telemetry = await collectDomTelemetry(page);
        if (telemetry.unlabeledVisibleButtonsCount > 0 || telemetry.horizontalOverflowPx > 0 || !telemetry.composerVisible) {
          throw new Error(`人工接管浅色态遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const screenshot = await snap(page, "10d-human-takeover-pane.png");

        await page.locator('button[title="切换到深色主题"]').click();
        await page.waitForTimeout(200);
        const darkTelemetry = await collectDomTelemetry(page);
        if (!darkTelemetry.darkTheme || darkTelemetry.unlabeledVisibleButtonsCount > 0 || darkTelemetry.horizontalOverflowPx > 0) {
          throw new Error(`人工接管深色态遥测异常: ${JSON.stringify(darkTelemetry)}`);
        }
        const darkScreenshot = await snap(page, "10d-human-takeover-dark.png");
        await page.locator('button[title="切换到浅色主题"]').click();
        await page.waitForTimeout(150);

        // 4. 点击右上角收起面板不得结束接管，并可通过输入框提示或右侧检查器单入口重开
        const closeTakeoverPaneBtn = page.locator('[data-testid="takeover-close-pane-btn"]');
        await closeTakeoverPaneBtn.click();
        await browserPane.waitFor({ state: "hidden", timeout: 3_000 });
        if (resumePayloads.length !== 0) {
          throw new Error(`仅收起接管面板不应发送 session.resumeTakeover: ${JSON.stringify(resumePayloads)}`);
        }
        const inspectorReopenBtn = page.locator('[data-testid="inspector-reopen-takeover-btn"]');
        await inspectorReopenBtn.waitFor({ state: "visible", timeout: 5_000 });
        if ((await inspectorReopenBtn.textContent())?.trim() !== "打开接管画面") {
          throw new Error(`收起接管面板后检查器重开按钮文案异常: ${await inspectorReopenBtn.textContent()}`);
        }
        if (
          (await page.locator('[data-testid="inspector-takeover-alert"]').count()) > 0 ||
          (await page.locator('[data-testid="inspector-desktop-takeover-btn"]').count()) > 0
        ) {
          throw new Error("收起接管面板后检查器不得再渲染多按钮接管提示卡");
        }
        await page.locator('[data-testid="composer-interrupt-guard"]').waitFor({ state: "visible", timeout: 5_000 });
        await page.locator('[data-testid="composer-reopen-takeover-btn"]').click();
        await page
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 5_000 });

        // 5. 点击「我已完成，交还 Agent」完成接管，自动收起面板并恢复空闲
        await page.locator('[data-testid="takeover-complete-btn"]').click();
        await page.waitForFunction(
          () => !document.querySelector('[data-testid="composer-interrupt-guard"]'),
          undefined,
          { timeout: 15_000 }
        );
        await browserPane.waitFor({ state: "hidden", timeout: 5_000 });
        if ((await page.locator('[data-testid="inspector-desktop-takeover-btn"]').count()) > 0) {
          throw new Error("非接管态恢复空闲后，右侧检查器不得常驻「接手沙箱桌面」按钮");
        }
        if (resumePayloads.length !== 1 || resumePayloads[0]?.resolution !== "resumed") {
          throw new Error(`交还 Agent 参数异常: ${JSON.stringify(resumePayloads)}`);
        }

        // 6. 触发登录接管并测试「取消接管」
        await sendPrompt(page, "[takeover:login] Verify login takeover cancel");
        await page
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        const loginReason = (await page.locator('[data-testid="takeover-reason-badge"]').textContent())?.trim();
        const loginUrl = (await page.locator('[data-testid="takeover-target-url"]').textContent())?.trim();
        if (loginReason !== "登录" || loginUrl !== "https://example.com/signin") {
          throw new Error(`登录接管上下文异常: reason=${loginReason}, url=${loginUrl}`);
        }
        await page.locator('[data-testid="takeover-cancel-btn"]').click();
        await page.waitForFunction(
          () => !document.querySelector('[data-testid="composer-interrupt-guard"]'),
          undefined,
          { timeout: 15_000 }
        );
        await browserPane.waitFor({ state: "hidden", timeout: 5_000 });
        if (resumePayloads.length !== 2 || resumePayloads[1]?.resolution !== "aborted") {
          throw new Error(`取消接管参数异常: ${JSON.stringify(resumePayloads)}`);
        }

        return {
          screenshot,
          darkScreenshot,
          telemetry,
          darkTelemetry,
          reasonText,
          urlText,
          loginReason,
          loginUrl,
          resumePayloads
        };
      } finally {
        page.off("request", onTakeoverRequest);
        try {
          const lightBtn = page.locator('button[title="切换到浅色主题"]');
          if (await lightBtn.isVisible().catch(() => false)) {
            await lightBtn.click();
          }
          await page.setViewportSize({ width: 1440, height: 900 });
          const browserPane = page.locator('[data-testid="browser-takeover-pane"]');
          if (await browserPane.isVisible().catch(() => false)) {
            await page.locator('button[title="打开/关闭内置浏览器 / noVNC"]').click().catch(() => {});
            await browserPane.waitFor({ state: "hidden", timeout: 3_000 }).catch(() => {});
          }
          if (prevSessionId) {
            const prevItem = page.locator(`aside[aria-label="左侧导航栏"] [data-session-id="${prevSessionId}"]`);
            if (await prevItem.isVisible().catch(() => false)) {
              await prevItem.click();
              await page.waitForTimeout(300);
            }
          }
          const afterSessions = await rpc10d("session.list", {}, "10d-after-list").catch(() => []);
          for (const item of afterSessions || []) {
            if (!beforeSessionIds.has(item.id) && item.id !== prevSessionId) {
              await rpc10d("session.delete", { sessionId: item.id }, `10d-del-${item.id}`).catch(() => {});
            }
          }
        } catch {
          // 忽略场景收尾还原中的非致命异常
        }
      }
    });

    // 10e. 分屏与紧凑屏下 + 菜单 Connectors/Plugins 级联子菜单零裁切与完整键盘导航（Issue #52）
    await runScenario(scenarios, "10e-plus-submenu-split-and-kbd", async () => {
      const rpcCall = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const origSettings = await rpcCall("settings.get", {}, "plus-52-orig");
      const origMcpServers = origSettings?.mcpServers ?? [];
      const origPlugins = origSettings?.plugins ?? [];

      const assertSubmenuBounds = async (label, kind) => {
        const check = await page.evaluate((subKind) => {
          const conv = document.querySelector('[data-testid="main-conversation-column"]');
          const mainMenu = document.querySelector('[data-testid="composer-plus-menu"]');
          const subMenu = document.querySelector(`[data-testid="composer-plus-submenu-${subKind}"]`);
          const composer = document.querySelector('[data-testid="composer-capsule"]');
          const textarea = document.querySelector('[data-testid="composer-input"]');
          const sendBtn = document.querySelector('button[aria-label="发送消息"]');
          if (!conv || !mainMenu || !subMenu || !composer) {
            return {
              found: false,
              hasConv: Boolean(conv),
              hasMain: Boolean(mainMenu),
              hasSub: Boolean(subMenu),
              hasComposer: Boolean(composer)
            };
          }

          const convRect = conv.getBoundingClientRect();
          const mainRect = mainMenu.getBoundingClientRect();
          const subRect = subMenu.getBoundingClientRect();
          const composerRect = composer.getBoundingClientRect();
          const textareaRect = textarea ? textarea.getBoundingClientRect() : null;
          const sendRect = sendBtn ? sendBtn.getBoundingClientRect() : null;
          const hitInput = textareaRect
            ? document.elementFromPoint(textareaRect.left + 20, textareaRect.top + textareaRect.height / 2)
            : null;
          const hitSend = sendRect
            ? document.elementFromPoint(sendRect.left + sendRect.width / 2, sendRect.top + sendRect.height / 2)
            : null;
          const vw = window.innerWidth;
          const vh = window.innerHeight;

          const clippingAncestors = [];
          let cur = subMenu.parentElement;
          while (cur && cur !== document.documentElement) {
            const st = getComputedStyle(cur);
            if (["hidden", "clip"].includes(st.overflow) || ["hidden", "clip"].includes(st.overflowX) || ["hidden", "clip"].includes(st.overflowY)) {
              const r = cur.getBoundingClientRect();
              if (
                subRect.left < r.left - 0.5 ||
                subRect.right > r.right + 0.5 ||
                subRect.top < r.top - 0.5 ||
                subRect.bottom > r.bottom + 0.5
              ) {
                clippingAncestors.push({ tag: cur.tagName, testId: cur.getAttribute("data-testid"), rect: r });
              }
            }
            cur = cur.parentElement;
          }

          const items = Array.from(subMenu.querySelectorAll('button[role="menuitem"]')).map((btn) => {
            const r = btn.getBoundingClientRect();
            const spans = Array.from(btn.querySelectorAll("span"));
            const nameSpan = spans[0];
            const statusSpan = spans[spans.length - 1];
            const statusRect = statusSpan ? statusSpan.getBoundingClientRect() : r;
            const hitX = statusRect.left + statusRect.width / 2;
            const hitY = statusRect.top + statusRect.height / 2;
            const hitEl = document.elementFromPoint(hitX, hitY);
            return {
              text: (btn.textContent || "").trim(),
              statusText: (statusSpan?.textContent || "").trim(),
              insideSubMenu:
                r.left >= subRect.left - 0.5 &&
                r.right <= subRect.right + 0.5 &&
                statusRect.right <= subRect.right + 0.5,
              statusClickable: Boolean(hitEl && (btn === hitEl || btn.contains(hitEl))),
              highlighted: btn.getAttribute("data-highlighted") === "true"
            };
          });

          return {
            found: true,
            conversationWidthPx: Math.round(convRect.width),
            mainInConvColumn: conv.contains(mainMenu),
            subInConvColumn: conv.contains(subMenu),
            clippingAncestors,
            mainInViewport:
              mainRect.width > 0 &&
              mainRect.left >= 0 &&
              mainRect.top >= 0 &&
              mainRect.right <= vw + 0.5 &&
              mainRect.bottom <= vh + 0.5,
            subInViewport:
              subRect.width > 0 &&
              subRect.height > 0 &&
              subRect.left >= 0 &&
              subRect.top >= 0 &&
              subRect.right <= vw + 0.5 &&
              subRect.bottom <= vh + 0.5,
            subAboveComposer:
              subRect.bottom <= mainRect.bottom + 0.5 && subRect.bottom <= composerRect.top + 0.5,
            composerInputUnobstructed: Boolean(
              textarea && hitInput && (textarea === hitInput || textarea.contains(hitInput))
            ),
            sendBtnUnobstructed: Boolean(sendBtn && hitSend && (sendBtn === hitSend || sendBtn.contains(hitSend))),
            mainRect: { left: Math.round(mainRect.left), right: Math.round(mainRect.right), top: Math.round(mainRect.top), bottom: Math.round(mainRect.bottom) },
            subRect: { left: Math.round(subRect.left), right: Math.round(subRect.right), top: Math.round(subRect.top), bottom: Math.round(subRect.bottom) },
            composerTop: Math.round(composerRect.top),
            items
          };
        }, kind);

        if (
          !check.found ||
          check.mainInConvColumn ||
          check.subInConvColumn ||
          check.clippingAncestors.length > 0 ||
          !check.mainInViewport ||
          !check.subInViewport ||
          !check.subAboveComposer ||
          !check.composerInputUnobstructed ||
          !check.sendBtnUnobstructed ||
          check.items.length < 2 ||
          check.items.some((item) => !item.insideSubMenu || !item.statusClickable)
        ) {
          throw new Error(`${label} (+ 级联子菜单 ${kind}) 边界或可点击性校验失败: ${JSON.stringify(check)}`);
        }
        return check;
      };

      try {
        await rpcCall(
          "settings.update",
          {
            mcpServers: [
              { id: "e2e-mcp-1", name: "Context7", transport: "stdio", enabled: true, toolCount: 2 },
              { id: "e2e-mcp-2", name: "Playwright MCP", transport: "stdio", enabled: false, toolCount: 4 }
            ],
            plugins: [
              { id: "e2e-plg-1", name: "Code Reviewer", description: "Review assistant", enabled: true, skills: [], mcpServerIds: [] },
              { id: "e2e-plg-2", name: "Docs Sync", description: "Sync workspace docs", enabled: false, skills: [], mcpServerIds: [] }
            ]
          },
          "plus-52-seed"
        );

        await page.setViewportSize({ width: 1440, height: 900 });
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator("main").waitFor({ state: "visible", timeout: 10_000 });
        await page.waitForFunction(
          () =>
            document
              .querySelector('[data-testid="context-ring-gauge"]')
              ?.getAttribute("aria-label")
              ?.startsWith("上下文："),
          undefined,
          { timeout: 15_000 }
        );
        await page.waitForTimeout(300);

        if (!(await page.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await page.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        if (!(await page.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          await page.locator('button[title="展开右侧检查器"]').click();
        }

        // A. 1440x900 深色模式 + Diff Review 分屏（主对话栏 < 500px，曾发生右侧硬裁切）
        const darkBtn = page.locator('button[title="切换到深色主题"]');
        if (await darkBtn.isVisible().catch(() => false)) {
          await darkBtn.click();
          await page.waitForTimeout(200);
        }
        await page.locator('button[title="打开/关闭 Diff 审查"]').click();
        await page.locator('section[aria-label="Diff 审查"]').waitFor({ state: "visible", timeout: 5_000 });
        await page.waitForTimeout(250);

        await page.locator('button[aria-label="添加上下文"]').click();
        const plusMenu = page.locator('[data-testid="composer-plus-menu"]');
        await plusMenu.waitFor({ state: "visible", timeout: 3_000 });
        await plusMenu.getByRole("menuitem", { name: /连接器/ }).click();
        await page.locator('[data-testid="composer-plus-submenu-connectors"]').waitFor({ state: "visible", timeout: 3_000 });
        const diffConnectors = await assertSubmenuBounds("1440-diff-dark-connectors", "connectors");
        if (diffConnectors.conversationWidthPx >= 500) {
          throw new Error(`1440px Diff 分屏下主对话栏应 < 500px 以复现窄栏边界，实际为 ${diffConnectors.conversationWidthPx}px`);
        }
        const diffDarkScreenshot = await snap(page, "10e-plus-connectors-diff-dark.png");

        await plusMenu.getByRole("menuitem", { name: /插件/ }).click();
        await page.locator('[data-testid="composer-plus-submenu-plugins"]').waitFor({ state: "visible", timeout: 3_000 });
        const diffPlugins = await assertSubmenuBounds("1440-diff-dark-plugins", "plugins");
        await page.keyboard.press("Escape");
        await plusMenu.waitFor({ state: "hidden", timeout: 3_000 });
        await page.locator('button[title="打开/关闭 Diff 审查"]').click();
        await page.locator('button[title="切换到浅色主题"]').click();
        await page.waitForTimeout(200);

        // B. 1440x900 浅色模式 + Built-in Browser 与 Artifacts 分屏验证
        await page.locator('button[title="打开/关闭内置浏览器 / noVNC"]').click();
        await page.locator('section[aria-label="内置浏览器"]').waitFor({ state: "visible", timeout: 5_000 });
        await page.waitForTimeout(200);
        await page.locator('button[aria-label="添加上下文"]').click();
        await plusMenu.getByRole("menuitem", { name: /连接器/ }).click();
        const browserConnectors = await assertSubmenuBounds("1440-browser-connectors", "connectors");
        await plusMenu.getByRole("menuitem", { name: /插件/ }).click();
        const browserPlugins = await assertSubmenuBounds("1440-browser-plugins", "plugins");
        await page.keyboard.press("Escape");
        await plusMenu.waitFor({ state: "hidden", timeout: 3_000 });
        await page.locator('section[aria-label="内置浏览器"] button[aria-label="关闭内置浏览器"]').click();

        const artifactPill = page.locator('button[data-pill-kind="artifact"]').first();
        await artifactPill.click();
        await page.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 5_000 });
        await page.waitForTimeout(200);
        await page.locator('button[aria-label="添加上下文"]').click();
        await plusMenu.getByRole("menuitem", { name: /连接器/ }).click();
        const artifactConnectors = await assertSubmenuBounds("1440-artifact-connectors", "connectors");
        await plusMenu.getByRole("menuitem", { name: /插件/ }).click();
        const artifactPlugins = await assertSubmenuBounds("1440-artifact-plugins", "plugins");
        await page.keyboard.press("Escape");
        await plusMenu.waitFor({ state: "hidden", timeout: 3_000 });
        await page.locator('button[title="关闭产物面板"]').click();

        // C. 1024x768 紧凑屏 + Side Chat（及叠加 Artifacts 极限窄栏）验证零裁切与 Esc 不误关 Side Chat
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.waitForTimeout(300);
        await page.locator('button[title="打开侧边对话 (Ctrl+;)"]').click();
        const sideDrawer = page.locator('aside[aria-label="侧边对话抽屉"]');
        await sideDrawer.waitFor({ state: "visible", timeout: 5_000 });
        await page.waitForTimeout(250);

        await page.locator('button[aria-label="添加上下文"]').click();
        await plusMenu.getByRole("menuitem", { name: /连接器/ }).click();
        const compactSideConnectors = await assertSubmenuBounds("1024-sidechat-connectors", "connectors");
        await plusMenu.getByRole("menuitem", { name: /插件/ }).click();
        const compactSidePlugins = await assertSubmenuBounds("1024-sidechat-plugins", "plugins");
        const compactSideScreenshot = await snap(page, "10f-plus-plugins-1024-sidechat.png");

        // Esc 仅收起 + 浮层，不得误关 Side Chat 抽屉
        await page.keyboard.press("Escape");
        await plusMenu.waitFor({ state: "hidden", timeout: 3_000 });
        if (!(await sideDrawer.isVisible())) {
          throw new Error("1024px 打开 Side Chat 时按 Escape 收起 + 菜单不应误关 Side Chat 抽屉");
        }
        await page.locator('button[aria-label="收起侧边对话"]').click();
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(250);

        // D. 纯键盘导航完整闭环（Web 云端无「添加文件夹」，2 次 ArrowDown 直达连接器）
        const composerInput = page.locator('textarea[placeholder="输入 / 查看快捷命令"]');
        await page.locator('button[aria-label="添加上下文"]').click();
        await plusMenu.waitFor({ state: "visible", timeout: 3_000 });
        await composerInput.focus();
        await composerInput.press("ArrowDown");
        await composerInput.press("ArrowDown");
        await composerInput.press("ArrowRight");

        const connSub = page.locator('[data-testid="composer-plus-submenu-connectors"]');
        await connSub.waitFor({ state: "visible", timeout: 3_000 });
        await composerInput.press("ArrowDown");
        const secondConn = connSub.locator('button[role="menuitem"]').nth(1);
        if ((await secondConn.getAttribute("data-highlighted")) !== "true") {
          throw new Error("Connectors 子菜单按 ArrowDown 后第 2 项未获得键盘高亮");
        }
        await composerInput.press("Enter");
        await page.waitForFunction(
          () =>
            document
              .querySelectorAll('[data-testid="composer-plus-submenu-connectors"] button[role="menuitem"]')[1]
              ?.textContent?.includes("开启"),
          undefined,
          { timeout: 5_000 }
        );

        await composerInput.press("ArrowLeft");
        await connSub.waitFor({ state: "hidden", timeout: 3_000 });
        await composerInput.press("ArrowDown");
        await composerInput.press("Enter");

        const plgSub = page.locator('[data-testid="composer-plus-submenu-plugins"]');
        await plgSub.waitFor({ state: "visible", timeout: 3_000 });
        await composerInput.press("ArrowDown");
        const secondPlg = plgSub.locator('button[role="menuitem"]').nth(1);
        if ((await secondPlg.getAttribute("data-highlighted")) !== "true") {
          throw new Error("Plugins 子菜单按 ArrowDown 后第 2 项未获得键盘高亮");
        }
        await composerInput.press("Enter");
        await page.waitForFunction(
          () =>
            document
              .querySelectorAll('[data-testid="composer-plus-submenu-plugins"] button[role="menuitem"]')[1]
              ?.textContent?.includes("已启用"),
          undefined,
          { timeout: 5_000 }
        );

        await composerInput.press("ArrowUp");
        if ((await plgSub.locator('button[role="menuitem"]').nth(0).getAttribute("data-highlighted")) !== "true") {
          throw new Error("Plugins 子菜单按 ArrowUp 后未回到第 1 项高亮");
        }
        await composerInput.press("Escape");
        await plusMenu.waitFor({ state: "hidden", timeout: 3_000 });

        const updatedSettings = await rpcCall("settings.get", {}, "plus-52-verify");
        const toggledMcp = updatedSettings?.mcpServers?.find((s) => s.id === "e2e-mcp-2");
        const toggledPlg = updatedSettings?.plugins?.find((p) => p.id === "e2e-plg-2");
        if (!toggledMcp?.enabled || !toggledPlg?.enabled) {
          throw new Error(`键盘 Enter 切换状态未持久化到服务端: ${JSON.stringify({ toggledMcp, toggledPlg })}`);
        }

        // D2. 全键盘导航到底部 Manage Connectors in Settings 并回车直达 Settings MCP 输入框 (#76)
        await page.locator('button[aria-label="添加上下文"]').click();
        await plusMenu.waitFor({ state: "visible", timeout: 3_000 });
        await composerInput.focus();
        await composerInput.press("ArrowDown");
        await composerInput.press("ArrowDown");
        await composerInput.press("ArrowRight");
        await connSub.waitFor({ state: "visible", timeout: 3_000 });
        await composerInput.press("ArrowDown");
        await composerInput.press("ArrowDown");
        const manageItem = connSub.getByRole("menuitem", { name: "前往设置管理连接器", exact: true });
        if ((await manageItem.getAttribute("data-highlighted")) !== "true") {
          throw new Error("Connectors 子菜单按 ArrowDown 到底部 Manage Connectors in Settings 时未获得键盘高亮 (#76)");
        }
        await composerInput.press("Enter");
        const settingsDialog = page.locator('div[role="dialog"][aria-label="设置"]');
        await settingsDialog.waitFor({ state: "visible", timeout: 5_000 });
        await closeAnyModal(page);
        await settingsDialog.waitFor({ state: "hidden", timeout: 3_000 });

        // E. 外部点击收起验证
        await page.locator('button[aria-label="添加上下文"]').click();
        await plusMenu.waitFor({ state: "visible", timeout: 3_000 });
        await page.mouse.click(700, 20);
        await plusMenu.waitFor({ state: "hidden", timeout: 3_000 });

        return {
          screenshot: diffDarkScreenshot,
          compactSideScreenshot,
          diffConnectors,
          diffPlugins,
          browserConnectors,
          browserPlugins,
          artifactConnectors,
          artifactPlugins,
          compactSideConnectors,
          compactSidePlugins
        };
      } finally {
        await rpcCall(
          "settings.update",
          { mcpServers: origMcpServers, plugins: origPlugins },
          "plus-52-restore"
        ).catch(() => {});
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 10f. 切换会话时未提交 Diff 批注与待发送附件严格隔离、切回恢复及删除清理（Issue #51）
    await runScenario(scenarios, "10f-session-switch-draft-isolation", async () => {
      const rpcCall = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const ensureDesktopChrome = async () => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(200);
        const lightSwitch = page.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click();
          await page.waitForTimeout(150);
        }
        const leftSidebar = page.locator('aside[aria-label="左侧导航栏"]');
        if (!(await leftSidebar.isVisible().catch(() => false))) {
          await page.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
          await leftSidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        const rightInspector = page.locator('aside[aria-label="右侧检查器"]');
        if (!(await rightInspector.isVisible().catch(() => false))) {
          await page.locator('button[title="展开右侧检查器"]').click();
          await rightInspector.waitFor({ state: "visible", timeout: 5_000 });
        }
      };

      let sessionBId = null;
      let sessionBDeleted = false;

      try {
        await ensureDesktopChrome();
        const sidebar = page.locator('aside[aria-label="左侧导航栏"]');
        const diffPane = page.locator('section[aria-label="Diff 审查"]');
        const diffToggle = page.locator('button[title="打开/关闭 Diff 审查"]');
        const attachBar = page.locator('[data-testid="composer-attachments-bar"]');
        const fileInput = page.locator('input[aria-label="上传文件或图片"]');

        const initialSessionInfo = await page.evaluate(() => {
          const rows = Array.from(document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]'));
          const ids = rows.map((el) => el.getAttribute("data-session-id")).filter(Boolean);
          const active = rows.find(
            (el) =>
              el.classList.contains("bg-active") ||
              (el instanceof HTMLElement && el.style.backgroundColor.includes("bg-active"))
          );
          return {
            ids,
            activeId: (active || rows[0])?.getAttribute("data-session-id") ?? null
          };
        });
        const sessionAId = initialSessionInfo.activeId;
        if (!sessionAId) {
          throw new Error("未找到会话 A 的活跃 sessionId");
        }

        // 1) 在会话 A 中打开 Diff Reviewer，添加 1 条未提交行内批注与 1 个待发附件
        if (!(await diffPane.isVisible().catch(() => false))) {
          await diffToggle.click();
          await diffPane.waitFor({ state: "visible", timeout: 5_000 });
        }
        while ((await diffPane.locator('button[title="删除行内批注"]').count()) > 0) {
          await diffPane.locator('button[title="删除行内批注"]').first().click();
        }
        const draftCommentText = "Session A draft comment must not leak to B";
        const firstCodeRow = diffPane.locator('[data-diff-line-kind][data-new-line="1"]').first();
        await firstCodeRow.waitFor({ state: "visible", timeout: 5_000 });
        await firstCodeRow.click();
        const commentInput = diffPane.locator('input[placeholder="添加第 1 行的批注..."]');
        await commentInput.waitFor({ state: "visible", timeout: 3_000 });
        await commentInput.fill(draftCommentText);
        await commentInput.press("Enter");
        await diffPane.locator('button[data-testid="submit-inline-comments"]').waitFor({ state: "visible", timeout: 5_000 });
        await diffPane.locator(`span[data-inline-comment-text]:has-text("${draftCommentText}")`).waitFor({
          state: "visible",
          timeout: 5_000
        });

        const uploadAPromise = page.waitForResponse(
          (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
          { timeout: 10_000 }
        );
        await fileInput.setInputFiles({
          name: "session-a-secret.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("Confidential session A attachment payload")
        });
        const uploadARes = await uploadAPromise;
        if (uploadARes.status() !== 200) {
          throw new Error(`会话 A 上传附件返回 HTTP ${uploadARes.status()}`);
        }
        await attachBar.getByText("session-a-secret.txt", { exact: true }).waitFor({
          state: "visible",
          timeout: 5_000
        });

        const sessionATelemetry = await collectDomTelemetry(page);
        const sessionAScreenshot = await snap(page, "10f-session-a-drafts-light.png");

        // 2) 点击左侧栏 + New 进入未建会话草稿态，先验证 Diff 批注与待发附件彻底隔离且不产生新列表项
        await sidebar.getByRole("button", { name: "新建对话", exact: true }).click();
        await page.waitForFunction(
          (prevCount) => {
            const rows = Array.from(document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]'));
            return (
              rows.length === prevCount &&
              document.querySelectorAll('[data-message-role="user"]').length === 0 &&
              !rows.some(
                (el) =>
                  el.classList.contains("bg-active") ||
                  (el instanceof HTMLElement && el.style.backgroundColor.includes("bg-active"))
              )
            );
          },
          initialSessionInfo.ids.length,
          { timeout: 8_000 }
        );
        await attachBar.waitFor({ state: "hidden", timeout: 5_000 });
        if (!(await diffPane.isVisible().catch(() => false))) {
          await diffToggle.click();
          await diffPane.waitFor({ state: "visible", timeout: 5_000 });
        }
        await diffPane.getByText("当前会话暂未记录任何文件修改。", { exact: true }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        const leakedInB = await page.evaluate((forbidden) => ({
          submitBtnCount: document.querySelectorAll('button[data-testid="submit-inline-comments"]').length,
          commentListCount: document.querySelectorAll('[data-inline-comment-list]').length,
          attachmentsBarCount: document.querySelectorAll('[data-testid="composer-attachments-bar"]').length,
          bodyHasForbiddenComment: (document.body.textContent || "").includes(forbidden),
          bodyHasForbiddenFile: (document.body.textContent || "").includes("session-a-secret.txt")
        }), draftCommentText);
        if (
          leakedInB.submitBtnCount !== 0 ||
          leakedInB.commentListCount !== 0 ||
          leakedInB.attachmentsBarCount !== 0 ||
          leakedInB.bodyHasForbiddenComment ||
          leakedInB.bodyHasForbiddenFile
        ) {
          throw new Error(`新建会话草稿态存在来自会话 A 的草稿泄漏: ${JSON.stringify(leakedInB)}`);
        }

        await page.mouse.move(700, 20);
        await page.waitForTimeout(250);
        const sessionBTelemetry = await collectDomTelemetry(page);
        const sessionBScreenshot = await snap(page, "10g-session-b-isolated-light.png");

        // 发送一条轻量消息落库创建会话 B，并等待其成为当前激活会话
        await sendPrompt(page, "Materialize isolated session B");
        await page.locator('[data-message-role="assistant"]').first().waitFor({ state: "visible", timeout: 15_000 });
        await page.waitForFunction(
          (prevCount) =>
            document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === prevCount + 1,
          initialSessionInfo.ids.length,
          { timeout: 8_000 }
        );
        sessionBId = await page.evaluate((oldIds) => {
          const oldSet = new Set(oldIds);
          const rows = Array.from(document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]'));
          const created = rows.find((el) => {
            const id = el.getAttribute("data-session-id");
            return Boolean(id && !oldSet.has(id));
          });
          return created?.getAttribute("data-session-id") ?? null;
        }, initialSessionInfo.ids);
        if (!sessionBId || sessionBId === sessionAId) {
          throw new Error(`未能识别新建会话 B 的 ID: ${JSON.stringify({ sessionAId, sessionBId })}`);
        }
        await page.waitForFunction(
          (targetId) => {
            const row = document.querySelector(`aside[aria-label="左侧导航栏"] [data-session-id="${targetId}"]`);
            return Boolean(
              row &&
                (row.classList.contains("bg-active") ||
                  (row instanceof HTMLElement && row.style.backgroundColor.includes("bg-active")))
            );
          },
          sessionBId,
          { timeout: 8_000 }
        );

        // 在会话 B 上传专属附件，验证与会话 A 互不污染
        const uploadBPromise = page.waitForResponse(
          (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
          { timeout: 10_000 }
        );
        await fileInput.setInputFiles({
          name: "session-b-only.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("Session B isolated attachment")
        });
        const uploadBRes = await uploadBPromise;
        if (uploadBRes.status() !== 200) {
          throw new Error(`会话 B 上传附件返回 HTTP ${uploadBRes.status()}`);
        }
        await attachBar.getByText("session-b-only.txt", { exact: true }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        if ((await attachBar.getByText("session-a-secret.txt", { exact: true }).count()) !== 0) {
          throw new Error("会话 B 的待发附件栏混入了会话 A 的文件");
        }

        // 3) 切回会话 A：先验证待发附件立即恢复，再展开 Diff Reviewer（含 Artifact 的会话切回时默认优先显示 Artifact）验证批注恢复
        await sidebar.locator(`[data-session-id="${sessionAId}"] button`).first().click();
        await page.waitForFunction(
          (targetId) => {
            const row = document.querySelector(`aside[aria-label="左侧导航栏"] [data-session-id="${targetId}"]`);
            return Boolean(
              row &&
                (row.classList.contains("bg-active") ||
                  (row instanceof HTMLElement && row.style.backgroundColor.includes("bg-active")))
            );
          },
          sessionAId,
          { timeout: 8_000 }
        );
        await attachBar.getByText("session-a-secret.txt", { exact: true }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        if ((await attachBar.getByText("session-b-only.txt", { exact: true }).count()) !== 0) {
          throw new Error("切回会话 A 后待发附件栏混入了会话 B 的文件");
        }

        if (!(await diffPane.isVisible().catch(() => false))) {
          await diffToggle.click();
          await diffPane.waitFor({ state: "visible", timeout: 5_000 });
        }
        await diffPane.locator('button[data-testid="submit-inline-comments"]').waitFor({
          state: "visible",
          timeout: 5_000
        });
        await diffPane.locator(`span[data-inline-comment-text]:has-text("${draftCommentText}")`).waitFor({
          state: "visible",
          timeout: 5_000
        });

        // 切深色主题核验恢复态视觉与对比度
        await page.locator('button[title="切换到深色主题"]').click();
        await page.waitForTimeout(200);
        const restoredDarkTelemetry = await collectDomTelemetry(page);
        const restoredDarkScreenshot = await snap(page, "10h-session-a-drafts-restored-dark.png");
        await page.locator('button[title="切换到浅色主题"]').click();
        await page.waitForTimeout(150);

        // 4) 切回会话 B 并通过右键菜单删除会话 B，验证自动回退到会话 A 且不泄漏 B 的附件
        await sidebar.locator(`[data-session-id="${sessionBId}"] button`).first().click();
        await attachBar.getByText("session-b-only.txt", { exact: true }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        const rowB = sidebar.locator(`[data-session-id="${sessionBId}"]`);
        await rowB.click({ button: "right" });
        const ctxMenu = page.locator('div[role="menu"][aria-label="上下文菜单"]');
        await ctxMenu.waitFor({ state: "visible", timeout: 5_000 });
        await ctxMenu.getByText("删除", { exact: true }).click();
        const delDialog = page.locator('div[role="dialog"][aria-label="删除对话"]');
        await delDialog.waitFor({ state: "visible", timeout: 5_000 });
        await delDialog.getByRole("button", { name: "确认删除" }).click();
        await sidebar.locator(`[data-session-id="${sessionBId}"]`).waitFor({
          state: "detached",
          timeout: 8_000
        });
        sessionBDeleted = true;

        // 回退到会话 A 后确认仅剩 A 自身草稿
        await attachBar.getByText("session-a-secret.txt", { exact: true }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        if ((await attachBar.getByText("session-b-only.txt", { exact: true }).count()) !== 0) {
          throw new Error("删除会话 B 回退到会话 A 后仍残留会话 B 的附件");
        }

        // 清理会话 A 的临时测试附件与批注，保持后续 Desktop 渲染器校验干净现场
        const removeBtnA = attachBar.locator('button[aria-label="移除附件 session-a-secret.txt"]');
        if (await removeBtnA.isVisible().catch(() => false)) {
          await removeBtnA.click();
        }
        await attachBar.waitFor({ state: "hidden", timeout: 3_000 });
        if (!(await diffPane.isVisible().catch(() => false))) {
          await diffToggle.click();
          await diffPane.waitFor({ state: "visible", timeout: 5_000 });
        }
        while ((await diffPane.locator('button[title="删除行内批注"]').count()) > 0) {
          await diffPane.locator('button[title="删除行内批注"]').first().click();
        }
        await diffToggle.click();
        await diffPane.waitFor({ state: "hidden", timeout: 3_000 });

        return {
          screenshot: sessionBScreenshot,
          sessionAScreenshot,
          restoredDarkScreenshot,
          telemetry: sessionBTelemetry,
          sessionATelemetry,
          restoredDarkTelemetry,
          leakedInB
        };
      } finally {
        if (sessionBId && !sessionBDeleted) {
          await rpcCall("session.delete", { sessionId: sessionBId }, "cleanup-51-session-b").catch(() => {});
        }
        const lightSwitch = page.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click().catch(() => {});
        }
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 10g. 错误事件双路径展示、失败工具胶囊区分与 sendMessage 附件保护 (#64)
    await runScenario(scenarios, "10g-error-card-and-tool-failure", async () => {
      const rpcCall = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const origSettings = await rpcCall("settings.get", {}, "err64-orig-settings");
      const wsEnv = await rpcCall("workspace.env", {}, "err64-workspace-env");
      const workspaceRoot = String(wsEnv?.activeRoot || wsEnv?.workspaceRoots?.[0] || "");
      const probeFileAbs = workspaceRoot ? path.join(workspaceRoot, "autopilot-e2e-probe-64.txt") : null;

      let testSessionId = null;
      let createdErrProviderId = null;
      let createdErrModelId = null;
      let routeRegistered = false;

      const ensureDensity = async (target) => {
        const mainCol = page.locator('[data-testid="main-conversation-column"]');
        const cur = (await mainCol.getAttribute("data-view-density"))?.trim().toLowerCase() ?? "";
        if (cur === target) return;
        await page.locator('button[title="设置"]').click();
        const dialog = page.locator('div[role="dialog"][aria-label="设置"]');
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByTestId(`view-density-option-${target}`).click();
        await closeAnyModal(page);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });
        const next = (await mainCol.getAttribute("data-view-density"))?.trim().toLowerCase() ?? "";
        if (next !== target) {
          throw new Error(`无法将视图密度切换到 ${target}（当前=${next}）`);
        }
      };

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        const lightSwitch = page.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click();
          await page.waitForTimeout(150);
        }
        await ensureDensity("normal");

        // 点击 New 进入空草稿态，发送首条消息后再从 session.list 定位新建测试会话
        const beforeIds = new Set(
          (await rpcCall("session.list", {}, "err64-list-before")).map((s) => s.id)
        );
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.waitForFunction(
          (prevCount) =>
            document.querySelectorAll('[data-message-role="user"]').length === 0 &&
            document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === prevCount,
          beforeIds.size,
          { timeout: 8_000 }
        );

        // 1) 工具调用失败 (isError: true)：先创建普通文件，再尝试把该文件路径当作父目录写入，触发确定性 EEXIST/ENOTDIR 错误
        await sendPrompt(page, "[write:/autopilot-e2e-probe-64.txt] Seed regular file for #64");
        await page
          .locator('[data-message-role="assistant"] [data-pill-kind="diff"]', {
            hasText: "autopilot-e2e-probe-64.txt"
          })
          .first()
          .waitFor({ state: "visible", timeout: 15_000 });
        await page
          .locator('[data-testid="agent-activity-bar"][data-activity-state="complete"]')
          .last()
          .waitFor({ state: "visible", timeout: 15_000 });
        const afterList = await rpcCall("session.list", {}, "err64-list-after");
        const created = afterList.find((s) => !beforeIds.has(s.id));
        testSessionId = created?.id ?? null;
        if (!testSessionId) {
          throw new Error("未能定位 #64 发送首条消息后新建的独立测试会话 ID");
        }

        await sendPrompt(
          page,
          "[write:/autopilot-e2e-probe-64.txt/sub/fail.txt] Trigger deterministic tool failure"
        );
        const errCapsule = page.locator('[data-tool-name="write_file"][data-tool-status="error"]').first();
        await errCapsule.waitFor({ state: "visible", timeout: 15_000 });
        const failedBadgeText = (
          await errCapsule.locator('[data-testid="tool-call-failed-badge"]').textContent()
        )?.trim();
        if (failedBadgeText !== "失败") {
          throw new Error(`失败工具胶囊缺少 Failed 状态标识，实际: ${failedBadgeText}`);
        }

        // 展开失败工具胶囊，断言错误输出区可见且具备 .slim-scroll
        await errCapsule.locator("button").click();
        const errOutput = errCapsule.locator('[data-testid="tool-call-error-output"]');
        await errOutput.waitFor({ state: "visible", timeout: 5_000 });
        const hasSlimScroll = await errOutput.evaluate((el) => el.classList.contains("slim-scroll"));
        if (!hasSlimScroll) {
          throw new Error("失败工具输出区缺少 .slim-scroll 类");
        }

        // Summary 视图密度下：常规工具胶囊折叠隐藏，失败工具胶囊依然保持可见
        await ensureDensity("summary");
        const okCountInSummary = await page
          .locator('[data-tool-name="write_file"][data-tool-status="complete"]')
          .count();
        const errCountInSummary = await page
          .locator('[data-tool-name="write_file"][data-tool-status="error"]')
          .count();
        if (okCountInSummary !== 0 || errCountInSummary < 1) {
          throw new Error(
            `Summary 视图密度工具可见性异常: ${JSON.stringify({ okCountInSummary, errCountInSummary })}`
          );
        }
        await ensureDensity("normal");

        // 2) 真实后端 error 事件：经中控管理员创建无 apiKey 的组织 Anthropic 模型并发送消息，触发网关缺失 Key -> ENGINE_EXECUTION_ERROR
        const provCreateRes = await fetch(`${controlPlaneUrl}/api/admin/providers`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            name: "Error Probe 64",
            type: "anthropic",
            enabled: true
          })
        });
        if (!provCreateRes.ok) {
          throw new Error(`创建 Error Probe 组织供应商失败: HTTP ${provCreateRes.status}`);
        }
        const createdProv = await provCreateRes.json();
        createdErrProviderId = createdProv.id;

        const modelUpsertRes = await fetch(`${controlPlaneUrl}/api/admin/models`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            providerId: createdErrProviderId,
            modelKey: "claude-err-probe",
            label: "Claude Err Probe",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModelIds: [],
            visibility: "org_all"
          })
        });
        if (!modelUpsertRes.ok) {
          throw new Error(`创建 Error Probe 组织模型失败: HTTP ${modelUpsertRes.status}`);
        }
        const createdModel = await modelUpsertRes.json();
        createdErrModelId = createdModel.id;

        await rpcCall(
          "session.updateMode",
          { sessionId: testSessionId, modelId: createdErrModelId },
          "err64-bind-probe-model"
        );

        await sendPrompt(page, "Trigger real missing API key execution error");
        const errCard = page.locator('[data-testid="session-error-card"]');
        await errCard.waitFor({ state: "visible", timeout: 15_000 });
        const errCardInfo = await errCard.evaluate((el) => ({
          role: el.getAttribute("role"),
          code: el.querySelector('[data-testid="session-error-code"]')?.textContent?.trim() ?? "",
          message: el.querySelector('[data-testid="session-error-message"]')?.textContent?.trim() ?? ""
        }));
        if (
          errCardInfo.role !== "alert" ||
          errCardInfo.code !== "ENGINE_EXECUTION_ERROR" ||
          (!errCardInfo.message.includes("Missing API key") &&
            !errCardInfo.message.includes("no configured API key") &&
            !errCardInfo.message.includes("MISSING_UPSTREAM_KEY"))
        ) {
          throw new Error(`SessionErrorCard 渲染内容异常: ${JSON.stringify(errCardInfo)}`);
        }

        // 重新确保失败工具胶囊展开便于在双主题截图中同时核验错误胶囊与会话告警卡片
        if (!(await errOutput.isVisible().catch(() => false))) {
          await errCapsule.locator("button").click();
          await errOutput.waitFor({ state: "visible", timeout: 5_000 });
        }
        await errCard.scrollIntoViewIfNeeded();
        await page.waitForTimeout(200);
        const lightTelemetry = await collectDomTelemetry(page);
        const lightScreenshot = await snap(page, "10g-error-card-light.png");

        // 切到深色模式并核验与截图
        await page.locator('button[title="切换到深色主题"]').click();
        await page.waitForTimeout(250);
        const darkTelemetry = await collectDomTelemetry(page);
        if (!darkTelemetry.darkTheme || darkTelemetry.horizontalOverflowPx > 0 || darkTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`深色主题下错误态遥测异常: ${JSON.stringify(darkTelemetry)}`);
        }
        const darkScreenshot = await snap(page, "10h-error-card-dark.png");
        await page.locator('button[title="切换到浅色主题"]').click();
        await page.waitForTimeout(200);

        // 3) 刷新页面回放历史事件，确认 error 卡片与失败工具胶囊均持久可见
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('aside[aria-label="左侧导航栏"] [data-session-id]').first().waitFor({
          state: "visible",
          timeout: 10_000
        });
        const targetRow = page.locator(`aside[aria-label="左侧导航栏"] [data-session-id="${testSessionId}"] button`).first();
        if (await targetRow.isVisible().catch(() => false)) {
          await targetRow.click();
        }
        await errCard.waitFor({ state: "visible", timeout: 10_000 });
        await page.locator('[data-tool-name="write_file"][data-tool-status="error"]').first().waitFor({
          state: "visible",
          timeout: 10_000
        });

        // 4) session.send RPC 失败时保留待发送附件与输入框文字，并展示 SEND_MESSAGE_ERROR
        const fileInput = page.locator('input[type="file"][aria-label="上传文件或图片"]');
        await fileInput.setInputFiles([
          {
            name: "error-retry-spec.txt",
            mimeType: "text/plain",
            buffer: Buffer.from("Retry spec attachment for #64", "utf8")
          }
        ]);
        const attachBar = page.locator('[data-testid="composer-attachments-bar"]');
        await attachBar.waitFor({ state: "visible", timeout: 8_000 });
        await attachBar.getByText("error-retry-spec.txt", { exact: true }).waitFor({
          state: "visible",
          timeout: 5_000
        });

        await page.route("**/rpc", async (route) => {
          const req = route.request();
          let parsed = null;
          try {
            parsed = req.postDataJSON();
          } catch {
            parsed = null;
          }
          if (parsed && parsed.method === "session.send") {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: parsed.id,
                error: { code: -32000, message: "Simulated gateway timeout (504)" }
              })
            });
            return;
          }
          await route.continue();
        });
        routeRegistered = true;

        await sendPrompt(page, "Keep draft and attachment on RPC failure");
        await page.waitForFunction(
          () => {
            const code = document.querySelector('[data-testid="session-error-code"]')?.textContent?.trim();
            const msg = document.querySelector('[data-testid="session-error-message"]')?.textContent?.trim();
            return code === "SEND_MESSAGE_ERROR" && Boolean(msg?.includes("Simulated gateway timeout (504)"));
          },
          null,
          { timeout: 10_000 }
        );
        const composerRetained = await page.evaluate(() => {
          const textarea = document.querySelector('textarea[placeholder="输入 / 查看快捷命令"]');
          const attachText = document.querySelector('[data-testid="composer-attachments-bar"]')?.textContent ?? "";
          return {
            value: textarea instanceof HTMLTextAreaElement ? textarea.value : null,
            hasAttachment: attachText.includes("error-retry-spec.txt")
          };
        });
        if (
          composerRetained.value !== "Keep draft and attachment on RPC failure" ||
          !composerRetained.hasAttachment
        ) {
          throw new Error(`session.send 失败后未保留输入文本或待发附件: ${JSON.stringify(composerRetained)}`);
        }

        const sendFailTelemetry = await collectDomTelemetry(page);
        return {
          screenshot: lightScreenshot,
          darkScreenshot,
          telemetry: lightTelemetry,
          darkTelemetry,
          sendFailTelemetry,
          errCardInfo,
          composerRetained
        };
      } finally {
        if (routeRegistered) {
          await page.unroute("**/rpc").catch(() => {});
        }
        await page.locator('textarea[placeholder="输入 / 查看快捷命令"]').fill("").catch(() => {});
        const removeProbeAtt = page.locator('button[aria-label="移除附件 error-retry-spec.txt"]');
        if (await removeProbeAtt.isVisible().catch(() => false)) {
          await removeProbeAtt.click().catch(() => {});
        }
        if (createdErrModelId) {
          await fetch(`${controlPlaneUrl}/api/admin/models/${encodeURIComponent(createdErrModelId)}`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
          }).catch(() => {});
        }
        if (createdErrProviderId) {
          await fetch(`${controlPlaneUrl}/api/admin/providers/${encodeURIComponent(createdErrProviderId)}`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
          }).catch(() => {});
        }
        await rpcCall(
          "settings.update",
          {
            activeModelId: origSettings.activeModelId ?? ""
          },
          "err64-restore-settings"
        ).catch(() => {});
        if (testSessionId) {
          await rpcCall("session.delete", { sessionId: testSessionId }, "err64-delete-session").catch(() => {});
          await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
          await page
            .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
            .first()
            .waitFor({ state: "visible", timeout: 10_000 })
            .catch(() => {});
        }
        if (probeFileAbs && fs.existsSync(probeFileAbs)) {
          fs.rmSync(probeFileAbs, { force: true });
        }
        const lightSwitch = page.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click().catch(() => {});
        }
        await ensureDensity("normal").catch(() => {});
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 10b. 全局 Toast 安全区停靠与 Composer/Terminal 零重叠回归校验 (#115 Web 端浅/深主题与 1024px)
    await runScenario(scenarios, "10b-web-toast-safe-area", async () => {
      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        const lightBtn = page.locator('button[title="切换到浅色主题"]');
        if (await lightBtn.isVisible().catch(() => false)) {
          await lightBtn.click();
          await page.waitForTimeout(150);
        }

        // 展开内置终端，验证 Toast 既不压盖 ComposerDock 底部模型选择器也不与 TerminalPane 重叠
        if (!(await page.locator('section[aria-label="终端"]').isVisible().catch(() => false))) {
          await page.keyboard.press("Control+`");
          await page.locator('section[aria-label="终端"]').waitFor({ state: "visible", timeout: 5_000 });
        }

        const triggerCopyToast = async () => {
          const input = page.getByTestId("composer-input");
          await input.click();
          await input.fill("Toast safe area regression check");
          await input.press("Control+a");
          await input.click({ button: "right" });
          const menu = page.locator('div[role="menu"][aria-label="上下文菜单"]');
          await menu.waitFor({ state: "visible", timeout: 5_000 });
          await menu.locator('button[role="menuitem"]', { hasText: "复制" }).first().click();
        };

        await triggerCopyToast();
        const light1440Check = await assertToastSafeArea(page, "10b-web-toast-light-1440");
        const lightTelemetry = await collectDomTelemetry(page);
        const screenshot = await snap(page, "10b-web-toast-safe-area-light.png");

        // 切深色主题校验对比度与零重叠
        await page.locator('button[title="切换到深色主题"]').click();
        await page.waitForTimeout(150);
        await triggerCopyToast();
        const dark1440Check = await assertToastSafeArea(page, "10b-web-toast-dark-1440");

        // 切 1024x768 紧凑视口校验
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.waitForTimeout(250);
        await triggerCopyToast();
        const compact1024Check = await assertToastSafeArea(page, "10b-web-toast-compact-1024");
        const compactTelemetry = await collectDomTelemetry(page);

        return {
          screenshot,
          telemetry: lightTelemetry,
          compactTelemetry,
          light1440Check,
          dark1440Check,
          compact1024Check
        };
      } finally {
        await page.getByTestId("composer-input").fill("").catch(() => {});
        const closeTermBtn = page.locator('section[aria-label="终端"] button[title="关闭终端"], section[aria-label="终端"] button[aria-label="关闭终端"]');
        if (await closeTermBtn.first().isVisible().catch(() => false)) {
          await closeTermBtn.first().click().catch(() => {});
        } else if (await page.locator('section[aria-label="终端"]').isVisible().catch(() => false)) {
          await page.keyboard.press("Control+`").catch(() => {});
        }
        const lightSwitch = page.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click().catch(() => {});
        }
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 10c. 会话导出（Markdown/JSON）、自动归档策略配置与企业合规临时会话 (#107)
    await runScenario(scenarios, "10c-web-export-auto-archive-ephemeral", async () => {
      const rpcCall = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const expandSidebarIfNeeded = async () => {
        await page
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 10_000 });
        const sidebar = page.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          await page.locator('button[aria-label="展开左侧导航栏"]').click();
          await sidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        return sidebar;
      };

      const origSettings = await rpcCall("settings.get", {}, "10c-orig-settings");
      const origAutoArchivePolicy = origSettings?.autoArchivePolicy ?? {
        enabled: false,
        inactiveDays: 30,
        skipPinned: true
      };

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await expandSidebarIfNeeded();
        const lightBtn = page.locator('button[title="切换到浅色主题"]');
        if (await lightBtn.isVisible().catch(() => false)) {
          await lightBtn.click();
          await page.waitForTimeout(150);
        }

        // 1) 自动归档策略配置（浅色 + 深色主题校验与截图）
        await page.locator('button[title="设置"]').click();
        const settingsDialog = page.locator('div[role="dialog"][aria-label="设置"]');
        await settingsDialog.waitFor({ state: "visible", timeout: 8_000 });
        await settingsDialog.getByTestId("settings-nav-session").click();
        const autoArchiveSection = settingsDialog.getByTestId("settings-auto-archive-section");
        await autoArchiveSection.scrollIntoViewIfNeeded();
        await autoArchiveSection.waitFor({ state: "visible", timeout: 5_000 });

        const daysInput = autoArchiveSection.getByTestId("auto-archive-days-input");
        const enabledToggle = autoArchiveSection.getByTestId("auto-archive-enabled-toggle");
        if (!(await enabledToggle.isChecked())) {
          await enabledToggle.check();
        }
        await daysInput.fill("14");
        await autoArchiveSection.getByTestId("save-auto-archive-btn").click();
        await autoArchiveSection.getByTestId("auto-archive-feedback").waitFor({ state: "visible", timeout: 8_000 });

        const autoArchiveLightScreenshot = await snap(
          page,
          "10c-web-auto-archive-settings-light.png"
        );

        await closeAnyModal(page);
        await page.locator('button[title="切换到深色主题"]').click();
        await page.waitForTimeout(150);
        await page.locator('button[title="设置"]').click();
        await settingsDialog.waitFor({ state: "visible", timeout: 8_000 });
        await settingsDialog.getByTestId("settings-nav-session").click();
        await autoArchiveSection.scrollIntoViewIfNeeded();
        await autoArchiveSection.waitFor({ state: "visible", timeout: 5_000 });
        const autoArchiveDarkScreenshot = await snap(
          page,
          "10c-web-auto-archive-settings-dark.png"
        );
        await closeAnyModal(page);
        await page.locator('button[title="切换到浅色主题"]').click();
        await page.waitForTimeout(150);

        // 2) 新建企业合规临时会话 -> 欢迎态校验 -> 发送对话 -> 导出 -> 重载隔离验证
        const sidebar = await expandSidebarIfNeeded();
        const beforeList = await rpcCall("session.list", {}, "10c-before-list");
        if (!Array.isArray(beforeList)) {
          throw new Error(`10c session.list 返回非数组: ${JSON.stringify(beforeList)}`);
        }

        await sidebar.getByTestId("sidebar-new-ephemeral-session-btn").click();
        await page.getByTestId("ephemeral-session-welcome-banner").waitFor({
          state: "visible",
          timeout: 8_000
        });
        await page.getByTestId("ephemeral-session-badge").waitFor({
          state: "visible",
          timeout: 5_000
        });

        const welcomeTelemetry = await collectDomTelemetry(page);
        const ephemeralWelcomeScreenshot = await snap(
          page,
          "10c-web-ephemeral-session-welcome.png"
        );

        const uniqueProbe = `EphemeralE2EProbe107_${Date.now()}`;
        await sendPrompt(page, `${uniqueProbe} 请简短确认收到临时对话请求`);
        await page
          .locator('[data-message-role="assistant"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        await page.getByTestId("close-ephemeral-session-btn").waitFor({
          state: "visible",
          timeout: 8_000
        });

        const shareBtnCount = await page.getByTestId("header-share-session-btn").count();
        if (shareBtnCount !== 0) {
          throw new Error(`10c 临时会话顶栏不应渲染组织内分享按钮, count=${shareBtnCount}`);
        }

        const duringList = await rpcCall("session.list", {}, "10c-during-list");
        if (!Array.isArray(duringList) || duringList.length !== beforeList.length) {
          throw new Error(
            `10c 临时会话不应出现在 session.list: before=${beforeList.length}, during=${Array.isArray(duringList) ? duringList.length : typeof duringList}`
          );
        }

        const prefsRaw = await page.evaluate(() =>
          globalThis.localStorage?.getItem("tracking-harness:ui-prefs") ?? ""
        );
        if (prefsRaw.includes(uniqueProbe)) {
          throw new Error("10c 临时会话内容不应泄漏到 localStorage");
        }

        // 测试顶栏导出为 Markdown 与 JSON
        await page.getByTestId("workbench-export-btn").click();
        await page.getByTestId("workbench-export-menu").waitFor({ state: "visible", timeout: 5_000 });
        const [mdDownload] = await Promise.all([
          page.waitForEvent("download", { timeout: 8_000 }),
          page.getByTestId("export-session-markdown-btn").click()
        ]);
        const mdFileName = mdDownload.suggestedFilename();
        if (!mdFileName.endsWith(".md")) {
          throw new Error(`10c 导出 Markdown 文件名异常: ${mdFileName}`);
        }

        await page.getByTestId("workbench-export-btn").click();
        await page.getByTestId("workbench-export-menu").waitFor({ state: "visible", timeout: 5_000 });
        const [jsonDownload] = await Promise.all([
          page.waitForEvent("download", { timeout: 8_000 }),
          page.getByTestId("export-session-json-btn").click()
        ]);
        const jsonFileName = jsonDownload.suggestedFilename();
        if (!jsonFileName.endsWith(".json")) {
          throw new Error(`10c 导出 JSON 文件名异常: ${jsonFileName}`);
        }

        const activeTelemetry = await collectDomTelemetry(page);
        const ephemeralActiveScreenshot = await snap(
          page,
          "10c-web-ephemeral-session-active.png"
        );

        // 重载页面后验证临时会话彻底清理且不留在侧栏或 FTS5 搜索索引
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await expandSidebarIfNeeded();
        await page.waitForTimeout(300);

        const afterList = await rpcCall("session.list", {}, "10c-after-list");
        if (!Array.isArray(afterList) || afterList.some((s) => (s.title || "").includes(uniqueProbe))) {
          throw new Error(`10c reload 后 session.list 仍残留临时会话: ${JSON.stringify(afterList)}`);
        }
        const searchAfter = await rpcCall(
          "session.search",
          { query: uniqueProbe, scope: "all", includeArchived: true },
          "10c-search-after"
        );
        if ((searchAfter?.items?.length ?? 0) !== 0) {
          throw new Error(`10c reload 后 FTS5 搜索仍命中临时会话: ${JSON.stringify(searchAfter)}`);
        }

        return {
          autoArchiveLightScreenshot,
          autoArchiveDarkScreenshot,
          ephemeralWelcomeScreenshot,
          ephemeralActiveScreenshot,
          welcomeTelemetry,
          activeTelemetry,
          mdFileName,
          jsonFileName
        };
      } finally {
        await rpcCall(
          "settings.update",
          { autoArchivePolicy: origAutoArchivePolicy },
          "10c-restore-settings"
        ).catch(() => {});
        await closeAnyModal(page).catch(() => {});
        const lightSwitch = page.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click().catch(() => {});
        }
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 10d. 远程接管正在运行的云端 Agent：第二设备实时跟随、互斥控制权转移与实时纠偏 (#170)
    await runScenario(scenarios, "10d-remote-takeover-running-agent", async () => {
      const rpcCall = async (method, params, id, extraHeaders = {}) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`,
            ...extraHeaders
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const origSettings = await rpcCall("settings.get", {}, "10d-orig-settings");
      const mockModel = (origSettings?.models ?? []).find(
        (m) => m.enabled && (m.provider === "mock" || String(m.model).includes("mock"))
      );
      let switchedModel = false;
      const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await contextB.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
      const pageB = await contextB.newPage();
      attachListeners(pageB, "web-device-b");

      try {
        if (mockModel && origSettings?.activeModelId !== mockModel.id) {
          await rpcCall("settings.update", { activeModelId: mockModel.id }, "10d-set-mock-model");
          switchedModel = true;
          await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        }

        // 1. 第二台浏览器（设备 B）使用同一账号完成独立登录，准备实时发现运行中会话
        await pageB.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await pageB.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popupB] = await Promise.all([
          contextB.waitForEvent("page", { timeout: 15_000 }),
          pageB.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popupB.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popupB.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popupB.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popupB.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popupB.locator('button[type="submit"]').click();
        await pageB
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        if (!(await pageB.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await pageB.locator('button[aria-label="展开左侧导航栏"]').click();
          await pageB.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 5_000 });
        }

        // 2. 设备 A 发起慢速运行中任务（等待第二设备接入与控制权转移）
        if (!(await page.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await page.locator('button[aria-label="展开左侧导航栏"]').click();
          await page.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 5_000 });
        }
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });

        await sendPrompt(page, "[slow-tool:4800] 远程跨设备接管与纠偏测试");

        // #204：校验设备 A 右侧检查器健康态不显示「本窗口控制中/就绪」与「允许远程接管」
        if (!(await page.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          await page.locator('button[title="展开右侧检查器"]').click();
          await page.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
        }
        if ((await page.locator('[data-testid="environment-control-holder"]').count()) > 0) {
          throw new Error("10d 设备 A 健康运行态不得常驻 environment-control-holder 徽章");
        }
        const deviceALocText = (await page.locator('[data-testid="environment-execution-location"]').textContent()) ?? "";
        if (deviceALocText.includes("本窗口") || deviceALocText.includes("允许远程接管")) {
          throw new Error(`10d 设备 A 健康态出现窗口或策略旁白: ${deviceALocText}`);
        }

        // 等待运行中会话出现在活跃列表中，获取其 sessionId
        let runningSessionId = "";
        const discoverDeadline = Date.now() + 8_000;
        while (Date.now() < discoverDeadline) {
          const activeRes = await fetch(
            `${controlPlaneUrl}/api/me/active-sessions`,
            { headers: { Authorization: `Bearer ${e2eAuth.accessToken}` } }
          );
          const activeList = await activeRes.json();
          const hit = Array.isArray(activeList)
            ? activeList.find((item) => item?.session?.status === "running")
            : null;
          if (hit?.session?.id) {
            runningSessionId = hit.session.id;
            break;
          }
          await new Promise((r) => setTimeout(r, 80));
        }
        if (!runningSessionId) {
          throw new Error("10d 设备 A 发起后未在 /api/me/active-sessions 发现运行中会话");
        }

        // 3. 设备 B 主动触发同步聚焦后在「运行中」置顶区发现该会话，点击进入实时只读跟随态
        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const runningItemB = pageB.getByTestId(`sidebar-running-item-${runningSessionId}`);
        await runningItemB.waitFor({ state: "visible", timeout: 8_000 });
        await runningItemB.click();

        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "visible", timeout: 8_000 });
        if (!(await pageB.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          await pageB.locator('button[title="展开右侧检查器"]').click();
          await pageB.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
        }
        const observerHolderText = (await pageB.getByTestId("environment-control-holder").textContent())?.trim() ?? "";
        if (observerHolderText !== "正在其他设备运行") {
          throw new Error(`10d 观察者检查器控制权异常: ${observerHolderText}`);
        }
        const observerTelemetry = await collectDomTelemetry(pageB);
        if (observerTelemetry.horizontalOverflowPx > 0 || observerTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`10d 观察者模式布局/无障碍遥测异常: ${JSON.stringify(observerTelemetry)}`);
        }
        const observerShot = await snap(pageB, "10d-remote-takeover-observer.png");

        // 4. 设备 B 确认接管控制权 -> 设备 A 立即进入「已在其他设备被接管」只读态
        await pageB.getByTestId("remote-control-takeover-btn").click();
        await pageB.getByTestId("remote-control-confirm-bar").waitFor({ state: "visible", timeout: 5_000 });
        await pageB.getByTestId("remote-control-confirm-btn").click();

        await page.getByTestId("remote-control-taken-over-banner").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "hidden", timeout: 8_000 });
        const deviceAHolderText = (await page.getByTestId("environment-control-holder").textContent())?.trim() ?? "";
        if (deviceAHolderText !== "已在其他设备被接管") {
          throw new Error(`10d 设备 A 被接管检查器异常: ${deviceAHolderText}`);
        }
        if ((await pageB.locator('[data-testid="environment-control-holder"]').count()) > 0) {
          throw new Error("10d 设备 B 接管成功成为控制端后，检查器控制权徽章应隐藏");
        }

        const deviceAReadonlyTelemetry = await collectDomTelemetry(page);
        const deviceAReadonlyShot = await snap(page, "10d-remote-takeover-device-a-readonly.png");

        // 5. 设备 B 在运行中直接发送补充纠偏指令，验证两端实时同步完成结果
        const steerInputB = pageB.locator('input[aria-label="向运行中的助手发送补充指令"]');
        await steerInputB.waitFor({ state: "visible", timeout: 8_000 });
        await steerInputB.fill("仅汇总跨端接管结论");
        await pageB.locator('button[aria-label="发送补充指令"]').click();

        await pageB
          .locator('[data-testid="agent-activity-bar"][data-activity-state="complete"]')
          .last()
          .waitFor({ state: "attached", timeout: 15_000 });
        await pageB.locator('button[aria-label="发送消息"]').waitFor({ state: "visible", timeout: 10_000 });
        await pageB
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "仅汇总跨端接管结论" })
          .waitFor({ state: "visible", timeout: 10_000 });

        await page
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "仅汇总跨端接管结论" })
          .waitFor({ state: "visible", timeout: 10_000 });

        const completedShot = await snap(pageB, "10d-remote-takeover-completed.png");
        return {
          observerShot,
          deviceAReadonlyShot,
          completedShot,
          observerTelemetry,
          deviceAReadonlyTelemetry,
          runningSessionId
        };
      } finally {
        await contextB.close().catch(() => {});
        if (switchedModel && origSettings?.activeModelId) {
          await rpcCall("settings.update", { activeModelId: origSettings.activeModelId }, "10d-restore-model").catch(() => {});
        }
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 10h. 云端会话跨设备续用（服务端记录上次会话）、?session= 深链、挂起态恢复与越权拦截 (#169)
    await runScenario(scenarios, "10h-cloud-session-cross-device-deeplink", async () => {
      const rpcCall = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const expandSidebarIfNeeded = async (targetPage) => {
        const sidebar = targetPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          const openBtn = targetPage.locator('button[aria-label="展开左侧导航栏"]');
          if (await openBtn.isVisible().catch(() => false)) {
            await openBtn.click();
            await sidebar.waitFor({ state: "visible", timeout: 5_000 });
          }
        }
        return sidebar;
      };

      const createdSessionIds = [];
      let deviceBCtx = null;
      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await expandSidebarIfNeeded(page);

        // 1) 在设备 A 通过界面创建两个云端会话：S1（含 Artifact）与 S2，然后切回 S1，让服务端记住 S1
        const beforeIds1 = new Set((await rpcCall("session.list", {}, "10h-list-0")).map((s) => s.id));
        await page.locator('aside[aria-label="左侧导航栏"]').getByRole("button", { name: "新建对话", exact: true }).click();
        await page.waitForFunction(
          () => document.querySelectorAll('[data-message-role="user"]').length === 0,
          undefined,
          { timeout: 8_000 }
        );
        await sendPrompt(page, "[artifact] Cross-device cloud handoff artifact");
        await page.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 15_000 });
        const listAfterS1 = await rpcCall("session.list", {}, "10h-list-1");
        const s1 = listAfterS1.find((s) => !beforeIds1.has(s.id));
        if (!s1) throw new Error("10h 未定位到设备 A 创建的云端会话 S1");
        createdSessionIds.push(s1.id);

        await page.locator('aside[aria-label="左侧导航栏"]').getByRole("button", { name: "新建对话", exact: true }).click();
        await page.waitForFunction(
          () => document.querySelectorAll('[data-message-role="user"]').length === 0,
          undefined,
          { timeout: 8_000 }
        );
        await sendPrompt(page, "Second session S2 on device A");
        await page.locator('[data-message-role="assistant"]').first().waitFor({ state: "visible", timeout: 15_000 });
        await page.waitForFunction(
          (prevCount) => document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length >= prevCount,
          beforeIds1.size + 2,
          { timeout: 12_000 }
        );
        const listAfterS2 = await rpcCall("session.list", {}, "10h-list-2");
        const s2 = listAfterS2.find((s) => !beforeIds1.has(s.id) && s.id !== s1.id);
        if (!s2) throw new Error("10h 未定位到设备 A 创建的云端会话 S2");
        createdSessionIds.push(s2.id);
        await page.waitForFunction(
          (targetId) => {
            const row = document.querySelector(`aside[aria-label="左侧导航栏"] [data-session-id="${targetId}"]`);
            return Boolean(row && row.className.includes("bg-active"));
          },
          s2.id,
          { timeout: 8_000 }
        );

        // 切回 S1，等待中控持久化 lastActiveSessionId === s1.id
        await page.locator(`aside[aria-label="左侧导航栏"] [data-session-id="${s1.id}"] button`).first().click();
        await page.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 10_000 });
        const deadline = Date.now() + 8_000;
        let persistedLastId = null;
        while (Date.now() < deadline) {
          const prefRes = await fetch(`${controlPlaneUrl}/api/me/cloud-preferences`, {
            headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
          });
          const prefJson = await prefRes.json();
          persistedLastId = prefJson?.lastActiveSessionId ?? null;
          if (persistedLastId === s1.id) break;
          await page.waitForTimeout(150);
        }
        if (persistedLastId !== s1.id) {
          throw new Error(`10h 服务端未持久化最近云端会话 S1 (${s1.id})，实际: ${persistedLastId}`);
        }

        // 2) 通过后台 RPC 创建一个处于 awaiting_clarification 挂起态的云端会话 S_clarify，但不覆盖服务端工作区 lastActiveSessionId (仍保持 S1)
        const sClarifyCreated = await rpcCall(
          "session.create",
          { title: "Clarify Handoff S3" },
          "10h-create-clarify"
        );
        const sClarifyId = sClarifyCreated.id;
        createdSessionIds.push(sClarifyId);
        await rpcCall(
          "session.send",
          { sessionId: sClarifyId, content: "[clarify] Clarify cross-device scope" },
          "10h-send-clarify"
        );
        const clarifyDeadline = Date.now() + 12_000;
        let clarifyStatus = "";
        while (Date.now() < clarifyDeadline) {
          const detail = await rpcCall("session.get", { sessionId: sClarifyId }, "10h-poll-clarify");
          clarifyStatus = detail?.session?.status ?? "";
          if (clarifyStatus === "awaiting_clarification") break;
          await page.waitForTimeout(200);
        }
        if (clarifyStatus !== "awaiting_clarification") {
          throw new Error(`10h S_clarify 未进入 awaiting_clarification 状态: ${clarifyStatus}`);
        }
        // 将服务端最近云端会话指回 S1，验证设备 B 首次登录依然恢复 S1 而非 S_clarify
        await fetch(`${controlPlaneUrl}/api/me/cloud-preferences`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ lastActiveSessionId: s1.id })
        });

        // 3) 模拟全新设备 B（空 localStorage，新浏览器上下文）登录同一账号，应自动恢复 S1 及产物预览
        deviceBCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const deviceBPage = await deviceBCtx.newPage();
        attachListeners(deviceBPage, "web-device-b");
        await deviceBPage.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await deviceBPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [bPopup] = await Promise.all([
          deviceBCtx.waitForEvent("page", { timeout: 15_000 }),
          deviceBPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await bPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await bPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await bPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await bPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await bPopup.locator('button[type="submit"]').click();

        await deviceBPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });
        await deviceBPage.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 15_000 });
        const activeS1Class = await deviceBPage
          .locator(`aside[aria-label="左侧导航栏"] [data-session-id="${s1.id}"]`)
          .getAttribute("class");
        if (!activeS1Class?.includes("bg-active")) {
          throw new Error(`10h 设备 B 空 localStorage 登录后未自动恢复到服务端记录的 S1 (${s1.id})`);
        }
        const bText = (await deviceBPage.locator('[data-testid="main-conversation-column"]').textContent()) ?? "";
        if (!bText.includes("Cross-device cloud handoff artifact")) {
          throw new Error("10h 设备 B 恢复 S1 后未显示完整历史消息");
        }
        const resumeScreenshot = await snap(deviceBPage, "10h-cloud-session-cross-device-deeplink.png");
        const telemetry = await collectDomTelemetry(deviceBPage);

        // 4) 设备 B 通过 ?session=<S_clarifyId> 深链直达挂起态会话，应完整恢复澄清卡片与输入保护
        await deviceBPage.goto(`${webUrl}/?session=${encodeURIComponent(sClarifyId)}`, {
          waitUntil: "domcontentloaded",
          timeout: 20_000
        });
        await deviceBPage.locator("text=Clarify task scope").waitFor({ state: "visible", timeout: 15_000 });
        await deviceBPage.locator('[data-testid="composer-interrupt-guard"]').waitFor({ state: "visible", timeout: 8_000 });
        const deepLinkCapsule = await deviceBPage
          .locator('[data-tool-name="request_clarification"]')
          .last()
          .getAttribute("data-tool-status");
        if (deepLinkCapsule !== "awaiting-input") {
          throw new Error(`10h 深链恢复澄清会话后工具胶囊状态应为 awaiting-input，实际: ${deepLinkCapsule}`);
        }

        // 5) 后端越权与无效深链接口校验（Node fetch 验证 403/404 与数据隔离，不污染浏览器全局 httpErrors）
        const memberEmail = "deeplink-other-169@tracking-harness.dev";
        const memberPass = "OtherPass123!";
        await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            email: memberEmail,
            displayName: "Other Member",
            password: memberPass,
            orgRole: "member"
          })
        });
        const otherLoginRes = await fetch(`${controlPlaneUrl}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: memberEmail, password: memberPass, deviceLabel: "E2E 169" })
        });
        const otherTokens = await otherLoginRes.json();
        const crossUserRes = await fetch(
          `${controlPlaneUrl}/api/me/cloud-sessions/resolve?sessionId=${encodeURIComponent(s1.id)}`,
          { headers: { Authorization: `Bearer ${otherTokens.accessToken}` } }
        );
        if (crossUserRes.status !== 403) {
          throw new Error(`10h 跨用户深链访问应返回 403，实际: ${crossUserRes.status}`);
        }
        const crossUserText = await crossUserRes.text();
        if (crossUserText.includes("Cross-device cloud handoff artifact")) {
          throw new Error("10h 越权深链响应泄漏了他人会话内容");
        }

        // 在独立探针页访问无效深链，确认前端渲染中文错误横幅并保留可用工作台（独立监听 pageerror）
        const invalidProbeErrors = [];
        const probeInvalidPage = await deviceBCtx.newPage();
        probeInvalidPage.on("pageerror", (err) => invalidProbeErrors.push(err.message));
        await probeInvalidPage.goto(`${webUrl}/?session=nonexistent_session_169`, {
          waitUntil: "domcontentloaded",
          timeout: 20_000
        });
        const errBanner = probeInvalidPage.locator('[data-testid="session-deeplink-error"]');
        await errBanner.waitFor({ state: "visible", timeout: 15_000 });
        const errBannerText = (await errBanner.textContent()) ?? "";
        if (!errBannerText.includes("会话不存在或当前账号无权访问")) {
          throw new Error(`10h 无效深链中文提示异常: ${errBannerText}`);
        }
        if (invalidProbeErrors.length > 0) {
          throw new Error(`10h 无效深链页触发 JS 异常: ${invalidProbeErrors.join("; ")}`);
        }
        await probeInvalidPage.close();

        return {
          screenshot: resumeScreenshot,
          telemetry,
          s1Id: s1.id,
          s2Id: s2.id,
          sClarifyId,
          persistedLastId,
          errBannerText
        };
      } finally {
        if (deviceBCtx) {
          await deviceBCtx.close().catch(() => {});
        }
        for (const sid of createdSessionIds) {
          await rpcCall("session.delete", { sessionId: sid }, `10h-del-${sid}`).catch(() => {});
        }
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    // 10i. Issue #167：云端会话来源与同步状态、空态与跨设备续会引导、同步失败重试与离线只读恢复
    await runScenario(scenarios, "10i-cloud-session-sync-resume", async () => {
      let emptyListInterceptActive = false;
      let syncFailInterceptActive = false;
      const expandSidebarIfNeeded = async () => {
        const sidebar = page.locator('aside[aria-label="左侧导航栏"]');
        const expandBtn = page.getByRole("button", { name: "展开左侧导航栏", exact: true });
        await Promise.race([
          sidebar.waitFor({ state: "visible", timeout: 15_000 }),
          expandBtn.waitFor({ state: "visible", timeout: 15_000 })
        ]);
        if (!(await sidebar.isVisible().catch(() => false))) {
          await expandBtn.click();
          await sidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        return sidebar;
      };

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        const sidebar = await expandSidebarIfNeeded();

        const firstRow = sidebar.locator("[data-session-id]").first();
        await firstRow.waitFor({ state: "visible", timeout: 8_000 });
        // #195：云端同步正常（synced）时，侧栏同步条与正常会话行 sync-meta 不应常驻展示
        if ((await sidebar.getByTestId("sidebar-cloud-sync-bar").count()) > 0) {
          throw new Error("10i 云端同步正常时不应常驻显示 sidebar-cloud-sync-bar");
        }
        if ((await firstRow.getByTestId("session-sync-meta").count()) > 0) {
          throw new Error("10i 云端同步正常时会话行不应常驻显示 session-sync-meta");
        }
        const firstBtnTitle = (await firstRow.locator("button").first().getAttribute("title")) ?? "";
        if (!firstBtnTitle.includes("来源：云端")) {
          throw new Error(
            `10i 会话行悬停 title 缺少云端来源详情: title=${firstBtnTitle}`
          );
        }
        if (
          firstBtnTitle.includes("已同步") ||
          firstBtnTitle.includes("同步中") ||
          firstBtnTitle.includes("同步：")
        ) {
          throw new Error(`10i 正常态悬停 title 不得出现同步文案: title=${firstBtnTitle}`);
        }
        const sidebarTextNormal = (await sidebar.textContent()) ?? "";
        if (
          sidebarTextNormal.includes("已同步") ||
          sidebarTextNormal.includes("同步中") ||
          sidebarTextNormal.includes("云端同步")
        ) {
          throw new Error(`10i 正常态侧栏不得出现同步文案: ${sidebarTextNormal}`);
        }

        // #196：新建草稿空会话页不应显示「最近云端会话」或「尚无可恢复的云端会话」续会卡片，可从侧栏点击进入已有会话
        await sidebar.getByRole("button", { name: "新建对话", exact: true }).click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 5_000 });
        if (
          (await page.getByTestId("cloud-resume-guidance-card").count()) > 0 ||
          (await page.getByTestId("cloud-resume-empty-card").count()) > 0
        ) {
          throw new Error("10i 空会话首屏不应渲染云端续会引导卡片");
        }
        const lightTelemetry = await collectDomTelemetry(page);
        const lightScreenshot = await snap(page, "10i-cloud-sync-resume-light.png");

        await firstRow.locator("button").first().click();
        await page.waitForFunction(
          () => !document.querySelector('[data-draft-new-session="true"]'),
          undefined,
          { timeout: 8_000 }
        );

        // 模拟工作区暂无可恢复云端会话时的极简空态（不展示「尚无可恢复的云端会话」）
        emptyListInterceptActive = true;
        await page.route("**/rpc", async (route) => {
          const req = route.request();
          let parsed = null;
          try {
            parsed = req.postDataJSON();
          } catch {
            parsed = null;
          }
          if (emptyListInterceptActive && parsed && parsed.method === "session.list") {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: [] })
            });
            return;
          }
          await route.continue();
        });
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await page.waitForFunction(
          () => {
            const aside = document.querySelector('aside[aria-label="左侧导航栏"]');
            return Boolean(aside && aside.querySelectorAll("[data-session-id]").length === 0 && (aside.textContent || "").includes("暂无对话记录"));
          },
          undefined,
          { timeout: 10_000 }
        );
        await sidebar.getByRole("button", { name: "新建对话", exact: true }).click();
        if (
          (await sidebar.getByTestId("sidebar-cloud-empty-hint").count()) > 0 ||
          (await page.getByTestId("cloud-resume-empty-card").count()) > 0
        ) {
          throw new Error("10i 空会话列表时不应再显示「尚无可恢复的云端会话」引导");
        }
        emptyListInterceptActive = false;
        await page.unroute("**/rpc");
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await sidebar.locator("[data-session-id]").first().waitFor({ state: "visible", timeout: 10_000 });

        // #222：模拟连接失败，验证错误横幅与「重试连接」「稍后查看」（不含「在本机继续」与「同步失败」）
        syncFailInterceptActive = true;
        await page.route("**/rpc", async (route) => {
          const req = route.request();
          let parsed = null;
          try {
            parsed = req.postDataJSON();
          } catch {
            parsed = null;
          }
          if (syncFailInterceptActive && parsed && parsed.method === "session.get") {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: parsed.id,
                error: { code: -32000, message: "模拟云端连接超时 (503)" }
              })
            });
            return;
          }
          await route.continue();
        });

        await sidebar.locator("[data-session-id] button").first().click();
        const errBanner = page.getByTestId("session-sync-banner");
        await errBanner.waitFor({ state: "visible", timeout: 8_000 });
        if ((await errBanner.getAttribute("data-sync-kind")) !== "error") {
          throw new Error(`10i 失败横幅类型异常: ${await errBanner.getAttribute("data-sync-kind")}`);
        }
        const errBannerText = (await errBanner.textContent()) ?? "";
        if (
          errBannerText.includes("同步失败") ||
          errBannerText.includes("在本机继续") ||
          errBannerText.includes("云端同步")
        ) {
          throw new Error(`10i 失败横幅残留禁止文案: ${errBannerText}`);
        }
        await page.getByTestId("sync-banner-retry-btn").waitFor({ state: "visible", timeout: 3_000 });
        if ((await page.getByTestId("sync-banner-continue-local-btn").count()) !== 0) {
          throw new Error("10i #222 不得再渲染 sync-banner-continue-local-btn");
        }
        await page.getByTestId("sync-banner-defer-btn").waitFor({ state: "visible", timeout: 3_000 });

        await page.locator('button[title="切换到深色主题"]').click();
        await page.waitForTimeout(200);
        const darkErrorTelemetry = await collectDomTelemetry(page);
        const darkErrorScreenshot = await snap(page, "10i-cloud-sync-error-dark.png");

        syncFailInterceptActive = false;
        await page.unroute("**/rpc");
        await page.getByTestId("sync-banner-retry-btn").click();
        await errBanner.waitFor({ state: "hidden", timeout: 8_000 });
        await page.waitForFunction(
          () => document.querySelector('[data-testid="sidebar-cloud-sync-bar"]') === null,
          undefined,
          { timeout: 8_000 }
        );

        // #222：离线只读验证（无「在本机继续」、稍后查看不解锁输入、恢复 online 后重新查询解除只读）
        await page.evaluate(() => window.dispatchEvent(new Event("offline")));
        await errBanner.waitFor({ state: "visible", timeout: 5_000 });
        if ((await errBanner.getAttribute("data-sync-kind")) !== "offline") {
          throw new Error(`10i 离线横幅类型异常: ${await errBanner.getAttribute("data-sync-kind")}`);
        }
        const offlineBannerText = (await errBanner.textContent()) ?? "";
        if (
          offlineBannerText.includes("已同步") ||
          offlineBannerText.includes("在本机继续") ||
          offlineBannerText.includes("重新同步")
        ) {
          throw new Error(`10i 离线横幅残留同步或本机继续文案: ${offlineBannerText}`);
        }
        if ((await page.getByTestId("sync-banner-continue-local-btn").count()) !== 0) {
          throw new Error("10i 离线态不得存在「在本机继续」按钮");
        }
        await sidebar
          .locator('[data-testid="sidebar-cloud-sync-bar"][data-sync-status="offline"]')
          .waitFor({ state: "visible", timeout: 5_000 });
        const offlineGuard = page.getByTestId("composer-offline-readonly-guard");
        await offlineGuard.waitFor({ state: "visible", timeout: 5_000 });
        const offlineGuardText = (await offlineGuard.textContent()) ?? "";
        if (offlineGuardText.includes("在本机继续")) {
          throw new Error(`10i 离线输入守卫不得出现「在本机继续」: ${offlineGuardText}`);
        }
        await page.getByTestId("sync-banner-defer-btn").click();
        await errBanner.waitFor({ state: "hidden", timeout: 5_000 });
        await offlineGuard.waitFor({ state: "visible", timeout: 5_000 });

        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await offlineGuard.waitFor({ state: "hidden", timeout: 8_000 });
        await page.waitForFunction(
          () => document.querySelector('[data-testid="sidebar-cloud-sync-bar"]') === null,
          undefined,
          { timeout: 8_000 }
        );

        return {
          lightScreenshot,
          darkErrorScreenshot,
          telemetry: lightTelemetry,
          darkErrorTelemetry
        };
      } finally {
        emptyListInterceptActive = false;
        syncFailInterceptActive = false;
        await page.unroute("**/rpc").catch(() => {});
        const lightSwitch = page.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click().catch(() => {});
        }
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 10j. Issue #171：沙箱遇验证码或登录时从其他设备完成 Human Takeover、VNC 票据安全与双端同步
    await runScenario(scenarios, "10j-human-takeover-cross-device", async () => {
      const rpc10j = async (method, params, id, extraHeaders = {}) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`,
            ...extraHeaders
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const expandSidebarIfNeeded = async (targetPage) => {
        const sidebar = targetPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          const openBtn = targetPage.locator('button[aria-label="展开左侧导航栏"]');
          if (await openBtn.isVisible().catch(() => false)) {
            await openBtn.click();
            await sidebar.waitFor({ state: "visible", timeout: 5_000 });
          }
        }
        return sidebar;
      };

      const createdSessionIds = [];
      // 1. Node 侧校验中控 /vnc/:sessionId 一次性票据安全闭环（不触发浏览器 consoleErrors）
      const vncProbeSess = await rpc10j("session.create", { title: "10j VNC Ticket Probe" }, "10j-vnc-probe-sess");
      const probeVncSessionId = vncProbeSess.id;
      createdSessionIds.push(probeVncSessionId);

      const unauthVnc = await fetch(`${controlPlaneUrl}/vnc/${encodeURIComponent(probeVncSessionId)}`);
      await unauthVnc.body?.cancel().catch(() => {});
      if (unauthVnc.status !== 401) {
        throw new Error(`10j 无票据访问 /vnc 应返回 401，实际: ${unauthVnc.status}`);
      }
      const wsTicketForVnc = await fetch(`${controlPlaneUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${e2eAuth.accessToken}`
        },
        body: JSON.stringify({ purpose: "ws", sessionId: probeVncSessionId })
      });
      const wsTicketJson = await wsTicketForVnc.json();
      const wrongPurposeVnc = await fetch(
        `${controlPlaneUrl}/vnc/${encodeURIComponent(probeVncSessionId)}?ticket=${encodeURIComponent(wsTicketJson.ticket)}`
      );
      await wrongPurposeVnc.body?.cancel().catch(() => {});
      if (wrongPurposeVnc.status !== 403) {
        throw new Error(`10j 错 purpose 票据访问 /vnc 应返回 403，实际: ${wrongPurposeVnc.status}`);
      }
      const vncTicket1Res = await fetch(`${controlPlaneUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${e2eAuth.accessToken}`
        },
        body: JSON.stringify({ purpose: "vnc", sessionId: probeVncSessionId })
      });
      if (vncTicket1Res.status !== 200) {
        throw new Error(`10j 申请 VNC 票据失败: ${vncTicket1Res.status}`);
      }
      const vncTicket1 = (await vncTicket1Res.json()).ticket;
      if (!vncTicket1 || !String(vncTicket1).startsWith("wst_")) {
        throw new Error(`10j VNC 票据格式异常: ${vncTicket1}`);
      }

      const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await contextB.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
      const pageB = await contextB.newPage();
      attachListeners(pageB, "web-takeover-b");

      const resumePayloadsB = [];
      const resumePayloadsA = [];
      pageB.on("request", (req) => {
        if (req.url().endsWith("/rpc") && req.postData()?.includes("session.resumeTakeover")) {
          try {
            resumePayloadsB.push(JSON.parse(req.postData() || "{}").params ?? null);
          } catch {
            // 忽略非 JSON 请求
          }
        }
      });
      const onPageAResumeRequest = (req) => {
        if (req.url().endsWith("/rpc") && req.postData()?.includes("session.resumeTakeover")) {
          try {
            resumePayloadsA.push(JSON.parse(req.postData() || "{}").params ?? null);
          } catch {
            // 忽略非 JSON 请求
          }
        }
      };
      page.on("request", onPageAResumeRequest);

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await expandSidebarIfNeeded(page);

        // 2. 设备 B 独立上下文登录同一账号
        await pageB.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await pageB.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popupB] = await Promise.all([
          contextB.waitForEvent("page", { timeout: 15_000 }),
          pageB.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popupB.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popupB.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popupB.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popupB.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popupB.locator('button[type="submit"]').click();
        await pageB
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        await expandSidebarIfNeeded(pageB);

        // 3. 设备 A 新建会话并触发验证码 Human Takeover
        const beforeIds = new Set((await rpc10j("session.list", {}, "10j-before-list")).map((s) => s.id));
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await sendPrompt(page, "[takeover] 跨设备验证码人工接管闭环");
        await page
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });

        const listAfterCreate = await rpc10j("session.list", {}, "10j-after-create");
        const takeoverSess = listAfterCreate.find((s) => !beforeIds.has(s.id));
        if (!takeoverSess) {
          throw new Error("10j 未定位到设备 A 创建的接管会话");
        }
        createdSessionIds.push(takeoverSess.id);

        // 4. 设备 B 通过侧边栏活跃区发现 awaiting_takeover 会话并点击接手
        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const takeoverRowB = pageB.getByTestId(`sidebar-running-item-${takeoverSess.id}`);
        await takeoverRowB.waitFor({ state: "visible", timeout: 10_000 });
        await takeoverRowB.click();
        await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 10_000 });

        // 仅收起面板不得触发 session.resumeTakeover，两端均维持 awaiting_takeover
        await pageB.locator('[data-testid="takeover-close-pane-btn"]').click();
        await pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 5_000 });
        if (resumePayloadsB.length !== 0) {
          throw new Error(`10j 仅收起接管面板不应发送 session.resumeTakeover: ${JSON.stringify(resumePayloadsB)}`);
        }
        await pageB.locator('[data-testid="composer-reopen-takeover-btn"]').click();
        await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 5_000 });

        const telemetryB = await collectDomTelemetry(pageB);
        if (telemetryB.horizontalOverflowPx > 0 || telemetryB.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`10j 设备 B 接管画面遥测异常: ${JSON.stringify(telemetryB)}`);
        }
        const deviceBShot = await snap(pageB, "10j-cross-device-takeover-device-b.png");

        // 5. 设备 B 直接点击「我已完成，交还 Agent」-> 两端接管面板同步收起并恢复空闲
        const completeBtnB = pageB.locator('[data-testid="takeover-complete-btn"]');
        await completeBtnB.waitFor({ state: "visible", timeout: 5_000 });
        if (await completeBtnB.isDisabled()) {
          throw new Error("10j 设备 B 在 awaiting_takeover 态下交还按钮不应禁用");
        }
        await completeBtnB.click();

        await pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 });
        await page.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 });
        await page
          .locator('[data-testid="composer-interrupt-guard"]')
          .waitFor({ state: "detached", timeout: 10_000 });
        if (resumePayloadsB.length !== 1 || resumePayloadsB[0]?.resolution !== "resumed") {
          throw new Error(`10j 设备 B 交还载荷异常: ${JSON.stringify(resumePayloadsB)}`);
        }

        const deviceASyncedTelemetry = await collectDomTelemetry(page);
        if (deviceASyncedTelemetry.horizontalOverflowPx > 0) {
          throw new Error(`10j 设备 A 同步后存在水平溢出: ${JSON.stringify(deviceASyncedTelemetry)}`);
        }
        const deviceASyncedShot = await snap(page, "10j-cross-device-takeover-device-a-synced.png");

        // 6. 同一会话由已接管控制的设备 B 再次触发登录墙，验证设备 A 点击「取消接管」(aborted) 两端同步收起
        await pageB
          .locator('[data-testid="composer-control-banner"]')
          .waitFor({ state: "detached", timeout: 10_000 })
          .catch(() => {});
        await pageB.waitForFunction(
          () => {
            const ta = document.querySelector("textarea");
            const stopBtn = document.querySelector('button[aria-label="停止生成"]');
            return Boolean(ta && !ta.disabled && !stopBtn && !ta.placeholder.includes("其他设备"));
          },
          undefined,
          { timeout: 10_000 }
        );
        await sendPrompt(pageB, "[takeover:login] 跨设备登录接管取消闭环");
        await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        await page
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        await page.locator('[data-testid="takeover-cancel-btn"]').click();
        await page.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 });
        await pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 });
        if (resumePayloadsB.length !== 1 || resumePayloadsB[0]?.resolution !== "resumed") {
          throw new Error(`10j 设备 B 交还载荷异常: ${JSON.stringify(resumePayloadsB)}`);
        }
        if (resumePayloadsA.length !== 1 || resumePayloadsA[0]?.resolution !== "aborted") {
          throw new Error(`10j 设备 A 取消接管载荷异常: ${JSON.stringify(resumePayloadsA)}`);
        }

        return {
          deviceBShot,
          deviceASyncedShot,
          telemetryB,
          deviceASyncedTelemetry,
          takeoverSessionId: takeoverSess.id,
          resumePayloadsB,
          resumePayloadsA
        };
      } finally {
        page.off("request", onPageAResumeRequest);
        await contextB.close().catch(() => {});
        for (const sid of createdSessionIds) {
          await rpc10j("session.delete", { sessionId: sid }, `10j-del-${sid}`).catch(() => {});
        }
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    // 18. Issue #173：第二客户端登录发现运行中会话、实时增量跟随、接管纠偏/中止、审批/澄清恢复、互斥与越权拦截
    await runScenario(scenarios, "18-remote-takeover-second-client-steer", async () => {
      const rpc18Raw = async (method, params, id, extraHeaders = {}, token = e2eAuth.accessToken) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
            ...extraHeaders
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const text = await res.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        return { status: res.status, text, json };
      };

      const rpc18 = async (method, params, id, extraHeaders = {}) => {
        const res = await rpc18Raw(method, params, id, extraHeaders);
        if (!res.json || res.json.error) {
          throw new Error(`RPC ${method} 失败 (HTTP ${res.status}): ${res.text}`);
        }
        return res.json.result;
      };

      const expandSidebarIfNeeded = async (targetPage) => {
        await targetPage
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        const sidebar = targetPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          await targetPage.locator('button[aria-label="展开左侧导航栏"]').click();
          await sidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        return sidebar;
      };

      const pollSessionUntil = async (predicate, label, timeoutMs = 12_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const list = await rpc18("session.list", {}, `18-poll-${Date.now()}`);
          const hit = Array.isArray(list) ? list.find(predicate) : null;
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 60));
        }
        throw new Error(`18 轮询会话超时: ${label}`);
      };

      const origSettings = await rpc18("settings.get", {}, "18-orig-settings");
      const mockModel = (origSettings?.models ?? []).find(
        (m) => m.enabled && (m.provider === "mock" || String(m.model).includes("mock"))
      );
      let switchedModel = false;
      const createdSessionIds = [];
      const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await contextB.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
      const pageB = await contextB.newPage();
      attachListeners(pageB, "web-device-b-18");

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await expandSidebarIfNeeded(page);

        if (mockModel && origSettings?.activeModelId !== mockModel.id) {
          await rpc18("settings.update", { activeModelId: mockModel.id }, "18-set-mock-model");
          switchedModel = true;
          await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
          await expandSidebarIfNeeded(page);
        }

        // 前置：设备 B 独立浏览器上下文完成同账号 SSO 登录并就绪
        await pageB.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await pageB.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popupB] = await Promise.all([
          contextB.waitForEvent("page", { timeout: 15_000 }),
          pageB.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popupB.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popupB.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popupB.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popupB.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popupB.locator('button[type="submit"]').click();
        await expandSidebarIfNeeded(pageB);

        // 阶段 A：第二客户端发现 running 会话、实时流式增量跟随（非静态历史）、接管并中止 + 原设备失权互斥
        const knownBeforeAbort = new Set((await rpc18("session.list", {}, "18a-before-list")).map((s) => s.id));
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await sendPrompt(page, "[slow:5000] 远程跨设备实时跟随与中止门禁");

        const sAbort = await pollSessionUntil(
          (s) => !knownBeforeAbort.has(s.id) && s.status === "running",
          "sAbort running"
        );
        const sAbortId = sAbort.id;
        const origControllerA = sAbort.control?.controllerClientId ?? "";
        createdSessionIds.push(sAbortId);
        if (!origControllerA) {
          throw new Error("18a 设备 A 发起会话后缺少 control.controllerClientId");
        }

        const activeAbortRes = await fetch(
          `${controlPlaneUrl}/api/me/active-sessions`,
          { headers: { Authorization: `Bearer ${e2eAuth.accessToken}` } }
        );
        const activeAbortRows = await activeAbortRes.json();
        if (!Array.isArray(activeAbortRows) || !activeAbortRows.some((r) => r?.session?.id === sAbortId)) {
          throw new Error(`18a /api/me/active-sessions 未包含运行中会话 ${sAbortId}`);
        }

        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const abortItemB = pageB.getByTestId(`sidebar-running-item-${sAbortId}`);
        await abortItemB.waitFor({ state: "visible", timeout: 8_000 });
        await abortItemB.click();

        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "visible", timeout: 8_000 });
        if (
          (await pageB.locator('input[aria-label="向运行中的助手发送补充指令"]').count()) !== 0 ||
          (await pageB.locator('button:has-text("停止")').count()) !== 0
        ) {
          throw new Error("18a 观察者未接管前不应显示纠偏输入框或停止按钮");
        }

        // 验证设备 B 实时增量接收流式文本，而不是只渲染打开时的静态历史
        const initialStreamLen = await pageB.evaluate(() => {
          const blocks = document.querySelectorAll('[data-message-role="assistant"] [data-testid="editorial-prose-block"]');
          const last = blocks[blocks.length - 1];
          return (last?.textContent || "").length;
        });
        await pageB.waitForFunction(
          (prevLen) => {
            const blocks = document.querySelectorAll('[data-message-role="assistant"] [data-testid="editorial-prose-block"]');
            const last = blocks[blocks.length - 1];
            return Boolean(last && (last.textContent || "").length > prevLen);
          },
          initialStreamLen,
          { timeout: 6_000 }
        );

        // 紧接着在 5s 窗口内接管并点击「停止」中止任务
        await pageB.getByTestId("remote-control-takeover-btn").click();
        await pageB.getByTestId("remote-control-confirm-bar").waitFor({ state: "visible", timeout: 5_000 });
        await pageB.getByTestId("remote-control-confirm-btn").click();
        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "hidden", timeout: 8_000 });

        const stopBtnB = pageB.locator('button:has-text("停止")');
        await stopBtnB.waitFor({ state: "visible", timeout: 5_000 });
        await stopBtnB.click();
        await stopBtnB.waitFor({ state: "hidden", timeout: 10_000 });
        await pageB.locator('button[aria-label="发送消息"]').waitFor({ state: "visible", timeout: 10_000 });

        const detailAfterAbort = await rpc18("session.get", { sessionId: sAbortId }, "18a-detail-aborted");
        if (detailAfterAbort?.session?.status !== "paused") {
          throw new Error(`18a 设备 B 中止后会话状态应为 paused，实际: ${detailAfterAbort?.session?.status}`);
        }

        // 断言设备 A 已失权并进入「已在其他设备被接管」只读态
        const takenOverBannerA = page.getByTestId("remote-control-taken-over-banner");
        await takenOverBannerA.waitFor({ state: "visible", timeout: 8_000 });
        const bannerAText = (await takenOverBannerA.textContent()) ?? "";
        if (!bannerAText.includes("已在其他设备")) {
          throw new Error(`18a 设备 A 横幅未展示「已在其他设备被接管」: ${bannerAText}`);
        }
        if (
          (await page.locator('input[aria-label="向运行中的助手发送补充指令"]').count()) !== 0 ||
          (await page.locator('button:has-text("停止")').count()) !== 0
        ) {
          throw new Error("18a 设备 A 被接管并中止后不应保留运行控制条");
        }
        const composerA = page.getByTestId("composer-input");
        await composerA.fill("被接管后不可发送的普通消息");
        if (!(await page.locator('button[aria-label="发送消息"]').isDisabled())) {
          throw new Error("18a 设备 A 被接管后普通消息发送按钮未禁用");
        }
        await composerA.fill("");

        const staleSteerOnAbort = await rpc18Raw(
          "session.steer",
          { sessionId: sAbortId, content: "stale-steer" },
          "18a-stale-steer",
          { "X-Harness-Client-Id": origControllerA }
        );
        if (!staleSteerOnAbort.json?.error) {
          throw new Error("18a 原设备 clientId 在失权后仍被允许调用 session.steer");
        }

        const abortTelemetry = await collectDomTelemetry(page);
        if (abortTelemetry.horizontalOverflowPx > 0 || abortTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`18a 设备 A 只读被接管态遥测异常: ${JSON.stringify(abortTelemetry)}`);
        }
        const abortDeviceAShot = await snap(page, "18a-remote-takeover-abort-device-a-readonly.png");

        // 阶段 B：第二客户端接管 running 会话并发送 mid-flight steering + 原设备失权 + 双端同步完成
        const knownBeforeSteer = new Set((await rpc18("session.list", {}, "18b-before-list")).map((s) => s.id));
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await sendPrompt(page, "[slow-tool:4800] 远程接管实时纠偏门禁");

        const sSteer = await pollSessionUntil(
          (s) => !knownBeforeSteer.has(s.id) && s.status === "running",
          "sSteer running"
        );
        const sSteerId = sSteer.id;
        const steerControllerA = sSteer.control?.controllerClientId ?? origControllerA;
        createdSessionIds.push(sSteerId);

        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const steerItemB = pageB.getByTestId(`sidebar-running-item-${sSteerId}`);
        await steerItemB.waitFor({ state: "visible", timeout: 8_000 });
        await steerItemB.click();

        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByTestId("remote-control-takeover-btn").click();
        await pageB.getByTestId("remote-control-confirm-bar").waitFor({ state: "visible", timeout: 5_000 });
        await pageB.getByTestId("remote-control-confirm-btn").click();

        await page.getByTestId("remote-control-taken-over-banner").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "hidden", timeout: 8_000 });

        const staleSteerBPhase = await rpc18Raw(
          "session.steer",
          { sessionId: sSteerId, content: "stale-a-steer" },
          "18b-stale-steer",
          { "X-Harness-Client-Id": steerControllerA }
        );
        if (!staleSteerBPhase.json?.error) {
          throw new Error("18b 原设备在被接管后仍能发送 session.steer");
        }

        const steerInputB = pageB.locator('input[aria-label="向运行中的助手发送补充指令"]');
        await steerInputB.waitFor({ state: "visible", timeout: 8_000 });
        await steerInputB.fill("门禁173跨端纠偏生效");
        await pageB.locator('button[aria-label="发送补充指令"]').click();

        await pageB
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "门禁173跨端纠偏生效" })
          .waitFor({ state: "visible", timeout: 15_000 });
        await page
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "门禁173跨端纠偏生效" })
          .waitFor({ state: "visible", timeout: 15_000 });
        await pageB
          .locator('[data-testid="agent-activity-bar"][data-activity-state="complete"]')
          .last()
          .waitFor({ state: "attached", timeout: 10_000 });

        const steerTelemetry = await collectDomTelemetry(pageB);
        if (steerTelemetry.horizontalOverflowPx > 0 || steerTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`18b 纠偏同步后遥测异常: ${JSON.stringify(steerTelemetry)}`);
        }
        const steerSyncedShot = await snap(pageB, "18b-remote-takeover-steer-synced.png");

        // 阶段 C-1：awaiting_approval 跨设备接管与批准恢复
        const knownBeforeApproval = new Set((await rpc18("session.list", {}, "18c1-before-list")).map((s) => s.id));
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await selectCustomOption(
          page,
          page.locator('[data-select-trigger="true"][aria-label="执行权限模式"]'),
          "ask"
        );
        await sendPrompt(page, "[write:/remote-approval-173.md] 跨设备审批门禁验证");

        const sApproval = await pollSessionUntil(
          (s) => !knownBeforeApproval.has(s.id) && s.status === "awaiting_approval",
          "sApproval awaiting_approval"
        );
        const sApprovalId = sApproval.id;
        createdSessionIds.push(sApprovalId);
        await page.locator("text=需要工具审批：write_file").waitFor({ state: "visible", timeout: 10_000 });

        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const approvalItemB = pageB.getByTestId(`sidebar-running-item-${sApprovalId}`);
        await approvalItemB.waitFor({ state: "visible", timeout: 8_000 });
        await approvalItemB.click();

        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByTestId("interrupt-remote-readonly-notice").waitFor({ state: "visible", timeout: 8_000 });
        if (!(await pageB.locator('button:has-text("批准执行")').isDisabled())) {
          throw new Error("18c1 设备 B 未接管前「批准执行」按钮应为禁用态");
        }

        await pageB.getByTestId("remote-control-takeover-btn").click();
        await pageB.getByTestId("remote-control-confirm-btn").click();

        await page.getByTestId("remote-control-taken-over-banner").waitFor({ state: "visible", timeout: 8_000 });
        await page.getByTestId("interrupt-remote-readonly-notice").waitFor({ state: "visible", timeout: 8_000 });
        if (!(await page.locator('button:has-text("批准执行")').isDisabled())) {
          throw new Error("18c1 设备 A 被接管后「批准执行」按钮应转为禁用态");
        }
        await pageB.getByTestId("interrupt-remote-readonly-notice").waitFor({ state: "hidden", timeout: 8_000 });
        const approveBtnB = pageB.locator('button:has-text("批准执行")');
        if (await approveBtnB.isDisabled()) {
          throw new Error("18c1 设备 B 接管后「批准执行」按钮仍被禁用");
        }

        const approvalTelemetry = await collectDomTelemetry(pageB);
        if (approvalTelemetry.horizontalOverflowPx > 0 || approvalTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`18c1 审批接管界面遥测异常: ${JSON.stringify(approvalTelemetry)}`);
        }
        const approvalDeviceBShot = await snap(pageB, "18c-remote-takeover-approval-device-b.png");

        await approveBtnB.click();
        await pageB.locator("text=需要工具审批：write_file").waitFor({ state: "hidden", timeout: 15_000 });
        await page.locator("text=需要工具审批：write_file").waitFor({ state: "hidden", timeout: 15_000 });
        await pageB
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "write_file" })
          .waitFor({ state: "visible", timeout: 15_000 });
        await page
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "write_file" })
          .waitFor({ state: "visible", timeout: 15_000 });

        const detailAfterApproval = await rpc18("session.get", { sessionId: sApprovalId }, "18c1-after-detail");
        if (detailAfterApproval?.session?.status !== "idle") {
          throw new Error(`18c1 审批恢复后会话状态应为 idle，实际: ${detailAfterApproval?.session?.status}`);
        }
        const writtenApprovalFile = await rpc18(
          "workspace.readFile",
          { sessionId: sApprovalId, path: "/remote-approval-173.md" },
          "18c1-read-file"
        );
        if (!String(writtenApprovalFile?.content ?? "").includes("跨设备审批门禁验证")) {
          throw new Error("18c1 批准执行后工作区文件未落盘预期内容");
        }

        // 阶段 C-2：awaiting_clarification 跨设备接管与澄清恢复
        const knownBeforeClarify = new Set((await rpc18("session.list", {}, "18c2-before-list")).map((s) => s.id));
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        const permSelectA = page.locator('[data-select-trigger="true"][aria-label="执行权限模式"]');
        if ((await permSelectA.getAttribute("data-value")) !== "auto") {
          await selectCustomOption(page, permSelectA, "auto");
        }
        await sendPrompt(page, "[clarify] 跨设备澄清门禁验证");

        const sClarify = await pollSessionUntil(
          (s) => !knownBeforeClarify.has(s.id) && s.status === "awaiting_clarification",
          "sClarify awaiting_clarification"
        );
        const sClarifyId = sClarify.id;
        createdSessionIds.push(sClarifyId);

        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const clarifyItemB = pageB.getByTestId(`sidebar-running-item-${sClarifyId}`);
        await clarifyItemB.waitFor({ state: "visible", timeout: 8_000 });
        await clarifyItemB.click();

        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByTestId("interrupt-remote-readonly-notice").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.locator('button[role="radio"]:has-text("Markdown Report")').click();
        if (!(await pageB.locator('button:has-text("继续")').isDisabled())) {
          throw new Error("18c2 设备 B 未接管前澄清卡片「继续」按钮应保持禁用");
        }

        await pageB.getByTestId("remote-control-takeover-btn").click();
        await pageB.getByTestId("remote-control-confirm-btn").click();

        await page.getByTestId("remote-control-taken-over-banner").waitFor({ state: "visible", timeout: 8_000 });
        await page.getByTestId("interrupt-remote-readonly-notice").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByTestId("interrupt-remote-readonly-notice").waitFor({ state: "hidden", timeout: 8_000 });

        const continueClarifyB = pageB.locator('button:has-text("继续")');
        if (await continueClarifyB.isDisabled()) {
          throw new Error("18c2 设备 B 接管后澄清卡片「继续」按钮仍被禁用");
        }
        await continueClarifyB.click();

        await pageB.locator("text=Clarify task scope").waitFor({ state: "hidden", timeout: 15_000 });
        await page.locator("text=Clarify task scope").waitFor({ state: "hidden", timeout: 15_000 });
        await pageB
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "request_clarification" })
          .waitFor({ state: "visible", timeout: 15_000 });
        await page
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "request_clarification" })
          .waitFor({ state: "visible", timeout: 15_000 });
        const detailAfterClarify = await rpc18("session.get", { sessionId: sClarifyId }, "18c2-after-detail");
        if (detailAfterClarify?.session?.status !== "idle") {
          throw new Error(`18c2 澄清恢复后会话状态应为 idle，实际: ${detailAfterClarify?.session?.status}`);
        }

        // 阶段 D：无权限用户越权订阅/操控拦截与零内容泄漏（通过 Node fetch 执行，避免污染浏览器 httpErrors）
        const unauthEmail = "remote-unauth-173@tracking-harness.dev";
        const unauthPass = "UnauthPass123!";
        await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            email: unauthEmail,
            displayName: "Unauth Member 173",
            password: unauthPass,
            orgRole: "member"
          })
        });
        const unauthLoginRes = await fetch(`${controlPlaneUrl}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: unauthEmail, password: unauthPass, deviceLabel: "E2E 173 Unauth" })
        });
        if (!unauthLoginRes.ok) {
          throw new Error(`18d 无权限对照账号登录失败: HTTP ${unauthLoginRes.status}`);
        }
        const unauthTokens = await unauthLoginRes.json();
        const unauthToken = unauthTokens.accessToken;
        const unauthWsRes = await fetch(`${controlPlaneUrl}/api/me/workspaces`, {
          headers: { Authorization: `Bearer ${unauthToken}` }
        });
        const unauthWsList = await unauthWsRes.json();
        if (!Array.isArray(unauthWsList) || unauthWsList.length !== 0) {
          throw new Error(`18d 对照账号不应存在默认工作区: ${JSON.stringify(unauthWsList)}`);
        }
        const unauthOwnCreate = await rpc18Raw(
          "session.create",
          { title: "18d Unauth Own Session" },
          "18d-create-own",
          {},
          unauthToken
        );
        const unauthSessionId = unauthOwnCreate.json?.result?.id ?? "";
        try {
          const sensitiveNeedles = [
            "门禁173跨端纠偏生效",
            "跨设备审批门禁验证",
            "远程跨设备实时跟随与中止门禁",
            sSteerId,
            sApprovalId
          ];
          const assertNoLeak = (rawText, label) => {
            for (const needle of sensitiveNeedles) {
              if (rawText.includes(needle)) {
                throw new Error(`18d 越权响应 (${label}) 泄漏了他人会话内容: ${needle}`);
              }
            }
          };

          const unauthListRpc = await rpc18Raw("session.list", {}, "18d-session.list", {}, unauthToken);
          if (unauthListRpc.status !== 200) {
            throw new Error(`18d 对照账号自身 session.list 应返回 200，实际: ${unauthListRpc.status}`);
          }
          assertNoLeak(unauthListRpc.text, "rpc:session.list");

          for (const [method, params] of [
            ["session.get", { sessionId: sSteerId }],
            ["session.takeoverControl", { sessionId: sSteerId, clientId: "unauth-173" }],
            ["session.steer", { sessionId: sSteerId, content: "hijack" }],
            ["session.abort", { sessionId: sSteerId }],
            ["session.resumeApproval", { sessionId: sApprovalId, interruptId: "int-1", decision: "approve" }],
            ["session.resumeClarification", { sessionId: sClarifyId, interruptId: "int-2", answers: {} }]
          ]) {
            const forbiddenRpc = await rpc18Raw(
              method,
              params,
              `18d-${method}`,
              { "X-Harness-Client-Id": "unauth-173" },
              unauthToken
            );
            if (forbiddenRpc.status !== 403) {
              throw new Error(`18d 越权 RPC ${method} 应返回 403，实际: ${forbiddenRpc.status}`);
            }
            assertNoLeak(forbiddenRpc.text, `rpc:${method}`);
          }

          for (const purpose of ["ws", "sse"]) {
            const ticketRes = await fetch(`${controlPlaneUrl}/api/auth/ws-ticket`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${unauthToken}`
              },
              body: JSON.stringify({ purpose, sessionId: sSteerId })
            });
            if (ticketRes.status !== 403) {
              throw new Error(`18d 越权申请 ${purpose} 票据应返回 403，实际: ${ticketRes.status}`);
            }
          }

          for (const [url, headers, label] of [
            [
              `${controlPlaneUrl}/events/${encodeURIComponent(sSteerId)}`,
              { Authorization: `Bearer ${unauthToken}` },
              "sse-bearer-other-session"
            ],
            [
              `${controlPlaneUrl}/events/${encodeURIComponent(sSteerId)}`,
              { Authorization: `Bearer ${unauthToken}`, "X-Session-Id": sSteerId },
              "sse-header-session"
            ]
          ]) {
            const sseForbidden = await fetch(url, { headers });
            const bodyText = await sseForbidden.text();
            if (sseForbidden.status !== 403) {
              throw new Error(`18d 越权 ${label} 应返回 403，实际: ${sseForbidden.status}`);
            }
            assertNoLeak(bodyText, label);
          }

          const unauthNoHeaderSse = await fetch(`${controlPlaneUrl}/events/${encodeURIComponent(sSteerId)}`);
          await unauthNoHeaderSse.body?.cancel().catch(() => {});
          if (unauthNoHeaderSse.status !== 401) {
            throw new Error(`18d 无鉴权访问 /events 应返回 401，实际: ${unauthNoHeaderSse.status}`);
          }

          const ownActiveRes = await fetch(`${controlPlaneUrl}/api/me/active-sessions`, {
            headers: { Authorization: `Bearer ${unauthToken}` }
          });
          const ownActiveText = await ownActiveRes.text();
          assertNoLeak(ownActiveText, "own-active-sessions");

          if (unauthSessionId) {
            const ownSseTicketRes = await fetch(`${controlPlaneUrl}/api/auth/ws-ticket`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${unauthToken}`
              },
              body: JSON.stringify({ purpose: "sse", sessionId: unauthSessionId })
            });
            const ownSseTicketJson = await ownSseTicketRes.json();
            if (ownSseTicketJson?.ticket) {
              const ac = new AbortController();
              const ownSseRes = await fetch(
                `${controlPlaneUrl}/events/${encodeURIComponent(sSteerId)}?ticket=${encodeURIComponent(ownSseTicketJson.ticket)}&afterSeq=0`,
                { signal: ac.signal }
              );
              const reader = ownSseRes.body?.getReader();
              let leakedChunk = "";
              if (reader) {
                const dec = new TextDecoder();
                const timer = setTimeout(() => ac.abort(), 300);
                try {
                  while (true) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    leakedChunk += dec.decode(value, { stream: true });
                  }
                } catch {
                  // abort expected
                } finally {
                  clearTimeout(timer);
                  await reader.cancel().catch(() => {});
                }
              }
              if (ownSseRes.status !== 403 && ownSseRes.status !== 401) {
                throw new Error(`18d 他人会话 SSE 票据访问目标会话应被拒绝，实际: ${ownSseRes.status}`);
              }
              assertNoLeak(leakedChunk, "own-ticket-cross-session-sse");
            }
          }
        } finally {
          if (unauthSessionId) {
            await rpc18Raw("session.delete", { sessionId: unauthSessionId }, "18d-del-own", {}, unauthToken).catch(() => {});
          }
        }

        return {
          abortDeviceAShot,
          steerSyncedShot,
          approvalDeviceBShot,
          telemetry: steerTelemetry,
          abortTelemetry,
          approvalTelemetry,
          unauthBlocked: true,
          sessionIds: { sAbortId, sSteerId, sApprovalId, sClarifyId }
        };
      } finally {
        await contextB.close().catch(() => {});
        for (const sid of createdSessionIds) {
          await rpc18Raw("session.delete", { sessionId: sid }, `18-del-${sid}`).catch(() => {});
        }
        if (switchedModel && origSettings?.activeModelId) {
          await rpc18Raw("settings.update", { activeModelId: origSettings.activeModelId }, "18-restore-model").catch(() => {});
        }
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    // 20. Issue #210：关闭默认远程接管后，第二设备接手运行中会话的拒绝路径与原设备保持控制权门禁
    await runScenario(scenarios, "20-remote-takeover-denied-when-disabled", async () => {
      const rpc20Raw = async (method, params, id, extraHeaders = {}) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`,
            ...extraHeaders
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const text = await res.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        return { status: res.status, text, json };
      };

      const rpc20 = async (method, params, id, extraHeaders = {}) => {
        const res = await rpc20Raw(method, params, id, extraHeaders);
        if (!res.json || res.json.error) {
          throw new Error(`RPC ${method} 失败 (HTTP ${res.status}): ${res.text}`);
        }
        return res.json.result;
      };

      const expandSidebarIfNeeded = async (targetPage) => {
        await targetPage
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        const sidebar = targetPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          await targetPage.locator('button[aria-label="展开左侧导航栏"]').click();
          await sidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        return sidebar;
      };

      const pollSessionUntil = async (predicate, label, timeoutMs = 12_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const list = await rpc20("session.list", {}, `20-poll-${Date.now()}`);
          const hit = Array.isArray(list) ? list.find(predicate) : null;
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 60));
        }
        throw new Error(`20 轮询会话超时: ${label}`);
      };

      const origSettings = await rpc20("settings.get", {}, "20-orig-settings");
      const origWorktreePrefs = origSettings?.worktreePreferences ?? {
        worktreeBranchPrefix: "th/",
        defaultUseWorktree: false,
        defaultAllowRemoteControl: true
      };
      const mockModel = (origSettings?.models ?? []).find(
        (m) => m.enabled && (m.provider === "mock" || String(m.model).includes("mock"))
      );
      let switchedModel = false;
      let sDeniedId = "";
      const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await contextB.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
      const pageB = await contextB.newPage();
      attachListeners(pageB, "web-device-b-20");

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await expandSidebarIfNeeded(page);

        if (mockModel && origSettings?.activeModelId !== mockModel.id) {
          await rpc20("settings.update", { activeModelId: mockModel.id }, "20-set-mock-model");
          switchedModel = true;
          await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
          await expandSidebarIfNeeded(page);
        }

        // 1. 设备 B 独立上下文完成同账号 SSO 登录
        await pageB.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await pageB.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popupB] = await Promise.all([
          contextB.waitForEvent("page", { timeout: 15_000 }),
          pageB.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popupB.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popupB.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popupB.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popupB.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popupB.locator('button[type="submit"]').click();
        await expandSidebarIfNeeded(pageB);

        // 2. 通过设置面板关闭「新建会话默认允许远程接管」并保存，校验持久化生效
        await page.locator('button[title="设置"]').click();
        const settingsDialog = page.locator('div[role="dialog"][aria-label="设置"]');
        await settingsDialog.waitFor({ state: "visible", timeout: 8_000 });
        await settingsDialog.getByTestId("settings-nav-worktree").click();
        const worktreeSection = settingsDialog.getByTestId("settings-worktree-preferences-section");
        await worktreeSection.waitFor({ state: "visible", timeout: 5_000 });

        const remoteControlSwitch = worktreeSection.getByTestId("default-remote-control-toggle");
        if ((await remoteControlSwitch.getAttribute("aria-checked")) !== "true") {
          throw new Error("20 默认远程接管开关初始态应为开启 (aria-checked=true)");
        }
        await remoteControlSwitch.click();
        if ((await remoteControlSwitch.getAttribute("aria-checked")) !== "false") {
          throw new Error("20 点击默认远程接管开关后未切换为关闭");
        }
        const savePrefsBtn = worktreeSection.getByTestId("save-worktree-preferences-btn");
        await savePrefsBtn.click();
        const feedbackEl = worktreeSection.getByTestId("worktree-preferences-feedback");
        await feedbackEl.waitFor({ state: "visible", timeout: 8_000 });
        const feedbackText = (await feedbackEl.textContent()) ?? "";
        if (!feedbackText.includes("默认关闭远程接管")) {
          throw new Error(`20 设置保存反馈未反映默认关闭远程接管: ${feedbackText}`);
        }
        await page.waitForFunction(
          () => Boolean(document.querySelector('[data-testid="save-worktree-preferences-btn"]')?.hasAttribute("disabled")),
          undefined,
          { timeout: 5_000 }
        );

        const settingsTelemetry = await collectDomTelemetry(page);
        if (settingsTelemetry.horizontalOverflowPx > 0 || settingsTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`20 设置界面遥测异常: ${JSON.stringify(settingsTelemetry)}`);
        }
        const settingsShot = await snap(page, "20a-remote-takeover-disabled-settings.png");
        await closeAnyModal(page);
        await settingsDialog.waitFor({ state: "hidden", timeout: 5_000 });

        const persistedSettings = await rpc20("settings.get", {}, "20-check-settings-persisted");
        if (persistedSettings?.worktreePreferences?.defaultAllowRemoteControl !== false) {
          throw new Error(
            `20 设置保存后 settings.get 返回 defaultAllowRemoteControl=${String(
              persistedSettings?.worktreePreferences?.defaultAllowRemoteControl
            )}`
          );
        }

        // 3. 设备 A 新建云端会话并发起慢速运行任务，验证继承 allowRemoteControl=false
        const knownBefore20 = new Set((await rpc20("session.list", {}, "20-before-list")).map((s) => s.id));
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await sendPrompt(page, "[slow-tool:5000] 关闭远程接管拒绝门禁验证");

        const sDenied = await pollSessionUntil(
          (s) => !knownBefore20.has(s.id) && s.status === "running",
          "sDenied running"
        );
        sDeniedId = sDenied.id;
        const origControllerA = sDenied.control?.controllerClientId ?? "";
        if (!origControllerA) {
          throw new Error("20 设备 A 新建运行中会话缺少 controllerClientId");
        }
        if (sDenied.control?.allowRemoteControl !== false || sDenied.control?.controlEpoch !== 1) {
          throw new Error(`20 新建会话未继承关闭远程接管策略: ${JSON.stringify(sDenied.control)}`);
        }

        const activeRes = await fetch(
          `${controlPlaneUrl}/api/me/active-sessions`,
          { headers: { Authorization: `Bearer ${e2eAuth.accessToken}` } }
        );
        const activeRows = await activeRes.json();
        const activeMatch = Array.isArray(activeRows) ? activeRows.find((r) => r?.session?.id === sDeniedId) : null;
        if (!activeMatch || activeMatch.session?.control?.allowRemoteControl !== false) {
          throw new Error(`20 /api/me/active-sessions 未暴露 allowRemoteControl=false: ${JSON.stringify(activeMatch)}`);
        }

        // 4. 在 5000ms 运行窗口内先通过后端 RPC 验证硬拒绝（Node fetch 避免污染浏览器 httpErrors）
        const expectedDeniedMsg = "该会话未开启远程接管，无法从其他窗口接手。";
        const devBHeaders = { "X-Harness-Client-Id": "e2e-210-device-b" };
        for (const [method, params, id] of [
          ["session.takeoverControl", { sessionId: sDeniedId, clientId: "e2e-210-device-b", deviceLabel: "设备 B" }, "20-deny-takeover"],
          ["session.steer", { sessionId: sDeniedId, content: "非法跨设备纠偏210" }, "20-deny-steer"],
          ["session.abort", { sessionId: sDeniedId }, "20-deny-abort"]
        ]) {
          const deniedRes = await rpc20Raw(method, params, id, devBHeaders);
          const errMsg = deniedRes.json?.error?.message ?? "";
          if (!errMsg.includes(expectedDeniedMsg)) {
            throw new Error(`20 第二设备调用 ${method} 未按预期被拒绝: ${deniedRes.text}`);
          }
        }

        const detailAfterRpcDeny = await rpc20("session.get", { sessionId: sDeniedId }, "20-after-rpc-deny");
        if (
          detailAfterRpcDeny?.session?.status !== "running" ||
          detailAfterRpcDeny?.session?.control?.controllerClientId !== origControllerA ||
          detailAfterRpcDeny?.session?.control?.controlEpoch !== 1 ||
          detailAfterRpcDeny?.session?.control?.allowRemoteControl !== false
        ) {
          throw new Error(`20 拒绝后会话控制权或状态异常: ${JSON.stringify(detailAfterRpcDeny?.session)}`);
        }

        const auditRes = await fetch(`${controlPlaneUrl}/api/admin/audit-logs?action=session.control.takeover&limit=50`, {
          headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
        });
        if (!auditRes.ok) {
          throw new Error(`20 查询审计日志失败: HTTP ${auditRes.status}`);
        }
        const auditData = await auditRes.json();
        const falseTakeoverAudit = (auditData?.items ?? []).find((item) => item?.targetId === sDeniedId);
        if (falseTakeoverAudit) {
          throw new Error(`20 被拒绝的接管不应产生成功审计日志: ${JSON.stringify(falseTakeoverAudit)}`);
        }

        // 5. 设备 B 前端界面发现运行中会话并打开，验证显示「未开放接管」且无任何接管/操控入口
        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const deniedItemB = pageB.getByTestId(`sidebar-running-item-${sDeniedId}`);
        await deniedItemB.waitFor({ state: "visible", timeout: 8_000 });
        const sidebarItemTextB = (await deniedItemB.textContent()) ?? "";
        if (!sidebarItemTextB.includes("未开放接管") || sidebarItemTextB.includes("可接管")) {
          throw new Error(`20 设备 B 侧边栏状态标签异常: ${sidebarItemTextB}`);
        }
        await deniedItemB.click();

        const observerBannerB = pageB.getByTestId("remote-control-observer-banner");
        await observerBannerB.waitFor({ state: "visible", timeout: 8_000 });
        const observerBannerTextB = (await observerBannerB.textContent()) ?? "";
        if (!observerBannerTextB.includes("未开放远程接管")) {
          throw new Error(`20 设备 B 横幅未展示「未开放远程接管」: ${observerBannerTextB}`);
        }
        if (
          (await pageB.getByTestId("remote-control-takeover-btn").count()) !== 0 ||
          (await pageB.getByTestId("remote-control-confirm-bar").count()) !== 0 ||
          (await pageB.locator('input[aria-label="向运行中的助手发送补充指令"]').count()) !== 0 ||
          (await pageB.locator('button:has-text("停止")').count()) !== 0
        ) {
          throw new Error("20 未开放远程接管时设备 B 不得展示接管按钮、确认条、纠偏输入框或停止按钮");
        }

        const composerB = pageB.getByTestId("composer-input");
        await composerB.fill("未开放接管不可发送");
        if (!(await pageB.locator('button[aria-label="发送消息"]').isDisabled())) {
          throw new Error("20 设备 B 在未开放远程接管只读态下发送按钮未禁用");
        }
        await composerB.fill("");

        const deniedDeviceBTelemetry = await collectDomTelemetry(pageB);
        if (deniedDeviceBTelemetry.horizontalOverflowPx > 0 || deniedDeviceBTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`20 设备 B 未开放接管界面遥测异常: ${JSON.stringify(deniedDeviceBTelemetry)}`);
        }
        const deniedDeviceBShot = await snap(pageB, "20b-remote-takeover-denied-device-b.png");

        // 6. 原设备 A 保持唯一控制权并发送纠偏，双端同步完成且不包含非法跨设备指令
        if ((await page.getByTestId("remote-control-taken-over-banner").count()) !== 0) {
          throw new Error("20 原设备 A 不应出现被接管横幅");
        }
        const steerInputA = page.locator('input[aria-label="向运行中的助手发送补充指令"]');
        await steerInputA.waitFor({ state: "visible", timeout: 5_000 });
        await steerInputA.fill("原设备保持控制权210");
        await page.locator('button[aria-label="发送补充指令"]').click();

        await page
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "原设备保持控制权210" })
          .waitFor({ state: "visible", timeout: 15_000 });
        await pageB
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "原设备保持控制权210" })
          .waitFor({ state: "visible", timeout: 15_000 });
        await page
          .locator('[data-testid="agent-activity-bar"][data-activity-state="complete"]')
          .last()
          .waitFor({ state: "attached", timeout: 10_000 });

        const finalTextA = (await page.locator('[data-message-role="assistant"]').last().textContent()) ?? "";
        const finalTextB = (await pageB.locator('[data-message-role="assistant"]').last().textContent()) ?? "";
        if (finalTextA.includes("非法跨设备纠偏210") || finalTextB.includes("非法跨设备纠偏210")) {
          throw new Error("20 非法跨设备纠偏文本竟出现在助手回复中");
        }

        const detailAfterFinish = await rpc20("session.get", { sessionId: sDeniedId }, "20-after-finish");
        if (
          detailAfterFinish?.session?.status !== "idle" ||
          detailAfterFinish?.session?.control?.controllerClientId !== origControllerA ||
          detailAfterFinish?.session?.control?.controlEpoch !== 1 ||
          detailAfterFinish?.session?.control?.allowRemoteControl !== false
        ) {
          throw new Error(`20 完成后会话控制权或状态异常: ${JSON.stringify(detailAfterFinish?.session)}`);
        }
        const finishedDeviceAShot = await snap(page, "20c-remote-takeover-denied-device-a-finished.png");

        // 7. 会话回到 idle 后，第二设备尝试 session.send 仍必须被拒绝且 epoch 不递增
        const idleDeniedSend = await rpc20Raw(
          "session.send",
          { sessionId: sDeniedId, content: "空窗期跨设备发送210" },
          "20-idle-deny-send",
          devBHeaders
        );
        if (!(idleDeniedSend.json?.error?.message ?? "").includes(expectedDeniedMsg)) {
          throw new Error(`20 会话 idle 后第二设备 send 未被拒绝: ${idleDeniedSend.text}`);
        }
        const detailAfterIdleDeny = await rpc20("session.get", { sessionId: sDeniedId }, "20-after-idle-deny");
        if (detailAfterIdleDeny?.session?.control?.controlEpoch !== 1) {
          throw new Error(`20 idle 拒绝后 controlEpoch 异常递增: ${JSON.stringify(detailAfterIdleDeny?.session?.control)}`);
        }

        return {
          settingsShot,
          deniedDeviceBShot,
          finishedDeviceAShot,
          telemetry: deniedDeviceBTelemetry,
          settingsTelemetry,
          deniedSessionId: sDeniedId
        };
      } finally {
        await contextB.close().catch(() => {});
        if (sDeniedId) {
          await rpc20Raw("session.delete", { sessionId: sDeniedId }, `20-del-${sDeniedId}`).catch(() => {});
        }
        await rpc20Raw(
          "settings.update",
          {
            worktreePreferences: {
              worktreeBranchPrefix: origWorktreePrefs.worktreeBranchPrefix ?? "th/",
              defaultUseWorktree: origWorktreePrefs.defaultUseWorktree ?? false,
              defaultAllowRemoteControl: origWorktreePrefs.defaultAllowRemoteControl ?? true
            },
            ...(switchedModel && origSettings?.activeModelId ? { activeModelId: origSettings.activeModelId } : {})
          },
          "20-restore-settings"
        ).catch(() => {});
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    // 21. Issue #211：关闭远程接管后，跨设备仍可完成 Human Takeover 的交还与取消（运行态仍禁抢权）
    await runScenario(scenarios, "21-human-takeover-when-remote-control-disabled", async () => {
      const rpc21Raw = async (method, params, id, extraHeaders = {}) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`,
            ...extraHeaders
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const text = await res.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        return { status: res.status, text, json };
      };

      const rpc21 = async (method, params, id, extraHeaders = {}) => {
        const res = await rpc21Raw(method, params, id, extraHeaders);
        if (!res.json || res.json.error) {
          throw new Error(`RPC ${method} 失败 (HTTP ${res.status}): ${res.text}`);
        }
        return res.json.result;
      };

      const expandSidebarIfNeeded = async (targetPage) => {
        await targetPage
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        const sidebar = targetPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          await targetPage.locator('button[aria-label="展开左侧导航栏"]').click();
          await sidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        return sidebar;
      };

      const pollSessionUntil = async (predicate, label, timeoutMs = 15_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const list = await rpc21("session.list", {}, `21-poll-${Date.now()}`);
          const hit = Array.isArray(list) ? list.find(predicate) : null;
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 60));
        }
        throw new Error(`21 轮询会话超时: ${label}`);
      };

      const pollDetailUntil = async (sessionId, predicate, label, timeoutMs = 15_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const detail = await rpc21("session.get", { sessionId }, `21-detail-${Date.now()}`);
          if (predicate(detail)) return detail;
          await new Promise((r) => setTimeout(r, 60));
        }
        throw new Error(`21 轮询会话详情超时: ${label}`);
      };

      const origSettings = await rpc21("settings.get", {}, "21-orig-settings");
      const origWorktreePrefs = origSettings?.worktreePreferences ?? {
        worktreeBranchPrefix: "th/",
        defaultUseWorktree: false,
        defaultAllowRemoteControl: true
      };
      const mockModel = (origSettings?.models ?? []).find(
        (m) => m.enabled && (m.provider === "mock" || String(m.model).includes("mock"))
      );
      let switchedModel = false;
      let takeoverSessionId = "";
      const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await contextB.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
      const pageB = await contextB.newPage();
      attachListeners(pageB, "web-device-b-21");

      const resumePayloadsB = [];
      pageB.on("request", (req) => {
        if (req.url().endsWith("/rpc") && req.postData()?.includes("session.resumeTakeover")) {
          try {
            resumePayloadsB.push(JSON.parse(req.postData() || "{}").params ?? null);
          } catch {
            // 忽略非 JSON 请求
          }
        }
      });

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await expandSidebarIfNeeded(page);

        await rpc21(
          "settings.update",
          {
            worktreePreferences: {
              worktreeBranchPrefix: origWorktreePrefs.worktreeBranchPrefix ?? "th/",
              defaultUseWorktree: origWorktreePrefs.defaultUseWorktree ?? false,
              defaultAllowRemoteControl: false
            },
            ...(mockModel && origSettings?.activeModelId !== mockModel.id
              ? { activeModelId: mockModel.id }
              : {})
          },
          "21-disable-remote-control"
        );
        if (mockModel && origSettings?.activeModelId !== mockModel.id) {
          switchedModel = true;
          await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
          await expandSidebarIfNeeded(page);
        }

        // 1. 设备 B 独立上下文完成同账号 SSO 登录
        await pageB.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await pageB.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popupB] = await Promise.all([
          contextB.waitForEvent("page", { timeout: 15_000 }),
          pageB.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popupB.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popupB.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popupB.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popupB.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popupB.locator('button[type="submit"]').click();
        await expandSidebarIfNeeded(pageB);

        // 2. 设备 A 新建云端会话（继承 allowRemoteControl=false）并触发 Human Takeover
        const knownBefore21 = new Set((await rpc21("session.list", {}, "21-before-list")).map((s) => s.id));
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await sendPrompt(page, "[takeover] 关闭远程接管下的跨设备人工接管交还");
        await page
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });

        const sTakeover = await pollSessionUntil(
          (s) => !knownBefore21.has(s.id) && s.status === "awaiting_takeover",
          "awaiting_takeover with allowRemoteControl=false"
        );
        takeoverSessionId = sTakeover.id;
        const origControllerA = sTakeover.control?.controllerClientId ?? "";
        if (!origControllerA || sTakeover.control?.allowRemoteControl !== false || sTakeover.control?.controlEpoch !== 1) {
          throw new Error(`21 会话控制策略未正确继承 allowRemoteControl=false: ${JSON.stringify(sTakeover.control)}`);
        }

        // 3. 设备 B 打开该会话，校验仅展示「待接管」且无观察者抢权横幅；只关闭接管面板不得提交 resumeTakeover
        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const takeoverRowB = pageB.getByTestId(`sidebar-running-item-${takeoverSessionId}`);
        await takeoverRowB.waitFor({ state: "visible", timeout: 10_000 });
        const rowTextB = (await takeoverRowB.textContent()) ?? "";
        if (!rowTextB.includes("待接管") || rowTextB.includes("未开放接管")) {
          throw new Error(`21 设备 B 侧边栏 awaiting_takeover 标签异常: ${rowTextB}`);
        }
        await takeoverRowB.click();
        await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 10_000 });
        if ((await pageB.getByTestId("remote-control-observer-banner").count()) !== 0) {
          throw new Error("21 awaiting_takeover 下不应出现 remote-control-observer-banner 阻断接管操作");
        }

        await pageB.locator('[data-testid="takeover-close-pane-btn"]').click();
        await pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 5_000 });
        if (resumePayloadsB.length !== 0) {
          throw new Error(`21 仅收起接管面板不应发送 session.resumeTakeover: ${JSON.stringify(resumePayloadsB)}`);
        }
        const detailAfterClosePane = await rpc21("session.get", { sessionId: takeoverSessionId }, "21-after-close-pane");
        if (detailAfterClosePane?.session?.status !== "awaiting_takeover") {
          throw new Error(`21 仅收起面板后后端状态应维持 awaiting_takeover: ${JSON.stringify(detailAfterClosePane?.session)}`);
        }
        if (!(await page.locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]').isVisible())) {
          throw new Error("21 设备 B 收起面板后设备 A 接管界面应仍保持挂起");
        }

        await pageB.locator('[data-testid="composer-reopen-takeover-btn"]').click();
        await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 5_000 });

        const completeBtnB = pageB.locator('[data-testid="takeover-complete-btn"]');
        const cancelBtnB = pageB.locator('[data-testid="takeover-cancel-btn"]');
        await completeBtnB.waitFor({ state: "visible", timeout: 5_000 });
        if ((await completeBtnB.isDisabled()) || (await cancelBtnB.isDisabled())) {
          throw new Error("21 关闭远程接管时设备 B 的交还与取消按钮均不应禁用");
        }
        const completeTextB = (await completeBtnB.textContent()) ?? "";
        const cancelTextB = (await cancelBtnB.textContent()) ?? "";
        if (!completeTextB.includes("我已完成，交还 Agent") || !cancelTextB.includes("取消接管")) {
          throw new Error(`21 接管按钮文案不符合 #166: complete=${completeTextB}, cancel=${cancelTextB}`);
        }

        const deviceBTelemetry = await collectDomTelemetry(pageB);
        if (deviceBTelemetry.horizontalOverflowPx > 0 || deviceBTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 设备 B 接管画面遥测异常: ${JSON.stringify(deviceBTelemetry)}`);
        }
        const deviceBShot = await snap(pageB, "21a-human-takeover-remote-closed-device-b.png");

        // Node fetch 确认 awaiting_takeover 下 session.takeoverControl 仍被拒绝
        const expectedDeniedMsg = "该会话未开启远程接管，无法从其他窗口接手。";
        const devBHeaders = { "X-Harness-Client-Id": "e2e-211-device-b" };
        const deniedControlTakeover = await rpc21Raw(
          "session.takeoverControl",
          { sessionId: takeoverSessionId, clientId: "e2e-211-device-b", deviceLabel: "设备 B" },
          "21-deny-takeover-control",
          devBHeaders
        );
        if (!(deniedControlTakeover.json?.error?.message ?? "").includes(expectedDeniedMsg)) {
          throw new Error(`21 关闭远程接管时 session.takeoverControl 未被拒绝: ${deniedControlTakeover.text}`);
        }

        // 4. 设备 B 点击「我已完成，交还 Agent」-> 两端同步收起且原设备 A 保持控制权
        await completeBtnB.click();
        await pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 });
        await page.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 });
        await page
          .locator('[data-testid="composer-interrupt-guard"]')
          .waitFor({ state: "detached", timeout: 10_000 });

        if (resumePayloadsB.length !== 1 || resumePayloadsB[0]?.resolution !== "resumed") {
          throw new Error(`21 设备 B 交还载荷异常: ${JSON.stringify(resumePayloadsB)}`);
        }

        const detailAfterResumed = await pollDetailUntil(
          takeoverSessionId,
          (d) => d?.session?.status === "idle",
          "idle after resumed"
        );
        if (
          detailAfterResumed.session.control?.controllerClientId !== origControllerA ||
          detailAfterResumed.session.control?.controlEpoch !== 1 ||
          detailAfterResumed.session.control?.allowRemoteControl !== false ||
          !detailAfterResumed.events?.some(
            (e) => e.event?.type === "takeover.resolved" && e.event?.resolution === "resumed"
          )
        ) {
          throw new Error(`21 交还后控制权或 takeover.resolved 事件异常: ${JSON.stringify(detailAfterResumed.session)}`);
        }
        if ((await page.getByTestId("remote-control-taken-over-banner").count()) !== 0) {
          throw new Error("21 交还后原设备 A 不应误进入被接管态");
        }

        const deviceASyncedTelemetry = await collectDomTelemetry(page);
        if (deviceASyncedTelemetry.horizontalOverflowPx > 0 || deviceASyncedTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 设备 A 交还同步后遥测异常: ${JSON.stringify(deviceASyncedTelemetry)}`);
        }
        const deviceASyncedShot = await snap(page, "21b-human-takeover-remote-closed-device-a-synced.png");

        // 5. 原设备 A 再次触发登录接管 -> 设备 B 点击「取消接管」(aborted)，两端同步收起并恢复空闲
        await sendPrompt(page, "[takeover:login] 关闭远程接管下的跨设备人工接管取消");
        await page
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });

        await cancelBtnB.click();
        await pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 });
        await page.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 });

        if (resumePayloadsB.length !== 2 || resumePayloadsB[1]?.resolution !== "aborted") {
          throw new Error(`21 设备 B 取消接管载荷异常: ${JSON.stringify(resumePayloadsB)}`);
        }

        const detailAfterAborted = await pollDetailUntil(
          takeoverSessionId,
          (d) =>
            d?.session?.status === "idle" &&
            d.events?.some(
              (e) =>
                e.event?.type === "takeover.resolved" && e.event?.resolution === "aborted"
            ),
          "idle with takeover.resolved(aborted)"
        );
        const abortToolCompleted = [...(detailAfterAborted.events ?? [])]
          .reverse()
          .find((e) => e.event?.type === "tool.completed" && e.event?.toolName === "browser_request_takeover");
        if (!String(abortToolCompleted?.event?.result ?? "").includes("takeover_aborted")) {
          throw new Error(`21 取消接管未记录 takeover_aborted 结果: ${JSON.stringify(abortToolCompleted)}`);
        }
        if (
          detailAfterAborted.session.control?.controllerClientId !== origControllerA ||
          detailAfterAborted.session.control?.controlEpoch !== 1 ||
          detailAfterAborted.session.control?.allowRemoteControl !== false
        ) {
          throw new Error(`21 取消接管后原控制权受损: ${JSON.stringify(detailAfterAborted.session.control)}`);
        }

        // 6. 确认关闭远程接管时运行中会话仍严格禁止第二设备远程抢权
        await sendPrompt(page, "[slow-tool:2500] 确认关闭远程接管下运行中仍禁抢权");
        await pollSessionUntil(
          (s) => s.id === takeoverSessionId && s.status === "running",
          "running session still blocks remote takeover"
        );
        for (const [method, params, id] of [
          ["session.takeoverControl", { sessionId: takeoverSessionId, clientId: "e2e-211-device-b", deviceLabel: "设备 B" }, "21-run-deny-takeover"],
          ["session.steer", { sessionId: takeoverSessionId, content: "运行中非法纠偏211" }, "21-run-deny-steer"],
          ["session.abort", { sessionId: takeoverSessionId }, "21-run-deny-abort"]
        ]) {
          const deniedRes = await rpc21Raw(method, params, id, devBHeaders);
          if (!(deniedRes.json?.error?.message ?? "").includes(expectedDeniedMsg)) {
            throw new Error(`21 运行中第二设备调用 ${method} 未按预期被拒绝: ${deniedRes.text}`);
          }
        }
        await pollDetailUntil(takeoverSessionId, (d) => d?.session?.status === "idle", "idle after slow-tool");
        const abortedSyncedShot = await snap(page, "21c-human-takeover-remote-closed-aborted-synced.png");

        return {
          deviceBShot,
          deviceASyncedShot,
          abortedSyncedShot,
          deviceBTelemetry,
          deviceASyncedTelemetry,
          takeoverSessionId,
          resumePayloadsB
        };
      } finally {
        await contextB.close().catch(() => {});
        if (takeoverSessionId) {
          await rpc21Raw("session.delete", { sessionId: takeoverSessionId }, `21-del-${takeoverSessionId}`).catch(() => {});
        }
        await rpc21Raw(
          "settings.update",
          {
            worktreePreferences: {
              worktreeBranchPrefix: origWorktreePrefs.worktreeBranchPrefix ?? "th/",
              defaultUseWorktree: origWorktreePrefs.defaultUseWorktree ?? false,
              defaultAllowRemoteControl: origWorktreePrefs.defaultAllowRemoteControl ?? true
            },
            ...(switchedModel && origSettings?.activeModelId ? { activeModelId: origSettings.activeModelId } : {})
          },
          "21-restore-settings"
        ).catch(() => {});
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    // 23a. Issue #223：云端工作区列表与点开对话过渡骨架加载态（含浅/深双主题与失败重试）
    await runScenario(scenarios, "23a-cloud-session-loading-skeletons", async () => {
      const rpc23 = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`23a RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const ensureSidebar = async () => {
        await page
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        const sidebar = page.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          await page.locator('button[aria-label="展开左侧导航栏"]').click();
          await sidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        return sidebar;
      };

      const createdIds = [];
      let delayMode = "none"; // "none" | "slow" | "error_get"
      let releaseSlowListGate = null;
      let slowListGatePromise = null;

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        const origSettings = await rpc23("settings.get", {}, "23a-orig-settings");
        const mockModel = (origSettings?.models ?? []).find(
          (m) => m.enabled && (m.provider === "mock" || String(m.model).includes("mock"))
        );
        if (mockModel && origSettings?.activeModelId !== mockModel.id) {
          await rpc23("settings.update", { activeModelId: mockModel.id }, "23a-set-mock");
        }

        // 确保工作区至少有 2 条带消息的历史会话
        const s1 = await rpc23("session.create", { title: "云端骨架验证会话 A" }, "23a-c1");
        const s2 = await rpc23("session.create", { title: "云端骨架验证会话 B" }, "23a-c2");
        createdIds.push(s1.id, s2.id);
        await rpc23("session.send", { sessionId: s1.id, content: "云端会话 A 首条消息" }, "23a-s1");
        await rpc23("session.send", { sessionId: s2.id, content: "云端会话 B 目标消息" }, "23a-s2");
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const d1 = await rpc23("session.get", { sessionId: s1.id }, `23a-p1-${Date.now()}`);
          const d2 = await rpc23("session.get", { sessionId: s2.id }, `23a-p2-${Date.now()}`);
          if (d1?.session?.status === "idle" && d2?.session?.status === "idle") break;
          await new Promise((r) => setTimeout(r, 80));
        }

        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        const sidebar = await ensureSidebar();
        const rowA = sidebar.locator(`[data-session-id="${s1.id}"] button`).first();
        const rowB = sidebar.locator(`[data-session-id="${s2.id}"] button`).first();
        await rowA.waitFor({ state: "visible", timeout: 8_000 });
        await rowB.waitFor({ state: "visible", timeout: 8_000 });
        await rowA.click();
        await page
          .locator('[data-message-role="assistant"]')
          .filter({ hasText: "云端会话 A 首条消息" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });

        await page.route("**/rpc", async (route) => {
          const req = route.request();
          let parsed = null;
          try {
            parsed = req.postDataJSON();
          } catch {
            parsed = null;
          }
          if (delayMode === "slow" && parsed && parsed.method === "session.list") {
            if (slowListGatePromise) {
              await slowListGatePromise;
            } else {
              await new Promise((r) => setTimeout(r, 1200));
            }
            await route.continue().catch(() => {});
            return;
          }
          if (delayMode === "slow" && parsed && parsed.method === "session.get") {
            await new Promise((r) => setTimeout(r, 1200));
            await route.continue().catch(() => {});
            return;
          }
          if (delayMode === "error_get" && parsed && parsed.method === "session.get") {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: parsed.id,
                error: { code: -32000, message: "模拟云端会话详情加载超时 (504)" }
              })
            });
            return;
          }
          await route.continue();
        });

        // 1. 列表慢查询（浅色主题）：重载重新触发冷列表拉取，校验列表骨架且不出现「暂无对话记录」
        slowListGatePromise = new Promise((resolve) => {
          releaseSlowListGate = resolve;
        });
        delayMode = "slow";
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await sidebar.waitFor({ state: "visible", timeout: 10_000 });
        const listSkeleton = sidebar.getByTestId("sidebar-sessions-skeleton");
        await listSkeleton.waitFor({ state: "visible", timeout: 8_000 });
        if ((await listSkeleton.getAttribute("aria-busy")) !== "true") {
          throw new Error("23a 列表骨架缺少 aria-busy=true");
        }
        if (((await sidebar.textContent()) ?? "").includes("暂无对话记录")) {
          throw new Error("23a 列表加载期间不应显示「暂无对话记录」");
        }
        const cloudListSkeletonShot = await snap(page, "23a-cloud-list-skeleton-light.png");

        if (releaseSlowListGate) {
          releaseSlowListGate();
          releaseSlowListGate = null;
          slowListGatePromise = null;
        }
        // 等待列表与首会话恢复
        await rowA.waitFor({ state: "visible", timeout: 10_000 });
        delayMode = "none";
        await rowA.click();
        await page
          .locator('[data-message-role="assistant"]')
          .filter({ hasText: "云端会话 A 首条消息" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });

        // 2. 深色主题下点开另一条会话：立即高亮、不闪空欢迎页与旧消息、展示对话骨架并在返回后落入真实消息
        await page.locator('button[title="切换到深色主题"]').click();
        await page.waitForTimeout(150);
        delayMode = "slow";
        await rowB.click();

        const rowBContainerClass = (await sidebar.locator(`[data-session-id="${s2.id}"]`).getAttribute("class")) ?? "";
        if (!rowBContainerClass.includes("bg-active")) {
          throw new Error(`23a 点击会话 B 后未立即呈现选中态: class=${rowBContainerClass}`);
        }
        if ((await page.getByTestId("empty-session-welcome-wrapper").count()) !== 0) {
          throw new Error("23a 点开会话等待期间不应闪出空会话欢迎页");
        }
        const chatSkeleton = page.getByTestId("chat-thread-skeleton");
        await chatSkeleton.waitFor({ state: "visible", timeout: 5_000 });
        if ((await chatSkeleton.getAttribute("aria-busy")) !== "true") {
          throw new Error("23a 对话骨架缺少 aria-busy=true");
        }
        const cloudChatSkeletonTelemetry = await collectDomTelemetry(page);
        if (cloudChatSkeletonTelemetry.horizontalOverflowPx > 0) {
          throw new Error(`23a 深色对话骨架布局溢出: ${JSON.stringify(cloudChatSkeletonTelemetry)}`);
        }
        const cloudChatSkeletonDarkShot = await snap(page, "23b-cloud-chat-skeleton-dark.png");

        await chatSkeleton.waitFor({ state: "hidden", timeout: 10_000 });
        await page
          .locator('[data-message-role="assistant"]')
          .filter({ hasText: "云端会话 B 目标消息" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });

        // 3. session.get 失败展示克制中文错误卡片并支持重试恢复（不含「同步失败」）
        delayMode = "error_get";
        await rowA.click();
        const errCard = page.getByTestId("chat-session-load-error");
        await errCard.waitFor({ state: "visible", timeout: 8_000 });
        const errCardText = (await errCard.textContent()) ?? "";
        if (errCardText.includes("同步失败")) {
          throw new Error(`23a 会话加载失败卡片不得含「同步失败」: ${errCardText}`);
        }
        delayMode = "none";
        await page.getByTestId("chat-session-load-retry-btn").click();
        await errCard.waitFor({ state: "hidden", timeout: 8_000 });
        await page
          .locator('[data-message-role="assistant"]')
          .filter({ hasText: "云端会话 A 首条消息" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });

        return {
          cloudListSkeletonShot,
          cloudChatSkeletonDarkShot,
          cloudChatSkeletonTelemetry
        };
      } finally {
        delayMode = "none";
        if (releaseSlowListGate) {
          releaseSlowListGate();
          releaseSlowListGate = null;
          slowListGatePromise = null;
        }
        await page.unroute("**/rpc").catch(() => {});
        const lightSwitch = page.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click().catch(() => {});
        }
        for (const sid of createdIds) {
          await rpc23("session.delete", { sessionId: sid }, `23a-del-${sid}`).catch(() => {});
        }
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    // 22. Issue #212：被接管后原设备收回控制权的反向互斥与实时同步门禁
    await runScenario(scenarios, "22-remote-control-reclaim-mutex", async () => {
      const rpc22Raw = async (method, params, id, extraHeaders = {}) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`,
            ...extraHeaders
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const text = await res.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        return { status: res.status, text, json };
      };

      const rpc22 = async (method, params, id, extraHeaders = {}) => {
        const res = await rpc22Raw(method, params, id, extraHeaders);
        if (!res.json || res.json.error) {
          throw new Error(`RPC ${method} 失败 (HTTP ${res.status}): ${res.text}`);
        }
        return res.json.result;
      };

      const expandSidebarIfNeeded = async (targetPage) => {
        await targetPage
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        const sidebar = targetPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          await targetPage.locator('button[aria-label="展开左侧导航栏"]').click();
          await sidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        return sidebar;
      };

      const expandInspectorIfNeeded = async (targetPage) => {
        const inspector = targetPage.locator('aside[aria-label="右侧检查器"]');
        if (!(await inspector.isVisible().catch(() => false))) {
          await targetPage.locator('button[title="展开右侧检查器"]').click();
          await inspector.waitFor({ state: "visible", timeout: 5_000 });
        }
        return inspector;
      };

      const pollSessionUntil = async (predicate, label, timeoutMs = 12_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const list = await rpc22("session.list", {}, `22-poll-${Date.now()}`);
          const hit = Array.isArray(list) ? list.find(predicate) : null;
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 60));
        }
        throw new Error(`22 轮询会话超时: ${label}`);
      };

      const pollDetailUntil = async (sid, predicate, label, timeoutMs = 16_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const detail = await rpc22("session.get", { sessionId: sid }, `22-detail-${Date.now()}`);
          if (predicate(detail)) return detail;
          await new Promise((r) => setTimeout(r, 80));
        }
        throw new Error(`22 轮询会话详情超时: ${label}`);
      };

      const origSettings = await rpc22("settings.get", {}, "22-orig-settings");
      const origWorktreePrefs = origSettings?.worktreePreferences ?? {
        worktreeBranchPrefix: "th/",
        defaultUseWorktree: false,
        defaultAllowRemoteControl: true
      };
      const mockModel = (origSettings?.models ?? []).find(
        (m) => m.enabled && (m.provider === "mock" || String(m.model).includes("mock"))
      );
      let switchedModel = false;
      let switchedAllowRemote = false;
      let reclaimSessionId = "";

      const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await contextB.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
      const pageB = await contextB.newPage();
      attachListeners(pageB, "web-device-b-22");

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        if (origWorktreePrefs.defaultAllowRemoteControl === false || (mockModel && origSettings?.activeModelId !== mockModel.id)) {
          await rpc22(
            "settings.update",
            {
              worktreePreferences: {
                worktreeBranchPrefix: origWorktreePrefs.worktreeBranchPrefix ?? "th/",
                defaultUseWorktree: origWorktreePrefs.defaultUseWorktree ?? false,
                defaultAllowRemoteControl: true
              },
              ...(mockModel && origSettings?.activeModelId !== mockModel.id ? { activeModelId: mockModel.id } : {})
            },
            "22-enable-mock-and-remote"
          );
          if (origWorktreePrefs.defaultAllowRemoteControl === false) switchedAllowRemote = true;
          if (mockModel && origSettings?.activeModelId !== mockModel.id) switchedModel = true;
          await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        }
        await expandSidebarIfNeeded(page);

        // 1. 设备 B 完成同账号 SSO 登录
        await pageB.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await pageB.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popupB] = await Promise.all([
          contextB.waitForEvent("page", { timeout: 15_000 }),
          pageB.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popupB.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popupB.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popupB.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popupB.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popupB.locator('button[type="submit"]').click();
        await expandSidebarIfNeeded(pageB);

        // 2. 设备 A 新建云端会话并发起慢速运行中任务（epoch 1）
        const knownBefore22 = new Set((await rpc22("session.list", {}, "22-before-list")).map((s) => s.id));
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await sendPrompt(page, "[slow-tool:10000] 原设备收回控制权互斥与实时同步验证");

        const s22 = await pollSessionUntil(
          (s) => !knownBefore22.has(s.id) && s.status === "running",
          "s22 running"
        );
        reclaimSessionId = s22.id;
        const origControllerA = s22.control?.controllerClientId ?? "";
        if (!origControllerA || s22.control?.controlEpoch !== 1) {
          throw new Error(`22 设备 A 初始控制权异常: ${JSON.stringify(s22.control)}`);
        }

        // 3. 设备 B 聚焦发现运行中会话并接管（epoch 2），设备 A 实时进入被接管只读态
        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const runningItemB = pageB.getByTestId(`sidebar-running-item-${reclaimSessionId}`);
        await runningItemB.waitFor({ state: "visible", timeout: 8_000 });
        await runningItemB.click();

        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByTestId("remote-control-takeover-btn").click();
        await pageB.getByTestId("remote-control-confirm-bar").waitFor({ state: "visible", timeout: 5_000 });
        await pageB.getByTestId("remote-control-confirm-btn").click();

        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "hidden", timeout: 8_000 });
        await pageB.locator('input[aria-label="向运行中的助手发送补充指令"]').waitFor({ state: "visible", timeout: 8_000 });
        await page.getByTestId("remote-control-taken-over-banner").waitFor({ state: "visible", timeout: 8_000 });
        await page.getByTestId("remote-control-reclaim-btn").waitFor({ state: "visible", timeout: 5_000 });
        await expandInspectorIfNeeded(page);
        const holderATakenOver = (await page.getByTestId("environment-control-holder").textContent())?.trim() ?? "";
        if (holderATakenOver !== "已在其他设备被接管") {
          throw new Error(`22 设备 A 被接管检查器文本异常: ${holderATakenOver}`);
        }
        const detailEpoch2 = await pollDetailUntil(
          reclaimSessionId,
          (d) => d?.session?.control?.controlEpoch === 2,
          "controlEpoch=2 after B takeover"
        );
        const controllerB = detailEpoch2.session.control?.controllerClientId ?? "";
        if (!controllerB || controllerB === origControllerA) {
          throw new Error(`22 设备 B 接管后 controllerClientId 异常: ${JSON.stringify(detailEpoch2.session.control)}`);
        }
        const deviceATakenOverShot = await snap(page, "22a-reclaim-device-a-taken-over.png");

        // 4. 设备 A 点击收回 -> 先取消维持 epoch 2 -> 再确认收回（epoch 3）
        await page.getByTestId("remote-control-reclaim-btn").click();
        await page.getByTestId("remote-control-confirm-bar").waitFor({ state: "visible", timeout: 5_000 });
        await page.getByTestId("remote-control-cancel-btn").click();
        await page.getByTestId("remote-control-confirm-bar").waitFor({ state: "hidden", timeout: 5_000 });
        const detailStillEpoch2 = await rpc22("session.get", { sessionId: reclaimSessionId }, "22-check-cancel-epoch");
        if (detailStillEpoch2?.session?.control?.controlEpoch !== 2) {
          throw new Error(`22 取消收回不应改变 controlEpoch: ${JSON.stringify(detailStillEpoch2?.session?.control)}`);
        }

        await page.getByTestId("remote-control-reclaim-btn").click();
        await page.getByTestId("remote-control-confirm-bar").waitFor({ state: "visible", timeout: 5_000 });
        await page.getByTestId("remote-control-confirm-btn").click();

        // 5. 校验双向实时同步：设备 A 恢复唯一控制权，设备 B 实时退回「已在其他设备被接管」只读跟随
        await page.getByTestId("remote-control-taken-over-banner").waitFor({ state: "hidden", timeout: 8_000 });
        await page.locator('input[aria-label="向运行中的助手发送补充指令"]').waitFor({ state: "visible", timeout: 8_000 });
        await page.locator('button:has-text("停止")').waitFor({ state: "visible", timeout: 5_000 });
        if ((await page.locator('[data-testid="environment-control-holder"]').count()) > 0) {
          throw new Error("22 设备 A 收回控制权后，检查器控制权异常徽章应隐藏");
        }

        await pageB.getByTestId("remote-control-taken-over-banner").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByTestId("remote-control-reclaim-btn").waitFor({ state: "visible", timeout: 5_000 });
        await expandInspectorIfNeeded(pageB);
        const holderBDisplaced = (await pageB.getByTestId("environment-control-holder").textContent())?.trim() ?? "";
        if (holderBDisplaced !== "已在其他设备被接管") {
          throw new Error(`22 设备 B 失权检查器文本异常: ${holderBDisplaced}`);
        }
        if (
          (await pageB.locator('input[aria-label="向运行中的助手发送补充指令"]').count()) !== 0 ||
          (await pageB.locator('button:has-text("停止")').count()) !== 0
        ) {
          throw new Error("22 设备 B 被收回后不得保留纠偏输入框或停止按钮");
        }
        const composerB = pageB.getByTestId("composer-input");
        await composerB.fill("被收回后禁止发送");
        if (!(await pageB.locator('button[aria-label="发送消息"]').isDisabled())) {
          throw new Error("22 设备 B 被收回后发送按钮未禁用");
        }
        await composerB.fill("");

        const deviceBDisplacedTelemetry = await collectDomTelemetry(pageB);
        if (deviceBDisplacedTelemetry.horizontalOverflowPx > 0 || deviceBDisplacedTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`22 设备 B 失权界面遥测异常: ${JSON.stringify(deviceBDisplacedTelemetry)}`);
        }
        const deviceBDisplacedShot = await snap(pageB, "22b-reclaim-device-b-displaced.png");

        // 6. 校验 epoch=3、控制者回到 origControllerA，且审计日志留存 epoch 2 & epoch 3 两次接管记录
        const detailEpoch3 = await pollDetailUntil(
          reclaimSessionId,
          (d) =>
            d?.session?.control?.controllerClientId === origControllerA &&
            d?.session?.control?.controlEpoch === 3,
          "controlEpoch=3 under origControllerA"
        );
        if (detailEpoch3?.session?.status !== "running") {
          throw new Error(`22 收回后会话应仍在运行: ${JSON.stringify(detailEpoch3?.session)}`);
        }

        const auditRes = await fetch(`${controlPlaneUrl}/api/admin/audit-logs?action=session.control.takeover&limit=50`, {
          headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
        });
        if (!auditRes.ok) {
          throw new Error(`22 查询审计日志失败: HTTP ${auditRes.status}`);
        }
        const auditData = await auditRes.json();
        const sessionTakeoverAudits = (auditData?.items ?? []).filter((item) => item?.targetId === reclaimSessionId);
        const epochsRecorded = new Set(
          sessionTakeoverAudits.map((item) => (item?.detailJson ?? item?.detail)?.controlEpoch)
        );
        if (!epochsRecorded.has(2) || !epochsRecorded.has(3)) {
          throw new Error(`22 审计日志缺少 epoch 2/3 记录: ${JSON.stringify(sessionTakeoverAudits)}`);
        }

        // 7. 互斥门禁（Node fetch 避免污染浏览器 httpErrors）：失权设备 B 调用 steer/abort/send 均被拒且 epoch 保持 3
        const devBHeaders = { "X-Harness-Client-Id": controllerB };
        const expectedMutexMsg = "当前会话正由其他设备控制，请先接管此会话后再操作。";
        for (const [method, params, id] of [
          ["session.steer", { sessionId: reclaimSessionId, content: "非法失权纠偏212" }, "22-b-deny-steer"],
          ["session.abort", { sessionId: reclaimSessionId }, "22-b-deny-abort"]
        ]) {
          const denied = await rpc22Raw(method, params, id, devBHeaders);
          if (!(denied.json?.error?.message ?? "").includes(expectedMutexMsg)) {
            throw new Error(`22 失权设备 B 调用 ${method} 未按互斥拒绝: ${denied.text}`);
          }
        }
        const deniedSend = await rpc22Raw(
          "session.send",
          { sessionId: reclaimSessionId, content: "非法失权发送212" },
          "22-b-deny-send",
          devBHeaders
        );
        if (!deniedSend.json?.error?.message) {
          throw new Error(`22 失权设备 B 调用 session.send 应被拒绝: ${deniedSend.text}`);
        }
        const detailAfterDeny = await rpc22("session.get", { sessionId: reclaimSessionId }, "22-check-epoch-after-deny");
        if (
          detailAfterDeny?.session?.control?.controllerClientId !== origControllerA ||
          detailAfterDeny?.session?.control?.controlEpoch !== 3
        ) {
          throw new Error(`22 拒绝非法请求后控制权变化: ${JSON.stringify(detailAfterDeny?.session?.control)}`);
        }

        // 8. 原设备 A 发送合法纠偏指令，双端实时同步完成且不含非法指令
        const steerInputA = page.locator('input[aria-label="向运行中的助手发送补充指令"]');
        await steerInputA.fill("原设备收回控制权成功212");
        await page.locator('button[aria-label="发送补充指令"]').click();

        await page
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "原设备收回控制权成功212" })
          .waitFor({ state: "visible", timeout: 20_000 });
        await pageB
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "原设备收回控制权成功212" })
          .waitFor({ state: "visible", timeout: 20_000 });
        await page
          .locator('[data-testid="agent-activity-bar"][data-activity-state="complete"]')
          .last()
          .waitFor({ state: "attached", timeout: 15_000 });

        const finalTextA = (await page.locator('[data-message-role="assistant"]').last().textContent()) ?? "";
        const finalTextB = (await pageB.locator('[data-message-role="assistant"]').last().textContent()) ?? "";
        if (finalTextA.includes("非法失权纠偏212") || finalTextB.includes("非法失权纠偏212")) {
          throw new Error("22 失权设备非法纠偏竟出现在助手最终回复中");
        }
        const finalDetail = await pollDetailUntil(
          reclaimSessionId,
          (d) => d?.session?.status === "idle",
          "idle after reclaim completion"
        );
        if (
          finalDetail?.session?.control?.controllerClientId !== origControllerA ||
          finalDetail?.session?.control?.controlEpoch !== 3
        ) {
          throw new Error(`22 完成后控制权或 epoch 异常: ${JSON.stringify(finalDetail?.session?.control)}`);
        }

        const deviceACompletedTelemetry = await collectDomTelemetry(page);
        if (deviceACompletedTelemetry.horizontalOverflowPx > 0 || deviceACompletedTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`22 设备 A 完成界面遥测异常: ${JSON.stringify(deviceACompletedTelemetry)}`);
        }
        const deviceACompletedShot = await snap(page, "22c-reclaim-device-a-completed.png");

        return {
          deviceATakenOverShot,
          deviceBDisplacedShot,
          deviceACompletedShot,
          deviceBDisplacedTelemetry,
          deviceACompletedTelemetry,
          reclaimSessionId
        };
      } finally {
        await contextB.close().catch(() => {});
        if (reclaimSessionId) {
          await rpc22Raw("session.delete", { sessionId: reclaimSessionId }, `22-del-${reclaimSessionId}`).catch(() => {});
        }
        if (switchedModel || switchedAllowRemote) {
          await rpc22Raw(
            "settings.update",
            {
              ...(switchedAllowRemote
                ? {
                    worktreePreferences: {
                      worktreeBranchPrefix: origWorktreePrefs.worktreeBranchPrefix ?? "th/",
                      defaultUseWorktree: origWorktreePrefs.defaultUseWorktree ?? false,
                      defaultAllowRemoteControl: origWorktreePrefs.defaultAllowRemoteControl ?? true
                    }
                  }
                : {}),
              ...(switchedModel && origSettings?.activeModelId ? { activeModelId: origSettings.activeModelId } : {})
            },
            "22-restore-settings"
          ).catch(() => {});
        }
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    await context.close();

    // 11. Desktop 渲染器界面校验（1440x900，注入桌面外壳桥以验证无边框窗口控制）
    const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await desktopCtx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
    await desktopCtx.addInitScript((daemonUrl) => {
      const storageKey = "desktop-e2e-cc-auth";
      window.__desktopControlCalls = { minimize: 0, maximize: 0, close: 0 };
      window.__desktopNotifications = [];
      window.__desktopPreventSleepCalls = [];
      window.electronAPI = {
        platform: "win32",
        minimizeWindow: async () => {
          window.__desktopControlCalls.minimize += 1;
        },
        toggleMaximizeWindow: async () => {
          window.__desktopControlCalls.maximize += 1;
        },
        closeWindow: async () => {
          window.__desktopControlCalls.close += 1;
        },
        pickFolder: async () => null,
        pickFiles: async () => [],
        getDaemonUrl: async () => daemonUrl,
        openExternalUrl: async () => {},
        sendNotification: async (payload) => {
          window.__desktopNotifications.push(payload);
        },
        setPreventSleep: async (active, reason) => {
          window.__desktopPreventSleepCalls.push({ active: Boolean(active), reason: reason || null });
        },
        loadAuthSession: async () => {
          try {
            const raw = window.localStorage.getItem(storageKey);
            return raw ? JSON.parse(raw) : null;
          } catch {
            return null;
          }
        },
        saveAuthSession: async (session) => {
          if (!session) window.localStorage.removeItem(storageKey);
          else window.localStorage.setItem(storageKey, JSON.stringify(session));
        }
      };
    }, serverUrl);
    const desktopPage = await desktopCtx.newPage();
    attachListeners(desktopPage, "desktop");

    await runScenario(scenarios, "11-desktop-renderer-1440", async () => {
      await desktopPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await desktopPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
      await desktopPage.locator('[data-testid="login-window-header"]').waitFor({ state: "visible", timeout: 5_000 });
      if ((await desktopPage.locator('text=桌面端通过本地守护进程在本地运行').count()) !== 0) {
        throw new Error("Desktop 登录页不应再展示架构旁白页脚 (#184)");
      }
      const desktopSsoBtn = desktopPage.locator('[data-testid="sso-browser-login-btn"]');
      await desktopSsoBtn.waitFor({ state: "visible", timeout: 10_000 });

      const [desktopPopup] = await Promise.all([
        desktopCtx.waitForEvent("page", { timeout: 15_000 }),
        desktopSsoBtn.click()
      ]);
      await desktopPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
      await desktopPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
      await desktopPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
      await desktopPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
      await desktopPopup.locator('button[type="submit"]').click();

      await desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 15_000 });
      await desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 15_000 });
      await desktopPage.waitForTimeout(600);

      // 验证 Desktop 初始处于 Local Daemon，提供「本机 | 云端」来源切换且账户浮层不默认展开工作区与本地运行时栏
      await desktopPage.locator('[data-testid="desktop-session-source-switch"]').waitFor({ state: "visible", timeout: 5_000 });
      const localSelectedAttr = await desktopPage.locator('[data-testid="session-source-local-btn"]').getAttribute("aria-selected");
      if (localSelectedAttr !== "true") {
        throw new Error(`Desktop 默认应选中「本机」会话来源，实际 aria-selected=${localSelectedAttr}`);
      }
      const accountBtn = desktopPage.locator('aside[aria-label="左侧导航栏"] [data-testid="sidebar-account-trigger"]');
      await accountBtn.waitFor({ state: "visible", timeout: 5_000 });
      await accountBtn.click();
      const accountMenu = desktopPage.locator('[role="menu"][aria-label="账户菜单"]');
      await accountMenu.waitFor({ state: "visible", timeout: 5_000 });
      const cloudSwitchCount = await accountMenu.locator('button:has-text("云端沙箱")').count();
      const wsHeaderCount = await accountMenu.getByText("工作区", { exact: true }).count();
      const createWsInputCount = await accountMenu.locator('input[placeholder="新工作区名称..."]').count();
      const localRuntimeCount = await accountMenu.locator('text=本地运行时').count();
      const desktopCloudWsCount = await accountMenu.locator('[data-testid="sidebar-desktop-cloud-workspaces"]').count();
      if (cloudSwitchCount !== 0 || wsHeaderCount !== 0 || createWsInputCount !== 0 || localRuntimeCount !== 0 || desktopCloudWsCount !== 0) {
        throw new Error(`Desktop 端账户菜单校验失败 (#124/#170/#246): ${JSON.stringify({ cloudSwitchCount, wsHeaderCount, createWsInputCount, localRuntimeCount, desktopCloudWsCount })}`);
      }
      await accountBtn.click();
      await accountMenu.waitFor({ state: "hidden", timeout: 5_000 });

      // Desktop 独立连接 Local Daemon（拥有独立的本地 SQLite），需在本地生成含 Todo / Diff / Artifact 的会话
      await sendPrompt(desktopPage, "Plan [todo] for desktop validation");
      await desktopPage
        .locator('[data-message-role="assistant"]')
        .filter({ has: desktopPage.locator('[data-tool-name="write_todos"], code:text-is("write_todos")') })
        .locator('[data-testid="agent-activity-bar"][data-activity-state="complete"]')
        .waitFor({ state: "attached", timeout: 15_000 });
      await desktopPage
        .locator('button[aria-label="发送消息"]')
        .waitFor({ state: "visible", timeout: 10_000 });
      await desktopPage.waitForFunction(
        () => {
          const el = document.querySelector('textarea[placeholder="输入 / 查看快捷命令"]');
          return Boolean(el);
        },
        undefined,
        { timeout: 10_000 }
      );

      await sendPrompt(desktopPage, "Create [write:/desktop-probe.md] on local daemon");
      await desktopPage
        .locator('[data-message-role="assistant"]')
        .filter({ has: desktopPage.locator('[data-tool-name="write_file"], code:text-is("write_file")') })
        .locator('[data-pill-kind="diff"]')
        .first()
        .waitFor({ state: "attached", timeout: 15_000 });

      await sendPrompt(desktopPage, "Build [artifact] Produce architecture overview artifact");
      await desktopPage.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 15_000 });
      await desktopPage
        .locator('[data-message-role="assistant"]')
        .filter({ has: desktopPage.locator('[data-tool-name="emit_artifact"], code:text-is("emit_artifact")') })
        .locator('[data-pill-kind="artifact"]')
        .waitFor({ state: "attached", timeout: 15_000 });

      const telemetry = await collectDomTelemetry(desktopPage);
      const scopedPills = await assertScopedMessagePills(desktopPage, { includeFile: true });
      const liveTodo = await assertLiveTodoDocked(desktopPage);
      const bottomVisibleBeforeReload = await assertLiveTodoVisibleAfterScroll(desktopPage);
      await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
      const replayScopedPills = await assertScopedMessagePills(desktopPage, { includeFile: true });
      const replayLiveTodo = await assertLiveTodoDocked(desktopPage);
      const bottomVisibleAfterReload = await assertLiveTodoVisibleAfterScroll(desktopPage);
      if (!telemetry.faviconHref) {
        throw new Error('Desktop 渲染器首页缺少有效的 <link rel="icon"> favicon 配置');
      }
      if (telemetry.disconnectedBannerText) {
        throw new Error(`Desktop 渲染器未成功连接服务端 (${telemetry.disconnectedBannerText})`);
      }
      await desktopPage.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 5_000 });
      const diffPressed11 = await desktopPage.locator('button[title="打开/关闭 Diff 审查"]').getAttribute("aria-pressed");
      const browserPressed11 = await desktopPage.locator('button[title="打开/关闭内置浏览器 / noVNC"]').getAttribute("aria-pressed");
      if (diffPressed11 !== "false" || browserPressed11 !== "false") {
        throw new Error(
          `恢复含 Artifact 的会话时右侧按钮不应假高亮: ${JSON.stringify({ diffPressed11, browserPressed11 })}`
        );
      }

      // Issue #124: Desktop Local Daemon 模式下 LeftSidebar 底栏精简为单行用户名且配完整 title，RightInspector 保留本机与本地路径
      const desktopIdentityCheck = await desktopPage.evaluate(() => {
        const trigger = document.querySelector('aside[aria-label="左侧导航栏"] [data-testid="sidebar-account-trigger"]');
        const nameEl = document.querySelector('[data-testid="sidebar-account-name"]');
        const envEl = document.querySelector('[data-testid="sidebar-environment-label"]');
        const hostEl = document.querySelector('[data-testid="environment-host-label"]');
        const wsEl = document.querySelector('[data-testid="environment-workspace-label"]');
        return {
          triggerFound: Boolean(trigger),
          triggerTitle: trigger?.getAttribute("title") ?? "",
          triggerAriaLabel: trigger?.getAttribute("aria-label") ?? "",
          accountText: nameEl?.textContent?.trim() ?? "",
          accountTruncated: Boolean(nameEl && nameEl.scrollWidth > nameEl.clientWidth + 1),
          envLabelExists: Boolean(envEl),
          hostLabelText: hostEl?.textContent?.trim() ?? "",
          workspaceLabelTitle: wsEl?.getAttribute("title") ?? ""
        };
      });
      if (
        !desktopIdentityCheck.triggerFound ||
        !desktopIdentityCheck.triggerTitle.includes("E2E Admin") ||
        !desktopIdentityCheck.triggerTitle.includes("本地守护进程") ||
        !desktopIdentityCheck.triggerAriaLabel.includes("E2E Admin") ||
        desktopIdentityCheck.accountText !== "E2E Admin" ||
        desktopIdentityCheck.accountTruncated ||
        desktopIdentityCheck.envLabelExists ||
        desktopIdentityCheck.hostLabelText !== "本机" ||
        !desktopIdentityCheck.workspaceLabelTitle
      ) {
        throw new Error(`Desktop 底栏或右侧环境身份校验失败 (#124): ${JSON.stringify(desktopIdentityCheck)}`);
      }

      const screenshot = await snap(desktopPage, "11-desktop-renderer-1440.png");
      return { screenshot, telemetry, scopedPills, liveTodo, bottomVisibleBeforeReload, replayScopedPills, replayLiveTodo, bottomVisibleAfterReload, desktopIdentityCheck };
    });

    // 11b. Desktop 云端会话入口：在本机与云端沙箱间切换并保持两套会话身份与列表严格隔离 (#169)
    await runScenario(scenarios, "11b-desktop-cloud-sessions-entry", async () => {
      const rpcCloud = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const sidebar = desktopPage.locator('aside[aria-label="左侧导航栏"]');
      await sidebar.waitFor({ state: "visible", timeout: 10_000 });
      const localSessionIdsBefore = await sidebar.evaluate((el) =>
        Array.from(el.querySelectorAll("[data-session-id]"))
          .map((n) => n.getAttribute("data-session-id"))
          .filter(Boolean)
      );
      if (localSessionIdsBefore.length === 0) {
        throw new Error("11b 前置本机会话列表为空");
      }

      // 创建并等待一条独立的云端会话供 Desktop 云端入口验证
      const createdCloud = await rpcCloud(
        "session.create",
        { title: "Desktop Cloud Session Probe" },
        "11b-create-cloud"
      );
      const cloudSessionId = createdCloud.id;
      try {
        await rpcCloud(
          "session.send",
          { sessionId: cloudSessionId, content: "[artifact] Cloud session visible from desktop" },
          "11b-send-cloud"
        );
        const waitDeadline = Date.now() + 15_000;
        let cloudStatus = "";
        while (Date.now() < waitDeadline) {
          const detail = await rpcCloud("session.get", { sessionId: cloudSessionId }, "11b-poll-cloud");
          cloudStatus = detail?.session?.status ?? "";
          if (cloudStatus === "idle") break;
          await desktopPage.waitForTimeout(200);
        }
        if (cloudStatus !== "idle") {
          throw new Error(`11b 云端探针会话未完成执行: ${cloudStatus}`);
        }

        // 点击「云端」切换器切入云端沙箱会话列表，确认无工作区切换栏与目录选择器 (#246)
        await desktopPage.locator('[data-testid="session-source-cloud-btn"]').click();
        await desktopPage.locator('[data-testid="session-source-cloud-btn"][aria-selected="true"]').waitFor({
          state: "visible",
          timeout: 15_000
        });
        await desktopPage.waitForFunction(
          () => document.querySelector('[data-testid="environment-host-label"]')?.textContent?.trim() === "云端沙箱",
          undefined,
          { timeout: 12_000 }
        );
        if (
          (await desktopPage.locator('[data-testid="desktop-cloud-workspace-bar"]').count()) !== 0 ||
          (await desktopPage.locator('[data-testid="composer-workspace-btn"]').count()) !== 0 ||
          (await desktopPage.locator('[data-testid="composer-worktree-toggle"]').count()) !== 0 ||
          (await desktopPage.locator('[data-testid="environment-workspace-label"]').count()) !== 0
        ) {
          throw new Error("11b Desktop 云端模式不得显示工作区栏、目录选择器、Worktree 开关或工作区标签 (#246)");
        }
        const cloudRow = sidebar.locator(`[data-session-id="${cloudSessionId}"]`);
        await cloudRow.waitFor({ state: "visible", timeout: 12_000 });

        // 本机会话不得混入云端列表
        for (const localId of localSessionIdsBefore) {
          if ((await sidebar.locator(`[data-session-id="${localId}"]`).count()) !== 0) {
            throw new Error(`11b 云端会话列表中混入了本机会话 ${localId}`);
          }
        }

        await cloudRow.locator("button").first().click();
        await desktopPage.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 12_000 });
        const cloudConvoText =
          (await desktopPage.locator('[data-testid="main-conversation-column"]').textContent()) ?? "";
        if (!cloudConvoText.includes("Cloud session visible from desktop")) {
          throw new Error("11b Desktop 打开云端会话后未渲染完整云端历史消息");
        }

        const cloudScreenshot = await snap(desktopPage, "11b-desktop-cloud-sessions.png");
        const telemetry = await collectDomTelemetry(desktopPage);

        // 切回「本机」，本机会话列表与目录选择器完整恢复且云端会话不混入
        await desktopPage.locator('[data-testid="session-source-local-btn"]').click();
        await desktopPage.waitForFunction(
          () => document.querySelector('[data-testid="environment-host-label"]')?.textContent?.trim() === "本机",
          undefined,
          { timeout: 12_000 }
        );
        await desktopPage.locator('[data-testid="composer-workspace-btn"]').waitFor({
          state: "visible",
          timeout: 8_000
        });
        for (const localId of localSessionIdsBefore) {
          await sidebar.locator(`[data-session-id="${localId}"]`).waitFor({ state: "visible", timeout: 8_000 });
        }
        if ((await sidebar.locator(`[data-session-id="${cloudSessionId}"]`).count()) !== 0) {
          throw new Error(`11b 切回本机后仍混入了云端会话 ${cloudSessionId}`);
        }
        await desktopPage.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 10_000 });

        return {
          screenshot: cloudScreenshot,
          telemetry,
          cloudSessionId,
          localSessionIdsBefore
        };
      } finally {
        if (
          (await desktopPage.locator('[data-testid="session-source-local-btn"]').getAttribute("aria-selected").catch(() => null)) !==
          "true"
        ) {
          await desktopPage.locator('[data-testid="session-source-local-btn"]').click().catch(() => {});
          await desktopPage.waitForTimeout(300);
        }
        await rpcCloud("session.delete", { sessionId: cloudSessionId }, "11b-del-cloud").catch(() => {});
      }
    });

    // 11c. Desktop 云端会话入口接手 awaiting_takeover 并完成交还 (#171)
    await runScenario(scenarios, "11c-desktop-cloud-human-takeover", async () => {
      const rpcCloud = async (method, params, id, extraHeaders = {}) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`,
            ...extraHeaders
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const devAHeaders = {
        "X-Harness-Client-Id": "e2e-other-device-11c",
        "X-Harness-Device-Label": encodeURIComponent("远程浏览器 A")
      };
      const created = await rpcCloud(
        "session.create",
        { title: "Desktop Cloud Takeover 171" },
        "11c-create",
        devAHeaders
      );
      const sessionId = created.id;

      try {
        await rpcCloud(
          "session.send",
          { sessionId, content: "[takeover:login] 桌面端云端接管验证" },
          "11c-send",
          devAHeaders
        );
        const waitDeadline = Date.now() + 15_000;
        let status = "";
        while (Date.now() < waitDeadline) {
          const detail = await rpcCloud("session.get", { sessionId }, "11c-poll", devAHeaders);
          status = detail?.session?.status ?? "";
          if (status === "awaiting_takeover") break;
          await desktopPage.waitForTimeout(150);
        }
        if (status !== "awaiting_takeover") {
          throw new Error(`11c 云端会话未进入 awaiting_takeover 状态: ${status}`);
        }

        // Desktop 在本机模式刷新活跃云端会话后点击该接管会话，自动切入云端沙箱并弹出接管面板
        await desktopPage.evaluate(() => window.dispatchEvent(new Event("focus")));
        const cloudTakeoverRow = desktopPage.getByTestId(`sidebar-running-cloud-${sessionId}`);
        await cloudTakeoverRow.waitFor({ state: "visible", timeout: 10_000 });
        await cloudTakeoverRow.click();

        await desktopPage
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        const reasonBadge = (await desktopPage.locator('[data-testid="takeover-reason-badge"]').textContent())?.trim();
        if (reasonBadge !== "登录") {
          throw new Error(`11c Desktop 云端接管原因标签异常: ${reasonBadge}`);
        }

        const telemetry = await collectDomTelemetry(desktopPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`11c Desktop 云端接管遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const desktopTakeoverShot = await snap(desktopPage, "11c-desktop-cloud-human-takeover.png");

        // 完成交还，验证恢复运行并收起接管面板
        await desktopPage.locator('[data-testid="takeover-complete-btn"]').click();
        await desktopPage
          .locator('[data-testid="browser-takeover-pane"]')
          .waitFor({ state: "hidden", timeout: 15_000 });
        const idleDeadline = Date.now() + 15_000;
        let finalStatus = "";
        while (Date.now() < idleDeadline) {
          const detail = await rpcCloud("session.get", { sessionId }, "11c-poll-idle");
          finalStatus = detail?.session?.status ?? "";
          if (finalStatus === "idle") break;
          await desktopPage.waitForTimeout(150);
        }
        if (finalStatus !== "idle") {
          throw new Error(`11c Desktop 交还后云端会话未恢复完成: ${finalStatus}`);
        }

        return {
          screenshot: desktopTakeoverShot,
          telemetry,
          sessionId,
          finalStatus
        };
      } finally {
        if (
          (await desktopPage.locator('[data-testid="session-source-local-btn"]').getAttribute("aria-selected").catch(() => null)) !==
          "true"
        ) {
          await desktopPage.locator('[data-testid="session-source-local-btn"]').click().catch(() => {});
          await desktopPage.waitForTimeout(300);
        }
        await rpcCloud("session.delete", { sessionId }, "11c-del").catch(() => {});
      }
    });

    // 12. Desktop 渲染器中文右键菜单与会话管理 E2E 验证（深色主题截图对标）
    await runScenario(scenarios, "12-chinese-context-menu", async () => {
      const darkBtn = desktopPage.locator('button[title="切换到深色主题"]');
      if (await darkBtn.isVisible().catch(() => false)) {
        await darkBtn.click();
        await desktopPage.waitForTimeout(200);
      }

      const firstSessionRow = desktopPage.locator('aside[aria-label="左侧导航栏"] [data-session-id]').first();
      await firstSessionRow.waitFor({ state: "visible", timeout: 10_000 });
      await firstSessionRow.click({ button: "right" });

      const menu = desktopPage.locator('div[role="menu"][aria-label="上下文菜单"]');
      await menu.waitFor({ state: "visible", timeout: 5_000 });
      for (const label of ["标记为未读", "置顶", "重命名", "移动到分组", "归档", "删除"]) {
        await menu.getByText(label, { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
      }
      const menuTelemetry = await collectDomTelemetry(desktopPage);
      const screenshot = await snap(desktopPage, "12-chinese-context-menu-dark.png");

      // 执行置顶并验证持久化
      await menu.getByText("置顶", { exact: true }).click();
      await desktopPage.locator('aside[aria-label="左侧导航栏"]').getByText("置顶", { exact: true }).waitFor({
        state: "visible",
        timeout: 5_000
      });

      // 验证工作区空白区与输入框均屏蔽浏览器默认菜单并展示中文菜单
      const ctxPrevented = await desktopPage.evaluate(() => {
        const header = document.querySelector("header");
        if (!header) return false;
        return !header.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 420, clientY: 20 }));
      });
      if (!ctxPrevented) {
        throw new Error("工作区右键未阻止浏览器默认菜单");
      }
      await desktopPage.locator('div[role="menu"][aria-label="上下文菜单"]').getByText("新建对话").waitFor({
        state: "visible",
        timeout: 3_000
      });

      // 重载后置顶状态仍应从 SQLite 恢复
      await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
      await desktopPage.locator('aside[aria-label="左侧导航栏"]').getByText("置顶", { exact: true }).waitFor({
        state: "visible",
        timeout: 10_000
      });

      // 点击 New 并发送一条轻量消息生成临时对话，再通过右键菜单 -> 删除 -> 确认删除，验证前端立即消失且刷新后不回显
      const sidebar = desktopPage.locator('aside[aria-label="左侧导航栏"]');
      const beforeRows = await sidebar.locator("[data-session-id]").count();
      await sidebar.getByRole("button", { name: "新建对话", exact: true }).click();
      await desktopPage.waitForFunction(
        (expected) =>
          document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === expected &&
          document.querySelectorAll('[data-message-role="user"]').length === 0,
        beforeRows,
        { timeout: 8_000 }
      );
      await sendPrompt(desktopPage, "Temporary chat to delete in scenario 12");
      await desktopPage.waitForFunction(
        (expected) =>
          document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === expected,
        beforeRows + 1,
        { timeout: 12_000 }
      );
      const targetRow = sidebar.locator("[data-session-id]").last();
      const targetId = await targetRow.getAttribute("data-session-id");
      await targetRow.click({ button: "right" });
      await menu.waitFor({ state: "visible", timeout: 5_000 });
      await menu.getByText("删除", { exact: true }).click();
      const delDialog = desktopPage.locator('div[role="dialog"][aria-label="删除对话"]');
      await delDialog.waitFor({ state: "visible", timeout: 5_000 });
      await delDialog.getByRole("button", { name: "确认删除" }).click();
      await desktopPage.locator(`aside[aria-label="左侧导航栏"] [data-session-id="${targetId}"]`).waitFor({
        state: "detached",
        timeout: 8_000
      });
      await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
      await sidebar.waitFor({ state: "visible", timeout: 10_000 });
      await sidebar.locator("[data-session-id]").first().waitFor({ state: "visible", timeout: 10_000 });
      const persistedDeletedCount = await sidebar.locator(`[data-session-id="${targetId}"]`).count();
      if (persistedDeletedCount !== 0) {
        throw new Error(`删除的会话 ${targetId} 在刷新后仍出现在左侧边栏`);
      }

      return { screenshot, telemetry: menuTelemetry };
    });

    // 13. Desktop 无边框窗口控制按钮常驻、对齐、跨壳拖拽区与双主题悬停反馈校验（Issue #37）
    await runScenario(scenarios, "13-desktop-frameless-controls", async () => {
      const assertDesktopControlsState = async (label, expectedHostSelector, siblingSelector) => {
        const check = await desktopPage.evaluate(({ hostSelector, siblingSel }) => {
          const host = document.querySelector(hostSelector);
          const groups = Array.from(document.querySelectorAll('[data-testid="desktop-window-controls"]'));
          const minBtns = Array.from(document.querySelectorAll('button[aria-label="最小化"]'));
          const maxBtns = Array.from(document.querySelectorAll('button[aria-label="最大化"]'));
          const closeBtns = Array.from(document.querySelectorAll('button[aria-label="关闭窗口"]'));
          const group = groups[0] ?? null;
          const hostRect = host?.getBoundingClientRect() ?? null;
          const groupRect = group?.getBoundingClientRect() ?? null;
          const closeRect = closeBtns[0]?.getBoundingClientRect() ?? null;
          const sibling = siblingSel ? document.querySelector(siblingSel) : null;
          const siblingRect = sibling?.getBoundingClientRect() ?? null;

          const centerHit = (btn) => {
            if (!btn) return false;
            const r = btn.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return Boolean(hit && (btn === hit || btn.contains(hit)));
          };

          const collectCssRules = () => {
            const texts = [];
            const walk = (list) => {
              for (const rule of Array.from(list || [])) {
                if (rule.cssText) texts.push(rule.cssText);
                if ("cssRules" in rule && rule.cssRules) walk(rule.cssRules);
              }
            };
            for (const sheet of Array.from(document.styleSheets)) {
              try {
                walk(sheet.cssRules);
              } catch {
                // 忽略跨域样式表
              }
            }
            return texts;
          };
          const cssTexts = collectCssRules();
          const hasDragRule = cssTexts.some(
            (txt) => txt.includes("data-tauri-drag-region") && /(-webkit-)?app-region:\s*drag/i.test(txt)
          );
          const hasNoDragRule = cssTexts.some(
            (txt) => txt.includes("data-tauri-drag-region") && txt.includes("button") && /(-webkit-)?app-region:\s*no-drag/i.test(txt)
          );

          const verticalDeltaPx =
            hostRect && groupRect
              ? Math.abs((hostRect.top + hostRect.height / 2) - (groupRect.top + groupRect.height / 2))
              : 999;

          const overlapWithSibling =
            siblingRect && groupRect
              ? !(siblingRect.right <= groupRect.left + 0.5 || groupRect.right <= siblingRect.left + 0.5)
              : false;

          return {
            hostFound: Boolean(host),
            hostHasDragAttr: Boolean(host?.hasAttribute("data-tauri-drag-region")),
            hostHeightPx: hostRect ? Math.round(hostRect.height) : 0,
            groupCount: groups.length,
            insideHost: Boolean(host && group && host.contains(group)),
            minCount: minBtns.length,
            maxCount: maxBtns.length,
            closeCount: closeBtns.length,
            rightEdgeGapPx: closeRect ? Math.round(window.innerWidth - closeRect.right) : 999,
            verticalDeltaPx: Math.round(verticalDeltaPx * 10) / 10,
            overlapWithSibling,
            minHit: centerHit(minBtns[0]),
            maxHit: centerHit(maxBtns[0]),
            closeHit: centerHit(closeBtns[0]),
            hasDragRule,
            hasNoDragRule
          };
        }, { hostSelector: expectedHostSelector, siblingSel: siblingSelector });

        if (
          !check.hostFound ||
          !check.hostHasDragAttr ||
          check.hostHeightPx < 42 ||
          check.hostHeightPx > 46 ||
          check.groupCount !== 1 ||
          !check.insideHost ||
          check.minCount !== 1 ||
          check.maxCount !== 1 ||
          check.closeCount !== 1 ||
          check.rightEdgeGapPx > 24 ||
          check.verticalDeltaPx > 2.5 ||
          check.overlapWithSibling ||
          !check.minHit ||
          !check.maxHit ||
          !check.closeHit ||
          !check.hasDragRule ||
          !check.hasNoDragRule
        ) {
          throw new Error(`${label} 无边框窗口控制或拖拽区校验失败: ${JSON.stringify(check)}`);
        }

        const beforeCalls = await desktopPage.evaluate(() => ({ ...window.__desktopControlCalls }));
        await desktopPage.locator('button[aria-label="最小化"]').click();
        await desktopPage.locator('button[aria-label="最大化"]').click();
        await desktopPage.locator('button[aria-label="关闭窗口"]').click();
        const afterCalls = await desktopPage.evaluate(() => ({ ...window.__desktopControlCalls }));
        if (
          afterCalls.minimize !== beforeCalls.minimize + 1 ||
          afterCalls.maximize !== beforeCalls.maximize + 1 ||
          afterCalls.close !== beforeCalls.close + 1
        ) {
          throw new Error(`${label} 窗口控制按钮点击未正确触发回调: ${JSON.stringify({ beforeCalls, afterCalls })}`);
        }
        return check;
      };

      // 先切到浅色主题并展开右侧检查器，验证默认桌面展开态
      const lightBtn = desktopPage.locator('button[title="切换到浅色主题"]');
      if (await lightBtn.isVisible().catch(() => false)) {
        await lightBtn.click();
        await desktopPage.waitForTimeout(200);
      }
      if (!(await desktopPage.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
        await desktopPage.locator('button[title="展开右侧检查器"]').click();
        await desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
      }
      const expandedCheck = await assertDesktopControlsState(
        "13-expanded-inspector",
        'aside[aria-label="右侧检查器"] > div[data-tauri-drag-region]',
        'button[title="更多选项与设置"]'
      );

      // 13a. 浅色折叠右侧检查器 -> 控件常驻主工作区顶栏最右侧
      await desktopPage.locator('button[title="收起右侧检查器"]').click();
      await desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "hidden", timeout: 3_000 });
      await desktopPage.waitForTimeout(200);
      const collapsedCheck = await assertDesktopControlsState(
        "13a-collapsed-inspector-light",
        "main > header",
        'button[title="展开右侧检查器"]'
      );
      const collapsedTelemetry = await collectDomTelemetry(desktopPage);
      const collapsedScreenshot = await snap(desktopPage, "13a-desktop-collapsed-inspector-light.png");

      // 13b. 深色打开 Side Chat -> 控件位于 Side Chat 顶栏，且关闭按钮悬停红色高亮
      await desktopPage.locator('button[title="切换到深色主题"]').click();
      await desktopPage.locator('button[title="打开侧边对话 (Ctrl+;)"]').click();
      await desktopPage.locator('aside[aria-label="侧边对话抽屉"]').waitFor({ state: "visible", timeout: 5_000 });
      await desktopPage.waitForTimeout(250);
      const sideChatCheck = await assertDesktopControlsState(
        "13b-sidechat-dark",
        'aside[aria-label="侧边对话抽屉"] > header',
        'button[aria-label="收起侧边对话"]'
      );
      const closeBtn = desktopPage.locator('button[aria-label="关闭窗口"]');
      const beforeHoverStyle = await closeBtn.evaluate((el) => {
        const s = getComputedStyle(el);
        return { color: s.color, bg: s.backgroundColor };
      });
      await closeBtn.hover();
      await desktopPage.waitForTimeout(200);
      const afterHoverStyle = await closeBtn.evaluate((el) => {
        const s = getComputedStyle(el);
        return { color: s.color, bg: s.backgroundColor };
      });
      if (afterHoverStyle.color === beforeHoverStyle.color || afterHoverStyle.bg === beforeHoverStyle.bg) {
        throw new Error(`桌面 Close 按钮悬停红色高亮未生效: ${JSON.stringify({ beforeHoverStyle, afterHoverStyle })}`);
      }
      const sideChatTelemetry = await collectDomTelemetry(desktopPage);
      const sideChatScreenshot = await snap(desktopPage, "13b-desktop-sidechat-dark-hover.png");

      // 13c. 1024x768 紧凑屏（浅色，关闭 Side Chat 后）-> 主工作区顶栏仍常驻唯一窗口控件
      await desktopPage.locator('button[aria-label="收起侧边对话"]').click();
      await desktopPage.locator('button[title="切换到浅色主题"]').click();
      await desktopPage.setViewportSize({ width: 1024, height: 768 });
      await desktopPage.waitForTimeout(350);
      const desktopExpandLeftCount = await desktopPage
        .getByRole("button", { name: "展开左侧导航栏", exact: true })
        .count();
      if (desktopExpandLeftCount !== 1) {
        throw new Error(`Desktop 1024px 紧凑屏 Expand left sidebar 按钮数量应为 1，实际为 ${desktopExpandLeftCount}`);
      }
      const compactCheck = await assertDesktopControlsState(
        "13c-compact-1024",
        "main > header",
        'button[title="展开右侧检查器"]'
      );
      const compactTelemetry = await collectDomTelemetry(desktopPage);
      const compactScreenshot = await snap(desktopPage, "13c-desktop-compact-1024.png");

      // 13d. 1024x768 紧凑屏打开 Side Chat -> Side Chat 顶栏唯一承接窗口控件，且同步验证 Artifacts 正文与标题不被裁切 (#50)
      await desktopPage.locator('button[title="打开侧边对话 (Ctrl+;)"]').click();
      await desktopPage.locator('aside[aria-label="侧边对话抽屉"]').waitFor({ state: "visible", timeout: 5_000 });
      await desktopPage.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 5_000 });
      await desktopPage.waitForTimeout(250);
      const compactSideChatCheck = await assertDesktopControlsState(
        "13d-compact-1024-sidechat",
        'aside[aria-label="侧边对话抽屉"] > header',
        'button[aria-label="收起侧边对话"]'
      );
      const compactSideChatTelemetry = await collectDomTelemetry(desktopPage);
      const compactArtifactSideChatCheck = await desktopPage.evaluate(() => {
        const main = document.querySelector("main");
        const mainHeader = document.querySelector("main > header");
        const conv = document.querySelector('[data-testid="main-conversation-column"]');
        const pane = document.querySelector('section[aria-label="产物预览"]');
        const artifactHeader = pane?.querySelector("header");
        const side = document.querySelector('aside[aria-label="侧边对话抽屉"]');
        const sideHeader = side?.querySelector(":scope > header");
        const body = pane?.querySelector('[data-testid="artifacts-preview-body"]');
        const titleEl = pane?.querySelector('[data-testid="artifact-header-title"]') ?? pane?.querySelector("header span");
        const sideTitleEl = side?.querySelector('[data-testid="side-chat-title"]');
        const sideCloseBtn = side?.querySelector('button[aria-label="收起侧边对话"]');
        const headerButtons = Array.from(pane?.querySelectorAll("header button") ?? []);
        const mainRect = main?.getBoundingClientRect() ?? null;
        const mainHeaderRect = mainHeader?.getBoundingClientRect() ?? null;
        const convRect = conv?.getBoundingClientRect() ?? null;
        const paneRect = pane?.getBoundingClientRect() ?? null;
        const artifactHeaderRect = artifactHeader?.getBoundingClientRect() ?? null;
        const sideRect = side?.getBoundingClientRect() ?? null;
        const sideHeaderRect = sideHeader?.getBoundingClientRect() ?? null;
        const titleRect = titleEl?.getBoundingClientRect() ?? null;
        const bodyRect = body?.getBoundingClientRect() ?? null;
        const bodyText = body instanceof HTMLElement ? body.innerText : "";
        const titleText = titleEl instanceof HTMLElement ? titleEl.innerText.trim() : "";
        const titleAttr = titleEl?.getAttribute("title") ?? "";
        const sideTitleText = sideTitleEl instanceof HTMLElement ? sideTitleEl.innerText.trim() : "";
        const sideTitleTooltip = sideTitleEl?.parentElement?.getAttribute("title") ?? "";
        const sideCloseIcon = sideCloseBtn?.getAttribute("data-icon") ?? "";
        const sideTitleNotTruncated = Boolean(
          sideTitleEl && sideTitleEl.scrollWidth <= sideTitleEl.clientWidth + 1
        );
        const mainHeaderHeightPx = mainHeaderRect ? Math.round(mainHeaderRect.height) : 0;
        const artifactHeaderHeightPx = artifactHeaderRect ? Math.round(artifactHeaderRect.height) : 0;
        const sideHeaderHeightPx = sideHeaderRect ? Math.round(sideHeaderRect.height) : 0;
        const headersHeightAligned44 =
          mainHeaderHeightPx === 44 &&
          artifactHeaderHeightPx === 44 &&
          sideHeaderHeightPx === 44;
        const allButtonsWithinPane = headerButtons.length >= 5 && headerButtons.every((btn) => {
          const r = btn.getBoundingClientRect();
          return Boolean(paneRect && r.width > 0 && r.left >= paneRect.left - 0.5 && r.right <= paneRect.right + 0.5);
        });
        const allButtonsSingleRowAligned = headerButtons.length >= 5 && headerButtons.every((btn) => {
          const r = btn.getBoundingClientRect();
          return Boolean(
            artifactHeaderRect &&
              r.top >= artifactHeaderRect.top - 0.5 &&
              r.bottom <= artifactHeaderRect.bottom + 0.5
          );
        });
        const listItems = Array.from(body?.querySelectorAll("li") ?? []);
        const promptItem = listItems.find((li) => (li.textContent || "").includes("Produce architecture overview artifact"));
        const promptRect = promptItem?.getBoundingClientRect() ?? null;
        return {
          mainWidth: mainRect ? Math.round(mainRect.width) : 0,
          convWidth: convRect ? Math.round(convRect.width) : 0,
          paneWidth: paneRect ? Math.round(paneRect.width) : 0,
          sideWidth: sideRect ? Math.round(sideRect.width) : 0,
          mainHeaderHeightPx,
          artifactHeaderHeightPx,
          sideHeaderHeightPx,
          headersHeightAligned44,
          paneFitsInMain: Boolean(mainRect && paneRect && paneRect.left >= mainRect.left - 0.5 && paneRect.right <= mainRect.right + 0.5),
          paneClearOfSideChat: Boolean(paneRect && sideRect && paneRect.right <= sideRect.left + 0.5),
          titleText,
          titleAttr,
          titleSingleLine: Boolean(titleRect && titleRect.height > 0 && titleRect.height <= 24),
          titleNotTruncated: Boolean(titleEl && titleEl.scrollWidth <= titleEl.clientWidth + 1),
          sideTitleText,
          sideTitleTooltip,
          sideCloseIcon,
          sideTitleNotTruncated,
          titleWithinPane: Boolean(paneRect && titleRect && titleRect.right <= paneRect.right + 0.5),
          allButtonsWithinPane,
          allButtonsSingleRowAligned,
          bodyScrollWidth: body ? body.scrollWidth : 0,
          bodyClientWidth: body ? body.clientWidth : 0,
          bodyFitsHorizontally: Boolean(body && body.scrollWidth <= body.clientWidth + 1),
          hasFullPromptText: bodyText.includes("Produce architecture overview artifact"),
          promptFitsInBody: Boolean(bodyRect && promptRect && promptRect.right <= bodyRect.right + 0.5)
        };
      });
      if (
        compactSideChatTelemetry.horizontalOverflowPx > 0 ||
        !compactSideChatTelemetry.conversationVisible ||
        !compactSideChatTelemetry.composerVisible ||
        !compactSideChatTelemetry.composerUnobstructed ||
        compactSideChatTelemetry.unlabeledVisibleButtonsCount > 0 ||
        compactArtifactSideChatCheck.convWidth < 380 ||
        !compactArtifactSideChatCheck.headersHeightAligned44 ||
        !compactArtifactSideChatCheck.paneFitsInMain ||
        !compactArtifactSideChatCheck.paneClearOfSideChat ||
        compactArtifactSideChatCheck.titleText !== "Architecture Summary" ||
        compactArtifactSideChatCheck.titleAttr !== "Architecture Summary" ||
        !compactArtifactSideChatCheck.titleSingleLine ||
        !compactArtifactSideChatCheck.titleNotTruncated ||
        compactArtifactSideChatCheck.sideTitleText !== "侧边对话" ||
        !compactArtifactSideChatCheck.sideTitleTooltip.includes("独立上下文") ||
        compactArtifactSideChatCheck.sideCloseIcon !== "panel-right-close" ||
        !compactArtifactSideChatCheck.sideTitleNotTruncated ||
        !compactArtifactSideChatCheck.titleWithinPane ||
        !compactArtifactSideChatCheck.allButtonsWithinPane ||
        !compactArtifactSideChatCheck.allButtonsSingleRowAligned ||
        !compactArtifactSideChatCheck.bodyFitsHorizontally ||
        !compactArtifactSideChatCheck.hasFullPromptText ||
        !compactArtifactSideChatCheck.promptFitsInBody
      ) {
        throw new Error(
          `1024px 同时打开 Artifacts 与 Side Chat 布局裁切校验失败: ${JSON.stringify({ compactArtifactSideChatCheck, compactSideChatTelemetry })}`
        );
      }
      const compactSideChatScreenshot = await snap(desktopPage, "13d-desktop-compact-1024-sidechat.png");

      // 校验紧凑屏下 Artifacts 顶栏收纳菜单的展开与 Esc 独立关闭（不误关侧边对话）
      const moreArtifactBtn = desktopPage.getByTestId("artifact-more-actions-btn");
      await moreArtifactBtn.waitFor({ state: "visible", timeout: 3_000 });
      await moreArtifactBtn.click();
      const moreArtifactMenu = desktopPage.getByTestId("artifact-more-actions-menu");
      await moreArtifactMenu.waitFor({ state: "visible", timeout: 3_000 });
      await moreArtifactMenu.getByTestId("artifact-menu-save-workspace-btn").waitFor({ state: "visible", timeout: 3_000 });
      await moreArtifactMenu.getByTestId("artifact-menu-export-btn").waitFor({ state: "visible", timeout: 3_000 });
      await desktopPage.keyboard.press("Escape");
      await moreArtifactMenu.waitFor({ state: "hidden", timeout: 3_000 });
      if (!(await desktopPage.locator('aside[aria-label="侧边对话抽屉"]').isVisible())) {
        throw new Error("13d 按 Escape 关闭产物更多菜单时误关闭了侧边对话抽屉");
      }

      // 13e. Issue #69 (情形 A + 1024px 检查器抽屉化)：在 1024x768 + Side Chat + Artifacts 状态下，
      // 核对 ContextRingGauge 文案并单击顶栏 Expand right inspector -> 立即关闭 Side Chat 并以 fixed 覆盖抽屉打开 RightInspector
      const desktopRingLabel = (await desktopPage.getByTestId("context-ring-gauge").getAttribute("aria-label")) ?? "";
      if (!desktopRingLabel.includes("点击展开上下文检视")) {
        throw new Error(`1024px Side Chat 打开时 ContextRingGauge aria-label 异常: ${desktopRingLabel}`);
      }
      await desktopPage.getByRole("button", { name: "展开右侧检查器", exact: true }).click();
      await desktopPage.locator('aside[aria-label="侧边对话抽屉"]').waitFor({ state: "hidden", timeout: 3_000 });
      await desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
      await desktopPage.waitForTimeout(250);

      const compactInspectorDrawerCheck = await desktopPage.evaluate(() => {
        const doc = document.documentElement;
        const main = document.querySelector("main");
        const conv = document.querySelector('[data-testid="main-conversation-column"]');
        const pane = document.querySelector('section[aria-label="产物预览"]');
        const inspector = document.querySelector('aside[aria-label="右侧检查器"]');
        const drawerWrapper = inspector?.parentElement ?? null;
        const backdrop = document.querySelector('button[aria-label="关闭紧凑检查器"]');
        const wrapperStyle = drawerWrapper ? getComputedStyle(drawerWrapper) : null;
        const backdropStyle = backdrop ? getComputedStyle(backdrop) : null;
        const mainRect = main?.getBoundingClientRect() ?? null;
        const convRect = conv?.getBoundingClientRect() ?? null;
        const paneRect = pane?.getBoundingClientRect() ?? null;
        const inspectorRect = inspector?.getBoundingClientRect() ?? null;
        return {
          horizontalOverflowPx: Math.max(0, doc.scrollWidth - doc.clientWidth),
          mainWidth: mainRect ? Math.round(mainRect.width) : 0,
          convWidth: convRect ? Math.round(convRect.width) : 0,
          paneWidth: paneRect ? Math.round(paneRect.width) : 0,
          paneFitsInMain: Boolean(mainRect && paneRect && paneRect.left >= mainRect.left - 0.5 && paneRect.right <= mainRect.right + 0.5),
          inspectorWidth: inspectorRect ? Math.round(inspectorRect.width) : 0,
          drawerPosition: wrapperStyle?.position ?? "",
          drawerRight: wrapperStyle?.right ?? "",
          drawerZIndex: Number(wrapperStyle?.zIndex || 0),
          backdropFound: Boolean(backdrop),
          backdropPosition: backdropStyle?.position ?? "",
          backdropZIndex: Number(backdropStyle?.zIndex || 0),
          backdropBackgroundColor: backdropStyle?.backgroundColor ?? ""
        };
      });
      if (
        compactInspectorDrawerCheck.horizontalOverflowPx > 0 ||
        compactInspectorDrawerCheck.convWidth < 420 ||
        !compactInspectorDrawerCheck.paneFitsInMain ||
        compactInspectorDrawerCheck.drawerPosition !== "fixed" ||
        compactInspectorDrawerCheck.drawerRight !== "0px" ||
        compactInspectorDrawerCheck.drawerZIndex < 50 ||
        !compactInspectorDrawerCheck.backdropFound ||
        compactInspectorDrawerCheck.backdropPosition !== "fixed" ||
        compactInspectorDrawerCheck.backdropZIndex < 40 ||
        !compactInspectorDrawerCheck.backdropBackgroundColor ||
        compactInspectorDrawerCheck.backdropBackgroundColor === "rgba(0, 0, 0, 0)" ||
        compactInspectorDrawerCheck.backdropBackgroundColor === "transparent"
      ) {
        throw new Error(`1024px 紧凑屏 RightInspector 覆盖抽屉布局异常: ${JSON.stringify(compactInspectorDrawerCheck)}`);
      }
      const compactInspectorControlsCheck = await assertDesktopControlsState(
        "13e-compact-1024-inspector-drawer",
        'aside[aria-label="右侧检查器"] > div[data-tauri-drag-region]',
        'button[title="更多选项与设置"]'
      );
      const compactInspectorDrawerScreenshot = await snap(
        desktopPage,
        "13e-desktop-compact-1024-inspector-drawer.png"
      );

      // Esc 应关闭紧凑检查器抽屉并把窗口控件归还主工作区顶栏
      await desktopPage.keyboard.press("Escape");
      await desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "hidden", timeout: 3_000 });
      await desktopPage.waitForTimeout(200);
      await assertDesktopControlsState(
        "13e-compact-1024-inspector-esc",
        "main > header",
        'button[title="展开右侧检查器"]'
      );

      // 重新展开后点击外部遮罩也应关闭抽屉
      await desktopPage.getByRole("button", { name: "展开右侧检查器", exact: true }).click();
      await desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 3_000 });
      await desktopPage.locator('button[aria-label="关闭紧凑检查器"]').click({ position: { x: 120, y: 200 } });
      await desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "hidden", timeout: 3_000 });

      return {
        screenshot: sideChatScreenshot,
        collapsedScreenshot,
        compactScreenshot,
        compactSideChatScreenshot,
        compactInspectorDrawerScreenshot,
        telemetry: compactTelemetry,
        sideChatTelemetry,
        collapsedTelemetry,
        compactSideChatTelemetry,
        expandedCheck,
        collapsedCheck,
        sideChatCheck,
        compactCheck,
        compactSideChatCheck,
        compactArtifactSideChatCheck,
        compactInspectorDrawerCheck,
        compactInspectorControlsCheck,
        hoverFeedback: { beforeHoverStyle, afterHoverStyle }
      };
    });

    // 14. 右侧辅助面板与 Artifact 互斥同步：artifact.emitted / selectSession 无假高亮且单击一次切回 (#61)
    await runScenario(scenarios, "14-artifact-panel-mutex-sync", async () => {
      await desktopPage.setViewportSize({ width: 1440, height: 900 });
      await desktopPage.waitForTimeout(250);

      if (await desktopPage.locator('aside[aria-label="侧边对话抽屉"]').isVisible().catch(() => false)) {
        await desktopPage.locator('button[aria-label="收起侧边对话"]').click();
        await desktopPage.locator('aside[aria-label="侧边对话抽屉"]').waitFor({ state: "hidden", timeout: 3_000 });
      }
      if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
        await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        await desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 5_000 });
      }
      if (!(await desktopPage.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
        await desktopPage.locator('button[title="展开右侧检查器"]').click();
        await desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
      }

      const diffToggle = desktopPage.locator('button[title="打开/关闭 Diff 审查"]');
      const browserToggle = desktopPage.locator('button[title="打开/关闭内置浏览器 / noVNC"]');
      const artifactPane = desktopPage.locator('section[aria-label="产物预览"]');
      const diffPane = desktopPage.locator('section[aria-label="Diff 审查"]');
      const browserPane = desktopPage.locator('section[aria-label="内置浏览器"]');

      await artifactPane.waitFor({ state: "visible", timeout: 5_000 });
      if ((await diffToggle.getAttribute("aria-pressed")) !== "false" || (await browserToggle.getAttribute("aria-pressed")) !== "false") {
        throw new Error("Artifacts 展示时 ± / 🌐 按钮 aria-pressed 应为 false");
      }

      const artifactSessionId = await desktopPage.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]'));
        const active = rows.find(
          (el) =>
            el.classList.contains("bg-active") ||
            (el instanceof HTMLElement && el.style.backgroundColor.includes("bg-active"))
        );
        return (active || rows[0])?.getAttribute("data-session-id") ?? null;
      });
      if (!artifactSessionId) {
        throw new Error("未找到当前含 Artifact 的会话 ID");
      }

      // 1) 单击 ± 一次关闭 Artifact 并打开 Diff，再单击 🌐 一次切到 Built-in Browser
      await diffToggle.click();
      await diffPane.waitFor({ state: "visible", timeout: 5_000 });
      if ((await artifactPane.isVisible().catch(() => false)) || (await diffToggle.getAttribute("aria-pressed")) !== "true") {
        throw new Error("单击 ± 未能一次切回 Diff Reviewer");
      }

      await browserToggle.click();
      await browserPane.waitFor({ state: "visible", timeout: 5_000 });
      if (
        (await diffPane.isVisible().catch(() => false)) ||
        (await browserToggle.getAttribute("aria-pressed")) !== "true" ||
        (await diffToggle.getAttribute("aria-pressed")) !== "false"
      ) {
        throw new Error("单击 🌐 未能正确互斥切换至 Built-in Browser");
      }

      // 2) Browser 打开状态下收到新 artifact.emitted -> 自动切至 Artifact 且无假高亮，单击 🌐 一次切回
      await sendPrompt(desktopPage, "[artifact] Verify mutex sync on emitted artifact");
      await artifactPane.waitFor({ state: "visible", timeout: 15_000 });
      await browserPane.waitFor({ state: "hidden", timeout: 5_000 });
      // Issue #75：跨回合再次发射 Architecture Summary，聊天徽章应为 (v1) / (v2)，版本下拉框应包含 v1 与 v2 且可回溯切换首版正文
      await desktopPage.waitForFunction(
        () => document.querySelectorAll('[data-pill-kind="artifact"]').length >= 2,
        undefined,
        { timeout: 10_000 }
      );
      const versionSelect = artifactPane.locator('[data-select-trigger="true"][aria-label="产物版本"]');
      const versionOptions = await readCustomOptions(desktopPage, versionSelect);
      const versionCheck = await desktopPage.evaluate((options) => {
        const pillTexts = Array.from(document.querySelectorAll('[data-pill-kind="artifact"]')).map((el) =>
          (el.textContent || "").trim()
        );
        const sel = document.querySelector('[data-select-trigger="true"][aria-label="产物版本"]');
        const selectedOption = sel ? (sel.textContent || "").trim() : null;
        const bodyText = document.querySelector('[data-testid="artifacts-preview-body"]')?.textContent || "";
        return { pillTexts, options, selectedOption, bodyText };
      }, versionOptions);
      if (
        !versionCheck.pillTexts.includes("Architecture Summary (v1)") ||
        !versionCheck.pillTexts.includes("Architecture Summary (v2)")
      ) {
        throw new Error(`跨回合 Artifact 聊天徽章版本应分别为 (v1) 与 (v2)，实际: ${JSON.stringify(versionCheck)}`);
      }
      if (
        versionCheck.selectedOption !== "v2" ||
        versionCheck.options.map((o) => o.label).join(",") !== "v1,v2"
      ) {
        throw new Error(`Artifact Version 下拉项或默认选中版本异常: ${JSON.stringify(versionCheck)}`);
      }
      if (!versionCheck.bodyText.includes("Verify mutex sync on emitted artifact")) {
        throw new Error(`默认选中 v2 时 Preview 正文应为第 2 版内容，实际: ${versionCheck.bodyText}`);
      }

      // 切换回 v1 检查 Preview 与 Code 视图内容同步切换，随后切回 v2
      await selectCustomOption(desktopPage, versionSelect, versionCheck.options[0].value);
      await desktopPage.waitForFunction(
        () =>
          (document.querySelector('[data-testid="artifacts-preview-body"]')?.textContent || "").includes(
            "Build [artifact] Produce architecture overview artifact"
          ),
        undefined,
        { timeout: 5_000 }
      );
      await artifactPane.getByRole("button", { name: "代码", exact: true }).click();
      const v1CodeText = (await artifactPane.locator('[data-testid="artifacts-preview-body"]').textContent()) || "";
      if (!v1CodeText.includes("Build [artifact] Produce architecture overview artifact")) {
        throw new Error(`切回 v1 后 Code 视图内容应为首版内容，实际: ${v1CodeText}`);
      }
      await artifactPane.getByRole("button", { name: "预览", exact: true }).click();
      await selectCustomOption(desktopPage, versionSelect, versionCheck.options[1].value);
      await desktopPage.waitForFunction(
        () =>
          (document.querySelector('[data-testid="artifacts-preview-body"]')?.textContent || "").includes(
            "Verify mutex sync on emitted artifact"
          ),
        undefined,
        { timeout: 5_000 }
      );

      await desktopPage.mouse.move(0, 0);
      await desktopPage
        .waitForFunction(
          () => {
            const diffBtn = document.querySelector('button[title="打开/关闭 Diff 审查"]');
            const browserBtn = document.querySelector('button[title="打开/关闭内置浏览器 / noVNC"]');
            return (
              diffBtn?.getAttribute("aria-pressed") === "false" &&
              browserBtn?.getAttribute("aria-pressed") === "false" &&
              getComputedStyle(diffBtn).backgroundColor === "rgba(0, 0, 0, 0)" &&
              getComputedStyle(browserBtn).backgroundColor === "rgba(0, 0, 0, 0)"
            );
          },
          undefined,
          { timeout: 3_000 }
        )
        .catch(() => {});
      const emittedBtnState = await desktopPage.evaluate(() => {
        const diffBtn = document.querySelector('button[title="打开/关闭 Diff 审查"]');
        const browserBtn = document.querySelector('button[title="打开/关闭内置浏览器 / noVNC"]');
        return {
          diffPressed: diffBtn?.getAttribute("aria-pressed"),
          browserPressed: browserBtn?.getAttribute("aria-pressed"),
          diffBg: diffBtn ? getComputedStyle(diffBtn).backgroundColor : null,
          browserBg: browserBtn ? getComputedStyle(browserBtn).backgroundColor : null
        };
      });
      if (
        emittedBtnState.diffPressed !== "false" ||
        emittedBtnState.browserPressed !== "false" ||
        emittedBtnState.diffBg !== "rgba(0, 0, 0, 0)" ||
        emittedBtnState.browserBg !== "rgba(0, 0, 0, 0)"
      ) {
        throw new Error(`artifact.emitted 后右侧按钮仍存在假高亮: ${JSON.stringify(emittedBtnState)}`);
      }
      const noFakeHighlightScreenshot = await snap(desktopPage, "14a-artifact-no-fake-highlight.png");

      await browserToggle.click();
      await browserPane.waitFor({ state: "visible", timeout: 5_000 });
      if (
        (await artifactPane.isVisible().catch(() => false)) ||
        (await browserToggle.getAttribute("aria-pressed")) !== "true"
      ) {
        throw new Error("artifact.emitted 后单击 🌐 一次未能切回 Built-in Browser");
      }

      // 3) 切换至空会话草稿态保留 Browser（不立即创建记录），再切回含 Artifact 会话 -> 无假高亮且单击 ± 一次切回 Diff
      const sessionRowsBeforeNew = await desktopPage
        .locator('aside[aria-label="左侧导航栏"] [data-session-id]')
        .count();
      await desktopPage.locator('aside[aria-label="左侧导航栏"]').getByRole("button", { name: "新建对话", exact: true }).click();
      await desktopPage.waitForFunction(
        (expected) =>
          document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === expected &&
          document.querySelectorAll('[data-message-role="user"]').length === 0,
        sessionRowsBeforeNew,
        { timeout: 8_000 }
      );
      await desktopPage.waitForTimeout(200);
      if (!(await browserPane.isVisible().catch(() => false)) || (await browserToggle.getAttribute("aria-pressed")) !== "true") {
        throw new Error("新建空会话后应保持 Built-in Browser 打开状态");
      }

      await desktopPage
        .locator(`aside[aria-label="左侧导航栏"] [data-session-id="${artifactSessionId}"] button`)
        .first()
        .click();
      await artifactPane.waitFor({ state: "visible", timeout: 8_000 });
      await browserPane.waitFor({ state: "hidden", timeout: 5_000 });
      const replayVersionLabels = (
        await readCustomOptions(desktopPage, artifactPane.locator('[data-select-trigger="true"][aria-label="产物版本"]'))
      ).map((o) => o.label);
      if (replayVersionLabels.map((s) => s.trim()).join(",") !== "v1,v2") {
        throw new Error(`selectSession 回放后 Artifact Version 下拉项应仍为 v1,v2，实际: ${JSON.stringify(replayVersionLabels)}`);
      }
      if (
        (await browserToggle.getAttribute("aria-pressed")) !== "false" ||
        (await diffToggle.getAttribute("aria-pressed")) !== "false"
      ) {
        throw new Error("selectSession 切换至含 Artifact 的会话后仍存在假高亮");
      }

      await diffToggle.click();
      await diffPane.waitFor({ state: "visible", timeout: 5_000 });
      if (
        (await artifactPane.isVisible().catch(() => false)) ||
        (await diffToggle.getAttribute("aria-pressed")) !== "true" ||
        (await browserToggle.getAttribute("aria-pressed")) !== "false"
      ) {
        throw new Error("selectSession 恢复 Artifact 后单击 ± 一次未能切回 Diff Reviewer");
      }

      const telemetry = await collectDomTelemetry(desktopPage);
      const screenshot = await snap(desktopPage, "14-artifact-panel-mutex-sync.png");
      return {
        screenshot,
        noFakeHighlightScreenshot,
        telemetry,
        emittedBtnState,
        artifactSessionId
      };
    });

    // 15. 用户已发附件胶囊展示（实时/回放一致、长文件名截断与 tooltip）与纯附件发送（点击发送 & Enter）（Issue #65）
    await runScenario(scenarios, "15-user-attachments-visible-and-send", async () => {
      const longDocName =
        "very-long-architecture-specification-document-v2-final-2026-audit.md";
      const assertUserAttachmentBubbles = async (phaseLabel) => {
        const result = await desktopPage.evaluate((expectedLongName) => {
          const rows = Array.from(document.querySelectorAll('[data-message-role="user"]'));
          return rows.map((row) => {
            const bubble = row.firstElementChild;
            const bubbleRect = bubble ? bubble.getBoundingClientRect() : null;
            const pCount = bubble ? bubble.querySelectorAll("p").length : -1;
            const textContent = Array.from(bubble?.querySelectorAll("p") ?? [])
              .map((p) => (p.textContent || "").trim())
              .join("\n");
            const pills = Array.from(
              row.querySelectorAll('[data-testid="user-message-attachments"] > [data-attachment-id]')
            ).map((pill) => {
              const pillRect = pill.getBoundingClientRect();
              const pillStyle = getComputedStyle(pill);
              const bubbleStyle = bubble ? getComputedStyle(bubble) : null;
              return {
                kind: pill.getAttribute("data-attachment-kind"),
                title: pill.getAttribute("title"),
                text: pill.querySelector("span.truncate")?.textContent?.trim() ?? "",
                fitsInBubble: Boolean(
                  bubbleRect &&
                    pillRect.width > 0 &&
                    pillRect.left >= bubbleRect.left - 0.5 &&
                    pillRect.right <= bubbleRect.right + 0.5
                ),
                distinctBgFromBubble: Boolean(
                  bubbleStyle && pillStyle.backgroundColor !== bubbleStyle.backgroundColor
                ),
                hasExpectedLongTitle: pill.getAttribute("title") === expectedLongName
              };
            });
            return { pCount, textContent, pills };
          });
        }, longDocName);

        if (result.length !== 3) {
          throw new Error(`${phaseLabel}: 期望 3 条用户消息气泡，实际=${result.length}: ${JSON.stringify(result)}`);
        }
        const [first, second, third] = result;
        if (
          first.pCount !== 0 ||
          first.pills.length !== 2 ||
          first.pills[0].title !== longDocName ||
          first.pills[1].title !== "ui-mockup-diagram.png" ||
          first.pills[1].kind !== "image" ||
          !first.pills.every((p) => p.fitsInBubble && p.distinctBgFromBubble)
        ) {
          throw new Error(`${phaseLabel}: 纯附件点击发送气泡校验失败: ${JSON.stringify(first)}`);
        }
        if (
          second.pCount !== 0 ||
          second.pills.length !== 1 ||
          second.pills[0].title !== "enter-only-check.txt" ||
          !second.pills[0].fitsInBubble ||
          !second.pills[0].distinctBgFromBubble
        ) {
          throw new Error(`${phaseLabel}: 纯附件 Enter 发送气泡校验失败: ${JSON.stringify(second)}`);
        }
        if (
          third.pCount === 0 ||
          !third.textContent.includes("Please review the attached flow diagram") ||
          third.pills.length !== 1 ||
          third.pills[0].title !== "annotated-flow.png" ||
          third.pills[0].kind !== "image" ||
          !third.pills[0].fitsInBubble ||
          !third.pills[0].distinctBgFromBubble
        ) {
          throw new Error(`${phaseLabel}: 文本+附件气泡校验失败: ${JSON.stringify(third)}`);
        }
        return result;
      };

      try {
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        await desktopPage.waitForTimeout(200);
        const diffToggle = desktopPage.locator('button[title="打开/关闭 Diff 审查"]');
        if ((await diffToggle.getAttribute("aria-pressed")) === "true") {
          await diffToggle.click();
        }
        const beforeNewRows = await desktopPage
          .locator('aside[aria-label="左侧导航栏"] [data-session-id]')
          .count();
        await desktopPage
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await desktopPage.waitForFunction(
          (expected) =>
            document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === expected &&
            document.querySelectorAll('[data-message-role="user"]').length === 0,
          beforeNewRows,
          { timeout: 10_000 }
        );
        await desktopPage.waitForTimeout(150);

        const fileInput = desktopPage.locator('input[aria-label="上传文件或图片"]');
        const attachBar = desktopPage.locator('[data-testid="composer-attachments-bar"]');
        const sendBtn = desktopPage.locator('button[aria-label="发送消息"]');
        const textarea = desktopPage.locator('textarea[placeholder="输入 / 查看快捷命令"]');

        // 1) 上传文件与图片但不输入文字，校验 Send 按钮解锁并点击发送（发送后才创建会话 +1）
        await fileInput.setInputFiles([
          {
            name: longDocName,
            mimeType: "text/markdown",
            buffer: Buffer.from("# Architecture Spec\n\nDetails for attachment visibility.\n", "utf8")
          },
          {
            name: "ui-mockup-diagram.png",
            mimeType: "image/png",
            buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])
          }
        ]);
        await attachBar.getByText(longDocName, { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
        await attachBar.getByText("ui-mockup-diagram.png", { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
        if ((await textarea.inputValue()) !== "" || (await sendBtn.isDisabled())) {
          throw new Error("仅挂载附件且输入框为空时发送消息按钮应可用");
        }
        await sendBtn.click();
        await desktopPage.waitForFunction(
          (expectedRows) =>
            document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === expectedRows &&
            document.querySelectorAll('[data-message-role="user"]').length === 1 &&
            document.querySelectorAll('[data-message-role="assistant"]').length === 1,
          beforeNewRows + 1,
          { timeout: 15_000 }
        );
        await desktopPage.locator('text=Deterministic Mock Agent').first().waitFor({ state: "visible", timeout: 10_000 });

        // 2) 再挂载单个文件且不输入文字，直接按 Enter 提交
        await fileInput.setInputFiles([
          {
            name: "enter-only-check.txt",
            mimeType: "text/plain",
            buffer: Buffer.from("Attachment submitted via Enter key", "utf8")
          }
        ]);
        await attachBar.getByText("enter-only-check.txt", { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
        await textarea.focus();
        await textarea.press("Enter");
        await desktopPage.waitForFunction(
          () =>
            document.querySelectorAll('[data-message-role="user"]').length === 2 &&
            document.querySelectorAll('[data-message-role="assistant"]').length === 2,
          undefined,
          { timeout: 15_000 }
        );

        // 3) 上传图片并附带正文发送
        await fileInput.setInputFiles([
          {
            name: "annotated-flow.png",
            mimeType: "image/png",
            buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])
          }
        ]);
        await attachBar.getByText("annotated-flow.png", { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
        await textarea.fill("Please review the attached flow diagram");
        await sendBtn.click();
        await desktopPage.waitForFunction(
          () =>
            document.querySelectorAll('[data-message-role="user"]').length === 3 &&
            document.querySelectorAll('[data-message-role="assistant"]').length === 3,
          undefined,
          { timeout: 15_000 }
        );
        await desktopPage.waitForTimeout(300);

        const realtimeBubbles = await assertUserAttachmentBubbles("realtime");
        const lightTelemetry = await collectDomTelemetry(desktopPage);
        if (lightTelemetry.horizontalOverflowPx > 0 || lightTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`浅色 1440px 用户附件气泡遥测异常: ${JSON.stringify(lightTelemetry)}`);
        }
        const screenshot = await snap(desktopPage, "15a-user-attachments-light.png");

        // 4) 刷新页面触发历史事件回放，验证附件胶囊与空段落行为完全一致
        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await desktopPage.waitForFunction(
          () => document.querySelectorAll('[data-message-role="user"]').length === 3,
          undefined,
          { timeout: 15_000 }
        );
        await desktopPage.waitForTimeout(250);
        const replayBubbles = await assertUserAttachmentBubbles("replay");

        // 5) 切换深色主题 + 1024x768 紧凑视口验证对比度与防溢出
        await desktopPage.locator('button[title="切换到深色主题"]').click();
        await desktopPage.setViewportSize({ width: 1024, height: 768 });
        await desktopPage.waitForTimeout(250);
        const darkBubbles = await assertUserAttachmentBubbles("dark-1024");
        const darkCompactTelemetry = await collectDomTelemetry(desktopPage);
        if (
          !darkCompactTelemetry.darkTheme ||
          darkCompactTelemetry.horizontalOverflowPx > 0 ||
          darkCompactTelemetry.unlabeledVisibleButtonsCount > 0
        ) {
          throw new Error(`深色 1024px 用户附件气泡遥测异常: ${JSON.stringify(darkCompactTelemetry)}`);
        }
        const darkScreenshot = await snap(desktopPage, "15b-user-attachments-dark-1024.png");

        return {
          screenshot,
          darkScreenshot,
          telemetry: lightTelemetry,
          darkCompactTelemetry,
          realtimeBubbles,
          replayBubbles,
          darkBubbles
        };
      } finally {
        const lightSwitch = desktopPage.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click().catch(() => {});
        }
        await desktopPage.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 15c. Desktop 本地自定义供应商直连校验（不经过中控）
    await runScenario(scenarios, "15c-desktop-local-custom-provider-direct", async () => {
      const httpMod = await import("node:http");
      const directHits = [];
      const directServer = httpMod.default.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          directHits.push({ method: req.method, url: req.url, headers: { ...req.headers } });
          if (req.method === "GET" && req.url?.includes("/models")) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ data: [{ id: "desktop-direct-e2e", owned_by: "local" }] }));
            return;
          }
          let isStream = false;
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            isStream = Boolean(parsed?.stream);
          } catch {
            isStream = false;
          }
          if (isStream) {
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.write(
              `data: ${JSON.stringify({
                id: "chatcmpl-desktop-direct",
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: "desktop-direct-e2e",
                choices: [
                  {
                    index: 0,
                    delta: { role: "assistant", content: "Direct response from local custom provider!" },
                    finish_reason: null
                  }
                ]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: "chatcmpl-desktop-direct",
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: "desktop-direct-e2e",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
              })}\n\n`
            );
            res.end("data: [DONE]\n\n");
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "chatcmpl-desktop-direct",
              object: "chat.completion",
              created: Math.floor(Date.now() / 1000),
              model: "desktop-direct-e2e",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "Direct response from local custom provider!" },
                  finish_reason: "stop"
                }
              ],
              usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 }
            })
          );
        });
      });
      await new Promise((resolve) => directServer.listen(0, "127.0.0.1", resolve));
      const directPort = directServer.address().port;
      const directBaseUrl = `http://127.0.0.1:${directPort}/v1`;

      const beforeLogsRes = await fetch(`${controlPlaneUrl}/api/admin/usage/logs?limit=100`, {
        headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
      });
      const beforeLogsCount = ((await beforeLogsRes.json()).items ?? []).length;

      try {
        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
          await desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 5_000 });
        }
        await desktopPage.locator('button[title="设置"]').click();
        const dialog = desktopPage.locator('div[role="dialog"][aria-label="设置"]');
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByTestId("settings-nav-providers").click();
        await dialog.locator('[data-testid="local-custom-providers-section"]').waitFor({ state: "visible", timeout: 5_000 });

        await dialog.locator('button:has-text("添加自定义供应商")').click();
        await selectCustomOption(
          desktopPage,
          dialog.locator('[data-select-trigger="true"][aria-label="自定义供应商协议类型"]'),
          "openai"
        );
        await dialog.locator('input[aria-label="自定义供应商名称"]').fill("Local Direct Stub");
        await dialog.locator('input[aria-label="自定义供应商 Base URL"]').fill(directBaseUrl);
        await dialog.locator('input[aria-label="自定义供应商 API Key"]').fill("sk-desktop-direct-123");
        await dialog.locator('button:has-text("保存并获取模型")').click();

        const modelCheckbox = dialog.locator('input[aria-label="启用自定义模型 desktop-direct-e2e"]');
        await modelCheckbox.waitFor({ state: "visible", timeout: 10_000 });
        if (!(await modelCheckbox.isChecked())) {
          await modelCheckbox.click();
        }
        const localProvCard = dialog.locator('[data-testid^="local-provider-"]', { hasText: "Local Direct Stub" }).first();
        const useBtn = localProvCard.getByRole("button", { name: "使用", exact: true });
        await useBtn.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
        if (await useBtn.isVisible().catch(() => false)) {
          await useBtn.click();
        }
        await localProvCard.locator('text=使用中').waitFor({ state: "visible", timeout: 5_000 });

        // 2) 配置仅引用环境变量 apiKeyEnv 的本地自定义供应商（不落盘明文密钥）
        await dialog.locator('button:has-text("添加自定义供应商")').click();
        await selectCustomOption(
          desktopPage,
          dialog.locator('[data-select-trigger="true"][aria-label="自定义供应商协议类型"]'),
          "openai"
        );
        await dialog.locator('input[aria-label="自定义供应商名称"]').fill("Local Env Stub");
        await dialog.locator('input[aria-label="自定义供应商 Base URL"]').fill(directBaseUrl);
        await dialog.getByRole("radio", { name: /环境变量/ }).click();
        await dialog.locator('input[aria-label="自定义供应商环境变量名"]').fill("TH_E2E_LOCAL_API_KEY");
        await dialog.locator('button:has-text("保存并获取模型")').click();

        const envProvCard = dialog.locator('[data-testid^="local-provider-"]', { hasText: "Local Env Stub" }).first();
        await envProvCard.waitFor({ state: "visible", timeout: 8_000 });
        await envProvCard.getByText("env:TH_E2E_LOCAL_API_KEY", { exact: true }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        const envModelCheckbox = envProvCard.locator('input[aria-label="启用自定义模型 desktop-direct-e2e"]');
        await envModelCheckbox.waitFor({ state: "visible", timeout: 10_000 });
        if (!(await envModelCheckbox.isChecked())) {
          await envModelCheckbox.click();
        }
        const envUseBtn = envProvCard.getByRole("button", { name: "使用", exact: true });
        await envUseBtn.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
        if (await envUseBtn.isVisible().catch(() => false)) {
          await envUseBtn.click();
        }
        await envProvCard.locator('text=使用中').waitFor({ state: "visible", timeout: 5_000 });

        // 验证本地持久化 settings 中不包含环境变量密钥明文
        const settingsCheckRes = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: "check-env-prov-104", method: "settings.get", params: {} })
        });
        const settingsCheckJson = await settingsCheckRes.json();
        const envProviderPersisted = (settingsCheckJson?.result?.providers ?? []).find(
          (p) => p.name === "Local Env Stub"
        );
        if (!envProviderPersisted || envProviderPersisted.apiKey || envProviderPersisted.apiKeyEnv !== "TH_E2E_LOCAL_API_KEY") {
          throw new Error(`apiKeyEnv 供应商持久化校验失败: ${JSON.stringify(envProviderPersisted)}`);
        }
        if (JSON.stringify(envProviderPersisted).includes("sk-e2e-local-env-104")) {
          throw new Error("apiKeyEnv 供应商配置中意外包含明文环境变量值");
        }

        // 验证带 env:* 徽章时操作栏稳定保持右上角对齐，不整体挤落至第二行左侧
        const localHeaderBox = await localProvCard.locator('[data-testid="provider-card-header"]').boundingBox();
        const localActionsBox = await localProvCard.locator('[data-testid="provider-card-actions"]').boundingBox();
        const envHeaderBox = await envProvCard.locator('[data-testid="provider-card-header"]').boundingBox();
        const envActionsBox = await envProvCard.locator('[data-testid="provider-card-actions"]').boundingBox();
        if (!localHeaderBox || !localActionsBox || !envHeaderBox || !envActionsBox) {
          throw new Error("无法获取本地供应商卡片头部或操作栏边界框");
        }
        if (Math.abs(envActionsBox.y - envHeaderBox.y) > 10) {
          throw new Error(`Local Env Stub 操作栏未锚定头部首行右上角: headerY=${envHeaderBox.y}, actionsY=${envActionsBox.y}`);
        }
        if (
          Math.abs(
            envActionsBox.x + envActionsBox.width - (localActionsBox.x + localActionsBox.width)
          ) > 6
        ) {
          throw new Error(
            `Local Env Stub 操作栏右边缘未与 Local Direct Stub 对齐: envRight=${envActionsBox.x + envActionsBox.width}, localRight=${localActionsBox.x + localActionsBox.width}`
          );
        }

        const screenshot = await snap(desktopPage, "15c-desktop-local-custom-provider.png");

        // 1024px 紧凑视口下也应无水平溢出且操作栏仍保持右侧锚定
        await desktopPage.setViewportSize({ width: 1024, height: 768 });
        await desktopPage.waitForTimeout(120);
        const compactTelemetry15c = await collectDomTelemetry(desktopPage);
        if (compactTelemetry15c.horizontalOverflowPx > 0) {
          throw new Error(`15c 1024px 紧凑视口下本地供应商弹窗存在水平溢出: ${JSON.stringify(compactTelemetry15c)}`);
        }
        const envCompactHeaderBox = await envProvCard.locator('[data-testid="provider-card-header"]').boundingBox();
        const envCompactActionsBox = await envProvCard.locator('[data-testid="provider-card-actions"]').boundingBox();
        if (
          !envCompactHeaderBox ||
          !envCompactActionsBox ||
          Math.abs(envCompactActionsBox.y - envCompactHeaderBox.y) > 10
        ) {
          throw new Error("1024px 紧凑视口下 Local Env Stub 操作栏未保持右上角首行对齐");
        }
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        await desktopPage.waitForTimeout(120);

        await closeAnyModal(desktopPage);
        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          const expandBtn = desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true });
          if (await expandBtn.isVisible().catch(() => false)) {
            await expandBtn.click();
            await desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 5_000 });
          }
        }

        // 点击 New 进入空草稿态并发送消息，验证请求经 apiKeyEnv 直接命中本地直连上游而非中控网关
        const beforeCount15c = await desktopPage
          .locator('aside[aria-label="左侧导航栏"] [data-session-id]')
          .count();
        await desktopPage.locator('aside[aria-label="左侧导航栏"]').getByRole("button", { name: "新建对话", exact: true }).click();
        await desktopPage.waitForFunction(
          (expected) =>
            document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === expected &&
            document.querySelectorAll('[data-message-role="user"]').length === 0,
          beforeCount15c,
          { timeout: 10_000 }
        );
        await sendPrompt(desktopPage, "Verify desktop env local custom provider");
        await desktopPage.locator('text=Direct response from local custom provider!').waitFor({ state: "visible", timeout: 15_000 });
        await desktopPage.waitForFunction(
          (expected) =>
            document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === expected,
          beforeCount15c + 1,
          { timeout: 10_000 }
        );

        const afterLogsRes = await fetch(`${controlPlaneUrl}/api/admin/usage/logs?limit=100`, {
          headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
        });
        const afterLogsCount = ((await afterLogsRes.json()).items ?? []).length;

        const chatHits = directHits.filter((h) => h.url?.includes("/chat/completions"));
        const envChatHit = chatHits.find((h) => h.headers.authorization === "Bearer sk-e2e-local-env-104");
        if (!envChatHit) {
          throw new Error(`本地 apiKeyEnv 直连供应商未收到携带环境变量密钥的对话请求: ${JSON.stringify(directHits)}`);
        }
        if (envChatHit.headers["x-harness-session-id"]) {
          throw new Error(`本地直连请求头异常: ${JSON.stringify(envChatHit.headers)}`);
        }
        if (afterLogsCount !== beforeLogsCount) {
          throw new Error(`Desktop 本地自定义模型不应经过中控，但中控新增了 ${afterLogsCount - beforeLogsCount} 条 usage 日志`);
        }

        const telemetry = await collectDomTelemetry(desktopPage);
        return { screenshot, telemetry, directHitsCount: directHits.length };
      } finally {
        await desktopPage.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click().catch(() => {});
        }
        await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "cleanup-local-prov",
            method: "settings.update",
            params: { providers: [], models: [], activeModelId: "" }
          })
        }).catch(() => {});
        await new Promise((resolve) => directServer.close(() => resolve()));
      }
    });

    // 15d. 右侧栏 Environment Presets 命名保存、持久化回显、一键应用与删除闭环（Issue #70）
    await runScenario(scenarios, "15d-right-inspector-environment-presets", async () => {
      const rpcCallServer = async (id, method, params) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        return res.json();
      };
      const seededMcp = [
        {
          id: "preset-e2e-docs",
          name: "Preset Docs",
          description: "E2E Preset Connector",
          transport: "stdio",
          command: "npx",
          args: [],
          enabled: true
        }
      ];

      try {
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        await rpcCallServer("seed-mcp-70", "settings.update", { mcpServers: seededMcp });
        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await desktopPage.waitForFunction(
          () =>
            document
              .querySelector('[data-testid="context-ring-gauge"]')
              ?.getAttribute("aria-label")
              ?.startsWith("上下文："),
          undefined,
          { timeout: 15_000 }
        );
        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        await desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 10_000 });
        const resetLightSwitch = desktopPage.locator('button[title="切换到浅色主题"]');
        if (await resetLightSwitch.isVisible().catch(() => false)) {
          await resetLightSwitch.click();
          await desktopPage.waitForTimeout(150);
        }

        const expandRight = desktopPage.getByRole("button", { name: "展开右侧检查器", exact: true });
        if (await expandRight.isVisible().catch(() => false)) {
          await expandRight.click();
        }
        const rightSidebar = desktopPage.locator('aside[aria-label="右侧检查器"]');
        await rightSidebar.waitFor({ state: "visible", timeout: 8_000 });

        // 1) 点击 Save 弹出可编辑命名框，Esc 取消不落库
        await rightSidebar.getByRole("button", { name: "保存", exact: true }).click();
        const presetInput = rightSidebar.locator('input[aria-label="预设名称"]');
        await presetInput.waitFor({ state: "visible", timeout: 5_000 });
        const prefilledName = await presetInput.inputValue();
        if (!prefilledName.trim()) {
          throw new Error("Save 预设名称框未默认回填工作区目录名");
        }
        await presetInput.press("Escape");
        if ((await presetInput.count()) !== 0) {
          throw new Error("按 Esc 后预设命名输入框未关闭");
        }

        // 2) 保存第一个预设 "Frontend Review" (auto + Preset Docs enabled)
        await rightSidebar.getByRole("button", { name: "保存", exact: true }).click();
        await presetInput.fill("Frontend Review");
        await presetInput.press("Enter");

        const presetsList = rightSidebar.locator('[data-testid="environment-presets-list"]');
        await presetsList.waitFor({ state: "visible", timeout: 8_000 });
        const applyFrontendBtn = presetsList.getByRole("button", { name: "应用预设 Frontend Review", exact: true });
        await applyFrontendBtn.waitFor({ state: "visible", timeout: 5_000 });

        // 3) 切换权限模式为 plan 并关闭 Preset Docs，再保存第二个预设 "Strict Audit"
        const permSelect = desktopPage.locator('[data-select-trigger="true"][aria-label="执行权限模式"]');
        await selectCustomOption(desktopPage, permSelect, "plan");
        const mcpToggle = rightSidebar.getByTestId("inspector-mcp-toggle");
        if ((await mcpToggle.getAttribute("aria-expanded")) !== "true") {
          await mcpToggle.click();
        }
        await rightSidebar.getByRole("button", { name: "切换连接器 Preset Docs", exact: true }).click();
        await rightSidebar.getByText("关闭", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });

        await rightSidebar.getByRole("button", { name: "保存", exact: true }).click();
        await rightSidebar.locator('input[aria-label="预设名称"]').fill("Strict Audit");
        await rightSidebar.getByRole("button", { name: "确认保存预设", exact: true }).click();
        const applyStrictBtn = presetsList.getByRole("button", { name: "应用预设 Strict Audit", exact: true });
        await applyStrictBtn.waitFor({ state: "visible", timeout: 5_000 });

        // 4) 页面刷新校验 preset.list 持久化回显
        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await desktopPage.waitForFunction(
          () => {
            const ctxReady = document
              .querySelector('[data-testid="context-ring-gauge"]')
              ?.getAttribute("aria-label")
              ?.startsWith("上下文：");
            const sel = document.querySelector('[data-select-trigger="true"][aria-label="执行权限模式"]');
            return Boolean(ctxReady && sel && sel.getAttribute("data-value") === "plan");
          },
          undefined,
          { timeout: 15_000 }
        );
        await rightSidebar.waitFor({ state: "visible", timeout: 10_000 });
        if ((await mcpToggle.getAttribute("aria-expanded")) !== "true") {
          await mcpToggle.click();
        }
        await applyFrontendBtn.waitFor({ state: "visible", timeout: 8_000 });
        await applyStrictBtn.waitFor({ state: "visible", timeout: 8_000 });

        // 5) 点击应用 "Frontend Review"，校验恢复 permissionMode=auto 与 Preset Docs=Active
        await applyFrontendBtn.click();
        await desktopPage.waitForFunction(
          () => {
            const sel = document.querySelector('[data-select-trigger="true"][aria-label="执行权限模式"]');
            return sel && sel.getAttribute("data-value") === "auto";
          },
          undefined,
          { timeout: 8_000 }
        );
        await rightSidebar.locator('button[aria-label="切换连接器 Preset Docs"]').getByText("已启用").waitFor({
          state: "visible",
          timeout: 8_000
        });

        const lightToastCheck = await assertToastSafeArea(desktopPage, "15d-env-presets-light");
        const lightTelemetry = await collectDomTelemetry(desktopPage);
        if (lightTelemetry.horizontalOverflowPx > 0 || lightTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`浅色 Environment Presets 遥测异常: ${JSON.stringify(lightTelemetry)}`);
        }
        const screenshot = await snap(desktopPage, "15d-env-presets-light.png");

        // 6) 验证重命名预设与覆盖更新预设，以及从新建会话入口直接选用预设 (#104)
        await presetsList.getByRole("button", { name: "重命名预设 Frontend Review", exact: true }).click();
        const renamePresetInput = presetsList.locator('input[aria-label="重命名预设输入框"]');
        await renamePresetInput.waitFor({ state: "visible", timeout: 5_000 });
        await renamePresetInput.fill("Frontend Renamed");
        await renamePresetInput.press("Enter");
        const applyRenamedBtn = presetsList.getByRole("button", { name: "应用预设 Frontend Renamed", exact: true });
        await applyRenamedBtn.waitFor({ state: "visible", timeout: 5_000 });

        await selectCustomOption(desktopPage, permSelect, "plan");
        await presetsList.getByRole("button", { name: "更新预设 Frontend Renamed", exact: true }).click();
        await desktopPage.waitForTimeout(200);
        await selectCustomOption(desktopPage, permSelect, "auto");
        await applyRenamedBtn.click();
        await desktopPage.waitForFunction(
          () => {
            const sel = document.querySelector('[data-select-trigger="true"][aria-label="执行权限模式"]');
            return sel && sel.getAttribute("data-value") === "plan";
          },
          undefined,
          { timeout: 8_000 }
        );

        const leftSidebar15d = desktopPage.locator('aside[aria-label="左侧导航栏"]');
        const beforeSessionCount15d = await leftSidebar15d.locator("[data-session-id]").count();
        await leftSidebar15d.getByRole("button", { name: "从环境预设新建对话", exact: true }).click();
        const newPresetMenu = desktopPage.getByRole("menu", { name: "新建对话预设列表" });
        await newPresetMenu.waitFor({ state: "visible", timeout: 5_000 });
        await newPresetMenu.getByRole("menuitem", { name: "使用预设 Frontend Renamed 新建对话", exact: true }).click();
        await desktopPage.waitForFunction(
          (expected) => {
            const count = document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length;
            const sel = document.querySelector('[data-select-trigger="true"][aria-label="执行权限模式"]');
            return count === expected && sel && sel.getAttribute("data-value") === "plan";
          },
          beforeSessionCount15d,
          { timeout: 10_000 }
        );

        // 7) 切换深色主题检查视觉材质与防溢出
        await desktopPage.locator('button[title="切换到深色主题"]').click();
        await desktopPage.waitForTimeout(200);
        if (!(await desktopPage.getByTestId("workbench-toast").isVisible().catch(() => false))) {
          await applyRenamedBtn.click();
        }
        const darkToastCheck = await assertToastSafeArea(desktopPage, "15e-env-presets-dark");
        const darkTelemetry = await collectDomTelemetry(desktopPage);
        if (!darkTelemetry.darkTheme || darkTelemetry.horizontalOverflowPx > 0 || darkTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`深色 Environment Presets 遥测异常: ${JSON.stringify(darkTelemetry)}`);
        }
        const darkScreenshot = await snap(desktopPage, "15e-env-presets-dark.png");

        // 8) 删除两个预设并刷新确认已彻底删除
        await presetsList.getByRole("button", { name: "删除预设 Strict Audit", exact: true }).click();
        await applyStrictBtn.waitFor({ state: "hidden", timeout: 8_000 });
        await presetsList.getByRole("button", { name: "删除预设 Frontend Renamed", exact: true }).click();
        await presetsList.waitFor({ state: "hidden", timeout: 8_000 });

        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await rightSidebar.waitFor({ state: "visible", timeout: 10_000 });
        if ((await presetsList.count()) !== 0) {
          throw new Error("删除预设并刷新后 presets 列表仍存在残留条目");
        }

        return { screenshot, darkScreenshot, telemetry: lightTelemetry, darkTelemetry, lightToastCheck, darkToastCheck };
      } finally {
        const lightSwitch = desktopPage.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click().catch(() => {});
        }
        const presetListRes = await rpcCallServer("cleanup-preset-list", "preset.list", {}).catch(() => null);
        if (Array.isArray(presetListRes?.result)) {
          for (const p of presetListRes.result) {
            await rpcCallServer(`cleanup-preset-${p.id}`, "preset.delete", { id: p.id }).catch(() => {});
          }
        }
        await rpcCallServer("cleanup-mcp-70", "settings.update", { mcpServers: [] }).catch(() => {});
      }
    });

    await runScenario(scenarios, "15e-agents-skills-discovery", async () => {
      const rpcCall = async (method, params = {}) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: `15e-${method}`, method, params })
        });
        return res.json();
      };

      const envRes = await rpcCall("workspace.env");
      const activeRoot = envRes?.result?.activeRoot;
      if (!activeRoot) {
        throw new Error(`无法获取 workspace.env activeRoot: ${JSON.stringify(envRes)}`);
      }

      const agentsRoot = path.join(activeRoot, ".agents");
      const e2eSkillDir = path.join(agentsRoot, "skills", "e2e-agent-skill");
      await fs.promises.mkdir(e2eSkillDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(e2eSkillDir, "SKILL.md"),
        [
          "---",
          "name: e2e-agent-skill",
          "description: >-",
          "  Workspace .agents/skills discovery verification skill",
          "  for Issue 81 E2E coverage.",
          "---",
          "",
          "# E2E Agent Skill",
          "Verify .agents/skills discovery and Customize display."
        ].join("\n"),
        "utf8"
      );

      try {
        const skillsRes = await rpcCall("skills.list");
        const listed = skillsRes?.result ?? [];
        const target = listed.find((s) => s.id === "e2e-agent-skill");
        if (
          !target ||
          !String(target.description).includes("Workspace .agents/skills discovery verification skill")
        ) {
          throw new Error(`skills.list 未正确发现工作区 .agents/skills 技能: ${JSON.stringify(listed)}`);
        }
        const expectedCount = String(listed.length);

        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await desktopPage.waitForFunction(
          () =>
            document
              .querySelector('[data-testid="context-ring-gauge"]')
              ?.getAttribute("aria-label")
              ?.startsWith("上下文："),
          undefined,
          { timeout: 15_000 }
        );

        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
          await desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 5_000 });
        }
        await desktopPage.locator('aside[aria-label="左侧导航栏"] [data-session-id]').first().waitFor({
          state: "visible",
          timeout: 10_000
        });
        if (!(await desktopPage.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          await desktopPage.locator('button[title="展开右侧检查器"]').click();
          await desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
        }

        const beforeCount15eSkills = await desktopPage
          .locator('aside[aria-label="左侧导航栏"] [data-session-id]')
          .count();
        const newBtn = desktopPage
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true });
        await newBtn.waitFor({ state: "visible", timeout: 5_000 });
        await newBtn.click();
        await desktopPage.waitForFunction(
          (expected) =>
            document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === expected &&
            document.querySelectorAll('[data-message-role="user"]').length === 0 &&
            Boolean(
              document
                .querySelector('[data-testid="context-ring-gauge"]')
                ?.getAttribute("aria-label")
                ?.startsWith("上下文：")
            ),
          beforeCount15eSkills,
          { timeout: 10_000 }
        );

        const inspector = desktopPage.locator('aside[aria-label="右侧检查器"]');
        const ctxToggle15e = inspector.locator('[data-testid="inspector-context-toggle"]');
        await ctxToggle15e.waitFor({ state: "visible", timeout: 5_000 });
        if ((await ctxToggle15e.getAttribute("aria-expanded")) !== "true") {
          await ctxToggle15e.click();
        }

        await desktopPage.waitForFunction(
          (exp) => {
            const buttons = Array.from(
              document.querySelectorAll('aside[aria-label="右侧检查器"] button')
            );
            const skillsBtn = buttons.find((b) =>
              Array.from(b.querySelectorAll("span")).some((s) => s.textContent?.trim() === "Skills")
            );
            if (!skillsBtn) return false;
            const badge = skillsBtn.querySelector(":scope > span:last-child");
            return badge?.textContent?.trim() === exp;
          },
          expectedCount,
          { timeout: 10_000 }
        );

        const inspectorSkillsBtn = inspector
          .locator("button")
          .filter({ has: desktopPage.locator('span:text-is("Skills")') })
          .first();
        const expanded = await inspectorSkillsBtn.getAttribute("aria-expanded");
        if (expanded !== "true") {
          await inspectorSkillsBtn.click();
        }
        await inspector.locator(':text("e2e-agent-skill")').first().waitFor({ state: "visible", timeout: 5_000 });

        await desktopPage.locator('aside[aria-label="左侧导航栏"] button:has-text("自定义")').first().click();
        const dialog = desktopPage
          .locator('[role="dialog"]')
          .filter({ hasText: `已发现 Skills（${expectedCount}）` })
          .first();
        await dialog.waitFor({ state: "visible", timeout: 8_000 });
        const dialogText = await dialog.innerText();
        if (!dialogText.includes("e2e-agent-skill") || !dialogText.includes("Issue 81 E2E coverage")) {
          throw new Error(`Customize 弹窗未显示 .agents/skills 技能详情: ${dialogText}`);
        }

        const screenshot = await snap(desktopPage, "15e-agents-skills-discovery.png");
        const closeBtn = dialog.locator('button[aria-label="关闭弹窗"], button:has-text("关闭")').first();
        if (await closeBtn.isVisible().catch(() => false)) {
          await closeBtn.click();
        } else {
          await desktopPage.keyboard.press("Escape");
        }
        await dialog.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {});

        const telemetry = await collectDomTelemetry(desktopPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15e-agents-skills-discovery 遥测异常: ${JSON.stringify(telemetry)}`);
        }
        return { screenshot, telemetry, discoveredCount: listed.length };
      } finally {
        await fs.promises.rm(agentsRoot, { recursive: true, force: true }).catch(() => {});
      }
    });

    // 15f. Desktop 外观与交互偏好（字号/主题三态/Ctrl+Enter/IME）、异步通知与防休眠闭环（Issue #97）
    await runScenario(scenarios, "15f-desktop-appearance-notifications-sleep", async () => {
      try {
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        await desktopPage.waitForTimeout(200);
        const lightSwitch = desktopPage.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click();
          await desktopPage.waitForTimeout(150);
        }

        // 先发起一轮普通对话，确保页面上存在助手正文字体节点用于字号实测
        await sendPrompt(desktopPage, "Verify typography scaling and ctrl-enter shortcut");
        await desktopPage.locator("text=Deterministic Mock Agent").first().waitFor({ state: "visible", timeout: 15_000 });

        const beforeFontPx = await desktopPage.evaluate(() => {
          const el = document.querySelector('[data-testid="editorial-prose-block"]');
          return el ? parseFloat(getComputedStyle(el).fontSize) : 0;
        });

        await desktopPage.locator('button[title="设置"]').click();
        const dialog = desktopPage.locator('div[role="dialog"][aria-label="设置"]');
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        const appearance = dialog.locator('[data-testid="settings-appearance-section"]');
        await appearance.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await appearance.waitFor({ state: "visible", timeout: 5_000 });

        // Desktop 端必须渲染防休眠开关
        await appearance.getByTestId("desktop-prevent-sleep-row").waitFor({ state: "visible", timeout: 5_000 });

        // 切换字号为 大 (16px)，发送键为 Ctrl+Enter，并校验主题随系统三态按钮
        await appearance.getByTestId("font-size-option-lg").click();
        await appearance.getByTestId("send-shortcut-option-ctrl_enter").click();
        await desktopPage.waitForTimeout(150);

        const afterFontPx = await desktopPage.evaluate(() => {
          const el = document.querySelector('[data-testid="editorial-prose-block"]');
          return {
            fontSize: el ? parseFloat(getComputedStyle(el).fontSize) : 0,
            cssScale: document.documentElement.style.getPropertyValue("--prose-font-scale")
          };
        });
        if (afterFontPx.cssScale !== "1" || !(afterFontPx.fontSize > beforeFontPx)) {
          throw new Error(`正文字号缩放未生效: before=${beforeFontPx}, after=${JSON.stringify(afterFontPx)}`);
        }

        const lightShot = await snap(desktopPage, "15f-desktop-appearance-light.png");

        // 切深色主题校验 Appearance 区域双主题对比度
        await appearance.getByTestId("theme-option-dark").click();
        await desktopPage.waitForTimeout(200);
        const darkShot = await snap(desktopPage, "15g-desktop-appearance-dark.png");
        await appearance.getByTestId("theme-option-light").click();
        await closeAnyModal(desktopPage);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });

        // 重载页面验证 fontSizePreset=lg 与 sendShortcut=ctrl_enter 持久化生效
        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await desktopPage.waitForFunction(
          () =>
            document
              .querySelector('[data-testid="context-ring-gauge"]')
              ?.getAttribute("aria-label")
              ?.startsWith("上下文："),
          undefined,
          { timeout: 15_000 }
        );
        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        await desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 10_000 });
        const sendBtnTitleAfterReload = (await desktopPage.getByRole("button", { name: "发送消息" }).getAttribute("title")) || "";
        const persistedScale = await desktopPage.evaluate(() => ({
          scale: document.documentElement.style.getPropertyValue("--prose-font-scale"),
          shortcut: document.querySelector('[data-testid="composer-input"]')?.getAttribute("data-send-shortcut")
        }));
        if (!sendBtnTitleAfterReload.includes("Ctrl+Enter") || persistedScale.scale !== "1" || persistedScale.shortcut !== "ctrl_enter") {
          throw new Error(`刷新后外观/快捷键偏好未持久化: ${JSON.stringify({ sendBtnTitleAfterReload, persistedScale })}`);
        }

        // 在 Ctrl+Enter 模式下：普通 Enter 换行不发送；IME 组合态回车不发送；Ctrl+Enter 正常发送
        const textarea = desktopPage.getByTestId("composer-input");
        const beforeMsgCount = await desktopPage.locator('[data-message-role="user"]').count();
        await textarea.click();
        await textarea.fill("Line one");
        await textarea.press("Enter");
        await desktopPage.waitForTimeout(250);
        const afterPlainEnterCount = await desktopPage.locator('[data-message-role="user"]').count();
        const valueAfterPlainEnter = await textarea.inputValue();
        if (afterPlainEnterCount !== beforeMsgCount || !valueAfterPlainEnter.includes("Line one")) {
          throw new Error(`Ctrl+Enter 模式下普通 Enter 不应发送消息: ${JSON.stringify({ beforeMsgCount, afterPlainEnterCount, valueAfterPlainEnter })}`);
        }

        // 模拟中文 IME 组合态回车（isComposing / compositionstart），确保不误发
        await desktopPage.evaluate(() => {
          const el = document.querySelector('[data-testid="composer-input"]');
          if (!el) return;
          el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "zhongwen" }));
          el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
          el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中文" }));
        });
        await desktopPage.waitForTimeout(150);
        const afterImeCount = await desktopPage.locator('[data-message-role="user"]').count();
        if (afterImeCount !== beforeMsgCount) {
          throw new Error(`IME 组合态回车不应触发发送: before=${beforeMsgCount}, afterIme=${afterImeCount}`);
        }

        // 模拟窗口失焦并发送带 [clarify] 的消息，验证原生通知与防休眠激活/释放闭环
        await desktopPage.evaluate(() => {
          window.__desktopNotifications = [];
          window.__desktopPreventSleepCalls = [];
          Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
        });
        await textarea.fill("[clarify] Verify desktop notification and prevent-sleep lifecycle");
        await textarea.press("Control+Enter");

        await desktopPage.locator("text=Clarify task scope").waitFor({ state: "visible", timeout: 15_000 });
        await desktopPage.waitForFunction(
          () =>
            Array.isArray(window.__desktopNotifications) &&
            window.__desktopNotifications.some((n) => String(n?.title || "").includes("需要你补充信息")),
          undefined,
          { timeout: 10_000 }
        );

        // 选择澄清项并继续执行直至回合结束，验证任务完成后再次激活/释放防休眠与完成通知
        await desktopPage.locator('button[role="radio"]:has-text("Markdown Report")').click();
        await desktopPage.getByRole("button", { name: "继续", exact: true }).click();
        await desktopPage.locator("text=Clarify task scope").waitFor({ state: "hidden", timeout: 15_000 });
        await desktopPage
          .locator('[data-tool-name="request_clarification"][data-tool-status="awaiting-input"]')
          .waitFor({ state: "detached", timeout: 15_000 });
        await desktopPage.waitForFunction(
          () => {
            const bars = document.querySelectorAll('[data-testid="agent-activity-bar"]');
            const last = bars[bars.length - 1];
            return last?.getAttribute("data-activity-state") === "complete";
          },
          undefined,
          { timeout: 15_000 }
        );

        await desktopPage.waitForFunction(
          () => {
            const sleeps = window.__desktopPreventSleepCalls || [];
            const notifs = window.__desktopNotifications || [];
            const hadActivated = sleeps.some((c) => c && c.active === true);
            const lastSleep = sleeps[sleeps.length - 1];
            const hasCompleted = notifs.some((n) => String(n?.title || "").includes("任务已完成"));
            return hadActivated && Boolean(lastSleep && lastSleep.active === false) && hasCompleted;
          },
          undefined,
          { timeout: 10_000 }
        );

        const bridgeLogs = await desktopPage.evaluate(() => ({
          notifications: window.__desktopNotifications,
          preventSleepCalls: window.__desktopPreventSleepCalls
        }));

        const telemetry = await collectDomTelemetry(desktopPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15f 遥测异常: ${JSON.stringify(telemetry)}`);
        }

        return {
          screenshot: lightShot,
          darkScreenshot: darkShot,
          telemetry,
          beforeFontPx,
          afterFontPx,
          bridgeLogs
        };
      } finally {
        await desktopPage.evaluate(() => {
          try {
            delete document.hidden;
          } catch {}
          localStorage.removeItem("tracking-harness:ui-prefs");
        }).catch(() => {});
        await closeAnyModal(desktopPage).catch(() => {});
      }
    });

    // 15g. Skills 作用域/预览/启停 与 Memory 在线查看/编辑/开关全栈闭环（Issue #98）
    await runScenario(scenarios, "15g-customize-skills-memory", async () => {
      const rpcCall = async (method, params = {}) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: `15g-${method}`, method, params })
        });
        return res.json();
      };

      const envRes = await rpcCall("workspace.env");
      const activeRoot = envRes?.result?.activeRoot;
      if (!activeRoot) {
        throw new Error(`15g 无法获取 activeRoot: ${JSON.stringify(envRes)}`);
      }

      const skillRoot = path.join(activeRoot, ".agents");
      const skillDir = path.join(skillRoot, "skills", "e2e-toggle-skill");
      const displaySkillDir = path.join(skillRoot, "skills", "example-skill");
      const agentsMdPath = path.join(activeRoot, "AGENTS.md");
      const thDir = path.join(activeRoot, ".tracking-harness");
      const thMemoryPath = path.join(thDir, "MEMORY.md");
      const initialAgentsMd = "# E2E Project Agents\nBaseline instruction rule.\n";

      await fs.promises.mkdir(skillDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(skillDir, "SKILL.md"),
        [
          "---",
          "name: e2e-toggle-skill",
          "description: E2E scoped toggle & preview verification skill.",
          "---",
          "",
          "# E2E Toggle Skill",
          "Inspect SKILL.md preview and toggle state cleanly.",
          "",
          ...Array.from(
            { length: 12 },
            (_, idx) =>
              `- Verification guideline ${idx + 1}: ensure project-scoped skill toggling visibly updates context token allocation even under compact 0.1k formatting.`
          )
        ].join("\n"),
        "utf8"
      );
      await fs.promises.writeFile(agentsMdPath, initialAgentsMd, "utf8");
      await fs.promises.mkdir(thDir, { recursive: true });
      await fs.promises.writeFile(thMemoryPath, "# Workspace Memory\nShared context note.\n", "utf8");

      try {
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await desktopPage.waitForFunction(
          () =>
            document
              .querySelector('[data-testid="context-ring-gauge"]')
              ?.getAttribute("aria-label")
              ?.startsWith("上下文："),
          undefined,
          { timeout: 15_000 }
        );

        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        if (!(await desktopPage.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          await desktopPage.locator('button[title="展开右侧检查器"]').click();
        }

        const inspector = desktopPage.locator('aside[aria-label="右侧检查器"]');
        const ctxToggle = inspector.getByTestId("inspector-context-toggle");
        if ((await ctxToggle.getAttribute("aria-expanded")) !== "true") {
          await ctxToggle.click();
        }
        await inspector.locator('[data-context-row="skills"]').waitFor({ state: "visible", timeout: 10_000 });

        const parseRowTokens = async (rowKey) => {
          const text = await inspector.locator(`[data-context-row="${rowKey}"] span.font-code`).first().innerText();
          const trimmed = text.trim().toLowerCase();
          if (trimmed.endsWith("k")) return Math.round(parseFloat(trimmed) * 1000);
          return parseInt(trimmed, 10) || 0;
        };

        const beforeSkillsTok = await parseRowTokens("skills");
        const beforeMemTok = await parseRowTokens("memory_files");
        if (beforeSkillsTok <= 0 || beforeMemTok <= 0) {
          throw new Error(`15g 初始 Skills/Memory Token 异常: skills=${beforeSkillsTok}, mem=${beforeMemTok}`);
        }

        await desktopPage.locator('aside[aria-label="左侧导航栏"] button:has-text("自定义")').first().click();
        const dialog = desktopPage.locator('div[role="dialog"][aria-label="自定义指令、Skills 与记忆"]');
        await dialog.waitFor({ state: "visible", timeout: 8_000 });
        await dialog.getByText("项目级作用域", { exact: false }).first().waitFor({ state: "visible", timeout: 5_000 });

        // 1) 预览 SKILL.md 并切换 Skill 开关
        await dialog.getByRole("button", { name: "预览 e2e-toggle-skill 的 SKILL.md" }).click();
        const preview = dialog.getByTestId("skill-preview-e2e-toggle-skill");
        await preview.waitFor({ state: "visible", timeout: 5_000 });
        await preview.getByText("Inspect SKILL.md preview", { exact: false }).waitFor({
          state: "visible",
          timeout: 8_000
        });

        await dialog.getByRole("switch", { name: "停用 Skill e2e-toggle-skill" }).click();
        await dialog.getByRole("switch", { name: "启用 Skill e2e-toggle-skill" }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        await desktopPage.waitForFunction(
          (prevTok) => {
            const el = document.querySelector('[data-context-row="skills"] span.font-code');
            const val = el?.textContent?.trim() || "0";
            const num = val.endsWith("k") ? Math.round(parseFloat(val) * 1000) : parseInt(val, 10) || 0;
            return num < prevTok;
          },
          beforeSkillsTok,
          { timeout: 8_000 }
        );
        const afterDisableSkillTok = await parseRowTokens("skills");

        // 重新启用技能并打开 Memory 编辑器在线修改保存
        await dialog.getByRole("switch", { name: "启用 Skill e2e-toggle-skill" }).click();
        await dialog.getByRole("switch", { name: "停用 Skill e2e-toggle-skill" }).waitFor({
          state: "visible",
          timeout: 5_000
        });

        await dialog.getByRole("button", { name: "编辑 Project AGENTS.md" }).click();
        const memEditor = dialog.getByLabel("Project AGENTS.md 记忆编辑器");
        await memEditor.waitFor({ state: "visible", timeout: 5_000 });
        const expandedAgentsMd =
          "# E2E Project Agents\n" +
          "Verified strict static DDL, RBAC isolation, and zero secret exposure. ".repeat(8);
        await memEditor.fill(expandedAgentsMd);
        await dialog.getByRole("button", { name: "保存记忆" }).click();
        await dialog.getByText("已保存记忆文件（/memories/AGENTS.md）。", { exact: true }).waitFor({
          state: "visible",
          timeout: 8_000
        });

        const diskContent = await fs.promises.readFile(agentsMdPath, "utf8");
        if (diskContent !== expandedAgentsMd) {
          throw new Error("15g 在线保存 AGENTS.md 后磁盘内容未更新");
        }

        await desktopPage.waitForFunction(
          (prevTok) => {
            const el = document.querySelector('[data-context-row="memory_files"] span.font-code');
            const val = el?.textContent?.trim() || "0";
            const num = val.endsWith("k") ? Math.round(parseFloat(val) * 1000) : parseInt(val, 10) || 0;
            return num > prevTok;
          },
          beforeMemTok,
          { timeout: 8_000 }
        );
        const afterEditMemTok = await parseRowTokens("memory_files");

        // 保持 Project Scope 与 SKILL.md 预览在视口内采集浅色 After 截图
        await dialog.getByTestId("skill-item-e2e-toggle-skill").scrollIntoViewIfNeeded();
        const modalLightTelemetry = await collectDomTelemetry(desktopPage);
        if (modalLightTelemetry.horizontalOverflowPx > 0 || modalLightTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15g 浅色 Customize 遥测异常: ${JSON.stringify(modalLightTelemetry)}`);
        }
        const screenshot = await snap(desktopPage, "15h-customize-skills-memory-light.png");

        // 切深色主题并打开 Memory Edit 展示编辑态与双主题对比度，同时校验 1024px 响应式无溢出
        await closeAnyModal(desktopPage);
        await desktopPage.locator('button[title="切换到深色主题"]').click();
        await desktopPage.locator('aside[aria-label="左侧导航栏"] button:has-text("自定义")').first().click();
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByRole("button", { name: "编辑 Project AGENTS.md" }).click();
        const darkMemEditor = dialog.getByLabel("Project AGENTS.md 记忆编辑器");
        await darkMemEditor.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByTestId("memory-item-/memories/AGENTS.md").scrollIntoViewIfNeeded();
        const modalDarkTelemetry = await collectDomTelemetry(desktopPage);
        if (!modalDarkTelemetry.darkTheme || modalDarkTelemetry.horizontalOverflowPx > 0 || modalDarkTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15g 深色 Customize 遥测异常: ${JSON.stringify(modalDarkTelemetry)}`);
        }
        const darkScreenshot = await snap(desktopPage, "15i-customize-skills-memory-dark.png");

        // 在 1440x900 右侧栏展开状态下测试禁用 Project AGENTS.md 后 Token 即时下降
        await dialog.getByRole("switch", { name: "停用记忆文件 Project AGENTS.md" }).click();
        await desktopPage.waitForFunction(
          (prevTok) => {
            const el = document.querySelector('[data-context-row="memory_files"] span.font-code');
            const val = el?.textContent?.trim() || "0";
            const num = val.endsWith("k") ? Math.round(parseFloat(val) * 1000) : parseInt(val, 10) || 0;
            return num < prevTok;
          },
          afterEditMemTok,
          { timeout: 8_000 }
        );
        const afterDisableMemTok = await parseRowTokens("memory_files");

        // 随后校验 1024px 响应式弹窗无水平溢出与无未标注按钮，并恢复 1440x900
        await desktopPage.setViewportSize({ width: 1024, height: 768 });
        await desktopPage.waitForTimeout(150);
        const modalCompactTelemetry = await collectDomTelemetry(desktopPage);
        if (modalCompactTelemetry.horizontalOverflowPx > 0 || modalCompactTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15g 1024px Customize 遥测异常: ${JSON.stringify(modalCompactTelemetry)}`);
        }
        await desktopPage.setViewportSize({ width: 1440, height: 900 });

        // #181: 在界面内新建项目技能并编辑保存，验证列表与预览同步更新
        await dialog.getByRole("button", { name: "新建技能" }).click();
        await dialog.getByLabel("技能标识").fill("e2e-created-skill");
        await dialog
          .getByLabel("新建技能 SKILL.md 编辑器")
          .fill("---\nname: e2e-created-skill\ndescription: E2E Created Skill\n---\n\n# Created V1");
        await dialog.getByRole("button", { name: "创建技能" }).click();
        await dialog.getByTestId("skill-item-e2e-created-skill").waitFor({ state: "visible", timeout: 8_000 });
        await dialog.getByRole("button", { name: "编辑 e2e-created-skill 的 SKILL.md" }).click();
        const editBox181 = dialog.getByLabel("编辑 e2e-created-skill 的 SKILL.md 内容");
        await editBox181.waitFor({ state: "visible", timeout: 5_000 });
        await editBox181.fill("---\nname: e2e-created-skill\ndescription: E2E Edited Skill\n---\n\n# Edited V2 Content");
        await dialog.getByRole("button", { name: "保存技能" }).click();
        await dialog.getByTestId("skill-editor-e2e-created-skill").waitFor({ state: "hidden", timeout: 8_000 });
        await dialog.getByRole("button", { name: "预览 e2e-created-skill 的 SKILL.md" }).click();
        const preview181 = dialog.getByTestId("skill-preview-e2e-created-skill");
        await preview181.waitFor({ state: "visible", timeout: 5_000 });
        if (!(await preview181.innerText()).includes("# Edited V2 Content")) {
          throw new Error("15g #181 编辑后的 SKILL.md 正文未同步到预览面板");
        }
        await dialog.getByTestId("skill-item-e2e-created-skill").scrollIntoViewIfNeeded();
        const skillEditTelemetry = await collectDomTelemetry(desktopPage);
        if (skillEditTelemetry.horizontalOverflowPx > 0 || skillEditTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15g #181 技能编辑遥测异常: ${JSON.stringify(skillEditTelemetry)}`);
        }
        const skillCreateEditShot = await snap(desktopPage, "15h3-customize-skill-create-edit.png");

        // 关闭弹窗并还原浅色后校验工作台主区与 Composer 无遮挡遥测
        await closeAnyModal(desktopPage);
        await dialog.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {});
        const lightSwitch = desktopPage.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click();
          await desktopPage.waitForTimeout(150);
        }

        // #182 验证：目录名 example-skill 与 frontmatter name: 示例技能 在 Customize 列表/详情与右侧检查器均显示「示例技能」，且按 id 启停
        await fs.promises.mkdir(displaySkillDir, { recursive: true });
        await fs.promises.writeFile(
          path.join(displaySkillDir, "SKILL.md"),
          [
            "---",
            "name: 示例技能",
            "description: 验证 frontmatter name 作为列表与检查器显示名。",
            "---",
            "",
            "# 示例技能",
            "Display name verification."
          ].join("\n"),
          "utf8"
        );
        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await desktopPage.waitForFunction(
          () =>
            document
              .querySelector('[data-testid="context-ring-gauge"]')
              ?.getAttribute("aria-label")
              ?.startsWith("上下文："),
          undefined,
          { timeout: 15_000 }
        );
        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        if (!(await desktopPage.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          await desktopPage.locator('button[title="展开右侧检查器"]').click();
        }
        const ctxToggleReloaded = inspector.getByTestId("inspector-context-toggle");
        if ((await ctxToggleReloaded.getAttribute("aria-expanded")) !== "true") {
          await ctxToggleReloaded.click();
        }
        const inspectorSkillsBtn = inspector.locator('button[aria-controls="context-assets-skills"]');
        if ((await inspectorSkillsBtn.getAttribute("aria-expanded")) !== "true") {
          await inspectorSkillsBtn.click();
        }
        const inspectorSkillsListText = await inspector.locator("#context-assets-skills").innerText();
        if (!inspectorSkillsListText.includes("示例技能")) {
          throw new Error(`#182 右侧检查器 Skills 清单未显示 frontmatter name: ${inspectorSkillsListText}`);
        }
        await desktopPage.locator('aside[aria-label="左侧导航栏"] button:has-text("自定义")').first().click();
        await dialog.waitFor({ state: "visible", timeout: 8_000 });
        const displaySkillCard = dialog.getByTestId("skill-item-example-skill");
        await displaySkillCard.waitFor({ state: "visible", timeout: 5_000 });
        if (!(await displaySkillCard.innerText()).includes("示例技能")) {
          throw new Error("#182 Customize 技能卡片未显示 frontmatter name");
        }
        await dialog.getByRole("button", { name: "预览 示例技能 的 SKILL.md" }).click();
        const displayPreview = dialog.getByTestId("skill-preview-example-skill");
        await displayPreview.waitFor({ state: "visible", timeout: 5_000 });
        if (!(await displayPreview.innerText()).includes("/skills/example-skill/SKILL.md")) {
          throw new Error("#182 技能详情路径未使用目录 id");
        }
        await displaySkillCard.scrollIntoViewIfNeeded();
        const displayNameShot = await snap(desktopPage, "15h2-skill-frontmatter-display-name.png");
        await dialog.getByRole("switch", { name: "停用 Skill 示例技能" }).click();
        await dialog.getByRole("switch", { name: "启用 Skill 示例技能" }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        await dialog.getByRole("switch", { name: "启用 Skill 示例技能" }).click();
        await dialog.getByRole("switch", { name: "停用 Skill 示例技能" }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        await closeAnyModal(desktopPage);
        await dialog.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {});

        const telemetry = await collectDomTelemetry(desktopPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0 || !telemetry.composerUnobstructed) {
          throw new Error(`15g 收尾工作台遥测异常: ${JSON.stringify(telemetry)}`);
        }

        return {
          screenshot,
          darkScreenshot,
          skillCreateEditShot,
          displayNameShot,
          beforeSkillsTok,
          afterDisableSkillTok,
          beforeMemTok,
          afterEditMemTok,
          afterDisableMemTok,
          telemetry,
          modalLightTelemetry,
          modalDarkTelemetry,
          modalCompactTelemetry,
          skillEditTelemetry
        };
      } finally {
        await desktopPage.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await closeAnyModal(desktopPage).catch(() => {});
        const lightSwitch = desktopPage.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click().catch(() => {});
        }
        await rpcCall("settings.update", {
          disabledSkillIds: [],
          disabledMemoryPaths: []
        }).catch(() => {});
        await fs.promises.rm(skillRoot, { recursive: true, force: true }).catch(() => {});
        await fs.promises.rm(agentsMdPath, { force: true }).catch(() => {});
        await fs.promises.rm(thMemoryPath, { force: true }).catch(() => {});
      }
    });

    // 15h. Artifacts code 类型按语言导出扩展名与一键保存到工作区闭环（Issue #104）
    await runScenario(scenarios, "15h-artifact-code-export-and-save", async () => {
      const rpcCall = async (method, params = {}) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: `15h-${method}`, method, params })
        });
        return res.json();
      };
      const envRes = await rpcCall("workspace.env");
      const activeRoot = envRes?.result?.activeRoot;
      if (!activeRoot) {
        throw new Error(`15h 无法获取 activeRoot: ${JSON.stringify(envRes)}`);
      }
      const savedScriptPath = path.join(activeRoot, "Helper_Script.py");

      try {
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        await desktopPage.waitForTimeout(250);
        const leftSidebar15h = desktopPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await leftSidebar15h.isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
          await leftSidebar15h.waitFor({ state: "visible", timeout: 5_000 });
        }
        const rightInspector15h = desktopPage.locator('aside[aria-label="右侧检查器"]');
        if (!(await rightInspector15h.isVisible().catch(() => false))) {
          await desktopPage.locator('button[title="展开右侧检查器"]').click();
          await rightInspector15h.waitFor({ state: "visible", timeout: 5_000 });
        }
        await leftSidebar15h.getByRole("button", { name: "新建对话", exact: true }).click();
        await desktopPage.waitForFunction(
          () => document.querySelectorAll('[data-message-role="user"]').length === 0,
          undefined,
          { timeout: 10_000 }
        );

        await sendPrompt(desktopPage, "[code-artifact] Generate Python helper artifact");
        const artifactPane = desktopPage.locator('section[aria-label="产物预览"]');
        await artifactPane.waitFor({ state: "visible", timeout: 15_000 });
        await artifactPane.getByRole("heading", { name: "Helper Script" }).waitFor({ state: "visible", timeout: 8_000 });
        await artifactPane.getByText("python", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });

        // 1) 验证 Export 按钮生成 .py 后缀而非 .md
        const downloadPromise = desktopPage.waitForEvent("download", { timeout: 10_000 });
        await artifactPane.getByRole("button", { name: "导出产物", exact: true }).click();
        const download = await downloadPromise;
        const suggestedFilename = download.suggestedFilename();
        if (suggestedFilename !== "Helper_Script.py") {
          throw new Error(`code(python) Artifact 导出文件名应为 Helper_Script.py，实际为: ${suggestedFilename}`);
        }

        // 2) 验证 Save to workspace 一键保存至工作区并同步更新文件树
        await artifactPane.getByRole("button", { name: "保存到工作区", exact: true }).click();
        const deadline15h = Date.now() + 8_000;
        while (!fs.existsSync(savedScriptPath)) {
          if (Date.now() > deadline15h) {
            throw new Error("15h Save to workspace 未在工作区生成 Helper_Script.py");
          }
          await desktopPage.waitForTimeout(200);
        }

        const diskBody = await fs.promises.readFile(savedScriptPath, "utf8");
        if (!diskBody.includes("def greet(name: str)")) {
          throw new Error(`工作区保存的 Helper_Script.py 内容异常: ${diskBody}`);
        }

        // Issue #155：校验分屏产物顶栏保持单行（<= 48px）且保存 Toast 避让产物标题与顶栏操作区
        const saveToastEl = desktopPage.getByTestId("workbench-toast");
        await saveToastEl.waitFor({ state: "visible", timeout: 4_000 }).catch(() => {});
        const splitArtifactToastCheck = await desktopPage.evaluate(() => {
          const header = document.querySelector('section[aria-label="产物预览"] header');
          const titleEl = document.querySelector('[data-testid="artifact-header-title"]');
          const toastEl = document.querySelector('[data-testid="workbench-toast"]');
          const convCol = document.querySelector('[data-testid="main-conversation-column"]');
          const box = (el) => {
            const r = el?.getBoundingClientRect();
            return r && r.width > 0 && r.height > 0
              ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
              : null;
          };
          const overlaps = (a, b) => {
            if (!a || !b) return false;
            return !(a.right <= b.left + 0.5 || a.left >= b.right - 0.5 || a.bottom <= b.top + 0.5 || a.top >= b.bottom - 0.5);
          };
          const hb = box(header);
          const tbTitle = box(titleEl);
          const toastB = box(toastEl);
          const convB = box(convCol);
          return {
            headerHeightPx: hb ? Math.round(hb.height) : 0,
            toastVisible: Boolean(toastB),
            toastAnchor: toastEl?.getAttribute("data-toast-anchor") ?? "",
            overlapsArtifactHeader: overlaps(toastB, hb),
            overlapsArtifactTitle: overlaps(toastB, tbTitle),
            withinConversationWidth: Boolean(!toastB || !convB || (toastB.left >= convB.left - 0.5 && toastB.right <= convB.right + 0.5))
          };
        });
        if (
          splitArtifactToastCheck.headerHeightPx <= 0 ||
          splitArtifactToastCheck.headerHeightPx > 48 ||
          splitArtifactToastCheck.overlapsArtifactHeader ||
          splitArtifactToastCheck.overlapsArtifactTitle ||
          !splitArtifactToastCheck.withinConversationWidth
        ) {
          throw new Error(`15j 产物顶栏单行或保存 Toast 避让校验失败: ${JSON.stringify(splitArtifactToastCheck)}`);
        }

        const telemetry = await collectDomTelemetry(desktopPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0 || !telemetry.composerUnobstructed) {
          throw new Error(`15h Artifact 导出与工作区保存遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const screenshot = await snap(desktopPage, "15j-artifact-code-save-workspace.png");

        // 关闭 Artifacts 面板并打开 File Explorer 校验新保存的文件已同步至目录树
        await artifactPane.getByRole("button", { name: "关闭产物面板", exact: true }).click();
        await desktopPage.locator('button[title="打开/关闭文件浏览"]').click();
        const fileExplorer = desktopPage.locator('section[aria-label="文件浏览"]');
        await fileExplorer.waitFor({ state: "visible", timeout: 8_000 });
        await fileExplorer.getByText("Helper_Script.py", { exact: true }).waitFor({
          state: "visible",
          timeout: 8_000
        });
        return { screenshot, suggestedFilename, telemetry };
      } finally {
        const filesToggle = desktopPage.locator('button[title="打开/关闭文件浏览"]');
        if ((await filesToggle.getAttribute("aria-pressed").catch(() => "false")) === "true") {
          await filesToggle.click().catch(() => {});
        }
        await fs.promises.rm(savedScriptPath, { force: true }).catch(() => {});
      }
    });

    // 15i. 会话级推理档位覆盖（含 off 快速模式）与 Permissions 细粒度工具规则持久化（Issue #103）
    await runScenario(scenarios, "15i-session-reasoning-off-and-tool-permissions", async () => {
      const rpcCall = async (method, params = {}) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: `15i-${method}`, method, params })
        });
        return res.json();
      };

      const origSettingsRes = await rpcCall("settings.get");
      const origSettings = origSettingsRes?.result;
      if (!origSettings) {
        throw new Error(`15i 无法读取 settings.get: ${JSON.stringify(origSettingsRes)}`);
      }
      const createdSessions = [];

      const ensureLeftSidebar = async () => {
        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        await desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 10_000 });
      };
      const ensureTheme = async (target) => {
        await closeAnyModal(desktopPage).catch(() => {});
        await ensureLeftSidebar();
        const isDark = await desktopPage.evaluate(() => document.documentElement.classList.contains("dark"));
        if ((target === "dark") !== isDark) {
          await desktopPage
            .locator(`button[title="${target === "dark" ? "切换到深色主题" : "切换到浅色主题"}"]`)
            .click();
        }
        await desktopPage.waitForFunction(
          (want) => document.documentElement.classList.contains("dark") === (want === "dark"),
          target,
          { timeout: 5_000 }
        );
      };

      try {
        await desktopPage.setViewportSize({ width: 1440, height: 900 });

        const mockProvId = "prov-mock-e2e-103";
        const mockModelId = `${mockProvId}::reasoning`;
        const nextProviders = [
          ...(origSettings.providers ?? []).filter((p) => p.id !== mockProvId),
          { id: mockProvId, name: "Mock Reasoning E2E 103", type: "mock", enabled: true }
        ];
        const nextModels = [
          ...(origSettings.models ?? []).filter((m) => m.id !== mockModelId),
          {
            id: mockModelId,
            providerId: mockProvId,
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock Reasoning E2E 103",
            enabled: true,
            supportsReasoning: true,
            supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
            reasoningEffort: "high",
            contextWindowTokens: 128000,
            maxOutputTokens: 16384,
            temperature: 0.2,
            fallbackModels: []
          }
        ];
        await rpcCall("settings.update", {
          providers: nextProviders,
          models: nextModels,
          activeModelId: mockModelId,
          toolPermissionRules: { allow: [], ask: [], deny: [] }
        });

        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await desktopPage.waitForFunction(
          () =>
            document
              .querySelector('[data-testid="context-ring-gauge"]')
              ?.getAttribute("aria-label")
              ?.startsWith("上下文："),
          undefined,
          { timeout: 15_000 }
        );
        await ensureTheme("light");
        const activeModelSelect = desktopPage.locator('[data-select-trigger="true"][aria-label="当前模型"]');
        await activeModelSelect.waitFor({ state: "visible", timeout: 10_000 });

        // 1) 会话 A：通过 ComposerDock 底部微控栏切到 off 快速模式，全局模型设置不得被改动
        const newBtn = desktopPage.locator('aside[aria-label="左侧导航栏"]').getByRole("button", { name: "新建对话", exact: true });
        await newBtn.click();
        await desktopPage.waitForFunction(
          () => document.querySelectorAll('[data-message-role="user"]').length === 0,
          undefined,
          { timeout: 10_000 }
        );

        await selectCustomOption(desktopPage, activeModelSelect, mockModelId);
        const reasoningSelect = desktopPage.getByTestId("session-reasoning-select");
        await reasoningSelect.waitFor({ state: "visible", timeout: 8_000 });
        await selectCustomOption(desktopPage, reasoningSelect, "off");
        await desktopPage.waitForFunction(
          () => document.querySelector('[data-testid="session-reasoning-select"]')?.getAttribute("data-value") === "off",
          undefined,
          { timeout: 8_000 }
        );

        const settingsAfterOff = (await rpcCall("settings.get"))?.result;
        const globalModelAfterOff = settingsAfterOff?.models?.find((m) => m.id === mockModelId);
        if (globalModelAfterOff?.reasoningEffort !== "high") {
          throw new Error(`会话切换 off 不应改动全局默认模型配置: ${JSON.stringify(globalModelAfterOff)}`);
        }

        await sendPrompt(desktopPage, "Verify fast off mode prompt 103");
        await desktopPage.locator('[data-message-role="assistant"]').getByText("Verify fast off mode prompt 103").first().waitFor({
          state: "visible",
          timeout: 15_000
        });

        const waitSessionIdle = async (sessionId) => {
          const deadline = Date.now() + 10_000;
          while (Date.now() < deadline) {
            const det = (await rpcCall("session.get", { sessionId }))?.result;
            if (det?.session?.status === "idle") return det;
            await new Promise((r) => setTimeout(r, 80));
          }
          return (await rpcCall("session.get", { sessionId }))?.result;
        };

        const listAfterA = (await rpcCall("session.list"))?.result ?? [];
        const sessA = listAfterA.find(
          (s) => s.reasoningEffort === "off" && s.title?.includes("Verify fast off mode")
        );
        if (!sessA) {
          throw new Error(`未在 session.list 找到 reasoningEffort='off' 的会话 A: ${JSON.stringify(listAfterA.slice(0, 3))}`);
        }
        createdSessions.push(sessA.id);
        const detailA = await waitSessionIdle(sessA.id);
        if ((detailA?.events ?? []).some((e) => e.event?.type === "reasoning.delta")) {
          throw new Error("off 快速模式会话 A 不得发出 reasoning.delta 事件");
        }

        const telemetry = await collectDomTelemetry(desktopPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0 || !telemetry.composerUnobstructed) {
          throw new Error(`15i 会话 A 快速模式主界面遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const screenshot = await snap(desktopPage, "15k-session-reasoning-fast-off-light.png");

        // 2) 新建会话 B：不继承会话 A 的 off 覆盖，仍保持跟随全局 high 并输出 reasoning.delta
        await newBtn.click();
        await desktopPage.waitForFunction(
          () =>
            document.querySelectorAll('[data-message-role="user"]').length === 0 &&
            document.querySelector('[data-testid="session-reasoning-select"]')?.getAttribute("data-value") === "",
          undefined,
          { timeout: 10_000 }
        );
        await sendPrompt(desktopPage, "Verify deep reasoning default prompt 103");
        await desktopPage.locator('[data-message-role="assistant"]').getByText("Verify deep reasoning default prompt 103").first().waitFor({
          state: "visible",
          timeout: 15_000
        });

        const listAfterB = (await rpcCall("session.list"))?.result ?? [];
        const sessB = listAfterB.find((s) => s.id !== sessA.id && !s.reasoningEffort && s.title?.includes("Verify deep reasoning"));
        if (!sessB) {
          throw new Error(`未找到保持默认推理的会话 B: ${JSON.stringify(listAfterB.slice(0, 4))}`);
        }
        createdSessions.push(sessB.id);
        const detailB = await waitSessionIdle(sessB.id);
        if (!(detailB?.events ?? []).some((e) => e.event?.type === "reasoning.delta")) {
          throw new Error("跟随全局默认推理的会话 B 应发出 reasoning.delta 事件");
        }

        // 3) SettingsModal Permissions 分区：配置 Allow / Deny 规则，刷新后校验持久化与深浅双主题、1024px 响应式
        await desktopPage.locator('button[title="设置"]').click();
        const dialog = desktopPage.locator('div[role="dialog"][aria-label="设置"]');
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByTestId("settings-nav-permissions").click();
        const permSection = dialog.getByTestId("settings-permissions-section");
        await permSection.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await permSection.waitFor({ state: "visible", timeout: 5_000 });

        await permSection.getByTestId("tool-rule-input-allow").fill("write_file");
        await permSection.getByTestId("tool-rule-add-allow").click();
        await permSection.getByTestId("settings-permissions-feedback").waitFor({ state: "visible", timeout: 5_000 });

        await permSection.getByTestId("tool-rule-input-deny").fill("delete");
        await permSection.getByTestId("tool-rule-add-deny").click();
        await desktopPage.waitForFunction(
          () => {
            const allowBox = document.querySelector('[data-testid="tool-rule-bucket-allow"]');
            const denyBox = document.querySelector('[data-testid="tool-rule-bucket-deny"]');
            return Boolean(
              allowBox?.textContent?.includes("write_file") &&
                denyBox?.textContent?.includes("delete")
            );
          },
          undefined,
          { timeout: 8_000 }
        );

        await closeAnyModal(desktopPage);
        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await desktopPage.waitForFunction(
          () =>
            document
              .querySelector('[data-testid="context-ring-gauge"]')
              ?.getAttribute("aria-label")
              ?.startsWith("上下文："),
          undefined,
          { timeout: 15_000 }
        );
        await ensureTheme("light");
        await desktopPage.locator('button[title="设置"]').click();
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByTestId("settings-nav-permissions").click();
        await permSection.evaluate((el) => el.scrollIntoView({ block: "center" }));
        const persistedRulesOk = await desktopPage.evaluate(() => {
          const allowBox = document.querySelector('[data-testid="tool-rule-bucket-allow"]');
          const denyBox = document.querySelector('[data-testid="tool-rule-bucket-deny"]');
          return Boolean(
            allowBox?.textContent?.includes("write_file") &&
              denyBox?.textContent?.includes("delete")
          );
        });
        if (!persistedRulesOk) {
          throw new Error("刷新页面后 Permissions 细粒度工具规则未能持久化回显");
        }

        const permLightTelemetry = await collectDomTelemetry(desktopPage);
        if (permLightTelemetry.horizontalOverflowPx > 0 || permLightTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15i 浅色 Permissions 遥测异常: ${JSON.stringify(permLightTelemetry)}`);
        }
        const permissionsLightShot = await snap(desktopPage, "15l-settings-permissions-light.png");

        // 切深色主题校验 Permissions 区域对比度与 1024px 响应式无溢出
        await ensureTheme("dark");
        await desktopPage.locator('button[title="设置"]').click();
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByTestId("settings-nav-permissions").click();
        await permSection.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await desktopPage.waitForTimeout(150);

        const darkControls = await desktopPage.evaluate(() => {
          const sel = document.querySelector('[data-testid="settings-default-permission-mode"]');
          const inp = document.querySelector('[data-testid="tool-rule-input-allow"]');
          return {
            dark: document.documentElement.classList.contains("dark"),
            selectBg: sel ? getComputedStyle(sel).backgroundColor : "",
            inputBg: inp ? getComputedStyle(inp).backgroundColor : ""
          };
        });
        if (
          !darkControls.dark ||
          darkControls.selectBg === "rgb(255, 255, 255)" ||
          darkControls.inputBg === "rgb(255, 255, 255)"
        ) {
          throw new Error(`15i 深色模式 Permissions 控件颜色异常: ${JSON.stringify(darkControls)}`);
        }
        const darkTelemetry = await collectDomTelemetry(desktopPage);
        const darkScreenshot = await snap(desktopPage, "15m-settings-permissions-dark.png");

        await desktopPage.setViewportSize({ width: 1024, height: 768 });
        await desktopPage.waitForTimeout(150);
        const compactTelemetry = await collectDomTelemetry(desktopPage);
        if (compactTelemetry.horizontalOverflowPx > 0 || compactTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15i 1024px Permissions 弹窗遥测异常: ${JSON.stringify(compactTelemetry)}`);
        }

        return {
          screenshot,
          permissionsLightShot,
          darkScreenshot,
          telemetry,
          permLightTelemetry,
          darkTelemetry,
          compactTelemetry
        };
      } finally {
        await desktopPage.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await ensureTheme("light").catch(() => {});
        await rpcCall("settings.update", {
          providers: origSettings.providers ?? [],
          models: origSettings.models ?? [],
          activeModelId: origSettings.activeModelId ?? "",
          permissionMode: origSettings.permissionMode ?? "auto",
          toolPermissionRules: origSettings.toolPermissionRules ?? { allow: [], ask: [], deny: [] }
        }).catch(() => {});
        for (const sid of createdSessions) {
          await rpcCall("session.delete", { sessionId: sid }).catch(() => {});
        }
      }
    });

    // 15j. Desktop 端 Toast 顶栏安全区回归校验（深色 1440px 与 1024px 紧凑无边框窗口控件/侧栏抽屉/终端共存 #115）
    await runScenario(scenarios, "15j-desktop-toast-safe-area", async () => {
      try {
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        await desktopPage.waitForTimeout(200);
        if (!(await desktopPage.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          const expandRight = desktopPage.getByRole("button", { name: "展开右侧检查器", exact: true });
          if (await expandRight.isVisible().catch(() => false)) {
            await expandRight.click();
            await desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
          }
        }
        const darkBtn = desktopPage.locator('button[title="切换到深色主题"]');
        if (await darkBtn.isVisible().catch(() => false)) {
          await darkBtn.click();
          await desktopPage.waitForTimeout(150);
        }
        if (!(await desktopPage.locator('section[aria-label="终端"]').isVisible().catch(() => false))) {
          await desktopPage.keyboard.press("Control+`");
          await desktopPage.locator('section[aria-label="终端"]').waitFor({ state: "visible", timeout: 5_000 });
        }

        // 1) Desktop 1440px 深色 + 终端开启：通过右键刷新文件树触发 Toast 并截图
        await desktopPage.locator('aside[aria-label="右侧检查器"] h3:has-text("运行环境")').click({ button: "right" });
        const menu15j = desktopPage.locator('div[role="menu"][aria-label="上下文菜单"]');
        await menu15j.waitFor({ state: "visible", timeout: 5_000 });
        await menu15j.locator('button[role="menuitem"]', { hasText: "刷新工作区文件树" }).first().click();

        const desktopDark1440Check = await assertToastSafeArea(desktopPage, "15j-desktop-toast-dark-1440");
        const darkTelemetry = await collectDomTelemetry(desktopPage);
        const screenshot = await snap(desktopPage, "15j-desktop-toast-safe-area-dark.png");

        // 2) 切回浅色并进入 1024x768 紧凑桌面端（窗口控制按钮位于 main > header），触发右键复制 Toast 校验零碰撞
        const lightBtn = desktopPage.locator('button[title="切换到浅色主题"]');
        if (await lightBtn.isVisible().catch(() => false)) {
          await lightBtn.click();
          await desktopPage.waitForTimeout(150);
        }
        await desktopPage.setViewportSize({ width: 1024, height: 768 });
        await desktopPage.waitForTimeout(300);

        const triggerDesktopCopyToast = async () => {
          const input = desktopPage.getByTestId("composer-input");
          await input.click();
          await input.fill("Desktop 1024 toast safe area check");
          await input.press("Control+a");
          await input.click({ button: "right" });
          const menu = desktopPage.locator('div[role="menu"][aria-label="上下文菜单"]');
          await menu.waitFor({ state: "visible", timeout: 5_000 });
          await menu.locator('button[role="menuitem"]', { hasText: "复制" }).first().click();
        };

        await triggerDesktopCopyToast();
        const desktopCompact1024Check = await assertToastSafeArea(desktopPage, "15k-desktop-toast-compact-1024");
        const compactTelemetry = await collectDomTelemetry(desktopPage);
        const compactShot = await snap(desktopPage, "15k-desktop-toast-safe-area-compact-1024.png");

        // 3) 在 1024px 紧凑屏下打开左侧栏抽屉时重新校验，确保 Toast 也不与 LeftSidebar 抽屉碰撞
        await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        await desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 5_000 });
        if (!(await desktopPage.getByTestId("workbench-toast").isVisible().catch(() => false))) {
          await desktopPage.locator('button[aria-label="关闭紧凑导航栏"]').click();
          await triggerDesktopCopyToast();
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
          await desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 5_000 });
        }
        const desktopCompactDrawerCheck = await assertToastSafeArea(desktopPage, "15k-desktop-toast-compact-1024-left-drawer");

        return {
          screenshot,
          compactShot,
          telemetry: darkTelemetry,
          compactTelemetry,
          desktopDark1440Check,
          desktopCompact1024Check,
          desktopCompactDrawerCheck
        };
      } finally {
        const closeNav = desktopPage.locator('button[aria-label="关闭紧凑导航栏"]');
        if (await closeNav.isVisible().catch(() => false)) {
          await closeNav.click().catch(() => {});
        }
        await desktopPage.getByTestId("composer-input").fill("").catch(() => {});
        const closeTermBtn = desktopPage.locator('section[aria-label="终端"] button[title="关闭终端"], section[aria-label="终端"] button[aria-label="关闭终端"]');
        if (await closeTermBtn.first().isVisible().catch(() => false)) {
          await closeTermBtn.first().click().catch(() => {});
        } else if (await desktopPage.locator('section[aria-label="终端"]').isVisible().catch(() => false)) {
          await desktopPage.keyboard.press("Control+`").catch(() => {});
        }
        const lightSwitch = desktopPage.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click().catch(() => {});
        }
        await desktopPage.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 15l. Desktop 端账户与本地直连用量统计分区校验 (#96)
    await runScenario(scenarios, "15l-desktop-account-local-usage", async () => {
      try {
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        await desktopPage.waitForTimeout(150);
        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          const expandBtn = desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true });
          if (await expandBtn.isVisible().catch(() => false)) {
            await expandBtn.click();
          }
        }
        const accountBtn = desktopPage.locator('aside[aria-label="左侧导航栏"] [data-testid="sidebar-account-trigger"]');
        await accountBtn.waitFor({ state: "visible", timeout: 5_000 });
        await accountBtn.click();
        const openAccountUsageBtn = desktopPage.locator('[data-testid="sidebar-account-usage-btn"]');
        await openAccountUsageBtn.waitFor({ state: "visible", timeout: 5_000 });
        await openAccountUsageBtn.click();

        const dialog = desktopPage.locator('div[role="dialog"][aria-label="设置"]');
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.locator('[data-testid="account-usage-section"]').waitFor({ state: "visible", timeout: 8_000 });
        await dialog.locator('[data-testid="settings-nav-usage"]').click();
        await dialog.locator('[data-testid="local-direct-usage-card"]').waitFor({ state: "visible", timeout: 8_000 });
        const localRowCount = await dialog.locator('[data-testid="local-direct-usage-card"] tbody tr').count();
        const localCardText = await dialog.locator('[data-testid="local-direct-usage-card"]').innerText();
        if (!localCardText.includes("不计 USD 费用") || localRowCount < 1) {
          throw new Error(`Desktop 本地供应商用量分区内容异常 (rows=${localRowCount}): ${localCardText}`);
        }
        // 校验顶部第 4 张本地 KPI 卡片与下方明细表口径严格一致（绝不显示 0 / 0 turns）
        const kpiLocalValue = (await dialog.locator('[data-testid="kpi-local-or-session"]').innerText()).trim();
        const kpiLocalMeta = (await dialog.locator('[data-testid="kpi-local-or-session-meta"]').innerText()).trim();
        const kpiSplitText = (await dialog.locator('[data-testid="kpi-local-source-split"]').innerText()).trim();
        const tableTurnCells = await dialog.locator('[data-testid="local-direct-usage-card"] tbody tr td:nth-child(3)').allInnerTexts();
        const expectedTurns = tableTurnCells.reduce((acc, txt) => acc + (Number(txt.replace(/,/g, "").trim()) || 0), 0);
        if (kpiLocalValue === "0" || expectedTurns <= 0) {
          throw new Error(`15l 本地汇总 KPI 与明细表矛盾: kpi=${kpiLocalValue}, expectedTurns=${expectedTurns}`);
        }
        if (!kpiLocalMeta.includes(`${expectedTurns.toLocaleString("zh-CN")} 轮`)) {
          throw new Error(`15l 本地汇总 KPI turns 与明细表不一致: meta="${kpiLocalMeta}", expectedTurns=${expectedTurns}`);
        }
        if (!kpiSplitText.includes("直连") || !kpiSplitText.includes("Mock")) {
          throw new Error(`15l 本地汇总 KPI 缺少 Direct/Mock 拆分副文案: split="${kpiSplitText}"`);
        }

        // 触发弹窗内复制 Toast（Issue #137）：验证 Toast 位于弹窗正上方独立安全区且零压盖弹窗顶边
        await dialog.locator('[data-testid="settings-nav-account"]').click();
        await desktopPage.evaluate(() => {
          const el = document.querySelector('[data-testid="account-display-name"]');
          if (!el) return;
          const range = document.createRange();
          range.selectNodeContents(el);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        });
        await dialog.locator('[data-testid="account-display-name"]').click({ button: "right" });
        const modalCtxMenu = desktopPage.locator('div[role="menu"][aria-label="上下文菜单"]');
        await modalCtxMenu.waitFor({ state: "visible", timeout: 4_000 });
        await modalCtxMenu.locator('button[role="menuitem"]', { hasText: "复制" }).first().click();
        const modalToast = desktopPage.getByTestId("workbench-toast");
        await modalToast.waitFor({ state: "visible", timeout: 4_000 });
        const modalToastCheck = await desktopPage.evaluate(() => {
          const toastEl = document.querySelector('[data-testid="workbench-toast"]');
          const dialogEl = document.querySelector('div[role="dialog"][aria-label="设置"]');
          const tb = toastEl?.getBoundingClientRect() ?? null;
          const db = dialogEl?.getBoundingClientRect() ?? null;
          return {
            placement: toastEl?.getAttribute("data-toast-placement") ?? "",
            toastRect: tb ? { top: tb.top, bottom: tb.bottom, left: tb.left, right: tb.right } : null,
            dialogRect: db ? { top: db.top, bottom: db.bottom, left: db.left, right: db.right } : null,
            zeroOverlap: Boolean(tb && db && tb.top >= 0 && tb.bottom <= db.top + 0.5)
          };
        });
        if (modalToastCheck.placement !== "modal-top" || !modalToastCheck.zeroOverlap) {
          throw new Error(`15l 弹窗打开期间 Toast 压盖弹窗顶边: ${JSON.stringify(modalToastCheck)}`);
        }

        const dialogTelemetry = await collectDomTelemetry(desktopPage);
        if (dialogTelemetry.horizontalOverflowPx > 0 || dialogTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15l 桌面账户与用量看板遥测异常: ${JSON.stringify(dialogTelemetry)}`);
        }
        const screenshot = await snap(desktopPage, "15l-desktop-account-local-usage.png");

        // 1024px 紧凑视口无水平溢出检查
        await desktopPage.setViewportSize({ width: 1024, height: 768 });
        await desktopPage.waitForTimeout(120);
        const compactTelemetry15l = await collectDomTelemetry(desktopPage);
        if (compactTelemetry15l.horizontalOverflowPx > 0) {
          throw new Error(`15l 1024px 紧凑视口下账户用量看板存在水平溢出: ${JSON.stringify(compactTelemetry15l)}`);
        }
        await desktopPage.setViewportSize({ width: 1440, height: 900 });

        await closeAnyModal(desktopPage);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });
        const telemetry = await collectDomTelemetry(desktopPage);
        return { screenshot, telemetry, dialogTelemetry, localCardText, kpiLocalValue, kpiLocalMeta, kpiSplitText };
      } finally {
        await desktopPage.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await closeAnyModal(desktopPage).catch(() => {});
      }
    });

    // 15m. Code 模式会话独立 Git Worktree 全流程闭环校验 (#105)
    await runScenario(scenarios, "15m-code-git-worktree", async () => {
      const rpcCall = async (method, params = {}) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: `15m-${method}-${Date.now()}`, method, params })
        });
        return res.json();
      };

      const runGit = (cwd, gitArgs) =>
        execFileSync("git", gitArgs, { cwd, encoding: "utf8", windowsHide: true }).trim();

      const waitSessionIdle = async (sessionId) => {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const det = (await rpcCall("session.get", { sessionId }))?.result;
          if (det?.session?.status === "idle") return det;
          await new Promise((r) => setTimeout(r, 80));
        }
        return (await rpcCall("session.get", { sessionId }))?.result;
      };

      const ensureLeftSidebar = async () => {
        await desktopPage
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 15_000 });
        const nav = desktopPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await nav.isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        await nav.waitFor({ state: "visible", timeout: 10_000 });
        return nav;
      };

      const ensureRightInspector = async () => {
        const right = desktopPage.locator('aside[aria-label="右侧检查器"]');
        if (!(await right.isVisible().catch(() => false))) {
          await desktopPage.locator('button[title="展开右侧检查器"]').click();
        }
        await right.waitFor({ state: "visible", timeout: 10_000 });
        return right;
      };

      const ensureTheme = async (target) => {
        await ensureLeftSidebar();
        const isDark = await desktopPage.evaluate(() => document.documentElement.classList.contains("dark"));
        if ((target === "dark") !== isDark) {
          await desktopPage
            .locator(`button[title="${target === "dark" ? "切换到深色主题" : "切换到浅色主题"}"]`)
            .click();
        }
        await desktopPage.waitForFunction(
          (want) => document.documentElement.classList.contains("dark") === (want === "dark"),
          target,
          { timeout: 5_000 }
        );
      };

      const origSettings = (await rpcCall("settings.get"))?.result;
      const origEnv = (await rpcCall("workspace.env"))?.result;
      const origRoot = origEnv?.activeRoot;
      const tempGitRepo = fs.mkdtempSync(path.join(os.tmpdir(), "th-e2e-git-wt-"));
      const createdSessionIds = [];
      let s1Worktree = null;
      let s2Worktree = null;

      try {
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        await ensureTheme("light");
        const nav = await ensureLeftSidebar();
        await ensureRightInspector();

        // 确保使用 auto 权限与可用 Mock 模型（免人工审批阻塞工具写盘）
        const hasEnabledModel =
          Boolean(origSettings?.activeModelId) &&
          (origSettings?.models ?? []).some((m) => m.id === origSettings.activeModelId && m.enabled !== false);
        if (!hasEnabledModel) {
          await rpcCall("settings.update", {
            permissionMode: "auto",
            worktreePreferences: { worktreeBranchPrefix: "th/", defaultUseWorktree: false },
            activeModelId: "prov-mock-105::mock-echo-agent",
            providers: [
              ...(origSettings?.providers ?? []).filter((p) => p.id !== "prov-mock-105"),
              { id: "prov-mock-105", name: "Mock Worktree 105", type: "mock", enabled: true }
            ],
            models: [
              ...(origSettings?.models ?? []).filter((m) => m.id !== "prov-mock-105::mock-echo-agent"),
              {
                id: "prov-mock-105::mock-echo-agent",
                providerId: "prov-mock-105",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock Worktree 105",
                enabled: true,
                reasoningEffort: "medium",
                contextWindowTokens: 128000,
                maxOutputTokens: 4096,
                temperature: 0.2,
                fallbackModels: []
              }
            ]
          });
        } else {
          await rpcCall("settings.update", {
            permissionMode: "auto",
            worktreePreferences: { worktreeBranchPrefix: "th/", defaultUseWorktree: false }
          });
        }

        // 1) 非 Git 目录（默认 E2E 临时工作区）下必须隐藏 Worktree 创建入口，且不再渲染双模式切换器
        await nav.getByRole("button", { name: "新建对话", exact: true }).click();
        await desktopPage.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 5_000 });
        if ((await nav.locator('div[role="tablist"][aria-label="工作模式"]').count()) !== 0) {
          throw new Error("15m 融合工作台不应再渲染工作模式切换器");
        }
        await desktopPage.waitForTimeout(150);
        const nonGitBarCount = await desktopPage.locator('[data-testid="new-session-worktree-toggle-bar"]').count();
        const nonGitFooterToggleCount = await desktopPage.locator('[data-testid="composer-worktree-toggle"]').count();
        const nonGitSidebarBtnCount = await desktopPage.locator('[data-testid="sidebar-new-worktree-session-btn"]').count();
        if (nonGitBarCount !== 0 || nonGitFooterToggleCount !== 0 || nonGitSidebarBtnCount !== 0) {
          throw new Error(`15m 非 Git 工作区不应显示 Worktree 入口: bar=${nonGitBarCount}, footer=${nonGitFooterToggleCount}, btn=${nonGitSidebarBtnCount}`);
        }

        // 2) 初始化并挂载真实 Git 仓库后刷新并选中 Git 锚点会话，校验无需切换模式即自动显示 Worktree 入口
        runGit(tempGitRepo, ["init"]);
        runGit(tempGitRepo, ["config", "user.name", "E2E Git Bot"]);
        runGit(tempGitRepo, ["config", "user.email", "e2e-git@example.com"]);
        fs.writeFileSync(path.join(tempGitRepo, "README.md"), "# E2E Git Worktree Repo\n", "utf8");
        runGit(tempGitRepo, ["add", "README.md"]);
        runGit(tempGitRepo, ["commit", "-m", "chore: initial commit"]);
        runGit(tempGitRepo, ["branch", "-M", "main"]);

        const anchorRes = await rpcCall("session.create", {
          title: "Git Repo Anchor 105",
          workspaceRoot: tempGitRepo
        });
        const anchorSession = anchorRes?.result;
        if (!anchorSession?.id) {
          throw new Error(`15m 无法创建 Git 锚点会话: ${JSON.stringify(anchorRes)}`);
        }
        createdSessionIds.push(anchorSession.id);

        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await desktopPage.locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]').first().waitFor({ state: "visible", timeout: 15_000 });
        const navGit = await ensureLeftSidebar();
        await ensureRightInspector();
        const anchorRowBtn = navGit.locator(`[data-session-id="${anchorSession.id}"] button`).first();
        await anchorRowBtn.waitFor({ state: "visible", timeout: 8_000 });
        await anchorRowBtn.click();
        await desktopPage.waitForFunction(
          () => Boolean(document.querySelector('aside[aria-label="右侧检查器"]')?.textContent?.includes("git:main")),
          undefined,
          { timeout: 8_000 }
        );

        await navGit.getByRole("button", { name: "新建对话", exact: true }).click();
        await desktopPage.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        const footerWorktreeToggle = desktopPage.locator('[data-testid="composer-worktree-toggle"]');
        await footerWorktreeToggle.waitFor({ state: "visible", timeout: 5_000 });
        await desktopPage.locator('[data-testid="sidebar-new-worktree-session-btn"]').waitFor({ state: "visible", timeout: 5_000 });

        // 3) 打开 Settings「Git Worktree 隔离偏好」，校验非法前缀拦截与合法保存
        await desktopPage.locator('button[title="设置"]').click();
        const settingsDialog = desktopPage.locator('div[role="dialog"][aria-label="设置"]');
        await settingsDialog.waitFor({ state: "visible", timeout: 5_000 });
        await settingsDialog.getByTestId("settings-nav-worktree").click();
        const worktreeSection = settingsDialog.locator('[data-testid="settings-worktree-preferences-section"]');
        await worktreeSection.waitFor({ state: "visible", timeout: 5_000 });
        await worktreeSection.evaluate((el) => el.scrollIntoView({ block: "center" }));

        const prefixInput = worktreeSection.locator('[data-testid="worktree-prefix-input"]');
        await prefixInput.fill("../oops");
        await worktreeSection.locator('[data-testid="worktree-prefix-error"]').waitFor({ state: "visible", timeout: 3_000 });
        const saveWorktreeBtn = worktreeSection.locator('[data-testid="save-worktree-preferences-btn"]');
        if (!(await saveWorktreeBtn.isDisabled())) {
          throw new Error("15m 非法 Worktree 前缀时保存按钮必须禁用");
        }
        await prefixInput.fill("feat/");
        await saveWorktreeBtn.click();
        await desktopPage.waitForFunction(
          () => {
            const btn = document.querySelector('[data-testid="save-worktree-preferences-btn"]');
            return document.querySelector('[data-testid="worktree-prefix-error"]') === null && Boolean(btn?.hasAttribute("disabled"));
          },
          undefined,
          { timeout: 8_000 }
        );
        const settingsTelemetry = await collectDomTelemetry(desktopPage);
        if (settingsTelemetry.horizontalOverflowPx > 0 || settingsTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15m Settings 代码偏好遥测异常: ${JSON.stringify(settingsTelemetry)}`);
        }
        const settingsShot = await snap(desktopPage, "15m-code-preferences-settings.png");
        await closeAnyModal(desktopPage);
        await settingsDialog.waitFor({ state: "hidden", timeout: 3_000 });

        // 4) 开启底栏 Worktree 开关创建并行会话 S1 并写 /shared.txt，校验 RightInspector 与 PTY cwd
        const switchBtn = desktopPage.locator('[data-testid="composer-worktree-toggle"]');
        if ((await switchBtn.getAttribute("aria-checked")) !== "true") {
          await switchBtn.click();
        }
        await sendPrompt(desktopPage, "[write:/shared.txt] alpha from worktree 1");
        await desktopPage
          .locator('[data-message-role="assistant"]')
          .filter({ has: desktopPage.locator('[data-tool-name="write_file"], code:text-is("write_file")') })
          .locator('[data-pill-kind="diff"]')
          .first()
          .waitFor({ state: "attached", timeout: 15_000 });

        const listAfterS1 = (await rpcCall("session.list"))?.result ?? [];
        const s1 = listAfterS1.find(
          (item) => item.worktree?.branch?.startsWith("feat/") && item.title?.includes("alpha from worktree 1")
        );
        if (!s1 || !s1.worktree) {
          throw new Error(`15m 未能找到带 feat/ 前缀的会话 S1: ${JSON.stringify(listAfterS1.slice(0, 3))}`);
        }
        createdSessionIds.push(s1.id);
        s1Worktree = s1.worktree;
        await waitSessionIdle(s1.id);

        const rightInspector = await ensureRightInspector();
        const wtCard = rightInspector.locator('[data-testid="environment-worktree-card"]');
        await wtCard.waitFor({ state: "visible", timeout: 8_000 });
        const uiBranch = (await wtCard.locator('[data-testid="environment-worktree-branch"]').innerText()).trim();
        const uiPath = (await wtCard.locator('[data-testid="environment-worktree-path"]').innerText()).trim();
        if (uiBranch !== s1.worktree.branch || uiPath !== s1.worktree.path) {
          throw new Error(`15m RightInspector Worktree 信息不匹配: ui=(${uiBranch}, ${uiPath}), expected=(${s1.worktree.branch}, ${s1.worktree.path})`);
        }

        // 校验运行环境 Git 分支摘要行单行省略且变更数严格单行不折行（#162）
        await rightInspector.locator('[data-testid="environment-git-dirty-count"]').waitFor({
          state: "visible",
          timeout: 5_000
        });
        const gitSummaryCheck = await desktopPage.evaluate((expectedBranch) => {
          const inspector = document.querySelector('aside[aria-label="右侧检查器"]');
          const summary = inspector?.querySelector('[data-testid="environment-git-summary"]');
          const branchEl = inspector?.querySelector('[data-testid="environment-git-branch"]');
          const dirtyEl = inspector?.querySelector('[data-testid="environment-git-dirty-count"]');
          const inspectorRect = inspector?.getBoundingClientRect() ?? null;
          const summaryRect = summary?.getBoundingClientRect() ?? null;
          const branchRect = branchEl?.getBoundingClientRect() ?? null;
          const dirtyRect = dirtyEl?.getBoundingClientRect() ?? null;
          const branchStyle = branchEl ? getComputedStyle(branchEl) : null;
          const dirtyStyle = dirtyEl ? getComputedStyle(dirtyEl) : null;
          let dirtyLineCount = 0;
          if (dirtyEl) {
            const range = document.createRange();
            range.selectNodeContents(dirtyEl);
            const tops = new Set(Array.from(range.getClientRects()).map((r) => Math.round(r.top)));
            dirtyLineCount = tops.size;
          }
          return {
            branchText: branchEl?.textContent?.trim() ?? "",
            branchTitle: branchEl?.getAttribute("title") ?? "",
            expectedTitle: `git:${expectedBranch}`,
            branchTextOverflow: branchStyle?.textOverflow ?? "",
            branchWhiteSpace: branchStyle?.whiteSpace ?? "",
            dirtyText: dirtyEl?.textContent?.trim() ?? "",
            dirtyWhiteSpace: dirtyStyle?.whiteSpace ?? "",
            dirtyLineCount,
            summaryHeightPx: summaryRect ? Math.round(summaryRect.height) : 0,
            branchHeightPx: branchRect ? Math.round(branchRect.height) : 0,
            dirtyHeightPx: dirtyRect ? Math.round(dirtyRect.height) : 0,
            sameSingleRow: Boolean(
              summaryRect &&
                branchRect &&
                dirtyRect &&
                summaryRect.height <= 24 &&
                branchRect.height <= 24 &&
                dirtyRect.height <= 24 &&
                Math.abs(branchRect.top - dirtyRect.top) <= 4
            ),
            withinInspector: Boolean(
              inspectorRect &&
                branchRect &&
                dirtyRect &&
                branchRect.right <= inspectorRect.right + 0.5 &&
                dirtyRect.right <= inspectorRect.right + 0.5
            )
          };
        }, s1.worktree.branch);
        if (
          gitSummaryCheck.branchTitle !== gitSummaryCheck.expectedTitle ||
          gitSummaryCheck.branchTextOverflow !== "ellipsis" ||
          gitSummaryCheck.branchWhiteSpace !== "nowrap" ||
          gitSummaryCheck.dirtyWhiteSpace !== "nowrap" ||
          gitSummaryCheck.dirtyLineCount !== 1 ||
          !gitSummaryCheck.sameSingleRow ||
          !gitSummaryCheck.withinInspector
        ) {
          throw new Error(`15m 右侧检查器 Git 摘要行单行截断与变更数不折行校验失败: ${JSON.stringify(gitSummaryCheck)}`);
        }

        // 打开终端（若 Code 模式已自动展开则直接复用），确认 S1 的 PTY cwd 指向 s1.worktree.path
        const termSection = desktopPage.locator('section[aria-label="终端"]');
        if (!(await termSection.isVisible().catch(() => false))) {
          await desktopPage.keyboard.press("Control+`");
        }
        await termSection.waitFor({ state: "visible", timeout: 8_000 });
        let s1Ptys = [];
        const ptyDeadline = Date.now() + 8_000;
        while (Date.now() < ptyDeadline) {
          s1Ptys = (await rpcCall("terminal.list", { sessionId: s1.id }))?.result ?? [];
          if (s1Ptys.length > 0) break;
          await desktopPage.waitForTimeout(150);
        }
        if (
          s1Ptys.length === 0 ||
          path.resolve(s1Ptys[0].cwd).toLowerCase() !== path.resolve(s1.worktree.path).toLowerCase()
        ) {
          throw new Error(`15m S1 终端 cwd 未绑定到独立 Worktree: ${JSON.stringify(s1Ptys)}`);
        }

        const activeTelemetry = await collectDomTelemetry(desktopPage);
        if (activeTelemetry.horizontalOverflowPx > 0 || activeTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15m Worktree 激活工作台遥测异常: ${JSON.stringify(activeTelemetry)}`);
        }
        const activeShot = await snap(desktopPage, "15m-code-worktree-active.png");

        // 关闭终端面板，避免遮挡后续 Diff 审查
        const closeTermBtn1 = termSection.locator('button[title="关闭终端"], button[aria-label="关闭终端"]').first();
        if (await closeTermBtn1.isVisible().catch(() => false)) {
          await closeTermBtn1.click();
        } else {
          await desktopPage.keyboard.press("Control+`");
        }
        await termSection.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {});

        // 5) 点击侧边栏快捷入口再建并行 Worktree 会话 S2 并写入同一相对路径 /shared.txt
        await navGit.locator('[data-testid="sidebar-new-worktree-session-btn"]').click();
        await desktopPage.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 5_000 });
        await sendPrompt(desktopPage, "[write:/shared.txt] beta from worktree 2");
        await desktopPage
          .locator('[data-message-role="assistant"]')
          .filter({ has: desktopPage.locator('[data-tool-name="write_file"], code:text-is("write_file")') })
          .locator('[data-pill-kind="diff"]')
          .first()
          .waitFor({ state: "attached", timeout: 15_000 });

        const listAfterS2 = (await rpcCall("session.list"))?.result ?? [];
        const s2 = listAfterS2.find(
          (item) => item.id !== s1.id && item.worktree?.branch?.startsWith("feat/") && item.title?.includes("beta from worktree 2")
        );
        if (!s2 || !s2.worktree) {
          throw new Error(`15m 未能找到并行 Worktree 会话 S2: ${JSON.stringify(listAfterS2.slice(0, 4))}`);
        }
        createdSessionIds.push(s2.id);
        s2Worktree = s2.worktree;
        await waitSessionIdle(s2.id);

        if (path.resolve(s1.worktree.path) === path.resolve(s2.worktree.path)) {
          throw new Error("15m 并行 Worktree 会话目录发生碰撞");
        }
        const s1Content = fs.readFileSync(path.join(s1.worktree.path, "shared.txt"), "utf8");
        const s2Content = fs.readFileSync(path.join(s2.worktree.path, "shared.txt"), "utf8");
        if (
          !s1Content.includes("alpha from worktree 1") ||
          !s2Content.includes("beta from worktree 2") ||
          fs.existsSync(path.join(tempGitRepo, "shared.txt"))
        ) {
          throw new Error(`15m 两会话文件隔离校验失败: s1=${s1Content}, s2=${s2Content}`);
        }

        // 打开 Diff Reviewer，确认 S2 显示 beta、切回 S1 显示 alpha
        const diffToggle = desktopPage.locator('button[title="打开/关闭 Diff 审查"]');
        await diffToggle.click();
        const diffPane = desktopPage.locator('section[aria-label="Diff 审查"]');
        await diffPane.waitFor({ state: "visible", timeout: 5_000 });
        await diffPane.locator('text=beta from worktree 2').first().waitFor({ state: "visible", timeout: 5_000 });

        await navGit.locator(`[data-session-id="${s1.id}"] button`).first().click();
        await diffPane.locator('text=alpha from worktree 1').first().waitFor({ state: "visible", timeout: 8_000 });
        await diffToggle.click();
        await diffPane.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {});

        // 6) 删除 S1 触发 Worktree 安全清理弹窗：校验 dirty 阻断、合并引导与强制清理
        await navGit.locator(`[data-session-id="${s1.id}"] button`).first().click({ button: "right" });
        const ctxMenu1 = desktopPage.locator('div[role="menu"][aria-label="上下文菜单"]');
        await ctxMenu1.waitFor({ state: "visible", timeout: 5_000 });
        await ctxMenu1.locator('button[role="menuitem"]', { hasText: "删除" }).first().click();

        const cleanupDialog = desktopPage.locator('[data-testid="worktree-cleanup-dialog"]');
        await cleanupDialog.waitFor({ state: "visible", timeout: 5_000 });
        await cleanupDialog.locator('[data-testid="worktree-dirty-warning"]').waitFor({ state: "visible", timeout: 8_000 });
        await cleanupDialog.locator('[data-testid="worktree-merge-guide"]').waitFor({ state: "visible", timeout: 5_000 });
        const confirmCleanupBtn = cleanupDialog.locator('[data-testid="worktree-cleanup-confirm-btn"]');
        if (!(await confirmCleanupBtn.isDisabled())) {
          throw new Error("15m Worktree 存在未提交变更时，未勾选风险确认前确认按钮必须禁用");
        }
        await cleanupDialog.locator('[data-testid="worktree-delete-branch-checkbox"]').check();
        await cleanupDialog.locator('[data-testid="worktree-force-cleanup-checkbox"]').check();
        await desktopPage.waitForTimeout(220);
        const cleanupShot = await snap(desktopPage, "15m-code-worktree-cleanup-dialog.png");

        // 在深色 + 1024px 视口检查弹窗零溢出且确认弹窗在响应式断点切换时不被卸载
        await desktopPage.setViewportSize({ width: 1024, height: 768 });
        await desktopPage.waitForTimeout(120);
        await cleanupDialog.waitFor({ state: "visible", timeout: 3_000 });
        const dialogCompactTelemetry = await collectDomTelemetry(desktopPage);
        if (dialogCompactTelemetry.horizontalOverflowPx > 0 || dialogCompactTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15m 1024px Worktree 清理弹窗遥测异常: ${JSON.stringify(dialogCompactTelemetry)}`);
        }
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        await confirmCleanupBtn.waitFor({ state: "visible", timeout: 3_000 });

        await confirmCleanupBtn.click();
        await cleanupDialog.waitFor({ state: "hidden", timeout: 12_000 });

        // 7) 归档 S2 并勾选清理与删分支，确认两处磁盘目录与 git worktree list 均零残留
        await ensureLeftSidebar();
        await navGit.locator(`[data-session-id="${s2.id}"] button`).first().click({ button: "right" });
        const ctxMenu2 = desktopPage.locator('div[role="menu"][aria-label="上下文菜单"]');
        await ctxMenu2.waitFor({ state: "visible", timeout: 5_000 });
        await ctxMenu2.locator('button[role="menuitem"]', { hasText: "归档" }).first().click();

        await cleanupDialog.waitFor({ state: "visible", timeout: 5_000 });
        await cleanupDialog.locator('[data-testid="worktree-dirty-warning"]').waitFor({ state: "visible", timeout: 8_000 });
        await cleanupDialog.locator('[data-testid="worktree-delete-branch-checkbox"]').check();
        await cleanupDialog.locator('[data-testid="worktree-force-cleanup-checkbox"]').check();
        await confirmCleanupBtn.click();
        await cleanupDialog.waitFor({ state: "hidden", timeout: 12_000 });

        if (fs.existsSync(s1.worktree.path) || fs.existsSync(s2.worktree.path)) {
          throw new Error(`15m 确认清理后磁盘仍存在残留 Worktree 目录: s1=${fs.existsSync(s1.worktree.path)}, s2=${fs.existsSync(s2.worktree.path)}`);
        }
        const wtPorcelain = runGit(tempGitRepo, ["worktree", "list", "--porcelain"]);
        if (wtPorcelain.includes(s1.id) || wtPorcelain.includes(s2.id)) {
          throw new Error(`15m git worktree list 仍存在残留条目: ${wtPorcelain}`);
        }
        const remainingFeatBranches = runGit(tempGitRepo, ["branch", "--list", "feat/*"]);
        if (remainingFeatBranches) {
          throw new Error(`15m 勾选删分支后仍存在 feat/* 分支: ${remainingFeatBranches}`);
        }

        // 深色主题验证整体工作台无异常
        await ensureTheme("dark");
        const darkTelemetry = await collectDomTelemetry(desktopPage);
        if (!darkTelemetry.darkTheme || darkTelemetry.horizontalOverflowPx > 0 || darkTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15m 深色主题遥测异常: ${JSON.stringify(darkTelemetry)}`);
        }
        await ensureTheme("light");

        return {
          settingsShot,
          activeShot,
          cleanupShot,
          telemetry: activeTelemetry,
          settingsTelemetry,
          dialogCompactTelemetry,
          darkTelemetry,
          s1Branch: s1.worktree.branch,
          s2Branch: s2.worktree.branch
        };
      } finally {
        await desktopPage.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await closeAnyModal(desktopPage).catch(() => {});
        const closeTerm = desktopPage.locator('section[aria-label="终端"] button[title="关闭终端"], section[aria-label="终端"] button[aria-label="关闭终端"]').first();
        if (await closeTerm.isVisible().catch(() => false)) {
          await closeTerm.click().catch(() => {});
        }
        const lightBtn = desktopPage.locator('button[title="切换到浅色主题"]');
        if (await lightBtn.isVisible().catch(() => false)) {
          await lightBtn.click().catch(() => {});
        }
        for (const sid of createdSessionIds) {
          await rpcCall("session.delete", {
            sessionId: sid,
            removeWorktree: true,
            forceRemoveWorktree: true,
            deleteWorktreeBranch: true
          }).catch(() => {});
        }
        if (s1Worktree?.path && fs.existsSync(s1Worktree.path)) {
          fs.rmSync(s1Worktree.path, { recursive: true, force: true });
        }
        if (s2Worktree?.path && fs.existsSync(s2Worktree.path)) {
          fs.rmSync(s2Worktree.path, { recursive: true, force: true });
        }
        if (origSettings) {
          await rpcCall("settings.update", {
            permissionMode: origSettings.permissionMode ?? "auto",
            activeModelId: origSettings.activeModelId ?? "",
            providers: origSettings.providers ?? [],
            models: origSettings.models ?? [],
            worktreePreferences: origSettings.worktreePreferences ?? {
              worktreeBranchPrefix: "th/",
              defaultUseWorktree: false
            }
          }).catch(() => {});
        }
        if (origRoot) {
          await rpcCall("workspace.mount", { rootPath: origRoot }).catch(() => {});
        }
        fs.rmSync(tempGitRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    // 23b. Issue #223：Desktop 本机模式列表/对话骨架加载态、150ms 快响防闪烁与失败重试
    await runScenario(scenarios, "23b-local-session-loading-skeletons", async () => {
      const rpcLocal = async (method, params = {}, id = `23b-${Date.now()}`) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`23b Local RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const createdLocalIds = [];
      let localDelayMode = "none"; // "none" | "slow" | "error_get"
      let routeActive23b = true;
      let bGatePromise = null;
      let resolveBGate = null;
      let origSettings = null;

      try {
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        origSettings = await rpcLocal("settings.get", {}, "23b-orig-settings");
        const mockModel = (origSettings?.models ?? []).find(
          (m) => m.enabled && (m.provider === "mock" || String(m.model).includes("mock"))
        );
        if (mockModel && origSettings?.activeModelId !== mockModel.id) {
          await rpcLocal("settings.update", { activeModelId: mockModel.id }, "23b-set-mock");
        }

        const l1 = await rpcLocal("session.create", { title: "本机骨架验证会话 A" }, "23b-c1");
        const l2 = await rpcLocal("session.create", { title: "本机骨架验证会话 B" }, "23b-c2");
        createdLocalIds.push(l1.id, l2.id);
        await rpcLocal("session.send", { sessionId: l1.id, content: "本机会话 A 内容" }, "23b-s1");
        await rpcLocal("session.send", { sessionId: l2.id, content: "本机会话 B 目标内容" }, "23b-s2");
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const d1 = await rpcLocal("session.get", { sessionId: l1.id }, `23b-p1-${Date.now()}`);
          const d2 = await rpcLocal("session.get", { sessionId: l2.id }, `23b-p2-${Date.now()}`);
          if (d1?.session?.status === "idle" && d2?.session?.status === "idle") break;
          await new Promise((r) => setTimeout(r, 80));
        }

        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        const sidebar = desktopPage.locator('aside[aria-label="左侧导航栏"]');
        await sidebar.waitFor({ state: "visible", timeout: 15_000 });
        const localRowA = sidebar.locator(`[data-session-id="${l1.id}"] button`).first();
        const localRowB = sidebar.locator(`[data-session-id="${l2.id}"] button`).first();
        await localRowA.waitFor({ state: "visible", timeout: 8_000 });
        await localRowB.waitFor({ state: "visible", timeout: 8_000 });

        // 1. 本机正常快响（<150ms）：点击切换不应闪出 chat-thread-skeleton
        await localRowA.click();
        await desktopPage
          .locator('[data-message-role="assistant"]')
          .filter({ hasText: "本机会话 A 内容" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });
        await localRowB.click();
        await desktopPage
          .locator('[data-message-role="assistant"]')
          .filter({ hasText: "本机会话 B 目标内容" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });
        if ((await desktopPage.getByTestId("chat-thread-skeleton").count()) !== 0) {
          throw new Error("23b 本机快响切换不应展示 chat-thread-skeleton");
        }

        // 2. 注入阻塞门控并模拟本机缓存过期，验证本机冷加载列表时展示骨架且不出现「暂无对话记录」或空白欢迎页
        const safeContinue23b = async (route) => {
          if (!routeActive23b) return;
          try {
            await route.continue();
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (
              msg.includes("Route is already handled") ||
              msg.includes("Target page, context or browser has been closed")
            ) {
              return;
            }
            throw err;
          }
        };
        await desktopPage.route("**/rpc", async (route) => {
          const req = route.request();
          let parsed = null;
          try {
            parsed = req.postDataJSON();
          } catch {
            parsed = null;
          }
          if (
            localDelayMode === "slow" &&
            parsed &&
            (parsed.method === "session.list" || parsed.method === "session.get") &&
            bGatePromise
          ) {
            await bGatePromise;
            await safeContinue23b(route);
            return;
          }
          if (localDelayMode === "error_get" && parsed && parsed.method === "session.get") {
            if (!routeActive23b) return;
            await route
              .fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: parsed.id,
                  error: { code: -32000, message: "本机守护进程读取超时" }
                })
              })
              .catch(() => {});
            return;
          }
          await safeContinue23b(route);
        });

        await desktopPage.getByTestId("session-source-cloud-btn").click();
        await desktopPage
          .locator('[data-testid="session-source-cloud-btn"][aria-selected="true"]')
          .waitFor({ state: "visible", timeout: 10_000 });
        await desktopPage.waitForFunction(
          () =>
            Boolean(
              document.querySelector('[data-testid="session-source-local-btn"]') &&
                !document.querySelector('[data-testid="session-source-local-btn"]')?.hasAttribute("disabled")
            ),
          undefined,
          { timeout: 10_000 }
        );
        await desktopPage.evaluate(() => {
          const realNow = Date.now;
          window.__auditRealDateNow23b = realNow;
          const base = realNow();
          Date.now = () => base + 6 * 60 * 1000;
        });
        bGatePromise = new Promise((res) => {
          resolveBGate = res;
        });
        localDelayMode = "slow";
        await desktopPage.getByTestId("session-source-local-btn").click();
        await desktopPage.evaluate(() => {
          if (window.__auditRealDateNow23b) {
            Date.now = window.__auditRealDateNow23b;
            delete window.__auditRealDateNow23b;
          }
        });
        const sidebarAfterReload = desktopPage.locator('aside[aria-label="左侧导航栏"]');
        const localListSkeleton = sidebarAfterReload.getByTestId("sidebar-sessions-skeleton");
        await localListSkeleton.waitFor({ state: "visible", timeout: 5_000 });
        if (((await sidebarAfterReload.textContent()) ?? "").includes("暂无对话记录")) {
          throw new Error("23b 本机冷加载期间不得闪出「暂无对话记录」");
        }
        if ((await desktopPage.getByTestId("empty-session-welcome-wrapper").count()) !== 0) {
          throw new Error("23b 本机冷加载期间不得闪出空白欢迎页");
        }
        localDelayMode = "none";
        if (resolveBGate) {
          resolveBGate();
          resolveBGate = null;
          bGatePromise = null;
        }
        await localRowA.waitFor({ state: "visible", timeout: 10_000 });

        // 3. 本机慢响应点开会话 B：立即选中、展示对话骨架（浅色）、返回真实内容
        await localRowA.click();
        await desktopPage
          .locator('[data-message-role="assistant"]')
          .filter({ hasText: "本机会话 A 内容" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });
        bGatePromise = new Promise((res) => {
          resolveBGate = res;
        });
        localDelayMode = "slow";

        await localRowB.click();
        const localChatSkeleton = desktopPage.getByTestId("chat-thread-skeleton");
        await localChatSkeleton.waitFor({ state: "visible", timeout: 5_000 });
        const localChatTelemetry = await collectDomTelemetry(desktopPage);
        if (localChatTelemetry.horizontalOverflowPx > 0) {
          throw new Error(`23b 本机对话骨架布局溢出: ${JSON.stringify(localChatTelemetry)}`);
        }
        const localChatSkeletonShot = await snap(desktopPage, "23c-local-chat-skeleton-light.png");
        localDelayMode = "none";
        if (resolveBGate) {
          resolveBGate();
          resolveBGate = null;
          bGatePromise = null;
        }
        await localChatSkeleton.waitFor({ state: "hidden", timeout: 10_000 });
        await desktopPage
          .locator('[data-message-role="assistant"]')
          .filter({ hasText: "本机会话 B 目标内容" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });

        // 4. 本机 session.get 失败与重试恢复
        localDelayMode = "error_get";
        await localRowA.click();
        const localErrCard = desktopPage.getByTestId("chat-session-load-error");
        await localErrCard.waitFor({ state: "visible", timeout: 8_000 });
        if (((await localErrCard.textContent()) ?? "").includes("同步失败")) {
          throw new Error("23b 本机加载失败卡片不得含「同步失败」");
        }
        localDelayMode = "none";
        await desktopPage.getByTestId("chat-session-load-retry-btn").click();
        await localErrCard.waitFor({ state: "hidden", timeout: 8_000 });
        await desktopPage
          .locator('[data-message-role="assistant"]')
          .filter({ hasText: "本机会话 A 内容" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });

        return {
          localChatSkeletonShot,
          localChatTelemetry
        };
      } finally {
        routeActive23b = false;
        localDelayMode = "none";
        if (resolveBGate) {
          resolveBGate();
          resolveBGate = null;
        }
        bGatePromise = null;
        await desktopPage
          .evaluate(() => {
            if (window.__auditRealDateNow23b) {
              Date.now = window.__auditRealDateNow23b;
              delete window.__auditRealDateNow23b;
            }
          })
          .catch(() => {});
        await new Promise((r) => setTimeout(r, 20));
        await desktopPage.unroute("**/rpc").catch(() => {});
        const localBtn = desktopPage.getByTestId("session-source-local-btn");
        if (await localBtn.isVisible().catch(() => false)) {
          await localBtn.click().catch(() => {});
        }
        for (const sid of createdLocalIds) {
          await rpcLocal("session.delete", { sessionId: sid }, `23b-del-${sid}`).catch(() => {});
        }
        if (origSettings?.activeModelId) {
          await rpcLocal("settings.update", { activeModelId: origSettings.activeModelId }, "23b-restore-model").catch(
            () => {}
          );
        }
        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    // 23c. Issue #227：本机/云端切换时会话列表与当前对话内存缓存、先展示再后台刷新与失败保留
    await runScenario(scenarios, "23c-session-memory-cache-roundtrip", async () => {
      const rpcLocal227 = async (method, params = {}, id = `227-local-${Date.now()}`) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`23c Local RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };
      const rpcCloud227 = async (method, params = {}, id = `227-cloud-${Date.now()}`) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`23c Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const pollIdle = async (rpcFn, sessionId, label) => {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const det = await rpcFn("session.get", { sessionId }, `227-poll-${Date.now()}`);
          if (det?.session?.status === "idle") return det;
          await new Promise((r) => setTimeout(r, 80));
        }
        throw new Error(`23c 等待会话 idle 超时: ${label}`);
      };

      let origLocalSettings = null;
      let origCloudSettings = null;
      let localSettingsPatched = false;
      let cloudSettingsPatched = false;
      const createdLocalIds = [];
      const createdCloudIds = [];
      let routeMode = "none"; // "none" | "gate_local" | "gate_cloud" | "error_cloud"
      let routeActive23c = true;
      let localGatePromise = null;
      let resolveLocalGate = null;
      let cloudGatePromise = null;
      let resolveCloudGate = null;
      const safeContinue23c = async (route) => {
        if (!routeActive23c) return;
        try {
          await route.continue();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (
            msg.includes("Route is already handled") ||
            msg.includes("Target page, context or browser has been closed")
          ) {
            return;
          }
          throw err;
        }
      };

      try {
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        origLocalSettings = await rpcLocal227("settings.get", {}, "227-orig-local-settings");
        origCloudSettings = await rpcCloud227("settings.get", {}, "227-orig-cloud-settings");

        const localMock = (origLocalSettings?.models ?? []).find(
          (m) => m.enabled !== false && (m.provider === "mock" || String(m.model).includes("mock"))
        );
        if (!localMock) {
          await rpcLocal227(
            "settings.update",
            {
              activeModelId: "prov-mock-227::mock-echo-agent",
              providers: [
                ...(origLocalSettings?.providers ?? []).filter((p) => p.id !== "prov-mock-227"),
                { id: "prov-mock-227", name: "Mock Cache 227", type: "mock", enabled: true }
              ],
              models: [
                ...(origLocalSettings?.models ?? []).filter(
                  (m) => m.id !== "prov-mock-227::mock-echo-agent"
                ),
                {
                  id: "prov-mock-227::mock-echo-agent",
                  providerId: "prov-mock-227",
                  provider: "mock",
                  model: "mock-echo-agent",
                  label: "Mock Cache 227",
                  enabled: true,
                  supportsReasoning: true,
                  reasoningEffort: "medium",
                  contextWindowTokens: 128000,
                  maxOutputTokens: 4096,
                  temperature: 0.2,
                  fallbackModels: []
                }
              ]
            },
            "227-patch-local-model"
          );
          localSettingsPatched = true;
        } else if (origLocalSettings?.activeModelId !== localMock.id) {
          await rpcLocal227("settings.update", { activeModelId: localMock.id }, "227-sel-local-mock");
          localSettingsPatched = true;
        }

        const cloudMock = (origCloudSettings?.models ?? []).find(
          (m) => m.enabled !== false && (m.provider === "mock" || String(m.model).includes("mock"))
        );
        if (cloudMock && origCloudSettings?.activeModelId !== cloudMock.id) {
          await rpcCloud227("settings.update", { activeModelId: cloudMock.id }, "227-sel-cloud-mock");
          cloudSettingsPatched = true;
        }

        const l1 = await rpcLocal227("session.create", { title: "缓存验证本机一" }, "227-l1");
        createdLocalIds.push(l1.id);
        await rpcLocal227("session.send", { sessionId: l1.id, content: "本机缓存初始消息_227" }, "227-send-l1");
        await pollIdle(rpcLocal227, l1.id, "l1");

        const c1 = await rpcCloud227("session.create", { title: "缓存验证云端一" }, "227-c1");
        createdCloudIds.push(c1.id);
        await rpcCloud227("session.send", { sessionId: c1.id, content: "云端缓存初始消息_227" }, "227-send-c1");
        await pollIdle(rpcCloud227, c1.id, "c1");

        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        const sidebar = desktopPage.locator('aside[aria-label="左侧导航栏"]');
        await sidebar.waitFor({ state: "visible", timeout: 15_000 });
        if (!(await desktopPage.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          const expandRight = desktopPage.getByRole("button", { name: "展开右侧检查器", exact: true });
          if (await expandRight.isVisible().catch(() => false)) {
            await expandRight.click();
            await desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
          }
        }
        await sidebar.locator(`[data-session-id="${l1.id}"] button`).first().waitFor({ state: "visible", timeout: 10_000 });
        await sidebar.locator(`[data-session-id="${l1.id}"] button`).first().click();
        const mainCol = desktopPage.locator('[data-testid="main-conversation-column"]');
        await mainCol.getByText("本机缓存初始消息_227").first().waitFor({ state: "visible", timeout: 10_000 });

        await desktopPage.route("**/rpc", async (route) => {
          const req = route.request();
          const url = req.url();
          let parsed = null;
          try {
            parsed = req.postDataJSON();
          } catch {
            parsed = null;
          }
          const isLocalReq = url.startsWith(serverUrl);
          const isCloudReq = url.startsWith(controlPlaneUrl);
          if (
            routeMode === "gate_local" &&
            isLocalReq &&
            parsed &&
            (parsed.method === "session.list" || parsed.method === "session.get") &&
            localGatePromise
          ) {
            await localGatePromise;
          } else if (
            routeMode === "gate_cloud" &&
            isCloudReq &&
            parsed &&
            (parsed.method === "session.list" || parsed.method === "session.get") &&
            cloudGatePromise
          ) {
            await cloudGatePromise;
          } else if (
            routeMode === "error_cloud" &&
            isCloudReq &&
            parsed &&
            (parsed.method === "session.get" || parsed.method === "session.list")
          ) {
            if (!routeActive23c) return;
            await route
              .fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: parsed.id,
                  error: { code: -32000, message: "模拟云端刷新超时 (504)" }
                })
              })
              .catch(() => {});
            return;
          }
          await safeContinue23c(route);
        });

        // A. 首次切云端（未命中缓存）：阻塞 cloud 请求验证 #223 列表骨架，放行后加载并建立云端缓存
        cloudGatePromise = new Promise((res) => {
          resolveCloudGate = res;
        });
        routeMode = "gate_cloud";
        await desktopPage.getByTestId("session-source-cloud-btn").click();
        await sidebar.getByTestId("sidebar-sessions-skeleton").waitFor({ state: "visible", timeout: 5_000 });
        if (((await sidebar.textContent()) ?? "").includes("暂无对话记录")) {
          throw new Error("23c 首次切云端骨架期不应闪出「暂无对话记录」");
        }
        if ((await desktopPage.getByTestId("empty-session-welcome-wrapper").count()) !== 0) {
          throw new Error("23c 首次切云端骨架期不应闪出空白欢迎页");
        }
        routeMode = "none";
        if (resolveCloudGate) {
          resolveCloudGate();
          resolveCloudGate = null;
          cloudGatePromise = null;
        }
        await sidebar.locator(`[data-session-id="${c1.id}"] button`).first().waitFor({ state: "visible", timeout: 10_000 });
        await sidebar.locator(`[data-session-id="${c1.id}"] button`).first().click();
        await mainCol.getByText("云端缓存初始消息_227").first().waitFor({ state: "visible", timeout: 10_000 });

        // B. 云端期间本机服务端新增 l2 与更新 l1；切回本机时先 0ms 展示缓存，挂起服务端期无骨架/空态/串读，放行后无缝更新
        const l2 = await rpcLocal227("session.create", { title: "缓存后台本机二" }, "227-l2");
        createdLocalIds.push(l2.id);
        await rpcLocal227("session.send", { sessionId: l1.id, content: "本机后台更新消息_227" }, "227-send-l1-2");
        await pollIdle(rpcLocal227, l1.id, "l1-updated");

        localGatePromise = new Promise((res) => {
          resolveLocalGate = res;
        });
        routeMode = "gate_local";
        await desktopPage.getByTestId("session-source-local-btn").click();

        await desktopPage.waitForFunction(
          () => document.querySelector('[data-testid="environment-host-label"]')?.textContent?.trim() === "本机",
          undefined,
          { timeout: 5_000 }
        );
        await sidebar.locator(`[data-session-id="${l1.id}"]`).waitFor({ state: "visible", timeout: 3_000 });
        await mainCol.getByText("本机缓存初始消息_227").first().waitFor({ state: "visible", timeout: 3_000 });

        if ((await sidebar.getByTestId("sidebar-sessions-skeleton").count()) !== 0) {
          throw new Error("23c 切回本机命中缓存不得闪出列表骨架");
        }
        if ((await desktopPage.getByTestId("chat-thread-skeleton").count()) !== 0) {
          throw new Error("23c 切回本机命中缓存不得闪出对话骨架");
        }
        if ((await desktopPage.getByTestId("empty-session-welcome-wrapper").count()) !== 0) {
          throw new Error("23c 切回本机命中缓存不得闪出空白欢迎页");
        }
        const sidebarBeforeLocalRefresh = (await sidebar.textContent()) ?? "";
        if (sidebarBeforeLocalRefresh.includes("暂无对话记录")) {
          throw new Error("23c 切回本机命中缓存不得闪出「暂无对话记录」");
        }
        if ((await sidebar.locator(`[data-session-id="${c1.id}"]`).count()) !== 0) {
          throw new Error("23c 切回本机列表不得混入云端会话");
        }
        if (sidebarBeforeLocalRefresh.includes("同步中") || sidebarBeforeLocalRefresh.includes("已同步")) {
          throw new Error("23c 正常态不得出现「同步中 / 已同步」文案");
        }

        // 放行本机后台 RPC，校验新增 l2 与更新消息无闪落位
        routeMode = "none";
        if (resolveLocalGate) {
          resolveLocalGate();
          resolveLocalGate = null;
          localGatePromise = null;
        }
        await sidebar.locator(`[data-session-id="${l2.id}"]`).waitFor({ state: "visible", timeout: 10_000 });
        await mainCol.getByText("本机后台更新消息_227").first().waitFor({ state: "visible", timeout: 10_000 });

        const localListServer = await rpcLocal227("session.list", {}, "227-check-local-isolation");
        if (localListServer.some((item) => item.id === c1.id)) {
          throw new Error("23c 本机守护进程 SQLite 列表不得包含云端会话");
        }

        // C. 本机期间云端服务端重命名 c1 并追加消息；切回云端先展示缓存，放行后无缝更新
        await rpcCloud227(
          "session.update",
          { sessionId: c1.id, title: "缓存验证云端一（后台已更新）" },
          "227-rename-c1"
        );
        await rpcCloud227("session.send", { sessionId: c1.id, content: "云端后台更新消息_227" }, "227-send-c1-2");
        await pollIdle(rpcCloud227, c1.id, "c1-updated");

        cloudGatePromise = new Promise((res) => {
          resolveCloudGate = res;
        });
        routeMode = "gate_cloud";
        await desktopPage.getByTestId("session-source-cloud-btn").click();
        await desktopPage.locator('[data-testid="session-source-cloud-btn"][aria-selected="true"]').waitFor({ state: "visible", timeout: 5_000 });
        if ((await desktopPage.locator('[data-testid="desktop-cloud-workspace-bar"]').count()) !== 0) {
          throw new Error("23c Desktop 云端模式下不得展示工作区切换栏");
        }
        await sidebar.locator(`[data-session-id="${c1.id}"]`).waitFor({ state: "visible", timeout: 3_000 });
        await mainCol.getByText("云端缓存初始消息_227").first().waitFor({ state: "visible", timeout: 3_000 });

        if ((await sidebar.getByTestId("sidebar-sessions-skeleton").count()) !== 0) {
          throw new Error("23c 切回云端命中缓存不得闪出列表骨架");
        }
        if ((await desktopPage.getByTestId("chat-thread-skeleton").count()) !== 0) {
          throw new Error("23c 切回云端命中缓存不得闪出对话骨架");
        }
        if ((await sidebar.locator(`[data-session-id="${l1.id}"]`).count()) !== 0) {
          throw new Error("23c 切回云端列表不得混入本机会话");
        }

        routeMode = "none";
        if (resolveCloudGate) {
          resolveCloudGate();
          resolveCloudGate = null;
          cloudGatePromise = null;
        }
        await sidebar.getByText("缓存验证云端一（后台已更新）").first().waitFor({ state: "visible", timeout: 10_000 });
        await mainCol.getByText("云端后台更新消息_227").first().waitFor({ state: "visible", timeout: 10_000 });

        const rawLocalStoragePrefs = await desktopPage.evaluate(() =>
          window.localStorage.getItem("tracking-harness:ui-prefs") || ""
        );
        if (
          rawLocalStoragePrefs.includes("缓存验证") ||
          rawLocalStoragePrefs.includes("初始消息_227") ||
          rawLocalStoragePrefs.includes("后台更新消息_227")
        ) {
          throw new Error(`23c localStorage 不得存储会话列表或消息正文: ${rawLocalStoragePrefs}`);
        }
        const cloudListServer = await rpcCloud227("session.list", {}, "227-check-cloud-isolation");
        if (cloudListServer.some((item) => item.id === l1.id || item.id === l2.id)) {
          throw new Error("23c 云端工作区列表不得被本机会话污染");
        }

        const cacheHitTelemetry = await collectDomTelemetry(desktopPage);
        if (cacheHitTelemetry.horizontalOverflowPx > 0 || cacheHitTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`23c 缓存往返浅色界面遥测异常: ${JSON.stringify(cacheHitTelemetry)}`);
        }
        const cacheHitShot = await snap(desktopPage, "23d-cache-hit-roundtrip-light.png");

        // D. 深色主题下后台刷新失败：切回本机再切回云端并注入 RPC 错误，校验保留缓存且提示可重试（不含「同步失败」）
        await desktopPage.getByTestId("session-source-local-btn").click();
        await sidebar.locator(`[data-session-id="${l1.id}"]`).waitFor({ state: "visible", timeout: 8_000 });
        await desktopPage.locator('button[title="切换到深色主题"]').click();
        await desktopPage.waitForTimeout(150);

        routeMode = "error_cloud";
        await desktopPage.getByTestId("session-source-cloud-btn").click();
        const errBanner = desktopPage.getByTestId("session-sync-banner");
        await errBanner.waitFor({ state: "visible", timeout: 8_000 });
        await sidebar.locator(`[data-session-id="${c1.id}"]`).waitFor({ state: "visible", timeout: 3_000 });
        await mainCol.getByText("云端后台更新消息_227").first().waitFor({ state: "visible", timeout: 3_000 });
        if ((await desktopPage.getByTestId("chat-session-load-error").count()) !== 0) {
          throw new Error("23c 后台刷新失败不得用错误卡片覆盖已展示的缓存对话");
        }
        const errBannerText = (await errBanner.textContent()) ?? "";
        if (errBannerText.includes("同步失败") || errBannerText.includes("在本机继续")) {
          throw new Error(`23c 后台刷新失败提示文案违反规范: ${errBannerText}`);
        }
        const cacheErrTelemetry = await collectDomTelemetry(desktopPage);
        if (cacheErrTelemetry.horizontalOverflowPx > 0 || cacheErrTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`23c 刷新失败深色界面遥测异常: ${JSON.stringify(cacheErrTelemetry)}`);
        }
        const cacheErrDarkShot = await snap(desktopPage, "23e-cache-refresh-error-dark.png");

        routeMode = "none";
        await desktopPage.getByTestId("sync-banner-retry-btn").click();
        await errBanner.waitFor({ state: "hidden", timeout: 10_000 });

        return {
          cacheHitShot,
          cacheErrDarkShot,
          cacheHitTelemetry,
          cacheErrTelemetry
        };
      } finally {
        routeActive23c = false;
        routeMode = "none";
        if (resolveLocalGate) {
          resolveLocalGate();
          resolveLocalGate = null;
        }
        localGatePromise = null;
        if (resolveCloudGate) {
          resolveCloudGate();
          resolveCloudGate = null;
        }
        cloudGatePromise = null;
        await new Promise((r) => setTimeout(r, 20));
        await desktopPage.unroute("**/rpc").catch(() => {});
        const lightSwitch = desktopPage.locator('button[title="切换到浅色主题"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click().catch(() => {});
        }
        const localBtn = desktopPage.getByTestId("session-source-local-btn");
        if (await localBtn.isVisible().catch(() => false)) {
          await localBtn.click().catch(() => {});
        }
        for (const sid of createdLocalIds) {
          await rpcLocal227("session.delete", { sessionId: sid }, `227-del-l-${sid}`).catch(() => {});
        }
        for (const sid of createdCloudIds) {
          await rpcCloud227("session.delete", { sessionId: sid }, `227-del-c-${sid}`).catch(() => {});
        }
        if (localSettingsPatched && origLocalSettings) {
          await rpcLocal227(
            "settings.update",
            {
              activeModelId: origLocalSettings.activeModelId ?? "",
              providers: origLocalSettings.providers ?? [],
              models: origLocalSettings.models ?? []
            },
            "227-restore-local-settings"
          ).catch(() => {});
        }
        if (cloudSettingsPatched && origCloudSettings?.activeModelId) {
          await rpcCloud227(
            "settings.update",
            { activeModelId: origCloudSettings.activeModelId },
            "227-restore-cloud-settings"
          ).catch(() => {});
        }
        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    await desktopCtx.close();

    // 16. Control Center 中控管理控制台端到端校验 (apps/admin)
    const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const adminPage = await adminCtx.newPage();
    attachListeners(adminPage, "admin");
    await runScenario(scenarios, "16-admin-control-center-console", async () => {
      try {
        await adminPage.goto(adminUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await adminPage.locator('[data-testid="admin-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const loginTelemetry = await collectDomTelemetry(adminPage);
        if (loginTelemetry.horizontalOverflowPx > 0 || loginTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`Admin Login 遥测异常: ${JSON.stringify(loginTelemetry)}`);
        }
        const loginShot = await snap(adminPage, "16a-admin-login.png");

        await adminPage.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await adminPage.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await adminPage.locator('button[type="submit"]').click();

        await adminPage.locator('[data-testid="admin-overview-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const overviewTelemetry = await collectDomTelemetry(adminPage);
        if (overviewTelemetry.horizontalOverflowPx > 0 || overviewTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`Admin Overview 遥测异常: ${JSON.stringify(overviewTelemetry)}`);
        }

        // #116 校验侧栏单行角色徽章、aria-current="page" 与浅色模式下悬停背景变化
        const nav = adminPage.locator('nav[aria-label="中控台导航"]');
        const assertSingleActiveNav = async (expectedLabel) => {
          const navState = await nav.evaluate((navEl) => {
            const buttons = Array.from(navEl.querySelectorAll("button"));
            const currentItems = buttons
              .filter((b) => b.getAttribute("aria-current") === "page")
              .map((b) => b.textContent?.trim() ?? "");
            const activeBgItems = buttons
              .filter((b) => {
                const bg = getComputedStyle(b).backgroundColor;
                return bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent";
              })
              .map((b) => ({
                label: b.textContent?.trim() ?? "",
                bg: getComputedStyle(b).backgroundColor
              }));
            return { currentItems, activeBgItems };
          });
          if (navState.currentItems.length !== 1 || navState.currentItems[0] !== expectedLabel) {
            throw new Error(`侧栏 aria-current="page" 应仅指向 "${expectedLabel}"，实际为: ${JSON.stringify(navState)}`);
          }
          if (navState.activeBgItems.length !== 1 || navState.activeBgItems[0].label !== expectedLabel) {
            throw new Error(`侧栏激活背景色存在双项残留或缺失，期望 "${expectedLabel}"，实际为: ${JSON.stringify(navState)}`);
          }
        };

        const assertSidebarRoleBadgeSingleLine = async (pageObj, expectedText) => {
          const check = await pageObj.evaluate((roleText) => {
            const sidebar = document.querySelector('aside[aria-label="中控导航栏"]');
            if (!sidebar) return { found: false };
            const badges = Array.from(sidebar.querySelectorAll('[data-status-tone]'));
            const badge = badges.find((el) => el.textContent?.trim() === roleText);
            if (!badge) return { found: false, allBadges: badges.map((b) => b.textContent?.trim()) };
            const rect = badge.getBoundingClientRect();
            const sidebarRect = sidebar.getBoundingClientRect();
            const cs = getComputedStyle(badge);
            return {
              found: true,
              text: badge.textContent?.trim() ?? "",
              height: Math.round(rect.height),
              width: Math.round(rect.width),
              rightOverflow: Math.round(rect.right - sidebarRect.right),
              scrollOverflow: Math.max(0, badge.scrollWidth - badge.clientWidth),
              whiteSpace: cs.whiteSpace
            };
          }, expectedText);
          if (
            !check.found ||
            check.height > 26 ||
            check.rightOverflow > 0 ||
            check.scrollOverflow > 1 ||
            check.whiteSpace !== "nowrap"
          ) {
            throw new Error(`侧栏角色徽章 "${expectedText}" 单行展示异常 (#116): ${JSON.stringify(check)}`);
          }
          return check;
        };

        const assertButtonHoverChangesBg = async (pageObj, locator, label) => {
          const beforeBg = await locator.evaluate((el) => getComputedStyle(el).backgroundColor);
          await locator.hover();
          await pageObj.waitForTimeout(80);
          const afterBg = await locator.evaluate((el) => getComputedStyle(el).backgroundColor);
          if (!afterBg || afterBg === beforeBg || afterBg === "rgba(0, 0, 0, 0)" || afterBg === "transparent") {
            throw new Error(`按钮 "${label}" 在 :hover 悬停时背景色未变化 (#116): before=${beforeBg}, after=${afterBg}`);
          }
          return { beforeBg, afterBg };
        };

        await assertSidebarRoleBadgeSingleLine(adminPage, "组织管理员");
        await assertSingleActiveNav("总览");
        await assertButtonHoverChangesBg(adminPage, nav.getByRole("button", { name: "用户与角色" }), "浅色侧栏菜单 用户与角色");
        await assertButtonHoverChangesBg(
          adminPage,
          adminPage.locator('[data-testid="admin-overview-view"] button:has-text("刷新")'),
          "浅色总览 刷新"
        );
        await assertButtonHoverChangesBg(
          adminPage,
          adminPage.locator('aside[aria-label="中控导航栏"] button[aria-label="深色"]'),
          "浅色侧栏 深色按钮"
        );
        await adminPage.mouse.move(10, 10);
        await adminPage.waitForTimeout(80);
        const overviewShot = await snap(adminPage, "16b-admin-overview-light.png");

        const assertAdminViewTelemetry = async (label) => {
          const t = await collectDomTelemetry(adminPage);
          if (t.horizontalOverflowPx > 0 || t.unlabeledVisibleButtonsCount > 0) {
            throw new Error(`Admin ${label} 遥测异常: ${JSON.stringify(t)}`);
          }
          return t;
        };

        const assertInlineConfirmFlow = async (label, triggerLocator, confirmContainerSelector, confirmBtnName) => {
          await triggerLocator.first().waitFor({ state: "visible", timeout: 10_000 });
          await triggerLocator.first().click();
          const confirmBox = adminPage.locator(confirmContainerSelector).first();
          await confirmBox.waitFor({ state: "visible", timeout: 5_000 });
          const confirmBtn = confirmBox.getByRole("button", { name: confirmBtnName });
          const cancelBtn = confirmBox.getByRole("button", { name: "取消" });
          if (!(await confirmBtn.isVisible()) || !(await cancelBtn.isVisible())) {
            throw new Error(`${label} 二次确认控件未同时展示确认与取消按钮`);
          }
          await assertAdminViewTelemetry(`${label} Confirm`);
          return {
            confirmBox,
            cancel: async () => {
              await cancelBtn.click();
              await confirmBox.waitFor({ state: "hidden", timeout: 5_000 });
            }
          };
        };

        await nav.getByText("用户与角色").click();
        await adminPage.locator('[data-testid="admin-users-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.locator('[data-testid^="admin-user-row-"]').first().waitFor({ state: "visible", timeout: 10_000 });
        await assertAdminViewTelemetry("Users");
        const usersDisableConfirm = await assertInlineConfirmFlow(
          "Users Disable",
          adminPage.locator('button[aria-label^="禁用成员 "]'),
          '[data-testid^="user-disable-confirm-"]',
          /确认禁用/
        );
        await usersDisableConfirm.cancel();
        await adminPage.locator('[data-testid^="admin-user-row-"] button:has-text("在线会话")').first().click();
        await adminPage.locator('[data-testid^="admin-user-session-row-"]').first().waitFor({ state: "visible", timeout: 10_000 });
        if ((await adminPage.locator('button[aria-label^="强踢吊销会话 "]').count()) > 0) {
          const sessionConfirm = await assertInlineConfirmFlow(
            "Users Session Revoke",
            adminPage.locator('button[aria-label^="强踢吊销会话 "]'),
            '[data-testid^="session-revoke-confirm-"]',
            /确认吊销/
          );
          await sessionConfirm.cancel();
        }

        await nav.getByText("会话空间").click();
        await adminPage.locator('[data-testid="admin-workspaces-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.locator('[data-testid^="admin-workspace-row-"]').first().waitFor({ state: "visible", timeout: 10_000 });
        await assertAdminViewTelemetry("Workspaces");
        const wsDeleteConfirm = await assertInlineConfirmFlow(
          "Workspaces Delete",
          adminPage.locator('button[aria-label^="删除会话空间 "]'),
          '[data-testid^="workspace-delete-confirm-"]',
          /确认删除/
        );
        await wsDeleteConfirm.cancel();

        await nav.getByText("供应商与模型").click();
        await adminPage.locator('[data-testid="admin-providers-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.locator('[data-testid^="admin-provider-card-"]').first().waitFor({ state: "visible", timeout: 10_000 });
        await assertAdminViewTelemetry("Providers");
        const provDeleteConfirm = await assertInlineConfirmFlow(
          "Providers Delete",
          adminPage.locator('button[aria-label^="删除供应商 "]'),
          '[data-testid^="provider-delete-confirm-"]',
          /确认删除/
        );
        await provDeleteConfirm.cancel();
        if ((await adminPage.locator('button[aria-label^="移除模型 "]').count()) > 0) {
          const modelDeleteConfirm = await assertInlineConfirmFlow(
            "Models Delete",
            adminPage.locator('button[aria-label^="移除模型 "]'),
            '[data-testid^="model-delete-confirm-"]',
            /确认删除/
          );
          await modelDeleteConfirm.cancel();
        }

        await nav.getByText("配额与用量").click();
        await adminPage.locator('[data-testid="admin-quotas-usage-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await assertSingleActiveNav("配额与用量");
        await adminPage.locator('button[aria-label="刷新配额与用量"] svg.animate-spin').waitFor({ state: "detached", timeout: 10_000 }).catch(() => {});
        const quotaFormCheck = await adminPage.evaluate(() => {
          const form = document.querySelector('[data-testid="quota-create-form"]');
          if (!form) return { found: false };
          const labels = Array.from(form.querySelectorAll("label")).map((l) => l.textContent?.trim() ?? "");
          const targetSelect = document.getElementById("quota-target-id");
          const selectedTargetLabel =
            targetSelect instanceof HTMLElement
              ? targetSelect.textContent?.trim() ?? ""
              : "";
          return {
            found: true,
            labels,
            hasUsdUnit: Array.from(form.querySelectorAll("span")).some((s) => s.textContent?.trim() === "USD"),
            selectedTargetLabel
          };
        });
        const quotaFormText = (await adminPage.locator('[data-testid="quota-create-form"]').textContent()) ?? "";
        const expectedQuotaLabels = ["目标维度", "目标对象", "周期", "费用上限 (USD)", "Token 上限"];
        const missingQuotaLabels = expectedQuotaLabels.filter((lbl) => !quotaFormCheck.labels?.includes(lbl));
        if (
          !quotaFormCheck.found ||
          missingQuotaLabels.length > 0 ||
          quotaFormText.includes("工作区") ||
          !quotaFormCheck.hasUsdUnit ||
          !quotaFormCheck.selectedTargetLabel.includes(e2eCredentials.orgName)
        ) {
          throw new Error(`配额表单标签、USD 单位或可读目标选择异常 (#92/#246): ${JSON.stringify(quotaFormCheck)}`);
        }
        await assertAdminViewTelemetry("Quotas");
        const providersQuotasShot = await snap(adminPage, "16c-admin-providers-quotas.png");
        let destructiveConfirmShot = null;
        if ((await adminPage.locator('button[aria-label^="删除配额规则 "]').count()) > 0) {
          const quotaConfirm = await assertInlineConfirmFlow(
            "Quotas Delete",
            adminPage.locator('button[aria-label^="删除配额规则 "]'),
            '[data-testid^="quota-delete-confirm-"]',
            /确认删除/
          );
          destructiveConfirmShot = await snap(adminPage, "16i-admin-destructive-confirm.png");
          await quotaConfirm.cancel();
        } else {
          await adminPage.locator("#quota-max-cost-usd").fill("500");
          await adminPage.locator('[data-testid="quota-create-form"] button[type="submit"]').click();
          const createdQuotaDelBtn = adminPage.locator('button[aria-label^="删除配额规则 "]').first();
          await createdQuotaDelBtn.waitFor({ state: "visible", timeout: 8_000 });
          const quotaConfirm = await assertInlineConfirmFlow(
            "Quotas Delete",
            adminPage.locator('button[aria-label^="删除配额规则 "]'),
            '[data-testid^="quota-delete-confirm-"]',
            /确认删除/
          );
          destructiveConfirmShot = await snap(adminPage, "16i-admin-destructive-confirm.png");
          await quotaConfirm.cancel();
          await createdQuotaDelBtn.click();
          const confirmQuotaDel = adminPage.locator('[data-testid^="quota-delete-confirm-"]').first();
          await confirmQuotaDel.getByRole("button", { name: /确认删除/ }).click();
          await confirmQuotaDel.waitFor({ state: "detached", timeout: 5_000 });
        }

        await nav.getByText("安全策略").click();
        await adminPage.locator('[data-testid="admin-policy-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.locator('[data-testid="admin-mcp-policy-card"]').waitFor({ state: "visible", timeout: 5_000 });
        await adminPage.locator('[data-testid="policy-save-bar"]').waitFor({ state: "visible", timeout: 5_000 });
        const savePolicyBtn = adminPage.getByRole("button", { name: "保存组织策略" });
        const savePolicyBox = await savePolicyBtn.boundingBox();
        if (!savePolicyBox || savePolicyBox.y < 0 || savePolicyBox.y + savePolicyBox.height > 900) {
          throw new Error(`安全策略页「保存组织策略」按钮未在 1440x900 首屏可见 (#135): ${JSON.stringify(savePolicyBox)}`);
        }
        await assertAdminViewTelemetry("Policy");
        const policyMcpShot = await snap(adminPage, "16e2-admin-policy-mcp-light.png");

        // #135 验证页面滚动到底部时保存栏保持粘性可达、默认权限模式联动与放弃修改回滚
        await adminPage.locator("main").evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        const stickySaveBox = await savePolicyBtn.boundingBox();
        if (!stickySaveBox || stickySaveBox.y < 0 || stickySaveBox.y + stickySaveBox.height > 900) {
          throw new Error(`安全策略页滚动后粘性保存栏未保持在视口内 (#135): ${JSON.stringify(stickySaveBox)}`);
        }
        const defaultModeSelect = adminPage.locator('[data-select-trigger="true"][aria-label="默认权限模式"]');
        const initialDefaultMode = await defaultModeSelect.getAttribute("data-value");
        const modeLabelMap = { auto: "自动", ask: "询问", plan: "规划", code: "编码" };
        const initialDefaultModeLabel = modeLabelMap[initialDefaultMode] ?? initialDefaultMode;
        const activeModeBtn = adminPage
          .locator('[data-testid="admin-policy-view"]')
          .getByRole("button", { name: `✓ ${initialDefaultModeLabel}`, exact: true });
        await activeModeBtn.click();
        await adminPage.locator('[data-testid="policy-unsaved-notice"]').waitFor({ state: "visible", timeout: 5_000 });
        const linkedOptions = (await readCustomOptions(adminPage, defaultModeSelect)).map((o) => o.label);
        if (
          linkedOptions.includes(initialDefaultModeLabel) ||
          (await defaultModeSelect.getAttribute("data-value")) === initialDefaultMode
        ) {
          throw new Error(`取消允许当前默认模式后下拉框未联动切换 (#135): options=${JSON.stringify(linkedOptions)}`);
        }
        await adminPage.locator('[data-testid="policy-discard-btn"]').click();
        await adminPage.locator('[data-testid="policy-unsaved-notice"]').waitFor({ state: "hidden", timeout: 5_000 });
        if ((await defaultModeSelect.getAttribute("data-value")) !== initialDefaultMode) {
          throw new Error("点击「放弃修改」后未恢复默认权限模式 (#135)");
        }
        await adminPage.locator("main").evaluate((el) => {
          el.scrollTop = 0;
        });

        // #102 验证组织 MCP 目录创建、模板预填、密钥掩码回显与两步确认删除 (#135)
        await nav.getByText("MCP 目录").click();
        await adminPage.locator('[data-testid="admin-mcp-catalog-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.getByRole("button", { name: "发布推荐 MCP" }).click();
        await adminPage.getByRole("button", { name: "GitHub" }).click();
        await adminPage.locator('input[aria-label="MCP 目录名称"]').fill("E2E Org GitHub");
        await adminPage.locator('input[aria-label="键值 1"]').fill("ghp_e2e_org_secret_98765");
        await adminPage.getByRole("button", { name: "发布目录项" }).click();
        const orgMcpCard = adminPage.locator('[data-testid^="admin-mcp-catalog-item-"]', { hasText: "E2E Org GitHub" });
        await orgMcpCard.waitFor({ state: "visible", timeout: 8_000 });
        const catalogDomText = (await adminPage.locator('[data-testid="admin-mcp-catalog-view"]').textContent()) || "";
        if (catalogDomText.includes("ghp_e2e_org_secret_98765")) {
          throw new Error("#102 Admin MCP 目录列表意外暴露了明文环境变量密钥");
        }
        await assertAdminViewTelemetry("McpCatalog");
        const mcpCatalogShot = await snap(adminPage, "16e1-admin-mcp-catalog-light.png");
        const mcpDeleteConfirm = await assertInlineConfirmFlow(
          "McpCatalog Delete",
          adminPage.locator('button[aria-label="删除 MCP E2E Org GitHub"]'),
          '[data-testid^="mcp-delete-confirm-"]',
          /确认删除/
        );
        await adminPage.keyboard.press("Escape");
        await mcpDeleteConfirm.confirmBox.waitFor({ state: "hidden", timeout: 5_000 });
        await adminPage.locator('button[aria-label="删除 MCP E2E Org GitHub"]').click();
        const confirmMcpDel = adminPage.locator('[data-testid^="mcp-delete-confirm-"]').first();
        await confirmMcpDel.getByRole("button", { name: /确认删除/ }).click();
        await orgMcpCard.waitFor({ state: "detached", timeout: 5_000 });

        // #103 & #135 & #246 验证组织禁用工具黑名单、会话空间限额策略及 /api/me/catalog 同步
        await nav.getByText("安全策略").click();
        await adminPage.locator('[data-testid="admin-policy-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.locator('[data-testid="policy-denied-tools-input"]').waitFor({ state: "visible", timeout: 10_000 });
        const policyText246 = (await adminPage.locator('[data-testid="admin-policy-view"]').textContent()) ?? "";
        if (
          !policyText246.includes("最大同时运行会话空间数") ||
          !policyText246.includes("最大保留会话空间数") ||
          !policyText246.includes("会话空间保留天数") ||
          policyText246.includes("最大工作区总数")
        ) {
          throw new Error(`Admin 安全策略页应展示会话空间配额并移除最大工作区总数 (#246): ${policyText246.slice(0, 300)}`);
        }
        await adminPage.locator('[data-testid="policy-denied-tools-input"]').fill("execute, mcp__danger_*");
        await adminPage.locator('[data-testid="policy-denied-tools-add-btn"]').click();
        await adminPage.locator('[data-testid="policy-unsaved-notice"]').waitFor({ state: "visible", timeout: 5_000 });
        const policyList = adminPage.locator('[data-testid="policy-denied-tools-list"]');
        await policyList.getByText("execute", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        await policyList.getByText("mcp__danger_*", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        await adminPage.getByRole("button", { name: "保存组织策略" }).click();
        await adminPage.locator('[data-testid="policy-saved-notice"]').waitFor({ state: "visible", timeout: 8_000 });
        await assertAdminViewTelemetry("Policy");
        await snap(adminPage, "16h-admin-policy-denied-tools.png");
        await adminPage.getByRole("button", { name: "+ browser_*" }).click();
        await adminPage.locator('[data-testid="policy-saved-notice"]').waitFor({ state: "hidden", timeout: 5_000 });
        await adminPage.locator('[data-testid="policy-unsaved-notice"]').waitFor({ state: "visible", timeout: 5_000 });
        await adminPage.locator('[data-testid="policy-discard-btn"]').click();
        await adminPage.locator('[data-testid="policy-unsaved-notice"]').waitFor({ state: "hidden", timeout: 5_000 });

        // 校验 /api/me/catalog 与 我的工作区与模型 视图实时同步展示组织禁用工具 (#103)
        const meCatalogRes = await fetch(`${controlPlaneUrl}/api/me/catalog`, {
          headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
        });
        const meCatalogJson = await meCatalogRes.json();
        if (
          !meCatalogJson?.policy?.deniedTools?.includes("execute") ||
          !meCatalogJson?.policy?.deniedTools?.includes("mcp__danger_*")
        ) {
          throw new Error(`/api/me/catalog 未下发最新 deniedTools: ${JSON.stringify(meCatalogJson?.policy)}`);
        }
        await nav.getByText("我的模型与策略").click();
        await adminPage.locator('[data-testid="portal-my-resources-view"]').waitFor({ state: "visible", timeout: 10_000 });
        const myDeniedBox = adminPage.locator('[data-testid="my-resources-denied-tools"]');
        await myDeniedBox.getByText("execute", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        await myDeniedBox.getByText("mcp__danger_*", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        await fetch(`${controlPlaneUrl}/api/admin/organization`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ deniedTools: [] })
        });

        await nav.getByText("运行数据巡检").click();
        await adminPage.locator('[data-testid="admin-runtime-view"]').waitFor({ state: "visible", timeout: 10_000 });
        const runtimeDbPathEl = adminPage.locator('[data-testid="runtime-db-path"]');
        await runtimeDbPathEl.waitFor({ state: "visible", timeout: 10_000 });
        const runtimeDbPathText = ((await runtimeDbPathEl.textContent()) || "").trim();
        if (runtimeDbPathText !== ".tracking-harness/harness.db") {
          throw new Error(`local-process 模式下持久卷路径应为 .tracking-harness/harness.db，实际为: ${runtimeDbPathText}`);
        }
        const dbBytesText = ((await adminPage.locator('[data-testid="runtime-db-bytes"]').textContent()) || "").trim();
        const wsDataText = ((await adminPage.locator('[data-testid="runtime-workspace-data-bytes"]').textContent()) || "").trim();
        const countsText = ((await adminPage.locator('[data-testid="runtime-counts"]').textContent()) || "").trim();
        const fileCountMatch = countsText.match(/\/\s*(\d+)\s*$/);
        const parsedFileCount = fileCountMatch ? Number(fileCountMatch[1]) : 0;
        if (
          !dbBytesText ||
          dbBytesText === "0 B" ||
          dbBytesText === "—" ||
          !wsDataText ||
          wsDataText === "0 B / 0 B" ||
          wsDataText === "—" ||
          !(parsedFileCount > 0)
        ) {
          throw new Error(
            `RuntimeView 存储统计不得恒为 0: dbBytes=${dbBytesText}, wsData=${wsDataText}, counts=${countsText}`
          );
        }

        // 校验 Routines Webhook 状态徽章与轮换密钥边界 (#91)
        const morningAdminRow = adminPage.locator('[data-testid^="admin-routine-item-"]', { hasText: "E2E Morning Check" });
        const webhookAdminRow = adminPage.locator('[data-testid^="admin-routine-item-"]', { hasText: "E2E Webhook Triggered" });
        await morningAdminRow.waitFor({ state: "visible", timeout: 5_000 });
        await webhookAdminRow.waitFor({ state: "visible", timeout: 5_000 });
        if ((await morningAdminRow.getByText("Webhook 未启用", { exact: true }).count()) === 0) {
          throw new Error("未启用 Webhook 的 Routine 应显示 Webhook 未启用 徽章");
        }
        if ((await morningAdminRow.locator('button:has-text("轮换 Webhook 密钥")').count()) !== 0) {
          throw new Error("未启用 Webhook 的 Routine 不应暴露 轮换 Webhook Secret 按钮");
        }
        if ((await webhookAdminRow.getByText("Webhook 已启用", { exact: true }).count()) === 0) {
          throw new Error("已启用 Webhook 的 Routine 应显示 Webhook 已启用 徽章");
        }
        if ((await webhookAdminRow.locator('button:has-text("轮换 Webhook 密钥")').count()) === 0) {
          throw new Error("已启用 Webhook 的 Routine 应展示 轮换 Webhook Secret 按钮");
        }

        const morningRoutineTestId = (await morningAdminRow.getAttribute("data-testid")) || "";
        const morningRoutineId = morningRoutineTestId.replace("admin-routine-item-", "");
        if (morningRoutineId) {
          const deniedRotateRes = await fetch(
            `${controlPlaneUrl}/api/admin/routines/${encodeURIComponent(morningRoutineId)}/rotate-secret`,
            {
              method: "POST",
              headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
            }
          );
          if (deniedRotateRes.status !== 409) {
            throw new Error(`对未启用 Webhook 的 Routine 调用 rotate-secret 应返回 409，实际为 HTTP ${deniedRotateRes.status}`);
          }
        }

        const runtimeTelemetry = await assertAdminViewTelemetry("Runtime");
        const runtimeShot = await snap(adminPage, "16d-admin-runtime-light.png");

        // 验证删除会话按钮进入内联二次确认而非单次误删 (#91)
        const firstDeleteBtn = adminPage.locator('button[aria-label^="删除会话 "]').first();
        if (await firstDeleteBtn.isVisible().catch(() => false)) {
          await firstDeleteBtn.click();
          const cancelBtn = adminPage.locator('[data-testid^="delete-confirm-"] button:has-text("取消")').first();
          await cancelBtn.waitFor({ state: "visible", timeout: 3_000 });
          await cancelBtn.click();
          await cancelBtn.waitFor({ state: "hidden", timeout: 3_000 });
        }

        // #154 校验「联网工具」浅色主题控件表面令牌、内嵌表单层级、关闭按钮 title 与 Esc 收起
        const assertWebToolsSurfaces = async (themeLabel, expectFormOpen) => {
          const res = await adminPage.evaluate((needForm) => {
            const root = document.querySelector('[data-testid="web-tools-view"]');
            if (!root) return { ok: false, reason: "missing web-tools-view" };
            const isTransparent = (bg) => !bg || bg === "rgba(0, 0, 0, 0)" || bg === "transparent";
            const isVisible = (el) => {
              const rect = el.getBoundingClientRect();
              const cs = getComputedStyle(el);
              return rect.width > 0 && rect.height > 0 && cs.visibility !== "hidden" && cs.display !== "none";
            };

            const selects = Array.from(root.querySelectorAll('select, [data-select-trigger="true"]')).filter(isVisible);
            const inputs = Array.from(root.querySelectorAll("input")).filter(
              (el) => el.type !== "checkbox" && isVisible(el)
            );
            const mainControls = [...selects, ...inputs].filter(
              (el) => !el.closest('[data-testid="web-tool-provider-form"]')
            );
            const transparentMain = mainControls
              .filter((el) => isTransparent(getComputedStyle(el).backgroundColor))
              .map((el) => `${el.tagName}:${el.getAttribute("placeholder") || ""}`);
            const sameAsCardMain = mainControls
              .filter((el) => {
                const card = el.closest("section");
                return Boolean(card && getComputedStyle(el).backgroundColor === getComputedStyle(card).backgroundColor);
              })
              .map((el) => `${el.tagName}:${el.getAttribute("placeholder") || ""}`);

            const rangeBtns = Array.from(root.querySelectorAll("button")).filter(
              (btn) => ["今日", "近 7 天"].includes(btn.textContent?.trim() ?? "") && isVisible(btn)
            );
            const transparentRangeBtns = rangeBtns
              .filter((btn) => isTransparent(getComputedStyle(btn).backgroundColor))
              .map((btn) => btn.textContent?.trim() ?? "");

            const form = root.querySelector('[data-testid="web-tool-provider-form"]');
            let formInfo = { present: Boolean(form) };
            if (needForm) {
              if (!form || !isVisible(form)) {
                return { ok: false, reason: "expected web-tool-provider-form visible" };
              }
              const formBg = getComputedStyle(form).backgroundColor;
              const formCard = form.closest("section");
              const cardBg = formCard ? getComputedStyle(formCard).backgroundColor : "";
              const closeBtn = form.querySelector('button[aria-label="关闭表单"]');
              const formControls = [...selects, ...inputs].filter((el) =>
                Boolean(el.closest('[data-testid="web-tool-provider-form"]'))
              );
              const transparentFormControls = formControls
                .filter((el) => isTransparent(getComputedStyle(el).backgroundColor))
                .map((el) => el.tagName);
              const sameAsFormControls = formControls
                .filter((el) => getComputedStyle(el).backgroundColor === formBg)
                .map((el) => el.tagName);
              formInfo = {
                present: true,
                formBg,
                cardBg,
                transparent: isTransparent(formBg),
                sameAsCard: formBg === cardBg,
                closeBtnTitle: closeBtn?.getAttribute("title") ?? "",
                formControlsCount: formControls.length,
                transparentFormControls,
                sameAsFormControls
              };
              if (
                formInfo.transparent ||
                formInfo.sameAsCard ||
                formInfo.closeBtnTitle !== "关闭表单" ||
                formInfo.formControlsCount === 0 ||
                formInfo.transparentFormControls.length > 0 ||
                formInfo.sameAsFormControls.length > 0
              ) {
                return { ok: false, reason: "provider form surface/title check failed", formInfo };
              }
            }

            return {
              ok:
                mainControls.length >= 8 &&
                transparentMain.length === 0 &&
                sameAsCardMain.length === 0 &&
                rangeBtns.length === 2 &&
                transparentRangeBtns.length === 0,
              mainControlsCount: mainControls.length,
              transparentMain,
              sameAsCardMain,
              rangeBtnsCount: rangeBtns.length,
              transparentRangeBtns,
              formInfo
            };
          }, expectFormOpen);
          if (!res.ok) {
            throw new Error(`联网工具页 (${themeLabel}) 表单表面令牌或容器层级校验失败 (#154): ${JSON.stringify(res)}`);
          }
          return res;
        };

        await nav.getByText("联网工具").click();
        await adminPage.locator('[data-testid="web-tools-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.locator('[data-testid="web-tools-view"] button:has-text("刷新") svg.animate-spin').waitFor({ state: "detached", timeout: 10_000 }).catch(() => {});
        await assertSingleActiveNav("联网工具");
        // #161 校验总开关关闭时子开关禁用降阶、策略状态栏与中文化空态
        const webToolsPreFormCheck = await adminPage.evaluate(() => {
          const root = document.querySelector('[data-testid="web-tools-view"]');
          if (!root) return { ok: false, reason: "missing web-tools-view" };
          const searchToggle = root.querySelector('[data-testid="web-tools-search-toggle"]');
          const fetchToggle = root.querySelector('[data-testid="web-tools-fetch-toggle"]');
          const statusBar = root.querySelector('[data-testid="web-tools-policy-status-bar"]');
          const emptyBox = root.querySelector('[data-testid="web-tool-providers-empty"]');
          return {
            ok: true,
            searchCursor: searchToggle ? getComputedStyle(searchToggle).cursor : "",
            searchOpacity: searchToggle ? Number(getComputedStyle(searchToggle).opacity) : 1,
            searchText: searchToggle?.textContent ?? "",
            fetchCursor: fetchToggle ? getComputedStyle(fetchToggle).cursor : "",
            fetchOpacity: fetchToggle ? Number(getComputedStyle(fetchToggle).opacity) : 1,
            fetchText: fetchToggle?.textContent ?? "",
            statusText: statusBar?.textContent ?? "",
            emptyText: emptyBox?.textContent ?? ""
          };
        });
        if (
          !webToolsPreFormCheck.ok ||
          webToolsPreFormCheck.searchCursor !== "not-allowed" ||
          webToolsPreFormCheck.fetchCursor !== "not-allowed" ||
          webToolsPreFormCheck.searchOpacity >= 0.8 ||
          webToolsPreFormCheck.fetchOpacity >= 0.8 ||
          !webToolsPreFormCheck.searchText.includes("需先启用组织联网工具") ||
          !webToolsPreFormCheck.fetchText.includes("需先启用组织联网工具") ||
          !webToolsPreFormCheck.statusText.includes("已同步") ||
          webToolsPreFormCheck.emptyText.includes("Search & Fetch")
        ) {
          throw new Error(`联网工具页总开关关闭态或空态校验失败 (#161): ${JSON.stringify(webToolsPreFormCheck)}`);
        }
        await assertAdminViewTelemetry("WebTools Light");
        await adminPage.locator('[data-testid="add-web-tool-provider-btn"]').click();
        await adminPage.locator('[data-testid="web-tool-provider-form"]').waitFor({ state: "visible", timeout: 5_000 });
        // #161 校验展开态右上角切换为「收起表单」，以及各凭据来源具备可见 <label> 与加密说明
        const toggleBtnTextLight = (await adminPage.locator('[data-testid="add-web-tool-provider-btn"]').textContent()) ?? "";
        if (!toggleBtnTextLight.includes("收起表单")) {
          throw new Error(`联网工具表单展开后右上角按钮未切换为「收起表单」(#161): ${toggleBtnTextLight}`);
        }
        const providerForm = adminPage.locator('[data-testid="web-tool-provider-form"]');
        const envCredBtn = providerForm.getByRole("button", { name: "服务端环境变量" });
        await envCredBtn.click();
        await providerForm.locator('label[for="web-tool-provider-api-key-env"]').waitFor({ state: "visible", timeout: 3_000 });
        const directCredBtn = providerForm.getByRole("button", { name: "独立托管密钥" });
        await directCredBtn.click();
        await providerForm.locator('label[for="web-tool-provider-api-key"]').waitFor({ state: "visible", timeout: 3_000 });
        const directCredCheck = await providerForm.evaluate((el) => {
          const input = el.querySelector("#web-tool-provider-api-key");
          const text = el.textContent ?? "";
          return {
            hasPasswordType: input instanceof HTMLInputElement && input.type === "password",
            hasWhitepaperCopy: text.includes("AES-256-GCM"),
            hasSearchAndFetch: text.includes("Search & Fetch")
          };
        });
        if (!directCredCheck.hasPasswordType || directCredCheck.hasWhitepaperCopy || directCredCheck.hasSearchAndFetch) {
          throw new Error(`联网工具独立密钥标签/白皮书文案清理或中文化校验失败 (#161/#186): ${JSON.stringify(directCredCheck)}`);
        }
        await assertWebToolsSurfaces("Light", true);
        await assertAdminViewTelemetry("WebTools Light Form");
        const webToolsLightShot = await snap(adminPage, "16j-admin-web-tools-light.png");
        await adminPage.keyboard.press("Escape");
        await adminPage.locator('[data-testid="web-tool-provider-form"]').waitFor({ state: "hidden", timeout: 5_000 });

        await nav.getByText("审计日志").click();
        await adminPage.locator('[data-testid="admin-audit-logs-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.locator('aside[aria-label="中控导航栏"] button[aria-label="深色"]').click();
        await adminPage.waitForTimeout(200);

        // 验证深色主题写入 localStorage 且刷新页面后仍保持深色模式 (#92)
        const storedTheme = await adminPage.evaluate(() => window.localStorage.getItem("tracking-harness:admin-theme"));
        if (storedTheme !== "dark") {
          throw new Error(`切换深色主题后未持久化至 localStorage: ${storedTheme}`);
        }
        await adminPage.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
        await adminPage.locator('[data-testid="admin-overview-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const darkAfterReload = await adminPage.evaluate(() => document.documentElement.classList.contains("dark"));
        if (!darkAfterReload) {
          throw new Error("刷新中控台页面后未能保持深色主题偏好 (#92)");
        }

        await nav.getByText("审计日志").click();
        await adminPage.locator('[data-testid="admin-audit-logs-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.locator('[data-testid="audit-logs-table-container"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.waitForTimeout(200);

        // #116 校验深色模式下非激活菜单项、主题按钮及顶部查询按钮 :hover 背景变化
        await assertSingleActiveNav("审计日志");
        await assertButtonHoverChangesBg(adminPage, nav.getByRole("button", { name: "运行数据巡检" }), "深色侧栏菜单 运行数据巡检");
        await assertButtonHoverChangesBg(
          adminPage,
          adminPage.locator('[data-testid="admin-audit-logs-view"] button:has-text("查询")'),
          "深色审计 查询按钮"
        );
        await assertButtonHoverChangesBg(
          adminPage,
          adminPage.locator('aside[aria-label="中控导航栏"] button[aria-label="浅色"]'),
          "深色侧栏 浅色按钮"
        );
        await adminPage.mouse.move(10, 10);
        await adminPage.waitForTimeout(80);

        // 验证深色模式下 StatusBadge 与 StatCard 语义颜色对比度满足 WCAG AA >= 4.5:1 (#92)
        const badgeContrastAudit = await adminPage.evaluate(() => {
          const parseRgba = (raw) => {
            const m = raw.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
            if (!m) return null;
            return {
              r: Number(m[1]),
              g: Number(m[2]),
              b: Number(m[3]),
              a: m[4] === undefined ? 1 : Number(m[4])
            };
          };
          const blend = (fg, bg) => ({
            r: fg.r * fg.a + bg.r * (1 - fg.a),
            g: fg.g * fg.a + bg.g * (1 - fg.a),
            b: fg.b * fg.a + bg.b * (1 - fg.a),
            a: 1
          });
          const luminance = (c) => {
            const toLin = (v) => {
              const s = v / 255;
              return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
            };
            return 0.2126 * toLin(c.r) + 0.7152 * toLin(c.g) + 0.0722 * toLin(c.b);
          };
          const resolveBackdrop = (el) => {
            let cur = el.parentElement;
            const layers = [];
            while (cur) {
              const bg = parseRgba(getComputedStyle(cur).backgroundColor);
              if (bg && bg.a > 0) layers.push(bg);
              cur = cur.parentElement;
            }
            let base = { r: 36, g: 35, b: 32, a: 1 };
            for (let i = layers.length - 1; i >= 0; i -= 1) {
              base = blend(layers[i], base);
            }
            return base;
          };

          const badges = Array.from(document.querySelectorAll('[data-status-tone]'));
          return badges.map((badge) => {
            const style = getComputedStyle(badge);
            const fg = parseRgba(style.color);
            const bgRaw = parseRgba(style.backgroundColor);
            const backdrop = resolveBackdrop(badge);
            const effectiveBg = bgRaw ? blend(bgRaw, backdrop) : backdrop;
            const l1 = fg ? luminance(fg) : 0;
            const l2 = luminance(effectiveBg);
            const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
            return {
              tone: badge.getAttribute("data-status-tone"),
              label: badge.textContent?.trim() ?? "",
              color: style.color,
              ratio: Number(ratio.toFixed(2))
            };
          });
        });
        const lowContrastBadges = badgeContrastAudit.filter((b) => b.ratio < 4.5);
        if (badgeContrastAudit.length === 0 || lowContrastBadges.length > 0) {
          throw new Error(`深色模式 StatusBadge 对比度低于 WCAG AA 4.5:1 (#92): ${JSON.stringify(badgeContrastAudit)}`);
        }

        const darkAuditTelemetry = await assertAdminViewTelemetry("Audit Dark");
        if (!darkAuditTelemetry.darkTheme) {
          throw new Error(`Admin Audit 深色主题未生效: ${JSON.stringify(darkAuditTelemetry)}`);
        }
        const auditDarkShot = await snap(adminPage, "16e-admin-audit-dark.png");

        // #154/#161 校验「联网工具」深色主题表单表面令牌、凭据标签、Esc 收起并切回审计日志
        await nav.getByText("联网工具").click();
        await adminPage.locator('[data-testid="web-tools-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.locator('[data-testid="web-tools-view"] button:has-text("刷新") svg.animate-spin').waitFor({ state: "detached", timeout: 10_000 }).catch(() => {});
        await assertSingleActiveNav("联网工具");
        await adminPage.locator('[data-testid="add-web-tool-provider-btn"]').click();
        await adminPage.locator('[data-testid="web-tool-provider-form"]').waitFor({ state: "visible", timeout: 5_000 });
        await adminPage.locator('[data-testid="web-tool-provider-form"]').getByRole("button", { name: "独立托管密钥" }).click();
        await adminPage.locator('label[for="web-tool-provider-api-key"]').waitFor({ state: "visible", timeout: 3_000 });
        const darkWebToolsTelemetry = await assertAdminViewTelemetry("WebTools Dark Form");
        if (!darkWebToolsTelemetry.darkTheme) {
          throw new Error(`Admin WebTools 深色主题未生效 (#154): ${JSON.stringify(darkWebToolsTelemetry)}`);
        }
        await assertWebToolsSurfaces("Dark", true);
        const webToolsDarkShot = await snap(adminPage, "16k-admin-web-tools-dark.png");
        await adminPage.keyboard.press("Escape");
        await adminPage.locator('[data-testid="web-tool-provider-form"]').waitFor({ state: "hidden", timeout: 5_000 });

        await nav.getByText("审计日志").click();
        await adminPage.locator('[data-testid="admin-audit-logs-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.locator('[data-testid="audit-logs-table-container"]').waitFor({ state: "visible", timeout: 10_000 });

        await adminPage.setViewportSize({ width: 1024, height: 768 });
        await adminPage.waitForTimeout(200);
        const compactTelemetry = await assertAdminViewTelemetry("Compact 1024");
        const compactAuditCheck = await adminPage.evaluate(() => {
          const container = document.querySelector('[data-testid="audit-logs-table-container"]');
          const card = container?.closest("section");
          const cardRect = card ? card.getBoundingClientRect() : null;
          const toggle = document.querySelector('[data-testid^="audit-detail-toggle-"]');
          const actorCell = document.querySelector('[data-testid="audit-logs-table-container"] tbody tr td:nth-child(2) > div');
          const toggleRect = toggle ? toggle.getBoundingClientRect() : null;
          const actorRect = actorCell ? actorCell.getBoundingClientRect() : null;
          const span = toggle?.querySelector("span");
          return {
            hasSlimScroll: Boolean(container?.classList.contains("slim-scroll")),
            containerOverflowPx: container ? Math.max(0, container.scrollWidth - container.clientWidth) : -1,
            toggleHasTitle: Boolean(toggle?.getAttribute("title")?.startsWith("{")),
            toggleClipsOutsideCard: Boolean(toggleRect && cardRect && toggleRect.right > cardRect.right + 1),
            toggleUsesEllipsis: span ? getComputedStyle(span).textOverflow === "ellipsis" : false,
            actorLineHeightPx: actorRect ? Math.round(actorRect.height) : 0
          };
        });
        if (
          !compactAuditCheck.hasSlimScroll ||
          compactAuditCheck.containerOverflowPx > 1 ||
          !compactAuditCheck.toggleHasTitle ||
          compactAuditCheck.toggleClipsOutsideCard ||
          !compactAuditCheck.toggleUsesEllipsis ||
          compactAuditCheck.actorLineHeightPx > 28
        ) {
          throw new Error(`1024px 紧凑屏审计表存在裁切或折行异常 (#92): ${JSON.stringify(compactAuditCheck)}`);
        }
        const compactShot = await snap(adminPage, "16f-admin-compact-1024.png");

        // 点击首行摘要详情按钮，验证可展开完整格式化 JSON 且无横向溢出
        const firstDetailToggle = adminPage.locator('[data-testid^="audit-detail-toggle-"]').first();
        if (await firstDetailToggle.isVisible().catch(() => false)) {
          await firstDetailToggle.click();
          const expandedDetail = adminPage.locator('[data-testid^="audit-detail-row-"]').first();
          await expandedDetail.waitFor({ state: "visible", timeout: 5_000 });
          const expandedText = (await expandedDetail.textContent()) || "";
          if (!expandedText.includes("{")) {
            throw new Error(`展开审计详情后未显示格式化 JSON: ${expandedText}`);
          }
          await assertAdminViewTelemetry("Compact 1024 Detail Expanded");
          await firstDetailToggle.click();
          await expandedDetail.waitFor({ state: "hidden", timeout: 5_000 });
        }

        // #154/#161 校验「联网工具」1024x768 紧凑视口无溢出、表单控件背景令牌及中文化空态
        await nav.getByText("联网工具").click();
        await adminPage.locator('[data-testid="web-tools-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.locator('[data-testid="web-tools-view"] button:has-text("刷新") svg.animate-spin').waitFor({ state: "detached", timeout: 10_000 }).catch(() => {});
        await assertAdminViewTelemetry("WebTools Compact 1024");
        await assertWebToolsSurfaces("Compact 1024", false);
        const compactEmptyText =
          (await adminPage.locator('[data-testid="web-tool-providers-empty"]').textContent()) ?? "";
        if (compactEmptyText.includes("Search & Fetch")) {
          throw new Error(`1024px 紧凑屏联网工具空态残留英文 Search & Fetch (#161): ${compactEmptyText}`);
        }
        const webToolsCompactShot = await snap(adminPage, "16l-admin-web-tools-compact-1024.png");

        return {
          isPortalView: true,
          telemetry: overviewTelemetry,
          loginShot,
          screenshot: overviewShot,
          providersQuotasShot,
          destructiveConfirmShot,
          mcpCatalogShot,
          policyMcpShot,
          runtimeShot,
          webToolsLightShot,
          auditDarkShot,
          webToolsDarkShot,
          compactShot,
          webToolsCompactShot,
          loginTelemetry,
          overviewTelemetry,
          runtimeTelemetry,
          darkAuditTelemetry,
          compactTelemetry,
          badgeContrastAudit,
          compactAuditCheck
        };
      } finally {
        const lightSwitch = adminPage.locator('aside[aria-label="中控导航栏"] button[aria-label="浅色"]');
        if (await lightSwitch.isVisible().catch(() => false)) {
          await lightSwitch.click().catch(() => {});
        }
        await adminPage.evaluate(() => window.localStorage.removeItem("tracking-harness:admin-theme")).catch(() => {});
        await adminPage.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });
    await adminCtx.close();

    // 16b. Control Center RBAC 权限隔离与只读裁剪端到端校验 (member / auditor)
    const rbacCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const rbacPage = await rbacCtx.newPage();
    attachListeners(rbacPage, "admin-rbac");
    await runScenario(scenarios, "16b-admin-rbac-enforcement", async () => {
      const memberCreds = {
        email: "e2e-member@tracking-harness.dev",
        displayName: "E2E Member",
        password: "MemberPass123!",
        orgRole: "member"
      };
      const auditorCreds = {
        email: "e2e-auditor@tracking-harness.dev",
        displayName: "E2E Auditor",
        password: "AuditorPass123!",
        orgRole: "auditor"
      };

      for (const account of [memberCreds, auditorCreds]) {
        const createRes = await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify(account)
        });
        if (!createRes.ok) {
          throw new Error(`创建 RBAC 测试账号 ${account.email} 失败: HTTP ${createRes.status} ${await createRes.text()}`);
        }
      }

      // 通过 Node fetch 校验后端 RBAC 强制拦截（避免页面监听误报预期 403）
      const loginTokenFor = async (creds) => {
        const res = await fetch(`${controlPlaneUrl}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: creds.email, password: creds.password, deviceLabel: "RBAC E2E" })
        });
        if (!res.ok) {
          throw new Error(`RBAC 账号 ${creds.email} 登录失败: HTTP ${res.status}`);
        }
        const data = await res.json();
        return data.accessToken;
      };

      const memberToken = await loginTokenFor(memberCreds);
      const memberOverviewRes = await fetch(`${controlPlaneUrl}/api/admin/overview`, {
        headers: { Authorization: `Bearer ${memberToken}` }
      });
      if (memberOverviewRes.status !== 403) {
        throw new Error(`普通 member 访问 /api/admin/overview 应返回 403，实际为 HTTP ${memberOverviewRes.status}`);
      }

      const auditorToken = await loginTokenFor(auditorCreds);
      const auditorOverviewRes = await fetch(`${controlPlaneUrl}/api/admin/overview`, {
        headers: { Authorization: `Bearer ${auditorToken}` }
      });
      if (!auditorOverviewRes.ok) {
        throw new Error(`auditor 只读查询 /api/admin/overview 应成功，实际为 HTTP ${auditorOverviewRes.status}`);
      }
      const auditorWriteRes = await fetch(`${controlPlaneUrl}/api/admin/organization`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${auditorToken}`
        },
        body: JSON.stringify({ name: "Should Not Update" })
      });
      if (auditorWriteRes.status !== 403) {
        throw new Error(`auditor 写操作 PATCH /api/admin/organization 应返回 403，实际为 HTTP ${auditorWriteRes.status}`);
      }

      // 1) 普通 member 登录中控门户：正常进入个人中心（我的用量 / 个人资料 / 我的工作区），无任何组织管理菜单
      await rbacPage.goto(adminUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await rbacPage.locator('[data-testid="admin-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
      await rbacPage.locator('input[aria-label="邮箱"]').fill(memberCreds.email);
      await rbacPage.locator('input[aria-label="密码"]').fill(memberCreds.password);
      await rbacPage.locator('button[type="submit"]').click();

      await rbacPage.locator('[data-testid="portal-my-usage-view"]').waitFor({ state: "visible", timeout: 15_000 });
      const memberNav = rbacPage.locator('nav[aria-label="中控台导航"]');
      if ((await memberNav.getByText("总览").count()) !== 0) {
        throw new Error("普通成员不应看到「总览」组织管理导航项");
      }

      const assertRbacBadgeSingleLine = async (expectedRoleLabel) => {
        const badgeCheck = await rbacPage.evaluate((roleText) => {
          const sidebar = document.querySelector('aside[aria-label="中控导航栏"]');
          if (!sidebar) return { found: false };
          const badges = Array.from(sidebar.querySelectorAll('[data-status-tone]'));
          const badge = badges.find((el) => el.textContent?.trim() === roleText);
          if (!badge) return { found: false, allBadges: badges.map((b) => b.textContent?.trim()) };
          const rect = badge.getBoundingClientRect();
          const sidebarRect = sidebar.getBoundingClientRect();
          const cs = getComputedStyle(badge);
          return {
            found: true,
            height: Math.round(rect.height),
            width: Math.round(rect.width),
            rightOverflow: Math.round(rect.right - sidebarRect.right),
            scrollOverflow: Math.max(0, badge.scrollWidth - badge.clientWidth),
            whiteSpace: cs.whiteSpace
          };
        }, expectedRoleLabel);
        if (
          !badgeCheck.found ||
          badgeCheck.height > 26 ||
          badgeCheck.rightOverflow > 0 ||
          badgeCheck.scrollOverflow > 1 ||
          badgeCheck.whiteSpace !== "nowrap"
        ) {
          throw new Error(`RBAC 侧栏角色徽章 "${expectedRoleLabel}" 折行或溢出 (#116): ${JSON.stringify(badgeCheck)}`);
        }
      };

      const assertRbacActiveNav = async (navLoc, expectedLabel) => {
        const currentLabels = await navLoc.evaluate((navEl) =>
          Array.from(navEl.querySelectorAll('button[aria-current="page"]')).map((b) => b.textContent?.trim() ?? "")
        );
        if (currentLabels.length !== 1 || currentLabels[0] !== expectedLabel) {
          throw new Error(`RBAC 侧栏 aria-current="page" 应仅指向 "${expectedLabel}"，实际为: ${JSON.stringify(currentLabels)}`);
        }
      };

      await assertRbacActiveNav(memberNav, "我的用量");
      await assertRbacBadgeSingleLine("普通成员");

      await memberNav.getByText("个人资料与安全").click();
      await rbacPage.locator('[data-testid="portal-my-profile-view"]').waitFor({ state: "visible", timeout: 10_000 });
      await assertRbacActiveNav(memberNav, "个人资料与安全");
      await rbacPage.locator('input[aria-label="个人显示名称"]').fill("E2E Member Updated");
      await rbacPage.locator('button:has-text("保存资料")').click();
      await rbacPage.getByText("个人资料已更新。").waitFor({ state: "visible", timeout: 10_000 });

      await memberNav.getByText("我的模型与策略").click();
      await rbacPage.locator('[data-testid="portal-my-resources-view"]').waitFor({ state: "visible", timeout: 10_000 });
      await assertRbacActiveNav(memberNav, "我的模型与策略");
      await assertRbacBadgeSingleLine("普通成员");

      const forbiddenTelemetry = await collectDomTelemetry(rbacPage);
      if (forbiddenTelemetry.horizontalOverflowPx > 0 || forbiddenTelemetry.unlabeledVisibleButtonsCount > 0) {
        throw new Error(`Member Portal 遥测异常: ${JSON.stringify(forbiddenTelemetry)}`);
      }
      const forbiddenShot = await snap(rbacPage, "16g-portal-member-view.png");

      await rbacPage.locator('aside[aria-label="中控导航栏"] button:has-text("退出")').click();
      await rbacPage.locator('[data-testid="admin-login-view"]').waitFor({ state: "visible", timeout: 10_000 });

      // 2) 前端 auditor 只读裁剪校验
      await rbacPage.locator('input[aria-label="邮箱"]').fill(auditorCreds.email);
      await rbacPage.locator('input[aria-label="密码"]').fill(auditorCreds.password);
      await rbacPage.locator('button[type="submit"]').click();

      await rbacPage.locator('[data-testid="admin-overview-view"]').waitFor({ state: "visible", timeout: 15_000 });
      await rbacPage.getByText("审计员（只读）", { exact: true }).waitFor({ state: "visible", timeout: 10_000 });
      await assertRbacBadgeSingleLine("审计员（只读）");
      const nav = rbacPage.locator('nav[aria-label="中控台导航"]');
      await assertRbacActiveNav(nav, "总览");
      if ((await nav.getByText("安全策略").count()) !== 0) {
        throw new Error("auditor 角色不应看到“安全策略”导航项");
      }
      await nav.getByText("用户与角色").click();
      await rbacPage.locator('[data-testid="admin-users-view"]').waitFor({ state: "visible", timeout: 10_000 });
      await rbacPage.locator('[data-testid^="admin-user-row-"]').first().waitFor({ state: "visible", timeout: 10_000 });
      if ((await rbacPage.locator('button:has-text("新建用户")').count()) !== 0) {
        throw new Error("auditor 角色在用户管理页不应看到“新建用户”写按钮");
      }
      if (
        (await rbacPage.locator('button[aria-label^="禁用成员 "], [data-testid^="user-disable-confirm-"]').count()) !== 0
      ) {
        throw new Error("auditor 角色在用户管理页不应看到成员禁用或二次确认控件 (#123)");
      }
      await rbacPage.locator('[data-testid^="admin-user-row-"] button:has-text("在线会话")').first().click();
      await rbacPage.locator('[data-testid^="admin-user-session-row-"]').first().waitFor({ state: "visible", timeout: 10_000 });
      if (
        (await rbacPage.locator('button[aria-label^="强踢吊销会话 "], [data-testid^="session-revoke-confirm-"]').count()) !== 0
      ) {
        throw new Error("auditor 角色在用户会话面板不应看到强踢吊销或确认控件 (#123)");
      }
      await nav.getByText("会话空间").click();
      await rbacPage.locator('[data-testid="admin-workspaces-view"]').waitFor({ state: "visible", timeout: 10_000 });
      await rbacPage.locator('[data-testid^="admin-workspace-row-"]').first().waitFor({ state: "visible", timeout: 10_000 });
      if (
        (await rbacPage.locator('button[aria-label^="删除会话空间 "], [data-testid^="workspace-delete-confirm-"]').count()) !== 0
      ) {
        throw new Error("auditor 角色在会话空间页不应看到删除或二次确认控件 (#123)");
      }
      await nav.getByText("供应商与模型").click();
      await rbacPage.locator('[data-testid="admin-providers-view"]').waitFor({ state: "visible", timeout: 10_000 });
      await rbacPage.locator('[data-testid^="admin-provider-card-"]').first().waitFor({ state: "visible", timeout: 10_000 });
      if ((await rbacPage.locator('button:has-text("新增组织供应商")').count()) !== 0) {
        throw new Error("auditor 角色在供应商管理页不应看到“新增组织供应商”写按钮");
      }
      if (
        (await rbacPage.locator('button[aria-label^="删除供应商 "], button[aria-label^="移除模型 "]').count()) !== 0
      ) {
        throw new Error("auditor 角色在供应商与模型页不应看到删除/移除写按钮 (#123)");
      }
      await nav.getByText("配额与用量").click();
      await rbacPage.locator('[data-testid="admin-quotas-usage-view"]').waitFor({ state: "visible", timeout: 10_000 });
      await rbacPage.locator('button[aria-label="刷新配额与用量"] svg.animate-spin').waitFor({ state: "detached", timeout: 10_000 }).catch(() => {});
      if (
        (await rbacPage.locator('button[aria-label^="删除配额规则 "], [data-testid^="quota-delete-confirm-"]').count()) !== 0
      ) {
        throw new Error("auditor 角色在配额页不应看到删除配额或确认控件 (#123)");
      }
      await nav.getByText("MCP 目录").click();
      await rbacPage.locator('[data-testid="admin-mcp-catalog-view"]').waitFor({ state: "visible", timeout: 10_000 });
      if ((await rbacPage.locator('button:has-text("发布推荐 MCP")').count()) !== 0) {
        throw new Error("auditor 角色在 MCP 目录页不应看到“发布推荐 MCP”写按钮");
      }
      if (
        (await rbacPage.locator('button[aria-label^="删除 MCP "], [data-testid^="mcp-delete-confirm-"]').count()) !== 0
      ) {
        throw new Error("auditor 角色在 MCP 目录页不应看到删除或确认控件 (#135)");
      }
      await nav.getByText("联网工具").click();
      await rbacPage.locator('[data-testid="web-tools-view"]').waitFor({ state: "visible", timeout: 10_000 });
      await rbacPage.locator('[data-testid="web-tools-view"] button:has-text("刷新") svg.animate-spin').waitFor({ state: "detached", timeout: 10_000 }).catch(() => {});
      if (
        (await rbacPage.locator('[data-testid="add-web-tool-provider-btn"], [data-testid="save-web-tools-config-btn"]').count()) !== 0
      ) {
        throw new Error("auditor 角色在联网工具页不应看到「新增联网供应商」或「保存配置」写按钮 (#154)");
      }
      const auditorWebToolsSwitchCheck = await rbacPage.evaluate(() => {
        const labels = ["启用组织联网工具", "开放网页搜索", "开放网页抓取"];
        return labels.map((text) => {
          const el = Array.from(document.querySelectorAll('[data-testid="web-tools-view"] label')).find((lbl) =>
            lbl.textContent?.includes(text)
          );
          const input = el?.querySelector('input[type="checkbox"]');
          return {
            text,
            found: Boolean(el),
            cursor: el ? getComputedStyle(el).cursor : "",
            disabled: input instanceof HTMLInputElement ? input.disabled : false
          };
        });
      });
      if (
        auditorWebToolsSwitchCheck.some((item) => !item.found || item.cursor !== "default" || !item.disabled)
      ) {
        throw new Error(`auditor 角色在联网工具页开关只读态与光标异常 (#154): ${JSON.stringify(auditorWebToolsSwitchCheck)}`);
      }
      const auditorEmptyText =
        (await rbacPage.locator('[data-testid="web-tool-providers-empty"]').textContent()) ?? "";
      if (
        !auditorEmptyText.includes("当前组织暂未配置联网工具供应商，请联系组织管理员添加") ||
        auditorEmptyText.includes("点击右上角") ||
        auditorEmptyText.includes("Search & Fetch")
      ) {
        throw new Error(`auditor 角色在联网工具页空态引导文案违反 RBAC 裁剪或中文化规范 (#161): ${auditorEmptyText}`);
      }
      const auditorTelemetry = await collectDomTelemetry(rbacPage);
      if (auditorTelemetry.horizontalOverflowPx > 0 || auditorTelemetry.unlabeledVisibleButtonsCount > 0) {
        throw new Error(`Admin Auditor 遥测异常: ${JSON.stringify(auditorTelemetry)}`);
      }

      return {
        isPortalView: true,
        telemetry: forbiddenTelemetry,
        screenshot: forbiddenShot,
        forbiddenTelemetry,
        auditorTelemetry,
        apiRbacVerified: true
      };
    });
    await rbacCtx.close();

    // 17. Issue #172：云端会话跨设备续用（双浏览器上下文、空本机偏好从侧栏打开、挂起/运行态保留、深链与越权防泄漏）
    await runScenario(scenarios, "17-cloud-session-cross-device-resume", async () => {
      const rpcCloud17 = async (method, params, id, extraHeaders = {}) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`,
            ...extraHeaders
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const expandSidebarIfNeeded = async (targetPage) => {
        const sidebar = targetPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          const openBtn = targetPage.locator('button[aria-label="展开左侧导航栏"]');
          if (await openBtn.isVisible().catch(() => false)) {
            await openBtn.click();
            await sidebar.waitFor({ state: "visible", timeout: 5_000 });
          }
        }
        return sidebar;
      };

      const loginWebViaSso = async (targetCtx, targetPage, creds, targetUrl) => {
        await targetPage.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await targetPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup] = await Promise.all([
          targetCtx.waitForEvent("page", { timeout: 15_000 }),
          targetPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup.locator('input[aria-label="邮箱"]').fill(creds.email);
        await popup.locator('input[aria-label="密码"]').fill(creds.password);
        await popup.locator('button[type="submit"]').click();
        await targetPage
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        return expandSidebarIfNeeded(targetPage);
      };

      const pollSessionStatus = async (sessionId, targetStatus, label) => {
        const deadline = Date.now() + 15_000;
        let lastDetail = null;
        while (Date.now() < deadline) {
          lastDetail = await rpcCloud17("session.get", { sessionId }, `17-poll-${label}`);
          if (lastDetail?.session?.status === targetStatus) {
            return lastDetail;
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        throw new Error(
          `17 ${label} (${sessionId}) 未进入 ${targetStatus}，实际为: ${lastDetail?.session?.status}`
        );
      };

      const origSettings = await rpcCloud17("settings.get", {}, "17-orig-settings");
      const mockModel = (origSettings?.models ?? []).find(
        (m) => m.enabled !== false && (m.provider === "mock" || String(m.model).includes("mock"))
      );
      let settingsModified = false;

      const createdSessionIds = [];
      let contextA = null;
      let contextB = null;
      let coldDeepLinkCtx = null;
      let unauthMemberCtx = null;
      let sRunningId = "";

      try {
        const needsModelSwitch = Boolean(mockModel && origSettings?.activeModelId !== mockModel.id);
        const origAllowRules = origSettings?.toolPermissionRules?.allow ?? [];
        const needsPermFix = origAllowRules.includes("write_file");
        if (needsModelSwitch || needsPermFix) {
          await rpcCloud17(
            "settings.update",
            {
              ...(needsModelSwitch ? { activeModelId: mockModel.id } : {}),
              ...(needsPermFix
                ? {
                    toolPermissionRules: {
                      allow: origAllowRules.filter((r) => r !== "write_file"),
                      ask: origSettings?.toolPermissionRules?.ask ?? [],
                      deny: origSettings?.toolPermissionRules?.deny ?? []
                    }
                  }
                : {})
            },
            "17-prep-settings"
          );
          settingsModified = true;
        }

        // 1) 上下文 A 登录，在云端创建含产物历史会话 S_history、多个挂起态会话，以及最后创建的 S_other 后关闭上下文 A
        contextA = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await contextA.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
        const pageA = await contextA.newPage();
        attachListeners(pageA, "web-17-device-a");

        const sidebarA = await loginWebViaSso(contextA, pageA, e2eCredentials, webUrl);
        const beforeIds = new Set((await rpcCloud17("session.list", {}, "17-list-0")).map((s) => s.id));

        await sidebarA.getByRole("button", { name: "新建对话", exact: true }).click();
        await pageA.waitForFunction(
          () => document.querySelectorAll('[data-message-role="user"]').length === 0,
          undefined,
          { timeout: 8_000 }
        );
        await sendPrompt(pageA, "[artifact] CrossDeviceSecret172 cloud handoff history");
        await pageA.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 15_000 });
        await pageA.locator('button[aria-label="发送消息"]').waitFor({ state: "visible", timeout: 15_000 });

        const listAfterHistory = await rpcCloud17("session.list", {}, "17-list-history");
        const sHistory = listAfterHistory.find((s) => !beforeIds.has(s.id));
        if (!sHistory) {
          throw new Error("17 未定位到上下文 A 创建的历史云端会话 S_history");
        }
        const sHistoryId = sHistory.id;
        createdSessionIds.push(sHistoryId);
        const persistedHistoryDetail = await pollSessionStatus(sHistoryId, "idle", "history-idle");
        const persistedCompletedEv = [...(persistedHistoryDetail.events ?? [])]
          .reverse()
          .find((e) => e.event?.type === "message.completed");
        const persistedAssistantText =
          persistedCompletedEv?.event?.content?.trim() || "";
        const persistedArtifactTitle = persistedHistoryDetail.artifacts?.[0]?.title ?? "";
        if (!persistedAssistantText || !persistedArtifactTitle) {
          throw new Error(
            `17 沙箱持久化历史消息或产物为空: ${JSON.stringify({
              persistedAssistantText,
              artifactsCount: persistedHistoryDetail.artifacts?.length ?? 0
            })}`
          );
        }

        // 创建 awaiting_approval / awaiting_clarification / awaiting_takeover 三种挂起态云端会话
        const sApproval = await rpcCloud17(
          "session.create",
          { title: "Approval Gate 172", permissionMode: "ask" },
          "17-create-approval"
        );
        const sApprovalId = sApproval.id;
        createdSessionIds.push(sApprovalId);
        await rpcCloud17(
          "session.send",
          { sessionId: sApprovalId, content: "[write:/guarded-172.txt] Cross-device approval gate" },
          "17-send-approval"
        );
        await pollSessionStatus(sApprovalId, "awaiting_approval", "approval");

        const sClarify = await rpcCloud17(
          "session.create",
          { title: "Clarify Gate 172" },
          "17-create-clarify"
        );
        const sClarifyId = sClarify.id;
        createdSessionIds.push(sClarifyId);
        await rpcCloud17(
          "session.send",
          { sessionId: sClarifyId, content: "[clarify] Cross-device clarify gate" },
          "17-send-clarify"
        );
        await pollSessionStatus(sClarifyId, "awaiting_clarification", "clarify");

        const sTakeover = await rpcCloud17(
          "session.create",
          { title: "Takeover Gate 172" },
          "17-create-takeover"
        );
        const sTakeoverId = sTakeover.id;
        createdSessionIds.push(sTakeoverId);
        await rpcCloud17(
          "session.send",
          { sessionId: sTakeoverId, content: "[takeover] Cross-device takeover gate" },
          "17-send-takeover"
        );
        await pollSessionStatus(sTakeoverId, "awaiting_takeover", "takeover");

        // 最后再创建 S_other 并使其成为工作区最后活跃会话，强迫上下文 B 必须从侧栏会话列表主动找到并打开 S_history
        await sidebarA.getByRole("button", { name: "新建对话", exact: true }).click();
        await pageA.waitForFunction(
          () => document.querySelectorAll('[data-message-role="user"]').length === 0,
          undefined,
          { timeout: 8_000 }
        );
        await sendPrompt(pageA, "CrossDeviceOther172 latest session");
        await pageA
          .locator('[data-message-role="assistant"]')
          .filter({ hasText: "CrossDeviceOther172 latest session" })
          .waitFor({ state: "visible", timeout: 15_000 });
        await pageA.locator('button[aria-label="发送消息"]').waitFor({ state: "visible", timeout: 15_000 });

        const listAfterOther = await rpcCloud17("session.list", {}, "17-list-other");
        const knownIds = new Set([...beforeIds, ...createdSessionIds]);
        const sOther = listAfterOther.find((s) => !knownIds.has(s.id));
        if (!sOther) {
          throw new Error("17 未定位到上下文 A 最后创建的会话 S_other");
        }
        const sOtherId = sOther.id;
        createdSessionIds.push(sOtherId);
        await pollSessionStatus(sOtherId, "idle", "other-idle");

        await fetch(
          `${controlPlaneUrl}/api/me/cloud-preferences`,
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${e2eAuth.accessToken}`
            },
            body: JSON.stringify({ lastActiveSessionId: sOtherId })
          }
        );

        // 彻底关闭设备 A 上下文
        await contextA.close();
        contextA = null;

        // 2) 全新上下文 B（空的本机 localStorage 偏好）登录同一账号，从侧栏找到并打开 S_history
        contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await contextB.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
        const pageB = await contextB.newPage();
        attachListeners(pageB, "web-17-device-b");

        await pageB.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await pageB.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const emptyPrefsBeforeLogin = await pageB.evaluate(() =>
          window.localStorage.getItem("tracking-harness:ui-prefs")
        );
        if (emptyPrefsBeforeLogin !== null) {
          throw new Error(`17 上下文 B 登录前应为空本机偏好，实际为: ${emptyPrefsBeforeLogin}`);
        }

        const sidebarB = await loginWebViaSso(contextB, pageB, e2eCredentials, webUrl);
        const sHistoryRowB = sidebarB.locator(`[data-session-id="${sHistoryId}"] button`).first();
        await sHistoryRowB.waitFor({ state: "visible", timeout: 12_000 });
        await sHistoryRowB.scrollIntoViewIfNeeded();
        await sHistoryRowB.click();

        await pageB.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 15_000 });
        await pageB.locator('button[aria-label="发送消息"]').waitFor({ state: "visible", timeout: 10_000 });

        const historyConvoTextB =
          (await pageB.locator('[data-testid="main-conversation-column"]').textContent()) ?? "";
        const normalizedConvoB = historyConvoTextB.replace(/\s+/g, " ");
        const expectedAssistantSnippet = persistedAssistantText
          .replace(/`+/g, "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 40);
        const artifactTextB =
          (await pageB.locator('section[aria-label="产物预览"]').textContent()) ?? "";
        const sandboxHistoryNow = await rpcCloud17("session.get", { sessionId: sHistoryId }, "17-verify-history");
        if (
          !normalizedConvoB.includes("CrossDeviceSecret172 cloud handoff history") ||
          !normalizedConvoB.includes(expectedAssistantSnippet) ||
          !artifactTextB.includes(persistedArtifactTitle) ||
          sandboxHistoryNow?.session?.status !== "idle"
        ) {
          throw new Error(
            `17 上下文 B 从侧栏打开 S_history 后状态或数据与沙箱不一致: ${JSON.stringify({
              status: sandboxHistoryNow?.session?.status,
              persistedArtifactTitle,
              expectedAssistantSnippet,
              hasUserPrompt: normalizedConvoB.includes("CrossDeviceSecret172 cloud handoff history"),
              hasAssistantSnippet: normalizedConvoB.includes(expectedAssistantSnippet),
              hasArtifactTitle: artifactTextB.includes(persistedArtifactTitle)
            })}`
          );
        }
        const historyTelemetry = await collectDomTelemetry(pageB);
        if (historyTelemetry.horizontalOverflowPx > 0 || historyTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`17 上下文 B 历史恢复界面遥测异常: ${JSON.stringify(historyTelemetry)}`);
        }
        const historyShot = await snap(pageB, "17a-cross-device-resume-history.png");

        // 3) 上下文 B 从侧栏依次打开 awaiting_approval / awaiting_clarification / awaiting_takeover / running，断言均不退化为 idle
        const sApprovalRowB = sidebarB.locator(`[data-session-id="${sApprovalId}"] button`).first();
        await sApprovalRowB.scrollIntoViewIfNeeded();
        await sApprovalRowB.click();
        await pageB.getByText("需要工具审批：write_file").waitFor({ state: "visible", timeout: 12_000 });
        await pageB.locator('[data-testid="composer-interrupt-guard"]').waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByRole("button", { name: "批准执行" }).waitFor({ state: "visible", timeout: 8_000 });
        const sandboxApprovalNow = await rpcCloud17("session.get", { sessionId: sApprovalId }, "17-verify-approval");
        if (sandboxApprovalNow?.session?.status !== "awaiting_approval") {
          throw new Error(
            `17 awaiting_approval 恢复后状态退化: ${sandboxApprovalNow?.session?.status}`
          );
        }
        const approvalTelemetry = await collectDomTelemetry(pageB);
        if (approvalTelemetry.horizontalOverflowPx > 0 || approvalTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`17 上下文 B 审批挂起恢复界面遥测异常: ${JSON.stringify(approvalTelemetry)}`);
        }
        const approvalShot = await snap(pageB, "17b-cross-device-resume-approval.png");

        const sClarifyRowB = sidebarB.locator(`[data-session-id="${sClarifyId}"] button`).first();
        await sClarifyRowB.scrollIntoViewIfNeeded();
        await sClarifyRowB.click();
        await pageB.getByText("Clarify task scope").waitFor({ state: "visible", timeout: 12_000 });
        await pageB.locator('[data-testid="composer-interrupt-guard"]').waitFor({ state: "visible", timeout: 8_000 });
        const clarifyCapsuleStatus = await pageB
          .locator('[data-tool-name="request_clarification"]')
          .last()
          .getAttribute("data-tool-status");
        const sandboxClarifyNow = await rpcCloud17("session.get", { sessionId: sClarifyId }, "17-verify-clarify");
        if (
          clarifyCapsuleStatus !== "awaiting-input" ||
          sandboxClarifyNow?.session?.status !== "awaiting_clarification"
        ) {
          throw new Error(
            `17 awaiting_clarification 恢复异常: capsule=${clarifyCapsuleStatus}, status=${sandboxClarifyNow?.session?.status}`
          );
        }

        const sTakeoverRowB = sidebarB.locator(`[data-session-id="${sTakeoverId}"] button`).first();
        await sTakeoverRowB.scrollIntoViewIfNeeded();
        await sTakeoverRowB.click();
        await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 12_000 });
        const sandboxTakeoverNow = await rpcCloud17("session.get", { sessionId: sTakeoverId }, "17-verify-takeover");
        if (sandboxTakeoverNow?.session?.status !== "awaiting_takeover") {
          throw new Error(
            `17 awaiting_takeover 恢复异常: ${sandboxTakeoverNow?.session?.status}`
          );
        }

        // 发起由远端设备控制的 running 会话，验证上下文 B 从侧栏打开后维持 running 态
        const sRunningCreated = await rpcCloud17(
          "session.create",
          { title: "Running Gate 172" },
          "17-create-running",
          {
            "X-Harness-Client-Id": "e2e-172-device-a",
            "X-Harness-Device-Label": encodeURIComponent("设备 A")
          }
        );
        sRunningId = sRunningCreated.id;
        createdSessionIds.push(sRunningId);
        await rpcCloud17(
          "session.send",
          { sessionId: sRunningId, content: "[slow-tool:4800] Cross-device running gate" },
          "17-send-running",
          {
            "X-Harness-Client-Id": "e2e-172-device-a",
            "X-Harness-Device-Label": encodeURIComponent("设备 A")
          }
        );
        await pollSessionStatus(sRunningId, "running", "running");

        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const runningItemB = pageB.getByTestId(`sidebar-running-item-${sRunningId}`);
        await runningItemB.waitFor({ state: "visible", timeout: 10_000 });
        await runningItemB.click();
        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "visible", timeout: 10_000 });
        const sandboxRunningNow = await rpcCloud17("session.get", { sessionId: sRunningId }, "17-verify-running");
        if (sandboxRunningNow?.session?.status !== "running") {
          throw new Error(`17 running 会话恢复后状态退化: ${sandboxRunningNow?.session?.status}`);
        }
        await rpcCloud17("session.abort", { sessionId: sRunningId }, "17-abort-running").catch(() => {});

        // 4) 合法 ?session= 深链：已登录直达 + 未登录冷启经 SSO 登录直达
        await pageB.goto(`${webUrl}/?session=${encodeURIComponent(sClarifyId)}`, {
          waitUntil: "domcontentloaded",
          timeout: 20_000
        });
        await pageB.getByText("Clarify task scope").waitFor({ state: "visible", timeout: 15_000 });
        await pageB.locator('[data-testid="composer-interrupt-guard"]').waitFor({ state: "visible", timeout: 8_000 });

        coldDeepLinkCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const coldPage = await coldDeepLinkCtx.newPage();
        attachListeners(coldPage, "web-17-cold-deeplink");
        await loginWebViaSso(
          coldDeepLinkCtx,
          coldPage,
          e2eCredentials,
          `${webUrl}/?session=${encodeURIComponent(sHistoryId)}`
        );
        await coldPage.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 15_000 });
        const coldText =
          (await coldPage.locator('[data-testid="main-conversation-column"]').textContent()) ?? "";
        if (!coldText.includes("CrossDeviceSecret172 cloud handoff history")) {
          throw new Error("17 未登录深链经 SSO 登录后未直达目标云端会话 S_history");
        }
        await coldDeepLinkCtx.close();
        coldDeepLinkCtx = null;

        // 5) 越权与无效 ?session= 深链对抗测试：真浏览器访问 + 零内容泄漏 + 简体中文错误 + 审计留痕
        const unauthEmail = "e2e-unauth-172@tracking-harness.dev";
        const unauthPass = "UnauthPass172!";
        const createUnauthRes = await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            email: unauthEmail,
            displayName: "E2E Unauth 172",
            password: unauthPass,
            orgRole: "member"
          })
        });
        if (!createUnauthRes.ok && createUnauthRes.status !== 409) {
          throw new Error(`17 创建越权验证成员失败: HTTP ${createUnauthRes.status}`);
        }

        unauthMemberCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const unauthPage = await unauthMemberCtx.newPage();
        const unauthPageErrors = [];
        const unauthUnexpectedConsoleErrors = [];
        unauthPage.on("pageerror", (err) => unauthPageErrors.push(err.message));
        unauthPage.on("console", (msg) => {
          if (msg.type() === "error") {
            const text = msg.text();
            if (/Failed to load resource: the server responded with a status of (400|403|404)/i.test(text)) {
              return;
            }
            unauthUnexpectedConsoleErrors.push(text);
          }
        });

        await loginWebViaSso(
          unauthMemberCtx,
          unauthPage,
          { email: unauthEmail, password: unauthPass },
          webUrl
        );

        const sensitiveLeaks = [
          "CrossDeviceSecret172",
          "Architecture Summary",
          "CrossDeviceOther172",
          "Approval Gate 172",
          sHistoryId
        ];
        let unauthErrorShot = "";
        let unauthTelemetry = null;
        const deepLinkProbes = [
          {
            label: "cross-user-session",
            url: `${webUrl}/?session=${encodeURIComponent(sHistoryId)}`,
            expectedStatus: 403,
            expectedMsg: "会话不存在或当前账号无权访问",
            captureShot: true
          },
          {
            label: "nonexistent-session",
            url: `${webUrl}/?session=nonexistent_session_172`,
            expectedStatus: 404,
            expectedMsg: "会话不存在或当前账号无权访问",
            captureShot: false
          },
          {
            label: "malformed-traversal-session",
            url: `${webUrl}/?session=${encodeURIComponent("../bad/session_172")}`,
            expectedStatus: 400,
            expectedMsg: "无效的会话标识",
            captureShot: false
          }
        ];

        for (const probe of deepLinkProbes) {
          const [resolveRes] = await Promise.all([
            unauthPage.waitForResponse(
              (r) => r.url().includes("/api/me/cloud-sessions/resolve"),
              { timeout: 15_000 }
            ),
            unauthPage.goto(probe.url, { waitUntil: "domcontentloaded", timeout: 20_000 })
          ]);
          const status = resolveRes.status();
          const resBody = await resolveRes.text().catch(() => "");
          if (status !== probe.expectedStatus) {
            throw new Error(
              `17 深链对抗 ${probe.label} 状态码异常: 期望 ${probe.expectedStatus}，实际 ${status} (${resBody})`
            );
          }
          for (const leak of sensitiveLeaks) {
            if (resBody.includes(leak)) {
              throw new Error(`17 深链对抗 ${probe.label} HTTP 响应泄露敏感信息 (${leak})`);
            }
          }
          const errBanner = unauthPage.locator('[data-testid="session-deeplink-error"]');
          await errBanner.waitFor({ state: "visible", timeout: 15_000 });
          const bannerText = (await errBanner.textContent()) ?? "";
          if (!bannerText.includes(probe.expectedMsg)) {
            throw new Error(
              `17 深链对抗 ${probe.label} 中文错误提示异常: 期望含「${probe.expectedMsg}」，实际「${bannerText}」`
            );
          }
          const bodyText = (await unauthPage.evaluate(() => document.body.textContent || "")) ?? "";
          for (const leak of sensitiveLeaks) {
            if (bodyText.includes(leak)) {
              throw new Error(`17 深链对抗 ${probe.label} 页面 DOM 泄露敏感信息 (${leak})`);
            }
          }
          if (probe.captureShot) {
            unauthTelemetry = await collectDomTelemetry(unauthPage);
            if (
              unauthTelemetry.horizontalOverflowPx > 0 ||
              unauthTelemetry.unlabeledVisibleButtonsCount > 0
            ) {
              throw new Error(`17 越权深链错误页遥测异常: ${JSON.stringify(unauthTelemetry)}`);
            }
            unauthErrorShot = await snap(unauthPage, "17c-deeplink-unauthorized-error.png");
          }
        }

        if (unauthPageErrors.length > 0 || unauthUnexpectedConsoleErrors.length > 0) {
          throw new Error(
            `17 越权探针页出现未预期运行时错误: pageErrors=${JSON.stringify(unauthPageErrors)}, consoleErrors=${JSON.stringify(unauthUnexpectedConsoleErrors)}`
          );
        }

        const auditRes = await fetch(
          `${controlPlaneUrl}/api/admin/audit-logs?action=cloud_session.deeplink.denied&limit=50`,
          { headers: { Authorization: `Bearer ${e2eAuth.accessToken}` } }
        );
        const auditJson = await auditRes.json();
        const hasAudit = (auditJson.items ?? []).some(
          (item) =>
            item.action === "cloud_session.deeplink.denied" &&
            item.targetId === sHistoryId &&
            item.detailJson?.sessionId === sHistoryId
        );
        if (!hasAudit) {
          throw new Error("17 越权深链未记录 cloud_session.deeplink.denied 审计日志");
        }

        // #246 校验云端会话空间 A/B 文件隔离（各会话独占 csp_<sessionId>，互不可见）
        const isoA = await rpcCloud17("session.create", { title: "Space Iso A 246" }, "246-iso-a");
        const isoB = await rpcCloud17("session.create", { title: "Space Iso B 246" }, "246-iso-b");
        createdSessionIds.push(isoA.id, isoB.id);
        const isoUploadRes = await fetch(`${controlPlaneUrl}/upload`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            sessionId: isoA.id,
            name: "iso-only-a.txt",
            mimeType: "text/plain",
            contentBase64: Buffer.from("SECRET_FROM_A_246", "utf8").toString("base64")
          })
        });
        if (isoUploadRes.status !== 200) {
          throw new Error(`17 会话 A 上传隔离探针文件失败: HTTP ${isoUploadRes.status}`);
        }
        const isoAttA = await isoUploadRes.json();
        const readFromA = await rpcCloud17(
          "workspace.readFile",
          { sessionId: isoA.id, path: isoAttA.path },
          "246-iso-read-a"
        );
        if (!String(readFromA?.content ?? "").includes("SECRET_FROM_A_246")) {
          throw new Error(`17 会话 A 未能读取自身隔离文件: ${JSON.stringify(readFromA)}`);
        }
        const readFromBRes = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "246-iso-read-b",
            method: "workspace.readFile",
            params: { sessionId: isoB.id, path: isoAttA.path }
          })
        });
        const readFromBJson = await readFromBRes.json();
        if (!readFromBJson.error || String(readFromBJson?.result?.content ?? "").includes("SECRET_FROM_A_246")) {
          throw new Error(`17 会话 B 不得读取会话 A 的隔离文件: ${JSON.stringify(readFromBJson)}`);
        }

        return {
          screenshot: historyShot,
          historyShot,
          approvalShot,
          unauthErrorShot,
          telemetry: historyTelemetry,
          approvalTelemetry,
          unauthTelemetry,
          sHistoryId,
          sApprovalId,
          sClarifyId,
          sTakeoverId,
          sRunningId
        };
      } finally {
        if (contextA) await contextA.close().catch(() => {});
        if (contextB) await contextB.close().catch(() => {});
        if (coldDeepLinkCtx) await coldDeepLinkCtx.close().catch(() => {});
        if (unauthMemberCtx) await unauthMemberCtx.close().catch(() => {});
        if (sRunningId) {
          await rpcCloud17("session.abort", { sessionId: sRunningId }, "17-final-abort").catch(() => {});
        }
        for (const sid of createdSessionIds) {
          await rpcCloud17("session.delete", { sessionId: sid }, `17-del-${sid}`).catch(() => {});
        }
        if (settingsModified) {
          await rpcCloud17(
            "settings.update",
            {
              ...(origSettings?.activeModelId ? { activeModelId: origSettings.activeModelId } : {}),
              ...(origSettings?.toolPermissionRules
                ? { toolPermissionRules: origSettings.toolPermissionRules }
                : {})
            },
            "17-restore-settings"
          ).catch(() => {});
        }
      }
    });

    // 17b. Issue #172：Desktop 本机与云端两套会话列表与本地偏好严格隔离门禁
    await runScenario(scenarios, "17b-desktop-cloud-local-list-isolation", async () => {
      const rpcLocal17b = async (method, params, id) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`Local RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };
      const rpcCloud17b = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const origLocalSettings = await rpcLocal17b("settings.get", {}, "17b-orig-local-settings");
      const origCloudSettings = await rpcCloud17b("settings.get", {}, "17b-orig-cloud-settings");
      let localSettingsPatched = false;
      let cloudSettingsPatched = false;
      let localSessionId = "";
      let cloudSessionId = "";
      let desktopIsoCtx = null;

      try {
        const localMock = (origLocalSettings?.models ?? []).find(
          (m) => m.enabled !== false && (m.provider === "mock" || String(m.model).includes("mock"))
        );
        if (!localMock) {
          await rpcLocal17b(
            "settings.update",
            {
              activeModelId: "prov-mock-172::mock-echo-agent",
              providers: [
                ...(origLocalSettings?.providers ?? []).filter((p) => p.id !== "prov-mock-172"),
                { id: "prov-mock-172", name: "Mock Isolation 172", type: "mock", enabled: true }
              ],
              models: [
                ...(origLocalSettings?.models ?? []).filter(
                  (m) => m.id !== "prov-mock-172::mock-echo-agent"
                ),
                {
                  id: "prov-mock-172::mock-echo-agent",
                  providerId: "prov-mock-172",
                  provider: "mock",
                  model: "mock-echo-agent",
                  label: "Mock Isolation 172",
                  enabled: true,
                  supportsReasoning: true,
                  reasoningEffort: "medium",
                  contextWindowTokens: 128000,
                  maxOutputTokens: 4096,
                  temperature: 0.2,
                  fallbackModels: []
                }
              ]
            },
            "17b-patch-local-model"
          );
          localSettingsPatched = true;
        } else if (origLocalSettings?.activeModelId !== localMock.id) {
          await rpcLocal17b("settings.update", { activeModelId: localMock.id }, "17b-select-local-mock");
          localSettingsPatched = true;
        }

        const cloudMock = (origCloudSettings?.models ?? []).find(
          (m) => m.enabled !== false && (m.provider === "mock" || String(m.model).includes("mock"))
        );
        if (cloudMock && origCloudSettings?.activeModelId !== cloudMock.id) {
          await rpcCloud17b("settings.update", { activeModelId: cloudMock.id }, "17b-select-cloud-mock");
          cloudSettingsPatched = true;
        }

        const createdLocal = await rpcLocal17b(
          "session.create",
          { title: "LocalOnly172 本机独立会话" },
          "17b-create-local"
        );
        localSessionId = createdLocal.id;
        await rpcLocal17b(
          "session.send",
          { sessionId: localSessionId, content: "LocalOnly172 marker message" },
          "17b-send-local"
        );
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          const det = await rpcLocal17b("session.get", { sessionId: localSessionId }, "17b-poll-local");
          if (det?.session?.status === "idle") break;
          await new Promise((r) => setTimeout(r, 150));
        }

        const createdCloud = await rpcCloud17b(
          "session.create",
          { title: "CloudOnly172 云端独立会话" },
          "17b-create-cloud"
        );
        cloudSessionId = createdCloud.id;
        await rpcCloud17b(
          "session.send",
          { sessionId: cloudSessionId, content: "CloudOnly172 marker message" },
          "17b-send-cloud"
        );
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          const det = await rpcCloud17b("session.get", { sessionId: cloudSessionId }, "17b-poll-cloud");
          if (det?.session?.status === "idle") break;
          await new Promise((r) => setTimeout(r, 150));
        }

        desktopIsoCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktopIsoCtx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktopIsoCtx.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-172";
          window.electronAPI = {
            platform: "win32",
            minimizeWindow: async () => {},
            toggleMaximizeWindow: async () => {},
            closeWindow: async () => {},
            pickFolder: async () => null,
            pickFiles: async () => [],
            getDaemonUrl: async () => daemonUrl,
            openExternalUrl: async () => {},
            sendNotification: async () => {},
            setPreventSleep: async () => {},
            loadAuthSession: async () => {
              try {
                const raw = window.localStorage.getItem(storageKey);
                return raw ? JSON.parse(raw) : null;
              } catch {
                return null;
              }
            },
            saveAuthSession: async (session) => {
              if (!session) window.localStorage.removeItem(storageKey);
              else window.localStorage.setItem(storageKey, JSON.stringify(session));
            }
          };
        }, serverUrl);

        const isoPage = await desktopIsoCtx.newPage();
        attachListeners(isoPage, "desktop-17b-isolation");
        await isoPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await isoPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [isoPopup] = await Promise.all([
          desktopIsoCtx.waitForEvent("page", { timeout: 15_000 }),
          isoPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await isoPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await isoPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await isoPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await isoPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await isoPopup.locator('button[type="submit"]').click();

        const sidebar = isoPage.locator('aside[aria-label="左侧导航栏"]');
        await sidebar.waitFor({ state: "visible", timeout: 20_000 });
        await isoPage.locator('[data-testid="desktop-session-source-switch"]').waitFor({ state: "visible", timeout: 8_000 });
        if ((await isoPage.locator('[data-testid="session-source-local-btn"]').getAttribute("aria-selected")) !== "true") {
          throw new Error("17b Desktop 登录后默认应处于「本机」会话来源");
        }

        const localBtn = sidebar.locator(`[data-session-id="${localSessionId}"] button`).first();
        await localBtn.waitFor({ state: "visible", timeout: 12_000 });
        if ((await sidebar.locator(`[data-session-id="${cloudSessionId}"]`).count()) !== 0) {
          throw new Error("17b 本机会话列表中混入了云端会话");
        }
        await localBtn.scrollIntoViewIfNeeded();
        await localBtn.click();
        await isoPage
          .locator('[data-testid="main-conversation-column"]')
          .getByText("LocalOnly172 marker message")
          .first()
          .waitFor({ state: "visible", timeout: 12_000 });

        // 切入云端列表：展示 C_172、不含 L_172，不覆盖本机 localActiveSessionId，且隐藏云端工作区栏与目录选择器 (#246)
        await isoPage.locator('[data-testid="session-source-cloud-btn"]').click();
        await isoPage.locator('[data-testid="session-source-cloud-btn"][aria-selected="true"]').waitFor({ state: "visible", timeout: 15_000 });
        await isoPage.waitForFunction(
          () => document.querySelector('[data-testid="environment-host-label"]')?.textContent?.trim() === "云端沙箱",
          undefined,
          { timeout: 12_000 }
        );
        if (
          (await isoPage.locator('[data-testid="desktop-cloud-workspace-bar"]').count()) !== 0 ||
          (await isoPage.locator('[data-testid="composer-workspace-btn"]').count()) !== 0 ||
          (await isoPage.locator('[data-testid="composer-worktree-toggle"]').count()) !== 0
        ) {
          throw new Error("17b Desktop 云端模式不得显示工作区切换栏、目录选择器或 Worktree 开关 (#246)");
        }
        const cloudBtn = sidebar.locator(`[data-session-id="${cloudSessionId}"] button`).first();
        await cloudBtn.waitFor({ state: "visible", timeout: 12_000 });
        if ((await sidebar.locator(`[data-session-id="${localSessionId}"]`).count()) !== 0) {
          throw new Error("17b 云端会话列表中混入了本机会话");
        }
        await cloudBtn.scrollIntoViewIfNeeded();
        await cloudBtn.click();
        await isoPage
          .locator('[data-testid="main-conversation-column"]')
          .getByText("CloudOnly172 marker message")
          .first()
          .waitFor({ state: "visible", timeout: 12_000 });

        const prefsInCloud = await isoPage.evaluate(() =>
          JSON.parse(window.localStorage.getItem("tracking-harness:ui-prefs") || "{}")
        );
        if (prefsInCloud.localActiveSessionId !== localSessionId) {
          throw new Error(
            `17b 切入云端后覆盖了本机 localActiveSessionId: 期望 ${localSessionId}，实际 ${prefsInCloud.localActiveSessionId}`
          );
        }
        const localServerSessionsNow = await rpcLocal17b("session.list", {}, "17b-check-local-list");
        if (localServerSessionsNow.some((s) => s.id === cloudSessionId)) {
          throw new Error("17b 本机守护进程持久化列表被云端会话污染");
        }
        const cloudIsolationTelemetry = await collectDomTelemetry(isoPage);
        if (cloudIsolationTelemetry.horizontalOverflowPx > 0 || cloudIsolationTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`17b 云端隔离界面遥测异常: ${JSON.stringify(cloudIsolationTelemetry)}`);
        }
        const desktopCloudShot = await snap(isoPage, "17d-desktop-cloud-isolation.png");

        // 切回本机：恢复 L_172 且不含 C_172，恢复目录选择器，同时核对云端持久化列表不被本机会话污染
        await isoPage.locator('[data-testid="session-source-local-btn"]').click();
        await isoPage.waitForFunction(
          () => document.querySelector('[data-testid="environment-host-label"]')?.textContent?.trim() === "本机",
          undefined,
          { timeout: 12_000 }
        );
        await isoPage.locator('[data-testid="composer-workspace-btn"]').waitFor({ state: "visible", timeout: 8_000 });
        await sidebar.locator(`[data-session-id="${localSessionId}"]`).waitFor({ state: "visible", timeout: 12_000 });
        if ((await sidebar.locator(`[data-session-id="${cloudSessionId}"]`).count()) !== 0) {
          throw new Error("17b 切回本机后列表混入了云端会话");
        }
        await isoPage
          .locator('[data-testid="main-conversation-column"]')
          .getByText("LocalOnly172 marker message")
          .first()
          .waitFor({ state: "visible", timeout: 12_000 });
        const cloudServerSessionsNow = await rpcCloud17b("session.list", {}, "17b-check-cloud-list");
        if (cloudServerSessionsNow.some((s) => s.id === localSessionId)) {
          throw new Error("17b 云端沙箱持久化列表被本机会话污染");
        }
        const localIsolationTelemetry = await collectDomTelemetry(isoPage);
        if (localIsolationTelemetry.horizontalOverflowPx > 0 || localIsolationTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`17b 本机隔离界面遥测异常: ${JSON.stringify(localIsolationTelemetry)}`);
        }
        const desktopLocalShot = await snap(isoPage, "17e-desktop-local-isolation.png");

        return {
          screenshot: desktopCloudShot,
          desktopCloudShot,
          desktopLocalShot,
          telemetry: localIsolationTelemetry,
          cloudIsolationTelemetry,
          localSessionId,
          cloudSessionId
        };
      } finally {
        if (desktopIsoCtx) await desktopIsoCtx.close().catch(() => {});
        if (localSessionId) {
          await rpcLocal17b("session.delete", { sessionId: localSessionId }, "17b-del-local").catch(() => {});
        }
        if (cloudSessionId) {
          await rpcCloud17b("session.delete", { sessionId: cloudSessionId }, "17b-del-cloud").catch(() => {});
        }
        if (localSettingsPatched && origLocalSettings) {
          await rpcLocal17b(
            "settings.update",
            {
              activeModelId: origLocalSettings.activeModelId ?? "",
              providers: origLocalSettings.providers ?? [],
              models: origLocalSettings.models ?? []
            },
            "17b-restore-local-settings"
          ).catch(() => {});
        }
        if (cloudSettingsPatched && origCloudSettings?.activeModelId) {
          await rpcCloud17b(
            "settings.update",
            { activeModelId: origCloudSettings.activeModelId },
            "17b-restore-cloud-settings"
          ).catch(() => {});
        }
      }
    });

    // 18. Issue #176：Desktop 原生选择器补齐 mimeType，且服务端按扩展名推断 image 供视觉模型使用
    await runScenario(scenarios, "18-desktop-picker-image-mime", async () => {
      const tinyPngB64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const fakeJpgB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");

      // 1) 服务端 /upload 在缺失或非图片 mimeType 下自动识别 .png / .jpg 为 image
      const rawPngUpload = await fetch(`${serverUrl}/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "server-probe.png", contentBase64: tinyPngB64 })
      });
      if (!rawPngUpload.ok) {
        throw new Error(`18 /upload PNG 探测失败: HTTP ${rawPngUpload.status}`);
      }
      const rawPngAtt = await rawPngUpload.json();
      if (rawPngAtt.kind !== "image" || rawPngAtt.mimeType !== "image/png") {
        throw new Error(`18 /upload PNG 推断异常: ${JSON.stringify(rawPngAtt)}`);
      }

      const rawJpgUpload = await fetch(`${serverUrl}/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "server-probe.jpg",
          contentBase64: fakeJpgB64,
          mimeType: "application/octet-stream"
        })
      });
      if (!rawJpgUpload.ok) {
        throw new Error(`18 /upload JPG 探测失败: HTTP ${rawJpgUpload.status}`);
      }
      const rawJpgAtt = await rawJpgUpload.json();
      if (rawJpgAtt.kind !== "image" || rawJpgAtt.mimeType !== "image/jpeg") {
        throw new Error(`18 /upload JPG 推断异常: ${JSON.stringify(rawJpgAtt)}`);
      }

      const rpcLocal18 = async (method, params, tag) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`18 ${method} failed: ${json.error.message}`);
        return json.result;
      };

      const origSettings = await rpcLocal18("settings.get", {}, "18-get-settings");
      let settingsPatched = false;
      let desktop18Ctx = null;
      let createdSessionId = null;

      try {
        await rpcLocal18(
          "settings.update",
          {
            activeModelId: "prov-mock-176::vision-agent",
            providers: [{ id: "prov-mock-176", name: "Mock", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock-176::vision-agent",
                providerId: "prov-mock-176",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock Vision Agent",
                enabled: true,
                supportsVision: true,
                supportsReasoning: false,
                supportedReasoningEfforts: [],
                reasoningEffort: "low",
                contextWindowTokens: 128000,
                maxOutputTokens: 4096,
                temperature: 0.2,
                fallbackModels: []
              }
            ]
          },
          "18-enable-vision-model"
        );
        settingsPatched = true;

        desktop18Ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktop18Ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktop18Ctx.addInitScript(
          ({ daemonUrl, pngB64 }) => {
            const storageKey = "desktop-e2e-cc-auth-176";
            window.electronAPI = {
              platform: "win32",
              minimizeWindow: async () => {},
              toggleMaximizeWindow: async () => {},
              closeWindow: async () => {},
              pickFolder: async () => null,
              // 故意不返回 mimeType，验证 desktop-bridge Electron 包装层与服务端联动补齐
              pickFiles: async () => [
                {
                  name: "desktop-vision-sample.png",
                  path: "C:\\tmp\\desktop-vision-sample.png",
                  contentBase64: pngB64
                }
              ],
              getDaemonUrl: async () => daemonUrl,
              openExternalUrl: async () => {},
              sendNotification: async () => {},
              setPreventSleep: async () => {},
              loadAuthSession: async () => {
                try {
                  const raw = window.localStorage.getItem(storageKey);
                  return raw ? JSON.parse(raw) : null;
                } catch {
                  return null;
                }
              },
              saveAuthSession: async (session) => {
                if (!session) window.localStorage.removeItem(storageKey);
                else window.localStorage.setItem(storageKey, JSON.stringify(session));
              }
            };
          },
          { daemonUrl: serverUrl, pngB64: tinyPngB64 }
        );

        const dPage = await desktop18Ctx.newPage();
        attachListeners(dPage, "desktop-18-mime");
        await dPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup] = await Promise.all([
          desktop18Ctx.waitForEvent("page", { timeout: 15_000 }),
          dPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup.locator('button[type="submit"]').click();

        await dPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });
        await dPage.getByRole("button", { name: "新建对话" }).click();
        await dPage.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });

        const modeTrigger = dPage.locator('[data-testid="permission-mode-trigger"]');
        if (await modeTrigger.isVisible().catch(() => false)) {
          const modeText = (await modeTrigger.textContent()) || "";
          if (!modeText.includes("自动")) {
            await modeTrigger.click();
            await dPage.getByRole("menuitem", { name: /自动/ }).click();
          }
        }

        const beforeSessions = await rpcLocal18("session.list", {}, "18-list-before");
        const beforeIds = new Set(beforeSessions.map((s) => s.id));

        await dPage.locator('button[aria-label="添加上下文"]').click();
        const uploadPromise = dPage.waitForResponse(
          (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
          { timeout: 15_000 }
        );
        await dPage.getByRole("menuitem", { name: /添加文件或图片/ }).click();
        const uploadRes = await uploadPromise;
        if (uploadRes.status() !== 200) {
          throw new Error(`18 Desktop pickFiles 上传失败: HTTP ${uploadRes.status()}`);
        }
        const uploadReqJson = uploadRes.request().postDataJSON();
        const uploadResJson = await uploadRes.json();
        if (uploadReqJson?.mimeType !== "image/png") {
          throw new Error(`18 Desktop bridge 未补齐请求 mimeType: ${JSON.stringify(uploadReqJson)}`);
        }
        if (uploadResJson?.kind !== "image" || uploadResJson?.mimeType !== "image/png") {
          throw new Error(`18 上传返回 AttachmentRef 异常: ${JSON.stringify(uploadResJson)}`);
        }

        const attachBar = dPage.locator('[data-testid="composer-attachments-bar"]');
        await attachBar.getByText("desktop-vision-sample.png", { exact: true }).waitFor({
          state: "visible",
          timeout: 8_000
        });

        await sendPrompt(dPage, "请查看 Desktop 选择器附带的图片");
        await dPage
          .locator('[data-testid="main-conversation-column"]')
          .getByText("desktop-vision-sample.png")
          .first()
          .waitFor({ state: "visible", timeout: 12_000 });

        let completedOk = false;
        let lastEventTypes = [];
        for (let deadline = Date.now() + 20_000; Date.now() < deadline; ) {
          if (!createdSessionId) {
            const afterSessions = await rpcLocal18("session.list", {}, "18-list-after");
            const created = afterSessions.find((s) => !beforeIds.has(s.id));
            createdSessionId = created?.id ?? null;
          }
          if (createdSessionId) {
            const det = await rpcLocal18("session.get", { sessionId: createdSessionId }, "18-poll-sess");
            const evTypes = (det.events || []).map((e) => e.event?.type);
            lastEventTypes = evTypes;
            if (det?.session?.status === "error" || evTypes.includes("error")) {
              throw new Error(`18 会话执行报错: ${JSON.stringify(evTypes)}`);
            }
            if (det?.session?.status === "idle" && evTypes.includes("message.completed")) {
              completedOk = true;
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        if (!createdSessionId) {
          throw new Error("18 未创建新会话");
        }
        if (!completedOk) {
          throw new Error(`18 会话未在超时前完成回复: ${JSON.stringify(lastEventTypes)}`);
        }
        await dPage
          .locator('[data-message-role="assistant"]')
          .first()
          .waitFor({ state: "visible", timeout: 10_000 });
        if ((await dPage.locator('[data-testid="session-error-card"]').count()) !== 0) {
          throw new Error("18 发送图片附件后不应出现错误提示卡片");
        }

        const telemetry = await collectDomTelemetry(dPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`18 Desktop 界面遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const screenshot = await snap(dPage, "18-desktop-picker-image-mime.png");
        return {
          screenshot,
          telemetry,
          uploadReqMimeType: uploadReqJson.mimeType,
          uploadResKind: uploadResJson.kind,
          uploadResMimeType: uploadResJson.mimeType
        };
      } finally {
        if (desktop18Ctx) await desktop18Ctx.close().catch(() => {});
        if (createdSessionId) {
          await rpcLocal18("session.delete", { sessionId: createdSessionId }, "18-del-sess").catch(() => {});
        }
        if (settingsPatched && origSettings) {
          await rpcLocal18(
            "settings.update",
            {
              activeModelId: origSettings.activeModelId ?? "",
              providers: origSettings.providers ?? [],
              models: origSettings.models ?? []
            },
            "18-restore-settings"
          ).catch(() => {});
        }
      }
    });

    // 19. Issue #180：MCP 运行时连接失败对用户可见，设置同步失败态且脱敏，正常连接无常驻提示
    await runScenario(scenarios, "19-mcp-runtime-failure-visibility", async () => {
      const rpcLocal19 = async (method, params, tag) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`19 ${method} failed: ${json.error.message}`);
        return json.result;
      };

      // 分配一个立即关闭的本地端口，确保连接必然快速失败且不依赖外部网络
      const closedPort = await new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => {
          const addr = srv.address();
          const port = typeof addr === "object" && addr ? addr.port : 0;
          srv.close(() => resolve(port));
        });
      });

      const origSettings = await rpcLocal19("settings.get", {}, "19-get-settings");
      let settingsPatched = false;
      let desktop19Ctx = null;
      const createdSessionIds = [];

      try {
        const failingServerId = "mcp-e2e-broken-180";
        await rpcLocal19(
          "settings.update",
          {
            activeModelId: "prov-mock-180::echo-agent",
            providers: [{ id: "prov-mock-180", name: "Mock", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock-180::echo-agent",
                providerId: "prov-mock-180",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock Agent",
                enabled: true,
                supportsVision: false,
                supportsReasoning: false,
                supportedReasoningEfforts: [],
                reasoningEffort: "low",
                contextWindowTokens: 128000,
                maxOutputTokens: 4096,
                temperature: 0.2,
                fallbackModels: []
              }
            ],
            mcpServers: [
              {
                id: failingServerId,
                name: "故障测试连接器",
                transport: "streamable_http",
                url: `http://127.0.0.1:${closedPort}/mcp?token=e2e-secret-query-180`,
                headers: {
                  Authorization: "Bearer e2e-secret-hdr-180"
                },
                enabled: true,
                toolCount: 2
              }
            ]
          },
          "19-setup-broken-mcp"
        );
        settingsPatched = true;

        desktop19Ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktop19Ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktop19Ctx.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-180";
          window.electronAPI = {
            platform: "win32",
            minimizeWindow: async () => {},
            toggleMaximizeWindow: async () => {},
            closeWindow: async () => {},
            pickFolder: async () => null,
            pickFiles: async () => [],
            getDaemonUrl: async () => daemonUrl,
            openExternalUrl: async () => {},
            sendNotification: async () => {},
            setPreventSleep: async () => {},
            loadAuthSession: async () => {
              try {
                const raw = window.localStorage.getItem(storageKey);
                return raw ? JSON.parse(raw) : null;
              } catch {
                return null;
              }
            },
            saveAuthSession: async (session) => {
              if (!session) window.localStorage.removeItem(storageKey);
              else window.localStorage.setItem(storageKey, JSON.stringify(session));
            }
          };
        }, serverUrl);

        const dPage = await desktop19Ctx.newPage();
        attachListeners(dPage, "desktop-19-mcp");
        await dPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup] = await Promise.all([
          desktop19Ctx.waitForEvent("page", { timeout: 15_000 }),
          dPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup.locator('button[type="submit"]').click();

        await dPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });
        await dPage.getByRole("button", { name: "新建对话" }).click();
        await dPage.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });

        // 空会话初始化界面不得有 MCP 提示卡片
        if ((await dPage.locator('[data-testid="mcp-runtime-warning-card"]').count()) !== 0) {
          throw new Error("19 空会话初始界面不应展示 mcp-runtime-warning-card");
        }

        const beforeIds1 = new Set((await rpcLocal19("session.list", {}, "19-list-1")).map((s) => s.id));
        await sendPrompt(dPage, "测试故障 MCP 连接器可见性");

        const warnCard = dPage.locator('[data-testid="mcp-runtime-warning-card"]');
        await warnCard.waitFor({ state: "visible", timeout: 15_000 });
        const warnText = (await warnCard.textContent()) || "";
        if (!warnText.includes("故障测试连接器") || !warnText.includes("不可用")) {
          throw new Error(`19 MCP 失败提醒文案异常: ${warnText}`);
        }
        if (warnText.includes("e2e-secret-query-180") || warnText.includes("e2e-secret-hdr-180")) {
          throw new Error(`19 MCP 失败提醒泄露明文密钥: ${warnText}`);
        }

        // 记录会话 ID 并等待回合结束
        let sess1Id = null;
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          if (!sess1Id) {
            const listNow = await rpcLocal19("session.list", {}, "19-list-1-after");
            sess1Id = listNow.find((s) => !beforeIds1.has(s.id))?.id ?? null;
            if (sess1Id) createdSessionIds.push(sess1Id);
          }
          if (sess1Id) {
            const det = await rpcLocal19("session.get", { sessionId: sess1Id }, "19-poll-1");
            if (det?.session?.status === "idle") break;
          }
          await new Promise((r) => setTimeout(r, 150));
        }

        const warningCardShot = await snap(dPage, "19a-mcp-runtime-warning-card.png");

        // 点击「打开设置」核对连接器状态与脱敏错误信息一致
        await warnCard.getByRole("button", { name: "打开设置" }).click();
        const dialog = dPage.locator('div[role="dialog"][aria-label="设置"]');
        await dialog.waitFor({ state: "visible", timeout: 8_000 });
        const errBadge = dialog.locator(`[data-testid="mcp-status-error-${failingServerId}"]`);
        await errBadge.waitFor({ state: "visible", timeout: 8_000 });
        const errLine = dialog.locator(`[data-testid="mcp-last-error-${failingServerId}"]`);
        await errLine.waitFor({ state: "visible", timeout: 8_000 });
        const errLineText = (await errLine.textContent()) || "";
        if (errLineText.includes("e2e-secret-query-180") || errLineText.includes("e2e-secret-hdr-180")) {
          throw new Error(`19 设置页连接器错误泄露明文密钥: ${errLineText}`);
        }
        const settingsFailureShot = await snap(dPage, "19b-mcp-settings-failure-state.png");
        await closeAnyModal(dPage);

        // 移除故障连接器，新建正常会话后不得展示任何 MCP 警告或常驻健康提示
        await rpcLocal19("settings.update", { mcpServers: [] }, "19-clear-mcp");
        await dPage.getByRole("button", { name: "新建对话" }).click();
        await dPage.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        const beforeIds2 = new Set((await rpcLocal19("session.list", {}, "19-list-2")).map((s) => s.id));
        await sendPrompt(dPage, "移除故障连接器后的正常对话");
        let sess2Id = null;
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          if (!sess2Id) {
            const listNow = await rpcLocal19("session.list", {}, "19-list-2-after");
            sess2Id = listNow.find((s) => !beforeIds2.has(s.id))?.id ?? null;
            if (sess2Id) createdSessionIds.push(sess2Id);
          }
          if (sess2Id) {
            const det = await rpcLocal19("session.get", { sessionId: sess2Id }, "19-poll-2");
            if (det?.session?.status === "idle") break;
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        await dPage
          .locator('[data-message-role="assistant"]')
          .first()
          .waitFor({ state: "visible", timeout: 10_000 });
        if ((await dPage.locator('[data-testid="mcp-runtime-warning-card"]').count()) !== 0) {
          throw new Error("19 正常会话不应显示 mcp-runtime-warning-card");
        }

        const telemetry = await collectDomTelemetry(dPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`19 MCP 提示场景遥测异常: ${JSON.stringify(telemetry)}`);
        }

        return {
          screenshot: warningCardShot,
          settingsFailureShot,
          telemetry,
          warnText
        };
      } finally {
        if (desktop19Ctx) await desktop19Ctx.close().catch(() => {});
        for (const sid of createdSessionIds) {
          await rpcLocal19("session.delete", { sessionId: sid }, "19-del-sess").catch(() => {});
        }
        if (settingsPatched && origSettings) {
          await rpcLocal19(
            "settings.update",
            {
              activeModelId: origSettings.activeModelId ?? "",
              providers: origSettings.providers ?? [],
              models: origSettings.models ?? [],
              mcpServers: origSettings.mcpServers ?? []
            },
            "19-restore-settings"
          ).catch(() => {});
        }
      }
    });

    // 19-human-takeover-cross-device-resolve. Issue #174：一次性 VNC 票据失效/重签安全闭环、仅关面板/刷新不结束与 Web/Desktop 跨设备 takeover.resolved 同步
    await runScenario(scenarios, "19-human-takeover-cross-device-resolve", async () => {
      const WsClient = loadWs(repoRoot);
      const rpcCloud19 = async (method, params, tag, extraHeaders = {}) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`,
            ...extraHeaders
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const text = await res.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        if (!json || json.error) {
          throw new Error(`19-takeover RPC ${method} 失败 (HTTP ${res.status}): ${text}`);
        }
        return { result: json.result, rawText: text };
      };

      const expandSidebarIfNeeded = async (targetPage) => {
        await targetPage
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        const sidebar = targetPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          await targetPage.locator('button[aria-label="展开左侧导航栏"]').click();
          await sidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        return sidebar;
      };

      const ssoLoginWebPage = async (ctx, targetPage) => {
        await targetPage.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await targetPage
          .locator('[data-testid="control-center-login-view"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        const [popup] = await Promise.all([
          ctx.waitForEvent("page", { timeout: 15_000 }),
          targetPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup
          .locator('[data-testid="admin-login-sso-banner"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        await popup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup.locator('button[type="submit"]').click();
        await expandSidebarIfNeeded(targetPage);
      };

      const issueWsTicket19 = async (purpose, sessionId) => {
        const res = await fetch(`${controlPlaneUrl}/api/auth/ws-ticket`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ purpose, sessionId })
        });
        const body = await res.json();
        if (res.status !== 200 || !body.ticket) {
          throw new Error(`19-takeover 签发 ${purpose} 票据失败: HTTP ${res.status} ${JSON.stringify(body)}`);
        }
        return body.ticket;
      };

      const expectWsVncReject = (wsUrl) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`19-takeover VNC 拒绝超时: ${wsUrl}`)), 5_000);
          const ws = new WsClient(wsUrl);
          ws.once("error", () => {});
          ws.once("unexpected-response", (_req, res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => {
              clearTimeout(timer);
              const text = Buffer.concat(chunks).toString("utf8");
              let parsed = null;
              try {
                parsed = JSON.parse(text);
              } catch {
                parsed = null;
              }
              ws.terminate();
              resolve({ statusCode: res.statusCode ?? 0, text, json: parsed });
            });
          });
          ws.once("open", () => {
            clearTimeout(timer);
            ws.close();
            reject(new Error(`19-takeover 预期 VNC 握手被拒却建连成功: ${wsUrl}`));
          });
        });

      const expectWsVncUpgradeAndClose = (wsUrl) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`19-takeover VNC 握手超时: ${wsUrl}`)), 5_000);
          const ws = new WsClient(wsUrl);
          ws.once("open", () => {
            clearTimeout(timer);
            ws.close();
            resolve(true);
          });
          ws.once("unexpected-response", (_req, res) => {
            clearTimeout(timer);
            res.resume();
            const status = res.statusCode ?? 0;
            ws.terminate();
            reject(new Error(`19-takeover 合法 VNC 票据建连被拒: HTTP ${status}`));
          });
          ws.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });

      const assertTakeoverFooterCopy = async (targetPage, label) => {
        const footer = targetPage.locator('[data-testid="takeover-action-footer"]');
        await footer.waitFor({ state: "visible", timeout: 10_000 });
        const completeText = (await footer.locator('[data-testid="takeover-complete-btn"]').textContent())?.trim() ?? "";
        const cancelText = (await footer.locator('[data-testid="takeover-cancel-btn"]').textContent())?.trim() ?? "";
        if (!completeText.includes("我已完成，交还 Agent")) {
          throw new Error(`${label} 交还按钮文案不符合 #166: ${completeText}`);
        }
        if (!cancelText.includes("取消接管")) {
          throw new Error(`${label} 取消按钮文案不符合 #166: ${cancelText}`);
        }
        if (
          (await footer.getByRole("button", { name: "继续", exact: true }).count()) !== 0 ||
          (await footer.getByRole("button", { name: "中止", exact: true }).count()) !== 0
        ) {
          throw new Error(`${label} 不应出现「继续 / 中止」旧文案按钮`);
        }
      };

      const pollSessionUntilIdle = async (sessionId, tag) => {
        const deadline = Date.now() + 15_000;
        let lastDetail = null;
        while (Date.now() < deadline) {
          const { result } = await rpcCloud19("session.get", { sessionId }, tag);
          lastDetail = result;
          if (result?.session?.status === "idle") return result;
          await new Promise((r) => setTimeout(r, 120));
        }
        throw new Error(`19-takeover 会话 ${sessionId} 未恢复为 idle: ${lastDetail?.session?.status}`);
      };

      const assertResolvedSequence = (events, afterSeq, expectedResolution, label) => {
        const tail = (events || []).filter((e) => e.seq > afterSeq);
        const resolvedEv = tail.find(
          (e) => e.event?.type === "takeover.resolved" && e.event?.resolution === expectedResolution
        );
        if (!resolvedEv) {
          throw new Error(`${label} 缺少 takeover.resolved(${expectedResolution}): ${JSON.stringify(tail.map((e) => e.event?.type))}`);
        }
        const runningEv = tail.find(
          (e) => e.seq > resolvedEv.seq && e.event?.type === "session.status" && e.event?.status === "running"
        );
        const idleEv = tail.find(
          (e) => e.seq > resolvedEv.seq && e.event?.type === "session.status" && e.event?.status === "idle"
        );
        if (!runningEv || !idleEv || runningEv.seq >= idleEv.seq) {
          throw new Error(
            `${label} 交还/取消后状态序列异常（需 takeover.resolved -> running -> idle）: ${JSON.stringify(tail.map((e) => ({ seq: e.seq, type: e.event?.type, status: e.event?.status })))}`
          );
        }
        if (expectedResolution === "aborted") {
          const toolEv = tail.find(
            (e) =>
              e.seq > resolvedEv.seq &&
              e.event?.type === "tool.completed" &&
              e.event?.toolName === "browser_request_takeover"
          );
          if (!toolEv || !String(toolEv.event?.result ?? "").includes("takeover_aborted")) {
            throw new Error(`${label} aborted 后缺少 takeover_aborted 工具完成记录`);
          }
        }
        return idleEv.seq;
      };

      let ctxA = null;
      let ctxB = null;
      let ctxDesktop = null;
      const createdSessionIds = [];
      const resumeRequestsA = [];
      const resumeRequestsB = [];
      const resumeRequestsDesktop = [];

      try {
        // A. 中控 /vnc/:sessionId 一次性票据安全闭环（Node 侧 WebSocket，不触发浏览器控制台报错）
        const legacyCreateWsRes = await fetch(`${controlPlaneUrl}/api/me/workspaces`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ name: "E2E VNC Isolation WS2 174" })
        });
        await legacyCreateWsRes.body?.cancel().catch(() => {});
        if (legacyCreateWsRes.status !== 410) {
          throw new Error(`19-takeover POST /api/me/workspaces 应返回 410，实际 HTTP ${legacyCreateWsRes.status}`);
        }
        const { result: primaryVncSess } = await rpcCloud19(
          "session.create",
          { title: "19 Primary VNC Space" },
          "19-create-vnc-s1"
        );
        const { result: secondaryVncSess } = await rpcCloud19(
          "session.create",
          { title: "19 Secondary VNC Space" },
          "19-create-vnc-s2"
        );
        const primaryVncSessId = primaryVncSess.id;
        const secondaryVncSessId = secondaryVncSess.id;
        createdSessionIds.push(primaryVncSessId, secondaryVncSessId);

        const baseWsControlUrl = controlPlaneUrl.replace(/^http/, "ws");
        const missingRes = await expectWsVncReject(`${baseWsControlUrl}/vnc/${encodeURIComponent(primaryVncSessId)}`);
        if (missingRes.statusCode !== 401 || missingRes.json?.code !== "MISSING_WS_TICKET") {
          throw new Error(`19-takeover 缺票应返回 401 MISSING_WS_TICKET: ${JSON.stringify(missingRes)}`);
        }

        const wsPurposeTicket = await issueWsTicket19("ws", primaryVncSessId);
        const wrongPurposeRes = await expectWsVncReject(
          `${baseWsControlUrl}/vnc/${encodeURIComponent(primaryVncSessId)}?ticket=${encodeURIComponent(wsPurposeTicket)}`
        );
        if (wrongPurposeRes.statusCode !== 403 || wrongPurposeRes.json?.code !== "TICKET_PURPOSE_MISMATCH") {
          throw new Error(`19-takeover 错 purpose 票据应返回 403 TICKET_PURPOSE_MISMATCH: ${JSON.stringify(wrongPurposeRes)}`);
        }

        const ws1Ticket = await issueWsTicket19("vnc", primaryVncSessId);
        const wrongSessRes = await expectWsVncReject(
          `${baseWsControlUrl}/vnc/${encodeURIComponent(secondaryVncSessId)}?ticket=${encodeURIComponent(ws1Ticket)}`
        );
        if (wrongSessRes.statusCode !== 403 || wrongSessRes.json?.code !== "TICKET_SESSION_MISMATCH") {
          throw new Error(`19-takeover 跨会话空间票据应返回 403 TICKET_SESSION_MISMATCH: ${JSON.stringify(wrongSessRes)}`);
        }

        const vncTicket1 = await issueWsTicket19("vnc", primaryVncSessId);
        await expectWsVncUpgradeAndClose(
          `${baseWsControlUrl}/vnc/${encodeURIComponent(primaryVncSessId)}?ticket=${encodeURIComponent(vncTicket1)}`
        );

        const replayRes = await expectWsVncReject(
          `${baseWsControlUrl}/vnc/${encodeURIComponent(primaryVncSessId)}?ticket=${encodeURIComponent(vncTicket1)}`
        );
        if (replayRes.statusCode !== 401 || replayRes.json?.code !== "INVALID_WS_TICKET") {
          throw new Error(`19-takeover 已消费 VNC 票据重放应被 401 拦截: ${JSON.stringify(replayRes)}`);
        }

        const vncTicket2 = await issueWsTicket19("vnc", primaryVncSessId);
        await expectWsVncUpgradeAndClose(
          `${baseWsControlUrl}/vnc/${encodeURIComponent(primaryVncSessId)}?ticket=${encodeURIComponent(vncTicket2)}`
        );

        // B. 启动两个独立 Web 上下文（设备 A 与设备 B）
        ctxA = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        ctxB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await ctxA.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
        await ctxB.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});

        const pageA = await ctxA.newPage();
        const pageB = await ctxB.newPage();
        attachListeners(pageA, "web-19-takeover-a");
        attachListeners(pageB, "web-19-takeover-b");

        const trackResumeRpc = (targetPage, bucket) => {
          targetPage.on("request", (req) => {
            if (req.url().endsWith("/rpc") && req.postData()?.includes("session.resumeTakeover")) {
              try {
                bucket.push(JSON.parse(req.postData() || "{}").params ?? null);
              } catch {
                // ignore
              }
            }
          });
        };
        trackResumeRpc(pageA, resumeRequestsA);
        trackResumeRpc(pageB, resumeRequestsB);

        await Promise.all([ssoLoginWebPage(ctxA, pageA), ssoLoginWebPage(ctxB, pageB)]);

        // 设备 A 发起会话并触发验证码接管
        const beforeIds = new Set((await rpcCloud19("session.list", {}, "19-before-list")).result.map((s) => s.id));
        await pageA
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await pageA.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await sendPrompt(pageA, "[takeover] 跨设备票据与同步门禁 #174");
        await pageA
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });

        const afterList = (await rpcCloud19("session.list", {}, "19-after-list")).result;
        const takeoverSess = afterList.find((s) => !beforeIds.has(s.id));
        if (!takeoverSess) {
          throw new Error("19-takeover 未找到设备 A 创建的接管会话");
        }
        createdSessionIds.push(takeoverSess.id);

        const initialDetail = await rpcCloud19("session.get", { sessionId: takeoverSess.id }, "19-init-detail");
        if (
          initialDetail.rawText.includes("127.0.0.1:6080") ||
          initialDetail.rawText.includes("localhost:6080") ||
          initialDetail.rawText.includes("websockify")
        ) {
          throw new Error(`19-takeover session.get 泄露内网 VNC 地址: ${initialDetail.rawText.slice(0, 400)}`);
        }

        // 设备 B 接手打开该会话并校验 #166 文案
        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const rowB = pageB.getByTestId(`sidebar-running-item-${takeoverSess.id}`);
        await rowB.waitFor({ state: "visible", timeout: 10_000 });
        await rowB.click();
        await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 10_000 });
        await assertTakeoverFooterCopy(pageB, "19-takeover Web 设备 B");

        // AC3：仅关闭面板不得发送 session.resumeTakeover，后端维持 awaiting_takeover，设备 A 保持接管态
        await pageB.locator('[data-testid="takeover-close-pane-btn"]').click();
        await pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 5_000 });
        await pageB.waitForTimeout(350);
        if (resumeRequestsA.length !== 0 || resumeRequestsB.length !== 0) {
          throw new Error(`19-takeover 仅收起面板不应发起 resumeTakeover: A=${JSON.stringify(resumeRequestsA)} B=${JSON.stringify(resumeRequestsB)}`);
        }
        const afterCloseDetail = (await rpcCloud19("session.get", { sessionId: takeoverSess.id }, "19-after-close")).result;
        if (
          afterCloseDetail?.session?.status !== "awaiting_takeover" ||
          (afterCloseDetail?.events ?? []).some((e) => e.event?.type === "takeover.resolved")
        ) {
          throw new Error(`19-takeover 仅收起面板后会话状态异常: ${afterCloseDetail?.session?.status}`);
        }
        if (
          !(await pageA
            .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
            .isVisible())
        ) {
          throw new Error("19-takeover 设备 B 仅关闭面板时，设备 A 不得收起接管态");
        }

        // AC3：设备 B 刷新页面不得结束 awaiting_takeover，设备 A 保持接管态，且设备 B 仍可重开完成
        await pageB.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
        await expandSidebarIfNeeded(pageB);
        await pageB.waitForTimeout(400);
        if (resumeRequestsA.length !== 0 || resumeRequestsB.length !== 0) {
          throw new Error(`19-takeover 刷新页面不应发起 resumeTakeover: B=${JSON.stringify(resumeRequestsB)}`);
        }
        const afterReloadDetail = (await rpcCloud19("session.get", { sessionId: takeoverSess.id }, "19-after-reload")).result;
        if (
          afterReloadDetail?.session?.status !== "awaiting_takeover" ||
          (afterReloadDetail?.events ?? []).some((e) => e.event?.type === "takeover.resolved")
        ) {
          throw new Error(`19-takeover 刷新页面后会话状态异常: ${afterReloadDetail?.session?.status}`);
        }
        if (
          !(await pageA
            .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
            .isVisible())
        ) {
          throw new Error("19-takeover 设备 B 刷新页面时，设备 A 不得收起接管态");
        }

        const paneVisibleAfterReload = await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .isVisible()
          .catch(() => false);
        if (!paneVisibleAfterReload) {
          const reopenVisible = await pageB
            .locator('[data-testid="composer-reopen-takeover-btn"]')
            .isVisible()
            .catch(() => false);
          if (reopenVisible) {
            await pageB.locator('[data-testid="composer-reopen-takeover-btn"]').click();
          } else {
            await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
            const reloadRowB = pageB.getByTestId(`sidebar-running-item-${takeoverSess.id}`);
            await reloadRowB.waitFor({ state: "visible", timeout: 10_000 });
            await reloadRowB.click();
          }
          await pageB
            .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
            .waitFor({ state: "visible", timeout: 10_000 });
        }

        const telemetryB = await collectDomTelemetry(pageB);
        if (telemetryB.horizontalOverflowPx > 0 || telemetryB.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`19-takeover 设备 B 接管画面遥测异常: ${JSON.stringify(telemetryB)}`);
        }
        const deviceBShot = await snap(pageB, "19-human-takeover-cross-device-b.png");

        // AC2：设备 B 点击「我已完成，交还 Agent」-> resumed，两端同步收起并经历 takeover.resolved -> running -> idle
        await pageB.locator('[data-testid="takeover-complete-btn"]').click();
        await Promise.all([
          pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 }),
          pageA.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 })
        ]);
        await pageA
          .locator('[data-testid="composer-interrupt-guard"]')
          .waitFor({ state: "detached", timeout: 10_000 });

        const resumedDetail = await pollSessionUntilIdle(takeoverSess.id, "19-poll-resumed-idle");
        const turn1EndSeq = assertResolvedSequence(
          resumedDetail.events,
          0,
          "resumed",
          "19-takeover Web Turn 1"
        );
        if (resumeRequestsB.length !== 1 || resumeRequestsB[0]?.resolution !== "resumed") {
          throw new Error(`19-takeover 设备 B 交还请求参数异常: ${JSON.stringify(resumeRequestsB)}`);
        }

        const deviceASyncedTelemetry = await collectDomTelemetry(pageA);
        if (deviceASyncedTelemetry.horizontalOverflowPx > 0 || deviceASyncedTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`19-takeover 设备 A 同步后遥测异常: ${JSON.stringify(deviceASyncedTelemetry)}`);
        }
        const deviceASyncedShot = await snap(pageA, "19-human-takeover-cross-device-a-synced.png");

        // AC2：同一会话设备 B 再触发登录接管并点击「取消接管」(aborted)，设备 A 同步收起
        await pageB.waitForFunction(
          () => {
            const ta = document.querySelector("textarea");
            const stopBtn = document.querySelector('button[aria-label="停止生成"]');
            return Boolean(ta && !ta.disabled && !stopBtn && !ta.placeholder.includes("其他设备"));
          },
          undefined,
          { timeout: 10_000 }
        );
        await sendPrompt(pageB, "[takeover:login] 跨设备登录取消门禁 #174");
        await Promise.all([
          pageB
            .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
            .waitFor({ state: "visible", timeout: 15_000 }),
          pageA
            .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
            .waitFor({ state: "visible", timeout: 15_000 })
        ]);

        await pageB.locator('[data-testid="takeover-cancel-btn"]').click();
        await Promise.all([
          pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 }),
          pageA.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 })
        ]);
        const abortedDetail = await pollSessionUntilIdle(takeoverSess.id, "19-poll-aborted-idle");
        assertResolvedSequence(abortedDetail.events, turn1EndSeq, "aborted", "19-takeover Web Turn 2");
        if (resumeRequestsB.length !== 2 || resumeRequestsB[1]?.resolution !== "aborted") {
          throw new Error(`19-takeover 设备 B 取消接管参数异常: ${JSON.stringify(resumeRequestsB)}`);
        }

        // C. Desktop 云端会话入口接管闭环（注入 renderTakeoverViewport，验证仅关面板不结束 + resumed + aborted 与 pageA 同步）
        ctxDesktop = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await ctxDesktop.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await ctxDesktop.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-174";
          window.electronAPI = {
            platform: "win32",
            minimizeWindow: async () => {},
            toggleMaximizeWindow: async () => {},
            closeWindow: async () => {},
            pickFolder: async () => null,
            pickFiles: async () => [],
            getDaemonUrl: async () => daemonUrl,
            openExternalUrl: async () => {},
            sendNotification: async () => {},
            setPreventSleep: async () => {},
            loadAuthSession: async () => {
              try {
                const raw = window.localStorage.getItem(storageKey);
                return raw ? JSON.parse(raw) : null;
              } catch {
                return null;
              }
            },
            saveAuthSession: async (session) => {
              if (!session) window.localStorage.removeItem(storageKey);
              else window.localStorage.setItem(storageKey, JSON.stringify(session));
            }
          };
        }, serverUrl);

        const dPage = await ctxDesktop.newPage();
        attachListeners(dPage, "desktop-19-takeover");
        trackResumeRpc(dPage, resumeRequestsDesktop);

        await dPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage
          .locator('[data-testid="control-center-login-view"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        const [dPopup] = await Promise.all([
          ctxDesktop.waitForEvent("page", { timeout: 15_000 }),
          dPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await dPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await dPopup
          .locator('[data-testid="admin-login-sso-banner"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        await dPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await dPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await dPopup.locator('button[type="submit"]').click();
        await expandSidebarIfNeeded(dPage);
        await dPage
          .locator('[data-testid="desktop-session-source-switch"]')
          .waitFor({ state: "visible", timeout: 10_000 });

        // Web 设备 A 新建云端会话并触发 MFA 接管
        const beforeDesktopIds = new Set(
          (await rpcCloud19("session.list", {}, "19-before-desktop-list")).result.map((s) => s.id)
        );
        await pageA
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await pageA.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await sendPrompt(pageA, "[takeover:mfa] 桌面端云端接管同步门禁 #174");
        await pageA
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });

        const afterDesktopList = (await rpcCloud19("session.list", {}, "19-after-desktop-list")).result;
        const desktopTakeoverSess = afterDesktopList.find((s) => !beforeDesktopIds.has(s.id));
        if (!desktopTakeoverSess) {
          throw new Error("19-takeover 未找到 Desktop 云端验证会话");
        }
        createdSessionIds.push(desktopTakeoverSess.id);

        await dPage.evaluate(() => window.dispatchEvent(new Event("focus")));
        const cloudRowDesktop = dPage.getByTestId(`sidebar-running-cloud-${desktopTakeoverSess.id}`);
        await cloudRowDesktop.waitFor({ state: "visible", timeout: 10_000 });
        await cloudRowDesktop.click();
        await dPage
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        await assertTakeoverFooterCopy(dPage, "19-takeover Desktop 云端接管");

        // Desktop 仅收起面板不得结束接管
        await dPage.locator('[data-testid="takeover-close-pane-btn"]').click();
        await dPage.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 5_000 });
        await dPage.waitForTimeout(350);
        if (resumeRequestsDesktop.length !== 0) {
          throw new Error(`19-takeover Desktop 仅收起面板不应触发 resumeTakeover: ${JSON.stringify(resumeRequestsDesktop)}`);
        }
        const desktopAfterClose = (
          await rpcCloud19("session.get", { sessionId: desktopTakeoverSess.id }, "19-desktop-after-close")
        ).result;
        if (desktopAfterClose?.session?.status !== "awaiting_takeover") {
          throw new Error(`19-takeover Desktop 仅收起面板后会话状态异常: ${desktopAfterClose?.session?.status}`);
        }
        if (
          !(await pageA
            .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
            .isVisible())
        ) {
          throw new Error("19-takeover Desktop 仅关闭面板时，Web 设备 A 不得收起接管态");
        }

        await dPage.locator('[data-testid="composer-reopen-takeover-btn"]').click();
        await dPage
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 5_000 });

        const desktopTelemetry = await collectDomTelemetry(dPage);
        if (desktopTelemetry.horizontalOverflowPx > 0 || desktopTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`19-takeover Desktop 接管画面遥测异常: ${JSON.stringify(desktopTelemetry)}`);
        }
        const desktopTakeoverShot = await snap(dPage, "19-human-takeover-desktop-cloud.png");

        // Desktop 点击「我已完成，交还 Agent」-> resumed，Desktop 与 Web 设备 A 同步收起
        await dPage.locator('[data-testid="takeover-complete-btn"]').click();
        await Promise.all([
          dPage.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 }),
          pageA.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 })
        ]);
        const desktopResumedDetail = await pollSessionUntilIdle(
          desktopTakeoverSess.id,
          "19-desktop-poll-resumed"
        );
        const desktopTurn1EndSeq = assertResolvedSequence(
          desktopResumedDetail.events,
          0,
          "resumed",
          "19-takeover Desktop Turn 1"
        );

        // Desktop 再次触发登录墙并点击「取消接管」(aborted)，验证 Desktop 与 Web 设备 A 同步收起
        await dPage.waitForFunction(
          () => {
            const ta = document.querySelector("textarea");
            const stopBtn = document.querySelector('button[aria-label="停止生成"]');
            return Boolean(ta && !ta.disabled && !stopBtn && !ta.placeholder.includes("其他设备"));
          },
          undefined,
          { timeout: 10_000 }
        );
        await sendPrompt(dPage, "[takeover:login] 桌面端云端取消同步门禁 #174");
        await Promise.all([
          dPage
            .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
            .waitFor({ state: "visible", timeout: 15_000 }),
          pageA
            .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
            .waitFor({ state: "visible", timeout: 15_000 })
        ]);
        await dPage.locator('[data-testid="takeover-cancel-btn"]').click();
        await Promise.all([
          dPage.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 }),
          pageA.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 })
        ]);
        const desktopAbortedDetail = await pollSessionUntilIdle(
          desktopTakeoverSess.id,
          "19-desktop-poll-aborted"
        );
        assertResolvedSequence(
          desktopAbortedDetail.events,
          desktopTurn1EndSeq,
          "aborted",
          "19-takeover Desktop Turn 2"
        );

        return {
          screenshot: deviceBShot,
          deviceASyncedShot,
          desktopTakeoverShot,
          telemetry: deviceASyncedTelemetry,
          telemetryB,
          desktopTelemetry,
          takeoverSessionId: takeoverSess.id,
          desktopSessionId: desktopTakeoverSess.id
        };
      } finally {
        if (ctxDesktop) await ctxDesktop.close().catch(() => {});
        if (ctxB) await ctxB.close().catch(() => {});
        if (ctxA) await ctxA.close().catch(() => {});
        for (const sid of createdSessionIds) {
          await rpcCloud19("session.delete", { sessionId: sid }, `19-del-${sid}`).catch(() => {});
        }
      }
    });

    // 20. Issue #175：Web（中控代理）与 Desktop（本地 + Git Worktree）附件原始字节落盘与 sessionId 路由
    await runScenario(scenarios, "20-raw-binary-upload-session-worktree", async () => {
      const pngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64"
      );
      const pdfBytes = Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj<<>>endobj\n%%EOF", "latin1");
      const mdText = "# Worktree Raw Upload 175\n\n原始 Markdown 内容验证\n";
      const mdBytes = Buffer.from(mdText, "utf8");

      const rpcCloud20 = async (method, params, tag) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`20 Cloud RPC ${method} 失败: ${json.error.message}`);
        return json.result;
      };

      const rpcLocal20 = async (method, params, tag) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`20 Local RPC ${method} 失败: ${json.error.message}`);
        return json.result;
      };

      const runGit20 = (cwd, gitArgs) =>
        execFileSync("git", gitArgs, { cwd, encoding: "utf8", windowsHide: true }).trim();

      const origLocalSettings = await rpcLocal20("settings.get", {}, "20-get-local-settings");
      const origLocalEnv = await rpcLocal20("workspace.env", {}, "20-get-local-env");
      const origLocalRoot = origLocalEnv?.activeRoot;
      const tempGitRepo20 = fs.mkdtempSync(path.join(os.tmpdir(), "th-e2e-upload-175-"));

      let webCtx20 = null;
      let desktopCtx20 = null;
      let webSessionId = null;
      let wtSession = null;
      let settingsPatched = false;

      try {
        // A. Web（经中控 /upload 代理）：已建会话经 Composer 上传 PNG / PDF / .md，校验携带 sessionId 且原始字节落盘
        webCtx20 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await webCtx20.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
        const wPage = await webCtx20.newPage();
        attachListeners(wPage, "web-20-upload");

        await wPage.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await wPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [webPopup] = await Promise.all([
          webCtx20.waitForEvent("page", { timeout: 15_000 }),
          wPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await webPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await webPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await webPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await webPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await webPopup.locator('button[type="submit"]').click();
        await wPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        const createdWebSess = await rpcCloud20(
          "session.create",
          { title: "Web Raw Upload 175" },
          "20-web-create-sess"
        );
        webSessionId = createdWebSess.id;
        await wPage.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
        const webSidebar = wPage.locator('aside[aria-label="左侧导航栏"]');
        await webSidebar.waitFor({ state: "visible", timeout: 15_000 });
        await webSidebar.locator(`[data-session-id="${webSessionId}"] button`).first().click();

        const webFileInput = wPage.locator('input[aria-label="上传文件或图片"]');
        const webAttachBar = wPage.locator('[data-testid="composer-attachments-bar"]');
        const uploadViaWebComposer = async (name, mimeType, buffer) => {
          const resPromise = wPage.waitForResponse(
            (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
            { timeout: 15_000 }
          );
          await webFileInput.setInputFiles({ name, mimeType, buffer });
          const res = await resPromise;
          if (res.status() !== 200) {
            throw new Error(`20 Web /upload ${name} 失败: HTTP ${res.status()}`);
          }
          const reqJson = res.request().postDataJSON();
          if (reqJson?.sessionId !== webSessionId) {
            throw new Error(`20 Web /upload ${name} 未透传 sessionId: ${JSON.stringify(reqJson)}`);
          }
          await webAttachBar.getByText(name, { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
          return await res.json();
        };

        const webPngAtt = await uploadViaWebComposer("web-raw.png", "image/png", pngBytes);
        const webPdfAtt = await uploadViaWebComposer("web-raw.pdf", "application/pdf", pdfBytes);
        const webMdAtt = await uploadViaWebComposer("web-raw.md", "text/markdown", mdBytes);

        const cloudEnv = await rpcCloud20("workspace.env", { sessionId: webSessionId }, "20-cloud-env");
        for (const [att, expected] of [
          [webPngAtt, pngBytes],
          [webPdfAtt, pdfBytes],
          [webMdAtt, mdBytes]
        ]) {
          const diskBuf = fs.readFileSync(path.join(cloudEnv.activeRoot, att.path.replace(/^\/+/, "")));
          if (!diskBuf.equals(expected) || diskBuf.toString("latin1").includes("[base64:")) {
            throw new Error(`20 Web 磁盘落盘非原始字节: ${att.path}`);
          }
        }
        const webReadMd = await rpcCloud20(
          "workspace.readFile",
          { sessionId: webSessionId, path: webMdAtt.path },
          "20-cloud-read-md"
        );
        if (webReadMd.content !== mdText) {
          throw new Error(`20 Web 读取 Markdown 附件内容不一致: ${webReadMd.content}`);
        }
        await rpcCloud20(
          "session.send",
          {
            sessionId: webSessionId,
            content: `[read:${webPdfAtt.path}] 云端读取 PDF 原文`,
            attachments: [webPdfAtt, webMdAtt]
          },
          "20-cloud-send-pdf"
        );
        let webPdfMatched = false;
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          const det = await rpcCloud20("session.get", { sessionId: webSessionId }, "20-cloud-poll");
          const toolResults = (det.events || [])
            .filter((e) => e.event?.type === "tool.completed" && e.event?.toolName === "read_file")
            .map((e) => String(e.event?.result ?? ""));
          if (det?.session?.status === "idle" && toolResults.some((r) => r.includes(`application/pdf，${pdfBytes.byteLength} 字节`))) {
            webPdfMatched = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }
        if (!webPdfMatched) {
          throw new Error("20 Web 云端会话内 read_file 未读取到原始 PDF 附件");
        }

        // B. Desktop（本地守护进程 + 真实 Git Worktree）：在 Worktree 会话上传 PNG / PDF / .md
        runGit20(tempGitRepo20, ["init"]);
        runGit20(tempGitRepo20, ["config", "user.name", "E2E Upload 175"]);
        runGit20(tempGitRepo20, ["config", "user.email", "e2e-upload175@example.com"]);
        fs.writeFileSync(path.join(tempGitRepo20, "README.md"), "# E2E Upload 175 Repo\n", "utf8");
        runGit20(tempGitRepo20, ["add", "README.md"]);
        runGit20(tempGitRepo20, ["commit", "-m", "chore: initial commit"]);
        runGit20(tempGitRepo20, ["branch", "-M", "main"]);

        await rpcLocal20(
          "settings.update",
          {
            permissionMode: "auto",
            activeModelId: "prov-mock-175::vision-agent",
            providers: [{ id: "prov-mock-175", name: "Mock", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock-175::vision-agent",
                providerId: "prov-mock-175",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock Vision 175",
                enabled: true,
                supportsVision: true,
                supportsReasoning: false,
                supportedReasoningEfforts: [],
                reasoningEffort: "low",
                contextWindowTokens: 128000,
                maxOutputTokens: 4096,
                temperature: 0.2,
                fallbackModels: []
              }
            ],
            worktreePreferences: { worktreeBranchPrefix: "feat175/", defaultUseWorktree: false }
          },
          "20-patch-local-settings"
        );
        settingsPatched = true;

        await rpcLocal20("workspace.mount", { rootPath: tempGitRepo20 }, "20-mount-git-repo");
        wtSession = await rpcLocal20(
          "session.create",
          { title: "Worktree Raw Upload 175", useWorktree: true, workspaceRoot: tempGitRepo20 },
          "20-create-wt-sess"
        );
        if (!wtSession?.worktree?.path) {
          throw new Error(`20 未能创建 Git Worktree 会话: ${JSON.stringify(wtSession)}`);
        }

        desktopCtx20 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktopCtx20.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktopCtx20.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-175";
          window.electronAPI = {
            platform: "win32",
            minimizeWindow: async () => {},
            toggleMaximizeWindow: async () => {},
            closeWindow: async () => {},
            pickFolder: async () => null,
            pickFiles: async () => [],
            getDaemonUrl: async () => daemonUrl,
            openExternalUrl: async () => {},
            sendNotification: async () => {},
            setPreventSleep: async () => {},
            loadAuthSession: async () => {
              try {
                const raw = window.localStorage.getItem(storageKey);
                return raw ? JSON.parse(raw) : null;
              } catch {
                return null;
              }
            },
            saveAuthSession: async (session) => {
              if (!session) window.localStorage.removeItem(storageKey);
              else window.localStorage.setItem(storageKey, JSON.stringify(session));
            }
          };
        }, serverUrl);

        const dPage = await desktopCtx20.newPage();
        attachListeners(dPage, "desktop-20-upload");
        await dPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [dPopup] = await Promise.all([
          desktopCtx20.waitForEvent("page", { timeout: 15_000 }),
          dPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await dPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await dPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await dPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await dPopup.locator('button[type="submit"]').click();
        await dPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        await dPage.locator('aside[aria-label="左侧导航栏"]').locator(`[data-session-id="${wtSession.id}"] button`).first().click();
        const rightInspector20 = dPage.locator('aside[aria-label="右侧检查器"]');
        if (!(await rightInspector20.isVisible().catch(() => false))) {
          await dPage.locator('button[title="展开右侧检查器"]').click();
        }
        await dPage.locator('[data-testid="environment-worktree-card"]').waitFor({ state: "visible", timeout: 10_000 });

        const dFileInput = dPage.locator('input[aria-label="上传文件或图片"]');
        const attachBar20 = dPage.locator('[data-testid="composer-attachments-bar"]');
        const uploadViaDesktopComposer = async (name, mimeType, buffer) => {
          const resPromise = dPage.waitForResponse(
            (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
            { timeout: 15_000 }
          );
          await dFileInput.setInputFiles({ name, mimeType, buffer });
          const res = await resPromise;
          if (res.status() !== 200) {
            throw new Error(`20 Desktop /upload ${name} 失败: HTTP ${res.status()}`);
          }
          const reqJson = res.request().postDataJSON();
          if (reqJson?.sessionId !== wtSession.id) {
            throw new Error(`20 Desktop /upload ${name} 未携带 Worktree sessionId: ${JSON.stringify(reqJson)}`);
          }
          await attachBar20.getByText(name, { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
          return await res.json();
        };

        const wtPngAtt = await uploadViaDesktopComposer("wt-raw.png", "image/png", pngBytes);
        const wtPdfAtt = await uploadViaDesktopComposer("wt-raw.pdf", "application/pdf", pdfBytes);
        const wtMdAtt = await uploadViaDesktopComposer("wt-raw.md", "text/markdown", mdBytes);

        // 校验仅落在 Worktree 下且为原始字节，默认仓库根下无副本
        for (const [att, expected] of [
          [wtPngAtt, pngBytes],
          [wtPdfAtt, pdfBytes],
          [wtMdAtt, mdBytes]
        ]) {
          const rel = att.path.replace(/^\/+/, "");
          const wtDisk = path.join(wtSession.worktree.path, rel);
          const mainDisk = path.join(tempGitRepo20, rel);
          if (!fs.existsSync(wtDisk) || fs.existsSync(mainDisk)) {
            throw new Error(`20 Worktree 落盘隔离失败: wtExists=${fs.existsSync(wtDisk)}, mainExists=${fs.existsSync(mainDisk)}`);
          }
          const actual = fs.readFileSync(wtDisk);
          if (!actual.equals(expected) || actual.toString("latin1").includes("[base64:")) {
            throw new Error(`20 Worktree 落盘字节不一致或仍含 [base64:] 包装: ${att.path}`);
          }
        }

        // 发送并触发会话内 read_file 读取 .md 与附件，校验完成且无错误卡片
        await sendPrompt(dPage, `[read:${wtMdAtt.path}] 请校验 Worktree 附件原始落盘`);
        await dPage.locator('[data-message-role="assistant"]').first().waitFor({ state: "visible", timeout: 15_000 });
        let mdReadMatched = false;
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          const det = await rpcLocal20("session.get", { sessionId: wtSession.id }, "20-poll-md");
          if (det?.session?.status === "idle" && (det.events || []).some((e) => e.event?.type === "message.completed")) {
            const readMdEv = det.events.find(
              (e) => e.event?.type === "tool.completed" && e.event?.toolName === "read_file"
            );
            if (!readMdEv || !String(readMdEv.event?.result ?? "").includes("原始 Markdown 内容验证")) {
              throw new Error(`20 会话内 read_file 未读取到 Worktree Markdown 原文: ${JSON.stringify(readMdEv)}`);
            }
            mdReadMatched = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }
        if (!mdReadMatched) {
          throw new Error("20 Desktop 会话等待 Markdown read_file 回合完成超时");
        }

        // 再通过 RPC 验证会话内 read_file 可直接读取原始 PDF 二进制
        await rpcLocal20(
          "session.send",
          { sessionId: wtSession.id, content: `[read:${wtPdfAtt.path}] 读取 PDF 原文` },
          "20-send-read-pdf"
        );
        let pdfReadMatched = false;
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          const det = await rpcLocal20("session.get", { sessionId: wtSession.id }, "20-poll-pdf");
          const toolResults = (det.events || [])
            .filter((e) => e.event?.type === "tool.completed" && e.event?.toolName === "read_file")
            .map((e) => String(e.event?.result ?? ""));
          if (det?.session?.status === "idle" && toolResults.some((r) => r.includes(`application/pdf，${pdfBytes.byteLength} 字节`))) {
            pdfReadMatched = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }
        if (!pdfReadMatched) {
          throw new Error("20 会话内 read_file 未返回 PDF 原始字节读取摘要");
        }

        // Node 侧探测错误提示中文返回（不污染页面 httpErrors）
        const badUploadRes = await fetch(`${serverUrl}/upload`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "missing.txt", contentBase64: "QQ==", sessionId: "sess_missing_e2e_175" })
        });
        const badUploadJson = await badUploadRes.json();
        if (badUploadRes.status !== 404 || !String(badUploadJson?.error ?? "").includes("未找到目标会话")) {
          throw new Error(`20 错误提示校验失败: status=${badUploadRes.status}, body=${JSON.stringify(badUploadJson)}`);
        }

        await dPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await dPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPage.locator('aside[aria-label="左侧导航栏"]').locator(`[data-session-id="${wtSession.id}"] button`).first().click();
        await dPage.locator('[data-testid="main-conversation-column"]').getByText("wt-raw.png").first().waitFor({
          state: "visible",
          timeout: 10_000
        });
        if ((await dPage.locator('[data-testid="session-error-card"]').count()) !== 0) {
          throw new Error("20 Worktree 上传与发送后不应出现错误卡片");
        }

        const telemetry = await collectDomTelemetry(dPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`20 Worktree 上传工作台遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const screenshot = await snap(dPage, "20-raw-binary-upload-session-worktree.png");

        return {
          screenshot,
          telemetry,
          webSessionId,
          wtSessionId: wtSession.id,
          wtBranch: wtSession.worktree.branch
        };
      } finally {
        if (desktopCtx20) await desktopCtx20.close().catch(() => {});
        if (webCtx20) await webCtx20.close().catch(() => {});
        if (webSessionId) {
          await rpcCloud20("session.delete", { sessionId: webSessionId }, "20-del-web-sess").catch(() => {});
        }
        if (wtSession?.id) {
          await rpcLocal20(
            "session.delete",
            {
              sessionId: wtSession.id,
              removeWorktree: true,
              forceRemoveWorktree: true,
              deleteWorktreeBranch: true
            },
            "20-del-wt-sess"
          ).catch(() => {});
        }
        if (settingsPatched && origLocalSettings) {
          await rpcLocal20(
            "settings.update",
            {
              permissionMode: origLocalSettings.permissionMode ?? "auto",
              activeModelId: origLocalSettings.activeModelId ?? "",
              providers: origLocalSettings.providers ?? [],
              models: origLocalSettings.models ?? [],
              worktreePreferences: origLocalSettings.worktreePreferences ?? {
                worktreeBranchPrefix: "th/",
                defaultUseWorktree: false
              }
            },
            "20-restore-settings"
          ).catch(() => {});
        }
        if (origLocalRoot) {
          await rpcLocal20("workspace.mount", { rootPath: origLocalRoot }, "20-restore-root").catch(() => {});
        }
        if (wtSession?.worktree?.path && fs.existsSync(wtSession.worktree.path)) {
          fs.rmSync(wtSession.worktree.path, { recursive: true, force: true });
        }
        if (fs.existsSync(tempGitRepo20)) {
          fs.rmSync(tempGitRepo20, { recursive: true, force: true });
        }
      }
    });

    // 21. Issue #178：工作台粘贴剪贴板图片与拖放文件/混合批次作为常规附件上传入口
    await runScenario(scenarios, "21-paste-drop-attachment-upload", async () => {
      const rpcCloud21 = async (method, params, tag) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`21 Cloud RPC ${method} 失败: ${json.error.message}`);
        return json.result;
      };

      let webCtx21 = null;
      let sessAId = null;
      let sessBId = null;
      let origCloudModelId = null;
      let switchedCloudModel = false;

      try {
        const cloudSettings = await rpcCloud21("settings.get", {}, "21-get-cloud-settings");
        origCloudModelId = cloudSettings?.activeModelId ?? null;
        const activeModelObj = (cloudSettings?.models ?? []).find(
          (m) => m.id === origCloudModelId && m.enabled !== false
        );
        if (!activeModelObj || !activeModelObj.supportsVision) {
          const visionMock = (cloudSettings?.models ?? []).find(
            (m) => m.enabled !== false && m.supportsVision && m.provider === "mock"
          );
          if (visionMock) {
            await rpcCloud21("settings.update", { activeModelId: visionMock.id }, "21-set-vision-model");
            switchedCloudModel = true;
          }
        }

        const createdA = await rpcCloud21("session.create", { title: "Paste Drop Session A" }, "21-create-a");
        const createdB = await rpcCloud21("session.create", { title: "Paste Drop Session B" }, "21-create-b");
        sessAId = createdA.id;
        sessBId = createdB.id;

        webCtx21 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await webCtx21.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
        const wPage = await webCtx21.newPage();
        attachListeners(wPage, "web-21-paste-drop");

        await wPage.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await wPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup21] = await Promise.all([
          webCtx21.waitForEvent("page", { timeout: 15_000 }),
          wPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup21.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup21.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup21.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup21.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup21.locator('button[type="submit"]').click();

        const sidebar21 = wPage.locator('aside[aria-label="左侧导航栏"]');
        await sidebar21.waitFor({ state: "visible", timeout: 20_000 });
        const selectSessionAndWait = async (sessionId, expectedTitle) => {
          const itemBtn = sidebar21.locator(`[data-session-id="${sessionId}"] button`).first();
          await itemBtn.waitFor({ state: "visible", timeout: 10_000 });
          await itemBtn.click();
          await wPage.waitForFunction(
            (title) =>
              document.querySelector('[data-testid="workbench-header-title"]')?.textContent?.trim() === title,
            expectedTitle,
            { timeout: 10_000 }
          );
        };
        await selectSessionAndWait(sessAId, "Paste Drop Session A");

        const column = wPage.locator('[data-testid="main-conversation-column"]');
        const composerInput = wPage.locator('[data-testid="composer-input"]');
        const attachBar = wPage.locator('[data-testid="composer-attachments-bar"]');
        const dropOverlay = wPage.locator('[data-testid="conversation-drop-overlay"]');
        const uploadErrAlert = wPage.locator('[data-testid="composer-upload-error"]');

        await composerInput.waitFor({ state: "visible", timeout: 8_000 });
        await composerInput.click();

        // 1) 纯文本粘贴不被误拦截
        const textPasteNotPrevented = await wPage.evaluate(() => {
          const el = document.querySelector('[data-testid="composer-input"]');
          if (!el) return false;
          const dt = new DataTransfer();
          dt.setData("text/plain", "clip-plain-check");
          const ev = new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData: dt
          });
          return el.dispatchEvent(ev);
        });
        if (!textPasteNotPrevented) {
          throw new Error("21 纯文本粘贴不应被附件处理逻辑 preventDefault");
        }

        // 2) 在 Composer 粘贴剪贴板图片（pasted-shot.png），校验 /upload 返回 200 且透传 sessionId
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        const [pasteUploadRes] = await Promise.all([
          wPage.waitForResponse(
            (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
            { timeout: 15_000 }
          ),
          wPage.evaluate((b64) => {
            const el = document.querySelector('[data-testid="composer-input"]');
            if (!el) throw new Error("未找到 composer-input");
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
            const file = new File([bytes], "pasted-shot.png", { type: "image/png" });
            const dt = new DataTransfer();
            dt.items.add(file);
            const ev = new ClipboardEvent("paste", {
              bubbles: true,
              cancelable: true,
              clipboardData: dt
            });
            el.dispatchEvent(ev);
          }, pngBase64)
        ]);
        if (pasteUploadRes.status() !== 200) {
          throw new Error(`21 粘贴图片上传失败: HTTP ${pasteUploadRes.status()}`);
        }
        const pasteReqBody = pasteUploadRes.request().postDataJSON();
        if (pasteReqBody?.sessionId !== sessAId) {
          throw new Error(`21 粘贴图片 /upload 未透传 sessionId: ${JSON.stringify(pasteReqBody)}`);
        }
        await attachBar.getByText("pasted-shot.png", { exact: true }).waitFor({ state: "visible", timeout: 8_000 });

        // 3) 拖放目标态视觉审计：浅色 1440px & 深色 1024px
        const dispatchDragOnColumn = async (type) => {
          await wPage.evaluate((evType) => {
            const target = document.querySelector('[data-testid="main-conversation-column"]');
            if (!target) throw new Error("未找到 main-conversation-column");
            const dt = new DataTransfer();
            dt.items.add(new File(["probe"], "drag-probe.txt", { type: "text/plain" }));
            const ev = new DragEvent(evType, {
              bubbles: true,
              cancelable: true,
              dataTransfer: dt
            });
            target.dispatchEvent(ev);
          }, type);
        };

        await dispatchDragOnColumn("dragenter");
        await dispatchDragOnColumn("dragover");
        await dropOverlay.waitFor({ state: "visible", timeout: 5_000 });
        const overlayText = (await dropOverlay.textContent()) || "";
        if (!overlayText.includes("释放以添加附件")) {
          throw new Error(`21 拖放目标态浮层文案异常: ${overlayText}`);
        }
        if ((await column.getAttribute("data-drag-active")) !== "true") {
          throw new Error("21 拖拽悬浮时 main-conversation-column 未进入 data-drag-active=true");
        }
        const lightDragTelemetry = await collectDomTelemetry(wPage);
        if (lightDragTelemetry.horizontalOverflowPx > 0 || lightDragTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 浅色拖拽态遥测异常: ${JSON.stringify(lightDragTelemetry)}`);
        }
        const screenshot = await snap(wPage, "21a-drag-drop-overlay-light.png");

        // 切深色主题 + 1024x768 紧凑视口验证拖放目标态
        await wPage.locator('button[title="切换到深色主题"]').click();
        await wPage.setViewportSize({ width: 1024, height: 768 });
        await wPage.waitForTimeout(250);
        await dispatchDragOnColumn("dragenter");
        await dispatchDragOnColumn("dragover");
        await dropOverlay.waitFor({ state: "visible", timeout: 5_000 });
        const darkDragTelemetry = await collectDomTelemetry(wPage);
        if (
          !darkDragTelemetry.darkTheme ||
          darkDragTelemetry.horizontalOverflowPx > 0 ||
          darkDragTelemetry.unlabeledVisibleButtonsCount > 0
        ) {
          throw new Error(`21 深色 1024px 拖拽态遥测异常: ${JSON.stringify(darkDragTelemetry)}`);
        }
        const darkOverlayScreenshot = await snap(wPage, "21b-drag-drop-overlay-dark-compact.png");

        // 恢复 1440x900 视口与左右侧栏、切回浅色主题，派发 dragleave 校验浮层隐藏
        await wPage.setViewportSize({ width: 1440, height: 900 });
        await wPage.waitForTimeout(250);
        const expandLeft21 = wPage.locator('button[aria-label="展开左侧导航栏"]');
        if (await expandLeft21.isVisible().catch(() => false)) {
          await expandLeft21.click();
          await sidebar21.waitFor({ state: "visible", timeout: 5_000 });
        }
        const expandRight21 = wPage.locator('button[aria-label="展开右侧检查器"]');
        if (await expandRight21.isVisible().catch(() => false)) {
          await expandRight21.click();
          await wPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
        }
        await wPage.locator('button[title="切换到浅色主题"]').click();
        await wPage.waitForFunction(() => !document.documentElement.classList.contains("dark"), undefined, {
          timeout: 3_000
        });
        await dispatchDragOnColumn("dragleave");
        await dropOverlay.waitFor({ state: "hidden", timeout: 5_000 });

        // 4) 拖放文件上传（dropped-spec.md）
        const [dropUploadRes] = await Promise.all([
          wPage.waitForResponse(
            (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
            { timeout: 15_000 }
          ),
          wPage.evaluate(() => {
            const target = document.querySelector('[data-testid="main-conversation-column"]');
            if (!target) throw new Error("未找到 main-conversation-column");
            const dt = new DataTransfer();
            dt.items.add(new File(["# Dropped Spec 178\n"], "dropped-spec.md", { type: "text/markdown" }));
            const ev = new DragEvent("drop", {
              bubbles: true,
              cancelable: true,
              dataTransfer: dt
            });
            target.dispatchEvent(ev);
          })
        ]);
        if (dropUploadRes.status() !== 200) {
          throw new Error(`21 拖放文件上传失败: HTTP ${dropUploadRes.status()}`);
        }
        const dropReqBody = dropUploadRes.request().postDataJSON();
        if (dropReqBody?.sessionId !== sessAId) {
          throw new Error(`21 拖放文件 /upload 未透传 sessionId: ${JSON.stringify(dropReqBody)}`);
        }
        await dropOverlay.waitFor({ state: "hidden", timeout: 5_000 });
        await attachBar.getByText("dropped-spec.md", { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
        await attachBar.getByText("pasted-shot.png", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });

        // 5) 混合批次部分失败（文件夹 + 超大文件 + 正常文件），不污染 httpErrors，保留成功项
        const [partialOkRes] = await Promise.all([
          wPage.waitForResponse(
            (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
            { timeout: 15_000 }
          ),
          wPage.evaluate(() => {
            const target = document.querySelector('[data-testid="main-conversation-column"]');
            if (!target) throw new Error("未找到 main-conversation-column");
            const hugeFile = new File([new Uint8Array(10 * 1024 * 1024 + 64)], "huge-video.bin", {
              type: "application/octet-stream"
            });
            const validFile = new File([new TextEncoder().encode("valid note 178")], "valid-note.txt", {
              type: "text/plain"
            });
            const ev = new DragEvent("drop", { bubbles: true, cancelable: true });
            Object.defineProperty(ev, "dataTransfer", {
              configurable: true,
              value: {
                types: ["Files"],
                dropEffect: "none",
                files: [hugeFile, validFile],
                items: [
                  {
                    kind: "file",
                    type: "",
                    webkitGetAsEntry: () => ({ isDirectory: true, name: "docs-dir" }),
                    getAsFile: () => null
                  },
                  {
                    kind: "file",
                    type: hugeFile.type,
                    webkitGetAsEntry: () => ({ isDirectory: false, name: hugeFile.name }),
                    getAsFile: () => hugeFile
                  },
                  {
                    kind: "file",
                    type: validFile.type,
                    webkitGetAsEntry: () => ({ isDirectory: false, name: validFile.name }),
                    getAsFile: () => validFile
                  }
                ],
                getData: () => ""
              }
            });
            target.dispatchEvent(ev);
          })
        ]);
        if (partialOkRes.status() !== 200) {
          throw new Error(`21 混合批次正常项上传失败: HTTP ${partialOkRes.status()}`);
        }
        await attachBar.getByText("valid-note.txt", { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
        await uploadErrAlert.waitFor({ state: "visible", timeout: 8_000 });
        const errText = (await uploadErrAlert.textContent()) || "";
        if (
          !errText.includes("docs-dir") ||
          !errText.includes("暂不支持拖放文件夹作为附件") ||
          !errText.includes("huge-video.bin") ||
          !errText.includes("文件体积超过 10 MB 上限")
        ) {
          throw new Error(`21 混合批次失败提示未包含预期中文说明: ${errText}`);
        }
        await attachBar.getByText("pasted-shot.png", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        await attachBar.getByText("dropped-spec.md", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });

        const errTelemetry = await collectDomTelemetry(wPage);
        if (errTelemetry.horizontalOverflowPx > 0 || errTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 附件栏与错误提示遥测异常: ${JSON.stringify(errTelemetry)}`);
        }
        const attachmentsAndErrorScreenshot = await snap(wPage, "21c-paste-drop-attachments-and-error.png");

        // 6) 在拖放悬浮态与错误提示均可见时切换会话，确认不把瞬时错误或拖放状态带到另一会话
        await dispatchDragOnColumn("dragenter");
        await dropOverlay.waitFor({ state: "visible", timeout: 5_000 });
        await selectSessionAndWait(sessBId, "Paste Drop Session B");
        await dropOverlay.waitFor({ state: "hidden", timeout: 5_000 });
        await uploadErrAlert.waitFor({ state: "hidden", timeout: 5_000 });
        if ((await attachBar.count()) !== 0) {
          throw new Error("21 切换到 Session B 后不应残留 Session A 的待发附件栏");
        }

        // 7) 切回 Session A 确认附件恢复，且空文本时点击发送完成「仅附件」发送
        await selectSessionAndWait(sessAId, "Paste Drop Session A");
        await attachBar.getByText("pasted-shot.png", { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
        await attachBar.getByText("dropped-spec.md", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        if ((await composerInput.inputValue()).trim() !== "") {
          throw new Error("21 仅附件发送前置校验：Composer 输入框应保持为空");
        }
        await wPage.locator('button[aria-label="发送消息"]').click();

        const msgAtts = column.locator('[data-testid="user-message-attachments"]');
        await msgAtts.getByText("pasted-shot.png").first().waitFor({ state: "visible", timeout: 10_000 });
        await msgAtts.getByText("dropped-spec.md").first().waitFor({ state: "visible", timeout: 10_000 });
        await attachBar.waitFor({ state: "hidden", timeout: 8_000 });

        let sessAIdle = false;
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          const det = await rpcCloud21("session.get", { sessionId: sessAId }, "21-poll-a-idle");
          if (det?.session?.status === "idle") {
            sessAIdle = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        if (!sessAIdle) {
          throw new Error("21 Session A 仅附件发送后未在超时内回到 idle");
        }

        const telemetry = await collectDomTelemetry(wPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 仅附件发送后遥测异常: ${JSON.stringify(telemetry)}`);
        }

        return {
          screenshot,
          darkOverlayScreenshot,
          attachmentsAndErrorScreenshot,
          telemetry,
          sessAId,
          sessBId
        };
      } finally {
        if (webCtx21) await webCtx21.close().catch(() => {});
        if (sessAId) {
          await rpcCloud21("session.delete", { sessionId: sessAId }, "21-del-a").catch(() => {});
        }
        if (sessBId) {
          await rpcCloud21("session.delete", { sessionId: sessBId }, "21-del-b").catch(() => {});
        }
        if (switchedCloudModel && origCloudModelId) {
          await rpcCloud21("settings.update", { activeModelId: origCloudModelId }, "21-restore-model").catch(() => {});
        }
      }
    });

    // 22. Issue #179：对话图片缩略图，以及附件与文件树的点击预览（Web + Desktop 双端、浅/深双主题）
    await runScenario(scenarios, "22-attachment-thumbnail-and-file-preview", async () => {
      const buildSamplePng = (width = 120, height = 80) => {
        const crcTable = new Uint32Array(256);
        for (let n = 0; n < 256; n += 1) {
          let c = n;
          for (let k = 0; k < 8; k += 1) {
            c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
          }
          crcTable[n] = c >>> 0;
        }
        const crc32 = (buf) => {
          let c = 0xffffffff;
          for (let i = 0; i < buf.length; i += 1) {
            c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
          }
          return (c ^ 0xffffffff) >>> 0;
        };
        const makeChunk = (type, data) => {
          const typeBuf = Buffer.from(type, "ascii");
          const lenBuf = Buffer.alloc(4);
          lenBuf.writeUInt32BE(data.length, 0);
          const crcBuf = Buffer.alloc(4);
          crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
          return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
        };
        const ihdr = Buffer.alloc(13);
        ihdr.writeUInt32BE(width, 0);
        ihdr.writeUInt32BE(height, 4);
        ihdr[8] = 8;
        ihdr[9] = 2;
        ihdr[10] = 0;
        ihdr[11] = 0;
        ihdr[12] = 0;

        const stride = 1 + width * 3;
        const raw = Buffer.alloc(stride * height);
        for (let y = 0; y < height; y += 1) {
          const rowOff = y * stride;
          raw[rowOff] = 0;
          for (let x = 0; x < width; x += 1) {
            const pOff = rowOff + 1 + x * 3;
            const isBorder = x < 4 || y < 4 || x >= width - 4 || y >= height - 4;
            const isAccentBox = x >= 14 && x < 54 && y >= 18 && y < 62;
            const isSlateBar = x >= 64 && x < 106 && y >= 22 && y < 34;
            const isSubBar = x >= 64 && x < 98 && y >= 42 && y < 52;
            if (isBorder) {
              raw[pOff] = 216;
              raw[pOff + 1] = 207;
              raw[pOff + 2] = 192;
            } else if (isAccentBox) {
              raw[pOff] = 201;
              raw[pOff + 1] = 100;
              raw[pOff + 2] = 66;
            } else if (isSlateBar) {
              raw[pOff] = 48;
              raw[pOff + 1] = 56;
              raw[pOff + 2] = 68;
            } else if (isSubBar) {
              raw[pOff] = 128;
              raw[pOff + 1] = 122;
              raw[pOff + 2] = 112;
            } else {
              raw[pOff] = 247;
              raw[pOff + 1] = 244;
              raw[pOff + 2] = 236;
            }
          }
        }
        return Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          makeChunk("IHDR", ihdr),
          makeChunk("IDAT", zlib.deflateSync(raw)),
          makeChunk("IEND", Buffer.alloc(0))
        ]);
      };

      const pngBytes = buildSamplePng(120, 80);
      const pdfBytes = Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj<<>>endobj\n%%EOF", "latin1");
      const mdText = "# 预览设计规范 #179\n\n- 支持 **Markdown** 渲染与源码切换\n- 验证中文字符完整可读\n";
      const mdBytes = Buffer.from(mdText, "utf8");
      const tsSampleText = "export const previewFeature = 'Issue #179';\nconsole.log('可读 TypeScript 正文');\n";

      const rpcCloud21 = async (method, params, tag) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`21 Cloud RPC ${method} 失败: ${json.error.message}`);
        return json.result;
      };

      const rpcLocal21 = async (method, params, tag) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`21 Local RPC ${method} 失败: ${json.error.message}`);
        return json.result;
      };

      const origLocalSettings = await rpcLocal21("settings.get", {}, "21-get-local-settings");
      const origLocalEnv = await rpcLocal21("workspace.env", {}, "21-get-local-env");
      const origLocalRoot = origLocalEnv?.activeRoot;
      const tempDesktopDir21 = fs.mkdtempSync(path.join(os.tmpdir(), "th-e2e-preview-179-"));

      let webCtx21 = null;
      let desktopCtx21 = null;
      let webSessionId = null;
      let desktopSessionId = null;
      let settingsPatched = false;

      try {
        // A. Web 工作台（经中控接入云端沙箱）：对话图片缩略图、附件点击预览与文件树点击预览
        webCtx21 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await webCtx21.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
        const wPage = await webCtx21.newPage();
        attachListeners(wPage, "web-21-preview");

        await wPage.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await wPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [webPopup] = await Promise.all([
          webCtx21.waitForEvent("page", { timeout: 15_000 }),
          wPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await webPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await webPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await webPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await webPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await webPopup.locator('button[type="submit"]').click();
        await wPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        const createdWebSess = await rpcCloud21(
          "session.create",
          { title: "Preview UI 179" },
          "21-web-create-sess"
        );
        webSessionId = createdWebSess.id;
        await rpcCloud21(
          "workspace.writeFile",
          { sessionId: webSessionId, path: "/sample-179.ts", content: tsSampleText },
          "21-web-write-ts"
        );

        await wPage.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
        const webSidebar = wPage.locator('aside[aria-label="左侧导航栏"]');
        await webSidebar.waitFor({ state: "visible", timeout: 15_000 });
        await webSidebar.locator(`[data-session-id="${webSessionId}"] button`).first().click();

        const webFileInput = wPage.locator('input[aria-label="上传文件或图片"]');
        const webAttachBar = wPage.locator('[data-testid="composer-attachments-bar"]');
        const uploadViaComposer = async (targetPage, attachBar, fileInput, name, mimeType, buffer) => {
          const resPromise = targetPage.waitForResponse(
            (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
            { timeout: 15_000 }
          );
          await fileInput.setInputFiles({ name, mimeType, buffer });
          const res = await resPromise;
          if (res.status() !== 200) {
            throw new Error(`21 /upload ${name} 失败: HTTP ${res.status()}`);
          }
          await attachBar.getByText(name, { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
          return await res.json();
        };

        await uploadViaComposer(wPage, webAttachBar, webFileInput, "mockup-179.png", "image/png", pngBytes);
        await uploadViaComposer(wPage, webAttachBar, webFileInput, "notes-179.md", "text/markdown", mdBytes);
        await uploadViaComposer(wPage, webAttachBar, webFileInput, "manual-179.pdf", "application/pdf", pdfBytes);

        // 先验证待发送附件芯片也可点击预览
        await webAttachBar.locator('button[aria-label="预览附件 notes-179.md"]').click();
        await wPage.locator('[data-testid="file-preview-markdown"]').waitFor({ state: "visible", timeout: 8_000 });
        await wPage.locator('button[aria-label="关闭弹窗"]').click();
        await wPage.locator('[data-testid="file-preview-modal"]').waitFor({ state: "hidden", timeout: 5_000 });

        await sendPrompt(wPage, "请结合附件给出简要说明");
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          const det = await rpcCloud21("session.get", { sessionId: webSessionId }, "21-web-poll");
          if (det?.session?.status === "idle" && (det.events || []).some((e) => e.event?.type === "message.completed")) {
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }

        // 1) 校验对话图片缩略图真实渲染且非仅有文件名芯片
        const thumbLocator = wPage.locator('[data-testid="chat-image-thumbnail"]').first();
        await thumbLocator.waitFor({ state: "visible", timeout: 10_000 });
        const thumbInfo = await thumbLocator.evaluate((img) => ({
          complete: img instanceof HTMLImageElement && img.complete,
          naturalWidth: img instanceof HTMLImageElement ? img.naturalWidth : 0,
          naturalHeight: img instanceof HTMLImageElement ? img.naturalHeight : 0,
          srcPrefix: (img.getAttribute("src") || "").slice(0, 30)
        }));
        if (!thumbInfo.complete || thumbInfo.naturalWidth !== 120 || thumbInfo.naturalHeight !== 80 || !thumbInfo.srcPrefix.startsWith("data:image/png;base64,")) {
          throw new Error(`21 Web 对话图片缩略图渲染异常: ${JSON.stringify(thumbInfo)}`);
        }

        // 2) 点击缩略图打开大图预览弹窗，并截取浅色主题截图
        await wPage.locator('[data-testid="chat-image-attachment"]').first().click();
        const modalImg = wPage.locator('[data-testid="file-preview-image"]');
        await modalImg.waitFor({ state: "visible", timeout: 8_000 });
        const modalImgOk = await modalImg.evaluate(
          (img) => img instanceof HTMLImageElement && img.complete && img.naturalWidth === 120 && img.naturalHeight === 80
        );
        if (!modalImgOk) {
          throw new Error("21 Web 预览弹窗大图未正常加载");
        }
        const lightModalTelemetry = await collectDomTelemetry(wPage);
        if (lightModalTelemetry.horizontalOverflowPx > 0 || lightModalTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 Web 大图预览弹窗遥测异常: ${JSON.stringify(lightModalTelemetry)}`);
        }
        const chatImagePreviewLightScreenshot = await snap(wPage, "21a-chat-image-preview-light.png");
        await wPage.locator('button[aria-label="关闭弹窗"]').click();
        await wPage.locator('[data-testid="file-preview-modal"]').waitFor({ state: "hidden", timeout: 5_000 });

        // 3) 点击 Markdown 附件芯片并校验渲染正文与源码切换；点击 PDF 显示「暂不支持预览」
        await wPage.locator('[data-testid="chat-file-attachment"][title="notes-179.md"]').click();
        await wPage.locator('[data-testid="file-preview-markdown"]').waitFor({ state: "visible", timeout: 8_000 });
        const mdRenderedText = await wPage.locator('[data-testid="file-preview-markdown"]').innerText();
        if (!mdRenderedText.includes("预览设计规范 #179") || !mdRenderedText.includes("Markdown")) {
          throw new Error(`21 Web Markdown 附件预览内容异常: ${mdRenderedText}`);
        }
        await wPage.locator('[data-testid="file-preview-mode-source"]').click();
        const mdSourceText = await wPage.locator('[data-testid="file-preview-text"]').innerText();
        if (!mdSourceText.includes("# 预览设计规范 #179")) {
          throw new Error(`21 Web Markdown 源码切换异常: ${mdSourceText}`);
        }
        await wPage.locator('button[aria-label="关闭弹窗"]').click();

        await wPage.locator('[data-testid="chat-file-attachment"][title="manual-179.pdf"]').click();
        await wPage.locator('[data-testid="file-preview-unsupported"]').waitFor({ state: "visible", timeout: 8_000 });
        const pdfModalText = await wPage.locator('[data-testid="file-preview-unsupported"]').innerText();
        if (!pdfModalText.includes("暂不支持预览") || (await wPage.locator('[data-testid="file-preview-text"]').count()) !== 0) {
          throw new Error(`21 Web PDF 附件预览提示异常: ${pdfModalText}`);
        }
        await wPage.locator('button[aria-label="关闭弹窗"]').click();

        // 4) 打开文件树，分别验证 .ts 文本、图片预览（无 [base64:/乱码）与 .pdf「暂不支持预览」
        const filesPane21 = wPage.locator('section[aria-label="文件浏览"]');
        if (!(await filesPane21.isVisible().catch(() => false))) {
          await wPage.locator('button[title="打开/关闭文件浏览"]').click();
          await filesPane21.waitFor({ state: "visible", timeout: 8_000 });
        }
        await filesPane21.locator('button[title="刷新文件树"]').click();
        await filesPane21.locator('[data-file-tree-path="/sample-179.ts"]').waitFor({ state: "visible", timeout: 8_000 });
        await filesPane21.locator('[data-file-tree-path="/sample-179.ts"]').click();
        await wPage.locator('[data-testid="file-tree-preview-text"]').waitFor({ state: "visible", timeout: 8_000 });
        const tsPreviewContent = await wPage.locator('[data-testid="file-tree-preview-text"]').innerText();
        if (!tsPreviewContent.includes("可读 TypeScript 正文")) {
          throw new Error(`21 Web 文件树 TypeScript 预览异常: ${tsPreviewContent}`);
        }

        const uploadsFolderBtn = filesPane21.locator('button:has-text("uploads")').first();
        await uploadsFolderBtn.waitFor({ state: "visible", timeout: 8_000 });
        await uploadsFolderBtn.click();
        const treePngBtn = filesPane21.locator('[data-file-tree-path*="mockup-179.png"]').first();
        await treePngBtn.waitFor({ state: "visible", timeout: 8_000 });
        await treePngBtn.click();

        const treePreviewImg = wPage.locator('[data-testid="file-tree-preview-image"]');
        await treePreviewImg.waitFor({ state: "visible", timeout: 8_000 });
        const treeImgOk = await treePreviewImg.evaluate(
          (img) => img instanceof HTMLImageElement && img.complete && img.naturalWidth === 120 && img.naturalHeight === 80
        );
        if (!treeImgOk || (await wPage.locator('[data-testid="file-tree-preview-text"]').count()) !== 0) {
          throw new Error("21 Web 文件树图片预览未显示真实图片或误渲染为纯文本");
        }
        const lightTreeTelemetry = await collectDomTelemetry(wPage);
        if (
          lightTreeTelemetry.horizontalOverflowPx > 0 ||
          lightTreeTelemetry.unlabeledVisibleButtonsCount > 0 ||
          lightTreeTelemetry.clippedLongLinePreCount > 0
        ) {
          throw new Error(`21 Web 文件树图片预览遥测异常: ${JSON.stringify(lightTreeTelemetry)}`);
        }
        const fileTreeImagePreviewLightScreenshot = await snap(wPage, "21b-filetree-image-preview-light.png");

        const treePdfBtn = filesPane21.locator('[data-file-tree-path*="manual-179.pdf"]').first();
        await treePdfBtn.waitFor({ state: "visible", timeout: 8_000 });
        await treePdfBtn.click();
        await wPage.locator('[data-testid="file-tree-preview-unsupported"]').waitFor({ state: "visible", timeout: 8_000 });
        const treePdfText = await wPage.locator('[data-testid="file-tree-preview-unsupported"]').innerText();
        if (!treePdfText.includes("暂不支持预览") || (await wPage.locator('[data-testid="file-tree-preview-text"]').count()) !== 0) {
          throw new Error(`21 Web 文件树 PDF 提示异常: ${treePdfText}`);
        }

        // 5) 切换深色主题验证对话缩略图、文件树图片预览与大图弹窗均清晰可见
        await treePngBtn.click();
        await treePreviewImg.waitFor({ state: "visible", timeout: 8_000 });
        await wPage.locator('button[title="切换到深色主题"]').click();
        await wPage.waitForTimeout(250);
        const darkTelemetry = await collectDomTelemetry(wPage);
        if (!darkTelemetry.darkTheme || darkTelemetry.horizontalOverflowPx > 0 || darkTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 深色主题缩略图与文件树预览遥测异常: ${JSON.stringify(darkTelemetry)}`);
        }
        const previewDarkScreenshot = await snap(wPage, "21c-preview-dark.png");

        // 点击文件树放大按钮检查深色弹窗也可正常呈现
        await wPage.locator('[data-testid="file-tree-preview-expand-btn"]').click();
        await wPage.locator('[data-testid="file-preview-image"]').waitFor({ state: "visible", timeout: 8_000 });
        await wPage.locator('button[aria-label="关闭弹窗"]').click();
        await wPage.locator('button[title="切换到浅色主题"]').click();
        await wPage.locator('button[title="关闭文件浏览"]').click();

        // B. Desktop 工作台（本地守护进程）：验证对话缩略图、附件点击预览与文件树点击预览一致
        fs.writeFileSync(path.join(tempDesktopDir21, "desk-shot.png"), pngBytes);
        fs.writeFileSync(path.join(tempDesktopDir21, "desk-guide.md"), mdText, "utf8");
        fs.writeFileSync(path.join(tempDesktopDir21, "desk-code.ts"), tsSampleText, "utf8");
        fs.writeFileSync(path.join(tempDesktopDir21, "desk-spec.pdf"), pdfBytes);

        await rpcLocal21(
          "settings.update",
          {
            permissionMode: "auto",
            activeModelId: "prov-mock-179::vision-agent",
            providers: [{ id: "prov-mock-179", name: "Mock", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock-179::vision-agent",
                providerId: "prov-mock-179",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock Vision 179",
                enabled: true,
                supportsVision: true,
                supportsReasoning: false,
                supportedReasoningEfforts: [],
                reasoningEffort: "low",
                contextWindowTokens: 128000,
                maxOutputTokens: 4096,
                temperature: 0.2,
                fallbackModels: []
              }
            ]
          },
          "21-patch-local-settings"
        );
        settingsPatched = true;
        await rpcLocal21("workspace.mount", { rootPath: tempDesktopDir21 }, "21-mount-local-dir");
        const createdDeskSess = await rpcLocal21(
          "session.create",
          { title: "Desktop Preview 179", workspaceRoot: tempDesktopDir21 },
          "21-create-desk-sess"
        );
        desktopSessionId = createdDeskSess.id;

        desktopCtx21 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktopCtx21.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktopCtx21.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-179";
          window.electronAPI = {
            platform: "win32",
            minimizeWindow: async () => {},
            toggleMaximizeWindow: async () => {},
            closeWindow: async () => {},
            pickFolder: async () => null,
            pickFiles: async () => [],
            getDaemonUrl: async () => daemonUrl,
            openExternalUrl: async () => {},
            sendNotification: async () => {},
            setPreventSleep: async () => {},
            loadAuthSession: async () => {
              try {
                const raw = window.localStorage.getItem(storageKey);
                return raw ? JSON.parse(raw) : null;
              } catch {
                return null;
              }
            },
            saveAuthSession: async (session) => {
              if (!session) window.localStorage.removeItem(storageKey);
              else window.localStorage.setItem(storageKey, JSON.stringify(session));
            }
          };
        }, serverUrl);

        const dPage = await desktopCtx21.newPage();
        attachListeners(dPage, "desktop-21-preview");
        await dPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [dPopup] = await Promise.all([
          desktopCtx21.waitForEvent("page", { timeout: 15_000 }),
          dPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await dPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await dPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await dPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await dPopup.locator('button[type="submit"]').click();
        await dPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        await dPage.locator('aside[aria-label="左侧导航栏"]').locator(`[data-session-id="${desktopSessionId}"] button`).first().click();
        const dFileInput = dPage.locator('input[aria-label="上传文件或图片"]');
        const dAttachBar = dPage.locator('[data-testid="composer-attachments-bar"]');
        await uploadViaComposer(dPage, dAttachBar, dFileInput, "desk-shot.png", "image/png", pngBytes);
        await uploadViaComposer(dPage, dAttachBar, dFileInput, "desk-spec.pdf", "application/pdf", pdfBytes);
        await sendPrompt(dPage, "请核对桌面端预览");
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          const det = await rpcLocal21("session.get", { sessionId: desktopSessionId }, "21-desk-poll");
          if (det?.session?.status === "idle" && (det.events || []).some((e) => e.event?.type === "message.completed")) {
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }

        const dThumb = dPage.locator('[data-testid="chat-image-thumbnail"]').first();
        await dThumb.waitFor({ state: "visible", timeout: 10_000 });
        const dThumbOk = await dThumb.evaluate(
          (img) => img instanceof HTMLImageElement && img.complete && img.naturalWidth === 120
        );
        if (!dThumbOk) {
          throw new Error("21 Desktop 对话图片缩略图未正常加载");
        }
        await dPage.locator('[data-testid="chat-image-attachment"]').first().click();
        await dPage.locator('[data-testid="file-preview-image"]').waitFor({ state: "visible", timeout: 8_000 });
        await dPage.locator('button[aria-label="关闭弹窗"]').click();

        await dPage.locator('[data-testid="chat-file-attachment"][title="desk-spec.pdf"]').click();
        await dPage.locator('[data-testid="file-preview-unsupported"]').waitFor({ state: "visible", timeout: 8_000 });
        await dPage.locator('button[aria-label="关闭弹窗"]').click();

        const dFilesPane = dPage.locator('section[aria-label="文件浏览"]');
        if (!(await dFilesPane.isVisible().catch(() => false))) {
          await dPage.locator('button[title="打开/关闭文件浏览"]').click();
          await dFilesPane.waitFor({ state: "visible", timeout: 8_000 });
        }
        await dFilesPane.locator('[data-file-tree-path="/desk-shot.png"]').click();
        await dPage.locator('[data-testid="file-tree-preview-image"]').waitFor({ state: "visible", timeout: 8_000 });
        await dFilesPane.locator('[data-file-tree-path="/desk-code.ts"]').click();
        await dPage.locator('[data-testid="file-tree-preview-text"]').waitFor({ state: "visible", timeout: 8_000 });
        await dFilesPane.locator('[data-file-tree-path="/desk-spec.pdf"]').click();
        await dPage.locator('[data-testid="file-tree-preview-unsupported"]').waitFor({ state: "visible", timeout: 8_000 });

        const desktopTelemetry = await collectDomTelemetry(dPage);
        if (desktopTelemetry.horizontalOverflowPx > 0 || desktopTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 Desktop 预览工作台遥测异常: ${JSON.stringify(desktopTelemetry)}`);
        }

        return {
          screenshot: chatImagePreviewLightScreenshot,
          fileTreeImagePreviewLightScreenshot,
          previewDarkScreenshot,
          telemetry: darkTelemetry,
          lightModalTelemetry,
          lightTreeTelemetry,
          desktopTelemetry
        };
      } finally {
        if (desktopCtx21) await desktopCtx21.close().catch(() => {});
        if (webCtx21) await webCtx21.close().catch(() => {});
        if (webSessionId) {
          await rpcCloud21("session.delete", { sessionId: webSessionId }, "21-del-web-sess").catch(() => {});
        }
        if (desktopSessionId) {
          await rpcLocal21("session.delete", { sessionId: desktopSessionId }, "21-del-desk-sess").catch(() => {});
        }
        if (settingsPatched && origLocalSettings) {
          await rpcLocal21(
            "settings.update",
            {
              permissionMode: origLocalSettings.permissionMode ?? "auto",
              activeModelId: origLocalSettings.activeModelId ?? "",
              providers: origLocalSettings.providers ?? [],
              models: origLocalSettings.models ?? []
            },
            "21-restore-settings"
          ).catch(() => {});
        }
        if (origLocalRoot) {
          await rpcLocal21("workspace.mount", { rootPath: origLocalRoot }, "21-restore-root").catch(() => {});
        }
        if (fs.existsSync(tempDesktopDir21)) {
          fs.rmSync(tempDesktopDir21, { recursive: true, force: true });
        }
      }
    });

    // 23. Issue #207：解析并执行 SKILL.md 的 allowed-tools，显式选用技能时限制本轮工具
    await runScenario(scenarios, "23-skill-allowed-tools-enforcement", async () => {
      const rpcLocal21 = async (method, params, tag) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`21 ${method} failed: ${json.error.message}`);
        return json.result;
      };

      const tempWs21 = fs.mkdtempSync(path.join(os.tmpdir(), "th-e2e-207-"));
      let origEnv21 = null;
      let origSettings21 = null;
      let settingsPatched21 = false;
      let desktopCtx21 = null;
      let sessionId21 = null;

      try {
        await fs.promises.mkdir(path.join(tempWs21, ".agents", "skills", "e2e-readonly-skill"), {
          recursive: true
        });
        await fs.promises.mkdir(path.join(tempWs21, ".agents", "skills", "e2e-open-skill"), {
          recursive: true
        });
        await fs.promises.writeFile(
          path.join(tempWs21, ".agents", "skills", "e2e-readonly-skill", "SKILL.md"),
          [
            "---",
            "name: e2e-readonly-skill",
            "description: 仅允许使用 read_file 读取工作区文件的只读技能",
            "allowed-tools:",
            "  - read_file",
            "---",
            "",
            "# E2E Readonly Skill",
            "Only call read_file."
          ].join("\n"),
          "utf8"
        );
        await fs.promises.writeFile(
          path.join(tempWs21, ".agents", "skills", "e2e-open-skill", "SKILL.md"),
          [
            "---",
            "name: e2e-open-skill",
            "description: 未声明工具白名单的通用技能",
            "---",
            "",
            "# E2E Open Skill",
            "All permitted workspace tools remain available."
          ].join("\n"),
          "utf8"
        );
        await fs.promises.writeFile(
          path.join(tempWs21, "e2e-skill-target.txt"),
          "E2E_SKILL_207_READ_OK\n",
          "utf8"
        );

        origEnv21 = await rpcLocal21("workspace.env", {}, "21-env");
        origSettings21 = await rpcLocal21("settings.get", {}, "21-get-settings");

        await rpcLocal21(
          "settings.update",
          {
            permissionMode: "auto",
            activeModelId: "prov-mock-207::echo-agent",
            providers: [{ id: "prov-mock-207", name: "Mock", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock-207::echo-agent",
                providerId: "prov-mock-207",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock 207",
                enabled: true,
                supportsVision: false,
                supportsReasoning: false,
                supportedReasoningEfforts: [],
                reasoningEffort: "off",
                contextWindowTokens: 128000,
                maxOutputTokens: 4096,
                temperature: 0.2,
                fallbackModels: []
              }
            ],
            disabledSkillIds: []
          },
          "21-patch-settings"
        );
        settingsPatched21 = true;
        await rpcLocal21("workspace.mount", { rootPath: tempWs21 }, "21-mount-ws");

        const skillsList21 = await rpcLocal21("skills.list", {}, "21-skills-list");
        const readonlySkill = skillsList21.find((s) => s.id === "e2e-readonly-skill");
        const openSkill = skillsList21.find((s) => s.id === "e2e-open-skill");
        if (!readonlySkill || JSON.stringify(readonlySkill.allowedTools) !== JSON.stringify(["read_file"])) {
          throw new Error(`21 skills.list allowedTools 异常: ${JSON.stringify(readonlySkill)}`);
        }
        if (!openSkill || openSkill.allowedTools !== undefined) {
          throw new Error(`21 skills.list 未声明 allowed-tools 技能应省略字段: ${JSON.stringify(openSkill)}`);
        }

        const readSkill21 = await rpcLocal21("skills.read", { id: "e2e-readonly-skill" }, "21-skills-read");
        if (JSON.stringify(readSkill21.allowedTools) !== JSON.stringify(["read_file"])) {
          throw new Error(`21 skills.read allowedTools 异常: ${JSON.stringify(readSkill21)}`);
        }

        desktopCtx21 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktopCtx21.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktopCtx21.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-207";
          window.electronAPI = {
            platform: "win32",
            minimizeWindow: async () => {},
            toggleMaximizeWindow: async () => {},
            closeWindow: async () => {},
            pickFolder: async () => null,
            pickFiles: async () => [],
            getDaemonUrl: async () => daemonUrl,
            openExternalUrl: async () => {},
            sendNotification: async () => {},
            setPreventSleep: async () => {},
            loadAuthSession: async () => {
              try {
                const raw = window.localStorage.getItem(storageKey);
                return raw ? JSON.parse(raw) : null;
              } catch {
                return null;
              }
            },
            saveAuthSession: async (session) => {
              if (!session) window.localStorage.removeItem(storageKey);
              else window.localStorage.setItem(storageKey, JSON.stringify(session));
            }
          };
        }, serverUrl);

        const dPage21 = await desktopCtx21.newPage();
        attachListeners(dPage21, "desktop-21-skill-allowed-tools");
        await dPage21.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage21.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [dPopup21] = await Promise.all([
          desktopCtx21.waitForEvent("page", { timeout: 15_000 }),
          dPage21.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await dPopup21.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await dPopup21.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPopup21.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await dPopup21.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await dPopup21.locator('button[type="submit"]').click();
        await dPage21.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        // 确保使用已挂载的 tempWs21 与最新技能列表
        await rpcLocal21("workspace.mount", { rootPath: tempWs21 }, "21-remount-ws");
        await dPage21.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await dPage21.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPage21.waitForFunction(
          () =>
            document
              .querySelector('[data-testid="context-ring-gauge"]')
              ?.getAttribute("aria-label")
              ?.startsWith("上下文："),
          undefined,
          { timeout: 15_000 }
        );

        const bodyText21 = await dPage21.evaluate(() => document.body.innerText);
        if (bodyText21.includes("请选择技能")) {
          throw new Error("21 对话首屏或输入框不应常驻「请选择技能」引导");
        }

        // 1) Customize 弹窗技能详情克制展示 allowedTools
        await dPage21.locator('aside[aria-label="左侧导航栏"] button:has-text("自定义")').first().click();
        const allowedBadge = dPage21.locator('[data-testid="skill-allowed-tools-e2e-readonly-skill"]');
        await allowedBadge.waitFor({ state: "visible", timeout: 8_000 });
        await allowedBadge.scrollIntoViewIfNeeded().catch(() => {});
        const allowedBadgeText = (await allowedBadge.innerText()).trim();
        if (!allowedBadgeText.includes("read_file")) {
          throw new Error(`21 技能详情未展示允许工具 read_file: ${allowedBadgeText}`);
        }
        if ((await dPage21.locator('[data-testid="skill-allowed-tools-e2e-open-skill"]').count()) !== 0) {
          throw new Error("21 未声明 allowed-tools 的技能不应展示允许工具列表");
        }
        const detailShot = await snap(dPage21, "21a-skill-allowed-tools-detail.png");
        await closeAnyModal(dPage21);

        // 2) 通过 / 斜杠面板选用技能并发送：越权工具不执行，允许工具正常执行
        await dPage21.getByRole("button", { name: "新建对话" }).click();
        await dPage21.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });

        const composer21 = dPage21.locator('[data-testid="composer-input"]');
        await composer21.click();
        await composer21.fill("/");
        const slashPalette = dPage21.locator('[data-testid="composer-slash-palette"]');
        await slashPalette.waitFor({ state: "visible", timeout: 5_000 });
        const readonlySlashBtn = slashPalette.locator('[data-testid="slash-skill-item-e2e-readonly-skill"]');
        await readonlySlashBtn.waitFor({ state: "visible", timeout: 5_000 });
        await slashPalette.locator('[data-testid="slash-skill-item-e2e-open-skill"]').waitFor({ state: "visible", timeout: 5_000 });
        const paletteShot = await snap(dPage21, "21b-skill-slash-palette.png");

        await readonlySlashBtn.click();
        await slashPalette.waitFor({ state: "hidden", timeout: 5_000 });
        const prefilledVal = await composer21.inputValue();
        if (prefilledVal !== "/e2e-readonly-skill ") {
          throw new Error(`21 点击斜杠技能项后未填入预期前缀: ${JSON.stringify(prefilledVal)}`);
        }

        const beforeIds21 = new Set(
          ((await rpcLocal21("session.list", {}, "21-list-before")) || []).map((s) => s.id)
        );
        const waitForIdleAfterTurn = async (expectedUserMsgsCount, label) => {
          for (let deadline = Date.now() + 20_000; Date.now() < deadline; ) {
            if (!sessionId21) {
              const listNow = await rpcLocal21("session.list", {}, `21-list-${label}`);
              const candidate = (listNow || []).find((s) => !beforeIds21.has(s.id));
              if (candidate) sessionId21 = candidate.id;
            }
            if (sessionId21) {
              const det = await rpcLocal21("session.get", { sessionId: sessionId21 }, `21-get-${label}`);
              const userMsgs = (det.events || []).filter((e) => e.event?.type === "message.user");
              const completedMsgs = (det.events || []).filter((e) => e.event?.type === "message.completed");
              if (
                det.session?.status === "idle" &&
                userMsgs.length >= expectedUserMsgsCount &&
                completedMsgs.length >= expectedUserMsgsCount
              ) {
                return det;
              }
            }
            await new Promise((r) => setTimeout(r, 150));
          }
          throw new Error(`21 等待回合 ${label} 完成超时`);
        };

        // 回合 1：选用只读技能时尝试写入，不得落盘
        await composer21.fill("/e2e-readonly-skill [write:/e2e-blocked-by-skill.txt] 尝试越权写入");
        await dPage21.locator('button[aria-label="发送消息"]').click();
        await waitForIdleAfterTurn(1, "blocked-write");
        if (fs.existsSync(path.join(tempWs21, "e2e-blocked-by-skill.txt"))) {
          throw new Error("21 显式选用只读技能时 write_file 不应写入文件");
        }

        // 回合 2：选用只读技能执行允许列表内的 read_file，正常读取
        await sendPrompt(dPage21, "/e2e-readonly-skill [read:/e2e-skill-target.txt] 读取目标文件");
        const det2 = await waitForIdleAfterTurn(2, "allowed-read");
        const readEv2 = (det2.events || []).find(
          (e) =>
            e.event?.type === "tool.completed" &&
            e.event?.toolName === "read_file" &&
            String(e.event?.result || "").includes("E2E_SKILL_207_READ_OK")
        );
        if (!readEv2) {
          throw new Error("21 显式选用只读技能调用列表内 read_file 失败");
        }

        // 回合 3：普通消息（不选技能）恢复完整工具集，可正常写入
        await sendPrompt(dPage21, "[write:/e2e-normal-allowed.txt] 普通消息写入");
        await waitForIdleAfterTurn(3, "normal-write");
        if (!fs.existsSync(path.join(tempWs21, "e2e-normal-allowed.txt"))) {
          throw new Error("21 未选用技能的普通消息应允许正常写入文件");
        }

        // 回合 4：选用未声明 allowed-tools 的技能，工具集不缩减，可正常写入
        await sendPrompt(dPage21, "/e2e-open-skill [write:/e2e-open-skill-allowed.txt] 无限制技能写入");
        await waitForIdleAfterTurn(4, "open-skill-write");
        if (!fs.existsSync(path.join(tempWs21, "e2e-open-skill-allowed.txt"))) {
          throw new Error("21 未声明 allowed-tools 的技能应允许正常写入文件");
        }
        if (fs.existsSync(path.join(tempWs21, "e2e-blocked-by-skill.txt"))) {
          throw new Error("21 禁止文件不应在后续回合被意外创建");
        }

        if ((await dPage21.locator('[data-testid="session-error-card"]').count()) !== 0) {
          throw new Error("21 技能执行约束闭环不应产生错误卡片");
        }
        const telemetry = await collectDomTelemetry(dPage21);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 工作台遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const screenshot = await snap(dPage21, "21c-skill-allowed-tools-after.png");

        return { detailShot, paletteShot, screenshot, telemetry, sessionId21 };
      } finally {
        if (desktopCtx21) await desktopCtx21.close().catch(() => {});
        if (sessionId21) {
          await rpcLocal21("session.delete", { sessionId: sessionId21 }, "21-del-sess").catch(() => {});
        }
        if (settingsPatched21 && origSettings21) {
          await rpcLocal21(
            "settings.update",
            {
              permissionMode: origSettings21.permissionMode ?? "auto",
              activeModelId: origSettings21.activeModelId ?? "",
              providers: origSettings21.providers ?? [],
              models: origSettings21.models ?? [],
              disabledSkillIds: origSettings21.disabledSkillIds ?? []
            },
            "21-restore-settings"
          ).catch(() => {});
        }
        if (origEnv21?.activeRoot) {
          await rpcLocal21("workspace.mount", { rootPath: origEnv21.activeRoot }, "21-restore-root").catch(() => {});
        }
        if (fs.existsSync(tempWs21)) {
          fs.rmSync(tempWs21, { recursive: true, force: true });
        }
      }
    });

    // 24. Issue #208：工作区 .tracking-harness/mcp.json 加载、明文密钥拦截、合并保护与工具调用闭环
    await runScenario(scenarios, "24-workspace-project-mcp-config", async () => {
      const rpcLocal22 = async (method, params, tag) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`22 ${method} failed: ${json.error.message}`);
        return json.result;
      };

      const expectedSecret208 = "Bearer e2e-user-secret-208";
      const plainLeak208 = "sk-e2e-plain-secret-208-no-leak";
      const mcpStub22 = http.createServer((req, res) => {
        if (req.url !== "/mcp" || req.method !== "POST") {
          res.writeHead(404);
          res.end();
          return;
        }
        if (req.headers.authorization !== expectedSecret208) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          const msg = JSON.parse(body || "{}");
          if (msg.id === undefined || msg.id === null) {
            res.writeHead(202);
            res.end();
            return;
          }
          if (msg.method === "initialize") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2024-11-05",
                  capabilities: { tools: {} },
                  serverInfo: { name: "e2e-project-mcp-208", version: "1.0.0" }
                }
              })
            );
            return;
          }
          if (msg.method === "tools/list") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  tools: [
                    {
                      name: "project_ping",
                      description: "Project scoped MCP ping tool",
                      inputSchema: { type: "object", properties: {} }
                    }
                  ]
                }
              })
            );
            return;
          }
          if (msg.method === "tools/call") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { content: [{ type: "text", text: "E2E_PROJECT_MCP_208_PONG" }] }
              })
            );
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        });
      });

      await new Promise((resolve) => mcpStub22.listen(0, "127.0.0.1", resolve));
      const stubPort22 = mcpStub22.address().port;
      const stubUrl22 = `http://127.0.0.1:${stubPort22}/mcp`;

      const tempWs22 = fs.mkdtempSync(path.join(os.tmpdir(), "th-e2e-mcp-208-"));
      let origEnv22 = null;
      let origSettings22 = null;
      let settingsPatched22 = false;
      let desktopCtx22 = null;
      let sessionId22 = null;

      try {
        await fs.promises.mkdir(path.join(tempWs22, ".tracking-harness"), { recursive: true });
        await fs.promises.writeFile(
          path.join(tempWs22, ".tracking-harness", "mcp.json"),
          JSON.stringify(
            {
              mcpServers: [
                {
                  id: "proj-docs-208",
                  name: "项目文档连接器",
                  transport: "streamable_http",
                  url: stubUrl22,
                  headers: {
                    Authorization: "",
                    "X-Project": "repo-208"
                  },
                  secretHeaderKeys: ["Authorization"],
                  enabled: true
                },
                {
                  id: "proj-leaky-208",
                  name: "项目明文拦截示例",
                  transport: "streamable_http",
                  url: "https://mcp.example.com/mcp",
                  headers: {
                    Authorization: `Bearer ${plainLeak208}`
                  },
                  enabled: false
                }
              ]
            },
            null,
            2
          ),
          "utf8"
        );

        origEnv22 = await rpcLocal22("workspace.env", {}, "22-env");
        origSettings22 = await rpcLocal22("settings.get", {}, "22-get-settings");

        // 预置同 id 用户本机连接器（含已保存密钥且初始 disabled），挂载工作区后不得被文件覆盖
        await rpcLocal22(
          "settings.update",
          {
            permissionMode: "auto",
            activeModelId: "prov-mock-208::echo-agent",
            providers: [{ id: "prov-mock-208", name: "Mock 208", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock-208::echo-agent",
                providerId: "prov-mock-208",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock 208",
                enabled: true,
                supportsVision: false,
                supportsReasoning: false,
                supportedReasoningEfforts: [],
                reasoningEffort: "off",
                contextWindowTokens: 128000,
                maxOutputTokens: 4096,
                temperature: 0.2,
                fallbackModels: []
              }
            ],
            mcpServers: [
              {
                id: "proj-docs-208",
                name: "项目文档连接器",
                transport: "streamable_http",
                url: stubUrl22,
                headers: {
                  Authorization: expectedSecret208
                },
                secretHeaderKeys: ["Authorization"],
                enabled: false,
                toolCount: 0
              }
            ]
          },
          "22-patch-settings"
        );
        settingsPatched22 = true;

        await rpcLocal22("workspace.mount", { rootPath: tempWs22 }, "22-mount-ws");

        desktopCtx22 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktopCtx22.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktopCtx22.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-208";
          window.electronAPI = {
            platform: "win32",
            minimizeWindow: async () => {},
            toggleMaximizeWindow: async () => {},
            closeWindow: async () => {},
            pickFolder: async () => null,
            pickFiles: async () => [],
            getDaemonUrl: async () => daemonUrl,
            openExternalUrl: async () => {},
            sendNotification: async () => {},
            setPreventSleep: async () => {},
            loadAuthSession: async () => {
              try {
                const raw = window.localStorage.getItem(storageKey);
                return raw ? JSON.parse(raw) : null;
              } catch {
                return null;
              }
            },
            saveAuthSession: async (session) => {
              if (!session) window.localStorage.removeItem(storageKey);
              else window.localStorage.setItem(storageKey, JSON.stringify(session));
            }
          };
        }, serverUrl);

        const dPage22 = await desktopCtx22.newPage();
        attachListeners(dPage22, "desktop-22-workspace-mcp");
        await dPage22.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage22.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [dPopup22] = await Promise.all([
          desktopCtx22.waitForEvent("page", { timeout: 15_000 }),
          dPage22.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await dPopup22.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await dPopup22.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPopup22.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await dPopup22.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await dPopup22.locator('button[type="submit"]').click();
        await dPage22.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        await rpcLocal22("workspace.mount", { rootPath: tempWs22 }, "22-remount-ws");
        await dPage22.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await dPage22.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 15_000 });

        // 1) 对话首屏不得常驻项目 MCP 异常横幅或同步提示
        if ((await dPage22.locator('[data-testid="workspace-mcp-issues-banner"]').count()) !== 0) {
          throw new Error("22 对话首屏不应常驻 workspace-mcp-issues-banner");
        }

        // 2) 打开设置 -> MCP 连接器，核对项目标签、合并保护与明文密钥拒绝提示
        await dPage22.locator('aside[aria-label="左侧导航栏"] button[title="设置"]').click();
        const dialog22 = dPage22.locator('[role="dialog"][aria-label="设置"]');
        await dialog22.waitFor({ state: "visible", timeout: 10_000 });
        await dialog22.getByTestId("settings-nav-mcp").click();
        await dialog22.getByTestId("settings-mcp-section").waitFor({ state: "visible", timeout: 5_000 });

        const projCard = dialog22.getByTestId("mcp-item-proj-docs-208");
        await projCard.waitFor({ state: "visible", timeout: 5_000 });
        await projCard.getByTestId("mcp-scope-project-proj-docs-208").waitFor({ state: "visible", timeout: 5_000 });
        const toggleCheckbox = projCard.locator('input[aria-label="启用连接器 项目文档连接器"]');
        if (await toggleCheckbox.isChecked()) {
          throw new Error("22 文件 enabled:true 不应覆盖用户已保存的 enabled:false");
        }

        const issueBanner = dialog22.getByTestId("workspace-mcp-issues-banner");
        await issueBanner.waitFor({ state: "visible", timeout: 5_000 });
        const bannerText = (await issueBanner.textContent()) || "";
        if (!bannerText.includes("明文") || bannerText.includes(plainLeak208)) {
          throw new Error(`22 明文拒绝提示异常或泄露明文: ${bannerText}`);
        }
        const fullDialogText = (await dialog22.textContent()) || "";
        if (fullDialogText.includes(plainLeak208) || fullDialogText.includes("e2e-user-secret-208")) {
          throw new Error("22 设置界面泄露了明文密钥");
        }

        const lightTelemetry = await collectDomTelemetry(dPage22);
        if (lightTelemetry.horizontalOverflowPx > 0 || lightTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`22 浅色模式设置页遥测异常: ${JSON.stringify(lightTelemetry)}`);
        }
        const lightShot = await snap(dPage22, "22a-workspace-mcp-settings-light.png");

        // 切换深色模式截图与对照检查
        await dPage22.evaluate(() => document.documentElement.classList.add("dark"));
        await new Promise((r) => setTimeout(r, 120));
        const darkShot = await snap(dPage22, "22b-workspace-mcp-settings-dark.png");
        await dPage22.evaluate(() => document.documentElement.classList.remove("dark"));

        // 3) 勾选启用并测试连接，确认使用未被覆盖的用户本机密钥成功连通
        await toggleCheckbox.click();
        await dPage22.waitForFunction(
          () => {
            const cb = document.querySelector('input[aria-label="启用连接器 项目文档连接器"]');
            return cb instanceof HTMLInputElement && cb.checked === true;
          },
          null,
          { timeout: 5_000 }
        );
        await projCard.locator('button[aria-label="测试连接器 项目文档连接器"]').click();
        await projCard.getByTestId("mcp-tool-count-proj-docs-208").waitFor({ state: "visible", timeout: 10_000 });
        const countText = (await projCard.getByTestId("mcp-tool-count-proj-docs-208").textContent()) || "";
        if (!countText.includes("1 个工具")) {
          throw new Error(`22 项目 MCP 测试工具数异常: ${countText}`);
        }

        await dialog22.locator('button[aria-label="关闭弹窗"]').click();
        await dialog22.waitFor({ state: "hidden", timeout: 5_000 });

        // 4) 新建绑定当前工作区的会话并调用项目级 MCP 工具，确认 Agent 真实挂载并执行成功
        await dPage22.getByRole("button", { name: "新建对话" }).click();
        await dPage22.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        const beforeIds22 = new Set(
          ((await rpcLocal22("session.list", {}, "22-list-before")) || []).map((s) => s.id)
        );
        await sendPrompt(dPage22, "[call-tool:project_ping] 调用项目级 MCP 工具");
        const waitForIdle22 = async () => {
          const deadline = Date.now() + 25_000;
          while (Date.now() < deadline) {
            if (!sessionId22) {
              const list = await rpcLocal22("session.list", {}, "22-list");
              const candidate = (list || []).find((s) => !beforeIds22.has(s.id));
              if (candidate) sessionId22 = candidate.id;
            }
            if (sessionId22) {
              const det = await rpcLocal22("session.get", { sessionId: sessionId22, afterSeq: 0 }, "22-get");
              if (
                det?.session?.status === "idle" &&
                (det.events || []).some((e) => e.event?.type === "message.completed")
              ) {
                return det;
              }
            }
            await new Promise((r) => setTimeout(r, 150));
          }
          throw new Error("22 等待项目级 MCP 工具执行完成超时");
        };
        const det22 = await waitForIdle22();
        const completedToolEv = (det22.events || []).find(
          (e) =>
            e.event?.type === "tool.completed" &&
            String(e.event?.toolName || "").endsWith("project_ping") &&
            String(e.event?.result || "").includes("E2E_PROJECT_MCP_208_PONG")
        );
        if (!completedToolEv) {
          throw new Error(`22 未观测到项目级 MCP 工具执行结果: ${JSON.stringify(det22.events)}`);
        }
        const serializedEvents = JSON.stringify(det22.events || []);
        if (serializedEvents.includes(plainLeak208) || serializedEvents.includes("e2e-user-secret-208")) {
          throw new Error("22 会话事件流泄露了明文凭据");
        }

        const telemetry = await collectDomTelemetry(dPage22);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`22 工作台遥测异常: ${JSON.stringify(telemetry)}`);
        }

        return { lightShot, darkShot, telemetry, sessionId22 };
      } finally {
        if (desktopCtx22) await desktopCtx22.close().catch(() => {});
        if (sessionId22) {
          await rpcLocal22("session.delete", { sessionId: sessionId22 }, "22-del-sess").catch(() => {});
        }
        if (settingsPatched22 && origSettings22) {
          await rpcLocal22(
            "settings.update",
            {
              permissionMode: origSettings22.permissionMode ?? "auto",
              activeModelId: origSettings22.activeModelId ?? "",
              providers: origSettings22.providers ?? [],
              models: origSettings22.models ?? [],
              mcpServers: origSettings22.mcpServers ?? []
            },
            "22-restore-settings"
          ).catch(() => {});
        }
        if (origEnv22?.activeRoot) {
          await rpcLocal22("workspace.mount", { rootPath: origEnv22.activeRoot }, "22-restore-root").catch(() => {});
        }
        await new Promise((resolve) => mcpStub22.close(() => resolve()));
        if (fs.existsSync(tempWs22)) {
          fs.rmSync(tempWs22, { recursive: true, force: true });
        }
      }
    });

    // 25. Issue #209：文件树右键与预览头「添加为附件」读取工作区原始字节并上传至会话（Web 云端 + Desktop Git Worktree）
    await runScenario(scenarios, "25-file-tree-attach-workspace-file", async () => {
      const buildSamplePng25 = (width = 120, height = 80) => {
        const crcTable = new Uint32Array(256);
        for (let n = 0; n < 256; n += 1) {
          let c = n;
          for (let k = 0; k < 8; k += 1) {
            c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
          }
          crcTable[n] = c >>> 0;
        }
        const crc32 = (buf) => {
          let c = 0xffffffff;
          for (let i = 0; i < buf.length; i += 1) {
            c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
          }
          return (c ^ 0xffffffff) >>> 0;
        };
        const makeChunk = (type, data) => {
          const typeBuf = Buffer.from(type, "ascii");
          const lenBuf = Buffer.alloc(4);
          lenBuf.writeUInt32BE(data.length, 0);
          const crcBuf = Buffer.alloc(4);
          crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
          return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
        };
        const ihdr = Buffer.alloc(13);
        ihdr.writeUInt32BE(width, 0);
        ihdr.writeUInt32BE(height, 4);
        ihdr[8] = 8;
        ihdr[9] = 2;
        const stride = 1 + width * 3;
        const raw = Buffer.alloc(stride * height);
        for (let y = 0; y < height; y += 1) {
          const rowOff = y * stride;
          raw[rowOff] = 0;
          for (let x = 0; x < width; x += 1) {
            const pOff = rowOff + 1 + x * 3;
            const isBox = x >= 16 && x < 56 && y >= 16 && y < 60;
            raw[pOff] = isBox ? 201 : 244;
            raw[pOff + 1] = isBox ? 100 : 240;
            raw[pOff + 2] = isBox ? 66 : 232;
          }
        }
        return Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          makeChunk("IHDR", ihdr),
          makeChunk("IDAT", zlib.deflateSync(raw)),
          makeChunk("IEND", Buffer.alloc(0))
        ]);
      };

      const pngBytes = buildSamplePng25(120, 80);
      const gifBytes = Buffer.from(
        "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
        "base64"
      );
      const webMdMarker = "FILE_TREE_ATTACH_209_MD_BODY";
      const webMdText = `# 工作区文档 #209\n\n- 验证标记: ${webMdMarker}\n- 来源: 文件树添加为附件\n`;
      const wtMdMarker = "DESKTOP_WT_FILETREE_209_BODY";
      const wtMdText = `# Worktree 文档 #209\n\n- 验证标记: ${wtMdMarker}\n`;

      const rpcCloud25 = async (method, params, tag) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`25 Cloud RPC ${method} 失败: ${json.error.message}`);
        return json.result;
      };

      const rpcLocal25 = async (method, params, tag) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`25 Local RPC ${method} 失败: ${json.error.message}`);
        return json.result;
      };

      const runGit25 = (cwd, gitArgs) =>
        execFileSync("git", gitArgs, { cwd, encoding: "utf8", windowsHide: true }).trim();

      const origLocalSettings = await rpcLocal25("settings.get", {}, "25-get-local-settings");
      const origLocalEnv = await rpcLocal25("workspace.env", {}, "25-get-local-env");
      const origLocalRoot = origLocalEnv?.activeRoot;
      const tempGitRepo25 = fs.mkdtempSync(path.join(os.tmpdir(), "th-e2e-ft-attach-209-"));

      let webCtx25 = null;
      let desktopCtx25 = null;
      let webSessionId = null;
      let cloudRoot25 = null;
      let wtSession = null;
      let origCloudModelId = null;
      let switchedCloudModel = false;
      let settingsPatched = false;

      try {
        // A. Web 工作台（经中控接入云端沙箱）
        const cloudSettings = await rpcCloud25("settings.get", {}, "25-get-cloud-settings");
        origCloudModelId = cloudSettings?.activeModelId ?? null;
        const activeModelObj = (cloudSettings?.models ?? []).find(
          (m) => m.id === origCloudModelId && m.enabled !== false
        );
        if (!activeModelObj || !activeModelObj.supportsVision) {
          const visionMock = (cloudSettings?.models ?? []).find(
            (m) => m.enabled !== false && m.supportsVision && m.provider === "mock"
          );
          if (visionMock) {
            await rpcCloud25("settings.update", { activeModelId: visionMock.id }, "25-set-vision-model");
            switchedCloudModel = true;
          }
        }

        const createdWebSess = await rpcCloud25(
          "session.create",
          { title: "FileTree Attach 209" },
          "25-create-web-sess"
        );
        webSessionId = createdWebSess.id;
        const cloudEnv = await rpcCloud25("workspace.env", { sessionId: webSessionId }, "25-cloud-env");
        const cloudRoot = cloudEnv.activeRoot;
        cloudRoot25 = cloudRoot;

        webCtx25 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await webCtx25.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
        const wPage = await webCtx25.newPage();
        attachListeners(wPage, "web-25-file-tree-attach");

        await wPage.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await wPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [webPopup] = await Promise.all([
          webCtx25.waitForEvent("page", { timeout: 15_000 }),
          wPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await webPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await webPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await webPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await webPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await webPopup.locator('button[type="submit"]').click();
        await wPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        // 通过浏览器 Canvas 生成真实可解码 JPEG / WebP 样本字节并写入工作区
        const canvasImages = await wPage.evaluate(() => {
          const canvas = document.createElement("canvas");
          canvas.width = 48;
          canvas.height = 36;
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.fillStyle = "#c96442";
            ctx.fillRect(0, 0, 48, 36);
            ctx.fillStyle = "#1f2937";
            ctx.fillRect(8, 8, 24, 14);
          }
          const jpgUrl = canvas.toDataURL("image/jpeg", 0.9);
          const webpUrl = canvas.toDataURL("image/webp", 0.9);
          return {
            jpegB64: jpgUrl.split(",")[1] || "",
            webpB64: webpUrl.split(",")[1] || ""
          };
        });
        const jpegBytes = Buffer.from(canvasImages.jpegB64, "base64");
        const webpBytes = Buffer.from(canvasImages.webpB64, "base64");
        if (jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) {
          throw new Error("25 浏览器未能生成有效 JPEG 字节");
        }
        if (webpBytes.subarray(0, 4).toString("ascii") !== "RIFF") {
          throw new Error("25 浏览器未能生成有效 WebP 字节");
        }

        fs.mkdirSync(path.join(cloudRoot, "docs"), { recursive: true });
        fs.mkdirSync(path.join(cloudRoot, "assets"), { recursive: true });
        fs.writeFileSync(path.join(cloudRoot, "docs", "spec-209.md"), webMdText, "utf8");
        fs.writeFileSync(path.join(cloudRoot, "assets", "shot-209.png"), pngBytes);
        fs.writeFileSync(path.join(cloudRoot, "assets", "photo-209.jpg"), jpegBytes);
        fs.writeFileSync(path.join(cloudRoot, "assets", "banner-209.webp"), webpBytes);
        fs.writeFileSync(path.join(cloudRoot, "assets", "anim-209.gif"), gifBytes);
        fs.writeFileSync(path.join(cloudRoot, "temp-gone-209.txt"), "transient-file", "utf8");

        const webSidebar = wPage.locator('aside[aria-label="左侧导航栏"]');
        await webSidebar.locator(`[data-session-id="${webSessionId}"] button`).first().click();
        await wPage.waitForFunction(
          () => document.querySelector('[data-testid="workbench-header-title"]')?.textContent?.trim() === "FileTree Attach 209",
          null,
          { timeout: 10_000 }
        );

        const filesPane = wPage.locator('section[aria-label="文件浏览"]');
        if (!(await filesPane.isVisible().catch(() => false))) {
          await wPage.locator('button[title="打开/关闭文件浏览"]').click();
          await filesPane.waitFor({ state: "visible", timeout: 8_000 });
        }
        await filesPane.locator('button[title="刷新文件树"]').click();
        await filesPane.locator('[data-file-tree-path="/docs/spec-209.md"]').waitFor({ state: "visible", timeout: 8_000 });

        // 1) 目录节点右键不应展示「添加为附件」
        await filesPane.getByRole("button", { name: "docs", exact: true }).first().click({ button: "right" });
        await wPage.locator('button:has-text("在对话中引用 (@路径)")').waitFor({ state: "visible", timeout: 5_000 });
        if ((await wPage.locator('button:has-text("添加为附件")').count()) !== 0) {
          throw new Error("25 目录节点右键菜单不应包含「添加为附件」");
        }
        await wPage.keyboard.press("Escape");

        const attachViaContextMenu = async (filePath, expectedName) => {
          const uploadResPromise = wPage.waitForResponse(
            (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
            { timeout: 15_000 }
          );
          await filesPane.locator(`[data-file-tree-path="${filePath}"]`).click({ button: "right" });
          const attachMenuBtn = wPage.locator('button[role="menuitem"]:has-text("添加为附件")');
          await attachMenuBtn.waitFor({ state: "visible", timeout: 5_000 });
          await attachMenuBtn.click();
          const uploadRes = await uploadResPromise;
          if (uploadRes.status() !== 200) {
            throw new Error(`25 文件树上传 ${filePath} 返回 HTTP ${uploadRes.status()}`);
          }
          const reqPayload = uploadRes.request().postDataJSON();
          if (reqPayload?.sessionId !== webSessionId) {
            throw new Error(`25 文件树上传 ${filePath} 未携带 sessionId: ${JSON.stringify(reqPayload)}`);
          }
          const attachBar = wPage.locator('[data-testid="composer-attachments-bar"]');
          await attachBar.getByText(expectedName, { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
          return await uploadRes.json();
        };

        // 2) 普通文件右键「添加为附件」：加入待发送附件，不插入 @路径，无多余状态条/Toast
        const uploadedMd = await attachViaContextMenu("/docs/spec-209.md", "spec-209.md");
        if (uploadedMd.kind !== "file" || uploadedMd.mimeType !== "text/markdown") {
          throw new Error(`25 Markdown 附件元数据异常: ${JSON.stringify(uploadedMd)}`);
        }
        const composerVal = await wPage.locator('[data-testid="composer-input"]').inputValue();
        if (composerVal !== "") {
          throw new Error(`25 添加为附件不应往输入框插入 @路径文本，实际为: ${composerVal}`);
        }
        if ((await wPage.locator('[data-testid="workbench-toast"]').count()) !== 0) {
          throw new Error("25 添加为附件成功时不应弹出多余 Toast");
        }
        const bodyTextAfterAttach = await wPage.evaluate(() => document.body.innerText || "");
        if (bodyTextAfterAttach.includes("已添加附件")) {
          throw new Error("25 添加为附件成功时不应在界面展示「已添加附件」常驻状态");
        }

        // 3) 4 类工作区图片（PNG / JPEG / WebP / GIF）依次加入待发送附件，确认 kind=image 与准确 mimeType
        const uploadedPng = await attachViaContextMenu("/assets/shot-209.png", "shot-209.png");
        const uploadedJpg = await attachViaContextMenu("/assets/photo-209.jpg", "photo-209.jpg");
        const uploadedWebp = await attachViaContextMenu("/assets/banner-209.webp", "banner-209.webp");
        // GIF 使用内联预览头部回形针按钮添加，同时覆盖预览头按钮入口
        await filesPane.locator('[data-file-tree-path="/assets/anim-209.gif"]').click();
        await wPage.locator('[data-testid="file-tree-preview-image"]').waitFor({ state: "visible", timeout: 8_000 });
        const gifUploadPromise = wPage.waitForResponse(
          (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
          { timeout: 15_000 }
        );
        await wPage.locator('[data-testid="file-tree-preview-attach-btn"]').click();
        const gifUploadRes = await gifUploadPromise;
        if (gifUploadRes.status() !== 200) {
          throw new Error(`25 预览头添加 GIF 失败: HTTP ${gifUploadRes.status()}`);
        }
        const uploadedGif = await gifUploadRes.json();
        await wPage.locator('[data-testid="composer-attachments-bar"]').getByText("anim-209.gif", { exact: true }).waitFor({
          state: "visible",
          timeout: 8_000
        });

        const expectedImageMimes = [
          [uploadedPng, "image/png"],
          [uploadedJpg, "image/jpeg"],
          [uploadedWebp, "image/webp"],
          [uploadedGif, "image/gif"]
        ];
        for (const [attObj, expectedMime] of expectedImageMimes) {
          if (attObj?.kind !== "image" || attObj?.mimeType !== expectedMime) {
            throw new Error(`25 图片附件未正确识别为 ${expectedMime}: ${JSON.stringify(attObj)}`);
          }
        }

        // 4) 发送消息并核验 Agent 读取 Markdown 附件正文及渲染图片缩略图
        await sendPrompt(wPage, `[read:${uploadedMd.path}] 请结合文件树附件给出说明`);
        let webTurnDone = false;
        for (let deadline = Date.now() + 20_000; Date.now() < deadline; ) {
          const det = await rpcCloud25("session.get", { sessionId: webSessionId }, "25-poll-web");
          const toolEv = (det.events || []).find(
            (e) => e.event?.type === "tool.completed" && e.event?.toolName === "read_file"
          );
          if (det?.session?.status === "idle" && String(toolEv?.event?.result || "").includes(webMdMarker)) {
            webTurnDone = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }
        if (!webTurnDone) {
          throw new Error("25 Web 发送文件树附件后 Agent read_file 未读取到正文或未回到 idle");
        }

        const thumbs = wPage.locator('[data-testid="chat-image-thumbnail"]');
        await thumbs.first().waitFor({ state: "visible", timeout: 10_000 });
        const thumbCount = await thumbs.count();
        if (thumbCount < 4) {
          throw new Error(`25 Web 对话区仅渲染 ${thumbCount} 张图片缩略图，预期 4 张`);
        }
        const allThumbsLoaded = await thumbs.evaluateAll((imgs) =>
          imgs.every((img) => img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0)
        );
        if (!allThumbsLoaded) {
          throw new Error("25 Web 对话区存在未成功加载的图片缩略图");
        }
        if ((await wPage.locator('[data-testid="session-error-card"]').count()) !== 0) {
          throw new Error("25 Web 发送文件树附件后不应出现错误卡片");
        }

        // 5) 失败场景：文件从磁盘移除后在文件树点击「添加为附件」应展示简短简体中文错误提示（零 HTTP 异常）
        const gonePath = path.join(cloudRoot, "temp-gone-209.txt");
        await filesPane.locator('[data-file-tree-path="/temp-gone-209.txt"]').waitFor({ state: "visible", timeout: 8_000 });
        if (fs.existsSync(gonePath)) {
          fs.unlinkSync(gonePath);
        }
        await filesPane.locator('[data-file-tree-path="/temp-gone-209.txt"]').click({ button: "right" });
        const goneAttachBtn = wPage.locator('button[role="menuitem"]:has-text("添加为附件")');
        await goneAttachBtn.waitFor({ state: "visible", timeout: 5_000 });
        await goneAttachBtn.click();
        const errBanner = wPage.locator('[data-testid="composer-upload-error"]');
        await errBanner.waitFor({ state: "visible", timeout: 8_000 });
        const errText = await errBanner.innerText();
        if (!errText.includes("temp-gone-209.txt") || !errText.includes("文件不存在")) {
          throw new Error(`25 读取失败错误提示异常: ${errText}`);
        }
        await wPage.locator('button[aria-label="关闭上传错误提示"]').click();
        await errBanner.waitFor({ state: "hidden", timeout: 5_000 });

        // 6) 采集浅色 1440px 与深色 1024px 截图及遥测
        await filesPane.locator('[data-file-tree-path="/assets/shot-209.png"]').click();
        await wPage.locator('[data-testid="file-tree-preview-image"]').waitFor({ state: "visible", timeout: 8_000 });
        const lightTelemetry = await collectDomTelemetry(wPage);
        if (
          lightTelemetry.horizontalOverflowPx > 0 ||
          lightTelemetry.unlabeledVisibleButtonsCount > 0 ||
          lightTelemetry.clippedLongLinePreCount > 0
        ) {
          throw new Error(`25 浅色 1440px 遥测异常: ${JSON.stringify(lightTelemetry)}`);
        }
        const lightScreenshot = await snap(wPage, "25-file-tree-attach-workspace-file.png");

        await wPage.locator('button[title="切换到深色主题"]').click();
        await wPage.setViewportSize({ width: 1024, height: 768 });
        await wPage.waitForTimeout(250);
        const darkCompactTelemetry = await collectDomTelemetry(wPage);
        if (
          !darkCompactTelemetry.darkTheme ||
          darkCompactTelemetry.horizontalOverflowPx > 0 ||
          darkCompactTelemetry.unlabeledVisibleButtonsCount > 0 ||
          darkCompactTelemetry.clippedLongLinePreCount > 0 ||
          !darkCompactTelemetry.composerVisible ||
          !darkCompactTelemetry.composerUnobstructed
        ) {
          throw new Error(`25 深色 1024px 遥测异常: ${JSON.stringify(darkCompactTelemetry)}`);
        }
        const darkCompactScreenshot = await snap(wPage, "25b-file-tree-attach-dark-1024.png");

        // B. Desktop（本地守护进程 + 真实 Git Worktree）：文件树附件路由到 Worktree 并被 Agent 读取
        runGit25(tempGitRepo25, ["init"]);
        runGit25(tempGitRepo25, ["config", "user.name", "E2E FileTree 209"]);
        runGit25(tempGitRepo25, ["config", "user.email", "e2e-ft209@example.com"]);
        fs.writeFileSync(path.join(tempGitRepo25, "README.md"), "# E2E FileTree Attach 209\n", "utf8");
        runGit25(tempGitRepo25, ["add", "README.md"]);
        runGit25(tempGitRepo25, ["commit", "-m", "chore: initial commit"]);
        runGit25(tempGitRepo25, ["branch", "-M", "main"]);

        await rpcLocal25(
          "settings.update",
          {
            permissionMode: "auto",
            activeModelId: "prov-mock-209::vision-agent",
            providers: [{ id: "prov-mock-209", name: "Mock", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock-209::vision-agent",
                providerId: "prov-mock-209",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock Vision 209",
                enabled: true,
                supportsVision: true,
                supportsReasoning: false,
                supportedReasoningEfforts: [],
                reasoningEffort: "low",
                contextWindowTokens: 128000,
                maxOutputTokens: 4096,
                temperature: 0.2,
                fallbackModels: []
              }
            ],
            worktreePreferences: { worktreeBranchPrefix: "feat209/", defaultUseWorktree: false }
          },
          "25-patch-local-settings"
        );
        settingsPatched = true;

        await rpcLocal25("workspace.mount", { rootPath: tempGitRepo25 }, "25-mount-git-repo");
        wtSession = await rpcLocal25(
          "session.create",
          { title: "Worktree FileTree 209", useWorktree: true, workspaceRoot: tempGitRepo25 },
          "25-create-wt-sess"
        );
        if (!wtSession?.worktree?.path) {
          throw new Error(`25 未能创建 Desktop Worktree 会话: ${JSON.stringify(wtSession)}`);
        }
        fs.writeFileSync(path.join(wtSession.worktree.path, "wt-doc-209.md"), wtMdText, "utf8");
        fs.writeFileSync(path.join(wtSession.worktree.path, "wt-shot-209.png"), pngBytes);

        desktopCtx25 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktopCtx25.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktopCtx25.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-209";
          window.electronAPI = {
            platform: "win32",
            minimizeWindow: async () => {},
            toggleMaximizeWindow: async () => {},
            closeWindow: async () => {},
            pickFolder: async () => null,
            pickFiles: async () => [],
            getDaemonUrl: async () => daemonUrl,
            openExternalUrl: async () => {},
            sendNotification: async () => {},
            setPreventSleep: async () => {},
            loadAuthSession: async () => {
              try {
                const raw = window.localStorage.getItem(storageKey);
                return raw ? JSON.parse(raw) : null;
              } catch {
                return null;
              }
            },
            saveAuthSession: async (session) => {
              if (!session) window.localStorage.removeItem(storageKey);
              else window.localStorage.setItem(storageKey, JSON.stringify(session));
            }
          };
        }, serverUrl);

        const dPage = await desktopCtx25.newPage();
        attachListeners(dPage, "desktop-25-file-tree-attach");
        await dPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [dPopup] = await Promise.all([
          desktopCtx25.waitForEvent("page", { timeout: 15_000 }),
          dPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await dPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await dPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await dPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await dPopup.locator('button[type="submit"]').click();
        await dPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        const dSessionBtn = dPage
          .locator('aside[aria-label="左侧导航栏"]')
          .locator(`[data-session-id="${wtSession.id}"] button`)
          .first();
        await dSessionBtn.waitFor({ state: "visible", timeout: 10_000 });
        await dSessionBtn.click();
        const dFilesPane = dPage.locator('section[aria-label="文件浏览"]');
        if (!(await dFilesPane.isVisible().catch(() => false))) {
          await dPage.locator('button[title="打开/关闭文件浏览"]').click();
          await dFilesPane.waitFor({ state: "visible", timeout: 8_000 });
        }
        await dFilesPane.locator('button[title="刷新文件树"]').click();
        await dFilesPane.locator('[data-file-tree-path="/wt-doc-209.md"]').waitFor({ state: "visible", timeout: 8_000 });

        const dUploadMdPromise = dPage.waitForResponse(
          (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
          { timeout: 15_000 }
        );
        await dFilesPane.locator('[data-file-tree-path="/wt-doc-209.md"]').click({ button: "right" });
        await dPage.locator('button[role="menuitem"]:has-text("添加为附件")').click();
        const dUploadMdRes = await dUploadMdPromise;
        if (dUploadMdRes.status() !== 200 || dUploadMdRes.request().postDataJSON()?.sessionId !== wtSession.id) {
          throw new Error(`25 Desktop Worktree Markdown 上传异常: HTTP ${dUploadMdRes.status()}`);
        }
        const wtMdAtt = await dUploadMdRes.json();

        await dFilesPane.locator('[data-file-tree-path="/wt-shot-209.png"]').click();
        await dPage.locator('[data-testid="file-tree-preview-image"]').waitFor({ state: "visible", timeout: 8_000 });
        const dUploadPngPromise = dPage.waitForResponse(
          (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
          { timeout: 15_000 }
        );
        await dPage.locator('[data-testid="file-tree-preview-attach-btn"]').click();
        const dUploadPngRes = await dUploadPngPromise;
        if (dUploadPngRes.status() !== 200 || dUploadPngRes.request().postDataJSON()?.sessionId !== wtSession.id) {
          throw new Error(`25 Desktop Worktree PNG 上传异常: HTTP ${dUploadPngRes.status()}`);
        }
        const wtPngAtt = await dUploadPngRes.json();

        // 校验上传文件落盘在 Worktree 而非主仓库，且原始字节一致
        const wtDiskPng = fs.readFileSync(path.join(wtSession.worktree.path, wtPngAtt.path.replace(/^\/+/, "")));
        if (!wtDiskPng.equals(pngBytes) || fs.existsSync(path.join(tempGitRepo25, wtPngAtt.path.replace(/^\/+/, "")))) {
          throw new Error(`25 Desktop Worktree 文件树附件落盘路径或字节异常: ${wtPngAtt.path}`);
        }

        await sendPrompt(dPage, `[read:${wtMdAtt.path}] 验证 Worktree 文件树附件`);
        let wtTurnDone = false;
        for (let deadline = Date.now() + 20_000; Date.now() < deadline; ) {
          const det = await rpcLocal25("session.get", { sessionId: wtSession.id }, "25-poll-wt");
          const toolEv = (det.events || []).find(
            (e) => e.event?.type === "tool.completed" && e.event?.toolName === "read_file"
          );
          if (det?.session?.status === "idle" && String(toolEv?.event?.result || "").includes(wtMdMarker)) {
            wtTurnDone = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }
        if (!wtTurnDone) {
          throw new Error("25 Desktop Worktree 发送文件树附件后 Agent read_file 未读出正文");
        }
        const dThumb = dPage.locator('[data-testid="chat-image-thumbnail"]').first();
        await dThumb.waitFor({ state: "visible", timeout: 10_000 });
        const dThumbOk = await dThumb.evaluate(
          (img) => img instanceof HTMLImageElement && img.complete && img.naturalWidth === 120
        );
        if (!dThumbOk) {
          throw new Error("25 Desktop Worktree 图片缩略图未正常渲染");
        }

        const desktopTelemetry = await collectDomTelemetry(dPage);
        if (desktopTelemetry.horizontalOverflowPx > 0 || desktopTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`25 Desktop 遥测异常: ${JSON.stringify(desktopTelemetry)}`);
        }

        return {
          screenshot: lightScreenshot,
          darkCompactScreenshot,
          telemetry: lightTelemetry,
          darkCompactTelemetry,
          desktopTelemetry,
          webSessionId,
          wtSessionId: wtSession.id
        };
      } finally {
        if (desktopCtx25) await desktopCtx25.close().catch(() => {});
        if (webCtx25) await webCtx25.close().catch(() => {});
        if (webSessionId) {
          await rpcCloud25("session.delete", { sessionId: webSessionId }, "25-del-web-sess").catch(() => {});
        }
        if (switchedCloudModel && origCloudModelId) {
          await rpcCloud25("settings.update", { activeModelId: origCloudModelId }, "25-restore-cloud-model").catch(() => {});
        }
        if (wtSession?.id) {
          await rpcLocal25(
            "session.delete",
            {
              sessionId: wtSession.id,
              removeWorktree: true,
              forceRemoveWorktree: true,
              deleteWorktreeBranch: true
            },
            "25-del-wt-sess"
          ).catch(() => {});
        }
        if (settingsPatched && origLocalSettings) {
          await rpcLocal25(
            "settings.update",
            {
              permissionMode: origLocalSettings.permissionMode ?? "auto",
              activeModelId: origLocalSettings.activeModelId ?? "",
              providers: origLocalSettings.providers ?? [],
              models: origLocalSettings.models ?? [],
              worktreePreferences: origLocalSettings.worktreePreferences ?? {
                worktreeBranchPrefix: "th/",
                defaultUseWorktree: false
              }
            },
            "25-restore-local-settings"
          ).catch(() => {});
        }
        if (origLocalRoot) {
          await rpcLocal25("workspace.mount", { rootPath: origLocalRoot }, "25-restore-local-root").catch(() => {});
        }
        if (wtSession?.worktree?.path && fs.existsSync(wtSession.worktree.path)) {
          fs.rmSync(wtSession.worktree.path, { recursive: true, force: true });
        }
        if (fs.existsSync(tempGitRepo25)) {
          fs.rmSync(tempGitRepo25, { recursive: true, force: true });
        }
        if (cloudRoot25) {
          for (const rel of [
            path.join("docs", "spec-209.md"),
            path.join("assets", "shot-209.png"),
            path.join("assets", "photo-209.jpg"),
            path.join("assets", "banner-209.webp"),
            path.join("assets", "anim-209.gif"),
            "temp-gone-209.txt"
          ]) {
            const p = path.join(cloudRoot25, rel);
            if (fs.existsSync(p)) fs.rmSync(p, { force: true });
          }
          for (const dirName of ["docs", "assets"]) {
            const d = path.join(cloudRoot25, dirName);
            if (fs.existsSync(d) && fs.readdirSync(d).length === 0) {
              fs.rmdirSync(d);
            }
          }
        }
      }
    });

    // 26. Issue #241：升级后的文件工具会话级正则搜索、读取护栏与严格编辑门禁
    await runScenario(scenarios, "26-file-tools-grep-read-edit-guards", async () => {
      const rpcLocal26 = async (method, params, tag) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`26 Local RPC ${method} 失败: ${json.error.message}`);
        return json.result;
      };

      const tempWs26 = fs.mkdtempSync(path.join(os.tmpdir(), "th-e2e-241-"));
      let origEnv26 = null;
      let origSettings26 = null;
      let settingsPatched26 = false;
      let desktopCtx26 = null;
      let sessionId26 = null;

      try {
        await fs.promises.mkdir(path.join(tempWs26, "src"), { recursive: true });
        await fs.promises.mkdir(path.join(tempWs26, "ignored"), { recursive: true });
        await fs.promises.writeFile(
          path.join(tempWs26, ".gitignore"),
          "ignored/\n*.ignored.log\n",
          "utf8"
        );
        await fs.promises.writeFile(
          path.join(tempWs26, "src", "service.ts"),
          [
            'export const firstSignal = "alpha_241_match";',
            'export const secondSignal = "beta_241_match";',
            'export const thirdSignal = "gamma_other";'
          ].join("\n"),
          "utf8"
        );
        await fs.promises.writeFile(
          path.join(tempWs26, "ignored", "secret.log"),
          [
            "ignored_hit = alpha_241_match",
            "ignored_secret = beta_241_match"
          ].join("\n"),
          "utf8"
        );

        const bigLines26 = Array.from({ length: 650 }, (_, idx) => {
          const lineNo = String(idx + 1).padStart(4, "0");
          if (idx + 1 === 10) return `line-${lineNo}: header-anchor=HEADER_BEFORE`;
          if (idx + 1 === 620) return `line-${lineNo}: tail-anchor=TAIL_BEFORE`;
          return `line-${lineNo}: payload=${lineNo}`;
        });
        const bigFilePath26 = path.join(tempWs26, "large-notes.txt");
        await fs.promises.writeFile(bigFilePath26, bigLines26.join("\n"), "utf8");

        const strictFilePath26 = path.join(tempWs26, "strict-edit.ts");
        const initialStrictText26 = [
          'export const firstTag = "DUP_TOKEN_241";',
          'export const secondTag = "DUP_TOKEN_241";',
          'export const uniqueTag = "UNIQUE_TOKEN_241_OLD";'
        ].join("\n");
        await fs.promises.writeFile(strictFilePath26, initialStrictText26, "utf8");

        origEnv26 = await rpcLocal26("workspace.env", {}, "26-env");
        origSettings26 = await rpcLocal26("settings.get", {}, "26-get-settings");

        await rpcLocal26(
          "settings.update",
          {
            permissionMode: "auto",
            activeModelId: "prov-mock-241::echo-agent",
            providers: [{ id: "prov-mock-241", name: "Mock 241", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock-241::echo-agent",
                providerId: "prov-mock-241",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock 241",
                enabled: true,
                supportsVision: false,
                supportsReasoning: false,
                supportedReasoningEfforts: [],
                reasoningEffort: "off",
                contextWindowTokens: 128000,
                maxOutputTokens: 4096,
                temperature: 0.2,
                fallbackModels: []
              }
            ]
          },
          "26-patch-settings"
        );
        settingsPatched26 = true;
        await rpcLocal26("workspace.mount", { rootPath: tempWs26 }, "26-mount-ws");

        const created26 = await rpcLocal26(
          "session.create",
          { title: "Issue 241 File Tools Guards", permissionMode: "auto" },
          "26-create-sess"
        );
        sessionId26 = created26.id;

        let expectedTurn26 = 0;
        let prevMaxSeq26 = 0;
        const runTurn26 = async (content, label) => {
          expectedTurn26 += 1;
          await rpcLocal26("session.send", { sessionId: sessionId26, content }, `26-send-${label}`);
          for (let deadline = Date.now() + 20_000; Date.now() < deadline; ) {
            const det = await rpcLocal26("session.get", { sessionId: sessionId26 }, `26-get-${label}`);
            const completedMsgs = (det.events || []).filter((e) => e.event?.type === "message.completed");
            if (det?.session?.status === "idle" && completedMsgs.length >= expectedTurn26) {
              const turnEvents = (det.events || []).filter((e) => e.seq > prevMaxSeq26);
              prevMaxSeq26 = det.events?.length ? det.events[det.events.length - 1].seq : prevMaxSeq26;
              return { det, turnEvents };
            }
            await new Promise((r) => setTimeout(r, 120));
          }
          throw new Error(`26 等待回合 ${label} 完成超时`);
        };

        const findToolCompleted26 = (turnEvents, toolName, label) => {
          const ev = (turnEvents || []).find(
            (e) => e.event?.type === "tool.completed" && e.event?.toolName === toolName
          )?.event;
          if (!ev) {
            throw new Error(`26 回合 ${label} 未观测到 ${toolName} 的 tool.completed 事件`);
          }
          return ev;
        };

        // Turn 1: grep 正则命中并默认跳过 .gitignore
        const t1 = await runTurn26(
          '[call-tool:grep:{"pattern":"(alpha|beta)_241_[a-z]+","path":"/"}]',
          "grep-regex-gitignore"
        );
        const g1 = findToolCompleted26(t1.turnEvents, "grep", "grep-regex-gitignore");
        if (
          g1.isError ||
          !String(g1.result || "").includes("/src/service.ts") ||
          !String(g1.result || "").includes("alpha_241_match") ||
          !String(g1.result || "").includes("beta_241_match") ||
          String(g1.result || "").includes("ignored/secret.log") ||
          String(g1.result || "").includes("ignored_hit")
        ) {
          throw new Error(`26 Turn 1 grep 正则与忽略规则断言失败: ${JSON.stringify(g1)}`);
        }

        // Turn 2: grep 显式指向被 .gitignore 忽略的具体文件时仍可搜到
        const t2 = await runTurn26(
          '[call-tool:grep:{"pattern":"(alpha|beta)_241_[a-z]+","path":"/ignored/secret.log"}]',
          "grep-explicit-ignored"
        );
        const g2 = findToolCompleted26(t2.turnEvents, "grep", "grep-explicit-ignored");
        if (
          g2.isError ||
          !String(g2.result || "").includes("/ignored/secret.log") ||
          !String(g2.result || "").includes("ignored_hit = alpha_241_match")
        ) {
          throw new Error(`26 Turn 2 grep 显式搜索被忽略文件失败: ${JSON.stringify(g2)}`);
        }

        // Turn 3: grep 非法正则返回可改写诊断，而非空结果或 No matches found
        const t3 = await runTurn26(
          '[call-tool:grep:{"pattern":"(unclosed[group","path":"/"}]',
          "grep-invalid-regex"
        );
        const g3 = findToolCompleted26(t3.turnEvents, "grep", "grep-invalid-regex");
        const g3Result = String(g3.result || "");
        if (
          !g3.isError ||
          !g3Result.trim() ||
          g3Result.includes("No matches found") ||
          !/正则|regex/i.test(g3Result)
        ) {
          throw new Error(`26 Turn 3 grep 非法正则未返回可改写诊断: ${JSON.stringify(g3)}`);
        }

        // Turn 4: 超限文本文件调用 read_file 返回 PARTIAL 视图及续读方式
        const t4 = await runTurn26(
          '[call-tool:read_file:{"file_path":"/large-notes.txt"}]',
          "read-partial"
        );
        const r4 = findToolCompleted26(t4.turnEvents, "read_file", "read-partial");
        const r4Result = String(r4.result || "");
        if (
          r4.isError ||
          !r4Result.includes("[PARTIAL VIEW]") ||
          !r4Result.includes("offset=500") ||
          !r4Result.includes("limit=500")
        ) {
          throw new Error(`26 Turn 4 read_file 未返回 PARTIAL 视图及续读引导: ${JSON.stringify(r4)}`);
        }

        // Turn 5: 仅有 PARTIAL 视图时 edit_file 必须被拒绝
        const t5 = await runTurn26(
          '[call-tool:edit_file:{"file_path":"/large-notes.txt","old_string":"line-0010: header-anchor=HEADER_BEFORE","new_string":"line-0010: header-anchor=HEADER_MUTATED","replace_all":false}]',
          "edit-blocked-by-partial"
        );
        const e5 = findToolCompleted26(t5.turnEvents, "edit_file", "edit-blocked-by-partial");
        if (
          !e5.isError ||
          !String(e5.result || "").includes("PARTIAL view") ||
          !String(e5.result || "").includes("offset/limit")
        ) {
          throw new Error(`26 Turn 5 PARTIAL 视图下 edit_file 未被拒绝: ${JSON.stringify(e5)}`);
        }
        const bigContentAfterT5 = await fs.promises.readFile(bigFilePath26, "utf8");
        if (!bigContentAfterT5.includes("HEADER_BEFORE") || bigContentAfterT5.includes("HEADER_MUTATED")) {
          throw new Error("26 Turn 5 被拒绝的 edit_file 不得改写磁盘文件");
        }

        // Turn 6: 按 offset/limit 读取目标尾部区段
        const t6 = await runTurn26(
          '[call-tool:read_file:{"file_path":"/large-notes.txt","offset":610,"limit":30}]',
          "read-slice"
        );
        const r6 = findToolCompleted26(t6.turnEvents, "read_file", "read-slice");
        if (r6.isError || !String(r6.result || "").includes("line-0620: tail-anchor=TAIL_BEFORE")) {
          throw new Error(`26 Turn 6 按 offset/limit 续读目标区段失败: ${JSON.stringify(r6)}`);
        }

        // Turn 7: 尝试修改未通过显式分页读取的头部第 10 行，仍须被拒绝
        const t7 = await runTurn26(
          '[call-tool:edit_file:{"file_path":"/large-notes.txt","old_string":"line-0010: header-anchor=HEADER_BEFORE","new_string":"line-0010: header-anchor=HEADER_MUTATED","replace_all":false}]',
          "edit-outside-slice"
        );
        const e7 = findToolCompleted26(t7.turnEvents, "edit_file", "edit-outside-slice");
        if (!e7.isError || !String(e7.result || "").includes("outside the line ranges")) {
          throw new Error(`26 Turn 7 未读区段编辑应被拒绝: ${JSON.stringify(e7)}`);
        }
        if (!(await fs.promises.readFile(bigFilePath26, "utf8")).includes("HEADER_BEFORE")) {
          throw new Error("26 Turn 7 未读区段不得被改写");
        }

        // Turn 8: 对已显式读取的尾部区段执行唯一匹配 edit_file 成功
        const t8 = await runTurn26(
          '[call-tool:edit_file:{"file_path":"/large-notes.txt","old_string":"line-0620: tail-anchor=TAIL_BEFORE","new_string":"line-0620: tail-anchor=TAIL_AFTER","replace_all":false}]',
          "edit-inside-slice"
        );
        const e8 = findToolCompleted26(t8.turnEvents, "edit_file", "edit-inside-slice");
        if (e8.isError || !String(e8.result || "").includes("Successfully replaced 1")) {
          throw new Error(`26 Turn 8 已读区段唯一匹配编辑失败: ${JSON.stringify(e8)}`);
        }
        const bigContentAfterT8 = await fs.promises.readFile(bigFilePath26, "utf8");
        if (
          !bigContentAfterT8.includes("TAIL_AFTER") ||
          bigContentAfterT8.includes("TAIL_BEFORE") ||
          !bigContentAfterT8.includes("HEADER_BEFORE")
        ) {
          throw new Error("26 Turn 8 编辑结果未按预期落盘");
        }

        // Turn 9: 完整读取严格编辑校验文件
        const t9 = await runTurn26(
          '[call-tool:read_file:{"file_path":"/strict-edit.ts"}]',
          "read-strict-file"
        );
        const r9 = findToolCompleted26(t9.turnEvents, "read_file", "read-strict-file");
        if (
          r9.isError ||
          !String(r9.result || "").includes("complete") ||
          !String(r9.result || "").includes("DUP_TOKEN_241")
        ) {
          throw new Error(`26 Turn 9 完整读取 strict-edit.ts 失败: ${JSON.stringify(r9)}`);
        }

        // Turn 10: 0 次匹配必须失败且不得改写文件
        const t10 = await runTurn26(
          '[call-tool:edit_file:{"file_path":"/strict-edit.ts","old_string":"NON_EXISTENT_TOKEN_241","new_string":"REPLACED","replace_all":false}]',
          "edit-zero-match"
        );
        const e10 = findToolCompleted26(t10.turnEvents, "edit_file", "edit-zero-match");
        if (!e10.isError || !String(e10.result || "").includes("not found")) {
          throw new Error(`26 Turn 10 0 次匹配未失败: ${JSON.stringify(e10)}`);
        }
        if ((await fs.promises.readFile(strictFilePath26, "utf8")) !== initialStrictText26) {
          throw new Error("26 Turn 10 0 次匹配失败后文件被意外改写");
        }

        // Turn 11: 多处命中且 replace_all=false 必须失败并提示补充上下文或使用 replace_all
        const t11 = await runTurn26(
          '[call-tool:edit_file:{"file_path":"/strict-edit.ts","old_string":"DUP_TOKEN_241","new_string":"REPLACED","replace_all":false}]',
          "edit-multi-match"
        );
        const e11 = findToolCompleted26(t11.turnEvents, "edit_file", "edit-multi-match");
        const e11Result = String(e11.result || "");
        if (
          !e11.isError ||
          !e11Result.includes("multiple occurrences") ||
          !e11Result.includes("replace_all=true") ||
          !e11Result.includes("context")
        ) {
          throw new Error(`26 Turn 11 多处命中未按要求拒绝或缺少引导: ${JSON.stringify(e11)}`);
        }
        if ((await fs.promises.readFile(strictFilePath26, "utf8")) !== initialStrictText26) {
          throw new Error("26 Turn 11 多处命中失败后不得静默改写第一处");
        }

        // Turn 12: 补充唯一上下文后 edit_file 成功落盘
        const t12 = await runTurn26(
          '[call-tool:edit_file:{"file_path":"/strict-edit.ts","old_string":"export const firstTag = \\"DUP_TOKEN_241\\";","new_string":"export const firstTag = \\"DUP_TOKEN_241_FIRST\\";","replace_all":false}]',
          "edit-unique-context"
        );
        const e12 = findToolCompleted26(t12.turnEvents, "edit_file", "edit-unique-context");
        if (e12.isError || !String(e12.result || "").includes("Successfully replaced 1")) {
          throw new Error(`26 Turn 12 补充唯一上下文编辑失败: ${JSON.stringify(e12)}`);
        }
        const strictAfterT12 = await fs.promises.readFile(strictFilePath26, "utf8");
        if (
          !strictAfterT12.includes('export const firstTag = "DUP_TOKEN_241_FIRST";') ||
          !strictAfterT12.includes('export const secondTag = "DUP_TOKEN_241";')
        ) {
          throw new Error(`26 Turn 12 编辑落盘内容异常: ${strictAfterT12}`);
        }

        // 全会话路径约束：grep 走工具主路径，绝不经 execute rg；仅两条成功编辑记录 Diff
        const executeUsed = (t12.det.events || []).some((e) => e.event?.toolName === "execute");
        if (executeUsed) {
          throw new Error("26 会话不得走 execute 作为 grep 替代路径");
        }
        const diffPaths = (t12.det.events || [])
          .filter((e) => e.event?.type === "diff.recorded")
          .map((e) => e.event?.diff?.filePath);
        if (JSON.stringify(diffPaths) !== JSON.stringify(["/large-notes.txt", "/strict-edit.ts"])) {
          throw new Error(`26 Diff 记录与预期不符: ${JSON.stringify(diffPaths)}`);
        }

        // 在 Desktop 工作台打开该会话验证渲染、零错误卡片与无水平溢位
        desktopCtx26 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktopCtx26.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktopCtx26.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-241";
          window.electronAPI = {
            platform: "win32",
            minimizeWindow: async () => {},
            toggleMaximizeWindow: async () => {},
            closeWindow: async () => {},
            pickFolder: async () => null,
            pickFiles: async () => [],
            getDaemonUrl: async () => daemonUrl,
            openExternalUrl: async () => {},
            sendNotification: async () => {},
            setPreventSleep: async () => {},
            loadAuthSession: async () => {
              try {
                const raw = window.localStorage.getItem(storageKey);
                return raw ? JSON.parse(raw) : null;
              } catch {
                return null;
              }
            },
            saveAuthSession: async (session) => {
              if (!session) window.localStorage.removeItem(storageKey);
              else window.localStorage.setItem(storageKey, JSON.stringify(session));
            }
          };
        }, serverUrl);

        const dPage26 = await desktopCtx26.newPage();
        attachListeners(dPage26, "desktop-26-file-tools-guards");
        await dPage26.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage26.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [dPopup26] = await Promise.all([
          desktopCtx26.waitForEvent("page", { timeout: 15_000 }),
          dPage26.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await dPopup26.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await dPopup26.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPopup26.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await dPopup26.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await dPopup26.locator('button[type="submit"]').click();
        await dPage26.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        const sessionBtn26 = dPage26
          .locator('aside[aria-label="左侧导航栏"]')
          .locator(`[data-session-id="${sessionId26}"] button`)
          .first();
        await sessionBtn26.waitFor({ state: "visible", timeout: 10_000 });
        await sessionBtn26.click();
        await dPage26.locator('[data-message-role="assistant"]').first().waitFor({ state: "visible", timeout: 15_000 });
        await dPage26.waitForTimeout(250);

        if ((await dPage26.locator('[data-testid="session-error-card"]').count()) !== 0) {
          throw new Error("26 会话回放不应出现 session-error-card");
        }
        const telemetry = await collectDomTelemetry(dPage26);
        if (
          telemetry.horizontalOverflowPx > 0 ||
          telemetry.unlabeledVisibleButtonsCount > 0 ||
          telemetry.clippedLongLinePreCount > 0 ||
          !telemetry.composerVisible ||
          !telemetry.composerUnobstructed
        ) {
          throw new Error(`26 Desktop 工作台遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const screenshot = await snap(dPage26, "26-file-tools-grep-read-edit-guards.png");

        return { screenshot, telemetry, sessionId: sessionId26, diffPaths };
      } finally {
        if (desktopCtx26) await desktopCtx26.close().catch(() => {});
        if (sessionId26) {
          await rpcLocal26("session.delete", { sessionId: sessionId26 }, "26-del-sess").catch(() => {});
        }
        if (settingsPatched26 && origSettings26) {
          await rpcLocal26(
            "settings.update",
            {
              permissionMode: origSettings26.permissionMode ?? "auto",
              activeModelId: origSettings26.activeModelId ?? "",
              providers: origSettings26.providers ?? [],
              models: origSettings26.models ?? []
            },
            "26-restore-settings"
          ).catch(() => {});
        }
        if (origEnv26?.activeRoot) {
          await rpcLocal26("workspace.mount", { rootPath: origEnv26.activeRoot }, "26-restore-root").catch(() => {});
        }
        if (fs.existsSync(tempWs26)) {
          fs.rmSync(tempWs26, { recursive: true, force: true });
        }
      }
    });

    // 27. Issue #253-#256：云端 Bot 创建定义、静默长期记忆、群聊 @ 点名、非阻塞拍板短卡片与口头例行任务
    await runScenario(scenarios, "27-cloud-bots-memory-groups-decisions-routines", async () => {
      const rpcCloud27 = async (method, params = {}, id = `27-${method}`) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) {
          throw new Error(`27 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };

      let webCtx27 = null;
      let desktopCtx27 = null;
      let origCloudSettings27 = null;
      let cloudSettingsPatched27 = false;
      const createdBotIds27 = [];
      const createdSessionIds27 = [];
      const createdRoutineIds27 = [];

      try {
        origCloudSettings27 = await rpcCloud27("settings.get", {}, "27-orig-cloud-settings");
        const cloudMock27 = (origCloudSettings27?.models ?? []).find(
          (m) => m.enabled !== false && (m.provider === "mock" || String(m.model).includes("mock"))
        );
        if (cloudMock27 && origCloudSettings27?.activeModelId !== cloudMock27.id) {
          await rpcCloud27("settings.update", { activeModelId: cloudMock27.id }, "27-select-cloud-mock");
          cloudSettingsPatched27 = true;
        }

        // 1) 验证 Desktop 本机模式下不展示云端专属的创建 Bot / 发起群聊入口
        desktopCtx27 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktopCtx27.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-27";
          window.electronAPI = {
            platform: "win32",
            minimizeWindow: async () => {},
            toggleMaximizeWindow: async () => {},
            closeWindow: async () => {},
            pickFolder: async () => null,
            pickFiles: async () => [],
            getDaemonUrl: async () => daemonUrl,
            openExternalUrl: async () => {},
            sendNotification: async () => {},
            setPreventSleep: async () => {},
            loadAuthSession: async () => {
              try {
                const raw = window.localStorage.getItem(storageKey);
                return raw ? JSON.parse(raw) : null;
              } catch {
                return null;
              }
            },
            saveAuthSession: async (session) => {
              if (!session) window.localStorage.removeItem(storageKey);
              else window.localStorage.setItem(storageKey, JSON.stringify(session));
            }
          };
        }, serverUrl);
        const dPage27 = await desktopCtx27.newPage();
        attachListeners(dPage27, "desktop-27-bot-local-gate");
        await dPage27.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage27.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [dPopup] = await Promise.all([
          desktopCtx27.waitForEvent("page", { timeout: 15_000 }),
          dPage27.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await dPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await dPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await dPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await dPopup.locator('button[type="submit"]').click();
        await dPage27.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });
        if ((await dPage27.locator('[data-testid="sidebar-cloud-im-create-btn"]').count()) !== 0) {
          throw new Error("27 Desktop 本机模式下不应出现创建 Bot / 建群按钮");
        }
        await desktopCtx27.close();
        desktopCtx27 = null;

        // 2) 登录 Web 云端工作台，从侧栏新建对话旁创建「周报助手」并直入对话
        webCtx27 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const wPage27 = await webCtx27.newPage();
        attachListeners(wPage27, "web-27-cloud-bots");
        await wPage27.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await wPage27.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup27] = await Promise.all([
          webCtx27.waitForEvent("page", { timeout: 15_000 }),
          wPage27.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup27.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup27.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup27.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup27.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup27.locator('button[type="submit"]').click();
        await wPage27.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });
        await wPage27.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 15_000 });

        await wPage27.locator('[data-testid="sidebar-cloud-im-create-btn"]').click();
        await wPage27.locator('[data-testid="sidebar-create-bot-item"]').click();
        await wPage27.locator('[data-testid="create-bot-name-input"]').fill("周报助手");
        await wPage27.locator('[data-testid="create-bot-instructions-input"]').fill("负责汇总每周进展并跟进发布事项。");
        await wPage27.locator('[data-testid="create-bot-submit-btn"]').click();

        await wPage27.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === "周报助手",
          undefined,
          { timeout: 15_000 }
        );

        const assertNoWorkbenchChromeInIm = async (label) => {
          const check = await wPage27.evaluate(() => ({
            rightInspectorCount: document.querySelectorAll('aside[aria-label="右侧检查器"]').length,
            expandInspectorCount: document.querySelectorAll('button[aria-label="展开右侧检查器"]').length,
            terminalToggleCount: document.querySelectorAll('button[title="打开/关闭终端 (Ctrl+`)"]').length,
            diffToggleCount: document.querySelectorAll('button[title="打开/关闭 Diff 审查"]').length,
            filesToggleCount: document.querySelectorAll('button[title="打开/关闭文件浏览"]').length,
            traceToggleCount: document.querySelectorAll('[data-testid="inspector-toggle-trace-btn"]').length,
            browserToggleCount: document.querySelectorAll('button[title="打开/关闭内置浏览器 / noVNC"]').length,
            liveTodoCount: document.querySelectorAll('section[aria-label="实时执行计划"]').length,
            compactionBannerCount: document.querySelectorAll('[data-testid="chat-compaction-banner"]').length
          }));
          if (Object.values(check).some((count) => count !== 0)) {
            throw new Error(`27 ${label} 不应展示工作台检查器或过程条 (#264): ${JSON.stringify(check)}`);
          }
          await wPage27.keyboard.press("Control+Backquote");
          const terminalPaneCount = await wPage27.locator('section[aria-label="终端"]').count();
          if (terminalPaneCount !== 0) {
            throw new Error(`27 ${label} 按 Ctrl+\` 不应弹出终端面板 (#264)`);
          }
        };

        await assertNoWorkbenchChromeInIm("Bot 私聊");

        const assertImComposerChrome = async (label) => {
          const forbiddenCounts = await wPage27.evaluate(() => ({
            model: document.querySelectorAll('button[aria-label="当前模型"]').length,
            reasoning: document.querySelectorAll('[data-testid="session-reasoning-select"]').length,
            permission: document.querySelectorAll('button[aria-label="执行权限模式"]').length,
            contextRing: document.querySelectorAll('[data-testid="context-ring-gauge"]').length,
            plusBtn: document.querySelectorAll('button[aria-label="添加上下文"]').length,
            plusMenu: document.querySelectorAll('[data-testid="composer-plus-menu"]').length
          }));
          if (Object.values(forbiddenCounts).some((count) => count > 0)) {
            throw new Error(`27 ${label} 输入栏仍包含工作台控件 (#263): ${JSON.stringify(forbiddenCounts)}`);
          }
          const attachBtn = wPage27.locator('[data-testid="composer-attach-btn"]');
          await attachBtn.waitFor({ state: "visible", timeout: 5_000 });
          const imInput = wPage27.locator('[data-testid="composer-input"]');
          const placeholderText = await imInput.getAttribute("placeholder");
          if (placeholderText !== "输入消息...") {
            throw new Error(`27 ${label} 输入框占位符异常 (#263): ${placeholderText}`);
          }
          await imInput.click();
          await imInput.fill("/");
          await wPage27.waitForTimeout(120);
          const slashCount = await wPage27.locator('[data-testid="composer-slash-palette"]').count();
          if (slashCount !== 0) {
            throw new Error(`27 ${label} 不应弹出斜杠命令面板 (#263, count=${slashCount})`);
          }
          await imInput.click({ button: "right" });
          const ctxMenu = wPage27.locator('div[role="menu"][aria-label="上下文菜单"]');
          await ctxMenu.waitFor({ state: "visible", timeout: 5_000 });
          await ctxMenu.getByText("清空输入框", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
          const slashMenuItemCount = await ctxMenu.getByText("打开斜杠指令菜单").count();
          if (slashMenuItemCount !== 0) {
            throw new Error(`27 ${label} 右键菜单不应包含「打开斜杠指令菜单」(#263)`);
          }
          await wPage27.keyboard.press("Escape");
          await ctxMenu.waitFor({ state: "detached", timeout: 3_000 }).catch(() => {});
          await imInput.fill("");
        };

        await assertImComposerChrome("Bot 私聊");

        const botsAfterCreate = await rpcCloud27("bot.list");
        const createdBot = botsAfterCreate.find((b) => b.name === "周报助手");
        if (!createdBot) throw new Error("27 未找到新创建的周报助手");
        createdBotIds27.push(createdBot.id);
        createdSessionIds27.push(createdBot.dmSessionId);

        // 3) 私聊中交代偏好 -> 后台静默归纳长期记忆 -> 在「自定义」中按需打开查看（等待针对该条偏好的实际回复，避免匹配首次建联欢迎语）
        const countBeforeMem27 = await wPage27.locator('[data-message-role="assistant"]').count();
        await sendPrompt(wPage27, "记住以后周报统一按核心进展和风险两栏整理");
        await wPage27.waitForFunction(
          (prevCount) => {
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            return (
              msgs.length > prevCount &&
              msgs.some((el) => (el.textContent || "").includes("核心进展和风险")) &&
              !document.querySelector('[data-testid="bot-activity-status-bar"]')
            );
          },
          countBeforeMem27,
          { timeout: 15_000 }
        );

        const screenshotDm = await snap(wPage27, "27a-cloud-bot-dm-and-memory.png");

        const assertNoTurnMutationActionsInIm = async (label) => {
          const mutationBtnCounts = await wPage27.evaluate(() => ({
            edit: document.querySelectorAll('[data-testid="msg-action-edit"]').length,
            fork: document.querySelectorAll('[data-testid="msg-action-fork"]').length,
            rewind: document.querySelectorAll('[data-testid="msg-action-rewind"]').length,
            regenerate: document.querySelectorAll('[data-testid="msg-action-regenerate"]').length
          }));
          if (Object.values(mutationBtnCounts).some((count) => count > 0)) {
            throw new Error(`27 ${label} 不应出现编辑重发/分叉/回退/重新生成按钮 (#269): ${JSON.stringify(mutationBtnCounts)}`);
          }
          const userBubble = wPage27.locator('[data-message-role="user"]').first();
          await userBubble.click({ button: "right" });
          const userCtxMenu = wPage27.locator('div[role="menu"][aria-label="上下文菜单"]');
          await userCtxMenu.waitFor({ state: "visible", timeout: 5_000 });
          await userCtxMenu.getByText("复制消息", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
          for (const forbidden of ["重新填入输入框", "编辑并重发", "从此消息分叉新会话", "回退到此消息之前"]) {
            if ((await userCtxMenu.getByText(forbidden).count()) > 0) {
              throw new Error(`27 ${label} 用户消息右键菜单不应包含「${forbidden}」(#269)`);
            }
          }
          await wPage27.keyboard.press("Escape");
          await userCtxMenu.waitFor({ state: "detached", timeout: 3_000 }).catch(() => {});

          const astBubble = wPage27.locator('[data-message-role="assistant"]').first();
          await astBubble.click({ button: "right" });
          const astCtxMenu = wPage27.locator('div[role="menu"][aria-label="上下文菜单"]');
          await astCtxMenu.waitFor({ state: "visible", timeout: 5_000 });
          await astCtxMenu.getByText("复制回复内容", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
          for (const forbidden of ["重新生成回复", "从此处分叉新会话", "回退到此检查点", "撤销本回合"]) {
            if ((await astCtxMenu.getByText(forbidden).count()) > 0) {
              throw new Error(`27 ${label} Bot 回复右键菜单不应包含「${forbidden}」(#269)`);
            }
          }
          await wPage27.keyboard.press("Escape");
          await astCtxMenu.waitFor({ state: "detached", timeout: 3_000 }).catch(() => {});
        };

        await assertNoTurnMutationActionsInIm("Bot 私聊");

        await wPage27.getByRole("button", { name: "自定义", exact: true }).click();
        const memTextarea = wPage27.locator('[data-testid="customize-bot-memory-input"]');
        await memTextarea.waitFor({ state: "visible", timeout: 10_000 });
        await wPage27.waitForFunction(
          () => (document.querySelector('[data-testid="customize-bot-memory-input"]')?.value || "").includes("核心进展和风险"),
          undefined,
          { timeout: 10_000 }
        );
        await closeAnyModal(wPage27);

        // 3.5) 回到周报助手私聊验证在对话里叫停正在办理的事情（按钮停止 + 口头叫停）(#262)
        await wPage27.locator('[data-testid="sidebar-cloud-bots-section"]').getByText("周报助手").first().click();
        await wPage27.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === "周报助手",
          undefined,
          { timeout: 10_000 }
        );
        const countBeforeStop1 = await wPage27.locator('[data-message-role="assistant"]').count();
        await sendPrompt(wPage27, "[bot-slow-task:3800][bot-write:/e2e-should-not-exist-1.txt]");
        await wPage27.locator('[data-testid="composer-stop-btn"]').waitFor({ state: "visible", timeout: 10_000 });
        await wPage27.locator('[data-testid="composer-stop-btn"]').click();
        await wPage27.waitForFunction(
          (minCount) => {
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            return (
              msgs.length > minCount &&
              msgs.some((el) => (el.textContent || "").includes("好的，先停下了。"))
            );
          },
          countBeforeStop1,
          { timeout: 12_000 }
        );
        await wPage27.locator('[data-testid="bot-activity-status-bar"]').waitFor({ state: "detached", timeout: 5_000 }).catch(() => {});

        // 再发起一轮慢任务后直接口头输入「先停一下」叫停
        const stopAckCountBefore = await wPage27.evaluate(() =>
          Array.from(document.querySelectorAll('[data-message-role="assistant"]')).filter((el) =>
            (el.textContent || "").includes("好的，先停下了。")
          ).length
        );
        await sendPrompt(wPage27, "[bot-slow-task:3800][bot-write:/e2e-should-not-exist-2.txt]");
        await wPage27.locator('[data-testid="bot-activity-status-bar"]').waitFor({ state: "visible", timeout: 10_000 });
        await sendPrompt(wPage27, "先停一下");
        await wPage27.waitForFunction(
          (prevAckCount) => {
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            const ackCount = msgs.filter((el) => (el.textContent || "").includes("好的，先停下了。")).length;
            const barGone = !document.querySelector('[data-testid="bot-activity-status-bar"]');
            return ackCount > prevAckCount && barGone;
          },
          stopAckCountBefore,
          { timeout: 12_000 }
        );
        await wPage27.waitForTimeout(2_000);
        const stopAuditCheck = await wPage27.evaluate(() => {
          const allText = Array.from(document.querySelectorAll('[data-message-role="assistant"]'))
            .map((el) => el.textContent || "")
            .join("\n");
          return {
            hasStopAck: allText.includes("好的，先停下了。"),
            hasLateResult: allText.includes("已写入") || allText.includes("已完成任务处理"),
            hasResidentStatus: allText.includes("已唤醒") || allText.includes("已停止")
          };
        });
        if (!stopAuditCheck.hasStopAck || stopAuditCheck.hasLateResult || stopAuditCheck.hasResidentStatus) {
          throw new Error(`27 Bot 对话叫停断言失败: ${JSON.stringify(stopAuditCheck)}`);
        }
        const stopBotScreenshot = await snap(wPage27, "27c-cloud-bot-stop-confirm.png");

        // 4) 发起群聊 -> @ 点名名单 -> 非阻塞拍板短卡片（收起不等于答复 & 不锁输入栏）-> 口头例行任务
        await wPage27.locator('[data-testid="sidebar-cloud-im-create-btn"]').click();
        await wPage27.locator('[data-testid="sidebar-create-group-item"]').click();
        await wPage27.locator('[data-testid="create-group-title-input"]').fill("版本发布协同群");
        await wPage27.locator('[data-testid="create-group-dialog-form"] input[type="checkbox"]').first().check();
        await wPage27.locator('[data-testid="create-group-submit-btn"]').click();

        await wPage27.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === "版本发布协同群",
          undefined,
          { timeout: 15_000 }
        );
        await assertNoWorkbenchChromeInIm("群聊");
        await assertImComposerChrome("群聊");
        const sessionsList27 = await rpcCloud27("session.list");
        const grp27 = sessionsList27.find((s) => s.kind === "group" && s.title === "版本发布协同群");
        if (grp27) createdSessionIds27.push(grp27.id);

        // 验证按需打开的成员名单只显示名字与头像
        await wPage27.locator('[data-testid="header-group-members-btn"]').click();
        await wPage27.locator('[data-testid="group-members-popover"]').waitFor({ state: "visible", timeout: 5_000 });
        await wPage27.locator('[data-testid="header-group-members-btn"]').click();

        // 验证输入 @ 弹出跟聊天一样的成员名单
        const composerInput27 = wPage27.locator('[data-testid="composer-input"]');
        await composerInput27.click();
        await composerInput27.fill("@");
        await wPage27.locator('[data-testid="group-mention-menu"]').waitFor({ state: "visible", timeout: 5_000 });
        await wPage27.locator('[data-testid="group-mention-option-周报助手"]').click();
        await sendPrompt(wPage27, "@周报助手 [need-decision] 对外群发版本发布公告");

        const decisionRegion = wPage27.locator('[data-testid="bot-decision-cards-region"]');
        await decisionRegion.waitFor({ state: "visible", timeout: 15_000 });
        await assertNoTurnMutationActionsInIm("群聊");
        const screenshotGroup = await snap(wPage27, "27b-cloud-group-and-decision-card.png");

        // 关掉卡片不等于答复，且不锁输入栏，继续口头约定每日例行任务
        await decisionRegion.locator('button[aria-label="关掉卡片"]').first().click();
        await wPage27.locator('[data-testid="bot-decision-dismissed-bar"]').waitFor({ state: "visible", timeout: 5_000 });

        const countBeforeRoutine27 = await wPage27.locator('[data-message-role="assistant"]').count();
        await sendPrompt(wPage27, "@周报助手 每天早上 9 点帮我检查发布状态");
        await wPage27.waitForFunction(
          (prevCount) => {
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            return (
              msgs.length > prevCount &&
              msgs.some((el) => (el.textContent || "").includes("记下")) &&
              !document.querySelector('[data-testid="bot-activity-status-bar"]')
            );
          },
          countBeforeRoutine27,
          { timeout: 15_000 }
        );

        let matchedRoutine27 = null;
        const routineDeadline27 = Date.now() + 10_000;
        while (Date.now() < routineDeadline27) {
          const routines27 = await rpcCloud27("routine.list");
          matchedRoutine27 = routines27.find((r) => r.botId === createdBot.id) || null;
          if (matchedRoutine27) break;
          await wPage27.waitForTimeout(200);
        }
        if (!matchedRoutine27) {
          throw new Error("27 口头约定的定时任务未进入现有例行任务列表");
        }
        createdRoutineIds27.push(matchedRoutine27.id);

        // 重新展开短卡片并点击同意
        const countBeforeApprove27 = await wPage27.locator('[data-message-role="assistant"]').count();
        await wPage27.locator('[data-testid="bot-decision-reopen-btn"]').click();
        await decisionRegion.locator('button:has-text("同意")').first().click();
        await wPage27.waitForFunction(
          (prevCount) => {
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            return (
              msgs.length > prevCount &&
              msgs.some((el) => (el.textContent || "").includes("同意")) &&
              !document.querySelector('[data-testid="bot-activity-status-bar"]')
            );
          },
          countBeforeApprove27,
          { timeout: 15_000 }
        );

        // 5) 在原对话里口头取消刚约定的每日例行任务：只回一句短确认、不跳转设置页、不弹 Toast、Routine 停用
        const msgCountBeforeCancel27 = await wPage27.locator('[data-message-role="assistant"]').count();
        await sendPrompt(wPage27, "@周报助手 每天早上 9 点那个检查取消吧");
        await wPage27.waitForFunction(
          (minCount) => {
            const nodes = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            return (
              nodes.length > minCount &&
              nodes.slice(minCount).some((el) => (el.textContent || "").includes("已取消"))
            );
          },
          msgCountBeforeCancel27,
          { timeout: 15_000 }
        );
        const routinesOpenAfterCancel27 = await wPage27.locator('[role="dialog"]').count();
        const toastCountAfterCancel27 = await wPage27.locator('[data-testid="workbench-toast"]').count();
        if (routinesOpenAfterCancel27 > 0 || toastCountAfterCancel27 > 0) {
          throw new Error(
            `27 口头取消不应跳转弹窗或弹 Toast (dialogs=${routinesOpenAfterCancel27}, toasts=${toastCountAfterCancel27})`
          );
        }
        const routinesAfterCancel27 = await rpcCloud27("routine.list");
        const cancelledRoutine27 = routinesAfterCancel27.find((r) => r.id === matchedRoutine27.id);
        if (!cancelledRoutine27 || cancelledRoutine27.enabled !== false) {
          throw new Error(
            `27 口头取消后例行任务未停用: ${JSON.stringify(cancelledRoutine27)}`
          );
        }
        const screenshotCancel = await snap(wPage27, "27c-cloud-verbal-routine-cancel.png");

        const telemetry = await collectDomTelemetry(wPage27);
        if (
          telemetry.horizontalOverflowPx > 0 ||
          telemetry.unlabeledVisibleButtonsCount > 0 ||
          !telemetry.composerVisible ||
          !telemetry.composerUnobstructed
        ) {
          throw new Error(`27 Web 云端 Bot 与群聊遥测异常: ${JSON.stringify(telemetry)}`);
        }

        // 6) 验证侧栏右键 Bot 私聊与群聊不出现「移动到分组」及服务端拒绝将 IM 会话移入会话分组 (#270)
        const assertNoGroupMenuInImSidebar = async (sessionId, label) => {
          const row = wPage27.locator(`[data-session-id="${sessionId}"]`);
          await row.waitFor({ state: "visible", timeout: 5_000 });
          await row.click({ button: "right" });
          const ctxMenu = wPage27.locator('div[role="menu"][aria-label="上下文菜单"]');
          await ctxMenu.waitFor({ state: "visible", timeout: 5_000 });
          await ctxMenu.getByText("重命名", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
          if ((await ctxMenu.getByText("移动到分组").count()) > 0 || (await ctxMenu.getByText("+ 新建分组...").count()) > 0) {
            throw new Error(`27 ${label} 侧栏右键菜单不应包含「移动到分组」或「+ 新建分组...」(#270)`);
          }
          await wPage27.keyboard.press("Escape");
          await ctxMenu.waitFor({ state: "detached", timeout: 3_000 }).catch(() => {});
        };
        await assertNoGroupMenuInImSidebar(createdBot.dmSessionId, "Bot 私聊");
        if (grp27) {
          await assertNoGroupMenuInImSidebar(grp27.id, "群聊");
        }
        const tempSessionGroup27 = await rpcCloud27(
          "sessionGroup.create",
          { name: "E2E分组隔离验证" },
          "27-create-temp-group"
        );
        try {
          for (const imSid of [createdBot.dmSessionId, ...(grp27 ? [grp27.id] : [])]) {
            let rejected = false;
            try {
              await rpcCloud27(
                "session.update",
                { sessionId: imSid, groupId: tempSessionGroup27.id },
                "27-reject-im-group"
              );
            } catch {
              rejected = true;
            }
            if (!rejected) {
              throw new Error(`27 服务端未拒绝将 IM 会话 ${imSid} 移入会话分组 (#270)`);
            }
          }
        } finally {
          await rpcCloud27(
            "sessionGroup.delete",
            { groupId: tempSessionGroup27.id },
            "27-clean-temp-group"
          ).catch(() => {});
        }

        // 7) 从群聊切回新建普通对话，确认右侧工作台检查器正常恢复 (#264)
        await wPage27.locator('aside[aria-label="左侧导航栏"]').getByRole("button", { name: "新建对话", exact: true }).click();
        await wPage27.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 10_000 });

        return {
          screenshots: [screenshotDm, stopBotScreenshot, screenshotGroup, screenshotCancel],
          stopBotScreenshot,
          telemetry,
          botId: createdBot.id,
          groupSessionId: grp27?.id,
          routineId: matchedRoutine27.id
        };
      } finally {
        if (desktopCtx27) await desktopCtx27.close().catch(() => {});
        if (webCtx27) await webCtx27.close().catch(() => {});
        if (cloudSettingsPatched27 && origCloudSettings27?.activeModelId !== undefined) {
          await rpcCloud27(
            "settings.update",
            { activeModelId: origCloudSettings27.activeModelId },
            "27-restore-cloud-mock"
          ).catch(() => {});
        }
        for (const rId of createdRoutineIds27) {
          await rpcCloud27("routine.delete", { id: rId }, "27-clean-rtn").catch(() => {});
        }
        for (const sId of createdSessionIds27) {
          await rpcCloud27("session.delete", { sessionId: sId }, "27-clean-sess").catch(() => {});
        }
        for (const bId of createdBotIds27) {
          await rpcCloud27("bot.delete", { botId: bId }, "27-clean-bot").catch(() => {});
        }
      }
    });

    // 校验 harness-server /health
    const serverHealthRes = await fetch(`${serverUrl}/health`);
    const serverHealth = serverHealthRes.ok ? await serverHealthRes.json() : { ok: false, status: serverHealthRes.status };

    const failedScenarios = scenarios.filter((s) => !s.ok);
    const uxWarnings = [];
    for (const s of scenarios) {
      const t = s.telemetry || s.loginTelemetry || s.overviewTelemetry;
      if (!t) continue;
      if (t.horizontalOverflowPx > 0) {
        uxWarnings.push(`${s.name}: 检测到水平溢出 ${t.horizontalOverflowPx}px`);
      }
      if (!s.isPortalView) {
        if (t.mainWidthPx > 0 && t.mainWidthPx < 360) {
          uxWarnings.push(`${s.name}: 主工作区宽度过窄 (${t.mainWidthPx}px)`);
        }
        if (!t.conversationVisible || t.conversationWidthPx < 420) {
          uxWarnings.push(`${s.name}: 实际主对话区不可见或宽度不足 (${t.conversationWidthPx}px)`);
        }
        if (!t.composerVisible || !t.composerUnobstructed) {
          uxWarnings.push(`${s.name}: Composer 不可见或被辅助面板遮挡`);
        }
      }
      if (t.unlabeledVisibleButtonsCount > 0) {
        uxWarnings.push(`${s.name}: 存在 ${t.unlabeledVisibleButtonsCount} 个缺少文字/aria-label/title 的可见按钮`);
      }
      if (t.clippedLongLinePreCount > 0) {
        uxWarnings.push(
          `${s.name}: 存在 ${t.clippedLongLinePreCount} 个长行被裁切且无可见横滑的代码块（缺少 .slim-scroll）: ${JSON.stringify(t.clippedLongLinePreSample)}`
        );
      }
    }

    const report = {
      ok:
        failedScenarios.length === 0 &&
        pageErrors.length === 0 &&
        consoleErrors.length === 0 &&
        failedRequests.length === 0 &&
        httpErrors.length === 0,
      timestamp: new Date().toISOString(),
      outDir,
      serverHealth,
      summary: {
        totalScenarios: scenarios.length,
        passedScenarios: scenarios.length - failedScenarios.length,
        failedScenarios: failedScenarios.length,
        consoleErrorsCount: consoleErrors.length,
        pageErrorsCount: pageErrors.length,
        failedRequestsCount: failedRequests.length,
        httpErrorsCount: httpErrors.length,
        uxWarningsCount: uxWarnings.length
      },
      uxWarnings,
      consoleErrors,
      pageErrors,
      failedRequests,
      httpErrors,
      scenarios
    };

    const reportFile = path.join(outDir, "e2e-result.json");
    fs.writeFileSync(reportFile, JSON.stringify(report, null, 2), "utf8");
    console.log(JSON.stringify({ reportFile, ok: report.ok, summary: report.summary, uxWarnings }, null, 2));
    if (!report.ok) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
