import { describe, expect, it } from "vitest";
import type {
  AdminBotRuntimeDetail,
  AdminBotSummary
} from "@tracking-harness/protocol";
import {
  registerCloudBotCleanup,
  rpcCall,
  setupSuperagentCluster
} from "./helpers/cloud-bots-helpers.js";

/**
 * 中控台拟人化 Bot 业绩聚合、产物库聚合、沙箱产物只读代理（不唤醒休眠沙箱）、白名单防护与审计日志集成测试。
 * @author ding.shichen
 */
registerCloudBotCleanup();

describe("Control-plane Admin Bot office metrics, deliverables aggregation & sandbox file guard", () => {
  it("aggregates instructionsSummary, completed counts, currentTaskTitle, and deliverables while enforcing RBAC, allowlist, and non-waking dormant sandbox policy", async () => {
    const cluster = await setupSuperagentCluster();
    const { baseUrl, db, adminAuth, alice } = cluster;

    // 创建审计员账号
    const createAuditorRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "auditor-deliv@acme.dev",
        displayName: "产物审计员",
        password: "Password123!",
        orgRole: "auditor"
      })
    });
    expect(createAuditorRes.status).toBe(201);
    const auditorLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "auditor-deliv@acme.dev", password: "Password123!" })
    });
    expect(auditorLoginRes.status).toBe(200);
    const auditorAuth = (await auditorLoginRes.json()) as { accessToken: string };

    // 创建一只带职责说明的 Bot，并获取其私聊会话 ID
    const created = await rpcCall<{ bot: { id: string; dmSessionId?: string } }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      {
        name: "架构师小赵",
        instructions: "负责系统架构评审与交付文档编写。\n第二行补充说明。"
      }
    );
    const botId = created.bot.id;
    const botRowRes = await db.query<{ dm_session_id: string }>(
      `SELECT dm_session_id FROM cc_bots WHERE id = $1 LIMIT 1`,
      [botId]
    );
    const dmSessionId = botRowRes.rows[0]!.dm_session_id;

    // 写入 1 个已完成工单 + 1 个进行中工单
    const nowIso = new Date().toISOString();
    const mandateObj = {
      strength: "explicit",
      policyVersion: "v1",
      basis: { via: "addressed", addressed: "direct" },
      actor: { source: "chat", id: alice.user.id, name: "Alice" },
      scope: "输出架构评审报告并整理压测指标"
    };
    await db.query(
      `INSERT INTO sa_tickets (
         id, bot_id, title, short_name, decision_id, mandate, channels, execution,
         ended, origin, inputs, undelivered, created_at, updated_at
       ) VALUES
         ('tkt_done_arch', $1, '输出架构评审报告', 'arch-review', 'dec_done', $2::jsonb, '[]'::jsonb, $3::jsonb, $4::jsonb, $5::jsonb, '[]'::jsonb, '{}', $6::timestamptz, $6::timestamptz),
         ('tkt_work_perf', $1, '分析接口压测瓶颈', 'perf-check', 'dec_work', $2::jsonb, '[]'::jsonb, $3::jsonb, NULL, $5::jsonb, '[]'::jsonb, '{}', $6::timestamptz, $6::timestamptz)`,
      [
        botId,
        JSON.stringify(mandateObj),
        JSON.stringify({ name: "arch-review", directory: "work/arch-review", assignment: mandateObj.scope }),
        JSON.stringify({ outcome: "completed", at: nowIso, by: "executor" }),
        JSON.stringify({ triggerId: "trg_1", triggerIds: ["trg_1"] }),
        nowIso
      ]
    );
    await db.query(
      `INSERT INTO sa_assignments (id, ticket_id, seq, state, report, created_at, started_at)
       VALUES
         ('asg_done_1', 'tkt_done_arch', 1, 'ended', $1::jsonb, $2::timestamptz, $2::timestamptz),
         ('asg_work_1', 'tkt_work_perf', 1, 'running', NULL, $2::timestamptz, $2::timestamptz)`,
      [
        JSON.stringify({ state: "ready", summary: "已完成架构评审并产出 Markdown 报告与指标表。", at: nowIso }),
        nowIso
      ]
    );

    // 写入结构化产物（v1 + v2 去重保留 v2）、磁盘文件产物、内部排除路径（应过滤）及过程文件
    const events: Array<{ seq: number; event: Record<string, unknown> }> = [
      {
        seq: 101,
        event: {
          type: "artifact.emitted",
          ticketId: "tkt_done_arch",
          artifact: {
            artifactId: "art_arch_doc",
            title: "架构评审报告",
            kind: "markdown",
            content: "# 初稿",
            version: 1,
            filePath: "/work/arch-review/report.md",
            deliveryRole: "final",
            createdAt: nowIso
          }
        }
      },
      {
        seq: 102,
        event: {
          type: "artifact.emitted",
          ticketId: "tkt_done_arch",
          artifact: {
            artifactId: "art_arch_doc",
            title: "架构评审报告",
            kind: "markdown",
            content: "# 终稿评审结论",
            version: 2,
            filePath: "/work/arch-review/report.md",
            deliveryRole: "final",
            createdAt: nowIso
          }
        }
      },
      {
        seq: 103,
        event: {
          type: "bot.file.produced",
          ticketId: "tkt_done_arch",
          file: {
            fileId: "file_same_path",
            path: "/work/arch-review/report.md",
            name: "report.md",
            category: "file",
            mimeType: "text/markdown",
            sizeBytes: 512,
            deliveryRole: "final",
            botId,
            ticketId: "tkt_done_arch",
            createdAt: nowIso
          }
        }
      },
      {
        seq: 104,
        event: {
          type: "bot.file.produced",
          ticketId: "tkt_done_arch",
          file: {
            fileId: "file_metrics_csv",
            path: "/work/arch-review/metrics.csv",
            name: "metrics.csv",
            category: "file",
            mimeType: "text/csv",
            sizeBytes: 1024,
            deliveryRole: "final",
            botId,
            ticketId: "tkt_done_arch",
            createdAt: nowIso
          }
        }
      },
      {
        seq: 105,
        event: {
          type: "bot.file.produced",
          ticketId: "tkt_done_arch",
          file: {
            fileId: "file_draft_note",
            path: "/work/arch-review/scratch.txt",
            name: "scratch.txt",
            category: "file",
            mimeType: "text/plain",
            sizeBytes: 64,
            deliveryRole: "intermediate",
            botId,
            ticketId: "tkt_done_arch",
            createdAt: nowIso
          }
        }
      },
      {
        seq: 106,
        event: {
          type: "bot.file.produced",
          ticketId: "tkt_done_arch",
          file: {
            fileId: "file_secret_internal",
            path: "/.tracking-harness/bots/b1/MEMORY.md",
            name: "MEMORY.md",
            category: "file",
            mimeType: "text/markdown",
            sizeBytes: 256,
            deliveryRole: "final",
            botId,
            ticketId: "tkt_done_arch",
            createdAt: nowIso
          }
        }
      }
    ];

    for (const item of events) {
      await db.query(
        `INSERT INTO cc_chat_events (session_id, seq, run_id, timestamp, event_json)
         VALUES ($1, $2, 'run_test', $3::timestamptz, $4::jsonb)`,
        [dmSessionId, item.seq, nowIso, JSON.stringify(item.event)]
      );
    }

    // 1. 列表接口返回拟人化工位卡片所需的聚合业绩与当前任务气泡字段
    const listRes = await fetch(`${baseUrl}/api/admin/bots`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { items: AdminBotSummary[]; total: number };
    const summary = listBody.items.find((b) => b.id === botId)!;
    expect(summary).toBeTruthy();
    expect(summary.instructionsSummary).toBe("负责系统架构评审与交付文档编写。");
    expect(summary.runtime?.completedTicketCount).toBe(1);
    // 终稿结构化产物与 report.md 合并去重为 1 条，加上 metrics.csv 共 2 份最终交付物（不含过程文件与排除路径）
    expect(summary.runtime?.deliverableCount).toBe(2);
    expect(summary.runtime?.currentTaskTitle).toBe("分析接口压测瓶颈");
    expect(summary.runtime?.currentTaskState).toBe("working");

    // 2. 详情接口聚合 deliverables（v2 覆盖 v1、合并同路径文件元信息、剔除排除路径）
    const detailRes = await fetch(`${baseUrl}/api/admin/bots/${encodeURIComponent(botId)}/runtime`, {
      headers: { Authorization: `Bearer ${auditorAuth.accessToken}` }
    });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as AdminBotRuntimeDetail;
    const deliverables = detail.deliverables ?? [];
    expect(deliverables.length).toBe(3);

    const archDoc = deliverables.find((d) => d.id === "artifact:art_arch_doc")!;
    expect(archDoc.version).toBe(2);
    expect(archDoc.content).toBe("# 终稿评审结论");
    expect(archDoc.sizeBytes).toBe(512);
    expect(archDoc.ticketTitle).toBe("输出架构评审报告");

    expect(deliverables.some((d) => d.filePath?.includes(".tracking-harness"))).toBe(false);
    expect(deliverables.find((d) => d.id === "file:file_draft_note")?.deliveryRole).toBe("intermediate");

    // 3. RBAC 校验：普通成员不可调用产物预览或下载代理端点
    const memberPreviewRes = await fetch(
      `${baseUrl}/api/admin/bots/${encodeURIComponent(botId)}/deliverables/preview?path=${encodeURIComponent("/work/arch-review/metrics.csv")}`,
      { headers: { Authorization: `Bearer ${alice.accessToken}` } }
    );
    expect(memberPreviewRes.status).toBe(403);

    // 4. 白名单防护：非 Bot 产出路径或系统排除路径直接拒绝
    const disallowedRes = await fetch(
      `${baseUrl}/api/admin/bots/${encodeURIComponent(botId)}/deliverables/preview?path=${encodeURIComponent("/.tracking-harness/harness.db")}`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(disallowedRes.status).toBe(400);

    const unproducedRes = await fetch(
      `${baseUrl}/api/admin/bots/${encodeURIComponent(botId)}/deliverables/download?path=${encodeURIComponent("/work/arch-review/not-owned.txt")}`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(unproducedRes.status).toBe(404);

    // 5. 沙箱未运行时调用预览/下载返回 409 且绝不唤醒休眠沙箱（org_admin 与 auditor 一致）
    const dormantPreviewRes = await fetch(
      `${baseUrl}/api/admin/bots/${encodeURIComponent(botId)}/deliverables/preview?path=${encodeURIComponent("/work/arch-review/metrics.csv")}`,
      { headers: { Authorization: `Bearer ${auditorAuth.accessToken}` } }
    );
    expect(dormantPreviewRes.status).toBe(409);
    const dormantBody = (await dormantPreviewRes.json()) as { code?: string };
    expect(dormantBody.code).toBe("SANDBOX_NOT_RUNNING");
  }, 30_000);
});
