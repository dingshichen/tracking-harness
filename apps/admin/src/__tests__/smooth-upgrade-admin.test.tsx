// @vitest-environment happy-dom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CloudSessionSpaceSummary,
  ControlPlaneLifecycleStatus,
  SandboxRolloutSummary
} from "@tracking-harness/protocol";
import { AdminControlCenterClient } from "../api/admin-client.js";
import { AdminToastProvider } from "../components/AdminToast.js";
import { WorkspacesView } from "../components/WorkspacesView.js";

describe("Admin smooth upgrade UI & client resilience", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("does not log out admin on 502/503 during refresh, but logs out on 401", async () => {
    const onAuthExpired = vi.fn();
    let callCount = 0;
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      callCount += 1;
      const urlStr = String(url);
      if (urlStr.includes("/api/auth/refresh")) {
        return new Response(JSON.stringify({ error: "Service Unavailable" }), {
          status: 503,
          headers: { "Content-Type": "application/json" }
        });
      }
      return new Response(JSON.stringify({ error: "Expired" }), {
        status: 401,
        headers: { "Content-Type": "application/json" }
      });
    }) as unknown as typeof fetch;

    const client = new AdminControlCenterClient("http://127.0.0.1:17721", { onAuthExpired });
    client.setTokens("expired-access", "valid-refresh");

    await expect(client.getMe()).rejects.toThrow();
    expect(callCount).toBeGreaterThanOrEqual(2);
    expect(onAuthExpired).not.toHaveBeenCalled();

    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ error: "Revoked", code: "SESSION_REVOKED" }), {
        status: 401,
        headers: { "Content-Type": "application/json" }
      });
    }) as unknown as typeof fetch;

    await expect(client.getMe()).rejects.toThrow();
    expect(onAuthExpired).toHaveBeenCalledTimes(1);
  });

  it("renders sandbox rollout status and enforces org_admin vs auditor permissions in WorkspacesView", async () => {
    const spaces: CloudSessionSpaceSummary[] = [
      {
        sessionId: "sess_idle",
        orgId: "org_1",
        ownerUserId: "u_1",
        ownerDisplayName: "张三",
        title: "空闲空间",
        sessionStatus: "idle",
        spaceId: "csp_idle",
        spaceStatus: "running",
        sandboxImage: "tracking-harness/sandbox:latest",
        sandboxImageId: "sha256:newversion1234",
        targetSandboxImageId: "sha256:newversion1234",
        upgradeState: "current",
        activeWorkCount: 0,
        busyReasons: [],
        lastActiveAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      {
        sessionId: "sess_busy",
        orgId: "org_1",
        ownerUserId: "u_2",
        ownerDisplayName: "李四",
        title: "运行中空间",
        sessionStatus: "running",
        spaceId: "csp_busy",
        spaceStatus: "running",
        sandboxImage: "tracking-harness/sandbox:latest",
        sandboxImageId: "sha256:oldversion5678",
        targetSandboxImageId: "sha256:newversion1234",
        upgradeState: "pending",
        activeWorkCount: 1,
        busyReasons: ["agent_run"],
        lastActiveAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }
    ];

    const rollout: SandboxRolloutSummary = {
      targetImage: "tracking-harness/sandbox:latest",
      targetImageId: "sha256:newversion1234",
      totalSpaces: 2,
      currentCount: 1,
      upgradedCount: 0,
      pendingBusyCount: 1,
      upgradingCount: 0,
      stoppedOutdatedCount: 0,
      failedCount: 0,
      botSpacesOutdatedCount: 0,
      lastScanAt: new Date().toISOString()
    };

    const controlPlane: ControlPlaneLifecycleStatus = {
      instanceId: "cp_green_1",
      slot: "green",
      state: "ready",
      schedulerLeader: true,
      sandboxUpgraderLeader: true,
      inFlightHttp: 0,
      inFlightLlmStreams: 1,
      inFlightWebTools: 0,
      inFlightBotRuns: 0,
      inFlightRoutineTriggers: 0,
      activeWsConnections: 2,
      activeSseConnections: 0,
      activeTerminalConnections: 0,
      activeVncConnections: 0,
      canStopSafely: false,
      startedAt: new Date().toISOString(),
      drainingSince: null
    };

    const triggerSandboxRollout = vi.fn(async () => ({ ...rollout, upgradedCount: 1 }));
    const upgradeSessionSpace = vi.fn(async () => ({
      sessionId: "sess_busy",
      spaceId: "csp_busy",
      outcome: "queued_pending" as const,
      busyReasons: ["agent_run"]
    }));

    const mockClient = {
      listSessionSpaces: vi.fn(async () => spaces),
      getSandboxRolloutStatus: vi.fn(async () => ({ rollout, controlPlane })),
      triggerSandboxRollout,
      upgradeSessionSpace,
      stopSessionSpace: vi.fn(async () => ({ stopped: true })),
      restartSessionSpace: vi.fn(async () => ({ sandboxId: "s", sessionId: "sess_idle", status: "running" })),
      deleteSessionSpace: vi.fn(async () => ({ deleted: true }))
    } as unknown as AdminControlCenterClient;

    // 1. 管理员视角：可见滚动升级按钮与单空间平滑升级按钮
    render(
      <AdminToastProvider>
        <WorkspacesView client={mockClient} canWrite={true} onInspectRuntime={() => {}} />
      </AdminToastProvider>
    );

    expect(await screen.findByTestId("admin-rollout-summary")).toBeTruthy();
    expect(screen.getByTestId("admin-rollout-summary").textContent).not.toContain("槽位");
    expect(screen.getByText("对话运行中")).toBeTruthy();
    expect(screen.getByTestId("admin-sandbox-rollout-btn")).toBeTruthy();

    fireEvent.click(screen.getByTestId("admin-sandbox-rollout-btn"));
    expect(await screen.findByTestId("admin-sandbox-rollout-confirm-modal")).toBeTruthy();
    fireEvent.click(screen.getByTestId("admin-sandbox-rollout-confirm-btn"));
    await waitFor(() => {
      expect(triggerSandboxRollout).toHaveBeenCalledTimes(1);
    });
    const toastViewport = await screen.findByTestId("admin-toast-viewport");
    expect(toastViewport.textContent).toContain("已平滑升级 1 个空闲空间");

    // 运维操作收纳在「更多」菜单中 (#563)
    fireEvent.click(screen.getByTestId("admin-workspace-more-sess_busy"));
    fireEvent.click(screen.getByTestId("admin-workspace-upgrade-sess_busy"));
    await waitFor(() => {
      expect(upgradeSessionSpace).toHaveBeenCalledWith("sess_busy");
    });
    await waitFor(() => {
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain("已排入空闲升级队列");
    });

    cleanup();

    // 2. 只读审计员视角：可见版本进度，但所有升级与写操作按钮自动裁剪
    render(
      <AdminToastProvider>
        <WorkspacesView client={mockClient} canWrite={false} onInspectRuntime={() => {}} />
      </AdminToastProvider>
    );
    expect(await screen.findByTestId("admin-rollout-summary")).toBeTruthy();
    expect(screen.queryByTestId("admin-sandbox-rollout-btn")).toBeNull();
    expect(screen.queryByTestId("admin-workspace-more-sess_busy")).toBeNull();
  });
});
