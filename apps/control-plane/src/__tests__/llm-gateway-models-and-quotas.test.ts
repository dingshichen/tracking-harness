import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  AuthTokensResponse,
  ControlModelSummary,
  ControlProviderSummary,
  JsonRpcResponse,
  ManagedRuntimeContext,
  UsageDashboardStats,
  WorkspaceSummary
} from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  createPgliteDatabase,
  LocalProcessSandboxLifecycleManager,
  runControlPlaneMigrations,
  SseUsageAccumulator
} from "../index.js";
import { cleanups, registerControlPlaneCleanup, startMockLlmUpstream } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

describe("apps/control-plane LLM gateway, model catalog, policies & quotas", () => {
  it("disables personal BYOK endpoints, proxies org LLM requests with hard quota & usage accounting, and protects cloud sandboxes", async () => {
    const upstream = await startMockLlmUpstream();
    cleanups.push(() => upstream.close());

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-llm-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "LLM Lab",
          email: "owner@lab.test",
          displayName: "Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        email: "dev@lab.test",
        displayName: "Dev",
        password: "Password123!",
        orgRole: "member"
      })
    });

    const devAuth = (await (
      await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "dev@lab.test", password: "Password123!" })
      })
    ).json()) as AuthTokensResponse;

    // 1. 管理员登记组织 OpenAI 供应商并启用模型，核对明文密钥绝不下发
    const orgProv = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          name: "Org OpenAI",
          type: "openai",
          baseUrl: upstream.baseUrl,
          apiKey: "sk-org-secret-9999"
        })
      })
    ).json()) as ControlProviderSummary;
    expect(orgProv.apiKeyMasked).toBe("sk-o...9999");
    expect((orgProv as unknown as { apiKey?: string }).apiKey).toBeUndefined();

    const orgModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          providerId: orgProv.id,
          modelKey: "gpt-4o-mini",
          label: "Org GPT-4o Mini",
          inputPricePerMtok: 1.5,
          outputPricePerMtok: 6.0,
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;

    // 设置组织级硬配额 100 tokens
    await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        targetType: "org",
        targetId: boot.activeOrg.id,
        period: "monthly",
        maxTotalTokens: 100,
        enabled: true
      })
    });

    // 2. 中控个人 BYOK 接口已全面下线（Web 不允许自定义供应商，Desktop 本地直连不经过中控）
    for (const [method, endpoint, body] of [
      ["GET", "/api/me/providers", undefined],
      [
        "POST",
        "/api/me/providers",
        JSON.stringify({ name: "Disallowed", type: "openai", apiKey: "sk-nope" })
      ],
      ["POST", "/api/me/providers/fetch-models", JSON.stringify({ type: "openai", apiKey: "sk-nope" })],
      ["GET", "/api/me/models", undefined],
      [
        "POST",
        "/api/me/models",
        JSON.stringify({ providerId: "prov-1", modelKey: "gpt-4o", label: "Nope" })
      ]
    ] as const) {
      const deniedRes = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers: {
          ...(body ? { "Content-Type": "application/json" } : {}),
          Authorization: `Bearer ${devAuth.accessToken}`
        },
        body
      });
      expect(deniedRes.status).toBe(403);
      const errJson = (await deniedRes.json()) as { code: string };
      expect(errJson.code).toBe("PERSONAL_PROVIDERS_DISABLED");
    }

    // 3. 普通用户拿到运行时上下文中的短时 llmToken（仅含组织模型，且允许 Desktop 本地自定义直连）
    const prevInternalOverride = process.env.CONTROL_PLANE_INTERNAL_URL;
    process.env.CONTROL_PLANE_INTERNAL_URL = "http://control-plane-docker-internal:17721";
    let runtimeCtx: {
      allowLocalCustomProviders: boolean;
      tokenExpiresAt?: string;
      llmGatewayBaseUrl: string;
      llmToken: string;
      models: Array<{ id: string }>;
    };
    try {
      runtimeCtx = (await (
        await fetch(`${baseUrl}/api/me/runtime-context`, {
          headers: { Authorization: `Bearer ${devAuth.accessToken}` }
        })
      ).json()) as typeof runtimeCtx;
    } finally {
      if (prevInternalOverride === undefined) delete process.env.CONTROL_PLANE_INTERNAL_URL;
      else process.env.CONTROL_PLANE_INTERNAL_URL = prevInternalOverride;
    }

    expect(runtimeCtx.allowLocalCustomProviders).toBe(true);
    expect(typeof runtimeCtx.tokenExpiresAt).toBe("string");
    expect(runtimeCtx.models.map((m) => m.id)).toEqual([orgModel.id]);
    // Desktop /api/me/runtime-context 不受容器内网 CONTROL_PLANE_INTERNAL_URL 污染
    expect(runtimeCtx.llmGatewayBaseUrl).toBe(`${baseUrl}/llm`);

    // 第一次调用组织模型（流式 SSE 返回 120 tokens）
    const firstOrgCall = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai/${orgModel.id}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          stream: true,
          messages: [{ role: "user", content: "hi" }]
        })
      }
    );
    expect(firstOrgCall.status).toBe(200);
    const sseText = await firstOrgCall.text();
    expect(sseText).toContain("Hello ");
    expect(sseText).toContain("world!");
    // 上游收到的必须是真实加密存储的 org key，绝不能是短时 llmToken
    expect(upstream.receivedHeaders[upstream.receivedHeaders.length - 1]?.authorization).toBe(
      "Bearer sk-org-secret-9999"
    );

    // 第二次调用组织模型 -> 120 >= 100 触发硬配额 402 QUOTA_EXCEEDED
    const secondOrgCall = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai/${orgModel.id}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          stream: false,
          messages: [{ role: "user", content: "hi again" }]
        })
      }
    );
    expect(secondOrgCall.status).toBe(402);
    const quotaErr = (await secondOrgCall.json()) as { code: string };
    expect(quotaErr.code).toBe("QUOTA_EXCEEDED");

    // 4. 云端沙箱 RPC 强约束：禁止通过 settings.update 或 provider.fetchModels 写入/拉取自定义供应商
    const sbxFetchRes = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${devAuth.accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "sbx_fetch_deny",
          method: "provider.fetchModels",
          params: { type: "openai", apiKey: "sk-evil" }
        })
      })
    ).json()) as { error?: { message: string } };
    expect(sbxFetchRes.error?.message).toMatch(/disabled in cloud sandbox mode/);

    const sbxUpdateRes = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${devAuth.accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "sbx_update_strip",
          method: "settings.update",
          params: {
            providers: [{ id: "rogue", name: "Rogue", type: "openai", apiKey: "sk-evil", enabled: true }]
          }
        })
      })
    ).json()) as { result?: { providers: Array<{ id: string }> } };
    expect(sbxUpdateRes.result?.providers.map((p) => p.id)).toEqual([orgProv.id]);

    // 5. 用量看板统计组织模型用量
    const dashboard = (await (
      await fetch(`${baseUrl}/api/admin/usage/dashboard?range=today`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as UsageDashboardStats;
    expect(dashboard.totals.orgTokens).toBe(120);
    expect(dashboard.totals.totalTokens).toBe(120);
    expect(dashboard.totals.orgCostUsd).toBeGreaterThan(0);
  }, 15_000);

  it("migrates cc_model_catalog, enforces RBAC on sync, matches aliases, and persists model capabilities", async () => {
    const db = await createPgliteDatabase();
    await runControlPlaneMigrations(db);
    // 幂等执行检查
    const secondRun = await runControlPlaneMigrations(db);
    expect(secondRun).toEqual([]);

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("models.dev")) {
        return new Response(
          JSON.stringify({
            anthropic: {
              id: "anthropic",
              name: "Anthropic",
              models: {
                "claude-sonnet-4-6": {
                  id: "claude-sonnet-4-6",
                  name: "Claude Sonnet 4.6",
                  reasoning: true,
                  modalities: { input: ["text", "image"], output: ["text"] },
                  limit: { context: 1_000_000, output: 64_000 },
                  cost: { input: 3, output: 15 }
                }
              }
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    };

    const server = await createControlPlaneServer({
      db,
      jwtSecret: "test-jwt-secret-catalog",
      encryptionKey: "test-encryption-key-32-bytes-cat",
      fetchImpl: fakeFetch,
      autoSyncModelCatalog: false
    });
    cleanups.push(async () => {
      await server.close();
    });
    const baseUrl = await server.listen(0, "127.0.0.1");

    const adminAuth = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Catalog Org",
          email: "admin@catalog.dev",
          displayName: "Catalog Admin",
          password: "AdminPassword123!"
        })
      })
    ).json()) as { accessToken: string };

    await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "member@catalog.dev",
        displayName: "Member",
        password: "MemberPassword123!",
        orgRole: "member"
      })
    });
    const memberAuth = (await (
      await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "member@catalog.dev",
          password: "MemberPassword123!"
        })
      })
    ).json()) as { accessToken: string };

    // 1. 普通成员可查询目录与模糊匹配，但禁止触发全量同步 (403)
    const listBefore = (await (
      await fetch(`${baseUrl}/api/model-catalog?query=claude`, {
        headers: { Authorization: `Bearer ${memberAuth.accessToken}` }
      })
    ).json()) as { items: Array<{ id: string }>; syncStatus: { status: string } };
    expect(listBefore.items.some((i) => i.id === "anthropic/claude-sonnet-4-5")).toBe(true);
    expect(listBefore.syncStatus.status).toBe("idle");

    const deniedSync = await fetch(`${baseUrl}/api/admin/model-catalog/sync`, {
      method: "POST",
      headers: { Authorization: `Bearer ${memberAuth.accessToken}` }
    });
    expect(deniedSync.status).toBe(403);

    // 2. 管理员触发同步 -> 写入 cc_model_catalog 并记录审计日志
    const okSyncRes = await fetch(`${baseUrl}/api/admin/model-catalog/sync`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(okSyncRes.status).toBe(200);
    const syncPayload = (await okSyncRes.json()) as {
      syncStatus: { status: string };
      total: number;
    };
    expect(syncPayload.syncStatus.status).toBe("ok");
    expect(syncPayload.total).toBeGreaterThan(45);

    const matchRes = (await (
      await fetch(
        `${baseUrl}/api/model-catalog/match?modelKey=${encodeURIComponent("relay/claude-sonnet-4-6")}&providerType=anthropic`,
        { headers: { Authorization: `Bearer ${memberAuth.accessToken}` } }
      )
    ).json()) as { matches: Array<{ entry: { id: string; contextWindowTokens: number } }> };
    expect(matchRes.matches[0]?.entry.id).toBe("anthropic/claude-sonnet-4-6");
    expect(matchRes.matches[0]?.entry.contextWindowTokens).toBe(1_000_000);

    // 3. 创建供应商并发布关联/自定义能力字段的模型 -> 透传至 /api/me/catalog
    const prov = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({ name: "Relay Anthropic", type: "anthropic" })
      })
    ).json()) as { id: string };

    const upserted = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          providerId: prov.id,
          modelKey: "relay/claude-sonnet-4-6",
          label: "Sonnet 4.6 Custom",
          catalogModelId: "anthropic/claude-sonnet-4-6",
          supportsVision: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["low", "medium", "high"],
          reasoningEffort: "high",
          contextWindowTokens: 512_000,
          maxOutputTokens: 32_000
        })
      })
    ).json()) as {
      catalogModelId: string;
      supportsVision: boolean;
      supportsReasoning: boolean;
      supportedReasoningEfforts: string[];
      contextWindowTokens: number;
    };
    expect(upserted.catalogModelId).toBe("anthropic/claude-sonnet-4-6");
    expect(upserted.supportsVision).toBe(true);
    expect(upserted.supportsReasoning).toBe(true);
    expect(upserted.supportedReasoningEfforts).toEqual(["low", "medium", "high"]);
    expect(upserted.contextWindowTokens).toBe(512_000);

    const meCatalog = (await (
      await fetch(`${baseUrl}/api/me/catalog`, {
        headers: { Authorization: `Bearer ${memberAuth.accessToken}` }
      })
    ).json()) as { models: Array<typeof upserted> };
    expect(meCatalog.models[0]?.supportsVision).toBe(true);
    expect(meCatalog.models[0]?.supportedReasoningEfforts).toEqual(["low", "medium", "high"]);
    expect(meCatalog.models[0]?.contextWindowTokens).toBe(512_000);
  }, 15_000);

  it("#103 persists org deniedTools policy, enforces RBAC, exposes via /api/me/catalog & runtime-context, and allows reasoningEffort='off'", async () => {
    const db = await createPgliteDatabase();
    await runControlPlaneMigrations(db);
    // 确保幂等重跑 0005 静态 DDL 不报错
    const secondRun = await runControlPlaneMigrations(db);
    expect(secondRun).toEqual([]);

    const server = await createControlPlaneServer({
      db,
      jwtSecret: "test-jwt-secret-103-policy",
      encryptionKey: "test-encryption-key-32-bytes-103",
      autoSyncModelCatalog: false
    });
    cleanups.push(async () => {
      await server.close();
    });
    const baseUrl = await server.listen(0, "127.0.0.1");

    const adminAuth = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Policy Guard Org",
          email: "admin@policy103.dev",
          displayName: "Policy Admin",
          password: "AdminPassword123!"
        })
      })
    ).json()) as { accessToken: string };

    // 创建 auditor 与 member 用于验证 RBAC
    for (const [email, orgRole] of [
      ["auditor@policy103.dev", "auditor"],
      ["member@policy103.dev", "member"]
    ] as const) {
      const createRes = await fetch(`${baseUrl}/api/admin/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          email,
          displayName: orgRole,
          password: "UserPassword123!",
          orgRole
        })
      });
      expect(createRes.status).toBe(201);
    }

    const loginRole = async (email: string) =>
      (await (
        await fetch(`${baseUrl}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password: "UserPassword123!" })
        })
      ).json()) as { accessToken: string };

    const auditorAuth = await loginRole("auditor@policy103.dev");
    const memberAuth = await loginRole("member@policy103.dev");

    // 1. member 与只读 auditor 严禁修改组织工具黑名单（403）
    for (const badToken of [memberAuth.accessToken, auditorAuth.accessToken]) {
      const forbiddenRes = await fetch(`${baseUrl}/api/admin/organization`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${badToken}`
        },
        body: JSON.stringify({ deniedTools: ["execute"] })
      });
      expect(forbiddenRes.status).toBe(403);
    }

    // 2. org_admin 更新 deniedTools（含空白/重复模式归一化）与 allowedPermissionModes
    const patchRes = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        defaultPermissionMode: "manual",
        allowedPermissionModes: ["manual", "accept_edits"],
        deniedTools: [" execute ", "mcp__danger_*", "execute", "delete"]
      })
    });
    expect(patchRes.status).toBe(200);
    const updatedOrg = (await patchRes.json()) as {
      defaultPermissionMode: string;
      allowedPermissionModes: string[];
      deniedTools: string[];
    };
    expect(updatedOrg.defaultPermissionMode).toBe("manual");
    expect(updatedOrg.allowedPermissionModes).toEqual(["manual", "accept_edits"]);
    expect(updatedOrg.deniedTools).toEqual(["execute", "mcp__danger_*", "delete"]);

    // 3. 普通成员通过 /api/me/catalog 与 /api/me/runtime-context 获取最新策略下发
    const meCatalog = (await (
      await fetch(`${baseUrl}/api/me/catalog`, {
        headers: { Authorization: `Bearer ${memberAuth.accessToken}` }
      })
    ).json()) as {
      policy: {
        defaultPermissionMode: string;
        allowedPermissionModes: string[];
        deniedTools: string[];
      };
    };
    expect(meCatalog.policy.defaultPermissionMode).toBe("manual");
    expect(meCatalog.policy.allowedPermissionModes).toEqual(["manual", "accept_edits"]);
    expect(meCatalog.policy.deniedTools).toEqual(["execute", "mcp__danger_*", "delete"]);

    const meRuntimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${memberAuth.accessToken}` }
      })
    ).json()) as {
      policy: { deniedTools: string[] };
    };
    expect(meRuntimeCtx.policy.deniedTools).toEqual(["execute", "mcp__danger_*", "delete"]);

    // 4. org.update 写入审计日志
    const auditLogs = (await (
      await fetch(`${baseUrl}/api/admin/audit-logs?action=org.update`, {
        headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
      })
    ).json()) as { items: Array<{ action: string; result: string; detailJson?: { deniedTools?: string[] } }> };
    expect(
      auditLogs.items.some(
        (i) =>
          i.action === "org.update" &&
          i.result === "success" &&
          Array.isArray(i.detailJson?.deniedTools)
      )
    ).toBe(true);

    // 5. CHECK 约束放行 reasoningEffort = "off" 创建组织托管模型
    const provRes = await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        name: "Mock Fast Org Provider",
        type: "mock",
        enabled: true
      })
    });
    expect(provRes.status).toBe(201);
    const prov = (await provRes.json()) as { id: string };

    const modelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "mock-echo-agent",
        label: "Mock Fast Off",
        enabled: true,
        supportsReasoning: true,
        supportedReasoningEfforts: ["off", "low", "medium", "high"],
        reasoningEffort: "off",
        contextWindowTokens: 128_000,
        maxOutputTokens: 8_192,
        temperature: 0.2
      })
    });
    expect(modelRes.status).toBe(200);
    const createdModel = (await modelRes.json()) as { reasoningEffort: string };
    expect(createdModel.reasoningEffort).toBe("off");

    // 6. CHECK 约束放行 reasoningEffort = "max"（最高）并持久化生图、生视频能力与参数
    const mediaModelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "mock-media-max",
        label: "Mock Media Max",
        enabled: true,
        supportsReasoning: true,
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        reasoningEffort: "max",
        supportsImageGeneration: true,
        imageGenerationConfig: {
          defaultResolution: "1024x1024",
          defaultAspectRatio: "1:1",
          defaultQuality: "hd",
          maxCount: 4
        },
        supportsVideoGeneration: true,
        videoGenerationConfig: {
          defaultResolution: "1080p",
          defaultAspectRatio: "16:9",
          defaultDurationSeconds: 10,
          defaultFps: 30
        },
        contextWindowTokens: 128_000,
        maxOutputTokens: 16_384,
        temperature: 0.2
      })
    });
    expect(mediaModelRes.status).toBe(200);
    const savedMediaModel = (await mediaModelRes.json()) as {
      reasoningEffort: string;
      supportedReasoningEfforts: string[];
      supportsImageGeneration: boolean;
      imageGenerationConfig: { defaultResolution?: string; defaultQuality?: string; maxCount?: number } | null;
      supportsVideoGeneration: boolean;
      videoGenerationConfig: { defaultResolution?: string; defaultDurationSeconds?: number; defaultFps?: number } | null;
    };
    expect(savedMediaModel.reasoningEffort).toBe("max");
    expect(savedMediaModel.supportedReasoningEfforts).toContain("max");
    expect(savedMediaModel.supportsImageGeneration).toBe(true);
    expect(savedMediaModel.imageGenerationConfig).toMatchObject({
      defaultResolution: "1024x1024",
      defaultQuality: "hd",
      maxCount: 4
    });
    expect(savedMediaModel.supportsVideoGeneration).toBe(true);
    expect(savedMediaModel.videoGenerationConfig).toMatchObject({
      defaultResolution: "1080p",
      defaultDurationSeconds: 10,
      defaultFps: 30
    });
  }, 15_000);

  it("audits ephemeral session lifecycle & enforces LLM quota + llm.invoke audit without leaking secrets or prompts (#107)", async () => {
    const upstream = await startMockLlmUpstream();
    cleanups.push(() => upstream.close());

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-107-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Compliance Lab",
          email: "owner@comp.test",
          displayName: "Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        email: "dev@comp.test",
        displayName: "Dev",
        password: "Password123!",
        orgRole: "member"
      })
    });

    const devAuth = (await (
      await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "dev@comp.test", password: "Password123!" })
      })
    ).json()) as AuthTokensResponse;

    const orgProv = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          name: "Org OpenAI",
          type: "openai",
          baseUrl: upstream.baseUrl,
          apiKey: "sk-org-secret-107"
        })
      })
    ).json()) as ControlProviderSummary;

    const orgModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          providerId: orgProv.id,
          modelKey: "gpt-4o-mini",
          label: "Compliance Model",
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;

    await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        targetType: "org",
        targetId: boot.activeOrg.id,
        period: "monthly",
        maxTotalTokens: 100,
        enabled: true
      })
    });

    const devWs = (await (
      await fetch(`${baseUrl}/api/me/workspaces`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${devAuth.accessToken}`
        },
        body: JSON.stringify({ name: "EphemeralAuditWs" })
      })
    ).json()) as WorkspaceSummary;

    const ephCreateRes = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${devAuth.accessToken}`,
          "X-Workspace-Id": devWs.id
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1071,
          method: "session.create",
          params: { title: "中控审计临时会话", isEphemeral: true }
        })
      })
    ).json()) as JsonRpcResponse;
    const ephSession = ephCreateRes.result as { id: string; isEphemeral?: boolean };
    expect(ephSession.isEphemeral).toBe(true);

    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${devAuth.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;

    const firstCall = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai/${orgModel.id}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`,
          "X-Workspace-Id": devWs.id,
          "X-Tracking-Session-Id": ephSession.id,
          "X-Tracking-Session-Ephemeral": "1"
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          stream: true,
          messages: [{ role: "user", content: "TopSecretEphemeralPrompt107" }]
        })
      }
    );
    expect(firstCall.status).toBe(200);
    await firstCall.text();

    const blockedCall = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai/${orgModel.id}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`,
          "X-Workspace-Id": devWs.id,
          "X-Tracking-Session-Id": ephSession.id,
          "X-Tracking-Session-Ephemeral": "1"
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          stream: false,
          messages: [{ role: "user", content: "BlockedPrompt107" }]
        })
      }
    );
    expect(blockedCall.status).toBe(402);

    const ephDelRes = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${devAuth.accessToken}`,
          "X-Workspace-Id": devWs.id
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1072,
          method: "session.delete",
          params: { sessionId: ephSession.id }
        })
      })
    ).json()) as JsonRpcResponse;
    expect(ephDelRes.result).toEqual({ deleted: true, wasEphemeral: true });

    const auditDump = await cp.db.query<{
      action: string;
      result: string;
      detail_json: unknown;
    }>(`SELECT action, result, detail_json FROM cc_audit_logs`);
    const actions = auditDump.rows.map((r) => `${r.action}:${r.result}`);
    expect(actions).toContain("session.ephemeral.create:success");
    expect(actions).toContain("session.ephemeral.cleanup:success");
    expect(actions).toContain("llm.invoke:success");
    expect(actions).toContain("llm.invoke:denied");

    const serialized = JSON.stringify(auditDump.rows);
    expect(serialized).not.toContain("sk-org-secret-107");
    expect(serialized).not.toContain("TopSecretEphemeralPrompt107");
    expect(serialized).not.toContain("BlockedPrompt107");
  }, 20_000);

  it("updates org providers via PATCH /api/admin/providers/:providerId, handles direct<->env credential transitions, and toggles availability", async () => {
    const upstream = await startMockLlmUpstream();
    cleanups.push(() => upstream.close());

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-prov-edit-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const prevEnvKey = process.env.TH_TEST_ROTATED_ENV_KEY;
    process.env.TH_TEST_ROTATED_ENV_KEY = "sk-from-env-secret-8888";

    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      if (prevEnvKey === undefined) delete process.env.TH_TEST_ROTATED_ENV_KEY;
      else process.env.TH_TEST_ROTATED_ENV_KEY = prevEnvKey;
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Provider Edit Lab",
          email: "owner@edit.test",
          displayName: "Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const createdProv = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          name: "Initial Org OpenAI",
          type: "openai",
          baseUrl: upstream.baseUrl,
          apiKey: "sk-initial-key-1111",
          remark: "initial"
        })
      })
    ).json()) as ControlProviderSummary;

    const modelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        providerId: createdProv.id,
        modelKey: "gpt-4o-mini",
        label: "Editable Model",
        enabled: true
      })
    });
    expect(modelRes.status).toBe(200);
    const createdModel = (await modelRes.json()) as ControlModelSummary;

    // 1. 仅更新名称与备注时应保留原有脱敏密钥
    const patchMetaRes = await fetch(`${baseUrl}/api/admin/providers/${createdProv.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        name: "Renamed Org OpenAI",
        remark: "updated remark"
      })
    });
    expect(patchMetaRes.status).toBe(200);
    const renamed = (await patchMetaRes.json()) as ControlProviderSummary;
    expect(renamed.name).toBe("Renamed Org OpenAI");
    expect(renamed.remark).toBe("updated remark");
    expect(renamed.apiKeyMasked).toBe("sk-i...1111");

    // 2. 从直接 API Key 切换至环境变量 apiKeyEnv 时，必须清空旧加密密钥并实际使用环境变量
    const patchEnvRes = await fetch(`${baseUrl}/api/admin/providers/${createdProv.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        apiKey: "",
        apiKeyEnv: "TH_TEST_ROTATED_ENV_KEY"
      })
    });
    expect(patchEnvRes.status).toBe(200);
    const envSwitched = (await patchEnvRes.json()) as ControlProviderSummary;
    expect(envSwitched.apiKeyMasked).toBeNull();
    expect(envSwitched.apiKeyEnv).toBe("TH_TEST_ROTATED_ENV_KEY");
    expect(envSwitched.hasApiKey).toBe(true);

    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;
    expect(runtimeCtx.models[0]?.providerName).toBe("Renamed Org OpenAI");

    const envGatewayRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai/${createdModel.id}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          stream: false,
          messages: [{ role: "user", content: "hi" }]
        })
      }
    );
    expect(envGatewayRes.status).toBe(200);
    expect(upstream.receivedHeaders[upstream.receivedHeaders.length - 1]?.authorization).toBe(
      "Bearer sk-from-env-secret-8888"
    );

    // 3. 停用供应商后，有效目录应隐藏其模型且网关拒绝调用；重新启用后恢复
    const disableRes = await fetch(`${baseUrl}/api/admin/providers/${createdProv.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({ enabled: false })
    });
    expect(disableRes.status).toBe(200);
    expect(((await disableRes.json()) as ControlProviderSummary).enabled).toBe(false);

    const catalogAfterDisable = (await (
      await fetch(`${baseUrl}/api/me/catalog`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as { models: unknown[] };
    expect(catalogAfterDisable.models).toHaveLength(0);

    const blockedRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai/${createdModel.id}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          stream: false,
          messages: [{ role: "user", content: "hi" }]
        })
      }
    );
    expect(blockedRes.status).toBe(403);

    // 4. 重新启用并切回新的直接填写密钥，同时切换为 mock 时自动清空地址与密钥
    await fetch(`${baseUrl}/api/admin/providers/${createdProv.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        enabled: true,
        apiKey: "sk-rotated-direct-2222",
        apiKeyEnv: ""
      })
    });
    const toMockRes = await fetch(`${baseUrl}/api/admin/providers/${createdProv.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({ type: "mock" })
    });
    expect(toMockRes.status).toBe(200);
    const mockProv = (await toMockRes.json()) as ControlProviderSummary;
    expect(mockProv.type).toBe("mock");
    expect(mockProv.baseUrl).toBeNull();
    expect(mockProv.apiKeyMasked).toBeNull();
    expect(mockProv.apiKeyEnv).toBeNull();

    const auditDump = await cp.db.query<{ action: string; detail_json: unknown }>(
      `SELECT action, detail_json FROM cc_audit_logs WHERE action = 'provider.org.update'`
    );
    expect(auditDump.rows.length).toBeGreaterThanOrEqual(4);
    const auditSerialized = JSON.stringify(auditDump.rows);
    expect(auditSerialized).not.toContain("sk-initial-key-1111");
    expect(auditSerialized).not.toContain("sk-rotated-direct-2222");
    expect(auditSerialized).not.toContain("sk-from-env-secret-8888");
  }, 15_000);

  it("detects embedded HTTP 200 SSE overload errors in SseUsageAccumulator and records error status in usage & audit logs", async () => {
    const acc = new SseUsageAccumulator("openai");
    acc.feed(
      'data: {"id":"resp_1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n'
    );
    acc.feed(
      'data: {"error":{"message":"Our servers are currently overloaded. Please try again later.","type":"upstream_error"}}\n\n'
    );
    const usage = acc.finish();
    expect(usage.inputTokens).toBe(0);
    expect(usage.outputTokens).toBe(0);
    expect(acc.getStreamError()).toEqual({
      code: "UPSTREAM_SSE_UPSTREAM_ERROR",
      message: "Our servers are currently overloaded. Please try again later."
    });

    const mockFetch: typeof fetch = async () => {
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            enc.encode(
              'data: {"id":"resp_1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n'
            )
          );
          controller.enqueue(
            enc.encode(
              'data: {"error":{"message":"Our servers are currently overloaded. Please try again later.","type":"upstream_error"}}\n\n'
            )
          );
          controller.close();
        }
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" }
      });
    };

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-sse-err-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager, fetchImpl: mockFetch });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "SSE Error Lab",
          email: "owner@sse-err.test",
          displayName: "Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const createdProv = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          name: "Relay OpenAI",
          type: "openai",
          baseUrl: "https://relay.example.com",
          apiKey: "sk-sse-err-secret"
        })
      })
    ).json()) as ControlProviderSummary;

    const createdModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          providerId: createdProv.id,
          modelKey: "gpt-6.1-terra",
          label: "GPT-6.1 Terra"
        })
      })
    ).json()) as ControlModelSummary;

    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;

    const proxyRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai/${createdModel.id}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({
          model: "gpt-6.1-terra",
          stream: true,
          messages: [{ role: "user", content: "hi" }]
        })
      }
    );
    expect(proxyRes.status).toBe(200);
    const bodyText = await proxyRes.text();
    expect(bodyText).toContain("overloaded");

    const usageRows = await cp.db.query<{
      status: string;
      http_status: number;
      error_code: string | null;
    }>(`SELECT status, http_status, error_code FROM cc_llm_usage_logs`);
    expect(usageRows.rows).toHaveLength(1);
    expect(usageRows.rows[0]).toEqual({
      status: "error",
      http_status: 200,
      error_code: "UPSTREAM_SSE_UPSTREAM_ERROR"
    });

    const auditRows = await cp.db.query<{
      result: string;
      detail_json: Record<string, unknown>;
    }>(`SELECT result, detail_json FROM cc_audit_logs WHERE action = 'llm.invoke'`);
    expect(auditRows.rows).toHaveLength(1);
    expect(auditRows.rows[0]!.result).toBe("failed");
    expect(auditRows.rows[0]!.detail_json.errorCode).toBe("UPSTREAM_SSE_UPSTREAM_ERROR");
  }, 15_000);
  it("supports openai-responses provider type migration, catalog backfill, /llm/openai-responses proxy & quota enforcement (#442)", async () => {
    const upstream = await startMockLlmUpstream();
    cleanups.push(() => upstream.close());

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-resp-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Responses Lab",
          email: "owner@resp.test",
          displayName: "Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    // 1. 创建 openai-responses 组织供应商（验证 0023 迁移约束允许 'openai-responses'）
    const respProv = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          name: "Org OpenAI Responses",
          type: "openai-responses",
          baseUrl: upstream.baseUrl,
          apiKey: "sk-resp-org-secret-7777"
        })
      })
    ).json()) as ControlProviderSummary;
    expect(respProv.type).toBe("openai-responses");
    expect(respProv.apiKeyMasked).toBe("sk-r...7777");

    // 模型目录按 openai-responses 过滤应可检索到内置 OpenAI 模型
    const catalogRes = (await (
      await fetch(`${baseUrl}/api/model-catalog?providerType=openai-responses`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as { items: Array<{ suggestedProviderTypes: string[] }> };
    expect(catalogRes.items.length).toBeGreaterThan(0);
    expect(catalogRes.items.every((item) => item.suggestedProviderTypes.includes("openai-responses"))).toBe(true);

    const respModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          providerId: respProv.id,
          modelKey: "gpt-5",
          label: "Org GPT-5 Responses",
          inputPricePerMtok: 1.25,
          outputPricePerMtok: 10.0,
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;
    expect(respModel.providerType).toBe("openai-responses");

    // 设置组织级配额 150 tokens，验证流式(120) + 非流式(50) 记账与第三次 402 拦截
    await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        targetType: "org",
        targetId: boot.activeOrg.id,
        period: "monthly",
        maxTotalTokens: 150,
        enabled: true
      })
    });

    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as { llmGatewayBaseUrl: string; llmToken: string };

    // 2. 协议不匹配校验：用 openai-responses 模型访问 /llm/openai 必须返回 400 PROTOCOL_MISMATCH
    const mismatchRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai/${respModel.id}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({ model: "gpt-5", stream: false, messages: [] })
      }
    );
    expect(mismatchRes.status).toBe(400);
    expect(((await mismatchRes.json()) as { code: string }).code).toBe("PROTOCOL_MISMATCH");

    // 3. 流式 /llm/openai-responses/:modelId/responses（不注入 stream_options，正确提取 response.completed 用量）
    const streamRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai-responses/${respModel.id}/responses`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({
          model: "gpt-5",
          stream: true,
          input: [{ role: "user", content: "hi" }]
        })
      }
    );
    expect(streamRes.status).toBe(200);
    const sseText = await streamRes.text();
    expect(sseText).toContain("Hello Responses!");
    expect(upstream.receivedHeaders[upstream.receivedHeaders.length - 1]?.authorization).toBe(
      "Bearer sk-resp-org-secret-7777"
    );
    const lastUpstreamReq = upstream.receivedRequests[upstream.receivedRequests.length - 1]!;
    expect(lastUpstreamReq.url).toContain("/responses");
    expect(lastUpstreamReq.body?.stream_options).toBeUndefined();

    // 4. 非流式 /llm/openai-responses/:modelId/responses
    const jsonRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai-responses/${respModel.id}/responses`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({
          model: "gpt-5",
          stream: false,
          input: [{ role: "user", content: "hi again" }]
        })
      }
    );
    expect(jsonRes.status).toBe(200);

    // 核对两条用量流水精确落库（含 cached_input_tokens 与 reasoning_tokens）
    const usageRows = await cp.db.query<{
      provider_type: string;
      input_tokens: number;
      output_tokens: number;
      cached_input_tokens: number;
      reasoning_tokens: number;
    }>(
      `SELECT provider_type, input_tokens, output_tokens, cached_input_tokens, reasoning_tokens
       FROM cc_llm_usage_logs
       WHERE org_id = $1
       ORDER BY created_at ASC`,
      [boot.activeOrg.id]
    );
    expect(usageRows.rows).toHaveLength(2);
    expect(usageRows.rows[0]).toMatchObject({
      provider_type: "openai-responses",
      input_tokens: 70,
      output_tokens: 50,
      cached_input_tokens: 12,
      reasoning_tokens: 9
    });
    expect(usageRows.rows[1]).toMatchObject({
      provider_type: "openai-responses",
      input_tokens: 30,
      output_tokens: 20,
      cached_input_tokens: 5,
      reasoning_tokens: 4
    });

    // 5. 累计 170 >= 150，第三次调用触发 402 QUOTA_EXCEEDED
    const blockedRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai-responses/${respModel.id}/responses`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({ model: "gpt-5", stream: false, input: [] })
      }
    );
    expect(blockedRes.status).toBe(402);
    expect(((await blockedRes.json()) as { code: string }).code).toBe("QUOTA_EXCEEDED");
  }, 15_000);

  it("normalizes LangChain v1 image and file blocks in /llm/deepseek chat/completions proxy payload", async () => {
    const upstreamPayloads: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      upstreamPayloads.push(parsed);
      return new Response(
        JSON.stringify({
          id: "chatcmpl-ds-1",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-ds-img-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager, fetchImpl: mockFetch });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "DeepSeek Multimodal Lab",
          email: "owner@ds-mm.test",
          displayName: "Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const dsProv = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          name: "DeepSeek Official",
          type: "deepseek",
          baseUrl: "https://api.deepseek.test/v1",
          apiKey: "sk-ds-mm-secret"
        })
      })
    ).json()) as ControlProviderSummary;

    const dsModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          providerId: dsProv.id,
          modelKey: "deepseek-v4.1-flash",
          label: "DeepSeek V4.1 Flash",
          supportsVision: true
        })
      })
    ).json()) as ControlModelSummary;

    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;

    const res = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/deepseek/${dsModel.id}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({
          model: "deepseek-v4.1-flash",
          stream: false,
          messages: [
            { role: "user", content: "看看图片和文档" },
            {
              role: "tool",
              tool_call_id: "call_img",
              name: "read_file",
              content: [
                { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
                {
                  type: "file",
                  mimeType: "application/pdf",
                  data: "JVBERi0=",
                  metadata: { filename: "notes.pdf" }
                }
              ]
            }
          ]
        })
      }
    );
    expect(res.status).toBe(200);
    expect(upstreamPayloads).toHaveLength(1);
    expect(upstreamPayloads[0]!.messages).toHaveLength(3);
    expect(upstreamPayloads[0]!.messages[1]!.role).toBe("tool");
    expect(typeof upstreamPayloads[0]!.messages[1]!.content).toBe("string");
    expect(upstreamPayloads[0]!.messages[2]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "Multimodal content returned by the preceding tool call(s):" },
        {
          type: "image_url",
          image_url: { url: "data:image/png;base64,iVBORw0KGgo=" }
        },
        {
          type: "file",
          file: {
            filename: "notes.pdf",
            file_data: "data:application/pdf;base64,JVBERi0="
          }
        }
      ]
    });
  }, 15_000);

  it("normalizes openai-responses input image blocks and fills detail=auto before forwarding upstream (#734)", async () => {
    const upstreamPayloads: Array<{
      input: Array<{ role?: string; content?: unknown; output?: unknown }>;
    }> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        input: Array<{ role?: string; content?: unknown; output?: unknown }>;
      };
      upstreamPayloads.push(parsed);
      return Response.json({
        id: "resp_734",
        status: "completed",
        output: [
          {
            id: "msg_734",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "ok" }]
          }
        ],
        usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 }
      });
    };

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-oai-resp-img-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager, fetchImpl: mockFetch });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Responses Multimodal Lab",
          email: "owner@resp-mm.test",
          displayName: "Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const oaiProv = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          name: "Grok Responses Gateway",
          type: "openai-responses",
          baseUrl: "https://grok-upstream.test/v1",
          apiKey: "sk-grok-734"
        })
      })
    ).json()) as ControlProviderSummary;

    const grokModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          providerId: oaiProv.id,
          modelKey: "grok-4.7",
          label: "Grok 4.7",
          supportsVision: true
        })
      })
    ).json()) as ControlModelSummary;

    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;

    const res = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai-responses/${grokModel.id}/responses`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({
          model: "grok-4.7",
          stream: false,
          input: [
            {
              type: "message",
              role: "user",
              content: [
                { type: "input_text", text: "看看这两张截图" },
                { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" },
                { type: "image", mimeType: "image/png", data: "AAAA" }
              ]
            }
          ]
        })
      }
    );
    expect(res.status).toBe(200);
    expect(upstreamPayloads).toHaveLength(1);
    expect(upstreamPayloads[0]!.input[0]!.content).toEqual([
      { type: "input_text", text: "看看这两张截图" },
      { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=", detail: "auto" },
      { type: "input_image", image_url: "data:image/png;base64,AAAA", detail: "auto" }
    ]);
  }, 15_000);

  it("counts parsed tokens & cost from interrupted SSE streams and inline SSE errors toward quotas, dashboard, overview & heatmap (#496)", async () => {
    const encoder = new TextEncoder();
    let callIndex = 0;

    const mockFetch: typeof fetch = async () => {
      callIndex += 1;
      if (callIndex === 1) {
        // 场景 1：上游发送含初始 usage 的 SSE 首帧后持续挂起，模拟客户端提前断开
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: message_start\ndata: ${JSON.stringify({
                  type: "message_start",
                  message: { id: "msg-1", usage: { input_tokens: 120, output_tokens: 30 } }
                })}\n\n`
              )
            );
          },
          cancel() {
            // 客户端断开后取消上游读取
          }
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        });
      }

      if (callIndex === 2) {
        // 场景 2：上游已下发部分 token 后，后续读流异常中断
        let pulled = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            if (pulled === 1) {
              controller.enqueue(
                encoder.encode(
                  `event: message_start\ndata: ${JSON.stringify({
                    type: "message_start",
                    message: { id: "msg-2", usage: { input_tokens: 60, output_tokens: 20 } }
                  })}\n\n`
                )
              );
              return;
            }
            controller.error(new Error("upstream socket reset"));
          }
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        });
      }

      if (callIndex === 3) {
        // 场景 3：纯 HTTP 500 失败（0 token，经网关真实写库但不计入用量与有效请求数）
        return new Response(JSON.stringify({ error: { message: "internal error" } }), {
          status: 500,
          headers: { "content-type": "application/json" }
        });
      }

      // 场景 4：上游下发部分 token 后返回 SSE 流内错误帧
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `event: message_start\ndata: ${JSON.stringify({
                type: "message_start",
                message: { id: "msg-4", usage: { input_tokens: 40, output_tokens: 10 } }
              })}\n\n` +
                `event: error\ndata: ${JSON.stringify({
                  type: "error",
                  error: { type: "overloaded_error", message: "Upstream overloaded" }
                })}\n\n`
            )
          );
          controller.close();
        }
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      });
    };

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-stream-quota-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager, fetchImpl: mockFetch });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Stream Quota Org",
          email: "owner@stream-quota.test",
          displayName: "Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const prov = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          name: "Anthropic Relay",
          type: "anthropic",
          baseUrl: "https://anthropic.example.test",
          apiKey: "sk-ant-stream-quota-secret"
        })
      })
    ).json()) as ControlProviderSummary;

    const model = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          providerId: prov.id,
          modelKey: "claude-sonnet-4-5",
          label: "Claude Sonnet 4.5",
          inputPricePerMtok: 3,
          outputPricePerMtok: 15,
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;

    // 设置用户级每日配额 250 tokens，验证 3 次中断/报错流累计 280 tokens 后触发 402 硬拦截
    const quotaRes = await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        targetType: "user",
        targetId: boot.user.id,
        period: "daily",
        maxTotalTokens: 250,
        enabled: true
      })
    });
    expect(quotaRes.status).toBe(200);

    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;

    const gatewayUrl = `${runtimeCtx.llmGatewayBaseUrl}/anthropic/${model.id}/v1/messages`;
    const commonHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${runtimeCtx.llmToken}`
    };
    const commonBody = JSON.stringify({
      model: "claude-sonnet-4-5",
      stream: true,
      max_tokens: 256,
      messages: [{ role: "user", content: "hello" }]
    });

    // 1. 客户端收到首帧后立即主动断开连接
    const ac = new AbortController();
    const res1 = await fetch(gatewayUrl, {
      method: "POST",
      headers: commonHeaders,
      body: commonBody,
      signal: ac.signal
    });
    expect(res1.status).toBe(200);
    const reader1 = res1.body!.getReader();
    const firstChunk = await reader1.read();
    expect(firstChunk.done).toBe(false);
    ac.abort();
    await reader1.cancel().catch(() => {});

    // 等待服务端 finally 完成落库
    for (let i = 0; i < 40; i += 1) {
      const cntRes = await cp.db.query<{ cnt: number }>("SELECT COUNT(*)::int AS cnt FROM cc_llm_usage_logs");
      if ((cntRes.rows[0]?.cnt ?? 0) >= 1) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // 2. 上游流中途抛出异常中断
    const res2 = await fetch(gatewayUrl, {
      method: "POST",
      headers: commonHeaders,
      body: commonBody
    });
    expect(res2.status).toBe(200);
    await res2.text().catch(() => "");

    // 3. 上游返回纯 HTTP 500 错误（0 token，此时累计 230 < 250，可进入上游并写入 0-token error 流水）
    const res3 = await fetch(gatewayUrl, {
      method: "POST",
      headers: commonHeaders,
      body: commonBody
    });
    expect(res3.status).toBe(500);

    // 4. 上游返回部分 token 后下发 SSE 内嵌错误帧（累计达 280 >= 250）
    const res4 = await fetch(gatewayUrl, {
      method: "POST",
      headers: commonHeaders,
      body: commonBody
    });
    expect(res4.status).toBe(200);
    const body4 = await res4.text();
    expect(body4).toContain("overloaded_error");

    // 确认 4 条记录均保留 status='error' 且记录了实际解析出的 token
    const errLogs = await cp.db.query<{
      status: string;
      error_code: string | null;
      input_tokens: number;
      output_tokens: number;
      total_tokens: number;
    }>(
      `SELECT status, error_code, input_tokens, output_tokens, total_tokens
       FROM cc_llm_usage_logs
       WHERE org_id = $1
       ORDER BY created_at ASC, id ASC`,
      [boot.activeOrg.id]
    );
    expect(errLogs.rows).toEqual([
      {
        status: "error",
        error_code: "STREAM_INTERRUPTED",
        input_tokens: 120,
        output_tokens: 30,
        total_tokens: 150
      },
      {
        status: "error",
        error_code: "STREAM_INTERRUPTED",
        input_tokens: 60,
        output_tokens: 20,
        total_tokens: 80
      },
      {
        status: "error",
        error_code: "UPSTREAM_HTTP_500",
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0
      },
      {
        status: "error",
        error_code: "UPSTREAM_SSE_OVERLOADED_ERROR",
        input_tokens: 40,
        output_tokens: 10,
        total_tokens: 50
      }
    ]);

    // 5. 累计 150 + 80 + 50 = 280 >= 250，再次请求必须被硬配额 402 拦截（提前断开不可绕过配额）
    const blockedRes = await fetch(gatewayUrl, {
      method: "POST",
      headers: commonHeaders,
      body: commonBody
    });
    expect(blockedRes.status).toBe(402);
    expect(((await blockedRes.json()) as { code: string }).code).toBe("QUOTA_EXCEEDED");

    // 6. 核对 /api/me/quotas、/api/me/usage?range=today、/api/me/usage/heatmap、/api/admin/usage/dashboard、/api/admin/overview
    const myQuotas = (await (
      await fetch(`${baseUrl}/api/me/quotas`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as Array<{ usedTokens: number; usedCostUsd: number; maxTotalTokens: number }>;
    expect(myQuotas).toHaveLength(1);
    expect(myQuotas[0]!.usedTokens).toBe(280);
    // 220 * $3/M + 60 * $15/M = $0.00156
    expect(myQuotas[0]!.usedCostUsd).toBeCloseTo(0.00156, 6);

    const myTodayUsage = (await (
      await fetch(`${baseUrl}/api/me/usage?range=today`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as { dashboard: UsageDashboardStats };
    expect(myTodayUsage.dashboard.totals.requests).toBe(3);
    expect(myTodayUsage.dashboard.totals.inputTokens).toBe(220);
    expect(myTodayUsage.dashboard.totals.outputTokens).toBe(60);
    expect(myTodayUsage.dashboard.totals.totalTokens).toBe(280);
    expect(myTodayUsage.dashboard.totals.costUsd).toBeGreaterThan(0);
    expect(myTodayUsage.dashboard.byModel[0]?.totalTokens).toBe(280);

    const heatmap = (await (
      await fetch(`${baseUrl}/api/me/usage/heatmap?tz=UTC`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as { days: Array<{ requests: number; totalTokens: number; costUsd: number }> };
    expect(heatmap.days).toHaveLength(1);
    expect(heatmap.days[0]!.requests).toBe(3);
    expect(heatmap.days[0]!.totalTokens).toBe(280);
    expect(heatmap.days[0]!.costUsd).toBeGreaterThan(0);

    const adminDashboard = (await (
      await fetch(`${baseUrl}/api/admin/usage/dashboard?range=today`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as UsageDashboardStats;
    expect(adminDashboard.totals.requests).toBe(3);
    expect(adminDashboard.totals.totalTokens).toBe(280);

    const adminOverview = (await (
      await fetch(`${baseUrl}/api/admin/overview`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as {
      todayUsage: { requests: number; totalTokens: number };
      monthUsage: { requests: number; totalTokens: number };
      modelHealth: Array<{ requests: number; errorCount: number }>;
      quotaWarnings: Array<{ usedTokens: number }>;
    };
    expect(adminOverview.todayUsage.requests).toBe(3);
    expect(adminOverview.todayUsage.totalTokens).toBe(280);
    expect(adminOverview.monthUsage.requests).toBe(3);
    expect(adminOverview.monthUsage.totalTokens).toBe(280);
    // modelHealth 仍准确反映全部 5 条异常（3 条流中断/报错 + 1 条 500 + 1 条配额超限）供排查
    expect(adminOverview.modelHealth[0]?.errorCount).toBe(5);
    expect(adminOverview.quotaWarnings[0]?.usedTokens).toBe(280);
  }, 20_000);

  it("proxies /llm/google-genai SSE, chunked JSON array streams, Imagen :predict, thoughtsTokenCount billing & thinkingBudget cap", async () => {
    const upstreamCalls: Array<{
      url: string;
      apiKey: string | null;
      body: Record<string, unknown>;
    }> = [];
    const encoder = new TextEncoder();

    const mockFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      const headers = new Headers(init?.headers);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      upstreamCalls.push({
        url: urlStr,
        apiKey: headers.get("x-goog-api-key"),
        body
      });

      if (urlStr.includes(":streamGenerateContent") && urlStr.includes("alt=sse")) {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    candidates: [{ content: { parts: [{ text: "Hi " }] } }],
                    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 20 }
                  })}\n\n`
                )
              );
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    candidates: [{ content: { parts: [{ text: "Gemini" }] }, finishReason: "STOP" }],
                    usageMetadata: {
                      promptTokenCount: 100,
                      candidatesTokenCount: 30,
                      thoughtsTokenCount: 50,
                      cachedContentTokenCount: 20,
                      totalTokenCount: 180
                    }
                  })}\n\n`
                )
              );
              controller.close();
            }
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } }
        );
      }

      if (urlStr.includes(":streamGenerateContent")) {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `[${JSON.stringify({
                    candidates: [{ content: { parts: [{ text: "Chunk1 " }] } }]
                  })},`
                )
              );
              controller.enqueue(
                encoder.encode(
                  `${JSON.stringify({
                    candidates: [{ content: { parts: [{ text: "Chunk2" }] }, finishReason: "STOP" }],
                    usageMetadata: {
                      promptTokenCount: 40,
                      candidatesTokenCount: 10,
                      thoughtsTokenCount: 15,
                      totalTokenCount: 65
                    }
                  })}]`
                )
              );
              controller.close();
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      if (urlStr.includes(":predict")) {
        return new Response(
          JSON.stringify({
            predictions: [
              { bytesBase64Encoded: Buffer.from("IMG").toString("base64"), mimeType: "image/png" }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-gemini-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager, fetchImpl: mockFetch });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Gemini Lab",
          email: "owner@gemini.test",
          displayName: "Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const gemProv = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          name: "Google Gemini Proxy",
          type: "google-genai",
          baseUrl: "https://gemini.proxy.test/v1beta",
          apiKey: "gm-secret-upstream"
        })
      })
    ).json()) as ControlProviderSummary;

    const gemModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          providerId: gemProv.id,
          modelKey: "gemini-2.5-pro",
          label: "Gemini 2.5 Pro",
          supportsReasoning: true,
          contextWindowTokens: 1_048_576,
          maxOutputTokens: 8192,
          inputPricePerMtok: 2,
          outputPricePerMtok: 10,
          visibility: "org_all"
        })
      })
    ).json()) as ControlModelSummary;

    const imagenModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          providerId: gemProv.id,
          modelKey: "imagen-4.0-generate-001",
          label: "Imagen 4.0",
          supportsImageGeneration: true,
          visibility: "org_all"
        })
      })
    ).json()) as ControlModelSummary;

    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;

    // 设置组织日配额为 500 token，以验证后续 thinkingBudget 联合收敛
    const quotaRes = await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        targetType: "org",
        targetId: boot.activeOrg.id,
        period: "daily",
        maxTotalTokens: 500,
        enabled: true
      })
    });
    expect(quotaRes.ok).toBe(true);

    // 1. 协议不匹配校验
    const mismatchRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai/${gemModel.id}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({ model: "gemini-2.5-pro", messages: [] })
      }
    );
    expect(mismatchRes.status).toBe(400);
    expect(((await mismatchRes.json()) as { code: string }).code).toBe("PROTOCOL_MISMATCH");

    // 2. SSE 流式（验证 ?key= 被剥离、x-goog-api-key 注入解密密钥、thoughtsTokenCount 合并计入 output_tokens）
    const sseRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/google-genai/${gemModel.id}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=client_junk`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "hello" }] }],
          generationConfig: {
            maxOutputTokens: 4096,
            thinkingConfig: { thinkingBudget: 2048, includeThoughts: true }
          }
        })
      }
    );
    expect(sseRes.status).toBe(200);
    expect(await sseRes.text()).toContain("Gemini");

    expect(upstreamCalls[0]!.url).toBe(
      "https://gemini.proxy.test/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse"
    );
    expect(upstreamCalls[0]!.apiKey).toBe("gm-secret-upstream");
    // 剩余配额约 500 - estimatedInput(~20) < 4096，thinkingBudget 必须随 maxOutputTokens 收敛
    const cappedGenCfg = upstreamCalls[0]!.body.generationConfig as {
      maxOutputTokens: number;
      thinkingConfig: { thinkingBudget: number };
    };
    expect(cappedGenCfg.maxOutputTokens).toBeLessThan(500);
    expect(cappedGenCfg.thinkingConfig.thinkingBudget).toBeLessThan(cappedGenCfg.maxOutputTokens);

    // 3. 非 SSE 分块 JSON 数组流式
    const jsonStreamRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/google-genai/${gemModel.id}/v1beta/models/gemini-2.5-pro:streamGenerateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "stream json" }] }],
          generationConfig: { maxOutputTokens: 100 }
        })
      }
    );
    expect(jsonStreamRes.status).toBe(200);
    expect(await jsonStreamRes.text()).toContain("Chunk2");

    // 4. Imagen :predict 透传（不注入 generationConfig）
    const imagenRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/google-genai/${imagenModel.id}/v1beta/models/imagen-4.0-generate-001:predict`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({
          instances: [{ prompt: "a blue bird" }],
          parameters: { sampleCount: 1 }
        })
      }
    );
    expect(imagenRes.status).toBe(200);
    expect(upstreamCalls[2]!.body.generationConfig).toBeUndefined();

    // 校验用量记账：thoughtsTokenCount 准确计入 output_tokens 与 reasoning_tokens
    const logs = await cp.db.query<{
      input_tokens: number;
      output_tokens: number;
      cached_input_tokens: number;
      reasoning_tokens: number;
    }>(
      `SELECT input_tokens, output_tokens, cached_input_tokens, reasoning_tokens
       FROM cc_llm_usage_logs
       WHERE org_id = $1 AND provider_type = 'google-genai'
       ORDER BY created_at ASC`,
      [boot.activeOrg.id]
    );
    expect(logs.rows).toHaveLength(3);
    expect(logs.rows[0]).toMatchObject({
      input_tokens: 100,
      output_tokens: 80, // candidates(30) + thoughts(50)
      cached_input_tokens: 20,
      reasoning_tokens: 50
    });
    expect(logs.rows[1]).toMatchObject({
      input_tokens: 40,
      output_tokens: 25, // candidates(10) + thoughts(15)
      reasoning_tokens: 15
    });
  }, 20_000);
});
