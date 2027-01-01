/**
 * Issues #870, #871, #872, #873, #874 回归测试：
 * - #870 自定义 Gemini 供应商 `/v1` 发现复用、重启后 404 回退、代理前缀与显式版本边界
 * - #871 Anthropic 兼容供应商末尾 `/v1` 去重（含尾斜杠、自定义前缀、流式/非流式、中控网关隔离与防重复去前缀）
 * - #872 无 YAML Frontmatter / 部分 Frontmatter 的 `SKILL.md` 在虚拟挂载时补齐元数据并被 Deep Agents 自动加载
 * - #873 `editAndResendMessage` 保留独立 `skillId`、支持显式切换/取消、删除原斜杠命令与技能停用/删除边界
 * - #874 自动权限评估在无外网、分词表 `globalThis.fetch` 挂起时纯本地完成分类不触发 12s 超时
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IHarnessDriver, ModelConfig, SkillSummary } from "@tracking-harness/protocol";
import {
  clearResolvedProviderBaseUrlCache,
  createChatModel,
  ensureDeepAgentsSkillFrontmatter,
  evaluateAutoToolPermission,
  extractTextContent,
  fetchProviderModels,
  HarnessEngine,
  normalizeAnthropicSdkBaseUrl,
  resolveGeminiCompatibleBaseUrl,
  SkillVirtualBackend
} from "../index.js";
import { createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

function makeGeminiSseResponse(text: string): Response {
  const sse = `data: ${JSON.stringify({
    candidates: [
      {
        content: { role: "model", parts: [{ text }] },
        finishReason: "STOP"
      }
    ],
    usageMetadata: {
      promptTokenCount: 10,
      candidatesTokenCount: 5,
      totalTokenCount: 15
    }
  })}\n\n`;
  return new Response(sse, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

function makeAnthropicJsonResponse(text: string): Response {
  return new Response(
    JSON.stringify({
      id: "msg_mock_1",
      type: "message",
      role: "assistant",
      model: "demo",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 8, output_tokens: 4 }
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function makeAnthropicSseResponse(text: string): Response {
  const events = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_stream_1",
        type: "message",
        role: "assistant",
        model: "demo",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 8, output_tokens: 1 }
      }
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" }
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text }
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({
      type: "content_block_stop",
      index: 0
    })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 4 }
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
  ].join("");
  return new Response(events, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

function makeOpenAiSseResponse(content: string): Response {
  const chunks = [
    `data: ${JSON.stringify({
      id: "chatcmpl_mock_1",
      object: "chat.completion.chunk",
      created: 1700000000,
      model: "alias",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }]
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "chatcmpl_mock_1",
      object: "chat.completion.chunk",
      created: 1700000000,
      model: "alias",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
    })}\n\n`,
    "data: [DONE]\n\n"
  ].join("");
  return new Response(chunks, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

function createBaseModelConfig(overrides: Partial<ModelConfig> & Pick<ModelConfig, "provider" | "model">): ModelConfig {
  return {
    id: `model-${overrides.provider}-${overrides.model}`,
    label: overrides.model,
    apiKey: "test-key",
    contextWindowTokens: 128_000,
    maxOutputTokens: 4096,
    temperature: 0.2,
    supportsVision: false,
    supportsReasoning: false,
    reasoningEffort: "off",
    fallbackModels: [],
    enabled: true,
    ...overrides
  };
}

describe("Issue #870: 自定义 Gemini 供应商 /v1 发现记忆与重启后 404 回退", () => {
  beforeEach(() => {
    clearResolvedProviderBaseUrlCache();
  });

  afterEach(() => {
    clearResolvedProviderBaseUrlCache();
  });

  it("通过 /v1 发现模型后，对话直接请求 /v1 端点且不再误打 /v1beta", async () => {
    const requestedUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes("/v1beta/")) {
        return new Response("missing", { status: 404 });
      }
      if (url === "https://mock.invalid/v1/models?pageSize=1000") {
        return Response.json({ models: [{ name: "models/demo" }] });
      }
      if (url === "https://mock.invalid/v1/models/demo:streamGenerateContent?alt=sse") {
        return makeGeminiSseResponse("ok-from-v1");
      }
      return new Response("not found", { status: 404 });
    };

    const models = await fetchProviderModels(
      { type: "google-genai", baseUrl: "https://mock.invalid", apiKey: "test-key" },
      { fetchImpl }
    );
    expect(models.map((m) => m.model)).toEqual(["demo"]);
    expect(resolveGeminiCompatibleBaseUrl("https://mock.invalid")).toBe("https://mock.invalid/v1");

    const chatModel = createChatModel(
      createBaseModelConfig({
        provider: "google-genai",
        model: "demo",
        baseUrl: "https://mock.invalid"
      }),
      { fetchImpl }
    );
    const res = await chatModel.invoke("test");
    expect(extractTextContent(res.content)).toContain("ok-from-v1");
    expect(requestedUrls).toEqual([
      "https://mock.invalid/v1beta/models?pageSize=1000",
      "https://mock.invalid/v1/models?pageSize=1000",
      "https://mock.invalid/v1/models/demo:streamGenerateContent?alt=sse"
    ]);
  });

  it("进程重启（缓存为空）且带代理前缀时，首次对话遇 /v1beta 404 自动回退 /v1 并记忆后续调用", async () => {
    const requestedUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url === "https://mock.invalid/proxy/gemini/v1beta/models/demo:streamGenerateContent?alt=sse") {
        return new Response("missing", { status: 404 });
      }
      if (url === "https://mock.invalid/proxy/gemini/v1/models/demo:streamGenerateContent?alt=sse") {
        return makeGeminiSseResponse("ok-proxy-v1");
      }
      return new Response("unexpected", { status: 500 });
    };

    const chatModel = createChatModel(
      createBaseModelConfig({
        provider: "google-genai",
        model: "demo",
        baseUrl: "https://mock.invalid/proxy/gemini/"
      }),
      { fetchImpl }
    );

    const first = await chatModel.invoke("turn 1");
    expect(extractTextContent(first.content)).toContain("ok-proxy-v1");
    const second = await chatModel.invoke("turn 2");
    expect(extractTextContent(second.content)).toContain("ok-proxy-v1");

    expect(requestedUrls).toEqual([
      "https://mock.invalid/proxy/gemini/v1beta/models/demo:streamGenerateContent?alt=sse",
      "https://mock.invalid/proxy/gemini/v1/models/demo:streamGenerateContent?alt=sse",
      "https://mock.invalid/proxy/gemini/v1/models/demo:streamGenerateContent?alt=sse"
    ]);
  });

  it("显式 /v1 与显式 /v1beta 均严格尊重用户版本，且不对非 404 错误或已开始流重复提交", async () => {
    const explicitV1Urls: string[] = [];
    const v1Model = createChatModel(
      createBaseModelConfig({
        provider: "google-genai",
        model: "demo",
        baseUrl: "https://mock.invalid/v1"
      }),
      {
        fetchImpl: async (input) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          explicitV1Urls.push(url);
          return makeGeminiSseResponse("explicit-v1");
        }
      }
    );
    expect(extractTextContent((await v1Model.invoke("hi")).content)).toContain("explicit-v1");
    expect(explicitV1Urls).toEqual([
      "https://mock.invalid/v1/models/demo:streamGenerateContent?alt=sse"
    ]);

    const explicitV1BetaUrls: string[] = [];
    const v1BetaModel = createChatModel(
      createBaseModelConfig({
        provider: "google-genai",
        model: "demo",
        baseUrl: "https://mock.invalid/v1beta"
      }),
      {
        transientRetry: { maxRetries: 0 },
        fetchImpl: async (input) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          explicitV1BetaUrls.push(url);
          return new Response("missing", { status: 404 });
        }
      }
    );
    await expect(v1BetaModel.invoke("hi")).rejects.toThrow(/404/);
    expect(explicitV1BetaUrls).toEqual([
      "https://mock.invalid/v1beta/models/demo:streamGenerateContent?alt=sse"
    ]);

    // 非 404（例如 400 参数错误）绝不重试 /v1
    const non404Urls: string[] = [];
    const non404Model = createChatModel(
      createBaseModelConfig({
        provider: "google-genai",
        model: "demo",
        baseUrl: "https://mock.invalid"
      }),
      {
        transientRetry: { maxRetries: 0 },
        fetchImpl: async (input) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          non404Urls.push(url);
          return new Response(JSON.stringify({ error: { message: "bad request", code: 400 } }), {
            status: 400,
            headers: { "content-type": "application/json" }
          });
        }
      }
    );
    await expect(non404Model.invoke("hi")).rejects.toThrow(/400|bad request/i);
    expect(non404Urls).toEqual([
      "https://mock.invalid/v1beta/models/demo:streamGenerateContent?alt=sse"
    ]);

    // 已开始 200 SSE 流中途报错绝不回退重发
    clearResolvedProviderBaseUrlCache();
    const midStreamUrls: string[] = [];
    const midStreamModel = createChatModel(
      createBaseModelConfig({
        provider: "google-genai",
        model: "demo",
        baseUrl: "https://mock.invalid"
      }),
      {
        transientRetry: { maxRetries: 0 },
        fetchImpl: async (input) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          midStreamUrls.push(url);
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const enc = new TextEncoder();
              controller.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({
                    candidates: [{ content: { role: "model", parts: [{ text: "partial" }] } }]
                  })}\n\n`
                )
              );
              controller.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({ error: { code: 500, message: "mid-stream fail" } })}\n\n`
                )
              );
              controller.close();
            }
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" }
          });
        }
      }
    );
    await expect(midStreamModel.invoke("hi")).rejects.toThrow(/mid-stream fail/);
    expect(midStreamUrls).toEqual([
      "https://mock.invalid/v1beta/models/demo:streamGenerateContent?alt=sse"
    ]);
  });
});

describe("Issue #871: Anthropic 兼容供应商 Base URL 末尾 /v1 去重", () => {
  it("normalizeAnthropicSdkBaseUrl 仅剥离单层末尾 /v1 并保留自定义代理前缀", () => {
    expect(normalizeAnthropicSdkBaseUrl("https://mock.invalid/v1")).toBe("https://mock.invalid");
    expect(normalizeAnthropicSdkBaseUrl("https://mock.invalid/v1/")).toBe("https://mock.invalid");
    expect(normalizeAnthropicSdkBaseUrl("https://mock.invalid")).toBe("https://mock.invalid");
    expect(normalizeAnthropicSdkBaseUrl("https://mock.invalid/proxy/anthropic")).toBe(
      "https://mock.invalid/proxy/anthropic"
    );
    expect(normalizeAnthropicSdkBaseUrl("https://mock.invalid/proxy/anthropic/v1")).toBe(
      "https://mock.invalid/proxy/anthropic"
    );
    expect(normalizeAnthropicSdkBaseUrl("https://mock.invalid/proxy/anthropic/v1/")).toBe(
      "https://mock.invalid/proxy/anthropic"
    );
    // 防止重复去除多层 /v1
    expect(normalizeAnthropicSdkBaseUrl("https://mock.invalid/v1/v1")).toBe(
      "https://mock.invalid/v1"
    );
  });

  it("带与不带末尾 /v1、尾斜杠、自定义代理前缀在发现模型及非流式/流式对话时均正确命中 /v1/messages", async () => {
    const variants = [
      { baseUrl: "https://mock.invalid/v1", expectedMessagesUrl: "https://mock.invalid/v1/messages" },
      { baseUrl: "https://mock.invalid/v1/", expectedMessagesUrl: "https://mock.invalid/v1/messages" },
      { baseUrl: "https://mock.invalid", expectedMessagesUrl: "https://mock.invalid/v1/messages" },
      {
        baseUrl: "https://mock.invalid/proxy/anthropic",
        expectedMessagesUrl: "https://mock.invalid/proxy/anthropic/v1/messages"
      },
      {
        baseUrl: "https://mock.invalid/proxy/anthropic/v1/",
        expectedMessagesUrl: "https://mock.invalid/proxy/anthropic/v1/messages"
      }
    ];

    for (const variant of variants) {
      const seenPaths: string[] = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        seenPaths.push(url);
        if (url.endsWith("/v1/models?limit=1000")) {
          return Response.json({ data: [{ id: "demo" }] });
        }
        if (url === variant.expectedMessagesUrl) {
          const parsedBody = init?.body ? (JSON.parse(String(init.body)) as { stream?: boolean }) : {};
          return parsedBody.stream
            ? makeAnthropicSseResponse("stream-ok")
            : makeAnthropicJsonResponse("invoke-ok");
        }
        return new Response("not found", { status: 404 });
      };

      const discovered = await fetchProviderModels(
        { type: "anthropic", baseUrl: variant.baseUrl, apiKey: "test-key" },
        { fetchImpl }
      );
      expect(discovered.map((m) => m.model)).toEqual(["demo"]);

      const model = createChatModel(
        createBaseModelConfig({
          provider: "anthropic",
          model: "demo",
          baseUrl: variant.baseUrl
        }),
        { fetchImpl, transientRetry: { maxRetries: 0 } }
      );

      const nonStreamRes = await model.invoke("test");
      expect(String(nonStreamRes.content)).toContain("invoke-ok");

      let streamed = "";
      for await (const chunk of await model.stream("test stream")) {
        streamed += typeof chunk.content === "string" ? chunk.content : "";
      }
      expect(streamed).toContain("stream-ok");
      expect(seenPaths.some((u) => u.includes("/v1/v1/messages"))).toBe(false);
      expect(seenPaths.filter((u) => u === variant.expectedMessagesUrl)).toHaveLength(2);
    }
  });
});

describe("Issue #872: 普通 Markdown SKILL.md 虚拟挂载补齐元数据并被 Deep Agents 自动发现", () => {
  it("ensureDeepAgentsSkillFrontmatter 补齐无头部与缺字段文件，并原样保留合法 Frontmatter", () => {
    const validDoc = [
      "---",
      "name: good",
      "description: Valid frontmatter skill",
      "license: MIT",
      "---",
      "",
      "# Good Skill",
      "GOOD_BODY"
    ].join("\n");
    expect(ensureDeepAgentsSkillFrontmatter(validDoc, "good")).toBe(validDoc);

    const plainDoc = "# Plain Demo\nSKILL_BODY_TAG";
    const synthesized = ensureDeepAgentsSkillFrontmatter(plainDoc, "plain", {
      id: "plain",
      name: "plain",
      description: "Local workspace skill"
    });
    expect(synthesized).toMatch(/^---\nname: "plain"\ndescription: "Local workspace skill"\n---\n/);
    expect(synthesized).toContain("# Plain Demo\nSKILL_BODY_TAG");

    const partialDoc = "---\nname: partial\nallowed-tools: read_file\n---\n# Partial Body";
    const completed = ensureDeepAgentsSkillFrontmatter(partialDoc, "partial", {
      id: "partial",
      name: "partial",
      description: "Fallback desc"
    });
    expect(completed).toContain('description: "Fallback desc"');
    expect(completed).toContain("allowed-tools: read_file");
    expect(completed).toContain("# Partial Body");
  });

  it("普通回合模型收到 plain/legacy/good 全部 Skill 索引且无跳过告警，显式 /plain 注入正文且不改写磁盘旧文件", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "th-issue-872-"));
    try {
      const skillsRoot = path.join(tmpRoot, ".agents", "skills");
      const plainPath = path.join(skillsRoot, "plain", "SKILL.md");
      const legacyPartialPath = path.join(skillsRoot, "legacy-partial", "SKILL.md");
      const goodPath = path.join(skillsRoot, "good", "SKILL.md");

      const plainRaw = "# Plain Demo\nSKILL_BODY_TAG";
      const legacyPartialRaw = "---\nname: legacy-partial\n---\n# Legacy Partial\nLEGACY_BODY_TAG";
      const goodRaw = "---\nname: good\ndescription: Good skill description\n---\n# Good Demo\nGOOD_BODY_TAG";

      await fs.mkdir(path.dirname(plainPath), { recursive: true });
      await fs.mkdir(path.dirname(legacyPartialPath), { recursive: true });
      await fs.mkdir(path.dirname(goodPath), { recursive: true });
      await fs.writeFile(plainPath, plainRaw, "utf8");
      await fs.writeFile(legacyPartialPath, legacyPartialRaw, "utf8");
      await fs.writeFile(goodPath, goodRaw, "utf8");

      const summaries: SkillSummary[] = [
        {
          id: "good",
          name: "good",
          description: "Good skill description",
          path: "/skills/good/SKILL.md",
          scope: "project",
          enabled: true,
          tokensEstimate: 20
        },
        {
          id: "legacy-partial",
          name: "legacy-partial",
          description: "Local workspace skill",
          path: "/skills/legacy-partial/SKILL.md",
          scope: "project",
          enabled: true,
          tokensEstimate: 20
        },
        {
          id: "plain",
          name: "plain",
          description: "Local workspace skill",
          path: "/skills/plain/SKILL.md",
          scope: "project",
          enabled: true,
          tokensEstimate: 10
        }
      ];

      const readSkillFile = async (_wsRoot: string, relPath: string): Promise<string | null> => {
        const cleaned = relPath.replace(/^\/+/, "").replace(/^skills\//, "");
        const full = path.join(skillsRoot, cleaned);
        return fs.readFile(full, "utf8").catch(() => null);
      };

      // 验证 SkillVirtualBackend.downloadFiles 对无头、缺字段与合法头部输出均符合 Deep Agents 预期
      const virtualBackend = new SkillVirtualBackend({
        listSkills: async () => summaries,
        readSkillFile: (rel) => readSkillFile(tmpRoot, rel)
      });
      const downloads = await virtualBackend.downloadFiles([
        "/plain/SKILL.md",
        "/legacy-partial/SKILL.md",
        "/good/SKILL.md"
      ]);
      expect(new TextDecoder().decode(downloads[0]!.content!)).toMatch(/^---\nname: "plain"\ndescription: "Local workspace skill"\n---\n# Plain Demo/);
      expect(new TextDecoder().decode(downloads[1]!.content!)).toContain('description: "Local workspace skill"');
      expect(new TextDecoder().decode(downloads[2]!.content!)).toBe(goodRaw);

      // 端到端通过 HarnessEngine + 模拟 Gemini 端点检查实际发给模型的请求体
      const capturedBodies: string[] = [];
      const fetchImpl: typeof fetch = async (_input, init) => {
        capturedBodies.push(String(init?.body ?? ""));
        return makeGeminiSseResponse("ack");
      };

      const baseDriver = createInMemoryDriver();
      const driver: IHarnessDriver = {
        ...baseDriver,
        env: {
          ...baseDriver.env,
          listSkills: async () => summaries,
          readSkillFile
        }
      };

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const engine = new HarnessEngine({
          driver,
          modelFactoryOptions: { fetchImpl, transientRetry: { maxRetries: 0 } }
        });
        await engine.updateSettings({
          providers: [
            {
              id: "prov-gem",
              type: "google-genai",
              name: "Mock Gemini",
              baseUrl: "https://mock.invalid/v1",
              apiKey: "test-key",
              enabled: true
            }
          ],
          models: [
            createBaseModelConfig({
              id: "gem-demo",
              provider: "google-genai",
              model: "demo",
              baseUrl: "https://mock.invalid/v1",
              apiKey: "test-key"
            })
          ],
          activeModelId: "gem-demo"
        });

        const listed = await engine.listSkills();
        expect(listed.every((s) => s.enabled)).toBe(true);

        const session = await engine.createSession({ title: "Issue 872", modelId: "gem-demo" });

        // 1) 普通回合：Deep Agents 索引必须包含 good、plain 和 legacy-partial，且零跳过警告
        await engine.sendMessage({ sessionId: session.id, content: "hello" });
        await waitForStatus(engine, session.id, "idle");
        expect(capturedBodies[0]).toContain("/skills/good/SKILL.md");
        expect(capturedBodies[0]).toContain("/skills/plain/SKILL.md");
        expect(capturedBodies[0]).toContain("/skills/legacy-partial/SKILL.md");
        const skipWarnings = warnSpy.mock.calls
          .map((args) => args.map(String).join(" "))
          .filter((msg) => msg.includes("Skipping /skills/"));
        expect(skipWarnings).toEqual([]);

        // 2) 显式调用 /plain hello：模型继续收到完整正文
        await engine.sendMessage({ sessionId: session.id, content: "/plain hello" });
        await waitForStatus(engine, session.id, "idle");
        expect(capturedBodies[1]).toContain("Explicitly Selected Skill: plain");
        expect(capturedBodies[1]).toContain("SKILL_BODY_TAG");

        // 3) 磁盘上的旧文件未被篡改
        expect(await fs.readFile(plainPath, "utf8")).toBe(plainRaw);
        expect(await fs.readFile(legacyPartialPath, "utf8")).toBe(legacyPartialRaw);
      } finally {
        warnSpy.mockRestore();
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("Issue #873: editAndResendMessage 保留、切换、取消独立 skillId 及边界处理", () => {
  it("仅编辑正文保留独立 skillId；支持显式切换/取消、删除原斜杠命令以及技能停用/删除后平滑降级", async () => {
    const skillDocs = new Map<string, string>([
      [
        "demo",
        "---\nname: demo\ndescription: Demo skill\n---\n# Demo\nSKILL_BODY_TAG"
      ],
      [
        "other",
        "---\nname: other\ndescription: Other skill\n---\n# Other\nOTHER_SKILL_BODY_TAG"
      ]
    ]);
    let availableSkills: SkillSummary[] = [
      {
        id: "demo",
        name: "demo",
        description: "Demo skill",
        path: "/skills/demo/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 20
      },
      {
        id: "other",
        name: "other",
        description: "Other skill",
        path: "/skills/other/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 20
      }
    ];

    const capturedBodies: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      capturedBodies.push(String(init?.body ?? ""));
      return makeGeminiSseResponse("reply");
    };

    const baseDriver = createInMemoryDriver();
    const driver: IHarnessDriver = {
      ...baseDriver,
      env: {
        ...baseDriver.env,
        listSkills: async () => availableSkills,
        readSkillFile: async (_wsRoot, relPath) => {
          const cleaned = relPath.replace(/^\/+/, "").replace(/^skills\//, "");
          const id = cleaned.split("/")[0] ?? "";
          return skillDocs.get(id) ?? null;
        }
      }
    };

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl, transientRetry: { maxRetries: 0 } }
    });
    await engine.updateSettings({
      providers: [
        {
          id: "prov-gem",
          type: "google-genai",
          name: "Mock Gemini",
          baseUrl: "https://mock.invalid/v1",
          apiKey: "test-key",
          enabled: true
        }
      ],
      models: [
        createBaseModelConfig({
          id: "gem-demo",
          provider: "google-genai",
          model: "demo",
          baseUrl: "https://mock.invalid/v1",
          apiKey: "test-key"
        })
      ],
      activeModelId: "gem-demo"
    });

    const session = await engine.createSession({ title: "Issue 873", modelId: "gem-demo" });

    // 先完成一轮普通消息
    await engine.sendMessage({ sessionId: session.id, content: "warmup" });
    await waitForStatus(engine, session.id, "idle");

    // 1) 通过独立 skillId 发送消息
    await engine.sendMessage({ sessionId: session.id, content: "test", skillId: "demo" });
    await waitForStatus(engine, session.id, "idle");
    const getLastUserEvent = async () => {
      const detail = await engine.getSessionDetail(session.id);
      const userEvents = detail.events.filter((e) => e.event.type === "message.user");
      const last = userEvents[userEvents.length - 1]!;
      return last.event.type === "message.user" ? last.event : null;
    };

    const origUser = await getLastUserEvent();
    expect(origUser?.skillId).toBe("demo");
    expect(capturedBodies.at(-1)).toContain("Explicitly Selected Skill: demo");
    expect(capturedBodies.at(-1)).toContain("SKILL_BODY_TAG");

    // 2) 仅编辑正文 -> 保留独立 skillId="demo"，新事件与模型收到的正文及技能一致
    await engine.editAndResendMessage({
      sessionId: session.id,
      messageId: origUser!.messageId,
      content: "test edited"
    });
    await waitForStatus(engine, session.id, "idle");
    const editedKeepUser = await getLastUserEvent();
    expect(editedKeepUser?.content).toBe("test edited");
    expect(editedKeepUser?.skillId).toBe("demo");
    expect(capturedBodies.at(-1)).toContain("test edited");
    expect(capturedBodies.at(-1)).toContain("Explicitly Selected Skill: demo");
    expect(capturedBodies.at(-1)).toContain("SKILL_BODY_TAG");

    // 3) 显式改选其他 Skill（通过参数 skillId="other"）
    await engine.editAndResendMessage({
      sessionId: session.id,
      messageId: editedKeepUser!.messageId,
      content: "switched to other",
      skillId: "other"
    });
    await waitForStatus(engine, session.id, "idle");
    const switchedUser = await getLastUserEvent();
    expect(switchedUser?.content).toBe("switched to other");
    expect(switchedUser?.skillId).toBe("other");
    expect(capturedBodies.at(-1)).toContain("switched to other");
    expect(capturedBodies.at(-1)).toContain("Explicitly Selected Skill: other");
    expect(capturedBodies.at(-1)).toContain("OTHER_SKILL_BODY_TAG");

    // 4) 显式取消 Skill（skillId: null）
    await engine.editAndResendMessage({
      sessionId: session.id,
      messageId: switchedUser!.messageId,
      content: "cleared skill",
      skillId: null
    });
    await waitForStatus(engine, session.id, "idle");
    const clearedUser = await getLastUserEvent();
    expect(clearedUser?.content).toBe("cleared skill");
    expect(clearedUser?.skillId).toBeUndefined();
    expect(capturedBodies.at(-1)).toContain("cleared skill");
    expect(capturedBodies.at(-1)).not.toContain("Explicitly Selected Skill:");

    // 5) 原消息通过正文斜杠命令 `/demo ...` 选择，编辑删去 `/demo` 后不残留 skillId
    await engine.sendMessage({ sessionId: session.id, content: "/demo slash original" });
    await waitForStatus(engine, session.id, "idle");
    const slashOrigUser = await getLastUserEvent();
    expect(slashOrigUser?.skillId).toBe("demo");

    await engine.editAndResendMessage({
      sessionId: session.id,
      messageId: slashOrigUser!.messageId,
      content: "slash removed"
    });
    await waitForStatus(engine, session.id, "idle");
    const slashRemovedUser = await getLastUserEvent();
    expect(slashRemovedUser?.content).toBe("slash removed");
    expect(slashRemovedUser?.skillId).toBeUndefined();
    expect(capturedBodies.at(-1)).toContain("slash removed");
    expect(capturedBodies.at(-1)).not.toContain("Explicitly Selected Skill:");

    // 6) 原消息通过独立参数选择 `demo`，但编辑时正文改写为 `/other ...` -> 切换为 `other`
    await engine.sendMessage({ sessionId: session.id, content: "independent demo", skillId: "demo" });
    await waitForStatus(engine, session.id, "idle");
    const indepUser = await getLastUserEvent();
    expect(indepUser?.skillId).toBe("demo");

    await engine.editAndResendMessage({
      sessionId: session.id,
      messageId: indepUser!.messageId,
      content: "/other slash override"
    });
    await waitForStatus(engine, session.id, "idle");
    const slashOverrideUser = await getLastUserEvent();
    expect(slashOverrideUser?.skillId).toBe("other");
    expect(capturedBodies.at(-1)).toContain("OTHER_SKILL_BODY_TAG");

    // 7) 独立选择的技能被禁用后编辑正文 -> 平滑降级无 skillId；显式传入已禁用技能则抛错
    await engine.sendMessage({ sessionId: session.id, content: "before disable", skillId: "demo" });
    await waitForStatus(engine, session.id, "idle");
    const beforeDisableUser = await getLastUserEvent();
    await engine.toggleSkill("demo", false);

    await expect(
      engine.editAndResendMessage({
        sessionId: session.id,
        messageId: beforeDisableUser!.messageId,
        content: "explicit disabled",
        skillId: "demo"
      })
    ).rejects.toThrow(/未启用/);

    await engine.editAndResendMessage({
      sessionId: session.id,
      messageId: beforeDisableUser!.messageId,
      content: "after disable"
    });
    await waitForStatus(engine, session.id, "idle");
    const afterDisableUser = await getLastUserEvent();
    expect(afterDisableUser?.content).toBe("after disable");
    expect(afterDisableUser?.skillId).toBeUndefined();
    expect(capturedBodies.at(-1)).toContain("after disable");
    expect(capturedBodies.at(-1)).not.toContain("Explicitly Selected Skill:");

    // 8) 独立选择的技能被删除后编辑正文 -> 平滑降级无 skillId
    await engine.toggleSkill("demo", true);
    await engine.sendMessage({ sessionId: session.id, content: "before delete", skillId: "demo" });
    await waitForStatus(engine, session.id, "idle");
    const beforeDeleteUser = await getLastUserEvent();
    availableSkills = availableSkills.filter((s) => s.id !== "demo");
    skillDocs.delete("demo");

    await engine.editAndResendMessage({
      sessionId: session.id,
      messageId: beforeDeleteUser!.messageId,
      content: "after delete"
    });
    await waitForStatus(engine, session.id, "idle");
    const afterDeleteUser = await getLastUserEvent();
    expect(afterDeleteUser?.content).toBe("after delete");
    expect(afterDeleteUser?.skillId).toBeUndefined();
    expect(capturedBodies.at(-1)).toContain("after delete");
    expect(capturedBodies.at(-1)).not.toContain("Explicitly Selected Skill:");
  });
});

describe("Issue #874: 自动权限评估纯本地计数不依赖外部分词表", () => {
  it("全局 fetch 模拟外部分词表永久挂起时，OpenAI 兼容分类器即时返回 allow 且不产生任何外部网络请求", async () => {
    const externalFetchCalls: string[] = [];
    const globalFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      externalFetchCalls.push(url);
      // 模拟无外网 / 外部分词表永久挂起
      return new Promise<Response>(() => {});
    });

    try {
      const modelFetchCalls: string[] = [];
      const fetchImpl: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        modelFetchCalls.push(url);
        return makeOpenAiSseResponse('{"decision":"allow","reason":"ok"}');
      };

      const classifierModel = createChatModel(
        createBaseModelConfig({
          provider: "openai",
          model: "alias",
          baseUrl: "https://mock.invalid/v1",
          apiKey: "test-key",
          temperature: 0,
          maxOutputTokens: 256
        }),
        { fetchImpl, transientRetry: { maxRetries: 0 } }
      );

      const startedAt = Date.now();
      const result = await evaluateAutoToolPermission({
        toolName: "demo__lookup",
        args: {},
        classifierModel,
        timeoutMs: 2_000
      });
      const elapsedMs = Date.now() - startedAt;

      expect(result).toEqual({
        decision: "allow",
        source: "llm_classifier",
        reason: "ok"
      });
      expect(elapsedMs).toBeLessThan(1_500);
      expect(modelFetchCalls).toEqual(["https://mock.invalid/v1/chat/completions"]);
      expect(externalFetchCalls).toEqual([]);
    } finally {
      globalFetchSpy.mockRestore();
    }
  });

  it("保留真实模型超时、异常与无效分类时的保守人工确认逻辑", async () => {
    const globalFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("Unexpected external network access");
    });

    try {
      // 1) 真实模型超时 -> ask / classifier_fallback
      const slowModel = createChatModel(
        createBaseModelConfig({
          provider: "openai",
          model: "alias",
          baseUrl: "https://mock.invalid/v1",
          apiKey: "test-key"
        }),
        {
          transientRetry: { maxRetries: 0 },
          fetchImpl: (_input, init) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                "abort",
                () => reject(new Error("aborted by timeout")),
                { once: true }
              );
            })
        }
      );
      const timeoutRes = await evaluateAutoToolPermission({
        toolName: "demo__lookup",
        args: {},
        classifierModel: slowModel,
        timeoutMs: 500
      });
      expect(timeoutRes.decision).toBe("ask");
      expect(timeoutRes.source).toBe("classifier_fallback");
      expect(timeoutRes.reason).toContain("超时");

      // 2) 模型返回异常 -> ask / classifier_fallback
      const errorModel = createChatModel(
        createBaseModelConfig({
          provider: "openai",
          model: "alias",
          baseUrl: "https://mock.invalid/v1",
          apiKey: "test-key"
        }),
        {
          transientRetry: { maxRetries: 0 },
          fetchImpl: async () => new Response("server down", { status: 500 })
        }
      );
      const errorRes = await evaluateAutoToolPermission({
        toolName: "demo__lookup",
        args: {},
        classifierModel: errorModel,
        timeoutMs: 1_500
      });
      expect(errorRes.decision).toBe("ask");
      expect(errorRes.source).toBe("classifier_fallback");

      // 3) 模型返回无效 JSON -> ask / classifier_fallback
      const invalidJsonModel = createChatModel(
        createBaseModelConfig({
          provider: "openai",
          model: "alias",
          baseUrl: "https://mock.invalid/v1",
          apiKey: "test-key"
        }),
        {
          transientRetry: { maxRetries: 0 },
          fetchImpl: async () => makeOpenAiSseResponse("not valid json")
        }
      );
      const invalidRes = await evaluateAutoToolPermission({
        toolName: "demo__lookup",
        args: {},
        classifierModel: invalidJsonModel,
        timeoutMs: 1_500
      });
      expect(invalidRes.decision).toBe("ask");
      expect(invalidRes.source).toBe("classifier_fallback");
      expect(invalidRes.reason).toContain("格式异常");
    } finally {
      globalFetchSpy.mockRestore();
    }
  });
});
