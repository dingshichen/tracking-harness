import path from "node:path";
import { runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry } from "../helpers/dom-telemetry.mjs";
import { readCustomOptions, setAdminTheme } from "../helpers/workbench-ui.mjs";

/**
 * Control Center 中控管理控制台及 member/auditor RBAC 权限隔离校验场景（16 ~ 16b）。
 * @author ding.shichen
 */
export async function runAdminConsoleAndRbacScenarios(ctx) {
  const { adminUrl, controlPlaneUrl, browser, scenarios, attachListeners, snap, page, e2eCredentials, e2eAuth } = ctx;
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
        const overviewText = (await adminPage.locator('[data-testid="admin-overview-view"]').textContent()) ?? "";
        if (overviewText.includes("异常空间: 0") || overviewText.includes("暂无模型调用记录")) {
          throw new Error(`Admin Overview 仍出现 0 异常提示或空态模板句 (#394): ${overviewText}`);
        }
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

        // #345: 中控左下改用与工作台一致的紧凑账户触发器（移除常驻用户卡与角色徽章）
        if ((await adminPage.locator('aside[aria-label="中控导航栏"] [data-testid="sidebar-user-card"]').count()) > 0) {
          throw new Error("16 中控左下不得保留旧 sidebar-user-card 常驻框 (#345)");
        }
        const adminAccountTrigger = adminPage.locator('aside[aria-label="中控导航栏"] [data-testid="sidebar-account-trigger"]');
        await adminAccountTrigger.waitFor({ state: "visible", timeout: 5_000 });
        await assertSingleActiveNav("总览");
        await assertButtonHoverChangesBg(adminPage, nav.getByRole("button", { name: "用户与角色" }), "浅色侧栏菜单 用户与角色");
        await assertButtonHoverChangesBg(
          adminPage,
          adminPage.locator('[data-testid="admin-overview-view"] button:has-text("刷新")'),
          "浅色总览 刷新"
        );
        await adminAccountTrigger.click();
        await assertButtonHoverChangesBg(
          adminPage,
          adminPage.locator('[data-testid="sidebar-theme-option-dark"]'),
          "浅色账户菜单 深色选项"
        );
        await adminPage.keyboard.press("Escape");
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
        const usersTitleText = (await adminPage.getByText(/成员列表 · 共 \d+ 条/).textContent()) ?? "";
        const usersCountMatch = usersTitleText.match(/共 (\d+) 条/);
        const usersTotalCount = usersCountMatch ? Number(usersCountMatch[1]) : 0;
        if (usersTotalCount <= 20) {
          if ((await adminPage.locator('[data-testid="users-pagination"]').count()) !== 0) {
            throw new Error(`16 Users 单页数据 (${usersTotalCount}) 不应渲染分页器 (#569)`);
          }
        } else {
          await adminPage.locator('[data-testid="users-pagination"]').waitFor({ state: "visible", timeout: 10_000 });
        }
        await assertAdminViewTelemetry("Users");
        const firstMoreBtn = adminPage.locator('[data-testid^="admin-user-more-"]').first();
        await firstMoreBtn.click();
        const usersDisableConfirm = await assertInlineConfirmFlow(
          "Users Disable",
          adminPage.locator('[data-testid^="admin-user-disable-"]'),
          '[data-testid^="user-disable-confirm-"]',
          /确认禁用/
        );
        const disableConfirmTestId =
          (await usersDisableConfirm.confirmBox.getAttribute("data-testid")) ?? "";
        const disableTargetUserId = disableConfirmTestId.replace(/^user-disable-confirm-/, "");
        const disableConfirmText = (await usersDisableConfirm.confirmBox.textContent()) ?? "";
        const adminUsersCheckRes = await fetch(`${controlPlaneUrl}/api/admin/users?limit=50&offset=0`, {
          headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
        });
        const adminUsersCheckJson = adminUsersCheckRes.ok ? await adminUsersCheckRes.json() : { items: [] };
        const disableTargetUser = (adminUsersCheckJson.items || []).find(
          (u) => u.userId === disableTargetUserId
        );
        if (!disableConfirmText.includes("确认禁用成员「")) {
          throw new Error(`16 Users 禁用成员确认未点明成员 (#380): ${disableConfirmText}`);
        }
        if (disableTargetUser) {
          const expectedActiveBots = Number(disableTargetUser.activeBotCount ?? 0);
          if (expectedActiveBots > 0) {
            const expectedFragment = `其名下 ${expectedActiveBots} 只 Bot 将一并停用`;
            if (!disableConfirmText.includes(expectedFragment)) {
              throw new Error(
                `16 Users 禁用成员确认未写明活跃 Bot 数量 (#380): expected=${expectedFragment}, actual=${disableConfirmText}`
              );
            }
          } else if (disableConfirmText.includes("Bot")) {
            throw new Error(`16 Users 名下无活跃 Bot 时不应提及 Bot (#380): ${disableConfirmText}`);
          }
        }
        await snap(adminPage, "16b-admin-users-disable-confirm.png");
        await usersDisableConfirm.cancel();
        await adminPage
          .locator('[data-testid^="admin-user-row-"]', { hasText: e2eCredentials.email })
          .locator('button:has-text("在线会话")')
          .click();
        const sessionsModal = adminPage.locator('[data-testid="admin-user-sessions-modal"]');
        await sessionsModal.waitFor({ state: "visible", timeout: 10_000 });
        await sessionsModal.locator('[data-testid^="admin-user-session-row-"]').first().waitFor({ state: "visible", timeout: 10_000 });
        if ((await sessionsModal.locator('button[aria-label^="强踢吊销会话 "]').count()) > 0) {
          const sessionConfirm = await assertInlineConfirmFlow(
            "Users Session Revoke",
            sessionsModal.locator('button[aria-label^="强踢吊销会话 "]'),
            '[data-testid^="session-revoke-confirm-"]',
            /确认吊销/
          );
          await sessionConfirm.cancel();
        }
        await adminPage.keyboard.press("Escape");
        await sessionsModal.waitFor({ state: "hidden", timeout: 5_000 });

        const botCountLoc = adminPage
          .locator('[data-testid^="admin-user-row-"]', { hasText: e2eCredentials.email })
          .locator('[data-testid^="user-bot-count-"]');
        await botCountLoc.waitFor({ state: "visible", timeout: 10_000 });
        const botCountTag = await botCountLoc.evaluate((el) => el.tagName);
        if (botCountTag === "BUTTON") {
          await botCountLoc.click();
        } else {
          await nav.getByRole("button", { name: "Bot", exact: true }).click();
        }
        await adminPage.locator('[data-testid="admin-bots-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await assertSingleActiveNav("Bot");
        if (new URL(adminPage.url()).searchParams.get("tab") !== "bots") {
          throw new Error(`16 切换到 Bot 菜单后地址未写入 tab=bots (#589): ${adminPage.url()}`);
        }
        await adminPage.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
        await adminPage.locator('[data-testid="admin-bots-view"]').waitFor({ state: "visible", timeout: 15_000 });
        if (new URL(adminPage.url()).searchParams.get("tab") !== "bots") {
          throw new Error(`16 在 Bot 菜单刷新后未保持 tab=bots (#589): ${adminPage.url()}`);
        }
        await assertAdminViewTelemetry("Bots");
        await nav.getByRole("button", { name: "Bot", exact: true }).click();
        await adminPage.locator('[data-testid="admin-bots-view"]').waitFor({ state: "visible", timeout: 10_000 });
        if ((await adminPage.locator('[data-testid^="admin-bot-row-"]').count()) > 0) {
          await adminPage
            .locator('[data-testid^="admin-bot-row-"]')
            .first()
            .getByRole("button", { name: "详情" })
            .click();
          await adminPage.locator('[data-testid="admin-bot-profile-panel"]').waitFor({ state: "visible", timeout: 10_000 });
          const profileText = (await adminPage.locator('[data-testid="admin-bot-profile-panel"]').textContent()) || "";
          if (profileText.includes("未填写")) {
            throw new Error(`16 Bot 资料不应展示「未填写」(#376): ${profileText}`);
          }
          await adminPage.getByRole("button", { name: "返回 Bot 列表" }).click();
          await adminPage.locator('[data-testid^="admin-bot-row-"]').first().waitFor({ state: "visible", timeout: 10_000 });
          const botDeleteConfirm = await assertInlineConfirmFlow(
            "Bots Delete",
            adminPage.locator('button[aria-label^="删除 Bot "]'),
            '[data-testid^="bot-delete-confirm-"]',
            /删除 Bot/
          );
          await botDeleteConfirm.cancel();
        } else {
          const emptyBotsEl = adminPage.locator('[data-testid="bots-empty-state"]');
          await emptyBotsEl.waitFor({ state: "visible", timeout: 10_000 });
          const emptyBotsText = (await emptyBotsEl.textContent())?.trim() || "";
          if (emptyBotsText !== "暂无 Bot") {
            throw new Error(`16 Bot 初始空名单应显示「暂无 Bot」(#729): ${emptyBotsText}`);
          }
        }
        // #729: 筛选无结果使用筛选空态「没有匹配的结果」并支持一键「重置筛选」
        const botSearchInput16 = adminPage.getByLabel("按名称搜索 Bot");
        await botSearchInput16.fill("__no_such_bot_376__");
        await botSearchInput16.press("Enter");
        const filteredEmptyBotsEl = adminPage.locator('[data-testid="bots-empty-state"]');
        await filteredEmptyBotsEl.waitFor({ state: "visible", timeout: 10_000 });
        const filteredEmptyText = (await filteredEmptyBotsEl.textContent())?.trim() || "";
        if (!filteredEmptyText.includes("没有匹配的结果")) {
          throw new Error(`16 Bot 筛选无结果应包含「没有匹配的结果」(#729): ${filteredEmptyText}`);
        }
        await adminPage.locator('[data-testid="bots-empty-state-reset"]').waitFor({ state: "visible", timeout: 5_000 });
        await adminPage.locator('[data-testid="bots-empty-state-reset"]').click();

        await nav.getByText("会话空间").click();
        await adminPage.locator('[data-testid="admin-workspaces-view"]').waitFor({ state: "visible", timeout: 10_000 });
        if (new URL(adminPage.url()).searchParams.get("tab") !== "workspaces") {
          throw new Error(`16 切换到会话空间后地址未更新为 tab=workspaces (#589): ${adminPage.url()}`);
        }
        await adminPage.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await adminPage.locator('[data-testid="admin-bots-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.goForward({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await adminPage.locator('[data-testid="admin-workspaces-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.locator('[data-testid^="admin-workspace-row-"]').first().waitFor({ state: "visible", timeout: 10_000 });
        await assertAdminViewTelemetry("Workspaces");
        await adminPage.locator('[data-testid^="admin-workspace-more-"]').first().click();
        const wsDeleteMenuItem = adminPage.locator('[role="menuitem"][aria-label^="删除会话空间 "]').first();
        await wsDeleteMenuItem.waitFor({ state: "visible", timeout: 5_000 });
        await wsDeleteMenuItem.click();
        const wsConfirmBox = adminPage.locator('[data-testid^="workspace-delete-confirm-"]').first();
        await wsConfirmBox.waitFor({ state: "visible", timeout: 5_000 });
        await wsConfirmBox.getByRole("button", { name: "取消" }).click();
        await wsConfirmBox.waitFor({ state: "hidden", timeout: 5_000 });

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
        // #554 规则存在时默认收起表单；按需点击「新增配额」按钮展开表单进行校验
        const quotaToggleBtn = adminPage.locator('[data-testid="admin-quotas-add-btn"]');
        const wasQuotaFormOpen = (await quotaToggleBtn.getAttribute("aria-expanded")) === "true";
        if (!wasQuotaFormOpen) {
          await quotaToggleBtn.click();
          await adminPage.locator('[data-testid="quota-create-form"]').waitFor({ state: "visible", timeout: 5_000 });
        }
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
          quotaFormCheck.selectedTargetLabel !== e2eCredentials.orgName ||
          quotaFormCheck.selectedTargetLabel.includes("org_")
        ) {
          throw new Error(`配额表单标签、USD 单位或组织目标净化校验异常 (#92/#246/#544): ${JSON.stringify(quotaFormCheck)}`);
        }
        if (!wasQuotaFormOpen) {
          await adminPage.keyboard.press("Escape");
          await adminPage.locator('[data-testid="quota-create-form"]').waitFor({ state: "hidden", timeout: 5_000 });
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
          if ((await quotaToggleBtn.getAttribute("aria-expanded")) !== "true") {
            await quotaToggleBtn.click();
          }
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

        if ((await nav.getByText("MCP 目录").count()) !== 0) {
          throw new Error("Admin 中控不应再展示「MCP 目录」导航项 (#375)");
        }
        await nav.getByText("安全策略").click();
        await adminPage.locator('[data-testid="admin-policy-view"]').waitFor({ state: "visible", timeout: 10_000 });
        if ((await adminPage.locator('[data-testid="admin-mcp-policy-card"]').count()) !== 0) {
          throw new Error("Admin 安全策略页不应再展示「云沙箱 MCP 安全策略」卡片 (#375)");
        }
        const saveBarLocator = adminPage.locator('[data-testid="policy-save-bar"]');
        await saveBarLocator.waitFor({ state: "visible", timeout: 5_000 });
        await adminPage.locator('[data-testid="policy-refresh-btn"]').waitFor({ state: "visible", timeout: 5_000 });
        const savePolicyBtn = adminPage.getByRole("button", { name: "保存组织策略" });
        if ((await savePolicyBtn.count()) !== 0) {
          throw new Error("安全策略页未改动干净态不应常驻禁用保存按钮 (#727)");
        }
        const cleanSaveBarBox = await saveBarLocator.boundingBox();
        if (!cleanSaveBarBox || cleanSaveBarBox.y < 0 || cleanSaveBarBox.y + cleanSaveBarBox.height > 900) {
          throw new Error(`安全策略页顶栏未在 1440x900 首屏可见 (#135/#727): ${JSON.stringify(cleanSaveBarBox)}`);
        }
        await assertAdminViewTelemetry("Policy");
        const policyMcpShot = await snap(adminPage, "16e2-admin-policy-mcp-light.png");

        // #135 & #727 验证脏态保存栏高度无 CLS 跳变、滚动到底部粘性可达、默认权限模式联动与放弃修改回滚
        const defaultModeSelect = adminPage.locator('[data-select-trigger="true"][aria-label="默认权限模式"]');
        const initialDefaultMode = await defaultModeSelect.getAttribute("data-value");
        const modeLabelMap = { auto: "自动", ask: "询问", plan: "规划", code: "编码" };
        const initialDefaultModeLabel = modeLabelMap[initialDefaultMode] ?? initialDefaultMode;
        const activeModeBtn = adminPage
          .locator('[data-testid="admin-policy-view"]')
          .getByRole("checkbox", { name: initialDefaultModeLabel, exact: true });
        await activeModeBtn.click();
        await savePolicyBtn.waitFor({ state: "visible", timeout: 5_000 });
        await saveBarLocator.getByText("存在未保存变更", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        const dirtySaveBarBox = await saveBarLocator.boundingBox();
        if (!dirtySaveBarBox || Math.abs(dirtySaveBarBox.height - cleanSaveBarBox.height) > 2) {
          throw new Error(
            `安全策略页进入脏态时保存栏高度跳变导致 CLS (#727): clean=${JSON.stringify(cleanSaveBarBox)}, dirty=${JSON.stringify(dirtySaveBarBox)}`
          );
        }
        await adminPage.locator("main").evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        const stickySaveBox = await savePolicyBtn.boundingBox();
        if (!stickySaveBox || stickySaveBox.y < 0 || stickySaveBox.y + stickySaveBox.height > 900) {
          throw new Error(`安全策略页滚动后粘性保存栏未保持在视口内 (#135): ${JSON.stringify(stickySaveBox)}`);
        }
        const linkedOptions = (await readCustomOptions(adminPage, defaultModeSelect)).map((o) => o.label);
        if (
          linkedOptions.includes(initialDefaultModeLabel) ||
          (await defaultModeSelect.getAttribute("data-value")) === initialDefaultMode
        ) {
          throw new Error(`取消允许当前默认模式后下拉框未联动切换 (#135): options=${JSON.stringify(linkedOptions)}`);
        }
        await adminPage.locator('[data-testid="policy-discard-btn"]').click();
        await savePolicyBtn.waitFor({ state: "hidden", timeout: 5_000 });
        if ((await defaultModeSelect.getAttribute("data-value")) !== initialDefaultMode) {
          throw new Error("点击「放弃修改」后未恢复默认权限模式 (#135)");
        }
        await adminPage.locator("main").evaluate((el) => {
          el.scrollTop = 0;
        });

        // #103 & #135 & #246 & #553 验证安全策略三组分组（后两组默认折叠）、禁用工具黑名单与会话空间限额策略
        await adminPage.locator('[data-testid="admin-policy-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.locator('[data-testid="policy-denied-tools-input"]').waitFor({ state: "visible", timeout: 10_000 });
        const resourcesToggle = adminPage.locator('[data-testid="policy-section-resources-toggle"]');
        const advancedToggle = adminPage.locator('[data-testid="policy-section-advanced-toggle"]');
        if (
          (await resourcesToggle.getAttribute("aria-expanded")) !== "false" ||
          (await advancedToggle.getAttribute("aria-expanded")) !== "false"
        ) {
          throw new Error("Admin 安全策略页「资源与保留」「高级」分组应默认折叠 (#553)");
        }
        await resourcesToggle.click();
        const policyText246 = (await adminPage.locator('[data-testid="admin-policy-view"]').textContent()) ?? "";
        if (
          !policyText246.includes("最大同时运行会话空间数") ||
          !policyText246.includes("最大保留会话空间数") ||
          !policyText246.includes("会话空间保留天数") ||
          policyText246.includes("最大工作区总数")
        ) {
          throw new Error(`Admin 安全策略页应展示会话空间配额并移除最大工作区总数 (#246): ${policyText246.slice(0, 300)}`);
        }
        await resourcesToggle.click();
        await adminPage.locator('[data-testid="policy-denied-tools-input"]').fill("execute, mcp__danger_*");
        await adminPage.locator('[data-testid="policy-denied-tools-add-btn"]').click();
        await saveBarLocator.getByText("存在未保存变更", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        const policyList = adminPage.locator('[data-testid="policy-denied-tools-list"]');
        await policyList.getByText("execute", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        await policyList.getByText("mcp__danger_*", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        await adminPage.getByRole("button", { name: "保存组织策略" }).click();
        const policySavedToast = adminPage
          .locator('[data-testid="admin-toast-item"][data-toast-tone="success"]')
          .getByText("已保存组织安全策略并同步生效", { exact: true });
        await policySavedToast.waitFor({ state: "visible", timeout: 8_000 });
        await savePolicyBtn.waitFor({ state: "hidden", timeout: 5_000 });
        await assertAdminViewTelemetry("Policy");
        await snap(adminPage, "16h-admin-policy-denied-tools.png");
        await adminPage.getByRole("button", { name: "+ browser_*" }).click();
        await saveBarLocator.getByText("存在未保存变更", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        await adminPage.locator('[data-testid="policy-discard-btn"]').click();
        await savePolicyBtn.waitFor({ state: "hidden", timeout: 5_000 });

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
        if ((await morningAdminRow.getByText("Webhook 未启用", { exact: true }).count()) !== 0) {
          throw new Error("未启用 Webhook 的 Routine 不应再显示 Webhook 未启用 噪音徽章 (#567)");
        }
        if ((await morningAdminRow.locator('button:has-text("轮换 Webhook 密钥")').count()) !== 0) {
          throw new Error("未启用 Webhook 的 Routine 不应暴露 轮换 Webhook Secret 按钮");
        }
        if (((await morningAdminRow.textContent()) ?? "").includes("未启用 Webhook（不可轮换密钥）")) {
          throw new Error("未启用 Webhook 的 Routine 不应再重复渲染灰色说明胶囊 (#551)");
        }
        if (!(((await morningAdminRow.textContent()) ?? "").includes("0 9 * * *（北京时间）"))) {
          throw new Error("中控运行巡检页 Routine 应展示 0 9 * * *（北京时间） 调度信息");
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

            const rangeContainer = root.querySelector('[data-testid="web-tools-range-segmented"]');
            const rangeBtns = rangeContainer
              ? Array.from(rangeContainer.querySelectorAll("button")).filter(
                  (btn) => ["今日", "近 7 天", "近 30 天"].includes(btn.textContent?.trim() ?? "") && isVisible(btn)
                )
              : [];
            const rangeContainerTransparent = rangeContainer
              ? isTransparent(getComputedStyle(rangeContainer).backgroundColor)
              : true;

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
                mainControls.length >= 2 &&
                transparentMain.length === 0 &&
                sameAsCardMain.length === 0 &&
                rangeBtns.length === 3 &&
                !rangeContainerTransparent,
              mainControlsCount: mainControls.length,
              transparentMain,
              sameAsCardMain,
              rangeBtnsCount: rangeBtns.length,
              rangeContainerTransparent,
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
        // #161 校验总开关关闭时子开关禁用降阶、正常态保持安静且无英文残留
        const webToolsPreFormCheck = await adminPage.evaluate(() => {
          const root = document.querySelector('[data-testid="web-tools-view"]');
          if (!root) return { ok: false, reason: "missing web-tools-view" };
          const searchToggle = root.querySelector('[data-testid="web-tools-search-toggle"]');
          const fetchToggle = root.querySelector('[data-testid="web-tools-fetch-toggle"]');
          const switchCount = root.querySelectorAll('button[role="switch"]').length;
          const advToggle = root.querySelector('[data-testid="web-tools-advanced-toggle"]');
          const statusBar = root.querySelector('[data-testid="web-tools-policy-status-bar"]');
          const unsavedNotice = root.querySelector('[data-testid="web-tools-config-unsaved-notice"]');
          const emptyBox = root.querySelector('[data-testid="web-tool-providers-empty"]');
          return {
            ok: true,
            switchCount,
            advExpanded: advToggle?.getAttribute("aria-expanded") ?? null,
            searchCursor: searchToggle ? getComputedStyle(searchToggle).cursor : "",
            searchOpacity: searchToggle ? Number(getComputedStyle(searchToggle).opacity) : 1,
            searchText: searchToggle?.textContent ?? "",
            fetchCursor: fetchToggle ? getComputedStyle(fetchToggle).cursor : "",
            fetchOpacity: fetchToggle ? Number(getComputedStyle(fetchToggle).opacity) : 1,
            fetchText: fetchToggle?.textContent ?? "",
            statusText: statusBar?.textContent ?? "",
            unsavedNoticeExists: Boolean(unsavedNotice),
            emptyBoxExists: Boolean(emptyBox),
            viewText: root.textContent ?? ""
          };
        });
        if (
          !webToolsPreFormCheck.ok ||
          webToolsPreFormCheck.switchCount < 3 ||
          webToolsPreFormCheck.advExpanded !== "false" ||
          webToolsPreFormCheck.searchCursor !== "not-allowed" ||
          webToolsPreFormCheck.fetchCursor !== "not-allowed" ||
          webToolsPreFormCheck.searchOpacity >= 0.8 ||
          webToolsPreFormCheck.fetchOpacity >= 0.8 ||
          !webToolsPreFormCheck.searchText.includes("需先启用组织联网工具") ||
          !webToolsPreFormCheck.fetchText.includes("需先启用组织联网工具") ||
          webToolsPreFormCheck.unsavedNoticeExists ||
          webToolsPreFormCheck.statusText.includes("已同步") ||
          webToolsPreFormCheck.emptyBoxExists ||
          webToolsPreFormCheck.viewText.includes("Search & Fetch")
        ) {
          throw new Error(`联网工具页总开关关闭态、Switch 原语或高级参数折叠校验失败 (#161/#552/#557): ${JSON.stringify(webToolsPreFormCheck)}`);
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
        await setAdminTheme(adminPage, "dark");
        await adminPage.waitForTimeout(200);

        // 验证深色主题写入 localStorage 且刷新页面后仍保持深色模式 (#92)
        const storedTheme = await adminPage.evaluate(() => window.localStorage.getItem("tracking-harness:admin-theme"));
        if (storedTheme !== "dark") {
          throw new Error(`切换深色主题后未持久化至 localStorage: ${storedTheme}`);
        }
        await adminPage.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
        await adminPage.locator('[data-testid="admin-audit-logs-view"]').waitFor({ state: "visible", timeout: 15_000 });
        if (new URL(adminPage.url()).searchParams.get("tab") !== "audit") {
          throw new Error(`16 审计日志页刷新后未保持 tab=audit (#589): ${adminPage.url()}`);
        }
        const darkAfterReload = await adminPage.evaluate(() => document.documentElement.classList.contains("dark"));
        if (!darkAfterReload) {
          throw new Error("刷新中控台页面后未能保持深色主题偏好 (#92)");
        }

        await nav.getByText("审计日志").click();
        await adminPage.locator('[data-testid="admin-audit-logs-view"]').waitFor({ state: "visible", timeout: 10_000 });
        await adminPage.locator('[data-testid="audit-logs-table-container"]').waitFor({ state: "visible", timeout: 10_000 });
        const auditTitleText = (await adminPage.getByText(/审计事件流 · 共 \d+ 条/).textContent()) ?? "";
        const auditCountMatch = auditTitleText.match(/共 (\d+) 条/);
        const auditTotalCount = auditCountMatch ? Number(auditCountMatch[1]) : 0;
        if (auditTotalCount > 20) {
          await adminPage.locator('[data-testid="audit-logs-pagination"]').waitFor({ state: "visible", timeout: 10_000 });
        } else if ((await adminPage.locator('[data-testid="audit-logs-pagination"]').count()) !== 0) {
          throw new Error(`16 Audit 单页数据 (${auditTotalCount}) 不应渲染分页器 (#569)`);
        }
        await adminPage.waitForTimeout(200);

        // #116 校验深色模式下非激活菜单项、主题按钮及顶部查询按钮 :hover 背景变化
        await assertSingleActiveNav("审计日志");
        await assertButtonHoverChangesBg(adminPage, nav.getByRole("button", { name: "运行数据巡检" }), "深色侧栏菜单 运行数据巡检");
        await assertButtonHoverChangesBg(
          adminPage,
          adminPage.locator('[data-testid="admin-audit-logs-view"] button:has-text("查询")'),
          "深色审计 查询按钮"
        );
        await adminPage.locator('aside[aria-label="中控导航栏"] [data-testid="sidebar-account-trigger"]').click();
        await assertButtonHoverChangesBg(
          adminPage,
          adminPage.locator('[data-testid="sidebar-theme-option-light"]'),
          "深色账户菜单 浅色选项"
        );
        await adminPage.keyboard.press("Escape");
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
        await adminPage.getByText(/审计事件流 · 共 \d+ 条/).waitFor({ state: "visible", timeout: 10_000 });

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
          const toggleText = toggle?.textContent?.trim() ?? "";
          return {
            hasSlimScroll: Boolean(container?.classList.contains("slim-scroll")),
            containerOverflowPx: container ? Math.max(0, container.scrollWidth - container.clientWidth) : -1,
            toggleHasRawJsonText: toggleText.startsWith("{"),
            toggleClipsOutsideCard: Boolean(toggleRect && cardRect && toggleRect.right > cardRect.right + 1),
            actorLineHeightPx: actorRect ? Math.round(actorRect.height) : 0
          };
        });
        if (
          !compactAuditCheck.hasSlimScroll ||
          compactAuditCheck.containerOverflowPx > 1 ||
          compactAuditCheck.toggleHasRawJsonText ||
          compactAuditCheck.toggleClipsOutsideCard ||
          compactAuditCheck.actorLineHeightPx > 28
        ) {
          throw new Error(`1024px 紧凑屏审计表存在裁切、折行或 raw JSON 按钮文本异常 (#92/#568): ${JSON.stringify(compactAuditCheck)}`);
        }
        const compactShot = await snap(adminPage, "16f-admin-compact-1024.png");

        // 点击首行摘要详情按钮，验证展开结构化键值表与可折叠原始 JSON 且无横向溢出 (#568)
        const firstDetailToggle = adminPage.locator('[data-testid^="audit-detail-toggle-"]').first();
        if (await firstDetailToggle.isVisible().catch(() => false)) {
          await firstDetailToggle.click();
          const expandedDetail = adminPage.locator('[data-testid^="audit-detail-row-"]').first();
          await expandedDetail.waitFor({ state: "visible", timeout: 5_000 });
          await expandedDetail.locator('[data-testid^="audit-detail-kv-"]').waitFor({ state: "visible", timeout: 5_000 });
          await expandedDetail.locator('[data-testid^="audit-detail-raw-toggle-"]').click();
          const expandedText = (await expandedDetail.textContent()) || "";
          if (!expandedText.includes("{")) {
            throw new Error(`展开原始 JSON 后未显示格式化 JSON: ${expandedText}`);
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
        if ((await adminPage.locator('[data-testid="web-tool-providers-empty"]').count()) !== 0) {
          throw new Error("1024px 紧凑屏联网工具空态应保持静默（不渲染 web-tool-providers-empty）");
        }
        const compactWebToolsText = (await adminPage.locator('[data-testid="web-tools-view"]').textContent()) ?? "";
        if (compactWebToolsText.includes("Search & Fetch")) {
          throw new Error(`1024px 紧凑屏联网工具页残留英文 Search & Fetch (#161): ${compactWebToolsText}`);
        }
        const webToolsCompactShot = await snap(adminPage, "16l-admin-web-tools-compact-1024.png");

        return {
          isPortalView: true,
          telemetry: overviewTelemetry,
          loginShot,
          screenshot: overviewShot,
          providersQuotasShot,
          destructiveConfirmShot,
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
        await setAdminTheme(adminPage, "light", { onlyIfVisible: true }).catch(() => {});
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

      const assertRbacAccountTriggerCompact = async (expectedDisplayNameOrEmail) => {
        const check = await rbacPage.evaluate(() => {
          const sidebar = document.querySelector('aside[aria-label="中控导航栏"]');
          const userCard = sidebar?.querySelector('[data-testid="sidebar-user-card"]');
          const trigger = sidebar?.querySelector('[data-testid="sidebar-account-trigger"]');
          const triggerRect = trigger?.getBoundingClientRect();
          const sidebarRect = sidebar?.getBoundingClientRect();
          return {
            hasOldCard: Boolean(userCard),
            hasTrigger: Boolean(trigger),
            text: (trigger?.textContent || "").trim(),
            rightOverflow: triggerRect && sidebarRect ? Math.round(triggerRect.right - sidebarRect.right) : 0
          };
        });
        if (check.hasOldCard || !check.hasTrigger || check.rightOverflow > 1 || (expectedDisplayNameOrEmail && !check.text.includes(expectedDisplayNameOrEmail))) {
          throw new Error(`16b 中控左下账户入口异常 (#345): ${JSON.stringify(check)}`);
        }
      };

      await assertRbacActiveNav(memberNav, "我的用量");
      await assertRbacAccountTriggerCompact("");
      if ((await memberNav.getByRole("button", { name: "Bot", exact: true }).count()) !== 0) {
        throw new Error("member 角色不应看到“Bot”导航项 (#373)");
      }

      await memberNav.getByText("个人资料与安全").click();
      await rbacPage.locator('[data-testid="portal-my-profile-view"]').waitFor({ state: "visible", timeout: 10_000 });
      await assertRbacActiveNav(memberNav, "个人资料与安全");
      await rbacPage.locator('input[aria-label="个人显示名称"]').fill("E2E Member Updated");
      await rbacPage.locator('button:has-text("保存资料")').click();
      await rbacPage
        .locator('[data-testid="admin-toast-item"][data-toast-tone="success"]')
        .getByText("个人资料已更新", { exact: true })
        .waitFor({ state: "visible", timeout: 10_000 });

      await memberNav.getByText("我的模型与策略").click();
      await rbacPage.locator('[data-testid="portal-my-resources-view"]').waitFor({ state: "visible", timeout: 10_000 });
      await assertRbacActiveNav(memberNav, "我的模型与策略");
      await assertRbacAccountTriggerCompact("");

      const forbiddenTelemetry = await collectDomTelemetry(rbacPage);
      if (forbiddenTelemetry.horizontalOverflowPx > 0 || forbiddenTelemetry.unlabeledVisibleButtonsCount > 0) {
        throw new Error(`Member Portal 遥测异常: ${JSON.stringify(forbiddenTelemetry)}`);
      }
      const forbiddenShot = await snap(rbacPage, "16g-portal-member-view.png");

      await rbacPage.locator('aside[aria-label="中控导航栏"] [data-testid="sidebar-account-trigger"]').click();
      await rbacPage.getByRole("button", { name: "退出登录" }).click();
      await rbacPage.locator('[data-testid="admin-login-view"]').waitFor({ state: "visible", timeout: 10_000 });

      // 2) 前端 auditor 只读裁剪校验
      await rbacPage.locator('input[aria-label="邮箱"]').fill(auditorCreds.email);
      await rbacPage.locator('input[aria-label="密码"]').fill(auditorCreds.password);
      await rbacPage.locator('button[type="submit"]').click();

      await rbacPage.locator('[data-testid="admin-overview-view"]').waitFor({ state: "visible", timeout: 15_000 });
      await assertRbacAccountTriggerCompact("");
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
        (await rbacPage.locator('[data-testid^="admin-user-more-"], [data-testid^="admin-user-disable-"], [data-testid^="user-disable-confirm-"]').count()) !== 0
      ) {
        throw new Error("auditor 角色在用户管理页不应看到成员禁用或二次确认控件 (#123)");
      }
      await rbacPage
        .locator('[data-testid^="admin-user-row-"]', { hasText: auditorCreds.email })
        .locator('button:has-text("在线会话")')
        .click();
      const auditorSessionsModal = rbacPage.locator('[data-testid="admin-user-sessions-modal"]');
      await auditorSessionsModal.waitFor({ state: "visible", timeout: 10_000 });
      await auditorSessionsModal.locator('[data-testid^="admin-user-session-row-"]').first().waitFor({ state: "visible", timeout: 10_000 });
      if (
        (await auditorSessionsModal.locator('button[aria-label^="强踢吊销会话 "], [data-testid^="session-revoke-confirm-"]').count()) !== 0
      ) {
        throw new Error("auditor 角色在用户会话面板不应看到强踢吊销或确认控件 (#123)");
      }
      await rbacPage.keyboard.press("Escape");
      await auditorSessionsModal.waitFor({ state: "hidden", timeout: 5_000 });
      await nav.getByRole("button", { name: "Bot", exact: true }).click();
      await rbacPage.locator('[data-testid="admin-bots-view"]').waitFor({ state: "visible", timeout: 10_000 });
      if (
        (await rbacPage.locator('button[aria-label^="停用 Bot "], button[aria-label^="启用 Bot "], button[aria-label^="删除 Bot "]').count()) !== 0
      ) {
        throw new Error("auditor 角色在 Bot 名单页不应看到停用/启用/删除写按钮 (#373)");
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
      if ((await nav.getByText("MCP 目录").count()) !== 0) {
        throw new Error("auditor 角色也不应看到已移除的「MCP 目录」导航项 (#375)");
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
        const items = [
          { testId: "web-tools-enabled-toggle", text: "启用组织联网工具" },
          { testId: "web-tools-search-toggle", text: "开放网页搜索" },
          { testId: "web-tools-fetch-toggle", text: "开放网页抓取" }
        ];
        return items.map(({ testId, text }) => {
          const el = document.querySelector(`[data-testid="web-tools-view"] [data-testid="${testId}"]`);
          const sw = el?.querySelector('button[role="switch"]');
          return {
            text,
            found: Boolean(el && sw),
            cursor: el ? getComputedStyle(el).cursor : "",
            disabled: sw instanceof HTMLButtonElement ? sw.disabled : false
          };
        });
      });
      if (
        auditorWebToolsSwitchCheck.some((item) => !item.found || item.cursor !== "default" || !item.disabled)
      ) {
        throw new Error(`auditor 角色在联网工具页开关只读态与光标异常 (#154): ${JSON.stringify(auditorWebToolsSwitchCheck)}`);
      }
      if ((await rbacPage.locator('[data-testid="web-tool-providers-empty"]').count()) !== 0) {
        throw new Error("auditor 角色在联网工具页无供应商时应保持静默（不渲染 web-tool-providers-empty）");
      }
      const auditorWebToolsText = (await rbacPage.locator('[data-testid="web-tools-view"]').textContent()) ?? "";
      if (
        auditorWebToolsText.includes("已同步") ||
        auditorWebToolsText.includes("新增联网供应商") ||
        auditorWebToolsText.includes("Search & Fetch")
      ) {
        throw new Error(`auditor 角色在联网工具页文案违反 RBAC 裁剪或中文化规范 (#161): ${auditorWebToolsText}`);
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

}
