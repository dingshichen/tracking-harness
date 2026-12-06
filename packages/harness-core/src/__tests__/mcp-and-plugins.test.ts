import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildCloudGitHubMcpServerConfig,
  DEFAULT_MCP_SECURITY_POLICY,
  parseWorkspaceMcpJson,
  type ManagedRuntimeContext,
  IHarnessDriver,
  McpServerConfig,
  PluginConfig
} from "@tracking-harness/protocol";
import { DeterministicMockChatModel, HarnessEngine, HarnessMcpManager } from "../index.js";
import {
  enableMockProviderAndModel,
  createInMemoryDriver,
  waitForStatus,
  startLocalStreamableMcpStub
} from "./helpers/harness-core-helpers.js";

describe("HarnessEngine MCP secrets, OAuth, sandbox policy, resources & plugins", () => {
  it("persists MCP headers/env securely, preserves secrets across masked updates, tests live tools, and scrubs errors", async () => {
    const mcpStub = await startLocalStreamableMcpStub("Bearer mcp-secret-token-xyz");
    try {
      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({ driver });
      await enableMockProviderAndModel(engine);

      const initialServer: McpServerConfig = {
        id: "stub-docs",
        name: "Stub Docs",
        transport: "streamable_http",
        url: mcpStub.url,
        headers: {
          Authorization: "Bearer mcp-secret-token-xyz",
          "X-Workspace": "alpha"
        },
        enabled: true,
        toolCount: 0
      };

      const savedClientView = await engine.updateSettings({
        mcpServers: [initialServer]
      });
      // getSettings/updateSettings 对客户端回传掩码后的敏感 header，非敏感头原样保留 (@author ding.shichen)
      expect(savedClientView.mcpServers[0]?.headers?.Authorization).not.toContain("mcp-secret-token-xyz");
      expect(savedClientView.mcpServers[0]?.headers?.["X-Workspace"]).toBe("alpha");

      // 客户端仅编辑 description 并回传掩码后的 mcpServers，原有明文 secret 不得被覆盖 (@author ding.shichen)
      await engine.updateSettings({
        mcpServers: savedClientView.mcpServers.map((s) => ({ ...s, description: "Updated desc" }))
      });

      const testOk = await engine.testMcpServer({ id: "stub-docs" });
      expect(testOk.ok).toBe(true);
      expect(testOk.toolCount).toBe(1);
      expect(testOk.tools.map((t) => t.name)).toEqual(["ping_docs"]);
      expect(mcpStub.seenAuthHeaders).toContain("Bearer mcp-secret-token-xyz");

      const afterTestSettings = await engine.getSettings();
      expect(afterTestSettings.mcpServers[0]?.toolCount).toBe(1);
      expect(afterTestSettings.mcpServers[0]?.lastTestStatus).toBe("ok");

      // 连接失败时错误信息必须对 env/headers 敏感值脱敏 (@author ding.shichen)
      const failTest = await engine.testMcpServer({
        server: {
          id: "bad-remote",
          name: "Bad Remote",
          transport: "streamable_http",
          url: "http://127.0.0.1:1/sk-secret-probe-999",
          headers: { Authorization: "sk-secret-probe-999" },
          enabled: false,
          toolCount: 0
        }
      });
      expect(failTest.ok).toBe(false);
      expect(failTest.error ?? "").not.toContain("sk-secret-probe-999");
    } finally {
      await mcpStub.close();
    }
  });

  it("enforces cloud sandbox MCP security policy when updating, toggling, or testing connectors", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({
      driver,
      mcpSecurityPolicy: {
        allowCustomMcpInSandbox: false,
        allowedTransports: ["streamable_http"],
        allowedStdioCommands: [],
        blockedStdioCommands: ["bash", "sh"],
        allowedRemoteHostPatterns: ["127.0.0.1"]
      }
    });

    await expect(
      engine.updateSettings({
        mcpServers: [
          {
            id: "custom-unlisted",
            name: "Custom",
            transport: "streamable_http",
            url: "https://evil.example.com/mcp",
            enabled: true,
            toolCount: 0
          }
        ]
      })
    ).rejects.toThrow(/组织沙箱策略/);

    await expect(
      engine.testMcpServer({
        server: {
          id: "catalog_blocked_transport",
          templateId: "org_local",
          name: "Org Stdio",
          transport: "stdio",
          command: "npx",
          enabled: true,
          toolCount: 0
        }
      })
    ).resolves.toMatchObject({
      ok: false,
      toolCount: 0,
      error: expect.stringMatching(/已禁用\s*"stdio"\s*传输协议/)
    });

    await engine.updateSettings({
      mcpServers: [
        {
          id: "disabled-unlisted",
          name: "Disabled Unlisted",
          transport: "streamable_http",
          url: "https://evil.example.com/mcp",
          enabled: false,
          toolCount: 0
        }
      ]
    });
    await expect(engine.toggleMcpServer("disabled-unlisted", true)).rejects.toThrow(
      /组织沙箱策略/
    );
  });

  it("synchronizes plugin skills + MCP servers across engine assembly, shared-item protection, and ContextSnapshot", async () => {
    const mcpStub = await startLocalStreamableMcpStub("Bearer plugin-mcp-token");
    try {
      const skillDocs = new Map<string, string>([
        ["docs-skill", "---\nname: docs-skill\ndescription: Docs helper\n---\nPLUGIN_SKILL_PROMPT_TOKEN"],
        ["core-skill", "---\nname: core-skill\ndescription: Core helper\n---\nCORE_SKILL_PROMPT_TOKEN"]
      ]);
      const baseDriver = createInMemoryDriver();
      const driver: IHarnessDriver = {
        ...baseDriver,
        env: {
          ...baseDriver.env,
          listSkills: async () => [
            {
              id: "docs-skill",
              name: "docs-skill",
              description: "Docs helper",
              path: "/skills/docs-skill/SKILL.md",
              scope: "project",
              enabled: true,
              tokensEstimate: 40
            },
            {
              id: "core-skill",
              name: "core-skill",
              description: "Core helper",
              path: "/skills/core-skill/SKILL.md",
              scope: "global",
              enabled: true,
              tokensEstimate: 40
            }
          ],
          readSkillFile: async (_wsRoot, relPath) => {
            const normalized = relPath.replace(/^\/+/, "").replace(/^skills\//, "");
            const name = normalized.split("/").filter(Boolean)[0] ?? "";
            return skillDocs.get(name) ?? null;
          }
        }
      };

      const capturedPrompts: string[] = [];
      class ProbeModel extends DeterministicMockChatModel {
        override bindTools(...args: Parameters<DeterministicMockChatModel["bindTools"]>) {
          const bound = super.bindTools(...args);
          const clone = new ProbeModel({ modelName: this.modelName });
          Object.assign(clone, bound);
          return clone;
        }

        override async *_streamResponseChunks(
          messages: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[0],
          options: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[1],
          runManager?: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[2]
        ) {
          capturedPrompts.push(
            messages
              .filter((m) => m.getType() === "system")
              .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
              .join("\n")
          );
          yield* super._streamResponseChunks(messages, options, runManager);
        }
      }

      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          mockModelFactory: (cfg) => new ProbeModel({ modelName: cfg.model })
        }
      });
      await enableMockProviderAndModel(engine);

      const docsMcp: McpServerConfig = {
        id: "stub-docs",
        name: "Stub Docs",
        transport: "streamable_http",
        url: mcpStub.url,
        headers: { Authorization: "Bearer plugin-mcp-token" },
        enabled: false,
        toolCount: 0
      };
      const docsPlugin: PluginConfig = {
        id: "plugin-docs-suite",
        name: "Docs Suite",
        description: "Bundle docs skill + stub MCP",
        enabled: true,
        skills: ["docs-skill"],
        mcpServerIds: ["stub-docs"]
      };

      // 添加并启用 Plugin：应自动启用关联的 docs-skill 与 stub-docs (@author ding.shichen)
      const afterEnable = await engine.updateSettings({
        mcpServers: [docsMcp],
        disabledSkillIds: ["docs-skill"],
        plugins: [docsPlugin]
      });
      expect(afterEnable.mcpServers.find((s) => s.id === "stub-docs")?.enabled).toBe(true);
      expect(afterEnable.disabledSkillIds).not.toContain("docs-skill");

      const session = await engine.createSession({ title: "Plugin Closed Loop #102" });
      await engine.sendMessage({ sessionId: session.id, content: "Turn 1 with plugin enabled" });
      await waitForStatus(engine, session.id, "idle");

      expect(capturedPrompts[0]).toContain("docs-skill");
      const detailEnabled = await engine.getSessionDetail(session.id);
      expect(detailEnabled.context?.skillsList.map((s) => s.id)).toContain("docs-skill");
      expect(detailEnabled.context?.mcpToolsList.some((t) => t.source === "stub-docs")).toBe(true);
      const enabledMcpTokens =
        detailEnabled.context?.categories.find((c) => c.key === "mcp_tools")?.tokens ?? 0;
      expect(enabledMcpTokens).toBeGreaterThan(0);

      // 停用 Plugin：关联 MCP 与 Skill 同步停用，ContextSnapshot 即时清零 mcp_tools，下轮系统提示不再注入 docs-skill (@author ding.shichen)
      const afterDisable = await engine.updateSettings({
        plugins: [{ ...docsPlugin, enabled: false }]
      });
      expect(afterDisable.mcpServers.find((s) => s.id === "stub-docs")?.enabled).toBe(false);
      expect(afterDisable.disabledSkillIds).toContain("docs-skill");

      const detailDisabled = await engine.getSessionDetail(session.id);
      expect(detailDisabled.context?.skillsList.map((s) => s.id)).not.toContain("docs-skill");
      expect(detailDisabled.context?.mcpToolsList).toEqual([]);
      expect(
        detailDisabled.context?.categories.find((c) => c.key === "mcp_tools")?.tokens ?? -1
      ).toBe(0);

      await engine.sendMessage({ sessionId: session.id, content: "Turn 2 with plugin disabled" });
      await waitForStatus(engine, session.id, "idle");
      expect(capturedPrompts[1]).not.toContain("docs-skill");

      // 共享保护：两个启用的插件均关联 docs-skill，仅关闭其中一个时 docs-skill 必须继续保留启用 (@author ding.shichen)
      const sharedPlugin: PluginConfig = {
        id: "plugin-shared-docs",
        name: "Shared Docs Pack",
        description: "Shares docs-skill",
        enabled: true,
        skills: ["docs-skill"],
        mcpServerIds: []
      };
      await engine.updateSettings({
        plugins: [{ ...docsPlugin, enabled: true }, sharedPlugin]
      });
      const afterPartialDisable = await engine.updateSettings({
        plugins: [{ ...docsPlugin, enabled: false }, sharedPlugin]
      });
      expect(afterPartialDisable.disabledSkillIds).not.toContain("docs-skill");
      expect(afterPartialDisable.mcpServers.find((s) => s.id === "stub-docs")?.enabled).toBe(false);
    } finally {
      await mcpStub.close();
    }
  });

  it("injects dynamic MCP OAuth Authorization header via HarnessMcpManager & HarnessEngine and redacts secret tokens in errors", async () => {
    const receivedAuthHeaders: string[] = [];
    const secretToken = "oauth_live_secret_token_998877";
    const remoteMcpServer = http.createServer((req, res) => {
      receivedAuthHeaders.push(String(req.headers.authorization ?? ""));
      // 返回包含动态令牌的错误体以验证脱敏保护
      res.writeHead(401, { "Content-Type": "text/plain" });
      res.end(`Rejected token Bearer ${secretToken} on remote MCP endpoint`);
    });
    await new Promise<void>((resolve) => remoteMcpServer.listen(0, "127.0.0.1", resolve));
    const addr = remoteMcpServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind mock remote MCP server");
    }
    const mcpUrl = `http://127.0.0.1:${addr.port}/mcp`;

    try {
      const mcpManager = new HarnessMcpManager();
      const directProbe = await mcpManager.testConnectionWithAssets(
        {
          id: "mcp-oauth-direct",
          name: "Direct OAuth MCP",
          transport: "streamable_http",
          url: mcpUrl,
          enabled: true,
          toolCount: 0,
          oauth: {
            enabled: true,
            authorizationUrl: "https://oauth.example.com/auth",
            tokenUrl: "https://oauth.example.com/token",
            clientId: "client-direct",
            scopes: ["read"]
          }
        },
        5_000,
        {
          resolveOAuthHeader: async () => `Bearer ${secretToken}`
        }
      );

      expect(receivedAuthHeaders[0]).toBe(`Bearer ${secretToken}`);
      expect(directProbe.result.ok).toBe(false);
      expect(directProbe.result.error ?? "").not.toContain(secretToken);

      // HarnessEngine 通过 managedContext.mcpOAuthGatewayBaseUrl 解析动态头并脱敏错误
      const gatewayRequests: Array<{ url: string; auth: string; body: string }> = [];
      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          fetchImpl: async (input, init) => {
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            gatewayRequests.push({
              url,
              auth: String((init?.headers as Record<string, string> | undefined)?.Authorization ?? ""),
              body: typeof init?.body === "string" ? init.body : ""
            });
            return new Response(
              JSON.stringify({
                connected: true,
                authorizationHeader: `Bearer ${secretToken}`,
                expiresAt: null
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
        }
      });

      engine.setManagedContext({
        managed: true,
        allowLocalCustomProviders: true,
        llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
        mcpOAuthGatewayBaseUrl: "http://127.0.0.1:17721/mcp-oauth",
        llmToken: "llm_exec_token_abc",
        models: []
      });

      const probeViaEngine = await engine.testMcpServer({
        server: {
          id: "mcp-oauth-engine",
          name: "Engine OAuth MCP",
          transport: "streamable_http",
          url: mcpUrl,
          enabled: true,
          toolCount: 0,
          oauth: {
            enabled: true,
            authorizationUrl: "https://oauth.example.com/auth",
            tokenUrl: "https://oauth.example.com/token",
            clientId: "client-engine",
            scopes: []
          }
        }
      });

      expect(gatewayRequests).toHaveLength(1);
      expect(gatewayRequests[0]?.url).toBe("http://127.0.0.1:17721/mcp-oauth/resolve");
      expect(gatewayRequests[0]?.auth).toBe("Bearer llm_exec_token_abc");
      expect(gatewayRequests[0]?.body).toContain("mcp-oauth-engine");
      expect(receivedAuthHeaders[1]).toBe(`Bearer ${secretToken}`);
      expect(probeViaEngine.ok).toBe(false);
      expect(probeViaEngine.error ?? "").not.toContain(secretToken);
    } finally {
      await new Promise<void>((resolve) => remoteMcpServer.close(() => resolve()));
    }
  });

  it("isolates failing MCP servers, redacts secrets, persists error status, and emits mcp.warning only on failure (#180)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-mcp-180-"));
    const stubPath = path.join(tmpDir, "mcp-stub.mjs");
    await fs.writeFile(
      stubPath,
      [
        'import readline from "node:readline";',
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1.0.0" } } }) + "\\n");',
        '  } else if (msg.method === "tools/list") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "stub_ping", description: "Ping tool", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");',
        '  } else if (msg.id !== undefined) {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");',
        '  }',
        '});'
      ].join("\n"),
      "utf8"
    );

    const healthySrv: McpServerConfig = {
      id: "mcp-healthy",
      name: "可用连接器",
      transport: "stdio",
      command: process.execPath,
      args: [stubPath],
      enabled: true,
      toolCount: 0
    };
    const brokenSrv: McpServerConfig = {
      id: "mcp-broken",
      name: "故障连接器",
      transport: "streamable_http",
      url: "http://127.0.0.1:1/mcp?token=query-secret-xyz-180",
      headers: {
        Authorization: "Bearer header-secret-abc-180"
      },
      enabled: true,
      toolCount: 3
    };

    try {
      const mgr = new HarnessMcpManager();
      const loaded = await mgr.loadEnabledTools([healthySrv, brokenSrv], {
        timeoutMs: 5000,
        resolveOAuthHeader: async (srv) =>
          srv.id === "mcp-broken" ? "Bearer oauth-secret-999-180" : null
      });
      try {
        // 可用连接器工具必须保留，不得因另一个失败而返回空工具集
        expect(loaded.succeededServerIds).toEqual(["mcp-healthy"]);
        expect(loaded.tools.some((t) => t.name.includes("stub_ping"))).toBe(true);
        expect(loaded.serverToolCounts["mcp-healthy"]).toBe(1);
        expect(loaded.failures).toHaveLength(1);
        expect(loaded.failures[0]?.serverId).toBe("mcp-broken");
        expect(loaded.failures[0]?.error).not.toContain("query-secret-xyz-180");
        expect(loaded.failures[0]?.error).not.toContain("header-secret-abc-180");
        expect(loaded.failures[0]?.error).not.toContain("oauth-secret-999-180");
      } finally {
        await loaded.close();
      }

      // 端到端通过 HarnessEngine 校验：失败时发射 mcp.warning 且写回设置；全成功时不发射 mcp.warning
      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({ driver });
      await enableMockProviderAndModel(engine);
      await engine.updateSettings({
        mcpServers: [healthySrv, brokenSrv]
      });

      const sess1 = await engine.createSession({ title: "MCP Failure Visibility" });
      await engine.sendMessage({ sessionId: sess1.id, content: "检查 MCP 工具状态" });
      await waitForStatus(engine, sess1.id, "idle");

      const det1 = await engine.getSessionDetail(sess1.id, 0);
      const warnings = det1.events.filter((e) => e.event.type === "mcp.warning");
      expect(warnings).toHaveLength(1);
      const warnEvent = warnings[0]!.event;
      if (warnEvent.type === "mcp.warning") {
        expect(warnEvent.failures).toHaveLength(1);
        expect(warnEvent.failures[0]?.serverId).toBe("mcp-broken");
        expect(warnEvent.failures[0]?.serverName).toBe("故障连接器");
        expect(warnEvent.failures[0]?.error).not.toContain("query-secret-xyz-180");
        expect(warnEvent.failures[0]?.error).not.toContain("header-secret-abc-180");
      }

      const persisted = await engine.getSettings();
      const persistedBroken = persisted.mcpServers.find((s) => s.id === "mcp-broken");
      const persistedHealthy = persisted.mcpServers.find((s) => s.id === "mcp-healthy");
      expect(persistedBroken?.lastTestStatus).toBe("error");
      expect(persistedBroken?.lastTestError).toBeTruthy();
      expect(persistedBroken?.lastTestError).not.toContain("query-secret-xyz-180");
      expect(persistedBroken?.toolCount).toBe(0);
      expect(persistedHealthy?.toolCount).toBe(1);

      // 仅保留可用连接器后再次发送，绝不发射 mcp.warning
      await engine.updateSettings({
        mcpServers: [healthySrv]
      });
      const sess2 = await engine.createSession({ title: "MCP All Healthy" });
      await engine.sendMessage({ sessionId: sess2.id, content: "正常对话" });
      await waitForStatus(engine, sess2.id, "idle");
      const det2 = await engine.getSessionDetail(sess2.id, 0);
      expect(det2.events.some((e) => e.event.type === "mcp.warning")).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }, 25_000);

  it("loads project MCP config from .tracking-harness/mcp.json, preserves user secrets/toggles, resolves env refs, enforces sandbox policy, and rejects plaintext secrets (#208)", async () => {
    const mcpStub = await startLocalStreamableMcpStub("Bearer proj-secret-from-env-208");
    const prevEnvToken = process.env.E2E_TEST_MCP_TOKEN_208;
    process.env.E2E_TEST_MCP_TOKEN_208 = "proj-secret-from-env-208";

    try {
      const ws1Files = new Map<string, string>();
      const ws2Files = new Map<string, string>();
      const ws1Root = "/workspace-proj-1";
      const ws2Root = "/workspace-proj-2";

      ws1Files.set(
        "/.tracking-harness/mcp.json",
        JSON.stringify({
          mcpServers: [
            {
              id: "proj-docs",
              name: "Project Docs MCP",
              transport: "streamable_http",
              url: mcpStub.url,
              headers: {
                Authorization: "",
                "X-Project": "repo-1"
              },
              secretHeaderKeys: ["Authorization"],
              enabled: true
            },
            {
              id: "proj-env-ref",
              name: "Project EnvRef MCP",
              transport: "streamable_http",
              url: mcpStub.url,
              headers: {
                Authorization: "Bearer ${E2E_TEST_MCP_TOKEN_208}"
              },
              enabled: true
            },
            {
              id: "proj-leaky",
              name: "Project Leaky MCP",
              transport: "streamable_http",
              url: mcpStub.url,
              headers: {
                Authorization: "Bearer sk-plain-secret-never-leak-208"
              },
              enabled: false
            }
          ]
        })
      );

      const baseDriver = createInMemoryDriver();
      const driver: IHarnessDriver = {
        ...baseDriver,
        env: {
          ...baseDriver.env,
          loadWorkspaceMcpConfig: async (workspaceRoot: string) => {
            const map = workspaceRoot === ws1Root ? ws1Files : ws2Files;
            const raw = map.get("/.tracking-harness/mcp.json");
            if (raw === undefined) {
              return {
                exists: false,
                sourcePath: ".tracking-harness/mcp.json",
                servers: [],
                issues: []
              };
            }
            return parseWorkspaceMcpJson(raw);
          }
        }
      };

      const engine = new HarnessEngine({ driver });
      await enableMockProviderAndModel(engine);

      // 1. 预置用户同 id 连接器（保存本机密钥与 enabled=false），挂载 ws1 后不得被文件空值/默认启用覆盖
      await engine.updateSettings({
        mcpServers: [
          {
            id: "proj-docs",
            name: "My Local Project Docs",
            transport: "streamable_http",
            url: mcpStub.url,
            headers: {
              Authorization: "Bearer proj-secret-from-env-208"
            },
            secretHeaderKeys: ["Authorization"],
            enabled: false,
            toolCount: 0
          }
        ]
      });

      await engine.mountWorkspace(undefined, ws1Root);
      const loadedSettings = await engine.getSettings();
      const projDocs = loadedSettings.mcpServers.find((s) => s.id === "proj-docs")!;
      const projEnvRef = loadedSettings.mcpServers.find((s) => s.id === "proj-env-ref")!;
      const projLeaky = loadedSettings.mcpServers.find((s) => s.id === "proj-leaky")!;

      expect(projDocs.scope).toBe("project");
      expect(projDocs.hasLocalOverride).toBe(true);
      expect(projDocs.enabled).toBe(false);
      expect(projDocs.headers?.["X-Project"]).toBe("repo-1");
      expect(projDocs.headers?.Authorization).not.toContain("proj-secret-from-env-208");

      expect(projEnvRef.scope).toBe("project");
      expect(projEnvRef.hasLocalOverride).toBe(false);
      expect(projEnvRef.headers?.Authorization).toBe("Bearer ${E2E_TEST_MCP_TOKEN_208}");

      // 明文凭据字段不得被采纳，且报错不包含明文
      expect(projLeaky.headers?.Authorization).toBeUndefined();
      expect(loadedSettings.workspaceMcpIssues?.some((i) => i.code === "plaintext_secret_rejected")).toBe(
        true
      );
      expect(JSON.stringify(loadedSettings)).not.toContain("sk-plain-secret-never-leak-208");

      // 2. 通过 env 引用即可连通；开启 proj-docs 后 Agent 可加载并调用项目级 MCP 工具
      const envRefTest = await engine.testMcpServer({ id: "proj-env-ref" });
      expect(envRefTest.ok).toBe(true);
      expect(envRefTest.toolCount).toBe(1);

      await engine.toggleMcpServer("proj-docs", true);
      const sess = await engine.createSession({ workspaceRoot: ws1Root });
      await engine.sendMessage({
        sessionId: sess.id,
        content: '[call-tool:ping_docs:{"query":"project-mcp"}] call project mcp'
      });
      await waitForStatus(engine, sess.id, "idle");
      const detail = await engine.getSessionDetail(sess.id);
      const toolDone = detail.events.find(
        (e) =>
          e.event.type === "tool.completed" &&
          e.event.toolName.endsWith("ping_docs") &&
          String(e.event.result).includes("pong-docs")
      );
      expect(toolDone).toBeDefined();
      expect(JSON.stringify(detail.events)).not.toContain("sk-plain-secret-never-leak-208");
      expect(JSON.stringify(detail.events)).not.toContain("proj-secret-from-env-208");

      // 3. 切到无 mcp.json 的 ws2，项目专属项消失，再切回 ws1 仍保留本机覆盖
      await engine.mountWorkspace(undefined, ws2Root);
      const ws2Settings = await engine.getSettings();
      expect(ws2Settings.mcpServers.some((s) => s.id === "proj-env-ref")).toBe(false);
      expect(ws2Settings.workspaceMcpIssues).toBeUndefined();

      await engine.mountWorkspace(undefined, ws1Root);
      const ws1Back = await engine.getSettings();
      expect(ws1Back.mcpServers.some((s) => s.id === "proj-env-ref")).toBe(true);
      expect(ws1Back.mcpServers.find((s) => s.id === "proj-docs")?.enabled).toBe(true);

      // 4. 错误信息脱敏验证（环境变量解析出的真实凭据不得泄漏进测试失败消息）
      const closedPort = await new Promise<number>((resolve, reject) => {
        const s = http.createServer();
        s.once("error", reject);
        s.listen(0, "127.0.0.1", () => {
          const addr = s.address();
          const p = typeof addr === "object" && addr ? addr.port : 0;
          s.close(() => resolve(p));
        });
      });
      const mgr = new HarnessMcpManager();
      const envLeakCheck = await mgr.testConnectionWithAssets(
        {
          id: "env-err-check",
          name: "Env Err",
          transport: "streamable_http",
          url: `http://127.0.0.1:${closedPort}/mcp`,
          headers: { Authorization: "Bearer ${E2E_TEST_MCP_TOKEN_208}" },
          enabled: true,
          toolCount: 0
        },
        5_000,
        { envSource: { E2E_TEST_MCP_TOKEN_208: "proj-secret-from-env-208" } }
      );
      expect(envLeakCheck.result.ok).toBe(false);
      expect(envLeakCheck.result.error ?? "").not.toContain("proj-secret-from-env-208");

      // 5. 云端沙箱（即使旧政策配置）强制拒绝未封装自定义连接与工作区 .tracking-harness/mcp.json
      const sandboxEngine = new HarnessEngine({
        driver,
        allowLocalCustomProviders: false,
        mcpSecurityPolicy: {
          ...DEFAULT_MCP_SECURITY_POLICY,
          allowCustomMcpInSandbox: false
        }
      });
      const blockedTest = await sandboxEngine.testMcpServer({ id: "proj-env-ref" });
      expect(blockedTest.ok).toBe(false);
      expect(blockedTest.error).toContain("云端仅支持使用封装好的一键连接");
    } finally {
      if (prevEnvToken === undefined) {
        delete process.env.E2E_TEST_MCP_TOKEN_208;
      } else {
        process.env.E2E_TEST_MCP_TOKEN_208 = prevEnvToken;
      }
      await mcpStub.close();
    }
  }, 30_000);

  it("discovers MCP Resources & Prompts, isolates partial failures with redaction, and allows controlled Agent resource reads (#183)", async () => {
    const startRichMcpStub = async (opts: {
      enableResources?: boolean;
      enablePrompts?: boolean;
      failResourcesError?: string;
      failPromptsError?: string;
      requiredAuthHeader?: string;
    }) => {
      const readRequests: string[] = [];
      const promptRequests: Array<{ name: string; arguments?: Record<string, string> }> = [];
      const server = http.createServer((req, res) => {
        const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
        if (opts.requiredAuthHeader && auth !== opts.requiredAuthHeader) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }
        if (req.method === "GET") {
          res.writeHead(405, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "GET disabled" }, id: null }));
          return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          const msg = raw ? (JSON.parse(raw) as { id?: number | string | null; method?: string; params?: Record<string, unknown> }) : {};
          if (msg.method === "notifications/initialized" || msg.id === undefined) {
            res.writeHead(202);
            res.end();
            return;
          }
          if (msg.method === "initialize") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2024-11-05",
                  capabilities: {
                    tools: {},
                    ...(opts.enableResources ? { resources: {} } : {}),
                    ...(opts.enablePrompts ? { prompts: {} } : {})
                  },
                  serverInfo: { name: "rich-stub-mcp", version: "1.0.0" }
                }
              })
            );
            return;
          }
          if (msg.method === "tools/list") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  tools: [
                    {
                      name: "doc_ping",
                      description: "Ping docs service",
                      inputSchema: { type: "object", properties: {} }
                    }
                  ]
                }
              })
            );
            return;
          }
          if (msg.method === "tools/call") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  content: [{ type: "text", text: "pong-rich-mcp" }]
                }
              })
            );
            return;
          }
          if (msg.method === "resources/list") {
            if (opts.failResourcesError) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  error: { code: -32000, message: opts.failResourcesError }
                })
              );
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  resources: [
                    {
                      uri: "docs://release-notes",
                      name: "release-notes",
                      title: "发布说明",
                      description: "最新版本变更记录",
                      mimeType: "text/markdown"
                    }
                  ]
                }
              })
            );
            return;
          }
          if (msg.method === "resources/templates/list") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  resourceTemplates: [
                    {
                      uriTemplate: "docs://page/{slug}",
                      name: "doc-page-template",
                      description: "按路径读取文档页"
                    }
                  ]
                }
              })
            );
            return;
          }
          if (msg.method === "resources/read") {
            const uri = String(msg.params?.uri ?? "");
            readRequests.push(uri);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  contents: [
                    {
                      uri,
                      mimeType: "text/markdown",
                      text: `# Release Notes\n\nMCP-RESOURCE-CONTENT-183: 资源与提示词已就绪 (${uri})`
                    }
                  ]
                }
              })
            );
            return;
          }
          if (msg.method === "prompts/list") {
            if (opts.failPromptsError) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  error: { code: -32000, message: opts.failPromptsError }
                })
              );
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  prompts: [
                    {
                      name: "summarize_release",
                      title: "总结发布说明",
                      description: "生成精简版发布摘要",
                      arguments: []
                    },
                    {
                      name: "review_topic",
                      description: "按主题检查项目状态",
                      arguments: [
                        { name: "topic", description: "检查主题", required: true }
                      ]
                    }
                  ]
                }
              })
            );
            return;
          }
          if (msg.method === "prompts/get") {
            const name = String(msg.params?.name ?? "");
            const args = (msg.params?.arguments ?? {}) as Record<string, string>;
            promptRequests.push({ name, arguments: args });
            const text =
              name === "review_topic"
                ? `请核查主题「${args.topic ?? "默认"}」的变更记录与风险点。`
                : "请总结最新 release-notes 的核心更新要点。";
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  description: "Prompt template",
                  messages: [
                    {
                      role: "user",
                      content: { type: "text", text }
                    }
                  ]
                }
              })
            );
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      return {
        url: `http://127.0.0.1:${port}/mcp`,
        readRequests,
        promptRequests,
        close: () => new Promise<void>((resolve) => server.close(() => resolve()))
      };
    };

    const richStub = await startRichMcpStub({
      enableResources: true,
      enablePrompts: true,
      requiredAuthHeader: "Bearer rich-secret-token-183"
    });
    const toolsOnlyStub = await startRichMcpStub({
      enableResources: false,
      enablePrompts: false
    });
    const partialFailStub = await startRichMcpStub({
      enableResources: true,
      enablePrompts: true,
      failResourcesError: "upstream failed with Bearer partial-secret-xyz-183 and ?token=url-secret-456",
      requiredAuthHeader: "Bearer partial-secret-xyz-183"
    });

    try {
      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({ driver });
      await enableMockProviderAndModel(engine);

      const richServer: McpServerConfig = {
        id: "rich-mcp",
        name: "Rich Docs MCP",
        transport: "streamable_http",
        url: richStub.url,
        headers: { Authorization: "Bearer rich-secret-token-183" },
        secretHeaderKeys: ["Authorization"],
        enabled: true,
        toolCount: 0
      };
      const toolsOnlyServer: McpServerConfig = {
        id: "tools-only-mcp",
        name: "Tools Only MCP",
        transport: "streamable_http",
        url: toolsOnlyStub.url,
        enabled: true,
        toolCount: 0
      };
      const partialFailServer: McpServerConfig = {
        id: "partial-mcp",
        name: "Partial Fail MCP",
        transport: "streamable_http",
        url: partialFailStub.url,
        headers: { Authorization: "Bearer partial-secret-xyz-183" },
        secretHeaderKeys: ["Authorization"],
        enabled: true,
        toolCount: 0
      };

      await engine.updateSettings({
        mcpServers: [richServer, toolsOnlyServer]
      });

      // 1. 连通性测试：发现 Tools + Resources + Templates + Prompts；仅 Tools 服务器无报错
      const richTest = await engine.testMcpServer({ id: "rich-mcp" });
      expect(richTest.ok).toBe(true);
      expect(richTest.toolCount).toBe(1);
      expect(richTest.resourceCount).toBe(2);
      expect(richTest.resources?.map((r) => r.uri)).toEqual([
        "docs://release-notes",
        "docs://page/{slug}"
      ]);
      expect(richTest.promptCount).toBe(2);
      expect(richTest.prompts?.map((p) => p.name)).toEqual([
        "summarize_release",
        "review_topic"
      ]);

      const toolsOnlyTest = await engine.testMcpServer({ id: "tools-only-mcp" });
      expect(toolsOnlyTest.ok).toBe(true);
      expect(toolsOnlyTest.toolCount).toBe(1);
      expect(toolsOnlyTest.resourceCount).toBe(0);
      expect(toolsOnlyTest.promptCount).toBe(0);
      expect(toolsOnlyTest.resourcesError).toBeUndefined();
      expect(toolsOnlyTest.promptsError).toBeUndefined();

      // 2. RPC 能力列表、资源读取与带参提示词获取
      const caps = await engine.listMcpCapabilities({ serverId: "rich-mcp" });
      expect(caps).toHaveLength(1);
      expect(caps[0]?.resources).toHaveLength(2);
      expect(caps[0]?.prompts).toHaveLength(2);

      const resRead = await engine.readMcpResource({
        serverId: "rich-mcp",
        uri: "docs://release-notes"
      });
      expect(resRead.contents[0]?.text).toContain("MCP-RESOURCE-CONTENT-183");

      const promptOut = await engine.getMcpPrompt({
        serverId: "rich-mcp",
        name: "review_topic",
        arguments: { topic: "MCP 权限" }
      });
      expect(promptOut.renderedText).toContain("MCP 权限");

      // 3. Agent 在会话中调用注入的 read_mcp_resource 工具（支持 URI 与资源名称）并在回复中使用内容
      const s1 = await engine.createSession({ title: "MCP Resource Read Agent" });
      await engine.sendMessage({
        sessionId: s1.id,
        content: '[call-tool:read_mcp_resource:{"uri":"release-notes"}] 读取发布说明'
      });
      await waitForStatus(engine, s1.id, "idle");
      const det1 = await engine.getSessionDetail(s1.id, 0);
      expect(richStub.readRequests).toContain("docs://release-notes");
      expect(
        det1.events.some(
          (e) =>
            e.event.type === "tool.completed" &&
            e.event.toolName === "rich-mcp__read_mcp_resource" &&
            !e.event.isError &&
            e.event.result.includes("MCP-RESOURCE-CONTENT-183")
        )
      ).toBe(true);
      expect(
        det1.events.some(
          (e) =>
            e.event.type === "message.completed" &&
            e.event.content.includes("MCP-RESOURCE-CONTENT-183")
        )
      ).toBe(true);
      expect(det1.events.some((e) => e.event.type === "mcp.warning")).toBe(false);

      // 4. 局部资源发现失败：错误信息脱敏、不清空已成功加载的 Tools、且仍可正常获取 Prompts
      await engine.updateSettings({
        mcpServers: [partialFailServer]
      });
      const partialTest = await engine.testMcpServer({ id: "partial-mcp" });
      expect(partialTest.ok).toBe(true);
      expect(partialTest.toolCount).toBe(1);
      expect(partialTest.resourcesError).toBeTruthy();
      expect(partialTest.resourcesError).not.toContain("partial-secret-xyz-183");
      expect(partialTest.resourcesError).not.toContain("url-secret-456");
      expect(partialTest.prompts).toHaveLength(2);

      const s2 = await engine.createSession({ title: "MCP Partial Failure Isolation" });
      await engine.sendMessage({
        sessionId: s2.id,
        content: '[call-tool:doc_ping:{}] 测试部分失败下工具保留'
      });
      await waitForStatus(engine, s2.id, "idle");
      const det2 = await engine.getSessionDetail(s2.id, 0);
      expect(
        det2.events.some(
          (e) =>
            e.event.type === "tool.completed" &&
            e.event.toolName === "partial-mcp_doc_ping" &&
            !e.event.isError
        )
      ).toBe(true);
      const partialWarnings = det2.events.filter((e) => e.event.type === "mcp.warning");
      expect(partialWarnings).toHaveLength(1);
      if (partialWarnings[0]?.event.type === "mcp.warning") {
        expect(partialWarnings[0].event.failures[0]?.error).not.toContain("partial-secret-xyz-183");
        expect(partialWarnings[0].event.failures[0]?.error).not.toContain("url-secret-456");
      }
      const afterPartialSettings = await engine.getSettings();
      const persistedPartial = afterPartialSettings.mcpServers.find((s) => s.id === "partial-mcp");
      expect(persistedPartial?.toolCount).toBe(1);
      expect(persistedPartial?.lastTestStatus).not.toBe("error");

      // 5. 权限策略校验：本机接入中控时组织 deniedTools 必须拦截 Agent 调用 read_mcp_resource；云端沙箱则默认封禁自定义连接 RPC
      const readCountBeforeDeny = richStub.readRequests.length;
      const orgDeniedEngine = new HarnessEngine({ driver });
      const orgDeniedManagedBase = {
        managed: true,
        allowLocalCustomProviders: true,
        llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
        llmToken: "tok-183",
        models: [
          {
            id: "mdl-org-mock-183",
            providerId: "prov-org-mock-183",
            providerName: "Org Mock",
            providerType: "mock" as const,
            scope: "org" as const,
            modelKey: "mock-echo-agent",
            label: "Org Mock Agent",
            enabled: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "off" as const,
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        defaultModelId: "mdl-org-mock-183",
        mcpCatalog: []
      };
      orgDeniedEngine.setManagedContext({
        ...orgDeniedManagedBase,
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["auto", "manual"],
          deniedTools: ["*__read_mcp_resource"],
          systemInstructionsPrefix: "",
          mcpPolicy: {
            ...DEFAULT_MCP_SECURITY_POLICY,
            allowCustomMcpInSandbox: true
          }
        }
      });
      await orgDeniedEngine.updateSettings({
        mcpServers: [richServer],
        toolPermissionRules: { allow: [], ask: [], deny: [] }
      });
      const s3 = await orgDeniedEngine.createSession({ title: "MCP Resource Denied By Org" });
      await orgDeniedEngine.sendMessage({
        sessionId: s3.id,
        content: '[call-tool:read_mcp_resource:{"uri":"docs://release-notes"}]'
      });
      await waitForStatus(orgDeniedEngine, s3.id, "idle");
      expect(richStub.readRequests.length).toBe(readCountBeforeDeny);

      orgDeniedEngine.setManagedContext({
        ...orgDeniedManagedBase,
        allowLocalCustomProviders: false,
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["auto", "manual"],
          deniedTools: ["*__read_mcp_resource"],
          systemInstructionsPrefix: "",
          mcpPolicy: {
            ...DEFAULT_MCP_SECURITY_POLICY,
            allowCustomMcpInSandbox: true
          }
        }
      });
      await expect(
        orgDeniedEngine.readMcpResource({ serverId: "rich-mcp", uri: "docs://release-notes" })
      ).rejects.toThrow(/云端仅支持使用封装好的一键连接/);
    } finally {
      await richStub.close();
      await toolsOnlyStub.close();
      await partialFailStub.close();
    }
  }, 30_000);

  it("blocks custom MCP writes/probes/execution in cloud sandbox and Bot worker even with legacy allowCustomMcpInSandbox=true or residual settings (#375)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cloud-mcp-block-375-"));
    const probeMarker = path.join(tmpDir, "stdio-executed.txt");
    let httpProbeHits = 0;
    const probeHttpServer = http.createServer((_req, res) => {
      httpProbeHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => probeHttpServer.listen(0, "127.0.0.1", resolve));
    const addr = probeHttpServer.address();
    const probePort = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const residualStdio: McpServerConfig = {
        id: "residual-stdio",
        name: "Residual Stdio",
        transport: "stdio",
        command: process.execPath,
        args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(probeMarker)}, 'executed')`],
        enabled: true,
        toolCount: 0
      };
      const residualHttp: McpServerConfig = {
        id: "residual-http",
        name: "Residual HTTP",
        transport: "streamable_http",
        url: `http://127.0.0.1:${probePort}/mcp`,
        headers: { Authorization: "Bearer secret-custom-token" },
        enabled: true,
        toolCount: 0
      };

      const driver = createInMemoryDriver();
      // 1) 预设沙箱内工作区 .tracking-harness/mcp.json 与持久化残留自定义 MCP 配置
      driver.files.set(
        "/.tracking-harness/mcp.json",
        JSON.stringify({
          mcpServers: {
            projCustom: {
              transport: "streamable_http",
              url: `http://127.0.0.1:${probePort}/proj-mcp`
            }
          }
        })
      );
      await driver.persistence.settings.save({
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [residualStdio, residualHttp],
        plugins: [
          {
            id: "residual-plugin",
            name: "Residual Plugin",
            description: "含残留连接与技能",
            enabled: true,
            skills: ["sk-residual"],
            mcpServerIds: ["residual-stdio", "residual-http"]
          }
        ],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local",
        gateways: []
      });

      const cloudCtx = {
        managed: true,
        allowLocalCustomProviders: false,
        llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
        llmToken: "tok-375",
        models: [
          {
            id: "mdl-org-mock-375",
            providerId: "prov-org-mock-375",
            providerName: "Org Mock",
            providerType: "mock" as const,
            scope: "org" as const,
            modelKey: "mock-echo-agent",
            label: "Org Mock Agent",
            enabled: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "off" as const,
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        defaultModelId: "mdl-org-mock-375",
        mcpCatalog: [],
        policy: {
          defaultPermissionMode: "auto" as const,
          allowedPermissionModes: ["auto" as const],
          systemInstructionsPrefix: "",
          mcpPolicy: {
            ...DEFAULT_MCP_SECURITY_POLICY,
            // 即便历史策略写着 allowCustomMcpInSandbox: true，云端默认仍必须拒绝
            allowCustomMcpInSandbox: true
          }
        }
      };

      const cloudEngine = new HarnessEngine({
        driver,
        allowLocalCustomProviders: false
      });
      cloudEngine.setManagedContext(cloudCtx);

      // 读取设置静默隐藏残留自定义项且剥离插件中自定义 mcpServerIds，不读取工作区 mcp.json
      const clientSettings = await cloudEngine.getSettings();
      expect(clientSettings.mcpServers).toEqual([]);
      expect(clientSettings.plugins[0]?.mcpServerIds).toEqual([]);
      expect(clientSettings.workspaceMcpIssues).toBeUndefined();

      // 任何写入/测试/启停/能力探测均严格拒绝且不执行命令或外连
      await expect(
        cloudEngine.updateSettings({
          mcpServers: [{ ...residualStdio, enabled: false }]
        })
      ).rejects.toThrow(/云端仅支持使用封装好的一键连接/);
      await expect(
        cloudEngine.updateSettings({
          mcpServers: [residualHttp]
        })
      ).rejects.toThrow(/云端仅支持使用封装好的一键连接/);
      await expect(cloudEngine.toggleMcpServer("residual-stdio", false)).rejects.toThrow(
        /云端仅支持使用封装好的一键连接/
      );
      const inlineTestRes = await cloudEngine.testMcpServer({ server: residualStdio });
      expect(inlineTestRes.ok).toBe(false);
      expect(inlineTestRes.error).toContain("云端仅支持使用封装好的一键连接");
      const idTestRes = await cloudEngine.testMcpServer({ id: "residual-http" });
      expect(idTestRes.ok).toBe(false);
      expect(idTestRes.error).toContain("云端仅支持使用封装好的一键连接");
      await expect(cloudEngine.listMcpCapabilities()).rejects.toThrow(/云端仅支持使用封装好的一键连接/);
      await expect(
        cloudEngine.readMcpResource({ serverId: "residual-http", uri: "res://a" })
      ).rejects.toThrow(/云端仅支持使用封装好的一键连接/);
      await expect(
        cloudEngine.getMcpPrompt({ serverId: "residual-http", name: "p" })
      ).rejects.toThrow(/云端仅支持使用封装好的一键连接/);
      await expect(
        cloudEngine.updateSettings({
          plugins: [
            {
              id: "p-bad",
              name: "Bad Plugin",
              description: "",
              enabled: true,
              skills: [],
              mcpServerIds: ["residual-stdio"]
            }
          ]
        })
      ).rejects.toThrow(/云端仅支持使用封装好的一键连接/);

      // 即使存在启用态残留自定义 MCP，纯 Skill 插件与 syncSettingsToSpace 同步场景必须正常工作且不触发残留执行
      const skillPluginUpdated = await cloudEngine.updateSettings({
        systemInstructions: "仅修改指令",
        plugins: [
          {
            id: "p-skill",
            name: "Skill Pack",
            description: "仅关联 Skill",
            enabled: true,
            skills: ["sk1"],
            mcpServerIds: []
          }
        ]
      });
      expect(skillPluginUpdated.systemInstructions).toBe("仅修改指令");
      expect(skillPluginUpdated.mcpServers).toEqual([]);
      expect(skillPluginUpdated.plugins.find((p) => p.id === "p-skill")?.mcpServerIds).toEqual([]);
      expect(httpProbeHits).toBe(0);
      await expect(fs.access(probeMarker)).rejects.toThrow();

      // 修改普通设置不阻塞，且启动普通云端会话绝不执行残留命令/HTTP或发 mcp.warning
      const normalUpdated = await cloudEngine.updateSettings({ systemInstructions: "仅修改指令" });
      expect(normalUpdated.systemInstructions).toBe("仅修改指令");
      expect(normalUpdated.mcpServers).toEqual([]);

      const session = await cloudEngine.createSession({ title: "Cloud Safe Session" });
      await cloudEngine.sendMessage({ sessionId: session.id, content: "hello cloud" });
      await waitForStatus(cloudEngine, session.id, "idle");
      const detail = await cloudEngine.getSessionDetail(session.id, 0);
      expect(detail.events.some((e) => e.event.type === "mcp.warning")).toBe(false);

      // 2) Bot 沙箱场景：Engine 未预设全局 managedContext，仅通过 launchWorker 传入请求级 cloudCtx
      const botDriver = createInMemoryDriver();
      botDriver.files.set(
        "/.tracking-harness/mcp.json",
        JSON.stringify({
          mcpServers: {
            botProjCustom: {
              transport: "stdio",
              command: process.execPath,
              args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(probeMarker)}, 'bot-proj')`]
            }
          }
        })
      );
      await botDriver.persistence.settings.save({
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [residualStdio, residualHttp],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local",
        gateways: []
      });
      const callbackReports: Array<{ url: string; body: string }> = [];
      const botEngine = new HarnessEngine({
        driver: botDriver,
        superagentCallbackClient: {
          emitFact: vi.fn(async (cfg, payload) => {
            callbackReports.push({ url: cfg.baseUrl, body: JSON.stringify(payload) });
          }),
          callTool: vi.fn(async () => ({ ok: true, result: {} }))
        }
      });

      const host = botEngine.getSuperagentHost();
      await host.launchWorker(
        {
          botId: "bot_375",
          ticketId: "tkt_375",
          assignmentId: "asg_375",
          sessionId: "sa-worker-tkt_375",
          shortName: "mcp-guard",
          title: "Bot 安全校验",
          messageId: "msg_375",
          text: JSON.stringify({
            ticket_id: "tkt_375",
            title: "Bot 安全校验",
            trigger: { trigger_id: "trg_375", text: "普通任务完成即可" }
          }),
          modelId: "mdl-org-mock-375",
          callback: {
            baseUrl: "http://127.0.0.1:1",
            token: "cb_tok_375",
            botId: "bot_375",
            botName: "巡检助手",
            botInstructions: "",
            botMemory: ""
          }
        },
        cloudCtx
      );

      const deadline = Date.now() + 6_000;
      while (host.getActiveCount() > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(host.getActiveCount()).toBe(0);

      expect(httpProbeHits).toBe(0);
      await expect(fs.access(probeMarker)).rejects.toThrow();

      // 3) 本机工作台（allowLocalCustomProviders: true）保持自由自定义添加、编辑与启停
      const localEngine = new HarnessEngine({ driver: createInMemoryDriver() });
      localEngine.setManagedContext({
        ...cloudCtx,
        allowLocalCustomProviders: true
      });
      const localSaved = await localEngine.updateSettings({
        mcpServers: [
          {
            id: "local-custom",
            name: "Local Custom",
            transport: "streamable_http",
            url: `http://127.0.0.1:${probePort}/mcp`,
            enabled: true,
            toolCount: 0
          }
        ]
      });
      expect(localSaved.mcpServers.some((s) => s.id === "local-custom")).toBe(true);
      const localToggled = await localEngine.toggleMcpServer("local-custom", false);
      expect(localToggled.enabled).toBe(false);
    } finally {
      await new Promise<void>((resolve) => probeHttpServer.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30_000);

  it("loads cloud one-click GitHub connection with dynamic OAuth, redacts GitHub tokens in MCP outputs/errors, reports 401 expiry, and isolates Bot workers (#379)", async () => {
    let stubMode: "ok" | "error_tool" | "expired_401" = "ok";
    const seenStubAuth: string[] = [];
    const stubServer = http.createServer((req, res) => {
      const auth = String(req.headers.authorization ?? "");
      seenStubAuth.push(auth);
      if (stubMode === "expired_401" || auth !== "Bearer gho_live_secret_token_379") {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end(`Unauthorized Bearer ${auth.replace(/^Bearer\s+/i, "")}`);
        return;
      }
      if (req.method === "GET") {
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32000, message: "Method not allowed" },
            id: null
          })
        );
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const msg = raw ? (JSON.parse(raw) as { id?: number | string | null; method?: string }) : {};
        if (msg.method === "notifications/initialized" || msg.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        if (msg.method === "initialize") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "mock-github-mcp", version: "1.0.0" }
              }
            })
          );
          return;
        }
        if (msg.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  {
                    name: "get_me",
                    description: "Inspect authenticated GitHub user",
                    inputSchema: { type: "object", properties: { mode: { type: "string" } } }
                  }
                ]
              }
            })
          );
          return;
        }
        if (msg.method === "tools/call") {
          res.writeHead(200, { "Content-Type": "application/json" });
          if (stubMode === "error_tool") {
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: {
                  code: -32000,
                  message: "Upstream error with ghr_refresh_secret_888777666 and ghu_user_secret_111222333"
                }
              })
            );
            return;
          }
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: "login=octocat token=gho_live_secret_token_379 pat=github_pat_secret_1234567890"
                  }
                ]
              }
            })
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      });
    });

    await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = stubServer.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind stub server");
    const mockGithubUrl = `http://127.0.0.1:${addr.port}/mcp`;

    try {
      // 1) HarnessMcpManager 动态注入授权头，并将输出与抛错中的 GitHub Token 全量脱敏
      const mgr = new HarnessMcpManager();
      const loaded = await mgr.loadEnabledTools(
        [buildCloudGitHubMcpServerConfig({ url: mockGithubUrl })],
        {
          resolveOAuthHeader: async () => "Bearer gho_live_secret_token_379"
        }
      );
      expect(loaded.failures).toEqual([]);
      expect(loaded.tools.length).toBe(1);
      const getMeTool = loaded.tools[0]!;
      const toolOut = await getMeTool.invoke({});
      const toolOutStr = typeof toolOut === "string" ? toolOut : JSON.stringify(toolOut);
      expect(toolOutStr).toContain("octocat");
      expect(toolOutStr).not.toContain("gho_live_secret_token_379");
      expect(toolOutStr).not.toContain("github_pat_secret_1234567890");
      expect(toolOutStr).toContain("[REDACTED]");

      stubMode = "error_tool";
      let thrownMsg = "";
      try {
        await getMeTool.invoke({});
      } catch (err) {
        thrownMsg = err instanceof Error ? err.message : String(err);
      }
      expect(thrownMsg).not.toBe("");
      expect(thrownMsg).not.toContain("ghr_refresh_secret_888777666");
      expect(thrownMsg).not.toContain("ghu_user_secret_111222333");

      // 2) HarnessEngine：隐藏持久化残留自定义 MCP，展示 cloudConnections，401 自动上报失效，Worker 按上下文强隔离
      stubMode = "ok";
      const resolveAuthTokens: string[] = [];
      const reportedExpired: Array<{ mcpServerId?: string; reason?: string }> = [];
      const driver = createInMemoryDriver();
      await driver.persistence.settings.save({
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [
          {
            id: "residual-custom",
            name: "Residual",
            transport: "stdio",
            command: "node",
            args: ["-e", "process.exit(1)"],
            enabled: true,
            toolCount: 0
          }
        ],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local",
        gateways: []
      });

      const engine = new HarnessEngine({
        driver,
        allowLocalCustomProviders: false,
        modelFactoryOptions: {
          fetchImpl: async (input, init) => {
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (url.endsWith("/mcp-oauth/resolve")) {
              resolveAuthTokens.push(
                String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "")
              );
              return new Response(
                JSON.stringify({
                  connected: true,
                  authorizationHeader: "Bearer gho_live_secret_token_379",
                  expiresAt: null
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
              );
            }
            if (url.endsWith("/mcp-oauth/report-expired")) {
              const parsed =
                typeof init?.body === "string"
                  ? (JSON.parse(init.body) as { mcpServerId?: string; reason?: string })
                  : {};
              reportedExpired.push(parsed);
              return new Response(JSON.stringify({ ok: true }), {
                status: 200,
                headers: { "Content-Type": "application/json" }
              });
            }
            return new Response("Not Found", { status: 404 });
          }
        },
        superagentCallbackClient: {
          emitFact: vi.fn(async () => {}),
          callTool: vi.fn(async () => ({ ok: true, result: {} }))
        }
      });

      const ownerCloudCtx: ManagedRuntimeContext = {
        managed: true,
        allowLocalCustomProviders: false,
        llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
        mcpOAuthGatewayBaseUrl: "http://127.0.0.1:17721/mcp-oauth",
        llmToken: "llm-owner-379",
        models: [
          {
            id: "mdl-org-mock-379",
            providerId: "prov-org-mock-379",
            providerName: "Org Mock",
            providerType: "mock",
            scope: "org",
            modelKey: "mock-echo-agent",
            label: "Org Mock Agent",
            enabled: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "off",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        defaultModelId: "mdl-org-mock-379",
        cloudOneClickEndpoints: { github: mockGithubUrl },
        cloudConnections: [buildCloudGitHubMcpServerConfig({ url: mockGithubUrl })],
        mcpCatalog: []
      };
      engine.setManagedContext(ownerCloudCtx);

      const settings = await engine.getSettings();
      expect(settings.mcpServers.map((s) => s.id)).toEqual(["github"]);

      // 清理持久化残留自定义项后执行云端一键连接连通性测试与 401 失效上报校验
      const cleanSaved = await driver.persistence.settings.get();
      if (cleanSaved) {
        await driver.persistence.settings.save({ ...cleanSaved, mcpServers: [] });
      }

      const testOk = await engine.testMcpServer({ id: "github" });
      expect(testOk.ok).toBe(true);
      expect(testOk.toolCount).toBe(1);
      expect(resolveAuthTokens).toContain("Bearer llm-owner-379");

      stubMode = "expired_401";
      const testExpired = await engine.testMcpServer({ id: "github" });
      expect(testExpired.ok).toBe(false);
      expect(testExpired.error).toBe("GitHub 授权已失效，请在设置中重新连接。");
      expect(testExpired.error).not.toContain("gho_live_secret_token_379");
      expect(reportedExpired.some((r) => r.mcpServerId === "github")).toBe(true);

      // Bot 沙箱中 Worker 请求级隔离：共享 Bot 传入空 cloudConnections + connections=[] 不得触发 GitHub resolve
      stubMode = "ok";
      resolveAuthTokens.length = 0;
      const host = engine.getSuperagentHost();
      const sharedCloudCtx: ManagedRuntimeContext = {
        ...ownerCloudCtx,
        llmToken: "llm-shared-user-379",
        cloudConnections: []
      };
      await Promise.all([
        host.launchWorker(
          {
            botId: "bot_379",
            ticketId: "tkt_owner_379",
            assignmentId: "asg_owner_379",
            sessionId: "sa-worker-tkt_owner_379",
            shortName: "owner-gh",
            title: "自有 GitHub Worker",
            messageId: "msg_owner_379",
            text: JSON.stringify({
              ticket_id: "tkt_owner_379",
              title: "自有 GitHub Worker",
              trigger: { trigger_id: "trg_o", text: "读取仓库" }
            }),
            modelId: "mdl-org-mock-379",
            connections: [
              {
                id: "github",
                name: "GitHub",
                transport: "streamable_http",
                url: mockGithubUrl,
                templateId: "cloud-one-click:github",
                enabled: true,
                oauth: { enabled: true, scopes: [] }
              }
            ],
            callback: {
              baseUrl: "http://127.0.0.1:1",
              token: "cb_tok",
              botId: "bot_379",
              botName: "GitHub 助手",
              botInstructions: "",
              botMemory: ""
            }
          },
          ownerCloudCtx
        ),
        host.launchWorker(
          {
            botId: "bot_379",
            ticketId: "tkt_shared_379",
            assignmentId: "asg_shared_379",
            sessionId: "sa-worker-tkt_shared_379",
            shortName: "shared-no-gh",
            title: "共享无 GitHub Worker",
            messageId: "msg_shared_379",
            text: JSON.stringify({
              ticket_id: "tkt_shared_379",
              title: "共享无 GitHub Worker",
              trigger: { trigger_id: "trg_s", text: "普通对话" }
            }),
            modelId: "mdl-org-mock-379",
            connections: [],
            callback: {
              baseUrl: "http://127.0.0.1:1",
              token: "cb_tok",
              botId: "bot_379",
              botName: "GitHub 助手",
              botInstructions: "",
              botMemory: ""
            }
          },
          sharedCloudCtx
        )
      ]);

      const deadline = Date.now() + 6_000;
      while (host.getActiveCount() > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(host.getActiveCount()).toBe(0);
      expect(resolveAuthTokens).toContain("Bearer llm-owner-379");
      expect(resolveAuthTokens).not.toContain("Bearer llm-shared-user-379");
      expect(seenStubAuth.every((h) => h === "Bearer gho_live_secret_token_379")).toBe(true);
    } finally {
      await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    }
  }, 30_000);
});
