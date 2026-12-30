import { describe, expect, it } from "vitest";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import type { DynamicStructuredTool } from "@langchain/core/tools";
import {
  createEnhancedFilesystemMiddleware,
  createHarnessCompositeBackend,
  HarnessEngine
} from "../index.js";
import { DEFAULT_SYSTEM_PROMPT } from "../engine/prompt-and-turn-input.js";
import { createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

class ScriptedToolCallModel extends BaseChatModel {
  private turn = 0;

  constructor(private readonly commands: string[]) {
    super({});
  }

  _llmType(): string {
    return "scripted-tool-model";
  }

  override bindTools() {
    return this as never;
  }

  async _generate(_messages: BaseMessage[]): Promise<ChatResult> {
    const idx = this.turn;
    this.turn += 1;
    if (idx < this.commands.length) {
      const cmd = this.commands[idx]!;
      return {
        generations: [
          {
            text: "",
            message: new AIMessage({
              content: "",
              tool_calls: [
                {
                  id: `tc_exec_${idx}`,
                  name: "execute",
                  args: { command: cmd },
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
          text: "all done",
          message: new AIMessage({ content: "all done" })
        }
      ]
    };
  }
}

describe("#802 同步 execute 非零退出错误标记 & #803 /scratch/ 虚拟路径 Shell 不可见提示", () => {
  describe("#802 sync execute non-zero exit returns ToolMessage status=error", () => {
    it("marks non-zero sync execute results as status=error while keeping exit code 0 and background launches successful", async () => {
      const driver = createInMemoryDriver();
      const backend = createHarnessCompositeBackend(driver.fs, driver.shell);

      // 1. 有 onExecute（主会话路径）
      const mwWithBg = createEnhancedFilesystemMiddleware({
        backend,
        onExecute: async ({ command, runInBackground }) => {
          if (runInBackground) {
            return {
              mode: "background",
              task: {
                taskId: "bgt_1",
                sessionId: "s1",
                kind: "shell",
                label: command,
                command,
                status: "running",
                startedAt: new Date().toISOString(),
                totalOutputChars: 0,
                logAvailable: true
              }
            };
          }
          if (command.includes("exit /b 7")) {
            return {
              mode: "sync",
              result: { output: "stderr line", exitCode: 7, truncated: false }
            };
          }
          return {
            mode: "sync",
            result: { output: "", exitCode: 0, truncated: false }
          };
        }
      });

      const execWithBg = (mwWithBg.tools as DynamicStructuredTool[]).find(
        (t) => t.name === "execute"
      )!;

      const failRes = await execWithBg.invoke(
        { command: "exit /b 7" },
        { toolCall: { id: "tc_fail", name: "execute", args: { command: "exit /b 7" } } } as never
      );
      expect(ToolMessage.isInstance(failRes)).toBe(true);
      expect((failRes as ToolMessage).status).toBe("error");
      expect(String((failRes as ToolMessage).content)).toContain("stderr line");
      expect(String((failRes as ToolMessage).content)).toContain("[Command exited with code 7]");

      const okRes = await execWithBg.invoke(
        { command: "exit /b 0" },
        { toolCall: { id: "tc_ok", name: "execute", args: { command: "exit /b 0" } } } as never
      );
      expect(ToolMessage.isInstance(okRes) ? (okRes as ToolMessage).status : "success").not.toBe(
        "error"
      );
      expect(String(ToolMessage.isInstance(okRes) ? (okRes as ToolMessage).content : okRes)).toContain(
        "[Command succeeded with no output]"
      );

      const bgRes = await execWithBg.invoke(
        { command: "sleep 10", run_in_background: true },
        {
          toolCall: {
            id: "tc_bg",
            name: "execute",
            args: { command: "sleep 10", run_in_background: true }
          }
        } as never
      );
      expect(ToolMessage.isInstance(bgRes) ? (bgRes as ToolMessage).status : "success").not.toBe(
        "error"
      );
      expect(String(ToolMessage.isInstance(bgRes) ? (bgRes as ToolMessage).content : bgRes)).toContain(
        "bgt_1"
      );

      // 2. 无 onExecute（子代理 / Worker 路径）
      driver.shell.execute = async (command: string) =>
        command.includes("fail")
          ? { output: "subagent fail", exitCode: 255, truncated: false }
          : { output: "subagent ok", exitCode: 0, truncated: false };

      const mwDirect = createEnhancedFilesystemMiddleware({ backend });
      const execDirect = (mwDirect.tools as DynamicStructuredTool[]).find(
        (t) => t.name === "execute"
      )!;

      const directFail = await execDirect.invoke(
        { command: "run fail" },
        { toolCall: { id: "tc_sub_fail", name: "execute", args: { command: "run fail" } } } as never
      );
      expect(ToolMessage.isInstance(directFail)).toBe(true);
      expect((directFail as ToolMessage).status).toBe("error");
      expect(String((directFail as ToolMessage).content)).toContain("[Command exited with code 255]");

      const directOk = await execDirect.invoke(
        { command: "run ok" },
        { toolCall: { id: "tc_sub_ok", name: "execute", args: { command: "run ok" } } } as never
      );
      expect(ToolMessage.isInstance(directOk) ? (directOk as ToolMessage).status : "success").not.toBe(
        "error"
      );
    });

    it("emits tool.completed with isError=true for non-zero exit and isError=false for exit 0 in HarnessEngine", async () => {
      const driver = createInMemoryDriver();
      driver.shell.execute = async (command: string) => {
        if (command.includes("7")) {
          return { output: "failed output", exitCode: 7, truncated: false };
        }
        return { output: "ok output", exitCode: 0, truncated: false };
      };

      const engine = new HarnessEngine({
        driver,
        autoClassifierModel: null,
        modelFactoryOptions: {
          mockModelFactory: () => new ScriptedToolCallModel(["exit /b 7", "exit /b 0"])
        }
      });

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
            temperature: 0.2,
            fallbackModels: []
          }
        ]
      });

      const session = await engine.createSession({
        title: "Execute Error Check",
        permissionMode: "bypass_permissions"
      });
      await engine.sendMessage({
        sessionId: session.id,
        content: "run commands"
      });
      await waitForStatus(engine, session.id, ["idle"]);

      const events = await driver.persistence.events.readAfter(session.id, 0);
      const completed = events
        .filter((e) => e.event.type === "tool.completed")
        .map((e) => e.event as { type: "tool.completed"; toolCallId: string; isError?: boolean; result: string });

      expect(completed).toHaveLength(2);
      expect(completed[0]?.isError).toBe(true);
      expect(completed[0]?.result).toContain("failed output");
      expect(completed[0]?.result).toContain("[Command exited with code 7]");

      expect(completed[1]?.isError).toBe(false);
      expect(completed[1]?.result).toContain("ok output");
    });
  });

  describe("#803 /scratch/ virtual path visibility guidance in tool descriptions, prompts, and write_file output", () => {
    it("documents /scratch/ shell invisibility in write_file, execute descriptions and DEFAULT_SYSTEM_PROMPT", () => {
      const driver = createInMemoryDriver();
      const backend = createHarnessCompositeBackend(driver.fs, driver.shell);
      const mw = createEnhancedFilesystemMiddleware({ backend });
      const tools = mw.tools as DynamicStructuredTool[];

      const writeTool = tools.find((t) => t.name === "write_file")!;
      const execTool = tools.find((t) => t.name === "execute")!;

      expect(writeTool.description).toContain("/scratch/");
      expect(writeTool.description).toMatch(/execute|shell/i);
      expect(execTool.description).toContain("/scratch/");
      expect(DEFAULT_SYSTEM_PROMPT).toContain("/scratch/");
      expect(DEFAULT_SYSTEM_PROMPT).toMatch(/execute/i);
    });

    it("appends a virtual-file shell-invisibility hint when write_file writes under /scratch/ while keeping regular workspace writes clean", async () => {
      const driver = createInMemoryDriver();
      const backend = createHarnessCompositeBackend(driver.fs, driver.shell);
      const mw = createEnhancedFilesystemMiddleware({ backend });
      const tools = mw.tools as DynamicStructuredTool[];
      const writeTool = tools.find((t) => t.name === "write_file")!;

      const scratchRes = await writeTool.invoke(
        { file_path: "/scratch/probe.txt", content: "scratch-marker" },
        {
          toolCall: {
            id: "tc_w_scratch",
            name: "write_file",
            args: { file_path: "/scratch/probe.txt", content: "scratch-marker" }
          }
        } as never
      );
      const scratchMsg =
        (scratchRes as { update?: { messages?: ToolMessage[] } })?.update?.messages?.[0] ??
        (scratchRes as ToolMessage);
      expect(String(scratchMsg.content)).toContain("Successfully wrote to '/scratch/probe.txt'");
      expect(String(scratchMsg.content)).toContain("/scratch/");
      expect(String(scratchMsg.content)).toMatch(/NOT visible to shell commands in execute/i);

      const diskRes = await writeTool.invoke(
        { file_path: "/probe.txt", content: "disk-marker" },
        {
          toolCall: {
            id: "tc_w_disk",
            name: "write_file",
            args: { file_path: "/probe.txt", content: "disk-marker" }
          }
        } as never
      );
      expect(ToolMessage.isInstance(diskRes)).toBe(true);
      expect(String((diskRes as ToolMessage).content)).toBe("Successfully wrote to '/probe.txt'");
      expect(await driver.fs.read("/probe.txt")).toBe("disk-marker");
    });
  });
});
