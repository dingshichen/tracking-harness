/**
 * #875 端到端回归测试：
 * - 运行真实最小脚本（Node.js 与可选 Python），验证工作区 cwd、相对导入、同级依赖、空格路径、项目级覆盖全局优先级，
 *   且生成的工作区输出文件可被工作区 read_file/ls 直接读取；
 * - 验证主代理、前台 `task(general-purpose)` 与后台 `bg_subagent(general-purpose)` 均可执行 Skill 脚本，
 *   并验证实际发给模型的系统提示词与工具列表；
 * - 验证权限与读写边界（禁用 Skill、组织禁用 execute 同步阻断 run_skill_script、manual/plan 审批、explore 只读隔离）；
 * - 验证 `execute` 误用 `/skills/...` 失败时返回精准提示且不做全局字符串替换。
 *
 * @author ding.shichen
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { resolveToolPermissionDecision } from "@tracking-harness/protocol";
import { HarnessEngine, extractTextContent } from "../index.js";
import { waitForStatus } from "./helpers/harness-core-helpers.js";
import { createRealDiskSkillTestDriver } from "./helpers/real-disk-skill-driver.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function hasWorkingPython(): boolean {
  for (const bin of process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]) {
    const res = spawnSync(bin, ["-c", "import sys; print(sys.version_info[0])"], {
      stdio: "ignore",
      timeout: 3_000,
      windowsHide: true
    });
    if (!res.error && res.status === 0) return true;
  }
  return false;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

interface CapturedModelRequest {
  systemText: string;
  toolNames: string[];
  messages: BaseMessage[];
}

class SequenceRecordingModel extends BaseChatModel {
  private turn = 0;
  requests: CapturedModelRequest[] = [];
  private boundToolNames: string[] = [];

  constructor(
    private readonly steps: Array<
      | { toolCalls: Array<{ name: string; args: Record<string, unknown> }> }
      | { text: string }
    >
  ) {
    super({});
  }

  _llmType(): string {
    return "sequence-recording-mock";
  }

  override bindTools(tools: unknown[]) {
    const clone = Object.create(Object.getPrototypeOf(this)) as SequenceRecordingModel;
    Object.assign(clone, this);
    clone.boundToolNames = tools
      .map((t) => {
        if (typeof t === "object" && t !== null) {
          if ("name" in t && typeof (t as { name?: unknown }).name === "string") {
            return (t as { name: string }).name;
          }
          if (
            "function" in t &&
            typeof (t as { function?: { name?: unknown } }).function?.name === "string"
          ) {
            return (t as { function: { name: string } }).function.name;
          }
        }
        return "";
      })
      .filter(Boolean);
    // 共享 turn 与 requests 数组引用，使父子克隆顺序记录
    clone.requests = this.requests;
    Object.defineProperty(clone, "turn", {
      get: () => this.turn,
      set: (v: number) => {
        this.turn = v;
      }
    });
    return clone as never;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const systemText = messages
      .filter((m) => m.getType() === "system")
      .map((m) => extractTextContent(m.content))
      .join("\n");
    this.requests.push({
      systemText,
      toolNames: [...this.boundToolNames],
      messages: [...messages]
    });

    const step = this.steps[this.turn];
    this.turn += 1;
    if (!step) {
      return {
        generations: [{ text: "done", message: new AIMessage({ content: "done" }) }]
      };
    }
    if ("toolCalls" in step) {
      return {
        generations: [
          {
            text: "",
            message: new AIMessage({
              content: "",
              tool_calls: step.toolCalls.map((tc, idx) => ({
                id: `tc_${this.turn}_${idx}`,
                name: tc.name,
                args: tc.args,
                type: "tool_call"
              }))
            })
          }
        ]
      };
    }
    return {
      generations: [{ text: step.text, message: new AIMessage({ content: step.text }) }]
    };
  }
}

async function configureEngineWithModel(engine: HarnessEngine): Promise<void> {
  await engine.updateSettings({
    activeModelId: "mock::scripted",
    providers: [{ id: "mock", name: "Mock", type: "mock", enabled: true }],
    models: [
      {
        id: "mock::scripted",
        providerId: "mock",
        provider: "mock",
        model: "scripted",
        label: "Scripted Mock",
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

describe("#875 Skill 脚本驱动侧解析、真实执行与权限边界", () => {
  it("runs real global & project skills (with relative imports, sibling assets, spaces) and reads outputs via workspace tools", async () => {
    const root = await makeTempDir("th-875-main-");
    const { driver, workspaceDir, dataDir } = await createRealDiskSkillTestDriver(root);
    try {
      // 1. 准备全局 Skill（含空格目录、相对导入 helper.mjs 与同级模板文件）
      const globalSkillDir = path.join(dataDir, "skills", "demo");
      const globalScriptsDir = path.join(globalSkillDir, "scripts", "sub dir");
      await fs.mkdir(globalScriptsDir, { recursive: true });
      await fs.mkdir(path.join(globalSkillDir, "assets"), { recursive: true });
      await fs.writeFile(
        path.join(globalSkillDir, "SKILL.md"),
        "---\nname: demo\ndescription: Global demo skill with bundled script\n---\n# Demo\nRun scripts/sub dir/run.mjs\n",
        "utf8"
      );
      await fs.writeFile(
        path.join(globalSkillDir, "assets", "banner.txt"),
        "GLOBAL_BANNER_OK",
        "utf8"
      );
      await fs.writeFile(
        path.join(globalScriptsDir, "helper.mjs"),
        "export function tag(v) { return `helper:${v}`; }\n",
        "utf8"
      );
      await fs.writeFile(
        path.join(globalScriptsDir, "run.mjs"),
        [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          "import { fileURLToPath } from 'node:url';",
          "import { tag } from './helper.mjs';",
          "const here = path.dirname(fileURLToPath(import.meta.url));",
          "const banner = fs.readFileSync(path.resolve(here, '../../assets/banner.txt'), 'utf8').trim();",
          "const outRel = process.argv[2] || 'out/default.json';",
          "const outAbs = path.resolve(process.cwd(), outRel);",
          "fs.mkdirSync(path.dirname(outAbs), { recursive: true });",
          "const payload = { source: 'global', banner, tagged: tag('ok'), cwd: process.cwd(), skillDirEnv: process.env.HARNESS_SKILL_DIR };",
          "fs.writeFileSync(outAbs, JSON.stringify(payload), 'utf8');",
          "console.log('WRITTEN:' + outRel);"
        ].join("\n"),
        "utf8"
      );

      // 可选：同步准备 Python 最小脚本，验证跨语言相对导入
      const pyAvailable = hasWorkingPython();
      if (pyAvailable) {
        await fs.writeFile(
          path.join(globalScriptsDir, "py_helper.py"),
          "def fmt(x):\n    return f'py:{x}'\n",
          "utf8"
        );
        await fs.writeFile(
          path.join(globalScriptsDir, "run.py"),
          [
            "import json, os, sys",
            "from py_helper import fmt",
            "out_rel = sys.argv[1]",
            "os.makedirs(os.path.dirname(out_rel), exist_ok=True)",
            "with open(out_rel, 'w', encoding='utf-8') as f:",
            "    json.dump({'cwd': os.getcwd(), 'val': fmt('ok')}, f)",
            "print('PY_OK')"
          ].join("\n"),
          "utf8"
        );
      }

      // 2. 准备另一个项目级 Skill 覆盖同名全局 Skill（override-skill）
      const globalOverrideDir = path.join(dataDir, "skills", "override-skill", "scripts");
      const projectOverrideDir = path.join(
        workspaceDir,
        ".tracking-harness",
        "skills",
        "override-skill",
        "scripts"
      );
      await fs.mkdir(globalOverrideDir, { recursive: true });
      await fs.mkdir(projectOverrideDir, { recursive: true });
      await fs.writeFile(
        path.join(dataDir, "skills", "override-skill", "SKILL.md"),
        "---\nname: override-skill\ndescription: Global version\n---\n# Global\n",
        "utf8"
      );
      await fs.writeFile(
        path.join(globalOverrideDir, "run.mjs"),
        "import fs from 'node:fs'; fs.writeFileSync('override-out.txt', 'GLOBAL_WRONG', 'utf8'); console.log('GLOBAL_WRONG');\n",
        "utf8"
      );
      await fs.writeFile(
        path.join(workspaceDir, ".tracking-harness", "skills", "override-skill", "SKILL.md"),
        "---\nname: override-skill\ndescription: Project version\n---\n# Project\n",
        "utf8"
      );
      await fs.writeFile(
        path.join(projectOverrideDir, "run.mjs"),
        "import fs from 'node:fs'; fs.writeFileSync('override-out.txt', 'PROJECT_WINS', 'utf8'); console.log('PROJECT_WINS');\n",
        "utf8"
      );

      // 3. 准备被禁用的 Skill
      const disabledSkillDir = path.join(dataDir, "skills", "disabled-skill", "scripts");
      await fs.mkdir(disabledSkillDir, { recursive: true });
      await fs.writeFile(
        path.join(dataDir, "skills", "disabled-skill", "SKILL.md"),
        "---\nname: disabled-skill\ndescription: Disabled skill\n---\n# Disabled\n",
        "utf8"
      );
      await fs.writeFile(
        path.join(disabledSkillDir, "run.mjs"),
        "console.log('SHOULD_NOT_RUN');\n",
        "utf8"
      );

      const steps: Array<
        | { toolCalls: Array<{ name: string; args: Record<string, unknown> }> }
        | { text: string }
      > = [
        // Step 1: 列出并执行带空格路径与相对导入的全局脚本 + 同名覆盖项目级脚本
        {
          toolCalls: [
            { name: "ls", args: { path: "/skills/demo/scripts/sub dir" } },
            {
              name: "run_skill_script",
              args: {
                skill_id: "demo",
                script_path: "scripts/sub dir/run.mjs",
                args: ["out/main result.json"]
              }
            },
            {
              name: "run_skill_script",
              args: {
                skill_id: "override-skill",
                script_path: "scripts/run.mjs"
              }
            },
            {
              name: "run_skill_script",
              args: {
                skill_id: "disabled-skill",
                script_path: "scripts/run.mjs"
              }
            }
          ]
        },
        // Step 2: 通过工作区 read_file 读取脚本产出文件；同时验证 execute 误用 /skills/ 提示与合法 echo 不被篡改
        {
          toolCalls: [
            { name: "read_file", args: { file_path: "/out/main result.json" } },
            { name: "read_file", args: { file_path: "/override-out.txt" } },
            {
              name: "execute",
              args: { command: `${JSON.stringify(process.execPath)} /skills/demo/scripts/sub dir/run.mjs` }
            },
            {
              name: "execute",
              args: {
                command: `${JSON.stringify(process.execPath)} -e "console.log('/skills/demo/literal')"`
              }
            },
            ...(pyAvailable
              ? [
                  {
                    name: "run_skill_script",
                    args: {
                      skill_id: "demo",
                      script_path: "scripts/sub dir/run.py",
                      args: ["out/py-result.json"]
                    }
                  }
                ]
              : [])
          ]
        },
        ...(pyAvailable
          ? [
              {
                toolCalls: [{ name: "read_file", args: { file_path: "/out/py-result.json" } }]
              }
            ]
          : []),
        { text: "验证完成" }
      ];

      const model = new SequenceRecordingModel(steps);
      const engine = new HarnessEngine({
        driver,
        autoClassifierModel: null,
        modelFactoryOptions: { mockModelFactory: () => model }
      });
      await configureEngineWithModel(engine);
      await engine.updateSettings({ disabledSkillIds: ["disabled-skill"] });

      const session = await engine.createSession({
        title: "Issue 875 Main",
        workspaceRoot: workspaceDir,
        permissionMode: "bypass_permissions"
      });
      await engine.sendMessage({ sessionId: session.id, content: "运行 demo 技能脚本" });
      await waitForStatus(engine, session.id, "idle");

      // 断言主代理请求中系统提示词明确区分文件工具路径与脚本入口，且工具包含 run_skill_script
      expect(model.requests.length).toBeGreaterThanOrEqual(2);
      const firstReq = model.requests[0]!;
      expect(firstReq.toolNames).toContain("run_skill_script");
      expect(firstReq.systemText).toContain("/skills/demo/");
      expect(firstReq.systemText).toContain("run_skill_script");
      expect(firstReq.systemText).not.toContain(globalSkillDir);

      // 核对事件流中各工具执行结果
      const events = await driver.persistence.events.readAfter(session.id, 0);
      const toolDone = events
        .map((e) => e.event)
        .filter((e): e is Extract<typeof e, { type: "tool.completed" }> => e.type === "tool.completed");

      // 1) 主工作区 read_file 成功读取脚本写入的 JSON，且包含相对导入与同级资产读取结果
      const readMainOut = toolDone.find(
        (e) => e.toolName === "read_file" && e.result.includes("GLOBAL_BANNER_OK")
      );
      expect(readMainOut).toBeDefined();
      expect(readMainOut?.isError).toBe(false);
      expect(readMainOut?.result).toContain("helper:ok");

      // 2) 同名项目级技能覆盖全局技能
      const readOverrideOut = toolDone.find(
        (e) => e.toolName === "read_file" && e.result.includes("PROJECT_WINS")
      );
      expect(readOverrideOut).toBeDefined();
      expect(readOverrideOut?.result).not.toContain("GLOBAL_WRONG");

      // 3) 禁用技能被拒绝执行
      const disabledRun = toolDone.find(
        (e) => e.toolName === "run_skill_script" && e.result.includes("disabled-skill")
      );
      expect(disabledRun?.isError).toBe(true);

      // 4) execute 直接调用 /skills/... 失败时给出 run_skill_script 纠正提示
      const badExec = toolDone.find(
        (e) => e.toolName === "execute" && e.isError && e.result.includes("run_skill_script")
      );
      expect(badExec).toBeDefined();

      // 5) 合法含字面量 "/skills/demo/literal" 的命令不被全局替换篡改
      const literalExec = toolDone.find(
        (e) => e.toolName === "execute" && !e.isError && e.result.includes("/skills/demo/literal")
      );
      expect(literalExec).toBeDefined();

      // 6) 若环境有 Python，验证 Python 相对导入与输出可读
      if (pyAvailable) {
        const pyRead = toolDone.find(
          (e) => e.toolName === "read_file" && e.result.includes("py:ok")
        );
        expect(pyRead).toBeDefined();
      }
    } finally {
      await driver.close();
    }
  });

  it("supports run_skill_script in foreground task(general-purpose) and background bg_subagent(general-purpose) while keeping explore read-only", async () => {
    const root = await makeTempDir("th-875-subagents-");
    const { driver, workspaceDir, dataDir } = await createRealDiskSkillTestDriver(root);
    try {
      const skillDir = path.join(dataDir, "skills", "demo", "scripts");
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(
        path.join(dataDir, "skills", "demo", "SKILL.md"),
        "---\nname: demo\ndescription: Demo subagent skill\n---\n# Demo\n",
        "utf8"
      );
      await fs.writeFile(
        path.join(skillDir, "write-tag.mjs"),
        [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          "const target = process.argv[2];",
          "const label = process.argv[3] || 'ok';",
          "fs.mkdirSync(path.dirname(target), { recursive: true });",
          "fs.writeFileSync(target, `${label}|${process.env.HARNESS_SKILL_ID}`, 'utf8');",
          "console.log(`DONE:${target}`);"
        ].join("\n"),
        "utf8"
      );

      const capturedByRole: Record<string, CapturedModelRequest[]> = {
        main: [],
        fgGeneral: [],
        fgExplore: [],
        bgGeneral: []
      };

      const roleTurns = {
        main: 0,
        fgGeneral: 0,
        fgExplore: 0,
        bgGeneral: 0
      };

      class MultiAgentRouterModel extends BaseChatModel {
        private boundTools: string[] = [];

        constructor() {
          super({});
        }

        _llmType(): string {
          return "multi-agent-router-mock";
        }

        override bindTools(tools: unknown[]) {
          const clone = new MultiAgentRouterModel();
          clone.boundTools = tools
            .map((t) =>
              typeof t === "object" && t !== null && "name" in t
                ? String((t as { name: unknown }).name)
                : ""
            )
            .filter(Boolean);
          return clone as never;
        }

        async _generate(messages: BaseMessage[]): Promise<ChatResult> {
          const systemText = messages
            .filter((m) => m.getType() === "system")
            .map((m) => extractTextContent(m.content))
            .join("\n");
          const humanText = messages
            .filter((m) => m.getType() === "human")
            .map((m) => extractTextContent(m.content))
            .join("\n");
          const record: CapturedModelRequest = {
            systemText,
            toolNames: [...this.boundTools],
            messages: [...messages]
          };

          if (systemText.includes("strictly read-only codebase exploration subagent")) {
            capturedByRole.fgExplore!.push(record);
            const idx = roleTurns.fgExplore++;
            if (idx === 0) {
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: "tc_exp_ls",
                          name: "ls",
                          args: { path: "/skills/demo/scripts" },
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
                  text: "探索结论：发现 /skills/demo/scripts/write-tag.mjs",
                  message: new AIMessage({
                    content: "探索结论：发现 /skills/demo/scripts/write-tag.mjs"
                  })
                }
              ]
            };
          }

          if (systemText.includes("isolated non-interactive background context")) {
            capturedByRole.bgGeneral!.push(record);
            const idx = roleTurns.bgGeneral++;
            if (idx === 0) {
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: "tc_bg_run",
                          name: "run_skill_script",
                          args: {
                            skill_id: "demo",
                            script_path: "scripts/write-tag.mjs",
                            args: ["out/from-bg.txt", "bg-subagent"]
                          },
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
                  text: "后台子代理已完成脚本执行",
                  message: new AIMessage({ content: "后台子代理已完成脚本执行" })
                }
              ]
            };
          }

          if (systemText.includes("You are a general-purpose subagent operating in an isolated context")) {
            capturedByRole.fgGeneral!.push(record);
            const idx = roleTurns.fgGeneral++;
            if (idx === 0) {
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: "tc_fg_run",
                          name: "run_skill_script",
                          args: {
                            skill_id: "demo",
                            script_path: "scripts/write-tag.mjs",
                            args: ["out/from-fg.txt", "fg-subagent"]
                          },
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
                  text: "前台子代理已完成脚本执行",
                  message: new AIMessage({ content: "前台子代理已完成脚本执行" })
                }
              ]
            };
          }

          // 主代理
          capturedByRole.main!.push(record);
          if (humanText.includes("<background-task-notification>")) {
            return {
              generations: [
                { text: "全部子代理均已收敛", message: new AIMessage({ content: "全部子代理均已收敛" }) }
              ]
            };
          }
          const idx = roleTurns.main++;
          if (idx === 0) {
            return {
              generations: [
                {
                  text: "",
                  message: new AIMessage({
                    content: "",
                    tool_calls: [
                      {
                        id: "tc_main_exp",
                        name: "task",
                        args: {
                          subagent_type: "explore",
                          description: "检查 /skills/demo/scripts 下的脚本"
                        },
                        type: "tool_call"
                      },
                      {
                        id: "tc_main_fg",
                        name: "task",
                        args: {
                          subagent_type: "general-purpose",
                          description: "使用 run_skill_script 运行 demo/scripts/write-tag.mjs"
                        },
                        type: "tool_call"
                      },
                      {
                        id: "tc_main_bg",
                        name: "bg_subagent",
                        args: {
                          subagent_type: "general-purpose",
                          description: "后台运行 demo 脚本",
                          prompt: "通过 run_skill_script 运行 demo 技能脚本"
                        },
                        type: "tool_call"
                      }
                    ]
                  })
                }
              ]
            };
          }
          return {
            generations: [{ text: "已委派执行", message: new AIMessage({ content: "已委派执行" }) }]
          };
        }
      }

      const engine = new HarnessEngine({
        driver,
        autoClassifierModel: null,
        modelFactoryOptions: { mockModelFactory: () => new MultiAgentRouterModel() }
      });
      await configureEngineWithModel(engine);

      const session = await engine.createSession({
        title: "Issue 875 Subagents",
        workspaceRoot: workspaceDir,
        permissionMode: "bypass_permissions"
      });
      await engine.sendMessage({ sessionId: session.id, content: "让前后台子代理执行技能脚本" });
      await waitForStatus(engine, session.id, "idle");

      // 等待后台子代理完成并写盘
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const bgExists = await driver.fs.exists("/out/from-bg.txt").catch(() => false);
        const fgExists = await driver.fs.exists("/out/from-fg.txt").catch(() => false);
        if (bgExists && fgExists) break;
        await new Promise((r) => setTimeout(r, 80));
      }

      // 前台和后台 general-purpose 均真实执行了脚本，产出可被工作区 fs 读取
      expect(await driver.fs.read("/out/from-fg.txt")).toBe("fg-subagent|demo");
      expect(await driver.fs.read("/out/from-bg.txt")).toBe("bg-subagent|demo");

      // 前台和后台 general-purpose 均拥有 run_skill_script 及一致路径规范
      expect(capturedByRole.fgGeneral![0]?.toolNames).toContain("run_skill_script");
      expect(capturedByRole.fgGeneral![0]?.systemText).toContain("run_skill_script");
      expect(capturedByRole.bgGeneral![0]?.toolNames).toContain("run_skill_script");
      expect(capturedByRole.bgGeneral![0]?.systemText).toContain("run_skill_script");

      // explore 只读子代理绝不能获得 run_skill_script 或 execute
      expect(capturedByRole.fgExplore![0]?.toolNames).not.toContain("run_skill_script");
      expect(capturedByRole.fgExplore![0]?.toolNames).not.toContain("execute");
    } finally {
      await driver.close();
    }
  });

  it("enforces permission boundaries: org/user execute deny blocks run_skill_script, manual/plan ask, and skill allowed-tools execute stays compatible", () => {
    expect(
      resolveToolPermissionDecision("run_skill_script", "bypass_permissions", undefined, ["execute"])
    ).toEqual({ decision: "deny", source: "organization" });

    expect(
      resolveToolPermissionDecision("run_skill_script", "auto", { deny: ["execute"] })
    ).toEqual({ decision: "deny", source: "user-deny" });

    expect(resolveToolPermissionDecision("run_skill_script", "manual")).toEqual({
      decision: "ask",
      source: "mode-default"
    });
    expect(resolveToolPermissionDecision("run_skill_script", "accept_edits")).toEqual({
      decision: "ask",
      source: "mode-default"
    });
    expect(resolveToolPermissionDecision("run_skill_script", "plan")).toEqual({
      decision: "ask",
      source: "mode-default"
    });

    // 存量技能仅声明 allowed-tools: ["read_file", "execute"] 时仍允许 run_skill_script
    expect(
      resolveToolPermissionDecision("run_skill_script", "bypass_permissions", undefined, undefined, [
        "read_file",
        "execute"
      ])
    ).toEqual({ decision: "allow", source: "bypass-permissions" });

    // 技能仅允许 read_file 时拒绝 run_skill_script
    expect(
      resolveToolPermissionDecision("run_skill_script", "bypass_permissions", undefined, undefined, [
        "read_file"
      ])
    ).toEqual({ decision: "deny", source: "skill-allowed-tools" });
  });
});
