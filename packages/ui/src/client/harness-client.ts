import {
  resolveEffectiveFileMimeType,
  type AttachmentRef,
  type HarnessEventEnvelope,
  type JsonRpcResponse,
  type RpcMethodName,
  type RpcParams,
  type RpcResult,
  type WsTicketPurpose
} from "@tracking-harness/protocol";

export interface HarnessClientAuthOptions {
  /** 返回当前 Bearer Access Token（仅在连接中控网关时附带）。 */
  getAccessToken?: () => string | null;
  /** 返回当前本地守护进程内部令牌（仅在 Tauri 桌面端拉起的本地守护进程启用鉴权时附带）。 */
  getLocalDaemonToken?: () => string | null | undefined;
  /** 返回当前工作区 ID（兼容旧接口；云端模式已改为按会话空间路由）。 */
  getWorkspaceId?: () => string | null;
  /** 返回当前会话 ID（在连接中控网关时附带 X-Session-Id）。 */
  getSessionId?: () => string | null;
  /** 返回当前窗口/客户端唯一标识（用于单用户多设备控制权协调）。 */
  getClientId?: () => string | null;
  /** 返回当前设备显示名称。 */
  getDeviceLabel?: () => string | null;
  /** 为 WS / Terminal / VNC 申请一次性短时票据。 */
  requestWsTicket?: (
    purpose: WsTicketPurpose,
    workspaceId?: string | null,
    options?: { sessionId?: string; terminalId?: string }
  ) => Promise<string | null>;
  /** 发出请求或建立订阅前，如有临期 Access Token 则先行静默续期。 */
  ensureFreshAccessToken?: () => Promise<boolean>;
  /** 当收到 401 时尝试刷新 Access Token；成功返回 true 以重试请求。 */
  onUnauthorized?: () => Promise<boolean>;
  /** 返回最近一次刷新是否因 401/403 被中控明确拒绝（用于中止无意义的 401 死循环重试）。 */
  isAuthRejected?: () => boolean;
}

const TRANSIENT_RPC_HTTP_STATUSES = new Set([502, 503, 504]);

/** 服务端闲置/手动停止云端会话空间时发送的专用 WebSocket 关闭码，客户端应静默待机而非自动重连复活容器。 */
export const WS_CLOSE_CODE_SPACE_IDLE_STOPPED = 4408;

const SUBSCRIPTION_WAKE_RPC_METHODS = new Set<string>([
  "session.send",
  "session.editAndResend",
  "session.regenerate",
  "session.steer",
  "session.abort",
  "session.rewind",
  "session.compact",
  "session.sideChat",
  "session.updateMode",
  "session.takeoverControl",
  "session.resumeApproval",
  "session.resumeClarification",
  "session.resumeTakeover",
  "workspace.readFile",
  "workspace.previewFile",
  "workspace.writeFile",
  "backgroundTask.stop",
  "backgroundTask.stopAll"
]);

export interface SubscribeSessionOptions {
  /** 初始即以休眠待机态挂起（不发起 WS/SSE 连接），等待后续主动交互再从断点恢复。 */
  startDormant?: boolean;
  /** 订阅休眠状态变化回调（true 表示进入休眠待机，false 表示已恢复实时连接）。 */
  onDormantChange?: (dormant: boolean) => void;
}
const READONLY_RETRYABLE_RPC_PREFIXES = [
  "session.list",
  "session.get",
  "session.getSummary",
  "session.search",
  "sessionGroup.list",
  "bot.list",
  "bot.get",
  "settings.get",
  "environment.info",
  "workspace.env",
  "workspace.tree",
  "workspace.readFile",
  "workspace.contextPreview",
  "workspace.storageStats",
  "skills.list",
  "memories.list",
  "memory.list",
  "preset.list",
  "mcp.list",
  "mcp.listTools",
  "mcp.listCapabilities",
  "plugin.list",
  "plugins.list",
  "terminal.list",
  "routine.list",
  "trace.listRuns",
  "trace.stats",
  "backgroundTask.list",
  "backgroundTask.readOutput"
];

function isReadonlyRetryableRpcMethod(method: string): boolean {
  return READONLY_RETRYABLE_RPC_PREFIXES.includes(method);
}

function waitRetryMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });
}

export class HarnessRpcClient {
  private baseUrl: string;
  private rpcId = 1;
  private ws: WebSocket | null = null;
  private sseAbortController: AbortController | null = null;
  private subscribedSessionId: string | null = null;
  private lastSeq = 0;
  private eventListener: ((env: HarnessEventEnvelope) => void) | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private subscriptionDormant = false;
  private subscriptionAuthPaused = false;
  private resumeSubscriptionFn: (() => void) | null = null;
  private reconnectSubscriptionFn: (() => void) | null = null;
  private dormantChangeListener: ((dormant: boolean) => void) | null = null;
  private authOptions: HarnessClientAuthOptions;

  constructor(baseUrl: string, authOptions: HarnessClientAuthOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.authOptions = authOptions;
  }

  setAuthOptions(next: HarnessClientAuthOptions): void {
    this.authOptions = next;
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

  private buildHeaders(
    baseHeaders: Record<string, string> = {},
    explicitSessionId?: string | null
  ): Record<string, string> {
    const headers: Record<string, string> = { ...baseHeaders };
    const token = this.authOptions.getAccessToken?.();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const localToken = this.authOptions.getLocalDaemonToken?.()?.trim();
    if (localToken) {
      headers["X-Harness-Internal-Token"] = localToken;
    }
    const workspaceId = this.authOptions.getWorkspaceId?.();
    if (workspaceId) {
      headers["X-Workspace-Id"] = workspaceId;
    }
    const sessionId = explicitSessionId?.trim() || this.authOptions.getSessionId?.()?.trim();
    if (sessionId) {
      headers["X-Session-Id"] = sessionId;
    }
    const clientId = this.authOptions.getClientId?.()?.trim();
    if (clientId) {
      headers["X-Harness-Client-Id"] = clientId;
    }
    const deviceLabel = this.authOptions.getDeviceLabel?.()?.trim();
    if (deviceLabel) {
      headers["X-Harness-Device-Label"] = encodeURIComponent(deviceLabel);
    }
    return headers;
  }

  async call<M extends RpcMethodName>(
    method: M,
    params?: RpcParams<M>,
    allowRefreshRetry = true,
    explicitSessionId?: string
  ): Promise<RpcResult<M>> {
    if (allowRefreshRetry && this.authOptions.ensureFreshAccessToken) {
      await this.authOptions.ensureFreshAccessToken().catch(() => false);
    }
    const paramSessionId =
      explicitSessionId?.trim() ||
      (params &&
      typeof params === "object" &&
      "sessionId" in params &&
      typeof (params as { sessionId?: unknown }).sessionId === "string"
        ? (params as { sessionId: string }).sessionId
        : undefined);
    const retryDelays = [300, 700, 1400];
    const canRetryNetwork = isReadonlyRetryableRpcMethod(method);
    const bodyPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: this.rpcId++,
      method,
      params: params ?? {}
    });

    let res!: Response;
    for (let attempt = 0; ; attempt += 1) {
      res = await fetch(`${this.baseUrl}/rpc`, {
        method: "POST",
        headers: this.buildHeaders({ "Content-Type": "application/json" }, paramSessionId),
        body: bodyPayload
      });
      const retryableStatus =
        res.status === 503 || (canRetryNetwork && TRANSIENT_RPC_HTTP_STATUSES.has(res.status));
      if (!retryableStatus || attempt >= retryDelays.length) {
        break;
      }
      await res.body?.cancel?.().catch(() => {});
      await waitRetryMs(retryDelays[attempt]!);
    }

    if (res.status === 401 && allowRefreshRetry && this.authOptions.onUnauthorized) {
      const refreshed = await this.authOptions.onUnauthorized();
      if (refreshed) {
        return this.call(method, params, false, explicitSessionId);
      }
    }
    if (!res.ok) {
      const rawText = await res.text();
      let parsedMsg: string | null = null;
      let parsedCode: string | undefined;
      try {
        const parsed = JSON.parse(rawText) as {
          error?: unknown;
          message?: unknown;
          code?: unknown;
        };
        if (typeof parsed.code === "string") {
          parsedCode = parsed.code;
        }
        if (typeof parsed.error === "string" && parsed.error.trim()) {
          parsedMsg = parsed.error.trim();
        } else if (
          parsed.error &&
          typeof parsed.error === "object" &&
          typeof (parsed.error as { message?: unknown }).message === "string" &&
          (parsed.error as { message: string }).message.trim()
        ) {
          parsedMsg = (parsed.error as { message: string }).message.trim();
        } else if (typeof parsed.message === "string" && parsed.message.trim()) {
          parsedMsg = parsed.message.trim();
        }
      } catch {
        // 非 JSON 错误体保留原始 HTTP 提示
      }
      const err = new Error(parsedMsg || `RPC HTTP ${res.status}: ${rawText}`) as Error & {
        status?: number;
        code?: string;
      };
      err.status = res.status;
      if (parsedCode) {
        err.code = parsedCode;
      }
      throw err;
    }
    const json = (await res.json()) as JsonRpcResponse;
    if (json.error) {
      const err = new Error(json.error.message) as Error & {
        rpcCode?: number;
        code?: string;
        status?: number;
      };
      err.rpcCode = json.error.code;
      const errData =
        json.error.data && typeof json.error.data === "object"
          ? (json.error.data as { code?: unknown; status?: unknown })
          : undefined;
      if (typeof errData?.code === "string") {
        err.code = errData.code;
      }
      if (typeof errData?.status === "number") {
        err.status = errData.status;
      }
      throw err;
    }
    if (this.subscriptionDormant) {
      const explicitWakeParam =
        Boolean(params && typeof params === "object" && (params as { wake?: unknown }).wake === true);
      const isRunningGetResult =
        method === "session.get" &&
        Boolean(
          json.result &&
            typeof json.result === "object" &&
            (json.result as { spaceStatus?: unknown }).spaceStatus === "running"
        );
      const shouldResume =
        SUBSCRIPTION_WAKE_RPC_METHODS.has(method) ||
        (method === "session.get" && (explicitWakeParam || isRunningGetResult)) ||
        (method === "workspace.tree" && explicitWakeParam);
      if (shouldResume) {
        const targetSessionId = paramSessionId ?? this.authOptions.getSessionId?.()?.trim();
        if (!targetSessionId || targetSessionId === this.subscribedSessionId) {
          this.resumeDormantSubscription(targetSessionId);
        }
      }
    }
    return json.result as RpcResult<M>;
  }

  /**
   * 返回当前会话事件流是否因空间闲置停机处于静默待机态。
   * @author ding.shichen
   */
  isSubscriptionDormant(): boolean {
    return this.subscriptionDormant;
  }

  /**
   * 当用户重新与已休眠的会话交互时，从断点 lastSeq 恢复事件流订阅。
   * @author ding.shichen
   */
  resumeDormantSubscription(sessionId?: string): boolean {
    if (!this.subscriptionDormant || !this.resumeSubscriptionFn) {
      return false;
    }
    if (sessionId && this.subscribedSessionId && sessionId !== this.subscribedSessionId) {
      return false;
    }
    this.resumeSubscriptionFn();
    return true;
  }

  /**
   * 在会话令牌续期恢复或页面重回前台后，主动恢复已因鉴权暂停或断线的事件流订阅（保持原 lastSeq）。
   * @author ding.shichen
   */
  reconnectActiveSubscription(sessionId?: string): boolean {
    if (!this.subscribedSessionId || !this.reconnectSubscriptionFn) {
      return false;
    }
    if (this.subscriptionDormant) {
      return false;
    }
    if (sessionId && sessionId !== this.subscribedSessionId) {
      return false;
    }
    const needsReconnect =
      this.subscriptionAuthPaused ||
      (this.ws === null && this.sseAbortController === null);
    if (!needsReconnect) {
      return false;
    }
    this.reconnectSubscriptionFn();
    return true;
  }

  /**
   * 通过 keepalive POST 尽力发送单向 JSON-RPC（用于页面卸载或刷新时清理临时会话）。
   * @author ding.shichen
   */
  sendKeepaliveRpc<M extends RpcMethodName>(method: M, params?: RpcParams<M>): void {
    try {
      void fetch(`${this.baseUrl}/rpc`, {
        method: "POST",
        keepalive: true,
        headers: this.buildHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: this.rpcId++,
          method,
          params: params ?? {}
        })
      }).catch(() => {});
    } catch {
      // 忽略卸载阶段同步抛出异常
    }
  }

  async uploadFile(
    input: {
      name: string;
      contentBase64: string;
      mimeType?: string;
      sessionId?: string;
    },
    allowRefreshRetry = true
  ): Promise<AttachmentRef> {
    if (allowRefreshRetry && this.authOptions.ensureFreshAccessToken) {
      await this.authOptions.ensureFreshAccessToken().catch(() => false);
    }
    const res = await fetch(`${this.baseUrl}/upload`, {
      method: "POST",
      headers: this.buildHeaders({ "Content-Type": "application/json" }, input.sessionId),
      body: JSON.stringify(input)
    });
    if (res.status === 401 && allowRefreshRetry && this.authOptions.onUnauthorized) {
      const refreshed = await this.authOptions.onUnauthorized();
      if (refreshed) {
        return this.uploadFile(input, false);
      }
    }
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
        detail ? `文件上传失败 (${res.status})：${detail}` : `文件上传失败 (${res.status})`
      );
    }
    const uploaded = (await res.json()) as AttachmentRef;
    if (this.subscriptionDormant) {
      const targetSessionId = input.sessionId?.trim() || this.authOptions.getSessionId?.()?.trim();
      if (!targetSessionId || targetSessionId === this.subscribedSessionId) {
        this.resumeDormantSubscription(targetSessionId);
      }
    }
    return uploaded;
  }

  /**
   * 以 Base64 形式读取工作区或会话隔离路径文件的原始字节，供附件上传流程复用。
   * @author ding.shichen
   */
  async readWorkspaceFileBinary(input: {
    path: string;
    sessionId?: string;
  }): Promise<{
    path: string;
    name: string;
    contentBase64: string;
    mimeType?: string;
    sizeBytes?: number;
  }> {
    const trimmedPath = input.path.trim();
    if (!trimmedPath) {
      throw new Error("文件路径无效，无法读取。");
    }
    const res = await this.call("workspace.readFile", {
      path: trimmedPath,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      encoding: "base64"
    });
    if (typeof res.contentBase64 !== "string") {
      throw new Error("无法读取该工作区文件的原始内容。");
    }
    const resolvedPath = res.path || trimmedPath;
    const baseName =
      resolvedPath.split(/[\\/]/).filter(Boolean).pop() ||
      trimmedPath.split(/[\\/]/).filter(Boolean).pop() ||
      "attachment";
    const resolvedMimeType = res.mimeType
      ? resolveEffectiveFileMimeType(baseName, res.mimeType)
      : undefined;
    return {
      path: resolvedPath,
      name: baseName,
      contentBase64: res.contentBase64,
      ...(resolvedMimeType ? { mimeType: resolvedMimeType } : {}),
      ...(typeof res.sizeBytes === "number" ? { sizeBytes: res.sizeBytes } : {})
    };
  }

  /**
   * 读取工作区文件原始字节并上传为当前会话（或默认工作区）的附件引用。
   * @author ding.shichen
   */
  async uploadWorkspaceFile(input: {
    path: string;
    name?: string;
    sessionId?: string;
  }): Promise<AttachmentRef> {
    const binary = await this.readWorkspaceFileBinary({
      path: input.path,
      sessionId: input.sessionId
    });
    return this.uploadFile({
      name: input.name?.trim() || binary.name,
      contentBase64: binary.contentBase64,
      ...(binary.mimeType ? { mimeType: binary.mimeType } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {})
    });
  }

  subscribe(
    sessionId: string,
    afterSeq: number,
    onEvent: (env: HarnessEventEnvelope) => void,
    options?: SubscribeSessionOptions
  ): () => void {
    this.disconnectWs();
    this.subscribedSessionId = sessionId;
    this.lastSeq = afterSeq;
    this.eventListener = onEvent;
    this.dormantChangeListener = options?.onDormantChange ?? null;
    this.subscriptionDormant = Boolean(options?.startDormant);
    this.subscriptionAuthPaused = false;
    let disposed = false;
    let consecutiveWsFailures = 0;

    const setDormant = (next: boolean) => {
      const changed = this.subscriptionDormant !== next;
      this.subscriptionDormant = next;
      if (changed) {
        this.dormantChangeListener?.(next);
      }
    };

    const deliverEnvelope = (envelope: HarnessEventEnvelope) => {
      if (envelope.seq > this.lastSeq) {
        this.lastSeq = envelope.seq;
      }
      this.eventListener?.(envelope);
    };

    const connectSseFallback = async (allowRefreshRetry = true) => {
      if (disposed || this.subscribedSessionId !== sessionId || typeof fetch !== "function") {
        return;
      }
      this.sseAbortController?.abort();
      const controller = new AbortController();
      this.sseAbortController = controller;
      let skipReconnect = false;
      try {
        if (allowRefreshRetry && this.authOptions.ensureFreshAccessToken) {
          await this.authOptions.ensureFreshAccessToken().catch(() => false);
          if (disposed || this.subscribedSessionId !== sessionId) return;
        }
        const res = await fetch(
          `${this.baseUrl}/events/${encodeURIComponent(sessionId)}?afterSeq=${this.lastSeq}`,
          {
            method: "GET",
            headers: this.buildHeaders({ Accept: "text/event-stream" }, sessionId),
            signal: controller.signal
          }
        );
        if (res.status === 401 && allowRefreshRetry && this.authOptions.onUnauthorized) {
          const refreshed = await this.authOptions.onUnauthorized();
          if (disposed || this.subscribedSessionId !== sessionId) return;
          if (refreshed) {
            skipReconnect = true;
            await connectSseFallback(false);
            return;
          }
          if (this.authOptions.isAuthRejected?.()) {
            this.subscriptionAuthPaused = true;
            skipReconnect = true;
            return;
          }
        }
        if ((res.status === 401 || res.status === 403) && this.authOptions.isAuthRejected?.()) {
          this.subscriptionAuthPaused = true;
          skipReconnect = true;
          return;
        }
        if (!res.ok || !res.body) {
          throw new Error(`SSE HTTP ${res.status}`);
        }
        this.subscriptionAuthPaused = false;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!disposed && this.subscribedSessionId === sessionId) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundaryIdx = buffer.indexOf("\n\n");
          while (boundaryIdx >= 0) {
            const rawEvent = buffer.slice(0, boundaryIdx);
            buffer = buffer.slice(boundaryIdx + 2);
            boundaryIdx = buffer.indexOf("\n\n");
            const eventLines = rawEvent
              .split(/\r?\n/)
              .filter((line) => line.startsWith("event:"))
              .map((line) => line.slice(6).trim());
            if (eventLines.includes("space_idle")) {
              setDormant(true);
              controller.abort();
              return;
            }
            const dataLines = rawEvent
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trim());
            if (dataLines.length === 0) continue;
            try {
              const parsed = JSON.parse(dataLines.join("\n")) as HarnessEventEnvelope;
              if (parsed && typeof parsed.seq === "number" && parsed.event) {
                deliverEnvelope(parsed);
              }
            } catch {
              // 忽略心跳或非事件数据帧
            }
          }
        }
      } catch {
        // 连接断开或被代理阻断时延迟重试
      } finally {
        if (this.sseAbortController === controller) {
          this.sseAbortController = null;
        }
        if (
          !disposed &&
          !skipReconnect &&
          !this.subscriptionDormant &&
          !this.subscriptionAuthPaused &&
          this.subscribedSessionId === sessionId &&
          !controller.signal.aborted
        ) {
          this.reconnectTimer = setTimeout(() => void connect(), 1500);
        }
      }
    };

    const connect = async () => {
      if (disposed || this.subscribedSessionId !== sessionId) return;
      if (typeof WebSocket === "undefined") {
        void connectSseFallback();
        return;
      }
      let wsUrl = `${this.baseUrl.replace(/^http/, "ws")}/ws`;
      const workspaceId = this.authOptions.getWorkspaceId?.();
      if (this.authOptions.requestWsTicket) {
        try {
          const ticket = await this.authOptions.requestWsTicket("ws", workspaceId ?? undefined, {
            sessionId
          });
          if (disposed) return;
          if (ticket) {
            wsUrl = `${wsUrl}?ticket=${encodeURIComponent(ticket)}`;
          }
        } catch (err) {
          const status = (err as { status?: number } | null)?.status;
          const code = (err as { code?: string } | null)?.code;
          const msg = err instanceof Error ? err.message : String(err);
          if (status === 404 || code === "SESSION_NOT_FOUND" || msg.includes("SESSION_NOT_FOUND")) {
            disposed = true;
            return;
          }
          if ((status === 401 || status === 403) && this.authOptions.isAuthRejected?.()) {
            this.subscriptionAuthPaused = true;
            return;
          }
          consecutiveWsFailures += 1;
          if (!disposed && this.subscribedSessionId === sessionId) {
            if (consecutiveWsFailures >= 2) {
              void connectSseFallback();
            } else {
              this.reconnectTimer = setTimeout(() => void connect(), 2000);
            }
          }
          return;
        }
      } else {
        const localTicket = await this.requestLocalWsTicket();
        if (disposed) return;
        if (localTicket) {
          wsUrl = `${wsUrl}?ticket=${encodeURIComponent(localTicket)}`;
        }
      }

      if (disposed || this.subscribedSessionId !== sessionId) return;
      const socket = new WebSocket(wsUrl);
      this.ws = socket;
      let socketActivated = false;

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
          if (data.type === "subscribed") {
            socketActivated = true;
            consecutiveWsFailures = 0;
            return;
          }
          if (data.type === "event" && data.envelope) {
            socketActivated = true;
            consecutiveWsFailures = 0;
            deliverEnvelope(data.envelope);
          }
        } catch {
          // 忽略格式错误的消息
        }
      };

      socket.onclose = (ev) => {
        if (ev.code === 4404) {
          disposed = true;
          this.subscriptionDormant = false;
          this.resumeSubscriptionFn = null;
          return;
        }
        // 4408 表示会话空间已因闲置或运维操作停机：静默进入待机态，严禁自动重连复活容器
        if (ev.code === WS_CLOSE_CODE_SPACE_IDLE_STOPPED) {
          if (this.ws === socket) {
            this.ws = null;
          }
          setDormant(true);
          return;
        }
        // 1012 (Service Restart) 表示服务端正在平滑切换槽位，不计入失败次数并带微抖动快速续连
        const isServiceRestart = ev.code === 1012;
        if (!socketActivated && !isServiceRestart) {
          consecutiveWsFailures += 1;
        }
        if (
          !disposed &&
          !this.subscriptionDormant &&
          this.subscribedSessionId === sessionId &&
          this.ws === socket
        ) {
          if (isServiceRestart) {
            const jitterMs = 300 + Math.floor(Math.random() * 600);
            this.reconnectTimer = setTimeout(() => void connect(), jitterMs);
          } else if (consecutiveWsFailures >= 2) {
            this.ws = null;
            void connectSseFallback();
          } else {
            this.reconnectTimer = setTimeout(() => void connect(), 1500);
          }
        }
      };
    };

    this.resumeSubscriptionFn = () => {
      if (disposed || this.subscribedSessionId !== sessionId) return;
      setDormant(false);
      this.subscriptionAuthPaused = false;
      consecutiveWsFailures = 0;
      void connect();
    };

    this.reconnectSubscriptionFn = () => {
      if (disposed || this.subscribedSessionId !== sessionId || this.subscriptionDormant) return;
      this.subscriptionAuthPaused = false;
      consecutiveWsFailures = 0;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      void connect();
    };

    if (!options?.startDormant) {
      void connect();
    }
    return () => {
      disposed = true;
      if (this.subscribedSessionId === sessionId) {
        this.subscribedSessionId = null;
        this.eventListener = null;
        this.dormantChangeListener = null;
        this.subscriptionDormant = false;
        this.subscriptionAuthPaused = false;
        this.resumeSubscriptionFn = null;
        this.reconnectSubscriptionFn = null;
        this.disconnectWs();
      }
    };
  }

  getTerminalWsUrl(sessionId: string, terminalId?: string): string {
    const base = `${this.baseUrl.replace(/^http/, "ws")}/ws/terminal/${encodeURIComponent(sessionId)}`;
    return terminalId ? `${base}/${encodeURIComponent(terminalId)}` : base;
  }

  private async requestLocalWsTicket(): Promise<string | null> {
    const localToken = this.authOptions.getLocalDaemonToken?.()?.trim();
    if (!localToken) return null;
    try {
      const res = await fetch(`${this.baseUrl}/internal/ws-ticket`, {
        method: "POST",
        headers: { "X-Harness-Internal-Token": localToken }
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { ticket?: string };
      return typeof data.ticket === "string" && data.ticket.trim() ? data.ticket.trim() : null;
    } catch {
      return null;
    }
  }

  async resolveTerminalWsUrl(sessionId: string, terminalId?: string): Promise<string> {
    const base = this.getTerminalWsUrl(sessionId, terminalId);
    const workspaceId = this.authOptions.getWorkspaceId?.();
    if (this.authOptions.requestWsTicket) {
      const ticket = await this.authOptions.requestWsTicket("terminal", workspaceId ?? undefined, {
        sessionId,
        terminalId
      });
      if (ticket) {
        return `${base}?ticket=${encodeURIComponent(ticket)}`;
      }
    } else {
      const localTicket = await this.requestLocalWsTicket();
      if (localTicket) {
        return `${base}?ticket=${encodeURIComponent(localTicket)}`;
      }
    }
    return base;
  }

  private disconnectWs(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sseAbortController) {
      this.sseAbortController.abort();
      this.sseAbortController = null;
    }
    if (this.ws) {
      const target = this.ws;
      this.ws = null;
      target.close();
    }
  }
}
