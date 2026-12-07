import { runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry } from "../helpers/dom-telemetry.mjs";
import { sendPrompt } from "../helpers/workbench-ui.mjs";

/**
 * 校验工作台展开态的统一几何边界、左侧边栏保护、禁止弹窗/全屏、零 Toast 与文案克制要求。
 * @author ding.shichen
 */
async function assertExpandedGeometryAndInvariants(page, options) {
  const { paneKey, paneSelector, isDesktop, expectedSidebarWidth } = options;

  const state = await page.evaluate(
    ({ key, selector, desktop }) => {
      const stage = document.querySelector('[data-testid="workbench-main-stage"]');
      const pane = document.querySelector(selector);
      const left = document.querySelector('aside[aria-label="左侧导航栏"]');
      const conv = document.querySelector('[data-testid="main-conversation-column"]');
      const composer = document.querySelector('[data-testid="composer-input"]');
      const toast = document.querySelector('[data-testid="workbench-toast"]');
      const modalBackdrop = document.querySelector('[data-modal-backdrop="true"]');
      const bodyText = document.body.textContent || "";

      const paneRect = pane?.getBoundingClientRect() ?? null;
      const leftRect = left?.getBoundingClientRect() ?? null;
      const convRect = conv?.getBoundingClientRect() ?? null;
      const composerRect = composer?.getBoundingClientRect() ?? null;

      const hitLeftCenter =
        leftRect && leftRect.width > 0 && leftRect.height > 0
          ? document.elementFromPoint(leftRect.left + leftRect.width / 2, leftRect.top + 80)
          : null;

      const visibleWindowControls = Array.from(
        document.querySelectorAll('[data-testid="desktop-window-controls"]')
      ).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });

      const windowControlsInsidePane =
        visibleWindowControls.length === 1 && pane
          ? pane.contains(visibleWindowControls[0])
          : false;

      return {
        stageExpandedPane: stage?.getAttribute("data-expanded-pane") ?? null,
        paneExpandedAttr: pane?.getAttribute("data-pane-expanded") ?? null,
        paneRect: paneRect
          ? {
              left: Math.round(paneRect.left),
              right: Math.round(paneRect.right),
              top: Math.round(paneRect.top),
              bottom: Math.round(paneRect.bottom),
              width: Math.round(paneRect.width),
              height: Math.round(paneRect.height)
            }
          : null,
        leftRect: leftRect
          ? {
              left: Math.round(leftRect.left),
              right: Math.round(leftRect.right),
              width: Math.round(leftRect.width),
              height: Math.round(leftRect.height)
            }
          : null,
        leftUnobstructed: Boolean(left && hitLeftCenter && (left === hitLeftCenter || left.contains(hitLeftCenter))),
        convWidth: convRect ? Math.round(convRect.width) : 0,
        convHeight: convRect ? Math.round(convRect.height) : 0,
        composerWidth: composerRect ? Math.round(composerRect.width) : 0,
        composerHeight: composerRect ? Math.round(composerRect.height) : 0,
        hasToast: Boolean(toast),
        hasModalBackdrop: Boolean(modalBackdrop),
        fullscreenElement: Boolean(document.fullscreenElement),
        fullscreenCalls: window.__thFullscreenCalls ?? 0,
        maximizeCalls: desktop ? (window.__desktopControlCalls?.maximize ?? 0) : 0,
        visibleWindowControlsCount: visibleWindowControls.length,
        windowControlsInsidePane,
        hasFullscreenCopy: bodyText.includes("全屏"),
        hasEscHintCopy: bodyText.includes("按 Esc 退出"),
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        horizontalOverflowPx: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)
      };
    },
    { key: paneKey, selector: paneSelector, desktop: isDesktop }
  );

  if (
    state.stageExpandedPane !== paneKey ||
    state.paneExpandedAttr !== "true" ||
    !state.paneRect ||
    !state.leftRect ||
    Math.abs(state.leftRect.width - expectedSidebarWidth) > 2 ||
    !state.leftUnobstructed ||
    Math.abs(state.paneRect.left - state.leftRect.right) > 2 ||
    Math.abs(state.paneRect.right - state.viewportWidth) > 2 ||
    state.paneRect.top > 2 ||
    Math.abs(state.paneRect.bottom - state.viewportHeight) > 2 ||
    state.convWidth > 0 ||
    state.convHeight > 0 ||
    state.composerWidth > 0 ||
    state.composerHeight > 0 ||
    state.hasToast ||
    state.hasModalBackdrop ||
    state.fullscreenElement ||
    state.fullscreenCalls !== 0 ||
    state.maximizeCalls !== 0 ||
    state.hasFullscreenCopy ||
    state.hasEscHintCopy ||
    state.horizontalOverflowPx > 0 ||
    (isDesktop && (state.visibleWindowControlsCount !== 1 || !state.windowControlsInsidePane))
  ) {
    throw new Error(`17 展开态几何或约束校验失败 (${paneKey}, desktop=${isDesktop}): ${JSON.stringify(state)}`);
  }

  return state;
}

/**
 * 校验退出展开后已还原为「左侧边栏 + 对话区 + 查看面（或无展开态）」，且无 Toast。
 * @author ding.shichen
 */
async function assertRestoredSplitState(page, paneKey, isDesktop) {
  const restored = await page.evaluate((desktop) => {
    const stage = document.querySelector('[data-testid="workbench-main-stage"]');
    const conv = document.querySelector('[data-testid="main-conversation-column"]');
    const composer = document.querySelector('[data-testid="composer-input"]');
    const toast = document.querySelector('[data-testid="workbench-toast"]');
    const convRect = conv?.getBoundingClientRect() ?? null;
    const composerRect = composer?.getBoundingClientRect() ?? null;
    return {
      stageExpandedPane: stage?.getAttribute("data-expanded-pane") ?? null,
      convWidth: convRect ? Math.round(convRect.width) : 0,
      composerWidth: composerRect ? Math.round(composerRect.width) : 0,
      hasToast: Boolean(toast),
      fullscreenCalls: window.__thFullscreenCalls ?? 0,
      maximizeCalls: desktop ? (window.__desktopControlCalls?.maximize ?? 0) : 0
    };
  }, isDesktop);

  if (
    restored.stageExpandedPane !== null ||
    restored.convWidth < 420 ||
    restored.composerWidth <= 0 ||
    restored.hasToast ||
    restored.fullscreenCalls !== 0 ||
    restored.maximizeCalls !== 0
  ) {
    throw new Error(`17 退出展开后恢复失败 (${paneKey}, desktop=${isDesktop}): ${JSON.stringify(restored)}`);
  }
}

/**
 * 在当前已准备了 Todo / WriteFile / Artifact 的工作台会话中，执行 Web 与 Desktop 共用的展开/退出回归套件。
 * @author ding.shichen
 */
async function verifyWorkbenchPaneExpandFlow(page, options) {
  const { isDesktop, previewUrl, secondSessionId, snap, screenshotName } = options;

  const leftSidebar = page.locator('aside[aria-label="左侧导航栏"]');
  await leftSidebar.waitFor({ state: "visible", timeout: 10_000 });
  const expectedSidebarWidth = await leftSidebar.evaluate((el) => Math.round(el.getBoundingClientRect().width));

  const ensureRightInspector = async () => {
    const inspector = page.locator('aside[aria-label="右侧检查器"]');
    if (!(await inspector.isVisible().catch(() => false))) {
      await page.locator('button[aria-label="展开右侧检查器"]').click();
      await inspector.waitFor({ state: "visible", timeout: 5_000 });
    }
  };

  // 1) 内置浏览器：展开（铺满主区域 + 保留地址/刷新/外部打开）、展开态收起与再展开左栏、顶栏退出
  await ensureRightInspector();
  await page.locator('button[title="打开/关闭内置浏览器 / noVNC"]').click();
  const browserPane = page.locator('[data-testid="browser-takeover-pane"]');
  await browserPane.waitFor({ state: "visible", timeout: 8_000 });
  await browserPane.locator('input[aria-label="浏览器地址"]').fill(previewUrl);
  await browserPane.locator('button[type="submit"]').click();
  await browserPane.locator('[data-testid="pane-expand-toggle-browser"]').click();
  await assertExpandedGeometryAndInvariants(page, {
    paneKey: "browser",
    paneSelector: '[data-testid="browser-takeover-pane"]',
    isDesktop,
    expectedSidebarWidth
  });
  const browserActionsOk = await browserPane.evaluate((el) => {
    const addr = el.querySelector('input[aria-label="浏览器地址"]');
    const reload = el.querySelector('button[aria-label="刷新页面"]');
    const external = el.querySelector('[data-testid="browser-open-external-btn"]');
    return Boolean(
      addr instanceof HTMLInputElement &&
        addr.offsetWidth > 0 &&
        reload &&
        external &&
        !external.hasAttribute("disabled")
    );
  });
  if (!browserActionsOk) {
    throw new Error(`17 浏览器展开态未保留地址/刷新/外部打开操作 (desktop=${isDesktop})`);
  }

  // 在展开态收起左侧边栏，确认面板宽度随之占满整个视口且左栏原有收起/重开按钮仍可用
  await page.locator('button[aria-label="收起左侧导航栏"]').click();
  await leftSidebar.waitFor({ state: "hidden", timeout: 5_000 });
  const collapsedExpandCheck = await page.evaluate(() => {
    const pane = document.querySelector('[data-testid="browser-takeover-pane"]');
    const r = pane?.getBoundingClientRect();
    return {
      left: r ? Math.round(r.left) : -1,
      right: r ? Math.round(r.right) : -1,
      vw: window.innerWidth
    };
  });
  if (collapsedExpandCheck.left > 2 || Math.abs(collapsedExpandCheck.right - collapsedExpandCheck.vw) > 2) {
    throw new Error(`17 展开态收起左侧边栏后未铺满视口: ${JSON.stringify(collapsedExpandCheck)}`);
  }
  await page.locator('[data-testid="expanded-pane-open-left-sidebar-btn"]').click();
  await leftSidebar.waitFor({ state: "visible", timeout: 5_000 });

  await browserPane.locator('[data-testid="pane-expand-toggle-browser"]').click();
  await assertRestoredSplitState(page, "browser", isDesktop);

  // 2) 执行分析：展开与 Esc 退出
  await ensureRightInspector();
  await page.locator('[data-testid="inspector-toggle-trace-btn"]').click();
  const tracePane = page.locator('[data-testid="trace-inspector-pane"]');
  await tracePane.waitFor({ state: "visible", timeout: 8_000 });
  await tracePane.locator('[data-testid="pane-expand-toggle-trace"]').click();
  await assertExpandedGeometryAndInvariants(page, {
    paneKey: "trace",
    paneSelector: '[data-testid="trace-inspector-pane"]',
    isDesktop,
    expectedSidebarWidth
  });
  await page.locator('[data-testid="trace-inspector-pane"] button[aria-label="刷新执行分析"]').waitFor({ state: "visible", timeout: 3_000 });
  await page.keyboard.press("Escape");
  await assertRestoredSplitState(page, "trace", isDesktop);

  // 3) Diff 审查：展开、顶栏保留模式切换、截图及 Esc 退出
  await ensureRightInspector();
  await page.locator('button[title="打开/关闭 Diff 审查"]').click();
  const diffPane = page.locator('section[aria-label="Diff 审查"]');
  await diffPane.waitFor({ state: "visible", timeout: 8_000 });
  await diffPane.locator('[data-testid="pane-expand-toggle-diff"]').click();
  await assertExpandedGeometryAndInvariants(page, {
    paneKey: "diff",
    paneSelector: 'section[aria-label="Diff 审查"]',
    isDesktop,
    expectedSidebarWidth
  });
  await diffPane.locator('button:has-text("并排")').waitFor({ state: "visible", timeout: 3_000 });
  const expandedShot = await snap(page, screenshotName);
  await page.keyboard.press("Escape");
  await assertRestoredSplitState(page, "diff", isDesktop);

  // 4) 终端：展开后铺满、保留新建与清空、顶栏退出
  await ensureRightInspector();
  await page.locator('button[title="打开/关闭终端 (Ctrl+`)"]').click();
  const termPane = page.locator('section[aria-label="终端"]');
  await termPane.waitFor({ state: "visible", timeout: 8_000 });
  await termPane.locator('[data-testid="pane-expand-toggle-terminal"]').click();
  await assertExpandedGeometryAndInvariants(page, {
    paneKey: "terminal",
    paneSelector: 'section[aria-label="终端"]',
    isDesktop,
    expectedSidebarWidth
  });
  if ((await termPane.locator('[role="separator"]').count()) !== 0) {
    throw new Error("17 终端展开态不应显示高度拖拽条");
  }
  await termPane.locator('button[aria-label="新建终端"]').waitFor({ state: "visible", timeout: 3_000 });
  await termPane.locator('button[aria-label="清空终端"]').waitFor({ state: "visible", timeout: 3_000 });
  await termPane.locator('[data-testid="pane-expand-toggle-terminal"]').click();
  await assertRestoredSplitState(page, "terminal", isDesktop);
  await termPane.locator('button[aria-label="关闭终端"]').click();
  await termPane.waitFor({ state: "hidden", timeout: 5_000 });

  // 5) 文件查看（居中弹窗 -> 主区域展开 -> 顶栏退回居中弹窗 -> Esc 退回居中弹窗）
  await ensureRightInspector();
  await page.locator('button[title="打开/关闭文件浏览"]').click();
  const filesPane = page.locator('section[aria-label="文件浏览"]');
  await filesPane.waitFor({ state: "visible", timeout: 8_000 });
  await filesPane.locator('button:has-text("expand-421.md")').first().click();
  await filesPane.locator('[data-testid="file-tree-preview-expand-btn"]').click();
  const fileModal = page.locator('[data-testid="file-preview-modal"]');
  await fileModal.waitFor({ state: "visible", timeout: 8_000 });
  await page.locator('[data-modal-backdrop="true"]').waitFor({ state: "visible", timeout: 5_000 });

  await page.locator('[data-testid="pane-expand-toggle-file"]').click();
  await assertExpandedGeometryAndInvariants(page, {
    paneKey: "file",
    paneSelector: '[data-testid="file-preview-modal"]',
    isDesktop,
    expectedSidebarWidth
  });
  await page.locator('[data-testid="file-preview-expanded-header"] [data-testid="file-preview-mode-source"]').waitFor({
    state: "visible",
    timeout: 3_000
  });
  await page.locator('[data-testid="pane-expand-toggle-file"]').click();
  await page.locator('[data-modal-backdrop="true"]').waitFor({ state: "visible", timeout: 5_000 });

  // 再展开并用 Esc 退回弹窗
  await page.locator('[data-testid="pane-expand-toggle-file"]').click();
  await page.locator('[data-modal-backdrop="true"]').waitFor({ state: "hidden", timeout: 5_000 });
  await page.keyboard.press("Escape");
  await page.locator('[data-modal-backdrop="true"]').waitFor({ state: "visible", timeout: 5_000 });
  await page.locator('button[aria-label="关闭弹窗"]').click();
  await fileModal.waitFor({ state: "hidden", timeout: 5_000 });
  await filesPane.locator('button[aria-label="关闭文件浏览"]').click();
  await filesPane.waitFor({ state: "hidden", timeout: 5_000 });

  // 6) 产物预览：展开后切到另一会话，确认自动退出展开态
  await page.locator('[data-pill-kind="artifact"]').first().click();
  const artPane = page.locator('section[aria-label="产物预览"]');
  await artPane.waitFor({ state: "visible", timeout: 8_000 });
  await artPane.locator('[data-testid="pane-expand-toggle-artifact"]').click();
  await assertExpandedGeometryAndInvariants(page, {
    paneKey: "artifact",
    paneSelector: 'section[aria-label="产物预览"]',
    isDesktop,
    expectedSidebarWidth
  });
  await leftSidebar.locator(`[data-session-id="${secondSessionId}"] button`).first().click();
  await page.waitForTimeout(350);
  await assertRestoredSplitState(page, "artifact-switch-session", isDesktop);

  return expandedShot;
}

/**
 * 工作台右侧查看面统一展开与退出（Web + Desktop + Bot 资料库预览）（44）。
 * @author ding.shichen
 */
export async function runPaneExpandLayoutScenarios(ctx) {
  const {
    webUrl,
    desktopUrl,
    serverUrl,
    controlPlaneUrl,
    browser,
    scenarios,
    attachListeners,
    snap,
    e2eCredentials,
    e2eAuth
  } = ctx;

  await runScenario(scenarios, "44-pane-expand-web-desktop-and-im-library", async () => {
    const rpcCloud44 = async (method, params = {}, id = `44-${method}`) => {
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
        throw new Error(`44 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
      }
      return json.result;
    };

    const rpcLocal44 = async (method, params = {}, id = `44-local-${method}`) => {
      const res = await fetch(`${serverUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
      const json = await res.json();
      if (json.error) {
        throw new Error(`44 Local RPC ${method} 失败: ${JSON.stringify(json.error)}`);
      }
      return json.result;
    };

    let webCtx44 = null;
    let desktopCtx44 = null;
    const createdCloudSessions = [];
    const createdLocalSessions = [];
    const createdBotIds = [];

    try {
      // ===== Part A: Web 端工作台 6 大查看面 + Bot 资料库预览 =====
      const sWebA = await rpcCloud44("session.create", { title: "展开验证会话 A" }, "44-web-sess-a");
      const sWebB = await rpcCloud44("session.create", { title: "展开验证会话 B" }, "44-web-sess-b");
      createdCloudSessions.push(sWebA.id, sWebB.id);

      webCtx44 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await webCtx44.addInitScript(() => {
        window.__thFullscreenCalls = 0;
        const orig = Element.prototype.requestFullscreen;
        Element.prototype.requestFullscreen = function (...args) {
          window.__thFullscreenCalls += 1;
          return orig ? orig.apply(this, args) : Promise.resolve();
        };
      });
      const wPage = await webCtx44.newPage();
      attachListeners(wPage, "web-44-expand");
      await wPage.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await wPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
      const [wPopup] = await Promise.all([
        webCtx44.waitForEvent("page", { timeout: 15_000 }),
        wPage.locator('[data-testid="sso-browser-login-btn"]').click()
      ]);
      await wPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
      await wPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
      await wPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
      await wPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
      await wPopup.locator('button[type="submit"]').click();

      const wSidebar = wPage.locator('aside[aria-label="左侧导航栏"]');
      await wSidebar.waitFor({ state: "visible", timeout: 20_000 });
      await wSidebar.locator(`[data-session-id="${sWebA.id}"] button`).first().click();

      await sendPrompt(wPage, "[write:/expand-421.md] # 展开检查\n\n第一行内容");
      await wPage.locator('[data-pill-kind="diff"]').first().waitFor({ state: "visible", timeout: 15_000 });
      await sendPrompt(wPage, "[artifact] Produce architecture overview artifact");
      await wPage.locator('[data-pill-kind="artifact"]').first().waitFor({ state: "visible", timeout: 15_000 });

      const webExpandedShot = await verifyWorkbenchPaneExpandFlow(wPage, {
        isDesktop: false,
        previewUrl: `${controlPlaneUrl}/health`,
        secondSessionId: sWebB.id,
        snap,
        screenshotName: "44a-web-diff-expanded.png"
      });
      const webTelemetry = await collectDomTelemetry(wPage);

      // Part A.2: Bot 私聊资料库预览走同一套展开与退出
      const createdBot = await rpcCloud44(
        "bot.create",
        { name: "资料展开助手", instructions: "验证资料库预览统一展开" },
        "44-create-bot"
      );
      createdBotIds.push(createdBot.bot.id);
      const imSessId = createdBot.bot.dmSessionId;

      await wPage.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
      await wSidebar.waitFor({ state: "visible", timeout: 15_000 });
      await wSidebar.locator(`[data-session-id="${imSessId}"] button`).first().click();
      const imPanel = wPage.locator('[data-testid="im-right-panel"]');
      await imPanel.waitFor({ state: "visible", timeout: 10_000 });
      await imPanel.locator('[data-testid="im-right-tab-library"]').click();
      await sendPrompt(wPage, "[bot-artifact:html:资料库展开看板]");
      await wPage.waitForFunction(
        () => (document.querySelector('[data-testid="im-library-list"]')?.textContent || "").includes("资料库展开看板"),
        undefined,
        { timeout: 15_000 }
      );
      await imPanel.locator('[data-testid="im-library-item"]').filter({ hasText: "资料库展开看板" }).first().click();
      await imPanel.locator('[data-testid="im-library-artifact-preview"]').waitFor({ state: "visible", timeout: 5_000 });

      const expectedImLeftWidth = await wSidebar.evaluate((el) => Math.round(el.getBoundingClientRect().width));
      await imPanel.locator('[data-testid="pane-expand-toggle-im-library"]').click();
      await assertExpandedGeometryAndInvariants(wPage, {
        paneKey: "im-library",
        paneSelector: '[data-testid="im-right-panel"]',
        isDesktop: false,
        expectedSidebarWidth: expectedImLeftWidth
      });
      if ((await wPage.locator('[data-testid="im-right-panel-header"]').count()) !== 0) {
        throw new Error("17 资料库预览展开态不应保留右侧栏页签头部");
      }
      await imPanel.locator('[data-testid="im-library-preview-back-btn"]').waitFor({ state: "visible", timeout: 3_000 });
      await imPanel.locator('[data-testid="im-library-preview-forward-btn"]').waitFor({ state: "visible", timeout: 3_000 });
      const imExpandedShot = await snap(wPage, "44c-web-im-library-expanded.png");

      // Esc 仅退出展开，仍停留在资料库预览
      await wPage.keyboard.press("Escape");
      await imPanel.locator('[data-testid="im-library-artifact-preview"]').waitFor({ state: "visible", timeout: 5_000 });
      await imPanel.locator('[data-testid="im-right-panel-header"]').waitFor({ state: "visible", timeout: 5_000 });

      // 再展开后切换会话，自动退出展开
      await imPanel.locator('[data-testid="pane-expand-toggle-im-library"]').click();
      await wSidebar.locator(`[data-session-id="${sWebA.id}"] button`).first().click();
      await wPage.waitForTimeout(350);
      await assertRestoredSplitState(wPage, "im-library-switch-session", false);

      await webCtx44.close();
      webCtx44 = null;

      // ===== Part B: Desktop 端同一套断言 + 窗口控制唯一性 =====
      const sDeskA = await rpcLocal44("session.create", { title: "桌面展开验证 A" }, "44-desk-sess-a");
      const sDeskB = await rpcLocal44("session.create", { title: "桌面展开验证 B" }, "44-desk-sess-b");
      createdLocalSessions.push(sDeskA.id, sDeskB.id);

      desktopCtx44 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await desktopCtx44.addInitScript((daemonUrl) => {
        const storageKey = "desktop-e2e-cc-auth-44";
        window.__thFullscreenCalls = 0;
        const orig = Element.prototype.requestFullscreen;
        Element.prototype.requestFullscreen = function (...args) {
          window.__thFullscreenCalls += 1;
          return orig ? orig.apply(this, args) : Promise.resolve();
        };
        window.__desktopControlCalls = { minimize: 0, maximize: 0, close: 0 };
        window.__DESKTOP_TEST_BRIDGE__ = {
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

      const dPage = await desktopCtx44.newPage();
      attachListeners(dPage, "desktop-44-expand");
      await dPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await dPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
      const [dPopup] = await Promise.all([
        desktopCtx44.waitForEvent("page", { timeout: 15_000 }),
        dPage.locator('[data-testid="sso-browser-login-btn"]').click()
      ]);
      await dPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
      await dPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
      await dPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
      await dPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
      await dPopup.locator('button[type="submit"]').click();

      const dSidebar = dPage.locator('aside[aria-label="左侧导航栏"]');
      await dSidebar.waitFor({ state: "visible", timeout: 20_000 });
      await dSidebar.locator(`[data-session-id="${sDeskA.id}"] button`).first().click();

      await sendPrompt(dPage, "[write:/expand-421.md] # 桌面端展开检查\n\n第一行内容");
      await dPage.locator('[data-pill-kind="diff"]').first().waitFor({ state: "visible", timeout: 15_000 });
      await sendPrompt(dPage, "[artifact] Produce architecture overview artifact");
      await dPage.locator('[data-pill-kind="artifact"]').first().waitFor({ state: "visible", timeout: 15_000 });

      const desktopExpandedShot = await verifyWorkbenchPaneExpandFlow(dPage, {
        isDesktop: true,
        previewUrl: `${serverUrl}/health`,
        secondSessionId: sDeskB.id,
        snap,
        screenshotName: "44b-desktop-diff-expanded.png"
      });
      const desktopTelemetry = await collectDomTelemetry(dPage);

      // Part B.2: Desktop 切入云端后验证 Bot 资料库预览同套展开与窗口控制
      await dPage.locator('[data-testid="session-source-cloud-btn"]').click();
      await dPage.locator('[data-testid="session-source-cloud-btn"][aria-selected="true"]').waitFor({
        state: "visible",
        timeout: 15_000
      });
      try {
        const reopenSidebarBtn = dPage.locator('button[aria-label="展开左侧导航栏"]');
        if (
          !(await dSidebar.isVisible().catch(() => false)) &&
          (await reopenSidebarBtn.isVisible().catch(() => false))
        ) {
          await reopenSidebarBtn.click();
        }
        await dSidebar.locator('[data-testid="sidebar-cloud-bots-section"]').waitFor({
          state: "visible",
          timeout: 15_000
        });
        const botsExpandBtn = dSidebar.locator('[data-testid="sidebar-bots-expand-btn"]');
        const targetBotRow = dSidebar.locator(`[data-session-id="${imSessId}"]`);
        if (
          !(await targetBotRow.isVisible().catch(() => false)) &&
          (await botsExpandBtn.isVisible().catch(() => false))
        ) {
          await botsExpandBtn.click();
        }
        await targetBotRow.waitFor({ state: "visible", timeout: 15_000 });
      } catch (err) {
        const failShot = await snap(dPage, "44-desktop-cloud-fail.png").catch(() => null);
        const diag = await dPage.evaluate((targetSid) => {
          const sidebarEl = document.querySelector('aside[aria-label="左侧导航栏"]');
          const sessionIds = Array.from(sidebarEl?.querySelectorAll("[data-session-id]") ?? []).map((el) =>
            el.getAttribute("data-session-id")
          );
          const syncBar = document.querySelector('[data-testid="sidebar-cloud-sync-bar"]');
          return {
            targetSid,
            hostLabel: document.querySelector('[data-testid="environment-host-label"]')?.textContent?.trim() ?? null,
            cloudBtnSelected: document
              .querySelector('[data-testid="session-source-cloud-btn"]')
              ?.getAttribute("aria-selected"),
            cloudBtnDisabled: document
              .querySelector('[data-testid="session-source-cloud-btn"]')
              ?.hasAttribute("disabled"),
            syncStatus: syncBar?.getAttribute("data-sync-status") ?? null,
            syncText: syncBar?.textContent?.trim() ?? null,
            syncTitle: syncBar?.getAttribute("title") ?? null,
            botsSectionVisible: Boolean(sidebarEl?.querySelector('[data-testid="sidebar-cloud-bots-section"]')),
            botsExpandBtnVisible: Boolean(sidebarEl?.querySelector('[data-testid="sidebar-bots-expand-btn"]')),
            sessionIds,
            sidebarText: (sidebarEl?.textContent ?? "").slice(0, 400)
          };
        }, imSessId);
        throw new Error(
          `44 Part B.2 等待云端 Bot 会话失败 (${failShot ?? "no-shot"}): ${err instanceof Error ? err.message : String(err)} | diag=${JSON.stringify(diag)}`
        );
      }
      await dSidebar.locator(`[data-session-id="${imSessId}"] button`).first().click();
      const dImPanel = dPage.locator('[data-testid="im-right-panel"]');
      await dImPanel.waitFor({ state: "visible", timeout: 10_000 });
      await dImPanel.locator('[data-testid="im-right-tab-library"]').click();
      await dImPanel.locator('[data-testid="im-library-item"]').filter({ hasText: "资料库展开看板" }).first().click();
      await dImPanel.locator('[data-testid="im-library-artifact-preview"]').waitFor({ state: "visible", timeout: 8_000 });
      const dImLeftWidth = await dSidebar.evaluate((el) => Math.round(el.getBoundingClientRect().width));
      await dImPanel.locator('[data-testid="pane-expand-toggle-im-library"]').click();
      await assertExpandedGeometryAndInvariants(dPage, {
        paneKey: "im-library",
        paneSelector: '[data-testid="im-right-panel"]',
        isDesktop: true,
        expectedSidebarWidth: dImLeftWidth
      });
      const desktopImExpandedShot = await snap(dPage, "44d-desktop-im-library-expanded.png");
      await dPage.keyboard.press("Escape");
      await dImPanel.locator('[data-testid="im-library-artifact-preview"]').waitFor({ state: "visible", timeout: 5_000 });
      await dImPanel.locator('[data-testid="im-right-panel-header"]').waitFor({ state: "visible", timeout: 5_000 });

      return {
        webExpandedShot,
        desktopExpandedShot,
        imExpandedShot,
        desktopImExpandedShot,
        telemetry: desktopTelemetry,
        webTelemetry
      };
    } finally {
      if (webCtx44) await webCtx44.close().catch(() => {});
      if (desktopCtx44) await desktopCtx44.close().catch(() => {});
      for (const sid of createdCloudSessions) {
        await rpcCloud44("session.delete", { sessionId: sid }, "44-clean-cloud-sess").catch(() => {});
      }
      for (const sid of createdLocalSessions) {
        await rpcLocal44("session.delete", { sessionId: sid }, "44-clean-local-sess").catch(() => {});
      }
      for (const botId of createdBotIds) {
        await rpcCloud44("bot.delete", { botId }, "44-clean-bot").catch(() => {});
      }
    }
  });
}
