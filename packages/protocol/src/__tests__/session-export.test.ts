import { describe, expect, it } from "vitest";
import {
  buildSessionExportFileName,
  formatSessionExport,
  reconstructExportMessages,
  resolveEffectiveExportEvents,
  type HarnessEventEnvelope,
  type SessionDetail
} from "../index.js";

function makeBaseSession(): SessionDetail["session"] {
  return {
    id: "sess_export_681",
    title: "群聊导出回归",
    kind: "group",
    status: "idle",
    permissionMode: "auto",
    workspaceRoot: "/workspace",
    lastSeq: 12,
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-20T10:10:00.000Z"
  };
}

describe("session-export regressions (#681)", () => {
  it("escapes Windows reserved device names and truncates overly long titles in buildSessionExportFileName", () => {
    for (const reserved of ["CON", "con", "PRN", "aux", "NUL", "COM1", "com9", "LPT1", "lpt9", "CON.backup"]) {
      const mdName = buildSessionExportFileName(reserved, "markdown", "s1");
      const jsonName = buildSessionExportFileName(reserved, "json", "s1");
      expect(mdName.startsWith("_")).toBe(true);
      expect(mdName.endsWith(".md")).toBe(true);
      expect(jsonName.startsWith("_")).toBe(true);
      expect(jsonName.endsWith(".json")).toBe(true);
    }

    const longChinese = "这是一个非常长的中文会话标题用于验证导出文件名长度截断保护机制".repeat(6);
    const mdLong = buildSessionExportFileName(longChinese, "markdown", "s2");
    expect(mdLong.endsWith(".md")).toBe(true);
    expect(mdLong.length).toBeLessThanOrEqual(83);

    // 截断后末尾不得残留点号或空格
    const trailingDots = `${"a".repeat(78)}...   extra`;
    const sanitized = buildSessionExportFileName(trailingDots, "markdown", "s3");
    expect(sanitized).toBe(`${"a".repeat(78)}.md`);
  });

  it("handles out-of-order events with session.rewound in resolveEffectiveExportEvents", () => {
    const events: HarnessEventEnvelope[] = [
      {
        seq: 5,
        sessionId: "sess_rw",
        runId: "r2",
        timestamp: "2026-12-20T10:05:00.000Z",
        event: {
          type: "message.completed",
          messageId: "m_after",
          content: "回退后新回复"
        }
      },
      {
        seq: 3,
        sessionId: "sess_rw",
        runId: "r1",
        timestamp: "2026-12-20T10:03:00.000Z",
        event: {
          type: "message.completed",
          messageId: "m_discarded",
          content: "被回退的旧回复"
        }
      },
      {
        seq: 1,
        sessionId: "sess_rw",
        runId: "r1",
        timestamp: "2026-12-20T10:01:00.000Z",
        event: {
          type: "message.user",
          messageId: "m_u1",
          content: "第一轮提问",
          attachments: []
        }
      },
      {
        seq: 4,
        sessionId: "sess_rw",
        runId: "r2",
        timestamp: "2026-12-20T10:04:00.000Z",
        event: {
          type: "session.rewound",
          toSeq: 2,
          restoredFiles: []
        }
      },
      {
        seq: 2,
        sessionId: "sess_rw",
        runId: "r1",
        timestamp: "2026-12-20T10:02:00.000Z",
        event: {
          type: "message.completed",
          messageId: "m_a1",
          content: "保留的第一轮回复"
        }
      }
    ];

    const effective = resolveEffectiveExportEvents(events);
    expect(effective.map((e) => e.seq)).toEqual([1, 2, 5]);
    const messages = reconstructExportMessages(events);
    expect(messages.map((m) => m.id)).toEqual(["m_u1", "m_a1", "m_after"]);
  });

  it("filters intermediate artifacts, uses Chinese heading, keeps senders/assistant attachments/notices/produced files, and excludes subagent tool calls", () => {
    const events: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: "sess_export_681",
        runId: "run_1",
        timestamp: "2026-12-20T10:01:00.000Z",
        event: {
          type: "message.user",
          messageId: "msg_u1",
          content: "@研发Bot 请生成报告",
          attachments: [],
          sender: { kind: "user", id: "u_alice", name: "张敏" }
        }
      },
      {
        seq: 2,
        sessionId: "sess_export_681",
        runId: "run_1",
        timestamp: "2026-12-20T10:01:05.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc_parent",
          toolName: "task",
          category: "system",
          args: { prompt: "调研数据" },
          messageId: "msg_bot1"
        }
      },
      {
        seq: 3,
        sessionId: "sess_export_681",
        runId: "run_1",
        timestamp: "2026-12-20T10:01:06.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc_sub_1",
          parentToolCallId: "tc_parent",
          toolName: "internal_secret_sub_tool",
          category: "filesystem",
          args: { path: "/tmp/sub.txt" },
          messageId: "msg_bot1"
        }
      },
      {
        seq: 4,
        sessionId: "sess_export_681",
        runId: "run_1",
        timestamp: "2026-12-20T10:01:07.000Z",
        event: {
          type: "tool.output",
          toolCallId: "tc_sub_1",
          stream: "stdout",
          chunk: "子代理内部输出不应出现在导出中"
        }
      },
      {
        seq: 5,
        sessionId: "sess_export_681",
        runId: "run_1",
        timestamp: "2026-12-20T10:01:08.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc_sub_1",
          parentToolCallId: "tc_parent",
          toolName: "internal_secret_sub_tool",
          result: "子代理内部结果",
          durationMs: 25,
          isError: false,
          messageId: "msg_bot1"
        }
      },
      {
        seq: 6,
        sessionId: "sess_export_681",
        runId: "run_1",
        timestamp: "2026-12-20T10:01:10.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc_parent",
          toolName: "task",
          result: "调研完成",
          durationMs: 120,
          isError: false,
          messageId: "msg_bot1"
        }
      },
      {
        seq: 7,
        sessionId: "sess_export_681",
        runId: "run_1",
        timestamp: "2026-12-20T10:01:12.000Z",
        event: {
          type: "message.completed",
          messageId: "msg_bot1",
          content: "报告已生成，请查收附件。",
          sender: { kind: "bot", id: "bot_dev", name: "研发Bot" },
          attachments: [
            {
              id: "att_ast_1",
              kind: "image",
              name: "chart-preview.png",
              path: "/outputs/chart-preview.png",
              mimeType: "image/png"
            }
          ]
        }
      },
      {
        seq: 8,
        sessionId: "sess_export_681",
        runId: "run_1",
        timestamp: "2026-12-20T10:01:13.000Z",
        event: {
          type: "file.produced",
          messageId: "msg_bot1",
          file: {
            fileId: "file_final_1",
            name: "季度总结.pdf",
            path: "/outputs/季度总结.pdf",
            category: "file",
            mimeType: "application/pdf",
            deliveryRole: "final",
            createdAt: "2026-12-20T10:01:13.000Z"
          }
        }
      },
      {
        seq: 9,
        sessionId: "sess_export_681",
        runId: "run_1",
        timestamp: "2026-12-20T10:01:14.000Z",
        event: {
          type: "bot.file.produced",
          file: {
            fileId: "file_bot_1",
            name: "数据看板.html",
            path: "/outputs/数据看板.html",
            category: "page",
            deliveryRole: "final",
            createdAt: "2026-12-20T10:01:14.000Z"
          }
        }
      },
      {
        seq: 10,
        sessionId: "sess_export_681",
        runId: "run_1",
        timestamp: "2026-12-20T10:01:15.000Z",
        event: {
          type: "bot.file.produced",
          file: {
            fileId: "file_draft_skip",
            name: "草稿临时文件.tmp",
            path: "/tmp/draft.tmp",
            category: "file",
            deliveryRole: "intermediate",
            createdAt: "2026-12-20T10:01:15.000Z"
          }
        }
      },
      {
        seq: 11,
        sessionId: "sess_export_681",
        runId: "run_1",
        timestamp: "2026-12-20T10:01:16.000Z",
        event: {
          type: "bot.notice",
          noticeId: "notice_1",
          botId: "bot_dev",
          botName: "研发Bot",
          content: "沙箱任务已自动归档",
          reason: "system"
        }
      }
    ];

    const detail: SessionDetail = {
      session: makeBaseSession(),
      events,
      todos: [],
      diffs: [],
      artifacts: [
        {
          artifactId: "art_draft",
          title: "中间草稿笔记",
          kind: "markdown",
          content: "draft content",
          version: 1,
          deliveryRole: "intermediate",
          createdAt: "2026-12-20T10:01:08.000Z"
        },
        {
          artifactId: "art_final",
          title: "最终交付方案",
          kind: "markdown",
          content: "# Final",
          version: 2,
          deliveryRole: "final",
          createdAt: "2026-12-20T10:01:12.000Z"
        }
      ]
    };

    const md = formatSessionExport(detail, "markdown", "2026-12-20T10:20:00.000Z");
    expect(md.content).toContain("## 产物索引");
    expect(md.content).not.toContain("## Artifact 索引");
    expect(md.content).toContain("最终交付方案");
    expect(md.content).not.toContain("中间草稿笔记");

    // 发言者名称保留
    expect(md.content).toContain("### 1. 张敏（2026-12-20T10:01:00.000Z）");
    expect(md.content).toContain("### 2. 研发Bot（Bot）（2026-12-20T10:01:12.000Z）");
    expect(md.content).toContain("### 3. 研发Bot（系统通知）（2026-12-20T10:01:16.000Z）");
    expect(md.content).toContain("沙箱任务已自动归档");

    // 助手附件与交付文件保留，中间文件过滤
    expect(md.content).toContain("> 附件：`chart-preview.png`");
    expect(md.content).toContain("#### 交付文件");
    expect(md.content).toContain("`季度总结.pdf`");
    expect(md.content).toContain("`数据看板.html`");
    expect(md.content).not.toContain("草稿临时文件.tmp");

    // 主工具调用保留，子代理内部工具调用过滤
    expect(md.content).toContain("`task`");
    expect(md.content).not.toContain("internal_secret_sub_tool");
    expect(md.content).not.toContain("子代理内部输出不应出现在导出中");

    const jsonRes = formatSessionExport(detail, "json", "2026-12-20T10:20:00.000Z");
    const parsed = JSON.parse(jsonRes.content) as {
      artifacts: Array<{ artifactId: string }>;
      toolCalls: Array<{ toolCallId: string }>;
      producedFiles?: Array<{ fileId: string }>;
      messages: Array<{
        id: string;
        sender?: { name: string };
        attachments: Array<{ name: string }>;
        isNotice?: boolean;
      }>;
    };
    expect(parsed.artifacts.map((a) => a.artifactId)).toEqual(["art_final"]);
    expect(parsed.toolCalls.map((t) => t.toolCallId)).toEqual(["tc_parent"]);
    expect(parsed.producedFiles?.map((f) => f.fileId)).toEqual(["file_final_1", "file_bot_1"]);
    expect(parsed.messages[0]?.sender?.name).toBe("张敏");
    expect(parsed.messages[1]?.sender?.name).toBe("研发Bot");
    expect(parsed.messages[1]?.attachments.map((a) => a.name)).toEqual(["chart-preview.png"]);
    expect(parsed.messages[2]?.isNotice).toBe(true);
  });
});
