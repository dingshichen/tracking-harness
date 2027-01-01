import { describe, expect, it, vi } from "vitest";
import type { BotDetail, SessionSearchResponse, SessionSummary } from "@tracking-harness/protocol";
import {
  registerCloudBotCleanup,
  rpcCall,
  setupSuperagentCluster
} from "./helpers/cloud-bots-helpers.js";

/**
 * 云端聊天产物搜索二次校验最小化回归测试 (#859)：
 * 命中少量产物时仅校验涉及的交付标识最新状态，不传输不相关产物及任何正文，
 * 并保留同一交付物最新版本、内部路径排除、成员范围与清空历史边界语义。
 * @author ding.shichen
 */

registerCloudBotCleanup();

describe("Cloud chat search artifact latest-status validation (#859)", () => {
  it("validates only matched deliverable keys without reading unrelated artifact bodies", async () => {
    const { baseUrl, cp, db, alice, bob } = await setupSuperagentCluster();
    const orch = cp.superagentOrchestrator!;

    const { bot, session } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "产物检索优化测试助手", instructions: "测试" }
    );

    const largeFillerBody = "无关历史产物正文_".repeat(200);
    const totalUnrelated = 200;

    // 批量写入 200 条无关历史产物（带较大正文），模拟长期活跃会话
    await db.transaction(async (tx) => {
      const seqStartRes = await tx.query<{ last_seq: number }>(
        "SELECT last_seq FROM cc_cloud_sessions WHERE id = $1",
        [session.id]
      );
      let seq = Number(seqStartRes.rows[0]?.last_seq ?? 0);
      const nowIso = new Date().toISOString();
      for (let i = 0; i < totalUnrelated; i += 1) {
        seq += 1;
        const ev = {
          type: "artifact.emitted",
          ticketId: `tkt_noise_${i}`,
          artifact: {
            artifactId: `art_noise_${i}`,
            deliverableId: `del_noise_${i}`,
            title: `历史无关报告-${i}`,
            kind: "markdown",
            content: `${largeFillerBody} #${i}`,
            deliveryRole: "final",
            version: 1,
            createdAt: nowIso
          }
        };
        await tx.query(
          `INSERT INTO cc_chat_events (
             session_id, seq, run_id, message_id, thread_root_id, event_type, search_text, timestamp, event_json
           ) VALUES ($1, $2, $3, NULL, NULL, 'artifact.emitted', $4, $5::timestamptz, $6::jsonb)`,
          [
            session.id,
            seq,
            `run_noise_${i}`,
            `历史无关报告-${i}\n${largeFillerBody} #${i}`,
            nowIso,
            JSON.stringify(ev)
          ]
        );
      }
      await tx.query("UPDATE cc_cloud_sessions SET last_seq = $2 WHERE id = $1", [session.id, seq]);
    });

    // 写入 1 个可命中的终稿产物（含 deliverableId 且经 v1->v2 更新为 final）
    await orch.eventStore.append(session.id, "run_hit_1", {
      type: "artifact.emitted",
      ticketId: "tkt_hit_859",
      artifact: {
        artifactId: "art_hit_859_v1",
        deliverableId: "del_hit_859",
        title: "核心交付清单",
        kind: "markdown",
        content: "旧版内容",
        deliveryRole: "final",
        version: 1,
        createdAt: new Date().toISOString()
      }
    });
    await orch.eventStore.append(session.id, "run_hit_2", {
      type: "artifact.emitted",
      ticketId: "tkt_hit_859",
      artifact: {
        artifactId: "art_hit_859_v2",
        deliverableId: "del_hit_859",
        title: "核心交付清单",
        kind: "markdown",
        content: "包含 UniqueArtifactNeedle859 的最新终稿说明",
        deliveryRole: "final",
        version: 2,
        createdAt: new Date().toISOString()
      }
    });

    // 写入 1 个先 final 后被降级为 intermediate 的交付物（不应命中）
    await orch.eventStore.append(session.id, "run_revoked_1", {
      type: "artifact.emitted",
      ticketId: "tkt_revoked_859",
      artifact: {
        artifactId: "art_revoked_859_v1",
        deliverableId: "del_revoked_859",
        title: "已撤回交付物",
        kind: "markdown",
        content: "RevokedNeedle859 初版终稿",
        deliveryRole: "final",
        version: 1,
        createdAt: new Date().toISOString()
      }
    });
    await orch.eventStore.append(session.id, "run_revoked_2", {
      type: "artifact.emitted",
      ticketId: "tkt_revoked_859",
      artifact: {
        artifactId: "art_revoked_859_v2",
        deliverableId: "del_revoked_859",
        title: "已撤回交付物",
        kind: "markdown",
        content: "RevokedNeedle859 改为中间草稿",
        deliveryRole: "intermediate",
        version: 2,
        createdAt: new Date().toISOString()
      }
    });

    // 写入 1 个内部路径排除产物（不应命中）
    await orch.eventStore.append(session.id, "run_excluded_1", {
      type: "artifact.emitted",
      ticketId: "tkt_excluded_859",
      artifact: {
        artifactId: "art_excluded_859",
        title: "内部记忆产物",
        kind: "markdown",
        content: "ExcludedPathNeedle859",
        filePath: "/memories/MEMORY.md",
        deliveryRole: "final",
        version: 1,
        createdAt: new Date().toISOString()
      }
    });

    // 监控二次校验 SQL 的返回行数、列名与字节体量
    const validationQueries: Array<{
      sql: string;
      rowCount: number;
      payloadBytes: number;
      columns: string[];
    }> = [];
    const origQuery = db.query.bind(db);
    const spy = vi.spyOn(db, "query").mockImplementation((async (sql: string, params?: unknown[]) => {
      const result = await origQuery(sql, params);
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (/event_type = 'artifact\.emitted'/i.test(normalized)) {
        validationQueries.push({
          sql: normalized,
          rowCount: result.rows.length,
          payloadBytes: Buffer.byteLength(JSON.stringify(result.rows), "utf8"),
          columns: result.rows[0] ? Object.keys(result.rows[0]) : []
        });
      }
      return result;
    }) as typeof db.query);

    try {
      const hitRes = await rpcCall<SessionSearchResponse>(
        baseUrl,
        alice.accessToken,
        "session.search",
        {
          query: "UniqueArtifactNeedle859",
          scope: "artifacts",
          limit: 1
        }
      );

      expect(hitRes.items).toHaveLength(1);
      expect(hitRes.items[0]!.sessionId).toBe(session.id);
      expect(hitRes.items[0]!.artifactId ?? hitRes.items[0]!.hits?.[0]?.artifactId).toBe("art_hit_859_v2");

      // 二次校验只读取涉及的 1 个交付标识状态，绝不返回 event_json 正文，不读取 200 条无关产物
      expect(validationQueries).toHaveLength(1);
      expect(validationQueries[0]!.sql).not.toMatch(/SELECT\b[^]*?\be\.event_json\s*(?:,|FROM)/i);
      expect(validationQueries[0]!.columns).toEqual(["session_id", "deliverable_key", "delivery_role"]);
      expect(validationQueries[0]!.rowCount).toBe(1);
      expect(validationQueries[0]!.payloadBytes).toBeLessThan(512);

      // 降级为 intermediate 的交付物不可搜出
      const revokedRes = await rpcCall<SessionSearchResponse>(
        baseUrl,
        alice.accessToken,
        "session.search",
        { query: "RevokedNeedle859", scope: "artifacts" }
      );
      expect(revokedRes.items).toHaveLength(0);

      // 内部排除路径产物不可搜出，且无需触发二次校验查询
      const beforeExcludedCount = validationQueries.length;
      const excludedRes = await rpcCall<SessionSearchResponse>(
        baseUrl,
        alice.accessToken,
        "session.search",
        { query: "ExcludedPathNeedle859", scope: "artifacts" }
      );
      expect(excludedRes.items).toHaveLength(0);
      expect(validationQueries.length).toBe(beforeExcludedCount);

      // 非成员 Bob 无法搜出 Alice 的 Bot 私聊产物
      const bobRes = await rpcCall<SessionSearchResponse>(
        baseUrl,
        bob.accessToken,
        "session.search",
        { query: "UniqueArtifactNeedle859", scope: "artifacts" }
      );
      expect(bobRes.items).toHaveLength(0);

      // 清空历史水位之后，旧产物不可再搜出
      await db.query(
        `UPDATE cc_session_participants
         SET cleared_before_seq = (SELECT last_seq FROM cc_cloud_sessions WHERE id = $1)
         WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2`,
        [session.id, alice.user.id]
      );
      const afterClearRes = await rpcCall<SessionSearchResponse>(
        baseUrl,
        alice.accessToken,
        "session.search",
        { query: "UniqueArtifactNeedle859", scope: "artifacts" }
      );
      expect(afterClearRes.items).toHaveLength(0);
    } finally {
      spy.mockRestore();
      void bot;
    }
  }, 30_000);
});
