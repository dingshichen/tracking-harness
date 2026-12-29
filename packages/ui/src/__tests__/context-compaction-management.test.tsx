// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContextSnapshot } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { RightInspector } from "../components/RightInspector.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { buildCompactionManagementPlan } from "../utils/context-compaction-manager.js";
import { REAL_INIT, registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

const mockSnapshot: ContextSnapshot = {
  usedTokens: 24_000,
  totalTokens: 100_000,
  usedPercent: 24,
  reservedTokens: 10_000,
  reservedPercent: 10,
  allocatedTokens: 34_000,
  allocatedPercent: 34,
  freeTokens: 66_000,
  freePercent: 66,
  categories: [
    { key: "messages", label: "对话消息", tokens: 20_000, percent: 20, color: "#000" },
    { key: "memory_files", label: "记忆文件", tokens: 2_000, percent: 2, color: "#000" },
    { key: "skills", label: "Skills", tokens: 2_000, percent: 2, color: "#000" },
    { key: "autocompact_buffer", label: "自动压缩预留", tokens: 10_000, percent: 10, color: "#000" },
    { key: "free_space", label: "可用空间", tokens: 66_000, percent: 66, color: "#000" }
  ],
  mcpToolsList: [],
  memoryFilesList: [
    { id: "mem_agents", name: "AGENTS.md", source: "/memories/AGENTS.md", tokens: 1_200 }
  ],
  skillsList: [
    { id: "skill_qa", name: "ux-qa-auditor", source: "/skills/ux-qa-auditor/SKILL.md", tokens: 800 }
  ]
};

describe("上下文监控与压缩内容管理 (#754)", () => {
  beforeEach(() => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      rightInspectorOpen: true,
      activeSessionId: "sess_ctx_1",
      activeSessionStatus: "idle",
      pendingInterrupt: null,
      contextSnapshot: mockSnapshot,
      compactions: [],
      checkpoints: [{ checkpointId: "cp_before_compact", seq: 6, timestamp: "2026-12-22T08:00:00.000Z" }],
      pinnedContextMessageIdsBySession: {},
      pinnedContextAssetIdsBySession: {},
      pinnedContextToolCallIdsBySession: {},
      excludedContextToolCallIdsBySession: {},
      messages: [
        {
          id: "msg_1",
          role: "user",
          text: "请帮我检查核心模块架构和性能瓶颈并记录关键约束条件。",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: "2026-12-22T08:00:00.000Z"
        },
        {
          id: "msg_2",
          role: "assistant",
          text: "已扫描仓库目录并收集日志。",
          toolCalls: [
            {
              toolCallId: "tc_big_ls",
              toolName: "execute",
              args: { command: "ls -la" },
              category: "shell",
              result: "log-line-verbose-output ".repeat(120),
              status: "complete"
            }
          ],
          diffs: [],
          artifacts: [],
          createdAt: "2026-12-22T08:01:00.000Z"
        },
        {
          id: "msg_3",
          role: "user",
          text: "继续分析数据库连接池配置。",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: "2026-12-22T08:02:00.000Z"
        },
        {
          id: "msg_4",
          role: "assistant",
          text: "已完成连接池分析，准备进入下一阶段。",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: "2026-12-22T08:03:00.000Z"
        }
      ]
    });
  });

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      messages: [],
      compactions: [],
      contextSnapshot: null
    });
  });

  it("压缩计划准确识别候选消息、低价值工具输出并计算固定/排除后的释放 Token 与预算变化", () => {
    const messages = useHarnessStore.getState().messages;
    const basePlan = buildCompactionManagementPlan({
      messages,
      contextSnapshot: mockSnapshot,
      pinnedMessageIds: [],
      excludedToolCallIds: []
    });
    expect(basePlan.candidateMessages.map((m) => m.messageId)).toEqual(["msg_1", "msg_2"]);
    expect(basePlan.lowValueToolOutputs.map((t) => t.toolCallId)).toContain("tc_big_ls");
    expect(basePlan.estimatedFreedTokens).toBeGreaterThan(0);

    const pinnedAndExcluded = buildCompactionManagementPlan({
      messages,
      contextSnapshot: mockSnapshot,
      pinnedMessageIds: ["msg_1"],
      excludedToolCallIds: ["tc_big_ls"]
    });
    expect(pinnedAndExcluded.candidateMessages.map((m) => m.messageId)).toEqual(["msg_2"]);
    expect(pinnedAndExcluded.excludedSavedTokens).toBeGreaterThan(500);
    expect(pinnedAndExcluded.projectedUsedTokens).toBeLessThan(mockSnapshot.usedTokens);
  });

  it("右侧检查器展示候选预览、支持固定消息/规则/工具和排除低价值工具输出，并在压缩后提供查看摘要与恢复入口", async () => {
    const clientCall = vi.fn(async (method: string) => {
      if (method === "session.compact") {
        return {
          compacted: true,
          beforeTokens: 24_000,
          afterTokens: 4_500,
          summarizedMessages: 2,
          preservedMessages: 1,
          beforeCheckpointId: "cp_before_compact",
          summaryPreview: "已保留架构约束并压缩早期日志",
          snapshot: { ...mockSnapshot, usedTokens: 4_500, usedPercent: 4.5 }
        };
      }
      return {};
    });
    const rewindSession = vi.fn(async () => true);

    useHarnessStore.setState({
      client: { call: clientCall } as never,
      rewindSession,
      compactions: [
        {
          id: "sess_ctx_1:12",
          trigger: "manual",
          beforeTokens: 24_000,
          afterTokens: 4_500,
          summarizedCount: 2,
          summaryPreview: "已保留核心架构约束，归约目录扫描输出",
          beforeCheckpointId: "cp_before_compact",
          preCompactionItems: [
            { role: "user", preview: "请帮我检查核心模块架构", tokens: 42 },
            { role: "assistant", preview: "已扫描仓库目录并收集日志", tokens: 850 }
          ],
          timestamp: "2026-12-22T08:05:00.000Z"
        }
      ]
    });

    render(<RightInspector platformBridge={createBrowserPlatformBridge()} />);

    // 1. 展开上下文板块与压缩内容管理
    fireEvent.click(screen.getByTestId("inspector-context-toggle"));
    expect(screen.getByTestId("context-estimated-freed-tokens").textContent).toContain("预计释放");
    fireEvent.click(screen.getByTestId("context-compaction-manager-toggle"));

    // 2. 固定消息 msg_1、排除低价值工具输出 tc_big_ls、固定记忆规则 AGENTS.md
    fireEvent.click(screen.getByTestId("context-pin-msg-msg_1"));
    fireEvent.click(screen.getByTestId("context-exclude-tool-tc_big_ls"));
    expect(screen.getByTestId("context-excluded-impact").textContent).toContain("排除节省");

    fireEvent.click(screen.getByText("记忆文件与项目规则"));
    fireEvent.click(screen.getByTestId("context-pin-asset-mem_agents"));

    // 3. 触发立即压缩，校验固定消息、固定规则与排除工具 ID 已传入 RPC
    fireEvent.click(screen.getByTestId("compact-context-btn"));
    await waitFor(() => {
      expect(clientCall).toHaveBeenCalledWith(
        "session.compact",
        expect.objectContaining({
          sessionId: "sess_ctx_1",
          pinnedMessageIds: ["msg_1"],
          excludedToolCallIds: ["tc_big_ls"],
          pinnedAssets: ["context-assets-memory:AGENTS.md"]
        })
      );
    });

    // 4. 压缩后支持查看压缩前摘要与一键恢复压缩前状态
    fireEvent.click(screen.getByTestId("compaction-view-summary-btn"));
    const preSummaryPanel = screen.getByTestId("compaction-pre-summary-panel");
    expect(preSummaryPanel.textContent).toContain("已保留核心架构约束");
    expect(preSummaryPanel.textContent).toContain("请帮我检查核心模块架构");

    fireEvent.click(screen.getByTestId("compaction-restore-btn"));
    await waitFor(() => {
      expect(rewindSession).toHaveBeenCalledWith({
        checkpointId: "cp_before_compact",
        restoreFiles: false
      });
    });
  });
});
