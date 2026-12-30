import { describe, expect, it } from "vitest";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import type { ManagedRuntimeContext, ModelConfig } from "@tracking-harness/protocol";
import { createMiddleware } from "langchain";
import { HarnessEngine } from "../index.js";
import type { BuildWorkerAgentInput, BuiltWorkerAgent } from "../superagent/agent-host.js";
import { createInMemoryDriver } from "./helpers/harness-core-helpers.js";

class StubChatModel extends BaseChatModel {
  constructor(
    private readonly id: string,
    private readonly behavior: (messages: BaseMessage[]) => Promise<string>,
    private readonly calls: string[]
  ) {
    super({});
  }

  _llmType(): string {
    return "stub";
  }

  override bindTools() {
    return this as never;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.calls.push(this.id);
    const text = await this.behavior(messages);
    return {
      generations: [
        {
          text,
          message: new AIMessage({ content: text })
        }
      ]
    };
  }
}

const noopSteeringMiddleware = createMiddleware({
  name: "noopSteering"
});

function buildWorkerInput(overrides: Partial<BuildWorkerAgentInput> = {}): BuildWorkerAgentInput {
  return {
    sessionId: "worker_sess_1",
    workDirPath: "/work/task-1",
    modelId: "primary-model",
    systemPrompt: "You are a worker.",
    extraTools: [],
    steeringMiddleware: noopSteeringMiddleware,
    onArtifactEmitted: () => {},
    callSource: "routine",
    runId: "run_worker_1",
    ...overrides
  };
}

function getBuildWorkerFn(engine: HarnessEngine): (input: BuildWorkerAgentInput) => Promise<BuiltWorkerAgent> {
  const internal = engine as unknown as {
    agentBuilder: {
      buildSuperagentWorkerAgent: (input: BuildWorkerAgentInput) => Promise<BuiltWorkerAgent>;
    };
  };
  return (input) => internal.agentBuilder.buildSuperagentWorkerAgent(input);
}

describe("#800 Super-agent Bot Worker 备用模型回退与模型访问限制", () => {
  it("uses primary model directly when primary succeeds without instantiating fallbacks", async () => {
    const calls: string[] = [];
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({
      driver,
      autoClassifierModel: null,
      modelFactoryOptions: {
        mockModelFactory: (cfg: ModelConfig) =>
          new StubChatModel(
            cfg.id,
            async () => `answer-from-${cfg.id}`,
            calls
          )
      }
    });

    await engine.updateSettings({
      activeModelId: "primary-model",
      providers: [
        { id: "p-mock", name: "Mock", type: "mock", enabled: true }
      ],
      models: [
        {
          id: "primary-model",
          providerId: "p-mock",
          provider: "mock",
          model: "primary",
          label: "Primary",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4_096,
          temperature: 0.2,
          fallbackModels: ["fallback-model"]
        },
        {
          id: "fallback-model",
          providerId: "p-mock",
          provider: "mock",
          model: "fallback",
          label: "Fallback",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4_096,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const worker = await getBuildWorkerFn(engine)(buildWorkerInput());
    try {
      const result = (await worker.invoke(
        { messages: [new HumanMessage("hello worker")] },
        { configurable: { thread_id: "worker-primary-ok" } }
      )) as { messages: BaseMessage[] };
      const last = result.messages[result.messages.length - 1];
      expect(last?.content).toBe("answer-from-primary-model");
      expect(calls).toEqual(["primary-model"]);
    } finally {
      await worker.cleanup?.();
    }
  });

  it("falls back to configured fallback model when primary model fails", async () => {
    const calls: string[] = [];
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({
      driver,
      autoClassifierModel: null,
      modelFactoryOptions: {
        mockModelFactory: (cfg: ModelConfig) =>
          new StubChatModel(
            cfg.id,
            async () => {
              if (cfg.id === "primary-model") {
                throw new Error("Primary upstream failure (400)");
              }
              return `recovered-by-${cfg.id}`;
            },
            calls
          )
      }
    });

    await engine.updateSettings({
      activeModelId: "primary-model",
      providers: [
        { id: "p-mock", name: "Mock", type: "mock", enabled: true }
      ],
      models: [
        {
          id: "primary-model",
          providerId: "p-mock",
          provider: "mock",
          model: "primary",
          label: "Primary",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4_096,
          temperature: 0.2,
          fallbackModels: ["fallback-model"]
        },
        {
          id: "fallback-model",
          providerId: "p-mock",
          provider: "mock",
          model: "fallback",
          label: "Fallback",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4_096,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const worker = await getBuildWorkerFn(engine)(buildWorkerInput());
    try {
      const result = (await worker.invoke(
        { messages: [new HumanMessage("hello fallback")] },
        { configurable: { thread_id: "worker-fallback-ok" } }
      )) as { messages: BaseMessage[] };
      const last = result.messages[result.messages.length - 1];
      expect(last?.content).toBe("recovered-by-fallback-model");
      expect(calls).toEqual(["primary-model", "fallback-model"]);
    } finally {
      await worker.cleanup?.();
    }
  });

  it("propagates error when primary and all configured fallback models fail", async () => {
    const calls: string[] = [];
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({
      driver,
      autoClassifierModel: null,
      modelFactoryOptions: {
        mockModelFactory: (cfg: ModelConfig) =>
          new StubChatModel(
            cfg.id,
            async () => {
              throw new Error(`boom-${cfg.id}`);
            },
            calls
          )
      }
    });

    await engine.updateSettings({
      activeModelId: "primary-model",
      providers: [
        { id: "p-mock", name: "Mock", type: "mock", enabled: true }
      ],
      models: [
        {
          id: "primary-model",
          providerId: "p-mock",
          provider: "mock",
          model: "primary",
          label: "Primary",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4_096,
          temperature: 0.2,
          fallbackModels: ["fallback-1", "fallback-2"]
        },
        {
          id: "fallback-1",
          providerId: "p-mock",
          provider: "mock",
          model: "fallback-1",
          label: "Fallback 1",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4_096,
          temperature: 0.2,
          fallbackModels: []
        },
        {
          id: "fallback-2",
          providerId: "p-mock",
          provider: "mock",
          model: "fallback-2",
          label: "Fallback 2",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4_096,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const worker = await getBuildWorkerFn(engine)(buildWorkerInput());
    try {
      await expect(
        worker.invoke(
          { messages: [new HumanMessage("all fail")] },
          { configurable: { thread_id: "worker-all-fail" } }
        )
      ).rejects.toThrow("boom-fallback-2");
      expect(calls).toEqual(["primary-model", "fallback-1", "fallback-2"]);
    } finally {
      await worker.cleanup?.();
    }
  });

  it("enforces Bot managed model access restrictions and never falls back to unauthorized or local-only models", async () => {
    const calls: string[] = [];
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({
      driver,
      autoClassifierModel: null,
      modelFactoryOptions: {
        mockModelFactory: (cfg: ModelConfig) =>
          new StubChatModel(
            cfg.id,
            async () => {
              if (cfg.id === "org-primary") {
                throw new Error("primary-org-failed");
              }
              return `ok-${cfg.id}`;
            },
            calls
          )
      }
    });

    // 本地 settings 存在一个未授权给云端 Bot 的本地模型
    await engine.updateSettings({
      activeModelId: "local-secret-model",
      providers: [{ id: "p-local", name: "Local", type: "mock", enabled: true }],
      models: [
        {
          id: "local-secret-model",
          providerId: "p-local",
          provider: "mock",
          model: "local-secret",
          label: "Local Secret",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4_096,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const managedCtx: ManagedRuntimeContext = {
      managed: true,
      allowLocalCustomProviders: false,
      llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
      llmToken: "tok_test",
      models: [
        {
          id: "org-primary",
          providerId: "p-org",
          providerName: "Org Mock",
          providerType: "mock",
          modelKey: "org-primary",
          label: "Org Primary",
          enabled: true,
          scope: "org",
          supportsVision: false,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4_096,
          temperature: 0.2,
          // 列表里先放一个未授权本地模型、再放一个禁用模型、最后是授权启用的模型
          fallbackModelIds: ["local-secret-model", "org-disabled", "org-allowed-fallback"]
        },
        {
          id: "org-disabled",
          providerId: "p-org",
          providerName: "Org Mock",
          providerType: "mock",
          modelKey: "org-disabled",
          label: "Org Disabled",
          enabled: false,
          scope: "org",
          supportsVision: false,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4_096,
          temperature: 0.2,
          fallbackModelIds: []
        },
        {
          id: "org-allowed-fallback",
          providerId: "p-org",
          providerName: "Org Mock",
          providerType: "mock",
          modelKey: "org-allowed-fallback",
          label: "Org Allowed Fallback",
          enabled: true,
          scope: "org",
          supportsVision: false,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4_096,
          temperature: 0.2,
          fallbackModelIds: []
        }
      ]
    };

    const worker = await getBuildWorkerFn(engine)(
      buildWorkerInput({
        modelId: "org-primary",
        managedContext: managedCtx
      })
    );
    try {
      const result = (await worker.invoke(
        { messages: [new HumanMessage("restricted fallback")] },
        { configurable: { thread_id: "worker-restricted-fallback" } }
      )) as { messages: BaseMessage[] };
      const last = result.messages[result.messages.length - 1];
      expect(last?.content).toBe("ok-org-allowed-fallback");
      expect(calls).toEqual(["org-primary", "org-allowed-fallback"]);
      expect(calls).not.toContain("local-secret-model");
      expect(calls).not.toContain("org-disabled");
    } finally {
      await worker.cleanup?.();
    }
  });
});
