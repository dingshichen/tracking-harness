import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ToolMessage } from "@langchain/core/messages";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlanReadOnlyGuardMiddleware, createPlanSubagent } from "../engine/plan-subagent.js";
import { createExploreReadOnlyGuardMiddleware } from "../engine/explore-subagent.js";
import { UsageAndTraceService } from "../engine/usage-and-trace-service.js";
import { SessionAgentBuilder } from "../engine/agent-builder.js";
import { redactSensitiveText, redactTraceObject } from "../trace/redaction.js";
import { HarnessTraceLogger } from "../trace/trace-logger.js";
import type { TraceSpanSummary } from "@tracking-harness/protocol";

/**
 * Issue #671 & #672 安全加固回归测试：
 * - #671：显式 `/skill` `allowed-tools` 透传至 plan/explore 子代理；构图异常立即回收 MCP 与 GitHub Proxy；
 * - #672：执行追踪脱敏覆盖非字符串敏感键、PEM 私钥、Basic/URL/Header/.env/主流 Token/JWT 与 `github_pat_`；
 *         `clearTracePayloads` 联动清理磁盘滚动 JSONL；Windows `rename` 失败降级截断严格封顶文件大小。
 * @author ding.shichen
 */
describe("Core Engine Security Hardening (#671, #672)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fsPromises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  });

  it("#671 propagates skillAllowedTools and activeSkillName to plan and explore subagent guards", async () => {
    const planSubagent = createPlanSubagent({
      backend: {} as never,
      skillAllowedTools: ["read_file"],
      activeSkillName: "audit-only"
    });
    expect(planSubagent.middleware?.length).toBeGreaterThanOrEqual(2);

    const planGuard = createPlanReadOnlyGuardMiddleware({
      skillAllowedTools: ["read_file"],
      activeSkillName: "audit-only"
    }) as unknown as {
      wrapToolCall: (
        req: { toolCall: { id: string; name: string; args: Record<string, unknown> }; state: { messages: unknown[] } },
        handler: (r: unknown) => Promise<unknown>
      ) => Promise<unknown>;
    };

    const allowedHandler = vi.fn(async () => new ToolMessage({ tool_call_id: "1", name: "read_file", content: "ok" }));
    const allowedRes = await planGuard.wrapToolCall(
      { toolCall: { id: "1", name: "read_file", args: {} }, state: { messages: [] } },
      allowedHandler
    );
    expect(allowedHandler).toHaveBeenCalledTimes(1);
    expect((allowedRes as ToolMessage).content).toBe("ok");

    const deniedHandler = vi.fn();
    const deniedRes = (await planGuard.wrapToolCall(
      { toolCall: { id: "2", name: "grep", args: {} }, state: { messages: [] } },
      deniedHandler
    )) as ToolMessage;
    expect(deniedHandler).not.toHaveBeenCalled();
    expect(deniedRes.status).toBe("error");
    expect(String(deniedRes.content)).toContain("audit-only");
    expect(String(deniedRes.content)).toContain("grep");

    const exploreGuard = createExploreReadOnlyGuardMiddleware({
      skillAllowedTools: ["glob"],
      activeSkillName: "glob-only"
    }) as unknown as {
      wrapToolCall: (
        req: { toolCall: { id: string; name: string; args: Record<string, unknown> }; state: { messages: unknown[] } },
        handler: (r: unknown) => Promise<unknown>
      ) => Promise<unknown>;
    };
    const exploreDenied = (await exploreGuard.wrapToolCall(
      { toolCall: { id: "3", name: "read_file", args: {} }, state: { messages: [] } },
      vi.fn()
    )) as ToolMessage;
    expect(exploreDenied.status).toBe("error");
    expect(String(exploreDenied.content)).toContain("glob-only");
  });

  it("#671 closes MCP toolset and disposes GitHub proxy when buildAgentForSession fails mid-construction", async () => {
    const closeMcp = vi.fn(async () => {});
    const disposeProxy = vi.fn(async () => {});

    const builder = new SessionAgentBuilder({
      driver: {
        fs: { getRootPath: () => "/tmp/ws" },
        shell: { id: "mock-shell", execute: vi.fn() },
        env: {},
        persistence: {
          kvStore: { get: vi.fn(), put: vi.fn(), delete: vi.fn(), list: vi.fn() },
          events: { readAfter: vi.fn(async () => []) },
          sessions: { update: vi.fn() }
        }
      } as never,
      runtimeState: {
        routineRunIds: new Set(),
        flushEmits: vi.fn(async () => {}),
        getActiveCheckpointer: vi.fn(() => ({})),
        getSessionReadTracker: vi.fn(() => {
          throw new Error("simulated mid-build failure after proxy setup");
        }),
        activeAgents: new Map(),
        sessionLivePermissionModes: new Map(),
        sessionAllowedTools: new Map(),
        sessionApprovalCaches: new Map()
      } as never,
      settingsService: {
        getAllowedMcpServers: () => [],
        getManagedContext: () => null,
        getManagedSystemModels: () => [],
        getRawSettings: vi.fn(),
        getAllowedPermissionModes: () => undefined,
        assertPermissionModeAllowed: vi.fn(),
        getManagedTokenResolver: () => undefined
      } as never,
      modelService: {
        resolveSessionModelConfig: (cfg: unknown) => cfg,
        createModelFactoryOptionsForTarget: () => ({}),
        getBaseFactoryOptions: () => ({})
      } as never,
      mcpService: {
        loadEnabledTools: vi.fn(async () => ({
          tools: [],
          assets: [],
          failures: [],
          serverToolCounts: {},
          serverCapabilities: {},
          close: closeMcp
        })),
        syncLoadedSessionMcpToolset: vi.fn(async () => {})
      } as never,
      skillsAndMemoryService: {
        loadActiveSkillsAndMemories: vi.fn(async () => ({ skills: [], memoryFiles: [] }))
      } as never,
      toolCallLimit: { enabled: false, maxCallsPerTurn: 100 } as never
    });

    vi.spyOn(
      builder as unknown as {
        prepareShellDriverWithGitHubProxy: () => Promise<{
          shellDriver: unknown;
          disposeProxy: () => Promise<void>;
        }>;
      },
      "prepareShellDriverWithGitHubProxy"
    ).mockResolvedValue({
      shellDriver: { id: "wrapped" },
      disposeProxy
    });

    await expect(
      builder.buildAgentForSession(
        {
          id: "sess_leak_test",
          title: "Leak Test",
          workspaceRoot: "/tmp/ws",
          permissionMode: "auto",
          status: "idle",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        } as never,
        {
          models: [],
          providers: [],
          mcpServers: [],
          toolPermissionRules: { allow: [], deny: [] }
        } as never,
        {
          config: {
            id: "mock:m1",
            provider: "mock",
            modelId: "m1",
            label: "Mock",
            contextWindowTokens: 32_000,
            maxOutputTokens: 4096,
            fallbackModels: [],
            enabled: true
          }
        } as never
      )
    ).rejects.toThrow("simulated mid-build failure after proxy setup");

    expect(closeMcp).toHaveBeenCalledTimes(1);
    expect(disposeProxy).toHaveBeenCalledTimes(1);
  });

  it("#672 redacts non-string sensitive keys, PEM keys, Basic/URL/Header/.env/cloud tokens/JWT, and fixes github_pat_ replacement", () => {
    const obj = redactTraceObject({
      authorization: ["Bearer abcdef1234567890", "Basic dXNlcjpwYXNzMTIzNA=="],
      secret: { raw: "my-secret-value", nested: ["inner-secret"] },
      cookie: "sid=very-secret-cookie",
      "set-cookie": ["session=abc123; HttpOnly"],
      private_key: "raw-key-content",
      jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signature12345678",
      credential: { user: "admin", pass: "hunter2" },
      dsn: "https://abc@sentry.example.com/1",
      token: "tok_plain_value",
      // 正常 Token 计数字段绝不能被误伤脱敏
      inputTokens: 1200,
      outputTokens: 350,
      totalTokens: 1550
    }) as Record<string, unknown>;

    expect(obj.authorization).toEqual(["[REDACTED]", "[REDACTED]"]);
    expect(obj.secret).toEqual({ raw: "[REDACTED]", nested: ["[REDACTED]"] });
    expect(obj.cookie).toBe("[REDACTED]");
    expect(obj["set-cookie"]).toEqual(["[REDACTED]"]);
    expect(obj.private_key).toBe("[REDACTED]");
    expect(obj.jwt).toBe("[REDACTED]");
    expect(obj.credential).toEqual({ user: "[REDACTED]", pass: "[REDACTED]" });
    expect(obj.dsn).toBe("[REDACTED]");
    expect(obj.token).toBe("[REDACTED]");
    expect(obj.inputTokens).toBe(1200);
    expect(obj.outputTokens).toBe(350);
    expect(obj.totalTokens).toBe(1550);

    const sampleText = [
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAsecretkeybody\n-----END RSA PRIVATE KEY-----",
      "Authorization: Basic dXNlcjpwYXNzMTIzNA==",
      "x-api-key: raw-header-key-999",
      "url=https://alice:s3cr3tPass@db.example.com/app?api_key=k123456&token=t987654&ok=1",
      "OPENAI_API_KEY=sk-proj-1234567890abcdef",
      "DATABASE_URL=postgres://pguser:pgpass@127.0.0.1:5432/prod",
      "gh1=ghp_1234567890abcdef",
      "gh2=github_pat_1234567890abcdef",
      "aws=AKIAIOSFODNN7EXAMPLE",
      "slack=xoxb-123456789012-abcdefghij",
      "gitlab=glpat-abcdef1234567890",
      "jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.sig_abcdef123456"
    ].join("\n");

    const redacted = redactSensitiveText(sampleText);
    expect(redacted).toContain("[REDACTED PRIVATE KEY]");
    expect(redacted).not.toContain("MIIEpAIBAAKCAQEAsecretkeybody");
    expect(redacted).not.toContain("dXNlcjpwYXNzMTIzNA==");
    expect(redacted).not.toContain("raw-header-key-999");
    expect(redacted).not.toContain("s3cr3tPass");
    expect(redacted).not.toContain("k123456");
    expect(redacted).not.toContain("t987654");
    expect(redacted).toContain("ok=1");
    expect(redacted).not.toContain("pgpass");
    expect(redacted).toContain("ghp_[REDACTED]");
    expect(redacted).toContain("github_pat_[REDACTED]");
    expect(redacted).not.toContain("gh2=_[REDACTED]");
    expect(redacted).toContain("AKIA[REDACTED]");
    expect(redacted).toContain("xoxb-[REDACTED]");
    expect(redacted).toContain("glpat-[REDACTED]");
    expect(redacted).toContain("[REDACTED_JWT]");
  });

  it("#672 clearTracePayloads deletes rotated JSONL files and rotateIfNeeded caps size when rename fails", async () => {
    const dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "th-trace-sec-"));
    tempDirs.push(dir);
    const logPath = path.join(dir, "logs", "agent-trace.jsonl");

    const logger = new HarnessTraceLogger({
      logFilePath: logPath,
      maxFileBytes: 1000,
      maxFiles: 3,
      silentStdout: true
    });

    const mkSpan = (id: string, seq: number): TraceSpanSummary => ({
      spanId: id,
      runId: "run_1",
      sessionId: "sess_1",
      seq,
      kind: "tool",
      actor: "root",
      name: "read_file",
      status: "ok",
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      durationMs: 5,
      hasFullPayload: true,
      payloadBytes: 220
    });

    // 触发多次滚动生成主文件与 .1 / .2 分片
    for (let i = 0; i < 6; i += 1) {
      logger.logSpanDone(
        mkSpan(`span_${i}`, i + 1),
        { kind: "tool", args: "x".repeat(220), result: "ok", truncated: false, originalBytes: 220 },
        "full"
      );
    }
    await logger.flush();

    expect(fs.existsSync(logPath)).toBe(true);
    expect(fs.existsSync(path.join(dir, "logs", "agent-trace.1.jsonl"))).toBe(true);

    // 模拟 Windows 下 rename 抛 EBUSY：应降级 copyFile + truncate，确保主文件严格封顶不无限膨胀
    const renameSpy = vi
      .spyOn(fsPromises, "rename")
      .mockRejectedValue(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));

    for (let i = 0; i < 4; i += 1) {
      logger.logSpanDone(
        mkSpan(`span_win_${i}`, 10 + i),
        { kind: "tool", args: "y".repeat(220), result: "ok", truncated: false, originalBytes: 220 },
        "full"
      );
    }
    await logger.flush();
    renameSpy.mockRestore();

    const cappedStat = await fsPromises.stat(logPath);
    expect(cappedStat.size).toBeLessThanOrEqual(1000);

    // 调用 UsageAndTraceService.clearTracePayloads() 联动清理数据库与全部磁盘 agent-trace.jsonl* 文件
    const service = new UsageAndTraceService({
      driver: {
        persistence: {
          traces: {
            prunePayloads: vi.fn(async () => ({ clearedSpans: 3, freedBytes: 100 }))
          }
        }
      } as never,
      traceLogger: logger,
      runtimeState: {} as never
    });

    const cleared = await service.clearTracePayloads();
    expect(cleared.clearedSpans).toBe(3);
    expect(cleared.freedBytes).toBeGreaterThan(100);

    const remaining = await fsPromises.readdir(path.join(dir, "logs"));
    expect(remaining.filter((n) => n.startsWith("agent-trace"))).toEqual([]);
  });
});
