import type { FastifyInstance } from "fastify";
import { MAX_RPC_BODY_LIMIT_BYTES } from "@tracking-harness/protocol";
import { dispatchJsonRpc } from "../rpc-dispatcher.js";
import {
  DRAIN_BLOCKED_RPC_METHODS,
  NON_ACTIVITY_RPC_METHODS,
  applyRuntimeContextHeader,
  parseClientContext,
  type HarnessApiContext
} from "./context.js";

export function registerRpcRoutes(app: FastifyInstance, ctx: HarnessApiContext): void {
  const { driver, engine, ptyManager, isDraining, touchServerActivity } = ctx;

  app.post("/rpc", { bodyLimit: MAX_RPC_BODY_LIMIT_BYTES }, async (request, reply) => {
    const rawBody = request.body as { id?: unknown; method?: string } | undefined;
    if (
      isDraining() &&
      typeof rawBody?.method === "string" &&
      DRAIN_BLOCKED_RPC_METHODS.has(rawBody.method)
    ) {
      return reply.status(503).send({
        jsonrpc: "2.0",
        id: rawBody.id ?? null,
        error: {
          code: -32053,
          message: "沙箱正在维护或休眠，请稍候。",
          data: { code: "SANDBOX_DRAINING" }
        }
      });
    }
    if (typeof rawBody?.method === "string" && !NON_ACTIVITY_RPC_METHODS.has(rawBody.method)) {
      touchServerActivity();
    }
    applyRuntimeContextHeader(request, engine);
    const clientContext = parseClientContext(request.headers as Record<string, unknown>);
    return dispatchJsonRpc(request.body, { engine, driver, ptyManager, clientContext });
  });
}
