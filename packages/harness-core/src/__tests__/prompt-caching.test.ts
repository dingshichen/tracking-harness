import crypto from "node:crypto";
import http from "node:http";
import { describe, expect, it } from "vitest";
import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import type { IHarnessDriver, MemoryFileSummary, SkillSummary } from "@tracking-harness/protocol";
import {
  buildOpenAIPromptCacheKey,
  createChatModel,
  estimateMessageTokens,
  estimateMessagesTokens,
  HarnessEngine,
  isOfficialOpenAIEndpoint
} from "../index.js";
import { createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

/**
 * LLM 提示词缓存稳定性、Anthropic 显式断点、多模态 Token 估算与 OpenAI 缓存键回归测试。
 * @author ding.shichen
 */

interface CapturedAnthropicPayload {
  system?: unknown;
  tools?: unknown;
  messages?: unknown[];
  cache_control?: unknown;
}

function makeAnthropicSseResponse(blocks: Array<Record<string, unknown>>): Response {
  const events: string[] = [];
  events.push(
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: `msg_${crypto.randomBytes(4).toString("hex")}`,
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 4000,
          output_tokens: 1
        }
      }
    })}\n\n`
  );

  let hasToolUse = false;
  blocks.forEach((blk, index) => {
    if (blk.type === "text") {
      events.push(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index,
          content_block: { type: "text", text: "" }
        })}\n\n`
      );
      events.push(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index,
          delta: { type: "text_delta", text: blk.text }
        })}\n\n`
      );
      events.push(
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index })}\n\n`
      );
    } else if (blk.type === "tool_use") {
      hasToolUse = true;
      events.push(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: blk.id, name: blk.name, input: {} }
        })}\n\n`
      );
      events.push(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(blk.input ?? {}) }
        })}\n\n`
      );
      events.push(
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index })}\n\n`
      );
    }
  });

  events.push(
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: hasToolUse ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: 24 }
    })}\n\n`
  );
  events.push(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);

  const bodyText = events.join("");
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(bodyText));
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" }
  });
}

function countAnthropicCacheBreakpoints(payload: CapturedAnthropicPayload): {
  topLevel: number;
  system: number;
  tools: number;
  messages: number;
  total: number;
} {
  const topLevel = payload.cache_control ? 1 : 0;
  let system = 0;
  if (Array.isArray(payload.system)) {
    for (const blk of payload.system) {
      if (blk && typeof blk === "object" && "cache_control" in blk && blk.cache_control) {
        system += 1;
      }
    }
  }
  let tools = 0;
  if (Array.isArray(payload.tools)) {
    for (const tool of payload.tools) {
      if (tool && typeof tool === "object" && "cache_control" in tool && tool.cache_control) {
        tools += 1;
      }
    }
  }
  let messages = 0;
  if (Array.isArray(payload.messages)) {
    for (const msg of payload.messages) {
      if (!msg || typeof msg !== "object") continue;
      const content = (msg as { content?: unknown }).content;
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part && typeof part === "object" && "cache_control" in part && part.cache_control) {
            messages += 1;
          }
        }
      }
    }
  }
  return {
    topLevel,
    system,
    tools,
    messages,
    total: topLevel + system + tools + messages
  };
}

function sha256Json(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex");
}

function createDriverWithSkillsAndMemory(): IHarnessDriver & { files: Map<string, string> } {
  const base = createInMemoryDriver();
  base.files.set("/src/app.ts", "export const appVersion = 1;\n");
  base.files.set("/src/auth.ts", "export function login() { return true; }\n");

  const skillDocs = new Map<string, string>([
    [
      "alpha-skill",
      "---\nname: alpha-skill\ndescription: Alpha test skill\n---\n# Alpha Skill\nFollow alpha rules."
    ]
  ]);
  const memoryDocs = new Map<string, string>([
    ["/memories/AGENTS.md", "MEMORY_RULE_STABLE_CACHE_TEST: Always preserve prompt prefix."]
  ]);
  const skills: SkillSummary[] = [
    {
      id: "alpha-skill",
      name: "alpha-skill",
      description: "Alpha test skill",
      path: "/skills/alpha-skill/SKILL.md",
      scope: "project",
      enabled: true,
      tokensEstimate: 32
    }
  ];
  const memories: MemoryFileSummary[] = [
    {
      path: "/memories/AGENTS.md",
      title: "Project AGENTS.md",
      scope: "project",
      enabled: true,
      tokensEstimate: 24
    }
  ];

  return {
    ...base,
    env: {
      ...base.env,
      listSkills: async () => skills,
      readSkillFile: async (_wsRoot, relPath) => {
        const clean = relPath.replace(/^\/+/, "").replace(/^skills\//, "");
        if (clean === "alpha-skill/SKILL.md") return skillDocs.get("alpha-skill") ?? null;
        return null;
      },
      listMemoryFiles: async () => memories,
      readMemoryFile: async (_wsRoot, memPath) => memoryDocs.get(memPath) ?? null
    }
  };
}

async function configureAnthropicModel(engine: HarnessEngine): Promise<void> {
  await engine.updateSettings({
    activeModelId: "prov-anth::claude-sonnet-4-6",
    providers: [
      {
        id: "prov-anth",
        name: "Anthropic Wire Mock",
        type: "anthropic",
        apiKey: "sk-ant-test-key",
        baseUrl: "https://mock-anthropic.local",
        enabled: true
      }
    ],
    models: [
      {
        id: "prov-anth::claude-sonnet-4-6",
        providerId: "prov-anth",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
        enabled: true,
        supportsVision: true,
        supportsReasoning: false,
        reasoningEffort: "off",
        contextWindowTokens: 200_000,
        maxOutputTokens: 8_192,
        temperature: 0,
        fallbackModels: []
      }
    ]
  });
}

describe("LLM prompt caching stability, Anthropic breakpoints, multimodal token estimation & OpenAI cache keys", () => {
  it("keeps system & tools byte-identical across todo drift, parallel tool calls, and /skill turns, while setting Anthropic message breakpoints within the 4-block limit", async () => {
    const driver = createDriverWithSkillsAndMemory();
    const capturedPayloads: CapturedAnthropicPayload[] = [];

    const scriptedSteps: Array<Array<Record<string, unknown>>> = [
      // Turn 1 Step 1: write_todos
      [
        {
          type: "tool_use",
          id: "toolu_todo_1",
          name: "write_todos",
          input: {
            todos: [
              { content: "读取代码文件", status: "in_progress" },
              { content: "汇总结论", status: "pending" }
            ]
          }
        }
      ],
      // Turn 1 Step 2: 并行两次只读工具调用（验证多个 tool_result 在末尾合并且仅末块带 cache_control）
      [
        { type: "tool_use", id: "toolu_read_1", name: "read_file", input: { file_path: "/README.md" } },
        { type: "tool_use", id: "toolu_read_2", name: "read_file", input: { file_path: "/src/app.ts" } }
      ],
      // Turn 1 Step 3: 再次 read_file（触发 todo drift reminder）
      [{ type: "tool_use", id: "toolu_read_3", name: "read_file", input: { file_path: "/src/auth.ts" } }],
      // Turn 1 Step 4: 应已收到 [Live Execution Plan Sync Reminder]，直接结束本轮
      [{ type: "text", text: "第一轮分析完成。" }],
      // Turn 2（显式调用 /alpha-skill）：system 必须保持 100% 一致，技能正文在 HumanMessage 中
      [{ type: "text", text: "已按 alpha-skill 规则完成第二轮。" }],
      // Turn 3（普通对话）：system 依然 100% 一致
      [{ type: "text", text: "第三轮完成。" }]
    ];
    let stepIdx = 0;

    const mockFetch: typeof fetch = async (_url, init) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as CapturedAnthropicPayload;
      capturedPayloads.push(payload);
      const blocks = scriptedSteps[stepIdx] ?? [{ type: "text", text: "done" }];
      stepIdx += 1;
      return makeAnthropicSseResponse(blocks);
    };

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl: mockFetch }
    });
    await configureAnthropicModel(engine);

    const session = await engine.createSession({ permissionMode: "bypass_permissions" });
    await engine.sendMessage({ sessionId: session.id, content: "帮我检查项目核心代码" });
    await waitForStatus(engine, session.id, "idle");

    await engine.sendMessage({ sessionId: session.id, content: "/alpha-skill 检查规范" });
    await waitForStatus(engine, session.id, "idle");

    await engine.sendMessage({ sessionId: session.id, content: "继续说明下一步" });
    await waitForStatus(engine, session.id, "idle");

    expect(capturedPayloads).toHaveLength(6);

    const baseSystemHash = sha256Json(capturedPayloads[0]!.system);
    const baseToolsHash = sha256Json(capturedPayloads[0]!.tools);

    for (let i = 0; i < capturedPayloads.length; i += 1) {
      const payload = capturedPayloads[i]!;
      // 跨全部 6 次请求（含 todo drift 与显式 /skill 回合），system 与 tools 必须 100% 字节一致
      expect(sha256Json(payload.system)).toBe(baseSystemHash);
      expect(sha256Json(payload.tools)).toBe(baseToolsHash);

      const bp = countAnthropicCacheBreakpoints(payload);
      expect(bp.topLevel).toBe(1);
      expect(bp.system).toBeGreaterThanOrEqual(1);
      expect(bp.messages).toBe(1);
      // 含顶层自动缓存 + system + memory + messages 末块，总断点数绝不可超过 Anthropic 上限 4
      expect(bp.total).toBeLessThanOrEqual(4);
    }

    // 并行工具返回（第 3 次请求）必须合并为同一条 user 消息，包含 2 个 tool_result，且仅最后一个带 cache_control
    const parallelStepMsgs = capturedPayloads[2]!.messages as Array<{
      role: string;
      content: Array<{ type: string; tool_use_id?: string; cache_control?: unknown }>;
    }>;
    const lastParallelMsg = parallelStepMsgs[parallelStepMsgs.length - 1]!;
    expect(lastParallelMsg.role).toBe("user");
    expect(lastParallelMsg.content.filter((c) => c.type === "tool_result")).toHaveLength(2);
    expect(lastParallelMsg.content[0]?.cache_control).toBeUndefined();
    expect(lastParallelMsg.content[1]?.cache_control).toEqual({ type: "ephemeral" });

    // 第 4 次请求：todo drift 提醒必须落在尾消息 tool_result 中，且不出现在 system 中
    expect(JSON.stringify(capturedPayloads[3]!.system)).not.toContain("[Live Execution Plan Sync Reminder]");
    const step4Msgs = capturedPayloads[3]!.messages as Array<{ content: unknown }>;
    expect(JSON.stringify(step4Msgs[step4Msgs.length - 1])).toContain("[Live Execution Plan Sync Reminder]");

    // 第 5 次请求（/alpha-skill 回合）：技能正文落在 HumanMessage 中，不破坏 system 前缀
    expect(JSON.stringify(capturedPayloads[4]!.system)).not.toContain("[Explicitly Selected Skill:");
    const turn2Msgs = capturedPayloads[4]!.messages as Array<{ content: unknown }>;
    expect(JSON.stringify(turn2Msgs[turn2Msgs.length - 1])).toContain("[Explicitly Selected Skill: alpha-skill]");
    expect(JSON.stringify(turn2Msgs[turn2Msgs.length - 1])).toContain("Follow alpha rules.");
  }, 20_000);

  it("keeps explore & plan subagent system prompts byte-identical across steps and attaches explicit Anthropic cache breakpoints", async () => {
    const driver = createDriverWithSkillsAndMemory();
    const explorePayloads: CapturedAnthropicPayload[] = [];
    const planPayloads: CapturedAnthropicPayload[] = [];

    let rootTurn = 0;
    let exploreStep = 0;
    let planStep = 0;

    const mockFetch: typeof fetch = async (_url, init) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as CapturedAnthropicPayload;
      const sysJson = JSON.stringify(payload.system ?? "");

      if (sysJson.includes("strictly read-only codebase exploration subagent")) {
        explorePayloads.push(payload);
        exploreStep += 1;
        if (exploreStep === 1) {
          return makeAnthropicSseResponse([
            { type: "tool_use", id: "exp_1", name: "ls", input: { path: "/" } }
          ]);
        }
        if (exploreStep === 2) {
          return makeAnthropicSseResponse([
            { type: "tool_use", id: "exp_2", name: "read_file", input: { file_path: "/src/app.ts" } }
          ]);
        }
        return makeAnthropicSseResponse([{ type: "text", text: "探索结论：入口在 /src/app.ts。" }]);
      }

      if (sysJson.includes("strictly read-only planning research subagent")) {
        planPayloads.push(payload);
        planStep += 1;
        if (planStep === 1) {
          return makeAnthropicSseResponse([
            { type: "tool_use", id: "pln_1", name: "ls", input: { path: "/src" } }
          ]);
        }
        if (planStep === 2) {
          return makeAnthropicSseResponse([
            { type: "tool_use", id: "pln_2", name: "read_file", input: { file_path: "/src/auth.ts" } }
          ]);
        }
        return makeAnthropicSseResponse([{ type: "text", text: "调研结论：认证入口在 /src/auth.ts。" }]);
      }

      rootTurn += 1;
      if (rootTurn === 1) {
        return makeAnthropicSseResponse([
          {
            type: "tool_use",
            id: "root_task_explore",
            name: "task",
            input: { subagent_type: "explore", description: "探索核心源码" }
          }
        ]);
      }
      if (rootTurn === 2) {
        return makeAnthropicSseResponse([{ type: "text", text: "探索完成。" }]);
      }
      if (rootTurn === 3) {
        return makeAnthropicSseResponse([
          {
            type: "tool_use",
            id: "root_task_plan",
            name: "task",
            input: { subagent_type: "plan", description: "为认证改造做规划调研" }
          }
        ]);
      }
      return makeAnthropicSseResponse([{ type: "text", text: "规划调研完成。" }]);
    };

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl: mockFetch }
    });
    await configureAnthropicModel(engine);

    const sExplore = await engine.createSession({ permissionMode: "auto" });
    await engine.sendMessage({ sessionId: sExplore.id, content: "帮我探索源码" });
    await waitForStatus(engine, sExplore.id, "idle");

    const sPlan = await engine.createSession({ permissionMode: "plan" });
    await engine.sendMessage({ sessionId: sPlan.id, content: "帮我调研认证模块并规划" });
    await waitForStatus(engine, sPlan.id, "idle");

    expect(explorePayloads).toHaveLength(3);
    expect(planPayloads).toHaveLength(3);

    for (const group of [explorePayloads, planPayloads]) {
      const sysHash0 = sha256Json(group[0]!.system);
      const toolsHash0 = sha256Json(group[0]!.tools);
      for (const payload of group) {
        expect(sha256Json(payload.system)).toBe(sysHash0);
        expect(sha256Json(payload.tools)).toBe(toolsHash0);
        expect(JSON.stringify(payload.system)).not.toContain("Read-only tool calls remaining");
        const bp = countAnthropicCacheBreakpoints(payload);
        expect(bp.topLevel).toBe(1);
        expect(bp.system).toBe(1);
        expect(bp.messages).toBe(1);
        expect(bp.total).toBeLessThanOrEqual(4);
      }
    }
  }, 20_000);

  it("enables Anthropic automatic + explicit system & message cache breakpoints on Super-agent Router", async () => {
    const driver = createDriverWithSkillsAndMemory();
    const routerPayloads: CapturedAnthropicPayload[] = [];

    const callbackServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => callbackServer.listen(0, "127.0.0.1", resolve));
    const cbPort = (callbackServer.address() as { port: number }).port;

    const mockFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.includes("mock-anthropic.local")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as CapturedAnthropicPayload & {
          stream?: boolean;
        };
        routerPayloads.push(parsed);
        if (parsed.stream) {
          return makeAnthropicSseResponse([{ type: "text", text: "Router 已静默评估完成。" }]);
        }
        return new Response(
          JSON.stringify({
            id: `msg_rtr_${routerPayloads.length}`,
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Router 已静默评估完成。" }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: {
              input_tokens: 100,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 4000,
              output_tokens: 20
            }
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    };

    try {
      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: { fetchImpl: mockFetch },
        webToolsFetchImpl: mockFetch
      });
      await configureAnthropicModel(engine);

      const host = engine.getSuperagentHost();
      const callback = {
        baseUrl: `http://127.0.0.1:${cbPort}`,
        token: "tok-cb",
        botId: "bot-cache-1",
        botName: "CacheBot",
        botInstructions: "你是一个严格关注提示词缓存命中的助手。",
        botMemory: "用户偏好简洁中文回复。"
      };

      const waitForRouterIdle = async (expectedCalls: number) => {
        for (let i = 0; i < 120; i += 1) {
          if (routerPayloads.length >= expectedCalls && host.getActiveCount() === 0) return;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(
          `Timed out waiting for router calls >= ${expectedCalls} (got ${routerPayloads.length})`
        );
      };

      await host.deliverToRouter({
        botId: "bot-cache-1",
        sessionId: "sa-router",
        messageId: "cand-1",
        mode: "steer",
        text: "候选消息 1：你好",
        callback,
        modelId: "prov-anth::claude-sonnet-4-6"
      });
      await waitForRouterIdle(1);

      await host.deliverToRouter({
        botId: "bot-cache-1",
        sessionId: "sa-router",
        messageId: "cand-2",
        mode: "steer",
        text: "候选消息 2：继续",
        callback,
        modelId: "prov-anth::claude-sonnet-4-6"
      });
      await waitForRouterIdle(2);

      expect(routerPayloads).toHaveLength(2);
      expect(sha256Json(routerPayloads[1]!.system)).toBe(sha256Json(routerPayloads[0]!.system));
      expect(sha256Json(routerPayloads[1]!.tools)).toBe(sha256Json(routerPayloads[0]!.tools));
      expect(routerPayloads[0]!.messages).toHaveLength(1);
      expect(routerPayloads[1]!.messages).toHaveLength(3);

      for (const payload of routerPayloads) {
        const bp = countAnthropicCacheBreakpoints(payload);
        expect(bp.topLevel).toBe(1);
        expect(bp.system).toBe(1);
        expect(bp.messages).toBe(1);
        expect(bp.total).toBe(3);
      }
    } finally {
      await new Promise<void>((resolve) => callbackServer.close(() => resolve()));
    }
  }, 20_000);

  it("estimates multimodal base64 image/PDF messages realistically without triggering premature auto-compaction", () => {
    // 1MB PNG base64 字符串长度约 1.36M 字符，过去按 JSON.stringify/3.4 会估出 ~400,000 tokens
    const bigBase64 = "A".repeat(1_360_000);
    const messages: BaseMessage[] = [
      new HumanMessage({
        content: [
          { type: "text", text: "请分析这张界面截图" },
          { type: "image_url", image_url: { url: `data:image/png;base64,${bigBase64}` } }
        ]
      }),
      new HumanMessage({
        content: [
          { type: "text", text: "附带 PDF 规格文档" },
          { type: "file", mimeType: "application/pdf", data: bigBase64 }
        ]
      }),
      new AIMessage({
        content: [
          {
            type: "thinking",
            thinking: "正在查看截图布局",
            signature: "S".repeat(50_000)
          },
          { type: "text", text: "截图中的按钮对齐正常。" }
        ]
      })
    ];

    const imgTokens = estimateMessageTokens(messages[0]!);
    const pdfTokens = estimateMessageTokens(messages[1]!);
    const thinkingTokens = estimateMessageTokens(messages[2]!);
    const total = estimateMessagesTokens(messages);

    expect(imgTokens).toBeGreaterThan(1000);
    expect(imgTokens).toBeLessThan(2500);
    expect(pdfTokens).toBeGreaterThan(1000);
    expect(pdfTokens).toBeLessThan(2500);
    expect(thinkingTokens).toBeLessThan(200);
    expect(total).toBeLessThan(6000);
  });

  it("sends prompt_cache_key only to official OpenAI endpoints and omits it for third-party OpenAI-compatible gateways", async () => {
    expect(isOfficialOpenAIEndpoint(undefined)).toBe(true);
    expect(isOfficialOpenAIEndpoint("")).toBe(true);
    expect(isOfficialOpenAIEndpoint("https://api.openai.com/v1")).toBe(true);
    expect(isOfficialOpenAIEndpoint("https://custom-proxy.example.com/v1")).toBe(false);
    expect(isOfficialOpenAIEndpoint("http://127.0.0.1:17721/llm/openai/m1")).toBe(false);
    expect(buildOpenAIPromptCacheKey("sess_12345")).toBe("th:sess_12345");

    const capturedBodies: Record<string, unknown>[] = [];
    const mockOpenAIFetch: typeof fetch = async (_url, init) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion",
          created: 1700000000,
          model: "gpt-4o",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop"
            }
          ],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const officialModel = createChatModel(
      {
        id: "m-official",
        providerId: "p-official",
        provider: "openai",
        model: "gpt-4o",
        label: "Official GPT-4o",
        apiKey: "sk-test-official",
        enabled: true,
        supportsVision: true,
        reasoningEffort: "off",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4096,
        temperature: 0,
        fallbackModels: []
      },
      {
        fetchImpl: mockOpenAIFetch,
        promptCacheKey: "th:sess-official-1"
      }
    );
    (officialModel as unknown as { streaming?: boolean }).streaming = false;
    await officialModel.invoke([new HumanMessage("hello")]);

    const thirdPartyModel = createChatModel(
      {
        id: "m-third",
        providerId: "p-third",
        provider: "openai",
        model: "gpt-4o",
        label: "Third-party Proxy",
        baseUrl: "https://custom-glm.example.com/v1",
        apiKey: "sk-test-third",
        enabled: true,
        supportsVision: true,
        reasoningEffort: "off",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4096,
        temperature: 0,
        fallbackModels: []
      },
      {
        fetchImpl: mockOpenAIFetch,
        promptCacheKey: "th:sess-third-1"
      }
    );
    (thirdPartyModel as unknown as { streaming?: boolean }).streaming = false;
    await thirdPartyModel.invoke([new HumanMessage("hello")]);

    expect(capturedBodies).toHaveLength(2);
    expect(capturedBodies[0]?.prompt_cache_key).toBe("th:sess-official-1");
    expect(capturedBodies[1]?.prompt_cache_key).toBeUndefined();
  });
});
