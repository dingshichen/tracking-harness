import type {
  WebFetchRequest,
  WebSearchRequest,
  WebSearchResultItem,
  WebToolProviderCheckResult,
  WebToolsProviderType
} from "@tracking-harness/protocol";

/**
 * 联网工具适配器运行上下文（由中控网关解密凭据后注入）。
 * @author ding.shichen
 */
export interface WebToolsAdapterExecutionContext {
  baseUrl?: string | null;
  apiKey?: string;
  extraConfig?: Record<string, unknown>;
  timeoutMs: number;
  fetchImpl: typeof fetch;
}

/**
 * 联网工具上游调用异常，区分 HTTP 状态码、错误码与是否允许回退重试。
 * @author ding.shichen
 */
export class WebToolsUpstreamError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly code: string,
    message: string,
    public readonly retryable = false
  ) {
    super(message);
    this.name = "WebToolsUpstreamError";
  }
}

/**
 * 供应商无关的联网搜索与网页抓取适配器接口。
 * 新增第三方联网供应商仅需实现本接口并注册到 WebToolsAdapterRegistry。
 * @author ding.shichen
 */
export interface IWebToolsProviderAdapter {
  readonly type: WebToolsProviderType;
  readonly supportsSearch: boolean;
  readonly supportsFetch: boolean;
  search?(
    input: WebSearchRequest,
    ctx: WebToolsAdapterExecutionContext
  ): Promise<{ results: WebSearchResultItem[]; estimatedCostUsd?: number }>;
  fetch?(
    input: WebFetchRequest,
    ctx: WebToolsAdapterExecutionContext
  ): Promise<{ title: string; content: string; estimatedCostUsd?: number }>;
  checkHealth(ctx: WebToolsAdapterExecutionContext): Promise<WebToolProviderCheckResult>;
}

/**
 * 多供应商联网工具适配器注册表。
 * @author ding.shichen
 */
export class WebToolsAdapterRegistry {
  private readonly adapters = new Map<WebToolsProviderType, IWebToolsProviderAdapter>();

  constructor(initialAdapters: readonly IWebToolsProviderAdapter[] = []) {
    for (const adapter of initialAdapters) {
      this.register(adapter);
    }
  }

  register(adapter: IWebToolsProviderAdapter): void {
    this.adapters.set(adapter.type, adapter);
  }

  get(type: WebToolsProviderType): IWebToolsProviderAdapter | undefined {
    return this.adapters.get(type);
  }

  has(type: WebToolsProviderType): boolean {
    return this.adapters.has(type);
  }

  listTypes(): WebToolsProviderType[] {
    return Array.from(this.adapters.keys());
  }
}
