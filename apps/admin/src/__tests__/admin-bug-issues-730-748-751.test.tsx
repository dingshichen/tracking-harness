// @vitest-environment happy-dom
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { OrganizationSummary } from "@tracking-harness/protocol";
import {
  AdminControlCenterClient,
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession
} from "../api/admin-client.js";
import { App } from "../App.js";
import { AdminToastProvider } from "../components/AdminToast.js";
import { MyProfileView } from "../components/MyProfileView.js";
import { PolicyView } from "../components/PolicyView.js";
import {
  formatAuditActionLabel,
  formatAuditDetailKeyLabel,
  formatAuditDetailValue,
  formatSessionDeviceLabel
} from "../utils/labels.js";
import {
  makeMockAdminClient,
  makeOrg,
  makeTokens,
  now,
  registerAdminCleanup
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

describe("Admin Bug Fixes #730, #748, #751", () => {
  it("#748 defaults bypass_permissions off, shows risk & scope callout, requires confirmation modal before saving, and formats audit details in Chinese", async () => {
    const baseOrg: OrganizationSummary = {
      ...makeOrg(),
      name: "安全测试组织",
      defaultPermissionMode: "auto",
      allowedPermissionModes: ["auto", "manual", "accept_edits", "plan"]
    };
    const updateOrgSpy = vi.fn(async (patch: Record<string, unknown>) => ({
      ...baseOrg,
      ...patch
    }));
    const client = makeMockAdminClient({
      getOrganization: vi.fn(async () => baseOrg),
      updateOrganization: updateOrgSpy as unknown as AdminControlCenterClient["updateOrganization"]
    });

    render(
      <AdminToastProvider>
        <PolicyView client={client} canWrite isPlatformAdmin />
      </AdminToastProvider>
    );

    const bypassToggle = await screen.findByTestId("policy-mode-toggle-bypass_permissions");
    expect(bypassToggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByTestId("policy-bypass-risk-banner")).toBeNull();

    // 开启「跳过权限」后立即展示风险与组织范围提示
    fireEvent.click(bypassToggle);
    expect(bypassToggle.getAttribute("aria-checked")).toBe("true");
    const riskBanner = screen.getByTestId("policy-bypass-risk-banner");
    expect(riskBanner.textContent).toContain("安全测试组织");
    expect(riskBanner.textContent).toContain("审计日志");

    // 点击保存弹出确认弹窗，未确认前不会提交 API
    fireEvent.click(screen.getByRole("button", { name: "保存组织策略" }));
    const confirmModal = await screen.findByTestId("policy-bypass-confirm-modal");
    expect(confirmModal.textContent).toContain("安全测试组织");
    expect(confirmModal.textContent).toContain("工具");
    expect(updateOrgSpy).not.toHaveBeenCalled();

    // 取消弹窗不会提交
    fireEvent.click(within(confirmModal).getByTestId("policy-bypass-confirm-cancel"));
    await waitFor(() => {
      expect(screen.queryByTestId("policy-bypass-confirm-modal")).toBeNull();
    });
    expect(updateOrgSpy).not.toHaveBeenCalled();

    // 再次点击保存，勾选风险确认开关后提交，携带 confirmBypassPermissions: true
    fireEvent.click(screen.getByRole("button", { name: "保存组织策略" }));
    const modal2 = await screen.findByTestId("policy-bypass-confirm-modal");
    const submitBtn = within(modal2).getByTestId(
      "policy-bypass-confirm-submit"
    ) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    fireEvent.click(within(modal2).getByTestId("policy-bypass-confirm-switch"));
    expect(submitBtn.disabled).toBe(false);
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(updateOrgSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          confirmBypassPermissions: true,
          allowedPermissionModes: expect.arrayContaining(["bypass_permissions"])
        })
      );
    });

    // 审计中文化映射检查
    expect(formatAuditActionLabel("auth.refresh")).toBe("刷新登录会话");
    expect(formatAuditDetailKeyLabel("previousAllowedPermissionModes")).toBe("原允许的权限模式");
    expect(formatAuditDetailKeyLabel("confirmationResult")).toBe("风险确认结果");
    expect(formatAuditDetailValue("confirmationResult", "confirmed")).toBe("已确认");
    expect(formatAuditDetailValue("confirmationResult", "rejected")).toBe("未确认（已拦截）");
  });

  it("#730 & #751 fixes MyProfileView layout, dirty/required button guards, static org text, Bootstrap Console localization, inline revoke confirm, and error/retry states", async () => {
    const tokens = makeTokens("org_admin");
    let failList = true;
    let failRevoke = true;
    const listMySessionsSpy = vi.fn(async () => {
      if (failList) {
        throw new Error("数据库连接超时");
      }
      return {
        items: [
          {
            id: "sess-boot",
            userId: tokens.user.id,
            activeOrgId: tokens.activeOrg.id,
            deviceLabel: "Bootstrap Console",
            sessionKind: "bootstrap" as const,
            ipAddress: "127.0.0.1",
            createdAt: now,
            lastSeenAt: now,
            expiresAt: "2099-01-01T00:00:00.000Z",
            revokedAt: null
          },
          {
            id: "sess-current",
            userId: tokens.user.id,
            activeOrgId: tokens.activeOrg.id,
            deviceLabel: "Control Center Portal",
            sessionKind: "standard" as const,
            ipAddress: "10.0.0.2",
            createdAt: now,
            lastSeenAt: now,
            expiresAt: "2099-01-01T00:00:00.000Z",
            revokedAt: null
          }
        ],
        total: 2
      };
    });
    const revokeMySessionSpy = vi.fn(async () => {
      if (failRevoke) {
        throw new Error("下线服务暂时不可用");
      }
      return { revoked: true };
    });

    const client = makeMockAdminClient({
      listMySessions: listMySessionsSpy as unknown as AdminControlCenterClient["listMySessions"],
      revokeMySession: revokeMySessionSpy as unknown as AdminControlCenterClient["revokeMySession"]
    });

    render(
      <AdminToastProvider>
        <MyProfileView
          client={client}
          user={tokens.user}
          activeOrg={tokens.activeOrg}
          orgRole="org_admin"
          organizations={tokens.organizations}
          currentSessionId="sess-current"
          onUserUpdated={vi.fn()}
          onSwitchOrganization={vi.fn(async () => {})}
        />
      </AdminToastProvider>
    );

    // 1. 页头标准刷新键、单组织纯静态文本、移除常态绿「正常」胶囊、双栏 items-start
    expect(screen.getByTestId("my-profile-refresh-btn")).toBeTruthy();
    expect(screen.getByTestId("profile-active-org-static").textContent).toContain(
      tokens.activeOrg.name
    );
    expect(screen.queryByText("正常")).toBeNull();
    expect(screen.getByTestId("my-profile-forms-grid").className).toContain("items-start");

    // 2. 未改动资料且空密码时两颗主按钮均为禁用态
    const saveProfileBtn = screen.getByRole("button", { name: "保存资料" }) as HTMLButtonElement;
    const updatePwdBtn = screen.getByRole("button", { name: "更新密码" }) as HTMLButtonElement;
    expect(saveProfileBtn.disabled).toBe(true);
    expect(updatePwdBtn.disabled).toBe(true);

    // 改动资料后「保存资料」启用，填全密码后「更新密码」启用
    fireEvent.change(screen.getByLabelText("个人显示名称"), { target: { value: "新名字" } });
    expect(saveProfileBtn.disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("当前密码"), { target: { value: "OldPass123!" } });
    fireEvent.change(screen.getByLabelText("新密码"), { target: { value: "NewPass123!" } });
    fireEvent.change(screen.getByLabelText("确认新密码"), { target: { value: "NewPass123!" } });
    expect(updatePwdBtn.disabled).toBe(false);

    // 3. 加载失败展示真实错误与重试按钮，不误显示「没有匹配的结果」
    const loadErr = await screen.findByTestId("my-sessions-load-error");
    expect(loadErr.textContent).toContain("数据库连接超时");
    expect(screen.queryByText("没有匹配的结果")).toBeNull();

    // 点击重试后正常渲染 divide-y 无套娃列表，且 Bootstrap Console 中文化 + 引导会话标注
    failList = false;
    fireEvent.click(screen.getByTestId("my-sessions-retry-btn"));
    const listEl = await screen.findByTestId("my-sessions-list");
    expect(listEl.className).toContain("divide-y");
    const bootRow = within(listEl).getByTestId("my-session-row-sess-boot");
    expect(bootRow.textContent).toContain("初始化引导控制台");
    expect(bootRow.textContent).toContain("引导会话");
    expect(bootRow.textContent).not.toContain("Bootstrap Console");
    expect(formatSessionDeviceLabel("Bootstrap Console")).toBe("初始化引导控制台");

    // 4. 高危「下线」接入内联确认与来源/影响说明，失败后展示错误与重试入口
    fireEvent.click(within(bootRow).getByTestId("my-session-revoke-trigger-sess-boot"));
    const hint = within(bootRow).getByTestId("my-session-revoke-hint-sess-boot");
    expect(hint.textContent).toContain("初始化引导控制台");
    expect(hint.textContent).toContain("不影响当前设备");
    expect(revokeMySessionSpy).not.toHaveBeenCalled();

    const confirmWrap = within(bootRow).getByTestId("my-session-revoke-confirm-sess-boot");
    fireEvent.click(within(confirmWrap).getByRole("button", { name: /确认下线/ }));
    const revokeErr = await screen.findByTestId("my-session-revoke-error");
    expect(revokeErr.textContent).toContain("下线服务暂时不可用");

    // 点击失败条中的「重试」按钮可恢复完成下线
    failRevoke = false;
    fireEvent.click(screen.getByTestId("my-session-revoke-retry-btn"));
    await waitFor(() => {
      expect(revokeMySessionSpy).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId("my-session-revoke-error")).toBeNull();
    });
  });

  it("#751 auto-revokes one-time bootstrap session after SSO authorization completes", async () => {
    const challenge = "c".repeat(43);
    savePersistedAdminSession(null);
    window.history.replaceState(
      {},
      "",
      `/sso/authorize?client=web&redirect_uri=${encodeURIComponent("http://127.0.0.1:17723/auth/callback")}&code_challenge=${challenge}&code_challenge_method=S256&state=state-boot-751`
    );

    const logoutSpy = vi.fn(async () => ({ ok: true }));
    const authorizeSsoSpy = vi.fn(async () => ({
      code: "sso_code_boot_751",
      state: "state-boot-751",
      redirectUri: "http://127.0.0.1:17723/auth/callback",
      expiresInSec: 120
    }));
    const bootTokens = makeTokens("org_admin");
    const mockClient = makeMockAdminClient({
      getAuthStatus: vi.fn(async () => ({
        initialized: false,
        oidcEnabled: false,
        registrationAllowed: false
      })),
      bootstrapAdmin: vi.fn(async () => bootTokens),
      authorizeSso: authorizeSsoSpy,
      logout: logoutSpy
    });
    const redirectSpy = vi.fn();

    render(<App initialClient={mockClient} onSsoRedirect={redirectSpy} />);
    await screen.findByTestId("admin-login-view");

    fireEvent.change(screen.getByLabelText("邮箱"), {
      target: { value: "admin@boot.test" }
    });
    fireEvent.change(screen.getByLabelText("密码"), {
      target: { value: "Password123!" }
    });
    const submitBtn = await screen.findByRole("button", { name: "初始化并授权返回" });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(authorizeSsoSpy).toHaveBeenCalledTimes(1);
      expect(logoutSpy).toHaveBeenCalledTimes(1);
      expect(redirectSpy).toHaveBeenCalledWith(
        expect.stringContaining("code=sso_code_boot_751")
      );
    });
  });
});
