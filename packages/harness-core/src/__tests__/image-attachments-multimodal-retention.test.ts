import { HumanMessage, ToolMessage } from "@langchain/core/messages";
import type { AttachmentRef, ModelConfig } from "@tracking-harness/protocol";
import { scrubUnsupportedMultimodalContent } from "deepagents";
import { describe, expect, it, vi } from "vitest";
import {
  buildFallbackHumanMessage,
  reconstructChatHistoryMessagesWithAttachments
} from "../engine/event-history.js";
import { HarnessEngine } from "../engine/harness-engine.js";
import { prepareHumanMessageForTurn } from "../engine/prompt-and-turn-input.js";
import { DeterministicMockChatModel } from "../models/mock-model.js";
import {
  normalizeMessagesForOpenAIResponses,
  normalizeOpenAIResponsesInput
} from "../models/openai-responses-multimodal.js";
import { createChatModel } from "../models/provider-factory.js";
import { createInMemoryDriver, enableMockProviderAndModel, waitForStatus } from "./helpers/harness-core-helpers.js";

// 两张内容互异的合法最小 PNG，用于验证两张同名 `image.png` 附件不会丢失或与仓库内 `docs/imag*.png` 混淆
const UPLOAD_PNG_1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const UPLOAD_PNG_2_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const REPO_DOC_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mNk+M9QzwAEjDAGACCKAoF8K5QAAAAASUVORK5CYII=";

function buildOpenAICompletionsSse(text: string): Response {
  const payload =
    `data: ${JSON.stringify({ id: "chatcmpl-734", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ id: "chatcmpl-734", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
    "data: [DONE]\n\n";
  return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

function buildOpenAIResponsesSse(text: string, id = "resp_734"): Response {
  const events = [
    {
      type: "response.created",
      response: { id, status: "in_progress", output: [] }
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { id: `${id}_msg`, type: "message", role: "assistant", status: "in_progress", content: [] }
    },
    {
      type: "response.content_part.added",
      item_id: `${id}_msg`,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "" }
    },
    {
      type: "response.output_text.delta",
      item_id: `${id}_msg`,
      output_index: 0,
      content_index: 0,
      delta: text
    },
    {
      type: "response.output_text.done",
      item_id: `${id}_msg`,
      output_index: 0,
      content_index: 0,
      text
    },
    {
      type: "response.completed",
      response: {
        id,
        status: "completed",
        output: [
          {
            id: `${id}_msg`,
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text, annotations: [] }]
          }
        ],
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 }
      }
    }
  ];
  const body = events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function buildAnthropicSse(text: string): Response {
  const events = [
    {
      event: "message_start",
      data: {
        type: "message_start",
        message: {
          id: "msg_734",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 100, output_tokens: 0 }
        }
      }
    },
    {
      event: "content_block_start",
      data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }
    },
    {
      event: "content_block_delta",
      data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }
    },
    {
      event: "content_block_stop",
      data: { type: "content_block_stop", index: 0 }
    },
    {
      event: "message_delta",
      data: {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 20 }
      }
    },
    {
      event: "message_stop",
      data: { type: "message_stop" }
    }
  ];
  const body = events
    .map((ev) => `event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`)
    .join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function makeModelConfig(overrides: Partial<ModelConfig> & Pick<ModelConfig, "id" | "provider" | "model" | "label">): ModelConfig {
  return {
    providerId: `prov-${overrides.provider}`,
    enabled: true,
    supportsVision: true,
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    supportsReasoning: false,
    supportedReasoningEfforts: [],
    reasoningEffort: "off",
    contextWindowTokens: 128_000,
    maxOutputTokens: 4096,
    temperature: 0.2,
    fallbackModels: [],
    apiKey: "sk-test-734",
    baseUrl: "https://upstream.test/v1",
    ...overrides
  };
}

describe("图片附件多协议保留与防静默丢失回归 (#734)", () => {
  it("prepareHumanMessageForTurn 在图片附件缺失或不可读时显式报错，禁止静默跳过丢图", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession({ title: "Missing Image Test" });

    const missingAtt: AttachmentRef = {
      id: "att-missing-1",
      kind: "image",
      name: "image.png",
      path: "/.tracking-harness/uploads/1730000001_image.png",
      mimeType: "image/png",
      sizeBytes: 352 * 1024
    };

    await expect(
      engine.sendMessage({
        sessionId: session.id,
        content: "帮我看下这张截图",
        attachments: [missingAtt]
      })
    ).rejects.toThrow(/无法读取图片附件“image\.png”/);

    const detail = await engine.getSessionDetail(session.id);
    expect(detail.session.status).toBe("idle");
    expect(detail.events.filter((e) => e.event.type === "message.user")).toHaveLength(0);
  });

  it("prepareHumanMessageForTurn 为可读图片附带 detail=auto 与精确路径防混淆说明", async () => {
    const driver = createInMemoryDriver();
    const path1 = "/.tracking-harness/uploads/1730000001_image.png";
    driver.files.set(path1, `[base64:image/png]\n${UPLOAD_PNG_1_B64}`);

    const modelConfig = makeModelConfig({
      id: "grok-4.7",
      provider: "openai-responses",
      model: "grok-4.7",
      label: "Grok 4.7"
    });
    const msg = await prepareHumanMessageForTurn(
      driver,
      modelConfig,
      "msg_1",
      "增加推理强度字段",
      [
        {
          id: "att-1",
          kind: "image",
          name: "image.png",
          path: path1,
          mimeType: "image/png",
          sizeBytes: 68
        }
      ]
    );

    expect(Array.isArray(msg.content)).toBe(true);
    const blocks = msg.content as Array<Record<string, unknown>>;
    expect(blocks[0]?.type).toBe("text");
    expect(String(blocks[0]?.text)).toContain(path1);
    expect(String(blocks[0]?.text)).toContain("attached inline in this message");
    expect(blocks[1]).toEqual({
      type: "image_url",
      image_url: {
        url: `data:image/png;base64,${UPLOAD_PNG_1_B64}`,
        detail: "auto"
      }
    });
  });

  it("syncExplicitVisionProfile 覆盖 openai-responses 与 anthropic 的静态 profile.imageInputs=false / imageToolMessage=false", () => {
    for (const modelKey of ["o3-mini", "gpt-4", "gpt-3.5-turbo"]) {
      const responsesModel = createChatModel(
        makeModelConfig({
          id: `resp-${modelKey}`,
          provider: "openai-responses",
          model: modelKey,
          label: modelKey
        })
      );
      const profile = (responsesModel as unknown as { profile?: Record<string, unknown> }).profile;
      expect(profile?.imageInputs).toBe(true);
      expect(profile?.imageToolMessage).not.toBe(false);

      const human = new HumanMessage({
        content: [
          { type: "text", text: "看图" },
          { type: "image_url", image_url: { url: `data:image/png;base64,${UPLOAD_PNG_1_B64}` } }
        ]
      });
      const tool = new ToolMessage({
        tool_call_id: "tc_1",
        name: "read_file",
        content: [{ type: "image", mimeType: "image/png", data: UPLOAD_PNG_1_B64 }]
      });
      expect(scrubUnsupportedMultimodalContent([human, tool], responsesModel)).toEqual([human, tool]);
    }

    const anthropicModel = createChatModel(
      makeModelConfig({
        id: "ant-vision",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6"
      })
    );
    const human = new HumanMessage({
      content: [
        { type: "text", text: "看图" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${UPLOAD_PNG_1_B64}` } }
      ]
    });
    expect(scrubUnsupportedMultimodalContent([human], anthropicModel)).toEqual([human]);
  });

  it("ChatOpenAIResponses 不会丢弃 HumanMessage 标准 image 块，并统一补齐 input_image.detail=auto", async () => {
    const capturedBodies: Array<{ input: unknown[] }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { input: unknown[] };
      capturedBodies.push(body);
      return buildOpenAIResponsesSse("已看到图片内容");
    });

    const responsesModel = createChatModel(
      makeModelConfig({
        id: "m-grok",
        provider: "openai-responses",
        model: "grok-4.7",
        label: "Grok 4.7"
      }),
      { fetchImpl }
    );

    const standardImageHuman = new HumanMessage({
      id: "h-std",
      content: [
        { type: "text", text: "请看这两张图" },
        { type: "image", mimeType: "image/png", data: UPLOAD_PNG_1_B64 },
        { type: "image_url", image_url: { url: `data:image/png;base64,${UPLOAD_PNG_2_B64}` } }
      ]
    });

    let streamed = "";
    for await (const chunk of await responsesModel.stream([standardImageHuman])) {
      streamed += chunk.text;
    }
    expect(streamed).toBe("已看到图片内容");
    expect(capturedBodies).toHaveLength(1);

    const firstInput = capturedBodies[0]!.input[0] as {
      role?: string;
      content?: Array<Record<string, unknown>>;
    };
    expect(firstInput.role).toBe("user");
    expect(firstInput.content).toEqual([
      { type: "input_text", text: "请看这两张图" },
      {
        type: "input_image",
        image_url: `data:image/png;base64,${UPLOAD_PNG_1_B64}`,
        detail: "auto"
      },
      {
        type: "input_image",
        image_url: `data:image/png;base64,${UPLOAD_PNG_2_B64}`,
        detail: "auto"
      }
    ]);

    // 校验规范化函数对已合规结构保持零拷贝
    const alreadyNormalized = normalizeMessagesForOpenAIResponses([
      new HumanMessage({
        content: [
          { type: "text", text: "ok" },
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${UPLOAD_PNG_1_B64}`, detail: "auto" }
          }
        ]
      })
    ]);
    expect(normalizeMessagesForOpenAIResponses(alreadyNormalized)).toBe(alreadyNormalized);

    const validInput = [
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "ok" },
          { type: "input_image", image_url: `data:image/png;base64,${UPLOAD_PNG_1_B64}`, detail: "auto" }
        ]
      }
    ];
    expect(normalizeOpenAIResponsesInput(validInput)).toBe(validInput);
  });

  it("第 1 轮上传 2 张 image.png + 文本 → 第 2 轮追问附件内容，在 openai / openai-responses / anthropic 下均完整保留两张原图且不误读 docs/imag*.png", async () => {
    const scenarios: Array<{
      provider: "openai" | "openai-responses" | "anthropic";
      model: string;
      label: string;
      buildResponse: (turnIdx: number) => Response;
    }> = [
      {
        provider: "openai",
        model: "gpt-4o",
        label: "GPT-4o",
        buildResponse: (turnIdx) =>
          buildOpenAICompletionsSse(turnIdx === 0 ? "第 1 轮收到两张截图" : "第 2 轮准备提 Issue")
      },
      {
        provider: "openai-responses",
        model: "grok-4.7",
        label: "Grok 4.7",
        buildResponse: (turnIdx) =>
          buildOpenAIResponsesSse(
            turnIdx === 0 ? "第 1 轮收到两张截图" : "第 2 轮准备提 Issue",
            `resp_turn_${turnIdx}`
          )
      },
      {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
        buildResponse: (turnIdx) =>
          buildAnthropicSse(turnIdx === 0 ? "第 1 轮收到两张截图" : "第 2 轮准备提 Issue")
      }
    ];

    for (const sc of scenarios) {
      const driver = createInMemoryDriver();
      const uploadPath1 = "/.tracking-harness/uploads/1730000101_image.png";
      const uploadPath2 = "/.tracking-harness/uploads/1730000102_image.png";
      driver.files.set(uploadPath1, `[base64:image/png]\n${UPLOAD_PNG_1_B64}`);
      driver.files.set(uploadPath2, `[base64:image/png]\n${UPLOAD_PNG_2_B64}`);
      // 模拟仓库中存在无关的 docs/imag1..3.png 截图
      driver.files.set("/docs/imag1.png", `[base64:image/png]\n${REPO_DOC_PNG_B64}`);
      driver.files.set("/docs/imag2.png", `[base64:image/png]\n${REPO_DOC_PNG_B64}`);
      driver.files.set("/docs/imag3.png", `[base64:image/png]\n${REPO_DOC_PNG_B64}`);

      const capturedRequestBodies: string[] = [];
      let callCount = 0;
      const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
        const rawBody = String(init?.body ?? "");
        capturedRequestBodies.push(rawBody);
        const res = sc.buildResponse(callCount);
        callCount += 1;
        return res;
      });

      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: { fetchImpl },
        autoClassifierModel: null
      });

      const modelId = `prov-${sc.provider}::${sc.model}`;
      await engine.updateSettings({
        activeModelId: modelId,
        permissionMode: "bypass_permissions",
        providers: [
          {
            id: `prov-${sc.provider}`,
            name: sc.label,
            type: sc.provider,
            baseUrl: "https://upstream.test/v1",
            apiKey: "sk-test-734",
            enabled: true
          }
        ],
        models: [
          makeModelConfig({
            id: modelId,
            providerId: `prov-${sc.provider}`,
            provider: sc.provider,
            model: sc.model,
            label: sc.label
          })
        ]
      });

      const session = await engine.createSession({
        title: `2-turn ${sc.provider}`,
        permissionMode: "bypass_permissions",
        modelId
      });

      const attachments: AttachmentRef[] = [
        {
          id: "att-1",
          kind: "image",
          name: "image.png",
          path: uploadPath1,
          mimeType: "image/png",
          sizeBytes: 68
        },
        {
          id: "att-2",
          kind: "image",
          name: "image.png",
          path: uploadPath2,
          mimeType: "image/png",
          sizeBytes: 70
        }
      ];

      // 第 1 轮：发送文本 + 2 张 image.png
      await engine.sendMessage({
        sessionId: session.id,
        content: "中控的调用流水和harness个人设置里的请求列表都要增加模型的推理强度字段",
        attachments
      });
      await waitForStatus(engine, session.id, "idle");

      // 第 2 轮：纯文本追问这两个截图和要求
      await engine.sendMessage({
        sessionId: session.id,
        content: "你不要执行修改，而是把这两个截图和要求提到 github issue 里"
      });
      await waitForStatus(engine, session.id, "idle");

      expect(capturedRequestBodies.length).toBeGreaterThanOrEqual(2);

      // 校验第 1 轮与第 2 轮发往上游模型的真实请求体均完整携带两张用户上传的原图与精确路径，不含 docs/imag*.png
      for (const bodyStr of [capturedRequestBodies[0]!, capturedRequestBodies[capturedRequestBodies.length - 1]!]) {
        expect(bodyStr).toContain(UPLOAD_PNG_1_B64);
        expect(bodyStr).toContain(UPLOAD_PNG_2_B64);
        expect(bodyStr).toContain(uploadPath1);
        expect(bodyStr).toContain(uploadPath2);
        expect(bodyStr).not.toContain(REPO_DOC_PNG_B64);
        expect(bodyStr).not.toContain("/docs/imag1.png");
      }

      if (sc.provider === "openai-responses") {
        const turn2Payload = JSON.parse(capturedRequestBodies[capturedRequestBodies.length - 1]!) as {
          input: Array<{ role?: string; content?: Array<Record<string, unknown>> }>;
        };
        const firstUserItem = turn2Payload.input.find((item) => item.role === "user");
        const inputImages = (firstUserItem?.content ?? []).filter((p) => p.type === "input_image");
        expect(inputImages).toHaveLength(2);
        expect(inputImages[0]).toEqual({
          type: "input_image",
          image_url: `data:image/png;base64,${UPLOAD_PNG_1_B64}`,
          detail: "auto"
        });
        expect(inputImages[1]).toEqual({
          type: "input_image",
          image_url: `data:image/png;base64,${UPLOAD_PNG_2_B64}`,
          detail: "auto"
        });
      }
    }
  }, 15_000);

  it("历史重建（buildFallbackHumanMessage / reconstructChatHistoryMessagesWithAttachments / forkSession / runSideChat）保留附件路径并按需恢复图片内容", async () => {
    const driver = createInMemoryDriver();
    const uploadPath1 = "/.tracking-harness/uploads/1730000201_image.png";
    const missingPath2 = "/.tracking-harness/uploads/1730000202_image.png";
    driver.files.set(uploadPath1, `[base64:image/png]\n${UPLOAD_PNG_1_B64}`);

    const att1: AttachmentRef = {
      id: "att-h1",
      kind: "image",
      name: "image.png",
      path: uploadPath1,
      mimeType: "image/png",
      sizeBytes: 68
    };
    const att2: AttachmentRef = {
      id: "att-h2",
      kind: "image",
      name: "image.png",
      path: missingPath2,
      mimeType: "image/png",
      sizeBytes: 70
    };

    // 1) 同步回退构造保留精确附件路径而非仅保留文件名
    const syncFallback = buildFallbackHumanMessage({
      type: "message.user",
      messageId: "msg_sync",
      content: "看看这两张图",
      attachments: [att1, att2]
    });
    expect(typeof syncFallback.content).toBe("string");
    expect(syncFallback.content).toContain(uploadPath1);
    expect(syncFallback.content).toContain(missingPath2);
    expect(syncFallback.content).toContain("do not substitute unrelated workspace images");

    // 2) 异步历史重建在支持读图时重新载入可读图片，并对磁盘缺失图片给出明确提示
    const reconstructed = await reconstructChatHistoryMessagesWithAttachments(
      [
        {
          seq: 1,
          sessionId: "s1",
          runId: "r1",
          timestamp: new Date().toISOString(),
          event: {
            type: "message.user",
            messageId: "msg_async",
            content: "看看这两张图",
            attachments: [att1, att2]
          }
        }
      ],
      {
        driver,
        supportsVision: true
      }
    );
    expect(reconstructed).toHaveLength(1);
    const asyncHuman = reconstructed[0] as HumanMessage;
    expect(Array.isArray(asyncHuman.content)).toBe(true);
    const blocks = asyncHuman.content as Array<Record<string, unknown>>;
    expect(String(blocks[0]?.text)).toContain(uploadPath1);
    expect(String(blocks[0]?.text)).toContain(missingPath2);
    expect(String(blocks[0]?.text)).toContain("image file unavailable on disk");
    expect(blocks[1]).toEqual({
      type: "image_url",
      image_url: {
        url: `data:image/png;base64,${UPLOAD_PNG_1_B64}`,
        detail: "auto"
      }
    });

    // 3) Side Chat 与会话分叉（含缺失检查点降级）均保留图片内容与路径
    const capturedSideMessages: unknown[] = [];
    const origStream = DeterministicMockChatModel.prototype._streamResponseChunks;
    const streamSpy = vi
      .spyOn(DeterministicMockChatModel.prototype, "_streamResponseChunks")
      .mockImplementation(async function* (
        this: DeterministicMockChatModel,
        messages,
        options,
        runManager
      ) {
        capturedSideMessages.push(messages);
        yield* origStream.call(this, messages, options, runManager);
      });

    try {
      const engine = new HarnessEngine({ driver });
      await enableMockProviderAndModel(engine);
      const sess = await engine.createSession({ title: "Fork & SideChat Vision" });

      await engine.sendMessage({
        sessionId: sess.id,
        content: "第一轮发一张截图",
        attachments: [att1]
      });
      await waitForStatus(engine, sess.id, "idle");

      // Side Chat 经 reconstructChatHistoryMessagesWithAttachments 恢复图片与路径
      capturedSideMessages.length = 0;
      await engine.runSideChat({
        sessionId: sess.id,
        sideChatId: "side-734",
        prompt: "刚才的截图里有什么？"
      });
      expect(capturedSideMessages.length).toBeGreaterThan(0);
      const sideDump = JSON.stringify(capturedSideMessages[0]);
      expect(sideDump).toContain(`data:image/png;base64,${UPLOAD_PNG_1_B64}`);
      expect(sideDump).toContain(uploadPath1);

      // 在用户消息处分叉后继续提问，分叉会话仍能看到原图与精确路径
      const detail = await engine.getSessionDetail(sess.id);
      const userMsgEv = detail.events.find((e) => e.event.type === "message.user");
      const userMsgId =
        userMsgEv?.event.type === "message.user" ? userMsgEv.event.messageId : undefined;
      expect(userMsgId).toBeDefined();

      const forked = await engine.forkSession({
        sessionId: sess.id,
        messageId: userMsgId
      });
      capturedSideMessages.length = 0;
      await engine.sendMessage({
        sessionId: forked.session.id,
        content: "把刚才截图的路径和内容汇总一下"
      });
      await waitForStatus(engine, forked.session.id, "idle");

      const forkedDump = JSON.stringify(capturedSideMessages[0]);
      expect(forkedDump).toContain(`data:image/png;base64,${UPLOAD_PNG_1_B64}`);
      expect(forkedDump).toContain(uploadPath1);
    } finally {
      streamSpy.mockRestore();
    }
  });
});
