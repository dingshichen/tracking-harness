import { runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry } from "../helpers/dom-telemetry.mjs";
import { sendPrompt } from "../helpers/workbench-ui.mjs";

/**
 * Super-agent 任务面板生命周期与线程抽屉路由场景（33 ~ 34）。
 * @author ding.shichen
 */
export async function runSuperagentTasksAndThreadsScenarios(ctx) {
  const { webUrl, controlPlaneUrl, browser, scenarios, attachListeners, snap, page, e2eCredentials, e2eAuth } = ctx;
    await runScenario(scenarios, "33-superagent-tasks-panel-lifecycle", async () => {
      const rpcCloud33 = async (method, params = {}, id = `33-${method}`) => {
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
          throw new Error(`33 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };

      let webCtx33 = null;
      let origCloudSettings33 = null;
      let cloudSettingsPatched33 = false;
      const createdBotIds33 = [];
      const createdSessionIds33 = [];

      try {
        origCloudSettings33 = await rpcCloud33("settings.get", {}, "33-orig-cloud-settings");
        const cloudMock33 = (origCloudSettings33?.models ?? []).find(
          (m) => m.enabled !== false && (m.provider === "mock" || String(m.model).includes("mock"))
        );
        if (cloudMock33 && origCloudSettings33?.activeModelId !== cloudMock33.id) {
          await rpcCloud33("settings.update", { activeModelId: cloudMock33.id }, "33-select-cloud-mock");
          cloudSettingsPatched33 = true;
        }

        const createColleagueRes = await fetch(`${controlPlaneUrl}/api/admin/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({
            email: `e2e-colleague-328-${Date.now()}@tracking-harness.dev`,
            displayName: "协作成员328",
            password: "ColleaguePass328!",
            orgRole: "member"
          })
        });
        const colleague33 = await createColleagueRes.json();
        const colleague33Id = colleague33?.userId || colleague33?.id;
        if (!colleague33Id) {
          throw new Error(`33 创建协作成员未返回 userId: ${JSON.stringify(colleague33)}`);
        }

        const { bot: opsBot } = await rpcCloud33("bot.create", {
          name: "运维排障助手",
          instructions: "负责核验发布摘要、慢速扫描与异常重试"
        });
        createdBotIds33.push(opsBot.id);

        const grp33 = await rpcCloud33("session.create", {
          kind: "group",
          title: "运维任务协同群",
          participantUserIds: [colleague33Id],
          participantBotIds: [opsBot.id]
        });
        createdSessionIds33.push(grp33.id);

        webCtx33 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page33 = await webCtx33.newPage();
        attachListeners(page33, "web-33-tasks-panel");
        await page33.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page33.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup33] = await Promise.all([
          webCtx33.waitForEvent("page", { timeout: 15_000 }),
          page33.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup33.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup33.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup33.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup33.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup33.locator('button[type="submit"]').click();
        await page33.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        await page33.locator(`[data-session-id="${grp33.id}"]`).waitFor({ state: "visible", timeout: 15_000 });
        await page33.locator(`[data-session-id="${grp33.id}"]`).click();
        await page33.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === "运维任务协同群",
          undefined,
          { timeout: 10_000 }
        );

        // 0) #333 空任务页应安静留白，无「暂无任务记录」与「共 0 项任务」
        await page33.locator('[data-testid="im-right-tab-tasks"]').click();
        const emptyTasksText33 = (await page33.locator('[data-testid="im-right-panel-tasks"]').textContent()) || "";
        if (emptyTasksText33.includes("暂无任务记录") || /共\s*0\s*项任务/.test(emptyTasksText33)) {
          throw new Error(`33 空任务页不应显示「暂无任务记录」或「共 0 项任务」(#333): ${emptyTasksText33}`);
        }

        // 1) 制造失败([sa-fail])、待回答([sa-attention])、进行中([sa-slow])三类工单
        await sendPrompt(page33, "@运维排障助手 [sa-fail] 核验发布镜像摘要");
        await sendPrompt(page33, "@运维排障助手 [sa-attention] 确认切流新集群");
        const pollDeadline33 = Date.now() + 20_000;
        let failTkt = null;
        let attTkt = null;
        while (Date.now() < pollDeadline33) {
          const list = await rpcCloud33("bot.ticket.list", { sessionId: grp33.id }, "33-poll-fail-att");
          failTkt = list.find((t) => t.title.includes("核验发布镜像摘要") && t.state === "person/failed") || null;
          attTkt = list.find((t) => t.title.includes("确认切流新集群") && t.state === "person/answer") || null;
          if (failTkt && attTkt) break;
          await page33.waitForTimeout(200);
        }
        if (!failTkt || !attTkt) {
          throw new Error(`33 未就绪失败/待回答工单: fail=${failTkt?.state}, att=${attTkt?.state}`);
        }
        // #338: 对话区同步显示失败任务非阻塞短卡片
        await page33.locator(`[data-testid="bot-ticket-attention-card-${failTkt.ticketId}"]`).waitFor({ state: "visible", timeout: 8_000 });

        await sendPrompt(page33, "@运维排障助手 [sa-slow:8000] 长时间日志聚合扫描");
        let slowTkt = null;
        const slowDeadline33 = Date.now() + 12_000;
        while (Date.now() < slowDeadline33) {
          const list = await rpcCloud33("bot.ticket.list", { sessionId: grp33.id }, "33-poll-slow");
          slowTkt = list.find((t) => t.title.includes("长时间日志聚合扫描") && t.state === "working") || null;
          if (slowTkt) break;
          await page33.waitForTimeout(150);
        }
        if (!slowTkt) {
          throw new Error("33 进行中慢工单未进入 working 状态");
        }

        // 2) 切到右侧「任务」页，核验带计数徽标的四页签不折行/不挤碎 (#331) 与中文分组 (#328)
        await page33.locator('[data-testid="im-right-tab-tasks"]').click();
        await page33.locator('[data-testid="im-right-panel-tasks"]').waitFor({ state: "visible", timeout: 5_000 });
        await page33.locator(`[data-testid="bot-ticket-card-${slowTkt.ticketId}"]`).waitFor({ state: "visible", timeout: 5_000 });

        const tabWithCountAudit = await page33.evaluate(() => {
          const countBadge = document.querySelector('[data-testid="im-right-tab-tasks-count"]');
          const tablist = document.querySelector('[data-testid="im-right-panel-header"] [role="tablist"]');
          const tabBtns = Array.from(tablist?.querySelectorAll('[role="tab"]') || []);
          const rects = tabBtns.map((btn) => {
            const r = btn.getBoundingClientRect();
            return {
              text: (btn.textContent || "").trim(),
              top: Math.round(r.top),
              height: Math.round(r.height),
              right: Math.round(r.right),
              scrollWidth: btn.scrollWidth,
              clientWidth: btn.clientWidth
            };
          });
          const tasksText = document.querySelector('[data-testid="im-right-panel-tasks"]')?.textContent || "";
          const listRect = tablist?.getBoundingClientRect();
          return {
            countText: (countBadge?.textContent || "").trim(),
            rects,
            listRight: listRect ? Math.round(listRect.right) : 0,
            tasksText
          };
        });
        if (
          tabWithCountAudit.countText !== "3" ||
          tabWithCountAudit.rects.length < 3 ||
          tabWithCountAudit.rects.some(
            (r) =>
              Math.abs(r.top - tabWithCountAudit.rects[0].top) > 2 ||
              r.height > 36 ||
              r.right > tabWithCountAudit.listRight + 1 ||
              r.scrollWidth > r.clientWidth + 2
          ) ||
          !tabWithCountAudit.tasksText.includes("需要处理") ||
          !tabWithCountAudit.tasksText.includes("进行中") ||
          !tabWithCountAudit.tasksText.includes("失败") ||
          !tabWithCountAudit.tasksText.includes("待你回答") ||
          !tabWithCountAudit.tasksText.includes("执行中") ||
          /person\/|working|stopped|completed/.test(tabWithCountAudit.tasksText)
        ) {
          throw new Error(`33 任务页计数排版或中文分组状态异常 (#328/#331): ${JSON.stringify(tabWithCountAudit)}`);
        }
        const tasksGroupedScreenshot = await snap(page33, "33a-tasks-panel-grouped.png");

        // 3) 停止运行中工单 -> 转为「已停止」
        await page33.locator(`[data-testid="bot-ticket-quick-stop-${slowTkt.ticketId}"]`).click();
        await page33.waitForFunction(
          (tid) => {
            const card = document.querySelector(`[data-testid="bot-ticket-card-${tid}"]`);
            return Boolean(card && (card.textContent || "").includes("已停止"));
          },
          slowTkt.ticketId,
          { timeout: 10_000 }
        );

        // 4) 点开失败工单详情 -> 点击「重试」-> 回到完成态 -> 返回列表
        await page33.locator(`[data-testid="bot-ticket-card-${failTkt.ticketId}"]`).getByText("核验发布镜像摘要").click();
        const detailEl33 = page33.locator('[data-testid="bot-ticket-detail-view"]');
        await detailEl33.waitFor({ state: "visible", timeout: 5_000 });
        await page33.locator('[data-testid="bot-ticket-retry-btn"]').click();
        await page33.waitForFunction(
          () => {
            const el = document.querySelector('[data-testid="bot-ticket-detail-view"]');
            return Boolean(el && (el.textContent || "").includes("已完成"));
          },
          undefined,
          { timeout: 15_000 }
        );
        await page33.locator('[data-testid="bot-ticket-detail-back-btn"]').click();
        await page33.waitForFunction(
          (tid) => {
            const card = document.querySelector(`[data-testid="bot-ticket-card-${tid}"]`);
            return Boolean(card && (card.textContent || "").includes("已完成"));
          },
          failTkt.ticketId,
          { timeout: 5_000 }
        );

        // 5) 刷新页面后切回任务页确认持久化状态无回退
        await page33.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
        await page33.locator(`[data-session-id="${grp33.id}"]`).waitFor({ state: "visible", timeout: 15_000 });
        await page33.locator(`[data-session-id="${grp33.id}"]`).click();
        await page33.locator('[data-testid="im-right-tab-tasks"]').click();
        await page33.waitForFunction(
          ({ fId, sId }) => {
            const f = document.querySelector(`[data-testid="bot-ticket-card-${fId}"]`)?.textContent || "";
            const s = document.querySelector(`[data-testid="bot-ticket-card-${sId}"]`)?.textContent || "";
            return f.includes("已完成") && s.includes("已停止");
          },
          { fId: failTkt.ticketId, sId: slowTkt.ticketId },
          { timeout: 10_000 }
        );
        const tasksAfterRetryScreenshot = await snap(page33, "33b-tasks-panel-after-stop-retry.png");

        // 6) #339: 两项运行中任务并行时，输入栏「停止」弹出选择菜单逐个停，不动等待中(attTkt)任务
        await sendPrompt(page33, "@运维排障助手 [sa-slow:8000] 并行检查任务甲");
        await sendPrompt(page33, "@运维排障助手 [sa-slow:8000] 并行检查任务乙");
        let runA = null;
        let runB = null;
        const duoDeadline33 = Date.now() + 15_000;
        while (Date.now() < duoDeadline33) {
          const list = await rpcCloud33("bot.ticket.list", { sessionId: grp33.id }, "33-poll-duo");
          runA = list.find((t) => t.title.includes("并行检查任务甲") && (t.state === "working" || t.state === "working/queued")) || null;
          runB = list.find((t) => t.title.includes("并行检查任务乙") && (t.state === "working" || t.state === "working/queued")) || null;
          if (runA && runB) break;
          await page33.waitForTimeout(150);
        }
        if (!runA || !runB) {
          throw new Error(`33 双并行运行中任务未同时进入运行态: runA=${runA?.state}, runB=${runB?.state}`);
        }
        await page33.locator('[data-testid="composer-stop-btn"]').click();
        const stopMenu33 = page33.locator('[data-testid="composer-stop-menu"]');
        await stopMenu33.waitFor({ state: "visible", timeout: 5_000 });
        const stopMenuText33 = (await stopMenu33.textContent()) || "";
        if (!stopMenuText33.includes("并行检查任务甲") || !stopMenuText33.includes("并行检查任务乙") || stopMenuText33.includes("确认切流新集群")) {
          throw new Error(`33 composer-stop-menu 内容异常 (#339): ${stopMenuText33}`);
        }
        await page33.locator(`[data-testid="composer-stop-ticket-${runA.ticketId}"]`).click();
        await page33.waitForFunction(
          (tid) => (document.querySelector(`[data-testid="bot-ticket-card-${tid}"]`)?.textContent || "").includes("已停止"),
          runA.ticketId,
          { timeout: 10_000 }
        );
        const listAfterSelective33 = await rpcCloud33("bot.ticket.list", { sessionId: grp33.id }, "33-after-selective-stop");
        const attStillWaiting = listAfterSelective33.find((t) => t.ticketId === attTkt.ticketId)?.state === "person/answer";
        const runBStillAlive = ["working", "working/queued"].includes(
          listAfterSelective33.find((t) => t.ticketId === runB.ticketId)?.state
        );
        if (!attStillWaiting || !runBStillAlive) {
          throw new Error(`33 定向停止误伤其余任务 (#339): ${JSON.stringify(listAfterSelective33)}`);
        }
        // 停止剩余 runB，并校验 #423 移除 Bot 分享后 bot.update 拒绝分享参数且详情页干净
        await page33.locator('[data-testid="composer-stop-btn"]').click();
        let shareRejected33 = false;
        try {
          await rpcCloud33("bot.update", { botId: opsBot.id, shareScope: "org" }, "33-share-org-denied");
        } catch {
          shareRejected33 = true;
        }
        if (!shareRejected33) {
          throw new Error("33 bot.update 不应再接受 shareScope 参数 (#423)");
        }
        await page33.locator(`[data-session-id="${opsBot.dmSessionId}"]`).click();
        await page33.locator('[data-testid="im-right-tab-details"]').click();
        await page33.locator('[data-testid="im-detail-name"]').waitFor({ state: "visible", timeout: 5_000 });
        if ((await page33.locator('[data-testid="im-detail-shared-privacy-note"]').count()) > 0) {
          throw new Error("33 Bot 详情不得出现分享或隐私隔离说明 (#335/#423)");
        }

        // 7) #343: 在左侧导航栏右键创建者的 Bot 私聊 -> 「删除 Bot」-> 二次确认永久删除并从群聊移除
        const dmRow33 = page33.locator(`aside[aria-label="左侧导航栏"] [data-session-id="${opsBot.dmSessionId}"]`);
        await dmRow33.click({ button: "right" });
        const ctxMenu33 = page33.locator('div[role="menu"][aria-label="上下文菜单"]');
        await ctxMenu33.waitFor({ state: "visible", timeout: 5_000 });
        await ctxMenu33.getByText("删除 Bot", { exact: true }).click();
        const delConfirmBtn33 = page33.locator('[data-testid="sidebar-delete-bot-confirm-btn"]');
        await delConfirmBtn33.waitFor({ state: "visible", timeout: 5_000 });
        await delConfirmBtn33.click();
        await dmRow33.waitFor({ state: "detached", timeout: 10_000 });
        const sessionsAfterDel33 = await rpcCloud33("session.list", {}, "33-after-bot-delete");
        const grpAfterDel33 = sessionsAfterDel33.find((s) => s.id === grp33.id);
        if (grpAfterDel33?.participants?.some((p) => p.type === "bot" && p.id === opsBot.id)) {
          throw new Error(`33 删除 Bot 后群聊仍残留已删 Bot 成员 (#343): ${JSON.stringify(grpAfterDel33.participants)}`);
        }
        await page33.locator(`[data-session-id="${grp33.id}"]`).click();

        const telemetry33 = await collectDomTelemetry(page33);
        if (
          telemetry33.horizontalOverflowPx > 0 ||
          telemetry33.unlabeledVisibleButtonsCount > 0 ||
          !telemetry33.composerVisible ||
          !telemetry33.composerUnobstructed
        ) {
          throw new Error(`33 页面遥测异常: ${JSON.stringify(telemetry33)}`);
        }

        return {
          tasksGroupedScreenshot,
          tasksAfterRetryScreenshot,
          telemetry: telemetry33,
          botId: opsBot.id,
          groupSessionId: grp33.id
        };
      } finally {
        if (webCtx33) await webCtx33.close().catch(() => {});
        if (cloudSettingsPatched33 && origCloudSettings33?.activeModelId !== undefined) {
          await rpcCloud33(
            "settings.update",
            { activeModelId: origCloudSettings33.activeModelId },
            "33-restore-cloud-mock"
          ).catch(() => {});
        }
        for (const sId of createdSessionIds33) {
          await rpcCloud33("session.delete", { sessionId: sId }, "33-clean-sess").catch(() => {});
        }
        for (const bId of createdBotIds33) {
          await rpcCloud33("bot.delete", { botId: bId }, "33-clean-bot").catch(() => {});
        }
      }
    });

    // 34. Issue #329 & #330：话题抽屉与右侧栏并发共存、IM 气泡层级对齐、点击任务胶囊保持话题、回复直达所属 Worker 且与主对话分流
    await runScenario(scenarios, "34-superagent-thread-drawer-routing", async () => {
      const rpcCloud34 = async (method, params = {}, id = `34-${method}`) => {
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
          throw new Error(`34 Cloud RPC ${method} 失败: ${JSON.stringify(json.error)}`);
        }
        return json.result;
      };

      let webCtx34 = null;
      let origCloudSettings34 = null;
      let cloudSettingsPatched34 = false;
      const createdBotIds34 = [];
      const createdSessionIds34 = [];

      try {
        origCloudSettings34 = await rpcCloud34("settings.get", {}, "34-orig-cloud-settings");
        const cloudMock34 = (origCloudSettings34?.models ?? []).find(
          (m) => m.enabled !== false && (m.provider === "mock" || String(m.model).includes("mock"))
        );
        if (cloudMock34 && origCloudSettings34?.activeModelId !== cloudMock34.id) {
          await rpcCloud34("settings.update", { activeModelId: cloudMock34.id }, "34-select-cloud-mock");
          cloudSettingsPatched34 = true;
        }

        const { bot: coopBot } = await rpcCloud34("bot.create", {
          name: "发布协同助手",
          instructions: "专注协同排障与话题跟进",
          avatar: { kind: "preset", presetId: "compass", color: "ocean" }
        });
        createdBotIds34.push(coopBot.id);

        const grp34 = await rpcCloud34("session.create", {
          kind: "group",
          title: "话题分流验证群",
          participantBotIds: [coopBot.id]
        });
        createdSessionIds34.push(grp34.id);

        webCtx34 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page34 = await webCtx34.newPage();
        attachListeners(page34, "web-34-thread-routing");
        await page34.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page34.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup34] = await Promise.all([
          webCtx34.waitForEvent("page", { timeout: 15_000 }),
          page34.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup34.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup34.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup34.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup34.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup34.locator('button[type="submit"]').click();
        await page34.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        await page34.locator(`[data-session-id="${grp34.id}"]`).waitFor({ state: "visible", timeout: 15_000 });
        await page34.locator(`[data-session-id="${grp34.id}"]`).click();
        await page34.waitForFunction(
          () => (document.querySelector('[data-testid="workbench-header-title"]')?.textContent || "").trim() === "话题分流验证群",
          undefined,
          { timeout: 10_000 }
        );

        // 1) 在群内派发一个工单并待其生成带 [sa-attention] 的长驻 Worker，验证对话打开话题抽屉 (#330)
        await sendPrompt(page34, "@发布协同助手 [sa-attention] 排查华东集群节点波动");
        const pollTktDeadline = Date.now() + 15_000;
        let tkt34 = null;
        while (Date.now() < pollTktDeadline) {
          const list = await rpcCloud34("bot.ticket.list", { sessionId: grp34.id }, "34-poll-ticket");
          tkt34 = list.find((t) => t.title.includes("排查华东集群节点波动") && t.threadRootId) || null;
          if (tkt34) break;
          await page34.waitForTimeout(150);
        }
        if (!tkt34) {
          throw new Error("34 未生成绑定线程根消息的工单");
        }
        await page34.locator('[data-testid="bot-attention-cards-region"]').waitFor({ state: "visible", timeout: 15_000 });

        // 通过卡片「话题」按钮打开话题抽屉
        await page34.locator(`[data-testid^="bot-attention-thread-"]`).first().click();
        const threadPanel = page34.locator('[data-testid="im-thread-panel"]');
        await threadPanel.waitFor({ state: "visible", timeout: 8_000 });
        await page34.locator(`[data-testid="thread-ticket-pill-${tkt34.ticketId}"]`).waitFor({ state: "visible", timeout: 8_000 });

        // 2) #330/#713 校验：打开话题后右侧栏保持挂载且同时可见；展示真实 Bot 头像/名字且无「助手」兜底；输入框 fullWidth 且带引导 placeholder
        const layoutAudit34 = await page34.evaluate(() => {
          const threadEl = document.querySelector('[data-testid="im-thread-panel"]');
          const rightEl = document.querySelector('[data-testid="im-right-panel"]');
          const mainCol = document.querySelector('[data-testid="main-conversation-column"]');
          const inputEl = threadEl?.querySelector('[data-testid="im-thread-reply-input"]');
          const inputParentRect = inputEl?.parentElement?.getBoundingClientRect();
          const inputParentStyle = inputEl?.parentElement ? getComputedStyle(inputEl.parentElement) : null;
          const padX = inputParentStyle
            ? parseFloat(inputParentStyle.paddingLeft || "0") + parseFloat(inputParentStyle.paddingRight || "0")
            : 0;
          const inputInnerWidth = inputParentRect ? inputParentRect.width - padX : 0;
          const inputRect = inputEl?.getBoundingClientRect();
          const threadRect = threadEl?.getBoundingClientRect();
          const rightRect = rightEl?.getBoundingClientRect();
          const mainRect = mainCol?.getBoundingClientRect();
          const threadText = threadEl?.textContent || "";
          return {
            bothMounted: Boolean(threadEl && rightEl),
            threadWidth: threadRect ? Math.round(threadRect.width) : 0,
            rightWidth: rightRect ? Math.round(rightRect.width) : 0,
            mainWidth: mainRect ? Math.round(mainRect.width) : 0,
            noOverlap: Boolean(
              mainRect && threadRect && rightRect &&
              mainRect.right <= threadRect.left + 1 &&
              threadRect.right <= rightRect.left + 1
            ),
            hasBotAvatar: Boolean(threadEl?.querySelector('[data-bot-avatar-preset="compass"]')),
            hasRealBotName: threadText.includes("发布协同助手"),
            hasGenericAssistantFallback: /(?<![协同])助手/.test(threadText.replace(/发布协同助手/g, "")),
            inputPlaceholder: inputEl?.getAttribute("placeholder") ?? null,
            inputFullWidthRatio: inputInnerWidth > 0 && inputRect ? inputRect.width / inputInnerWidth : 0
          };
        });
        if (
          !layoutAudit34.bothMounted ||
          !layoutAudit34.noOverlap ||
          layoutAudit34.mainWidth < 420 ||
          !layoutAudit34.hasBotAvatar ||
          !layoutAudit34.hasRealBotName ||
          layoutAudit34.hasGenericAssistantFallback ||
          layoutAudit34.inputPlaceholder !== "回复此话题…" ||
          layoutAudit34.inputFullWidthRatio < 0.9
        ) {
          throw new Error(`34 话题抽屉并发共存与 IM 样式校验失败 (#330/#713): ${JSON.stringify(layoutAudit34)}`);
        }

        // 点击话题头部的任务胶囊 -> 右侧栏切换任务详情，且话题抽屉保持打开 (#330/#334)
        await page34.locator(`[data-testid="thread-ticket-pill-${tkt34.ticketId}"]`).click();
        await page34.locator('[data-testid="bot-ticket-detail-view"]').waitFor({ state: "visible", timeout: 8_000 });
        const detailText34 = (await page34.locator('[data-testid="bot-ticket-detail-view"]').textContent()) || "";
        const detailFontCodeCount34 = await page34.locator('[data-testid="bot-ticket-detail-view"] .font-code').count();
        if (detailFontCodeCount34 > 0 || /chat:|routine:|humanStop/.test(detailText34)) {
          throw new Error(`34 任务详情仍暴露内部引擎字段或等宽话题键 (#334): ${detailText34}`);
        }
        if ((await threadPanel.count()) === 0) {
          throw new Error("34 点击 thread-ticket-pill 后话题抽屉被意外关闭 (#330)");
        }
        const coexistScreenshot = await snap(page34, "34a-thread-and-right-panel-coexist.png");

        // 3) #329 校验：主对话输入栏未锁定；在话题内回复直接触发 Worker（replyToMessageId）且不生成新工单，同时主对话发简短直答分流互不干扰
        if (!(await page34.locator('[data-testid="composer-input"]').isEnabled())) {
          throw new Error("34 话题抽屉打开时主对话输入栏被意外锁定 (#329)");
        }
        const ticketCountBeforeReply = (
          await rpcCloud34("bot.ticket.list", { sessionId: grp34.id }, "34-tkt-count-before")
        ).length;

        const threadInput = page34.locator('[data-testid="im-thread-reply-input"]');
        await threadInput.fill("同意继续，重点检查华东节点 nginx 阈值");
        await page34.locator('[data-testid="im-thread-reply-send-btn"]').click();

        await page34.waitForFunction(
          () => {
            const replies = document.querySelector('[data-testid="im-thread-replies"]');
            const txt = replies?.textContent || "";
            return txt.includes("同意继续，重点检查华东节点") && txt.includes("已采纳话题跟进");
          },
          undefined,
          { timeout: 20_000 }
        );
        const ticketCountAfterThreadReply = (
          await rpcCloud34("bot.ticket.list", { sessionId: grp34.id }, "34-tkt-count-after")
        ).length;
        if (ticketCountAfterThreadReply !== ticketCountBeforeReply) {
          throw new Error(
            `34 话题内回复直达原 Worker 不得新增工单 (#329): before=${ticketCountBeforeReply}, after=${ticketCountAfterThreadReply}`
          );
        }

        // 在主对话区并发发送无关直答问题，与话题流分流而不混入话题抽屉
        const threadRepliesBeforeMain = await page34.locator('[data-testid="im-thread-replies"] > div').count();
        await sendPrompt(page34, "@发布协同助手 你好，主群直接核对一下服务端口");
        await page34.waitForFunction(
          () =>
            Array.from(document.querySelectorAll('[data-message-role="assistant"]')).some((el) =>
              (el.textContent || "").includes("你好，主群直接核对一下服务端口") ||
              (el.textContent || "").includes("收到：")
            ),
          undefined,
          { timeout: 15_000 }
        );
        const threadRepliesAfterMain = await page34.locator('[data-testid="im-thread-replies"] > div').count();
        if (threadRepliesAfterMain !== threadRepliesBeforeMain) {
          throw new Error("34 主对话非话题消息不应混入当前打开的话题回复流 (#329)");
        }
        const threadRoutedScreenshot = await snap(page34, "34b-thread-reply-routed.png");

        const telemetry34 = await collectDomTelemetry(page34);
        if (
          telemetry34.horizontalOverflowPx > 0 ||
          telemetry34.unlabeledVisibleButtonsCount > 0 ||
          !telemetry34.composerVisible ||
          !telemetry34.composerUnobstructed
        ) {
          throw new Error(`34 页面遥测异常: ${JSON.stringify(telemetry34)}`);
        }

        return {
          coexistScreenshot,
          threadRoutedScreenshot,
          telemetry: telemetry34,
          botId: coopBot.id,
          groupSessionId: grp34.id
        };
      } finally {
        if (webCtx34) await webCtx34.close().catch(() => {});
        if (cloudSettingsPatched34 && origCloudSettings34?.activeModelId !== undefined) {
          await rpcCloud34(
            "settings.update",
            { activeModelId: origCloudSettings34.activeModelId },
            "34-restore-cloud-mock"
          ).catch(() => {});
        }
        for (const sId of createdSessionIds34) {
          await rpcCloud34("session.delete", { sessionId: sId }, "34-clean-sess").catch(() => {});
        }
        for (const bId of createdBotIds34) {
          await rpcCloud34("bot.delete", { botId: bId }, "34-clean-bot").catch(() => {});
        }
      }
    });

    // 35. Issue #351 / #352 / #353：IM 菜单收口导出/复制链接、群聊请出/退出二次确认、工作台单行淡过程与分步展开
}
