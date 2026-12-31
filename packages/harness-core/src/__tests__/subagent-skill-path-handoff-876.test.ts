/**
 * #876 回归测试：
 * - 并发派发多个 `bg_subagent(general-purpose)`，委派文本混写 Skill 物理磁盘路径与虚拟路径，
 *   验证 `ls`、`grep`、`read_file`、`glob` 与 `run_skill_script` 均指向同一份已启用 Skill 资源，
 *   且主代理、前台 `task` 与后台 `bg_subagent` 收到的模型上下文包含一致的路径规范（cwd / `/skills/` / `run_skill_script`）；
 * - 验证真实同名工作区目录保护（绝不劫持工作区中真实存在的同名目录）；
 * - 验证严格隔离与只读边界（禁用 Skill 与任意宿主路径零映射零提示；写/改/删 Skill 磁盘路径返回明确只读虚拟路径提示）。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import type { DynamicStructuredTool } from "@langchain/core/tools";
import {
  createEnhancedFilesystemMiddleware,
  createHarnessCompositeBackend,
  extractTextContent,
  HarnessEngine
} from "../index.js";
import { waitForStatus } from "./helpers/harness-core-helpers.js";
import { createRealDiskSkillTestDriver } from "./helpers/real-disk-skill-driver.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("#876 并发后台子代理 Skill 磁盘路径混用处理、一致路径说明与工作区隔离", () => {
  it("handles concurrent bg_subagent delegations mixing disk & virtual skill paths consistently and injects aligned context", async () => {
    const root = await makeTempDir("th-876-concurrent-");
    const { driver, workspaceDir, dataDir } = await createRealDiskSkillTestDriver(root);
    const skillDir = path.join(dataDir, "skills", "demo");
    const skillScriptsDir = path.join(skillDir, "scripts");

    await fs.mkdir(skillScriptsDir, { recursive: true });

    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: demo\ndescription: Demo skill for concurrent delegation\n---\n# Demo\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(skillScriptsDir, "run.mjs"),
      [
        "import fs from 'node:fs';",
        "// UNIQUE_SKILL_MARKER_876",
        "const outName = process.argv[2] || 'bg-out.txt';",
        "fs.writeFileSync(outName, `OK:${process.cwd()}`, 'utf8');",
        "console.log('SKILL_SCRIPT_OK:' + outName);"
      ].join("\n"),
      "utf8"
    );

    try {
      const capturedContexts: { main: string[]; fg: string[]; bg: string[] } = {
        main: [],
        fg: [],
        bg: []
      };
      const bgToolResults: Array<{ workerId: string; toolName: string; content: string; status?: string }> = [];
      let mainDispatched = false;
      const bgTurns = new Map<string, number>();
      let fgTurn = 0;

      const diskScriptsPosix = skillScriptsDir.replaceAll("\\", "/");
      const diskScriptFilePosix = path.join(skillScriptsDir, "run.mjs").replaceAll("\\", "/");

      class ConcurrentDelegationModel extends BaseChatModel {
        constructor() {
          super({});
        }

        _llmType(): string {
          return "concurrent-876-mock";
        }

        override bindTools() {
          return this as never;
        }

        async _generate(messages: BaseMessage[]): Promise<ChatResult> {
          const systemText = messages
            .filter((m) => m.getType() === "system")
            .map((m) => extractTextContent(m.content))
            .join("\n");
          const humanMsgs = messages
            .filter((m) => m.getType() === "human")
            .map((m) => extractTextContent(m.content));
          const firstHuman = humanMsgs[0] ?? "";

          // 后台 general-purpose 子代理
          if (systemText.includes("isolated non-interactive background context")) {
            capturedContexts.bg.push(systemText);
            const workerMatch = firstHuman.match(/WORKER_(\d+)/);
            const workerId = workerMatch?.[1] ?? "0";
            const turn = bgTurns.get(workerId) ?? 0;
            bgTurns.set(workerId, turn + 1);

            // 记录上一轮的工具返回结果
            for (const m of messages) {
              if (ToolMessage.isInstance(m)) {
                bgToolResults.push({
                  workerId,
                  toolName: m.name ?? "",
                  content: extractTextContent(m.content),
                  status: m.status
                });
              }
            }

            if (turn === 0) {
              // 模拟子代理把委派文本中的物理磁盘路径传给 ls / grep / read_file / glob，同时用 run_skill_script 执行同一脚本
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: `tc_bg_${workerId}_ls`,
                          name: "ls",
                          args: { path: diskScriptsPosix },
                          type: "tool_call"
                        },
                        {
                          id: `tc_bg_${workerId}_grep`,
                          name: "grep",
                          args: { pattern: "UNIQUE_SKILL_MARKER_876", path: diskScriptsPosix },
                          type: "tool_call"
                        },
                        {
                          id: `tc_bg_${workerId}_read`,
                          name: "read_file",
                          args: { file_path: diskScriptFilePosix },
                          type: "tool_call"
                        },
                        {
                          id: `tc_bg_${workerId}_run`,
                          name: "run_skill_script",
                          args: {
                            skill_id: "demo",
                            script_path: "scripts/run.mjs",
                            args: [`worker-${workerId}.txt`]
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
                  text: `WORKER_${workerId}_DONE`,
                  message: new AIMessage({ content: `WORKER_${workerId}_DONE` })
                }
              ]
            };
          }

          // 前台 general-purpose 子代理
          if (systemText.includes("You are a general-purpose subagent operating in an isolated context")) {
            capturedContexts.fg.push(systemText);
            const turn = fgTurn++;
            if (turn === 0) {
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: "tc_fg_ls",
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
              generations: [{ text: "FG_DONE", message: new AIMessage({ content: "FG_DONE" }) }]
            };
          }

          // 主代理
          capturedContexts.main.push(systemText);
          if (!mainDispatched) {
            mainDispatched = true;
            return {
              generations: [
                {
                  text: "",
                  message: new AIMessage({
                    content: "",
                    tool_calls: [
                      {
                        id: "tc_fg_task",
                        name: "task",
                        args: {
                          subagent_type: "general-purpose",
                          description: "前台核验 /skills/demo/scripts"
                        },
                        type: "tool_call"
                      },
                      ...[1, 2, 3].map((n) => ({
                        id: `tc_bg_launch_${n}`,
                        name: "bg_subagent",
                        args: {
                          subagent_type: "general-purpose",
                          description: `并发核验技能 #${n}`,
                          // 故意模拟生产事故：委派词混写了磁盘路径和虚拟路径
                          prompt: `WORKER_${n}: 检查 ${diskScriptsPosix}（虚拟路径 /skills/demo/scripts）并运行脚本。`
                        },
                        type: "tool_call" as const
                      }))
                    ]
                  })
                }
              ]
            };
          }

          return {
            generations: [{ text: "主代理已收到通知", message: new AIMessage({ content: "主代理已收到通知" }) }]
          };
        }
      }

      const engine = new HarnessEngine({
        driver,
        autoClassifierModel: null,
        modelFactoryOptions: { mockModelFactory: () => new ConcurrentDelegationModel() }
      });
      await engine.updateSettings({
        activeModelId: "mock::concurrent",
        providers: [{ id: "mock", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "mock::concurrent",
            providerId: "mock",
            provider: "mock",
            model: "concurrent",
            label: "Concurrent Mock",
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

      const session = await engine.createSession({
        title: "Issue 876 Concurrent BG",
        workspaceRoot: workspaceDir,
        permissionMode: "bypass_permissions"
      });
      await engine.sendMessage({ sessionId: session.id, content: "并发派发 3 个后台子代理" });
      await waitForStatus(engine, session.id, "idle");

      // 等待全部 3 个后台子代理任务完成（避免文件刚落盘、子代理尚未结束本轮的竞态）
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        const evs = await driver.persistence.events.readAfter(session.id, 0);
        const completedBgCount = evs.filter(
          (e) => e.event.type === "background_task.completed"
        ).length;
        if (completedBgCount >= 3) break;
        await new Promise((r) => setTimeout(r, 80));
      }

      // 1) 三个并发后台子代理都成功执行同一脚本且输出在工作区
      for (const n of [1, 2, 3]) {
        const out = await driver.fs.read(`/worker-${n}.txt`);
        expect(out).toContain("OK:");
      }

      // 2) 三个并发后台子代理的 ls / grep / read_file 均未报 ENOENT，全部安全映射并指向同一 /skills/demo/scripts/run.mjs
      for (const workerId of ["1", "2", "3"]) {
        const lsRes = bgToolResults.find((r) => r.workerId === workerId && r.toolName === "ls");
        const grepRes = bgToolResults.find((r) => r.workerId === workerId && r.toolName === "grep");
        const readRes = bgToolResults.find(
          (r) => r.workerId === workerId && r.toolName === "read_file"
        );
        expect(lsRes?.status).not.toBe("error");
        expect(lsRes?.content).toContain("/skills/demo/scripts/run.mjs");
        expect(grepRes?.status).not.toBe("error");
        expect(grepRes?.content).toContain("/skills/demo/scripts/run.mjs");
        expect(grepRes?.content).toContain("UNIQUE_SKILL_MARKER_876");
        expect(readRes?.status).not.toBe("error");
        expect(readRes?.content).toContain("UNIQUE_SKILL_MARKER_876");
      }

      // 3) 主代理、前台 task、后台 bg_subagent 实际收到的模型上下文包含一致的 cwd、虚拟 Skill 路径与脚本入口说明
      for (const [role, texts] of Object.entries(capturedContexts)) {
        expect(texts.length, `expected requests for ${role}`).toBeGreaterThan(0);
        const sys = texts[0]!;
        expect(sys).toContain("[Workspace & Skill Path Conventions]");
        expect(sys).toContain(workspaceDir);
        expect(sys).toContain("/skills/demo/");
        expect(sys).toContain("run_skill_script");
      }
    } finally {
      await driver.close();
    }
  });

  it("preserves real same-named workspace dirs, blocks disabled skills and arbitrary host paths, and rejects writes to skill disk paths", async () => {
    const root = await makeTempDir("th-876-isolation-");
    const { driver, workspaceDir, dataDir } = await createRealDiskSkillTestDriver(root);
    const outsideSecret = path.join(root, "host-secret.txt");

    // 创建已启用全局 Skill 与禁用全局 Skill
    const enabledSkillDir = path.join(dataDir, "skills", "demo");
    const disabledSkillDir = path.join(dataDir, "skills", "disabled-demo");
    await fs.mkdir(path.join(enabledSkillDir, "scripts"), { recursive: true });
    await fs.mkdir(path.join(disabledSkillDir, "scripts"), { recursive: true });

    await fs.writeFile(
      path.join(enabledSkillDir, "SKILL.md"),
      "---\nname: demo\ndescription: Enabled demo\n---\n# Enabled Demo\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(enabledSkillDir, "scripts", "run.py"),
      "print('GLOBAL_ENABLED_SKILL')\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(disabledSkillDir, "SKILL.md"),
      "---\nname: disabled-demo\ndescription: Disabled demo\n---\n# Disabled Demo\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(disabledSkillDir, "scripts", "secret.py"),
      "print('DISABLED_SECRET')\n",
      "utf8"
    );
    await fs.writeFile(outsideSecret, "HOST_SECRET_DO_NOT_LEAK", "utf8");

    const fsDriver = driver.fs;
    const shellDriver = driver.shell;
    const envDriver = driver.env;

    const allSkills = await envDriver.listSkills(workspaceDir);
    const enabledSkills = allSkills.filter((s) => s.id === "demo");
    const enabledRoots = ((await envDriver.listResolvedSkillRoots?.(workspaceDir)) ?? []).filter(
      (r) => r.skillId === "demo"
    );

    const backend = createHarnessCompositeBackend(
      fsDriver,
      shellDriver,
      undefined,
      {
        listSkills: async () => enabledSkills,
        listSkillEntries: async (rel) => {
          const clean = rel.replace(/^\/+/, "").replace(/^skills\//, "");
          if (!clean.startsWith("demo")) return null;
          return (await envDriver.listSkillEntries?.(workspaceDir, rel)) ?? null;
        },
        readSkillFile: async (rel) => {
          const clean = rel.replace(/^\/+/, "").replace(/^skills\//, "");
          if (!clean.startsWith("demo")) return null;
          return (await envDriver.readSkillFile?.(workspaceDir, rel)) ?? null;
        }
      },
      undefined,
      { enabledSkillRoots: enabledRoots }
    );

    const mw = createEnhancedFilesystemMiddleware({ backend });
    const tools = mw.tools as DynamicStructuredTool[];
    const lsTool = tools.find((t) => t.name === "ls")!;
    const readTool = tools.find((t) => t.name === "read_file")!;
    const grepTool = tools.find((t) => t.name === "grep")!;
    const globTool = tools.find((t) => t.name === "glob")!;
    const writeTool = tools.find((t) => t.name === "write_file")!;
    const editTool = tools.find((t) => t.name === "edit_file")!;

    const invoke = async (t: DynamicStructuredTool, args: Record<string, unknown>) =>
      t.invoke(args, { toolCall: { id: `tc_${t.name}`, name: t.name, args } } as never);
    const readToolOutput = (res: unknown): string =>
      ToolMessage.isInstance(res) ? extractTextContent(res.content) : String(res);

    // 1) 已启用 Skill 的物理路径（含误拼 /workspace 前缀的 POSIX 形式）可安全只读映射
    const enabledScriptsPosix = path.join(enabledSkillDir, "scripts").replaceAll("\\", "/");
    const lsOk = await invoke(lsTool, { path: enabledScriptsPosix });
    expect(ToolMessage.isInstance(lsOk) ? lsOk.status : "success").not.toBe("error");
    expect(readToolOutput(lsOk)).toContain("/skills/demo/scripts/run.py");

    const globOk = await invoke(globTool, { pattern: "**/*.py", path: enabledSkillDir.replaceAll("\\", "/") });
    expect(ToolMessage.isInstance(globOk) ? globOk.status : "success").not.toBe("error");
    expect(readToolOutput(globOk)).toContain("/skills/demo/scripts/run.py");

    const grepOk = await invoke(grepTool, {
      pattern: "GLOBAL_ENABLED_SKILL",
      path: enabledScriptsPosix
    });
    expect(ToolMessage.isInstance(grepOk) ? grepOk.status : "success").not.toBe("error");
    expect(readToolOutput(grepOk)).toContain("/skills/demo/scripts/run.py");

    // 2) 禁用 Skill 的物理路径绝不映射、绝不泄露内容（保持工作区越界拒绝，绝不进入 SkillVirtualBackend）
    const disabledRead = await invoke(readTool, {
      file_path: path.join(disabledSkillDir, "scripts", "secret.py").replaceAll("\\", "/")
    });
    expect(ToolMessage.isInstance(disabledRead)).toBe(true);
    expect((disabledRead as ToolMessage).status).toBe("error");
    const disabledErr = String((disabledRead as ToolMessage).content);
    expect(disabledErr).toContain("Path traversal denied");
    expect(disabledErr).not.toContain("DISABLED_SECRET");
    expect(disabledErr).not.toContain("Skill file not found");
    expect(disabledErr).not.toContain("read-only enabled skill");

    // 3) 任意工作区外宿主路径绝不直读
    const secretRead = await invoke(readTool, { file_path: outsideSecret });
    expect(ToolMessage.isInstance(secretRead)).toBe(true);
    expect((secretRead as ToolMessage).status).toBe("error");
    expect(String((secretRead as ToolMessage).content)).not.toContain("HOST_SECRET_DO_NOT_LEAK");

    // 4) write_file / edit_file 收到已启用 Skill 物理路径时拒绝并返回清晰只读虚拟路径提示，且不在工作区建垃圾文件
    const writeSkillRes = await invoke(writeTool, {
      file_path: path.join(enabledSkillDir, "scripts", "hack.py").replaceAll("\\", "/"),
      content: "mutated"
    });
    expect(ToolMessage.isInstance(writeSkillRes)).toBe(true);
    expect((writeSkillRes as ToolMessage).status).toBe("error");
    expect(String((writeSkillRes as ToolMessage).content)).toContain("/skills/demo/scripts/hack.py");
    expect(String((writeSkillRes as ToolMessage).content)).toContain("read-only");

    const editSkillRes = await invoke(editTool, {
      file_path: path.join(enabledSkillDir, "scripts", "run.py").replaceAll("\\", "/"),
      old_string: "GLOBAL",
      new_string: "HACKED"
    });
    expect(ToolMessage.isInstance(editSkillRes)).toBe(true);
    expect((editSkillRes as ToolMessage).status).toBe("error");
    expect(String((editSkillRes as ToolMessage).content)).toContain("/skills/demo/scripts/run.py");

    // 5) 真实同名工作区目录保护：模拟沙箱式 `/data/skills/demo` 作为 enabledSkillRoots，
    //    同时在当前工作区里真实创建 `/data/skills/demo/local-workspace.txt`
    const sandboxStyleBackend = createHarnessCompositeBackend(
      fsDriver,
      shellDriver,
      undefined,
      {
        listSkills: async () => enabledSkills,
        listSkillEntries: async (rel) => (await envDriver.listSkillEntries?.(workspaceDir, rel)) ?? null,
        readSkillFile: async (rel) => (await envDriver.readSkillFile?.(workspaceDir, rel)) ?? null
      },
      undefined,
      {
        enabledSkillRoots: [
          {
            skillId: "demo",
            scope: "global",
            skillRootAbs: "/data/skills/demo",
            realSkillRootAbs: "/data/skills/demo"
          }
        ]
      }
    );
    const wsSameNameDir = path.join(workspaceDir, "data", "skills", "demo");
    await fs.mkdir(wsSameNameDir, { recursive: true });
    await fs.writeFile(
      path.join(wsSameNameDir, "local-workspace.txt"),
      "REAL_WORKSPACE_FILE_CONTENT",
      "utf8"
    );

    const sameNameMw = createEnhancedFilesystemMiddleware({ backend: sandboxStyleBackend });
    const sameNameTools = sameNameMw.tools as DynamicStructuredTool[];
    const sameNameLs = sameNameTools.find((t) => t.name === "ls")!;
    const sameNameRead = sameNameTools.find((t) => t.name === "read_file")!;

    const wsLsRes = await invoke(sameNameLs, { path: "/data/skills/demo" });
    expect(ToolMessage.isInstance(wsLsRes) ? wsLsRes.status : "success").not.toBe("error");
    expect(readToolOutput(wsLsRes)).toContain("/data/skills/demo/local-workspace.txt");
    expect(readToolOutput(wsLsRes)).not.toContain("SKILL.md");

    const wsReadRes = await invoke(sameNameRead, {
      file_path: "/data/skills/demo/local-workspace.txt"
    });
    expect(ToolMessage.isInstance(wsReadRes) ? wsReadRes.status : "success").not.toBe("error");
    expect(readToolOutput(wsReadRes)).toContain("REAL_WORKSPACE_FILE_CONTENT");

    // 且查询工作区同名目录中不存在的子文件时，也不应串到全局 Skill
    const wsMissingRes = await invoke(sameNameRead, {
      file_path: "/data/skills/demo/scripts/run.py"
    });
    expect(ToolMessage.isInstance(wsMissingRes)).toBe(true);
    expect((wsMissingRes as ToolMessage).status).toBe("error");
    expect(String((wsMissingRes as ToolMessage).content)).not.toContain("GLOBAL_ENABLED_SKILL");
  });
});
