import { runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry } from "../helpers/dom-telemetry.mjs";
import { setWorkbenchTheme, sendPrompt } from "../helpers/workbench-ui.mjs";

/**
 * 云端通讯录联系人与用户私聊场景（37）。
 * @author ding.shichen
 */
export async function runImContacts37Scenario(ctx) {
  const { webUrl, controlPlaneUrl, browser, scenarios, attachListeners, snap, page, e2eCredentials, e2eAuth } = ctx;
    await runScenario(scenarios, "37-cloud-contacts-and-user-dm-350", async () => {
      const rpcCloud37 = async (method, params = {}, id = `37-${method}`, token = e2eAuth.accessToken) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) {
          throw new Error(`37 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };

      const suffix37 = Date.now();
      const yuCreds = {
        email: `e2e-yu-350-${suffix37}@tracking-harness.dev`,
        displayName: "余记者",
        password: "MemberPass350!",
        orgRole: "member"
      };
      const disabledCreds = {
        email: `e2e-left-350-${suffix37}@tracking-harness.dev`,
        displayName: "已离开同事350",
        password: "MemberPass350!",
        orgRole: "member"
      };

      let ctxA = null;
      let ctxB = null;
      const createdBotIds37 = [];
      let dmSessionId37 = null;

      try {
        // 创建组织内活跃成员「余记者」与已停用成员「已离开同事350」
        const createYuRes = await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify(yuCreds)
        });
        if (!createYuRes.ok) {
          throw new Error(`37 创建余记者失败: HTTP ${createYuRes.status}`);
        }
        const yuUser = await createYuRes.json();
        const yuUserId = yuUser.userId || yuUser.id;

        const createDisabledRes = await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify(disabledCreds)
        });
        if (!createDisabledRes.ok) {
          throw new Error(`37 创建停用成员失败: HTTP ${createDisabledRes.status}`);
        }
        const disabledUser = await createDisabledRes.json();
        const disabledUserId = disabledUser.userId || disabledUser.id;
        await fetch(`${controlPlaneUrl}/api/admin/users/${encodeURIComponent(disabledUserId)}`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ status: "disabled" })
        });

        // 预先创建一个 Bot 以便验证 Bots 独立分组与 Bot 标签
        const botCreated37 = await rpcCloud37(
          "bot.create",
          { name: "UI 设计师", instructions: "负责工作台和即时通讯的界面层次" },
          "37-create-bot"
        );
        createdBotIds37.push(botCreated37.bot.id);

        // 1) 主账号登录 Web 云端工作台
        ctxA = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const pageA = await ctxA.newPage();
        attachListeners(pageA, "web-37-contacts-a");
        await pageA.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await pageA.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popupA] = await Promise.all([
          ctxA.waitForEvent("page", { timeout: 15_000 }),
          pageA.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popupA.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popupA.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popupA.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popupA.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popupA.locator('button[type="submit"]').click();
        await pageA.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        const sidebarA = pageA.locator('aside[aria-label="左侧导航栏"]');
        await sidebarA.getByTestId("sidebar-contacts-btn").waitFor({ state: "visible", timeout: 10_000 });
        await setWorkbenchTheme(pageA, "dark");
        await pageA.waitForTimeout(150);

        // 2) 点开通讯录浮动层：无整页遮罩、只含其他活跃真人、不含已停用成员与 Bot，支持搜索筛选
        await sidebarA.getByTestId("sidebar-contacts-btn").click();
        const popoverA = pageA.getByTestId("contacts-popover");
        await popoverA.waitFor({ state: "visible", timeout: 10_000 });
        await popoverA.getByTestId(`contacts-member-item-${yuUserId}`).waitFor({ state: "visible", timeout: 10_000 });
        const popoverAudit = await pageA.evaluate((disabledId) => {
          const pop = document.querySelector('[data-testid="contacts-popover"]');
          return {
            hasBackdrop: Boolean(document.querySelector('[data-modal-backdrop="true"]')),
            hasDisabled: Boolean(pop?.querySelector(`[data-testid="contacts-member-item-${disabledId}"]`)),
            text: pop?.textContent || "",
            checkboxCount: pop?.querySelectorAll('input[type="checkbox"]').length ?? 0
          };
        }, disabledUserId);
        if (
          popoverAudit.hasBackdrop ||
          popoverAudit.hasDisabled ||
          popoverAudit.checkboxCount !== 0 ||
          popoverAudit.text.includes("UI 设计师") ||
          popoverAudit.text.includes("@")
        ) {
          throw new Error(`37 通讯录浮动层审计失败: ${JSON.stringify(popoverAudit)}`);
        }
        const contactsShot = await snap(pageA, "37a-contacts-popover.png");

        // 搜索「余记者」并按 Enter 直接进入一对一并关闭浮动层
        const searchBox = popoverA.getByTestId("contacts-search-input");
        await searchBox.fill("余记者");
        await pageA.waitForTimeout(300);
        await popoverA.getByTestId(`contacts-member-item-${yuUserId}`).waitFor({ state: "visible", timeout: 5_000 });
        await searchBox.press("Enter");
        await popoverA.waitFor({ state: "hidden", timeout: 5_000 });

        await pageA.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === "余记者",
          undefined,
          { timeout: 15_000 }
        );

        const sessionsAfterOpenA = await rpcCloud37("session.list", {}, "37-list-a");
        const dmRowA = sessionsAfterOpenA.find((s) => s.kind === "user_dm" && s.title === "余记者");
        if (!dmRowA) {
          throw new Error(`37 未在 session.list 中找到与余记者的 user_dm: ${JSON.stringify(sessionsAfterOpenA)}`);
        }
        dmSessionId37 = dmRowA.id;

        // 3) 校验一对一右侧仅「详情 / 资料库」两栏，详情仅头像与姓名，顶栏与侧栏不带 Bot 标签
        const rightToggleA = sidebarA.getByRole("button", { name: "打开/关闭右侧栏" });
        if ((await pageA.locator('[data-testid="im-right-panel"]').count()) === 0) {
          await rightToggleA.click();
        }
        const rightPanelA = pageA.getByTestId("im-right-panel");
        await rightPanelA.waitFor({ state: "visible", timeout: 5_000 });
        const dmChromeAudit = await pageA.evaluate((botDmId) => {
          const rp = document.querySelector('[data-testid="im-right-panel"]');
          const sidebar = document.querySelector('aside[aria-label="左侧导航栏"]');
          return {
            hasDetails: Boolean(rp?.querySelector('[data-testid="im-right-tab-details"]')),
            hasLibrary: Boolean(rp?.querySelector('[data-testid="im-right-tab-library"]')),
            hasTasks: Boolean(rp?.querySelector('[data-testid="im-right-tab-tasks"]')),
            hasMembers: Boolean(rp?.querySelector('[data-testid="im-right-tab-members"]')),
            detailName: rp?.querySelector('[data-testid="im-detail-name"]')?.textContent?.trim() || "",
            detailText: rp?.querySelector('[data-testid="im-right-panel-details"]')?.textContent?.trim() || "",
            headerHasBotBadge: Boolean(document.querySelector('[data-testid="header-im-bot-badge"]')),
            headerHasUserAvatar: Boolean(document.querySelector('[data-testid="header-im-user-avatar"]')),
            sidebarBotHasBadge: Boolean(sidebar?.querySelector(`[data-testid="sidebar-bot-badge-${botDmId}"]`)),
            hasRightInspector: Boolean(document.querySelector('aside[aria-label="右侧检查器"]'))
          };
        }, botCreated37.session.id);
        if (
          !dmChromeAudit.hasDetails ||
          !dmChromeAudit.hasLibrary ||
          dmChromeAudit.hasTasks ||
          dmChromeAudit.hasMembers ||
          dmChromeAudit.detailName !== "余记者" ||
          dmChromeAudit.detailText.includes("发消息") ||
          dmChromeAudit.detailText.includes("邀请进群") ||
          dmChromeAudit.headerHasBotBadge ||
          !dmChromeAudit.headerHasUserAvatar ||
          !dmChromeAudit.sidebarBotHasBadge ||
          dmChromeAudit.hasRightInspector
        ) {
          throw new Error(`37 一对一界面与右侧栏断言失败: ${JSON.stringify(dmChromeAudit)}`);
        }

        // 4) 主账号发送消息，余记者登录另一上下文收到未读并回复，主账号实时收到左对齐带头像气泡
        await sendPrompt(pageA, "纪要你那边方便看一下吗？");
        await pageA.waitForFunction(
          () => (document.body?.innerText || "").includes("纪要你那边方便看一下吗？"),
          undefined,
          { timeout: 10_000 }
        );

        ctxB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const pageB = await ctxB.newPage();
        attachListeners(pageB, "web-37-contacts-b");
        await pageB.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await pageB.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popupB] = await Promise.all([
          ctxB.waitForEvent("page", { timeout: 15_000 }),
          pageB.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popupB.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popupB.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popupB.locator('input[aria-label="邮箱"]').fill(yuCreds.email);
        await popupB.locator('input[aria-label="密码"]').fill(yuCreds.password);
        await popupB.locator('button[type="submit"]').click();
        await pageB.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        const sidebarB = pageB.locator('aside[aria-label="左侧导航栏"]');
        const dmRowInB = sidebarB.locator(`[data-session-id="${dmSessionId37}"]`);
        await dmRowInB.waitFor({ state: "visible", timeout: 15_000 });
        // 通讯录按钮上不得挂未读数字，未读标在会话行上
        const contactsBtnTextB = (await sidebarB.getByTestId("sidebar-contacts-btn").textContent())?.trim() || "";
        if (contactsBtnTextB !== "") {
          throw new Error(`37 通讯录按钮不应显示未读数字或文字: ${contactsBtnTextB}`);
        }
        await dmRowInB.locator("button").first().click();
        await pageB.waitForFunction(
          () => (document.body?.innerText || "").includes("纪要你那边方便看一下吗？"),
          undefined,
          { timeout: 10_000 }
        );
        await sendPrompt(pageB, "下午把那份纪要发我就行");

        // 主账号实时收到余记者的左对齐头像气泡回复，并验证人员私聊与 Bots 分组互不混排
        await pageA.waitForFunction(
          () => (document.body?.innerText || "").includes("下午把那份纪要发我就行"),
          undefined,
          { timeout: 15_000 }
        );
        const sidebarRows = await pageA.evaluate(() => {
          const rowIds = (sectionId) => Array.from(
            document.querySelectorAll(`[data-testid="${sectionId}"] [data-session-id]`),
            (el) => el.getAttribute("data-session-id")
          );
          return {
            userDms: rowIds("sidebar-cloud-direct-im-section"),
            bots: rowIds("sidebar-cloud-bots-section")
          };
        });
        if (
          sidebarRows.userDms[0] !== dmSessionId37 ||
          sidebarRows.userDms.includes(botCreated37.session.id) ||
          sidebarRows.bots.includes(dmSessionId37) ||
          !sidebarRows.bots.includes(botCreated37.session.id)
        ) {
          throw new Error(`37 人员私聊与 Bots 未正确分组: ${JSON.stringify(sidebarRows)}`);
        }
        const dmShot = await snap(pageA, "37b-user-dm-and-mixed-sidebar.png");

        // 5) 主账号右键删除与余记者的对话记录：文案为「删除」非「删除 Bot」，确认后主账号侧栏移除但余记者仍保留历史
        const dmRowInA = sidebarA.locator(`[data-session-id="${dmSessionId37}"]`);
        await dmRowInA.click({ button: "right" });
        const ctxMenuA = pageA.locator('div[role="menu"][aria-label="上下文菜单"]');
        await ctxMenuA.waitFor({ state: "visible", timeout: 5_000 });
        const ctxMenuText = (await ctxMenuA.textContent()) || "";
        if (ctxMenuText.includes("删除 Bot") || ctxMenuText.includes("重命名")) {
          throw new Error(`37 人的一对一右键菜单不应包含「删除 Bot」或「重命名」: ${ctxMenuText}`);
        }
        await ctxMenuA.locator('button[role="menuitem"]', { hasText: "删除" }).first().click();
        const delConfirmBtn = pageA.getByTestId("sidebar-delete-session-confirm-btn");
        await delConfirmBtn.waitFor({ state: "visible", timeout: 5_000 });
        await delConfirmBtn.click();
        await dmRowInA.waitFor({ state: "hidden", timeout: 10_000 });

        // 余记者侧刷新后聊天记录完好无损
        await pageB.reload({ waitUntil: "domcontentloaded" });
        await pageB.locator(`[data-session-id="${dmSessionId37}"]`).waitFor({ state: "visible", timeout: 15_000 });

        const telemetry37 = await collectDomTelemetry(pageA);
        if (
          telemetry37.horizontalOverflowPx > 0 ||
          telemetry37.unlabeledVisibleButtonsCount > 0 ||
          !telemetry37.composerVisible ||
          !telemetry37.composerUnobstructed
        ) {
          throw new Error(`37 页面遥测异常: ${JSON.stringify(telemetry37)}`);
        }

        return {
          contactsShot,
          dmShot,
          telemetry: telemetry37
        };
      } finally {
        if (ctxB) await ctxB.close().catch(() => {});
        if (ctxA) await ctxA.close().catch(() => {});
        for (const bId of createdBotIds37) {
          await rpcCloud37("bot.delete", { botId: bId }, "37-clean-bot").catch(() => {});
        }
      }
    });

    // 38. Issues #356-#364：未发送草稿会话隔离、话题空态去占位、云端侧栏菜单隔离、IM 消息时间戳与按日分隔、置顶/归档保留原栏、结构化引用回复、群主解散/成员退出区分、IM 工具过程不受工作台视图密度影响
}

/**
 * 成员头像同步、停用 Bot/成员 IM 保护、桌面对话通知免打扰与云端历史消息检索定位场景（41 ~ 44）。
 * @author ding.shichen
 */
export async function runImProfileAndNotificationsScenarios(ctx) {
  const { webUrl, controlPlaneUrl, browser, httpErrors, scenarios, attachListeners, snap, context, page, e2eCredentials, e2eAuth } = ctx;
    await runScenario(scenarios, "41-member-profile-avatar", async () => {
      const rpcCloud41 = async (method, params = {}, id = `41-${method}`, token = e2eAuth.accessToken) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) {
          throw new Error(`41 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };

      const suffix41 = Date.now();
      const peerCreds41 = {
        email: `e2e-avatar-peer-${suffix41}@tracking-harness.dev`,
        displayName: "验收同事404",
        password: "AvatarPeer404!",
        orgRole: "member"
      };

      let ctx41Admin = null;
      let ctx41Peer = null;
      const createdSessionIds41 = [];

      const ssoLoginPage41 = async (context, email, password, tag) => {
        const p = await context.newPage();
        attachListeners(p, tag);
        await p.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await p.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup] = await Promise.all([
          context.waitForEvent("page", { timeout: 15_000 }),
          p.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup.locator('input[aria-label="邮箱"]').fill(email);
        await popup.locator('input[aria-label="密码"]').fill(password);
        await popup.locator('button[type="submit"]').click();
        await p.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });
        return p;
      };

      try {
        const adminMeRes = await fetch(`${controlPlaneUrl}/api/auth/me`, {
          headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
        });
        if (!adminMeRes.ok) {
          throw new Error(`41 获取管理员档案失败: HTTP ${adminMeRes.status}`);
        }
        const adminMe = await adminMeRes.json();
        const adminUserId = adminMe.user.id;
        const adminDisplayName = adminMe.user.displayName;

        const createPeerRes = await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify(peerCreds41)
        });
        if (!createPeerRes.ok) {
          throw new Error(`41 创建同组织同事账号失败: HTTP ${createPeerRes.status}`);
        }
        const peerUserCreated = await createPeerRes.json();
        const peerUserId = peerUserCreated.userId || peerUserCreated.id;

        const dmSession41 = await rpcCloud41(
          "session.create",
          { kind: "user_dm", peerUserId },
          "41-create-dm"
        );
        createdSessionIds41.push(dmSession41.id);
        await rpcCloud41(
          "session.send",
          { sessionId: dmSession41.id, content: "一对一头像共享校验消息" },
          "41-send-dm"
        );

        const groupSession41 = await rpcCloud41(
          "session.create",
          {
            kind: "group",
            title: "头像共享群404",
            participantUserIds: [peerUserId],
            participantBotIds: []
          },
          "41-create-group"
        );
        createdSessionIds41.push(groupSession41.id);
        await rpcCloud41(
          "session.send",
          { sessionId: groupSession41.id, content: "群聊头像共享校验消息" },
          "41-send-group"
        );

        // 1. 管理员登录设置个人头像：先校验未设置时展示首字圆标，再设置预置头像、最后上传图片
        ctx41Admin = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const adminPage = await ssoLoginPage41(
          ctx41Admin,
          e2eCredentials.email,
          e2eCredentials.password,
          "web-41-admin"
        );

        await adminPage.locator('button[title="设置"]').click();
        const settingsDialog = adminPage.locator('div[role="dialog"][aria-label="设置"]');
        await settingsDialog.waitFor({ state: "visible", timeout: 8_000 });
        await settingsDialog.locator('[data-testid="settings-nav-account"]').click();
        await settingsDialog.locator('[data-testid="account-profile-avatar"]').waitFor({ state: "visible", timeout: 8_000 });

        const initialKind = await settingsDialog
          .locator('[data-testid="account-profile-avatar"]')
          .getAttribute("data-participant-avatar-kind");
        if (initialKind !== "initial") {
          throw new Error(`41 未设置个人头像时应渲染首字圆标，实际: ${initialKind}`);
        }

        await settingsDialog.locator('[data-testid="account-edit-avatar-btn"]').click();
        await settingsDialog.locator('[data-testid="account-avatar-editor"]').waitFor({ state: "visible", timeout: 5_000 });
        await settingsDialog.locator('[data-testid="profile-avatar-preset-compass"]').click();
        await settingsDialog.locator('[data-testid="profile-avatar-color-ocean"]').click();

        const savePresetPromise = adminPage.waitForResponse(
          (res) => res.url().endsWith("/api/me/profile") && res.request().method() === "PATCH",
          { timeout: 10_000 }
        );
        await settingsDialog.locator('[data-testid="profile-avatar-save-btn"]').click();
        const savePresetRes = await savePresetPromise;
        if (savePresetRes.status() !== 200) {
          throw new Error(`41 保存预置个人头像失败: HTTP ${savePresetRes.status()}`);
        }
        await settingsDialog.locator('[data-testid="account-avatar-editor"]').waitFor({ state: "hidden", timeout: 5_000 });

        const presetCheck = await adminPage.evaluate(() => {
          const prof = document.querySelector('[data-testid="account-profile-avatar"]');
          const side = document.querySelector('[data-testid="sidebar-account-avatar"]');
          return {
            profPreset: prof?.getAttribute("data-bot-avatar-preset"),
            profColor: prof?.getAttribute("data-bot-avatar-color"),
            sidePreset: side?.getAttribute("data-bot-avatar-preset"),
            sideColor: side?.getAttribute("data-bot-avatar-color")
          };
        });
        if (
          presetCheck.profPreset !== "compass" ||
          presetCheck.profColor !== "ocean" ||
          presetCheck.sidePreset !== "compass" ||
          presetCheck.sideColor !== "ocean"
        ) {
          throw new Error(`41 保存预置个人头像后展示异常: ${JSON.stringify(presetCheck)}`);
        }

        const dialogTelemetry41 = await collectDomTelemetry(adminPage);
        if (dialogTelemetry41.horizontalOverflowPx > 0 || dialogTelemetry41.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`41 个人资料设置弹窗遥测异常: ${JSON.stringify(dialogTelemetry41)}`);
        }
        const presetShot41 = await snap(adminPage, "41a-profile-avatar-preset-light.png");

        // 上传 PNG 并保存
        await settingsDialog.locator('[data-testid="account-edit-avatar-btn"]').click();
        await settingsDialog.locator('[data-testid="account-avatar-editor"]').waitFor({ state: "visible", timeout: 5_000 });
        const uploadPngBuf41 = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGNQTX79nxLMMGrAqAGjBgwXAwBTenIf6qOsqQAAAABJRU5ErkJggg==",
          "base64"
        );
        const uploadAvatarPromise = adminPage.waitForResponse(
          (res) => res.url().endsWith("/api/user-avatars") && res.request().method() === "POST",
          { timeout: 10_000 }
        );
        await settingsDialog.locator('[data-testid="profile-avatar-file-input"]').setInputFiles({
          name: "member-avatar.png",
          mimeType: "image/png",
          buffer: uploadPngBuf41
        });
        const uploadAvatarRes = await uploadAvatarPromise;
        if (uploadAvatarRes.status() !== 200) {
          throw new Error(`41 上传个人头像失败: HTTP ${uploadAvatarRes.status()}`);
        }
        await adminPage.waitForFunction(
          () => {
            const img = document.querySelector('[data-testid="account-profile-avatar"] img');
            return Boolean(img && img.complete && img.naturalWidth > 0);
          },
          undefined,
          { timeout: 10_000 }
        );

        const saveUploadPromise = adminPage.waitForResponse(
          (res) => res.url().endsWith("/api/me/profile") && res.request().method() === "PATCH",
          { timeout: 10_000 }
        );
        await settingsDialog.locator('[data-testid="profile-avatar-save-btn"]').click();
        const saveUploadRes = await saveUploadPromise;
        if (saveUploadRes.status() !== 200) {
          throw new Error(`41 保存上传个人头像失败: HTTP ${saveUploadRes.status()}`);
        }
        await settingsDialog.locator('[data-testid="account-avatar-editor"]').waitFor({ state: "hidden", timeout: 5_000 });

        const savedMeRes = await fetch(`${controlPlaneUrl}/api/auth/me`, {
          headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
        });
        const savedMe = await savedMeRes.json();
        if (savedMe.user?.avatar?.kind !== "upload" || !savedMe.user?.avatar?.avatarId || !savedMe.user?.avatar?.url) {
          throw new Error(`41 保存后 /api/auth/me 未持久化上传头像: ${JSON.stringify(savedMe.user?.avatar)}`);
        }
        const savedAvatarId41 = savedMe.user.avatar.avatarId;

        // Node 侧验证安全边界（不污染页面 httpErrors）
        const spoofedUserUploadRes = await fetch(`${controlPlaneUrl}/api/user-avatars`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            contentBase64: Buffer.from("fake-png-404").toString("base64"),
            mimeType: "image/png"
          })
        });
        if (spoofedUserUploadRes.status !== 400) {
          throw new Error(`41 服务端应拒收伪造 PNG 魔数个人头像 (status=${spoofedUserUploadRes.status})`);
        }
        const unauthUserAvatarRes = await fetch(`${controlPlaneUrl}${savedMe.user.avatar.url}`);
        if (unauthUserAvatarRes.status !== 401) {
          throw new Error(`41 未登录读取个人上传头像应返回 401 (status=${unauthUserAvatarRes.status})`);
        }

        // 2. 同组织第二位成员（peer41）登录查看：通讯录、一对一、群聊、消息旁与成员名单共享同一张上传头像
        ctx41Peer = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const peerPage = await ssoLoginPage41(
          ctx41Peer,
          peerCreds41.email,
          peerCreds41.password,
          "web-41-peer"
        );
        const peerSidebar = peerPage.locator('aside[aria-label="左侧导航栏"]');

        // 2a) 通讯录展示管理员上传头像
        await peerSidebar.locator('[data-testid="sidebar-contacts-btn"]').click();
        const contactsPop = peerPage.locator('[data-testid="contacts-popover"]');
        await contactsPop.waitFor({ state: "visible", timeout: 5_000 });
        await contactsPop.locator(`[data-testid="contacts-member-item-${adminUserId}"]`).waitFor({ state: "visible", timeout: 8_000 });
        await peerPage.waitForFunction(
          ({ uid, avatarId }) => {
            const item = document.querySelector(`[data-testid="contacts-member-item-${uid}"]`);
            const box = item?.querySelector(`[data-bot-avatar-id="${avatarId}"]`);
            const img = box?.querySelector("img");
            return Boolean(img && img.complete && img.naturalWidth > 0);
          },
          { uid: adminUserId, avatarId: savedAvatarId41 },
          { timeout: 10_000 }
        );
        await peerPage.keyboard.press("Escape");
        await contactsPop.waitFor({ state: "hidden", timeout: 3_000 });

        // 2b) 一对一会话：侧栏、顶栏、详情、消息旁均使用同一张上传头像，且顶栏/详情不触发编辑
        await peerSidebar.locator(`[data-session-id="${dmSession41.id}"] button`).first().click();
        await peerPage.waitForFunction(
          ({ title, dmSid, avatarId }) => {
            const hdrTitle = (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim();
            const imgOk = (root) => {
              const el = root?.getAttribute("data-bot-avatar-id") === avatarId ? root : root?.querySelector(`[data-bot-avatar-id="${avatarId}"]`);
              const img = el?.querySelector("img");
              return Boolean(img && img.complete && img.naturalWidth > 0);
            };
            const sideEl = document.querySelector(`[data-testid="sidebar-user-avatar-${dmSid}"]`);
            const hdrEl = document.querySelector('[data-testid="header-im-user-avatar"]');
            const detailEl = document.querySelector('[data-testid="im-detail-user-avatar"]');
            const dmMsgEl = document.querySelector('[data-testid^="dm-msg-sender-avatar-"]');
            return hdrTitle === title && imgOk(sideEl) && imgOk(hdrEl) && imgOk(detailEl) && imgOk(dmMsgEl);
          },
          { title: adminDisplayName, dmSid: dmSession41.id, avatarId: savedAvatarId41 },
          { timeout: 15_000 }
        );

        await peerPage.locator('[data-testid="header-im-user-avatar"]').click();
        await peerPage.locator('[data-testid="im-detail-user-avatar"]').click();
        if (
          (await peerPage.locator('[data-testid="account-avatar-editor"]').count()) !== 0 ||
          (await peerPage.locator('div[role="dialog"][aria-label="设置"]').count()) !== 0
        ) {
          throw new Error("41 点击一对一顶栏或右侧详情头像不应变成修改个人头像入口");
        }

        // 2c) 群聊：侧栏群复合头像、顶栏、群顶栏成员堆、群消息旁、右侧成员名单均使用同一张上传头像
        await peerSidebar.locator(`[data-session-id="${groupSession41.id}"] button`).first().click();
        await peerPage.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").includes("头像共享群404"),
          undefined,
          { timeout: 10_000 }
        );
        await peerPage.locator('[data-testid="header-group-members-btn"]').click();
        await peerPage.locator('[data-testid="im-right-panel-members"]').waitFor({ state: "visible", timeout: 5_000 });
        if (
          (await peerPage.locator('[data-testid="account-avatar-editor"]').count()) !== 0 ||
          (await peerPage.locator('div[role="dialog"][aria-label="设置"]').count()) !== 0
        ) {
          throw new Error("41 点击群顶栏成员堆不应变成修改个人头像入口");
        }

        await peerPage.waitForFunction(
          ({ grpSid, uid, avatarId }) => {
            const hasImg = (root) => {
              if (!root) return false;
              const match = root.getAttribute("data-bot-avatar-id") === avatarId
                ? root
                : root.querySelector(`[data-bot-avatar-id="${avatarId}"]`);
              const img = match?.querySelector("img");
              return Boolean(img && img.complete && img.naturalWidth > 0);
            };
            const sideGrp = document.querySelector(`[data-testid="sidebar-group-avatar-${grpSid}"]`);
            const hdrGrp = document.querySelector('[data-testid="header-im-group-avatar"]');
            const hdrMembers = document.querySelector('[data-testid="header-group-members-btn"]');
            const grpMsg = document.querySelector('[data-testid^="group-msg-sender-"]');
            const memberRow = document.querySelector(`[data-testid="group-member-row-user-${uid}"]`);
            return (
              hasImg(sideGrp) &&
              hasImg(hdrGrp) &&
              hasImg(hdrMembers) &&
              hasImg(grpMsg) &&
              hasImg(memberRow)
            );
          },
          { grpSid: groupSession41.id, uid: adminUserId, avatarId: savedAvatarId41 },
          { timeout: 15_000 }
        );

        const sharedTelemetry41 = await collectDomTelemetry(peerPage);
        if (
          sharedTelemetry41.horizontalOverflowPx > 0 ||
          sharedTelemetry41.unlabeledVisibleButtonsCount > 0 ||
          !sharedTelemetry41.conversationVisible
        ) {
          throw new Error(`41 群聊共享头像主界面遥测异常: ${JSON.stringify(sharedTelemetry41)}`);
        }
        const sharedShot41 = await snap(peerPage, "41b-member-avatar-shared-im.png");

        return {
          presetShot: presetShot41,
          sharedShot: sharedShot41,
          dialogTelemetry: dialogTelemetry41,
          telemetry: sharedTelemetry41
        };
      } finally {
        if (ctx41Peer) await ctx41Peer.close().catch(() => {});
        if (ctx41Admin) await ctx41Admin.close().catch(() => {});
        await fetch(`${controlPlaneUrl}/api/me/profile`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ avatar: null })
        }).catch(() => {});
        for (const sid of createdSessionIds41) {
          await rpcCloud41("session.delete", { sessionId: sid }, "41-clean-session").catch(() => {});
        }
      }
    });

    // 42. Issue #381：被停用的 Bot 和被禁用的成员不再出现在点名、添加成员、转发目标与群成员名单中，现有一对一保留历史并仅置输入框不可用
    await runScenario(scenarios, "42-disabled-bot-and-member-im-381", async () => {
      const rpcCloud41 = async (method, params = {}, id = `41-${method}`, token = e2eAuth.accessToken) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) {
          throw new Error(`41 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };

      const suffix41 = Date.now();
      const chenCreds41 = {
        email: `e2e-chen-381-${suffix41}@tracking-harness.dev`,
        displayName: "陈同事381",
        password: "MemberPass381!",
        orgRole: "member"
      };
      const linCreds41 = {
        email: `e2e-lin-381-${suffix41}@tracking-harness.dev`,
        displayName: "林同事381",
        password: "MemberPass381!",
        orgRole: "member"
      };

      let ctx41 = null;
      const createdBotIds41 = [];
      const createdSessionIds41 = [];
      const createdUserIds41 = [];

      try {
        const createUser41 = async (creds) => {
          const res = await fetch(`${controlPlaneUrl}/api/admin/users`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${e2eAuth.accessToken}`
            },
            body: JSON.stringify(creds)
          });
          if (!res.ok) {
            throw new Error(`41 创建成员失败 (${creds.displayName}): HTTP ${res.status}`);
          }
          const user = await res.json();
          const uid = user.userId || user.id;
          createdUserIds41.push(uid);
          return uid;
        };

        const chenUserId41 = await createUser41(chenCreds41);
        const linUserId41 = await createUser41(linCreds41);

        const linLoginRes41 = await fetch(`${controlPlaneUrl}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: linCreds41.email, password: linCreds41.password })
        });
        if (!linLoginRes41.ok) {
          throw new Error(`41 林同事登录失败: HTTP ${linLoginRes41.status}`);
        }
        const linAuth41 = await linLoginRes41.json();

        const activeBotCreated41 = await rpcCloud41(
          "bot.create",
          { name: "值班助手381", instructions: "负责日常值班协同" },
          "41-create-active-bot"
        );
        createdBotIds41.push(activeBotCreated41.bot.id);

        const disabledBotCreated41 = await rpcCloud41(
          "bot.create",
          { name: "下线助手381", instructions: "即将停用的历史助手" },
          "41-create-disabled-bot"
        );
        createdBotIds41.push(disabledBotCreated41.bot.id);

        const meRes41 = await fetch(`${controlPlaneUrl}/api/auth/me`, {
          headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
        });
        const meJson41 = await meRes41.json();
        const myUserId41 = meJson41?.user?.id || "";
        if (!myUserId41) {
          throw new Error(`41 获取当前用户 ID 失败: ${JSON.stringify(meJson41)}`);
        }

        // 由待禁用成员「林同事381」发起与主账号的 user_dm 并互发历史消息
        const linDm41 = await rpcCloud41(
          "session.create",
          { kind: "user_dm", peerUserId: myUserId41 },
          "41-create-user-dm",
          linAuth41.accessToken
        );
        createdSessionIds41.push(linDm41.id);
        await rpcCloud41(
          "session.send",
          { sessionId: linDm41.id, content: "请核对 381 一对一历史纪要" },
          "41-send-dm-hist-1",
          linAuth41.accessToken
        );
        await rpcCloud41(
          "session.send",
          { sessionId: linDm41.id, content: "好的，我先记下来" },
          "41-send-dm-hist-2"
        );

        // 创建群聊包含陈同事、林同事、值班助手、下线助手，并发送群内历史消息与附件
        const groupCreated41 = await rpcCloud41(
          "session.create",
          {
            kind: "group",
            title: "停用排除群381",
            participantUserIds: [chenUserId41, linUserId41],
            participantBotIds: [activeBotCreated41.bot.id, disabledBotCreated41.bot.id]
          },
          "41-create-group"
        );
        const groupSessionId41 = groupCreated41.id;
        createdSessionIds41.push(groupSessionId41);

        const groupUploadRes41 = await fetch(`${controlPlaneUrl}/upload`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            sessionId: groupSessionId41,
            name: "project-brief-381.txt",
            contentBase64: Buffer.from("381 群历史文档内容", "utf8").toString("base64"),
            mimeType: "text/plain"
          })
        });
        if (!groupUploadRes41.ok) {
          throw new Error(`41 群上传历史附件失败: HTTP ${groupUploadRes41.status}`);
        }
        const groupAtt41 = await groupUploadRes41.json();
        await rpcCloud41(
          "session.send",
          { sessionId: groupSessionId41, content: "林同事381 的群内历史发言" },
          "41-send-grp-hist-lin",
          linAuth41.accessToken
        );
        await rpcCloud41(
          "session.send",
          {
            sessionId: groupSessionId41,
            content: "群内共享文档已归档",
            attachments: [groupAtt41]
          },
          "41-send-grp-hist-file"
        );

        ctx41 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page41 = await ctx41.newPage();
        attachListeners(page41, "web-41-disabled-im");
        await page41.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page41.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup41] = await Promise.all([
          ctx41.waitForEvent("page", { timeout: 15_000 }),
          page41.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup41.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup41.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup41.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup41.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup41.locator('button[type="submit"]').click();
        await page41.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        const sidebar41 = page41.locator('aside[aria-label="左侧导航栏"]');
        const groupBtn41 = sidebar41.locator(`[data-session-id="${groupSessionId41}"] button`).first();
        await groupBtn41.waitFor({ state: "visible", timeout: 15_000 });
        await groupBtn41.click();
        await page41.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").includes("停用排除群381"),
          undefined,
          { timeout: 10_000 }
        );

        // 先打开一次转发弹层缓存旧 Bot/成员名单，随后在服务端停用「下线助手381」与禁用「林同事381」
        const firstFwdBtn41 = page41.locator('[data-testid="artifact-card-forward-btn"]').first();
        await firstFwdBtn41.waitFor({ state: "visible", timeout: 10_000 });
        await firstFwdBtn41.click();
        const preFwd41 = page41.getByTestId("forward-artifact-popover");
        await preFwd41.waitFor({ state: "visible", timeout: 5_000 });
        await preFwd41.getByTestId(`forward-target-bot-${disabledBotCreated41.bot.id}`).waitFor({ state: "visible", timeout: 5_000 });
        await preFwd41.getByTestId(`forward-target-user-${linUserId41}`).waitFor({ state: "visible", timeout: 8_000 });
        await preFwd41.getByTestId(`forward-target-user-${chenUserId41}`).waitFor({ state: "visible", timeout: 8_000 });
        await page41.keyboard.press("Escape");
        await preFwd41.waitFor({ state: "hidden", timeout: 5_000 });

        const disableBotRes41 = await fetch(
          `${controlPlaneUrl}/api/admin/bots/${encodeURIComponent(disabledBotCreated41.bot.id)}/disable`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
          }
        );
        if (!disableBotRes41.ok) {
          throw new Error(`41 停用 Bot 失败: HTTP ${disableBotRes41.status}`);
        }
        const disableUserRes41 = await fetch(
          `${controlPlaneUrl}/api/admin/users/${encodeURIComponent(linUserId41)}`,
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${e2eAuth.accessToken}`
            },
            body: JSON.stringify({ status: "disabled" })
          }
        );
        if (!disableUserRes41.ok) {
          throw new Error(`41 禁用成员失败: HTTP ${disableUserRes41.status}`);
        }

        // 1) 切到群聊「成员」页：已停用 Bot 与已禁用成员被剔除，无「已停用」标签，历史消息仍保留
        await page41.locator('[data-testid="header-group-members-btn"]').click();
        const membersPane41 = page41.getByTestId("im-right-panel-members");
        await membersPane41.waitFor({ state: "visible", timeout: 8_000 });
        await page41.waitForFunction(
          ({ dBotId, dUserId }) => {
            const pane = document.querySelector('[data-testid="im-right-panel-members"]');
            return (
              Boolean(pane) &&
              !pane.querySelector(`[data-testid="group-member-row-bot-${dBotId}"]`) &&
              !pane.querySelector(`[data-testid="group-member-row-user-${dUserId}"]`)
            );
          },
          { dBotId: disabledBotCreated41.bot.id, dUserId: linUserId41 },
          { timeout: 10_000 }
        );
        const membersCheck41 = await page41.evaluate(
          ({ aBotId, aUserId }) => {
            const pane = document.querySelector('[data-testid="im-right-panel-members"]');
            return {
              hasActiveBot: Boolean(pane?.querySelector(`[data-testid="group-member-row-bot-${aBotId}"]`)),
              hasActiveUser: Boolean(pane?.querySelector(`[data-testid="group-member-row-user-${aUserId}"]`)),
              text: pane?.textContent || "",
              bodyText: document.body?.innerText || ""
            };
          },
          { aBotId: activeBotCreated41.bot.id, aUserId: chenUserId41 }
        );
        if (
          !membersCheck41.hasActiveBot ||
          !membersCheck41.hasActiveUser ||
          membersCheck41.text.includes("已停用") ||
          membersCheck41.text.includes("已禁用") ||
          !membersCheck41.bodyText.includes("林同事381 的群内历史发言")
        ) {
          throw new Error(`41 群成员名单或历史消息断言失败: ${JSON.stringify(membersCheck41)}`);
        }

        // 2) 添加成员候选不含已停用 Bot 与已禁用成员
        const addBtn41 = page41.getByTestId("group-members-add-toggle-btn");
        if ((await addBtn41.count()) > 0) {
          await addBtn41.click();
          const addList41 = page41.getByTestId("group-members-add-list");
          await addList41.waitFor({ state: "visible", timeout: 5_000 });
          const addText41 = (await addList41.textContent()) || "";
          if (addText41.includes("下线助手381") || addText41.includes("林同事381")) {
            throw new Error(`41 添加成员列表仍含已停用对象: ${addText41}`);
          }
          await page41.locator('button[aria-label="收起候选成员列表"]').click();
        }

        // 3) 群聊 @ 点名菜单不含已停用 Bot 与已禁用成员
        const composer41 = page41.getByTestId("composer-input");
        await composer41.click();
        await composer41.fill("@");
        const mentionMenu41 = page41.getByTestId("group-mention-menu");
        await mentionMenu41.waitFor({ state: "visible", timeout: 5_000 });
        const mentionText41 = (await mentionMenu41.textContent()) || "";
        if (
          !mentionText41.includes("陈同事381") ||
          !mentionText41.includes("值班助手381") ||
          mentionText41.includes("林同事381") ||
          mentionText41.includes("下线助手381")
        ) {
          throw new Error(`41 群聊 @ 点名名单断言失败: ${mentionText41}`);
        }
        await composer41.fill("");

        // 4) 转发目标即使此前打开过也不会缓存残留已停用 Bot 或已禁用成员
        await page41.locator('[data-testid="artifact-card-forward-btn"]').first().click();
        const fwdPop41 = page41.getByTestId("forward-artifact-popover");
        await fwdPop41.waitFor({ state: "visible", timeout: 5_000 });
        await page41.waitForFunction(
          ({ dBotId, dUserId, aBotId, aUserId }) => {
            const pop = document.querySelector('[data-testid="forward-artifact-popover"]');
            return (
              Boolean(pop) &&
              !pop.querySelector(`[data-testid="forward-target-bot-${dBotId}"]`) &&
              !pop.querySelector(`[data-testid="forward-target-user-${dUserId}"]`) &&
              Boolean(pop.querySelector(`[data-testid="forward-target-bot-${aBotId}"]`)) &&
              Boolean(pop.querySelector(`[data-testid="forward-target-user-${aUserId}"]`))
            );
          },
          {
            dBotId: disabledBotCreated41.bot.id,
            dUserId: linUserId41,
            aBotId: activeBotCreated41.bot.id,
            aUserId: chenUserId41
          },
          { timeout: 8_000 }
        );
        const fwdCheck41 = await page41.evaluate(
          ({ aBotId, aUserId }) => {
            const pop = document.querySelector('[data-testid="forward-artifact-popover"]');
            return {
              hasActiveBot: Boolean(pop?.querySelector(`[data-testid="forward-target-bot-${aBotId}"]`)),
              hasActiveUser: Boolean(pop?.querySelector(`[data-testid="forward-target-user-${aUserId}"]`)),
              text: pop?.textContent || ""
            };
          },
          { aBotId: activeBotCreated41.bot.id, aUserId: chenUserId41 }
        );
        if (
          !fwdCheck41.hasActiveBot ||
          !fwdCheck41.hasActiveUser ||
          fwdCheck41.text.includes("下线助手381") ||
          fwdCheck41.text.includes("林同事381")
        ) {
          throw new Error(`41 转发目标名单断言失败: ${JSON.stringify(fwdCheck41)}`);
        }
        await page41.keyboard.press("Escape");
        await fwdPop41.waitFor({ state: "hidden", timeout: 5_000 });

        await setWorkbenchTheme(page41, "light");
        await page41.waitForTimeout(150);
        const lightTelemetry41 = await collectDomTelemetry(page41);
        if (lightTelemetry41.horizontalOverflowPx > 0 || lightTelemetry41.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`41 浅色群成员页遥测异常: ${JSON.stringify(lightTelemetry41)}`);
        }
        const lightShot41 = await snap(page41, "41a-disabled-im-group-members-light.png");

        // 5) 刷新页面验证侧栏不再出现已停用 Bot 私聊，现有一对一仍保留且打开只读看记录
        await page41.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
        await sidebar41.locator(`[data-session-id="${linDm41.id}"]`).waitFor({ state: "visible", timeout: 15_000 });
        if ((await sidebar41.locator(`[data-session-id="${disabledBotCreated41.session.id}"]`).count()) !== 0) {
          throw new Error("41 侧栏仍残留已停用 Bot 的私聊入口");
        }

        await sidebar41.locator(`[data-session-id="${linDm41.id}"] button`).first().click();
        await page41.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === "林同事381",
          undefined,
          { timeout: 10_000 }
        );
        await page41.waitForFunction(
          () => (document.body?.innerText || "").includes("请核对 381 一对一历史纪要"),
          undefined,
          { timeout: 10_000 }
        );

        await setWorkbenchTheme(page41, "dark");
        await page41.waitForTimeout(150);
        const roAudit41 = await page41.evaluate(() => {
          const readonlyNotice = document.querySelector('[data-testid="composer-readonly-notice"]');
          const input = document.querySelector('[data-testid="composer-input"]');
          const headerBadge = document.querySelector('[data-testid="header-im-disabled-badge"]');
          const detailBadge = document.querySelector('[data-testid="im-detail-disabled-badge"]');
          const muteToggle = document.querySelector('[data-testid="im-detail-mute-toggle"]');
          const capsule = document.querySelector('[data-testid="composer-capsule"] [data-readonly="true"]');
          const mainText = document.querySelector("main")?.innerText || document.body?.innerText || "";
          return {
            hasReadonlyNotice: Boolean(readonlyNotice?.textContent?.includes("该成员已停用，当前为只读历史记录")),
            noLiveComposerInput: !input,
            hasHeaderDisabledBadge: headerBadge?.textContent?.trim() === "已停用",
            hasDetailDisabledBadge: detailBadge?.textContent?.trim() === "已停用",
            muteToggleHidden: !muteToggle,
            hasReadOnlyAttr: Boolean(capsule),
            hasHistory: mainText.includes("请核对 381 一对一历史纪要") && mainText.includes("好的，我先记下来")
          };
        });
        if (
          !roAudit41.hasReadonlyNotice ||
          !roAudit41.noLiveComposerInput ||
          !roAudit41.hasHeaderDisabledBadge ||
          !roAudit41.hasDetailDisabledBadge ||
          !roAudit41.muteToggleHidden ||
          !roAudit41.hasReadOnlyAttr ||
          !roAudit41.hasHistory
        ) {
          throw new Error(`41 已禁用成员只读一对一断言失败 (#709): ${JSON.stringify(roAudit41)}`);
        }

        const darkTelemetry41 = await collectDomTelemetry(page41);
        if (darkTelemetry41.horizontalOverflowPx > 0 || darkTelemetry41.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`41 深色只读一对一遥测异常: ${JSON.stringify(darkTelemetry41)}`);
        }
        const darkShot41 = await snap(page41, "41b-disabled-im-dm-readonly-dark.png");

        return {
          lightShot: lightShot41,
          darkShot: darkShot41,
          telemetry: darkTelemetry41
        };
      } finally {
        if (ctx41) await ctx41.close().catch(() => {});
        for (const sid of createdSessionIds41) {
          await rpcCloud41("session.delete", { sessionId: sid }, "41-clean-session").catch(() => {});
        }
        for (const bId of createdBotIds41) {
          await rpcCloud41("bot.delete", { botId: bId }, "41-clean-bot").catch(() => {});
        }
        for (const uId of createdUserIds41) {
          await fetch(`${controlPlaneUrl}/api/admin/users/${encodeURIComponent(uId)}`, {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${e2eAuth.accessToken}`
            },
            body: JSON.stringify({ status: "disabled" })
          }).catch(() => {});
        }
      }
    });

    // 43. Issue #402：开启系统通知后，群聊、一对一与 Bot 对话的新消息/点名/跟进结果离屏提醒及单场免打扰
    await runScenario(scenarios, "43-chat-notifications-and-mute-402", async () => {
      const rpcCloud41 = async (method, params = {}, id = `43-${method}`, token = e2eAuth.accessToken) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) {
          throw new Error(`43 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };

      const suffix41 = Date.now();
      const peerCreds41 = {
        email: `e2e-peer-402-${suffix41}@tracking-harness.dev`,
        displayName: "林协同402",
        password: "PeerPass402!",
        orgRole: "member"
      };
      let ctx41 = null;
      const createdBotIds41 = [];
      const createdSessionIds41 = [];

      try {
        const createPeerRes = await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify(peerCreds41)
        });
        if (!createPeerRes.ok) {
          throw new Error(`43 创建成员失败: HTTP ${createPeerRes.status}`);
        }
        const peerUser = await createPeerRes.json();
        const peerUserId41 = peerUser.userId || peerUser.id;

        const peerLoginRes = await fetch(`${controlPlaneUrl}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: peerCreds41.email, password: peerCreds41.password })
        });
        if (!peerLoginRes.ok) {
          throw new Error(`43 成员登录失败: HTTP ${peerLoginRes.status}`);
        }
        const peerAuth41 = await peerLoginRes.json();

        const botCreated41 = await rpcCloud41(
          "bot.create",
          { name: "哨兵助手402", instructions: "快速响应并送回结果" },
          "43-create-bot"
        );
        createdBotIds41.push(botCreated41.bot.id);
        const botDmSessionId41 = botCreated41.session.id;

        const groupCreated41 = await rpcCloud41(
          "session.create",
          {
            kind: "group",
            title: "值班协同群402",
            participantUserIds: [peerUserId41],
            participantBotIds: [botCreated41.bot.id]
          },
          "43-create-group"
        );
        const groupSessionId41 = groupCreated41.id;
        createdSessionIds41.push(groupSessionId41);

        const userDmCreated41 = await rpcCloud41(
          "session.create",
          { kind: "user_dm", peerUserId: peerUserId41 },
          "43-create-user-dm"
        );
        const userDmSessionId41 = userDmCreated41.id;

        ctx41 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page41 = await ctx41.newPage();
        attachListeners(page41, "web-43-chat-notifications");

        await page41.addInitScript(() => {
          window.__thNotifyLog = [];
          window.__thWindowFocused = true;
          Object.defineProperty(document, "hasFocus", {
            configurable: true,
            value: () => Boolean(window.__thWindowFocused)
          });
          class StubNotification {
            static permission = "granted";
            static async requestPermission() {
              return "granted";
            }
            constructor(title, options = {}) {
              this.title = title;
              this.body = options.body || "";
              this.tag = options.tag || "";
              window.__thNotifyLog.push({ title: this.title, body: this.body, tag: this.tag });
            }
            close() {}
          }
          window.Notification = StubNotification;
        });

        await page41.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page41.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup41] = await Promise.all([
          ctx41.waitForEvent("page", { timeout: 15_000 }),
          page41.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup41.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup41.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup41.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup41.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup41.locator('button[type="submit"]').click();
        await page41.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        const sidebar41 = page41.locator('aside[aria-label="左侧导航栏"]');
        await sidebar41.locator(`[data-session-id="${groupSessionId41}"]`).waitFor({ state: "visible", timeout: 10_000 });
        await sidebar41.locator(`[data-session-id="${groupSessionId41}"] button`).first().click();
        await page41.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").includes("值班协同群402"),
          undefined,
          { timeout: 10_000 }
        );
        await page41.waitForTimeout(300);

        // 1) 前台正在看该群聊时来消息：不得弹窗提醒
        await rpcCloud41(
          "session.send",
          { sessionId: groupSessionId41, content: "SECRET_FOREGROUND_TEXT 前台查看消息" },
          "43-fg-msg",
          peerAuth41.accessToken
        );
        await page41.waitForFunction(
          () => (document.body?.innerText || "").includes("前台查看消息"),
          undefined,
          { timeout: 10_000 }
        );
        const fgCount = await page41.evaluate(() => window.__thNotifyLog.length);
        if (fgCount !== 0) {
          throw new Error(`43 前台正在查看对话时不应弹出系统通知，实际收到 ${fgCount} 条`);
        }

        // 2) 切换为非前台状态：群聊新消息、@点名、一对一新消息、Bot 私聊回复均应收到简洁提醒且不含正文
        await page41.evaluate(() => {
          window.__thWindowFocused = false;
        });

        await rpcCloud41(
          "session.send",
          { sessionId: groupSessionId41, content: "SECRET_GROUP_PLAIN_402 请看下群公告" },
          "43-bg-group-msg",
          peerAuth41.accessToken
        );
        await rpcCloud41(
          "session.send",
          { sessionId: groupSessionId41, content: `@${e2eCredentials.displayName || "Admin"} SECRET_GROUP_MENTION_402 麻烦确认` },
          "43-bg-group-mention",
          peerAuth41.accessToken
        );
        await rpcCloud41(
          "session.send",
          { sessionId: userDmSessionId41, content: "SECRET_DM_402 今晚按时发布" },
          "43-bg-dm-msg",
          peerAuth41.accessToken
        );
        await rpcCloud41(
          "session.send",
          { sessionId: botDmSessionId41, content: "你好，请简要打个招呼" },
          "43-bg-bot-ask"
        );

        await page41.waitForFunction(
          () => Array.isArray(window.__thNotifyLog) && window.__thNotifyLog.length >= 4,
          undefined,
          { timeout: 25_000 }
        );
        const notifyLog41 = await page41.evaluate(() => window.__thNotifyLog);
        const notifyTextAll = JSON.stringify(notifyLog41);
        if (
          notifyTextAll.includes("SECRET_GROUP_PLAIN_402") ||
          notifyTextAll.includes("SECRET_GROUP_MENTION_402") ||
          notifyTextAll.includes("SECRET_DM_402") ||
          notifyTextAll.includes("任务完成") ||
          notifyTextAll.includes("等待确认")
        ) {
          throw new Error(`43 通知正文或用词违反克制规范: ${notifyTextAll}`);
        }
        if (
          !notifyLog41.some((n) => n.title === "值班协同群402" && n.body === "林协同402 发来新消息") ||
          !notifyLog41.some((n) => n.title === "值班协同群402" && n.body === "林协同402 提到了你") ||
          !notifyLog41.some((n) => n.title === "林协同402" && n.body === "在私聊中发来新消息") ||
          !notifyLog41.some((n) => n.title === "哨兵助手402" && /私聊/.test(n.body))
        ) {
          throw new Error(`43 未收齐四类通知提醒: ${notifyTextAll}`);
        }

        // 3) 恢复前台并通过侧栏右键对一对一开启免打扰，验证图标持久化、免打扰不弹通知但保留未读圆点、取消后恢复
        await page41.evaluate(() => {
          window.__thWindowFocused = true;
          window.__thNotifyLog = [];
        });
        const dmRow41 = sidebar41.locator(`[data-session-id="${userDmSessionId41}"]`);
        await dmRow41.waitFor({ state: "visible", timeout: 10_000 });
        await dmRow41.click({ button: "right" });
        const menu41 = page41.locator('div[role="menu"][aria-label="上下文菜单"]');
        await menu41.waitFor({ state: "visible", timeout: 5_000 });
        await menu41.getByText("免打扰", { exact: true }).click();
        await dmRow41.locator(`[data-testid="im-session-muted-${userDmSessionId41}"]`).waitFor({ state: "visible", timeout: 5_000 });

        // 切换到群聊并清空该一对一未读后，再后台发送消息验证免打扰不弹窗但未读圆点照常亮起
        await sidebar41.locator(`[data-session-id="${userDmSessionId41}"] button`).first().click();
        await page41.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").includes("林协同402"),
          undefined,
          { timeout: 10_000 }
        );
        await dmRow41.locator('[aria-label="未读"]').waitFor({ state: "detached", timeout: 5_000 });
        await sidebar41.locator(`[data-session-id="${groupSessionId41}"] button`).first().click();
        await page41.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").includes("值班协同群402"),
          undefined,
          { timeout: 10_000 }
        );

        await page41.evaluate(() => {
          window.__thWindowFocused = false;
          window.__thNotifyLog = [];
        });
        await rpcCloud41(
          "session.send",
          { sessionId: userDmSessionId41, content: "免打扰测试静音期间消息" },
          "43-muted-dm-msg",
          peerAuth41.accessToken
        );
        await dmRow41.locator('[aria-label="未读"]').waitFor({ state: "visible", timeout: 10_000 });
        await page41.waitForTimeout(300);
        const mutedCount = await page41.evaluate(() => window.__thNotifyLog.length);
        if (mutedCount !== 0) {
          throw new Error(`43 免打扰会话仍弹出 ${mutedCount} 条通知`);
        }

        // 打开右侧详情检查免打扰开关并截图（浅色 + 深色）
        if ((await page41.locator('[data-testid="im-right-panel"]').count()) === 0) {
          await sidebar41.getByRole("button", { name: "打开/关闭右侧栏" }).click();
          await page41.locator('[data-testid="im-right-panel"]').waitFor({ state: "visible", timeout: 5_000 });
        }
        await page41.locator('[data-testid="header-im-details-trigger"]').click();
        await page41.locator('[data-testid="im-detail-mute-toggle"]').waitFor({ state: "visible", timeout: 5_000 });

        await setWorkbenchTheme(page41, "light");
        await page41.waitForTimeout(150);
        const lightTelemetry41 = await collectDomTelemetry(page41);
        const lightShot41 = await snap(page41, "43a-chat-notifications-mute-light.png");

        await setWorkbenchTheme(page41, "dark");
        await page41.waitForTimeout(150);
        const darkShot41 = await snap(page41, "43b-chat-notifications-mute-dark.png");

        // 取消免打扰后恢复提醒
        await dmRow41.click({ button: "right" });
        await menu41.waitFor({ state: "visible", timeout: 5_000 });
        await menu41.getByText("取消免打扰", { exact: true }).click();
        await dmRow41.locator(`[data-testid="im-session-muted-${userDmSessionId41}"]`).waitFor({ state: "detached", timeout: 5_000 });
        await rpcCloud41(
          "session.send",
          { sessionId: userDmSessionId41, content: "取消免打扰后恢复通知" },
          "43-unmuted-dm-msg",
          peerAuth41.accessToken
        );
        await page41.waitForFunction(
          () => Array.isArray(window.__thNotifyLog) && window.__thNotifyLog.some((n) => n.title === "林协同402"),
          undefined,
          { timeout: 10_000 }
        );

        return {
          lightShot: lightShot41,
          darkShot: darkShot41,
          telemetry: lightTelemetry41
        };
      } finally {
        if (ctx41) await ctx41.close().catch(() => {});
        for (const sid of createdSessionIds41) {
          await rpcCloud41("session.delete", { sessionId: sid }, "43-clean-session").catch(() => {});
        }
        for (const bId of createdBotIds41) {
          await rpcCloud41("bot.delete", { botId: bId }, "43-clean-bot").catch(() => {});
        }
      }
    });

    // 44. Issue #401：云端搜索 Bot 私聊、群聊与成员一对一历史消息正文命中、归档过滤与跳转滚动高亮定位
    await runScenario(scenarios, "44-cloud-chat-history-search-locate-401", async () => {
      const rpcCloud44 = async (method, params = {}, id = `44-${method}`, token = e2eAuth.accessToken) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) {
          throw new Error(`44 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };

      const suffix44 = Date.now();
      const peerCreds44 = {
        email: `e2e-peer-401-${suffix44}@tracking-harness.dev`,
        displayName: "协作者401",
        password: "MemberPass401!",
        orgRole: "member"
      };

      let ctx44 = null;
      const createdBotIds44 = [];
      const createdSessionIds44 = [];

      try {
        const createPeerRes = await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify(peerCreds44)
        });
        if (!createPeerRes.ok) {
          throw new Error(`44 创建成员失败: HTTP ${createPeerRes.status}`);
        }
        const peerUser = await createPeerRes.json();
        const peerUserId44 = peerUser.userId || peerUser.id;

        const botCreated44 = await rpcCloud44(
          "bot.create",
          { name: "检索小助手401", instructions: "只按正常简短回复" },
          "44-create-bot"
        );
        createdBotIds44.push(botCreated44.bot.id);
        const botDmSessionId44 = botCreated44.session.id;

        const groupCreated44 = await rpcCloud44(
          "session.create",
          {
            kind: "group",
            title: "历史搜索验证群401",
            participantUserIds: [peerUserId44],
            participantBotIds: [botCreated44.bot.id]
          },
          "44-create-group"
        );
        const groupSessionId44 = groupCreated44.id;
        createdSessionIds44.push(groupSessionId44);

        const dmCreated44 = await rpcCloud44(
          "session.create",
          {
            kind: "user_dm",
            peerUserId: peerUserId44
          },
          "44-create-user-dm"
        );
        const userDmSessionId44 = dmCreated44.id;
        createdSessionIds44.push(userDmSessionId44);

        // 1) 为 Bot 私聊、群聊与一对一写入早期历史消息，再填充多条后续消息彻底覆盖 lastMessagePreview 并撑出滚动条
        const botFirst44 = await rpcCloud44(
          "session.send",
          {
            sessionId: botDmSessionId44,
            content: "早期私聊协议归档 BotDmHistProbe401 请记录该条历史消息"
          },
          "44-bot-hist"
        );
        await rpcCloud44(
          "session.send",
          {
            sessionId: botDmSessionId44,
            content: "私聊最近补充说明 BotDmTailMarker401"
          },
          "44-bot-tail"
        );

        const grpFirst44 = await rpcCloud44(
          "session.send",
          {
            sessionId: groupSessionId44,
            content: "早期群聊需求基线 GroupHistProbe401 请确认架构拆分边界"
          },
          "44-grp-hist"
        );
        for (let i = 1; i <= 26; i += 1) {
          await rpcCloud44(
            "session.send",
            {
              sessionId: groupSessionId44,
              content: `群聊日常进度播报第 ${i} 条，用于验证搜索命中早期消息后的视口滚动定位。`
            },
            `44-grp-fill-${i}`
          );
        }

        const dmFirst44 = await rpcCloud44(
          "session.send",
          {
            sessionId: userDmSessionId44,
            content: "早期一对一排期约定 UserDmHistProbe401 下周三联合验收"
          },
          "44-dm-hist"
        );
        for (let i = 1; i <= 26; i += 1) {
          await rpcCloud44(
            "session.send",
            {
              sessionId: userDmSessionId44,
              content: `一对一日常同步消息第 ${i} 条。`
            },
            `44-dm-fill-${i}`
          );
        }
        await rpcCloud44(
          "session.update",
          { sessionId: userDmSessionId44, isArchived: true },
          "44-archive-dm"
        );

        // 2) 登录 Web 云端工作台并按 Ctrl+K 搜索群聊历史消息正文
        ctx44 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page44 = await ctx44.newPage();
        attachListeners(page44, "web-44-cloud-chat-search");
        await page44.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page44.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup44] = await Promise.all([
          ctx44.waitForEvent("page", { timeout: 15_000 }),
          page44.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup44.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup44.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup44.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup44.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup44.locator('button[type="submit"]').click();
        await page44.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        await page44.locator('aside[aria-label="左侧导航栏"]').getByRole("button", { name: "新建对话", exact: true }).click();
        await page44.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });

        await page44.keyboard.press("Control+k");
        const dialog44 = page44.locator('div[role="dialog"][aria-label="搜索对话"]');
        await dialog44.waitFor({ state: "visible", timeout: 5_000 });
        const searchInput44 = dialog44.locator('[data-testid="search-modal-input"]');

        // 检索群聊早期历史消息
        await searchInput44.fill("GroupHistProbe401");
        const grpCard44 = dialog44.locator(`[data-testid="search-result-${groupSessionId44}"]`);
        await grpCard44.locator("mark", { hasText: "GroupHistProbe401" }).first().waitFor({ state: "visible", timeout: 8_000 });
        const modalTelemetry44 = await collectDomTelemetry(page44);
        if (modalTelemetry44.horizontalOverflowPx > 0 || modalTelemetry44.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`44 SearchModal 浅色遥测异常: ${JSON.stringify(modalTelemetry44)}`);
        }
        const shotModal44 = await snap(page44, "44a-cloud-chat-search-modal-light.png");

        // 点击群聊命中结果：应当关闭弹窗、进入群聊、高亮目标历史消息并将其滚入可视区域内
        await grpCard44.locator("button").first().click();
        await dialog44.waitFor({ state: "hidden", timeout: 5_000 });
        const grpTargetRow = page44.locator(
          `[data-user-message-id="${grpFirst44.messageId}"][data-search-highlighted="true"]`
        );
        await grpTargetRow.waitFor({ state: "visible", timeout: 10_000 });
        await page44.waitForTimeout(250);

        const grpLocateCheck = await page44.evaluate((msgId) => {
          const row = document.querySelector(`[data-user-message-id="${msgId}"]`);
          const rect = row ? row.getBoundingClientRect() : null;
          const viewport = row?.closest(".slim-scroll");
          const vpRect = viewport ? viewport.getBoundingClientRect() : null;
          return {
            highlighted: row?.getAttribute("data-search-highlighted") === "true",
            rect: rect ? { top: rect.top, bottom: rect.bottom } : null,
            vpRect: vpRect ? { top: vpRect.top, bottom: vpRect.bottom } : null,
            scrollHeight: viewport?.scrollHeight ?? 0,
            clientHeight: viewport?.clientHeight ?? 0,
            scrollTop: viewport?.scrollTop ?? 0
          };
        }, grpFirst44.messageId);
        if (
          !grpLocateCheck.highlighted ||
          !grpLocateCheck.rect ||
          !grpLocateCheck.vpRect ||
          grpLocateCheck.scrollHeight <= grpLocateCheck.clientHeight ||
          grpLocateCheck.rect.bottom <= grpLocateCheck.vpRect.top ||
          grpLocateCheck.rect.top >= grpLocateCheck.vpRect.bottom
        ) {
          throw new Error(`44 群聊历史消息定位视口检查失败: ${JSON.stringify(grpLocateCheck)}`);
        }
        const locateTelemetry44 = await collectDomTelemetry(page44);
        if (locateTelemetry44.horizontalOverflowPx > 0 || locateTelemetry44.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`44 群聊定位后浅色遥测异常: ${JSON.stringify(locateTelemetry44)}`);
        }
        const shotLocateLight44 = await snap(page44, "44b-cloud-chat-search-locate-light.png");

        // 3) 校验 Bot 私聊历史消息可搜出并跳转定位（含主命中与次级命中子结果按钮）
        await page44.keyboard.press("Control+k");
        await dialog44.waitFor({ state: "visible", timeout: 5_000 });
        await searchInput44.fill("BotDmHistProbe401");
        const botCard44 = dialog44.locator(`[data-testid="search-result-${botDmSessionId44}"]`);
        await botCard44.locator("mark", { hasText: "BotDmHistProbe401" }).first().waitFor({ state: "visible", timeout: 8_000 });
        const botSubHits44 = botCard44.locator('[aria-label="该对话中的其他命中结果"] button');
        const botSubHitCount44 = await botSubHits44.count();
        await botCard44.locator("button").first().click();
        await dialog44.waitFor({ state: "hidden", timeout: 5_000 });
        const botPrimaryHl = page44.locator('[data-search-highlighted="true"]').first();
        await botPrimaryHl.waitFor({ state: "visible", timeout: 10_000 });
        const botPrimaryText = (await botPrimaryHl.textContent()) ?? "";
        if (!botPrimaryText.includes("BotDmHistProbe401")) {
          throw new Error(`44 Bot 私聊主命中定位内容不匹配: ${botPrimaryText}`);
        }
        if (botSubHitCount44 > 0) {
          await page44.keyboard.press("Control+k");
          await dialog44.waitFor({ state: "visible", timeout: 5_000 });
          await searchInput44.fill("BotDmHistProbe401");
          await botSubHits44.first().waitFor({ state: "visible", timeout: 8_000 });
          await botSubHits44.first().click();
          await dialog44.waitFor({ state: "hidden", timeout: 5_000 });
        }
        await page44
          .locator(`[data-user-message-id="${botFirst44.messageId}"][data-search-highlighted="true"]`)
          .waitFor({ state: "visible", timeout: 10_000 });

        // 4) 先切至深色主题与 1024x768 视口（弹窗关闭状态避免背景 inert），再开启 SearchModal 校验已归档一对一筛选与跳转定位
        await setWorkbenchTheme(page44, "dark");
        await page44.setViewportSize({ width: 1024, height: 768 });
        await page44.waitForTimeout(150);

        await page44.keyboard.press("Control+k");
        await dialog44.waitFor({ state: "visible", timeout: 5_000 });
        await searchInput44.fill("UserDmHistProbe401");
        const dmCard44 = dialog44.locator(`[data-testid="search-result-${userDmSessionId44}"]`);
        await dmCard44.locator("mark", { hasText: "UserDmHistProbe401" }).first().waitFor({ state: "visible", timeout: 8_000 });
        const archiveBtn44 = dialog44.getByRole("button", { name: "含已归档", exact: true });
        await archiveBtn44.click();
        await dialog44.locator('[data-testid="search-empty-state"]').waitFor({ state: "visible", timeout: 5_000 });
        await archiveBtn44.click();
        await dmCard44.locator("mark", { hasText: "UserDmHistProbe401" }).first().waitFor({ state: "visible", timeout: 8_000 });

        await dmCard44.locator("button").first().click();
        await dialog44.waitFor({ state: "hidden", timeout: 5_000 });
        await page44
          .locator(`[data-user-message-id="${dmFirst44.messageId}"][data-search-highlighted="true"]`)
          .waitFor({ state: "visible", timeout: 10_000 });
        await page44.waitForTimeout(250);
        const dmLocateCheck = await page44.evaluate((msgId) => {
          const row = document.querySelector(`[data-user-message-id="${msgId}"]`);
          const rect = row ? row.getBoundingClientRect() : null;
          const viewport = row?.closest(".slim-scroll");
          const vpRect = viewport ? viewport.getBoundingClientRect() : null;
          return {
            highlighted: row?.getAttribute("data-search-highlighted") === "true",
            rect: rect ? { top: rect.top, bottom: rect.bottom } : null,
            vpRect: vpRect ? { top: vpRect.top, bottom: vpRect.bottom } : null,
            scrollHeight: viewport?.scrollHeight ?? 0,
            clientHeight: viewport?.clientHeight ?? 0
          };
        }, dmFirst44.messageId);
        if (
          !dmLocateCheck.highlighted ||
          !dmLocateCheck.rect ||
          !dmLocateCheck.vpRect ||
          dmLocateCheck.scrollHeight <= dmLocateCheck.clientHeight ||
          dmLocateCheck.rect.bottom <= dmLocateCheck.vpRect.top ||
          dmLocateCheck.rect.top >= dmLocateCheck.vpRect.bottom
        ) {
          throw new Error(`44 一对一深色 1024px 历史消息定位视口检查失败: ${JSON.stringify(dmLocateCheck)}`);
        }
        const dmDarkTelemetry44 = await collectDomTelemetry(page44);
        if (dmDarkTelemetry44.horizontalOverflowPx > 0 || dmDarkTelemetry44.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`44 一对一深色 1024px 定位遥测异常: ${JSON.stringify(dmDarkTelemetry44)}`);
        }
        const shotDark44 = await snap(page44, "44c-cloud-chat-search-dark-1024.png");

        return {
          modalShot: shotModal44,
          locateLightShot: shotLocateLight44,
          locateDarkShot: shotDark44,
          telemetry: locateTelemetry44
        };
      } finally {
        if (ctx44) await ctx44.close().catch(() => {});
        for (const sid of createdSessionIds44) {
          await rpcCloud44("session.delete", { sessionId: sid }, "44-clean-session").catch(() => {});
        }
        for (const bId of createdBotIds44) {
          await rpcCloud44("bot.delete", { botId: bId }, "44-clean-bot").catch(() => {});
        }
      }
    });

}
