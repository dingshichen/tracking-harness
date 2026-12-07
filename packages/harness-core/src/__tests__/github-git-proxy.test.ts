import http from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
  buildCloudGitHubMcpServerConfig,
  CLOUD_ONE_CLICK_GITHUB_GIT_BASE_URL_KEY,
  type ManagedRuntimeContext,
  type McpServerConfig
} from "@tracking-harness/protocol";
import {
  buildGitHubProxyEnv,
  GitHubGitProxy,
  HarnessEngine,
  wrapShellDriverWithGitHubProxy
} from "../index.js";
import {
  createInMemoryDriver,
  enableMockProviderAndModel,
  startLocalStreamableMcpStub
} from "./helpers/harness-core-helpers.js";

describe("GitHubGitProxy & local-managed GitHub one-click sharing", () => {
  it("proxies Git Smart HTTP with Basic auth in memory, enforces strict path/redirect guards, reports 401, and revokes on dispose", async () => {
    const secretToken = "gho_git_proxy_secret_token_999";
    let receivedAuth = "";
    let receivedPath = "";
    let upstreamMode: "ok" | "401" | "cross-redirect" = "ok";

    const upstream = http.createServer((req, res) => {
      receivedAuth = String(req.headers.authorization ?? "");
      receivedPath = req.url ?? "";
      if (upstreamMode === "401") {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("Bad credentials");
        return;
      }
      if (upstreamMode === "cross-redirect") {
        res.writeHead(302, { Location: "https://evil.example.com/steal" });
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/x-git-upload-pack-advertisement",
        "Set-Cookie": "secret_cookie=should_be_stripped"
      });
      res.end("001e# service=git-upload-pack\n0000");
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const addr = upstream.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock upstream");
    const upstreamBase = `http://127.0.0.1:${addr.port}`;

    const proxy = new GitHubGitProxy();
    const expiredReasons: string[] = [];
    const route = await proxy.registerRoute({
      resolveAuthHeader: async () => `Bearer ${secretToken}`,
      reportExpired: async (reason) => {
        expiredReasons.push(reason);
      },
      upstreamBaseUrl: upstreamBase
    });

    try {
      // 1) 合法 Git Smart HTTP 请求自动注入 Basic x-access-token:<token> 并剥离 Set-Cookie
      const okRes = await fetch(
        `${route.proxyBaseUrl}/octo-org/private-repo.git/info/refs?service=git-upload-pack`
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("set-cookie")).toBeNull();
      expect(await okRes.text()).toContain("service=git-upload-pack");
      const expectedBasic = `Basic ${Buffer.from(`x-access-token:${secretToken}`, "utf8").toString("base64")}`;
      expect(receivedAuth).toBe(expectedBasic);
      expect(receivedPath).toBe("/octo-org/private-repo.git/info/refs?service=git-upload-pack");

      // 2) 非 Git 路径、路径穿越、非法 service 与非法方法一律拒绝
      const nonGitRes = await fetch(`${route.proxyBaseUrl}/user`);
      expect(nonGitRes.status).toBe(403);
      const traversalRes = await fetch(
        `${route.proxyBaseUrl}/octo-org/..%2fsecret/info/refs?service=git-upload-pack`
      );
      expect(traversalRes.status).toBe(403);
      const badServiceRes = await fetch(
        `${route.proxyBaseUrl}/octo-org/private-repo.git/info/refs?service=arbitrary`
      );
      expect(badServiceRes.status).toBe(403);
      const badMethodRes = await fetch(
        `${route.proxyBaseUrl}/octo-org/private-repo.git/git-upload-pack`,
        { method: "GET" }
      );
      expect(badMethodRes.status).toBe(405);

      // 3) 跨源重定向被拦截，绝不向第三方主机泄露 Authorization
      upstreamMode = "cross-redirect";
      const redirectRes = await fetch(
        `${route.proxyBaseUrl}/octo-org/private-repo.git/info/refs?service=git-upload-pack`
      );
      expect(redirectRes.status).toBe(502);

      // 4) 上游 401 自动触发 reportExpired
      upstreamMode = "401";
      const expiredRes = await fetch(
        `${route.proxyBaseUrl}/octo-org/private-repo.git/info/refs?service=git-upload-pack`
      );
      expect(expiredRes.status).toBe(401);
      expect(expiredReasons.length).toBe(1);

      // 5) 路由注销后立即失效，不留后台句柄
      await route.dispose();
      await expect(
        fetch(`${route.proxyBaseUrl}/octo-org/private-repo.git/info/refs?service=git-upload-pack`)
      ).rejects.toThrow();
    } finally {
      await route.dispose();
      await proxy.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("appends GIT_CONFIG_* without clobbering existing entries or SSH, and redacts GitHub tokens from shell output", async () => {
    const env = buildGitHubProxyEnv(
      "http://127.0.0.1:43210/gh-git/abcdef0123456789abcdef0123456789",
      {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "user.name",
        GIT_CONFIG_VALUE_0: "alice"
      }
    );
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(env.GIT_CONFIG_KEY_1).toBe(
      "url.http://127.0.0.1:43210/gh-git/abcdef0123456789abcdef0123456789/.insteadOf"
    );
    expect(env.GIT_CONFIG_VALUE_1).toBe("https://github.com/");
    expect(Object.values(env).join(" ")).not.toContain("ssh://");

    const capturedChunks: string[] = [];
    let seenEnv: Record<string, string> | undefined;
    const wrapped = wrapShellDriverWithGitHubProxy(
      {
        id: "stub-shell",
        async execute(_cmd, opts) {
          seenEnv = opts?.env;
          opts?.onOutput?.("stdout", "token=ghp_stream_secret_1234567890");
          return {
            output: "leaked gho_output_secret_1234567890 ok",
            exitCode: 0,
            truncated: false
          };
        }
      },
      "http://127.0.0.1:43210/gh-git/abcdef0123456789abcdef0123456789"
    );
    const res = await wrapped.execute("git status", {
      onOutput: (_s, chunk) => capturedChunks.push(chunk)
    });
    expect(seenEnv?.GIT_TERMINAL_PROMPT).toBe("0");
    expect(res.output).not.toContain("gho_output_secret_1234567890");
    expect(capturedChunks.join("")).not.toContain("ghp_stream_secret_1234567890");
  });

  it("merges cloudConnections in Desktop local-managed mode, respects local toggle/custom conflict, and cleans up on disconnect", async () => {
    const ghToken = "ghp_local_desktop_shared_secret_2026";
    const mcpStub = await startLocalStreamableMcpStub(`Bearer ${ghToken}`);
    const resolveCalls: string[] = [];
    const expiredReports: string[] = [];
    let authStatus: "ok" | "expired" = "ok";

    const oauthGateway = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          mcpServerId?: string;
        };
        if (req.url === "/mcp-oauth/resolve") {
          resolveCalls.push(body.mcpServerId ?? "");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              connected: true,
              authorizationHeader: authStatus === "ok" ? `Bearer ${ghToken}` : "Bearer bad-token"
            })
          );
          return;
        }
        if (req.url === "/mcp-oauth/report-expired") {
          expiredReports.push(body.mcpServerId ?? "");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => oauthGateway.listen(0, "127.0.0.1", () => resolve()));
    const gwAddr = oauthGateway.address();
    if (!gwAddr || typeof gwAddr === "string") throw new Error("Failed to bind oauthGateway");
    const gwOrigin = `http://127.0.0.1:${gwAddr.port}`;

    try {
      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({
        driver,
        allowLocalCustomProviders: true
      });
      await enableMockProviderAndModel(engine);

      const buildLocalCtx = (connected: boolean): ManagedRuntimeContext => ({
        managed: true,
        allowLocalCustomProviders: true,
        llmGatewayBaseUrl: `${gwOrigin}/llm`,
        mcpOAuthGatewayBaseUrl: `${gwOrigin}/mcp-oauth`,
        llmToken: "local-exec-jwt",
        models: [],
        cloudConnections: connected
          ? [buildCloudGitHubMcpServerConfig({ url: mcpStub.url, enabled: true, status: "connected" })]
          : [],
        cloudOneClickEndpoints: {
          github: mcpStub.url,
          [CLOUD_ONE_CLICK_GITHUB_GIT_BASE_URL_KEY]: `${gwOrigin}/git`
        }
      });

      // 1) 本地受控模式收到 cloudConnections 后，getSettings 自动暴露 GitHub 一键连接并可直接测试
      engine.setManagedContext(buildLocalCtx(true));
      const settingsWithGh = await engine.getSettings();
      expect(settingsWithGh.mcpServers.some((s) => s.id === "github" && s.enabled)).toBe(true);

      const testOk = await engine.testMcpServer({ id: "github" });
      expect(testOk.ok).toBe(true);
      expect(resolveCalls).toContain("github");

      // 2) 本地模式支持对一键连接执行启停开关
      const toggledOff = await engine.toggleMcpServer("github", false);
      expect(toggledOff.enabled).toBe(false);
      const afterToggle = await engine.getSettings();
      expect(afterToggle.mcpServers.find((s) => s.id === "github")?.enabled).toBe(false);

      // 3) 401 鉴权失败在本地模式同样触发 report-expired
      await engine.toggleMcpServer("github", true);
      authStatus = "expired";
      const testExpired = await engine.testMcpServer({ id: "github" });
      expect(testExpired.ok).toBe(false);
      expect(expiredReports).toContain("github");

      // 4) 中控断开连接（cloudConnections=[]）后，自动清理本地缓存的一键连接条目
      engine.setManagedContext(buildLocalCtx(false));
      const settingsDisconnected = await engine.getSettings();
      expect(settingsDisconnected.mcpServers.some((s) => s.id === "github")).toBe(false);

      // 5) 若用户本地已有自定义 id="github" 连接器，不静默覆盖用户配置
      const customGithub: McpServerConfig = {
        id: "github",
        name: "My Custom Local GitHub",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        enabled: true,
        toolCount: 0
      };
      await engine.updateSettings({ mcpServers: [customGithub] });
      engine.setManagedContext(buildLocalCtx(true));
      const settingsWithConflict = await engine.getSettings();
      const kept = settingsWithConflict.mcpServers.find((s) => s.id === "github");
      expect(kept?.name).toBe("My Custom Local GitHub");
      expect(kept?.transport).toBe("stdio");
    } finally {
      await mcpStub.close();
      await new Promise<void>((resolve) => oauthGateway.close(() => resolve()));
    }
  });
});
