/**
 * E2E 审计套件 CLI 参数解析、依赖加载与共享上下文初始化。
 * @author ding.shichen
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        out[key] = true;
      } else {
        out[key] = next;
        i += 1;
      }
    }
  }
  return out;
}

export function loadPlaywright(repoRoot) {
  const candidates = [
    path.join(repoRoot, "packages", "driver-local", "package.json"),
    path.join(DEFAULT_REPO_ROOT, "packages", "driver-local", "package.json")
  ];
  for (const pkgPath of candidates) {
    if (fs.existsSync(pkgPath)) {
      const req = createRequire(pkgPath);
      return req("playwright");
    }
  }
  throw new Error("无法从 packages/driver-local 加载 playwright 依赖");
}

export function loadWs(repoRoot) {
  const candidates = [
    path.join(repoRoot, "apps", "control-plane", "package.json"),
    path.join(DEFAULT_REPO_ROOT, "apps", "control-plane", "package.json")
  ];
  for (const pkgPath of candidates) {
    if (fs.existsSync(pkgPath)) {
      const req = createRequire(pkgPath);
      const mod = req("ws");
      return mod.WebSocket || mod;
    }
  }
  throw new Error("无法从 apps/control-plane 加载 ws 依赖");
}

export async function runScenario(results, name, fn) {
  const startedAt = Date.now();
  try {
    const detail = await fn();
    results.push({
      name,
      ok: true,
      durationMs: Date.now() - startedAt,
      ...detail
    });
  } catch (err) {
    results.push({
      name,
      ok: false,
      durationMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * 启动 Chromium/Chrome/Edge（显式保留滚动条以便真实采样横向滚动与裁切问题）。
 * @author ding.shichen
 */
export async function launchChromiumSmart(chromium) {
    const noHideScrollbars = { ignoreDefaultArgs: ["--hide-scrollbars"] };
    const attempts = [
      process.env.PLAYWRIGHT_EXECUTABLE_PATH
        ? { headless: true, executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH, ...noHideScrollbars }
        : null,
      { headless: true, ...noHideScrollbars },
      { headless: true, channel: "chrome", ...noHideScrollbars },
      { headless: true, channel: "msedge", ...noHideScrollbars }
    ].filter(Boolean);
    const errors = [];
    for (const opts of attempts) {
      try {
        return await chromium.launch(opts);
      } catch (err) {
        errors.push(`${JSON.stringify(opts)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    throw new Error(`无法启动 Chromium/Chrome/Edge 浏览器:\n${errors.join("\n")}`);
}

/**
 * 创建跨阶段共享的 E2E 审计上下文，承载浏览器句柄、页面、认证状态与遥测收集器。
 * @author ding.shichen
 */
export async function createAuditContext(args) {
  const repoRoot = path.resolve(String(args["repo-root"] || DEFAULT_REPO_ROOT));
  const webUrl = String(args["web-url"] || "http://127.0.0.1:15193");
  const adminUrl = String(args["admin-url"] || "http://127.0.0.1:15195");
  const desktopUrl = String(args["desktop-url"] || "http://127.0.0.1:15194");
  const serverUrl = String(args["server-url"] || "http://127.0.0.1:14390");
  const controlPlaneUrl = String(args["control-plane-url"] || "http://127.0.0.1:14490");
  const outDir = path.resolve(
    String(args["out-dir"] || path.join(repoRoot, ".autopilot-artifacts", "e2e-latest"))
  );
  fs.mkdirSync(outDir, { recursive: true });

  const { chromium } = loadPlaywright(repoRoot);
  const browser = await launchChromiumSmart(chromium);

  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const httpErrors = [];
  const scenarios = [];

  const attachListeners = (page, tag) => {
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push({ tag, text: msg.text() });
      }
    });
    page.on("pageerror", (err) => {
      pageErrors.push({ tag, message: err.message });
    });
    page.on("requestfailed", (req) => {
      const failure = req.failure()?.errorText || "unknown";
      // 忽略页面跳转或关闭导致的 SSE/WS 正常中止
      if (/ERR_ABORTED|NS_BINDING_ABORTED/i.test(failure)) return;
      failedRequests.push({ tag, url: req.url(), method: req.method(), failure });
    });
    page.on("response", (res) => {
      if (res.status() >= 400) {
        httpErrors.push({ tag, url: res.url(), status: res.status() });
      }
    });
  };

  const snap = async (page, filename) => {
    const filePath = path.join(outDir, filename);
    await page.screenshot({ path: filePath, fullPage: false });
    return filePath;
  };

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl }).catch(() => {});
  const page = await context.newPage();
  attachListeners(page, "web");

    const e2eCredentials = {
      orgName: "E2E Organization",
      displayName: "E2E Admin",
      email: "e2e-admin@tracking-harness.dev",
      password: "E2eStr0ngPassword!"
    };
    const e2eAuth = {
      accessToken: "",
      workspaceId: ""
    };

  return {
    args,
    repoRoot,
    webUrl,
    adminUrl,
    desktopUrl,
    serverUrl,
    controlPlaneUrl,
    outDir,
    browser,
    consoleErrors,
    pageErrors,
    failedRequests,
    httpErrors,
    scenarios,
    attachListeners,
    snap,
    context,
    page,
    desktopCtx: null,
    desktopPage: null,
    e2eCredentials,
    e2eAuth
  };
}
