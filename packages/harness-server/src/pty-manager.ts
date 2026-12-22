import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  TerminalIdSchema,
  type IHarnessDriver,
  type PtyHandle,
  type TerminalSessionSummary
} from "@tracking-harness/protocol";

const MAX_PTY_BUFFER_CHARS = 65_536;
const DEFAULT_MAX_PTYS_PER_SESSION = 8;
const DEFAULT_MAX_TOTAL_PTYS = 32;
const DEFAULT_DETACHED_IDLE_TTL_MS = 30 * 60 * 1000;

export interface PtyManagerOptions {
  driver: IHarnessDriver;
  /** 单个会话允许同时存活的最大 PTY 数量（默认 8）。 */
  maxPtysPerSession?: number;
  /** 整个守护进程/沙箱允许同时存活的最大 PTY 总数（默认 32）。 */
  maxTotalPtys?: number;
  /** 命名 PTY 断连（无 WebSocket 挂载）后的后台空闲回收时间毫秒值（默认 30 分钟；<= 0 表示禁用）。 */
  detachedIdleTtlMs?: number;
}

/**
 * WebSocket 连接最小抽象接口（兼容 @fastify/websocket 与 ws 实例）。
 * @author ding.shichen
 */
export interface TerminalSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (raw: unknown) => void): unknown;
  on(event: "close", listener: () => void): unknown;
}

interface ManagedPtyEntry {
  terminalId: string;
  sessionId: string;
  title: string;
  cwd: string;
  cols?: number;
  rows?: number;
  createdAt: string;
  pty: PtyHandle;
  alive: boolean;
  buffer: string;
  activeSocket: TerminalSocketLike | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  unsubData: () => void;
  unsubExit: () => void;
}

interface PendingSpawnRecord {
  sessionId: string;
  terminalId: string;
  cancelled: boolean;
  promise: Promise<ManagedPtyEntry>;
}

interface EphemeralPtyRecord {
  sessionId: string;
  pty: PtyHandle;
  socket: TerminalSocketLike;
  dispose: () => void;
}

interface PendingEphemeralSpawnRecord {
  sessionId: string;
  cancelled: boolean;
}

export interface EnsurePtyOptions {
  sessionId: string;
  terminalId?: string;
  title?: string;
  cwd?: string;
  cols?: number;
  rows?: number;
}

function toSummary(entry: ManagedPtyEntry): TerminalSessionSummary {
  return {
    terminalId: entry.terminalId,
    sessionId: entry.sessionId,
    title: entry.title,
    cwd: entry.cwd,
    ...(entry.cols ? { cols: entry.cols } : {}),
    ...(entry.rows ? { rows: entry.rows } : {}),
    alive: entry.alive,
    createdAt: entry.createdAt
  };
}

function nextDefaultTitle(sessionMap: Map<string, ManagedPtyEntry> | undefined): string {
  if (!sessionMap || sessionMap.size === 0) return "终端 1";
  const usedNumbers = new Set<number>();
  for (const entry of sessionMap.values()) {
    const match = /^(?:终端|Terminal)\s+(\d+)$/i.exec(entry.title.trim());
    if (match) {
      usedNumbers.add(Number(match[1]));
    }
  }
  let idx = 1;
  while (usedNumbers.has(idx)) {
    idx += 1;
  }
  return `终端 ${idx}`;
}

function normalizeRawMessage(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) {
    return Buffer.concat(raw.map((item) => (Buffer.isBuffer(item) ? item : Buffer.from(String(item))))).toString("utf8");
  }
  if (raw instanceof ArrayBuffer) {
    return Buffer.from(raw).toString("utf8");
  }
  return String(raw ?? "");
}

function dispatchTerminalMessage(
  raw: unknown,
  handlers: {
    onResize: (cols: number, rows: number) => void;
    onInput: (data: string) => void;
    onClear?: () => void;
    onClose?: () => void;
  }
): void {
  const text = normalizeRawMessage(raw);
  try {
    const parsed = JSON.parse(text) as {
      type?: string;
      data?: string;
      cols?: number;
      rows?: number;
    };
    if (parsed.type === "resize" && parsed.cols && parsed.rows) {
      handlers.onResize(parsed.cols, parsed.rows);
      return;
    }
    if (parsed.type === "input" && typeof parsed.data === "string") {
      handlers.onInput(parsed.data);
      return;
    }
    if (parsed.type === "clear" && handlers.onClear) {
      handlers.onClear();
      return;
    }
    if ((parsed.type === "close" || parsed.type === "kill") && handlers.onClose) {
      handlers.onClose();
      return;
    }
  } catch {
    // 普通终端输入
  }
  handlers.onInput(text);
}

/**
 * 校验 `terminalId` 是否为合法安全的路径/标识片段。
 * @author ding.shichen
 */
export function parseSafeTerminalId(terminalId: unknown): string | null {
  const parsed = TerminalIdSchema.safeParse(terminalId);
  return parsed.success ? parsed.data : null;
}

/**
 * 多会话、多终端 PTY 生命周期管理器。
 * 支持按 `(sessionId, terminalId)` 创建、复用、输出缓冲保留、重命名与显式销毁，
 * 并保持对旧无参 `/ws/terminal/:sessionId` 路径的向后兼容。
 *
 * @author ding.shichen
 */
export class PtyManager {
  private readonly driver: IHarnessDriver;
  private readonly maxPtysPerSession: number;
  private readonly maxTotalPtys: number;
  private readonly detachedIdleTtlMs: number;
  private readonly sessions = new Map<string, Map<string, ManagedPtyEntry>>();
  private readonly pendingSpawns = new Map<string, PendingSpawnRecord>();
  private readonly ephemeralPtys = new Set<EphemeralPtyRecord>();
  private readonly pendingEphemeralSpawns = new Set<PendingEphemeralSpawnRecord>();
  private lastActivityAtMs: number | null = null;

  constructor(options: PtyManagerOptions) {
    this.driver = options.driver;
    this.maxPtysPerSession = Math.max(
      1,
      Math.floor(options.maxPtysPerSession ?? DEFAULT_MAX_PTYS_PER_SESSION)
    );
    this.maxTotalPtys = Math.max(
      this.maxPtysPerSession,
      Math.floor(options.maxTotalPtys ?? DEFAULT_MAX_TOTAL_PTYS)
    );
    this.detachedIdleTtlMs =
      options.detachedIdleTtlMs !== undefined
        ? Math.max(0, Math.floor(options.detachedIdleTtlMs))
        : DEFAULT_DETACHED_IDLE_TTL_MS;
  }

  private clearIdleTimer(entry: ManagedPtyEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private scheduleIdleReap(entry: ManagedPtyEntry): void {
    this.clearIdleTimer(entry);
    if (!entry.alive || entry.activeSocket !== null || this.detachedIdleTtlMs <= 0) {
      return;
    }
    const timer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.alive && entry.activeSocket === null) {
        this.close(entry.sessionId, entry.terminalId);
      }
    }, this.detachedIdleTtlMs);
    timer.unref?.();
    entry.idleTimer = timer;
  }

  private getSessionPtyCount(sessionId: string): number {
    let count = 0;
    const map = this.sessions.get(sessionId);
    if (map) {
      for (const entry of map.values()) {
        if (entry.alive) count += 1;
      }
    }
    for (const pending of this.pendingSpawns.values()) {
      if (!pending.cancelled && pending.sessionId === sessionId) count += 1;
    }
    for (const eph of this.ephemeralPtys) {
      if (eph.sessionId === sessionId) count += 1;
    }
    for (const pending of this.pendingEphemeralSpawns) {
      if (!pending.cancelled && pending.sessionId === sessionId) count += 1;
    }
    return count;
  }

  private getTotalPtyCount(): number {
    let count = this.ephemeralPtys.size;
    for (const map of this.sessions.values()) {
      for (const entry of map.values()) {
        if (entry.alive) count += 1;
      }
    }
    for (const pending of this.pendingSpawns.values()) {
      if (!pending.cancelled) count += 1;
    }
    for (const pending of this.pendingEphemeralSpawns) {
      if (!pending.cancelled) count += 1;
    }
    return count;
  }

  private assertWithinPtyLimits(sessionId: string): void {
    if (this.getSessionPtyCount(sessionId) >= this.maxPtysPerSession) {
      throw new Error(
        `当前会话终端数量已达上限（最多 ${this.maxPtysPerSession} 个），请先关闭不再使用的终端。`
      );
    }
    if (this.getTotalPtyCount() >= this.maxTotalPtys) {
      throw new Error(
        `全局终端数量已达上限（最多 ${this.maxTotalPtys} 个），请先关闭不再使用的终端。`
      );
    }
  }

  private touchActivity(): void {
    this.lastActivityAtMs = Date.now();
  }

  /**
   * 返回最近一次终端 I/O（创建、输入、输出、尺寸变更）时间戳毫秒值，供闲置回收判断。
   * @author ding.shichen
   */
  getLastActivityAtMs(): number | null {
    return this.lastActivityAtMs;
  }

  /**
   * 返回当前实际挂载了前端 WebSocket 的活跃终端数量。
   * @author ding.shichen
   */
  getAttachedSocketCount(): number {
    let count = this.ephemeralPtys.size;
    for (const map of this.sessions.values()) {
      for (const entry of map.values()) {
        if (entry.alive && entry.activeSocket && entry.activeSocket.readyState === 1) {
          count += 1;
        }
      }
    }
    return count;
  }

  private async resolveCwd(sessionId: string, overrideCwd?: string): Promise<string> {
    const session = await this.driver.persistence.sessions.get(sessionId).catch(() => null);
    const baseRoot = path.resolve(session?.workspaceRoot ?? this.driver.fs.getRootPath());
    const trimmed = overrideCwd?.trim();
    if (!trimmed) return baseRoot;

    // 强制校验终端工作目录不得脱离目标会话工作区根目录（含符号链接 realpath 边界校验）(@author ding.shichen)
    const isWin = process.platform === "win32";
    const candidate = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(baseRoot, trimmed);
    const isInside = (rootDir: string, targetDir: string): boolean => {
      const r = isWin ? rootDir.toLowerCase() : rootDir;
      const t = isWin ? targetDir.toLowerCase() : targetDir;
      const prefix = r.endsWith(path.sep) ? r : `${r}${path.sep}`;
      return t === r || t.startsWith(prefix);
    };
    if (!isInside(baseRoot, candidate)) {
      throw new Error(`终端工作目录越界，禁止脱离会话工作区根目录：${overrideCwd}`);
    }
    const realRoot = await fs.realpath(baseRoot).catch(() => baseRoot);
    const realCand = await fs.realpath(candidate).catch(() => null);
    if (!realCand || !isInside(realRoot, realCand)) {
      throw new Error(`终端工作目录不存在或越界，禁止脱离会话工作区根目录：${overrideCwd}`);
    }
    const st = await fs.stat(realCand).catch(() => null);
    if (!st?.isDirectory()) {
      throw new Error(`终端工作目录不是有效目录：${overrideCwd}`);
    }
    return realCand;
  }

  private getSessionMap(sessionId: string, createIfMissing = false): Map<string, ManagedPtyEntry> | undefined {
    let map = this.sessions.get(sessionId);
    if (!map && createIfMissing) {
      map = new Map<string, ManagedPtyEntry>();
      this.sessions.set(sessionId, map);
    }
    return map;
  }

  list(sessionId: string): TerminalSessionSummary[] {
    const map = this.sessions.get(sessionId);
    if (!map) return [];
    return Array.from(map.values())
      .filter((entry) => entry.alive)
      .map(toSummary);
  }

  /**
   * 统计当前守护进程中全部存活的受管及临时 PTY 终端数量，供平滑升级忙碌判定使用。
   * @author ding.shichen
   */
  getActiveCount(): number {
    let count = this.ephemeralPtys.size;
    for (const map of this.sessions.values()) {
      for (const entry of map.values()) {
        if (entry.alive) {
          count += 1;
        }
      }
    }
    return count;
  }

  async createOrReuse(options: EnsurePtyOptions): Promise<TerminalSessionSummary> {
    const entry = await this.ensureEntry(options);
    return toSummary(entry);
  }

  private async ensureEntry(options: EnsurePtyOptions): Promise<ManagedPtyEntry> {
    if (!this.driver.shell.spawnPty) {
      throw new Error("当前运行驱动不支持交互式终端。");
    }
    const terminalId = options.terminalId
      ? parseSafeTerminalId(options.terminalId)
      : `term_${crypto.randomUUID().slice(0, 8)}`;
    if (!terminalId) {
      throw new Error("Invalid terminalId");
    }

    const existingMap = this.getSessionMap(options.sessionId);
    const existing = existingMap?.get(terminalId);
    if (existing && existing.alive) {
      if (options.cols && options.rows) {
        existing.cols = options.cols;
        existing.rows = options.rows;
        existing.pty.resize(options.cols, options.rows);
      }
      return existing;
    }

    const inflightKey = `${options.sessionId}\0${terminalId}`;
    const inflight = this.pendingSpawns.get(inflightKey);
    if (inflight && !inflight.cancelled) {
      const reused = await inflight.promise;
      if (options.cols && options.rows && reused.alive) {
        reused.cols = options.cols;
        reused.rows = options.rows;
        reused.pty.resize(options.cols, options.rows);
      }
      return reused;
    }

    this.assertWithinPtyLimits(options.sessionId);

    const pendingRecord: PendingSpawnRecord = {
      sessionId: options.sessionId,
      terminalId,
      cancelled: false,
      promise: null as unknown as Promise<ManagedPtyEntry>
    };

    const spawnPromise = (async () => {
      const cwd = await this.resolveCwd(options.sessionId, options.cwd);
      if (pendingRecord.cancelled) {
        throw new Error("终端创建已取消。");
      }
      const pty = await this.driver.shell.spawnPty!({
        cwd,
        cols: options.cols,
        rows: options.rows
      });
      if (pendingRecord.cancelled) {
        try {
          pty.kill();
        } catch {
          // 忽略已退出进程异常
        }
        throw new Error("终端创建已取消。");
      }
      this.touchActivity();
      const sessionMap = this.getSessionMap(options.sessionId, true)!;
      const title = options.title?.trim() || nextDefaultTitle(sessionMap);

      const entry: ManagedPtyEntry = {
        terminalId,
        sessionId: options.sessionId,
        title,
        cwd,
        cols: options.cols,
        rows: options.rows,
        createdAt: new Date().toISOString(),
        pty,
        alive: true,
        buffer: "",
        activeSocket: null,
        idleTimer: null,
        unsubData: () => {},
        unsubExit: () => {}
      };

      entry.unsubData = pty.onData((chunk) => {
        if (!entry.alive) return;
        if (chunk.length > 0) {
          this.touchActivity();
        }
        const combined = entry.buffer + chunk;
        entry.buffer =
          combined.length > MAX_PTY_BUFFER_CHARS
            ? combined.slice(-MAX_PTY_BUFFER_CHARS)
            : combined;
        if (entry.activeSocket && entry.activeSocket.readyState === 1) {
          entry.activeSocket.send(chunk);
        }
      });

      entry.unsubExit = pty.onExit(() => {
        entry.alive = false;
        this.clearIdleTimer(entry);
        entry.unsubData();
        entry.unsubExit();
        const curMap = this.sessions.get(options.sessionId);
        if (curMap?.get(terminalId) === entry) {
          curMap.delete(terminalId);
          if (curMap.size === 0) {
            this.sessions.delete(options.sessionId);
          }
        }
        const sock = entry.activeSocket;
        entry.activeSocket = null;
        if (sock && sock.readyState === 1) {
          sock.close();
        }
      });

      sessionMap.set(terminalId, entry);
      this.scheduleIdleReap(entry);
      return entry;
    })();

    pendingRecord.promise = spawnPromise;
    this.pendingSpawns.set(inflightKey, pendingRecord);
    try {
      return await spawnPromise;
    } finally {
      if (this.pendingSpawns.get(inflightKey) === pendingRecord) {
        this.pendingSpawns.delete(inflightKey);
      }
    }
  }

  rename(sessionId: string, terminalId: string, title: string): TerminalSessionSummary {
    const safeId = parseSafeTerminalId(terminalId);
    if (!safeId) throw new Error("无效的终端 ID");
    const trimmed = title.trim();
    if (!trimmed) throw new Error("终端名称不能为空");
    const entry = this.sessions.get(sessionId)?.get(safeId);
    if (!entry || !entry.alive) {
      throw new Error(`未找到终端：${safeId}`);
    }
    entry.title = trimmed;
    return toSummary(entry);
  }

  async attachSocket(
    sessionId: string,
    terminalId: string,
    socket: TerminalSocketLike,
    options: { title?: string; cwd?: string; cols?: number; rows?: number } = {}
  ): Promise<void> {
    if (!this.driver.shell.spawnPty) {
      socket.send("当前运行驱动不支持交互式终端。\r\n");
      socket.close();
      return;
    }

    const session = await this.driver.persistence.sessions.get(sessionId).catch(() => null);
    if (!session) {
      socket.send("Session not found.\r\n");
      socket.close(4404, "Session not found");
      return;
    }

    let entry: ManagedPtyEntry;
    try {
      entry = await this.ensureEntry({
        sessionId,
        terminalId,
        title: options.title,
        cwd: options.cwd,
        cols: options.cols,
        rows: options.rows
      });
    } catch (err) {
      if (socket.readyState === 1) {
        socket.send(`${err instanceof Error ? err.message : String(err)}\r\n`);
        socket.close(4400, "Failed to attach terminal");
      }
      return;
    }

    if (socket.readyState !== 1) return;

    const prevSocket = entry.activeSocket;
    if (prevSocket && prevSocket !== socket) {
      entry.activeSocket = null;
      if (prevSocket.readyState === 1) {
        prevSocket.close(4000, "Replaced by newer connection");
      }
    }

    const replay = entry.buffer;
    this.clearIdleTimer(entry);
    entry.activeSocket = socket;
    if (replay.length > 0 && socket.readyState === 1) {
      socket.send(replay);
    }

    socket.on("message", (raw) => {
      if (!entry.alive) return;
      dispatchTerminalMessage(raw, {
        onResize: (cols, rows) => {
          this.touchActivity();
          entry.cols = cols;
          entry.rows = rows;
          entry.pty.resize(cols, rows);
        },
        onInput: (data) => {
          this.touchActivity();
          entry.pty.write(data);
        },
        onClear: () => {
          this.touchActivity();
          entry.buffer = "";
        },
        onClose: () => {
          this.touchActivity();
          this.close(sessionId, terminalId);
        }
      });
    });

    socket.on("close", () => {
      // 断开 WebSocket（例如收起终端面板或短暂断线）时仅解绑视图，保留后台 PTY 继续运行并在空闲 TTL 后自动回收
      if (entry.activeSocket === socket) {
        entry.activeSocket = null;
        this.scheduleIdleReap(entry);
      }
    });
  }

  /**
   * 兼容旧版无 terminalId 的 `/ws/terminal/:sessionId` 路径：
   * 创建匿名临时 PTY，随 WebSocket 关闭或会话删除立即终止。
   */
  async attachEphemeral(sessionId: string, socket: TerminalSocketLike): Promise<void> {
    if (!this.driver.shell.spawnPty) {
      socket.send("Interactive PTY not supported by current shell driver.\r\n");
      socket.close();
      return;
    }
    const session = await this.driver.persistence.sessions.get(sessionId).catch(() => null);
    if (!session) {
      socket.send("Session not found.\r\n");
      socket.close(4404, "Session not found");
      return;
    }
    if (socket.readyState !== 1) return;

    try {
      this.assertWithinPtyLimits(sessionId);
    } catch (err) {
      if (socket.readyState === 1) {
        socket.send(`${err instanceof Error ? err.message : String(err)}\r\n`);
        socket.close(4429, "PTY limit reached");
      }
      return;
    }

    const pendingRecord: PendingEphemeralSpawnRecord = {
      sessionId,
      cancelled: false
    };
    this.pendingEphemeralSpawns.add(pendingRecord);
    let pty: PtyHandle;
    try {
      const cwd = session.workspaceRoot || this.driver.fs.getRootPath();
      if (socket.readyState !== 1 || pendingRecord.cancelled) return;
      pty = await this.driver.shell.spawnPty({ cwd });
      if (socket.readyState !== 1 || pendingRecord.cancelled) {
        try {
          pty.kill();
        } catch {
          // 忽略已退出进程异常
        }
        return;
      }
    } catch (err) {
      if (socket.readyState === 1) {
        socket.send(`${err instanceof Error ? err.message : String(err)}\r\n`);
        socket.close(4400, "Failed to spawn terminal");
      }
      return;
    } finally {
      this.pendingEphemeralSpawns.delete(pendingRecord);
    }

    let closed = false;
    let unsubData = () => {};
    let unsubExit = () => {};
    const dispose = () => {
      if (closed) return;
      closed = true;
      unsubData();
      unsubExit();
      this.ephemeralPtys.delete(record);
      if (socket.readyState === 1) {
        socket.close();
      }
      try {
        pty.kill();
      } catch {
        // 忽略已退出进程异常
      }
    };
    const record: EphemeralPtyRecord = {
      sessionId,
      pty,
      socket,
      dispose
    };
    this.ephemeralPtys.add(record);
    this.touchActivity();

    unsubData = pty.onData((chunk) => {
      if (chunk.length > 0) {
        this.touchActivity();
      }
      if (!closed && socket.readyState === 1) {
        socket.send(chunk);
      }
    });
    unsubExit = pty.onExit(() => {
      this.ephemeralPtys.delete(record);
      if (!closed) {
        closed = true;
        unsubData();
        unsubExit();
        if (socket.readyState === 1) socket.close();
      }
    });

    socket.on("message", (raw) => {
      if (closed) return;
      dispatchTerminalMessage(raw, {
        onResize: (cols, rows) => {
          this.touchActivity();
          pty.resize(cols, rows);
        },
        onInput: (data) => {
          this.touchActivity();
          pty.write(data);
        }
      });
    });

    socket.on("close", () => {
      dispose();
    });
  }

  close(sessionId: string, terminalId: string): boolean {
    const safeId = parseSafeTerminalId(terminalId);
    if (!safeId) return false;
    const inflightKey = `${sessionId}\0${safeId}`;
    const inflight = this.pendingSpawns.get(inflightKey);
    let cancelledPending = false;
    if (inflight && !inflight.cancelled) {
      inflight.cancelled = true;
      cancelledPending = true;
    }

    const sessionMap = this.sessions.get(sessionId);
    const entry = sessionMap?.get(safeId);
    if (!entry) return cancelledPending;

    entry.alive = false;
    this.clearIdleTimer(entry);
    entry.unsubData();
    entry.unsubExit();
    sessionMap!.delete(safeId);
    if (sessionMap!.size === 0) {
      this.sessions.delete(sessionId);
    }

    const sock = entry.activeSocket;
    entry.activeSocket = null;
    if (sock && sock.readyState === 1) {
      sock.close();
    }
    entry.pty.kill();
    return true;
  }

  closeSession(sessionId: string): number {
    let closedCount = 0;

    // 1. 取消并回滚该会话所有在途的命名/临时 PTY 创建，防止删会话后落入僵尸 PTY
    for (const pending of this.pendingSpawns.values()) {
      if (pending.sessionId === sessionId && !pending.cancelled) {
        pending.cancelled = true;
      }
    }
    for (const pending of this.pendingEphemeralSpawns) {
      if (pending.sessionId === sessionId && !pending.cancelled) {
        pending.cancelled = true;
      }
    }

    // 2. 回收该会话全部受管命名 PTY
    const sessionMap = this.sessions.get(sessionId);
    if (sessionMap) {
      const ids = Array.from(sessionMap.keys());
      for (const tid of ids) {
        if (this.close(sessionId, tid)) closedCount += 1;
      }
    }

    // 3. 按 sessionId 回收该会话全部匿名临时 PTY
    for (const eph of Array.from(this.ephemeralPtys)) {
      if (eph.sessionId === sessionId) {
        eph.dispose();
        closedCount += 1;
      }
    }

    return closedCount;
  }

  closeAll(): void {
    for (const pending of this.pendingSpawns.values()) {
      pending.cancelled = true;
    }
    for (const pending of this.pendingEphemeralSpawns) {
      pending.cancelled = true;
    }
    for (const sessionId of Array.from(this.sessions.keys())) {
      this.closeSession(sessionId);
    }
    for (const eph of Array.from(this.ephemeralPtys)) {
      eph.dispose();
    }
  }
}
