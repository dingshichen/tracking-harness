import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type {
  AuthTokensResponse,
  ControlModelSummary,
  ControlProviderSummary,
  EffectiveCatalogResponse,
  HarnessEventEnvelope,
  JsonRpcResponse,
  RoutineDefinition,
  UsageDashboardStats,
  WorkspaceRuntimeDetail,
  WorkspaceSummary
} from "@tracking-harness/protocol";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { createHarnessServer } from "@tracking-harness/harness-server";
import {
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager,
  RoutineScheduler
} from "../index.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function startMockLlmUpstream() {
  const receivedHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      receivedHeaders.push(req.headers);
      const url = req.url ?? "";

      if (url.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "gpt-4o-mini", object: "model", owned_by: "mock-upstream" }]
          })
        );
        return;
      }

      if (url.includes("/chat/completions")) {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean };
        if (body.stream) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive"
          });
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl_1",
              choices: [{ index: 0, delta: { role: "assistant", content: "Hello " } }]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl_1",
              choices: [{ index: 0, delta: { content: "world!" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 70, completion_tokens: 50, total_tokens: 120 }
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "cmpl_nonstream",
            choices: [{ index: 0, message: { role: "assistant", content: "OK" } }],
            usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 }
          })
        );
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind mock upstream");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    receivedHeaders,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

describe("apps/control-plane (Auth + Isolation + BYOK + LLM Gateway + Quotas + Audit)", () => {
  it("enforces auth, workspace isolation, webhook secret, ticket WS replay, and realtime user disablement", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-auth-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 1. 未认证请求及 x-user-id 冒充请求必须被拦截
    const unauthRpc = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-user-id": "forev" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session.list", params: {} })
    });
    expect(unauthRpc.status).toBe(401);

    const statusBefore = (await (await fetch(`${baseUrl}/api/auth/status`)).json()) as {
      initialized: boolean;
    };
    expect(statusBefore.initialized).toBe(false);

    // 2. 初始化首个管理员账号，并创建一个普通用户 Alice 与 Bob
    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Acme Corp",
        email: "admin@acme.test",
        displayName: "Admin",
        password: "Password123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;
    expect(adminAuth.user.platformRole).toBe("platform_admin");

    // 重复 bootstrap 必须返回 409
    const secondBoot = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Other",
        email: "other@acme.test",
        displayName: "Other",
        password: "Password123!"
      })
    });
    expect(secondBoot.status).toBe(409);

    // 管理员创建 Alice 与 Bob
    const createUser = async (email: string, name: string) => {
      const r = await fetch(`${baseUrl}/api/admin/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({ email, displayName: name, password: "UserPass123!", orgRole: "member" })
      });
      expect(r.status).toBe(201);
      return (await r.json()) as { userId: string };
    };
    const aliceMember = await createUser("alice@acme.test", "Alice");
    await createUser("bob@acme.test", "Bob");

    // 管理员配置组织级 mock 供应商与模型
    const provRes = await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ name: "Org Mock", type: "mock", enabled: true })
    });
    const orgMockProv = (await provRes.json()) as ControlProviderSummary;

    await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: orgMockProv.id,
        modelKey: "mock-echo-agent",
        label: "Mock Echo",
        enabled: true
      })
    });

    // Alice 与 Bob 登录
    const loginUser = async (email: string) => {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "UserPass123!" })
      });
      expect(r.status).toBe(200);
      return (await r.json()) as AuthTokensResponse;
    };
    const aliceAuth = await loginUser("alice@acme.test");
    const bobAuth = await loginUser("bob@acme.test");

    const aliceWorkspaces = (await (
      await fetch(`${baseUrl}/api/me/workspaces`, {
        headers: { Authorization: `Bearer ${aliceAuth.accessToken}` }
      })
    ).json()) as WorkspaceSummary[];
    expect(aliceWorkspaces).toHaveLength(1);
    const aliceWsId = aliceWorkspaces[0]!.id;

    // 3. Bob 越权访问 Alice 的工作区或管理端 API 必须被拒绝 403
    const bobStealWs = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bobAuth.accessToken}`,
        "X-Workspace-Id": aliceWsId
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session.list", params: {} })
    });
    expect(bobStealWs.status).toBe(403);

    const bobAdminReq = await fetch(`${baseUrl}/api/admin/users`, {
      headers: { Authorization: `Bearer ${bobAuth.accessToken}` }
    });
    expect(bobAdminReq.status).toBe(403);

    // 4. Alice 注册 Webhook Routine 并验证 webhookSecret 鉴权与离线事件回放
    const routineRes = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aliceAuth.accessToken}`,
          "X-Workspace-Id": aliceWsId
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "routine.upsert",
          params: {
            id: "rtn-alice-1",
            name: "Daily Scan",
            prompt: "Summarize workspace status",
            webhookEnabled: true,
            webhookSecret: "my-hook-secret",
            enabled: true,
            workspaceId: aliceWsId,
            lastStatus: "idle"
          }
        })
      })
    ).json()) as JsonRpcResponse;
    expect(routineRes.error).toBeUndefined();

    // 等待异步 routine 同步落库
    await new Promise((r) => setTimeout(r, 150));

    // 错误的 webhook secret 必须返回 401
    const badHook = await fetch(`${baseUrl}/webhooks/rtn-alice-1`, {
      method: "POST",
      headers: { "x-webhook-secret": "wrong" }
    });
    expect(badHook.status).toBe(401);

    // 正确 secret 触发
    const goodHook = await fetch(`${baseUrl}/webhooks/rtn-alice-1`, {
      method: "POST",
      headers: { "x-webhook-secret": "my-hook-secret" }
    });
    expect(goodHook.status).toBe(200);
    const hookJson = (await goodHook.json()) as { ok: boolean; sessionId: string };
    expect(hookJson.ok).toBe(true);
    expect(hookJson.sessionId).toMatch(/^sess_/);

    await new Promise((r) => setTimeout(r, 350));

    // 5. 申请一次性 WS Ticket，并验证不可重复消费
    const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${aliceAuth.accessToken}`
      },
      body: JSON.stringify({ purpose: "ws", workspaceId: aliceWsId })
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws?ticket=${ticket}`);
    const replayed: HarnessEventEnvelope[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "subscribe", sessionId: hookJson.sessionId, afterSeq: 0 }));
      });
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString()) as { type?: string; envelope?: HarnessEventEnvelope };
        if (msg.type === "event" && msg.envelope) {
          replayed.push(msg.envelope);
          if (msg.envelope.event.type === "message.completed") {
            resolve();
          }
        }
      });
      ws.once("error", reject);
    });
    expect(replayed.some((e) => e.event.type === "routine.triggered")).toBe(true);

    // 二次使用同一张 ticket 必须失败
    await expect(
      new Promise<void>((resolve, reject) => {
        const wsDup = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws?ticket=${ticket}`);
        wsDup.once("open", () => {
          wsDup.close();
          resolve();
        });
        wsDup.once("close", (code) => {
          if (code === 4401) reject(new Error("rejected"));
        });
        wsDup.once("error", reject);
      })
    ).rejects.toThrow();

    // 6. 管理员经中控运行数据 API 查看 Alice 工作区元数据（会话列表与存储统计）
    const runtimeDetail = (await (
      await fetch(`${baseUrl}/api/admin/runtime/workspaces/${aliceWsId}`, {
        headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
      })
    ).json()) as WorkspaceRuntimeDetail;
    expect(runtimeDetail.sessions.some((s) => s.id === hookJson.sessionId)).toBe(true);
    expect(runtimeDetail.storageStats).toBeDefined();

    // 7. 管理员停用 Alice：活跃 WS 立即被关闭，且原 Access Token 立即失效 403
    const wsClosedPromise = new Promise<void>((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) resolve();
      else ws.once("close", () => resolve());
    });
    const disableRes = await fetch(`${baseUrl}/api/admin/users/${aliceMember.userId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ status: "disabled" })
    });
    expect(disableRes.status).toBe(200);
    await wsClosedPromise;

    const aliceMeAfterDisable = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${aliceAuth.accessToken}` }
    });
    expect(aliceMeAfterDisable.status).toBe(401);

    const aliceReloginAfterDisable = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@acme.test", password: "UserPass123!" })
    });
    expect(aliceReloginAfterDisable.status).toBe(403);

    // 8. 验证审计日志写入且没有对外删除途径
    const auditList = (await (
      await fetch(`${baseUrl}/api/admin/audit-logs`, {
        headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
      })
    ).json()) as { items: Array<{ action: string }> };
    expect(auditList.items.some((a) => a.action === "user.update")).toBe(true);
    expect(auditList.items.some((a) => a.action === "runtime.workspace.inspect")).toBe(true);
  });

  it("proxies LLM requests without exposing keys, records real SSE usage, enforces org hard quota, and exempts personal BYOK", async () => {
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

    // 2. 普通用户添加个人 BYOK 供应商并拉取/启用模型
    const myProv = (await (
      await fetch(`${baseUrl}/api/me/providers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${devAuth.accessToken}`
        },
        body: JSON.stringify({
          name: "My Personal OpenAI",
          type: "openai",
          baseUrl: upstream.baseUrl,
          apiKey: "sk-personal-byok-7777"
        })
      })
    ).json()) as ControlProviderSummary;
    expect(myProv.scope).toBe("personal");
    expect(myProv.apiKeyMasked).toBe("sk-p...7777");

    const discovered = (await (
      await fetch(`${baseUrl}/api/me/providers/fetch-models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${devAuth.accessToken}`
        },
        body: JSON.stringify({ providerId: myProv.id })
      })
    ).json()) as { models: Array<{ model: string }> };
    expect(discovered.models[0]?.model).toBe("gpt-4o-mini");

    const myModel = (await (
      await fetch(`${baseUrl}/api/me/models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${devAuth.accessToken}`
        },
        body: JSON.stringify({
          providerId: myProv.id,
          modelKey: "gpt-4o-mini",
          label: "Personal GPT-4o Mini",
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;

    // 管理员不能看到或盗用普通用户的个人 BYOK 模型
    const ownerCatalog = (await (
      await fetch(`${baseUrl}/api/me/catalog`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as EffectiveCatalogResponse;
    expect(ownerCatalog.models.some((m) => m.id === myModel.id)).toBe(false);

    // 3. 普通用户拿到运行时上下文中的短时 llmToken
    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${devAuth.accessToken}` }
      })
    ).json()) as { llmGatewayBaseUrl: string; llmToken: string };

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

    // 4. 组织配额已耗尽，但调用自己的个人 BYOK 模型不受影响，且上游换成了个人 key
    const personalCall = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai/${myModel.id}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          stream: false,
          messages: [{ role: "user", content: "hi via byok" }]
        })
      }
    );
    expect(personalCall.status).toBe(200);
    expect(upstream.receivedHeaders[upstream.receivedHeaders.length - 1]?.authorization).toBe(
      "Bearer sk-personal-byok-7777"
    );

    // 5. 用量看板精准拆分 org 与 personal_byok
    const dashboard = (await (
      await fetch(`${baseUrl}/api/admin/usage/dashboard?range=today`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as UsageDashboardStats;
    expect(dashboard.totals.orgTokens).toBe(120);
    expect(dashboard.totals.personalByokTokens).toBe(50);
    expect(dashboard.totals.totalTokens).toBe(170);
    expect(dashboard.totals.orgCostUsd).toBeGreaterThan(0);
    expect(dashboard.totals.personalByokCostUsd).toBe(0);
  });

  it("skips legacy invalid cron routines in RoutineScheduler without interrupting valid routines", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-sched-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const legacyInvalid: RoutineDefinition = {
      id: "rtn-legacy-bad",
      name: "Legacy Bad Cron",
      prompt: "Should be skipped",
      scheduleCron: "not a cron at all",
      webhookEnabled: true,
      enabled: true,
      workspaceId: "ws-legacy",
      lastStatus: "idle"
    };
    const validRoutine: RoutineDefinition = {
      id: "rtn-valid-daily",
      name: "Valid Daily",
      prompt: "Run daily check",
      scheduleCron: "0 9 * * *",
      webhookEnabled: true,
      enabled: true,
      workspaceId: "ws-legacy",
      lastStatus: "idle"
    };
    await driver.persistence.routines.upsert(legacyInvalid);
    await driver.persistence.routines.upsert(validRoutine);

    const srv = await createHarnessServer({ driver });
    const srvUrl = await srv.listen(0, "127.0.0.1");
    const scheduler = new RoutineScheduler({
      ensureSandbox: async (userId, workspaceId) => ({
        sandboxId: "stub-sbx",
        userId,
        workspaceId,
        status: "running",
        serverUrl: srvUrl,
        vncWsUrl: "ws://127.0.0.1:6080",
        createdAt: new Date().toISOString()
      }),
      stopSandbox: async () => true,
      listSandboxes: async () => [],
      getSandbox: async () => null,
      close: async () => {}
    });

    cleanups.push(async () => {
      scheduler.stopAll();
      await srv.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    await expect(scheduler.syncWorkspaceRoutines("forev", "ws-legacy")).resolves.toBeUndefined();

    expect(scheduler.hasScheduledJob("rtn-legacy-bad")).toBe(false);
    expect(scheduler.getRoutine("rtn-legacy-bad")?.lastStatus).toBe("error");
    expect(scheduler.getRegistrationError("rtn-legacy-bad")).toContain("Invalid cron expression");

    expect(scheduler.hasScheduledJob("rtn-valid-daily")).toBe(true);
    expect(scheduler.getRoutine("rtn-valid-daily")?.lastStatus).toBe("idle");
    expect(scheduler.getRegistrationError("rtn-valid-daily")).toBeUndefined();
  });
});
