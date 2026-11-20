import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import WebSocket from "ws";
import {
  DockerSandboxLifecycleManager,
  LocalProcessSandboxLifecycleManager,
  type ISandboxLifecycleManager
} from "./sandbox-manager.js";
import { RoutineScheduler } from "./scheduler.js";

export interface ControlPlaneOptions {
  sandboxManager?: ISandboxLifecycleManager;
}

export interface ControlPlaneInstance {
  app: FastifyInstance;
  sandboxManager: ISandboxLifecycleManager;
  scheduler: RoutineScheduler;
  listen: (port?: number, host?: string) => Promise<string>;
  close: () => Promise<void>;
}

function resolveUserAndWorkspace(req: FastifyRequest): {
  userId: string;
  workspaceId: string;
} {
  const query = (req.query ?? {}) as Record<string, string | undefined>;
  const userId = String(req.headers["x-user-id"] ?? query.userId ?? "forev");
  const workspaceId = String(req.headers["x-workspace-id"] ?? query.workspaceId ?? "default");
  return { userId, workspaceId };
}

export async function createControlPlaneServer(
  options: ControlPlaneOptions = {}
): Promise<ControlPlaneInstance> {
  const sandboxManager =
    options.sandboxManager ??
    (process.env.SANDBOX_RUNTIME === "docker"
      ? new DockerSandboxLifecycleManager()
      : new LocalProcessSandboxLifecycleManager());

  const scheduler = new RoutineScheduler(sandboxManager);
  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 * 1024 });

  await app.register(cors, { origin: true });
  await app.register(websocket);

  app.get("/health", async () => ({
    ok: true,
    service: "tracking-harness-control-plane",
    sandboxes: await sandboxManager.listSandboxes()
  }));

  app.get("/api/sandboxes", async () => sandboxManager.listSandboxes());

  app.post("/api/sandboxes/:workspaceId/wake", async (req) => {
    const { workspaceId } = req.params as { workspaceId: string };
    const { userId } = resolveUserAndWorkspace(req);
    return sandboxManager.ensureSandbox(userId, workspaceId);
  });

  app.post("/api/sandboxes/:workspaceId/stop", async (req) => {
    const { workspaceId } = req.params as { workspaceId: string };
    return { stopped: await sandboxManager.stopSandbox(workspaceId) };
  });

  // 用于触发后台 Routines 的 Webhook 端点
  app.post("/webhooks/:routineId", async (req, reply) => {
    const { routineId } = req.params as { routineId: string };
    const { userId, workspaceId } = resolveUserAndWorkspace(req);
    try {
      await scheduler.syncWorkspaceRoutines(userId, workspaceId);
    } catch (err) {
      console.error("[control-plane] Failed to sync workspace routines before webhook:", err);
    }
    try {
      const triggered = await scheduler.triggerRoutine(routineId, "webhook", userId);
      return { ok: true, ...triggered };
    } catch (err) {
      return reply.status(404).send({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  // 将 JSON-RPC 请求代理到用户的持久化沙箱
  app.post("/rpc", async (req, reply) => {
    const { userId, workspaceId } = resolveUserAndWorkspace(req);
    const endpoint = await sandboxManager.ensureSandbox(userId, workspaceId);
    const body = req.body as { method?: string } | undefined;

    const upstream = await fetch(`${endpoint.serverUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req.body)
    });
    const text = await upstream.text();

    if (
      body?.method === "routine.upsert" ||
      body?.method === "routine.delete"
    ) {
      void scheduler.syncWorkspaceRoutines(userId, workspaceId).catch((err) => {
        console.error("[control-plane] Failed to sync workspace routines after RPC:", err);
      });
    }

    // 将原始沙箱 VNC URL 改写为经过 control-plane 认证的代理路径
    const rewritten = rewriteVncUrls(text, req, workspaceId);
    return reply.status(upstream.status).type("application/json").send(rewritten);
  });

  app.post("/upload", async (req, reply) => {
    const { userId, workspaceId } = resolveUserAndWorkspace(req);
    const endpoint = await sandboxManager.ensureSandbox(userId, workspaceId);
    const upstream = await fetch(`${endpoint.serverUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req.body)
    });
    return reply.status(upstream.status).send(await upstream.json());
  });

  // 代理 SSE 流，并支持通过 Last-Event-ID / afterSeq 回放离线事件
  app.get("/events/:sessionId", async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    const { userId, workspaceId } = resolveUserAndWorkspace(req);
    const endpoint = await sandboxManager.ensureSandbox(userId, workspaceId);
    const query = req.query as { afterSeq?: string };
    const afterSeq = query.afterSeq ?? String(req.headers["last-event-id"] ?? "0");

    const controller = new AbortController();
    req.raw.on("close", () => controller.abort());

    const upstream = await fetch(
      `${endpoint.serverUrl}/events/${sessionId}?afterSeq=${encodeURIComponent(afterSeq)}`,
      { signal: controller.signal }
    );

    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*"
    });

    const reader = upstream.body?.getReader();
    if (!reader) return reply;
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        reply.raw.write(rewriteVncUrls(text, req, workspaceId));
      }
    } catch {
      // 流已关闭
    }
    return reply;
  });

  // WebSocket 多路复用 RPC 与事件流代理
  app.get("/ws", { websocket: true }, async (clientSocket, req) => {
    const { userId, workspaceId } = resolveUserAndWorkspace(req);
    const endpoint = await sandboxManager.ensureSandbox(userId, workspaceId);
    const upstreamWs = new WebSocket(`${endpoint.serverUrl.replace(/^http/, "ws")}/ws`);
    const pendingMsgs: string[] = [];

    upstreamWs.on("open", () => {
      while (pendingMsgs.length > 0) {
        upstreamWs.send(pendingMsgs.shift()!);
      }
    });

    upstreamWs.on("message", (buf) => {
      if (clientSocket.readyState === 1) {
        clientSocket.send(rewriteVncUrls(buf.toString(), req, workspaceId));
      }
    });

    clientSocket.on("message", (buf) => {
      const msg = buf.toString();
      if (upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.send(msg);
      } else {
        pendingMsgs.push(msg);
      }
    });

    const cleanup = () => {
      if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
        upstreamWs.close();
      }
      if (clientSocket.readyState === 1) clientSocket.close();
    };
    clientSocket.on("close", cleanup);
    upstreamWs.on("close", cleanup);
    upstreamWs.on("error", cleanup);
  });

  // WebSocket Terminal PTY 代理
  app.get("/ws/terminal/:sessionId", { websocket: true }, async (clientSocket, req) => {
    const { sessionId } = req.params as { sessionId: string };
    const { userId, workspaceId } = resolveUserAndWorkspace(req);
    const endpoint = await sandboxManager.ensureSandbox(userId, workspaceId);
    const upstreamWs = new WebSocket(
      `${endpoint.serverUrl.replace(/^http/, "ws")}/ws/terminal/${sessionId}`
    );

    upstreamWs.on("message", (d) => {
      if (clientSocket.readyState === 1) clientSocket.send(d.toString());
    });
    clientSocket.on("message", (d) => {
      if (upstreamWs.readyState === WebSocket.OPEN) upstreamWs.send(d.toString());
    });
    clientSocket.on("close", () => upstreamWs.close());
    upstreamWs.on("close", () => clientSocket.close());
  });

  // WebSocket noVNC 远程接管代理
  app.get("/vnc/:workspaceId", { websocket: true }, async (clientSocket, req) => {
    const { workspaceId } = req.params as { workspaceId: string };
    const { userId } = resolveUserAndWorkspace(req);
    const endpoint = await sandboxManager.ensureSandbox(userId, workspaceId);
    const upstreamVnc = new WebSocket(endpoint.vncWsUrl);

    upstreamVnc.on("message", (data, isBinary) => {
      if (clientSocket.readyState === 1) {
        clientSocket.send(data, { binary: isBinary });
      }
    });
    clientSocket.on("message", (data, isBinary) => {
      if (upstreamVnc.readyState === WebSocket.OPEN) {
        upstreamVnc.send(data, { binary: isBinary });
      }
    });
    clientSocket.on("close", () => upstreamVnc.close());
    upstreamVnc.on("close", () => clientSocket.close());
    upstreamVnc.on("error", () => clientSocket.close());
  });

  return {
    app,
    sandboxManager,
    scheduler,
    listen: async (port = 14400, host = "0.0.0.0") => {
      return app.listen({ port, host });
    },
    close: async () => {
      scheduler.stopAll();
      await app.close();
      await sandboxManager.close();
    }
  };
}

function rewriteVncUrls(
  payload: string,
  req: FastifyRequest,
  workspaceId: string
): string {
  const host = req.headers.host ?? "127.0.0.1:14400";
  const proto = req.headers["x-forwarded-proto"] === "https" ? "wss" : "ws";
  const proxiedVnc = `${proto}://${host}/vnc/${encodeURIComponent(workspaceId)}`;
  return payload
    .replaceAll("ws://127.0.0.1:6080", proxiedVnc)
    .replaceAll("ws://localhost:6080", proxiedVnc);
}
