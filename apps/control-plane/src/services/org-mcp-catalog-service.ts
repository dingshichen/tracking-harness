import {
  redactMcpRecord,
  restoreMaskedMcpRecord,
  type McpCatalogCategory,
  type OrgMcpCatalogItem,
  type OrgMcpCatalogUpsertInput
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase } from "../db/client.js";
import { decryptSecret, encryptSecret } from "../db/crypto.js";
import { HttpError, newId, toIso, toStringArray } from "../errors.js";
import type { AuditService } from "./audit-service.js";

interface OrgMcpCatalogRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  name: string;
  description: string;
  category: McpCatalogCategory;
  transport: "stdio" | "sse" | "streamable_http";
  command: string | null;
  args_json: unknown;
  env_encrypted: string | null;
  env_masked_json: unknown;
  secret_env_keys_json: unknown;
  url: string | null;
  headers_encrypted: string | null;
  headers_masked_json: unknown;
  secret_header_keys_json: unknown;
  enabled: boolean;
  created_at: unknown;
  updated_at: unknown;
}

function parseJsonRecord(val: unknown): Record<string, string> {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }
  if (typeof val === "string" && val.trim()) {
    try {
      const parsed = JSON.parse(val);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === "string") out[k] = v;
        }
        return out;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function validateCatalogUrl(raw?: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    throw new HttpError(400, "VALIDATION_ERROR", "Server URL is required for HTTP/SSE MCP catalog entries.");
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new HttpError(400, "VALIDATION_ERROR", "Server URL must start with http:// or https://.");
  }
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname) {
      throw new HttpError(400, "VALIDATION_ERROR", "Please enter a valid http(s):// URL.");
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, "VALIDATION_ERROR", "Please enter a valid http(s):// URL.");
  }
  return trimmed;
}

function mapCatalogRow(row: OrgMcpCatalogRow): OrgMcpCatalogItem {
  const secretEnvKeys = toStringArray(row.secret_env_keys_json);
  const secretHeaderKeys = toStringArray(row.secret_header_keys_json);
  const envRedacted = redactMcpRecord(parseJsonRecord(row.env_masked_json), secretEnvKeys);
  const headersRedacted = redactMcpRecord(parseJsonRecord(row.headers_masked_json), secretHeaderKeys);

  return {
    id: row.id,
    orgId: row.org_id,
    name: row.name,
    description: row.description ?? "",
    category: row.category ?? "developer",
    transport: row.transport,
    command: row.command,
    args: toStringArray(row.args_json),
    env: envRedacted.record ?? {},
    secretEnvKeys: envRedacted.secretKeys,
    url: row.url,
    headers: headersRedacted.record ?? {},
    secretHeaderKeys: headersRedacted.secretKeys,
    enabled: Boolean(row.enabled),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

/**
 * 组织级推荐 MCP 连接器目录服务：负责增删改查、敏感 env/headers 的 AES-256-GCM 加密落库、
 * 掩码回显及审计留痕（严禁在响应或审计详情中输出明文凭据）。
 * @author ding.shichen
 */
export class OrgMcpCatalogService {
  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly audit: AuditService,
    private readonly encryptionKey?: string
  ) {}

  private decryptRecord(encrypted: string | null): Record<string, string> {
    if (!encrypted) return {};
    try {
      const json = decryptSecret(encrypted, this.encryptionKey);
      return parseJsonRecord(json);
    } catch {
      return {};
    }
  }

  async listCatalog(
    orgId: string,
    options: { enabledOnly?: boolean } = {}
  ): Promise<OrgMcpCatalogItem[]> {
    const res = options.enabledOnly
      ? await this.db.query<OrgMcpCatalogRow>(
          `SELECT * FROM cc_org_mcp_catalog
           WHERE org_id = $1 AND enabled = TRUE
           ORDER BY created_at DESC`,
          [orgId]
        )
      : await this.db.query<OrgMcpCatalogRow>(
          `SELECT * FROM cc_org_mcp_catalog
           WHERE org_id = $1
           ORDER BY created_at DESC`,
          [orgId]
        );
    return res.rows.map(mapCatalogRow);
  }

  async upsertCatalogItem(
    ctx: {
      orgId: string;
      actorUserId: string;
      actorEmail: string;
      sourceIp?: string;
    },
    input: OrgMcpCatalogUpsertInput
  ): Promise<OrgMcpCatalogItem> {
    let existing: OrgMcpCatalogRow | undefined;
    if (input.id) {
      const found = await this.db.query<OrgMcpCatalogRow>(
        "SELECT * FROM cc_org_mcp_catalog WHERE id = $1",
        [input.id]
      );
      existing = found.rows[0];
      if (!existing) {
        throw new HttpError(404, "MCP_CATALOG_NOT_FOUND", `MCP catalog item not found: ${input.id}`);
      }
      if (existing.org_id !== ctx.orgId) {
        throw new HttpError(403, "MCP_CATALOG_ACCESS_DENIED", "MCP catalog item belongs to another organization.");
      }
    }

    const command = input.transport === "stdio" ? (input.command ?? "").trim() : null;
    if (input.transport === "stdio" && !command) {
      throw new HttpError(400, "VALIDATION_ERROR", "Command is required for stdio MCP catalog entries.");
    }
    const url = input.transport !== "stdio" ? validateCatalogUrl(input.url) : null;
    const args = input.transport === "stdio" ? input.args.filter((a) => a.trim() !== "") : [];

    const existingPlainEnv = existing ? this.decryptRecord(existing.env_encrypted) : {};
    const existingPlainHeaders = existing ? this.decryptRecord(existing.headers_encrypted) : {};

    const finalEnv =
      input.transport === "stdio"
        ? restoreMaskedMcpRecord(input.env, existingPlainEnv) ?? {}
        : {};
    const finalHeaders =
      input.transport !== "stdio"
        ? restoreMaskedMcpRecord(input.headers, existingPlainHeaders) ?? {}
        : {};

    const envRedacted = redactMcpRecord(finalEnv, input.secretEnvKeys);
    const headersRedacted = redactMcpRecord(finalHeaders, input.secretHeaderKeys);

    const envEncrypted =
      Object.keys(finalEnv).length > 0
        ? encryptSecret(JSON.stringify(finalEnv), this.encryptionKey)
        : null;
    const headersEncrypted =
      Object.keys(finalHeaders).length > 0
        ? encryptSecret(JSON.stringify(finalHeaders), this.encryptionKey)
        : null;

    const id = existing?.id ?? newId("omcp");
    const res = existing
      ? await this.db.query<OrgMcpCatalogRow>(
          `UPDATE cc_org_mcp_catalog
           SET name = $1,
               description = $2,
               category = $3,
               transport = $4,
               command = $5,
               args_json = $6::jsonb,
               env_encrypted = $7,
               env_masked_json = $8::jsonb,
               secret_env_keys_json = $9::jsonb,
               url = $10,
               headers_encrypted = $11,
               headers_masked_json = $12::jsonb,
               secret_header_keys_json = $13::jsonb,
               enabled = $14,
               updated_at = NOW()
           WHERE id = $15 AND org_id = $16
           RETURNING *`,
          [
            input.name.trim(),
            input.description.trim(),
            input.category,
            input.transport,
            command,
            JSON.stringify(args),
            envEncrypted,
            JSON.stringify(envRedacted.record ?? {}),
            JSON.stringify(envRedacted.secretKeys),
            url,
            headersEncrypted,
            JSON.stringify(headersRedacted.record ?? {}),
            JSON.stringify(headersRedacted.secretKeys),
            input.enabled,
            id,
            ctx.orgId
          ]
        )
      : await this.db.query<OrgMcpCatalogRow>(
          `INSERT INTO cc_org_mcp_catalog
           (id, org_id, name, description, category, transport, command, args_json,
            env_encrypted, env_masked_json, secret_env_keys_json,
            url, headers_encrypted, headers_masked_json, secret_header_keys_json, enabled)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb, $11::jsonb, $12, $13, $14::jsonb, $15::jsonb, $16)
           RETURNING *`,
          [
            id,
            ctx.orgId,
            input.name.trim(),
            input.description.trim(),
            input.category,
            input.transport,
            command,
            JSON.stringify(args),
            envEncrypted,
            JSON.stringify(envRedacted.record ?? {}),
            JSON.stringify(envRedacted.secretKeys),
            url,
            headersEncrypted,
            JSON.stringify(headersRedacted.record ?? {}),
            JSON.stringify(headersRedacted.secretKeys),
            input.enabled
          ]
        );

    await this.audit.record({
      orgId: ctx.orgId,
      actorUserId: ctx.actorUserId,
      actorEmail: ctx.actorEmail,
      action: existing ? "mcp_catalog.update" : "mcp_catalog.create",
      targetType: "mcp_catalog",
      targetId: id,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: {
        name: input.name.trim(),
        transport: input.transport,
        category: input.category,
        enabled: input.enabled,
        envKeys: Object.keys(finalEnv),
        headerKeys: Object.keys(finalHeaders)
      }
    });

    return mapCatalogRow(res.rows[0]!);
  }

  async deleteCatalogItem(
    ctx: {
      orgId: string;
      actorUserId: string;
      actorEmail: string;
      sourceIp?: string;
    },
    itemId: string
  ): Promise<boolean> {
    const found = await this.db.query<{ id: string; org_id: string; name: string }>(
      "SELECT id, org_id, name FROM cc_org_mcp_catalog WHERE id = $1",
      [itemId]
    );
    const existing = found.rows[0];
    if (!existing) {
      return false;
    }
    if (existing.org_id !== ctx.orgId) {
      throw new HttpError(403, "MCP_CATALOG_ACCESS_DENIED", "MCP catalog item belongs to another organization.");
    }
    const res = await this.db.query(
      "DELETE FROM cc_org_mcp_catalog WHERE id = $1 AND org_id = $2",
      [itemId, ctx.orgId]
    );
    await this.audit.record({
      orgId: ctx.orgId,
      actorUserId: ctx.actorUserId,
      actorEmail: ctx.actorEmail,
      action: "mcp_catalog.delete",
      targetType: "mcp_catalog",
      targetId: itemId,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: { name: existing.name }
    });
    return (res.rowCount ?? 0) > 0;
  }
}
