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
  const receivedRequests: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      receivedHeaders.push(req.headers);
      const url = req.url ?? "";
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let parsedBody: Record<string, unknown> | null = null;
      if (rawBody) {
        try {
          parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
        } catch {
          parsedBody = null;
        }
      }
      receivedRequests.push({ url, method: req.method ?? "", body: parsedBody });

      if (url.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "gpt-4o-mini", object: "model", owned_by: "mock-upstream" }]
          })
        );
        return;
      }

      if (url.includes("/responses")) {
        const body = (parsedBody ?? {}) as { stream?: boolean };
        if (body.stream) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive"
          });
          res.write(
            `event: response.output_text.delta\ndata: ${JSON.stringify({
              type: "response.output_text.delta",
              delta: "Hello Responses!"
            })}\n\n`
          );
          res.write(
            `event: response.completed\ndata: ${JSON.stringify({
              type: "response.completed",
              response: {
                id: "resp_stream_1",
                status: "completed",
                usage: {
                  input_tokens: 70,
                  output_tokens: 50,
                  total_tokens: 120,
                  input_tokens_details: { cached_tokens: 12 },
                  output_tokens_details: { reasoning_tokens: 9 }
                }
              }
            })}\n\n`
          );
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "resp_nonstream_1",
            status: "completed",
            output_text: "OK",
            usage: {
              input_tokens: 30,
              output_tokens: 20,
              total_tokens: 50,
              input_tokens_details: { cached_tokens: 5 },
              output_tokens_details: { reasoning_tokens: 4 }
            }
          })
        );
        return;
      }

      if (url.includes("/chat/completions")) {
        const body = (parsedBody ?? {}) as { stream?: boolean };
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
    receivedRequests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}
