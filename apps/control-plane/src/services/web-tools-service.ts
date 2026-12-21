import dns from "node:dns/promises";
import net from "node:net";
import {
  DEFAULT_ORG_WEB_TOOLS_SETTINGS,
  OrgWebToolsSettingsPatchSchema,
  OrgWebToolsSettingsSchema,
  WEB_TOOLS_PROVIDER_CATALOG,
  evaluateWebDomainPolicy,
  isRestrictedIpAddress,
  matchToolPermissionPattern,
  normalizeWebHostname,
  validatePublicWebUrl,
  type ManagedWebToolsRuntimeConfig,
  type OrgWebToolsSettings,
  type OrgWebToolsSettingsPatch,
  type PlatformRole,
  type WebFetchRequest,
  type WebFetchResponse,
  type WebSearchRequest,
  type WebSearchResponse,
  type WebToolCredentialSource,
  type WebToolLogStatus,
  type WebToolName,
  type WebToolProviderCheckResult,
  type WebToolProviderSummary,
  type WebToolProviderUpsertInput,
  type WebToolUsageLogRecord,
  type WebToolUsageStats,
  type WebToolsProviderType
} from "@tracking-harness/protocol";
import type { LlmExecutionTokenPayload } from "../auth/auth-service.js";
import type { ControlPlaneDatabase } from "../db/client.js";
import { decryptSecret, encryptSecret, maskApiKey } from "../db/crypto.js";
import { escapeSqlLikePattern, parsePaginationParams } from "../db/pagination.js";
import { HttpError, newId, toIso, toNullableIso, toNum } from "../errors.js";
import {
  assertAllowedProviderApiKeyEnvName,
  assertProviderApiKeyEnvAllowed,
  resolveSafeProviderEnv
} from "./env-secret-policy.js";
import { DeepSeekWebToolsAdapter } from "../web-tools/deepseek-adapter.js";
import {
  WebToolsAdapterRegistry,
  WebToolsUpstreamError,
  type IWebToolsProviderAdapter
} from "../web-tools/web-tools-adapter.js";
import type { AuditService } from "./audit-service.js";
import type { OrgUserService } from "./org-user-service.js";

interface WebToolProviderRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  name: string;
  type: WebToolsProviderType;
  base_url: string | null;
  credential_source: WebToolCredentialSource;
  linked_llm_provider_id: string | null;
  linked_llm_provider_name?: string | null;
  api_key_encrypted: string | null;
  api_key_masked: string | null;
  api_key_env: string | null;
  extra_config_json: unknown;
  enabled: boolean;
  remark: string | null;
  last_checked_at: unknown;
  last_check_status: "ok" | "error" | null;
  last_check_latency_ms: number | null;
  created_at: unknown;
  updated_at: unknown;
}

interface LinkedLlmProviderRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  scope: string;
  name: string;
  type: string;
  base_url: string | null;
  api_key_encrypted: string | null;
  api_key_masked: string | null;
  api_key_env: string | null;
}

interface WebToolUsageLogRow extends Record<string, unknown> {
  id: string;
  request_id: string;
  org_id: string;
  user_id: string;
  user_email?: string;
  workspace_id: string;
  session_id: string | null;
  tool_name: WebToolName;
  provider_id: string | null;
  provider_type: string;
  query_or_domain: string;
  result_count: number;
  latency_ms: number;
  http_status: number;
  status: WebToolLogStatus;
  error_code: string | null;
  estimated_cost_usd: unknown;
  call_source: "interactive" | "routine";
  created_at: unknown;
}

function parseJsonObject(val: unknown): Record<string, unknown> {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  if (typeof val === "string" && val.trim()) {
    try {
      const parsed = JSON.parse(val);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

export function parseOrgWebToolsConfig(raw: unknown): OrgWebToolsSettings {
  let obj: unknown = raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      obj = JSON.parse(raw);
    } catch {
      obj = undefined;
    }
  }
  const parsed = OrgWebToolsSettingsSchema.safeParse(obj);
  return parsed.success ? parsed.data : DEFAULT_ORG_WEB_TOOLS_SETTINGS;
}

function normalizePatternList(raw?: readonly string[] | null): string[] {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function mapProviderRow(row: WebToolProviderRow): WebToolProviderSummary {
  const hasKey =
    row.credential_source === "linked_llm_provider"
      ? Boolean(row.linked_llm_provider_id)
      : Boolean(row.api_key_encrypted || row.api_key_env);
  return {
    id: row.id,
    orgId: row.org_id,
    name: row.name,
    type: row.type,
    baseUrl: row.base_url,
    credentialSource: row.credential_source,
    linkedLlmProviderId: row.linked_llm_provider_id,
    linkedLlmProviderName: row.linked_llm_provider_name ?? null,
    apiKeyMasked: row.api_key_masked,
    apiKeyEnv: row.api_key_env,
    hasApiKey: hasKey,
    extraConfig: parseJsonObject(row.extra_config_json),
    enabled: Boolean(row.enabled),
    remark: row.remark,
    lastCheckedAt: toNullableIso(row.last_checked_at),
    lastCheckStatus: row.last_check_status,
    lastCheckLatencyMs: row.last_check_latency_ms,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

function mapUsageLogRow(row: WebToolUsageLogRow): WebToolUsageLogRecord {
  return {
    id: row.id,
    requestId: row.request_id,
    orgId: row.org_id,
    userId: row.user_id,
    userEmail: row.user_email,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    toolName: row.tool_name,
    providerId: row.provider_id,
    providerType: row.provider_type,
    queryOrDomain: row.query_or_domain,
    resultCount: Number(row.result_count),
    latencyMs: Number(row.latency_ms),
    httpStatus: Number(row.http_status),
    status: row.status,
    errorCode: row.error_code,
    estimatedCostUsd: toNum(row.estimated_cost_usd),
    callSource: row.call_source,
    createdAt: toIso(row.created_at)
  };
}

function resolveRangeSinceIso(range: "today" | "7d" | "30d"): string {
  const now = new Date();
  if (range === "today") {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0)).toISOString();
  }
  const days = range === "7d" ? 7 : 30;
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

export function createDefaultWebToolsRegistry(): WebToolsAdapterRegistry {
  return new WebToolsAdapterRegistry([new DeepSeekWebToolsAdapter()]);
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

function readWebToolsSsrfAllowlist(extra?: readonly string[]): Set<string> {
  const envAllow = (process.env.WEB_TOOLS_SSRF_ALLOWLIST_HOSTS ?? "")
    .split(",")
    .map((h) => normalizeWebHostname(h))
    .filter(Boolean);
  return new Set([
    ...envAllow,
    ...(extra ?? []).map((h) => normalizeWebHostname(h)).filter(Boolean)
  ]);
}

/**
 * 校验出站公网 URL 并在非白名单时执行异步 DNS 解析，阻断解析至私网、回环、元数据及非常规 IPv6 映射地址。
 * @author ding.shichen
 */
export async function validatePublicWebUrlWithDns(
  rawUrl: string,
  options?: {
    allowlistHosts?: readonly string[];
    dnsLookup?: DnsLookupFn;
  }
): Promise<{ valid: true; url: URL; hostname: string } | { valid: false; reason: string }> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, reason: "目标 URL 不能为空。" };
  }
  const allowSet = readWebToolsSsrfAllowlist(options?.allowlistHosts);
  let preParsed: URL | null = null;
  try {
    preParsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: "目标 URL 格式无效。" };
  }
  const preHost = normalizeWebHostname(preParsed.hostname);
  if (
    allowSet.has(preHost) &&
    (preParsed.protocol === "http:" || preParsed.protocol === "https:") &&
    !preParsed.username &&
    !preParsed.password
  ) {
    return { valid: true, url: preParsed, hostname: preHost };
  }

  const syncCheck = validatePublicWebUrl(trimmed);
  if (!syncCheck.valid) {
    return syncCheck;
  }

  if (net.isIP(syncCheck.hostname) !== 0) {
    if (isRestrictedIpAddress(syncCheck.hostname)) {
      return { valid: false, reason: `禁止访问本地或内网地址：${syncCheck.hostname}` };
    }
    return syncCheck;
  }

  const lookup: DnsLookupFn =
    options?.dnsLookup ?? ((h) => dns.lookup(h, { all: true, verbatim: true }));
  const records = await lookup(syncCheck.hostname).catch(() => null);
  if (records && records.length > 0) {
    for (const rec of records) {
      if (isRestrictedIpAddress(rec.address)) {
        return {
          valid: false,
          reason: `域名 "${syncCheck.hostname}" 解析到受保护的内网或元数据地址（${rec.address}），已阻断访问。`
        };
      }
    }
  }
  return syncCheck;
}

/**
 * 组织级联网搜索与网页抓取治理服务：
 * 1) 管理多供应商配置（支持独立加密 API Key、服务端环境变量与关联复用组织模型供应商密钥）；
 * 2) 管理组织级联网策略、域名黑白名单与故障回退链；
 * 3) 对运行时下发无密钥非敏感摘要，并在中控网关统一代理执行与统计记账。
 * @author ding.shichen
 */
export class WebToolsService {
  readonly registry: WebToolsAdapterRegistry;

  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly audit: AuditService,
    private readonly orgUserService: OrgUserService,
    private readonly options: {
      encryptionKey?: string;
      envLookup?: (key: string) => string | undefined;
      fetchImpl?: typeof fetch;
      registry?: WebToolsAdapterRegistry;
      dnsLookup?: DnsLookupFn;
      ssrfAllowlistHosts?: readonly string[];
    } = {}
  ) {
    this.registry = options.registry ?? createDefaultWebToolsRegistry();
  }

  private async assertSafeProviderBaseUrl(rawBaseUrl: string | null | undefined): Promise<string | null> {
    const clean = rawBaseUrl?.trim() || "";
    if (!clean) return null;
    const check = await validatePublicWebUrlWithDns(clean, {
      allowlistHosts: this.options.ssrfAllowlistHosts,
      dnsLookup: this.options.dnsLookup
    });
    if (!check.valid) {
      throw new HttpError(400, "INVALID_PROVIDER_BASE_URL", `供应商自定义地址不安全：${check.reason}`);
    }
    return clean;
  }

  private resolveEnv(key: string): string | undefined {
    return resolveSafeProviderEnv(key, this.options.envLookup)?.trim() || undefined;
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? globalThis.fetch;
  }

  private assertAdapterImplemented(type: WebToolsProviderType): IWebToolsProviderAdapter {
    const adapter = this.registry.get(type);
    if (!adapter) {
      const meta = WEB_TOOLS_PROVIDER_CATALOG.find((item) => item.type === type);
      throw new HttpError(
        400,
        "UNSUPPORTED_WEB_TOOLS_PROVIDER",
        `联网供应商 "${meta?.label ?? type}" 适配器尚未启用。`
      );
    }
    return adapter;
  }

  private async resolveLinkedLlmProvider(
    orgId: string,
    linkedProviderId: string,
    expectedType: WebToolsProviderType
  ): Promise<LinkedLlmProviderRow> {
    const res = await this.db.query<LinkedLlmProviderRow>(
      `SELECT id, org_id, scope, name, type, base_url, api_key_encrypted, api_key_masked, api_key_env
       FROM cc_providers
       WHERE id = $1`,
      [linkedProviderId]
    );
    const row = res.rows[0];
    if (!row || row.org_id !== orgId || row.scope !== "org") {
      throw new HttpError(
        404,
        "LINKED_PROVIDER_NOT_FOUND",
        "关联的组织模型供应商不存在或不属于当前组织。"
      );
    }
    if (row.type !== expectedType) {
      throw new HttpError(
        400,
        "LINKED_PROVIDER_TYPE_MISMATCH",
        `关联的模型供应商类型（${row.type}）与联网供应商类型（${expectedType}）不匹配。`
      );
    }
    if (!row.api_key_encrypted && !row.api_key_env) {
      throw new HttpError(
        400,
        "LINKED_PROVIDER_NO_KEY",
        `关联的模型供应商 "${row.name}" 未配置可用的 API Key。`
      );
    }
    return row;
  }

  private async resolveProviderCredentials(row: WebToolProviderRow): Promise<{
    apiKey: string | undefined;
    baseUrl: string | null | undefined;
  }> {
    if (row.credential_source === "linked_llm_provider") {
      if (!row.linked_llm_provider_id) {
        return { apiKey: undefined, baseUrl: row.base_url };
      }
      const res = await this.db.query<LinkedLlmProviderRow>(
        `SELECT id, org_id, scope, name, type, base_url, api_key_encrypted, api_key_masked, api_key_env
         FROM cc_providers
         WHERE id = $1 AND org_id = $2 AND scope = 'org'`,
        [row.linked_llm_provider_id, row.org_id]
      );
      const linked = res.rows[0];
      if (!linked) {
        return { apiKey: undefined, baseUrl: row.base_url };
      }
      const apiKey = linked.api_key_encrypted
        ? decryptSecret(linked.api_key_encrypted, this.options.encryptionKey)
        : linked.api_key_env
          ? this.resolveEnv(linked.api_key_env)
          : undefined;
      return {
        apiKey,
        baseUrl: row.base_url?.trim() || linked.base_url
      };
    }

    if (row.credential_source === "env") {
      return {
        apiKey: row.api_key_env ? this.resolveEnv(row.api_key_env) : undefined,
        baseUrl: row.base_url
      };
    }

    const apiKey = row.api_key_encrypted
      ? decryptSecret(row.api_key_encrypted, this.options.encryptionKey)
      : row.api_key_env
        ? this.resolveEnv(row.api_key_env)
        : undefined;
    return {
      apiKey,
      baseUrl: row.base_url
    };
  }

  async listProviders(orgId: string): Promise<WebToolProviderSummary[]> {
    const res = await this.db.query<WebToolProviderRow>(
      `SELECT wp.*, p.name AS linked_llm_provider_name,
              COALESCE(wp.api_key_masked, p.api_key_masked) AS resolved_masked
       FROM cc_web_tool_providers wp
       LEFT JOIN cc_providers p
         ON wp.linked_llm_provider_id = p.id
        AND wp.org_id = p.org_id
       WHERE wp.org_id = $1
       ORDER BY wp.created_at DESC`,
      [orgId]
    );
    return res.rows.map((row) =>
      mapProviderRow({
        ...row,
        api_key_masked:
          row.credential_source === "linked_llm_provider"
            ? ((row as { resolved_masked?: string | null }).resolved_masked ?? row.api_key_masked)
            : row.api_key_masked
      })
    );
  }

  async createProvider(
    ctx: {
      orgId: string;
      actorUserId: string;
      actorEmail: string;
      actorPlatformRole?: PlatformRole;
      sourceIp?: string;
    },
    input: WebToolProviderUpsertInput
  ): Promise<WebToolProviderSummary> {
    this.assertAdapterImplemented(input.type);

    let apiKeyEncrypted: string | null = null;
    let apiKeyMasked: string | null = null;
    let apiKeyEnv: string | null = null;
    let linkedLlmProviderId: string | null = null;

    if (input.credentialSource === "linked_llm_provider") {
      if (!input.linkedLlmProviderId?.trim()) {
        throw new HttpError(400, "VALIDATION_ERROR", "请选择要复用的组织模型供应商。");
      }
      const linked = await this.resolveLinkedLlmProvider(
        ctx.orgId,
        input.linkedLlmProviderId.trim(),
        input.type
      );
      if (
        linked.api_key_env &&
        !linked.api_key_encrypted &&
        input.baseUrl?.trim() &&
        input.baseUrl.trim() !== (linked.base_url ?? "") &&
        ctx.actorPlatformRole !== "platform_admin"
      ) {
        throw new HttpError(
          403,
          "PLATFORM_ADMIN_REQUIRED",
          "仅平台管理员可在复用服务端环境变量密钥的供应商时指定自定义地址。"
        );
      }
      linkedLlmProviderId = linked.id;
      apiKeyMasked = linked.api_key_masked;
    } else if (input.credentialSource === "env") {
      if (!input.apiKeyEnv?.trim()) {
        throw new HttpError(400, "VALIDATION_ERROR", "请填写服务端环境变量名。");
      }
      apiKeyEnv = assertProviderApiKeyEnvAllowed(input.apiKeyEnv, {
        platformRole: ctx.actorPlatformRole
      });
    } else {
      const cleanKey = input.apiKey?.trim();
      if (!cleanKey) {
        throw new HttpError(400, "VALIDATION_ERROR", "请填写供应商 API Key。");
      }
      apiKeyEncrypted = encryptSecret(cleanKey, this.options.encryptionKey);
      apiKeyMasked = maskApiKey(cleanKey);
    }

    const id = newId("wtp");
    const baseUrl = await this.assertSafeProviderBaseUrl(input.baseUrl);
    const remark = input.remark?.trim() || null;
    const extraConfig = input.extraConfig ?? {};

    await this.db.query(
      `INSERT INTO cc_web_tool_providers (
         id, org_id, name, type, base_url, credential_source, linked_llm_provider_id,
         api_key_encrypted, api_key_masked, api_key_env, extra_config_json, enabled, remark
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13)`,
      [
        id,
        ctx.orgId,
        input.name.trim(),
        input.type,
        baseUrl,
        input.credentialSource,
        linkedLlmProviderId,
        apiKeyEncrypted,
        apiKeyMasked,
        apiKeyEnv,
        JSON.stringify(extraConfig),
        input.enabled,
        remark
      ]
    );

    await this.audit.record({
      orgId: ctx.orgId,
      actorUserId: ctx.actorUserId,
      actorEmail: ctx.actorEmail,
      action: "web_tool.provider.create",
      targetType: "web_tool_provider",
      targetId: id,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: {
        name: input.name.trim(),
        type: input.type,
        credentialSource: input.credentialSource,
        linkedLlmProviderId,
        enabled: input.enabled
      }
    });

    const list = await this.listProviders(ctx.orgId);
    return list.find((p) => p.id === id)!;
  }

  async updateProvider(
    ctx: {
      orgId: string;
      actorUserId: string;
      actorEmail: string;
      actorPlatformRole?: PlatformRole;
      sourceIp?: string;
    },
    providerId: string,
    patch: Partial<WebToolProviderUpsertInput>
  ): Promise<WebToolProviderSummary> {
    const existingRes = await this.db.query<WebToolProviderRow>(
      "SELECT * FROM cc_web_tool_providers WHERE id = $1 AND org_id = $2",
      [providerId, ctx.orgId]
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new HttpError(404, "WEB_TOOL_PROVIDER_NOT_FOUND", "联网工具供应商不存在。");
    }

    const nextType = patch.type ?? existing.type;
    this.assertAdapterImplemented(nextType);
    const nextSource = patch.credentialSource ?? existing.credential_source;
    const nextBaseUrl =
      patch.baseUrl !== undefined
        ? await this.assertSafeProviderBaseUrl(patch.baseUrl)
        : existing.base_url;

    let apiKeyEncrypted = existing.api_key_encrypted;
    let apiKeyMasked = existing.api_key_masked;
    let apiKeyEnv = existing.api_key_env;
    let linkedLlmProviderId = existing.linked_llm_provider_id;

    if (nextSource === "linked_llm_provider") {
      const targetLinkedId =
        patch.linkedLlmProviderId !== undefined
          ? patch.linkedLlmProviderId?.trim() || ""
          : existing.linked_llm_provider_id ?? "";
      if (!targetLinkedId) {
        throw new HttpError(400, "VALIDATION_ERROR", "请选择要复用的组织模型供应商。");
      }
      const linked = await this.resolveLinkedLlmProvider(ctx.orgId, targetLinkedId, nextType);
      if (
        linked.api_key_env &&
        !linked.api_key_encrypted &&
        nextBaseUrl &&
        nextBaseUrl !== (linked.base_url ?? null) &&
        ctx.actorPlatformRole !== "platform_admin"
      ) {
        throw new HttpError(
          403,
          "PLATFORM_ADMIN_REQUIRED",
          "仅平台管理员可在复用服务端环境变量密钥的供应商时指定自定义地址。"
        );
      }
      linkedLlmProviderId = linked.id;
      apiKeyEncrypted = null;
      apiKeyEnv = null;
      apiKeyMasked = linked.api_key_masked;
    } else if (nextSource === "env") {
      const targetEnv =
        patch.apiKeyEnv !== undefined ? patch.apiKeyEnv.trim() : existing.api_key_env ?? "";
      if (!targetEnv) {
        throw new HttpError(400, "VALIDATION_ERROR", "请填写服务端环境变量名。");
      }
      const envConfigChanged =
        existing.credential_source !== "env" ||
        targetEnv !== (existing.api_key_env ?? "") ||
        nextBaseUrl !== existing.base_url ||
        nextType !== existing.type;
      if (envConfigChanged) {
        assertProviderApiKeyEnvAllowed(targetEnv, { platformRole: ctx.actorPlatformRole });
      } else {
        assertAllowedProviderApiKeyEnvName(targetEnv);
      }
      linkedLlmProviderId = null;
      apiKeyEncrypted = null;
      apiKeyMasked = null;
      apiKeyEnv = targetEnv;
    } else {
      linkedLlmProviderId = null;
      apiKeyEnv = null;
      if (patch.apiKey !== undefined && patch.apiKey.trim()) {
        const cleanKey = patch.apiKey.trim();
        apiKeyEncrypted = encryptSecret(cleanKey, this.options.encryptionKey);
        apiKeyMasked = maskApiKey(cleanKey);
      } else if (!apiKeyEncrypted) {
        throw new HttpError(400, "VALIDATION_ERROR", "请填写供应商 API Key。");
      }
    }

    const nextName = patch.name?.trim() || existing.name;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const nextRemark =
      patch.remark !== undefined ? patch.remark.trim() || null : existing.remark;
    const nextExtra =
      patch.extraConfig !== undefined ? patch.extraConfig : parseJsonObject(existing.extra_config_json);

    await this.db.query(
      `UPDATE cc_web_tool_providers
       SET name = $1,
           type = $2,
           base_url = $3,
           credential_source = $4,
           linked_llm_provider_id = $5,
           api_key_encrypted = $6,
           api_key_masked = $7,
           api_key_env = $8,
           extra_config_json = $9::jsonb,
           enabled = $10,
           remark = $11,
           updated_at = NOW()
       WHERE id = $12 AND org_id = $13`,
      [
        nextName,
        nextType,
        nextBaseUrl,
        nextSource,
        linkedLlmProviderId,
        apiKeyEncrypted,
        apiKeyMasked,
        apiKeyEnv,
        JSON.stringify(nextExtra),
        nextEnabled,
        nextRemark,
        providerId,
        ctx.orgId
      ]
    );

    await this.audit.record({
      orgId: ctx.orgId,
      actorUserId: ctx.actorUserId,
      actorEmail: ctx.actorEmail,
      action: "web_tool.provider.update",
      targetType: "web_tool_provider",
      targetId: providerId,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: {
        name: nextName,
        type: nextType,
        credentialSource: nextSource,
        enabled: nextEnabled
      }
    });

    const list = await this.listProviders(ctx.orgId);
    return list.find((p) => p.id === providerId)!;
  }

  async deleteProvider(
    ctx: {
      orgId: string;
      actorUserId: string;
      actorEmail: string;
      sourceIp?: string;
    },
    providerId: string
  ): Promise<boolean> {
    const res = await this.db.query(
      "DELETE FROM cc_web_tool_providers WHERE id = $1 AND org_id = $2 RETURNING id",
      [providerId, ctx.orgId]
    );
    const deleted = (res.rowCount ?? 0) > 0;
    if (deleted) {
      // 同步清理组织联网配置中指向被删除供应商的默认与回退引用
      const currentCfg = await this.getConfig(ctx.orgId);
      const nextCfg: OrgWebToolsSettings = {
        ...currentCfg,
        defaultSearchProviderId:
          currentCfg.defaultSearchProviderId === providerId ? null : currentCfg.defaultSearchProviderId,
        defaultFetchProviderId:
          currentCfg.defaultFetchProviderId === providerId ? null : currentCfg.defaultFetchProviderId,
        fallbackSearchProviderIds: currentCfg.fallbackSearchProviderIds.filter((id) => id !== providerId),
        fallbackFetchProviderIds: currentCfg.fallbackFetchProviderIds.filter((id) => id !== providerId)
      };
      await this.db.query(
        `UPDATE cc_organizations
         SET web_tools_config_json = $1::jsonb, updated_at = NOW()
         WHERE id = $2`,
        [JSON.stringify(nextCfg), ctx.orgId]
      );

      await this.audit.record({
        orgId: ctx.orgId,
        actorUserId: ctx.actorUserId,
        actorEmail: ctx.actorEmail,
        action: "web_tool.provider.delete",
        targetType: "web_tool_provider",
        targetId: providerId,
        sourceIp: ctx.sourceIp,
        result: "success"
      });
    }
    return deleted;
  }

  async checkProvider(
    ctx: {
      orgId: string;
      actorUserId: string;
      actorEmail: string;
      actorPlatformRole?: PlatformRole;
      sourceIp?: string;
    },
    providerId: string
  ): Promise<WebToolProviderCheckResult> {
    const res = await this.db.query<WebToolProviderRow>(
      "SELECT * FROM cc_web_tool_providers WHERE id = $1 AND org_id = $2",
      [providerId, ctx.orgId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new HttpError(404, "WEB_TOOL_PROVIDER_NOT_FOUND", "联网工具供应商不存在。");
    }

    if (row.credential_source === "env") {
      if (!row.api_key_env?.trim()) {
        throw new HttpError(400, "VALIDATION_ERROR", "未配置服务端环境变量名。");
      }
      assertAllowedProviderApiKeyEnvName(row.api_key_env);
    }

    const adapter = this.assertAdapterImplemented(row.type);
    const creds = await this.resolveProviderCredentials(row);
    await this.assertSafeProviderBaseUrl(creds.baseUrl);
    const result = await adapter.checkHealth({
      baseUrl: creds.baseUrl,
      apiKey: creds.apiKey,
      extraConfig: parseJsonObject(row.extra_config_json),
      timeoutMs: 15_000,
      fetchImpl: this.fetchImpl
    });

    await this.db.query(
      `UPDATE cc_web_tool_providers
       SET last_checked_at = NOW(),
           last_check_status = $1,
           last_check_latency_ms = $2,
           updated_at = NOW()
       WHERE id = $3 AND org_id = $4`,
      [result.ok ? "ok" : "error", result.latencyMs, providerId, ctx.orgId]
    );

    await this.audit.record({
      orgId: ctx.orgId,
      actorUserId: ctx.actorUserId,
      actorEmail: ctx.actorEmail,
      action: "web_tool.provider.check",
      targetType: "web_tool_provider",
      targetId: providerId,
      sourceIp: ctx.sourceIp,
      result: result.ok ? "success" : "failed",
      detail: {
        ok: result.ok,
        latencyMs: result.latencyMs
      }
    });

    return result;
  }

  async getConfig(orgId: string): Promise<OrgWebToolsSettings> {
    const res = await this.db.query<{ web_tools_config_json: unknown }>(
      "SELECT web_tools_config_json FROM cc_organizations WHERE id = $1",
      [orgId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new HttpError(404, "ORG_NOT_FOUND", "Organization not found.");
    }
    return parseOrgWebToolsConfig(row.web_tools_config_json);
  }

  async updateConfig(
    orgId: string,
    patch: OrgWebToolsSettingsPatch,
    actor: { userId: string; email: string; sourceIp?: string }
  ): Promise<OrgWebToolsSettings> {
    const parsedPatch = OrgWebToolsSettingsPatchSchema.parse(patch);
    const current = await this.getConfig(orgId);
    const providers = await this.listProviders(orgId);
    const providerIds = new Set(providers.map((p) => p.id));

    const assertProviderOwned = (id: string | null | undefined) => {
      if (!id) return null;
      if (!providerIds.has(id)) {
        throw new HttpError(400, "INVALID_WEB_TOOL_PROVIDER", `联网供应商 "${id}" 不属于当前组织。`);
      }
      return id;
    };

    const nextDefaultSearch =
      parsedPatch.defaultSearchProviderId !== undefined
        ? assertProviderOwned(parsedPatch.defaultSearchProviderId)
        : current.defaultSearchProviderId;
    const nextDefaultFetch =
      parsedPatch.defaultFetchProviderId !== undefined
        ? assertProviderOwned(parsedPatch.defaultFetchProviderId)
        : current.defaultFetchProviderId;
    const nextFallbackSearch =
      parsedPatch.fallbackSearchProviderIds !== undefined
        ? parsedPatch.fallbackSearchProviderIds.filter((id) => providerIds.has(id) && id !== nextDefaultSearch)
        : current.fallbackSearchProviderIds;
    const nextFallbackFetch =
      parsedPatch.fallbackFetchProviderIds !== undefined
        ? parsedPatch.fallbackFetchProviderIds.filter((id) => providerIds.has(id) && id !== nextDefaultFetch)
        : current.fallbackFetchProviderIds;

    const merged = OrgWebToolsSettingsSchema.parse({
      ...current,
      ...parsedPatch,
      defaultSearchProviderId: nextDefaultSearch,
      defaultFetchProviderId: nextDefaultFetch,
      fallbackSearchProviderIds: Array.from(new Set(nextFallbackSearch)),
      fallbackFetchProviderIds: Array.from(new Set(nextFallbackFetch)),
      allowDomainPatterns: normalizePatternList(
        parsedPatch.allowDomainPatterns ?? current.allowDomainPatterns
      ),
      denyDomainPatterns: normalizePatternList(
        parsedPatch.denyDomainPatterns ?? current.denyDomainPatterns
      )
    });

    await this.db.query(
      `UPDATE cc_organizations
       SET web_tools_config_json = $1::jsonb, updated_at = NOW()
       WHERE id = $2`,
      [JSON.stringify(merged), orgId]
    );

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "web_tool.config.update",
      targetType: "organization",
      targetId: orgId,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: {
        enabled: merged.enabled,
        searchEnabled: merged.searchEnabled,
        fetchEnabled: merged.fetchEnabled,
        defaultSearchProviderId: merged.defaultSearchProviderId,
        defaultFetchProviderId: merged.defaultFetchProviderId
      }
    });

    return merged;
  }

  private resolveOrderedProviders(
    rows: readonly WebToolProviderRow[],
    primaryId: string | null,
    fallbackIds: readonly string[],
    capability: "search" | "fetch"
  ): WebToolProviderRow[] {
    const enabledById = new Map<string, WebToolProviderRow>();
    for (const row of rows) {
      if (!row.enabled) continue;
      const adapter = this.registry.get(row.type);
      if (!adapter) continue;
      if (capability === "search" && !adapter.supportsSearch) continue;
      if (capability === "fetch" && !adapter.supportsFetch) continue;
      enabledById.set(row.id, row);
    }

    const ordered: WebToolProviderRow[] = [];
    const seen = new Set<string>();
    const pushIfReady = (id: string | null | undefined) => {
      if (!id || seen.has(id)) return;
      const hit = enabledById.get(id);
      if (hit) {
        seen.add(id);
        ordered.push(hit);
      }
    };

    pushIfReady(primaryId);
    for (const fbId of fallbackIds) {
      pushIfReady(fbId);
    }
    return ordered;
  }

  private async listProviderRows(orgId: string): Promise<WebToolProviderRow[]> {
    const res = await this.db.query<WebToolProviderRow>(
      "SELECT * FROM cc_web_tool_providers WHERE org_id = $1 ORDER BY created_at DESC",
      [orgId]
    );
    return res.rows;
  }

  async getManagedRuntimeConfig(
    orgId: string,
    gatewayBaseUrl: string
  ): Promise<ManagedWebToolsRuntimeConfig> {
    const [org, providerRows] = await Promise.all([
      this.orgUserService.getOrganization(orgId),
      this.listProviderRows(orgId)
    ]);
    const config = org.webToolsConfig ?? DEFAULT_ORG_WEB_TOOLS_SETTINGS;
    const deniedTools = org.deniedTools ?? [];
    const searchDeniedByPolicy = deniedTools.some((p) => matchToolPermissionPattern("web_search", p));
    const fetchDeniedByPolicy = deniedTools.some((p) => matchToolPermissionPattern("web_fetch", p));

    const searchCandidates = this.resolveOrderedProviders(
      providerRows,
      config.defaultSearchProviderId,
      config.fallbackSearchProviderIds,
      "search"
    );
    const fetchCandidates = this.resolveOrderedProviders(
      providerRows,
      config.defaultFetchProviderId,
      config.fallbackFetchProviderIds,
      "fetch"
    );

    const searchPrimary = searchCandidates[0];
    const fetchPrimary = fetchCandidates[0];
    const searchEnabled = Boolean(
      config.enabled && config.searchEnabled && !searchDeniedByPolicy && searchPrimary
    );
    const fetchEnabled = Boolean(
      config.enabled && config.fetchEnabled && !fetchDeniedByPolicy && fetchPrimary
    );

    return {
      enabled: searchEnabled || fetchEnabled,
      searchEnabled,
      fetchEnabled,
      gatewayBaseUrl,
      ...(searchPrimary
        ? {
            searchProviderType: searchPrimary.type,
            searchProviderName: searchPrimary.name
          }
        : {}),
      ...(fetchPrimary
        ? {
            fetchProviderType: fetchPrimary.type,
            fetchProviderName: fetchPrimary.name
          }
        : {}),
      defaultSearchCount: config.defaultSearchCount,
      maxFetchContentChars: config.maxFetchContentChars
    };
  }

  private async recordUsageLog(input: {
    requestId: string;
    claims: LlmExecutionTokenPayload;
    sessionId?: string | null;
    toolName: WebToolName;
    providerId?: string | null;
    providerType: string;
    queryOrDomain: string;
    resultCount: number;
    latencyMs: number;
    httpStatus: number;
    status: WebToolLogStatus;
    errorCode?: string | null;
    estimatedCostUsd: number;
    callSource: "interactive" | "routine";
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO cc_web_tool_usage_logs (
         id, request_id, org_id, user_id, workspace_id, session_id,
         tool_name, provider_id, provider_type, query_or_domain, result_count,
         latency_ms, http_status, status, error_code, estimated_cost_usd, call_source
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [
        newId("wtl"),
        input.requestId,
        input.claims.orgId,
        input.claims.userId,
        input.claims.workspaceId,
        input.sessionId ?? input.claims.sessionId ?? null,
        input.toolName,
        input.providerId ?? null,
        input.providerType,
        input.queryOrDomain.slice(0, 120),
        input.resultCount,
        input.latencyMs,
        input.httpStatus,
        input.status,
        input.errorCode ?? null,
        input.estimatedCostUsd,
        input.callSource
      ]
    );
  }

  async executeSearch(
    claims: LlmExecutionTokenPayload,
    input: WebSearchRequest,
    meta: { sessionId?: string | null; callSource?: "interactive" | "routine" } = {}
  ): Promise<WebSearchResponse> {
    const requestId = newId("wts");
    const startedAt = Date.now();
    const callSource = meta.callSource ?? "interactive";
    const sessionId = meta.sessionId ?? claims.sessionId ?? null;
    const queryPreview = input.query.trim().slice(0, 120);

    const org = await this.orgUserService.getOrganization(claims.orgId);
    const config = org.webToolsConfig ?? DEFAULT_ORG_WEB_TOOLS_SETTINGS;
    const deniedTools = org.deniedTools ?? [];
    if (deniedTools.some((p) => matchToolPermissionPattern("web_search", p))) {
      await this.recordUsageLog({
        requestId,
        claims,
        sessionId,
        toolName: "web_search",
        providerType: "policy",
        queryOrDomain: queryPreview,
        resultCount: 0,
        latencyMs: Math.max(1, Date.now() - startedAt),
        httpStatus: 403,
        status: "denied",
        errorCode: "TOOL_DENIED_BY_POLICY",
        estimatedCostUsd: 0,
        callSource
      });
      throw new HttpError(403, "TOOL_DENIED_BY_POLICY", "组织安全策略已禁用 web_search 工具。");
    }

    if (!config.enabled || !config.searchEnabled) {
      throw new HttpError(403, "WEB_SEARCH_DISABLED", "组织未开启网页搜索能力。");
    }

    const providerRows = await this.listProviderRows(claims.orgId);
    const candidates = this.resolveOrderedProviders(
      providerRows,
      config.defaultSearchProviderId,
      config.fallbackSearchProviderIds,
      "search"
    );
    if (candidates.length === 0) {
      throw new HttpError(503, "NO_WEB_SEARCH_PROVIDER", "当前组织未配置可用的网页搜索供应商。");
    }

    const effectiveReq: WebSearchRequest = {
      ...input,
      count: input.count ?? config.defaultSearchCount,
      localization: input.localization ?? (config.defaultLocalization || undefined)
    };

    let lastErr: WebToolsUpstreamError | null = null;
    let lastProvider: WebToolProviderRow = candidates[0]!;

    for (const candidate of candidates) {
      lastProvider = candidate;
      const adapter = this.registry.get(candidate.type);
      if (!adapter?.search) continue;
      try {
        const creds = await this.resolveProviderCredentials(candidate);
        await this.assertSafeProviderBaseUrl(creds.baseUrl);
        if (!creds.apiKey?.trim()) {
          throw new WebToolsUpstreamError(
            502,
            "MISSING_PROVIDER_CREDENTIALS",
            `联网供应商 "${candidate.name}" 未配置可用的 API Key。`,
            true
          );
        }
        const res = await adapter.search(effectiveReq, {
          baseUrl: creds.baseUrl,
          apiKey: creds.apiKey,
          extraConfig: parseJsonObject(candidate.extra_config_json),
          timeoutMs: config.timeoutMs,
          fetchImpl: this.fetchImpl
        });
        // 按组织域名黑白名单与公网安全地址策略过滤搜索命中结果（防止 needContent: true 绕过黑名单拉取正文）(@author ding.shichen)
        const filteredResults = res.results.filter((item) => {
          const itemUrl = typeof item.url === "string" ? item.url.trim() : "";
          if (!itemUrl) return true;
          const urlCheck = validatePublicWebUrl(itemUrl);
          if (!urlCheck.valid) return false;
          const domainCheck = evaluateWebDomainPolicy(
            urlCheck.hostname,
            config.allowDomainPatterns,
            config.denyDomainPatterns
          );
          return domainCheck.allowed;
        });
        const latencyMs = Math.max(1, Date.now() - startedAt);
        await this.recordUsageLog({
          requestId,
          claims,
          sessionId,
          toolName: "web_search",
          providerId: candidate.id,
          providerType: candidate.type,
          queryOrDomain: queryPreview,
          resultCount: filteredResults.length,
          latencyMs,
          httpStatus: 200,
          status: "ok",
          estimatedCostUsd: res.estimatedCostUsd ?? 0,
          callSource
        });
        return {
          providerId: candidate.id,
          providerType: candidate.type,
          providerName: candidate.name,
          query: effectiveReq.query,
          results: filteredResults,
          latencyMs
        };
      } catch (err) {
        const mapped =
          err instanceof WebToolsUpstreamError
            ? err
            : err instanceof HttpError
              ? new WebToolsUpstreamError(err.statusCode, err.code, err.message, true)
              : new WebToolsUpstreamError(
                  502,
                  "UPSTREAM_ERROR",
                  err instanceof Error ? err.message : String(err),
                  true
                );
        lastErr = mapped;
        if (!mapped.retryable) {
          break;
        }
      }
    }

    const finalErr = lastErr ?? new WebToolsUpstreamError(502, "UPSTREAM_ERROR", "网页搜索执行失败。");
    await this.recordUsageLog({
      requestId,
      claims,
      sessionId,
      toolName: "web_search",
      providerId: lastProvider.id,
      providerType: lastProvider.type,
      queryOrDomain: queryPreview,
      resultCount: 0,
      latencyMs: Math.max(1, Date.now() - startedAt),
      httpStatus: finalErr.httpStatus,
      status: "error",
      errorCode: finalErr.code,
      estimatedCostUsd: 0,
      callSource
    });
    throw new HttpError(finalErr.httpStatus, finalErr.code, finalErr.message);
  }

  async executeFetch(
    claims: LlmExecutionTokenPayload,
    input: WebFetchRequest,
    meta: { sessionId?: string | null; callSource?: "interactive" | "routine" } = {}
  ): Promise<WebFetchResponse> {
    const requestId = newId("wtf");
    const startedAt = Date.now();
    const callSource = meta.callSource ?? "interactive";
    const sessionId = meta.sessionId ?? claims.sessionId ?? null;

    const org = await this.orgUserService.getOrganization(claims.orgId);
    const config = org.webToolsConfig ?? DEFAULT_ORG_WEB_TOOLS_SETTINGS;
    const deniedTools = org.deniedTools ?? [];
    if (deniedTools.some((p) => matchToolPermissionPattern("web_fetch", p))) {
      await this.recordUsageLog({
        requestId,
        claims,
        sessionId,
        toolName: "web_fetch",
        providerType: "policy",
        queryOrDomain: input.url.slice(0, 120),
        resultCount: 0,
        latencyMs: Math.max(1, Date.now() - startedAt),
        httpStatus: 403,
        status: "denied",
        errorCode: "TOOL_DENIED_BY_POLICY",
        estimatedCostUsd: 0,
        callSource
      });
      throw new HttpError(403, "TOOL_DENIED_BY_POLICY", "组织安全策略已禁用 web_fetch 工具。");
    }

    if (!config.enabled || !config.fetchEnabled) {
      throw new HttpError(403, "WEB_FETCH_DISABLED", "组织未开启网页抓取能力。");
    }

    const urlCheck = await validatePublicWebUrlWithDns(input.url, {
      allowlistHosts: this.options.ssrfAllowlistHosts,
      dnsLookup: this.options.dnsLookup
    });
    if (!urlCheck.valid) {
      await this.recordUsageLog({
        requestId,
        claims,
        sessionId,
        toolName: "web_fetch",
        providerType: "policy",
        queryOrDomain: input.url.slice(0, 120),
        resultCount: 0,
        latencyMs: Math.max(1, Date.now() - startedAt),
        httpStatus: 403,
        status: "denied",
        errorCode: "URL_BLOCKED",
        estimatedCostUsd: 0,
        callSource
      });
      throw new HttpError(403, "URL_BLOCKED", urlCheck.reason);
    }

    const domainCheck = evaluateWebDomainPolicy(
      urlCheck.hostname,
      config.allowDomainPatterns,
      config.denyDomainPatterns
    );
    if (!domainCheck.allowed) {
      await this.recordUsageLog({
        requestId,
        claims,
        sessionId,
        toolName: "web_fetch",
        providerType: "policy",
        queryOrDomain: urlCheck.hostname,
        resultCount: 0,
        latencyMs: Math.max(1, Date.now() - startedAt),
        httpStatus: 403,
        status: "denied",
        errorCode: "DOMAIN_BLOCKED",
        estimatedCostUsd: 0,
        callSource
      });
      throw new HttpError(403, "DOMAIN_BLOCKED", domainCheck.reason ?? "目标域名受组织策略限制。");
    }

    const providerRows = await this.listProviderRows(claims.orgId);
    const candidates = this.resolveOrderedProviders(
      providerRows,
      config.defaultFetchProviderId,
      config.fallbackFetchProviderIds,
      "fetch"
    );
    if (candidates.length === 0) {
      throw new HttpError(503, "NO_WEB_FETCH_PROVIDER", "当前组织未配置可用的网页抓取供应商。");
    }

    let lastErr: WebToolsUpstreamError | null = null;
    let lastProvider: WebToolProviderRow = candidates[0]!;

    for (const candidate of candidates) {
      lastProvider = candidate;
      const adapter = this.registry.get(candidate.type);
      if (!adapter?.fetch) continue;
      try {
        const creds = await this.resolveProviderCredentials(candidate);
        await this.assertSafeProviderBaseUrl(creds.baseUrl);
        if (!creds.apiKey?.trim()) {
          throw new WebToolsUpstreamError(
            502,
            "MISSING_PROVIDER_CREDENTIALS",
            `联网供应商 "${candidate.name}" 未配置可用的 API Key。`,
            true
          );
        }
        const res = await adapter.fetch(input, {
          baseUrl: creds.baseUrl,
          apiKey: creds.apiKey,
          extraConfig: parseJsonObject(candidate.extra_config_json),
          timeoutMs: config.timeoutMs,
          fetchImpl: this.fetchImpl
        });

        const totalChars = res.content.length;
        const limitChars = Math.min(
          input.maxChars ?? config.maxFetchContentChars,
          config.maxFetchContentChars
        );
        const truncated = totalChars > limitChars;
        const content = truncated ? res.content.slice(0, limitChars) : res.content;
        const latencyMs = Math.max(1, Date.now() - startedAt);

        await this.recordUsageLog({
          requestId,
          claims,
          sessionId,
          toolName: "web_fetch",
          providerId: candidate.id,
          providerType: candidate.type,
          queryOrDomain: urlCheck.hostname,
          resultCount: 1,
          latencyMs,
          httpStatus: 200,
          status: "ok",
          estimatedCostUsd: res.estimatedCostUsd ?? 0,
          callSource
        });

        return {
          providerId: candidate.id,
          providerType: candidate.type,
          providerName: candidate.name,
          url: input.url,
          title: res.title,
          content,
          truncated,
          totalChars,
          latencyMs
        };
      } catch (err) {
        const mapped =
          err instanceof WebToolsUpstreamError
            ? err
            : err instanceof HttpError
              ? new WebToolsUpstreamError(err.statusCode, err.code, err.message, true)
              : new WebToolsUpstreamError(
                  502,
                  "UPSTREAM_ERROR",
                  err instanceof Error ? err.message : String(err),
                  true
                );
        lastErr = mapped;
        if (!mapped.retryable) {
          break;
        }
      }
    }

    const finalErr = lastErr ?? new WebToolsUpstreamError(502, "UPSTREAM_ERROR", "网页抓取执行失败。");
    const logStatus: WebToolLogStatus =
      finalErr.httpStatus === 404 && finalErr.code === "PAGE_NOT_FOUND" ? "not_found" : "error";
    await this.recordUsageLog({
      requestId,
      claims,
      sessionId,
      toolName: "web_fetch",
      providerId: lastProvider.id,
      providerType: lastProvider.type,
      queryOrDomain: urlCheck.hostname,
      resultCount: 0,
      latencyMs: Math.max(1, Date.now() - startedAt),
      httpStatus: finalErr.httpStatus,
      status: logStatus,
      errorCode: finalErr.code,
      estimatedCostUsd: 0,
      callSource
    });
    throw new HttpError(finalErr.httpStatus, finalErr.code, finalErr.message);
  }

  async getUsageSummary(
    orgId: string,
    rangeOrOpts:
      | "today"
      | "7d"
      | "30d"
      | {
          range?: "today" | "7d" | "30d";
          query?: string;
          toolName?: WebToolName;
          status?: WebToolLogStatus;
          limit?: number;
          offset?: number;
        } = "30d",
    legacyLimit = 50
  ): Promise<{ stats: WebToolUsageStats; logs: WebToolUsageLogRecord[]; total: number }> {
    const opts =
      typeof rangeOrOpts === "string"
        ? { range: rangeOrOpts, limit: legacyLimit }
        : (rangeOrOpts ?? {});
    const range = opts.range === "today" || opts.range === "7d" || opts.range === "30d" ? opts.range : "30d";
    const sinceIso = resolveRangeSinceIso(range);
    const aggRes = await this.db.query<{
      total_requests: string | number;
      search_requests: string | number;
      fetch_requests: string | number;
      success_count: string | number;
      not_found_count: string | number;
      denied_count: string | number;
      error_count: string | number;
      avg_latency_ms: string | number | null;
      estimated_cost_usd: string | number | null;
    }>(
      `SELECT
         COUNT(*)::int AS total_requests,
         COUNT(*) FILTER (WHERE tool_name = 'web_search')::int AS search_requests,
         COUNT(*) FILTER (WHERE tool_name = 'web_fetch')::int AS fetch_requests,
         COUNT(*) FILTER (WHERE status = 'ok')::int AS success_count,
         COUNT(*) FILTER (WHERE status = 'not_found')::int AS not_found_count,
         COUNT(*) FILTER (WHERE status = 'denied')::int AS denied_count,
         COUNT(*) FILTER (WHERE status = 'error')::int AS error_count,
         COALESCE(AVG(latency_ms), 0)::float8 AS avg_latency_ms,
         COALESCE(SUM(estimated_cost_usd), 0)::float8 AS estimated_cost_usd
       FROM cc_web_tool_usage_logs
       WHERE org_id = $1 AND created_at >= $2::timestamptz`,
      [orgId, sinceIso]
    );

    const row = aggRes.rows[0];
    const totalRequests = toNum(row?.total_requests);
    const successCount = toNum(row?.success_count);
    const stats: WebToolUsageStats = {
      range,
      totalRequests,
      searchRequests: toNum(row?.search_requests),
      fetchRequests: toNum(row?.fetch_requests),
      successCount,
      notFoundCount: toNum(row?.not_found_count),
      deniedCount: toNum(row?.denied_count),
      errorCount: toNum(row?.error_count),
      successRate: totalRequests > 0 ? successCount / totalRequests : 0,
      avgLatencyMs: Math.round(toNum(row?.avg_latency_ms)),
      estimatedCostUsd: toNum(row?.estimated_cost_usd)
    };

    const clauses = ["l.org_id = $1", "l.created_at >= $2::timestamptz"];
    const params: unknown[] = [orgId, sinceIso];

    if (opts.toolName) {
      params.push(opts.toolName);
      clauses.push(`l.tool_name = $${params.length}`);
    }
    if (opts.status) {
      params.push(opts.status);
      clauses.push(`l.status = $${params.length}`);
    }
    if (opts.query?.trim()) {
      params.push(`%${escapeSqlLikePattern(opts.query.trim())}%`);
      const p = `$${params.length}`;
      clauses.push(
        `(l.query_or_domain ILIKE ${p} ESCAPE '\\' OR COALESCE(u.email, l.user_id) ILIKE ${p} ESCAPE '\\' OR l.provider_type ILIKE ${p} ESCAPE '\\')`
      );
    }

    const whereSql = `WHERE ${clauses.join(" AND ")}`;
    const countRes = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM cc_web_tool_usage_logs l
       LEFT JOIN cc_users u ON l.user_id = u.id
       ${whereSql}`,
      params
    );
    const total = Number(countRes.rows[0]?.cnt ?? 0);

    const { limit, offset } = parsePaginationParams(
      { limit: opts.limit, offset: opts.offset },
      { limit: 20, maxLimit: 200 }
    );
    params.push(limit, offset);

    const logsRes = await this.db.query<WebToolUsageLogRow>(
      `SELECT l.*, u.email AS user_email
       FROM cc_web_tool_usage_logs l
       LEFT JOIN cc_users u ON l.user_id = u.id
       ${whereSql}
       ORDER BY l.created_at DESC, l.id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    return {
      stats,
      logs: logsRes.rows.map(mapUsageLogRow),
      total
    };
  }
}
