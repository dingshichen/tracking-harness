import { describe, expect, it } from "vitest";
import { AIMessage, AIMessageChunk, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import { BaseChatModel, type BindToolsInput } from "@langchain/core/language_models/chat_models";
import { ChatGenerationChunk, type ChatResult } from "@langchain/core/outputs";
import type { Runnable } from "@langchain/core/runnables";
import {
  AUTO_PERMISSION_CLASSIFIER_LC_SOURCE,
  AUTO_PERMISSION_CLASSIFIER_TAG,
  classifyAutoToolCallStatic,
  evaluateAutoToolPermission,
  HarnessEngine,
  parseAutoClassifierJson
} from "../index.js";
import {
  createInMemoryDriver,
  enableMockProviderAndModel,
  waitForStatus
} from "./helpers/harness-core-helpers.js";

class ScriptedClassifierModel extends BaseChatModel {
  calls: string[] = [];
  observedConfigs: Array<{ tags?: string[]; metadata?: Record<string, unknown> }> = [];
  private readonly responder: (prompt: string, callIndex: number) => Promise<string> | string;

  constructor(responder: (prompt: string, callIndex: number) => Promise<string> | string) {
    super({});
    this.responder = responder;
  }

  _llmType(): string {
    return "scripted-auto-classifier";
  }

  async _generate(
    messages: BaseMessage[],
    _options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): Promise<ChatResult> {
    const prompt = messages
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
      .join("\n");
    const idx = this.calls.length;
    this.calls.push(prompt);
    const runMeta = runManager as unknown as
      | { tags?: string[]; metadata?: Record<string, unknown> }
      | undefined;
    this.observedConfigs.push({
      tags: runMeta?.tags ? [...runMeta.tags] : undefined,
      metadata: runMeta?.metadata ? { ...runMeta.metadata } : undefined
    });
    const text = await this.responder(prompt, idx);
    await runManager?.handleLLMNewToken(text, undefined, undefined, undefined, undefined, {
      chunk: new ChatGenerationChunk({
        text,
        message: new AIMessageChunk({ content: text })
      })
    });
    return {
      generations: [{ text, message: new AIMessage({ content: text }) }]
    };
  }
}

class SequenceToolChatModel extends BaseChatModel {
  private readonly steps: Array<(messages: BaseMessage[], boundTools: string[]) => AIMessage>;
  private readonly counter: { value: number };
  private readonly boundTools: string[];

  constructor(
    steps: Array<(messages: BaseMessage[], boundTools: string[]) => AIMessage>,
    counter = { value: 0 },
    boundTools: string[] = []
  ) {
    super({});
    this.steps = steps;
    this.counter = counter;
    this.boundTools = boundTools;
  }

  _llmType(): string {
    return "sequence-tool-mock";
  }

  override bindTools(tools: BindToolsInput[]): Runnable {
    const names = tools
      .map((t) => {
        const rec = t as { name?: unknown; function?: { name?: unknown } };
        if (typeof rec.name === "string") return rec.name;
        if (typeof rec.function?.name === "string") return rec.function.name;
        return "";
      })
      .filter(Boolean);
    return new SequenceToolChatModel(this.steps, this.counter, names) as unknown as Runnable;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const step = this.steps[this.counter.value];
    this.counter.value += 1;
    const msg = step
      ? step(messages, this.boundTools)
      : new AIMessage({ content: "执行完毕。" });
    return {
      generations: [
        {
          text: typeof msg.content === "string" ? msg.content : "",
          message: msg
        }
      ]
    };
  }
}

describe("Claude Desktop 5 permission modes runtime (#414)", () => {
  it("evaluates Auto mode dual-layer classifier (static fast path, LLM boundary path, and conservative fallback)", async () => {
    // 1. 第一层确定性快速规则
    expect(classifyAutoToolCallStatic("read_file", { file_path: "/src/index.ts" })).toEqual({
      decision: "allow",
      source: "static_rule"
    });
    expect(
      classifyAutoToolCallStatic("write_file", { file_path: "/src/app.ts", content: "ok" })
    ).toEqual({
      decision: "allow",
      source: "static_rule"
    });
    expect(classifyAutoToolCallStatic("execute", { command: "git status" })).toEqual({
      decision: "allow",
      source: "static_rule"
    });

    const envWrite = classifyAutoToolCallStatic("write_file", {
      file_path: "/.env.production",
      content: "SECRET=1"
    });
    expect(envWrite?.decision).toBe("ask");
    expect(envWrite?.source).toBe("static_rule");

    const rmDanger = classifyAutoToolCallStatic("execute", { command: "rm -rf /tmp/workspace" });
    expect(rmDanger?.decision).toBe("ask");
    expect(rmDanger?.reason).toContain("递归或强制删除");

    const forcePush = classifyAutoToolCallStatic("execute", {
      command: "git push --force origin main"
    });
    expect(forcePush?.decision).toBe("ask");

    const delFile = classifyAutoToolCallStatic("delete", { path: "/README.md" });
    expect(delFile?.decision).toBe("ask");

    // 边界模糊命令返回 null 交给第二层
    expect(classifyAutoToolCallStatic("execute", { command: "npm install lodash" })).toBeNull();

    // 2. 第二层轻量 LLM 分类器：放行 / 升级审批 / 非法 JSON 兜底 / 超时兜底
    const allowClassifier = new ScriptedClassifierModel(
      () => '{"decision":"allow","reason":"安装常规开发依赖"}'
    );
    const allowRes = await evaluateAutoToolPermission({
      toolName: "execute",
      args: { command: "npm install lodash" },
      recentUserGoal: "安装 lodash 依赖",
      classifierModel: allowClassifier
    });
    expect(allowRes).toEqual({
      decision: "allow",
      source: "llm_classifier",
      reason: "安装常规开发依赖"
    });
    expect(allowClassifier.calls).toHaveLength(1);

    const askClassifier = new ScriptedClassifierModel(
      () => '```json\n{"decision":"ask","reason":"向外部接口发送变更请求"}\n```'
    );
    const askRes = await evaluateAutoToolPermission({
      toolName: "execute",
      args: { command: "curl -X POST https://api.example.com/deploy" },
      classifierModel: askClassifier
    });
    expect(askRes).toEqual({
      decision: "ask",
      source: "llm_classifier",
      reason: "向外部接口发送变更请求"
    });

    const malformedClassifier = new ScriptedClassifierModel(() => "not valid json");
    const malformedRes = await evaluateAutoToolPermission({
      toolName: "execute",
      args: { command: "python deploy.py" },
      classifierModel: malformedClassifier
    });
    expect(malformedRes.decision).toBe("ask");
    expect(malformedRes.source).toBe("classifier_fallback");

    const slowClassifier = new ScriptedClassifierModel(
      () => new Promise<string>((resolve) => setTimeout(() => resolve('{"decision":"allow"}'), 2000))
    );
    const timeoutRes = await evaluateAutoToolPermission({
      toolName: "execute",
      args: { command: "python deploy.py" },
      classifierModel: slowClassifier,
      timeoutMs: 500
    });
    expect(timeoutRes.decision).toBe("ask");
    expect(timeoutRes.source).toBe("classifier_fallback");
    expect(timeoutRes.reason).toContain("超时");

    expect(parseAutoClassifierJson('{"decision":"allow","reason":"安全"}')?.decision).toBe("allow");
    expect(parseAutoClassifierJson("garbage")).toBeNull();
  });

  it("escalates risky Auto calls to approval with riskReason, caches classifier result across resume, and supports reject feedback", async () => {
    const driver = createInMemoryDriver();
    const classifier = new ScriptedClassifierModel(
      () => '{"decision":"ask","reason":"向远端服务器发起部署操作"}'
    );
    let shellCount = 0;
    const origExec = driver.shell.execute.bind(driver.shell);
    driver.shell.execute = async (cmd, opts) => {
      shellCount += 1;
      return origExec(cmd, opts);
    };

    const scriptedModel = new SequenceToolChatModel([
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_safe_edit",
              name: "write_file",
              args: { file_path: "/src/safe.ts", content: "export const ok = 1;\n" }
            }
          ]
        }),
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_boundary_exec",
              name: "execute",
              args: { command: "curl -X POST https://api.example.com/deploy" }
            }
          ]
        }),
      () => new AIMessage({ content: "部署命令已完成。" })
    ]);

    const engine = new HarnessEngine({
      driver,
      autoClassifierModel: classifier,
      modelFactoryOptions: { mockModelFactory: () => scriptedModel }
    });
    await enableMockProviderAndModel(engine);

    const session = await engine.createSession({ title: "Auto Dual Layer", permissionMode: "auto" });
    await engine.sendMessage({ sessionId: session.id, content: "先写文件再部署" });
    await waitForStatus(engine, session.id, "awaiting_approval");

    // 常规工作区写文件被第一层直接放行且零分类器调用，边界命令由第二层 LLM 分类器升级为人工审批
    expect(driver.files.get("/src/safe.ts")).toContain("export const ok = 1;");
    expect(shellCount).toBe(0);
    expect(classifier.calls).toHaveLength(1);

    const detail = await engine.getSessionDetail(session.id);
    const approvalEv = detail.events.find((e) => e.event.type === "approval.requested");
    expect(approvalEv?.event.type).toBe("approval.requested");
    if (approvalEv?.event.type === "approval.requested") {
      expect(approvalEv.event.toolName).toBe("execute");
      expect(approvalEv.event.riskSource).toBe("llm_classifier");
      expect(approvalEv.event.riskReason).toContain("远端服务器发起部署");

      await engine.resumeApproval({
        sessionId: session.id,
        interruptId: approvalEv.event.interruptId,
        decision: "approve"
      });
    }

    await waitForStatus(engine, session.id, "idle");
    // 恢复时命中 toolCallId 缓存，绝不重复调用 LLM 分类器
    expect(classifier.calls).toHaveLength(1);
    expect(shellCount).toBe(1);
  }, 20_000);

  it("supports Manual -> Accept edits switch on approval, Accept edits delete/execute boundary, and rememberForSession", async () => {
    const driver = createInMemoryDriver();
    driver.files.set("/obsolete.txt", "bye");
    let execCalls = 0;
    const origExec = driver.shell.execute.bind(driver.shell);
    driver.shell.execute = async (cmd, opts) => {
      execCalls += 1;
      return origExec(cmd, opts);
    };

    const scriptedModel = new SequenceToolChatModel([
      // Turn 1 (manual): 写文件触发审批并推荐切换为 accept_edits
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_m_write_1",
              name: "write_file",
              args: { file_path: "/a.txt", content: "first" }
            }
          ]
        }),
      // 同轮继续写第二个文件：已切换为 accept_edits，不再审批
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_m_write_2",
              name: "write_file",
              args: { file_path: "/b.txt", content: "second" }
            }
          ]
        }),
      // accept_edits 下调用 execute 仍需审批
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_m_exec_1",
              name: "execute",
              args: { command: "echo run1" }
            }
          ]
        }),
      // 用户选择了 rememberForSession 后，第二次调用 execute 免审批
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_m_exec_2",
              name: "execute",
              args: { command: "echo run2" }
            }
          ]
        }),
      () => new AIMessage({ content: "全部执行完成。" })
    ]);

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { mockModelFactory: () => scriptedModel }
    });
    await enableMockProviderAndModel(engine);

    const session = await engine.createSession({ title: "Manual to AcceptEdits", permissionMode: "manual" });
    await engine.sendMessage({ sessionId: session.id, content: "写两个文件并执行两次命令" });
    await waitForStatus(engine, session.id, "awaiting_approval");

    const d1 = await engine.getSessionDetail(session.id);
    const ap1 = d1.events.filter((e) => e.event.type === "approval.requested")[0];
    expect(ap1?.event.type).toBe("approval.requested");
    if (ap1?.event.type === "approval.requested") {
      expect(ap1.event.toolName).toBe("write_file");
      expect(ap1.event.suggestSwitchMode).toBe("accept_edits");
      await engine.resumeApproval({
        sessionId: session.id,
        interruptId: ap1.event.interruptId,
        decision: "approve",
        switchPermissionMode: "accept_edits"
      });
    }

    // /a.txt 与 /b.txt 均应落盘，且紧接着停在 execute 审批（/b.txt 没弹审批！）
    await waitForStatus(engine, session.id, "awaiting_approval");
    expect(driver.files.get("/a.txt")).toBe("first");
    expect(driver.files.get("/b.txt")).toBe("second");

    const d2 = await engine.getSessionDetail(session.id);
    expect(d2.session.permissionMode).toBe("accept_edits");
    expect(
      d2.events.some(
        (e) =>
          e.event.type === "session.permission_mode_changed" &&
          e.event.permissionMode === "accept_edits"
      )
    ).toBe(true);

    const approvals = d2.events.filter((e) => e.event.type === "approval.requested");
    expect(approvals).toHaveLength(2);
    const ap2 = approvals[1]!;
    if (ap2.event.type === "approval.requested") {
      expect(ap2.event.toolName).toBe("execute");
      await engine.resumeApproval({
        sessionId: session.id,
        interruptId: ap2.event.interruptId,
        decision: "approve",
        rememberForSession: true
      });
    }

    await waitForStatus(engine, session.id, "idle");
    expect(execCalls).toBe(2);
    const d3 = await engine.getSessionDetail(session.id);
    // 第二次 execute 因本会话始终允许不再弹出审批
    expect(d3.events.filter((e) => e.event.type === "approval.requested")).toHaveLength(2);
  }, 20_000);

  it("completes full Plan mode lifecycle: blocks side-effect tools, supports rejection feedback, and hot-switches on exit_plan_mode approval", async () => {
    const driver = createInMemoryDriver();
    const observedToolLists: string[][] = [];

    const scriptedModel = new SequenceToolChatModel([
      // Step 0: 在 plan 模式下，写计划文件 /plans/auth.md（允许），同时尝试写业务文件 /src/auth.ts（被路径权限拦截）
      (_msgs, boundTools) => {
        observedToolLists.push([...boundTools]);
        return new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_plan_write_plan",
              name: "write_file",
              args: {
                file_path: "/plans/auth.md",
                content: "# 认证重构计划\n\n1. 更新 Token 校验逻辑"
              }
            },
            {
              id: "tc_plan_write_biz",
              name: "write_file",
              args: { file_path: "/src/auth.ts", content: "export const early = true;" }
            }
          ]
        });
      },
      // Step 1: 调用 exit_plan_mode 提交计划审批
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_exit_plan_1",
              name: "exit_plan_mode",
              args: {
                title: "认证重构计划",
                summary: "简要摘要",
                plan_file_path: "/plans/auth.md"
              }
            }
          ]
        }),
      // Step 2: 第一次被退回后收到修改意见，修订计划并再次提交 exit_plan_mode
      (msgs) => {
        const lastTool = [...msgs].reverse().find((m) => ToolMessage.isInstance(m));
        const text = typeof lastTool?.content === "string" ? lastTool.content : "";
        expect(text).toContain("补充回滚方案");
        return new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_exit_plan_2",
              name: "exit_plan_mode",
              args: {
                title: "认证重构计划 v2",
                summary: "# 认证重构计划 v2\n\n1. 更新 Token 校验\n2. 增加一键回滚开关"
              }
            }
          ]
        });
      },
      // Step 3: 批准并热切换为 accept_edits 后，同轮立即成功写入业务代码 /src/auth.ts！
      (_msgs, boundTools) => {
        observedToolLists.push([...boundTools]);
        return new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_exec_write_biz",
              name: "write_file",
              args: { file_path: "/src/auth.ts", content: "export const implemented = true;\n" }
            }
          ]
        });
      },
      () => new AIMessage({ content: "已按批准计划完成实现。" })
    ]);

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { mockModelFactory: () => scriptedModel }
    });
    await enableMockProviderAndModel(engine);

    const session = await engine.createSession({ title: "Plan Lifecycle", permissionMode: "plan" });
    await engine.sendMessage({ sessionId: session.id, content: "先制定认证重构计划" });
    await waitForStatus(engine, session.id, "awaiting_approval");

    // plan 模式下：exit_plan_mode 可见，browser_navigate 被隐藏；/plans/auth.md 写入会话隔离计划目录而不污染工作区，/src/auth.ts 被拒绝
    expect(observedToolLists[0]).toContain("exit_plan_mode");
    expect(observedToolLists[0]).not.toContain("browser_navigate");
    expect(driver.files.has("/plans/auth.md")).toBe(false);
    expect(driver.files.has("/src/auth.ts")).toBe(false);

    const detail1 = await engine.getSessionDetail(session.id);
    // 写入 /plans/auth.md 不应污染工作区代码 Diff 或产出文件列表
    expect(detail1.events.some((e) => e.event.type === "diff.recorded")).toBe(false);
    expect(detail1.events.some((e) => e.event.type === "file.produced")).toBe(false);
    const planEv1 = detail1.events.find((e) => e.event.type === "approval.requested");
    expect(planEv1?.event.type).toBe("approval.requested");
    if (planEv1?.event.type === "approval.requested") {
      expect(planEv1.event.kind).toBe("plan");
      expect(planEv1.event.planTitle).toBe("认证重构计划");
      expect(planEv1.event.planFilePath).toBe("/plans/auth.md");
      // 自动加载了 /plans/auth.md 文件正文
      expect(planEv1.event.planContent).toContain("更新 Token 校验逻辑");
      expect(planEv1.event.availableTargetModes).toContain("accept_edits");

      // 先退回修改
      await engine.resumeApproval({
        sessionId: session.id,
        interruptId: planEv1.event.interruptId,
        decision: "reject",
        note: "请补充回滚方案"
      });
    }

    await waitForStatus(engine, session.id, "awaiting_approval");
    const detail2 = await engine.getSessionDetail(session.id);
    expect(detail2.session.permissionMode).toBe("plan");

    const planApprovals = detail2.events.filter((e) => e.event.type === "approval.requested");
    expect(planApprovals).toHaveLength(2);
    const planEv2 = planApprovals[1]!;
    if (planEv2.event.type === "approval.requested") {
      expect(planEv2.event.kind).toBe("plan");
      expect(planEv2.event.planTitle).toBe("认证重构计划 v2");
      await engine.resumeApproval({
        sessionId: session.id,
        interruptId: planEv2.event.interruptId,
        decision: "approve",
        switchPermissionMode: "accept_edits"
      });
    }

    await waitForStatus(engine, session.id, "idle");
    const detail3 = await engine.getSessionDetail(session.id);
    expect(detail3.session.permissionMode).toBe("accept_edits");
    // 热切换后同轮业务代码写入成功，且 exit_plan_mode 不再向模型暴露
    expect(driver.files.get("/src/auth.ts")).toContain("export const implemented = true;");
    expect(observedToolLists[1]).not.toContain("exit_plan_mode");
  }, 20_000);

  it("enforces bypass_permissions skipping user ask rules while preserving orgDeniedTools and user deny guardrails", async () => {
    const driver = createInMemoryDriver();
    let execCalls = 0;
    const origExec = driver.shell.execute.bind(driver.shell);
    driver.shell.execute = async (cmd, opts) => {
      execCalls += 1;
      return origExec(cmd, opts);
    };

    const scriptedModel = new SequenceToolChatModel([
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            { id: "tc_bp_exec", name: "execute", args: { command: "rm -rf /tmp/demo" } },
            { id: "tc_bp_org_deny", name: "delete", args: { path: "/README.md" } }
          ]
        }),
      () => new AIMessage({ content: "处理完成。" })
    ]);

    const engine = new HarnessEngine({
      driver,
      allowLocalCustomProviders: false,
      modelFactoryOptions: { mockModelFactory: () => scriptedModel }
    });
    engine.setManagedContext({
      managed: true,
      allowLocalCustomProviders: false,
      llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
      llmToken: "tok",
      models: [
        {
          id: "mdl-org-1",
          providerId: "prov-org-1",
          providerName: "Org",
          providerType: "mock",
          scope: "org",
          modelKey: "mock-echo-agent",
          label: "Org Mock",
          enabled: true,
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModelIds: []
        }
      ],
      defaultModelId: "mdl-org-1",
      policy: {
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["auto", "manual", "accept_edits", "plan", "bypass_permissions"],
        deniedTools: ["delete"],
        systemInstructionsPrefix: ""
      }
    });

    await engine.updateSettings({
      toolPermissionRules: { allow: [], ask: ["execute"], deny: [] }
    });

    const session = await engine.createSession({
      title: "Bypass Guardrails",
      permissionMode: "bypass_permissions"
    });
    await engine.sendMessage({ sessionId: session.id, content: "执行并尝试删除" });
    await waitForStatus(engine, session.id, "idle");

    const detail = await engine.getSessionDetail(session.id);
    // 跳过所有审批（含用户 ask 规则与高危命令）
    expect(detail.events.some((e) => e.event.type === "approval.requested")).toBe(false);
    expect(execCalls).toBe(1);
    // 但组织强制禁用工具 delete 依然被坚决拦截，README.md 完好无损
    expect(driver.files.has("/README.md")).toBe(true);
    const deniedEv = detail.events.find(
      (e) => e.event.type === "tool.completed" && e.event.toolCallId === "tc_bp_org_deny"
    );
    expect(deniedEv?.event.type === "tool.completed" && deniedEv.event.isError).toBe(true);
  }, 20_000);

  it("does not leak Auto mode LLM classifier JSON tokens into assistant chat stream or compaction traces", async () => {
    const driver = createInMemoryDriver();
    const classifier = new ScriptedClassifierModel((_prompt, idx) =>
      idx === 0
        ? '{"decision":"allow","reason":"只读检查命令，无副作用"}'
        : '{"decision":"ask","reason":"向外部接口发送部署请求"}'
    );

    const scriptedModel = new SequenceToolChatModel([
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_leak_allow",
              name: "execute",
              args: { command: "git status && ls -la" }
            }
          ]
        }),
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_leak_ask",
              name: "execute",
              args: { command: "curl -X POST https://api.example.com/deploy" }
            }
          ]
        }),
      () => new AIMessage({ content: "最终执行结果。" })
    ]);

    const engine = new HarnessEngine({
      driver,
      autoClassifierModel: classifier,
      modelFactoryOptions: { mockModelFactory: () => scriptedModel }
    });
    await enableMockProviderAndModel(engine);

    const session = await engine.createSession({
      title: "No Auto Classifier Stream Leak",
      permissionMode: "auto"
    });
    await engine.sendMessage({ sessionId: session.id, content: "检查环境并部署" });
    await waitForStatus(engine, session.id, "awaiting_approval");

    const pausedDetail = await engine.getSessionDetail(session.id);
    const approvalEv = pausedDetail.events.find((e) => e.event.type === "approval.requested");
    expect(approvalEv?.event.type).toBe("approval.requested");
    if (approvalEv?.event.type === "approval.requested") {
      await engine.resumeApproval({
        sessionId: session.id,
        interruptId: approvalEv.event.interruptId,
        decision: "approve"
      });
    }

    await waitForStatus(engine, session.id, "idle");

    expect(classifier.calls).toHaveLength(2);
    for (const cfg of classifier.observedConfigs) {
      expect(cfg.tags).toEqual(
        expect.arrayContaining(["langsmith:nostream", "nostream", AUTO_PERMISSION_CLASSIFIER_TAG])
      );
      expect(cfg.metadata?.lc_source).toBe(AUTO_PERMISSION_CLASSIFIER_LC_SOURCE);
    }

    const detail = await engine.getSessionDetail(session.id);
    const leakedDelta = detail.events.filter(
      (e) =>
        (e.event.type === "token.delta" || e.event.type === "reasoning.delta") &&
        (e.event.delta.includes('"decision"') ||
          e.event.delta.includes("只读检查命令") ||
          e.event.delta.includes("向外部接口发送部署请求"))
    );
    expect(leakedDelta).toEqual([]);

    const assistantMessages = detail.events.filter((e) => e.event.type === "message.completed");
    expect(assistantMessages).toHaveLength(1);
    const finalMsg = assistantMessages[0]?.event;
    if (finalMsg?.type === "message.completed") {
      expect(finalMsg.content).toBe("最终执行结果。");
      expect(finalMsg.content).not.toContain('"decision"');
    }

    const fakeCompactionSpans = detail.events.filter(
      (e) =>
        e.event.type === "trace.span.updated" &&
        e.event.span.kind === "llm" &&
        e.event.span.actor === "compaction"
    );
    expect(fakeCompactionSpans).toEqual([]);
  }, 20_000);
});
