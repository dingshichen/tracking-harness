import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry, assertToastSafeArea } from "../helpers/dom-telemetry.mjs";
import { selectCustomOption, setWorkbenchTheme, closeAnyModal, sendPrompt } from "../helpers/workbench-ui.mjs";

/**
 * Desktop 推理深度/权限模式、Worktree 隔离与本地会话内存缓存闭环（15i ~ 23c + desktopCtx.close）。
 * @author ding.shichen
 */
export async function runDesktopWorktreeAndCacheScenarios(ctx) {
  const { serverUrl, controlPlaneUrl, browser, scenarios, snap, context, page, desktopCtx, desktopPage, e2eAuth } = ctx;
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
          await setWorkbenchTheme(desktopPage, target, { onlyIfVisible: true });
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

        const fastPrompt = "Verify fast off mode prompt 103";
        // 输入栏已不提供 off 选项，但仍须正确显示并执行已有的 off 会话。
        const fastSession = await rpcCall("session.create", {
          title: fastPrompt,
          modelId: mockModelId,
          reasoningEffort: "off",
          useWorktree: false
        });
        const sessA = fastSession?.result;
        if (!sessA?.id || sessA.reasoningEffort !== "off") {
          throw new Error(`15i 创建关闭推理的会话失败: ${JSON.stringify(fastSession?.error)}`);
        }
        createdSessions.push(sessA.id);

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
        const sidebar = desktopPage.locator('aside[aria-label="左侧导航栏"]');
        await sidebar.locator(`[data-session-id="${sessA.id}"] button`).first().click();
        const newBtn = sidebar.getByRole("button", { name: "新建对话", exact: true });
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

        await sendPrompt(desktopPage, fastPrompt);
        await desktopPage.locator('[data-message-role="assistant"]').getByText(fastPrompt).first().waitFor({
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

        const detailA = await waitSessionIdle(sessA.id);
        if (detailA?.session?.reasoningEffort !== "off" || (detailA.events ?? []).some((e) => e.event?.type === "reasoning.delta")) {
          throw new Error("off 快速模式会话 A 不得发出 reasoning.delta 事件");
        }

        const telemetry = await collectDomTelemetry(desktopPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0 || !telemetry.composerUnobstructed) {
          throw new Error(`15i 会话 A 推理档位主界面遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const screenshot = await snap(desktopPage, "15k-session-reasoning-fast-off-light.png");

        // 2) 新建会话 B：不继承会话 A 的 off，恢复全局默认 high，且可在输入栏切换 low 覆盖后随新建对话重置
        await newBtn.click();
        await desktopPage.waitForFunction(
          () =>
            document.querySelectorAll('[data-message-role="user"]').length === 0 &&
            document.querySelector('[data-testid="session-reasoning-select"]')?.getAttribute("data-value") === "high",
          undefined,
          { timeout: 10_000 }
        );
        const reasoningSelect = desktopPage.getByTestId("session-reasoning-select");
        await selectCustomOption(desktopPage, reasoningSelect, "low");
        await desktopPage.waitForFunction(
          () => document.querySelector('[data-testid="session-reasoning-select"]')?.getAttribute("data-value") === "low",
          undefined,
          { timeout: 8_000 }
        );
        const settingsAfterLow = (await rpcCall("settings.get"))?.result;
        const globalModelAfterLow = settingsAfterLow?.models?.find((m) => m.id === mockModelId);
        if (globalModelAfterLow?.reasoningEffort !== "high") {
          throw new Error(`会话临时切换推理档位不应改动全局默认模型配置: ${JSON.stringify(globalModelAfterLow)}`);
        }
        await newBtn.click();
        await desktopPage.waitForFunction(
          () =>
            document.querySelectorAll('[data-message-role="user"]').length === 0 &&
            document.querySelector('[data-testid="session-reasoning-select"]')?.getAttribute("data-value") === "high",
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

        const allowRule = permSection.getByRole("button", { name: "移除允许规则 write_file", exact: true });
        const denyRule = permSection.getByRole("button", { name: "移除拒绝规则 delete", exact: true });

        await permSection.getByTestId("tool-rule-input-allow").fill("write_file");
        await permSection.getByTestId("tool-rule-add-allow").click();
        await allowRule.waitFor({ state: "visible", timeout: 8_000 });

        await permSection.getByTestId("tool-rule-input-deny").fill("delete");
        await permSection.getByTestId("tool-rule-add-deny").click();
        await denyRule.waitFor({ state: "visible", timeout: 8_000 });
        if (await permSection.getByTestId("settings-permissions-feedback").isVisible()) {
          throw new Error("工具规则保存成功不应显示反馈");
        }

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
        await allowRule.waitFor({ state: "visible", timeout: 5_000 });
        await denyRule.waitFor({ state: "visible", timeout: 5_000 });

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
        if (await setWorkbenchTheme(desktopPage, "dark", { onlyIfVisible: true }).catch(() => false)) {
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
        if (await setWorkbenchTheme(desktopPage, "light", { onlyIfVisible: true }).catch(() => false)) {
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
        if (await setWorkbenchTheme(desktopPage, "light", { onlyIfVisible: true }).catch(() => false)) {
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
        await dialog.locator('[data-testid="usage-heatmap-section"]').waitFor({ state: "visible", timeout: 8_000 });
        await dialog.locator('[data-testid="local-direct-usage-card"]').waitFor({ state: "visible", timeout: 8_000 });
        await dialog.getByText("同步中...").waitFor({ state: "hidden", timeout: 8_000 }).catch(() => {});
        const localRowCount = await dialog.locator('[data-testid="local-direct-usage-card"] tbody tr').count();
        const localCardText = await dialog.locator('[data-testid="local-direct-usage-card"]').innerText();
        const localHeaders = (await dialog.locator('[data-testid="local-direct-usage-card"] thead th').allInnerTexts()).map((t) => t.trim());
        if (
          localRowCount < 1 ||
          localCardText.includes("不计 USD") ||
          localCardText.includes("不适用") ||
          JSON.stringify(localHeaders) !== JSON.stringify(["模型", "来源", "轮次", "Token"])
        ) {
          throw new Error(
            `Desktop 本机模型明细内容或列结构异常 (rows=${localRowCount}, headers=${JSON.stringify(localHeaders)}): ${localCardText}`
          );
        }
        // 校验热力图组件在桌面端本地模式下展示来源筛选器，且本机模型明细汇总与明细表口径严格一致（绝不显示 0 / 0 轮）
        await dialog.locator('[data-testid="heatmap-source-filter"]').waitFor({ state: "visible", timeout: 5_000 });
        await dialog.locator('[data-testid="heatmap-source-local"]').waitFor({ state: "visible", timeout: 5_000 });
        const heatmapRealTokens = (await dialog.locator('[data-testid="heatmap-kpi-real-tokens"]').innerText()).trim();
        const heatmapRequests = (await dialog.locator('[data-testid="heatmap-kpi-requests"]').innerText()).trim();
        const localSummaryText = (await dialog.locator('[data-testid="local-direct-usage-summary"]').innerText()).trim();
        const tableTurnCells = await dialog.locator('[data-testid="local-direct-usage-card"] tbody tr td:nth-child(3)').allInnerTexts();
        const expectedTurns = tableTurnCells.reduce((acc, txt) => acc + (Number(txt.replace(/,/g, "").trim()) || 0), 0);
        if (!heatmapRealTokens || !heatmapRequests || expectedTurns <= 0) {
          throw new Error(
            `15l 热力图与本地明细数据异常: tokens=${heatmapRealTokens}, requests=${heatmapRequests}, expectedTurns=${expectedTurns}`
          );
        }
        if (
          localSummaryText.startsWith("0（") ||
          !localSummaryText.includes(`${expectedTurns.toLocaleString("zh-CN")} 轮`)
        ) {
          throw new Error(`15l 本地汇总与明细表轮次不一致: summary="${localSummaryText}", expectedTurns=${expectedTurns}`);
        }
        if (!localSummaryText.includes("直连") || !localSummaryText.includes("Mock")) {
          throw new Error(`15l 本地汇总缺少直连/Mock 拆分副文案: summary="${localSummaryText}"`);
        }

        const usagePanelScreenshot = await snap(desktopPage, "15l-desktop-usage-panel.png");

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
        return {
          screenshot,
          usagePanelScreenshot,
          telemetry,
          dialogTelemetry,
          localCardText,
          heatmapRealTokens,
          heatmapRequests,
          localSummaryText
        };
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
          await setWorkbenchTheme(desktopPage, target, { onlyIfVisible: true });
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
        if (await setWorkbenchTheme(desktopPage, "light", { onlyIfVisible: true }).catch(() => false)) {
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
        await setWorkbenchTheme(desktopPage, "dark");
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
        if (await setWorkbenchTheme(desktopPage, "light", { onlyIfVisible: true }).catch(() => false)) {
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

}
