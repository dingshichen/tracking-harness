/**
 * 计划模式家目录存储端到端测试：
 * 验证 `/plans/**` 经 `PlanVirtualBackend` 落盘至 `~/.tracking-harness/plans/<sessionId>/`、不污染工作区、
 * 审批卡展示脱敏路径、不产生代码 Diff 与工作区交付物、批准切回执行模式后仍可读回计划，以及删除会话时同步清理。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AIMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { BaseChatModel, type BindToolsInput } from "@langchain/core/language_models/chat_models";
import type { ChatResult } from "@langchain/core/outputs";
import type { Runnable } from "@langchain/core/runnables";
import type { IFileSystemDriver } from "@tracking-harness/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { HarnessEngine } from "../engine/harness-engine.js";
import {
  createInMemoryDriver,
  enableMockProviderAndModel,
  waitForStatus
} from "./helpers/harness-core-helpers.js";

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
    return "sequence-tool-plan-home-mock";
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

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

/** 轻量真实磁盘 Plan 文件系统桩，用于在不反向依赖 driver-local 的前提下端到端验证磁盘落盘与清理。 */
function createDiskPlanFsStub(sessionPlanDir: string): IFileSystemDriver {
  const resolveAbs = (p: string) => {
    const rel = p.replaceAll("\\", "/").replace(/^\/+/, "");
    return path.join(sessionPlanDir, ...rel.split("/").filter(Boolean));
  };
  return {
    id: "test-disk-plan-fs",
    getRootPath: () => sessionPlanDir,
    setRootPath: async () => {},
    lsInfo: async (dirPath) => {
      try {
        const abs = resolveAbs(dirPath || "/");
        const entries = await fs.readdir(abs, { withFileTypes: true });
        return entries.map((e) => ({
          path: `/${e.name}${e.isDirectory() ? "/" : ""}`,
          name: e.name,
          isDir: e.isDirectory(),
          size: 0
        }));
      } catch {
        return [];
      }
    },
    read: async (filePath) => fs.readFile(resolveAbs(filePath), "utf8"),
    readRaw: async (filePath) => {
      const text = await fs.readFile(resolveAbs(filePath), "utf8");
      const now = new Date().toISOString();
      return { content: text.split(/\r?\n/), createdAt: now, modifiedAt: now };
    },
    write: async (filePath, content) => {
      const abs = resolveAbs(filePath);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, "utf8");
      return { path: filePath.startsWith("/") ? filePath : `/${filePath}` };
    },
    edit: async (filePath, oldString, newString) => {
      const abs = resolveAbs(filePath);
      const prev = await fs.readFile(abs, "utf8");
      if (!prev.includes(oldString)) return { error: "oldString not found" };
      await fs.writeFile(abs, prev.replace(oldString, newString), "utf8");
      return { path: filePath, occurrences: 1 };
    },
    globInfo: async () => [],
    grepRaw: async () => [],
    exists: async (filePath) => {
      try {
        await fs.access(resolveAbs(filePath));
        return true;
      } catch {
        return false;
      }
    },
    delete: async (filePath) => {
      await fs.rm(resolveAbs(filePath), { force: true });
      return { path: filePath };
    },
    tree: async () => []
  };
}

describe("Plan mode home-directory storage (~/.tracking-harness/plans/<sessionId>)", () => {
  it("writes plans to ~/.tracking-harness/plans/<sessionId>, keeps workspace clean, shows display path on approval, stays readable after exit, and cleans up on deleteSession", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-e2e-plan-home-"));
    cleanups.push(() => fs.rm(baseDir, { recursive: true, force: true }));

    const fakeHome = path.join(baseDir, "home");
    const plansRoot = path.join(fakeHome, ".tracking-harness", "plans");
    await fs.mkdir(fakeHome, { recursive: true });

    const driver = createInMemoryDriver();
    driver.env.getSessionPlanStorage = (sessionId) => {
      const sessionPlanDir = path.join(plansRoot, sessionId);
      return {
        fs: createDiskPlanFsStub(sessionPlanDir),
        formatDisplayPath: (virtualPlanPath: string) => {
          const rel = virtualPlanPath
            .replaceAll("\\", "/")
            .replace(/^\/+/, "")
            .replace(/^plans\//, "");
          return `~/.tracking-harness/plans/${sessionId}/${rel}`;
        }
      };
    };
    driver.env.deleteSessionPlans = async (sessionId) => {
      const target = path.join(plansRoot, sessionId);
      try {
        await fs.access(target);
      } catch {
        return false;
      }
      await fs.rm(target, { recursive: true, force: true });
      return true;
    };

    const observedPlanReadTexts: string[] = [];

    const scriptedModel = new SequenceToolChatModel([
      // Step 0: 在 plan 模式下新建 /plans/auth.md（写入家目录，不污染工作区）
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_write_plan",
              name: "write_file",
              args: {
                file_path: "/plans/auth.md",
                content: "# 认证改造计划\n\n- 步骤1：新增 Token 刷新"
              }
            }
          ]
        }),
      // Step 1: 先读后改编辑 /plans/auth.md，验证 /plans/ 虚拟路由支持完整 read_file + edit_file
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_read_plan",
              name: "read_file",
              args: { file_path: "/plans/auth.md" }
            }
          ]
        }),
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_edit_plan",
              name: "edit_file",
              args: {
                file_path: "/plans/auth.md",
                old_string: "步骤1：新增 Token 刷新",
                new_string: "步骤1：新增 Token 刷新与回滚开关"
              }
            }
          ]
        }),
      // Step 3: 提交 exit_plan_mode 审批
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_exit_plan",
              name: "exit_plan_mode",
              args: {
                title: "认证改造计划",
                summary: "简要摘要",
                plan_file_path: "/plans/auth.md"
              }
            }
          ]
        }),
      // Step 4: 批准切换至 accept_edits 后，仍可读回 /plans/auth.md 对照计划，并写入工作区业务代码
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_read_plan_after_exit",
              name: "read_file",
              args: { file_path: "/plans/auth.md" }
            },
            {
              id: "tc_write_biz",
              name: "write_file",
              args: {
                file_path: "/src/auth.ts",
                content: "export const tokenRefresh = true;\n"
              }
            }
          ]
        }),
      (msgs) => {
        const readPlanToolMsg = [...msgs]
          .reverse()
          .find((m) => ToolMessage.isInstance(m) && m.tool_call_id === "tc_read_plan_after_exit");
        const content = readPlanToolMsg?.content;
        const text =
          typeof content === "string"
            ? content
            : Array.isArray(content)
              ? content
                  .map((b) => (typeof b === "object" && b && "text" in b ? String(b.text) : ""))
                  .join("\n")
              : "";
        observedPlanReadTexts.push(text);
        return new AIMessage({ content: "已按家目录中的批准计划完成实现。" });
      }
    ]);

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { mockModelFactory: () => scriptedModel }
    });
    await enableMockProviderAndModel(engine);

    const sessionA = await engine.createSession({ title: "Plan Home A", permissionMode: "plan" });
    await engine.sendMessage({ sessionId: sessionA.id, content: "制定认证改造计划" });
    await waitForStatus(engine, sessionA.id, "awaiting_approval");

    // 1. 用户工作区彻底没有 /plans/auth.md
    expect(driver.files.has("/plans/auth.md")).toBe(false);

    // 2. Plan 实际落盘在家目录 ~/.tracking-harness/plans/<sessionId>/auth.md，且包含编辑后的内容
    const expectedDiskPlanPath = path.join(plansRoot, sessionA.id, "auth.md");
    const diskBody = await fs.readFile(expectedDiskPlanPath, "utf8");
    expect(diskBody).toContain("步骤1：新增 Token 刷新与回滚开关");

    // 3. 计划阶段写入/编辑 /plans/auth.md 不触发代码 Diff 与工作区产出文件
    const detailBeforeApprove = await engine.getSessionDetail(sessionA.id);
    expect(detailBeforeApprove.events.some((e) => e.event.type === "diff.recorded")).toBe(false);
    expect(detailBeforeApprove.events.some((e) => e.event.type === "file.produced")).toBe(false);

    // 4. 审批卡事件携带脱敏后的家目录路径，并自动加载了最新磁盘计划正文
    const approvalEv = detailBeforeApprove.events.find(
      (e) => e.event.type === "approval.requested"
    );
    expect(approvalEv?.event.type).toBe("approval.requested");
    if (approvalEv?.event.type === "approval.requested") {
      expect(approvalEv.event.kind).toBe("plan");
      expect(approvalEv.event.planFilePath).toBe(
        `~/.tracking-harness/plans/${sessionA.id}/auth.md`
      );
      expect(approvalEv.event.planContent).toContain("步骤1：新增 Token 刷新与回滚开关");

      await engine.resumeApproval({
        sessionId: sessionA.id,
        interruptId: approvalEv.event.interruptId,
        decision: "approve",
        switchPermissionMode: "accept_edits"
      });
    }

    await waitForStatus(engine, sessionA.id, "idle");

    // 5. 切回执行模式后模型仍能读回 /plans/auth.md，且业务代码写到工作区并仅对业务代码记录 Diff
    expect(observedPlanReadTexts[0]).toContain("步骤1：新增 Token 刷新与回滚开关");
    expect(driver.files.get("/src/auth.ts")).toBe("export const tokenRefresh = true;\n");
    const detailAfter = await engine.getSessionDetail(sessionA.id);
    const diffs = detailAfter.events.filter((e) => e.event.type === "diff.recorded");
    expect(diffs).toHaveLength(1);
    if (diffs[0]?.event.type === "diff.recorded") {
      expect(diffs[0].event.diff.filePath).toBe("/src/auth.ts");
    }

    // 6. 另一个会话的同路径 Plan 独立存在，删除 sessionA 时仅清理 sessionA 的 Plan 目录
    const sessionB = await engine.createSession({ title: "Plan Home B", permissionMode: "plan" });
    const storageB = driver.env.getSessionPlanStorage!(sessionB.id)!;
    await storageB.fs.write("/auth.md", "# Session B Plan\n");

    await engine.deleteSession(sessionA.id);
    await expect(fs.access(path.join(plansRoot, sessionA.id))).rejects.toThrow();
    expect(await fs.readFile(path.join(plansRoot, sessionB.id, "auth.md"), "utf8")).toBe(
      "# Session B Plan\n"
    );
  }, 25_000);
});
