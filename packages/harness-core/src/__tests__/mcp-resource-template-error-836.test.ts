import http from "node:http";
import { describe, expect, it } from "vitest";
import type { McpServerConfig } from "@tracking-harness/protocol";
import { HarnessEngine } from "../index.js";
import { createInMemoryDriver, enableMockProviderAndModel } from "./helpers/harness-core-helpers.js";

interface ResourceStubBehavior {
  resourcesResult?: Array<{ uri: string; name: string; description?: string; mimeType?: string }>;
  resourcesError?: { code: number; message: string };
  templatesResult?: Array<{
    uriTemplate: string;
    name: string;
    description?: string;
    mimeType?: string;
  }>;
  templatesError?: { code: number; message: string };
}

async function startResourceBehaviorMcpStub(initialBehavior: ResourceStubBehavior) {
  let behavior = initialBehavior;
  const server = http.createServer((req, res) => {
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
              capabilities: { tools: {}, resources: {} },
              serverInfo: { name: "resource-behavior-stub", version: "1.0.0" }
            }
          })
        );
        return;
      }
      if (msg.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }));
        return;
      }
      if (msg.method === "resources/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        if (behavior.resourcesError) {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: behavior.resourcesError
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { resources: behavior.resourcesResult ?? [] }
          })
        );
        return;
      }
      if (msg.method === "resources/templates/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        if (behavior.templatesError) {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: behavior.templatesError
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { resourceTemplates: behavior.templatesResult ?? [] }
          })
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    setBehavior: (next: ResourceStubBehavior) => {
      behavior = next;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

describe("Issue #836: MCP 资源与资源模板部分加载失败时保留已成功结果并报告 resourcesError", () => {
  it("覆盖普通资源与资源模板各自成功、空数组、失败及 MethodNotFound 的全组合", async () => {
    const stub = await startResourceBehaviorMcpStub({
      resourcesResult: [{ uri: "notes://r1", name: "Note R1", mimeType: "text/plain" }],
      templatesError: { code: -32000, message: "fixture templates unavailable" }
    });
    try {
      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({ driver });
      await enableMockProviderAndModel(engine);

      const serverCfg: McpServerConfig = {
        id: "notes-mcp",
        name: "Notes MCP",
        transport: "streamable_http",
        url: stub.url,
        enabled: true,
        toolCount: 0
      };
      await engine.updateSettings({ mcpServers: [serverCfg] });

      // 1. 普通资源非空成功 + 资源模板返回 -32000 失败 -> 保留 notes://r1 且必须报告 resourcesError
      const capsWithResource = await engine.listMcpCapabilities({
        serverId: "notes-mcp",
        refresh: true
      });
      expect(capsWithResource).toHaveLength(1);
      expect(capsWithResource[0]?.resources.map((r) => r.uri)).toEqual(["notes://r1"]);
      expect(capsWithResource[0]?.resourcesError).toContain("fixture templates unavailable");

      // 2. 普通资源为空数组 + 资源模板返回 -32000 失败 -> resources 为空且报告 resourcesError
      stub.setBehavior({
        resourcesResult: [],
        templatesError: { code: -32000, message: "fixture templates unavailable" }
      });
      const capsEmptyResources = await engine.listMcpCapabilities({
        serverId: "notes-mcp",
        refresh: true
      });
      expect(capsEmptyResources[0]?.resources).toEqual([]);
      expect(capsEmptyResources[0]?.resourcesError).toContain("fixture templates unavailable");

      // 3. 普通资源失败 + 资源模板成功 -> 保留模板且报告普通资源失败
      stub.setBehavior({
        resourcesError: { code: -32000, message: "resources backend down" },
        templatesResult: [{ uriTemplate: "notes://item/{id}", name: "Item Template" }]
      });
      const capsTemplateOnly = await engine.listMcpCapabilities({
        serverId: "notes-mcp",
        refresh: true
      });
      expect(capsTemplateOnly[0]?.resources.map((r) => ({ uri: r.uri, isTemplate: r.isTemplate }))).toEqual([
        { uri: "notes://item/{id}", isTemplate: true }
      ]);
      expect(capsTemplateOnly[0]?.resourcesError).toContain("resources backend down");

      // 4. 普通资源与资源模板同时失败 -> 合并报告双方失败原因
      stub.setBehavior({
        resourcesError: { code: -32000, message: "resources list failed" },
        templatesError: { code: -32000, message: "templates list failed" }
      });
      const capsBothFailed = await engine.listMcpCapabilities({
        serverId: "notes-mcp",
        refresh: true
      });
      expect(capsBothFailed[0]?.resources).toEqual([]);
      expect(capsBothFailed[0]?.resourcesError).toContain("resources list failed");
      expect(capsBothFailed[0]?.resourcesError).toContain("templates list failed");

      // 5. 普通资源成功 + 资源模板返回 -32601 Method not found -> 按 MCP 规范忽略未实现方法，不报 resourcesError
      stub.setBehavior({
        resourcesResult: [{ uri: "notes://r1", name: "Note R1" }],
        templatesError: { code: -32601, message: "Method not found" }
      });
      const capsMethodNotFound = await engine.listMcpCapabilities({
        serverId: "notes-mcp",
        refresh: true
      });
      expect(capsMethodNotFound[0]?.resources.map((r) => r.uri)).toEqual(["notes://r1"]);
      expect(capsMethodNotFound[0]?.resourcesError).toBeUndefined();
    } finally {
      await stub.close();
    }
  });
});
