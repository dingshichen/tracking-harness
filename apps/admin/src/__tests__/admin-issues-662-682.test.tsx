// @vitest-environment happy-dom
import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  AuthTokensResponse,
  CloudSessionSpaceSummary,
  ControlProviderSummary,
  ModelCatalogEntry,
  OrgMcpCatalogItem,
  OrganizationSummary
} from "@tracking-harness/protocol";
import {
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession,
  type AdminControlCenterClient
} from "../api/admin-client.js";
import { App } from "../App.js";
import { AdminToastProvider, useAdminToast } from "../components/AdminToast.js";
import { McpCatalogView } from "../components/McpCatalogView.js";
import { ModelMetadataEditor } from "../components/ModelMetadataEditor.js";
import { OrgProviderEditorForm } from "../components/OrgProviderEditorForm.js";
import { PolicyView } from "../components/PolicyView.js";
import {
  createDeferred,
  makeMockAdminClient,
  makeOrg,
  makeTokens,
  now,
  registerAdminCleanup,
  selectCustomSelectOption
} from "./helpers/admin-test-helpers.js";

/**
 * Issue #662 与 #682 专项回归测试：
 * - #662: PolicyView 黑名单草稿自动合入、数值字符串草稿与语义校验、页头刷新按钮；
 *         ModelMetadataEditor submit 校验、切目录重置零定价/名称/推理态；
 *         OrgProviderEditorForm Base URL 格式校验
 * - #682: App 运行数据巡检 inspectWorkspaceId 清理、切组织内存态 refreshToken 回退与 Toast 清理、getMe 按 orgId 刷新、窄屏侧栏抽屉；
 *         AdminToast hover/focus 独立暂停位与相同消息合并去重；
 *         McpCatalogView 首屏加载态、弹窗表单、Switch 原语、单枚状态徽章、纯空格拦截与稳定键值行 ID / aria-pressed
 * @author ding.shichen
 */

registerAdminCleanup();

describe("Issue #662: PolicyView, ModelMetadataEditor & OrgProviderEditorForm", () => {
  it("counts toolPatternDraft as dirty, auto-merges blacklist draft on save, validates numeric bounds, and refreshes via header button", async () => {
    const initialOrg: OrganizationSummary = {
      ...makeOrg(),
      deniedTools: ["delete"],
      maxRunningSessionSpaces: 10,
      maxRetainedSessionSpaces: 30,
      sessionSpaceRetentionDays: 14,
      sessionSpaceIdleTimeoutMinutes: 30,
      maxBrowserSlots: 5,
      browserLeaseIdleTimeoutSec: 300,
      browserTakeoverTimeoutSec: 600
    };
    const getOrganizationSpy = vi.fn(async () => initialOrg);
    const updateOrganizationSpy = vi.fn(async (patch: Partial<OrganizationSummary>) => ({
      ...initialOrg,
      ...patch,
      deniedTools: patch.deniedTools ?? initialOrg.deniedTools
    }));
    const client = makeMockAdminClient({
      getOrganization: getOrganizationSpy,
      updateOrganization: updateOrganizationSpy as AdminControlCenterClient["updateOrganization"]
    });

    render(
      <AdminToastProvider>
        <PolicyView client={client} canWrite />
      </AdminToastProvider>
    );

    const view = await screen.findByTestId("admin-policy-view");
    const saveBar = await within(view).findByTestId("policy-save-bar");
    expect(within(saveBar).queryByRole("button", { name: "保存组织策略" })).toBeNull();

    // 1. 页头刷新按钮可手动重载组织策略
    fireEvent.click(within(saveBar).getByTestId("policy-refresh-btn"));
    await waitFor(() => {
      expect(getOrganizationSpy).toHaveBeenCalledTimes(2);
    });

    // 2. 在黑名单草稿输入规则但不点「添加规则」，即刻进入脏态并在保存时自动解析去重合入
    const draftInput = within(view).getByTestId("policy-denied-tools-input") as HTMLInputElement;
    fireEvent.change(draftInput, { target: { value: "execute, delete, mcp__danger_*" } });
    expect(within(saveBar).getByText("存在未保存变更")).toBeTruthy();
    expect(within(view).getByTestId("policy-denied-tools-draft-hint")).toBeTruthy();
    const saveBtn = within(saveBar).getByRole("button", { name: "保存组织策略" }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);

    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(updateOrganizationSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          deniedTools: ["delete", "execute", "mcp__danger_*"]
        })
      );
    });
    expect(screen.getByTestId("admin-toast-viewport").textContent).toContain("已自动合入 2 条黑名单草稿");
    expect(draftInput.value).toBe("");
    expect(within(saveBar).queryByRole("button", { name: "保存组织策略" })).toBeNull();

    // 3. 展开资源与保留：清空数值框不秒变 0，拦截空值与 maxRunning > maxSandboxes
    fireEvent.click(within(view).getByTestId("policy-section-resources-toggle"));
    const maxRunningInput = within(view).getByLabelText("最大同时运行会话空间数") as HTMLInputElement;
    const maxSandboxesInput = within(view).getByLabelText("最大保留会话空间数") as HTMLInputElement;

    fireEvent.change(maxRunningInput, { target: { value: "" } });
    expect(maxRunningInput.value).toBe("");
    fireEvent.click(within(saveBar).getByRole("button", { name: "保存组织策略" }));
    await waitFor(() => {
      expect(within(view).getByRole("alert").textContent).toContain("最大同时运行会话空间数不能为空");
    });
    expect(updateOrganizationSpy).toHaveBeenCalledTimes(1);

    fireEvent.change(maxRunningInput, { target: { value: "40" } });
    fireEvent.change(maxSandboxesInput, { target: { value: "20" } });
    fireEvent.click(within(saveBar).getByRole("button", { name: "保存组织策略" }));
    await waitFor(() => {
      expect(within(view).getByRole("alert").textContent).toContain(
        "最大同时运行会话空间数不能大于最大保留会话空间数"
      );
    });
    expect(updateOrganizationSpy).toHaveBeenCalledTimes(1);

    // 4. 修正为合法数值后成功提交
    fireEvent.change(maxRunningInput, { target: { value: "12" } });
    fireEvent.click(within(saveBar).getByRole("button", { name: "保存组织策略" }));
    await waitFor(() => {
      expect(updateOrganizationSpy).toHaveBeenCalledTimes(2);
      expect(updateOrganizationSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          maxRunningSessionSpaces: 12,
          maxRetainedSessionSpaces: 20
        })
      );
    });
  });

  it("validates ModelMetadataEditor via submit without silent clamping and resets zero price, auto label, and reasoning on catalog switch", async () => {
    const catalog: ModelCatalogEntry[] = [
      {
        id: "anthropic/claude-opus-4",
        vendor: "anthropic",
        vendorName: "Anthropic",
        modelKey: "claude-opus-4",
        name: "Claude Opus 4",
        aliases: [],
        suggestedProviderTypes: ["anthropic"],
        supportsVision: true,
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        supportsImageGeneration: false,
        supportsVideoGeneration: false,
        contextWindowTokens: 200_000,
        maxOutputTokens: 32_000,
        supportsReasoning: true,
        supportedReasoningEfforts: ["low", "medium", "high"],
        defaultReasoningEffort: "high",
        inputPricePerMtok: 15,
        outputPricePerMtok: 75,
        source: "merged",
        updatedAt: now
      },
      {
        id: "google/free-image-model",
        vendor: "google",
        vendorName: "Google",
        modelKey: "free-image-model",
        name: "Free Image Model",
        aliases: [],
        suggestedProviderTypes: ["google-genai"],
        supportsVision: false,
        inputModalities: ["text"],
        outputModalities: ["image"],
        supportsImageGeneration: true,
        supportsVideoGeneration: false,
        contextWindowTokens: 16_384,
        maxOutputTokens: 4_096,
        supportsReasoning: false,
        supportedReasoningEfforts: [],
        inputPricePerMtok: 0,
        outputPricePerMtok: 0,
        source: "openrouter",
        updatedAt: now
      }
    ];
    const onSubmitSpy = vi.fn();

    render(
      <ModelMetadataEditor
        mode="create"
        providerId="prov-1"
        providerType="openai"
        catalog={catalog}
        onSubmit={onSubmitSpy}
      />
    );

    const form = screen.getByTestId("admin-add-model-form-prov-1");
    const submitBtn = within(form).getByRole("button", { name: "添加模型" }) as HTMLButtonElement;
    expect(submitBtn.type).toBe("submit");

    fireEvent.change(within(form).getByLabelText("为 prov-1 添加模型 ID"), {
      target: { value: "custom-model" }
    });

    // 1. 先选高价推理目录模型，再换选 0 定价非推理目录模型 -> 价格、自动名称与推理状态全部显式重置
    selectCustomSelectOption(within(form).getByLabelText("选择关联知名模型"), "anthropic/claude-opus-4");
    expect((within(form).getByLabelText("输入$/Mtok") as HTMLInputElement).value).toBe("15");
    expect((within(form).getByLabelText("输出$/Mtok") as HTMLInputElement).value).toBe("75");
    expect((within(form).getByLabelText("为 prov-1 设置显示名称") as HTMLInputElement).value).toBe(
      "Claude Opus 4"
    );
    expect(within(form).getByLabelText("支持深度推理").getAttribute("aria-checked")).toBe("true");

    selectCustomSelectOption(within(form).getByLabelText("选择关联知名模型"), "google/free-image-model");
    expect((within(form).getByLabelText("输入$/Mtok") as HTMLInputElement).value).toBe("0");
    expect((within(form).getByLabelText("输出$/Mtok") as HTMLInputElement).value).toBe("0");
    expect((within(form).getByLabelText("为 prov-1 设置显示名称") as HTMLInputElement).value).toBe(
      "Free Image Model"
    );
    expect(within(form).getByLabelText("支持深度推理").getAttribute("aria-checked")).toBe("false");

    // 2. 越界值不静默改写，显示明确错误提示并阻止提交
    fireEvent.change(within(form).getByLabelText("最大上下文长度"), { target: { value: "512" } });
    fireEvent.click(submitBtn);
    expect(within(form).getByTestId("admin-model-editor-error").textContent).toContain("1024");
    expect(onSubmitSpy).not.toHaveBeenCalled();

    fireEvent.change(within(form).getByLabelText("最大上下文长度"), { target: { value: "16384" } });
    fireEvent.change(within(form).getByLabelText("单次最大生图张数"), { target: { value: "99" } });
    fireEvent.click(submitBtn);
    expect(within(form).getByTestId("admin-model-editor-error").textContent).toContain("16");
    expect(onSubmitSpy).not.toHaveBeenCalled();

    fireEvent.change(within(form).getByLabelText("单次最大生图张数"), { target: { value: "4" } });
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(onSubmitSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          modelKey: "custom-model",
          label: "Free Image Model",
          supportsReasoning: false,
          reasoningEffort: "off",
          inputPricePerMtok: 0,
          outputPricePerMtok: 0,
          imageGenerationConfig: { maxCount: 4 }
        })
      );
    });
  });

  it("validates http(s) Base URL format in OrgProviderEditorForm", async () => {
    const provider: ControlProviderSummary = {
      id: "prov-edit-1",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      type: "openai",
      name: "主线路",
      baseUrl: "https://api.openai.com/v1",
      apiKeyMasked: "sk-••••1234",
      hasApiKey: true,
      apiKeyEnv: "",
      enabled: true,
      remark: "",
      createdAt: now,
      updatedAt: now
    };
    const onSubmitSpy = vi.fn(async () => {});
    render(
      <OrgProviderEditorForm
        provider={provider}
        onSubmit={onSubmitSpy}
        onCancel={() => {}}
      />
    );

    const baseUrlInput = screen.getByLabelText("编辑组织供应商 Base URL");
    fireEvent.change(baseUrlInput, { target: { value: "ftp://invalid.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));

    expect(screen.getByRole("alert").textContent).toContain("http:// 或 https://");
    expect(onSubmitSpy).not.toHaveBeenCalled();

    fireEvent.change(baseUrlInput, { target: { value: "https://gateway.acme.example/v1" } });
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    await waitFor(() => {
      expect(onSubmitSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: "https://gateway.acme.example/v1"
        })
      );
    });
  });
});

describe("Issue #682: App navigation/org-switch/drawer, AdminToast & McpCatalogView", () => {
  it("clears inspectWorkspaceId on sidebar navigation, toggles mobile sidebar drawer, falls back to in-memory refreshToken, clears toasts, and refreshes getMe on org switch", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-initial-682"
    });

    const orgA: OrganizationSummary = { ...makeOrg(), id: "org-a", slug: "org-a", name: "组织 A" };
    const orgB: OrganizationSummary = { ...makeOrg(), id: "org-b", slug: "org-b", name: "组织 B" };
    const memberships = [
      { orgId: orgA.id, orgSlug: orgA.slug, orgName: orgA.name, role: "org_admin" as const },
      { orgId: orgB.id, orgSlug: orgB.slug, orgName: orgB.name, role: "org_admin" as const }
    ];
    const baseTokens = makeTokens("org_admin");
    const tokensA: AuthTokensResponse = {
      ...baseTokens,
      refreshToken: "rt-memory-a",
      activeOrg: orgA,
      organizations: memberships
    };
    const tokensB: AuthTokensResponse = {
      ...baseTokens,
      refreshToken: "rt-memory-b",
      activeOrg: orgB,
      organizations: memberships
    };

    const spaces: CloudSessionSpaceSummary[] = [
      {
        sessionId: "sess-space-1",
        orgId: "org-a",
        ownerUserId: "u-1",
        ownerEmail: "admin@example.com",
        ownerDisplayName: "Admin",
        title: "Space One",
        sessionStatus: "idle",
        spaceId: "csp_sess-space-1",
        spaceStatus: "running",
        sandboxImage: "tracking-harness-sandbox:latest",
        lastActiveAt: now,
        createdAt: now,
        updatedAt: now
      },
      {
        sessionId: "sess-space-2",
        orgId: "org-a",
        ownerUserId: "u-2",
        ownerEmail: "bob@example.com",
        ownerDisplayName: "Bob",
        title: "Space Two",
        sessionStatus: "idle",
        spaceId: "csp_sess-space-2",
        spaceStatus: "stopped",
        sandboxImage: "tracking-harness-sandbox:latest",
        lastActiveAt: now,
        createdAt: now,
        updatedAt: now
      }
    ];

    let currentOrg = orgA;
    const getRuntimeDetailSpy = vi.fn(async (sessionId: string) => ({
      sessionId,
      space: spaces.find((s) => s.sessionId === sessionId) ?? spaces[0]!,
      health: { ok: true, mode: "sandbox" as const },
      sessions: [],
      routines: [],
      artifacts: [],
      mcpServers: []
    }));
    const getMeSpy = vi.fn(async () => ({
      user: tokensA.user,
      activeOrg: currentOrg,
      orgRole: "org_admin" as const,
      organizations: memberships,
      currentSessionId: `sess-${currentOrg.id}`
    }));
    const refreshWithTokenSpy = vi.fn(async (_rt: string, targetOrgId?: string) => {
      if (targetOrgId === orgB.id) {
        currentOrg = orgB;
        return tokensB;
      }
      currentOrg = orgA;
      return tokensA;
    });

    const mockClient = makeMockAdminClient({
      refreshWithToken: refreshWithTokenSpy as AdminControlCenterClient["refreshWithToken"],
      getMe: getMeSpy,
      listSessionSpaces: vi.fn(async () => spaces),
      getSessionSpaceRuntimeDetail:
        getRuntimeDetailSpy as unknown as AdminControlCenterClient["getSessionSpaceRuntimeDetail"]
    });

    render(<App initialClient={mockClient} />);
    await screen.findByTestId("admin-overview-view");
    expect(getMeSpy).toHaveBeenCalledTimes(1);

    // 1. 窄屏侧栏抽屉开关与遮罩/Escape 关闭
    const aside = screen.getByLabelText("中控导航栏");
    const toggleBtn = screen.getByTestId("admin-sidebar-toggle");
    expect(aside.getAttribute("data-mobile-open")).toBe("false");
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggleBtn);
    expect(aside.getAttribute("data-mobile-open")).toBe("true");
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("admin-sidebar-backdrop")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(aside.getAttribute("data-mobile-open")).toBe("false");

    // 2. 从「会话空间」下钻至 sess-space-2 的「运行数据巡检」，再从侧栏主动点击「运行数据巡检」或切离后再进入均不再锁死 sess-space-2
    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByText("会话空间"));
    const row2 = await screen.findByTestId("admin-workspace-row-sess-space-2");
    fireEvent.click(within(row2).getByRole("button", { name: "运行数据" }));
    await waitFor(() => {
      expect(getRuntimeDetailSpy).toHaveBeenCalledWith("sess-space-2");
    });

    // 在运行数据巡检页直接再次点击侧栏「运行数据巡检」：清空 inspectWorkspaceId 并切回默认运行中空间 sess-space-1
    fireEvent.click(within(nav).getByText("运行数据巡检"));
    await waitFor(() => {
      expect(getRuntimeDetailSpy).toHaveBeenLastCalledWith("sess-space-1");
    });

    // 再次下钻 sess-space-2 后离开至总览再点回运行数据巡检，同样不锁死旧空间
    fireEvent.click(within(nav).getByText("会话空间"));
    const row2Again = await screen.findByTestId("admin-workspace-row-sess-space-2");
    fireEvent.click(within(row2Again).getByRole("button", { name: "运行数据" }));
    await waitFor(() => {
      expect(getRuntimeDetailSpy).toHaveBeenLastCalledWith("sess-space-2");
    });
    fireEvent.click(within(nav).getByText("总览"));
    await screen.findByTestId("admin-overview-view");
    fireEvent.click(within(nav).getByText("运行数据巡检"));
    await waitFor(() => {
      expect(getRuntimeDetailSpy).toHaveBeenLastCalledWith("sess-space-1");
    });

    // 3. 在组织 A 触发一条提示 Toast，随后清空 localStorage 模拟受限存储，切组织后回退至内存态 refreshToken、清空旧组织 Toast 并按 activeOrg.id 刷新 getMe
    fireEvent.click(within(nav).getByText("安全策略"));
    const policyView = await screen.findByTestId("admin-policy-view");
    fireEvent.change(within(policyView).getByLabelText("组织名称"), { target: { value: "   " } });
    fireEvent.click(within(policyView).getByRole("button", { name: "保存组织策略" }));
    await waitFor(() => {
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain("组织名称不能为空");
    });

    window.localStorage.clear();
    fireEvent.click(screen.getByTestId("admin-sidebar-brand"));
    const orgMenu = await screen.findByTestId("sidebar-org-switcher-menu");
    fireEvent.click(within(orgMenu).getByTestId("sidebar-org-option-org-b"));

    await waitFor(() => {
      expect(refreshWithTokenSpy).toHaveBeenCalledWith("rt-memory-a", "org-b");
      expect(getMeSpy).toHaveBeenCalledTimes(2);
    });
    const viewportText = screen.getByTestId("admin-toast-viewport").textContent ?? "";
    expect(viewportText).toContain("已切换至组织「组织 B」");
    expect(viewportText).not.toContain("组织名称不能为空");
  });

  it("shows Chinese error toast instead of silent return when both persisted and in-memory refreshToken are missing on org switch", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-boot-only"
    });
    const orgA: OrganizationSummary = { ...makeOrg(), id: "org-a", slug: "org-a", name: "组织 A" };
    const orgB: OrganizationSummary = { ...makeOrg(), id: "org-b", slug: "org-b", name: "组织 B" };
    const memberships = [
      { orgId: orgA.id, orgSlug: orgA.slug, orgName: orgA.name, role: "org_admin" as const },
      { orgId: orgB.id, orgSlug: orgB.slug, orgName: orgB.name, role: "org_admin" as const }
    ];
    const tokensWithoutRefresh: AuthTokensResponse = {
      ...makeTokens("org_admin"),
      refreshToken: "",
      activeOrg: orgA,
      organizations: memberships
    };
    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => tokensWithoutRefresh)
    });

    render(<App initialClient={mockClient} />);
    await screen.findByTestId("admin-overview-view");
    window.localStorage.clear();

    fireEvent.click(screen.getByTestId("admin-sidebar-brand"));
    const orgMenu = await screen.findByTestId("sidebar-org-switcher-menu");
    fireEvent.click(within(orgMenu).getByTestId("sidebar-org-option-org-b"));

    await waitFor(() => {
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain("当前会话凭证不可用");
    });
  });

  it("separates hover and focus pause flags and deduplicates concurrent identical messages in AdminToast", () => {
    vi.useFakeTimers();
    try {
      const Probe: React.FC = () => {
        const toast = useAdminToast();
        return (
          <div>
            <button type="button" onClick={() => toast.error("网络连接失败")}>
              发错误
            </button>
            <button
              type="button"
              onClick={() => {
                toast.error("并发接口报错");
                toast.error("并发接口报错");
                toast.error("并发接口报错");
              }}
            >
              并发同错
            </button>
          </div>
        );
      };
      render(
        <AdminToastProvider>
          <Probe />
        </AdminToastProvider>
      );

      // 1. hover + focus 独立状态位：blur 时若仍 hover 不提前消失；mouseleave 后若已 blur 才恢复倒计时
      fireEvent.click(screen.getByRole("button", { name: "发错误" }));
      const toastItem = screen.getByTestId("admin-toast-item");
      const closeBtn = within(toastItem).getByRole("button", { name: "关闭通知" });

      fireEvent.mouseEnter(toastItem);
      fireEvent.focus(closeBtn);
      fireEvent.blur(closeBtn);
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      // 鼠标仍在悬停，不应消失
      expect(screen.getByTestId("admin-toast-item")).toBeTruthy();

      // 反之：再次聚焦后鼠标离开，因焦点未释放仍应保持暂停
      fireEvent.focus(closeBtn);
      fireEvent.mouseLeave(toastItem);
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(screen.getByTestId("admin-toast-item")).toBeTruthy();

      // 两者都释放后按剩余时间自动消失
      fireEvent.blur(closeBtn);
      act(() => {
        vi.advanceTimersByTime(6_500);
      });
      expect(screen.queryByTestId("admin-toast-item")).toBeNull();

      // 2. 并发相同 tone + message 合并去重为 1 条并展示计数，且刷新计时
      fireEvent.click(screen.getByRole("button", { name: "并发同错" }));
      const items = screen.getAllByTestId("admin-toast-item");
      expect(items).toHaveLength(1);
      expect(within(items[0]!).getByTestId("admin-toast-count").textContent).toBe("×3");

      // 过了 4 秒后再触发一次同样报错，刷新 6 秒倒计时（再过 4 秒仍存活）
      act(() => {
        vi.advanceTimersByTime(4_000);
      });
      fireEvent.click(screen.getByRole("button", { name: "并发同错" }));
      act(() => {
        vi.advanceTimersByTime(4_000);
      });
      expect(screen.getAllByTestId("admin-toast-item")).toHaveLength(1);
      expect(within(screen.getByTestId("admin-toast-item")).getByTestId("admin-toast-count").textContent).toBe("×6");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows initial loading state, renders single status badge + text metadata, uses modal + Switch + stable KV keys + aria-pressed, and blocks whitespace name in McpCatalogView", async () => {
    const initialLoad = createDeferred<OrgMcpCatalogItem[]>();
    const upsertSpy = vi.fn(async () => ({
      id: "org_mcp_new",
      orgId: "org-1",
      name: "GitHub MCP",
      description: "",
      category: "developer" as const,
      transport: "stdio" as const,
      command: "npx",
      args: [],
      env: {},
      secretEnvKeys: [],
      url: null,
      headers: {},
      secretHeaderKeys: [],
      enabled: true,
      createdAt: now,
      updatedAt: now
    }));
    const item: OrgMcpCatalogItem = {
      id: "org_mcp_1",
      orgId: "org-1",
      name: "企业 GitHub",
      description: "代码仓库检索",
      category: "developer",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: { GITHUB_TOKEN: "••••1234", ORG: "acme" },
      secretEnvKeys: ["GITHUB_TOKEN"],
      url: null,
      headers: {},
      secretHeaderKeys: [],
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    const listSpy = vi
      .fn<() => Promise<OrgMcpCatalogItem[]>>()
      .mockImplementationOnce(() => initialLoad.promise)
      .mockImplementation(async () => [item]);

    const client = makeMockAdminClient({
      listOrgMcpCatalog: listSpy,
      upsertOrgMcpCatalogItem: upsertSpy
    });

    render(
      <AdminToastProvider>
        <McpCatalogView client={client} canWrite />
      </AdminToastProvider>
    );

    // 1. 首屏请求未完成时展示加载态，绝不闪空态
    expect(screen.getByTestId("admin-mcp-catalog-loading")).toBeTruthy();
    expect(screen.queryByText(/暂无组织推荐 MCP 连接器/)).toBeNull();

    initialLoad.resolve([item]);
    const row = await screen.findByTestId("admin-mcp-catalog-item-org_mcp_1");

    // 2. 单行精简为 1 枚状态徽章 + 纯文本元数据行
    expect(row.querySelectorAll("[data-status-tone]")).toHaveLength(1);
    const metaText = within(row).getByTestId("admin-mcp-catalog-meta-org_mcp_1").textContent ?? "";
    expect(metaText).toContain("Stdio");
    expect(metaText).toContain("开发协作");
    expect(metaText).toContain("2 个环境变量");

    // 3. 点击「发布推荐 MCP」弹出 AdminModal，且使用 Switch 原语（无原生 checkbox）
    fireEvent.click(screen.getByRole("button", { name: "发布推荐 MCP" }));
    const modal = await screen.findByTestId("admin-mcp-catalog-modal");
    expect(modal.querySelector('input[type="checkbox"]')).toBeNull();
    expect(within(modal).getByRole("switch", { name: "立即向组织成员发布并启用" })).toBeTruthy();

    // 4. 拦截纯空格名称提交
    fireEvent.change(within(modal).getByLabelText("MCP 目录名称"), { target: { value: "   " } });
    fireEvent.change(within(modal).getByLabelText("MCP 目录命令"), { target: { value: "npx" } });
    fireEvent.click(within(modal).getByRole("button", { name: "发布目录项" }));
    expect(within(modal).getByTestId("admin-mcp-catalog-form-error").textContent).toContain("连接器名称");
    expect(upsertSpy).not.toHaveBeenCalled();

    // 5. 键值行使用稳定 id Key 且敏感锁图标具备 aria-pressed
    fireEvent.click(within(modal).getByRole("button", { name: "添加环境变量" }));
    fireEvent.click(within(modal).getByRole("button", { name: "添加环境变量" }));
    const rowsBefore = Array.from(modal.querySelectorAll("[data-row-id]"));
    expect(rowsBefore).toHaveLength(2);
    const secondRowId = rowsBefore[1]!.getAttribute("data-row-id");
    expect(secondRowId).toBeTruthy();

    const lockBtn1 = within(modal).getByRole("button", { name: "切换敏感标记 1" });
    expect(lockBtn1.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(lockBtn1);
    expect(lockBtn1.getAttribute("aria-pressed")).toBe("true");

    // 删除第 1 行后，原本的第 2 行保持其稳定 data-row-id
    fireEvent.click(within(modal).getByRole("button", { name: "删除键值项 1" }));
    const rowsAfter = Array.from(modal.querySelectorAll("[data-row-id]"));
    expect(rowsAfter).toHaveLength(1);
    expect(rowsAfter[0]!.getAttribute("data-row-id")).toBe(secondRowId);
  });
});
