/**
 * Issue #903 控制平面回归测试：
 * 验证新增静态 DDL 迁移 `0048_model_reasoning_effort_wire_map.sql` 在 PGlite 下正确建列，
 * 且 `reasoningEffortWireMap`（例如 `{ low: "minimal" }`）经过保存、模型列表读取与生效目录查询无损往返。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  AuthTokensResponse,
  ControlModelSummary,
  ControlProviderSummary,
  EffectiveCatalogResponse
} from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

describe("Issue #903: control-plane reasoningEffortWireMap persistence", () => {
  it("persists and reloads reasoningEffortWireMap across upsertModel, listModels, and getEffectiveCatalog", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-903-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");
    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });

    const bootstrapRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "WireMap Org",
        email: "admin@wiremap.test",
        displayName: "Admin",
        password: "Password123!"
      })
    });
    expect(bootstrapRes.status).toBe(201);
    const auth = (await bootstrapRes.json()) as AuthTokensResponse;
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${auth.accessToken}`
    };

    const provRes = await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Custom Minimal Provider",
        type: "openai",
        baseUrl: "https://custom.invalid/v1",
        apiKey: "sk-custom-903",
        enabled: true
      })
    });
    expect(provRes.status).toBe(201);
    const provider = (await provRes.json()) as ControlProviderSummary;

    const upsertRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerId: provider.id,
        modelKey: "alias-minimal",
        label: "Alias Minimal",
        enabled: true,
        supportsReasoning: true,
        supportedReasoningEfforts: ["low", "high"],
        reasoningEffortWireMap: { low: "minimal" },
        reasoningEffort: "low",
        contextWindowTokens: 128_000,
        maxOutputTokens: 16_384,
        temperature: 0.2,
        visibility: "org_all"
      })
    });
    expect(upsertRes.status).toBe(200);
    const saved = (await upsertRes.json()) as ControlModelSummary;
    expect(saved.supportedReasoningEfforts).toEqual(["low", "high"]);
    expect(saved.reasoningEffortWireMap).toEqual({ low: "minimal" });

    // 重新从管理接口与生效目录接口加载，确认 wire map 持久化无损
    const listRes = await fetch(`${baseUrl}/api/admin/models`, { headers });
    expect(listRes.status).toBe(200);
    const listedRaw = (await listRes.json()) as
      | ControlModelSummary[]
      | { items?: ControlModelSummary[]; models?: ControlModelSummary[] };
    const listedModels = Array.isArray(listedRaw)
      ? listedRaw
      : (listedRaw.items ?? listedRaw.models ?? []);
    expect(listedModels[0]?.reasoningEffortWireMap).toEqual({ low: "minimal" });

    const catRes = await fetch(`${baseUrl}/api/me/catalog`, { headers });
    expect(catRes.status).toBe(200);
    const catalog = (await catRes.json()) as EffectiveCatalogResponse;
    expect(catalog.models[0]?.reasoningEffortWireMap).toEqual({ low: "minimal" });
  }, 30_000);
});
