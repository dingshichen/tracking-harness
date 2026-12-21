import { runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry } from "../helpers/dom-telemetry.mjs";
import { setWorkbenchTheme, sendPrompt } from "../helpers/workbench-ui.mjs";

/**
 * UX 回归批次与侧栏统一悬停态校验场景（35 ~ 36）。
 * @author ding.shichen
 */
export async function runUxBatchFirstScenarios(ctx) {
  const { webUrl, controlPlaneUrl, browser, scenarios, attachListeners, snap, page, e2eCredentials, e2eAuth } = ctx;
    await runScenario(scenarios, "35-ux-batch-351-352-353", async () => {
      const rpcCloud35 = async (method, params = {}, id = `35-${method}`) => {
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
          throw new Error(`35 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };

      let webCtx35 = null;
      const createdBotIds35 = [];
      const createdSessionIds35 = [];

      try {
        const { bot: uxBot } = await rpcCloud35("bot.create", {
          name: "测试助手351",
          instructions: "负责测试对话与菜单收口"
        });
        createdBotIds35.push(uxBot.id);
        createdSessionIds35.push(uxBot.dmSessionId);

        const grp35 = await rpcCloud35("session.create", {
          kind: "group",
          title: "测试群352",
          participantBotIds: [uxBot.id]
        });
        createdSessionIds35.push(grp35.id);

        const direct35 = await rpcCloud35("session.create", {
          title: "工作台对照351"
        });
        createdSessionIds35.push(direct35.id);

        webCtx35 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page35 = await webCtx35.newPage();
        attachListeners(page35, "web-35-ux-batch");
        await page35.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page35.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup35] = await Promise.all([
          webCtx35.waitForEvent("page", { timeout: 15_000 }),
          page35.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup35.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup35.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup35.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup35.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup35.locator('button[type="submit"]').click();
        await page35.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        // 1) #351: Bot 与群聊侧栏右键菜单不再出现「导出对话」「复制会话链接」，普通工作台会话保留
        const sidebar35 = page35.locator('aside[aria-label="左侧导航栏"]');
        const checkContextMenu = async (sessionId, expectedIm) => {
          const row = sidebar35.locator(`[data-session-id="${sessionId}"]`);
          await row.waitFor({ state: "visible", timeout: 8_000 });
          await row.click({ button: "right" });
          const menu = page35.locator('div[role="menu"][aria-label="上下文菜单"]');
          await menu.waitFor({ state: "visible", timeout: 5_000 });
          const exportCount = await menu.getByText("导出对话", { exact: true }).count();
          const copyLinkCount = await menu.getByText("复制会话链接", { exact: true }).count();
          if (expectedIm && (exportCount !== 0 || copyLinkCount !== 0)) {
            throw new Error(`35 IM 会话(${sessionId})菜单仍残留导出或复制链接 (#351): export=${exportCount}, copy=${copyLinkCount}`);
          }
          if (!expectedIm && (exportCount === 0 || copyLinkCount === 0)) {
            throw new Error(`35 普通工作台会话(${sessionId})菜单缺少导出或复制链接 (#351): export=${exportCount}, copy=${copyLinkCount}`);
          }
          await page35.keyboard.press("Escape");
          await menu.waitFor({ state: "hidden", timeout: 5_000 });
        };
        await checkContextMenu(uxBot.dmSessionId, true);
        await checkContextMenu(grp35.id, true);
        await checkContextMenu(direct35.id, false);

        // 2) #352: 群聊「请出」与「退出群聊」均需二次确认，取消不做变更，确认后不弹 Toast
        await sidebar35.locator(`[data-session-id="${grp35.id}"]`).click();
        await page35.locator('[data-testid="header-group-members-btn"]').click();
        const membersPane35 = page35.locator('[data-testid="im-right-panel-members"]');
        await membersPane35.waitFor({ state: "visible", timeout: 8_000 });

        await membersPane35.locator(`[data-testid="group-member-row-bot-${uxBot.id}"]`).hover();
        await membersPane35.locator(`[data-testid="group-member-actions-btn-bot-${uxBot.id}"]`).click();
        await membersPane35.locator(`[data-testid="group-remove-member-bot-${uxBot.id}"]`).click();
        const removeModal35 = page35.locator('[data-testid="group-member-confirm-dialog"]');
        await removeModal35.waitFor({ state: "visible", timeout: 5_000 });
        const confirmShot = await snap(page35, "35a-group-remove-confirm.png");
        await removeModal35.locator('[data-testid="group-member-confirm-cancel-btn"]').click();
        await removeModal35.waitFor({ state: "hidden", timeout: 5_000 });
        if ((await membersPane35.locator(`[data-testid="group-member-row-bot-${uxBot.id}"]`).count()) !== 1) {
          throw new Error("35 取消请出后成员意外被移除 (#352)");
        }
        await membersPane35.locator(`[data-testid="group-member-row-bot-${uxBot.id}"]`).hover();
        await membersPane35.locator(`[data-testid="group-member-actions-btn-bot-${uxBot.id}"]`).click();
        await membersPane35.locator(`[data-testid="group-remove-member-bot-${uxBot.id}"]`).click();
        await removeModal35.waitFor({ state: "visible", timeout: 5_000 });
        await removeModal35.locator('[data-testid="group-member-confirm-submit-btn"]').click();
        await membersPane35.locator(`[data-testid="group-member-row-bot-${uxBot.id}"]`).waitFor({ state: "detached", timeout: 8_000 });
        if ((await page35.locator('[data-testid="workbench-toast"]').count()) !== 0) {
          throw new Error("35 请出成员不应弹出 Toast (#352)");
        }

        await membersPane35.locator('[data-testid="group-members-more-btn"]').click();
        await membersPane35.locator('[data-testid="group-leave-btn"]').click();
        const leaveModal35 = page35.locator('[data-testid="group-member-confirm-dialog"]');
        await leaveModal35.waitFor({ state: "visible", timeout: 5_000 });
        await leaveModal35.locator('[data-testid="group-member-confirm-cancel-btn"]').click();
        await leaveModal35.waitFor({ state: "hidden", timeout: 5_000 });
        if ((await sidebar35.locator(`[data-session-id="${grp35.id}"]`).count()) !== 1) {
          throw new Error("35 取消退出群聊后群会话意外消失 (#352)");
        }
        await membersPane35.locator('[data-testid="group-members-more-btn"]').click();
        await membersPane35.locator('[data-testid="group-leave-btn"]').click();
        await leaveModal35.waitFor({ state: "visible", timeout: 5_000 });
        await leaveModal35.locator('[data-testid="group-member-confirm-submit-btn"]').click();
        await sidebar35.locator(`[data-session-id="${grp35.id}"]`).waitFor({ state: "detached", timeout: 10_000 });
        if ((await page35.locator('[data-testid="workbench-toast"]').count()) !== 0) {
          throw new Error("35 退出群聊不应弹出 Toast (#352)");
        }

        // 3) #353: 工作台会话里的一行淡过程样式、无边框/计数/内部工具名、展开不先铺 JSON
        await sidebar35.locator(`[data-session-id="${direct35.id}"]`).click();
        await sendPrompt(page35, "[write:/ux353-probe.md] Verify quiet tool process row");
        const bar35 = page35.locator('[data-testid="agent-activity-bar"][data-activity-state="complete"]').last();
        await bar35.waitFor({ state: "visible", timeout: 15_000 });
        const barAudit35 = await bar35.evaluate((el) => {
          const btn = el.querySelector('[data-testid="agent-activity-toggle"]');
          const label = el.querySelector('[data-testid="agent-activity-label"]');
          const cs = btn ? getComputedStyle(btn) : null;
          return {
            hasStepCount: Boolean(el.querySelector('[data-testid="agent-activity-step-count"]')),
            labelText: (label?.textContent || "").trim(),
            borderTopWidth: cs?.borderTopWidth || "",
            backgroundColor: cs?.backgroundColor || ""
          };
        });
        if (
          barAudit35.hasStepCount ||
          /调用了|write_file|\d+\s*步/.test(barAudit35.labelText) ||
          (barAudit35.borderTopWidth && barAudit35.borderTopWidth !== "0px")
        ) {
          throw new Error(`35 单行淡过程默认态未收口 (#353): ${JSON.stringify(barAudit35)}`);
        }
        const collapsedShot = await snap(page35, "35b-quiet-tool-process-collapsed.png");
        await bar35.locator('[data-testid="agent-activity-toggle"]').click();
        const drawer35 = bar35.locator('[data-testid="agent-activity-drawer"]');
        await drawer35.waitFor({ state: "visible", timeout: 5_000 });
        if ((await drawer35.locator("pre").count()) !== 0) {
          throw new Error("35 展开过程步骤列表时不应直接铺开原始 JSON (<pre>) (#353)");
        }
        const expandedShot = await snap(page35, "35c-quiet-tool-process-expanded.png");

        // 4) #489: 多轮工具思考已分段、展开思考内容按 Markdown 渲染（无 ** / **** 源码露白，保留技术词）
        if ((await drawer35.locator('[data-testid="agent-reasoning-content"]').count()) > 0) {
          const toolReasoningCount = await drawer35
            .locator('[data-testid="agent-reasoning-content"] p')
            .count();
          if (toolReasoningCount < 2) {
            throw new Error(`35 工具前后多轮思考未分段渲染 (#489): pCount=${toolReasoningCount}`);
          }
        }
        await bar35.locator('[data-testid="agent-activity-toggle"]').click();
        await rpcCloud35("session.updateMode", {
          sessionId: direct35.id,
          reasoningEffort: "medium"
        });
        await sendPrompt(page35, "[reasoning-markdown] Verify expanded reasoning markdown (#489)");
        await page35
          .locator('[data-message-role="assistant"]')
          .filter({ hasText: "已完成思考内容 Markdown 渲染核对。" })
          .waitFor({ state: "visible", timeout: 15_000 });
        const reasoningBar35 = page35
          .locator('[data-testid="agent-activity-bar"][data-activity-state="complete"]')
          .last();
        await reasoningBar35.waitFor({ state: "visible", timeout: 10_000 });
        const collapsedReasoningLabel = (
          (await reasoningBar35.locator('[data-testid="agent-activity-label"]').textContent()) || ""
        ).trim();
        if (collapsedReasoningLabel.includes("*")) {
          throw new Error(`35 折叠过程行摘要不应露出星号 (#489): ${collapsedReasoningLabel}`);
        }
        await reasoningBar35.locator('[data-testid="agent-activity-toggle"]').click();
        const reasoningDrawer35 = reasoningBar35.locator('[data-testid="agent-activity-drawer"]');
        await reasoningDrawer35.waitFor({ state: "visible", timeout: 5_000 });
        if ((await reasoningDrawer35.locator("pre").count()) !== 0) {
          throw new Error("35 展开思考抽屉内不应出现 <pre> 标签 (#353/#489)");
        }
        const reasoningAudit35 = await reasoningDrawer35
          .locator('[data-testid="agent-reasoning-content"]')
          .evaluate((el) => {
            const clone = el.cloneNode(true);
            clone.querySelectorAll("code").forEach((node) => node.remove());
            return {
              text: el.textContent || "",
              proseText: clone.textContent || "",
              strongTexts: Array.from(el.querySelectorAll("strong")).map((s) =>
                (s.textContent || "").trim()
              ),
              codeTexts: Array.from(el.querySelectorAll("code")).map((c) =>
                (c.textContent || "").trim()
              ),
              paragraphCount: el.querySelectorAll("p").length
            };
          });
        if (
          reasoningAudit35.text.includes("****") ||
          reasoningAudit35.proseText.includes("*") ||
          !reasoningAudit35.strongTexts.includes("检查协议层定义") ||
          !reasoningAudit35.strongTexts.includes("定位渲染入口") ||
          !reasoningAudit35.strongTexts.includes("核对抽屉样式") ||
          !reasoningAudit35.codeTexts.includes("reasoning.delta") ||
          !reasoningAudit35.codeTexts.includes("browser_*") ||
          !reasoningAudit35.codeTexts.includes("packages/**/*.ts") ||
          reasoningAudit35.paragraphCount < 5
        ) {
          throw new Error(
            `35 展开思考内容未按可读分段与加粗渲染 (#489): ${JSON.stringify(reasoningAudit35)}`
          );
        }
        const reasoningMarkdownShot = await snap(page35, "35d-reasoning-markdown-expanded.png");

        const telemetry35 = await collectDomTelemetry(page35);
        if (
          telemetry35.horizontalOverflowPx > 0 ||
          telemetry35.unlabeledVisibleButtonsCount > 0 ||
          !telemetry35.composerVisible ||
          !telemetry35.composerUnobstructed
        ) {
          throw new Error(`35 页面遥测异常: ${JSON.stringify(telemetry35)}`);
        }

        return {
          confirmShot,
          collapsedShot,
          expandedShot,
          reasoningMarkdownShot,
          telemetry: telemetry35
        };
      } finally {
        if (webCtx35) await webCtx35.close().catch(() => {});
        for (const sId of createdSessionIds35) {
          await rpcCloud35("session.delete", { sessionId: sId }, "35-clean-sess").catch(() => {});
        }
        for (const bId of createdBotIds35) {
          await rpcCloud35("bot.delete", { botId: bId }, "35-clean-bot").catch(() => {});
        }
      }
    });

    // 36. Issue #347：侧栏统一行容器（新建对话、Bot/群聊/普通对话、分段与分组标题）整行 hover/active 背景与右侧操作几何对齐
    await runScenario(scenarios, "36-sidebar-row-unified-hover", async () => {
      const rpcCloud36 = async (method, params = {}, id = `36-${method}`) => {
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
          throw new Error(`36 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };

      let webCtx36 = null;
      const createdBotIds36 = [];
      const createdSessionIds36 = [];
      const createdGroupIds36 = [];

      try {
        const { bot: hoverBot } = await rpcCloud36("bot.create", {
          name: "巡检助手347",
          instructions: "用于验收侧栏统一行容器"
        });
        createdBotIds36.push(hoverBot.id);

        const group36 = await rpcCloud36("session.create", {
          kind: "group",
          title: "侧栏行统一验收群",
          participantUserIds: [],
          participantBotIds: [hoverBot.id]
        });
        createdSessionIds36.push(group36.id);

        const sGroup36 = await rpcCloud36("sessionGroup.create", {
          name: "验收分组347"
        });
        createdGroupIds36.push(sGroup36.id);

        const direct36 = await rpcCloud36("session.create", {
          title: "普通对话347"
        });
        createdSessionIds36.push(direct36.id);

        webCtx36 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page36 = await webCtx36.newPage();
        attachListeners(page36, "web-36-sidebar-row-hover");
        await page36.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page36.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup36] = await Promise.all([
          webCtx36.waitForEvent("page", { timeout: 15_000 }),
          page36.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup36.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup36.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup36.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup36.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup36.locator('button[type="submit"]').click();

        const sidebar36 = page36.locator('aside[aria-label="左侧导航栏"]');
        await sidebar36.waitFor({ state: "visible", timeout: 20_000 });
        await setWorkbenchTheme(page36, "light");

        await sidebar36.locator(`[data-session-id="${hoverBot.dmSessionId}"]`).waitFor({ state: "visible", timeout: 10_000 });
        await sidebar36.locator(`[data-session-id="${group36.id}"]`).waitFor({ state: "visible", timeout: 10_000 });
        await sidebar36.locator(`[data-session-id="${direct36.id}"]`).waitFor({ state: "visible", timeout: 10_000 });
        await sidebar36.locator(`[data-testid="sidebar-session-group-${sGroup36.id}"]`).waitFor({ state: "visible", timeout: 10_000 });

        const inspectRowHoverPair = async ({
          label,
          rowLocator,
          mainLocator,
          actionLocator,
          expectRevealOnHover = false,
          allowIntermediateAction = false
        }) => {
          await page36.mouse.move(720, 120);
          await page36.waitForTimeout(80);

          await mainLocator.hover();
          await page36.waitForTimeout(180);
          const [rowHandle, mainHandle, actionHandle] = await Promise.all([
            rowLocator.elementHandle(),
            mainLocator.elementHandle(),
            actionLocator.elementHandle()
          ]);
          if (!rowHandle || !mainHandle || !actionHandle) {
            throw new Error(`36 ${label} 缺少预期 DOM 节点`);
          }

          const onMainHover = await page36.evaluate(
            ([rowEl, mainEl, actionEl]) => {
              const rStyle = getComputedStyle(rowEl);
              const mStyle = getComputedStyle(mainEl);
              const aStyle = getComputedStyle(actionEl);
              const rRect = rowEl.getBoundingClientRect();
              const mRect = mainEl.getBoundingClientRect();
              const aRect = actionEl.getBoundingClientRect();
              return {
                rowBg: rStyle.backgroundColor,
                mainBg: mStyle.backgroundColor,
                actionBg: aStyle.backgroundColor,
                actionOpacity: aStyle.opacity,
                containedX: aRect.left >= rRect.left - 0.5 && aRect.right <= rRect.right + 0.5,
                containedY: aRect.top >= rRect.top - 0.5 && aRect.bottom <= rRect.bottom + 0.5,
                rightInsetPx: Math.round((rRect.right - aRect.right) * 10) / 10,
                gapBetweenMainAndActionPx: Math.round((aRect.left - mRect.right) * 10) / 10
              };
            },
            [rowHandle, mainHandle, actionHandle]
          );

          if (
            onMainHover.rowBg === "rgba(0, 0, 0, 0)" ||
            onMainHover.rowBg === "transparent" ||
            onMainHover.mainBg !== "rgba(0, 0, 0, 0)" ||
            onMainHover.actionBg !== "rgba(0, 0, 0, 0)" ||
            !onMainHover.containedX ||
            !onMainHover.containedY ||
            onMainHover.rightInsetPx < 1.5 ||
            onMainHover.gapBetweenMainAndActionPx < -0.5 ||
            (!allowIntermediateAction && onMainHover.gapBetweenMainAndActionPx > 10) ||
            (expectRevealOnHover && onMainHover.actionOpacity !== "1")
          ) {
            throw new Error(`36 ${label} 悬停主标题时行背景或操作按钮几何异常: ${JSON.stringify(onMainHover)}`);
          }

          await actionLocator.hover();
          await page36.waitForTimeout(180);
          const onActionHover = await page36.evaluate(
            ([rowEl, mainEl, actionEl]) => {
              const rStyle = getComputedStyle(rowEl);
              const mStyle = getComputedStyle(mainEl);
              const aStyle = getComputedStyle(actionEl);
              const rRect = rowEl.getBoundingClientRect();
              const aRect = actionEl.getBoundingClientRect();
              return {
                rowBg: rStyle.backgroundColor,
                mainBg: mStyle.backgroundColor,
                actionBg: aStyle.backgroundColor,
                containedX: aRect.left >= rRect.left - 0.5 && aRect.right <= rRect.right + 0.5,
                containedY: aRect.top >= rRect.top - 0.5 && aRect.bottom <= rRect.bottom + 0.5
              };
            },
            [rowHandle, mainHandle, actionHandle]
          );

          if (
            onActionHover.rowBg !== onMainHover.rowBg ||
            onActionHover.mainBg !== "rgba(0, 0, 0, 0)" ||
            onActionHover.actionBg === onActionHover.rowBg ||
            !onActionHover.containedX ||
            !onActionHover.containedY
          ) {
            throw new Error(`36 ${label} 悬停右侧操作时未保持整行统一样式或独立画出第二块背景: ${JSON.stringify({ onMainHover, onActionHover })}`);
          }
        };

        // 1) 云端顶部「新建对话」行不再渲染「新建 Bot」「新建临时会话」「从环境预设新建对话」(#347/#350/#383)
        if ((await sidebar36.getByTestId("sidebar-new-bot-btn").count()) !== 0) {
          throw new Error("36 顶部「新建对话」行不应再渲染「新建 Bot」文字按钮");
        }
        if (
          (await sidebar36.getByTestId("sidebar-new-ephemeral-session-btn").count()) !== 0 ||
          (await sidebar36.getByRole("button", { name: "从环境预设新建对话" }).count()) !== 0
        ) {
          throw new Error("36 云端顶部「新建对话」旁不应常驻「新建临时会话」和「从环境预设新建对话」(#383)");
        }
        const newChatBtn36 = sidebar36.getByRole("button", { name: "新建对话", exact: true });
        const newChatRow36 = newChatBtn36.locator("xpath=ancestor::div[contains(@class,'group/row')][1]");
        await newChatBtn36.hover();
        await page36.waitForTimeout(150);
        const newChatHover36 = await page36.evaluate(
          ([rowEl, btnEl]) => ({
            rowBg: getComputedStyle(rowEl).backgroundColor,
            btnBg: getComputedStyle(btnEl).backgroundColor
          }),
          [await newChatRow36.elementHandle(), await newChatBtn36.elementHandle()]
        );
        if (
          newChatHover36.rowBg === "rgba(0, 0, 0, 0)" ||
          newChatHover36.rowBg === "transparent" ||
          newChatHover36.btnBg !== "rgba(0, 0, 0, 0)"
        ) {
          throw new Error(`36 悬停「新建对话」行样式异常: ${JSON.stringify(newChatHover36)}`);
        }

        // 2) Bot 私聊、群聊、普通对话行
        const botRow36 = sidebar36.locator(`[data-session-id="${hoverBot.dmSessionId}"]`);
        await inspectRowHoverPair({
          label: "Bot 私聊行",
          rowLocator: botRow36,
          mainLocator: botRow36.locator("button").first(),
          actionLocator: botRow36.getByRole("button", { name: "对话操作：巡检助手347" }),
          expectRevealOnHover: true
        });

        const grpSessionRow36 = sidebar36.locator(`[data-session-id="${group36.id}"]`);
        await inspectRowHoverPair({
          label: "群聊行",
          rowLocator: grpSessionRow36,
          mainLocator: grpSessionRow36.locator("button").first(),
          actionLocator: grpSessionRow36.getByRole("button", { name: "对话操作：侧栏行统一验收群" }),
          expectRevealOnHover: true
        });

        const directRow36 = sidebar36.locator(`[data-session-id="${direct36.id}"]`);
        await inspectRowHoverPair({
          label: "普通对话行",
          rowLocator: directRow36,
          mainLocator: directRow36.locator("button").first(),
          actionLocator: directRow36.getByRole("button", { name: "对话操作：普通对话347" }),
          expectRevealOnHover: true
        });

        // 3) Bots 分段标题、群聊分段标题与会话分组标题亦同属一块悬停背景 (#347/#350)
        const botsAddBtn36 = sidebar36.getByTestId("sidebar-bots-section-add-btn");
        const botsHeaderRow36 = botsAddBtn36.locator("xpath=ancestor::div[contains(@class,'group/row')][1]");
        await inspectRowHoverPair({
          label: "Bots 分段标题",
          rowLocator: botsHeaderRow36,
          mainLocator: botsHeaderRow36.locator("button").first(),
          actionLocator: botsAddBtn36
        });

        const grpAddBtn36 = sidebar36.getByTestId("sidebar-group-chats-section-add-btn");
        const grpHeaderRow36 = grpAddBtn36.locator("xpath=ancestor::div[contains(@class,'group/row')][1]");
        await inspectRowHoverPair({
          label: "群聊分段标题",
          rowLocator: grpHeaderRow36,
          mainLocator: grpHeaderRow36.locator("button").first(),
          actionLocator: grpAddBtn36
        });

        const sessionGrpSettings36 = sidebar36.getByRole("button", { name: "分组设置：验收分组347" });
        const sessionGrpHeader36 = sessionGrpSettings36.locator("xpath=ancestor::div[contains(@class,'group/row')][1]");
        await inspectRowHoverPair({
          label: "会话分组标题",
          rowLocator: sessionGrpHeader36,
          mainLocator: sessionGrpHeader36.locator("button").first(),
          actionLocator: sessionGrpSettings36,
          expectRevealOnHover: true
        });

        // 4) 选中行悬停时不分裂成双色
        await directRow36.locator("button").first().click();
        await page36.waitForFunction(
          (sid) => document.querySelector(`[data-session-id="${sid}"]`)?.className.includes("bg-active"),
          direct36.id,
          { timeout: 5_000 }
        );
        await directRow36.locator("button").first().hover();
        await page36.waitForTimeout(180);
        const activeHoverCheck = await page36.evaluate((sid) => {
          const rowEl = document.querySelector(`[data-session-id="${sid}"]`);
          const mainEl = rowEl?.querySelector("button");
          if (!rowEl || !mainEl) return null;
          return {
            rowBg: getComputedStyle(rowEl).backgroundColor,
            mainBg: getComputedStyle(mainEl).backgroundColor
          };
        }, direct36.id);
        if (
          !activeHoverCheck ||
          activeHoverCheck.rowBg === "rgba(0, 0, 0, 0)" ||
          activeHoverCheck.mainBg !== "rgba(0, 0, 0, 0)"
        ) {
          throw new Error(`36 选中行悬停时背景出现内部分裂: ${JSON.stringify(activeHoverCheck)}`);
        }

        // 5) 浅色悬停 Bot 行截图 + 深色悬停「新建对话」行截图
        await botRow36.locator("button").first().hover();
        await page36.waitForTimeout(200);
        const hoverLightScreenshot = await snap(page36, "35a-sidebar-row-hover-light.png");

        await setWorkbenchTheme(page36, "dark");
        await page36.waitForTimeout(180);
        await newChatBtn36.hover();
        await page36.waitForTimeout(200);
        const hoverDarkScreenshot = await snap(page36, "35b-sidebar-new-chat-hover-dark.png");

        const telemetry36 = await collectDomTelemetry(page36);
        if (
          telemetry36.horizontalOverflowPx > 0 ||
          telemetry36.unlabeledVisibleButtonsCount > 0 ||
          !telemetry36.composerVisible ||
          !telemetry36.composerUnobstructed
        ) {
          throw new Error(`36 页面遥测异常: ${JSON.stringify(telemetry36)}`);
        }

        return {
          hoverLightScreenshot,
          hoverDarkScreenshot,
          telemetry: telemetry36
        };
      } finally {
        if (webCtx36) await webCtx36.close().catch(() => {});
        for (const gId of createdGroupIds36) {
          await rpcCloud36("sessionGroup.delete", { groupId: gId }, "36-clean-group").catch(() => {});
        }
        for (const sId of createdSessionIds36) {
          await rpcCloud36("session.delete", { sessionId: sId }, "36-clean-sess").catch(() => {});
        }
        for (const bId of createdBotIds36) {
          await rpcCloud36("bot.delete", { botId: bId }, "36-clean-bot").catch(() => {});
        }
      }
    });

    // 37. Issue #350：云端通讯录浮动层（无遮罩、搜索、键盘导航、排除自己与已停用成员）、发起人与人一对一、人员私聊与 Bots 独立展示、低对比 Bot 标签、右侧仅详情与资料库、单向删除记录
}

/**
 * UX 批次修复、统一 Artifact 卡片右栏预览转发与最终交付物过滤场景（38 ~ 40）。
 * @author ding.shichen
 */
export async function runUxBatchSecondScenarios(ctx) {
  const { webUrl, controlPlaneUrl, browser, scenarios, attachListeners, snap, page, e2eCredentials, e2eAuth } = ctx;
    await runScenario(scenarios, "38-ux-batch-356-to-364", async () => {
      const rpcCloudAs = async (token, method, params = {}, id = `38-${method}`) => {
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
          throw new Error(`38 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };
      const rpcCloud38 = (method, params = {}, id = `38-${method}`) =>
        rpcCloudAs(e2eAuth.accessToken, method, params, id);

      let webCtx38 = null;
      const createdBotIds38 = [];
      const createdSessionIds38 = [];
      let colleagueToken38 = "";
      let memberGrp38Id = "";

      try {
        const meRes38 = await fetch(`${controlPlaneUrl}/api/auth/me`, {
          headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
        });
        const meJson38 = await meRes38.json();
        const myUserId38 = meJson38?.user?.id || "";
        if (!myUserId38) {
          throw new Error(`38 获取当前用户 ID 失败: ${JSON.stringify(meJson38)}`);
        }

        const { bot: uxBot38 } = await rpcCloud38("bot.create", {
          name: "体验验收助手38",
          instructions: "负责校验消息时间线、草稿隔离、引用回复与工具可见性"
        });
        createdBotIds38.push(uxBot38.id);
        createdSessionIds38.push(uxBot38.dmSessionId);
        await rpcCloud38("session.update", {
          sessionId: uxBot38.dmSessionId,
          isPinned: true
        });

        const { bot: archBot38 } = await rpcCloud38("bot.create", {
          name: "归档验收助手38",
          instructions: "用于验证置顶与归档保留在 Bots 栏位内"
        });
        createdBotIds38.push(archBot38.id);
        createdSessionIds38.push(archBot38.dmSessionId);
        await rpcCloud38("session.update", {
          sessionId: archBot38.dmSessionId,
          isArchived: true
        });

        const ownerGrp38 = await rpcCloud38("session.create", {
          kind: "group",
          title: "我建的群363",
          participantBotIds: [uxBot38.id]
        });
        createdSessionIds38.push(ownerGrp38.id);

        const colleaguePass38 = "ColleaguePass38!";
        const colleagueEmail38 = `e2e-colleague-38-${Date.now()}@tracking-harness.dev`;
        const createCol38 = await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            email: colleagueEmail38,
            displayName: "协作成员38",
            password: colleaguePass38,
            orgRole: "member"
          })
        });
        if (!createCol38.ok) {
          throw new Error(`38 创建协作成员失败: HTTP ${createCol38.status}`);
        }
        const colLogin38 = await fetch(`${controlPlaneUrl}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: colleagueEmail38,
            password: colleaguePass38,
            deviceLabel: "E2E 38"
          })
        });
        const colTokens38 = await colLogin38.json();
        colleagueToken38 = colTokens38?.accessToken || "";
        if (!colleagueToken38) {
          throw new Error(`38 协作成员登录失败: ${JSON.stringify(colTokens38)}`);
        }
        const memberGrp38 = await rpcCloudAs(colleagueToken38, "session.create", {
          kind: "group",
          title: "别人建的群363",
          participantUserIds: [myUserId38]
        });
        memberGrp38Id = memberGrp38.id;

        const direct38 = await rpcCloud38("session.create", {
          title: "工作台对照38"
        });
        createdSessionIds38.push(direct38.id);

        webCtx38 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page38 = await webCtx38.newPage();
        attachListeners(page38, "web-38-ux-batch");
        await page38.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page38.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup38] = await Promise.all([
          webCtx38.waitForEvent("page", { timeout: 15_000 }),
          page38.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup38.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup38.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup38.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup38.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup38.locator('button[type="submit"]').click();
        await page38.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        const sidebar38 = page38.locator('aside[aria-label="左侧导航栏"]');
        const botsSec38 = sidebar38.locator('[data-testid="sidebar-cloud-bots-section"]');
        const groupsSec38 = sidebar38.locator('[data-testid="sidebar-cloud-groups-section"]');
        const chatsSec38 = sidebar38.locator('[data-testid="sidebar-cloud-chats-section"]');

        // 1) #360: 置顶的 Bot 留在 Bots 栏并带置顶标记，归档的 Bot 留在 Bots 栏下属「归档」子区
        await botsSec38.locator(`[data-testid="im-session-pinned-${uxBot38.dmSessionId}"]`).waitFor({ state: "visible", timeout: 10_000 });
        if ((await chatsSec38.locator(`[data-session-id="${uxBot38.dmSessionId}"]`).count()) !== 0) {
          throw new Error("38 置顶 Bot 不应进入普通聊天置顶/列表区 (#360)");
        }
        const botArchSec38 = sidebar38.locator('[data-testid="sidebar-cloud-bots-archived"]');
        await botArchSec38.locator("button").first().click();
        await botArchSec38.locator(`[data-session-id="${archBot38.dmSessionId}"]`).waitFor({ state: "visible", timeout: 5_000 });

        // 2) #358: 右键 Bots/群聊分区标题不出现「新建临时会话」「新建分组」，「聊天」分区仍保留工作台菜单
        await botsSec38.getByText("Bots", { exact: true }).click({ button: "right" });
        const menu38 = page38.locator('div[role="menu"][aria-label="上下文菜单"]');
        await menu38.waitFor({ state: "visible", timeout: 5_000 });
        await menu38.getByText("创建 Bot", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
        for (const forbidden of ["新建临时会话", "使用环境预设新建对话", "新建分组"]) {
          if ((await menu38.getByText(forbidden, { exact: true }).count()) > 0) {
            throw new Error(`38 Bots 分区右键不应出现工作台菜单「${forbidden}」(#358)`);
          }
        }
        await page38.keyboard.press("Escape");

        await chatsSec38.getByText("聊天", { exact: true }).click({ button: "right" });
        await menu38.waitFor({ state: "visible", timeout: 5_000 });
        await menu38.getByText("新建临时会话", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
        await page38.keyboard.press("Escape");

        // 2b) #383: 云端侧栏全局空白处右键不把「新建临时会话」「使用环境预设新建对话」作为全局主操作
        await sidebar38.locator("nav").click({ button: "right" });
        await menu38.waitFor({ state: "visible", timeout: 5_000 });
        for (const forbidden of ["新建临时会话", "使用环境预设新建对话"]) {
          if ((await menu38.getByText(forbidden, { exact: true }).count()) > 0) {
            throw new Error(`38 云端侧栏全局右键不应出现「${forbidden}」(#383)`);
          }
        }
        await page38.keyboard.press("Escape");

        // 3) #363: 群主展示「解散群聊」、非群主成员展示「退出群聊」并确认退出成功且不弹 Toast
        await groupsSec38.locator(`[data-session-id="${ownerGrp38.id}"]`).click({ button: "right" });
        await menu38.waitFor({ state: "visible", timeout: 5_000 });
        await menu38.getByText("解散群聊", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
        if ((await menu38.getByText("删除", { exact: true }).count()) > 0 || (await menu38.getByText("退出群聊", { exact: true }).count()) > 0) {
          throw new Error("38 群主右键菜单应为「解散群聊」而非删除或退出 (#363)");
        }
        await page38.keyboard.press("Escape");

        await groupsSec38.locator(`[data-session-id="${memberGrp38.id}"]`).click({ button: "right" });
        await menu38.waitFor({ state: "visible", timeout: 5_000 });
        await menu38.getByText("退出群聊", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
        if ((await menu38.getByText("解散群聊", { exact: true }).count()) > 0 || (await menu38.getByText("删除", { exact: true }).count()) > 0) {
          throw new Error("38 非群主右键菜单应为「退出群聊」 (#363)");
        }
        await menu38.getByText("退出群聊", { exact: true }).click();
        await page38.locator('[data-testid="sidebar-leave-group-confirm-btn"]').click();
        await groupsSec38.locator(`[data-session-id="${memberGrp38.id}"]`).waitFor({ state: "detached", timeout: 10_000 });
        if ((await page38.locator('[data-testid="workbench-toast"]').count()) !== 0) {
          throw new Error("38 退出群聊不应弹出 Toast (#352/#363)");
        }

        // 4) #356: 未发送输入隔离：Bot 与群聊各自保存并恢复草稿，绝不互串
        await botsSec38.locator(`[data-session-id="${uxBot38.dmSessionId}"]`).click();
        const composer38 = page38.locator('[data-testid="composer-input"]');
        await composer38.waitFor({ state: "visible", timeout: 8_000 });
        await composer38.fill("给 Bot 的未发草稿 356");

        await groupsSec38.locator(`[data-session-id="${ownerGrp38.id}"]`).click();
        await page38.waitForFunction(
          () => (document.querySelector('[data-testid="composer-input"]')?.getAttribute("data-raw-value") ?? "") === "",
          undefined,
          { timeout: 5_000 }
        );
        await composer38.fill("给群聊的未发草稿 356");

        await botsSec38.locator(`[data-session-id="${uxBot38.dmSessionId}"]`).click();
        await page38.waitForFunction(
          () => document.querySelector('[data-testid="composer-input"]')?.getAttribute("data-raw-value") === "给 Bot 的未发草稿 356",
          undefined,
          { timeout: 5_000 }
        );

        await groupsSec38.locator(`[data-session-id="${ownerGrp38.id}"]`).click();
        await page38.waitForFunction(
          () => document.querySelector('[data-testid="composer-input"]')?.getAttribute("data-raw-value") === "给群聊的未发草稿 356",
          undefined,
          { timeout: 5_000 }
        );
        await composer38.fill("");

        // 5) #359 & #364: 切到 Bot DM 发送带写文件任务的提示词，验证时间/按日分隔与工作台「摘要」密度隔离
        await botsSec38.locator(`[data-session-id="${uxBot38.dmSessionId}"]`).click();
        await page38.waitForFunction(
          () => document.querySelector('[data-testid="composer-input"]')?.getAttribute("data-raw-value") === "给 Bot 的未发草稿 356",
          undefined,
          { timeout: 5_000 }
        );
        await composer38.fill("");
        const astCountBefore38 = await page38.locator('[data-message-role="assistant"]').count();
        await sendPrompt(page38, "[bot-write:/ux364-probe.md]");
        await page38.waitForFunction(
          (minCount) =>
            document.querySelectorAll('[data-message-role="assistant"]').length > minCount &&
            !document.querySelector('[data-testid="bot-activity-status-bar"]') &&
            !document.querySelector('[data-testid="composer-stop-btn"]'),
          astCountBefore38,
          { timeout: 20_000 }
        );

        const timeAndDividerAudit = await page38.evaluate(() => {
          const dividers = Array.from(document.querySelectorAll('[data-testid="im-timeline-day-divider"]')).map((el) =>
            (el.textContent || "").trim()
          );
          const times = Array.from(document.querySelectorAll('[data-testid^="im-msg-time-"]')).map((el) =>
            (el.textContent || "").trim()
          );
          return { dividers, timesCount: times.filter(Boolean).length };
        });
        if (!timeAndDividerAudit.dividers.includes("今天") || timeAndDividerAudit.timesCount < 2) {
          throw new Error(`38 Bot 时间线缺少按日分隔或消息时间 (#359): ${JSON.stringify(timeAndDividerAudit)}`);
        }

        // 在普通工作台会话按 Ctrl+O 切至 summary，切回 Bot DM 后视图密度不影响 Bot (#364)
        await chatsSec38.locator(`[data-session-id="${direct38.id}"]`).click();
        await page38
          .locator('[data-testid="workbench-header-title"]')
          .filter({ hasText: "工作台对照38" })
          .waitFor({ state: "visible", timeout: 15_000 });
        const mainCol38 = page38.locator('[data-testid="main-conversation-column"]');
        await mainCol38.waitFor({ state: "visible", timeout: 8_000 });
        for (let step = 0; step < 3; step += 1) {
          const curDensity = (await mainCol38.getAttribute("data-view-density"))?.trim().toLowerCase() ?? "";
          if (curDensity === "summary") break;
          await page38.keyboard.press("Control+o");
          await page38.waitForTimeout(150);
        }
        const directDensityAfter = (await mainCol38.getAttribute("data-view-density"))?.trim().toLowerCase() ?? "";
        if (directDensityAfter !== "summary") {
          throw new Error(`38 未能将工作台会话切到 summary 视图密度: ${directDensityAfter}`);
        }
        await botsSec38.locator(`[data-session-id="${uxBot38.dmSessionId}"]`).click();
        await page38.locator('[data-message-role="assistant"]').last().waitFor({ state: "visible", timeout: 8_000 });
        await page38.keyboard.press("Control+o");
        await page38.waitForTimeout(150);

        // 恢复工作台视图密度为 normal 以保持视觉走查干净
        await chatsSec38.locator(`[data-session-id="${direct38.id}"]`).click();
        await page38
          .locator('[data-testid="workbench-header-title"]')
          .filter({ hasText: "工作台对照38" })
          .waitFor({ state: "visible", timeout: 10_000 });
        for (let step = 0; step < 3; step += 1) {
          const curDensity = (await mainCol38.getAttribute("data-view-density"))?.trim().toLowerCase() ?? "";
          if (curDensity === "normal") break;
          await page38.keyboard.press("Control+o");
          await page38.waitForTimeout(150);
        }
        await botsSec38.locator(`[data-session-id="${uxBot38.dmSessionId}"]`).click();
        await page38.locator('[data-message-role="assistant"]').last().waitFor({ state: "visible", timeout: 8_000 });

        // 6) #361 & #357: 结构化引用回复条 + 原消息高亮跳转 + 话题空态不显示占位文字
        const firstAst38 = page38.locator('[data-message-role="assistant"]').last();
        await firstAst38.locator('[data-testid^="msg-action-quote-"]').waitFor({ state: "attached", timeout: 8_000 });
        await firstAst38.hover();
        await firstAst38.locator('[data-testid^="msg-action-quote-"]').click();
        const replyBar38 = page38.locator('[data-testid="composer-reply-bar"]');
        await replyBar38.waitFor({ state: "visible", timeout: 5_000 });
        const draftDuringQuote = (await composer38.getAttribute("data-raw-value")) ?? "";
        if (draftDuringQuote.includes(">")) {
          throw new Error(`38 IM 引用回复不应向输入框注入 > 符号 (#361): ${draftDuringQuote}`);
        }
        const quoteBarShot = await snap(page38, "38a-im-timeline-quote-bar.png");

        const astCountBeforeQuote38 = await page38.locator('[data-message-role="assistant"]').count();
        await sendPrompt(page38, "收到，按这个文件继续核验 (#361)");
        const sentRefCard38 = page38.locator('[data-testid^="msg-reply-ref-"]').last();
        await sentRefCard38.waitFor({ state: "visible", timeout: 10_000 });
        await page38.waitForFunction(
          (minCount) =>
            document.querySelectorAll('[data-message-role="assistant"]').length > minCount &&
            !document.querySelector('[data-testid="bot-activity-status-bar"]') &&
            !document.querySelector('[data-testid="composer-stop-btn"]'),
          astCountBeforeQuote38,
          { timeout: 15_000 }
        );
        await sentRefCard38.click();
        await page38.locator('[data-message-role="assistant"][data-search-highlighted="true"]').waitFor({ state: "visible", timeout: 5_000 });
        const jumpHighlightShot = await snap(page38, "38b-im-quoted-card-jump.png");

        // 切入自建群发一条不 @Bot 的消息，打开其尚无回复的话题抽屉校验空态安静呈现 (#357)
        await groupsSec38.locator(`[data-session-id="${ownerGrp38.id}"]`).click();
        await sendPrompt(page38, "大家今天记得核对发版清单 (#357)");
        await page38.waitForFunction(
          () =>
            Array.from(document.querySelectorAll('[data-message-role="user"]')).some((el) =>
              (el.textContent || "").includes("核对发版清单")
            ),
          undefined,
          { timeout: 8_000 }
        );
        const groupUserRow38 = page38.locator('[data-message-role="user"]').last();
        await groupUserRow38.locator('[data-testid^="msg-action-thread-"]').waitFor({ state: "attached", timeout: 8_000 });
        await groupUserRow38.hover();
        await groupUserRow38.locator('[data-testid^="msg-action-thread-"]').click();
        const threadPanel38 = page38.locator('[data-testid="im-thread-panel"]');
        await threadPanel38.waitFor({ state: "visible", timeout: 8_000 });
        await threadPanel38.locator('[data-testid="im-thread-root-message"]').waitFor({ state: "visible", timeout: 8_000 });
        const threadEmptyText = (await threadPanel38.textContent()) || "";
        if (threadEmptyText.includes("暂无话题回复")) {
          throw new Error("38 话题抽屉为空时不应显示「暂无话题回复」 (#357)");
        }
        const quietThreadShot = await snap(page38, "38c-im-thread-quiet.png");

        const telemetry38 = await collectDomTelemetry(page38);
        if (
          telemetry38.horizontalOverflowPx > 0 ||
          telemetry38.unlabeledVisibleButtonsCount > 0 ||
          !telemetry38.composerVisible ||
          !telemetry38.composerUnobstructed
        ) {
          throw new Error(`38 页面遥测异常: ${JSON.stringify(telemetry38)}`);
        }

        return {
          quoteBarShot,
          jumpHighlightShot,
          quietThreadShot,
          telemetry: telemetry38
        };
      } finally {
        if (webCtx38) await webCtx38.close().catch(() => {});
        if (memberGrp38Id && colleagueToken38) {
          await rpcCloudAs(colleagueToken38, "session.delete", { sessionId: memberGrp38Id }, "38-clean-member-grp").catch(() => {});
        }
        for (const sId of createdSessionIds38) {
          await rpcCloud38("session.delete", { sessionId: sId }, "38-clean-sess").catch(() => {});
        }
        for (const bId of createdBotIds38) {
          await rpcCloud38("bot.delete", { botId: bId }, "38-clean-bot").catch(() => {});
        }
      }
    });

    // 39. Issue #362：工作台、Bot 与群聊统一产物卡片（全量不截断、无 (vN) 标题）、点击右侧预览（无 FilePreviewModal）及跨会话转发（Bot/新对话/群聊/联系人）
    await runScenario(scenarios, "39-artifact-cards-right-preview-forward-362", async () => {
      const rpcCloud39 = async (method, params = {}, id = `39-${method}`, token = e2eAuth.accessToken) => {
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
          throw new Error(`39 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };

      const suffix39 = Date.now();
      const yuCreds39 = {
        email: `e2e-yu-362-${suffix39}@tracking-harness.dev`,
        displayName: "余记者362",
        password: "MemberPass362!",
        orgRole: "member"
      };
      const pngBytes39 = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
        "base64"
      );

      let ctx39 = null;
      const createdBotIds39 = [];
      const createdSessionIds39 = [];

      try {
        const createYuRes = await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify(yuCreds39)
        });
        if (!createYuRes.ok) {
          throw new Error(`39 创建联系人失败: HTTP ${createYuRes.status}`);
        }
        const yuUser = await createYuRes.json();
        const yuUserId39 = yuUser.userId || yuUser.id;

        const botCreated39 = await rpcCloud39(
          "bot.create",
          { name: "产物助手362", instructions: "输出多份产物与文件以验证统一卡片、右侧预览和跨会话转发" },
          "39-create-bot"
        );
        createdBotIds39.push(botCreated39.bot.id);
        const botDmSessionId39 = botCreated39.session.id;

        const groupCreated39 = await rpcCloud39(
          "session.create",
          {
            kind: "group",
            title: "产物评审群362",
            participantUserIds: [yuUserId39],
            participantBotIds: [botCreated39.bot.id]
          },
          "39-create-group"
        );
        const groupSessionId39 = groupCreated39.id;
        createdSessionIds39.push(groupSessionId39);

        ctx39 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page39 = await ctx39.newPage();
        attachListeners(page39, "web-39-artifacts");
        await page39.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page39.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup39] = await Promise.all([
          ctx39.waitForEvent("page", { timeout: 15_000 }),
          page39.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup39.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup39.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup39.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup39.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup39.locator('button[type="submit"]').click();
        await page39.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        const sidebar39 = page39.locator('aside[aria-label="左侧导航栏"]');
        await sidebar39.locator(`[data-session-id="${botDmSessionId39}"] button`).first().click();
        await page39.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").includes("产物助手362"),
          undefined,
          { timeout: 10_000 }
        );

        const rightToggle39 = sidebar39.getByRole("button", { name: "打开/关闭右侧栏" });
        if ((await page39.locator('[data-testid="im-right-panel"]').count()) > 0) {
          await rightToggle39.click();
          await page39.locator('[data-testid="im-right-panel"]').waitFor({ state: "hidden", timeout: 5_000 });
        }

        const uploadInput39 = page39.locator('input[aria-label="上传文件或图片"]');
        const uploadDonePromise = page39.waitForResponse(
          (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
          { timeout: 15_000 }
        );
        await uploadInput39.setInputFiles({
          name: "wireframe-362.png",
          mimeType: "image/png",
          buffer: pngBytes39
        });
        const uploadDoneRes = await uploadDonePromise;
        if (uploadDoneRes.status() !== 200) {
          throw new Error(`39 Bot DM 上传图片失败: HTTP ${uploadDoneRes.status()}`);
        }
        await sendPrompt(page39, "请先查收图片");
        await page39.waitForFunction(
          () => Array.from(document.querySelectorAll('[data-testid="chat-artifact-card-title"]')).some((el) => (el.textContent || "").trim() === "wireframe-362.png"),
          undefined,
          { timeout: 15_000 }
        );

        const waitBotIdleAndLibrary = async (needle) => {
          await sendPrompt(page39, needle);
          for (let deadline = Date.now() + 25_000; Date.now() < deadline; ) {
            const titles = await page39.evaluate(() =>
              Array.from(document.querySelectorAll('[data-testid="chat-artifact-card-title"]')).map((el) =>
                (el.textContent || "").trim()
              )
            );
            if (
              titles.some((t) =>
                needle.includes("bot-write:")
                  ? t.includes("summary-362.md")
                  : t.includes(needle.split(":").pop()?.replace("]", "") || "")
              )
            ) {
              break;
            }
            await new Promise((r) => setTimeout(r, 200));
          }
        };

        await waitBotIdleAndLibrary("[bot-artifact:html:架构白板]");
        await waitBotIdleAndLibrary("[bot-artifact:markdown:接口文档]");
        await waitBotIdleAndLibrary("[bot-write:/summary-362.md]");

        const cardAudit39 = await page39.evaluate(() => {
          const titles = Array.from(document.querySelectorAll('[data-testid="chat-artifact-card-title"]')).map((el) =>
            (el.textContent || "").trim()
          );
          const hasVersionInTitle = titles.some((t) => /\(v\d+\)/.test(t));
          const diffCount = document.querySelectorAll('[data-pill-kind="diff"]').length;
          return { titles, hasVersionInTitle, diffCount };
        });
        if (
          cardAudit39.titles.length < 4 ||
          !cardAudit39.titles.includes("wireframe-362.png") ||
          !cardAudit39.titles.includes("架构白板") ||
          !cardAudit39.titles.includes("接口文档") ||
          !cardAudit39.titles.includes("summary-362.md") ||
          cardAudit39.hasVersionInTitle ||
          cardAudit39.diffCount !== 0
        ) {
          throw new Error(`39 Bot DM 统一卡片或 Diff 隐藏断言失败: ${JSON.stringify(cardAudit39)}`);
        }

        await page39.getByRole("button", { name: "预览 架构白板" }).first().click();
        await page39.locator('[data-testid="im-right-panel"]').waitFor({ state: "visible", timeout: 8_000 });
        await page39.locator('[data-testid="im-library-artifact-preview"]').waitFor({ state: "visible", timeout: 8_000 });
        if ((await page39.locator('[data-testid="file-preview-modal"]').count()) !== 0) {
          throw new Error("39 Bot DM 点击卡片预览不应弹出 FilePreviewModal");
        }
        await setWorkbenchTheme(page39, "light");
        await page39.waitForTimeout(150);
        const lightTelemetry39 = await collectDomTelemetry(page39);
        if (lightTelemetry39.horizontalOverflowPx > 0 || lightTelemetry39.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`39 浅色右侧预览遥测异常: ${JSON.stringify(lightTelemetry39)}`);
        }
        const lightShot39 = await snap(page39, "39a-artifact-cards-right-preview-light.png");

        await page39.locator('[data-testid="im-library-preview-forward-btn"]').click();
        const fwdPopGroup = page39.getByTestId("forward-artifact-popover");
        await fwdPopGroup.waitFor({ state: "visible", timeout: 5_000 });
        await fwdPopGroup.getByTestId(`forward-target-group-${groupSessionId39}`).click();
        await fwdPopGroup.waitFor({ state: "hidden", timeout: 5_000 });
        await page39.waitForFunction(
          () => (document.body?.innerText || "").includes("已转发至 产物评审群362"),
          undefined,
          { timeout: 10_000 }
        );
        if ((await page39.locator('[data-testid="org-share-modal"]').count()) !== 0) {
          throw new Error("39 转发过程不应打开组织内只读分享弹窗");
        }

        await setWorkbenchTheme(page39, "dark");
        await page39.waitForTimeout(150);
        const summaryCardFwd = page39
          .locator('[data-testid="chat-artifact-card"]', { hasText: "summary-362.md" })
          .first()
          .locator('[data-testid="artifact-card-forward-btn"]');
        await summaryCardFwd.click();
        const fwdPopDark = page39.getByTestId("forward-artifact-popover");
        await fwdPopDark.waitFor({ state: "visible", timeout: 5_000 });
        await fwdPopDark.getByTestId(`forward-target-user-${yuUserId39}`).waitFor({ state: "visible", timeout: 8_000 });
        const darkTelemetry39 = await collectDomTelemetry(page39);
        if (darkTelemetry39.horizontalOverflowPx > 0 || darkTelemetry39.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`39 深色转发浮层遥测异常: ${JSON.stringify(darkTelemetry39)}`);
        }
        const darkShot39 = await snap(page39, "39b-artifact-forward-popover-dark.png");

        await fwdPopDark.getByTestId(`forward-target-user-${yuUserId39}`).click();
        await fwdPopDark.waitFor({ state: "hidden", timeout: 5_000 });
        await page39.waitForFunction(
          () => (document.body?.innerText || "").includes("已转发至 余记者362"),
          undefined,
          { timeout: 10_000 }
        );

        await summaryCardFwd.click();
        const fwdPopNew = page39.getByTestId("forward-artifact-popover");
        await fwdPopNew.waitFor({ state: "visible", timeout: 5_000 });
        await fwdPopNew.getByTestId("forward-target-new-chat").click();
        await page39.waitForFunction(
          () => {
            const hdr = (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim();
            return hdr !== "产物助手362" && hdr.includes("summary-362.md");
          },
          undefined,
          { timeout: 15_000 }
        );
        await page39.locator('[data-testid="chat-artifact-card"]', { hasText: "summary-362.md" }).first().waitFor({ state: "visible", timeout: 10_000 });
        await page39.getByRole("button", { name: /预览.*summary-362\.md/ }).first().click();
        await page39.locator('[data-testid="artifacts-file-pane"]').waitFor({ state: "visible", timeout: 8_000 });
        if ((await page39.locator('[data-testid="file-preview-modal"]').count()) !== 0) {
          throw new Error("39 转发到新对话后点击卡片不应弹出 FilePreviewModal");
        }

        const sessionsAfter39 = await rpcCloud39("session.list", {}, "39-list-cleanup");
        for (const s of sessionsAfter39) {
          if (s.kind === "direct" && (s.title || "").includes("summary-362.md")) {
            createdSessionIds39.push(s.id);
          }
        }
        await sidebar39.locator(`[data-session-id="${groupSessionId39}"] button`).first().click();
        await page39.locator('[data-testid="chat-artifact-card"]', { hasText: "架构白板" }).first().waitFor({ state: "visible", timeout: 10_000 });

        return {
          lightShot: lightShot39,
          darkShot: darkShot39,
          telemetry: lightTelemetry39
        };
      } finally {
        if (ctx39) await ctx39.close().catch(() => {});
        for (const sid of createdSessionIds39) {
          await rpcCloud39("session.delete", { sessionId: sid }, "39-clean-session").catch(() => {});
        }
        for (const bId of createdBotIds39) {
          await rpcCloud39("bot.delete", { botId: bId }, "39-clean-bot").catch(() => {});
        }
      }
    });

    // 40. Issue #388：工作台、Bot 私聊与群聊三条路只对终稿出卡片、中间文件静默不出卡片也不进资料库默认列表
    await runScenario(scenarios, "40-final-deliverables-only-388", async () => {
      const rpcCloud40 = async (method, params = {}, id = `40-${method}`, token = e2eAuth.accessToken) => {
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
          throw new Error(`40 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };

      const suffix40 = Date.now();
      const memberCreds40 = {
        email: `e2e-member-388-${suffix40}@tracking-harness.dev`,
        displayName: "验收同事388",
        password: "MemberPass388!",
        orgRole: "member"
      };

      let ctx40 = null;
      const createdBotIds40 = [];
      const createdSessionIds40 = [];

      const assertNoForbidden388Copy = async (page, label) => {
        const bodyText = await page.evaluate(() => document.body?.innerText || "");
        for (const forbidden of [
          "中间产物",
          "中间文件",
          "中间稿",
          "已隐藏中间稿",
          "可在资料库查看",
          "显示中间产物"
        ]) {
          if (bodyText.includes(forbidden)) {
            throw new Error(`40 ${label} 出现了禁止的说明或开关文案「${forbidden}」`);
          }
        }
      };

      try {
        const createMemberRes = await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify(memberCreds40)
        });
        if (!createMemberRes.ok) {
          throw new Error(`40 创建同事账号失败: HTTP ${createMemberRes.status}`);
        }
        const memberUser = await createMemberRes.json();
        const memberUserId40 = memberUser.userId || memberUser.id;

        const botCreated40 = await rpcCloud40(
          "bot.create",
          { name: "终稿助手388", instructions: "仅向对话与资料库交付终稿" },
          "40-create-bot"
        );
        createdBotIds40.push(botCreated40.bot.id);
        const botDmSessionId40 = botCreated40.session.id;

        const groupCreated40 = await rpcCloud40(
          "session.create",
          {
            kind: "group",
            title: "终稿评审群388",
            participantUserIds: [memberUserId40],
            participantBotIds: [botCreated40.bot.id]
          },
          "40-create-group"
        );
        const groupSessionId40 = groupCreated40.id;
        createdSessionIds40.push(groupSessionId40);

        ctx40 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page40 = await ctx40.newPage();
        attachListeners(page40, "web-40-final-deliverables");
        await page40.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page40.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup40] = await Promise.all([
          ctx40.waitForEvent("page", { timeout: 15_000 }),
          page40.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup40.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup40.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup40.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup40.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup40.locator('button[type="submit"]').click();
        await page40.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        const sidebar40 = page40.locator('aside[aria-label="左侧导航栏"]');

        // 1. 工作台直聊路径：新建普通对话，上传用户附件并触发 [demo-deliverables-388]
        await sidebar40.getByRole("button", { name: "新建对话", exact: true }).click();
        await page40.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });

        const wbUploadInput = page40.locator('input[aria-label="上传文件或图片"]');
        const wbUploadPromise = page40.waitForResponse(
          (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
          { timeout: 15_000 }
        );
        await wbUploadInput.setInputFiles({
          name: "user-brief-388.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("用户上传原始需求文档", "utf8")
        });
        const wbUploadRes = await wbUploadPromise;
        if (wbUploadRes.status() !== 200) {
          throw new Error(`40 工作台上传附件失败: HTTP ${wbUploadRes.status()}`);
        }

        await sendPrompt(page40, "[demo-deliverables-388] 请生成交付报告与总览看板");
        for (let deadline = Date.now() + 25_000; Date.now() < deadline; ) {
          const snapshot = await page40.evaluate(() => ({
            titles: Array.from(document.querySelectorAll('[data-testid="chat-artifact-card-title"]')).map((el) =>
              (el.textContent || "").trim()
            ),
            text: document.body?.innerText || ""
          }));
          if (
            snapshot.titles.includes("final-lookalike.md") ||
            snapshot.titles.includes("过程草稿")
          ) {
            throw new Error(`40 工作台回合中途闪出中间文件卡片: ${JSON.stringify(snapshot.titles)}`);
          }
          if (
            snapshot.titles.includes("q4-summary.md") &&
            snapshot.titles.includes("项目总览看板") &&
            snapshot.text.includes("已完成整理并生成终稿")
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 80));
        }

        const wbTitles = await page40.evaluate(() =>
          Array.from(document.querySelectorAll('[data-testid="chat-artifact-card-title"]')).map((el) =>
            (el.textContent || "").trim()
          )
        );
        if (
          !wbTitles.includes("user-brief-388.txt") ||
          !wbTitles.includes("q4-summary.md") ||
          !wbTitles.includes("项目总览看板") ||
          wbTitles.includes("final-lookalike.md") ||
          wbTitles.includes("过程草稿") ||
          wbTitles.includes("tmp-v1.md") ||
          wbTitles.includes("项目看板 v1")
        ) {
          throw new Error(`40 工作台卡片断言失败: ${JSON.stringify(wbTitles)}`);
        }
        await assertNoForbidden388Copy(page40, "工作台");

        // 确认工作台完整文件面板仍能找到中间文件，随后切回纯终稿对话截图
        const filesBtn40 = page40.locator('button[title="打开/关闭文件浏览"]');
        await filesBtn40.click();
        await page40.locator('text=final-lookalike.md').first().waitFor({ state: "visible", timeout: 10_000 });
        await filesBtn40.click();
        await setWorkbenchTheme(page40, "light");
        await page40.waitForTimeout(150);
        const lightTelemetry40 = await collectDomTelemetry(page40);
        if (lightTelemetry40.horizontalOverflowPx > 0 || lightTelemetry40.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`40 工作台浅色遥测异常: ${JSON.stringify(lightTelemetry40)}`);
        }
        const lightShot40 = await snap(page40, "40a-workbench-final-deliverables-light.png");

        // 记录新建的工作台会话 ID 以便清理
        const sessionsAfterWb40 = await rpcCloud40("session.list", {}, "40-list-wb");
        for (const s of sessionsAfterWb40) {
          if (s.kind === "direct" && s.id !== botDmSessionId40 && s.id !== groupSessionId40) {
            if ((s.title || "").includes("demo-deliverables-388") || (s.title || "").includes("交付报告")) {
              createdSessionIds40.push(s.id);
            }
          }
        }

        // 2. Bot 私聊路径：上传用户附件，触发 [bot-deliver-multi-388]，校验时间线与资料库默认只含终稿
        await sidebar40.locator(`[data-session-id="${botDmSessionId40}"] button`).first().click();
        await page40.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").includes("终稿助手388"),
          undefined,
          { timeout: 10_000 }
        );

        const dmUploadInput = page40.locator('input[aria-label="上传文件或图片"]');
        const dmUploadPromise = page40.waitForResponse(
          (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
          { timeout: 15_000 }
        );
        await dmUploadInput.setInputFiles({
          name: "bot-input-388.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("Bot 私聊用户附件内容", "utf8")
        });
        const dmUploadRes = await dmUploadPromise;
        if (dmUploadRes.status() !== 200) {
          throw new Error(`40 Bot 私聊上传附件失败: HTTP ${dmUploadRes.status()}`);
        }

        await sendPrompt(page40, "[bot-deliver-multi-388] 请整理第四季度终稿");
        for (let deadline = Date.now() + 25_000; Date.now() < deadline; ) {
          const dmTitles = await page40.evaluate(() =>
            Array.from(document.querySelectorAll('[data-testid="chat-artifact-card-title"]')).map((el) =>
              (el.textContent || "").trim()
            )
          );
          if (dmTitles.includes("final-note.md") || dmTitles.includes("过程草稿")) {
            throw new Error(`40 Bot 私聊中途闪出中间稿卡片: ${JSON.stringify(dmTitles)}`);
          }
          if (
            dmTitles.includes("q4-final-report.md") &&
            dmTitles.includes("第四季度总览看板") &&
            dmTitles.includes("bot-input-388.txt")
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 80));
        }

        const dmTimelineTitles = await page40.evaluate(() =>
          Array.from(document.querySelectorAll('[data-testid="chat-artifact-card-title"]')).map((el) =>
            (el.textContent || "").trim()
          )
        );
        if (
          !dmTimelineTitles.includes("bot-input-388.txt") ||
          !dmTimelineTitles.includes("q4-final-report.md") ||
          !dmTimelineTitles.includes("第四季度总览看板") ||
          dmTimelineTitles.includes("final-note.md") ||
          dmTimelineTitles.includes("过程草稿") ||
          dmTimelineTitles.includes("tmp-v1.md") ||
          dmTimelineTitles.includes("方案看板 v1")
        ) {
          throw new Error(`40 Bot 私聊时间线卡片断言失败: ${JSON.stringify(dmTimelineTitles)}`);
        }

        if ((await page40.locator('[data-testid="im-right-panel"]').count()) === 0) {
          await sidebar40.getByRole("button", { name: "打开/关闭右侧栏" }).click();
          await page40.locator('[data-testid="im-right-panel"]').waitFor({ state: "visible", timeout: 5_000 });
        }
        await page40.locator('[data-testid="im-right-tab-library"]').click();
        await page40.locator('[data-testid="im-library-list"]').waitFor({ state: "visible", timeout: 8_000 });
        await page40.waitForFunction(
          () => {
            const t = document.querySelector('[data-testid="im-library-list"]')?.textContent || "";
            return t.includes("q4-final-report.md") && t.includes("第四季度总览看板");
          },
          undefined,
          { timeout: 10_000 }
        );
        const dmLibText40 = (await page40.locator('[data-testid="im-library-list"]').textContent()) || "";
        if (
          !dmLibText40.includes("bot-input-388.txt") ||
          !dmLibText40.includes("q4-final-report.md") ||
          !dmLibText40.includes("第四季度总览看板") ||
          dmLibText40.includes("final-note.md") ||
          dmLibText40.includes("过程草稿") ||
          dmLibText40.includes("tmp-v1.md") ||
          dmLibText40.includes("方案看板 v1")
        ) {
          throw new Error(`40 Bot 资料库默认列表断言失败: ${dmLibText40}`);
        }
        await assertNoForbidden388Copy(page40, "Bot 私聊");
        await setWorkbenchTheme(page40, "dark");
        await page40.waitForTimeout(150);
        const darkTelemetry40 = await collectDomTelemetry(page40);
        if (darkTelemetry40.horizontalOverflowPx > 0 || darkTelemetry40.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`40 Bot 资料库深色遥测异常: ${JSON.stringify(darkTelemetry40)}`);
        }
        const darkShot40 = await snap(page40, "40b-bot-library-final-only-dark.png");

        // 3. 群聊路径：@终稿助手388 触发 [sa-deliver-multi-388]，校验时间线与群资料库一致只留终稿
        await sidebar40.locator(`[data-session-id="${groupSessionId40}"] button`).first().click();
        await page40.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").includes("终稿评审群388"),
          undefined,
          { timeout: 10_000 }
        );
        await sendPrompt(page40, "@终稿助手388 [sa-deliver-multi-388] 协同生成群终稿");
        for (let deadline = Date.now() + 25_000; Date.now() < deadline; ) {
          const grpTitles = await page40.evaluate(() =>
            Array.from(document.querySelectorAll('[data-testid="chat-artifact-card-title"]')).map((el) =>
              (el.textContent || "").trim()
            )
          );
          if (grpTitles.includes("final-note.md") || grpTitles.includes("过程草稿")) {
            throw new Error(`40 群聊中途闪出中间稿卡片: ${JSON.stringify(grpTitles)}`);
          }
          if (grpTitles.includes("q4-final-report.md") && grpTitles.includes("第四季度总览看板")) {
            break;
          }
          await new Promise((r) => setTimeout(r, 80));
        }

        const grpTimelineTitles = await page40.evaluate(() =>
          Array.from(document.querySelectorAll('[data-testid="chat-artifact-card-title"]')).map((el) =>
            (el.textContent || "").trim()
          )
        );
        if (
          !grpTimelineTitles.includes("q4-final-report.md") ||
          !grpTimelineTitles.includes("第四季度总览看板") ||
          grpTimelineTitles.includes("final-note.md") ||
          grpTimelineTitles.includes("过程草稿") ||
          grpTimelineTitles.includes("tmp-v1.md") ||
          grpTimelineTitles.includes("方案看板 v1")
        ) {
          throw new Error(`40 群聊时间线卡片断言失败: ${JSON.stringify(grpTimelineTitles)}`);
        }
        await page40.locator('[data-testid="im-right-tab-library"]').click();
        await page40.waitForFunction(
          () => {
            const t = document.querySelector('[data-testid="im-library-list"]')?.textContent || "";
            return t.includes("q4-final-report.md") && t.includes("第四季度总览看板");
          },
          undefined,
          { timeout: 10_000 }
        );
        const grpLibText40 = (await page40.locator('[data-testid="im-library-list"]').textContent()) || "";
        if (
          grpLibText40.includes("final-note.md") ||
          grpLibText40.includes("过程草稿") ||
          grpLibText40.includes("tmp-v1.md")
        ) {
          throw new Error(`40 群聊资料库不应列出中间文件或旧版草稿: ${grpLibText40}`);
        }
        await assertNoForbidden388Copy(page40, "群聊");

        return {
          lightShot: lightShot40,
          darkShot: darkShot40,
          telemetry: lightTelemetry40
        };
      } finally {
        if (ctx40) await ctx40.close().catch(() => {});
        for (const sid of createdSessionIds40) {
          await rpcCloud40("session.delete", { sessionId: sid }, "40-clean-session").catch(() => {});
        }
        for (const bId of createdBotIds40) {
          await rpcCloud40("bot.delete", { botId: bId }, "40-clean-bot").catch(() => {});
        }
      }
    });

    // 41. Issue #404：成员个人资料头像设置与通讯录/一对一/群聊/消息同步共享
}
