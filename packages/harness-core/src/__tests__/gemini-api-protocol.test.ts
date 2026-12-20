import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  SystemMessage,
  ToolMessage
} from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildGeminiEndpointUrl,
  buildGeminiThinkingConfig,
  convertMessagesToGeminiPayload,
  createChatModel,
  createGeminiToolNameCodec,
  createImageGenerationMiddleware,
  fetchProviderModels,
  GEMINI_PARTS_KWARG_KEY,
  GeminiChatModel,
  generateGeminiImages,
  HarnessEngine,
  sanitizeJsonSchemaForGemini,
  TurnUsageTracker
} from "../index.js";
import { createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

/**
 * 原生 Google Gemini REST v1beta/v1 协议、思考配置、thoughtSignature 往返、
 * 工具 Schema 清洗、多模态输入、双模流式、重试保护与原生生图回归测试。
 *
 * @author ding.shichen
 */
describe("Google Gemini native LLM API protocol", () => {
  it("builds endpoint URLs cleanly without duplicate version or models/ prefixes", () => {
    expect(
      buildGeminiEndpointUrl({
        model: "gemini-2.5-pro",
        action: "generateContent"
      })
    ).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent");

    expect(
      buildGeminiEndpointUrl({
        baseUrl: "https://proxy.example.com/v1beta/",
        model: "models/gemini-2.5-flash",
        action: "streamGenerateContent"
      })
    ).toBe("https://proxy.example.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse");

    expect(
      buildGeminiEndpointUrl({
        baseUrl: "https://proxy.example.com/v1",
        model: "gemini-3-pro-preview",
        action: "generateContent"
      })
    ).toBe("https://proxy.example.com/v1/models/gemini-3-pro-preview:generateContent");

    expect(
      buildGeminiEndpointUrl({
        baseUrl: "https://proxy.example.com/gemini",
        model: "imagen-4.0-generate-001",
        action: "predict"
      })
    ).toBe("https://proxy.example.com/gemini/v1beta/models/imagen-4.0-generate-001:predict");
  });

  it("applies the thinkingConfig matrix for Gemini 3, Gemini 2.5 Pro/Flash, and non-reasoning models", () => {
    expect(
      buildGeminiThinkingConfig({
        model: "gemini-3-pro-preview",
        supportsReasoning: true,
        reasoningEffort: "high"
      })
    ).toEqual({ thinkingLevel: "HIGH", includeThoughts: true });

    expect(
      buildGeminiThinkingConfig({
        model: "gemini-3-flash-preview",
        supportsReasoning: true,
        reasoningEffort: null,
        explicitThinkingOff: true
      })
    ).toEqual({ thinkingLevel: "MINIMAL" });

    expect(
      buildGeminiThinkingConfig({
        model: "gemini-3-pro-preview",
        supportsReasoning: true,
        reasoningEffort: null,
        explicitThinkingOff: true
      })
    ).toEqual({ thinkingLevel: "LOW" });

    expect(
      buildGeminiThinkingConfig({
        model: "gemini-2.5-pro",
        supportsReasoning: true,
        reasoningEffort: null,
        explicitThinkingOff: true
      })
    ).toEqual({ thinkingBudget: 128 });

    expect(
      buildGeminiThinkingConfig({
        model: "gemini-2.5-flash",
        supportsReasoning: true,
        reasoningEffort: null,
        explicitThinkingOff: true
      })
    ).toEqual({ thinkingBudget: 0 });

    expect(
      buildGeminiThinkingConfig({
        model: "gemini-2.0-flash",
        supportsReasoning: false,
        reasoningEffort: "high"
      })
    ).toBeUndefined();
  });

  it("sanitizes complex JSON Schemas and encodes/decodes invalid MCP tool names deterministically", () => {
    const cleaned = sanitizeJsonSchemaForGemini({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      additionalProperties: false,
      $defs: {
        Item: {
          type: "object",
          properties: {
            kind: { const: "widget" },
            note: { anyOf: [{ type: "string" }, { type: "null" }], default: "none" }
          },
          required: ["kind", "missing_field"]
        }
      },
      properties: {
        item: { $ref: "#/$defs/Item" },
        tags: { type: ["string", "null"], format: "uri" },
        createdAt: { type: "string", format: "date-time" },
        mode: { enum: [1, 2, "auto"] }
      },
      required: ["item"]
    });

    expect(cleaned.$schema).toBeUndefined();
    expect(cleaned.additionalProperties).toBeUndefined();
    expect(cleaned.$defs).toBeUndefined();
    const props = cleaned.properties as Record<string, Record<string, unknown>>;
    expect(props.tags).toEqual({ type: "string", nullable: true });
    expect(props.createdAt).toEqual({ type: "string", format: "date-time" });
    expect(props.mode).toEqual({ type: "string", enum: ["1", "2", "auto"] });
    const itemProps = props.item?.properties as Record<string, Record<string, unknown>>;
    expect(itemProps.kind).toEqual({ type: "string", enum: ["widget"] });
    expect(itemProps.note).toEqual({ type: "string", nullable: true });
    expect(props.item?.required).toEqual(["kind"]);

    const codec = createGeminiToolNameCodec([
      "read_file",
      "mcp:server/very long tool name exceeding normal characters and containing symbols!!"
    ]);
    expect(codec.encode("read_file")).toBe("read_file");
    const encoded = codec.encode(
      "mcp:server/very long tool name exceeding normal characters and containing symbols!!"
    );
    expect(encoded).toMatch(/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/);
    expect(codec.decode(encoded)).toBe(
      "mcp:server/very long tool name exceeding normal characters and containing symbols!!"
    );
  });

  it("round-trips thoughtSignature, multimodal blocks, and ToolMessage media in functionResponse.parts", () => {
    const codec = createGeminiToolNameCodec(["read_file"]);
    const { systemInstruction, contents } = convertMessagesToGeminiPayload(
      [
        new SystemMessage("You are helpful."),
        new HumanMessage({
          content: [
            { type: "text", text: "Inspect this screenshot." },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAA=" } },
            { type: "file", mimeType: "application/pdf", data: "BBB=" }
          ]
        }),
        new AIMessage({
          content: [
            { type: "thinking", thinking: "Need to inspect file", signature: "sig_001" }
          ],
          tool_calls: [{ id: "tc_1", name: "read_file", args: { path: "/a.png" }, type: "tool_call" }],
          additional_kwargs: {
            [GEMINI_PARTS_KWARG_KEY]: [
              { thought: true, text: "Need to inspect file", thoughtSignature: "sig_001" },
              {
                functionCall: { id: "tc_1", name: "read_file", args: { path: "/a.png" } },
                thoughtSignature: "sig_002"
              }
            ]
          }
        }),
        new ToolMessage({
          tool_call_id: "tc_1",
          content: [
            { type: "text", text: "Image loaded" },
            { type: "image", mimeType: "image/png", data: "CCC=" }
          ]
        })
      ],
      codec
    );

    expect(systemInstruction).toEqual({ parts: [{ text: "You are helpful." }] });
    expect(contents).toHaveLength(3);
    expect(contents[0]?.parts).toEqual([
      { text: "Inspect this screenshot." },
      { inlineData: { mimeType: "image/png", data: "AAA=" } },
      { inlineData: { mimeType: "application/pdf", data: "BBB=" } }
    ]);
    expect(contents[1]?.parts).toEqual([
      { thought: true, text: "Need to inspect file", thoughtSignature: "sig_001" },
      {
        functionCall: { id: "tc_1", name: "read_file", args: { path: "/a.png" } },
        thoughtSignature: "sig_002"
      }
    ]);
    expect(contents[2]?.parts).toEqual([
      {
        functionResponse: {
          id: "tc_1",
          name: "read_file",
          response: { output: "Image loaded" },
          parts: [{ inlineData: { mimeType: "image/png", data: "CCC=" } }]
        }
      }
    ]);
  });

  it("streams SSE and chunked JSON array responses and emits usage_metadata once including thoughtsTokenCount", async () => {
    const encoder = new TextEncoder();

    const sseFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  candidates: [
                    {
                      content: {
                        parts: [{ thought: true, text: "Thinking...", thoughtSignature: "sig_x" }]
                      }
                    }
                  ],
                  usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, thoughtsTokenCount: 10 }
                })}\n\n`
              )
            );
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  candidates: [
                    {
                      content: { parts: [{ text: "Final answer." }] },
                      finishReason: "STOP"
                    }
                  ],
                  usageMetadata: {
                    promptTokenCount: 100,
                    candidatesTokenCount: 20,
                    thoughtsTokenCount: 30,
                    cachedContentTokenCount: 40,
                    totalTokenCount: 150
                  }
                })}\n\n`
              )
            );
            controller.close();
          }
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );

    const model = new GeminiChatModel({
      model: "gemini-2.5-pro",
      apiKey: "test-key",
      supportsReasoning: true,
      reasoningEffort: "high",
      fetchImpl: sseFetch
    });

    const tracker = new TurnUsageTracker();
    const chunks: AIMessageChunk[] = [];
    for await (const c of await model.stream([new HumanMessage("hi")])) {
      chunks.push(c);
      tracker.recordStreamChunk(c, { langgraph_step: 1, langgraph_node: "model" });
    }
    const usage = tracker.summarize();
    expect(usage.inputTokens).toBe(100);
    // candidates(20) + thoughts(30) = 50，且只累计一次
    expect(usage.outputTokens).toBe(50);
    expect(usage.reasoningTokens).toBe(30);
    expect(usage.cachedInputTokens).toBe(40);
    expect(usage.totalTokens).toBe(150);

    // 验证 chunked JSON 数组流（无 alt=sse 的兼容代理）
    const jsonArrayFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `[${JSON.stringify({
                  candidates: [{ content: { parts: [{ text: "Hello " }] } }]
                })},`
              )
            );
            controller.enqueue(
              encoder.encode(
                `${JSON.stringify({
                  candidates: [{ content: { parts: [{ text: "JSON!" }] }, finishReason: "STOP" }],
                  usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 }
                })}]`
              )
            );
            controller.close();
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );

    const model2 = new GeminiChatModel({
      model: "gemini-2.5-flash",
      apiKey: "test-key",
      fetchImpl: jsonArrayFetch
    });
    const out2 = await model2.invoke([new HumanMessage("hello")]);
    expect(out2.text).toBe("Hello JSON!");
    expect(out2.usage_metadata?.output_tokens).toBe(8);
  });

  it("falls back to Bearer auth on custom relays, keeps Imagen models in fetchProviderModels, and preserves retry after bindTools", async () => {
    const authHeaders: string[] = [];
    let attempt = 0;
    const relayFetch: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers);
      authHeaders.push(headers.get("authorization") ?? headers.get("x-goog-api-key") ?? "");
      attempt += 1;
      if (attempt === 1) {
        return new Response(JSON.stringify({ error: { message: "Use bearer" } }), { status: 401 });
      }
      if (attempt === 2) {
        return new Response(
          JSON.stringify({ error: { status: "UNAVAILABLE", message: "Temporarily unavailable" } }),
          { status: 503 }
        );
      }
      if (attempt === 3) {
        return new Response(JSON.stringify({ error: { message: "Use bearer" } }), { status: 401 });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: { id: "fc_1", name: "ping", args: { target: "ok" } },
                    thoughtSignature: "sig_fc"
                  }
                ]
              },
              finishReason: "STOP"
            }
          ]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const model = createChatModel(
      {
        id: "m_gem",
        provider: "google-genai",
        model: "gemini-2.5-pro",
        label: "Gemini Relay",
        enabled: true,
        baseUrl: "https://relay.example.com/v1beta",
        apiKey: "relay-key",
        contextWindowTokens: 1_000_000,
        maxOutputTokens: 8192,
        temperature: 0.2,
        reasoningEffort: "off",
        fallbackModels: []
      },
      {
        fetchImpl: relayFetch,
        transientRetry: { maxRetries: 2, initialDelayMs: 10, maxDelayMs: 20, sleepImpl: async () => {} }
      }
    );

    const pingTool = tool(async () => "pong", {
      name: "ping",
      description: "Ping target",
      schema: z.object({ target: z.string() })
    });
    const bound = model.bindTools!([pingTool]);
    const res = (await bound.invoke([new HumanMessage("ping")])) as AIMessage;
    expect(res.tool_calls?.[0]?.name).toBe("ping");
    expect(authHeaders).toEqual(["relay-key", "Bearer relay-key", "relay-key", "Bearer relay-key"]);

    // fetchProviderModels 保留 Imagen predict 模型并支持回退 /v1/models
    const fetchedUrls: string[] = [];
    const listFetch: typeof fetch = async (url) => {
      fetchedUrls.push(String(url));
      if (String(url).includes("/v1beta/")) {
        return new Response("not found", { status: 404 });
      }
      return new Response(
        JSON.stringify({
          models: [
            {
              name: "models/gemini-2.5-pro",
              displayName: "Gemini 2.5 Pro",
              supportedGenerationMethods: ["generateContent"]
            },
            {
              name: "models/imagen-4.0-generate-001",
              displayName: "Imagen 4.0",
              supportedGenerationMethods: ["predict"]
            }
          ]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };
    const discovered = await fetchProviderModels(
      { type: "google-genai", baseUrl: "https://relay.example.com", apiKey: "k" },
      { fetchImpl: listFetch }
    );
    expect(fetchedUrls).toEqual([
      "https://relay.example.com/v1beta/models?pageSize=1000",
      "https://relay.example.com/v1/models?pageSize=1000"
    ]);
    expect(discovered.map((m) => m.model)).toEqual([
      "gemini-2.5-pro",
      "imagen-4.0-generate-001"
    ]);
  });

  it("supports Gemini Native Image (:generateContent) and Imagen (:predict) via generateGeminiImages and middleware", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url: urlStr, body });
      if (urlStr.includes(":predict")) {
        return new Response(
          JSON.stringify({
            predictions: [{ bytesBase64Encoded: Buffer.from("IMAGEN_PNG").toString("base64"), mimeType: "image/png" }]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: "Generated diagram." },
                  { inlineData: { mimeType: "image/png", data: Buffer.from("GEMINI_PNG").toString("base64") } }
                ]
              }
            }
          ]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const imagenRes = await generateGeminiImages(
      {
        id: "m_img_4",
        provider: "google-genai",
        model: "imagen-4.0-generate-001",
        label: "Imagen 4",
        enabled: true,
        supportsImageGeneration: true,
        apiKey: "k",
        contextWindowTokens: 8192,
        maxOutputTokens: 4096,
        temperature: 0,
        reasoningEffort: "off",
        fallbackModels: []
      },
      { prompt: "A minimal logo", aspectRatio: "16:9", count: 1 },
      { fetchImpl: mockFetch }
    );
    expect(imagenRes.images).toHaveLength(1);
    expect(calls[0]?.url).toContain("imagen-4.0-generate-001:predict");

    const writtenFiles = new Map<string, Uint8Array>();
    const produced: string[] = [];
    const geminiImgModel = {
      id: "m_gem_img",
      provider: "google-genai" as const,
      model: "gemini-2.5-flash-image",
      label: "Gemini Flash Image",
      enabled: true,
      supportsImageGeneration: true,
      apiKey: "k",
      contextWindowTokens: 65536,
      maxOutputTokens: 32768,
      temperature: 0.2,
      reasoningEffort: "off" as const,
      fallbackModels: []
    };

    const middleware = createImageGenerationMiddleware({
      availableImageModels: [geminiImgModel],
      resolveTarget: () => ({ config: geminiImgModel, factoryOptions: { fetchImpl: mockFetch } }),
      fsDriver: {
        getRootPath: () => "/work",
        readRaw: async () => ({ content: [] }),
        write: async () => {},
        edit: async () => {},
        exists: async () => false,
        readBinary: async () => Buffer.from("REF_IMG"),
        writeBinary: async (p: string, data: Uint8Array) => {
          writtenFiles.set(p, data);
        }
      } as never,
      onImageProduced: (info) => produced.push(info.path)
    });

    const genTool = middleware.tools?.[0] as { invoke: (args: Record<string, unknown>) => Promise<string> };
    expect(genTool).toBeDefined();
    const toolOut = JSON.parse(
      await genTool.invoke({
        prompt: "Add sunset sky",
        aspect_ratio: "16:9",
        resolution: "2K",
        reference_image_paths: ["/ref.png"],
        output_path: "/generated/out.png"
      })
    );
    expect(toolOut.ok).toBe(true);
    expect(produced).toEqual(["/generated/out.png"]);
    expect(writtenFiles.get("/generated/out.png")).toBeDefined();
    expect(calls[1]?.url).toContain("gemini-2.5-flash-image:generateContent");
    const genCfg = calls[1]?.body.generationConfig as Record<string, unknown>;
    expect(genCfg.responseModalities).toEqual(["TEXT", "IMAGE"]);
    expect(genCfg.imageConfig).toEqual({ aspectRatio: "16:9", imageSize: "2K" });
  });

  it("preserves multiple thoughtSignature parts across AIMessageChunk.concat() and emits file.produced for direct Gemini image output in HarnessEngine", async () => {
    const chunk1 = new AIMessageChunk({
      content: [{ type: "thinking", thinking: "Step 1", signature: "sig_t1" }],
      additional_kwargs: {
        [GEMINI_PARTS_KWARG_KEY]: [
          { thought: true, text: "Step 1", thoughtSignature: "sig_t1" }
        ]
      }
    });
    const chunk2 = new AIMessageChunk({
      content: "",
      tool_call_chunks: [
        { name: "read_file", args: '{"path":"/a.ts"}', id: "fc_2", index: 0, type: "tool_call_chunk" }
      ],
      additional_kwargs: {
        [GEMINI_PARTS_KWARG_KEY]: [
          {
            functionCall: { id: "fc_2", name: "read_file", args: { path: "/a.ts" } },
            thoughtSignature: "sig_fc2"
          }
        ]
      }
    });

    const merged = chunk1.concat(chunk2);
    const codec = createGeminiToolNameCodec(["read_file"]);
    const payload = convertMessagesToGeminiPayload(
      [
        new AIMessage({
          content: merged.content,
          tool_calls: merged.tool_calls ?? [],
          additional_kwargs: merged.additional_kwargs
        })
      ],
      codec
    );

    expect(payload.contents).toHaveLength(1);
    expect(payload.contents[0]?.parts).toEqual([
      { thought: true, text: "Step 1", thoughtSignature: "sig_t1" },
      {
        functionCall: { id: "fc_2", name: "read_file", args: { path: "/a.ts" } },
        thoughtSignature: "sig_fc2"
      }
    ]);

    // 通过 HarnessEngine 验证支持生图的 Gemini 对话模型直出 inlineData 图片时自动落盘并发出 file.produced
    const driver = createInMemoryDriver();
    const writtenBinaries = new Map<string, Uint8Array>();
    driver.fs.writeBinary = async (filePath, data) => {
      writtenBinaries.set(filePath, data);
      return { path: filePath, bytesWritten: data.byteLength };
    };

    const imgBytes = Buffer.from("DIRECT_GEMINI_PNG");
    const encoder = new TextEncoder();
    const directImageFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  candidates: [
                    {
                      content: {
                        parts: [
                          { text: "Here is your generated image." },
                          {
                            inlineData: {
                              mimeType: "image/png",
                              data: imgBytes.toString("base64")
                            }
                          }
                        ]
                      },
                      finishReason: "STOP"
                    }
                  ],
                  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 }
                })}\n\n`
              )
            );
            controller.close();
          }
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl: directImageFetch },
      autoClassifierModel: null
    });

    await engine.updateSettings({
      activeModelId: "gem_img::gemini-2.5-flash-image",
      providers: [
        {
          id: "gem_img",
          name: "Google Gemini",
          type: "google-genai",
          apiKey: "test-key",
          enabled: true
        }
      ],
      models: [
        {
          id: "gem_img::gemini-2.5-flash-image",
          providerId: "gem_img",
          provider: "google-genai",
          model: "gemini-2.5-flash-image",
          label: "Gemini 2.5 Flash Image",
          enabled: true,
          supportsVision: true,
          supportsImageGeneration: true,
          supportsReasoning: false,
          reasoningEffort: "off",
          contextWindowTokens: 65_536,
          maxOutputTokens: 32_768,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const session = await engine.createSession({ title: "Gemini Direct Image" });
    await engine.sendMessage({
      sessionId: session.id,
      content: "Draw a minimal geometric icon"
    });
    await waitForStatus(engine, session.id, ["idle"]);

    const events = await driver.persistence.events.readAfter(session.id, 0);
    const producedEvents = events.filter((e) => e.event.type === "file.produced");
    expect(producedEvents).toHaveLength(1);
    const fileEvent = producedEvents[0]!.event as {
      type: "file.produced";
      file: { path: string; mimeType: string; deliveryRole: string; sizeBytes: number };
    };
    expect(fileEvent.file.path).toMatch(/^\/generated\/img_.*\.png$/);
    expect(fileEvent.file.mimeType).toBe("image/png");
    expect(fileEvent.file.deliveryRole).toBe("final");
    expect(fileEvent.file.sizeBytes).toBe(imgBytes.byteLength);
    expect(Buffer.from(writtenBinaries.get(fileEvent.file.path) ?? []).toString()).toBe(
      "DIRECT_GEMINI_PNG"
    );
  });
});
