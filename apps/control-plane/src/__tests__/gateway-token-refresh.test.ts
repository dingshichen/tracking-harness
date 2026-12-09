import http from "node:http";
import { describe, expect, it } from "vitest";
import type { BotDetail, SessionSummary } from "@tracking-harness/protocol";
import { createHttpSuperagentCallbackClient } from "@tracking-harness/harness-core";
import { signSuperagentCallbackToken } from "../superagent/types.js";
import {
  registerCloudBotCleanup,
  rpcCall,
  setupSuperagentCluster
} from "./helpers/cloud-bots-helpers.js";

/**
 * 中控短期 LLM 网关令牌续期端点安全与功能回归测试：
 * - 覆盖 Bot 内部续期接口 `/internal/superagent/:botId/token/refresh` 的 Router/Worker 续期、
 *   最小权限（Router 禁用云端连接、Worker 严格按工单 mandate.actor 计费）、HMAC 空间绑定及停用/结束拦截；
 * - 覆盖云端沙箱长任务续期接口 `/internal/sandbox/token/refresh` 的过期令牌换发、内部令牌校验、
 *   禁用用户拒绝与防 Bot 绕过护栏。
 *
 * @author ding.shichen
 */

registerCloudBotCleanup();

describe("control-plane gateway token refresh endpoints", () => {
  it("refreshes router and active worker tokens with strict RBAC, lifecycle, and HMAC space binding", async () => {
    const cluster = await setupSuperagentCluster();
    const { baseUrl, cp, adminAuth, alice: memberAuth } = cluster;

    // 1. 管理员创建自有 Bot
    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      adminAuth.accessToken,
      "bot.create",
      {
        name: "长任务巡检 Bot",
        instructions: "负责代码审查"
      }
    );
    const botRow = await cp.superagentOrchestrator.botDirectory.getBotRow(bot.id);
    expect(botRow).toBeTruthy();

    const validCbToken = signSuperagentCallbackToken(
      cp.superagentOrchestrator.callbackSecret,
      bot.id,
      botRow!.runtime_space_id
    );
    const wrongSpaceCbToken = signSuperagentCallbackToken(
      cp.superagentOrchestrator.callbackSecret,
      bot.id,
      "bot_rt_wrong_space"
    );

    // 2. 错误 HMAC 或错误空间签名一律 401 拒绝
    const badHmacRes = await fetch(`${baseUrl}/internal/superagent/${bot.id}/token/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-superagent-callback-token": "invalid.token"
      },
      body: JSON.stringify({ role: "router" })
    });
    expect(badHmacRes.status).toBe(401);

    const wrongSpaceRes = await fetch(`${baseUrl}/internal/superagent/${bot.id}/token/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-superagent-callback-token": wrongSpaceCbToken
      },
      body: JSON.stringify({ role: "router" })
    });
    expect(wrongSpaceRes.status).toBe(401);

    // 3. Router 续期成功，计费人固定为 Bot Owner 且禁用云端连接
    const routerRes = await fetch(`${baseUrl}/internal/superagent/${bot.id}/token/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-superagent-callback-token": validCbToken
      },
      body: JSON.stringify({ role: "router" })
    });
    expect(routerRes.status).toBe(200);
    const routerBody = (await routerRes.json()) as { llmToken: string; tokenExpiresAt: string };
    expect(routerBody.llmToken).toBeTruthy();
    expect(Date.parse(routerBody.tokenExpiresAt)).toBeGreaterThan(Date.now() + 600_000);
    const routerClaims = await cp.authService.verifyLlmExecutionToken(routerBody.llmToken);
    expect(routerClaims.userId).toBe(adminAuth.user.id);
    expect(routerClaims.workspaceId).toBe(botRow!.runtime_space_id);
    expect(routerClaims.allowCloudConnections).toBe(false);

    // 4. 在 Bot 领域引擎中创建由成员甲发起的活跃工单与运行中分配
    const internalOrch = cp.superagentOrchestrator as unknown as {
      getEngine: (botId: string) => {
        receive: (trigger: Record<string, unknown>) => Promise<unknown>;
        evaluateDue: () => Promise<void>;
        decide: (triggerId: string, outcome: Record<string, unknown>) => Promise<{ ticketId?: string }>;
        assignmentStarted: (ticketId: string, assignmentId: string) => Promise<void>;
        stopTicket: (ticketId: string, reason?: string) => Promise<unknown>;
      };
      getRepo: (botId: string) => {
        tickets: {
          get: (id: string) => Promise<{ assignments: Array<{ id: string }> } | undefined>;
        };
      };
    };
    const engine = internalOrch.getEngine(bot.id);
    const triggerId = "trg_refresh_1";
    await engine.receive({
      id: triggerId,
      source: "chat",
      threads: [{ source: "chat", id: "sess_refresh_1:root_1" }],
      actor: { source: "chat", id: memberAuth.user.id, name: "成员甲" },
      human: true,
      addressed: "direct",
      text: "审查仓库并提交 3 个 issue",
      at: new Date().toISOString(),
      channel: {
        source: "chat",
        thread: "chat:sess_refresh_1:root_1",
        address: { sessionId: "sess_refresh_1" }
      },
      conversation: {
        id: "sess_refresh_1",
        kind: "group",
        label: "测试群聊"
      },
      meta: {}
    });
    await engine.evaluateDue();
    const decision = await engine.decide(triggerId, {
      kind: "accept",
      title: "代码审查长任务",
      scope: "审查仓库并提 3 个高质量 issue",
      reason: "用户显式委托任务"
    });
    const openedTicketId = decision.ticketId!;
    expect(openedTicketId).toBeTruthy();
    const ticket = await internalOrch.getRepo(bot.id).tickets.get(openedTicketId);
    expect(ticket?.assignments[0]?.id).toBeTruthy();
    const assignmentId = ticket!.assignments[0]!.id;
    await engine.assignmentStarted(openedTicketId, assignmentId);

    // 5. Worker 续期成功（通过真实 createHttpSuperagentCallbackClient 调用），计费人严格取自工单 mandate.actor（成员甲）；Owner 未连接云端服务时 allowCloudConnections 为 false
    const cbClient = createHttpSuperagentCallbackClient();
    const workerBody = await cbClient.refreshToken!(
      {
        baseUrl,
        token: validCbToken,
        botId: bot.id,
        botName: "长任务巡检 Bot",
        botInstructions: "",
        botMemory: ""
      },
      { role: "worker", ticketId: openedTicketId, assignmentId }
    );
    expect(workerBody.llmToken).toBeTruthy();
    expect(Date.parse(workerBody.tokenExpiresAt)).toBeGreaterThan(Date.now() + 600_000);
    const workerClaims = await cp.authService.verifyLlmExecutionToken(workerBody.llmToken);
    expect(workerClaims.userId).toBe(memberAuth.user.id);
    expect(workerClaims.workspaceId).toBe(botRow!.runtime_space_id);
    expect(workerClaims.allowCloudConnections).toBe(false);

    // 6. 禁用成员甲后，该工单 Worker 续期被 403 拦截
    await cp.db.query("UPDATE cc_users SET status = 'disabled' WHERE id = $1", [memberAuth.user.id]);
    const disabledUserRes = await fetch(`${baseUrl}/internal/superagent/${bot.id}/token/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-superagent-callback-token": validCbToken
      },
      body: JSON.stringify({ role: "worker", ticketId: openedTicketId, assignmentId })
    });
    expect(disabledUserRes.status).toBe(403);
    await cp.db.query("UPDATE cc_users SET status = 'active' WHERE id = $1", [memberAuth.user.id]);

    // 7. 结束工单后，Worker 续期被 409 拒绝
    await engine.stopTicket(openedTicketId, "任务已完成");
    const closedTicketRes = await fetch(`${baseUrl}/internal/superagent/${bot.id}/token/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-superagent-callback-token": validCbToken
      },
      body: JSON.stringify({ role: "worker", ticketId: openedTicketId, assignmentId })
    });
    expect(closedTicketRes.status).toBe(409);

    // 8. 停用 Bot 后，Router 续期被 403 拒绝
    const disableRes = await fetch(`${baseUrl}/api/admin/bots/${bot.id}/disable`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ reason: "测试停用" })
    });
    expect(disableRes.status).toBe(200);
    const disabledBotRes = await fetch(`${baseUrl}/internal/superagent/${bot.id}/token/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-superagent-callback-token": validCbToken
      },
      body: JSON.stringify({ role: "router" })
    });
    expect(disabledBotRes.status).toBe(403);
  }, 25_000);

  it("refreshes expired cloud sandbox llmToken via /internal/sandbox/token/refresh and blocks forged, mismatched, disabled, or bot tokens", async () => {
    const cluster = await setupSuperagentCluster();
    const { baseUrl, cp, adminAuth } = cluster;
    const spaceId = "csp_long_turn_space";

    // 启动一个云端沙箱实例并获取其 internalToken
    const sandbox = await cp.sandboxManager.ensureSandbox(adminAuth.user.id, spaceId, {
      enableDesktop: false
    });
    expect(sandbox.internalToken).toBeTruthy();

    // 签发一个已经过期的合法 HS256 短期令牌（-60s）
    const expiredToken = await cp.authService.issueLlmExecutionToken(
      {
        orgId: adminAuth.activeOrg.id,
        userId: adminAuth.user.id,
        workspaceId: spaceId,
        allowCloudConnections: true
      },
      -60
    );
    await expect(cp.authService.verifyLlmExecutionToken(expiredToken)).rejects.toThrow(
      /Invalid or expired LLM gateway token/
    );

    // 1. 携带正确 internalToken 续期成功，换发的新令牌可通过 verifyLlmExecutionToken
    const okRes = await fetch(`${baseUrl}/internal/sandbox/token/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-harness-internal-token": sandbox.internalToken!
      },
      body: JSON.stringify({ currentLlmToken: expiredToken })
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { llmToken: string; tokenExpiresAt: string };
    const refreshedClaims = await cp.authService.verifyLlmExecutionToken(okBody.llmToken);
    expect(refreshedClaims).toMatchObject({
      orgId: adminAuth.activeOrg.id,
      userId: adminAuth.user.id,
      workspaceId: spaceId,
      allowCloudConnections: true
    });

    // 2. 错误或缺失 internalToken -> 401
    const wrongTokRes = await fetch(`${baseUrl}/internal/sandbox/token/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-harness-internal-token": "wrong-internal-token"
      },
      body: JSON.stringify({ currentLlmToken: expiredToken })
    });
    expect(wrongTokRes.status).toBe(401);

    // 3. 伪造签名的 currentLlmToken -> 401
    const forgedRes = await fetch(`${baseUrl}/internal/sandbox/token/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-harness-internal-token": sandbox.internalToken!
      },
      body: JSON.stringify({ currentLlmToken: `${expiredToken}tampered` })
    });
    expect(forgedRes.status).toBe(401);

    // 4. Bot 运行空间不得绕过 superagent 专属续期接口 -> 403
    const botSpaceId = "bot_rt_bot_fake";
    const botSandbox = await cp.sandboxManager.ensureSandbox(adminAuth.user.id, botSpaceId, {
      enableDesktop: false
    });
    const botToken = await cp.authService.issueLlmExecutionToken({
      orgId: adminAuth.activeOrg.id,
      userId: adminAuth.user.id,
      workspaceId: botSpaceId,
      allowCloudConnections: false
    });
    const botBypassRes = await fetch(`${baseUrl}/internal/sandbox/token/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-harness-internal-token": botSandbox.internalToken!
      },
      body: JSON.stringify({ currentLlmToken: botToken })
    });
    expect(botBypassRes.status).toBe(403);

    // 5. 停止沙箱后拒绝续期 -> 403
    await cp.sandboxManager.stopSandbox(spaceId);
    const stoppedRes = await fetch(`${baseUrl}/internal/sandbox/token/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-harness-internal-token": sandbox.internalToken!
      },
      body: JSON.stringify({ currentLlmToken: expiredToken })
    });
    expect(stoppedRes.status).toBe(403);
  }, 25_000);

  it("refreshes expired local desktop llmToken via /api/auth/llm-token/refresh and revokes immediately on logout or disabled user", async () => {
    const cluster = await setupSuperagentCluster();
    const { baseUrl, cp, adminAuth } = cluster;

    // 1. Desktop 拉取 runtime-context，拿到的 llmToken 绑定当前登录会话 authSessionId
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: {
        Authorization: `Bearer ${adminAuth.accessToken}`
      }
    });
    expect(meRes.status).toBe(200);
    const meBody = (await meRes.json()) as { currentSessionId: string };
    expect(meBody.currentSessionId).toBeTruthy();

    const rtRes = await fetch(`${baseUrl}/api/me/runtime-context?workspaceId=local-desktop`, {
      headers: {
        Authorization: `Bearer ${adminAuth.accessToken}`
      }
    });
    expect(rtRes.status).toBe(200);
    const rtBody = (await rtRes.json()) as { llmToken: string; tokenExpiresAt: string };
    expect(rtBody.llmToken).toBeTruthy();
    const initialClaims = await cp.authService.verifyLlmExecutionToken(rtBody.llmToken);
    expect(initialClaims.workspaceId).toBe("local-desktop");
    expect(initialClaims.authSessionId).toBe(meBody.currentSessionId);

    // 2. 模拟 15 分钟后本地守护进程持有的短期令牌已过期，直接通过 /api/auth/llm-token/refresh 续期
    const expiredDesktopToken = await cp.authService.issueLlmExecutionToken(
      {
        orgId: adminAuth.activeOrg.id,
        userId: adminAuth.user.id,
        workspaceId: "local-desktop",
        authSessionId: meBody.currentSessionId,
        allowCloudConnections: true
      },
      -60
    );
    await expect(cp.authService.verifyLlmExecutionToken(expiredDesktopToken)).rejects.toThrow(
      /Invalid or expired LLM gateway token/
    );

    const refreshRes = await fetch(`${baseUrl}/api/auth/llm-token/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ currentLlmToken: expiredDesktopToken })
    });
    expect(refreshRes.status).toBe(200);
    const refreshedBody = (await refreshRes.json()) as { llmToken: string; tokenExpiresAt: string };
    expect(refreshedBody.llmToken).toBeTruthy();
    expect(Date.parse(refreshedBody.tokenExpiresAt)).toBeGreaterThan(Date.now());
    const refreshedClaims = await cp.authService.verifyLlmExecutionToken(refreshedBody.llmToken);
    expect(refreshedClaims).toMatchObject({
      orgId: adminAuth.activeOrg.id,
      userId: adminAuth.user.id,
      workspaceId: "local-desktop",
      authSessionId: meBody.currentSessionId,
      allowCloudConnections: true
    });

    // 3. 云端沙箱或 Bot 令牌不得借用 Desktop 续期接口 -> 403
    const cloudToken = await cp.authService.issueLlmExecutionToken({
      orgId: adminAuth.activeOrg.id,
      userId: adminAuth.user.id,
      workspaceId: "csp_cloud_space_1",
      authSessionId: meBody.currentSessionId,
      allowCloudConnections: true
    });
    const cloudRejectRes = await fetch(`${baseUrl}/api/auth/llm-token/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ currentLlmToken: cloudToken })
    });
    expect(cloudRejectRes.status).toBe(403);

    // 4. 缺失 authSessionId 绑定的旧格式令牌拒绝续期 -> 401
    const unboundToken = await cp.authService.issueLlmExecutionToken({
      orgId: adminAuth.activeOrg.id,
      userId: adminAuth.user.id,
      workspaceId: "local-desktop",
      allowCloudConnections: true
    });
    const unboundRejectRes = await fetch(`${baseUrl}/api/auth/llm-token/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ currentLlmToken: unboundToken })
    });
    expect(unboundRejectRes.status).toBe(401);

    // 5. 登出/吊销登录会话后，不仅拒绝续期，连未过期的已签发 Desktop 令牌也立即失效 -> 401
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminAuth.accessToken}`
      }
    });
    expect(logoutRes.status).toBe(200);

    const revokedRefreshRes = await fetch(`${baseUrl}/api/auth/llm-token/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ currentLlmToken: refreshedBody.llmToken })
    });
    expect(revokedRefreshRes.status).toBe(401);
    await expect(cp.authService.verifyLlmExecutionToken(refreshedBody.llmToken)).rejects.toThrow(
      /revoked or expired/i
    );
  }, 25_000);

  it("preserves owner cloud connection scope on group Worker token refresh while billing the triggering member", async () => {
    const ownerPat = "ghp_owner_group_refresh_secret_1";
    const ghMockServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/user" && req.method === "GET") {
        if (String(req.headers.authorization ?? "") === `Bearer ${ownerPat}`) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ login: "owner-gh", name: "Owner GH" }));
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

    try {
      const cluster = await setupSuperagentCluster({
        githubConnection: {
          apiBaseUrl: mockGhOrigin,
          mcpUrl: `${mockGhOrigin}/mcp/`,
          gitBaseUrl: `${mockGhOrigin}/git`
        }
      });
      const { baseUrl, cp, adminAuth, alice: memberAuth } = cluster;

      const connRes = await fetch(`${baseUrl}/api/me/cloud-connections/github/pat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({ token: ownerPat })
      });
      expect(connRes.status).toBe(200);

      const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
        baseUrl,
        adminAuth.accessToken,
        "bot.create",
        {
          name: "群聊续期 Bot",
          instructions: "处理群聊 GitHub 任务"
        }
      );
      const botRow = await cp.superagentOrchestrator.botDirectory.getBotRow(bot.id);
      const validCbToken = signSuperagentCallbackToken(
        cp.superagentOrchestrator.callbackSecret,
        bot.id,
        botRow!.runtime_space_id
      );

      const internalOrch = cp.superagentOrchestrator as unknown as {
        getEngine: (botId: string) => {
          receive: (trigger: Record<string, unknown>) => Promise<unknown>;
          evaluateDue: () => Promise<void>;
          decide: (
            triggerId: string,
            outcome: Record<string, unknown>
          ) => Promise<{ ticketId?: string }>;
          assignmentStarted: (ticketId: string, assignmentId: string) => Promise<void>;
        };
        getRepo: (botId: string) => {
          tickets: {
            get: (id: string) => Promise<{ assignments: Array<{ id: string }> } | undefined>;
          };
        };
      };
      const engine = internalOrch.getEngine(bot.id);
      const triggerId = "trg_group_refresh_gh";
      await engine.receive({
        id: triggerId,
        source: "chat",
        threads: [{ source: "chat", id: "sess_group_refresh_gh:root_1" }],
        actor: { source: "chat", id: memberAuth.user.id, name: "成员甲" },
        human: true,
        addressed: "mention",
        text: "审查私有仓库 PR",
        at: new Date().toISOString(),
        channel: {
          source: "chat",
          thread: "chat:sess_group_refresh_gh:root_1",
          address: { sessionId: "sess_group_refresh_gh" }
        },
        conversation: {
          id: "sess_group_refresh_gh",
          kind: "group",
          label: "研发协同群"
        },
        meta: {}
      });
      await engine.evaluateDue();
      const decision = await engine.decide(triggerId, {
        kind: "accept",
        title: "群聊仓库审查",
        scope: "审查私有仓库 PR",
        reason: "用户显式委托任务"
      });
      const ticketId = decision.ticketId!;
      const ticket = await internalOrch.getRepo(bot.id).tickets.get(ticketId);
      const assignmentId = ticket!.assignments[0]!.id;
      await engine.assignmentStarted(ticketId, assignmentId);

      // 1. 续期返回的新令牌：userId 为触发成员、allowCloudConnections=true、cloudConnectionUserId 为 Bot 所有者，并可解析所有者凭证
      const cbClient = createHttpSuperagentCallbackClient();
      const refreshed = await cbClient.refreshToken!(
        {
          baseUrl,
          token: validCbToken,
          botId: bot.id,
          botName: bot.name,
          botInstructions: "",
          botMemory: ""
        },
        { role: "worker", ticketId, assignmentId }
      );
      const claims = await cp.authService.verifyLlmExecutionToken(refreshed.llmToken);
      expect(claims.userId).toBe(memberAuth.user.id);
      expect(claims.allowCloudConnections).toBe(true);
      expect(claims.cloudConnectionUserId).toBe(adminAuth.user.id);

      const resolveRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${refreshed.llmToken}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(await resolveRes.json()).toMatchObject({
        connected: true,
        authorizationHeader: `Bearer ${ownerPat}`
      });

      // 2. 禁用 Bot 所有者后，已签发的跨主体令牌校验直接 403 拒绝
      await cp.db.query("UPDATE cc_users SET status = 'disabled' WHERE id = $1", [adminAuth.user.id]);
      await expect(cp.authService.verifyLlmExecutionToken(refreshed.llmToken)).rejects.toThrow(
        /Account is disabled/i
      );
      await cp.db.query("UPDATE cc_users SET status = 'active' WHERE id = $1", [adminAuth.user.id]);

      // 3. 关闭 allowOwnerConnections 后，续期不再携带云端连接权限
      await rpcCall<BotDetail>(baseUrl, adminAuth.accessToken, "bot.update", {
        botId: bot.id,
        allowOwnerConnections: false
      });
      const disabledRefresh = await cbClient.refreshToken!(
        {
          baseUrl,
          token: validCbToken,
          botId: bot.id,
          botName: bot.name,
          botInstructions: "",
          botMemory: ""
        },
        { role: "worker", ticketId, assignmentId }
      );
      const disabledClaims = await cp.authService.verifyLlmExecutionToken(disabledRefresh.llmToken);
      expect(disabledClaims.allowCloudConnections).toBe(false);
      expect(disabledClaims.cloudConnectionUserId).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => ghMockServer.close(() => resolve()));
    }
  }, 25_000);
});
