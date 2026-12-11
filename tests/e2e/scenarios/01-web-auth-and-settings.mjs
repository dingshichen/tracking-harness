import { runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry } from "../helpers/dom-telemetry.mjs";
import { setWorkbenchTheme, closeAnyModal } from "../helpers/workbench-ui.mjs";

/**
 * Web 端 SSO 认证、基础主题切换及设置项校验场景（00 ~ 03f）。
 * @author ding.shichen
 */
export async function runWebAuthAndSettingsScenarios(ctx) {
  const { args, webUrl, adminUrl, controlPlaneUrl, browser, scenarios, snap, context, page, e2eCredentials, e2eAuth } = ctx;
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
      if ((await rightSidebar.getByTestId("inspector-mcp-toggle").count()) !== 0) {
        throw new Error("云端无一键连接时，右侧检查器不应展示「MCP 连接器」板块 (#375)");
      }
      await rightSidebar.getByTestId("inspector-context-toggle").click();
      await page.locator('[data-testid="context-breakdown-table"]').waitFor({ state: "visible", timeout: 10_000 });

      const initialSessionCount = await page
        .locator('aside[aria-label="左侧导航栏"] [data-session-id]')
        .count();
      if (initialSessionCount !== 0) {
        throw new Error(`冷启动初始会话数应为 0（未发消息不产生占位会话），实际为: ${initialSessionCount}`);
      }
      const cloudSectionsEmptyCheck = await page.evaluate(() => {
        const aside = document.querySelector('aside[aria-label="左侧导航栏"]');
        if (!aside) return null;
        const contactsBtn = aside.querySelector('[data-testid="sidebar-contacts-btn"]');
        const botAdd = aside.querySelector('[data-testid="sidebar-bots-section-add-btn"]');
        const groupAdd = aside.querySelector('[data-testid="sidebar-group-chats-section-add-btn"]');
        return {
          hasContacts: Boolean(contactsBtn),
          hasBots: Boolean(aside.querySelector('[data-testid="sidebar-cloud-bots-section"]')),
          hasGroups: Boolean(aside.querySelector('[data-testid="sidebar-cloud-groups-section"]')),
          hasChats: Boolean(aside.querySelector('[data-testid="sidebar-cloud-chats-section"]')),
          mergedCreateCount: aside.querySelectorAll('[data-testid="sidebar-cloud-im-create-btn"]').length,
          legacyNewBotCount: aside.querySelectorAll('[data-testid="sidebar-new-bot-btn"]').length,
          botAddOpacity: botAdd ? getComputedStyle(botAdd).opacity : null,
          groupAddOpacity: groupAdd ? getComputedStyle(groupAdd).opacity : null,
          text: aside.textContent || ""
        };
      });
      if (
        !cloudSectionsEmptyCheck ||
        !cloudSectionsEmptyCheck.hasContacts ||
        !cloudSectionsEmptyCheck.hasBots ||
        !cloudSectionsEmptyCheck.hasGroups ||
        !cloudSectionsEmptyCheck.hasChats ||
        cloudSectionsEmptyCheck.mergedCreateCount !== 0 ||
        cloudSectionsEmptyCheck.legacyNewBotCount !== 0 ||
        cloudSectionsEmptyCheck.botAddOpacity !== "1" ||
        cloudSectionsEmptyCheck.groupAddOpacity !== "1" ||
        cloudSectionsEmptyCheck.text.includes("暂无对话记录") ||
        cloudSectionsEmptyCheck.text.includes("暂无对话")
      ) {
        throw new Error(`01 云端空态侧栏分段/入口断言失败 (#282/#350): ${JSON.stringify(cloudSectionsEmptyCheck)}`);
      }
      await page.keyboard.press("Control+k");
      const search = page.getByRole("dialog", { name: "搜索对话" });
      await search.waitFor({ state: "visible", timeout: 5_000 });
      const searchInput = search.getByTestId("search-modal-input");
      if ((await searchInput.getAttribute("placeholder")) !== "搜索" ||
          /暂无对话|最近对话|支持检索/.test((await search.textContent()) ?? "")) {
        throw new Error("无最近对话时搜索弹窗应只保留搜索控件 (#448)");
      }
      await closeAnyModal(page);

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
      for (const [label, panelId, forbiddenTexts] of [
        ["记忆文件", "context-assets-memory", ["暂未加载", "AGENTS.md", ".tracking-harness/MEMORY.md"]],
        ["Skills", "context-assets-skills", ["暂未加载", ".tracking-harness/skills/", ".agents/skills/", "~/.agents/skills/"]]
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
          await panel.getByRole("button", { name: "打开自定义设置" }).waitFor({ state: "visible", timeout: 3_000 });
          const panelText = await panel.innerText();
          for (const forbidden of forbiddenTexts) {
            if (panelText.includes(forbidden)) {
              throw new Error(`${label} 空态不应再展示冗余提示 "${forbidden}"，实际文案: ${panelText}`);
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

    // 2. 深色模式切换（1440x900）并校验 #345 左下角账户菜单三档主题
    await runScenario(scenarios, "02-web-dark-1440", async () => {
      if ((await page.locator('button[title="切换到深色主题"], button[title="切换到浅色主题"]').count()) > 0) {
        throw new Error("02 底栏仍残留旧两态太阳/月亮主题切换按钮 (#345)");
      }
      const accountTrigger02 = page.locator('aside[aria-label="左侧导航栏"] [data-testid="sidebar-account-trigger"]');
      await accountTrigger02.waitFor({ state: "visible", timeout: 5_000 });
      await accountTrigger02.click();
      await page.locator('[data-testid="sidebar-theme-option-light"]').waitFor({ state: "visible", timeout: 3_000 });
      await page.locator('[data-testid="sidebar-theme-option-dark"]').waitFor({ state: "visible", timeout: 3_000 });
      await page.locator('[data-testid="sidebar-theme-option-system"]').waitFor({ state: "visible", timeout: 3_000 });
      await page.locator('[data-testid="sidebar-theme-option-dark"]').click();
      await page.keyboard.press("Escape");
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
      await setWorkbenchTheme(page, "light");
      await page.waitForTimeout(200);
      return { screenshot, telemetry };
    });

    // 3. 验证 Web 端禁止自定义供应商，改由中控管理员下发组织 Mock 模型并在 Settings 启用使用
    await runScenario(scenarios, "03-settings-provider-mock", async () => {
      // 先校验无启用模型时 Side Chat 温和引导与直达 Settings（#66）
      await page.locator('button[title="侧边对话"]').click();
      const sideGuideDrawer = page.locator('aside[aria-label="侧边对话抽屉"]');
      await sideGuideDrawer.waitFor({ state: "visible", timeout: 5_000 });
      await sideGuideDrawer
        .getByText("暂未配置可用模型")
        .waitFor({ state: "visible", timeout: 5_000 });
      const guideInput = sideGuideDrawer.locator('input[aria-label="输入侧边追问"]');
      await guideInput.fill("Probe side chat without model");
      await guideInput.press("Enter");
      await page.waitForTimeout(150);
      const emptyMessageCount = await sideGuideDrawer
        .getByTestId("side-chat-messages")
        .locator("> *")
        .count();
      const emptyVisible = emptyMessageCount === 0;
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

      const modelSetupCtaCount = await page.locator('button[aria-label="前往设置配置模型"]').count();
      if (modelSetupCtaCount !== 1) {
        throw new Error(`无可用模型时首屏应仅保留 1 个配置模型入口，实际: ${modelSetupCtaCount}`);
      }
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

    // 3b. 云端模式「连接」收口、自定义 MCP 隐藏与网关硬拦截校验 (#375)
    await runScenario(scenarios, "03b-settings-mcp-connectors", async () => {
      try {
        // 1) 云端无一键连接时，Composer + 菜单不包含「连接器」，右侧检查器不展示 MCP 连接器入口
        await page.locator('button[aria-label="添加上下文"]').click();
        const plusMenu = page.locator('[data-testid="composer-plus-menu"]');
        await plusMenu.waitFor({ state: "visible", timeout: 3_000 });
        if ((await plusMenu.getByRole("menuitem", { name: /连接器/ }).count()) !== 0) {
          throw new Error("云端无一键连接时，+ 菜单不应暴露「连接器」(#375)");
        }
        await page.keyboard.press("Escape");
        await plusMenu.waitFor({ state: "hidden", timeout: 3_000 });

        const rightSidebar = page.locator('aside[aria-label="右侧检查器"]');
        if (
          (await rightSidebar.getByTestId("inspector-mcp-toggle").count()) !== 0 ||
          (await rightSidebar.locator('button[aria-label="在设置中添加 MCP 连接器"]').count()) !== 0
        ) {
          throw new Error("云端无一键连接时，右侧检查器不应展示「MCP 连接器」板块或添加入口 (#375)");
        }

        // 2) 打开设置：导航标签显示「连接」，首屏只安静展示「连接 GitHub」且无输入表单/PAT/技术术语
        await page.locator('button[title="设置"]').click();
        const dialog = page.locator('div[role="dialog"][aria-label="设置"]');
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        const mcpNav = dialog.getByTestId("settings-nav-mcp");
        await mcpNav.waitFor({ state: "visible", timeout: 3_000 });
        const navLabel = ((await mcpNav.textContent()) || "").trim();
        if (navLabel !== "连接") {
          throw new Error(`云端设置连接导航标签应为「连接」，实际为: ${navLabel}`);
        }
        await mcpNav.click();
        await dialog.getByRole("heading", { name: "连接" }).waitFor({ state: "visible", timeout: 3_000 });
        const mcpSection = dialog.getByTestId("settings-mcp-section");
        await mcpSection.waitFor({ state: "attached", timeout: 3_000 });
        await mcpSection.locator('[data-testid="cloud-connections-list"]').waitFor({ state: "attached", timeout: 3_000 });
        await mcpSection.getByRole("button", { name: "连接 GitHub" }).waitFor({ state: "visible", timeout: 5_000 });
        const sectionText = (await mcpSection.textContent()) || "";
        for (const forbidden of [
          "添加连接器",
          "浏览 MCP 模板",
          "暂无连接",
          "请先添加",
          "云端不支持自定义",
          "个人访问令牌",
          "已同步",
          "MCP",
          "远程服务",
          "连接器",
          "OAuth",
          "Streamable HTTP",
          "Client ID",
          "使用说明",
          "安装 Skill"
        ]) {
          if (sectionText.includes(forbidden)) {
            throw new Error(`云端「连接」首屏不应出现技术术语/说明或兜底字段（发现「${forbidden}」）: ${sectionText}`);
          }
        }
        if ((await mcpSection.locator("input").count()) !== 0) {
          throw new Error("云端「连接」首屏不应渲染任何输入表单框 (#375/#379)");
        }

        // 3) 插件面板保持安静，不展示引擎/上下文监控说明或空态教学文案，无连接时不展示连接器选择器 (#375/#377)
        await dialog.getByTestId("settings-nav-plugins").click();
        const pluginsSection = dialog.locator('[data-testid="settings-plugins-section"]');
        await pluginsSection.waitFor({ state: "visible", timeout: 3_000 });
        const pluginsPaneText = (await dialog.getByTestId("settings-content-pane").textContent()) || "";
        for (const forbidden of ["引擎", "上下文监控", "MCP 连接器", "暂未配置插件", "点击「添加插件」即可"]) {
          if (pluginsPaneText.includes(forbidden)) {
            throw new Error(`云端插件页不应包含实现说明或空态教学文案（发现「${forbidden}」）(#377): ${pluginsPaneText}`);
          }
        }
        await pluginsSection.locator('button[aria-label="添加插件"]').click();
        const pluginsText = (await pluginsSection.textContent()) || "";
        if (
          pluginsText.includes("请先在上方添加 MCP 连接器") ||
          (await pluginsSection.locator('input[aria-label^="包含连接器"]').count()) !== 0
        ) {
          throw new Error("云端无一键连接时，插件表单不应展示连接器关联提示或复选框 (#375)");
        }

        // 4) 一键连接 GitHub 真实 OAuth 弹窗回调闭环 -> 浅色已连接态遥测与截图 (#379)
        await mcpNav.click();
        await dialog.getByRole("heading", { name: "连接" }).waitFor({ state: "visible", timeout: 3_000 });
        const ghConnectBtn = mcpSection.getByRole("button", { name: "连接 GitHub" });
        await ghConnectBtn.waitFor({ state: "visible", timeout: 3_000 });
        const popupPromise = page.waitForEvent("popup", { timeout: 10_000 }).catch(() => null);
        await ghConnectBtn.click();
        const popup = await popupPromise;
        if (popup) {
          await popup.waitForEvent("close", { timeout: 10_000 }).catch(() => {});
        }
        const ghRow = mcpSection.getByTestId("cloud-connection-item-github");
        await ghRow.locator("text=@octocat-e2e").waitFor({ state: "visible", timeout: 10_000 });
        await ghRow.getByTestId("cloud-connection-disconnect-github").waitFor({ state: "visible", timeout: 5_000 });
        const connectedText = (await mcpSection.textContent()) || "";
        for (const forbidden of ["已同步", "MCP", "远程服务", "连接器", "OAuth", "Streamable HTTP", "gho_e2e_mock_oauth_token_379"]) {
          if (connectedText.includes(forbidden)) {
            throw new Error(`GitHub 已连接态必须保持安静且零技术词汇/凭证泄漏（发现「${forbidden}」）: ${connectedText}`);
          }
        }

        await mcpSection.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await page.waitForTimeout(150);
        const lightTelemetry = await collectDomTelemetry(page);
        if (lightTelemetry.unlabeledVisibleButtonsCount > 0 || lightTelemetry.horizontalOverflowPx > 0) {
          throw new Error(`Settings 云端连接浅色模式遥测异常: ${JSON.stringify(lightTelemetry)}`);
        }
        const screenshot = await snap(page, "03b-settings-mcp-connectors.png");

        // 5) 深色模式已连接态截图 + 仅陈述后果的断开二次确认与恢复未连接态 (#379)
        await closeAnyModal(page);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });
        await setWorkbenchTheme(page, "dark");
        await page.waitForTimeout(150);
        await page.locator('button[title="设置"]').click();
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByTestId("settings-nav-mcp").click();
        await dialog.getByRole("heading", { name: "连接" }).waitFor({ state: "visible", timeout: 3_000 });
        await dialog.getByTestId("cloud-connection-item-github").locator("text=@octocat-e2e").waitFor({ state: "visible", timeout: 5_000 });
        await page.waitForTimeout(150);
        const darkTelemetry = await collectDomTelemetry(page);
        if (darkTelemetry.unlabeledVisibleButtonsCount > 0 || darkTelemetry.horizontalOverflowPx > 0) {
          throw new Error(`Settings 云端连接深色模式遥测异常: ${JSON.stringify(darkTelemetry)}`);
        }
        const darkScreenshot = await snap(page, "03c-settings-mcp-connectors-dark.png");

        // 点击「断开」仅提示后果，先取消再确认断开恢复干净未连接态
        const darkGhRow = dialog.getByTestId("cloud-connection-item-github");
        await darkGhRow.getByTestId("cloud-connection-disconnect-github").click();
        const confirmBox = darkGhRow.getByTestId("cloud-connection-disconnect-confirm-github");
        await confirmBox.waitFor({ state: "visible", timeout: 3_000 });
        const confirmText = (await confirmBox.textContent()) || "";
        if (!confirmText.includes("断开后，你的对话和自己的 Bot 将无法继续访问 GitHub。")) {
          throw new Error(`断开确认文案不符合规范: ${confirmText}`);
        }
        await confirmBox.getByRole("button", { name: "取消" }).click();
        await darkGhRow.locator("text=@octocat-e2e").waitFor({ state: "visible", timeout: 3_000 });
        await darkGhRow.getByTestId("cloud-connection-disconnect-github").click();
        await darkGhRow.getByTestId("cloud-connection-confirm-disconnect-github").click();
        await darkGhRow.getByRole("button", { name: "连接 GitHub" }).waitFor({ state: "visible", timeout: 5_000 });

        // 5b) OAuth 回调安全回归 (#432)：精确绑定目标 origin、移除备用授权码明文、阻断异源 opener 收码
        const webOrigin = new URL(webUrl).origin;
        const secGhStart = await fetch(`${controlPlaneUrl}/api/me/cloud-connections/github/oauth/start`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`,
            Origin: webOrigin
          },
          body: JSON.stringify({ clientType: "web", openerOrigin: webOrigin })
        });
        if (!secGhStart.ok) {
          throw new Error(`#432 E2E 发起 GitHub OAuth 校验失败: HTTP ${secGhStart.status}`);
        }
        const { state: secGhState } = await secGhStart.json();
        const ghCbUrl = `${controlPlaneUrl}/api/cloud-connections/github/callback?code=e2e_sec_gh_code_432&state=${encodeURIComponent(secGhState)}`;
        const ghCbHtmlRes = await fetch(ghCbUrl);
        if (ghCbHtmlRes.status !== 200) {
          throw new Error(`#432 GitHub 回调页应返回 200，实际为 ${ghCbHtmlRes.status}`);
        }
        const ghCbHtml = await ghCbHtmlRes.text();
        if (!ghCbHtml.includes(JSON.stringify(webOrigin)) || ghCbHtml.includes('postMessage(payload, "*")') || ghCbHtml.includes("授权码（备用）")) {
          throw new Error("#432 GitHub 回调页必须指定精确 targetOrigin 且禁止通配广播或明文展示授权码");
        }

        const secMcpStart = await fetch(`${controlPlaneUrl}/api/me/mcp-oauth/start`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`,
            Origin: webOrigin
          },
          body: JSON.stringify({
            mcpServerId: "mcp-e2e-432",
            serverName: "E2E MCP 432",
            serverUrl: "https://mcp.e2e.test/mcp",
            authorizationUrl: "https://oauth.e2e.test/authorize",
            tokenUrl: "https://oauth.e2e.test/token",
            clientId: "e2e-cid-432",
            scopes: ["read"],
            redirectUri: `${controlPlaneUrl}/api/mcp-oauth/callback`,
            clientType: "web",
            openerOrigin: webOrigin
          })
        });
        if (!secMcpStart.ok) {
          throw new Error(`#432 E2E 发起 MCP OAuth 校验失败: HTTP ${secMcpStart.status}`);
        }
        const { state: secMcpState } = await secMcpStart.json();
        const mcpCbHtmlRes = await fetch(
          `${controlPlaneUrl}/api/mcp-oauth/callback?code=e2e_sec_mcp_code_432&state=${encodeURIComponent(secMcpState)}`
        );
        if (mcpCbHtmlRes.status !== 200) {
          throw new Error(`#432 MCP 回调页应返回 200，实际为 ${mcpCbHtmlRes.status}`);
        }
        const mcpCbHtml = await mcpCbHtmlRes.text();
        if (
          !mcpCbHtml.includes(JSON.stringify(webOrigin)) ||
          mcpCbHtml.includes("授权码（备用）") ||
          mcpCbHtml.includes("<code>e2e_sec_mcp_code_432</code>")
        ) {
          throw new Error("#432 MCP 回调页必须指定精确 targetOrigin 且移除备用授权码明文展示");
        }

        const invalidCbRes = await fetch(`${controlPlaneUrl}/api/mcp-oauth/callback?code=e2e_leak_432&state=invalid_state_432`);
        if (invalidCbRes.status !== 400) {
          throw new Error(`#432 无效 state 回调应返回 400，实际为 ${invalidCbRes.status}`);
        }
        const invalidCbHtml = await invalidCbRes.text();
        if (invalidCbHtml.includes("postMessage") || invalidCbHtml.includes("e2e_leak_432")) {
          throw new Error("#432 无效 state 回调页不得包含 postMessage 或授权码");
        }

        // 真实 Chromium 异源 opener 阻断验证（使用独立不监听 consoleErrors 的上下文）
        const probeCtx = await browser.newContext();
        try {
          const probePage = await probeCtx.newPage();
          await probePage.goto(adminUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });
          await probePage.evaluate(() => {
            window.__receivedOAuthMessages = [];
            window.addEventListener("message", (ev) => {
              window.__receivedOAuthMessages.push(ev.data);
            });
          });
          const popupPromise432 = probeCtx.waitForEvent("page", { timeout: 10_000 }).catch(() => null);
          const opened = await probePage.evaluate(
            (url) => Boolean(window.open(url, "probe-oauth-432")),
            ghCbUrl
          );
          if (!opened) {
            throw new Error("#432 异源探针窗口未打开");
          }
          const blockedPopup = await popupPromise432;
          if (blockedPopup && !blockedPopup.isClosed()) {
            await blockedPopup.waitForEvent("close", { timeout: 5_000 }).catch(() => {});
          }
          await probePage.waitForTimeout(300);
          const leakedCount = await probePage.evaluate(() =>
            (window.__receivedOAuthMessages || []).filter(
              (m) => m && typeof m === "object" && (m.code === "e2e_sec_gh_code_432" || m.type === "tracking-harness-cloud-connection-callback")
            ).length
          );
          if (leakedCount !== 0) {
            throw new Error(`#432 异源 opener (${adminUrl}) 不应收到任何 OAuth 授权码，实际收到 ${leakedCount} 条`);
          }
        } finally {
          await probeCtx.close();
        }

        await closeAnyModal(page);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });
        await setWorkbenchTheme(page, "light");
        await page.waitForTimeout(150);

        // 5) 云端网关硬拦截：自定义 settings.update / mcp.upsert 均被拒绝且 settings.get 不返回自定义连接
        const blockedUpdateRes = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "e2e-375-block-update",
            method: "settings.update",
            params: {
              mcpServers: [{ id: "e2e-blocked", name: "Blocked", transport: "stdio", command: "npx", args: [], enabled: true }]
            }
          })
        });
        const blockedUpdateJson = await blockedUpdateRes.json();
        if (!blockedUpdateJson.error) {
          throw new Error(`云端 settings.update 传入自定义 mcpServers 应被硬拦截，实际返回: ${JSON.stringify(blockedUpdateJson)}`);
        }

        const blockedUpsertRes = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "e2e-375-block-upsert",
            method: "mcp.upsert",
            params: {
              id: "e2e-blocked",
              name: "Blocked",
              transport: "stdio",
              command: "npx",
              args: [],
              enabled: true
            }
          })
        });
        const blockedUpsertJson = await blockedUpsertRes.json();
        if (!blockedUpsertJson.error) {
          throw new Error(`云端 mcp.upsert 传入自定义 MCP 应被硬拦截，实际返回: ${JSON.stringify(blockedUpsertJson)}`);
        }

        const blockedMcpUpdateRes = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "e2e-375-block-mcp-update",
            method: "mcp.update",
            params: {
              id: "e2e-blocked",
              name: "Blocked",
              transport: "stdio",
              command: "npx",
              args: [],
              enabled: true
            }
          })
        });
        const blockedMcpUpdateJson = await blockedMcpUpdateRes.json();
        if (!blockedMcpUpdateJson.error) {
          throw new Error(`云端 mcp.update 传入自定义 MCP 应被硬拦截，实际返回: ${JSON.stringify(blockedMcpUpdateJson)}`);
        }

        const getAfterRes = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: "e2e-375-get", method: "settings.get", params: {} })
        });
        const getAfterJson = await getAfterRes.json();
        if ((getAfterJson?.result?.mcpServers ?? []).length !== 0) {
          throw new Error(`云端 settings.get 不应返回自定义连接: ${JSON.stringify(getAfterJson?.result?.mcpServers)}`);
        }

        const telemetry = await collectDomTelemetry(page);
        return {
          screenshot,
          darkScreenshot,
          telemetry,
          darkDialogTelemetry: darkTelemetry
        };
      } finally {
        await closeAnyModal(page).catch(() => {});
        await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => {});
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
      const appearanceText = (await appearance.textContent()) ?? "";
      if (
        appearanceText.includes("设置界面外观、对话信息密度") ||
        appearanceText.includes("精简工具调用详情") ||
        appearanceText.includes("保留常用操作和结果详情") ||
        appearanceText.includes("完整展示推理轨迹与原始参数")
      ) {
        throw new Error(`外观设置仍存在冗长说明文案 (#400): ${appearanceText}`);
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
        await dialog.locator('[data-testid="usage-heatmap-section"]').waitFor({ state: "visible", timeout: 5_000 });
        await dialog.locator('[data-testid="heatmap-kpi-real-tokens"]').waitFor({ state: "visible", timeout: 5_000 });
        await dialog.locator('[data-testid="usage-range-today"]').click();
        await dialog.locator('[data-testid="usage-range-today"][aria-pressed="true"]').waitFor({ state: "visible", timeout: 5_000 });
        await page.waitForFunction(
          () => !document.querySelector('[data-testid="usage-range-7d"]')?.hasAttribute("disabled"),
          undefined,
          { timeout: 5_000 }
        );
        await dialog.locator('[data-testid="usage-range-7d"]').click();
        await dialog.locator('[data-testid="usage-range-7d"][aria-pressed="true"]').waitFor({ state: "visible", timeout: 5_000 });
        await page.waitForFunction(
          () => !document.querySelector('[data-testid="usage-range-30d"]')?.hasAttribute("disabled"),
          undefined,
          { timeout: 5_000 }
        );
        await dialog.locator('[data-testid="usage-range-30d"]').click();
        await dialog.locator('[data-testid="usage-range-30d"][aria-pressed="true"]').waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByText("同步中...").waitFor({ state: "hidden", timeout: 8_000 }).catch(() => {});

        const accountText = await dialog.innerText();
        if (
          !accountText.includes("用量概览") ||
          !accountText.includes("明细") ||
          !accountText.includes("网关模型明细") ||
          accountText.includes("个人配额与周期明细") ||
          accountText.includes("最近 53 周的每日用量") ||
          accountText.includes("当前组织暂未对你的成员身份设置显式配额上限") ||
          accountText.includes("网关调用计入中控台配额") ||
          accountText.includes(e2eAuth.accessToken)
        ) {
          throw new Error(`用量看板内容异常、保留旧教学旁白或疑似泄露令牌: ${accountText.slice(0, 400)}`);
        }
        if (
          (await dialog.locator('[data-testid="heatmap-help-real-tokens"], [data-testid="heatmap-selected-date-banner"]').count()) > 0
        ) {
          throw new Error("用量看板不应保留公式问号 tip 或高亮日期筛选横幅 (#478)");
        }

        // 验证概览 KPI 在 1440px 视口下单行排开
        const kpiRowCheck = await dialog.evaluate(() => {
          const items = Array.from(document.querySelectorAll('[data-testid="usage-overview-kpis"] > div'));
          const tops = items.map((el) => Math.round(el.getBoundingClientRect().top));
          const maxDiff = tops.length ? Math.max(...tops) - Math.min(...tops) : 999;
          return { count: items.length, tops, maxDiff };
        });
        if (kpiRowCheck.count !== 4 || kpiRowCheck.maxDiff > 2) {
          throw new Error(`用量概览 KPI 应单行 4 项排开: ${JSON.stringify(kpiRowCheck)}`);
        }

        // 验证零用量时收敛为安静单行空态 (#540)；存在用量数据时点击热力单元格切换「当日请求」
        const emptyHeatmap = dialog.locator('[data-testid="usage-heatmap-empty"]');
        const isZeroUsageEmpty = await emptyHeatmap.isVisible().catch(() => false);
        if (isZeroUsageEmpty) {
          const emptyText = (await emptyHeatmap.innerText()).trim();
          if (!emptyText.includes("暂无用量记录")) {
            throw new Error(`零用量热力图空态文案异常，实际: "${emptyText}"`);
          }
          if ((await dialog.locator('[data-testid^="heatmap-cell-"]').count()) > 0) {
            throw new Error("零用量时不应渲染 53 周热力图网格 (#540)");
          }
        } else {
          const lastHeatCell = dialog.locator('[data-testid^="heatmap-cell-"]').last();
          await lastHeatCell.waitFor({ state: "visible", timeout: 5_000 });
          await lastHeatCell.click();
          await dialog.locator('[data-testid="clear-heatmap-date-btn"]').waitFor({ state: "visible", timeout: 5_000 });
          const logsTitleOnDate = (await dialog.locator('[data-testid="gateway-usage-logs-title"]').innerText()).trim();
          if (!logsTitleOnDate.includes("当日请求")) {
            throw new Error(`点击热力日期后请求标题应为「当日请求」，实际: "${logsTitleOnDate}"`);
          }
          if ((await dialog.locator('[data-testid="heatmap-selected-date-banner"]').count()) > 0) {
            throw new Error("点击热力日期后不应渲染高亮筛选横幅 (#478)");
          }
          await dialog.locator('[data-testid="clear-heatmap-date-btn"]').click();
          await dialog.locator('[data-testid="clear-heatmap-date-btn"]').waitFor({ state: "hidden", timeout: 3_000 });
          const logsTitleCleared = (await dialog.locator('[data-testid="gateway-usage-logs-title"]').innerText()).trim();
          if (logsTitleCleared !== "请求列表") {
            throw new Error(`清除日期后请求标题应恢复「请求列表」，实际: "${logsTitleCleared}"`);
          }
        }

        // 验证请求列表标题条数与表格实际行数严格一致 (#492)
        const renderedLogRows = await dialog.locator('[data-testid="gateway-usage-logs-card"] tbody tr').count();
        const logsCountLocator = dialog.locator('[data-testid="gateway-usage-logs-count"]');
        const logsCountVisible = await logsCountLocator.isVisible().catch(() => false);
        if (renderedLogRows > 0) {
          const logsCountText = (await logsCountLocator.innerText()).trim();
          const expectedCountText = `最近 ${renderedLogRows} 条`;
          if (!logsCountVisible || logsCountText !== expectedCountText) {
            throw new Error(`请求列表标题条数应等于实际行数 (${expectedCountText})，实际: "${logsCountText}"`);
          }
        } else if (logsCountVisible) {
          const unexpectedCountText = (await logsCountLocator.innerText()).trim();
          throw new Error(`请求列表为空时不应对外展示条数标签，实际: "${unexpectedCountText}"`);
        }

        const dialogTelemetry = await collectDomTelemetry(page);
        if (dialogTelemetry.horizontalOverflowPx > 0 || dialogTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`03f 浅色模式遥测异常: ${JSON.stringify(dialogTelemetry)}`);
        }
        const lightScreenshot = await snap(page, "03f-settings-account-usage-light.png");

        await closeAnyModal(page);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });
        await setWorkbenchTheme(page, "dark");
        await page.waitForTimeout(200);

        await page.locator('button[title="设置"]').click();
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.locator('[data-testid="settings-nav-usage"]').click();
        await dialog.locator('[data-testid="account-usage-section"]').waitFor({ state: "visible", timeout: 8_000 });
        await dialog.getByText("同步中...").waitFor({ state: "hidden", timeout: 8_000 }).catch(() => {});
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
        if (await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => false)) {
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
        if (await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => false)) {
        }
      }
    });

    // 3g. 设置搜索无结果安静空态（#493）：去除「可尝试搜索」建议词，保留空态提示、返回按钮与正常检索
    await runScenario(scenarios, "03g-settings-search-empty", async () => {
      const dialog = page.locator('div[role="dialog"][aria-label="设置"]');
      const restoreWorkbenchPanels = async ({ strict = false } = {}) => {
        await closeAnyModal(page).catch(() => {});
        await dialog.waitFor({ state: "hidden", timeout: 3_000 }).catch(() => {});
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await page.waitForTimeout(150);
        const expandLeftBtn = page.getByRole("button", { name: "展开左侧导航栏", exact: true });
        if (await expandLeftBtn.isVisible().catch(() => false)) {
          await expandLeftBtn.click().catch(() => {});
        }
        const expandRightBtn = page.getByRole("button", { name: "展开右侧检查器", exact: true });
        if (await expandRightBtn.isVisible().catch(() => false)) {
          await expandRightBtn.click().catch(() => {});
        }
        if (strict) {
          await page.locator('aside[aria-label="左侧导航栏"] [data-testid="sidebar-account-trigger"]').waitFor({
            state: "visible",
            timeout: 5_000
          });
          await page.getByTestId("inspector-context-toggle").waitFor({ state: "visible", timeout: 5_000 });
          await setWorkbenchTheme(page, "light");
        } else {
          await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => {});
        }
      };

      try {
        await page.locator('button[title="设置"]').click();
        await dialog.waitFor({ state: "visible", timeout: 5_000 });

        const searchInput = dialog.getByTestId("settings-search-input");
        await searchInput.fill("不存在的设置项xyz");
        const emptyBox = dialog.getByTestId("settings-search-empty");
        await emptyBox.waitFor({ state: "visible", timeout: 5_000 });

        const emptyTextCompact = (await emptyBox.innerText()).replace(/\s+/g, "");
        if (
          emptyTextCompact !== "未找到与“不存在的设置项xyz”相关的设置项返回设置分类" ||
          emptyTextCompact.includes("可尝试搜索")
        ) {
          throw new Error(`03g 设置搜索无结果空态文案不符合预期 (#493): ${emptyTextCompact}`);
        }

        const dialogTelemetry = await collectDomTelemetry(page);
        if (dialogTelemetry.horizontalOverflowPx > 0 || dialogTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`03g 浅色模式弹窗遥测异常: ${JSON.stringify(dialogTelemetry)}`);
        }
        const lightScreenshot = await snap(page, "03g-settings-search-empty-light.png");

        // 点击「返回设置分类」清空搜索；输入有效关键词正常展示结果
        await emptyBox.getByRole("button", { name: "返回设置分类" }).click();
        await dialog.getByTestId("settings-search-results").waitFor({ state: "hidden", timeout: 3_000 });
        if ((await searchInput.inputValue()) !== "") {
          throw new Error("03g 点击「返回设置分类」后搜索框未清空");
        }
        await searchInput.fill("主题");
        await dialog.getByTestId("settings-search-hit-appearance-theme").waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByTestId("settings-search-reset-btn").click();
        await dialog.getByTestId("settings-search-results").waitFor({ state: "hidden", timeout: 3_000 });

        // 切换深色主题复核设置搜索无结果空态
        await closeAnyModal(page);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });
        await setWorkbenchTheme(page, "dark");
        await page.waitForTimeout(200);

        await page.locator('button[title="设置"]').click();
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByTestId("settings-search-input").fill("不存在的设置项xyz");
        await dialog.getByTestId("settings-search-empty").waitFor({ state: "visible", timeout: 5_000 });
        const darkEmptyCompact = (await dialog.getByTestId("settings-search-empty").innerText()).replace(/\s+/g, "");
        if (
          darkEmptyCompact !== "未找到与“不存在的设置项xyz”相关的设置项返回设置分类" ||
          darkEmptyCompact.includes("可尝试搜索")
        ) {
          throw new Error(`03g 深色模式空态文案不符合预期 (#493): ${darkEmptyCompact}`);
        }
        const darkDialogTelemetry = await collectDomTelemetry(page);
        if (
          !darkDialogTelemetry.darkTheme ||
          darkDialogTelemetry.horizontalOverflowPx > 0 ||
          darkDialogTelemetry.unlabeledVisibleButtonsCount > 0
        ) {
          throw new Error(`03g 深色模式弹窗遥测异常: ${JSON.stringify(darkDialogTelemetry)}`);
        }
        const darkScreenshot = await snap(page, "03g-settings-search-empty-dark.png");

        // 1024px 视口响应式检查（在截图后执行，退出时恢复 1440px 并重新展开左右面板）
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.waitForTimeout(150);
        const compactDialogTelemetry = await collectDomTelemetry(page);
        if (compactDialogTelemetry.horizontalOverflowPx > 0 || compactDialogTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`03g 1024px 视口弹窗遥测异常: ${JSON.stringify(compactDialogTelemetry)}`);
        }

        await restoreWorkbenchPanels({ strict: true });
        await page.waitForTimeout(150);
        const telemetry = await collectDomTelemetry(page);
        return {
          lightScreenshot,
          darkScreenshot,
          telemetry,
          dialogTelemetry,
          compactDialogTelemetry,
          darkDialogTelemetry
        };
      } finally {
        await restoreWorkbenchPanels();
      }
    });

    // 4. 流式对话 + Composer 扩展浮层
}
