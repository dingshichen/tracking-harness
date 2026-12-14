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
  calculateLlmUsageCostUsd,
  createControlPlaneServer,
  createPgliteDatabase,
  extractUsageFromJsonObject,
  LocalProcessSandboxLifecycleManager,
  resolveCachePricingMultipliers,
  runControlPlaneMigrations,
  SseUsageAccumulator
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

/**
 * 中控 LLM 提示词缓存 Token 提取（含 Anthropic cache_creation_input_tokens）、
 * 缓存读写折扣计费、0036 静态 DDL 迁移及官方 OpenAI prompt_cache_key 代理透传回归测试。
 * @author ding.shichen
 */

registerControlPlaneCleanup();

describe("apps/control-plane LLM prompt cache extraction, discounted billing & prompt_cache_key", () => {
  it("extracts Anthropic cache_read_input_tokens and cache_creation_input_tokens across SSE message_start/message_delta and non-streaming responses", () => {
    const acc = new SseUsageAccumulator("anthropic");
    acc.feed(
      [
        `event: message_start`,
        `data: ${JSON.stringify({
          type: "message_start",
          message: {
            usage: {
              input_tokens: 500,
              cache_read_input_tokens: 90_000,
              cache_creation_input_tokens: 1_500,
              output_tokens: 1
            }
          }
        })}`,
        ``,
        `event: message_delta`,
        `data: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 420 }
        })}`,
        ``
      ].join("\n")
    );
    expect(acc.finish()).toEqual({
      inputTokens: 92_000,
      outputTokens: 420,
      cachedInputTokens: 90_000,
      cacheCreationInputTokens: 1_500,
      reasoningTokens: 0
    });

    // 部分兼容代理把完整缓存字段放在 message_delta 中返回
    const proxyAcc = new SseUsageAccumulator("anthropic");
    proxyAcc.feed(
      `data: ${JSON.stringify({
        type: "message_delta",
        usage: {
          input_tokens: 200,
          cache_read_input_tokens: 10_000,
          cache_creation_input_tokens: 800,
          output_tokens: 95
        }
      })}\n\n`
    );
    expect(proxyAcc.finish()).toEqual({
      inputTokens: 11_000,
      outputTokens: 95,
      cachedInputTokens: 10_000,
      cacheCreationInputTokens: 800,
      reasoningTokens: 0
    });

    // 非流式 Anthropic 响应
    expect(
      extractUsageFromJsonObject("anthropic", {
        usage: {
          input_tokens: 300,
          cache_read_input_tokens: 50_000,
          cache_creation_input_tokens: 2_000,
          output_tokens: 150
        }
      })
    ).toEqual({
      inputTokens: 52_300,
      outputTokens: 150,
      cachedInputTokens: 50_000,
      cacheCreationInputTokens: 2_000
    });
  });

  it("computes accurate cache-discounted costs for Anthropic, OpenAI, DeepSeek, and Gemini", () => {
    expect(resolveCachePricingMultipliers("anthropic", "claude-sonnet-4-5")).toEqual({
      cacheReadMultiplier: 0.1,
      cacheWriteMultiplier: 1.25
    });
    expect(resolveCachePricingMultipliers("deepseek", "deepseek-chat")).toEqual({
      cacheReadMultiplier: 0.1,
      cacheWriteMultiplier: 1.0
    });
    expect(resolveCachePricingMultipliers("openai", "gpt-4o")).toEqual({
      cacheReadMultiplier: 0.5,
      cacheWriteMultiplier: 1.0
    });
    expect(resolveCachePricingMultipliers("openai", "gpt-4.1")).toEqual({
      cacheReadMultiplier: 0.25,
      cacheWriteMultiplier: 1.0
    });
    expect(resolveCachePricingMultipliers("openai-responses", "gpt-5")).toEqual({
      cacheReadMultiplier: 0.1,
      cacheWriteMultiplier: 1.0
    });
    expect(resolveCachePricingMultipliers("google-genai", "gemini-2.5-pro")).toEqual({
      cacheReadMultiplier: 0.1,
      cacheWriteMultiplier: 1.0
    });
    expect(resolveCachePricingMultipliers("google-genai", "gemini-2.0-flash")).toEqual({
      cacheReadMultiplier: 0.25,
      cacheWriteMultiplier: 1.0
    });

    // Anthropic Sonnet ($3/M in, $15/M out): 500 uncached + 99,000 cache read (0.1x) + 500 cache write (1.25x)
    // effectiveInput = 500 + 9900 + 625 = 11025 => $0.033075, output 1000 => $0.015 => total $0.048075
    const anthropicHitCost = calculateLlmUsageCostUsd({
      providerType: "anthropic",
      modelKey: "claude-sonnet-4-5",
      inputTokens: 100_000,
      outputTokens: 1_000,
      cachedInputTokens: 99_000,
      cacheCreationInputTokens: 500,
      inputPricePerMtok: 3,
      outputPricePerMtok: 15
    });
    expect(anthropicHitCost).toBeCloseTo(0.048075, 6);

    // Anthropic 冷启动（写入 99,500 缓存 @ 1.25x）：500 + 99500*1.25 = 124875 => $0.374625
    const anthropicWriteCost = calculateLlmUsageCostUsd({
      providerType: "anthropic",
      modelKey: "claude-sonnet-4-5",
      inputTokens: 100_000,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 99_500,
      inputPricePerMtok: 3,
      outputPricePerMtok: 15
    });
    expect(anthropicWriteCost).toBeCloseTo(0.374625, 6);

    // DeepSeek 90% 缓存命中：$0.28/M in => 10,000 uncached + 90,000 * 0.1 = 19,000 => $0.00532
    const deepseekCost = calculateLlmUsageCostUsd({
      providerType: "deepseek",
      modelKey: "deepseek-chat",
      inputTokens: 100_000,
      outputTokens: 0,
      cachedInputTokens: 90_000,
      inputPricePerMtok: 0.28,
      outputPricePerMtok: 0.42
    });
    expect(deepseekCost).toBeCloseTo(0.00532, 6);
  });

  it("persists cache_creation_input_tokens via migration 0036, bills discounted cost to quotas, and forwards prompt_cache_key only to official OpenAI upstream", async () => {
    const db = await createPgliteDatabase();
    await runControlPlaneMigrations(db);
    // 幂等重跑迁移不报错
    expect(await runControlPlaneMigrations(db)).toEqual([]);

    const upstreamCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      const parsedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      upstreamCalls.push({ url: urlStr, body: parsedBody });

      if (urlStr.includes("anthropic.test")) {
        const sse = [
          `event: message_start`,
          `data: ${JSON.stringify({
            type: "message_start",
            message: {
              usage: {
                input_tokens: 1_000,
                cache_read_input_tokens: 98_000,
                cache_creation_input_tokens: 1_000,
                output_tokens: 1
              }
            }
          })}`,
          ``,
          `event: message_delta`,
          `data: ${JSON.stringify({
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 200 }
          })}`,
          ``
        ].join("\n");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" }
        });
      }

      return new Response(
        JSON.stringify({
          id: "resp-1",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 100,
            total_tokens: 1100,
            prompt_tokens_details: { cached_tokens: 800 }
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-cache-bill-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({
      db,
      sandboxManager: manager,
      fetchImpl: mockFetch,
      autoSyncModelCatalog: false
    });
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
          orgName: "Cache Billing Org",
          email: "owner@cache-bill.test",
          displayName: "Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${boot.accessToken}`
    };

    // 1. Anthropic 供应商与模型（$3/M in, $15/M out）
    const anthProv = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "Org Anthropic",
          type: "anthropic",
          baseUrl: "https://anthropic.test",
          apiKey: "sk-ant-org-secret"
        })
      })
    ).json()) as ControlProviderSummary;

    const anthModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          providerId: anthProv.id,
          modelKey: "claude-sonnet-4-5",
          label: "Sonnet 4.5",
          inputPricePerMtok: 3,
          outputPricePerMtok: 15,
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;

    // 2. 官方 OpenAI 供应商（不填 baseUrl，默认 api.openai.com）与第三方代理 OpenAI 供应商
    const officialOpenAiProv = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "Official OpenAI",
          type: "openai",
          apiKey: "sk-openai-official"
        })
      })
    ).json()) as ControlProviderSummary;

    const officialOpenAiModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          providerId: officialOpenAiProv.id,
          modelKey: "gpt-4o",
          label: "Official GPT-4o",
          inputPricePerMtok: 2.5,
          outputPricePerMtok: 10,
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;

    const customOpenAiProv = (await (
      await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "Custom Proxy OpenAI",
          type: "openai",
          baseUrl: "https://custom-gateway.internal/v1",
          apiKey: "sk-custom-proxy"
        })
      })
    ).json()) as ControlProviderSummary;

    const customOpenAiModel = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          providerId: customOpenAiProv.id,
          modelKey: "glm-4.5",
          label: "Custom GLM",
          inputPricePerMtok: 1,
          outputPricePerMtok: 2,
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;

    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;

    // 调用 Anthropic 流式接口
    const anthRes = await fetch(`${runtimeCtx.llmGatewayBaseUrl}/anthropic/${anthModel.id}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": runtimeCtx.llmToken ?? "",
        "x-harness-session-id": "sess_anth_cache_1"
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        stream: true,
        max_tokens: 1024,
        messages: [{ role: "user", content: "hi" }]
      })
    });
    expect(anthRes.status).toBe(200);
    await anthRes.text();

    // 调用官方 OpenAI（应自动注入 prompt_cache_key）
    const officialRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai/${officialOpenAiModel.id}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`,
          "x-harness-session-id": "sess_openai_official_9"
        },
        body: JSON.stringify({
          model: "gpt-4o",
          stream: false,
          messages: [{ role: "user", content: "hi" }]
        })
      }
    );
    expect(officialRes.status).toBe(200);

    // 调用第三方兼容网关（严禁注入 prompt_cache_key）
    const customRes = await fetch(
      `${runtimeCtx.llmGatewayBaseUrl}/openai/${customOpenAiModel.id}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`,
          "x-harness-session-id": "sess_custom_proxy_9"
        },
        body: JSON.stringify({
          model: "glm-4.5",
          stream: false,
          messages: [{ role: "user", content: "hi" }]
        })
      }
    );
    expect(customRes.status).toBe(200);

    expect(upstreamCalls).toHaveLength(3);
    expect(upstreamCalls[1]!.url).toContain("api.openai.com");
    expect(upstreamCalls[1]!.body.prompt_cache_key).toBe("th:sess_openai_official_9");
    expect(upstreamCalls[2]!.url).toContain("custom-gateway.internal");
    expect(upstreamCalls[2]!.body.prompt_cache_key).toBeUndefined();

    // 校验 Anthropic 落库缓存读写字段与折算后费用：
    // effectiveInput = 1000 + 98000*0.1 + 1000*1.25 = 12050 => $0.03615, output 200 => $0.003 => $0.03915
    const anthLog = await db.query<{
      input_tokens: number;
      output_tokens: number;
      cached_input_tokens: number;
      cache_creation_input_tokens: number;
      cost_usd: string;
    }>(
      `SELECT input_tokens, output_tokens, cached_input_tokens, cache_creation_input_tokens, cost_usd
       FROM cc_llm_usage_logs
       WHERE model_id = $1`,
      [anthModel.id]
    );
    expect(anthLog.rows).toHaveLength(1);
    expect(anthLog.rows[0]).toMatchObject({
      input_tokens: 100_000,
      output_tokens: 200,
      cached_input_tokens: 98_000,
      cache_creation_input_tokens: 1_000
    });
    expect(Number(anthLog.rows[0]!.cost_usd)).toBeCloseTo(0.03915, 6);

    // 校验 Official OpenAI 落库折算后费用（GPT-4o: 200 uncached + 800 * 0.5 = 600 => $0.0015 + 100 out $0.001 = $0.0025）
    const openaiLog = await db.query<{ cost_usd: string; cached_input_tokens: number }>(
      `SELECT cost_usd, cached_input_tokens FROM cc_llm_usage_logs WHERE model_id = $1`,
      [officialOpenAiModel.id]
    );
    expect(openaiLog.rows[0]?.cached_input_tokens).toBe(800);
    expect(Number(openaiLog.rows[0]!.cost_usd)).toBeCloseTo(0.0025, 6);
  }, 20_000);
});
