import http from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RoutineDefinition } from "@tracking-harness/protocol";
import {
  createPgliteDatabase,
  MAX_ONE_SHOT_TIMER_DELAY_MS,
  RoutineScheduler,
  runControlPlaneMigrations,
  RuntimeDataService,
  type ControlPlaneDatabase,
  type ISandboxLifecycleManager
} from "../index.js";
import type { AuditService } from "../services/audit-service.js";
import type { WorkspaceService } from "../services/workspace-service.js";
import { scheduleSuperagentRoutine } from "../superagent/sources/routine-source.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

/**
 * 一次性例行任务（one-shot / runAt）超长延迟（> INT32 上限）分段调度与真实到期触发回归测试 (#459)。
 * @author ding.shichen
 */

registerControlPlaneCleanup();

const DAY_MS = 86_400_000;

function createStubSandboxManager(serverUrl = "http://127.0.0.1:1"): ISandboxLifecycleManager {
  return {
    ensureSandbox: async (userId, workspaceId) => ({
      sandboxId: "stub-sbx",
      userId,
      workspaceId,
      status: "running",
      serverUrl,
      vncWsUrl: "ws://127.0.0.1:6080",
      createdAt: new Date().toISOString()
    }),
    stopSandbox: async () => true,
    listSandboxes: async () => [],
    getSandbox: async () => null,
    close: async () => {}
  };
}

function makeBotOneShotRoutine(id: string, runAtIso: string, enabled = true): RoutineDefinition {
  return {
    id,
    name: `One-Shot ${id}`,
    prompt: "执行超长延迟一次性任务",
    runAt: runAtIso,
    oneShot: true,
    botId: "bot_oneshot_459",
    targetSessionId: "sess_oneshot_459",
    workspaceId: "bot_rt_bot_oneshot_459",
    webhookEnabled: false,
    enabled,
    lastStatus: "idle"
  };
}

async function waitForRealMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe("apps/control-plane one-shot routine scheduler beyond INT32 limit (#459)", () => {
  it("does not fire early at 24.8-day INT32 clamp and triggers once at exact 40-day runAt", async () => {
    const baseMs = Date.parse("2026-01-01T00:00:00.000Z");
    const targetMs = baseMs + 40 * DAY_MS;
    const dueCalls: Array<{ routineId: string; firedAtMs: number }> = [];

    vi.useFakeTimers();
    try {
      vi.setSystemTime(baseMs);
      const scheduler = new RoutineScheduler(createStubSandboxManager(), {
        onBotRoutineDue: async (input) => {
          dueCalls.push({ routineId: input.routineId, firedAtMs: Date.now() });
          return { sessionId: input.targetSessionId, runId: `run_${dueCalls.length}` };
        }
      });

      try {
        expect(MAX_ONE_SHOT_TIMER_DELAY_MS).toBe(2_147_483_647);
        const routine = makeBotOneShotRoutine("rtn_40d_459", new Date(targetMs).toISOString());
        expect(scheduler.registerRoutine("usr_459", routine, "org_459")).toBe(true);
        expect(scheduler.hasScheduledJob("rtn_40d_459")).toBe(true);
        expect(scheduler.getNextRunAt("rtn_40d_459")?.getTime()).toBe(targetMs);

        // 推进到旧实现 32-bit timer 上限边界（约 24.85 天）：不得提前触发，且应续订剩余片段
        await vi.advanceTimersByTimeAsync(MAX_ONE_SHOT_TIMER_DELAY_MS);
        expect(dueCalls).toHaveLength(0);
        expect(scheduler.hasScheduledJob("rtn_40d_459")).toBe(true);
        expect(scheduler.getRoutine("rtn_40d_459")?.enabled).toBe(true);
        expect(scheduler.getNextRunAt("rtn_40d_459")?.getTime()).toBe(targetMs);

        // 推进到真实到期前 1ms：仍不得触发
        const remainingBeforeLastMs = targetMs - Date.now() - 1;
        expect(remainingBeforeLastMs).toBeGreaterThan(0);
        await vi.advanceTimersByTimeAsync(remainingBeforeLastMs);
        expect(dueCalls).toHaveLength(0);
        expect(scheduler.hasScheduledJob("rtn_40d_459")).toBe(true);

        // 跨越最后 1ms 到达真实 runAt：精确触发一次，随后停用并卸载定时器
        await vi.advanceTimersByTimeAsync(1);
        expect(dueCalls).toEqual([{ routineId: "rtn_40d_459", firedAtMs: targetMs }]);
        expect(scheduler.hasScheduledJob("rtn_40d_459")).toBe(false);
        expect(scheduler.getRoutine("rtn_40d_459")?.enabled).toBe(false);
        expect(scheduler.getNextRunAt("rtn_40d_459")).toBeNull();

        // 继续推进 60 天不会重复触发
        await vi.advanceTimersByTimeAsync(60 * DAY_MS);
        expect(dueCalls).toHaveLength(1);
      } finally {
        scheduler.stopAll();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles 90-day multi-segment rollover, cancellation, rescheduling, leadership failover, and drain", async () => {
    const baseMs = Date.parse("2026-02-01T00:00:00.000Z");

    vi.useFakeTimers();
    try {
      vi.setSystemTime(baseMs);

      // 1) 90 天跨 4 段续订、取消/禁用、动态改期
      const fired: string[] = [];
      const scheduler = new RoutineScheduler(createStubSandboxManager(), {
        onBotRoutineDue: async (input) => {
          fired.push(`${input.routineId}@${Date.now()}`);
          return { sessionId: input.targetSessionId, runId: `run_${fired.length}` };
        }
      });

      try {
        const target90d = baseMs + 90 * DAY_MS;
        const target40d = baseMs + 40 * DAY_MS;
        const target60d = baseMs + 60 * DAY_MS;

        scheduler.registerRoutine("usr_459", makeBotOneShotRoutine("rtn_90d", new Date(target90d).toISOString()), "org_459");
        scheduler.registerRoutine("usr_459", makeBotOneShotRoutine("rtn_cancel", new Date(target40d).toISOString()), "org_459");
        scheduler.registerRoutine("usr_459", makeBotOneShotRoutine("rtn_disable", new Date(target40d).toISOString()), "org_459");
        scheduler.registerRoutine("usr_459", makeBotOneShotRoutine("rtn_resched", new Date(target40d).toISOString()), "org_459");

        // 推进 25 天（跨过首段 INT32 上限）
        await vi.advanceTimersByTimeAsync(25 * DAY_MS);
        expect(fired).toEqual([]);

        // 中途取消、禁用与改期到 60 天后
        scheduler.removeRoutine("rtn_cancel");
        scheduler.registerRoutine(
          "usr_459",
          makeBotOneShotRoutine("rtn_disable", new Date(target40d).toISOString(), false),
          "org_459"
        );
        scheduler.registerRoutine(
          "usr_459",
          makeBotOneShotRoutine("rtn_resched", new Date(target60d).toISOString()),
          "org_459"
        );
        expect(scheduler.hasScheduledJob("rtn_cancel")).toBe(false);
        expect(scheduler.hasScheduledJob("rtn_disable")).toBe(false);
        expect(scheduler.hasScheduledJob("rtn_resched")).toBe(true);

        // 推进到第 40 天：被取消/禁用/改期的都不触发
        await vi.advanceTimersByTimeAsync(15 * DAY_MS);
        expect(fired).toEqual([]);

        // 推进到第 60 天：仅 rtn_resched 触发
        await vi.advanceTimersByTimeAsync(20 * DAY_MS);
        expect(fired).toEqual([`rtn_resched@${target60d}`]);

        // 推进到第 90 天前 1 秒：rtn_90d 仍未触发；再过 1 秒触发
        await vi.advanceTimersByTimeAsync(30 * DAY_MS - 1_000);
        expect(fired).toEqual([`rtn_resched@${target60d}`]);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(fired).toEqual([`rtn_resched@${target60d}`, `rtn_90d@${target90d}`]);
      } finally {
        scheduler.stopAll();
      }

      // 2) 主备切换：follower 期间经过第 1 段边界不得丢弃定时器，切为 leader 后到点应正常触发；到期时若仍为 follower 则不触发
      vi.setSystemTime(baseMs);
      let leader = false;
      const failoverFired: string[] = [];
      const failoverScheduler = new RoutineScheduler(createStubSandboxManager(), {
        onBotRoutineDue: async (input) => {
          failoverFired.push(input.routineId);
          return { sessionId: input.targetSessionId, runId: "run_fo" };
        }
      });
      vi.spyOn(failoverScheduler, "isLeader").mockImplementation(() => leader);

      try {
        const t40 = baseMs + 40 * DAY_MS;
        failoverScheduler.registerRoutine(
          "usr_459",
          makeBotOneShotRoutine("rtn_follower_promote", new Date(t40).toISOString()),
          "org_459"
        );
        // 首段续订期间为 follower，应继续保留并续订下一段定时器
        await vi.advanceTimersByTimeAsync(MAX_ONE_SHOT_TIMER_DELAY_MS);
        expect(failoverFired).toEqual([]);
        expect(failoverScheduler.hasScheduledJob("rtn_follower_promote")).toBe(true);

        // 升主后到达第 40 天，正常触发
        leader = true;
        await vi.advanceTimersByTimeAsync(t40 - Date.now());
        expect(failoverFired).toEqual(["rtn_follower_promote"]);

        // 到期时为 follower 的任务不应触发
        leader = false;
        const t80 = baseMs + 80 * DAY_MS;
        failoverScheduler.registerRoutine(
          "usr_459",
          makeBotOneShotRoutine("rtn_still_follower", new Date(t80).toISOString()),
          "org_459"
        );
        await vi.advanceTimersByTimeAsync(t80 - Date.now() + 1_000);
        expect(failoverFired).toEqual(["rtn_follower_promote"]);

        // beginDrain 后停止后续所有分段定时器
        leader = true;
        const t120 = baseMs + 120 * DAY_MS;
        failoverScheduler.registerRoutine(
          "usr_459",
          makeBotOneShotRoutine("rtn_drain", new Date(t120).toISOString()),
          "org_459"
        );
        await failoverScheduler.beginDrain();
        await vi.advanceTimersByTimeAsync(50 * DAY_MS);
        expect(failoverFired).toEqual(["rtn_follower_promote"]);
      } finally {
        failoverScheduler.stopAll();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  describe("PGlite persistence & bootstrapFromDb integration", () => {
    let db: ControlPlaneDatabase;

    beforeAll(async () => {
      db = await createPgliteDatabase();
      await runControlPlaneMigrations(db);
    }, 20_000);

    afterAll(async () => {
      await db?.close();
    });

    it("persists far-future runAt/delayMinutes via PGlite and triggers only after real due time on bootstrapFromDb", async () => {
      await db.query("DELETE FROM cc_routines");

    await db.query("INSERT INTO cc_organizations (id, name, slug) VALUES ($1, $2, $3)", [
      "org_os",
      "OneShot Org",
      "oneshot-org"
    ]);
    await db.query(
      "INSERT INTO cc_users (id, email, display_name, password_hash) VALUES ($1, $2, $3, $4)",
      ["usr_os", "oneshot@acme.test", "OneShot User", "hash"]
    );
    await db.query(
      "INSERT INTO cc_cloud_sessions (id, org_id, owner_user_id, kind, title) VALUES ($1, $2, $3, 'bot_dm', $4)",
      ["sess_os", "org_os", "usr_os", "Bot DM"]
    );
    await db.query(
      "INSERT INTO cc_bots (id, org_id, owner_user_id, dm_session_id, runtime_space_id, name, instructions, status) VALUES ($1, $2, $3, $4, $5, $6, $7, 'active')",
      ["bot_os", "org_os", "usr_os", "sess_os", "bot_rt_bot_os", "超长巡检 Bot", "执行延迟任务"]
    );

    await expect(
      scheduleSuperagentRoutine({
        db,
        orgId: "org_os",
        ownerUserId: "usr_os",
        botId: "bot_os",
        targetSessionId: "sess_os",
        name: "非法负延迟",
        prompt: "应拒绝",
        delayMinutes: 0
      })
    ).rejects.toThrow(/delay_minutes/);

    const createdAtMs = Date.now();
    const runAt40DaysIso = new Date(createdAtMs + 40 * DAY_MS).toISOString();
    const routine40d = await scheduleSuperagentRoutine({
      db,
      orgId: "org_os",
      ownerUserId: "usr_os",
      botId: "bot_os",
      targetSessionId: "sess_os",
      name: "40 天后复盘",
      prompt: "检查 40 天长期指标",
      runAt: runAt40DaysIso
    });
    // 30 天（43,200 分钟 > 24.8 天 INT32 上限）
    const routine30d = await scheduleSuperagentRoutine({
      db,
      orgId: "org_os",
      ownerUserId: "usr_os",
      botId: "bot_os",
      targetSessionId: "sess_os",
      name: "30 天后回访",
      prompt: "检查 30 天回访状态",
      delayMinutes: 43_200
    });

    const target40Ms = Date.parse(routine40d.runAt!);
    const target30Ms = Date.parse(routine30d.runAt!);
    expect(target40Ms - createdAtMs).toBeGreaterThan(MAX_ONE_SHOT_TIMER_DELAY_MS);
    expect(target30Ms - createdAtMs).toBeGreaterThan(MAX_ONE_SHOT_TIMER_DELAY_MS);

    let virtualNow = createdAtMs;
    const triggeredIds: string[] = [];
    const scheduler = new RoutineScheduler(createStubSandboxManager(), {
      db,
      now: () => virtualNow,
      maxTimerDelayMs: 25,
      onBotRoutineDue: async (input) => {
        triggeredIds.push(input.routineId);
        await db.query(
          `UPDATE cc_routines
           SET last_run_at = NOW(),
               enabled = CASE WHEN one_shot THEN FALSE ELSE enabled END,
               updated_at = NOW()
           WHERE id = $1`,
          [input.routineId]
        );
        return { sessionId: input.targetSessionId, runId: `run_${triggeredIds.length}` };
      }
    });
    cleanups.push(async () => {
      scheduler.stopAll();
    });

    await scheduler.bootstrapFromDb();
    expect(scheduler.hasScheduledJob(routine30d.id)).toBe(true);
    expect(scheduler.hasScheduledJob(routine40d.id)).toBe(true);

    // 越过 25 天边界并经历多轮 25ms 分段：均不得提前触发
    virtualNow = createdAtMs + 25 * DAY_MS;
    await waitForRealMs(120);
    expect(triggeredIds).toEqual([]);
    expect(scheduler.hasScheduledJob(routine30d.id)).toBe(true);
    expect(scheduler.hasScheduledJob(routine40d.id)).toBe(true);

    const rowsAt25d = await db.query<{ id: string; enabled: boolean }>(
      "SELECT id, enabled FROM cc_routines WHERE id = ANY($1::text[])",
      [[routine30d.id, routine40d.id]]
    );
    expect(rowsAt25d.rows.every((row) => row.enabled)).toBe(true);

    // 推进到第 30 天 + 1 秒：仅 30 天任务触发并停用，40 天任务仍保持启用等待
    virtualNow = target30Ms + 1_000;
    await vi.waitFor(
      async () => {
        expect(triggeredIds).toEqual([routine30d.id]);
        expect(scheduler.hasScheduledJob(routine30d.id)).toBe(false);
        expect(scheduler.getRoutine(routine30d.id)?.enabled).toBe(false);
        expect(scheduler.hasScheduledJob(routine40d.id)).toBe(true);
        const row30After = await db.query<{ enabled: boolean }>(
          "SELECT enabled FROM cc_routines WHERE id = $1",
          [routine30d.id]
        );
        expect(row30After.rows[0]?.enabled).toBe(false);
      },
      { timeout: 5_000, interval: 20 }
    );

    const row40Before = await db.query<{ enabled: boolean }>(
      "SELECT enabled FROM cc_routines WHERE id = $1",
      [routine40d.id]
    );
    expect(row40Before.rows[0]?.enabled).toBe(true);

    // 推进到第 40 天 + 1 秒：40 天任务触发一次并停用；再等 120ms 二者均不重复触发
    virtualNow = target40Ms + 1_000;
    await vi.waitFor(
      async () => {
        expect(triggeredIds).toEqual([routine30d.id, routine40d.id]);
        expect(scheduler.hasScheduledJob(routine40d.id)).toBe(false);
        expect(scheduler.getRoutine(routine40d.id)?.enabled).toBe(false);
        const row40After = await db.query<{ enabled: boolean }>(
          "SELECT enabled FROM cc_routines WHERE id = $1",
          [routine40d.id]
        );
        expect(row40After.rows[0]?.enabled).toBe(false);
      },
      { timeout: 5_000, interval: 20 }
    );

    await waitForRealMs(120);
    expect(triggeredIds).toEqual([routine30d.id, routine40d.id]);
  }, 20_000);

    it("persists cloud non-bot one-shot routines, disables on real fire, and cleans oneShotTimers in syncWorkspaceRoutines", async () => {
      await db.query("DELETE FROM cc_routines");

    await db.query("INSERT INTO cc_organizations (id, name, slug) VALUES ($1, $2, $3)", [
      "org_cloud_os",
      "Cloud OneShot Org",
      "cloud-oneshot-org"
    ]);
    await db.query(
      "INSERT INTO cc_users (id, email, display_name, password_hash) VALUES ($1, $2, $3, $4)",
      ["usr_cloud_os", "cloud@acme.test", "Cloud User", "hash"]
    );

    const rpcTriggers: Array<{ id: string; trigger: string }> = [];
    let sandboxRoutines: RoutineDefinition[] = [];
    const stubSandboxServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: string;
          method?: string;
          params?: { id?: string; trigger?: string };
        };
        if (body.method === "routine.list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: sandboxRoutines }));
          return;
        }
        if (body.method === "routine.trigger") {
          rpcTriggers.push({
            id: body.params?.id ?? "",
            trigger: body.params?.trigger ?? ""
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { sessionId: "sess_cloud_os", runId: `run_${rpcTriggers.length}` }
            })
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => stubSandboxServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = stubSandboxServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind stub sandbox RPC server");
    }
    cleanups.push(async () => {
      await new Promise<void>((resolve) => stubSandboxServer.close(() => resolve()));
    });

    const baseMs = Date.now();
    const runAt40DaysIso = new Date(baseMs + 40 * DAY_MS).toISOString();
    const cloudOneShot: RoutineDefinition = {
      id: "rtn_cloud_40d",
      name: "云端 40 天任务",
      prompt: "云端空间到期检查",
      runAt: runAt40DaysIso,
      oneShot: true,
      webhookEnabled: false,
      enabled: true,
      workspaceId: "rtn_org_cloud_os_usr_cloud_os",
      lastStatus: "idle"
    };

    const runtimeData = new RuntimeDataService(
      db,
      {} as WorkspaceService,
      {} as AuditService
    );
    await runtimeData.syncCloudRoutinesToDb(
      "org_cloud_os",
      "rtn_org_cloud_os_usr_cloud_os",
      "usr_cloud_os",
      [cloudOneShot]
    );

    const listedFallback = await runtimeData.listCloudRoutinesForUser("org_cloud_os", "usr_cloud_os");
    expect(listedFallback).toHaveLength(1);
    expect(listedFallback[0]?.oneShot).toBe(true);
    expect(Date.parse(listedFallback[0]!.runAt!)).toBe(Date.parse(runAt40DaysIso));

    let virtualNow = baseMs;
    const scheduler = new RoutineScheduler(
      createStubSandboxManager(`http://127.0.0.1:${addr.port}`),
      {
        db,
        now: () => virtualNow,
        maxTimerDelayMs: 25
      }
    );
    cleanups.push(async () => {
      scheduler.stopAll();
    });

    await scheduler.bootstrapFromDb();
    expect(scheduler.hasScheduledJob("rtn_cloud_40d")).toBe(true);

    // 越过 25 天：不触发
    virtualNow = baseMs + 25 * DAY_MS;
    await waitForRealMs(120);
    expect(rpcTriggers).toEqual([]);
    expect(scheduler.hasScheduledJob("rtn_cloud_40d")).toBe(true);

    // 到第 40 天：触发一次，内存与 DB 状态停用
    virtualNow = baseMs + 40 * DAY_MS + 1_000;
    await vi.waitFor(
      async () => {
        expect(rpcTriggers).toEqual([{ id: "rtn_cloud_40d", trigger: "cron" }]);
        expect(scheduler.hasScheduledJob("rtn_cloud_40d")).toBe(false);
        expect(scheduler.getRoutine("rtn_cloud_40d")?.enabled).toBe(false);
        const dbCloudRow = await db.query<{ enabled: boolean; one_shot: boolean }>(
          "SELECT enabled, one_shot FROM cc_routines WHERE id = $1",
          ["rtn_cloud_40d"]
        );
        expect(dbCloudRow.rows[0]?.one_shot).toBe(true);
        expect(dbCloudRow.rows[0]?.enabled).toBe(false);
      },
      { timeout: 5_000, interval: 20 }
    );

    // 验证 syncWorkspaceRoutines 在移除旧 one-shot 任务时会清理其定时器，不残留幽灵触发
    virtualNow = baseMs;
    sandboxRoutines = [
      {
        ...cloudOneShot,
        id: "rtn_sync_orphan",
        runAt: new Date(baseMs + 5_000).toISOString()
      }
    ];
    await scheduler.syncWorkspaceRoutines("org_cloud_os", "rtn_org_cloud_os_usr_cloud_os", "usr_cloud_os");
    expect(scheduler.hasScheduledJob("rtn_sync_orphan")).toBe(true);

    sandboxRoutines = [];
    await scheduler.syncWorkspaceRoutines("org_cloud_os", "rtn_org_cloud_os_usr_cloud_os", "usr_cloud_os");
    expect(scheduler.hasScheduledJob("rtn_sync_orphan")).toBe(false);

    virtualNow = baseMs + 10_000;
    await waitForRealMs(120);
    expect(rpcTriggers).toEqual([{ id: "rtn_cloud_40d", trigger: "cron" }]);
    }, 20_000);
  });
});
