/**
 * 回归测试（#857）：
 * 验证 `HarnessMcpManager.loadEnabledTools` 对 `resources/list`、`resources/templates/list`、`prompts/list`
 * 三个独立目录 RPC 并行发现，不再串行累加往返或超时延迟，并保留单项结果、空目录及部分失败语义。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { McpServerConfig } from "@tracking-harness/protocol";
import { HarnessMcpManager } from "../mcp/mcp-manager.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

/** 启动一个本地 Stdio MCP Stub：立即返回 tools/list，三个目录 RPC 各延迟指定毫秒并记录最大并发在途数。 */
async function createDelayedStdioMcpScript(delayMs: number) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "th-mcp-stdio-857-"));
  tempDirs.push(dir);
  const scriptPath = path.join(dir, "delayed-mcp.mjs");
  const statsPath = path.join(dir, "stats.json");

  const source = `
import fs from "node:fs";
import readline from "node:readline";

const DELAY_MS = ${delayMs};
const STATS_PATH = ${JSON.stringify(statsPath)};
let inFlightCatalog = 0;
let maxConcurrentCatalog = 0;
const catalogMethods = [];

function writeStats() {
  fs.writeFileSync(STATS_PATH, JSON.stringify({ maxConcurrentCatalog, catalogMethods }), "utf8");
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.id === undefined || msg.method === "notifications/initialized") {
    return;
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: "delayed-stdio-857", version: "1.0.0" }
      }
    });
    return;
  }
  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "ping",
            description: "Quick ping tool",
            inputSchema: { type: "object", properties: {} }
          }
        ]
      }
    });
    return;
  }
  if (
    msg.method === "resources/list" ||
    msg.method === "resources/templates/list" ||
    msg.method === "prompts/list"
  ) {
    inFlightCatalog += 1;
    if (inFlightCatalog > maxConcurrentCatalog) maxConcurrentCatalog = inFlightCatalog;
    catalogMethods.push(msg.method);
    writeStats();
    setTimeout(() => {
      inFlightCatalog -= 1;
      if (msg.method === "resources/list") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { resources: [{ uri: "demo://doc/1", name: "Doc 1", mimeType: "text/plain" }] }
        });
      } else if (msg.method === "resources/templates/list") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { resourceTemplates: [{ uriTemplate: "demo://item/{id}", name: "Item Template" }] }
        });
      } else {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { prompts: [{ name: "summarize", description: "Summarize content" }] }
        });
      }
    }, DELAY_MS);
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`;
  await fs.writeFile(scriptPath, source, "utf8");
  return { scriptPath, statsPath };
}

async function startHttpDelayStub(delays: {
  resourcesMs: number;
  templatesMs: number;
  promptsMs: number;
  emptyPrompts?: boolean;
}) {
  let inFlightCatalog = 0;
  let maxConcurrentCatalog = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();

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
              capabilities: { tools: {}, resources: {}, prompts: {} },
              serverInfo: { name: "http-parallel-857", version: "1.0.0" }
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
                  name: "echo",
                  description: "Echo input",
                  inputSchema: { type: "object", properties: {} }
                }
              ]
            }
          })
        );
        return;
      }

      const scheduleReply = (delay: number, body: unknown) => {
        inFlightCatalog += 1;
        if (inFlightCatalog > maxConcurrentCatalog) maxConcurrentCatalog = inFlightCatalog;
        const timer = setTimeout(() => {
          timers.delete(timer);
          inFlightCatalog -= 1;
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(body));
          }
        }, delay);
        timers.add(timer);
      };

      if (msg.method === "resources/list") {
        scheduleReply(delays.resourcesMs, {
          jsonrpc: "2.0",
          id: msg.id,
          result: { resources: [{ uri: "http://doc/a", name: "Doc A" }] }
        });
        return;
      }
      if (msg.method === "resources/templates/list") {
        scheduleReply(delays.templatesMs, {
          jsonrpc: "2.0",
          id: msg.id,
          result: { resourceTemplates: [{ uriTemplate: "http://doc/{id}", name: "Doc Tpl" }] }
        });
        return;
      }
      if (msg.method === "prompts/list") {
        scheduleReply(delays.promptsMs, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            prompts: delays.emptyPrompts
              ? []
              : [{ name: "review", description: "Code review prompt" }]
          }
        });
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
    getMaxConcurrentCatalog: () => maxConcurrentCatalog,
    close: async () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

describe("Issue #857: MCP 资源、资源模板与提示词能力发现并行化与独立超时预算", () => {
  it("本地 Stdio MCP 三个目录请求并发在途，不再串行累加三倍延迟", async () => {
    const { scriptPath, statsPath } = await createDelayedStdioMcpScript(180);
    const manager = new HarnessMcpManager();
    const serverCfg: McpServerConfig = {
      id: "stdio-parallel-857",
      name: "Delayed Stdio MCP",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      enabled: true,
      toolCount: 0
    };

    const loaded = await manager.loadEnabledTools([serverCfg], { timeoutMs: 5_000 });
    try {
      expect(loaded.failures).toEqual([]);
      expect(loaded.partialFailures).toEqual([]);
      expect(loaded.serverToolCounts[serverCfg.id]).toBe(1);
      expect(loaded.serverResourceCounts[serverCfg.id]).toBe(2);
      expect(loaded.serverPromptCounts[serverCfg.id]).toBe(1);
      expect(loaded.serverCapabilities[serverCfg.id]?.resources.map((r) => r.uri)).toEqual([
        "demo://doc/1",
        "demo://item/{id}"
      ]);
      expect(loaded.serverCapabilities[serverCfg.id]?.prompts.map((p) => p.name)).toEqual([
        "summarize"
      ]);

      const stats = JSON.parse(await fs.readFile(statsPath, "utf8")) as {
        maxConcurrentCatalog: number;
        catalogMethods: string[];
      };
      // 三个目录 RPC 同时在途（并发度为 3，彻底消除串行累加）
      expect(stats.maxConcurrentCatalog).toBe(3);
      expect(stats.catalogMethods).toHaveLength(3);
    } finally {
      await loaded.close();
    }
  });

  it("某个目录超慢/超时时，其余目录仍按独立预算获取并保留部分失败报告与空目录语义", async () => {
    const stub = await startHttpDelayStub({
      resourcesMs: 25,
      templatesMs: 1_200, // 故意超过 250ms 超时预算
      promptsMs: 25
    });
    const manager = new HarnessMcpManager();
    try {
      const serverCfg: McpServerConfig = {
        id: "http-partial-857",
        name: "Partial Timeout MCP",
        transport: "streamable_http",
        url: stub.url,
        enabled: true,
        toolCount: 0
      };

      const startedAt = Date.now();
      const loaded = await manager.loadEnabledTools([serverCfg], { timeoutMs: 250 });
      const elapsedMs = Date.now() - startedAt;
      try {
        // 并行发现仅消耗单个超时预算，远低于串行多预算累加
        expect(stub.getMaxConcurrentCatalog()).toBe(3);
        expect(elapsedMs).toBeLessThan(900);
        expect(loaded.failures).toEqual([]);
        expect(loaded.succeededServerIds).toEqual([serverCfg.id]);
        // 快速返回的 resources 与 prompts 完整保留
        expect(loaded.serverCapabilities[serverCfg.id]?.resources.map((r) => r.uri)).toEqual([
          "http://doc/a"
        ]);
        expect(loaded.serverCapabilities[serverCfg.id]?.prompts.map((p) => p.name)).toEqual([
          "review"
        ]);
        // 超时的模板目录记录到 resourcesError 和 partialFailures
        expect(loaded.serverCapabilities[serverCfg.id]?.resourcesError).toContain("列出 MCP 资源模板超时");
        expect(loaded.serverCapabilities[serverCfg.id]?.promptsError).toBeUndefined();
        expect(loaded.partialFailures).toHaveLength(1);
        expect(loaded.partialFailures[0]?.error).toContain("列出 MCP 资源模板超时");
      } finally {
        await loaded.close();
      }
    } finally {
      await stub.close();
    }
  });

  it("空提示词目录与快速资源目录并行完成且不误报错误", async () => {
    const stub = await startHttpDelayStub({
      resourcesMs: 40,
      templatesMs: 40,
      promptsMs: 40,
      emptyPrompts: true
    });
    const manager = new HarnessMcpManager();
    try {
      const serverCfg: McpServerConfig = {
        id: "http-empty-prompts-857",
        name: "Empty Prompts MCP",
        transport: "streamable_http",
        url: stub.url,
        enabled: true,
        toolCount: 0
      };
      const loaded = await manager.loadEnabledTools([serverCfg], { timeoutMs: 2_000 });
      try {
        expect(loaded.failures).toEqual([]);
        expect(loaded.partialFailures).toEqual([]);
        expect(loaded.serverResourceCounts[serverCfg.id]).toBe(2);
        expect(loaded.serverPromptCounts[serverCfg.id]).toBe(0);
        expect(loaded.serverCapabilities[serverCfg.id]?.prompts).toEqual([]);
        expect(loaded.serverCapabilities[serverCfg.id]?.promptsError).toBeUndefined();
        expect(stub.getMaxConcurrentCatalog()).toBe(3);
      } finally {
        await loaded.close();
      }
    } finally {
      await stub.close();
    }
  });
});
