import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { scrubUnsupportedMultimodalContent } from "deepagents";
import { describe, expect, it, vi } from "vitest";
import { prepareImageForModel, preparePdfForModel } from "../backends/media-file-reader.js";
import {
  normalizeOpenAICompletionsContentPart,
  normalizeOpenAICompletionsMessages
} from "../models/openai-completions-multimodal.js";
import { createChatModel } from "../models/provider-factory.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

function buildSseTextResponse(text: string): Response {
  const payload =
    `data: ${JSON.stringify({ id: "chatcmpl-test", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ id: "chatcmpl-test", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
    "data: [DONE]\n\n";
  return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

function buildJsonTextResponse(text: string): Response {
  return Response.json({
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 1,
    model: "deepseek-v4.1-flash",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
  });
}

describe("OpenAI Chat Completions / DeepSeek 多模态内容块规范化", () => {
  it("将 LangChain v1 image/file/audio 块转换为 OpenAI 协议标准格式并保持已合规块零拷贝", () => {
    const validMessages = [
      {
        role: "user",
        content: [
          { type: "text", text: "你好" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
          { type: "file", file: { filename: "a.pdf", file_data: "data:application/pdf;base64,JVBERi0=" } }
        ]
      }
    ];
    expect(normalizeOpenAICompletionsMessages(validMessages)).toBe(validMessages);

    expect(
      normalizeOpenAICompletionsContentPart({
        type: "image",
        mimeType: "image/png",
        data: "iVBORw0KGgo="
      })
    ).toEqual({
      type: "image_url",
      image_url: { url: "data:image/png;base64,iVBORw0KGgo=" }
    });

    expect(
      normalizeOpenAICompletionsContentPart({
        type: "image",
        url: "https://example.com/a.png",
        metadata: { detail: "high" }
      })
    ).toEqual({
      type: "image_url",
      image_url: { url: "https://example.com/a.png", detail: "high" }
    });

    expect(
      normalizeOpenAICompletionsContentPart({
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: "/9j/4AAQ" }
      })
    ).toEqual({
      type: "image_url",
      image_url: { url: "data:image/jpeg;base64,/9j/4AAQ" }
    });

    expect(
      normalizeOpenAICompletionsContentPart({
        type: "file",
        mimeType: "application/pdf",
        data: "JVBERi0=",
        metadata: { filename: "report.pdf" }
      })
    ).toEqual({
      type: "file",
      file: {
        filename: "report.pdf",
        file_data: "data:application/pdf;base64,JVBERi0="
      }
    });

    expect(
      normalizeOpenAICompletionsContentPart({
        type: "audio",
        mimeType: "audio/mpeg",
        data: "SUQz"
      })
    ).toEqual({
      type: "input_audio",
      input_audio: {
        format: "mp3",
        data: "SUQz"
      }
    });

    // 异常空块降级为文本，杜绝原样发送未知 variant 导致 422
    expect(normalizeOpenAICompletionsContentPart({ type: "image" })).toEqual({
      type: "text",
      text: "[image]"
    });
    expect(normalizeOpenAICompletionsContentPart({ type: "file" })).toEqual({
      type: "text",
      text: "[file]"
    });
  });

  it("ChatDeepSeek (deepseek-v4.1-flash) 发送 read_file 图片与 PDF ToolMessage 时自动转为 image_url 与 file 对象", async () => {
    const imgPrepared = await prepareImageForModel(TINY_PNG, "image/png", "/attachments/att_1_screen.png");
    expect(imgPrepared.ok).toBe(true);
    const pdfPrepared = await preparePdfForModel({
      rawBytes: Buffer.from("%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n%%EOF"),
      filePath: "/attachments/att_2_spec.pdf"
    });
    expect(pdfPrepared.ok).toBe(true);
    if (!imgPrepared.ok || !pdfPrepared.ok) return;

    const capturedBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        stream?: boolean;
        messages: Array<{ role: string; content: unknown }>;
      };
      // 模拟 DeepSeek 严格 serde 校验：仅允许 text / image_url / file(带 file 对象)
      for (const msg of body.messages) {
        if (!Array.isArray(msg.content)) continue;
        for (const part of msg.content as Array<Record<string, unknown>>) {
          if (part.type !== "text" && part.type !== "image_url" && part.type !== "file") {
            return Response.json(
              {
                error: {
                  message: `Failed to deserialize the JSON body into the target type: unknown variant \`${String(part.type)}\`, expected one of \`text\`, \`image_url\`, \`file\``
                }
              },
              { status: 422 }
            );
          }
          if (part.type === "file" && (!part.file || typeof part.file !== "object")) {
            return Response.json(
              { error: { message: "Failed to deserialize: missing field `file`" } },
              { status: 422 }
            );
          }
        }
      }
      capturedBodies.push({ messages: body.messages });
      return body.stream ? buildSseTextResponse("已识别图片与文档") : buildJsonTextResponse("已识别图片与文档");
    });

    const model = createChatModel(
      {
        id: "ds-flash",
        provider: "deepseek",
        model: "deepseek-v4.1-flash",
        label: "DeepSeek V4.1 Flash",
        enabled: true,
        supportsVision: true,
        supportsReasoning: false,
        baseUrl: "https://api.deepseek.test/v1",
        apiKey: "sk-test",
        reasoningEffort: "off",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4096,
        temperature: 0.2,
        fallbackModels: []
      },
      { fetchImpl }
    );

    const history = [
      new HumanMessage("请帮我看看上传的图片和 PDF"),
      new AIMessage({
        content: "",
        tool_calls: [
          { id: "call_img", name: "read_file", args: { file_path: "/attachments/att_1_screen.png" }, type: "tool_call" },
          { id: "call_pdf", name: "read_file", args: { file_path: "/attachments/att_2_spec.pdf" }, type: "tool_call" }
        ]
      }),
      new ToolMessage({
        tool_call_id: "call_img",
        name: "read_file",
        content: imgPrepared.blocks
      }),
      new ToolMessage({
        tool_call_id: "call_pdf",
        name: "read_file",
        content: pdfPrepared.blocks
      })
    ];

    // 1) 流式路径
    let streamed = "";
    for await (const chunk of await model.stream(history)) {
      streamed += chunk.text;
    }
    expect(streamed).toBe("已识别图片与文档");

    // 2) 非流式 invoke 路径
    const res = await model.invoke(history);
    expect(res.text).toBe("已识别图片与文档");

    expect(capturedBodies).toHaveLength(2);
    for (const captured of capturedBodies) {
      // 遵循 OpenAI Chat Completions 协议：role="tool" 仅保留文本占位，多模态块提升至整批 tool 之后的合成 user 消息
      expect(captured.messages).toHaveLength(5);
      const toolImgMsg = captured.messages[2]!;
      expect(toolImgMsg.role).toBe("tool");
      expect(typeof toolImgMsg.content).toBe("string");

      const toolPdfMsg = captured.messages[3]!;
      expect(toolPdfMsg.role).toBe("tool");
      expect(typeof toolPdfMsg.content).toBe("string");

      const promotedUserMsg = captured.messages[4]!;
      expect(promotedUserMsg.role).toBe("user");
      expect(promotedUserMsg.content).toEqual([
        {
          type: "text",
          text: "Multimodal content returned by the preceding tool call(s):"
        },
        {
          type: "image_url",
          image_url: {
            url: `data:image/png;base64,${TINY_PNG.toString("base64")}`
          }
        },
        {
          type: "file",
          file: {
            filename: "att_2_spec.pdf",
            file_data: expect.stringMatching(/^data:application\/pdf;base64,/)
          }
        }
      ]);
    }
  });

  it("OpenAI 兼容渠道 (provider=openai) 与 GLM 渠道同样规范化 ToolMessage 中的 image 块并提升至合成 user 消息", async () => {
    const seenMessages: Array<Array<{ role: string; content: unknown }>> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      seenMessages.push(body.messages);
      return buildSseTextResponse("ok");
    });

    for (const modelKey of ["deepseek-v4.1-flash", "glm-5.3-flash"]) {
      const model = createChatModel(
        {
          id: `oa-${modelKey}`,
          provider: "openai",
          model: modelKey,
          label: modelKey,
          enabled: true,
          supportsVision: true,
          supportsReasoning: false,
          baseUrl: "https://relay.example/v1",
          apiKey: "sk-test",
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        },
        { fetchImpl }
      );
      const msgs = [
        new HumanMessage("看图"),
        new AIMessage({
          content: "",
          tool_calls: [{ id: "call_1", name: "read_file", args: { file_path: "/a.png" }, type: "tool_call" }]
        }),
        new ToolMessage({
          tool_call_id: "call_1",
          name: "read_file",
          content: [{ type: "image", mimeType: "image/png", data: TINY_PNG.toString("base64") }]
        })
      ];
      for await (const _chunk of await model.stream(msgs)) {
        // consume
      }
    }

    expect(seenMessages).toHaveLength(2);
    for (const messages of seenMessages) {
      expect(messages).toHaveLength(4);
      expect(messages[2]?.role).toBe("tool");
      expect(typeof messages[2]?.content).toBe("string");
      expect(messages[3]).toEqual({
        role: "user",
        content: [
          {
            type: "text",
            text: "Multimodal content returned by the preceding tool call(s):"
          },
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${TINY_PNG.toString("base64")}` }
          }
        ]
      });
    }
  });

  it("显式开启 supportsVision=true 时覆盖 LangChain 静态 profile.imageInputs=false 避免误删图片", () => {
    const modelWithVision = createChatModel({
      id: "ds-chat-vision",
      provider: "deepseek",
      model: "deepseek-chat",
      label: "DeepSeek Chat Vision",
      enabled: true,
      supportsVision: true,
      supportsReasoning: false,
      apiKey: "sk-test",
      reasoningEffort: "off",
      contextWindowTokens: 128_000,
      maxOutputTokens: 4096,
      temperature: 0.2,
      fallbackModels: []
    });

    const tm = new ToolMessage({
      tool_call_id: "call_1",
      name: "read_file",
      content: [{ type: "image", mimeType: "image/png", data: TINY_PNG.toString("base64") }]
    });
    const scrubbed = scrubUnsupportedMultimodalContent([tm], modelWithVision);
    expect(scrubbed).toEqual([tm]);
  });
});
