import http from "node:http";
import net from "node:net";
import path from "node:path";
import { loadWs, runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry } from "../helpers/dom-telemetry.mjs";
import { findSidebarSessionButton, closeAnyModal, sendPrompt } from "../helpers/workbench-ui.mjs";

/**
 * 云端会话跨设备续用、桌面云端/本地列表隔离、附件 MIME、MCP 告警与跨端接管解决（17 ~ 19）。
 * @author ding.shichen
 */
export async function runCrossDeviceResumeAndTakeoverScenarios(ctx) {
  const { repoRoot, webUrl, desktopUrl, serverUrl, controlPlaneUrl, browser, consoleErrors, pageErrors, scenarios, attachListeners, snap, page, e2eCredentials, e2eAuth } = ctx;
    // 17. Issue #172：云端会话跨设备续用（双浏览器上下文、空本机偏好从侧栏打开、挂起/运行态保留、深链与越权防泄漏）
    await runScenario(scenarios, "17-cloud-session-cross-device-resume", async () => {
      const rpcCloud17 = async (method, params, id, extraHeaders = {}) => {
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

      const loginWebViaSso = async (targetCtx, targetPage, creds, targetUrl) => {
        await targetPage.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await targetPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup] = await Promise.all([
          targetCtx.waitForEvent("page", { timeout: 15_000 }),
          targetPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup.locator('input[aria-label="邮箱"]').fill(creds.email);
        await popup.locator('input[aria-label="密码"]').fill(creds.password);
        await popup.locator('button[type="submit"]').click();
        await targetPage
          .locator('aside[aria-label="左侧导航栏"], button[aria-label="展开左侧导航栏"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        return expandSidebarIfNeeded(targetPage);
      };

      const pollSessionStatus = async (sessionId, targetStatus, label) => {
        const deadline = Date.now() + 15_000;
        let lastDetail = null;
        while (Date.now() < deadline) {
          lastDetail = await rpcCloud17("session.get", { sessionId }, `17-poll-${label}`);
          if (lastDetail?.session?.status === targetStatus) {
            return lastDetail;
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        throw new Error(
          `17 ${label} (${sessionId}) 未进入 ${targetStatus}，实际为: ${lastDetail?.session?.status}`
        );
      };

      const origSettings = await rpcCloud17("settings.get", {}, "17-orig-settings");
      const mockModel = (origSettings?.models ?? []).find(
        (m) => m.enabled !== false && (m.provider === "mock" || String(m.model).includes("mock"))
      );
      let settingsModified = false;

      const createdSessionIds = [];
      let contextA = null;
      let contextB = null;
      let coldDeepLinkCtx = null;
      let unauthMemberCtx = null;
      let sRunningId = "";

      try {
        const needsModelSwitch = Boolean(mockModel && origSettings?.activeModelId !== mockModel.id);
        const origAllowRules = origSettings?.toolPermissionRules?.allow ?? [];
        const needsPermFix = origAllowRules.includes("write_file");
        if (needsModelSwitch || needsPermFix) {
          await rpcCloud17(
            "settings.update",
            {
              ...(needsModelSwitch ? { activeModelId: mockModel.id } : {}),
              ...(needsPermFix
                ? {
                    toolPermissionRules: {
                      allow: origAllowRules.filter((r) => r !== "write_file"),
                      ask: origSettings?.toolPermissionRules?.ask ?? [],
                      deny: origSettings?.toolPermissionRules?.deny ?? []
                    }
                  }
                : {})
            },
            "17-prep-settings"
          );
          settingsModified = true;
        }

        // 1) 上下文 A 登录，在云端创建含产物历史会话 S_history、多个挂起态会话，以及最后创建的 S_other 后关闭上下文 A
        contextA = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await contextA.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
        const pageA = await contextA.newPage();
        attachListeners(pageA, "web-17-device-a");

        const sidebarA = await loginWebViaSso(contextA, pageA, e2eCredentials, webUrl);
        const beforeIds = new Set((await rpcCloud17("session.list", {}, "17-list-0")).map((s) => s.id));

        await sidebarA.getByRole("button", { name: "新建对话", exact: true }).click();
        await pageA.waitForFunction(
          () => document.querySelectorAll('[data-message-role="user"]').length === 0,
          undefined,
          { timeout: 8_000 }
        );
        await sendPrompt(pageA, "[artifact] CrossDeviceSecret172 cloud handoff history");
        await pageA.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 15_000 });
        await pageA.locator('button[aria-label="发送消息"]').waitFor({ state: "visible", timeout: 15_000 });

        const listAfterHistory = await rpcCloud17("session.list", {}, "17-list-history");
        const sHistory = listAfterHistory.find((s) => !beforeIds.has(s.id));
        if (!sHistory) {
          throw new Error("17 未定位到上下文 A 创建的历史云端会话 S_history");
        }
        const sHistoryId = sHistory.id;
        createdSessionIds.push(sHistoryId);
        const persistedHistoryDetail = await pollSessionStatus(sHistoryId, "idle", "history-idle");
        const persistedCompletedEv = [...(persistedHistoryDetail.events ?? [])]
          .reverse()
          .find((e) => e.event?.type === "message.completed");
        const persistedAssistantText =
          persistedCompletedEv?.event?.content?.trim() || "";
        const persistedArtifactTitle = persistedHistoryDetail.artifacts?.[0]?.title ?? "";
        if (!persistedAssistantText || !persistedArtifactTitle) {
          throw new Error(
            `17 沙箱持久化历史消息或产物为空: ${JSON.stringify({
              persistedAssistantText,
              artifactsCount: persistedHistoryDetail.artifacts?.length ?? 0
            })}`
          );
        }

        // 创建 awaiting_approval / awaiting_clarification / awaiting_takeover 三种挂起态云端会话
        const sApproval = await rpcCloud17(
          "session.create",
          { title: "Approval Gate 172", permissionMode: "ask" },
          "17-create-approval"
        );
        const sApprovalId = sApproval.id;
        createdSessionIds.push(sApprovalId);
        await rpcCloud17(
          "session.send",
          { sessionId: sApprovalId, content: "[write:/guarded-172.txt] Cross-device approval gate" },
          "17-send-approval"
        );
        await pollSessionStatus(sApprovalId, "awaiting_approval", "approval");

        const sClarify = await rpcCloud17(
          "session.create",
          { title: "Clarify Gate 172" },
          "17-create-clarify"
        );
        const sClarifyId = sClarify.id;
        createdSessionIds.push(sClarifyId);
        await rpcCloud17(
          "session.send",
          { sessionId: sClarifyId, content: "[clarify] Cross-device clarify gate" },
          "17-send-clarify"
        );
        await pollSessionStatus(sClarifyId, "awaiting_clarification", "clarify");

        const sTakeover = await rpcCloud17(
          "session.create",
          { title: "Takeover Gate 172" },
          "17-create-takeover"
        );
        const sTakeoverId = sTakeover.id;
        createdSessionIds.push(sTakeoverId);
        await rpcCloud17(
          "session.send",
          { sessionId: sTakeoverId, content: "[takeover] Cross-device takeover gate" },
          "17-send-takeover"
        );
        await pollSessionStatus(sTakeoverId, "awaiting_takeover", "takeover");

        // 最后再创建 S_other 并使其成为工作区最后活跃会话，强迫上下文 B 必须从侧栏会话列表主动找到并打开 S_history
        await sidebarA.getByRole("button", { name: "新建对话", exact: true }).click();
        await pageA.waitForFunction(
          () => document.querySelectorAll('[data-message-role="user"]').length === 0,
          undefined,
          { timeout: 8_000 }
        );
        await sendPrompt(pageA, "CrossDeviceOther172 latest session");
        await pageA
          .locator('[data-message-role="assistant"]')
          .filter({ hasText: "CrossDeviceOther172 latest session" })
          .waitFor({ state: "visible", timeout: 15_000 });
        await pageA.locator('button[aria-label="发送消息"]').waitFor({ state: "visible", timeout: 15_000 });

        const listAfterOther = await rpcCloud17("session.list", {}, "17-list-other");
        const knownIds = new Set([...beforeIds, ...createdSessionIds]);
        const sOther = listAfterOther.find((s) => !knownIds.has(s.id));
        if (!sOther) {
          throw new Error("17 未定位到上下文 A 最后创建的会话 S_other");
        }
        const sOtherId = sOther.id;
        createdSessionIds.push(sOtherId);
        await pollSessionStatus(sOtherId, "idle", "other-idle");

        await fetch(
          `${controlPlaneUrl}/api/me/cloud-preferences`,
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${e2eAuth.accessToken}`
            },
            body: JSON.stringify({ lastActiveSessionId: sOtherId })
          }
        );

        // 彻底关闭设备 A 上下文
        await contextA.close();
        contextA = null;

        // 2) 全新上下文 B（空的本机 localStorage 偏好）登录同一账号，从侧栏找到并打开 S_history
        contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await contextB.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
        const pageB = await contextB.newPage();
        attachListeners(pageB, "web-17-device-b");

        await pageB.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await pageB.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const emptyPrefsBeforeLogin = await pageB.evaluate(() =>
          window.localStorage.getItem("tracking-harness:ui-prefs")
        );
        if (emptyPrefsBeforeLogin !== null) {
          throw new Error(`17 上下文 B 登录前应为空本机偏好，实际为: ${emptyPrefsBeforeLogin}`);
        }

        const sidebarB = await loginWebViaSso(contextB, pageB, e2eCredentials, webUrl);
        const sHistoryRowB = sidebarB.locator(`[data-session-id="${sHistoryId}"] button`).first();
        await sHistoryRowB.waitFor({ state: "visible", timeout: 12_000 });
        await sHistoryRowB.scrollIntoViewIfNeeded();
        await sHistoryRowB.click();

        await pageB.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 15_000 });
        await pageB.locator('button[aria-label="发送消息"]').waitFor({ state: "visible", timeout: 10_000 });

        const historyConvoTextB =
          (await pageB.locator('[data-testid="main-conversation-column"]').textContent()) ?? "";
        const normalizedConvoB = historyConvoTextB.replace(/\s+/g, " ");
        const expectedAssistantSnippet = persistedAssistantText
          .replace(/`+/g, "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 40);
        const artifactTextB =
          (await pageB.locator('section[aria-label="产物预览"]').textContent()) ?? "";
        const sandboxHistoryNow = await rpcCloud17("session.get", { sessionId: sHistoryId }, "17-verify-history");
        if (
          !normalizedConvoB.includes("CrossDeviceSecret172 cloud handoff history") ||
          !normalizedConvoB.includes(expectedAssistantSnippet) ||
          !artifactTextB.includes(persistedArtifactTitle) ||
          sandboxHistoryNow?.session?.status !== "idle"
        ) {
          throw new Error(
            `17 上下文 B 从侧栏打开 S_history 后状态或数据与沙箱不一致: ${JSON.stringify({
              status: sandboxHistoryNow?.session?.status,
              persistedArtifactTitle,
              expectedAssistantSnippet,
              hasUserPrompt: normalizedConvoB.includes("CrossDeviceSecret172 cloud handoff history"),
              hasAssistantSnippet: normalizedConvoB.includes(expectedAssistantSnippet),
              hasArtifactTitle: artifactTextB.includes(persistedArtifactTitle)
            })}`
          );
        }
        const historyTelemetry = await collectDomTelemetry(pageB);
        if (historyTelemetry.horizontalOverflowPx > 0 || historyTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`17 上下文 B 历史恢复界面遥测异常: ${JSON.stringify(historyTelemetry)}`);
        }
        const historyShot = await snap(pageB, "17a-cross-device-resume-history.png");

        // 3) 上下文 B 从侧栏依次打开 awaiting_approval / awaiting_clarification / awaiting_takeover / running，断言均不退化为 idle
        const sApprovalRowB = sidebarB.locator(`[data-session-id="${sApprovalId}"] button`).first();
        await sApprovalRowB.scrollIntoViewIfNeeded();
        await sApprovalRowB.click();
        await pageB.getByText("需要工具审批：write_file").waitFor({ state: "visible", timeout: 12_000 });
        await pageB.locator('[data-testid="composer-interrupt-guard"]').waitFor({ state: "visible", timeout: 8_000 });
        await pageB.getByRole("button", { name: "批准执行" }).waitFor({ state: "visible", timeout: 8_000 });
        const sandboxApprovalNow = await rpcCloud17("session.get", { sessionId: sApprovalId }, "17-verify-approval");
        if (sandboxApprovalNow?.session?.status !== "awaiting_approval") {
          throw new Error(
            `17 awaiting_approval 恢复后状态退化: ${sandboxApprovalNow?.session?.status}`
          );
        }
        const approvalTelemetry = await collectDomTelemetry(pageB);
        if (approvalTelemetry.horizontalOverflowPx > 0 || approvalTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`17 上下文 B 审批挂起恢复界面遥测异常: ${JSON.stringify(approvalTelemetry)}`);
        }
        const approvalShot = await snap(pageB, "17b-cross-device-resume-approval.png");

        const sClarifyRowB = sidebarB.locator(`[data-session-id="${sClarifyId}"] button`).first();
        await sClarifyRowB.scrollIntoViewIfNeeded();
        await sClarifyRowB.click();
        await pageB.getByText("Clarify task scope").waitFor({ state: "visible", timeout: 12_000 });
        await pageB.locator('[data-testid="composer-interrupt-guard"]').waitFor({ state: "visible", timeout: 8_000 });
        const clarifyBar17 = pageB
          .locator('[data-testid="agent-activity-bar"][data-activity-state="awaiting"]')
          .last();
        await clarifyBar17.waitFor({ state: "visible", timeout: 8_000 });
        const clarifyToggle17 = clarifyBar17.locator('[data-testid="agent-activity-toggle"]');
        if ((await clarifyToggle17.getAttribute("aria-expanded")) !== "true") {
          await clarifyToggle17.click();
        }
        const clarifyCapsuleStatus = await clarifyBar17
          .locator('[data-tool-name="request_clarification"]')
          .last()
          .getAttribute("data-tool-status");
        const sandboxClarifyNow = await rpcCloud17("session.get", { sessionId: sClarifyId }, "17-verify-clarify");
        if (
          clarifyCapsuleStatus !== "awaiting-input" ||
          sandboxClarifyNow?.session?.status !== "awaiting_clarification"
        ) {
          throw new Error(
            `17 awaiting_clarification 恢复异常: capsule=${clarifyCapsuleStatus}, status=${sandboxClarifyNow?.session?.status}`
          );
        }

        const sTakeoverRowB = sidebarB.locator(`[data-session-id="${sTakeoverId}"] button`).first();
        await sTakeoverRowB.scrollIntoViewIfNeeded();
        await sTakeoverRowB.click();
        await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 12_000 });
        const sandboxTakeoverNow = await rpcCloud17("session.get", { sessionId: sTakeoverId }, "17-verify-takeover");
        if (sandboxTakeoverNow?.session?.status !== "awaiting_takeover") {
          throw new Error(
            `17 awaiting_takeover 恢复异常: ${sandboxTakeoverNow?.session?.status}`
          );
        }

        // 发起由远端设备控制的 running 会话，验证上下文 B 从侧栏打开后维持 running 态
        const sRunningCreated = await rpcCloud17(
          "session.create",
          { title: "Running Gate 172" },
          "17-create-running",
          {
            "X-Harness-Client-Id": "e2e-172-device-a",
            "X-Harness-Device-Label": encodeURIComponent("设备 A")
          }
        );
        sRunningId = sRunningCreated.id;
        createdSessionIds.push(sRunningId);
        await rpcCloud17(
          "session.send",
          { sessionId: sRunningId, content: "[slow-tool:4800] Cross-device running gate" },
          "17-send-running",
          {
            "X-Harness-Client-Id": "e2e-172-device-a",
            "X-Harness-Device-Label": encodeURIComponent("设备 A")
          }
        );
        await pollSessionStatus(sRunningId, "running", "running");

        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const runningItemB = await findSidebarSessionButton(pageB, sRunningId);
        await runningItemB.waitFor({ state: "visible", timeout: 10_000 });
        await runningItemB.click();
        await pageB.getByTestId("remote-control-observer-banner").waitFor({ state: "visible", timeout: 10_000 });
        const sandboxRunningNow = await rpcCloud17("session.get", { sessionId: sRunningId }, "17-verify-running");
        if (sandboxRunningNow?.session?.status !== "running") {
          throw new Error(`17 running 会话恢复后状态退化: ${sandboxRunningNow?.session?.status}`);
        }
        await rpcCloud17("session.abort", { sessionId: sRunningId }, "17-abort-running").catch(() => {});

        // 4) 合法 ?session= 深链：已登录直达 + 未登录冷启经 SSO 登录直达
        await pageB.goto(`${webUrl}/?session=${encodeURIComponent(sClarifyId)}`, {
          waitUntil: "domcontentloaded",
          timeout: 20_000
        });
        await pageB.getByText("Clarify task scope").waitFor({ state: "visible", timeout: 15_000 });
        await pageB.locator('[data-testid="composer-interrupt-guard"]').waitFor({ state: "visible", timeout: 8_000 });

        coldDeepLinkCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const coldPage = await coldDeepLinkCtx.newPage();
        attachListeners(coldPage, "web-17-cold-deeplink");
        await loginWebViaSso(
          coldDeepLinkCtx,
          coldPage,
          e2eCredentials,
          `${webUrl}/?session=${encodeURIComponent(sHistoryId)}`
        );
        await coldPage.locator('section[aria-label="产物预览"]').waitFor({ state: "visible", timeout: 15_000 });
        const coldText =
          (await coldPage.locator('[data-testid="main-conversation-column"]').textContent()) ?? "";
        if (!coldText.includes("CrossDeviceSecret172 cloud handoff history")) {
          throw new Error("17 未登录深链经 SSO 登录后未直达目标云端会话 S_history");
        }
        await coldDeepLinkCtx.close();
        coldDeepLinkCtx = null;

        // 5) 越权与无效 ?session= 深链对抗测试：真浏览器访问 + 零内容泄漏 + 简体中文错误 + 审计留痕
        const unauthEmail = "e2e-unauth-172@tracking-harness.dev";
        const unauthPass = "UnauthPass172!";
        const createUnauthRes = await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            email: unauthEmail,
            displayName: "E2E Unauth 172",
            password: unauthPass,
            orgRole: "member"
          })
        });
        if (!createUnauthRes.ok && createUnauthRes.status !== 409) {
          throw new Error(`17 创建越权验证成员失败: HTTP ${createUnauthRes.status}`);
        }

        unauthMemberCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const unauthPage = await unauthMemberCtx.newPage();
        const unauthPageErrors = [];
        const unauthUnexpectedConsoleErrors = [];
        unauthPage.on("pageerror", (err) => unauthPageErrors.push(err.message));
        unauthPage.on("console", (msg) => {
          if (msg.type() === "error") {
            const text = msg.text();
            if (/Failed to load resource: the server responded with a status of (400|403|404)/i.test(text)) {
              return;
            }
            unauthUnexpectedConsoleErrors.push(text);
          }
        });

        await loginWebViaSso(
          unauthMemberCtx,
          unauthPage,
          { email: unauthEmail, password: unauthPass },
          webUrl
        );

        const sensitiveLeaks = [
          "CrossDeviceSecret172",
          "Architecture Summary",
          "CrossDeviceOther172",
          "Approval Gate 172",
          sHistoryId
        ];
        let unauthErrorShot = "";
        let unauthTelemetry = null;
        const deepLinkProbes = [
          {
            label: "cross-user-session",
            url: `${webUrl}/?session=${encodeURIComponent(sHistoryId)}`,
            expectedStatus: 403,
            expectedMsg: "会话不存在或当前账号无权访问",
            captureShot: true
          },
          {
            label: "nonexistent-session",
            url: `${webUrl}/?session=nonexistent_session_172`,
            expectedStatus: 404,
            expectedMsg: "会话不存在或当前账号无权访问",
            captureShot: false
          },
          {
            label: "malformed-traversal-session",
            url: `${webUrl}/?session=${encodeURIComponent("../bad/session_172")}`,
            expectedStatus: 400,
            expectedMsg: "无效的会话标识",
            captureShot: false
          }
        ];

        for (const probe of deepLinkProbes) {
          const [resolveRes] = await Promise.all([
            unauthPage.waitForResponse(
              (r) => r.url().includes("/api/me/cloud-sessions/resolve"),
              { timeout: 15_000 }
            ),
            unauthPage.goto(probe.url, { waitUntil: "domcontentloaded", timeout: 20_000 })
          ]);
          const status = resolveRes.status();
          const resBody = await resolveRes.text().catch(() => "");
          if (status !== probe.expectedStatus) {
            throw new Error(
              `17 深链对抗 ${probe.label} 状态码异常: 期望 ${probe.expectedStatus}，实际 ${status} (${resBody})`
            );
          }
          for (const leak of sensitiveLeaks) {
            if (resBody.includes(leak)) {
              throw new Error(`17 深链对抗 ${probe.label} HTTP 响应泄露敏感信息 (${leak})`);
            }
          }
          const errBanner = unauthPage.locator('[data-testid="session-deeplink-error"]');
          await errBanner.waitFor({ state: "visible", timeout: 15_000 });
          const bannerText = (await errBanner.textContent()) ?? "";
          if (!bannerText.includes(probe.expectedMsg)) {
            throw new Error(
              `17 深链对抗 ${probe.label} 中文错误提示异常: 期望含「${probe.expectedMsg}」，实际「${bannerText}」`
            );
          }
          const bodyText = (await unauthPage.evaluate(() => document.body.textContent || "")) ?? "";
          for (const leak of sensitiveLeaks) {
            if (bodyText.includes(leak)) {
              throw new Error(`17 深链对抗 ${probe.label} 页面 DOM 泄露敏感信息 (${leak})`);
            }
          }
          if (probe.captureShot) {
            unauthTelemetry = await collectDomTelemetry(unauthPage);
            if (
              unauthTelemetry.horizontalOverflowPx > 0 ||
              unauthTelemetry.unlabeledVisibleButtonsCount > 0
            ) {
              throw new Error(`17 越权深链错误页遥测异常: ${JSON.stringify(unauthTelemetry)}`);
            }
            unauthErrorShot = await snap(unauthPage, "17c-deeplink-unauthorized-error.png");
          }
        }

        if (unauthPageErrors.length > 0 || unauthUnexpectedConsoleErrors.length > 0) {
          throw new Error(
            `17 越权探针页出现未预期运行时错误: pageErrors=${JSON.stringify(unauthPageErrors)}, consoleErrors=${JSON.stringify(unauthUnexpectedConsoleErrors)}`
          );
        }

        const auditRes = await fetch(
          `${controlPlaneUrl}/api/admin/audit-logs?action=cloud_session.deeplink.denied&limit=50`,
          { headers: { Authorization: `Bearer ${e2eAuth.accessToken}` } }
        );
        const auditJson = await auditRes.json();
        const hasAudit = (auditJson.items ?? []).some(
          (item) =>
            item.action === "cloud_session.deeplink.denied" &&
            item.targetId === sHistoryId &&
            item.detailJson?.sessionId === sHistoryId
        );
        if (!hasAudit) {
          throw new Error("17 越权深链未记录 cloud_session.deeplink.denied 审计日志");
        }

        // #246 校验云端会话空间 A/B 文件隔离（各会话独占 csp_<sessionId>，互不可见）
        const isoA = await rpcCloud17("session.create", { title: "Space Iso A 246" }, "246-iso-a");
        const isoB = await rpcCloud17("session.create", { title: "Space Iso B 246" }, "246-iso-b");
        createdSessionIds.push(isoA.id, isoB.id);
        const isoUploadRes = await fetch(`${controlPlaneUrl}/upload`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            sessionId: isoA.id,
            name: "iso-only-a.txt",
            mimeType: "text/plain",
            contentBase64: Buffer.from("SECRET_FROM_A_246", "utf8").toString("base64")
          })
        });
        if (isoUploadRes.status !== 200) {
          throw new Error(`17 会话 A 上传隔离探针文件失败: HTTP ${isoUploadRes.status}`);
        }
        const isoAttA = await isoUploadRes.json();
        const readFromA = await rpcCloud17(
          "workspace.readFile",
          { sessionId: isoA.id, path: isoAttA.path },
          "246-iso-read-a"
        );
        if (!String(readFromA?.content ?? "").includes("SECRET_FROM_A_246")) {
          throw new Error(`17 会话 A 未能读取自身隔离文件: ${JSON.stringify(readFromA)}`);
        }
        const readFromBRes = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "246-iso-read-b",
            method: "workspace.readFile",
            params: { sessionId: isoB.id, path: isoAttA.path }
          })
        });
        const readFromBJson = await readFromBRes.json();
        if (!readFromBJson.error || String(readFromBJson?.result?.content ?? "").includes("SECRET_FROM_A_246")) {
          throw new Error(`17 会话 B 不得读取会话 A 的隔离文件: ${JSON.stringify(readFromBJson)}`);
        }

        return {
          screenshot: historyShot,
          historyShot,
          approvalShot,
          unauthErrorShot,
          telemetry: historyTelemetry,
          approvalTelemetry,
          unauthTelemetry,
          sHistoryId,
          sApprovalId,
          sClarifyId,
          sTakeoverId,
          sRunningId
        };
      } finally {
        if (contextA) await contextA.close().catch(() => {});
        if (contextB) await contextB.close().catch(() => {});
        if (coldDeepLinkCtx) await coldDeepLinkCtx.close().catch(() => {});
        if (unauthMemberCtx) await unauthMemberCtx.close().catch(() => {});
        if (sRunningId) {
          await rpcCloud17("session.abort", { sessionId: sRunningId }, "17-final-abort").catch(() => {});
        }
        for (const sid of createdSessionIds) {
          await rpcCloud17("session.delete", { sessionId: sid }, `17-del-${sid}`).catch(() => {});
        }
        if (settingsModified) {
          await rpcCloud17(
            "settings.update",
            {
              ...(origSettings?.activeModelId ? { activeModelId: origSettings.activeModelId } : {}),
              ...(origSettings?.toolPermissionRules
                ? { toolPermissionRules: origSettings.toolPermissionRules }
                : {})
            },
            "17-restore-settings"
          ).catch(() => {});
        }
      }
    });

    // 17b. Issue #172：Desktop 本机与云端两套会话列表与本地偏好严格隔离门禁
    await runScenario(scenarios, "17b-desktop-cloud-local-list-isolation", async () => {
      const rpcLocal17b = async (method, params, id) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`Local RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        return json.result;
      };
      const rpcCloud17b = async (method, params, id) => {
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

      const origLocalSettings = await rpcLocal17b("settings.get", {}, "17b-orig-local-settings");
      const origCloudSettings = await rpcCloud17b("settings.get", {}, "17b-orig-cloud-settings");
      let localSettingsPatched = false;
      let cloudSettingsPatched = false;
      let localSessionId = "";
      let cloudSessionId = "";
      let desktopIsoCtx = null;

      try {
        const localMock = (origLocalSettings?.models ?? []).find(
          (m) => m.enabled !== false && (m.provider === "mock" || String(m.model).includes("mock"))
        );
        if (!localMock) {
          await rpcLocal17b(
            "settings.update",
            {
              activeModelId: "prov-mock-172::mock-echo-agent",
              providers: [
                ...(origLocalSettings?.providers ?? []).filter((p) => p.id !== "prov-mock-172"),
                { id: "prov-mock-172", name: "Mock Isolation 172", type: "mock", enabled: true }
              ],
              models: [
                ...(origLocalSettings?.models ?? []).filter(
                  (m) => m.id !== "prov-mock-172::mock-echo-agent"
                ),
                {
                  id: "prov-mock-172::mock-echo-agent",
                  providerId: "prov-mock-172",
                  provider: "mock",
                  model: "mock-echo-agent",
                  label: "Mock Isolation 172",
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
            "17b-patch-local-model"
          );
          localSettingsPatched = true;
        } else if (origLocalSettings?.activeModelId !== localMock.id) {
          await rpcLocal17b("settings.update", { activeModelId: localMock.id }, "17b-select-local-mock");
          localSettingsPatched = true;
        }

        const cloudMock = (origCloudSettings?.models ?? []).find(
          (m) => m.enabled !== false && (m.provider === "mock" || String(m.model).includes("mock"))
        );
        if (cloudMock && origCloudSettings?.activeModelId !== cloudMock.id) {
          await rpcCloud17b("settings.update", { activeModelId: cloudMock.id }, "17b-select-cloud-mock");
          cloudSettingsPatched = true;
        }

        const createdLocal = await rpcLocal17b(
          "session.create",
          { title: "LocalOnly172 本机独立会话" },
          "17b-create-local"
        );
        localSessionId = createdLocal.id;
        await rpcLocal17b(
          "session.send",
          { sessionId: localSessionId, content: "LocalOnly172 marker message" },
          "17b-send-local"
        );
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          const det = await rpcLocal17b("session.get", { sessionId: localSessionId }, "17b-poll-local");
          if (det?.session?.status === "idle") break;
          await new Promise((r) => setTimeout(r, 150));
        }

        const createdCloud = await rpcCloud17b(
          "session.create",
          { title: "CloudOnly172 云端独立会话" },
          "17b-create-cloud"
        );
        cloudSessionId = createdCloud.id;
        await rpcCloud17b(
          "session.send",
          { sessionId: cloudSessionId, content: "CloudOnly172 marker message" },
          "17b-send-cloud"
        );
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          const det = await rpcCloud17b("session.get", { sessionId: cloudSessionId }, "17b-poll-cloud");
          if (det?.session?.status === "idle") break;
          await new Promise((r) => setTimeout(r, 150));
        }

        desktopIsoCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktopIsoCtx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktopIsoCtx.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-172";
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

        const isoPage = await desktopIsoCtx.newPage();
        attachListeners(isoPage, "desktop-17b-isolation");
        await isoPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await isoPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [isoPopup] = await Promise.all([
          desktopIsoCtx.waitForEvent("page", { timeout: 15_000 }),
          isoPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await isoPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await isoPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await isoPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await isoPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await isoPopup.locator('button[type="submit"]').click();

        const sidebar = isoPage.locator('aside[aria-label="左侧导航栏"]');
        await sidebar.waitFor({ state: "visible", timeout: 20_000 });
        await isoPage.locator('[data-testid="desktop-session-source-switch"]').waitFor({ state: "visible", timeout: 8_000 });
        if ((await isoPage.locator('[data-testid="session-source-local-btn"]').getAttribute("aria-selected")) !== "true") {
          throw new Error("17b Desktop 登录后默认应处于「本机」会话来源");
        }

        const localBtn = sidebar.locator(`[data-session-id="${localSessionId}"] button`).first();
        await localBtn.waitFor({ state: "visible", timeout: 12_000 });
        if ((await sidebar.locator(`[data-session-id="${cloudSessionId}"]`).count()) !== 0) {
          throw new Error("17b 本机会话列表中混入了云端会话");
        }
        await localBtn.scrollIntoViewIfNeeded();
        await localBtn.click();
        await isoPage
          .locator('[data-testid="main-conversation-column"]')
          .getByText("LocalOnly172 marker message")
          .first()
          .waitFor({ state: "visible", timeout: 12_000 });

        // 切入云端列表：展示 C_172、不含 L_172，不覆盖本机 localActiveSessionId，且隐藏云端工作区栏与目录选择器 (#246)
        await isoPage.locator('[data-testid="session-source-cloud-btn"]').click();
        await isoPage.locator('[data-testid="session-source-cloud-btn"][aria-selected="true"]').waitFor({ state: "visible", timeout: 15_000 });
        await isoPage.waitForFunction(
          () => document.querySelector('[data-testid="environment-host-label"]')?.textContent?.trim() === "云端沙箱",
          undefined,
          { timeout: 12_000 }
        );
        if (
          (await isoPage.locator('[data-testid="desktop-cloud-workspace-bar"]').count()) !== 0 ||
          (await isoPage.locator('[data-testid="composer-workspace-btn"]').count()) !== 0 ||
          (await isoPage.locator('[data-testid="composer-worktree-toggle"]').count()) !== 0
        ) {
          throw new Error("17b Desktop 云端模式不得显示工作区切换栏、目录选择器或 Worktree 开关 (#246)");
        }
        const cloudBtn = sidebar.locator(`[data-session-id="${cloudSessionId}"] button`).first();
        await cloudBtn.waitFor({ state: "visible", timeout: 12_000 });
        if ((await sidebar.locator(`[data-session-id="${localSessionId}"]`).count()) !== 0) {
          throw new Error("17b 云端会话列表中混入了本机会话");
        }
        await cloudBtn.scrollIntoViewIfNeeded();
        await cloudBtn.click();
        await isoPage
          .locator('[data-testid="main-conversation-column"]')
          .getByText("CloudOnly172 marker message")
          .first()
          .waitFor({ state: "visible", timeout: 12_000 });

        const prefsInCloud = await isoPage.evaluate(() =>
          JSON.parse(window.localStorage.getItem("tracking-harness:ui-prefs") || "{}")
        );
        if (prefsInCloud.localActiveSessionId !== localSessionId) {
          throw new Error(
            `17b 切入云端后覆盖了本机 localActiveSessionId: 期望 ${localSessionId}，实际 ${prefsInCloud.localActiveSessionId}`
          );
        }
        const localServerSessionsNow = await rpcLocal17b("session.list", {}, "17b-check-local-list");
        if (localServerSessionsNow.some((s) => s.id === cloudSessionId)) {
          throw new Error("17b 本机守护进程持久化列表被云端会话污染");
        }
        const cloudIsolationTelemetry = await collectDomTelemetry(isoPage);
        if (cloudIsolationTelemetry.horizontalOverflowPx > 0 || cloudIsolationTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`17b 云端隔离界面遥测异常: ${JSON.stringify(cloudIsolationTelemetry)}`);
        }
        const desktopCloudShot = await snap(isoPage, "17d-desktop-cloud-isolation.png");

        // 切回本机：恢复 L_172 且不含 C_172，恢复目录选择器，同时核对云端持久化列表不被本机会话污染
        await isoPage.locator('[data-testid="session-source-local-btn"]').click();
        await isoPage.waitForFunction(
          () => document.querySelector('[data-testid="environment-host-label"]')?.textContent?.trim() === "本机",
          undefined,
          { timeout: 12_000 }
        );
        await isoPage.locator('[data-testid="composer-workspace-btn"]').waitFor({ state: "visible", timeout: 8_000 });
        await sidebar.locator(`[data-session-id="${localSessionId}"]`).waitFor({ state: "visible", timeout: 12_000 });
        if ((await sidebar.locator(`[data-session-id="${cloudSessionId}"]`).count()) !== 0) {
          throw new Error("17b 切回本机后列表混入了云端会话");
        }
        await isoPage
          .locator('[data-testid="main-conversation-column"]')
          .getByText("LocalOnly172 marker message")
          .first()
          .waitFor({ state: "visible", timeout: 12_000 });
        const cloudServerSessionsNow = await rpcCloud17b("session.list", {}, "17b-check-cloud-list");
        if (cloudServerSessionsNow.some((s) => s.id === localSessionId)) {
          throw new Error("17b 云端沙箱持久化列表被本机会话污染");
        }
        const localIsolationTelemetry = await collectDomTelemetry(isoPage);
        if (localIsolationTelemetry.horizontalOverflowPx > 0 || localIsolationTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`17b 本机隔离界面遥测异常: ${JSON.stringify(localIsolationTelemetry)}`);
        }
        const desktopLocalShot = await snap(isoPage, "17e-desktop-local-isolation.png");

        return {
          screenshot: desktopCloudShot,
          desktopCloudShot,
          desktopLocalShot,
          telemetry: localIsolationTelemetry,
          cloudIsolationTelemetry,
          localSessionId,
          cloudSessionId
        };
      } finally {
        if (desktopIsoCtx) await desktopIsoCtx.close().catch(() => {});
        if (localSessionId) {
          await rpcLocal17b("session.delete", { sessionId: localSessionId }, "17b-del-local").catch(() => {});
        }
        if (cloudSessionId) {
          await rpcCloud17b("session.delete", { sessionId: cloudSessionId }, "17b-del-cloud").catch(() => {});
        }
        if (localSettingsPatched && origLocalSettings) {
          await rpcLocal17b(
            "settings.update",
            {
              activeModelId: origLocalSettings.activeModelId ?? "",
              providers: origLocalSettings.providers ?? [],
              models: origLocalSettings.models ?? []
            },
            "17b-restore-local-settings"
          ).catch(() => {});
        }
        if (cloudSettingsPatched && origCloudSettings?.activeModelId) {
          await rpcCloud17b(
            "settings.update",
            { activeModelId: origCloudSettings.activeModelId },
            "17b-restore-cloud-settings"
          ).catch(() => {});
        }
      }
    });

    // 18. Issue #176：Desktop 原生选择器补齐 mimeType，且服务端按扩展名推断 image 供视觉模型使用
    await runScenario(scenarios, "18-desktop-picker-image-mime", async () => {
      const tinyPngB64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const fakeJpgB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");

      // 1) 服务端 /upload 在缺失或非图片 mimeType 下自动识别 .png / .jpg 为 image
      const rawPngUpload = await fetch(`${serverUrl}/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "server-probe.png", contentBase64: tinyPngB64 })
      });
      if (!rawPngUpload.ok) {
        throw new Error(`18 /upload PNG 探测失败: HTTP ${rawPngUpload.status}`);
      }
      const rawPngAtt = await rawPngUpload.json();
      if (rawPngAtt.kind !== "image" || rawPngAtt.mimeType !== "image/png") {
        throw new Error(`18 /upload PNG 推断异常: ${JSON.stringify(rawPngAtt)}`);
      }

      const rawJpgUpload = await fetch(`${serverUrl}/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "server-probe.jpg",
          contentBase64: fakeJpgB64,
          mimeType: "application/octet-stream"
        })
      });
      if (!rawJpgUpload.ok) {
        throw new Error(`18 /upload JPG 探测失败: HTTP ${rawJpgUpload.status}`);
      }
      const rawJpgAtt = await rawJpgUpload.json();
      if (rawJpgAtt.kind !== "image" || rawJpgAtt.mimeType !== "image/jpeg") {
        throw new Error(`18 /upload JPG 推断异常: ${JSON.stringify(rawJpgAtt)}`);
      }

      const rpcLocal18 = async (method, params, tag) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`18 ${method} failed: ${json.error.message}`);
        return json.result;
      };

      const origSettings = await rpcLocal18("settings.get", {}, "18-get-settings");
      let settingsPatched = false;
      let desktop18Ctx = null;
      let createdSessionId = null;

      try {
        await rpcLocal18(
          "settings.update",
          {
            activeModelId: "prov-mock-176::vision-agent",
            providers: [{ id: "prov-mock-176", name: "Mock", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock-176::vision-agent",
                providerId: "prov-mock-176",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock Vision Agent",
                enabled: true,
                supportsVision: true,
                supportsReasoning: false,
                supportedReasoningEfforts: [],
                reasoningEffort: "low",
                contextWindowTokens: 128000,
                maxOutputTokens: 4096,
                temperature: 0.2,
                fallbackModels: []
              }
            ]
          },
          "18-enable-vision-model"
        );
        settingsPatched = true;

        desktop18Ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktop18Ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktop18Ctx.addInitScript(
          ({ daemonUrl, pngB64 }) => {
            const storageKey = "desktop-e2e-cc-auth-176";
            window.__DESKTOP_TEST_BRIDGE__ = {
              platform: "win32",
              minimizeWindow: async () => {},
              toggleMaximizeWindow: async () => {},
              closeWindow: async () => {},
              pickFolder: async () => null,
              // 故意不返回 mimeType，验证 桌面测试桥接层与服务端联动补齐
              pickFiles: async () => [
                {
                  name: "desktop-vision-sample.png",
                  path: "C:\\tmp\\desktop-vision-sample.png",
                  contentBase64: pngB64
                }
              ],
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
          },
          { daemonUrl: serverUrl, pngB64: tinyPngB64 }
        );

        const dPage = await desktop18Ctx.newPage();
        attachListeners(dPage, "desktop-18-mime");
        await dPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup] = await Promise.all([
          desktop18Ctx.waitForEvent("page", { timeout: 15_000 }),
          dPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup.locator('button[type="submit"]').click();

        await dPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });
        await dPage.getByRole("button", { name: "新建对话" }).click();
        await dPage.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });

        const modeTrigger = dPage.locator('[data-testid="permission-mode-trigger"]');
        if (await modeTrigger.isVisible().catch(() => false)) {
          const modeText = (await modeTrigger.textContent()) || "";
          if (!modeText.includes("自动")) {
            await modeTrigger.click();
            await dPage.getByRole("menuitem", { name: /自动/ }).click();
          }
        }

        const beforeSessions = await rpcLocal18("session.list", {}, "18-list-before");
        const beforeIds = new Set(beforeSessions.map((s) => s.id));

        await dPage.locator('button[aria-label="添加上下文"]').click();
        const uploadPromise = dPage.waitForResponse(
          (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
          { timeout: 15_000 }
        );
        await dPage.getByRole("menuitem", { name: /添加文件或图片/ }).click();
        const uploadRes = await uploadPromise;
        if (uploadRes.status() !== 200) {
          throw new Error(`18 Desktop pickFiles 上传失败: HTTP ${uploadRes.status()}`);
        }
        const uploadReqJson = uploadRes.request().postDataJSON();
        const uploadResJson = await uploadRes.json();
        if (uploadReqJson?.mimeType !== "image/png") {
          throw new Error(`18 Desktop bridge 未补齐请求 mimeType: ${JSON.stringify(uploadReqJson)}`);
        }
        if (uploadResJson?.kind !== "image" || uploadResJson?.mimeType !== "image/png") {
          throw new Error(`18 上传返回 AttachmentRef 异常: ${JSON.stringify(uploadResJson)}`);
        }

        const attachBar = dPage.locator('[data-testid="composer-attachments-bar"]');
        await attachBar.getByText("desktop-vision-sample.png", { exact: true }).waitFor({
          state: "visible",
          timeout: 8_000
        });

        await sendPrompt(dPage, "请查看 Desktop 选择器附带的图片");
        await dPage
          .locator('[data-testid="main-conversation-column"]')
          .getByText("desktop-vision-sample.png")
          .first()
          .waitFor({ state: "visible", timeout: 12_000 });

        let completedOk = false;
        let lastEventTypes = [];
        for (let deadline = Date.now() + 20_000; Date.now() < deadline; ) {
          if (!createdSessionId) {
            const afterSessions = await rpcLocal18("session.list", {}, "18-list-after");
            const created = afterSessions.find((s) => !beforeIds.has(s.id));
            createdSessionId = created?.id ?? null;
          }
          if (createdSessionId) {
            const det = await rpcLocal18("session.get", { sessionId: createdSessionId }, "18-poll-sess");
            const evTypes = (det.events || []).map((e) => e.event?.type);
            lastEventTypes = evTypes;
            if (det?.session?.status === "error" || evTypes.includes("error")) {
              throw new Error(`18 会话执行报错: ${JSON.stringify(evTypes)}`);
            }
            if (det?.session?.status === "idle" && evTypes.includes("message.completed")) {
              completedOk = true;
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        if (!createdSessionId) {
          throw new Error("18 未创建新会话");
        }
        if (!completedOk) {
          throw new Error(`18 会话未在超时前完成回复: ${JSON.stringify(lastEventTypes)}`);
        }
        await dPage
          .locator('[data-message-role="assistant"]')
          .first()
          .waitFor({ state: "visible", timeout: 10_000 });
        if ((await dPage.locator('[data-testid="session-error-card"]').count()) !== 0) {
          throw new Error("18 发送图片附件后不应出现错误提示卡片");
        }

        const telemetry = await collectDomTelemetry(dPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`18 Desktop 界面遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const screenshot = await snap(dPage, "18-desktop-picker-image-mime.png");
        return {
          screenshot,
          telemetry,
          uploadReqMimeType: uploadReqJson.mimeType,
          uploadResKind: uploadResJson.kind,
          uploadResMimeType: uploadResJson.mimeType
        };
      } finally {
        if (desktop18Ctx) await desktop18Ctx.close().catch(() => {});
        if (createdSessionId) {
          await rpcLocal18("session.delete", { sessionId: createdSessionId }, "18-del-sess").catch(() => {});
        }
        if (settingsPatched && origSettings) {
          await rpcLocal18(
            "settings.update",
            {
              activeModelId: origSettings.activeModelId ?? "",
              providers: origSettings.providers ?? [],
              models: origSettings.models ?? []
            },
            "18-restore-settings"
          ).catch(() => {});
        }
      }
    });

    // 19. Issue #180：MCP 运行时连接失败对用户可见，设置同步失败态且脱敏，正常连接无常驻提示
    await runScenario(scenarios, "19-mcp-runtime-failure-visibility", async () => {
      const rpcLocal19 = async (method, params, tag) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`19 ${method} failed: ${json.error.message}`);
        return json.result;
      };

      // 分配一个立即关闭的本地端口，确保连接必然快速失败且不依赖外部网络
      const closedPort = await new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => {
          const addr = srv.address();
          const port = typeof addr === "object" && addr ? addr.port : 0;
          srv.close(() => resolve(port));
        });
      });

      const origSettings = await rpcLocal19("settings.get", {}, "19-get-settings");
      let settingsPatched = false;
      let desktop19Ctx = null;
      const createdSessionIds = [];

      try {
        const failingServerId = "mcp-e2e-broken-180";
        await rpcLocal19(
          "settings.update",
          {
            activeModelId: "prov-mock-180::echo-agent",
            providers: [{ id: "prov-mock-180", name: "Mock", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock-180::echo-agent",
                providerId: "prov-mock-180",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock Agent",
                enabled: true,
                supportsVision: false,
                supportsReasoning: false,
                supportedReasoningEfforts: [],
                reasoningEffort: "low",
                contextWindowTokens: 128000,
                maxOutputTokens: 4096,
                temperature: 0.2,
                fallbackModels: []
              }
            ],
            mcpServers: [
              {
                id: failingServerId,
                name: "故障测试连接器",
                transport: "streamable_http",
                url: `http://127.0.0.1:${closedPort}/mcp?token=e2e-secret-query-180`,
                headers: {
                  Authorization: "Bearer e2e-secret-hdr-180"
                },
                enabled: true,
                toolCount: 2
              }
            ]
          },
          "19-setup-broken-mcp"
        );
        settingsPatched = true;

        desktop19Ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktop19Ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktop19Ctx.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-180";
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

        const dPage = await desktop19Ctx.newPage();
        attachListeners(dPage, "desktop-19-mcp");
        await dPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup] = await Promise.all([
          desktop19Ctx.waitForEvent("page", { timeout: 15_000 }),
          dPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup.locator('button[type="submit"]').click();

        await dPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });
        await dPage.getByRole("button", { name: "新建对话" }).click();
        await dPage.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });

        // 空会话初始化界面不得有 MCP 提示卡片
        if ((await dPage.locator('[data-testid="mcp-runtime-warning-card"]').count()) !== 0) {
          throw new Error("19 空会话初始界面不应展示 mcp-runtime-warning-card");
        }

        const beforeIds1 = new Set((await rpcLocal19("session.list", {}, "19-list-1")).map((s) => s.id));
        await sendPrompt(dPage, "测试故障 MCP 连接器可见性");

        const warnCard = dPage.locator('[data-testid="mcp-runtime-warning-card"]');
        await warnCard.waitFor({ state: "visible", timeout: 15_000 });
        const warnText = (await warnCard.textContent()) || "";
        if (!warnText.includes("故障测试连接器") || !warnText.includes("不可用")) {
          throw new Error(`19 MCP 失败提醒文案异常: ${warnText}`);
        }
        if (warnText.includes("e2e-secret-query-180") || warnText.includes("e2e-secret-hdr-180")) {
          throw new Error(`19 MCP 失败提醒泄露明文密钥: ${warnText}`);
        }

        // 记录会话 ID 并等待回合结束
        let sess1Id = null;
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          if (!sess1Id) {
            const listNow = await rpcLocal19("session.list", {}, "19-list-1-after");
            sess1Id = listNow.find((s) => !beforeIds1.has(s.id))?.id ?? null;
            if (sess1Id) createdSessionIds.push(sess1Id);
          }
          if (sess1Id) {
            const det = await rpcLocal19("session.get", { sessionId: sess1Id }, "19-poll-1");
            if (det?.session?.status === "idle") break;
          }
          await new Promise((r) => setTimeout(r, 150));
        }

        const warningCardShot = await snap(dPage, "19a-mcp-runtime-warning-card.png");

        // 点击「打开设置」核对连接器状态与脱敏错误信息一致
        await warnCard.getByRole("button", { name: "打开设置" }).click();
        const dialog = dPage.locator('div[role="dialog"][aria-label="设置"]');
        await dialog.waitFor({ state: "visible", timeout: 8_000 });
        const errBadge = dialog.locator(`[data-testid="mcp-status-error-${failingServerId}"]`);
        await errBadge.waitFor({ state: "visible", timeout: 8_000 });
        const errLine = dialog.locator(`[data-testid="mcp-last-error-${failingServerId}"]`);
        await errLine.waitFor({ state: "visible", timeout: 8_000 });
        const errLineText = (await errLine.textContent()) || "";
        if (errLineText.includes("e2e-secret-query-180") || errLineText.includes("e2e-secret-hdr-180")) {
          throw new Error(`19 设置页连接器错误泄露明文密钥: ${errLineText}`);
        }
        const settingsFailureShot = await snap(dPage, "19b-mcp-settings-failure-state.png");
        await closeAnyModal(dPage);

        // 移除故障连接器，新建正常会话后不得展示任何 MCP 警告或常驻健康提示
        await rpcLocal19("settings.update", { mcpServers: [] }, "19-clear-mcp");
        await dPage.getByRole("button", { name: "新建对话" }).click();
        await dPage.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        const beforeIds2 = new Set((await rpcLocal19("session.list", {}, "19-list-2")).map((s) => s.id));
        await sendPrompt(dPage, "移除故障连接器后的正常对话");
        let sess2Id = null;
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          if (!sess2Id) {
            const listNow = await rpcLocal19("session.list", {}, "19-list-2-after");
            sess2Id = listNow.find((s) => !beforeIds2.has(s.id))?.id ?? null;
            if (sess2Id) createdSessionIds.push(sess2Id);
          }
          if (sess2Id) {
            const det = await rpcLocal19("session.get", { sessionId: sess2Id }, "19-poll-2");
            if (det?.session?.status === "idle") break;
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        await dPage
          .locator('[data-message-role="assistant"]')
          .first()
          .waitFor({ state: "visible", timeout: 10_000 });
        if ((await dPage.locator('[data-testid="mcp-runtime-warning-card"]').count()) !== 0) {
          throw new Error("19 正常会话不应显示 mcp-runtime-warning-card");
        }

        const telemetry = await collectDomTelemetry(dPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`19 MCP 提示场景遥测异常: ${JSON.stringify(telemetry)}`);
        }

        return {
          screenshot: warningCardShot,
          settingsFailureShot,
          telemetry,
          warnText
        };
      } finally {
        if (desktop19Ctx) await desktop19Ctx.close().catch(() => {});
        for (const sid of createdSessionIds) {
          await rpcLocal19("session.delete", { sessionId: sid }, "19-del-sess").catch(() => {});
        }
        if (settingsPatched && origSettings) {
          await rpcLocal19(
            "settings.update",
            {
              activeModelId: origSettings.activeModelId ?? "",
              providers: origSettings.providers ?? [],
              models: origSettings.models ?? [],
              mcpServers: origSettings.mcpServers ?? []
            },
            "19-restore-settings"
          ).catch(() => {});
        }
      }
    });

    // 19-human-takeover-cross-device-resolve. Issue #174：一次性 VNC 票据失效/重签安全闭环、仅关面板/刷新不结束与 Web/Desktop 跨设备 takeover.resolved 同步
    await runScenario(scenarios, "19-human-takeover-cross-device-resolve", async () => {
      const WsClient = loadWs(repoRoot);
      const rpcCloud19 = async (method, params, tag, extraHeaders = {}) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`,
            ...extraHeaders
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const text = await res.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        if (!json || json.error) {
          throw new Error(`19-takeover RPC ${method} 失败 (HTTP ${res.status}): ${text}`);
        }
        return { result: json.result, rawText: text };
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

      const ssoLoginWebPage = async (ctx, targetPage) => {
        await targetPage.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await targetPage
          .locator('[data-testid="control-center-login-view"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        const [popup] = await Promise.all([
          ctx.waitForEvent("page", { timeout: 15_000 }),
          targetPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup
          .locator('[data-testid="admin-login-sso-banner"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        await popup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup.locator('button[type="submit"]').click();
        await expandSidebarIfNeeded(targetPage);
      };

      const issueWsTicket19 = async (purpose, sessionId) => {
        const res = await fetch(`${controlPlaneUrl}/api/auth/ws-ticket`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ purpose, sessionId })
        });
        const body = await res.json();
        if (res.status !== 200 || !body.ticket) {
          throw new Error(`19-takeover 签发 ${purpose} 票据失败: HTTP ${res.status} ${JSON.stringify(body)}`);
        }
        return body.ticket;
      };

      const expectWsVncReject = (wsUrl) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`19-takeover VNC 拒绝超时: ${wsUrl}`)), 5_000);
          const ws = new WsClient(wsUrl);
          ws.once("error", () => {});
          ws.once("unexpected-response", (_req, res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => {
              clearTimeout(timer);
              const text = Buffer.concat(chunks).toString("utf8");
              let parsed = null;
              try {
                parsed = JSON.parse(text);
              } catch {
                parsed = null;
              }
              ws.terminate();
              resolve({ statusCode: res.statusCode ?? 0, text, json: parsed });
            });
          });
          ws.once("open", () => {
            clearTimeout(timer);
            ws.close();
            reject(new Error(`19-takeover 预期 VNC 握手被拒却建连成功: ${wsUrl}`));
          });
        });

      const expectWsVncUpgradeAndClose = (wsUrl) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`19-takeover VNC 握手超时: ${wsUrl}`)), 5_000);
          const ws = new WsClient(wsUrl);
          ws.once("open", () => {
            clearTimeout(timer);
            ws.close();
            resolve(true);
          });
          ws.once("unexpected-response", (_req, res) => {
            clearTimeout(timer);
            res.resume();
            const status = res.statusCode ?? 0;
            ws.terminate();
            reject(new Error(`19-takeover 合法 VNC 票据建连被拒: HTTP ${status}`));
          });
          ws.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });

      const assertTakeoverFooterCopy = async (targetPage, label) => {
        const footer = targetPage.locator('[data-testid="takeover-action-footer"]');
        await footer.waitFor({ state: "visible", timeout: 10_000 });
        const completeText = (await footer.locator('[data-testid="takeover-complete-btn"]').textContent())?.trim() ?? "";
        const cancelText = (await footer.locator('[data-testid="takeover-cancel-btn"]').textContent())?.trim() ?? "";
        if (!completeText.includes("交还继续") || completeText.includes("Agent")) {
          throw new Error(`${label} 交还按钮文案不符合 #399: ${completeText}`);
        }
        if (!cancelText.includes("取消接管")) {
          throw new Error(`${label} 取消按钮文案不符合 #166: ${cancelText}`);
        }
        if (
          (await footer.getByRole("button", { name: "继续", exact: true }).count()) !== 0 ||
          (await footer.getByRole("button", { name: "中止", exact: true }).count()) !== 0
        ) {
          throw new Error(`${label} 不应出现「继续 / 中止」旧文案按钮`);
        }
      };

      const pollSessionUntilIdle = async (sessionId, tag) => {
        const deadline = Date.now() + 15_000;
        let lastDetail = null;
        while (Date.now() < deadline) {
          const { result } = await rpcCloud19("session.get", { sessionId }, tag);
          lastDetail = result;
          if (result?.session?.status === "idle") return result;
          await new Promise((r) => setTimeout(r, 120));
        }
        throw new Error(`19-takeover 会话 ${sessionId} 未恢复为 idle: ${lastDetail?.session?.status}`);
      };

      const assertResolvedSequence = (events, afterSeq, expectedResolution, label) => {
        const tail = (events || []).filter((e) => e.seq > afterSeq);
        const resolvedEv = tail.find(
          (e) => e.event?.type === "takeover.resolved" && e.event?.resolution === expectedResolution
        );
        if (!resolvedEv) {
          throw new Error(`${label} 缺少 takeover.resolved(${expectedResolution}): ${JSON.stringify(tail.map((e) => e.event?.type))}`);
        }
        const runningEv = tail.find(
          (e) => e.seq > resolvedEv.seq && e.event?.type === "session.status" && e.event?.status === "running"
        );
        const idleEv = tail.find(
          (e) => e.seq > resolvedEv.seq && e.event?.type === "session.status" && e.event?.status === "idle"
        );
        if (!runningEv || !idleEv || runningEv.seq >= idleEv.seq) {
          throw new Error(
            `${label} 交还/取消后状态序列异常（需 takeover.resolved -> running -> idle）: ${JSON.stringify(tail.map((e) => ({ seq: e.seq, type: e.event?.type, status: e.event?.status })))}`
          );
        }
        if (expectedResolution === "aborted") {
          const toolEv = tail.find(
            (e) =>
              e.seq > resolvedEv.seq &&
              e.event?.type === "tool.completed" &&
              e.event?.toolName === "browser_request_takeover"
          );
          if (!toolEv || !String(toolEv.event?.result ?? "").includes("takeover_aborted")) {
            throw new Error(`${label} aborted 后缺少 takeover_aborted 工具完成记录`);
          }
        }
        return idleEv.seq;
      };

      let ctxA = null;
      let ctxB = null;
      let ctxDesktop = null;
      const createdSessionIds = [];
      const resumeRequestsA = [];
      const resumeRequestsB = [];
      const resumeRequestsDesktop = [];

      try {
        // A. 中控 /vnc/:sessionId 一次性票据安全闭环（Node 侧 WebSocket，不触发浏览器控制台报错）
        const legacyCreateWsRes = await fetch(`${controlPlaneUrl}/api/me/workspaces`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ name: "E2E VNC Isolation WS2 174" })
        });
        await legacyCreateWsRes.body?.cancel().catch(() => {});
        if (legacyCreateWsRes.status !== 410) {
          throw new Error(`19-takeover POST /api/me/workspaces 应返回 410，实际 HTTP ${legacyCreateWsRes.status}`);
        }
        const { result: primaryVncSess } = await rpcCloud19(
          "session.create",
          { title: "19 Primary VNC Space" },
          "19-create-vnc-s1"
        );
        const { result: secondaryVncSess } = await rpcCloud19(
          "session.create",
          { title: "19 Secondary VNC Space" },
          "19-create-vnc-s2"
        );
        const primaryVncSessId = primaryVncSess.id;
        const secondaryVncSessId = secondaryVncSess.id;
        createdSessionIds.push(primaryVncSessId, secondaryVncSessId);

        const baseWsControlUrl = controlPlaneUrl.replace(/^http/, "ws");
        const missingRes = await expectWsVncReject(`${baseWsControlUrl}/vnc/${encodeURIComponent(primaryVncSessId)}`);
        if (missingRes.statusCode !== 401 || missingRes.json?.code !== "MISSING_WS_TICKET") {
          throw new Error(`19-takeover 缺票应返回 401 MISSING_WS_TICKET: ${JSON.stringify(missingRes)}`);
        }

        const wsPurposeTicket = await issueWsTicket19("ws", primaryVncSessId);
        const wrongPurposeRes = await expectWsVncReject(
          `${baseWsControlUrl}/vnc/${encodeURIComponent(primaryVncSessId)}?ticket=${encodeURIComponent(wsPurposeTicket)}`
        );
        if (wrongPurposeRes.statusCode !== 403 || wrongPurposeRes.json?.code !== "TICKET_PURPOSE_MISMATCH") {
          throw new Error(`19-takeover 错 purpose 票据应返回 403 TICKET_PURPOSE_MISMATCH: ${JSON.stringify(wrongPurposeRes)}`);
        }

        const ws1Ticket = await issueWsTicket19("vnc", primaryVncSessId);
        const wrongSessRes = await expectWsVncReject(
          `${baseWsControlUrl}/vnc/${encodeURIComponent(secondaryVncSessId)}?ticket=${encodeURIComponent(ws1Ticket)}`
        );
        if (wrongSessRes.statusCode !== 403 || wrongSessRes.json?.code !== "TICKET_SESSION_MISMATCH") {
          throw new Error(`19-takeover 跨会话空间票据应返回 403 TICKET_SESSION_MISMATCH: ${JSON.stringify(wrongSessRes)}`);
        }

        const vncTicket1 = await issueWsTicket19("vnc", primaryVncSessId);
        await expectWsVncUpgradeAndClose(
          `${baseWsControlUrl}/vnc/${encodeURIComponent(primaryVncSessId)}?ticket=${encodeURIComponent(vncTicket1)}`
        );

        const replayRes = await expectWsVncReject(
          `${baseWsControlUrl}/vnc/${encodeURIComponent(primaryVncSessId)}?ticket=${encodeURIComponent(vncTicket1)}`
        );
        if (replayRes.statusCode !== 401 || replayRes.json?.code !== "INVALID_WS_TICKET") {
          throw new Error(`19-takeover 已消费 VNC 票据重放应被 401 拦截: ${JSON.stringify(replayRes)}`);
        }

        const vncTicket2 = await issueWsTicket19("vnc", primaryVncSessId);
        await expectWsVncUpgradeAndClose(
          `${baseWsControlUrl}/vnc/${encodeURIComponent(primaryVncSessId)}?ticket=${encodeURIComponent(vncTicket2)}`
        );

        // B. 启动两个独立 Web 上下文（设备 A 与设备 B）
        ctxA = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        ctxB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await ctxA.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
        await ctxB.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});

        const pageA = await ctxA.newPage();
        const pageB = await ctxB.newPage();
        attachListeners(pageA, "web-19-takeover-a");
        attachListeners(pageB, "web-19-takeover-b");

        const trackResumeRpc = (targetPage, bucket) => {
          targetPage.on("request", (req) => {
            if (req.url().endsWith("/rpc") && req.postData()?.includes("session.resumeTakeover")) {
              try {
                bucket.push(JSON.parse(req.postData() || "{}").params ?? null);
              } catch {
                // ignore
              }
            }
          });
        };
        trackResumeRpc(pageA, resumeRequestsA);
        trackResumeRpc(pageB, resumeRequestsB);

        await Promise.all([ssoLoginWebPage(ctxA, pageA), ssoLoginWebPage(ctxB, pageB)]);

        // 设备 A 发起会话并触发验证码接管
        const beforeIds = new Set((await rpcCloud19("session.list", {}, "19-before-list")).result.map((s) => s.id));
        await pageA
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await pageA.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await sendPrompt(pageA, "[takeover] 跨设备票据与同步门禁 #174");
        await pageA
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });

        const afterList = (await rpcCloud19("session.list", {}, "19-after-list")).result;
        const takeoverSess = afterList.find((s) => !beforeIds.has(s.id));
        if (!takeoverSess) {
          throw new Error("19-takeover 未找到设备 A 创建的接管会话");
        }
        createdSessionIds.push(takeoverSess.id);

        const initialDetail = await rpcCloud19("session.get", { sessionId: takeoverSess.id }, "19-init-detail");
        if (
          initialDetail.rawText.includes("127.0.0.1:6080") ||
          initialDetail.rawText.includes("localhost:6080") ||
          initialDetail.rawText.includes("websockify")
        ) {
          throw new Error(`19-takeover session.get 泄露内网 VNC 地址: ${initialDetail.rawText.slice(0, 400)}`);
        }

        // 设备 B 接手打开该会话并校验 #166 文案
        await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
        const rowB = await findSidebarSessionButton(pageB, takeoverSess.id);
        await rowB.waitFor({ state: "visible", timeout: 10_000 });
        await rowB.click();
        await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 10_000 });
        await assertTakeoverFooterCopy(pageB, "19-takeover Web 设备 B");

        // AC3：仅关闭面板不得发送 session.resumeTakeover，后端维持 awaiting_takeover，设备 A 保持接管态
        await pageB.locator('[data-testid="takeover-close-pane-btn"]').click();
        await pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 5_000 });
        await pageB.waitForTimeout(350);
        if (resumeRequestsA.length !== 0 || resumeRequestsB.length !== 0) {
          throw new Error(`19-takeover 仅收起面板不应发起 resumeTakeover: A=${JSON.stringify(resumeRequestsA)} B=${JSON.stringify(resumeRequestsB)}`);
        }
        const afterCloseDetail = (await rpcCloud19("session.get", { sessionId: takeoverSess.id }, "19-after-close")).result;
        if (
          afterCloseDetail?.session?.status !== "awaiting_takeover" ||
          (afterCloseDetail?.events ?? []).some((e) => e.event?.type === "takeover.resolved")
        ) {
          throw new Error(`19-takeover 仅收起面板后会话状态异常: ${afterCloseDetail?.session?.status}`);
        }
        if (
          !(await pageA
            .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
            .isVisible())
        ) {
          throw new Error("19-takeover 设备 B 仅关闭面板时，设备 A 不得收起接管态");
        }

        // AC3：设备 B 刷新页面不得结束 awaiting_takeover，设备 A 保持接管态，且设备 B 仍可重开完成
        await pageB.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
        await expandSidebarIfNeeded(pageB);
        await pageB.waitForTimeout(400);
        if (resumeRequestsA.length !== 0 || resumeRequestsB.length !== 0) {
          throw new Error(`19-takeover 刷新页面不应发起 resumeTakeover: B=${JSON.stringify(resumeRequestsB)}`);
        }
        const afterReloadDetail = (await rpcCloud19("session.get", { sessionId: takeoverSess.id }, "19-after-reload")).result;
        if (
          afterReloadDetail?.session?.status !== "awaiting_takeover" ||
          (afterReloadDetail?.events ?? []).some((e) => e.event?.type === "takeover.resolved")
        ) {
          throw new Error(`19-takeover 刷新页面后会话状态异常: ${afterReloadDetail?.session?.status}`);
        }
        if (
          !(await pageA
            .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
            .isVisible())
        ) {
          throw new Error("19-takeover 设备 B 刷新页面时，设备 A 不得收起接管态");
        }

        const paneVisibleAfterReload = await pageB
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .isVisible()
          .catch(() => false);
        if (!paneVisibleAfterReload) {
          const reopenVisible = await pageB
            .locator('[data-testid="composer-reopen-takeover-btn"]')
            .isVisible()
            .catch(() => false);
          if (reopenVisible) {
            await pageB.locator('[data-testid="composer-reopen-takeover-btn"]').click();
          } else {
            await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
            const reloadRowB = await findSidebarSessionButton(pageB, takeoverSess.id);
            await reloadRowB.waitFor({ state: "visible", timeout: 10_000 });
            await reloadRowB.click();
          }
          await pageB
            .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
            .waitFor({ state: "visible", timeout: 10_000 });
        }

        const telemetryB = await collectDomTelemetry(pageB);
        if (telemetryB.horizontalOverflowPx > 0 || telemetryB.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`19-takeover 设备 B 接管画面遥测异常: ${JSON.stringify(telemetryB)}`);
        }
        const deviceBShot = await snap(pageB, "19-human-takeover-cross-device-b.png");

        // AC2：设备 B 点击「我已完成，交还 Agent」-> resumed，两端同步收起并经历 takeover.resolved -> running -> idle
        await pageB.locator('[data-testid="takeover-complete-btn"]').click();
        await Promise.all([
          pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 }),
          pageA.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 })
        ]);
        await pageA
          .locator('[data-testid="composer-interrupt-guard"]')
          .waitFor({ state: "detached", timeout: 10_000 });

        const resumedDetail = await pollSessionUntilIdle(takeoverSess.id, "19-poll-resumed-idle");
        const turn1EndSeq = assertResolvedSequence(
          resumedDetail.events,
          0,
          "resumed",
          "19-takeover Web Turn 1"
        );
        if (resumeRequestsB.length !== 1 || resumeRequestsB[0]?.resolution !== "resumed") {
          throw new Error(`19-takeover 设备 B 交还请求参数异常: ${JSON.stringify(resumeRequestsB)}`);
        }

        const deviceASyncedTelemetry = await collectDomTelemetry(pageA);
        if (deviceASyncedTelemetry.horizontalOverflowPx > 0 || deviceASyncedTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`19-takeover 设备 A 同步后遥测异常: ${JSON.stringify(deviceASyncedTelemetry)}`);
        }
        const deviceASyncedShot = await snap(pageA, "19-human-takeover-cross-device-a-synced.png");

        // AC2：同一会话设备 B 再触发登录接管并点击「取消接管」(aborted)，设备 A 同步收起
        await pageB.waitForFunction(
          () => {
            const ta = document.querySelector("textarea");
            const stopBtn = document.querySelector('button[aria-label="停止生成"]');
            return Boolean(ta && !ta.disabled && !stopBtn && !ta.placeholder.includes("其他设备"));
          },
          undefined,
          { timeout: 10_000 }
        );
        await sendPrompt(pageB, "[takeover:login] 跨设备登录取消门禁 #174");
        await Promise.all([
          pageB
            .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
            .waitFor({ state: "visible", timeout: 15_000 }),
          pageA
            .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
            .waitFor({ state: "visible", timeout: 15_000 })
        ]);

        await pageB.locator('[data-testid="takeover-cancel-btn"]').click();
        await Promise.all([
          pageB.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 }),
          pageA.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 })
        ]);
        const abortedDetail = await pollSessionUntilIdle(takeoverSess.id, "19-poll-aborted-idle");
        assertResolvedSequence(abortedDetail.events, turn1EndSeq, "aborted", "19-takeover Web Turn 2");
        if (resumeRequestsB.length !== 2 || resumeRequestsB[1]?.resolution !== "aborted") {
          throw new Error(`19-takeover 设备 B 取消接管参数异常: ${JSON.stringify(resumeRequestsB)}`);
        }

        // C. Desktop 云端会话入口接管闭环（注入 renderTakeoverViewport，验证仅关面板不结束 + resumed + aborted 与 pageA 同步）
        ctxDesktop = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await ctxDesktop.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await ctxDesktop.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-174";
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

        const dPage = await ctxDesktop.newPage();
        attachListeners(dPage, "desktop-19-takeover");
        trackResumeRpc(dPage, resumeRequestsDesktop);

        await dPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage
          .locator('[data-testid="control-center-login-view"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        const [dPopup] = await Promise.all([
          ctxDesktop.waitForEvent("page", { timeout: 15_000 }),
          dPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await dPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await dPopup
          .locator('[data-testid="admin-login-sso-banner"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        await dPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await dPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await dPopup.locator('button[type="submit"]').click();
        await expandSidebarIfNeeded(dPage);
        await dPage
          .locator('[data-testid="desktop-session-source-switch"]')
          .waitFor({ state: "visible", timeout: 10_000 });

        // Web 设备 A 新建云端会话并触发 MFA 接管
        const beforeDesktopIds = new Set(
          (await rpcCloud19("session.list", {}, "19-before-desktop-list")).result.map((s) => s.id)
        );
        await pageA
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await pageA.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        await sendPrompt(pageA, "[takeover:mfa] 桌面端云端接管同步门禁 #174");
        await pageA
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });

        const afterDesktopList = (await rpcCloud19("session.list", {}, "19-after-desktop-list")).result;
        const desktopTakeoverSess = afterDesktopList.find((s) => !beforeDesktopIds.has(s.id));
        if (!desktopTakeoverSess) {
          throw new Error("19-takeover 未找到 Desktop 云端验证会话");
        }
        createdSessionIds.push(desktopTakeoverSess.id);

        await dPage.evaluate(() => window.dispatchEvent(new Event("focus")));
        const cloudRowDesktop = dPage.getByTestId(`sidebar-running-cloud-${desktopTakeoverSess.id}`);
        await cloudRowDesktop.waitFor({ state: "visible", timeout: 10_000 });
        await cloudRowDesktop.click();
        await dPage
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 15_000 });
        await assertTakeoverFooterCopy(dPage, "19-takeover Desktop 云端接管");

        // Desktop 仅收起面板不得结束接管
        await dPage.locator('[data-testid="takeover-close-pane-btn"]').click();
        await dPage.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 5_000 });
        await dPage.waitForTimeout(350);
        if (resumeRequestsDesktop.length !== 0) {
          throw new Error(`19-takeover Desktop 仅收起面板不应触发 resumeTakeover: ${JSON.stringify(resumeRequestsDesktop)}`);
        }
        const desktopAfterClose = (
          await rpcCloud19("session.get", { sessionId: desktopTakeoverSess.id }, "19-desktop-after-close")
        ).result;
        if (desktopAfterClose?.session?.status !== "awaiting_takeover") {
          throw new Error(`19-takeover Desktop 仅收起面板后会话状态异常: ${desktopAfterClose?.session?.status}`);
        }
        if (
          !(await pageA
            .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
            .isVisible())
        ) {
          throw new Error("19-takeover Desktop 仅关闭面板时，Web 设备 A 不得收起接管态");
        }

        await dPage.locator('[data-testid="composer-reopen-takeover-btn"]').click();
        await dPage
          .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
          .waitFor({ state: "visible", timeout: 5_000 });

        const desktopTelemetry = await collectDomTelemetry(dPage);
        if (desktopTelemetry.horizontalOverflowPx > 0 || desktopTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`19-takeover Desktop 接管画面遥测异常: ${JSON.stringify(desktopTelemetry)}`);
        }
        const desktopTakeoverShot = await snap(dPage, "19-human-takeover-desktop-cloud.png");

        // Desktop 点击「我已完成，交还 Agent」-> resumed，Desktop 与 Web 设备 A 同步收起
        await dPage.locator('[data-testid="takeover-complete-btn"]').click();
        await Promise.all([
          dPage.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 }),
          pageA.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 })
        ]);
        const desktopResumedDetail = await pollSessionUntilIdle(
          desktopTakeoverSess.id,
          "19-desktop-poll-resumed"
        );
        const desktopTurn1EndSeq = assertResolvedSequence(
          desktopResumedDetail.events,
          0,
          "resumed",
          "19-takeover Desktop Turn 1"
        );

        // Desktop 再次触发登录墙并点击「取消接管」(aborted)，验证 Desktop 与 Web 设备 A 同步收起
        await dPage.waitForFunction(
          () => {
            const ta = document.querySelector("textarea");
            const stopBtn = document.querySelector('button[aria-label="停止生成"]');
            return Boolean(ta && !ta.disabled && !stopBtn && !ta.placeholder.includes("其他设备"));
          },
          undefined,
          { timeout: 10_000 }
        );
        await sendPrompt(dPage, "[takeover:login] 桌面端云端取消同步门禁 #174");
        await Promise.all([
          dPage
            .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
            .waitFor({ state: "visible", timeout: 15_000 }),
          pageA
            .locator('[data-testid="browser-takeover-pane"][data-takeover-active="true"]')
            .waitFor({ state: "visible", timeout: 15_000 })
        ]);
        await dPage.locator('[data-testid="takeover-cancel-btn"]').click();
        await Promise.all([
          dPage.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 }),
          pageA.locator('[data-testid="browser-takeover-pane"]').waitFor({ state: "hidden", timeout: 15_000 })
        ]);
        const desktopAbortedDetail = await pollSessionUntilIdle(
          desktopTakeoverSess.id,
          "19-desktop-poll-aborted"
        );
        assertResolvedSequence(
          desktopAbortedDetail.events,
          desktopTurn1EndSeq,
          "aborted",
          "19-takeover Desktop Turn 2"
        );

        return {
          screenshot: deviceBShot,
          deviceASyncedShot,
          desktopTakeoverShot,
          telemetry: deviceASyncedTelemetry,
          telemetryB,
          desktopTelemetry,
          takeoverSessionId: takeoverSess.id,
          desktopSessionId: desktopTakeoverSess.id
        };
      } finally {
        if (ctxDesktop) await ctxDesktop.close().catch(() => {});
        if (ctxB) await ctxB.close().catch(() => {});
        if (ctxA) await ctxA.close().catch(() => {});
        for (const sid of createdSessionIds) {
          await rpcCloud19("session.delete", { sessionId: sid }, `19-del-${sid}`).catch(() => {});
        }
      }
    });

    // 20. Issue #175：Web（中控代理）与 Desktop（本地 + Git Worktree）附件原始字节落盘与 sessionId 路由
}
