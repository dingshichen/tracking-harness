import { afterEach, describe, expect, it } from "vitest";
import type {
  AuthTokensResponse,
  EffectiveCatalogResponse,
  ManagedRuntimeContext,
  WebToolProviderSummary
} from "@tracking-harness/protocol";
import { createControlPlaneServer, createPgliteDatabase } from "../index.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("control-plane web tools governance and DeepSeek adapter", () => {
  it("supports provider CRUD with encryption/linked-key reuse, DeepSeek search/fetch proxy, fallback, SSRF/RBAC/policy enforcement and usage logs", async () => {
    const db = await createPgliteDatabase();
    cleanups.push(() => db.close());

    const upstreamCalls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    let searchBehavior: "ok" | "rate_limit_then_ok" = "ok";
    let fetchBehavior: "ok" | "404" = "ok";

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      upstreamCalls.push({ url, headers, body });

      if (url.endsWith("/v1/tools/search")) {
        if (searchBehavior === "rate_limit_then_ok" && url.startsWith("https://primary.deepseek.test")) {
          return new Response(JSON.stringify({ error: { message: "Too many requests" } }), {
            status: 429,
            headers: { "Content-Type": "application/json" }
          });
        }
        return new Response(
          JSON.stringify({
            results: [
              {
                rerank_score: 2.65,
                title: "DeepSeek Search API 文档",
                url: "https://api-docs.deepseek.com/zh-cn/guides/search/",
                snippet: "DeepSeek 搜索接口返回摘要",
                summary: "较长的 DeepSeek 搜索模型摘要",
                content: body.need_content ? "完整正文内容" : ""
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.endsWith("/v1/tools/fetch")) {
        if (fetchBehavior === "404") {
          return new Response("Not found", { status: 404 });
        }
        return new Response(
          JSON.stringify({
            title: "DeepSeek Web Tools 指南",
            content: "# Web Tools\n\n" + "A".repeat(800)
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response("Unexpected URL", { status: 500 });
    };

    const cp = await createControlPlaneServer({
      db,
      jwtSecret: "test-jwt-secret-web-tools",
      encryptionKey: "test-enc-key-web-tools",
      fetchImpl: mockFetch,
      autoSyncModelCatalog: false
    });
    cleanups.push(() => cp.close());

    // 1. 初始化组织管理员、创建审计员与普通成员
    const bootRes = await cp.app.inject({
      method: "POST",
      url: "/api/auth/bootstrap",
      payload: {
        orgName: "WebTools Org",
        email: "admin@wt.test",
        displayName: "Admin",
        password: "Password123!"
      }
    });
    expect(bootRes.statusCode).toBe(201);
    const adminTokens = bootRes.json<AuthTokensResponse>();
    const adminAuth = { authorization: `Bearer ${adminTokens.accessToken}` };

    const createAuditorRes = await cp.app.inject({
      method: "POST",
      url: "/api/admin/users",
      headers: adminAuth,
      payload: {
        email: "auditor@wt.test",
        displayName: "Auditor",
        password: "Password123!",
        orgRole: "auditor"
      }
    });
    expect(createAuditorRes.statusCode).toBe(201);

    const createMemberRes = await cp.app.inject({
      method: "POST",
      url: "/api/admin/users",
      headers: adminAuth,
      payload: {
        email: "member@wt.test",
        displayName: "Member",
        password: "Password123!",
        orgRole: "member"
      }
    });
    expect(createMemberRes.statusCode).toBe(201);

    const auditorTokens = (
      await cp.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: "auditor@wt.test", password: "Password123!" }
      })
    ).json<AuthTokensResponse>();
    const auditorAuth = { authorization: `Bearer ${auditorTokens.accessToken}` };

    const memberTokens = (
      await cp.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: "member@wt.test", password: "Password123!" }
      })
    ).json<AuthTokensResponse>();
    const memberAuth = { authorization: `Bearer ${memberTokens.accessToken}` };

    // 2. 创建组织级 DeepSeek 模型供应商（含加密密钥），验证联动复用 + 绝不泄露明文密钥
    const llmProvRes = await cp.app.inject({
      method: "POST",
      url: "/api/admin/providers",
      headers: adminAuth,
      payload: {
        name: "Org DeepSeek LLM",
        type: "deepseek",
        baseUrl: "https://api.deepseek.com",
        apiKey: "sk-deepseek-linked-secret-9999",
        enabled: true
      }
    });
    expect(llmProvRes.statusCode).toBe(201);
    const llmProvId = llmProvRes.json<{ id: string }>().id;

    // 新建主联网供应商（direct Key）与回退联网供应商（复用组织 DeepSeek 密钥）
    const primaryRes = await cp.app.inject({
      method: "POST",
      url: "/api/admin/web-tools/providers",
      headers: adminAuth,
      payload: {
        name: "DeepSeek 主通道",
        type: "deepseek",
        baseUrl: "https://primary.deepseek.test/v1",
        credentialSource: "direct",
        apiKey: "sk-primary-secret-1234",
        enabled: true
      }
    });
    expect(primaryRes.statusCode).toBe(201);
    const primaryProvider = primaryRes.json<WebToolProviderSummary>();
    expect(primaryProvider.apiKeyMasked).toBe("sk-p...1234");
    expect(JSON.stringify(primaryProvider)).not.toContain("sk-primary-secret-1234");

    const linkedRes = await cp.app.inject({
      method: "POST",
      url: "/api/admin/web-tools/providers",
      headers: adminAuth,
      payload: {
        name: "DeepSeek 复用密钥通道",
        type: "deepseek",
        baseUrl: "https://fallback.deepseek.test",
        credentialSource: "linked_llm_provider",
        linkedLlmProviderId: llmProvId,
        enabled: true
      }
    });
    expect(linkedRes.statusCode).toBe(201);
    const linkedProvider = linkedRes.json<WebToolProviderSummary>();
    expect(linkedProvider.linkedLlmProviderId).toBe(llmProvId);
    expect(linkedProvider.linkedLlmProviderName).toBe("Org DeepSeek LLM");
    expect(JSON.stringify(linkedProvider)).not.toContain("sk-deepseek-linked-secret-9999");

    // 验证 RBAC：member 禁止读取/修改，auditor 只读不可写
    expect(
      (await cp.app.inject({ method: "GET", url: "/api/admin/web-tools/providers", headers: memberAuth }))
        .statusCode
    ).toBe(403);
    expect(
      (await cp.app.inject({ method: "GET", url: "/api/admin/web-tools/providers", headers: auditorAuth }))
        .statusCode
    ).toBe(200);
    expect(
      (
        await cp.app.inject({
          method: "PATCH",
          url: "/api/admin/web-tools/config",
          headers: auditorAuth,
          payload: { enabled: true }
        })
      ).statusCode
    ).toBe(403);

    // 3. 测试连通性检测
    const checkRes = await cp.app.inject({
      method: "POST",
      url: `/api/admin/web-tools/providers/${linkedProvider.id}/check`,
      headers: adminAuth
    });
    expect(checkRes.statusCode).toBe(200);
    expect(checkRes.json<{ ok: boolean }>().ok).toBe(true);
    expect(upstreamCalls.at(-1)?.url).toBe("https://fallback.deepseek.test/v1/tools/search");
    expect(upstreamCalls.at(-1)?.headers.get("authorization")).toBe("Bearer sk-deepseek-linked-secret-9999");

    // 4. 更新组织联网工具策略，启用总开关并配置回退链与域名黑名单
    const cfgPatchRes = await cp.app.inject({
      method: "PATCH",
      url: "/api/admin/web-tools/config",
      headers: adminAuth,
      payload: {
        enabled: true,
        searchEnabled: true,
        fetchEnabled: true,
        defaultSearchProviderId: primaryProvider.id,
        defaultFetchProviderId: linkedProvider.id,
        fallbackSearchProviderIds: [linkedProvider.id],
        defaultSearchCount: 8,
        maxFetchContentChars: 1000,
        denyDomainPatterns: ["*.blocked.example"]
      }
    });
    expect(cfgPatchRes.statusCode).toBe(200);

    // 5. 验证 /api/me/runtime-context 与 /api/me/catalog 正确下发且绝对不含密钥
    const catalogRes = await cp.app.inject({
      method: "GET",
      url: "/api/me/catalog",
      headers: memberAuth
    });
    expect(catalogRes.statusCode).toBe(200);
    const catalogJson = catalogRes.json<EffectiveCatalogResponse>();
    expect(catalogJson.webTools?.enabled).toBe(true);
    expect(catalogJson.webTools?.searchEnabled).toBe(true);
    expect(catalogJson.webTools?.fetchEnabled).toBe(true);
    expect(catalogJson.webTools?.searchProviderName).toBe("DeepSeek 主通道");
    expect(JSON.stringify(catalogJson)).not.toContain("sk-primary-secret-1234");
    expect(JSON.stringify(catalogJson)).not.toContain("sk-deepseek-linked-secret-9999");

    const rtRes = await cp.app.inject({
      method: "GET",
      url: "/api/me/runtime-context?workspaceId=local-desktop",
      headers: memberAuth
    });
    expect(rtRes.statusCode).toBe(200);
    const rtJson = rtRes.json<ManagedRuntimeContext>();
    expect(rtJson.webTools?.enabled).toBe(true);
    expect(rtJson.webTools?.gatewayBaseUrl).toMatch(/\/web-tools$/);
    expect(rtJson.llmToken).toBeTruthy();
    expect(JSON.stringify(rtJson)).not.toContain("sk-primary-secret-1234");
    expect(JSON.stringify(rtJson)).not.toContain("sk-deepseek-linked-secret-9999");

    // 6. 验证 /web-tools/search 正常调用 + BaseURL /v1 去重 + 429 自动回退
    const gwAuth = { authorization: `Bearer ${rtJson.llmToken!}` };
    const searchOkRes = await cp.app.inject({
      method: "POST",
      url: "/web-tools/search",
      headers: gwAuth,
      payload: {
        query: "DeepSeek Search API",
        oriQuestion: "DeepSeek 搜索怎么用？",
        needContent: true
      }
    });
    expect(searchOkRes.statusCode).toBe(200);
    const searchPayload = searchOkRes.json<{
      providerId: string;
      results: Array<{ score?: number; title: string; content?: string }>;
    }>();
    expect(searchPayload.providerId).toBe(primaryProvider.id);
    expect(searchPayload.results[0]?.score).toBe(2.65);
    expect(searchPayload.results[0]?.content).toBe("完整正文内容");
    expect(upstreamCalls.at(-1)?.url).toBe("https://primary.deepseek.test/v1/tools/search");

    searchBehavior = "rate_limit_then_ok";
    const searchFallbackRes = await cp.app.inject({
      method: "POST",
      url: "/web-tools/search",
      headers: gwAuth,
      payload: { query: "fallback check" }
    });
    expect(searchFallbackRes.statusCode).toBe(200);
    expect(searchFallbackRes.json<{ providerId: string }>().providerId).toBe(linkedProvider.id);
    searchBehavior = "ok";

    // 7. 验证 /web-tools/fetch 正常抓取、404 语义、SSRF 拦截、域名黑名单拦截
    const fetchOkRes = await cp.app.inject({
      method: "POST",
      url: "/web-tools/fetch",
      headers: gwAuth,
      payload: { url: "https://api-docs.deepseek.com/zh-cn/guides/web_tools/", maxChars: 500 }
    });
    expect(fetchOkRes.statusCode).toBe(200);
    const fetchPayload = fetchOkRes.json<{ title: string; content: string; truncated: boolean }>();
    expect(fetchPayload.title).toBe("DeepSeek Web Tools 指南");
    expect(fetchPayload.truncated).toBe(true);
    expect(fetchPayload.content.length).toBe(500);

    fetchBehavior = "404";
    const fetch404Res = await cp.app.inject({
      method: "POST",
      url: "/web-tools/fetch",
      headers: gwAuth,
      payload: { url: "https://example.com/missing" }
    });
    expect(fetch404Res.statusCode).toBe(404);
    expect(fetch404Res.json<{ code: string }>().code).toBe("PAGE_NOT_FOUND");
    fetchBehavior = "ok";

    // SSRF 拦截
    const ssrfRes = await cp.app.inject({
      method: "POST",
      url: "/web-tools/fetch",
      headers: gwAuth,
      payload: { url: "http://169.254.169.254/latest/meta-data/" }
    });
    expect(ssrfRes.statusCode).toBe(403);
    expect(ssrfRes.json<{ code: string }>().code).toBe("URL_BLOCKED");

    // 组织域名黑名单拦截
    const domainDenyRes = await cp.app.inject({
      method: "POST",
      url: "/web-tools/fetch",
      headers: gwAuth,
      payload: { url: "https://sub.blocked.example/secret" }
    });
    expect(domainDenyRes.statusCode).toBe(403);
    expect(domainDenyRes.json<{ code: string }>().code).toBe("DOMAIN_BLOCKED");

    // 8. 验证组织 deniedTools 在网关侧硬拦截与运行时配置裁剪
    await cp.app.inject({
      method: "PATCH",
      url: "/api/admin/organization",
      headers: adminAuth,
      payload: { deniedTools: ["web_fetch"] }
    });
    const rtAfterDeny = (
      await cp.app.inject({
        method: "GET",
        url: "/api/me/runtime-context",
        headers: memberAuth
      })
    ).json<ManagedRuntimeContext>();
    expect(rtAfterDeny.webTools?.searchEnabled).toBe(true);
    expect(rtAfterDeny.webTools?.fetchEnabled).toBe(false);

    const deniedFetchRes = await cp.app.inject({
      method: "POST",
      url: "/web-tools/fetch",
      headers: gwAuth,
      payload: { url: "https://example.com" }
    });
    expect(deniedFetchRes.statusCode).toBe(403);
    expect(deniedFetchRes.json<{ code: string }>().code).toBe("TOOL_DENIED_BY_POLICY");

    // 9. 验证调用统计汇总、服务端分页过滤、审计日志无明文密钥
    const usageRes = await cp.app.inject({
      method: "GET",
      url: "/api/admin/web-tools/usage?range=30d&limit=2&offset=0",
      headers: auditorAuth
    });
    expect(usageRes.statusCode).toBe(200);
    const usageBody = usageRes.json<{
      stats: { totalRequests: number; searchRequests: number; fetchRequests: number; deniedCount: number; notFoundCount: number };
      logs: Array<{ queryOrDomain: string }>;
      total: number;
    }>();
    expect(usageBody.stats.totalRequests).toBeGreaterThanOrEqual(6);
    expect(usageBody.stats.searchRequests).toBe(2);
    expect(usageBody.stats.notFoundCount).toBe(1);
    expect(usageBody.stats.deniedCount).toBe(3);
    expect(usageBody.total).toBe(usageBody.stats.totalRequests);
    expect(usageBody.logs).toHaveLength(2);

    const usagePage2Res = await cp.app.inject({
      method: "GET",
      url: "/api/admin/web-tools/usage?range=30d&toolName=web_search&status=ok&limit=1&offset=1",
      headers: auditorAuth
    });
    expect(usagePage2Res.statusCode).toBe(200);
    const usagePage2Body = usagePage2Res.json<{
      stats: { totalRequests: number };
      logs: Array<{ queryOrDomain: string; toolName: string; status: string }>;
      total: number;
    }>();
    expect(usagePage2Body.stats.totalRequests).toBe(usageBody.stats.totalRequests);
    expect(usagePage2Body.total).toBe(2);
    expect(usagePage2Body.logs).toHaveLength(1);
    expect(usagePage2Body.logs[0]?.toolName).toBe("web_search");
    expect(usagePage2Body.logs[0]?.status).toBe("ok");

    const auditRes = await cp.app.inject({
      method: "GET",
      url: "/api/admin/audit-logs",
      headers: auditorAuth
    });
    const auditRaw = auditRes.body;
    expect(auditRaw).not.toContain("sk-primary-secret-1234");
    expect(auditRaw).not.toContain("sk-deepseek-linked-secret-9999");
  }, 15_000);
});
