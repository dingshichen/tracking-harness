/**
 * LLM 网关流式转发写入背压回归测试（Issue #843）：
 * 验证 SSE 与 Gemini 分块 JSON 流在下游达到高水位（write() 返回 false）时暂停拉取上游，
 * 待 drain 后继续转发，连接关闭或出错时及时中止上游、取消流并保持原有记账与审计语义。
 *
 * @author ding.shichen
 */
import { EventEmitter } from "node:events";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerLlmProxyRoutes, type LlmProxyDeps } from "../llm-gateway/llm-proxy.js";

class SlowWritableResponse extends EventEmitter {
  readonly highWaterMark: number;
  queuedBytes = 0;
  maxQueuedBytes = 0;
  writtenChunks: Buffer[] = [];
  statusCode = 200;
  headers: Record<string, string> = {};
  writableEnded = false;
  destroyed = false;

  constructor(highWaterMark = 16 * 1024) {
    super();
    this.highWaterMark = highWaterMark;
  }

  writeHead(statusCode: number, headers: Record<string, string>) {
    this.statusCode = statusCode;
    this.headers = headers;
    return this;
  }

  flushHeaders() {
    // no-op
  }

  write(chunk: Buffer | string): boolean {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.writtenChunks.push(buf);
    this.queuedBytes += buf.byteLength;
    if (this.queuedBytes > this.maxQueuedBytes) {
      this.maxQueuedBytes = this.queuedBytes;
    }
    return this.queuedBytes < this.highWaterMark;
  }

  drainOneBatch(): void {
    if (this.writableEnded || this.destroyed) return;
    const neededDrain = this.queuedBytes >= this.highWaterMark;
    this.queuedBytes = 0;
    if (neededDrain) {
      this.emit("drain");
    }
  }

  end(): this {
    this.writableEnded = true;
    this.emit("finish");
    return this;
  }

  simulateClientDisconnect(): void {
    this.destroyed = true;
    this.emit("close");
  }

  simulateWriteError(err = new Error("EPIPE")): void {
    this.destroyed = true;
    this.emit("error", err);
  }
}

async function captureLlmProxyHandler(deps: LlmProxyDeps) {
  let routeHandler: ((req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) | null = null;
  let pendingRegister: Promise<unknown> | null = null;
  const fakeScope = {
    addContentTypeParser: () => {},
    post: (path: string, handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => {
      if (path.endsWith("/*")) {
        routeHandler = handler;
      }
    },
    get: () => {}
  };
  const fakeApp = {
    register: (plugin: (scope: typeof fakeScope) => Promise<void>) => {
      pendingRegister = plugin(fakeScope);
      return fakeApp;
    }
  } as unknown as FastifyInstance;
  registerLlmProxyRoutes(fakeApp, deps);
  await pendingRegister;
  if (!routeHandler) {
    throw new Error("registerLlmProxyRoutes did not register a route handler");
  }
  return routeHandler as (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

function createBaseDeps(
  protocol: "openai" | "google-genai",
  fetchImpl: typeof fetch
) {
  const recordUsage = vi.fn(async () => ({}) as never);
  const recordAudit = vi.fn(async () => ({}) as never);
  const releaseQuotaReservation = vi.fn(async () => {});

  const deps: LlmProxyDeps = {
    authService: {
      verifyLlmExecutionToken: vi.fn(async () => ({
        orgId: "org_bp",
        userId: "usr_bp",
        workspaceId: "ws_bp",
        sessionId: "sess_bp",
        ephemeral: false
      }))
    } as never,
    providerModelService: {
      resolveGatewayModel: vi.fn(async () => ({
        provider: {
          id: "prov_bp",
          type: protocol,
          baseUrl: protocol === "openai" ? "https://openai.bp.test/v1" : "https://gemini.bp.test/v1beta",
          apiKey: "sk-bp-test"
        },
        model: {
          id: "mdl_bp",
          providerType: protocol,
          modelKey: protocol === "openai" ? "gpt-4o-mini" : "gemini-2.5-pro",
          label: "BP Model",
          inputPricePerMtok: 1,
          outputPricePerMtok: 2,
          maxOutputTokens: 4096
        }
      }))
    } as never,
    quotaUsageService: {
      reserveQuota: vi.fn(async () => ({
        reserved: true,
        reservedTokens: 128,
        reservedCostUsd: 0.001,
        effectiveMaxOutputTokens: null
      })),
      releaseQuotaReservation,
      recordUsage
    } as never,
    auditService: {
      record: recordAudit
    } as never,
    fetchImpl
  };

  return { deps, recordUsage, recordAudit, releaseQuotaReservation };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("Issue #843: LLM 网关流式转发写入背压控制", () => {
  it("SSE 下游达到高水位时暂停拉取上游，待 drain 后恢复并正常结算精确用量与审计", async () => {
    const encoder = new TextEncoder();
    const totalDataChunks = 32;
    const chunkPayload = "x".repeat(16 * 1024);
    let pulledChunks = 0;

    const upstreamStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (pulledChunks < totalDataChunks) {
            pulledChunks += 1;
            const sseLine = `data: ${JSON.stringify({
              id: "chatcmpl-bp",
              choices: [{ index: 0, delta: { content: chunkPayload } }]
            })}\n\n`;
            controller.enqueue(encoder.encode(sseLine));
            return;
          }
          if (pulledChunks === totalDataChunks) {
            pulledChunks += 1;
            const usageLine = `data: ${JSON.stringify({
              id: "chatcmpl-bp",
              choices: [],
              usage: { prompt_tokens: 42, completion_tokens: 128, total_tokens: 170 }
            })}\n\ndata: [DONE]\n\n`;
            controller.enqueue(encoder.encode(usageLine));
            controller.close();
          }
        }
      },
      { highWaterMark: 1 }
    );

    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(upstreamStream, {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      });
    });

    const { deps, recordUsage, recordAudit } = createBaseDeps("openai", fetchImpl);
    const handler = await captureLlmProxyHandler(deps);

    const rawRes = new SlowWritableResponse(16 * 1024);
    const req = {
      method: "POST",
      url: "/llm/openai/mdl_bp/chat/completions",
      params: { protocol: "openai", modelId: "mdl_bp", "*": "chat/completions" },
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        stream: true,
        messages: [{ role: "user", content: "hello" }]
      }),
      ip: "127.0.0.1",
      raw: { socket: { setNoDelay: vi.fn() } }
    } as unknown as FastifyRequest;
    const reply = { raw: rawRes } as unknown as FastifyReply;

    const donePromise = handler(req, reply);

    // 等待首个块写出并触发高水位背压，验证未收到 drain 前绝不会拉完后续数据块
    await flushMicrotasks();
    expect(rawRes.writtenChunks.length).toBe(1);
    expect(pulledChunks).toBeLessThanOrEqual(2);
    expect(rawRes.queuedBytes).toBeGreaterThanOrEqual(16 * 1024);

    // 逐步 drain 直到流全部完成
    let guard = 0;
    while (!rawRes.writableEnded && guard < 100) {
      guard += 1;
      rawRes.drainOneBatch();
      await flushMicrotasks(2);
    }
    await donePromise;

    expect(rawRes.writableEnded).toBe(true);
    expect(pulledChunks).toBe(totalDataChunks + 1);
    expect(rawRes.writtenChunks.length).toBe(totalDataChunks + 1);
    // 单次排队峰值应被控制在 1 个数据块大小级别，而非 32 块全部堆积
    expect(rawRes.maxQueuedBytes).toBeLessThan(40 * 1024);
    expect(rawRes.listenerCount("drain")).toBe(0);
    expect(rawRes.listenerCount("close")).toBe(0);
    expect(rawRes.listenerCount("error")).toBe(0);
    expect(rawRes.listenerCount("finish")).toBe(0);

    expect(recordUsage).toHaveBeenCalledTimes(1);
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        inputTokens: 42,
        outputTokens: 128,
        status: "ok",
        errorCode: null
      })
    );
    expect(recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "llm.invoke",
        result: "success"
      })
    );
  });

  it("在等待 drain 期间客户端断开连接时，立即中止上游、取消流并按现有语义结算保底用量和审计", async () => {
    const encoder = new TextEncoder();
    const chunkPayload = "y".repeat(16 * 1024);
    let pulledChunks = 0;
    let streamCancelled = false;
    let capturedSignal: AbortSignal | undefined;

    const upstreamStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulledChunks += 1;
          const sseLine = `data: ${JSON.stringify({
            id: "chatcmpl-abort",
            choices: [{ index: 0, delta: { content: chunkPayload } }]
          })}\n\n`;
          controller.enqueue(encoder.encode(sseLine));
        },
        cancel() {
          streamCancelled = true;
        }
      },
      { highWaterMark: 1 }
    );

    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Response(upstreamStream, {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      });
    });

    const { deps, recordUsage, recordAudit } = createBaseDeps("openai", fetchImpl);
    const handler = await captureLlmProxyHandler(deps);

    const rawRes = new SlowWritableResponse(16 * 1024);
    const req = {
      method: "POST",
      url: "/llm/openai/mdl_bp/chat/completions",
      params: { protocol: "openai", modelId: "mdl_bp", "*": "chat/completions" },
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        stream: true,
        messages: [{ role: "user", content: "hello slow client" }]
      }),
      ip: "127.0.0.1",
      raw: { socket: { setNoDelay: vi.fn() } }
    } as unknown as FastifyRequest;
    const reply = { raw: rawRes } as unknown as FastifyReply;

    const donePromise = handler(req, reply);
    await flushMicrotasks();

    // 处于背压阻塞状态，尚未拉取过多上游块
    expect(rawRes.writtenChunks.length).toBe(1);
    const pulledBeforeClose = pulledChunks;
    expect(pulledBeforeClose).toBeLessThanOrEqual(2);

    // 模拟慢客户端在等待 drain 时主动断开
    rawRes.simulateClientDisconnect();
    await donePromise;

    expect(capturedSignal?.aborted).toBe(true);
    expect(streamCancelled).toBe(true);
    expect(pulledChunks).toBe(pulledBeforeClose);
    expect(rawRes.listenerCount("drain")).toBe(0);
    expect(rawRes.listenerCount("close")).toBe(0);
    expect(rawRes.listenerCount("error")).toBe(0);

    expect(recordUsage).toHaveBeenCalledTimes(1);
    const usageArg = (recordUsage.mock.calls[0] as unknown as [Record<string, unknown>])[0]!;
    expect(usageArg.status).toBe("error");
    expect(usageArg.errorCode).toBe("STREAM_INTERRUPTED");
    expect(Number(usageArg.inputTokens)).toBeGreaterThan(0);
    expect(Number(usageArg.outputTokens)).toBeGreaterThan(0);

    expect(recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "llm.invoke",
        result: "failed"
      })
    );
  });

  it("Gemini 分块 JSON 流 (:streamGenerateContent) 达到高水位时同样遵循背压与 drain 恢复", async () => {
    const encoder = new TextEncoder();
    const totalParts = 8;
    const bigText = "g".repeat(16 * 1024);
    let pulled = 0;

    const upstreamStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (pulled < totalParts) {
            pulled += 1;
            const prefix = pulled === 1 ? "[" : ",";
            const item = JSON.stringify({
              candidates: [{ content: { parts: [{ text: bigText }] } }],
              ...(pulled === totalParts
                ? { usageMetadata: { promptTokenCount: 18, candidatesTokenCount: 64 } }
                : {})
            });
            const suffix = pulled === totalParts ? "]" : "";
            controller.enqueue(encoder.encode(`${prefix}${item}${suffix}`));
            if (pulled === totalParts) {
              controller.close();
            }
          }
        }
      },
      { highWaterMark: 1 }
    );

    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(upstreamStream, {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" }
      });
    });

    const { deps, recordUsage } = createBaseDeps("google-genai", fetchImpl);
    const handler = await captureLlmProxyHandler(deps);

    const rawRes = new SlowWritableResponse(16 * 1024);
    const req = {
      method: "POST",
      url: "/llm/google-genai/mdl_bp/models/gemini-2.5-pro:streamGenerateContent",
      params: {
        protocol: "google-genai",
        modelId: "mdl_bp",
        "*": "models/gemini-2.5-pro:streamGenerateContent"
      },
      headers: {
        "x-goog-api-key": "test-token",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "stream json" }] }]
      }),
      ip: "127.0.0.1",
      raw: { socket: { setNoDelay: vi.fn() } }
    } as unknown as FastifyRequest;
    const reply = { raw: rawRes } as unknown as FastifyReply;

    const donePromise = handler(req, reply);
    await flushMicrotasks();

    expect(rawRes.writtenChunks.length).toBe(1);
    expect(pulled).toBeLessThanOrEqual(2);

    let guard = 0;
    while (!rawRes.writableEnded && guard < 40) {
      guard += 1;
      rawRes.drainOneBatch();
      await flushMicrotasks(2);
    }
    await donePromise;

    expect(rawRes.writableEnded).toBe(true);
    expect(rawRes.writtenChunks.length).toBe(totalParts);
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        inputTokens: 18,
        outputTokens: 64,
        status: "ok",
        errorCode: null
      })
    );
  });
});
