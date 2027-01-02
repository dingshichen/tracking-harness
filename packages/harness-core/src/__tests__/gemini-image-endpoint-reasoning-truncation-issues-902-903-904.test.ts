/**
 * Issues #902 / #903 / #904 回归测试：
 * - #902: Gemini 自定义端点在发现 `/v1` 生图模型后，`generateGeminiImages` 复用已发现的 `/v1` 根路径；
 *         同时覆盖未预先发现的冷启动 404→`/v1` 回退、显式版本路径、自定义前缀及受管网关保护（不对已受理请求重试）；
 * - #903: OpenAI 兼容模型只声明 `["minimal", "high"]` 时，发现阶段保留 `reasoningEffortWireMap: { low: "minimal" }`，
 *         保存再加载后 Chat Completions 与 Responses 均发送 `"minimal"`；覆盖只支持 `low`、同时支持 `minimal`+`low` 与未声明档位；
 * - #904: OpenAI Chat Completions (`finish_reason: "length"`) 与 Google Gemini (`finishReason: "MAX_TOKENS"`)
 *         在单帧/分帧纯文本及携带语法完整工具调用时均不执行工具、不重试、保留半截可读文本并记录截断错误终态，
 *         同时保持正常 `stop`/`tool_calls`/`STOP` 行为不变。
 *
 * @author ding.shichen
 */
import http from "node:http";
import { describe, expect, it } from "vitest";
import { HumanMessage } from "@langchain/core/messages";
import {
  ModelConfigSchema,
  type ITraceRepository,
  type ModelConfig,
  type TraceRunSummary,
  type TraceSpanPayload,
  type TraceSpanSummary
} from "@tracking-harness/protocol";
import { HarnessEngine } from "../index.js";
import { GeminiChatModel } from "../models/gemini-chat-model.js";
import { generateGeminiImages } from "../models/gemini-image-generator.js";
import {
  createOpenAIToolNameCodec,
  decodeOpenAICompletionsResponse
} from "../models/openai-tool-names.js";
import {
  createChatModel,
  fetchProviderModels,
  isRetryableTransientModelError,
  resolveGeminiCompatibleBaseUrl
} from "../models/provider-factory.js";
import { createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

async function startLocalHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      handler(req, Buffer.concat(chunks).toString("utf8"), res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      })
  };
}

function createInMemoryTraceRepository(): {
  repo: ITraceRepository;
  runs: Map<string, TraceRunSummary>;
} {
  const runs = new Map<string, TraceRunSummary>();
  const spans = new Map<string, TraceSpanSummary[]>();
  const payloads = new Map<string, TraceSpanPayload>();
  const repo: ITraceRepository = {
    async upsertRun(run) {
      runs.set(run.runId, { ...run });
    },
    async upsertSpan(span, payload) {
      const list = spans.get(span.runId) ?? [];
      const idx = list.findIndex((s) => s.spanId === span.spanId);
      if (idx >= 0) list[idx] = { ...span };
      else list.push({ ...span });
      spans.set(span.runId, list);
      if (payload) payloads.set(span.spanId, payload);
    },
    async listRunsBySession(sessionId) {
      return Array.from(runs.values()).filter((r) => r.sessionId === sessionId);
    },
    async getRunDetail(sessionId, runId) {
      const run = runs.get(runId);
      if (!run || run.sessionId !== sessionId) return null;
      return { run, spans: spans.get(runId) ?? [] };
    },
    async getSpanPayload(_sessionId, spanId) {
      return payloads.get(spanId) ?? null;
    },
    async getStorageStats() {
      return {
        runCount: runs.size,
        spanCount: Array.from(spans.values()).reduce((acc, list) => acc + list.length, 0),
        fullSpanCount: payloads.size,
        payloadBytes: 0,
        maxStorageBytes: 10_000_000
      };
    },
    async prunePayloads() {
      return { clearedSpans: 0, freedBytes: 0 };
    }
  };
  return { repo, runs };
}

function makeBaseImageModel(baseUrl: string): ModelConfig {
  return {
    id: "prov-g::gemini-2.5-flash-image",
    providerId: "prov-g",
    provider: "google-genai",
    model: "gemini-2.5-flash-image",
    label: "Gemini 2.5 Flash Image",
    enabled: true,
    outputModalities: ["text", "image"],
    supportsImageGeneration: true,
    reasoningEffort: "off",
    contextWindowTokens: 128_000,
    maxOutputTokens: 8_192,
    temperature: 0.2,
    fallbackModels: [],
    apiKey: "gm-test-902",
    baseUrl
  };
}

describe("Issue #902: generateGeminiImages 复用已发现或回退的 Gemini 版本根路径", () => {
  it("reuses discovered /v1 root from fetchProviderModels directly in generateGeminiImages", async () => {
    const requestedUrls: string[] = [];
    const customRoot = "https://mock-902-discovered.invalid";
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/v1beta/")) {
        return new Response(JSON.stringify({ error: { code: 404, message: "not found" } }), {
          status: 404,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (url.startsWith(`${customRoot}/v1/models?`)) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: "models/gemini-2.5-flash-image",
                displayName: "Gemini 2.5 Flash Image",
                supportedGenerationMethods: ["generateContent"]
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === `${customRoot}/v1/models/gemini-2.5-flash-image:generateContent`) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ inlineData: { mimeType: "image/png", data: "YQ==" } }]
                }
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("unexpected", { status: 500 });
    };

    const models = await fetchProviderModels(
      { type: "google-genai", baseUrl: customRoot, apiKey: "gm-test-902" },
      { fetchImpl: mockFetch }
    );
    expect(models[0]?.supportsImageGeneration).toBe(true);
    expect(resolveGeminiCompatibleBaseUrl(customRoot)).toBe(`${customRoot}/v1`);

    requestedUrls.length = 0;
    const imgRes = await generateGeminiImages(
      makeBaseImageModel(customRoot),
      { prompt: "a cat" },
      { fetchImpl: mockFetch }
    );
    expect(imgRes.images).toHaveLength(1);
    expect(imgRes.images[0]?.base64Data).toBe("YQ==");
    // 已命中发现缓存，直接走 /v1，不再请求 /v1beta
    expect(requestedUrls).toEqual([`${customRoot}/v1/models/gemini-2.5-flash-image:generateContent`]);
  });

  it("handles cold-start custom prefix fallback, explicit version path, managed gateway pass-through, and never retries accepted requests", async () => {
    // 1. 冷启动自定义前缀：未预先发现，/v1beta 404 自动回退一次 /v1，并缓存供下次直达
    const prefixUrls: string[] = [];
    const customPrefixRoot = "https://mock-902-cold.invalid/custom-proxy/gemini";
    const coldFetch: typeof fetch = async (input) => {
      const url = String(input);
      prefixUrls.push(url);
      if (url.includes("/v1beta/")) {
        return new Response("not found", { status: 404 });
      }
      if (url === `${customPrefixRoot}/v1/models/gemini-2.5-flash-image:generateContent`) {
        return new Response(
          JSON.stringify({
            candidates: [
              { content: { parts: [{ inlineData: { mimeType: "image/png", data: "Yg==" } }] } }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("unexpected", { status: 500 });
    };

    const cold1 = await generateGeminiImages(
      makeBaseImageModel(customPrefixRoot),
      { prompt: "first" },
      { fetchImpl: coldFetch }
    );
    expect(cold1.images[0]?.base64Data).toBe("Yg==");
    expect(prefixUrls).toEqual([
      `${customPrefixRoot}/v1beta/models/gemini-2.5-flash-image:generateContent`,
      `${customPrefixRoot}/v1/models/gemini-2.5-flash-image:generateContent`
    ]);

    prefixUrls.length = 0;
    const cold2 = await generateGeminiImages(
      makeBaseImageModel(customPrefixRoot),
      { prompt: "second" },
      { fetchImpl: coldFetch }
    );
    expect(cold2.images[0]?.base64Data).toBe("Yg==");
    expect(prefixUrls).toEqual([
      `${customPrefixRoot}/v1/models/gemini-2.5-flash-image:generateContent`
    ]);

    // 2. 已受理或返回非 404（如 400）时绝不重复提交
    let non404Calls = 0;
    const non404Root = "https://mock-902-no-retry.invalid";
    await expect(
      generateGeminiImages(
        makeBaseImageModel(non404Root),
        { prompt: "bad prompt" },
        {
          fetchImpl: async () => {
            non404Calls += 1;
            return new Response(JSON.stringify({ error: { code: 400, message: "invalid prompt" } }), {
              status: 400,
              headers: { "Content-Type": "application/json" }
            });
          }
        }
      )
    ).rejects.toThrow(/invalid prompt/i);
    expect(non404Calls).toBe(1);

    // 3. 显式版本 /v1 原样保留
    const explicitUrls: string[] = [];
    const explicitRes = await generateGeminiImages(
      makeBaseImageModel("https://mock-902-explicit.invalid/v1"),
      { prompt: "explicit" },
      {
        fetchImpl: async (input) => {
          explicitUrls.push(String(input));
          return new Response(
            JSON.stringify({
              candidates: [
                { content: { parts: [{ inlineData: { mimeType: "image/png", data: "Yw==" } }] } }
              ]
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
      }
    );
    expect(explicitRes.images[0]?.base64Data).toBe("Yw==");
    expect(explicitUrls).toEqual([
      "https://mock-902-explicit.invalid/v1/models/gemini-2.5-flash-image:generateContent"
    ]);

    // 4. 受管网关（resolveGatewayToken）不触发直连 /v1beta -> /v1 改写
    const gatewayUrls: string[] = [];
    await expect(
      generateGeminiImages(
        makeBaseImageModel("https://cp-gateway.invalid/llm/google"),
        { prompt: "gw" },
        {
          resolveGatewayToken: async () => "gw-tok",
          fetchImpl: async (input) => {
            gatewayUrls.push(String(input));
            return new Response("not found", { status: 404 });
          }
        }
      )
    ).rejects.toThrow(/404/);
    expect(gatewayUrls).toEqual([
      "https://cp-gateway.invalid/llm/google/v1beta/models/gemini-2.5-flash-image:generateContent"
    ]);
  });
});

describe("Issue #903: OpenAI 兼容模型保留原始推理档位映射（minimal/low）并无损往返", () => {
  it("discovers wire map for minimal-only models, preserves standard low when supported, and sends valid wire effort on both Chat Completions and Responses after save/reload", async () => {
    const capturedBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
    const allowedByModel: Record<string, string[]> = {
      "alias-minimal": ["minimal", "high"],
      "alias-low": ["low", "high"],
      "alias-both": ["minimal", "low", "high"]
    };

    const server = await startLocalHttpServer((req, rawBody, res) => {
      const url = req.url ?? "";
      if (url.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "alias-minimal",
                reasoning: { supported_efforts: ["minimal", "high"], default_effort: "high" }
              },
              {
                id: "alias-low",
                reasoning: { supported_efforts: ["low", "high"], default_effort: "high" }
              },
              {
                id: "alias-both",
                reasoning: { supported_efforts: ["minimal", "low", "high"], default_effort: "high" }
              },
              {
                id: "alias-undeclared",
                reasoning: true
              }
            ]
          })
        );
        return;
      }

      const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      capturedBodies.push({ path: url, body: parsed });

      const modelName = String(parsed.model ?? "");
      const allowed = allowedByModel[modelName];
      const sentEffort = url.includes("/responses")
        ? (parsed.reasoning as { effort?: string } | undefined)?.effort
        : (parsed.reasoning_effort as string | undefined);

      if (allowed && (!sentEffort || !allowed.includes(sentEffort))) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: `Unsupported reasoning effort '${sentEffort}' for ${modelName}` }
          })
        );
        return;
      }

      if (url.includes("/responses")) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache"
        });
        res.end(
          [
            `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\n`,
            `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_903", status: "completed", output: [] } })}\n\n`
          ].join("")
        );
        return;
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache"
      });
      res.end(
        [
          `data: ${JSON.stringify({ id: "cmpl_903", object: "chat.completion.chunk", created: 1, model: modelName, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: "cmpl_903", object: "chat.completion.chunk", created: 1, model: modelName, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n"
        ].join("")
      );
    });

    try {
      const discovered = await fetchProviderModels({
        type: "openai",
        baseUrl: `${server.baseUrl}/v1`,
        apiKey: "sk-903"
      });

      const dMinimal = discovered.find((m) => m.model === "alias-minimal")!;
      const dLow = discovered.find((m) => m.model === "alias-low")!;
      const dBoth = discovered.find((m) => m.model === "alias-both")!;
      const dUndeclared = discovered.find((m) => m.model === "alias-undeclared")!;

      expect(dMinimal.supportedReasoningEfforts).toEqual(["low", "high"]);
      expect(dMinimal.reasoningEffortWireMap).toEqual({ low: "minimal" });
      expect(dLow.supportedReasoningEfforts).toEqual(["low", "high"]);
      expect(dLow.reasoningEffortWireMap).toBeUndefined();
      expect(dBoth.supportedReasoningEfforts).toEqual(["low", "high"]);
      expect(dBoth.reasoningEffortWireMap).toBeUndefined();
      expect(dUndeclared.reasoningEffortWireMap).toBeUndefined();

      const cases: Array<{
        discovered: typeof dMinimal;
        expectedWire: string;
      }> = [
        { discovered: dMinimal, expectedWire: "minimal" },
        { discovered: dLow, expectedWire: "low" },
        { discovered: dBoth, expectedWire: "low" },
        { discovered: dUndeclared, expectedWire: "low" }
      ];

      for (const provider of ["openai", "openai-responses"] as const) {
        for (const item of cases) {
          // 模拟保存为 JSON 再经 ModelConfigSchema 解析加载
          const serialized = JSON.stringify({
            id: `p::${item.discovered.model}`,
            provider,
            model: item.discovered.model,
            label: item.discovered.label,
            enabled: true,
            baseUrl: `${server.baseUrl}/v1`,
            apiKey: "sk-903",
            supportsReasoning: true,
            supportedReasoningEfforts: item.discovered.supportedReasoningEfforts,
            reasoningEffortWireMap: item.discovered.reasoningEffortWireMap,
            reasoningEffort: "low",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4_096,
            temperature: 0.2,
            fallbackModels: []
          });
          const reloaded = ModelConfigSchema.parse(JSON.parse(serialized));

          capturedBodies.length = 0;
          const chatModel = createChatModel(reloaded, {
            transientRetry: { maxRetries: 0 }
          });
          await chatModel.invoke([new HumanMessage("hi")]);
          expect(capturedBodies).toHaveLength(1);
          const sentBody = capturedBodies[0]!.body;
          if (provider === "openai") {
            expect(sentBody.reasoning_effort).toBe(item.expectedWire);
          } else {
            expect((sentBody.reasoning as { effort?: string })?.effort).toBe(item.expectedWire);
          }
        }
      }
    } finally {
      await server.close();
    }
  });
});

describe("Issue #904: OpenAI Chat 与 Gemini 达到输出上限后不执行工具且不把截断文本标为已完成", () => {
  async function runEngineScenario(input: {
    provider: "openai" | "google-genai";
    responses: string[];
  }) {
    let requestCount = 0;
    const server = await startLocalHttpServer((_req, _body, res) => {
      const idx = Math.min(requestCount, input.responses.length - 1);
      requestCount += 1;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache"
      });
      res.end(input.responses[idx] ?? "");
    });

    try {
      const baseDriver = createInMemoryDriver();
      const traceStore = createInMemoryTraceRepository();
      const driver = {
        ...baseDriver,
        persistence: { ...baseDriver.persistence, traces: traceStore.repo }
      };

      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          transientRetry: { maxRetries: 2, initialDelayMs: 1, maxDelayMs: 5 }
        },
        autoClassifierModel: null
      });

      const modelId = input.provider === "openai" ? "prov-oai::demo" : "prov-gem::gemini-2.5-pro";
      await engine.updateSettings({
        activeModelId: modelId,
        permissionMode: "bypass_permissions",
        providers: [
          {
            id: input.provider === "openai" ? "prov-oai" : "prov-gem",
            name: input.provider === "openai" ? "Mock OpenAI" : "Mock Gemini",
            type: input.provider,
            baseUrl: input.provider === "openai" ? `${server.baseUrl}/v1` : `${server.baseUrl}/v1beta`,
            apiKey: "test-key",
            enabled: true
          }
        ],
        models: [
          {
            id: modelId,
            providerId: input.provider === "openai" ? "prov-oai" : "prov-gem",
            provider: input.provider,
            model: input.provider === "openai" ? "demo" : "gemini-2.5-pro",
            label: "Demo",
            enabled: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "off",
            contextWindowTokens: 128_000,
            maxOutputTokens: 1_024,
            temperature: 0.2,
            fallbackModels: []
          }
        ]
      });

      const session = await engine.createSession({ title: `Trunc-${input.provider}` });
      const sent = await engine.sendMessage({ sessionId: session.id, content: "run test" });
      await waitForStatus(engine, session.id, ["idle", "error"], 10_000);
      const detail = await engine.getSessionDetail(session.id);
      return {
        status: detail.session.status,
        requestCount,
        runStatus: traceStore.runs.get(sent.runId)?.status,
        events: detail.events.map((e) => e.event as { type: string; [k: string]: unknown })
      };
    } finally {
      await server.close();
    }
  }

  it("handles OpenAI Chat single-frame and multi-frame length truncation for both text and tool calls while keeping normal stop/tool_calls working", async () => {
    // 1. 单帧文本 + finish_reason=length
    const singleTextSse = [
      `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "demo", choices: [{ index: 0, delta: { role: "assistant", content: "unfinished" }, finish_reason: "length" }] })}\n\n`,
      "data: [DONE]\n\n"
    ].join("");
    const res1 = await runEngineScenario({ provider: "openai", responses: [singleTextSse] });
    expect(res1.requestCount).toBe(1);
    expect(res1.status).toBe("error");
    expect(res1.runStatus).toBe("error");
    expect(res1.events.some((e) => e.type === "message.completed")).toBe(false);
    expect(
      res1.events
        .filter((e) => e.type === "token.delta")
        .map((e) => String(e.delta ?? ""))
        .join("")
    ).toBe("unfinished");
    expect(String(res1.events.find((e) => e.type === "error")?.message ?? "")).toMatch(/length|max_output_tokens/i);

    // 2. 分帧文本 + 携带语法完整 ls 工具调用 + finish_reason=length -> 绝不执行 ls，绝不发第二次请求
    const toolTruncSse = [
      `data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", created: 1, model: "demo", choices: [{ index: 0, delta: { role: "assistant", content: "half-thought " }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", created: 1, model: "demo", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_ls_1", type: "function", function: { name: "ls", arguments: "{\"path\":\"/\"}" } }] }, finish_reason: "length" }] })}\n\n`,
      "data: [DONE]\n\n"
    ].join("");
    const fallbackOkSse = [
      `data: ${JSON.stringify({ id: "c3", object: "chat.completion.chunk", created: 1, model: "demo", choices: [{ index: 0, delta: { role: "assistant", content: "all ok" }, finish_reason: "stop" }] })}\n\n`,
      "data: [DONE]\n\n"
    ].join("");
    const res2 = await runEngineScenario({
      provider: "openai",
      responses: [toolTruncSse, fallbackOkSse]
    });
    expect(res2.requestCount).toBe(1);
    expect(res2.status).toBe("error");
    expect(res2.events.some((e) => e.type === "tool.started")).toBe(false);
    expect(res2.events.some((e) => e.type === "tool.completed")).toBe(false);
    expect(res2.events.some((e) => e.type === "message.completed")).toBe(false);
    expect(
      res2.events
        .filter((e) => e.type === "token.delta")
        .map((e) => String(e.delta ?? ""))
        .join("")
    ).toBe("half-thought ");

    // 3. 对照组：正常 tool_calls 后继续第 2 轮 stop 正常完成
    const normalToolSse = [
      `data: ${JSON.stringify({ id: "c4", object: "chat.completion.chunk", created: 1, model: "demo", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_ls_ok", type: "function", function: { name: "ls", arguments: "{\"path\":\"/\"}" } }] }, finish_reason: "tool_calls" }] })}\n\n`,
      "data: [DONE]\n\n"
    ].join("");
    const resOk = await runEngineScenario({
      provider: "openai",
      responses: [normalToolSse, fallbackOkSse]
    });
    expect(resOk.requestCount).toBe(2);
    expect(resOk.status).toBe("idle");
    expect(resOk.events.some((e) => e.type === "tool.completed")).toBe(true);
    expect(resOk.events.find((e) => e.type === "message.completed")?.content).toBe("all ok");

    // 4. 非流式 decodeOpenAICompletionsResponse 遇到 finish_reason=length 抛不可重试异常
    let syncErr: unknown;
    try {
      decodeOpenAICompletionsResponse(
        {
          id: "sync_len",
          object: "chat.completion",
          created: 1,
          model: "demo",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "cut", refusal: null },
              logprobs: null,
              finish_reason: "length"
            }
          ]
        },
        createOpenAIToolNameCodec([])
      );
    } catch (e) {
      syncErr = e;
    }
    expect(syncErr).toBeDefined();
    expect(isRetryableTransientModelError(syncErr)).toBe(false);
  });

  it("handles Gemini single-frame and multi-frame MAX_TOKENS truncation for both text and tool calls while keeping normal STOP/tool calls working", async () => {
    // 1. 单帧文本 + finishReason=MAX_TOKENS
    const singleTextSse = `data: ${JSON.stringify({
      candidates: [
        {
          content: { role: "model", parts: [{ text: "unfinished" }] },
          finishReason: "MAX_TOKENS"
        }
      ]
    })}\n\n`;
    const res1 = await runEngineScenario({ provider: "google-genai", responses: [singleTextSse] });
    expect(res1.requestCount).toBe(1);
    expect(res1.status).toBe("error");
    expect(res1.runStatus).toBe("error");
    expect(res1.events.some((e) => e.type === "message.completed")).toBe(false);
    expect(
      res1.events
        .filter((e) => e.type === "token.delta")
        .map((e) => String(e.delta ?? ""))
        .join("")
    ).toBe("unfinished");
    expect(String(res1.events.find((e) => e.type === "error")?.message ?? "")).toContain("MAX_TOKENS");

    // 2. 分帧文本 + 携带完整 functionCall(ls) + finishReason=MAX_TOKENS -> 绝不执行 ls，绝不发第二次请求
    const toolTruncSse = [
      `data: ${JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text: "partial-g " }] } }]
      })}\n\n`,
      `data: ${JSON.stringify({
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ functionCall: { name: "ls", args: { path: "/" } } }]
            },
            finishReason: "MAX_TOKENS"
          }
        ]
      })}\n\n`
    ].join("");
    const fallbackOkSse = `data: ${JSON.stringify({
      candidates: [
        {
          content: { role: "model", parts: [{ text: "all ok" }] },
          finishReason: "STOP"
        }
      ]
    })}\n\n`;
    const res2 = await runEngineScenario({
      provider: "google-genai",
      responses: [toolTruncSse, fallbackOkSse]
    });
    expect(res2.requestCount).toBe(1);
    expect(res2.status).toBe("error");
    expect(res2.events.some((e) => e.type === "tool.started")).toBe(false);
    expect(res2.events.some((e) => e.type === "tool.completed")).toBe(false);
    expect(res2.events.some((e) => e.type === "message.completed")).toBe(false);
    expect(
      res2.events
        .filter((e) => e.type === "token.delta")
        .map((e) => String(e.delta ?? ""))
        .join("")
    ).toBe("partial-g ");

    // 3. 对照组：正常 functionCall + STOP 后执行工具并返回 all ok
    const normalToolSse = `data: ${JSON.stringify({
      candidates: [
        {
          content: {
            role: "model",
            parts: [{ functionCall: { name: "ls", args: { path: "/" } } }]
          },
          finishReason: "STOP"
        }
      ]
    })}\n\n`;
    const resOk = await runEngineScenario({
      provider: "google-genai",
      responses: [normalToolSse, fallbackOkSse]
    });
    expect(resOk.requestCount).toBe(2);
    expect(resOk.status).toBe("idle");
    expect(resOk.events.some((e) => e.type === "tool.completed")).toBe(true);
    expect(resOk.events.find((e) => e.type === "message.completed")?.content).toBe("all ok");

    // 4. 非流式 GeminiChatModel(streaming: false) 收到 MAX_TOKENS 同样抛不可重试异常
    const nonStreamGemini = new GeminiChatModel({
      model: "gemini-2.5-pro",
      apiKey: "gm-test",
      baseUrl: "https://mock-gem-sync.invalid/v1beta",
      streaming: false,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: { role: "model", parts: [{ text: "cut" }] },
                finishReason: "MAX_TOKENS"
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
    });
    let gemSyncErr: unknown;
    try {
      await nonStreamGemini.invoke([new HumanMessage("hi")]);
    } catch (e) {
      gemSyncErr = e;
    }
    expect(gemSyncErr).toBeDefined();
    expect(isRetryableTransientModelError(gemSyncErr)).toBe(false);
  });
});
