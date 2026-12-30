/**
 * 中控 LLM 透明网关自定义 Gemini / Anthropic 401/403 Authorization: Bearer 鉴权回退测试（Issue #812）。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AuthTokensResponse,
  ControlModelSummary,
  ControlProviderSummary
} from "@tracking-harness/protocol";
import {
  clearResolvedProviderAuthModeCache,
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

interface RecordedUpstreamCall {
  url: string;
  method: string;
  authorization: string | null;
  xApiKey: string | null;
  xGoogApiKey: string | null;
  anthropicVersion: string | null;
}

describe("Issue #812: 中控 LLM 网关自定义 Gemini / Anthropic 401/403 Bearer 鉴权回退与缓存", () => {
  beforeEach(() => {
    clearResolvedProviderAuthModeCache();
  });

  it("自定义 google-genai 与 anthropic 供应商在原生密钥头返回 401/403 时自动回退 Authorization: Bearer（含流式 SSE），并缓存成功鉴权模式", async () => {
    const recorded: RecordedUpstreamCall[] = [];
    const cancelledBodies: string[] = [];

    const makeCancellable401Or403 = (status: 401 | 403, tag: string, closeStream = false): Response => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: "unauthorized" })));
          if (closeStream) {
            controller.close();
          }
        },
        cancel() {
          cancelledBodies.push(tag);
        }
      });
      return new Response(stream, {
        status,
        headers: { "content-type": "application/json" }
      });
    };

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      recorded.push({
        url,
        method: init?.method ?? "GET",
        authorization: headers.get("authorization"),
        xApiKey: headers.get("x-api-key"),
        xGoogApiKey: headers.get("x-goog-api-key"),
        anthropicVersion: headers.get("anthropic-version")
      });

      // 自定义 Gemini 代理：只接受 Authorization: Bearer sk-custom-gemini，拒绝 x-goog-api-key 返回 401
      if (url.startsWith("https://gemini-relay.test/")) {
        if (headers.get("authorization") === "Bearer sk-custom-gemini" && !headers.has("x-goog-api-key")) {
          if (url.includes(":streamGenerateContent")) {
            const sse =
              `data: ${JSON.stringify({
                candidates: [{ content: { parts: [{ text: "hello gemini sse" }] } }],
                usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }
              })}\n\n`;
            return new Response(sse, {
              status: 200,
              headers: { "content-type": "text/event-stream" }
            });
          }
          return Response.json({
            candidates: [{ content: { parts: [{ text: "hello gemini json" }] } }],
            usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 }
          });
        }
        return makeCancellable401Or403(401, "gemini-native-401");
      }

      // 自定义 Anthropic 代理：只接受 Authorization: Bearer sk-custom-anthropic 且保留 anthropic-version，拒绝 x-api-key 返回 403
      if (url.startsWith("https://anthropic-relay.test/")) {
        if (
          headers.get("authorization") === "Bearer sk-custom-anthropic" &&
          !headers.has("x-api-key") &&
          Boolean(headers.get("anthropic-version"))
        ) {
          const bodyObj = init?.body ? (JSON.parse(String(init.body)) as { stream?: boolean }) : {};
          if (bodyObj.stream) {
            const sse =
              `event: message_start\ndata: ${JSON.stringify({
                type: "message_start",
                message: { usage: { input_tokens: 12, output_tokens: 0 } }
              })}\n\n` +
              `event: message_delta\ndata: ${JSON.stringify({
                type: "message_delta",
                usage: { output_tokens: 6 }
              })}\n\n`;
            return new Response(sse, {
              status: 200,
              headers: { "content-type": "text/event-stream" }
            });
          }
          return Response.json({
            id: "msg_1",
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "hello claude" }],
            usage: { input_tokens: 9, output_tokens: 3 }
          });
        }
        return makeCancellable401Or403(403, "anthropic-native-403");
      }

      // 官方 Gemini 端点返回 401：不得误发 Bearer 重试
      if (url.startsWith("https://generativelanguage.googleapis.com/")) {
        return makeCancellable401Or403(401, "official-gemini-401", true);
      }

      throw new Error(`Unexpected upstream URL: ${url}`);
    });

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-bearer-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager, fetchImpl });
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
          orgName: "Bearer Lab",
          email: "owner@bearer.test",
          displayName: "Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${boot.accessToken}`
    };

    const createProviderAndModel = async (input: {
      name: string;
      type: "google-genai" | "anthropic";
      baseUrl?: string;
      apiKey: string;
      modelKey: string;
    }) => {
      const prov = (await (
        await fetch(`${baseUrl}/api/admin/providers`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            name: input.name,
            type: input.type,
            ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
            apiKey: input.apiKey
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

      return { prov, model };
    };

    const customGemini = await createProviderAndModel({
      name: "Custom Gemini Relay",
      type: "google-genai",
      baseUrl: "https://gemini-relay.test",
      apiKey: "sk-custom-gemini",
      modelKey: "gemini-2.5-pro"
    });

    const customAnthropic = await createProviderAndModel({
      name: "Custom Anthropic Relay",
      type: "anthropic",
      baseUrl: "https://anthropic-relay.test",
      apiKey: "sk-custom-anthropic",
      modelKey: "claude-sonnet-4-6"
    });

    const officialGemini = await createProviderAndModel({
      name: "Official Gemini",
      type: "google-genai",
      apiKey: "sk-official-bad",
      modelKey: "gemini-2.5-flash"
    });

    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as { llmGatewayBaseUrl: string; llmToken: string };

    // 1) 自定义 Gemini 首次 SSE 请求：先发 x-goog-api-key(401)，自动切换 Authorization: Bearer(200) 并取消首次响应流
    const geminiSseRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/google-genai/${customGemini.model.id}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": runtimeCtx.llmToken
        },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] })
      }
    );
    expect(geminiSseRes.status).toBe(200);
    expect(await geminiSseRes.text()).toContain("hello gemini sse");
    expect(cancelledBodies).toContain("gemini-native-401");

    expect(recorded).toHaveLength(2);
    expect(recorded[0]!.xGoogApiKey).toBe("sk-custom-gemini");
    expect(recorded[0]!.authorization).toBeNull();
    expect(recorded[1]!.xGoogApiKey).toBeNull();
    expect(recorded[1]!.authorization).toBe("Bearer sk-custom-gemini");

    // 2) 自定义 Gemini 第二次请求命中鉴权模式缓存：首包直发 Bearer，只发 1 次上游请求
    const geminiJsonRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/google-genai/${customGemini.model.id}/v1beta/models/gemini-2.5-pro:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": runtimeCtx.llmToken
        },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "second" }] }] })
      }
    );
    expect(geminiJsonRes.status).toBe(200);
    expect(await geminiJsonRes.text()).toContain("hello gemini json");
    expect(recorded).toHaveLength(3);
    expect(recorded[2]!.authorization).toBe("Bearer sk-custom-gemini");
    expect(recorded[2]!.xGoogApiKey).toBeNull();

    // 3) 自定义 Anthropic 首次 SSE 请求：先发 x-api-key(403)，自动移除 x-api-key 改发 Authorization: Bearer 且保留 anthropic-version
    const anthropicSseRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/anthropic/${customAnthropic.model.id}/v1/messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": runtimeCtx.llmToken,
          "anthropic-version": "2023-06-01"
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 128,
          stream: true,
          messages: [{ role: "user", content: "hi" }]
        })
      }
    );
    expect(anthropicSseRes.status).toBe(200);
    expect(await anthropicSseRes.text()).toContain("message_start");
    expect(cancelledBodies).toContain("anthropic-native-403");

    expect(recorded).toHaveLength(5);
    expect(recorded[3]!.xApiKey).toBe("sk-custom-anthropic");
    expect(recorded[3]!.authorization).toBeNull();
    expect(recorded[3]!.anthropicVersion).toBe("2023-06-01");
    expect(recorded[4]!.xApiKey).toBeNull();
    expect(recorded[4]!.authorization).toBe("Bearer sk-custom-anthropic");
    expect(recorded[4]!.anthropicVersion).toBe("2023-06-01");

    // 4) 自定义 Anthropic 第二次请求命中缓存：首包直发 Bearer，只发 1 次上游请求
    const anthropicJsonRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/anthropic/${customAnthropic.model.id}/v1/messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": runtimeCtx.llmToken
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 128,
          messages: [{ role: "user", content: "second" }]
        })
      }
    );
    expect(anthropicJsonRes.status).toBe(200);
    expect(await anthropicJsonRes.text()).toContain("hello claude");
    expect(recorded).toHaveLength(6);
    expect(recorded[5]!.authorization).toBe("Bearer sk-custom-anthropic");
    expect(recorded[5]!.xApiKey).toBeNull();
    expect(recorded[5]!.anthropicVersion).toBe("2023-06-01");

    // 5) 官方 Gemini 端点返回 401：绝不误重试 Bearer，仅发送 1 次请求且原样返回 401
    const officialRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/google-genai/${officialGemini.model.id}/v1beta/models/gemini-2.5-flash:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": runtimeCtx.llmToken
        },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "official" }] }] })
      }
    );
    expect(officialRes.status).toBe(401);
    const officialBody = await officialRes.text();
    expect(officialBody).not.toContain("sk-official-bad");
    expect(recorded).toHaveLength(7);
    expect(recorded[6]!.xGoogApiKey).toBe("sk-official-bad");
    expect(recorded[6]!.authorization).toBeNull();
  }, 30_000);
});
