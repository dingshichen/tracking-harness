import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry } from "../helpers/dom-telemetry.mjs";
import { setWorkbenchTheme, sendPrompt } from "../helpers/workbench-ui.mjs";

/**
 * 原始二进制上传、粘贴/拖拽上传、附件缩略图与工作区文件预览场景（20 ~ 22）。
 * @author ding.shichen
 */
export async function runAttachmentsAndFilePreviewScenarios(ctx) {
  const { webUrl, desktopUrl, serverUrl, controlPlaneUrl, browser, httpErrors, scenarios, attachListeners, snap, page, e2eCredentials, e2eAuth } = ctx;
    await runScenario(scenarios, "20-raw-binary-upload-session-worktree", async () => {
      const pngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64"
      );
      const pdfBytes = Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj<<>>endobj\n%%EOF", "latin1");
      const mdText = "# Worktree Raw Upload 175\n\n原始 Markdown 内容验证\n";
      const mdBytes = Buffer.from(mdText, "utf8");

      const rpcCloud20 = async (method, params, tag) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`20 Cloud RPC ${method} 失败: ${json.error.message}`);
        return json.result;
      };

      const rpcLocal20 = async (method, params, tag) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`20 Local RPC ${method} 失败: ${json.error.message}`);
        return json.result;
      };

      const runGit20 = (cwd, gitArgs) =>
        execFileSync("git", gitArgs, { cwd, encoding: "utf8", windowsHide: true }).trim();

      const origLocalSettings = await rpcLocal20("settings.get", {}, "20-get-local-settings");
      const origLocalEnv = await rpcLocal20("workspace.env", {}, "20-get-local-env");
      const origLocalRoot = origLocalEnv?.activeRoot;
      const tempGitRepo20 = fs.mkdtempSync(path.join(os.tmpdir(), "th-e2e-upload-175-"));

      let webCtx20 = null;
      let desktopCtx20 = null;
      let webSessionId = null;
      let wtSession = null;
      let settingsPatched = false;

      try {
        // A. Web（经中控 /upload 代理）：已建会话经 Composer 上传 PNG / PDF / .md，校验携带 sessionId 且原始字节落盘
        webCtx20 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await webCtx20.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
        const wPage = await webCtx20.newPage();
        attachListeners(wPage, "web-20-upload");

        await wPage.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await wPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [webPopup] = await Promise.all([
          webCtx20.waitForEvent("page", { timeout: 15_000 }),
          wPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await webPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await webPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await webPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await webPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await webPopup.locator('button[type="submit"]').click();
        await wPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        const createdWebSess = await rpcCloud20(
          "session.create",
          { title: "Web Raw Upload 175" },
          "20-web-create-sess"
        );
        webSessionId = createdWebSess.id;
        await wPage.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
        const webSidebar = wPage.locator('aside[aria-label="左侧导航栏"]');
        await webSidebar.waitFor({ state: "visible", timeout: 15_000 });
        await webSidebar.locator(`[data-session-id="${webSessionId}"] button`).first().click();

        const webFileInput = wPage.locator('input[aria-label="上传文件或图片"]');
        const webAttachBar = wPage.locator('[data-testid="composer-attachments-bar"]');
        const uploadViaWebComposer = async (name, mimeType, buffer) => {
          const resPromise = wPage.waitForResponse(
            (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
            { timeout: 15_000 }
          );
          await webFileInput.setInputFiles({ name, mimeType, buffer });
          const res = await resPromise;
          if (res.status() !== 200) {
            throw new Error(`20 Web /upload ${name} 失败: HTTP ${res.status()}`);
          }
          const reqJson = res.request().postDataJSON();
          if (reqJson?.sessionId !== webSessionId) {
            throw new Error(`20 Web /upload ${name} 未透传 sessionId: ${JSON.stringify(reqJson)}`);
          }
          await webAttachBar.getByText(name, { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
          return await res.json();
        };

        const webPngAtt = await uploadViaWebComposer("web-raw.png", "image/png", pngBytes);
        const webPdfAtt = await uploadViaWebComposer("web-raw.pdf", "application/pdf", pdfBytes);
        const webMdAtt = await uploadViaWebComposer("web-raw.md", "text/markdown", mdBytes);

        const cloudEnv = await rpcCloud20("workspace.env", { sessionId: webSessionId }, "20-cloud-env");
        for (const [att, expected] of [
          [webPngAtt, pngBytes],
          [webPdfAtt, pdfBytes],
          [webMdAtt, mdBytes]
        ]) {
          const diskBuf = fs.readFileSync(path.join(cloudEnv.activeRoot, att.path.replace(/^\/+/, "")));
          if (!diskBuf.equals(expected) || diskBuf.toString("latin1").includes("[base64:")) {
            throw new Error(`20 Web 磁盘落盘非原始字节: ${att.path}`);
          }
        }
        const webReadMd = await rpcCloud20(
          "workspace.readFile",
          { sessionId: webSessionId, path: webMdAtt.path },
          "20-cloud-read-md"
        );
        if (webReadMd.content !== mdText) {
          throw new Error(`20 Web 读取 Markdown 附件内容不一致: ${webReadMd.content}`);
        }
        await rpcCloud20(
          "session.send",
          {
            sessionId: webSessionId,
            content: `[read:${webPdfAtt.path}] 云端读取 PDF 原文`,
            attachments: [webPdfAtt, webMdAtt]
          },
          "20-cloud-send-pdf"
        );
        let webPdfMatched = false;
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          const det = await rpcCloud20("session.get", { sessionId: webSessionId }, "20-cloud-poll");
          const toolResults = (det.events || [])
            .filter((e) => e.event?.type === "tool.completed" && e.event?.toolName === "read_file")
            .map((e) => String(e.event?.result ?? ""));
          if (det?.session?.status === "idle" && toolResults.some((r) => r.includes(`application/pdf，${pdfBytes.byteLength} 字节`))) {
            webPdfMatched = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }
        if (!webPdfMatched) {
          throw new Error("20 Web 云端会话内 read_file 未读取到原始 PDF 附件");
        }

        // B. Desktop（本地守护进程 + 真实 Git Worktree）：在 Worktree 会话上传 PNG / PDF / .md
        runGit20(tempGitRepo20, ["init"]);
        runGit20(tempGitRepo20, ["config", "user.name", "E2E Upload 175"]);
        runGit20(tempGitRepo20, ["config", "user.email", "e2e-upload175@example.com"]);
        fs.writeFileSync(path.join(tempGitRepo20, "README.md"), "# E2E Upload 175 Repo\n", "utf8");
        runGit20(tempGitRepo20, ["add", "README.md"]);
        runGit20(tempGitRepo20, ["commit", "-m", "chore: initial commit"]);
        runGit20(tempGitRepo20, ["branch", "-M", "main"]);

        await rpcLocal20(
          "settings.update",
          {
            permissionMode: "auto",
            activeModelId: "prov-mock-175::vision-agent",
            providers: [{ id: "prov-mock-175", name: "Mock", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock-175::vision-agent",
                providerId: "prov-mock-175",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock Vision 175",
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
            ],
            worktreePreferences: { worktreeBranchPrefix: "feat175/", defaultUseWorktree: false }
          },
          "20-patch-local-settings"
        );
        settingsPatched = true;

        await rpcLocal20("workspace.mount", { rootPath: tempGitRepo20 }, "20-mount-git-repo");
        wtSession = await rpcLocal20(
          "session.create",
          { title: "Worktree Raw Upload 175", useWorktree: true, workspaceRoot: tempGitRepo20 },
          "20-create-wt-sess"
        );
        if (!wtSession?.worktree?.path) {
          throw new Error(`20 未能创建 Git Worktree 会话: ${JSON.stringify(wtSession)}`);
        }

        desktopCtx20 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktopCtx20.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktopCtx20.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-175";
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

        const dPage = await desktopCtx20.newPage();
        attachListeners(dPage, "desktop-20-upload");
        await dPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [dPopup] = await Promise.all([
          desktopCtx20.waitForEvent("page", { timeout: 15_000 }),
          dPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await dPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await dPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await dPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await dPopup.locator('button[type="submit"]').click();
        await dPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        await dPage.locator('aside[aria-label="左侧导航栏"]').locator(`[data-session-id="${wtSession.id}"] button`).first().click();
        const rightInspector20 = dPage.locator('aside[aria-label="右侧检查器"]');
        if (!(await rightInspector20.isVisible().catch(() => false))) {
          await dPage.locator('button[title="展开右侧检查器"]').click();
        }
        await dPage.locator('[data-testid="environment-worktree-card"]').waitFor({ state: "visible", timeout: 10_000 });

        const dFileInput = dPage.locator('input[aria-label="上传文件或图片"]');
        const attachBar20 = dPage.locator('[data-testid="composer-attachments-bar"]');
        const uploadViaDesktopComposer = async (name, mimeType, buffer) => {
          const resPromise = dPage.waitForResponse(
            (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
            { timeout: 15_000 }
          );
          await dFileInput.setInputFiles({ name, mimeType, buffer });
          const res = await resPromise;
          if (res.status() !== 200) {
            throw new Error(`20 Desktop /upload ${name} 失败: HTTP ${res.status()}`);
          }
          const reqJson = res.request().postDataJSON();
          if (reqJson?.sessionId !== wtSession.id) {
            throw new Error(`20 Desktop /upload ${name} 未携带 Worktree sessionId: ${JSON.stringify(reqJson)}`);
          }
          await attachBar20.getByText(name, { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
          return await res.json();
        };

        const wtPngAtt = await uploadViaDesktopComposer("wt-raw.png", "image/png", pngBytes);
        const wtPdfAtt = await uploadViaDesktopComposer("wt-raw.pdf", "application/pdf", pdfBytes);
        const wtMdAtt = await uploadViaDesktopComposer("wt-raw.md", "text/markdown", mdBytes);

        // 校验仅落在 Worktree 下且为原始字节，默认仓库根下无副本
        for (const [att, expected] of [
          [wtPngAtt, pngBytes],
          [wtPdfAtt, pdfBytes],
          [wtMdAtt, mdBytes]
        ]) {
          const rel = att.path.replace(/^\/+/, "");
          const wtDisk = path.join(wtSession.worktree.path, rel);
          const mainDisk = path.join(tempGitRepo20, rel);
          if (!fs.existsSync(wtDisk) || fs.existsSync(mainDisk)) {
            throw new Error(`20 Worktree 落盘隔离失败: wtExists=${fs.existsSync(wtDisk)}, mainExists=${fs.existsSync(mainDisk)}`);
          }
          const actual = fs.readFileSync(wtDisk);
          if (!actual.equals(expected) || actual.toString("latin1").includes("[base64:")) {
            throw new Error(`20 Worktree 落盘字节不一致或仍含 [base64:] 包装: ${att.path}`);
          }
        }

        // 发送并触发会话内 read_file 读取 .md 与附件，校验完成且无错误卡片
        await sendPrompt(dPage, `[read:${wtMdAtt.path}] 请校验 Worktree 附件原始落盘`);
        await dPage.locator('[data-message-role="assistant"]').first().waitFor({ state: "visible", timeout: 15_000 });
        let mdReadMatched = false;
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          const det = await rpcLocal20("session.get", { sessionId: wtSession.id }, "20-poll-md");
          if (det?.session?.status === "idle" && (det.events || []).some((e) => e.event?.type === "message.completed")) {
            const readMdEv = det.events.find(
              (e) => e.event?.type === "tool.completed" && e.event?.toolName === "read_file"
            );
            if (!readMdEv || !String(readMdEv.event?.result ?? "").includes("原始 Markdown 内容验证")) {
              throw new Error(`20 会话内 read_file 未读取到 Worktree Markdown 原文: ${JSON.stringify(readMdEv)}`);
            }
            mdReadMatched = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }
        if (!mdReadMatched) {
          throw new Error("20 Desktop 会话等待 Markdown read_file 回合完成超时");
        }

        // 再通过 RPC 验证会话内 read_file 可直接读取原始 PDF 二进制
        await rpcLocal20(
          "session.send",
          { sessionId: wtSession.id, content: `[read:${wtPdfAtt.path}] 读取 PDF 原文` },
          "20-send-read-pdf"
        );
        let pdfReadMatched = false;
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          const det = await rpcLocal20("session.get", { sessionId: wtSession.id }, "20-poll-pdf");
          const toolResults = (det.events || [])
            .filter((e) => e.event?.type === "tool.completed" && e.event?.toolName === "read_file")
            .map((e) => String(e.event?.result ?? ""));
          if (det?.session?.status === "idle" && toolResults.some((r) => r.includes(`application/pdf，${pdfBytes.byteLength} 字节`))) {
            pdfReadMatched = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }
        if (!pdfReadMatched) {
          throw new Error("20 会话内 read_file 未返回 PDF 原始字节读取摘要");
        }

        // Node 侧探测错误提示中文返回（不污染页面 httpErrors）
        const badUploadRes = await fetch(`${serverUrl}/upload`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "missing.txt", contentBase64: "QQ==", sessionId: "sess_missing_e2e_175" })
        });
        const badUploadJson = await badUploadRes.json();
        if (badUploadRes.status !== 404 || !String(badUploadJson?.error ?? "").includes("未找到目标会话")) {
          throw new Error(`20 错误提示校验失败: status=${badUploadRes.status}, body=${JSON.stringify(badUploadJson)}`);
        }

        await dPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await dPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPage.locator('aside[aria-label="左侧导航栏"]').locator(`[data-session-id="${wtSession.id}"] button`).first().click();
        await dPage.locator('[data-testid="main-conversation-column"]').getByText("wt-raw.png").first().waitFor({
          state: "visible",
          timeout: 10_000
        });
        if ((await dPage.locator('[data-testid="session-error-card"]').count()) !== 0) {
          throw new Error("20 Worktree 上传与发送后不应出现错误卡片");
        }

        const telemetry = await collectDomTelemetry(dPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`20 Worktree 上传工作台遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const screenshot = await snap(dPage, "20-raw-binary-upload-session-worktree.png");

        return {
          screenshot,
          telemetry,
          webSessionId,
          wtSessionId: wtSession.id,
          wtBranch: wtSession.worktree.branch
        };
      } finally {
        if (desktopCtx20) await desktopCtx20.close().catch(() => {});
        if (webCtx20) await webCtx20.close().catch(() => {});
        if (webSessionId) {
          await rpcCloud20("session.delete", { sessionId: webSessionId }, "20-del-web-sess").catch(() => {});
        }
        if (wtSession?.id) {
          await rpcLocal20(
            "session.delete",
            {
              sessionId: wtSession.id,
              removeWorktree: true,
              forceRemoveWorktree: true,
              deleteWorktreeBranch: true
            },
            "20-del-wt-sess"
          ).catch(() => {});
        }
        if (settingsPatched && origLocalSettings) {
          await rpcLocal20(
            "settings.update",
            {
              permissionMode: origLocalSettings.permissionMode ?? "auto",
              activeModelId: origLocalSettings.activeModelId ?? "",
              providers: origLocalSettings.providers ?? [],
              models: origLocalSettings.models ?? [],
              worktreePreferences: origLocalSettings.worktreePreferences ?? {
                worktreeBranchPrefix: "th/",
                defaultUseWorktree: false
              }
            },
            "20-restore-settings"
          ).catch(() => {});
        }
        if (origLocalRoot) {
          await rpcLocal20("workspace.mount", { rootPath: origLocalRoot }, "20-restore-root").catch(() => {});
        }
        if (wtSession?.worktree?.path && fs.existsSync(wtSession.worktree.path)) {
          fs.rmSync(wtSession.worktree.path, { recursive: true, force: true });
        }
        if (fs.existsSync(tempGitRepo20)) {
          fs.rmSync(tempGitRepo20, { recursive: true, force: true });
        }
      }
    });

    // 21. Issue #178：工作台粘贴剪贴板图片与拖放文件/混合批次作为常规附件上传入口
    await runScenario(scenarios, "21-paste-drop-attachment-upload", async () => {
      const rpcCloud21 = async (method, params, tag) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`21 Cloud RPC ${method} 失败: ${json.error.message}`);
        return json.result;
      };

      let webCtx21 = null;
      let sessAId = null;
      let sessBId = null;
      let origCloudModelId = null;
      let switchedCloudModel = false;

      try {
        const cloudSettings = await rpcCloud21("settings.get", {}, "21-get-cloud-settings");
        origCloudModelId = cloudSettings?.activeModelId ?? null;
        const activeModelObj = (cloudSettings?.models ?? []).find(
          (m) => m.id === origCloudModelId && m.enabled !== false
        );
        if (!activeModelObj || !activeModelObj.supportsVision) {
          const visionMock = (cloudSettings?.models ?? []).find(
            (m) => m.enabled !== false && m.supportsVision && m.provider === "mock"
          );
          if (visionMock) {
            await rpcCloud21("settings.update", { activeModelId: visionMock.id }, "21-set-vision-model");
            switchedCloudModel = true;
          }
        }

        const createdA = await rpcCloud21("session.create", { title: "Paste Drop Session A" }, "21-create-a");
        const createdB = await rpcCloud21("session.create", { title: "Paste Drop Session B" }, "21-create-b");
        sessAId = createdA.id;
        sessBId = createdB.id;

        webCtx21 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await webCtx21.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
        const wPage = await webCtx21.newPage();
        attachListeners(wPage, "web-21-paste-drop");

        await wPage.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await wPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [popup21] = await Promise.all([
          webCtx21.waitForEvent("page", { timeout: 15_000 }),
          wPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await popup21.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await popup21.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await popup21.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await popup21.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await popup21.locator('button[type="submit"]').click();

        const sidebar21 = wPage.locator('aside[aria-label="左侧导航栏"]');
        await sidebar21.waitFor({ state: "visible", timeout: 20_000 });
        const selectSessionAndWait = async (sessionId, expectedTitle) => {
          const itemBtn = sidebar21.locator(`[data-session-id="${sessionId}"] button`).first();
          await itemBtn.waitFor({ state: "visible", timeout: 10_000 });
          await itemBtn.click();
          await wPage.waitForFunction(
            (title) =>
              document.querySelector('[data-testid="workbench-header-title"]')?.textContent?.trim() === title,
            expectedTitle,
            { timeout: 10_000 }
          );
        };
        await selectSessionAndWait(sessAId, "Paste Drop Session A");

        const column = wPage.locator('[data-testid="main-conversation-column"]');
        const composerInput = wPage.locator('[data-testid="composer-input"]');
        const attachBar = wPage.locator('[data-testid="composer-attachments-bar"]');
        const dropOverlay = wPage.locator('[data-testid="conversation-drop-overlay"]');
        const uploadErrAlert = wPage.locator('[data-testid="composer-upload-error"]');

        await composerInput.waitFor({ state: "visible", timeout: 8_000 });
        await composerInput.click();

        // 1) 纯文本粘贴不被误拦截
        const textPasteNotPrevented = await wPage.evaluate(() => {
          const el = document.querySelector('[data-testid="composer-input"]');
          if (!el) return false;
          const dt = new DataTransfer();
          dt.setData("text/plain", "clip-plain-check");
          const ev = new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData: dt
          });
          return el.dispatchEvent(ev);
        });
        if (!textPasteNotPrevented) {
          throw new Error("21 纯文本粘贴不应被附件处理逻辑 preventDefault");
        }

        // 2) 在 Composer 粘贴剪贴板图片（pasted-shot.png），校验 /upload 返回 200 且透传 sessionId
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        const [pasteUploadRes] = await Promise.all([
          wPage.waitForResponse(
            (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
            { timeout: 15_000 }
          ),
          wPage.evaluate((b64) => {
            const el = document.querySelector('[data-testid="composer-input"]');
            if (!el) throw new Error("未找到 composer-input");
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
            const file = new File([bytes], "pasted-shot.png", { type: "image/png" });
            const dt = new DataTransfer();
            dt.items.add(file);
            const ev = new ClipboardEvent("paste", {
              bubbles: true,
              cancelable: true,
              clipboardData: dt
            });
            el.dispatchEvent(ev);
          }, pngBase64)
        ]);
        if (pasteUploadRes.status() !== 200) {
          throw new Error(`21 粘贴图片上传失败: HTTP ${pasteUploadRes.status()}`);
        }
        const pasteReqBody = pasteUploadRes.request().postDataJSON();
        if (pasteReqBody?.sessionId !== sessAId) {
          throw new Error(`21 粘贴图片 /upload 未透传 sessionId: ${JSON.stringify(pasteReqBody)}`);
        }
        await attachBar.getByText("pasted-shot.png", { exact: true }).waitFor({ state: "visible", timeout: 8_000 });

        // 3) 拖放目标态视觉审计：浅色 1440px & 深色 1024px
        const dispatchDragOnColumn = async (type) => {
          await wPage.evaluate((evType) => {
            const target = document.querySelector('[data-testid="main-conversation-column"]');
            if (!target) throw new Error("未找到 main-conversation-column");
            const dt = new DataTransfer();
            dt.items.add(new File(["probe"], "drag-probe.txt", { type: "text/plain" }));
            const ev = new DragEvent(evType, {
              bubbles: true,
              cancelable: true,
              dataTransfer: dt
            });
            target.dispatchEvent(ev);
          }, type);
        };

        await dispatchDragOnColumn("dragenter");
        await dispatchDragOnColumn("dragover");
        await dropOverlay.waitFor({ state: "visible", timeout: 5_000 });
        const overlayText = (await dropOverlay.textContent()) || "";
        if (!overlayText.includes("释放以添加附件")) {
          throw new Error(`21 拖放目标态浮层文案异常: ${overlayText}`);
        }
        if ((await column.getAttribute("data-drag-active")) !== "true") {
          throw new Error("21 拖拽悬浮时 main-conversation-column 未进入 data-drag-active=true");
        }
        const lightDragTelemetry = await collectDomTelemetry(wPage);
        if (lightDragTelemetry.horizontalOverflowPx > 0 || lightDragTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 浅色拖拽态遥测异常: ${JSON.stringify(lightDragTelemetry)}`);
        }
        const screenshot = await snap(wPage, "21a-drag-drop-overlay-light.png");

        // 切深色主题 + 1024x768 紧凑视口验证拖放目标态
        await setWorkbenchTheme(wPage, "dark");
        await wPage.setViewportSize({ width: 1024, height: 768 });
        await wPage.waitForTimeout(250);
        await dispatchDragOnColumn("dragenter");
        await dispatchDragOnColumn("dragover");
        await dropOverlay.waitFor({ state: "visible", timeout: 5_000 });
        const darkDragTelemetry = await collectDomTelemetry(wPage);
        if (
          !darkDragTelemetry.darkTheme ||
          darkDragTelemetry.horizontalOverflowPx > 0 ||
          darkDragTelemetry.unlabeledVisibleButtonsCount > 0
        ) {
          throw new Error(`21 深色 1024px 拖拽态遥测异常: ${JSON.stringify(darkDragTelemetry)}`);
        }
        const darkOverlayScreenshot = await snap(wPage, "21b-drag-drop-overlay-dark-compact.png");

        // 恢复 1440x900 视口与左右侧栏、切回浅色主题，派发 dragleave 校验浮层隐藏
        await wPage.setViewportSize({ width: 1440, height: 900 });
        await wPage.waitForTimeout(250);
        const expandLeft21 = wPage.locator('button[aria-label="展开左侧导航栏"]');
        if (await expandLeft21.isVisible().catch(() => false)) {
          await expandLeft21.click();
          await sidebar21.waitFor({ state: "visible", timeout: 5_000 });
        }
        const expandRight21 = wPage.locator('button[aria-label="展开右侧检查器"]');
        if (await expandRight21.isVisible().catch(() => false)) {
          await expandRight21.click();
          await wPage.locator('aside[aria-label="右侧检查器"]').waitFor({ state: "visible", timeout: 5_000 });
        }
        await setWorkbenchTheme(wPage, "light");
        await wPage.waitForFunction(() => !document.documentElement.classList.contains("dark"), undefined, {
          timeout: 3_000
        });
        await dispatchDragOnColumn("dragleave");
        await dropOverlay.waitFor({ state: "hidden", timeout: 5_000 });

        // 4) 拖放文件上传（dropped-spec.md）
        const [dropUploadRes] = await Promise.all([
          wPage.waitForResponse(
            (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
            { timeout: 15_000 }
          ),
          wPage.evaluate(() => {
            const target = document.querySelector('[data-testid="main-conversation-column"]');
            if (!target) throw new Error("未找到 main-conversation-column");
            const dt = new DataTransfer();
            dt.items.add(new File(["# Dropped Spec 178\n"], "dropped-spec.md", { type: "text/markdown" }));
            const ev = new DragEvent("drop", {
              bubbles: true,
              cancelable: true,
              dataTransfer: dt
            });
            target.dispatchEvent(ev);
          })
        ]);
        if (dropUploadRes.status() !== 200) {
          throw new Error(`21 拖放文件上传失败: HTTP ${dropUploadRes.status()}`);
        }
        const dropReqBody = dropUploadRes.request().postDataJSON();
        if (dropReqBody?.sessionId !== sessAId) {
          throw new Error(`21 拖放文件 /upload 未透传 sessionId: ${JSON.stringify(dropReqBody)}`);
        }
        await dropOverlay.waitFor({ state: "hidden", timeout: 5_000 });
        await attachBar.getByText("dropped-spec.md", { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
        await attachBar.getByText("pasted-shot.png", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });

        // 5) 混合批次部分失败（文件夹 + 空文件 + 超大文件 + 正常文件），不污染 httpErrors，保留成功项
        const [partialOkRes] = await Promise.all([
          wPage.waitForResponse(
            (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
            { timeout: 15_000 }
          ),
          wPage.evaluate(() => {
            const target = document.querySelector('[data-testid="main-conversation-column"]');
            if (!target) throw new Error("未找到 main-conversation-column");
            const emptyFile = new File([], "empty-note.txt", {
              type: "text/plain"
            });
            const oneMbChunk = new Uint8Array(1024 * 1024);
            const hugeFile = new File(
              [...Array(100).fill(oneMbChunk), new Uint8Array(64)],
              "huge-video.bin",
              {
                type: "application/octet-stream"
              }
            );
            const validFile = new File([new TextEncoder().encode("valid note 178")], "valid-note.txt", {
              type: "text/plain"
            });
            const ev = new DragEvent("drop", { bubbles: true, cancelable: true });
            Object.defineProperty(ev, "dataTransfer", {
              configurable: true,
              value: {
                types: ["Files"],
                dropEffect: "none",
                files: [emptyFile, hugeFile, validFile],
                items: [
                  {
                    kind: "file",
                    type: "",
                    webkitGetAsEntry: () => ({ isDirectory: true, name: "docs-dir" }),
                    getAsFile: () => null
                  },
                  {
                    kind: "file",
                    type: emptyFile.type,
                    webkitGetAsEntry: () => ({ isDirectory: false, name: emptyFile.name }),
                    getAsFile: () => emptyFile
                  },
                  {
                    kind: "file",
                    type: hugeFile.type,
                    webkitGetAsEntry: () => ({ isDirectory: false, name: hugeFile.name }),
                    getAsFile: () => hugeFile
                  },
                  {
                    kind: "file",
                    type: validFile.type,
                    webkitGetAsEntry: () => ({ isDirectory: false, name: validFile.name }),
                    getAsFile: () => validFile
                  }
                ],
                getData: () => ""
              }
            });
            target.dispatchEvent(ev);
          })
        ]);
        if (partialOkRes.status() !== 200) {
          throw new Error(`21 混合批次正常项上传失败: HTTP ${partialOkRes.status()}`);
        }
        await attachBar.getByText("valid-note.txt", { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
        await uploadErrAlert.waitFor({ state: "visible", timeout: 8_000 });
        const errText = (await uploadErrAlert.textContent()) || "";
        if (
          !errText.includes("docs-dir") ||
          !errText.includes("暂不支持拖放文件夹作为附件") ||
          !errText.includes("empty-note.txt") ||
          !errText.includes("附件内容不能为空") ||
          !errText.includes("huge-video.bin") ||
          !errText.includes("文件体积超过 100 MB 上限")
        ) {
          throw new Error(`21 混合批次失败提示未包含预期中文说明: ${errText}`);
        }
        await attachBar.getByText("pasted-shot.png", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        await attachBar.getByText("dropped-spec.md", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });

        const errTelemetry = await collectDomTelemetry(wPage);
        if (errTelemetry.horizontalOverflowPx > 0 || errTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 附件栏与错误提示遥测异常: ${JSON.stringify(errTelemetry)}`);
        }
        const attachmentsAndErrorScreenshot = await snap(wPage, "21c-paste-drop-attachments-and-error.png");

        // 6) 在拖放悬浮态与错误提示均可见时切换会话，确认不把瞬时错误或拖放状态带到另一会话
        await dispatchDragOnColumn("dragenter");
        await dropOverlay.waitFor({ state: "visible", timeout: 5_000 });
        await selectSessionAndWait(sessBId, "Paste Drop Session B");
        await dropOverlay.waitFor({ state: "hidden", timeout: 5_000 });
        await uploadErrAlert.waitFor({ state: "hidden", timeout: 5_000 });
        if ((await attachBar.count()) !== 0) {
          throw new Error("21 切换到 Session B 后不应残留 Session A 的待发附件栏");
        }

        // 7) 切回 Session A 确认附件恢复，且空文本时点击发送完成「仅附件」发送
        await selectSessionAndWait(sessAId, "Paste Drop Session A");
        await attachBar.getByText("pasted-shot.png", { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
        await attachBar.getByText("dropped-spec.md", { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        if (((await composerInput.getAttribute("data-raw-value")) ?? "").trim() !== "") {
          throw new Error("21 仅附件发送前置校验：Composer 输入框应保持为空");
        }
        await wPage.locator('button[aria-label="发送消息"]').click();

        const msgAtts = column.locator('[data-testid="user-message-attachments"]');
        await msgAtts.getByText("pasted-shot.png").first().waitFor({ state: "visible", timeout: 10_000 });
        await msgAtts.getByText("dropped-spec.md").first().waitFor({ state: "visible", timeout: 10_000 });
        await attachBar.waitFor({ state: "hidden", timeout: 8_000 });

        let sessAIdle = false;
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          const det = await rpcCloud21("session.get", { sessionId: sessAId }, "21-poll-a-idle");
          if (det?.session?.status === "idle") {
            sessAIdle = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        if (!sessAIdle) {
          throw new Error("21 Session A 仅附件发送后未在超时内回到 idle");
        }

        const telemetry = await collectDomTelemetry(wPage);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 仅附件发送后遥测异常: ${JSON.stringify(telemetry)}`);
        }

        return {
          screenshot,
          darkOverlayScreenshot,
          attachmentsAndErrorScreenshot,
          telemetry,
          sessAId,
          sessBId
        };
      } finally {
        if (webCtx21) await webCtx21.close().catch(() => {});
        if (sessAId) {
          await rpcCloud21("session.delete", { sessionId: sessAId }, "21-del-a").catch(() => {});
        }
        if (sessBId) {
          await rpcCloud21("session.delete", { sessionId: sessBId }, "21-del-b").catch(() => {});
        }
        if (switchedCloudModel && origCloudModelId) {
          await rpcCloud21("settings.update", { activeModelId: origCloudModelId }, "21-restore-model").catch(() => {});
        }
      }
    });

    // 22. Issue #179：对话图片缩略图，以及附件与文件树的点击预览（Web + Desktop 双端、浅/深双主题）
    await runScenario(scenarios, "22-attachment-thumbnail-and-file-preview", async () => {
      const buildSamplePng = (width = 120, height = 80) => {
        const crcTable = new Uint32Array(256);
        for (let n = 0; n < 256; n += 1) {
          let c = n;
          for (let k = 0; k < 8; k += 1) {
            c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
          }
          crcTable[n] = c >>> 0;
        }
        const crc32 = (buf) => {
          let c = 0xffffffff;
          for (let i = 0; i < buf.length; i += 1) {
            c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
          }
          return (c ^ 0xffffffff) >>> 0;
        };
        const makeChunk = (type, data) => {
          const typeBuf = Buffer.from(type, "ascii");
          const lenBuf = Buffer.alloc(4);
          lenBuf.writeUInt32BE(data.length, 0);
          const crcBuf = Buffer.alloc(4);
          crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
          return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
        };
        const ihdr = Buffer.alloc(13);
        ihdr.writeUInt32BE(width, 0);
        ihdr.writeUInt32BE(height, 4);
        ihdr[8] = 8;
        ihdr[9] = 2;
        ihdr[10] = 0;
        ihdr[11] = 0;
        ihdr[12] = 0;

        const stride = 1 + width * 3;
        const raw = Buffer.alloc(stride * height);
        for (let y = 0; y < height; y += 1) {
          const rowOff = y * stride;
          raw[rowOff] = 0;
          for (let x = 0; x < width; x += 1) {
            const pOff = rowOff + 1 + x * 3;
            const isBorder = x < 4 || y < 4 || x >= width - 4 || y >= height - 4;
            const isAccentBox = x >= 14 && x < 54 && y >= 18 && y < 62;
            const isSlateBar = x >= 64 && x < 106 && y >= 22 && y < 34;
            const isSubBar = x >= 64 && x < 98 && y >= 42 && y < 52;
            if (isBorder) {
              raw[pOff] = 216;
              raw[pOff + 1] = 207;
              raw[pOff + 2] = 192;
            } else if (isAccentBox) {
              raw[pOff] = 201;
              raw[pOff + 1] = 100;
              raw[pOff + 2] = 66;
            } else if (isSlateBar) {
              raw[pOff] = 48;
              raw[pOff + 1] = 56;
              raw[pOff + 2] = 68;
            } else if (isSubBar) {
              raw[pOff] = 128;
              raw[pOff + 1] = 122;
              raw[pOff + 2] = 112;
            } else {
              raw[pOff] = 247;
              raw[pOff + 1] = 244;
              raw[pOff + 2] = 236;
            }
          }
        }
        return Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          makeChunk("IHDR", ihdr),
          makeChunk("IDAT", zlib.deflateSync(raw)),
          makeChunk("IEND", Buffer.alloc(0))
        ]);
      };

      const pngBytes = buildSamplePng(120, 80);
      const pdfBytes = Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj<<>>endobj\n%%EOF", "latin1");
      const mdText = "# 预览设计规范 #179\n\n- 支持 **Markdown** 渲染与源码切换\n- 验证中文字符完整可读\n";
      const mdBytes = Buffer.from(mdText, "utf8");
      const tsSampleText = "export const previewFeature = 'Issue #179';\nconsole.log('可读 TypeScript 正文');\n";

      const rpcCloud21 = async (method, params, tag) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`21 Cloud RPC ${method} 失败: ${json.error.message}`);
        return json.result;
      };

      const rpcLocal21 = async (method, params, tag) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`21 Local RPC ${method} 失败: ${json.error.message}`);
        return json.result;
      };

      const origLocalSettings = await rpcLocal21("settings.get", {}, "21-get-local-settings");
      const origLocalEnv = await rpcLocal21("workspace.env", {}, "21-get-local-env");
      const origLocalRoot = origLocalEnv?.activeRoot;
      const tempDesktopDir21 = fs.mkdtempSync(path.join(os.tmpdir(), "th-e2e-preview-179-"));

      let webCtx21 = null;
      let desktopCtx21 = null;
      let webSessionId = null;
      let desktopSessionId = null;
      let settingsPatched = false;

      try {
        // A. Web 工作台（经中控接入云端沙箱）：对话图片缩略图、附件点击预览与文件树点击预览
        webCtx21 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await webCtx21.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
        const wPage = await webCtx21.newPage();
        attachListeners(wPage, "web-21-preview");

        await wPage.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await wPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [webPopup] = await Promise.all([
          webCtx21.waitForEvent("page", { timeout: 15_000 }),
          wPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await webPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await webPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await webPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await webPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await webPopup.locator('button[type="submit"]').click();
        await wPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        const createdWebSess = await rpcCloud21(
          "session.create",
          { title: "Preview UI 179" },
          "21-web-create-sess"
        );
        webSessionId = createdWebSess.id;
        await rpcCloud21(
          "workspace.writeFile",
          { sessionId: webSessionId, path: "/sample-179.ts", content: tsSampleText },
          "21-web-write-ts"
        );

        await wPage.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
        const webSidebar = wPage.locator('aside[aria-label="左侧导航栏"]');
        await webSidebar.waitFor({ state: "visible", timeout: 15_000 });
        await webSidebar.locator(`[data-session-id="${webSessionId}"] button`).first().click();

        const webFileInput = wPage.locator('input[aria-label="上传文件或图片"]');
        const webAttachBar = wPage.locator('[data-testid="composer-attachments-bar"]');
        const uploadViaComposer = async (targetPage, attachBar, fileInput, name, mimeType, buffer) => {
          const resPromise = targetPage.waitForResponse(
            (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
            { timeout: 15_000 }
          );
          await fileInput.setInputFiles({ name, mimeType, buffer });
          const res = await resPromise;
          if (res.status() !== 200) {
            throw new Error(`21 /upload ${name} 失败: HTTP ${res.status()}`);
          }
          await attachBar.getByText(name, { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
          return await res.json();
        };

        await uploadViaComposer(wPage, webAttachBar, webFileInput, "mockup-179.png", "image/png", pngBytes);
        await uploadViaComposer(wPage, webAttachBar, webFileInput, "notes-179.md", "text/markdown", mdBytes);
        await uploadViaComposer(wPage, webAttachBar, webFileInput, "manual-179.pdf", "application/pdf", pdfBytes);

        // 先验证待发送附件芯片也可点击预览
        await webAttachBar.locator('button[aria-label="预览附件 notes-179.md"]').click();
        await wPage.locator('[data-testid="file-preview-markdown"]').waitFor({ state: "visible", timeout: 8_000 });
        await wPage.locator('button[aria-label="关闭弹窗"]').click();
        await wPage.locator('[data-testid="file-preview-modal"]').waitFor({ state: "hidden", timeout: 5_000 });

        await sendPrompt(wPage, "请结合附件给出简要说明");
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          const det = await rpcCloud21("session.get", { sessionId: webSessionId }, "21-web-poll");
          if (det?.session?.status === "idle" && (det.events || []).some((e) => e.event?.type === "message.completed")) {
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }

        // 1) 校验对话图片缩略图真实渲染且非仅有文件名芯片
        const thumbLocator = wPage.locator('[data-testid="chat-image-thumbnail"]').first();
        await thumbLocator.waitFor({ state: "visible", timeout: 10_000 });
        const thumbInfo = await thumbLocator.evaluate((img) => ({
          complete: img instanceof HTMLImageElement && img.complete,
          naturalWidth: img instanceof HTMLImageElement ? img.naturalWidth : 0,
          naturalHeight: img instanceof HTMLImageElement ? img.naturalHeight : 0,
          srcPrefix: (img.getAttribute("src") || "").slice(0, 30)
        }));
        if (!thumbInfo.complete || thumbInfo.naturalWidth !== 120 || thumbInfo.naturalHeight !== 80 || !thumbInfo.srcPrefix.startsWith("data:image/png;base64,")) {
          throw new Error(`21 Web 对话图片缩略图渲染异常: ${JSON.stringify(thumbInfo)}`);
        }

        // 2) 点击缩略图在右侧 ArtifactsPane 展开预览（不弹 FilePreviewModal），并截取浅色主题截图
        await wPage.locator('[data-testid="chat-image-attachment"]').first().click();
        if ((await wPage.locator('[data-testid="file-preview-modal"]').count()) !== 0) {
          throw new Error("21 Web 点击对话图片卡片不应再弹出 FilePreviewModal (#362)");
        }
        const rightPaneImg21 = wPage.locator('[data-testid="artifacts-file-pane"]');
        await rightPaneImg21.waitFor({ state: "visible", timeout: 8_000 });
        const modalImg = rightPaneImg21.locator('[data-testid="file-preview-image"]');
        await modalImg.waitFor({ state: "visible", timeout: 8_000 });
        const modalImgOk = await modalImg.evaluate(
          (img) => img instanceof HTMLImageElement && img.complete && img.naturalWidth === 120 && img.naturalHeight === 80
        );
        if (!modalImgOk) {
          throw new Error("21 Web 右侧面板图片预览未正常加载");
        }
        const lightModalTelemetry = await collectDomTelemetry(wPage);
        if (lightModalTelemetry.horizontalOverflowPx > 0 || lightModalTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 Web 右侧图片预览遥测异常: ${JSON.stringify(lightModalTelemetry)}`);
        }
        const chatImagePreviewLightScreenshot = await snap(wPage, "21a-chat-image-preview-light.png");
        await wPage.locator('button[aria-label="关闭产物面板"]').click();
        await rightPaneImg21.waitFor({ state: "hidden", timeout: 5_000 });

        // 3) 点击 Markdown 附件卡片并在右侧面板校验渲染正文与源码切换；点击 PDF 显示「暂不支持预览」
        await wPage.locator('[data-testid="chat-file-attachment"][title="notes-179.md"]').click();
        if ((await wPage.locator('[data-testid="file-preview-modal"]').count()) !== 0) {
          throw new Error("21 Web 点击 Markdown 附件卡片不应弹出 FilePreviewModal (#362)");
        }
        await rightPaneImg21.waitFor({ state: "visible", timeout: 8_000 });
        await rightPaneImg21.locator('[data-testid="file-preview-markdown"]').waitFor({ state: "visible", timeout: 8_000 });
        const mdRenderedText = await rightPaneImg21.locator('[data-testid="file-preview-markdown"]').innerText();
        if (!mdRenderedText.includes("预览设计规范 #179") || !mdRenderedText.includes("Markdown")) {
          throw new Error(`21 Web Markdown 附件预览内容异常: ${mdRenderedText}`);
        }
        await rightPaneImg21.locator('[data-testid="file-preview-mode-source"]').click();
        const mdSourceText = await rightPaneImg21.locator('[data-testid="file-preview-text"]').innerText();
        if (!mdSourceText.includes("# 预览设计规范 #179")) {
          throw new Error(`21 Web Markdown 源码切换异常: ${mdSourceText}`);
        }
        await wPage.locator('button[aria-label="关闭产物面板"]').click();

        await wPage.locator('[data-testid="chat-file-attachment"][title="manual-179.pdf"]').click();
        if ((await wPage.locator('[data-testid="file-preview-modal"]').count()) !== 0) {
          throw new Error("21 Web 点击 PDF 附件卡片不应弹出 FilePreviewModal (#362)");
        }
        await rightPaneImg21.locator('[data-testid="file-preview-unsupported"]').waitFor({ state: "visible", timeout: 8_000 });
        const pdfModalText = await rightPaneImg21.locator('[data-testid="file-preview-unsupported"]').innerText();
        if (!pdfModalText.includes("暂不支持预览") || (await rightPaneImg21.locator('[data-testid="file-preview-text"]').count()) !== 0) {
          throw new Error(`21 Web PDF 附件预览提示异常: ${pdfModalText}`);
        }
        await wPage.locator('button[aria-label="关闭产物面板"]').click();

        // 4) 打开文件树，分别验证 .ts 文本、图片预览（无 [base64:/乱码）与 .pdf「暂不支持预览」
        const filesPane21 = wPage.locator('section[aria-label="文件浏览"]');
        if (!(await filesPane21.isVisible().catch(() => false))) {
          await wPage.locator('button[title="打开/关闭文件浏览"]').click();
          await filesPane21.waitFor({ state: "visible", timeout: 8_000 });
        }
        await filesPane21.locator('button[title="刷新文件树"]').click();
        await filesPane21.locator('[data-file-tree-path="/sample-179.ts"]').waitFor({ state: "visible", timeout: 8_000 });
        await filesPane21.locator('[data-file-tree-path="/sample-179.ts"]').click();
        await wPage.locator('[data-testid="file-tree-preview-text"]').waitFor({ state: "visible", timeout: 8_000 });
        const tsPreviewContent = await wPage.locator('[data-testid="file-tree-preview-text"]').innerText();
        if (!tsPreviewContent.includes("可读 TypeScript 正文")) {
          throw new Error(`21 Web 文件树 TypeScript 预览异常: ${tsPreviewContent}`);
        }

        const uploadsFolderBtn = filesPane21.locator('button:has-text("uploads")').first();
        await uploadsFolderBtn.waitFor({ state: "visible", timeout: 8_000 });
        await uploadsFolderBtn.click();
        const treePngBtn = filesPane21.locator('[data-file-tree-path*="mockup-179.png"]').first();
        await treePngBtn.waitFor({ state: "visible", timeout: 8_000 });
        await treePngBtn.click();

        const treePreviewImg = wPage.locator('[data-testid="file-tree-preview-image"]');
        await treePreviewImg.waitFor({ state: "visible", timeout: 8_000 });
        const treeImgOk = await treePreviewImg.evaluate(
          (img) => img instanceof HTMLImageElement && img.complete && img.naturalWidth === 120 && img.naturalHeight === 80
        );
        if (!treeImgOk || (await wPage.locator('[data-testid="file-tree-preview-text"]').count()) !== 0) {
          throw new Error("21 Web 文件树图片预览未显示真实图片或误渲染为纯文本");
        }
        const lightTreeTelemetry = await collectDomTelemetry(wPage);
        if (
          lightTreeTelemetry.horizontalOverflowPx > 0 ||
          lightTreeTelemetry.unlabeledVisibleButtonsCount > 0 ||
          lightTreeTelemetry.clippedLongLinePreCount > 0
        ) {
          throw new Error(`21 Web 文件树图片预览遥测异常: ${JSON.stringify(lightTreeTelemetry)}`);
        }
        const fileTreeImagePreviewLightScreenshot = await snap(wPage, "21b-filetree-image-preview-light.png");

        const treePdfBtn = filesPane21.locator('[data-file-tree-path*="manual-179.pdf"]').first();
        await treePdfBtn.waitFor({ state: "visible", timeout: 8_000 });
        await treePdfBtn.click();
        await wPage.locator('[data-testid="file-tree-preview-unsupported"]').waitFor({ state: "visible", timeout: 8_000 });
        const treePdfText = await wPage.locator('[data-testid="file-tree-preview-unsupported"]').innerText();
        if (!treePdfText.includes("暂不支持预览") || (await wPage.locator('[data-testid="file-tree-preview-text"]').count()) !== 0) {
          throw new Error(`21 Web 文件树 PDF 提示异常: ${treePdfText}`);
        }

        // 5) 切换深色主题验证对话缩略图、文件树图片预览与大图弹窗均清晰可见
        await treePngBtn.click();
        await treePreviewImg.waitFor({ state: "visible", timeout: 8_000 });
        await setWorkbenchTheme(wPage, "dark");
        await wPage.waitForTimeout(250);
        const darkTelemetry = await collectDomTelemetry(wPage);
        if (!darkTelemetry.darkTheme || darkTelemetry.horizontalOverflowPx > 0 || darkTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 深色主题缩略图与文件树预览遥测异常: ${JSON.stringify(darkTelemetry)}`);
        }
        const previewDarkScreenshot = await snap(wPage, "21c-preview-dark.png");

        // 点击文件树放大按钮检查深色弹窗也可正常呈现
        await wPage.locator('[data-testid="file-tree-preview-expand-btn"]').click();
        await wPage.locator('[data-testid="file-preview-image"]').waitFor({ state: "visible", timeout: 8_000 });
        await wPage.locator('button[aria-label="关闭弹窗"]').click();
        await setWorkbenchTheme(wPage, "light");
        await wPage.locator('button[title="关闭文件浏览"]').click();

        // B. Desktop 工作台（本地守护进程）：验证对话缩略图、附件点击预览与文件树点击预览一致
        fs.writeFileSync(path.join(tempDesktopDir21, "desk-shot.png"), pngBytes);
        fs.writeFileSync(path.join(tempDesktopDir21, "desk-guide.md"), mdText, "utf8");
        fs.writeFileSync(path.join(tempDesktopDir21, "desk-code.ts"), tsSampleText, "utf8");
        fs.writeFileSync(path.join(tempDesktopDir21, "desk-spec.pdf"), pdfBytes);

        await rpcLocal21(
          "settings.update",
          {
            permissionMode: "auto",
            activeModelId: "prov-mock-179::vision-agent",
            providers: [{ id: "prov-mock-179", name: "Mock", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock-179::vision-agent",
                providerId: "prov-mock-179",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock Vision 179",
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
          "21-patch-local-settings"
        );
        settingsPatched = true;
        await rpcLocal21("workspace.mount", { rootPath: tempDesktopDir21 }, "21-mount-local-dir");
        const createdDeskSess = await rpcLocal21(
          "session.create",
          { title: "Desktop Preview 179", workspaceRoot: tempDesktopDir21 },
          "21-create-desk-sess"
        );
        desktopSessionId = createdDeskSess.id;

        desktopCtx21 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktopCtx21.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktopCtx21.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-179";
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

        const dPage = await desktopCtx21.newPage();
        attachListeners(dPage, "desktop-21-preview");
        await dPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [dPopup] = await Promise.all([
          desktopCtx21.waitForEvent("page", { timeout: 15_000 }),
          dPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await dPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await dPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await dPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await dPopup.locator('button[type="submit"]').click();
        await dPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        await dPage.locator('aside[aria-label="左侧导航栏"]').locator(`[data-session-id="${desktopSessionId}"] button`).first().click();
        const dFileInput = dPage.locator('input[aria-label="上传文件或图片"]');
        const dAttachBar = dPage.locator('[data-testid="composer-attachments-bar"]');
        await uploadViaComposer(dPage, dAttachBar, dFileInput, "desk-shot.png", "image/png", pngBytes);
        await uploadViaComposer(dPage, dAttachBar, dFileInput, "desk-spec.pdf", "application/pdf", pdfBytes);
        await sendPrompt(dPage, "请核对桌面端预览");
        for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
          const det = await rpcLocal21("session.get", { sessionId: desktopSessionId }, "21-desk-poll");
          if (det?.session?.status === "idle" && (det.events || []).some((e) => e.event?.type === "message.completed")) {
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }

        const dThumb = dPage.locator('[data-testid="chat-image-thumbnail"]').first();
        await dThumb.waitFor({ state: "visible", timeout: 10_000 });
        const dThumbOk = await dThumb.evaluate(
          (img) => img instanceof HTMLImageElement && img.complete && img.naturalWidth === 120
        );
        if (!dThumbOk) {
          throw new Error("21 Desktop 对话图片缩略图未正常加载");
        }
        await dPage.locator('[data-testid="chat-image-attachment"]').first().click();
        if ((await dPage.locator('[data-testid="file-preview-modal"]').count()) !== 0) {
          throw new Error("21 Desktop 点击对话图片卡片不应弹出 FilePreviewModal (#362)");
        }
        const dRightPane21 = dPage.locator('[data-testid="artifacts-file-pane"]');
        await dRightPane21.waitFor({ state: "visible", timeout: 8_000 });
        await dRightPane21.locator('[data-testid="file-preview-image"]').waitFor({ state: "visible", timeout: 8_000 });
        await dPage.locator('button[aria-label="关闭产物面板"]').click();

        await dPage.locator('[data-testid="chat-file-attachment"][title="desk-spec.pdf"]').click();
        if ((await dPage.locator('[data-testid="file-preview-modal"]').count()) !== 0) {
          throw new Error("21 Desktop 点击 PDF 卡片不应弹出 FilePreviewModal (#362)");
        }
        await dRightPane21.locator('[data-testid="file-preview-unsupported"]').waitFor({ state: "visible", timeout: 8_000 });
        await dPage.locator('button[aria-label="关闭产物面板"]').click();

        const dFilesPane = dPage.locator('section[aria-label="文件浏览"]');
        if (!(await dFilesPane.isVisible().catch(() => false))) {
          await dPage.locator('button[title="打开/关闭文件浏览"]').click();
          await dFilesPane.waitFor({ state: "visible", timeout: 8_000 });
        }
        await dFilesPane.locator('[data-file-tree-path="/desk-shot.png"]').click();
        await dPage.locator('[data-testid="file-tree-preview-image"]').waitFor({ state: "visible", timeout: 8_000 });
        await dFilesPane.locator('[data-file-tree-path="/desk-code.ts"]').click();
        await dPage.locator('[data-testid="file-tree-preview-text"]').waitFor({ state: "visible", timeout: 8_000 });
        await dFilesPane.locator('[data-file-tree-path="/desk-spec.pdf"]').click();
        await dPage.locator('[data-testid="file-tree-preview-unsupported"]').waitFor({ state: "visible", timeout: 8_000 });

        const desktopTelemetry = await collectDomTelemetry(dPage);
        if (desktopTelemetry.horizontalOverflowPx > 0 || desktopTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 Desktop 预览工作台遥测异常: ${JSON.stringify(desktopTelemetry)}`);
        }

        return {
          screenshot: chatImagePreviewLightScreenshot,
          fileTreeImagePreviewLightScreenshot,
          previewDarkScreenshot,
          telemetry: darkTelemetry,
          lightModalTelemetry,
          lightTreeTelemetry,
          desktopTelemetry
        };
      } finally {
        if (desktopCtx21) await desktopCtx21.close().catch(() => {});
        if (webCtx21) await webCtx21.close().catch(() => {});
        if (webSessionId) {
          await rpcCloud21("session.delete", { sessionId: webSessionId }, "21-del-web-sess").catch(() => {});
        }
        if (desktopSessionId) {
          await rpcLocal21("session.delete", { sessionId: desktopSessionId }, "21-del-desk-sess").catch(() => {});
        }
        if (settingsPatched && origLocalSettings) {
          await rpcLocal21(
            "settings.update",
            {
              permissionMode: origLocalSettings.permissionMode ?? "auto",
              activeModelId: origLocalSettings.activeModelId ?? "",
              providers: origLocalSettings.providers ?? [],
              models: origLocalSettings.models ?? []
            },
            "21-restore-settings"
          ).catch(() => {});
        }
        if (origLocalRoot) {
          await rpcLocal21("workspace.mount", { rootPath: origLocalRoot }, "21-restore-root").catch(() => {});
        }
        if (fs.existsSync(tempDesktopDir21)) {
          fs.rmSync(tempDesktopDir21, { recursive: true, force: true });
        }
      }
    });

    // 23. Issue #207：解析并执行 SKILL.md 的 allowed-tools，显式选用技能时限制本轮工具
}
