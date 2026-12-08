import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
import {
  createControlPlaneServer,
  createPgliteDatabase,
  LocalProcessSandboxLifecycleManager,
  RoutineScheduler,
  runControlPlaneMigrations
} from "../index.js";
import { sha256Hex } from "../db/crypto.js";
import { scheduleSuperagentRoutine } from "../superagent/sources/routine-source.js";
import { setupSuperagentCluster } from "./helpers/cloud-bots-helpers.js";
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

    const upsertRoutine = async (routine: RoutineDefinition): Promise<RoutineDefinition> => {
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
      return json.result as RoutineDefinition;
    };

    const listRoutines = async (): Promise<RoutineDefinition[]> => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: `rtn_list_${Date.now()}`, method: "routine.list", params: {} })
      });
      const json = (await res.json()) as JsonRpcResponse;
      return (json.result as RoutineDefinition[]) ?? [];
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

    const disabledCreated = await upsertRoutine({
      id: "rtn-guard-disabled-hook",
      name: "Webhook Disabled Guard",
      prompt: "Must stay rejected",
      webhookEnabled: false,
      enabled: true,
      workspaceId: "cloud",
      lastStatus: "idle"
    });
    expect(disabledCreated.webhookSecret).toBeUndefined();

    const pausedCreated = await upsertRoutine({
      id: "rtn-guard-paused",
      name: "Paused Guard",
      prompt: "Must stay rejected while paused",
      webhookEnabled: true,
      enabled: false,
      workspaceId: "cloud",
      lastStatus: "idle"
    });
    expect(pausedCreated.webhookSecret).toMatch(/^whs_[0-9a-f]{48}$/);
    const issuedPausedSecret = pausedCreated.webhookSecret!;

    const listedAfterCreate = await listRoutines();
    expect(listedAfterCreate.find((r) => r.id === "rtn-guard-paused")?.webhookSecret).toBeUndefined();

    const sessionsBefore = (await listSessions()).length;

    const noHookRes = await fetch(`${baseUrl}/webhooks/rtn-guard-disabled-hook`, { method: "POST" });
    expect(noHookRes.status).toBe(403);
    const noHookJson = (await noHookRes.json()) as { ok: boolean; error: string };
    expect(noHookJson.ok).toBe(false);
    expect(noHookJson.error).toContain("Webhook trigger is disabled");

    const pausedRes = await fetch(`${baseUrl}/webhooks/rtn-guard-paused`, {
      method: "POST",
      headers: { "x-webhook-secret": issuedPausedSecret }
    });
    expect(pausedRes.status).toBe(403);
    const pausedJson = (await pausedRes.json()) as { ok: boolean; error: string };
    expect(pausedJson.ok).toBe(false);
    expect(pausedJson.error.toLowerCase()).toContain("paused");

    const sessionsAfterRejected = (await listSessions()).length;
    expect(sessionsAfterRejected).toBe(sessionsBefore);

    // 恢复启用时不重发密钥，但强制校验已有密钥：无密钥或错密钥均返回 401，正确密钥返回 200 (#431)
    const resumedUpsert = await upsertRoutine({
      id: "rtn-guard-paused",
      name: "Paused Guard",
      prompt: "Resumed run",
      webhookEnabled: true,
      enabled: true,
      workspaceId: "cloud",
      lastStatus: "idle"
    });
    expect(resumedUpsert.webhookSecret).toBeUndefined();

    const missingSecretRes = await fetch(`${baseUrl}/webhooks/rtn-guard-paused`, { method: "POST" });
    expect(missingSecretRes.status).toBe(401);

    const wrongSecretRes = await fetch(`${baseUrl}/webhooks/rtn-guard-paused`, {
      method: "POST",
      headers: { "x-webhook-secret": "wrong-secret" }
    });
    expect(wrongSecretRes.status).toBe(401);
    expect((await listSessions()).length).toBe(sessionsBefore);

    const resumedRes = await fetch(`${baseUrl}/webhooks/rtn-guard-paused`, {
      method: "POST",
      headers: { "x-webhook-secret": issuedPausedSecret }
    });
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

  it("binds default cron schedules to Asia/Shanghai regardless of process TZ and migrates legacy routines (#409)", async () => {
    const migrationsDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../migrations"
    );
    const migrationSql = await fs.readFile(
      path.join(migrationsDir, "0026_routine_schedule_timezone.sql"),
      "utf8"
    );
    expect(migrationSql).toContain("ding.shichen");
    expect(migrationSql).not.toMatch(/\bPREPARE\b/i);
    expect(migrationSql).not.toMatch(/\bEXECUTE\b/i);
    expect(migrationSql).not.toMatch(/\bDO\s+\$\$/i);

    const db = await createPgliteDatabase();
    cleanups.push(async () => {
      await db.close();
    });

    // 先执行 0001..0025，插入无 schedule_timezone 列的存量记录，再执行 0026 验证静态回填为 Asia/Shanghai
    const allMigrations = (await fs.readdir(migrationsDir))
      .filter((f) => f.endsWith(".sql"))
      .sort((a, b) => a.localeCompare(b));
    await db.query(`
      CREATE TABLE IF NOT EXISTS cc_schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    for (const file of allMigrations) {
      if (file === "0026_routine_schedule_timezone.sql") break;
      const sql = await fs.readFile(path.join(migrationsDir, file), "utf8");
      await db.exec?.(sql);
      await db.query("INSERT INTO cc_schema_migrations (version) VALUES ($1)", [file]);
    }

    await db.query("INSERT INTO cc_organizations (id, name, slug) VALUES ($1, $2, $3)", [
      "org_tz",
      "TZ Org",
      "tz-org"
    ]);
    await db.query(
      "INSERT INTO cc_users (id, email, display_name, password_hash) VALUES ($1, $2, $3, $4)",
      ["usr_tz", "tz@acme.test", "TZ User", "hash"]
    );
    await db.query(
      "INSERT INTO cc_workspaces (id, org_id, owner_user_id, name, internal_token_encrypted) VALUES ($1, $2, $3, $4, $5)",
      ["ws_tz", "org_tz", "usr_tz", "TZ WS", "enc-token"]
    );
    await db.query(
      `INSERT INTO cc_routines (id, org_id, workspace_id, owner_user_id, name, prompt, schedule_cron, enabled)
       VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE)`,
      ["rtn_legacy_9am", "org_tz", "ws_tz", "usr_tz", "Legacy 9AM", "Check daily", "0 9 * * *"]
    );

    const applied = await runControlPlaneMigrations(db);
    expect(applied).toContain("0026_routine_schedule_timezone.sql");

    const backfilledRow = await db.query<{ schedule_timezone: string | null }>(
      "SELECT schedule_timezone FROM cc_routines WHERE id = $1",
      ["rtn_legacy_9am"]
    );
    expect(backfilledRow.rows[0]?.schedule_timezone).toBe("Asia/Shanghai");

    // 再插入一条未写 schedule_timezone 的记录（如历史导入），验证 bootstrapFromDb 仍确定性使用 Asia/Shanghai
    await db.query(
      `INSERT INTO cc_routines (id, org_id, workspace_id, owner_user_id, name, prompt, schedule_cron, schedule_timezone, enabled)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, TRUE)`,
      ["rtn_null_tz_9am", "org_tz", "ws_tz", "usr_tz", "Null TZ 9AM", "Check daily", "0 9 * * *"]
    );

    const prevTz = process.env.TZ;
    const scheduler = new RoutineScheduler(
      {
        ensureSandbox: async (userId, workspaceId) => ({
          sandboxId: "stub-sbx",
          userId,
          workspaceId,
          status: "running",
          serverUrl: "http://127.0.0.1:1",
          vncWsUrl: "ws://127.0.0.1:6080",
          createdAt: new Date().toISOString()
        }),
        stopSandbox: async () => true,
        listSandboxes: async () => [],
        getSandbox: async () => null,
        close: async () => {}
      },
      { db }
    );
    cleanups.push(async () => {
      scheduler.stopAll();
    });

    try {
      for (const procTz of ["UTC", "America/New_York"]) {
        process.env.TZ = procTz;
        await scheduler.bootstrapFromDb();

        for (const id of ["rtn_legacy_9am", "rtn_null_tz_9am"]) {
          expect(scheduler.getScheduledTimezone(id)).toBe("Asia/Shanghai");
          // 北京时间 09:00 = UTC 01:00
          expect(scheduler.getNextRunAt(id, new Date("2026-12-08T00:00:00Z"))?.toISOString()).toBe(
            "2026-12-08T01:00:00.000Z"
          );
          expect(scheduler.getNextRunAt(id, new Date("2026-12-08T01:00:00Z"))?.toISOString()).toBe(
            "2026-12-09T01:00:00.000Z"
          );
        }

        // 显式绑定 UTC 时区应按 09:00 UTC 计算
        expect(
          scheduler.registerRoutine("usr_tz", {
            id: "rtn_explicit_utc",
            name: "Explicit UTC",
            prompt: "Run UTC",
            scheduleCron: "0 9 * * *",
            scheduleTimezone: "UTC",
            webhookEnabled: false,
            enabled: true,
            workspaceId: "ws_tz",
            lastStatus: "idle"
          })
        ).toBe(true);
        expect(scheduler.getScheduledTimezone("rtn_explicit_utc")).toBe("UTC");
        expect(
          scheduler
            .getNextRunAt("rtn_explicit_utc", new Date("2026-12-08T00:00:00Z"))
            ?.toISOString()
        ).toBe("2026-12-08T09:00:00.000Z");

        // 非法时区会被安全跳过并记录错误，不影响其余已注册任务
        expect(
          scheduler.registerRoutine("usr_tz", {
            id: "rtn_invalid_tz",
            name: "Bad TZ",
            prompt: "Should skip",
            scheduleCron: "0 9 * * *",
            scheduleTimezone: "Invalid/Zone",
            webhookEnabled: false,
            enabled: true,
            workspaceId: "ws_tz",
            lastStatus: "idle"
          })
        ).toBe(false);
        expect(scheduler.hasScheduledJob("rtn_invalid_tz")).toBe(false);
        expect(scheduler.getRoutine("rtn_invalid_tz")?.lastStatus).toBe("error");
        expect(scheduler.getRegistrationError("rtn_invalid_tz")).toContain("Invalid timezone");
      }

      // Super-agent 口头例行任务默认绑定 Asia/Shanghai 并拒绝非法时区
      process.env.TZ = "UTC";
      const createdBotRoutine = await scheduleSuperagentRoutine({
        db,
        orgId: "org_tz",
        ownerUserId: "usr_tz",
        botId: "bot_tz",
        targetSessionId: "sess_tz",
        name: "每日早报",
        prompt: "发送今日汇总",
        scheduleCron: "0 9 * * *"
      });
      expect(createdBotRoutine.scheduleTimezone).toBe("Asia/Shanghai");
      const dbBotRow = await db.query<{ schedule_timezone: string | null }>(
        "SELECT schedule_timezone FROM cc_routines WHERE id = $1",
        [createdBotRoutine.id]
      );
      expect(dbBotRow.rows[0]?.schedule_timezone).toBe("Asia/Shanghai");

      await expect(
        scheduleSuperagentRoutine({
          db,
          orgId: "org_tz",
          ownerUserId: "usr_tz",
          botId: "bot_tz",
          targetSessionId: "sess_tz",
          name: "非法时区",
          prompt: "Should reject",
          scheduleCron: "0 9 * * *",
          scheduleTimezone: "Invalid/Zone"
        })
      ).rejects.toThrow(/无效的时区标识/);
    } finally {
      if (prevTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = prevTz;
      }
    }

    // 校验 RPC 层对非法 scheduleTimezone 返回 -32602
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-tz-rpc-"));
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
        orgName: "TZ RPC Org",
        email: "tz-rpc@acme.test",
        displayName: "TZ Admin",
        password: "Password123!"
      })
    });
    const auth = (await bootRes.json()) as AuthTokensResponse;
    const badRpcRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.accessToken}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "rpc-bad-tz",
        method: "routine.upsert",
        params: {
          id: "rtn-bad-tz-rpc",
          name: "Bad TZ RPC",
          prompt: "Should reject",
          scheduleCron: "0 9 * * *",
          scheduleTimezone: "Invalid/Zone",
          webhookEnabled: false,
          enabled: true,
          workspaceId: "cloud",
          lastStatus: "idle"
        }
      })
    });
    const badRpcJson = (await badRpcRes.json()) as JsonRpcResponse;
    expect(badRpcJson.error?.code).toBe(-32602);
  }, 20_000);

  it("auto-issues one-time webhook secret on cloud & bot routine upsert, enforces fail-closed 401 on empty hash, and scrubs secrets from list/disable (#431)", async () => {
    const { cp, db, baseUrl, adminAuth, alice } = await setupSuperagentCluster();
    const botCreateRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "bot_create_431",
        method: "bot.create",
        params: { name: "Webhook 哨兵", instructions: "负责处理 Webhook 巡检" }
      })
    });
    expect(botCreateRes.status).toBe(200);
    const botCreateJson = (await botCreateRes.json()) as JsonRpcResponse;
    const botData = botCreateJson.result as { bot: { id: string; dmSessionId: string } };

    // 1) 云端例行任务首次开启 Webhook：自动铸造一次性密钥，Bearer 与 x-webhook-secret 均生效，列表与管理端不得泄露明文
    const cloudUpsert = async (params: RoutineDefinition): Promise<RoutineDefinition> => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${alice.accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `cloud_${params.id}_${Date.now()}`,
          method: "routine.upsert",
          params
        })
      });
      const json = (await res.json()) as JsonRpcResponse;
      expect(res.status).toBe(200);
      expect(json.error).toBeUndefined();
      return json.result as RoutineDefinition;
    };

    const cloudCreated = await cloudUpsert({
      id: "rtn-cloud-431",
      name: "Cloud Auto Secret",
      prompt: "Run cloud check",
      webhookEnabled: true,
      enabled: true,
      workspaceId: "cloud",
      lastStatus: "idle"
    });
    expect(cloudCreated.webhookSecret).toMatch(/^whs_[0-9a-f]{48}$/);
    const cloudSecret1 = cloudCreated.webhookSecret!;

    const cloudRow1 = await db.query<{ webhook_secret_hash: string | null }>(
      "SELECT webhook_secret_hash FROM cc_routines WHERE id = $1",
      ["rtn-cloud-431"]
    );
    expect(cloudRow1.rows[0]?.webhook_secret_hash).toBe(sha256Hex(cloudSecret1));

    const cloudListRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: "cloud_list_431", method: "routine.list", params: {} })
    });
    const cloudListJson = (await cloudListRes.json()) as JsonRpcResponse;
    const cloudListed = (cloudListJson.result as RoutineDefinition[]).find((r) => r.id === "rtn-cloud-431");
    expect(cloudListed?.webhookSecret).toBeUndefined();

    // 支持 Authorization: Bearer 触发
    const cloudBearerOk = await fetch(`${baseUrl}/webhooks/rtn-cloud-431`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cloudSecret1}` }
    });
    expect(cloudBearerOk.status).toBe(200);

    // 关闭 Webhook 必须清空哈希并拒绝触发 (403)；重新开启必须铸造全新密钥且旧密钥失效 (401)
    const cloudTurnOff = await cloudUpsert({
      ...cloudCreated,
      webhookSecret: undefined,
      webhookEnabled: false
    });
    expect(cloudTurnOff.webhookSecret).toBeUndefined();
    const cloudRowOff = await db.query<{ webhook_secret_hash: string | null }>(
      "SELECT webhook_secret_hash FROM cc_routines WHERE id = $1",
      ["rtn-cloud-431"]
    );
    expect(cloudRowOff.rows[0]?.webhook_secret_hash).toBeNull();
    expect(
      (await fetch(`${baseUrl}/webhooks/rtn-cloud-431`, {
        method: "POST",
        headers: { "x-webhook-secret": cloudSecret1 }
      })).status
    ).toBe(403);

    const cloudTurnOnAgain = await cloudUpsert({
      ...cloudTurnOff,
      webhookEnabled: true
    });
    expect(cloudTurnOnAgain.webhookSecret).toMatch(/^whs_[0-9a-f]{48}$/);
    const cloudSecret2 = cloudTurnOnAgain.webhookSecret!;
    expect(cloudSecret2).not.toBe(cloudSecret1);
    expect(
      (await fetch(`${baseUrl}/webhooks/rtn-cloud-431`, {
        method: "POST",
        headers: { "x-webhook-secret": cloudSecret1 }
      })).status
    ).toBe(401);
    expect(
      (await fetch(`${baseUrl}/webhooks/rtn-cloud-431`, {
        method: "POST",
        headers: { "x-webhook-secret": cloudSecret2 }
      })).status
    ).toBe(200);

    // 2) Bot 口头例行任务：默认无 Webhook 且无哈希；upsert 开启时铸造一次性密钥并强制校验
    const botRoutine = await scheduleSuperagentRoutine({
      db,
      orgId: alice.activeOrg.id,
      ownerUserId: alice.user.id,
      botId: botData.bot.id,
      targetSessionId: botData.bot.dmSessionId,
      name: "Bot 口头巡检",
      prompt: "汇总今日告警",
      scheduleCron: "0 9 * * *",
      onRoutineCreated: (orgId, ownerUserId, def) => {
        cp.scheduler.registerRoutine(ownerUserId, def, orgId);
      }
    });
    const initBotDb = await db.query<{ webhook_enabled: boolean; webhook_secret_hash: string | null }>(
      "SELECT webhook_enabled, webhook_secret_hash FROM cc_routines WHERE id = $1",
      [botRoutine.id]
    );
    expect(initBotDb.rows[0]?.webhook_enabled).toBe(false);
    expect(initBotDb.rows[0]?.webhook_secret_hash).toBeNull();

    const botEnableHook = await cloudUpsert({
      ...botRoutine,
      webhookEnabled: true
    });
    expect(botEnableHook.webhookSecret).toMatch(/^whs_[0-9a-f]{48}$/);
    const botSecret1 = botEnableHook.webhookSecret!;

    const botDbAfterEnable = await db.query<{ webhook_enabled: boolean; webhook_secret_hash: string | null }>(
      "SELECT webhook_enabled, webhook_secret_hash FROM cc_routines WHERE id = $1",
      [botRoutine.id]
    );
    expect(botDbAfterEnable.rows[0]?.webhook_enabled).toBe(true);
    expect(botDbAfterEnable.rows[0]?.webhook_secret_hash).toBe(sha256Hex(botSecret1));

    // 无密钥与错密钥均返回 401；正确密钥返回 200
    expect((await fetch(`${baseUrl}/webhooks/${botRoutine.id}`, { method: "POST" })).status).toBe(401);
    expect(
      (await fetch(`${baseUrl}/webhooks/${botRoutine.id}`, {
        method: "POST",
        headers: { "x-webhook-secret": "invalid-bot-secret" }
      })).status
    ).toBe(401);
    expect(
      (await fetch(`${baseUrl}/webhooks/${botRoutine.id}`, {
        method: "POST",
        headers: { "x-webhook-secret": botSecret1 }
      })).status
    ).toBe(200);

    // 再次 upsert 修改提示词：保留原哈希且不重复返回明文
    const botUpdatePrompt = await cloudUpsert({
      ...botRoutine,
      webhookEnabled: true,
      prompt: "汇总今日告警（含延迟指标）"
    });
    expect(botUpdatePrompt.webhookSecret).toBeUndefined();
    expect(
      (await fetch(`${baseUrl}/webhooks/${botRoutine.id}`, {
        method: "POST",
        headers: { "x-webhook-secret": botSecret1 }
      })).status
    ).toBe(200);

    // 管理员轮换 Bot 例行任务密钥：旧密钥 401，新密钥 200，审计不泄露明文
    const botRotateRes = await fetch(`${baseUrl}/api/admin/routines/${botRoutine.id}/rotate-secret`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(botRotateRes.status).toBe(200);
    const { webhookSecret: botRotatedSecret } = (await botRotateRes.json()) as { webhookSecret: string };
    expect(botRotatedSecret).toMatch(/^whs_[0-9a-f]{48}$/);
    expect(botRotatedSecret).not.toBe(botSecret1);
    expect(
      (await fetch(`${baseUrl}/webhooks/${botRoutine.id}`, {
        method: "POST",
        headers: { "x-webhook-secret": botSecret1 }
      })).status
    ).toBe(401);
    expect(
      (await fetch(`${baseUrl}/webhooks/${botRoutine.id}`, {
        method: "POST",
        headers: { "x-webhook-secret": botRotatedSecret }
      })).status
    ).toBe(200);

    const botAuditRes = await fetch(`${baseUrl}/api/admin/audit-logs?action=routine.rotate_secret`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(JSON.stringify(await botAuditRes.json())).not.toContain(botRotatedSecret);

    // 3) 遗留脏数据 Fail-Closed 防护：即使库中出现 webhook_enabled=TRUE 且 webhook_secret_hash IS NULL，也一律 401
    await db.query(
      "UPDATE cc_routines SET webhook_enabled = TRUE, webhook_secret_hash = NULL WHERE id = $1 OR id = $2",
      ["rtn-cloud-431", botRoutine.id]
    );
    cp.scheduler.registerRoutine(alice.user.id, { ...botRoutine, webhookEnabled: true }, alice.activeOrg.id, null);

    for (const dirtyId of ["rtn-cloud-431", botRoutine.id]) {
      expect((await fetch(`${baseUrl}/webhooks/${dirtyId}`, { method: "POST" })).status).toBe(401);
      expect(
        (await fetch(`${baseUrl}/webhooks/${dirtyId}`, {
          method: "POST",
          headers: { "x-webhook-secret": "anything" }
        })).status
      ).toBe(401);
    }

    // 脏数据通过 routine.upsert 重新保存后自动补齐密钥并恢复可用
    const healedBot = await cloudUpsert({
      ...botRoutine,
      webhookEnabled: true
    });
    expect(healedBot.webhookSecret).toMatch(/^whs_[0-9a-f]{48}$/);
    expect(
      (await fetch(`${baseUrl}/webhooks/${botRoutine.id}`, {
        method: "POST",
        headers: { "x-webhook-secret": healedBot.webhookSecret! }
      })).status
    ).toBe(200);

    // 关闭 Bot 例行任务 Webhook 后清空哈希
    const botDisableHook = await cloudUpsert({
      ...botRoutine,
      webhookEnabled: false
    });
    expect(botDisableHook.webhookSecret).toBeUndefined();
    const botDbAfterOff = await db.query<{ webhook_secret_hash: string | null }>(
      "SELECT webhook_secret_hash FROM cc_routines WHERE id = $1",
      [botRoutine.id]
    );
    expect(botDbAfterOff.rows[0]?.webhook_secret_hash).toBeNull();
    expect((await fetch(`${baseUrl}/webhooks/${botRoutine.id}`, { method: "POST" })).status).toBe(403);
  }, 30_000);
});
