import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { parseSafeTerminalId, type TerminalSocketLike } from "../pty-manager.js";
import type { HarnessApiContext } from "./context.js";

export function registerTerminalRoutes(app: FastifyInstance, ctx: HarnessApiContext): void {
  const { ptyManager, isDraining } = ctx;

  const rejectIfDraining = async (_req: FastifyRequest, reply: FastifyReply) => {
    if (isDraining()) {
      return reply.status(503).send({
        error: "沙箱正在维护或休眠，请稍候。",
        code: "SANDBOX_DRAINING"
      });
    }
  };

  const handleTerminalWs = async (socket: TerminalSocketLike, req: FastifyRequest) => {
    if (isDraining()) {
      socket.send("沙箱正在维护或休眠，请稍候。\r\n");
      socket.close(4503, "SANDBOX_DRAINING");
      return;
    }
    const params = req.params as { sessionId: string; terminalId?: string };
    const query = (req.query ?? {}) as {
      terminalId?: string;
      title?: string;
      cols?: string;
      rows?: string;
    };
    const rawTerminalId = params.terminalId ?? query.terminalId;
    if (rawTerminalId !== undefined && rawTerminalId !== "") {
      const safeTerminalId = parseSafeTerminalId(rawTerminalId);
      if (!safeTerminalId) {
        socket.send("Invalid terminalId.\r\n");
        socket.close(4400, "Invalid terminalId");
        return;
      }
      const cols = Number(query.cols);
      const rows = Number(query.rows);
      await ptyManager.attachSocket(params.sessionId, safeTerminalId, socket, {
        title: query.title,
        cols: Number.isInteger(cols) && cols > 0 ? cols : undefined,
        rows: Number.isInteger(rows) && rows > 0 ? rows : undefined
      });
      return;
    }

    await ptyManager.attachEphemeral(params.sessionId, socket);
  };

  app.get("/ws/terminal/:sessionId", { websocket: true, preHandler: rejectIfDraining }, handleTerminalWs);
  app.get(
    "/ws/terminal/:sessionId/:terminalId",
    { websocket: true, preHandler: rejectIfDraining },
    handleTerminalWs
  );
}
