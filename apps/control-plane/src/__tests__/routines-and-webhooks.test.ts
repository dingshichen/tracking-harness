import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  AuthTokensResponse,
  CloudSessionSpaceRuntimeDetail,
  ControlProviderSummary,
  JsonRpcResponse,
  RoutineDefinition
} from "@tracking-harness/protocol";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { createHarnessServer } from "@tracking-harness/harness-server";
import { createControlPlaneServer, LocalProcessSandboxLifecycleManager, RoutineScheduler } from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

describe("apps/control-plane routine scheduler & webhook security", () => {
  it("skips legacy invalid cron routines in RoutineScheduler without interrupting valid routines", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-sched-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const legacyInvalid: RoutineDefinition = {
      id: "rtn-legacy-bad",
      name: "Legacy Bad Cron",
      prompt: "Should be skipped",
      scheduleCron: "not a cron at all",
      webhookEnabled: true,
      enabled: true,
      workspaceId: "ws-legacy",
      lastStatus: "idle"
    };
    const validRoutine: RoutineDefinition = {
      id: "rtn-valid-daily",
      name: "Valid Daily",
      prompt: "Run daily check",
      scheduleCron: "0 9 * * *",
      webhookEnabled: true,
      enabled: true,
      workspaceId: "ws-legacy",
      lastStatus: "idle"
    };
    await driver.persistence.routines.upsert(legacyInvalid);
    await driver.persistence.routines.upsert(validRoutine);

    const srv = await createHarnessServer({ driver });
    const srvUrl = await srv.listen(0, "127.0.0.1");
    const scheduler = new RoutineScheduler({
      ensureSandbox: async (userId, workspaceId) => ({
        sandboxId: "stub-sbx",
        userId,
        workspaceId,
        status: "running",
        serverUrl: srvUrl,
        vncWsUrl: "ws://127.0.0.1:6080",
        createdAt: new Date().toISOString()
      }),
      stopSandbox: async () => true,
      listSandboxes: async () => [],
      getSandbox: async () => null,
      close: async () => {}
    });

    cleanups.push(async () => {
      scheduler.stopAll();
      await srv.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    await expect(scheduler.syncWorkspaceRoutines("forev", "ws-legacy")).resolves.toBeUndefined();

    expect(scheduler.hasScheduledJob("rtn-legacy-bad")).toBe(false);
    expect(scheduler.getRoutine("rtn-legacy-bad")?.lastStatus).toBe("error");
    expect(scheduler.getRegistrationError("rtn-legacy-bad")).toContain("Invalid cron expression");

    expect(scheduler.hasScheduledJob("rtn-valid-daily")).toBe(true);
    expect(scheduler.getRoutine("rtn-valid-daily")?.lastStatus).toBe("idle");
    expect(scheduler.getRegistrationError("rtn-valid-daily")).toBeUndefined();
  }, 15_000);

  it("rejects POST /webhooks/:routineId with 403 when webhookEnabled or enabled is false (#77)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-hook-guard-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");
    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Hook Guard Org",
        email: "admin@guard.test",
        displayName: "Guard Admin",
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
      body: JSON.stringify({ name: "Org Mock", type: "mock", enabled: true })
    });
    const orgMockProv = (await provRes.json()) as ControlProviderSummary;

    await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: orgMockProv.id,
        modelKey: "mock-echo-agent",
        label: "Mock Echo",
        enabled: true
      })
    });

    const upsertRoutine = async (routine: RoutineDefinition) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `rtn_${routine.id}_${Date.now()}`,
          method: "routine.upsert",
          params: routine
        })
      });
      const json = (await res.json()) as JsonRpcResponse;
      expect(res.status).toBe(200);
      expect(json.error).toBeUndefined();
    };

    const listSessions = async () => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: `sess_list_${Date.now()}`, method: "session.list", params: {} })
      });
      const json = (await res.json()) as JsonRpcResponse;
      return (json.result as Array<{ id: string }>) ?? [];
    };

    await upsertRoutine({
      id: "rtn-guard-disabled-hook",
      name: "Webhook Disabled Guard",
      prompt: "Must stay rejected",
      webhookEnabled: false,
      enabled: true,
      workspaceId: "cloud",
      lastStatus: "idle"
    });
    await upsertRoutine({
      id: "rtn-guard-paused",
      name: "Paused Guard",
      prompt: "Must stay rejected while paused",
      webhookEnabled: true,
      enabled: false,
      workspaceId: "cloud",
      lastStatus: "idle"
    });

    const sessionsBefore = (await listSessions()).length;

    const noHookRes = await fetch(`${baseUrl}/webhooks/rtn-guard-disabled-hook`, { method: "POST" });
    expect(noHookRes.status).toBe(403);
    const noHookJson = (await noHookRes.json()) as { ok: boolean; error: string };
    expect(noHookJson.ok).toBe(false);
    expect(noHookJson.error).toContain("Webhook trigger is disabled");

    const pausedRes = await fetch(`${baseUrl}/webhooks/rtn-guard-paused`, { method: "POST" });
    expect(pausedRes.status).toBe(403);
    const pausedJson = (await pausedRes.json()) as { ok: boolean; error: string };
    expect(pausedJson.ok).toBe(false);
    expect(pausedJson.error.toLowerCase()).toContain("paused");

    const sessionsAfterRejected = (await listSessions()).length;
    expect(sessionsAfterRejected).toBe(sessionsBefore);

    // 恢复启用后再触发应正常放行 (200)
    await upsertRoutine({
      id: "rtn-guard-paused",
      name: "Paused Guard",
      prompt: "Resumed run",
      webhookEnabled: true,
      enabled: true,
      workspaceId: "cloud",
      lastStatus: "idle"
    });

    const resumedRes = await fetch(`${baseUrl}/webhooks/rtn-guard-paused`, { method: "POST" });
    expect(resumedRes.status).toBe(200);
    const resumedJson = (await resumedRes.json()) as { ok: boolean; sessionId: string };
    expect(resumedJson.ok).toBe(true);
    expect(resumedJson.sessionId).toMatch(/^sess_/);
    const waitDeadline = Date.now() + 5_000;
    while (Date.now() < waitDeadline) {
      const detailRes = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`,
          "X-Session-Id": resumedJson.sessionId
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `wait_idle_${Date.now()}`,
          method: "session.get",
          params: { sessionId: resumedJson.sessionId }
        })
      });
      const detailJson = (await detailRes.json()) as {
        result?: { session?: { status?: string; lastSeq?: number } };
      };
      const sessStatus = detailJson.result?.session?.status;
      const lastSeq = detailJson.result?.session?.lastSeq ?? 0;
      if (sessStatus && sessStatus !== "running" && lastSeq > 1) {
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
  }, 15_000);

  it("blocks rotating webhook secret on webhookEnabled=false routines and writes audit trail (#91)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-91-"));
    const manager = new LocalProcessSandboxLifecycleManager(path.join(tmpDir, "sandboxes"));
    const cp = await createControlPlaneServer({
      sandboxManager: manager,
      jwtSecret: "test-jwt-secret-91",
      encryptionKey: "f".repeat(64)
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
        orgName: "Security Org",
        email: "sec-admin@acme.test",
        displayName: "Sec Admin",
        password: "Password123!"
      })
    });
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;
    const provRes = await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ name: "Org Mock", type: "mock", enabled: true })
    });
    const orgMockProv = (await provRes.json()) as ControlProviderSummary;
    await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: orgMockProv.id,
        modelKey: "mock-echo-agent",
        label: "Mock Echo",
        enabled: true
      })
    });

    // 先创建一个隔离会话并在其内上传文件验证运行数据统计非零
    const sessCreate91 = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "sess_91",
          method: "session.create",
          params: { title: "Routine Audit 91" }
        })
      })
    ).json()) as { result: { id: string } };
    const sessId91 = sessCreate91.result.id;

    const uploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        sessionId: sessId91,
        name: "note.txt",
        mimeType: "text/plain",
        contentBase64: Buffer.from("hello runtime stats", "utf8").toString("base64")
      })
    });
    expect(uploadRes.status).toBe(200);

    const upsert = async (routine: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `r_${Date.now()}`,
          method: "routine.upsert",
          params: routine
        })
      });
      expect(res.ok).toBe(true);
    };

    await upsert({
      id: "rtn-no-hook-91",
      name: "Cron Only Routine",
      prompt: "No webhook allowed",
      webhookEnabled: false,
      enabled: true,
      workspaceId: "cloud",
      lastStatus: "idle"
    });
    await upsert({
      id: "rtn-with-hook-91",
      name: "Enabled Webhook Routine",
      prompt: "Allow secret rotation",
      webhookEnabled: true,
      webhookSecret: "initial-secret-91",
      enabled: true,
      workspaceId: "cloud",
      lastStatus: "idle"
    });
    await new Promise((r) => setTimeout(r, 150));

    // 1) 未启用 Webhook 的 Routine 严禁轮换 Secret 或静默启用
    const deniedRotate = await fetch(
      `${baseUrl}/api/admin/routines/rtn-no-hook-91/rotate-secret`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
      }
    );
    expect(deniedRotate.status).toBe(409);
    const deniedBody = (await deniedRotate.json()) as { code?: string; error?: string };
    expect(deniedBody.code).toBe("WEBHOOK_DISABLED");

    // 验证会话空间运行统计非零，且外部 Webhook 依然返回 403
    const detailAfterDenied = (await (
      await fetch(`${baseUrl}/api/admin/runtime/session-spaces/${sessId91}`, {
        headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
      })
    ).json()) as CloudSessionSpaceRuntimeDetail;
    expect(detailAfterDenied.storageStats?.dbBytes).toBeGreaterThan(0);
    expect(detailAfterDenied.storageStats?.workspaceBytes).toBeGreaterThan(0);
    expect(detailAfterDenied.storageStats?.dataBytes).toBeGreaterThan(0);
    expect(detailAfterDenied.storageStats?.fileCount).toBeGreaterThanOrEqual(2);
    expect(detailAfterDenied.storageStats?.dbPath).toBe(".tracking-harness/harness.db");

    const stillBlockedHook = await fetch(`${baseUrl}/webhooks/rtn-no-hook-91`, { method: "POST" });
    expect(stillBlockedHook.status).toBe(403);

    // 2) 已启用 Webhook 的 Routine 允许正常轮换且新旧密钥生效隔离
    const okRotate = await fetch(
      `${baseUrl}/api/admin/routines/rtn-with-hook-91/rotate-secret`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
      }
    );
    expect(okRotate.status).toBe(200);
    const rotated = (await okRotate.json()) as { webhookSecret: string };
    expect(rotated.webhookSecret).toMatch(/^whs_/);

    const oldSecretTry = await fetch(`${baseUrl}/webhooks/rtn-with-hook-91`, {
      method: "POST",
      headers: { "x-webhook-secret": "initial-secret-91" }
    });
    expect(oldSecretTry.status).toBe(401);

    const newSecretTry = await fetch(`${baseUrl}/webhooks/rtn-with-hook-91`, {
      method: "POST",
      headers: { "x-webhook-secret": rotated.webhookSecret }
    });
    expect(newSecretTry.status).toBe(200);
    const triggeredHookPayload = (await newSecretTry.json()) as { sessionId?: string };

    // 3) 审计日志如实记录拒绝与成功（且绝不泄露明文密钥）
    const auditLogs = (await (
      await fetch(`${baseUrl}/api/admin/audit-logs?action=routine.rotate_secret`, {
        headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
      })
    ).json()) as { items: Array<{ targetId?: string; result: string; detailJson?: Record<string, unknown> }> };
    expect(auditLogs.items.some((i) => i.targetId === "rtn-no-hook-91" && i.result === "denied")).toBe(true);
    expect(auditLogs.items.some((i) => i.targetId === "rtn-with-hook-91" && i.result === "success")).toBe(true);
    expect(JSON.stringify(auditLogs.items)).not.toContain(rotated.webhookSecret);

    // 4) 回归校验 (#246)：删除 Webhook 触发生成的执行会话后，共享 rtn_ 例行任务空间卷与已有任务不得丢失
    if (triggeredHookPayload.sessionId) {
      const delExecRes = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "del-rtn-exec-91",
          method: "session.delete",
          params: { sessionId: triggeredHookPayload.sessionId }
        })
      });
      expect(delExecRes.ok).toBe(true);
    }
    const listAfterDel = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "list-rtn-after-del-91",
          method: "routine.list",
          params: {}
        })
      })
    ).json()) as { result?: Array<{ id: string }> };
    expect(listAfterDel.result?.map((r) => r.id)).toEqual(
      expect.arrayContaining(["rtn-no-hook-91", "rtn-with-hook-91"])
    );
    const runtimeAfterDel = (await (
      await fetch(`${baseUrl}/api/admin/runtime/session-spaces/${sessId91}`, {
        headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
      })
    ).json()) as CloudSessionSpaceRuntimeDetail;
    expect(runtimeAfterDel.routines.map((r) => r.id)).toEqual(
      expect.arrayContaining(["rtn-no-hook-91", "rtn-with-hook-91"])
    );
    await new Promise((r) => setTimeout(r, 200));
  }, 15_000);
});
