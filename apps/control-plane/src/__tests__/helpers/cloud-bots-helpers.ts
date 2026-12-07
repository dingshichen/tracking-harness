import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect } from "vitest";
import type { AuthTokensResponse, ControlProviderSummary, OrganizationSummary } from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  createPgliteDatabase,
  LocalProcessSandboxLifecycleManager,
  runControlPlaneMigrations
} from "../../index.js";

/**
 * Super-agent 云端 Bot 引擎全链路集成测试：
 * 覆盖静态 DDL 守卫、Router/Worker 模型分层、Bot 目录/头像/分享/并发私聊幂等、
 * Router 直答与多 Worker 并行、话题快路径与 handback、群聊门控与 P0 权限/状态隔离、
 * Attention 卡片闭环、异步后台任务、文件/产物产出与附件真实落盘、
 * 并发原子发号、WS subscribed 确认帧、停止/例行任务调度与重启恢复。
 * @author ding.shichen
 */

const cleanups: Array<() => Promise<void>> = [];

export function registerCloudBotCleanup(): void {
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  }, 25_000);
}

export async function rpcCall<T>(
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

export async function waitForCondition<T>(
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

export async function setupSuperagentCluster(options?: {
  botDecisionReminderAfterMs?: number;
  githubConnection?: {
    clientId?: string;
    clientSecret?: string;
    authorizeUrl?: string;
    tokenUrl?: string;
    apiBaseUrl?: string;
    mcpUrl?: string;
    gitBaseUrl?: string;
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

export const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
