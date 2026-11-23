import type {
  AttachmentRef,
  HarnessEventEnvelope,
  JsonRpcResponse,
  RpcMethodName,
  RpcParams,
  RpcResult
} from "@tracking-harness/protocol";

export class HarnessRpcClient {
  private baseUrl: string;
  private rpcId = 1;
  private ws: WebSocket | null = null;
  private subscribedSessionId: string | null = null;
  private lastSeq = 0;
  private eventListener: ((env: HarnessEventEnvelope) => void) | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  setBaseUrl(nextUrl: string): void {
    this.baseUrl = nextUrl.replace(/\/+$/, "");
    this.disconnectWs();
    if (this.subscribedSessionId && this.eventListener) {
      this.subscribe(this.subscribedSessionId, this.lastSeq, this.eventListener);
    }
  }

  async call<M extends RpcMethodName>(
    method: M,
    params?: RpcParams<M>
  ): Promise<RpcResult<M>> {
    const res = await fetch(`${this.baseUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.rpcId++,
        method,
        params: params ?? {}
      })
    });
    if (!res.ok) {
      throw new Error(`RPC HTTP ${res.status}: ${await res.text()}`);
    }
    const json = (await res.json()) as JsonRpcResponse;
    if (json.error) {
      throw new Error(json.error.message);
    }
    return json.result as RpcResult<M>;
  }

  async uploadFile(input: {
    name: string;
    contentBase64: string;
    mimeType?: string;
  }): Promise<AttachmentRef> {
    const res = await fetch(`${this.baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input)
    });
    if (!res.ok) {
      let detail = "";
      try {
        const text = await res.text();
        if (text) {
          try {
            const parsed = JSON.parse(text) as { error?: string; message?: string };
            detail = parsed.message || parsed.error || text;
          } catch {
            detail = text;
          }
        }
      } catch {
        // 忽略错误响应体读取异常，回退到状态码提示
      }
      throw new Error(
        detail ? `Upload failed (${res.status}): ${detail}` : `Upload failed (${res.status})`
      );
    }
    return (await res.json()) as AttachmentRef;
  }

  subscribe(
    sessionId: string,
    afterSeq: number,
    onEvent: (env: HarnessEventEnvelope) => void
  ): () => void {
    this.disconnectWs();
    this.subscribedSessionId = sessionId;
    this.lastSeq = afterSeq;
    this.eventListener = onEvent;

    const connect = () => {
      if (typeof WebSocket === "undefined") return;
      const wsUrl = `${this.baseUrl.replace(/^http/, "ws")}/ws`;
      const socket = new WebSocket(wsUrl);
      this.ws = socket;

      socket.onopen = () => {
        socket.send(
          JSON.stringify({
            type: "subscribe",
            sessionId: this.subscribedSessionId,
            afterSeq: this.lastSeq
          })
        );
      };

      socket.onmessage = (msg) => {
        try {
          const data = JSON.parse(String(msg.data)) as {
            type?: string;
            envelope?: HarnessEventEnvelope;
          };
          if (data.type === "event" && data.envelope) {
            if (data.envelope.seq > this.lastSeq) {
              this.lastSeq = data.envelope.seq;
            }
            this.eventListener?.(data.envelope);
          }
        } catch {
          // 忽略格式错误的消息
        }
      };

      socket.onclose = () => {
        if (this.subscribedSessionId === sessionId && this.ws === socket) {
          this.reconnectTimer = setTimeout(connect, 1500);
        }
      };
    };

    connect();
    return () => {
      if (this.subscribedSessionId === sessionId) {
        this.subscribedSessionId = null;
        this.eventListener = null;
        this.disconnectWs();
      }
    };
  }

  getTerminalWsUrl(sessionId: string): string {
    return `${this.baseUrl.replace(/^http/, "ws")}/ws/terminal/${sessionId}`;
  }

  private disconnectWs(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const target = this.ws;
      this.ws = null;
      target.close();
    }
  }
}
