/**
 * 智谱 GLM Chat Completions 协议适配：
 * 补齐嵌套 JSON Schema 的 `additionalProperties: false`（工具名双向编解码与 `reasoning_content` 传递
 * 已统一收敛至 `openai-completions-multimodal.ts` 与 `openai-tool-names.ts` 的安全 `AsyncLocalStorage.run` 作用域）。
 *
 * @author ding.shichen
 */
import { ChatOpenAICompletions, type OpenAIClient } from "@langchain/openai";

type StreamingRequest = OpenAIClient.Chat.ChatCompletionCreateParamsStreaming;
type NonStreamingRequest = OpenAIClient.Chat.ChatCompletionCreateParamsNonStreaming;
type Chunk = OpenAIClient.Chat.Completions.ChatCompletionChunk;
type Completion = OpenAIClient.Chat.Completions.ChatCompletion;

/**
 * 智谱把「有 properties、但没有 additionalProperties / $schema / required」的参数报成 tools[0].function.name 缺失。
 * 嵌套对象同样会被拒，所以每一层对象都要补上。
 */
function glmSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) return schema.map(glmSchema);
  const obj = { ...(schema as Record<string, unknown>) };
  if (obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)) {
    if (obj.additionalProperties === undefined) obj.additionalProperties = false;
    obj.properties = Object.fromEntries(
      Object.entries(obj.properties as Record<string, unknown>).map(([key, value]) => [key, glmSchema(value)])
    );
  }
  for (const key of ["items", "additionalProperties", "not", "contains"] as const) {
    if (obj[key] && typeof obj[key] === "object") obj[key] = glmSchema(obj[key]);
  }
  for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"] as const) {
    if (Array.isArray(obj[key])) obj[key] = (obj[key] as unknown[]).map(glmSchema);
  }
  return obj;
}

function glmParameters(parameters: unknown): Record<string, unknown> {
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
    return { type: "object", properties: {} };
  }
  return glmSchema(parameters) as Record<string, unknown>;
}

/**
 * 智谱 GLM Chat Completions 子类：为工具参数 JSON Schema 递归补齐 `additionalProperties: false`。
 *
 * @author ding.shichen
 */
export class GlmChatCompletions extends ChatOpenAICompletions {
  override completionWithRetry(
    request: StreamingRequest,
    options?: OpenAIClient.RequestOptions
  ): Promise<AsyncIterable<Chunk>>;
  override completionWithRetry(
    request: NonStreamingRequest,
    options?: OpenAIClient.RequestOptions
  ): Promise<Completion>;
  override completionWithRetry(
    request: StreamingRequest | NonStreamingRequest,
    options?: OpenAIClient.RequestOptions
  ): Promise<AsyncIterable<Chunk> | Completion> {
    if (!Array.isArray(request.tools) || request.tools.length === 0) {
      return super.completionWithRetry(request as never, options);
    }
    const tools = request.tools.map((tool) =>
      tool.type === "function"
        ? {
            ...tool,
            function: {
              ...tool.function,
              parameters: glmParameters(tool.function.parameters)
            }
          }
        : tool
    );
    return super.completionWithRetry({ ...request, tools } as never, options);
  }
}
