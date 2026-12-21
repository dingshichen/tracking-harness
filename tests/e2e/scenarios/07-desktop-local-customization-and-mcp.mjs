import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry, assertToastSafeArea } from "../helpers/dom-telemetry.mjs";
import { selectCustomOption, setWorkbenchTheme, closeAnyModal, sendPrompt } from "../helpers/workbench-ui.mjs";

/**
 * Desktop 本地直连供应商、预设、MCP Resources/Prompts、技能、外观、Memory 与 Artifact 导出（15 ~ 15h）。
 * @author ding.shichen
 */
export async function runDesktopLocalCustomizationAndMcpScenarios(ctx) {
  const { args, serverUrl, controlPlaneUrl, scenarios, snap, context, desktopPage, e2eAuth } = ctx;
    await runScenario(scenarios, "15-user-attachments-visible-and-send", async () => {
      const longDocName =
        "very-long-architecture-specification-document-v2-final-2026-audit.md";
      const assertUserAttachmentBubbles = async (phaseLabel) => {
        const result = await desktopPage.evaluate((expectedLongName) => {
          const rows = Array.from(document.querySelectorAll('[data-message-role="user"]'));
          return rows.map((row) => {
            const bubble = row.firstElementChild;
            const bubbleRect = bubble ? bubble.getBoundingClientRect() : null;
            const pCount = bubble ? bubble.querySelectorAll("p").length : -1;
            const textContent = Array.from(bubble?.querySelectorAll("p") ?? [])
              .map((p) => (p.textContent || "").trim())
              .join("\n");
            const pills = Array.from(
              row.querySelectorAll('[data-testid="user-message-attachments"] > [data-attachment-id]')
            ).map((pill) => {
              const pillRect = pill.getBoundingClientRect();
              const pillStyle = getComputedStyle(pill);
              const bubbleStyle = bubble ? getComputedStyle(bubble) : null;
              return {
                kind: pill.getAttribute("data-attachment-kind"),
                title: pill.getAttribute("title"),
                text: pill.querySelector("span.truncate")?.textContent?.trim() ?? "",
                fitsInBubble: Boolean(
                  bubbleRect &&
                    pillRect.width > 0 &&
                    pillRect.left >= bubbleRect.left - 0.5 &&
                    pillRect.right <= bubbleRect.right + 0.5
                ),
                distinctBgFromBubble: Boolean(
                  bubbleStyle && pillStyle.backgroundColor !== bubbleStyle.backgroundColor
                ),
                hasExpectedLongTitle: pill.getAttribute("title") === expectedLongName
              };
            });
            return { pCount, textContent, pills };
          });
        }, longDocName);

        if (result.length !== 3) {
          throw new Error(`${phaseLabel}: 期望 3 条用户消息气泡，实际=${result.length}: ${JSON.stringify(result)}`);
        }
        const [first, second, third] = result;
        if (
          first.pCount !== 0 ||
          first.pills.length !== 2 ||
          first.pills[0].title !== longDocName ||
          first.pills[1].title !== "ui-mockup-diagram.png" ||
          first.pills[1].kind !== "image" ||
          !first.pills.every((p) => p.fitsInBubble && p.distinctBgFromBubble)
        ) {
          throw new Error(`${phaseLabel}: 纯附件点击发送气泡校验失败: ${JSON.stringify(first)}`);
        }
        if (
          second.pCount !== 0 ||
          second.pills.length !== 1 ||
          second.pills[0].title !== "enter-only-check.txt" ||
          !second.pills[0].fitsInBubble ||
          !second.pills[0].distinctBgFromBubble
        ) {
          throw new Error(`${phaseLabel}: 纯附件 Enter 发送气泡校验失败: ${JSON.stringify(second)}`);
        }
        if (
          third.pCount === 0 ||
          !third.textContent.includes("Please review the attached flow diagram") ||
          third.pills.length !== 1 ||
          third.pills[0].title !== "annotated-flow.png" ||
          third.pills[0].kind !== "image" ||
          !third.pills[0].fitsInBubble ||
          !third.pills[0].distinctBgFromBubble
        ) {
          throw new Error(`${phaseLabel}: 文本+附件气泡校验失败: ${JSON.stringify(third)}`);
        }
        return result;
      };

      try {
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        await desktopPage.waitForTimeout(200);
        const diffToggle = desktopPage.locator('button[title="打开/关闭 Diff 审查"]');
        if ((await diffToggle.getAttribute("aria-pressed")) === "true") {
          await diffToggle.click();
        }
        const beforeNewRows = await desktopPage
          .locator('aside[aria-label="左侧导航栏"] [data-session-id]')
          .count();
        await desktopPage
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true })
          .click();
        await desktopPage.waitForFunction(
          (expected) =>
            document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === expected &&
            document.querySelectorAll('[data-message-role="user"]').length === 0,
          beforeNewRows,
          { timeout: 10_000 }
        );
        await desktopPage.waitForTimeout(150);

        const fileInput = desktopPage.locator('input[aria-label="上传文件或图片"]');
        const attachBar = desktopPage.locator('[data-testid="composer-attachments-bar"]');
        const sendBtn = desktopPage.locator('button[aria-label="发送消息"]');
        const textarea = desktopPage.locator('[data-testid="composer-input"]');

        // 1) 上传文件与图片但不输入文字，校验 Send 按钮解锁并点击发送（发送后才创建会话 +1）
        await fileInput.setInputFiles([
          {
            name: longDocName,
            mimeType: "text/markdown",
            buffer: Buffer.from("# Architecture Spec\n\nDetails for attachment visibility.\n", "utf8")
          },
          {
            name: "ui-mockup-diagram.png",
            mimeType: "image/png",
            buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])
          }
        ]);
        await attachBar.getByText(longDocName, { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
        await attachBar.getByText("ui-mockup-diagram.png", { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
        if (((await textarea.getAttribute("data-raw-value")) ?? "") !== "" || (await sendBtn.isDisabled())) {
          throw new Error("仅挂载附件且输入框为空时发送消息按钮应可用");
        }
        await sendBtn.click();
        await desktopPage.waitForFunction(
          (expectedRows) =>
            document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === expectedRows &&
            document.querySelectorAll('[data-message-role="user"]').length === 1 &&
            document.querySelectorAll('[data-message-role="assistant"]').length === 1,
          beforeNewRows + 1,
          { timeout: 15_000 }
        );
        await desktopPage.locator('text=Deterministic Mock Agent').first().waitFor({ state: "visible", timeout: 10_000 });

        // 2) 再挂载单个文件且不输入文字，直接按 Enter 提交
        await fileInput.setInputFiles([
          {
            name: "enter-only-check.txt",
            mimeType: "text/plain",
            buffer: Buffer.from("Attachment submitted via Enter key", "utf8")
          }
        ]);
        await attachBar.getByText("enter-only-check.txt", { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
        await textarea.focus();
        await textarea.press("Enter");
        await desktopPage.waitForFunction(
          () =>
            document.querySelectorAll('[data-message-role="user"]').length === 2 &&
            document.querySelectorAll('[data-message-role="assistant"]').length === 2,
          undefined,
          { timeout: 15_000 }
        );

        // 3) 上传图片并附带正文发送
        await fileInput.setInputFiles([
          {
            name: "annotated-flow.png",
            mimeType: "image/png",
            buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])
          }
        ]);
        await attachBar.getByText("annotated-flow.png", { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
        await textarea.fill("Please review the attached flow diagram");
        await sendBtn.click();
        await desktopPage.waitForFunction(
          () =>
            document.querySelectorAll('[data-message-role="user"]').length === 3 &&
            document.querySelectorAll('[data-message-role="assistant"]').length === 3,
          undefined,
          { timeout: 15_000 }
        );
        await desktopPage.waitForTimeout(300);

        const realtimeBubbles = await assertUserAttachmentBubbles("realtime");
        const lightTelemetry = await collectDomTelemetry(desktopPage);
        if (lightTelemetry.horizontalOverflowPx > 0 || lightTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`浅色 1440px 用户附件气泡遥测异常: ${JSON.stringify(lightTelemetry)}`);
        }
        const screenshot = await snap(desktopPage, "15a-user-attachments-light.png");

        // 4) 刷新页面触发历史事件回放，验证附件胶囊与空段落行为完全一致
        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await desktopPage.waitForFunction(
          () => document.querySelectorAll('[data-message-role="user"]').length === 3,
          undefined,
          { timeout: 15_000 }
        );
        await desktopPage.waitForTimeout(250);
        const replayBubbles = await assertUserAttachmentBubbles("replay");

        // 5) 切换深色主题 + 1024x768 紧凑视口验证对比度与防溢出
        await setWorkbenchTheme(desktopPage, "dark");
        await desktopPage.setViewportSize({ width: 1024, height: 768 });
        await desktopPage.waitForTimeout(250);
        const darkBubbles = await assertUserAttachmentBubbles("dark-1024");
        const darkCompactTelemetry = await collectDomTelemetry(desktopPage);
        if (
          !darkCompactTelemetry.darkTheme ||
          darkCompactTelemetry.horizontalOverflowPx > 0 ||
          darkCompactTelemetry.unlabeledVisibleButtonsCount > 0
        ) {
          throw new Error(`深色 1024px 用户附件气泡遥测异常: ${JSON.stringify(darkCompactTelemetry)}`);
        }
        const darkScreenshot = await snap(desktopPage, "15b-user-attachments-dark-1024.png");

        return {
          screenshot,
          darkScreenshot,
          telemetry: lightTelemetry,
          darkCompactTelemetry,
          realtimeBubbles,
          replayBubbles,
          darkBubbles
        };
      } finally {
        if (await setWorkbenchTheme(desktopPage, "light", { onlyIfVisible: true }).catch(() => false)) {
        }
        await desktopPage.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      }
    });

    // 15c. Desktop 本地自定义供应商直连校验（不经过中控）
    await runScenario(scenarios, "15c-desktop-local-custom-provider-direct", async () => {
      const httpMod = await import("node:http");
      const directHits = [];
      const directServer = httpMod.default.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          directHits.push({ method: req.method, url: req.url, headers: { ...req.headers } });
          if (req.method === "GET" && req.url?.includes("/models")) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ data: [{ id: "desktop-direct-e2e", owned_by: "local" }] }));
            return;
          }
          let isStream = false;
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            isStream = Boolean(parsed?.stream);
          } catch {
            isStream = false;
          }
          if (isStream) {
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.write(
              `data: ${JSON.stringify({
                id: "chatcmpl-desktop-direct",
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: "desktop-direct-e2e",
                choices: [
                  {
                    index: 0,
                    delta: { role: "assistant", content: "Direct response from local custom provider!" },
                    finish_reason: null
                  }
                ]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: "chatcmpl-desktop-direct",
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: "desktop-direct-e2e",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
              })}\n\n`
            );
            res.end("data: [DONE]\n\n");
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "chatcmpl-desktop-direct",
              object: "chat.completion",
              created: Math.floor(Date.now() / 1000),
              model: "desktop-direct-e2e",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "Direct response from local custom provider!" },
                  finish_reason: "stop"
                }
              ],
              usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 }
            })
          );
        });
      });
      await new Promise((resolve) => directServer.listen(0, "127.0.0.1", resolve));
      const directPort = directServer.address().port;
      const directBaseUrl = `http://127.0.0.1:${directPort}/v1`;

      const beforeLogsRes = await fetch(`${controlPlaneUrl}/api/admin/usage/logs?limit=100`, {
        headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
      });
      const beforeLogsCount = ((await beforeLogsRes.json()).items ?? []).length;

      try {
        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
          await desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 5_000 });
        }
        await desktopPage.locator('button[title="设置"]').click();
        const dialog = desktopPage.locator('div[role="dialog"][aria-label="设置"]');
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByTestId("settings-nav-providers").click();
        await dialog.locator('[data-testid="local-custom-providers-section"]').waitFor({ state: "visible", timeout: 5_000 });

        await dialog.locator('button:has-text("添加自定义供应商")').click();
        await selectCustomOption(
          desktopPage,
          dialog.locator('[data-select-trigger="true"][aria-label="自定义供应商协议类型"]'),
          "openai"
        );
        await dialog.locator('input[aria-label="自定义供应商名称"]').fill("Local Direct Stub");
        await dialog.locator('input[aria-label="自定义供应商 Base URL"]').fill(directBaseUrl);
        await dialog.locator('input[aria-label="自定义供应商 API Key"]').fill("sk-desktop-direct-123");
        await dialog.locator('button:has-text("保存并获取模型")').click();

        const localProvCard = dialog.locator('[data-testid^="local-provider-"]', { hasText: "Local Direct Stub" }).first();
        await localProvCard.waitFor({ state: "visible", timeout: 8_000 });
        if ((await localProvCard.locator('input[placeholder*="手动输入模型 ID"]').count()) > 0) {
          throw new Error("15c 供应商卡片内不得常驻手动输入模型表单 (#416)");
        }
        const directChip = localProvCard.locator('[data-testid^="discovered-model-chip-"][data-testid$="-desktop-direct-e2e"]').first();
        await directChip.waitFor({ state: "visible", timeout: 10_000 });
        await directChip.click();
        const modelCheckbox = localProvCard.locator('input[aria-label="启用自定义模型 desktop-direct-e2e"]');
        await modelCheckbox.waitFor({ state: "visible", timeout: 10_000 });
        if (!(await modelCheckbox.isChecked())) {
          await modelCheckbox.click();
        }
        const useBtn = localProvCard.getByRole("button", { name: "使用", exact: true });
        await useBtn.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
        if (await useBtn.isVisible().catch(() => false)) {
          await useBtn.click();
        }
        await localProvCard.locator('text=使用中').waitFor({ state: "visible", timeout: 5_000 });

        // 2) 配置仅引用环境变量 apiKeyEnv 的本地自定义供应商（不落盘明文密钥）
        await dialog.locator('button:has-text("添加自定义供应商")').click();
        await selectCustomOption(
          desktopPage,
          dialog.locator('[data-select-trigger="true"][aria-label="自定义供应商协议类型"]'),
          "openai"
        );
        await dialog.locator('input[aria-label="自定义供应商名称"]').fill("Local Env Stub");
        await dialog.locator('input[aria-label="自定义供应商 Base URL"]').fill(directBaseUrl);
        await dialog.getByRole("radio", { name: /环境变量/ }).click();
        await dialog.locator('input[aria-label="自定义供应商环境变量名"]').fill("TH_E2E_LOCAL_API_KEY");
        await dialog.locator('button:has-text("保存并获取模型")').click();

        const envProvCard = dialog.locator('[data-testid^="local-provider-"]', { hasText: "Local Env Stub" }).first();
        await envProvCard.waitFor({ state: "visible", timeout: 8_000 });
        await envProvCard.getByText("env:TH_E2E_LOCAL_API_KEY", { exact: true }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        const envChip = envProvCard.locator('[data-testid^="discovered-model-chip-"][data-testid$="-desktop-direct-e2e"]').first();
        await envChip.waitFor({ state: "visible", timeout: 10_000 });
        await envChip.click();
        const envModelCheckbox = envProvCard.locator('input[aria-label="启用自定义模型 desktop-direct-e2e"]');
        await envModelCheckbox.waitFor({ state: "visible", timeout: 10_000 });
        if (!(await envModelCheckbox.isChecked())) {
          await envModelCheckbox.click();
        }
        const envUseBtn = envProvCard.getByRole("button", { name: "使用", exact: true });
        await envUseBtn.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
        if (await envUseBtn.isVisible().catch(() => false)) {
          await envUseBtn.click();
        }
        await envProvCard.locator('text=使用中').waitFor({ state: "visible", timeout: 5_000 });

        // 验证本地持久化 settings 中不包含环境变量密钥明文
        const settingsCheckRes = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: "check-env-prov-104", method: "settings.get", params: {} })
        });
        const settingsCheckJson = await settingsCheckRes.json();
        const envProviderPersisted = (settingsCheckJson?.result?.providers ?? []).find(
          (p) => p.name === "Local Env Stub"
        );
        if (!envProviderPersisted || envProviderPersisted.apiKey || envProviderPersisted.apiKeyEnv !== "TH_E2E_LOCAL_API_KEY") {
          throw new Error(`apiKeyEnv 供应商持久化校验失败: ${JSON.stringify(envProviderPersisted)}`);
        }
        if (JSON.stringify(envProviderPersisted).includes("sk-e2e-local-env-104")) {
          throw new Error("apiKeyEnv 供应商配置中意外包含明文环境变量值");
        }

        // 验证带 env:* 徽章时操作栏稳定保持右上角对齐，不整体挤落至第二行左侧
        const localHeaderBox = await localProvCard.locator('[data-testid="provider-card-header"]').boundingBox();
        const localActionsBox = await localProvCard.locator('[data-testid="provider-card-actions"]').boundingBox();
        const envHeaderBox = await envProvCard.locator('[data-testid="provider-card-header"]').boundingBox();
        const envActionsBox = await envProvCard.locator('[data-testid="provider-card-actions"]').boundingBox();
        if (!localHeaderBox || !localActionsBox || !envHeaderBox || !envActionsBox) {
          throw new Error("无法获取本地供应商卡片头部或操作栏边界框");
        }
        if (Math.abs(envActionsBox.y - envHeaderBox.y) > 10) {
          throw new Error(`Local Env Stub 操作栏未锚定头部首行右上角: headerY=${envHeaderBox.y}, actionsY=${envActionsBox.y}`);
        }
        if (
          Math.abs(
            envActionsBox.x + envActionsBox.width - (localActionsBox.x + localActionsBox.width)
          ) > 6
        ) {
          throw new Error(
            `Local Env Stub 操作栏右边缘未与 Local Direct Stub 对齐: envRight=${envActionsBox.x + envActionsBox.width}, localRight=${localActionsBox.x + localActionsBox.width}`
          );
        }

        const screenshot = await snap(desktopPage, "15c-desktop-local-custom-provider.png");

        // 1024px 紧凑视口下也应无水平溢出且操作栏仍保持右侧锚定
        await desktopPage.setViewportSize({ width: 1024, height: 768 });
        await desktopPage.waitForTimeout(120);
        const compactTelemetry15c = await collectDomTelemetry(desktopPage);
        if (compactTelemetry15c.horizontalOverflowPx > 0) {
          throw new Error(`15c 1024px 紧凑视口下本地供应商弹窗存在水平溢出: ${JSON.stringify(compactTelemetry15c)}`);
        }
        const envCompactHeaderBox = await envProvCard.locator('[data-testid="provider-card-header"]').boundingBox();
        const envCompactActionsBox = await envProvCard.locator('[data-testid="provider-card-actions"]').boundingBox();
        if (
          !envCompactHeaderBox ||
          !envCompactActionsBox ||
          Math.abs(envCompactActionsBox.y - envCompactHeaderBox.y) > 10
        ) {
          throw new Error("1024px 紧凑视口下 Local Env Stub 操作栏未保持右上角首行对齐");
        }
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        await desktopPage.waitForTimeout(120);

        await closeAnyModal(desktopPage);
        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          const expandBtn = desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true });
          if (await expandBtn.isVisible().catch(() => false)) {
            await expandBtn.click();
            await desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 5_000 });
          }
        }

        // 点击 New 进入空草稿态并发送消息，验证请求经 apiKeyEnv 直接命中本地直连上游而非中控网关
        const beforeCount15c = await desktopPage
          .locator('aside[aria-label="左侧导航栏"] [data-session-id]')
          .count();
        await desktopPage.locator('aside[aria-label="左侧导航栏"]').getByRole("button", { name: "新建对话", exact: true }).click();
        await desktopPage.waitForFunction(
          (expected) =>
            document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === expected &&
            document.querySelectorAll('[data-message-role="user"]').length === 0,
          beforeCount15c,
          { timeout: 10_000 }
        );
        await sendPrompt(desktopPage, "Verify desktop env local custom provider");
        await desktopPage.locator('text=Direct response from local custom provider!').waitFor({ state: "visible", timeout: 15_000 });
        await desktopPage.waitForFunction(
          (expected) =>
            document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === expected,
          beforeCount15c + 1,
          { timeout: 10_000 }
        );

        const afterLogsRes = await fetch(`${controlPlaneUrl}/api/admin/usage/logs?limit=100`, {
          headers: { Authorization: `Bearer ${e2eAuth.accessToken}` }
        });
        const afterLogsCount = ((await afterLogsRes.json()).items ?? []).length;

        const chatHits = directHits.filter((h) => h.url?.includes("/chat/completions"));
        const envChatHit = chatHits.find((h) => h.headers.authorization === "Bearer sk-e2e-local-env-104");
        if (!envChatHit) {
          throw new Error(`本地 apiKeyEnv 直连供应商未收到携带环境变量密钥的对话请求: ${JSON.stringify(directHits)}`);
        }
        if (envChatHit.headers["x-harness-session-id"]) {
          throw new Error(`本地直连请求头异常: ${JSON.stringify(envChatHit.headers)}`);
        }
        if (afterLogsCount !== beforeLogsCount) {
          throw new Error(`Desktop 本地自定义模型不应经过中控，但中控新增了 ${afterLogsCount - beforeLogsCount} 条 usage 日志`);
        }

        const telemetry = await collectDomTelemetry(desktopPage);
        return { screenshot, telemetry, directHitsCount: directHits.length };
      } finally {
        await desktopPage.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click().catch(() => {});
        }
        await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "cleanup-local-prov",
            method: "settings.update",
            params: { providers: [], models: [], activeModelId: "" }
          })
        }).catch(() => {});
        await new Promise((resolve) => directServer.close(() => resolve()));
      }
    });

    // 15d. 右侧栏 Environment Presets 命名保存、持久化回显、一键应用与删除闭环（Issue #70）
    await runScenario(scenarios, "15d-right-inspector-environment-presets", async () => {
      const rpcCallServer = async (id, method, params) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        return res.json();
      };
      const seededMcp = [
        {
          id: "preset-e2e-docs",
          name: "Preset Docs",
          description: "E2E Preset Connector",
          transport: "stdio",
          command: "npx",
          args: [],
          enabled: true
        }
      ];

      try {
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        await rpcCallServer("seed-mcp-70", "settings.update", { mcpServers: seededMcp });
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
        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        await desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 10_000 });
        if (await setWorkbenchTheme(desktopPage, "light", { onlyIfVisible: true }).catch(() => false)) {
          await desktopPage.waitForTimeout(150);
        }

        const expandRight = desktopPage.getByRole("button", { name: "展开右侧检查器", exact: true });
        if (await expandRight.isVisible().catch(() => false)) {
          await expandRight.click();
        }
        const rightSidebar = desktopPage.locator('aside[aria-label="右侧检查器"]');
        await rightSidebar.waitFor({ state: "visible", timeout: 8_000 });

        // 1) 点击 Save 弹出可编辑命名框，Esc 取消不落库
        await rightSidebar.getByRole("button", { name: "保存", exact: true }).click();
        const presetInput = rightSidebar.locator('input[aria-label="预设名称"]');
        await presetInput.waitFor({ state: "visible", timeout: 5_000 });
        const prefilledName = await presetInput.inputValue();
        if (!prefilledName.trim()) {
          throw new Error("Save 预设名称框未默认回填工作区目录名");
        }
        await presetInput.press("Escape");
        if ((await presetInput.count()) !== 0) {
          throw new Error("按 Esc 后预设命名输入框未关闭");
        }

        // 2) 保存第一个预设 "Frontend Review" (auto + Preset Docs enabled)
        await rightSidebar.getByRole("button", { name: "保存", exact: true }).click();
        await presetInput.fill("Frontend Review");
        await presetInput.press("Enter");

        const presetsList = rightSidebar.locator('[data-testid="environment-presets-list"]');
        await presetsList.waitFor({ state: "visible", timeout: 8_000 });
        const applyFrontendBtn = presetsList.getByRole("button", { name: "应用预设 Frontend Review", exact: true });
        await applyFrontendBtn.waitFor({ state: "visible", timeout: 5_000 });

        // 3) 切换权限模式为 plan 并关闭 Preset Docs，再保存第二个预设 "Strict Audit"
        const permSelect = desktopPage.locator('[data-select-trigger="true"][aria-label="执行权限模式"]');
        await selectCustomOption(desktopPage, permSelect, "plan");
        const mcpToggle = rightSidebar.getByTestId("inspector-mcp-toggle");
        if ((await mcpToggle.getAttribute("aria-expanded")) !== "true") {
          await mcpToggle.click();
        }
        await rightSidebar.getByRole("button", { name: "切换连接器 Preset Docs", exact: true }).click();
        await rightSidebar.getByText("关闭", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });

        await rightSidebar.getByRole("button", { name: "保存", exact: true }).click();
        await rightSidebar.locator('input[aria-label="预设名称"]').fill("Strict Audit");
        await rightSidebar.getByRole("button", { name: "确认保存预设", exact: true }).click();
        const applyStrictBtn = presetsList.getByRole("button", { name: "应用预设 Strict Audit", exact: true });
        await applyStrictBtn.waitFor({ state: "visible", timeout: 5_000 });

        // 4) 页面刷新校验 preset.list 持久化回显
        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await desktopPage.waitForFunction(
          () => {
            const ctxReady = document
              .querySelector('[data-testid="context-ring-gauge"]')
              ?.getAttribute("aria-label")
              ?.startsWith("上下文：");
            const sel = document.querySelector('[data-select-trigger="true"][aria-label="执行权限模式"]');
            return Boolean(ctxReady && sel && sel.getAttribute("data-value") === "plan");
          },
          undefined,
          { timeout: 15_000 }
        );
        await rightSidebar.waitFor({ state: "visible", timeout: 10_000 });
        if ((await mcpToggle.getAttribute("aria-expanded")) !== "true") {
          await mcpToggle.click();
        }
        await applyFrontendBtn.waitFor({ state: "visible", timeout: 8_000 });
        await applyStrictBtn.waitFor({ state: "visible", timeout: 8_000 });

        // 5) 点击应用 "Frontend Review"，校验恢复 permissionMode=auto 与 Preset Docs=Active
        await applyFrontendBtn.click();
        await desktopPage.waitForFunction(
          () => {
            const sel = document.querySelector('[data-select-trigger="true"][aria-label="执行权限模式"]');
            return sel && sel.getAttribute("data-value") === "auto";
          },
          undefined,
          { timeout: 8_000 }
        );
        await rightSidebar.locator('button[aria-label="切换连接器 Preset Docs"]').getByText("已启用").waitFor({
          state: "visible",
          timeout: 8_000
        });

        const lightToastCheck = await assertToastSafeArea(desktopPage, "15d-env-presets-light");
        const lightTelemetry = await collectDomTelemetry(desktopPage);
        if (lightTelemetry.horizontalOverflowPx > 0 || lightTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`浅色 Environment Presets 遥测异常: ${JSON.stringify(lightTelemetry)}`);
        }
        const screenshot = await snap(desktopPage, "15d-env-presets-light.png");

        // 6) 验证重命名预设与覆盖更新预设，以及从新建会话入口直接选用预设 (#104)
        await presetsList.getByRole("button", { name: "重命名预设 Frontend Review", exact: true }).click();
        const renamePresetInput = presetsList.locator('input[aria-label="重命名预设输入框"]');
        await renamePresetInput.waitFor({ state: "visible", timeout: 5_000 });
        await renamePresetInput.fill("Frontend Renamed");
        await renamePresetInput.press("Enter");
        const applyRenamedBtn = presetsList.getByRole("button", { name: "应用预设 Frontend Renamed", exact: true });
        await applyRenamedBtn.waitFor({ state: "visible", timeout: 5_000 });

        await selectCustomOption(desktopPage, permSelect, "plan");
        await presetsList.getByRole("button", { name: "更新预设 Frontend Renamed", exact: true }).click();
        await desktopPage.waitForTimeout(200);
        await selectCustomOption(desktopPage, permSelect, "auto");
        await applyRenamedBtn.click();
        await desktopPage.waitForFunction(
          () => {
            const sel = document.querySelector('[data-select-trigger="true"][aria-label="执行权限模式"]');
            return sel && sel.getAttribute("data-value") === "plan";
          },
          undefined,
          { timeout: 8_000 }
        );

        const leftSidebar15d = desktopPage.locator('aside[aria-label="左侧导航栏"]');
        const beforeSessionCount15d = await leftSidebar15d.locator("[data-session-id]").count();
        await leftSidebar15d.getByRole("button", { name: "从环境预设新建对话", exact: true }).click();
        const newPresetMenu = desktopPage.getByRole("menu", { name: "新建对话预设列表" });
        await newPresetMenu.waitFor({ state: "visible", timeout: 5_000 });
        await newPresetMenu.getByRole("menuitem", { name: "使用预设 Frontend Renamed 新建对话", exact: true }).click();
        await desktopPage.waitForFunction(
          (expected) => {
            const count = document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length;
            const sel = document.querySelector('[data-select-trigger="true"][aria-label="执行权限模式"]');
            return count === expected && sel && sel.getAttribute("data-value") === "plan";
          },
          beforeSessionCount15d,
          { timeout: 10_000 }
        );

        // 7) 切换深色主题检查视觉材质与防溢出
        await setWorkbenchTheme(desktopPage, "dark");
        await desktopPage.waitForTimeout(200);
        if (!(await desktopPage.getByTestId("workbench-toast").isVisible().catch(() => false))) {
          await applyRenamedBtn.click();
        }
        const darkToastCheck = await assertToastSafeArea(desktopPage, "15e-env-presets-dark");
        const darkTelemetry = await collectDomTelemetry(desktopPage);
        if (!darkTelemetry.darkTheme || darkTelemetry.horizontalOverflowPx > 0 || darkTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`深色 Environment Presets 遥测异常: ${JSON.stringify(darkTelemetry)}`);
        }
        const darkScreenshot = await snap(desktopPage, "15e-env-presets-dark.png");

        // 8) 删除两个预设并刷新确认已彻底删除
        await presetsList.getByRole("button", { name: "删除预设 Strict Audit", exact: true }).click();
        await applyStrictBtn.waitFor({ state: "hidden", timeout: 8_000 });
        await presetsList.getByRole("button", { name: "删除预设 Frontend Renamed", exact: true }).click();
        await presetsList.waitFor({ state: "hidden", timeout: 8_000 });

        await desktopPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await rightSidebar.waitFor({ state: "visible", timeout: 10_000 });
        if ((await presetsList.count()) !== 0) {
          throw new Error("删除预设并刷新后 presets 列表仍存在残留条目");
        }

        return { screenshot, darkScreenshot, telemetry: lightTelemetry, darkTelemetry, lightToastCheck, darkToastCheck };
      } finally {
        if (await setWorkbenchTheme(desktopPage, "light", { onlyIfVisible: true }).catch(() => false)) {
        }
        const presetListRes = await rpcCallServer("cleanup-preset-list", "preset.list", {}).catch(() => null);
        if (Array.isArray(presetListRes?.result)) {
          for (const p of presetListRes.result) {
            await rpcCallServer(`cleanup-preset-${p.id}`, "preset.delete", { id: p.id }).catch(() => {});
          }
        }
        await rpcCallServer("cleanup-mcp-70", "settings.update", { mcpServers: [] }).catch(() => {});
      }
    });

    // 15d2. #183 本地端 MCP Resources 与 Prompts 发现、设置/检查器展示、Prompt 一键应用及 Agent 资源读取闭环（迁移至 Local Daemon #375）
    await runScenario(scenarios, "03b4-mcp-resources-prompts", async () => {
      const rpcRich = async (method, params, id) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        const json = await res.json();
        return json.result;
      };

      const existingSessionsBefore = (await rpcRich("session.list", {}, "183-before-sessions").catch(() => [])) || [];
      const existingIds = new Set(existingSessionsBefore.map((s) => s.id));
      let richStubServer = null;
      const readUris = [];

      try {
        richStubServer = http.createServer((req, res) => {
          if (req.method === "GET") {
            res.writeHead(405, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "GET disabled" }, id: null }));
            return;
          }
          const chunks = [];
          req.on("data", (c) => chunks.push(c));
          req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const msg = raw ? JSON.parse(raw) : {};
            if (msg.method === "notifications/initialized" || msg.id === undefined) {
              res.writeHead(202);
              res.end();
              return;
            }
            if (msg.method === "initialize") {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    protocolVersion: "2024-11-05",
                    capabilities: { tools: {}, resources: {}, prompts: {} },
                    serverInfo: { name: "e2e-rich-mcp-stub", version: "1.0.0" }
                  }
                })
              );
              return;
            }
            if (msg.method === "tools/list") {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    tools: [
                      {
                        name: "rich_ping",
                        description: "E2E rich MCP ping tool",
                        inputSchema: { type: "object", properties: {} }
                      }
                    ]
                  }
                })
              );
              return;
            }
            if (msg.method === "tools/call") {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { content: [{ type: "text", text: "rich-pong" }] }
                })
              );
              return;
            }
            if (msg.method === "resources/list") {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    resources: [
                      {
                        uri: "docs://release-notes",
                        name: "release-notes",
                        title: "发布说明",
                        description: "版本更新与关键变更记录",
                        mimeType: "text/markdown"
                      }
                    ]
                  }
                })
              );
              return;
            }
            if (msg.method === "resources/templates/list") {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    resourceTemplates: [
                      {
                        uriTemplate: "docs://guide/{slug}",
                        name: "guide-template",
                        title: "指南模板",
                        description: "按标识读取指南条目"
                      }
                    ]
                  }
                })
              );
              return;
            }
            if (msg.method === "resources/read") {
              const targetUri = String(msg.params?.uri || "");
              readUris.push(targetUri);
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    contents: [
                      {
                        uri: targetUri,
                        mimeType: "text/markdown",
                        text: `MCP-RESOURCE-E2E-183: 发布说明正文 (${targetUri})`
                      }
                    ]
                  }
                })
              );
              return;
            }
            if (msg.method === "prompts/list") {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    prompts: [
                      {
                        name: "summarize_release",
                        title: "总结发布说明",
                        description: "提取本次版本核心亮点",
                        arguments: []
                      },
                      {
                        name: "review_module",
                        title: "模块审查",
                        description: "按模块生成检查清单",
                        arguments: [{ name: "module", description: "模块名称", required: true }]
                      }
                    ]
                  }
                })
              );
              return;
            }
            if (msg.method === "prompts/get") {
              const pName = String(msg.params?.name || "");
              const pArgs = msg.params?.arguments || {};
              const text =
                pName === "review_module"
                  ? `请审查模块「${pArgs.module || "core"}」的边界与测试用例。`
                  : "请概括 MCP Resources 与 Prompts 的核心更新。";
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    description: "E2E prompt",
                    messages: [{ role: "user", content: { type: "text", text } }]
                  }
                })
              );
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
          });
        });

        await new Promise((resolve) => richStubServer.listen(0, "127.0.0.1", () => resolve()));
        const richPort = richStubServer.address().port;

        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        await desktopPage.getByRole("button", { name: "新建对话" }).click();
        await desktopPage.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });

        // 1) 在设置中新增支持 Resources & Prompts 的连接器并测试连通性
        await desktopPage.locator('button[title="设置"]').click();
        const dialog = desktopPage.locator('div[role="dialog"][aria-label="设置"]');
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByTestId("settings-nav-mcp").click();
        const mcpSection = dialog.getByTestId("settings-mcp-section");
        await mcpSection.getByRole("button", { name: "添加连接器", exact: true }).click();
        await selectCustomOption(
          desktopPage,
          dialog.locator('[data-select-trigger="true"][aria-label="MCP 传输方式"]'),
          "streamable_http"
        );
        await dialog.locator('input[aria-label="MCP 连接器名称"]').fill("Stub Rich E2E");
        await dialog.locator('input[aria-label="MCP 服务器 URL"]').fill(`http://127.0.0.1:${richPort}/mcp`);
        await dialog.locator('[data-testid="mcp-test-connection-btn"]').click();
        const testResBox = dialog.locator('[data-testid="mcp-test-result"]');
        await testResBox.waitFor({ state: "visible", timeout: 10_000 });
        const testResText = (await testResBox.textContent()) || "";
        if (!testResText.includes("1 个工具") || !testResText.includes("2 个资源") || !testResText.includes("2 个提示词")) {
          throw new Error(`#183 表单连通测试未完整展示 tools/resources/prompts 统计: ${testResText}`);
        }

        await dialog.getByRole("button", { name: "保存连接器", exact: true }).click();
        const richCard = dialog.locator('[data-testid="mcp-item-stub-rich-e2e"]');
        await richCard.waitFor({ state: "visible", timeout: 5_000 });

        // 2) 卡片快捷测试后自动展开展示 Resources & Prompts 详情
        await dialog.locator('button[aria-label="测试连接器 Stub Rich E2E"]').click();
        const capPanel = richCard.locator('[data-testid="mcp-capabilities-stub-rich-e2e"]');
        await capPanel.waitFor({ state: "visible", timeout: 10_000 });
        const capText = (await capPanel.textContent()) || "";
        if (!capText.includes("发布说明") || !capText.includes("总结发布说明")) {
          throw new Error(`#183 连接器详情未展示发现的 Resource/Prompt: ${capText}`);
        }

        await richCard.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await desktopPage.waitForTimeout(150);
        const capTelemetry = await collectDomTelemetry(desktopPage);
        if (capTelemetry.unlabeledVisibleButtonsCount > 0 || capTelemetry.horizontalOverflowPx > 0) {
          throw new Error(`#183 设置 MCP Resources & Prompts 视图遥测异常: ${JSON.stringify(capTelemetry)}`);
        }
        const screenshot = await snap(desktopPage, "03b4-settings-mcp-resources-prompts.png");

        // 3) 一键应用无参 Prompt 到输入框并关闭弹窗
        await capPanel.getByTestId("mcp-prompt-fill-stub-rich-e2e-summarize_release").click();
        await dialog.waitFor({ state: "hidden", timeout: 5_000 });
        const composerInput = desktopPage.locator('[data-testid="composer-input"]');
        await desktopPage.waitForFunction(
          () => {
            const el = document.querySelector('[data-testid="composer-input"]');
            return Boolean((el?.getAttribute("data-raw-value") ?? "").includes("MCP Resources 与 Prompts"));
          },
          { timeout: 5_000 }
        );
        const filledPromptValue = (await composerInput.getAttribute("data-raw-value")) ?? "";

        // 4) 在右侧检查器中也能展开启用连接器查看 Resources & Prompts
        const expandRightBtn = desktopPage.getByRole("button", { name: "展开右侧检查器", exact: true });
        if (await expandRightBtn.isVisible().catch(() => false)) {
          await expandRightBtn.click();
        }
        const rightSidebar = desktopPage.locator('aside[aria-label="右侧检查器"]');
        const inspMcpToggle = rightSidebar.getByTestId("inspector-mcp-toggle");
        if ((await inspMcpToggle.getAttribute("aria-expanded")) !== "true") {
          await inspMcpToggle.click();
        }
        await rightSidebar.getByTestId("inspector-mcp-cap-toggle-stub-rich-e2e").click();
        const inspCapPanel = rightSidebar.getByTestId("inspector-mcp-capabilities-stub-rich-e2e");
        await inspCapPanel.waitFor({ state: "visible", timeout: 10_000 });
        await inspMcpToggle.click();

        // 5) 在会话中调用 MCP Resource 读取工具并在助手回复中使用资源正文
        await sendPrompt(desktopPage, '[call-tool:read_mcp_resource:{"uri":"docs://release-notes"}] 读取 MCP 资源内容并总结');
        await desktopPage.locator('text=MCP-RESOURCE-E2E-183').first().waitFor({ state: "visible", timeout: 20_000 });
        if (!readUris.includes("docs://release-notes")) {
          throw new Error(`#183 Agent 未实际调用 MCP resources/read: readUris=${JSON.stringify(readUris)}`);
        }

        const postTelemetry = await collectDomTelemetry(desktopPage);
        return {
          screenshot,
          filledPromptValue,
          readUris,
          telemetry: postTelemetry,
          modalTelemetry: capTelemetry
        };
      } finally {
        await closeAnyModal(desktopPage).catch(() => {});
        const inspMcpToggle = desktopPage.locator('aside[aria-label="右侧检查器"]').getByTestId("inspector-mcp-toggle");
        if ((await inspMcpToggle.getAttribute("aria-expanded").catch(() => null)) === "true") {
          await inspMcpToggle.click().catch(() => {});
        }
        if (richStubServer) {
          await new Promise((resolve) => richStubServer.close(() => resolve()));
        }
        await rpcRich("settings.update", { mcpServers: [] }, "183-cleanup-mcp").catch(() => {});
        const sessionsAfter = (await rpcRich("session.list", {}, "183-after-sessions").catch(() => [])) || [];
        for (const sess of sessionsAfter) {
          if (!existingIds.has(sess.id)) {
            await rpcRich("session.delete", { sessionId: sess.id }, `183-del-${sess.id}`).catch(() => {});
          }
        }
        const newChatBtn = desktopPage.locator('aside[aria-label="左侧导航栏"]').getByRole("button", { name: "新建对话", exact: true });
        if (await newChatBtn.isVisible().catch(() => false)) {
          await newChatBtn.click().catch(() => {});
        }
        const composerInput = desktopPage.locator('[data-testid="composer-input"]');
        if (await composerInput.isVisible().catch(() => false)) {
          await composerInput.fill("").catch(() => {});
        }
      }
    });

    await runScenario(scenarios, "15e-agents-skills-discovery", async () => {
      const rpcCall = async (method, params = {}) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: `15e-${method}`, method, params })
        });
        return res.json();
      };

      const envRes = await rpcCall("workspace.env");
      const activeRoot = envRes?.result?.activeRoot;
      if (!activeRoot) {
        throw new Error(`无法获取 workspace.env activeRoot: ${JSON.stringify(envRes)}`);
      }

      const agentsRoot = path.join(activeRoot, ".agents");
      const e2eSkillDir = path.join(agentsRoot, "skills", "e2e-agent-skill");
      await fs.promises.mkdir(e2eSkillDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(e2eSkillDir, "SKILL.md"),
        [
          "---",
          "name: e2e-agent-skill",
          "description: >-",
          "  Workspace .agents/skills discovery verification skill",
          "  for Issue 81 E2E coverage.",
          "---",
          "",
          "# E2E Agent Skill",
          "Verify .agents/skills discovery and Customize display."
        ].join("\n"),
        "utf8"
      );

      try {
        const skillsRes = await rpcCall("skills.list");
        const listed = skillsRes?.result ?? [];
        const target = listed.find((s) => s.id === "e2e-agent-skill");
        if (
          !target ||
          !String(target.description).includes("Workspace .agents/skills discovery verification skill")
        ) {
          throw new Error(`skills.list 未正确发现工作区 .agents/skills 技能: ${JSON.stringify(listed)}`);
        }
        const expectedCount = String(listed.length);

        await desktopPage.setViewportSize({ width: 1440, height: 900 });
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

        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
          await desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 5_000 });
        }
        await desktopPage.locator('aside[aria-label="左侧导航栏"] [data-session-id]').first().waitFor({
          state: "visible",
          timeout: 10_000
        });
        if (!(await desktopPage.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          await desktopPage.locator('button[title="展开右侧检查器"]').click();
          await desktopPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
        }

        const beforeCount15eSkills = await desktopPage
          .locator('aside[aria-label="左侧导航栏"] [data-session-id]')
          .count();
        const newBtn = desktopPage
          .locator('aside[aria-label="左侧导航栏"]')
          .getByRole("button", { name: "新建对话", exact: true });
        await newBtn.waitFor({ state: "visible", timeout: 5_000 });
        await newBtn.click();
        await desktopPage.waitForFunction(
          (expected) =>
            document.querySelectorAll('aside[aria-label="左侧导航栏"] [data-session-id]').length === expected &&
            document.querySelectorAll('[data-message-role="user"]').length === 0 &&
            Boolean(
              document
                .querySelector('[data-testid="context-ring-gauge"]')
                ?.getAttribute("aria-label")
                ?.startsWith("上下文：")
            ),
          beforeCount15eSkills,
          { timeout: 10_000 }
        );

        const inspector = desktopPage.locator('aside[aria-label="右侧检查器"]');
        const ctxToggle15e = inspector.locator('[data-testid="inspector-context-toggle"]');
        await ctxToggle15e.waitFor({ state: "visible", timeout: 5_000 });
        if ((await ctxToggle15e.getAttribute("aria-expanded")) !== "true") {
          await ctxToggle15e.click();
        }

        await desktopPage.waitForFunction(
          (exp) => {
            const buttons = Array.from(
              document.querySelectorAll('aside[aria-label="右侧检查器"] button')
            );
            const skillsBtn = buttons.find((b) =>
              Array.from(b.querySelectorAll("span")).some((s) => s.textContent?.trim() === "Skills")
            );
            if (!skillsBtn) return false;
            const badge = skillsBtn.querySelector(":scope > span:last-child");
            return badge?.textContent?.trim() === exp;
          },
          expectedCount,
          { timeout: 10_000 }
        );

        const inspectorSkillsBtn = inspector
          .locator("button")
          .filter({ has: desktopPage.locator('span:text-is("Skills")') })
          .first();
        const expanded = await inspectorSkillsBtn.getAttribute("aria-expanded");
        if (expanded !== "true") {
          await inspectorSkillsBtn.click();
        }
        await inspector.locator(':text("e2e-agent-skill")').first().waitFor({ state: "visible", timeout: 5_000 });

        await desktopPage.locator('aside[aria-label="左侧导航栏"] button:has-text("自定义")').first().click();
        const dialog = desktopPage
          .locator('[role="dialog"]')
          .filter({ hasText: `已发现 Skills（${expectedCount}）` })
          .first();
        await dialog.waitFor({ state: "visible", timeout: 8_000 });
        const dialogText = await dialog.innerText();
        if (!dialogText.includes("e2e-agent-skill") || !dialogText.includes("Issue 81 E2E coverage")) {
          throw new Error(`Customize 弹窗未显示 .agents/skills 技能详情: ${dialogText}`);
        }

        const screenshot = await snap(desktopPage, "15e-agents-skills-discovery.png");
        const closeBtn = dialog.locator('button[aria-label="关闭弹窗"], button:has-text("关闭")').first();
        if (await closeBtn.isVisible().catch(() => false)) {
          await closeBtn.click();
        } else {
          await desktopPage.keyboard.press("Escape");
        }
        await dialog.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {});

        const telemetry = await collectDomTelemetry(desktopPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15e-agents-skills-discovery 遥测异常: ${JSON.stringify(telemetry)}`);
        }
        return { screenshot, telemetry, discoveredCount: listed.length };
      } finally {
        await fs.promises.rm(agentsRoot, { recursive: true, force: true }).catch(() => {});
      }
    });

    // 15f. Desktop 外观与交互偏好（字号/主题三态/Ctrl+Enter/IME）、异步通知与防休眠闭环（Issue #97）
    await runScenario(scenarios, "15f-desktop-appearance-notifications-sleep", async () => {
      try {
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        await desktopPage.waitForTimeout(200);
        if (await setWorkbenchTheme(desktopPage, "light", { onlyIfVisible: true }).catch(() => false)) {
          await desktopPage.waitForTimeout(150);
        }

        // 先发起一轮普通对话，确保页面上存在助手正文字体节点用于字号实测
        await sendPrompt(desktopPage, "Verify typography scaling and ctrl-enter shortcut");
        await desktopPage.locator("text=Deterministic Mock Agent").first().waitFor({ state: "visible", timeout: 15_000 });

        const beforeFontPx = await desktopPage.evaluate(() => {
          const el = document.querySelector('[data-testid="editorial-prose-block"]');
          return el ? parseFloat(getComputedStyle(el).fontSize) : 0;
        });

        await desktopPage.locator('button[title="设置"]').click();
        const dialog = desktopPage.locator('div[role="dialog"][aria-label="设置"]');
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        const appearance = dialog.locator('[data-testid="settings-appearance-section"]');
        await appearance.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await appearance.waitFor({ state: "visible", timeout: 5_000 });

        // Desktop 端必须渲染防休眠开关
        await appearance.getByTestId("desktop-prevent-sleep-row").waitFor({ state: "visible", timeout: 5_000 });

        // 切换字号为 大 (16px)，发送键为 Ctrl+Enter，并校验主题随系统三态按钮
        await appearance.getByTestId("font-size-option-lg").click();
        await appearance.getByTestId("send-shortcut-option-ctrl_enter").click();
        await desktopPage.waitForTimeout(150);

        const afterFontPx = await desktopPage.evaluate(() => {
          const el = document.querySelector('[data-testid="editorial-prose-block"]');
          return {
            fontSize: el ? parseFloat(getComputedStyle(el).fontSize) : 0,
            cssScale: document.documentElement.style.getPropertyValue("--prose-font-scale")
          };
        });
        if (afterFontPx.cssScale !== "1" || !(afterFontPx.fontSize > beforeFontPx)) {
          throw new Error(`正文字号缩放未生效: before=${beforeFontPx}, after=${JSON.stringify(afterFontPx)}`);
        }

        const lightShot = await snap(desktopPage, "15f-desktop-appearance-light.png");

        // 切深色主题校验 Appearance 区域双主题对比度
        await appearance.getByTestId("theme-option-dark").click();
        await desktopPage.waitForTimeout(200);
        const darkShot = await snap(desktopPage, "15g-desktop-appearance-dark.png");
        await appearance.getByTestId("theme-option-light").click();
        await closeAnyModal(desktopPage);
        await dialog.waitFor({ state: "hidden", timeout: 3_000 });

        // 重载页面验证 fontSizePreset=lg 与 sendShortcut=ctrl_enter 持久化生效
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
        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        await desktopPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 10_000 });
        const sendBtnTitleAfterReload = (await desktopPage.getByRole("button", { name: "发送消息" }).getAttribute("title")) || "";
        const persistedScale = await desktopPage.evaluate(() => ({
          scale: document.documentElement.style.getPropertyValue("--prose-font-scale"),
          shortcut: document.querySelector('[data-testid="composer-input"]')?.getAttribute("data-send-shortcut")
        }));
        if (!sendBtnTitleAfterReload.includes("Ctrl+Enter") || persistedScale.scale !== "1" || persistedScale.shortcut !== "ctrl_enter") {
          throw new Error(`刷新后外观/快捷键偏好未持久化: ${JSON.stringify({ sendBtnTitleAfterReload, persistedScale })}`);
        }

        // 在 Ctrl+Enter 模式下：普通 Enter 换行不发送；IME 组合态回车不发送；Ctrl+Enter 正常发送
        const textarea = desktopPage.getByTestId("composer-input");
        const beforeMsgCount = await desktopPage.locator('[data-message-role="user"]').count();
        await textarea.click();
        await textarea.fill("Line one");
        await textarea.press("Enter");
        await desktopPage.waitForTimeout(250);
        const afterPlainEnterCount = await desktopPage.locator('[data-message-role="user"]').count();
        const valueAfterPlainEnter = (await textarea.getAttribute("data-raw-value")) ?? "";
        if (afterPlainEnterCount !== beforeMsgCount || !valueAfterPlainEnter.includes("Line one")) {
          throw new Error(`Ctrl+Enter 模式下普通 Enter 不应发送消息: ${JSON.stringify({ beforeMsgCount, afterPlainEnterCount, valueAfterPlainEnter })}`);
        }

        // 模拟中文 IME 组合态回车（isComposing / compositionstart），确保不误发
        await desktopPage.evaluate(() => {
          const el = document.querySelector('[data-testid="composer-input"]');
          if (!el) return;
          el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "zhongwen" }));
          el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
          el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中文" }));
        });
        await desktopPage.waitForTimeout(150);
        const afterImeCount = await desktopPage.locator('[data-message-role="user"]').count();
        if (afterImeCount !== beforeMsgCount) {
          throw new Error(`IME 组合态回车不应触发发送: before=${beforeMsgCount}, afterIme=${afterImeCount}`);
        }

        // 模拟窗口失焦并发送带 [clarify] 的消息，验证原生通知与防休眠激活/释放闭环
        await desktopPage.evaluate(() => {
          window.__desktopNotifications = [];
          window.__desktopPreventSleepCalls = [];
          Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
        });
        await textarea.fill("[clarify] Verify desktop notification and prevent-sleep lifecycle");
        await textarea.press("Control+Enter");

        await desktopPage.locator("text=Clarify task scope").waitFor({ state: "visible", timeout: 15_000 });
        await desktopPage.waitForFunction(
          () =>
            Array.isArray(window.__desktopNotifications) &&
            window.__desktopNotifications.some((n) => String(n?.title || "").includes("需要你补充信息")),
          undefined,
          { timeout: 10_000 }
        );

        // 选择澄清项并继续执行直至回合结束，验证任务完成后再次激活/释放防休眠与完成通知
        await desktopPage.locator('button[role="radio"]:has-text("Markdown Report")').click();
        await desktopPage.getByRole("button", { name: "继续", exact: true }).click();
        await desktopPage.locator("text=Clarify task scope").waitFor({ state: "hidden", timeout: 15_000 });
        await desktopPage
          .locator('[data-tool-name="request_clarification"][data-tool-status="awaiting-input"]')
          .waitFor({ state: "detached", timeout: 15_000 });
        await desktopPage.waitForFunction(
          () => {
            const bars = document.querySelectorAll('[data-testid="agent-activity-bar"]');
            const last = bars[bars.length - 1];
            return last?.getAttribute("data-activity-state") === "complete";
          },
          undefined,
          { timeout: 15_000 }
        );

        await desktopPage.waitForFunction(
          () => {
            const sleeps = window.__desktopPreventSleepCalls || [];
            const notifs = window.__desktopNotifications || [];
            const hadActivated = sleeps.some((c) => c && c.active === true);
            const lastSleep = sleeps[sleeps.length - 1];
            const hasCompleted = notifs.some((n) => String(n?.title || "").includes("任务已完成"));
            return hadActivated && Boolean(lastSleep && lastSleep.active === false) && hasCompleted;
          },
          undefined,
          { timeout: 10_000 }
        );

        const bridgeLogs = await desktopPage.evaluate(() => ({
          notifications: window.__desktopNotifications,
          preventSleepCalls: window.__desktopPreventSleepCalls
        }));

        const telemetry = await collectDomTelemetry(desktopPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15f 遥测异常: ${JSON.stringify(telemetry)}`);
        }

        return {
          screenshot: lightShot,
          darkScreenshot: darkShot,
          telemetry,
          beforeFontPx,
          afterFontPx,
          bridgeLogs
        };
      } finally {
        await desktopPage.evaluate(() => {
          try {
            delete document.hidden;
          } catch {}
          localStorage.removeItem("tracking-harness:ui-prefs");
        }).catch(() => {});
        await closeAnyModal(desktopPage).catch(() => {});
      }
    });

    // 15g. Skills 作用域/预览/启停 与 Memory 在线查看/编辑/开关全栈闭环（Issue #98）
    await runScenario(scenarios, "15g-customize-skills-memory", async () => {
      const rpcCall = async (method, params = {}) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: `15g-${method}`, method, params })
        });
        return res.json();
      };

      const envRes = await rpcCall("workspace.env");
      const activeRoot = envRes?.result?.activeRoot;
      if (!activeRoot) {
        throw new Error(`15g 无法获取 activeRoot: ${JSON.stringify(envRes)}`);
      }

      const skillRoot = path.join(activeRoot, ".agents");
      const skillDir = path.join(skillRoot, "skills", "e2e-toggle-skill");
      const displaySkillDir = path.join(skillRoot, "skills", "example-skill");
      const agentsMdPath = path.join(activeRoot, "AGENTS.md");
      const thDir = path.join(activeRoot, ".tracking-harness");
      const thMemoryPath = path.join(thDir, "MEMORY.md");
      const initialAgentsMd = "# E2E Project Agents\nBaseline instruction rule.\n";

      await fs.promises.mkdir(skillDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(skillDir, "SKILL.md"),
        [
          "---",
          "name: e2e-toggle-skill",
          "description: E2E scoped toggle & preview verification skill.",
          "---",
          "",
          "# E2E Toggle Skill",
          "Inspect SKILL.md preview and toggle state cleanly.",
          "",
          ...Array.from(
            { length: 12 },
            (_, idx) =>
              `- Verification guideline ${idx + 1}: ensure project-scoped skill toggling visibly updates context token allocation even under compact 0.1k formatting.`
          )
        ].join("\n"),
        "utf8"
      );
      await fs.promises.writeFile(agentsMdPath, initialAgentsMd, "utf8");
      await fs.promises.mkdir(thDir, { recursive: true });
      await fs.promises.writeFile(thMemoryPath, "# Workspace Memory\nShared context note.\n", "utf8");

      try {
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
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

        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        if (!(await desktopPage.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          await desktopPage.locator('button[title="展开右侧检查器"]').click();
        }

        const inspector = desktopPage.locator('aside[aria-label="右侧检查器"]');
        const ctxToggle = inspector.getByTestId("inspector-context-toggle");
        if ((await ctxToggle.getAttribute("aria-expanded")) !== "true") {
          await ctxToggle.click();
        }
        await inspector.locator('[data-context-row="skills"]').waitFor({ state: "visible", timeout: 10_000 });

        const parseRowTokens = async (rowKey) => {
          const text = await inspector.locator(`[data-context-row="${rowKey}"] span.font-code`).first().innerText();
          const trimmed = text.trim().toLowerCase();
          if (trimmed.endsWith("k")) return Math.round(parseFloat(trimmed) * 1000);
          return parseInt(trimmed, 10) || 0;
        };

        const beforeSkillsTok = await parseRowTokens("skills");
        const beforeMemTok = await parseRowTokens("memory_files");
        if (beforeSkillsTok <= 0 || beforeMemTok <= 0) {
          throw new Error(`15g 初始 Skills/Memory Token 异常: skills=${beforeSkillsTok}, mem=${beforeMemTok}`);
        }

        await desktopPage.locator('aside[aria-label="左侧导航栏"] button:has-text("自定义")').first().click();
        const dialog = desktopPage.locator('div[role="dialog"][aria-label="自定义指令、Skills 与记忆"]');
        await dialog.waitFor({ state: "visible", timeout: 8_000 });
        await dialog.getByText("项目级作用域", { exact: false }).first().waitFor({ state: "visible", timeout: 5_000 });

        // 1) 预览 SKILL.md 并切换 Skill 开关
        await dialog.getByRole("button", { name: "预览 e2e-toggle-skill 的 SKILL.md" }).click();
        const preview = dialog.getByTestId("skill-preview-e2e-toggle-skill");
        await preview.waitFor({ state: "visible", timeout: 5_000 });
        await preview.getByText("Inspect SKILL.md preview", { exact: false }).waitFor({
          state: "visible",
          timeout: 8_000
        });

        await dialog.getByRole("switch", { name: "停用 Skill e2e-toggle-skill" }).click();
        await dialog.getByRole("switch", { name: "启用 Skill e2e-toggle-skill" }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        await desktopPage.waitForFunction(
          (prevTok) => {
            const el = document.querySelector('[data-context-row="skills"] span.font-code');
            const val = el?.textContent?.trim() || "0";
            const num = val.endsWith("k") ? Math.round(parseFloat(val) * 1000) : parseInt(val, 10) || 0;
            return num < prevTok;
          },
          beforeSkillsTok,
          { timeout: 8_000 }
        );
        const afterDisableSkillTok = await parseRowTokens("skills");

        // 重新启用技能并打开 Memory 编辑器在线修改保存
        await dialog.getByRole("switch", { name: "启用 Skill e2e-toggle-skill" }).click();
        await dialog.getByRole("switch", { name: "停用 Skill e2e-toggle-skill" }).waitFor({
          state: "visible",
          timeout: 5_000
        });

        await dialog.getByRole("button", { name: "编辑 Project AGENTS.md" }).click();
        const memEditor = dialog.getByLabel("Project AGENTS.md 记忆编辑器");
        await memEditor.waitFor({ state: "visible", timeout: 5_000 });
        const expandedAgentsMd =
          "# E2E Project Agents\n" +
          "Verified strict static DDL, RBAC isolation, and zero secret exposure. ".repeat(8);
        await memEditor.fill(expandedAgentsMd);
        await dialog.getByRole("button", { name: "保存记忆" }).click();
        await dPage.getByTestId("workbench-toast").getByText("已保存记忆文件（/memories/AGENTS.md）。", { exact: true }).waitFor({
          state: "visible",
          timeout: 8_000
        });

        const diskContent = await fs.promises.readFile(agentsMdPath, "utf8");
        if (diskContent !== expandedAgentsMd) {
          throw new Error("15g 在线保存 AGENTS.md 后磁盘内容未更新");
        }

        await desktopPage.waitForFunction(
          (prevTok) => {
            const el = document.querySelector('[data-context-row="memory_files"] span.font-code');
            const val = el?.textContent?.trim() || "0";
            const num = val.endsWith("k") ? Math.round(parseFloat(val) * 1000) : parseInt(val, 10) || 0;
            return num > prevTok;
          },
          beforeMemTok,
          { timeout: 8_000 }
        );
        const afterEditMemTok = await parseRowTokens("memory_files");

        // 保持 Project Scope 与 SKILL.md 预览在视口内采集浅色 After 截图
        await dialog.getByTestId("skill-item-e2e-toggle-skill").scrollIntoViewIfNeeded();
        const modalLightTelemetry = await collectDomTelemetry(desktopPage);
        if (modalLightTelemetry.horizontalOverflowPx > 0 || modalLightTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15g 浅色 Customize 遥测异常: ${JSON.stringify(modalLightTelemetry)}`);
        }
        const screenshot = await snap(desktopPage, "15h-customize-skills-memory-light.png");

        // 切深色主题并打开 Memory Edit 展示编辑态与双主题对比度，同时校验 1024px 响应式无溢出
        await closeAnyModal(desktopPage);
        await setWorkbenchTheme(desktopPage, "dark");
        await desktopPage.locator('aside[aria-label="左侧导航栏"] button:has-text("自定义")').first().click();
        await dialog.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByRole("button", { name: "编辑 Project AGENTS.md" }).click();
        const darkMemEditor = dialog.getByLabel("Project AGENTS.md 记忆编辑器");
        await darkMemEditor.waitFor({ state: "visible", timeout: 5_000 });
        await dialog.getByTestId("memory-item-/memories/AGENTS.md").scrollIntoViewIfNeeded();
        const modalDarkTelemetry = await collectDomTelemetry(desktopPage);
        if (!modalDarkTelemetry.darkTheme || modalDarkTelemetry.horizontalOverflowPx > 0 || modalDarkTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15g 深色 Customize 遥测异常: ${JSON.stringify(modalDarkTelemetry)}`);
        }
        const darkScreenshot = await snap(desktopPage, "15i-customize-skills-memory-dark.png");

        // 在 1440x900 右侧栏展开状态下测试禁用 Project AGENTS.md 后 Token 即时下降
        await dialog.getByRole("switch", { name: "停用记忆文件 Project AGENTS.md" }).click();
        await desktopPage.waitForFunction(
          (prevTok) => {
            const el = document.querySelector('[data-context-row="memory_files"] span.font-code');
            const val = el?.textContent?.trim() || "0";
            const num = val.endsWith("k") ? Math.round(parseFloat(val) * 1000) : parseInt(val, 10) || 0;
            return num < prevTok;
          },
          afterEditMemTok,
          { timeout: 8_000 }
        );
        const afterDisableMemTok = await parseRowTokens("memory_files");

        // 随后校验 1024px 响应式弹窗无水平溢出与无未标注按钮，并恢复 1440x900
        await desktopPage.setViewportSize({ width: 1024, height: 768 });
        await desktopPage.waitForTimeout(150);
        const modalCompactTelemetry = await collectDomTelemetry(desktopPage);
        if (modalCompactTelemetry.horizontalOverflowPx > 0 || modalCompactTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15g 1024px Customize 遥测异常: ${JSON.stringify(modalCompactTelemetry)}`);
        }
        await desktopPage.setViewportSize({ width: 1440, height: 900 });

        // #181: 在界面内新建项目技能并编辑保存，验证列表与预览同步更新
        await dialog.getByRole("button", { name: "新建技能" }).click();
        await dialog.getByLabel("技能标识").fill("e2e-created-skill");
        await dialog
          .getByLabel("新建技能 SKILL.md 编辑器")
          .fill("---\nname: e2e-created-skill\ndescription: E2E Created Skill\n---\n\n# Created V1");
        await dialog.getByRole("button", { name: "创建技能" }).click();
        await dialog.getByTestId("skill-item-e2e-created-skill").waitFor({ state: "visible", timeout: 8_000 });
        await dialog.getByRole("button", { name: "编辑 e2e-created-skill 的 SKILL.md" }).click();
        const editBox181 = dialog.getByLabel("编辑 e2e-created-skill 的 SKILL.md 内容");
        await editBox181.waitFor({ state: "visible", timeout: 5_000 });
        await editBox181.fill("---\nname: e2e-created-skill\ndescription: E2E Edited Skill\n---\n\n# Edited V2 Content");
        await dialog.getByRole("button", { name: "保存技能" }).click();
        await dialog.getByTestId("skill-editor-e2e-created-skill").waitFor({ state: "hidden", timeout: 8_000 });
        await dialog.getByRole("button", { name: "预览 e2e-created-skill 的 SKILL.md" }).click();
        const preview181 = dialog.getByTestId("skill-preview-e2e-created-skill");
        await preview181.waitFor({ state: "visible", timeout: 5_000 });
        if (!(await preview181.innerText()).includes("# Edited V2 Content")) {
          throw new Error("15g #181 编辑后的 SKILL.md 正文未同步到预览面板");
        }
        await dialog.getByTestId("skill-item-e2e-created-skill").scrollIntoViewIfNeeded();
        const skillEditTelemetry = await collectDomTelemetry(desktopPage);
        if (skillEditTelemetry.horizontalOverflowPx > 0 || skillEditTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`15g #181 技能编辑遥测异常: ${JSON.stringify(skillEditTelemetry)}`);
        }
        const skillCreateEditShot = await snap(desktopPage, "15h3-customize-skill-create-edit.png");

        // 关闭弹窗并还原浅色后校验工作台主区与 Composer 无遮挡遥测
        await closeAnyModal(desktopPage);
        await dialog.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {});
        if (await setWorkbenchTheme(desktopPage, "light", { onlyIfVisible: true }).catch(() => false)) {
          await desktopPage.waitForTimeout(150);
        }

        // #182 验证：目录名 example-skill 与 frontmatter name: 示例技能 在 Customize 列表/详情与右侧检查器均显示「示例技能」，且按 id 启停
        await fs.promises.mkdir(displaySkillDir, { recursive: true });
        await fs.promises.writeFile(
          path.join(displaySkillDir, "SKILL.md"),
          [
            "---",
            "name: 示例技能",
            "description: 验证 frontmatter name 作为列表与检查器显示名。",
            "---",
            "",
            "# 示例技能",
            "Display name verification."
          ].join("\n"),
          "utf8"
        );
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
        if (!(await desktopPage.locator('aside[aria-label="左侧导航栏"]').isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
        }
        if (!(await desktopPage.locator('aside[aria-label="右侧检查器"]').isVisible().catch(() => false))) {
          await desktopPage.locator('button[title="展开右侧检查器"]').click();
        }
        const ctxToggleReloaded = inspector.getByTestId("inspector-context-toggle");
        if ((await ctxToggleReloaded.getAttribute("aria-expanded")) !== "true") {
          await ctxToggleReloaded.click();
        }
        const inspectorSkillsBtn = inspector.locator('button[aria-controls="context-assets-skills"]');
        if ((await inspectorSkillsBtn.getAttribute("aria-expanded")) !== "true") {
          await inspectorSkillsBtn.click();
        }
        const inspectorSkillsListText = await inspector.locator("#context-assets-skills").innerText();
        if (!inspectorSkillsListText.includes("示例技能")) {
          throw new Error(`#182 右侧检查器 Skills 清单未显示 frontmatter name: ${inspectorSkillsListText}`);
        }
        await desktopPage.locator('aside[aria-label="左侧导航栏"] button:has-text("自定义")').first().click();
        await dialog.waitFor({ state: "visible", timeout: 8_000 });
        const displaySkillCard = dialog.getByTestId("skill-item-example-skill");
        await displaySkillCard.waitFor({ state: "visible", timeout: 5_000 });
        if (!(await displaySkillCard.innerText()).includes("示例技能")) {
          throw new Error("#182 Customize 技能卡片未显示 frontmatter name");
        }
        await dialog.getByRole("button", { name: "预览 示例技能 的 SKILL.md" }).click();
        const displayPreview = dialog.getByTestId("skill-preview-example-skill");
        await displayPreview.waitFor({ state: "visible", timeout: 5_000 });
        if (!(await displayPreview.innerText()).includes("/skills/example-skill/SKILL.md")) {
          throw new Error("#182 技能详情路径未使用目录 id");
        }
        await displaySkillCard.scrollIntoViewIfNeeded();
        const displayNameShot = await snap(desktopPage, "15h2-skill-frontmatter-display-name.png");
        await dialog.getByRole("switch", { name: "停用 Skill 示例技能" }).click();
        await dialog.getByRole("switch", { name: "启用 Skill 示例技能" }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        await dialog.getByRole("switch", { name: "启用 Skill 示例技能" }).click();
        await dialog.getByRole("switch", { name: "停用 Skill 示例技能" }).waitFor({
          state: "visible",
          timeout: 5_000
        });
        await closeAnyModal(desktopPage);
        await dialog.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {});

        const telemetry = await collectDomTelemetry(desktopPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0 || !telemetry.composerUnobstructed) {
          throw new Error(`15g 收尾工作台遥测异常: ${JSON.stringify(telemetry)}`);
        }

        return {
          screenshot,
          darkScreenshot,
          skillCreateEditShot,
          displayNameShot,
          beforeSkillsTok,
          afterDisableSkillTok,
          beforeMemTok,
          afterEditMemTok,
          afterDisableMemTok,
          telemetry,
          modalLightTelemetry,
          modalDarkTelemetry,
          modalCompactTelemetry,
          skillEditTelemetry
        };
      } finally {
        await desktopPage.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        await closeAnyModal(desktopPage).catch(() => {});
        if (await setWorkbenchTheme(desktopPage, "light", { onlyIfVisible: true }).catch(() => false)) {
        }
        await rpcCall("settings.update", {
          disabledSkillIds: [],
          disabledMemoryPaths: []
        }).catch(() => {});
        await fs.promises.rm(skillRoot, { recursive: true, force: true }).catch(() => {});
        await fs.promises.rm(agentsMdPath, { force: true }).catch(() => {});
        await fs.promises.rm(thMemoryPath, { force: true }).catch(() => {});
      }
    });

    // 15h. Artifacts code 类型按语言导出扩展名与一键保存到工作区闭环（Issue #104）
    await runScenario(scenarios, "15h-artifact-code-export-and-save", async () => {
      const rpcCall = async (method, params = {}) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: `15h-${method}`, method, params })
        });
        return res.json();
      };
      const envRes = await rpcCall("workspace.env");
      const activeRoot = envRes?.result?.activeRoot;
      if (!activeRoot) {
        throw new Error(`15h 无法获取 activeRoot: ${JSON.stringify(envRes)}`);
      }
      const savedScriptPath = path.join(activeRoot, "Helper_Script.py");

      try {
        await desktopPage.setViewportSize({ width: 1440, height: 900 });
        await desktopPage.waitForTimeout(250);
        const leftSidebar15h = desktopPage.locator('aside[aria-label="左侧导航栏"]');
        if (!(await leftSidebar15h.isVisible().catch(() => false))) {
          await desktopPage.getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
          await leftSidebar15h.waitFor({ state: "visible", timeout: 5_000 });
        }
        const rightInspector15h = desktopPage.locator('aside[aria-label="右侧检查器"]');
        if (!(await rightInspector15h.isVisible().catch(() => false))) {
          await desktopPage.locator('button[title="展开右侧检查器"]').click();
          await rightInspector15h.waitFor({ state: "visible", timeout: 5_000 });
        }
        await leftSidebar15h.getByRole("button", { name: "新建对话", exact: true }).click();
        await desktopPage.waitForFunction(
          () => document.querySelectorAll('[data-message-role="user"]').length === 0,
          undefined,
          { timeout: 10_000 }
        );

        await sendPrompt(desktopPage, "[code-artifact] Generate Python helper artifact");
        const artifactPane = desktopPage.locator('section[aria-label="产物预览"]');
        await artifactPane.waitFor({ state: "visible", timeout: 15_000 });
        await artifactPane.getByRole("heading", { name: "Helper Script" }).waitFor({ state: "visible", timeout: 8_000 });
        await artifactPane.getByText("python", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });

        // 1) 验证 Export 按钮生成 .py 后缀而非 .md
        const downloadPromise = desktopPage.waitForEvent("download", { timeout: 10_000 });
        await artifactPane.getByRole("button", { name: "导出产物", exact: true }).click();
        const download = await downloadPromise;
        const suggestedFilename = download.suggestedFilename();
        if (suggestedFilename !== "Helper_Script.py") {
          throw new Error(`code(python) Artifact 导出文件名应为 Helper_Script.py，实际为: ${suggestedFilename}`);
        }

        // 2) 验证 Save to workspace 一键保存至工作区并同步更新文件树
        await artifactPane.getByRole("button", { name: "保存到工作区", exact: true }).click();
        const deadline15h = Date.now() + 8_000;
        let diskBody = "";
        while (Date.now() <= deadline15h) {
          if (fs.existsSync(savedScriptPath)) {
            diskBody = await fs.promises.readFile(savedScriptPath, "utf8");
            if (diskBody.includes("def greet(name: str)")) break;
          }
          await desktopPage.waitForTimeout(150);
        }
        if (!diskBody.includes("def greet(name: str)")) {
          throw new Error(`工作区保存的 Helper_Script.py 内容异常: ${diskBody}`);
        }

        // Issue #155：校验分屏产物顶栏保持单行（<= 48px）且保存 Toast 避让产物标题与顶栏操作区
        const saveToastEl = desktopPage.getByTestId("workbench-toast");
        await saveToastEl.waitFor({ state: "visible", timeout: 4_000 }).catch(() => {});
        const splitArtifactToastCheck = await desktopPage.evaluate(() => {
          const header = document.querySelector('section[aria-label="产物预览"] header');
          const titleEl = document.querySelector('[data-testid="artifact-header-title"]');
          const toastEl = document.querySelector('[data-testid="workbench-toast"]');
          const convCol = document.querySelector('[data-testid="main-conversation-column"]');
          const box = (el) => {
            const r = el?.getBoundingClientRect();
            return r && r.width > 0 && r.height > 0
              ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
              : null;
          };
          const overlaps = (a, b) => {
            if (!a || !b) return false;
            return !(a.right <= b.left + 0.5 || a.left >= b.right - 0.5 || a.bottom <= b.top + 0.5 || a.top >= b.bottom - 0.5);
          };
          const hb = box(header);
          const tbTitle = box(titleEl);
          const toastB = box(toastEl);
          const convB = box(convCol);
          return {
            headerHeightPx: hb ? Math.round(hb.height) : 0,
            toastVisible: Boolean(toastB),
            toastAnchor: toastEl?.getAttribute("data-toast-anchor") ?? "",
            overlapsArtifactHeader: overlaps(toastB, hb),
            overlapsArtifactTitle: overlaps(toastB, tbTitle),
            withinConversationWidth: Boolean(!toastB || !convB || (toastB.left >= convB.left - 0.5 && toastB.right <= convB.right + 0.5))
          };
        });
        if (
          splitArtifactToastCheck.headerHeightPx <= 0 ||
          splitArtifactToastCheck.headerHeightPx > 48 ||
          splitArtifactToastCheck.overlapsArtifactHeader ||
          splitArtifactToastCheck.overlapsArtifactTitle ||
          !splitArtifactToastCheck.withinConversationWidth
        ) {
          throw new Error(`15j 产物顶栏单行或保存 Toast 避让校验失败: ${JSON.stringify(splitArtifactToastCheck)}`);
        }

        const telemetry = await collectDomTelemetry(desktopPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0 || !telemetry.composerUnobstructed) {
          throw new Error(`15h Artifact 导出与工作区保存遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const screenshot = await snap(desktopPage, "15j-artifact-code-save-workspace.png");

        // 关闭 Artifacts 面板并打开 File Explorer 校验新保存的文件已同步至目录树
        await artifactPane.getByRole("button", { name: "关闭产物面板", exact: true }).click();
        await desktopPage.locator('button[title="打开/关闭文件浏览"]').click();
        const fileExplorer = desktopPage.locator('section[aria-label="文件浏览"]');
        await fileExplorer.waitFor({ state: "visible", timeout: 8_000 });
        await fileExplorer.getByText("Helper_Script.py", { exact: true }).waitFor({
          state: "visible",
          timeout: 8_000
        });
        return { screenshot, suggestedFilename, telemetry };
      } finally {
        const filesToggle = desktopPage.locator('button[title="打开/关闭文件浏览"]');
        if ((await filesToggle.getAttribute("aria-pressed").catch(() => "false")) === "true") {
          await filesToggle.click().catch(() => {});
        }
        await fs.promises.rm(savedScriptPath, { force: true }).catch(() => {});
      }
    });

    // 15i. 会话级推理档位覆盖（含 off 快速模式）与 Permissions 细粒度工具规则持久化（Issue #103）
}
