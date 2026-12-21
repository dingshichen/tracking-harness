import { describe, expect, it } from "vitest";
import {
  CompactingSqliteSaver,
  SqlitePersistenceDriver,
  stripRedundantResponseMetadataFromJsonBytes
} from "../index.js";

describe("CompactingSqliteSaver 与会话检查点裁剪", () => {
  it("strips oversized response_metadata.tools and instructions while preserving output and usage", async () => {
    const bigTools = Array.from({ length: 120 }, (_, i) => ({
      type: "function",
      name: `tool_${i}`,
      description: "x".repeat(400)
    }));
    const payload = {
      v: 4,
      id: "cp_1",
      ts: "2026-12-21T00:00:00.000Z",
      channel_values: {
        messages: [
          {
            lc: 1,
            type: "constructor",
            id: ["langchain_core", "messages", "AIMessage"],
            kwargs: {
              content: "hello",
              response_metadata: {
                model_provider: "openai",
                model_name: "gpt-5",
                output: [{ type: "reasoning", id: "rs_1", summary: [{ text: "keep me" }] }],
                usage: { input_tokens: 120, output_tokens: 45 },
                tools: bigTools,
                instructions: "y".repeat(2000)
              }
            }
          }
        ]
      }
    };

    const rawBytes = Buffer.from(JSON.stringify(payload), "utf8");
    const stripped = stripRedundantResponseMetadataFromJsonBytes(rawBytes);
    expect(stripped).not.toBeNull();
    expect(stripped!.byteLength).toBeLessThan(rawBytes.byteLength / 10);

    const parsed = JSON.parse(Buffer.from(stripped!).toString("utf8")) as typeof payload;
    const rm = parsed.channel_values.messages[0]!.kwargs.response_metadata as Record<
      string,
      unknown
    >;
    expect(rm.tools).toBeUndefined();
    expect(rm.instructions).toBeUndefined();
    expect(rm.output).toEqual(payload.channel_values.messages[0]!.kwargs.response_metadata.output);
    expect(rm.usage).toEqual({ input_tokens: 120, output_tokens: 45 });
    expect(rm.model_provider).toBe("openai");
  });

  it("strips redundant metadata when persisting through CompactingSqliteSaver and prunes intermediate step checkpoints", async () => {
    const driver = new SqlitePersistenceDriver(":memory:");
    try {
      expect(driver.checkpointer).toBeInstanceOf(CompactingSqliteSaver);
      const sessionId = "sess_cp_prune_1";
      const now = new Date().toISOString();
      await driver.sessions.create({
        id: sessionId,
        title: "检查点裁剪测试",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/tmp",
        lastSeq: 0,
        createdAt: now,
        updatedAt: now
      });

      const bigTools = Array.from({ length: 80 }, (_, i) => ({
        type: "function",
        name: `mcp_tool_${i}`,
        description: "d".repeat(200)
      }));

      // 模拟单轮内 6 个图节点中间步骤 + 2 个回合检查点
      const cpIds = [
        "00000001-0000-6000-8000-000000000001",
        "00000002-0000-6000-8000-000000000002",
        "00000003-0000-6000-8000-000000000003", // 回合 1 记录的检查点
        "00000004-0000-6000-8000-000000000004",
        "00000005-0000-6000-8000-000000000005",
        "00000006-0000-6000-8000-000000000006" // 回合 2 最新检查点
      ];

      let parentId: string | undefined;
      for (let i = 0; i < cpIds.length; i += 1) {
        const cpId = cpIds[i]!;
        await driver.checkpointer.put(
          { configurable: { thread_id: sessionId, checkpoint_ns: "", checkpoint_id: parentId } },
          {
            v: 4,
            id: cpId,
            ts: now,
            channel_values: {
              messages: [
                {
                  id: `m_${i}`,
                  content: `step ${i}`,
                  response_metadata: {
                    model_provider: "openai",
                    output: [{ type: "message", text: `ok ${i}` }],
                    tools: bigTools
                  }
                }
              ]
            },
            channel_versions: { messages: i + 1 },
            versions_seen: {}
          },
          { source: "loop", step: i, parents: {} }
        );
        await driver.checkpointer.putWrites(
          { configurable: { thread_id: sessionId, checkpoint_ns: "", checkpoint_id: cpId } },
          [["messages", { step: i }]],
          `task_${i}`
        );
        parentId = cpId;
      }

      // 额外写入一条子图命名空间的废弃检查点，验证一并被清理
      await driver.checkpointer.put(
        { configurable: { thread_id: sessionId, checkpoint_ns: "subagent:1" } },
        {
          v: 4,
          id: "00000004-0000-6000-8000-000000000099",
          ts: now,
          channel_values: { messages: [] },
          channel_versions: { messages: 1 },
          versions_seen: {}
        },
        { source: "loop", step: 1, parents: {} }
      );

      // 校验存入 SQLite 的 checkpoint 已剥离 response_metadata.tools
      const rawRow = driver.db
        .prepare("SELECT checkpoint FROM checkpoints WHERE thread_id = ? AND checkpoint_id = ?")
        .get(sessionId, cpIds[5]!) as { checkpoint: Buffer };
      const storedText = rawRow.checkpoint.toString("utf8");
      expect(storedText).not.toContain("mcp_tool_0");
      expect(storedText).toContain("ok 5");

      // 在 event_log 中记录回合 1 的 checkpoint.recorded
      await driver.events.append(sessionId, "run_1", {
        type: "checkpoint.recorded",
        checkpointId: cpIds[2]!,
        parentCheckpointId: cpIds[1]!
      });

      const pruned = await driver.pruneSessionCheckpoints(sessionId, {
        keepCheckpointIds: [cpIds[5]!],
        keepLatestCount: 1
      });
      // cpIds[0], cpIds[3], cpIds[4] 与 subagent:1 共 4 条废弃检查点被裁剪；
      // writes 中 cpIds[0] 与 cpIds[4] 作为保留检查点的 parent 被安全保留，孤立中间节点 cpIds[3] 的 writes 被清除
      expect(pruned.deletedCheckpoints).toBe(4);
      expect(pruned.deletedWrites).toBe(1);

      // 回合 1 检查点（rewind 用）与最新检查点（续聊用）均可完整读回
      const turn1Tuple = await driver.checkpointer.getTuple({
        configurable: { thread_id: sessionId, checkpoint_ns: "", checkpoint_id: cpIds[2]! }
      });
      expect(turn1Tuple?.checkpoint.id).toBe(cpIds[2]);

      const latestTuple = await driver.checkpointer.getTuple({
        configurable: { thread_id: sessionId, checkpoint_ns: "" }
      });
      expect(latestTuple?.checkpoint.id).toBe(cpIds[5]);

      // 中间步骤与子图废弃检查点均已清除
      const midTuple = await driver.checkpointer.getTuple({
        configurable: { thread_id: sessionId, checkpoint_ns: "", checkpoint_id: cpIds[3]! }
      });
      expect(midTuple).toBeUndefined();
    } finally {
      await driver.close();
    }
  });
});
