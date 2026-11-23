/**
 * OIDC / OAuth2 企业身份源预留扩展接口。
 * 第一期主流程使用本地账号密码认证，后续通过实现该接口接入外部 IdP。
 * @author ding.shichen
 */
export interface OidcProviderConfig {
  id: string;
  name: string;
  issuer: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  scopes: string[];
  enabled: boolean;
}

export interface OidcIdentityProfile {
  issuer: string;
  subject: string;
  email: string;
  displayName?: string;
}

export interface IOidcAuthProvider {
  readonly id: string;
  isEnabled(): boolean;
  buildAuthorizationUrl(state: string, nonce: string): Promise<string>;
  exchangeCodeForProfile(code: string): Promise<OidcIdentityProfile>;
}

export class DisabledOidcAuthProvider implements IOidcAuthProvider {
  readonly id = "oidc-disabled";

  isEnabled(): boolean {
    return false;
  }

  async buildAuthorizationUrl(): Promise<string> {
    throw new Error("OIDC authentication is not configured in this deployment.");
  }

  async exchangeCodeForProfile(): Promise<OidcIdentityProfile> {
    throw new Error("OIDC authentication is not configured in this deployment.");
  }
}
