import http from "node:http";
import { afterEach } from "vitest";

export const cleanups: Array<() => Promise<void>> = [];

export function registerControlPlaneCleanup(): void {
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });
}

export async function startMockLlmUpstream() {
  const receivedHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      receivedHeaders.push(req.headers);
      const url = req.url ?? "";

      if (url.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "gpt-4o-mini", object: "model", owned_by: "mock-upstream" }]
          })
        );
        return;
      }

      if (url.includes("/chat/completions")) {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean };
        if (body.stream) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive"
          });
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl_1",
              choices: [{ index: 0, delta: { role: "assistant", content: "Hello " } }]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl_1",
              choices: [{ index: 0, delta: { content: "world!" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 70, completion_tokens: 50, total_tokens: 120 }
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "cmpl_nonstream",
            choices: [{ index: 0, message: { role: "assistant", content: "OK" } }],
            usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 }
          })
        );
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind mock upstream");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    receivedHeaders,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}
