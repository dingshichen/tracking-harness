import http from "node:http";
import path from "node:path";
import { runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry } from "../helpers/dom-telemetry.mjs";
import { selectCustomOption, setWorkbenchTheme, findSidebarSessionButton, closeAnyModal, sendPrompt } from "../helpers/workbench-ui.mjs";

/**
 * Web 端云端同步、跨设备深链、远程抢占/释放控制权与骨架屏场景（10d ~ 22 + context.close）。
 * @author ding.shichen
 */
export async function runWebCloudSyncAndRemoteControlScenarios(ctx) {
  const { webUrl, controlPlaneUrl, browser, consoleErrors, httpErrors, scenarios, attachListeners, snap, context, page, e2eCredentials, e2eAuth } = ctx;
    await runScenario(scenarios, "10d-remote-takeover-running-agent", async () => {
      const rpcCall = async (method, params, id, extraHeaders = {}) => {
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
        if (json.error) throw new Error(`RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const origSettings = await rpcCall("settings.get", {}, "10d-orig-settings");
      const mockModel = (origSettings?.models ?? []).find(
        (m) => m.enabled && (m.provider === "mock" || String(m.model).includes("mock"))
      );
      let switchedModel = false;
      const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await contextB.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
      const pageB = await contextB.newPage();
      attachListeners(pageB, "web-device-b");

      try {
        if (mockModel && origSettings?.activeModelId !== mockModel.id) {
          await rpcCall("settings.update", { activeModelId: mockModel.id }, "10d-set-mock-model");
          switchedModel = true;
          await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        }

        // 1. 第二台浏览器（设备 B）使用同一账号完成独立登录，准备实时发现运行中会话
        await pageB.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await pageB.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popupB] = await Promise.all([
          contextB.waitForEvent("page", { timeout: 15_000 }),
          pageB.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popupB.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popupB.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popupB.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popupB.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popupB.locator('button[type="submit"]').click();
        await pageB
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        if (!(await pageB.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await pageB.locator('button[aria-label="展开左侧导航栏"]').click();
          await pageB.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 5_000 });
        }

        // 2. 设备 A 发起慢速运行中任务（等待第二设备接入与控制权转移）
        if (!(await page.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await page.locator('button[aria-label="展开左侧导航栏"]').click();
          await page.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 5_000 });
        }
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });

        await sendPrompt(page, "[slow-tool:4800] 远程跨设备接管与纠偏测试");

        // #204/#344：校验设备 A 右侧检查器健康态仅收为一处「云端沙箱」，无保存按钮、环境预设或冗余执行位置说明
        if (!(await page.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          await page.locator('button[title="展开右侧检查器"]').click();
          await page.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
        }
        const rightInspectorLoc10d = page.locator('aside[aria-label="右侧检查器"]');
        if ((await page.locator('[data-testid="environment-control-holder"]').count()) > 0) {
          throw new Error("10d 设备 A 健康运行态不得常驻 environment-control-holder 徽章");
        }
        if ((await page.locator('[data-testid="environment-execution-location"]').count()) > 0) {
          throw new Error("10d 云端模式健康态应收敛冗余 execution-location 卡片 (#344)");
        }
        const hostLabel10d = ((await rightInspectorLoc10d.locator('[data-testid="environment-host-label"]').textContent()) ?? "").trim();
        if (hostLabel10d !== "云端沙箱") {
          throw new Error(`10d 云端运行环境应统一显示「云端沙箱」，实际为: ${hostLabel10d}`);
        }
        if ((await rightInspectorLoc10d.locator('[data-testid="environment-save-preset-btn"]').count()) > 0) {
          throw new Error("10d 云端模式运行环境不应出现「保存」预设按钮 (#344)");
        }

        // 等待运行中会话出现在活跃列表中，获取其 sessionId
        let runningSessionId = "";
        const discoverDeadline = Date.now() + 8_000;
        while (Date.now() < discoverDeadline) {
          const activeRes = await fetch(
            `${controlPlaneUrl}/api/me/active-sessions`,
            { headers: { Authorization: `Bearer ${e2eAuth.accessToken}` } }
          );
          const activeList = await activeRes.json();
          const hit = Array.isArray(activeList)
            ? activeList.find((item) => item?.session?.status === "running")
            : null;
          if (hit?.session?.id) {
            runningSessionId = hit.session.id;
            break;
          }
          await new Promise((r) => setTimeout(r, 80));
        }
        if (!runningSessionId) {
          throw new Error("10d 设备 A 发起后未在 /api/me/active-sessions 发现运行中会话");
        }

        // 3. 设备 B 主动触发同步聚焦后在对话记录中找到该会话，点击进入实时只读跟随态
        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const runningItemB = await findSidebarSessionButton(pageB, runningSessionId);
        await runningItemB.waitFor({ state: "visible", timeout: 8_000 });
        await runningItemB.click();

        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "visible", timeout: 8_000 });
        if (!(await pageB.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          await pageB.locator('button[title="展开右侧检查器"]').click();
          await pageB.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
        }
        const observerHolderText = (await pageB.getByTestId("environment-control-holder").textContent())?.trim() ?? "";
        if (observerHolderText !== "正在其他设备运行") {
          throw new Error(`10d 观察者检查器控制权异常: ${observerHolderText}`);
        }
        const observerTelemetry = await collectDomTelemetry(pageB);
        if (observerTelemetry.horizontalOverflowPx > 0 || observerTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`10d 观察者模式布局/无障碍遥测异常: ${JSON.stringify(observerTelemetry)}`);
        }
        const observerShot = await snap(pageB, "10d-remote-takeover-observer.png");

        // 4. 设备 B 确认接管控制权 -> 设备 A 立即进入「已在其他设备被接管」只读态
        await pageB.getByTestId("remote-control-takeover-btn").click();
        await pageB.getByTestId("remote-control-confirm-bar").waitFor({ state: "visible", timeout: 5_000 });
        await pageB.getByTestId("remote-control-confirm-btn").click();

        await page.getByTestId("remote-control-taken-over-banner").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "hidden", timeout: 8_000 });
        const deviceAHolderText = (await page.getByTestId("environment-control-holder").textContent())?.trim() ?? "";
        if (deviceAHolderText !== "已在其他设备被接管") {
          throw new Error(`10d 设备 A 被接管检查器异常: ${deviceAHolderText}`);
        }
        if ((await pageB.locator('[data-testid="environment-control-holder"]').count()) > 0) {
          throw new Error("10d 设备 B 接管成功成为控制端后，检查器控制权徽章应隐藏");
        }

        const deviceAReadonlyTelemetry = await collectDomTelemetry(page);
        const deviceAReadonlyShot = await snap(page, "10d-remote-takeover-device-a-readonly.png");

        // 5. 设备 B 在运行中直接发送补充纠偏指令，验证两端实时同步完成结果
        const steerInputB = pageB.locator('textarea[aria-label="向运行中的助手发送补充指令"]');
        await steerInputB.waitFor({ state: "visible", timeout: 8_000 });
        await steerInputB.fill("仅汇总跨端接管结论");
        await pageB.locator('button[aria-label="发送补充指令"]').click();

        await pageB
          .locator('[data-testid="agent-activity-bar"][data-activity-state="complete"]')
          .last()
          .waitFor({ state: "attached", timeout: 15_000 });
        await pageB.locator('button[aria-label="发送消息"]').waitFor({ state: "visible", timeout: 10_000 });
        await pageB
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "仅汇总跨端接管结论" })
          .waitFor({ state: "visible", timeout: 10_000 });

        await page
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "仅汇总跨端接管结论" })
          .waitFor({ state: "visible", timeout: 10_000 });

        const completedShot = await snap(pageB, "10d-remote-takeover-completed.png");
        return {
          observerShot,
          deviceAReadonlyShot,
          completedShot,
          observerTelemetry,
          deviceAReadonlyTelemetry,
          runningSessionId
        };
      } finally {
        await contextB.close().catch(() => {});
        if (switchedModel && origSettings?.activeModelId) {
          await rpcCall("settings.update", { activeModelId: origSettings.activeModelId }, "10d-restore-model").catch(() => {});
        }
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 10h. 云端会话跨设备续用（服务端记录上次会话）、?session= 深链、挂起态恢复与越权拦截 (#169)
    await runScenario(scenarios, "10h-cloud-session-cross-device-deeplink", async () => {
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

      const expandSidebarIfNeeded = async (targetPage) => {
        const sidebar = targetPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          const openBtn = targetPage.locator('button[aria-label="展开左侧导航栏"]');
          if (await openBtn.isVisible().catch(() => false)) {
            await openBtn.click();
            await sidebar.waitFor({ state: "visible", timeout: 5_000 });
          }
        }
        return sidebar;
      };

      const createdSessionIds = [];
      let deviceBCtx = null;
      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await expandSidebarIfNeeded(page);

        // 1) 在设备 A 通过界面创建两个云端会话：S1（含 Artifact）与 S2，然后切回 S1，让服务端记住 S1
        const beforeIds1 = new Set((await rpcCall("session.list", {}, "10h-list-0")).map((s) => s.id));
        await page.locator('aside[aria-label="左侧导航栏"]').getByRole("button", { name: "新建对话", exact: true }).click();
        await page.waitForFunction(
          () => document.querySelectorAll('[data-message-role="user"]').length === 0,
          undefined,
          { timeout: 8_000 }
        );
        await sendPrompt(page, "[artifact] Cross-device cloud handoff artifact");
        await page.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 15_000 });
        const listAfterS1 = await rpcCall("session.list", {}, "10h-list-1");
        const s1 = listAfterS1.find((s) => !beforeIds1.has(s.id));
        if (!s1) throw new Error("10h 未定位到设备 A 创建的云端会话 S1");
        createdSessionIds.push(s1.id);

        await page.locator('aside[aria-label="左侧导航栏"]').getByRole("button", { name: "新建对话", exact: true }).click();
        await page.waitForFunction(
          () => document.querySelectorAll('[data-message-role="user"]').length === 0,
          undefined,
          { timeout: 8_000 }
        );
        await sendPrompt(page, "Second session S2 on device A");
        await page.locator('[data-message-role="assistant"]').first().waitFor({ state: "visible", timeout: 15_000 });
        await page.waitForFunction(
          (prevCount) => document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length >= prevCount,
          beforeIds1.size + 2,
          { timeout: 12_000 }
        );
        const listAfterS2 = await rpcCall("session.list", {}, "10h-list-2");
        const s2 = listAfterS2.find((s) => !beforeIds1.has(s.id) && s.id !== s1.id);
        if (!s2) throw new Error("10h 未定位到设备 A 创建的云端会话 S2");
        createdSessionIds.push(s2.id);
        await page.waitForFunction(
          (targetId) => {
            const row = document.querySelector(`aside[aria-label="左侧导航栏"] [data-session-id="${targetId}"]`);
            return Boolean(row && row.className.includes("bg-active"));
          },
          s2.id,
          { timeout: 8_000 }
        );

        // 切回 S1，等待中控持久化 lastActiveSessionId === s1.id
        await page.locator(`aside[aria-label="左侧导航栏"] [data-session-id="${s1.id}"] button`).first().click();
        await page.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 10_000 });
        const deadline = Date.now() + 8_000;
        let persistedLastId = null;
        while (Date.now() < deadline) {
          const prefRes = await fetch(`${controlPlaneUrl}/api/me/cloud-preferences`, {
            headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
          });
          const prefJson = await prefRes.json();
          persistedLastId = prefJson?.lastActiveSessionId ?? null;
          if (persistedLastId === s1.id) break;
          await page.waitForTimeout(150);
        }
        if (persistedLastId !== s1.id) {
          throw new Error(`10h 服务端未持久化最近云端会话 S1 (${s1.id})，实际: ${persistedLastId}`);
        }

        // 2) 通过后台 RPC 创建一个处于 awaiting_clarification 挂起态的云端会话 S_clarify，但不覆盖服务端工作区 lastActiveSessionId (仍保持 S1)
        const sClarifyCreated = await rpcCall(
          "session.create",
          { title: "Clarify Handoff S3" },
          "10h-create-clarify"
        );
        const sClarifyId = sClarifyCreated.id;
        createdSessionIds.push(sClarifyId);
        await rpcCall(
          "session.send",
          { sessionId: sClarifyId, content: "[clarify] Clarify cross-device scope" },
          "10h-send-clarify"
        );
        const clarifyDeadline = Date.now() + 12_000;
        let clarifyStatus = "";
        while (Date.now() < clarifyDeadline) {
          const detail = await rpcCall("session.get", { sessionId: sClarifyId }, "10h-poll-clarify");
          clarifyStatus = detail?.session?.status ?? "";
          if (clarifyStatus === "awaiting_clarification") break;
          await page.waitForTimeout(200);
        }
        if (clarifyStatus !== "awaiting_clarification") {
          throw new Error(`10h S_clarify 未进入 awaiting_clarification 状态: ${clarifyStatus}`);
        }
        // 将服务端最近云端会话指回 S1，验证设备 B 首次登录依然恢复 S1 而非 S_clarify
        await fetch(`${controlPlaneUrl}/api/me/cloud-preferences`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ lastActiveSessionId: s1.id })
        });

        // 3) 模拟全新设备 B（空 localStorage，新浏览器上下文）登录同一账号，应自动恢复 S1 及产物预览
        deviceBCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const deviceBPage = await deviceBCtx.newPage();
        attachListeners(deviceBPage, "web-device-b");
        await deviceBPage.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await deviceBPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [bPopup] = await Promise.all([
          deviceBCtx.waitForEvent("page", { timeout: 15_000 }),
          deviceBPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await bPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await bPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await bPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await bPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await bPopup.locator('button[type="submit"]').click();

        await deviceBPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });
        await deviceBPage.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 15_000 });
        const activeS1Class = await deviceBPage
          .locator(`aside[aria-label="左侧导航栏"] [data-session-id="${s1.id}"]`)
          .getAttribute("class");
        if (!activeS1Class?.includes("bg-active")) {
          throw new Error(`10h 设备 B 空 localStorage 登录后未自动恢复到服务端记录的 S1 (${s1.id})`);
        }
        const bText = (await deviceBPage.locator('[data-testid="main-conversation-column"]').textContent()) ?? "";
        if (!bText.includes("Cross-device cloud handoff artifact")) {
          throw new Error("10h 设备 B 恢复 S1 后未显示完整历史消息");
        }
        const resumeScreenshot = await snap(deviceBPage, "10h-cloud-session-cross-device-deeplink.png");
        const telemetry = await collectDomTelemetry(deviceBPage);

        // 4) 设备 B 通过 ?session=<S_clarifyId> 深链直达挂起态会话，应完整恢复澄清卡片与输入保护
        await deviceBPage.goto(`${webUrl}/?session=${encodeURIComponent(sClarifyId)}`, {
          waitUntil: "domcontentloaded",
          timeout: 20_000
        });
        await deviceBPage.locator("text=Clarify task scope").waitFor({ state: "visible", timeout: 15_000 });
        await deviceBPage.locator('[data-testid="composer-interrupt-guard"]').waitFor({ state: "visible", timeout: 8_000 });
        const deepLinkClarifyBar = deviceBPage
          .locator('[data-testid="agent-activity-bar"][data-activity-state="awaiting"]')
          .last();
        await deepLinkClarifyBar.waitFor({ state: "visible", timeout: 8_000 });
        const deepLinkToggle = deepLinkClarifyBar.locator('[data-testid="agent-activity-toggle"]');
        if ((await deepLinkToggle.getAttribute("aria-expanded")) !== "true") {
          await deepLinkToggle.click();
        }
        const deepLinkCapsule = await deepLinkClarifyBar
          .locator('[data-tool-name="request_clarification"]')
          .last()
          .getAttribute("data-tool-status");
        if (deepLinkCapsule !== "awaiting-input") {
          throw new Error(`10h 深链恢复澄清会话后工具步骤状态应为 awaiting-input，实际: ${deepLinkCapsule}`);
        }

        // 5) 后端越权与无效深链接口校验（Node fetch 验证 403/404 与数据隔离，不污染浏览器全局 httpErrors）
        const memberEmail = "deeplink-other-169@tracking-harness.dev";
        const memberPass = "OtherPass123!";
        await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            email: memberEmail,
            displayName: "Other Member",
            password: memberPass,
            orgRole: "member"
          })
        });
        const otherLoginRes = await fetch(`${controlPlaneUrl}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: memberEmail, password: memberPass, deviceLabel: "E2E 169" })
        });
        const otherTokens = await otherLoginRes.json();
        const crossUserRes = await fetch(
          `${controlPlaneUrl}/api/me/cloud-sessions/resolve?sessionId=${encodeURIComponent(s1.id)}`,
          { headers: { Authorization: `Bearer ${otherTokens.accessToken}` } }
        );
        if (crossUserRes.status !== 403) {
          throw new Error(`10h 跨用户深链访问应返回 403，实际: ${crossUserRes.status}`);
        }
        const crossUserText = await crossUserRes.text();
        if (crossUserText.includes("Cross-device cloud handoff artifact")) {
          throw new Error("10h 越权深链响应泄漏了他人会话内容");
        }

        // 在独立探针页访问无效深链，确认前端渲染中文错误横幅并保留可用工作台（独立监听 pageerror）
        const invalidProbeErrors = [];
        const probeInvalidPage = await deviceBCtx.newPage();
        probeInvalidPage.on("pageerror", (err) => invalidProbeErrors.push(err.message));
        await probeInvalidPage.goto(`${webUrl}/?session=nonexistent_session_169`, {
          waitUntil: "domcontentloaded",
          timeout: 20_000
        });
        const errBanner = probeInvalidPage.locator('[data-testid="session-deeplink-error"]');
        await errBanner.waitFor({ state: "visible", timeout: 15_000 });
        const errBannerText = (await errBanner.textContent()) ?? "";
        if (!errBannerText.includes("会话不存在或当前账号无权访问")) {
          throw new Error(`10h 无效深链中文提示异常: ${errBannerText}`);
        }
        if (invalidProbeErrors.length > 0) {
          throw new Error(`10h 无效深链页触发 JS 异常: ${invalidProbeErrors.join("; ")}`);
        }
        await probeInvalidPage.close();

        return {
          screenshot: resumeScreenshot,
          telemetry,
          s1Id: s1.id,
          s2Id: s2.id,
          sClarifyId,
          persistedLastId,
          errBannerText
        };
      } finally {
        if (deviceBCtx) {
          await deviceBCtx.close().catch(() => {});
        }
        for (const sid of createdSessionIds) {
          await rpcCall("session.delete", { sessionId: sid }, `10h-del-${sid}`).catch(() => {});
        }
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    // 10i. Issue #167：云端会话来源与同步状态、空态与跨设备续会引导、同步失败重试与离线只读恢复
    await runScenario(scenarios, "10i-cloud-session-sync-resume", async () => {
      let emptyListInterceptActive = false;
      let syncFailInterceptActive = false;
      const expandSidebarIfNeeded = async () => {
        const sidebar = page.locator('aside[aria-label="左侧导航栏"]');
        const expandBtn = page.getByRole("button", { name: "展开左侧导航栏", exact: true });
        await Promise.race([
          sidebar.waitFor({ state: "visible", timeout: 15_000 }),
          expandBtn.waitFor({ state: "visible", timeout: 15_000 })
        ]);
        if (!(await sidebar.isVisible().catch(() => false))) {
          await expandBtn.click();
          await sidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        return sidebar;
      };

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        const sidebar = await expandSidebarIfNeeded();

        const firstRow = sidebar.locator("[data-session-id]").first();
        await firstRow.waitFor({ state: "visible", timeout: 8_000 });
        // #195：云端同步正常（synced）时，侧栏同步条与正常会话行 sync-meta 不应常驻展示
        if ((await sidebar.getByTestId("sidebar-cloud-sync-bar").count()) > 0) {
          throw new Error("10i 云端同步正常时不应常驻显示 sidebar-cloud-sync-bar");
        }
        if ((await firstRow.getByTestId("session-sync-meta").count()) > 0) {
          throw new Error("10i 云端同步正常时会话行不应常驻显示 session-sync-meta");
        }
        const firstBtnTitle = (await firstRow.locator("button").first().getAttribute("title")) ?? "";
        if (!firstBtnTitle.includes("来源：云端")) {
          throw new Error(
            `10i 会话行悬停 title 缺少云端来源详情: title=${firstBtnTitle}`
          );
        }
        if (
          firstBtnTitle.includes("已同步") ||
          firstBtnTitle.includes("同步中") ||
          firstBtnTitle.includes("同步：")
        ) {
          throw new Error(`10i 正常态悬停 title 不得出现同步文案: title=${firstBtnTitle}`);
        }
        const sidebarTextNormal = (await sidebar.textContent()) ?? "";
        if (
          sidebarTextNormal.includes("已同步") ||
          sidebarTextNormal.includes("同步中") ||
          sidebarTextNormal.includes("云端同步")
        ) {
          throw new Error(`10i 正常态侧栏不得出现同步文案: ${sidebarTextNormal}`);
        }

        // #196：新建草稿空会话页不应显示「最近云端会话」或「尚无可恢复的云端会话」续会卡片，可从侧栏点击进入已有会话
        await sidebar.getByRole("button", { name: "新建对话", exact: true }).click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 5_000 });
        if (
          (await page.getByTestId("cloud-resume-guidance-card").count()) > 0 ||
          (await page.getByTestId("cloud-resume-empty-card").count()) > 0
        ) {
          throw new Error("10i 空会话首屏不应渲染云端续会引导卡片");
        }
        const lightTelemetry = await collectDomTelemetry(page);
        const lightScreenshot = await snap(page, "10i-cloud-sync-resume-light.png");

        await firstRow.locator("button").first().click();
        await page.waitForFunction(
          () => !document.querySelector('[data-draft-new-session="true"]'),
          undefined,
          { timeout: 8_000 }
        );

        // 模拟工作区暂无可恢复云端会话时的极简空态（不展示「尚无可恢复的云端会话」）
        emptyListInterceptActive = true;
        await page.route("**/rpc", async (route) => {
          const req = route.request();
          let parsed = null;
          try {
            parsed = req.postDataJSON();
          } catch {
            parsed = null;
          }
          if (emptyListInterceptActive && parsed && parsed.method === "session.list") {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: [] })
            });
            return;
          }
          await route.continue();
        });
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await page.waitForFunction(
          () => {
            const aside = document.querySelector('aside[aria-label="左侧导航栏"]');
            if (!aside) return false;
            const text = aside.textContent || "";
            return (
              aside.querySelectorAll("[data-session-id]").length === 0 &&
              Boolean(aside.querySelector('[data-testid="sidebar-contacts-btn"]')) &&
              !aside.querySelector('[data-testid="sidebar-new-bot-btn"]') &&
              Boolean(aside.querySelector('[data-testid="sidebar-cloud-bots-section"]')) &&
              Boolean(aside.querySelector('[data-testid="sidebar-bots-section-add-btn"]')) &&
              Boolean(aside.querySelector('[data-testid="sidebar-cloud-groups-section"]')) &&
              Boolean(aside.querySelector('[data-testid="sidebar-cloud-chats-section"]')) &&
              !text.includes("暂无对话记录") &&
              !text.includes("暂无对话")
            );
          },
          undefined,
          { timeout: 10_000 }
        );
        await sidebar.getByRole("button", { name: "新建对话", exact: true }).click();
        if (
          (await sidebar.getByTestId("sidebar-cloud-empty-hint").count()) > 0 ||
          (await page.getByTestId("cloud-resume-empty-card").count()) > 0
        ) {
          throw new Error("10i 空会话列表时不应再显示「尚无可恢复的云端会话」引导");
        }
        emptyListInterceptActive = false;
        await page.unroute("**/rpc");
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await sidebar.locator("[data-session-id]").first().waitFor({ state: "visible", timeout: 10_000 });

        // #222：模拟连接失败，验证错误横幅与「重试连接」「稍后查看」（不含「在本机继续」与「同步失败」）
        syncFailInterceptActive = true;
        await page.route("**/rpc", async (route) => {
          const req = route.request();
          let parsed = null;
          try {
            parsed = req.postDataJSON();
          } catch {
            parsed = null;
          }
          if (syncFailInterceptActive && parsed && parsed.method === "session.get") {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: parsed.id,
                error: { code: -32000, message: "模拟云端连接超时 (503)" }
              })
            });
            return;
          }
          await route.continue();
        });

        await sidebar.locator("[data-session-id] button").first().click();
        const errBanner = page.getByTestId("session-sync-banner");
        await errBanner.waitFor({ state: "visible", timeout: 8_000 });
        if ((await errBanner.getAttribute("data-sync-kind")) !== "error") {
          throw new Error(`10i 失败横幅类型异常: ${await errBanner.getAttribute("data-sync-kind")}`);
        }
        const errBannerText = (await errBanner.textContent()) ?? "";
        if (
          errBannerText.includes("同步失败") ||
          errBannerText.includes("在本机继续") ||
          errBannerText.includes("云端同步")
        ) {
          throw new Error(`10i 失败横幅残留禁止文案: ${errBannerText}`);
        }
        await page.getByTestId("sync-banner-retry-btn").waitFor({ state: "visible", timeout: 3_000 });
        if ((await page.getByTestId("sync-banner-continue-local-btn").count()) !== 0) {
          throw new Error("10i #222 不得再渲染 sync-banner-continue-local-btn");
        }
        await page.getByTestId("sync-banner-defer-btn").waitFor({ state: "visible", timeout: 3_000 });

        await setWorkbenchTheme(page, "dark");
        await page.waitForTimeout(200);
        const darkErrorTelemetry = await collectDomTelemetry(page);
        const darkErrorScreenshot = await snap(page, "10i-cloud-sync-error-dark.png");

        syncFailInterceptActive = false;
        await page.unroute("**/rpc");
        await page.getByTestId("sync-banner-retry-btn").click();
        await errBanner.waitFor({ state: "hidden", timeout: 8_000 });
        await page.waitForFunction(
          () => document.querySelector('[data-testid="sidebar-cloud-sync-bar"]') === null,
          undefined,
          { timeout: 8_000 }
        );

        // #222：离线只读验证（无「在本机继续」、稍后查看不解锁输入、恢复 online 后重新查询解除只读）
        await page.evaluate(() => window.dispatchEvent(new Event("offline")));
        await errBanner.waitFor({ state: "visible", timeout: 5_000 });
        if ((await errBanner.getAttribute("data-sync-kind")) !== "offline") {
          throw new Error(`10i 离线横幅类型异常: ${await errBanner.getAttribute("data-sync-kind")}`);
        }
        const offlineBannerText = (await errBanner.textContent()) ?? "";
        if (
          offlineBannerText.includes("已同步") ||
          offlineBannerText.includes("在本机继续") ||
          offlineBannerText.includes("重新同步")
        ) {
          throw new Error(`10i 离线横幅残留同步或本机继续文案: ${offlineBannerText}`);
        }
        if ((await page.getByTestId("sync-banner-continue-local-btn").count()) !== 0) {
          throw new Error("10i 离线态不得存在「在本机继续」按钮");
        }
        await sidebar
          .locator('[data-testid="sidebar-cloud-sync-bar"][data-sync-status="offline"]')
          .waitFor({ state: "visible", timeout: 5_000 });
        const offlineGuard = page.getByTestId("composer-offline-readonly-guard");
        await offlineGuard.waitFor({ state: "visible", timeout: 5_000 });
        const offlineGuardText = (await offlineGuard.textContent()) ?? "";
        if (offlineGuardText.includes("在本机继续")) {
          throw new Error(`10i 离线输入守卫不得出现「在本机继续」: ${offlineGuardText}`);
        }
        await page.getByTestId("sync-banner-defer-btn").click();
        await errBanner.waitFor({ state: "hidden", timeout: 5_000 });
        await offlineGuard.waitFor({ state: "visible", timeout: 5_000 });

        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await offlineGuard.waitFor({ state: "hidden", timeout: 8_000 });
        await page.waitForFunction(
          () => document.querySelector('[data-testid="sidebar-cloud-sync-bar"]') === null,
          undefined,
          { timeout: 8_000 }
        );

        return {
          lightScreenshot,
          darkErrorScreenshot,
          telemetry: lightTelemetry,
          darkErrorTelemetry
        };
      } finally {
        emptyListInterceptActive = false;
        syncFailInterceptActive = false;
        await page.unroute("**/rpc").catch(() => {});
        if (await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => false)) {
        }
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 10j. Issue #171：沙箱遇验证码或登录时从其他设备完成 Human Takeover、VNC 票据安全与双端同步
    await runScenario(scenarios, "10j-human-takeover-cross-device", async () => {
      const rpc10j = async (method, params, id, extraHeaders = {}) => {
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
        if (json.error) throw new Error(`RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const expandSidebarIfNeeded = async (targetPage) => {
        const sidebar = targetPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          const openBtn = targetPage.locator('button[aria-label="展开左侧导航栏"]');
          if (await openBtn.isVisible().catch(() => false)) {
            await openBtn.click();
            await sidebar.waitFor({ state: "visible", timeout: 5_000 });
          }
        }
        return sidebar;
      };

      const createdSessionIds = [];
      // 1. Node 侧校验中控 /vnc/:sessionId 一次性票据安全闭环（不触发浏览器 consoleErrors）
      const vncProbeSess = await rpc10j("session.create", { title: "10j VNC Ticket Probe" }, "10j-vnc-probe-sess");
      const probeVncSessionId = vncProbeSess.id;
      createdSessionIds.push(probeVncSessionId);

      const unauthVnc = await fetch(`${controlPlaneUrl}/vnc/${encodeURIComponent(probeVncSessionId)}`);
      await unauthVnc.body?.cancel().catch(() => {});
      if (unauthVnc.status !== 401) {
        throw new Error(`10j 无票据访问 /vnc 应返回 401，实际: ${unauthVnc.status}`);
      }
      const wsTicketForVnc = await fetch(`${controlPlaneUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${e2eAuth.accessToken}`
        },
        body: JSON.stringify({ purpose: "ws", sessionId: probeVncSessionId })
      });
      const wsTicketJson = await wsTicketForVnc.json();
      const wrongPurposeVnc = await fetch(
        `${controlPlaneUrl}/vnc/${encodeURIComponent(probeVncSessionId)}?ticket=${encodeURIComponent(wsTicketJson.ticket)}`
      );
      await wrongPurposeVnc.body?.cancel().catch(() => {});
      if (wrongPurposeVnc.status !== 403) {
        throw new Error(`10j 错 purpose 票据访问 /vnc 应返回 403，实际: ${wrongPurposeVnc.status}`);
      }
      const vncTicket1Res = await fetch(`${controlPlaneUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${e2eAuth.accessToken}`
        },
        body: JSON.stringify({ purpose: "vnc", sessionId: probeVncSessionId })
      });
      if (vncTicket1Res.status !== 200) {
        throw new Error(`10j 申请 VNC 票据失败: ${vncTicket1Res.status}`);
      }
      const vncTicket1 = (await vncTicket1Res.json()).ticket;
      if (!vncTicket1 || !String(vncTicket1).startsWith("wst_")) {
        throw new Error(`10j VNC 票据格式异常: ${vncTicket1}`);
      }

      const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await contextB.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
      const pageB = await contextB.newPage();
      attachListeners(pageB, "web-takeover-b");

      const resumePayloadsB = [];
      const resumePayloadsA = [];
      pageB.on("request", (req) => {
        if (req.url().endsWith("/rpc") && req.postData()?.includes("session.resumeTakeover")) {
          try {
            resumePayloadsB.push(JSON.parse(req.postData() || "{}").params ?? null);
          } catch {
            // 忽略非 JSON 请求
          }
        }
      });
      const onPageAResumeRequest = (req) => {
        if (req.url().endsWith("/rpc") && req.postData()?.includes("session.resumeTakeover")) {
          try {
            resumePayloadsA.push(JSON.parse(req.postData() || "{}").params ?? null);
          } catch {
            // 忽略非 JSON 请求
          }
        }
      };
      page.on("request", onPageAResumeRequest);

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await expandSidebarIfNeeded(page);

        // 2. 设备 B 独立上下文登录同一账号
        await pageB.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await pageB.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popupB] = await Promise.all([
          contextB.waitForEvent("page", { timeout: 15_000 }),
          pageB.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popupB.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popupB.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popupB.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popupB.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popupB.locator('button[type="submit"]').click();
        await pageB
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        await expandSidebarIfNeeded(pageB);

        // 3. 设备 A 新建会话并触发验证码 Human Takeover
        const beforeIds = new Set((await rpc10j("session.list", {}, "10j-before-list")).map((s) => s.id));
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await sendPrompt(page, "[takeover] 跨设备验证码人工接管闭环");
        await page
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });

        const listAfterCreate = await rpc10j("session.list", {}, "10j-after-create");
        const takeoverSess = listAfterCreate.find((s) => !beforeIds.has(s.id));
        if (!takeoverSess) {
          throw new Error("10j 未定位到设备 A 创建的接管会话");
        }
        createdSessionIds.push(takeoverSess.id);

        // 4. 设备 B 通过侧边栏活跃区发现 awaiting_takeover 会话并点击接手
        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const takeoverRowB = await findSidebarSessionButton(pageB, takeoverSess.id);
        await takeoverRowB.waitFor({ state: "visible", timeout: 10_000 });
        await takeoverRowB.click();
        await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 10_000 });

        // 仅收起面板不得触发 session.resumeTakeover，两端均维持 awaiting_takeover
        await pageB.locator('[data-testid="takeover-close-pane-btn"]').click();
        await pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 5_000 });
        if (resumePayloadsB.length !== 0) {
          throw new Error(`10j 仅收起接管面板不应发送 session.resumeTakeover: ${JSON.stringify(resumePayloadsB)}`);
        }
        await pageB.locator('[data-testid="composer-reopen-takeover-btn"]').click();
        await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 5_000 });

        const telemetryB = await collectDomTelemetry(pageB);
        if (telemetryB.horizontalOverflowPx > 0 || telemetryB.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`10j 设备 B 接管画面遥测异常: ${JSON.stringify(telemetryB)}`);
        }
        const deviceBShot = await snap(pageB, "10j-cross-device-takeover-device-b.png");

        // 5. 设备 B 直接点击「我已完成，交还 Agent」-> 两端接管面板同步收起并恢复空闲
        const completeBtnB = pageB.locator('[data-testid="takeover-complete-btn"]');
        await completeBtnB.waitFor({ state: "visible", timeout: 5_000 });
        if (await completeBtnB.isDisabled()) {
          throw new Error("10j 设备 B 在 awaiting_takeover 态下交还按钮不应禁用");
        }
        await completeBtnB.click();

        await pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 });
        await page.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 });
        await page
          .locator('[data-testid="composer-interrupt-guard"]')
          .waitFor({ state: "detached", timeout: 10_000 });
        if (resumePayloadsB.length !== 1 || resumePayloadsB[0]?.resolution !== "resumed") {
          throw new Error(`10j 设备 B 交还载荷异常: ${JSON.stringify(resumePayloadsB)}`);
        }

        const deviceASyncedTelemetry = await collectDomTelemetry(page);
        if (deviceASyncedTelemetry.horizontalOverflowPx > 0) {
          throw new Error(`10j 设备 A 同步后存在水平溢出: ${JSON.stringify(deviceASyncedTelemetry)}`);
        }
        const deviceASyncedShot = await snap(page, "10j-cross-device-takeover-device-a-synced.png");

        // 6. 同一会话由已接管控制的设备 B 再次触发登录墙，验证设备 A 点击「取消接管」(aborted) 两端同步收起
        await pageB
          .locator('[data-testid="composer-control-banner"]')
          .waitFor({ state: "detached", timeout: 10_000 })
          .catch(() => {});
        await pageB.waitForFunction(
          () => {
            const ta = document.querySelector("textarea");
            const stopBtn = document.querySelector('button[aria-label="停止生成"]');
            return Boolean(ta && !ta.disabled && !stopBtn && !ta.placeholder.includes("其他设备"));
          },
          undefined,
          { timeout: 10_000 }
        );
        await sendPrompt(pageB, "[takeover:login] 跨设备登录接管取消闭环");
        await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        await page
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        await page.locator('[data-testid="takeover-cancel-btn"]').click();
        await page.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 });
        await pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 });
        if (resumePayloadsB.length !== 1 || resumePayloadsB[0]?.resolution !== "resumed") {
          throw new Error(`10j 设备 B 交还载荷异常: ${JSON.stringify(resumePayloadsB)}`);
        }
        if (resumePayloadsA.length !== 1 || resumePayloadsA[0]?.resolution !== "aborted") {
          throw new Error(`10j 设备 A 取消接管载荷异常: ${JSON.stringify(resumePayloadsA)}`);
        }

        return {
          deviceBShot,
          deviceASyncedShot,
          telemetryB,
          deviceASyncedTelemetry,
          takeoverSessionId: takeoverSess.id,
          resumePayloadsB,
          resumePayloadsA
        };
      } finally {
        page.off("request", onPageAResumeRequest);
        await contextB.close().catch(() => {});
        for (const sid of createdSessionIds) {
          await rpc10j("session.delete", { sessionId: sid }, `10j-del-${sid}`).catch(() => {});
        }
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    // 18. Issue #173：第二客户端登录发现运行中会话、实时增量跟随、接管纠偏/中止、审批/澄清恢复、互斥与越权拦截
    await runScenario(scenarios, "18-remote-takeover-second-client-steer", async () => {
      const rpc18Raw = async (method, params, id, extraHeaders = {}, token = e2eAuth.accessToken) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
            ...extraHeaders
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const text = await res.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        return { status: res.status, text, json };
      };

      const rpc18 = async (method, params, id, extraHeaders = {}) => {
        const res = await rpc18Raw(method, params, id, extraHeaders);
        if (!res.json || res.json.error) {
          throw new Error(`RPC ${method} 失败 (HTTP ${res.status}): ${res.text}`);
        }
        return res.json.result;
      };

      const expandSidebarIfNeeded = async (targetPage) => {
        await targetPage
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        const sidebar = targetPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          await targetPage.locator('button[aria-label="展开左侧导航栏"]').click();
          await sidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        return sidebar;
      };

      const pollSessionUntil = async (predicate, label, timeoutMs = 12_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const list = await rpc18("session.list", {}, `18-poll-${Date.now()}`);
          const hit = Array.isArray(list) ? list.find(predicate) : null;
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 60));
        }
        throw new Error(`18 轮询会话超时: ${label}`);
      };

      const origSettings = await rpc18("settings.get", {}, "18-orig-settings");
      const mockModel = (origSettings?.models ?? []).find(
        (m) => m.enabled && (m.provider === "mock" || String(m.model).includes("mock"))
      );
      let switchedModel = false;
      const createdSessionIds = [];
      const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await contextB.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
      const pageB = await contextB.newPage();
      attachListeners(pageB, "web-device-b-18");

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await expandSidebarIfNeeded(page);

        if (mockModel && origSettings?.activeModelId !== mockModel.id) {
          await rpc18("settings.update", { activeModelId: mockModel.id }, "18-set-mock-model");
          switchedModel = true;
          await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
          await expandSidebarIfNeeded(page);
        }

        // 前置：设备 B 独立浏览器上下文完成同账号 SSO 登录并就绪
        await pageB.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await pageB.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popupB] = await Promise.all([
          contextB.waitForEvent("page", { timeout: 15_000 }),
          pageB.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popupB.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popupB.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popupB.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popupB.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popupB.locator('button[type="submit"]').click();
        await expandSidebarIfNeeded(pageB);

        // 阶段 A：第二客户端发现 running 会话、实时流式增量跟随（非静态历史）、接管并中止 + 原设备失权互斥
        const knownBeforeAbort = new Set((await rpc18("session.list", {}, "18a-before-list")).map((s) => s.id));
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await sendPrompt(page, "[slow:5000] 远程跨设备实时跟随与中止门禁");

        const sAbort = await pollSessionUntil(
          (s) => !knownBeforeAbort.has(s.id) && s.status === "running",
          "sAbort running"
        );
        const sAbortId = sAbort.id;
        const origControllerA = sAbort.control?.controllerClientId ?? "";
        createdSessionIds.push(sAbortId);
        if (!origControllerA) {
          throw new Error("18a 设备 A 发起会话后缺少 control.controllerClientId");
        }

        const activeAbortRes = await fetch(
          `${controlPlaneUrl}/api/me/active-sessions`,
          { headers: { Authorization: `Bearer ${e2eAuth.accessToken}` } }
        );
        const activeAbortRows = await activeAbortRes.json();
        if (!Array.isArray(activeAbortRows) || !activeAbortRows.some((r) => r?.session?.id === sAbortId)) {
          throw new Error(`18a /api/me/active-sessions 未包含运行中会话 ${sAbortId}`);
        }

        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const abortItemB = await findSidebarSessionButton(pageB, sAbortId);
        await abortItemB.waitFor({ state: "visible", timeout: 8_000 });
        await abortItemB.click();

        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "visible", timeout: 8_000 });
        if (
          (await pageB.locator('textarea[aria-label="向运行中的助手发送补充指令"]').count()) !== 0 ||
          (await pageB.locator('[data-testid="composer-stop-btn"]').count()) !== 0
        ) {
          throw new Error("18a 观察者未接管前不应显示纠偏输入框或停止按钮");
        }

        // 验证设备 B 实时增量接收流式文本，而不是只渲染打开时的静态历史
        const initialStreamLen = await pageB.evaluate(() => {
          const blocks = document.querySelectorAll('[data-message-role="assistant"] [data-testid="editorial-prose-block"]');
          const last = blocks[blocks.length - 1];
          return (last?.textContent || "").length;
        });
        await pageB.waitForFunction(
          (prevLen) => {
            const blocks = document.querySelectorAll('[data-message-role="assistant"] [data-testid="editorial-prose-block"]');
            const last = blocks[blocks.length - 1];
            return Boolean(last && (last.textContent || "").length > prevLen);
          },
          initialStreamLen,
          { timeout: 6_000 }
        );

        // 紧接着在 5s 窗口内接管并点击「停止」中止任务
        await pageB.getByTestId("remote-control-takeover-btn").click();
        await pageB.getByTestId("remote-control-confirm-bar").waitFor({ state: "visible", timeout: 5_000 });
        await pageB.getByTestId("remote-control-confirm-btn").click();
        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "hidden", timeout: 8_000 });

        const stopBtnB = pageB.locator('[data-testid="composer-stop-btn"]');
        await stopBtnB.waitFor({ state: "visible", timeout: 5_000 });
        await stopBtnB.click();
        await stopBtnB.waitFor({ state: "hidden", timeout: 10_000 });
        await pageB.locator('button[aria-label="发送消息"]').waitFor({ state: "visible", timeout: 10_000 });

        const detailAfterAbort = await rpc18("session.get", { sessionId: sAbortId }, "18a-detail-aborted");
        if (detailAfterAbort?.session?.status !== "paused") {
          throw new Error(`18a 设备 B 中止后会话状态应为 paused，实际: ${detailAfterAbort?.session?.status}`);
        }

        // 断言设备 A 已失权并进入「已在其他设备被接管」只读态
        const takenOverBannerA = page.getByTestId("remote-control-taken-over-banner");
        await takenOverBannerA.waitFor({ state: "visible", timeout: 8_000 });
        const bannerAText = (await takenOverBannerA.textContent()) ?? "";
        if (!bannerAText.includes("已在其他设备")) {
          throw new Error(`18a 设备 A 横幅未展示「已在其他设备被接管」: ${bannerAText}`);
        }
        if (
          (await page.locator('textarea[aria-label="向运行中的助手发送补充指令"]').count()) !== 0 ||
          (await page.locator('[data-testid="composer-stop-btn"]').count()) !== 0
        ) {
          throw new Error("18a 设备 A 被接管并中止后不应保留运行控制条");
        }
        const composerA = page.getByTestId("composer-input");
        await composerA.fill("被接管后不可发送的普通消息");
        if (!(await page.locator('button[aria-label="发送消息"]').isDisabled())) {
          throw new Error("18a 设备 A 被接管后普通消息发送按钮未禁用");
        }
        await composerA.fill("");

        const staleSteerOnAbort = await rpc18Raw(
          "session.steer",
          { sessionId: sAbortId, content: "stale-steer" },
          "18a-stale-steer",
          { "X-Harness-Client-Id": origControllerA }
        );
        if (!staleSteerOnAbort.json?.error) {
          throw new Error("18a 原设备 clientId 在失权后仍被允许调用 session.steer");
        }

        const abortTelemetry = await collectDomTelemetry(page);
        if (abortTelemetry.horizontalOverflowPx > 0 || abortTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`18a 设备 A 只读被接管态遥测异常: ${JSON.stringify(abortTelemetry)}`);
        }
        const abortDeviceAShot = await snap(page, "18a-remote-takeover-abort-device-a-readonly.png");

        // 阶段 B：第二客户端接管 running 会话并发送 mid-flight steering + 原设备失权 + 双端同步完成
        const knownBeforeSteer = new Set((await rpc18("session.list", {}, "18b-before-list")).map((s) => s.id));
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await sendPrompt(page, "[slow-tool:4800] 远程接管实时纠偏门禁");

        const sSteer = await pollSessionUntil(
          (s) => !knownBeforeSteer.has(s.id) && s.status === "running",
          "sSteer running"
        );
        const sSteerId = sSteer.id;
        const steerControllerA = sSteer.control?.controllerClientId ?? origControllerA;
        createdSessionIds.push(sSteerId);

        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const steerItemB = await findSidebarSessionButton(pageB, sSteerId);
        await steerItemB.waitFor({ state: "visible", timeout: 8_000 });
        await steerItemB.click();

        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByTestId("remote-control-takeover-btn").click();
        await pageB.getByTestId("remote-control-confirm-bar").waitFor({ state: "visible", timeout: 5_000 });
        await pageB.getByTestId("remote-control-confirm-btn").click();

        await page.getByTestId("remote-control-taken-over-banner").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "hidden", timeout: 8_000 });

        const staleSteerBPhase = await rpc18Raw(
          "session.steer",
          { sessionId: sSteerId, content: "stale-a-steer" },
          "18b-stale-steer",
          { "X-Harness-Client-Id": steerControllerA }
        );
        if (!staleSteerBPhase.json?.error) {
          throw new Error("18b 原设备在被接管后仍能发送 session.steer");
        }

        const steerInputB = pageB.locator('textarea[aria-label="向运行中的助手发送补充指令"]');
        await steerInputB.waitFor({ state: "visible", timeout: 8_000 });
        await steerInputB.fill("门禁173跨端纠偏生效");
        await pageB.locator('button[aria-label="发送补充指令"]').click();

        await pageB
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "门禁173跨端纠偏生效" })
          .waitFor({ state: "visible", timeout: 15_000 });
        await page
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "门禁173跨端纠偏生效" })
          .waitFor({ state: "visible", timeout: 15_000 });
        await pageB
          .locator('[data-testid="agent-activity-bar"][data-activity-state="complete"]')
          .last()
          .waitFor({ state: "attached", timeout: 10_000 });

        const steerTelemetry = await collectDomTelemetry(pageB);
        if (steerTelemetry.horizontalOverflowPx > 0 || steerTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`18b 纠偏同步后遥测异常: ${JSON.stringify(steerTelemetry)}`);
        }
        const steerSyncedShot = await snap(pageB, "18b-remote-takeover-steer-synced.png");

        // 阶段 C-1：awaiting_approval 跨设备接管与批准恢复
        const knownBeforeApproval = new Set((await rpc18("session.list", {}, "18c1-before-list")).map((s) => s.id));
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await selectCustomOption(
          page,
          page.locator('[data-select-trigger="true"][aria-label="执行权限模式"]'),
          "manual"
        );
        await sendPrompt(page, "[write:/remote-approval-173.md] 跨设备审批门禁验证");

        const sApproval = await pollSessionUntil(
          (s) => !knownBeforeApproval.has(s.id) && s.status === "awaiting_approval",
          "sApproval awaiting_approval"
        );
        const sApprovalId = sApproval.id;
        createdSessionIds.push(sApprovalId);
        await page.locator("text=需要工具审批：write_file").waitFor({ state: "visible", timeout: 10_000 });

        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const approvalItemB = await findSidebarSessionButton(pageB, sApprovalId);
        await approvalItemB.waitFor({ state: "visible", timeout: 8_000 });
        await approvalItemB.click();

        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByTestId("interrupt-remote-readonly-notice").waitFor({ state: "visible", timeout: 8_000 });
        if (!(await pageB.locator('button:has-text("批准执行")').isDisabled())) {
          throw new Error("18c1 设备 B 未接管前「批准执行」按钮应为禁用态");
        }

        await pageB.getByTestId("remote-control-takeover-btn").click();
        await pageB.getByTestId("remote-control-confirm-btn").click();

        await page.getByTestId("remote-control-taken-over-banner").waitFor({ state: "visible", timeout: 8_000 });
        await page.getByTestId("interrupt-remote-readonly-notice").waitFor({ state: "visible", timeout: 8_000 });
        if (!(await page.locator('button:has-text("批准执行")').isDisabled())) {
          throw new Error("18c1 设备 A 被接管后「批准执行」按钮应转为禁用态");
        }
        await pageB.getByTestId("interrupt-remote-readonly-notice").waitFor({ state: "hidden", timeout: 8_000 });
        const approveBtnB = pageB.locator('button:has-text("批准执行")');
        if (await approveBtnB.isDisabled()) {
          throw new Error("18c1 设备 B 接管后「批准执行」按钮仍被禁用");
        }

        const approvalTelemetry = await collectDomTelemetry(pageB);
        if (approvalTelemetry.horizontalOverflowPx > 0 || approvalTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`18c1 审批接管界面遥测异常: ${JSON.stringify(approvalTelemetry)}`);
        }
        const approvalDeviceBShot = await snap(pageB, "18c-remote-takeover-approval-device-b.png");

        await approveBtnB.click();
        await pageB.locator("text=需要工具审批：write_file").waitFor({ state: "hidden", timeout: 15_000 });
        await page.locator("text=需要工具审批：write_file").waitFor({ state: "hidden", timeout: 15_000 });
        await pageB
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "write_file" })
          .waitFor({ state: "visible", timeout: 15_000 });
        await page
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "write_file" })
          .waitFor({ state: "visible", timeout: 15_000 });

        const detailAfterApproval = await rpc18("session.get", { sessionId: sApprovalId }, "18c1-after-detail");
        if (detailAfterApproval?.session?.status !== "idle") {
          throw new Error(`18c1 审批恢复后会话状态应为 idle，实际: ${detailAfterApproval?.session?.status}`);
        }
        const approvalEvents = Array.isArray(detailAfterApproval?.events) ? detailAfterApproval.events : [];
        const startedToolCounts = new Map();
        const approvalAstMessageIds = new Set();
        for (const env of approvalEvents) {
          const ev = env?.event;
          if (!ev) continue;
          if (ev.type === "tool.started") {
            startedToolCounts.set(ev.toolCallId, (startedToolCounts.get(ev.toolCallId) ?? 0) + 1);
          }
          if (
            (ev.type === "reasoning.delta" ||
              ev.type === "token.delta" ||
              ev.type === "tool.started" ||
              ev.type === "tool.completed" ||
              ev.type === "message.completed") &&
            ev.messageId
          ) {
            approvalAstMessageIds.add(ev.messageId);
          }
        }
        for (const [tcId, cnt] of startedToolCounts.entries()) {
          if (cnt > 1) {
            throw new Error(`18c1 审批恢复后 tool.started 出现重复 (${tcId}: ${cnt} 次)`);
          }
        }
        if (approvalAstMessageIds.size !== 1) {
          throw new Error(`18c1 审批恢复后应保持单个助手消息 ID，实际: ${Array.from(approvalAstMessageIds).join(",")}`);
        }
        const runningBarsB = await pageB.locator('[data-testid="agent-activity-bar"][data-activity-state="running"]').count();
        const runningBarsA = await page.locator('[data-testid="agent-activity-bar"][data-activity-state="running"]').count();
        if (runningBarsB > 0 || runningBarsA > 0) {
          throw new Error(`18c1 审批完成后不应残留 running 状态条 (A=${runningBarsA}, B=${runningBarsB})`);
        }
        const astCountB = await pageB.locator('[data-message-role="assistant"]').count();
        if (astCountB !== 1) {
          throw new Error(`18c1 审批完成后助手消息数量应为 1，实际: ${astCountB}`);
        }
        const approvalAfterShot = await snap(pageB, "18c-remote-takeover-approval-after.png");
        const writtenApprovalFile = await rpc18(
          "workspace.readFile",
          { sessionId: sApprovalId, path: "/remote-approval-173.md" },
          "18c1-read-file"
        );
        if (!String(writtenApprovalFile?.content ?? "").includes("跨设备审批门禁验证")) {
          throw new Error("18c1 批准执行后工作区文件未落盘预期内容");
        }

        // 阶段 C-2：awaiting_clarification 跨设备接管与澄清恢复
        const knownBeforeClarify = new Set((await rpc18("session.list", {}, "18c2-before-list")).map((s) => s.id));
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        const permSelectA = page.locator('[data-select-trigger="true"][aria-label="执行权限模式"]');
        if ((await permSelectA.getAttribute("data-value")) !== "auto") {
          await selectCustomOption(page, permSelectA, "auto");
        }
        await sendPrompt(page, "[clarify] 跨设备澄清门禁验证");

        const sClarify = await pollSessionUntil(
          (s) => !knownBeforeClarify.has(s.id) && s.status === "awaiting_clarification",
          "sClarify awaiting_clarification"
        );
        const sClarifyId = sClarify.id;
        createdSessionIds.push(sClarifyId);

        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const clarifyItemB = await findSidebarSessionButton(pageB, sClarifyId);
        await clarifyItemB.waitFor({ state: "visible", timeout: 8_000 });
        await clarifyItemB.click();

        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByTestId("interrupt-remote-readonly-notice").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.locator('button[role="radio"]:has-text("Markdown Report")').click();
        if (!(await pageB.locator('button:has-text("继续")').isDisabled())) {
          throw new Error("18c2 设备 B 未接管前澄清卡片「继续」按钮应保持禁用");
        }

        await pageB.getByTestId("remote-control-takeover-btn").click();
        await pageB.getByTestId("remote-control-confirm-btn").click();

        await page.getByTestId("remote-control-taken-over-banner").waitFor({ state: "visible", timeout: 8_000 });
        await page.getByTestId("interrupt-remote-readonly-notice").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByTestId("interrupt-remote-readonly-notice").waitFor({ state: "hidden", timeout: 8_000 });

        const continueClarifyB = pageB.locator('button:has-text("继续")');
        if (await continueClarifyB.isDisabled()) {
          throw new Error("18c2 设备 B 接管后澄清卡片「继续」按钮仍被禁用");
        }
        await continueClarifyB.click();

        await pageB.locator("text=Clarify task scope").waitFor({ state: "hidden", timeout: 15_000 });
        await page.locator("text=Clarify task scope").waitFor({ state: "hidden", timeout: 15_000 });
        await pageB
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "request_clarification" })
          .waitFor({ state: "visible", timeout: 15_000 });
        await page
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "request_clarification" })
          .waitFor({ state: "visible", timeout: 15_000 });
        const detailAfterClarify = await rpc18("session.get", { sessionId: sClarifyId }, "18c2-after-detail");
        if (detailAfterClarify?.session?.status !== "idle") {
          throw new Error(`18c2 澄清恢复后会话状态应为 idle，实际: ${detailAfterClarify?.session?.status}`);
        }

        // 阶段 D：无权限用户越权订阅/操控拦截与零内容泄漏（通过 Node fetch 执行，避免污染浏览器 httpErrors）
        const unauthEmail = "remote-unauth-173@tracking-harness.dev";
        const unauthPass = "UnauthPass123!";
        await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            email: unauthEmail,
            displayName: "Unauth Member 173",
            password: unauthPass,
            orgRole: "member"
          })
        });
        const unauthLoginRes = await fetch(`${controlPlaneUrl}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: unauthEmail, password: unauthPass, deviceLabel: "E2E 173 Unauth" })
        });
        if (!unauthLoginRes.ok) {
          throw new Error(`18d 无权限对照账号登录失败: HTTP ${unauthLoginRes.status}`);
        }
        const unauthTokens = await unauthLoginRes.json();
        const unauthToken = unauthTokens.accessToken;
        const unauthWsRes = await fetch(`${controlPlaneUrl}/api/me/workspaces`, {
          headers: { Authorization: `Bearer ${unauthToken}` }
        });
        const unauthWsList = await unauthWsRes.json();
        if (!Array.isArray(unauthWsList) || unauthWsList.length !== 0) {
          throw new Error(`18d 对照账号不应存在默认工作区: ${JSON.stringify(unauthWsList)}`);
        }
        const unauthOwnCreate = await rpc18Raw(
          "session.create",
          { title: "18d Unauth Own Session" },
          "18d-create-own",
          {},
          unauthToken
        );
        const unauthSessionId = unauthOwnCreate.json?.result?.id ?? "";
        try {
          const sensitiveNeedles = [
            "门禁173跨端纠偏生效",
            "跨设备审批门禁验证",
            "远程跨设备实时跟随与中止门禁",
            sSteerId,
            sApprovalId
          ];
          const assertNoLeak = (rawText, label) => {
            for (const needle of sensitiveNeedles) {
              if (rawText.includes(needle)) {
                throw new Error(`18d 越权响应 (${label}) 泄漏了他人会话内容: ${needle}`);
              }
            }
          };

          const unauthListRpc = await rpc18Raw("session.list", {}, "18d-session.list", {}, unauthToken);
          if (unauthListRpc.status !== 200) {
            throw new Error(`18d 对照账号自身 session.list 应返回 200，实际: ${unauthListRpc.status}`);
          }
          assertNoLeak(unauthListRpc.text, "rpc:session.list");

          for (const [method, params] of [
            ["session.get", { sessionId: sSteerId }],
            ["session.takeoverControl", { sessionId: sSteerId, clientId: "unauth-173" }],
            ["session.steer", { sessionId: sSteerId, content: "hijack" }],
            ["session.abort", { sessionId: sSteerId }],
            ["session.resumeApproval", { sessionId: sApprovalId, interruptId: "int-1", decision: "approve" }],
            ["session.resumeClarification", { sessionId: sClarifyId, interruptId: "int-2", answers: {} }]
          ]) {
            const forbiddenRpc = await rpc18Raw(
              method,
              params,
              `18d-${method}`,
              { "X-Harness-Client-Id": "unauth-173" },
              unauthToken
            );
            if (forbiddenRpc.status !== 403) {
              throw new Error(`18d 越权 RPC ${method} 应返回 403，实际: ${forbiddenRpc.status}`);
            }
            assertNoLeak(forbiddenRpc.text, `rpc:${method}`);
          }

          for (const purpose of ["ws", "sse", "terminal"]) {
            const ticketRes = await fetch(`${controlPlaneUrl}/api/auth/ws-ticket`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${unauthToken}`
              },
              body: JSON.stringify({ purpose, sessionId: sSteerId })
            });
            if (ticketRes.status !== 403) {
              throw new Error(`18d 越权申请 ${purpose} 票据应返回 403，实际: ${ticketRes.status}`);
            }
          }

          for (const [url, headers, label] of [
            [
              `${controlPlaneUrl}/events/${encodeURIComponent(sSteerId)}`,
              { Authorization: `Bearer ${unauthToken}` },
              "sse-bearer-other-session"
            ],
            [
              `${controlPlaneUrl}/events/${encodeURIComponent(sSteerId)}`,
              { Authorization: `Bearer ${unauthToken}`, "X-Session-Id": sSteerId },
              "sse-header-session"
            ]
          ]) {
            const sseForbidden = await fetch(url, { headers });
            const bodyText = await sseForbidden.text();
            if (sseForbidden.status !== 403) {
              throw new Error(`18d 越权 ${label} 应返回 403，实际: ${sseForbidden.status}`);
            }
            assertNoLeak(bodyText, label);
          }

          const unauthNoHeaderSse = await fetch(`${controlPlaneUrl}/events/${encodeURIComponent(sSteerId)}`);
          await unauthNoHeaderSse.body?.cancel().catch(() => {});
          if (unauthNoHeaderSse.status !== 401) {
            throw new Error(`18d 无鉴权访问 /events 应返回 401，实际: ${unauthNoHeaderSse.status}`);
          }

          const ownActiveRes = await fetch(`${controlPlaneUrl}/api/me/active-sessions`, {
            headers: { Authorization: `Bearer ${unauthToken}` }
          });
          const ownActiveText = await ownActiveRes.text();
          assertNoLeak(ownActiveText, "own-active-sessions");

          if (unauthSessionId) {
            const ownSseTicketRes = await fetch(`${controlPlaneUrl}/api/auth/ws-ticket`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${unauthToken}`
              },
              body: JSON.stringify({ purpose: "sse", sessionId: unauthSessionId })
            });
            const ownSseTicketJson = await ownSseTicketRes.json();
            if (ownSseTicketJson?.ticket) {
              const ac = new AbortController();
              const ownSseRes = await fetch(
                `${controlPlaneUrl}/events/${encodeURIComponent(sSteerId)}?ticket=${encodeURIComponent(ownSseTicketJson.ticket)}&afterSeq=0`,
                { signal: ac.signal }
              );
              const reader = ownSseRes.body?.getReader();
              let leakedChunk = "";
              if (reader) {
                const dec = new TextDecoder();
                const timer = setTimeout(() => ac.abort(), 300);
                try {
                  while (true) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    leakedChunk += dec.decode(value, { stream: true });
                  }
                } catch {
                  // abort expected
                } finally {
                  clearTimeout(timer);
                  await reader.cancel().catch(() => {});
                }
              }
              if (ownSseRes.status !== 403 && ownSseRes.status !== 401) {
                throw new Error(`18d 他人会话 SSE 票据访问目标会话应被拒绝，实际: ${ownSseRes.status}`);
              }
              assertNoLeak(leakedChunk, "own-ticket-cross-session-sse");
            }

            // workspaceId-only（缺少 sessionId）的 SSE 票据同样严禁打开其它目标会话事件流 (#457)
            const wsOnlySseTicketRes = await fetch(`${controlPlaneUrl}/api/auth/ws-ticket`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${unauthToken}`
              },
              body: JSON.stringify({ purpose: "sse", workspaceId: unauthSessionId })
            });
            const wsOnlySseTicketJson = await wsOnlySseTicketRes.json();
            if (wsOnlySseTicketJson?.ticket) {
              const ac = new AbortController();
              const wsOnlySseRes = await fetch(
                `${controlPlaneUrl}/events/${encodeURIComponent(sSteerId)}?ticket=${encodeURIComponent(wsOnlySseTicketJson.ticket)}&afterSeq=0`,
                { signal: ac.signal }
              );
              const reader = wsOnlySseRes.body?.getReader();
              let leakedChunk = "";
              if (reader) {
                const dec = new TextDecoder();
                const timer = setTimeout(() => ac.abort(), 300);
                try {
                  while (true) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    leakedChunk += dec.decode(value, { stream: true });
                  }
                } catch {
                  // abort expected
                } finally {
                  clearTimeout(timer);
                  await reader.cancel().catch(() => {});
                }
              }
              if (wsOnlySseRes.status !== 403) {
                throw new Error(`18d workspaceId-only SSE 票据访问他人会话应返回 403，实际: ${wsOnlySseRes.status}`);
              }
              assertNoLeak(leakedChunk, "ws-only-ticket-cross-session-sse");
            }

            // 18d-Terminal: 跨会话 / workspaceId-only / 错 purpose Terminal 握手门禁 (#461)
            const probeWsUpgrade = (pathWithQuery) =>
              new Promise((resolve, reject) => {
                const targetUrl = new URL(`${controlPlaneUrl}${pathWithQuery}`);
                const req = http.request(
                  {
                    hostname: targetUrl.hostname,
                    port: targetUrl.port,
                    path: `${targetUrl.pathname}${targetUrl.search}`,
                    method: "GET",
                    headers: {
                      Connection: "Upgrade",
                      Upgrade: "websocket",
                      "Sec-WebSocket-Key": Buffer.from("gate-461-ws-key!!").toString("base64"),
                      "Sec-WebSocket-Version": "13"
                    }
                  },
                  () => {}
                );
                const timer = setTimeout(() => {
                  req.destroy();
                  reject(new Error(`18d Terminal 握手探测超时: ${pathWithQuery}`));
                }, 5_000);
                req.on("upgrade", (_res, socket) => {
                  clearTimeout(timer);
                  socket.destroy();
                  reject(new Error(`18d Terminal 握手本应被拒绝却意外升级成功: ${pathWithQuery}`));
                });
                req.on("response", (res) => {
                  const chunks = [];
                  res.on("data", (chunk) => chunks.push(chunk));
                  res.on("end", () => {
                    clearTimeout(timer);
                    const bodyText = Buffer.concat(chunks).toString("utf8");
                    let json = null;
                    try {
                      json = JSON.parse(bodyText);
                    } catch {
                      json = null;
                    }
                    resolve({ statusCode: res.statusCode ?? 0, bodyText, json });
                  });
                });
                req.on("error", (err) => {
                  clearTimeout(timer);
                  reject(err);
                });
                req.end();
              });

            const issue18dTicket = async (payload) => {
              const res = await fetch(`${controlPlaneUrl}/api/auth/ws-ticket`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${unauthToken}`
                },
                body: JSON.stringify(payload)
              });
              const json = await res.json();
              return { status: res.status, ticket: json?.ticket };
            };

            const noTicketTerm = await probeWsUpgrade(`/ws/terminal/${encodeURIComponent(sSteerId)}`);
            if (noTicketTerm.statusCode !== 401 || noTicketTerm.json?.code !== "MISSING_WS_TICKET") {
              throw new Error(`18d 无票据访问 Terminal 应返回 401 MISSING_WS_TICKET，实际: ${JSON.stringify(noTicketTerm)}`);
            }

            const ownTermTicket = await issue18dTicket({ purpose: "terminal", sessionId: unauthSessionId });
            if (ownTermTicket.status !== 200 || !ownTermTicket.ticket) {
              throw new Error(`18d 申请自有会话 Terminal 票据失败: ${ownTermTicket.status}`);
            }
            const ownCrossTerm = await probeWsUpgrade(
              `/ws/terminal/${encodeURIComponent(sSteerId)}?ticket=${encodeURIComponent(ownTermTicket.ticket)}`
            );
            if (ownCrossTerm.statusCode !== 403 || ownCrossTerm.json?.code !== "TICKET_SESSION_MISMATCH") {
              throw new Error(`18d 他人会话 Terminal 票据跨会话应返回 403 TICKET_SESSION_MISMATCH，实际: ${JSON.stringify(ownCrossTerm)}`);
            }

            for (const termPath of [
              `/ws/terminal/${encodeURIComponent(sSteerId)}`,
              `/ws/terminal/${encodeURIComponent(sSteerId)}/term_1`
            ]) {
              const wsOnlyTermTicket = await issue18dTicket({
                purpose: "terminal",
                workspaceId: unauthSessionId
              });
              if (wsOnlyTermTicket.status !== 200 || !wsOnlyTermTicket.ticket) {
                throw new Error(`18d 申请 workspaceId-only Terminal 票据失败: ${wsOnlyTermTicket.status}`);
              }
              const wsOnlyTermRej = await probeWsUpgrade(
                `${termPath}?ticket=${encodeURIComponent(wsOnlyTermTicket.ticket)}`
              );
              if (wsOnlyTermRej.statusCode !== 403 || wsOnlyTermRej.json?.code !== "TICKET_SESSION_MISMATCH") {
                throw new Error(`18d workspaceId-only Terminal 票据跨会话应返回 403 TICKET_SESSION_MISMATCH，实际: ${JSON.stringify(wsOnlyTermRej)}`);
              }
            }

            const wrongPurposeWsTicket = await issue18dTicket({ purpose: "ws", sessionId: unauthSessionId });
            if (wrongPurposeWsTicket.status === 200 && wrongPurposeWsTicket.ticket) {
              const wrongPurposeSseRes = await fetch(
                `${controlPlaneUrl}/events/${encodeURIComponent(unauthSessionId)}?ticket=${encodeURIComponent(wrongPurposeWsTicket.ticket)}&afterSeq=0`
              );
              const wrongPurposeSseText = await wrongPurposeSseRes.text();
              let wrongPurposeSseJson = null;
              try {
                wrongPurposeSseJson = JSON.parse(wrongPurposeSseText);
              } catch {
                wrongPurposeSseJson = null;
              }
              if (wrongPurposeSseRes.status !== 403 || wrongPurposeSseJson?.code !== "TICKET_PURPOSE_MISMATCH") {
                throw new Error(`18d 错 purpose(ws) 票据访问 SSE 应返回 403 TICKET_PURPOSE_MISMATCH，实际: ${wrongPurposeSseRes.status} ${wrongPurposeSseText}`);
              }
              assertNoLeak(wrongPurposeSseText, "wrong-purpose-sse");
            }

            const wrongPurposeSseTicket = await issue18dTicket({ purpose: "sse", sessionId: unauthSessionId });
            if (wrongPurposeSseTicket.status === 200 && wrongPurposeSseTicket.ticket) {
              const wrongPurposeTermRej = await probeWsUpgrade(
                `/ws/terminal/${encodeURIComponent(unauthSessionId)}?ticket=${encodeURIComponent(wrongPurposeSseTicket.ticket)}`
              );
              if (wrongPurposeTermRej.statusCode !== 403 || wrongPurposeTermRej.json?.code !== "TICKET_PURPOSE_MISMATCH") {
                throw new Error(`18d 错 purpose(sse) 票据访问 Terminal 应返回 403 TICKET_PURPOSE_MISMATCH，实际: ${JSON.stringify(wrongPurposeTermRej)}`);
              }
            }
          }

          // 18d-Refresh: 使用独立登录会话验证并发 refresh CAS 竞态与重放吊销（不干扰 unauthToken 与 e2eAuth）(#461)
          const loginIsoSession = async (deviceLabel) => {
            const res = await fetch(`${controlPlaneUrl}/api/auth/login`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ email: unauthEmail, password: unauthPass, deviceLabel })
            });
            if (!res.ok) {
              throw new Error(`18d-Refresh 独立登录失败 (${deviceLabel}): HTTP ${res.status}`);
            }
            return res.json();
          };

          const raceTokens = await loginIsoSession("E2E 461 Refresh Race");
          const [raceRes1, raceRes2] = await Promise.all([
            fetch(`${controlPlaneUrl}/api/auth/refresh`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ refreshToken: raceTokens.refreshToken })
            }),
            fetch(`${controlPlaneUrl}/api/auth/refresh`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ refreshToken: raceTokens.refreshToken })
            })
          ]);
          const raceStatuses = [raceRes1.status, raceRes2.status].sort((a, b) => a - b);
          if (raceStatuses[0] !== 200 || raceStatuses[1] !== 401) {
            throw new Error(`18d 并发双刷 refresh 状态码应为 [200, 401]，实际: ${JSON.stringify(raceStatuses)}`);
          }
          const raceWinner = await (raceRes1.status === 200 ? raceRes1 : raceRes2).json();
          const raceLoser = await (raceRes1.status === 200 ? raceRes2 : raceRes1).json();
          if (raceLoser?.code !== "SESSION_REVOKED") {
            throw new Error(`18d 并发双刷败方错误码应为 SESSION_REVOKED，实际: ${JSON.stringify(raceLoser)}`);
          }
          const raceWinnerRefreshAfter = await fetch(`${controlPlaneUrl}/api/auth/refresh`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ refreshToken: raceWinner.refreshToken })
          });
          if (raceWinnerRefreshAfter.status !== 401) {
            throw new Error(`18d 并发冲突吊销后胜出者 refreshToken 应返回 401，实际: ${raceWinnerRefreshAfter.status}`);
          }
          const raceWinnerMeAfter = await fetch(`${controlPlaneUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${raceWinner.accessToken}` }
          });
          if (raceWinnerMeAfter.status !== 401) {
            throw new Error(`18d 并发冲突吊销后胜出者 accessToken 应返回 401，实际: ${raceWinnerMeAfter.status}`);
          }
          const raceOrigReplay = await fetch(`${controlPlaneUrl}/api/auth/refresh`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ refreshToken: raceTokens.refreshToken })
          });
          if (raceOrigReplay.status !== 401) {
            throw new Error(`18d 并发冲突后重放原 refreshToken 应返回 401，实际: ${raceOrigReplay.status}`);
          }

          const replayR0 = await loginIsoSession("E2E 461 Refresh Replay");
          const replayR1Res = await fetch(`${controlPlaneUrl}/api/auth/refresh`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ refreshToken: replayR0.refreshToken })
          });
          if (replayR1Res.status !== 200) {
            throw new Error(`18d 正常单跳 refresh 应返回 200，实际: ${replayR1Res.status}`);
          }
          const replayR1 = await replayR1Res.json();
          const replayAttack = await fetch(`${controlPlaneUrl}/api/auth/refresh`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ refreshToken: replayR0.refreshToken })
          });
          const replayAttackJson = await replayAttack.json();
          if (replayAttack.status !== 401 || replayAttackJson?.code !== "SESSION_REVOKED") {
            throw new Error(`18d 重放已轮换 refreshToken 应返回 401 SESSION_REVOKED，实际: ${replayAttack.status} ${JSON.stringify(replayAttackJson)}`);
          }
          const replayR1After = await fetch(`${controlPlaneUrl}/api/auth/refresh`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ refreshToken: replayR1.refreshToken })
          });
          if (replayR1After.status !== 401) {
            throw new Error(`18d 重放吊销后子代 refreshToken 应返回 401，实际: ${replayR1After.status}`);
          }
          const unauthSiblingMe = await fetch(`${controlPlaneUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${unauthToken}` }
          });
          if (unauthSiblingMe.status !== 200) {
            throw new Error(`18d 重放吊销不应波及同账号兄弟设备会话，实际: ${unauthSiblingMe.status}`);
          }
        } finally {
          if (unauthSessionId) {
            await rpc18Raw("session.delete", { sessionId: unauthSessionId }, "18d-del-own", {}, unauthToken).catch(() => {});
          }
        }

        return {
          abortDeviceAShot,
          steerSyncedShot,
          approvalDeviceBShot,
          approvalAfterShot,
          telemetry: steerTelemetry,
          abortTelemetry,
          approvalTelemetry,
          unauthBlocked: true,
          sessionIds: { sAbortId, sSteerId, sApprovalId, sClarifyId }
        };
      } finally {
        await contextB.close().catch(() => {});
        for (const sid of createdSessionIds) {
          await rpc18Raw("session.delete", { sessionId: sid }, `18-del-${sid}`).catch(() => {});
        }
        if (switchedModel && origSettings?.activeModelId) {
          await rpc18Raw("settings.update", { activeModelId: origSettings.activeModelId }, "18-restore-model").catch(() => {});
        }
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    // 20. Issue #210：关闭默认远程接管后，第二设备接手运行中会话的拒绝路径与原设备保持控制权门禁
    await runScenario(scenarios, "20-remote-takeover-denied-when-disabled", async () => {
      const rpc20Raw = async (method, params, id, extraHeaders = {}) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`,
            ...extraHeaders
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const text = await res.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        return { status: res.status, text, json };
      };

      const rpc20 = async (method, params, id, extraHeaders = {}) => {
        const res = await rpc20Raw(method, params, id, extraHeaders);
        if (!res.json || res.json.error) {
          throw new Error(`RPC ${method} 失败 (HTTP ${res.status}): ${res.text}`);
        }
        return res.json.result;
      };

      const expandSidebarIfNeeded = async (targetPage) => {
        await targetPage
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        const sidebar = targetPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          await targetPage.locator('button[aria-label="展开左侧导航栏"]').click();
          await sidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        return sidebar;
      };

      const pollSessionUntil = async (predicate, label, timeoutMs = 12_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const list = await rpc20("session.list", {}, `20-poll-${Date.now()}`);
          const hit = Array.isArray(list) ? list.find(predicate) : null;
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 60));
        }
        throw new Error(`20 轮询会话超时: ${label}`);
      };

      const origSettings = await rpc20("settings.get", {}, "20-orig-settings");
      const origWorktreePrefs = origSettings?.worktreePreferences ?? {
        worktreeBranchPrefix: "th/",
        defaultUseWorktree: false,
        defaultAllowRemoteControl: true
      };
      const mockModel = (origSettings?.models ?? []).find(
        (m) => m.enabled && (m.provider === "mock" || String(m.model).includes("mock"))
      );
      let switchedModel = false;
      let sDeniedId = "";
      const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await contextB.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
      const pageB = await contextB.newPage();
      attachListeners(pageB, "web-device-b-20");

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await expandSidebarIfNeeded(page);

        if (mockModel && origSettings?.activeModelId !== mockModel.id) {
          await rpc20("settings.update", { activeModelId: mockModel.id }, "20-set-mock-model");
          switchedModel = true;
          await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
          await expandSidebarIfNeeded(page);
        }

        // 1. 设备 B 独立上下文完成同账号 SSO 登录
        await pageB.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await pageB.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popupB] = await Promise.all([
          contextB.waitForEvent("page", { timeout: 15_000 }),
          pageB.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popupB.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popupB.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popupB.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popupB.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popupB.locator('button[type="submit"]').click();
        await expandSidebarIfNeeded(pageB);

        // 2. 云端模式下「Git Worktree」菜单已隐藏，通过 RPC 关闭「新建会话默认允许远程接管」并刷新验证持久化生效
        await page.locator('button[title="设置"]').click();
        const settingsDialog = page.locator('div[role="dialog"][aria-label="设置"]');
        await settingsDialog.waitFor({ state: "visible", timeout: 8_000 });
        if ((await settingsDialog.getByTestId("settings-nav-worktree").count()) !== 0) {
          throw new Error("20 云端模式下设置菜单不应显示 Git Worktree 入口 (#435)");
        }

        const settingsTelemetry = await collectDomTelemetry(page);
        if (settingsTelemetry.horizontalOverflowPx > 0 || settingsTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`20 设置界面遥测异常: ${JSON.stringify(settingsTelemetry)}`);
        }
        const settingsShot = await snap(page, "20a-remote-takeover-disabled-settings.png");
        await closeAnyModal(page);
        await settingsDialog.waitFor({ state: "hidden", timeout: 5_000 });

        await rpc20(
          "settings.update",
          {
            worktreePreferences: {
              worktreeBranchPrefix: origWorktreePrefs.worktreeBranchPrefix ?? "th/",
              defaultUseWorktree: origWorktreePrefs.defaultUseWorktree ?? false,
              defaultAllowRemoteControl: false
            }
          },
          "20-disable-default-remote-control"
        );
        const persistedSettings = await rpc20("settings.get", {}, "20-check-settings-persisted");
        if (persistedSettings?.worktreePreferences?.defaultAllowRemoteControl !== false) {
          throw new Error(
            `20 设置保存后 settings.get 返回 defaultAllowRemoteControl=${String(
              persistedSettings?.worktreePreferences?.defaultAllowRemoteControl
            )}`
          );
        }
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await expandSidebarIfNeeded(page);

        // 3. 设备 A 新建云端会话并发起慢速运行任务，验证继承 allowRemoteControl=false
        const knownBefore20 = new Set((await rpc20("session.list", {}, "20-before-list")).map((s) => s.id));
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await sendPrompt(page, "[slow-tool:5000] 关闭远程接管拒绝门禁验证");

        const sDenied = await pollSessionUntil(
          (s) => !knownBefore20.has(s.id) && s.status === "running",
          "sDenied running"
        );
        sDeniedId = sDenied.id;
        const origControllerA = sDenied.control?.controllerClientId ?? "";
        if (!origControllerA) {
          throw new Error("20 设备 A 新建运行中会话缺少 controllerClientId");
        }
        if (sDenied.control?.allowRemoteControl !== false || sDenied.control?.controlEpoch !== 1) {
          throw new Error(`20 新建会话未继承关闭远程接管策略: ${JSON.stringify(sDenied.control)}`);
        }

        const activeRes = await fetch(
          `${controlPlaneUrl}/api/me/active-sessions`,
          { headers: { Authorization: `Bearer ${e2eAuth.accessToken}` } }
        );
        const activeRows = await activeRes.json();
        const activeMatch = Array.isArray(activeRows) ? activeRows.find((r) => r?.session?.id === sDeniedId) : null;
        if (!activeMatch || activeMatch.session?.control?.allowRemoteControl !== false) {
          throw new Error(`20 /api/me/active-sessions 未暴露 allowRemoteControl=false: ${JSON.stringify(activeMatch)}`);
        }

        // 4. 在 5000ms 运行窗口内先通过后端 RPC 验证硬拒绝（Node fetch 避免污染浏览器 httpErrors）
        const expectedDeniedMsg = "该会话未开启远程接管，无法从其他窗口接手。";
        const devBHeaders = { "X-Harness-Client-Id": "e2e-210-device-b" };
        for (const [method, params, id] of [
          ["session.takeoverControl", { sessionId: sDeniedId, clientId: "e2e-210-device-b", deviceLabel: "设备 B" }, "20-deny-takeover"],
          ["session.steer", { sessionId: sDeniedId, content: "非法跨设备纠偏210" }, "20-deny-steer"],
          ["session.abort", { sessionId: sDeniedId }, "20-deny-abort"]
        ]) {
          const deniedRes = await rpc20Raw(method, params, id, devBHeaders);
          const errMsg = deniedRes.json?.error?.message ?? "";
          if (!errMsg.includes(expectedDeniedMsg)) {
            throw new Error(`20 第二设备调用 ${method} 未按预期被拒绝: ${deniedRes.text}`);
          }
        }

        const detailAfterRpcDeny = await rpc20("session.get", { sessionId: sDeniedId }, "20-after-rpc-deny");
        if (
          detailAfterRpcDeny?.session?.status !== "running" ||
          detailAfterRpcDeny?.session?.control?.controllerClientId !== origControllerA ||
          detailAfterRpcDeny?.session?.control?.controlEpoch !== 1 ||
          detailAfterRpcDeny?.session?.control?.allowRemoteControl !== false
        ) {
          throw new Error(`20 拒绝后会话控制权或状态异常: ${JSON.stringify(detailAfterRpcDeny?.session)}`);
        }

        const auditRes = await fetch(`${controlPlaneUrl}/api/admin/audit-logs?action=session.control.takeover&limit=50`, {
          headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
        });
        if (!auditRes.ok) {
          throw new Error(`20 查询审计日志失败: HTTP ${auditRes.status}`);
        }
        const auditData = await auditRes.json();
        const falseTakeoverAudit = (auditData?.items ?? []).find((item) => item?.targetId === sDeniedId);
        if (falseTakeoverAudit) {
          throw new Error(`20 被拒绝的接管不应产生成功审计日志: ${JSON.stringify(falseTakeoverAudit)}`);
        }

        // 5. 设备 B 前端界面发现运行中会话并打开，验证显示「未开放接管」且无任何接管/操控入口
        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const deniedItemB = await findSidebarSessionButton(pageB, sDeniedId);
        await deniedItemB.waitFor({ state: "visible", timeout: 8_000 });
        const sidebarItemTextB = (await deniedItemB.textContent()) ?? "";
        if (!sidebarItemTextB.includes("未开放接管") || sidebarItemTextB.includes("可接管")) {
          throw new Error(`20 设备 B 侧边栏状态标签异常: ${sidebarItemTextB}`);
        }
        await deniedItemB.click();

        const observerBannerB = pageB.getByTestId("remote-control-observer-banner");
        await observerBannerB.waitFor({ state: "visible", timeout: 8_000 });
        const observerBannerTextB = (await observerBannerB.textContent()) ?? "";
        if (!observerBannerTextB.includes("未开放远程接管")) {
          throw new Error(`20 设备 B 横幅未展示「未开放远程接管」: ${observerBannerTextB}`);
        }
        if (
          (await pageB.getByTestId("remote-control-takeover-btn").count()) !== 0 ||
          (await pageB.getByTestId("remote-control-confirm-bar").count()) !== 0 ||
          (await pageB.locator('textarea[aria-label="向运行中的助手发送补充指令"]').count()) !== 0 ||
          (await pageB.locator('[data-testid="composer-stop-btn"]').count()) !== 0
        ) {
          throw new Error("20 未开放远程接管时设备 B 不得展示接管按钮、确认条、纠偏输入框或停止按钮");
        }

        const composerB = pageB.getByTestId("composer-input");
        await composerB.fill("未开放接管不可发送");
        if (!(await pageB.locator('button[aria-label="发送消息"]').isDisabled())) {
          throw new Error("20 设备 B 在未开放远程接管只读态下发送按钮未禁用");
        }
        await composerB.fill("");

        const deniedDeviceBTelemetry = await collectDomTelemetry(pageB);
        if (deniedDeviceBTelemetry.horizontalOverflowPx > 0 || deniedDeviceBTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`20 设备 B 未开放接管界面遥测异常: ${JSON.stringify(deniedDeviceBTelemetry)}`);
        }
        const deniedDeviceBShot = await snap(pageB, "20b-remote-takeover-denied-device-b.png");

        // 6. 原设备 A 保持唯一控制权并发送纠偏，双端同步完成且不包含非法跨设备指令
        if ((await page.getByTestId("remote-control-taken-over-banner").count()) !== 0) {
          throw new Error("20 原设备 A 不应出现被接管横幅");
        }
        const steerInputA = page.locator('textarea[aria-label="向运行中的助手发送补充指令"]');
        await steerInputA.waitFor({ state: "visible", timeout: 5_000 });
        await steerInputA.fill("原设备保持控制权210");
        await page.locator('button[aria-label="发送补充指令"]').click();

        await page
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "原设备保持控制权210" })
          .waitFor({ state: "visible", timeout: 15_000 });
        await pageB
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "原设备保持控制权210" })
          .waitFor({ state: "visible", timeout: 15_000 });
        await page
          .locator('[data-testid="agent-activity-bar"][data-activity-state="complete"]')
          .last()
          .waitFor({ state: "attached", timeout: 10_000 });

        const finalTextA = (await page.locator('[data-message-role="assistant"]').last().textContent()) ?? "";
        const finalTextB = (await pageB.locator('[data-message-role="assistant"]').last().textContent()) ?? "";
        if (finalTextA.includes("非法跨设备纠偏210") || finalTextB.includes("非法跨设备纠偏210")) {
          throw new Error("20 非法跨设备纠偏文本竟出现在助手回复中");
        }

        const detailAfterFinish = await rpc20("session.get", { sessionId: sDeniedId }, "20-after-finish");
        if (
          detailAfterFinish?.session?.status !== "idle" ||
          detailAfterFinish?.session?.control?.controllerClientId !== origControllerA ||
          detailAfterFinish?.session?.control?.controlEpoch !== 1 ||
          detailAfterFinish?.session?.control?.allowRemoteControl !== false
        ) {
          throw new Error(`20 完成后会话控制权或状态异常: ${JSON.stringify(detailAfterFinish?.session)}`);
        }
        const finishedDeviceAShot = await snap(page, "20c-remote-takeover-denied-device-a-finished.png");

        // 7. 会话回到 idle 后，第二设备尝试 session.send 仍必须被拒绝且 epoch 不递增
        const idleDeniedSend = await rpc20Raw(
          "session.send",
          { sessionId: sDeniedId, content: "空窗期跨设备发送210" },
          "20-idle-deny-send",
          devBHeaders
        );
        if (!(idleDeniedSend.json?.error?.message ?? "").includes(expectedDeniedMsg)) {
          throw new Error(`20 会话 idle 后第二设备 send 未被拒绝: ${idleDeniedSend.text}`);
        }
        const detailAfterIdleDeny = await rpc20("session.get", { sessionId: sDeniedId }, "20-after-idle-deny");
        if (detailAfterIdleDeny?.session?.control?.controlEpoch !== 1) {
          throw new Error(`20 idle 拒绝后 controlEpoch 异常递增: ${JSON.stringify(detailAfterIdleDeny?.session?.control)}`);
        }

        return {
          settingsShot,
          deniedDeviceBShot,
          finishedDeviceAShot,
          telemetry: deniedDeviceBTelemetry,
          settingsTelemetry,
          deniedSessionId: sDeniedId
        };
      } finally {
        await contextB.close().catch(() => {});
        if (sDeniedId) {
          await rpc20Raw("session.delete", { sessionId: sDeniedId }, `20-del-${sDeniedId}`).catch(() => {});
        }
        await rpc20Raw(
          "settings.update",
          {
            worktreePreferences: {
              worktreeBranchPrefix: origWorktreePrefs.worktreeBranchPrefix ?? "th/",
              defaultUseWorktree: origWorktreePrefs.defaultUseWorktree ?? false,
              defaultAllowRemoteControl: origWorktreePrefs.defaultAllowRemoteControl ?? true
            },
            ...(switchedModel && origSettings?.activeModelId ? { activeModelId: origSettings.activeModelId } : {})
          },
          "20-restore-settings"
        ).catch(() => {});
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    // 21. Issue #211：关闭远程接管后，跨设备仍可完成 Human Takeover 的交还与取消（运行态仍禁抢权）
    await runScenario(scenarios, "21-human-takeover-when-remote-control-disabled", async () => {
      const rpc21Raw = async (method, params, id, extraHeaders = {}) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`,
            ...extraHeaders
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const text = await res.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        return { status: res.status, text, json };
      };

      const rpc21 = async (method, params, id, extraHeaders = {}) => {
        const res = await rpc21Raw(method, params, id, extraHeaders);
        if (!res.json || res.json.error) {
          throw new Error(`RPC ${method} 失败 (HTTP ${res.status}): ${res.text}`);
        }
        return res.json.result;
      };

      const expandSidebarIfNeeded = async (targetPage) => {
        await targetPage
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        const sidebar = targetPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          await targetPage.locator('button[aria-label="展开左侧导航栏"]').click();
          await sidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        return sidebar;
      };

      const pollSessionUntil = async (predicate, label, timeoutMs = 15_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const list = await rpc21("session.list", {}, `21-poll-${Date.now()}`);
          const hit = Array.isArray(list) ? list.find(predicate) : null;
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 60));
        }
        throw new Error(`21 轮询会话超时: ${label}`);
      };

      const pollDetailUntil = async (sessionId, predicate, label, timeoutMs = 15_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const detail = await rpc21("session.get", { sessionId }, `21-detail-${Date.now()}`);
          if (predicate(detail)) return detail;
          await new Promise((r) => setTimeout(r, 60));
        }
        throw new Error(`21 轮询会话详情超时: ${label}`);
      };

      const origSettings = await rpc21("settings.get", {}, "21-orig-settings");
      const origWorktreePrefs = origSettings?.worktreePreferences ?? {
        worktreeBranchPrefix: "th/",
        defaultUseWorktree: false,
        defaultAllowRemoteControl: true
      };
      const mockModel = (origSettings?.models ?? []).find(
        (m) => m.enabled && (m.provider === "mock" || String(m.model).includes("mock"))
      );
      let switchedModel = false;
      let takeoverSessionId = "";
      const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await contextB.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
      const pageB = await contextB.newPage();
      attachListeners(pageB, "web-device-b-21");

      const resumePayloadsB = [];
      pageB.on("request", (req) => {
        if (req.url().endsWith("/rpc") && req.postData()?.includes("session.resumeTakeover")) {
          try {
            resumePayloadsB.push(JSON.parse(req.postData() || "{}").params ?? null);
          } catch {
            // 忽略非 JSON 请求
          }
        }
      });

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await expandSidebarIfNeeded(page);

        await rpc21(
          "settings.update",
          {
            worktreePreferences: {
              worktreeBranchPrefix: origWorktreePrefs.worktreeBranchPrefix ?? "th/",
              defaultUseWorktree: origWorktreePrefs.defaultUseWorktree ?? false,
              defaultAllowRemoteControl: false
            },
            ...(mockModel && origSettings?.activeModelId !== mockModel.id
              ? { activeModelId: mockModel.id }
              : {})
          },
          "21-disable-remote-control"
        );
        if (mockModel && origSettings?.activeModelId !== mockModel.id) {
          switchedModel = true;
          await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
          await expandSidebarIfNeeded(page);
        }

        // 1. 设备 B 独立上下文完成同账号 SSO 登录
        await pageB.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await pageB.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popupB] = await Promise.all([
          contextB.waitForEvent("page", { timeout: 15_000 }),
          pageB.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popupB.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popupB.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popupB.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popupB.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popupB.locator('button[type="submit"]').click();
        await expandSidebarIfNeeded(pageB);

        // 2. 设备 A 新建云端会话（继承 allowRemoteControl=false）并触发 Human Takeover
        const knownBefore21 = new Set((await rpc21("session.list", {}, "21-before-list")).map((s) => s.id));
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await sendPrompt(page, "[takeover] 关闭远程接管下的跨设备人工接管交还");
        await page
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });

        const sTakeover = await pollSessionUntil(
          (s) => !knownBefore21.has(s.id) && s.status === "awaiting_takeover",
          "awaiting_takeover with allowRemoteControl=false"
        );
        takeoverSessionId = sTakeover.id;
        const origControllerA = sTakeover.control?.controllerClientId ?? "";
        if (!origControllerA || sTakeover.control?.allowRemoteControl !== false || sTakeover.control?.controlEpoch !== 1) {
          throw new Error(`21 会话控制策略未正确继承 allowRemoteControl=false: ${JSON.stringify(sTakeover.control)}`);
        }

        // 3. 设备 B 打开该会话，校验仅展示「待接管」且无观察者抢权横幅；只关闭接管面板不得提交 resumeTakeover
        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const takeoverRowB = await findSidebarSessionButton(pageB, takeoverSessionId);
        await takeoverRowB.waitFor({ state: "visible", timeout: 10_000 });
        const rowTextB = (await takeoverRowB.textContent()) ?? "";
        if (!rowTextB.includes("待接管") || rowTextB.includes("未开放接管")) {
          throw new Error(`21 设备 B 侧边栏 awaiting_takeover 标签异常: ${rowTextB}`);
        }
        await takeoverRowB.click();
        await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 10_000 });
        if ((await pageB.getByTestId("remote-control-observer-banner").count()) !== 0) {
          throw new Error("21 awaiting_takeover 下不应出现 remote-control-observer-banner 阻断接管操作");
        }

        await pageB.locator('[data-testid="takeover-close-pane-btn"]').click();
        await pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 5_000 });
        if (resumePayloadsB.length !== 0) {
          throw new Error(`21 仅收起接管面板不应发送 session.resumeTakeover: ${JSON.stringify(resumePayloadsB)}`);
        }
        const detailAfterClosePane = await rpc21("session.get", { sessionId: takeoverSessionId }, "21-after-close-pane");
        if (detailAfterClosePane?.session?.status !== "awaiting_takeover") {
          throw new Error(`21 仅收起面板后后端状态应维持 awaiting_takeover: ${JSON.stringify(detailAfterClosePane?.session)}`);
        }
        if (!(await page.locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]').isVisible())) {
          throw new Error("21 设备 B 收起面板后设备 A 接管界面应仍保持挂起");
        }

        await pageB.locator('[data-testid="composer-reopen-takeover-btn"]').click();
        await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 5_000 });

        const completeBtnB = pageB.locator('[data-testid="takeover-complete-btn"]');
        const cancelBtnB = pageB.locator('[data-testid="takeover-cancel-btn"]');
        await completeBtnB.waitFor({ state: "visible", timeout: 5_000 });
        if ((await completeBtnB.isDisabled()) || (await cancelBtnB.isDisabled())) {
          throw new Error("21 关闭远程接管时设备 B 的交还与取消按钮均不应禁用");
        }
        const completeTextB = (await completeBtnB.textContent()) ?? "";
        const cancelTextB = (await cancelBtnB.textContent()) ?? "";
        if (!completeTextB.includes("交还继续") || completeTextB.includes("Agent") || !cancelTextB.includes("取消接管")) {
          throw new Error(`21 接管按钮文案不符合 #399: complete=${completeTextB}, cancel=${cancelTextB}`);
        }

        const deviceBTelemetry = await collectDomTelemetry(pageB);
        if (deviceBTelemetry.horizontalOverflowPx > 0 || deviceBTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 设备 B 接管画面遥测异常: ${JSON.stringify(deviceBTelemetry)}`);
        }
        const deviceBShot = await snap(pageB, "21a-human-takeover-remote-closed-device-b.png");

        // Node fetch 确认 awaiting_takeover 下 session.takeoverControl 仍被拒绝
        const expectedDeniedMsg = "该会话未开启远程接管，无法从其他窗口接手。";
        const devBHeaders = { "X-Harness-Client-Id": "e2e-211-device-b" };
        const deniedControlTakeover = await rpc21Raw(
          "session.takeoverControl",
          { sessionId: takeoverSessionId, clientId: "e2e-211-device-b", deviceLabel: "设备 B" },
          "21-deny-takeover-control",
          devBHeaders
        );
        if (!(deniedControlTakeover.json?.error?.message ?? "").includes(expectedDeniedMsg)) {
          throw new Error(`21 关闭远程接管时 session.takeoverControl 未被拒绝: ${deniedControlTakeover.text}`);
        }

        // 4. 设备 B 点击「我已完成，交还 Agent」-> 两端同步收起且原设备 A 保持控制权
        await completeBtnB.click();
        await pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 });
        await page.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 });
        await page
          .locator('[data-testid="composer-interrupt-guard"]')
          .waitFor({ state: "detached", timeout: 10_000 });

        if (resumePayloadsB.length !== 1 || resumePayloadsB[0]?.resolution !== "resumed") {
          throw new Error(`21 设备 B 交还载荷异常: ${JSON.stringify(resumePayloadsB)}`);
        }

        const detailAfterResumed = await pollDetailUntil(
          takeoverSessionId,
          (d) => d?.session?.status === "idle",
          "idle after resumed"
        );
        if (
          detailAfterResumed.session.control?.controllerClientId !== origControllerA ||
          detailAfterResumed.session.control?.controlEpoch !== 1 ||
          detailAfterResumed.session.control?.allowRemoteControl !== false ||
          !detailAfterResumed.events?.some(
            (e) => e.event?.type === "takeover.resolved" && e.event?.resolution === "resumed"
          )
        ) {
          throw new Error(`21 交还后控制权或 takeover.resolved 事件异常: ${JSON.stringify(detailAfterResumed.session)}`);
        }
        if ((await page.getByTestId("remote-control-taken-over-banner").count()) !== 0) {
          throw new Error("21 交还后原设备 A 不应误进入被接管态");
        }

        const deviceASyncedTelemetry = await collectDomTelemetry(page);
        if (deviceASyncedTelemetry.horizontalOverflowPx > 0 || deviceASyncedTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 设备 A 交还同步后遥测异常: ${JSON.stringify(deviceASyncedTelemetry)}`);
        }
        const deviceASyncedShot = await snap(page, "21b-human-takeover-remote-closed-device-a-synced.png");

        // 5. 原设备 A 再次触发登录接管 -> 设备 B 点击「取消接管」(aborted)，两端同步收起并恢复空闲
        await sendPrompt(page, "[takeover:login] 关闭远程接管下的跨设备人工接管取消");
        await page
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });

        await cancelBtnB.click();
        await pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 });
        await page.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 });

        if (resumePayloadsB.length !== 2 || resumePayloadsB[1]?.resolution !== "aborted") {
          throw new Error(`21 设备 B 取消接管载荷异常: ${JSON.stringify(resumePayloadsB)}`);
        }

        const detailAfterAborted = await pollDetailUntil(
          takeoverSessionId,
          (d) =>
            d?.session?.status === "idle" &&
            d.events?.some(
              (e) =>
                e.event?.type === "takeover.resolved" && e.event?.resolution === "aborted"
            ),
          "idle with takeover.resolved(aborted)"
        );
        const abortToolCompleted = [...(detailAfterAborted.events ?? [])]
          .reverse()
          .find((e) => e.event?.type === "tool.completed" && e.event?.toolName === "browser_request_takeover");
        if (!String(abortToolCompleted?.event?.result ?? "").includes("takeover_aborted")) {
          throw new Error(`21 取消接管未记录 takeover_aborted 结果: ${JSON.stringify(abortToolCompleted)}`);
        }
        if (
          detailAfterAborted.session.control?.controllerClientId !== origControllerA ||
          detailAfterAborted.session.control?.controlEpoch !== 1 ||
          detailAfterAborted.session.control?.allowRemoteControl !== false
        ) {
          throw new Error(`21 取消接管后原控制权受损: ${JSON.stringify(detailAfterAborted.session.control)}`);
        }

        // 6. 确认关闭远程接管时运行中会话仍严格禁止第二设备远程抢权
        await sendPrompt(page, "[slow-tool:2500] 确认关闭远程接管下运行中仍禁抢权");
        await pollSessionUntil(
          (s) => s.id === takeoverSessionId && s.status === "running",
          "running session still blocks remote takeover"
        );
        for (const [method, params, id] of [
          ["session.takeoverControl", { sessionId: takeoverSessionId, clientId: "e2e-211-device-b", deviceLabel: "设备 B" }, "21-run-deny-takeover"],
          ["session.steer", { sessionId: takeoverSessionId, content: "运行中非法纠偏211" }, "21-run-deny-steer"],
          ["session.abort", { sessionId: takeoverSessionId }, "21-run-deny-abort"]
        ]) {
          const deniedRes = await rpc21Raw(method, params, id, devBHeaders);
          if (!(deniedRes.json?.error?.message ?? "").includes(expectedDeniedMsg)) {
            throw new Error(`21 运行中第二设备调用 ${method} 未按预期被拒绝: ${deniedRes.text}`);
          }
        }
        await pollDetailUntil(takeoverSessionId, (d) => d?.session?.status === "idle", "idle after slow-tool");
        const abortedSyncedShot = await snap(page, "21c-human-takeover-remote-closed-aborted-synced.png");

        return {
          deviceBShot,
          deviceASyncedShot,
          abortedSyncedShot,
          deviceBTelemetry,
          deviceASyncedTelemetry,
          takeoverSessionId,
          resumePayloadsB
        };
      } finally {
        await contextB.close().catch(() => {});
        if (takeoverSessionId) {
          await rpc21Raw("session.delete", { sessionId: takeoverSessionId }, `21-del-${takeoverSessionId}`).catch(() => {});
        }
        await rpc21Raw(
          "settings.update",
          {
            worktreePreferences: {
              worktreeBranchPrefix: origWorktreePrefs.worktreeBranchPrefix ?? "th/",
              defaultUseWorktree: origWorktreePrefs.defaultUseWorktree ?? false,
              defaultAllowRemoteControl: origWorktreePrefs.defaultAllowRemoteControl ?? true
            },
            ...(switchedModel && origSettings?.activeModelId ? { activeModelId: origSettings.activeModelId } : {})
          },
          "21-restore-settings"
        ).catch(() => {});
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    // 23a. Issue #223：云端工作区列表与点开对话过渡骨架加载态（含浅/深双主题与失败重试）
    await runScenario(scenarios, "23a-cloud-session-loading-skeletons", async () => {
      const rpc23 = async (method, params, id) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`23a RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };

      const ensureSidebar = async () => {
        await page
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        const sidebar = page.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          await page.locator('button[aria-label="展开左侧导航栏"]').click();
          await sidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        return sidebar;
      };

      const createdIds = [];
      let delayMode = "none"; // "none" | "slow" | "error_get"
      let releaseSlowListGate = null;
      let slowListGatePromise = null;

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        const origSettings = await rpc23("settings.get", {}, "23a-orig-settings");
        const mockModel = (origSettings?.models ?? []).find(
          (m) => m.enabled && (m.provider === "mock" || String(m.model).includes("mock"))
        );
        if (mockModel && origSettings?.activeModelId !== mockModel.id) {
          await rpc23("settings.update", { activeModelId: mockModel.id }, "23a-set-mock");
        }

        // 确保工作区至少有 2 条带消息的历史会话
        const s1 = await rpc23("session.create", { title: "云端骨架验证会话 A" }, "23a-c1");
        const s2 = await rpc23("session.create", { title: "云端骨架验证会话 B" }, "23a-c2");
        createdIds.push(s1.id, s2.id);
        await rpc23("session.send", { sessionId: s1.id, content: "云端会话 A 首条消息" }, "23a-s1");
        await rpc23("session.send", { sessionId: s2.id, content: "云端会话 B 目标消息" }, "23a-s2");
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const d1 = await rpc23("session.get", { sessionId: s1.id }, `23a-p1-${Date.now()}`);
          const d2 = await rpc23("session.get", { sessionId: s2.id }, `23a-p2-${Date.now()}`);
          if (d1?.session?.status === "idle" && d2?.session?.status === "idle") break;
          await new Promise((r) => setTimeout(r, 80));
        }

        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        const sidebar = await ensureSidebar();
        const rowA = sidebar.locator(`[data-session-id="${s1.id}"] button`).first();
        const rowB = sidebar.locator(`[data-session-id="${s2.id}"] button`).first();
        await rowA.waitFor({ state: "visible", timeout: 8_000 });
        await rowB.waitFor({ state: "visible", timeout: 8_000 });
        await rowA.click();
        await page
          .locator('[data-message-role="assistant"]')
          .filter({ hasText: "云端会话 A 首条消息" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });

        await page.route("**/rpc", async (route) => {
          const req = route.request();
          let parsed = null;
          try {
            parsed = req.postDataJSON();
          } catch {
            parsed = null;
          }
          if (delayMode === "slow" && parsed && parsed.method === "session.list") {
            if (slowListGatePromise) {
              await slowListGatePromise;
            } else {
              await new Promise((r) => setTimeout(r, 1200));
            }
            await route.continue().catch(() => {});
            return;
          }
          if (delayMode === "slow" && parsed && parsed.method === "session.get") {
            await new Promise((r) => setTimeout(r, 1200));
            await route.continue().catch(() => {});
            return;
          }
          if (delayMode === "error_get" && parsed && parsed.method === "session.get") {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: parsed.id,
                error: { code: -32000, message: "模拟云端会话详情加载超时 (504)" }
              })
            });
            return;
          }
          await route.continue();
        });

        // 1. 列表慢查询（浅色主题）：重载重新触发冷列表拉取，校验列表骨架且不出现「暂无对话记录」
        slowListGatePromise = new Promise((resolve) => {
          releaseSlowListGate = resolve;
        });
        delayMode = "slow";
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await sidebar.waitFor({ state: "visible", timeout: 10_000 });
        const listSkeleton = sidebar.getByTestId("sidebar-sessions-skeleton");
        await listSkeleton.waitFor({ state: "visible", timeout: 8_000 });
        if ((await listSkeleton.getAttribute("aria-busy")) !== "true") {
          throw new Error("23a 列表骨架缺少 aria-busy=true");
        }
        if (((await sidebar.textContent()) ?? "").includes("暂无对话记录")) {
          throw new Error("23a 列表加载期间不应显示「暂无对话记录」");
        }
        const cloudListSkeletonShot = await snap(page, "23a-cloud-list-skeleton-light.png");

        if (releaseSlowListGate) {
          releaseSlowListGate();
          releaseSlowListGate = null;
          slowListGatePromise = null;
        }
        // 等待列表与首会话恢复
        await rowA.waitFor({ state: "visible", timeout: 10_000 });
        delayMode = "none";
        await rowA.click();
        await page
          .locator('[data-message-role="assistant"]')
          .filter({ hasText: "云端会话 A 首条消息" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });

        // 2. 深色主题下点开另一条会话：立即高亮、不闪空欢迎页与旧消息、展示对话骨架并在返回后落入真实消息
        await setWorkbenchTheme(page, "dark");
        await page.waitForTimeout(150);
        delayMode = "slow";
        await rowB.click();

        const rowBContainerClass = (await sidebar.locator(`[data-session-id="${s2.id}"]`).getAttribute("class")) ?? "";
        if (!rowBContainerClass.includes("bg-active")) {
          throw new Error(`23a 点击会话 B 后未立即呈现选中态: class=${rowBContainerClass}`);
        }
        if ((await page.getByTestId("empty-session-welcome-wrapper").count()) !== 0) {
          throw new Error("23a 点开会话等待期间不应闪出空会话欢迎页");
        }
        const chatSkeleton = page.getByTestId("chat-thread-skeleton");
        await chatSkeleton.waitFor({ state: "visible", timeout: 5_000 });
        if ((await chatSkeleton.getAttribute("aria-busy")) !== "true") {
          throw new Error("23a 对话骨架缺少 aria-busy=true");
        }
        const cloudChatSkeletonTelemetry = await collectDomTelemetry(page);
        if (cloudChatSkeletonTelemetry.horizontalOverflowPx > 0) {
          throw new Error(`23a 深色对话骨架布局溢出: ${JSON.stringify(cloudChatSkeletonTelemetry)}`);
        }
        const cloudChatSkeletonDarkShot = await snap(page, "23b-cloud-chat-skeleton-dark.png");

        await chatSkeleton.waitFor({ state: "hidden", timeout: 10_000 });
        await page
          .locator('[data-message-role="assistant"]')
          .filter({ hasText: "云端会话 B 目标消息" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });

        // 3. session.get 失败展示克制中文错误卡片并支持重试恢复（不含「同步失败」）
        delayMode = "error_get";
        await rowA.click();
        const errCard = page.getByTestId("chat-session-load-error");
        await errCard.waitFor({ state: "visible", timeout: 8_000 });
        const errCardText = (await errCard.textContent()) ?? "";
        if (errCardText.includes("同步失败")) {
          throw new Error(`23a 会话加载失败卡片不得含「同步失败」: ${errCardText}`);
        }
        delayMode = "none";
        await page.getByTestId("chat-session-load-retry-btn").click();
        await errCard.waitFor({ state: "hidden", timeout: 8_000 });
        await page
          .locator('[data-message-role="assistant"]')
          .filter({ hasText: "云端会话 A 首条消息" })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });

        return {
          cloudListSkeletonShot,
          cloudChatSkeletonDarkShot,
          cloudChatSkeletonTelemetry
        };
      } finally {
        delayMode = "none";
        if (releaseSlowListGate) {
          releaseSlowListGate();
          releaseSlowListGate = null;
          slowListGatePromise = null;
        }
        await page.unroute("**/rpc").catch(() => {});
        if (await setWorkbenchTheme(page, "light", { onlyIfVisible: true }).catch(() => false)) {
        }
        for (const sid of createdIds) {
          await rpc23("session.delete", { sessionId: sid }, `23a-del-${sid}`).catch(() => {});
        }
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    // 22. Issue #212：被接管后原设备收回控制权的反向互斥与实时同步门禁
    await runScenario(scenarios, "22-remote-control-reclaim-mutex", async () => {
      const rpc22Raw = async (method, params, id, extraHeaders = {}) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`,
            ...extraHeaders
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const text = await res.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        return { status: res.status, text, json };
      };

      const rpc22 = async (method, params, id, extraHeaders = {}) => {
        const res = await rpc22Raw(method, params, id, extraHeaders);
        if (!res.json || res.json.error) {
          throw new Error(`RPC ${method} 失败 (HTTP ${res.status}): ${res.text}`);
        }
        return res.json.result;
      };

      const expandSidebarIfNeeded = async (targetPage) => {
        await targetPage
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        const sidebar = targetPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await sidebar.isVisible().catch(() => false))) {
          await targetPage.locator('button[aria-label="展开左侧导航栏"]').click();
          await sidebar.waitFor({ state: "visible", timeout: 5_000 });
        }
        return sidebar;
      };

      const expandInspectorIfNeeded = async (targetPage) => {
        const inspector = targetPage.locator('aside[aria-label="右侧检查器"]');
        if (!(await inspector.isVisible().catch(() => false))) {
          await targetPage.locator('button[title="展开右侧检查器"]').click();
          await inspector.waitFor({ state: "visible", timeout: 5_000 });
        }
        return inspector;
      };

      const pollSessionUntil = async (predicate, label, timeoutMs = 12_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const list = await rpc22("session.list", {}, `22-poll-${Date.now()}`);
          const hit = Array.isArray(list) ? list.find(predicate) : null;
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 60));
        }
        throw new Error(`22 轮询会话超时: ${label}`);
      };

      const pollDetailUntil = async (sid, predicate, label, timeoutMs = 16_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const detail = await rpc22("session.get", { sessionId: sid }, `22-detail-${Date.now()}`);
          if (predicate(detail)) return detail;
          await new Promise((r) => setTimeout(r, 80));
        }
        throw new Error(`22 轮询会话详情超时: ${label}`);
      };

      const origSettings = await rpc22("settings.get", {}, "22-orig-settings");
      const origWorktreePrefs = origSettings?.worktreePreferences ?? {
        worktreeBranchPrefix: "th/",
        defaultUseWorktree: false,
        defaultAllowRemoteControl: true
      };
      const mockModel = (origSettings?.models ?? []).find(
        (m) => m.enabled && (m.provider === "mock" || String(m.model).includes("mock"))
      );
      let switchedModel = false;
      let switchedAllowRemote = false;
      let reclaimSessionId = "";

      const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await contextB.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
      const pageB = await contextB.newPage();
      attachListeners(pageB, "web-device-b-22");

      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        if (origWorktreePrefs.defaultAllowRemoteControl === false || (mockModel && origSettings?.activeModelId !== mockModel.id)) {
          await rpc22(
            "settings.update",
            {
              worktreePreferences: {
                worktreeBranchPrefix: origWorktreePrefs.worktreeBranchPrefix ?? "th/",
                defaultUseWorktree: origWorktreePrefs.defaultUseWorktree ?? false,
                defaultAllowRemoteControl: true
              },
              ...(mockModel && origSettings?.activeModelId !== mockModel.id ? { activeModelId: mockModel.id } : {})
            },
            "22-enable-mock-and-remote"
          );
          if (origWorktreePrefs.defaultAllowRemoteControl === false) switchedAllowRemote = true;
          if (mockModel && origSettings?.activeModelId !== mockModel.id) switchedModel = true;
          await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        }
        await expandSidebarIfNeeded(page);

        // 1. 设备 B 完成同账号 SSO 登录
        await pageB.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await pageB.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popupB] = await Promise.all([
          contextB.waitForEvent("page", { timeout: 15_000 }),
          pageB.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popupB.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popupB.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popupB.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popupB.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popupB.locator('button[type="submit"]').click();
        await expandSidebarIfNeeded(pageB);

        // 2. 设备 A 新建云端会话并发起慢速运行中任务（epoch 1）
        const knownBefore22 = new Set((await rpc22("session.list", {}, "22-before-list")).map((s) => s.id));
        await page
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await page.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await sendPrompt(page, "[slow-tool:10000] 原设备收回控制权互斥与实时同步验证");

        const s22 = await pollSessionUntil(
          (s) => !knownBefore22.has(s.id) && s.status === "running",
          "s22 running"
        );
        reclaimSessionId = s22.id;
        const origControllerA = s22.control?.controllerClientId ?? "";
        if (!origControllerA || s22.control?.controlEpoch !== 1) {
          throw new Error(`22 设备 A 初始控制权异常: ${JSON.stringify(s22.control)}`);
        }

        // 3. 设备 B 聚焦发现运行中会话并接管（epoch 2），设备 A 实时进入被接管只读态
        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const runningItemB = await findSidebarSessionButton(pageB, reclaimSessionId);
        await runningItemB.waitFor({ state: "visible", timeout: 8_000 });
        await runningItemB.click();

        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByTestId("remote-control-takeover-btn").click();
        await pageB.getByTestId("remote-control-confirm-bar").waitFor({ state: "visible", timeout: 5_000 });
        await pageB.getByTestId("remote-control-confirm-btn").click();

        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "hidden", timeout: 8_000 });
        await pageB.locator('textarea[aria-label="向运行中的助手发送补充指令"]').waitFor({ state: "visible", timeout: 8_000 });
        await page.getByTestId("remote-control-taken-over-banner").waitFor({ state: "visible", timeout: 8_000 });
        await page.getByTestId("remote-control-reclaim-btn").waitFor({ state: "visible", timeout: 5_000 });
        await expandInspectorIfNeeded(page);
        const holderATakenOver = (await page.getByTestId("environment-control-holder").textContent())?.trim() ?? "";
        if (holderATakenOver !== "已在其他设备被接管") {
          throw new Error(`22 设备 A 被接管检查器文本异常: ${holderATakenOver}`);
        }
        const detailEpoch2 = await pollDetailUntil(
          reclaimSessionId,
          (d) => d?.session?.control?.controlEpoch === 2,
          "controlEpoch=2 after B takeover"
        );
        const controllerB = detailEpoch2.session.control?.controllerClientId ?? "";
        if (!controllerB || controllerB === origControllerA) {
          throw new Error(`22 设备 B 接管后 controllerClientId 异常: ${JSON.stringify(detailEpoch2.session.control)}`);
        }
        const deviceATakenOverShot = await snap(page, "22a-reclaim-device-a-taken-over.png");

        // 4. 设备 A 点击收回 -> 先取消维持 epoch 2 -> 再确认收回（epoch 3）
        await page.getByTestId("remote-control-reclaim-btn").click();
        await page.getByTestId("remote-control-confirm-bar").waitFor({ state: "visible", timeout: 5_000 });
        await page.getByTestId("remote-control-cancel-btn").click();
        await page.getByTestId("remote-control-confirm-bar").waitFor({ state: "hidden", timeout: 5_000 });
        const detailStillEpoch2 = await rpc22("session.get", { sessionId: reclaimSessionId }, "22-check-cancel-epoch");
        if (detailStillEpoch2?.session?.control?.controlEpoch !== 2) {
          throw new Error(`22 取消收回不应改变 controlEpoch: ${JSON.stringify(detailStillEpoch2?.session?.control)}`);
        }

        await page.getByTestId("remote-control-reclaim-btn").click();
        await page.getByTestId("remote-control-confirm-bar").waitFor({ state: "visible", timeout: 5_000 });
        await page.getByTestId("remote-control-confirm-btn").click();

        // 5. 校验双向实时同步：设备 A 恢复唯一控制权，设备 B 实时退回「已在其他设备被接管」只读跟随
        await page.getByTestId("remote-control-taken-over-banner").waitFor({ state: "hidden", timeout: 8_000 });
        await page.locator('textarea[aria-label="向运行中的助手发送补充指令"]').waitFor({ state: "visible", timeout: 8_000 });
        await page.locator('[data-testid="composer-stop-btn"]').waitFor({ state: "visible", timeout: 5_000 });
        if ((await page.locator('[data-testid="environment-control-holder"]').count()) > 0) {
          throw new Error("22 设备 A 收回控制权后，检查器控制权异常徽章应隐藏");
        }

        await pageB.getByTestId("remote-control-taken-over-banner").waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByTestId("remote-control-reclaim-btn").waitFor({ state: "visible", timeout: 5_000 });
        await expandInspectorIfNeeded(pageB);
        const holderBDisplaced = (await pageB.getByTestId("environment-control-holder").textContent())?.trim() ?? "";
        if (holderBDisplaced !== "已在其他设备被接管") {
          throw new Error(`22 设备 B 失权检查器文本异常: ${holderBDisplaced}`);
        }
        if (
          (await pageB.locator('textarea[aria-label="向运行中的助手发送补充指令"]').count()) !== 0 ||
          (await pageB.locator('[data-testid="composer-stop-btn"]').count()) !== 0
        ) {
          throw new Error("22 设备 B 被收回后不得保留纠偏输入框或停止按钮");
        }
        const composerB = pageB.getByTestId("composer-input");
        await composerB.fill("被收回后禁止发送");
        if (!(await pageB.locator('button[aria-label="发送消息"]').isDisabled())) {
          throw new Error("22 设备 B 被收回后发送按钮未禁用");
        }
        await composerB.fill("");

        const deviceBDisplacedTelemetry = await collectDomTelemetry(pageB);
        if (deviceBDisplacedTelemetry.horizontalOverflowPx > 0 || deviceBDisplacedTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`22 设备 B 失权界面遥测异常: ${JSON.stringify(deviceBDisplacedTelemetry)}`);
        }
        const deviceBDisplacedShot = await snap(pageB, "22b-reclaim-device-b-displaced.png");

        // 6. 校验 epoch=3、控制者回到 origControllerA，且审计日志留存 epoch 2 & epoch 3 两次接管记录
        const detailEpoch3 = await pollDetailUntil(
          reclaimSessionId,
          (d) =>
            d?.session?.control?.controllerClientId === origControllerA &&
            d?.session?.control?.controlEpoch === 3,
          "controlEpoch=3 under origControllerA"
        );
        if (detailEpoch3?.session?.status !== "running") {
          throw new Error(`22 收回后会话应仍在运行: ${JSON.stringify(detailEpoch3?.session)}`);
        }

        const auditRes = await fetch(`${controlPlaneUrl}/api/admin/audit-logs?action=session.control.takeover&limit=50`, {
          headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
        });
        if (!auditRes.ok) {
          throw new Error(`22 查询审计日志失败: HTTP ${auditRes.status}`);
        }
        const auditData = await auditRes.json();
        const sessionTakeoverAudits = (auditData?.items ?? []).filter((item) => item?.targetId === reclaimSessionId);
        const epochsRecorded = new Set(
          sessionTakeoverAudits.map((item) => (item?.detailJson ?? item?.detail)?.controlEpoch)
        );
        if (!epochsRecorded.has(2) || !epochsRecorded.has(3)) {
          throw new Error(`22 审计日志缺少 epoch 2/3 记录: ${JSON.stringify(sessionTakeoverAudits)}`);
        }

        // 7. 互斥门禁（Node fetch 避免污染浏览器 httpErrors）：失权设备 B 调用 steer/abort/send 均被拒且 epoch 保持 3
        const devBHeaders = { "X-Harness-Client-Id": controllerB };
        const expectedMutexMsg = "当前会话正由其他设备控制，请先接管此会话后再操作。";
        for (const [method, params, id] of [
          ["session.steer", { sessionId: reclaimSessionId, content: "非法失权纠偏212" }, "22-b-deny-steer"],
          ["session.abort", { sessionId: reclaimSessionId }, "22-b-deny-abort"]
        ]) {
          const denied = await rpc22Raw(method, params, id, devBHeaders);
          if (!(denied.json?.error?.message ?? "").includes(expectedMutexMsg)) {
            throw new Error(`22 失权设备 B 调用 ${method} 未按互斥拒绝: ${denied.text}`);
          }
        }
        const deniedSend = await rpc22Raw(
          "session.send",
          { sessionId: reclaimSessionId, content: "非法失权发送212" },
          "22-b-deny-send",
          devBHeaders
        );
        if (!deniedSend.json?.error?.message) {
          throw new Error(`22 失权设备 B 调用 session.send 应被拒绝: ${deniedSend.text}`);
        }
        const detailAfterDeny = await rpc22("session.get", { sessionId: reclaimSessionId }, "22-check-epoch-after-deny");
        if (
          detailAfterDeny?.session?.control?.controllerClientId !== origControllerA ||
          detailAfterDeny?.session?.control?.controlEpoch !== 3
        ) {
          throw new Error(`22 拒绝非法请求后控制权变化: ${JSON.stringify(detailAfterDeny?.session?.control)}`);
        }

        // 8. 原设备 A 发送合法纠偏指令，双端实时同步完成且不含非法指令
        const steerInputA = page.locator('textarea[aria-label="向运行中的助手发送补充指令"]');
        await steerInputA.fill("原设备收回控制权成功212");
        await page.locator('button[aria-label="发送补充指令"]').click();

        await page
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "原设备收回控制权成功212" })
          .waitFor({ state: "visible", timeout: 20_000 });
        await pageB
          .locator('[data-message-role="assistant"]')
          .last()
          .filter({ hasText: "原设备收回控制权成功212" })
          .waitFor({ state: "visible", timeout: 20_000 });
        await page
          .locator('[data-testid="agent-activity-bar"][data-activity-state="complete"]')
          .last()
          .waitFor({ state: "attached", timeout: 15_000 });

        const finalTextA = (await page.locator('[data-message-role="assistant"]').last().textContent()) ?? "";
        const finalTextB = (await pageB.locator('[data-message-role="assistant"]').last().textContent()) ?? "";
        if (finalTextA.includes("非法失权纠偏212") || finalTextB.includes("非法失权纠偏212")) {
          throw new Error("22 失权设备非法纠偏竟出现在助手最终回复中");
        }
        const finalDetail = await pollDetailUntil(
          reclaimSessionId,
          (d) => d?.session?.status === "idle",
          "idle after reclaim completion"
        );
        if (
          finalDetail?.session?.control?.controllerClientId !== origControllerA ||
          finalDetail?.session?.control?.controlEpoch !== 3
        ) {
          throw new Error(`22 完成后控制权或 epoch 异常: ${JSON.stringify(finalDetail?.session?.control)}`);
        }

        const deviceACompletedTelemetry = await collectDomTelemetry(page);
        if (deviceACompletedTelemetry.horizontalOverflowPx > 0 || deviceACompletedTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`22 设备 A 完成界面遥测异常: ${JSON.stringify(deviceACompletedTelemetry)}`);
        }
        const deviceACompletedShot = await snap(page, "22c-reclaim-device-a-completed.png");

        return {
          deviceATakenOverShot,
          deviceBDisplacedShot,
          deviceACompletedShot,
          deviceBDisplacedTelemetry,
          deviceACompletedTelemetry,
          reclaimSessionId
        };
      } finally {
        await contextB.close().catch(() => {});
        if (reclaimSessionId) {
          await rpc22Raw("session.delete", { sessionId: reclaimSessionId }, `22-del-${reclaimSessionId}`).catch(() => {});
        }
        if (switchedModel || switchedAllowRemote) {
          await rpc22Raw(
            "settings.update",
            {
              ...(switchedAllowRemote
                ? {
                    worktreePreferences: {
                      worktreeBranchPrefix: origWorktreePrefs.worktreeBranchPrefix ?? "th/",
                      defaultUseWorktree: origWorktreePrefs.defaultUseWorktree ?? false,
                      defaultAllowRemoteControl: origWorktreePrefs.defaultAllowRemoteControl ?? true
                    }
                  }
                : {}),
              ...(switchedModel && origSettings?.activeModelId ? { activeModelId: origSettings.activeModelId } : {})
            },
            "22-restore-settings"
          ).catch(() => {});
        }
        await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }
    });

    await context.close();

}
