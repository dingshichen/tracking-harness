import React, { useMemo, useState } from "react";
import { ArrowRight, CheckCircle2, Globe, Laptop, Loader2, LogOut, ShieldCheck, X } from "lucide-react";
import type {
  OrganizationSummary,
  OrgMembershipItem,
  OrgRole,
  AuthUser,
  SsoClientType
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button, Select } from "@tracking-harness/ui/primitives";
import { formatOrgRoleLabel, formatPlatformRoleLabel } from "../utils/labels.js";
import { StatusBadge } from "./AdminPrimitives.js";

export interface SsoAuthorizeParams {
  clientType: SsoClientType;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  state: string;
  deviceLabel?: string;
}

export function parseSsoAuthorizeParams(loc: Pick<Location, "pathname" | "search">): {
  isSsoRoute: boolean;
  params: SsoAuthorizeParams | null;
  parseError: string | null;
} {
  const sp = new URLSearchParams(loc.search);
  const isSsoRoute = loc.pathname === "/sso/authorize" || sp.get("sso") === "1";
  if (!isSsoRoute) {
    return { isSsoRoute: false, params: null, parseError: null };
  }

  const clientRaw = sp.get("client") ?? sp.get("clientType");
  const redirectUri = sp.get("redirect_uri")?.trim() ?? "";
  const codeChallenge = sp.get("code_challenge")?.trim() ?? "";
  const method = sp.get("code_challenge_method")?.trim() || "S256";
  const state = sp.get("state")?.trim() ?? "";
  const deviceLabel = sp.get("device_label")?.trim() || undefined;

  if (clientRaw !== "desktop" && clientRaw !== "web") {
    return {
      isSsoRoute: true,
      params: null,
      parseError: "缺少或无效的 SSO client 参数（仅支持 desktop 或 web）。"
    };
  }
  if (!redirectUri || !codeChallenge || !state) {
    return {
      isSsoRoute: true,
      params: null,
      parseError: "SSO 授权请求参数不完整（缺少 redirect_uri、code_challenge 或 state）。"
    };
  }
  if (method !== "S256") {
    return {
      isSsoRoute: true,
      params: null,
      parseError: "仅支持 PKCE S256 校验方式。"
    };
  }

  try {
    const parsed = new URL(redirectUri);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        isSsoRoute: true,
        params: null,
        parseError: "无效的 redirect_uri 协议。"
      };
    }
  } catch {
    return {
      isSsoRoute: true,
      params: null,
      parseError: "redirect_uri 格式不正确。"
    };
  }

  return {
    isSsoRoute: true,
    params: {
      clientType: clientRaw,
      redirectUri,
      codeChallenge,
      codeChallengeMethod: "S256",
      state,
      deviceLabel
    },
    parseError: null
  };
}

/**
 * 浏览器已登录态下的 SSO 一键授权确认页面（支持多组织选择、切换账号与拒绝授权）。
 * @author ding.shichen
 */
export const SsoAuthorizeView: React.FC<{
  client: AdminControlCenterClient;
  params: SsoAuthorizeParams;
  user: AuthUser;
  activeOrg: OrganizationSummary;
  orgRole: OrgRole;
  organizations: OrgMembershipItem[];
  onSwitchAccount: () => Promise<void>;
  onRedirect: (targetUrl: string) => void;
}> = ({
  client,
  params,
  user,
  activeOrg,
  orgRole,
  organizations,
  onSwitchAccount,
  onRedirect
}) => {
  const [selectedOrgId, setSelectedOrgId] = useState(activeOrg.id);
  const [submitting, setSubmitting] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const redirectOrigin = useMemo(() => {
    try {
      return new URL(params.redirectUri).origin;
    } catch {
      return params.redirectUri;
    }
  }, [params.redirectUri]);

  const selectedMembership =
    organizations.find((o) => o.orgId === selectedOrgId) ?? organizations[0];
  const displayRole = selectedMembership?.role ?? orgRole;

  const handleConfirm = async () => {
    setError(null);
    setSubmitting(true);
    try {
      const authRes = await client.authorizeSso({
        clientType: params.clientType,
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        codeChallengeMethod: params.codeChallengeMethod,
        state: params.state,
        deviceLabel: params.deviceLabel,
        orgId: selectedOrgId
      });
      const callbackUrl = new URL(authRes.redirectUri);
      callbackUrl.searchParams.set("code", authRes.code);
      callbackUrl.searchParams.set("state", authRes.state);
      setCompleted(true);
      onRedirect(callbackUrl.toString());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeny = () => {
    const callbackUrl = new URL(params.redirectUri);
    callbackUrl.searchParams.set("error", "access_denied");
    callbackUrl.searchParams.set("error_description", "用户在浏览器中取消了授权。");
    callbackUrl.searchParams.set("state", params.state);
    onRedirect(callbackUrl.toString());
  };

  const handleSwitch = async () => {
    setSwitching(true);
    try {
      await onSwitchAccount();
    } finally {
      setSwitching(false);
    }
  };

  if (completed) {
    return (
      <div
        data-testid="sso-authorize-completed"
        className="flex min-h-screen w-screen items-center justify-center p-6 bg-canvas text-fg"
      >
        <div
          className="w-full max-w-md space-y-3 rounded-2xl p-6 text-center shadow-xl bg-elevated border border-strong"
        >
          <CheckCircle2 className="mx-auto h-9 w-9 text-success" />
          <h1 className="font-editorial text-lg font-semibold">授权成功，正在跳转回应用</h1>
          <p className="text-xs text-fg-secondary">
            如果没有自动跳转或关闭，请手动切换回 Tracking Harness 客户端。
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="sso-authorize-confirm"
      className="flex min-h-screen w-screen items-center justify-center p-6 bg-canvas text-fg"
    >
      <div
        className="w-full max-w-md space-y-5 rounded-2xl p-6 shadow-xl bg-elevated border border-strong"
      >
        <div className="flex items-center gap-3">
          <div
            className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent-soft text-accent"
          >
            {params.clientType === "desktop" ? (
              <Laptop className="h-5 w-5" />
            ) : (
              <Globe className="h-5 w-5" />
            )}
          </div>
          <div>
            <h1 className="font-editorial text-lg font-semibold">授权登录 Tracking Harness</h1>
            <p className="text-xs text-fg-secondary">
              {params.clientType === "desktop" ? "桌面客户端" : "Web 工作台"} 请求验证您的账号身份
            </p>
          </div>
        </div>

        <div
          className="space-y-3 rounded-xl p-4 bg-sidebar border border-subtle"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <div
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-bold text-on-solid bg-accent"
              >
                {(user.displayName || user.email).slice(0, 1).toUpperCase()}
              </div>
              <div className="min-w-0">
                <div className="truncate text-xs font-semibold">{user.displayName}</div>
                <div className="font-code truncate text-[11px] text-fg-muted">
                  {user.email}
                </div>
              </div>
            </div>
            <StatusBadge
              tone={displayRole === "member" ? "neutral" : "accent"}
              label={
                user.platformRole === "platform_admin"
                  ? formatPlatformRoleLabel(user.platformRole)
                  : formatOrgRoleLabel(displayRole)
              }
            />
          </div>

          {organizations.length > 1 ? (
            <div>
              <label
                htmlFor="sso-org-select"
                className="mb-1 block text-[11px] font-medium text-fg-secondary"
              >
                选择登录组织
              </label>
              <Select
                id="sso-org-select"
                value={selectedOrgId}
                onChange={(e) => setSelectedOrgId(e.target.value)}
                fullWidth
              >
                {organizations.map((org) => (
                  <option key={org.orgId} value={org.orgId}>
                    {org.orgName}（{formatOrgRoleLabel(org.role)}）
                  </option>
                ))}
              </Select>
            </div>
          ) : (
            <div className="flex items-center justify-between text-[11px] text-fg-secondary">
              <span>所属组织</span>
              <span className="font-medium">{activeOrg.name}</span>
            </div>
          )}

          <div
            className="flex items-center justify-between pt-2 text-[11px] border-t border-subtle text-fg-muted"
          >
            <span>回调目标</span>
            <span className="font-code truncate max-w-[240px]">{redirectOrigin}</span>
          </div>
        </div>

        <div className="flex items-start gap-2 text-[11px] text-fg-secondary">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
          <span>
            授权后将为您签发独立设备会话，用于同步工作区、组织模型与个人用量配额。您随时可在中控门户下线该设备。
          </span>
        </div>

        {error && (
          <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
            {error}
          </div>
        )}

        <div className="space-y-2">
          <Button
            variant="primary"
            size="md"
            data-testid="sso-confirm-authorize-btn"
            disabled={submitting || switching}
            onClick={() => void handleConfirm()}
            className="w-full gap-2 px-4 py-2.5 font-semibold"
          >
            {submitting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <ArrowRight className="h-3.5 w-3.5" />
            )}
            <span>以 {user.displayName} 继续并授权</span>
          </Button>

          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              size="md"
              disabled={submitting || switching}
              onClick={() => void handleSwitch()}
              className="flex-1 bg-sidebar px-3"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>切换其他账号</span>
            </Button>
            <Button
              variant="ghost"
              size="md"
              disabled={submitting || switching}
              onClick={handleDeny}
              className="gap-1 px-3 text-danger hover:bg-danger/10 hover:text-danger"
            >
              <X className="h-3.5 w-3.5" />
              <span>拒绝授权</span>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
};
