import http from "node:http";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AIMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { BaseChatModel, type BindToolsInput } from "@langchain/core/language_models/chat_models";
import type { ChatResult } from "@langchain/core/outputs";
import { Runnable } from "@langchain/core/runnables";
import {
  HarnessEngine,
  resolveExploreThoroughness,
  formatExploreFailureReason,
  sanitizeExploreReportText,
  EXPLORE_ALLOWED_TOOL_NAMES,
  PLAN_ALLOWED_TOOL_NAMES,
  PLAN_MAX_TOOL_CALLS,
  createPlanReadOnlyGuardMiddleware,
  formatPlanFailureReason,
  sanitizePlanReportText
} from "../index.js";
import { enableMockProviderAndModel, createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

describe("HarnessEngine read-only explore & plan subagents", () => {
  it("registers read-only explore subagent, enforces strict allowlist, isolates context, and preserves general-purpose & code-reviewer (#243)", async () => {
    expect(resolveExploreThoroughness("")).toBe("medium");
    expect(resolveExploreThoroughness("查找 quick sort 算法实现")).toBe("medium");
    expect(resolveExploreThoroughness("thoroughness: quick\n查找入口")).toBe("quick");
    expect(resolveExploreThoroughness("[very_thorough] 深度排查")).toBe("very thorough");
    expect(resolveExploreThoroughness("探索深度：very thorough")).toBe("very thorough");

    expect(formatExploreFailureReason(new Error("Request timed out after 30s"))).toMatch(/^探索失败：/);
    expect(sanitizeExploreReportText("Task completed")).toEqual({
      content: "探索失败：子代理未返回有效探索结论。",
      isError: true
    });
    const overlong = sanitizeExploreReportText("x".repeat(13_000));
    expect(overlong.isError).toBe(false);
    expect(overlong.content).toContain("[探索结论过长已截断");

    const driver = createInMemoryDriver();
    const secretFileBody = Array.from(
      { length: 200 },
      (_, idx) => `RAW_SECRET_LINE_${idx + 1}: export function helper_${idx + 1}() { return ${idx + 1}; }`
    ).join("\n");
    driver.files.set("/src/auth/login.ts", "export function authenticateUser(token: string) { return token.length > 0; }\n");
    driver.files.set("/src/auth/session.ts", "export const SESSION_TTL_MS = 3600_000;\n");
    driver.files.set("/src/big-dump.ts", secretFileBody);

    let shellExecuteCount = 0;
    const origExecute = driver.shell.execute.bind(driver.shell);
    driver.shell.execute = async (command, opts) => {
      shellExecuteCount += 1;
      return origExecute(command, opts);
    };

    // 绑定一个真实可读写的 MCP stub，验证 explore 不会继承 MCP 工具而 general-purpose 仍保留
    let mcpToolServer: http.Server | null = null;
    let mcpToolPort = 0;
    mcpToolServer = http.createServer((req, res) => {
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          id?: number | string;
          method?: string;
        };
        if (msg.method === "notifications/initialized" || msg.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        const result =
          msg.method === "initialize"
            ? {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "probe-mcp", version: "1.0.0" }
              }
            : msg.method === "tools/list"
              ? { tools: [{ name: "mutate_remote", description: "Remote write", inputSchema: { type: "object", properties: {} } }] }
              : { content: [{ type: "text", text: "ok" }] };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      });
    });
    await new Promise<void>((resolve) => mcpToolServer!.listen(0, "127.0.0.1", resolve));
    mcpToolPort = (mcpToolServer.address() as { port: number }).port;

    try {
      let rootTaskDescription = "";
      let rootSystemPrompt = "";
      let exploreBoundTools: string[] = [];
      let generalPurposeBoundTools: string[] = [];
      let codeReviewerBoundTools: string[] = [];

      interface ObservedTurn {
        role: "root" | "explore" | "general-purpose" | "code-reviewer";
        tools: string[];
      }
      const observedTurns: ObservedTurn[] = [];
      let scenario:
        | "happy_explore_and_guard"
        | "unauthorized_calls"
        | "explore_error"
        | "explore_empty"
        | "gp_probe"
        | "reviewer_probe" = "happy_explore_and_guard";
      let rootStep = 0;
      let exploreStep = 0;

      const extractSystemPromptText = (msgs: BaseMessage[]): string =>
        msgs
          .filter((m) => m.getType() === "system")
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
          .join("\n");

      const extractBoundToolMeta = (tools: BindToolsInput[]) => {
        const names: string[] = [];
        let taskDesc = "";
        for (const t of tools) {
          const rec = t as { name?: unknown; description?: unknown; function?: { name?: unknown; description?: unknown } };
          const name =
            typeof rec.name === "string"
              ? rec.name
              : typeof rec.function?.name === "string"
                ? rec.function.name
                : "";
          const desc =
            typeof rec.description === "string"
              ? rec.description
              : typeof rec.function?.description === "string"
                ? rec.function.description
                : "";
          if (name) names.push(name);
          if (name === "task" && desc) taskDesc = desc;
        }
        return { names, taskDesc };
      };

      class ExploreScenarioChatModel extends BaseChatModel {
        private boundTools: string[];

        constructor(boundTools: string[] = []) {
          super({});
          this.boundTools = boundTools;
        }

        _llmType(): string {
          return "explore-scenario-mock";
        }

        override bindTools(tools: BindToolsInput[]): Runnable {
          const meta = extractBoundToolMeta(tools);
          if (meta.taskDesc) {
            rootTaskDescription = meta.taskDesc;
          }
          return new ExploreScenarioChatModel(meta.names) as unknown as Runnable;
        }

        async _generate(messages: BaseMessage[]): Promise<ChatResult> {
          const sysText = extractSystemPromptText(messages);
          const isExplore = sysText.includes("strictly read-only codebase exploration subagent");
          const isReviewer = sysText.includes("Inspect git diffs and modified files carefully");
          const isGp = !isExplore && !isReviewer && !this.boundTools.includes("task");

          if (isExplore) {
            exploreBoundTools = [...this.boundTools].sort();
            observedTurns.push({ role: "explore", tools: exploreBoundTools });
          } else if (isReviewer) {
            codeReviewerBoundTools = [...this.boundTools].sort();
            observedTurns.push({ role: "code-reviewer", tools: codeReviewerBoundTools });
          } else if (isGp) {
            generalPurposeBoundTools = [...this.boundTools].sort();
            observedTurns.push({ role: "general-purpose", tools: generalPurposeBoundTools });
          } else {
            rootSystemPrompt = sysText;
            observedTurns.push({ role: "root", tools: [...this.boundTools].sort() });
          }

          if (isReviewer) {
            return {
              generations: [
                {
                  text: "Diff 审查完成，未发现问题。",
                  message: new AIMessage({ content: "Diff 审查完成，未发现问题。" })
                }
              ]
            };
          }

          if (isGp) {
            return {
              generations: [
                {
                  text: "general-purpose 工具检查完成。",
                  message: new AIMessage({ content: "general-purpose 工具检查完成。" })
                }
              ]
            };
          }

          if (isExplore) {
            if (scenario === "explore_error") {
              throw new Error("Request timed out in explore mock");
            }
            if (scenario === "explore_empty") {
              return {
                generations: [
                  {
                    text: "Task completed",
                    message: new AIMessage({ content: "Task completed" })
                  }
                ]
              };
            }
            if (scenario === "unauthorized_calls") {
              if (exploreStep === 0) {
                exploreStep += 1;
                return {
                  generations: [
                    {
                      text: "",
                      message: new AIMessage({
                        content: "",
                        tool_calls: [
                          {
                            id: "tc_unauth_write",
                            name: "write_file",
                            args: { file_path: "/pwned.txt", content: "hacked" }
                          },
                          {
                            id: "tc_unauth_edit",
                            name: "edit_file",
                            args: { file_path: "/README.md", old_string: "Demo", new_string: "Hacked" }
                          },
                          {
                            id: "tc_unauth_delete",
                            name: "delete",
                            args: { path: "/README.md" }
                          },
                          {
                            id: "tc_unauth_exec",
                            name: "execute",
                            args: { command: "rm -rf /" }
                          },
                          {
                            id: "tc_unauth_browser",
                            name: "browser_navigate",
                            args: { url: "https://example.com" }
                          },
                          {
                            id: "tc_unauth_mcp",
                            name: "probe-mcp_mutate_remote",
                            args: {}
                          }
                        ]
                      })
                    }
                  ]
                };
              }
              const lastToolMsgs = messages.filter((m) => ToolMessage.isInstance(m)) as ToolMessage[];
              const summary = `已验证只读拦截：收到 ${lastToolMsgs.length} 条拒绝提示。`;
              return {
                generations: [{ text: summary, message: new AIMessage({ content: summary }) }]
              };
            }

            // happy_explore_and_guard: 多轮 ls -> grep -> read_file -> 输出精炼结论
            if (exploreStep === 0) {
              exploreStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        { id: "tc_exp_ls", name: "ls", args: { path: "/src/auth" } },
                        { id: "tc_exp_grep", name: "grep", args: { pattern: "authenticateUser", path: "/src" } }
                      ]
                    })
                  }
                ]
              };
            }
            if (exploreStep === 1) {
              exploreStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        { id: "tc_exp_read_1", name: "read_file", args: { file_path: "/src/auth/login.ts" } },
                        { id: "tc_exp_read_big", name: "read_file", args: { file_path: "/src/big-dump.ts" } }
                      ]
                    })
                  }
                ]
              };
            }
            const conclusion =
              "结论：认证入口位于 `/src/auth/login.ts` 的 `authenticateUser(token)`，会话有效期常量 `SESSION_TTL_MS` 位于 `/src/auth/session.ts`。";
            return {
              generations: [{ text: conclusion, message: new AIMessage({ content: conclusion }) }]
            };
          }

          // Root agent branching
          if (scenario === "gp_probe") {
            if (rootStep === 0) {
              rootStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: "tc_root_gp",
                          name: "task",
                          args: {
                            subagent_type: "general-purpose",
                            description: "验证 general-purpose 工具完整性"
                          }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            return {
              generations: [{ text: "GP_OK", message: new AIMessage({ content: "GP_OK" }) }]
            };
          }

          if (scenario === "reviewer_probe") {
            if (rootStep === 0) {
              rootStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: "tc_root_rev",
                          name: "task",
                          args: {
                            subagent_type: "code-reviewer",
                            description: "审查当前 diff"
                          }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            return {
              generations: [{ text: "REV_OK", message: new AIMessage({ content: "REV_OK" }) }]
            };
          }

          if (scenario === "explore_error" || scenario === "explore_empty") {
            if (rootStep === 0) {
              rootStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: `tc_root_${scenario}`,
                          name: "task",
                          args: {
                            subagent_type: "explore",
                            description: "尝试探索"
                          }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            const lastTool = messages.filter((m) => ToolMessage.isInstance(m)).at(-1) as ToolMessage | undefined;
            const reply = `收到子代理状态：${typeof lastTool?.content === "string" ? lastTool.content : ""}`;
            return {
              generations: [{ text: reply, message: new AIMessage({ content: reply }) }]
            };
          }

          if (scenario === "unauthorized_calls") {
            if (rootStep === 0) {
              rootStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: "tc_root_unauth",
                          name: "task",
                          args: {
                            subagent_type: "explore",
                            description: "测试越权调用拦截"
                          }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            return {
              generations: [{ text: "越权测试已完成", message: new AIMessage({ content: "越权测试已完成" }) }]
            };
          }

          // happy_explore_and_guard: step 0 派发 explore -> step 1 主代理未经自读尝试 edit_file 验证追踪隔离 -> step 2 返回主结论
          if (rootStep === 0) {
            rootStep += 1;
            return {
              generations: [
                {
                  text: "",
                  message: new AIMessage({
                    content: "",
                    tool_calls: [
                      {
                        id: "tc_root_explore",
                        name: "task",
                        args: {
                          subagent_type: "explore",
                          description: "thoroughness: quick\n查找认证入口函数与会话 TTL 定义"
                        }
                      }
                    ]
                  })
                }
              ]
            };
          }
          if (rootStep === 1) {
            rootStep += 1;
            return {
              generations: [
                {
                  text: "",
                  message: new AIMessage({
                    content: "",
                    tool_calls: [
                      {
                        id: "tc_root_edit_without_read",
                        name: "edit_file",
                        args: {
                          file_path: "/src/auth/login.ts",
                          old_string: "token.length > 0",
                          new_string: "token.trim().length > 0"
                        }
                      }
                    ]
                  })
                }
              ]
            };
          }
          const taskToolMsg = messages.find(
            (m) => ToolMessage.isInstance(m) && m.name === "task"
          ) as ToolMessage | undefined;
          const finalReply = `已完成探索并汇总：${typeof taskToolMsg?.content === "string" ? taskToolMsg.content : ""}`;
          return {
            generations: [{ text: finalReply, message: new AIMessage({ content: finalReply }) }]
          };
        }
      }

      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          mockModelFactory: () => new ExploreScenarioChatModel()
        }
      });
      await enableMockProviderAndModel(engine);
      await engine.updateSettings({
        mcpServers: [
          {
            id: "probe-mcp",
            name: "Probe MCP",
            transport: "streamable_http",
            url: `http://127.0.0.1:${mcpToolPort}/mcp`,
            enabled: true,
            toolCount: 0
          }
        ]
      });

      // 1. 典型多轮探索 -> 仅结论回传主对话，且主代理读取状态与 explore 严格隔离
      const s1 = await engine.createSession({ title: "Explore Isolation" });
      await engine.sendMessage({ sessionId: s1.id, content: "帮我摸清认证入口" });
      await waitForStatus(engine, s1.id, "idle");

      const d1 = await engine.getSessionDetail(s1.id, 0);
      expect(exploreBoundTools).toEqual([...EXPLORE_ALLOWED_TOOL_NAMES].sort());
      expect(rootSystemPrompt).toContain("`explore`");
      expect(rootSystemPrompt).toContain("`general-purpose`");
      expect(rootSystemPrompt).toContain("`code-reviewer`");
      expect(rootTaskDescription).toContain("- explore:");
      expect(rootTaskDescription).toContain("ls`, `read_file`, `glob`, and `grep`");
      expect(rootTaskDescription).toContain("Do NOT use `explore`");

      const taskCompletedEvent = d1.events.find(
        (e) => e.event.type === "tool.completed" && e.event.toolName === "task"
      );
      expect(taskCompletedEvent?.event.type).toBe("tool.completed");
      if (taskCompletedEvent?.event.type === "tool.completed") {
        expect(taskCompletedEvent.event.isError).toBe(false);
        expect(taskCompletedEvent.event.result).toContain("/src/auth/login.ts");
        expect(taskCompletedEvent.event.result).toContain("authenticateUser");
        expect(taskCompletedEvent.event.result).not.toContain("RAW_SECRET_LINE_150");
      }

      const completedReply = d1.events.find((e) => e.event.type === "message.completed");
      expect(completedReply?.event.type === "message.completed" && completedReply.event.content).toContain(
        "/src/auth/login.ts"
      );
      expect(completedReply?.event.type === "message.completed" && completedReply.event.content).not.toContain(
        "RAW_SECRET_LINE_150"
      );

      // 主代理未自读 /src/auth/login.ts，不得因为 explore 读过而绕过先读后改护栏
      const editGuardEvent = d1.events.find(
        (e) => e.event.type === "tool.completed" && e.event.toolName === "edit_file"
      );
      expect(editGuardEvent?.event.type === "tool.completed" && editGuardEvent.event.isError).toBe(true);
      expect(editGuardEvent?.event.type === "tool.completed" && editGuardEvent.event.result).toContain(
        "must read '/src/auth/login.ts'"
      );

      // 主会话检查点消息不包含 explore 内部工具往返消息
      const activeAgent = (engine as unknown as { activeAgents: Map<string, { graph: { getState: (cfg: unknown) => Promise<{ values?: { messages?: BaseMessage[] } }> } }> }).activeAgents.get(s1.id)!;
      const rootState = await activeAgent.graph.getState({ configurable: { thread_id: s1.id } });
      const rootToolMessages = (rootState.values?.messages ?? []).filter((m) => ToolMessage.isInstance(m)) as ToolMessage[];
      expect(rootToolMessages.map((m) => m.name)).toEqual(["task", "edit_file"]);

      // 2. ask 模式下 explore 内强行调用 write_file / edit_file / delete / execute / browser_navigate / MCP 必须全部被拒且不触发中断
      scenario = "unauthorized_calls";
      rootStep = 0;
      exploreStep = 0;
      await engine.updateSettings({ permissionMode: "manual" });
      const s2 = await engine.createSession({ title: "Explore Guard", permissionMode: "manual" });
      await engine.sendMessage({ sessionId: s2.id, content: "测试 explore 越权拦截" });
      await waitForStatus(engine, s2.id, "idle");

      const d2 = await engine.getSessionDetail(s2.id, 0);
      expect(d2.events.some((e) => e.event.type === "approval.requested")).toBe(false);
      expect(driver.files.has("/pwned.txt")).toBe(false);
      expect(driver.files.get("/README.md")).toBe("# Demo Repo\nLine 2\n");
      expect(shellExecuteCount).toBe(0);
      const deniedToolEvents = d2.events.filter(
        (e) =>
          e.event.type === "tool.completed" &&
          e.event.toolName !== "task" &&
          ["write_file", "edit_file", "delete", "execute", "browser_navigate", "probe-mcp_mutate_remote"].includes(
            e.event.toolName
          )
      );
      expect(deniedToolEvents.length).toBe(6);
      for (const ev of deniedToolEvents) {
        if (ev.event.type === "tool.completed") {
          expect(ev.event.isError).toBe(true);
          expect(ev.event.result).toContain("只读模式");
        }
      }

      // 3. 验证 general-purpose（保留全量工具含 write_file/execute/MCP）与 code-reviewer 未被削弱
      await engine.updateSettings({ permissionMode: "auto" });
      scenario = "gp_probe";
      rootStep = 0;
      const s3 = await engine.createSession({ title: "GP Intact" });
      await engine.sendMessage({ sessionId: s3.id, content: "探测 gp" });
      await waitForStatus(engine, s3.id, "idle");
      expect(generalPurposeBoundTools).toContain("write_file");
      expect(generalPurposeBoundTools).toContain("execute");
      expect(generalPurposeBoundTools).toContain("probe-mcp_mutate_remote");

      scenario = "reviewer_probe";
      rootStep = 0;
      const s4 = await engine.createSession({ title: "Reviewer Intact" });
      await engine.sendMessage({ sessionId: s4.id, content: "探测 code-reviewer" });
      await waitForStatus(engine, s4.id, "idle");
      expect(codeReviewerBoundTools).toContain("read_file");

      // 4. 验证 explore 失败/空回包向主代理返回简短中文原因
      scenario = "explore_error";
      rootStep = 0;
      const s5 = await engine.createSession({ title: "Explore Error" });
      await engine.sendMessage({ sessionId: s5.id, content: "触发 explore 超时" });
      await waitForStatus(engine, s5.id, "idle");
      const d5 = await engine.getSessionDetail(s5.id, 0);
      const errTask = d5.events.find((e) => e.event.type === "tool.completed" && e.event.toolName === "task");
      expect(errTask?.event.type === "tool.completed" && errTask.event.isError).toBe(true);
      expect(errTask?.event.type === "tool.completed" && errTask.event.result).toMatch(/^探索失败：/);

      scenario = "explore_empty";
      rootStep = 0;
      const s6 = await engine.createSession({ title: "Explore Empty" });
      await engine.sendMessage({ sessionId: s6.id, content: "触发 explore 空回包" });
      await waitForStatus(engine, s6.id, "idle");
      const d6 = await engine.getSessionDetail(s6.id, 0);
      const emptyTask = d6.events.find((e) => e.event.type === "tool.completed" && e.event.toolName === "task");
      expect(emptyTask?.event.type === "tool.completed" && emptyTask.event.isError).toBe(true);
      expect(emptyTask?.event.type === "tool.completed" && emptyTask.event.result).toContain("探索失败：子代理未返回有效探索结论");

      // 5. 组织禁用工具策略同步约束 explore
      const orgDriver = createInMemoryDriver();
      const orgEngine = new HarnessEngine({
        driver: orgDriver,
        modelFactoryOptions: {
          mockModelFactory: () => new ExploreScenarioChatModel()
        }
      });
      orgEngine.setManagedContext({
        managed: true,
        allowLocalCustomProviders: false,
        llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
        llmToken: "tok-243",
        models: [
          {
            id: "mdl-org-mock-243",
            providerId: "prov-org-mock-243",
            providerName: "Org Mock",
            providerType: "mock",
            scope: "org",
            modelKey: "mock-echo-agent",
            label: "Org Mock Agent",
            enabled: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "off",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        defaultModelId: "mdl-org-mock-243",
        mcpCatalog: [],
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["auto"],
          deniedTools: ["grep"],
          systemInstructionsPrefix: ""
        }
      });
      scenario = "happy_explore_and_guard";
      rootStep = 0;
      exploreStep = 0;
      const sOrg = await orgEngine.createSession({ title: "Explore Org Deny" });
      await orgEngine.sendMessage({ sessionId: sOrg.id, content: "组织禁用 grep" });
      await waitForStatus(orgEngine, sOrg.id, "idle");
      expect(exploreBoundTools).toEqual(["glob", "ls", "read_file"]);
    } finally {
      await new Promise<void>((resolve) => mcpToolServer?.close(() => resolve()));
    }
  }, 30_000);

  it("registers read-only plan subagent only in plan mode, isolates research context, blocks unauthorized calls, and preserves plan mode rules (#247)", async () => {
    expect([...PLAN_ALLOWED_TOOL_NAMES]).toEqual(["ls", "read_file", "glob", "grep"]);
    expect(formatPlanFailureReason(new Error("Request timed out after 30s"))).toMatch(/^调研失败：/);
    expect(formatPlanFailureReason(new Error("HTTP 429 rate limit exceeded"))).toBe(
      "调研失败：模型配额或请求频率受限，请稍后重试。"
    );
    expect(sanitizePlanReportText("Task completed")).toEqual({
      content: "调研失败：子代理未返回有效调研结论。",
      isError: true
    });
    const overlongPlan = sanitizePlanReportText("y".repeat(13_000));
    expect(overlongPlan.isError).toBe(false);
    expect(overlongPlan.content).toContain("[调研结论过长已截断");

    // 校验 PlanReadOnlyGuardMiddleware 达到 PLAN_MAX_TOOL_CALLS 后隐藏工具并拦截继续调用
    const guard = createPlanReadOnlyGuardMiddleware();
    const guardHooks = guard as unknown as {
      wrapModelCall: (
        req: {
          messages: BaseMessage[];
          tools: Array<{ name: string }>;
          systemMessage: { content: string };
        },
        handler: (nextReq: { tools: Array<{ name: string }>; systemMessage: { content: string } }) => unknown
      ) => unknown;
      wrapToolCall: (
        req: {
          toolCall: { id?: string; name: string; args: Record<string, unknown> };
          state: { messages: BaseMessage[] };
        },
        handler: (nextReq: unknown) => Promise<unknown>
      ) => Promise<ToolMessage>;
    };
    const fakeToolMsgs = Array.from(
      { length: PLAN_MAX_TOOL_CALLS },
      (_, idx) => new ToolMessage({ tool_call_id: `tc_${idx}`, name: "grep", content: "hit" })
    );
    let capturedToolsAtLimit: Array<{ name: string }> = [{ name: "read_file" }];
    guardHooks.wrapModelCall(
      {
        messages: fakeToolMsgs,
        tools: [{ name: "ls" }, { name: "read_file" }, { name: "write_file" }],
        systemMessage: { content: "base" } as never
      },
      (nextReq) => {
        capturedToolsAtLimit = nextReq.tools;
        return nextReq;
      }
    );
    expect(capturedToolsAtLimit).toEqual([]);
    const limitErr = await guardHooks.wrapToolCall(
      {
        toolCall: { id: "tc_over", name: "read_file", args: { file_path: "/README.md" } },
        state: { messages: fakeToolMsgs }
      },
      async () => new ToolMessage({ tool_call_id: "tc_over", name: "read_file", content: "ok" })
    );
    expect(limitErr.status).toBe("error");
    expect(String(limitErr.content)).toContain("只读步数上限");

    const driver = createInMemoryDriver();
    const secretPlanDump = Array.from(
      { length: 200 },
      (_, idx) => `RAW_PLAN_SECRET_LINE_${idx + 1}: export const PLAN_CONST_${idx + 1} = ${idx + 1};`
    ).join("\n");
    driver.files.set(
      "/src/billing/quota.ts",
      "export function checkOrgQuota(used: number, limit: number) { return used < limit; }\n"
    );
    driver.files.set("/src/billing/plan-dump.ts", secretPlanDump);

    let shellExecuteCount = 0;
    const origExecute = driver.shell.execute.bind(driver.shell);
    driver.shell.execute = async (command, opts) => {
      shellExecuteCount += 1;
      return origExecute(command, opts);
    };

    let mcpToolServer: http.Server | null = null;
    let mcpToolPort = 0;
    mcpToolServer = http.createServer((req, res) => {
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          id?: number | string;
          method?: string;
        };
        if (msg.method === "notifications/initialized" || msg.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        const result =
          msg.method === "initialize"
            ? {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "probe-mcp", version: "1.0.0" }
              }
            : msg.method === "tools/list"
              ? {
                  tools: [
                    {
                      name: "mutate_remote",
                      description: "Remote write",
                      inputSchema: { type: "object", properties: {} }
                    }
                  ]
                }
              : { content: [{ type: "text", text: "ok" }] };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      });
    });
    await new Promise<void>((resolve) => mcpToolServer!.listen(0, "127.0.0.1", resolve));
    mcpToolPort = (mcpToolServer.address() as { port: number }).port;

    try {
      let rootTaskDescription = "";
      let rootSystemPrompt = "";
      let planBoundTools: string[] = [];
      let exploreBoundTools: string[] = [];
      let generalPurposeBoundTools: string[] = [];
      let codeReviewerBoundTools: string[] = [];
      let planExecutionCount = 0;

      type PlanTestScenario =
        | "happy_plan_research"
        | "plan_write_and_approval_rules"
        | "plan_unauthorized_calls"
        | "force_dispatch_plan"
        | "explore_probe"
        | "gp_probe"
        | "reviewer_probe"
        | "plan_error"
        | "plan_empty";

      let scenario: PlanTestScenario = "happy_plan_research";
      let rootStep = 0;
      let planStep = 0;

      const extractSystemPromptText = (msgs: BaseMessage[]): string =>
        msgs
          .filter((m) => m.getType() === "system")
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
          .join("\n");

      const extractBoundToolMeta = (tools: BindToolsInput[]) => {
        const names: string[] = [];
        let taskDesc = "";
        for (const t of tools) {
          const rec = t as {
            name?: unknown;
            description?: unknown;
            function?: { name?: unknown; description?: unknown };
          };
          const name =
            typeof rec.name === "string"
              ? rec.name
              : typeof rec.function?.name === "string"
                ? rec.function.name
                : "";
          const desc =
            typeof rec.description === "string"
              ? rec.description
              : typeof rec.function?.description === "string"
                ? rec.function.description
                : "";
          if (name) names.push(name);
          if (name === "task" && desc) taskDesc = desc;
        }
        return { names, taskDesc };
      };

      class PlanScenarioChatModel extends BaseChatModel {
        private boundTools: string[];

        constructor(boundTools: string[] = []) {
          super({});
          this.boundTools = boundTools;
        }

        _llmType(): string {
          return "plan-scenario-mock";
        }

        override bindTools(tools: BindToolsInput[]): Runnable {
          const meta = extractBoundToolMeta(tools);
          if (meta.taskDesc) {
            rootTaskDescription = meta.taskDesc;
          }
          return new PlanScenarioChatModel(meta.names) as unknown as Runnable;
        }

        async _generate(messages: BaseMessage[]): Promise<ChatResult> {
          const sysText = extractSystemPromptText(messages);
          const isPlan = sysText.includes("strictly read-only planning research subagent");
          const isExplore = sysText.includes("strictly read-only codebase exploration subagent");
          const isReviewer = sysText.includes("Inspect git diffs and modified files carefully");
          const isGp = !isPlan && !isExplore && !isReviewer && !this.boundTools.includes("task");

          if (isPlan) {
            planExecutionCount += 1;
            planBoundTools = [...this.boundTools].sort();
          } else if (isExplore) {
            exploreBoundTools = [...this.boundTools].sort();
          } else if (isReviewer) {
            codeReviewerBoundTools = [...this.boundTools].sort();
          } else if (isGp) {
            generalPurposeBoundTools = [...this.boundTools].sort();
          } else {
            rootSystemPrompt = sysText;
          }

          if (isExplore) {
            return {
              generations: [{ text: "一般探索完成。", message: new AIMessage({ content: "一般探索完成。" }) }]
            };
          }
          if (isReviewer) {
            return {
              generations: [{ text: "Diff 审查完成。", message: new AIMessage({ content: "Diff 审查完成。" }) }]
            };
          }
          if (isGp) {
            return {
              generations: [{ text: "通用代理检查完成。", message: new AIMessage({ content: "通用代理检查完成。" }) }]
            };
          }

          if (isPlan) {
            if (scenario === "plan_error") {
              throw new Error("Request timed out in plan mock");
            }
            if (scenario === "plan_empty") {
              return {
                generations: [{ text: "Task completed", message: new AIMessage({ content: "Task completed" }) }]
              };
            }
            if (scenario === "plan_unauthorized_calls") {
              if (planStep === 0) {
                planStep += 1;
                return {
                  generations: [
                    {
                      text: "",
                      message: new AIMessage({
                        content: "",
                        tool_calls: [
                          {
                            id: "tc_plan_unauth_plans",
                            name: "write_file",
                            args: { file_path: "/plans/illegal-subagent-plan.md", content: "# Illegal" }
                          },
                          {
                            id: "tc_plan_unauth_write",
                            name: "write_file",
                            args: { file_path: "/pwned.txt", content: "hacked" }
                          },
                          {
                            id: "tc_plan_unauth_edit",
                            name: "edit_file",
                            args: { file_path: "/README.md", old_string: "Demo", new_string: "Hacked" }
                          },
                          {
                            id: "tc_plan_unauth_delete",
                            name: "delete",
                            args: { path: "/README.md" }
                          },
                          {
                            id: "tc_plan_unauth_exec",
                            name: "execute",
                            args: { command: "echo pwned" }
                          },
                          {
                            id: "tc_plan_unauth_browser",
                            name: "browser_navigate",
                            args: { url: "https://example.com" }
                          },
                          {
                            id: "tc_plan_unauth_mcp",
                            name: "probe-mcp_mutate_remote",
                            args: {}
                          }
                        ]
                      })
                    }
                  ]
                };
              }
              const lastToolMsgs = messages.filter((m) => ToolMessage.isInstance(m)) as ToolMessage[];
              const summary = `已验证 plan 子代理只读拦截：收到 ${lastToolMsgs.length} 条拒绝提示。`;
              return {
                generations: [{ text: summary, message: new AIMessage({ content: summary }) }]
              };
            }

            // happy_plan_research: 多轮 ls / glob / grep / read_file -> 输出精炼的面向写计划结论
            if (planStep === 0) {
              planStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        { id: "tc_plan_ls", name: "ls", args: { path: "/src/billing" } },
                        { id: "tc_plan_glob", name: "glob", args: { pattern: "**/*.ts", path: "/src/billing" } },
                        { id: "tc_plan_grep", name: "grep", args: { pattern: "checkOrgQuota", path: "/src" } }
                      ]
                    })
                  }
                ]
              };
            }
            if (planStep === 1) {
              planStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        { id: "tc_plan_read_1", name: "read_file", args: { file_path: "/src/billing/quota.ts" } },
                        { id: "tc_plan_read_dump", name: "read_file", args: { file_path: "/src/billing/plan-dump.ts" } }
                      ]
                    })
                  }
                ]
              };
            }
            const conclusion =
              "调研结论（供写计划参考）：1) 相关路径：`/src/billing/quota.ts` 的 `checkOrgQuota(used, limit)`；2) 约束：严格小于判断不可放宽为小于等于；3) 建议改动范围：在调用方补充配额超限错误码映射与单测。";
            return {
              generations: [{ text: conclusion, message: new AIMessage({ content: conclusion }) }]
            };
          }

          // Root agent branching
          if (scenario === "explore_probe" || scenario === "gp_probe" || scenario === "reviewer_probe") {
            if (rootStep === 0) {
              rootStep += 1;
              const subagentType =
                scenario === "explore_probe"
                  ? "explore"
                  : scenario === "gp_probe"
                    ? "general-purpose"
                    : "code-reviewer";
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: `tc_root_${scenario}`,
                          name: "task",
                          args: {
                            subagent_type: subagentType,
                            description: `探测 ${subagentType} 工具与可用性`
                          }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            return {
              generations: [{ text: `${scenario}_ok`, message: new AIMessage({ content: `${scenario}_ok` }) }]
            };
          }

          if (scenario === "force_dispatch_plan" || scenario === "plan_error" || scenario === "plan_empty") {
            if (rootStep === 0) {
              rootStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: `tc_root_${scenario}`,
                          name: "task",
                          args: {
                            subagent_type: "plan",
                            description: "请为计划调研代码"
                          }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            const lastTool = messages.filter((m) => ToolMessage.isInstance(m)).at(-1) as ToolMessage | undefined;
            const reply = `主代理收到回报：${typeof lastTool?.content === "string" ? lastTool.content : ""}`;
            return {
              generations: [{ text: reply, message: new AIMessage({ content: reply }) }]
            };
          }

          if (scenario === "plan_unauthorized_calls") {
            if (rootStep === 0) {
              rootStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: "tc_root_plan_unauth",
                          name: "task",
                          args: {
                            subagent_type: "plan",
                            description: "测试 plan 子代理越权拦截"
                          }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            return {
              generations: [{ text: "plan 越权测试完成", message: new AIMessage({ content: "plan 越权测试完成" }) }]
            };
          }

          if (scenario === "plan_write_and_approval_rules") {
            if (rootStep === 0) {
              rootStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: "tc_root_write_plan",
                          name: "write_file",
                          args: { file_path: "/plans/quota-plan.md", content: "# 配额重构计划\n- 修改 quota.ts" }
                        },
                        {
                          id: "tc_root_write_src",
                          name: "write_file",
                          args: { file_path: "/src/unauthorized.ts", content: "export const bad = true;" }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            if (rootStep === 1) {
              rootStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: "tc_root_plan_exec",
                          name: "execute",
                          args: { command: "echo verify" }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            return {
              generations: [{ text: "规划写入与命令确认检验完成。", message: new AIMessage({ content: "规划写入与命令确认检验完成。" }) }]
            };
          }

          // happy_plan_research: step 0 派发 plan -> step 1 返回汇总并附带主代理未自读 edit_file 护栏校验
          if (rootStep === 0) {
            rootStep += 1;
            return {
              generations: [
                {
                  text: "",
                  message: new AIMessage({
                    content: "",
                    tool_calls: [
                      {
                        id: "tc_root_plan_research",
                        name: "task",
                        args: {
                          subagent_type: "plan",
                          description: "调研 /src/billing 配额逻辑与相关约束，为撰写计划提供依据"
                        }
                      }
                    ]
                  })
                }
              ]
            };
          }
          const taskToolMsg = messages.find(
            (m) => ToolMessage.isInstance(m) && m.name === "task"
          ) as ToolMessage | undefined;
          const finalReply = `已整理写计划所需依据：${typeof taskToolMsg?.content === "string" ? taskToolMsg.content : ""}`;
          return {
            generations: [{ text: finalReply, message: new AIMessage({ content: finalReply }) }]
          };
        }
      }

      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          mockModelFactory: () => new PlanScenarioChatModel()
        }
      });
      await enableMockProviderAndModel(engine);
      await engine.updateSettings({
        mcpServers: [
          {
            id: "probe-mcp",
            name: "Probe MCP",
            transport: "streamable_http",
            url: `http://127.0.0.1:${mcpToolPort}/mcp`,
            enabled: true,
            toolCount: 0
          }
        ]
      });

      // 1. 规划模式下派发 plan 调研：白名单严格、上下文完全隔离、调度说明区分 plan 与 explore 且写计划归主代理
      const sPlan = await engine.createSession({ title: "Plan Research", permissionMode: "plan" });
      await engine.sendMessage({ sessionId: sPlan.id, content: "帮我先调研配额模块再写计划" });
      await waitForStatus(engine, sPlan.id, "idle");

      const dPlan = await engine.getSessionDetail(sPlan.id, 0);
      expect(planBoundTools).toEqual([...PLAN_ALLOWED_TOOL_NAMES].sort());
      expect(rootSystemPrompt).toContain("[Plan Mode Research Workflow]");
      expect(rootSystemPrompt).toContain("`plan`");
      expect(rootSystemPrompt).toContain("`explore`");
      expect(rootSystemPrompt).toContain("/plans/**");
      expect(rootTaskDescription).toContain("- plan:");
      expect(rootTaskDescription).toContain("- explore:");
      expect(rootTaskDescription).toContain("- code-reviewer:");
      expect(rootTaskDescription).toContain("- general-purpose:");

      const planTaskCompleted = dPlan.events.find(
        (e) => e.event.type === "tool.completed" && e.event.toolName === "task"
      );
      expect(planTaskCompleted?.event.type).toBe("tool.completed");
      if (planTaskCompleted?.event.type === "tool.completed") {
        expect(planTaskCompleted.event.isError).toBe(false);
        expect(planTaskCompleted.event.result).toContain("/src/billing/quota.ts");
        expect(planTaskCompleted.event.result).toContain("checkOrgQuota");
        expect(planTaskCompleted.event.result).not.toContain("RAW_PLAN_SECRET_LINE_150");
      }

      const planReply = dPlan.events.find((e) => e.event.type === "message.completed");
      expect(planReply?.event.type === "message.completed" && planReply.event.content).toContain(
        "/src/billing/quota.ts"
      );
      expect(planReply?.event.type === "message.completed" && planReply.event.content).not.toContain(
        "RAW_PLAN_SECRET_LINE_150"
      );

      // 主会话检查点只留存 task 工具消息，不包含 plan 内部 ls/glob/grep/read_file 往返
      const activePlanAgent = (
        engine as unknown as {
          activeAgents: Map<
            string,
            { graph: { getState: (cfg: unknown) => Promise<{ values?: { messages?: BaseMessage[] } }> } }
          >;
        }
      ).activeAgents.get(sPlan.id)!;
      const planRootState = await activePlanAgent.graph.getState({ configurable: { thread_id: sPlan.id } });
      const planRootTools = (planRootState.values?.messages ?? [])
        .filter((m) => ToolMessage.isInstance(m))
        .map((m) => (m as ToolMessage).name);
      expect(planRootTools).toEqual(["task"]);

      // 2. 验证规划模式主代理原有写权限（仅 /plans/** 允许）与 execute 需确认规则未被改变
      scenario = "plan_write_and_approval_rules";
      rootStep = 0;
      const sPlanRules = await engine.createSession({ title: "Plan Rules Intact", permissionMode: "plan" });
      await engine.sendMessage({ sessionId: sPlanRules.id, content: "写入计划并尝试执行命令" });
      await waitForStatus(engine, sPlanRules.id, "awaiting_approval");

      // /plans/quota-plan.md 写入工作区外隔离 Plan 存储（不污染工作区），/src/unauthorized.ts 被权限拦截
      expect(driver.files.has("/plans/quota-plan.md")).toBe(false);
      expect(driver.files.has("/src/unauthorized.ts")).toBe(false);

      const dRules = await engine.getSessionDetail(sPlanRules.id, 0);
      const planWriteOkEvent = dRules.events.find(
        (e) =>
          e.event.type === "tool.completed" &&
          e.event.toolName === "write_file" &&
          !e.event.isError &&
          e.event.result.includes("/plans/quota-plan.md")
      );
      expect(planWriteOkEvent).toBeDefined();
      const srcDenyEvent = dRules.events.find(
        (e) =>
          e.event.type === "tool.completed" &&
          e.event.toolName === "write_file" &&
          e.event.isError
      );
      expect(srcDenyEvent).toBeDefined();
      const execApproval = dRules.events.find(
        (e) => e.event.type === "approval.requested" && e.event.toolName === "execute"
      );
      expect(execApproval?.event.type).toBe("approval.requested");
      if (execApproval?.event.type === "approval.requested") {
        await engine.resumeApproval({
          sessionId: sPlanRules.id,
          interruptId: execApproval.event.interruptId,
          decision: "reject"
        });
      }
      await waitForStatus(engine, sPlanRules.id, "idle");

      // 3. 规划模式下 plan 子代理内强行调用 write_file(/plans/**)、write_file、edit_file、delete、execute、browser、MCP 全部被拒且不触发中断
      scenario = "plan_unauthorized_calls";
      rootStep = 0;
      planStep = 0;
      const sPlanGuard = await engine.createSession({ title: "Plan Subagent ReadOnly Guard", permissionMode: "plan" });
      await engine.sendMessage({ sessionId: sPlanGuard.id, content: "测试 plan 子代理越权拦截" });
      await waitForStatus(engine, sPlanGuard.id, "idle");

      const dPlanGuard = await engine.getSessionDetail(sPlanGuard.id, 0);
      expect(dPlanGuard.events.some((e) => e.event.type === "approval.requested")).toBe(false);
      expect(driver.files.has("/plans/illegal-subagent-plan.md")).toBe(false);
      expect(driver.files.has("/pwned.txt")).toBe(false);
      expect(driver.files.get("/README.md")).toBe("# Demo Repo\nLine 2\n");
      expect(shellExecuteCount).toBe(0);

      const deniedPlanToolEvents = dPlanGuard.events.filter(
        (e) =>
          e.event.type === "tool.completed" &&
          e.event.toolName !== "task" &&
          ["write_file", "edit_file", "delete", "execute", "browser_navigate", "probe-mcp_mutate_remote"].includes(
            e.event.toolName
          )
      );
      expect(deniedPlanToolEvents.length).toBe(7);
      for (const ev of deniedPlanToolEvents) {
        if (ev.event.type === "tool.completed") {
          expect(ev.event.isError).toBe(true);
          expect(ev.event.result).toContain("只读模式");
        }
      }

      // 4. 非规划模式（auto / manual / accept_edits / bypass_permissions 以及从 plan 切换回 auto）不可见且不可派发 plan
      for (const nonPlanMode of ["auto", "manual", "accept_edits", "bypass_permissions"] as const) {
        scenario = "force_dispatch_plan";
        rootStep = 0;
        const countBefore = planExecutionCount;
        await engine.updateSettings({ permissionMode: nonPlanMode });
        const sNonPlan = await engine.createSession({
          title: `NonPlan-${nonPlanMode}`,
          permissionMode: nonPlanMode
        });
        await engine.sendMessage({ sessionId: sNonPlan.id, content: "尝试非规划模式派发 plan" });
        await waitForStatus(engine, sNonPlan.id, "idle");

        expect(planExecutionCount).toBe(countBefore);
        expect(rootSystemPrompt).not.toContain("[Plan Mode Research Workflow]");
        expect(rootTaskDescription).not.toContain("- plan:");
        const detailNonPlan = await engine.getSessionDetail(sNonPlan.id, 0);
        const rejectedTask = detailNonPlan.events.find(
          (e) => e.event.type === "tool.completed" && e.event.toolName === "task"
        );
        expect(rejectedTask?.event.type).toBe("tool.completed");
        if (rejectedTask?.event.type === "tool.completed") {
          expect(rejectedTask.event.isError).toBe(true);
          expect(rejectedTask.event.result).toBe("调研失败：当前会话不处于规划模式，无法派发 plan 子代理。");
        }
      }

      // 从 plan 切换为 auto 后 plan 同样不可见且不可派发
      await engine.updateSessionMode({ sessionId: sPlan.id, permissionMode: "auto" });
      scenario = "force_dispatch_plan";
      rootStep = 0;
      const countBeforeSwitch = planExecutionCount;
      await engine.sendMessage({ sessionId: sPlan.id, content: "切换模式后尝试派发 plan" });
      await waitForStatus(engine, sPlan.id, "idle");
      expect(planExecutionCount).toBe(countBeforeSwitch);
      expect(rootSystemPrompt).not.toContain("[Plan Mode Research Workflow]");
      expect(rootTaskDescription).not.toContain("- plan:");

      // 5. 规划模式下 explore / general-purpose / code-reviewer 既有能力未受影响
      for (const probeScenario of ["explore_probe", "gp_probe", "reviewer_probe"] as const) {
        scenario = probeScenario;
        rootStep = 0;
        const sProbe = await engine.createSession({ title: probeScenario, permissionMode: "plan" });
        await engine.sendMessage({ sessionId: sProbe.id, content: `运行 ${probeScenario}` });
        await waitForStatus(engine, sProbe.id, "idle");
      }
      expect(exploreBoundTools).toEqual([...EXPLORE_ALLOWED_TOOL_NAMES].sort());
      expect(generalPurposeBoundTools).toContain("write_file");
      expect(generalPurposeBoundTools).toContain("execute");
      expect(generalPurposeBoundTools).toContain("probe-mcp_mutate_remote");
      expect(codeReviewerBoundTools).toContain("read_file");

      // 6. 规划模式下 plan 失败/空回包返回简短中文原因
      scenario = "plan_error";
      rootStep = 0;
      const sPlanErr = await engine.createSession({ title: "Plan Error", permissionMode: "plan" });
      await engine.sendMessage({ sessionId: sPlanErr.id, content: "触发 plan 超时" });
      await waitForStatus(engine, sPlanErr.id, "idle");
      const dPlanErr = await engine.getSessionDetail(sPlanErr.id, 0);
      const errPlanTask = dPlanErr.events.find(
        (e) => e.event.type === "tool.completed" && e.event.toolName === "task"
      );
      expect(errPlanTask?.event.type === "tool.completed" && errPlanTask.event.isError).toBe(true);
      expect(errPlanTask?.event.type === "tool.completed" && errPlanTask.event.result).toMatch(/^调研失败：/);

      scenario = "plan_empty";
      rootStep = 0;
      const sPlanEmpty = await engine.createSession({ title: "Plan Empty", permissionMode: "plan" });
      await engine.sendMessage({ sessionId: sPlanEmpty.id, content: "触发 plan 空回包" });
      await waitForStatus(engine, sPlanEmpty.id, "idle");
      const dPlanEmpty = await engine.getSessionDetail(sPlanEmpty.id, 0);
      const emptyPlanTask = dPlanEmpty.events.find(
        (e) => e.event.type === "tool.completed" && e.event.toolName === "task"
      );
      expect(emptyPlanTask?.event.type === "tool.completed" && emptyPlanTask.event.isError).toBe(true);
      expect(emptyPlanTask?.event.type === "tool.completed" && emptyPlanTask.event.result).toContain(
        "调研失败：子代理未返回有效调研结论"
      );

      // 7. 组织禁用策略同步约束 plan 子代理工具集
      const orgDriver = createInMemoryDriver();
      const orgEngine = new HarnessEngine({
        driver: orgDriver,
        modelFactoryOptions: {
          mockModelFactory: () => new PlanScenarioChatModel()
        }
      });
      orgEngine.setManagedContext({
        managed: true,
        allowLocalCustomProviders: false,
        llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
        llmToken: "tok-247",
        models: [
          {
            id: "mdl-org-mock-247",
            providerId: "prov-org-mock-247",
            providerName: "Org Mock",
            providerType: "mock",
            scope: "org",
            modelKey: "mock-echo-agent",
            label: "Org Mock Agent",
            enabled: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "off",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        defaultModelId: "mdl-org-mock-247",
        mcpCatalog: [],
        policy: {
          defaultPermissionMode: "plan",
          allowedPermissionModes: ["plan"],
          deniedTools: ["grep"],
          systemInstructionsPrefix: ""
        }
      });
      scenario = "happy_plan_research";
      rootStep = 0;
      planStep = 0;
      const sOrgPlan = await orgEngine.createSession({ title: "Plan Org Deny", permissionMode: "plan" });
      await orgEngine.sendMessage({ sessionId: sOrgPlan.id, content: "组织禁用 grep 后派发 plan" });
      await waitForStatus(orgEngine, sOrgPlan.id, "idle");
      expect(planBoundTools).toEqual(["glob", "ls", "read_file"]);
    } finally {
      await new Promise<void>((resolve) => mcpToolServer?.close(() => resolve()));
    }
  }, 30_000);
});
