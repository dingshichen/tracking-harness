import http from "node:http";
import net from "node:net";
import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

async function getFreeTcpPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}
import {
  BrowserSlotAgent,
  PlaywrightBrowserSlotLauncher,
  type BrowserSlotProcessController
} from "@tracking-harness/browser-slot-agent";
import { RemoteCdpBrowserDriver } from "@tracking-harness/driver-sandbox";
import { createControlPlaneServer } from "../server.js";
import { DockerSandboxLifecycleManager } from "../sandbox-manager.js";
import {
  assertSafeBrowserTargetUrl,
  assertSafeBrowserTargetUrlWithDns,
  DockerBrowserPoolManager,
  RemoteSlotAgentBrowserPoolManager
} from "../services/browser-pool-manager.js";
import { signSuperagentCallbackToken } from "../superagent/types.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";
import { MockBrowserPoolManager } from "./helpers/mock-browser-pool-manager.js";

registerControlPlaneCleanup();

function createNoopProcessController(): BrowserSlotProcessController {
  let xvfb = false;
  let vnc = false;
  return {
    isXvfbRunning: () => xvfb,
    isVncRunning: () => vnc,
    ensureXvfb: async () => {
      xvfb = true;
    },
    startVnc: async () => {
      vnc = true;
    },
    stopVnc: async () => {
      vnc = false;
    },
    stopAll: async () => {
      vnc = false;
      xvfb = false;
    }
  };
}

describe("Browser Pool, SSRF guard, tenant isolation, concurrency & real Chromium E2E", () => {
  it("blocks private, loopback, metadata, compressed IPv4-mapped IPv6, DNS-rebinding & internal host URLs", async () => {
    expect(() => assertSafeBrowserTargetUrl("http://127.0.0.1:17721/api/admin/overview")).toThrow();
    expect(() => assertSafeBrowserTargetUrl("http://localhost:5432")).toThrow();
    expect(() => assertSafeBrowserTargetUrl("http://169.254.169.254/latest/meta-data/")).toThrow();
    expect(() => assertSafeBrowserTargetUrl("http://10.0.0.5/internal")).toThrow();
    expect(() => assertSafeBrowserTargetUrl("http://172.18.0.2:14310")).toThrow();
    expect(() => assertSafeBrowserTargetUrl("http://192.168.1.10")).toThrow();
    expect(() => assertSafeBrowserTargetUrl("http://[::ffff:127.0.0.1]/admin")).toThrow();
    expect(() => assertSafeBrowserTargetUrl("http://[::ffff:7f00:1]/admin")).toThrow();
    expect(() => assertSafeBrowserTargetUrl("http://[::ffff:a9fe:a9fe]/latest")).toThrow();
    expect(() => assertSafeBrowserTargetUrl("http://th-postgres:5432")).toThrow();
    expect(() => assertSafeBrowserTargetUrl("http://control-plane:17721")).toThrow();
    expect(() => assertSafeBrowserTargetUrl("http://th-sandbox-abc:14310")).toThrow();
    expect(() => assertSafeBrowserTargetUrl("http://th-browser-slot_1:14320")).toThrow();
    expect(() => assertSafeBrowserTargetUrl("file:///etc/passwd")).toThrow();
    expect(assertSafeBrowserTargetUrl("https://example.com/login")).toBe("https://example.com/login");
    expect(
      assertSafeBrowserTargetUrl("http://internal-staging.local/app", ["internal-staging.local"])
    ).toBe("http://internal-staging.local/app");

    await expect(
      assertSafeBrowserTargetUrlWithDns("https://rebind.example/page", undefined, async () => [
        { address: "10.0.0.8", family: 4 }
      ])
    ).rejects.toThrow(/受保护的内网或元数据/);
  });

  it("defaults browser pool to disabled when not explicitly enabled in non-docker mode", async () => {
    const cp = await createControlPlaneServer({
      jwtSecret: "browser-pool-default-disabled-32chars!",
      encryptionKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      autoSyncModelCatalog: false,
      autoSandboxUpgradeLoop: false,
      autoSandboxIdleReapLoop: false
    });
    cleanups.push(() => cp.close());
    expect(cp.browserPoolService.enabled).toBe(false);
    expect(cp.browserPoolService.manager.mode).toBe("disabled");
  }, 20_000);

  it("isolates Docker browser slots to th_browser_egress (P0-1) and migrates sandbox volume ownership to 10001 before start (P0-3)", async () => {
    // 1. 验证 DockerBrowserPoolManager 槽位仅挂载 th_browser_egress（禁止挂 th_sandbox_internal），并规范化 IP 模式地址
    const createdSlotConfigs: Array<Record<string, unknown>> = [];
    const fakeSlotDocker = {
      listContainers: vi.fn(async () => []),
      createContainer: vi.fn(async (cfg: Record<string, unknown>) => {
        createdSlotConfigs.push(cfg);
        return {
          id: "cid_slot_1",
          start: vi.fn(async () => {}),
          inspect: vi.fn(async () => ({
            Id: "cid_slot_1",
            Name: `/${String(cfg.name)}`,
            Image: "sha256:slotv1",
            Created: new Date().toISOString(),
            Config: { Image: String(cfg.Image), Env: cfg.Env, Labels: cfg.Labels },
            NetworkSettings: {
              Networks: { th_browser_egress: { IPAddress: "172.28.0.12" } }
            }
          })),
          remove: vi.fn(async () => {})
        };
      })
    };
    const fakeSlotFetch = vi.fn(async (input: string | URL | Request) => {
      const u = String(input);
      if (u.endsWith("/internal/health")) {
        return new Response(JSON.stringify({ ok: true, status: "idle" }), { status: 200 });
      }
      if (u.endsWith("/internal/session/open")) {
        return new Response(
          JSON.stringify({
            leaseId: "blease_docker_1",
            cdpWsUrl: "ws://th-browser-slot_1:14320/internal/cdp/blease_docker_1",
            status: "leased"
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const poolMgr = new DockerBrowserPoolManager({
      fetchImpl: fakeSlotFetch as unknown as typeof fetch
    });
    (poolMgr as unknown as { docker: unknown }).docker = fakeSlotDocker;
    const allocated = await poolMgr.allocateSlot(5);
    expect(createdSlotConfigs).toHaveLength(1);
    const slotHostCfg = createdSlotConfigs[0]!.HostConfig as Record<string, unknown>;
    expect(slotHostCfg.NetworkMode).toBe("th_browser_egress");
    expect(slotHostCfg.CapDrop).toEqual(["ALL"]);
    expect(slotHostCfg.SecurityOpt).toEqual(["no-new-privileges:true"]);
    const opened = await poolMgr.openSession(allocated, { leaseId: "blease_docker_1" });
    expect(opened.cdpWsUrl).toBe("ws://172.28.0.12:14320/internal/cdp/blease_docker_1");

    // 2. 验证 DockerSandboxLifecycleManager 启动前自动执行 10001:10001 卷属主迁移 helper，且 listSandboxes 过滤掉浏览器槽位与 chown helper 容器（P1-4）
    const createdSandboxConfigs: Array<Record<string, unknown>> = [];
    const fakeSbDocker = {
      listContainers: vi.fn(async (opts?: { filters?: { label?: string[] } }) => {
        if (opts?.filters?.label?.includes("th.managed=true")) {
          return [
            {
              Id: "cid_ws_real",
              Names: ["/th-sandbox-ws_real"],
              Image: "tracking-harness/sandbox:latest",
              ImageID: "sha256:sbv2",
              State: "running",
              Created: Math.floor(Date.now() / 1000),
              Labels: {
                "th.managed": "true",
                "th.workspaceId": "ws_real",
                "th.userId": "usr_1"
              },
              NetworkSettings: { Networks: { th_sandbox_internal: { IPAddress: "172.20.0.10" } } }
            },
            {
              Id: "cid_browser_slot",
              Names: ["/th-browser-slot_99"],
              Image: "tracking-harness/browser-slot:latest",
              State: "running",
              Created: Math.floor(Date.now() / 1000),
              Labels: { "th.managed": "true", "th.browserSlot": "true", "th.slotId": "slot_99" },
              NetworkSettings: { Networks: {} }
            },
            {
              Id: "cid_chown_helper",
              Names: ["/th-chown-ws_real-abc"],
              Image: "tracking-harness/sandbox:latest",
              State: "running",
              Created: Math.floor(Date.now() / 1000),
              Labels: { "th.managed": "true", "th.helper": "volume-chown" },
              NetworkSettings: { Networks: {} }
            }
          ];
        }
        return [];
      }),
      getImage: vi.fn(() => ({ inspect: vi.fn(async () => ({ Id: "sha256:sbv2" })) })),
      createContainer: vi.fn(async (cfg: Record<string, unknown>) => {
        createdSandboxConfigs.push(cfg);
        return {
          id: `cid_${createdSandboxConfigs.length}`,
          start: vi.fn(async () => {}),
          wait: vi.fn(async () => ({ StatusCode: 0 })),
          inspect: vi.fn(async () => ({
            Id: `cid_${createdSandboxConfigs.length}`,
            Name: `/${String(cfg.name)}`,
            Image: "sha256:sbv2",
            Created: new Date().toISOString(),
            Config: { Image: String(cfg.Image), Env: cfg.Env, Labels: cfg.Labels },
            NetworkSettings: {
              Networks: { th_sandbox_internal: { IPAddress: "172.20.0.9" } }
            }
          })),
          remove: vi.fn(async () => {})
        };
      })
    };
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("172.20.0.9:14310/health")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return origFetch(input, init);
    }) as typeof fetch;
    try {
      const sbMgr = new DockerSandboxLifecycleManager({
        browserPoolControlUrl: "http://control-plane:17721"
      });
      (sbMgr as unknown as { docker: unknown }).docker = fakeSbDocker;
      await sbMgr.ensureSandbox("usr_1", "ws_upgrade_test", {
        enableDesktop: false,
        internalToken: "tok_sb"
      });
      const listed = await sbMgr.listSandboxes();
      expect(listed.map((s) => s.workspaceId)).toEqual(["ws_real"]);
    } finally {
      globalThis.fetch = origFetch;
    }

    expect(createdSandboxConfigs).toHaveLength(2);
    // 第 1 个容器是卷属主迁移 helper（无网络、以 0:0 执行幂等 chown 10001:10001 后销毁）
    expect(createdSandboxConfigs[0]!.User).toBe("0:0");
    const chownHostCfg = createdSandboxConfigs[0]!.HostConfig as Record<string, unknown>;
    expect(chownHostCfg.NetworkMode).toBe("none");
    expect(chownHostCfg.CapDrop).toEqual(["ALL"]);
    expect(chownHostCfg.CapAdd).toEqual(["CHOWN", "FOWNER", "DAC_OVERRIDE"]);
    expect(chownHostCfg.SecurityOpt).toEqual(["no-new-privileges:true"]);
    const chownCmd = String((createdSandboxConfigs[0]!.Cmd as string[])[0]);
    expect(chownCmd).toContain("find /workspace /data ! -user 10001");
    expect(chownCmd).toContain("chown -hR 10001:10001");
    // 第 2 个容器是运行态沙箱（2GB 内存 + no-new-privileges，且 BROWSER_POOL_ENABLED 默认未开启时不强开 remote_pool）
    const mainHostCfg = createdSandboxConfigs[1]!.HostConfig as Record<string, unknown>;
    expect(mainHostCfg.Memory).toBe(2 * 1024 * 1024 * 1024);
    expect(mainHostCfg.SecurityOpt).toEqual(["no-new-privileges:true"]);
    expect(createdSandboxConfigs[1]!.Env as string[]).not.toContain("SANDBOX_BROWSER_MODE=remote_pool");
    expect(createdSandboxConfigs[1]!.Env as string[]).toContain("SANDBOX_BROWSER_MODE=disabled");
  }, 20_000);

  it("enforces tenant isolation (P0-4), atomic concurrency/quotas (P1-1/2), hard takeover timeout (P1-5), IDOR defense (P1-6), private takeover screenshot (P1-12) and LWW/aborted profile protection", async () => {
    const encryptionKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const mockPool = new MockBrowserPoolManager();
    const cp = await createControlPlaneServer({
      jwtSecret: "browser-pool-test-jwt-secret-32chars!",
      encryptionKey,
      browserPoolManager: mockPool,
      browserPoolEnabled: true,
      autoSyncModelCatalog: false,
      autoSandboxUpgradeLoop: false,
      autoSandboxIdleReapLoop: false
    });
    cleanups.push(() => cp.close());

    // 预热一个空闲槽位（验证普通 org_admin 不可见且不可销毁暖池槽位）
    await mockPool.ensureWarmPool(1, 10);
    const warmIdleSlotId = [...mockPool.slots.keys()][0]!;

    // 1. 初始化 Org A（首个用户是 platform_admin），再创建普通 org_admin（orgAdminA）、发起人 Alice、旁观者 Bob、审计员
    const boot = await cp.app.inject({
      method: "POST",
      url: "/api/auth/bootstrap",
      payload: {
        orgName: "Org A",
        email: "platform@bp.test",
        displayName: "平台管理员",
        password: "Password123!"
      }
    });
    expect(boot.statusCode).toBe(201);
    const platformTokens = boot.json() as {
      accessToken: string;
      activeOrg: { id: string; maxBrowserSlots: number };
    };
    expect(platformTokens.activeOrg.maxBrowserSlots).toBe(5);

    const createUser = async (
      token: string,
      email: string,
      displayName: string,
      role: "org_admin" | "member" | "auditor"
    ) => {
      const res = await cp.app.inject({
        method: "POST",
        url: "/api/admin/users",
        headers: { Authorization: `Bearer ${token}` },
        payload: { email, displayName, password: "Password123!", orgRole: role }
      });
      expect([200, 201]).toContain(res.statusCode);
      const login = await cp.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email, password: "Password123!" }
      });
      expect(login.statusCode).toBe(200);
      return login.json() as { accessToken: string; user: { id: string } };
    };

    const orgAdminA = await createUser(platformTokens.accessToken, "orgadmin-a@bp.test", "组织A管理员", "org_admin");
    const alice = await createUser(platformTokens.accessToken, "alice@bp.test", "Alice", "member");
    const bob = await createUser(platformTokens.accessToken, "bob@bp.test", "Bob", "member");
    const auditor = await createUser(platformTokens.accessToken, "auditor@bp.test", "审计员", "auditor");

    // 创建第二个独立组织 Org B 与组织 B 管理员（用于验证 P0-4 跨租户防破坏）
    const orgBId = "org_b_isolated";
    await cp.db.query(
      `INSERT INTO cc_organizations (id, name, slug, max_browser_slots)
       VALUES ($1, 'Org B', 'org-b', 5)`,
      [orgBId]
    );
    const orgAdminBSeed = await createUser(
      platformTokens.accessToken,
      "orgadmin-b@bp.test",
      "组织B管理员",
      "org_admin"
    );
    await cp.db.query("DELETE FROM cc_org_memberships WHERE user_id = $1", [orgAdminBSeed.user.id]);
    await cp.db.query(
      `INSERT INTO cc_org_memberships (id, org_id, user_id, role)
       VALUES ($1, $2, $3, 'org_admin')`,
      ["mem_org_b_admin", orgBId, orgAdminBSeed.user.id]
    );
    const orgAdminBLogin = await cp.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "orgadmin-b@bp.test", password: "Password123!" }
    });
    expect(orgAdminBLogin.statusCode).toBe(200);
    const orgAdminB = orgAdminBLogin.json() as { accessToken: string };

    // P0-4：普通 org_admin 不能看到也不允许销毁空闲暖池槽位
    const orgAPoolBefore = await cp.app.inject({
      method: "GET",
      url: "/api/admin/browser-pool",
      headers: { Authorization: `Bearer ${orgAdminA.accessToken}` }
    });
    expect(orgAPoolBefore.statusCode).toBe(200);
    expect((orgAPoolBefore.json() as { slots: unknown[] }).slots).toHaveLength(0);

    const destroyIdleByOrgAdmin = await cp.app.inject({
      method: "POST",
      url: `/api/admin/browser-pool/slots/${warmIdleSlotId}/release`,
      headers: { Authorization: `Bearer ${orgAdminA.accessToken}` }
    });
    expect(destroyIdleByOrgAdmin.statusCode).toBe(403);
    expect(mockPool.slots.has(warmIdleSlotId)).toBe(true);

    // 2. maxBrowserSlots 仅限 platform_admin 可调高：org_admin 调高被 403 拒绝，调低允许；随后并发 5 次 acquireLease 精确放行 2 个不同槽位 + 拦截 3 个 429
    const orgRaiseDenied = await cp.app.inject({
      method: "PATCH",
      url: "/api/admin/organization",
      headers: { Authorization: `Bearer ${orgAdminA.accessToken}` },
      payload: { maxBrowserSlots: 10 }
    });
    expect(orgRaiseDenied.statusCode).toBe(403);

    const orgPatch = await cp.app.inject({
      method: "PATCH",
      url: "/api/admin/organization",
      headers: { Authorization: `Bearer ${orgAdminA.accessToken}` },
      payload: {
        maxBrowserSlots: 2,
        browserLeaseIdleTimeoutSec: 180,
        browserTakeoverTimeoutSec: 420
      }
    });
    expect(orgPatch.statusCode).toBe(200);

    // platform_admin 可以调高并再调回 2
    const platformRaiseOk = await cp.app.inject({
      method: "PATCH",
      url: "/api/admin/organization",
      headers: { Authorization: `Bearer ${platformTokens.accessToken}` },
      payload: { maxBrowserSlots: 8 }
    });
    expect(platformRaiseOk.statusCode).toBe(200);
    const platformLowerBack = await cp.app.inject({
      method: "PATCH",
      url: "/api/admin/organization",
      headers: { Authorization: `Bearer ${platformTokens.accessToken}` },
      payload: { maxBrowserSlots: 2 }
    });
    expect(platformLowerBack.statusCode).toBe(200);

    // Alice 创建 Bot 与 5 条工单（其中 tkt_bp_1 模拟群聊成员 Bob 触发 Alice 的 Bot，验证选项 B 群聊凭据隔离）
    const createBotRes = await cp.app.inject({
      method: "POST",
      url: "/rpc",
      headers: { Authorization: `Bearer ${alice.accessToken}` },
      payload: {
        jsonrpc: "2.0",
        id: "1",
        method: "bot.create",
        params: { name: "视觉巡检助手", instructions: "检查站点界面" }
      }
    });
    const createdBot = (createBotRes.json() as { result: { bot: { id: string }; session: { id: string } } }).result;
    const botId = createdBot.bot.id;
    const dmSessionId = createdBot.session.id;
    const botRow = await cp.superagentOrchestrator.botDirectory.getBotRow(botId);
    const repo = (cp.superagentOrchestrator as unknown as { getRepo: (id: string) => any }).getRepo(botId);

    for (const tktId of ["tkt_bp_1", "tkt_bp_2", "tkt_bp_3", "tkt_bp_4", "tkt_bp_5"]) {
      await repo.tickets.save({
        id: tktId,
        title: `检查看板 ${tktId}`,
        decisionId: `dec_${tktId}`,
        mandate: {
          scope: "检查看板",
          actor:
            tktId === "tkt_bp_1"
              ? { source: "chat", id: bob.user.id, name: "Bob" }
              : { source: "chat", id: alice.user.id, name: "Alice" }
        },
        channels: [{ kind: "chat", address: { sessionId: dmSessionId } }],
        assignments: [],
        inputs: [],
        undelivered: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        origin: { triggerId: `trg_${tktId}`, triggerIds: [`trg_${tktId}`] }
      });
    }

    const cbToken = signSuperagentCallbackToken(
      cp.superagentOrchestrator.callbackSecret,
      botId,
      botRow!.runtime_space_id
    );

    // 伪造不存在的 ticketId 申请租约应被 403 拒绝（P2-9）
    const spoofedTicketAcq = await cp.app.inject({
      method: "POST",
      url: "/internal/browser/leases/acquire",
      headers: { "x-superagent-callback-token": cbToken },
      payload: {
        scopeKind: "bot",
        scopeId: botId,
        ticketId: "tkt_non_existent",
        sessionId: dmSessionId
      }
    });
    expect(spoofedTicketAcq.statusCode).toBe(403);

    const burst = await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        cp.app.inject({
          method: "POST",
          url: "/internal/browser/leases/acquire",
          headers: { "x-superagent-callback-token": cbToken },
          payload: {
            scopeKind: "bot",
            scopeId: botId,
            ticketId: i === 1 ? "tkt_bp_1" : `tkt_bp_${i}`,
            sessionId: dmSessionId
          }
        })
      )
    );
    const succeeded = burst.filter((r) => r.statusCode === 200);
    const rejected = burst.filter((r) => r.statusCode === 429);
    expect(succeeded).toHaveLength(2);
    expect(rejected).toHaveLength(3);

    const leaseA = succeeded[0]!.json() as { leaseId: string; slotId: string; cdpWsUrl: string };
    const leaseB = succeeded[1]!.json() as { leaseId: string; slotId: string };
    // 两个并发成功租约必须拿到互不相同的槽位
    expect(leaseA.slotId).not.toBe(leaseB.slotId);

    // 确保 lease1 对应 tkt_bp_1
    await cp.db.query("UPDATE cc_browser_leases SET ticket_id = 'tkt_bp_1' WHERE lease_id = $1", [
      leaseA.leaseId
    ]);
    await cp.db.query("UPDATE cc_browser_leases SET ticket_id = 'tkt_bp_2' WHERE lease_id = $1", [
      leaseB.leaseId
    ]);

    // P0-4：Org B 管理员绝不能看到或销毁 Org A 正在使用的槽位！
    const orgBPool = await cp.app.inject({
      method: "GET",
      url: "/api/admin/browser-pool",
      headers: { Authorization: `Bearer ${orgAdminB.accessToken}` }
    });
    expect(orgBPool.statusCode).toBe(200);
    expect((orgBPool.json() as { slots: unknown[] }).slots).toHaveLength(0);

    const crossTenantDestroy = await cp.app.inject({
      method: "POST",
      url: `/api/admin/browser-pool/slots/${leaseA.slotId}/release`,
      headers: { Authorization: `Bearer ${orgAdminB.accessToken}` }
    });
    expect(crossTenantDestroy.statusCode).toBe(403);
    expect(mockPool.slots.has(leaseA.slotId)).toBe(true);

    // 3. 开启人工接管 + P1-5 校验心跳不顺延 takeover 绝对超时
    const openTk = await cp.app.inject({
      method: "POST",
      url: `/internal/browser/leases/${leaseA.leaseId}/takeover/open`,
      headers: { "x-superagent-callback-token": cbToken },
      payload: { reason: "login", url: "https://example.com/qr-login" }
    });
    expect(openTk.statusCode).toBe(200);
    const deadlineBefore = (openTk.json() as { expiresAt: string }).expiresAt;

    const hbTk = await cp.app.inject({
      method: "POST",
      url: `/internal/browser/leases/${leaseA.leaseId}/heartbeat`,
      headers: { "x-superagent-callback-token": cbToken },
      payload: { inTakeover: true }
    });
    expect(hbTk.statusCode).toBe(200);
    expect(Date.parse((hbTk.json() as { expiresAt: string }).expiresAt)).toBeLessThanOrEqual(
      Date.parse(deadlineBefore) + 1000
    );

    // 4. P1-12 接管截图隐私：sa_browser_takeover 不向聊天事件流写入明文 screenshotBase64
    const cbRes = await cp.app.inject({
      method: "POST",
      url: `/internal/superagent/${botId}/tool`,
      headers: { "x-superagent-callback-token": cbToken },
      payload: {
        role: "worker",
        ticketId: "tkt_bp_1",
        tool: "sa_browser_takeover",
        args: {
          leaseId: leaseA.leaseId,
          reason: "login",
          url: "https://example.com/qr-login",
          message: "检测到扫码登录页面，请接管浏览器扫码。",
          screenshotBase64: "U0VDUkVUX1FSX0lNQUdF"
        }
      }
    });
    expect(cbRes.statusCode).toBe(200);

    const events = await cp.superagentOrchestrator.eventStore.readAfter(dmSessionId, 0);
    const attentionEv = events.find(
      (e) => e.event.type === "bot.attention.requested" && e.event.attention.kind === "browser_takeover"
    );
    expect(attentionEv).toBeTruthy();
    if (attentionEv?.event.type === "bot.attention.requested") {
      expect(attentionEv.event.attention.takeover?.screenshotBase64).toBeUndefined();
      expect(attentionEv.event.attention.takeover?.hasScreenshot).toBe(true);
      // 选项 B：即便 tkt_bp_1 由群成员 Bob 触发，接管卡片仍严格定向给 Bot 创建者 Alice
      expect(attentionEv.event.attention.recipientUserId).toBe(alice.user.id);
    }

    // P0-5：刷新网页 / 重拉会话详情时 listSessionTicketsAndAttentions 必须能从 cc_browser_leases 还原进行中的接管卡片
    const detailForAlice = await cp.superagentOrchestrator.chatSessions.getChatSessionDetail(
      platformTokens.activeOrg.id,
      alice.user.id,
      dmSessionId
    );
    expect(
      detailForAlice.pendingAttentions?.some(
        (a) =>
          a.kind === "browser_takeover" &&
          a.takeover?.leaseId === leaseA.leaseId &&
          a.takeover?.hasScreenshot === true
      )
    ).toBe(true);

    // 选项 B（P0-4）：即便 Bob 是工单 tkt_bp_1 的触发人，也绝不能拉取预览图、签发 VNC 票据或提交 resolve（全部 403）
    const bobPreview = await cp.app.inject({
      method: "GET",
      url: `/api/browser/leases/${leaseA.leaseId}/takeover-preview`,
      headers: { Authorization: `Bearer ${bob.accessToken}` }
    });
    expect(bobPreview.statusCode).toBe(403);

    const bobResolve = await cp.app.inject({
      method: "POST",
      url: `/api/bots/${botId}/tickets/tkt_bp_1/takeover/resolve`,
      headers: { Authorization: `Bearer ${bob.accessToken}` },
      payload: { leaseId: leaseA.leaseId, resolution: "resumed" }
    });
    expect(bobResolve.statusCode).toBe(403);

    const alicePreview = await cp.app.inject({
      method: "GET",
      url: `/api/browser/leases/${leaseA.leaseId}/takeover-preview`,
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(alicePreview.statusCode).toBe(200);
    expect(alicePreview.headers["cache-control"]).toBe("no-store");
    expect((alicePreview.json() as { dataUrl: string }).dataUrl).toContain("U0VDUkVUX1FSX0lNQUdF");

    const bobTicket = await cp.app.inject({
      method: "POST",
      url: `/api/browser/leases/${leaseA.leaseId}/vnc-ticket`,
      headers: { Authorization: `Bearer ${bob.accessToken}` },
      payload: {}
    });
    expect(bobTicket.statusCode).toBe(403);

    const aliceTicket = await cp.app.inject({
      method: "POST",
      url: `/api/browser/leases/${leaseA.leaseId}/vnc-ticket`,
      headers: { Authorization: `Bearer ${alice.accessToken}` },
      payload: {}
    });
    expect(aliceTicket.statusCode).toBe(200);

    // 5. P1-6 组织内 IDOR 防护：用工单 tkt_bp_2 传入工单 tkt_bp_1 的 leaseA 必须被 403 拦截！
    const idorResolve = await cp.app.inject({
      method: "POST",
      url: `/api/bots/${botId}/tickets/tkt_bp_2/takeover/resolve`,
      headers: { Authorization: `Bearer ${alice.accessToken}` },
      payload: { leaseId: leaseA.leaseId, resolution: "aborted" }
    });
    expect(idorResolve.statusCode).toBe(403);

    // 6. 正常完成 leaseA 接管保存登录态（version=1），随后并发旧租约 leaseB（base_version=0）释放不得覆盖新登录态（LWW 保护）
    const resolveSpy = vi
      .spyOn(cp.superagentOrchestrator.sandboxClient, "resolveWorkerTakeover")
      .mockResolvedValue({ resolved: true });

    const resolveRes = await cp.app.inject({
      method: "POST",
      url: `/api/bots/${botId}/tickets/tkt_bp_1/takeover/resolve`,
      headers: { Authorization: `Bearer ${alice.accessToken}` },
      payload: { leaseId: leaseA.leaseId, resolution: "resumed" }
    });
    expect(resolveRes.statusCode).toBe(200);
    expect((resolveRes.json() as { profileSaved: boolean }).profileSaved).toBe(true);
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    // 模拟旧并发租约 leaseB 带脏旧 cookie 释放：由于 profile version 已递增，绝不能覆盖刚扫码保存的登录态！
    mockPool.sessionStates.set(leaseB.leaseId, {
      cookies: [{ name: "stale_cookie", value: "old_val", domain: "example.com" }],
      origins: []
    });
    await cp.browserPoolService.releaseLease(leaseB.leaseId, "released");
    const savedAfterStaleRelease = await cp.browserPoolService.loadProfile(
      platformTokens.activeOrg.id,
      "bot",
      botId
    );
    expect(savedAfterStaleRelease?.cookies.some((c) => c.name === "th_takeover_session")).toBe(true);
    expect(savedAfterStaleRelease?.cookies.some((c) => c.name === "stale_cookie")).toBe(false);

    // 7. 验证 aborted 接管后释放不覆盖已有有效登录态
    await cp.app.inject({
      method: "POST",
      url: `/internal/browser/leases/${leaseA.leaseId}/takeover/open`,
      headers: { "x-superagent-callback-token": cbToken },
      payload: { reason: "mfa", url: "https://example.com/mfa" }
    });
    mockPool.sessionStates.set(leaseA.leaseId, {
      cookies: [{ name: "aborted_dirty", value: "bad", domain: "example.com" }],
      origins: []
    });
    await cp.browserPoolService.closeTakeover({ leaseId: leaseA.leaseId, resolution: "aborted" });
    await cp.browserPoolService.releaseLease(leaseA.leaseId, "released");
    const savedAfterAborted = await cp.browserPoolService.loadProfile(
      platformTokens.activeOrg.id,
      "bot",
      botId
    );
    expect(savedAfterAborted?.cookies.some((c) => c.name === "aborted_dirty")).toBe(false);
    expect(savedAfterAborted?.cookies.some((c) => c.name === "th_takeover_session")).toBe(true);

    // 8. P1-5 & P0-6：接管过期自动清理僵尸卡片与唤醒沙箱；且对已过期租约迟到调用 /takeover/resolve 必须返回 409，绝不能按 resumed 误唤醒 Worker
    const acqExp = await cp.app.inject({
      method: "POST",
      url: "/internal/browser/leases/acquire",
      headers: { "x-superagent-callback-token": cbToken },
      payload: { scopeKind: "bot", scopeId: botId, ticketId: "tkt_bp_1", sessionId: dmSessionId }
    });
    expect(acqExp.statusCode).toBe(200);
    const expLease = acqExp.json() as { leaseId: string; slotId: string };
    await cp.app.inject({
      method: "POST",
      url: `/internal/browser/leases/${expLease.leaseId}/takeover/open`,
      headers: { "x-superagent-callback-token": cbToken },
      payload: { reason: "captcha", url: "https://example.com/captcha" }
    });
    await cp.app.inject({
      method: "POST",
      url: `/internal/superagent/${botId}/tool`,
      headers: { "x-superagent-callback-token": cbToken },
      payload: {
        role: "worker",
        ticketId: "tkt_bp_1",
        tool: "sa_browser_takeover",
        args: {
          leaseId: expLease.leaseId,
          reason: "captcha",
          url: "https://example.com/captcha",
          message: "等待超时测试"
        }
      }
    });
    // 将 expires_at 调为已过期并触发回收
    await cp.db.query(
      "UPDATE cc_browser_leases SET expires_at = NOW() - INTERVAL '10 seconds' WHERE lease_id = $1",
      [expLease.leaseId]
    );
    const reaped = await cp.browserPoolService.reapExpiredLeases(platformTokens.activeOrg.id);
    expect(reaped).toBeGreaterThanOrEqual(1);
    const eventsAfterReap = await cp.superagentOrchestrator.eventStore.readAfter(dmSessionId, 0);
    expect(
      eventsAfterReap.some(
        (e) => e.event.type === "bot.attention.resolved" && e.event.resolution === "cleared"
      )
    ).toBe(true);

    resolveSpy.mockClear();
    const lateResolve = await cp.app.inject({
      method: "POST",
      url: `/api/bots/${botId}/tickets/tkt_bp_1/takeover/resolve`,
      headers: { Authorization: `Bearer ${alice.accessToken}` },
      payload: { leaseId: expLease.leaseId, resolution: "resumed" }
    });
    expect(lateResolve.statusCode).toBe(409);
    expect(resolveSpy).not.toHaveBeenCalled();

    // 8b. P1-1 & P1-2 & P2-8：验证刚进入 releasing（哪怕 last_heartbeat_at 已过 120s）不会被误判卡死销毁，reconcileSlots 也不会误杀 releasing 会话；clearProfile 阻止在途租约回写
    const acqRel = await cp.app.inject({
      method: "POST",
      url: "/internal/browser/leases/acquire",
      headers: { "x-superagent-callback-token": cbToken },
      payload: { scopeKind: "bot", scopeId: botId, ticketId: "tkt_bp_2", sessionId: dmSessionId }
    });
    expect(acqRel.statusCode).toBe(200);
    const relLease = acqRel.json() as { leaseId: string; slotId: string };
    await cp.db.query(
      `UPDATE cc_browser_leases
       SET status = 'releasing',
           last_heartbeat_at = NOW() - INTERVAL '120 seconds',
           transition_started_at = NOW()
       WHERE lease_id = $1`,
      [relLease.leaseId]
    );
    const reapedFreshReleasing = await cp.browserPoolService.reapExpiredLeases(
      platformTokens.activeOrg.id
    );
    expect(reapedFreshReleasing).toBe(0);
    expect(mockPool.slots.has(relLease.slotId)).toBe(true);
    const recResult = await cp.browserPoolService.reconcileSlots();
    expect(recResult.orphansCleaned).toBe(0);
    await cp.db.query("UPDATE cc_browser_leases SET status = 'active' WHERE lease_id = $1", [
      relLease.leaseId
    ]);
    await cp.browserPoolService.clearProfile(platformTokens.activeOrg.id, "bot", botId, {
      userId: alice.user.id
    });
    mockPool.sessionStates.set(relLease.leaseId, {
      cookies: [{ name: "revoked_zombie", value: "should_not_resurrect", domain: "example.com" }],
      origins: []
    });
    await cp.browserPoolService.releaseLease(relLease.leaseId, "released");
    const afterClearRelease = await cp.browserPoolService.loadProfile(
      platformTokens.activeOrg.id,
      "bot",
      botId
    );
    expect(afterClearRelease).toBeUndefined();

    // 9. auditor 只读可见且无写权限，platform_admin 可强毁空闲槽位
    const auditorPool = await cp.app.inject({
      method: "GET",
      url: "/api/admin/browser-pool",
      headers: { Authorization: `Bearer ${auditor.accessToken}` }
    });
    expect(auditorPool.statusCode).toBe(200);
    const auditorRelease = await cp.app.inject({
      method: "POST",
      url: `/api/admin/browser-pool/slots/${warmIdleSlotId}/release`,
      headers: { Authorization: `Bearer ${auditor.accessToken}` }
    });
    expect(auditorRelease.statusCode).toBe(403);

    const platformReleaseIdle = await cp.app.inject({
      method: "POST",
      url: `/api/admin/browser-pool/slots/${warmIdleSlotId}/release`,
      headers: { Authorization: `Bearer ${platformTokens.accessToken}` }
    });
    expect(platformReleaseIdle.statusCode).toBe(200);
    expect((platformReleaseIdle.json() as { destroyed: boolean }).destroyed).toBe(true);
  }, 45_000);

  it("runs real end-to-end flow: RemoteCdpBrowserDriver -> Control Plane CDP proxy -> BrowserSlotAgent -> real Chromium -> encrypted storageState reuse", async () => {
    // 1. 本地目标网站
    const site = http.createServer((req, res) => {
      if (req.url === "/login-ok") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Set-Cookie": "e2e_cookie=live_session_777; Path=/"
        });
        res.end(
          `<html><head><title>E2E 登录页</title></head><body><div id="ok">E2E Ready</div><script>localStorage.setItem("e2e_ls","persisted_777");</script></body></html>`
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<html><head><title>E2E 检查页</title></head><body><div id="check"></div><script>document.getElementById("check").textContent="ck="+document.cookie+"|ls="+localStorage.getItem("e2e_ls");</script></body></html>`
      );
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => site.close(() => r())));
    const sitePort = (site.address() as { port: number }).port;
    const siteBase = `http://127.0.0.1:${sitePort}`;

    // 2. 启动真实 BrowserSlotAgent + 真实 Chromium 启动器（动态分配 CDP 端口，测试白名单仅放行 127.0.0.1）
    const slotToken = "e2e-real-slot-token-xyz";
    const dynamicE2eCdpPort = await getFreeTcpPort();
    const slotAgent = new BrowserSlotAgent({
      slotId: "e2e_real_slot_1",
      host: "127.0.0.1",
      port: 0,
      cdpPort: dynamicE2eCdpPort,
      internalToken: slotToken,
      advertiseHost: "127.0.0.1",
      processController: createNoopProcessController(),
      browserLauncher: new PlaywrightBrowserSlotLauncher({
        headless: true,
        allowlistHosts: ["127.0.0.1"]
      })
    });
    const slotAddr = await slotAgent.listen();
    cleanups.push(() => slotAgent.close());

    // 3. 启动真实监听 HTTP 端口的控制平面（临时放行 127.0.0.1 仅用于本测试本地站点）
    const prevAllow = process.env.BROWSER_SSRF_ALLOWLIST_HOSTS;
    process.env.BROWSER_SSRF_ALLOWLIST_HOSTS = "127.0.0.1";
    cleanups.push(async () => {
      if (prevAllow === undefined) delete process.env.BROWSER_SSRF_ALLOWLIST_HOSTS;
      else process.env.BROWSER_SSRF_ALLOWLIST_HOSTS = prevAllow;
    });

    const cp = await createControlPlaneServer({
      jwtSecret: "browser-pool-real-e2e-jwt-secret-32chars!",
      encryptionKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      browserPoolManager: new RemoteSlotAgentBrowserPoolManager({
        endpoints: [{ slotId: "e2e_real_slot_1", url: slotAddr.url, token: slotToken }]
      }),
      browserPoolEnabled: true,
      autoSyncModelCatalog: false,
      autoSandboxUpgradeLoop: false,
      autoSandboxIdleReapLoop: false
    });
    const cpUrl = await cp.listen(0, "127.0.0.1");
    cleanups.push(() => cp.close());

    // 4. 初始化组织与 Bot
    const boot = await cp.app.inject({
      method: "POST",
      url: "/api/auth/bootstrap",
      payload: {
        orgName: "Real E2E Org",
        email: "e2e@bp.test",
        displayName: "E2E Admin",
        password: "Password123!"
      }
    });
    const token = (boot.json() as { accessToken: string }).accessToken;
    const createBotRes = await cp.app.inject({
      method: "POST",
      url: "/rpc",
      headers: { Authorization: `Bearer ${token}` },
      payload: {
        jsonrpc: "2.0",
        id: "1",
        method: "bot.create",
        params: { name: "真实浏览器E2E助手", instructions: "浏览网页" }
      }
    });
    const createBotJson = createBotRes.json() as {
      result: { bot: { id: string }; session: { id: string } };
    };
    const botId = createBotJson.result.bot.id;
    const e2eSessionId = createBotJson.result.session.id;
    const botRow = await cp.superagentOrchestrator.botDirectory.getBotRow(botId);
    const e2eRepo = (cp.superagentOrchestrator as unknown as { getRepo: (id: string) => any }).getRepo(botId);
    for (const tid of ["tkt_e2e_1", "tkt_e2e_2"]) {
      await e2eRepo.tickets.save({
        id: tid,
        title: `E2E 任务 ${tid}`,
        decisionId: `dec_${tid}`,
        mandate: { scope: "浏览网页", actor: { source: "chat", id: "e2e_admin", name: "E2E Admin" } },
        channels: [{ kind: "chat", address: { sessionId: e2eSessionId } }],
        assignments: [],
        inputs: [],
        undelivered: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        origin: { triggerId: `trg_${tid}`, triggerIds: [`trg_${tid}`] }
      });
    }
    const cbToken = signSuperagentCallbackToken(
      cp.superagentOrchestrator.callbackSecret,
      botId,
      botRow!.runtime_space_id
    );

    // 5. 第一次使用 RemoteCdpBrowserDriver：自动 acquire -> 经中控 CDP 代理附着真实 Chromium -> 截图 -> 释放保存登录态
    const drv1 = new RemoteCdpBrowserDriver({
      controlPlaneUrl: cpUrl,
      scope: { scopeKind: "bot", scopeId: botId, ticketId: "tkt_e2e_1", callbackToken: cbToken }
    });
    const nav1 = await drv1.navigate(`${siteBase}/login-ok`);
    expect(nav1.title).toBe("E2E 登录页");
    expect(nav1.textSummary).toContain("E2E Ready");

    const shot = await drv1.screenshot({ format: "jpeg", quality: 75 });
    const rawBytes = Buffer.from(shot.base64, "base64");
    // 真实 JPEG 文件头 0xFF 0xD8
    expect(rawBytes[0]).toBe(0xff);
    expect(rawBytes[1]).toBe(0xd8);

    // 验证从外部（如沙箱内）无 Token 直连槽位 CDP WS 代理被 401 拒绝（锁死 P0-1）
    const activeLease = await cp.browserPoolService.getLease(drv1.getTakeoverInfo()!.leaseId!);
    await expect(
      new Promise<void>((resolve, reject) => {
        const rogue = new WebSocket(activeLease!.slot_cdp_ws_url);
        rogue.once("open", () => {
          rogue.close();
          resolve();
        });
        rogue.once("error", reject);
      })
    ).rejects.toThrow(/401/);

    // 释放租约 1（先 release 导出加密 storageState 落库，再断开 CDP）
    await drv1.close();

    // 6. 第二次用全新 RemoteCdpBrowserDriver 申请新租约：验证加密保存的 Cookie + localStorage 自动跨租约复用！
    const drv2 = new RemoteCdpBrowserDriver({
      controlPlaneUrl: cpUrl,
      scope: { scopeKind: "bot", scopeId: botId, ticketId: "tkt_e2e_2", callbackToken: cbToken }
    });
    const nav2 = await drv2.navigate(`${siteBase}/check`);
    expect(nav2.textSummary).toContain("e2e_cookie=live_session_777");
    expect(nav2.textSummary).toContain("ls=persisted_777");
    await drv2.close();
  }, 60_000);
});
