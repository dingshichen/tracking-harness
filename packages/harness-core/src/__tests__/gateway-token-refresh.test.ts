import { describe, expect, it, vi } from "vitest";
import { HumanMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import type {
  EditFileResult,
  EnvironmentInfo,
  EnvironmentPreset,
  HarnessEventEnvelope,
  HarnessSettings,
  IEnvMetadataDriver,
  IEventLogStore,
  IFileSystemDriver,
  IHarnessDriver,
  IKeyValueStore,
  IRoutineRepository,
  ISessionGroupRepository,
  ISessionRepository,
  ISettingsRepository,
  IShellDriver,
  ManagedRuntimeContext,
  MemoryFileSummary,
  RoutineDefinition,
  SessionGroup,
  SessionStatus,
  SessionSummary,
  SkillSummary,
  StoreEntryRecord,
  WriteFileResult
} from "@tracking-harness/protocol";
import {
  createAutoRefreshingTokenResolver,
  createChatModel,
  createResilientGatewayFetch,
  createWebToolsMiddleware,
  decodeJwtTimeBoundsMs,
  DeterministicMockChatModel,
  extractTextContent,
  SteeringMailbox,
  SuperagentAgentHost
} from "../index.js";

/**
 * 短期 LLM 网关执行令牌（llmToken）自动续期与 401 自愈回归测试：
 * 覆盖 JWT 临期判断、并发单飞续期、resilient fetch 动态头注入与 401 透明重放、
 * OpenAI Responses / Anthropic / Google Gemini 模型动态续期、联网工具与 Superagent 宿主续期。
 *
 * @author ding.shichen
 */

function makeFakeJwt(iatSec: number, expSec: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ iat: iatSec, exp: expSec, sub: "u_1", purpose: "llm_gateway" })
  ).toString("base64url");
  return `${header}.${payload}.sig_${expSec}`;
}

function createFakeDriver(): IHarnessDriver {
  let rootPath = "/workspace";
  const fs: IFileSystemDriver = {
    id: "fake-fs",
    getRootPath: () => rootPath,
    setRootPath: async (p) => {
      rootPath = p;
    },
    lsInfo: async () => [],
    read: async () => "",
    readRaw: async () => ({
      content: [],
      createdAt: new Date().toISOString(),
      modifiedAt: new Date().toISOString()
    }),
    write: async (filePath): Promise<WriteFileResult> => ({ path: filePath }),
    edit: async (filePath): Promise<EditFileResult> => ({ path: filePath, occurrences: 0 }),
    globInfo: async () => [],
    grepRaw: async () => [],
    exists: async () => false,
    delete: async (filePath): Promise<WriteFileResult> => ({ path: filePath }),
    tree: async () => []
  };
  const shell: IShellDriver = {
    id: "fake-shell",
    execute: async () => ({ output: "", exitCode: 0, truncated: false })
  };
  const kvStore: IKeyValueStore = {
    get: async () => null,
    put: async () => {},
    delete: async () => {},
    list: async (): Promise<StoreEntryRecord[]> => []
  };
  const sessions: ISessionRepository = {
    create: async (s) => s,
    get: async () => null,
    list: async () => [],
    update: async (_id, patch) => ({ id: "s", ...patch }) as SessionSummary,
    delete: async () => true,
    setStatus: async (_id, status: SessionStatus) => ({ id: "s", status }) as SessionSummary
  };
  const sessionGroups: ISessionGroupRepository = {
    list: async (): Promise<SessionGroup[]> => [],
    get: async () => null,
    create: async (g) => g,
    rename: async (_id, name) => ({ id: "g", name }) as SessionGroup,
    update: async (_id, patch) => ({ id: "g", ...patch }) as SessionGroup,
    delete: async () => true
  };
  const events: IEventLogStore = {
    append: async (sessionId, runId, event) =>
      ({
        seq: 1,
        sessionId,
        runId,
        timestamp: new Date().toISOString(),
        event
      }) as HarnessEventEnvelope,
    readAfter: async () => [],
    truncateAfter: async () => ({ deletedCount: 0, nextSeqBase: 0 }),
    subscribe: () => () => {}
  };
  const routines: IRoutineRepository = {
    list: async (): Promise<RoutineDefinition[]> => [],
    get: async () => null,
    upsert: async (r) => r,
    delete: async () => true
  };
  const settings: ISettingsRepository = {
    get: async (): Promise<HarnessSettings | null> => null,
    save: async (s) => s,
    listPresets: async (): Promise<EnvironmentPreset[]> => [],
    savePreset: async (p) => p,
    deletePreset: async () => false
  };
  const env: IEnvMetadataDriver = {
    getEnvironmentInfo: async (activeRoot): Promise<EnvironmentInfo> => ({
      hostLabel: "test",
      mode: "sandbox",
      platform: "test",
      workspaceRoots: [activeRoot],
      activeRoot,
      gitBranch: "main",
      vncAvailable: false
    }),
    listSkills: async (): Promise<SkillSummary[]> => [],
    listMemoryFiles: async (): Promise<MemoryFileSummary[]> => []
  };
  return {
    mode: "sandbox",
    fs,
    shell,
    persistence: {
      checkpointer: new MemorySaver(),
      kvStore,
      sessions,
      sessionGroups,
      events,
      routines,
      settings,
      close: async () => {}
    },
    env,
    close: async () => {}
  };
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

describe("gateway token auto-refresh & 401 self-healing", () => {
  it("decodes JWT bounds, proactively refreshes near expiry with single-flight dedup, and degrades on transient refresh error", async () => {
    let nowMs = 1_700_000_000_000;
    const iatSec = Math.floor(nowMs / 1000);
    let currentToken = makeFakeJwt(iatSec, iatSec + 900);
    let currentExpiresAt = new Date((iatSec + 900) * 1000).toISOString();

    const bounds = decodeJwtTimeBoundsMs(currentToken);
    expect(bounds.iatMs).toBe(iatSec * 1000);
    expect(bounds.expMs).toBe((iatSec + 900) * 1000);

    let refreshCount = 0;
    let shouldFailRefresh = false;
    const resolver = createAutoRefreshingTokenResolver({
      getCurrent: () => ({ token: currentToken, tokenExpiresAt: currentExpiresAt }),
      refresh: async () => {
        refreshCount += 1;
        await new Promise((r) => setTimeout(r, 15));
        if (shouldFailRefresh) {
          throw new Error("temporary network error");
        }
        const nextIat = Math.floor(nowMs / 1000);
        return {
          llmToken: makeFakeJwt(nextIat, nextIat + 900),
          tokenExpiresAt: new Date((nextIat + 900) * 1000).toISOString()
        };
      },
      onRefreshed: (next) => {
        currentToken = next.llmToken;
        if (next.tokenExpiresAt) currentExpiresAt = next.tokenExpiresAt;
      },
      now: () => nowMs
    });

    // 1. 尚余 15 分钟：不触发续期
    expect(await resolver()).toBe(currentToken);
    expect(refreshCount).toBe(0);

    // 2. 前进至第 13 分钟（剩余 120s <= 180s）：并发 3 次调用只触发 1 次单飞续期
    nowMs += 780_000;
    const prevToken = currentToken;
    const [t1, t2, t3] = await Promise.all([resolver(), resolver(), resolver()]);
    expect(refreshCount).toBe(1);
    expect(t1).not.toBe(prevToken);
    expect(t1).toBe(t2);
    expect(t2).toBe(t3);
    expect(currentToken).toBe(t1);

    // 3. 临期续期遇到临时失败但原令牌仍有 > 5s 余量：降级返回原令牌不打断执行
    nowMs += 780_000;
    shouldFailRefresh = true;
    const degraded = await resolver();
    expect(refreshCount).toBe(2);
    expect(degraded).toBe(currentToken);

    // 4. forceRefresh 失败时返回 undefined，交由上层保留原 401 诊断
    expect(await resolver({ forceRefresh: true })).toBeUndefined();
    expect(refreshCount).toBe(3);
  });

  it("injects fresh tokens in resilient gateway fetch and replays once on 401 INVALID_LLM_TOKEN without retrying upstream 401", async () => {
    let tokenVersion = 1;
    let forceRefreshCalls = 0;
    const seenAuthHeaders: string[] = [];

    const mockFetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization") ?? "";
      seenAuthHeaders.push(auth);
      if (auth === "Bearer tok-v1") {
        return new Response(
          JSON.stringify({
            error: "Invalid or expired LLM gateway token.",
            code: "INVALID_LLM_TOKEN"
          }),
          { status: 401, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as unknown as typeof fetch;

    const gatewayFetch = createResilientGatewayFetch(mockFetch, {
      maxRetries: 0,
      resolveAuthToken: async (opts) => {
        if (opts?.forceRefresh) {
          forceRefreshCalls += 1;
          tokenVersion += 1;
        }
        return `tok-v${tokenVersion}`;
      }
    });

    const res = await gatewayFetch("http://control-plane:17721/llm/openai-responses/m_1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer stale-initial-token"
      },
      body: JSON.stringify({ model: "grok-4.7" })
    });

    expect(res.status).toBe(200);
    expect(forceRefreshCalls).toBe(1);
    expect(seenAuthHeaders).toEqual(["Bearer tok-v1", "Bearer tok-v2"]);

    // 上游自身鉴权 401（非中控 INVALID_LLM_TOKEN）不应误触发续期重放
    let upstreamRefreshCalls = 0;
    const upstream401Fetch = createResilientGatewayFetch(
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { message: "Incorrect API key provided" } }), {
            status: 401,
            headers: { "content-type": "application/json" }
          })
      ) as unknown as typeof fetch,
      {
        maxRetries: 0,
        resolveAuthToken: async (opts) => {
          if (opts?.forceRefresh) upstreamRefreshCalls += 1;
          return "tok-valid";
        }
      }
    );
    const upstreamRes = await upstream401Fetch("http://control-plane:17721/llm/openai/m_1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer tok-valid" },
      body: "{}"
    });
    expect(upstreamRes.status).toBe(401);
    expect(upstreamRefreshCalls).toBe(0);
  });

  it("refreshes expired gateway token seamlessly inside OpenAI Responses and Anthropic ChatModels mid-turn", async () => {
    let activeToken = "expired-tok-1";
    const seenOpenAiAuth: string[] = [];
    const mockOpenAiFetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization") ?? "";
      seenOpenAiAuth.push(auth);
      if (auth === "Bearer expired-tok-1") {
        return new Response(
          JSON.stringify({
            error: "Invalid or expired LLM gateway token.",
            code: "INVALID_LLM_TOKEN"
          }),
          { status: 401, headers: { "content-type": "application/json" } }
        );
      }
      const ssePayload = [
        `event: response.output_text.delta\ndata: ${JSON.stringify({
          type: "response.output_text.delta",
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          delta: "续期后调用成功"
        })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_1",
            object: "response",
            created_at: 1700000000,
            status: "completed",
            model: "grok-4.7",
            output: [
              {
                id: "msg_1",
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "续期后调用成功", annotations: [] }]
              }
            ],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
          }
        })}\n\n`
      ].join("");
      return new Response(ssePayload, {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      });
    }) as unknown as typeof fetch;

    const openaiModel = createChatModel(
      {
        id: "m_grok",
        provider: "openai-responses",
        model: "grok-4.7",
        label: "Grok 4.7",
        enabled: true,
        baseUrl: "http://control-plane:17721/llm/openai-responses/m_grok",
        apiKey: "expired-tok-1",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4096,
        temperature: 0.2,
        reasoningEffort: "off",
        fallbackModels: []
      },
      {
        gatewayRetry: true,
        fetchImpl: mockOpenAiFetch,
        resolveGatewayToken: async (opts) => {
          if (opts?.forceRefresh) {
            activeToken = "fresh-tok-2";
          }
          return activeToken;
        }
      }
    );

    const out = await openaiModel.invoke([new HumanMessage("hello")], { maxRetries: 0 });
    expect(extractTextContent(out.content)).toContain("续期后调用成功");
    expect(seenOpenAiAuth).toEqual(["Bearer expired-tok-1", "Bearer fresh-tok-2"]);

    // Anthropic Authorization/x-api-key 头同样自动更新与 401 重放
    let anthropicToken = "anth-expired";
    const seenAnthropicAuths: string[] = [];
    const mockAnthropicFetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization") ?? headers.get("x-api-key") ?? "";
      seenAnthropicAuths.push(auth);
      if (auth === "Bearer anth-expired" || auth === "anth-expired") {
        return new Response(
          JSON.stringify({
            error: "Invalid or expired LLM gateway token.",
            code: "INVALID_LLM_TOKEN"
          }),
          { status: 401, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          id: "msg_anth_1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-5",
          stop_reason: "end_turn",
          stop_sequence: null,
          content: [{ type: "text", text: "anthropic ok" }],
          usage: { input_tokens: 8, output_tokens: 4 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const anthropicModel = createChatModel(
      {
        id: "m_claude",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        label: "Claude Sonnet",
        enabled: true,
        baseUrl: "http://control-plane:17721/llm/anthropic/m_claude",
        apiKey: "anth-expired",
        contextWindowTokens: 200_000,
        maxOutputTokens: 4096,
        temperature: 0.2,
        reasoningEffort: "off",
        fallbackModels: []
      },
      {
        gatewayRetry: true,
        fetchImpl: mockAnthropicFetch,
        resolveGatewayToken: async (opts) => {
          if (opts?.forceRefresh) {
            anthropicToken = "anth-fresh";
          }
          return anthropicToken;
        }
      }
    );

    const anthOut = await anthropicModel.invoke([new HumanMessage("hi")], { maxRetries: 0 });
    expect(extractTextContent(anthOut.content)).toContain("anthropic ok");
    expect(seenAnthropicAuths).toEqual(["Bearer anth-expired", "Bearer anth-fresh"]);

    // Google Gemini 同样在调用前刷新 x-goog-api-key，并在遇到 401 INVALID_LLM_TOKEN 时强制续期重试
    let geminiToken = "gem-expired";
    const seenGeminiKeys: string[] = [];
    const geminiModel = createChatModel(
      {
        id: "m_gemini",
        provider: "google-genai",
        model: "gemini-2.5-pro",
        label: "Gemini 2.5 Pro",
        enabled: true,
        baseUrl: "http://control-plane:17721/llm/google-genai/m_gemini",
        apiKey: "gem-expired",
        contextWindowTokens: 1_000_000,
        maxOutputTokens: 8192,
        temperature: 0.2,
        reasoningEffort: "off",
        fallbackModels: []
      },
      {
        gatewayRetry: true,
        fetchImpl: async (_url, init) => {
          const headers = new Headers(init?.headers);
          const sentKey = headers.get("x-goog-api-key") ?? "";
          seenGeminiKeys.push(sentKey);
          if (sentKey === "gem-expired") {
            return new Response(
              JSON.stringify({
                error: "Invalid or expired LLM gateway token.",
                code: "INVALID_LLM_TOKEN"
              }),
              { status: 401, headers: { "content-type": "application/json" } }
            );
          }
          const sse =
            `data: ${JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ text: "gemini refreshed ok" }]
                  },
                  finishReason: "STOP"
                }
              ]
            })}\n\n`;
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" }
          });
        },
        resolveGatewayToken: async (opts) => {
          if (opts?.forceRefresh) {
            geminiToken = "gem-fresh";
          }
          return geminiToken;
        }
      }
    );
    const gemChunks: string[] = [];
    for await (const c of await geminiModel.stream([new HumanMessage("hi")])) {
      gemChunks.push(extractTextContent(c.content));
    }
    expect(gemChunks.join("")).toContain("gemini refreshed ok");
    expect(seenGeminiKeys).toEqual(["gem-expired", "gem-fresh"]);
  });

  it("refreshes expired token dynamically in web_search middleware on 401", async () => {
    let token = "wt-old";
    const seenAuth: string[] = [];
    const mw = createWebToolsMiddleware({
      webTools: {
        enabled: true,
        searchEnabled: true,
        fetchEnabled: false,
        defaultSearchCount: 5,
        maxFetchContentChars: 20_000,
        gatewayBaseUrl: "http://control-plane:17721/web-tools"
      },
      llmToken: "wt-old",
      resolveLlmToken: async (opts) => {
        if (opts?.forceRefresh) token = "wt-new";
        return token;
      },
      sessionId: "sa-worker-t1",
      callSource: "interactive",
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        seenAuth.push(auth);
        if (auth === "Bearer wt-old") {
          return new Response(
            JSON.stringify({
              error: "Invalid or expired LLM gateway token.",
              code: "INVALID_LLM_TOKEN"
            }),
            { status: 401, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(JSON.stringify({ ok: true, results: [{ title: "refreshed" }] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as unknown as typeof fetch
    });

    const searchTool = (mw.tools ?? []).find((t) => t.name === "web_search")!;
    const raw = await searchTool.invoke({ query: "tracking harness" });
    expect(JSON.parse(String(raw))).toMatchObject({ ok: true });
    expect(seenAuth).toEqual(["Bearer wt-old", "Bearer wt-new"]);
  });

  it("proactively refreshes expired tokens for Superagent Router and Worker before execution and passes dynamic resolver", async () => {
    const mailbox = new SteeringMailbox();
    const driver = createFakeDriver();
    const refreshCalls: Array<Record<string, unknown>> = [];
    let workerResolvedToken: string | undefined;
    let workerForceRefreshedToken: string | undefined;
    let routerResolvedToken: string | undefined;

    const expiredIso = new Date(Date.now() - 60_000).toISOString();
    const freshIso = new Date(Date.now() + 900_000).toISOString();

    const host = new SuperagentAgentHost({
      driver,
      mailbox,
      callbackClient: {
        callTool: async () => ({ ok: true }),
        emitFact: async () => {},
        refreshToken: async (_cfg, req) => {
          refreshCalls.push(req as Record<string, unknown>);
          if (req.role === "router") {
            return { llmToken: "fresh-router-tok", tokenExpiresAt: freshIso };
          }
          const idx = refreshCalls.filter((r) => r.role === "worker").length;
          return { llmToken: `fresh-worker-tok-${idx}`, tokenExpiresAt: freshIso };
        }
      },
      resolveModelForSession: async (input) => {
        routerResolvedToken = input.managedContext?.llmToken;
        expect(input.resolveGatewayToken).toBeTypeOf("function");
        return {
          model: new DeterministicMockChatModel({ modelName: "mock-router" }),
          contextWindowTokens: 128_000
        };
      },
      buildWorkerAgent: async (input) => {
        workerResolvedToken = input.managedContext?.llmToken;
        expect(input.resolveGatewayToken).toBeTypeOf("function");
        workerForceRefreshedToken = await input.resolveGatewayToken?.({ forceRefresh: true });
        return {
          invoke: async () => ({ messages: [] })
        };
      }
    });

    const baseCallback = {
      baseUrl: "http://control-plane:17721",
      token: "cb_tok",
      botId: "bot_refresh_test",
      botName: "巡检助手",
      botInstructions: "",
      botMemory: ""
    };

    const expiredCtx: ManagedRuntimeContext = {
      managed: true,
      allowLocalCustomProviders: false,
      llmGatewayBaseUrl: "http://control-plane:17721/llm",
      llmToken: "expired-initial-tok",
      tokenExpiresAt: expiredIso,
      models: []
    };

    await host.deliverToRouter(
      {
        botId: "bot_refresh_test",
        sessionId: "sa-router",
        messageId: "cand_1",
        mode: "steer",
        text: "路由检查",
        callback: baseCallback
      },
      { ...expiredCtx }
    );

    await host.launchWorker(
      {
        botId: "bot_refresh_test",
        ticketId: "tkt_long_1",
        assignmentId: "asg_long_1",
        sessionId: "sa-worker-tkt_long_1",
        shortName: "long-audit",
        title: "长耗时仓库审查",
        messageId: "launch_1",
        text: "执行长耗时审查",
        callback: baseCallback
      },
      { ...expiredCtx }
    );

    await waitUntil(() => host.getActiveCount() === 0);

    expect(routerResolvedToken).toBe("fresh-router-tok");
    expect(workerResolvedToken).toBe("fresh-worker-tok-1");
    expect(workerForceRefreshedToken).toBe("fresh-worker-tok-2");
    expect(refreshCalls).toEqual(
      expect.arrayContaining([
        { role: "router" },
        { role: "worker", ticketId: "tkt_long_1", assignmentId: "asg_long_1" }
      ])
    );
  });

  it("does not issue a redundant 401 retry when forceRefresh returns the exact same expired token, but recovers if an external updater rotated it", async () => {
    let externalToken = "same-expired-token";
    let calls = 0;
    const baseFetch = (async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      const auth = new Headers(init?.headers).get("authorization");
      if (auth === "Bearer same-expired-token") {
        return new Response(
          JSON.stringify({
            error: "Invalid or expired LLM gateway token.",
            code: "INVALID_LLM_TOKEN"
          }),
          { status: 401, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const resolverWithoutRefresh = createAutoRefreshingTokenResolver({
      getCurrent: () => ({ token: externalToken })
    });
    const gwFetch = createResilientGatewayFetch(baseFetch, {
      maxRetries: 0,
      resolveAuthToken: resolverWithoutRefresh
    });

    // 令牌未变化时不发送第二次无意义的 401 重试
    const res1 = await gwFetch("http://control-plane:17721/llm/openai-responses/m_1/responses", {
      method: "POST",
      body: JSON.stringify({ input: "hi" })
    });
    expect(res1.status).toBe(401);
    expect(calls).toBe(1);

    // 若请求在途期间外部推入了新令牌，401 后拿到不同令牌仍可自动恢复
    calls = 0;
    const rotatingBaseFetch = (async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      const auth = new Headers(init?.headers).get("authorization");
      if (auth === "Bearer same-expired-token") {
        externalToken = "externally-pushed-fresh-token";
        return new Response(
          JSON.stringify({
            error: "Invalid or expired LLM gateway token.",
            code: "INVALID_LLM_TOKEN"
          }),
          { status: 401, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const gwFetchRotating = createResilientGatewayFetch(rotatingBaseFetch, {
      maxRetries: 0,
      resolveAuthToken: resolverWithoutRefresh
    });
    externalToken = "same-expired-token";
    const res2 = await gwFetchRotating(
      "http://control-plane:17721/llm/openai-responses/m_1/responses",
      {
        method: "POST",
        body: JSON.stringify({ input: "hi" })
      }
    );
    expect(res2.status).toBe(200);
    expect(calls).toBe(2);
  });
});
