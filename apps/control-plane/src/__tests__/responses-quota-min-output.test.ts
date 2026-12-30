import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
import {
  estimateLlmRequestBudget,
  getProtocolMinOutputTokens
} from "../llm-gateway/quota-estimator.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

describe("Issue #788: 中控配额收敛遵守 OpenAI Responses 最低输出 Token 协议下限 (16)", () => {
  it("rejects with HTTP 402 without calling upstream when remaining output quota is below 16, caps at 16 when exactly 16 remain, and keeps min=1 for other protocols", async () => {
    const capturedCalls: Array<{ url: string; body: Record<string, unknown> }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      capturedCalls.push({ url, body });

      if (url.includes("/responses")) {
        const maxOut = typeof body.max_output_tokens === "number" ? body.max_output_tokens : undefined;
        if (maxOut !== undefined && maxOut < 16) {
          return new Response(
            JSON.stringify({
              error: {
                type: "invalid_request_error",
                message: "Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16."
              }
            }),
            { status: 400, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            id: `resp_${capturedCalls.length}`,
            status: "completed",
            output: [
              {
                id: "msg_1",
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "ok" }]
              }
            ],
            usage: { input_tokens: 4, output_tokens: 4, total_tokens: 8 }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      return new Response(
        JSON.stringify({
          id: `chatcmpl_${capturedCalls.length}`,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-resp-min16-"));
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
          orgName: "Responses Min Output Org",
          email: "owner@resp-min16.test",
          displayName: "Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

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
          baseUrl: "https://openai.resp.test/v1",
          apiKey: "sk-resp-secret"
        })
      })
    ).json()) as ControlProviderSummary;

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
          label: "GPT-5 Responses",
          inputPricePerMtok: 2,
          outputPricePerMtok: 10,
          maxOutputTokens: 4096,
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;

    const chatProv = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          name: "Org OpenAI Chat",
          type: "openai",
          baseUrl: "https://openai.chat.test/v1",
          apiKey: "sk-chat-secret"
        })
      })
    ).json()) as ControlProviderSummary;

    const chatModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          providerId: chatProv.id,
          modelKey: "gpt-4o-mini",
          label: "GPT-4o Mini",
          inputPricePerMtok: 2,
          outputPricePerMtok: 10,
          maxOutputTokens: 4096,
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;

    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;

    expect(getProtocolMinOutputTokens("openai-responses", "responses")).toBe(16);
    expect(getProtocolMinOutputTokens("openai", "chat/completions")).toBe(1);
    expect(getProtocolMinOutputTokens("anthropic", "messages")).toBe(1);
    expect(getProtocolMinOutputTokens("google-genai", "models/gemini-2.5-flash:generateContent")).toBe(1);

    const respRequestBody = {
      model: "gpt-5",
      stream: false,
      max_output_tokens: 64,
      input: "Hello responses"
    };
    const respEstimate = estimateLlmRequestBudget("openai-responses", respRequestBody, 4096, "responses");

    // 场景 1：组织配额仅够估算输入 + 8 个输出 Token（低于 Responses 最小值 16）
    const quota1 = (await (
      await fetch(`${baseUrl}/api/admin/quotas`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          targetType: "org",
          targetId: boot.activeOrg.id,
          period: "daily",
          maxTotalTokens: respEstimate.estimatedInputTokens + 8,
          enabled: true
        })
      })
    ).json()) as { id: string };

    const blockedRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai-responses/${respModel.id}/responses`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify(respRequestBody)
      }
    );
    expect(blockedRes.status).toBe(402);
    const blockedJson = (await blockedRes.json()) as { code?: string };
    expect(blockedJson.code).toBe("QUOTA_EXCEEDED");
    // 严禁把 max_output_tokens 改写成 8 并发往上游
    expect(capturedCalls).toHaveLength(0);

    // 场景 2：相同 8 个剩余输出 Token 下，OpenAI Chat Completions 仍保持最低 1 Token，正常收敛 max_tokens 并放行
    const chatRequestBody = {
      model: "gpt-4o-mini",
      stream: false,
      max_tokens: 64,
      messages: [{ role: "user", content: "Hello" }]
    };
    const chatEstimate = estimateLlmRequestBudget("openai", chatRequestBody, 4096, "chat/completions");
    const expectedChatCap = respEstimate.estimatedInputTokens + 8 - chatEstimate.estimatedInputTokens;
    expect(expectedChatCap).toBeGreaterThanOrEqual(1);
    expect(expectedChatCap).toBeLessThan(16);

    const chatAllowedRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai/${chatModel.id}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify(chatRequestBody)
      }
    );
    expect(chatAllowedRes.status).toBe(200);
    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]?.body.max_tokens).toBe(expectedChatCap);

    // 场景 3：将组织配额提升至已消耗（8 tokens）+ 估算输入 + 16 个输出 Token -> 刚好达到 Responses 协议最小值，正常收敛为 16
    const delQuotaRes = await fetch(`${baseUrl}/api/admin/quotas/${quota1.id}`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${boot.accessToken}`
      }
    });
    expect(delQuotaRes.status).toBe(200);
    const updatedQuotaRes = await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        targetType: "org",
        targetId: boot.activeOrg.id,
        period: "daily",
        maxTotalTokens: 8 + respEstimate.estimatedInputTokens + 16,
        enabled: true
      })
    });
    expect(updatedQuotaRes.status).toBe(200);

    const exact16Res = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai-responses/${respModel.id}/responses`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify(respRequestBody)
      }
    );
    expect(exact16Res.status).toBe(200);
    expect(capturedCalls).toHaveLength(2);
    expect(capturedCalls[1]?.body.max_output_tokens).toBe(16);
  }, 30_000);

  it("rejects Responses requests under cost quota when remaining cost cannot cover 16 output tokens", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-resp-cost16-"));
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
          orgName: "Cost Quota Org",
          email: "owner@cost16.test",
          displayName: "Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    // 设置极小金额配额：仅够输入 10 tokens (10 * $1000 / 1M = $0.01) + 8 output tokens (8 * $1000 / 1M = $0.008) = $0.018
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
        maxCostUsd: 0.018,
        enabled: true
      })
    });
    expect(quotaRes.status).toBe(200);

    await expect(
      cp.quotaUsageService.reserveQuota({
        requestId: "req-cost-below-16",
        orgId: boot.activeOrg.id,
        userId: boot.user.id,
        workspaceId: "ws-1",
        providerId: "prov-1",
        modelId: "model-1",
        providerType: "openai-responses",
        modelKey: "gpt-5",
        billingSource: "org",
        callSource: "interactive",
        estimatedInputTokens: 10,
        desiredOutputTokens: 64,
        minOutputTokens: 16,
        inputPricePerMtok: 1000,
        outputPricePerMtok: 1000
      })
    ).rejects.toThrow(/QUOTA_EXCEEDED/);
  }, 30_000);
});
