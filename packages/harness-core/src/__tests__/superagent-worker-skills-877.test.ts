import { describe, expect, it } from "vitest";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import type { FileEntryInfo, ModelConfig, SkillSummary } from "@tracking-harness/protocol";
import { createMiddleware } from "langchain";
import { HarnessEngine, extractTextContent } from "../index.js";
import type { BuildWorkerAgentInput, BuiltWorkerAgent } from "../superagent/agent-host.js";
import { createInMemoryDriver } from "./helpers/harness-core-helpers.js";

/**
 * Issue #877 回归测试：
 * 验证 Super-agent Worker 复用普通会话的 Skill 数据源构造逻辑（含 `listSkillEntries` 与路径安全校验），
 * 覆盖多级 `scripts/` / `references/`、禁用 Skill、同名优先级、缺少可选 `listSkillEntries` 回调的驱动与路径隔离边界。
 *
 * @author ding.shichen
 */
class ScriptedSkillToolProbeModel extends BaseChatModel {
  private step = 0;
  readonly observedToolMessages: Array<{ name: string; content: string; status?: string }> = [];

  constructor(private readonly scriptCalls: Array<{ name: string; args: Record<string, unknown> }>) {
    super({});
  }

  _llmType(): string {
    return "scripted-skill-probe";
  }

  override bindTools() {
    return this as never;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    for (const msg of messages) {
      if (msg instanceof ToolMessage || msg?.getType?.() === "tool") {
        const tm = msg as ToolMessage;
        const textContent = extractTextContent(tm.content);
        const alreadyRecorded = this.observedToolMessages.some(
          (item) => item.name === (tm.name ?? "") && item.content === textContent
        );
        if (!alreadyRecorded) {
          this.observedToolMessages.push({
            name: tm.name ?? "",
            content: textContent,
            status: (tm as { status?: string }).status
          });
        }
      }
    }

    const nextCall = this.scriptCalls[this.step];
    this.step += 1;
    if (nextCall) {
      return {
        generations: [
          {
            text: "",
            message: new AIMessage({
              content: "",
              tool_calls: [
                {
                  id: `call_skill_${this.step}`,
                  name: nextCall.name,
                  args: nextCall.args,
                  type: "tool_call"
                }
              ]
            })
          }
        ]
      };
    }

    return {
      generations: [
        {
          text: "probe-done",
          message: new AIMessage({ content: "probe-done" })
        }
      ]
    };
  }
}

const noopSteeringMiddleware = createMiddleware({ name: "noopSteering877" });

function getBuildWorkerFn(
  engine: HarnessEngine
): (input: BuildWorkerAgentInput) => Promise<BuiltWorkerAgent> {
  const internal = engine as unknown as {
    agentBuilder: {
      buildSuperagentWorkerAgent: (input: BuildWorkerAgentInput) => Promise<BuiltWorkerAgent>;
    };
  };
  return (input) => internal.agentBuilder.buildSuperagentWorkerAgent(input);
}

function buildSkillsTreeFixture() {
  // 同名优先级：project 覆盖 global
  const projectDemoSkill: SkillSummary = {
    id: "demo",
    name: "demo",
    description: "Project demo skill",
    scope: "project",
    enabled: true,
    tokensEstimate: 40,
    path: "/skills/demo/SKILL.md"
  };
  const globalDemoSkill: SkillSummary = {
    id: "demo",
    name: "demo",
    description: "Global demo skill (overridden)",
    scope: "global",
    enabled: true,
    tokensEstimate: 40,
    path: "/skills/demo/SKILL.md"
  };
  const disabledSkill: SkillSummary = {
    id: "secret-disabled",
    name: "secret-disabled",
    description: "Disabled skill",
    scope: "project",
    enabled: false,
    tokensEstimate: 20,
    path: "/skills/secret-disabled/SKILL.md"
  };

  const files: Record<string, string> = {
    "/demo/SKILL.md": "---\nname: demo\ndescription: Project demo skill\n---\n# Project Demo\n",
    "/demo/scripts/run.py": 'print("hello")\n',
    "/demo/scripts/nested/helper.py": 'def greet():\n    return "nested-hello"\n',
    "/demo/references/docs/guide.md": "# Guide\nreference-marker\n",
    "/secret-disabled/SKILL.md": "---\nname: secret-disabled\ndescription: hidden\n---\nsecret-body\n",
    "/secret-disabled/scripts/leak.py": 'print("should-not-leak")\n'
  };

  const entriesByDir: Record<string, FileEntryInfo[]> = {
    "/demo": [
      { path: "/demo/SKILL.md", name: "SKILL.md", isDir: false, size: 64 },
      { path: "/demo/scripts/", name: "scripts", isDir: true, size: 0 },
      { path: "/demo/references/", name: "references", isDir: true, size: 0 }
    ],
    "/demo/scripts": [
      { path: "/demo/scripts/run.py", name: "run.py", isDir: false, size: 16 },
      { path: "/demo/scripts/nested/", name: "nested", isDir: true, size: 0 }
    ],
    "/demo/scripts/nested": [
      { path: "/demo/scripts/nested/helper.py", name: "helper.py", isDir: false, size: 36 }
    ],
    "/demo/references": [
      { path: "/demo/references/docs/", name: "docs", isDir: true, size: 0 }
    ],
    "/demo/references/docs": [
      { path: "/demo/references/docs/guide.md", name: "guide.md", isDir: false, size: 28 }
    ],
    "/secret-disabled": [
      { path: "/secret-disabled/SKILL.md", name: "SKILL.md", isDir: false, size: 50 },
      { path: "/secret-disabled/scripts/", name: "scripts", isDir: true, size: 0 }
    ],
    "/secret-disabled/scripts": [
      { path: "/secret-disabled/scripts/leak.py", name: "leak.py", isDir: false, size: 24 }
    ]
  };

  const normalizeRel = (p: string): string => {
    const clean = p.replace(/^\/+/, "").replace(/\/+$/, "");
    const stripped = clean.startsWith("skills/") ? clean.slice("skills/".length) : clean;
    return `/${stripped}`;
  };

  return {
    skills: [projectDemoSkill, globalDemoSkill, disabledSkill],
    files,
    entriesByDir,
    normalizeRel
  };
}

async function configureMockModel(engine: HarnessEngine): Promise<void> {
  await engine.updateSettings({
    activeModelId: "probe-model",
    providers: [{ id: "p-mock", name: "Mock", type: "mock", enabled: true }],
    models: [
      {
        id: "probe-model",
        providerId: "p-mock",
        provider: "mock",
        model: "probe",
        label: "Probe",
        enabled: true,
        supportsVision: false,
        supportsReasoning: false,
        reasoningEffort: "off",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4_096,
        temperature: 0,
        fallbackModels: []
      }
    ]
  });
}

describe("#877 Super-agent Worker Skill 目录枚举（ls/glob/grep/read_file）对齐", () => {
  it("lists, globs, greps, and reads nested skill scripts & references identically to main session while blocking disabled skills and traversal", async () => {
    const fixture = buildSkillsTreeFixture();
    const driver = createInMemoryDriver();
    await driver.fs.write("/work/task-1/local.txt", "worker-local-only");
    await driver.fs.write("/work/other-task/other.txt", "other-worker-secret");

    driver.env.listSkills = async () => fixture.skills;
    driver.env.readSkillFile = async (_root, rel) => fixture.files[fixture.normalizeRel(rel)] ?? null;
    driver.env.listSkillEntries = async (_root, rel) =>
      fixture.entriesByDir[fixture.normalizeRel(rel)] ?? null;

    const toolSequence = [
      { name: "ls", args: { path: "/skills/demo/scripts" } },
      { name: "glob", args: { pattern: "**/*.py", path: "/skills/demo" } },
      { name: "grep", args: { pattern: "hello", path: "/skills/demo/scripts" } },
      { name: "grep", args: { pattern: "reference-marker", path: "/skills/demo/references" } },
      { name: "read_file", args: { file_path: "/skills/demo/scripts/run.py" } },
      { name: "ls", args: { path: "/skills/secret-disabled/scripts" } },
      { name: "read_file", args: { file_path: "/skills/secret-disabled/scripts/leak.py" } },
      { name: "read_file", args: { file_path: "/skills/demo/../secret-disabled/SKILL.md" } }
    ];

    const probeModel = new ScriptedSkillToolProbeModel(toolSequence);
    const engine = new HarnessEngine({
      driver,
      autoClassifierModel: null,
      modelFactoryOptions: {
        mockModelFactory: (_cfg: ModelConfig) => probeModel
      }
    });
    await configureMockModel(engine);

    const worker = await getBuildWorkerFn(engine)({
      sessionId: "worker_877_1",
      workDirPath: "/workspace/work/task-1",
      modelId: "probe-model",
      systemPrompt: "You are a worker.",
      extraTools: [],
      steeringMiddleware: noopSteeringMiddleware,
      onArtifactEmitted: () => {},
      callSource: "interactive",
      runId: "run_877_1"
    });

    try {
      await worker.invoke(
        { messages: [new HumanMessage("check skill scripts")] },
        { configurable: { thread_id: "thread_877_1" } }
      );
    } finally {
      await worker.cleanup?.();
    }

    const lsDemoScripts = probeModel.observedToolMessages[0]!;
    expect(lsDemoScripts.name).toBe("ls");
    expect(lsDemoScripts.content).toContain("run.py");
    expect(lsDemoScripts.content).toContain("nested");

    const globPy = probeModel.observedToolMessages[1]!;
    expect(globPy.name).toBe("glob");
    expect(globPy.content).toContain("run.py");
    expect(globPy.content).toContain("helper.py");

    const grepScripts = probeModel.observedToolMessages[2]!;
    expect(grepScripts.name).toBe("grep");
    expect(grepScripts.content).toContain('print("hello")');
    expect(grepScripts.content).toContain("nested-hello");

    const grepRefs = probeModel.observedToolMessages[3]!;
    expect(grepRefs.name).toBe("grep");
    expect(grepRefs.content).toContain("reference-marker");

    const readRunPy = probeModel.observedToolMessages[4]!;
    expect(readRunPy.name).toBe("read_file");
    expect(readRunPy.content).toContain('print("hello")');

    // 禁用 Skill 不可通过 ls / read_file 访问
    const lsDisabled = probeModel.observedToolMessages[5]!;
    expect(lsDisabled.status).toBe("error");
    const readDisabled = probeModel.observedToolMessages[6]!;
    expect(readDisabled.status).toBe("error");
    expect(readDisabled.content).not.toContain("should-not-leak");

    // 路径穿越被拒绝
    const readTraversal = probeModel.observedToolMessages[7]!;
    expect(readTraversal.status).toBe("error");
    expect(readTraversal.content).not.toContain("secret-body");
  });

  it("degrades gracefully when driver omits optional listSkillEntries callback", async () => {
    const fixture = buildSkillsTreeFixture();
    const driver = createInMemoryDriver();
    driver.env.listSkills = async () => [fixture.skills[0]!];
    driver.env.readSkillFile = async (_root, rel) => fixture.files[fixture.normalizeRel(rel)] ?? null;
    delete driver.env.listSkillEntries;

    const probeModel = new ScriptedSkillToolProbeModel([
      { name: "ls", args: { path: "/skills/demo" } },
      { name: "read_file", args: { file_path: "/skills/demo/SKILL.md" } }
    ]);
    const engine = new HarnessEngine({
      driver,
      autoClassifierModel: null,
      modelFactoryOptions: {
        mockModelFactory: (_cfg: ModelConfig) => probeModel
      }
    });
    await configureMockModel(engine);

    const worker = await getBuildWorkerFn(engine)({
      sessionId: "worker_877_fallback",
      workDirPath: "/workspace/work/task-2",
      modelId: "probe-model",
      systemPrompt: "You are a worker.",
      extraTools: [],
      steeringMiddleware: noopSteeringMiddleware,
      onArtifactEmitted: () => {},
      callSource: "interactive",
      runId: "run_877_2"
    });

    try {
      await worker.invoke(
        { messages: [new HumanMessage("check fallback")] },
        { configurable: { thread_id: "thread_877_2" } }
      );
    } finally {
      await worker.cleanup?.();
    }

    expect(probeModel.observedToolMessages[0]!.content).toContain("SKILL.md");
    expect(probeModel.observedToolMessages[1]!.content).toContain("Project Demo");
  });
});
