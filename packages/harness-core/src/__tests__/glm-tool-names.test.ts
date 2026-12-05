import { HumanMessage, ToolMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createChatModel } from "../models/provider-factory.js";

describe("GLM 工具名称兼容", () => {
  it("发送合法且不重复的工具名，保留内部调用名称并正确回放", async () => {
    const firstName = `${"connector".repeat(5)}_query.issue`;
    const secondName = firstName.replace(".", "_") + "x".repeat(64);
    const calls: Array<{ names: string[]; history: string[] }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://relay.example/v1/chat/completions");
      const body = JSON.parse(String(init?.body)) as {
        tools: Array<{ function: { name: string } }>;
        messages: Array<{ role: string; name?: string; tool_calls?: Array<{ function: { name: string } }> }>;
      };
      const names = body.tools.map(({ function: fn }) => fn.name);
      if (names.some((name) => !/^[A-Za-z0-9_-]{1,64}$/.test(name))) {
        return Response.json({ error: { message: "tools[0].function.name is invalid or missing" } }, { status: 400 });
      }
      const history = body.messages.flatMap((message) =>
        message.tool_calls?.map(({ function: fn }) => fn.name) ?? (message.name ? [message.name] : [])
      );
      calls.push({ names, history });
      const chunk = (delta: object, finishReason: string | null) =>
        `data: ${JSON.stringify({ id: "test", choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
      const name = names[0]!;
      return new Response(
        (calls.length === 1
          ? chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: name.slice(0, 10), arguments: "{" } }] }, null) +
            chunk({ tool_calls: [{ index: 0, function: { name: name.slice(10), arguments: "}" } }] }, "tool_calls")
          : chunk({ role: "assistant", content: "完成" }, "stop")) + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } }
      );
    });
    const model = createChatModel({
      id: "glm-test", provider: "openai", model: "glm-5.3-flash", label: "GLM", enabled: true,
      baseUrl: "https://relay.example/v1", apiKey: "test", reasoningEffort: "off", contextWindowTokens: 128_000,
      maxOutputTokens: 4096, temperature: 0.2, fallbackModels: []
    }, { fetchImpl });
    const bound = model.bindTools!([firstName, secondName, "read_file"].map((name) =>
      tool(async () => "ok", { name, description: "Test tool", schema: z.object({}) })
    ));
    const user = new HumanMessage("调用工具");
    const chunks = [];
    for await (const chunk of await bound.stream([user])) chunks.push(chunk);
    const assistant = chunks.reduce((message, chunk) => message.concat(chunk));
    expect(assistant.tool_calls).toEqual([{ name: firstName, args: {}, id: "call_1", type: "tool_call" }]);
    expect(new Set(calls[0]!.names).size).toBe(3);
    expect(calls[0]!.names[2]).toBe("read_file");
    const result = new ToolMessage({ name: firstName, tool_call_id: "call_1", content: "ok" });
    let reply = "";
    for await (const chunk of await bound.stream([user, assistant, result])) reply += chunk.text;
    expect(reply).toBe("完成");
    expect(calls[1]!.names).toEqual(calls[0]!.names);
    expect(calls[1]!.history).toEqual([calls[0]!.names[0], calls[0]!.names[0]]);
  });
});
