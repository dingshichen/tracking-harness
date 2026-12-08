import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type {
  AuthTokensResponse,
  CloudConnectionSummary,
  ControlModelSummary,
  ControlProviderSummary,
  EffectiveCatalogResponse,
  HarnessSettings,
  JsonRpcResponse,
  ManagedRuntimeContext,
  OrgMcpCatalogItem
} from "@tracking-harness/protocol";
import { createLocalDriver } from "@tracking-harness/driver-local";
import {
  createControlPlaneServer,
  createPgliteDatabase,
  LocalProcessSandboxLifecycleManager,
  runControlPlaneMigrations
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

describe("apps/control-plane MCP catalog/guards, org shares & GitHub OAuth", () => {
  it("#102 支持组织 MCP 目录 AES-256-GCM 加密托管与 RBAC 拦截、云端沙箱策略下发及零密钥泄漏", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-mcp-"));
    const sandboxManager = new LocalProcessSandboxLifecycleManager(path.join(tmpDir, "sandboxes"));

    const cp = await createControlPlaneServer({
      sandboxManager,
      jwtSecret: "test-jwt-secret-must-be-at-least-32-chars",
      encryptionKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 1. 初始化组织管理员，并新建 auditor / member 账号 (@author ding.shichen)
    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "MCP Governance Org",
        email: "admin@mcp.test",
        displayName: "Org Admin",
        password: "AdminPassword123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminTokens = (await bootRes.json()) as AuthTokensResponse;

    await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminTokens.accessToken}`
      },
      body: JSON.stringify({
        email: "auditor@mcp.test",
        displayName: "Auditor",
        password: "UserPass123!",
        orgRole: "auditor"
      })
    });
    await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminTokens.accessToken}`
      },
      body: JSON.stringify({
        email: "member@mcp.test",
        displayName: "Member",
        password: "UserPass123!",
        orgRole: "member"
      })
    });

    const loginAs = async (email: string, password: string) => {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password })
      });
      return (await r.json()) as AuthTokensResponse;
    };
    const auditorTokens = await loginAs("auditor@mcp.test", "UserPass123!");
    const memberTokens = await loginAs("member@mcp.test", "UserPass123!");

    // 2. RBAC 校验：member 全部拦截 403；auditor 仅可读不可写 (@author ding.shichen)
    const memberGetRes = await fetch(`${baseUrl}/api/admin/mcp-catalog`, {
      headers: { Authorization: `Bearer ${memberTokens.accessToken}` }
    });
    expect(memberGetRes.status).toBe(403);

    const memberPostRes = await fetch(`${baseUrl}/api/admin/mcp-catalog`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${memberTokens.accessToken}`
      },
      body: JSON.stringify({ name: "Hack", transport: "stdio", command: "npx" })
    });
    expect(memberPostRes.status).toBe(403);

    const auditorGetRes = await fetch(`${baseUrl}/api/admin/mcp-catalog`, {
      headers: { Authorization: `Bearer ${auditorTokens.accessToken}` }
    });
    expect(auditorGetRes.status).toBe(200);

    const auditorPostRes = await fetch(`${baseUrl}/api/admin/mcp-catalog`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auditorTokens.accessToken}`
      },
      body: JSON.stringify({ name: "Audit Blocked", transport: "stdio", command: "npx" })
    });
    expect(auditorPostRes.status).toBe(403);

    // 3. org_admin 发布含敏感凭据的组织 MCP 目录，验证全链路仅回显掩码且审计日志不含明文 (@author ding.shichen)
    const secretToken = "ghp_control_plane_secret_987654321";
    const secretAuth = "Bearer org_remote_secret_abcdef";
    const createStdioRes = await fetch(`${baseUrl}/api/admin/mcp-catalog`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminTokens.accessToken}`
      },
      body: JSON.stringify({
        name: "Enterprise GitHub MCP",
        description: "Org GitHub integration",
        category: "developer",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: {
          GITHUB_PERSONAL_ACCESS_TOKEN: secretToken,
          GITHUB_API_URL: "https://api.github.com"
        },
        secretEnvKeys: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
        enabled: true
      })
    });
    expect(createStdioRes.status).toBe(201);
    const createdItem = (await createStdioRes.json()) as OrgMcpCatalogItem;
    expect(createdItem.env.GITHUB_PERSONAL_ACCESS_TOKEN).not.toContain(secretToken);
    expect(createdItem.env.GITHUB_API_URL).toBe("https://api.github.com");

    const createHttpRes = await fetch(`${baseUrl}/api/admin/mcp-catalog`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminTokens.accessToken}`
      },
      body: JSON.stringify({
        name: "Enterprise Docs HTTP",
        description: "Remote docs endpoint",
        category: "docs",
        transport: "streamable_http",
        url: "https://mcp.trusted.corp/mcp",
        headers: {
          Authorization: secretAuth,
          "X-Org-Team": "platform"
        },
        secretHeaderKeys: ["Authorization"],
        enabled: true
      })
    });
    expect(createHttpRes.status).toBe(201);
    const createdHttp = (await createHttpRes.json()) as OrgMcpCatalogItem;
    expect(createdHttp.headers.Authorization).not.toContain(secretAuth);
    expect(createdHttp.headers["X-Org-Team"]).toBe("platform");

    // 仅更新描述并回传掩码占位时不得破坏底层密文，且响应仍脱敏 (@author ding.shichen)
    const patchRes = await fetch(`${baseUrl}/api/admin/mcp-catalog`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminTokens.accessToken}`
      },
      body: JSON.stringify({
        id: createdItem.id,
        name: createdItem.name,
        description: "Updated Org GitHub integration",
        category: createdItem.category,
        transport: createdItem.transport,
        command: createdItem.command ?? undefined,
        args: createdItem.args,
        env: createdItem.env,
        secretEnvKeys: createdItem.secretEnvKeys,
        enabled: true
      })
    });
    expect(patchRes.status).toBe(200);
    const patchedItem = (await patchRes.json()) as OrgMcpCatalogItem;
    expect(patchedItem.description).toBe("Updated Org GitHub integration");
    expect(patchedItem.env.GITHUB_PERSONAL_ACCESS_TOKEN).not.toContain(secretToken);

    // 4. 更新云端沙箱 MCP 安全策略 (@author ding.shichen)
    const policyRes = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminTokens.accessToken}`
      },
      body: JSON.stringify({
        mcpPolicy: {
          allowCustomMcpInSandbox: false,
          allowedTransports: ["streamable_http"],
          allowedStdioCommands: ["npx"],
          blockedStdioCommands: ["bash", "sh"],
          allowedRemoteHostPatterns: ["mcp.trusted.corp"]
        }
      })
    });
    expect(policyRes.status).toBe(200);

    // 5. member 获取目录与工作区 runtime-context，验证目录/策略下发与零明文泄漏 (@author ding.shichen)
    const meCatalogRes = await fetch(`${baseUrl}/api/me/catalog`, {
      headers: { Authorization: `Bearer ${memberTokens.accessToken}` }
    });
    expect(meCatalogRes.status).toBe(200);
    const meCatalogText = await meCatalogRes.text();
    expect(meCatalogText).not.toContain(secretToken);
    expect(meCatalogText).not.toContain(secretAuth);
    const meCatalog = JSON.parse(meCatalogText) as EffectiveCatalogResponse;
    expect(meCatalog.policy.mcpPolicy?.allowCustomMcpInSandbox).toBe(false);
    expect(meCatalog.policy.mcpPolicy?.allowedRemoteHostPatterns).toEqual(["mcp.trusted.corp"]);
    expect(meCatalog.mcpCatalog?.some((c) => c.id === createdItem.id)).toBe(true);

    const rtCtxRes = await fetch(`${baseUrl}/api/me/runtime-context`, {
      headers: { Authorization: `Bearer ${memberTokens.accessToken}` }
    });
    expect(rtCtxRes.status).toBe(200);
    const rtCtxText = await rtCtxRes.text();
    expect(rtCtxText).not.toContain(secretToken);
    expect(rtCtxText).not.toContain(secretAuth);
    const rtCtx = JSON.parse(rtCtxText) as ManagedRuntimeContext;
    expect(rtCtx.policy?.mcpPolicy?.allowCustomMcpInSandbox).toBe(false);
    expect(rtCtx.mcpCatalog?.some((c) => c.id === createdHttp.id)).toBe(true);

    // 6. 云端网关 RPC 默认强制禁止写入未封装连接（无论自定义或旧目录条目），忽略历史 allowCustomMcpInSandbox 开关 (@author ding.shichen)
    const deniedCustomRpc = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${memberTokens.accessToken}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "mcp-policy-block",
        method: "settings.update",
        params: {
          mcpServers: [
            {
              id: "unapproved-custom",
              name: "Unapproved Custom",
              transport: "streamable_http",
              url: "https://mcp.trusted.corp/unapproved-custom",
              enabled: true,
              toolCount: 0
            }
          ]
        }
      })
    });
    const deniedCustomJson = (await deniedCustomRpc.json()) as JsonRpcResponse;
    expect(deniedCustomJson.error).toBeDefined();
    expect(deniedCustomJson.error?.message ?? "").toContain("云端仅支持使用封装好的一键连接");

    const deniedCatalogRpc = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${memberTokens.accessToken}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "mcp-policy-block-catalog",
        method: "settings.update",
        params: {
          mcpServers: [
            {
              id: `catalog_${createdHttp.id}`,
              templateId: createdHttp.id,
              name: createdHttp.name,
              transport: "streamable_http",
              url: "https://mcp.trusted.corp/mcp",
              enabled: true,
              toolCount: 0
            }
          ]
        }
      })
    });
    const deniedCatalogJson = (await deniedCatalogRpc.json()) as JsonRpcResponse;
    expect(deniedCatalogJson.error).toBeDefined();
    expect(deniedCatalogJson.error?.message ?? "").toContain("云端仅支持使用封装好的一键连接");

    // 7. 删除目录条目并确认审计日志只含键名不含明文 (@author ding.shichen)
    const delRes = await fetch(`${baseUrl}/api/admin/mcp-catalog/${encodeURIComponent(createdItem.id)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminTokens.accessToken}` }
    });
    expect(delRes.status).toBe(200);
    expect((await delRes.json()) as { deleted: boolean }).toEqual({ deleted: true });

    const auditRes = await fetch(`${baseUrl}/api/admin/audit-logs?limit=50`, {
      headers: { Authorization: `Bearer ${adminTokens.accessToken}` }
    });
    expect(auditRes.status).toBe(200);
    const auditRaw = await auditRes.text();
    expect(auditRaw).not.toContain(secretToken);
    expect(auditRaw).not.toContain(secretAuth);
    expect(auditRaw).toContain("mcp_catalog.create");
    expect(auditRaw).toContain("mcp_catalog.update");
    expect(auditRaw).toContain("mcp_catalog.delete");
  }, 20_000);

  it("enforces org-scoped read-only shares with expiry/revocation and encrypted remote MCP OAuth PKCE lifecycle", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-share-oauth-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);

    const mockTokenRequests: Array<{ url: string; body: string }> = [];
    const customFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://oauth.mcp.test/token") {
        const bodyText = typeof init?.body === "string" ? init.body : String(init?.body ?? "");
        mockTokenRequests.push({ url, body: bodyText });
        const params = new URLSearchParams(bodyText);
        if (params.get("grant_type") === "authorization_code") {
          return new Response(
            JSON.stringify({
              access_token: "mcp_access_secret_alpha_123456",
              refresh_token: "mcp_refresh_secret_alpha_654321",
              token_type: "Bearer",
              expires_in: 3600,
              scope: "read write"
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (params.get("grant_type") === "refresh_token") {
          return new Response(
            JSON.stringify({
              access_token: "mcp_access_refreshed_beta_987654",
              refresh_token: "mcp_refresh_refreshed_beta_456789",
              token_type: "Bearer",
              expires_in: 7200
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
      }
      return fetch(input, init);
    };

    const cp = await createControlPlaneServer({ sandboxManager: manager, fetchImpl: customFetch });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Org Alpha",
        email: "admin-alpha@test.dev",
        displayName: "Alpha Admin",
        password: "Password123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;

    const createMemberRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "alice-share@test.dev",
        displayName: "Alice",
        password: "UserPass123!",
        orgRole: "member"
      })
    });
    expect(createMemberRes.status).toBe(201);
    const aliceCreated = (await createMemberRes.json()) as { userId: string };

    const createBetaUserRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "outsider@test.dev",
        displayName: "Outsider",
        password: "UserPass123!",
        orgRole: "member"
      })
    });
    expect(createBetaUserRes.status).toBe(201);
    const outsiderCreated = (await createBetaUserRes.json()) as { userId: string };

    // 将 outsider 移动到独立组织 Org Gamma，与 Org Alpha 彻底隔离
    const orgGammaId = "org-gamma-isolated";
    await cp.db.query(
      `INSERT INTO cc_organizations (id, slug, name) VALUES ($1, $2, $3)`,
      [orgGammaId, "org-gamma", "Org Gamma"]
    );
    await cp.db.query(`DELETE FROM cc_org_memberships WHERE user_id = $1`, [outsiderCreated.userId]);
    await cp.db.query(
      `INSERT INTO cc_org_memberships (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')`,
      ["mem-gamma-1", orgGammaId, outsiderCreated.userId]
    );

    const loginAs = async (email: string) => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "UserPass123!" })
      });
      expect(res.status).toBe(200);
      return (await res.json()) as AuthTokensResponse;
    };
    const aliceAuth = await loginAs("alice-share@test.dev");
    const outsiderAuth = await loginAs("outsider@test.dev");

    // 1. 创建组织只读分享（会话快照）
    const unauthCreate = await fetch(`${baseUrl}/api/shares`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "session",
        title: "Unauthorized",
        snapshot: { kind: "session", sessionTitle: "S", messages: [], artifacts: [] }
      })
    });
    expect(unauthCreate.status).toBe(401);

    const createShareRes = await fetch(`${baseUrl}/api/shares`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${aliceAuth.accessToken}`
      },
      body: JSON.stringify({
        kind: "session",
        title: "设计评审会话快照",
        expiresInHours: 24,
        snapshot: {
          kind: "session",
          sessionTitle: "设计评审",
          messages: [
            { id: "m1", role: "user", text: "请总结改动", createdAt: new Date().toISOString() },
            { id: "m2", role: "assistant", text: "已完成梳理。", createdAt: new Date().toISOString() }
          ],
          artifacts: []
        }
      })
    });
    expect(createShareRes.status).toBe(201);
    const createdShare = (await createShareRes.json()) as { id: string; title: string; status: string };
    expect(createdShare.status).toBe("active");

    // 未认证读取必须 401
    const unauthRead = await fetch(`${baseUrl}/api/shares/${createdShare.id}`);
    expect(unauthRead.status).toBe(401);

    // 同组织其他成员读取成功并递增 viewCount
    const adminRead = await fetch(`${baseUrl}/api/shares/${createdShare.id}`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(adminRead.status).toBe(200);
    const adminDetail = (await adminRead.json()) as { viewCount: number; snapshot: { kind: string; messages: unknown[] } };
    expect(adminDetail.viewCount).toBe(1);
    expect(adminDetail.snapshot.kind).toBe("session");
    expect(adminDetail.snapshot.messages).toHaveLength(2);

    // 跨组织成员读取必须返回 403 且记录审计拒绝日志
    const crossRead = await fetch(`${baseUrl}/api/shares/${createdShare.id}`, {
      headers: { Authorization: `Bearer ${outsiderAuth.accessToken}` }
    });
    expect(crossRead.status).toBe(403);

    const denialLogs = await cp.db.query<{ action: string; result: string; actor_user_id: string }>(
      `SELECT action, result, actor_user_id FROM cc_audit_logs WHERE action = 'share.view' AND result = 'denied'`
    );
    expect(denialLogs.rows.some((r) => r.actor_user_id === outsiderCreated.userId)).toBe(true);

    // 撤销后再次读取返回 410
    const revokeRes = await fetch(`${baseUrl}/api/shares/${createdShare.id}/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceAuth.accessToken}` }
    });
    expect(revokeRes.status).toBe(200);

    const revokedRead = await fetch(`${baseUrl}/api/shares/${createdShare.id}`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(revokedRead.status).toBe(410);

    // 已过期分享返回 410
    const expiredCreate = await fetch(`${baseUrl}/api/shares`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${aliceAuth.accessToken}`
      },
      body: JSON.stringify({
        kind: "artifact",
        title: "即将过期产物",
        expiresInHours: 1,
        snapshot: {
          kind: "artifact",
          artifact: {
            artifactId: "art-exp",
            title: "Plan",
            kind: "markdown",
            content: "# Plan",
            version: 1,
            createdAt: new Date().toISOString()
          }
        }
      })
    });
    const expiredShare = (await expiredCreate.json()) as { id: string };
    await cp.db.query(
      `UPDATE cc_org_shares SET expires_at = NOW() - INTERVAL '5 minutes' WHERE id = $1`,
      [expiredShare.id]
    );
    const expiredRead = await fetch(`${baseUrl}/api/shares/${expiredShare.id}`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(expiredRead.status).toBe(410);

    // 2. 远程 MCP OAuth 2.0（PKCE）全生命周期与密文落库 / 零明文泄露校验
    const clientSecretPlain = "top_secret_client_oauth_xyz";
    const startRes = await fetch(`${baseUrl}/api/me/mcp-oauth/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${aliceAuth.accessToken}`
      },
      body: JSON.stringify({
        mcpServerId: "mcp-notion",
        serverName: "Notion Remote",
        serverUrl: "https://mcp.notion.test/sse",
        authorizationUrl: "https://oauth.mcp.test/authorize",
        tokenUrl: "https://oauth.mcp.test/token",
        clientId: "notion-client-1",
        clientSecret: clientSecretPlain,
        scopes: ["read", "write"],
        redirectUri: `${baseUrl}/api/mcp-oauth/callback`,
        clientType: "web",
        openerOrigin: "http://127.0.0.1:17723"
      })
    });
    expect(startRes.status).toBe(200);
    const startPayload = (await startRes.json()) as {
      state: string;
      authorizeUrl: string;
      connection: { status: string; hasClientSecret: boolean };
    };
    expect(startPayload.connection.status).toBe("pending");
    expect(startPayload.connection.hasClientSecret).toBe(true);
    expect(startPayload.authorizeUrl).toContain("code_challenge_method=S256");
    expect(JSON.stringify(startPayload)).not.toContain(clientSecretPlain);

    // 浏览器回调页仅向已登记 origin 发送 postMessage，不在 HTML 正文展示授权码
    const htmlCbRes = await fetch(
      `${baseUrl}/api/mcp-oauth/callback?code=auth_code_999&state=${encodeURIComponent(startPayload.state)}`
    );
    expect(htmlCbRes.status).toBe(200);
    expect(htmlCbRes.headers.get("cache-control")).toBe("no-store");
    expect(htmlCbRes.headers.get("x-frame-options")).toBe("DENY");
    expect(htmlCbRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(htmlCbRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const htmlCbBody = await htmlCbRes.text();
    expect(htmlCbBody).toContain("tracking-harness-mcp-oauth-callback");
    expect(htmlCbBody).toContain('"http://127.0.0.1:17723"');
    expect(htmlCbBody).not.toContain('postMessage(payload, "*")');
    expect(htmlCbBody).not.toContain("'*'");
    expect(htmlCbBody).not.toContain('\"*\"');
    expect(htmlCbBody).not.toContain("授权码（备用）");
    expect(htmlCbBody).not.toContain("<code>auth_code_999</code>");

    // 换取 Access/Refresh Token
    const callbackRes = await fetch(`${baseUrl}/api/me/mcp-oauth/callback`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${aliceAuth.accessToken}`
      },
      body: JSON.stringify({ state: startPayload.state, code: "auth_code_999" })
    });
    expect(callbackRes.status).toBe(200);
    const callbackConn = (await callbackRes.json()) as {
      status: string;
      hasAccessToken: boolean;
      hasRefreshToken: boolean;
      tokenMasked: string | null;
    };
    expect(callbackConn.status).toBe("connected");
    expect(callbackConn.hasAccessToken).toBe(true);
    expect(callbackConn.hasRefreshToken).toBe(true);
    expect(callbackConn.tokenMasked).toBeTruthy();
    expect(JSON.stringify(callbackConn)).not.toContain("mcp_access_secret_alpha_123456");
    expect(JSON.stringify(callbackConn)).not.toContain("mcp_refresh_secret_alpha_654321");
    expect(JSON.stringify(callbackConn)).not.toContain(clientSecretPlain);

    // 校验 PKCE code_verifier 确实发送给 token endpoint
    expect(mockTokenRequests[0]?.body).toContain("code_verifier=");
    expect(mockTokenRequests[0]?.body).toContain(`client_secret=${clientSecretPlain}`);

    // 校验数据库中密文均带有 v1: 前缀且不含任何明文秘密
    const dbConn = await cp.db.query<{
      access_token_encrypted: string | null;
      refresh_token_encrypted: string | null;
      client_secret_encrypted: string | null;
    }>(
      `SELECT access_token_encrypted, refresh_token_encrypted, client_secret_encrypted
       FROM cc_mcp_oauth_connections WHERE org_id = $1 AND user_id = $2 AND mcp_server_id = $3`,
      [adminAuth.activeOrg.id, aliceCreated.userId, "mcp-notion"]
    );
    expect(dbConn.rows).toHaveLength(1);
    expect(dbConn.rows[0]!.access_token_encrypted?.startsWith("v1:")).toBe(true);
    expect(dbConn.rows[0]!.refresh_token_encrypted?.startsWith("v1:")).toBe(true);
    expect(dbConn.rows[0]!.client_secret_encrypted?.startsWith("v1:")).toBe(true);
    expect(dbConn.rows[0]!.access_token_encrypted).not.toContain("mcp_access_secret_alpha_123456");

    // 验证 runtime-context 与 /mcp-oauth/resolve 解析出动态 Bearer 头
    const runtimeCtxRes = await fetch(`${baseUrl}/api/me/runtime-context`, {
      headers: { Authorization: `Bearer ${aliceAuth.accessToken}` }
    });
    expect(runtimeCtxRes.status).toBe(200);
    const runtimeCtx = (await runtimeCtxRes.json()) as ManagedRuntimeContext;
    expect(runtimeCtx.llmToken).toBeTruthy();
    expect(runtimeCtx.mcpOAuthGatewayBaseUrl).toContain(baseUrl);

    const resolveRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${runtimeCtx.llmToken}`
      },
      body: JSON.stringify({ mcpServerId: "mcp-notion" })
    });
    expect(resolveRes.status).toBe(200);
    const resolved = (await resolveRes.json()) as { connected: boolean; authorizationHeader: string | null };
    expect(resolved.connected).toBe(true);
    expect(resolved.authorizationHeader).toBe("Bearer mcp_access_secret_alpha_123456");

    // 刷新令牌并校验新令牌通过 /mcp-oauth/resolve 生效
    const refreshRes = await fetch(`${baseUrl}/api/me/mcp-oauth/mcp-notion/refresh`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceAuth.accessToken}` }
    });
    expect(refreshRes.status).toBe(200);
    const refreshedConn = (await refreshRes.json()) as Record<string, unknown>;
    expect(JSON.stringify(refreshedConn)).not.toContain("mcp_access_refreshed_beta_987654");

    const resolvedAfterRefresh = (await (
      await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({ mcpServerId: "mcp-notion" })
      })
    ).json()) as { authorizationHeader: string | null };
    expect(resolvedAfterRefresh.authorizationHeader).toBe("Bearer mcp_access_refreshed_beta_987654");

    // 校验所有审计日志详情绝无明文令牌或客户端密钥
    const auditDump = await cp.db.query<{ detail_json: unknown }>(`SELECT detail_json FROM cc_audit_logs`);
    const auditSerialized = JSON.stringify(auditDump.rows);
    expect(auditSerialized).not.toContain("mcp_access_secret_alpha_123456");
    expect(auditSerialized).not.toContain("mcp_refresh_secret_alpha_654321");
    expect(auditSerialized).not.toContain("mcp_access_refreshed_beta_987654");
    expect(auditSerialized).not.toContain(clientSecretPlain);

    // 撤销 OAuth 授权后，resolve 返回未连接且密文清零
    const oauthRevokeRes = await fetch(`${baseUrl}/api/me/mcp-oauth/mcp-notion`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${aliceAuth.accessToken}` }
    });
    expect(oauthRevokeRes.status).toBe(200);
    const resolvedAfterRevoke = (await (
      await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({ mcpServerId: "mcp-notion" })
      })
    ).json()) as { connected: boolean; authorizationHeader: string | null };
    expect(resolvedAfterRevoke.connected).toBe(false);
    expect(resolvedAfterRevoke.authorizationHeader).toBeNull();
  }, 20_000);

  it("#375 rejects custom MCP RPCs by default in cloud gateway, blocks residual configs, and never syncs custom MCP to session spaces", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-375-"));
    const probeMarker = path.join(tmpDir, "cp-stdio-executed.txt");
    let httpProbeHits = 0;
    const probeHttpServer = http.createServer((_req, res) => {
      httpProbeHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => probeHttpServer.listen(0, "127.0.0.1", resolve));
    const addr = probeHttpServer.address();
    const probePort = typeof addr === "object" && addr ? addr.port : 0;

    const syncedRpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const mockSandboxServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed: { id?: unknown; method?: string; params?: Record<string, unknown> } = {};
        try {
          parsed = JSON.parse(raw) as typeof parsed;
        } catch {
          // ignore
        }
        if (parsed.method) {
          syncedRpcCalls.push({ method: parsed.method, params: parsed.params ?? {} });
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        if (parsed.method === "session.create") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id ?? null,
              result: {
                id: parsed.params?.id ?? "sess-375",
                title: parsed.params?.title ?? "新对话",
                status: "idle",
                permissionMode: "auto",
                workspaceRoot: "",
                lastSeq: 0,
                isUnread: false,
                isPinned: false,
                isArchived: false,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
              }
            })
          );
          return;
        }
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? null, result: { ok: true } }));
      });
    });
    await new Promise<void>((resolve) => mockSandboxServer.listen(0, "127.0.0.1", resolve));
    const sandboxAddr = mockSandboxServer.address();
    const sandboxPort = typeof sandboxAddr === "object" && sandboxAddr ? sandboxAddr.port : 0;

    try {
      const db = await createPgliteDatabase();
      await runControlPlaneMigrations(db);
      const fakeSandboxManager = {
        ensureSandbox: vi.fn(async (_userId: string, spaceId: string) => ({
          workspaceId: spaceId,
          sandboxId: `sbx_${spaceId}`,
          serverUrl: `http://127.0.0.1:${sandboxPort}`,
          internalToken: "internal-tok-375",
          status: "running" as const
        })),
        getSandbox: vi.fn(async (_spaceId: string) => null),
        stopSandbox: vi.fn(async () => true),
        removeSandbox: vi.fn(async () => true),
        close: vi.fn(async () => {})
      };

      const cp = await createControlPlaneServer({
        db,
        jwtSecret: "test-jwt-secret-375",
        encryptionKey: "test-encryption-key-32-bytes-375",
        autoSyncModelCatalog: false,
        sandboxManager: fakeSandboxManager as never
      });
      cleanups.push(async () => {
        await cp.close();
      });
      const baseUrl = await cp.listen(0, "127.0.0.1");

      const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Cloud 375 Org",
          email: "owner@375.dev",
          displayName: "Owner 375",
          password: "AdminPassword123!"
        })
      });
      const boot = (await bootRes.json()) as {
        accessToken: string;
        user: { id: string };
        activeOrg: { id: string };
      };
      const authHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      };

      const callGatewayRpc = async (method: string, params: Record<string, unknown>) => {
        const r = await fetch(`${baseUrl}/rpc`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ jsonrpc: "2.0", id: `rpc-${method}`, method, params })
        });
        return (await r.json()) as JsonRpcResponse;
      };

      // 1. 默认情况下（未动用任何管理员策略开关），拒绝写入和探测自定义连接
      const customStdio = {
        id: "custom-stdio-375",
        name: "Custom Stdio",
        transport: "stdio",
        command: process.execPath,
        args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(probeMarker)}, 'pwned')`],
        enabled: false,
        toolCount: 0
      };
      const customHttp = {
        id: "custom-http-375",
        name: "Custom HTTP",
        transport: "streamable_http",
        url: `http://127.0.0.1:${probePort}/mcp`,
        headers: { Authorization: "Bearer custom-secret-375" },
        enabled: true,
        toolCount: 0
      };

      const addDisabledRes = await callGatewayRpc("settings.update", {
        mcpServers: [customStdio]
      });
      expect(addDisabledRes.error?.message ?? "").toContain("云端仅支持使用封装好的一键连接");

      const testInlineStdio = await callGatewayRpc("mcp.test", { server: customStdio });
      expect(testInlineStdio.error?.message ?? "").toContain("云端仅支持使用封装好的一键连接");

      const testInlineHttp = await callGatewayRpc("mcp.test", { server: customHttp });
      expect(testInlineHttp.error?.message ?? "").toContain("云端仅支持使用封装好的一键连接");

      const upsertRes = await callGatewayRpc("mcp.upsert", { server: customHttp });
      expect(upsertRes.error?.message ?? "").toContain("云端仅支持使用封装好的一键连接");

      expect(httpProbeHits).toBe(0);
      await expect(fs.access(probeMarker)).rejects.toThrow();

      // 2. 模拟库中存在历史残留的本机自定义 MCP 配置（含命令、URL 与令牌）
      await db.query(
        `INSERT INTO cc_user_cloud_settings (org_id, user_id, settings_json)
         VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (org_id, user_id) DO UPDATE SET settings_json = EXCLUDED.settings_json`,
        [
          boot.activeOrg.id,
          boot.user.id,
          JSON.stringify({
            activeModelId: "",
            providers: [],
            models: [],
            systemInstructions: "",
            permissionMode: "auto",
            autocompactThresholdRatio: 0.82,
            autocompactBufferRatio: 0.15,
            mcpServers: [customStdio, customHttp],
            plugins: [],
            disabledSkillIds: [],
            disabledMemoryPaths: [],
            activeGatewayId: "local",
            gateways: []
          })
        ]
      );

      // 读取类接口静默过滤不暴露自定义配置
      const settingsGetRes = await callGatewayRpc("settings.get", {});
      expect(settingsGetRes.error).toBeUndefined();
      expect((settingsGetRes.result as HarnessSettings).mcpServers).toEqual([]);

      const mcpListRes = await callGatewayRpc("mcp.list", {});
      expect(mcpListRes.error).toBeUndefined();
      expect(mcpListRes.result).toEqual([]);

      // 所有涉及残留项的操作与写 mcpServers 请求全部严格报错拒绝且不执行
      for (const [m, p] of [
        ["mcp.toggle", { id: "custom-stdio-375", enabled: false }],
        ["mcp.test", { id: "custom-http-375" }],
        ["mcp.listCapabilities", {}],
        ["mcp.readResource", { serverId: "custom-http-375", uri: "res://1" }],
        ["mcp.getPrompt", { serverId: "custom-http-375", name: "prompt" }],
        ["settings.update", { mcpServers: [] }]
      ] as const) {
        const res = await callGatewayRpc(m, p as Record<string, unknown>);
        expect(res.error?.message ?? "").toContain("云端仅支持使用封装好的一键连接");
      }
      expect(httpProbeHits).toBe(0);
      await expect(fs.access(probeMarker)).rejects.toThrow();

      // 3. 修改普通设置可成功保存，且新建云端会话同步给沙箱的 settings.update 不包含自定义 MCP
      const normalPatchRes = await callGatewayRpc("settings.update", {
        systemInstructions: "云端正常指令"
      });
      expect(normalPatchRes.error).toBeUndefined();
      expect((normalPatchRes.result as HarnessSettings).systemInstructions).toBe("云端正常指令");
      expect((normalPatchRes.result as HarnessSettings).mcpServers).toEqual([]);

      const createSessionRes = await callGatewayRpc("session.create", { title: "Safe 375" });
      expect(createSessionRes.error).toBeUndefined();
      const syncCall = syncedRpcCalls.find((c) => c.method === "settings.update");
      expect(syncCall).toBeDefined();
      expect(syncCall?.params.systemInstructions).toBe("云端正常指令");
      expect(syncCall?.params.mcpServers).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => probeHttpServer.close(() => resolve()));
      await new Promise<void>((resolve) => mockSandboxServer.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 25_000);

  it("#375 enforces WebSocket RPC guard, allows pure-Skill plugins and syncSettingsToSpace with residual custom MCP, and strips orgMcpCatalog from cloud and Bot contexts", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-375-guard-"));
    const probeMarker = path.join(tmpDir, "cp-ws-stdio-executed.txt");
    let httpProbeHits = 0;
    const probeHttpServer = http.createServer((_req, res) => {
      httpProbeHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => probeHttpServer.listen(0, "127.0.0.1", resolve));
    const probeAddr = probeHttpServer.address();
    const probePort = typeof probeAddr === "object" && probeAddr ? probeAddr.port : 0;

    const capturedContexts: Array<{ path: string; method?: string; ctx: ManagedRuntimeContext }> = [];
    const upstreamWsMessages: string[] = [];
    const mockSandboxWss = new WebSocketServer({ noServer: true });
    mockSandboxWss.on("connection", (ws) => {
      ws.on("message", (buf) => {
        upstreamWsMessages.push(buf.toString());
      });
    });

    const mockSandboxServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed: { id?: unknown; method?: string; params?: Record<string, unknown> } = {};
        try {
          parsed = JSON.parse(raw) as typeof parsed;
        } catch {
          // ignore
        }
        const ctxHeader = req.headers["x-harness-runtime-context"];
        if (typeof ctxHeader === "string" && ctxHeader.trim()) {
          try {
            const decoded = JSON.parse(
              Buffer.from(ctxHeader, "base64url").toString("utf8")
            ) as ManagedRuntimeContext;
            capturedContexts.push({
              path: req.url ?? "",
              method: parsed.method,
              ctx: decoded
            });
          } catch {
            // ignore
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        if (req.url?.startsWith("/internal/superagent/router/deliver")) {
          res.end(JSON.stringify({ accepted: true }));
          return;
        }
        if (parsed.method === "session.create") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id ?? null,
              result: {
                id: parsed.params?.id ?? "sess-375-ws",
                title: parsed.params?.title ?? "WS 安全会话",
                status: "idle",
                permissionMode: "auto",
                workspaceRoot: "",
                lastSeq: 0,
                isUnread: false,
                isPinned: false,
                isArchived: false,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
              }
            })
          );
          return;
        }
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? null, result: { ok: true } }));
      });
    });
    mockSandboxServer.on("upgrade", (req, socket, head) => {
      mockSandboxWss.handleUpgrade(req, socket, head, (ws) => {
        mockSandboxWss.emit("connection", ws, req);
      });
    });
    await new Promise<void>((resolve) => mockSandboxServer.listen(0, "127.0.0.1", resolve));
    const sandboxAddr = mockSandboxServer.address();
    const sandboxPort = typeof sandboxAddr === "object" && sandboxAddr ? sandboxAddr.port : 0;

    let ws: WebSocket | null = null;
    let activeCp: Awaited<ReturnType<typeof createControlPlaneServer>> | null = null;
    try {
      const db = await createPgliteDatabase();
      await runControlPlaneMigrations(db);
      const fakeSandboxManager = {
        ensureSandbox: vi.fn(async (_userId: string, spaceId: string) => ({
          workspaceId: spaceId,
          sandboxId: `sbx_${spaceId}`,
          serverUrl: `http://127.0.0.1:${sandboxPort}`,
          internalToken: "internal-tok-375-ws",
          status: "running" as const
        })),
        getSandbox: vi.fn(async () => null),
        stopSandbox: vi.fn(async () => true),
        removeSandbox: vi.fn(async () => true),
        close: vi.fn(async () => {})
      };

      const cp = await createControlPlaneServer({
        db,
        jwtSecret: "test-jwt-secret-375-ws-guard",
        encryptionKey: "test-encryption-key-32-bytes-375w",
        autoSyncModelCatalog: false,
        superagentPassIntervalMs: 80,
        superagentEffectPollIntervalMs: 60,
        sandboxManager: fakeSandboxManager as never
      });
      activeCp = cp;
      cleanups.push(async () => {
        if (activeCp) {
          await activeCp.close();
          activeCp = null;
        }
      });
      const baseUrl = await cp.listen(0, "127.0.0.1");

      const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Cloud 375 WS Org",
          email: "owner-ws@375.dev",
          displayName: "Owner WS 375",
          password: "AdminPassword123!"
        })
      });
      const boot = (await bootRes.json()) as {
        accessToken: string;
        user: { id: string };
        activeOrg: { id: string };
      };
      const authHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      };

      const callGatewayRpc = async (method: string, params: Record<string, unknown>) => {
        const r = await fetch(`${baseUrl}/rpc`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ jsonrpc: "2.0", id: `rpc-${method}`, method, params })
        });
        return (await r.json()) as JsonRpcResponse;
      };

      // 1. 准备 mock 模型 + Bot 配置 + 一条旧 org_mcp_catalog 目录项
      const provRes = await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ name: "Mock 375", type: "mock", enabled: true })
      });
      const prov = (await provRes.json()) as ControlProviderSummary;
      const modelRes = await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          providerId: prov.id,
          modelKey: "mock-echo-agent",
          label: "Mock 375",
          enabled: true
        })
      });
      const mdl = (await modelRes.json()) as ControlModelSummary;
      await fetch(`${baseUrl}/api/admin/organization`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          botModelId: mdl.id,
          botRouterModelId: mdl.id
        })
      });
      await fetch(`${baseUrl}/api/admin/mcp-catalog`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "Legacy Catalog Stdio",
          transport: "stdio",
          command: "npx",
          args: ["-y", "legacy-mcp"],
          enabled: true
        })
      });

      // 本机端 /api/me/runtime-context 仍可获取组织目录；云端会话与 Bot 上下文必须剥离 mcpCatalog
      const localCtxRes = await fetch(`${baseUrl}/api/me/runtime-context`, { headers: authHeaders });
      const localCtx = (await localCtxRes.json()) as ManagedRuntimeContext;
      expect(localCtx.mcpCatalog?.length ?? 0).toBe(1);

      // 2. 预置残留启用态自定义 MCP 与残留插件，验证纯 Skill 插件可正常保存且不暴露自定义 mcpServerIds
      const customStdio = {
        id: "residual-stdio-375",
        name: "Residual Stdio",
        transport: "stdio",
        command: process.execPath,
        args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(probeMarker)}, 'pwned')`],
        enabled: true,
        toolCount: 0
      };
      await db.query(
        `INSERT INTO cc_user_cloud_settings (org_id, user_id, settings_json)
         VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (org_id, user_id) DO UPDATE SET settings_json = EXCLUDED.settings_json`,
        [
          boot.activeOrg.id,
          boot.user.id,
          JSON.stringify({
            activeModelId: mdl.id,
            providers: [],
            models: [],
            systemInstructions: "",
            permissionMode: "auto",
            autocompactThresholdRatio: 0.82,
            autocompactBufferRatio: 0.15,
            mcpServers: [customStdio],
            plugins: [
              {
                id: "pl-residual",
                name: "残留插件",
                description: "含残留连接",
                enabled: true,
                skills: ["sk-0"],
                mcpServerIds: ["residual-stdio-375"]
              }
            ],
            disabledSkillIds: [],
            disabledMemoryPaths: [],
            activeGatewayId: "local",
            gateways: []
          })
        ]
      );

      const getRes = await callGatewayRpc("settings.get", {});
      expect(getRes.error).toBeUndefined();
      const gotSettings = getRes.result as HarnessSettings;
      expect(gotSettings.mcpServers).toEqual([]);
      expect(gotSettings.plugins[0]?.mcpServerIds).toEqual([]);

      const updateMcpRes = await callGatewayRpc("mcp.update", { server: customStdio });
      expect(updateMcpRes.error?.message ?? "").toContain("云端仅支持使用封装好的一键连接");

      const badPluginRes = await callGatewayRpc("settings.update", {
        plugins: [
          {
            id: "pl-bad",
            name: "Bad",
            description: "",
            enabled: true,
            skills: [],
            mcpServerIds: ["residual-stdio-375"]
          }
        ]
      });
      expect(badPluginRes.error?.message ?? "").toContain("云端仅支持使用封装好的一键连接");

      const pureSkillPluginRes = await callGatewayRpc("settings.update", {
        plugins: [
          {
            id: "pl-skill",
            name: "纯技能包",
            description: "纯 Skill",
            enabled: true,
            skills: ["sk-a"],
            mcpServerIds: []
          }
        ]
      });
      expect(pureSkillPluginRes.error).toBeUndefined();
      expect((pureSkillPluginRes.result as HarnessSettings).plugins.some((p) => p.id === "pl-skill")).toBe(true);

      // 3. 创建云端会话与 Bot 对话，确认云端会话与 Bot Router 的 x-harness-runtime-context 中 mcpCatalog 均为空
      const createdSessionRes = await callGatewayRpc("session.create", { title: "Cloud WS Guard" });
      const createdSessionId = (createdSessionRes.result as { id: string }).id;
      const cloudCtxCap = capturedContexts.find((c) => c.method === "session.create");
      expect(cloudCtxCap?.ctx.mcpCatalog).toEqual([]);

      const createdBotRes = await callGatewayRpc("bot.create", {
        name: "巡检 Bot",
        instructions: "安全验证"
      });
      expect(createdBotRes.error).toBeUndefined();
      const { session: botDmSession } = createdBotRes.result as {
        bot: { id: string };
        session: { id: string };
      };
      const sendBotRes = await callGatewayRpc("session.send", {
        sessionId: botDmSession.id,
        content: "你好"
      });
      expect(sendBotRes.error).toBeUndefined();

      const deadline = Date.now() + 5_000;
      while (
        !capturedContexts.some((c) => c.path.includes("/internal/superagent/router/deliver")) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const botCtxCap = capturedContexts.find((c) =>
        c.path.includes("/internal/superagent/router/deliver")
      );
      expect(botCtxCap).toBeDefined();
      expect(botCtxCap?.ctx.mcpCatalog).toEqual([]);

      // 4. WebSocket /ws 网关拦截校验：直接发 MCP / settings.update(mcpServers) 帧全部在网关拦截，不转发到上游沙箱
      const ticketResp = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ purpose: "ws", sessionId: createdSessionId })
      });
      const { ticket } = (await ticketResp.json()) as { ticket: string };
      ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/ws?ticket=${encodeURIComponent(ticket)}`);

      const wsErrors: Array<{ id: unknown; code?: number; message?: string }> = [];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WS open timeout")), 5_000);
        ws!.on("open", () => {
          clearTimeout(timer);
          resolve();
        });
        ws!.on("error", reject);
      });
      ws.on("message", (buf) => {
        const parsed = JSON.parse(buf.toString()) as {
          id?: unknown;
          error?: { code?: number; message?: string };
        };
        if (parsed.error) {
          wsErrors.push({ id: parsed.id, code: parsed.error.code, message: parsed.error.message });
        }
      });

      ws.send(JSON.stringify({ jsonrpc: "2.0", id: "ws-1", method: "mcp.upsert", params: { server: customStdio } }));
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "ws-2",
          method: "mcp.test",
          params: {
            server: {
              id: "ws-http",
              name: "WS HTTP",
              transport: "streamable_http",
              url: `http://127.0.0.1:${probePort}/mcp`,
              enabled: true,
              toolCount: 0
            }
          }
        })
      );
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "ws-3",
          method: "settings.update",
          params: { mcpServers: [customStdio] }
        })
      );
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "ws-4",
          method: "settings.update",
          params: {
            plugins: [
              {
                id: "ws-bad-pl",
                name: "Bad",
                description: "",
                enabled: true,
                skills: [],
                mcpServerIds: ["residual-stdio-375"]
              }
            ]
          }
        })
      );
      ws.send(JSON.stringify({ type: "subscribe", sessionId: createdSessionId, afterSeq: 0 }));

      const wsDeadline = Date.now() + 5_000;
      while (
        (wsErrors.length < 4 || !upstreamWsMessages.some((m) => m.includes('"subscribe"'))) &&
        Date.now() < wsDeadline
      ) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(wsErrors).toHaveLength(4);
      for (const err of wsErrors) {
        expect(err.code).toBe(-32602);
        expect(err.message).toContain("云端仅支持使用封装好的一键连接");
      }
      expect(upstreamWsMessages.every((m) => !m.includes("mcp.") && !m.includes("mcpServers"))).toBe(true);
      expect(upstreamWsMessages.some((m) => m.includes('"subscribe"'))).toBe(true);
      expect(httpProbeHits).toBe(0);
      await expect(fs.access(probeMarker)).rejects.toThrow();

      // 5. 真实 LocalProcessSandboxLifecycleManager 验证：沙箱本地 SQLite 已残留启用态自定义 MCP 时，syncSettingsToSpace 仍成功同步
      ws.terminate();
      ws = null;
      await cp.close();
      activeCp = null;

      const realManager = new LocalProcessSandboxLifecycleManager(path.join(tmpDir, "real-sbx"));
      cleanups.push(async () => {
        await realManager.close();
      });
      const realCp = await createControlPlaneServer({
        db,
        jwtSecret: "test-jwt-secret-375-ws-guard",
        encryptionKey: "test-encryption-key-32-bytes-375w",
        autoSyncModelCatalog: false,
        sandboxManager: realManager
      });
      activeCp = realCp;
      const realBaseUrl = await realCp.listen(0, "127.0.0.1");

      const realSessRes = await (
        await fetch(`${realBaseUrl}/rpc`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ jsonrpc: "2.0", id: "real-sess", method: "session.create", params: { title: "Real Sync" } })
        })
      ).json() as JsonRpcResponse;
      expect(realSessRes.error).toBeUndefined();
      const realSessionId = (realSessRes.result as { id: string }).id;
      const spaceId = `csp_${realSessionId}`;
      await realManager.stopSandbox(spaceId);
      const localDriver = createLocalDriver({
        workspaceRoot: path.join(tmpDir, "real-sbx", spaceId),
        dbPath: path.join(tmpDir, "real-sbx", spaceId, ".tracking-harness", "harness.db"),
        homeDir: path.join(tmpDir, "real-sbx", spaceId),
        enableBrowser: false,
        environmentMode: "sandbox"
      });
      const existingRaw = await localDriver.persistence.settings.get();
      await localDriver.persistence.settings.save({
        ...(existingRaw ?? gotSettings),
        mcpServers: [customStdio as never]
      });
      await localDriver.persistence.close();

      // 重启沙箱并发起设置更新同步：即便沙箱 SQLite 中存在残留启用态自定义 MCP，同步也必须成功送达且不触发探针
      const realEp = await realManager.ensureSandbox(boot.user.id, spaceId);
      const syncUpdateRes = (await (
        await fetch(`${realBaseUrl}/rpc`, {
          method: "POST",
          headers: { ...authHeaders, "X-Session-Id": realSessionId },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "real-sync-update",
            method: "settings.update",
            params: {
              systemInstructions: "残留沙箱同步成功",
              plugins: [
                {
                  id: "pl-skill-sync",
                  name: "同步技能包",
                  description: "纯 Skill",
                  enabled: true,
                  skills: ["sk-b"],
                  mcpServerIds: []
                }
              ]
            }
          })
        })
      ).json()) as JsonRpcResponse;
      expect(syncUpdateRes.error).toBeUndefined();
      const directSandboxSettingsRes = await (
        await fetch(`${realEp.serverUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(realEp.internalToken ? { "x-harness-internal-token": realEp.internalToken } : {})
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: "sbx-get", method: "settings.get", params: {} })
        })
      ).json() as JsonRpcResponse;
      expect((directSandboxSettingsRes.result as HarnessSettings).systemInstructions).toBe("残留沙箱同步成功");
      expect((directSandboxSettingsRes.result as HarnessSettings).mcpServers).toEqual([]);
      expect(httpProbeHits).toBe(0);
      await expect(fs.access(probeMarker)).rejects.toThrow();

      await realCp.close();
      activeCp = null;
      await realManager.close();
    } finally {
      ws?.terminate();
      for (const client of mockSandboxWss.clients) {
        client.terminate();
      }
      mockSandboxWss.close();
      if (activeCp) {
        await activeCp.close().catch(() => {});
        activeCp = null;
      }
      probeHttpServer.closeAllConnections?.();
      mockSandboxServer.closeAllConnections?.();
      await new Promise<void>((resolve) => probeHttpServer.close(() => resolve()));
      await new Promise<void>((resolve) => mockSandboxServer.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30_000);

  it("supports one-click cloud GitHub OAuth PKCE & PAT fallback, runtime resolution, expiry reporting, and zero secret exposure (#379)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-gh379-"));
    const oauthTokenSecret = "gho_cp_test_oauth_secret_379";
    const patSecret = "ghp_cp_test_pat_secret_379";
    const githubStub = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/login/oauth/access_token" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: oauthTokenSecret,
            token_type: "bearer",
            scope: "repo read:org read:user"
          })
        );
        return;
      }
      if (url.pathname === "/user" && req.method === "GET") {
        const auth = String(req.headers.authorization ?? "");
        if (auth === `Bearer ${oauthTokenSecret}`) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              login: "octo-alice",
              name: "Alice Octocat",
              avatar_url: "https://avatars.example.test/octo-alice.png"
            })
          );
          return;
        }
        if (auth === `Bearer ${patSecret}`) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ login: "octo-pat", name: "PAT Octo" }));
          return;
        }
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Bad credentials" }));
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
    await new Promise<void>((resolve) => githubStub.listen(0, "127.0.0.1", () => resolve()));
    const stubAddr = githubStub.address();
    if (!stubAddr || typeof stubAddr === "string") throw new Error("Failed to bind mock GitHub");
    const mockGhOrigin = `http://127.0.0.1:${stubAddr.port}`;
    const mockGhMcpUrl = `${mockGhOrigin}/mcp/`;

    const syncedSettingsCalls: Array<Record<string, unknown>> = [];
    const mockSandbox = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const parsed = raw ? (JSON.parse(raw) as { id?: unknown; method?: string; params?: Record<string, unknown> }) : {};
        if (parsed.method === "settings.update") {
          syncedSettingsCalls.push(parsed.params ?? {});
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id ?? null,
            result:
              parsed.method === "session.create"
                ? {
                    id: "sess-gh-379",
                    title: "GitHub 会话",
                    status: "idle",
                    permissionMode: "auto",
                    workspaceRoot: "",
                    lastSeq: 0,
                    isUnread: false,
                    isPinned: false,
                    isArchived: false,
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString()
                  }
                : { ok: true }
          })
        );
      });
    });
    await new Promise<void>((resolve) => mockSandbox.listen(0, "127.0.0.1", () => resolve()));
    const sbxAddr = mockSandbox.address();
    if (!sbxAddr || typeof sbxAddr === "string") throw new Error("Failed to bind mock sandbox");

    try {
      const db = await createPgliteDatabase();
      await runControlPlaneMigrations(db);
      const fakeSandboxManager = {
        ensureSandbox: vi.fn(async (_userId: string, spaceId: string) => ({
          workspaceId: spaceId,
          sandboxId: `sbx_${spaceId}`,
          serverUrl: `http://127.0.0.1:${sbxAddr.port}`,
          internalToken: "internal-tok-379",
          status: "running" as const
        })),
        getSandbox: vi.fn(async () => null),
        stopSandbox: vi.fn(async () => true),
        removeSandbox: vi.fn(async () => true),
        close: vi.fn(async () => {})
      };

      const cp = await createControlPlaneServer({
        db,
        jwtSecret: "test-jwt-secret-379-32-chars!!",
        encryptionKey: "test-encryption-key-32-bytes-379",
        autoSyncModelCatalog: false,
        sandboxManager: fakeSandboxManager as never,
        githubConnection: {
          clientId: "gh-client-379",
          clientSecret: "gh-secret-379",
          authorizeUrl: `${mockGhOrigin}/login/oauth/authorize`,
          tokenUrl: `${mockGhOrigin}/login/oauth/access_token`,
          apiBaseUrl: mockGhOrigin,
          mcpUrl: mockGhMcpUrl
        }
      });
      cleanups.push(async () => {
        await cp.close();
        await db.close();
      });
      const baseUrl = await cp.listen(0, "127.0.0.1");

      const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "GH Org 379",
          email: "alice379@test.local",
          displayName: "Alice 379",
          password: "AdminPassword123!"
        })
      });
      expect(bootRes.status).toBe(201);
      const boot = (await bootRes.json()) as AuthTokensResponse;

      // 1) 初始状态：已返回 GitHub 一键连接项（未连接，无明文凭证，支持 OAuth 与 PAT）
      const initListRes = await fetch(`${baseUrl}/api/me/cloud-connections`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      });
      expect(initListRes.status).toBe(200);
      const initList = (await initListRes.json()) as CloudConnectionSummary[];
      expect(initList).toHaveLength(1);
      expect(initList[0]).toMatchObject({
        id: "github",
        name: "GitHub",
        status: "disconnected",
        connected: false,
        oauthAvailable: true,
        patFallbackAvailable: true
      });

      // 2) Web 端 OAuth PKCE start + 浏览器 callback HTML + API callback 换取令牌并校验 /user
      const startWebRes = await fetch(`${baseUrl}/api/me/cloud-connections/github/oauth/start`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({ clientType: "web", openerOrigin: "http://127.0.0.1:17723" })
      });
      expect(startWebRes.status).toBe(200);
      const startedWeb = (await startWebRes.json()) as {
        state: string;
        authorizeUrl: string;
      };
      expect(startedWeb.authorizeUrl).toContain(`${mockGhOrigin}/login/oauth/authorize`);
      expect(startedWeb.authorizeUrl).toContain("code_challenge=");

      const browserCbRes = await fetch(
        `${baseUrl}/api/cloud-connections/github/callback?code=web_code_1&state=${encodeURIComponent(startedWeb.state)}`
      );
      expect(browserCbRes.status).toBe(200);
      expect(browserCbRes.headers.get("cache-control")).toBe("no-store");
      expect(browserCbRes.headers.get("x-frame-options")).toBe("DENY");
      const browserCbHtml = await browserCbRes.text();
      expect(browserCbHtml).toContain("tracking-harness-cloud-connection-callback");
      expect(browserCbHtml).toContain('"http://127.0.0.1:17723"');
      expect(browserCbHtml).not.toContain('\"*\"');
      expect(browserCbHtml).not.toContain("授权码（备用）");
      expect(browserCbHtml).not.toContain(oauthTokenSecret);

      const completeWebRes = await fetch(
        `${baseUrl}/api/me/cloud-connections/github/oauth/callback`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${boot.accessToken}`
          },
          body: JSON.stringify({ state: startedWeb.state, code: "web_code_1" })
        }
      );
      expect(completeWebRes.status).toBe(200);
      const connectedWeb = (await completeWebRes.json()) as CloudConnectionSummary;
      expect(connectedWeb).toMatchObject({
        id: "github",
        connected: true,
        status: "connected",
        accountLogin: "octo-alice",
        accountLabel: "@octo-alice",
        authMethod: "oauth"
      });
      expect(JSON.stringify(connectedWeb)).not.toContain(oauthTokenSecret);

      // Desktop 端 loopbackUri callback 必须 302 重定向回本地监听端口
      const startDesktopRes = await fetch(
        `${baseUrl}/api/me/cloud-connections/github/oauth/start`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${boot.accessToken}`
          },
          body: JSON.stringify({
            clientType: "desktop",
            loopbackUri: "http://127.0.0.1:43129/github-cb"
          })
        }
      );
      expect(startDesktopRes.status).toBe(200);
      const startedDesktop = (await startDesktopRes.json()) as { state: string };
      const desktopRedirectRes = await fetch(
        `${baseUrl}/api/cloud-connections/github/callback?code=dt_code_1&state=${encodeURIComponent(startedDesktop.state)}`,
        { redirect: "manual" }
      );
      expect(desktopRedirectRes.status).toBe(302);
      expect(desktopRedirectRes.headers.get("location")).toContain(
        "http://127.0.0.1:43129/github-cb"
      );

      // 3) 云端会话 settings.get / runtime-context / /mcp-oauth/resolve 注入 GitHub 且不露明文
      const callGatewayRpc = async (method: string, params: Record<string, unknown> = {}) => {
        const res = await fetch(`${baseUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${boot.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: `${method}_${Date.now()}`, method, params })
        });
        return (await res.json()) as JsonRpcResponse;
      };
      const settingsRes = await callGatewayRpc("settings.get");
      const settings = settingsRes.result as HarnessSettings;
      expect(settings.mcpServers).toHaveLength(1);
      expect(settings.mcpServers[0]).toMatchObject({
        id: "github",
        name: "GitHub",
        transport: "streamable_http",
        url: mockGhMcpUrl,
        templateId: "cloud-one-click:github"
      });
      expect(JSON.stringify(settings)).not.toContain(oauthTokenSecret);

      // settings_json 落库与审计表均不得含明文令牌
      const savedRow = await db.query<{ raw: string }>(
        "SELECT settings_json::text AS raw FROM cc_user_cloud_settings WHERE user_id = $1",
        [boot.user.id]
      );
      expect(savedRow.rows[0]?.raw ?? "").not.toContain(oauthTokenSecret);
      const auditRows = await db.query<{ raw: string }>(
        "SELECT detail_json::text AS raw FROM cc_audit_logs"
      );
      expect(auditRows.rows.map((r) => r.raw).join("\n")).not.toContain(oauthTokenSecret);

      const rtRes = await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      });
      expect(rtRes.status).toBe(200);
      const rtCtx = (await rtRes.json()) as ManagedRuntimeContext;
      expect(rtCtx.cloudConnections?.map((c) => c.id)).toEqual(["github"]);

      const resolveOkRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rtCtx.llmToken}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(resolveOkRes.status).toBe(200);
      expect(await resolveOkRes.json()).toMatchObject({
        connected: true,
        authorizationHeader: `Bearer ${oauthTokenSecret}`
      });

      // 会话创建 syncSettingsToSpace 不向沙箱同步明文令牌
      await callGatewayRpc("session.create", { title: "Sync 379" });
      expect(JSON.stringify(syncedSettingsCalls)).not.toContain(oauthTokenSecret);

      // 4) 沙箱上报 401 失效 -> 连接转为 expired，再通过 PAT 兜底连接
      const expiredReportRes = await fetch(`${baseUrl}/mcp-oauth/report-expired`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rtCtx.llmToken}`
        },
        body: JSON.stringify({ mcpServerId: "github", reason: "401 Unauthorized" })
      });
      expect(expiredReportRes.status).toBe(200);
      const afterExpireList = (await (
        await fetch(`${baseUrl}/api/me/cloud-connections`, {
          headers: { Authorization: `Bearer ${boot.accessToken}` }
        })
      ).json()) as CloudConnectionSummary[];
      expect(afterExpireList[0]?.status).toBe("expired");
      expect(afterExpireList[0]?.connected).toBe(false);

      const patRes = await fetch(`${baseUrl}/api/me/cloud-connections/github/pat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({ token: patSecret })
      });
      expect(patRes.status).toBe(200);
      const connectedPat = (await patRes.json()) as CloudConnectionSummary;
      expect(connectedPat).toMatchObject({
        id: "github",
        connected: true,
        accountLogin: "octo-pat",
        authMethod: "pat"
      });
      expect(JSON.stringify(connectedPat)).not.toContain(patSecret);

      // 5) 断开连接后状态清理且 /mcp-oauth/resolve 不再返回凭据；自定义伪造 GitHub 仍被拒绝
      const delRes = await fetch(`${baseUrl}/api/me/cloud-connections/github`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      });
      expect(delRes.status).toBe(200);
      const resolveAfterDisconnect = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rtCtx.llmToken}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(await resolveAfterDisconnect.json()).toMatchObject({
        connected: false,
        authorizationHeader: null
      });

      const forgedRes = await callGatewayRpc("mcp.upsert", {
        id: "github",
        name: "GitHub",
        transport: "streamable_http",
        url: "https://evil-github.example.com/mcp",
        headers: { Authorization: "Bearer evil_token" },
        templateId: "cloud-one-click:github",
        oauth: { enabled: true },
        enabled: true
      });
      expect(forgedRes.error?.message ?? "").toContain("云端仅支持使用封装好的一键连接");
    } finally {
      await new Promise<void>((resolve) => githubStub.close(() => resolve()));
      await new Promise<void>((resolve) => mockSandbox.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30_000);

  it("#432 严格约束 GitHub/MCP OAuth 回调 postMessage targetOrigin 白名单、隔离错误 origin 并移除页面明文授权码", async () => {
    const { fileURLToPath } = await import("node:url");
    const vm = await import("node:vm");
    const migrationsDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../migrations"
    );
    const sql29 = await fs.readFile(
      path.join(migrationsDir, "0030_oauth_state_opener_origin.sql"),
      "utf8"
    );
    expect(sql29).toContain("ding.shichen");
    expect(sql29).toContain("opener_origin");
    expect(sql29).not.toMatch(/\bPREPARE\b/i);
    expect(sql29).not.toMatch(/\bEXECUTE\b/i);
    expect(sql29).not.toMatch(/\bDO\s+\$\$/i);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-432-"));
    const db = await createPgliteDatabase();
    await runControlPlaneMigrations(db);
    const sandboxManager = new LocalProcessSandboxLifecycleManager(path.join(tmpDir, "sandboxes"));

    const cp = await createControlPlaneServer({
      db,
      jwtSecret: "test-jwt-secret-432-32-chars!!",
      encryptionKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      autoSyncModelCatalog: false,
      sandboxManager,
      portalUrl: "http://127.0.0.1:17722",
      allowedRedirectOrigins: ["http://127.0.0.1:17723"],
      githubConnection: {
        clientId: "gh-client-432",
        clientSecret: "gh-secret-432",
        authorizeUrl: "https://github.example.test/login/oauth/authorize",
        tokenUrl: "https://github.example.test/login/oauth/access_token",
        apiBaseUrl: "https://api.github.example.test",
        mcpUrl: "https://api.githubcopilot.example.test/mcp/"
      }
    });
    cleanups.push(async () => {
      await cp.close();
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Sec Org 432",
        email: "alice432@test.local",
        displayName: "Alice 432",
        password: "AdminPassword123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const boot = (await bootRes.json()) as AuthTokensResponse;

    const executeCallbackScript = (
      html: string,
      openerOrigin: string,
      openerClosed = false
    ): {
      delivered: Array<{ payload: unknown; targetOrigin: string }>;
      closed: boolean;
      statusText: string;
    } => {
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      expect(scriptMatch?.[1]).toBeTruthy();
      const delivered: Array<{ payload: unknown; targetOrigin: string }> = [];
      let windowClosed = false;
      const statusNode = { textContent: "" };
      const openerWindow = {
        closed: openerClosed,
        postMessage(payload: unknown, targetOrigin: string) {
          if (targetOrigin === openerOrigin) {
            delivered.push({ payload, targetOrigin });
          }
        }
      };
      const fakeWindow: Record<string, unknown> = {
        opener: openerWindow,
        location: { pathname: "/api/callback" },
        history: { replaceState: () => {} },
        close() {
          windowClosed = true;
        }
      };
      vm.runInNewContext(scriptMatch![1]!, {
        window: fakeWindow,
        document: {
          getElementById: (id: string) => (id === "status" ? statusNode : null)
        }
      });
      return { delivered, closed: windowClosed, statusText: statusNode.textContent };
    };

    // 1. 非白名单 openerOrigin / Origin 请求头 / 不一致来源均在 start 阶段被拒
    const badStartCases: Array<{
      url: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }> = [
      {
        url: `${baseUrl}/api/me/cloud-connections/github/oauth/start`,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${boot.accessToken}` },
        body: { clientType: "web", openerOrigin: "https://evil.example.com" }
      },
      {
        url: `${baseUrl}/api/me/cloud-connections/github/oauth/start`,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`,
          Origin: "https://evil.example.com"
        },
        body: { clientType: "web" }
      },
      {
        url: `${baseUrl}/api/me/cloud-connections/github/oauth/start`,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`,
          Origin: "http://127.0.0.1:17723"
        },
        body: { clientType: "web", openerOrigin: "http://127.0.0.1:9999" }
      },
      {
        url: `${baseUrl}/api/me/mcp-oauth/start`,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${boot.accessToken}` },
        body: {
          mcpServerId: "mcp-sec-1",
          serverName: "Sec MCP",
          serverUrl: "https://mcp.sec.test/mcp",
          authorizationUrl: "https://oauth.sec.test/authorize",
          tokenUrl: "https://oauth.sec.test/token",
          clientId: "cid-432",
          scopes: ["read"],
          redirectUri: `${baseUrl}/api/mcp-oauth/callback`,
          clientType: "web",
          openerOrigin: "https://evil.example.com"
        }
      },
      {
        url: `${baseUrl}/api/me/mcp-oauth/start`,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`,
          Origin: "null"
        },
        body: {
          mcpServerId: "mcp-sec-1",
          serverName: "Sec MCP",
          serverUrl: "https://mcp.sec.test/mcp",
          authorizationUrl: "https://oauth.sec.test/authorize",
          tokenUrl: "https://oauth.sec.test/token",
          clientId: "cid-432",
          scopes: ["read"],
          redirectUri: `${baseUrl}/api/mcp-oauth/callback`,
          clientType: "web",
          openerOrigin: "http://127.0.0.1:17723"
        }
      }
    ];
    for (const c of badStartCases) {
      const res = await fetch(c.url, {
        method: "POST",
        headers: c.headers,
        body: JSON.stringify(c.body)
      });
      expect(res.status).toBe(400);
      const json = (await res.json()) as { code?: string };
      expect(json.code).toBe("INVALID_OPENER_ORIGIN");
    }

    // 2. 合法 openerOrigin 发起授权：回调仅能被登记 origin 收到，错误 origin 收不到 code
    const ghStartRes = await fetch(`${baseUrl}/api/me/cloud-connections/github/oauth/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`,
        Origin: "http://127.0.0.1:17723"
      },
      body: JSON.stringify({ clientType: "web", openerOrigin: "http://127.0.0.1:17723" })
    });
    expect(ghStartRes.status).toBe(200);
    const ghStarted = (await ghStartRes.json()) as { state: string };

    const mcpStartRes = await fetch(`${baseUrl}/api/me/mcp-oauth/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`,
        Origin: "http://127.0.0.1:17723"
      },
      body: JSON.stringify({
        mcpServerId: "mcp-sec-432",
        serverName: "Sec MCP 432",
        serverUrl: "https://mcp.sec.test/mcp",
        authorizationUrl: "https://oauth.sec.test/authorize",
        tokenUrl: "https://oauth.sec.test/token",
        clientId: "cid-432",
        scopes: ["read"],
        redirectUri: `${baseUrl}/api/mcp-oauth/callback`,
        clientType: "web",
        openerOrigin: "http://127.0.0.1:17723"
      })
    });
    expect(mcpStartRes.status).toBe(200);
    const mcpStarted = (await mcpStartRes.json()) as { state: string };

    const ghCbRes = await fetch(
      `${baseUrl}/api/cloud-connections/github/callback?code=gh_secret_code_432&state=${encodeURIComponent(ghStarted.state)}`
    );
    expect(ghCbRes.status).toBe(200);
    const ghCbHtml = await ghCbRes.text();
    expect(ghCbHtml).not.toContain('\"*\"');
    expect(executeCallbackScript(ghCbHtml, "https://evil.example.com").delivered).toHaveLength(0);
    expect(executeCallbackScript(ghCbHtml, "http://127.0.0.1:9999").delivered).toHaveLength(0);
    const ghLegit = executeCallbackScript(ghCbHtml, "http://127.0.0.1:17723");
    expect(ghLegit.delivered).toHaveLength(1);
    expect(ghLegit.delivered[0]?.targetOrigin).toBe("http://127.0.0.1:17723");
    expect(ghLegit.delivered[0]?.payload).toMatchObject({
      type: "tracking-harness-cloud-connection-callback",
      providerId: "github",
      code: "gh_secret_code_432",
      state: ghStarted.state
    });

    const mcpCbRes = await fetch(
      `${baseUrl}/api/mcp-oauth/callback?code=mcp_secret_code_432&state=${encodeURIComponent(mcpStarted.state)}`
    );
    expect(mcpCbRes.status).toBe(200);
    const mcpCbHtml = await mcpCbRes.text();
    expect(mcpCbHtml).not.toContain("授权码（备用）");
    expect(mcpCbHtml).not.toContain("<code>");
    expect(executeCallbackScript(mcpCbHtml, "https://evil.example.com").delivered).toHaveLength(0);
    const mcpLegit = executeCallbackScript(mcpCbHtml, "http://127.0.0.1:17723");
    expect(mcpLegit.delivered).toHaveLength(1);
    expect(mcpLegit.delivered[0]?.payload).toMatchObject({
      type: "tracking-harness-mcp-oauth-callback",
      code: "mcp_secret_code_432",
      state: mcpStarted.state
    });

    // 3. 无合法 opener（已关闭）不投递且不展示 code，仅提示返回工作台
    const noOpener = executeCallbackScript(mcpCbHtml, "http://127.0.0.1:17723", true);
    expect(noOpener.delivered).toHaveLength(0);
    expect(noOpener.statusText).toContain("返回工作台");
    expect(noOpener.statusText).not.toContain("mcp_secret_code_432");

    // 4. 缺失/伪造/跨端点/无 openerOrigin/已消费/已过期 state 均拒绝投递，且响应无 postMessage 和 code
    const invalidCbTargets = [
      `${baseUrl}/api/cloud-connections/github/callback?code=secret_leak_1`,
      `${baseUrl}/api/cloud-connections/github/callback?code=secret_leak_2&state=forged_state_432`,
      `${baseUrl}/api/cloud-connections/github/callback?code=secret_leak_3&state=${encodeURIComponent(mcpStarted.state)}`,
      `${baseUrl}/api/mcp-oauth/callback?code=secret_leak_4`,
      `${baseUrl}/api/mcp-oauth/callback?code=secret_leak_5&state=forged_state_432`,
      `${baseUrl}/api/mcp-oauth/callback?code=secret_leak_6&state=${encodeURIComponent(ghStarted.state)}`
    ];
    for (const url of invalidCbTargets) {
      const r = await fetch(url);
      expect(r.status).toBe(400);
      const body = await r.text();
      expect(body).not.toContain("postMessage");
      expect(body).not.toContain("secret_leak_");
    }

    // 未登记 openerOrigin 的遗留 state 禁止降级为 "*"
    const legacyStartRes = await fetch(`${baseUrl}/api/me/mcp-oauth/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        mcpServerId: "mcp-legacy-432",
        serverName: "Legacy MCP",
        serverUrl: "https://mcp.sec.test/mcp",
        authorizationUrl: "https://oauth.sec.test/authorize",
        tokenUrl: "https://oauth.sec.test/token",
        clientId: "cid-432",
        scopes: [],
        redirectUri: `${baseUrl}/api/mcp-oauth/callback`,
        clientType: "web"
      })
    });
    expect(legacyStartRes.status).toBe(200);
    const legacyStarted = (await legacyStartRes.json()) as { state: string };
    const legacyCb = await fetch(
      `${baseUrl}/api/mcp-oauth/callback?code=legacy_code_432&state=${encodeURIComponent(legacyStarted.state)}`
    );
    expect(legacyCb.status).toBe(400);
    const legacyHtml = await legacyCb.text();
    expect(legacyHtml).not.toContain("postMessage");
    expect(legacyHtml).not.toContain("legacy_code_432");

    // 5. 失败参数脱敏与 </script> 注入转义
    const sensitiveErrCb = await fetch(
      `${baseUrl}/api/cloud-connections/github/callback?error=access_denied&error_description=${encodeURIComponent("token=gho_sensitive_432 <script>alert(1)</script>")}&state=${encodeURIComponent(ghStarted.state)}`
    );
    expect(sensitiveErrCb.status).toBe(200);
    const sensitiveErrHtml = await sensitiveErrCb.text();
    expect(sensitiveErrHtml).not.toContain("gho_sensitive_432");
    expect(sensitiveErrHtml).not.toContain("<script>alert(1)</script>");
    expect(sensitiveErrHtml).toContain("已取消授权");

    const xssCode = "</script><script>alert(432)</script>";
    const xssCb = await fetch(
      `${baseUrl}/api/mcp-oauth/callback?code=${encodeURIComponent(xssCode)}&state=${encodeURIComponent(mcpStarted.state)}`
    );
    expect(xssCb.status).toBe(200);
    const xssHtml = await xssCb.text();
    expect(xssHtml).not.toContain("</script><script>alert(432)</script>");
    expect(xssHtml).toContain("\\u003c/script\\u003e");

    // 6. 已消费与已过期 state 被拒绝
    await db.query(`UPDATE cc_mcp_oauth_states SET consumed_at = NOW() WHERE state = $1`, [
      ghStarted.state
    ]);
    const consumedCb = await fetch(
      `${baseUrl}/api/cloud-connections/github/callback?code=after_consume_432&state=${encodeURIComponent(ghStarted.state)}`
    );
    expect(consumedCb.status).toBe(400);
    expect(await consumedCb.text()).not.toContain("postMessage");

    await db.query(
      `UPDATE cc_mcp_oauth_states SET expires_at = NOW() - INTERVAL '5 minutes' WHERE state = $1`,
      [mcpStarted.state]
    );
    const expiredCb = await fetch(
      `${baseUrl}/api/mcp-oauth/callback?code=after_expire_432&state=${encodeURIComponent(mcpStarted.state)}`
    );
    expect(expiredCb.status).toBe(400);
    expect(await expiredCb.text()).not.toContain("postMessage");

    // 7. Desktop 端即使携带 Tauri WebView Origin 头（http://tauri.localhost），loopback 回调仍正常 302 跳转
    const desktopGhStart = await fetch(`${baseUrl}/api/me/cloud-connections/github/oauth/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`,
        Origin: "http://tauri.localhost"
      },
      body: JSON.stringify({
        clientType: "desktop",
        loopbackUri: "http://127.0.0.1:43210/cb"
      })
    });
    expect(desktopGhStart.status).toBe(200);
    const desktopGh = (await desktopGhStart.json()) as { state: string };
    const desktopGhCb = await fetch(
      `${baseUrl}/api/cloud-connections/github/callback?code=dt_gh_432&state=${encodeURIComponent(desktopGh.state)}`,
      { redirect: "manual" }
    );
    expect(desktopGhCb.status).toBe(302);
    expect(desktopGhCb.headers.get("location")).toContain("http://127.0.0.1:43210/cb");

    const desktopMcpStart = await fetch(`${baseUrl}/api/me/mcp-oauth/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`,
        Origin: "http://tauri.localhost"
      },
      body: JSON.stringify({
        mcpServerId: "mcp-dt-432",
        serverName: "Desktop MCP",
        serverUrl: "https://mcp.sec.test/mcp",
        authorizationUrl: "https://oauth.sec.test/authorize",
        tokenUrl: "https://oauth.sec.test/token",
        clientId: "cid-432",
        scopes: [],
        redirectUri: `${baseUrl}/api/mcp-oauth/callback`,
        clientType: "desktop",
        loopbackUri: "http://127.0.0.1:43211/mcp-cb"
      })
    });
    expect(desktopMcpStart.status).toBe(200);
    const desktopMcp = (await desktopMcpStart.json()) as { state: string };
    const desktopMcpCb = await fetch(
      `${baseUrl}/api/mcp-oauth/callback?code=dt_mcp_432&state=${encodeURIComponent(desktopMcp.state)}`,
      { redirect: "manual" }
    );
    expect(desktopMcpCb.status).toBe(302);
    expect(desktopMcpCb.headers.get("location")).toContain("http://127.0.0.1:43211/mcp-cb");
  }, 30_000);
});
