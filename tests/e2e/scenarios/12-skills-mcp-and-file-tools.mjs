import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry } from "../helpers/dom-telemetry.mjs";
import { setWorkbenchTheme, closeAnyModal, sendPrompt } from "../helpers/workbench-ui.mjs";

/**
 * Skill allowed-tools、工作区项目 MCP 配置、文件树附加及文件工具读写守卫场景（23 ~ 26）。
 * @author ding.shichen
 */
export async function runSkillsMcpAndFileToolsScenarios(ctx) {
  const { webUrl, desktopUrl, serverUrl, controlPlaneUrl, browser, scenarios, attachListeners, snap, context, page, e2eCredentials, e2eAuth } = ctx;
    await runScenario(scenarios, "23-skill-allowed-tools-enforcement", async () => {
      const rpcLocal21 = async (method, params, tag) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`21 ${method} failed: ${json.error.message}`);
        return json.result;
      };

      const tempWs21 = fs.mkdtempSync(path.join(os.tmpdir(), "th-e2e-207-"));
      let origEnv21 = null;
      let origSettings21 = null;
      let settingsPatched21 = false;
      let desktopCtx21 = null;
      let sessionId21 = null;

      try {
        await fs.promises.mkdir(path.join(tempWs21, ".agents", "skills", "e2e-readonly-skill"), {
          recursive: true
        });
        await fs.promises.mkdir(path.join(tempWs21, ".agents", "skills", "e2e-open-skill"), {
          recursive: true
        });
        await fs.promises.writeFile(
          path.join(tempWs21, ".agents", "skills", "e2e-readonly-skill", "SKILL.md"),
          [
            "---",
            "name: e2e-readonly-skill",
            "description: 仅允许使用 read_file 读取工作区文件的只读技能",
            "allowed-tools:",
            "  - read_file",
            "---",
            "",
            "# E2E Readonly Skill",
            "Only call read_file."
          ].join("\n"),
          "utf8"
        );
        await fs.promises.writeFile(
          path.join(tempWs21, ".agents", "skills", "e2e-open-skill", "SKILL.md"),
          [
            "---",
            "name: e2e-open-skill",
            "description: 未声明工具白名单的通用技能",
            "---",
            "",
            "# E2E Open Skill",
            "All permitted workspace tools remain available."
          ].join("\n"),
          "utf8"
        );
        await fs.promises.writeFile(
          path.join(tempWs21, "e2e-skill-target.txt"),
          "E2E_SKILL_207_READ_OK\n",
          "utf8"
        );

        origEnv21 = await rpcLocal21("workspace.env", {}, "21-env");
        origSettings21 = await rpcLocal21("settings.get", {}, "21-get-settings");

        await rpcLocal21(
          "settings.update",
          {
            permissionMode: "auto",
            activeModelId: "prov-mock-207::echo-agent",
            providers: [{ id: "prov-mock-207", name: "Mock", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock-207::echo-agent",
                providerId: "prov-mock-207",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock 207",
                enabled: true,
                supportsVision: false,
                supportsReasoning: false,
                supportedReasoningEfforts: [],
                reasoningEffort: "off",
                contextWindowTokens: 128000,
                maxOutputTokens: 4096,
                temperature: 0.2,
                fallbackModels: []
              }
            ],
            disabledSkillIds: []
          },
          "21-patch-settings"
        );
        settingsPatched21 = true;
        await rpcLocal21("workspace.mount", { rootPath: tempWs21 }, "21-mount-ws");

        const skillsList21 = await rpcLocal21("skills.list", {}, "21-skills-list");
        const readonlySkill = skillsList21.find((s) => s.id === "e2e-readonly-skill");
        const openSkill = skillsList21.find((s) => s.id === "e2e-open-skill");
        if (!readonlySkill || JSON.stringify(readonlySkill.allowedTools) !== JSON.stringify(["read_file"])) {
          throw new Error(`21 skills.list allowedTools 异常: ${JSON.stringify(readonlySkill)}`);
        }
        if (!openSkill || openSkill.allowedTools !== undefined) {
          throw new Error(`21 skills.list 未声明 allowed-tools 技能应省略字段: ${JSON.stringify(openSkill)}`);
        }

        const readSkill21 = await rpcLocal21("skills.read", { id: "e2e-readonly-skill" }, "21-skills-read");
        if (JSON.stringify(readSkill21.allowedTools) !== JSON.stringify(["read_file"])) {
          throw new Error(`21 skills.read allowedTools 异常: ${JSON.stringify(readSkill21)}`);
        }

        desktopCtx21 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktopCtx21.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktopCtx21.addInitScript(({ daemonUrl, wsRoot }) => {
          const storageKey = "desktop-e2e-cc-auth-207";
          window.__DESKTOP_TEST_BRIDGE__ = {
            platform: "win32",
            minimizeWindow: async () => {},
            toggleMaximizeWindow: async () => {},
            closeWindow: async () => {},
            pickFolder: async () => wsRoot,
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
        }, { daemonUrl: serverUrl, wsRoot: tempWs21 });

        const dPage21 = await desktopCtx21.newPage();
        attachListeners(dPage21, "desktop-21-skill-allowed-tools");
        await dPage21.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage21.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [dPopup21] = await Promise.all([
          desktopCtx21.waitForEvent("page", { timeout: 15_000 }),
          dPage21.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await dPopup21.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await dPopup21.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPopup21.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await dPopup21.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await dPopup21.locator('button[type="submit"]').click();
        await dPage21.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        // 确保使用已挂载的 tempWs21 与最新技能列表
        await rpcLocal21("workspace.mount", { rootPath: tempWs21 }, "21-remount-ws");
        await dPage21.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await dPage21.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPage21.waitForFunction(
          () =>
            document
              .querySelector('[data-testid="context-ring-gauge"]')
              ?.getAttribute("aria-label")
              ?.startsWith("上下文："),
          undefined,
          { timeout: 15_000 }
        );

        const bodyText21 = await dPage21.evaluate(() => document.body.innerText);
        if (bodyText21.includes("请选择技能")) {
          throw new Error("21 对话首屏或输入框不应常驻「请选择技能」引导");
        }

        // 1) Customize 弹窗技能详情克制展示 allowedTools
        await dPage21.locator('aside[aria-label="左侧导航栏"] button:has-text("自定义")').first().click();
        const allowedBadge = dPage21.locator('[data-testid="skill-allowed-tools-e2e-readonly-skill"]');
        await allowedBadge.waitFor({ state: "visible", timeout: 8_000 });
        await allowedBadge.scrollIntoViewIfNeeded().catch(() => {});
        const allowedBadgeText = (await allowedBadge.innerText()).trim();
        if (!allowedBadgeText.includes("read_file")) {
          throw new Error(`21 技能详情未展示允许工具 read_file: ${allowedBadgeText}`);
        }
        if ((await dPage21.locator('[data-testid="skill-allowed-tools-e2e-open-skill"]').count()) !== 0) {
          throw new Error("21 未声明 allowed-tools 的技能不应展示允许工具列表");
        }
        const detailShot = await snap(dPage21, "21a-skill-allowed-tools-detail.png");
        await closeAnyModal(dPage21);

        // 2) 通过 / 斜杠面板选用技能并发送：越权工具不执行，允许工具正常执行
        await dPage21.getByRole("button", { name: "新建对话" }).click();
        await dPage21.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        // 新建对话默认保留原会话工作目录，显式切换草稿工作目录至 tempWs21
        const wsBtn21 = dPage21.locator('[data-testid="composer-workspace-btn"]');
        await wsBtn21.waitFor({ state: "visible", timeout: 5_000 });
        await wsBtn21.click();
        const openFolderBtn21 = dPage21.locator('[data-testid="workspace-open-folder-btn"]');
        await openFolderBtn21.waitFor({ state: "visible", timeout: 5_000 });
        await openFolderBtn21.click();
        const tempWsBase21 = path.basename(tempWs21);
        await dPage21.waitForFunction(
          (expectedName) =>
            (document.querySelector('[data-testid="composer-workspace-btn"]')?.textContent ?? "").includes(expectedName),
          tempWsBase21,
          { timeout: 8_000 }
        );

        const composer21 = dPage21.locator('[data-testid="composer-input"]');
        await composer21.click();
        await composer21.fill("/");
        const slashPalette = dPage21.locator('[data-testid="composer-slash-palette"]');
        await slashPalette.waitFor({ state: "visible", timeout: 5_000 });
        const slashPaletteText = (await slashPalette.textContent()) ?? "";
        if (
          slashPaletteText.includes("accept_edits") ||
          slashPaletteText.includes("bypass_permissions") ||
          !slashPaletteText.includes("自动接受编辑") ||
          !slashPaletteText.includes("跳过权限")
        ) {
          throw new Error(`21 斜杠命令面板 /mode 项未中文化或裸露原始英文枚举: ${slashPaletteText}`);
        }
        const readonlySlashBtn = slashPalette.locator('[data-testid="slash-skill-item-e2e-readonly-skill"]');
        await readonlySlashBtn.waitFor({ state: "visible", timeout: 5_000 });
        await slashPalette.locator('[data-testid="slash-skill-item-e2e-open-skill"]').waitFor({ state: "visible", timeout: 5_000 });
        const paletteShot = await snap(dPage21, "21b-skill-slash-palette.png");

        await readonlySlashBtn.click();
        await slashPalette.waitFor({ state: "hidden", timeout: 5_000 });
        const prefilledVal = (await composer21.getAttribute("data-raw-value")) ?? "";
        if (prefilledVal !== "/e2e-readonly-skill ") {
          throw new Error(`21 点击斜杠技能项后未填入预期前缀: ${JSON.stringify(prefilledVal)}`);
        }

        const beforeIds21 = new Set(
          ((await rpcLocal21("session.list", {}, "21-list-before")) || []).map((s) => s.id)
        );
        const waitForIdleAfterTurn = async (expectedUserMsgsCount, label) => {
          for (let deadline = Date.now() + 20_000; Date.now() < deadline; ) {
            if (!sessionId21) {
              const listNow = await rpcLocal21("session.list", {}, `21-list-${label}`);
              const candidate = (listNow || []).find((s) => !beforeIds21.has(s.id));
              if (candidate) sessionId21 = candidate.id;
            }
            if (sessionId21) {
              const det = await rpcLocal21("session.get", { sessionId: sessionId21 }, `21-get-${label}`);
              const userMsgs = (det.events || []).filter((e) => e.event?.type === "message.user");
              const completedMsgs = (det.events || []).filter((e) => e.event?.type === "message.completed");
              if (
                det.session?.status === "idle" &&
                userMsgs.length >= expectedUserMsgsCount &&
                completedMsgs.length >= expectedUserMsgsCount
              ) {
                return det;
              }
            }
            await new Promise((r) => setTimeout(r, 150));
          }
          throw new Error(`21 等待回合 ${label} 完成超时`);
        };

        // 回合 1：选用只读技能时尝试写入，不得落盘
        await composer21.fill("/e2e-readonly-skill [write:/e2e-blocked-by-skill.txt] 尝试越权写入");
        await dPage21.locator('button[aria-label="发送消息"]').click();
        await waitForIdleAfterTurn(1, "blocked-write");
        if (fs.existsSync(path.join(tempWs21, "e2e-blocked-by-skill.txt"))) {
          throw new Error("21 显式选用只读技能时 write_file 不应写入文件");
        }

        // 回合 2：选用只读技能执行允许列表内的 read_file，正常读取
        await sendPrompt(dPage21, "/e2e-readonly-skill [read:/e2e-skill-target.txt] 读取目标文件");
        const det2 = await waitForIdleAfterTurn(2, "allowed-read");
        const readEv2 = (det2.events || []).find(
          (e) =>
            e.event?.type === "tool.completed" &&
            e.event?.toolName === "read_file" &&
            String(e.event?.result || "").includes("E2E_SKILL_207_READ_OK")
        );
        if (!readEv2) {
          throw new Error("21 显式选用只读技能调用列表内 read_file 失败");
        }

        // 回合 3：普通消息（不选技能）恢复完整工具集，可正常写入
        await sendPrompt(dPage21, "[write:/e2e-normal-allowed.txt] 普通消息写入");
        await waitForIdleAfterTurn(3, "normal-write");
        if (!fs.existsSync(path.join(tempWs21, "e2e-normal-allowed.txt"))) {
          throw new Error("21 未选用技能的普通消息应允许正常写入文件");
        }

        // 回合 4：选用未声明 allowed-tools 的技能，工具集不缩减，可正常写入
        await sendPrompt(dPage21, "/e2e-open-skill [write:/e2e-open-skill-allowed.txt] 无限制技能写入");
        await waitForIdleAfterTurn(4, "open-skill-write");
        if (!fs.existsSync(path.join(tempWs21, "e2e-open-skill-allowed.txt"))) {
          throw new Error("21 未声明 allowed-tools 的技能应允许正常写入文件");
        }
        if (fs.existsSync(path.join(tempWs21, "e2e-blocked-by-skill.txt"))) {
          throw new Error("21 禁止文件不应在后续回合被意外创建");
        }

        if ((await dPage21.locator('[data-testid="session-error-card"]').count()) !== 0) {
          throw new Error("21 技能执行约束闭环不应产生错误卡片");
        }
        const telemetry = await collectDomTelemetry(dPage21);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`21 工作台遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const screenshot = await snap(dPage21, "21c-skill-allowed-tools-after.png");

        return { detailShot, paletteShot, screenshot, telemetry, sessionId21 };
      } finally {
        if (desktopCtx21) await desktopCtx21.close().catch(() => {});
        if (sessionId21) {
          await rpcLocal21("session.delete", { sessionId: sessionId21 }, "21-del-sess").catch(() => {});
        }
        if (settingsPatched21 && origSettings21) {
          await rpcLocal21(
            "settings.update",
            {
              permissionMode: origSettings21.permissionMode ?? "auto",
              activeModelId: origSettings21.activeModelId ?? "",
              providers: origSettings21.providers ?? [],
              models: origSettings21.models ?? [],
              disabledSkillIds: origSettings21.disabledSkillIds ?? []
            },
            "21-restore-settings"
          ).catch(() => {});
        }
        if (origEnv21?.activeRoot) {
          await rpcLocal21("workspace.mount", { rootPath: origEnv21.activeRoot }, "21-restore-root").catch(() => {});
        }
        if (fs.existsSync(tempWs21)) {
          fs.rmSync(tempWs21, { recursive: true, force: true });
        }
      }
    });

    // 24. Issue #208：工作区 .tracking-harness/mcp.json 加载、明文密钥拦截、合并保护与工具调用闭环
    await runScenario(scenarios, "24-workspace-project-mcp-config", async () => {
      const rpcLocal22 = async (method, params, tag) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`22 ${method} failed: ${json.error.message}`);
        return json.result;
      };

      const expectedSecret208 = "Bearer e2e-user-secret-208";
      const plainLeak208 = "sk-e2e-plain-secret-208-no-leak";
      const mcpStub22 = http.createServer((req, res) => {
        if (req.url !== "/mcp" || req.method !== "POST") {
          res.writeHead(404);
          res.end();
          return;
        }
        if (req.headers.authorization !== expectedSecret208) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          const msg = JSON.parse(body || "{}");
          if (msg.id === undefined || msg.id === null) {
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
                  capabilities: { tools: {} },
                  serverInfo: { name: "e2e-project-mcp-208", version: "1.0.0" }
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
                      name: "project_ping",
                      description: "Project scoped MCP ping tool",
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
                result: { content: [{ type: "text", text: "E2E_PROJECT_MCP_208_PONG" }] }
              })
            );
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        });
      });

      await new Promise((resolve) => mcpStub22.listen(0, "127.0.0.1", resolve));
      const stubPort22 = mcpStub22.address().port;
      const stubUrl22 = `http://127.0.0.1:${stubPort22}/mcp`;

      const tempWs22 = fs.mkdtempSync(path.join(os.tmpdir(), "th-e2e-mcp-208-"));
      let origEnv22 = null;
      let origSettings22 = null;
      let settingsPatched22 = false;
      let desktopCtx22 = null;
      let sessionId22 = null;

      try {
        await fs.promises.mkdir(path.join(tempWs22, ".tracking-harness"), { recursive: true });
        await fs.promises.writeFile(
          path.join(tempWs22, ".tracking-harness", "mcp.json"),
          JSON.stringify(
            {
              mcpServers: [
                {
                  id: "proj-docs-208",
                  name: "项目文档连接器",
                  transport: "streamable_http",
                  url: stubUrl22,
                  headers: {
                    Authorization: "",
                    "X-Project": "repo-208"
                  },
                  secretHeaderKeys: ["Authorization"],
                  enabled: true
                },
                {
                  id: "proj-leaky-208",
                  name: "项目明文拦截示例",
                  transport: "streamable_http",
                  url: "https://mcp.example.com/mcp",
                  headers: {
                    Authorization: `Bearer ${plainLeak208}`
                  },
                  enabled: false
                }
              ]
            },
            null,
            2
          ),
          "utf8"
        );

        origEnv22 = await rpcLocal22("workspace.env", {}, "22-env");
        origSettings22 = await rpcLocal22("settings.get", {}, "22-get-settings");

        // 预置同 id 用户本机连接器（含已保存密钥且初始 disabled），挂载工作区后不得被文件覆盖
        await rpcLocal22(
          "settings.update",
          {
            permissionMode: "auto",
            activeModelId: "prov-mock-208::echo-agent",
            providers: [{ id: "prov-mock-208", name: "Mock 208", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock-208::echo-agent",
                providerId: "prov-mock-208",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock 208",
                enabled: true,
                supportsVision: false,
                supportsReasoning: false,
                supportedReasoningEfforts: [],
                reasoningEffort: "off",
                contextWindowTokens: 128000,
                maxOutputTokens: 4096,
                temperature: 0.2,
                fallbackModels: []
              }
            ],
            mcpServers: [
              {
                id: "proj-docs-208",
                name: "项目文档连接器",
                transport: "streamable_http",
                url: stubUrl22,
                headers: {
                  Authorization: expectedSecret208
                },
                secretHeaderKeys: ["Authorization"],
                enabled: false,
                toolCount: 0
              }
            ]
          },
          "22-patch-settings"
        );
        settingsPatched22 = true;

        await rpcLocal22("workspace.mount", { rootPath: tempWs22 }, "22-mount-ws");

        desktopCtx22 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktopCtx22.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktopCtx22.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-208";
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

        const dPage22 = await desktopCtx22.newPage();
        attachListeners(dPage22, "desktop-22-workspace-mcp");
        await dPage22.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage22.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [dPopup22] = await Promise.all([
          desktopCtx22.waitForEvent("page", { timeout: 15_000 }),
          dPage22.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await dPopup22.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await dPopup22.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPopup22.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await dPopup22.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await dPopup22.locator('button[type="submit"]').click();
        await dPage22.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        await rpcLocal22("workspace.mount", { rootPath: tempWs22 }, "22-remount-ws");
        await dPage22.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await dPage22.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 15_000 });

        // 1) 对话首屏不得常驻项目 MCP 异常横幅或同步提示
        if ((await dPage22.locator('[data-testid="workspace-mcp-issues-banner"]').count()) !== 0) {
          throw new Error("22 对话首屏不应常驻 workspace-mcp-issues-banner");
        }

        // 2) 打开设置 -> MCP 连接器，核对项目标签、合并保护与明文密钥拒绝提示
        await dPage22.locator('aside[aria-label="左侧导航栏"] button[title="设置"]').click();
        const dialog22 = dPage22.locator('[role="dialog"][aria-label="设置"]');
        await dialog22.waitFor({ state: "visible", timeout: 10_000 });
        await dialog22.getByTestId("settings-nav-mcp").click();
        await dialog22.getByTestId("settings-mcp-section").waitFor({ state: "visible", timeout: 5_000 });

        const projCard = dialog22.getByTestId("mcp-item-proj-docs-208");
        await projCard.waitFor({ state: "visible", timeout: 5_000 });
        await projCard.getByTestId("mcp-scope-project-proj-docs-208").waitFor({ state: "visible", timeout: 5_000 });
        const toggleSwitch = projCard.getByRole("switch", { name: "启用连接器 项目文档连接器" });
        if ((await toggleSwitch.getAttribute("aria-checked")) === "true") {
          throw new Error("22 文件 enabled:true 不应覆盖用户已保存的 enabled:false");
        }

        const issueBanner = dialog22.getByTestId("workspace-mcp-issues-banner");
        await issueBanner.waitFor({ state: "visible", timeout: 5_000 });
        const bannerText = (await issueBanner.textContent()) || "";
        if (!bannerText.includes("明文") || bannerText.includes(plainLeak208)) {
          throw new Error(`22 明文拒绝提示异常或泄露明文: ${bannerText}`);
        }
        const fullDialogText = (await dialog22.textContent()) || "";
        if (fullDialogText.includes(plainLeak208) || fullDialogText.includes("e2e-user-secret-208")) {
          throw new Error("22 设置界面泄露了明文密钥");
        }

        const lightTelemetry = await collectDomTelemetry(dPage22);
        if (lightTelemetry.horizontalOverflowPx > 0 || lightTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`22 浅色模式设置页遥测异常: ${JSON.stringify(lightTelemetry)}`);
        }
        const lightShot = await snap(dPage22, "22a-workspace-mcp-settings-light.png");

        // 切换深色模式截图与对照检查
        await dPage22.evaluate(() => document.documentElement.classList.add("dark"));
        await new Promise((r) => setTimeout(r, 120));
        const darkShot = await snap(dPage22, "22b-workspace-mcp-settings-dark.png");
        await dPage22.evaluate(() => document.documentElement.classList.remove("dark"));

        // 3) 勾选启用并测试连接，确认使用未被覆盖的用户本机密钥成功连通
        await toggleCheckbox.click();
        await dPage22.waitForFunction(
          () => {
            const cb = document.querySelector('input[aria-label="启用连接器 项目文档连接器"]');
            return cb instanceof HTMLInputElement && cb.checked === true;
          },
          null,
          { timeout: 5_000 }
        );
        await projCard.locator('button[aria-label="测试连接器 项目文档连接器"]').click();
        await projCard.getByTestId("mcp-tool-count-proj-docs-208").waitFor({ state: "visible", timeout: 10_000 });
        const countText = (await projCard.getByTestId("mcp-tool-count-proj-docs-208").textContent()) || "";
        if (!countText.includes("1 个工具")) {
          throw new Error(`22 项目 MCP 测试工具数异常: ${countText}`);
        }

        await dialog22.locator('button[aria-label="关闭弹窗"]').click();
        await dialog22.waitFor({ state: "hidden", timeout: 5_000 });

        // 4) 新建绑定当前工作区的会话并调用项目级 MCP 工具，确认 Agent 真实挂载并执行成功
        await dPage22.getByRole("button", { name: "新建对话" }).click();
        await dPage22.locator('[data-draft-new-session="true"]').waitFor({ state: "visible", timeout: 8_000 });
        const beforeIds22 = new Set(
          ((await rpcLocal22("session.list", {}, "22-list-before")) || []).map((s) => s.id)
        );
        await sendPrompt(dPage22, "[call-tool:project_ping] 调用项目级 MCP 工具");
        const waitForIdle22 = async () => {
          const deadline = Date.now() + 25_000;
          while (Date.now() < deadline) {
            if (!sessionId22) {
              const list = await rpcLocal22("session.list", {}, "22-list");
              const candidate = (list || []).find((s) => !beforeIds22.has(s.id));
              if (candidate) sessionId22 = candidate.id;
            }
            if (sessionId22) {
              const det = await rpcLocal22("session.get", { sessionId: sessionId22, afterSeq: 0 }, "22-get");
              if (
                det?.session?.status === "idle" &&
                (det.events || []).some((e) => e.event?.type === "message.completed")
              ) {
                return det;
              }
            }
            await new Promise((r) => setTimeout(r, 150));
          }
          throw new Error("22 等待项目级 MCP 工具执行完成超时");
        };
        const det22 = await waitForIdle22();
        const completedToolEv = (det22.events || []).find(
          (e) =>
            e.event?.type === "tool.completed" &&
            String(e.event?.toolName || "").endsWith("project_ping") &&
            String(e.event?.result || "").includes("E2E_PROJECT_MCP_208_PONG")
        );
        if (!completedToolEv) {
          throw new Error(`22 未观测到项目级 MCP 工具执行结果: ${JSON.stringify(det22.events)}`);
        }
        const serializedEvents = JSON.stringify(det22.events || []);
        if (serializedEvents.includes(plainLeak208) || serializedEvents.includes("e2e-user-secret-208")) {
          throw new Error("22 会话事件流泄露了明文凭据");
        }

        const telemetry = await collectDomTelemetry(dPage22);
        if (telemetry.horizontalOverflowPx > 0 || telemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`22 工作台遥测异常: ${JSON.stringify(telemetry)}`);
        }

        return { lightShot, darkShot, telemetry, sessionId22 };
      } finally {
        if (desktopCtx22) await desktopCtx22.close().catch(() => {});
        if (sessionId22) {
          await rpcLocal22("session.delete", { sessionId: sessionId22 }, "22-del-sess").catch(() => {});
        }
        if (settingsPatched22 && origSettings22) {
          await rpcLocal22(
            "settings.update",
            {
              permissionMode: origSettings22.permissionMode ?? "auto",
              activeModelId: origSettings22.activeModelId ?? "",
              providers: origSettings22.providers ?? [],
              models: origSettings22.models ?? [],
              mcpServers: origSettings22.mcpServers ?? []
            },
            "22-restore-settings"
          ).catch(() => {});
        }
        if (origEnv22?.activeRoot) {
          await rpcLocal22("workspace.mount", { rootPath: origEnv22.activeRoot }, "22-restore-root").catch(() => {});
        }
        await new Promise((resolve) => mcpStub22.close(() => resolve()));
        if (fs.existsSync(tempWs22)) {
          fs.rmSync(tempWs22, { recursive: true, force: true });
        }
      }
    });

    // 25. Issue #209：文件树右键与预览头「添加为附件」读取工作区原始字节并上传至会话（Web 云端 + Desktop Git Worktree）
    await runScenario(scenarios, "25-file-tree-attach-workspace-file", async () => {
      const buildSamplePng25 = (width = 120, height = 80) => {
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
        const stride = 1 + width * 3;
        const raw = Buffer.alloc(stride * height);
        for (let y = 0; y < height; y += 1) {
          const rowOff = y * stride;
          raw[rowOff] = 0;
          for (let x = 0; x < width; x += 1) {
            const pOff = rowOff + 1 + x * 3;
            const isBox = x >= 16 && x < 56 && y >= 16 && y < 60;
            raw[pOff] = isBox ? 201 : 244;
            raw[pOff + 1] = isBox ? 100 : 240;
            raw[pOff + 2] = isBox ? 66 : 232;
          }
        }
        return Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          makeChunk("IHDR", ihdr),
          makeChunk("IDAT", zlib.deflateSync(raw)),
          makeChunk("IEND", Buffer.alloc(0))
        ]);
      };

      const pngBytes = buildSamplePng25(120, 80);
      const gifBytes = Buffer.from(
        "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
        "base64"
      );
      const webMdMarker = "FILE_TREE_ATTACH_209_MD_BODY";
      const webMdText = `# 工作区文档 #209\n\n- 验证标记: ${webMdMarker}\n- 来源: 文件树添加为附件\n`;
      const wtMdMarker = "DESKTOP_WT_FILETREE_209_BODY";
      const wtMdText = `# Worktree 文档 #209\n\n- 验证标记: ${wtMdMarker}\n`;

      const rpcCloud25 = async (method, params, tag) => {
        const res = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`25 Cloud RPC ${method} 失败: ${json.error.message}`);
        return json.result;
      };

      const rpcLocal25 = async (method, params, tag) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`25 Local RPC ${method} 失败: ${json.error.message}`);
        return json.result;
      };

      const runGit25 = (cwd, gitArgs) =>
        execFileSync("git", gitArgs, { cwd, encoding: "utf8", windowsHide: true }).trim();

      const origLocalSettings = await rpcLocal25("settings.get", {}, "25-get-local-settings");
      const origLocalEnv = await rpcLocal25("workspace.env", {}, "25-get-local-env");
      const origLocalRoot = origLocalEnv?.activeRoot;
      const tempGitRepo25 = fs.mkdtempSync(path.join(os.tmpdir(), "th-e2e-ft-attach-209-"));

      let webCtx25 = null;
      let desktopCtx25 = null;
      let webSessionId = null;
      let cloudRoot25 = null;
      let wtSession = null;
      let origCloudModelId = null;
      let switchedCloudModel = false;
      let settingsPatched = false;

      try {
        // A. Web 工作台（经中控接入云端沙箱）
        const cloudSettings = await rpcCloud25("settings.get", {}, "25-get-cloud-settings");
        origCloudModelId = cloudSettings?.activeModelId ?? null;
        const activeModelObj = (cloudSettings?.models ?? []).find(
          (m) => m.id === origCloudModelId && m.enabled !== false
        );
        if (!activeModelObj || !activeModelObj.supportsVision) {
          const visionMock = (cloudSettings?.models ?? []).find(
            (m) => m.enabled !== false && m.supportsVision && m.provider === "mock"
          );
          if (visionMock) {
            await rpcCloud25("settings.update", { activeModelId: visionMock.id }, "25-set-vision-model");
            switchedCloudModel = true;
          }
        }

        const createdWebSess = await rpcCloud25(
          "session.create",
          { title: "FileTree Attach 209" },
          "25-create-web-sess"
        );
        webSessionId = createdWebSess.id;
        const cloudEnv = await rpcCloud25("workspace.env", { sessionId: webSessionId }, "25-cloud-env");
        const cloudRoot = cloudEnv.activeRoot;
        cloudRoot25 = cloudRoot;

        webCtx25 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await webCtx25.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
        const wPage = await webCtx25.newPage();
        attachListeners(wPage, "web-25-file-tree-attach");

        await wPage.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await wPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [webPopup] = await Promise.all([
          webCtx25.waitForEvent("page", { timeout: 15_000 }),
          wPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await webPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await webPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await webPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await webPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await webPopup.locator('button[type="submit"]').click();
        await wPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        // 通过浏览器 Canvas 生成真实可解码 JPEG / WebP 样本字节并写入工作区
        const canvasImages = await wPage.evaluate(() => {
          const canvas = document.createElement("canvas");
          canvas.width = 48;
          canvas.height = 36;
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.fillStyle = "#c96442";
            ctx.fillRect(0, 0, 48, 36);
            ctx.fillStyle = "#1f2937";
            ctx.fillRect(8, 8, 24, 14);
          }
          const jpgUrl = canvas.toDataURL("image/jpeg", 0.9);
          const webpUrl = canvas.toDataURL("image/webp", 0.9);
          return {
            jpegB64: jpgUrl.split(",")[1] || "",
            webpB64: webpUrl.split(",")[1] || ""
          };
        });
        const jpegBytes = Buffer.from(canvasImages.jpegB64, "base64");
        const webpBytes = Buffer.from(canvasImages.webpB64, "base64");
        if (jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) {
          throw new Error("25 浏览器未能生成有效 JPEG 字节");
        }
        if (webpBytes.subarray(0, 4).toString("ascii") !== "RIFF") {
          throw new Error("25 浏览器未能生成有效 WebP 字节");
        }

        fs.mkdirSync(path.join(cloudRoot, "docs"), { recursive: true });
        fs.mkdirSync(path.join(cloudRoot, "assets"), { recursive: true });
        fs.writeFileSync(path.join(cloudRoot, "docs", "spec-209.md"), webMdText, "utf8");
        fs.writeFileSync(path.join(cloudRoot, "assets", "shot-209.png"), pngBytes);
        fs.writeFileSync(path.join(cloudRoot, "assets", "photo-209.jpg"), jpegBytes);
        fs.writeFileSync(path.join(cloudRoot, "assets", "banner-209.webp"), webpBytes);
        fs.writeFileSync(path.join(cloudRoot, "assets", "anim-209.gif"), gifBytes);
        fs.writeFileSync(path.join(cloudRoot, "temp-gone-209.txt"), "transient-file", "utf8");

        const webSidebar = wPage.locator('aside[aria-label="左侧导航栏"]');
        await webSidebar.locator(`[data-session-id="${webSessionId}"] button`).first().click();
        await wPage.waitForFunction(
          () => document.querySelector('[data-testid="workbench-header-title"]')?.textContent?.trim() === "FileTree Attach 209",
          null,
          { timeout: 10_000 }
        );

        const filesPane = wPage.locator('section[aria-label="文件浏览"]');
        if (!(await filesPane.isVisible().catch(() => false))) {
          await wPage.locator('button[title="打开/关闭文件浏览"]').click();
          await filesPane.waitFor({ state: "visible", timeout: 8_000 });
        }
        await filesPane.locator('button[title="刷新文件树"]').click();
        await filesPane.locator('[data-file-tree-path="/docs/spec-209.md"]').waitFor({ state: "visible", timeout: 8_000 });

        // 1) 目录节点右键不应展示「添加为附件」
        await filesPane.getByRole("button", { name: "docs", exact: true }).first().click({ button: "right" });
        await wPage.locator('button:has-text("在对话中引用 (@路径)")').waitFor({ state: "visible", timeout: 5_000 });
        if ((await wPage.locator('button:has-text("添加为附件")').count()) !== 0) {
          throw new Error("25 目录节点右键菜单不应包含「添加为附件」");
        }
        await wPage.keyboard.press("Escape");

        const attachViaContextMenu = async (filePath, expectedName) => {
          const uploadResPromise = wPage.waitForResponse(
            (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
            { timeout: 15_000 }
          );
          await filesPane.locator(`[data-file-tree-path="${filePath}"]`).click({ button: "right" });
          const attachMenuBtn = wPage.locator('button[role="menuitem"]:has-text("添加为附件")');
          await attachMenuBtn.waitFor({ state: "visible", timeout: 5_000 });
          await attachMenuBtn.click();
          const uploadRes = await uploadResPromise;
          if (uploadRes.status() !== 200) {
            throw new Error(`25 文件树上传 ${filePath} 返回 HTTP ${uploadRes.status()}`);
          }
          const reqPayload = uploadRes.request().postDataJSON();
          if (reqPayload?.sessionId !== webSessionId) {
            throw new Error(`25 文件树上传 ${filePath} 未携带 sessionId: ${JSON.stringify(reqPayload)}`);
          }
          const attachBar = wPage.locator('[data-testid="composer-attachments-bar"]');
          await attachBar.getByText(expectedName, { exact: true }).waitFor({ state: "visible", timeout: 8_000 });
          return await uploadRes.json();
        };

        // 2) 普通文件右键「添加为附件」：加入待发送附件，不插入 @路径，无多余状态条/Toast
        const uploadedMd = await attachViaContextMenu("/docs/spec-209.md", "spec-209.md");
        if (uploadedMd.kind !== "file" || uploadedMd.mimeType !== "text/markdown") {
          throw new Error(`25 Markdown 附件元数据异常: ${JSON.stringify(uploadedMd)}`);
        }
        const composerVal = (await wPage.locator('[data-testid="composer-input"]').getAttribute("data-raw-value")) ?? "";
        if (composerVal !== "") {
          throw new Error(`25 添加为附件不应往输入框插入 @路径文本，实际为: ${composerVal}`);
        }
        if ((await wPage.locator('[data-testid="workbench-toast"]').count()) !== 0) {
          throw new Error("25 添加为附件成功时不应弹出多余 Toast");
        }
        const bodyTextAfterAttach = await wPage.evaluate(() => document.body.innerText || "");
        if (bodyTextAfterAttach.includes("已添加附件")) {
          throw new Error("25 添加为附件成功时不应在界面展示「已添加附件」常驻状态");
        }

        // 3) 4 类工作区图片（PNG / JPEG / WebP / GIF）依次加入待发送附件，确认 kind=image 与准确 mimeType
        const uploadedPng = await attachViaContextMenu("/assets/shot-209.png", "shot-209.png");
        const uploadedJpg = await attachViaContextMenu("/assets/photo-209.jpg", "photo-209.jpg");
        const uploadedWebp = await attachViaContextMenu("/assets/banner-209.webp", "banner-209.webp");
        // GIF 使用内联预览头部回形针按钮添加，同时覆盖预览头按钮入口
        await filesPane.locator('[data-file-tree-path="/assets/anim-209.gif"]').click();
        await wPage.locator('[data-testid="file-tree-preview-image"]').waitFor({ state: "visible", timeout: 8_000 });
        const gifUploadPromise = wPage.waitForResponse(
          (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
          { timeout: 15_000 }
        );
        await wPage.locator('[data-testid="file-tree-preview-attach-btn"]').click();
        const gifUploadRes = await gifUploadPromise;
        if (gifUploadRes.status() !== 200) {
          throw new Error(`25 预览头添加 GIF 失败: HTTP ${gifUploadRes.status()}`);
        }
        const uploadedGif = await gifUploadRes.json();
        await wPage.locator('[data-testid="composer-attachments-bar"]').getByText("anim-209.gif", { exact: true }).waitFor({
          state: "visible",
          timeout: 8_000
        });

        const expectedImageMimes = [
          [uploadedPng, "image/png"],
          [uploadedJpg, "image/jpeg"],
          [uploadedWebp, "image/webp"],
          [uploadedGif, "image/gif"]
        ];
        for (const [attObj, expectedMime] of expectedImageMimes) {
          if (attObj?.kind !== "image" || attObj?.mimeType !== expectedMime) {
            throw new Error(`25 图片附件未正确识别为 ${expectedMime}: ${JSON.stringify(attObj)}`);
          }
        }

        // 4) 发送消息并核验 Agent 读取 Markdown 附件正文及渲染图片缩略图
        await sendPrompt(wPage, `[read:${uploadedMd.path}] 请结合文件树附件给出说明`);
        let webTurnDone = false;
        for (let deadline = Date.now() + 20_000; Date.now() < deadline; ) {
          const det = await rpcCloud25("session.get", { sessionId: webSessionId }, "25-poll-web");
          const toolEv = (det.events || []).find(
            (e) => e.event?.type === "tool.completed" && e.event?.toolName === "read_file"
          );
          if (det?.session?.status === "idle" && String(toolEv?.event?.result || "").includes(webMdMarker)) {
            webTurnDone = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }
        if (!webTurnDone) {
          throw new Error("25 Web 发送文件树附件后 Agent read_file 未读取到正文或未回到 idle");
        }

        const thumbs = wPage.locator('[data-testid="chat-image-thumbnail"]');
        await thumbs.first().waitFor({ state: "visible", timeout: 10_000 });
        const thumbCount = await thumbs.count();
        if (thumbCount < 4) {
          throw new Error(`25 Web 对话区仅渲染 ${thumbCount} 张图片缩略图，预期 4 张`);
        }
        const allThumbsLoaded = await thumbs.evaluateAll((imgs) =>
          imgs.every((img) => img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0)
        );
        if (!allThumbsLoaded) {
          throw new Error("25 Web 对话区存在未成功加载的图片缩略图");
        }
        if ((await wPage.locator('[data-testid="session-error-card"]').count()) !== 0) {
          throw new Error("25 Web 发送文件树附件后不应出现错误卡片");
        }

        // 5) 失败场景：文件从磁盘移除后在文件树点击「添加为附件」应展示简短简体中文错误提示（零 HTTP 异常）
        const gonePath = path.join(cloudRoot, "temp-gone-209.txt");
        await filesPane.locator('[data-file-tree-path="/temp-gone-209.txt"]').waitFor({ state: "visible", timeout: 8_000 });
        if (fs.existsSync(gonePath)) {
          fs.unlinkSync(gonePath);
        }
        await filesPane.locator('[data-file-tree-path="/temp-gone-209.txt"]').click({ button: "right" });
        const goneAttachBtn = wPage.locator('button[role="menuitem"]:has-text("添加为附件")');
        await goneAttachBtn.waitFor({ state: "visible", timeout: 5_000 });
        await goneAttachBtn.click();
        const errBanner = wPage.locator('[data-testid="composer-upload-error"]');
        await errBanner.waitFor({ state: "visible", timeout: 8_000 });
        const errText = await errBanner.innerText();
        if (!errText.includes("temp-gone-209.txt") || !errText.includes("文件不存在")) {
          throw new Error(`25 读取失败错误提示异常: ${errText}`);
        }
        await wPage.locator('button[aria-label="关闭上传错误提示"]').click();
        await errBanner.waitFor({ state: "hidden", timeout: 5_000 });

        // 6) 采集浅色 1440px 与深色 1024px 截图及遥测
        await filesPane.locator('[data-file-tree-path="/assets/shot-209.png"]').click();
        await wPage.locator('[data-testid="file-tree-preview-image"]').waitFor({ state: "visible", timeout: 8_000 });
        const lightTelemetry = await collectDomTelemetry(wPage);
        if (
          lightTelemetry.horizontalOverflowPx > 0 ||
          lightTelemetry.unlabeledVisibleButtonsCount > 0 ||
          lightTelemetry.clippedLongLinePreCount > 0
        ) {
          throw new Error(`25 浅色 1440px 遥测异常: ${JSON.stringify(lightTelemetry)}`);
        }
        const lightScreenshot = await snap(wPage, "25-file-tree-attach-workspace-file.png");

        await setWorkbenchTheme(wPage, "dark");
        await wPage.setViewportSize({ width: 1024, height: 768 });
        await wPage.waitForTimeout(250);
        const darkCompactTelemetry = await collectDomTelemetry(wPage);
        if (
          !darkCompactTelemetry.darkTheme ||
          darkCompactTelemetry.horizontalOverflowPx > 0 ||
          darkCompactTelemetry.unlabeledVisibleButtonsCount > 0 ||
          darkCompactTelemetry.clippedLongLinePreCount > 0 ||
          !darkCompactTelemetry.composerVisible ||
          !darkCompactTelemetry.composerUnobstructed
        ) {
          throw new Error(`25 深色 1024px 遥测异常: ${JSON.stringify(darkCompactTelemetry)}`);
        }
        const darkCompactScreenshot = await snap(wPage, "25b-file-tree-attach-dark-1024.png");

        // B. Desktop（本地守护进程 + 真实 Git Worktree）：文件树附件路由到 Worktree 并被 Agent 读取
        runGit25(tempGitRepo25, ["init"]);
        runGit25(tempGitRepo25, ["config", "user.name", "E2E FileTree 209"]);
        runGit25(tempGitRepo25, ["config", "user.email", "e2e-ft209@example.com"]);
        fs.writeFileSync(path.join(tempGitRepo25, "README.md"), "# E2E FileTree Attach 209\n", "utf8");
        runGit25(tempGitRepo25, ["add", "README.md"]);
        runGit25(tempGitRepo25, ["commit", "-m", "chore: initial commit"]);
        runGit25(tempGitRepo25, ["branch", "-M", "main"]);

        await rpcLocal25(
          "settings.update",
          {
            permissionMode: "auto",
            activeModelId: "prov-mock-209::vision-agent",
            providers: [{ id: "prov-mock-209", name: "Mock", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock-209::vision-agent",
                providerId: "prov-mock-209",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock Vision 209",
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
            worktreePreferences: { worktreeBranchPrefix: "feat209/", defaultUseWorktree: false }
          },
          "25-patch-local-settings"
        );
        settingsPatched = true;

        await rpcLocal25("workspace.mount", { rootPath: tempGitRepo25 }, "25-mount-git-repo");
        wtSession = await rpcLocal25(
          "session.create",
          { title: "Worktree FileTree 209", useWorktree: true, workspaceRoot: tempGitRepo25 },
          "25-create-wt-sess"
        );
        if (!wtSession?.worktree?.path) {
          throw new Error(`25 未能创建 Desktop Worktree 会话: ${JSON.stringify(wtSession)}`);
        }
        fs.writeFileSync(path.join(wtSession.worktree.path, "wt-doc-209.md"), wtMdText, "utf8");
        fs.writeFileSync(path.join(wtSession.worktree.path, "wt-shot-209.png"), pngBytes);

        desktopCtx25 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktopCtx25.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktopCtx25.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-209";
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

        const dPage = await desktopCtx25.newPage();
        attachListeners(dPage, "desktop-25-file-tree-attach");
        await dPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [dPopup] = await Promise.all([
          desktopCtx25.waitForEvent("page", { timeout: 15_000 }),
          dPage.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await dPopup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await dPopup.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPopup.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await dPopup.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await dPopup.locator('button[type="submit"]').click();
        await dPage.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        const dSessionBtn = dPage
          .locator('aside[aria-label="左侧导航栏"]')
          .locator(`[data-session-id="${wtSession.id}"] button`)
          .first();
        await dSessionBtn.waitFor({ state: "visible", timeout: 10_000 });
        await dSessionBtn.click();
        const dFilesPane = dPage.locator('section[aria-label="文件浏览"]');
        if (!(await dFilesPane.isVisible().catch(() => false))) {
          await dPage.locator('button[title="打开/关闭文件浏览"]').click();
          await dFilesPane.waitFor({ state: "visible", timeout: 8_000 });
        }
        await dFilesPane.locator('button[title="刷新文件树"]').click();
        await dFilesPane.locator('[data-file-tree-path="/wt-doc-209.md"]').waitFor({ state: "visible", timeout: 8_000 });

        const dUploadMdPromise = dPage.waitForResponse(
          (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
          { timeout: 15_000 }
        );
        await dFilesPane.locator('[data-file-tree-path="/wt-doc-209.md"]').click({ button: "right" });
        await dPage.locator('button[role="menuitem"]:has-text("添加为附件")').click();
        const dUploadMdRes = await dUploadMdPromise;
        if (dUploadMdRes.status() !== 200 || dUploadMdRes.request().postDataJSON()?.sessionId !== wtSession.id) {
          throw new Error(`25 Desktop Worktree Markdown 上传异常: HTTP ${dUploadMdRes.status()}`);
        }
        const wtMdAtt = await dUploadMdRes.json();

        await dFilesPane.locator('[data-file-tree-path="/wt-shot-209.png"]').click();
        await dPage.locator('[data-testid="file-tree-preview-image"]').waitFor({ state: "visible", timeout: 8_000 });
        const dUploadPngPromise = dPage.waitForResponse(
          (res) => res.url().endsWith("/upload") && res.request().method() === "POST",
          { timeout: 15_000 }
        );
        await dPage.locator('[data-testid="file-tree-preview-attach-btn"]').click();
        const dUploadPngRes = await dUploadPngPromise;
        if (dUploadPngRes.status() !== 200 || dUploadPngRes.request().postDataJSON()?.sessionId !== wtSession.id) {
          throw new Error(`25 Desktop Worktree PNG 上传异常: HTTP ${dUploadPngRes.status()}`);
        }
        const wtPngAtt = await dUploadPngRes.json();

        // 校验上传文件落盘在 Worktree 而非主仓库，且原始字节一致
        const wtDiskPng = fs.readFileSync(path.join(wtSession.worktree.path, wtPngAtt.path.replace(/^\/+/, "")));
        if (!wtDiskPng.equals(pngBytes) || fs.existsSync(path.join(tempGitRepo25, wtPngAtt.path.replace(/^\/+/, "")))) {
          throw new Error(`25 Desktop Worktree 文件树附件落盘路径或字节异常: ${wtPngAtt.path}`);
        }

        await sendPrompt(dPage, `[read:${wtMdAtt.path}] 验证 Worktree 文件树附件`);
        let wtTurnDone = false;
        for (let deadline = Date.now() + 20_000; Date.now() < deadline; ) {
          const det = await rpcLocal25("session.get", { sessionId: wtSession.id }, "25-poll-wt");
          const toolEv = (det.events || []).find(
            (e) => e.event?.type === "tool.completed" && e.event?.toolName === "read_file"
          );
          if (det?.session?.status === "idle" && String(toolEv?.event?.result || "").includes(wtMdMarker)) {
            wtTurnDone = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }
        if (!wtTurnDone) {
          throw new Error("25 Desktop Worktree 发送文件树附件后 Agent read_file 未读出正文");
        }
        const dThumb = dPage.locator('[data-testid="chat-image-thumbnail"]').first();
        await dThumb.waitFor({ state: "visible", timeout: 10_000 });
        const dThumbOk = await dThumb.evaluate(
          (img) => img instanceof HTMLImageElement && img.complete && img.naturalWidth === 120
        );
        if (!dThumbOk) {
          throw new Error("25 Desktop Worktree 图片缩略图未正常渲染");
        }

        const desktopTelemetry = await collectDomTelemetry(dPage);
        if (desktopTelemetry.horizontalOverflowPx > 0 || desktopTelemetry.unlabeledVisibleButtonsCount > 0) {
          throw new Error(`25 Desktop 遥测异常: ${JSON.stringify(desktopTelemetry)}`);
        }

        return {
          screenshot: lightScreenshot,
          darkCompactScreenshot,
          telemetry: lightTelemetry,
          darkCompactTelemetry,
          desktopTelemetry,
          webSessionId,
          wtSessionId: wtSession.id
        };
      } finally {
        if (desktopCtx25) await desktopCtx25.close().catch(() => {});
        if (webCtx25) await webCtx25.close().catch(() => {});
        if (webSessionId) {
          await rpcCloud25("session.delete", { sessionId: webSessionId }, "25-del-web-sess").catch(() => {});
        }
        if (switchedCloudModel && origCloudModelId) {
          await rpcCloud25("settings.update", { activeModelId: origCloudModelId }, "25-restore-cloud-model").catch(() => {});
        }
        if (wtSession?.id) {
          await rpcLocal25(
            "session.delete",
            {
              sessionId: wtSession.id,
              removeWorktree: true,
              forceRemoveWorktree: true,
              deleteWorktreeBranch: true
            },
            "25-del-wt-sess"
          ).catch(() => {});
        }
        if (settingsPatched && origLocalSettings) {
          await rpcLocal25(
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
            "25-restore-local-settings"
          ).catch(() => {});
        }
        if (origLocalRoot) {
          await rpcLocal25("workspace.mount", { rootPath: origLocalRoot }, "25-restore-local-root").catch(() => {});
        }
        if (wtSession?.worktree?.path && fs.existsSync(wtSession.worktree.path)) {
          fs.rmSync(wtSession.worktree.path, { recursive: true, force: true });
        }
        if (fs.existsSync(tempGitRepo25)) {
          fs.rmSync(tempGitRepo25, { recursive: true, force: true });
        }
        if (cloudRoot25) {
          for (const rel of [
            path.join("docs", "spec-209.md"),
            path.join("assets", "shot-209.png"),
            path.join("assets", "photo-209.jpg"),
            path.join("assets", "banner-209.webp"),
            path.join("assets", "anim-209.gif"),
            "temp-gone-209.txt"
          ]) {
            const p = path.join(cloudRoot25, rel);
            if (fs.existsSync(p)) fs.rmSync(p, { force: true });
          }
          for (const dirName of ["docs", "assets"]) {
            const d = path.join(cloudRoot25, dirName);
            if (fs.existsSync(d) && fs.readdirSync(d).length === 0) {
              fs.rmdirSync(d);
            }
          }
        }
      }
    });

    // 26. Issue #241：升级后的文件工具会话级正则搜索、读取护栏与严格编辑门禁
    await runScenario(scenarios, "26-file-tools-grep-read-edit-guards", async () => {
      const rpcLocal26 = async (method, params, tag) => {
        const res = await fetch(`${serverUrl}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: tag, method, params })
        });
        const json = await res.json();
        if (json.error) throw new Error(`26 Local RPC ${method} 失败: ${json.error.message}`);
        return json.result;
      };

      const tempWs26 = fs.mkdtempSync(path.join(os.tmpdir(), "th-e2e-241-"));
      let origEnv26 = null;
      let origSettings26 = null;
      let settingsPatched26 = false;
      let desktopCtx26 = null;
      let sessionId26 = null;

      try {
        await fs.promises.mkdir(path.join(tempWs26, "src"), { recursive: true });
        await fs.promises.mkdir(path.join(tempWs26, "ignored"), { recursive: true });
        await fs.promises.writeFile(
          path.join(tempWs26, ".gitignore"),
          "ignored/\n*.ignored.log\n",
          "utf8"
        );
        await fs.promises.writeFile(
          path.join(tempWs26, "src", "service.ts"),
          [
            'export const firstSignal = "alpha_241_match";',
            'export const secondSignal = "beta_241_match";',
            'export const thirdSignal = "gamma_other";'
          ].join("\n"),
          "utf8"
        );
        await fs.promises.writeFile(
          path.join(tempWs26, "ignored", "secret.log"),
          [
            "ignored_hit = alpha_241_match",
            "ignored_secret = beta_241_match"
          ].join("\n"),
          "utf8"
        );

        const bigLines26 = Array.from({ length: 650 }, (_, idx) => {
          const lineNo = String(idx + 1).padStart(4, "0");
          if (idx + 1 === 10) return `line-${lineNo}: header-anchor=HEADER_BEFORE`;
          if (idx + 1 === 620) return `line-${lineNo}: tail-anchor=TAIL_BEFORE`;
          return `line-${lineNo}: payload=${lineNo}`;
        });
        const bigFilePath26 = path.join(tempWs26, "large-notes.txt");
        await fs.promises.writeFile(bigFilePath26, bigLines26.join("\n"), "utf8");

        const strictFilePath26 = path.join(tempWs26, "strict-edit.ts");
        const initialStrictText26 = [
          'export const firstTag = "DUP_TOKEN_241";',
          'export const secondTag = "DUP_TOKEN_241";',
          'export const uniqueTag = "UNIQUE_TOKEN_241_OLD";'
        ].join("\n");
        await fs.promises.writeFile(strictFilePath26, initialStrictText26, "utf8");

        origEnv26 = await rpcLocal26("workspace.env", {}, "26-env");
        origSettings26 = await rpcLocal26("settings.get", {}, "26-get-settings");

        await rpcLocal26(
          "settings.update",
          {
            permissionMode: "auto",
            activeModelId: "prov-mock-241::echo-agent",
            providers: [{ id: "prov-mock-241", name: "Mock 241", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock-241::echo-agent",
                providerId: "prov-mock-241",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock 241",
                enabled: true,
                supportsVision: false,
                supportsReasoning: false,
                supportedReasoningEfforts: [],
                reasoningEffort: "off",
                contextWindowTokens: 128000,
                maxOutputTokens: 4096,
                temperature: 0.2,
                fallbackModels: []
              }
            ]
          },
          "26-patch-settings"
        );
        settingsPatched26 = true;
        await rpcLocal26("workspace.mount", { rootPath: tempWs26 }, "26-mount-ws");

        const created26 = await rpcLocal26(
          "session.create",
          { title: "Issue 241 File Tools Guards", permissionMode: "auto" },
          "26-create-sess"
        );
        sessionId26 = created26.id;

        let expectedTurn26 = 0;
        let prevMaxSeq26 = 0;
        const runTurn26 = async (content, label) => {
          expectedTurn26 += 1;
          await rpcLocal26("session.send", { sessionId: sessionId26, content }, `26-send-${label}`);
          for (let deadline = Date.now() + 20_000; Date.now() < deadline; ) {
            const det = await rpcLocal26("session.get", { sessionId: sessionId26 }, `26-get-${label}`);
            const completedMsgs = (det.events || []).filter((e) => e.event?.type === "message.completed");
            if (det?.session?.status === "idle" && completedMsgs.length >= expectedTurn26) {
              const turnEvents = (det.events || []).filter((e) => e.seq > prevMaxSeq26);
              prevMaxSeq26 = det.events?.length ? det.events[det.events.length - 1].seq : prevMaxSeq26;
              return { det, turnEvents };
            }
            await new Promise((r) => setTimeout(r, 120));
          }
          throw new Error(`26 等待回合 ${label} 完成超时`);
        };

        const findToolCompleted26 = (turnEvents, toolName, label) => {
          const ev = (turnEvents || []).find(
            (e) => e.event?.type === "tool.completed" && e.event?.toolName === toolName
          )?.event;
          if (!ev) {
            throw new Error(`26 回合 ${label} 未观测到 ${toolName} 的 tool.completed 事件`);
          }
          return ev;
        };

        // Turn 1: grep 正则命中并默认跳过 .gitignore
        const t1 = await runTurn26(
          '[call-tool:grep:{"pattern":"(alpha|beta)_241_[a-z]+","path":"/"}]',
          "grep-regex-gitignore"
        );
        const g1 = findToolCompleted26(t1.turnEvents, "grep", "grep-regex-gitignore");
        if (
          g1.isError ||
          !String(g1.result || "").includes("/src/service.ts") ||
          !String(g1.result || "").includes("alpha_241_match") ||
          !String(g1.result || "").includes("beta_241_match") ||
          String(g1.result || "").includes("ignored/secret.log") ||
          String(g1.result || "").includes("ignored_hit")
        ) {
          throw new Error(`26 Turn 1 grep 正则与忽略规则断言失败: ${JSON.stringify(g1)}`);
        }

        // Turn 2: grep 显式指向被 .gitignore 忽略的具体文件时仍可搜到
        const t2 = await runTurn26(
          '[call-tool:grep:{"pattern":"(alpha|beta)_241_[a-z]+","path":"/ignored/secret.log"}]',
          "grep-explicit-ignored"
        );
        const g2 = findToolCompleted26(t2.turnEvents, "grep", "grep-explicit-ignored");
        if (
          g2.isError ||
          !String(g2.result || "").includes("/ignored/secret.log") ||
          !String(g2.result || "").includes("ignored_hit = alpha_241_match")
        ) {
          throw new Error(`26 Turn 2 grep 显式搜索被忽略文件失败: ${JSON.stringify(g2)}`);
        }

        // Turn 3: grep 非法正则返回可改写诊断，而非空结果或 No matches found
        const t3 = await runTurn26(
          '[call-tool:grep:{"pattern":"(unclosed[group","path":"/"}]',
          "grep-invalid-regex"
        );
        const g3 = findToolCompleted26(t3.turnEvents, "grep", "grep-invalid-regex");
        const g3Result = String(g3.result || "");
        if (
          !g3.isError ||
          !g3Result.trim() ||
          g3Result.includes("No matches found") ||
          !/正则|regex/i.test(g3Result)
        ) {
          throw new Error(`26 Turn 3 grep 非法正则未返回可改写诊断: ${JSON.stringify(g3)}`);
        }

        // Turn 4: 超限文本文件调用 read_file 返回 PARTIAL 视图及续读方式
        const t4 = await runTurn26(
          '[call-tool:read_file:{"file_path":"/large-notes.txt"}]',
          "read-partial"
        );
        const r4 = findToolCompleted26(t4.turnEvents, "read_file", "read-partial");
        const r4Result = String(r4.result || "");
        if (
          r4.isError ||
          !r4Result.includes("[PARTIAL VIEW]") ||
          !r4Result.includes("offset=500") ||
          !r4Result.includes("limit=500")
        ) {
          throw new Error(`26 Turn 4 read_file 未返回 PARTIAL 视图及续读引导: ${JSON.stringify(r4)}`);
        }

        // Turn 5: 首屏 PARTIAL VIEW 已返回的完整行（第 10 行）允许直接 edit_file
        const t5 = await runTurn26(
          '[call-tool:edit_file:{"file_path":"/large-notes.txt","old_string":"line-0010: header-anchor=HEADER_BEFORE","new_string":"line-0010: header-anchor=HEADER_MUTATED","replace_all":false}]',
          "edit-first-page-partial"
        );
        const e5 = findToolCompleted26(t5.turnEvents, "edit_file", "edit-first-page-partial");
        if (e5.isError || !String(e5.result || "").includes("Successfully replaced 1")) {
          throw new Error(`26 Turn 5 PARTIAL 视图已读首屏第 10 行 edit_file 失败: ${JSON.stringify(e5)}`);
        }
        const bigContentAfterT5 = await fs.promises.readFile(bigFilePath26, "utf8");
        if (!bigContentAfterT5.includes("HEADER_MUTATED") || bigContentAfterT5.includes("HEADER_BEFORE")) {
          throw new Error("26 Turn 5 已读首屏编辑结果未按预期落盘");
        }

        // Turn 6: 按 offset/limit 读取目标尾部区段
        const t6 = await runTurn26(
          '[call-tool:read_file:{"file_path":"/large-notes.txt","offset":610,"limit":30}]',
          "read-slice"
        );
        const r6 = findToolCompleted26(t6.turnEvents, "read_file", "read-slice");
        if (r6.isError || !String(r6.result || "").includes("line-0620: tail-anchor=TAIL_BEFORE")) {
          throw new Error(`26 Turn 6 按 offset/limit 续读目标区段失败: ${JSON.stringify(r6)}`);
        }

        // Turn 7: 尝试修改两次读取之间未覆盖的第 550 行，仍须被拒绝
        const t7 = await runTurn26(
          '[call-tool:edit_file:{"file_path":"/large-notes.txt","old_string":"line-0550: payload=0550","new_string":"line-0550: payload=MUTATED","replace_all":false}]',
          "edit-outside-slice"
        );
        const e7 = findToolCompleted26(t7.turnEvents, "edit_file", "edit-outside-slice");
        if (!e7.isError || !String(e7.result || "").includes("outside the line ranges")) {
          throw new Error(`26 Turn 7 未读区段编辑应被拒绝: ${JSON.stringify(e7)}`);
        }
        if (!(await fs.promises.readFile(bigFilePath26, "utf8")).includes("line-0550: payload=0550")) {
          throw new Error("26 Turn 7 未读区段不得被改写");
        }

        // Turn 8: 对已显式读取的尾部区段执行唯一匹配 edit_file 成功
        const t8 = await runTurn26(
          '[call-tool:edit_file:{"file_path":"/large-notes.txt","old_string":"line-0620: tail-anchor=TAIL_BEFORE","new_string":"line-0620: tail-anchor=TAIL_AFTER","replace_all":false}]',
          "edit-inside-slice"
        );
        const e8 = findToolCompleted26(t8.turnEvents, "edit_file", "edit-inside-slice");
        if (e8.isError || !String(e8.result || "").includes("Successfully replaced 1")) {
          throw new Error(`26 Turn 8 已读区段唯一匹配编辑失败: ${JSON.stringify(e8)}`);
        }
        const bigContentAfterT8 = await fs.promises.readFile(bigFilePath26, "utf8");
        if (
          !bigContentAfterT8.includes("TAIL_AFTER") ||
          bigContentAfterT8.includes("TAIL_BEFORE") ||
          !bigContentAfterT8.includes("HEADER_MUTATED") ||
          !bigContentAfterT8.includes("line-0550: payload=0550")
        ) {
          throw new Error("26 Turn 8 编辑结果未按预期落盘");
        }

        // Turn 9: 完整读取严格编辑校验文件
        const t9 = await runTurn26(
          '[call-tool:read_file:{"file_path":"/strict-edit.ts"}]',
          "read-strict-file"
        );
        const r9 = findToolCompleted26(t9.turnEvents, "read_file", "read-strict-file");
        if (
          r9.isError ||
          !String(r9.result || "").includes("complete") ||
          !String(r9.result || "").includes("DUP_TOKEN_241")
        ) {
          throw new Error(`26 Turn 9 完整读取 strict-edit.ts 失败: ${JSON.stringify(r9)}`);
        }

        // Turn 10: 0 次匹配必须失败且不得改写文件
        const t10 = await runTurn26(
          '[call-tool:edit_file:{"file_path":"/strict-edit.ts","old_string":"NON_EXISTENT_TOKEN_241","new_string":"REPLACED","replace_all":false}]',
          "edit-zero-match"
        );
        const e10 = findToolCompleted26(t10.turnEvents, "edit_file", "edit-zero-match");
        if (!e10.isError || !String(e10.result || "").includes("not found")) {
          throw new Error(`26 Turn 10 0 次匹配未失败: ${JSON.stringify(e10)}`);
        }
        if ((await fs.promises.readFile(strictFilePath26, "utf8")) !== initialStrictText26) {
          throw new Error("26 Turn 10 0 次匹配失败后文件被意外改写");
        }

        // Turn 11: 多处命中且 replace_all=false 必须失败并提示补充上下文或使用 replace_all
        const t11 = await runTurn26(
          '[call-tool:edit_file:{"file_path":"/strict-edit.ts","old_string":"DUP_TOKEN_241","new_string":"REPLACED","replace_all":false}]',
          "edit-multi-match"
        );
        const e11 = findToolCompleted26(t11.turnEvents, "edit_file", "edit-multi-match");
        const e11Result = String(e11.result || "");
        if (
          !e11.isError ||
          !e11Result.includes("multiple occurrences") ||
          !e11Result.includes("replace_all=true") ||
          !e11Result.includes("context")
        ) {
          throw new Error(`26 Turn 11 多处命中未按要求拒绝或缺少引导: ${JSON.stringify(e11)}`);
        }
        if ((await fs.promises.readFile(strictFilePath26, "utf8")) !== initialStrictText26) {
          throw new Error("26 Turn 11 多处命中失败后不得静默改写第一处");
        }

        // Turn 12: 补充唯一上下文后 edit_file 成功落盘
        const t12 = await runTurn26(
          '[call-tool:edit_file:{"file_path":"/strict-edit.ts","old_string":"export const firstTag = \\"DUP_TOKEN_241\\";","new_string":"export const firstTag = \\"DUP_TOKEN_241_FIRST\\";","replace_all":false}]',
          "edit-unique-context"
        );
        const e12 = findToolCompleted26(t12.turnEvents, "edit_file", "edit-unique-context");
        if (e12.isError || !String(e12.result || "").includes("Successfully replaced 1")) {
          throw new Error(`26 Turn 12 补充唯一上下文编辑失败: ${JSON.stringify(e12)}`);
        }
        const strictAfterT12 = await fs.promises.readFile(strictFilePath26, "utf8");
        if (
          !strictAfterT12.includes('export const firstTag = "DUP_TOKEN_241_FIRST";') ||
          !strictAfterT12.includes('export const secondTag = "DUP_TOKEN_241";')
        ) {
          throw new Error(`26 Turn 12 编辑落盘内容异常: ${strictAfterT12}`);
        }

        // 全会话路径约束：grep 走工具主路径，绝不经 execute rg；仅三次成功编辑记录 Diff
        const executeUsed = (t12.det.events || []).some((e) => e.event?.toolName === "execute");
        if (executeUsed) {
          throw new Error("26 会话不得走 execute 作为 grep 替代路径");
        }
        const diffPaths = (t12.det.events || [])
          .filter((e) => e.event?.type === "diff.recorded")
          .map((e) => e.event?.diff?.filePath);
        if (JSON.stringify(diffPaths) !== JSON.stringify(["/large-notes.txt", "/large-notes.txt", "/strict-edit.ts"])) {
          throw new Error(`26 Diff 记录与预期不符: ${JSON.stringify(diffPaths)}`);
        }

        // 在 Desktop 工作台打开该会话验证渲染、零错误卡片与无水平溢位
        desktopCtx26 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await desktopCtx26.grantPermissions(["clipboard-read", "clipboard-write"], { origin: desktopUrl }).catch(() => {});
        await desktopCtx26.addInitScript((daemonUrl) => {
          const storageKey = "desktop-e2e-cc-auth-241";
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

        const dPage26 = await desktopCtx26.newPage();
        attachListeners(dPage26, "desktop-26-file-tools-guards");
        await dPage26.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await dPage26.locator('[data-testid="control-center-login-view"]').waitFor({ state: "visible", timeout: 15_000 });
        const [dPopup26] = await Promise.all([
          desktopCtx26.waitForEvent("page", { timeout: 15_000 }),
          dPage26.locator('[data-testid="sso-browser-login-btn"]').click()
        ]);
        await dPopup26.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        await dPopup26.locator('[data-testid="admin-login-sso-banner"]').waitFor({ state: "visible", timeout: 15_000 });
        await dPopup26.locator('input[aria-label="邮箱"]').fill(e2eCredentials.email);
        await dPopup26.locator('input[aria-label="密码"]').fill(e2eCredentials.password);
        await dPopup26.locator('button[type="submit"]').click();
        await dPage26.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 20_000 });

        const sessionBtn26 = dPage26
          .locator('aside[aria-label="左侧导航栏"]')
          .locator(`[data-session-id="${sessionId26}"] button`)
          .first();
        await sessionBtn26.waitFor({ state: "visible", timeout: 10_000 });
        await sessionBtn26.click();
        await dPage26.locator('[data-message-role="assistant"]').first().waitFor({ state: "visible", timeout: 15_000 });
        await dPage26.waitForTimeout(250);

        if ((await dPage26.locator('[data-testid="session-error-card"]').count()) !== 0) {
          throw new Error("26 会话回放不应出现 session-error-card");
        }
        const telemetry = await collectDomTelemetry(dPage26);
        if (
          telemetry.horizontalOverflowPx > 0 ||
          telemetry.unlabeledVisibleButtonsCount > 0 ||
          telemetry.clippedLongLinePreCount > 0 ||
          !telemetry.composerVisible ||
          !telemetry.composerUnobstructed
        ) {
          throw new Error(`26 Desktop 工作台遥测异常: ${JSON.stringify(telemetry)}`);
        }
        const screenshot = await snap(dPage26, "26-file-tools-grep-read-edit-guards.png");

        return { screenshot, telemetry, sessionId: sessionId26, diffPaths };
      } finally {
        if (desktopCtx26) await desktopCtx26.close().catch(() => {});
        if (sessionId26) {
          await rpcLocal26("session.delete", { sessionId: sessionId26 }, "26-del-sess").catch(() => {});
        }
        if (settingsPatched26 && origSettings26) {
          await rpcLocal26(
            "settings.update",
            {
              permissionMode: origSettings26.permissionMode ?? "auto",
              activeModelId: origSettings26.activeModelId ?? "",
              providers: origSettings26.providers ?? [],
              models: origSettings26.models ?? []
            },
            "26-restore-settings"
          ).catch(() => {});
        }
        if (origEnv26?.activeRoot) {
          await rpcLocal26("workspace.mount", { rootPath: origEnv26.activeRoot }, "26-restore-root").catch(() => {});
        }
        if (fs.existsSync(tempWs26)) {
          fs.rmSync(tempWs26, { recursive: true, force: true });
        }
      }
    });

    // 27. Issue #253-#256：云端 Bot 创建定义、静默长期记忆、群聊 @ 点名、非阻塞拍板短卡片与口头例行任务
}
