import http from "node:http";
import { runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry } from "../helpers/dom-telemetry.mjs";
import { closeAnyModal, sendPrompt } from "../helpers/workbench-ui.mjs";

/**
 * 云端 Bot、群聊记忆/决策/例行、无人值守回执、不阻塞排队、@ 归属及 Memory 复用（27 ~ 32）。
 * @author ding.shichen
 */
export async function runCloudBotsCoreAndUnattendedScenarios(ctx) {
  const { webUrl, desktopUrl, serverUrl, controlPlaneUrl, browser, httpErrors, scenarios, attachListeners, snap, context, page, e2eCredentials, e2eAuth } = ctx;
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
          window.__DESKTOP_TEST_BRIDGE__ = {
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
        const desktopHiddenCounts = await dPage27.evaluate(() => ({
          mergedCreate: document.querySelectorAll('[data-testid="sidebar-cloud-im-create-btn"]').length,
          contactsBtn: document.querySelectorAll('[data-testid="sidebar-contacts-btn"]').length,
          newBotBtn: document.querySelectorAll('[data-testid="sidebar-new-bot-btn"]').length,
          directImSection: document.querySelectorAll('[data-testid="sidebar-cloud-direct-im-section"]').length,
          botsSection: document.querySelectorAll('[data-testid="sidebar-cloud-bots-section"]').length,
          groupsSection: document.querySelectorAll('[data-testid="sidebar-cloud-groups-section"]').length,
          chatsSection: document.querySelectorAll('[data-testid="sidebar-cloud-chats-section"]').length,
          botsAdd: document.querySelectorAll('[data-testid="sidebar-bots-section-add-btn"]').length,
          groupsAdd: document.querySelectorAll('[data-testid="sidebar-group-chats-section-add-btn"]').length
        }));
        if (Object.values(desktopHiddenCounts).some((count) => count !== 0)) {
          throw new Error(`27 Desktop 本机模式下不应出现云端通讯录、分段或创建 Bot / 建群按钮: ${JSON.stringify(desktopHiddenCounts)}`);
        }
        await desktopCtx27.close();
        desktopCtx27 = null;

        // 2) 登录 Web 云端工作台，确认通讯录按钮、Bots 旁 + 与群聊 + 无需悬停可见，再从 Bots 旁 + 创建「周报助手」并直入对话 (#282/#350)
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

        await wPage27.locator('[data-testid="sidebar-bots-section-add-btn"]').waitFor({ state: "visible", timeout: 10_000 });
        const sidebarEntryCheck27 = await wPage27.evaluate(() => {
          const aside = document.querySelector('aside[aria-label="左侧导航栏"]');
          if (!aside) return null;
          const contactsBtn = aside.querySelector('[data-testid="sidebar-contacts-btn"]');
          const botAdd = aside.querySelector('[data-testid="sidebar-bots-section-add-btn"]');
          const groupAdd = aside.querySelector('[data-testid="sidebar-group-chats-section-add-btn"]');
          return {
            mergedCreateCount: aside.querySelectorAll('[data-testid="sidebar-cloud-im-create-btn"]').length,
            legacyNewBotCount: aside.querySelectorAll('[data-testid="sidebar-new-bot-btn"]').length,
            hasContacts: Boolean(contactsBtn),
            hasBots: Boolean(aside.querySelector('[data-testid="sidebar-cloud-bots-section"]')),
            hasGroups: Boolean(aside.querySelector('[data-testid="sidebar-cloud-groups-section"]')),
            hasChats: Boolean(aside.querySelector('[data-testid="sidebar-cloud-chats-section"]')),
            botAddOpacity: botAdd ? getComputedStyle(botAdd).opacity : null,
            groupAddOpacity: groupAdd ? getComputedStyle(groupAdd).opacity : null,
            text: aside.textContent || ""
          };
        });
        if (
          !sidebarEntryCheck27 ||
          sidebarEntryCheck27.mergedCreateCount !== 0 ||
          sidebarEntryCheck27.legacyNewBotCount !== 0 ||
          !sidebarEntryCheck27.hasContacts ||
          !sidebarEntryCheck27.hasBots ||
          !sidebarEntryCheck27.hasGroups ||
          !sidebarEntryCheck27.hasChats ||
          sidebarEntryCheck27.botAddOpacity !== "1" ||
          sidebarEntryCheck27.groupAddOpacity !== "1" ||
          sidebarEntryCheck27.text.includes("暂无对话记录") ||
          sidebarEntryCheck27.text.includes("暂无对话")
        ) {
          throw new Error(`27 云端侧栏分段标题常驻或新建 Bot 可见性异常 (#282/#350): ${JSON.stringify(sidebarEntryCheck27)}`);
        }

        await wPage27.locator('[data-testid="sidebar-bots-section-add-btn"]').click();

        await wPage27.locator('[data-testid="create-bot-dialog-form"]').waitFor({ state: "visible", timeout: 5_000 });
        await wPage27.locator('[data-testid="create-bot-dialog-form"] [data-testid="bot-avatar-picker"]').waitFor({ state: "visible", timeout: 5_000 });
        const createBotLayout27 = await wPage27.evaluate(() => {
          const form = document.querySelector('[data-testid="create-bot-dialog-form"]');
          const nameInput = document.querySelector('[data-testid="create-bot-name-input"]');
          const instInput = document.querySelector('[data-testid="create-bot-instructions-input"]');
          const preview = document.querySelector('[data-testid="create-bot-avatar-preview"]');
          const picker = form?.querySelector('[data-testid="bot-avatar-picker"]');
          if (!form || !nameInput || !instInput || !preview || !picker) return null;
          const formRect = form.getBoundingClientRect();
          const nameRect = nameInput.getBoundingClientRect();
          const instRect = instInput.getBoundingClientRect();
          const previewRect = preview.getBoundingClientRect();
          const pickerRect = picker.getBoundingClientRect();
          const instStyle = getComputedStyle(instInput);
          return {
            nameLeft: Math.round(nameRect.left),
            instLeft: Math.round(instRect.left),
            nameWidthRatio: nameRect.width / formRect.width,
            instWidthRatio: instRect.width / formRect.width,
            avatarCenterOffset: previewRect.left + previewRect.width / 2 - (formRect.left + formRect.width / 2),
            stacked: previewRect.bottom <= pickerRect.top && pickerRect.bottom <= nameRect.top && nameRect.bottom <= instRect.top,
            resize: instStyle.resize,
            namePlaceholder: nameInput.getAttribute("placeholder"),
            instPlaceholder: instInput.getAttribute("placeholder")
          };
        });
        if (
          !createBotLayout27 ||
          Math.abs(createBotLayout27.nameLeft - createBotLayout27.instLeft) > 2 ||
          createBotLayout27.nameWidthRatio < 0.9 ||
          createBotLayout27.instWidthRatio < 0.9 ||
          Math.abs(createBotLayout27.avatarCenterOffset) > 2 ||
          !createBotLayout27.stacked ||
          createBotLayout27.resize !== "none" ||
          createBotLayout27.namePlaceholder !== null ||
          createBotLayout27.instPlaceholder !== null
        ) {
          throw new Error(`27 创建 Bot 弹窗排版/对齐/文案异常 (#304): ${JSON.stringify(createBotLayout27)}`);
        }
        const createDialogText27 = await wPage27.locator('[data-testid="create-bot-dialog-form"]').textContent();
        if (/裁剪|向导|支持\s*PNG/.test(createDialogText27 || "")) {
          throw new Error(`27 创建 Bot 弹窗不应包含裁剪向导或说明文案 (#281): ${createDialogText27}`);
        }
        const screenshotCreateAvatar = await snap(wPage27, "27e-cloud-create-bot-avatar.png");
        await wPage27.locator('[data-testid="create-bot-name-input"]').fill("周报助手");
        await wPage27.locator('[data-testid="create-bot-instructions-input"]').fill("负责汇总每周进展并跟进发布事项。");
        await wPage27.locator('[data-testid="create-bot-submit-btn"]').click();

        await wPage27.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === "周报助手",
          undefined,
          { timeout: 15_000 }
        );

        const assertNoWorkbenchChromeInIm = async (label, expectedKind) => {
          const check = await wPage27.evaluate(() => ({
            rightInspectorCount: document.querySelectorAll('aside[aria-label="右侧检查器"]').length,
            expandInspectorCount: document.querySelectorAll('button[aria-label="展开右侧检查器"]').length,
            terminalToggleCount: document.querySelectorAll('button[title="打开/关闭终端 (Ctrl+`)"]').length,
            diffToggleCount: document.querySelectorAll('button[title="打开/关闭 Diff 审查"]').length,
            filesToggleCount: document.querySelectorAll('button[title="打开/关闭文件浏览"]').length,
            traceToggleCount: document.querySelectorAll('[data-testid="inspector-toggle-trace-btn"]').length,
            browserToggleCount: document.querySelectorAll('button[title="打开/关闭内置浏览器 / noVNC"]').length,
            liveTodoCount: document.querySelectorAll('[data-live-todo-container], section[aria-label="待办清单"], section[aria-label="实时执行计划"]').length,
            compactionBannerCount: document.querySelectorAll('[data-testid="chat-compaction-banner"]').length,
            sessionErrorCardCount: document.querySelectorAll('[data-testid="session-error-card"]').length,
            mcpWarningCardCount: document.querySelectorAll('[data-testid="mcp-runtime-warning-card"]').length,
            clarificationCardCount: document.querySelectorAll('[data-testid="chat-clarification-card"]').length,
            approvalCardCount: document.querySelectorAll('[data-testid="chat-approval-card"]').length,
            takeoverCardCount: document.querySelectorAll('[data-testid="chat-takeover-card"]').length,
            popoverCount: document.querySelectorAll('[data-testid="group-members-popover"]').length,
            headerExportCount: document.querySelectorAll('[data-testid="workbench-export-btn"]').length,
            headerShareCount: document.querySelectorAll('[data-testid="header-share-session-btn"]').length,
            headerSideChatCount: document.querySelectorAll('button[title="侧边对话"]').length,
            artifactPaneCount: document.querySelectorAll('[data-testid="artifact-pane-header"]').length
          }));
          if (Object.values(check).some((count) => count !== 0)) {
            throw new Error(`27 ${label} 不应展示工作台检查器、顶栏工作台按钮、过程条、分屏或中断卡 (#264/#274/#287/#305/#307): ${JSON.stringify(check)}`);
          }
          const headerAvatarTestId = expectedKind === "group" ? "header-im-group-avatar" : "header-im-bot-avatar";
          const headerAvatarAudit = await wPage27.evaluate((avatarTid) => {
            const avatar = document.querySelector(`[data-testid="${avatarTid}"]`);
            const title = document.querySelector('[data-testid="workbench-header-title"]');
            if (!avatar || !title) return { hasAvatar: Boolean(avatar), hasTitle: Boolean(title) };
            const aRect = avatar.getBoundingClientRect();
            const tRect = title.getBoundingClientRect();
            return {
              hasAvatar: true,
              hasTitle: true,
              avatarBeforeTitle: aRect.right <= tRect.left + 4
            };
          }, headerAvatarTestId);
          if (!headerAvatarAudit.hasAvatar || !headerAvatarAudit.avatarBeforeTitle) {
            throw new Error(`27 ${label} 顶栏左侧缺少会话头像 (#309): ${JSON.stringify(headerAvatarAudit)}`);
          }
          const imPanel = wPage27.locator('[data-testid="im-right-panel"]');
          await imPanel.waitFor({ state: "visible", timeout: 5_000 });
          const panelAudit = await imPanel.evaluate((el) => {
            const panelRect = el.getBoundingClientRect();
            const detailsTab = el.querySelector('[data-testid="im-right-tab-details"]');
            const tabRect = detailsTab?.getBoundingClientRect();
            return {
              kind: el.getAttribute("data-im-kind"),
              detailsSelected: detailsTab?.getAttribute("aria-selected"),
              hasLibraryTab: Boolean(el.querySelector('[data-testid="im-right-tab-library"]')),
              hasMembersTab: Boolean(el.querySelector('[data-testid="im-right-tab-members"]')),
              hasLegacyCollapseCopy:
                Boolean(el.querySelector('[title="收起右侧栏"], [aria-label="收起右侧栏"]')) ||
                (el.textContent || "").includes("收起右侧栏"),
              firstChildIsHeader: el.firstElementChild?.getAttribute("data-testid") === "im-right-panel-header",
              tabTopOffset: tabRect ? Math.round(tabRect.top - panelRect.top) : -1,
              text: el.textContent || ""
            };
          });
          if (
            panelAudit.kind !== expectedKind ||
            panelAudit.detailsSelected !== "true" ||
            !panelAudit.hasLibraryTab ||
            panelAudit.hasMembersTab !== (expectedKind === "group") ||
            panelAudit.hasLegacyCollapseCopy ||
            !panelAudit.firstChildIsHeader ||
            panelAudit.tabTopOffset < 0 ||
            panelAudit.tabTopOffset > 16 ||
            /在线|运行中|收件箱|条记忆|例行任务|动态/.test(panelAudit.text)
          ) {
            throw new Error(`27 ${label} 右侧栏结构或文案异常 (#287/#310): ${JSON.stringify(panelAudit)}`);
          }
          await wPage27.keyboard.press("Control+Backquote");
          const terminalPaneCount = await wPage27.locator('section[aria-label="终端"]').count();
          if (terminalPaneCount !== 0) {
            throw new Error(`27 ${label} 按 Ctrl+\` 不应弹出终端面板 (#264)`);
          }
          await wPage27.keyboard.press("Control+Semicolon");
          if ((await wPage27.locator('aside[aria-label="侧边对话抽屉"]').count()) !== 0) {
            throw new Error(`27 ${label} 按 Ctrl+; 不应弹出侧边对话抽屉 (#305)`);
          }
        };

        await assertNoWorkbenchChromeInIm("Bot 私聊", "bot_dm");

        // 2.4) 验证 Bot 私聊空态欢迎区使用 BotAvatarView 且不含首字圆标 (#308)
        const emptyDmAudit27 = await wPage27.evaluate(() => {
          const emptyRoot = document.querySelector('[data-testid="empty-im-session"]');
          const avatar = emptyRoot?.querySelector('[data-testid="empty-im-bot-avatar"]');
          return {
            hasRoot: Boolean(emptyRoot),
            hasAvatar: Boolean(avatar),
            text: (emptyRoot?.textContent || "").trim()
          };
        });
        if (!emptyDmAudit27.hasRoot || !emptyDmAudit27.hasAvatar || emptyDmAudit27.text !== "周报助手") {
          throw new Error(`27 Bot 私聊空会话欢迎区头像或文案异常 (#308): ${JSON.stringify(emptyDmAudit27)}`);
        }

        // 2.5) 验证 Bot 私聊右侧「详情」头像大小/左对齐与「资料库」空态，及产物和文件写入资料库 (#287/#306/#307)
        const dmDetailCheck27 = await wPage27.evaluate(() => {
          const avatarEl = document.querySelector('[data-testid="im-detail-bot-avatar"]');
          const nameEl = document.querySelector('[data-testid="im-detail-name"]');
          const instEl = document.querySelector('[data-testid="im-detail-instructions"]');
          const aRect = avatarEl?.getBoundingClientRect();
          const nRect = nameEl?.getBoundingClientRect();
          const iRect = instEl?.getBoundingClientRect();
          return {
            name: nameEl?.textContent?.trim(),
            instructions: instEl?.textContent?.trim(),
            hasAvatar: Boolean(avatarEl),
            avatarWidth: aRect ? Math.round(aRect.width) : 0,
            avatarHeight: aRect ? Math.round(aRect.height) : 0,
            nameLeft: nRect ? Math.round(nRect.left) : -1,
            instLeft: iRect ? Math.round(iRect.left) : -1,
            avatarLeft: aRect ? Math.round(aRect.left) : -1
          };
        });
        if (
          dmDetailCheck27.name !== "周报助手" ||
          !dmDetailCheck27.instructions?.includes("负责汇总每周进展并跟进发布事项") ||
          !dmDetailCheck27.hasAvatar ||
          dmDetailCheck27.avatarWidth < 60 ||
          dmDetailCheck27.avatarHeight < 60 ||
          Math.abs(dmDetailCheck27.nameLeft - dmDetailCheck27.instLeft) > 2 ||
          Math.abs(dmDetailCheck27.nameLeft - dmDetailCheck27.avatarLeft) > 2
        ) {
          throw new Error(`27 Bot 私聊「详情」视觉层次或对齐异常 (#287/#306): ${JSON.stringify(dmDetailCheck27)}`);
        }
        await wPage27.locator('[data-testid="im-detail-bot-avatar"]').click();
        if ((await wPage27.locator('[data-testid="customize-bot-name-input"]').count()) !== 0) {
          throw new Error("27 点击右侧详情里的 Bot 头像不应进入自定义 (#287)");
        }
        await wPage27.locator('[data-testid="im-right-tab-tasks"]').click();
        const emptyTasksText27 = (await wPage27.locator('[data-testid="im-right-panel-tasks"]').textContent()) || "";
        if (emptyTasksText27.includes("暂无任务记录") || /共\s*0\s*项任务/.test(emptyTasksText27)) {
          throw new Error(`27 空任务页仍出现冗余空态说明或 0 项计数 (#333): ${emptyTasksText27}`);
        }
        await wPage27.locator('[data-testid="im-right-tab-library"]').click();
        const emptyLibText27 = (await wPage27.locator('[data-testid="im-library-list"]').textContent()) || "";
        const emptyLibNode27 = (await wPage27.locator('[data-testid="im-library-empty"]').textContent()) || "";
        if (emptyLibNode27.trim() !== "暂无文件" || emptyLibText27.includes("显示在这里")) {
          throw new Error(`27 空资料库应展示简洁空态「暂无文件」且不含冗余旁白 (#473): ${emptyLibText27}`);
        }
        await sendPrompt(wPage27, "[bot-artifact:html:周报看板]");
        await wPage27.waitForFunction(
          () => (document.querySelector('[data-testid="im-library-list"]')?.textContent || "").includes("周报看板"),
          undefined,
          { timeout: 15_000 }
        );
        await sendPrompt(wPage27, "[bot-write:/weekly-brief.md]");
        await wPage27.waitForFunction(
          () => (document.querySelector('[data-testid="im-library-list"]')?.textContent || "").includes("weekly-brief.md"),
          undefined,
          { timeout: 15_000 }
        );
        const dmLibText27 = (await wPage27.locator('[data-testid="im-library-list"]').textContent()) || "";
        if (/MEMORY|AGENTS/i.test(dmLibText27)) {
          throw new Error(`27 Bot 资料库不应暴露长期记忆或指令文件 (#287): ${dmLibText27}`);
        }
        const screenshotDmLibrary = await snap(wPage27, "27h-cloud-bot-dm-library.png");
        const chatColWidthBeforeLibOpen = await wPage27.evaluate(
          () => document.querySelector('[data-testid="main-conversation-column"]')?.getBoundingClientRect().width ?? 0
        );
        await wPage27.locator('[data-testid="im-library-item"]').filter({ hasText: "周报看板" }).first().click();
        await wPage27.locator('[data-testid="im-library-artifact-preview"]').waitFor({ state: "visible", timeout: 5_000 });
        const libPreviewCheck27 = await wPage27.evaluate(() => ({
          artifactPaneCount: document.querySelectorAll('[data-testid="artifact-pane-header"]').length,
          chatColWidthAfter: document.querySelector('[data-testid="main-conversation-column"]')?.getBoundingClientRect().width ?? 0
        }));
        if (
          libPreviewCheck27.artifactPaneCount !== 0 ||
          Math.abs(libPreviewCheck27.chatColWidthAfter - chatColWidthBeforeLibOpen) > 2
        ) {
          throw new Error(`27 点开资料库产物不得重新打开工作台分屏或挤窄对话区 (#307): ${JSON.stringify(libPreviewCheck27)}`);
        }
        await wPage27.locator('[data-testid="im-library-preview-back-btn"]').click();
        await wPage27.locator('[data-testid="im-library-list"]').waitFor({ state: "visible", timeout: 5_000 });
        await wPage27.locator('[data-testid="im-right-library-item-weekly"], [data-testid="im-library-item"]').filter({ hasText: "weekly-brief.md" }).first().click();
        await wPage27.locator('[data-testid="im-library-file-preview"]').waitFor({ state: "visible", timeout: 10_000 });
        const filePreviewModalCount27 = await wPage27.locator('[data-testid="file-preview-modal"]').count();
        const chatColWidthAfterFileOpen = await wPage27.evaluate(
          () => document.querySelector('[data-testid="main-conversation-column"]')?.getBoundingClientRect().width ?? 0
        );
        if (
          filePreviewModalCount27 !== 0 ||
          Math.abs(chatColWidthAfterFileOpen - chatColWidthBeforeLibOpen) > 2
        ) {
          throw new Error(`27 点开资料库文件应留在侧栏预览，不得弹出 FilePreviewModal (#316): modal=${filePreviewModalCount27}`);
        }
        await wPage27.locator('[data-testid="im-library-preview-back-btn"]').click();
        await wPage27.locator('[data-testid="im-library-list"]').waitFor({ state: "visible", timeout: 5_000 });
        await wPage27.locator('[data-testid="im-right-tab-details"]').click();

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
        if (
          createdBot.avatar?.kind !== "preset" ||
          createdBot.avatar?.presetId !== "spark" ||
          createdBot.avatar?.color !== "terracotta"
        ) {
          throw new Error(`27 未选头像创建应使用默认预置头像 (#281): ${JSON.stringify(createdBot.avatar)}`);
        }
        await wPage27.locator(`[data-testid="sidebar-bot-avatar-${createdBot.dmSessionId}"]`).waitFor({ state: "visible", timeout: 5_000 });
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
          await astCtxMenu.getByText("引用", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
          for (const forbidden of [
            "重新生成回复",
            "从此处分叉新会话",
            "回退到此检查点",
            "撤销本回合",
            "在侧边对话中继续追问",
            "在侧边对话中追问"
          ]) {
            if ((await astCtxMenu.getByText(forbidden).count()) > 0) {
              throw new Error(`27 ${label} Bot 回复右键菜单不应包含「${forbidden}」(#269/#273)`);
            }
          }
          await wPage27.keyboard.press("Escape");
          await astCtxMenu.waitFor({ state: "detached", timeout: 3_000 }).catch(() => {});

          // 划选助手回复文本后右键也不应出现「在侧边对话中追问」(#273)
          const selectedOk = await astBubble.evaluate((el) => {
            const prose =
              el.querySelector('[data-testid="im-message-prose"], [data-testid="editorial-prose-block"]') || el;
            const walker = document.createTreeWalker(prose, NodeFilter.SHOW_TEXT);
            let node = walker.nextNode();
            while (node && !(node.textContent || "").trim()) {
              node = walker.nextNode();
            }
            if (!node || !node.textContent) return false;
            const text = node.textContent.trim();
            const range = document.createRange();
            const start = node.textContent.indexOf(text[0]);
            range.setStart(node, Math.max(0, start));
            range.setEnd(node, Math.min(node.textContent.length, Math.max(0, start) + Math.min(4, text.length)));
            const sel = window.getSelection();
            if (!sel) return false;
            sel.removeAllRanges();
            sel.addRange(range);
            if (!sel.toString().trim()) return false;
            const rect = range.getBoundingClientRect();
            const target = prose instanceof HTMLElement ? prose : el;
            target.dispatchEvent(
              new MouseEvent("contextmenu", {
                bubbles: true,
                cancelable: true,
                clientX: Math.round(rect.left + Math.max(4, rect.width / 2)),
                clientY: Math.round(rect.top + Math.max(4, rect.height / 2))
              })
            );
            return true;
          });
          if (!selectedOk) {
            throw new Error(`27 ${label} 未能选中 Bot 回复文本以校验划选右键菜单 (#273)`);
          }
          await astCtxMenu.waitFor({ state: "visible", timeout: 5_000 });
          await astCtxMenu.getByText("复制选中内容", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
          await astCtxMenu.getByText("引用", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
          for (const forbidden of ["在侧边对话中追问", "在侧边对话中继续追问"]) {
            if ((await astCtxMenu.getByText(forbidden).count()) > 0) {
              throw new Error(`27 ${label} 划选菜单不应包含「${forbidden}」(#273)`);
            }
          }
          await wPage27.keyboard.press("Escape");
          await astCtxMenu.waitFor({ state: "detached", timeout: 3_000 }).catch(() => {});
          await wPage27.evaluate(() => window.getSelection()?.removeAllRanges());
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
        const slowStartDeadline1 = Date.now() + 10_000;
        let slowStarted1 = false;
        while (Date.now() < slowStartDeadline1) {
          const list = await rpcCloud27("bot.ticket.list", { sessionId: createdBot.dmSessionId }, "27-wait-slow-start-1");
          if (list.some((t) => !t.ended && t.state === "working")) {
            slowStarted1 = true;
            break;
          }
          await wPage27.waitForTimeout(100);
        }
        if (!slowStarted1) {
          throw new Error("27 第一轮慢任务未能进入执行中状态");
        }
        await wPage27.locator('[data-testid="composer-stop-btn"]').waitFor({ state: "visible", timeout: 10_000 });
        await wPage27.locator('[data-testid="composer-stop-btn"]').click();
        const stopDeadline1 = Date.now() + 12_000;
        let stoppedByBtn = false;
        while (Date.now() < stopDeadline1) {
          const list = await rpcCloud27("bot.ticket.list", { sessionId: createdBot.dmSessionId }, "27-poll-stop-btn");
          if (list.some((t) => t.state === "stopped") && !list.some((t) => !t.ended)) {
            stoppedByBtn = true;
            break;
          }
          await wPage27.waitForTimeout(150);
        }
        if (!stoppedByBtn) {
          throw new Error("27 点击 composer-stop-btn 后工单未能停止");
        }
        await wPage27.locator('[data-testid="bot-activity-status-bar"]').waitFor({ state: "detached", timeout: 5_000 }).catch(() => {});

        // 再发起一轮慢任务后直接口头输入「先停一下」叫停
        const ticketsBeforeStop2 = await rpcCloud27("bot.ticket.list", { sessionId: createdBot.dmSessionId }, "27-before-verbal-stop");
        const stoppedCountBefore2 = ticketsBeforeStop2.filter((t) => t.state === "stopped").length;
        await sendPrompt(wPage27, "[bot-slow-task:3800][bot-write:/e2e-should-not-exist-2.txt]");
        const slowStartDeadline2 = Date.now() + 10_000;
        let slowStarted2 = false;
        while (Date.now() < slowStartDeadline2) {
          const list = await rpcCloud27("bot.ticket.list", { sessionId: createdBot.dmSessionId }, "27-wait-slow-start-2");
          if (list.some((t) => !t.ended && t.state === "working")) {
            slowStarted2 = true;
            break;
          }
          await wPage27.waitForTimeout(100);
        }
        if (!slowStarted2) {
          throw new Error("27 第二轮慢任务未能进入执行中状态");
        }
        await wPage27.locator('[data-testid="bot-activity-status-bar"]').waitFor({ state: "visible", timeout: 10_000 });
        await sendPrompt(wPage27, "先停一下");
        const stopDeadline2 = Date.now() + 12_000;
        let stoppedByVerbal = false;
        while (Date.now() < stopDeadline2) {
          const list = await rpcCloud27("bot.ticket.list", { sessionId: createdBot.dmSessionId }, "27-poll-verbal-stop");
          const stoppedNow = list.filter((t) => t.state === "stopped").length;
          if (stoppedNow > stoppedCountBefore2 && !list.some((t) => !t.ended)) {
            stoppedByVerbal = true;
            break;
          }
          await wPage27.waitForTimeout(150);
        }
        if (!stoppedByVerbal) {
          throw new Error("27 口头发送「先停一下」后工单未能停止");
        }
        await wPage27.locator('[data-testid="bot-activity-status-bar"]').waitFor({ state: "detached", timeout: 5_000 }).catch(() => {});
        await wPage27.waitForTimeout(2_000);
        const stopAuditCheck = await wPage27.evaluate((startIdx) => {
          const allEls = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
          const postStopText = allEls
            .slice(startIdx)
            .map((el) => el.textContent || "")
            .join("\n");
          return {
            hasLateResult:
              postStopText.includes("已写入") ||
              postStopText.includes("已完成任务处理") ||
              postStopText.includes("e2e-should-not-exist"),
            hasResidentStatus: postStopText.includes("已唤醒") || postStopText.includes("已停止")
          };
        }, countBeforeStop1);
        if (stopAuditCheck.hasLateResult || stopAuditCheck.hasResidentStatus) {
          throw new Error(`27 Bot 对话叫停断言失败: ${JSON.stringify(stopAuditCheck)}`);
        }
        const stopBotScreenshot = await snap(wPage27, "27c-cloud-bot-stop-confirm.png");

        // 4) 从群聊分段标题旁 + 发起群聊 -> @ 点名名单 -> 非阻塞拍板短卡片（收起不等于答复 & 不锁输入栏）-> 口头例行任务
        await wPage27.locator('[data-testid="sidebar-group-chats-section-add-btn"]').click();
        await wPage27.locator('[data-testid="create-group-candidates-list"]').waitFor({ state: "visible", timeout: 5_000 });
        const groupDialogCheck27 = await wPage27.evaluate(() => {
          const form = document.querySelector('[data-testid="create-group-dialog-form"]');
          const titleEl = document.querySelector('[data-testid="create-group-title-input"]');
          const titleParentRect = titleEl?.parentElement?.getBoundingClientRect();
          const titleRect = titleEl?.getBoundingClientRect();
          const formText = form?.textContent || "";
          return {
            hasSplitBotHeader: formText.includes("选择 Bot"),
            hasSplitUserHeader: formText.includes("选择成员"),
            hasEmptyBotCopy: formText.includes("还没有 Bot"),
            placeholder: titleEl?.getAttribute("placeholder") || "",
            titleWidthRatio: titleParentRect && titleRect ? titleRect.width / titleParentRect.width : 0
          };
        });
        if (
          groupDialogCheck27.hasSplitBotHeader ||
          groupDialogCheck27.hasSplitUserHeader ||
          groupDialogCheck27.hasEmptyBotCopy ||
          groupDialogCheck27.placeholder.includes("留空则按成员名称生成") ||
          groupDialogCheck27.titleWidthRatio < 0.9
        ) {
          throw new Error(`27 发起群聊弹窗异常 (#271/#304): ${JSON.stringify(groupDialogCheck27)}`);
        }
        const createGroupDialogShot = await snap(wPage27, "27d-cloud-create-group-dialog.png");
        await wPage27.locator('[data-testid="create-group-title-input"]').fill("版本发布协同群");
        const nativeCheckboxCount27 = await wPage27
          .locator('[data-testid="create-group-dialog-form"] input[type="checkbox"]')
          .count();
        if (nativeCheckboxCount27 !== 0) {
          throw new Error(`27 发起群聊名单不应使用原生复选框 (#324): count=${nativeCheckboxCount27}`);
        }
        await wPage27
          .locator('[data-testid="create-group-candidates-list"] [data-testid^="create-group-candidate-"]')
          .first()
          .click();
        await wPage27.locator('[data-testid="create-group-submit-btn"]').click();

        await wPage27.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === "版本发布协同群",
          undefined,
          { timeout: 15_000 }
        );
        await assertNoWorkbenchChromeInIm("群聊", "group");
        await assertImComposerChrome("群聊");
        const emptyGroupAudit27 = await wPage27.evaluate(() => {
          const emptyRoot = document.querySelector('[data-testid="empty-im-session"]');
          const avatar = emptyRoot?.querySelector('[data-testid="empty-im-group-avatar"]');
          const heading = emptyRoot?.querySelector("h1");
          return {
            hasRoot: Boolean(emptyRoot),
            hasAvatar: Boolean(avatar),
            shape: avatar?.getAttribute("data-group-avatar-shape"),
            headingText: (heading?.textContent || "").trim(),
            childCount: emptyRoot ? emptyRoot.children.length : 0
          };
        });
        if (
          !emptyGroupAudit27.hasRoot ||
          !emptyGroupAudit27.hasAvatar ||
          emptyGroupAudit27.shape !== "circle" ||
          emptyGroupAudit27.headingText !== "版本发布协同群" ||
          emptyGroupAudit27.childCount !== 2
        ) {
          throw new Error(`27 群聊空会话欢迎区头像或文案异常 (#308): ${JSON.stringify(emptyGroupAudit27)}`);
        }
        const grpDetailCheck27 = await wPage27.evaluate(() => {
          const avatar = document.querySelector('[data-testid="im-detail-group-avatar"]');
          const rect = avatar?.getBoundingClientRect();
          const cs = avatar ? getComputedStyle(avatar) : null;
          return {
            name: document.querySelector('[data-testid="im-detail-name"]')?.textContent?.trim(),
            hasGroupAvatar: Boolean(avatar),
            shape: avatar?.getAttribute("data-group-avatar-shape"),
            width: rect ? Math.round(rect.width) : 0,
            height: rect ? Math.round(rect.height) : 0,
            borderRadius: cs?.borderRadius || "",
            instructionsCount: document.querySelectorAll('[data-testid="im-detail-instructions"]').length,
            panelText: document.querySelector('[data-testid="im-right-panel"]')?.textContent || ""
          };
        });
        if (
          grpDetailCheck27.name !== "版本发布协同群" ||
          !grpDetailCheck27.hasGroupAvatar ||
          grpDetailCheck27.shape !== "circle" ||
          grpDetailCheck27.width < 60 ||
          grpDetailCheck27.height < 60 ||
          grpDetailCheck27.instructionsCount !== 0 ||
          grpDetailCheck27.panelText.includes("负责汇总每周进展")
        ) {
          throw new Error(`27 群聊「详情」视觉层次或圆形头像异常 (#287/#306): ${JSON.stringify(grpDetailCheck27)}`);
        }
        // 切入群聊「资料库」不得串用私聊已生成的产物或文件
        await wPage27.locator('[data-testid="im-right-tab-library"]').click();
        const grpEmptyLibText27 = (await wPage27.locator('[data-testid="im-library-list"]').textContent()) || "";
        if (grpEmptyLibText27.includes("周报看板") || grpEmptyLibText27.includes("weekly-brief.md")) {
          throw new Error(`27 群聊「资料库」不得串入 Bot 私聊资料 (#287): ${grpEmptyLibText27}`);
        }
        await wPage27.locator('[data-testid="im-right-tab-details"]').click();
        const sessionsList27 = await rpcCloud27("session.list");
        const grp27 = sessionsList27.find((s) => s.kind === "group" && s.title === "版本发布协同群");
        if (grp27) createdSessionIds27.push(grp27.id);

        // 点击群顶栏头像按钮打开右侧「成员」页（无旧弹出层，只显示头像与名字，底部放添加成员，请出/退出按需出现）
        await wPage27.locator('[data-testid="header-group-members-btn"]').click();
        await wPage27.locator('[data-testid="im-right-panel-members"]').waitFor({ state: "visible", timeout: 5_000 });
        if ((await wPage27.locator('[data-testid="group-members-popover"]').count()) !== 0) {
          throw new Error("27 群成员已迁入右侧「成员」页，顶栏不应再打开弹出层名单 (#287)");
        }
        await wPage27.locator('[data-testid="im-right-tab-details"]').click();

        // 验证输入 @ 弹出跟聊天一样的成员名单
        const composerInput27 = wPage27.locator('[data-testid="composer-input"]');
        await composerInput27.click();
        await composerInput27.fill("@");
        await wPage27.locator('[data-testid="group-mention-menu"]').waitFor({ state: "visible", timeout: 5_000 });
        await wPage27.locator('[data-testid="group-mention-option-周报助手"]').click();
        await sendPrompt(wPage27, "@周报助手 [sa-attention] 对外群发版本发布公告");

        const decisionRegion = wPage27.locator('[data-testid="bot-attention-cards-region"]');
        await decisionRegion.waitFor({ state: "visible", timeout: 15_000 });
        await assertNoTurnMutationActionsInIm("群聊");
        const screenshotGroup = await snap(wPage27, "27b-cloud-group-and-decision-card.png");

        // 关掉卡片不等于答复，且不锁输入栏，继续口头约定每日例行任务
        await decisionRegion.locator('button[aria-label="暂时收起"]').first().click();
        await wPage27.locator('[data-testid="bot-attention-dismissed-bar"]').waitFor({ state: "visible", timeout: 5_000 });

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

        // 重新展开短卡片并点击同意继续
        const countBeforeApprove27 = await wPage27.locator('[data-message-role="assistant"]').count();
        await wPage27.locator('[data-testid="bot-attention-reopen-btn"]').click();
        await decisionRegion.locator('[data-testid^="bot-attention-approve-"]').first().click();
        await wPage27.waitForFunction(
          (prevCount) => {
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            return (
              msgs.length > prevCount &&
              !document.querySelector('[data-testid="bot-attention-cards-region"]') &&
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

        // 6) 验证侧栏右键 Bot 私聊与群聊不出现「移动到分组」、Bot 私聊不出现「重命名」(#270/#317)及服务端拒绝将 IM 会话移入会话分组
        const assertNoGroupMenuInImSidebar = async (sessionId, label, expectRename) => {
          const row = wPage27.locator(`[data-session-id="${sessionId}"]`);
          await row.waitFor({ state: "visible", timeout: 5_000 });
          await row.click({ button: "right" });
          const ctxMenu = wPage27.locator('div[role="menu"][aria-label="上下文菜单"]');
          await ctxMenu.waitFor({ state: "visible", timeout: 5_000 });
          await ctxMenu.getByText("置顶", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
          const renameCount = await ctxMenu.getByText("重命名", { exact: true }).count();
          if (expectRename ? renameCount === 0 : renameCount > 0) {
            throw new Error(`27 ${label} 侧栏右键「重命名」存在性异常 (#317): count=${renameCount}`);
          }
          if ((await ctxMenu.getByText("移动到分组").count()) > 0 || (await ctxMenu.getByText("+ 新建分组...").count()) > 0) {
            throw new Error(`27 ${label} 侧栏右键菜单不应包含「移动到分组」或「+ 新建分组...」(#270)`);
          }
          await wPage27.keyboard.press("Escape");
          await ctxMenu.waitFor({ state: "detached", timeout: 3_000 }).catch(() => {});
        };
        await assertNoGroupMenuInImSidebar(createdBot.dmSessionId, "Bot 私聊", false);
        if (grp27) {
          await wPage27.locator(`[data-testid="sidebar-group-avatar-${grp27.id}"]`).waitFor({ state: "visible", timeout: 5_000 });
          await assertNoGroupMenuInImSidebar(grp27.id, "群聊", true);
        }
        const tempSessionGroup27 = await rpcCloud27(
          "sessionGroup.create",
          { name: "E2E分组隔离验证" },
          "27-create-temp-group"
        );
        let sidebarSectionsScreenshot = "";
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

          // 7) 从群聊切回新建普通对话，确认右侧工作台检查器正常恢复 (#264)
          await wPage27.locator('aside[aria-label="左侧导航栏"]').getByRole("button", { name: "新建对话", exact: true }).click();
          await wPage27.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 10_000 });

          // 8) 刷新页面验证用户会话分组归属在「聊天」段下、空分组无「暂无对话」文案且三段常驻 (#282)
          await wPage27.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
          await wPage27.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });
          const chatGroupLoc = wPage27.locator(
            `[data-testid="sidebar-cloud-chats-section"] [data-testid="sidebar-session-group-${tempSessionGroup27.id}"]`
          );
          await chatGroupLoc.waitFor({ state: "visible", timeout: 10_000 });
          const sidebarGroupAudit27 = await wPage27.evaluate((gid) => {
            const aside = document.querySelector('aside[aria-label="左侧导航栏"]');
            const chats = aside?.querySelector('[data-testid="sidebar-cloud-chats-section"]');
            const grp = chats?.querySelector(`[data-testid="sidebar-session-group-${gid}"]`);
            const text = aside?.textContent || "";
            return {
              groupTitleFound: Boolean(grp && (grp.textContent || "").includes("E2E分组隔离验证")),
              hasEmptyCopy: text.includes("暂无对话") || text.includes("暂无对话记录"),
              mergedCreateCount: aside?.querySelectorAll('[data-testid="sidebar-cloud-im-create-btn"]').length ?? -1
            };
          }, tempSessionGroup27.id);
          if (
            !sidebarGroupAudit27.groupTitleFound ||
            sidebarGroupAudit27.hasEmptyCopy ||
            sidebarGroupAudit27.mergedCreateCount !== 0
          ) {
            throw new Error(`27 云端会话分组归属「聊天」段校验失败 (#282): ${JSON.stringify(sidebarGroupAudit27)}`);
          }
          sidebarSectionsScreenshot = await snap(wPage27, "27e-cloud-sidebar-sections.png");
        } finally {
          await rpcCloud27(
            "sessionGroup.delete",
            { groupId: tempSessionGroup27.id },
            "27-clean-temp-group"
          ).catch(() => {});
        }

        // 6b) Bot 头像与改名：点击群顶栏头像只开右侧「成员」页（不进自定义、无旧弹出层），仅对话消息头像进入自定义，上传图片与改名同步到全界面 (#281/#287)
        await wPage27.locator('[data-testid="header-group-members-btn"]').click();
        await wPage27.locator('[data-testid="im-right-panel-members"]').waitFor({ state: "visible", timeout: 5_000 });
        if (
          (await wPage27.locator('[data-testid="customize-bot-name-input"]').count()) !== 0 ||
          (await wPage27.locator('[data-testid="group-members-popover"]').count()) !== 0
        ) {
          throw new Error("27 点击群顶栏成员头像应只打开右侧「成员」页，不应打开自定义或弹出层 (#281/#287)");
        }
        await wPage27.locator('[data-testid="im-right-tab-details"]').click();

        const msgAvatarBtn27 = wPage27.locator('[data-testid^="msg-bot-avatar-btn-"]').first();
        await msgAvatarBtn27.waitFor({ state: "visible", timeout: 5_000 });
        await msgAvatarBtn27.click();
        await wPage27.locator('[data-testid="customize-bot-name-input"]').waitFor({ state: "visible", timeout: 10_000 });

        await wPage27.locator('[data-testid="customize-bot-avatar-trigger"]').click();
        await wPage27.locator('[data-testid="bot-avatar-picker"]').waitFor({ state: "visible", timeout: 5_000 });

        // 前端拦截非法 SVG 文件并显示一句短中文原因
        await wPage27.locator('[data-testid="bot-avatar-file-input"]').setInputFiles({
          name: "invalid.svg",
          mimeType: "image/svg+xml",
          buffer: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>")
        });
        await wPage27.waitForFunction(
          () => (document.querySelector('[data-testid="customize-bot-feedback"]')?.textContent || "").includes("仅支持 PNG、JPG、WebP 或 GIF 图片"),
          undefined,
          { timeout: 5_000 }
        );

        // 先试切预置形象与颜色，再直接上传合法 16x16 PNG 即用
        await wPage27.locator('[data-testid="bot-avatar-preset-feather"]').click();
        await wPage27.locator('[data-testid="bot-avatar-color-ocean"]').click();
        const e2eAvatarPngBuf = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGNQTX79nxLMMGrAqAGjBgwXAwBTenIf6qOsqQAAAABJRU5ErkJggg==",
          "base64"
        );
        await wPage27.locator('[data-testid="bot-avatar-file-input"]').setInputFiles({
          name: "bot-avatar.png",
          mimeType: "image/png",
          buffer: e2eAvatarPngBuf
        });
        await wPage27.waitForFunction(
          () => {
            const img = document.querySelector('[data-testid="customize-bot-avatar-preview"] img');
            return Boolean(img && img.complete && img.naturalWidth > 0);
          },
          undefined,
          { timeout: 10_000 }
        );
        const screenshotCustomizeAvatar = await snap(wPage27, "27f-cloud-bot-customize-avatar.png");

        await wPage27.locator('[data-testid="customize-bot-name-input"]').fill("发布总管");
        await wPage27.locator('[data-testid="customize-bot-save-btn"]').click();
        await wPage27.waitForFunction(
          () => (document.querySelector('[data-testid="customize-bot-feedback"]')?.textContent || "").trim() === "已保存",
          undefined,
          { timeout: 10_000 }
        );
        await wPage27.locator('button[aria-label="关闭弹窗"]').click();

        // 不刷新页面：验证侧栏名单、群消息归属、群顶栏与右侧「成员」页立即显示新名字与新上传头像
        await wPage27.locator('[data-testid="header-group-members-btn"]').click();
        await wPage27.locator('[data-testid="im-right-panel-members"]').waitFor({ state: "visible", timeout: 5_000 });
        await wPage27.waitForFunction(
          ({ dmSessionId, botId }) => {
            const sideRow = document.querySelector(`[data-session-id="${dmSessionId}"]`);
            const sideImg = document.querySelector(`[data-testid="sidebar-bot-avatar-${dmSessionId}"] img`);
            const msgSender = document.querySelector(`[data-testid^="group-msg-sender-"][data-bot-sender-id="${botId}"]`);
            const msgImg = msgSender?.querySelector("img");
            const memberRow = document.querySelector(`[data-testid="group-member-row-bot-${botId}"]`);
            const memberImg = memberRow?.querySelector("img");
            const imgReady = (img) => Boolean(img && img.complete && img.naturalWidth > 0);
            return Boolean(
              sideRow?.textContent?.includes("发布总管") &&
                imgReady(sideImg) &&
                msgSender?.textContent?.includes("发布总管") &&
                imgReady(msgImg) &&
                memberRow?.textContent?.includes("发布总管") &&
                imgReady(memberImg)
            );
          },
          { dmSessionId: createdBot.dmSessionId, botId: createdBot.id },
          { timeout: 10_000 }
        );
        const screenshotAvatarSynced = await snap(wPage27, "27g-cloud-bot-avatar-synced.png");
        await wPage27.locator('[data-testid="im-right-tab-details"]').click();

        // 点侧栏 Bot 头像仅切至私聊（不进自定义），且私聊消息归属与刷新后持久保持最新头像与名字
        await wPage27.locator(`[data-testid="sidebar-bot-avatar-${createdBot.dmSessionId}"]`).click();
        await wPage27.waitForFunction(
          (botId) => {
            const title = (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim();
            const dmSender = document.querySelector(`[data-testid^="bot-msg-sender-"][data-bot-sender-id="${botId}"]`);
            const img = dmSender?.querySelector("img");
            return (
              title === "发布总管" &&
              Boolean(dmSender?.textContent?.includes("发布总管")) &&
              Boolean(img && img.complete && img.naturalWidth > 0)
            );
          },
          createdBot.id,
          { timeout: 10_000 }
        );
        if ((await wPage27.locator('[data-testid="customize-bot-name-input"]').count()) !== 0) {
          throw new Error("27 点击侧栏 Bot 头像不应打开自定义 (#281)");
        }

        await wPage27.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
        await wPage27.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });
        await wPage27.waitForFunction(
          ({ dmSessionId, botId }) => {
            const title = (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim();
            const sideImg = document.querySelector(`[data-testid="sidebar-bot-avatar-${dmSessionId}"] img`);
            const dmSender = document.querySelector(`[data-testid^="bot-msg-sender-"][data-bot-sender-id="${botId}"]`);
            const dmImg = dmSender?.querySelector("img");
            const imgReady = (img) => Boolean(img && img.complete && img.naturalWidth > 0);
            return (
              title === "发布总管" &&
              imgReady(sideImg) &&
              Boolean(dmSender?.textContent?.includes("发布总管")) &&
              imgReady(dmImg)
            );
          },
          { dmSessionId: createdBot.dmSessionId, botId: createdBot.id },
          { timeout: 15_000 }
        );

        // Node 侧探测服务端头像安全边界：拒收伪造 PNG 魔数且未登录读取返回 401（不污染页面 httpErrors）
        const updatedBot27 = await rpcCloud27("bot.get", { botId: createdBot.id }, "27-bot-get-avatar");
        if (updatedBot27.avatar?.kind !== "upload" || !updatedBot27.avatar?.url) {
          throw new Error(`27 刷新后 bot.get 未持久化上传头像 (#281): ${JSON.stringify(updatedBot27.avatar)}`);
        }
        const spoofedUploadRes27 = await fetch(`${controlPlaneUrl}/api/bot-avatars`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            contentBase64: Buffer.from("fake-png-content").toString("base64"),
            mimeType: "image/png"
          })
        });
        if (spoofedUploadRes27.status !== 400) {
          throw new Error(`27 服务端应拒收伪造 PNG 魔数头像 (status=${spoofedUploadRes27.status})`);
        }
        const unauthAvatarRes27 = await fetch(`${controlPlaneUrl}${updatedBot27.avatar.url}`);
        if (unauthAvatarRes27.status !== 401) {
          throw new Error(`27 未登录读取 Bot 上传头像应返回 401 (status=${unauthAvatarRes27.status})`);
        }

        // 6c) 回归 #340/#342：带非默认预置头像创建新 Bot、自定义内切 Bot 保存保留已保存状态及切回预置头像、删 Bot 后发起群聊/现有群添加成员即时与刷新后均剔除
        await wPage27.locator('[data-testid="sidebar-bots-section-add-btn"]').click();
        const createForm340 = wPage27.locator('[data-testid="create-bot-dialog-form"]');
        await createForm340.waitFor({ state: "visible", timeout: 5_000 });
        await wPage27.locator('[data-testid="bot-avatar-picker"]').waitFor({ state: "visible", timeout: 5_000 });
        await wPage27.locator('[data-testid="bot-avatar-preset-compass"]').click();
        await wPage27.locator('[data-testid="bot-avatar-color-ocean"]').click();
        await wPage27.waitForFunction(
          () => {
            const p = document.querySelector('[data-testid="create-bot-avatar-preview"]');
            return (
              p?.getAttribute("data-bot-avatar-kind") === "preset" &&
              p?.getAttribute("data-bot-avatar-preset") === "compass" &&
              p?.getAttribute("data-bot-avatar-color") === "ocean"
            );
          },
          undefined,
          { timeout: 5_000 }
        );
        await wPage27.locator('[data-testid="create-bot-name-input"]').fill("预置头像临时助手");
        await wPage27.locator('[data-testid="create-bot-instructions-input"]').fill("验证新建预置头像与删除剔除。");
        await wPage27.locator('[data-testid="create-bot-submit-btn"]').click();

        await wPage27.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === "预置头像临时助手",
          undefined,
          { timeout: 15_000 }
        );
        const botsAfterTempCreate27 = await rpcCloud27("bot.list", {}, "27-list-temp-bot");
        const tempBot27 = botsAfterTempCreate27.find((b) => b.name === "预置头像临时助手");
        if (!tempBot27) throw new Error("27 创建预置头像临时助手失败 (#340)");
        createdBotIds27.push(tempBot27.id);
        createdSessionIds27.push(tempBot27.dmSessionId);

        const tempPresetCheck = await wPage27.evaluate((dmSessionId) => {
          const header = document.querySelector('[data-testid="header-im-bot-avatar"]');
          const detail = document.querySelector('[data-testid="im-detail-bot-avatar"]');
          const side = document.querySelector(`[data-testid="sidebar-bot-avatar-${dmSessionId}"]`);
          const pick = (el) => ({
            kind: el?.getAttribute("data-bot-avatar-kind"),
            preset: el?.getAttribute("data-bot-avatar-preset"),
            color: el?.getAttribute("data-bot-avatar-color")
          });
          return { header: pick(header), detail: pick(detail), side: pick(side) };
        }, tempBot27.dmSessionId);
        for (const [locName, val] of Object.entries(tempPresetCheck)) {
          if (val.kind !== "preset" || val.preset !== "compass" || val.color !== "ocean") {
            throw new Error(`27 创建非默认预置头像未同步至 ${locName} (#340): ${JSON.stringify(tempPresetCheck)}`);
          }
        }

        // 在「自定义」中跨 Bot 切换：上传图切回预置头像并保存，必须停留在目标 Bot 且持续展示「已保存」
        await wPage27.locator('aside[aria-label="左侧导航栏"] button:has-text("自定义")').first().click();
        await wPage27.locator('[data-testid="customize-bot-name-input"]').waitFor({ state: "visible", timeout: 10_000 });
        await wPage27.locator(`[data-testid="customize-select-bot-${createdBot.id}"]`).click();
        await wPage27.waitForFunction(
          () => (document.querySelector('[data-testid="customize-bot-name-input"]')?.value || "") === "发布总管",
          undefined,
          { timeout: 5_000 }
        );
        await wPage27.locator('[data-testid="customize-bot-avatar-trigger"]').click();
        await wPage27.locator('[data-testid="bot-avatar-preset-feather"]').click();
        await wPage27.locator('[data-testid="bot-avatar-color-sage"]').click();
        await wPage27.locator('[data-testid="customize-bot-save-btn"]').click();
        await wPage27.waitForFunction(
          () => (document.querySelector('[data-testid="customize-bot-feedback"]')?.textContent || "").trim() === "已保存",
          undefined,
          { timeout: 10_000 }
        );
        await wPage27.waitForTimeout(250);
        const afterPresetSaveCheck = await wPage27.evaluate(() => {
          const preview = document.querySelector('[data-testid="customize-bot-avatar-preview"]');
          return {
            name: document.querySelector('[data-testid="customize-bot-name-input"]')?.value || "",
            feedback: (document.querySelector('[data-testid="customize-bot-feedback"]')?.textContent || "").trim(),
            kind: preview?.getAttribute("data-bot-avatar-kind"),
            preset: preview?.getAttribute("data-bot-avatar-preset"),
            color: preview?.getAttribute("data-bot-avatar-color"),
            hasImg: Boolean(preview?.querySelector("img"))
          };
        });
        if (
          afterPresetSaveCheck.name !== "发布总管" ||
          afterPresetSaveCheck.feedback !== "已保存" ||
          afterPresetSaveCheck.kind !== "preset" ||
          afterPresetSaveCheck.preset !== "feather" ||
          afterPresetSaveCheck.color !== "sage" ||
          afterPresetSaveCheck.hasImg
        ) {
          throw new Error(`27 切回预置头像并保存后选中状态或反馈丢失 (#340): ${JSON.stringify(afterPresetSaveCheck)}`);
        }

        // 在「自定义」中选择临时助手并删除，随后立即打开「发起群聊」与现有群「添加成员」检验剔除 (#342)
        await wPage27.locator(`[data-testid="customize-select-bot-${tempBot27.id}"]`).click();
        await wPage27.waitForFunction(
          () => (document.querySelector('[data-testid="customize-bot-name-input"]')?.value || "") === "预置头像临时助手",
          undefined,
          { timeout: 5_000 }
        );
        await wPage27.locator('[data-testid="customize-bot-delete-btn"]').click();
        await wPage27.locator('[data-testid="customize-bot-delete-confirm-btn"]').click();
        await wPage27.waitForFunction(
          (deletedId) => !document.querySelector(`[data-testid="customize-select-bot-${deletedId}"]`),
          tempBot27.id,
          { timeout: 10_000 }
        );
        await wPage27.locator('button[aria-label="关闭弹窗"]').click();
        await wPage27.locator(`[data-session-id="${tempBot27.dmSessionId}"]`).waitFor({ state: "detached", timeout: 10_000 });

        await wPage27.locator('[data-testid="sidebar-group-chats-section-add-btn"]').click();
        const groupDialog342 = wPage27.locator('[data-testid="create-group-dialog-form"]');
        await groupDialog342.waitFor({ state: "visible", timeout: 5_000 });
        const groupDialogTextImmediate = (await groupDialog342.textContent()) || "";
        if (groupDialogTextImmediate.includes("预置头像临时助手") || !groupDialogTextImmediate.includes("发布总管")) {
          throw new Error(`27 删除 Bot 后「发起群聊」候选名单仍残留已删 Bot (#342): ${groupDialogTextImmediate}`);
        }
        const screenshotGroupNoDeletedBot = await snap(wPage27, "27h-cloud-bot-deleted-group-candidates.png");
        await groupDialog342.getByRole("button", { name: "取消", exact: true }).click();

        if (grp27) {
          await wPage27.locator(`[data-session-id="${grp27.id}"]`).click();
          await wPage27.locator('[data-testid="header-group-members-btn"]').click();
          await wPage27.locator('[data-testid="im-right-panel-members"]').waitFor({ state: "visible", timeout: 5_000 });
          const addToggle342 = wPage27.locator('[data-testid="group-members-add-toggle-btn"]');
          if ((await addToggle342.count()) > 0) {
            await addToggle342.click();
            await wPage27.waitForTimeout(150);
            if ((await wPage27.locator(`[data-testid="group-add-bot-${tempBot27.id}"]`).count()) !== 0) {
              throw new Error(`27 现有群聊「添加成员」候选仍残留已删 Bot (#342): ${tempBot27.id}`);
            }
          }
        }

        await wPage27.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
        await wPage27.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });
        await wPage27.locator('[data-testid="sidebar-group-chats-section-add-btn"]').click();
        await wPage27.locator('[data-testid="create-group-dialog-form"]').waitFor({ state: "visible", timeout: 5_000 });
        const groupDialogTextReload = (await wPage27.locator('[data-testid="create-group-dialog-form"]').textContent()) || "";
        if (groupDialogTextReload.includes("预置头像临时助手")) {
          throw new Error(`27 刷新页面后「发起群聊」候选仍残留已删 Bot (#342): ${groupDialogTextReload}`);
        }
        await wPage27.locator('[data-testid="create-group-dialog-form"]').getByRole("button", { name: "取消", exact: true }).click();

        // 7) 从群聊/Bot 对话切回新建普通对话，确认右侧工作台检查器正常恢复 (#264)
        await wPage27.locator('aside[aria-label="左侧导航栏"]').getByRole("button", { name: "新建对话", exact: true }).click();
        await wPage27.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 10_000 });

        return {
          screenshots: [
            screenshotDm,
            screenshotDmLibrary,
            screenshotCreateAvatar,
            screenshotCustomizeAvatar,
            screenshotAvatarSynced,
            screenshotGroupNoDeletedBot,
            stopBotScreenshot,
            createGroupDialogShot,
            screenshotGroup,
            screenshotCancel,
            ...(sidebarSectionsScreenshot ? [sidebarSectionsScreenshot] : [])
          ],
          screenshotDmLibrary,
          stopBotScreenshot,
          createGroupDialogShot,
          screenshotCreateAvatar,
          screenshotCustomizeAvatar,
          screenshotAvatarSynced,
          screenshotGroupNoDeletedBot,
          sidebarSectionsScreenshot,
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

    await runScenario(scenarios, "29-cloud-bot-unattended-result-and-silence", async () => {
      const rpcCloud29 = async (method, params = {}, id = `29-${method}`, sessionIdHeader) => {
        const headers = {
          "Content-Type": "application/json",
          Authorization: `Bearer ${e2eAuth.accessToken}`
        };
        if (sessionIdHeader) {
          headers["X-Session-Id"] = sessionIdHeader;
        }
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) {
          throw new Error(`29 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };

      const adminFetch29 = async (apiPath, init = {}) => {
        const headers = {
          Authorization: `Bearer ${e2eAuth.accessToken}`,
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(init.headers || {})
        };
        const res = await fetch(`${controlPlaneUrl}${apiPath}`, {
          ...init,
          headers
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(`29 Admin API ${apiPath} 失败 (${res.status}): ${JSON.stringify(body)}`);
        }
        return body;
      };

      let webCtx29 = null;
      let origCloudSettings29 = null;
      let cloudSettingsPatched29 = false;
      let origOrgBotModelId29;
      let orgBotModelPatched29 = false;
      let tempFailModel29 = null;
      const createdBotIds29 = [];
      const createdSessionIds29 = [];
      const createdRoutineIds29 = [];

      try {
        origCloudSettings29 = await rpcCloud29("settings.get", {}, "29-orig-cloud-settings");
        const cloudMock29 = (origCloudSettings29?.models ?? []).find(
          (m) => m.enabled !== false && (m.provider === "mock" || String(m.model).includes("mock"))
        );
        if (!cloudMock29) {
          throw new Error("29 未找到可用的云端 Mock 模型");
        }
        if (origCloudSettings29?.activeModelId !== cloudMock29.id) {
          await rpcCloud29("settings.update", { activeModelId: cloudMock29.id }, "29-select-cloud-mock");
          cloudSettingsPatched29 = true;
        }

        const orgInfo29 = await adminFetch29("/api/admin/organization");
        origOrgBotModelId29 = orgInfo29.botModelId ?? null;

        // 1) 打开独立浏览器上下文并通过 SSO 登录 Web 工作台
        webCtx29 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const wPage29 = await webCtx29.newPage();
        attachListeners(wPage29, "web-29-unattended-silence");
        await wPage29.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await wPage29.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup29] = await Promise.all([
          webCtx29.waitForEvent("page", { timeout: 15_000 }),
          wPage29.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup29.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup29.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup29.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup29.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup29.locator('button[type="submit"]').click();
        await wPage29.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });
        await wPage29.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 15_000 });

        // 2) 创建「巡检助手」Bot、等待首次建联结束，并创建群聊「巡检协同群」与旁路普通对照会话
        await wPage29.getByTestId("sidebar-bots-section-add-btn").click();
        await wPage29.locator('[data-testid="create-bot-name-input"]').fill("巡检助手");
        await wPage29
          .locator('[data-testid="create-bot-instructions-input"]')
          .fill("只汇报真正需要用户知道的结果，无异常保持安静；需要查进度或执行命令时直接完成并把有用结果送回原对话。");
        await wPage29.locator('[data-testid="create-bot-submit-btn"]').click();

        await wPage29.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === "巡检助手",
          undefined,
          { timeout: 15_000 }
        );

        const botsAfterCreate29 = await rpcCloud29("bot.list", {}, "29-bot-list");
        const watchBot = botsAfterCreate29.find((b) => b.name === "巡检助手");
        if (!watchBot) {
          throw new Error("29 未找到新创建的巡检助手 Bot");
        }
        createdBotIds29.push(watchBot.id);
        const dmSessionId = watchBot.dmSessionId;
        createdSessionIds29.push(dmSessionId);

        // #308 建联后呈现干净的空态居中头像视图，无需额外系统问候消息
        await wPage29.locator('[data-testid="empty-im-session"]').waitFor({ state: "visible", timeout: 10_000 });

        // 创建旁路对照普通会话，用于校验后台结果不误推到其他会话
        const otherSession = await rpcCloud29(
          "session.create",
          { title: "旁路对照会话-29" },
          "29-create-other-session"
        );
        createdSessionIds29.push(otherSession.id);

        // 创建群聊「巡检协同群」
        await wPage29.getByTestId("sidebar-group-chats-section-add-btn").click();
        await wPage29.locator('[data-testid="create-group-title-input"]').fill("巡检协同群");
        await wPage29
          .locator('[data-testid="create-group-candidates-list"] [data-testid^="create-group-candidate-"]', {
            hasText: "巡检助手"
          })
          .click();
        await wPage29.locator('[data-testid="create-group-submit-btn"]').click();

        await wPage29.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === "巡检协同群",
          undefined,
          { timeout: 15_000 }
        );
        const sessionsAfterGroup29 = await rpcCloud29("session.list", {}, "29-list-after-group");
        const grp29 = sessionsAfterGroup29.find((s) => s.kind === "group" && s.title === "巡检协同群");
        if (!grp29) {
          throw new Error("29 未找到新创建的巡检协同群");
        }
        const groupSessionId = grp29.id;
        createdSessionIds29.push(groupSessionId);

        const switchSessionInSidebar29 = async (sessionId, expectedTitle) => {
          const btn = wPage29.locator(`[data-session-id="${sessionId}"] button`).first();
          await btn.waitFor({ state: "visible", timeout: 10_000 });
          await btn.click();
          await wPage29.waitForFunction(
            (title) => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === title,
            expectedTitle,
            { timeout: 10_000 }
          );
        };

        // 3) 校验 Bot 私聊与群聊默认不提供虚拟电脑或桌面画面（AC 4）
        const assertNoVirtualDesktopInSession = async (sessionId, label) => {
          const envRes = await rpcCloud29("workspace.env", {}, `29-env-${label}`, sessionId);
          if (envRes?.vncAvailable !== false) {
            throw new Error(`29 ${label} 不应默认提供虚拟电脑/noVNC: ${JSON.stringify(envRes)}`);
          }
          const desktopProbe = await wPage29.evaluate(() => {
            const bodyText = document.body?.innerText || "";
            return {
              browserToggleCount: document.querySelectorAll('button[title="打开/关闭内置浏览器 / noVNC"]').length,
              openDesktopBtnCount: document.querySelectorAll('[data-testid="takeover-card-open-desktop-btn"]').length,
              vncViewerCount: document.querySelectorAll('[data-testid="desktop-vnc-viewer"]').length,
              browserPaneCount: document.querySelectorAll('section[aria-label*="浏览器"], section[aria-label*="桌面"]').length,
              mentionsVirtualDesktop:
                bodyText.includes("虚拟电脑") ||
                bodyText.includes("沙箱桌面") ||
                bodyText.includes("远程桌面") ||
                bodyText.includes("noVNC")
            };
          });
          if (
            desktopProbe.browserToggleCount !== 0 ||
            desktopProbe.openDesktopBtnCount !== 0 ||
            desktopProbe.vncViewerCount !== 0 ||
            desktopProbe.browserPaneCount !== 0 ||
            desktopProbe.mentionsVirtualDesktop
          ) {
            throw new Error(`29 ${label} 出现虚拟电脑或桌面画面入口: ${JSON.stringify(desktopProbe)}`);
          }
        };

        await assertNoVirtualDesktopInSession(groupSessionId, "群聊");
        await switchSessionInSidebar29(dmSessionId, "巡检助手");
        await assertNoVirtualDesktopInSession(dmSessionId, "Bot 私聊");
        await switchSessionInSidebar29(groupSessionId, "巡检协同群");

        // 4) 路径 A：群聊里交代后台定时任务后切到别的对话；后台到期跑完，结果只送回原群聊，不另开会话、不推到私聊或旁路会话，且屏蔽中间步骤（AC 1）
        const msgCountBeforeScheduleGrp = await wPage29.locator('[data-message-role="assistant"]').count();
        await sendPrompt(wPage29, "@巡检助手 每天早上 9 点帮我查一下版本构建结果");
        await wPage29.waitForFunction(
          (minCount) => {
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            return (
              msgs.length > minCount &&
              msgs.slice(minCount).some((el) => (el.textContent || "").includes("记下")) &&
              !document.querySelector('[data-testid="bot-activity-status-bar"]')
            );
          },
          msgCountBeforeScheduleGrp,
          { timeout: 15_000 }
        );

        let resultRoutine29 = null;
        const rtnDeadline29 = Date.now() + 10_000;
        while (Date.now() < rtnDeadline29) {
          const rList = await rpcCloud29("routine.list", {}, "29-poll-result-routine");
          resultRoutine29 = rList.find(
            (r) => r.botId === watchBot.id && r.targetSessionId === groupSessionId
          ) || null;
          if (resultRoutine29) break;
          await wPage29.waitForTimeout(200);
        }
        if (!resultRoutine29) {
          throw new Error("29 未在 routine.list 中找到群聊口头约定的例行任务");
        }
        createdRoutineIds29.push(resultRoutine29.id);

        const sessionIdsBeforeBgGrp = (await rpcCloud29("session.list", {}, "29-sess-before-bg-grp"))
          .map((s) => s.id)
          .sort();
        const isSubstantiveEvent29 = (e) => e?.event?.type !== "bot.router.state";
        const dmEventsBeforeBgGrp = (
          await rpcCloud29("session.get", { sessionId: dmSessionId }, "29-dm-before-bg-grp")
        ).events.filter(isSubstantiveEvent29).length;
        const otherEventsBeforeBgGrp = (
          await rpcCloud29("session.get", { sessionId: otherSession.id }, "29-other-before-bg-grp")
        ).events.filter(isSubstantiveEvent29).length;
        const grpEventsBeforeBgGrp = (
          await rpcCloud29("session.get", { sessionId: groupSessionId }, "29-grp-before-bg-grp")
        ).events.length;

        // 用户切出群聊，不必守在原群聊等待
        await switchSessionInSidebar29(dmSessionId, "巡检助手");
        const dmDomCountBeforeBgGrp = await wPage29.locator('[data-message-role="assistant"]').count();

        await rpcCloud29(
          "routine.trigger",
          { id: resultRoutine29.id, trigger: "cron" },
          "29-trigger-result-routine"
        );

        // 等待后台在原群聊产出最终结果（而非重新调度）
        let grpDetailAfterBg = null;
        const bgGrpDeadline = Date.now() + 20_000;
        while (Date.now() < bgGrpDeadline) {
          const det = await rpcCloud29("session.get", { sessionId: groupSessionId }, "29-poll-grp-bg");
          const newEvents = (det.events || []).slice(grpEventsBeforeBgGrp);
          if (
            newEvents.some(
              (e) =>
                e.event?.type === "message.completed" &&
                e.event?.sender?.id === watchBot.id &&
                (e.event?.content || "").includes("已完成")
            )
          ) {
            grpDetailAfterBg = det;
            break;
          }
          await wPage29.waitForTimeout(200);
        }
        if (!grpDetailAfterBg) {
          throw new Error("29 后台定时任务完成结果未送回原群聊");
        }

        // 校验未另开新会话、未串推到私聊与旁路会话
        const sessionIdsAfterBgGrp = (await rpcCloud29("session.list", {}, "29-sess-after-bg-grp"))
          .map((s) => s.id)
          .sort();
        if (JSON.stringify(sessionIdsAfterBgGrp) !== JSON.stringify(sessionIdsBeforeBgGrp)) {
          throw new Error(
            `29 后台办完事不应另开会话: before=${JSON.stringify(sessionIdsBeforeBgGrp)}, after=${JSON.stringify(sessionIdsAfterBgGrp)}`
          );
        }
        const dmEventsAfterBgGrp = (
          await rpcCloud29("session.get", { sessionId: dmSessionId }, "29-dm-after-bg-grp")
        ).events.filter(isSubstantiveEvent29).length;
        const otherEventsAfterBgGrp = (
          await rpcCloud29("session.get", { sessionId: otherSession.id }, "29-other-after-bg-grp")
        ).events.filter(isSubstantiveEvent29).length;
        const dmDomCountAfterBgGrp = await wPage29.locator('[data-message-role="assistant"]').count();
        if (
          dmEventsAfterBgGrp !== dmEventsBeforeBgGrp ||
          otherEventsAfterBgGrp !== otherEventsBeforeBgGrp ||
          dmDomCountAfterBgGrp !== dmDomCountBeforeBgGrp
        ) {
          throw new Error(
            `29 原群聊后台结果不应推送到其他会话 (dm=${dmEventsBeforeBgGrp}->${dmEventsAfterBgGrp}, other=${otherEventsBeforeBgGrp}->${otherEventsAfterBgGrp})`
          );
        }

        // 切回原群聊，核对结果真实呈现且无工具步骤过程、无「已唤醒」「正在整理记忆」、无 Toast
        await switchSessionInSidebar29(groupSessionId, "巡检协同群");
        await wPage29.waitForFunction(
          () =>
            Array.from(document.querySelectorAll('[data-message-role="assistant"]')).some((el) =>
              (el.textContent || "").includes("已完成")
            ),
          undefined,
          { timeout: 10_000 }
        );
        const grpNewEventsCheck = (grpDetailAfterBg.events || []).slice(grpEventsBeforeBgGrp);
        if (grpNewEventsCheck.some((e) => e.event?.type === "tool.started" || e.event?.type === "tool.completed")) {
          throw new Error("29 原群聊后台执行不应暴露逐步工具过程事件");
        }
        const grpUiProbe = await wPage29.evaluate(() => {
          const allText = Array.from(document.querySelectorAll('[data-message-role="assistant"]'))
            .map((el) => el.textContent || "")
            .join("\n");
          return {
            toolCards: document.querySelectorAll('[data-testid="tool-call-card"]').length,
            toasts: document.querySelectorAll('[data-testid="workbench-toast"]').length,
            hasWokenWord: allText.includes("已唤醒"),
            hasMemoryWord: allText.includes("正在整理记忆")
          };
        });
        if (
          grpUiProbe.toolCards !== 0 ||
          grpUiProbe.toasts !== 0 ||
          grpUiProbe.hasWokenWord ||
          grpUiProbe.hasMemoryWord
        ) {
          throw new Error(`29 原群聊结果呈现异常: ${JSON.stringify(grpUiProbe)}`);
        }
        const resultScreenshot = await snap(wPage29, "29a-cloud-bot-unattended-result-in-origin.png");

        await switchSessionInSidebar29(dmSessionId, "巡检助手");

        // 6) 无事可报时保持安静（AC 2）
        const countBeforeScheduleSilent = await wPage29.locator('[data-message-role="assistant"]').count();
        await sendPrompt(wPage29, "30分钟后巡检服务状态，无异常则保持安静");
        await wPage29.waitForFunction(
          (minCount) => {
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            return (
              msgs.length > minCount &&
              msgs.slice(minCount).some((el) => (el.textContent || "").includes("记下")) &&
              !document.querySelector('[data-testid="bot-activity-status-bar"]')
            );
          },
          countBeforeScheduleSilent,
          { timeout: 15_000 }
        );

        let silentRoutine29 = null;
        const silentRtnDeadline = Date.now() + 10_000;
        while (Date.now() < silentRtnDeadline) {
          const rList = await rpcCloud29("routine.list", {}, "29-poll-silent-routine");
          silentRoutine29 =
            rList.find(
              (r) =>
                r.botId === watchBot.id &&
                r.targetSessionId === dmSessionId &&
                r.id !== resultRoutine29.id
            ) || null;
          if (silentRoutine29) break;
          await wPage29.waitForTimeout(200);
        }
        if (!silentRoutine29) {
          throw new Error("29 未找到无异常静默巡检例行任务");
        }
        createdRoutineIds29.push(silentRoutine29.id);

        const dmEventsBeforeSilent = (
          await rpcCloud29("session.get", { sessionId: dmSessionId }, "29-dm-before-silent")
        ).events.filter(isSubstantiveEvent29).length;
        const dmDomAstBeforeSilent = await wPage29.locator('[data-message-role="assistant"]').count();
        const dmNoticeBeforeSilent = await wPage29.locator('[data-testid="bot-short-notice"]').count();
        const sessionIdsBeforeSilent = (await rpcCloud29("session.list", {}, "29-sess-before-silent"))
          .map((s) => s.id)
          .sort();

        await rpcCloud29(
          "routine.trigger",
          { id: silentRoutine29.id, trigger: "cron" },
          "29-trigger-silent-routine"
        );
        const silentExecDeadline = Date.now() + 10_000;
        let fired = false;
        while (Date.now() < silentExecDeadline) {
          const rList = await rpcCloud29("routine.list", {}, "29-check-silent-fired");
          const hit = rList.find((r) => r.id === silentRoutine29.id);
          if (hit?.enabled === false && hit.lastRunAt) {
            fired = true;
            break;
          }
          await wPage29.waitForTimeout(150);
        }
        if (!fired) throw new Error("29 静默任务未触发");
        // 等待足够窗口确保异步沙箱 NO_REPLY 已完全静默收尾且无延迟事件写入
        await wPage29.waitForTimeout(1_800);

        const dmEventsAfterSilent = (
          await rpcCloud29("session.get", { sessionId: dmSessionId }, "29-dm-after-silent")
        ).events.filter(isSubstantiveEvent29).length;
        const dmDomAstAfterSilent = await wPage29.locator('[data-message-role="assistant"]').count();
        const dmNoticeAfterSilent = await wPage29.locator('[data-testid="bot-short-notice"]').count();
        const sessionIdsAfterSilent = (await rpcCloud29("session.list", {}, "29-sess-after-silent"))
          .map((s) => s.id)
          .sort();
        const silentUiProbe = await wPage29.evaluate(() => {
          const allText = document.body?.innerText || "";
          return {
            activityBars: document.querySelectorAll('[data-testid="bot-activity-status-bar"]').length,
            toolCards: document.querySelectorAll('[data-testid="tool-call-card"]').length,
            toasts: document.querySelectorAll('[data-testid="workbench-toast"]').length,
            hasForbiddenTokens:
              allText.includes("已唤醒") ||
              allText.includes("正在整理记忆") ||
              allText.includes("NO_REPLY")
          };
        });
        if (
          dmEventsAfterSilent !== dmEventsBeforeSilent ||
          dmDomAstAfterSilent !== dmDomAstBeforeSilent ||
          dmNoticeAfterSilent !== dmNoticeBeforeSilent ||
          JSON.stringify(sessionIdsAfterSilent) !== JSON.stringify(sessionIdsBeforeSilent) ||
          silentUiProbe.activityBars !== 0 ||
          silentUiProbe.toolCards !== 0 ||
          silentUiProbe.toasts !== 0 ||
          silentUiProbe.hasForbiddenTokens
        ) {
          throw new Error(
            `29 无事可报时未能保持安静: events ${dmEventsBeforeSilent}->${dmEventsAfterSilent}, domAst ${dmDomAstBeforeSilent}->${dmDomAstAfterSilent}, notices ${dmNoticeBeforeSilent}->${dmNoticeAfterSilent}, ui=${JSON.stringify(silentUiProbe)}`
          );
        }

        // 7) 拍板卡片等待过久仅给一句短中文提醒，且幂等不刷屏、不弹 Toast（AC 3）
        await sendPrompt(wPage29, "[sa-attention] 清理过期缓存目录");
        await wPage29.locator('[data-testid="bot-attention-cards-region"]').waitFor({ state: "visible", timeout: 15_000 });
        const notices = wPage29.getByTestId("bot-short-notice");
        await notices.filter({ hasText: "仍在等待确认" }).waitFor({ timeout: 15_000 });
        if (await notices.count() !== 1 || await wPage29.getByTestId("workbench-toast").count()) {
          throw new Error("29 拍板等待过久应只显示一条短提醒");
        }

        // 8) 后台失败只给一句短中文提醒，不刷一串状态、不弹跟进 Toast（AC 3）
        const adminModels29 = await adminFetch29("/api/admin/models");
        const mockAdminModel29 =
          adminModels29.find((m) => m.id === cloudMock29.id) ||
          adminModels29.find((m) => m.enabled && m.providerId);
        if (!mockAdminModel29) {
          throw new Error("29 未找到用于派生临时失败模型的组织供应商");
        }
        tempFailModel29 = await adminFetch29("/api/admin/models", {
          method: "POST",
          body: JSON.stringify({
            providerId: mockAdminModel29.providerId,
            modelKey: "mock-temp-fail-272",
            label: "临时故障模型-272",
            enabled: true
          })
        });
        await adminFetch29("/api/admin/organization", {
          method: "PATCH",
          body: JSON.stringify({ botModelId: tempFailModel29.id })
        });
        orgBotModelPatched29 = true;
        await adminFetch29("/api/admin/models", {
          method: "POST",
          body: JSON.stringify({
            id: tempFailModel29.id,
            providerId: tempFailModel29.providerId,
            modelKey: "mock-temp-fail-272",
            label: "临时故障模型-272",
            enabled: false
          })
        });

        const noticeCountBeforeFail = await wPage29.locator('[data-testid="bot-short-notice"]').count();
        const astCountBeforeFail = await wPage29.locator('[data-message-role="assistant"]').count();
        await sendPrompt(wPage29, "帮我核对当前配置");

        await wPage29.waitForFunction(
          (prevNoticeCount) =>
            document.querySelectorAll('[data-testid="bot-short-notice"]').length === prevNoticeCount + 1 &&
            !document.querySelector('[data-testid="bot-activity-status-bar"]'),
          noticeCountBeforeFail,
          { timeout: 15_000 }
        );
        await wPage29.waitForTimeout(300);

        const noticeCountAfterFail = await wPage29.locator('[data-testid="bot-short-notice"]').count();
        const astCountAfterFail = await wPage29.locator('[data-message-role="assistant"]').count();
        const failNoticeText = (
          await wPage29.locator('[data-testid="bot-short-notice"]').last().innerText()
        ).trim();
        const toastCountAfterFail = await wPage29.locator('[data-testid="workbench-toast"]').count();
        const dmAfterFailDet = await rpcCloud29("session.get", { sessionId: dmSessionId }, "29-dm-after-fail");
        const runFailedEvents = (dmAfterFailDet.events || []).filter(
          (e) => e.event?.type === "bot.notice" && e.event?.reason === "run_failed"
        );
        if (
          noticeCountAfterFail !== noticeCountBeforeFail + 1 ||
          astCountAfterFail !== astCountBeforeFail ||
          !failNoticeText.includes("Bot 运行模型已停用") ||
          failNoticeText.length > 80 ||
          toastCountAfterFail !== 0 ||
          runFailedEvents.length !== 1
        ) {
          throw new Error(
            `29 失败短提醒断言失败: notices=${noticeCountBeforeFail}->${noticeCountAfterFail}, ast=${astCountBeforeFail}->${astCountAfterFail}, text=${failNoticeText}, toasts=${toastCountAfterFail}, events=${runFailedEvents.length}`
          );
        }

        // 立即恢复组织 botModelId 并清理临时故障模型，避免影响后续校验
        await adminFetch29("/api/admin/organization", {
          method: "PATCH",
          body: JSON.stringify({ botModelId: origOrgBotModelId29 ?? null })
        });
        orgBotModelPatched29 = false;
        await adminFetch29(`/api/admin/models/${encodeURIComponent(tempFailModel29.id)}`, {
          method: "DELETE"
        });
        tempFailModel29 = null;

        return { screenshot: resultScreenshot };
      } finally {
        if (webCtx29) await webCtx29.close().catch(() => {});
        if (orgBotModelPatched29) {
          await adminFetch29("/api/admin/organization", {
            method: "PATCH",
            body: JSON.stringify({ botModelId: origOrgBotModelId29 ?? null })
          }).catch(() => {});
        }
        if (tempFailModel29?.id) {
          await adminFetch29(`/api/admin/models/${encodeURIComponent(tempFailModel29.id)}`, {
            method: "DELETE"
          }).catch(() => {});
        }
        if (cloudSettingsPatched29 && origCloudSettings29?.activeModelId !== undefined) {
          await rpcCloud29(
            "settings.update",
            { activeModelId: origCloudSettings29.activeModelId },
            "29-restore-cloud-mock"
          ).catch(() => {});
        }
        for (const rId of createdRoutineIds29) {
          await rpcCloud29("routine.delete", { id: rId }, "29-clean-rtn").catch(() => {});
        }
        for (const sId of createdSessionIds29) {
          await rpcCloud29("session.delete", { sessionId: sId }, "29-clean-sess").catch(() => {});
        }
        for (const bId of createdBotIds29) {
          await rpcCloud29("bot.delete", { botId: bId }, "29-clean-bot").catch(() => {});
        }
      }
    });

    // 30. Issue #275：拍板短卡片待批时不锁输入、不挡同一 Bot 后续结果，且群里不当群公告
    await runScenario(scenarios, "30-cloud-bot-pending-card-does-not-block", async () => {
      const rpcCloud30 = async (method, params = {}, id = `30-${method}`) => {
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
          throw new Error(`30 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };

      let webCtx30A = null;
      let webCtx30B = null;
      let origCloudSettings30 = null;
      let cloudSettingsPatched30 = false;
      const createdBotIds30 = [];
      const createdSessionIds30 = [];
      const suffix30 = Date.now();
      const memberBCreds = {
        email: `e2e-member-275-${suffix30}@tracking-harness.dev`,
        displayName: "群协作同事275",
        password: "MemberPass275!",
        orgRole: "member"
      };

      try {
        origCloudSettings30 = await rpcCloud30("settings.get", {}, "30-orig-cloud-settings");
        const cloudMock30 = (origCloudSettings30?.models ?? []).find(
          (m) => m.enabled !== false && (m.provider === "mock" || String(m.model).includes("mock"))
        );
        if (cloudMock30 && origCloudSettings30?.activeModelId !== cloudMock30.id) {
          await rpcCloud30("settings.update", { activeModelId: cloudMock30.id }, "30-select-cloud-mock");
          cloudSettingsPatched30 = true;
        }

        // 1) 创建组织第二名成员用于校验群内「不当群公告」
        const createUserRes = await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify(memberBCreds)
        });
        if (!createUserRes.ok) {
          throw new Error(`30 创建第二名成员失败: HTTP ${createUserRes.status} ${await createUserRes.text()}`);
        }
        const createdUserPayload = await createUserRes.json();
        const memberBUserId = createdUserPayload?.userId || createdUserPayload?.id;
        if (!memberBUserId) {
          throw new Error(`30 创建成员未返回 userId: ${JSON.stringify(createdUserPayload)}`);
        }

        // 2) 成员 A 登录 Web 工作台，创建 Bot「发布审批助手」与群聊「审批协同群275」
        webCtx30A = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page30A = await webCtx30A.newPage();
        attachListeners(page30A, "web-30-member-a");
        await page30A.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page30A.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup30A] = await Promise.all([
          webCtx30A.waitForEvent("page", { timeout: 15_000 }),
          page30A.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup30A.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup30A.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup30A.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup30A.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup30A.locator('button[type="submit"]').click();
        await page30A.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        await page30A.getByTestId("sidebar-bots-section-add-btn").click();
        await page30A.locator('[data-testid="create-bot-name-input"]').fill("发布审批助手");
        await page30A.locator('[data-testid="create-bot-instructions-input"]').fill("负责处理发布审批与每日清单汇总。");
        await page30A.locator('[data-testid="create-bot-submit-btn"]').click();
        await page30A.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === "发布审批助手",
          undefined,
          { timeout: 15_000 }
        );

        const bots30 = await rpcCloud30("bot.list", {}, "30-bot-list");
        const approvalBot = bots30.find((b) => b.name === "发布审批助手");
        if (!approvalBot) throw new Error("30 未找到新创建的发布审批助手");
        createdBotIds30.push(approvalBot.id);
        createdSessionIds30.push(approvalBot.dmSessionId);

        // 发起群聊（包含成员 A + 成员 B + 发布审批助手）
        await page30A.getByTestId("sidebar-group-chats-section-add-btn").click();
        await page30A.locator('[data-testid="create-group-candidates-list"]').waitFor({ state: "visible", timeout: 5_000 });
        await page30A.locator('[data-testid="create-group-title-input"]').fill("审批协同群275");
        await page30A.locator(`[data-testid="create-group-candidate-bot-${approvalBot.id}"]`).click();
        await page30A.locator(`[data-testid="create-group-candidate-user-${memberBUserId}"]`).click();
        await page30A.locator('[data-testid="create-group-submit-btn"]').click();
        await page30A.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === "审批协同群275",
          undefined,
          { timeout: 15_000 }
        );

        const sessions30 = await rpcCloud30("session.list", {}, "30-session-list");
        const grp30 = sessions30.find((s) => s.kind === "group" && s.title === "审批协同群275");
        if (!grp30) throw new Error("30 未找到创建的群聊「审批协同群275」");
        createdSessionIds30.push(grp30.id);

        // 3) AC 1：发出需拍板消息 -> 验证短卡片仅含待批动作与关键后果 + 同意/拒绝，无冗余说明书或徽章
        await sendPrompt(page30A, "@发布审批助手 [sa-attention] 对外群发版本发布公告");
        const decisionRegion30 = page30A.locator('[data-testid="bot-attention-cards-region"]');
        await decisionRegion30.waitFor({ state: "visible", timeout: 15_000 });
        const cardAudit30 = await decisionRegion30.evaluate((el) => {
          const text = (el.textContent || "").trim();
          const buttons = Array.from(el.querySelectorAll("button")).map((b) => (b.textContent || "").trim());
          const cardEl = el.querySelector('[data-testid^="bot-attention-card-"]');
          const inputEl = el.querySelector('[data-testid^="bot-attention-input-"]');
          const approveBtn = el.querySelector('[data-testid^="bot-attention-approve-"]');
          const cardRect = cardEl?.getBoundingClientRect();
          const cardStyle = cardEl ? getComputedStyle(cardEl) : null;
          const cardPad = cardStyle
            ? parseFloat(cardStyle.paddingLeft || "0") + parseFloat(cardStyle.paddingRight || "0")
            : 0;
          const cardInnerWidth = cardRect ? cardRect.width - cardPad : 0;
          const inputRect = inputEl?.getBoundingClientRect();
          const approveRect = approveBtn?.getBoundingClientRect();
          return {
            text,
            buttons,
            cardCount: el.querySelectorAll('[data-testid^="bot-attention-card-"]').length,
            inputPlaceholder: inputEl?.getAttribute("placeholder") ?? null,
            inputFullWidthRatio: cardInnerWidth > 0 && inputRect ? inputRect.width / cardInnerWidth : 0,
            buttonsBelowInput: Boolean(
              inputRect && approveRect && approveRect.top >= inputRect.bottom + 2
            )
          };
        });
        if (
          cardAudit30.cardCount !== 1 ||
          !cardAudit30.text.includes("对外群发版本发布公告") ||
          !cardAudit30.buttons.includes("同意继续") ||
          !cardAudit30.buttons.includes("暂不执行") ||
          !cardAudit30.buttons.includes("发送") ||
          cardAudit30.inputPlaceholder !== "输入补充回复…" ||
          cardAudit30.inputFullWidthRatio < 0.9 ||
          !cardAudit30.buttonsBelowInput ||
          /已同步|健康|如何审批|收起卡片不会拒绝任务|输入回复或点击操作后将继续执行/.test(cardAudit30.text)
        ) {
          throw new Error(`30 「待你回答」短卡片内容或分层表单布局不符合规范 (#327/#332): ${JSON.stringify(cardAudit30)}`);
        }
        const pendingCardMemberAScreenshot = await snap(page30A, "30a-pending-decision-card-member-a.png");

        // 4) AC 2 & AC 3：卡片仍处于待批可见态、绝不关掉也不答复，输入栏保持可用且同一 Bot 仍可办完后续事项
        const input30A = page30A.locator('[data-testid="composer-input"]');
        if (!(await input30A.isEnabled())) {
          throw new Error("30 待批短卡片可见时输入栏被意外锁定 (#327)");
        }
        await sendPrompt(page30A, "@发布审批助手 帮我汇总一下今天的发布清单");
        await page30A.waitForFunction(
          () => {
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            return (
              msgs.some((el) => (el.textContent || "").includes("今天的发布清单")) &&
              !document.querySelector('[data-testid="bot-activity-status-bar"]')
            );
          },
          undefined,
          { timeout: 15_000 }
        );
        const cardCountAfterNextResult = await page30A.locator('[data-testid^="bot-attention-card-"]').count();
        if (cardCountAfterNextResult !== 1) {
          throw new Error(`30 同一 Bot 办完后续事项后「待你回答」卡片应仍保持可见待批态，实际数量=${cardCountAfterNextResult}`);
        }
        const pendingCardNonblockingScreenshot = await snap(page30A, "30b-pending-card-still-visible-after-next-result.png");

        // 5) AC 4：成员 B 在独立浏览器上下文登录并打开同一群聊，确认能看正常消息但看不到属于成员 A 的卡片（含刷新重放）
        webCtx30B = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page30B = await webCtx30B.newPage();
        attachListeners(page30B, "web-30-member-b");
        await page30B.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page30B.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup30B] = await Promise.all([
          webCtx30B.waitForEvent("page", { timeout: 15_000 }),
          page30B.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup30B.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup30B.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup30B.locator('input[aria-label="邮箱"]').fill(memberBCreds.email);
        await popup30B.locator('input[aria-label="密码"]').fill(memberBCreds.password);
        await popup30B.locator('button[type="submit"]').click();
        await page30B.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        await page30B.locator(`[data-session-id="${grp30.id}"]`).waitFor({ state: "visible", timeout: 15_000 });
        await page30B.locator(`[data-session-id="${grp30.id}"]`).click();
        await page30B.waitForFunction(
          () => {
            const title = (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim();
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            return title === "审批协同群275" && msgs.some((el) => (el.textContent || "").includes("今天的发布清单"));
          },
          undefined,
          { timeout: 15_000 }
        );
        const memberBDecisionCheck = await page30B.evaluate(() => ({
          regionCount: document.querySelectorAll('[data-testid="bot-attention-cards-region"]').length,
          cardCount: document.querySelectorAll('[data-testid^="bot-attention-card-"]').length,
          dismissedBarCount: document.querySelectorAll('[data-testid="bot-attention-dismissed-bar"]').length
        }));
        if (
          memberBDecisionCheck.regionCount !== 0 ||
          memberBDecisionCheck.cardCount !== 0 ||
          memberBDecisionCheck.dismissedBarCount !== 0
        ) {
          throw new Error(`30 群内无关成员 B 不应把待回答卡片当群公告看到 (#327): ${JSON.stringify(memberBDecisionCheck)}`);
        }
        await page30B.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
        await page30B.waitForFunction(
          () => {
            const title = (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim();
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            return title === "审批协同群275" && msgs.some((el) => (el.textContent || "").includes("今天的发布清单"));
          },
          undefined,
          { timeout: 20_000 }
        );
        const memberBReloadCheck = await page30B.evaluate(() => ({
          regionCount: document.querySelectorAll('[data-testid="bot-attention-cards-region"]').length,
          cardCount: document.querySelectorAll('[data-testid^="bot-attention-card-"]').length
        }));
        if (memberBReloadCheck.regionCount !== 0 || memberBReloadCheck.cardCount !== 0) {
          throw new Error(`30 刷新重放后成员 B 仍不应看到成员 A 的待回答卡片 (#327): ${JSON.stringify(memberBReloadCheck)}`);
        }
        const memberBNoAnnouncementScreenshot = await snap(page30B, "30c-group-member-b-no-decision-announcement.png");

        // 6) 回归：成员 A 收起卡片不等于拒绝/答复；重开后输入自由回复点击发送即可推进并消除卡片
        const msgCountBeforeDismiss = await page30A.locator('[data-message-role="assistant"]').count();
        await decisionRegion30.locator('button[aria-label="暂时收起"]').first().click();
        await page30A.locator('[data-testid="bot-attention-dismissed-bar"]').waitFor({ state: "visible", timeout: 5_000 });
        await page30A.waitForTimeout(800);
        const msgCountAfterDismiss = await page30A.locator('[data-message-role="assistant"]').count();
        if (msgCountAfterDismiss !== msgCountBeforeDismiss) {
          throw new Error("30 暂时收起待回答卡片不应触发同意或拒绝答复 (#327)");
        }
        await page30A.locator('[data-testid="bot-attention-reopen-btn"]').click();
        const attInput30 = page30A.locator('[data-testid^="bot-attention-input-"]').first();
        await attInput30.waitFor({ state: "visible", timeout: 5_000 });
        await attInput30.fill("按灰度 10% 继续发布");
        await page30A.locator('[data-testid^="bot-attention-send-"]').first().click();
        await page30A.waitForFunction(
          (minAst) => {
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            return (
              msgs.length > minAst &&
              document.querySelectorAll('[data-testid^="bot-attention-card-"]').length === 0 &&
              !document.querySelector('[data-testid="bot-activity-status-bar"]')
            );
          },
          msgCountAfterDismiss,
          { timeout: 15_000 }
        );

        const telemetry30 = await collectDomTelemetry(page30A);
        if (
          telemetry30.horizontalOverflowPx > 0 ||
          telemetry30.unlabeledVisibleButtonsCount > 0 ||
          !telemetry30.composerVisible ||
          !telemetry30.composerUnobstructed
        ) {
          throw new Error(`30 页面遥测异常: ${JSON.stringify(telemetry30)}`);
        }

        return {
          pendingCardMemberAScreenshot,
          pendingCardNonblockingScreenshot,
          memberBNoAnnouncementScreenshot,
          botId: approvalBot.id,
          groupSessionId: grp30.id,
          memberBUserId
        };
      } finally {
        if (webCtx30B) await webCtx30B.close().catch(() => {});
        if (webCtx30A) await webCtx30A.close().catch(() => {});
        if (cloudSettingsPatched30 && origCloudSettings30?.activeModelId !== undefined) {
          await rpcCloud30(
            "settings.update",
            { activeModelId: origCloudSettings30.activeModelId },
            "30-restore-cloud-mock"
          ).catch(() => {});
        }
        for (const sId of createdSessionIds30) {
          await rpcCloud30("session.delete", { sessionId: sId }, "30-clean-sess").catch(() => {});
        }
        for (const bId of createdBotIds30) {
          await rpcCloud30("bot.delete", { botId: bId }, "30-clean-bot").catch(() => {});
        }
      }
    });

    // 31. Issue #276：群聊 @ 点名、人与人说话保持安静、点名/职责路由与多 Bot 归属清晰
    await runScenario(scenarios, "31-cloud-group-mention-speak-attribution", async () => {
      const rpcCloud31 = async (method, params = {}, id = `31-${method}`) => {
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
          throw new Error(`31 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };

      let webCtx31 = null;
      const createdBotIds31 = [];
      const createdSessionIds31 = [];
      const suffix31 = Date.now();
      const humanColleague = {
        email: `e2e-colleague-276-${suffix31}@tracking-harness.dev`,
        displayName: "协作同事276",
        password: "ColleaguePass276!",
        orgRole: "member"
      };

      try {
        const createColleagueRes = await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify(humanColleague)
        });
        if (!createColleagueRes.ok) {
          throw new Error(`31 创建人类成员失败: HTTP ${createColleagueRes.status} ${await createColleagueRes.text()}`);
        }
        const colleaguePayload = await createColleagueRes.json();
        const colleagueUserId = colleaguePayload?.userId || colleaguePayload?.id;
        if (!colleagueUserId) {
          throw new Error(`31 创建人类成员未返回 userId: ${JSON.stringify(colleaguePayload)}`);
        }

        // 登录 Web 工作台，创建两个职责不同的 Bot
        webCtx31 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page31 = await webCtx31.newPage();
        attachListeners(page31, "web-31-group-mention");
        // 只隐藏浏览器侧的工作台模型；真实中控仍用组织 Bot 模型回复（#366）。
        const workbenchSettings31 = await rpcCloud31("settings.get");
        let servedEmptyModels31 = false;
        await page31.route("**/rpc", async (route) => {
          const request = route.request().postDataJSON();
          if (request?.method !== "settings.get") return route.continue();
          servedEmptyModels31 = true;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { ...workbenchSettings31, models: [] } })
          });
        });
        await page31.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page31.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup31] = await Promise.all([
          webCtx31.waitForEvent("page", { timeout: 15_000 }),
          page31.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup31.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup31.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup31.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup31.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup31.locator('button[type="submit"]').click();
        await page31.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        const createBot = async (name, instructions) => {
          const { bot: created } = await rpcCloud31("bot.create", { name, instructions });
          createdBotIds31.push(created.id);
          createdSessionIds31.push(created.dmSessionId);
          return created;
        };

        const devBot = await createBot("研发值班助手", "负责排查线上告警、缺陷与构建失败");
        const legalBot = await createBot("法务合规助手", "负责审核合同条款、隐私合规与对外公告措辞");

        // 创建包含「主账号 + 协作同事276 + 研发值班助手 + 法务合规助手」的群聊
        await page31.getByTestId("sidebar-group-chats-section-add-btn").click();
        await page31.locator('[data-testid="create-group-candidates-list"]').waitFor({ state: "visible", timeout: 5_000 });
        await page31.locator('[data-testid="create-group-title-input"]').fill("多Bot协同群276");
        await page31.locator(`[data-testid="create-group-candidate-bot-${devBot.id}"]`).click();
        await page31.locator(`[data-testid="create-group-candidate-bot-${legalBot.id}"]`).click();
        await page31.locator(`[data-testid="create-group-candidate-user-${colleagueUserId}"]`).click();
        await page31.locator('[data-testid="create-group-submit-btn"]').click();
        await page31.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === "多Bot协同群276",
          undefined,
          { timeout: 15_000 }
        );

        const sessions31 = await rpcCloud31("session.list", {}, "31-session-list");
        const grp31 = sessions31.find((s) => s.kind === "group" && s.title === "多Bot协同群276");
        if (!grp31) throw new Error("31 未找到创建的群聊「多Bot协同群276」");
        createdSessionIds31.push(grp31.id);

        // 0) 验右侧「成员」页（替代顶栏弹出层）：仅显示头像和名字，添加成员放底部，请出/退出按需出现不常驻 (#276/#287)
        await page31.locator('[data-testid="header-group-members-btn"]').click();
        const membersPanel31 = page31.locator('[data-testid="im-right-panel-members"]');
        await membersPanel31.waitFor({ state: "visible", timeout: 5_000 });
        if ((await page31.locator('[data-testid="group-members-popover"]').count()) !== 0) {
          throw new Error("31 不应再使用顶栏弹出层成员名单 (#287)");
        }
        const memberPanelAudit31 = await membersPanel31.evaluate((el) => {
          const rows = Array.from(el.querySelectorAll('[data-testid^="group-member-row-"]'));
          return {
            rowTexts: rows.map((r) => (r.textContent || "").trim()),
            visibleRemoveBtnCount: el.querySelectorAll('[data-testid^="group-remove-member-"]').length,
            visibleLeaveBtnCount: el.querySelectorAll('[data-testid="group-leave-btn"]').length,
            hasAddBtn: Boolean(el.querySelector('[data-testid="group-members-add-toggle-btn"]'))
          };
        });
        if (
          memberPanelAudit31.rowTexts.length !== 4 ||
          !memberPanelAudit31.rowTexts.some((t) => t.includes("协作同事276")) ||
          !memberPanelAudit31.rowTexts.some((t) => t.includes("研发值班助手")) ||
          !memberPanelAudit31.rowTexts.some((t) => t.includes("法务合规助手")) ||
          memberPanelAudit31.rowTexts.some((t) => /群主|运行中|负责人|排查|审核/.test(t)) ||
          memberPanelAudit31.visibleRemoveBtnCount !== 0 ||
          memberPanelAudit31.visibleLeaveBtnCount !== 0 ||
          !memberPanelAudit31.hasAddBtn
        ) {
          throw new Error(`31 右侧「成员」页校验失败 (#276/#287): ${JSON.stringify(memberPanelAudit31)}`);
        }
        const groupMembersPanelScreenshot = await snap(page31, "31c-group-right-members-panel.png");
        await page31.locator('[data-testid="im-right-tab-details"]').click();

        // 1) AC 1：输入 @ 弹出与聊天相同的成员名单（仅名字与头像，不弹任务分派框，不带职责/状态）
        const composer31 = page31.locator('[data-testid="composer-input"]');
        await composer31.click();
        await composer31.fill("@");
        const mentionMenu31 = page31.locator('[data-testid="group-mention-menu"]');
        await mentionMenu31.waitFor({ state: "visible", timeout: 5_000 });
        for (const name of ["协作同事276", "研发值班助手", "法务合规助手"]) {
          const option = mentionMenu31.getByTestId(`group-mention-option-${name}`);
          const text = (await option.textContent()).trim();
          if (text !== name && text !== `${name[0]}${name}`) {
            throw new Error(`31 点名选项不应包含职责或状态：${name}`);
          }
        }
        if (await mentionMenu31.locator("input, textarea, select").count() ||
            await mentionMenu31.locator("[data-bot-avatar-kind]").count() !== 2) {
          throw new Error("31 点名名单应只展示头像与姓名");
        }
        const mentionMenuScreenshot = await snap(page31, "31a-group-mention-menu-clean.png");
        await composer31.fill("");

        // 2) AC 2：人与人日常对话或只 @ 人类成员时，两个 Bot 均保持安静不插话
        const countBeforeHumanChat = await page31.locator('[data-message-role="assistant"]').count();
        await sendPrompt(page31, "大家今天中午一起去食堂吃饭吧");
        await sendPrompt(page31, "@协作同事276 下午两点会议室见");
        await page31.waitForTimeout(2_600);
        const countAfterHumanChat = await page31.locator('[data-message-role="assistant"]').count();
        const activityBarCountDuringQuiet = await page31.locator('[data-testid="bot-activity-status-bar"]').count();
        if (countAfterHumanChat !== countBeforeHumanChat || activityBarCountDuringQuiet !== 0) {
          throw new Error(
            `31 人与人对话或仅 @ 人类成员时 Bot 不应插话 (#276): before=${countBeforeHumanChat}, after=${countAfterHumanChat}, bar=${activityBarCountDuringQuiet}`
          );
        }

        // 3) 手输点名不加空格；即使工作台没有模型，也只有被点名的研发值班助手回复（#365/#366）。
        if (!servedEmptyModels31) throw new Error("31 未模拟工作台无可用模型（#366）");
        await sendPrompt(page31, "@研发值班助手帮我看看 昨天的构建失败原因");
        await page31.waitForFunction(
          (minCount) => {
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            return (
              msgs.length > minCount &&
              msgs.some(
                (el) =>
                  (el.textContent || "").includes("已完成") &&
                  (el.textContent || "").includes("构建失败原因")
              ) &&
              !document.querySelector('[data-testid="bot-activity-status-bar"]')
            );
          },
          countAfterHumanChat,
          { timeout: 15_000 }
        );
        const afterDevCheck = await page31.evaluate(() => {
          const asts = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
          return asts.map((el) => ({
            sender: (el.querySelector('[data-testid^="group-msg-sender-"]')?.textContent || "").trim(),
            text: (el.textContent || "").trim()
          }));
        });
        if (
          !afterDevCheck.some((m) => m.sender.includes("研发值班助手") && m.text.includes("构建失败原因")) ||
          afterDevCheck.some((m) => m.sender.includes("法务合规助手"))
        ) {
          throw new Error(`31 点名 @研发值班助手 归属或静默校验失败 (#276): ${JSON.stringify(afterDevCheck)}`);
        }

        // 4) AC 2 & AC 3：未 @ 群消息保持静默 (noMention)，显式 @法务合规助手 后仅法务助手接话且无多余装饰，同时核验群右栏四页签单行不挤压 (#331)
        const tabLayout31 = await page31.evaluate(() => {
          const tablist = document.querySelector('[data-testid="im-right-panel-header"] [role="tablist"]');
          const tabBtns = Array.from(tablist?.querySelectorAll('[role="tab"]') || []);
          const rects = tabBtns.map((btn) => {
            const r = btn.getBoundingClientRect();
            return {
              id: btn.getAttribute("data-testid"),
              text: (btn.textContent || "").trim(),
              top: Math.round(r.top),
              height: Math.round(r.height),
              right: Math.round(r.right),
              scrollWidth: btn.scrollWidth,
              clientWidth: btn.clientWidth
            };
          });
          const listRect = tablist?.getBoundingClientRect();
          return {
            tabCount: rects.length,
            rects,
            listRight: listRect ? Math.round(listRect.right) : 0
          };
        });
        if (
          tabLayout31.tabCount !== 4 ||
          tabLayout31.rects.some(
            (r) =>
              Math.abs(r.top - tabLayout31.rects[0].top) > 2 ||
              r.height > 36 ||
              r.right > tabLayout31.listRight + 1 ||
              r.scrollWidth > r.clientWidth + 2
          )
        ) {
          throw new Error(`31 群聊右栏四页签排版折行或溢出 (#331): ${JSON.stringify(tabLayout31)}`);
        }

        const countBeforeLegal = afterDevCheck.length;
        await sendPrompt(page31, "请审核一下这份合同条款的隐私合规风险");
        await page31.waitForTimeout(1_500);
        const countAfterUnmentioned31 = await page31.locator('[data-message-role="assistant"]').count();
        if (countAfterUnmentioned31 !== countBeforeLegal) {
          throw new Error(`31 群聊未 @Bot 消息应保持静默 (noMention)，实际新增回复=${countAfterUnmentioned31 - countBeforeLegal}`);
        }
        await sendPrompt(page31, "@法务合规助手 请审核一下这份合同条款的隐私合规风险");
        await page31.waitForFunction(
          (minCount) => {
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            return (
              msgs.length > minCount &&
              msgs.some((el) => (el.textContent || "").includes("隐私合规风险")) &&
              !document.querySelector('[data-testid="bot-activity-status-bar"]')
            );
          },
          countBeforeLegal,
          { timeout: 15_000 }
        );

        const attributionAudit = await page31.evaluate(() => {
          const asts = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
          const rows = asts.map((el) => {
            const senderEl = el.querySelector('[data-testid^="group-msg-sender-"]');
            return {
              senderName: (senderEl?.textContent || "").trim(),
              hasAvatar: Boolean(senderEl?.querySelector("[data-bot-avatar-kind]")),
              fullText: (el.textContent || "").trim(),
              hasActivityBar: el.querySelectorAll('[data-testid="agent-activity-bar"]').length > 0,
              hasTraceSummary: Boolean(el.querySelector('[data-testid="msg-trace-summary"]')),
              badgeCount: el.querySelectorAll('[data-status-tone]').length
            };
          });
          return rows;
        });

        const hasDevAttribution = attributionAudit.some(
          (r) => r.senderName === "研发值班助手" && r.hasAvatar && r.fullText.includes("构建失败原因")
        );
        const hasLegalAttribution = attributionAudit.some(
          (r) => r.senderName === "法务合规助手" && r.hasAvatar && r.fullText.includes("隐私合规风险")
        );
        const hasDecorations = attributionAudit.some(
          (r) =>
            r.hasActivityBar ||
            r.hasTraceSummary ||
            r.badgeCount > 0 ||
            /已同步|运行中|在线/.test(r.senderName)
        );
        if (!hasDevAttribution || !hasLegalAttribution || hasDecorations ||
            attributionAudit.some((r) => r.senderName === "研发值班助手" && r.fullText.includes("隐私合规风险"))) {
          throw new Error(`31 多 Bot 归属或消息旁去装饰校验失败 (#276): ${JSON.stringify(attributionAudit)}`);
        }

        const multiBotAttributionScreenshot = await snap(page31, "31b-group-multi-bot-attribution.png");
        const telemetry31 = await collectDomTelemetry(page31);
        if (
          telemetry31.horizontalOverflowPx > 0 ||
          telemetry31.unlabeledVisibleButtonsCount > 0 ||
          !telemetry31.composerVisible ||
          !telemetry31.composerUnobstructed
        ) {
          throw new Error(`31 页面遥测异常: ${JSON.stringify(telemetry31)}`);
        }

        return {
          mentionMenuScreenshot,
          multiBotAttributionScreenshot,
          groupMembersPanelScreenshot,
          devBotId: devBot.id,
          legalBotId: legalBot.id,
          groupSessionId: grp31.id
        };
      } finally {
        if (webCtx31) await webCtx31.close().catch(() => {});
        for (const sId of createdSessionIds31) {
          await rpcCloud31("session.delete", { sessionId: sId }, "31-clean-sess").catch(() => {});
        }
        for (const bId of createdBotIds31) {
          await rpcCloud31("bot.delete", { botId: bId }, "31-clean-bot").catch(() => {});
        }
      }
    });

    // 32. Issue #277：长期记忆后续轮次复用、自定义查看修改后生效、静默与无右侧记忆清单暴露
    await runScenario(scenarios, "32-cloud-bot-memory-reuse-and-customize", async () => {
      const rpcCloud32 = async (method, params = {}, id = `32-${method}`) => {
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
          throw new Error(`32 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };

      let webCtx32 = null;
      let origCloudSettings32 = null;
      let cloudSettingsPatched32 = false;
      const createdBotIds32 = [];
      const createdSessionIds32 = [];

      try {
        origCloudSettings32 = await rpcCloud32("settings.get", {}, "32-orig-cloud-settings");
        const cloudMock32 = (origCloudSettings32?.models ?? []).find(
          (m) => m.enabled !== false && (m.provider === "mock" || String(m.model).includes("mock"))
        );
        if (cloudMock32 && origCloudSettings32?.activeModelId !== cloudMock32.id) {
          await rpcCloud32("settings.update", { activeModelId: cloudMock32.id }, "32-select-cloud-mock");
          cloudSettingsPatched32 = true;
        }

        webCtx32 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page32 = await webCtx32.newPage();
        attachListeners(page32, "web-32-bot-memory");
        await page32.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page32.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup32] = await Promise.all([
          webCtx32.waitForEvent("page", { timeout: 15_000 }),
          page32.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup32.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup32.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup32.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup32.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup32.locator('button[type="submit"]').click();
        await page32.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        await page32.getByTestId("sidebar-bots-section-add-btn").click();
        await page32.locator('[data-testid="create-bot-name-input"]').fill("周报记忆助手");
        await page32.locator('[data-testid="create-bot-instructions-input"]').fill("负责整理团队周报。");
        await page32.locator('[data-testid="create-bot-submit-btn"]').click();
        await page32.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === "周报记忆助手",
          undefined,
          { timeout: 15_000 }
        );

        const bots32 = await rpcCloud32("bot.list", {}, "32-bot-list");
        const memBot = bots32.find((b) => b.name === "周报记忆助手");
        if (!memBot) throw new Error("32 未找到新创建的周报记忆助手");
        createdBotIds32.push(memBot.id);
        createdSessionIds32.push(memBot.dmSessionId);

        const assertSilentMemoryAndNoRightList = async (stageLabel) => {
          const audit = await page32.evaluate(() => {
            const bodyText = document.body?.innerText || "";
            const sidebarBotsText =
              document.querySelector('[data-testid="sidebar-cloud-bots-section"]')?.textContent || "";
            const rightInspectorCount = document.querySelectorAll('aside[aria-label="右侧检查器"]').length;
            const otherAsides = Array.from(
              document.querySelectorAll('aside:not([aria-label="左侧导航栏"])')
            ).map((el) => (el.textContent || "").trim());
            const toastText = Array.from(document.querySelectorAll('[data-testid="workbench-toast"]'))
              .map((el) => (el.textContent || "").trim())
              .join(" ");
            return {
              bodyText,
              sidebarBotsText,
              rightInspectorCount,
              otherAsidesText: otherAsides.join("\n"),
              toastText
            };
          });
          if (
            /又记下一条|正在整理记忆|记忆动态|记忆分类|已同步/.test(audit.bodyText) ||
            /又记下一条|正在整理记忆/.test(audit.toastText)
          ) {
            throw new Error(`32 ${stageLabel} 不应出现记忆噪声文案或「已同步」(#277): ${audit.toastText}`);
          }
          if (/\d+\s*条记忆|条记忆/.test(audit.sidebarBotsText)) {
            throw new Error(`32 ${stageLabel} 侧栏名单不应展示记忆条数 (#277): ${audit.sidebarBotsText}`);
          }
          if (audit.rightInspectorCount !== 0) {
            throw new Error(`32 ${stageLabel} Bot 私聊不应出现工作台检查器 (#264/#277)`);
          }
          if (
            audit.otherAsidesText &&
            /记忆清单|长期记忆|核心进展、风险项、下周计划|结论先行、三条要点、负责人/.test(audit.otherAsidesText)
          ) {
            throw new Error(`32 ${stageLabel} 右侧详情/资料库不应暴露长期记忆条目 (#277/#287): ${audit.otherAsidesText}`);
          }
        };

        // 1) AC 1 & AC 3：第 1 轮交代长期约定 -> 后台静默归纳，不弹通知/动态流
        const countBeforeRule32 = await page32.locator('[data-message-role="assistant"]').count();
        await sendPrompt(
          page32,
          "记住以后帮我整理周报时，固定只保留「核心进展、风险项、下周计划」三段，不要客套话。"
        );
        await page32.waitForFunction(
          (minCount) => {
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            return (
              msgs.length > minCount &&
              msgs.some((el) => (el.textContent || "").includes("核心进展、风险项、下周计划")) &&
              !document.querySelector('[data-testid="bot-activity-status-bar"]')
            );
          },
          countBeforeRule32,
          { timeout: 15_000 }
        );
        await assertSilentMemoryAndNoRightList("第 1 轮交代约定后");

        // 2) AC 1：在尚未打开「自定义」前，同一对话第 2 轮验证自动用上刚记住的约定
        const countBeforeReuse32 = await page32.locator('[data-message-role="assistant"]').count();
        await sendPrompt(page32, "按之前约定整理一下这周的周报");
        await page32.waitForFunction(
          (minCount) => {
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            const lastText = msgs[msgs.length - 1]?.textContent || "";
            return (
              msgs.length > minCount &&
              lastText.includes("已按之前记下的约定") &&
              lastText.includes("核心进展") &&
              lastText.includes("风险项") &&
              lastText.includes("下周计划") &&
              !document.querySelector('[data-testid="bot-activity-status-bar"]')
            );
          },
          countBeforeReuse32,
          { timeout: 15_000 }
        );
        const reusedReplyText = (await page32.locator('[data-message-role="assistant"]').last().textContent()) || "";
        if (!reusedReplyText.includes("核心进展") || !reusedReplyText.includes("下周计划")) {
          throw new Error(`32 第 2 轮未复用长期约定: ${reusedReplyText}`);
        }
        await assertSilentMemoryAndNoRightList("第 2 轮复用约定后");
        const memoryReusedScreenshot = await snap(page32, "32a-bot-dm-memory-reused.png");

        // 3) AC 2：打开「自定义」按需查看归纳结果，并修改说明与记忆保存
        await page32.locator('aside[aria-label="左侧导航栏"]').getByRole("button", { name: "自定义", exact: true }).click();
        const botSelectorBtn = page32.locator(`[data-testid="customize-select-bot-${memBot.id}"]`);
        if ((await botSelectorBtn.count()) > 0) {
          await botSelectorBtn.click();
        }
        const memInput32 = page32.locator('[data-testid="customize-bot-memory-input"]');
        await memInput32.waitFor({ state: "visible", timeout: 10_000 });
        await page32.waitForFunction(
          () => (document.querySelector('[data-testid="customize-bot-memory-input"]')?.value || "").includes("核心进展、风险项、下周计划"),
          undefined,
          { timeout: 10_000 }
        );

        const customizeDialogText = (await page32.locator('[role="dialog"]').first().textContent()) || "";
        if (/记忆分类|什么是长期记忆|已同步|健康/.test(customizeDialogText)) {
          throw new Error(`32 自定义面板不应出现记忆分类讲解、教学文案或已同步徽章 (#277): ${customizeDialogText}`);
        }

        const instrInput32 = page32.locator('[data-testid="customize-bot-instructions-input"]');
        await instrInput32.fill("专注生成高管周报摘要，必须精炼输出。");
        await memInput32.fill("- 周报一律改为「结论先行、三条要点、负责人」格式");
        await page32.locator('[data-testid="customize-bot-save-btn"]').click();
        await page32.locator('[data-testid="customize-bot-feedback"]').waitFor({ state: "visible", timeout: 10_000 });
        const customizeEditedScreenshot = await snap(page32, "32b-customize-bot-memory-edited.png");

        const updatedBotDetail = await rpcCloud32("bot.get", { botId: memBot.id }, "32-bot-get-after-edit");
        if (
          !String(updatedBotDetail?.instructions || "").includes("高管周报摘要") ||
          !String(updatedBotDetail?.memoryContent || "").includes("结论先行、三条要点、负责人")
        ) {
          throw new Error(`32 自定义保存后服务端说明或记忆未更新: ${JSON.stringify(updatedBotDetail)}`);
        }

        // 4) AC 2 & AC 3：回到原对话，第 3 轮验证使用更新后的记忆内容
        await closeAnyModal(page32);
        const countBeforeUpdated32 = await page32.locator('[data-message-role="assistant"]').count();
        await sendPrompt(page32, "按之前约定整理一下本迭代周报");
        await page32.waitForFunction(
          (minCount) => {
            const msgs = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
            const lastText = msgs[msgs.length - 1]?.textContent || "";
            return (
              msgs.length > minCount &&
              lastText.includes("已按之前记下的约定") &&
              lastText.includes("结论先行") &&
              lastText.includes("三条要点") &&
              lastText.includes("负责人") &&
              !document.querySelector('[data-testid="bot-activity-status-bar"]')
            );
          },
          countBeforeUpdated32,
          { timeout: 15_000 }
        );
        const updatedReplyText = (await page32.locator('[data-message-role="assistant"]').last().textContent()) || "";
        if (updatedReplyText.includes("核心进展、风险项、下周计划")) {
          throw new Error(`32 修改记忆后第 3 轮仍命中了旧记忆: ${updatedReplyText}`);
        }
        await assertSilentMemoryAndNoRightList("第 3 轮生效新记忆后");
        const updatedMemoryAppliedScreenshot = await snap(page32, "32c-bot-dm-updated-memory-applied.png");

        const telemetry32 = await collectDomTelemetry(page32);
        if (
          telemetry32.horizontalOverflowPx > 0 ||
          telemetry32.unlabeledVisibleButtonsCount > 0 ||
          !telemetry32.composerVisible ||
          !telemetry32.composerUnobstructed
        ) {
          throw new Error(`32 页面遥测异常: ${JSON.stringify(telemetry32)}`);
        }

        return {
          memoryReusedScreenshot,
          customizeEditedScreenshot,
          updatedMemoryAppliedScreenshot,
          botId: memBot.id,
          dmSessionId: memBot.dmSessionId
        };
      } finally {
        if (webCtx32) await webCtx32.close().catch(() => {});
        if (cloudSettingsPatched32 && origCloudSettings32?.activeModelId !== undefined) {
          await rpcCloud32(
            "settings.update",
            { activeModelId: origCloudSettings32.activeModelId },
            "32-restore-cloud-mock"
          ).catch(() => {});
        }
        for (const sId of createdSessionIds32) {
          await rpcCloud32("session.delete", { sessionId: sId }, "32-clean-sess").catch(() => {});
        }
        for (const bId of createdBotIds32) {
          await rpcCloud32("bot.delete", { botId: bId }, "32-clean-bot").catch(() => {});
        }
      }
    });

    // 33. Issue #328 & #331：右侧「任务」页中文分组展示、计数不挤碎页签、停止运行中与重试失败工单全链路闭环
}
