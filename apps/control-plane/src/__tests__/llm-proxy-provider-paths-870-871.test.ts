/**
 * 中控 LLM 透明网关自定义 Gemini `/v1` 路径转发与 404 回退、Anthropic `/v1` 去重转发回归测试（Issues #870 & #871）。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AuthTokensResponse,
  ControlModelSummary,
  ControlProviderSummary
} from "@tracking-harness/protocol";
import { clearResolvedProviderBaseUrlCache } from "@tracking-harness/harness-core";
import {
  clearResolvedProviderAuthModeCache,
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

describe("Issues #870 & #871: 中控 LLM 网关 Gemini /v1 回退与 Anthropic /v1 路径去重转发", () => {
  beforeEach(() => {
    clearResolvedProviderAuthModeCache();
    clearResolvedProviderBaseUrlCache();
  });

  afterEach(() => {
    clearResolvedProviderAuthModeCache();
    clearResolvedProviderBaseUrlCache();
  });

  it("正确转发带/不带 /v1 与代理前缀的 Anthropic 与 Gemini 上游请求，并支持未带版本 Gemini 404 自动回退 /v1", async () => {
    const upstreamUrls: string[] = [];

    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      upstreamUrls.push(url);

      // #870: 根地址 Gemini 代理仅开放 /v1，/v1beta 返回 404
      if (url === "https://gem-root.test/v1beta/models/demo:streamGenerateContent?alt=sse") {
        return new Response("missing", { status: 404 });
      }
      if (
        url === "https://gem-root.test/v1/models/demo:streamGenerateContent?alt=sse" ||
        url === "https://gem-explicit.test/proxy/gemini/v1/models/demo:streamGenerateContent?alt=sse"
      ) {
        const sse = `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: "gemini-gw-ok" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 }
        })}\n\n`;
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        });
      }

      // #871: Anthropic 代理（含 /v1、尾斜杠、/proxy/anthropic/v1 与 /proxy/anthropic）
      if (
        url === "https://anth-v1.test/v1/messages" ||
        url === "https://anth-proxy-v1.test/proxy/anthropic/v1/messages" ||
        url === "https://anth-proxy-plain.test/proxy/anthropic/v1/messages"
      ) {
        return Response.json({
          id: "msg_gw_1",
          type: "message",
          role: "assistant",
          model: "demo",
          content: [{ type: "text", text: "anth-gw-ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 5, output_tokens: 3 }
        });
      }

      return new Response("not found", { status: 404 });
    });

    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-870-871-"));
    const manager = new LocalProcessSandboxLifecycleManager(dataDir);
    const runtime = await createControlPlaneServer({ sandboxManager: manager, fetchImpl });
    const baseUrl = await runtime.listen(0, "127.0.0.1");
    cleanups.push(async () => {
      await runtime.close();
      await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Paths Lab",
          email: "owner@paths.test",
          displayName: "Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${boot.accessToken}`
    };

    const createModel = async (input: {
      name: string;
      type: "google-genai" | "anthropic";
      baseUrl: string;
      modelKey: string;
    }) => {
      const prov = (await (
        await fetch(`${baseUrl}/api/admin/providers`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            name: input.name,
            type: input.type,
            baseUrl: input.baseUrl,
            apiKey: "sk-test"
          })
        })
      ).json()) as ControlProviderSummary;
      const model = (await (
        await fetch(`${baseUrl}/api/admin/models`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            providerId: prov.id,
            modelKey: input.modelKey,
            label: input.name,
            enabled: true
          })
        })
      ).json()) as ControlModelSummary;
      return model;
    };

    const gemRoot = await createModel({
      name: "Gem Root",
      type: "google-genai",
      baseUrl: "https://gem-root.test",
      modelKey: "demo"
    });
    const gemExplicitV1 = await createModel({
      name: "Gem Explicit V1",
      type: "google-genai",
      baseUrl: "https://gem-explicit.test/proxy/gemini/v1/",
      modelKey: "demo"
    });
    const anthV1 = await createModel({
      name: "Anth V1",
      type: "anthropic",
      baseUrl: "https://anth-v1.test/v1/",
      modelKey: "demo"
    });
    const anthProxyV1 = await createModel({
      name: "Anth Proxy V1",
      type: "anthropic",
      baseUrl: "https://anth-proxy-v1.test/proxy/anthropic/v1/",
      modelKey: "demo"
    });
    const anthProxyPlain = await createModel({
      name: "Anth Proxy Plain",
      type: "anthropic",
      baseUrl: "https://anth-proxy-plain.test/proxy/anthropic/",
      modelKey: "demo"
    });

    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as { llmGatewayBaseUrl: string; llmToken: string };

    // 1) 未带版本 Gemini：首次 v1beta 404 -> 回退 /v1；第二次直接走 /v1
    const g1 = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/google-genai/${gemRoot.id}/v1beta/models/demo:streamGenerateContent?alt=sse`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": runtimeCtx.llmToken },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] })
      }
    );
    expect(g1.status).toBe(200);
    expect(await g1.text()).toContain("gemini-gw-ok");

    const g2 = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/google-genai/${gemRoot.id}/v1beta/models/demo:streamGenerateContent?alt=sse`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": runtimeCtx.llmToken },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi2" }] }] })
      }
    );
    expect(g2.status).toBe(200);
    expect(await g2.text()).toContain("gemini-gw-ok");

    // 2) 显式带 /v1 的 Gemini：客户端发 v1beta/models/... 也被替换为 /v1/models/...（绝不拼接 /v1/v1beta/）
    const g3 = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/google-genai/${gemExplicitV1.id}/v1beta/models/demo:streamGenerateContent?alt=sse`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": runtimeCtx.llmToken },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi3" }] }] })
      }
    );
    expect(g3.status).toBe(200);
    expect(await g3.text()).toContain("gemini-gw-ok");

    // 3) Anthropic 多种 baseUrl 均正确转发到单层 /v1/messages
    for (const model of [anthV1, anthProxyV1, anthProxyPlain]) {
      const res = await fetch(`${runtimeCtx.llmGatewayBaseUrl}/anthropic/${model.id}/v1/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": runtimeCtx.llmToken,
          "anthropic-version": "2023-06-01"
        },
        body: JSON.stringify({
          model: "demo",
          max_tokens: 64,
          messages: [{ role: "user", content: "hi" }]
        })
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("anth-gw-ok");
    }

    expect(upstreamUrls).toEqual([
      "https://gem-root.test/v1beta/models/demo:streamGenerateContent?alt=sse",
      "https://gem-root.test/v1/models/demo:streamGenerateContent?alt=sse",
      "https://gem-root.test/v1/models/demo:streamGenerateContent?alt=sse",
      "https://gem-explicit.test/proxy/gemini/v1/models/demo:streamGenerateContent?alt=sse",
      "https://anth-v1.test/v1/messages",
      "https://anth-proxy-v1.test/proxy/anthropic/v1/messages",
      "https://anth-proxy-plain.test/proxy/anthropic/v1/messages"
    ]);
  }, 20_000);
});
