import { runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry, assertLiveTodoVisibleAfterScroll, assertLiveTodoDocked } from "../helpers/dom-telemetry.mjs";
import { selectCustomOption, readCustomOptions, setWorkbenchTheme, sendPrompt, assertScopedMessagePills } from "../helpers/workbench-ui.mjs";

/**
 * Desktop 渲染器外壳、云端/本地切态、右键菜单、无边框窗口控制与面板互斥场景（11 ~ 14）。
 * @author ding.shichen
 */
export async function runDesktopShellAndWindowScenarios(ctx) {
  const { desktopUrl, serverUrl, controlPlaneUrl, browser, scenarios, attachListeners, snap, context, page, e2eCredentials, e2eAuth } = ctx;
    // 11. Desktop 渲染器界面校验（1440x900，注入桌面外壳桥以验证无边框窗口控制）
    ctx.desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.desktopCtx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
    await ctx.desktopCtx.addInitScript((daemonUrl) => {
      const storageKey = "desktop-e2e-cc-auth";
      window.__desktopControlCalls = { minimize: 0, maximize: 0, close: 0 };
      window.__desktopNotifications = [];
      window.__desktopPreventSleepCalls = [];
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
    ctx.desktopPage = await ctx.desktopCtx.newPage();
    attachListeners(ctx.desktopPage, "desktop");

    await runScenario(scenarios, "11-desktop-renderer-1440", async () => {
      await ctx.desktopPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await ctx.desktopPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
      await ctx.desktopPage.locator('[data-testid="login-window-header"]').waitFor({ state: "visible", timeout: 5_000 });
      if ((await ctx.desktopPage.locator('text=桌面端通过本地守护进程在本地运行').count()) !== 0) {
        throw new Error("Desktop 登录页不应再展示架构旁白页脚 (#184)");
      }
      const desktopSsoBtn = ctx.desktopPage.locator('[data-testid="sso-browser-login-btn"]');
      await desktopSsoBtn.waitFor({ state: "visible", timeout: 10_000 });

      const [desktopPopup] = await Promise.all([
        ctx.desktopCtx.waitForEvent("page", { timeout: 15_000 }),
        desktopSsoBtn.click()
      ]);
      await desktopPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
      await desktopPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
      await desktopPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
      await desktopPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
      await desktopPopup.locator('button[type="submit"]').click();

      await ctx.desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 15_000 });
      await ctx.desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 15_000 });
      await ctx.desktopPage.waitForTimeout(600);

      // 验证 Desktop 初始处于 Local Daemon，提供「本机 | 云端」来源切换且账户浮层不默认展开工作区与本地运行时栏
      await ctx.desktopPage.locator('[data-testid="desktop-session-source-switch"]').waitFor({ state: "visible", timeout: 5_000 });
      const localSelectedAttr = await ctx.desktopPage.locator('[data-testid="session-source-local-btn"]').getAttribute("aria-selected");
      if (localSelectedAttr !== "true") {
        throw new Error(`Desktop 默认应选中「本机」会话来源，实际 aria-selected=${localSelectedAttr}`);
      }
      const accountBtn = ctx.desktopPage.locator('aside[aria-label="左侧导航栏"] [data-testid="sidebar-account-trigger"]');
      await accountBtn.waitFor({ state: "visible", timeout: 5_000 });
      await accountBtn.click();
      const accountMenu = ctx.desktopPage.locator('[role="menu"][aria-label="账户菜单"]');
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

      // #491: 本地右侧检查器空态回归校验（无零计数角标、无虚线框及说明书文案）与双主题截图采集
      const rightInspector11 = ctx.desktopPage.locator('aside[aria-label="右侧检查器"]');
      if ((await rightInspector11.getByTestId("inspector-mcp-count").count()) !== 0) {
        throw new Error("11 本地空态「MCP 连接器」标题旁不应展示「0」角标 (#491)");
      }
      const mcpToggle11 = rightInspector11.getByTestId("inspector-mcp-toggle");
      await mcpToggle11.click();
      const mcpPanel11 = rightInspector11.getByTestId("inspector-mcp-panel");
      await mcpPanel11.waitFor({ state: "visible", timeout: 5_000 });
      await mcpPanel11.getByRole("button", { name: "在设置中添加 MCP 连接器" }).waitFor({ state: "visible", timeout: 3_000 });
      if ((await mcpPanel11.locator(".border-dashed").count()) !== 0) {
        throw new Error("11 本地空态「MCP 连接器」展开后不应使用虚线框 (#491)");
      }
      const mcpPanelText11 = await mcpPanel11.innerText();
      if (mcpPanelText11.includes("暂未配置连接器") || mcpPanelText11.includes("请在设置或 + 菜单中添加")) {
        throw new Error(`11 本地空态「MCP 连接器」仍含冗余引导文案 (#491): ${mcpPanelText11}`);
      }

      const ctxToggle11 = rightInspector11.getByTestId("inspector-context-toggle");
      await ctxToggle11.click();
      await ctx.desktopPage.locator('[data-testid="context-breakdown-table"]').waitFor({ state: "visible", timeout: 10_000 });
      const mcpToolsBtn11 = rightInspector11.locator('button[aria-controls="context-assets-mcp"]');
      await mcpToolsBtn11.click();
      const mcpAssets11 = rightInspector11.locator("#context-assets-mcp");
      await mcpAssets11.getByRole("button", { name: "前往设置配置 MCP" }).waitFor({ state: "visible", timeout: 3_000 });
      const mcpAssetsText11 = await mcpAssets11.innerText();
      if (mcpAssetsText11.includes("暂无已激活") || mcpAssetsText11.includes("可在设置或 + 菜单中启用")) {
        throw new Error(`11 本地空态「MCP 工具」仍含冗余引导文案 (#491): ${mcpAssetsText11}`);
      }
      const memBtn11 = rightInspector11.locator('button[aria-controls="context-assets-memory"]');
      await memBtn11.click();
      const memBadge11 = (await memBtn11.locator("span").last().textContent())?.trim();
      if (memBadge11 === "0") {
        const memAssets11 = rightInspector11.locator("#context-assets-memory");
        await memAssets11.getByRole("button", { name: "打开自定义设置" }).waitFor({ state: "visible", timeout: 3_000 });
        const memAssetsText11 = await memAssets11.innerText();
        if (memAssetsText11.includes("暂未加载")) {
          throw new Error(`11 本地空态「记忆文件」仍含暂未加载文案 (#491): ${memAssetsText11}`);
        }
      }
      const skillsBtn11 = rightInspector11.locator('button[aria-controls="context-assets-skills"]');
      await skillsBtn11.click();
      const skillsBadge11 = (await skillsBtn11.locator("span").last().textContent())?.trim();
      if (skillsBadge11 === "0") {
        const skillsAssets11 = rightInspector11.locator("#context-assets-skills");
        await skillsAssets11.getByRole("button", { name: "打开自定义设置" }).waitFor({ state: "visible", timeout: 3_000 });
        const skillsAssetsText11 = await skillsAssets11.innerText();
        if (skillsAssetsText11.includes("暂未加载")) {
          throw new Error(`11 本地空态「Skills」仍含暂未加载文案 (#491): ${skillsAssetsText11}`);
        }
      }

      const quietEmptyLightShot = await snap(ctx.desktopPage, "11a-desktop-inspector-quiet-empty-light.png");
      await setWorkbenchTheme(ctx.desktopPage, "dark");
      await ctx.desktopPage.waitForTimeout(150);
      const quietEmptyDarkShot = await snap(ctx.desktopPage, "11a2-desktop-inspector-quiet-empty-dark.png");
      await setWorkbenchTheme(ctx.desktopPage, "light");
      await ctx.desktopPage.waitForTimeout(150);

      await skillsBtn11.click();
      await memBtn11.click();
      await mcpToolsBtn11.click();
      await ctxToggle11.click();
      await mcpToggle11.click();

      // Desktop 独立连接 Local Daemon（拥有独立的本地 SQLite），需在本地生成含 Todo / Diff / Artifact 的会话
      await sendPrompt(ctx.desktopPage, "Plan [todo] for desktop validation");
      await ctx.desktopPage
        .locator('[data-message-role="assistant"]')
        .filter({ has: ctx.desktopPage.locator('[data-tool-name="write_todos"], code:text-is("write_todos")') })
        .locator('[data-testid="agent-activity-bar"][data-activity-state="complete"]')
        .waitFor({ state: "attached", timeout: 15_000 });
      await ctx.desktopPage
        .locator('button[aria-label="发送消息"]')
        .waitFor({ state: "visible", timeout: 10_000 });
      await ctx.desktopPage.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="composer-input"]');
          return Boolean(el);
        },
        undefined,
        { timeout: 10_000 }
      );

      await sendPrompt(ctx.desktopPage, "Create [write:/desktop-probe.md] on local daemon");
      await ctx.desktopPage
        .locator('[data-message-role="assistant"]')
        .filter({ has: ctx.desktopPage.locator('[data-tool-name="write_file"], code:text-is("write_file")') })
        .locator('[data-pill-kind="diff"]')
        .first()
        .waitFor({ state: "attached", timeout: 15_000 });

      await sendPrompt(ctx.desktopPage, "Build [artifact] Produce architecture overview artifact");
      await ctx.desktopPage.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 15_000 });
      await ctx.desktopPage
        .locator('[data-message-role="assistant"]')
        .filter({ has: ctx.desktopPage.locator('[data-tool-name="emit_artifact"], code:text-is("emit_artifact")') })
        .locator('[data-pill-kind="artifact"]')
        .waitFor({ state: "attached", timeout: 15_000 });

      const telemetry = await collectDomTelemetry(ctx.desktopPage);
      const scopedPills = await assertScopedMessagePills(ctx.desktopPage, { includeFile: true });
      const liveTodo = await assertLiveTodoDocked(ctx.desktopPage);
      const bottomVisibleBeforeReload = await assertLiveTodoVisibleAfterScroll(ctx.desktopPage);
      await ctx.desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
      const replayScopedPills = await assertScopedMessagePills(ctx.desktopPage, { includeFile: true });
      const replayLiveTodo = await assertLiveTodoDocked(ctx.desktopPage);
      const bottomVisibleAfterReload = await assertLiveTodoVisibleAfterScroll(ctx.desktopPage);
      if (!telemetry.faviconHref) {
        throw new Error('Desktop 渲染器首页缺少有效的 <link rel="icon"> favicon 配置');
      }
      if (telemetry.disconnectedBannerText) {
        throw new Error(`Desktop 渲染器未成功连接服务端 (${telemetry.disconnectedBannerText})`);
      }
      await ctx.desktopPage.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 5_000 });
      const diffPressed11 = await ctx.desktopPage.locator('button[title="打开/关闭 Diff 审查"]').getAttribute("aria-pressed");
      const browserPressed11 = await ctx.desktopPage.locator('button[title="打开/关闭内置浏览器 / noVNC"]').getAttribute("aria-pressed");
      if (diffPressed11 !== "false" || browserPressed11 !== "false") {
        throw new Error(
          `恢复含 Artifact 的会话时右侧按钮不应假高亮: ${JSON.stringify({ diffPressed11, browserPressed11 })}`
        );
      }

      // Issue #124: Desktop Local Daemon 模式下 LeftSidebar 底栏精简为单行用户名且配完整 title，RightInspector 保留本机与本地路径
      const desktopIdentityCheck = await ctx.desktopPage.evaluate(() => {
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

      const screenshot = await snap(ctx.desktopPage, "11-desktop-renderer-1440.png");
      return { screenshot, quietEmptyLightShot, quietEmptyDarkShot, telemetry, scopedPills, liveTodo, bottomVisibleBeforeReload, replayScopedPills, replayLiveTodo, bottomVisibleAfterReload, desktopIdentityCheck };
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

      const sidebar = ctx.desktopPage.locator('aside[aria-label="左侧导航栏"]');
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
          await ctx.desktopPage.waitForTimeout(200);
        }
        if (cloudStatus !== "idle") {
          throw new Error(`11b 云端探针会话未完成执行: ${cloudStatus}`);
        }

        // 点击「云端」切换器切入云端沙箱会话列表，确认无工作区切换栏与目录选择器 (#246)
        await ctx.desktopPage.locator('[data-testid="session-source-cloud-btn"]').click();
        await ctx.desktopPage.locator('[data-testid="session-source-cloud-btn"][aria-selected="true"]').waitFor({
          state: "visible",
          timeout: 15_000
        });
        await ctx.desktopPage.waitForFunction(
          () => document.querySelector('[data-testid="environment-host-label"]')?.textContent?.trim() === "云端沙箱",
          undefined,
          { timeout: 12_000 }
        );
        if (
          (await ctx.desktopPage.locator('[data-testid="desktop-cloud-workspace-bar"]').count()) !== 0 ||
          (await ctx.desktopPage.locator('[data-testid="composer-workspace-btn"]').count()) !== 0 ||
          (await ctx.desktopPage.locator('[data-testid="composer-worktree-toggle"]').count()) !== 0 ||
          (await ctx.desktopPage.locator('[data-testid="environment-workspace-label"]').count()) !== 0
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
        await ctx.desktopPage.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 12_000 });
        const cloudConvoText =
          (await ctx.desktopPage.locator('[data-testid="main-conversation-column"]').textContent()) ?? "";
        if (!cloudConvoText.includes("Cloud session visible from desktop")) {
          throw new Error("11b Desktop 打开云端会话后未渲染完整云端历史消息");
        }

        const cloudScreenshot = await snap(ctx.desktopPage, "11b-desktop-cloud-sessions.png");
        const telemetry = await collectDomTelemetry(ctx.desktopPage);

        // 切回「本机」，本机会话列表与目录选择器完整恢复且云端会话不混入
        await ctx.desktopPage.locator('[data-testid="session-source-local-btn"]').click();
        await ctx.desktopPage.waitForFunction(
          () => document.querySelector('[data-testid="environment-host-label"]')?.textContent?.trim() === "本机",
          undefined,
          { timeout: 12_000 }
        );
        await ctx.desktopPage.locator('[data-testid="composer-workspace-btn"]').waitFor({
          state: "visible",
          timeout: 8_000
        });
        for (const localId of localSessionIdsBefore) {
          await sidebar.locator(`[data-session-id="${localId}"]`).waitFor({ state: "visible", timeout: 8_000 });
        }
        if ((await sidebar.locator(`[data-session-id="${cloudSessionId}"]`).count()) !== 0) {
          throw new Error(`11b 切回本机后仍混入了云端会话 ${cloudSessionId}`);
        }
        await ctx.desktopPage.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 10_000 });

        return {
          screenshot: cloudScreenshot,
          telemetry,
          cloudSessionId,
          localSessionIdsBefore
        };
      } finally {
        if (
          (await ctx.desktopPage.locator('[data-testid="session-source-local-btn"]').getAttribute("aria-selected").catch(() => null)) !==
          "true"
        ) {
          await ctx.desktopPage.locator('[data-testid="session-source-local-btn"]').click().catch(() => {});
          await ctx.desktopPage.waitForTimeout(300);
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
          await ctx.desktopPage.waitForTimeout(150);
        }
        if (status !== "awaiting_takeover") {
          throw new Error(`11c 云端会话未进入 awaiting_takeover 状态: ${status}`);
        }

        // Desktop 在本机模式刷新活跃云端会话后点击该接管会话，自动切入云端沙箱并弹出接管面板
        await ctx.desktopPage.evaluate(() => window.dispatchEvent(new Event("focus")));
        const cloudTakeoverRow = ctx.desktopPage.getByTestId(`sidebar-running-cloud-${sessionId}`);
        await cloudTakeoverRow.waitFor({ state: "visible", timeout: 10_000 });
        await cloudTakeoverRow.click();

        await ctx.desktopPage
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        const reasonBadge = (await ctx.desktopPage.locator('[data-testid="takeover-reason-badge"]').textContent())?.trim();
        if (reasonBadge !== "登录") {
          throw new Error(`11c Desktop 云端接管原因标签异常: ${reasonBadge}`);
        }

        const telemetry = await collectDomTelemetry(ctx.desktopPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`11c Desktop 云端接管遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const desktopTakeoverShot = await snap(ctx.desktopPage, "11c-desktop-cloud-human-takeover.png");

        // 完成交还，验证恢复运行并收起接管面板
        await ctx.desktopPage.locator('[data-testid="takeover-complete-btn"]').click();
        await ctx.desktopPage
          .locator('[data-testid="browser-takeover-pane"]')
          .waitFor({ state: "hidden", timeout: 15_000 });
        const idleDeadline = Date.now() + 15_000;
        let finalStatus = "";
        while (Date.now() < idleDeadline) {
          const detail = await rpcCloud("session.get", { sessionId }, "11c-poll-idle");
          finalStatus = detail?.session?.status ?? "";
          if (finalStatus === "idle") break;
          await ctx.desktopPage.waitForTimeout(150);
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
          (await ctx.desktopPage.locator('[data-testid="session-source-local-btn"]').getAttribute("aria-selected").catch(() => null)) !==
          "true"
        ) {
          await ctx.desktopPage.locator('[data-testid="session-source-local-btn"]').click().catch(() => {});
          await ctx.desktopPage.waitForTimeout(300);
        }
        await rpcCloud("session.delete", { sessionId }, "11c-del").catch(() => {});
      }
    });

    // 12. Desktop 渲染器中文右键菜单与会话管理 E2E 验证（深色主题截图对标）
    await runScenario(scenarios, "12-chinese-context-menu", async () => {
      if (await setWorkbenchTheme(ctx.desktopPage, "dark", { onlyIfVisible: true }).catch(() => false)) {
        await ctx.desktopPage.waitForTimeout(200);
      }

      const firstSessionRow = ctx.desktopPage.locator('aside[aria-label="左侧导航栏"] [data-session-id]').first();
      await firstSessionRow.waitFor({ state: "visible", timeout: 10_000 });
      await firstSessionRow.click({ button: "right" });

      const menu = ctx.desktopPage.locator('div[role="menu"][aria-label="上下文菜单"]');
      await menu.waitFor({ state: "visible", timeout: 5_000 });
      for (const label of ["标记为未读", "置顶", "重命名", "移动到分组", "归档", "删除"]) {
        await menu.getByText(label, { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
      }
      const menuTelemetry = await collectDomTelemetry(ctx.desktopPage);
      const screenshot = await snap(ctx.desktopPage, "12-chinese-context-menu-dark.png");

      // 执行置顶并验证持久化
      await menu.getByText("置顶", { exact: true }).click();
      await ctx.desktopPage.locator('aside[aria-label="左侧导航栏"]').getByText("置顶", { exact: true }).waitFor({
        state: "visible",
        timeout: 5_000
      });

      // 验证工作区空白区与输入框均屏蔽浏览器默认菜单并展示中文菜单
      const ctxPrevented = await ctx.desktopPage.evaluate(() => {
        const header = document.querySelector("header");
        if (!header) return false;
        return !header.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 420, clientY: 20 }));
      });
      if (!ctxPrevented) {
        throw new Error("工作区右键未阻止浏览器默认菜单");
      }
      await ctx.desktopPage.locator('div[role="menu"][aria-label="上下文菜单"]').getByText("新建对话").waitFor({
        state: "visible",
        timeout: 3_000
      });

      // 重载后置顶状态仍应从 SQLite 恢复
      await ctx.desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
      await ctx.desktopPage.locator('aside[aria-label="左侧导航栏"]').getByText("置顶", { exact: true }).waitFor({
        state: "visible",
        timeout: 10_000
      });

      // 点击 New 并发送一条轻量消息生成临时对话，再通过右键菜单 -> 删除 -> 确认删除，验证前端立即消失且刷新后不回显
      const sidebar = ctx.desktopPage.locator('aside[aria-label="左侧导航栏"]');
      const beforeRows = await sidebar.locator("[data-session-id]").count();
      await sidebar.getByRole("button", { name: "新建对话", exact: true }).click();
      await ctx.desktopPage.waitForFunction(
        (expected) =>
          document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === expected &&
          document.querySelectorAll('[data-message-role="user"]').length === 0,
        beforeRows,
        { timeout: 8_000 }
      );
      await sendPrompt(ctx.desktopPage, "Temporary chat to delete in scenario 12");
      await ctx.desktopPage.waitForFunction(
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
      const delDialog = ctx.desktopPage.locator('div[role="dialog"][aria-label="删除对话"]');
      await delDialog.waitFor({ state: "visible", timeout: 5_000 });
      await delDialog.getByRole("button", { name: "确认删除" }).click();
      await ctx.desktopPage.locator(`aside[aria-label="左侧导航栏"] [data-session-id="${targetId}"]`).waitFor({
        state: "detached",
        timeout: 8_000
      });
      await ctx.desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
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
      const assertDesktopControlsState = async (
        label,
        expectedHostSelector,
        siblingSelector,
        options = {}
      ) => {
        const minHostHeightPx = options.minHostHeightPx ?? 42;
        const maxHostHeightPx = options.maxHostHeightPx ?? 46;
        const check = await ctx.desktopPage.evaluate(({ hostSelector, siblingSel }) => {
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
            closeWithinViewport: Boolean(closeRect && closeRect.left >= 0 && closeRect.right <= window.innerWidth + 0.5),
            closeWithinHost: Boolean(hostRect && closeRect && closeRect.left >= hostRect.left - 0.5 && closeRect.right <= hostRect.right + 0.5),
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
          check.hostHeightPx < minHostHeightPx ||
          check.hostHeightPx > maxHostHeightPx ||
          check.groupCount !== 1 ||
          !check.insideHost ||
          check.minCount !== 1 ||
          check.maxCount !== 1 ||
          check.closeCount !== 1 ||
          !check.closeWithinViewport ||
          !check.closeWithinHost ||
          check.rightEdgeGapPx < -1 ||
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

        const beforeCalls = await ctx.desktopPage.evaluate(() => ({ ...window.__desktopControlCalls }));
        await ctx.desktopPage.locator('button[aria-label="最小化"]').click();
        await ctx.desktopPage.locator('button[aria-label="最大化"]').click();
        await ctx.desktopPage.locator('button[aria-label="关闭窗口"]').click();
        const afterCalls = await ctx.desktopPage.evaluate(() => ({ ...window.__desktopControlCalls }));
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
      if (await setWorkbenchTheme(ctx.desktopPage, "light", { onlyIfVisible: true }).catch(() => false)) {
        await ctx.desktopPage.waitForTimeout(200);
      }
      if (!(await ctx.desktopPage.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
        await ctx.desktopPage.locator('button[title="展开右侧检查器"]').click();
        await ctx.desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
      }
      const expandedCheck = await assertDesktopControlsState(
        "13-expanded-inspector",
        'aside[aria-label="右侧检查器"] > div > div[data-tauri-drag-region]',
        'aside[aria-label="右侧检查器"] button[title="收起右侧检查器"]',
        { minHostHeightPx: 26, maxHostHeightPx: 32 }
      );

      // 13a. 浅色折叠右侧检查器 -> 控件常驻主工作区顶栏最右侧
      await ctx.desktopPage.locator('button[title="收起右侧检查器"]').click();
      await ctx.desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "hidden", timeout: 3_000 });
      await ctx.desktopPage.waitForTimeout(200);
      const collapsedCheck = await assertDesktopControlsState(
        "13a-collapsed-inspector-light",
        "main > header",
        'button[title="展开右侧检查器"]'
      );
      const collapsedTelemetry = await collectDomTelemetry(ctx.desktopPage);
      const collapsedScreenshot = await snap(ctx.desktopPage, "13a-desktop-collapsed-inspector-light.png");

      // 13b. 深色打开 Side Chat -> 控件位于 Side Chat 顶栏，且关闭按钮悬停红色高亮
      await setWorkbenchTheme(ctx.desktopPage, "dark");
      await ctx.desktopPage.locator('button[title="侧边对话"]').click();
      await ctx.desktopPage.locator('aside[aria-label="侧边对话抽屉"]').waitFor({ state: "visible", timeout: 5_000 });
      await ctx.desktopPage.waitForTimeout(250);
      const sideChatCheck = await assertDesktopControlsState(
        "13b-sidechat-dark",
        'aside[aria-label="侧边对话抽屉"] > header',
        'button[aria-label="收起侧边对话"]'
      );
      const closeBtn = ctx.desktopPage.locator('button[aria-label="关闭窗口"]');
      const beforeHoverStyle = await closeBtn.evaluate((el) => {
        const s = getComputedStyle(el);
        return { color: s.color, bg: s.backgroundColor };
      });
      await closeBtn.hover();
      await ctx.desktopPage.waitForTimeout(200);
      const afterHoverStyle = await closeBtn.evaluate((el) => {
        const s = getComputedStyle(el);
        return { color: s.color, bg: s.backgroundColor };
      });
      if (afterHoverStyle.color === beforeHoverStyle.color || afterHoverStyle.bg === beforeHoverStyle.bg) {
        throw new Error(`桌面 Close 按钮悬停红色高亮未生效: ${JSON.stringify({ beforeHoverStyle, afterHoverStyle })}`);
      }
      const sideChatTelemetry = await collectDomTelemetry(ctx.desktopPage);
      const sideChatScreenshot = await snap(ctx.desktopPage, "13b-desktop-sidechat-dark-hover.png");

      // 13c. 1024x768 紧凑屏（浅色，关闭 Side Chat 后）-> 主工作区顶栏仍常驻唯一窗口控件
      await ctx.desktopPage.locator('button[aria-label="收起侧边对话"]').click();
      await setWorkbenchTheme(ctx.desktopPage, "light");
      await ctx.desktopPage.setViewportSize({ width: 1024, height: 768 });
      await ctx.desktopPage.waitForTimeout(350);
      const desktopExpandLeftCount = await ctx.desktopPage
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
      const compactTelemetry = await collectDomTelemetry(ctx.desktopPage);
      const compactScreenshot = await snap(ctx.desktopPage, "13c-desktop-compact-1024.png");

      // 13d. 1024x768 紧凑屏打开 Side Chat -> Side Chat 顶栏唯一承接窗口控件，且同步验证 Artifacts 正文与标题不被裁切 (#50)
      await ctx.desktopPage.locator('button[title="侧边对话"]').click();
      await ctx.desktopPage.locator('aside[aria-label="侧边对话抽屉"]').waitFor({ state: "visible", timeout: 5_000 });
      await ctx.desktopPage.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 5_000 });
      await ctx.desktopPage.waitForTimeout(250);
      const compactSideChatCheck = await assertDesktopControlsState(
        "13d-compact-1024-sidechat",
        'aside[aria-label="侧边对话抽屉"] > header',
        'button[aria-label="收起侧边对话"]'
      );
      const compactSideChatTelemetry = await collectDomTelemetry(ctx.desktopPage);
      const compactArtifactSideChatCheck = await ctx.desktopPage.evaluate(() => {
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
          sideChatOverlaysPane: Boolean(side && paneRect && sideRect &&
            getComputedStyle(side).position === "fixed" && paneRect.right > sideRect.left),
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
        compactSideChatTelemetry.composerUnobstructed || // 遮罩下底层不可点击
        compactSideChatTelemetry.unlabeledVisibleButtonsCount > 0 ||
        compactArtifactSideChatCheck.convWidth < 420 ||
        !compactArtifactSideChatCheck.headersHeightAligned44 ||
        !compactArtifactSideChatCheck.paneFitsInMain ||
        !compactArtifactSideChatCheck.sideChatOverlaysPane ||
        compactArtifactSideChatCheck.titleText !== "Architecture Summary" ||
        compactArtifactSideChatCheck.titleAttr !== "Architecture Summary" ||
        !compactArtifactSideChatCheck.titleSingleLine ||
        !compactArtifactSideChatCheck.titleNotTruncated ||
        compactArtifactSideChatCheck.sideTitleText !== "侧边对话" ||
        compactArtifactSideChatCheck.sideTitleTooltip !== "" ||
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
      const compactSideChatScreenshot = await snap(ctx.desktopPage, "13d-desktop-compact-1024-sidechat.png");

      // 先关闭覆盖抽屉，再检查底层产物菜单仍可使用。
      await ctx.desktopPage.keyboard.press("Escape");
      await ctx.desktopPage.getByLabel("侧边对话抽屉").waitFor({ state: "hidden", timeout: 3_000 });
      await ctx.desktopPage.setViewportSize({ width: 760, height: 768 });
      const moreArtifactBtn = ctx.desktopPage.getByTestId("artifact-more-actions-btn");
      await moreArtifactBtn.waitFor({ state: "visible", timeout: 3_000 });
      await moreArtifactBtn.click();
      const moreArtifactMenu = ctx.desktopPage.getByTestId("artifact-more-actions-menu");
      await moreArtifactMenu.waitFor({ state: "visible", timeout: 3_000 });
      await moreArtifactMenu.getByTestId("artifact-menu-save-workspace-btn").waitFor({ state: "visible", timeout: 3_000 });
      await moreArtifactMenu.getByTestId("artifact-menu-export-btn").waitFor({ state: "visible", timeout: 3_000 });
      await ctx.desktopPage.keyboard.press("Escape");
      await moreArtifactMenu.waitFor({ state: "hidden", timeout: 3_000 });
      await ctx.desktopPage.setViewportSize({ width: 1024, height: 768 });

      // 13e. 关闭侧边对话后，检查器仍可独立打开并以固定抽屉覆盖产物。
      const desktopRingLabel = (await ctx.desktopPage.getByTestId("context-ring-gauge").getAttribute("aria-label")) ?? "";
      if (!desktopRingLabel.includes("点击展开上下文检视")) {
        throw new Error(`1024px 检查器收起时 ContextRingGauge aria-label 异常: ${desktopRingLabel}`);
      }
      await ctx.desktopPage.getByRole("button", { name: "展开右侧检查器", exact: true }).click();
      await ctx.desktopPage.locator('aside[aria-label="侧边对话抽屉"]').waitFor({ state: "hidden", timeout: 3_000 });
      await ctx.desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
      await ctx.desktopPage.waitForTimeout(250);

      const compactInspectorDrawerCheck = await ctx.desktopPage.evaluate(() => {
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
        'aside[aria-label="右侧检查器"] > div > div[data-tauri-drag-region]',
        'aside[aria-label="右侧检查器"] button[title="收起右侧检查器"]',
        { minHostHeightPx: 26, maxHostHeightPx: 32 }
      );
      const compactInspectorDrawerScreenshot = await snap(
        ctx.desktopPage,
        "13e-desktop-compact-1024-inspector-drawer.png"
      );

      // Esc 应关闭紧凑检查器抽屉并把窗口控件归还主工作区顶栏
      await ctx.desktopPage.keyboard.press("Escape");
      await ctx.desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "hidden", timeout: 3_000 });
      await ctx.desktopPage.waitForTimeout(200);
      await assertDesktopControlsState(
        "13e-compact-1024-inspector-esc",
        "main > header",
        'button[title="展开右侧检查器"]'
      );

      // 重新展开后点击外部遮罩也应关闭抽屉
      await ctx.desktopPage.getByRole("button", { name: "展开右侧检查器", exact: true }).click();
      await ctx.desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 3_000 });
      await ctx.desktopPage.locator('button[aria-label="关闭紧凑检查器"]').click({ position: { x: 120, y: 200 } });
      await ctx.desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "hidden", timeout: 3_000 });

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
      await ctx.desktopPage.setViewportSize({ width: 1440, height: 900 });
      await ctx.desktopPage.waitForTimeout(250);

      if (await ctx.desktopPage.locator('aside[aria-label="侧边对话抽屉"]').isVisible().catch(() => false)) {
        await ctx.desktopPage.locator('button[aria-label="收起侧边对话"]').click();
        await ctx.desktopPage.locator('aside[aria-label="侧边对话抽屉"]').waitFor({ state: "hidden", timeout: 3_000 });
      }
      if (!(await ctx.desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
        await ctx.desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        await ctx.desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 5_000 });
      }
      if (!(await ctx.desktopPage.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
        await ctx.desktopPage.locator('button[title="展开右侧检查器"]').click();
        await ctx.desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
      }

      const diffToggle = ctx.desktopPage.locator('button[title="打开/关闭 Diff 审查"]');
      const browserToggle = ctx.desktopPage.locator('button[title="打开/关闭内置浏览器 / noVNC"]');
      const artifactPane = ctx.desktopPage.locator('section[aria-label="产物预览"]');
      const diffPane = ctx.desktopPage.locator('section[aria-label="Diff 审查"]');
      const browserPane = ctx.desktopPage.locator('section[aria-label="内置浏览器"]');

      await artifactPane.waitFor({ state: "visible", timeout: 5_000 });
      if ((await diffToggle.getAttribute("aria-pressed")) !== "false" || (await browserToggle.getAttribute("aria-pressed")) !== "false") {
        throw new Error("Artifacts 展示时 ± / 🌐 按钮 aria-pressed 应为 false");
      }

      const artifactSessionId = await ctx.desktopPage.evaluate(() => {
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
      await sendPrompt(ctx.desktopPage, "[artifact] Verify mutex sync on emitted artifact");
      await artifactPane.waitFor({ state: "visible", timeout: 15_000 });
      await browserPane.waitFor({ state: "hidden", timeout: 5_000 });
      // Issue #75：跨回合再次发射 Architecture Summary，聊天徽章应为 (v1) / (v2)，版本下拉框应包含 v1 与 v2 且可回溯切换首版正文
      await ctx.desktopPage.waitForFunction(
        () => document.querySelectorAll('[data-pill-kind="artifact"]').length >= 2,
        undefined,
        { timeout: 10_000 }
      );
      const versionSelect = artifactPane.locator('[data-select-trigger="true"][aria-label="产物版本"]');
      const versionOptions = await readCustomOptions(ctx.desktopPage, versionSelect);
      const versionCheck = await ctx.desktopPage.evaluate((options) => {
        const cardButtons = Array.from(document.querySelectorAll('[data-pill-kind="artifact"]'));
        const pillTitles = cardButtons.map(
          (el) => (el.querySelector('[data-testid="chat-artifact-card-title"]')?.textContent || "").trim()
        );
        const pillSubtitles = cardButtons.map(
          (el) => (el.querySelector('[data-testid="chat-artifact-card-subtitle"]')?.textContent || "").trim()
        );
        const sel = document.querySelector('[data-select-trigger="true"][aria-label="产物版本"]');
        const selectedOption = sel ? (sel.textContent || "").trim() : null;
        const bodyText = document.querySelector('[data-testid="artifacts-preview-body"]')?.textContent || "";
        return { pillTitles, pillSubtitles, options, selectedOption, bodyText };
      }, versionOptions);
      if (
        versionCheck.pillTitles.filter((t) => t === "Architecture Summary").length < 2 ||
        versionCheck.pillTitles.some((t) => /\(v\d+\)/.test(t)) ||
        !versionCheck.pillSubtitles.some((s) => s.includes("v1")) ||
        !versionCheck.pillSubtitles.some((s) => s.includes("v2"))
      ) {
        throw new Error(`跨回合 Artifact 卡片标题不应带 (vN) 且二级标题应含 v1/v2，实际: ${JSON.stringify(versionCheck)}`);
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
      await selectCustomOption(ctx.desktopPage, versionSelect, versionCheck.options[0].value);
      await ctx.desktopPage.waitForFunction(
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
      await selectCustomOption(ctx.desktopPage, versionSelect, versionCheck.options[1].value);
      await ctx.desktopPage.waitForFunction(
        () =>
          (document.querySelector('[data-testid="artifacts-preview-body"]')?.textContent || "").includes(
            "Verify mutex sync on emitted artifact"
          ),
        undefined,
        { timeout: 5_000 }
      );

      await ctx.desktopPage.mouse.move(0, 0);
      await ctx.desktopPage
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
      const emittedBtnState = await ctx.desktopPage.evaluate(() => {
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
      const noFakeHighlightScreenshot = await snap(ctx.desktopPage, "14a-artifact-no-fake-highlight.png");

      await browserToggle.click();
      await browserPane.waitFor({ state: "visible", timeout: 5_000 });
      if (
        (await artifactPane.isVisible().catch(() => false)) ||
        (await browserToggle.getAttribute("aria-pressed")) !== "true"
      ) {
        throw new Error("artifact.emitted 后单击 🌐 一次未能切回 Built-in Browser");
      }

      // 3) 切换至空会话草稿态保留 Browser（不立即创建记录），再切回含 Artifact 会话 -> 无假高亮且单击 ± 一次切回 Diff
      const sessionRowsBeforeNew = await ctx.desktopPage
        .locator('aside[aria-label="左侧导航栏"] [data-session-id]')
        .count();
      await ctx.desktopPage.locator('aside[aria-label="左侧导航栏"]').getByRole("button", { name: "新建对话", exact: true }).click();
      await ctx.desktopPage.waitForFunction(
        (expected) =>
          document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === expected &&
          document.querySelectorAll('[data-message-role="user"]').length === 0,
        sessionRowsBeforeNew,
        { timeout: 8_000 }
      );
      await ctx.desktopPage.waitForTimeout(200);
      if (!(await browserPane.isVisible().catch(() => false)) || (await browserToggle.getAttribute("aria-pressed")) !== "true") {
        throw new Error("新建空会话后应保持 Built-in Browser 打开状态");
      }

      await ctx.desktopPage
        .locator(`aside[aria-label="左侧导航栏"] [data-session-id="${artifactSessionId}"] button`)
        .first()
        .click();
      await artifactPane.waitFor({ state: "visible", timeout: 8_000 });
      await browserPane.waitFor({ state: "hidden", timeout: 5_000 });
      const replayVersionLabels = (
        await readCustomOptions(ctx.desktopPage, artifactPane.locator('[data-select-trigger="true"][aria-label="产物版本"]'))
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

      const telemetry = await collectDomTelemetry(ctx.desktopPage);
      const screenshot = await snap(ctx.desktopPage, "14-artifact-panel-mutex-sync.png");
      return {
        screenshot,
        noFakeHighlightScreenshot,
        telemetry,
        emittedBtnState,
        artifactSessionId
      };
    });

    // 15. 用户已发附件胶囊展示（实时/回放一致、长文件名截断与 tooltip）与纯附件发送（点击发送 & Enter）（Issue #65）
}
