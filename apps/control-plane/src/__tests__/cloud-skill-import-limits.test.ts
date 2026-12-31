import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AuthTokensResponse, SkillSummary } from "@tracking-harness/protocol";
import { createControlPlaneServer, LocalProcessSandboxLifecycleManager } from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

/**
 * 中控 /rpc 代理大体积技能目录导入回归测试（突破旧版 2 MB 技能限制与 16 MB Fastify 请求体上限）。
 * @author ding.shichen
 */
describe("apps/control-plane /rpc skills.import 50MB 透传与上限校验", () => {
  it("支持通过中控 /rpc 向云端会话沙箱导入超过原 16MB bodyLimit（18MB）的技能目录", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-skill-50mb-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Skill Limit Lab",
          email: "skill-owner@lab.test",
          displayName: "Skill Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const callRpc = async (method: string, params: unknown = {}, sessionId?: string) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      };
      if (sessionId) {
        headers["X-Session-Id"] = sessionId;
      }
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: `${method}-${Date.now()}`, method, params })
      });
      return {
        status: res.status,
        json: (await res.json()) as { result?: unknown; error?: { message: string } }
      };
    };

    const sessRes = await callRpc("session.create", { title: "Large Skill Import Session" });
    expect(sessRes.status).toBe(200);
    const sessionId = (sessRes.json.result as { id: string }).id;
    expect(sessionId).toBeTruthy();

    // 18 MB 载荷：同时突破旧版 2 MB 技能限制与旧版 16 MB Fastify 默认 bodyLimit
    const largeDoc = "S".repeat(18 * 1024 * 1024);
    const binarySample = Buffer.from([0x00, 0x01, 0x02, 0x89, 0x50, 0x4e, 0x47, 0xff]);
    const importRes = await callRpc(
      "skills.import",
      {
        id: "cloud-18mb-skill",
        scope: "project",
        files: [
          {
            relativePath: "SKILL.md",
            content: "---\nname: cloud-18mb-skill\ndescription: 18MB cloud skill\n---\n\n# 18MB Skill"
          },
          {
            relativePath: "references/large-manual.md",
            content: largeDoc
          },
          {
            relativePath: "assets/raw.bin",
            content: binarySample.toString("base64"),
            encoding: "base64"
          }
        ]
      },
      sessionId
    );

    expect(importRes.status).toBe(200);
    expect(importRes.json.error).toBeUndefined();
    const saved = importRes.json.result as SkillSummary;
    expect(saved.id).toBe("cloud-18mb-skill");
    expect(saved.description).toBe("18MB cloud skill");

    const listRes = await callRpc("skills.list", {}, sessionId);
    expect(listRes.status).toBe(200);
    const skills = listRes.json.result as SkillSummary[];
    expect(skills.some((s) => s.id === "cloud-18mb-skill")).toBe(true);
  }, 30_000);
});
