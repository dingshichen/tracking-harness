import http from "node:http";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  BUILTIN_MODEL_CATALOG,
  createChatModel,
  DeterministicMockChatModel,
  fetchExternalModelCatalog,
  HarnessEngine,
  matchCatalogModels,
  resolveEffectiveReasoningEffort,
  resolveReportedReasoningEffort
} from "../index.js";
import { createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

describe("HarnessEngine model catalog, providers, reasoning, usage & tool permissions", () => {
  it("starts with empty providers/models and supports fetching and selectively enabling models", async () => {
    const driver = createInMemoryDriver();
    const fetchCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fakeFetch = (async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1]
    ) => {
      const url = String(input);
      fetchCalls.push({
        url,
        headers: (init?.headers ?? {}) as Record<string, string>
      });
      if (url.includes("anthropic")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("generativelanguage")) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: "models/gemini-2.5-pro",
                displayName: "Gemini 2.5 Pro",
                supportedGenerationMethods: ["generateContent"],
                inputTokenLimit: 1_048_576,
                outputTokenLimit: 65_536
              },
              {
                name: "models/text-embedding-004",
                displayName: "Embedding 004",
                supportedGenerationMethods: ["embedContent"]
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          data: [
            { id: "gpt-4o", owned_by: "openai" },
            { id: "gpt-4o-mini", owned_by: "openai" }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl: fakeFetch }
    });

    const initialSettings = await engine.getSettings();
    expect(initialSettings.providers).toEqual([]);
    expect(initialSettings.models).toEqual([]);
    expect(initialSettings.activeModelId).toBe("");

    const emptySession = await engine.createSession({ title: "No Model Yet" });
    await expect(
      engine.sendMessage({ sessionId: emptySession.id, content: "Should fail without enabled model" })
    ).rejects.toThrow(/未配置已启用的模型/);

    // 获取兼容 OpenAI 的模型
    const openaiFetched = await engine.fetchProviderModels({
      type: "openai",
      baseUrl: "https://relay.example.com/v1/",
      apiKey: "sk-openai-test"
    });
    expect(openaiFetched.models.map((m) => m.model)).toEqual(["gpt-4o", "gpt-4o-mini"]);
    expect(fetchCalls[0]?.url).toBe("https://relay.example.com/v1/models");

    // 获取 Anthropic 模型（并自动从知名模型目录补齐读图、上下文与推理能力）
    const anthropicFetched = await engine.fetchProviderModels({
      type: "anthropic",
      apiKey: "sk-ant-test"
    });
    expect(anthropicFetched.models).toEqual([
      {
        model: "claude-sonnet-4-5",
        label: "Claude Sonnet 4.5",
        catalogModelId: "anthropic/claude-sonnet-4-5",
        contextWindowTokens: 200_000,
        maxOutputTokens: 64_000,
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        supportsVision: true,
        supportsImageGeneration: false,
        supportsVideoGeneration: false,
        supportsReasoning: true,
        supportedReasoningEfforts: ["off", "low", "medium", "high", "xhigh"],
        defaultReasoningEffort: "high",
        inputPricePerMtok: 3,
        outputPricePerMtok: 15,
        ownedBy: undefined
      }
    ]);

    // 获取 Gemini 模型（过滤掉不支持 generateContent 的模型）
    const geminiFetched = await engine.fetchProviderModels({
      type: "google-genai",
      apiKey: "gem-test"
    });
    expect(geminiFetched.models).toHaveLength(1);
    expect(geminiFetched.models[0]?.model).toBe("gemini-2.5-pro");
    expect(geminiFetched.models[0]?.contextWindowTokens).toBe(1_048_576);

    // 获取 Mock 模型，并保存包含一个禁用模型和一个启用模型的 provider
    const mockFetched = await engine.fetchProviderModels({ type: "mock" });
    expect(mockFetched.models[0]?.model).toBe("mock-echo-agent");

    await engine.updateSettings({
      providers: [{ id: "prov-m", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-m::disabled-model",
          providerId: "prov-m",
          provider: "mock",
          model: "disabled-agent",
          label: "Disabled Agent",
          enabled: false,
          reasoningEffort: "low",
          contextWindowTokens: 128_000,
          maxOutputTokens: 8192,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    await expect(
      engine.sendMessage({ sessionId: emptySession.id, content: "Still disabled" })
    ).rejects.toThrow(/未配置已启用的模型/);
  });

  it("enforces ManagedRuntimeContext policy in cloud sandbox mode and strips local provider mutations", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver, allowLocalCustomProviders: false });

    engine.setManagedContext({
      managed: true,
      allowLocalCustomProviders: false,
      llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
      llmToken: "short-lived-token-abc",
      models: [
        {
          id: "mdl_org_1",
          providerId: "prov_org_1",
          providerName: "Org OpenAI",
          providerType: "openai",
          scope: "org",
          modelKey: "gpt-4o",
          label: "GPT-4o (Managed)",
          enabled: true,
          reasoningEffort: "high",
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          temperature: 0.2,
          fallbackModelIds: []
        }
      ],
      defaultModelId: "mdl_org_1",
      policy: {
        defaultPermissionMode: "plan",
        allowedPermissionModes: ["manual", "plan"],
        systemInstructionsPrefix: "Always obey enterprise compliance rules."
      }
    });

    // 云端沙箱托管模式下禁止通过 settings.update 覆盖 providers 或 models，且禁止切换到未授权模式
    await expect(
      engine.updateSettings({ permissionMode: "auto" })
    ).rejects.toThrow(/disabled by organization policy/);

    await expect(
      engine.fetchProviderModels({
        type: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-evil"
      })
    ).rejects.toThrow(/disabled in cloud sandbox mode/);

    const updated = await engine.updateSettings({
      permissionMode: "manual",
      providers: [{ id: "rogue", name: "Rogue", type: "openai", apiKey: "sk-evil", enabled: true }],
      models: [
        {
          id: "rogue-m",
          provider: "openai",
          model: "gpt-4o",
          label: "Rogue",
          enabled: true,
          reasoningEffort: "high",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    expect(updated.models.map((m) => m.id)).toEqual(["mdl_org_1"]);
    expect(updated.providers.every((p) => p.managed === true && p.apiKey === undefined)).toBe(true);
    expect(updated.permissionMode).toBe("manual");

    await expect(engine.createSession({ permissionMode: "auto" })).rejects.toThrow(
      /disabled by organization policy/
    );
  });

  it("merges org managed catalog with local custom providers and routes custom calls directly without hitting Control Center", async () => {
    const startStubOpenAiServer = async (replyText: string) => {
      const requests: Array<{ url: string; headers: http.IncomingHttpHeaders }> = [];
      const srv = http.createServer((req, res) => {
        requests.push({ url: req.url ?? "", headers: { ...req.headers } });
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          if (req.method === "GET" && req.url?.includes("/models")) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ data: [{ id: "custom-model-1", owned_by: "local" }] }));
            return;
          }
          let isStream = false;
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean };
            isStream = Boolean(parsed.stream);
          } catch {
            isStream = false;
          }
          if (isStream) {
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.write(
              `data: ${JSON.stringify({
                id: "chatcmpl-stub",
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: "custom-model-1",
                choices: [{ index: 0, delta: { role: "assistant", content: replyText }, finish_reason: null }]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: "chatcmpl-stub",
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: "custom-model-1",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
              })}\n\n`
            );
            res.end("data: [DONE]\n\n");
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "chatcmpl-stub",
              object: "chat.completion",
              created: Math.floor(Date.now() / 1000),
              model: "custom-model-1",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: replyText },
                  finish_reason: "stop"
                }
              ],
              usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 }
            })
          );
        });
      });
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      return {
        baseUrl: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
      };
    };

    const gatewayStub = await startStubOpenAiServer("Reply via Control Center");
    const customUpstreamStub = await startStubOpenAiServer("Reply via Local Direct");

    try {
      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({ driver, allowLocalCustomProviders: true });

      engine.setManagedContext({
        managed: true,
        allowLocalCustomProviders: true,
        llmGatewayBaseUrl: `${gatewayStub.baseUrl}/llm`,
        llmToken: "cc-short-token-xyz",
        models: [
          {
            id: "mdl_org_1",
            providerId: "prov_org_1",
            providerName: "Org OpenAI",
            providerType: "openai",
            scope: "org",
            modelKey: "gpt-4o",
            label: "GPT-4o (Managed)",
            enabled: true,
            supportsReasoning: true,
            reasoningEffort: "high",
            contextWindowTokens: 128_000,
            maxOutputTokens: 16_384,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        defaultModelId: "mdl_org_1",
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["manual", "plan", "accept_edits", "auto"],
          systemInstructionsPrefix: ""
        }
      });

      // 1. 允许在本地保存自定义供应商与模型，且不污染或重复落盘组织托管条目
      const updated = await engine.updateSettings({
        activeModelId: "mdl_local_1",
        providers: [
          {
            id: "prov_local_1",
            name: "Local Ollama",
            type: "openai",
            baseUrl: `${customUpstreamStub.baseUrl}/v1`,
            apiKey: "sk-local-secret-999",
            enabled: true,
            scope: "local",
            managed: false
          }
        ],
        models: [
          {
            id: "mdl_local_1",
            providerId: "prov_local_1",
            provider: "openai",
            model: "custom-model-1",
            label: "Local Custom Model",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 64_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: [],
            scope: "local",
            managed: false
          }
        ]
      });

      expect(updated.providers.map((p) => p.id)).toEqual(["prov_org_1", "prov_local_1"]);
      expect(updated.models.map((m) => m.id)).toEqual(["mdl_org_1", "mdl_local_1"]);
      expect(updated.activeModelId).toBe("mdl_local_1");

      // 本地 SQLite 只存自定义项，绝不落盘组织托管项
      const rawPersisted = await driver.persistence.settings.get();
      expect(rawPersisted?.providers.map((p) => p.id)).toEqual(["prov_local_1"]);
      expect(rawPersisted?.models.map((m) => m.id)).toEqual(["mdl_local_1"]);

      // 2. 拉取模型：允许直接拉取本地自定义供应商，拒绝拉取组织供应商
      const fetched = await engine.fetchProviderModels({ providerId: "prov_local_1" });
      expect(fetched.models.map((m) => m.model)).toEqual(["custom-model-1"]);
      expect(gatewayStub.requests).toHaveLength(0);
      await expect(engine.fetchProviderModels({ providerId: "prov_org_1" })).rejects.toThrow(
        /organization-managed provider/
      );

      // 3. 调用本地自定义模型（SideChat 快速验证路由）：直连自定义上游，中控网关 0 请求，且不带 x-harness-* 头
      const localSess = await engine.createSession({ modelId: "mdl_local_1" });
      const localRes = await engine.runSideChat({
        sessionId: localSess.id,
        sideChatId: "sc_local",
        prompt: "hello direct"
      });
      expect(localRes.answer).toBe("Reply via Local Direct");
      expect(gatewayStub.requests).toHaveLength(0);
      expect(customUpstreamStub.requests.some((r) => r.url.includes("/chat/completions"))).toBe(true);
      const directChatReq = customUpstreamStub.requests.find((r) => r.url.includes("/chat/completions"))!;
      expect(directChatReq.headers.authorization).toBe("Bearer sk-local-secret-999");
      expect(directChatReq.headers["x-harness-session-id"]).toBeUndefined();
      expect(directChatReq.headers["x-harness-call-source"]).toBeUndefined();
      expect(directChatReq.headers["x-harness-reasoning-effort"]).toBeUndefined();

      // 4. 调用组织托管模型：走中控网关，携带短时 llmToken 与 x-harness-* 头（含生效推理强度）
      const orgSess = await engine.createSession({ modelId: "mdl_org_1" });
      const orgRes = await engine.runSideChat({
        sessionId: orgSess.id,
        sideChatId: "sc_org",
        prompt: "hello org"
      });
      expect(orgRes.answer).toBe("Reply via Control Center");
      expect(gatewayStub.requests).toHaveLength(1);
      expect(gatewayStub.requests[0]!.url).toContain("/llm/openai/mdl_org_1/chat/completions");
      expect(gatewayStub.requests[0]!.headers.authorization).toBe("Bearer cc-short-token-xyz");
      expect(gatewayStub.requests[0]!.headers["x-harness-session-id"]).toBe(orgSess.id);
      expect(gatewayStub.requests[0]!.headers["x-harness-reasoning-effort"]).toBe("high");

      // 5. 会话覆盖为 off 时，上报 x-harness-reasoning-effort: off
      await engine.updateSessionMode({ sessionId: orgSess.id, reasoningEffort: "off" });
      await engine.runSideChat({
        sessionId: orgSess.id,
        sideChatId: "sc_org_off",
        prompt: "hello org fast"
      });
      expect(gatewayStub.requests).toHaveLength(2);
      expect(gatewayStub.requests[1]!.headers["x-harness-reasoning-effort"]).toBe("off");

      // 6. 非思考模型返回 null（不上报），支持思考但超范围档位按裁剪后实际档位上报
      expect(
        resolveReportedReasoningEffort({
          id: "mdl_non_reason",
          provider: "openai",
          model: "gpt-4o-mini",
          label: "GPT-4o Mini",
          enabled: true,
          supportsReasoning: false,
          reasoningEffort: "high",
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          temperature: 0.2,
          fallbackModels: []
        })
      ).toBeNull();
      expect(
        resolveReportedReasoningEffort({
          id: "mdl_clamped",
          provider: "openai",
          model: "o3-mini",
          label: "o3-mini",
          enabled: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["off", "low", "medium"],
          reasoningEffort: "xhigh",
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          temperature: 0.2,
          fallbackModels: []
        })
      ).toBe("medium");
    } finally {
      await Promise.all([gatewayStub.close(), customUpstreamStub.close()]);
    }
  });

  it("syncs external model catalogs (models.dev + OpenRouter), degrades cleanly, and fuzzy-matches aliases", async () => {
    expect(BUILTIN_MODEL_CATALOG.length).toBeGreaterThanOrEqual(45);

    const mockDualFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("models.dev")) {
        return new Response(
          JSON.stringify({
            openai: {
              id: "openai",
              name: "OpenAI",
              models: {
                "gpt-5.1-codex": {
                  id: "gpt-5.1-codex",
                  name: "GPT-5.1 Codex",
                  reasoning: true,
                  modalities: { input: ["text", "image"], output: ["text"] },
                  limit: { context: 400_000, output: 128_000 },
                  cost: { input: 1.5, output: 12 }
                }
              }
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "openai/gpt-5.1-codex",
              name: "OpenAI: GPT-5.1 Codex",
              context_length: 400_000,
              architecture: { input_modalities: ["text", "image"] },
              top_provider: { max_completion_tokens: 128_000 },
              supported_parameters: ["reasoning", "tools"],
              reasoning: { supported_efforts: ["minimal", "medium", "high", "xhigh"], default_effort: "high" },
              pricing: { prompt: "0.0000015", completion: "0.000012" }
            }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const synced = await fetchExternalModelCatalog({ fetchImpl: mockDualFetch });
    expect(synced.syncStatus.status).toBe("ok");
    const codex = synced.entries.find((e) => e.id === "openai/gpt-5.1-codex");
    expect(codex).toBeDefined();
    expect(codex?.supportsVision).toBe(true);
    expect(codex?.supportsReasoning).toBe(true);
    expect(codex?.supportedReasoningEfforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(codex?.contextWindowTokens).toBe(400_000);

    // 双源不可达时自动降级到内置快照，保证条目不为空且状态准确
    const fallbackRes = await fetchExternalModelCatalog({
      fetchImpl: async () => {
        throw new Error("offline");
      }
    });
    expect(fallbackRes.syncStatus.status).toBe("error");
    expect(fallbackRes.entries.length).toBe(BUILTIN_MODEL_CATALOG.length);

    // 剥离代理前缀与日期后缀的模糊匹配
    const matches = matchCatalogModels(
      synced.entries,
      "my-relay/claude-sonnet-4-5-20250929:thinking",
      "anthropic"
    );
    expect(matches[0]?.entry.id).toBe("anthropic/claude-sonnet-4-5");
    expect(matches[0]?.score).toBeGreaterThanOrEqual(85);
  });

  it("gates reasoning/thinking params via supportsReasoning and validates/encodes vision images", async () => {
    expect(
      resolveEffectiveReasoningEffort({
        id: "m1",
        provider: "openai",
        model: "gpt-5",
        label: "GPT-5 Non-Reasoning Override",
        enabled: true,
        supportsReasoning: false,
        supportedReasoningEfforts: [],
        reasoningEffort: "high",
        contextWindowTokens: 400_000,
        maxOutputTokens: 16_384,
        temperature: 0.2,
        fallbackModels: []
      })
    ).toBeNull();

    const nonReasoningOpenAi = createChatModel({
      id: "m1",
      provider: "openai",
      model: "gpt-5",
      label: "GPT-5",
      enabled: true,
      supportsReasoning: false,
      supportedReasoningEfforts: [],
      reasoningEffort: "high",
      contextWindowTokens: 400_000,
      maxOutputTokens: 16_384,
      temperature: 0.3,
      fallbackModels: [],
      apiKey: "sk-test"
    }) as unknown as { reasoning?: unknown; temperature?: number };
    expect(nonReasoningOpenAi.reasoning).toBeUndefined();
    expect(nonReasoningOpenAi.temperature).toBe(0.3);

    const reasoningAnthropic = createChatModel({
      id: "m2",
      provider: "anthropic",
      model: "custom-claude-alias",
      label: "Custom Claude",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium"],
      reasoningEffort: "xhigh",
      contextWindowTokens: 200_000,
      maxOutputTokens: 16_384,
      temperature: 0.2,
      fallbackModels: [],
      apiKey: "sk-ant"
    }) as unknown as { thinking?: { type?: string; budget_tokens?: number } };
    // xhigh 被钳制并对齐到模型支持的最高合法档位 medium (4096)
    expect(reasoningAnthropic.thinking).toEqual({ type: "enabled", budget_tokens: 4096 });

    // max（「最高」）档位正确映射到 Anthropic / Gemini / OpenAI 推理预算
    const anthropicMax = createChatModel({
      id: "m-max-ant",
      provider: "anthropic",
      model: "claude-opus-4-1",
      label: "Claude Max",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      reasoningEffort: "max",
      contextWindowTokens: 200_000,
      maxOutputTokens: 64_000,
      temperature: 0.2,
      fallbackModels: [],
      apiKey: "sk-ant"
    }) as unknown as { thinking?: { type?: string; budget_tokens?: number } };
    expect(anthropicMax.thinking).toEqual({ type: "enabled", budget_tokens: 32_000 });

    const geminiMax = createChatModel({
      id: "m-max-gem",
      provider: "google-genai",
      model: "gemini-2.5-pro",
      label: "Gemini Max",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      reasoningEffort: "max",
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 65_536,
      temperature: 0.2,
      fallbackModels: [],
      apiKey: "gem-key"
    }) as unknown as { thinkingConfig?: { thinkingBudget?: number; includeThoughts?: boolean } };
    expect(geminiMax.thinkingConfig).toEqual({ thinkingBudget: 32_768, includeThoughts: true });

    const openAiMax = createChatModel({
      id: "m-max-oai",
      provider: "openai",
      model: "gpt-5",
      label: "GPT-5 Max",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      reasoningEffort: "max",
      contextWindowTokens: 400_000,
      maxOutputTokens: 128_000,
      temperature: 0.2,
      fallbackModels: [],
      apiKey: "sk-oai"
    }) as unknown as { reasoning?: { effort?: string; summary?: string } };
    expect(openAiMax.reasoning).toEqual({ effort: "xhigh" });

    const openAiResponsesMax = createChatModel({
      id: "m-max-oai-resp",
      provider: "openai-responses",
      model: "gpt-5",
      label: "GPT-5 Responses Max",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      reasoningEffort: "max",
      contextWindowTokens: 400_000,
      maxOutputTokens: 128_000,
      temperature: 0.2,
      fallbackModels: [],
      apiKey: "sk-oai"
    }) as unknown as { reasoning?: { effort?: string; summary?: string } };
    expect(openAiResponsesMax.reasoning).toEqual({ effort: "xhigh", summary: "auto" });

    // 验证 sendMessage 对 supportsVision 的拦截与多模态 image_url 构造
    const driver = createInMemoryDriver();
    const tinyPngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    driver.files.set(
      "/.tracking-harness/uploads/test-img.png",
      `[base64:image/png]\n${tinyPngB64}`
    );

    const capturedMessages: unknown[] = [];
    const origStream = DeterministicMockChatModel.prototype._streamResponseChunks;
    const streamSpy = vi
      .spyOn(DeterministicMockChatModel.prototype, "_streamResponseChunks")
      .mockImplementation(async function* (
        this: DeterministicMockChatModel,
        messages,
        options,
        runManager
      ) {
        capturedMessages.push(messages);
        yield* origStream.call(this, messages, options, runManager);
      });

    const engine = new HarnessEngine({ driver });

    await engine.updateSettings({
      activeModelId: "prov-m::text-only",
      providers: [{ id: "prov-m", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-m::text-only",
          providerId: "prov-m",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Text Only Model",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "low",
          contextWindowTokens: 32_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        },
        {
          id: "prov-m::vision-ok",
          providerId: "prov-m",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Vision Model",
          enabled: true,
          supportsVision: true,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "low",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const sess = await engine.createSession({ title: "Vision Test" });
    const imgAtt = {
      id: "att-img-1",
      kind: "image" as const,
      name: "test-img.png",
      path: "/.tracking-harness/uploads/test-img.png",
      mimeType: "image/png",
      sizeBytes: 68
    };

    // 1) 不支持读图的模型直接拒绝，且会话不会卡在 running
    await expect(
      engine.sendMessage({ sessionId: sess.id, content: "Describe this", attachments: [imgAtt] })
    ).rejects.toThrow(/不支持读图能力/);
    const afterRejected = await engine.getSessionDetail(sess.id);
    expect(afterRejected.session.status).toBe("idle");
    expect(afterRejected.events.filter((e) => e.event.type === "message.user")).toHaveLength(0);

    // 2) 支持读图的模型自动编码 base64 image_url 并发送
    await engine.updateSettings({ activeModelId: "prov-m::vision-ok" });
    await engine.sendMessage({
      sessionId: sess.id,
      modelId: "prov-m::vision-ok",
      content: "Describe this",
      attachments: [imgAtt]
    });
    await waitForStatus(engine, sess.id, "idle");

    const detailOk = await engine.getSessionDetail(sess.id);
    expect(detailOk.events.some((e) => e.event.type === "message.completed")).toBe(true);
    expect(capturedMessages.length).toBeGreaterThan(0);
    const firstTurnMsgs = capturedMessages[0] as Array<{
      content: unknown;
      getType?: () => string;
      _getType?: () => string;
    }>;
    const humanMsg = firstTurnMsgs.find(
      (m) =>
        (m.getType?.() === "human" || m._getType?.() === "human") &&
        Array.isArray(m.content)
    );
    expect(humanMsg).toBeDefined();
    expect(JSON.stringify(humanMsg?.content)).toContain(`data:image/png;base64,${tinyPngB64}`);
    streamSpy.mockRestore();
  });

  it("supports apiKeyEnv for local provider model discovery and chat without storing plaintext apiKey (#104)", async () => {
    const seenAuthHeaders: string[] = [];
    const server = http.createServer((req, res) => {
      const auth = String(req.headers.authorization ?? "");
      seenAuthHeaders.push(auth);
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        if (req.method === "GET" && req.url?.includes("/models")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "env-gpt-test" }] }));
          return;
        }
        const parsed = JSON.parse(raw || "{}") as { stream?: boolean };
        if (parsed.stream) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-env-1",
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: "env-gpt-test",
              choices: [{ index: 0, delta: { role: "assistant", content: "Env key ok" }, finish_reason: null }]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-env-1",
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: "env-gpt-test",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
            })}\n\n`
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-env-1",
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: "env-gpt-test",
            choices: [
              { index: 0, message: { role: "assistant", content: "Env key ok" }, finish_reason: "stop" }
            ],
            usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 }
          })
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    try {
      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          envLookup: (key) => (key === "TH_TEST_ENV_KEY" ? "sk-env-secret-104" : undefined)
        }
      });

      await engine.updateSettings({
        providers: [
          {
            id: "prov-env-local",
            name: "Local Env Provider",
            type: "openai",
            baseUrl,
            apiKeyEnv: "TH_TEST_ENV_KEY",
            enabled: true,
            scope: "local",
            managed: false
          }
        ],
        models: [
          {
            id: "prov-env-local::env-gpt-test",
            providerId: "prov-env-local",
            provider: "openai",
            model: "env-gpt-test",
            label: "Env GPT Test",
            enabled: true,
            reasoningEffort: "low",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4_096,
            temperature: 0.2,
            fallbackModels: [],
            scope: "local",
            managed: false
          }
        ],
        activeModelId: "prov-env-local::env-gpt-test"
      });

      const persisted = await driver.persistence.settings.get();
      expect(persisted?.providers[0]?.apiKey).toBeUndefined();
      expect(persisted?.providers[0]?.apiKeyEnv).toBe("TH_TEST_ENV_KEY");
      expect(JSON.stringify(persisted)).not.toContain("sk-env-secret-104");

      const discovered = await engine.fetchProviderModels({ providerId: "prov-env-local" });
      expect(discovered.models.map((m) => m.model)).toEqual(["env-gpt-test"]);
      expect(seenAuthHeaders[0]).toBe("Bearer sk-env-secret-104");

      const session = await engine.createSession({ title: "Env Key Session" });
      await engine.sendMessage({ sessionId: session.id, content: "Hello via env key" });
      await waitForStatus(engine, session.id, "idle");

      const detail = await engine.getSessionDetail(session.id);
      const completed = detail.events.find((e) => e.event.type === "message.completed");
      expect(completed?.event.type === "message.completed" && completed.event.content).toContain("Env key ok");
      expect(seenAuthHeaders.some((h) => h === "Bearer sk-env-secret-104")).toBe(true);

      await expect(
        engine.fetchProviderModels({ type: "openai", baseUrl, apiKeyEnv: "TH_UNSET_ENV_VAR" })
      ).rejects.toThrow(/TH_UNSET_ENV_VAR/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);

  it("#103 maps reasoningEffort='off' (fast mode) across providers and applies per-session overrides without mutating global config", async () => {
    // 1. 跨厂商 off 快速模式映射验证
    expect(
      resolveEffectiveReasoningEffort({
        id: "m-off",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        label: "Claude",
        enabled: true,
        supportsReasoning: true,
        supportedReasoningEfforts: ["off", "low", "medium", "high"],
        reasoningEffort: "off",
        contextWindowTokens: 200_000,
        maxOutputTokens: 16_384,
        temperature: 0.3,
        fallbackModels: []
      })
    ).toBeNull();

    const anthropicOff = createChatModel({
      id: "m-ant-off",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      label: "Claude Off",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["off", "low", "medium", "high"],
      reasoningEffort: "off",
      contextWindowTokens: 200_000,
      maxOutputTokens: 16_384,
      temperature: 0.4,
      fallbackModels: [],
      apiKey: "sk-ant"
    }) as unknown as { thinking?: unknown; temperature?: number };
    expect(anthropicOff.thinking).toEqual({ type: "disabled" });
    expect(anthropicOff.temperature).toBe(0.4);

    const openAi52Off = createChatModel({
      id: "m-oai-off",
      provider: "openai",
      model: "gpt-5.2",
      label: "GPT-5.2 Off",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["off", "low", "medium", "high"],
      reasoningEffort: "off",
      contextWindowTokens: 400_000,
      maxOutputTokens: 16_384,
      temperature: 0.2,
      fallbackModels: [],
      apiKey: "sk-oai"
    }) as unknown as { reasoning?: unknown; temperature?: number };
    expect(openAi52Off.reasoning).toEqual({ effort: "none" });
    expect(openAi52Off.temperature).toBeUndefined();

    const openAiResponsesOff = createChatModel({
      id: "m-oai-resp-off",
      provider: "openai-responses",
      model: "gpt-5.2",
      label: "GPT-5.2 Responses Off",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["off", "low", "medium", "high"],
      reasoningEffort: "off",
      contextWindowTokens: 400_000,
      maxOutputTokens: 16_384,
      temperature: 0.2,
      fallbackModels: [],
      apiKey: "sk-oai"
    }) as unknown as { reasoning?: unknown; temperature?: number };
    expect(openAiResponsesOff.reasoning).toEqual({ effort: "none" });
    expect(openAiResponsesOff.temperature).toBeUndefined();

    const geminiOff = createChatModel({
      id: "m-gem-off",
      provider: "google-genai",
      model: "gemini-2.5-flash",
      label: "Gemini Off",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["off", "low", "medium", "high"],
      reasoningEffort: "off",
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 16_384,
      temperature: 0.2,
      fallbackModels: [],
      apiKey: "gem-key"
    }) as unknown as { thinkingConfig?: unknown };
    expect(geminiOff.thinkingConfig).toEqual({ thinkingBudget: 0 });

    // 2. 会话级覆盖仅作用于当前会话，不修改其他会话与全局配置
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await engine.updateSettings({
      activeModelId: "prov-mock::reasoning",
      providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-mock::reasoning",
          providerId: "prov-mock",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Reasoning Mock",
          enabled: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["off", "low", "medium", "high", "xhigh"],
          reasoningEffort: "high",
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const sessA = await engine.createSession({ title: "Fast Session A" });
    const sessB = await engine.createSession({ title: "Deep Session B" });

    // 会话 A 通过 session.send 切换到 off（快速模式）
    await engine.sendMessage({
      sessionId: sessA.id,
      content: "Quick answer please",
      reasoningEffort: "off"
    });
    await waitForStatus(engine, sessA.id, "idle");

    const detailA1 = await engine.getSessionDetail(sessA.id);
    expect(detailA1.session.reasoningEffort).toBe("off");
    expect(detailA1.events.some((e) => e.event.type === "reasoning.delta")).toBe(false);

    // 全局设置与会话 B 均未被改动，会话 B 仍保留推理输出
    const settingsAfterA = await engine.getSettings();
    expect(settingsAfterA.models[0]?.reasoningEffort).toBe("high");
    await engine.sendMessage({ sessionId: sessB.id, content: "Deep analysis please" });
    await waitForStatus(engine, sessB.id, "idle");
    const detailB = await engine.getSessionDetail(sessB.id);
    expect(detailB.session.reasoningEffort).toBeUndefined();
    expect(detailB.events.some((e) => e.event.type === "reasoning.delta")).toBe(true);

    // 会话 A 重置回跟随全局默认（null），下一轮恢复深度思考
    await engine.updateSessionMode({ sessionId: sessA.id, reasoningEffort: null });
    await engine.sendMessage({ sessionId: sessA.id, content: "Now think deeply" });
    await waitForStatus(engine, sessA.id, "idle");
    const detailA2 = await engine.getSessionDetail(sessA.id);
    expect(detailA2.session.reasoningEffort).toBeUndefined();
    expect(detailA2.events.some((e) => e.event.type === "reasoning.delta")).toBe(true);
  });

  it("#103 enforces per-tool allow/ask/deny rules in ask/code/auto and blocks org deniedTools bypass", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver, allowLocalCustomProviders: false });
    engine.setManagedContext({
      managed: true,
      allowLocalCustomProviders: false,
      llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
      llmToken: "short-token",
      models: [
        {
          id: "mdl-org-mock",
          providerId: "prov-org-mock",
          providerName: "Org Mock",
          providerType: "mock",
          scope: "org",
          modelKey: "mock-echo-agent",
          label: "Org Mock Agent",
          enabled: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["low", "high"],
          reasoningEffort: "high",
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          temperature: 0.2,
          fallbackModelIds: []
        }
      ],
      defaultModelId: "mdl-org-mock",
      policy: {
        defaultPermissionMode: "manual",
        allowedPermissionModes: ["manual", "accept_edits", "auto"],
        deniedTools: ["delete"],
        systemInstructionsPrefix: ""
      }
    });

    // 1. ask 模式下：Allowlist 放行 write_file，无需审批直接落盘；未放行的 edit_file 仍触发审批中断
    await engine.updateSettings({
      toolPermissionRules: {
        allow: ["write_file"],
        ask: [],
        deny: []
      }
    });
    const askSess = await engine.createSession({ permissionMode: "manual" });
    await engine.sendMessage({ sessionId: askSess.id, content: "[write:/allowed-ask.txt] ok" });
    await waitForStatus(engine, askSess.id, "idle");
    expect(driver.files.get("/allowed-ask.txt")).toContain("[write:/allowed-ask.txt]");
    const askDetail = await engine.getSessionDetail(askSess.id);
    expect(askDetail.events.some((e) => e.event.type === "approval.requested")).toBe(false);

    // 2. code / auto 模式下：user ask 规则强制触发审批中断，user deny 规则直接拦截执行
    await engine.updateSettings({
      toolPermissionRules: {
        allow: [],
        ask: ["write_file"],
        deny: []
      }
    });
    const codeSess = await engine.createSession({ permissionMode: "accept_edits" });
    await engine.sendMessage({ sessionId: codeSess.id, content: "[write:/code-ask.txt] check" });
    await waitForStatus(engine, codeSess.id, "awaiting_approval");
    const codeDetail = await engine.getSessionDetail(codeSess.id);
    const codeApproval = codeDetail.events.find((e) => e.event.type === "approval.requested");
    expect(codeApproval?.event.type === "approval.requested" && codeApproval.event.toolName).toBe(
      "write_file"
    );
    if (codeApproval?.event.type === "approval.requested") {
      await engine.resumeApproval({
        sessionId: codeSess.id,
        interruptId: codeApproval.event.interruptId,
        decision: "approve"
      });
    }
    await waitForStatus(engine, codeSess.id, "idle");
    expect(driver.files.get("/code-ask.txt")).toContain("[write:/code-ask.txt]");

    // 3. 即使在 auto 模式下且客户端在 allowlist 放行 "*" 与 "delete"，组织黑名单仍强硬拦截（不写入也不弹审批）
    await engine.updateSettings({
      toolPermissionRules: {
        allow: ["*", "delete", "write_file"],
        ask: [],
        deny: ["edit_file"]
      }
    });
    const origStream = DeterministicMockChatModel.prototype._streamResponseChunks;
    const forcedSpy = vi
      .spyOn(DeterministicMockChatModel.prototype, "_streamResponseChunks")
      .mockImplementation(async function* (
        this: DeterministicMockChatModel,
        messages,
        options,
        runManager
      ) {
        const last = messages[messages.length - 1];
        if (last?.getType?.() === "human") {
          const mockForced = new DeterministicMockChatModel({
            scriptedResponses: [
              {
                content: "",
                toolCalls: [
                  {
                    id: "tc_org_blocked",
                    name: "delete",
                    args: { path: "/README.md" }
                  }
                ]
              }
            ]
          });
          yield* origStream.call(mockForced, messages, options, runManager);
          return;
        }
        yield* origStream.call(this, messages, options, runManager);
      });

    try {
      const autoSess = await engine.createSession({ permissionMode: "auto" });
      await engine.sendMessage({ sessionId: autoSess.id, content: "try delete README" });
      await waitForStatus(engine, autoSess.id, "idle");

      const autoDetail = await engine.getSessionDetail(autoSess.id);
      expect(autoDetail.events.some((e) => e.event.type === "approval.requested")).toBe(false);
      const blockedToolEvent = autoDetail.events.find(
        (e) => e.event.type === "tool.completed" && e.event.toolCallId === "tc_org_blocked"
      );
      expect(blockedToolEvent).toBeDefined();
      if (blockedToolEvent?.event.type === "tool.completed") {
        expect(blockedToolEvent.event.isError).toBe(true);
        expect(blockedToolEvent.event.result).toContain("organization security policy");
      }
      expect(driver.files.has("/README.md")).toBe(true);
    } finally {
      forcedSpy.mockRestore();
    }
  }, 20_000);

  it("tracks turn/session/local token usage across message.completed, restarts, and local-direct vs org-gateway sources (#96)", async () => {
    // 启动模拟 OpenAI 流式上游（返回 chunk.usage），验证 local_direct 与 mock / org_gateway 口径严格隔离
    const upstream = http.createServer((req, res) => {
      if (req.url?.includes("/chat/completions")) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache"
        });
        res.write(
          `data: ${JSON.stringify({
            id: "cmpl_local_1",
            model: "local-gpt",
            choices: [{ index: 0, delta: { role: "assistant", content: "Direct local reply" } }]
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: "cmpl_local_1",
            model: "local-gpt",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 45,
              total_tokens: 165,
              prompt_tokens_details: { cached_tokens: 20 }
            }
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock upstream");
    const upstreamUrl = `http://127.0.0.1:${addr.port}/v1`;

    try {
      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({ driver });
      await engine.updateSettings({
        activeModelId: "prov-mock::mock-echo-agent",
        providers: [
          { id: "prov-mock", name: "Mock", type: "mock", enabled: true },
          {
            id: "prov-local",
            name: "Local OpenAI Direct",
            type: "openai",
            baseUrl: upstreamUrl,
            apiKey: "sk-local-secret-do-not-expose",
            enabled: true
          }
        ],
        models: [
          {
            id: "prov-mock::mock-echo-agent",
            providerId: "prov-mock",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock Agent",
            enabled: true,
            supportsVision: false,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "low",
            contextWindowTokens: 64_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          },
          {
            id: "prov-local::local-gpt",
            providerId: "prov-local",
            provider: "openai",
            model: "local-gpt",
            label: "Local Direct Model",
            enabled: true,
            supportsVision: false,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "low",
            contextWindowTokens: 64_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          }
        ]
      });

      const sess = await engine.createSession({ title: "Token Accounting Probe" });

      // Turn 1: Mock provider
      await engine.sendMessage({
        sessionId: sess.id,
        modelId: "prov-mock::mock-echo-agent",
        content: "Say hello from mock"
      });
      await waitForStatus(engine, sess.id, "idle");

      // Turn 2: Local OpenAI direct provider (no gateway involved)
      await engine.sendMessage({
        sessionId: sess.id,
        modelId: "prov-local::local-gpt",
        content: "Say hello from local direct"
      });
      await waitForStatus(engine, sess.id, "idle");

      const detail = await engine.getSessionDetail(sess.id);
      const completedEvents = detail.events.filter((e) => e.event.type === "message.completed");
      expect(completedEvents).toHaveLength(2);
      const mockUsage =
        completedEvents[0]?.event.type === "message.completed" ? completedEvents[0].event.usage : undefined;
      const localUsage =
        completedEvents[1]?.event.type === "message.completed" ? completedEvents[1].event.usage : undefined;
      expect(mockUsage?.source).toBe("mock");
      expect(mockUsage?.totalTokens).toBeGreaterThan(0);
      expect(localUsage).toMatchObject({
        source: "local_direct",
        inputTokens: 120,
        outputTokens: 45,
        totalTokens: 165
      });

      expect(detail.usage?.turns).toBe(2);
      expect(detail.usage?.bySource.mock.turns).toBe(1);
      expect(detail.usage?.bySource.local_direct.turns).toBe(1);
      expect(detail.usage?.bySource.local_direct.totalTokens).toBe(165);
      expect(detail.usage?.bySource.org_gateway.totalTokens).toBe(0);
      // 严禁把供应商私钥串写入 usage 事件或持久化记录
      expect(JSON.stringify(detail)).not.toContain("sk-local-secret-do-not-expose");

      // 验证重启引擎后仍可通过事件日志还原会话级用量，且 kvStore 按日持久化本地汇总
      const restarted = new HarnessEngine({ driver });
      const replayedDetail = await restarted.getSessionDetail(sess.id);
      expect(replayedDetail.usage).toEqual(detail.usage);

      const summaryToday = await restarted.getLocalUsageSummary("today");
      expect(summaryToday.range).toBe("today");
      expect(summaryToday.totals.turns).toBe(2);
      expect(summaryToday.bySource.local_direct.totalTokens).toBe(165);
      expect(summaryToday.bySource.mock.turns).toBe(1);
      expect(summaryToday.byModel.some((m) => m.modelKey === "local-gpt" && m.source === "local_direct")).toBe(
        true
      );
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("routes openai-responses to /responses with SSE reasoning/tool/usage and keeps openai on /chat/completions (#442)", async () => {
    const requests: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsedBody: Record<string, unknown> | null = null;
        if (raw) {
          try {
            parsedBody = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            parsedBody = null;
          }
        }
        requests.push({ url: req.url ?? "", method: req.method ?? "", body: parsedBody });

        if (req.method === "GET" && req.url?.includes("/models")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "gpt-5", owned_by: "openai" }] }));
          return;
        }

        if (req.url?.includes("/responses")) {
          const inputArr = Array.isArray(parsedBody?.input) ? parsedBody.input : [];
          const hasToolOutput = inputArr.some(
            (item) => typeof item === "object" && item !== null && (item as { type?: string }).type === "function_call_output"
          );
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          const writeEvt = (type: string, data: Record<string, unknown>) => {
            res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
          };
          const respId = hasToolOutput ? "resp_2" : "resp_1";
          writeEvt("response.created", {
            response: { id: respId, model: "gpt-5", status: "in_progress", output: [] }
          });

          if (!hasToolOutput) {
            writeEvt("response.reasoning_summary_part.added", {
              item_id: "rs_1",
              output_index: 0,
              summary_index: 0,
              part: { type: "summary_text", text: "" }
            });
            writeEvt("response.reasoning_summary_text.delta", {
              item_id: "rs_1",
              output_index: 0,
              summary_index: 0,
              delta: "Thinking via Responses"
            });
            writeEvt("response.output_item.added", {
              output_index: 1,
              item: {
                id: "fc_1",
                type: "function_call",
                call_id: "call_resp_1",
                name: "ls",
                arguments: "",
                status: "in_progress"
              }
            });
            writeEvt("response.function_call_arguments.delta", {
              item_id: "fc_1",
              output_index: 1,
              delta: "{\"path\":\"/\"}"
            });
            writeEvt("response.completed", {
              response: {
                id: respId,
                model: "gpt-5",
                status: "completed",
                output: [
                  {
                    id: "rs_1",
                    type: "reasoning",
                    summary: [{ type: "summary_text", text: "Thinking via Responses" }]
                  },
                  {
                    id: "fc_1",
                    type: "function_call",
                    call_id: "call_resp_1",
                    name: "ls",
                    arguments: "{\"path\":\"/\"}"
                  }
                ],
                usage: {
                  input_tokens: 40,
                  output_tokens: 15,
                  total_tokens: 55,
                  input_tokens_details: { cached_tokens: 10 },
                  output_tokens_details: { reasoning_tokens: 8 }
                }
              }
            });
          } else {
            writeEvt("response.output_text.delta", {
              item_id: "msg_2",
              output_index: 0,
              content_index: 0,
              delta: "Responses OK!"
            });
            writeEvt("response.completed", {
              response: {
                id: respId,
                model: "gpt-5",
                status: "completed",
                output: [
                  {
                    id: "msg_2",
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text: "Responses OK!", annotations: [] }]
                  }
                ],
                usage: {
                  input_tokens: 60,
                  output_tokens: 10,
                  total_tokens: 70
                }
              }
            });
          }
          res.end();
          return;
        }

        if (req.url?.includes("/chat/completions")) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl_forced",
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: "gpt-5.4-pro",
              choices: [{ index: 0, delta: { role: "assistant", content: "Completions OK!" }, finish_reason: null }]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl_forced",
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: "gpt-5.4-pro",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }
            })}\n\n`
          );
          res.end("data: [DONE]\n\n");
          return;
        }

        res.writeHead(404);
        res.end("Not Found");
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    try {
      expect(
        BUILTIN_MODEL_CATALOG.filter((m) => m.vendor === "openai").every((m) =>
          m.suggestedProviderTypes.includes("openai-responses")
        )
      ).toBe(true);

      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({ driver });

      // 1. 拉取 openai-responses 供应商模型并自动匹配目录元数据
      const discovered = await engine.fetchProviderModels({
        type: "openai-responses",
        baseUrl,
        apiKey: "sk-resp-test"
      });
      expect(discovered.models[0]?.model).toBe("gpt-5");
      expect(discovered.models[0]?.catalogModelId).toBe("openai/gpt-5");

      // 2. 配置 openai-responses 与 openai（含 gpt-5.4-pro 测试不被隐式切到 /responses）
      await engine.updateSettings({
        activeModelId: "prov-resp::gpt-5",
        providers: [
          {
            id: "prov-resp",
            name: "OpenAI Responses",
            type: "openai-responses",
            baseUrl,
            apiKey: "sk-resp-test",
            enabled: true
          },
          {
            id: "prov-comp",
            name: "OpenAI Completions",
            type: "openai",
            baseUrl,
            apiKey: "sk-comp-test",
            enabled: true
          }
        ],
        models: [
          {
            id: "prov-resp::gpt-5",
            providerId: "prov-resp",
            provider: "openai-responses",
            model: "gpt-5",
            label: "GPT-5 Responses",
            enabled: true,
            supportsVision: true,
            supportsReasoning: true,
            supportedReasoningEfforts: ["low", "medium", "high"],
            reasoningEffort: "medium",
            contextWindowTokens: 400_000,
            maxOutputTokens: 16_384,
            temperature: 0.2,
            fallbackModels: []
          },
          {
            id: "prov-comp::gpt-5.4-pro",
            providerId: "prov-comp",
            provider: "openai",
            model: "gpt-5.4-pro",
            label: "GPT-5.4 Pro Completions",
            enabled: true,
            supportsVision: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "low",
            contextWindowTokens: 400_000,
            maxOutputTokens: 16_384,
            temperature: 0.2,
            fallbackModels: []
          }
        ]
      });

      const sessResp = await engine.createSession({ title: "Responses Protocol Session" });
      await engine.sendMessage({
        sessionId: sessResp.id,
        modelId: "prov-resp::gpt-5",
        content: "List root files"
      });
      await waitForStatus(engine, sessResp.id, "idle");

      const detailResp = await engine.getSessionDetail(sessResp.id);
      const completedResp = detailResp.events.find((e) => e.event.type === "message.completed");
      expect(completedResp?.event.type === "message.completed" && completedResp.event.content).toContain(
        "Responses OK!"
      );
      expect(
        detailResp.events.some(
          (e) => e.event.type === "reasoning.delta" && e.event.delta.includes("Thinking via Responses")
        )
      ).toBe(true);
      expect(completedResp?.event.type === "message.completed" && completedResp.event.usage).toMatchObject({
        inputTokens: 100,
        outputTokens: 25,
        cachedInputTokens: 10,
        reasoningTokens: 8,
        totalTokens: 125
      });

      const respPosts = requests.filter((r) => r.method === "POST" && r.url.includes("/responses"));
      expect(respPosts.length).toBeGreaterThanOrEqual(2);
      expect(respPosts[0]?.body?.stream_options).toBeUndefined();
      expect(respPosts[0]?.body?.max_output_tokens).toBe(16_384);
      expect(respPosts[0]?.body?.reasoning).toEqual({ effort: "medium", summary: "auto" });
      expect(Array.isArray(respPosts[0]?.body?.input)).toBe(true);

      // 3. openai 协议即使模型名是 gpt-5.4-pro 也必须走 /chat/completions
      const sessComp = await engine.createSession({ title: "Completions Forced Session" });
      await engine.sendMessage({
        sessionId: sessComp.id,
        modelId: "prov-comp::gpt-5.4-pro",
        content: "Ping completions"
      });
      await waitForStatus(engine, sessComp.id, "idle");

      const detailComp = await engine.getSessionDetail(sessComp.id);
      const completedComp = detailComp.events.find((e) => e.event.type === "message.completed");
      expect(completedComp?.event.type === "message.completed" && completedComp.event.content).toContain(
        "Completions OK!"
      );
      expect(requests.some((r) => r.url.includes("/chat/completions"))).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);

  it("getLocalUsageHeatmap 返回超过 120 天的完整日历记录并按来源分桶 (#418)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });

    // 写入跨越 160 天的本地日桶记录（含 org_gateway / local_direct / mock）
    for (let i = 0; i < 160; i++) {
      const dateKey = new Date(Date.UTC(2025, 5, 1 + i)).toISOString().slice(0, 10);
      await driver.persistence.kvStore.put(["usage", "daily_v1"], dateKey, {
        date: dateKey,
        entries: [
          {
            inputTokens: 100,
            outputTokens: 50,
            cachedInputTokens: 20,
            reasoningTokens: 0,
            totalTokens: 150,
            source: "local_direct",
            providerType: "openai",
            modelKey: "local-gpt",
            turns: 1
          },
          {
            inputTokens: 200,
            outputTokens: 100,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 300,
            source: "org_gateway",
            providerType: "openai",
            modelKey: "org-gpt",
            turns: 1
          },
          {
            inputTokens: 900,
            outputTokens: 100,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 1000,
            source: "mock",
            providerType: "mock",
            modelKey: "mock-echo",
            turns: 2
          }
        ]
      });
    }

    const heatmap = await engine.getLocalUsageHeatmap("Asia/Shanghai");
    expect(heatmap.timezone).toBe("Asia/Shanghai");
    expect(heatmap.days).toHaveLength(160);
    expect(heatmap.earliestDate).toBe("2025-06-01");
    expect(heatmap.days[0]?.bySource.local_direct).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      cachedInputTokens: 20,
      totalTokens: 150,
      turns: 1
    });
    expect(heatmap.days[159]!.date > heatmap.days[0]!.date).toBe(true);
  });
});
