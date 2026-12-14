/**
 * DOM 布局、溢出、长行代码块滚动、Toast 安全区与浮动 Todo 遥测断言工具。
 * @author ding.shichen
 */
export async function collectDomTelemetry(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const body = document.body;
    const bodyStyle = getComputedStyle(body);
    const main = document.querySelector("main");
    const mainRect = main ? main.getBoundingClientRect() : null;
    const conversation = document.querySelector('[data-testid="main-conversation-column"]');
    const conversationRect = conversation ? conversation.getBoundingClientRect() : null;
    const composer = document.querySelector(
      '[data-testid="composer-input"], textarea[placeholder="输入消息..."]'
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
export async function assertLongLinePresScrollable(page, contextLabel) {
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
export async function assertToastSafeArea(page, contextLabel) {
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


export async function assertDiffHeaderSingleLine(page, contextLabel) {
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


export async function assertLiveTodoVisibleAfterScroll(page) {
  const telemetry = await page.evaluate(() => {
    const plan = document.querySelector('[data-testid="inline-todo-card"]');
    const viewport = plan?.closest(".overflow-y-auto");
    if (!(viewport instanceof HTMLElement) || !(plan instanceof HTMLElement)) {
      return { found: false, scrollable: false, fullyVisible: false, planCount: 0 };
    }
    plan.scrollIntoView({ block: "center" });
    const rect = plan.getBoundingClientRect();
    const parent = viewport.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(plan);
    const textRects = Array.from(range.getClientRects());
    const sample = document.elementFromPoint(rect.left + rect.width / 2, rect.top + 12);
    return {
      found: true,
      scrollable: viewport.scrollHeight >= viewport.clientHeight,
      fullyVisible: rect.top >= parent.top - 1 && rect.bottom <= parent.bottom + 1,
      topmostVisible: sample !== null && (plan === sample || plan.contains(sample)),
      planCount: document.querySelectorAll('[data-testid="inline-todo-card"]').length,
      textHeight: textRects.reduce((max, item) => Math.max(max, item.bottom), rect.top) - rect.top
    };
  });
  if (!telemetry.found || !telemetry.fullyVisible || !telemetry.topmostVisible || telemetry.planCount < 1) {
    throw new Error(`滚动定位后内联待办清单不可见或被遮挡: ${JSON.stringify(telemetry)}`);
  }
  return telemetry;
}


export async function assertLiveTodoDocked(page) {
  const card = page.locator('[data-testid="inline-todo-card"]').first();
  await card.waitFor({ state: "visible", timeout: 15_000 });
  const telemetry = await card.evaluate((el) => {
    const text = el.textContent || "";
    const toggleBtn = el.querySelector("button");
    return {
      insideMessageViewport: Boolean(el.closest(".overflow-y-auto")),
      insideAssistantTimeline: Boolean(el.closest('[data-testid="assistant-timeline-segments"]')),
      noBottomDockedStrip: document.querySelector("[data-live-todo-container]") === null,
      hasProgress: /\d+\/\d+/.test(text),
      hasForbiddenHeading: text.includes("实时执行计划"),
      minimalHeaderOnly: Boolean(toggleBtn && (toggleBtn.textContent || "").includes("待办清单")),
      collapsedWhenSettled: el.querySelector("[data-todo-list]") === null
    };
  });
  if (
    !telemetry.insideMessageViewport ||
    !telemetry.insideAssistantTimeline ||
    !telemetry.noBottomDockedStrip ||
    !telemetry.hasProgress ||
    telemetry.hasForbiddenHeading ||
    !telemetry.minimalHeaderOnly
  ) {
    throw new Error(`内联待办清单未按预期嵌入消息内容区或出现冗余标题: ${JSON.stringify(telemetry)}`);
  }
  if (telemetry.collapsedWhenSettled) {
    await card.getByRole("button", { name: "展开待办清单" }).click();
    await card.locator("[data-todo-list]").waitFor({ state: "visible", timeout: 5_000 });
    await card.getByRole("button", { name: "收起待办清单" }).click();
    await card.locator("[data-todo-list]").waitFor({ state: "hidden", timeout: 5_000 });
  } else {
    await card.getByRole("button", { name: "收起待办清单" }).click();
    await card.locator("[data-todo-list]").waitFor({ state: "hidden", timeout: 5_000 });
    await card.getByRole("button", { name: "展开待办清单" }).click();
    await card.locator("[data-todo-list]").waitFor({ state: "visible", timeout: 5_000 });
  }
  return telemetry;
}
