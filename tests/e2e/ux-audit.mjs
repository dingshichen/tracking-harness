/**
 * 全栈 UX 与交互端到端 Playwright 采集套件主编排器。
 * 按严格依赖顺序调度 Web、Desktop、Admin 与云端 Super-agent 场景模块并汇总遥测报告。
 *
 * @author ding.shichen
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAuditContext, parseArgs } from "./helpers/audit-context.mjs";
import { runWebAuthAndSettingsScenarios } from "./scenarios/01-web-auth-and-settings.mjs";
import { runWebChatAndComposerScenarios } from "./scenarios/02-web-chat-and-composer.mjs";
import { runWebWorkbenchPanelScenarios } from "./scenarios/03-web-workbench-panels.mjs";
import { runWebRoutinesAndBrowserTakeoverScenarios } from "./scenarios/04-web-routines-and-browser-takeover.mjs";
import { runWebCloudSyncAndRemoteControlScenarios } from "./scenarios/05-web-cloud-sync-and-remote-control.mjs";
import { runDesktopShellAndWindowScenarios } from "./scenarios/06-desktop-shell-and-window.mjs";
import { runDesktopLocalCustomizationAndMcpScenarios } from "./scenarios/07-desktop-local-customization-and-mcp.mjs";
import { runDesktopWorktreeAndCacheScenarios } from "./scenarios/08-desktop-worktree-and-cache.mjs";
import { runAdminConsoleAndRbacScenarios } from "./scenarios/09-admin-console-and-rbac.mjs";
import { runCrossDeviceResumeAndTakeoverScenarios } from "./scenarios/10-cross-device-resume-and-takeover.mjs";
import { runAttachmentsAndFilePreviewScenarios } from "./scenarios/11-attachments-and-file-preview.mjs";
import { runSkillsMcpAndFileToolsScenarios } from "./scenarios/12-skills-mcp-and-file-tools.mjs";
import { runCloudBotsCoreAndUnattendedScenarios } from "./scenarios/13-cloud-bots-core-and-unattended.mjs";
import { runSuperagentTasksAndThreadsScenarios } from "./scenarios/14-superagent-tasks-and-threads.mjs";
import {
  runUxBatchFirstScenarios,
  runUxBatchSecondScenarios
} from "./scenarios/15-ux-regression-batches.mjs";
import {
  runImContacts37Scenario,
  runImProfileAndNotificationsScenarios
} from "./scenarios/16-im-contacts-profile-and-notifications.mjs";
import { runPaneExpandLayoutScenarios } from "./scenarios/17-pane-expand-layout.mjs";

const __filename = fileURLToPath(import.meta.url);

export async function main() {
  const args = parseArgs(process.argv.slice(2));
  const ctx = await createAuditContext(args);
  const {
    browser,
    outDir,
    serverUrl,
    scenarios,
    consoleErrors,
    pageErrors,
    failedRequests,
    httpErrors
  } = ctx;

  try {
    await runWebAuthAndSettingsScenarios(ctx);
    await runWebChatAndComposerScenarios(ctx);
    await runWebWorkbenchPanelScenarios(ctx);
    await runWebRoutinesAndBrowserTakeoverScenarios(ctx);
    await runWebCloudSyncAndRemoteControlScenarios(ctx);

    await runDesktopShellAndWindowScenarios(ctx);
    await runDesktopLocalCustomizationAndMcpScenarios(ctx);
    await runDesktopWorktreeAndCacheScenarios(ctx);

    await runAdminConsoleAndRbacScenarios(ctx);

    await runCrossDeviceResumeAndTakeoverScenarios(ctx);
    await runAttachmentsAndFilePreviewScenarios(ctx);
    await runSkillsMcpAndFileToolsScenarios(ctx);
    await runCloudBotsCoreAndUnattendedScenarios(ctx);
    await runSuperagentTasksAndThreadsScenarios(ctx);

    await runUxBatchFirstScenarios(ctx);
    await runImContacts37Scenario(ctx);
    await runUxBatchSecondScenarios(ctx);
    await runImProfileAndNotificationsScenarios(ctx);
    await runPaneExpandLayoutScenarios(ctx);

    // 校验 harness-server /health
    const serverHealthRes = await fetch(`${serverUrl}/health`);
    const serverHealth = serverHealthRes.ok ? await serverHealthRes.json() : { ok: false, status: serverHealthRes.status };

    const failedScenarios = scenarios.filter((s) => !s.ok);
    const uxWarnings = [];
    for (const s of scenarios) {
      const t = s.telemetry || s.loginTelemetry || s.overviewTelemetry;
      if (!t) continue;
      if (t.horizontalOverflowPx > 0) {
        uxWarnings.push(`${s.name}: 检测到水平溢出 ${t.horizontalOverflowPx}px`);
      }
      if (!s.isPortalView) {
        if (t.mainWidthPx > 0 && t.mainWidthPx < 360) {
          uxWarnings.push(`${s.name}: 主工作区宽度过窄 (${t.mainWidthPx}px)`);
        }
        if (!t.conversationVisible || t.conversationWidthPx < 420) {
          uxWarnings.push(`${s.name}: 实际主对话区不可见或宽度不足 (${t.conversationWidthPx}px)`);
        }
        if (!t.composerVisible || !t.composerUnobstructed) {
          uxWarnings.push(`${s.name}: Composer 不可见或被辅助面板遮挡`);
        }
      }
      if (t.unlabeledVisibleButtonsCount > 0) {
        uxWarnings.push(`${s.name}: 存在 ${t.unlabeledVisibleButtonsCount} 个缺少文字/aria-label/title 的可见按钮`);
      }
      if (t.clippedLongLinePreCount > 0) {
        uxWarnings.push(
          `${s.name}: 存在 ${t.clippedLongLinePreCount} 个长行被裁切且无可见横滑的代码块（缺少 .slim-scroll）: ${JSON.stringify(t.clippedLongLinePreSample)}`
        );
      }
    }

    const report = {
      ok:
        failedScenarios.length === 0 &&
        pageErrors.length === 0 &&
        consoleErrors.length === 0 &&
        failedRequests.length === 0 &&
        httpErrors.length === 0,
      timestamp: new Date().toISOString(),
      outDir,
      serverHealth,
      summary: {
        totalScenarios: scenarios.length,
        passedScenarios: scenarios.length - failedScenarios.length,
        failedScenarios: failedScenarios.length,
        consoleErrorsCount: consoleErrors.length,
        pageErrorsCount: pageErrors.length,
        failedRequestsCount: failedRequests.length,
        httpErrorsCount: httpErrors.length,
        uxWarningsCount: uxWarnings.length
      },
      uxWarnings,
      consoleErrors,
      pageErrors,
      failedRequests,
      httpErrors,
      scenarios
    };

    const reportFile = path.join(outDir, "e2e-result.json");
    fs.writeFileSync(reportFile, JSON.stringify(report, null, 2), "utf8");
    console.log(JSON.stringify({ reportFile, ok: report.ok, summary: report.summary, uxWarnings }, null, 2));
    if (!report.ok) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    process.exit(1);
  });
}
