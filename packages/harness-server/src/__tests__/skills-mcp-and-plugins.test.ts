import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createLocalDriver } from "@tracking-harness/driver-local";
import type { JsonRpcResponse } from "@tracking-harness/protocol";
import { createHarnessServer } from "../index.js";
import { cleanups, registerServerCleanup } from "./helpers/harness-server-helpers.js";

registerServerCleanup();

describe("harness-server skills, memories, MCP & plugins RPC", () => {
  it("handles skills.read/toggle and memories.read/write/toggle RPCs with path safety and live context sync (#98)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-98-"));
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-home-98-"));
    await fs.mkdir(path.join(tmpDir, ".agents", "skills", "srv-proj-skill"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, ".agents", "skills", "srv-proj-skill", "SKILL.md"),
      "---\nname: srv-proj-skill\ndescription: Server project skill\n---\n# Server Skill Body\n",
      "utf8"
    );
    await fs.mkdir(path.join(homeDir, ".agents", "skills", "srv-global-skill"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".agents", "skills", "srv-global-skill", "SKILL.md"),
      "---\nname: srv-global-skill\ndescription: Server global skill\n---\n# Global Skill Body\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(tmpDir, "AGENTS.md"),
      "# Repo Rules\nInitial project instructions.\n",
      "utf8"
    );

    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      homeDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
      await fs.rm(homeDir, { recursive: true, force: true });
    });

    let rpcSeq = 1;
    const rpc = async (method: string, params: unknown = {}) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: rpcSeq++, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    const sessRes = await rpc("session.create", { title: "Skills/Memory RPC" });
    const sessionId = (sessRes.result as { id: string }).id;

    const skillsListRes = await rpc("skills.list");
    const skills = skillsListRes.result as Array<{ id: string; scope: string; enabled: boolean }>;
    expect(skills.find((s) => s.id === "srv-proj-skill")).toMatchObject({
      scope: "project",
      enabled: true
    });
    expect(skills.find((s) => s.id === "srv-global-skill")).toMatchObject({
      scope: "global",
      enabled: true
    });

    const readSkillRes = await rpc("skills.read", { id: "srv-proj-skill" });
    expect((readSkillRes.result as { content: string }).content).toContain("# Server Skill Body");

    const beforeDetail = (await rpc("session.get", { sessionId })).result as {
      context?: { categories: Array<{ key: string; tokens: number }> };
    };
    const beforeSkillsTok =
      beforeDetail.context?.categories.find((c) => c.key === "skills")?.tokens ?? 0;
    const beforeMemTok =
      beforeDetail.context?.categories.find((c) => c.key === "memory_files")?.tokens ?? 0;
    expect(beforeSkillsTok).toBeGreaterThan(0);
    expect(beforeMemTok).toBeGreaterThan(0);

    await rpc("skills.toggle", { id: "srv-proj-skill", enabled: false });
    const afterToggleDetail = (await rpc("session.get", { sessionId })).result as {
      context?: { categories: Array<{ key: string; tokens: number }> };
    };
    const afterSkillsTok =
      afterToggleDetail.context?.categories.find((c) => c.key === "skills")?.tokens ?? 0;
    expect(afterSkillsTok).toBeLessThan(beforeSkillsTok);

    const readMemRes = await rpc("memories.read", { path: "/memories/AGENTS.md" });
    expect((readMemRes.result as { content: string }).content).toContain("Initial project instructions.");

    const updatedMemory =
      "# Repo Rules\n" + "Expanded memory directive for token delta verification. ".repeat(6);
    const writeMemRes = await rpc("memories.write", {
      path: "/memories/AGENTS.md",
      content: updatedMemory
    });
    expect((writeMemRes.result as { tokensEstimate: number }).tokensEstimate).toBe(
      Math.ceil(updatedMemory.length / 4)
    );
    expect(await fs.readFile(path.join(tmpDir, "AGENTS.md"), "utf8")).toBe(updatedMemory);

    const afterWriteDetail = (await rpc("session.get", { sessionId })).result as {
      context?: { categories: Array<{ key: string; tokens: number }> };
    };
    const afterWriteMemTok =
      afterWriteDetail.context?.categories.find((c) => c.key === "memory_files")?.tokens ?? 0;
    expect(afterWriteMemTok).toBeGreaterThan(beforeMemTok);

    await rpc("memories.toggle", { path: "/memories/AGENTS.md", enabled: false });
    const afterMemOffDetail = (await rpc("session.get", { sessionId })).result as {
      context?: { categories: Array<{ key: string; tokens: number }> };
    };
    expect(
      afterMemOffDetail.context?.categories.find((c) => c.key === "memory_files")?.tokens
    ).toBe(0);

    const badRead = await rpc("memories.read", { path: "/memories/../secret.txt" });
    expect(badRead.error?.message).toMatch(/access denied|not found/i);
    const badWrite = await rpc("memories.write", {
      path: "/memories/../../pwn.txt",
      content: "nope"
    });
    expect(badWrite.error?.message).toMatch(/denied/i);
  });

  it("handles skills.write and skills.import RPCs with path safety and live context sync (#181)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-181-"));
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-home-181-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      homeDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
      await fs.rm(homeDir, { recursive: true, force: true });
    });

    const rpc = async (method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: `${method}-${Date.now()}`, method, params })
      });
      return res.json() as Promise<{ result?: unknown; error?: { message: string } }>;
    };

    const createdSess = (await rpc("session.create", { title: "Skill write RPC" })).result as {
      id: string;
    };

    const skillCreateRes = await rpc("skills.write", {
      id: "srv-created-skill",
      scope: "project",
      mode: "create",
      content: "---\nname: srv-created-skill\ndescription: Created via RPC\n---\n\n# Initial Body"
    });
    expect((skillCreateRes.result as { id: string; scope: string })).toMatchObject({
      id: "srv-created-skill",
      scope: "project"
    });

    const skillEditRes = await rpc("skills.write", {
      id: "srv-created-skill",
      scope: "project",
      mode: "edit",
      content: "---\nname: srv-created-skill\ndescription: Edited via RPC\n---\n\n# Edited Body Next Turn"
    });
    expect((skillEditRes.result as { description: string }).description).toBe("Edited via RPC");
    const readCreatedAfterEdit = await rpc("skills.read", { id: "srv-created-skill" });
    expect((readCreatedAfterEdit.result as { content: string }).content).toContain("# Edited Body Next Turn");

    const skillImportRes = await rpc("skills.import", {
      id: "srv-imported-skill",
      scope: "global",
      files: [
        { relativePath: "SKILL.md", content: "---\ndescription: Imported via RPC\n---\n\n# Imported" },
        { relativePath: "docs/note.md", content: "Extra note" }
      ]
    });
    expect((skillImportRes.result as { id: string; scope: string })).toMatchObject({
      id: "srv-imported-skill",
      scope: "global"
    });

    const detailRes = (await rpc("session.get", { sessionId: createdSess.id })).result as {
      context?: { skillsList?: Array<{ id: string }> };
    };
    const skillIdsInCtx = (detailRes.context?.skillsList ?? []).map((s) => s.id);
    expect(skillIdsInCtx).toContain("srv-created-skill");
    expect(skillIdsInCtx).toContain("srv-imported-skill");

    const badSkillImport = await rpc("skills.import", {
      id: "srv-bad-import",
      scope: "project",
      files: [{ relativePath: "README.md", content: "missing skill md" }]
    });
    expect(badSkillImport.error?.message).toContain("缺少顶层 SKILL.md");

    const badSkillWrite = await rpc("skills.write", {
      id: "../escape-skill",
      scope: "project",
      content: "# Escape",
      mode: "create"
    });
    expect(badSkillWrite.error?.message).toMatch(/非法字符或路径穿越/);
  }, 15_000);

  it("handles mcp.test RPC, masks secrets in settings.get/mcp.list, and syncs plugin toggles", async () => {
    const seenHeaders: string[] = [];
    const mcpHttpStub = http.createServer((req, res) => {
      const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
      seenHeaders.push(auth);
      if (auth !== "Bearer srv-secret-abc123") {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method?: string }) : {};
        if (body.method === "notifications/initialized" || body.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        if (body.method === "initialize") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "srv-mcp-stub", version: "1.0.0" }
              }
            })
          );
          return;
        }
        if (body.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [
                  {
                    name: "query_catalog",
                    description: "Stub query",
                    inputSchema: { type: "object", properties: {} }
                  }
                ]
              }
            })
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
      });
    });

    await new Promise<void>((resolve) => mcpHttpStub.listen(0, "127.0.0.1", () => resolve()));
    const stubPort = (mcpHttpStub.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => mcpHttpStub.close(() => resolve())));

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-mcp-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");
    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    const rpc = async (method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: `mcp_${Date.now()}`, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    const saved = (
      await rpc("settings.update", {
        mcpServers: [
          {
            id: "srv-stub",
            name: "Stub HTTP",
            transport: "streamable_http",
            url: `http://127.0.0.1:${stubPort}/mcp`,
            headers: {
              Authorization: "Bearer srv-secret-abc123",
              "X-Tenant": "public-val"
            },
            enabled: false,
            toolCount: 0
          }
        ]
      })
    ).result as { mcpServers: Array<{ id: string; headers?: Record<string, string>; toolCount: number }> };

    expect(saved.mcpServers[0]?.headers?.Authorization).not.toContain("srv-secret-abc123");
    expect(saved.mcpServers[0]?.headers?.["X-Tenant"]).toBe("public-val");

    const listedBefore = (await rpc("mcp.list", {})).result as Array<{
      id: string;
      headers?: Record<string, string>;
      toolCount: number;
      enabled: boolean;
    }>;
    expect(listedBefore[0]?.headers?.Authorization).not.toContain("srv-secret-abc123");

    const testRes = (await rpc("mcp.test", { id: "srv-stub" })).result as {
      ok: boolean;
      toolCount: number;
      tools: Array<{ name: string }>;
    };
    expect(testRes.ok).toBe(true);
    expect(testRes.toolCount).toBe(1);
    expect(testRes.tools[0]?.name).toBe("query_catalog");
    expect(seenHeaders).toContain("Bearer srv-secret-abc123");

    // 通过插件开启与关闭连接器，应反映在 mcp.list 结果中 (@author ding.shichen)
    await rpc("settings.update", {
      plugins: [
        {
          id: "plg-stub",
          name: "Stub Pack",
          description: "Test Pack",
          enabled: true,
          skills: [],
          mcpServerIds: ["srv-stub"]
        }
      ]
    });
    const afterPluginEnable = (await rpc("mcp.list", {})).result as Array<{ id: string; enabled: boolean; toolCount: number }>;
    expect(afterPluginEnable[0]?.enabled).toBe(true);
    expect(afterPluginEnable[0]?.toolCount).toBe(1);

    await rpc("settings.update", {
      plugins: [
        {
          id: "plg-stub",
          name: "Stub Pack",
          description: "Test Pack",
          enabled: false,
          skills: [],
          mcpServerIds: ["srv-stub"]
        }
      ]
    });
    const afterPluginDisable = (await rpc("mcp.list", {})).result as Array<{ id: string; enabled: boolean }>;
    expect(afterPluginDisable[0]?.enabled).toBe(false);
  }, 15_000);
});
