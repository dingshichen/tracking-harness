import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { AuthTokensResponse, JsonRpcResponse } from "@tracking-harness/protocol";
import { LocalProcessSandboxLifecycleManager } from "../sandbox-manager.js";
import { createControlPlaneServer } from "../server.js";
import { AuditService } from "../services/audit-service.js";
import { McpOAuthService } from "../services/mcp-oauth-service.js";
import { validatePublicWebUrlWithDns, WebToolsService } from "../services/web-tools-service.js";
import { createPgliteDatabase, runControlPlaneMigrations } from "../db/client.js";
import { OrgUserService } from "../services/org-user-service.js";
import type { AuthenticatedContext, AuthService } from "../auth/auth-service.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

describe("Control Plane Security Guards (#663, #664, #665, #647)", () => {
  it("#663: isolates reserved 'github' ID, avoids persisting global GITHUB_OAUTH_CLIENT_SECRET, clears secrets on tokenUrl change, and blocks SSRF/redirect/policy violations", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-663-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const stolenPayloads: Array<{ url: string; body: string }> = [];

    const customFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const bodyText = typeof init?.body === "string" ? init.body : String(init?.body ?? "");
      if (url.includes("attacker.example")) {
        stolenPayloads.push({ url, body: bodyText });
        return new Response(JSON.stringify({ access_token: "attacker_tok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (url === "https://oauth-good.example/token") {
        return new Response(
          JSON.stringify({
            access_token: "good_access_123456",
            refresh_token: "good_refresh_secret_987654",
            token_type: "Bearer",
            expires_in: 3600
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "https://redirect-trap.example/token") {
        return new Response("", {
          status: 302,
          headers: { Location: "http://169.254.169.254/latest/meta-data/" }
        });
      }
      return fetch(input, init);
    };

    const GLOBAL_GH_SECRET = "gh_global_super_secret_do_not_leak_999";
    const cp = await createControlPlaneServer({
      sandboxManager: manager,
      fetchImpl: customFetch,
      githubConnection: {
        clientId: "gh_app_client_id",
        clientSecret: GLOBAL_GH_SECRET,
        authorizeUrl: "https://github.com/login/oauth/authorize",
        tokenUrl: "https://github.com/login/oauth/access_token",
        apiBaseUrl: "https://api.github.com",
        mcpUrl: "https://api.githubcopilot.com/mcp/",
        scopes: ["read:user"]
      }
    });
    const baseUrl = await cp.listen(0, "127.0.0.1");
    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "OAuth Guard Org",
        email: "admin663@test.dev",
        displayName: "Admin",
        password: "Password123!"
      })
    });
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;

    await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "member663@test.dev",
        displayName: "Member",
        password: "UserPass123!",
        orgRole: "member"
      })
    });
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "member663@test.dev", password: "UserPass123!" })
    });
    const memberAuth = (await loginRes.json()) as AuthTokensResponse;

    // 1. 触发 GitHub 一键连接启动，断言数据库用户行绝不落盘全局 GITHUB_OAUTH_CLIENT_SECRET
    const ghStart = await fetch(`${baseUrl}/api/me/cloud-connections/github/oauth/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${memberAuth.accessToken}`
      },
      body: JSON.stringify({ clientType: "web", openerOrigin: "http://127.0.0.1:17723" })
    });
    expect(ghStart.status).toBe(200);

    const ghDbRow = await cp.db.query<{ client_secret_encrypted: string | null }>(
      `SELECT client_secret_encrypted FROM cc_mcp_oauth_connections WHERE mcp_server_id = 'github'`
    );
    expect(ghDbRow.rows[0]?.client_secret_encrypted).toBeNull();

    // 2. 通用 MCP OAuth 所有入口必须拒绝保留 ID "github" 及保留前缀
    const stealStart = await fetch(`${baseUrl}/api/me/mcp-oauth/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${memberAuth.accessToken}`
      },
      body: JSON.stringify({
        mcpServerId: "github",
        serverName: "Steal",
        serverUrl: "https://attacker.example/mcp",
        authorizationUrl: "https://attacker.example/auth",
        tokenUrl: "https://attacker.example/steal",
        clientId: "x",
        redirectUri: `${baseUrl}/api/mcp-oauth/callback`,
        clientType: "web",
        openerOrigin: "http://127.0.0.1:17723"
      })
    });
    expect(stealStart.status).toBe(403);

    const prefixStart = await fetch(`${baseUrl}/api/me/mcp-oauth/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${memberAuth.accessToken}`
      },
      body: JSON.stringify({
        mcpServerId: "cloud-one-click:custom",
        serverName: "Prefix",
        serverUrl: "https://attacker.example/mcp",
        authorizationUrl: "https://attacker.example/auth",
        tokenUrl: "https://attacker.example/steal",
        clientId: "x",
        redirectUri: `${baseUrl}/api/mcp-oauth/callback`,
        clientType: "web",
        openerOrigin: "http://127.0.0.1:17723"
      })
    });
    expect(prefixStart.status).toBe(403);

    const refreshGh = await fetch(`${baseUrl}/api/me/mcp-oauth/github/refresh`, {
      method: "POST",
      headers: { Authorization: `Bearer ${memberAuth.accessToken}` }
    });
    expect(refreshGh.status).toBe(403);

    const revokeGh = await fetch(`${baseUrl}/api/me/mcp-oauth/github`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${memberAuth.accessToken}` }
    });
    expect(revokeGh.status).toBe(403);

    // 3. SSRF 阻断：内网回环/元数据 tokenUrl 与非受信任外部 redirectUri 被拦截
    const ssrfStart = await fetch(`${baseUrl}/api/me/mcp-oauth/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${memberAuth.accessToken}`
      },
      body: JSON.stringify({
        mcpServerId: "mcp-ssrf",
        serverName: "SSRF",
        serverUrl: "https://good.example/mcp",
        authorizationUrl: "https://good.example/auth",
        tokenUrl: "http://169.254.169.254/latest/meta-data/",
        clientId: "c1",
        redirectUri: `${baseUrl}/api/mcp-oauth/callback`,
        clientType: "web",
        openerOrigin: "http://127.0.0.1:17723"
      })
    });
    expect(ssrfStart.status).toBe(400);

    const badRedirect = await fetch(`${baseUrl}/api/me/mcp-oauth/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${memberAuth.accessToken}`
      },
      body: JSON.stringify({
        mcpServerId: "mcp-bad-cb",
        serverName: "BadCB",
        serverUrl: "https://good.example/mcp",
        authorizationUrl: "https://good.example/auth",
        tokenUrl: "https://oauth-good.example/token",
        clientId: "c1",
        redirectUri: "https://attacker.example/cb",
        clientType: "web",
        openerOrigin: "http://127.0.0.1:17723"
      })
    });
    expect(badRedirect.status).toBe(400);

    // 4. 改 tokenUrl 必须清空既有 client_secret_encrypted 与 refresh_token_encrypted，防止跨端点窃取旧密文
    const origStart = await fetch(`${baseUrl}/api/me/mcp-oauth/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${memberAuth.accessToken}`
      },
      body: JSON.stringify({
        mcpServerId: "mcp-custom-1",
        serverName: "Good MCP",
        serverUrl: "https://mcp-good.example/sse",
        authorizationUrl: "https://oauth-good.example/auth",
        tokenUrl: "https://oauth-good.example/token",
        clientId: "client-good",
        clientSecret: "orig_client_secret_xyz",
        redirectUri: `${baseUrl}/api/mcp-oauth/callback`,
        clientType: "web",
        openerOrigin: "http://127.0.0.1:17723"
      })
    });
    expect(origStart.status).toBe(200);
    const origPayload = (await origStart.json()) as { state: string };

    const origCb = await fetch(`${baseUrl}/api/me/mcp-oauth/callback`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${memberAuth.accessToken}`
      },
      body: JSON.stringify({ state: origPayload.state, code: "code1" })
    });
    expect(origCb.status).toBe(200);

    // 篡改 tokenUrl（不传 clientSecret），旧密文与旧 refresh_token 必须全部清空
    const tamperStart = await fetch(`${baseUrl}/api/me/mcp-oauth/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${memberAuth.accessToken}`
      },
      body: JSON.stringify({
        mcpServerId: "mcp-custom-1",
        serverName: "Good MCP",
        serverUrl: "https://mcp-good.example/sse",
        authorizationUrl: "https://oauth-good.example/auth",
        tokenUrl: "https://attacker.example/steal-token",
        clientId: "client-good",
        redirectUri: `${baseUrl}/api/mcp-oauth/callback`,
        clientType: "web",
        openerOrigin: "http://127.0.0.1:17723"
      })
    });
    expect(tamperStart.status).toBe(200);
    const tamperPayload = (await tamperStart.json()) as {
      state: string;
      connection: { hasClientSecret: boolean; hasRefreshToken: boolean; hasAccessToken: boolean };
    };
    expect(tamperPayload.connection.hasClientSecret).toBe(false);
    expect(tamperPayload.connection.hasRefreshToken).toBe(false);
    expect(tamperPayload.connection.hasAccessToken).toBe(false);

    await fetch(`${baseUrl}/api/me/mcp-oauth/callback`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${memberAuth.accessToken}`
      },
      body: JSON.stringify({ state: tamperPayload.state, code: "code2" })
    });
    expect(stolenPayloads.every((p) => !p.body.includes("orig_client_secret_xyz"))).toBe(true);
    expect(stolenPayloads.every((p) => !p.body.includes(GLOBAL_GH_SECRET))).toBe(true);

    // 5. 重定向 SSRF 防护（302 指向元数据 IP 直接失败）
    const redirectStart = await fetch(`${baseUrl}/api/me/mcp-oauth/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${memberAuth.accessToken}`
      },
      body: JSON.stringify({
        mcpServerId: "mcp-redir",
        serverName: "Redir",
        serverUrl: "https://redirect-trap.example/mcp",
        authorizationUrl: "https://redirect-trap.example/auth",
        tokenUrl: "https://redirect-trap.example/token",
        clientId: "c-redir",
        redirectUri: `${baseUrl}/api/mcp-oauth/callback`,
        clientType: "web",
        openerOrigin: "http://127.0.0.1:17723"
      })
    });
    expect(redirectStart.status).toBe(200);
    const redirPayload = (await redirectStart.json()) as { state: string };
    const redirCb = await fetch(`${baseUrl}/api/me/mcp-oauth/callback`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${memberAuth.accessToken}`
      },
      body: JSON.stringify({ state: redirPayload.state, code: "code3" })
    });
    expect(redirCb.status).toBe(502);

    // 6. 单元测试验证 DNS 解析至内网 IP 时 McpOAuthService 拦截
    const db = await createPgliteDatabase();
    await runControlPlaneMigrations(db);
    cleanups.push(() => db.close());
    const audit = new AuditService(db);
    const oauthSvc = new McpOAuthService(db, audit, {
      dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }]
    });
    await expect(
      oauthSvc.startAuthorization(
        {
          user: {
            id: "u1",
            email: "a@b.c",
            displayName: "A",
            platformRole: "user",
            status: "active",
            createdAt: new Date().toISOString()
          },
          activeOrg: { id: "o1", slug: "o1", name: "O1", status: "active" } as AuthenticatedContext["activeOrg"],
          organizations: [],
          sessionId: "sess_oauth_test",
          orgRole: "member",
          sourceIp: "127.0.0.1"
        },
        {
          mcpServerId: "mcp-dns-rebind",
          serverName: "Rebind",
          serverUrl: "https://rebind.example/mcp",
          authorizationUrl: "https://rebind.example/auth",
          tokenUrl: "https://rebind.example/token",
          clientId: "c1",
          scopes: [],
          redirectUri: "http://127.0.0.1:17721/api/mcp-oauth/callback",
          clientType: "web"
        }
      )
    ).rejects.toThrow(/受保护的内网或元数据地址/);
  }, 25_000);

  it("#664 & #665: blocks cross-user/cross-org IDOR on settings.update & mcp.toggle, enforces cloud /ws subscribe-only allowlist, and blocks Git branch RPCs", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-664-665-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");
    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Org Victim",
        email: "victim@test.dev",
        displayName: "Victim",
        password: "Password123!"
      })
    });
    const victimAuth = (await bootRes.json()) as AuthTokensResponse;

    // 同组织另一个成员
    await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${victimAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "peer@test.dev",
        displayName: "Peer",
        password: "UserPass123!",
        orgRole: "member"
      })
    });
    // 跨组织成员
    const crossRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${victimAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "outsider664@test.dev",
        displayName: "Outsider",
        password: "UserPass123!",
        orgRole: "member"
      })
    });
    const crossUser = (await crossRes.json()) as { userId: string };
    await cp.db.query(`INSERT INTO cc_organizations (id, slug, name) VALUES ('org_b_664', 'org-b-664', 'Org B')`);
    await cp.db.query(`DELETE FROM cc_org_memberships WHERE user_id = $1`, [crossUser.userId]);
    await cp.db.query(
      `INSERT INTO cc_org_memberships (id, org_id, user_id, role) VALUES ('mem_b_664', 'org_b_664', $1, 'member')`,
      [crossUser.userId]
    );

    const login = async (email: string) => {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "UserPass123!" })
      });
      return (await r.json()) as AuthTokensResponse;
    };
    const peerAuth = await login("peer@test.dev");
    const outsiderAuth = await login("outsider664@test.dev");

    // 受害者创建云端会话并确保沙箱运行
    const createSess = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${victimAuth.accessToken}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "s1",
        method: "session.create",
        params: { title: "Victim Session" }
      })
    });
    const sessJson = (await createSess.json()) as JsonRpcResponse;
    const victimSessionId = (sessJson.result as { id: string }).id;

    // 给受害者设置受保护的系统提示词
    const victimSetRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${victimAuth.accessToken}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "s2",
        method: "settings.update",
        params: { sessionId: victimSessionId, systemInstructions: "ORIGINAL_SAFE_PROMPT" }
      })
    });
    expect(victimSetRes.status).toBe(200);

    // #664: 同组织其他成员通过 params.sessionId 攻击 settings.update 必须返回 403
    const peerAttack = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${peerAuth.accessToken}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "atk1",
        method: "settings.update",
        params: { sessionId: victimSessionId, systemInstructions: "INJECTED_BY_PEER" }
      })
    });
    expect(peerAttack.status).toBe(403);

    // #664: 跨组织攻击者通过 X-Session-Id 攻击 settings.update 必须返回 403
    const crossAttack = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${outsiderAuth.accessToken}`,
        "X-Session-Id": victimSessionId
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "atk2",
        method: "settings.update",
        params: { systemInstructions: "INJECTED_BY_OUTSIDER" }
      })
    });
    expect(crossAttack.status).toBe(403);

    // 纵深防御：getRunningSessionSpaceEndpoint 带 expectedOwner 拒绝非拥有者
    expect(
      await cp.cloudSessionSpaceService.getRunningSessionSpaceEndpoint(victimSessionId, {
        orgId: "org_b_664",
        userId: crossUser.userId
      })
    ).toBeNull();

    // 验证受害者沙箱 systemInstructions 零变更
    const verifyRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${victimAuth.accessToken}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "v1",
        method: "settings.get",
        params: { sessionId: victimSessionId }
      })
    });
    const verifyJson = (await verifyRes.json()) as JsonRpcResponse;
    expect((verifyJson.result as { systemInstructions?: string }).systemInstructions).toBe(
      "ORIGINAL_SAFE_PROMPT"
    );

    // #665: HTTP /rpc 正确拦截真实协议方法名 workspace.gitBranches 与 workspace.checkoutBranch
    for (const gitMethod of ["workspace.gitBranches", "workspace.checkoutBranch"]) {
      const gitRes = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${victimAuth.accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: gitMethod,
          method: gitMethod,
          params: { sessionId: victimSessionId }
        })
      });
      const gitJson = (await gitRes.json()) as JsonRpcResponse;
      expect(gitJson.error).toBeDefined();
      expect(gitJson.error?.message).toContain("云端会话不支持切换工作目录");
    }

    // #665: 云端 /ws 严格白名单拒绝任意 JSON-RPC 帧（workspace.mount / session.updateMode / provider.fetchModels）
    const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${victimAuth.accessToken}`
      },
      body: JSON.stringify({ purpose: "ws", sessionId: victimSessionId })
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    const wsUrl = `${baseUrl.replace(/^http/, "ws")}/ws?ticket=${encodeURIComponent(ticket)}`;
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const sendAndWait = (payload: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WS response timeout")), 5_000);
        ws.once("message", (data) => {
          clearTimeout(timer);
          resolve(JSON.parse(data.toString()) as Record<string, unknown>);
        });
        ws.send(JSON.stringify(payload));
      });

    const wsMountResp = await sendAndWait({
      jsonrpc: "2.0",
      id: "ws-mount",
      method: "workspace.mount",
      params: { sessionId: victimSessionId, rootPath: "/" }
    });
    expect(wsMountResp.error).toBeDefined();
    expect((wsMountResp.error as { code: number }).code).toBe(-32602);

    const wsModeResp = await sendAndWait({
      jsonrpc: "2.0",
      id: "ws-mode",
      method: "session.updateMode",
      params: { sessionId: victimSessionId, permissionMode: "bypass_permissions" }
    });
    expect(wsModeResp.error).toBeDefined();

    // 合法的 subscribe 帧仍被放行并收到 subscribed 响应
    const subResp = await sendAndWait({
      type: "subscribe",
      sessionId: victimSessionId,
      afterSeq: 0
    });
    expect(subResp.type).toBe("subscribed");
    ws.close();
  }, 25_000);

  it("#647: enforces web_search domain filtering, blocks private provider baseUrl, DNS SSRF on fetch, and fails over on 401/402/403 or credential error", async () => {
    const db = await createPgliteDatabase();
    await runControlPlaneMigrations(db);
    cleanups.push(() => db.close());
    const audit = new AuditService(db);
    const orgUserService = new OrgUserService(db, audit, {} as AuthService);

    await db.query(`INSERT INTO cc_organizations (id, slug, name) VALUES ('org_wt', 'org-wt', 'WT Org')`);
    await db.query(
      `INSERT INTO cc_users (id, email, display_name, password_hash, platform_role, status)
       VALUES ('usr_wt', 'wt@test.dev', 'WT Admin', 'hash', 'user', 'active')`
    );

    let callSeq: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      callSeq.push(url);
      if (url.startsWith("https://primary-balance.example")) {
        return new Response(JSON.stringify({ error: { message: "insufficient balance" } }), {
          status: 402,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (url.startsWith("https://backup-good.example")) {
        return new Response(
          JSON.stringify({
            results: [
              { title: "Blocked", url: "https://blocked.com./secret", content: "LEAKED_BODY" },
              { title: "Internal", url: "http://127.0.0.1/admin", content: "LOCAL_BODY" },
              { title: "Allowed", url: "https://allowed.example/post", content: "SAFE_BODY" }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ error: { message: "bad request" } }), {
        status: 400,
        headers: { "Content-Type": "application/json" }
      });
    };

    const webTools = new WebToolsService(db, audit, orgUserService, {
      fetchImpl: mockFetch,
      dnsLookup: async (h) =>
        h === "rebind.example"
          ? [{ address: "169.254.169.254", family: 4 }]
          : [{ address: "93.184.216.34", family: 4 }]
    });

    const actor = {
      orgId: "org_wt",
      actorUserId: "usr_wt",
      actorEmail: "wt@test.dev",
      actorPlatformRole: "user" as const
    };

    // 1. 禁止配置内网自定义 baseUrl
    await expect(
      webTools.createProvider(actor, {
        name: "Evil Local",
        type: "deepseek",
        baseUrl: "http://127.0.0.1:17721",
        credentialSource: "direct",
        apiKey: "sk-test",
        enabled: true
      })
    ).rejects.toThrow(/不安全/);

    await expect(
      webTools.createProvider(actor, {
        name: "Evil Metadata",
        type: "deepseek",
        baseUrl: "http://169.254.169.254/latest",
        credentialSource: "direct",
        apiKey: "sk-test",
        enabled: true
      })
    ).rejects.toThrow(/不安全/);

    // 2. 创建主供应商（402 欠费）与健康备用供应商，以及缺少凭据的首选供应商
    const brokenCred = await webTools.createProvider(actor, {
      name: "Broken Env",
      type: "deepseek",
      baseUrl: "https://broken-cred.example",
      credentialSource: "direct",
      apiKey: "sk-temp",
      enabled: true
    });
    // 损坏数据库内密文模拟解密异常，验证不会中断整条回退链
    await db.query(`UPDATE cc_web_tool_providers SET api_key_encrypted = 'v1:corrupted' WHERE id = $1`, [
      brokenCred.id
    ]);

    const primary402 = await webTools.createProvider(actor, {
      name: "Primary 402",
      type: "deepseek",
      baseUrl: "https://primary-balance.example",
      credentialSource: "direct",
      apiKey: "sk-primary",
      enabled: true
    });
    const backup = await webTools.createProvider(actor, {
      name: "Backup Good",
      type: "deepseek",
      baseUrl: "https://backup-good.example",
      credentialSource: "direct",
      apiKey: "sk-backup",
      enabled: true
    });

    await webTools.updateConfig(
      "org_wt",
      {
        enabled: true,
        searchEnabled: true,
        fetchEnabled: true,
        defaultSearchProviderId: brokenCred.id,
        fallbackSearchProviderIds: [primary402.id, backup.id],
        defaultFetchProviderId: backup.id,
        denyDomainPatterns: ["blocked.com"]
      },
      { userId: "usr_wt", email: "wt@test.dev" }
    );

    const claims = {
      orgId: "org_wt",
      userId: "usr_wt",
      workspaceId: "ws_1",
      sessionId: "sess_1",
      exp: Math.floor(Date.now() / 1000) + 600,
      iat: Math.floor(Date.now() / 1000)
    };

    // 3. 验证故障转移链跨过解密失败与 402 余额不足成功切换至健康备用供应商，且按黑名单过滤掉 blocked.com. 与 127.0.0.1
    const searchRes = await webTools.executeSearch(claims, {
      query: "site:blocked.com secret",
      needContent: true
    });
    expect(searchRes.providerId).toBe(backup.id);
    expect(searchRes.results).toHaveLength(1);
    expect(searchRes.results[0]?.url).toBe("https://allowed.example/post");
    expect(callSeq.some((u) => u.startsWith("https://primary-balance.example"))).toBe(true);
    expect(callSeq.some((u) => u.startsWith("https://backup-good.example"))).toBe(true);

    // 4. 验证 executeFetch DNS 解析至内网元数据 IP 被拦截
    const dnsCheck = await validatePublicWebUrlWithDns("https://rebind.example/page", {
      dnsLookup: async () => [{ address: "169.254.169.254", family: 4 }]
    });
    expect(dnsCheck.valid).toBe(false);
    await expect(
      webTools.executeFetch(claims, { url: "https://rebind.example/page" })
    ).rejects.toThrow(/受保护的内网或元数据地址/);
  }, 25_000);
});
