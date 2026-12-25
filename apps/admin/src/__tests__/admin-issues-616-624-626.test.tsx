// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  AuthSessionSummary,
  ControlModelSummary,
  ModelCatalogEntry,
  OrgMemberSummary
} from "@tracking-harness/protocol";
import { AdminToastProvider } from "../components/AdminToast.js";
import { ProvidersModelsView } from "../components/ProvidersModelsView.js";
import { UsersView } from "../components/UsersView.js";
import { formatCatalogSyncStatusLabel } from "../utils/labels.js";
import { makeMockAdminClient, now, registerAdminCleanup } from "./helpers/admin-test-helpers.js";

/**
 * 中控前端回归测试：
 * - #616: UsersView 当前登录管理员自身行防自锁保护
 * - #624: UsersView 会话弹窗按操作者/目标身份与 canRevoke 裁剪「强踢吊销」入口
 * - #626: ProvidersModelsView 页头去重、模态胶囊边界、模型行收敛、同步分级 Toast 与服务端分页
 * @author ding.shichen
 */

registerAdminCleanup();

describe("apps/admin regressions (#616, #624, #626)", () => {
  it("guards current admin row against self-disable/self-demote and hides revoke on protected sessions (#616, #624)", async () => {
    const members: OrgMemberSummary[] = [
      {
        id: "mem-self",
        orgId: "org-1",
        userId: "usr-self",
        email: "self-admin@acme.dev",
        displayName: "当前管理员",
        platformRole: "user",
        orgRole: "org_admin",
        userStatus: "active",
        memberStatus: "active",
        lastLoginAt: now,
        createdAt: now
      },
      {
        id: "mem-padmin",
        orgId: "org-1",
        userId: "usr-padmin",
        email: "padmin@acme.dev",
        displayName: "平台超管",
        platformRole: "platform_admin",
        orgRole: "org_admin",
        userStatus: "active",
        memberStatus: "active",
        lastLoginAt: now,
        createdAt: now
      },
      {
        id: "mem-normal",
        orgId: "org-1",
        userId: "usr-normal",
        email: "member@acme.dev",
        displayName: "普通成员",
        platformRole: "user",
        orgRole: "member",
        userStatus: "active",
        memberStatus: "active",
        lastLoginAt: now,
        createdAt: now
      }
    ];

    const padminSession: AuthSessionSummary = {
      id: "sess-padmin-1",
      userId: "usr-padmin",
      activeOrgId: "org-1",
      deviceLabel: "PlatformAdmin MacBook",
      ipAddress: "10.0.0.1",
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now,
      revokedAt: null,
      canRevoke: false
    };
    const memberSession: AuthSessionSummary = {
      id: "sess-member-1",
      userId: "usr-normal",
      activeOrgId: "org-1",
      deviceLabel: "Member Chrome",
      ipAddress: "10.0.0.9",
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now,
      revokedAt: null,
      canRevoke: true
    };

    const updateMemberSpy = vi.fn(async () => members[2]!);
    const listUserSessionsSpy = vi.fn(async (userId: string) => ({
      items: userId === "usr-padmin" ? [padminSession] : [memberSession],
      total: 1
    }));

    const client = makeMockAdminClient({
      listUsers: vi.fn(async () => ({ items: members, total: members.length })) as never,
      updateMember: updateMemberSpy,
      listUserSessions: listUserSessionsSpy as never
    });

    render(
      <AdminToastProvider>
        <UsersView client={client} canWrite currentUserId="usr-self" isPlatformAdmin={false} />
      </AdminToastProvider>
    );

    // 1. 当前登录账号行：角色选择禁用，更多菜单中的禁用项为 disabled，且点击不会展开二次确认或发起更新
    const selfRow = await screen.findByTestId("admin-user-row-usr-self");
    expect(selfRow.textContent).toContain("当前账号");
    const selfRoleSelect = within(selfRow).getByLabelText("self-admin@acme.dev 组织角色") as HTMLButtonElement;
    expect(selfRoleSelect.disabled).toBe(true);
    fireEvent.click(within(selfRow).getByTestId("admin-user-more-usr-self"));
    const selfDisableBtn = screen.getByTestId("admin-user-disable-usr-self") as HTMLButtonElement;
    expect(selfDisableBtn.disabled).toBe(true);
    fireEvent.click(selfDisableBtn);
    expect(screen.queryByTestId("user-disable-confirm-usr-self")).toBeNull();
    expect(updateMemberSpy).not.toHaveBeenCalled();

    // 2. 其他普通成员行仍可正常操作
    const normalRow = screen.getByTestId("admin-user-row-usr-normal");
    fireEvent.click(within(normalRow).getByTestId("admin-user-more-usr-normal"));
    const normalDisableBtn = screen.getByTestId("admin-user-disable-usr-normal") as HTMLButtonElement;
    expect(normalDisableBtn.disabled).toBe(false);
    fireEvent.keyDown(document, { key: "Escape" });

    // 3. 非 platform_admin 查看 platform_admin 会话：隐藏「强踢吊销」按钮并展示保护提示
    const padminRow = screen.getByTestId("admin-user-row-usr-padmin");
    fireEvent.click(within(padminRow).getByRole("button", { name: "在线会话" }));
    const padminSessRow = await screen.findByTestId("admin-user-session-row-sess-padmin-1");
    expect(screen.getByTestId("admin-user-sessions-protected-notice").textContent).toContain(
      "仅平台管理员可吊销平台管理员的登录会话"
    );
    expect(within(padminSessRow).queryByRole("button", { name: /强踢吊销/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));

    // 4. 查看普通成员会话（canRevoke=true）：正常展示「强踢吊销」按钮
    fireEvent.click(within(normalRow).getByRole("button", { name: "在线会话" }));
    const memberSessRow = await screen.findByTestId("admin-user-session-row-sess-member-1");
    expect(within(memberSessRow).getByRole("button", { name: "强踢吊销会话 Member Chrome" })).toBeTruthy();
  });

  it("enforces clean header, visible modality pills, compact model actions, graded sync toasts and server pagination (#626)", async () => {
    expect(formatCatalogSyncStatusLabel("partial")).toBe("部分同步成功");

    const catalogEntries: ModelCatalogEntry[] = Array.from({ length: 30 }, (_, i) => ({
      id: `vendor-${i}/model-${String(i).padStart(2, "0")}`,
      vendor: i < 15 ? "anthropic" : "zhipu",
      vendorName: i < 15 ? "Anthropic" : "Zhipu",
      modelKey: `model-${String(i).padStart(2, "0")}`,
      name: `Model ${String(i).padStart(2, "0")}`,
      aliases: [],
      suggestedProviderTypes: ["openai"],
      supportsVision: true,
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      supportsImageGeneration: false,
      supportsVideoGeneration: false,
      contextWindowTokens: 128_000,
      maxOutputTokens: 16_384,
      supportsReasoning: i % 2 === 0,
      supportedReasoningEfforts: i % 2 === 0 ? ["low", "high"] : [],
      defaultReasoningEffort: i % 2 === 0 ? "high" : undefined,
      inputPricePerMtok: 1,
      outputPricePerMtok: 2,
      source: "merged",
      updatedAt: now
    }));

    const disabledSelectedModel: ControlModelSummary = {
      id: "m-626-1",
      providerId: "prov-org-1",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      providerType: "openai",
      providerName: "Enterprise OpenAI",
      modelKey: "gpt-4o-restricted",
      label: "GPT-4o 受限版",
      enabled: false,
      catalogModelId: null,
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      supportsVision: true,
      supportsImageGeneration: false,
      imageGenerationConfig: null,
      supportsVideoGeneration: false,
      videoGenerationConfig: null,
      supportsReasoning: false,
      supportedReasoningEfforts: [],
      reasoningEffort: "off",
      contextWindowTokens: 128_000,
      maxOutputTokens: 16_384,
      temperature: 0.2,
      fallbackModelIds: [],
      inputPricePerMtok: 2.5,
      outputPricePerMtok: 10,
      currency: "USD",
      visibility: "selected_users",
      grantedUserIds: ["u-1"],
      createdAt: now,
      updatedAt: now
    };

    const listCatalogSpy = vi.fn(async (params?: { query?: string; limit?: number; offset?: number }) => {
      const kw = params?.query?.trim().toLowerCase() ?? "";
      const filtered = kw
        ? catalogEntries.filter(
            (e) => e.name.toLowerCase().includes(kw) || e.modelKey.toLowerCase().includes(kw)
          )
        : catalogEntries;
      const offset = params?.offset ?? 0;
      const limit = params?.limit ?? 25;
      return {
        items: filtered.slice(offset, offset + limit),
        total: filtered.length,
        vendors: [
          { id: "anthropic", name: "Anthropic", count: 15 },
          { id: "zhipu", name: "Zhipu", count: 15 }
        ],
        syncStatus: {
          lastSyncedAt: now,
          status: "partial" as const,
          totalModels: catalogEntries.length,
          sources: []
        }
      };
    });

    let syncCallIdx = 0;
    const syncSpy = vi.fn(async () => {
      syncCallIdx += 1;
      if (syncCallIdx === 1) {
        return {
          total: 30,
          syncStatus: {
            lastSyncedAt: now,
            status: "partial" as const,
            totalModels: 30,
            sources: [],
            error: "models.dev: timeout"
          }
        };
      }
      return {
        total: 30,
        syncStatus: {
          lastSyncedAt: now,
          status: "error" as const,
          totalModels: 30,
          sources: [],
          error: "models.dev: offline; openrouter: offline"
        }
      };
    });

    const client = makeMockAdminClient({
      listModels: vi.fn(async () => [disabledSelectedModel]),
      listModelCatalog: listCatalogSpy as never,
      syncModelCatalog: syncSpy
    });

    render(
      <AdminToastProvider>
        <ProvidersModelsView client={client} canWrite />
      </AdminToastProvider>
    );

    // 1. 页头精简：没有重复的「知名模型库: ...」胶囊按钮，且在组织供应商 Tab 下无多余「同步模型库」按钮
    const modelRow = await screen.findByTestId("admin-model-row-m-626-1");
    expect(screen.queryByText(/知名模型库:/)).toBeNull();
    expect(screen.queryByRole("button", { name: "同步模型库" })).toBeNull();

    // 2. 已发布模型行：可写态停用模型不重复挂「已停用」徽章；右侧收敛为可见范围 + Switch + 更多 ⋯
    expect(within(modelRow).queryByText("已停用")).toBeNull();
    expect(within(modelRow).getByTestId("admin-model-more-m-626-1")).toBeTruthy();
    expect(within(modelRow).queryByRole("button", { name: "编辑" })).toBeNull();

    // 打开「更多 ⋯」可见 编辑 / 指定成员 / 删除模型，且点击指定成员弹出 AdminModal
    fireEvent.click(within(modelRow).getByTestId("admin-model-more-m-626-1"));
    expect(screen.getByTestId("admin-model-edit-btn-m-626-1")).toBeTruthy();
    expect(screen.getByTestId("admin-model-delete-btn-m-626-1")).toBeTruthy();
    fireEvent.click(screen.getByTestId("admin-model-members-btn-m-626-1"));
    expect(await screen.findByTestId("admin-model-members-modal")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    // 3. 切到「标准模型目录」Tab：同步按钮已收纳至目录 Tab 内且全页唯一，页头无同步按钮避免 1024px 折行 (#626 #724)
    fireEvent.click(screen.getByTestId("admin-models-tab-catalog"));
    const catalogBrowser = await screen.findByTestId("admin-model-catalog-browser");
    expect(within(catalogBrowser).getByTestId("admin-catalog-sync-btn").textContent).toContain("同步标准目录");
    expect(screen.getAllByTestId("admin-catalog-sync-btn")).toHaveLength(1);
    expect(within(screen.getByTestId("admin-providers-header")).queryByTestId("admin-catalog-sync-btn")).toBeNull();

    // 验证状态摘要显示中文「部分同步成功」而非英文 partial
    await waitFor(() => {
      expect(catalogBrowser.textContent).toContain("部分同步成功");
      expect(catalogBrowser.textContent).not.toContain("partial");
    });

    // 验证模态胶囊包含清晰边界类名 border-subtle 与 bg-sidebar
    const firstRow = within(catalogBrowser).getByTestId("admin-catalog-row-vendor-0/model-00");
    const inputPill = within(firstRow).getByLabelText("输入模态：文本、图像");
    expect(inputPill.className).toContain("border-subtle");
    expect(inputPill.className).toContain("bg-sidebar");

    // 验证服务端分页翻到第 2 页时传出 limit=25, offset=25
    const pagination = within(catalogBrowser).getByTestId("admin-catalog-pagination");
    fireEvent.click(within(pagination).getByRole("button", { name: "下一页" }));
    await waitFor(() => {
      expect(listCatalogSpy).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 25, offset: 25 })
      );
      expect(within(catalogBrowser).getByTestId("admin-catalog-row-vendor-25/model-25")).toBeTruthy();
    });

    // 验证空态统一为 TableEmptyState（「没有匹配的结果」）
    fireEvent.change(within(catalogBrowser).getByTestId("admin-catalog-search-input"), {
      target: { value: "not-exist-xyz-999" }
    });
    await waitFor(() => {
      const empty = within(catalogBrowser).getByTestId("admin-catalog-empty");
      expect(empty.textContent).toContain("没有匹配的结果");
    });

    // 4. 点击「同步标准目录」：partial 弹 warn Toast（含原因、无英文 partial），error 弹 error Toast
    fireEvent.click(screen.getByTestId("admin-catalog-sync-btn"));
    await waitFor(() => {
      const toastViewport = screen.getByTestId("admin-toast-viewport");
      expect(toastViewport.textContent).toContain("部分同步成功");
      expect(toastViewport.textContent).toContain("models.dev: timeout");
      expect(toastViewport.querySelector('[data-toast-tone="warn"]')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("admin-catalog-sync-btn"));
    await waitFor(() => {
      const toastViewport = screen.getByTestId("admin-toast-viewport");
      expect(toastViewport.textContent).toContain("标准模型目录同步失败");
      expect(toastViewport.textContent).toContain("models.dev: offline");
      expect(toastViewport.querySelector('[data-toast-tone="error"]')).toBeTruthy();
    });
  });
});
