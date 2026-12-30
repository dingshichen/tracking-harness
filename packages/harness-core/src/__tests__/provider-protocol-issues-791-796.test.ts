import http from "node:http";
import { describe, expect, it } from "vitest";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import type { ModelCatalogEntry } from "@tracking-harness/protocol";
import {
  createChatModel,
  enrichDiscoveredModels,
  fetchProviderModels,
  GeminiChatModel,
  HarnessEngine,
  normalizeOpenAIResponsesInput,
  normalizeOpenAIResponsesToolChoice,
  preparePdfForModel,
  sanitizeJsonSchemaForGemini,
  toolSchemaToGeminiParameters
} from "../index.js";
import { createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

/**
 * 构造最小合法单页 PDF 字节流供 `preparePdfForModel` 单元测试使用。
 *
 * @author ding.shichen
 */
function buildMinimalPdfBytes(label = "Sample PDF"): Uint8Array {
  const body = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>
endobj
4 0 obj
<< /Length ${label.length + 24} >>
stream
BT /F1 12 Tf 72 720 Td (${label}) Tj ET
endstream
endobj
trailer
<< /Root 1 0 R >>
%%EOF
`;
  return new Uint8Array(Buffer.from(body, "utf8"));
}

async function startLocalMockServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => {
      handler(req, Buffer.concat(chunks).toString("utf8"), res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind local mock server");
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

describe("Issues #791 #792 #794 #795 #796 provider protocol & fallback regressions", () => {
  describe("#791 OpenRouter 供应商模型发现保留上游模态、推理能力和输出上限", () => {
    it("preserves OpenRouter modalities, reasoning support, max output tokens, and pricing while keeping OpenAI-only payloads enrichable", async () => {
      const mockFetch: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                id: "acme/unlisted-vision-reasoner-v1",
                name: "Acme Unlisted Vision Reasoner",
                context_length: 131_072,
                architecture: {
                  input_modalities: ["text", "image"],
                  output_modalities: ["text"]
                },
                supported_parameters: ["temperature", "top_p", "reasoning"],
                top_provider: {
                  context_length: 131_072,
                  max_completion_tokens: 4096
                },
                pricing: {
                  prompt: "0.0000015",
                  completion: "0.000006"
                }
              },
              {
                id: "acme/unlisted-plain-chat-v1",
                name: "Acme Plain Chat",
                top_provider: {
                  context_length: 65_536,
                  max_completion_tokens: 2048
                },
                architecture: {
                  input_modalities: ["text"],
                  output_modalities: ["text"]
                },
                supported_parameters: ["temperature", "top_p"]
              },
              {
                id: "gpt-4o",
                object: "model",
                owned_by: "openai"
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );

      const discovered = await fetchProviderModels(
        {
          type: "openai",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "sk-or-test"
        },
        { fetchImpl: mockFetch }
      );

      const unlistedReasoner = discovered.find(
        (m) => m.model === "acme/unlisted-vision-reasoner-v1"
      );
      expect(unlistedReasoner).toMatchObject({
        model: "acme/unlisted-vision-reasoner-v1",
        label: "Acme Unlisted Vision Reasoner",
        contextWindowTokens: 131_072,
        maxOutputTokens: 4096,
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        supportsVision: true,
        supportsImageGeneration: false,
        supportsVideoGeneration: false,
        supportsReasoning: true,
        inputPricePerMtok: 1.5,
        outputPricePerMtok: 6
      });

      const unlistedPlain = discovered.find((m) => m.model === "acme/unlisted-plain-chat-v1");
      expect(unlistedPlain).toMatchObject({
        model: "acme/unlisted-plain-chat-v1",
        contextWindowTokens: 65_536,
        maxOutputTokens: 2048,
        inputModalities: ["text"],
        supportsVision: false,
        supportsReasoning: false
      });

      // 仅含 OpenAI 通用字段的模型不硬填扩展能力，交由目录补齐
      const openaiPlain = discovered.find((m) => m.model === "gpt-4o");
      expect(openaiPlain).toEqual({
        model: "gpt-4o",
        label: "gpt-4o",
        contextWindowTokens: undefined,
        maxOutputTokens: undefined,
        ownedBy: "openai"
      });

      const catalogEntries: ModelCatalogEntry[] = [
        {
          id: "openai/gpt-4o",
          vendor: "openai",
          vendorName: "OpenAI",
          modelKey: "gpt-4o",
          name: "GPT-4o",
          aliases: ["gpt-4o"],
          suggestedProviderTypes: ["openai"],
          supportsVision: true,
          inputModalities: ["text", "image"],
          outputModalities: ["text"],
          supportsImageGeneration: false,
          supportsVideoGeneration: false,
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          inputPricePerMtok: 2.5,
          outputPricePerMtok: 10,
          source: "builtin",
          updatedAt: "2026-01-01T00:00:00Z"
        },
        {
          id: "acme/unlisted-plain-chat-v1",
          vendor: "acme",
          vendorName: "Acme",
          modelKey: "unlisted-plain-chat-v1",
          name: "Acme Plain Chat Catalog",
          aliases: ["acme/unlisted-plain-chat-v1"],
          suggestedProviderTypes: ["openai"],
          supportsVision: true,
          inputModalities: ["text", "image"],
          outputModalities: ["text"],
          supportsImageGeneration: false,
          supportsVideoGeneration: false,
          contextWindowTokens: 200_000,
          maxOutputTokens: 32_768,
          supportsReasoning: true,
          supportedReasoningEfforts: ["low", "high"],
          defaultReasoningEffort: "high",
          inputPricePerMtok: 9,
          outputPricePerMtok: 18,
          source: "builtin",
          updatedAt: "2026-01-01T00:00:00Z"
        }
      ];

      const enriched = enrichDiscoveredModels(discovered, catalogEntries, "openai");
      // 通用 OpenAI 模型由本地目录补齐全部能力
      expect(enriched.find((m) => m.model === "gpt-4o")).toMatchObject({
        catalogModelId: "openai/gpt-4o",
        contextWindowTokens: 128_000,
        maxOutputTokens: 16_384,
        inputModalities: ["text", "image"],
        supportsVision: true,
        supportsReasoning: false
      });

      // 上游明确声明的字段优先于目录，缺失字段才由目录补齐；且上游明确不支持推理时不继承目录推理档位
      const enrichedPlain = enriched.find((m) => m.model === "acme/unlisted-plain-chat-v1");
      expect(enrichedPlain).toMatchObject({
        catalogModelId: "acme/unlisted-plain-chat-v1",
        contextWindowTokens: 65_536,
        maxOutputTokens: 2048,
        inputModalities: ["text"],
        supportsVision: false,
        supportsReasoning: false,
        inputPricePerMtok: 9,
        outputPricePerMtok: 18
      });
      expect(enrichedPlain?.supportedReasoningEfforts).toBeUndefined();
      expect(enrichedPlain?.defaultReasoningEffort).toBeUndefined();

      // 未被目录命中的 OpenRouter 模型保留全部上游声明字段
      expect(enriched.find((m) => m.model === "acme/unlisted-vision-reasoner-v1")).toMatchObject({
        contextWindowTokens: 131_072,
        maxOutputTokens: 4096,
        inputModalities: ["text", "image"],
        supportsVision: true,
        supportsReasoning: true
      });
    });
  });

  describe("#792 Gemini 工具 Schema 保留多非空类型联合、可空与嵌套必填", () => {
    it("serializes multi-type unions as anyOf and preserves nullable, nested properties, and required fields", () => {
      const cleaned = sanitizeJsonSchemaForGemini({
        type: "object",
        properties: {
          id: {
            type: ["string", "integer"],
            description: "Record identifier"
          },
          nullableUnion: {
            type: ["string", "number", "null"],
            minLength: 1,
            minimum: 0
          },
          singleNullable: {
            type: ["string", "null"]
          },
          nested: {
            type: "object",
            properties: {
              key: { type: ["string", "integer"] },
              tags: {
                type: "array",
                items: { type: ["string", "boolean"] }
              }
            },
            required: ["key"]
          }
        },
        required: ["id", "nested"]
      });

      const props = cleaned.properties as Record<string, Record<string, unknown>>;
      expect(props.id).toEqual({
        anyOf: [{ type: "string" }, { type: "integer" }],
        description: "Record identifier"
      });
      expect(props.nullableUnion).toEqual({
        anyOf: [
          { type: "string", minLength: 1 },
          { type: "number", minimum: 0 }
        ],
        nullable: true
      });
      expect(props.singleNullable).toEqual({
        type: "string",
        nullable: true
      });
      expect(props.nested).toEqual({
        type: "object",
        properties: {
          key: { anyOf: [{ type: "string" }, { type: "integer" }] },
          tags: {
            type: "array",
            items: { anyOf: [{ type: "string" }, { type: "boolean" }] }
          }
        },
        required: ["key"]
      });
      expect(cleaned.required).toEqual(["id", "nested"]);

      const params = toolSchemaToGeminiParameters({
        type: "object",
        properties: {
          id: { type: ["string", "integer"] }
        },
        required: ["id"]
      });
      expect(params).toEqual({
        type: "object",
        properties: {
          id: { anyOf: [{ type: "string" }, { type: "integer" }] }
        },
        required: ["id"]
      });
    });

    it("emits preserved type union schema in outbound Gemini generateContent tool declarations", async () => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const mockFetch: typeof fetch = async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: { role: "model", parts: [{ text: "ok" }] },
                finishReason: "STOP"
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      };

      const model = new GeminiChatModel({
        model: "gemini-2.5-flash",
        apiKey: "test-gemini-key",
        streaming: false,
        fetchImpl: mockFetch
      });

      const bound = model.bindTools([
        {
          type: "function",
          function: {
            name: "lookup_by_id",
            description: "Lookup record by string or integer id",
            parameters: {
              type: "object",
              properties: {
                id: { type: ["string", "integer"] },
                filter: {
                  type: "object",
                  properties: {
                    code: { type: ["string", "integer", "null"] }
                  },
                  required: ["code"]
                }
              },
              required: ["id"]
            }
          }
        }
      ]);

      await bound.invoke([new HumanMessage("Look up item 42")]);

      expect(capturedBodies).toHaveLength(1);
      const tools = capturedBodies[0]?.tools as Array<{
        functionDeclarations: Array<{ name: string; parameters: Record<string, unknown> }>;
      }>;
      const decl = tools?.[0]?.functionDeclarations?.[0];
      expect(decl?.name).toBe("lookup_by_id");
      expect(decl?.parameters).toEqual({
        type: "object",
        properties: {
          id: { anyOf: [{ type: "string" }, { type: "integer" }] },
          filter: {
            type: "object",
            properties: {
              code: { anyOf: [{ type: "string" }, { type: "integer" }], nullable: true }
            },
            required: ["code"]
          }
        },
        required: ["id"]
      });
    });
  });

  describe("#794 OpenAI Responses 将 PDF 工具结果序列化为原生 input_file 数组", () => {
    it("serializes PDF-only, PDF+text, and plain-text ToolMessages properly in outbound Responses requests", async () => {
      const pdfBytes = buildMinimalPdfBytes("Quarterly Report");
      const prepared = await preparePdfForModel({
        rawBytes: pdfBytes,
        filePath: "/docs/quarterly-report.pdf"
      });
      expect(prepared.ok).toBe(true);
      if (!prepared.ok) return;

      const expectedBase64 = Buffer.from(pdfBytes).toString("base64");
      const capturedBodies: Array<Record<string, unknown>> = [];

      const mockServer = await startLocalMockServer((_req, body, res) => {
        capturedBodies.push(JSON.parse(body) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `event: response.completed\ndata: ${JSON.stringify({
            type: "response.completed",
            response: {
              id: "resp_pdf_ok",
              status: "completed",
              output: [
                {
                  type: "message",
                  id: "msg_1",
                  role: "assistant",
                  status: "completed",
                  content: [{ type: "output_text", text: "PDF reviewed.", annotations: [] }]
                }
              ],
              usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 }
            }
          })}\n\n`
        );
      });

      try {
        const responsesModel = createChatModel({
          id: "m-resp-pdf",
          provider: "openai-responses",
          model: "gpt-4.1",
          label: "GPT-4.1 Responses",
          enabled: true,
          baseUrl: `${mockServer.baseUrl}/v1`,
          apiKey: "sk-test",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0,
          reasoningEffort: "off",
          fallbackModels: []
        });

        // 1) 只有 PDF 的工具结果
        await responsesModel.invoke([
          new HumanMessage("Read quarterly-report.pdf"),
          new AIMessage({
            content: "",
            tool_calls: [
              { id: "call_pdf_only", name: "read_file", args: { path: "/docs/quarterly-report.pdf" } }
            ]
          }),
          new ToolMessage({
            tool_call_id: "call_pdf_only",
            name: "read_file",
            content: prepared.blocks
          })
        ]);

        // 2) PDF + 伴随文字的工具结果
        await responsesModel.invoke([
          new HumanMessage("Read quarterly-report.pdf with summary note"),
          new AIMessage({
            content: "",
            tool_calls: [
              { id: "call_pdf_text", name: "read_file", args: { path: "/docs/quarterly-report.pdf" } }
            ]
          }),
          new ToolMessage({
            tool_call_id: "call_pdf_text",
            name: "read_file",
            content: [{ type: "text", text: "Attached 1-page PDF:" }, ...prepared.blocks]
          })
        ]);

        // 3) 纯文本工具结果
        await responsesModel.invoke([
          new HumanMessage("Read readme.txt"),
          new AIMessage({
            content: "",
            tool_calls: [{ id: "call_plain", name: "read_file", args: { path: "/readme.txt" } }]
          }),
          new ToolMessage({
            tool_call_id: "call_plain",
            name: "read_file",
            content: "Plain text file content."
          })
        ]);

        expect(capturedBodies).toHaveLength(3);

        const findToolOutput = (body: Record<string, unknown>, callId: string) => {
          const input = body.input as Array<Record<string, unknown>>;
          return input.find(
            (item) => item.type === "function_call_output" && item.call_id === callId
          );
        };

        const pdfOnlyOut = findToolOutput(capturedBodies[0]!, "call_pdf_only");
        expect(pdfOnlyOut).toBeDefined();
        expect(Array.isArray(pdfOnlyOut?.output)).toBe(true);
        expect(pdfOnlyOut?.output).toEqual([
          {
            type: "input_file",
            filename: "quarterly-report.pdf",
            file_data: `data:application/pdf;base64,${expectedBase64}`
          }
        ]);

        const pdfTextOut = findToolOutput(capturedBodies[1]!, "call_pdf_text");
        expect(pdfTextOut).toBeDefined();
        expect(pdfTextOut?.output).toEqual([
          { type: "input_text", text: "Attached 1-page PDF:" },
          {
            type: "input_file",
            filename: "quarterly-report.pdf",
            file_data: `data:application/pdf;base64,${expectedBase64}`
          }
        ]);

        const plainOut = findToolOutput(capturedBodies[2]!, "call_plain");
        expect(plainOut).toBeDefined();
        expect(plainOut?.output).toBe("Plain text file content.");

        // 网关层 normalizeOpenAIResponsesInput 同样规范化残留 file 块
        const gatewayNormalized = normalizeOpenAIResponsesInput([
          {
            type: "function_call_output",
            call_id: "call_gw",
            output: [
              {
                type: "file",
                mimeType: "application/pdf",
                data: expectedBase64,
                metadata: { filename: "gw.pdf" }
              }
            ]
          }
        ]);
        expect(gatewayNormalized[0]?.output).toEqual([
          {
            type: "input_file",
            filename: "gw.pdf",
            file_data: `data:application/pdf;base64,${expectedBase64}`
          }
        ]);
      } finally {
        await mockServer.close();
      }
    });
  });

  describe("#796 OpenAI Responses 保留显式的 tool_choice（auto / required / none / 单工具）", () => {
    it("normalizes and preserves tool_choice identically to Chat Completions for all four forms", async () => {
      expect(normalizeOpenAIResponsesToolChoice("auto")).toBe("auto");
      expect(normalizeOpenAIResponsesToolChoice("none")).toBe("none");
      expect(normalizeOpenAIResponsesToolChoice("required")).toBe("required");
      expect(normalizeOpenAIResponsesToolChoice("any")).toBe("required");
      expect(normalizeOpenAIResponsesToolChoice("lookup_by_id")).toEqual({
        type: "function",
        name: "lookup_by_id"
      });
      expect(
        normalizeOpenAIResponsesToolChoice({ type: "function", name: "lookup_by_id" })
      ).toEqual({
        type: "function",
        name: "lookup_by_id"
      });

      const capturedCompletions: Array<Record<string, unknown>> = [];
      const capturedResponses: Array<Record<string, unknown>> = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (url.includes("/responses")) {
          capturedResponses.push(parsed);
          return new Response(
            `event: response.completed\ndata: ${JSON.stringify({
              type: "response.completed",
              response: {
                id: "resp_tc",
                status: "completed",
                output: [
                  {
                    type: "message",
                    id: "msg_tc",
                    role: "assistant",
                    status: "completed",
                    content: [{ type: "output_text", text: "done", annotations: [] }]
                  }
                ]
              }
            })}\n\n`,
            { status: 200, headers: { "content-type": "text/event-stream" } }
          );
        }

        capturedCompletions.push(parsed);
        return new Response(
          `data: ${JSON.stringify({
            id: "chatcmpl_tc",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "gpt-4.1",
            choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: "stop" }]
          })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } }
        );
      };

      const sampleTool = {
        type: "function" as const,
        function: {
          name: "lookup_by_id",
          description: "Lookup an entity",
          parameters: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"]
          }
        }
      };

      const completionsModel = createChatModel(
        {
          id: "m-cc-tc",
          provider: "openai",
          model: "gpt-4.1",
          label: "GPT-4.1 Completions",
          enabled: true,
          baseUrl: "https://mock-openai.local/v1",
          apiKey: "sk-test",
          contextWindowTokens: 128_000,
          maxOutputTokens: 2048,
          temperature: 0,
          reasoningEffort: "off",
          fallbackModels: []
        },
        { fetchImpl: mockFetch }
      );
      const responsesModel = createChatModel(
        {
          id: "m-resp-tc",
          provider: "openai-responses",
          model: "gpt-4.1",
          label: "GPT-4.1 Responses",
          enabled: true,
          baseUrl: "https://mock-openai.local/v1",
          apiKey: "sk-test",
          contextWindowTokens: 128_000,
          maxOutputTokens: 2048,
          temperature: 0,
          reasoningEffort: "off",
          fallbackModels: []
        },
        { fetchImpl: mockFetch }
      );

      const choices = [
        "auto",
        "required",
        "none",
        "lookup_by_id",
        { type: "function", function: { name: "lookup_by_id" } },
        { type: "function", name: "lookup_by_id" }
      ] as const;

      for (const choice of choices) {
        await responsesModel
          .bindTools!([sampleTool], { tool_choice: choice as never })
          .invoke([new HumanMessage("hi")]);
      }
      for (const choice of ["auto", "required", "none", "lookup_by_id"] as const) {
        await completionsModel
          .bindTools!([sampleTool], { tool_choice: choice as never })
          .invoke([new HumanMessage("hi")]);
      }

      expect(capturedCompletions.map((b) => b.tool_choice)).toEqual([
        "auto",
        "required",
        "none",
        { type: "function", function: { name: "lookup_by_id" } }
      ]);
      expect(capturedResponses).toHaveLength(6);
      for (const reqBody of capturedResponses) {
        expect(Array.isArray(reqBody.tools)).toBe(true);
        expect((reqBody.tools as unknown[]).length).toBe(1);
      }
      expect(capturedResponses.map((b) => b.tool_choice)).toEqual([
        "auto",
        "required",
        "none",
        { type: "function", name: "lookup_by_id" },
        { type: "function", name: "lookup_by_id" },
        { type: "function", name: "lookup_by_id" }
      ]);
    }, 20_000);
  });

  describe("#795 主模型流式输出后失败回退到备用模型时重置旧片段", () => {
    it("resets partial primary stream output on mid-stream fallback and keeps clean fallback answer", async () => {
      const invokedModels: string[] = [];

      const mockServer = await startLocalMockServer((_req, body, res) => {
        const parsed = JSON.parse(body) as { model?: string };
        invokedModels.push(String(parsed.model ?? ""));

        if (parsed.model === "primary-stream-fail") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `event: response.output_text.delta\ndata: ${JSON.stringify({
              type: "response.output_text.delta",
              item_id: "msg_primary",
              output_index: 0,
              content_index: 0,
              delta: "PRIMARY PART. "
            })}\n\n`
          );
          // 等待 80ms 让执行层 50ms 合并缓冲刷出 token.delta，真实覆盖已下发增量后的回退重置路径
          setTimeout(() => {
            res.write(
              `event: response.failed\ndata: ${JSON.stringify({
                type: "response.failed",
                response: {
                  id: "resp_primary_fail",
                  status: "failed",
                  error: { code: "server_error", message: "Primary stream aborted mid-way" }
                }
              })}\n\n`
            );
            res.end();
          }, 80);
          return;
        }

        if (parsed.model === "primary-prefirst-fail") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: { type: "invalid_request_error", message: "Primary rejected before first token" }
            })
          );
          return;
        }

        // 备用模型重新生成完整答案
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: "response.output_text.delta",
            item_id: "msg_fallback",
            output_index: 0,
            content_index: 0,
            delta: "FALLBACK ANSWER"
          })}\n\n`
        );
        res.write(
          `event: response.completed\ndata: ${JSON.stringify({
            type: "response.completed",
            response: {
              id: "resp_fallback_ok",
              status: "completed",
              output: [
                {
                  type: "message",
                  id: "msg_fallback",
                  role: "assistant",
                  status: "completed",
                  content: [{ type: "output_text", text: "FALLBACK ANSWER", annotations: [] }]
                }
              ],
              usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 }
            }
          })}\n\n`
        );
        res.end();
      });

      try {
        const driver = createInMemoryDriver();
        const engine = new HarnessEngine({ driver });
        await engine.updateSettings({
          activeModelId: "m-primary-mid",
          models: [
            {
              id: "m-primary-mid",
              provider: "openai-responses",
              model: "primary-stream-fail",
              label: "Primary Mid Fail",
              enabled: true,
              baseUrl: `${mockServer.baseUrl}/v1`,
              apiKey: "sk-test",
              contextWindowTokens: 128_000,
              maxOutputTokens: 2048,
              temperature: 0,
              reasoningEffort: "off",
              fallbackModels: ["m-fallback"]
            },
            {
              id: "m-primary-pre",
              provider: "openai-responses",
              model: "primary-prefirst-fail",
              label: "Primary Pre-First Fail",
              enabled: true,
              baseUrl: `${mockServer.baseUrl}/v1`,
              apiKey: "sk-test",
              contextWindowTokens: 128_000,
              maxOutputTokens: 2048,
              temperature: 0,
              reasoningEffort: "off",
              fallbackModels: ["m-fallback"]
            },
            {
              id: "m-fallback",
              provider: "openai-responses",
              model: "fallback-good",
              label: "Fallback Good",
              enabled: true,
              baseUrl: `${mockServer.baseUrl}/v1`,
              apiKey: "sk-test",
              contextWindowTokens: 128_000,
              maxOutputTokens: 2048,
              temperature: 0,
              reasoningEffort: "off",
              fallbackModels: []
            }
          ]
        });

        // 场景 A：正文已输出后中途失败 -> 回退备用模型
        const s1 = await engine.createSession({ modelId: "m-primary-mid" });
        await engine.sendMessage({ sessionId: s1.id, content: "Explain fallback reset." });
        await waitForStatus(engine, s1.id, ["idle"]);

        const detail1 = await engine.getSessionDetail(s1.id);
        const completed1 = detail1.events.filter((e) => e.event.type === "message.completed");
        expect(completed1).toHaveLength(1);
        expect(
          completed1[0]?.event.type === "message.completed" ? completed1[0].event.content : ""
        ).toBe("FALLBACK ANSWER");
        expect(invokedModels).toEqual(["primary-stream-fail", "fallback-good"]);

        // 若主模型已刷出 token.delta，事件流中必然存在 message.reset 清空旧片段
        const primaryDeltaIdx = detail1.events.findIndex(
          (e) => e.event.type === "token.delta" && e.event.delta.includes("PRIMARY PART.")
        );
        const resetIdx = detail1.events.findIndex((e) => e.event.type === "message.reset");
        const fallbackDeltaIdx = detail1.events.findIndex(
          (e) => e.event.type === "token.delta" && e.event.delta.includes("FALLBACK ANSWER")
        );
        if (primaryDeltaIdx >= 0) {
          expect(resetIdx).toBeGreaterThan(primaryDeltaIdx);
          expect(fallbackDeltaIdx).toBeGreaterThan(resetIdx);
        }

        // 场景 B：首包前失败 -> 回退备用模型（无需发 message.reset）
        invokedModels.length = 0;
        const s2 = await engine.createSession({ modelId: "m-primary-pre" });
        await engine.sendMessage({ sessionId: s2.id, content: "Fail before first token." });
        await waitForStatus(engine, s2.id, ["idle"]);

        const detail2 = await engine.getSessionDetail(s2.id);
        const completed2 = detail2.events.filter((e) => e.event.type === "message.completed");
        expect(completed2).toHaveLength(1);
        expect(
          completed2[0]?.event.type === "message.completed" ? completed2[0].event.content : ""
        ).toBe("FALLBACK ANSWER");
        expect(invokedModels).toEqual(["primary-prefirst-fail", "fallback-good"]);
        expect(detail2.events.some((e) => e.event.type === "message.reset")).toBe(false);
      } finally {
        await mockServer.close();
      }
    }, 20_000);
  });
});
