import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry, assertToastSafeArea } from "../helpers/dom-telemetry.mjs";
import { setWorkbenchTheme, closeAnyModal, sendPrompt } from "../helpers/workbench-ui.mjs";

/**
 * Web 端例行任务、内置浏览器、人工接管、+ 菜单、草稿隔离与导出/临时会话场景（10 ~ 10c）。
 * @author ding.shichen
 */
export async function runWebRoutinesAndBrowserTakeoverScenarios(ctx) {
  const { webUrl, controlPlaneUrl, browser, scenarios, snap, context, page, e2eAuth } = ctx;
    await runScenario(scenarios, "10-web-control-plane-routines", async () => {
      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator("main").waitFor({ state: "visible", timeout: 10_000 });
        await page.waitForFunction(
          () =>
            document
              .querySelector('[data-testid="context-ring-gauge"]')
              ?.getAttribute("aria-label")
              ?.startsWith("上下文："),
          undefined,
          { timeout: 15_000 }
        );
        await page.waitForTimeout(300);
        if (!await page.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false)) {
          await page.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }

        // 打开 Routines 弹窗：校验 Webhook 默认关闭、关闭重开不沿用上次勾选，以及列表触发器标记与提示词摘要（Issue #47）
        const routinesBtn = page.locator('aside[aria-label="左侧导航栏"] button:has-text("例行任务")');
        await routinesBtn.click();
        const dialog = page.locator('div[role="dialog"][aria-label="后台例行任务与自动化"]');
        await dialog.waitFor({ state: "visible" });

        const webhookCheckbox = dialog.getByLabel("启用 Webhook 触发");
        if (await webhookCheckbox.isChecked()) {
          throw new Error("新建 Routine 表单中 Enable Webhook Trigger 应默认不勾选");
        }

        // 勾选后关闭再重开，默认值必须恢复未勾选
        await webhookCheckbox.check();
        if (!(await webhookCheckbox.isChecked())) {
          throw new Error("Enable Webhook Trigger 勾选后未生效");
        }
        await closeAnyModal(page);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });
        await routinesBtn.click();
        await dialog.waitFor({ state: "visible" });
        if (await webhookCheckbox.isChecked()) {
          throw new Error("关闭 Routines 弹窗再打开后，Enable Webhook Trigger 应恢复默认不勾选");
        }

        // 1) 未勾选 Webhook 创建一条 Routine：列表无 webhook on 标记、显示提示词摘要与北京时间标注
        const tzBadgeText = ((await dialog.locator('[data-testid="routine-cron-timezone"]').textContent()) || "").trim();
        if (tzBadgeText !== "北京时间") {
          throw new Error(`定时 Cron 标签右侧应显示 北京时间，实际为: ${tzBadgeText}`);
        }
        await dialog.locator('input[aria-label="例行任务名称"]').fill("E2E Morning Check");
        await dialog.locator('textarea[aria-label="例行任务提示词"]').fill("Check repository health");
        await dialog.locator('button:has-text("添加例行任务")').click();
        const morningRow = dialog.locator('[data-testid^="routine-item-"]', { hasText: "E2E Morning Check" });
        await morningRow.waitFor({ state: "visible", timeout: 8_000 });
        if ((await morningRow.locator('[data-testid="routine-webhook-badge"]').count()) > 0) {
          throw new Error("未开启 Webhook 的 Routine 列表行不应显示 webhook on 标记");
        }
        const morningRowText = (await morningRow.textContent()) || "";
        if (!morningRowText.includes("0 9 * * *（北京时间）")) {
          throw new Error(`Routine 列表行应显示 0 9 * * *（北京时间），实际为: ${morningRowText}`);
        }
        const morningPrompt = (await morningRow.locator('[data-testid="routine-prompt-summary"]').textContent()) || "";
        if (!morningPrompt.includes("Check repository health")) {
          throw new Error(`Routine 列表行未显示提示词摘要: ${morningPrompt}`);
        }

        // 2) 创建成功后表单自动收起 (#555)，点开「新建例行任务」并显式勾选 Webhook 再创建一条 Routine
        await dialog.locator('[data-testid="routine-editor-form"]').waitFor({ state: "hidden", timeout: 5_000 });
        await dialog.locator('[data-testid="routine-toggle-form-btn"]').click();
        await dialog.locator('[data-testid="routine-editor-form"]').waitFor({ state: "visible", timeout: 5_000 });
        await webhookCheckbox.check();
        await dialog.locator('input[aria-label="例行任务名称"]').fill("E2E Webhook Triggered");
        await dialog.locator('textarea[aria-label="例行任务提示词"]').fill("Trigger CI check on external POST");
        await dialog.locator('button:has-text("添加例行任务")').click();
        const webhookRow = dialog.locator('[data-testid^="routine-item-"]', { hasText: "E2E Webhook Triggered" });
        await webhookRow.waitFor({ state: "visible", timeout: 8_000 });
        const secretBanner = dialog.locator('[data-testid="routine-webhook-secret-banner"]');
        await secretBanner.waitFor({ state: "visible", timeout: 5_000 });
        const issuedWebhookSecret = ((await secretBanner.locator('[data-testid="routine-webhook-secret-value"]').textContent()) || "").trim();
        if (!/^whs_[0-9a-f]{48}$/.test(issuedWebhookSecret)) {
          throw new Error(`启用 Webhook 后展示的一次性密钥格式异常: ${issuedWebhookSecret}`);
        }
        const badgeText = (await webhookRow.locator('[data-testid="routine-webhook-badge"]').textContent()) || "";
        if (!badgeText.includes("Webhook 已启用")) {
          throw new Error(`开启 Webhook 的 Routine 列表行应显示 webhook on 标记，实际为: ${badgeText}`);
        }
        const webhookPrompt = (await webhookRow.locator('[data-testid="routine-prompt-summary"]').textContent()) || "";
        if (!webhookPrompt.includes("Trigger CI check on external POST")) {
          throw new Error(`Webhook Routine 列表行未显示提示词摘要: ${webhookPrompt}`);
        }
        // 成功添加后表单自动收起，重开时 Enable Webhook Trigger 应重置为默认不勾选 (#555)，且表单展开时不展示冗余顶栏收起按钮 (#703)
        await dialog.locator('[data-testid="routine-editor-form"]').waitFor({ state: "hidden", timeout: 5_000 });
        await dialog.locator('[data-testid="routine-toggle-form-btn"]').click();
        if (await webhookCheckbox.isChecked()) {
          throw new Error("成功添加 Routine 后，Enable Webhook Trigger 应重置为默认不勾选");
        }
        await dialog.locator('button[aria-label="取消新建例行任务"]').click();
        await dialog.locator('[data-testid="routine-editor-form"]').waitFor({ state: "hidden", timeout: 5_000 });

        const routineListRes = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: "e2e-routine-list", method: "routine.list", params: {} })
        });
        const routineListJson = await routineListRes.json();
        const routinesSaved = Array.isArray(routineListJson.result) ? routineListJson.result : [];
        const savedMorning = routinesSaved.find((r) => r.name === "E2E Morning Check");
        const savedWebhook = routinesSaved.find((r) => r.name === "E2E Webhook Triggered");
        if (!savedMorning || savedMorning.webhookEnabled !== false) {
          throw new Error(`未勾选 Webhook 提交后后端 webhookEnabled 应为 false，实际: ${JSON.stringify(savedMorning)}`);
        }
        if (savedMorning.scheduleTimezone !== "Asia/Shanghai") {
          throw new Error(`未显式选择时区时后端 scheduleTimezone 应为 Asia/Shanghai，实际: ${JSON.stringify(savedMorning)}`);
        }
        if (!savedWebhook || savedWebhook.webhookEnabled !== true) {
          throw new Error(`勾选 Webhook 提交后后端 webhookEnabled 应为 true，实际: ${JSON.stringify(savedWebhook)}`);
        }
        if (savedWebhook.webhookSecret) {
          throw new Error("routine.list 返回结果不得暴露明文 webhookSecret");
        }
        if (savedWebhook.scheduleTimezone !== "Asia/Shanghai") {
          throw new Error(`Webhook Routine 后端 scheduleTimezone 应为 Asia/Shanghai，实际: ${JSON.stringify(savedWebhook)}`);
        }

        // 3) Webhook URL 展示与一键复制验证 (#77 / #246 云端不含 workspaceId)
        const webhookUrlCode = webhookRow.locator('[data-testid="routine-webhook-url"]');
        const displayedUrl = ((await webhookUrlCode.textContent()) || "").trim();
        if (!displayedUrl.includes(`/webhooks/${savedWebhook.id}`) || displayedUrl.includes("workspaceId=")) {
          throw new Error(`Webhook URL 展示格式异常: ${displayedUrl}`);
        }
        await webhookRow.getByRole("button", { name: "复制 E2E Webhook Triggered 的 Webhook URL" }).click();
        await webhookRow.getByText("已复制", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });

        // 4) 编辑 E2E Morning Check 并校验同 ID 原地更新 (#77)
        await morningRow.getByRole("button", { name: "编辑例行任务 E2E Morning Check" }).click();
        await dialog.locator('textarea[aria-label="例行任务提示词"]').fill("Check repository health daily");
        await dialog.getByRole("button", { name: "保存修改" }).click();
        await morningRow
          .locator('[data-testid="routine-prompt-summary"]', { hasText: "Check repository health daily" })
          .waitFor({ state: "visible", timeout: 5_000 });
        if ((await morningRow.getAttribute("data-testid")) !== `routine-item-${savedMorning.id}`) {
          throw new Error("编辑保存 Routine 后 ID 不应发生变更");
        }

        // 5) 暂停 E2E Webhook Triggered -> 展示 paused 徽章且 Webhook 返回 403；关闭 Webhook 的 E2E Morning Check 也返回 403；恢复后缺/错密钥返回 401、带密钥返回 200 (#77 / #431)
        await webhookRow.getByRole("button", { name: "暂停例行任务 E2E Webhook Triggered" }).click();
        await webhookRow.locator('[data-testid="routine-paused-badge"]').waitFor({ state: "visible", timeout: 5_000 });

        const pausedHookRes = await fetch(`${controlPlaneUrl}/webhooks/${savedWebhook.id}`, {
          method: "POST",
          headers: { "x-webhook-secret": issuedWebhookSecret }
        });
        if (pausedHookRes.status !== 403) {
          throw new Error(`暂停态 Routine 的 Webhook 必须返回 403，实际: ${pausedHookRes.status}`);
        }
        const disabledHookRes = await fetch(`${controlPlaneUrl}/webhooks/${savedMorning.id}`, { method: "POST" });
        if (disabledHookRes.status !== 403) {
          throw new Error(`未勾选 Webhook 的 Routine 必须返回 403，实际: ${disabledHookRes.status}`);
        }

        await webhookRow.getByRole("button", { name: "启用例行任务 E2E Webhook Triggered" }).click();
        await webhookRow.locator('[data-testid="routine-paused-badge"]').waitFor({ state: "hidden", timeout: 5_000 });

        const screenshot = await snap(page, "10-web-control-plane-routines.png");
        await closeAnyModal(page);

        const missingHookSecretRes = await fetch(`${controlPlaneUrl}/webhooks/${savedWebhook.id}`, { method: "POST" });
        if (missingHookSecretRes.status !== 401) {
          throw new Error(`无密钥触发 Webhook 必须返回 401，实际: ${missingHookSecretRes.status}`);
        }
        const wrongHookSecretRes = await fetch(`${controlPlaneUrl}/webhooks/${savedWebhook.id}`, {
          method: "POST",
          headers: { "x-webhook-secret": "wrong-e2e-webhook-secret" }
        });
        if (wrongHookSecretRes.status !== 401) {
          throw new Error(`错误密钥触发 Webhook 必须返回 401，实际: ${wrongHookSecretRes.status}`);
        }

        const resumedHookRes = await fetch(`${controlPlaneUrl}/webhooks/${savedWebhook.id}`, {
          method: "POST",
          headers: { "x-webhook-secret": issuedWebhookSecret }
        });
        if (!resumedHookRes.ok) {
          throw new Error(`恢复启用且开启 Webhook 后 POST 触发应成功，实际 HTTP ${resumedHookRes.status}`);
        }
        const resumedHookJson = await resumedHookRes.json();
        if (!resumedHookJson?.ok || !resumedHookJson?.sessionId) {
          throw new Error(`恢复后的 Webhook 触发返回值异常: ${JSON.stringify(resumedHookJson)}`);
        }
        for (let i = 0; i < 20; i += 1) {
          const detailRes = await fetch(`${controlPlaneUrl}/rpc`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${e2eAuth.accessToken}`
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: `e2e-hook-sess-${i}`,
              method: "session.get",
              params: { sessionId: resumedHookJson.sessionId }
            })
          });
          const detailJson = await detailRes.json();
          if (detailJson?.result?.session?.status && detailJson.result.session.status !== "running") {
            break;
          }
          await page.waitForTimeout(100);
        }
        await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "e2e-hook-sess-cleanup",
            method: "session.delete",
            params: { sessionId: resumedHookJson.sessionId }
          })
        });

        // 校验 Control Plane 网关健康接口与 RPC 代理转发
        const cpHealthRes = await fetch(`${controlPlaneUrl}/health`);
        if (!cpHealthRes.ok) {
          throw new Error(`Control Plane /health 返回 HTTP ${cpHealthRes.status}`);
        }
        const cpHealth = await cpHealthRes.json();

        // 校验未携带凭证时中控网关严格拒绝 (401)
        const unauthRpcRes = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: "e2e-cp-unauth", method: "session.list", params: {} })
        });
        if (unauthRpcRes.status !== 401) {
          throw new Error(`未认证请求 Control Plane /rpc 应返回 401，实际为 ${unauthRpcRes.status}`);
        }

        const rpcRes = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: "e2e-cp-1", method: "session.list", params: {} })
        });
        if (!rpcRes.ok) {
          throw new Error(`Control Plane /rpc 代理返回 HTTP ${rpcRes.status}`);
        }
        const rpcJson = await rpcRes.json();
        if (rpcJson.error) {
          throw new Error(`Control Plane /rpc 返回 JSON-RPC 错误: ${JSON.stringify(rpcJson.error)}`);
        }
        return { screenshot, controlPlaneHealth: cpHealth };
      } finally {
        await closeAnyModal(page).catch(() => {});
      }
    });

    // 10b. Routines 非法 Cron 拦截（前端行内报错 + 协议 -32602 拒绝 + 网关存活）
    await runScenario(scenarios, "10b-routines-invalid-cron", async () => {
      let routineUpsertCalls = 0;
      const onRequest = (req) => {
        if (req.url().endsWith("/rpc") && req.postData()?.includes('"routine.upsert"')) {
          routineUpsertCalls += 1;
        }
      };
      page.on("request", onRequest);
      try {
        await page.locator('aside[aria-label="左侧导航栏"] button:has-text("例行任务")').click();
        const dialog = page.locator('div[role="dialog"][aria-label="后台例行任务与自动化"]');
        await dialog.waitFor({ state: "visible", timeout: 8_000 });
        const toggleFormBtn10b = dialog.locator('[data-testid="routine-toggle-form-btn"]');
        if (await toggleFormBtn10b.isVisible().catch(() => false)) {
          await toggleFormBtn10b.click();
          await dialog.locator('[data-testid="routine-editor-form"]').waitFor({ state: "visible", timeout: 5_000 });
        }
        if (await dialog.getByLabel("启用 Webhook 触发").isChecked()) {
          throw new Error("非法 Cron 场景打开 Routines 弹窗时，Enable Webhook Trigger 应默认不勾选");
        }

        await dialog.locator('input[aria-label="例行任务名称"]').fill("Invalid Cron Probe");
        const cronInput = dialog.locator('input[aria-label="Cron 表达式"]');
        await cronInput.fill("not a cron at all");
        await dialog.locator('textarea[aria-label="例行任务提示词"]').fill("Should be blocked");

        const cronErr = dialog.locator('[data-testid="routine-cron-error"]');
        await cronErr.waitFor({ state: "visible", timeout: 5_000 });
        const submitBtn10b = dialog.locator('button:has-text("添加例行任务")');
        if (!(await submitBtn10b.isDisabled())) {
          throw new Error("非法 Cron 报错态下，提交按钮应保持禁用 (#703)");
        }
        const cronErrText = (await cronErr.textContent()) || "";
        if (
          !cronErrText.includes("Cron 表达式格式无效") ||
          !cronErrText.includes("0 9 * * *") ||
          cronErrText.includes("Invalid cron expression")
        ) {
          throw new Error(`非法 Cron 错误提示内容异常: ${cronErrText}`);
        }
        if (/configuration entry|illegal characters|CronPattern/i.test(cronErrText)) {
          throw new Error(`非法 Cron 错误提示不得直接暴露底层 croner 原文: ${cronErrText}`);
        }
        const layoutCheck = await dialog.evaluate((dlg) => {
          const nameLabel = dlg.querySelector('label[for="routine-name-input"]');
          const cronLabel = dlg.querySelector('label[for="routine-cron-input"]');
          const promptLabel = dlg.querySelector('label[for="routine-prompt-input"]');
          const nameEl = dlg.querySelector('input[aria-label="例行任务名称"]');
          const cronEl = dlg.querySelector('input[aria-label="Cron 表达式"]');
          const promptEl = dlg.querySelector('textarea[aria-label="例行任务提示词"]');
          const errEl = dlg.querySelector('[data-testid="routine-cron-error"]');
          if (!nameLabel || !cronLabel || !promptLabel || !nameEl || !cronEl || !promptEl || !errEl) return null;
          const nameRect = nameEl.getBoundingClientRect();
          const cronRect = cronEl.getBoundingClientRect();
          const promptRect = promptEl.getBoundingClientRect();
          const errRect = errEl.getBoundingClientRect();
          const labelVisible = (el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          return {
            labelsValid:
              labelVisible(nameLabel) &&
              labelVisible(cronLabel) &&
              labelVisible(promptLabel) &&
              nameLabel.textContent?.trim() === "任务名称" &&
              cronLabel.textContent?.trim() === "定时 Cron（可选）" &&
              promptLabel.textContent?.trim() === "任务提示词",
            topAligned: Math.abs(nameRect.top - cronRect.top) <= 1,
            heightAligned: Math.abs(nameRect.height - cronRect.height) <= 1,
            cronWidth: Math.round(cronRect.width),
            promptWidth: Math.round(promptRect.width),
            errWidth: Math.round(errRect.width),
            errOverflowsX: errEl.scrollWidth > errEl.clientWidth + 1,
            insideHalfGrid: Boolean(errEl.closest(".grid-cols-2")),
            alignedWithCronLeft: Math.abs(errRect.left - cronRect.left) <= 2
          };
        });
        if (
          !layoutCheck ||
          !layoutCheck.labelsValid ||
          !layoutCheck.topAligned ||
          !layoutCheck.heightAligned ||
          !layoutCheck.insideHalfGrid ||
          !layoutCheck.alignedWithCronLeft ||
          layoutCheck.errOverflowsX
        ) {
          throw new Error(`非法 Cron 错误提示应紧贴右列 Cron 输入框下方且左缘对齐 (#703): ${JSON.stringify(layoutCheck)}`);
        }
        if ((await dialog.locator("text=例行任务已添加。").count()) > 0) {
          throw new Error("非法 Cron 提交后不应展示 Routine added.");
        }
        if ((await dialog.locator("text=Invalid Cron Probe").count()) > 0) {
          throw new Error("非法 Cron 提交后不应将任务加入列表");
        }
        if (routineUpsertCalls > 0) {
          throw new Error(`前端校验未拦截非法 Cron，仍发出了 ${routineUpsertCalls} 次 routine.upsert RPC`);
        }

        const screenshot = await snap(page, "10b-routines-invalid-cron.png");

        // 修正为合法 Cron 后行内错误应立即消失
        await cronInput.fill("*/5 * * * *");
        await cronErr.waitFor({ state: "hidden", timeout: 3_000 });
        await closeAnyModal(page);

        // 校验协议层 -32602 拒绝且 Control Plane 网关仍健康存活
        const invalidRpcRes = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "e2e-cp-invalid-cron",
            method: "routine.upsert",
            params: {
              id: "rtn-e2e-invalid",
              name: "Invalid Cron Gateway Probe",
              prompt: "Should return -32602",
              scheduleCron: "not a cron at all",
              webhookEnabled: true,
              enabled: true,
              workspaceId: "default",
              lastStatus: "idle"
            }
          })
        });
        const invalidRpcJson = await invalidRpcRes.json();
        if (invalidRpcJson.error?.code !== -32602) {
          throw new Error(`routine.upsert 对非法 Cron 应返回 -32602，实际为: ${JSON.stringify(invalidRpcJson)}`);
        }

        await page.waitForTimeout(200);
        const cpAliveRes = await fetch(`${controlPlaneUrl}/health`);
        if (!cpAliveRes.ok) {
          throw new Error(`非法 Cron RPC 后 Control Plane /health 异常: HTTP ${cpAliveRes.status}`);
        }

        return { screenshot, cronErrText };
      } finally {
        page.off("request", onRequest);
        await closeAnyModal(page);
      }
    });

    // 10c. Built-in Browser 面板空态优先、导航/刷新/清除控制、iframe sandbox 隔离与双主题材质一致性（Issue #27 / #59）
    await runScenario(scenarios, "10c-builtin-browser-pane", async () => {
      const exampleMatcher = (url) => url.origin === "https://example.com";
      const probeUrl = `${webUrl}/__sandbox_probe.html`;
      let exampleRequestCount = 0;
      let probeHitCount = 0;
      const onExampleRequest = (req) => {
        if (req.url().startsWith("https://example.com")) {
          exampleRequestCount += 1;
        }
      };
      const exampleHandler = async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><html><body style='font-family:sans-serif;padding:16px'><h2>Example Preview</h2><p>Default sandboxed external preview.</p></body></html>"
        });
      };
      const probeHandler = async (route) => {
        probeHitCount += 1;
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html>
<html>
  <body style="font-family:sans-serif;padding:16px;color:#1f1e1d">
    <h2 style="margin:0 0 8px 0;font-size:15px">Same-Origin Sandbox Probe</h2>
    <p id="probe-result" style="font-family:monospace;font-size:12px">checking...</p>
    <script>
      let parentBlocked = false;
      let frameElementBlocked = false;
      try {
        void window.parent.document.title;
      } catch (_err) {
        parentBlocked = true;
      }
      try {
        if (window.frameElement) {
          window.frameElement.removeAttribute("sandbox");
        } else {
          frameElementBlocked = true;
        }
      } catch (_err) {
        frameElementBlocked = true;
      }
      document.getElementById("probe-result").textContent =
        "origin=" + window.origin +
        ";parentBlocked=" + parentBlocked +
        ";frameElementBlocked=" + frameElementBlocked;
    </script>
  </body>
</html>`
        });
      };

      page.on("request", onExampleRequest);
      await page.route(exampleMatcher, exampleHandler);
      await page.route(probeUrl, probeHandler);

      try {
        if (!(await page.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await page.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        if (!(await page.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          await page.locator('button[title="展开右侧检查器"]').click();
          await page.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
        }

        const toggleBtn = page.locator('button[title="打开/关闭内置浏览器 / noVNC"]');
        await toggleBtn.click();

        const browserPane = page.locator('section[aria-label="内置浏览器"]');
        await browserPane.waitFor({ state: "visible", timeout: 5_000 });

        const closeBtn = browserPane.getByRole("button", { name: /关闭内置浏览器/ });
        await closeBtn.waitFor({ state: "visible", timeout: 3_000 });
        const closeBtnAria = await closeBtn.getAttribute("aria-label");
        const closeBtnTitle = await closeBtn.getAttribute("title");
        if (closeBtnAria !== "关闭内置浏览器" || closeBtnTitle !== "关闭内置浏览器") {
          throw new Error(
            `Built-in Browser 关闭按钮缺少规范无障碍名称/title: aria=${closeBtnAria}, title=${closeBtnTitle}`
          );
        }

        const addressInput = browserPane.getByRole("textbox", { name: /浏览器地址/ });
        await addressInput.waitFor({ state: "visible", timeout: 3_000 });
        if ((await addressInput.getAttribute("type")) !== "url") {
          throw new Error("Built-in Browser 地址栏 input type 应为 url");
        }
        if ((await addressInput.getAttribute("aria-label")) !== "浏览器地址") {
          throw new Error("Built-in Browser 地址栏缺少 aria-label=\"Browser address\"");
        }
        const addressLabelInfo = await browserPane.evaluate((pane) => {
          const input = pane.querySelector('input[aria-label="浏览器地址"]');
          const id = input?.getAttribute("id") || "";
          const label = id ? pane.querySelector(`label[for="${id}"]`) : null;
          return {
            id,
            labelText: label?.textContent?.trim() ?? null,
            ariaInvalid: input?.getAttribute("aria-invalid") ?? null
          };
        });
        if (!addressLabelInfo.id || addressLabelInfo.labelText !== "浏览器地址" || addressLabelInfo.ariaInvalid !== "false") {
          throw new Error(`Built-in Browser 地址栏显式 label 或初始校验属性异常: ${JSON.stringify(addressLabelInfo)}`);
        }
        if ((await addressInput.inputValue()) !== "") {
          throw new Error(`Built-in Browser 首次打开地址栏应为空态，实际值: ${await addressInput.inputValue()}`);
        }

        // Issue #59：首次打开空态不应挂载 iframe 也不应自动请求 example.com
        await page.waitForTimeout(200);
        if (exampleRequestCount > 0) {
          throw new Error(`Built-in Browser 空态自动发起了 ${exampleRequestCount} 次外网 example.com 请求`);
        }
        if ((await browserPane.locator("iframe").count()) !== 0) {
          throw new Error("Built-in Browser 空态不应提前挂载 iframe");
        }
        const emptyState = browserPane.locator('[data-testid="browser-empty-state"]');
        await emptyState.waitFor({ state: "visible", timeout: 3_000 });
        const emptyStateText = (await emptyState.textContent()) ?? "";
        if (emptyStateText.includes("在上方地址栏输入") || emptyStateText.includes("已保护宿主会话与 Cookie")) {
          throw new Error(`Built-in Browser 空态仍存在教学或安全营销文案: ${emptyStateText}`);
        }
        await browserPane.locator('button[data-browser-preset="http://127.0.0.1:3000"]').waitFor({
          state: "visible",
          timeout: 3_000
        });

        const reloadBtn = browserPane.locator('button[aria-label="刷新页面"]');
        const clearBtn = browserPane.locator('button[aria-label="返回起始页"]');
        await reloadBtn.waitFor({ state: "visible", timeout: 3_000 });
        await clearBtn.waitFor({ state: "visible", timeout: 3_000 });
        if (!(await reloadBtn.isDisabled()) || !(await clearBtn.isDisabled())) {
          throw new Error("Built-in Browser 空态下刷新/返回空态按钮应为禁用状态");
        }

        const lightEmptyStyle = await browserPane.evaluate((pane) => {
          const vp = pane.querySelector('[data-testid="browser-viewport-container"]');
          const cs = vp ? getComputedStyle(vp) : null;
          return {
            hasBgWhiteClass: Boolean(pane.querySelector(".bg-white")),
            viewportBg: cs?.backgroundColor ?? null,
            colorScheme: cs?.colorScheme ?? null
          };
        });
        if (
          lightEmptyStyle.hasBgWhiteClass ||
          lightEmptyStyle.viewportBg !== "rgb(250, 249, 245)" ||
          lightEmptyStyle.colorScheme !== "light"
        ) {
          throw new Error(`Built-in Browser 浅色空态材质或 colorScheme 异常: ${JSON.stringify(lightEmptyStyle)}`);
        }

        const paneUnlabeledButtons = await browserPane.evaluate((pane) =>
          Array.from(pane.querySelectorAll("button"))
            .filter((btn) => {
              const rect = btn.getBoundingClientRect();
              if (rect.width === 0 || rect.height === 0) return false;
              const text = (btn.textContent || "").trim();
              const aria = (btn.getAttribute("aria-label") || "").trim();
              const title = (btn.getAttribute("title") || "").trim();
              return !text && !aria && !title;
            })
            .map((btn) => btn.outerHTML)
        );
        if (paneUnlabeledButtons.length > 0) {
          throw new Error(`Built-in Browser 面板存在无标签按钮: ${JSON.stringify(paneUnlabeledButtons)}`);
        }

        // 验证非法协议提交时触发无障碍错误关联，随后恢复正常导航
        await addressInput.fill("javascript:alert(1)");
        await browserPane.getByRole("button", { name: "前往", exact: true }).click();
        const alertEl = browserPane.getByRole("alert");
        await alertEl.waitFor({ state: "visible", timeout: 3_000 });
        const invalidDescribedBy = await addressInput.getAttribute("aria-describedby");
        const alertId = await alertEl.getAttribute("id");
        if ((await addressInput.getAttribute("aria-invalid")) !== "true" || !alertId || invalidDescribedBy !== alertId) {
          throw new Error(`Built-in Browser 非法 URL 错误无障碍关联异常: invalid=${await addressInput.getAttribute("aria-invalid")}, describedBy=${invalidDescribedBy}, alertId=${alertId}`);
        }
        if ((await browserPane.locator("iframe").count()) !== 0) {
          throw new Error("Built-in Browser 拦截非法协议后不应挂载 iframe");
        }

        // 导航到与工作台同源的探测页面，验证无 allow-same-origin 时确实无法访问宿主 DOM 或移除自身 sandbox
        await addressInput.fill(probeUrl);
        if ((await addressInput.getAttribute("aria-invalid")) !== "false") {
          throw new Error("Built-in Browser 重新输入合法 URL 后应清除 aria-invalid");
        }
        await browserPane.getByRole("button", { name: "前往", exact: true }).click();
        const iframe = browserPane.locator('iframe[title="内置浏览器"]');
        await iframe.waitFor({ state: "visible", timeout: 5_000 });
        const sandboxTokens = ((await iframe.getAttribute("sandbox")) || "")
          .split(/\s+/)
          .filter(Boolean);
        if (
          !sandboxTokens.includes("allow-scripts") ||
          !sandboxTokens.includes("allow-forms") ||
          sandboxTokens.includes("allow-same-origin")
        ) {
          throw new Error(`Built-in Browser iframe sandbox 存在不安全组合或缺失必要能力: ${JSON.stringify(sandboxTokens)}`);
        }
        await page.waitForFunction(
          (expected) =>
            document.querySelector('section[aria-label="内置浏览器"] iframe')?.getAttribute("src") === expected,
          probeUrl,
          { timeout: 5_000 }
        );
        const probeResultLocator = page
          .frameLocator('section[aria-label="内置浏览器"] iframe')
          .locator("#probe-result");
        await probeResultLocator.waitFor({ state: "visible", timeout: 8_000 });
        const probeText = ((await probeResultLocator.textContent()) || "").trim();
        if (probeText !== "origin=null;parentBlocked=true;frameElementBlocked=true") {
          throw new Error(`Built-in Browser 同源沙箱隔离未生效: "${probeText}"`);
        }

        // 校验刷新（Reload）功能可重新加载页面
        const hitsBeforeReload = probeHitCount;
        await reloadBtn.click();
        await page.waitForFunction(
          () => {
            const iframeEl = document.querySelector('section[aria-label="内置浏览器"] iframe');
            return Boolean(iframeEl);
          },
          undefined,
          { timeout: 5_000 }
        );
        await probeResultLocator.waitFor({ state: "visible", timeout: 8_000 });
        if (probeHitCount <= hitsBeforeReload) {
          throw new Error(`Built-in Browser 刷新按钮未触发重新加载 (${hitsBeforeReload} -> ${probeHitCount})`);
        }

        const telemetry = await collectDomTelemetry(page);
        if (telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`Built-in Browser 打开时存在无标签按钮: ${JSON.stringify(telemetry.unlabeledVisibleButtonsSample)}`);
        }
        if (telemetry.horizontalOverflowPx > 0 || !telemetry.composerVisible || !telemetry.composerUnobstructed) {
          throw new Error(`Built-in Browser 打开时页面布局异常: ${JSON.stringify(telemetry)}`);
        }
        const screenshot = await snap(page, "10c-builtin-browser-pane.png");

        // 切换深色主题验证 iframe colorScheme 跟随、返回空态与无纯白块材质一致性
        await setWorkbenchTheme(page, "dark");
        await page.waitForTimeout(200);
        const darkLoadedCheck = await browserPane.evaluate((pane) => {
          const iframeEl = pane.querySelector("iframe");
          const cs = iframeEl ? getComputedStyle(iframeEl) : null;
          return {
            hasBgWhiteClass: Boolean(pane.querySelector(".bg-white")),
            iframeBg: cs?.backgroundColor ?? null,
            iframeColorScheme: cs?.colorScheme ?? null
          };
        });
        if (
          darkLoadedCheck.hasBgWhiteClass ||
          darkLoadedCheck.iframeBg !== "rgb(28, 27, 25)" ||
          darkLoadedCheck.iframeColorScheme !== "dark"
        ) {
          throw new Error(`Built-in Browser 深色主题 iframe 样式异常: ${JSON.stringify(darkLoadedCheck)}`);
        }

        await clearBtn.click();
        await emptyState.waitFor({ state: "visible", timeout: 3_000 });
        if ((await browserPane.locator("iframe").count()) !== 0 || (await addressInput.inputValue()) !== "") {
          throw new Error("Built-in Browser 点击返回空态后未卸载 iframe 或清空地址栏");
        }
        const darkEmptyStyle = await browserPane.evaluate((pane) => {
          const vp = pane.querySelector('[data-testid="browser-viewport-container"]');
          const cs = vp ? getComputedStyle(vp) : null;
          return {
            hasBgWhiteClass: Boolean(pane.querySelector(".bg-white")),
            viewportBg: cs?.backgroundColor ?? null,
            colorScheme: cs?.colorScheme ?? null
          };
        });
        if (
          darkEmptyStyle.hasBgWhiteClass ||
          darkEmptyStyle.viewportBg !== "rgb(28, 27, 25)" ||
          darkEmptyStyle.colorScheme !== "dark"
        ) {
          throw new Error(`Built-in Browser 深色空态材质或 colorScheme 异常: ${JSON.stringify(darkEmptyStyle)}`);
        }

        const darkTelemetry = await collectDomTelemetry(page);
        if (!darkTelemetry.darkTheme || darkTelemetry.unlabeledVisibleButtonsCount > 0 || darkTelemetry.horizontalOverflowPx > 0) {
          throw new Error(`Built-in Browser 深色主题遥测异常: ${JSON.stringify(darkTelemetry)}`);
        }
        const darkScreenshot = await snap(page, "10d-builtin-browser-dark.png");
        await setWorkbenchTheme(page, "light");
        await page.waitForTimeout(150);

        // 1024x768 紧凑视口下打开 Built-in Browser 不应溢出或遮挡 Composer
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.waitForTimeout(250);
        const compactTelemetry = await collectDomTelemetry(page);
        if (
          compactTelemetry.unlabeledVisibleButtonsCount > 0 ||
          compactTelemetry.horizontalOverflowPx > 0 ||
          !compactTelemetry.composerVisible ||
          !compactTelemetry.composerUnobstructed
        ) {
          throw new Error(`Built-in Browser 1024x768 紧凑布局异常: ${JSON.stringify(compactTelemetry)}`);
        }
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(150);

        await closeBtn.click();
        await browserPane.waitFor({ state: "hidden", timeout: 3_000 });

        return {
          screenshot,
          darkScreenshot,
          telemetry,
          darkTelemetry,
          compactTelemetry,
          lightEmptyStyle,
          darkLoadedCheck,
          darkEmptyStyle,
          exampleRequestCount,
          probeHitCount,
          sandboxTokens,
          probeText
        };
      } finally {
        page.off("request", onExampleRequest);
        await page.unroute(exampleMatcher, exampleHandler).catch(() => {});
        await page.unroute(probeUrl, probeHandler).catch(() => {});
      }
    });

    // 10d. 沙箱遇验证码/登录时人工接管自动展示、无 VNC 退路、桌面切换与完成交还/取消流程（Issue #166）
    await runScenario(scenarios, "10d-human-takeover-flow", async () => {
      const rpc10d = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };
      const beforeSessions = await rpc10d("session.list", {}, "10d-before-list");
      const beforeSessionIds = new Set((beforeSessions || []).map((s) => s.id));
      const prevSessionId = await page.evaluate(() => {
        try {
          const raw = window.localStorage.getItem("tracking-harness:ui-prefs");
          return raw ? JSON.parse(raw).activeSessionId || null : null;
        } catch {
          return null;
        }
      });

      const resumePayloads = [];
      const onTakeoverRequest = (req) => {
        if (req.url().endsWith("/rpc") && req.postData()?.includes("session.resumeTakeover")) {
          try {
            const parsed = JSON.parse(req.postData() || "{}");
            resumePayloads.push(parsed.params ?? null);
          } catch {
            // 忽略非 JSON
          }
        }
      };
      page.on("request", onTakeoverRequest);

      try {
        if (!(await page.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await page.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        if (!(await page.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          await page.locator('button[title="展开右侧检查器"]').click();
          await page.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
        }

        const browserPane = page.locator('[data-testid="browser-takeover-pane"]');
        if (await browserPane.isVisible().catch(() => false)) {
          await page.locator('button[title="打开/关闭内置浏览器 / noVNC"]').click();
          await browserPane.waitFor({ state: "hidden", timeout: 3_000 });
        }

        const sidebar10d = page.locator('aside[aria-label="左侧导航栏"]');
        await sidebar10d.getByRole("button", { name: "新建对话", exact: true }).click();
        await page.waitForTimeout(200);

        // 1. 触发验证码接管：面板在原本关闭状态下必须自动弹出
        await sendPrompt(page, "[takeover] Verify captcha takeover handoff");
        await page
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });

        const reasonText = (await page.locator('[data-testid="takeover-reason-badge"]').textContent())?.trim();
        const urlText = (await page.locator('[data-testid="takeover-target-url"]').textContent())?.trim();
        if (reasonText !== "验证码" || urlText !== "https://example.com/login") {
          throw new Error(`人工接管上下文展示异常: reason=${reasonText}, url=${urlText}`);
        }
        if ((await page.locator('[data-testid="browser-empty-state"]').count()) > 0) {
          throw new Error("人工接管态下不得回退为内置浏览器普通空态");
        }
        if ((await page.locator('form[aria-label="浏览器导航栏"]').count()) > 0) {
          throw new Error("人工接管态下不得展示普通地址导航栏");
        }
        await page.locator('[data-testid="takeover-fallback-view"]').waitFor({ state: "visible", timeout: 5_000 });
        const guidanceText = (await page.locator('[data-testid="takeover-fallback-guidance"]').textContent())?.trim() || "";
        if (!guidanceText.includes("验证码")) {
          throw new Error(`无 VNC 退路缺少中文验证码原因: ${guidanceText}`);
        }
        if (guidanceText.includes("请按以下步骤接管") || guidanceText.includes("交还继续") || guidanceText.includes("Agent")) {
          throw new Error(`人工接管回退卡片仍重复教学或旧文案 (#399): ${guidanceText}`);
        }
        const takeoverPaneText = (await page.locator('[data-testid="browser-takeover-pane"]').textContent()) ?? "";
        if (takeoverPaneText.includes("Agent") || takeoverPaneText.includes("沙箱桌面")) {
          throw new Error(`人工接管面板仍出现「Agent」或「沙箱桌面」(#399): ${takeoverPaneText}`);
        }
        if (
          (await page.locator('[data-testid="inspector-takeover-alert"]').count()) > 0 ||
          (await page.locator('[data-testid="inspector-reopen-takeover-btn"]').count()) > 0
        ) {
          throw new Error("接管面板已打开时，右侧检查器不得再渲染重复接管提示或重开按钮");
        }

        // 2. 验证「浏览器画面」与「沙箱桌面」选项卡切换对等
        await page.locator('[data-testid="takeover-surface-desktop"]').click();
        const surfaceDesktop = await page
          .locator('[data-testid="browser-viewport-container"]')
          .getAttribute("data-takeover-surface");
        if (surfaceDesktop !== "desktop") {
          throw new Error(`切换沙箱桌面选项卡失败: data-takeover-surface=${surfaceDesktop}`);
        }
        await page.locator('[data-testid="takeover-surface-browser"]').click();
        const surfaceBrowser = await page
          .locator('[data-testid="browser-viewport-container"]')
          .getAttribute("data-takeover-surface");
        if (surfaceBrowser !== "browser") {
          throw new Error(`切回浏览器画面选项卡失败: data-takeover-surface=${surfaceBrowser}`);
        }

        // 3. 采集浅色与深色 After 截图并验证 DOM 遥测
        const telemetry = await collectDomTelemetry(page);
        if (telemetry.unlabeledVisibleButtonsCount > 0 || telemetry.horizontalOverflowPx > 0 || !telemetry.composerVisible) {
          throw new Error(`人工接管浅色态遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const screenshot = await snap(page, "10d-human-takeover-pane.png");

        await setWorkbenchTheme(page, "dark");
        await page.waitForTimeout(200);
        const darkTelemetry = await collectDomTelemetry(page);
        if (!darkTelemetry.darkTheme || darkTelemetry.unlabeledVisibleButtonsCount > 0 || darkTelemetry.horizontalOverflowPx > 0) {
          throw new Error(`人工接管深色态遥测异常: ${JSON.stringify(darkTelemetry)}`);
        }
        const darkScreenshot = await snap(page, "10d-human-takeover-dark.png");
        await setWorkbenchTheme(page, "light");
        await page.waitForTimeout(150);

        // 4. 点击右上角收起面板不得结束接管，并可通过输入框提示或右侧检查器单入口重开
        const closeTakeoverPaneBtn = page.locator('[data-testid="takeover-close-pane-btn"]');
        await closeTakeoverPaneBtn.click();
        await browserPane.waitFor({ state: "hidden", timeout: 3_000 });
        if (resumePayloads.length !== 0) {
          throw new Error(`仅收起接管面板不应发送 session.resumeTakeover: ${JSON.stringify(resumePayloads)}`);
        }
        const inspectorReopenBtn = page.locator('[data-testid="inspector-reopen-takeover-btn"]');
        await inspectorReopenBtn.waitFor({ state: "visible", timeout: 5_000 });
        if ((await inspectorReopenBtn.textContent())?.trim() !== "打开接管画面") {
          throw new Error(`收起接管面板后检查器重开按钮文案异常: ${await inspectorReopenBtn.textContent()}`);
        }
        if (
          (await page.locator('[data-testid="inspector-takeover-alert"]').count()) > 0 ||
          (await page.locator('[data-testid="inspector-desktop-takeover-btn"]').count()) > 0
        ) {
          throw new Error("收起接管面板后检查器不得再渲染多按钮接管提示卡");
        }
        await page.locator('[data-testid="composer-interrupt-guard"]').waitFor({ state: "visible", timeout: 5_000 });
        await page.locator('[data-testid="composer-reopen-takeover-btn"]').click();
        await page
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 5_000 });

        // 5. 点击「我已完成，交还 Agent」完成接管，自动收起面板并恢复空闲
        await page.locator('[data-testid="takeover-complete-btn"]').click();
        await page.waitForFunction(
          () => !document.querySelector('[data-testid="composer-interrupt-guard"]'),
          undefined,
          { timeout: 15_000 }
        );
        await browserPane.waitFor({ state: "hidden", timeout: 5_000 });
        if ((await page.locator('[data-testid="inspector-desktop-takeover-btn"]').count()) > 0) {
          throw new Error("非接管态恢复空闲后，右侧检查器不得常驻「接手沙箱桌面」按钮");
        }
        if (resumePayloads.length !== 1 || resumePayloads[0]?.resolution !== "resumed") {
          throw new Error(`交还 Agent 参数异常: ${JSON.stringify(resumePayloads)}`);
        }

        // 6. 触发登录接管并测试「取消接管」
        await sendPrompt(page, "[takeover:login] Verify login takeover cancel");
        await page
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        const loginReason = (await page.locator('[data-testid="takeover-reason-badge"]').textContent())?.trim();
        const loginUrl = (await page.locator('[data-testid="takeover-target-url"]').textContent())?.trim();
        if (loginReason !== "登录" || loginUrl !== "https://example.com/signin") {
          throw new Error(`登录接管上下文异常: reason=${loginReason}, url=${loginUrl}`);
        }
        await page.locator('[data-testid="takeover-cancel-btn"]').click();
        await page.waitForFunction(
          () => !document.querySelector('[data-testid="composer-interrupt-guard"]'),
          undefined,
          { timeout: 15_000 }
        );
        await browserPane.waitFor({ state: "hidden", timeout: 5_000 });
        if (resumePayloads.length !== 2 || resumePayloads[1]?.resolution !== "aborted") {
          throw new Error(`取消接管参数异常: ${JSON.stringify(resumePayloads)}`);
        }

        return {
          screenshot,
          darkScreenshot,
          telemetry,
          darkTelemetry,
          reasonText,
          urlText,
          loginReason,
          loginUrl,
          resumePayloads
        };
      } finally {
        page.off("request", onTakeoverRequest);
        try {
          if (await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => false)) {
          }
          await page.setViewportSize({ width: 1440, height: 900 });
          const browserPane = page.locator('[data-testid="browser-takeover-pane"]');
          if (await browserPane.isVisible().catch(() => false)) {
            await page.locator('button[title="打开/关闭内置浏览器 / noVNC"]').click().catch(() => {});
            await browserPane.waitFor({ state: "hidden", timeout: 3_000 }).catch(() => {});
          }
          if (prevSessionId) {
            const prevItem = page.locator(`aside[aria-label="左侧导航栏"] [data-session-id="${prevSessionId}"]`);
            if (await prevItem.isVisible().catch(() => false)) {
              await prevItem.click();
              await page.waitForTimeout(300);
            }
          }
          const afterSessions = await rpc10d("session.list", {}, "10d-after-list").catch(() => []);
          for (const item of afterSessions || []) {
            if (!beforeSessionIds.has(item.id) && item.id !== prevSessionId) {
              await rpc10d("session.delete", { sessionId: item.id }, `10d-del-${item.id}`).catch(() => {});
            }
          }
        } catch {
          // 忽略场景收尾还原中的非致命异常
        }
      }
    });

    // 10e. 分屏与紧凑屏下 + 菜单 Connectors/Plugins 级联子菜单零裁切与完整键盘导航（Issue #52）
    await runScenario(scenarios, "10e-plus-submenu-split-and-kbd", async () => {
      const rpcCall = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const origSettings = await rpcCall("settings.get", {}, "plus-52-orig");
      const origPlugins = origSettings?.plugins ?? [];

      const assertSubmenuBounds = async (label, kind) => {
        const check = await page.evaluate((subKind) => {
          const conv = document.querySelector('[data-testid="main-conversation-column"]');
          const mainMenu = document.querySelector('[data-testid="composer-plus-menu"]');
          const subMenu = document.querySelector(`[data-testid="composer-plus-submenu-${subKind}"]`);
          const composer = document.querySelector('[data-testid="composer-capsule"]');
          const textarea = document.querySelector('[data-testid="composer-input"]');
          const sendBtn = document.querySelector('button[aria-label="发送消息"]');
          if (!conv || !mainMenu || !subMenu || !composer) {
            return {
              found: false,
              hasConv: Boolean(conv),
              hasMain: Boolean(mainMenu),
              hasSub: Boolean(subMenu),
              hasComposer: Boolean(composer)
            };
          }

          const convRect = conv.getBoundingClientRect();
          const mainRect = mainMenu.getBoundingClientRect();
          const subRect = subMenu.getBoundingClientRect();
          const composerRect = composer.getBoundingClientRect();
          const textareaRect = textarea ? textarea.getBoundingClientRect() : null;
          const sendRect = sendBtn ? sendBtn.getBoundingClientRect() : null;
          const hitInput = textareaRect
            ? document.elementFromPoint(textareaRect.left + 20, textareaRect.top + textareaRect.height / 2)
            : null;
          const hitSend = sendRect
            ? document.elementFromPoint(sendRect.left + sendRect.width / 2, sendRect.top + sendRect.height / 2)
            : null;
          const vw = window.innerWidth;
          const vh = window.innerHeight;

          const clippingAncestors = [];
          let cur = subMenu.parentElement;
          while (cur && cur !== document.documentElement) {
            const st = getComputedStyle(cur);
            if (["hidden", "clip"].includes(st.overflow) || ["hidden", "clip"].includes(st.overflowX) || ["hidden", "clip"].includes(st.overflowY)) {
              const r = cur.getBoundingClientRect();
              if (
                subRect.left < r.left - 0.5 ||
                subRect.right > r.right + 0.5 ||
                subRect.top < r.top - 0.5 ||
                subRect.bottom > r.bottom + 0.5
              ) {
                clippingAncestors.push({ tag: cur.tagName, testId: cur.getAttribute("data-testid"), rect: r });
              }
            }
            cur = cur.parentElement;
          }

          const items = Array.from(subMenu.querySelectorAll('button[role="menuitem"]')).map((btn) => {
            const r = btn.getBoundingClientRect();
            const spans = Array.from(btn.querySelectorAll("span"));
            const nameSpan = spans[0];
            const statusSpan = spans[spans.length - 1];
            const statusRect = statusSpan ? statusSpan.getBoundingClientRect() : r;
            const hitX = statusRect.left + statusRect.width / 2;
            const hitY = statusRect.top + statusRect.height / 2;
            const hitEl = document.elementFromPoint(hitX, hitY);
            return {
              text: (btn.textContent || "").trim(),
              statusText: (statusSpan?.textContent || "").trim(),
              insideSubMenu:
                r.left >= subRect.left - 0.5 &&
                r.right <= subRect.right + 0.5 &&
                statusRect.right <= subRect.right + 0.5,
              statusClickable: Boolean(hitEl && (btn === hitEl || btn.contains(hitEl))),
              highlighted: btn.getAttribute("data-highlighted") === "true"
            };
          });

          return {
            found: true,
            conversationWidthPx: Math.round(convRect.width),
            mainInConvColumn: conv.contains(mainMenu),
            subInConvColumn: conv.contains(subMenu),
            clippingAncestors,
            mainInViewport:
              mainRect.width > 0 &&
              mainRect.left >= 0 &&
              mainRect.top >= 0 &&
              mainRect.right <= vw + 0.5 &&
              mainRect.bottom <= vh + 0.5,
            subInViewport:
              subRect.width > 0 &&
              subRect.height > 0 &&
              subRect.left >= 0 &&
              subRect.top >= 0 &&
              subRect.right <= vw + 0.5 &&
              subRect.bottom <= vh + 0.5,
            subAboveComposer:
              subRect.bottom <= mainRect.bottom + 0.5 && subRect.bottom <= composerRect.top + 0.5,
            composerInputUnobstructed: Boolean(
              textarea && hitInput && (textarea === hitInput || textarea.contains(hitInput))
            ),
            sendBtnUnobstructed: Boolean(sendBtn && hitSend && (sendBtn === hitSend || sendBtn.contains(hitSend))),
            mainRect: { left: Math.round(mainRect.left), right: Math.round(mainRect.right), top: Math.round(mainRect.top), bottom: Math.round(mainRect.bottom) },
            subRect: { left: Math.round(subRect.left), right: Math.round(subRect.right), top: Math.round(subRect.top), bottom: Math.round(subRect.bottom) },
            composerTop: Math.round(composerRect.top),
            items
          };
        }, kind);

        if (
          !check.found ||
          check.mainInConvColumn ||
          check.subInConvColumn ||
          check.clippingAncestors.length > 0 ||
          !check.mainInViewport ||
          !check.subInViewport ||
          !check.subAboveComposer ||
          !check.composerInputUnobstructed ||
          !check.sendBtnUnobstructed ||
          check.items.length < 2 ||
          check.items.some((item) => !item.insideSubMenu || !item.statusClickable)
        ) {
          throw new Error(`${label} (+ 级联子菜单 ${kind}) 边界或可点击性校验失败: ${JSON.stringify(check)}`);
        }
        return check;
      };

      try {
        await rpcCall(
          "settings.update",
          {
            plugins: [
              { id: "e2e-plg-1", name: "Code Reviewer", description: "Review assistant", enabled: true, skills: [], mcpServerIds: [] },
              { id: "e2e-plg-2", name: "Docs Sync", description: "Sync workspace docs", enabled: false, skills: [], mcpServerIds: [] }
            ]
          },
          "plus-52-seed"
        );

        await page.setViewportSize({ width: 1440, height: 900 });
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator("main").waitFor({ state: "visible", timeout: 10_000 });
        await page.waitForFunction(
          () =>
            document
              .querySelector('[data-testid="context-ring-gauge"]')
              ?.getAttribute("aria-label")
              ?.startsWith("上下文："),
          undefined,
          { timeout: 15_000 }
        );
        await page.waitForTimeout(300);

        if (!(await page.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await page.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        if (!(await page.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          await page.locator('button[title="展开右侧检查器"]').click();
        }

        // A. 1440x900 深色模式 + Diff Review 分屏（主对话栏 < 500px，曾发生右侧硬裁切）
        if (await setWorkbenchTheme(page, "dark", { onlyIfVisible: true }).catch(() => false)) {
          await page.waitForTimeout(200);
        }
        await page.locator('button[title="打开/关闭 Diff 审查"]').click();
        await page.locator('section[aria-label="Diff 审查"]').waitFor({ state: "visible", timeout: 5_000 });
        await page.waitForTimeout(250);

        await page.locator('button[aria-label="添加上下文"]').click();
        const plusMenu = page.locator('[data-testid="composer-plus-menu"]');
        await plusMenu.waitFor({ state: "visible", timeout: 3_000 });
        if ((await plusMenu.getByRole("menuitem", { name: /^连接$/ }).count()) === 0) {
          throw new Error("云端无一键连接时，+ 菜单应保留「连接」入口引导前往设置授权 (#706)");
        }
        await plusMenu.getByRole("menuitem", { name: /插件/ }).click();
        await page.locator('[data-testid="composer-plus-submenu-plugins"]').waitFor({ state: "visible", timeout: 3_000 });
        const diffPlugins = await assertSubmenuBounds("1440-diff-dark-plugins", "plugins");
        if (diffPlugins.conversationWidthPx >= 500) {
          throw new Error(`1440px Diff 分屏下主对话栏应 < 500px 以复现窄栏边界，实际为 ${diffPlugins.conversationWidthPx}px`);
        }
        const diffDarkScreenshot = await snap(page, "10e-plus-connectors-diff-dark.png");
        await page.keyboard.press("Escape");
        await plusMenu.waitFor({ state: "hidden", timeout: 3_000 });
        await page.locator('button[title="打开/关闭 Diff 审查"]').click();
        await setWorkbenchTheme(page, "light");
        await page.waitForTimeout(200);

        // B. 1440x900 浅色模式 + Built-in Browser 与 Artifacts 分屏验证
        await page.locator('button[title="打开/关闭内置浏览器 / noVNC"]').click();
        await page.locator('section[aria-label="内置浏览器"]').waitFor({ state: "visible", timeout: 5_000 });
        await page.waitForTimeout(200);
        await page.locator('button[aria-label="添加上下文"]').click();
        await plusMenu.getByRole("menuitem", { name: /插件/ }).click();
        const browserPlugins = await assertSubmenuBounds("1440-browser-plugins", "plugins");
        await page.keyboard.press("Escape");
        await plusMenu.waitFor({ state: "hidden", timeout: 3_000 });
        await page.locator('section[aria-label="内置浏览器"] button[aria-label="关闭内置浏览器"]').click();

        const artifactPill = page.locator('button[data-pill-kind="artifact"]').first();
        await artifactPill.click();
        await page.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 5_000 });
        await page.waitForTimeout(200);
        await page.locator('button[aria-label="添加上下文"]').click();
        await plusMenu.getByRole("menuitem", { name: /插件/ }).click();
        const artifactPlugins = await assertSubmenuBounds("1440-artifact-plugins", "plugins");
        await page.keyboard.press("Escape");
        await plusMenu.waitFor({ state: "hidden", timeout: 3_000 });
        await page.locator('button[title="关闭产物面板"]').click();

        // C. 1024x768：收起侧边抽屉后，底层 + 菜单恢复交互并保持零裁切。
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.waitForTimeout(300);
        await page.locator('button[title="侧边对话"]').click();
        const sideDrawer = page.locator('aside[aria-label="侧边对话抽屉"]');
        await sideDrawer.waitFor({ state: "visible", timeout: 5_000 });
        await sideDrawer.getByRole("button", { name: "收起侧边对话" }).click();
        await sideDrawer.waitFor({ state: "hidden", timeout: 3_000 });

        await page.locator('button[aria-label="添加上下文"]').click();
        await plusMenu.getByRole("menuitem", { name: /插件/ }).click();
        const compactSidePlugins = await assertSubmenuBounds("1024-plugins", "plugins");
        const compactSideScreenshot = await snap(page, "10f-plus-plugins-1024.png");

        await page.keyboard.press("Escape");
        await plusMenu.waitFor({ state: "hidden", timeout: 3_000 });
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(250);

        // D. 纯键盘导航完整闭环（Web 云端无「添加文件夹」，保留「连接」入口 (#706)，3 次 ArrowDown 直达插件）
        const composerInput = page.locator('[data-testid="composer-input"]');
        await page.locator('button[aria-label="添加上下文"]').click();
        await plusMenu.waitFor({ state: "visible", timeout: 3_000 });
        await composerInput.focus();
        await composerInput.press("ArrowDown");
        await composerInput.press("ArrowDown");
        await composerInput.press("ArrowDown");
        await composerInput.press("ArrowRight");

        const plgSub = page.locator('[data-testid="composer-plus-submenu-plugins"]');
        await plgSub.waitFor({ state: "visible", timeout: 3_000 });
        await composerInput.press("ArrowDown");
        const secondPlg = plgSub.locator('button[role="menuitemcheckbox"]').nth(1);
        if ((await secondPlg.getAttribute("data-highlighted")) !== "true") {
          throw new Error("Plugins 子菜单按 ArrowDown 后第 2 项未获得键盘高亮");
        }
        await composerInput.press("Enter");
        await page.waitForFunction(
          () =>
            document
              .querySelectorAll('[data-testid="composer-plus-submenu-plugins"] button[role="menuitemcheckbox"]')[1]
              ?.getAttribute("aria-checked") === "true",
          undefined,
          { timeout: 5_000 }
        );

        await composerInput.press("ArrowUp");
        if ((await plgSub.locator('button[role="menuitemcheckbox"]').nth(0).getAttribute("data-highlighted")) !== "true") {
          throw new Error("Plugins 子菜单按 ArrowUp 后未回到第 1 项高亮");
        }

        const updatedSettings = await rpcCall("settings.get", {}, "plus-52-verify");
        const toggledPlg = updatedSettings?.plugins?.find((p) => p.id === "e2e-plg-2");
        if (!toggledPlg?.enabled) {
          throw new Error(`键盘 Enter 切换状态未持久化到服务端: ${JSON.stringify({ toggledPlg })}`);
        }

        // D2. 全键盘导航到底部「管理插件」并回车直达 Settings
        await composerInput.press("ArrowDown");
        await composerInput.press("ArrowDown");
        const manageItem = plgSub.getByRole("menuitem", { name: "管理插件", exact: true });
        if ((await manageItem.getAttribute("data-highlighted")) !== "true") {
          throw new Error("Plugins 子菜单按 ArrowDown 到底部 管理插件 时未获得键盘高亮");
        }
        await composerInput.press("Enter");
        const settingsDialog = page.locator('div[role="dialog"][aria-label="设置"]');
        await settingsDialog.waitFor({ state: "visible", timeout: 5_000 });
        await closeAnyModal(page);
        await settingsDialog.waitFor({ state: "hidden", timeout: 3_000 });

        // E. 外部点击收起验证
        await page.locator('button[aria-label="添加上下文"]').click();
        await plusMenu.waitFor({ state: "visible", timeout: 3_000 });
        await page.mouse.click(700, 20);
        await plusMenu.waitFor({ state: "hidden", timeout: 3_000 });

        return {
          screenshot: diffDarkScreenshot,
          compactSideScreenshot,
          diffPlugins,
          browserPlugins,
          artifactPlugins,
          compactSidePlugins
        };
      } finally {
        await rpcCall(
          "settings.update",
          { plugins: origPlugins },
          "plus-52-restore"
        ).catch(() => {});
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 10f. 切换会话时未提交 Diff 批注与待发送附件严格隔离、切回恢复及删除清理（Issue #51）
    await runScenario(scenarios, "10f-session-switch-draft-isolation", async () => {
      const rpcCall = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const ensureDesktopChrome = async () => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(200);
        if (await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => false)) {
          await page.waitForTimeout(150);
        }
        const leftSidebar = page.locator('aside[aria-label="左侧导航栏"]');
        if (!(await leftSidebar.isVisible().catch(() => false))) {
          await page.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
          await leftSidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        const rightInspector = page.locator('aside[aria-label="右侧检查器"]');
        if (!(await rightInspector.isVisible().catch(() => false))) {
          await page.locator('button[title="展开右侧检查器"]').click();
          await rightInspector.waitFor({ state: "visible", timeout: 5_000 });
        }
      };

      let sessionBId = null;
      let sessionBDeleted = false;

      try {
        await ensureDesktopChrome();
        const sidebar = page.locator('aside[aria-label="左侧导航栏"]');
        const diffPane = page.locator('section[aria-label="Diff 审查"]');
        const diffToggle = page.locator('button[title="打开/关闭 Diff 审查"]');
        const attachBar = page.locator('[data-testid="composer-attachments-bar"]');
        const fileInput = page.locator('input[aria-label="上传文件或图片"]');

        const initialSessionInfo = await page.evaluate(() => {
          const rows = Array.from(document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]'));
          const ids = rows.map((el) => el.getAttribute("data-session-id")).filter(Boolean);
          const active = rows.find(
            (el) =>
              el.classList.contains("bg-active") ||
              (el instanceof HTMLElement && el.style.backgroundColor.includes("bg-active"))
          );
          return {
            ids,
            activeId: (active || rows[0])?.getAttribute("data-session-id") ?? null
          };
        });
        const sessionAId = initialSessionInfo.activeId;
        if (!sessionAId) {
          throw new Error("未找到会话 A 的活跃 sessionId");
        }

        // 1) 在会话 A 中打开 Diff Reviewer，添加 1 条未提交行内批注与 1 个待发附件
        if (!(await diffPane.isVisible().catch(() => false))) {
          await diffToggle.click();
          await diffPane.waitFor({ state: "visible", timeout: 5_000 });
        }
        while ((await diffPane.locator('button[title="删除行内批注"]').count()) > 0) {
          await diffPane.locator('button[title="删除行内批注"]').first().click();
        }
        const draftCommentText = "Session A draft comment must not leak to B";
        const firstCodeRow = diffPane.locator('[data-diff-line-kind][data-new-line="1"]').first();
        await firstCodeRow.waitFor({ state: "visible", timeout: 5_000 });
        await firstCodeRow.click();
        const commentInput = diffPane.locator('input[placeholder="添加第 1 行的批注..."]');
        await commentInput.waitFor({ state: "visible", timeout: 3_000 });
        await commentInput.fill(draftCommentText);
        await commentInput.press("Enter");
        await diffPane.locator('button[data-testid="submit-inline-comments"]').waitFor({ state: "visible", timeout: 5_000 });
        await diffPane.locator(`span[data-inline-comment-text]:has-text("${draftCommentText}")`).waitFor({
          state: "visible",
          timeout: 5_000
        });

        const uploadAPromise = page.waitForResponse(
          (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
          { timeout: 10_000 }
        );
        await fileInput.setInputFiles({
          name: "session-a-secret.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("Confidential session A attachment payload")
        });
        const uploadARes = await uploadAPromise;
        if (uploadARes.status() !== 200) {
          throw new Error(`会话 A 上传附件返回 HTTP ${uploadARes.status()}`);
        }
        await attachBar.getByText("session-a-secret.txt", { exact: true }).waitFor({
          state: "visible",
          timeout: 5_000
        });

        const sessionATelemetry = await collectDomTelemetry(page);
        const sessionAScreenshot = await snap(page, "10f-session-a-drafts-light.png");

        // 2) 点击左侧栏 + New 进入未建会话草稿态，先验证 Diff 批注与待发附件彻底隔离且不产生新列表项
        await sidebar.getByRole("button", { name: "新建对话", exact: true }).click();
        await page.waitForFunction(
          (prevCount) => {
            const rows = Array.from(document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]'));
            return (
              rows.length === prevCount &&
              document.querySelectorAll('[data-message-role="user"]').length === 0 &&
              !rows.some(
                (el) =>
                  el.classList.contains("bg-active") ||
                  (el instanceof HTMLElement && el.style.backgroundColor.includes("bg-active"))
              )
            );
          },
          initialSessionInfo.ids.length,
          { timeout: 8_000 }
        );
        await attachBar.waitFor({ state: "hidden", timeout: 5_000 });
        if (!(await diffPane.isVisible().catch(() => false))) {
          await diffToggle.click();
          await diffPane.waitFor({ state: "visible", timeout: 5_000 });
        }
        await diffPane.locator("[data-diff-view]").waitFor({
          state: "detached",
          timeout: 5_000
        });
        const leakedInB = await page.evaluate((forbidden) => ({
          submitBtnCount: document.querySelectorAll('button[data-testid="submit-inline-comments"]').length,
          commentListCount: document.querySelectorAll('[data-inline-comment-list]').length,
          attachmentsBarCount: document.querySelectorAll('[data-testid="composer-attachments-bar"]').length,
          bodyHasForbiddenComment: (document.body.textContent || "").includes(forbidden),
          bodyHasForbiddenFile: (document.body.textContent || "").includes("session-a-secret.txt")
        }), draftCommentText);
        if (
          leakedInB.submitBtnCount !== 0 ||
          leakedInB.commentListCount !== 0 ||
          leakedInB.attachmentsBarCount !== 0 ||
          leakedInB.bodyHasForbiddenComment ||
          leakedInB.bodyHasForbiddenFile
        ) {
          throw new Error(`新建会话草稿态存在来自会话 A 的草稿泄漏: ${JSON.stringify(leakedInB)}`);
        }

        await page.mouse.move(700, 20);
        await page.waitForTimeout(250);
        const sessionBTelemetry = await collectDomTelemetry(page);
        const sessionBScreenshot = await snap(page, "10g-session-b-isolated-light.png");

        // 发送一条轻量消息落库创建会话 B，并等待其成为当前激活会话
        await sendPrompt(page, "Materialize isolated session B");
        await page.locator('[data-message-role="assistant"]').first().waitFor({ state: "visible", timeout: 15_000 });
        await page.waitForFunction(
          (prevCount) =>
            document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === prevCount + 1,
          initialSessionInfo.ids.length,
          { timeout: 8_000 }
        );
        sessionBId = await page.evaluate((oldIds) => {
          const oldSet = new Set(oldIds);
          const rows = Array.from(document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]'));
          const created = rows.find((el) => {
            const id = el.getAttribute("data-session-id");
            return Boolean(id && !oldSet.has(id));
          });
          return created?.getAttribute("data-session-id") ?? null;
        }, initialSessionInfo.ids);
        if (!sessionBId || sessionBId === sessionAId) {
          throw new Error(`未能识别新建会话 B 的 ID: ${JSON.stringify({ sessionAId, sessionBId })}`);
        }
        await page.waitForFunction(
          (targetId) => {
            const row = document.querySelector(`aside[aria-label="左侧导航栏"] [data-session-id="${targetId}"]`);
            return Boolean(
              row &&
                (row.classList.contains("bg-active") ||
                  (row instanceof HTMLElement && row.style.backgroundColor.includes("bg-active")))
            );
          },
          sessionBId,
          { timeout: 8_000 }
        );

        // 在会话 B 上传专属附件，验证与会话 A 互不污染
        const uploadBPromise = page.waitForResponse(
          (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
          { timeout: 10_000 }
        );
        await fileInput.setInputFiles({
          name: "session-b-only.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("Session B isolated attachment")
        });
        const uploadBRes = await uploadBPromise;
        if (uploadBRes.status() !== 200) {
          throw new Error(`会话 B 上传附件返回 HTTP ${uploadBRes.status()}`);
        }
        await attachBar.getByText("session-b-only.txt", { exact: true }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        if ((await attachBar.getByText("session-a-secret.txt", { exact: true }).count()) !== 0) {
          throw new Error("会话 B 的待发附件栏混入了会话 A 的文件");
        }

        // 3) 切回会话 A：先验证待发附件立即恢复，再展开 Diff Reviewer（含 Artifact 的会话切回时默认优先显示 Artifact）验证批注恢复
        await sidebar.locator(`[data-session-id="${sessionAId}"] button`).first().click();
        await page.waitForFunction(
          (targetId) => {
            const row = document.querySelector(`aside[aria-label="左侧导航栏"] [data-session-id="${targetId}"]`);
            return Boolean(
              row &&
                (row.classList.contains("bg-active") ||
                  (row instanceof HTMLElement && row.style.backgroundColor.includes("bg-active")))
            );
          },
          sessionAId,
          { timeout: 8_000 }
        );
        await attachBar.getByText("session-a-secret.txt", { exact: true }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        if ((await attachBar.getByText("session-b-only.txt", { exact: true }).count()) !== 0) {
          throw new Error("切回会话 A 后待发附件栏混入了会话 B 的文件");
        }

        if (!(await diffPane.isVisible().catch(() => false))) {
          await diffToggle.click();
          await diffPane.waitFor({ state: "visible", timeout: 5_000 });
        }
        await diffPane.locator('button[data-testid="submit-inline-comments"]').waitFor({
          state: "visible",
          timeout: 5_000
        });
        await diffPane.locator(`span[data-inline-comment-text]:has-text("${draftCommentText}")`).waitFor({
          state: "visible",
          timeout: 5_000
        });

        // 切深色主题核验恢复态视觉与对比度
        await setWorkbenchTheme(page, "dark");
        await page.waitForTimeout(200);
        const restoredDarkTelemetry = await collectDomTelemetry(page);
        const restoredDarkScreenshot = await snap(page, "10h-session-a-drafts-restored-dark.png");
        await setWorkbenchTheme(page, "light");
        await page.waitForTimeout(150);

        // 4) 切回会话 B 并通过右键菜单删除会话 B，验证自动回退到会话 A 且不泄漏 B 的附件
        await sidebar.locator(`[data-session-id="${sessionBId}"] button`).first().click();
        await attachBar.getByText("session-b-only.txt", { exact: true }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        const rowB = sidebar.locator(`[data-session-id="${sessionBId}"]`);
        await rowB.click({ button: "right" });
        const ctxMenu = page.locator('div[role="menu"][aria-label="上下文菜单"]');
        await ctxMenu.waitFor({ state: "visible", timeout: 5_000 });
        await ctxMenu.getByText("删除", { exact: true }).click();
        const delDialog = page.locator('div[role="dialog"][aria-label="删除对话"]');
        await delDialog.waitFor({ state: "visible", timeout: 5_000 });
        await delDialog.getByRole("button", { name: "确认删除" }).click();
        await sidebar.locator(`[data-session-id="${sessionBId}"]`).waitFor({
          state: "detached",
          timeout: 8_000
        });
        sessionBDeleted = true;

        // 回退到会话 A 后确认仅剩 A 自身草稿
        await attachBar.getByText("session-a-secret.txt", { exact: true }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        if ((await attachBar.getByText("session-b-only.txt", { exact: true }).count()) !== 0) {
          throw new Error("删除会话 B 回退到会话 A 后仍残留会话 B 的附件");
        }

        // 清理会话 A 的临时测试附件与批注，保持后续 Desktop 渲染器校验干净现场
        const removeBtnA = attachBar.locator('button[aria-label="移除附件 session-a-secret.txt"]');
        if (await removeBtnA.isVisible().catch(() => false)) {
          await removeBtnA.click();
        }
        await attachBar.waitFor({ state: "hidden", timeout: 3_000 });
        if (!(await diffPane.isVisible().catch(() => false))) {
          await diffToggle.click();
          await diffPane.waitFor({ state: "visible", timeout: 5_000 });
        }
        while ((await diffPane.locator('button[title="删除行内批注"]').count()) > 0) {
          await diffPane.locator('button[title="删除行内批注"]').first().click();
        }
        await diffToggle.click();
        await diffPane.waitFor({ state: "hidden", timeout: 3_000 });

        return {
          screenshot: sessionBScreenshot,
          sessionAScreenshot,
          restoredDarkScreenshot,
          telemetry: sessionBTelemetry,
          sessionATelemetry,
          restoredDarkTelemetry,
          leakedInB
        };
      } finally {
        if (sessionBId && !sessionBDeleted) {
          await rpcCall("session.delete", { sessionId: sessionBId }, "cleanup-51-session-b").catch(() => {});
        }
        if (await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => false)) {
        }
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 10g. 错误事件双路径展示、失败工具胶囊区分与 sendMessage 附件保护 (#64)
    await runScenario(scenarios, "10g-error-card-and-tool-failure", async () => {
      const rpcCall = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const origSettings = await rpcCall("settings.get", {}, "err64-orig-settings");
      const wsEnv = await rpcCall("workspace.env", {}, "err64-workspace-env");
      const workspaceRoot = String(wsEnv?.activeRoot || wsEnv?.workspaceRoots?.[0] || "");
      const probeFileAbs = workspaceRoot ? path.join(workspaceRoot, "autopilot-e2e-probe-64.txt") : null;

      let testSessionId = null;
      let createdErrProviderId = null;
      let createdErrModelId = null;
      let routeRegistered = false;

      const ensureDensity = async (target) => {
        const mainCol = page.locator('[data-testid="main-conversation-column"]');
        const cur = (await mainCol.getAttribute("data-view-density"))?.trim().toLowerCase() ?? "";
        if (cur === target) return;
        await page.locator('button[title="设置"]').click();
        const dialog = page.locator('div[role="dialog"][aria-label="设置"]');
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByTestId(`view-density-option-${target}`).click();
        await closeAnyModal(page);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });
        const next = (await mainCol.getAttribute("data-view-density"))?.trim().toLowerCase() ?? "";
        if (next !== target) {
          throw new Error(`无法将视图密度切换到 ${target}（当前=${next}）`);
        }
      };

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        if (await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => false)) {
          await page.waitForTimeout(150);
        }
        await ensureDensity("normal");

        // 点击 New 进入空草稿态，发送首条消息后再从 session.list 定位新建测试会话
        const beforeIds = new Set(
          (await rpcCall("session.list", {}, "err64-list-before")).map((s) => s.id)
        );
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.waitForFunction(
          (prevCount) =>
            document.querySelectorAll('[data-message-role="user"]').length === 0 &&
            document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === prevCount,
          beforeIds.size,
          { timeout: 8_000 }
        );

        // 1) 工具调用失败 (isError: true)：先创建普通文件，再尝试把该文件路径当作父目录写入，触发确定性 EEXIST/ENOTDIR 错误
        await sendPrompt(page, "[write:/autopilot-e2e-probe-64.txt] Seed regular file for #64");
        await page
          .locator('[data-message-role="assistant"] [data-pill-kind="diff"]', {
            hasText: "autopilot-e2e-probe-64.txt"
          })
          .first()
          .waitFor({ state: "visible", timeout: 15_000 });
        await page
          .locator('[data-testid="agent-activity-bar"][data-activity-state="complete"]')
          .last()
          .waitFor({ state: "visible", timeout: 15_000 });
        const afterList = await rpcCall("session.list", {}, "err64-list-after");
        const created = afterList.find((s) => !beforeIds.has(s.id));
        testSessionId = created?.id ?? null;
        if (!testSessionId) {
          throw new Error("未能定位 #64 发送首条消息后新建的独立测试会话 ID");
        }

        await sendPrompt(
          page,
          "[write:/autopilot-e2e-probe-64.txt/sub/fail.txt] Trigger deterministic tool failure"
        );
        const errActivityBar = page.locator('[data-testid="agent-activity-bar"][data-activity-error="true"]').first();
        await errActivityBar.waitFor({ state: "visible", timeout: 15_000 });
        if ((await errActivityBar.locator('[data-testid="agent-activity-surfaced-tools"]').count()) !== 0) {
          throw new Error("失败过程默认态不应堆叠红色边框卡片 (#353)");
        }
        await errActivityBar.locator('[data-testid="agent-activity-toggle"]').click();
        const errCapsule = errActivityBar.locator('[data-tool-name="write_file"][data-tool-status="error"]').first();
        await errCapsule.waitFor({ state: "visible", timeout: 15_000 });
        const failedBadgeText = (
          await errCapsule.locator('[data-testid="tool-call-failed-badge"]').textContent()
        )?.trim();
        if (failedBadgeText !== "失败") {
          throw new Error(`失败工具步骤缺少 Failed 状态标识，实际: ${failedBadgeText}`);
        }

        // 展开失败工具步骤，断言错误输出区可见且具备 .slim-scroll
        await errCapsule.locator("button").click();
        const errOutput = errCapsule.locator('[data-testid="tool-call-error-output"]');
        await errOutput.waitFor({ state: "visible", timeout: 5_000 });
        const hasSlimScroll = await errOutput.evaluate((el) => el.classList.contains("slim-scroll"));
        if (!hasSlimScroll) {
          throw new Error("失败工具输出区缺少 .slim-scroll 类");
        }

        // Summary 视图密度下：常规工具步骤隐藏，失败单行过程依然保持可见且可展开查看错误步骤
        await ensureDensity("summary");
        const okCountInSummary = await page
          .locator('[data-tool-name="write_file"][data-tool-status="complete"]')
          .count();
        await errActivityBar.waitFor({ state: "visible", timeout: 5_000 });
        const errToggleSummary = errActivityBar.locator('[data-testid="agent-activity-toggle"]');
        if ((await errToggleSummary.getAttribute("aria-expanded")) !== "true") {
          await errToggleSummary.click();
        }
        const errCountInSummary = await page
          .locator('[data-tool-name="write_file"][data-tool-status="error"]')
          .count();
        if (okCountInSummary !== 0 || errCountInSummary < 1) {
          throw new Error(
            `Summary 视图密度工具可见性异常: ${JSON.stringify({ okCountInSummary, errCountInSummary })}`
          );
        }
        await ensureDensity("normal");

        // 2) 真实后端 error 事件：经中控管理员创建无 apiKey 的组织 Anthropic 模型并发送消息，触发网关缺失 Key -> ENGINE_EXECUTION_ERROR
        const provCreateRes = await fetch(`${controlPlaneUrl}/api/admin/providers`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            name: "Error Probe 64",
            type: "anthropic",
            enabled: true
          })
        });
        if (!provCreateRes.ok) {
          throw new Error(`创建 Error Probe 组织供应商失败: HTTP ${provCreateRes.status}`);
        }
        const createdProv = await provCreateRes.json();
        createdErrProviderId = createdProv.id;

        const modelUpsertRes = await fetch(`${controlPlaneUrl}/api/admin/models`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            providerId: createdErrProviderId,
            modelKey: "claude-err-probe",
            label: "Claude Err Probe",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModelIds: [],
            visibility: "org_all"
          })
        });
        if (!modelUpsertRes.ok) {
          throw new Error(`创建 Error Probe 组织模型失败: HTTP ${modelUpsertRes.status}`);
        }
        const createdModel = await modelUpsertRes.json();
        createdErrModelId = createdModel.id;

        await rpcCall(
          "session.updateMode",
          { sessionId: testSessionId, modelId: createdErrModelId },
          "err64-bind-probe-model"
        );

        await sendPrompt(page, "Trigger real missing API key execution error");
        const errCard = page.locator('[data-testid="session-error-card"]');
        await errCard.waitFor({ state: "visible", timeout: 15_000 });
        const errCardInfo = await errCard.evaluate((el) => ({
          role: el.getAttribute("role"),
          hasCodeBeforeExpand: Boolean(el.querySelector('[data-testid="session-error-code"]')),
          message: el.querySelector('[data-testid="session-error-message"]')?.textContent?.trim() ?? "",
          fullText: el.textContent ?? ""
        }));
        if (
          errCardInfo.role !== "alert" ||
          errCardInfo.hasCodeBeforeExpand ||
          !errCardInfo.message.includes("模型供应商未配置 API Key") ||
          errCardInfo.fullText.includes("ENGINE_EXECUTION_ERROR") ||
          errCardInfo.fullText.includes("MISSING_UPSTREAM_KEY") ||
          errCardInfo.fullText.includes('Provider "')
        ) {
          throw new Error(`SessionErrorCard 主文案应仅展示可读中文并折叠原始报文 (#548): ${JSON.stringify(errCardInfo)}`);
        }
        // 展开「详情」核对原始错误码与上游报文可见，验证后收起保持默认简洁态截图
        const detailToggleBtn = errCard.locator('[data-testid="session-error-detail-toggle"]');
        await detailToggleBtn.click();
        const detailPanel = errCard.locator('[data-testid="session-error-detail"]');
        await detailPanel.waitFor({ state: "visible", timeout: 3_000 });
        const detailText = (await detailPanel.textContent()) ?? "";
        if (!detailText.includes("MISSING_UPSTREAM_KEY") && !detailText.includes("no configured API key")) {
          throw new Error(`SessionErrorCard 详情展开后未包含原始报文 (#548): ${detailText}`);
        }
        await detailToggleBtn.click();
        await detailPanel.waitFor({ state: "hidden", timeout: 3_000 });

        // 重新确保失败过程行与步骤展开便于在双主题截图中同时核验错误细节与会话告警卡片
        if ((await errActivityBar.locator('[data-testid="agent-activity-toggle"]').getAttribute("aria-expanded")) !== "true") {
          await errActivityBar.locator('[data-testid="agent-activity-toggle"]').click();
        }
        if (!(await errOutput.isVisible().catch(() => false))) {
          await errCapsule.locator("button").click();
          await errOutput.waitFor({ state: "visible", timeout: 5_000 });
        }
        await errCard.scrollIntoViewIfNeeded();
        await page.waitForTimeout(200);
        const lightTelemetry = await collectDomTelemetry(page);
        const lightScreenshot = await snap(page, "10g-error-card-light.png");

        // 切到深色模式并核验与截图
        await setWorkbenchTheme(page, "dark");
        await page.waitForTimeout(250);
        const darkTelemetry = await collectDomTelemetry(page);
        if (!darkTelemetry.darkTheme || darkTelemetry.horizontalOverflowPx > 0 || darkTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`深色主题下错误态遥测异常: ${JSON.stringify(darkTelemetry)}`);
        }
        const darkScreenshot = await snap(page, "10h-error-card-dark.png");
        await setWorkbenchTheme(page, "light");
        await page.waitForTimeout(200);

        // 3) 刷新页面回放历史事件，确认 error 卡片与失败过程行均持久可见
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('aside[aria-label="左侧导航栏"] [data-session-id]').first().waitFor({
          state: "visible",
          timeout: 10_000
        });
        const targetRow = page.locator(`aside[aria-label="左侧导航栏"] [data-session-id="${testSessionId}"] button`).first();
        if (await targetRow.isVisible().catch(() => false)) {
          await targetRow.click();
        }
        await errCard.waitFor({ state: "visible", timeout: 10_000 });
        const replayErrBar = page.locator('[data-testid="agent-activity-bar"][data-activity-error="true"]').first();
        await replayErrBar.waitFor({ state: "visible", timeout: 10_000 });
        await replayErrBar.locator('[data-testid="agent-activity-toggle"]').click();
        await replayErrBar.locator('[data-tool-name="write_file"][data-tool-status="error"]').first().waitFor({
          state: "visible",
          timeout: 10_000
        });

        // 4) session.send RPC 失败时保留待发送附件与输入框文字，并展示 SEND_MESSAGE_ERROR
        const fileInput = page.locator('input[type="file"][aria-label="上传文件或图片"]');
        await fileInput.setInputFiles([
          {
            name: "error-retry-spec.txt",
            mimeType: "text/plain",
            buffer: Buffer.from("Retry spec attachment for #64", "utf8")
          }
        ]);
        const attachBar = page.locator('[data-testid="composer-attachments-bar"]');
        await attachBar.waitFor({ state: "visible", timeout: 8_000 });
        await attachBar.getByText("error-retry-spec.txt", { exact: true }).waitFor({
          state: "visible",
          timeout: 5_000
        });

        await page.route("**/rpc", async (route) => {
          const req = route.request();
          let parsed = null;
          try {
            parsed = req.postDataJSON();
          } catch {
            parsed = null;
          }
          if (parsed && parsed.method === "session.send") {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: parsed.id,
                error: { code: -32000, message: "Simulated gateway timeout (504)" }
              })
            });
            return;
          }
          await route.continue();
        });
        routeRegistered = true;

        await sendPrompt(page, "Keep draft and attachment on RPC failure");
        await page.waitForFunction(
          () => {
            const msg = document.querySelector('[data-testid="session-error-message"]')?.textContent?.trim();
            return Boolean(msg?.includes("模型服务响应超时"));
          },
          null,
          { timeout: 10_000 }
        );
        // 展开「详情」核对 SEND_MESSAGE_ERROR 与原始超时报文可见 (#548)
        const sendErrDetailToggle = errCard.locator('[data-testid="session-error-detail-toggle"]');
        await sendErrDetailToggle.click();
        await page.waitForFunction(
          () => {
            const code = document.querySelector('[data-testid="session-error-code"]')?.textContent?.trim();
            const raw = document.querySelector('[data-testid="session-error-raw-message"]')?.textContent?.trim();
            return code === "SEND_MESSAGE_ERROR" && Boolean(raw?.includes("Simulated gateway timeout (504)"));
          },
          null,
          { timeout: 5_000 }
        );
        const composerRetained = await page.evaluate(() => {
          const textarea = document.querySelector('[data-testid="composer-input"]');
          const attachText = document.querySelector('[data-testid="composer-attachments-bar"]')?.textContent ?? "";
          return {
            value: textarea ? (textarea.getAttribute("data-raw-value") ?? "") : null,
            hasAttachment: attachText.includes("error-retry-spec.txt")
          };
        });
        if (
          composerRetained.value !== "Keep draft and attachment on RPC failure" ||
          !composerRetained.hasAttachment
        ) {
          throw new Error(`session.send 失败后未保留输入文本或待发附件: ${JSON.stringify(composerRetained)}`);
        }

        const sendFailTelemetry = await collectDomTelemetry(page);
        return {
          screenshot: lightScreenshot,
          darkScreenshot,
          telemetry: lightTelemetry,
          darkTelemetry,
          sendFailTelemetry,
          errCardInfo,
          composerRetained
        };
      } finally {
        if (routeRegistered) {
          await page.unroute("**/rpc").catch(() => {});
        }
        await page.locator('[data-testid="composer-input"]').fill("").catch(() => {});
        const removeProbeAtt = page.locator('button[aria-label="移除附件 error-retry-spec.txt"]');
        if (await removeProbeAtt.isVisible().catch(() => false)) {
          await removeProbeAtt.click().catch(() => {});
        }
        if (createdErrModelId) {
          await fetch(`${controlPlaneUrl}/api/admin/models/${encodeURIComponent(createdErrModelId)}`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
          }).catch(() => {});
        }
        if (createdErrProviderId) {
          await fetch(`${controlPlaneUrl}/api/admin/providers/${encodeURIComponent(createdErrProviderId)}`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
          }).catch(() => {});
        }
        await rpcCall(
          "settings.update",
          {
            activeModelId: origSettings.activeModelId ?? ""
          },
          "err64-restore-settings"
        ).catch(() => {});
        if (testSessionId) {
          await rpcCall("session.delete", { sessionId: testSessionId }, "err64-delete-session").catch(() => {});
          await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
          await page
            .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
            .first()
            .waitFor({ state: "visible", timeout: 10_000 })
            .catch(() => {});
        }
        if (probeFileAbs && fs.existsSync(probeFileAbs)) {
          fs.rmSync(probeFileAbs, { force: true });
        }
        if (await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => false)) {
        }
        await ensureDensity("normal").catch(() => {});
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 10b. 全局 Toast 安全区停靠与 Composer/Terminal 零重叠回归校验 (#115 Web 端浅/深主题与 1024px)
    await runScenario(scenarios, "10b-web-toast-safe-area", async () => {
      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        if (await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => false)) {
          await page.waitForTimeout(150);
        }

        // 展开内置终端，验证 Toast 既不压盖 ComposerDock 底部模型选择器也不与 TerminalPane 重叠
        if (!(await page.locator('section[aria-label="终端"]').isVisible().catch(() => false))) {
          await page.keyboard.press("Control+`");
          await page.locator('section[aria-label="终端"]').waitFor({ state: "visible", timeout: 5_000 });
        }

        const triggerCopyToast = async () => {
          const input = page.getByTestId("composer-input");
          await input.click();
          await input.fill("Toast safe area regression check");
          await input.press("Control+a");
          await input.click({ button: "right" });
          const menu = page.locator('div[role="menu"][aria-label="上下文菜单"]');
          await menu.waitFor({ state: "visible", timeout: 5_000 });
          await menu.locator('button[role="menuitem"]', { hasText: "复制" }).first().click();
        };

        await triggerCopyToast();
        const light1440Check = await assertToastSafeArea(page, "10b-web-toast-light-1440");
        const lightTelemetry = await collectDomTelemetry(page);
        const screenshot = await snap(page, "10b-web-toast-safe-area-light.png");

        // 切深色主题校验对比度与零重叠
        await setWorkbenchTheme(page, "dark");
        await page.waitForTimeout(150);
        await triggerCopyToast();
        const dark1440Check = await assertToastSafeArea(page, "10b-web-toast-dark-1440");

        // 切 1024x768 紧凑视口校验
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.waitForTimeout(250);
        await triggerCopyToast();
        const compact1024Check = await assertToastSafeArea(page, "10b-web-toast-compact-1024");
        const compactTelemetry = await collectDomTelemetry(page);

        return {
          screenshot,
          telemetry: lightTelemetry,
          compactTelemetry,
          light1440Check,
          dark1440Check,
          compact1024Check
        };
      } finally {
        await page.getByTestId("composer-input").fill("").catch(() => {});
        const closeTermBtn = page.locator('section[aria-label="终端"] button[title="关闭终端"], section[aria-label="终端"] button[aria-label="关闭终端"]');
        if (await closeTermBtn.first().isVisible().catch(() => false)) {
          await closeTermBtn.first().click().catch(() => {});
        } else if (await page.locator('section[aria-label="终端"]').isVisible().catch(() => false)) {
          await page.keyboard.press("Control+`").catch(() => {});
        }
        if (await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => false)) {
        }
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 10c. 会话导出（Markdown/JSON）、自动归档策略配置与企业合规临时会话 (#107)
    await runScenario(scenarios, "10c-web-export-auto-archive-ephemeral", async () => {
      const rpcCall = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const expandSidebarIfNeeded = async () => {
        await page
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 10_000 });
        const sidebar = page.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          await page.locator('button[aria-label="展开左侧导航栏"]').click();
          await sidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        return sidebar;
      };

      const origSettings = await rpcCall("settings.get", {}, "10c-orig-settings");
      const origAutoArchivePolicy = origSettings?.autoArchivePolicy ?? {
        enabled: false,
        inactiveDays: 30,
        skipPinned: true
      };

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await expandSidebarIfNeeded();
        if (await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => false)) {
          await page.waitForTimeout(150);
        }

        // 1) 自动归档策略配置（默认折叠 + 展开配置 + 浅/深色主题校验与截图，#556）
        await page.locator('button[title="设置"]').click();
        const settingsDialog = page.locator('div[role="dialog"][aria-label="设置"]');
        await settingsDialog.waitFor({ state: "visible", timeout: 8_000 });
        await settingsDialog.getByTestId("settings-nav-session").click();
        const autoArchiveSection = settingsDialog.getByTestId("settings-auto-archive-section");
        await autoArchiveSection.scrollIntoViewIfNeeded();
        await autoArchiveSection.waitFor({ state: "visible", timeout: 5_000 });
        const autoArchiveToggle = autoArchiveSection.getByTestId("settings-auto-archive-toggle");
        if ((await autoArchiveToggle.getAttribute("aria-expanded")) !== "true") {
          await autoArchiveToggle.click();
        }

        const daysInput = autoArchiveSection.getByTestId("auto-archive-days-input");
        const enabledToggle = autoArchiveSection.getByTestId("auto-archive-enabled-toggle");
        if (!(await enabledToggle.isChecked())) {
          await enabledToggle.check();
        }
        await daysInput.fill("14");
        await autoArchiveSection.getByTestId("save-auto-archive-btn").click();
        await autoArchiveSection.getByTestId("auto-archive-feedback").waitFor({ state: "visible", timeout: 8_000 });

        const autoArchiveLightScreenshot = await snap(
          page,
          "10c-web-auto-archive-settings-light.png"
        );

        await closeAnyModal(page);
        await setWorkbenchTheme(page, "dark");
        await page.waitForTimeout(150);
        await page.locator('button[title="设置"]').click();
        await settingsDialog.waitFor({ state: "visible", timeout: 8_000 });
        await settingsDialog.getByTestId("settings-nav-session").click();
        await autoArchiveSection.scrollIntoViewIfNeeded();
        await autoArchiveSection.waitFor({ state: "visible", timeout: 5_000 });
        const autoArchiveDarkScreenshot = await snap(
          page,
          "10c-web-auto-archive-settings-dark.png"
        );
        await closeAnyModal(page);
        await setWorkbenchTheme(page, "light");
        await page.waitForTimeout(150);

        // 2) 新建企业合规临时会话 -> 欢迎态校验 -> 发送对话 -> 导出 -> 重载隔离验证
        const sidebar = await expandSidebarIfNeeded();
        const beforeList = await rpcCall("session.list", {}, "10c-before-list");
        if (!Array.isArray(beforeList)) {
          throw new Error(`10c session.list 返回非数组: ${JSON.stringify(beforeList)}`);
        }

        if ((await sidebar.getByTestId("sidebar-new-ephemeral-session-btn").count()) !== 0) {
          throw new Error("10c 云端模式下顶栏「新建对话」旁不应常驻「新建临时会话」(#383)");
        }
        await sidebar
          .locator('[data-testid="sidebar-cloud-chats-section"]')
          .getByText("聊天", { exact: true })
          .click({ button: "right" });
        const ephMenu10c = page.locator('div[role="menu"][aria-label="上下文菜单"]');
        await ephMenu10c.waitFor({ state: "visible", timeout: 5_000 });
        await ephMenu10c.getByText("新建临时会话", { exact: true }).click();
        await page.getByTestId("ephemeral-session-welcome-banner").waitFor({
          state: "visible",
          timeout: 8_000
        });
        await page.getByTestId("ephemeral-session-badge").waitFor({
          state: "visible",
          timeout: 5_000
        });

        const welcomeTelemetry = await collectDomTelemetry(page);
        const ephemeralWelcomeScreenshot = await snap(
          page,
          "10c-web-ephemeral-session-welcome.png"
        );

        const uniqueProbe = `EphemeralE2EProbe107_${Date.now()}`;
        await sendPrompt(page, `${uniqueProbe} 请简短确认收到临时对话请求`);
        await page
          .locator('[data-message-role="assistant"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        await page.getByTestId("close-ephemeral-session-btn").waitFor({
          state: "visible",
          timeout: 8_000
        });

        const shareBtnCount = await page.getByTestId("header-share-session-btn").count();
        if (shareBtnCount !== 0) {
          throw new Error(`10c 临时会话顶栏不应渲染组织内分享按钮, count=${shareBtnCount}`);
        }

        const duringList = await rpcCall("session.list", {}, "10c-during-list");
        if (!Array.isArray(duringList) || duringList.length !== beforeList.length) {
          throw new Error(
            `10c 临时会话不应出现在 session.list: before=${beforeList.length}, during=${Array.isArray(duringList) ? duringList.length : typeof duringList}`
          );
        }

        const prefsRaw = await page.evaluate(() =>
          globalThis.localStorage?.getItem("tracking-harness:ui-prefs") ?? ""
        );
        if (prefsRaw.includes(uniqueProbe)) {
          throw new Error("10c 临时会话内容不应泄漏到 localStorage");
        }

        // 测试顶栏导出为 Markdown 与 JSON
        await page.getByTestId("workbench-export-btn").click();
        await page.getByTestId("workbench-export-menu").waitFor({ state: "visible", timeout: 5_000 });
        const [mdDownload] = await Promise.all([
          page.waitForEvent("download", { timeout: 8_000 }),
          page.getByTestId("export-session-markdown-btn").click()
        ]);
        const mdFileName = mdDownload.suggestedFilename();
        if (!mdFileName.endsWith(".md")) {
          throw new Error(`10c 导出 Markdown 文件名异常: ${mdFileName}`);
        }

        await page.getByTestId("workbench-export-btn").click();
        await page.getByTestId("workbench-export-menu").waitFor({ state: "visible", timeout: 5_000 });
        const [jsonDownload] = await Promise.all([
          page.waitForEvent("download", { timeout: 8_000 }),
          page.getByTestId("export-session-json-btn").click()
        ]);
        const jsonFileName = jsonDownload.suggestedFilename();
        if (!jsonFileName.endsWith(".json")) {
          throw new Error(`10c 导出 JSON 文件名异常: ${jsonFileName}`);
        }

        const activeTelemetry = await collectDomTelemetry(page);
        const ephemeralActiveScreenshot = await snap(
          page,
          "10c-web-ephemeral-session-active.png"
        );

        // 重载页面后验证临时会话彻底清理且不留在侧栏或 FTS5 搜索索引
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await expandSidebarIfNeeded();
        await page.waitForTimeout(300);

        const afterList = await rpcCall("session.list", {}, "10c-after-list");
        if (!Array.isArray(afterList) || afterList.some((s) => (s.title || "").includes(uniqueProbe))) {
          throw new Error(`10c reload 后 session.list 仍残留临时会话: ${JSON.stringify(afterList)}`);
        }
        const searchAfter = await rpcCall(
          "session.search",
          { query: uniqueProbe, scope: "all", includeArchived: true },
          "10c-search-after"
        );
        if ((searchAfter?.items?.length ?? 0) !== 0) {
          throw new Error(`10c reload 后 FTS5 搜索仍命中临时会话: ${JSON.stringify(searchAfter)}`);
        }

        return {
          autoArchiveLightScreenshot,
          autoArchiveDarkScreenshot,
          ephemeralWelcomeScreenshot,
          ephemeralActiveScreenshot,
          welcomeTelemetry,
          activeTelemetry,
          mdFileName,
          jsonFileName
        };
      } finally {
        await rpcCall(
          "settings.update",
          { autoArchivePolicy: origAutoArchivePolicy },
          "10c-restore-settings"
        ).catch(() => {});
        await closeAnyModal(page).catch(() => {});
        if (await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => false)) {
        }
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 10d. 远程接管正在运行的云端 Agent：第二设备实时跟随、互斥控制权转移与实时纠偏 (#170)
}
