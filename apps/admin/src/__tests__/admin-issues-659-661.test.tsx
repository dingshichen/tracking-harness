// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  AuditLogRecord,
  CloudSessionSpaceRuntimeDetail,
  CloudSessionSpaceSummary,
  SessionDetail
} from "@tracking-harness/protocol";
import { AdminToastProvider } from "../components/AdminToast.js";
import { AuditLogsView } from "../components/AuditLogsView.js";
import { RuntimeView } from "../components/RuntimeView.js";
import {
  makeMockAdminClient,
  now,
  registerAdminCleanup,
  selectCustomSelectOption
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSpace(sessionId: string, title: string): CloudSessionSpaceSummary {
  return {
    sessionId,
    orgId: "org-1",
    ownerUserId: "u-1",
    ownerEmail: "alice@acme.dev",
    ownerDisplayName: "Alice",
    title,
    sessionStatus: "running",
    spaceId: `csp_${sessionId}`,
    spaceStatus: "running",
    sandboxImage: "local-process",
    lastActiveAt: now,
    createdAt: now,
    updatedAt: now
  };
}

/**
 * Issue #659（RuntimeView 行级 sessionId、两步确认弹窗、回放竞态与中文化复制、例行任务运行态）
 * 与 Issue #661（AuditLogsView 去双语平铺、中文动作检索、时间范围筛选、加载态、复制 JSON 与状态重置）前端回归测试。
 * @author ding.shichen
 */
describe("apps/admin issues #659 & #661", () => {
  it("uses row-level sessionId, confirms abort and webhook rotation via modal, handles clipboard fallback/error, and renders routine run status (#659)", async () => {
    const spaceA = makeSpace("space-alpha", "生产巡检空间");
    const lastRunAt = "2026-04-10T01:30:00.000Z";
    const nextRunAt = "2026-04-11T01:30:00.000Z";
    const runtimeDetail: CloudSessionSpaceRuntimeDetail = {
      space: spaceA,
      health: { ok: true, mode: "local", vncAvailable: false },
      sessions: [
        {
          id: "child-session-running-99",
          title: "执行中排查会话",
          status: "running",
          permissionMode: "auto",
          workspaceRoot: "/work",
          lastSeq: 8,
          isArchived: false,
          createdAt: now,
          updatedAt: now
        }
      ],
      routines: [
        {
          id: "rtn-wh-659",
          name: "告警同步任务",
          prompt: "检查异常指标",
          scheduleCron: "30 9 * * *",
          webhookEnabled: true,
          enabled: true,
          workspaceId: "space-alpha",
          lastStatus: "error",
          lastRunAt,
          nextRunAt
        }
      ]
    };

    const cloudSessionActionSpy = vi.fn(async () => ({ ok: true }));
    const rotateSecretSpy = vi.fn(async () => ({ webhookSecret: "whsec_rotated_659_secret" }));

    const client = makeMockAdminClient({
      listSessionSpaces: vi.fn(async () => [spaceA]),
      getSessionSpaceRuntimeDetail: vi.fn(async () => runtimeDetail),
      cloudSessionAction: cloudSessionActionSpy,
      rotateCloudRoutineSecret: rotateSecretSpy
    });

    const originalClipboard = navigator.clipboard;
    const originalExecCommand = document.execCommand;
    try {
      render(
        <AdminToastProvider>
          <RuntimeView client={client} canWrite={true} />
        </AdminToastProvider>
      );

      // 1. 会话行收敛为「查看消息 + 更多」2 按钮，不超过 3 按钮
      const row = await screen.findByTestId("runtime-session-row-child-session-running-99");
      const rowButtons = within(row).getAllByRole("button");
      expect(rowButtons).toHaveLength(2);
      expect(within(row).getByRole("button", { name: "查看消息 (8)" })).toBeTruthy();
      expect(within(row).getByTestId("runtime-session-more-child-session-running-99")).toBeTruthy();

      // 2. 中止运行中会话必须经过明确两步确认弹窗，且调用行级 sessionId（而非 space-alpha）
      fireEvent.click(within(row).getByTestId("runtime-session-more-child-session-running-99"));
      fireEvent.click(await screen.findByRole("menuitem", { name: "中止会话 执行中排查会话" }));
      expect(cloudSessionActionSpy).not.toHaveBeenCalled();

      const abortModal = await screen.findByTestId("runtime-confirm-modal");
      expect(abortModal.textContent).toContain("确认中止运行中会话");
      fireEvent.click(within(abortModal).getByTestId("runtime-confirm-submit-btn"));
      await waitFor(() => {
        expect(cloudSessionActionSpy).toHaveBeenCalledWith("child-session-running-99", "abort");
      });

      // 3. 例行任务展示最近运行状态（中文化）与上次/下次触发时间
      const routineCard = await screen.findByTestId("admin-routine-item-rtn-wh-659");
      const routineMeta = within(routineCard).getByTestId("admin-routine-meta-rtn-wh-659");
      expect(routineMeta.textContent).toContain("最近状态：失败");
      expect(routineMeta.textContent).toContain("上次触发：");
      expect(routineMeta.textContent).toContain("下次触发：");
      expect(routineMeta.textContent).not.toContain("error");

      // 4. 轮换 Webhook 密钥必须经过明确两步确认弹窗
      fireEvent.click(within(routineCard).getByRole("button", { name: "轮换 Webhook 密钥" }));
      expect(rotateSecretSpy).not.toHaveBeenCalled();
      const rotateModal = await screen.findByTestId("runtime-confirm-modal");
      expect(rotateModal.textContent).toContain("确认轮换 Webhook 密钥");
      fireEvent.click(within(rotateModal).getByTestId("runtime-confirm-submit-btn"));
      await waitFor(() => {
        expect(rotateSecretSpy).toHaveBeenCalledWith("rtn-wh-659");
      });
      await screen.findByTestId("runtime-rotated-secret-banner");

      // 5. clipboard.writeText 失败时自动降级 execCommand('copy')
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: vi.fn(async () => Promise.reject(new Error("clipboard denied"))) }
      });
      const execCommandSpy = vi.fn(() => true);
      document.execCommand = execCommandSpy;

      fireEvent.click(screen.getByTestId("runtime-copy-rotated-secret-btn"));
      await waitFor(() => {
        expect(execCommandSpy).toHaveBeenCalledWith("copy");
        expect(screen.getByTestId("admin-toast-viewport").textContent).toContain(
          "已复制 Webhook 密钥到剪贴板"
        );
      });

      // 6. clipboard 与 execCommand 均失败时弹出明确错误 Toast（不静默吞错）
      document.execCommand = vi.fn(() => false);
      fireEvent.click(screen.getByTestId("runtime-copy-rotated-secret-btn"));
      await waitFor(() => {
        expect(screen.getByTestId("admin-toast-viewport").textContent).toContain(
          "复制 Webhook 密钥失败"
        );
      });
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard
      });
      document.execCommand = originalExecCommand;
    }
  });

  it("dedupes replay clicks, drops stale replay after switching space, localizes replay event types, and supports copying event payload (#659)", async () => {
    const spaceA = makeSpace("space-replay-a", "回放空间 A");
    const spaceB = makeSpace("space-replay-b", "回放空间 B");

    const detailA: CloudSessionSpaceRuntimeDetail = {
      space: spaceA,
      health: { ok: true, mode: "local", vncAvailable: false },
      sessions: [
        {
          id: "sess-a-1",
          title: "空间 A 会话",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/work-a",
          lastSeq: 3,
          isArchived: false,
          createdAt: now,
          updatedAt: now
        }
      ],
      routines: []
    };
    const detailB: CloudSessionSpaceRuntimeDetail = {
      space: spaceB,
      health: { ok: true, mode: "local", vncAvailable: false },
      sessions: [
        {
          id: "sess-b-1",
          title: "空间 B 会话",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/work-b",
          lastSeq: 2,
          isArchived: false,
          createdAt: now,
          updatedAt: now
        }
      ],
      routines: []
    };

    const slowReplayA = deferred<SessionDetail>();
    const replayBData: SessionDetail = {
      session: detailB.sessions[0]!,
      todos: [],
      diffs: [],
      artifacts: [],
      events: [
        {
          seq: 1,
          sessionId: "sess-b-1",
          runId: "run-659-1",
          timestamp: now,
          event: { type: "session.status", status: "running" } as unknown as SessionDetail["events"][number]["event"]
        },
        {
          seq: 2,
          sessionId: "sess-b-1",
          runId: "run-659-1",
          timestamp: now,
          event: { type: "custom.internal.ping", payload: "ok" } as unknown as SessionDetail["events"][number]["event"]
        }
      ]
    };

    const inspectCloudSessionDetailSpy = vi.fn((sessionId: string) => {
      if (sessionId === "sess-a-1") return slowReplayA.promise;
      return Promise.resolve(replayBData);
    });

    const client = makeMockAdminClient({
      listSessionSpaces: vi.fn(async () => [spaceA, spaceB]),
      getSessionSpaceRuntimeDetail: vi.fn(async (sid: string) => (sid === "space-replay-a" ? detailA : detailB)),
      inspectCloudSessionDetail: inspectCloudSessionDetailSpy
    });

    const originalClipboard = navigator.clipboard;
    const writeTextSpy = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextSpy }
    });

    try {
      render(
        <AdminToastProvider>
          <RuntimeView client={client} canWrite={true} />
        </AdminToastProvider>
      );

      // 1. 连续双击「查看消息」期间按钮进入禁用态且仅触发 1 次请求
      const inspectBtnA = (await screen.findByTestId("runtime-inspect-session-sess-a-1")) as HTMLButtonElement;
      fireEvent.click(inspectBtnA);
      expect(inspectBtnA.disabled).toBe(true);
      fireEvent.click(inspectBtnA);
      expect(inspectCloudSessionDetailSpy).toHaveBeenCalledTimes(1);

      // 2. 在空间 A 回放未返回前切换到空间 B，迟到的 A 回放不得弹出幽灵弹窗
      selectCustomSelectOption(screen.getByLabelText("选择要巡检的会话空间"), "space-replay-b");
      await screen.findByTestId("runtime-inspect-session-sess-b-1");

      slowReplayA.resolve({
        session: detailA.sessions[0]!,
        events: [],
        todos: [],
        diffs: [],
        artifacts: []
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByTestId("runtime-session-replay-modal")).toBeNull();

      // 3. 打开空间 B 回放弹窗：事件头部不裸露英文事件码，原码仅在展开 JSON 内，并提供一键复制载荷
      fireEvent.click(screen.getByTestId("runtime-inspect-session-sess-b-1"));
      const modal = await screen.findByTestId("runtime-session-replay-modal");

      const ev1 = within(modal).getByTestId("runtime-replay-event-1");
      const ev2 = within(modal).getByTestId("runtime-replay-event-2");
      expect(ev1.textContent).toContain("会话状态变更");
      expect(ev1.textContent).not.toContain("session.status");
      expect(ev2.textContent).toContain("系统事件");
      expect(ev2.textContent).not.toContain("custom.internal.ping");

      fireEvent.click(within(ev1).getByRole("button"));
      expect(within(ev1).getByTestId("runtime-replay-event-payload-1").textContent).toContain(
        '"type": "session.status"'
      );

      fireEvent.click(within(ev1).getByTestId("runtime-replay-copy-1"));
      await waitFor(() => {
        expect(writeTextSpy).toHaveBeenCalledWith(expect.stringContaining('"type": "session.status"'));
        expect(screen.getByTestId("admin-toast-viewport").textContent).toContain("已复制事件 #1 载荷");
      });
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard
      });
    }
  });

  it("shows loading state, hides raw English action/target prefixes, searches Chinese action & time range, copies JSON, and resets rawJsonOpenIds on filter/page change (#661)", async () => {
    const firstLoad = deferred<{ items: AuditLogRecord[]; total: number }>();
    const page1Log: AuditLogRecord = {
      id: "aud-661-1",
      orgId: "org-1",
      actorUserId: "u-admin",
      actorEmail: "sec-admin@acme.dev",
      action: "org.update",
      targetType: "org",
      targetId: "org_abc123456789",
      sourceIp: "10.0.0.8",
      result: "success",
      detailJson: { changedFields: ["deniedTools"] },
      createdAt: now
    };
    const page2Log: AuditLogRecord = {
      ...page1Log,
      id: "aud-661-2",
      action: "auth.login",
      targetType: "auth_session",
      targetId: "sess_xyz987654"
    };

    const listAuditLogsSpy = vi.fn((params?: { offset?: number }) => {
      if (listAuditLogsSpy.mock.calls.length === 1) return firstLoad.promise;
      if ((params?.offset ?? 0) > 0) {
        return Promise.resolve({ items: [page2Log], total: 25 });
      }
      return Promise.resolve({ items: [page1Log], total: 25 });
    });

    const originalClipboard = navigator.clipboard;
    const writeTextSpy = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextSpy }
    });

    try {
      render(
        <AdminToastProvider>
          <AuditLogsView client={makeMockAdminClient({ listAuditLogs: listAuditLogsSpy })} />
        </AdminToastProvider>
      );

      // 1. 加载态不闪现「没有匹配的结果」
      expect(screen.getByTestId("audit-logs-loading")).toBeTruthy();
      expect(screen.queryByText("没有匹配的结果")).toBeNull();

      firstLoad.resolve({ items: [page1Log], total: 25 });
      const tableContainer = await screen.findByTestId("audit-logs-table-container");

      // 2. 主表仅展示简洁中文动作名与中文目标类型，不双语平铺英文码或 org:org_xxx
      expect(tableContainer.textContent).toContain("更新组织安全策略");
      expect(tableContainer.textContent).not.toContain("org.update");
      expect(tableContainer.textContent).toContain("组织");
      expect(tableContainer.textContent).not.toContain("org:org_abc123456789");

      // 3. 展开详情：头部不裸露英文动作码与 org:org_xxx；原始 JSON 内保留原始动作码，支持一键复制
      fireEvent.click(screen.getByTestId("audit-detail-toggle-aud-661-1"));
      const detailRow = await screen.findByTestId("audit-detail-row-aud-661-1");
      expect(detailRow.textContent).toContain("对象：组织 org_abc123456789");
      expect(detailRow.textContent).not.toContain("org:org_abc123456789");
      expect(detailRow.textContent).not.toContain("org.update");

      fireEvent.click(screen.getByTestId("audit-detail-raw-toggle-aud-661-1"));
      const rawJsonPre = await screen.findByTestId("audit-detail-raw-json-aud-661-1");
      expect(rawJsonPre.textContent).toContain('"action": "org.update"');

      fireEvent.click(screen.getByTestId("audit-detail-copy-json-aud-661-1"));
      await waitFor(() => {
        expect(writeTextSpy).toHaveBeenCalledWith(expect.stringContaining('"action": "org.update"'));
        expect(screen.getByTestId("admin-toast-viewport").textContent).toContain("已复制审计 JSON");
      });

      // 4. 翻页清空 rawJsonOpenIds 与 expandedIds
      fireEvent.click(within(screen.getByTestId("audit-logs-pagination")).getByRole("button", { name: "下一页" }));
      await waitFor(() => {
        expect(screen.queryByTestId("audit-detail-raw-json-aud-661-1")).toBeNull();
      });

      // 5. 切回第 1 页并输入中文关键词「安全策略」，透传 query 与映射后的 actions 集合
      const searchInput = screen.getByLabelText("搜索审计日志");
      fireEvent.change(searchInput, { target: { value: "安全策略" } });
      fireEvent.submit(searchInput.closest("form")!);
      await waitFor(() => {
        const lastCall = listAuditLogsSpy.mock.calls.at(-1)?.[0] as Record<string, unknown>;
        expect(lastCall.query).toBe("安全策略");
        expect(lastCall.actions).toEqual(expect.arrayContaining(["org.update", "organization.policy.update"]));
      });

      // 重新展开第 1 条的原始 JSON 后，切换时间范围「近 7 天」应透传 from/to 并清空 rawJsonOpenIds
      fireEvent.click(screen.getByTestId("audit-detail-toggle-aud-661-1"));
      fireEvent.click(screen.getByTestId("audit-detail-raw-toggle-aud-661-1"));
      expect(screen.getByTestId("audit-detail-raw-json-aud-661-1")).toBeTruthy();

      const timeRangeGroup = screen.getByTestId("audit-time-range-filter");
      fireEvent.click(within(timeRangeGroup).getByRole("button", { name: "近 7 天" }));
      await waitFor(() => {
        const lastCall = listAuditLogsSpy.mock.calls.at(-1)?.[0] as { from?: string; to?: string };
        expect(typeof lastCall.from).toBe("string");
        expect(typeof lastCall.to).toBe("string");
        expect(Date.parse(lastCall.from!)).toBeLessThan(Date.parse(lastCall.to!));
      });
      expect(screen.queryByTestId("audit-detail-raw-json-aud-661-1")).toBeNull();
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard
      });
    }
  });
});
