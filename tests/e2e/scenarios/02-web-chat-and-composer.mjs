import path from "node:path";
import { runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry, assertToastSafeArea } from "../helpers/dom-telemetry.mjs";
import { setWorkbenchTheme, closeAnyModal, sendPrompt } from "../helpers/workbench-ui.mjs";

/**
 * Web 端流式对话、输入框交互、上传、上下文压缩、搜索、编辑/回溯与澄清卡片场景（04 ~ 05）。
 * @author ding.shichen
 */
export async function runWebChatAndComposerScenarios(ctx) {
  const { controlPlaneUrl, scenarios, snap, context, page, e2eAuth } = ctx;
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

    await runScenario(scenarios, "04-trace-summary", async () => {
      const summary = page.getByTestId("msg-trace-summary");
      await summary.waitFor({ state: "visible", timeout: 10_000 });
      const assertQuiet = async () => {
        const state = await summary.evaluate((el) => {
          const style = getComputedStyle(el);
          return {
            text: el.textContent.trim(),
            placement: el.getAttribute("data-trace-placement"),
            inActivityBar: Boolean(el.closest('[data-testid="agent-activity-bar"]')),
            hasSpinner: Boolean(el.querySelector('[class*="animate-spin"]')),
            standaloneCount: document.querySelectorAll('[data-trace-placement="standalone"]').length,
            background: style.backgroundColor,
            border: style.borderWidth,
            shadow: style.boxShadow,
            hint: el.getAttribute("title")
          };
        });
        if (!/^\d+(?:\.\d+)?(?:ms|s|m \d+s)$/.test(state.text) ||
            state.placement !== "inline" ||
            !state.inActivityBar ||
            state.hasSpinner ||
            state.standaloneCount !== 0 ||
            state.background !== "rgba(0, 0, 0, 0)" || state.border !== "0px" ||
            state.shadow !== "none" || state.hint !== null) {
          throw new Error(`追踪入口应并入过程行末尾且仅展示无描边、无底色的纯耗时: ${JSON.stringify(state)}`);
        }
      };
      await assertQuiet();
      await summary.hover();
      await assertQuiet();
      const screenshot = await snap(page, "04-trace-summary.png");

      const viewport = page.viewportSize();
      let darkScreenshot;
      try {
        await setWorkbenchTheme(page, "dark");
        await page.setViewportSize({ width: 1024, height: 768 });
        await summary.hover();
        await assertQuiet();
        darkScreenshot = await snap(page, "04-trace-summary-dark.png");
      } finally {
        await page.setViewportSize(viewport);
        await page.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        await page.getByRole("button", { name: "展开右侧检查器", exact: true }).click();
        await setWorkbenchTheme(page, "light");
      }

      await summary.click();
      const tracePane = page.getByTestId("trace-inspector-pane");
      await tracePane.getByTestId("trace-waterfall-list").waitFor({ state: "visible", timeout: 10_000 });
      const metrics = await tracePane.getByTestId("trace-run-metrics").innerText();
      if (!metrics.includes("模型推理") || !metrics.includes("工具调用") ||
          (await page.getByTestId("workbench-toast").count()) !== 0 ||
          (await page.getByTestId("agent-activity-drawer").count()) !== 0) {
        throw new Error("追踪统计应保留在执行分析中，点击行尾时间不应弹通知或误展开过程抽屉");
      }
      await tracePane.getByRole("button", { name: "关闭执行分析面板" }).click();
      return { screenshot, darkScreenshot };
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

      await page.locator('button[title="侧边对话"]').click();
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
        if (await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => false)) {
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
        await setWorkbenchTheme(page, "dark");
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
        if (await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => false)) {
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
        if (await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => false)) {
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

        // 5a. 等待态直接展示在无边框单行过程中，默认不叠边框卡片；展开后工具步骤必须处于 awaiting-input (#68 / #353)
        const clarifyBarInit = page.locator('[data-testid="agent-activity-bar"][data-activity-state="awaiting"]').last();
        await clarifyBarInit.waitFor({ state: "visible", timeout: 5_000 });
        if ((await clarifyBarInit.locator('[data-testid="agent-activity-surfaced-tools"]').count()) !== 0) {
          throw new Error("中断挂起期默认态不应堆叠边框卡片 (#353)");
        }
        const clarifyToggleInit = clarifyBarInit.locator('[data-testid="agent-activity-toggle"]');
        if ((await clarifyToggleInit.getAttribute("aria-expanded")) !== "true") {
          await clarifyToggleInit.click();
        }
        const clarifyCapsule = clarifyBarInit.locator('[data-tool-name="request_clarification"]').last();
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
          throw new Error(`中断挂起期工具步骤未呈现等待输入态: ${JSON.stringify(capsuleCheck)}`);
        }
        if ((await clarifyToggleInit.getAttribute("aria-expanded")) === "true") {
          await clarifyToggleInit.click();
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

        // 5d. 刷新回放后单行过程等待态、展开步骤状态、澄清卡片与主输入框保护必须完全一致
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator("text=Clarify task scope").waitFor({ state: "visible", timeout: 15_000 });
        const replayClarifyBar = page.locator('[data-testid="agent-activity-bar"][data-activity-state="awaiting"]').last();
        await replayClarifyBar.waitFor({ state: "visible", timeout: 5_000 });
        const replayToggle = replayClarifyBar.locator('[data-testid="agent-activity-toggle"]');
        if ((await replayToggle.getAttribute("aria-expanded")) !== "true") {
          await replayToggle.click();
        }
        const replayCapsuleStatus = await replayClarifyBar
          .locator('[data-tool-name="request_clarification"]')
          .last()
          .getAttribute("data-tool-status");
        if (replayCapsuleStatus !== "awaiting-input") {
          throw new Error(`刷新回放后工具步骤状态应为 awaiting-input，实际为: ${replayCapsuleStatus}`);
        }
        if ((await replayToggle.getAttribute("aria-expanded")) === "true") {
          await replayToggle.click();
        }
        await page.locator('[data-testid="composer-interrupt-guard"]').waitFor({ state: "visible", timeout: 5_000 });

        const optionButtons = page.locator('[data-testid="chat-clarification-card"] button[role="radio"]');
        const optionCount = await optionButtons.count();
        if (optionCount < 2) {
          throw new Error(`澄清卡片选项数量不足: ${optionCount}`);
        }
        const firstOptionText = (await optionButtons.nth(0).textContent()) ?? "";
        const secondOptionText = (await optionButtons.nth(1).textContent()) ?? "";
        if (!firstOptionText.includes("Markdown Report") || !firstOptionText.includes("推荐") || !secondOptionText.includes("Structured JSON")) {
          throw new Error(
            `推荐选项未排在澄清列表最上方 (#481): first=${JSON.stringify(firstOptionText)}, second=${JSON.stringify(secondOptionText)}`
          );
        }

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
        const unansweredCardText =
          (await page.locator('[data-testid="chat-clarification-card"]').textContent()) ?? "";
        if (
          unansweredCardText.includes("请选择一个选项") ||
          unansweredCardText.includes("请选择一个选项或输入自定义回答")
        ) {
          throw new Error(`澄清卡片未作答时不应显示多余底部引导文案 (#490): ${JSON.stringify(unansweredCardText)}`);
        }
        const unansweredScreenshot = await snap(page, "05a-clarify-card-unanswered.png");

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
          .filter({ hasText: /澄清/ })
          .last();
        await clarifyBar.waitFor({ state: "visible", timeout: 10_000 });
        await page.waitForFunction(
          () => {
            const bars = Array.from(
              document.querySelectorAll('[data-testid="agent-activity-bar"]')
            ).filter((el) => (el.textContent || "").includes("澄清"));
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
        return { screenshot, unansweredScreenshot, telemetry, capsuleCheck };
      } finally {
        page.off("request", onRequest);
      }
    });

    // 6. Live To-do 清单 + Artifacts 双栏预览面板
}
