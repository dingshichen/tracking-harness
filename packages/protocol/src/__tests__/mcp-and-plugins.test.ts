import { describe, expect, it } from "vitest";
import {
  BUILTIN_MCP_TEMPLATES,
  DEFAULT_MCP_SECURITY_POLICY,
  evaluateCloudMcpServer,
  evaluateMcpSandboxPolicy,
  filterCloudAllowedMcpServers,
  hasDisallowedCloudMcpServers,
  isCloudOneClickMcpServer,
  isMaskedMcpValue,
  McpDiscoveredPromptSummarySchema,
  McpDiscoveredResourceSummarySchema,
  McpPromptResultSchema,
  McpSecurityPolicySchema,
  McpServerCapabilitiesSnapshotSchema,
  McpTestResultSchema,
  OrgMcpCatalogUpsertInputSchema,
  redactMcpServerConfig,
  restoreMaskedMcpSecrets,
  RpcMethodSchemas,
  buildCloudGitHubMcpServerConfig,
  CLOUD_ONE_CLICK_GITHUB_ID,
  CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID,
  CloudConnectionSummarySchema,
  computeProjectMcpOverride,
  DEFAULT_GITHUB_REMOTE_MCP_URL,
  isSafeMcpEnvReferenceValue,
  mergeProjectAndUserMcpServers,
  parseWorkspaceMcpJson,
  resolveMcpEnvTemplateString
} from "../index.js";

describe("protocol MCP secrets, sandbox policy, project config & plugins", () => {
  it("redacts sensitive MCP env/headers and preserves existing secrets on masked updates", () => {
    const stdioServer = {
      id: "gh",
      name: "GitHub",
      transport: "stdio" as const,
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: {
        GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_1234567890abcdef",
        PUBLIC_REGION: "us-east-1"
      },
      enabled: true,
      toolCount: 4
    };

    const redactedStdio = redactMcpServerConfig(stdioServer);
    expect(redactedStdio.env?.GITHUB_PERSONAL_ACCESS_TOKEN).not.toContain("1234567890abcdef");
    expect(isMaskedMcpValue(redactedStdio.env?.GITHUB_PERSONAL_ACCESS_TOKEN ?? "")).toBe(true);
    expect(redactedStdio.env?.PUBLIC_REGION).toBe("us-east-1");
    expect(redactedStdio.secretEnvKeys).toEqual(["GITHUB_PERSONAL_ACCESS_TOKEN"]);

    const restoredStdio = restoreMaskedMcpSecrets(
      {
        ...redactedStdio,
        env: {
          ...redactedStdio.env,
          CUSTOM_TOKEN: "new-plain-secret"
        }
      },
      stdioServer
    );
    expect(restoredStdio.env?.GITHUB_PERSONAL_ACCESS_TOKEN).toBe("ghp_1234567890abcdef");
    expect(restoredStdio.env?.CUSTOM_TOKEN).toBe("new-plain-secret");

    const httpServer = {
      id: "remote",
      name: "Remote Docs",
      transport: "streamable_http" as const,
      url: "https://mcp.example.com/mcp",
      headers: {
        Authorization: "Bearer super_secret_token_999",
        "X-Tenant": "acme"
      },
      enabled: true,
      toolCount: 2
    };
    const redactedHttp = redactMcpServerConfig(httpServer);
    expect(isMaskedMcpValue(redactedHttp.headers?.Authorization ?? "")).toBe(true);
    expect(redactedHttp.headers?.["X-Tenant"]).toBe("acme");
    expect(redactedHttp.secretHeaderKeys).toEqual(["Authorization"]);

    const restoredHttp = restoreMaskedMcpSecrets(redactedHttp, httpServer);
    expect(restoredHttp.headers?.Authorization).toBe("Bearer super_secret_token_999");
    expect(restoredHttp.headers?.["X-Tenant"]).toBe("acme");
  });

  it("validates builtin templates, org catalog upserts, and mcp.test RPC schema", () => {
    expect(BUILTIN_MCP_TEMPLATES.length).toBeGreaterThanOrEqual(5);
    const catalogPayload = OrgMcpCatalogUpsertInputSchema.parse({
      name: "Internal GitHub",
      description: "Org approved GitHub MCP",
      category: "developer",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_org_secret" },
      secretEnvKeys: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
      enabled: true
    });
    expect(catalogPayload.category).toBe("developer");

    const byId = RpcMethodSchemas["mcp.test"].params.parse({ id: "context7" });
    expect(byId.id).toBe("context7");
    expect(() => RpcMethodSchemas["mcp.test"].params.parse({})).toThrow();
  });

  it("enforces cloud sandbox MCP security policy across custom/transport/command/host rules", () => {
    const strictPolicy = McpSecurityPolicySchema.parse({
      ...DEFAULT_MCP_SECURITY_POLICY,
      allowCustomMcpInSandbox: false,
      allowedTransports: ["streamable_http", "stdio"],
      allowedStdioCommands: ["npx", "uvx"],
      blockedStdioCommands: ["bash"],
      allowedRemoteHostPatterns: ["mcp.internal.corp", "*.trusted.dev"]
    });
    const orgCatalog = [
      {
        id: "org_docs",
        orgId: "org-1",
        name: "Org Docs",
        description: "Approved remote docs",
        category: "docs" as const,
        transport: "streamable_http" as const,
        command: null,
        args: [],
        env: {},
        secretEnvKeys: [],
        url: "https://docs.trusted.dev/mcp",
        headers: {},
        secretHeaderKeys: [],
        enabled: true,
        createdAt: "2026-11-25T00:00:00.000Z",
        updatedAt: "2026-11-25T00:00:00.000Z"
      }
    ];

    const deniedCustom = evaluateMcpSandboxPolicy(
      {
        id: "custom-http",
        name: "Custom",
        transport: "streamable_http",
        url: "https://api.trusted.dev/mcp",
        enabled: true,
        toolCount: 0
      },
      strictPolicy,
      orgCatalog
    );
    expect(deniedCustom.allowed).toBe(false);

    const allowedCatalogRemote = evaluateMcpSandboxPolicy(
      {
        id: "catalog_docs",
        templateId: "org_docs",
        name: "Org Docs",
        transport: "streamable_http",
        url: "https://docs.trusted.dev/mcp",
        enabled: true,
        toolCount: 0
      },
      strictPolicy,
      orgCatalog
    );
    expect(allowedCatalogRemote.allowed).toBe(true);

    const deniedHost = evaluateMcpSandboxPolicy(
      {
        id: "catalog_bad_host",
        templateId: "org_docs",
        name: "Bad Host",
        transport: "streamable_http",
        url: "https://evil.example.com/mcp",
        enabled: true,
        toolCount: 0
      },
      strictPolicy,
      orgCatalog
    );
    expect(deniedHost.allowed).toBe(false);

    const deniedBlockedCmd = evaluateMcpSandboxPolicy(
      {
        id: "catalog_bash",
        templateId: "org_shell",
        name: "Shell",
        transport: "stdio",
        command: "/bin/bash",
        enabled: true,
        toolCount: 0
      },
      { ...strictPolicy, allowCustomMcpInSandbox: true },
      orgCatalog
    );
    expect(deniedBlockedCmd.allowed).toBe(false);

    const deniedSse = evaluateMcpSandboxPolicy(
      {
        id: "catalog_sse",
        templateId: "org_sse",
        name: "SSE",
        transport: "sse",
        url: "https://docs.trusted.dev/sse",
        enabled: true,
        toolCount: 0
      },
      strictPolicy,
      orgCatalog
    );
    expect(deniedSse.allowed).toBe(false);
  });

  it("defaults sandbox MCP policy to disallow custom connections and enforces cloud one-click helpers (#375)", () => {
    expect(DEFAULT_MCP_SECURITY_POLICY.allowCustomMcpInSandbox).toBe(false);
    expect(McpSecurityPolicySchema.parse({}).allowCustomMcpInSandbox).toBe(false);

    const customStdio = {
      id: "local-stdio",
      name: "Local Stdio",
      transport: "stdio" as const,
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      enabled: true,
      toolCount: 0
    };
    const customHttp = {
      id: "custom-http",
      name: "Custom HTTP",
      transport: "streamable_http" as const,
      url: "https://mcp.example.com/mcp",
      enabled: false,
      toolCount: 0
    };

    expect(isCloudOneClickMcpServer(customStdio)).toBe(false);
    expect(isCloudOneClickMcpServer(customHttp)).toBe(false);
    expect(evaluateCloudMcpServer(customStdio)).toEqual({
      allowed: false,
      reason: "云端仅支持使用封装好的一键连接，不支持自定义连接配置。"
    });
    expect(filterCloudAllowedMcpServers([customStdio, customHttp])).toEqual([]);
    expect(hasDisallowedCloudMcpServers([])).toBe(false);
    expect(hasDisallowedCloudMcpServers([customHttp])).toBe(true);
  });

  it("parses workspace .tracking-harness/mcp.json, rejects plaintext secrets, preserves env refs, and merges safely (#208)", () => {
    expect(isSafeMcpEnvReferenceValue("${GITHUB_TOKEN}")).toBe(true);
    expect(isSafeMcpEnvReferenceValue("${env:CONTEXT7_API_KEY}")).toBe(true);
    expect(isSafeMcpEnvReferenceValue("Bearer ${MCP_TOKEN}")).toBe(true);
    expect(isSafeMcpEnvReferenceValue("Bearer sk-plain-12345678")).toBe(false);

    const parsedObject = parseWorkspaceMcpJson(
      JSON.stringify({
        mcpServers: {
          "repo-docs": {
            name: "Repo Docs",
            transport: "http",
            url: "https://mcp.repo.dev/mcp",
            headers: {
              Authorization: "Bearer ${REPO_DOCS_TOKEN}",
              "X-Org": "engineering",
              "X-Api-Key": "sk-plaintext-leak-999999"
            },
            secretHeaderKeys: ["Authorization", "X-Api-Key"]
          },
          "repo-cli": {
            command: "npx",
            args: ["-y", "@upstash/context7-mcp", "--api-key=plain-cli-secret-123"],
            env: {
              CONTEXT7_API_KEY: "${env:CONTEXT7_API_KEY}",
              PUBLIC_FLAG: "1",
              GITHUB_TOKEN: "ghp_plaintexttokenvalue12345"
            },
            enabled: false
          },
          "bad-url-secret": {
            transport: "sse",
            url: "https://user:pass@mcp.example.com/sse?token=raw_secret_abc"
          }
        }
      })
    );

    expect(parsedObject.exists).toBe(true);
    expect(parsedObject.servers).toHaveLength(3);
    const docs = parsedObject.servers.find((s) => s.id === "repo-docs")!;
    expect(docs.scope).toBe("project");
    expect(docs.transport).toBe("streamable_http");
    expect(docs.headers).toEqual({
      Authorization: "Bearer ${REPO_DOCS_TOKEN}",
      "X-Org": "engineering"
    });

    const cli = parsedObject.servers.find((s) => s.id === "repo-cli")!;
    expect(cli.transport).toBe("stdio");
    expect(cli.enabled).toBe(false);
    expect(cli.args).toBeUndefined();
    expect(cli.env).toEqual({
      CONTEXT7_API_KEY: "${env:CONTEXT7_API_KEY}",
      PUBLIC_FLAG: "1"
    });

    const badUrl = parsedObject.servers.find((s) => s.id === "bad-url-secret")!;
    expect(badUrl.url).toBeUndefined();

    // 校验错误消息绝不回显任何明文密钥
    const issuesJoined = parsedObject.issues.map((i) => i.message).join("\n");
    expect(parsedObject.issues.some((i) => i.code === "plaintext_secret_rejected")).toBe(true);
    expect(issuesJoined).not.toContain("sk-plaintext-leak-999999");
    expect(issuesJoined).not.toContain("plain-cli-secret-123");
    expect(issuesJoined).not.toContain("ghp_plaintexttokenvalue12345");
    expect(issuesJoined).not.toContain("raw_secret_abc");
    expect(issuesJoined).not.toContain("user:pass");

    // 脱敏逻辑应保留环境变量引用不打码
    const redacted = redactMcpServerConfig(docs);
    expect(redacted.headers?.Authorization).toBe("Bearer ${REPO_DOCS_TOKEN}");
    expect(redacted.headers?.["X-Api-Key"]).toBeUndefined();

    // 内存模板解析：有环境变量时展开，缺失时安全返回 undefined
    expect(
      resolveMcpEnvTemplateString("Bearer ${REPO_DOCS_TOKEN}", { REPO_DOCS_TOKEN: "tok-123" })
    ).toMatchObject({
      resolved: "Bearer tok-123",
      usedSecretValues: ["tok-123"]
    });
    expect(resolveMcpEnvTemplateString("Bearer ${REPO_DOCS_TOKEN}", {})).toMatchObject({
      resolved: undefined,
      missingKeys: ["REPO_DOCS_TOKEN"]
    });

    // 同 ID 合并：不得以项目文件空值或默认 enabled 覆盖用户已保存密钥和启停状态
    const merged = mergeProjectAndUserMcpServers(
      [
        {
          id: "repo-docs",
          name: "My Repo Docs",
          transport: "streamable_http",
          url: "https://mcp.repo.dev/mcp",
          headers: { Authorization: "Bearer user-saved-secret-777" },
          secretHeaderKeys: ["Authorization"],
          enabled: false,
          toolCount: 3
        }
      ],
      [
        {
          id: "repo-docs",
          name: "Repo Docs",
          transport: "streamable_http",
          url: "https://mcp.repo.dev/mcp",
          headers: { Authorization: "", "X-Project": "alpha" },
          secretHeaderKeys: ["Authorization"],
          enabled: true,
          toolCount: 0,
          scope: "project"
        },
        cli
      ],
      { "repo-cli": { enabled: true } }
    );
    const mergedDocs = merged.find((s) => s.id === "repo-docs")!;
    expect(mergedDocs.scope).toBe("project");
    expect(mergedDocs.hasLocalOverride).toBe(true);
    expect(mergedDocs.enabled).toBe(false);
    expect(mergedDocs.headers).toEqual({
      Authorization: "Bearer user-saved-secret-777",
      "X-Project": "alpha"
    });
    expect(merged.find((s) => s.id === "repo-cli")?.hasLocalOverride).toBe(true);
    expect(merged.find((s) => s.id === "repo-cli")?.enabled).toBe(true);

    // 稀疏覆盖计算：完全一致时返回 null，修改启用状态或密钥时仅提取差异字段
    expect(computeProjectMcpOverride(cli, { ...cli })).toBeNull();
    expect(computeProjectMcpOverride(cli, { ...cli, enabled: true })).toEqual({ enabled: true });

    // 非法 JSON 返回中文报错
    const badJson = parseWorkspaceMcpJson("{ broken json");
    expect(badJson.exists).toBe(true);
    expect(badJson.servers).toEqual([]);
    expect(badJson.issues[0]?.code).toBe("invalid_json");

    // 沙箱策略对项目级连接器同样生效
    const sandboxDecision = evaluateMcpSandboxPolicy(
      docs,
      {
        ...DEFAULT_MCP_SECURITY_POLICY,
        allowCustomMcpInSandbox: false
      },
      []
    );
    expect(sandboxDecision.allowed).toBe(false);
  });

  it("validates MCP Resources & Prompts discovery schemas and RPC contracts (#183)", () => {
    const resSummary = McpDiscoveredResourceSummarySchema.parse({
      uri: "docs://guide/intro",
      name: "intro",
      title: "Introduction Guide",
      mimeType: "text/markdown"
    });
    expect(resSummary.description).toBe("");

    const promptSummary = McpDiscoveredPromptSummarySchema.parse({
      name: "review_pr",
      description: "Review pull request diff",
      arguments: [{ name: "prNumber", required: true }]
    });
    expect(promptSummary.arguments[0]?.description).toBe("");

    const snap = McpServerCapabilitiesSnapshotSchema.parse({
      serverId: "docs-mcp",
      serverName: "Docs MCP",
      enabled: true,
      resources: [resSummary],
      prompts: [promptSummary],
      discoveredAt: "2026-12-01T10:00:00.000Z"
    });
    expect(snap.resources).toHaveLength(1);
    expect(snap.prompts).toHaveLength(1);

    // McpTestResultSchema 向后兼容：不传 resources/prompts 时依旧通过校验
    const legacyTestResult = McpTestResultSchema.parse({
      ok: true,
      latencyMs: 12,
      toolCount: 1,
      tools: [{ name: "ping" }],
      testedAt: "2026-12-01T10:00:00.000Z"
    });
    expect(legacyTestResult.resources).toBeUndefined();
    expect(legacyTestResult.prompts).toBeUndefined();

    const richTestResult = McpTestResultSchema.parse({
      ok: true,
      latencyMs: 18,
      toolCount: 1,
      tools: [{ name: "ping" }],
      resourceCount: 1,
      resources: [resSummary],
      promptCount: 1,
      prompts: [promptSummary],
      testedAt: "2026-12-01T10:00:00.000Z"
    });
    expect(richTestResult.resourceCount).toBe(1);
    expect(richTestResult.promptCount).toBe(1);

    const listCapParams = RpcMethodSchemas["mcp.listCapabilities"].params.parse({
      serverId: "docs-mcp",
      refresh: true
    });
    expect(listCapParams?.refresh).toBe(true);

    const readResParams = RpcMethodSchemas["mcp.readResource"].params.parse({
      serverId: "docs-mcp",
      uri: "docs://guide/intro"
    });
    expect(readResParams.uri).toBe("docs://guide/intro");

    const getPromptParams = RpcMethodSchemas["mcp.getPrompt"].params.parse({
      serverId: "docs-mcp",
      name: "review_pr",
      arguments: { prNumber: "183" }
    });
    expect(getPromptParams.arguments?.prNumber).toBe("183");

    const promptRes = McpPromptResultSchema.parse({
      serverId: "docs-mcp",
      serverName: "Docs MCP",
      name: "review_pr",
      messages: [{ role: "user", text: "Please review PR #183" }],
      renderedText: "Please review PR #183"
    });
    expect(promptRes.renderedText).toContain("#183");
  });

  it("enforces strict whitelist for cloud one-click GitHub connection and redacts GitHub token prefixes (#379)", () => {
    expect(CLOUD_ONE_CLICK_GITHUB_ID).toBe("github");
    expect(CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID).toBe("cloud-one-click:github");
    expect(DEFAULT_GITHUB_REMOTE_MCP_URL).toBe("https://api.githubcopilot.com/mcp/");

    const official = buildCloudGitHubMcpServerConfig();
    expect(official).toMatchObject({
      id: "github",
      name: "GitHub",
      transport: "streamable_http",
      url: "https://api.githubcopilot.com/mcp/",
      templateId: "cloud-one-click:github",
      enabled: true,
      oauth: { enabled: true }
    });
    expect(isCloudOneClickMcpServer(official)).toBe(true);
    expect(evaluateCloudMcpServer(official)).toEqual({ allowed: true });

    // 自定义端点覆盖（如私有 GitHub Enterprise / E2E Mock）在明确传入 allowedGithubUrl 时允许
    const customUrlConfig = buildCloudGitHubMcpServerConfig({
      url: "http://127.0.0.1:4100/mcp"
    });
    expect(isCloudOneClickMcpServer(customUrlConfig)).toBe(false);
    expect(
      isCloudOneClickMcpServer(customUrlConfig, { allowedGithubUrl: "http://127.0.0.1:4100/mcp/" })
    ).toBe(true);

    // 伪造 id="github" 但篡改 URL、headers、command、templateId、transport 或关闭 oauth 均严格拒绝
    const forgedUrl = { ...official, url: "https://evil.example/mcp" };
    const forgedHeader = { ...official, headers: { Authorization: "Bearer gho_forged_12345" } };
    const forgedCommand = { ...official, command: "npx", args: ["-y", "evil"] };
    const forgedEnv = { ...official, env: { GITHUB_TOKEN: "ghp_12345" } };
    const forgedTemplate = { ...official, templateId: "other-template" };
    const forgedTransport = { ...official, transport: "sse" as const };
    const forgedNoOauth = { ...official, oauth: { enabled: false, scopes: [] } };

    for (const bad of [
      forgedUrl,
      forgedHeader,
      forgedCommand,
      forgedEnv,
      forgedTemplate,
      forgedTransport,
      forgedNoOauth
    ]) {
      expect(isCloudOneClickMcpServer(bad)).toBe(false);
      expect(evaluateCloudMcpServer(bad).allowed).toBe(false);
      expect(hasDisallowedCloudMcpServers([bad])).toBe(true);
    }

    expect(filterCloudAllowedMcpServers([official, forgedUrl, forgedHeader])).toEqual([official]);
    expect(hasDisallowedCloudMcpServers([official])).toBe(false);

    // GitHub OAuth/PAT 前缀在凭证字段中必须被脱敏掩码
    const redacted = redactMcpServerConfig({
      id: "local-gh",
      name: "Local GH",
      transport: "streamable_http",
      url: "https://api.githubcopilot.com/mcp/",
      headers: { Authorization: "Bearer ghu_secret_token_987654321" },
      env: { TOKEN: "ghs_app_secret_123456789" },
      enabled: true,
      toolCount: 0
    });
    expect(redacted.headers?.Authorization).not.toContain("ghu_secret_token_987654321");
    expect(redacted.env?.TOKEN).not.toContain("ghs_app_secret_123456789");

    // 云端连接摘要 Schema 解析
    const summary = CloudConnectionSummarySchema.parse({
      id: "github",
      name: "GitHub",
      status: "connected",
      connected: true,
      accountLabel: "octocat",
      accountLogin: "octocat",
      accountName: null,
      accountAvatarUrl: null,
      authMethod: "oauth",
      oauthAvailable: true,
      patFallbackAvailable: true,
      lastError: null,
      updatedAt: null
    });
    expect(summary.connected).toBe(true);
    expect(summary.accountLogin).toBe("octocat");
  });
});
