import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { describe, expect, it } from "vitest";
import { createChatModel } from "@tracking-harness/harness-core";
import type {
  AuthTokensResponse,
  ControlModelSummary,
  ControlProviderSummary,
  ManagedRuntimeContext
} from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

describe("LLM proxy security: model identity locking, endpoint allowlist & stream abort billing (#643)", () => {
  it("blocks model spoofing, unauthorized methods/paths, and records fallback usage on early stream disconnect", async () => {
    const receivedUpstreamPaths: string[] = [];
    let upstreamAborted = false;

    const upstreamServer = http.createServer((req, res) => {
      receivedUpstreamPaths.push(`${req.method} ${req.url}`);
      req.on("close", () => {
        if (!res.writableEnded) {
          upstreamAborted = true;
        }
      });

      if (req.url?.includes("chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean; model?: string };
          if (parsed.stream) {
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hello world chunk 1 " } }] })}\n\n`);
            const timer = setInterval(() => {
              if (res.writableEnded || res.destroyed) {
                clearInterval(timer);
                return;
              }
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "more streaming content " } }] })}\n\n`);
            }, 50);
            res.on("close", () => clearInterval(timer));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "chatcmpl-test",
              model: parsed.model,
              choices: [{ message: { role: "assistant", content: "ok" } }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
            })
          );
        });
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
    const addr = upstreamServer.address() as { port: number };
    const upstreamBaseUrl = `http://127.0.0.1:${addr.port}/v1`;
    cleanups.push(() => new Promise<void>((resolve) => upstreamServer.close(() => resolve())));

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-llm-sec-"));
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
          orgName: "Sec Lab",
          email: "admin@seclab.test",
          displayName: "Admin",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const providerRes = await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        name: "Test OpenAI",
        type: "openai",
        baseUrl: upstreamBaseUrl,
        apiKey: "sk-test-upstream-secret"
      })
    });
    expect(providerRes.status, await providerRes.clone().text()).toBe(201);
    const provider = (await providerRes.json()) as ControlProviderSummary;

    const modelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        providerId: provider.id,
        modelKey: "gpt-4o-mini",
        label: "GPT-4o Mini",
        inputPricePerMtok: 1,
        outputPricePerMtok: 2,
        enabled: true
      })
    });
    expect(modelRes.status, await modelRes.clone().text()).toBe(200);
    const model = (await modelRes.json()) as ControlModelSummary;

    const geminiProviderRes = await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        name: "Test Gemini",
        type: "google-genai",
        baseUrl: `http://127.0.0.1:${addr.port}`,
        apiKey: "AIza-test-secret"
      })
    });
    expect(geminiProviderRes.status, await geminiProviderRes.clone().text()).toBe(201);
    const geminiProvider = (await geminiProviderRes.json()) as ControlProviderSummary;

    const geminiModelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        providerId: geminiProvider.id,
        modelKey: "gemini-2.5-flash",
        label: "Gemini Flash",
        inputPricePerMtok: 1,
        outputPricePerMtok: 2,
        enabled: true
      })
    });
    expect(geminiModelRes.status, await geminiModelRes.clone().text()).toBe(200);
    const geminiModel = (await geminiModelRes.json()) as ControlModelSummary;

    const rtCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;
    expect(rtCtx.llmToken).toBeTruthy();

    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${rtCtx.llmToken}`
    };

    // 1. JSON body 模型篡改拦截（403 MODEL_MISMATCH）
    const spoofRes = await fetch(`${baseUrl}/llm/openai/${model.id}/chat/completions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ model: "o3-pro", messages: [{ role: "user", content: "hi" }] })
    });
    expect(spoofRes.status).toBe(403);
    expect(receivedUpstreamPaths).toHaveLength(0);

    // 2. Gemini URL 模型篡改拦截（403 MODEL_MISMATCH）
    const geminiSpoofRes = await fetch(
      `${baseUrl}/llm/google-genai/${geminiModel.id}/v1beta/models/gemini-2.5-pro:generateContent`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ contents: [] })
      }
    );
    expect(geminiSpoofRes.status).toBe(403);

    // 3. 非推理管理端点与方法拦截
    const filesGet = await fetch(`${baseUrl}/llm/openai/${model.id}/files`, {
      method: "GET",
      headers: { Authorization: `Bearer ${rtCtx.llmToken}` }
    });
    expect(filesGet.status).toBe(403);

    const filesDel = await fetch(`${baseUrl}/llm/openai/${model.id}/files/file-1`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${rtCtx.llmToken}` }
    });
    expect(filesDel.status).toBe(404);

    const traversal = await fetch(`${baseUrl}/llm/openai/${model.id}/chat/../files`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({})
    });
    expect(traversal.status).toBe(403);

    expect(receivedUpstreamPaths).toHaveLength(0);

    // 4. 合法调用正常通过
    const okRes = await fetch(`${baseUrl}/llm/openai/${model.id}/chat/completions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] })
    });
    expect(okRes.status).toBe(200);
    expect(receivedUpstreamPaths).toEqual(["POST /v1/chat/completions"]);

    // 5. 流式提前中断触发上游 abort 且记录非零保底用量
    const ac = new AbortController();
    const streamRes = await fetch(`${baseUrl}/llm/openai/${model.id}/chat/completions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        model: "gpt-4o-mini",
        stream: true,
        messages: [{ role: "user", content: "stream me a very long security test prompt" }]
      }),
      signal: ac.signal
    });
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.value?.byteLength).toBeGreaterThan(0);
    ac.abort();
    await reader.cancel().catch(() => {});

    // 等待异步收尾记账与上游中止传播
    await new Promise((r) => setTimeout(r, 250));
    expect(upstreamAborted).toBe(true);

    const errLogs = await cp.db.query<{ input_tokens: number; output_tokens: number; total_tokens: number; error_code: string | null }>(
      `SELECT input_tokens, output_tokens, total_tokens, error_code
       FROM cc_llm_usage_logs
       WHERE status = 'error'
       ORDER BY created_at DESC LIMIT 1`
    );
    expect(errLogs.rows[0]?.error_code).toBe("STREAM_INTERRUPTED");
    expect(errLogs.rows[0]!.input_tokens).toBeGreaterThan(0);
    expect(errLogs.rows[0]!.output_tokens).toBeGreaterThan(0);
    expect(errLogs.rows[0]!.total_tokens).toBeGreaterThan(0);
  }, 30_000);

  it("captures, validates, strips x-harness-reasoning-effort and persists it across all usage log paths (#733)", async () => {
    const capturedUpstreamHeaders: Array<Record<string, string | string[] | undefined>> = [];
    const upstreamServer = http.createServer((req, res) => {
      capturedUpstreamHeaders.push({ ...req.headers });
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        const parsed = bodyText ? (JSON.parse(bodyText) as { stream?: boolean; model?: string }) : {};
        if (parsed.stream) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-stream-733",
              choices: [{ delta: { content: "hi" } }],
              usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-ok-733",
            model: parsed.model,
            choices: [{ message: { role: "assistant", content: "ok" } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
          })
        );
      });
    });

    await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
    const addr = upstreamServer.address() as { port: number };
    const upstreamBaseUrl = `http://127.0.0.1:${addr.port}/v1`;
    cleanups.push(() => new Promise<void>((resolve) => upstreamServer.close(() => resolve())));

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-effort-733-"));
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
          orgName: "Effort Lab",
          email: "admin@effort.test",
          displayName: "Admin",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const adminHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${boot.accessToken}`
    };

    const provider = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          name: "Effort OpenAI",
          type: "openai",
          baseUrl: upstreamBaseUrl,
          apiKey: "sk-effort-secret"
        })
      })
    ).json()) as ControlProviderSummary;

    const model = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          providerId: provider.id,
          modelKey: "gpt-5",
          label: "GPT-5",
          inputPricePerMtok: 1,
          outputPricePerMtok: 2,
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;

    const anthropicProvider = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          name: "Effort Anthropic",
          type: "anthropic",
          baseUrl: upstreamBaseUrl,
          apiKey: "sk-ant-secret"
        })
      })
    ).json()) as ControlProviderSummary;

    const anthropicModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          providerId: anthropicProvider.id,
          modelKey: "claude-sonnet-4",
          label: "Claude Sonnet 4",
          inputPricePerMtok: 1,
          outputPricePerMtok: 2,
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;

    const unreachableProvider = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          name: "Unreachable OpenAI",
          type: "openai",
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "sk-dead-secret"
        })
      })
    ).json()) as ControlProviderSummary;

    const unreachableModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          providerId: unreachableProvider.id,
          modelKey: "gpt-5-dead",
          label: "GPT-5 Dead",
          inputPricePerMtok: 1,
          outputPricePerMtok: 2,
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;

    const rtCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;

    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${rtCtx.llmToken}`
    };

    // 1. 非流式 + 合法 header：落库 high 且剥离不透传上游
    const r1 = await fetch(`${baseUrl}/llm/openai/${model.id}/chat/completions`, {
      method: "POST",
      headers: { ...authHeaders, "x-harness-reasoning-effort": "HIGH", "x-harness-session-id": "s-1" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] })
    });
    expect(r1.status).toBe(200);
    expect(capturedUpstreamHeaders[0]?.["x-harness-reasoning-effort"]).toBeUndefined();

    // 2. 流式 SSE + 合法 header：落库 xhigh
    const r2 = await fetch(`${baseUrl}/llm/openai/${model.id}/chat/completions`, {
      method: "POST",
      headers: { ...authHeaders, "x-harness-reasoning-effort": "xhigh", "x-harness-session-id": "s-2" },
      body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "stream" }] })
    });
    expect(r2.status).toBe(200);
    await r2.text();
    expect(capturedUpstreamHeaders[1]?.["x-harness-reasoning-effort"]).toBeUndefined();

    // 3. 非法 header：不阻断请求，落库 null
    const r3 = await fetch(`${baseUrl}/llm/openai/${model.id}/chat/completions`, {
      method: "POST",
      headers: { ...authHeaders, "x-harness-reasoning-effort": "ultra", "x-harness-session-id": "s-3" },
      body: JSON.stringify({ messages: [{ role: "user", content: "bad header" }] })
    });
    expect(r3.status).toBe(200);
    expect(capturedUpstreamHeaders[2]?.["x-harness-reasoning-effort"]).toBeUndefined();

    // 4. 缺失 header + 请求体兜底推断（OpenAI reasoning_effort 与 Anthropic thinking.disabled）
    const r4 = await fetch(`${baseUrl}/llm/openai/${model.id}/chat/completions`, {
      method: "POST",
      headers: { ...authHeaders, "x-harness-session-id": "s-4" },
      body: JSON.stringify({ reasoning_effort: "medium", messages: [{ role: "user", content: "fallback" }] })
    });
    expect(r4.status).toBe(200);

    const r5 = await fetch(`${baseUrl}/llm/anthropic/${anthropicModel.id}/v1/messages`, {
      method: "POST",
      headers: { ...authHeaders, "x-harness-session-id": "s-5" },
      body: JSON.stringify({
        thinking: { type: "disabled" },
        messages: [{ role: "user", content: "no think" }]
      })
    });
    expect(r5.status).toBe(200);

    // 5. 上游连接失败（UPSTREAM_FETCH_ERROR）：落库 low
    const r6 = await fetch(`${baseUrl}/llm/openai/${unreachableModel.id}/chat/completions`, {
      method: "POST",
      headers: { ...authHeaders, "x-harness-reasoning-effort": "low", "x-harness-session-id": "s-6" },
      body: JSON.stringify({ messages: [{ role: "user", content: "dead" }] })
    });
    expect(r6.status).toBe(502);

    // 6. 配额拒绝（quota_rejected）：落库 max
    const quotaRes = await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        targetType: "org",
        targetId: boot.activeOrg.id,
        period: "daily",
        maxTotalTokens: 1,
        enabled: true
      })
    });
    expect(quotaRes.status).toBe(200);

    const r7 = await fetch(`${baseUrl}/llm/openai/${model.id}/chat/completions`, {
      method: "POST",
      headers: { ...authHeaders, "x-harness-reasoning-effort": "max", "x-harness-session-id": "s-7" },
      body: JSON.stringify({ messages: [{ role: "user", content: "over quota" }] })
    });
    expect(r7.status).toBe(402);

    await new Promise((r) => setTimeout(r, 100));

    const logs = await cp.db.query<{
      session_id: string | null;
      reasoning_effort: string | null;
      status: string;
      error_code: string | null;
    }>(
      `SELECT session_id, reasoning_effort, status, error_code
       FROM cc_llm_usage_logs
       WHERE session_id IN ('s-1','s-2','s-3','s-4','s-5','s-6','s-7')`
    );
    const bySession = new Map(logs.rows.map((row) => [row.session_id, row]));
    expect(bySession.get("s-1")?.reasoning_effort).toBe("high");
    expect(bySession.get("s-2")?.reasoning_effort).toBe("xhigh");
    expect(bySession.get("s-3")?.reasoning_effort).toBeNull();
    expect(bySession.get("s-4")?.reasoning_effort).toBe("medium");
    expect(bySession.get("s-5")?.reasoning_effort).toBe("off");
    expect(bySession.get("s-6")?.reasoning_effort).toBe("low");
    expect(bySession.get("s-6")?.error_code).toBe("UPSTREAM_FETCH_ERROR");
    expect(bySession.get("s-7")?.reasoning_effort).toBe("max");
    expect(bySession.get("s-7")?.status).toBe("quota_rejected");

    // 7. 审计日志 detail_json 中同步记录 reasoningEffort
    const auditRows = await cp.db.query<{
      detail_json: { sessionId?: string; reasoningEffort?: string | null };
    }>(`SELECT detail_json FROM cc_audit_logs WHERE action = 'llm.invoke'`);
    const auditBySession = new Map(
      auditRows.rows.map((r) => [r.detail_json.sessionId, r.detail_json.reasoningEffort])
    );
    expect(auditBySession.get("s-1")).toBe("high");
    expect(auditBySession.get("s-7")).toBe("max");

    // 8. 历史存量 NULL 记录在 API 查询中正常映射返回
    const listRes = await fetch(`${baseUrl}/api/admin/usage/logs?limit=20`, {
      headers: adminHeaders
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      items: Array<{ sessionId: string | null; reasoningEffort?: string | null }>;
    };
    const apiBySession = new Map(listBody.items.map((item) => [item.sessionId, item.reasoningEffort]));
    expect(apiBySession.get("s-1")).toBe("high");
    expect(apiBySession.get("s-3")).toBeNull();
  }, 30_000);

  it("preserves reasoning_content for DeepSeek/compatible upstreams, strips it for official OpenAI, and infers DeepSeek thinking.disabled as off (#772 #773)", async () => {
    const capturedByUrl: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      capturedByUrl.push({ url, body: parsed });
      return new Response(
        JSON.stringify({
          id: "chatcmpl-gateway",
          model: parsed.model ?? "test-model",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-ds-compat-"));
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
          orgName: "Reasoning Compat Lab",
          email: "admin@compat.test",
          displayName: "Admin",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const adminHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${boot.accessToken}`
    };

    const dsProvider = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          name: "DeepSeek Official",
          type: "deepseek",
          baseUrl: "https://api.deepseek.com",
          apiKey: "sk-ds-secret"
        })
      })
    ).json()) as ControlProviderSummary;

    const dsModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          providerId: dsProvider.id,
          modelKey: "deepseek-v4-flash",
          label: "DeepSeek V4 Flash",
          inputPricePerMtok: 0.5,
          outputPricePerMtok: 1,
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;

    const officialOpenAiProvider = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          name: "Official OpenAI",
          type: "openai",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-oai-secret"
        })
      })
    ).json()) as ControlProviderSummary;

    const officialOpenAiModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          providerId: officialOpenAiProvider.id,
          modelKey: "gpt-5.4",
          label: "GPT-5.4",
          inputPricePerMtok: 2,
          outputPricePerMtok: 8,
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;

    const compatOpenAiProvider = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          name: "Compat Relay",
          type: "openai",
          baseUrl: "https://relay.compat.test/v1",
          apiKey: "sk-relay-secret"
        })
      })
    ).json()) as ControlProviderSummary;

    const compatOpenAiModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          providerId: compatOpenAiProvider.id,
          modelKey: "deepseek-v4-flash",
          label: "Compat DeepSeek",
          inputPricePerMtok: 0.5,
          outputPricePerMtok: 1,
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;

    const rtCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;

    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${rtCtx.llmToken}`
    };

    const messagesWithReasoning = [
      { role: "user", content: "查询天气" },
      {
        role: "assistant",
        content: "",
        reasoning_content: "先调用工具查一下",
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "get_weather", arguments: "{}" } }
        ]
      },
      { role: "tool", tool_call_id: "call_1", content: "晴" }
    ];

    // 1. DeepSeek 网关保留 reasoning_content，且缺失头时 thinking.disabled 落库 off
    const rDs = await fetch(`${baseUrl}/llm/deepseek/${dsModel.id}/chat/completions`, {
      method: "POST",
      headers: { ...authHeaders, "x-harness-session-id": "s-ds-off" },
      body: JSON.stringify({
        model: "deepseek-v4-flash",
        thinking: { type: "disabled" },
        messages: messagesWithReasoning
      })
    });
    expect(rDs.status).toBe(200);

    // 2. 官方 OpenAI 网关剥离残留 reasoning_content，避免官方端点 400
    const rOai = await fetch(`${baseUrl}/llm/openai/${officialOpenAiModel.id}/chat/completions`, {
      method: "POST",
      headers: { ...authHeaders, "x-harness-session-id": "s-oai-strip" },
      body: JSON.stringify({
        model: "gpt-5.4",
        reasoning_effort: "xhigh",
        messages: messagesWithReasoning
      })
    });
    expect(rOai.status).toBe(200);

    // 3. 第三方 OpenAI 兼容网关原样保留 reasoning_content
    const rCompat = await fetch(`${baseUrl}/llm/openai/${compatOpenAiModel.id}/chat/completions`, {
      method: "POST",
      headers: { ...authHeaders, "x-harness-session-id": "s-compat-keep" },
      body: JSON.stringify({
        model: "deepseek-v4-flash",
        messages: messagesWithReasoning
      })
    });
    expect(rCompat.status).toBe(200);

    expect(capturedByUrl).toHaveLength(3);
    const dsAssistant = (capturedByUrl[0]!.body.messages as Array<Record<string, unknown>>)[1]!;
    expect(dsAssistant.reasoning_content).toBe("先调用工具查一下");

    const oaiAssistant = (capturedByUrl[1]!.body.messages as Array<Record<string, unknown>>)[1]!;
    expect(oaiAssistant.reasoning_content).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(oaiAssistant, "reasoning_content")).toBe(false);

    const compatAssistant = (capturedByUrl[2]!.body.messages as Array<Record<string, unknown>>)[1]!;
    expect(compatAssistant.reasoning_content).toBe("先调用工具查一下");

    await new Promise((r) => setTimeout(r, 100));
    const logs = await cp.db.query<{ session_id: string | null; reasoning_effort: string | null }>(
      `SELECT session_id, reasoning_effort FROM cc_llm_usage_logs
       WHERE session_id IN ('s-ds-off', 's-oai-strip')`
    );
    const bySession = new Map(logs.rows.map((row) => [row.session_id, row.reasoning_effort]));
    expect(bySession.get("s-ds-off")).toBe("off");
    expect(bySession.get("s-oai-strip")).toBe("xhigh");
  }, 30_000);

  it("end-to-end forwards real reasoning_effort / reasoning.effort from createChatModel for grok-4.7 through /llm proxy to upstream channel", async () => {
    const capturedUpstream: Array<{
      url: string;
      headers: http.IncomingHttpHeaders;
      body: Record<string, unknown>;
    }> = [];

    const upstreamServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        capturedUpstream.push({
          url: req.url ?? "",
          headers: { ...req.headers },
          body
        });

        if (req.url?.includes("/responses")) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          const writeEvt = (type: string, data: Record<string, unknown>) =>
            res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
          writeEvt("response.created", {
            response: { id: "resp_grok_1", model: "grok-4.7", status: "in_progress", output: [] }
          });
          writeEvt("response.output_text.delta", {
            item_id: "msg_g1",
            output_index: 0,
            content_index: 0,
            delta: "grok-responses-ok"
          });
          writeEvt("response.completed", {
            response: {
              id: "resp_grok_1",
              model: "grok-4.7",
              status: "completed",
              output: [
                {
                  id: "msg_g1",
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  content: [{ type: "output_text", text: "grok-responses-ok", annotations: [] }]
                }
              ],
              usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 }
            }
          });
          res.end();
          return;
        }

        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-grok-1",
            object: "chat.completion.chunk",
            model: "grok-4.7",
            choices: [{ index: 0, delta: { role: "assistant", content: "grok-completions-ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });

    await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstreamServer.address() as { port: number }).port;
    const upstreamBase = `http://127.0.0.1:${upstreamPort}/v1`;
    cleanups.push(() => new Promise<void>((resolve) => upstreamServer.close(() => resolve())));

    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "th-grok-e2e-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpRoot);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");
    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          orgName: "Grok Wire Org",
          email: "admin@grok-wire.local",
          displayName: "Admin",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const adminHeaders = {
      authorization: `Bearer ${boot.accessToken}`,
      "content-type": "application/json"
    };

    const completionsProvider = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          name: "Grok Completions Relay",
          type: "openai",
          baseUrl: upstreamBase,
          apiKey: "sk-upstream-grok-completions"
        })
      })
    ).json()) as ControlProviderSummary;

    const responsesProvider = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          name: "Grok Responses Relay",
          type: "openai-responses",
          baseUrl: upstreamBase,
          apiKey: "sk-upstream-grok-responses"
        })
      })
    ).json()) as ControlProviderSummary;

    const completionsModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          providerId: completionsProvider.id,
          modelKey: "grok-4.7",
          label: "Grok 4.7 (Completions)",
          enabled: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
          reasoningEffort: "xhigh"
        })
      })
    ).json()) as ControlModelSummary;

    const responsesModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          providerId: responsesProvider.id,
          modelKey: "grok-4.7",
          label: "Grok 4.7 (Responses)",
          enabled: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
          reasoningEffort: "xhigh"
        })
      })
    ).json()) as ControlModelSummary;

    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;

    // 1. OpenAI Completions 协议：createChatModel -> 中控 /llm/openai/:id -> 上游渠道
    const chatCompletions = createChatModel(
      {
        id: completionsModel.id,
        provider: "openai",
        model: "grok-4.7",
        label: "Grok 4.7 (Completions)",
        enabled: true,
        baseUrl: `${runtimeCtx.llmGatewayBaseUrl}/openai/${encodeURIComponent(completionsModel.id)}`,
        apiKey: runtimeCtx.llmToken,
        supportsReasoning: true,
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
        reasoningEffort: "xhigh",
        contextWindowTokens: 500_000,
        maxOutputTokens: 128_000,
        temperature: 0.2,
        fallbackModels: []
      },
      {
        extraHeaders: {
          "x-harness-session-id": "sess-grok-completions",
          "x-harness-reasoning-effort": "xhigh"
        }
      }
    );

    let reply1 = "";
    for await (const chunk of await chatCompletions.stream([["human", "hello grok completions"]])) {
      reply1 += chunk.text;
    }
    expect(reply1).toBe("grok-completions-ok");

    // 2. OpenAI Responses 协议：createChatModel -> 中控 /llm/openai-responses/:id -> 上游渠道
    const chatResponses = createChatModel(
      {
        id: responsesModel.id,
        provider: "openai-responses",
        model: "grok-4.7",
        label: "Grok 4.7 (Responses)",
        enabled: true,
        baseUrl: `${runtimeCtx.llmGatewayBaseUrl}/openai-responses/${encodeURIComponent(responsesModel.id)}`,
        apiKey: runtimeCtx.llmToken,
        supportsReasoning: true,
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
        reasoningEffort: "xhigh",
        contextWindowTokens: 500_000,
        maxOutputTokens: 128_000,
        temperature: 0.2,
        fallbackModels: []
      },
      {
        extraHeaders: {
          "x-harness-session-id": "sess-grok-responses",
          "x-harness-reasoning-effort": "xhigh"
        }
      }
    );

    let reply2 = "";
    for await (const chunk of await chatResponses.stream([["human", "hello grok responses"]])) {
      reply2 += chunk.text;
    }
    expect(reply2).toBe("grok-responses-ok");

    expect(capturedUpstream).toHaveLength(2);
    // 验证上游渠道真实收到的 JSON 请求体携带推理强度，且内部头已被剥离
    expect(capturedUpstream[0]!.url).toContain("/chat/completions");
    expect(capturedUpstream[0]!.body.model).toBe("grok-4.7");
    expect(capturedUpstream[0]!.body.reasoning_effort).toBe("xhigh");
    expect(capturedUpstream[0]!.headers["x-harness-reasoning-effort"]).toBeUndefined();

    expect(capturedUpstream[1]!.url).toContain("/responses");
    expect(capturedUpstream[1]!.body.model).toBe("grok-4.7");
    expect(capturedUpstream[1]!.body.reasoning).toEqual({ effort: "xhigh", summary: "auto" });
    expect(capturedUpstream[1]!.headers["x-harness-reasoning-effort"]).toBeUndefined();

    await new Promise((r) => setTimeout(r, 100));
    const usageRows = await cp.db.query<{ session_id: string; reasoning_effort: string | null }>(
      `SELECT session_id, reasoning_effort
       FROM cc_llm_usage_logs
       WHERE session_id IN ('sess-grok-completions', 'sess-grok-responses')`
    );
    const usageBySession = new Map(usageRows.rows.map((r) => [r.session_id, r.reasoning_effort]));
    expect(usageBySession.get("sess-grok-completions")).toBe("xhigh");
    expect(usageBySession.get("sess-grok-responses")).toBe("xhigh");
  }, 30_000);
});
