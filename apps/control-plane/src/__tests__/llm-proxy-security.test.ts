import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { describe, expect, it } from "vitest";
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
});
