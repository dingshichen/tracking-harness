import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type {
  AuthTokensResponse,
  ControlProviderSummary,
  HarnessEventEnvelope,
  JsonRpcResponse,
  SsoAuthorizeResponse,
  WsTicketRequest
} from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager,
  MAX_ONE_SHOT_TIMER_DELAY_MS,
  sha256Hex
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

/**
 * 控制面安全回归门禁（#461）：
 * 1. SSE / Terminal 一次性票据的 VNC 同级安全门禁（错 purpose、无绑定、跨会话 workspaceId-only、拒绝即销毁、重放、过期、terminalId 错配）；
 * 2. Refresh 令牌 5 路突发并发竞态、3 路确定性 post-SELECT CAS 屏障、SSO PKCE 多跳中间令牌重放与待消费票据联动吊销；
 * 3. 通过真实 HTTP /rpc routine.upsert 创建超长（> INT32 上限）one-shot 例行任务、中途取消与到期仅触发一次的全栈门禁。
 * @author ding.shichen
 */

registerControlPlaneCleanup();

const DAY_MS = 86_400_000;

async function waitForRealMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe("apps/control-plane security regression gates (#461)", () => {
  it("enforces VNC-parity ticket security gates across SSE and Terminal endpoints (#461)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-gate-461-tickets-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const ensuredSessionIds: string[] = [];

    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const origEnsureRunning = cp.cloudSessionSpaceService.ensureSessionSpaceRunning.bind(
      cp.cloudSessionSpaceService
    );
    cp.cloudSessionSpaceService.ensureSessionSpaceRunning = async (sid: string) => {
      ensuredSessionIds.push(sid);
      return origEnsureRunning(sid);
    };

    const baseUrl = await cp.listen(0, "127.0.0.1");
    const wsBase = baseUrl.replace("http://", "ws://");

    const openSockets: WebSocket[] = [];
    const sseControllers: AbortController[] = [];

    cleanups.push(async () => {
      for (const ac of sseControllers) {
        ac.abort();
      }
      for (const ws of openSockets) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Gate 461 Ticket Org",
        email: "admin@gate461.test",
        displayName: "Gate Admin",
        password: "Password123!"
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
      body: JSON.stringify({ name: "Gate Mock", type: "mock", enabled: true })
    });
    expect(provRes.status).toBe(201);
    const prov = (await provRes.json()) as ControlProviderSummary;

    const modelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "mock-echo-agent",
        label: "Mock Gate Agent",
        enabled: true,
        supportsReasoning: true,
        isDefault: true
      })
    });
    expect(modelRes.status).toBe(200);

    for (const [email, displayName] of [
      ["alice@gate461.test", "Alice"],
      ["bob@gate461.test", "Bob"]
    ] as const) {
      const userRes = await fetch(`${baseUrl}/api/admin/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          email,
          displayName,
          password: "Password123!",
          orgRole: "member"
        })
      });
      expect(userRes.status).toBe(201);
    }

    const loginAs = async (email: string) => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "Password123!" })
      });
      expect(res.status).toBe(200);
      return (await res.json()) as AuthTokensResponse;
    };

    const aliceAuth = await loginAs("alice@gate461.test");
    const bobAuth = await loginAs("bob@gate461.test");

    const callRpc = async (token: string, method: string, params: unknown, id = 1) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
      expect(res.status).toBe(200);
      return (await res.json()) as JsonRpcResponse;
    };

    const waitUntil = async (cond: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await cond()) return;
        await waitForRealMs(30);
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    const issueRawTicket = async (
      token: string,
      payload: {
        purpose: "ws" | "sse" | "terminal" | "vnc";
        workspaceId?: string;
        sessionId?: string;
        terminalId?: string;
      }
    ) => {
      const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify(payload)
      });
      const json = (await res.json()) as { ticket?: string; code?: string };
      return { status: res.status, ticket: json.ticket, json };
    };

    const expectWsReject = (url: string) =>
      new Promise<{ statusCode: number; bodyText: string; json: { code?: string; error?: string } | null }>(
        (resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`WS reject timeout: ${url}`)), 5_000);
          const ws = new WebSocket(url);
          openSockets.push(ws);
          ws.once("error", () => {});
          ws.once("unexpected-response", (_req, res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              clearTimeout(timer);
              const bodyText = Buffer.concat(chunks).toString("utf8");
              let json: { code?: string; error?: string } | null = null;
              try {
                json = JSON.parse(bodyText) as { code?: string; error?: string };
              } catch {
                json = null;
              }
              ws.terminate();
              resolve({ statusCode: res.statusCode ?? 0, bodyText, json });
            });
          });
          ws.once("open", () => {
            clearTimeout(timer);
            ws.close();
            reject(new Error(`Expected WS rejection but opened: ${url}`));
          });
        }
      );

    // 1. 准备 Alice 活跃/已停机会话与 Bob 工作区/自有会话
    const aliceActiveCreated = await callRpc(aliceAuth.accessToken, "session.create", {
      title: "Alice Gate Active Space"
    });
    const aliceActiveSessionId = (aliceActiveCreated.result as { id: string }).id;
    await callRpc(
      aliceAuth.accessToken,
      "session.send",
      { sessionId: aliceActiveSessionId, content: "ALICE_GATE_461_SECRET" },
      2
    );
    await waitUntil(async () => {
      const detail = await callRpc(
        aliceAuth.accessToken,
        "session.get",
        { sessionId: aliceActiveSessionId },
        3
      );
      const result = detail.result as { session: { status: string }; events: HarnessEventEnvelope[] };
      return (
        result.session.status === "idle" &&
        result.events.some(
          (e) => e.event.type === "message.completed" && e.event.content.includes("ALICE_GATE_461_SECRET")
        )
      );
    }, "aliceActiveSessionId completed");

    const aliceStoppedCreated = await callRpc(
      aliceAuth.accessToken,
      "session.create",
      { title: "Alice Gate Stopped Space" },
      4
    );
    const aliceStoppedSessionId = (aliceStoppedCreated.result as { id: string }).id;
    const stopRes = await fetch(`${baseUrl}/api/admin/session-spaces/${aliceStoppedSessionId}/stop`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(stopRes.status).toBe(200);

    const bobWs = await cp.workspaceService.createWorkspace(
      bobAuth.activeOrg.id,
      bobAuth.user.id,
      "Bob Gate Workspace",
      { userId: bobAuth.user.id, email: bobAuth.user.email }
    );
    const bobWorkspaceId = bobWs.id;

    const bobSessCreated = await callRpc(
      bobAuth.accessToken,
      "session.create",
      { title: "Bob Gate Space" },
      5
    );
    const bobSessionId = (bobSessCreated.result as { id: string }).id;

    // 2. SSE (/events/:sessionId) VNC 同级安全门禁
    ensuredSessionIds.length = 0;

    // 2a. 缺票据 / 无鉴权 -> 401 且零泄漏
    const noAuthSse = await fetch(`${baseUrl}/events/${encodeURIComponent(aliceActiveSessionId)}`);
    const noAuthSseText = await noAuthSse.text();
    expect(noAuthSse.status).toBe(401);
    expect(noAuthSseText).not.toContain("ALICE_GATE_461_SECRET");
    expect(noAuthSseText).not.toContain("data:");

    // 2b. 错 purpose 票据（ws / terminal / vnc）访问 SSE -> 403 TICKET_PURPOSE_MISMATCH 且零泄漏
    for (const wrongPurpose of ["ws", "terminal", "vnc"] as const) {
      for (const [token, sid] of [
        [aliceAuth.accessToken, aliceActiveSessionId],
        [bobAuth.accessToken, bobSessionId]
      ] as const) {
        const wrongTicket = await issueRawTicket(token, { purpose: wrongPurpose, sessionId: sid });
        expect(wrongTicket.status).toBe(200);
        const res = await fetch(
          `${baseUrl}/events/${encodeURIComponent(sid)}?ticket=${encodeURIComponent(wrongTicket.ticket!)}&afterSeq=0`
        );
        const bodyText = await res.text();
        expect(res.status).toBe(403);
        expect(JSON.parse(bodyText)).toMatchObject({ code: "TICKET_PURPOSE_MISMATCH" });
        expect(bodyText).not.toContain("ALICE_GATE_461_SECRET");
        expect(bodyText).not.toContain("data:");
      }
    }

    // 2c. 无绑定票据（既无 sessionId 也无 workspaceId）：
    // 第一道防线 HTTP /api/auth/ws-ticket 返回 400 VALIDATION_ERROR；
    // 第二道纵深防线（直接签发无绑定票据）访问 SSE 仍必须返回 403 TICKET_SESSION_MISMATCH 且零泄漏
    const bobCtx = await cp.authService.verifyAccessToken(bobAuth.accessToken);
    for (const [token, sid] of [
      [aliceAuth.accessToken, aliceActiveSessionId],
      [bobAuth.accessToken, bobSessionId]
    ] as const) {
      const unboundHttp = await issueRawTicket(token, { purpose: "sse" });
      expect(unboundHttp.status).toBe(400);
      expect(unboundHttp.json?.code).toBe("VALIDATION_ERROR");

      const legacyUnboundSse = await cp.authService.issueWsTicket(
        bobCtx,
        { purpose: "sse" } as unknown as WsTicketRequest
      );
      const res = await fetch(
        `${baseUrl}/events/${encodeURIComponent(sid)}?ticket=${encodeURIComponent(legacyUnboundSse.ticket)}&afterSeq=0`
      );
      const bodyText = await res.text();
      expect(res.status).toBe(403);
      expect(JSON.parse(bodyText)).toMatchObject({ code: "TICKET_SESSION_MISMATCH" });
      expect(bodyText).not.toContain("ALICE_GATE_461_SECRET");
      expect(bodyText).not.toContain("data:");
    }

    // 2d. workspaceId-only 跨会话攻击 SSE，并验证“拒绝即原子销毁”
    for (const targetSid of [aliceActiveSessionId, aliceStoppedSessionId]) {
      const wsOnly = await issueRawTicket(bobAuth.accessToken, {
        purpose: "sse",
        workspaceId: bobWorkspaceId
      });
      expect(wsOnly.status).toBe(200);
      const res = await fetch(
        `${baseUrl}/events/${encodeURIComponent(targetSid)}?ticket=${encodeURIComponent(wsOnly.ticket!)}&afterSeq=0`
      );
      const bodyText = await res.text();
      expect(res.status).toBe(403);
      expect(JSON.parse(bodyText)).toMatchObject({ code: "TICKET_SESSION_MISMATCH" });
      expect(bodyText).not.toContain("ALICE_GATE_461_SECRET");
      expect(bodyText).not.toContain("data:");
    }

    const burnTicket = await issueRawTicket(bobAuth.accessToken, {
      purpose: "sse",
      workspaceId: bobSessionId
    });
    expect(burnTicket.status).toBe(200);
    const crossAttempt = await fetch(
      `${baseUrl}/events/${encodeURIComponent(aliceActiveSessionId)}?ticket=${encodeURIComponent(burnTicket.ticket!)}&afterSeq=0`
    );
    const crossAttemptText = await crossAttempt.text();
    expect(crossAttempt.status).toBe(403);
    expect(JSON.parse(crossAttemptText)).toMatchObject({ code: "TICKET_SESSION_MISMATCH" });
    expect(crossAttemptText).not.toContain("ALICE_GATE_461_SECRET");

    // 同一票据在 403 拒绝后已被原子消费销毁，再打本人合法会话必须返回 401 INVALID_WS_TICKET
    const afterBurnAttempt = await fetch(
      `${baseUrl}/events/${encodeURIComponent(bobSessionId)}?ticket=${encodeURIComponent(burnTicket.ticket!)}&afterSeq=0`
    );
    expect(afterBurnAttempt.status).toBe(401);
    expect(await afterBurnAttempt.json()).toMatchObject({ code: "INVALID_WS_TICKET" });

    // 2e. SSE 一次性消费不可重放
    const validSse = await issueRawTicket(bobAuth.accessToken, {
      purpose: "sse",
      sessionId: bobSessionId
    });
    expect(validSse.status).toBe(200);
    const sseAc = new AbortController();
    sseControllers.push(sseAc);
    const firstSse = await fetch(
      `${baseUrl}/events/${encodeURIComponent(bobSessionId)}?ticket=${encodeURIComponent(validSse.ticket!)}&afterSeq=0`,
      { signal: sseAc.signal }
    );
    expect(firstSse.status).toBe(200);
    sseAc.abort();
    await firstSse.body?.cancel().catch(() => {});

    const replaySse = await fetch(
      `${baseUrl}/events/${encodeURIComponent(bobSessionId)}?ticket=${encodeURIComponent(validSse.ticket!)}&afterSeq=0`
    );
    expect(replaySse.status).toBe(401);
    expect(await replaySse.json()).toMatchObject({ code: "INVALID_WS_TICKET" });

    // 2f. SSE 过期票据确定性拒绝 -> 401 EXPIRED_WS_TICKET（无真实 sleep 等待）
    const expiredSse = await issueRawTicket(bobAuth.accessToken, {
      purpose: "sse",
      sessionId: bobSessionId
    });
    expect(expiredSse.status).toBe(200);
    await cp.db.query(
      "UPDATE cc_ws_tickets SET expires_at = NOW() - INTERVAL '60 seconds' WHERE ticket_hash = $1",
      [sha256Hex(expiredSse.ticket!)]
    );
    const expiredSseRes = await fetch(
      `${baseUrl}/events/${encodeURIComponent(bobSessionId)}?ticket=${encodeURIComponent(expiredSse.ticket!)}&afterSeq=0`
    );
    expect(expiredSseRes.status).toBe(401);
    expect(await expiredSseRes.json()).toMatchObject({ code: "EXPIRED_WS_TICKET" });

    // 3. Terminal (/ws/terminal/:sessionId 及 /:terminalId) VNC 同级安全门禁
    // 3a. 缺票 -> 401 MISSING_WS_TICKET
    for (const noTicketPath of [
      `/ws/terminal/${aliceActiveSessionId}`,
      `/ws/terminal/${aliceActiveSessionId}/term_1`
    ]) {
      const rej = await expectWsReject(`${wsBase}${noTicketPath}`);
      expect(rej.statusCode).toBe(401);
      expect(rej.json?.code).toBe("MISSING_WS_TICKET");
    }

    // 3b. Bob 越权为 Alice 会话申请 Terminal 票据 -> 403
    const bobAskAliceTerm = await issueRawTicket(bobAuth.accessToken, {
      purpose: "terminal",
      sessionId: aliceActiveSessionId
    });
    expect(bobAskAliceTerm.status).toBe(403);

    // 3c. 错 purpose 票据（ws / sse / vnc）访问 Terminal -> 403 TICKET_PURPOSE_MISMATCH
    for (const wrongPurpose of ["ws", "sse", "vnc"] as const) {
      for (const pathSuffix of [
        `/ws/terminal/${bobSessionId}`,
        `/ws/terminal/${bobSessionId}/term_1`
      ]) {
        const t = await issueRawTicket(bobAuth.accessToken, {
          purpose: wrongPurpose,
          sessionId: bobSessionId
        });
        expect(t.status).toBe(200);
        const rej = await expectWsReject(
          `${wsBase}${pathSuffix}?ticket=${encodeURIComponent(t.ticket!)}`
        );
        expect(rej.statusCode).toBe(403);
        expect(rej.json?.code).toBe("TICKET_PURPOSE_MISMATCH");
      }
    }

    // 3d. 无绑定票据：HTTP /api/auth/ws-ticket 返回 400 VALIDATION_ERROR；纵深防御直接签发无绑定票据仍返回 403 TICKET_SESSION_MISMATCH
    const unboundTermHttp = await issueRawTicket(bobAuth.accessToken, { purpose: "terminal" });
    expect(unboundTermHttp.status).toBe(400);
    expect(unboundTermHttp.json?.code).toBe("VALIDATION_ERROR");

    const legacyUnboundTerm = await cp.authService.issueWsTicket(
      bobCtx,
      { purpose: "terminal" } as unknown as WsTicketRequest
    );
    const unboundTermRej = await expectWsReject(
      `${wsBase}/ws/terminal/${bobSessionId}?ticket=${encodeURIComponent(legacyUnboundTerm.ticket)}`
    );
    expect(unboundTermRej.statusCode).toBe(403);
    expect(unboundTermRej.json?.code).toBe("TICKET_SESSION_MISMATCH");

    // 3e. workspaceId-only 跨会话访问 Terminal -> 403 TICKET_SESSION_MISMATCH
    for (const [workspaceId, targetPath] of [
      [bobWorkspaceId, `/ws/terminal/${aliceActiveSessionId}`],
      [bobWorkspaceId, `/ws/terminal/${aliceStoppedSessionId}/term_1`],
      [bobSessionId, `/ws/terminal/${aliceActiveSessionId}`],
      [bobSessionId, `/ws/terminal/${aliceStoppedSessionId}/term_1`]
    ] as const) {
      const t = await issueRawTicket(bobAuth.accessToken, {
        purpose: "terminal",
        workspaceId
      });
      expect(t.status).toBe(200);
      const rej = await expectWsReject(
        `${wsBase}${targetPath}?ticket=${encodeURIComponent(t.ticket!)}`
      );
      expect(rej.statusCode).toBe(403);
      expect(rej.json?.code).toBe("TICKET_SESSION_MISMATCH");
    }

    // 严禁在任何越权或错票请求中唤醒受害者沙箱（尤其是已停机会话）
    expect(ensuredSessionIds).not.toContain(aliceActiveSessionId);
    expect(ensuredSessionIds).not.toContain(aliceStoppedSessionId);

    // 3f. terminalId 绑定错配（路径错配、query 错配、缺失 terminalId）-> 403 TICKET_TERMINAL_MISMATCH
    for (const badPath of [
      `/ws/terminal/${bobSessionId}/term_beta`,
      `/ws/terminal/${bobSessionId}?terminalId=term_beta`,
      `/ws/terminal/${bobSessionId}`
    ]) {
      const t = await issueRawTicket(bobAuth.accessToken, {
        purpose: "terminal",
        sessionId: bobSessionId,
        terminalId: "term_alpha"
      });
      expect(t.status).toBe(200);
      const sep = badPath.includes("?") ? "&" : "?";
      const rej = await expectWsReject(
        `${wsBase}${badPath}${sep}ticket=${encodeURIComponent(t.ticket!)}`
      );
      expect(rej.statusCode).toBe(403);
      expect(rej.json?.code).toBe("TICKET_TERMINAL_MISMATCH");
    }

    // 3g. Terminal 一次性消费不可重放 -> 二次连接 401 INVALID_WS_TICKET
    const validTerm = await issueRawTicket(bobAuth.accessToken, {
      purpose: "terminal",
      sessionId: bobSessionId,
      terminalId: "term_alpha"
    });
    expect(validTerm.status).toBe(200);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("valid terminal open timeout")), 5_000);
      const ws = new WebSocket(
        `${wsBase}/ws/terminal/${bobSessionId}/term_alpha?ticket=${encodeURIComponent(validTerm.ticket!)}`
      );
      openSockets.push(ws);
      ws.once("open", () => {
        clearTimeout(timer);
        ws.close();
        resolve();
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const replayTermRej = await expectWsReject(
      `${wsBase}/ws/terminal/${bobSessionId}/term_alpha?ticket=${encodeURIComponent(validTerm.ticket!)}`
    );
    expect(replayTermRej.statusCode).toBe(401);
    expect(replayTermRej.json?.code).toBe("INVALID_WS_TICKET");

    // 3h. Terminal 过期票据确定性拒绝 -> 401 EXPIRED_WS_TICKET
    const expiredTerm = await issueRawTicket(bobAuth.accessToken, {
      purpose: "terminal",
      sessionId: bobSessionId,
      terminalId: "term_alpha"
    });
    expect(expiredTerm.status).toBe(200);
    await cp.db.query(
      "UPDATE cc_ws_tickets SET expires_at = NOW() - INTERVAL '60 seconds' WHERE ticket_hash = $1",
      [sha256Hex(expiredTerm.ticket!)]
    );
    const expiredTermRej = await expectWsReject(
      `${wsBase}/ws/terminal/${bobSessionId}/term_alpha?ticket=${encodeURIComponent(expiredTerm.ticket!)}`
    );
    expect(expiredTermRej.statusCode).toBe(401);
    expect(expiredTermRej.json?.code).toBe("EXPIRED_WS_TICKET");
  }, 40_000);

  it("blocks N-way concurrent refresh bursts, deterministic 3-way CAS race, and SSO intermediate token replay while isolating sibling sessions (#461)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-gate-461-refresh-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");
    const wsBase = baseUrl.replace("http://", "ws://");

    const openSockets: WebSocket[] = [];
    cleanups.push(async () => {
      for (const ws of openSockets) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Gate 461 Refresh Org",
        email: "admin-rf@gate461.test",
        displayName: "Refresh Gate Admin",
        password: "AdminPassword123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;

    const createMemberRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "member461@gate461.test",
        displayName: "Member 461",
        password: "MemberPassword123!",
        orgRole: "member"
      })
    });
    expect(createMemberRes.status).toBe(201);

    const loginMember = async (deviceLabel: string) => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "member461@gate461.test",
          password: "MemberPassword123!",
          deviceLabel
        })
      });
      expect(res.status).toBe(200);
      return (await res.json()) as AuthTokensResponse;
    };

    // 场景 A：5 路并发 HTTP refresh 突发竞态，至多 1 个 200，其余 4 个 401 SESSION_REVOKED，且整族吊销
    const burstTokens = await loginMember("Burst-5 Device");
    const burstResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${baseUrl}/api/auth/refresh`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refreshToken: burstTokens.refreshToken })
        })
      )
    );
    const burstOk = burstResponses.filter((r) => r.status === 200);
    const burstDenied = burstResponses.filter((r) => r.status === 401);
    expect(burstOk).toHaveLength(1);
    expect(burstDenied).toHaveLength(4);

    const burstWinner = (await burstOk[0]!.json()) as AuthTokensResponse;
    for (const deniedRes of burstDenied) {
      const errJson = (await deniedRes.json()) as { code?: string };
      expect(errJson.code).toBe("SESSION_REVOKED");
    }

    // 胜出者的 refreshToken / accessToken 以及原始 refreshToken 均应因并发冲突整族吊销而失效
    const burstWinnerFollowup = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: burstWinner.refreshToken })
    });
    expect(burstWinnerFollowup.status).toBe(401);

    const burstWinnerMe = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${burstWinner.accessToken}` }
    });
    expect(burstWinnerMe.status).toBe(401);

    const burstOrigReplay = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: burstTokens.refreshToken })
    });
    expect(burstOrigReplay.status).toBe(401);

    const burstAuditRes = await fetch(
      `${baseUrl}/api/admin/audit-logs?action=auth.refresh.reuse_detected&limit=20&offset=0`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(burstAuditRes.status).toBe(200);
    const burstAuditJson = (await burstAuditRes.json()) as {
      items: Array<{ result: string; detailJson: Record<string, unknown> }>;
    };
    expect(burstAuditJson.items.some((item) => item.result === "denied")).toBe(true);
    const serializedBurstAudit = JSON.stringify(burstAuditJson);
    expect(serializedBurstAudit).not.toContain(burstTokens.refreshToken);
    expect(serializedBurstAudit).not.toContain(burstWinner.refreshToken);

    // 场景 B：确定性 3 路 post-SELECT CAS 屏障 + 联动吊销待消费 SSE/Terminal 票据
    const barrierTokens = await loginMember("Barrier-3 Device");
    const barrierMe = (await (
      await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${barrierTokens.accessToken}` }
      })
    ).json()) as { currentSessionId: string };

    const sessCreateRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${barrierTokens.accessToken}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "gate461_sess",
        method: "session.create",
        params: { title: "Gate 461 Barrier Space" }
      })
    });
    expect(sessCreateRes.status).toBe(200);
    const barrierSessId = ((await sessCreateRes.json()) as JsonRpcResponse & { result: { id: string } }).result.id;

    const issuePendingTicket = async (purpose: "sse" | "terminal") => {
      const r = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${barrierTokens.accessToken}`
        },
        body: JSON.stringify({ purpose, sessionId: barrierSessId })
      });
      expect(r.status).toBe(200);
      return ((await r.json()) as { ticket: string }).ticket;
    };
    const pendingSseTicket = await issuePendingTicket("sse");
    const pendingTermTicket = await issuePendingTicket("terminal");

    const originalDbQuery = cp.db.query.bind(cp.db);
    let reached = 0;
    const waiters: Array<() => void> = [];
    cp.db.query = (async <T extends Record<string, unknown>>(text: string, values?: unknown[]) => {
      const result = await originalDbQuery<T>(text, values);
      if (text.includes("FROM cc_auth_sessions WHERE refresh_token_hash = $1")) {
        reached += 1;
        if (reached < 3) {
          await new Promise<void>((resolve) => waiters.push(resolve));
        } else {
          while (waiters.length > 0) {
            waiters.shift()?.();
          }
        }
      }
      return result;
    }) as typeof cp.db.query;

    let settled: PromiseSettledResult<AuthTokensResponse>[];
    try {
      settled = await Promise.allSettled([
        cp.authService.refresh(barrierTokens.refreshToken),
        cp.authService.refresh(barrierTokens.refreshToken),
        cp.authService.refresh(barrierTokens.refreshToken)
      ]);
    } finally {
      cp.db.query = originalDbQuery;
    }

    const fulfilled = settled.filter(
      (r): r is PromiseFulfilledResult<AuthTokensResponse> => r.status === "fulfilled"
    );
    const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(2);
    for (const rej of rejected) {
      expect((rej.reason as { statusCode?: number; code?: string })?.statusCode).toBe(401);
      expect((rej.reason as { statusCode?: number; code?: string })?.code).toBe("SESSION_REVOKED");
    }

    const dbBarrierSess = await cp.db.query<{ revoked_at: unknown }>(
      "SELECT revoked_at FROM cc_auth_sessions WHERE id = $1",
      [barrierMe.currentSessionId]
    );
    expect(dbBarrierSess.rows[0]?.revoked_at).not.toBeNull();

    const barrierWinnerNext = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: fulfilled[0]!.value.refreshToken })
    });
    expect(barrierWinnerNext.status).toBe(401);

    // 预先签发但未消费的 SSE 与 Terminal 票据必须同步失效
    const pendingSseRes = await fetch(
      `${baseUrl}/events/${encodeURIComponent(barrierSessId)}?ticket=${encodeURIComponent(pendingSseTicket)}&afterSeq=0`
    );
    expect(pendingSseRes.status).toBe(401);

    const pendingTermStatus = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("pending terminal check timeout")), 5_000);
      const ws = new WebSocket(
        `${wsBase}/ws/terminal/${encodeURIComponent(barrierSessId)}?ticket=${encodeURIComponent(pendingTermTicket)}`
      );
      openSockets.push(ws);
      ws.once("error", () => {});
      ws.once("unexpected-response", (_req, res) => {
        clearTimeout(timer);
        res.resume();
        ws.terminate();
        resolve(res.statusCode ?? 0);
      });
      ws.once("open", () => {
        clearTimeout(timer);
        ws.close();
        reject(new Error("Expected pending terminal ticket to be invalidated"));
      });
    });
    expect(pendingTermStatus).toBe(401);

    const barrierAuditRes = await fetch(
      `${baseUrl}/api/admin/audit-logs?action=auth.refresh.reuse_detected&limit=20&offset=0`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    const barrierAuditJson = (await barrierAuditRes.json()) as {
      items: Array<{ targetId: string | null; detailJson: Record<string, unknown> }>;
    };
    const conflictEntry = barrierAuditJson.items.find((i) => i.targetId === barrierMe.currentSessionId);
    expect(conflictEntry).toBeDefined();
    expect(conflictEntry?.detailJson.trigger).toBe("concurrent_rotation_conflict");

    // 场景 C：SSO PKCE S256 会话多跳轮换（R0 -> R1 -> R2）+ 中间旧令牌 R1 重放 + 已吊销二次重放 R0 + 兄弟设备隔离
    const siblingTokens = await loginMember("Device Sibling");

    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
    const ssoAuthRes = await fetch(`${baseUrl}/api/auth/sso/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${siblingTokens.accessToken}`
      },
      body: JSON.stringify({
        clientType: "web",
        redirectUri: "http://127.0.0.1:17723/auth/callback",
        codeChallenge,
        codeChallengeMethod: "S256",
        state: "gate-461-sso-state",
        deviceLabel: "SSO PKCE Device"
      })
    });
    expect(ssoAuthRes.status).toBe(200);
    const ssoAuth = (await ssoAuthRes.json()) as SsoAuthorizeResponse;

    const ssoExchRes = await fetch(`${baseUrl}/api/auth/sso/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: ssoAuth.code,
        codeVerifier,
        clientType: "web",
        redirectUri: "http://127.0.0.1:17723/auth/callback"
      })
    });
    expect(ssoExchRes.status).toBe(200);
    const ssoR0 = (await ssoExchRes.json()) as AuthTokensResponse;

    const ssoR1Res = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: ssoR0.refreshToken })
    });
    expect(ssoR1Res.status).toBe(200);
    const ssoR1 = (await ssoR1Res.json()) as AuthTokensResponse;

    const ssoR2Res = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: ssoR1.refreshToken })
    });
    expect(ssoR2Res.status).toBe(200);
    const ssoR2 = (await ssoR2Res.json()) as AuthTokensResponse;

    // 重放中间旧令牌 R1 -> 401 SESSION_REVOKED 并吊销当前最新 R2
    const replayR1 = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: ssoR1.refreshToken })
    });
    expect(replayR1.status).toBe(401);
    expect((await replayR1.json()) as { code?: string }).toMatchObject({ code: "SESSION_REVOKED" });

    const r2AfterReplay = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: ssoR2.refreshToken })
    });
    expect(r2AfterReplay.status).toBe(401);

    const meR2AfterReplay = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${ssoR2.accessToken}` }
    });
    expect(meR2AfterReplay.status).toBe(401);

    // 对已吊销会话再次重放更早的 R0 -> 稳定 401 SESSION_REVOKED
    const replayR0AfterRevoke = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: ssoR0.refreshToken })
    });
    expect(replayR0AfterRevoke.status).toBe(401);
    expect((await replayR0AfterRevoke.json()) as { code?: string }).toMatchObject({ code: "SESSION_REVOKED" });

    // 同账号兄弟设备保持隔离正常可用
    const siblingNext = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: siblingTokens.refreshToken })
    });
    expect(siblingNext.status).toBe(200);
    const siblingNextTokens = (await siblingNext.json()) as AuthTokensResponse;
    const siblingMe = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${siblingNextTokens.accessToken}` }
    });
    expect(siblingMe.status).toBe(200);
  }, 40_000);

  it("prevents early fire of far-future one-shot routines created via HTTP /rpc routine.upsert beyond INT32 timer limit (#461)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-gate-461-oneshot-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const baseMs = Date.parse("2026-06-01T00:00:00.000Z");
    let virtualNow = baseMs;

    const cp = await createControlPlaneServer({
      sandboxManager: manager,
      schedulerNow: () => virtualNow,
      schedulerMaxTimerDelayMs: 30
    });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Gate 461 OneShot Org",
        email: "admin-os@gate461.test",
        displayName: "OneShot Gate Admin",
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
      body: JSON.stringify({ name: "OneShot Mock", type: "mock", enabled: true })
    });
    expect(provRes.status).toBe(201);
    const prov = (await provRes.json()) as ControlProviderSummary;

    const modelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "mock-echo-agent",
        label: "Mock OneShot Agent",
        enabled: true,
        supportsReasoning: true,
        isDefault: true
      })
    });
    expect(modelRes.status).toBe(200);

    const callRpc = async (method: string, params: unknown, id = 1) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as JsonRpcResponse;
      expect(json.error).toBeUndefined();
      return json.result;
    };

    const target40Ms = baseMs + 40 * DAY_MS;
    const target35Ms = baseMs + 35 * DAY_MS;
    expect(target40Ms - baseMs).toBeGreaterThan(MAX_ONE_SHOT_TIMER_DELAY_MS);
    expect(target35Ms - baseMs).toBeGreaterThan(MAX_ONE_SHOT_TIMER_DELAY_MS);

    await callRpc(
      "routine.upsert",
      {
        id: "rtn-far-40d-461",
        name: "远未来 40 天一次性检查",
        prompt: "执行 40 天后远期巡检",
        runAt: new Date(target40Ms).toISOString(),
        oneShot: true,
        webhookEnabled: false,
        enabled: true,
        workspaceId: "cloud",
        lastStatus: "idle"
      },
      1
    );
    await callRpc(
      "routine.upsert",
      {
        id: "rtn-far-cancel-35d-461",
        name: "远未来 35 天待取消检查",
        prompt: "不应残留触发",
        runAt: new Date(target35Ms).toISOString(),
        oneShot: true,
        webhookEnabled: false,
        enabled: true,
        workspaceId: "cloud",
        lastStatus: "idle"
      },
      2
    );

    expect(cp.scheduler.hasScheduledJob("rtn-far-40d-461")).toBe(true);
    expect(cp.scheduler.hasScheduledJob("rtn-far-cancel-35d-461")).toBe(true);
    expect(cp.scheduler.getNextRunAt("rtn-far-40d-461", new Date(baseMs))?.getTime()).toBe(target40Ms);
    expect(cp.scheduler.getNextRunAt("rtn-far-cancel-35d-461", new Date(baseMs))?.getTime()).toBe(target35Ms);

    // 1. 跨越 32-bit timer 上限（24.85 天），真实经过多个 30ms 分段回调，均不得提前触发
    virtualNow = baseMs + MAX_ONE_SHOT_TIMER_DELAY_MS + 1_000;
    await waitForRealMs(120);

    expect(await callRpc("session.list", {}, 3)).toEqual([]);
    expect(cp.scheduler.hasScheduledJob("rtn-far-40d-461")).toBe(true);
    expect(cp.scheduler.hasScheduledJob("rtn-far-cancel-35d-461")).toBe(true);

    const dbAtClamp = await cp.db.query<{ id: string; enabled: boolean; last_run_at: unknown }>(
      "SELECT id, enabled, last_run_at FROM cc_routines WHERE id = ANY($1::text[]) ORDER BY id ASC",
      [["rtn-far-40d-461", "rtn-far-cancel-35d-461"]]
    );
    expect(dbAtClamp.rows).toHaveLength(2);
    for (const row of dbAtClamp.rows) {
      expect(row.enabled).toBe(true);
      expect(row.last_run_at).toBeNull();
    }

    // 2. 通过真实 HTTP /rpc 删除待取消任务并跨过其原定 35 天触发点：严禁幽灵触发
    await callRpc("routine.delete", { id: "rtn-far-cancel-35d-461" }, 4);
    expect(cp.scheduler.hasScheduledJob("rtn-far-cancel-35d-461")).toBe(false);

    virtualNow = baseMs + 36 * DAY_MS;
    await waitForRealMs(120);
    expect(await callRpc("session.list", {}, 5)).toEqual([]);
    expect(cp.scheduler.hasScheduledJob("rtn-far-40d-461")).toBe(true);

    // 3. 推进到真实 40 天 runAt 之后：精确触发一次，随后停用并卸载定时器
    virtualNow = target40Ms + 1_000;
    let triggeredSessionId = "";
    await vi.waitFor(
      async () => {
        const sessions = (await callRpc("session.list", {}, 6)) as Array<{ id: string }>;
        expect(sessions).toHaveLength(1);
        triggeredSessionId = sessions[0]!.id;
        expect(cp.scheduler.hasScheduledJob("rtn-far-40d-461")).toBe(false);
        const dbAfterFire = await cp.db.query<{ enabled: boolean; last_run_at: unknown }>(
          "SELECT enabled, last_run_at FROM cc_routines WHERE id = $1",
          ["rtn-far-40d-461"]
        );
        expect(dbAfterFire.rows[0]?.enabled).toBe(false);
        expect(dbAfterFire.rows[0]?.last_run_at).not.toBeNull();
      },
      { timeout: 8_000, interval: 30 }
    );

    // 等待触发产生的沙箱回合收敛，防止退出清理时仍有流式调用在途，并验证绝不重复触发
    await vi.waitFor(
      async () => {
        const detail = (await callRpc("session.get", { sessionId: triggeredSessionId }, 7)) as {
          session?: { status?: string; lastSeq?: number };
        };
        expect(detail.session?.status).toBeDefined();
        expect(detail.session?.status).not.toBe("running");
        expect(detail.session?.lastSeq ?? 0).toBeGreaterThan(1);
      },
      { timeout: 8_000, interval: 50 }
    );

    await waitForRealMs(120);
    const sessionsFinal = (await callRpc("session.list", {}, 8)) as Array<{ id: string }>;
    expect(sessionsFinal).toHaveLength(1);
  }, 35_000);
});
