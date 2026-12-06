/**
 * Tracking Harness 单命令全栈自动验证 Runner。
 * 在同一命令生命周期内依次完成：
 * 1. 全仓构建、类型检查、Vitest 9 项目单测（含 apps/admin 与 apps/control-plane）
 * 2. Desktop Tauri Rust cargo check
 * 3. 隔离端口拉起 harness-server / control-plane (PGlite) / apps/web / apps/desktop renderer / apps/admin
 * 4. Control Plane 网关与 Docker 沙箱可用性探针
 * 5. Playwright UX 端到端测试与全状态高清截图采集（含中控管理台与 RBAC）
 * 6. finally 优雅清空全部子进程与临时 SQLite/PGlite/工作区目录，生成 verify-report.json
 *
 * @author ding.shichen
 */

import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildEnhancedEnv, resolveCommand, REPO_ROOT } from "./env-bootstrap.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseArgs(argv) {
  const out = { mode: "full", cwd: REPO_ROOT, skipBuild: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--mode" && argv[i + 1]) {
      out.mode = argv[++i];
    } else if (a === "--cwd" && argv[i + 1]) {
      out.cwd = path.resolve(argv[++i]);
    } else if (a === "--out-dir" && argv[i + 1]) {
      out.outDir = path.resolve(argv[++i]);
    } else if (a === "--skip-build") {
      out.skipBuild = true;
    }
  }
  return out;
}

function runStep(name, cmd, args, { cwd, env, allowFailure = false }) {
  const startedAt = Date.now();
  const isWin = process.platform === "win32";
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: "utf8",
    shell: isWin && /\.(cmd|bat)$/i.test(cmd) || (isWin && cmd === "pnpm"),
    maxBuffer: 20 * 1024 * 1024
  });
  const ok = res.status === 0;
  const outputTail = ((res.stdout || "") + "\n" + (res.stderr || "")).trim().slice(-3000);
  const step = {
    name,
    command: `${cmd} ${args.join(" ")}`,
    ok,
    exitCode: res.status ?? -1,
    durationMs: Date.now() - startedAt,
    outputTail
  };
  if (!ok && !allowFailure) {
    return step;
  }
  return step;
}

/**
 * 异步执行验证步骤，避免阻塞父进程事件循环导致后台服务 stdout/stderr 管道缓冲区写满死锁。
 * @author ding.shichen
 */
function runStepAsync(name, cmd, args, { cwd, env }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const isWin = process.platform === "win32";
    const child = spawn(cmd, args, {
      cwd,
      env,
      shell: (isWin && /\.(cmd|bat)$/i.test(cmd)) || (isWin && cmd === "pnpm"),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let tailBuffer = "";
    const appendChunk = (chunk) => {
      tailBuffer += chunk.toString("utf8");
      if (tailBuffer.length > 6000) {
        tailBuffer = tailBuffer.slice(-3000);
      }
    };
    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);
    child.on("close", (code) => {
      resolve({
        name,
        command: `${cmd} ${args.join(" ")}`,
        ok: code === 0,
        exitCode: code ?? -1,
        durationMs: Date.now() - startedAt,
        outputTail: tailBuffer.trim().slice(-3000)
      });
    });
    child.on("error", (err) => {
      resolve({
        name,
        command: `${cmd} ${args.join(" ")}`,
        ok: false,
        exitCode: -1,
        durationMs: Date.now() - startedAt,
        outputTail: `${tailBuffer}\n${err.message}`.trim().slice(-3000)
      });
    });
  });
}

function killTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    // 忽略已退出进程
  }
}

function assertManagedServicesRunning(children, serviceLogs) {
  const exited = children.find((child) => child.exitCode !== null || child.signalCode !== null);
  if (exited) {
    throw new Error(`全栈服务在 UX 审计前退出: ${JSON.stringify({
      pid: exited.pid,
      exitCode: exited.exitCode,
      signalCode: exited.signalCode,
      serviceLogsTail: Object.fromEntries(Object.entries(serviceLogs).map(([label, logs]) => [label, logs.join("").slice(-4000)]))
    })}`);
  }
}

async function waitForHttp(url, timeoutMs = 25_000, child, logs) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    if (child?.exitCode !== null || child?.signalCode !== null) {
      throw new Error(`服务在就绪前退出 (${url}): ${(logs || []).join("").slice(-4000)}`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.status < 500) {
        return true;
      }
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error(`等待服务就绪超时 (${url}): ${lastErr}`);
}

function resolveViteBin(targetRoot, appRelDir) {
  const candidates = [
    path.join(targetRoot, appRelDir, "node_modules", "vite", "bin", "vite.js"),
    path.join(targetRoot, "node_modules", "vite", "bin", "vite.js"),
    path.join(REPO_ROOT, appRelDir, "node_modules", "vite", "bin", "vite.js")
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`找不到 Vite 入口脚本: ${appRelDir}`);
}

function collectScenarioScreenshots(scenarios) {
  const out = [];
  const seenPaths = new Set();
  for (const s of scenarios || []) {
    if (!s || typeof s !== "object") continue;
    for (const [key, val] of Object.entries(s)) {
      if (typeof val !== "string" || !val.trim()) continue;
      if (key === "screenshot" || /(?:Shot|Screenshot)$/.test(key)) {
        if (seenPaths.has(val)) continue;
        seenPaths.add(val);
        out.push({
          scenario: s.name,
          key,
          ok: Boolean(s.ok),
          path: val
        });
      }
    }
  }
  return out;
}

function checkDockerProbe(env) {
  const dockerBin = resolveCommand("docker", env);
  if (!dockerBin) {
    return { status: "skipped", reason: "docker binary not found" };
  }
  const info = spawnSync(dockerBin, ["info", "--format", "{{.ServerVersion}}"], {
    env,
    encoding: "utf8",
    timeout: 6000
  });
  if (info.status !== 0) {
    return { status: "skipped", reason: "Docker daemon 未运行（日常闭环优雅降级）" };
  }
  const img = spawnSync(dockerBin, ["images", "-q", "tracking-harness/sandbox:latest"], {
    env,
    encoding: "utf8",
    timeout: 6000
  });
  return {
    status: "active",
    serverVersion: (info.stdout || "").trim(),
    sandboxImagePresent: Boolean((img.stdout || "").trim())
  };
}

// 避免 Chromium ERR_UNSAFE_PORT 拦截导致前端资源或页面加载失败
const CHROMIUM_UNSAFE_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080
]);

function bindEphemeralPort(host, forbidden) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, host, () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("无法解析随机分配的监听端口")));
        return;
      }
      if (forbidden.has(addr.port) || CHROMIUM_UNSAFE_PORTS.has(addr.port)) {
        const badPort = addr.port;
        server.close(() => reject(new Error(`ALLOCATED_UNSAFE_OR_DUPLICATE:${badPort}`)));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

function closeServerSocket(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

/**
 * 启动本地 E2E Mock GitHub OAuth / User / MCP 服务，供全栈校验真实完成一键连接闭环而无外网依赖。
 * @author ding.shichen
 */
async function startMockGitHubOAuthServer() {
  const oauthToken = "gho_e2e_mock_oauth_token_379";
  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (parsedUrl.pathname === "/login/oauth/authorize" && req.method === "GET") {
      const redirectUri = parsedUrl.searchParams.get("redirect_uri") || "";
      const state = parsedUrl.searchParams.get("state") || "";
      if (!redirectUri || !state) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Missing redirect_uri or state");
        return;
      }
      const target = new URL(redirectUri);
      target.searchParams.set("code", "e2e_gh_oauth_code_379");
      target.searchParams.set("state", state);
      res.writeHead(302, { Location: target.toString() });
      res.end();
      return;
    }

    if (parsedUrl.pathname === "/login/oauth/access_token" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: oauthToken,
          token_type: "bearer",
          scope: "repo read:org read:user"
        })
      );
      return;
    }

    if (parsedUrl.pathname === "/user" && req.method === "GET") {
      const auth = String(req.headers.authorization ?? "");
      if (auth !== `Bearer ${oauthToken}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Unauthorized" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          login: "octocat-e2e",
          name: "Octocat E2E",
          avatar_url: null
        })
      );
      return;
    }

    if (parsedUrl.pathname === "/mcp" || parsedUrl.pathname === "/mcp/") {
      const auth = String(req.headers.authorization ?? "");
      if (auth !== `Bearer ${oauthToken}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      if (req.method === "GET") {
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }));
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
                capabilities: { tools: {} },
                serverInfo: { name: "mock-github-e2e", version: "1.0.0" }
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
                    name: "github_search_repos",
                    description: "Search GitHub repositories",
                    inputSchema: { type: "object", properties: { q: { type: "string" } } }
                  }
                ]
              }
            })
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      });
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock GitHub OAuth server");
  }
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve()))
  };
}

/**
 * 并发安全地分配 5 个隔离且非 Chromium 禁用的本地可用端口（server/controlPlane/web/desktop/admin）。
 * 先同时占用 5 个监听句柄避免操作系统复分配同一端口，随后统一释放供子服务监听。
 * @author ding.shichen
 */
export async function allocateIsolatedPorts(host = "127.0.0.1") {
  const held = [];
  const used = new Set();
  const keys = ["server", "controlPlane", "web", "desktop", "admin"];
  try {
    for (const key of keys) {
      let bound = null;
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          bound = await bindEphemeralPort(host, used);
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.startsWith("ALLOCATED_UNSAFE_OR_DUPLICATE:")) {
            throw err;
          }
        }
      }
      if (!bound) {
        throw new Error(`为服务 ${key} 分配隔离端口失败`);
      }
      used.add(bound.port);
      held.push([key, bound]);
    }
    return Object.fromEntries(held.map(([k, b]) => [k, b.port]));
  } finally {
    await Promise.all(held.map(([, b]) => closeServerSocket(b.server)));
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const targetRoot = opts.cwd;
  const env = buildEnhancedEnv();

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir =
    opts.outDir || path.join(REPO_ROOT, ".autopilot-artifacts", `run-${timestamp}`);
  fs.mkdirSync(outDir, { recursive: true });

  const steps = [];
  const children = [];
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "th-autopilot-e2e-"));
  const tempWs = path.join(tempRoot, "workspace");
  const tempDb = path.join(tempRoot, "harness.db");
  fs.mkdirSync(tempWs, { recursive: true });
  fs.writeFileSync(
    path.join(tempWs, "README.md"),
    "# E2E Sandbox Workspace\n\nTemporary isolated workspace for Tracking Harness UX verification.\n",
    "utf8"
  );

  // 动态分配 5 个隔离空闲端口，防止多任务并发执行时抢占固定端口
  const ports = await allocateIsolatedPorts("127.0.0.1");

  let e2eReport = null;
  let dockerProbe = null;
  let mockGitHub = null;
  const serviceLogs = { server: [], controlPlane: [], web: [], desktop: [], admin: [] };

  try {
    // 1. 构建、类型检查、单元测试
    if (!opts.skipBuild) {
      steps.push(runStep("pnpm build", "pnpm", ["build"], { cwd: targetRoot, env }));
    }
    steps.push(runStep("pnpm typecheck", "pnpm", ["typecheck"], { cwd: targetRoot, env }));
    steps.push(runStep("pnpm test", "pnpm", ["test"], { cwd: targetRoot, env }));

    // 2. Desktop 原生壳门禁（Tauri cargo check）
    if (opts.mode !== "quick") {
      const supportedPlatform = process.platform === "win32" || process.platform === "darwin";
      const cargoBin = supportedPlatform && resolveCommand("cargo", env);
      if (cargoBin) {
        steps.push(
          runStep(
            "desktop build:tauri (cargo check)",
            "pnpm",
            ["--filter", "@tracking-harness/desktop", "build:tauri"],
            { cwd: targetRoot, env }
          )
        );
      } else {
        steps.push({
          name: "desktop build:tauri (cargo check)",
          ok: true,
          skipped: true,
          reason: supportedPlatform ? "cargo 未在环境中找到" : "原生桌面端仅支持 Windows 和 macOS"
        });
      }
    }

    const coreBuildOk = steps.every((s) => s.ok);
    dockerProbe = checkDockerProbe(env);

    // 只要编译产物存在（即使某个单测失败，qa 模式也继续采集截图以便一次性上报全部问题）
    const daemonEntry = path.join(targetRoot, "packages", "harness-server", "dist", "bin", "daemon.js");
    const gatewayEntry = path.join(targetRoot, "apps", "control-plane", "dist", "bin", "gateway.js");
    const canBootStack = fs.existsSync(daemonEntry) && fs.existsSync(gatewayEntry) && (coreBuildOk || opts.mode === "qa");

    if (canBootStack) {
      mockGitHub = await startMockGitHubOAuthServer();
      const spawnManaged = (label, cmd, args, spawnOpts) => {
        const child = spawn(cmd, args, {
          ...spawnOpts,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true
        });
        const pushLog = (d) => {
          serviceLogs[label].push(d.toString("utf8"));
          if (serviceLogs[label].length > 80) {
            serviceLogs[label].shift();
          }
        };
        child.stdout?.on("data", pushLog);
        child.stderr?.on("data", pushLog);
        children.push(child);
        return child;
      };

      // 拉起隔离端口本地守护进程
      const serverProcess = spawnManaged(
        "server",
        process.execPath,
        [
          daemonEntry,
          "--host",
          "127.0.0.1",
          "--port",
          String(ports.server),
          "--mode",
          "local",
          "--workspace",
          tempWs,
          "--db",
          tempDb
        ],
        {
          cwd: targetRoot,
          env: {
            ...env,
            TH_E2E_LOCAL_API_KEY: "sk-e2e-local-env-104"
          }
        }
      );

      // 拉起隔离端口 Control Plane 网关（PGlite 内存/临时目录库 + local-process 沙箱）
      const controlPlaneProcess = spawnManaged("controlPlane", process.execPath, [gatewayEntry], {
        cwd: targetRoot,
        env: {
          ...env,
          CONTROL_PLANE_HOST: "127.0.0.1",
          CONTROL_PLANE_PORT: String(ports.controlPlane),
          CONTROL_PLANE_DB_MODE: "pglite",
          CONTROL_PLANE_BOT_DECISION_REMINDER_MS: "3000",
          CONTROL_PLANE_PGLITE_DIR: path.join(tempRoot, "control-center-pg"),
          CONTROL_PLANE_JWT_SECRET: "e2e-verify-jwt-secret-must-be-at-least-32-chars",
          CONTROL_PLANE_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          CONTROL_PLANE_PORTAL_URL: `http://127.0.0.1:${ports.admin}`,
          CONTROL_PLANE_ALLOWED_REDIRECT_ORIGINS: `http://127.0.0.1:${ports.web},http://127.0.0.1:${ports.desktop}`,
          GITHUB_OAUTH_CLIENT_ID: "e2e-github-client-379",
          GITHUB_OAUTH_CLIENT_SECRET: "e2e-github-secret-379",
          GITHUB_OAUTH_AUTHORIZE_URL: `${mockGitHub.origin}/login/oauth/authorize`,
          GITHUB_OAUTH_TOKEN_URL: `${mockGitHub.origin}/login/oauth/access_token`,
          GITHUB_API_BASE_URL: mockGitHub.origin,
          GITHUB_MCP_URL: `${mockGitHub.origin}/mcp/`,
          SANDBOX_DATA_ROOT: path.join(tempRoot, "sandbox-volumes"),
          SANDBOX_RUNTIME: "local-process"
        }
      });

      // 拉起 Web Vite
      const webVite = resolveViteBin(targetRoot, path.join("apps", "web"));
      const webProcess = spawnManaged(
        "web",
        process.execPath,
        [webVite, "--host", "127.0.0.1", "--port", String(ports.web), "--strictPort"],
        {
          cwd: path.join(targetRoot, "apps", "web"),
          env: {
            ...env,
            VITE_HARNESS_URL: `http://127.0.0.1:${ports.controlPlane}`,
            VITE_CONTROL_CENTER_URL: `http://127.0.0.1:${ports.controlPlane}`,
            VITE_CONTROL_CENTER_PORTAL_URL: `http://127.0.0.1:${ports.admin}`
          }
        }
      );

      // 拉起 Desktop 渲染器 Vite
      const desktopVite = resolveViteBin(targetRoot, path.join("apps", "desktop"));
      const desktopProcess = spawnManaged(
        "desktop",
        process.execPath,
        [desktopVite, "--host", "127.0.0.1", "--port", String(ports.desktop), "--strictPort"],
        {
          cwd: path.join(targetRoot, "apps", "desktop"),
          env: {
            ...env,
            VITE_HARNESS_URL: `http://127.0.0.1:${ports.server}`,
            VITE_CONTROL_CENTER_URL: `http://127.0.0.1:${ports.controlPlane}`,
            VITE_CONTROL_CENTER_PORTAL_URL: `http://127.0.0.1:${ports.admin}`
          }
        }
      );

      // 拉起 Admin 中控台 Vite
      const adminVite = resolveViteBin(targetRoot, path.join("apps", "admin"));
      const adminProcess = spawnManaged(
        "admin",
        process.execPath,
        [adminVite, "--host", "127.0.0.1", "--port", String(ports.admin), "--strictPort"],
        {
          cwd: path.join(targetRoot, "apps", "admin"),
          env: {
            ...env,
            VITE_CONTROL_CENTER_URL: `http://127.0.0.1:${ports.controlPlane}`
          }
        }
      );

      try {
        await Promise.all([
          waitForHttp(`http://127.0.0.1:${ports.server}/health`, 25_000, serverProcess, serviceLogs.server),
          waitForHttp(`http://127.0.0.1:${ports.controlPlane}/health`, 25_000, controlPlaneProcess, serviceLogs.controlPlane),
          waitForHttp(`http://127.0.0.1:${ports.web}/`, 25_000, webProcess, serviceLogs.web),
          waitForHttp(`http://127.0.0.1:${ports.desktop}/`, 25_000, desktopProcess, serviceLogs.desktop),
          waitForHttp(`http://127.0.0.1:${ports.admin}/`, 25_000, adminProcess, serviceLogs.admin)
        ]);
      } catch (error) {
        console.error(JSON.stringify({
          message: "全栈服务就绪失败",
          error: error instanceof Error ? error.stack : String(error),
          children: children.map((child) => ({ pid: child.pid, exitCode: child.exitCode })),
          serviceLogsTail: Object.fromEntries(Object.entries(serviceLogs).map(([label, logs]) => [label, logs.join("").slice(-4000)]))
        }, null, 2));
        throw error;
      }

      // Windows 下需等待退出事件落实在 ChildProcess 上，再进入耗时 UX 审计。
      await new Promise((resolve) => setTimeout(resolve, 300));
      assertManagedServicesRunning(children, serviceLogs);

      // 运行 Playwright E2E + 截图采集（必须异步运行以持续消费后台子服务 stdout/stderr 管道）
      const auditScript = path.join(targetRoot, "tests", "e2e", "ux-audit.mjs");
      const e2eStep = await runStepAsync(
        "playwright ux-audit",
        process.execPath,
        [
          auditScript,
          "--repo-root",
          targetRoot,
          "--web-url",
          `http://127.0.0.1:${ports.web}`,
          "--admin-url",
          `http://127.0.0.1:${ports.admin}`,
          "--desktop-url",
          `http://127.0.0.1:${ports.desktop}`,
          "--server-url",
          `http://127.0.0.1:${ports.server}`,
          "--control-plane-url",
          `http://127.0.0.1:${ports.controlPlane}`,
          "--out-dir",
          outDir
        ],
        { cwd: targetRoot, env }
      );
      steps.push(e2eStep);

      const e2eJsonPath = path.join(outDir, "e2e-result.json");
      if (fs.existsSync(e2eJsonPath)) {
        e2eReport = JSON.parse(fs.readFileSync(e2eJsonPath, "utf8"));
      }
    }
  } finally {
    for (const child of children) {
      killTree(child);
    }
    if (mockGitHub) {
      await mockGitHub.close().catch(() => {});
    }
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Windows 文件句柄释放延迟可忽略
    }
  }

  const allOk = steps.every((s) => s.ok) && (e2eReport ? e2eReport.ok : true);
  const report = {
    ok: allOk,
    mode: opts.mode,
    targetRoot,
    outDir,
    ports,
    timestamp: new Date().toISOString(),
    dockerProbe,
    steps,
    e2eSummary: e2eReport?.summary ?? null,
    uxWarnings: e2eReport?.uxWarnings ?? [],
    screenshots: collectScenarioScreenshots(e2eReport?.scenarios),
    serviceLogsTail: {
      server: serviceLogs.server.join("").slice(-1000),
      controlPlane: serviceLogs.controlPlane.join("").slice(-1000),
      web: serviceLogs.web.join("").slice(-600),
      desktop: serviceLogs.desktop.join("").slice(-600),
      admin: serviceLogs.admin.join("").slice(-600)
    }
  };

  const reportPath = path.join(outDir, "verify-report.json");
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
  console.log(
    JSON.stringify(
      {
        ok: report.ok,
        reportPath,
        outDir,
        ports,
        dockerProbe,
        steps: steps.map((s) => ({
          name: s.name,
          ok: s.ok,
          durationMs: s.durationMs,
          skipped: s.skipped || false
        })),
        e2eSummary: report.e2eSummary,
        uxWarnings: report.uxWarnings
      },
      null,
      2
    )
  );

  if (!report.ok) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    process.exit(1);
  });
}
