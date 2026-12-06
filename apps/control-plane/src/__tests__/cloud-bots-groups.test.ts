import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { key } from "@tracking-harness/superagent-core";
import { buildChatTriggersForMessage } from "../superagent/sources/chat-source.js";
import type {
  AttachmentRef,
  AuthTokensResponse,
  BotAvatarUploadResponse,
  BotDetail,
  BotSummary,
  BotTicketCard,
  BotTicketDetail,
  ControlProviderSummary,
  HarnessEventEnvelope,
  ManagedRuntimeContext,
  OrganizationSummary,
  SessionDetail,
  SessionSummary
} from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  createPgliteDatabase,
  LocalProcessSandboxLifecycleManager,
  runControlPlaneMigrations
} from "../index.js";

/**
 * Super-agent 云端 Bot 引擎全链路集成测试：
 * 覆盖静态 DDL 守卫、Router/Worker 模型分层、Bot 目录/头像/分享/并发私聊幂等、
 * Router 直答与多 Worker 并行、话题快路径与 handback、群聊门控与 P0 权限/状态隔离、
 * Attention 卡片闭环、异步后台任务、文件/产物产出与附件真实落盘、
 * 并发原子发号、WS subscribed 确认帧、停止/例行任务调度与重启恢复。
 * @author ding.shichen
 */

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
}, 25_000);

async function rpcCall<T>(
  baseUrl: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`
  };
  if (sessionId) {
    headers["X-Session-Id"] = sessionId;
  }
  const res = await fetch(`${baseUrl}/rpc`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `rpc_${Date.now()}_${Math.random()}`,
      method,
      params
    })
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as {
    result?: T;
    error?: { code: number; message: string; data?: { code?: string; status?: number } };
  };
  if (json.error) {
    const err = new Error(json.error.message) as Error & {
      rpcCode?: number;
      errorCode?: string;
      status?: number;
    };
    err.rpcCode = json.error.code;
    err.errorCode = json.error.data?.code;
    err.status = json.error.data?.status;
    throw err;
  }
  return json.result as T;
}

async function waitForCondition<T>(
  fn: () => Promise<T>,
  predicate: (val: T) => boolean,
  timeoutMs = 15_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last!: T;
  while (Date.now() < deadline) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 120));
  }
  return last;
}

async function setupSuperagentCluster(options?: {
  botDecisionReminderAfterMs?: number;
  githubConnection?: {
    clientId?: string;
    clientSecret?: string;
    authorizeUrl?: string;
    tokenUrl?: string;
    apiBaseUrl?: string;
    mcpUrl?: string;
  };
}) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-sa-"));
  const db = await createPgliteDatabase();
  await runControlPlaneMigrations(db);
  const sandboxManager = new LocalProcessSandboxLifecycleManager(path.join(tempDir, "sandboxes"));

  const cp = await createControlPlaneServer({
    db,
    sandboxManager,
    jwtSecret: "test-jwt-secret-superagent-32-chars!!",
    encryptionKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    autoSyncModelCatalog: false,
    superagentPassIntervalMs: 120,
    superagentEffectPollIntervalMs: 80,
    ...(options?.botDecisionReminderAfterMs !== undefined
      ? { botDecisionReminderAfterMs: options.botDecisionReminderAfterMs }
      : {}),
    ...(options?.githubConnection ? { githubConnection: options.githubConnection } : {})
  });
  const baseUrl = await cp.listen(0, "127.0.0.1");

  cleanups.push(async () => {
    await cp.close();
    await db.close();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      orgName: "Superagent Org",
      email: "admin@sa.test",
      displayName: "管理员",
      password: "AdminPassword123!"
    })
  });
  expect(bootRes.status).toBe(201);
  const adminAuth = (await bootRes.json()) as AuthTokensResponse;

  const provRes = await fetch(`${baseUrl}/api/admin/providers`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${adminAuth.accessToken}`
    },
    body: JSON.stringify({ name: "Org Mock", type: "mock", enabled: true })
  });
  const prov = (await provRes.json()) as ControlProviderSummary;

  const createModel = async (modelKey: string, label: string) => {
    const res = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ providerId: prov.id, modelKey, label, enabled: true })
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { id: string };
  };

  const workerModel = await createModel("mock-worker-agent", "Mock Worker");
  const routerModel = await createModel("mock-router-agent", "Mock Router");

  // 配置组织级 Bot Worker + Router 模型与并发上限
  const orgRes = await fetch(`${baseUrl}/api/admin/organization`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${adminAuth.accessToken}`
    },
    body: JSON.stringify({
      botModelId: workerModel.id,
      botReasoningEffort: "medium",
      botRouterModelId: routerModel.id,
      botRouterReasoningEffort: "low",
      botMaxWorkers: 4
    })
  });
  expect(orgRes.status).toBe(200);
  const org = (await orgRes.json()) as OrganizationSummary;

  const createMember = async (email: string, displayName: string) => {
    const r = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email,
        displayName,
        password: "MemberPassword123!",
        orgRole: "member"
      })
    });
    expect(r.status).toBe(201);
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "MemberPassword123!" })
    });
    expect(loginRes.status).toBe(200);
    return (await loginRes.json()) as AuthTokensResponse;
  };

  const alice = await createMember("alice@sa.test", "张三");
  const bob = await createMember("bob@sa.test", "李四");

  return {
    cp,
    db,
    sandboxManager,
    tempDir,
    baseUrl,
    adminAuth,
    org,
    prov,
    workerModel,
    routerModel,
    alice,
    bob
  };
}

const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

describe("Super-agent Cloud Bot Engine & Migrations", () => {
  it("enforces static DDL migration guard across all migration files including 0017", async () => {
    const migrationsDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../migrations"
    );
    const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
    expect(files).toContain("0017_superagent_engine.sql");
    expect(files).toContain("0018_user_dm_sessions.sql");
    expect(files).toContain("0019_bot_admin_status.sql");
    expect(files).toContain("0020_cloud_one_click_connections.sql");

    for (const file of files) {
      const sql = await fs.readFile(path.join(migrationsDir, file), "utf8");
      expect(sql).not.toMatch(/\bPREPARE\b/i);
      expect(sql).not.toMatch(/\bEXECUTE\b/i);
      expect(sql).not.toMatch(/\bDO\s+\$\$/i);
      // Expand-Contract：禁止在 Expand 阶段直接 DROP 旧表 cc_bot_inbox / cc_bot_decisions
      expect(sql).not.toMatch(/\bDROP\s+TABLE\b.*\bcc_bot_(?:inbox|decisions)\b/i);
    }

    const sql17 = await fs.readFile(path.join(migrationsDir, "0017_superagent_engine.sql"), "utf8");
    expect(sql17).toContain("ding.shichen");
    expect(sql17).toContain("sa_tickets");
    expect(sql17).toContain("sa_effects");
    expect(sql17).toContain("sa_outbox");
    expect(sql17).toContain("uq_cc_cloud_sessions_bot_dm");

    const sql18 = await fs.readFile(path.join(migrationsDir, "0018_user_dm_sessions.sql"), "utf8");
    expect(sql18).toContain("ding.shichen");
    expect(sql18).toContain("user_dm");
    expect(sql18).toContain("uq_cc_cloud_sessions_user_dm_pair");
    expect(sql18).toContain("cleared_before_seq");
    expect(sql18).toContain("cc_chat_attachments");

    const sql19 = await fs.readFile(path.join(migrationsDir, "0019_bot_admin_status.sql"), "utf8");
    expect(sql19).toContain("ding.shichen");
    expect(sql19).toContain("status");
    expect(sql19).toContain("disabled_at");
    expect(sql19).toContain("disabled_by_user_id");

    const sql20 = await fs.readFile(
      path.join(migrationsDir, "0020_cloud_one_click_connections.sql"),
      "utf8"
    );
    expect(sql20).toContain("ding.shichen");
    expect(sql20).toContain("provider_id");
    expect(sql20).toContain("auth_method");
    expect(sql20).toContain("account_login");
    expect(sql20).toContain("loopback_uri");
  });

  it("supports Router/Worker org model stratification, Bot CRUD/sharing/avatar ACL, idempotent DM creation, and P0 group/preference fixes", async () => {
    const { baseUrl, adminAuth, org, workerModel, routerModel, alice, bob, db } =
      await setupSuperagentCluster();

    expect(org.botModelId).toBe(workerModel.id);
    expect(org.botRouterModelId).toBe(routerModel.id);
    expect(org.botRouterReasoningEffort).toBe("low");
    expect(org.botMaxWorkers).toBe(4);

    // 越界 botMaxWorkers 校验
    const badOrgRes = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ botMaxWorkers: 99 })
    });
    expect(badOrgRes.status).toBe(400);

    // 上传自定义头像
    const avatarRes = await fetch(`${baseUrl}/api/bot-avatars`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        contentBase64: SAMPLE_PNG_BASE64,
        mimeType: "image/png"
      })
    });
    expect(avatarRes.status).toBe(200);
    const uploadedAvatar = (await avatarRes.json()) as BotAvatarUploadResponse;

    // 张三创建 Bot
    const created = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      {
        name: "研发助手",
        instructions: "负责排查构建与测试问题",
        avatar: { kind: "upload", avatarId: uploadedAvatar.avatarId }
      }
    );
    expect(created.bot.name).toBe("研发助手");
    expect(created.bot.isOwner).toBe(true);
    expect(created.session.kind).toBe("bot_dm");

    // 未分享前，李四看不到 Bot 且无法访问其头像
    const bobBotsBefore = await rpcCall<BotSummary[]>(baseUrl, bob.accessToken, "bot.list");
    expect(bobBotsBefore).toHaveLength(0);
    const bobAvatarDenied = await fetch(`${baseUrl}${uploadedAvatar.url}`, {
      headers: { Authorization: `Bearer ${bob.accessToken}` }
    });
    expect(bobAvatarDenied.status).toBe(403);

    // 分享给李四后，并发请求 bot.get 不会创建重复的私聊会话（uq_cc_cloud_sessions_bot_dm）
    await rpcCall<BotDetail>(baseUrl, alice.accessToken, "bot.update", {
      botId: created.bot.id,
      shareScope: "users",
      sharedUserIds: [bob.user.id]
    });
    const [bobBot1, bobBot2, bobBot3] = await Promise.all([
      rpcCall<BotDetail>(baseUrl, bob.accessToken, "bot.get", { botId: created.bot.id }),
      rpcCall<BotDetail>(baseUrl, bob.accessToken, "bot.get", { botId: created.bot.id }),
      rpcCall<BotDetail>(baseUrl, bob.accessToken, "bot.get", { botId: created.bot.id })
    ]);
    expect(bobBot1.dmSessionId).toBe(bobBot2.dmSessionId);
    expect(bobBot2.dmSessionId).toBe(bobBot3.dmSessionId);
    expect(bobBot1.dmSessionId).not.toBe(created.bot.dmSessionId);

    const dmCountRes = await db.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM cc_cloud_sessions WHERE bot_id = $1 AND owner_user_id = $2 AND kind = 'bot_dm'",
      [created.bot.id, bob.user.id]
    );
    expect(Number(dmCountRes.rows[0]?.cnt)).toBe(1);

    // 分享后李四可访问 Bot 头像
    const bobAvatarOk = await fetch(`${baseUrl}${uploadedAvatar.url}`, {
      headers: { Authorization: `Bearer ${bob.accessToken}` }
    });
    expect(bobAvatarOk.status).toBe(200);

    // 撤销分享后清理 cc_user_cloud_preferences（修复原 cc_cloud_preferences 表名错误）
    await rpcCall<BotDetail>(baseUrl, alice.accessToken, "bot.update", {
      botId: created.bot.id,
      shareScope: "private"
    });
    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.get", { sessionId: bobBot1.dmSessionId })
    ).rejects.toThrow(/访问权限|无权/);

    // Bot 私聊不可直接 session.delete
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.delete", { sessionId: created.bot.dmSessionId })
    ).rejects.toThrow(/不可单独删除/);

    // 群聊权限与个人置顶/归档隔离（P0）
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "核心研发群",
      participantUserIds: [bob.user.id],
      participantBotIds: [created.bot.id]
    });

    // 普通成员（李四）不能改群名、不能解散群聊
    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.update", {
        sessionId: group.id,
        title: "李四擅自改名"
      })
    ).rejects.toThrow(/群主/);
    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.delete", { sessionId: group.id })
    ).rejects.toThrow(/群主/);

    // 张三置顶群聊不影响李四的置顶状态
    await rpcCall(baseUrl, alice.accessToken, "session.update", {
      sessionId: group.id,
      isPinned: true
    });
    const aliceList = await rpcCall<SessionSummary[]>(baseUrl, alice.accessToken, "session.list");
    const bobList = await rpcCall<SessionSummary[]>(baseUrl, bob.accessToken, "session.list");
    expect(aliceList.find((s) => s.id === group.id)?.isPinned).toBe(true);
    expect(bobList.find((s) => s.id === group.id)?.isPinned).toBe(false);

    // 群主可以正常解散群聊，Bot 创建者可级联删除 Bot
    const delGroup = await rpcCall<{ deleted: boolean }>(
      baseUrl,
      alice.accessToken,
      "session.delete",
      { sessionId: group.id }
    );
    expect(delGroup.deleted).toBe(true);

    const delBot = await rpcCall<{ deleted: boolean }>(baseUrl, alice.accessToken, "bot.delete", {
      botId: created.bot.id
    });
    expect(delBot.deleted).toBe(true);
  }, 30_000);

  it("handles Router direct answer, parallel Workers without blocking, thread fast-path followup, and Worker handback", async () => {
    const { baseUrl, alice } = await setupSuperagentCluster();

    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "架构助手", instructions: "高效并行处理任务" }
    );

    // 1. 简单问答：Router 直接 sa_route(answer) 回复，不派生工单
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[sa-answer] 你好，今天进展如何？"
    });
    const afterAnswer = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) =>
        d.events.some(
          (e) => e.event.type === "message.completed" && e.event.content.includes("收到：")
        )
    );
    expect(
      afterAnswer.events.some(
        (e) => e.event.type === "message.completed" && e.event.content.includes("收到：")
      )
    ).toBe(true);
    expect(afterAnswer.tickets ?? []).toHaveLength(0);

    // 2. 并行提交两个工作任务（一个慢任务 + 一个快任务），应各自派生独立工单且互不阻塞
    const send1 = await rpcCall<{ runId: string; messageId: string; threadRootId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: bot.dmSessionId,
        content: "[sa-slow:400] 帮我排查订单服务慢查询"
      }
    );
    const send2 = await rpcCall<{ runId: string; messageId: string; threadRootId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: bot.dmSessionId,
        content: "[sa-task] 帮我整理接口变更清单"
      }
    );

    const ticketsAfterBoth = await waitForCondition(
      () =>
        rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
          sessionId: bot.dmSessionId
        }),
      (list) => list.length >= 2 && list.every((t) => t.state === "completed")
    );
    expect(ticketsAfterBoth.length).toBe(2);
    expect(ticketsAfterBoth.every((t) => t.state === "completed")).toBe(true);

    // 检查工单详情与话题详情
    const ticket2 = ticketsAfterBoth.find((t) => t.threadRootId === send2.threadRootId)!;
    expect(ticket2).toBeDefined();
    const detail2 = await rpcCall<BotTicketDetail>(baseUrl, alice.accessToken, "bot.ticket.get", {
      botId: bot.id,
      ticketId: ticket2.ticketId
    });
    expect(detail2.assignments.length).toBeGreaterThanOrEqual(1);
    expect(detail2.assignments[0]?.report?.state).toBe("ready");

    // 3. 话题内追问快路径：带 replyToMessageId 直接路由给原 Worker（sa_ack + sa_report）
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      replyToMessageId: send2.messageId,
      content: "顺便补充鉴权字段说明"
    });
    const threadDetail = await waitForCondition(
      () =>
        rpcCall<{
          rootEvent: HarnessEventEnvelope | null;
          events: HarnessEventEnvelope[];
          tickets: BotTicketCard[];
        }>(baseUrl, alice.accessToken, "session.thread.get", {
          sessionId: bot.dmSessionId,
          rootMessageId: send2.threadRootId
        }),
      (td) =>
        td.events.some(
          (e) =>
            e.event.type === "message.completed" && e.event.content.includes("收到补充信息")
        )
    );
    expect(threadDetail.rootEvent).not.toBeNull();
    expect(threadDetail.tickets.some((t) => t.ticketId === ticket2.ticketId)).toBe(true);
    expect(
      threadDetail.events.some(
        (e) => e.event.type === "message.completed" && e.event.content.includes("收到补充信息")
      )
    ).toBe(true);

    // 4. Worker 退回（sa_handback）：在旧话题下发无关新任务标记 [sa-handback]，应回流 Router 并由 Router 承接
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      replyToMessageId: send1.messageId,
      content: "[sa-handback] 顺便帮我新建一个独立工单检查日志"
    });
    const afterHandback = await waitForCondition(
      () =>
        rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
          sessionId: bot.dmSessionId
        }),
      (list) => list.length >= 3
    );
    expect(afterHandback.length).toBeGreaterThanOrEqual(3);
  }, 35_000);

  it("handles Attention card question & thread reply resolution, async bg_start, files/artifacts, real upload, and group mention gate", async () => {
    const { baseUrl, db, tempDir, alice, bob } = await setupSuperagentCluster();

    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "运维助手", instructions: "处理变更审批与后台脚本" }
    );

    // 1. Attention 提问卡片闭环
    const attSend = await rpcCall<{ messageId: string; threadRootId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: bot.dmSessionId,
        content: "[sa-attention] 帮我执行数据库索引清理"
      }
    );
    const withAttention = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) => (d.pendingAttentions?.length ?? 0) > 0
    );
    const attention = withAttention.pendingAttentions?.[0];
    expect(attention).toBeDefined();
    expect(attention?.question).toContain("是否同意继续");
    expect(
      withAttention.tickets?.find((t) => t.ticketId === attention?.ticketId)?.state
    ).toBe("person/answer");

    // 人类在对应话题下回复同意 → 直达 Worker → 解除 Attention 并汇报 ready
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      replyToMessageId: attSend.threadRootId,
      content: "同意继续执行"
    });
    const afterResolved = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) =>
        (d.pendingAttentions?.length ?? 0) === 0 &&
        d.events.some(
          (e) =>
            e.event.type === "bot.attention.resolved" &&
            e.event.ticketId === attention?.ticketId
        ) &&
        d.tickets?.find((t) => t.ticketId === attention?.ticketId)?.state === "completed"
    );
    expect(afterResolved.pendingAttentions ?? []).toHaveLength(0);
    expect(
      afterResolved.tickets?.find((t) => t.ticketId === attention?.ticketId)?.state
    ).toBe("completed");

    // 2. 异步后台任务（bg_start → 完成后唤醒 Worker → 汇报交付）
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[sa-bg] 帮我跑后台构建脚本"
    });
    const afterBg = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) =>
        d.events.some(
          (e) => e.event.type === "message.completed" && e.event.content.includes("bg-job-ok")
        )
    );
    expect(
      afterBg.events.some(
        (e) => e.event.type === "message.completed" && e.event.content.includes("bg-job-ok")
      )
    ).toBe(true);

    // 3. 文件产出（bot.file.produced + previewFile）与 Artifact（artifact.emitted）
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[sa-write:/report.md] 帮我写入巡检报告"
    });
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[sa-artifact:markdown:巡检交付物] 帮我生成产物"
    });
    const afterAssets = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) =>
        (d.libraryFiles?.length ?? 0) > 0 &&
        (d.artifacts?.length ?? 0) > 0
    );
    const producedFile = afterAssets.libraryFiles?.[0];
    expect(producedFile?.path).toContain("report.md");
    expect(afterAssets.artifacts.some((a) => a.title === "巡检交付物")).toBe(true);

    const preview = await rpcCall<{ kind: string; textContent?: string }>(
      baseUrl,
      alice.accessToken,
      "workspace.previewFile",
      { sessionId: bot.dmSessionId, path: producedFile!.path }
    );
    expect(preview.kind).toBe("text");
    expect(preview.textContent).toContain("Super-agent Worker");

    const botSpace = await db.query<{ runtime_space_id: string }>(
      "SELECT runtime_space_id FROM cc_bots WHERE id = $1", [bot.id]
    );
    const deleteProducedFile = (filePath: string) =>
      fs.unlink(path.join(tempDir, "sandboxes", botSpace.rows[0]!.runtime_space_id, filePath));
    await deleteProducedFile(producedFile!.path);
    const afterDelete = await rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
      sessionId: bot.dmSessionId
    });
    expect(afterDelete.events.some(({ event }) => event.type === "bot.file.produced")).toBe(true);
    expect(afterDelete.libraryFiles).toEqual([]);
    expect(afterDelete.artifacts.some((artifact) => artifact.title === "巡检交付物")).toBe(true);

    // 4. 真实附件上传落盘到 Bot 沙箱
    const uploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`,
        "X-Session-Id": bot.dmSessionId
      },
      body: JSON.stringify({
        sessionId: bot.dmSessionId,
        name: "spec.txt",
        contentBase64: Buffer.from("hello superagent", "utf8").toString("base64"),
        mimeType: "text/plain"
      })
    });
    expect(uploadRes.status).toBe(200);
    const attachment = (await uploadRes.json()) as AttachmentRef;
    expect(attachment.name).toContain("spec.txt");
    expect(attachment.path).toContain(".tracking-harness/uploads/");

    // 5. 群聊门控：未 @Bot 保持静默；显式 @Bot 回复
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "发布协同群",
      participantUserIds: [bob.user.id],
      participantBotIds: [bot.id]
    });
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: group.id,
      content: "大家今天下午 3 点同步一下进度"
    });
    await new Promise((r) => setTimeout(r, 600));
    const groupAfterChatter = await rpcCall<SessionDetail>(
      baseUrl,
      alice.accessToken,
      "session.get",
      { sessionId: group.id }
    );
    expect(groupAfterChatter.events.some((e) => e.event.type === "message.completed")).toBe(false);

    await rpcCall(baseUrl, bob.accessToken, "session.send", {
      sessionId: group.id,
      content: `@${bot.name} [sa-answer] 确认一下今天发版窗口`
    });
    const groupAfterMention = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
          sessionId: group.id
        }),
      (d) => d.events.some((e) => e.event.type === "message.completed")
    );
    expect(groupAfterMention.events.some((e) => e.event.type === "message.completed")).toBe(true);

    await rpcCall(baseUrl, bob.accessToken, "session.send", {
      sessionId: group.id,
      content: `@${bot.name} [sa-write:/group-report.md] 生成群聊报告`
    });
    const readGroup = () => rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", { sessionId: group.id });
    const groupWithFile = await waitForCondition(readGroup, (detail) => Boolean(detail.libraryFiles?.length));
    expect(groupWithFile.libraryFiles?.[0]?.name).toBe("group-report.md");
    await deleteProducedFile(groupWithFile.libraryFiles![0]!.path);
    expect((await readGroup()).libraryFiles).toEqual([]);
  }, 40_000);

  it("routes unspaced Chinese mentions to the longest matching group member (#365)", async () => {
    const { cp, baseUrl, db, org, alice, bob } = await setupSuperagentCluster();
    const createBot = (name: string) =>
      rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", { name, instructions: "整理周报" });
    const { bot: short } = await createBot("周报助手");
    const { bot: long } = await createBot("周报助手二");
    const { bot: humanPrefix } = await createBot("李");
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "周报群",
      participantUserIds: [bob.user.id],
      participantBotIds: [short.id, long.id, humanPrefix.id]
    });
    const session = await cp.superagentOrchestrator.chatSessions.assertChatOrSpaceAccess(group.id, {
      userId: alice.user.id,
      orgId: org.id
    });
    for (const [content, expected] of [
      ["@周报助手请看一下", [short.id]],
      ["@周报助手，请看", [short.id]],
      ["@周报助手的安排", [short.id]],
      ["@周报助手 请看", [short.id]],
      ["@周报助手二", [long.id]],
      ["@周报助手二请看 @周报助手 也请看", [short.id, long.id]],
      ["@李四请看 @所有人 请看 @周报助手XYZ", []]
    ] as const) {
      const triggers = await buildChatTriggersForMessage({
        db, session, messageId: "msg", threadRootId: "msg", content, attachments: [],
        sender: { userId: alice.user.id, displayName: "张三" },
        timestamp: new Date().toISOString()
      });
      expect(triggers.filter(({ trigger }) => trigger.addressed === "mention").map(({ botId }) => botId).sort(), content)
        .toEqual([...expected].sort());
    }
  });

  it("supports manual stop, routine scheduling & due dispatch, atomic concurrent event seq, and WS subscribed ack", async () => {
    const { cp, baseUrl, alice, db } = await setupSuperagentCluster();

    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "调度助手", instructions: "负责定时与长耗时任务" }
    );

    // 1. 并发 12 次 append 事件不产生 seq 冲突且严格单调
    const appended = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        cp.superagentOrchestrator.eventStore.append(
          bot.dmSessionId,
          `run_conc_${idx}`,
          {
            type: "bot.notice",
            noticeId: `ntc_conc_${idx}`,
            botId: bot.id,
            botName: bot.name,
            reason: "system",
            content: `并发消息 #${idx}`
          },
          { markUnreadForUsers: false }
        )
      )
    );
    const seqs = appended.map((e) => e.seq).sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

    // 2. WebSocket 订阅回放 + subscribed 确认帧 + 实时推送
    const wsTicketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({ purpose: "ws", sessionId: bot.dmSessionId })
    });
    expect(wsTicketRes.status).toBe(200);
    const { ticket: wsTicket } = (await wsTicketRes.json()) as { ticket: string };

    const wsFrames: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(
      `${baseUrl.replace(/^http/, "ws")}/ws?ticket=${encodeURIComponent(wsTicket)}`
    );
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (buf) => {
      wsFrames.push(JSON.parse(buf.toString()) as Record<string, unknown>);
    });
    ws.send(JSON.stringify({ type: "subscribe", sessionId: bot.dmSessionId, afterSeq: 10 }));

    await waitForCondition(
      async () => wsFrames,
      (frames) => frames.some((f) => f.type === "subscribed")
    );
    const subAck = wsFrames.find((f) => f.type === "subscribed");
    expect(subAck?.sessionId).toBe(bot.dmSessionId);
    expect(subAck?.lastSeq).toBe(12);
    const replayedSeqs = wsFrames
      .filter((f) => f.type === "event")
      .map((f) => (f.envelope as HarnessEventEnvelope).seq);
    expect(replayedSeqs).toEqual([11, 12]);

    // 追加一条实时事件，WS 应立即收到
    await cp.superagentOrchestrator.eventStore.append(
      bot.dmSessionId,
      "run_live",
      {
        type: "bot.notice",
        noticeId: "ntc_live_1",
        botId: bot.id,
        botName: bot.name,
        reason: "system",
        content: "实时事件"
      },
      { markUnreadForUsers: false }
    );
    await waitForCondition(
      async () => wsFrames,
      (frames) =>
        frames.some(
          (f) => f.type === "event" && (f.envelope as HarnessEventEnvelope).seq === 13
        )
    );
    ws.close();

    // 3. 人工停止慢任务
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[sa-slow:4000] 帮我执行长时间压测"
    });
    const slowTickets = await waitForCondition(
      () =>
        rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
          sessionId: bot.dmSessionId
        }),
      (list) => list.some((t) => !t.ended)
    );
    const runningTicket = slowTickets.find((t) => !t.ended)!;
    const stoppedCard = await rpcCall<BotTicketCard>(
      baseUrl,
      alice.accessToken,
      "bot.ticket.stop",
      { botId: bot.id, ticketId: runningTicket.ticketId, reason: "测试手动中止" }
    );
    expect(stoppedCard.state).toBe("stopped");
    expect(stoppedCard.ended?.outcome).toBe("stopped");

    // 4. 口头例行任务调度 + 到期触发（RoutineSource → 派单完成）
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[sa-routine] 30 分钟后检查服务延迟"
    });
    const routineRow = await waitForCondition(
      async () => {
        const res = await db.query<{ id: string; name: string; prompt: string }>(
          "SELECT id, name, prompt FROM cc_routines WHERE bot_id = $1 LIMIT 1",
          [bot.id]
        );
        return res.rows[0] ?? null;
      },
      (r) => r !== null
    );
    expect(routineRow).not.toBeNull();

    // 手动触发该例行任务到期，验证进入 Super-agent Routine 派发链路
    await cp.superagentOrchestrator.enqueueRoutineDue({
      routineId: routineRow!.id,
      orgId: alice.activeOrg.id,
      ownerUserId: alice.user.id,
      botId: bot.id,
      targetSessionId: bot.dmSessionId,
      name: routineRow!.name,
      prompt: routineRow!.prompt,
      oneShot: true
    });
    const ticketsAfterRoutine = await waitForCondition(
      () =>
        rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
          botId: bot.id
        }),
      (list) => list.length >= 2 && list.some((t) => t.state === "completed")
    );
    expect(ticketsAfterRoutine.some((t) => t.state === "completed")).toBe(true);
  }, 35_000);

  it("isolates group attention cards and overdue reminders by recipientUserId (#327)", async () => {
    const { baseUrl, alice, bob } = await setupSuperagentCluster({
      botDecisionReminderAfterMs: 350
    });
    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "群聊协调助手", instructions: "处理群聊任务" }
    );
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "灰度审批群",
      participantUserIds: [bob.user.id],
      participantBotIds: [bot.id]
    });

    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: group.id,
      content: "@群聊协调助手 [sa-attention] 请确认生产灰度放量"
    });

    const aliceDet = await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId: group.id }),
      (det) =>
        (det.pendingAttentions?.length ?? 0) === 1 &&
        det.events.some((e) => e.event.type === "bot.attention.requested")
    );
    expect(aliceDet.pendingAttentions?.[0]?.recipientUserId).toBe(alice.user.id);
    expect(
      aliceDet.events.some(
        (e) =>
          e.event.type === "bot.attention.requested" &&
          e.event.attention.recipientUserId === alice.user.id
      )
    ).toBe(true);

    // 成员 B 看不到属于成员 A 的待回答卡片与历史/实时提醒事件
    const bobDetBefore = await rpcCall<SessionDetail>(
      baseUrl,
      bob.accessToken,
      "session.get",
      { sessionId: group.id }
    );
    expect(bobDetBefore.pendingAttentions ?? []).toHaveLength(0);
    expect(bobDetBefore.events.some((e) => e.event.type === "bot.attention.requested")).toBe(false);

    // 超过提醒阈值后，仅成员 A 收到「仍在等待确认」短提醒，成员 B 仍不可见
    const aliceReminded = await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId: group.id }),
      (det) =>
        det.events.some(
          (e) =>
            e.event.type === "bot.notice" && e.event.content.includes("仍在等待确认")
        )
    );
    expect(
      aliceReminded.events.filter(
        (e) => e.event.type === "bot.notice" && e.event.content.includes("仍在等待确认")
      )
    ).toHaveLength(1);

    const bobDetAfter = await rpcCall<SessionDetail>(
      baseUrl,
      bob.accessToken,
      "session.get",
      { sessionId: group.id }
    );
    expect(bobDetAfter.pendingAttentions ?? []).toHaveLength(0);
    expect(
      bobDetAfter.events.some(
        (e) => e.event.type === "bot.notice" && e.event.content.includes("仍在等待确认")
      )
    ).toBe(false);
  }, 30_000);

  it("retries failed [sa-fail] ticket to completion without stop/launch race and surfaces BOT_MODEL_DISABLED permanently (#327/#328)", async () => {
    const { baseUrl, adminAuth, prov, workerModel, routerModel, alice } =
      await setupSuperagentCluster();
    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "发布执行助手", instructions: "处理发布脚本与异常重试" }
    );

    // 1. 首次执行 [sa-fail] 进入 person/failed，手动重试后顺利完成（#328）
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[sa-fail] 执行生产发布校验脚本"
    });
    const failedTicket = await waitForCondition(
      async () => {
        const list = await rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
          sessionId: bot.dmSessionId
        });
        return list.find((t) => t.state === "person/failed") ?? null;
      },
      (t) => t !== null
    );
    expect(failedTicket?.canRetry).toBe(true);

    await rpcCall<BotTicketCard>(baseUrl, alice.accessToken, "bot.ticket.retry", {
      botId: bot.id,
      ticketId: failedTicket!.ticketId
    });
    const completedCard = await waitForCondition(
      async () => {
        const list = await rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
          sessionId: bot.dmSessionId
        });
        return list.find((t) => t.ticketId === failedTicket!.ticketId && t.state === "completed") ?? null;
      },
      (t) => t !== null
    );
    expect(completedCard?.state).toBe("completed");
    const retriedDetail = await rpcCall<BotTicketDetail>(
      baseUrl,
      alice.accessToken,
      "bot.ticket.get",
      { botId: bot.id, ticketId: failedTicket!.ticketId }
    );
    expect(retriedDetail.assignments.length).toBeGreaterThanOrEqual(2);

    // 2. Bot 模型停用时快速中止评估重试、发出一条 run_failed notice，且恢复模型后可继续对话（#327）
    const tempModelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "mock-router-disabled",
        label: "Disabled Mock Model",
        enabled: true
      })
    });
    expect(tempModelRes.status).toBe(200);
    const disabledModel = (await tempModelRes.json()) as { id: string };

    const setTempRes = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ botModelId: disabledModel.id, botRouterModelId: null })
    });
    expect(setTempRes.status).toBe(200);

    const disableModelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        id: disabledModel.id,
        providerId: prov.id,
        modelKey: "mock-router-disabled",
        label: "Disabled Mock Model",
        enabled: false
      })
    });
    expect(disableModelRes.status).toBe(200);

    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "整理本周故障总结"
    });
    const failedNoticeDet = await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId: bot.dmSessionId }),
      (det) =>
        det.events.some(
          (e) =>
            e.event.type === "bot.notice" &&
            e.event.reason === "run_failed" &&
            e.event.content.includes("Bot 运行模型已停用")
        )
    );
    expect(
      failedNoticeDet.events.filter(
        (e) => e.event.type === "bot.notice" && e.event.reason === "run_failed"
      )
    ).toHaveLength(1);

    // 恢复组织模型后应能立即响应下一条消息（评估状态未卡死）
    await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ botModelId: workerModel.id, botRouterModelId: routerModel.id })
    });
    const astBeforeRecover = failedNoticeDet.events.filter(
      (e) => e.event.type === "message.completed"
    ).length;
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "你好，请确认当前恢复正常了吗"
    });
    const recoveredDet = await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId: bot.dmSessionId }),
      (det) =>
        det.events.filter((e) => e.event.type === "message.completed").length > astBeforeRecover
    );
    expect(
      recoveredDet.events.filter((e) => e.event.type === "message.completed").length
    ).toBeGreaterThan(astBeforeRecover);
  }, 35_000);

  it("reports unavailable organization Bot models in both private and group chats (#366)", async () => {
    const { baseUrl, db, org, alice, bob } = await setupSuperagentCluster();
    const { bot } = await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
      name: "周报助手",
      instructions: "整理周报"
    });
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "周报群",
      participantUserIds: [bob.user.id],
      participantBotIds: [bot.id]
    });
    await db.query("UPDATE cc_organizations SET bot_model_id = NULL, bot_router_model_id = NULL WHERE id = $1", [org.id]);
    await db.query("UPDATE cc_models SET enabled = FALSE WHERE org_id = $1", [org.id]);

    for (const sessionId of [bot.dmSessionId, group.id]) {
      await rpcCall(baseUrl, alice.accessToken, "session.send", { sessionId, content: "@周报助手请看一下" });
      const result = await waitForCondition(
        () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId }),
        (detail) => detail.events.some(({ event }) => event.type === "bot.notice" && event.reason === "run_failed")
      );
      expect(result.events.map(({ event }) => event)).toContainEqual(expect.objectContaining({
        type: "bot.notice",
        reason: "run_failed",
        content: expect.stringContaining("尚未配置可用的 Bot 运行模型")
      }));
    }
  }, 30_000);

  it("supports ticket readable labels (#334), selective session.abort & thinking router stop (#339), and permanent bot.delete group cleanup (#343)", async () => {
    const { baseUrl, alice, bob, db } = await setupSuperagentCluster();

    // #343: 张三创建两个 Bot 并共享 botA 给李四，再一起拉入群聊
    const createdA = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "待删共享助手", instructions: "协助清理验证" }
    );
    const createdB = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "保留群助手", instructions: "保留在群里" }
    );
    await rpcCall(baseUrl, alice.accessToken, "bot.update", {
      botId: createdA.bot.id,
      shareScope: "users",
      sharedUserIds: [bob.user.id]
    });
    const bobViewA = await rpcCall<BotDetail>(baseUrl, bob.accessToken, "bot.get", {
      botId: createdA.bot.id
    });
    expect(bobViewA.dmSessionId).toBeTruthy();

    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "清理验证群",
      participantUserIds: [bob.user.id],
      participantBotIds: [createdA.bot.id, createdB.bot.id]
    });
    expect(
      group.participants?.some((p) => p.type === "bot" && p.id === createdA.bot.id)
    ).toBe(true);

    // 非创建者李四无权删除 Bot
    await expect(
      rpcCall(baseUrl, bob.accessToken, "bot.delete", { botId: createdA.bot.id })
    ).rejects.toThrow();

    // 创建者张三永久删除 botA：双方私聊销毁，群成员移除 botA，botB 与群聊本身保留
    const delRes = await rpcCall<{ deleted: boolean; botId: string }>(
      baseUrl,
      alice.accessToken,
      "bot.delete",
      { botId: createdA.bot.id }
    );
    expect(delRes.deleted).toBe(true);

    const aliceBotsAfterDel = await rpcCall<BotSummary[]>(baseUrl, alice.accessToken, "bot.list");
    expect(aliceBotsAfterDel.some((b) => b.id === createdA.bot.id)).toBe(false);
    expect(aliceBotsAfterDel.some((b) => b.id === createdB.bot.id)).toBe(true);

    const aliceSessionsAfter = await rpcCall<SessionSummary[]>(
      baseUrl,
      alice.accessToken,
      "session.list"
    );
    expect(aliceSessionsAfter.some((s) => s.id === createdA.bot.dmSessionId)).toBe(false);
    const updatedGroup = aliceSessionsAfter.find((s) => s.id === group.id);
    expect(
      updatedGroup?.participants?.some((p) => p.type === "bot" && p.id === createdA.bot.id)
    ).toBe(false);
    expect(
      updatedGroup?.participants?.some((p) => p.type === "bot" && p.id === createdB.bot.id)
    ).toBe(true);

    const bobSessionsAfter = await rpcCall<SessionSummary[]>(
      baseUrl,
      bob.accessToken,
      "session.list"
    );
    expect(bobSessionsAfter.some((s) => s.id === bobViewA.dmSessionId)).toBe(false);

    // #334 & #339: 启动两个慢任务，校验详情可读标签与按 ticketId 选择性停止
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: createdB.bot.dmSessionId!,
      content: "[sa-slow:5000] 慢任务一：检查编译耗时"
    });
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: createdB.bot.dmSessionId!,
      content: "[sa-slow:5000] 慢任务二：检查测试耗时"
    });

    const runningTickets = await waitForCondition(
      () =>
        rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
          sessionId: createdB.bot.dmSessionId!
        }),
      (list) => list.filter((t) => t.state === "working" || t.state === "working/queued").length >= 2,
      20_000
    );
    expect(runningTickets.length).toBeGreaterThanOrEqual(2);
    const firstTicket = runningTickets[0]!;
    const secondTicket = runningTickets[1]!;

    // #334: bot.ticket.get 返回人类可读线程标题与 threadRootId；用户无显示名时不回落裸 ID
    const detail = await rpcCall<BotTicketDetail>(baseUrl, alice.accessToken, "bot.ticket.get", {
      botId: createdB.bot.id,
      ticketId: firstTicket.ticketId
    });
    expect(detail.requestedBy).toBe("张三");
    expect(detail.threads.length).toBeGreaterThan(0);
    expect(detail.threads[0]?.label).toBeTruthy();
    expect(detail.threads[0]?.threadRootId).toBeTruthy();

    const savedMandateRes = await db.query<{ mandate: Record<string, unknown> }>(
      "SELECT mandate FROM sa_tickets WHERE id = $1",
      [firstTicket.ticketId]
    );
    const origMandate = savedMandateRes.rows[0]!.mandate;
    await db.query(
      "UPDATE sa_tickets SET mandate = jsonb_set(mandate, '{actor}', (mandate->'actor') - 'name') WHERE id = $1",
      [firstTicket.ticketId]
    );
    await db.query("UPDATE cc_users SET display_name = '' WHERE id = $1", [alice.user.id]);
    const detailNoName = await rpcCall<BotTicketDetail>(
      baseUrl,
      alice.accessToken,
      "bot.ticket.get",
      { botId: createdB.bot.id, ticketId: firstTicket.ticketId }
    );
    expect(detailNoName.requestedBy).toBe("");
    await db.query("UPDATE sa_tickets SET mandate = $2::jsonb WHERE id = $1", [
      firstTicket.ticketId,
      JSON.stringify(origMandate)
    ]);
    await db.query("UPDATE cc_users SET display_name = '张三' WHERE id = $1", [alice.user.id]);

    // #339: session.abort 传 ticketId 只停止 firstTicket，secondTicket 继续保持运行
    const selectiveAbort = await rpcCall<{ aborted: boolean; abortedBotIds?: string[] }>(
      baseUrl,
      alice.accessToken,
      "session.abort",
      {
        sessionId: createdB.bot.dmSessionId!,
        botId: createdB.bot.id,
        ticketId: firstTicket.ticketId
      }
    );
    expect(selectiveAbort.aborted).toBe(true);

    const afterSelective = await waitForCondition(
      () =>
        rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
          sessionId: createdB.bot.dmSessionId!
        }),
      (list) => list.find((t) => t.ticketId === firstTicket.ticketId)?.state === "stopped"
    );
    expect(afterSelective.find((t) => t.ticketId === firstTicket.ticketId)?.state).toBe("stopped");
    const secondAfter = afterSelective.find((t) => t.ticketId === secondTicket.ticketId);
    expect(["working", "working/queued"]).toContain(secondAfter?.state);

    // 停止剩余运行中任务并确认发送带思考的短消息后，session.abort 可主动打断思考中的 Router
    await rpcCall(baseUrl, alice.accessToken, "session.abort", {
      sessionId: createdB.bot.dmSessionId!,
      botId: createdB.bot.id,
      ticketId: secondTicket.ticketId
    });

    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: createdB.bot.dmSessionId!,
      content: "[sa-slow:4000] 打断思考中的任务"
    });
    const routerAbort = await rpcCall<{ aborted: boolean; abortedBotIds?: string[] }>(
      baseUrl,
      alice.accessToken,
      "session.abort",
      { sessionId: createdB.bot.dmSessionId! }
    );
    expect(routerAbort.aborted).toBe(true);
  }, 45_000);

  it("supports preset/upload/preset avatar switching (#340) and commits bot.delete DB cleanup before slow sandbox teardown (#342)", async () => {
    const { baseUrl, sandboxManager, alice } = await setupSuperagentCluster();

    // #340: 上传 PNG -> 创建上传头像 Bot -> 切回预置头像后旧头像资源被回收 -> 再创建预置头像 Bot
    const avatarRes = await fetch(`${baseUrl}/api/bot-avatars`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        contentBase64: SAMPLE_PNG_BASE64,
        mimeType: "image/png"
      })
    });
    expect(avatarRes.status).toBe(200);
    const uploadedAvatar = (await avatarRes.json()) as BotAvatarUploadResponse;

    const uploadBot = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      {
        name: "头像切换助手",
        instructions: "测试头像往返切换",
        avatar: { kind: "upload", avatarId: uploadedAvatar.avatarId }
      }
    );
    expect(uploadBot.bot.avatar).toEqual({
      kind: "upload",
      avatarId: uploadedAvatar.avatarId,
      url: uploadedAvatar.url
    });

    const revertedBot = await rpcCall<BotDetail>(baseUrl, alice.accessToken, "bot.update", {
      botId: uploadBot.bot.id,
      avatar: { kind: "preset", presetId: "feather", color: "sage" }
    });
    expect(revertedBot.avatar).toEqual({
      kind: "preset",
      presetId: "feather",
      color: "sage"
    });
    const staleAvatarRes = await fetch(`${baseUrl}${uploadedAvatar.url}`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(staleAvatarRes.status).toBe(404);

    // #342: 模拟沙箱清理尚未完成，bot.delete 已先提交数据库删除，并发 bot.list 与建群立即不可见且拒收已删 Bot
    const origRemoveSandbox = sandboxManager.removeSandbox.bind(sandboxManager);
    let releaseTeardown!: () => void;
    const teardownGate = new Promise<void>((resolve) => {
      releaseTeardown = resolve;
    });
    sandboxManager.removeSandbox = async (spaceId: string, purgeVolumes?: boolean) => {
      await teardownGate;
      return origRemoveSandbox(spaceId, purgeVolumes);
    };

    const deletePromise = rpcCall<{ deleted: boolean }>(
      baseUrl,
      alice.accessToken,
      "bot.delete",
      { botId: uploadBot.bot.id }
    );

    const botsDuringTeardown = await waitForCondition(
      () => rpcCall<BotSummary[]>(baseUrl, alice.accessToken, "bot.list"),
      (list) => !list.some((b) => b.id === uploadBot.bot.id),
      5_000
    );
    expect(botsDuringTeardown.some((b) => b.id === uploadBot.bot.id)).toBe(false);

    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.create", {
        kind: "group",
        title: "已删 Bot 拦截群",
        participantUserIds: [],
        participantBotIds: [uploadBot.bot.id]
      })
    ).rejects.toThrow();

    releaseTeardown();
    const deleteRes = await deletePromise;
    expect(deleteRes.deleted).toBe(true);
  }, 30_000);

  it("exposes ownerUserId on group sessions (#363) and keeps main-timeline quote replies independent from worker threads (#361)", async () => {
    const { baseUrl, alice, bob } = await setupSuperagentCluster();

    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      {
        name: "引用与群权限助手",
        instructions: "验证群聊 ownerUserId 与引用回复独立时间线",
        shareScope: "org"
      }
    );

    const groupCreated = await rpcCall<SessionSummary>(
      baseUrl,
      alice.accessToken,
      "session.create",
      {
        kind: "group",
        title: "引用与群权限群",
        participantUserIds: [bob.user.id],
        participantBotIds: [bot.id]
      }
    );
    expect(groupCreated.ownerUserId).toBe(alice.user.id);

    // #363: session.list 与 session.get 对群主和普通成员均暴露 ownerUserId，前端据此区分「解散群聊」与「退出群聊」
    const aliceList = await rpcCall<SessionSummary[]>(baseUrl, alice.accessToken, "session.list");
    const bobList = await rpcCall<SessionSummary[]>(baseUrl, bob.accessToken, "session.list");
    const aliceGroupRow = aliceList.find((s) => s.id === groupCreated.id);
    const bobGroupRow = bobList.find((s) => s.id === groupCreated.id);
    expect(aliceGroupRow?.ownerUserId).toBe(alice.user.id);
    expect(bobGroupRow?.ownerUserId).toBe(alice.user.id);

    const bobDetail = await rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
      sessionId: groupCreated.id
    });
    expect(bobDetail.session.ownerUserId).toBe(alice.user.id);

    // #361: 在私聊发起一个 Worker 任务，产生独立话题根 threadRootId
    const taskSend = await rpcCall<{ runId: string; messageId: string; threadRootId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: bot.dmSessionId,
        content: "[sa-task] 生成季度发布说明"
      }
    );
    const dmWithBotReply = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) =>
        d.events.some(
          (e) =>
            e.event.type === "message.completed" &&
            e.event.threadRootId === taskSend.threadRootId
        )
    );
    const botReplyEvt = dmWithBotReply.events.find(
      (e) =>
        e.event.type === "message.completed" && e.event.threadRootId === taskSend.threadRootId
    )!;
    const botReplyMsgId =
      botReplyEvt.event.type === "message.completed" ? botReplyEvt.event.messageId : "";
    expect(botReplyMsgId).toBeTruthy();

    // 主时间线引用回复（replyMode: "quote"）：应保留 replyToMessageId 与 replyPreview，但不串入原 Worker 话题根
    const quotePreview = {
      messageId: botReplyMsgId,
      senderName: "引用与群权限助手",
      snippet: "已完成：生成季度发布说明"
    };
    const quoteSend = await rpcCall<{ runId: string; messageId: string; threadRootId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: bot.dmSessionId,
        content: "[sa-answer] 请把风险提示单列出来",
        replyToMessageId: botReplyMsgId,
        replyMode: "quote",
        replyPreview: quotePreview
      }
    );
    expect(quoteSend.threadRootId).toBe(quoteSend.messageId);
    expect(quoteSend.threadRootId).not.toBe(taskSend.threadRootId);

    const dmAfterQuote = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) =>
        d.events.some(
          (e) =>
            e.event.type === "message.user" &&
            e.event.messageId === quoteSend.messageId
        ) &&
        d.events.some(
          (e) =>
            e.event.type === "message.completed" &&
            e.event.threadRootId === quoteSend.threadRootId
        )
    );
    const persistedQuoteEvt = dmAfterQuote.events.find(
      (e) => e.event.type === "message.user" && e.event.messageId === quoteSend.messageId
    );
    expect(persistedQuoteEvt?.event.type).toBe("message.user");
    if (persistedQuoteEvt?.event.type === "message.user") {
      expect(persistedQuoteEvt.event.replyToMessageId).toBe(botReplyMsgId);
      expect(persistedQuoteEvt.event.replyMode).toBe("quote");
      expect(persistedQuoteEvt.event.replyPreview).toEqual(quotePreview);
      expect(persistedQuoteEvt.event.threadRootId).toBe(quoteSend.messageId);
    }

    // 原话题内仅存初始任务与既有 Worker 消息，不被主时间线引用污染
    const origThread = await rpcCall<{
      rootEvent: HarnessEventEnvelope | null;
      events: HarnessEventEnvelope[];
    }>(baseUrl, alice.accessToken, "session.thread.get", {
      sessionId: bot.dmSessionId,
      rootMessageId: taskSend.threadRootId
    });
    expect(
      origThread.events.some(
        (e) => e.event.type === "message.user" && e.event.messageId === quoteSend.messageId
      )
    ).toBe(false);

    // 显式话题回复（replyMode: "thread"）仍正常挂入原话题根
    const threadSend = await rpcCall<{ runId: string; messageId: string; threadRootId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: bot.dmSessionId,
        content: "话题内补充验收标准",
        replyToMessageId: botReplyMsgId,
        replyMode: "thread"
      }
    );
    expect(threadSend.threadRootId).toBe(taskSend.threadRootId);
  }, 30_000);

  it("supports cloud contacts paginated org directory, idempotent user_dm chat, one-sided delete history, and attachment preview (#350)", async () => {
    const { baseUrl, adminAuth, alice, bob, db } = await setupSuperagentCluster();

    // 新增两位组织成员（余记者、禁用成员）以验证分页、搜索与排除已禁用/自己
    const createMember = async (email: string, displayName: string, status: "active" | "disabled" = "active") => {
      const createRes = await fetch(`${baseUrl}/api/admin/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          email,
          displayName,
          password: "UserPass123!",
          orgRole: "member"
        })
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { userId: string; displayName: string };
      if (status === "disabled") {
        const patchRes = await fetch(`${baseUrl}/api/admin/users/${created.userId}`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminAuth.accessToken}`
          },
          body: JSON.stringify({ status: "disabled" })
        });
        expect(patchRes.status).toBe(200);
      }
      return created;
    };

    const yu = await createMember("yu@test.local", "余记者");
    const lin = await createMember("lin@test.local", "林清和");
    const disabledUser = await createMember("left@test.local", "已离开成员", "disabled");

    // 1. 兼容旧数组契约：不带分页参数时返回全量活跃成员数组，且不含已禁用成员、不暴露邮箱/角色
    const legacyRes = await fetch(`${baseUrl}/api/me/org-members`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(legacyRes.status).toBe(200);
    const legacyList = (await legacyRes.json()) as Array<Record<string, unknown>>;
    expect(Array.isArray(legacyList)).toBe(true);
    expect(legacyList.some((m) => m.userId === disabledUser.userId)).toBe(false);
    expect(legacyList.every((m) => !("email" in m) && !("orgRole" in m) && !("status" in m))).toBe(true);

    // 2. 服务端分页与按姓名搜索（excludeSelf=1 排除自己，绝不搜邮箱）
    const page1Res = await fetch(
      `${baseUrl}/api/me/org-members?paginated=1&excludeSelf=1&limit=2&offset=0`,
      { headers: { Authorization: `Bearer ${alice.accessToken}` } }
    );
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      items: Array<{ userId: string; displayName: string }>;
      total: number;
    };
    expect(page1.total).toBe(4); // admin + bob + yu + lin（不含 alice 自己与 disabledUser）
    expect(page1.items).toHaveLength(2);
    expect(page1.items.some((m) => m.userId === alice.user.id)).toBe(false);

    const page2Res = await fetch(
      `${baseUrl}/api/me/org-members?paginated=1&excludeSelf=1&limit=2&offset=2`,
      { headers: { Authorization: `Bearer ${alice.accessToken}` } }
    );
    const page2 = (await page2Res.json()) as {
      items: Array<{ userId: string; displayName: string }>;
      total: number;
    };
    expect(page2.items).toHaveLength(2);
    const allPagedIds = new Set([...page1.items, ...page2.items].map((m) => m.userId));
    expect(allPagedIds.size).toBe(4);
    expect(allPagedIds.has(yu.userId)).toBe(true);
    expect(allPagedIds.has(lin.userId)).toBe(true);
    expect(allPagedIds.has(disabledUser.userId)).toBe(false);

    const searchRes = await fetch(
      `${baseUrl}/api/me/org-members?paginated=1&excludeSelf=1&query=${encodeURIComponent("余记者")}`,
      { headers: { Authorization: `Bearer ${alice.accessToken}` } }
    );
    const searchPage = (await searchRes.json()) as {
      items: Array<{ userId: string; displayName: string }>;
      total: number;
    };
    expect(searchPage.total).toBe(1);
    expect(searchPage.items[0]?.userId).toBe(yu.userId);

    // 按邮箱搜不到，避免侧信道泄露邮箱
    const emailSearchRes = await fetch(
      `${baseUrl}/api/me/org-members?paginated=1&excludeSelf=1&query=${encodeURIComponent("yu@test.local")}`,
      { headers: { Authorization: `Bearer ${alice.accessToken}` } }
    );
    const emailSearchPage = (await emailSearchRes.json()) as { items: unknown[]; total: number };
    expect(emailSearchPage.total).toBe(0);

    // 3. 禁止自聊 & 禁止向已禁用成员发起一对一
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.create", {
        kind: "user_dm",
        peerUserId: alice.user.id
      })
    ).rejects.toThrow(/不能与自己/);
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.create", {
        kind: "user_dm",
        peerUserId: disabledUser.userId
      })
    ).rejects.toThrow();

    // 4. 并发发起 user_dm 幂等唯一，且首条消息前对方侧栏不出现空会话
    const [dmA1, dmA2] = await Promise.all([
      rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
        kind: "user_dm",
        peerUserId: bob.user.id
      }),
      rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
        kind: "user_dm",
        peerUserId: bob.user.id
      })
    ]);
    expect(dmA1.id).toBe(dmA2.id);
    expect(dmA1.kind).toBe("user_dm");
    expect(dmA1.title).toBe("李四");

    const countPair = await db.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM cc_cloud_sessions WHERE kind = 'user_dm' AND id = $1",
      [dmA1.id]
    );
    expect(Number(countPair.rows[0]?.cnt)).toBe(1);

    const bobSessionsBeforeMsg = await rpcCall<SessionSummary[]>(
      baseUrl,
      bob.accessToken,
      "session.list",
      {}
    );
    expect(bobSessionsBeforeMsg.some((s) => s.id === dmA1.id)).toBe(false);

    // 5. Alice 上传文本附件并发送第一条消息 -> Bob 侧栏立即显现（标题为「张三」且带未读），且双方均可预览附件
    const uploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: dmA1.id,
        name: "纪要.md",
        mimeType: "text/markdown",
        contentBase64: Buffer.from("# 下午纪要\n请确认进展", "utf8").toString("base64")
      })
    });
    expect(uploadRes.status).toBe(200);
    const uploadedAtt = (await uploadRes.json()) as {
      id: string;
      name: string;
      path: string;
      mimeType: string;
      kind: string;
      sizeBytes: number;
    };
    expect(uploadedAtt.path).toContain("/chat-attachments/");

    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: dmA1.id,
      content: "纪要你那边方便看一下吗？",
      attachments: [uploadedAtt]
    });

    const bobSessionsAfterMsg = await rpcCall<SessionSummary[]>(
      baseUrl,
      bob.accessToken,
      "session.list",
      {}
    );
    const bobDmRow = bobSessionsAfterMsg.find((s) => s.id === dmA1.id);
    expect(bobDmRow).toBeTruthy();
    expect(bobDmRow?.title).toBe("张三");
    expect(bobDmRow?.isUnread).toBe(true);
    expect(bobDmRow?.lastMessagePreview).toBe("纪要你那边方便看一下吗？");

    const bobDetail = await rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
      sessionId: dmA1.id
    });
    expect(bobDetail.session.title).toBe("张三");
    expect(bobDetail.events).toHaveLength(1);
    expect(bobDetail.libraryFiles?.some((f) => f.path === uploadedAtt.path)).toBe(true);

    const bobPreview = await rpcCall<{ kind: string; textContent?: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.previewFile",
      { sessionId: dmA1.id, path: uploadedAtt.path }
    );
    expect(bobPreview.kind).toBe("text");
    expect(bobPreview.textContent).toContain("下午纪要");

    // 6. user_dm 不可重命名，也不可加入分组
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.update", {
        sessionId: dmA1.id,
        title: "改名测试"
      })
    ).rejects.toThrow();

    // 7. Bob 回复 -> Alice 单向删除记录 -> Bob 历史完好，Alice 列表隐藏且重新点开后历史已清空
    await rpcCall(baseUrl, bob.accessToken, "session.send", {
      sessionId: dmA1.id,
      content: "下午把那份纪要发我就行",
      attachments: []
    });

    const delRes = await rpcCall<{ deleted: boolean }>(
      baseUrl,
      alice.accessToken,
      "session.delete",
      { sessionId: dmA1.id }
    );
    expect(delRes.deleted).toBe(true);

    const aliceListAfterDel = await rpcCall<SessionSummary[]>(
      baseUrl,
      alice.accessToken,
      "session.list",
      {}
    );
    expect(aliceListAfterDel.some((s) => s.id === dmA1.id)).toBe(false);

    // Bob 侧历史完全不受影响
    const bobDetailAfterAliceDel = await rpcCall<SessionDetail>(
      baseUrl,
      bob.accessToken,
      "session.get",
      { sessionId: dmA1.id }
    );
    expect(bobDetailAfterAliceDel.events).toHaveLength(2);

    // Alice 再次从通讯录点开 Bob：恢复到同一会话但看不到清空前的旧消息与旧附件
    const reopenedByAlice = await rpcCall<SessionSummary>(
      baseUrl,
      alice.accessToken,
      "session.create",
      { kind: "user_dm", peerUserId: bob.user.id }
    );
    expect(reopenedByAlice.id).toBe(dmA1.id);
    expect(reopenedByAlice.lastMessagePreview).toBeUndefined();

    const aliceDetailAfterReopen = await rpcCall<SessionDetail>(
      baseUrl,
      alice.accessToken,
      "session.get",
      { sessionId: dmA1.id }
    );
    expect(aliceDetailAfterReopen.events).toHaveLength(0);
    expect(aliceDetailAfterReopen.libraryFiles ?? []).toHaveLength(0);
    await expect(
      rpcCall(baseUrl, alice.accessToken, "workspace.previewFile", {
        sessionId: dmA1.id,
        path: uploadedAtt.path
      })
    ).rejects.toThrow();

    // Bob 再次发新消息：Alice 仅收到新消息并重新标记未读
    await rpcCall(baseUrl, bob.accessToken, "session.send", {
      sessionId: dmA1.id,
      content: "新的讨论开始",
      attachments: []
    });
    const aliceDetailNewMsg = await rpcCall<SessionDetail>(
      baseUrl,
      alice.accessToken,
      "session.get",
      { sessionId: dmA1.id }
    );
    expect(aliceDetailNewMsg.events).toHaveLength(1);
    expect(
      aliceDetailNewMsg.events[0]?.event.type === "message.user"
        ? aliceDetailNewMsg.events[0].event.content
        : ""
    ).toBe("新的讨论开始");

    // 确认对方未被从组织移除，仍留在通讯录中
    const postDeleteDirRes = await fetch(
      `${baseUrl}/api/me/org-members?paginated=1&excludeSelf=1&query=${encodeURIComponent("李四")}`,
      { headers: { Authorization: `Bearer ${alice.accessToken}` } }
    );
    const postDeleteDir = (await postDeleteDirRes.json()) as {
      items: Array<{ userId: string }>;
      total: number;
    };
    expect(postDeleteDir.total).toBe(1);
    expect(postDeleteDir.items[0]?.userId).toBe(bob.user.id);
  }, 30_000);

  it("supports idempotent bot_dm resolution, group/IM workspace.readFile & previewFile, clearedBeforeSeq isolation, and cross-session forwarding (#362)", async () => {
    const { baseUrl, adminAuth, alice, bob } = await setupSuperagentCluster();

    // 1. Alice 创建私有 Bot：Alice 通过 session.create(bot_dm) 幂等获取同一私聊会话，无权限成员被拒绝
    const createdBot = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      {
        name: "转发验证 Bot",
        instructions: "验证 bot_dm 幂等与跨会话转发",
        visibility: "private"
      }
    );
    const botDm1 = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "bot_dm",
      botId: createdBot.bot.id
    });
    const botDm2 = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "bot_dm",
      botId: createdBot.bot.id
    });
    expect(botDm1.id).toBe(createdBot.session.id);
    expect(botDm2.id).toBe(createdBot.session.id);
    expect(botDm1.kind).toBe("bot_dm");

    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.create", {
        kind: "bot_dm",
        botId: createdBot.bot.id
      })
    ).rejects.toThrow();

    // 2. 创建含 Bob 与 Bot 的群聊；Alice 上传 PNG 附件并发送后，Bob 与 Alice 均可 previewFile 与 readFile(base64)
    const groupSession = await rpcCall<SessionSummary>(
      baseUrl,
      alice.accessToken,
      "session.create",
      {
        kind: "group",
        title: "产物转发群",
        participantUserIds: [bob.user.id],
        participantBotIds: [createdBot.bot.id]
      }
    );

    const uploadGroupRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: groupSession.id,
        name: "chart-362.png",
        mimeType: "image/png",
        contentBase64: SAMPLE_PNG_BASE64
      })
    });
    expect(uploadGroupRes.status).toBe(200);
    const groupAtt = (await uploadGroupRes.json()) as AttachmentRef;

    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: groupSession.id,
      content: "请查收群聊截图",
      attachments: [groupAtt]
    });

    const bobGroupPreview = await rpcCall<{ kind: string; contentBase64?: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.previewFile",
      { sessionId: groupSession.id, path: groupAtt.path }
    );
    expect(bobGroupPreview.kind).toBe("image");
    expect(bobGroupPreview.contentBase64).toBe(SAMPLE_PNG_BASE64);

    const bobGroupRead = await rpcCall<{
      encoding: string;
      content: string;
      contentBase64?: string;
      mimeType?: string;
    }>(baseUrl, bob.accessToken, "workspace.readFile", {
      sessionId: groupSession.id,
      path: groupAtt.path,
      encoding: "base64"
    });
    expect(bobGroupRead.encoding).toBe("base64");
    expect(bobGroupRead.contentBase64).toBe(SAMPLE_PNG_BASE64);

    // 非群成员（新建组织成员）不可读取该群附件
    const outsiderRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "outsider362@test.local",
        displayName: "外人",
        password: "UserPass123!",
        orgRole: "member"
      })
    });
    expect(outsiderRes.status).toBe(201);
    const outsiderLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "outsider362@test.local", password: "UserPass123!" })
    });
    const outsiderAuth = (await outsiderLogin.json()) as AuthTokensResponse;
    await expect(
      rpcCall(baseUrl, outsiderAuth.accessToken, "workspace.readFile", {
        sessionId: groupSession.id,
        path: groupAtt.path,
        encoding: "base64"
      })
    ).rejects.toThrow();

    // 3. 将群内附件通过 readFile -> /upload -> session.send 转发至与 Bob 的 user_dm 与 Bot 私聊，并校验 target previewFile
    const userDm = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "user_dm",
      peerUserId: bob.user.id
    });
    const forwardUploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: userDm.id,
        name: groupAtt.name,
        mimeType: bobGroupRead.mimeType ?? "image/png",
        contentBase64: bobGroupRead.contentBase64
      })
    });
    expect(forwardUploadRes.status).toBe(200);
    const forwardedAtt = (await forwardUploadRes.json()) as AttachmentRef;
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: userDm.id,
      content: "",
      attachments: [forwardedAtt]
    });

    const bobDmRead = await rpcCall<{ encoding: string; contentBase64?: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.readFile",
      { sessionId: userDm.id, path: forwardedAtt.path, encoding: "base64" }
    );
    expect(bobDmRead.contentBase64).toBe(SAMPLE_PNG_BASE64);

    // 4. Alice 单向删除 user_dm 后，不可再读取 clearedBeforeSeq 之前的历史附件；Bob 仍可读取
    await rpcCall(baseUrl, alice.accessToken, "session.delete", { sessionId: userDm.id });
    await expect(
      rpcCall(baseUrl, alice.accessToken, "workspace.readFile", {
        sessionId: userDm.id,
        path: forwardedAtt.path,
        encoding: "base64"
      })
    ).rejects.toThrow();
    const bobStillReads = await rpcCall<{ contentBase64?: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.readFile",
      { sessionId: userDm.id, path: forwardedAtt.path, encoding: "base64" }
    );
    expect(bobStillReads.contentBase64).toBe(SAMPLE_PNG_BASE64);
  }, 30_000);
  it("enforces chat-source addressing for bot_dm, prefix-overlapping @mentions, unaddressed chatter, and bot replyToMessageId (#367)", async () => {
    const { baseUrl, db, alice, bob } = await setupSuperagentCluster();

    const createBot = (name: string) =>
      rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name,
        instructions: `${name}负责群聊与私聊协同`
      });

    const { bot: botShort } = await createBot("助手");
    const { bot: botLong } = await createBot("助手二");

    const getTriggerAddressed = async (botId: string, messageId: string): Promise<string | null> => {
      const res = await db.query<{ addressed: string | null }>(
        "SELECT addressed FROM sa_triggers WHERE id = $1 AND bot_id = $2 LIMIT 1",
        [key("chat", botId, messageId), botId]
      );
      expect(res.rows).toHaveLength(1);
      return res.rows[0]?.addressed ?? null;
    };

    const getBotReplyEvents = (detail: SessionDetail, botId: string) =>
      detail.events.filter(
        (env) => env.event.type === "message.completed" && env.event.sender?.id === botId
      );

    // 1. AC 1：Bot 私聊中的用户消息，trigger 标记 addressed='direct' 并正常回复
    const dmSend = await rpcCall<{ messageId: string }>(baseUrl, alice.accessToken, "session.send", {
      sessionId: botShort.dmSessionId,
      content: "[sa-answer] 私聊问候，无需 @ 点名"
    });
    expect(await getTriggerAddressed(botShort.id, dmSend.messageId)).toBe("direct");

    const dmAfter = await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId: botShort.dmSessionId }),
      (detail) => getBotReplyEvents(detail, botShort.id).length >= 1
    );
    expect(getBotReplyEvents(dmAfter, botShort.id)).toHaveLength(1);

    // 2. 创建同群包含「助手」与「助手二」的群聊
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "点名路由全链路门禁群",
      participantUserIds: [bob.user.id],
      participantBotIds: [botShort.id, botLong.id]
    });

    // 3. AC 3：群聊普通发言（无 @、无回复关系）时任何 Bot 都不得被点名并保持静默
    const plainSend = await rpcCall<{ messageId: string }>(baseUrl, alice.accessToken, "session.send", {
      sessionId: group.id,
      content: "大家讨论一下发布排期，文本里提到助手和助手二但没有点名"
    });
    expect(await getTriggerAddressed(botShort.id, plainSend.messageId)).toBeNull();
    expect(await getTriggerAddressed(botLong.id, plainSend.messageId)).toBeNull();
    await new Promise((r) => setTimeout(r, 600));
    const groupAfterPlain = await rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(groupAfterPlain.events.some((e) => e.event.type === "message.completed")).toBe(false);

    // 4. AC 2 & AC 4：@助手二 只点名后者，不误伤「助手」
    const mentionLongSend = await rpcCall<{ messageId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: group.id,
        content: "@助手二 [sa-answer] 请汇报发布状态"
      }
    );
    expect(await getTriggerAddressed(botLong.id, mentionLongSend.messageId)).toBe("mention");
    expect(await getTriggerAddressed(botShort.id, mentionLongSend.messageId)).toBeNull();

    const groupAfterMentionLong = await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId: group.id }),
      (detail) => getBotReplyEvents(detail, botLong.id).length === 1
    );
    await new Promise((r) => setTimeout(r, 500));
    const groupConfirmLongOnly = await rpcCall<SessionDetail>(
      baseUrl,
      alice.accessToken,
      "session.get",
      { sessionId: group.id }
    );
    expect(getBotReplyEvents(groupConfirmLongOnly, botLong.id)).toHaveLength(1);
    expect(getBotReplyEvents(groupConfirmLongOnly, botShort.id)).toHaveLength(0);

    const botLongReplyEv = getBotReplyEvents(groupAfterMentionLong, botLong.id)[0];
    const botLongReplyMsgId =
      botLongReplyEv?.event.type === "message.completed" ? botLongReplyEv.event.messageId : undefined;
    expect(botLongReplyMsgId).toBeTruthy();

    // 5. AC 2 & AC 4：@助手 只点名前者，不误伤「助手二」
    const mentionShortSend = await rpcCall<{ messageId: string }>(
      baseUrl,
      bob.accessToken,
      "session.send",
      {
        sessionId: group.id,
        content: "@助手 [sa-answer] 请汇报测试状态"
      }
    );
    expect(await getTriggerAddressed(botShort.id, mentionShortSend.messageId)).toBe("mention");
    expect(await getTriggerAddressed(botLong.id, mentionShortSend.messageId)).toBeNull();

    await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", { sessionId: group.id }),
      (detail) => getBotReplyEvents(detail, botShort.id).length === 1
    );
    await new Promise((r) => setTimeout(r, 500));
    const groupAfterMentionShort = await rpcCall<SessionDetail>(
      baseUrl,
      bob.accessToken,
      "session.get",
      { sessionId: group.id }
    );
    expect(getBotReplyEvents(groupAfterMentionShort, botShort.id)).toHaveLength(1);
    expect(getBotReplyEvents(groupAfterMentionShort, botLong.id)).toHaveLength(1);

    // 6. AC 2：无 @ 但带 replyToMessageId 指向「助手二」消息 -> 仅「助手二」为 mention 并回复
    const replyBotSend = await rpcCall<{ messageId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: group.id,
        content: "[sa-answer] 收到，请补充耗时统计",
        replyToMessageId: botLongReplyMsgId!
      }
    );
    expect(await getTriggerAddressed(botLong.id, replyBotSend.messageId)).toBe("mention");
    expect(await getTriggerAddressed(botShort.id, replyBotSend.messageId)).toBeNull();

    const groupAfterBotReply = await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId: group.id }),
      (detail) =>
        getBotReplyEvents(detail, botLong.id).some(
          (env) => env.event.type === "message.completed" && env.event.content.includes("耗时统计")
        )
    );
    expect(getBotReplyEvents(groupAfterBotReply, botLong.id)).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 500));
    const groupConfirmReplyOnlyLong = await rpcCall<SessionDetail>(
      baseUrl,
      alice.accessToken,
      "session.get",
      { sessionId: group.id }
    );
    expect(getBotReplyEvents(groupConfirmReplyOnlyLong, botShort.id)).toHaveLength(1);

    // 7. AC 3：带 replyToMessageId 回复人类普通消息且无 @ -> 两个 Bot 均不得被点名并保持静默
    const replyHumanSend = await rpcCall<{ messageId: string }>(
      baseUrl,
      bob.accessToken,
      "session.send",
      {
        sessionId: group.id,
        content: "[sa-answer] 同意该排期安排",
        replyToMessageId: plainSend.messageId
      }
    );
    expect(await getTriggerAddressed(botShort.id, replyHumanSend.messageId)).toBeNull();
    expect(await getTriggerAddressed(botLong.id, replyHumanSend.messageId)).toBeNull();
    await new Promise((r) => setTimeout(r, 600));
    const groupFinal = await rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(getBotReplyEvents(groupFinal, botShort.id)).toHaveLength(1);
    expect(getBotReplyEvents(groupFinal, botLong.id)).toHaveLength(2);
  }, 40_000);

  it("supports admin org-wide Bot listing, read-only profile isolation, RBAC, admin disable/enable enforcement, and admin cascade delete (#373)", async () => {
    const { baseUrl, adminAuth, alice, bob, db, sandboxManager } = await setupSuperagentCluster();

    // 额外创建一个只读审计员用于 RBAC 校验
    const createAuditorRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "auditor@sa.test",
        displayName: "王审计",
        password: "AuditorPassword123!",
        orgRole: "auditor"
      })
    });
    expect(createAuditorRes.status).toBe(201);
    const auditorLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "auditor@sa.test", password: "AuditorPassword123!" })
    });
    expect(auditorLogin.status).toBe(200);
    const auditorAuth = (await auditorLogin.json()) as AuthTokensResponse;

    // 1. Alice 创建 2 只 Bot，Bob 创建 1 只 Bot
    const botA1 = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "发布巡检官",
        instructions: "负责核对发布清单与构建产物。"
      })
    ).bot;
    await new Promise((r) => setTimeout(r, 25));
    const botA2 = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "文档小助手",
        instructions: "整理接口变更摘要。"
      })
    ).bot;
    await new Promise((r) => setTimeout(r, 25));
    const botB1 = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, bob.accessToken, "bot.create", {
        name: "值班管家",
        instructions: "跟进值班告警。"
      })
    ).bot;

    // 给 botA1 写入长期记忆并分享全组织，同时建立群聊
    await db.query("UPDATE cc_bots SET memory_content = $1 WHERE id = $2", [
      "绝密长期记忆正文：不应在中控接口泄漏",
      botA1.id
    ]);
    await rpcCall(baseUrl, alice.accessToken, "bot.update", {
      botId: botA1.id,
      shareScope: "org"
    });
    // Bob 打开与 botA1 的私聊会话
    const bobBotA1Dm = await rpcCall<SessionSummary>(baseUrl, bob.accessToken, "session.create", {
      kind: "bot_dm",
      botId: botA1.id
    });
    // Alice 建群拉入 botA1 与 botB1（先让 botB1 全组织共享）
    await rpcCall(baseUrl, bob.accessToken, "bot.update", {
      botId: botB1.id,
      shareScope: "org"
    });
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "联调协同群",
      participantUserIds: [bob.user.id],
      participantBotIds: [botA1.id, botB1.id]
    });

    // 2. /api/admin/users 返回精确 botCount，普通成员通讯录 /api/org/members 不暴露该字段
    const adminUsersRes = await fetch(`${baseUrl}/api/admin/users?limit=20&offset=0`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(adminUsersRes.status).toBe(200);
    const adminUsersJson = (await adminUsersRes.json()) as {
      items: Array<{ userId: string; botCount?: number }>;
    };
    expect(adminUsersJson.items.find((m) => m.userId === alice.user.id)?.botCount).toBe(2);
    expect(adminUsersJson.items.find((m) => m.userId === bob.user.id)?.botCount).toBe(1);
    expect(adminUsersJson.items.find((m) => m.userId === auditorAuth.user.id)?.botCount).toBe(0);

    const orgDirRes = await fetch(`${baseUrl}/api/me/org-members?limit=20&offset=0`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(orgDirRes.status).toBe(200);
    const orgDirJson = (await orgDirRes.json()) as { items: Array<Record<string, unknown>> };
    for (const item of orgDirJson.items) {
      expect(item).not.toHaveProperty("botCount");
    }

    // 3. 普通成员无权访问 /api/admin/bots*
    const memberListBotsRes = await fetch(`${baseUrl}/api/admin/bots`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(memberListBotsRes.status).toBe(403);
    const memberProfileRes = await fetch(`${baseUrl}/api/admin/bots/${botA1.id}`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(memberProfileRes.status).toBe(403);

    // 4. 管理员与审计员均可分页查看组织内全部 Bot（默认最新排序），支持名称搜索与所属人筛选
    const page1Res = await fetch(`${baseUrl}/api/admin/bots?limit=2&offset=0`, {
      headers: { Authorization: `Bearer ${auditorAuth.accessToken}` }
    });
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      items: Array<{
        id: string;
        name: string;
        ownerUserId: string;
        ownerBotCount: number;
        status: string;
        healthIssue: string | null;
      }>;
      total: number;
    };
    expect(page1.total).toBe(3);
    expect(page1.items.map((x) => x.id)).toEqual([botB1.id, botA2.id]);
    expect(page1.items[0]!.ownerBotCount).toBe(1);
    expect(page1.items[1]!.ownerBotCount).toBe(2);
    expect(page1.items[0]!.healthIssue).toBeNull();

    const filterAliceRes = await fetch(
      `${baseUrl}/api/admin/bots?ownerUserId=${encodeURIComponent(alice.user.id)}&query=${encodeURIComponent("巡检")}`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(filterAliceRes.status).toBe(200);
    const filterAlice = (await filterAliceRes.json()) as {
      items: Array<{ id: string; ownerBotCount: number }>;
      total: number;
    };
    expect(filterAlice.total).toBe(1);
    expect(filterAlice.items[0]!.id).toBe(botA1.id);
    expect(filterAlice.items[0]!.ownerBotCount).toBe(2);

    // 5. 资料查看仅返回名称/所属人/职责等基础字段，绝不暴露长期记忆或引擎字段
    const profileRes = await fetch(`${baseUrl}/api/admin/bots/${botA1.id}`, {
      headers: { Authorization: `Bearer ${auditorAuth.accessToken}` }
    });
    expect(profileRes.status).toBe(200);
    const profile = (await profileRes.json()) as Record<string, unknown>;
    expect(profile.name).toBe("发布巡检官");
    expect(profile.ownerUserId).toBe(alice.user.id);
    expect(profile.ownerBotCount).toBe(2);
    expect(profile.instructions).toBe("负责核对发布清单与构建产物。");
    expect(profile.shareScope).toBe("org");
    expect(profile).not.toHaveProperty("memoryContent");
    expect(profile).not.toHaveProperty("runtimeSpaceId");
    expect(profile).not.toHaveProperty("dmSessionId");
    expect(JSON.stringify(profile)).not.toContain("绝密长期记忆正文");

    // 6. 审计员不可执行停用/启用/删除
    expect(
      (
        await fetch(`${baseUrl}/api/admin/bots/${botA1.id}/disable`, {
          method: "POST",
          headers: { Authorization: `Bearer ${auditorAuth.accessToken}` }
        })
      ).status
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/api/admin/bots/${botA1.id}/enable`, {
          method: "POST",
          headers: { Authorization: `Bearer ${auditorAuth.accessToken}` }
        })
      ).status
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/api/admin/bots/${botA1.id}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${auditorAuth.accessToken}` }
        })
      ).status
    ).toBe(403);

    // 7. 管理员停用 botA1：成员侧不再可见/可聊/可改/可拉群，群内 @botA1 不再处理，创建者不能自解
    const disableRes = await fetch(`${baseUrl}/api/admin/bots/${botA1.id}/disable`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(disableRes.status).toBe(200);
    const disabledProfile = (await disableRes.json()) as { status: string; disabledAt: string | null };
    expect(disabledProfile.status).toBe("disabled");
    expect(disabledProfile.disabledAt).toBeTruthy();

    // 成员侧 bot.list 与 session.list 不再出现 botA1 与其私聊（botB1 已设为 org 共享故仍在）
    const aliceBotsDisabled = await rpcCall<BotSummary[]>(baseUrl, alice.accessToken, "bot.list");
    expect(aliceBotsDisabled.map((b) => b.id)).toEqual([botA2.id, botB1.id]);
    const bobBotsDisabled = await rpcCall<BotSummary[]>(baseUrl, bob.accessToken, "bot.list");
    expect(bobBotsDisabled.map((b) => b.id)).toEqual([botB1.id]);

    const bobSessionsDisabled = await rpcCall<SessionSummary[]>(
      baseUrl,
      bob.accessToken,
      "session.list"
    );
    expect(bobSessionsDisabled.some((s) => s.id === bobBotA1Dm.id)).toBe(false);

    // 创建者不能查看、修改、发私聊消息或拉入新群
    await expect(
      rpcCall(baseUrl, alice.accessToken, "bot.get", { botId: botA1.id })
    ).rejects.toThrow(/停用/);
    await expect(
      rpcCall(baseUrl, alice.accessToken, "bot.update", { botId: botA1.id, name: "试图自解" })
    ).rejects.toThrow(/停用/);
    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.create", { kind: "bot_dm", botId: botA1.id })
    ).rejects.toThrow(/停用/);
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.send", {
        sessionId: botA1.dmSessionId,
        content: "停用后尝试私聊"
      })
    ).rejects.toThrow(/停用/);
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.create", {
        kind: "group",
        title: "包含已停用 Bot 的群",
        participantBotIds: [botA1.id]
      })
    ).rejects.toThrow(/停用/);

    // 群内 @发布巡检官 不会为 botA1 生成 Trigger 或回复，而 @值班管家 正常工作
    const groupMentionDisabled = await rpcCall<{ messageId: string }>(
      baseUrl,
      bob.accessToken,
      "session.send",
      {
        sessionId: group.id,
        content: "@发布巡检官 [sa-answer] 请核对一下"
      }
    );
    await new Promise((r) => setTimeout(r, 450));
    const disabledTriggers = await db.query<{ id: string }>(
      "SELECT id FROM sa_triggers WHERE bot_id = $1 AND id = $2",
      [botA1.id, key("chat", botA1.id, groupMentionDisabled.messageId)]
    );
    expect(disabledTriggers.rows).toHaveLength(0);

    // 管理员按状态筛选「已停用」仅命中 botA1
    const disabledListRes = await fetch(`${baseUrl}/api/admin/bots?status=disabled`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(disabledListRes.status).toBe(200);
    const disabledList = (await disabledListRes.json()) as {
      items: Array<{ id: string; status: string }>;
      total: number;
    };
    expect(disabledList.total).toBe(1);
    expect(disabledList.items[0]!.id).toBe(botA1.id);

    // 8. 管理员重新启用 botA1：成员侧与群内交互恢复正常
    const enableRes = await fetch(`${baseUrl}/api/admin/bots/${botA1.id}/enable`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(enableRes.status).toBe(200);
    const enabledProfile = (await enableRes.json()) as { status: string; disabledAt: string | null };
    expect(enabledProfile.status).toBe("active");
    expect(enabledProfile.disabledAt).toBeNull();

    const aliceBotsEnabled = await rpcCall<BotSummary[]>(baseUrl, alice.accessToken, "bot.list");
    expect(aliceBotsEnabled.map((b) => b.id)).toEqual([botA1.id, botA2.id, botB1.id]);
    const reopenedDm = await rpcCall<SessionSummary>(baseUrl, bob.accessToken, "session.create", {
      kind: "bot_dm",
      botId: botA1.id
    });
    expect(reopenedDm.id).toBe(bobBotA1Dm.id);

    // 9. 验证异常沙箱或投递出错时返回 healthIssue，正常时为 null（设置未来 due_at 模拟退避重试中，避免被后台 80ms effects 轮询消费）
    await db.query(
      `INSERT INTO sa_effects (bot_id, kind, key, payload, last_error, due_at)
       VALUES ($1, 'delivery', 'err_test', '{}'::jsonb, '投递失败测试', NOW() + INTERVAL '10 minutes')
       ON CONFLICT (bot_id, kind, key) DO UPDATE
       SET last_error = EXCLUDED.last_error, due_at = EXCLUDED.due_at`,
      [botA2.id]
    );
    const errListRes = await fetch(`${baseUrl}/api/admin/bots?query=${encodeURIComponent("文档小助手")}`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    const errList = (await errListRes.json()) as {
      items: Array<{ id: string; healthIssue: string | null }>;
    };
    expect(errList.items[0]!.healthIssue).toBe("error");
    await db.query("DELETE FROM sa_effects WHERE bot_id = $1 AND key = 'err_test'", [botA2.id]);

    // 10. 管理员代为删除 Alice 的 botA1：不可恢复、私聊删除、群聊中移出
    const deleteRes = await fetch(`${baseUrl}/api/admin/bots/${botA1.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toEqual({ deleted: true });

    expect(
      (
        await fetch(`${baseUrl}/api/admin/bots/${botA1.id}`, {
          headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
        })
      ).status
    ).toBe(404);

    // 一对一对话已删除，群聊成员中已移出 botA1
    const dmLeft = await db.query<{ id: string }>(
      "SELECT id FROM cc_cloud_sessions WHERE bot_id = $1 AND kind = 'bot_dm'",
      [botA1.id]
    );
    expect(dmLeft.rows).toHaveLength(0);

    const groupAfterDel = await rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(groupAfterDel.session.participants?.some((p) => p.type === "bot" && p.id === botA1.id)).toBe(
      false
    );
    expect(groupAfterDel.session.participants?.some((p) => p.type === "bot" && p.id === botB1.id)).toBe(
      true
    );

    // 审计日志已记录 bot.disable / bot.enable / bot.delete
    const auditLogsRes = await fetch(`${baseUrl}/api/admin/audit-logs?targetType=bot&limit=20`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(auditLogsRes.status).toBe(200);
    const auditLogs = (await auditLogsRes.json()) as { items: Array<{ action: string; targetId: string }> };
    const actionsForBotA1 = auditLogs.items
      .filter((l) => l.targetId === botA1.id)
      .map((l) => l.action);
    expect(actionsForBotA1).toContain("bot.disable");
    expect(actionsForBotA1).toContain("bot.enable");
    expect(actionsForBotA1).toContain("bot.delete");
    void sandboxManager;
  }, 40_000);

  it("stores group attachments in cc_chat_attachments without waking bots and stages them only for the addressed bot (#385)", async () => {
    const { baseUrl, tempDir, db, sandboxManager, alice, bob } = await setupSuperagentCluster();
    const botResA = await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
      name: "前哨助手A",
      instructions: "负责前缀响应"
    });
    const botResB = await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
      name: "复核助手B",
      instructions: "负责读取附件清单并汇报"
    });
    const botA = botResA.bot;
    const botB = botResB.bot;

    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "多Bot附件协同群",
      participantUserIds: [bob.user.id],
      participantBotIds: [botA.id, botB.id]
    });

    const botSpacesRes = await db.query<{ id: string; runtime_space_id: string }>(
      "SELECT id, runtime_space_id FROM cc_bots WHERE id = ANY($1::text[])",
      [[botA.id, botB.id]]
    );
    const spaceByBot = new Map(botSpacesRes.rows.map((r) => [r.id, r.runtime_space_id]));
    const spaceA = spaceByBot.get(botA.id)!;
    const spaceB = spaceByBot.get(botB.id)!;

    const ensureSpy = vi.spyOn(sandboxManager, "ensureSandbox");
    const secretToken = "CHECKLIST_SECRET_ALPHA_385";
    const uploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: group.id,
        name: "release-checklist.md",
        mimeType: "text/markdown",
        contentBase64: Buffer.from(`# 上线核对清单\n密语：${secretToken}\n`, "utf8").toString("base64")
      })
    });
    expect(uploadRes.status).toBe(200);
    const uploadedAtt = (await uploadRes.json()) as AttachmentRef;
    expect(uploadedAtt.path).toMatch(/^\/chat-attachments\/att_[^/]+\/release-checklist\.md$/);
    expect(ensureSpy).not.toHaveBeenCalled();

    const attDbRes = await db.query<{ id: string; session_id: string }>(
      "SELECT id, session_id FROM cc_chat_attachments WHERE id = $1",
      [uploadedAtt.id]
    );
    expect(attDbRes.rows).toHaveLength(1);
    expect(attDbRes.rows[0]?.session_id).toBe(group.id);

    // 确认未写入任何 Bot 私有工作区
    for (const spaceId of [spaceA, spaceB]) {
      const uploadsDir = path.join(tempDir, "sandboxes", spaceId, ".tracking-harness", "uploads");
      const exists = await fs
        .access(uploadsDir)
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(false);
    }

    ensureSpy.mockClear();
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: group.id,
      content: `@${botB.name} [sa-read-attachment] 请帮我核对这份清单`,
      attachments: [uploadedAtt]
    });

    // 群内另一成员（Bob）可直接预览与读取附件，不唤醒任何 Bot
    const bobPreview = await rpcCall<{ kind: string; textContent?: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.previewFile",
      { sessionId: group.id, path: uploadedAtt.path }
    );
    expect(bobPreview.kind).toBe("text");
    expect(bobPreview.textContent).toContain(secretToken);

    const bobRead = await rpcCall<{ content: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.readFile",
      { sessionId: group.id, path: uploadedAtt.path, encoding: "utf8" }
    );
    expect(bobRead.content).toContain(secretToken);

    // 仅被点名的 Bot B 执行任务并读到附件内容；Bot A 未被唤醒或拉起沙箱
    const afterReply = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
          sessionId: group.id
        }),
      (detail) =>
        detail.events.some(
          (e) =>
            e.event.type === "message.completed" &&
            e.event.sender?.kind === "bot" &&
            e.event.sender.id === botB.id &&
            e.event.content.includes(secretToken)
        )
    );
    expect(
      afterReply.events.some(
        (e) =>
          e.event.type === "message.completed" &&
          e.event.sender?.kind === "bot" &&
          e.event.sender.id === botB.id &&
          e.event.content.includes(secretToken)
      )
    ).toBe(true);
    expect(ensureSpy.mock.calls.some((call) => call[1] === spaceA)).toBe(false);
    ensureSpy.mockRestore();
  }, 40_000);

  it("includes user-uploaded attachments in group and bot_dm libraryFiles and clears them after history reset (#386)", async () => {
    const { baseUrl, db, alice, bob } = await setupSuperagentCluster();
    const { bot } = await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
      name: "资料库测试助手",
      instructions: "整理文件"
    });
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "资料库群",
      participantUserIds: [bob.user.id],
      participantBotIds: [bot.id]
    });

    // 1. 群聊用户上传并发出附件 -> 双方资料库可见且可预览
    const grpUpRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: group.id,
        name: "group-user-spec.md",
        mimeType: "text/markdown",
        contentBase64: Buffer.from("# 群聊用户附件\n内容正文", "utf8").toString("base64")
      })
    });
    expect(grpUpRes.status).toBe(200);
    const grpAtt = (await grpUpRes.json()) as AttachmentRef;
    expect(grpAtt.path).toContain("/chat-attachments/");

    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: group.id,
      content: "请查收群附件",
      attachments: [grpAtt]
    });

    const bobGroupDetail = await rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(bobGroupDetail.libraryFiles?.some((f) => f.path === grpAtt.path)).toBe(true);
    const grpPreview = await rpcCall<{ kind: string; textContent?: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.previewFile",
      { sessionId: group.id, path: grpAtt.path }
    );
    expect(grpPreview.kind).toBe("text");
    expect(grpPreview.textContent).toContain("群聊用户附件");

    // 2. bot_dm 用户上传（/.tracking-harness/uploads/...）并发出附件 -> 资料库可见且可预览，同时保留 Bot 产出文件
    const dmUpRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: bot.dmSessionId,
        name: "dm-user-brief.txt",
        mimeType: "text/plain",
        contentBase64: Buffer.from("DM 用户上传文本内容", "utf8").toString("base64")
      })
    });
    expect(dmUpRes.status).toBe(200);
    const dmAtt = (await dmUpRes.json()) as AttachmentRef;
    expect(dmAtt.path).toContain("/.tracking-harness/uploads/");

    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[sa-write:/dm-bot-output.md] 帮我生成对照报告",
      attachments: [dmAtt]
    });

    const dmDetail = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) =>
        Boolean(d.libraryFiles?.some((f) => f.path === dmAtt.path)) &&
        Boolean(d.libraryFiles?.some((f) => f.name === "dm-bot-output.md"))
    );
    expect(dmDetail.libraryFiles?.some((f) => f.path === dmAtt.path)).toBe(true);
    expect(dmDetail.libraryFiles?.some((f) => f.name === "dm-bot-output.md")).toBe(true);

    const dmAttPreview = await rpcCall<{ kind: string; textContent?: string }>(
      baseUrl,
      alice.accessToken,
      "workspace.previewFile",
      { sessionId: bot.dmSessionId, path: dmAtt.path }
    );
    expect(dmAttPreview.kind).toBe("text");
    expect(dmAttPreview.textContent).toContain("DM 用户上传文本内容");

    // 3. 模拟单向清空历史后，不再返回已清空消息中的用户附件；未清空成员不受影响
    await db.query(
      `UPDATE cc_session_participants
       SET cleared_before_seq = (SELECT last_seq FROM cc_cloud_sessions WHERE id = $1)
       WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2`,
      [group.id, alice.user.id]
    );
    const aliceClearedGroup = await rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(aliceClearedGroup.libraryFiles ?? []).toHaveLength(0);
    const bobUnchangedGroup = await rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(bobUnchangedGroup.libraryFiles?.some((f) => f.path === grpAtt.path)).toBe(true);
  }, 40_000);

  it("never wakes disabled or unrelated stopped group bots when previewing or reading non-db files (#387)", async () => {
    const { cp, baseUrl, adminAuth, db, sandboxManager, alice, bob } = await setupSuperagentCluster();
    const { bot: botDisabled } = await rpcCall<{ bot: BotDetail }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "已停用Bot", instructions: "测试停用" }
    );
    const { bot: botStopped } = await rpcCall<{ bot: BotDetail }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "休眠Bot", instructions: "测试休眠" }
    );
    const { bot: botOwner } = await rpcCall<{ bot: BotDetail }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "归属Bot", instructions: "负责产出文件" }
    );

    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "防误唤醒测试群",
      participantUserIds: [bob.user.id],
      participantBotIds: [botDisabled.id, botStopped.id, botOwner.id]
    });

    // 停用 botDisabled，并确保三个 Bot 沙箱当前均处于 stopped 状态
    const disableRes = await fetch(`${baseUrl}/api/admin/bots/${botDisabled.id}/disable`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ reason: "测试停用" })
    });
    expect(disableRes.status).toBe(200);

    const spaceRows = await db.query<{ id: string; runtime_space_id: string }>(
      "SELECT id, runtime_space_id FROM cc_bots WHERE id = ANY($1::text[])",
      [[botDisabled.id, botStopped.id, botOwner.id]]
    );
    const spaceMap = new Map(spaceRows.rows.map((r) => [r.id, r.runtime_space_id]));
    const disabledSpace = spaceMap.get(botDisabled.id)!;
    const stoppedSpace = spaceMap.get(botStopped.id)!;
    const ownerSpace = spaceMap.get(botOwner.id)!;

    // 场景 A：历史遗留非 /chat-attachments/ 群聊用户附件（无明确归属 Bot）
    const legacyPath = "/.tracking-harness/uploads/legacy-387.txt";
    await cp.superagentOrchestrator.eventStore.append(group.id, "run_legacy_387", {
      type: "message.user",
      messageId: "msg_legacy_387",
      content: "旧版附件",
      attachments: [
        {
          id: "att_legacy_387",
          kind: "file",
          name: "legacy-387.txt",
          path: legacyPath,
          mimeType: "text/plain",
          sizeBytes: 12
        }
      ]
    });

    const ensureSpy = vi.spyOn(sandboxManager, "ensureSandbox");
    await expect(
      rpcCall(baseUrl, alice.accessToken, "workspace.previewFile", {
        sessionId: group.id,
        path: legacyPath
      })
    ).rejects.toThrow();
    await expect(
      rpcCall(baseUrl, alice.accessToken, "workspace.readFile", {
        sessionId: group.id,
        path: legacyPath
      })
    ).rejects.toThrow();
    expect(ensureSpy).not.toHaveBeenCalled();

    // 场景 B：由 botOwner 明确产出的文件，预览失败/重试只找 botOwner，绝不唤醒 botDisabled 或 botStopped
    const producedPath = "/work/t1/owner-only.md";
    await cp.superagentOrchestrator.eventStore.append(group.id, "run_owner_387", {
      type: "bot.file.produced",
      file: {
        fileId: "file_owner_387",
        path: producedPath,
        name: "owner-only.md",
        category: "page",
        botId: botOwner.id,
        mimeType: "text/markdown",
        sizeBytes: 32,
        createdAt: new Date().toISOString()
      }
    });

    ensureSpy.mockClear();
    await expect(
      rpcCall(baseUrl, alice.accessToken, "workspace.previewFile", {
        sessionId: group.id,
        path: producedPath
      })
    ).rejects.toThrow();
    expect(ensureSpy.mock.calls.every((call) => call[1] === ownerSpace)).toBe(true);
    expect(ensureSpy.mock.calls.some((call) => call[1] === disabledSpace)).toBe(false);
    expect(ensureSpy.mock.calls.some((call) => call[1] === stoppedSpace)).toBe(false);

    // 停用 botOwner 后再尝试预览或读取其产出文件，也不得唤醒 botOwner
    const disableOwnerRes = await fetch(`${baseUrl}/api/admin/bots/${botOwner.id}/disable`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ reason: "停用归属 Bot" })
    });
    expect(disableOwnerRes.status).toBe(200);

    ensureSpy.mockClear();
    await expect(
      rpcCall(baseUrl, alice.accessToken, "workspace.previewFile", {
        sessionId: group.id,
        path: producedPath
      })
    ).rejects.toThrow();
    await expect(
      rpcCall(baseUrl, alice.accessToken, "workspace.readFile", {
        sessionId: group.id,
        path: producedPath
      })
    ).rejects.toThrow();
    expect(ensureSpy).not.toHaveBeenCalled();
    ensureSpy.mockRestore();
  }, 40_000);

  it("disables a member's active bots on member disable without auto-restoring them on member re-enable (#380)", async () => {
    const { baseUrl, adminAuth, alice, bob, db } = await setupSuperagentCluster();

    // 1. Alice 创建 3 只 Bot，Bob 创建 1 只 Bot
    const botA1 = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "共享巡检官",
        instructions: "核对线上发布清单。"
      })
    ).bot;
    await new Promise((r) => setTimeout(r, 20));
    const botA2 = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "私人笔记助手",
        instructions: "整理会议纪要。"
      })
    ).bot;
    await new Promise((r) => setTimeout(r, 20));
    const botA3 = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "历史归档助手",
        instructions: "此前已手动停用。"
      })
    ).bot;
    await new Promise((r) => setTimeout(r, 20));
    const botB1 = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, bob.accessToken, "bot.create", {
        name: "Bob 协同助手",
        instructions: "负责值班响应。"
      })
    ).bot;

    // botA1 与 botB1 设为全组织共享；Bob 打开与 botA1 的私聊；Alice 建群拉入 Bob、botA1 与 botB1
    await rpcCall(baseUrl, alice.accessToken, "bot.update", {
      botId: botA1.id,
      shareScope: "org"
    });
    await rpcCall(baseUrl, bob.accessToken, "bot.update", {
      botId: botB1.id,
      shareScope: "org"
    });
    const bobBotA1Dm = await rpcCall<SessionSummary>(baseUrl, bob.accessToken, "session.create", {
      kind: "bot_dm",
      botId: botA1.id
    });
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "成员禁用联动群",
      participantUserIds: [bob.user.id],
      participantBotIds: [botA1.id, botB1.id]
    });

    // 在禁用 Alice 之前，先由管理员单独停用 botA3，记录其 disabledAt
    const preDisableA3Res = await fetch(`${baseUrl}/api/admin/bots/${botA3.id}/disable`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(preDisableA3Res.status).toBe(200);
    const preDisabledA3 = (await preDisableA3Res.json()) as { disabledAt: string | null };
    expect(preDisabledA3.disabledAt).toBeTruthy();

    // 校验 /api/admin/users 返回准确 botCount 与 activeBotCount，普通成员目录不暴露这两个字段
    const usersBeforeRes = await fetch(`${baseUrl}/api/admin/users?limit=20&offset=0`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(usersBeforeRes.status).toBe(200);
    const usersBefore = (await usersBeforeRes.json()) as {
      items: Array<{ userId: string; botCount?: number; activeBotCount?: number }>;
    };
    const aliceRowBefore = usersBefore.items.find((m) => m.userId === alice.user.id);
    const bobRowBefore = usersBefore.items.find((m) => m.userId === bob.user.id);
    expect(aliceRowBefore?.botCount).toBe(3);
    expect(aliceRowBefore?.activeBotCount).toBe(2);
    expect(bobRowBefore?.botCount).toBe(1);
    expect(bobRowBefore?.activeBotCount).toBe(1);

    const dirRes = await fetch(`${baseUrl}/api/me/org-members?limit=20&offset=0`, {
      headers: { Authorization: `Bearer ${bob.accessToken}` }
    });
    expect(dirRes.status).toBe(200);
    const dirJson = (await dirRes.json()) as { items: Array<Record<string, unknown>> };
    for (const item of dirJson.items) {
      expect(item).not.toHaveProperty("botCount");
      expect(item).not.toHaveProperty("activeBotCount");
    }

    // 2. 管理员禁用 Alice：其名下此前活跃的 botA1、botA2 一并停用；botA3 不覆写原停用记录；Bob 的 botB1 不受影响
    const disableAliceRes = await fetch(`${baseUrl}/api/admin/users/${alice.user.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ status: "disabled" })
    });
    expect(disableAliceRes.status).toBe(200);
    const disabledAlice = (await disableAliceRes.json()) as {
      userStatus: string;
      botCount?: number;
      activeBotCount?: number;
    };
    expect(disabledAlice.userStatus).toBe("disabled");
    expect(disabledAlice.botCount).toBe(3);
    expect(disabledAlice.activeBotCount).toBe(0);

    // 核对中控 Bot 名单按所属人与「已停用」筛选可看到 Alice 全部 3 只 Bot
    const aliceDisabledBotsRes = await fetch(
      `${baseUrl}/api/admin/bots?ownerUserId=${encodeURIComponent(alice.user.id)}&status=disabled`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(aliceDisabledBotsRes.status).toBe(200);
    const aliceDisabledBots = (await aliceDisabledBotsRes.json()) as {
      items: Array<{ id: string; status: string }>;
      total: number;
    };
    expect(aliceDisabledBots.total).toBe(3);
    expect(aliceDisabledBots.items.map((b) => b.id).sort()).toEqual(
      [botA1.id, botA2.id, botA3.id].sort()
    );

    // 核对 botA3 的 disabledAt 保持原值且未产生重复 bot.disable 审计，botA1/botA2 记录了 owner_disabled 原因
    const botA3ProfileAfterRes = await fetch(`${baseUrl}/api/admin/bots/${botA3.id}`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    const botA3ProfileAfter = (await botA3ProfileAfterRes.json()) as { disabledAt: string | null };
    expect(botA3ProfileAfter.disabledAt).toBe(preDisabledA3.disabledAt);

    const runtimePausedRes = await db.query<{ bot_id: string; paused: boolean }>(
      "SELECT bot_id, paused FROM sa_bot_runtime WHERE bot_id = ANY($1::text[])",
      [[botA1.id, botA2.id, botB1.id]]
    );
    const pausedMap = new Map(runtimePausedRes.rows.map((r) => [r.bot_id, r.paused]));
    expect(pausedMap.get(botA1.id)).toBe(true);
    expect(pausedMap.get(botA2.id)).toBe(true);
    expect(pausedMap.get(botB1.id)).toBe(false);

    const auditLogsRes = await fetch(`${baseUrl}/api/admin/audit-logs?targetType=bot&limit=30`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(auditLogsRes.status).toBe(200);
    const auditLogs = (await auditLogsRes.json()) as {
      items: Array<{ action: string; targetId: string; detailJson?: Record<string, unknown> }>;
    };
    const botA1Disables = auditLogs.items.filter(
      (l) => l.targetId === botA1.id && l.action === "bot.disable"
    );
    const botA2Disables = auditLogs.items.filter(
      (l) => l.targetId === botA2.id && l.action === "bot.disable"
    );
    const botA3Disables = auditLogs.items.filter(
      (l) => l.targetId === botA3.id && l.action === "bot.disable"
    );
    expect(botA1Disables).toHaveLength(1);
    expect(botA1Disables[0]?.detailJson?.reason).toBe("owner_disabled");
    expect(botA2Disables).toHaveLength(1);
    expect(botA2Disables[0]?.detailJson?.reason).toBe("owner_disabled");
    expect(botA3Disables).toHaveLength(1);

    // Bob 侧不再把 botA1 当作可聊对象，私聊被拒绝，群聊中 @共享巡检官 不再生成 Trigger，Bob 自己的 botB1 仍正常
    const bobBotsAfterDisable = await rpcCall<BotSummary[]>(baseUrl, bob.accessToken, "bot.list");
    expect(bobBotsAfterDisable.map((b) => b.id)).toEqual([botB1.id]);

    const bobSessionsAfterDisable = await rpcCall<SessionSummary[]>(
      baseUrl,
      bob.accessToken,
      "session.list"
    );
    expect(bobSessionsAfterDisable.some((s) => s.id === bobBotA1Dm.id)).toBe(false);

    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.create", { kind: "bot_dm", botId: botA1.id })
    ).rejects.toThrow(/停用/);
    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: bobBotA1Dm.id,
        content: "成员被禁用后尝试私聊其 Bot"
      })
    ).rejects.toThrow(/停用/);

    const groupMention = await rpcCall<{ messageId: string }>(
      baseUrl,
      bob.accessToken,
      "session.send",
      {
        sessionId: group.id,
        content: "@共享巡检官 [sa-answer] 请核对状态"
      }
    );
    await new Promise((r) => setTimeout(r, 450));
    const triggersAfterDisable = await db.query<{ id: string }>(
      "SELECT id FROM sa_triggers WHERE bot_id = $1 AND id = $2",
      [botA1.id, key("chat", botA1.id, groupMention.messageId)]
    );
    expect(triggersAfterDisable.rows).toHaveLength(0);

    // 3. 管理员重新启用 Alice：其名下 Bot 保持停用，不会自动恢复，创建者不能自行解开
    const reenableAliceRes = await fetch(`${baseUrl}/api/admin/users/${alice.user.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ status: "active" })
    });
    expect(reenableAliceRes.status).toBe(200);
    const reenabledAlice = (await reenableAliceRes.json()) as {
      userStatus: string;
      botCount?: number;
      activeBotCount?: number;
    };
    expect(reenabledAlice.userStatus).toBe("active");
    expect(reenabledAlice.botCount).toBe(3);
    expect(reenabledAlice.activeBotCount).toBe(0);

    const aliceReloginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@sa.test", password: "MemberPassword123!" })
    });
    expect(aliceReloginRes.status).toBe(200);
    const aliceReauthed = (await aliceReloginRes.json()) as AuthTokensResponse;

    const aliceBotsAfterReenable = await rpcCall<BotSummary[]>(
      baseUrl,
      aliceReauthed.accessToken,
      "bot.list"
    );
    expect(aliceBotsAfterReenable.map((b) => b.id)).toEqual([botB1.id]);

    await expect(
      rpcCall(baseUrl, aliceReauthed.accessToken, "bot.get", { botId: botA1.id })
    ).rejects.toThrow(/停用/);
    await expect(
      rpcCall(baseUrl, aliceReauthed.accessToken, "bot.update", {
        botId: botA1.id,
        name: "尝试自行恢复"
      })
    ).rejects.toThrow(/停用/);
    await expect(
      rpcCall(baseUrl, aliceReauthed.accessToken, "session.send", {
        sessionId: botA1.dmSessionId,
        content: "重启用后尝试私聊"
      })
    ).rejects.toThrow(/停用/);
    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.create", { kind: "bot_dm", botId: botA1.id })
    ).rejects.toThrow(/停用/);

    // 4. 管理员手动重新启用 botA1 后恢复正常，botA2 仍停用，activeBotCount 更新为 1
    const enableBotA1Res = await fetch(`${baseUrl}/api/admin/bots/${botA1.id}/enable`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(enableBotA1Res.status).toBe(200);

    const aliceBotsAfterBotEnable = await rpcCall<BotSummary[]>(
      baseUrl,
      aliceReauthed.accessToken,
      "bot.list"
    );
    expect(aliceBotsAfterBotEnable.map((b) => b.id)).toEqual([botA1.id, botB1.id]);
    const reopenedBobDm = await rpcCall<SessionSummary>(baseUrl, bob.accessToken, "session.create", {
      kind: "bot_dm",
      botId: botA1.id
    });
    expect(reopenedBobDm.id).toBe(bobBotA1Dm.id);

    const usersAfterBotEnableRes = await fetch(`${baseUrl}/api/admin/users?limit=20&offset=0`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    const usersAfterBotEnable = (await usersAfterBotEnableRes.json()) as {
      items: Array<{ userId: string; botCount?: number; activeBotCount?: number }>;
    };
    const aliceRowFinal = usersAfterBotEnable.items.find((m) => m.userId === alice.user.id);
    expect(aliceRowFinal?.botCount).toBe(3);
    expect(aliceRowFinal?.activeBotCount).toBe(1);
  }, 40_000);

  it("injects user GitHub connection strictly to owned Bot Workers and blocks Router, shared Bots, and non-owner followups (#379)", async () => {
    const alicePat = "ghp_alice_owned_bot_secret_379";
    const bobPat = "ghp_bob_personal_secret_379";
    const ghMockServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/user" && req.method === "GET") {
        const auth = String(req.headers.authorization ?? "");
        if (auth === `Bearer ${alicePat}`) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ login: "alice-gh", name: "Alice GH" }));
          return;
        }
        if (auth === `Bearer ${bobPat}`) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ login: "bob-gh", name: "Bob GH" }));
          return;
        }
        res.writeHead(401);
        res.end("Unauthorized");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => ghMockServer.listen(0, "127.0.0.1", () => resolve()));
    const ghAddr = ghMockServer.address();
    if (!ghAddr || typeof ghAddr === "string") throw new Error("Failed to bind ghMockServer");
    const mockGhOrigin = `http://127.0.0.1:${ghAddr.port}`;
    const mockGhMcpUrl = `${mockGhOrigin}/mcp/`;

    const originalFetch = globalThis.fetch;
    const capturedCalls: Array<{
      endpoint: "router/deliver" | "worker/launch" | "worker/deliver";
      payload: Record<string, unknown>;
      runtimeContext?: ManagedRuntimeContext;
    }> = [];
    type FetchInput = Parameters<typeof fetch>[0];
    type FetchInit = Parameters<typeof fetch>[1];
    const decodeRuntimeHeader = (
      headers: NonNullable<FetchInit>["headers"] | undefined
    ): ManagedRuntimeContext | undefined => {
      if (!headers) return undefined;
      let raw = "";
      if (typeof (headers as { get?: unknown }).get === "function") {
        raw = ((headers as { get: (k: string) => string | null }).get("x-harness-runtime-context") ?? "");
      } else if (Array.isArray(headers)) {
        const hit = headers.find(([k]) => String(k).toLowerCase() === "x-harness-runtime-context");
        raw = hit?.[1] ?? "";
      } else {
        for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
          if (k.toLowerCase() === "x-harness-runtime-context" && typeof v === "string") {
            raw = v;
            break;
          }
        }
      }
      if (!raw) return undefined;
      try {
        return JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as ManagedRuntimeContext;
      } catch {
        return undefined;
      }
    };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input: FetchInput, init?: FetchInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (
          url.includes("/internal/superagent/router/deliver") ||
          url.includes("/internal/superagent/worker/launch") ||
          url.includes("/internal/superagent/worker/deliver")
        ) {
          const endpoint = url.includes("/router/deliver")
            ? "router/deliver"
            : url.includes("/worker/launch")
              ? "worker/launch"
              : "worker/deliver";
          if (typeof init?.body === "string") {
            capturedCalls.push({
              endpoint,
              payload: JSON.parse(init.body) as Record<string, unknown>,
              runtimeContext: decodeRuntimeHeader(init.headers)
            });
          }
        }
        return originalFetch(input as Parameters<typeof originalFetch>[0], init);
      });

    try {
      const { baseUrl, alice, bob } = await setupSuperagentCluster({
        githubConnection: {
          apiBaseUrl: mockGhOrigin,
          mcpUrl: mockGhMcpUrl
        }
      });

      // Alice 与 Bob 各自连接自己的 GitHub
      const aliceConnRes = await fetch(`${baseUrl}/api/me/cloud-connections/github/pat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${alice.accessToken}`
        },
        body: JSON.stringify({ token: alicePat })
      });
      expect(aliceConnRes.status).toBe(200);

      const bobConnRes = await fetch(`${baseUrl}/api/me/cloud-connections/github/pat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bob.accessToken}`
        },
        body: JSON.stringify({ token: bobPat })
      });
      expect(bobConnRes.status).toBe(200);

      // Alice 创建自己拥有的 Bot，并分享给 Bob
      const { bot: aliceBot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
        baseUrl,
        alice.accessToken,
        "bot.create",
        { name: "代码助手", instructions: "只处理研发任务" }
      );
      await rpcCall<BotDetail>(baseUrl, alice.accessToken, "bot.update", {
        botId: aliceBot.id,
        shareScope: "users",
        sharedUserIds: [bob.user.id]
      });
      const bobSharedBot = await rpcCall<BotDetail>(baseUrl, bob.accessToken, "bot.get", {
        botId: aliceBot.id
      });
      expect(bobSharedBot.isOwner).toBe(false);

      // 场景 1：Alice 本人触发自有 Bot -> Router 不注入连接；Worker 获得 alice-gh 且令牌可解析出 alicePat
      const aliceSend = await rpcCall<{ messageId: string; threadRootId: string }>(
        baseUrl,
        alice.accessToken,
        "session.send",
        {
          sessionId: aliceBot.dmSessionId,
          content: "[sa-task] 帮我查看 PR"
        }
      );
      await waitForCondition(
        () =>
          rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
            sessionId: aliceBot.dmSessionId
          }),
        (list) => list.length >= 1 && list.every((t) => t.state === "completed")
      );

      const routerCall = capturedCalls.find((c) => c.endpoint === "router/deliver");
      expect(routerCall).toBeDefined();
      const routerRt = routerCall?.runtimeContext;
      expect(routerRt?.llmToken).toBeTruthy();
      expect(routerRt?.cloudConnections ?? []).toEqual([]);
      const routerResolveRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${routerRt?.llmToken ?? ""}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(await routerResolveRes.json()).toMatchObject({
        connected: false,
        authorizationHeader: null
      });

      const ownerLaunch = capturedCalls.find(
        (c) =>
          c.endpoint === "worker/launch" &&
          String(c.payload.text ?? "").includes("帮我查看 PR")
      );
      expect(ownerLaunch).toBeDefined();
      expect(ownerLaunch?.payload.connections).toEqual([
        expect.objectContaining({
          id: "github",
          name: "GitHub",
          transport: "streamable_http",
          url: mockGhMcpUrl,
          templateId: "cloud-one-click:github",
          enabled: true
        })
      ]);
      const ownerWorkerRt = ownerLaunch?.runtimeContext;
      expect(ownerWorkerRt?.cloudConnections?.map((c) => c.id)).toEqual(["github"]);
      const ownerResolveRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${ownerWorkerRt?.llmToken ?? ""}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(await ownerResolveRes.json()).toMatchObject({
        connected: true,
        authorizationHeader: `Bearer ${alicePat}`
      });

      // 场景 2：Bob 在分享给他的 aliceBot 私聊触发 Worker -> 绝不获得 Alice 或 Bob 的 GitHub 连接
      capturedCalls.length = 0;
      await rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: bobSharedBot.dmSessionId,
        content: "[sa-task] 检查共享任务"
      });
      await waitForCondition(
        () =>
          rpcCall<BotTicketCard[]>(baseUrl, bob.accessToken, "bot.ticket.list", {
            sessionId: bobSharedBot.dmSessionId
          }),
        (list) => list.length >= 1 && list.every((t) => t.state === "completed")
      );

      const sharedLaunch = capturedCalls.find((c) => c.endpoint === "worker/launch");
      expect(sharedLaunch).toBeDefined();
      expect(sharedLaunch?.payload.connections).toEqual([]);
      const sharedWorkerRt = sharedLaunch?.runtimeContext;
      expect(sharedWorkerRt?.cloudConnections ?? []).toEqual([]);
      const sharedResolveRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sharedWorkerRt?.llmToken ?? ""}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(await sharedResolveRes.json()).toMatchObject({
        connected: false,
        authorizationHeader: null
      });

      // 场景 3：同一群聊中，Alice 先触发 aliceBot 后 Bob 话题追问 -> deliver 也不得带任何 GitHub 连接
      const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
        kind: "group",
        title: "GitHub 隔离测试群",
        participantBotIds: [aliceBot.id],
        participantUserIds: [bob.user.id]
      });
      capturedCalls.length = 0;
      const groupAliceMsg = await rpcCall<{ messageId: string }>(
        baseUrl,
        alice.accessToken,
        "session.send",
        {
          sessionId: group.id,
          content: `@${aliceBot.name} [sa-task] 发起群任务`
        }
      );
      await waitForCondition(
        () =>
          rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
            sessionId: group.id
          }),
        (list) => list.length >= 1 && list.every((t) => t.state === "completed")
      );
      const groupOwnerLaunch = capturedCalls.find((c) => c.endpoint === "worker/launch");
      expect(groupOwnerLaunch?.payload.connections).toEqual([
        expect.objectContaining({ id: "github", url: mockGhMcpUrl, templateId: "cloud-one-click:github" })
      ]);

      capturedCalls.length = 0;
      await rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: group.id,
        replyToMessageId: groupAliceMsg.messageId,
        content: "我也来追问一句"
      });
      await waitForCondition(
        async () => capturedCalls.filter((c) => c.endpoint === "worker/deliver"),
        (list) => list.length >= 1
      );
      const nonOwnerDeliver = capturedCalls.find((c) => c.endpoint === "worker/deliver")!;
      expect(nonOwnerDeliver.payload.connections).toEqual([]);
      const deliverRt = nonOwnerDeliver.runtimeContext;
      expect(deliverRt?.cloudConnections ?? []).toEqual([]);
      const deliverResolveRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${deliverRt?.llmToken ?? ""}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(await deliverResolveRes.json()).toMatchObject({
        connected: false,
        authorizationHeader: null
      });

      // 场景 4：Bob 自己的 Bot 正常获得 bob-gh
      const { bot: bobOwnBot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
        baseUrl,
        bob.accessToken,
        "bot.create",
        { name: "Bob 自有 Bot", instructions: "使用 Bob GitHub" }
      );
      capturedCalls.length = 0;
      await rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: bobOwnBot.dmSessionId,
        content: "[sa-task] 查询 Bob 仓库"
      });
      await waitForCondition(
        () =>
          rpcCall<BotTicketCard[]>(baseUrl, bob.accessToken, "bot.ticket.list", {
            sessionId: bobOwnBot.dmSessionId
          }),
        (list) => list.length >= 1 && list.every((t) => t.state === "completed")
      );
      const bobOwnLaunch = capturedCalls.find((c) => c.endpoint === "worker/launch");
      expect(bobOwnLaunch?.payload.connections).toEqual([
        expect.objectContaining({ id: "github", url: mockGhMcpUrl, templateId: "cloud-one-click:github" })
      ]);
      const bobOwnResolveRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bobOwnLaunch?.runtimeContext?.llmToken ?? ""}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(await bobOwnResolveRes.json()).toMatchObject({
        connected: true,
        authorizationHeader: `Bearer ${bobPat}`
      });
      expect(aliceSend.messageId).toBeTruthy();
    } finally {
      fetchSpy.mockRestore();
      await new Promise<void>((resolve) => ghMockServer.close(() => resolve()));
    }
  }, 45_000);

  it("filters intermediate files and collapses same-deliverable revisions in control-plane session.get for bot_dm and group (#388)", async () => {
    const { cp, baseUrl, db, tempDir, alice, bob } = await setupSuperagentCluster();
    const { bot } = await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
      name: "终稿收敛助手",
      instructions: "输出最终报告并收起草稿"
    });
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "交付物收敛群",
      participantUserIds: [bob.user.id],
      participantBotIds: [bot.id]
    });

    // 用户先在 Bot 私聊上传附件（无论命名如何，始终保留）
    const upRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: bot.dmSessionId,
        name: "draft-user-input.txt",
        mimeType: "text/plain",
        contentBase64: Buffer.from("用户上传输入材料", "utf8").toString("base64")
      })
    });
    expect(upRes.status).toBe(200);
    const userAtt = (await upRes.json()) as AttachmentRef;

    // Bot 私聊触发多阶段产出：先写 /final-note.md 中间文件与中间 artifact，再修订同 deliverableId 的终稿与看板
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[bot-deliver-multi-388] 整理第四季度材料",
      attachments: [userAtt]
    });
    const dmDetail = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) =>
        Boolean(d.libraryFiles?.some((f) => f.name === "q4-final-report.md")) &&
        d.artifacts.some((a) => a.title === "第四季度总览看板")
    );

    // 1. 中间文件哪怕叫 final-note.md 也不在默认 libraryFiles 与 artifacts 中
    expect(dmDetail.libraryFiles?.some((f) => f.name === "final-note.md")).toBe(false);
    expect(dmDetail.artifacts.some((a) => a.title === "过程草稿")).toBe(false);
    // 2. 同一 deliverableId (bot_deliv_report) 改名后只留最后一版 q4-final-report.md，不留 tmp-v1.md
    expect(dmDetail.libraryFiles?.some((f) => f.name === "tmp-v1.md")).toBe(false);
    expect(dmDetail.libraryFiles?.some((f) => f.name === "q4-final-report.md")).toBe(true);
    // 3. 用户上传附件原样保留
    expect(dmDetail.libraryFiles?.some((f) => f.path === userAtt.path)).toBe(true);
    // 4. 群聊触发同样规则，并验证 sa_report.deliverables 收敛标记与事件流装配
    await rpcCall(baseUrl, bob.accessToken, "session.send", {
      sessionId: group.id,
      content: `@${bot.name} [sa-deliver-multi-388] 输出群交付物`
    });
    const groupDetail = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
          sessionId: group.id
        }),
      (d) =>
        Boolean(d.libraryFiles?.some((f) => f.name === "q4-final-report.md")) &&
        d.artifacts.some((a) => a.title === "第四季度总览看板")
    );
    expect(groupDetail.libraryFiles?.some((f) => f.name === "final-note.md")).toBe(false);
    expect(groupDetail.libraryFiles?.some((f) => f.name === "tmp-v1.md")).toBe(false);
    expect(groupDetail.artifacts.some((a) => a.title === "过程草稿")).toBe(false);

    // 在沙箱磁盘写入真实文件并追加终稿标记事件，校验多不同 deliverableId 在群资料库中可同时保留
    const botSpaceRow = await db.query<{ runtime_space_id: string }>(
      "SELECT runtime_space_id FROM cc_bots WHERE id = $1",
      [bot.id]
    );
    const extraDiskPath = path.join(
      tempDir,
      "sandboxes",
      botSpaceRow.rows[0]!.runtime_space_id,
      "work/t_extra/extra-tmp-name.csv"
    );
    await fs.mkdir(path.dirname(extraDiskPath), { recursive: true });
    await fs.writeFile(extraDiskPath, "col1,col2\n1,2\n", "utf8");
    await cp.superagentOrchestrator.eventStore.append(group.id, "run_direct_388", {
      type: "bot.file.produced",
      file: {
        fileId: "file_extra_final_388",
        path: "/work/t_extra/extra-tmp-name.csv",
        name: "extra-tmp-name.csv",
        category: "file",
        botId: bot.id,
        deliveryRole: "final",
        deliverableId: "bot_deliv_csv",
        source: "bot_produced",
        createdAt: new Date().toISOString()
      }
    });
    const groupWithExtra = await rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(groupWithExtra.libraryFiles?.some((f) => f.name === "extra-tmp-name.csv")).toBe(true);
    expect(groupWithExtra.libraryFiles?.some((f) => f.name === "q4-final-report.md")).toBe(true);
  }, 45_000);
});
